// Pruebas de los gastos de envío: node envios.test.js
// Si cambias config-envios.js (tarifas, cajas, zonas), estas pruebas te dicen si algo dejó de cuadrar.
const assert = require("assert");
const e = require("./envios");

const pedido = (cp, bolsas, extra = {}) => e.calcularEnvioPedido({
  pais: "ES", codigoPostal: cp, unidades: [{ peso: "250", cantidad: bolsas }],
  importeCafe: bolsas * 12, umbralGratis: 9999, gruposIva: [{ tipo: 0.10, valor: bolsas * 12 }], ...extra
});
const nombres = r => r.cajas.map(c => c.caja).join("+");

// 1. Cajas
assert.deepStrictEqual(e.cajasParaBolsas(1).map(c => c.caja), ["pequena"]);
assert.deepStrictEqual(e.cajasParaBolsas(2).map(c => c.caja), ["pequena"]);
assert.deepStrictEqual(e.cajasParaBolsas(3).map(c => c.caja), ["mediana"]);
assert.deepStrictEqual(e.cajasParaBolsas(4).map(c => c.caja), ["grande"]);
assert.deepStrictEqual(e.cajasParaBolsas(5).map(c => c.caja), ["grande", "pequena"]);
assert.deepStrictEqual(e.cajasParaBolsas(7).map(c => c.caja), ["grande", "mediana"]);
assert.deepStrictEqual(e.cajasParaBolsas(8).map(c => c.caja), ["grande", "grande"]);
assert.deepStrictEqual(e.cajasParaBolsas(9).map(c => c.caja), ["grande", "grande", "pequena"]);
assert.deepStrictEqual(e.cajasParaBolsas(0), []);

// 2. Tramo de peso: pequeña 0,62 kg y mediana 0,95 kg → «hasta 1 kg»; grande 1,90 kg → «1 a 2 kg»
assert.strictEqual(e.CONFIG.tramosKg[e.pesoFacturable("pequena", 2).tramo], 1);
assert.strictEqual(e.CONFIG.tramosKg[e.pesoFacturable("mediana", 3).tramo], 1);
assert.strictEqual(e.CONFIG.tramosKg[e.pesoFacturable("grande", 4).tramo], 2);

// 3. Zonas
const zona = (cp, pais = "ES") => e.destinoEnvio(pais, cp).zona;
assert.strictEqual(zona("28001"), "1");
assert.strictEqual(zona("28939"), "1");
for (const cp of ["05001", "16001", "19001", "40001", "45001"]) assert.strictEqual(zona(cp), "2");
assert.strictEqual(zona("08001"), "3");
assert.strictEqual(zona("01001"), "3");
assert.strictEqual(zona("50001"), "3");
assert.strictEqual(zona("07001"), "4");
assert.strictEqual(zona("07699"), "4");
assert.strictEqual(zona("07700"), "4+");
assert.strictEqual(zona("07800"), "4+");
assert.strictEqual(zona("51001"), "4");
assert.strictEqual(zona("52001"), "4");
assert.strictEqual(zona("35001"), "5");
assert.strictEqual(zona("35500"), "5+");
assert.strictEqual(zona("38001"), "5");
assert.strictEqual(zona("38700"), "5+");
assert.strictEqual(zona("1000-001", "PT"), "7");
assert.strictEqual(zona("4000-123", "PT"), "7");
assert.ok(e.destinoEnvio("PT", "9500-100").error);   // Azores
assert.ok(e.destinoEnvio("PT", "9000-100").error);   // Madeira
assert.ok(e.destinoEnvio("ES", "99999").error);
assert.ok(e.destinoEnvio("ES", "00000").error);
assert.ok(e.destinoEnvio("ES", "53001").error);
assert.ok(e.destinoEnvio("ES", "2800").error);       // 4 cifras
assert.ok(e.destinoEnvio("ES", "07950").error);      // fuera de los rangos de Baleares
assert.ok(e.destinoEnvio("FR", "75001").error);
// Zona 3+ configurable (vacía de serie)
assert.strictEqual(e.destinoEnvio("ES", "15001", { ...e.CONFIG, provinciasZona3Mas: ["15"] }).zona, "3+");

// 4. Precio al cliente = coste × 1,21 redondeado hacia arriba a 0,10 €: la tabla de la usuaria
const esperado = {
  "1": [4.80, 5.40], "2": [5.10, 5.70], "3": [5.50, 6.20], "3+": [5.50, 6.50], "4": [7.90, 10.20],
  "4+": [8.00, 10.40], "5": [13.50, 17.20], "5+": [13.60, 17.40], "7": [8.70, 9.70]
};
for (const [z, [pequena, grande]] of Object.entries(esperado)) {
  const t = e.CONFIG.tarifas[z];
  assert.strictEqual(e.precioClienteCent(Math.round(t[0] * 100)) / 100, pequena, `zona ${z} pequeña`);
  assert.strictEqual(e.precioClienteCent(Math.round(t[2] * 100)) / 100, grande, `zona ${z} grande`);
}
assert.strictEqual(e.precioClienteCent(1000), 1210);  // exacto: no se redondea de más

