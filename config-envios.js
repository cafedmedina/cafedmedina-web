// =====================================================================================================
//  CONFIGURACIÓN DE LOS GASTOS DE ENVÍO DE LA TIENDA AURINEGRA
//  Es el ÚNICO archivo que hay que tocar para cambiar cajas, zonas, tarifas, IVA o suplementos.
//  Después de editarlo: comprobar con  node envios.test.js  y subirlo a GitHub como siempre.
//
//  Este archivo es PRIVADO: el servidor no deja descargarlo desde la web (solo lo lee él).
//  Aun así, no escribir aquí direcciones personales.
//
//  Reglas que aplica el programa (envios.js):
//   - Cajas: hasta 2 bolsas → pequeña; 3 o 4 → grande. Más de 4: una grande por cada 4 bolsas y,
//     si sobran 1 o 2, una pequeña; si sobran 3, otra grande. Cada caja se cobra como un envío.
//   - Tramo de Correos de cada caja: el MAYOR entre el peso real y el volumétrico
//     (largo × ancho × alto / divisorVolumetrico). Si cambias las medidas, el tramo cambia solo.
//   - Precio al cliente por caja = coste de Correos × factorPrecioCliente, redondeado HACIA ARRIBA a 0,10 €.
//     Ese precio ya lleva el IVA: no se suma nada encima.
//   - El envío se factura al tipo de IVA de los productos (café 10 %): base = precio / 1,10.
// =====================================================================================================

