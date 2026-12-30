// Cálculo de los gastos de envío de la tienda (cajas, zona de Correos, precio al cliente e IVA).
// Todo lo que se puede cambiar está en config-envios.js. Este módulo no lee Redis ni la red:
// recibe los datos del pedido y devuelve el envío. Las pruebas están en envios.test.js.
// Los importes se calculan en céntimos enteros para no arrastrar errores de redondeo.

const CONFIG = require("./config-envios");

const aCent = eur => Math.round(Number(eur) * 100);
const aEur = cent => Math.round(cent) / 100;

// Territorio fiscal según los 2 primeros dígitos del código postal español
function territorioPorProvincia(prov) {
  if (prov === "07") return "baleares";
  if (prov === "35" || prov === "38") return "canarias";
  if (prov === "51") return "ceuta";
  if (prov === "52") return "melilla";
  return "peninsula";
}

// Zona de Correos y territorio de un destino. Devuelve { zona, territorio } o { error }.
// El código postal se trata siempre como texto (el cero inicial de 01..09 cuenta).
function destinoEnvio(pais, codigoPostal, cfg = CONFIG) {
  const p = String(pais || "ES").trim().toUpperCase();
  const cp = String(codigoPostal == null ? "" : codigoPostal).trim();

  if (p === "PT") {
    if (!/^\d{4}-?\d{3}$/.test(cp)) return { error: "El código postal de Portugal tiene que tener el formato 1000-001." };
    if (cp[0] === "9") return { error: "No tenemos tarifa de envío para Azores ni Madeira." };
    return { zona: "7", territorio: "portugal" };
  }
  if (p !== "ES") return { error: "De momento solo enviamos a España." };

  if (!/^\d{5}$/.test(cp)) return { error: "Escribe un código postal de 5 cifras." };
  const prov = cp.slice(0, 2);
  const numProv = Number(prov);
  if (numProv < 1 || numProv > 52) return { error: "Ese código postal no existe. Revísalo, por favor." };

  const territorio = territorioPorProvincia(prov);
  const rango = (cfg.zonaPorRango || []).find(r => cp >= r.desde && cp <= r.hasta);
  let zona = rango ? rango.zona : null;
  if (!zona) {
    // Fuera de los rangos de islas, Ceuta y Melilla no hay tarifa (p. ej. 07900 o 35800)
    if (territorio !== "peninsula") return { error: "No tenemos tarifa de envío para ese código postal." };
    zona = (cfg.zonaPorProvincia || {})[prov] || ((cfg.provinciasZona3Mas || []).includes(prov) ? "3+" : "3");
  }
  if (!cfg.tarifas[zona]) return { error: "No tenemos tarifa de envío para ese código postal." };
  return { zona, territorio };
}

// Reparto de N bolsas en cajas: una de la caja más grande por cada lleno (4 bolsas);
// lo que sobre va en la caja más pequeña en la que quepa (1-2 → pequeña, 3 → mediana).
// Devuelve la lista de cajas con las bolsas que lleva cada una (para su peso real).
function cajasParaBolsas(bolsas, cfg = CONFIG) {
  const n = Number(bolsas);
  if (!Number.isInteger(n) || n < 1) return [];
  const tipos = Object.keys(cfg.cajas).sort((a, b) => cfg.cajas[a].bolsas - cfg.cajas[b].bolsas);
  const mayor = tipos[tipos.length - 1];
  const capMayor = cfg.cajas[mayor].bolsas;
  const cajas = [];
  for (let i = 0; i < Math.floor(n / capMayor); i++) cajas.push({ caja: mayor, bolsas: capMayor });
  const resto = n % capMayor;
  if (resto > 0) cajas.push({ caja: tipos.find(t => cfg.cajas[t].bolsas >= resto), bolsas: resto });
  return cajas;
}

// Peso que cobra Correos (el mayor entre real y volumétrico) y su tramo en la tabla de tarifas
function pesoFacturable(cajaId, bolsas, cfg = CONFIG) {
  const c = cfg.cajas[cajaId];
  const volumetrico = (c.largo * c.ancho * c.alto) / cfg.divisorVolumetrico;
  const real = Number(c.pesoVaciaKg || 0) + bolsas * Number(cfg.pesoBolsaKg || 0);
  const peso = Math.max(volumetrico, real);
  const tramo = cfg.tramosKg.findIndex(limite => peso <= limite + 1e-9);
  return { volumetrico, real, peso, tramo };
}