// 5. Pruebas pedidas (precio final al cliente, IVA incluido)
let r;
r = pedido("28001", 2); assert.strictEqual(nombres(r), "pequena"); assert.strictEqual(r.total, 4.80);
r = pedido("45001", 3); assert.strictEqual(nombres(r), "mediana"); assert.strictEqual(r.total, 5.10);
r = pedido("08001", 1); assert.strictEqual(nombres(r), "pequena"); assert.strictEqual(r.total, 5.50);
r = pedido("08001", 5); assert.strictEqual(nombres(r), "grande+pequena"); assert.strictEqual(r.total, 11.30);
r = pedido("07001", 4); assert.strictEqual(nombres(r), "grande"); assert.strictEqual(r.total, 8.90);
r = pedido("07800", 2); assert.strictEqual(nombres(r), "pequena"); assert.strictEqual(r.total, 8.00);
r = pedido("35500", 1); assert.strictEqual(nombres(r), "pequena"); assert.strictEqual(r.total, 13.60);
r = pedido("38001", 8); assert.strictEqual(nombres(r), "grande+grande"); assert.strictEqual(r.total, 29.60);
r = pedido("99999", 1); assert.strictEqual(r.ok, false); assert.ok(r.error);
r = e.calcularEnvioPedido({ pais: "PT", codigoPostal: "1000-001", unidades: [{ peso: "250", cantidad: 2 }], importeCafe: 24, umbralGratis: 9999, gruposIva: [{ tipo: 0.10, valor: 24 }] });
assert.strictEqual(r.total, 8.70); assert.strictEqual(r.ventaActiva, true);

// 6. IVA: 5,50 € = 5,00 € + 0,50 €
r = pedido("08001", 1);
assert.strictEqual(r.base, 5.00); assert.strictEqual(r.iva, 0.50); assert.strictEqual(r.tipo, 0.10);
assert.deepStrictEqual(r.desglose, [{ tipo: 0.10, base: 5.00, iva: 0.50, total: 5.50 }]);
// base + IVA siempre igual al total
for (const cp of ["28001", "45001", "07001", "35500", "38001"]) for (let n = 1; n <= 9; n++) {
  const x = pedido(cp, n);
  assert.strictEqual(Math.round((x.base + x.iva) * 100), Math.round(x.total * 100));
}
// Con productos al 21 %: se reparte en proporción a su valor y el total no cambia
r = pedido("08001", 1, { gruposIva: [{ tipo: 0.10, valor: 30 }, { tipo: 0.21, valor: 10 }] });
assert.strictEqual(r.total, 5.50);
assert.strictEqual(r.desglose.length, 2);
assert.strictEqual(r.desglose.reduce((s, d) => s + Math.round(d.total * 100), 0), 550);
assert.deepStrictEqual(r.desglose.map(d => d.total), [4.13, 1.37]);

// 7. Coste interno de Correos (sin IVA)
r = pedido("08001", 5); assert.strictEqual(r.costeCorreosSinIva, 9.21); // 4,72 + 4,49
r = pedido("28001", 2); assert.strictEqual(r.zonaCorreos, "1"); assert.strictEqual(r.costeCorreosSinIva, 3.94);

// 8. Envío gratis: no se cobra, pero se guarda lo que cuesta a la empresa
// Solo en la Comunidad de Madrid (zona 1, reparto propio)
r = pedido("28001", 5, { importeCafe: 60, umbralGratis: 60 });
assert.strictEqual(r.gratuito, true); assert.strictEqual(r.repartoPropio, true); assert.strictEqual(r.total, 0);
assert.strictEqual(r.costeCorreosSinIva, 8.10); // 4,16 + 3,94 (referencia, si se mandara por Correos)
assert.deepStrictEqual(r.desglose, []);
r = pedido("28001", 2, { importeCafe: 33, umbralGratis: 60 });
assert.strictEqual(r.gratuito, false); assert.strictEqual(r.total, 4.80); assert.strictEqual(r.gratisAqui, true);
// Fuera de Madrid se cobra siempre, aunque pase de 60 €
for (const cp of ["45001", "08001", "07001"]) {
  r = pedido(cp, 5, { importeCafe: 82.5, umbralGratis: 60 });
  assert.strictEqual(r.gratuito, false); assert.strictEqual(r.gratisAqui, false); assert.ok(r.total > 0);
}
r = pedido("08001", 5, { importeCafe: 82.5, umbralGratis: 60 }); assert.strictEqual(r.total, 11.30);
r = e.calcularEnvioPedido({ pais: "PT", codigoPostal: "1000-001", unidades: [{ peso: "250", cantidad: 4 }], importeCafe: 66, umbralGratis: 60, gruposIva: [{ tipo: 0.10, valor: 66 }] });
assert.strictEqual(r.gratuito, false); assert.strictEqual(r.total, 9.20);

// 9. Destinos cerrados a la venta: se calcula, pero no se deja pagar
for (const cp of ["35001", "38700", "51001", "52001"]) {
  const x = pedido(cp, 1);
  assert.strictEqual(x.ok, true); assert.strictEqual(x.ventaActiva, false); assert.ok(x.aviso);
}
assert.strictEqual(pedido("07001", 1).ventaActiva, true);

// 10. Lo que ve el cliente no lleva costes, zona de Correos ni cajas
const cli = e.envioParaCliente(pedido("08001", 5));
assert.deepStrictEqual(Object.keys(cli).sort(), ["aviso", "etiqueta", "gratisAqui", "gratuito", "ok", "plazo", "precioSinGratis", "total", "ventaActiva"]);
assert.strictEqual(cli.plazo, "48-72 h");

// 11. Formatos y cantidades
assert.strictEqual(e.contarBolsas([{ peso: "250", cantidad: 3 }, { peso: "1000", cantidad: 1 }]).bolsas, 7);
assert.ok(e.contarBolsas([{ peso: "333", cantidad: 1 }]).error);
assert.ok(e.contarBolsas([{ peso: "250", cantidad: 0 }]).error);

// 12. Textos de la web: precio más bajo
assert.deepStrictEqual(e.preciosDesde(), { peninsula: 4.80, baleares: 7.90 });

console.log("Envíos: todas las pruebas OK");