module.exports = {
  servicio: "Correos Paq Estándar a domicilio (oferta Saca 2027)",
  plazo: "48-72 h",

  // Origen de los envíos: provincia de Madrid. Sirve para decidir Zona 1 y Zona 2 (abajo).
  origen: "Provincia de Madrid (28)",

  // Tarjeta regalo: se paga antes de saber a dónde irá, así que su envío se calcula con esta zona.
  zonaTarjetaRegalo: "3",

  // ---------------------------------------------------------------- ENVÍO GRATIS
  // El envío gratis (a partir del importe que pones en el panel, pestaña Envío) SOLO vale en estas zonas
  // de Correos. Zona "1" = Comunidad de Madrid (códigos postales 28): esos pedidos los reparte la empresa.
  // En el resto de destinos el envío se cobra siempre.
  envioGratisZonas: ["1"],
  envioGratisNombre: "la Comunidad de Madrid",

  // ---------------------------------------------------------------- PRECIO AL CLIENTE
  factorPrecioCliente: 1.21,     // coste × 1,21
  redondeoPrecioCliente: 0.10,   // hacia arriba, a múltiplos de 0,10 €

  // ---------------------------------------------------------------- BOLSAS
  // Cuántas «bolsas de 250 g» cuenta cada formato para elegir las cajas.
  // Hoy solo se vende 250 g; 500 g y 1 kg están PENDIENTES de decidir (valores provisionales).
  bolsasPorFormato: { "250": 1, "500": 2, "1000": 4 },
  pesoBolsaKg: 0.27,             // bolsa de 250 g ya llena, con válvula y etiqueta (PESAR Y AJUSTAR)

  // ---------------------------------------------------------------- CAJAS
  divisorVolumetrico: 6000,      // Correos: largo × ancho × alto (cm) / 6000
  cajas: {
    pequena: { nombre: "Caja pequeña", largo: 22.8, ancho: 16, alto: 10.2, bolsas: 2, pesoVaciaKg: 0.095 },  // pesada por Juliana el 30/12/2026
    // Mediana y grande: la caja grande de 23,8 × 16 (pesa 185 g, pesada por Juliana el 30/12/2026) recortada en altura.
    // Mediana: ALTURA MÁXIMA 15,7 cm → 0,95 kg volumétricos → tramo «hasta 1 kg».
    mediana: { nombre: "Caja mediana", largo: 23.8, ancho: 16, alto: 15,   bolsas: 3, pesoVaciaKg: 0.185 },
    // Grande: ALTURA MÁXIMA 31,5 cm → con 30 cm pesa 1,90 kg volumétricos → tramo «1 a 2 kg».
    grande:  { nombre: "Caja grande",  largo: 23.8, ancho: 16, alto: 30,   bolsas: 4, pesoVaciaKg: 0.185 }
  },
  // Reparto: una grande por cada 4 bolsas; lo que sobre va en la caja más pequeña donde quepa
  // (1-2 → pequeña, 3 → mediana).
  // Con 31 cm de alto bajaría a 1,98 kg → tramo «1 a 2 kg» (más barato), pero muy justo.

  // ---------------------------------------------------------------- TARIFAS DE CORREOS (€ SIN IVA)
  // «PRECIOS PAQ ESTÁNDAR – Domicilio» de la oferta 2027 (página 4). Ya llevan el descuento aplicado.
  // hastaKg: límite superior de cada tramo. Una caja de más peso que el último tramo no tiene tarifa.
  tramosKg: [1, 2, 3, 4, 5],
  tarifas: {
    //        hasta 1   1-2     2-3     3-4     4-5 kg
    "1":   [  3.94,   4.16,   4.44,   4.68,   4.82 ],
    "2":   [  4.14,   4.35,   4.63,   4.83,   4.98 ],
    "3":   [  4.49,   4.72,   5.12,   5.48,   5.77 ],
    "3+":  [  4.54,   4.90,   5.34,   5.75,   6.13 ],
    "4":   [  6.48,   7.29,   8.42,   9.29,   9.93 ],
    "4+":  [  6.59,   7.45,   8.53,   9.40,  10.15 ],
    "5":   [ 11.13,  12.15,  14.20,  15.34,  16.74 ],
    "5+":  [ 11.23,  12.26,  14.31,  15.55,  17.20 ],
    "7":   [  7.18,   7.54,   7.94,   8.35,   8.66 ]
  },

  // ---------------------------------------------------------------- ZONAS (ESPAÑA)
  // El código postal se trata como TEXTO de 5 cifras (el cero inicial cuenta). Se revisa en este orden:
  zonaPorProvincia: {
    "28": "1",                                             // Madrid
    "05": "2", "16": "2", "19": "2", "40": "2", "45": "2"  // Ávila, Cuenca, Guadalajara, Segovia, Toledo
  },
  zonaPorRango: [
    { desde: "07000", hasta: "07699", zona: "4"  },   // Mallorca
    { desde: "07700", hasta: "07899", zona: "4+" },   // Menorca, Ibiza y Formentera
    { desde: "35000", hasta: "35499", zona: "5"  },   // Gran Canaria
    { desde: "35500", hasta: "35699", zona: "5+" },   // Lanzarote y Fuerteventura
    { desde: "38000", hasta: "38699", zona: "5"  },   // Tenerife
    { desde: "38700", hasta: "38999", zona: "5+" },   // La Palma, La Gomera y El Hierro
    { desde: "51000", hasta: "51999", zona: "4"  },   // Ceuta
    { desde: "52000", hasta: "52999", zona: "4"  }    // Melilla
  ],
  // Zona 3+ (larga distancia peninsular): Correos aún no ha dicho cuáles son. Poner aquí los 2 primeros
  // dígitos de cada provincia, por ejemplo ["15", "27", "32", "36"]. Vacía = todas van a Zona 3.
  provinciasZona3Mas: [],
  // El resto de provincias de 01 a 50 son Zona 3. Los códigos de 07, 35, 38, 51 y 52 fuera de los rangos
  // de arriba no tienen tarifa.

  // ---------------------------------------------------------------- TERRITORIOS (IVA Y ADUANA)
  // ivaEnvio: null = el mismo tipo que los productos (café 10 %). Un número (p. ej. 0) lo fija para ese territorio.
  // suplementoAduana: € por pedido, IVA incluido, que se suma al envío (0 = nada).
  // ventaActiva: false = se calcula el precio pero NO se deja pagar (se enseña «aviso»).
  territorios: {
    peninsula: { nombre: "Península", ivaEnvio: null, suplementoAduana: 0, ventaActiva: true },
    baleares:  { nombre: "Baleares",  ivaEnvio: null, suplementoAduana: 0, ventaActiva: true },
    // PENDIENTE DE CONFIRMAR CON LA GESTORÍA antes de vender: IVA (normalmente exportación sin IVA español;
    // el cliente paga IGIC o IPSI) y el coste del trámite de aduana (DUA).
    canarias:  { nombre: "Canarias",  ivaEnvio: null, suplementoAduana: 0, ventaActiva: false,
                 aviso: "De momento no enviamos a Canarias. Escríbenos y te avisamos en cuanto sea posible." },
    ceuta:     { nombre: "Ceuta",     ivaEnvio: null, suplementoAduana: 0, ventaActiva: false,
                 aviso: "De momento no enviamos a Ceuta. Escríbenos y te avisamos en cuanto sea posible." },
    melilla:   { nombre: "Melilla",   ivaEnvio: null, suplementoAduana: 0, ventaActiva: false,
                 aviso: "De momento no enviamos a Melilla. Escríbenos y te avisamos en cuanto sea posible." },
    // Portugal peninsular (Zona 7): se elige por país en el carrito. Venta a particulares con IVA español
    // (ventas a distancia en la UE por debajo de 10.000 € al año en total). Azores y Madeira no tienen tarifa.
    portugal:  { nombre: "Portugal",  ivaEnvio: null, suplementoAduana: 0, ventaActiva: true,
                 aviso: "De momento no enviamos a Portugal." }
  }
};