// Precio al cliente de una caja: coste × factor, redondeado HACIA ARRIBA al múltiplo del redondeo (0,10 €)
function precioClienteCent(costeCent, cfg = CONFIG) {
  const factor = Math.round(Number(cfg.factorPrecioCliente) * 10000); // 1,21 → 12100
  const paso = Math.round(Number(cfg.redondeoPrecioCliente) * 100);    // 0,10 € → 10 céntimos
  const unidades = costeCent * factor;                                  // céntimos × 10000
  const pasoUnidades = paso * 10000;
  return Math.ceil(unidades / pasoUnidades) * paso;
}

// Reparte un total (IVA incluido) entre los tipos de IVA de los productos, en proporción a su valor.
// grupos: [{ tipo: 0.10, valorCent: 2400 }, ...]. Si el territorio fija su IVA, se usa solo ese.
function desgloseIva(totalCent, grupos, ivaFijo) {
  let partes;
  const validos = (grupos || []).filter(g => Number(g.valorCent) > 0);
  if (ivaFijo != null) {
    partes = [{ tipo: Number(ivaFijo), totalCent }];
  } else if (validos.length <= 1) {
    partes = [{ tipo: validos.length ? Number(validos[0].tipo) : 0.10, totalCent }];
  } else {
    // Mismo tipo en varios grupos: se suman antes de repartir
    const porTipo = {};
    for (const g of validos) porTipo[g.tipo] = (porTipo[g.tipo] || 0) + Number(g.valorCent);
    const tipos = Object.keys(porTipo).map(Number).sort((a, b) => a - b);
    const suma = tipos.reduce((s, t) => s + porTipo[t], 0);
    let repartido = 0;
    partes = tipos.map((t, i) => {
      const parte = i === tipos.length - 1 ? totalCent - repartido : Math.round(totalCent * porTipo[t] / suma);
      repartido += parte;
      return { tipo: t, totalCent: parte };
    });
  }
  return partes.map(p => {
    const baseCent = Math.round(p.totalCent / (1 + p.tipo));
    return { tipo: p.tipo, base: aEur(baseCent), iva: aEur(p.totalCent - baseCent), total: aEur(p.totalCent) };
  });
}

// Bolsas de 250 g equivalentes de un pedido: unidades = [{ peso: "250", cantidad: 3 }, ...]
function contarBolsas(unidades, cfg = CONFIG) {
  let total = 0;
  for (const u of unidades || []) {
    const porFormato = cfg.bolsasPorFormato[String(u.peso)];
    const cantidad = Number(u.cantidad);
    if (!porFormato) return { error: `No sabemos en qué caja va el formato de ${u.peso} g.` };
    if (!Number.isInteger(cantidad) || cantidad < 1) return { error: "Cantidad de bolsas no válida." };
    total += porFormato * cantidad;
  }
  return { bolsas: total };
}

// Envío completo de un pedido.
//  datos: { pais, codigoPostal, unidades, importeCafe (€ con IVA, para el envío gratis), umbralGratis (€),
//           gruposIva: [{ tipo, valor (€) }] }
// Devuelve { ok: true, ... } con lo que se guarda en el pedido, o { ok: false, error }.
// Campos internos (solo para la empresa): zonaCorreos, cajas, costeCorreosSinIva.
//  zonaFija (opcional): { zona: "3", territorio: "peninsula" } cuando aún no hay código postal
//  (tarjeta regalo: se paga antes de saber a dónde irá).
function calcularEnvioPedido(datos, cfg = CONFIG) {
  const destino = datos.zonaFija && cfg.tarifas[datos.zonaFija.zona]
    ? { zona: datos.zonaFija.zona, territorio: datos.zonaFija.territorio || "peninsula" }
    : destinoEnvio(datos.pais, datos.codigoPostal, cfg);
  if (destino.error) return { ok: false, error: destino.error };
  const territorio = cfg.territorios[destino.territorio] || {};

  const cuenta = contarBolsas(datos.unidades, cfg);
  if (cuenta.error) return { ok: false, error: cuenta.error };
  if (cuenta.bolsas < 1) return { ok: false, error: "El carrito está vacío." };

  const tarifa = cfg.tarifas[destino.zona];
  const cajas = [];
  let costeCent = 0;
  let precioCent = 0;
  for (const c of cajasParaBolsas(cuenta.bolsas, cfg)) {
    const peso = pesoFacturable(c.caja, c.bolsas, cfg);
    if (peso.tramo < 0 || tarifa[peso.tramo] == null) return { ok: false, error: "Ese pedido pesa más de lo que admite la tarifa de envío." };
    const coste = aCent(tarifa[peso.tramo]);
    const precio = precioClienteCent(coste, cfg);
    costeCent += coste;
    precioCent += precio;
    cajas.push({
      caja: c.caja, nombre: cfg.cajas[c.caja].nombre, bolsas: c.bolsas,
      pesoKg: Math.round(peso.peso * 1000) / 1000, hastaKg: cfg.tramosKg[peso.tramo],
      costeSinIva: aEur(coste), precioCliente: aEur(precio)
    });
  }

  const suplementoCent = aCent(territorio.suplementoAduana || 0);
  // Envío gratis solo en las zonas de cfg.envioGratisZonas (Comunidad de Madrid: reparto propio)
  const gratisAqui = Array.isArray(cfg.envioGratisZonas) && cfg.envioGratisZonas.includes(destino.zona) && !datos.zonaFija;
  const gratuito = gratisAqui && Number(datos.umbralGratis) >= 0 && Number(datos.importeCafe) >= Number(datos.umbralGratis);
  const totalCent = (gratuito ? 0 : precioCent) + suplementoCent;

  const grupos = (datos.gruposIva || []).map(g => ({ tipo: Number(g.tipo), valorCent: aCent(g.valor) }));
  const desglose = totalCent > 0 ? desgloseIva(totalCent, grupos, territorio.ivaEnvio) : [];
  const sumar = campo => aEur(desglose.reduce((s, d) => s + aCent(d[campo]), 0));
  const tipoPrincipal = desglose.length ? desglose[0].tipo
    : (territorio.ivaEnvio != null ? Number(territorio.ivaEnvio) : (grupos[0] ? grupos[0].tipo : 0.10));

  return {
    ok: true,
    gratuito,
    gratisAqui,                         // en este destino puede haber envío gratis
    repartoPropio: gratuito,            // envío gratis en Madrid: lo reparte la empresa, no Correos
    base: sumar("base"),
    iva: sumar("iva"),
    total: aEur(totalCent),
    tipo: tipoPrincipal,
    desglose,
    zona: destino.territorio,           // territorio (peninsula, baleares, canarias...): lo leen facturas y ERP
    etiqueta: territorio.nombre || destino.territorio,
    plazo: cfg.plazo,
    ventaActiva: territorio.ventaActiva !== false,
    aviso: territorio.ventaActiva === false ? (territorio.aviso || "De momento no enviamos a ese destino.") : null,
    precioSinGratis: aEur(precioCent + suplementoCent),
    suplementoAduana: aEur(suplementoCent),
    // ---- solo para uso interno (no se enseña al cliente) ----
    zonaCorreos: destino.zona,
    bolsas: cuenta.bolsas,
    cajas,
    costeCorreosSinIva: aEur(costeCent)
  };
}

// Lo que puede ver el cliente (sin costes, zona de Correos ni cajas)
function envioParaCliente(envio) {
  if (!envio || !envio.ok) return { ok: false, error: envio ? envio.error : "No se pudo calcular el envío." };
  return {
    ok: true, gratuito: envio.gratuito, gratisAqui: envio.gratisAqui, total: envio.total, precioSinGratis: envio.precioSinGratis,
    etiqueta: envio.etiqueta, plazo: envio.plazo, ventaActiva: envio.ventaActiva, aviso: envio.aviso
  };
}

// Precio más bajo para el cliente (1 caja pequeña) en Península y Baleares, para los textos de la web
function preciosDesde(cfg = CONFIG) {
  const minimo = zonas => Math.min(...zonas.map(z => precioClienteCent(aCent(cfg.tarifas[z][0]), cfg))) / 100;
  return { peninsula: minimo(["1", "2", "3"]), baleares: minimo(["4", "4+"]) };
}

module.exports = {
  CONFIG, destinoEnvio, cajasParaBolsas, pesoFacturable, precioClienteCent, desgloseIva,
  contarBolsas, calcularEnvioPedido, envioParaCliente, preciosDesde
};
