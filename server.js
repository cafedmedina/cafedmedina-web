const express = require("express");
const Stripe = require("stripe");
const cors = require("cors");
const { Resend } = require("resend");
const fs = require("fs");
const path = require("path");
const PDFDocument = require("pdfkit");
const QRCode = require("qrcode");
const crypto = require("crypto");
const verifactu = require("./verifactu");
const envios = require("./envios"); // gastos de envío por cajas y zonas (configuración en config-envios.js)

const app = express();

app.use(cors());

// Para Google: qué puede leer (robots.txt) y qué páginas hay (sitemap.xml). Van antes del filtro de privacidad,
// que no deja salir archivos .txt ni .xml.
const DOMINIO_WEB = "https://aurinegracafe.com";
const PAGINAS_SITEMAP = [
  "", "tienda.html", "pasaporte.html", "historia.html", "preparacion.html", "contacto.html",
  "preguntas-frecuentes.html", "condiciones-venta.html", "aviso-legal.html",
  "politica-privacidad.html", "politica-cookies.html"
];

app.get("/robots.txt", (req, res) => {
  res.type("text/plain").send([
    "User-agent: *",
    "Disallow: /admin.html",
    "Disallow: /carrito.html",
    "Disallow: /mis-pedidos.html",
    "Disallow: /success.html",
    "Disallow: /cancel.html",
    "Disallow: /contenido-exclusivo.html",
    "Disallow: /ficha-cata.html",
    "Disallow: /api/",
    "",
    `Sitemap: ${DOMINIO_WEB}/sitemap.xml`,
    ""
  ].join("\n"));
});

app.get("/sitemap.xml", (req, res) => {
  const urls = PAGINAS_SITEMAP.map(p => `  <url><loc>${DOMINIO_WEB}/${p}</loc></url>`).join("\n");
  res.type("application/xml").send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`
  );
});

// Solo se publica lo que la web necesita (páginas, imágenes y vídeos). Todo lo demás queda privado:
// código (server.js), datos (data/), dependencias, Excel/PDF internos y las fichas de cata
// (cata/<codigo>.pdf), que solo se ven desde ficha-cata.html a través de /api/cata/:codigo.
const EXTENSIONES_PUBLICAS = [".html", ".css", ".png", ".jpg", ".jpeg", ".webp", ".svg", ".gif", ".ico", ".mp4", ".webm"];
const CARPETAS_PRIVADAS = ["node_modules", "data", "cata"];
// Únicos .js que puede descargar el navegador (los demás .js son código del servidor y siguen privados)
const SCRIPTS_PUBLICOS = ["/js/buscador.js"];

app.use((req, res, next) => {
  if (req.path.startsWith("/api/") || req.path.startsWith("/webhook/")) return next();

  let ruta;
  try {
    ruta = decodeURIComponent(req.path).toLowerCase();
  } catch (error) {
    return res.status(404).end();
  }

  const primeraCarpeta = ruta.split("/")[1] || "";
  const extension = path.extname(ruta);

  if (SCRIPTS_PUBLICOS.includes(ruta)) return next();

  if (CARPETAS_PRIVADAS.includes(primeraCarpeta) || (extension && !EXTENSIONES_PUBLICAS.includes(extension))) {
    return res.status(404).end();
  }

  next();
});

// Despertador: un servicio externo (UptimeRobot, cron-job.org) la visita cada pocos minutos para que Render
// no duerma el servidor. Responde al instante, sin tocar Redis ni leer archivos.
app.get("/salud", (req, res) => {
  res.set("Cache-Control", "no-store").type("text/plain").send("ok");
});

app.use(express.static(__dirname, { dotfiles: "deny" }));

//-------------------------------------------------------------------------------------------------ABRE - STRIPE--------------------------------------------------------------------------------------------//
const stripe = Stripe(process.env.STRIPE_SECRET_KEY);
const STRIPE_WEBHOOK_SECRET = process.env.STRIPE_WEBHOOK_SECRET;
//-------------------------------------------------------------------------------------------------CIERRA - STRIPE--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - WEBHOOK DE STRIPE (va ANTES de express.json(): necesita el body sin parsear para verificar la firma)--------------------------------------------------------------------------------------------//

app.post("/webhook/stripe", express.raw({ type: "application/json" }), async (req, res) => {
  let event;

  try {
    const firma = req.headers["stripe-signature"];
    event = stripe.webhooks.constructEvent(req.body, firma, STRIPE_WEBHOOK_SECRET);
  } catch (error) {
    console.error("Firma de webhook de Stripe inválida:", error.message);
    return res.status(400).send(`Webhook Error: ${error.message}`);
  }

  try {
    const session = event.data.object;

    if (event.type === "checkout.session.completed") {
      // Tarjeta, Bizum o PayPal llegan ya cobrados ("paid"). La transferencia termina el
      // checkout SIN dinero ("unpaid"): se espera a checkout.session.async_payment_succeeded.
      if (session.payment_status === "paid" || session.payment_status === "no_payment_required") {
        await confirmarPagoPedido(session);
      } else {
        await marcarEsperandoTransferencia(session);
      }
    } else if (event.type === "checkout.session.async_payment_succeeded") {
      await confirmarPagoPedido(session);
    } else if (event.type === "checkout.session.async_payment_failed") {
      await cancelarPedidoPagoFallido(session);
    } else if (event.type === "checkout.session.expired") {
      await cancelarPedidoExpirado(session);
    }

    res.json({ received: true });

  } catch (error) {
    console.error("Error procesando el webhook de Stripe:", error);
    res.status(500).json({ error: "Error interno procesando el webhook" });
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - WEBHOOK DE STRIPE--------------------------------------------------------------------------------------------//

// Versión de condiciones-venta.html que acepta el cliente (cambiarla cuando se modifiquen las condiciones)
const CONDICIONES_VERSION = "2026-12-30";

// La foto de un productor se sube desde el panel ya reducida (JPEG de ~900 px): necesita más que los 100 KB por defecto.
app.use("/api/productores", express.json({ limit: "1mb" }));
app.use(express.json());

//-------------------------------------------------------------------------------------------------ABRE - CATÁLOGO (PRECIOS Y FICHAS, VIVE EN GIT)--------------------------------------------------------------------------------------------//

const CATALOGO_FILE = path.join(__dirname, "data", "lotes.json");
const PESOS_VALIDOS = ["250", "500", "1000"];
// activo = a la venta · archivado = lote anterior (se ve en el Pasaporte, no se vende)
// prueba = lote de prueba NO comercial (muestras): nunca sale en la web pública ni se vende; solo en el panel
const ESTADOS_VALIDOS = ["activo", "archivado", "prueba"];
const esLoteDePrueba = lote => Boolean(lote && lote.estado === "prueba");
// Preventa: lote activo que aún no ha llegado. Se vende (compra normal de bolsas) hasta agotar el stock
// previsto y se envía cuando llega. No vale para suscripciones ni tarjetas regalo.
const esPreventa = lote => Boolean(lote && lote.estado === "activo" && lote.preventa);
const llegadaPreventa = lote => (lote && String(lote.llegada || "").trim()) || "próximamente";
const cuandoLlega = llegada => `${/^(a |en |el |la |pr[oó]ximamente)/i.test(llegada) ? "" : "a "}${llegada}`;   // «a finales de enero»
const textoPreventa = llegada => `Preventa · envío ${cuandoLlega(llegada)}`;

// El café llega ya tostado de Colombia: el tueste es un dato fijo de cada lote, no lo elige el cliente.
const TUESTES = {
  "suave": "Suave",
  "medio": "Medio",
  "medio-plus": "Medio +",
  "medio-alto": "Medio-alto",
  "alto": "Alto"
};

function etiquetaTueste(lote) {
  return TUESTES[lote.tueste] || "";
}

// Ficha de cata en PDF de cada lote: cata/dm-2026-001.pdf (código del lote en minúsculas).
const CATA_DIR = path.join(__dirname, "cata");

function rutaFichaCata(codigo) {
  return path.join(CATA_DIR, `${String(codigo).toLowerCase()}.pdf`);
}

// Ficha de cata de un lote: se busca por su código y, si el lote se renombró, también por sus códigos
// anteriores (el PDF sigue en la carpeta cata/ con el nombre que tenía).
function rutaFichaDeLote(lote) {
  const codigos = [lote.codigo, ...(Array.isArray(lote.codigosAnteriores) ? lote.codigosAnteriores : [])];
  for (const codigo of codigos) {
    const ruta = rutaFichaCata(codigo);
    if (fs.existsSync(ruta)) return ruta;
  }
  return rutaFichaCata(lote.codigo);
}

// La ficha de los lotes (catálogo) vive en Redis ("catalogo"), que es permanente: lo que se cambia en el
// panel admin se conserva aunque Render reinicie el servicio. data/lotes.json solo se usa como punto de
// partida mientras Redis todavía no tiene catálogo (la primera vez) o si Redis no está configurado/disponible.
// OJO: una vez guardado el catálogo en Redis, editar data/lotes.json en GitHub ya NO cambia la web.
function leerCatalogoArchivo() {
  return JSON.parse(fs.readFileSync(CATALOGO_FILE, "utf-8"));
}

async function leerCatalogo() {
  if (redisConfigurado()) {
    try {
      const enRedis = await redisGet("catalogo", null);
      if (enRedis && typeof enRedis === "object" && Object.keys(enRedis).length > 0) return enRedis;
    } catch (error) {
      console.error("No se pudo leer el catálogo de Redis, se usa data/lotes.json:", error);
    }
  }
  return leerCatalogoArchivo();
}

async function guardarCatalogo(datos) {
  if (redisConfigurado()) {
    await redisSet("catalogo", datos); // si falla, el panel recibe el error y el cambio no se da por guardado
  }
  // Copia en el disco local (útil en desarrollo; en Render se pierde al reiniciar, por eso manda Redis)
  try {
    fs.writeFileSync(CATALOGO_FILE, JSON.stringify(datos, null, 2));
  } catch (error) {
    console.error("No se pudo escribir la copia local de data/lotes.json:", error);
  }
}

// ---- Límites contra abusos (en memoria: se reinician si el servidor se reinicia, suficiente para frenar ataques) ----
const registrosLimite = new Map(); // clave -> [marcas de tiempo]

// IP real del visitante. En Render la añade su proxy al FINAL de X-Forwarded-For
// (lo que hay delante lo puede escribir cualquiera, por eso no se usa).
function ipCliente(req) {
  const partes = String(req.get("x-forwarded-for") || "").split(",").map(s => s.trim()).filter(Boolean);
  return partes.length ? partes[partes.length - 1] : (req.socket && req.socket.remoteAddress) || "";
}

function vecesEnVentana(clave, ventanaMs) {
  const ahora = Date.now();
  const lista = (registrosLimite.get(clave) || []).filter(t => ahora - t < ventanaMs);
  registrosLimite.set(clave, lista);
  return lista.length;
}

function registrarVez(clave) {
  if (registrosLimite.size > 20000) registrosLimite.clear(); // nunca crece sin límite
  const lista = registrosLimite.get(clave) || [];
  lista.push(Date.now());
  registrosLimite.set(clave, lista);
}

// Compara la contraseña sin filtrar pistas por el tiempo que tarda (comparación en tiempo constante)
function tokenCorrecto(token) {
  const esperado = process.env.ADMIN_TOKEN;
  if (!esperado || typeof token !== "string" || !token) return false;
  const a = crypto.createHash("sha256").update(token).digest();
  const b = crypto.createHash("sha256").update(esperado).digest();
  return crypto.timingSafeEqual(a, b);
}

const ADMIN_MAX_FALLOS = 20;
const ADMIN_VENTANA_MS = 15 * 60 * 1000;

function requiereAdmin(req, res, next) {
  const claveFallos = `admin-fallo|${ipCliente(req)}`;

  // Demasiados intentos fallidos desde esta IP: se bloquea un rato aunque ahora acierte
  if (vecesEnVentana(claveFallos, ADMIN_VENTANA_MS) >= ADMIN_MAX_FALLOS) {
    return res.status(429).json({ error: "Demasiados intentos. Espera unos minutos." });
  }

  if (!tokenCorrecto(req.get("x-admin-token"))) {
    registrarVez(claveFallos);
    return res.status(401).json({ error: "No autorizado" });
  }

  next();
}

app.put("/api/catalogo", requiereAdmin, async (req, res) => {
  try {
    const datos = req.body;

    for (const codigo of Object.keys(datos)) {
      const lote = datos[codigo];

      if (!lote || typeof lote.proceso !== "string" || !lote.proceso.trim()) {
        return res.status(400).json({ error: `Falta el proceso del lote "${codigo}"` });
      }

      if (!ESTADOS_VALIDOS.includes(lote.estado)) {
        return res.status(400).json({ error: `Estado inválido en el lote "${codigo}"` });
      }

      if (lote.tueste && !TUESTES[lote.tueste]) {
        return res.status(400).json({ error: `Tueste inválido en el lote "${codigo}"` });
      }

      const formatosConPrecio = Object.keys(lote.precios || {}).filter(peso =>
        PESOS_VALIDOS.includes(peso) && Number.isFinite(Number(lote.precios[peso])) && Number(lote.precios[peso]) > 0
      );

      if (formatosConPrecio.length === 0) {
        return res.status(400).json({ error: `El lote "${codigo}" necesita al menos un precio válido` });
      }

      // Código secreto del rasca (contenido exclusivo del Pasaporte): opcional, solo letras/números y único.
      lote.codigoAcceso = normalizarCodigoAcceso(lote.codigoAcceso);
      if (lote.codigoAcceso && !/^[A-Z0-9]{6,16}$/.test(lote.codigoAcceso)) {
        return res.status(400).json({ error: `El código de acceso del lote "${codigo}" debe tener entre 6 y 16 letras o números` });
      }

      // Finca y variedad de ESTE lote (cada lote es distinto: no se generaliza). Opcionales, texto corto.
      // lugarTueste / lugarEmpaque: dónde se tuesta y se empaca este lote (vacío = texto general en el Pasaporte)
      for (const campo of ["finca", "variedad", "altitud", "lugarTueste", "lugarEmpaque"]) {
        lote[campo] = String(lote[campo] || "").trim().replace(/\s+/g, " ").slice(0, 120);   // varias: separadas por comas
      }
      // Textos cortos del recuadro de la bolsa en las fotos de la tienda (los escribe ella en el panel)
      lote.etiquetaProceso = String(lote.etiquetaProceso || "").trim().replace(/\s+/g, " ").slice(0, 18);
      lote.etiquetaNotas = String(lote.etiquetaNotas || "").trim().replace(/\s+/g, " ").slice(0, 60);
      // Dónde se hace el beneficio (despulpado, fermentación, secado) de este lote. Vacío = no se indica.
      lote.lugarBeneficio = String(lote.lugarBeneficio || "").trim().replace(/\s+/g, " ").slice(0, 120);
      // Productor(es) de este lote (ids de la pestaña Productores). Vacío = el productor principal.
      lote.productores = Array.isArray(lote.productores)
        ? [...new Set(lote.productores.map(id => String(id || "").trim().toLowerCase()).filter(id => /^[a-z0-9-]{1,60}$/.test(id)))].slice(0, 10)
        : [];

      // Preventa: casilla + cuándo llega (texto corto que ve el cliente, p. ej. «finales de enero»)
      lote.preventa = Boolean(lote.preventa);
      lote.llegada = String(lote.llegada || "").trim().replace(/\s+/g, " ").slice(0, 40);

      // Nombres que tuvo el lote antes de renombrarlo (los pone el servidor al renombrar; se conservan al guardar).
      lote.codigosAnteriores = Array.isArray(lote.codigosAnteriores)
        ? [...new Set(lote.codigosAnteriores.map(c => String(c || "").trim().toUpperCase()).filter(c => /^[A-Z0-9][A-Z0-9-]{1,39}$/.test(c) && c !== codigo))].slice(0, 10)
        : [];

      lote.codigo = codigo;
    }

    const usados = {};
    for (const codigo of Object.keys(datos)) {
      const acceso = datos[codigo].codigoAcceso;
      if (!acceso) continue;
      if (usados[acceso]) {
        return res.status(400).json({ error: `Los lotes "${usados[acceso]}" y "${codigo}" tienen el mismo código de acceso` });
      }
      usados[acceso] = codigo;
    }

    await guardarCatalogo(datos);
    res.json({ success: true, catalogo: datos });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar el catálogo" });
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - CATÁLOGO--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - PRODUCTORES--------------------------------------------------------------------------------------------//

// Productores de AURINEGRA (pestaña «Productores» del panel). Viven en Redis ("productores").
// tipo "familia" = la familia Medina (la web habla de «nuestra familia»); "aliado" = caficultor que colabora
// (la web dice «en colaboración con…»). El principal (Ramón Medina) sale siempre el primero.
// Solo los activos se ven en la web. Cada lote elige sus productores; si no elige ninguno, es del principal.
const TIPOS_PRODUCTOR = ["familia", "aliado"];
const PRODUCTORES_DEFECTO = [{
  id: "ramon-medina",
  nombre: "Ramón Medina",
  tipo: "familia",
  principal: true,
  activo: true,
  rol: "Productor de tercera generación.",
  texto: "Detrás de cada cosecha está el trabajo de muchas familias locales, el esfuerzo de mi familia en nuestras fincas y una historia cafetera que seguimos cuidando con orgullo.",
  foto: "img/ramon-medina.jpg",
  municipio: "Mistrató",
  departamento: "Risaralda",
  fincas: [
    { nombre: "La Estrella", altitud: "1.463 m s. n. m." },
    { nombre: "El Tango", altitud: "" }
  ]
}];

function textoCorto(valor, max) {
  return String(valor == null ? "" : valor).trim().replace(/\s+/g, " ").slice(0, max);
}

function idProductor(texto) {
  return String(texto || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "")
    .replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);
}

// Foto: una imagen de la web (img/…) o la subida desde el panel (/api/productores/<id>/foto?v=…)
function fotoProductorValida(foto) {
  const f = String(foto || "").trim();
  if (!f) return "";
  if (/^img\/[A-Za-z0-9 _\-./]+\.(jpe?g|png|webp)$/i.test(f) && !f.includes("..")) return f;
  if (/^\/api\/productores\/[a-z0-9-]{1,60}\/foto(\?v=\d{1,15})?$/.test(f)) return f;
  return null;
}

// Ordena: el principal primero y después en el orden del panel
function ordenarProductores(lista) {
  return [...lista].sort((a, b) => (b.principal ? 1 : 0) - (a.principal ? 1 : 0));
}

function normalizarProductores(entrada) {
  if (!Array.isArray(entrada) || entrada.length === 0 || entrada.length > 30) {
    throw new Error("La lista de productores no es válida (entre 1 y 30).");
  }
  const usados = new Set();
  const lista = entrada.map((p, i) => {
    const nombre = textoCorto(p && p.nombre, 80);
    if (!nombre) throw new Error(`Al productor nº ${i + 1} le falta el nombre.`);
    let id = idProductor(p.id) || idProductor(nombre) || `productor-${i + 1}`;
    while (usados.has(id)) id = `${id}-${i + 1}`;
    usados.add(id);
    const foto = fotoProductorValida(p.foto);
    if (foto === null) throw new Error(`La foto de «${nombre}» no es válida: súbela con el botón o escribe una ruta tipo img/foto.jpg.`);
    const fincas = (Array.isArray(p.fincas) ? p.fincas : [])
      .map(f => ({ nombre: textoCorto(f && f.nombre, 60), altitud: textoCorto(f && f.altitud, 40) }))
      .filter(f => f.nombre)
      .slice(0, 10);
    return {
      id,
      nombre,
      tipo: TIPOS_PRODUCTOR.includes(p.tipo) ? p.tipo : "aliado",
      principal: Boolean(p.principal),
      activo: p.activo !== false,
      rol: textoCorto(p.rol, 80),
      texto: textoCorto(p.texto, 600),
      foto,
      municipio: textoCorto(p.municipio, 60),
      departamento: textoCorto(p.departamento, 60),
      fincas
    };
  });
  // Un solo principal: el primero marcado (si no hay ninguno, el primero de la lista)
  const iPrincipal = Math.max(0, lista.findIndex(p => p.principal));
  lista.forEach((p, i) => { p.principal = i === iPrincipal; });
  lista[iPrincipal].activo = true; // el principal siempre se ve
  return ordenarProductores(lista);
}

async function leerProductores() {
  try {
    const guardados = await redisGet("productores", null);
    if (Array.isArray(guardados) && guardados.length) return ordenarProductores(guardados);
  } catch (error) {
    console.error("No se pudieron leer los productores de Redis, se usan los de por defecto:", error);
  }
  return PRODUCTORES_DEFECTO;
}

// Lo que la web necesita saber del productor o productores de un lote (sin texto largo ni foto)
function productoresDelLote(lote, productores) {
  const ids = Array.isArray(lote.productores) ? lote.productores : [];
  let elegidos = ids.map(id => productores.find(p => p.id === id)).filter(Boolean);
  if (!elegidos.length) elegidos = productores.filter(p => p.principal).slice(0, 1);
  return elegidos.map(p => ({ id: p.id, nombre: p.nombre, tipo: p.tipo, municipio: p.municipio, departamento: p.departamento }));
}

// Público: productores activos, el principal primero
app.get("/api/productores", async (req, res) => {
  try {
    res.json((await leerProductores()).filter(p => p.activo));
  } catch (error) {
    console.error(error);
    res.json(PRODUCTORES_DEFECTO);
  }
});

app.get("/api/productores-admin", requiereAdmin, async (req, res) => {
  try {
    res.json(await leerProductores());
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudieron leer los productores" });
  }
});

app.put("/api/productores", requiereAdmin, async (req, res) => {
  let productores;
  try {
    productores = normalizarProductores(req.body && req.body.productores);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }
  try {
    await redisSet("productores", productores);
    res.json({ success: true, productores });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudieron guardar los productores" });
  }
});

// Foto subida desde el panel (ya reducida a JPEG en el navegador). Se guarda en Redis, no en el disco
// (Render borra el disco al reiniciar).
app.post("/api/productores/:id/foto", requiereAdmin, async (req, res) => {
  try {
    const id = idProductor(req.params.id);
    const imagen = String((req.body && req.body.imagen) || "");
    const m = imagen.match(/^data:image\/jpeg;base64,([A-Za-z0-9+/=]+)$/);
    if (!id || !m) return res.status(400).json({ error: "Imagen no válida (tiene que ser JPEG)." });
    if (Buffer.from(m[1], "base64").length > 700 * 1024) {
      return res.status(400).json({ error: "La foto es demasiado grande." });
    }
    await redisSet(`productor_foto:${id}`, m[1]);
    res.json({ success: true, foto: `/api/productores/${id}/foto?v=${Date.now()}` });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar la foto" });
  }
});

app.get("/api/productores/:id/foto", async (req, res) => {
  try {
    const id = idProductor(req.params.id);
    const base64 = id ? await redisGet(`productor_foto:${id}`, null) : null;
    if (!base64 || typeof base64 !== "string") return res.status(404).end();
    res.setHeader("Content-Type", "image/jpeg");
    // La dirección cambia (?v=…) cada vez que se sube otra foto: se puede guardar en caché mucho tiempo
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.send(Buffer.from(base64, "base64"));
  } catch (error) {
    console.error(error);
    res.status(500).end();
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - PRODUCTORES--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - PUBLICACIÓN EN TIENDA (QUÉ PROCESOS Y FORMATOS SE VEN)--------------------------------------------------------------------------------------------//

// Qué procesos y formatos se ofrecen en la tienda, en el orden en que aparecen. Vive en Redis (permanente),
// no en lotes.json: se cambia desde el panel admin sin pasar por GitHub. Un proceso/formato publicado sin
// lote activo con stock se muestra como "Próximamente". El nombre del proceso debe coincidir con el del lote.
const PUBLICACION_DEFECTO = {
  procesos: [
    { nombre: "Lavado doble fermentación", pesos: ["250"] },
    { nombre: "Natural", pesos: ["250"] },
    { nombre: "Honey", pesos: ["250"] }
  ]
};

// En grano o molido bajo pedido (se muele después de recibir el pedido). Solo se aceptan estas opciones.
const MOLIENDA_UNICA = "En grano";
const MOLIENDAS_VALIDAS = [
  "En grano",
  "Molido bajo pedido · Espresso (fina)",
  "Molido bajo pedido · Moka / italiana (media-fina)",
  "Molido bajo pedido · Filtro V60 / Chemex (media)",
  "Molido bajo pedido · Goteo / cafetera eléctrica (media)",
  "Molido bajo pedido · Prensa francesa (gruesa)"
];

async function leerPublicacion() {
  const guardada = await redisGet("tienda_publicacion", null);
  return guardada && Array.isArray(guardada.procesos) ? guardada : PUBLICACION_DEFECTO;
}

function pesoPublicado(publicacion, proceso, peso) {
  const fila = publicacion.procesos.find(p => p.nombre === proceso);
  return Boolean(fila && fila.pesos.includes(String(peso)));
}

app.get("/api/tienda-publicacion", async (req, res) => {
  try {
    res.json(await leerPublicacion());
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer la configuración de la tienda" });
  }
});

app.put("/api/tienda-publicacion", requiereAdmin, async (req, res) => {
  try {
    const entrada = req.body && Array.isArray(req.body.procesos) ? req.body.procesos : null;
    if (!entrada || entrada.length > 20) {
      return res.status(400).json({ error: "Lista de procesos no válida" });
    }

    const vistos = new Set();
    const procesos = [];

    for (const fila of entrada) {
      const nombre = String((fila && fila.nombre) || "").trim();
      if (!nombre || nombre.length > 60) {
        return res.status(400).json({ error: "Cada proceso necesita un nombre (máx. 60 caracteres)" });
      }
      if (vistos.has(nombre.toLowerCase())) {
        return res.status(400).json({ error: `El proceso "${nombre}" está repetido` });
      }
      vistos.add(nombre.toLowerCase());

      const pesos = PESOS_VALIDOS.filter(p => Array.isArray(fila.pesos) && fila.pesos.map(String).includes(p));
      procesos.push({ nombre, pesos });
    }

    const publicacion = { procesos };
    await redisSet("tienda_publicacion", publicacion);
    res.json({ success: true, publicacion });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar la configuración de la tienda" });
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - PUBLICACIÓN EN TIENDA--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - AVISO DEL RASCA (PASAPORTE)--------------------------------------------------------------------------------------------//

// Dónde está el rasca con el código del contenido exclusivo. No va impreso en la bolsa: se cambia desde el panel
// (pestaña Tienda) y lo usan el aviso de bienvenida del Pasaporte y los textos de acceso.
const AVISO_RASCA_DEFECTO = { activo: true, ubicacion: "debajo de la bolsa" };

async function leerAvisoRasca() {
  const guardado = await redisGet("aviso_rasca", null);
  return guardado && typeof guardado.ubicacion === "string" ? { ...AVISO_RASCA_DEFECTO, ...guardado } : AVISO_RASCA_DEFECTO;
}

app.get("/api/aviso-rasca", async (req, res) => {
  try {
    res.json(await leerAvisoRasca());
  } catch (error) {
    console.error(error);
    res.json(AVISO_RASCA_DEFECTO);
  }
});

app.put("/api/aviso-rasca", requiereAdmin, async (req, res) => {
  try {
    const ubicacion = String((req.body && req.body.ubicacion) || "").trim().replace(/\s+/g, " ");
    if (ubicacion.length < 3 || ubicacion.length > 80) {
      return res.status(400).json({ error: "Escribe dónde está el rasca (entre 3 y 80 caracteres), por ejemplo «debajo de la bolsa»." });
    }
    const aviso = { activo: Boolean(req.body.activo), ubicacion };
    await redisSet("aviso_rasca", aviso);
    res.json({ success: true, aviso });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar el aviso del rasca" });
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - AVISO DEL RASCA (PASAPORTE)--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - ENVÍO (GASTOS DE ENVÍO: PENÍNSULA Y BALEARES)--------------------------------------------------------------------------------------------//

// Los portes que cobramos junto con el café son una prestación accesoria de la venta (art. 78.Dos.2º
// LIVA): forman parte de la base imponible de la entrega y llevan su mismo tipo, el 10 %.
// Cada pedido guarda el tipo con el que se cobró (envio.tipo). Los pedidos anteriores a este cambio
// no lo tienen y se facturaron al 21 %: tipoIvaEnvio() los sigue tratando así para no alterar
// facturas ya emitidas.
const IVA_ENVIO_TIPO = 0.10;
const IVA_ENVIO_TIPO_ANTIGUO = 0.21;

function tipoIvaEnvio(envio) {
  const tipo = Number(envio && envio.tipo);
  return Number.isFinite(tipo) && tipo >= 0 ? tipo : IVA_ENVIO_TIPO_ANTIGUO;
}

// Gastos de envío por CAJAS y ZONA de Correos: el cálculo está en envios.js y todo lo que se puede
// cambiar (cajas, zonas, tarifas, IVA, suplementos) en config-envios.js. Aquí solo queda el importe
// de envío gratis (umbralGratis: café con su IVA incluido), que se edita desde el panel (pestaña Envío).
// Las tarifas antiguas guardadas en Redis (tarifaBase, tarifaBaleares) ya no se usan.
const CONFIG_ENVIO_DEFECTO = { umbralGratis: 60 };

async function leerConfigEnvio() {
  const guardada = (await redisGet("config_envio", CONFIG_ENVIO_DEFECTO)) || {};
  const umbral = Number(guardada.umbralGratis);
  return { umbralGratis: Number.isFinite(umbral) && umbral >= 0 ? umbral : CONFIG_ENVIO_DEFECTO.umbralGratis };
}

// Nombre del destino para la factura y Stripe («Península», «Baleares», «Portugal»...).
// Los pedidos antiguos solo guardan envio.zona = "peninsula" | "baleares".
function etiquetaZonaEnvio(envio) {
  if (envio && envio.etiqueta) return envio.etiqueta;
  const t = envios.CONFIG.territorios[envio && envio.zona];
  return t ? t.nombre : "Península";
}

// País del cliente: España salvo que el carrito diga Portugal
function paisCliente(cliente) {
  return String((cliente && cliente.pais) || "ES").toUpperCase() === "PT" ? "PT" : "ES";
}

// Envío de un pedido (siempre calculado aquí, nunca con lo que mande el navegador).
//  unidades: [{ peso: "250", cantidad }]; importeCafe: café con IVA (decide el envío gratis);
//  gruposIva: [{ tipo, valor }] para repartir el IVA del envío entre los tipos de los productos.
// Devuelve el objeto de envios.calcularEnvioPedido ({ ok, total, base, iva, desglose, cajas, ... }).
async function calcularEnvioServidor({ pais, codigoPostal, unidades, importeCafe, gruposIva, zonaFija }) {
  const { umbralGratis } = await leerConfigEnvio();
  return envios.calcularEnvioPedido({ pais, codigoPostal, unidades, importeCafe, umbralGratis, gruposIva, zonaFija });
}

// Líneas de IVA del envío de un pedido: una por tipo (normalmente solo la del 10 %).
// Los pedidos antiguos no tienen desglose: se usa su base/IVA/tipo de siempre.
function lineasIvaEnvio(envio) {
  if (!envio || envio.gratuito) return [];
  if (Array.isArray(envio.desglose) && envio.desglose.length) {
    return envio.desglose.map(d => ({ tipo: Number(d.tipo), base: Number(d.base), iva: Number(d.iva), total: Number(d.total) }));
  }
  return [{ tipo: tipoIvaEnvio(envio), base: Number(envio.base), iva: Number(envio.iva), total: Number(envio.total) }];
}

// Datos públicos: importe del envío gratis, plazo y precio más bajo (para los textos de la web).
// No incluye costes de Correos ni la tabla de zonas.
app.get("/api/config-envio", async (req, res) => {
  try {
    res.json({
      ...(await leerConfigEnvio()), ivaTipo: IVA_ENVIO_TIPO, plazo: envios.CONFIG.plazo, desde: envios.preciosDesde(),
      gratisEn: envios.CONFIG.envioGratisNombre || ""   // dónde vale el envío gratis («la Comunidad de Madrid»)
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer la configuración de envío" });
  }
});

app.put("/api/config-envio", requiereAdmin, async (req, res) => {
  try {
    const umbralGratis = Number(req.body.umbralGratis);
    if (!Number.isFinite(umbralGratis) || umbralGratis < 0) {
      return res.status(400).json({ error: "El importe mínimo para envío gratis no es válido" });
    }
    const config = { umbralGratis };
    await redisSet("config_envio", config);
    res.json({ success: true, config });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar la configuración de envío" });
  }
});

// Tabla de precios por zona y caja para el panel (con costes de Correos: solo administración)
app.get("/api/envio/tabla", requiereAdmin, (req, res) => {
  const cfg = envios.CONFIG;
  const nombres = {
    "1": "Madrid", "2": "Provincias limítrofes", "3": "Resto de la Península", "3+": "Península larga distancia",
    "4": "Mallorca, Ceuta y Melilla", "4+": "Menorca, Ibiza y Formentera", "5": "Gran Canaria y Tenerife",
    "5+": "Resto de Canarias", "7": "Portugal peninsular"
  };
  const cerradas = { "5": "canarias", "5+": "canarias" };
  const cajas = Object.entries(cfg.cajas).map(([id, c]) => {
    const peso = envios.pesoFacturable(id, c.bolsas);
    return { id, nombre: c.nombre, medidas: `${c.largo}×${c.ancho}×${c.alto} cm`, tramo: peso.tramo, hastaKg: cfg.tramosKg[peso.tramo] };
  });
  const zonas = Object.keys(cfg.tarifas).map(zona => ({
    zona, nombre: nombres[zona] || "",
    ventaActiva: !(cerradas[zona] && cfg.territorios[cerradas[zona]].ventaActiva === false),
    precios: cajas.map(c => {
      const coste = cfg.tarifas[zona][c.tramo];
      return { coste, cliente: envios.precioClienteCent(Math.round(coste * 100)) / 100 };
    })
  }));
  res.json({ plazo: cfg.plazo, factor: cfg.factorPrecioCliente, cajas, zonas });
});

// Precio del envío para el carrito (se llama al cambiar las bolsas, el país o el código postal).
// Solo sirve para enseñarlo: al pagar se vuelve a calcular con los precios reales del catálogo.
// Responde únicamente lo que puede ver el cliente (precio con IVA, plazo y avisos).
app.post("/api/envio/calcular", async (req, res) => {
  try {
    const b = req.body || {};
    const items = Array.isArray(b.carrito) ? b.carrito.slice(0, 50) : [];
    const unidades = [];
    for (const item of items) {
      if (!item || item.tipo === "regalo") continue;
      if (item.tipo === "suscripcion") { unidades.push({ peso: PESO_SUSCRIPCION, cantidad: BOLSAS_SUSCRIPCION }); continue; }
      unidades.push({ peso: String(item.peso || ""), cantidad: Number(item.cantidad) });
    }
    if (!unidades.length) return res.json({ ok: false, error: "El carrito está vacío." });
    const importeCafe = Math.max(0, Number(b.importeCafe) || 0);
    const r = await calcularEnvioServidor({
      pais: String(b.pais || "ES").slice(0, 2), codigoPostal: String(b.codigoPostal || "").slice(0, 10),
      unidades, importeCafe, gruposIva: [{ tipo: IVA_TIPO, valor: importeCafe }]
    });
    const publico = envios.envioParaCliente(r);
    if (publico.ok) publico.umbralGratis = (await leerConfigEnvio()).umbralGratis;
    res.json(publico);
  } catch (error) {
    console.error(error);
    res.status(500).json({ ok: false, error: "No se pudo calcular el envío" });
  }
});

// Código privado de ENTREGA EN MANO (familia, amigos, vecinos): quien lo escribe en el carrito no paga
// envío porque el café se le lleva en mano o lo recoge en persona. Se guarda aparte («config_entrega_mano»)
// para que no salga en /api/config-envio, que es público. Solo se edita desde el panel (pestaña Envío).
const CONFIG_ENTREGA_MANO_DEFECTO = { codigo: "ESTRELLA-2026", activo: true };

function normalizarCodigoEntregaMano(valor) {
  return String(valor || "").trim().toUpperCase();
}

async function leerConfigEntregaMano() {
  return { ...CONFIG_ENTREGA_MANO_DEFECTO, ...(await redisGet("config_entrega_mano", CONFIG_ENTREGA_MANO_DEFECTO)) };
}

async function esCodigoEntregaMano(codigo) {
  const c = await leerConfigEntregaMano();
  const escrito = normalizarCodigoEntregaMano(codigo);
  return Boolean(c.activo && c.codigo && escrito && escrito === normalizarCodigoEntregaMano(c.codigo));
}

app.get("/api/config-entrega-mano", requiereAdmin, async (req, res) => {
  try {
    res.json(await leerConfigEntregaMano());
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer el código de entrega en mano" });
  }
});

app.put("/api/config-entrega-mano", requiereAdmin, async (req, res) => {
  try {
    const codigo = normalizarCodigoEntregaMano(req.body && req.body.codigo);
    const activo = Boolean(req.body && req.body.activo);
    if (!/^[A-Z0-9-]{4,30}$/.test(codigo)) {
      return res.status(400).json({ error: "El código tiene que tener entre 4 y 30 letras, números o guiones (sin espacios)" });
    }
    if (/^(REGALO|BIENVENIDA)-/.test(codigo)) {
      return res.status(400).json({ error: "El código no puede empezar por REGALO- ni BIENVENIDA-" });
    }
    const config = { codigo, activo };
    await redisSet("config_entrega_mano", config);
    res.json({ success: true, config });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar el código de entrega en mano" });
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - ENVÍO--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - STOCK Y PEDIDOS (UPSTASH REDIS, INSTANTÁNEO Y PERMANENTE)--------------------------------------------------------------------------------------------//

const REDIS_URL = process.env.UPSTASH_REDIS_REST_URL;
const REDIS_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;

function redisConfigurado() {
  return Boolean(REDIS_URL && REDIS_TOKEN);
}

async function redisGet(key, porDefecto) {
  if (!redisConfigurado()) return porDefecto;

  const response = await fetch(`${REDIS_URL}/get/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
  });

  if (!response.ok) throw new Error(`Redis GET "${key}" falló`);

  const data = await response.json();
  return data.result ? JSON.parse(data.result) : porDefecto;
}

async function redisSet(key, valor) {
  if (!redisConfigurado()) throw new Error("UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN no configurados");

  const response = await fetch(`${REDIS_URL}/set/${encodeURIComponent(key)}`, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "text/plain" },
    body: JSON.stringify(valor)
  });

  if (!response.ok) throw new Error(`Redis SET "${key}" falló`);
}

// Cualquier comando de Redis (INCR, RPUSH, LRANGE, SET ... NX PX, EVAL...) enviado como array JSON.
async function redisComando(...args) {
  if (!redisConfigurado()) throw new Error("UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN no configurados");

  const response = await fetch(REDIS_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${REDIS_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(args.map(String))
  });

  if (!response.ok) throw new Error(`Redis ${args[0]} falló`);

  const data = await response.json();
  return data.result;
}

// Ejecuta fn() en exclusiva entre todas las peticiones (p. ej. dos pagos confirmados a la vez).
async function conBloqueo(clave, fn, { esperaMs = 15000, duracionMs = 30000 } = {}) {
  const token = crypto.randomUUID();
  const limite = Date.now() + esperaMs;

  while ((await redisComando("SET", clave, token, "NX", "PX", duracionMs)) !== "OK") {
    if (Date.now() > limite) throw new Error(`No se pudo obtener el bloqueo "${clave}"`);
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  try {
    return await fn();
  } finally {
    // Solo se libera si sigue siendo nuestro (si caducó, otro proceso puede tenerlo ya).
    await redisComando("EVAL", "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end", 1, clave, token);
  }
}

// stockReal: { "DM-2026-001": { "250": 10, "500": 20, "1000": 12 }, ... } -> unidades físicas reales
// reservado: misma forma -> unidades vendidas y pagadas pero aún no enviadas
async function leerStockReal() { return redisGet("stock_real", {}); }
async function leerReservado() { return redisGet("stock_reservado", {}); }
async function leerPedidos() { return redisGet("pedidos", []); }
async function leerMovimientos() { return redisGet("movimientos", []); }
// clientes: { "DNI/CIF normalizado": { tipo, nombre, apellidos, dni, ..., facturas: [...] }, ... }
async function leerClientes() { return redisGet("clientes", {}); }

function vacioParaCodigo(mapa, codigo) {
  return mapa[codigo] || { "250": 0, "500": 0, "1000": 0 };
}

async function registrarMovimiento(movimiento) {
  const movimientos = await leerMovimientos();
  movimientos.push({ fecha: new Date().toISOString(), ...movimiento });
  await redisSet("movimientos", movimientos);
}

async function construirLotesConStock() {
  const catalogo = await leerCatalogo();

  let stockReal = {};
  let reservado = {};

  try {
    stockReal = await leerStockReal();
    reservado = await leerReservado();
  } catch (error) {
    console.error("No se pudo leer el stock en vivo, se muestra todo sin stock:", error);
  }

  const lotes = {};

  for (const codigo of Object.keys(catalogo)) {
    const real = vacioParaCodigo(stockReal, codigo);
    const res_ = vacioParaCodigo(reservado, codigo);

    const stock = {};
    for (const peso of PESOS_VALIDOS) {
      const r = Number(real[peso] || 0);
      const rv = Number(res_[peso] || 0);
      stock[peso] = { real: r, reservado: rv, disponible: Math.max(0, r - rv) };
    }

    lotes[codigo] = { ...catalogo[codigo], fichaCata: fs.existsSync(rutaFichaDeLote({ ...catalogo[codigo], codigo })), stock };
  }

  return lotes;
}

// Público: solo expone "disponible" (nunca las unidades reales/reservadas) para no filtrar el inventario interno.
app.get("/api/lotes", async (req, res) => {
  try {
    const lotesCompletos = await construirLotesConStock();
    const productores = await leerProductores();
    const lotes = {};

    for (const codigo of Object.keys(lotesCompletos)) {
      // Los lotes de prueba (muestras, no comerciales) nunca salen en la web pública.
      if (esLoteDePrueba(lotesCompletos[codigo])) continue;

      // El código secreto del rasca nunca sale en la información pública de los lotes.
      const { stock, codigoAcceso, ...resto } = lotesCompletos[codigo];
      const stockPublico = {};

      for (const peso of PESOS_VALIDOS) {
        stockPublico[peso] = stock[peso].disponible;
      }

      lotes[codigo] = { ...resto, stock: stockPublico, productoresInfo: productoresDelLote(resto, productores) };
    }

    res.json(lotes);

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer el inventario" });
  }
});

// Ficha de cata para el visor de cata.html. Solo responde a lotes del catálogo (el código nunca se usa
// como ruta libre) y a peticiones del visor: abrir la URL directamente en el navegador no devuelve el PDF.
app.get("/api/cata/:codigo", async (req, res) => {
  const catalogo = await leerCatalogo();
  const lote = catalogo[req.params.codigo];

  if (!lote || esLoteDePrueba(lote) || req.get("x-visor-cata") !== "1") {
    return res.status(404).json({ error: "Ficha de cata no disponible" });
  }

  const ruta = rutaFichaDeLote(lote);
  if (!fs.existsSync(ruta)) {
    return res.status(404).json({ error: "Ficha de cata no disponible" });
  }

  res.setHeader("Content-Type", "application/pdf");
  res.setHeader("Content-Disposition", "inline");
  res.setHeader("Cache-Control", "no-store");
  res.sendFile(ruta);
});

// ---- Autocompletado de direcciones (carrito): callejero oficial de CartoCiudad (IGN, Gobierno de España) ----
// La consulta la hace el servidor (el navegador del cliente no se conecta a terceros). Gratis y sin clave.
const DIRECCIONES_MAX = 120;                      // consultas por IP...
const DIRECCIONES_VENTANA_MS = 10 * 60 * 1000;    // ...cada 10 minutos

app.get("/api/direcciones", async (req, res) => {
  const q = String(req.query.q || "").trim().slice(0, 120);
  if (q.length < 4) return res.json([]);
  const clave = `direcciones|${ipCliente(req)}`;
  if (vecesEnVentana(clave, DIRECCIONES_VENTANA_MS) >= DIRECCIONES_MAX) return res.json([]);
  registrarVez(clave);
  try {
    const url = "https://www.cartociudad.es/geocoder/api/geocoder/candidates?limit=8&q=" + encodeURIComponent(q);
    const control = new AbortController();
    const espera = setTimeout(() => control.abort(), 5000);
    const respuesta = await fetch(url, { signal: control.signal });
    clearTimeout(espera);
    if (!respuesta.ok) return res.json([]);
    const lista = await respuesta.json();
    const vistas = new Set();
    const resultado = [];
    for (const c of Array.isArray(lista) ? lista : []) {
      if (!c || !c.address || !["portal", "callejero"].includes(c.type)) continue;
      const direccion = String(c.address).split(",")[0].trim().toUpperCase();
      const item = {
        direccion,
        cp: c.postalCode ? String(c.postalCode) : "",
        localidad: String(c.poblacion || c.muni || "").toUpperCase(),
        provincia: String(c.province || "").toUpperCase()
      };
      const id = `${item.direccion}|${item.cp}|${item.localidad}`;
      if (vistas.has(id)) continue;
      vistas.add(id);
      resultado.push(item);
    }
    res.setHeader("Cache-Control", "no-store");
    res.json(resultado.slice(0, 8));
  } catch (error) {
    res.json([]);   // si el servicio no responde, el cliente escribe la dirección a mano
  }
});

// ---- Contenido exclusivo del Pasaporte (código secreto del rasca de cada bolsa) ----

// «K7M4-QX9P», «k7m4 qx9p» → «K7M4QX9P» (se ignoran guiones, espacios y mayúsculas al teclearlo).
function normalizarCodigoAcceso(valor) {
  return String(valor || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

const ACCESO_MAX_FALLOS = 10;                 // intentos fallidos por IP...
const ACCESO_VENTANA_MS = 15 * 60 * 1000;     // ...cada 15 minutos (para que no se pueda adivinar probando)

async function loteDeCodigoAcceso(req, res) {
  const claveFallos = `acceso-fallo|${ipCliente(req)}`;
  if (vecesEnVentana(claveFallos, ACCESO_VENTANA_MS) >= ACCESO_MAX_FALLOS) {
    res.status(429).json({ error: "Demasiados intentos. Espera unos minutos y vuelve a probar." });
    return null;
  }
  const codigo = normalizarCodigoAcceso(req.body && req.body.codigo);
  const catalogo = await leerCatalogo();
  const lote = codigo ? Object.values(catalogo).find(l => normalizarCodigoAcceso(l.codigoAcceso) === codigo) : null;
  if (!lote || lote.estado === "archivado" || esLoteDePrueba(lote)) {
    registrarVez(claveFallos);
    res.status(404).json({ error: "Código no válido. Revisa el código del rasca de tu bolsa." });
    return null;
  }
  return lote;
}

// Comprueba el código del rasca y devuelve los datos públicos del lote para la página de contenido exclusivo.
app.post("/api/acceso", async (req, res) => {
  try {
    const lote = await loteDeCodigoAcceso(req, res);
    if (!lote) return;
    const { codigoAcceso, precios, ...publico } = lote;
    res.json({ ...publico, fichaCata: fs.existsSync(rutaFichaDeLote(lote)), productoresInfo: productoresDelLote(lote, await leerProductores()) });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo comprobar el código" });
  }
});

// Ficha de cata del contenido exclusivo (con el código del rasca, para el visor de contenido-exclusivo.html).
app.post("/api/acceso/cata", async (req, res) => {
  try {
    const lote = await loteDeCodigoAcceso(req, res);
    if (!lote) return;
    const ruta = rutaFichaDeLote(lote);
    if (!fs.existsSync(ruta)) {
      return res.status(404).json({ error: "Ficha de cata no disponible" });
    }
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", "inline");
    res.setHeader("Cache-Control", "no-store");
    res.sendFile(ruta);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer la ficha de cata" });
  }
});

// Dirección FIJA del QR impreso en todas las bolsas: aurinegracafe.com/lote → Pasaporte, «Contenido exclusivo».
// Es fija a propósito: si algún día cambia la página, se cambia aquí y las bolsas ya impresas siguen valiendo.
app.get("/lote", (req, res) => {
  res.redirect(302, "/pasaporte.html#exclusivo");
});

// Dirección corta que llevan los QR impresos (fichas, empaques): aurinegracafe.com/lote/DM-2026-001.
// Es fija a propósito: si algún día cambia la página de la ficha, se cambia aquí y los QR ya impresos siguen valiendo.
app.get("/lote/:codigo", async (req, res) => {
  const codigo = String(req.params.codigo).trim().toUpperCase();
  const catalogo = await leerCatalogo();

  // Si el lote se renombró, la dirección con el nombre viejo lleva a su ficha con el nombre nuevo.
  const actual = catalogo[codigo]
    ? codigo
    : Object.keys(catalogo).find(c => (catalogo[c].codigosAnteriores || []).includes(codigo));

  if (!actual || esLoteDePrueba(catalogo[actual])) {
    return res.redirect(302, "/pasaporte.html");
  }

  res.redirect(302, `/ficha-cata.html?lote=${encodeURIComponent(actual)}`);
});

// Renombrar un lote (p. ej. DM-2026-001 → DM-2026-000). Pasa al nombre nuevo la ficha del catálogo y su stock.
// El código del rasca va dentro de la ficha, así que sigue funcionando igual; el QR del empaque (/lote) no lleva
// el nombre del lote. Los pedidos ya hechos conservan el nombre que tenían (son historial).
app.post("/api/lotes/renombrar", requiereAdmin, async (req, res) => {
  try {
    const viejo = String((req.body && req.body.viejo) || "").trim();
    const nuevo = String((req.body && req.body.nuevo) || "").trim().toUpperCase().replace(/\s+/g, "-");

    if (!/^[A-Z0-9][A-Z0-9-]{1,39}$/.test(nuevo)) {
      return res.status(400).json({ error: "El nombre nuevo solo puede llevar letras, números y guiones (por ejemplo DM-2026-000)." });
    }

    const catalogo = await leerCatalogo();
    if (!catalogo[viejo]) {
      return res.status(404).json({ error: `No existe el lote "${viejo}". Guarda el catálogo y vuelve a intentarlo.` });
    }
    if (nuevo === viejo) {
      return res.status(400).json({ error: "El nombre nuevo es igual al actual." });
    }
    if (catalogo[nuevo] || Object.values(catalogo).some(l => (l.codigosAnteriores || []).includes(nuevo) && l.codigo !== viejo)) {
      return res.status(400).json({ error: `Ya hay un lote que se llama o se llamó "${nuevo}". Elige otro nombre.` });
    }

    const stockReal = await leerStockReal();
    const reservado = await leerReservado();

    // Con bolsas pagadas pendientes de enviar no se renombra: al enviarlas se descuentan con el nombre del pedido.
    const pendientes = Object.values(reservado[viejo] || {}).reduce((s, n) => s + Number(n || 0), 0);
    if (pendientes > 0) {
      return res.status(400).json({ error: `El lote "${viejo}" tiene ${pendientes} bolsa(s) pagadas pendientes de enviar. Envíalas antes de renombrarlo.` });
    }

    // Catálogo: mismo orden, la ficha cambia de nombre y recuerda el anterior.
    const nuevoCatalogo = {};
    for (const codigo of Object.keys(catalogo)) {
      if (codigo !== viejo) {
        nuevoCatalogo[codigo] = catalogo[codigo];
        continue;
      }
      const anteriores = [viejo, ...(catalogo[viejo].codigosAnteriores || [])].filter(c => c !== nuevo);
      nuevoCatalogo[nuevo] = { ...catalogo[viejo], codigo: nuevo, codigosAnteriores: [...new Set(anteriores)].slice(0, 10) };
    }
    await guardarCatalogo(nuevoCatalogo);

    // Stock: las unidades pasan al nombre nuevo
    if (stockReal[viejo]) {
      stockReal[nuevo] = stockReal[viejo];
      delete stockReal[viejo];
      await redisSet("stock_real", stockReal);
    }
    if (reservado[viejo]) {
      delete reservado[viejo];
      await redisSet("stock_reservado", reservado);
    }

    await registrarMovimiento({ tipo: "renombrar_lote", codigo: nuevo, peso: "", campo: "nombre", anterior: viejo, nuevo, diferencia: 0 });

    res.json({ success: true, viejo, nuevo });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo renombrar el lote" });
  }
});

// Privado: detalle real/reservado/disponible para el panel de administración.
app.get("/api/lotes-admin", requiereAdmin, async (req, res) => {
  try {
    res.json(await construirLotesConStock());
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer el inventario" });
  }
});

app.put("/api/stock", requiereAdmin, async (req, res) => {
  try {
    const { codigo, peso, real } = req.body;

    if (!codigo || !PESOS_VALIDOS.includes(String(peso))) {
      return res.status(400).json({ error: "Lote o formato inválido" });
    }

    const unidades = Number(real);
    if (!Number.isInteger(unidades) || unidades < 0) {
      return res.status(400).json({ error: "El stock real debe ser un número entero mayor o igual a 0" });
    }

    const stockReal = await leerStockReal();
    stockReal[codigo] = vacioParaCodigo(stockReal, codigo);
    const anterior = Number(stockReal[codigo][peso] || 0);
    stockReal[codigo][peso] = unidades;

    await redisSet("stock_real", stockReal);

    if (anterior !== unidades) {
      await registrarMovimiento({
        codigo,
        peso,
        tipo: "ajuste_manual",
        campo: "real",
        anterior,
        nuevo: unidades,
        diferencia: unidades - anterior
      });
    }

    res.json({ success: true });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo actualizar el stock" });
  }
});

// Venta facturada desde el ERP (en efectivo, a una empresa, en mano...): resta las bolsas del stock real de la web,
// porque salen ya. Una rectificativa (cantidades en negativo) las devuelve al stock. "clave" identifica la factura
// del ERP: la misma factura nunca descuenta dos veces aunque el ERP repita la petición.
// Con comprobar=true solo mira si hay stock disponible (antes de emitir la factura) y no cambia nada.
class ErrorStockErp extends Error {}

app.post("/api/stock/factura-erp", requiereAdmin, async (req, res) => {
  try {
    const { clave, factura, items, comprobar } = req.body || {};
    if (!/^[A-Za-z0-9_-]{8,80}$/.test(String(clave || ""))) {
      return res.status(400).json({ error: "Falta la clave de la factura del ERP" });
    }
    if (!Array.isArray(items) || items.length === 0 || items.length > 50) {
      return res.status(400).json({ error: "La factura no trae bolsas de café de la web" });
    }

    const catalogo = await leerCatalogo();
    const cantidades = {};   // "lote|peso" -> unidades (negativas = devolución)
    for (const item of items) {
      const lote = String((item && item.lote) || "");
      const peso = String((item && item.peso) || "");
      const cantidad = Number(item && item.cantidad);
      if (!catalogo[lote]) return res.status(400).json({ error: `El lote ${lote} no existe en la web` });
      if (!PESOS_VALIDOS.includes(peso)) return res.status(400).json({ error: `Formato ${peso} g no válido en el lote ${lote}` });
      if (!Number.isInteger(cantidad) || cantidad === 0) {
        return res.status(400).json({ error: `La cantidad de ${lote} (${peso} g) debe ser un número entero de bolsas` });
      }
      cantidades[`${lote}|${peso}`] = (cantidades[`${lote}|${peso}`] || 0) + cantidad;
    }
    const textoFactura = String(factura || "").slice(0, 40);

    const resultado = await conBloqueo("bloqueo:stock-erp", async () => {
      const hechas = await redisGet("stock_facturas_erp", {});
      if (hechas[clave]) return { yaHecho: true };

      const stockReal = await leerStockReal();
      const reservado = await leerReservado();
      for (const [lotePeso, cantidad] of Object.entries(cantidades)) {
        if (cantidad <= 0) continue;
        const [lote, peso] = lotePeso.split("|");
        const real = Number(vacioParaCodigo(stockReal, lote)[peso] || 0);
        const disponible = Math.max(0, real - Number(vacioParaCodigo(reservado, lote)[peso] || 0));
        if (cantidad > disponible) {
          throw new ErrorStockErp(`No hay stock suficiente de ${lote} (${peso === "1000" ? "1 kg" : peso + " g"}): ` +
            `quedan ${disponible} bolsas disponibles y la factura lleva ${cantidad}`);
        }
      }
      if (comprobar) return { comprobado: true };

      const movimientos = await leerMovimientos();
      const ahora = new Date().toISOString();
      for (const [lotePeso, cantidad] of Object.entries(cantidades)) {
        const [lote, peso] = lotePeso.split("|");
        stockReal[lote] = vacioParaCodigo(stockReal, lote);
        const anterior = Number(stockReal[lote][peso] || 0);
        const nuevo = Math.max(0, anterior - cantidad);
        stockReal[lote][peso] = nuevo;
        movimientos.push({
          fecha: ahora, codigo: lote, peso, tipo: cantidad > 0 ? "venta_erp" : "devolucion_erp", campo: "real",
          anterior, nuevo, diferencia: nuevo - anterior, observaciones: `Factura ${textoFactura} (ERP)`
        });
      }
      hechas[clave] = { factura: textoFactura, fecha: ahora };
      await redisSet("stock_real", stockReal);
      await redisSet("movimientos", movimientos);
      await redisSet("stock_facturas_erp", hechas);
      return { descontado: true };
    });

    res.json({ success: true, ...resultado });

  } catch (error) {
    if (error instanceof ErrorStockErp) return res.status(400).json({ error: error.message });
    console.error("No se pudo descontar el stock de la factura del ERP:", error);
    res.status(500).json({ error: "No se pudo descontar el stock" });
  }
});

// Paso único de "pruebas -> operación real": borra pedidos, reservas, movimientos, clientes y los
// contadores de documentos del año (para que la primera factura real sea FACT-AAAA-0001) y fija el
// inventario inicial. Devuelve una copia de todo lo borrado para guardarla antes de perderlo.
const CLAVES_CONTADORES = ["fact", "alb", "ped", "fm", "r"]; // fm: facturas de mayoristas del ERP · r: rectificativas

async function redisDel(key) {
  if (!redisConfigurado()) throw new Error("UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN no configurados");

  const response = await fetch(`${REDIS_URL}/del/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
  });

  if (!response.ok) throw new Error(`Redis DEL "${key}" falló`);
}

app.post("/api/iniciar-operacion", requiereAdmin, async (req, res) => {
  try {
    // Con VERI*FACTU las facturas emitidas y sus registros no se pueden borrar ni renumerar.
    if (VERIFACTU.activo) {
      return res.status(400).json({ error: "Con VERI*FACTU activo no se pueden borrar pedidos, facturas ni contadores." });
    }

    const { confirmacion, stockInicial } = req.body;

    if (confirmacion !== "EMPEZAR") {
      return res.status(400).json({ error: 'Escribe EMPEZAR para confirmar' });
    }

    const catalogo = await leerCatalogo();
    const nuevoStock = {};

    for (const codigo of Object.keys(catalogo)) {
      nuevoStock[codigo] = { "250": 0, "500": 0, "1000": 0 };

      for (const peso of PESOS_VALIDOS) {
        const unidades = Number((stockInicial && stockInicial[codigo] && stockInicial[codigo][peso]) || 0);
        if (!Number.isInteger(unidades) || unidades < 0) {
          return res.status(400).json({ error: `Stock inválido en ${codigo} (${peso} g): debe ser un entero mayor o igual a 0` });
        }
        nuevoStock[codigo][peso] = unidades;
      }
    }

    const año = new Date().getFullYear();
    const clavesContador = CLAVES_CONTADORES.map(p => `contador_${p}_${año}`);

    const backup = {
      generadoEn: new Date().toISOString(),
      motivo: "Copia antes de iniciar la operación real (datos de pruebas)",
      stock_real: await leerStockReal(),
      stock_reservado: await leerReservado(),
      pedidos: await leerPedidos(),
      movimientos: await leerMovimientos(),
      clientes: await leerClientes(),
      contadores: {}
    };

    for (const clave of clavesContador) {
      backup.contadores[clave] = await redisGet(clave, null);
    }

    const fecha = new Date().toISOString();
    const movimientos = [];

    for (const codigo of Object.keys(nuevoStock)) {
      for (const peso of PESOS_VALIDOS) {
        if (nuevoStock[codigo][peso] > 0) {
          movimientos.push({
            fecha,
            codigo,
            peso,
            tipo: "inventario_inicial",
            campo: "real",
            anterior: 0,
            nuevo: nuevoStock[codigo][peso],
            diferencia: nuevoStock[codigo][peso]
          });
        }
      }
    }

    await redisSet("stock_real", nuevoStock);
    await redisSet("stock_reservado", {});
    await redisSet("pedidos", []);
    await redisSet("movimientos", movimientos);
    await redisSet("clientes", {});
    for (const clave of clavesContador) {
      await redisDel(clave);
    }

    res.json({ success: true, backup });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo iniciar la operación" });
  }
});

app.get("/api/movimientos", requiereAdmin, async (req, res) => {
  try {
    const movimientos = await leerMovimientos();
    res.json(movimientos.slice().reverse()); // más recientes primero
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudieron leer los movimientos" });
  }
});

//-------------------------------------------------------------------------------------------------ABRE - COMPROBAR TITULAR DEL DNI/CIF (mientras se rellena el formulario del carrito)--------------------------------------------------------------------------------------------//
// Responde solo "ok" o "este documento es de otra persona/empresa": nunca dice a nombre de quién está.
// "No registrado" y "registrado con este mismo nombre" dan la misma respuesta, para no revelar quién es cliente.
// Limitado a 30 consultas por hora por IP para que no se pueda ir probando documentos.
function mensajeTitularDistinto(cliente) {
  const esEmpresa = cliente.tipoCliente === "empresa";
  return `Este ${esEmpresa ? "CIF" : "DNI/NIF/NIE"} ya está registrado a nombre de otra ${esEmpresa ? "empresa" : "persona"}. ` +
         `Revisa el documento o, si es correcto, escríbenos a ${EMPRESA.email} o por WhatsApp al ${EMPRESA.telefono}.`;
}

app.post("/api/comprobar-titular", async (req, res) => {
  try {
    const claveIp = `titular|${ipCliente(req)}`;
    if (vecesEnVentana(claveIp, 60 * 60 * 1000) >= 30) {
      return res.json({ ok: true }); // pasado el límite no se comprueba aquí (se vuelve a comprobar al pagar)
    }
    registrarVez(claveIp);

    const b = req.body || {};
    const cliente = {
      tipoCliente: b.tipoCliente === "empresa" ? "empresa" : "particular",
      dni: String(b.dni || "").slice(0, 20),
      nombre: String(b.nombre || "").replace(/[<>]/g, "").slice(0, 100),
      apellidos: String(b.apellidos || "").replace(/[<>]/g, "").slice(0, 100)
    };
    if (!claveCliente(cliente) || !cliente.nombre.trim()) return res.json({ ok: true });

    const clientes = await leerClientes();
    const ficha = clientes[claveCliente(cliente)];
    if (ficha && !mismoTitular(ficha, cliente)) {
      return res.json({ ok: false, campo: "dni", error: mensajeTitularDistinto(cliente) });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error("No se pudo comprobar el titular del DNI/CIF:", error);
    res.json({ ok: true }); // si falla la base de datos no se bloquea al cliente (se vuelve a comprobar al pagar)
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - COMPROBAR TITULAR DEL DNI/CIF--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - AVÍSAME CUANDO ESTÉ DISPONIBLE (interesados / clientes potenciales)--------------------------------------------------------------------------------------------//
// Desde la tienda, en un producto "Próximamente", el visitante deja su contacto para que le avisemos.
// Se guarda en Redis ("avisos_disponibilidad") con su consentimiento (RGPD):
//   - aceptaAviso (obligatorio): solo para avisarle de ese producto.
//   - aceptaNovedades (opcional): además, recibir novedades y ofertas → base de clientes potenciales.

const MAX_AVISOS = 5000;

async function leerAvisos() { return redisGet("avisos_disponibilidad", []); }

function textoCorto(valor, max) {
  return String(valor == null ? "" : valor).trim().slice(0, max);
}

app.post("/api/avisos-disponibilidad", async (req, res) => {
  try {
    const b = req.body || {};

    // Campo trampa invisible: si viene relleno es un bot. Respondemos OK sin guardar nada.
    if (b.web) return res.json({ success: true });

    // Como mucho 5 avisos por hora desde la misma IP
    const claveIp = `avisos|${ipCliente(req)}`;
    if (vecesEnVentana(claveIp, 60 * 60 * 1000) >= 5) {
      return res.status(429).json({ error: "Has enviado varios avisos seguidos. Inténtalo más tarde." });
    }
    registrarVez(claveIp);

    const preferencia = ["email", "whatsapp", "sms"].includes(b.preferencia) ? b.preferencia : "email";
    const email = textoCorto(b.email, 120).toLowerCase();
    const telefono = textoCorto(b.telefono, 20).replace(/[\s-]/g, "");
    const nombre = textoCorto(b.nombre, 80);
    const proceso = textoCorto(b.proceso, 60);
    const lote = textoCorto(b.lote, 40);
    const peso = ["250", "500", "1000"].includes(String(b.peso)) ? String(b.peso) : "";

    if (b.aceptaAviso !== true) return res.status(400).json({ error: "Tienes que aceptar que guardemos tus datos para avisarte." });
    if (!proceso || !peso) return res.status(400).json({ error: "Falta el producto." });
    if (preferencia === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "El email no es válido." });
    if (preferencia !== "email" && !/^[67]\d{8}$/.test(telefono)) return res.status(400).json({ error: "El móvil no es válido (9 dígitos, empieza por 6 o 7)." });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: "El email no es válido." });
    if (telefono && !/^[67]\d{8}$/.test(telefono)) return res.status(400).json({ error: "El móvil no es válido." });

    const avisos = await leerAvisos();

    // Misma persona y mismo producto: se actualiza en vez de duplicar
    const contacto = email || telefono;
    const existente = avisos.find(a =>
      (a.email || a.telefono) === contacto && a.proceso === proceso && a.peso === peso && (a.lote || "") === lote && !a.avisado
    );

    const ahora = new Date().toISOString();
    if (existente) {
      Object.assign(existente, { nombre: nombre || existente.nombre, email, telefono, preferencia, aceptaNovedades: b.aceptaNovedades === true, actualizado: ahora });
    } else {
      if (avisos.length >= MAX_AVISOS) return res.status(503).json({ error: "Ahora mismo no podemos guardar más avisos. Escríbenos por WhatsApp." });
      avisos.push({
        id: crypto.randomUUID(),
        fecha: ahora,
        nombre, email, telefono, preferencia,
        proceso, lote, peso,
        aceptaAviso: true,
        aceptaNovedades: b.aceptaNovedades === true,
        avisado: false
      });
    }

    await redisSet("avisos_disponibilidad", avisos);

    // Email a la empresa por cada interesado nuevo, con un máximo de 30 al día (el resto se ven en el panel)
    if (!existente && vecesEnVentana("avisos-email", 24 * 60 * 60 * 1000) < 30) {
      registrarVez("avisos-email");
      try {
        await enviarCorreo({
          from: REMITENTE_EMAIL,
          to: process.env.AVISO_PEDIDOS_EMAIL || EMPRESA.email,
          subject: `🔔 Nuevo interesado: ${proceso} ${peso === "1000" ? "1 kg" : peso + " g"}`,
          html: `
            <p><strong>${escaparHtml(nombre || "Sin nombre")}</strong> quiere que le avisemos cuando esté disponible
               <strong>${escaparHtml(proceso)}${lote ? " · Lote " + escaparHtml(lote) : ""} · ${peso === "1000" ? "1 kg" : peso + " g"}</strong>.</p>
            <p>Avisar por: ${escaparHtml(ETIQUETA_PREFERENCIA[preferencia])} · ${escaparHtml([email, telefono].filter(Boolean).join(" · "))}</p>
            <p>Acepta recibir novedades: ${b.aceptaNovedades === true ? "Sí" : "No"}</p>
            <p>Lo tienes en el panel, pestaña «Interesados».</p>
          `
        });
      } catch (error) {
        console.error("No se pudo enviar el aviso de nuevo interesado:", error);
      }
    }

    res.json({ success: true });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar el aviso. Inténtalo de nuevo." });
  }
});

app.get("/api/avisos-disponibilidad", requiereAdmin, async (req, res) => {
  try {
    const avisos = await leerAvisos();
    res.json(avisos.slice().reverse()); // más recientes primero
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudieron leer los interesados" });
  }
});

app.post("/api/avisos-disponibilidad/:id/avisado", requiereAdmin, async (req, res) => {
  try {
    const avisos = await leerAvisos();
    const aviso = avisos.find(a => a.id === req.params.id);
    if (!aviso) return res.status(404).json({ error: "No encontrado" });
    aviso.avisado = !aviso.avisado;
    aviso.fechaAvisado = aviso.avisado ? new Date().toISOString() : null;
    await redisSet("avisos_disponibilidad", avisos);
    res.json({ success: true, avisado: aviso.avisado });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo actualizar" });
  }
});

// Borrar (p. ej. si la persona pide que eliminemos sus datos)
app.delete("/api/avisos-disponibilidad/:id", requiereAdmin, async (req, res) => {
  try {
    const avisos = await leerAvisos();
    const restantes = avisos.filter(a => a.id !== req.params.id);
    if (restantes.length === avisos.length) return res.status(404).json({ error: "No encontrado" });
    await redisSet("avisos_disponibilidad", restantes);
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo eliminar" });
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - AVÍSAME CUANDO ESTÉ DISPONIBLE--------------------------------------------------------------------------------------------//

app.get("/api/pedidos", requiereAdmin, async (req, res) => {
  try {
    const pedidos = await leerPedidos();
    res.json(pedidos.slice().reverse()); // más recientes primero
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudieron leer los pedidos" });
  }
});

// Solo se pueden borrar pedidos que nunca llegaron a pagarse (intentos abandonados o caducados):
// un pedido pagado tiene factura, stock reservado y puede tener albarán, así que no se elimina nunca.
app.delete("/api/pedidos/:id", requiereAdmin, async (req, res) => {
  try {
    const pedidos = await leerPedidos();
    const index = pedidos.findIndex(p => p.id === req.params.id);

    if (index === -1) {
      return res.status(404).json({ error: "Pedido no encontrado" });
    }

    if (pedidos[index].estadoPago === "pagado" || pedidos[index].estadoPago === "pagado_sin_stock") {
      return res.status(400).json({ error: "No se puede eliminar un pedido ya pagado." });
    }

    if (pedidos[index].estadoPago === "esperando_transferencia") {
      return res.status(400).json({ error: "Este pedido está esperando una transferencia: no se puede eliminar hasta que llegue o se cancele." });
    }

    pedidos.splice(index, 1);
    await redisSet("pedidos", pedidos);

    res.json({ success: true });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo eliminar el pedido" });
  }
});

// Ficha única por cliente (identificada por DNI/NIF/CIF), con su historial de facturas.
app.get("/api/clientes", requiereAdmin, async (req, res) => {
  try {
    const clientes = await leerClientes();
    res.json(clientes);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudieron leer los clientes" });
  }
});

app.post("/api/pedidos/:id/enviar", requiereAdmin, async (req, res) => {
  try {
    const pedidos = await leerPedidos();
    const pedido = pedidos.find(p => p.id === req.params.id);

    if (!pedido) {
      return res.status(404).json({ error: "Pedido no encontrado" });
    }

    if (pedido.estadoPago !== "pagado") {
      return res.status(400).json({ error: "Este pedido todavía no tiene el pago confirmado, no se puede enviar" });
    }

    if (pedido.estadoPreparacion === "enviado") {
      return res.status(400).json({ error: "Este pedido ya estaba marcado como enviado" });
    }

    // Transportista, número y enlace de seguimiento (opcionales: se pueden añadir después)
    let seguimiento = null;
    try {
      seguimiento = normalizarSeguimiento(req.body && req.body.seguimiento);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    const stockReal = await leerStockReal();
    const reservado = await leerReservado();
    const movimientos = await leerMovimientos();

    for (const item of pedido.items) {
      stockReal[item.lote] = vacioParaCodigo(stockReal, item.lote);
      reservado[item.lote] = vacioParaCodigo(reservado, item.lote);

      const anterior = Number(stockReal[item.lote][item.peso] || 0);
      const nuevo = Math.max(0, anterior - item.cantidad);

      stockReal[item.lote][item.peso] = nuevo;
      reservado[item.lote][item.peso] = Math.max(0, Number(reservado[item.lote][item.peso] || 0) - item.cantidad);

      movimientos.push({
        fecha: new Date().toISOString(),
        codigo: item.lote,
        peso: item.peso,
        tipo: "envio",
        campo: "real",
        anterior,
        nuevo,
        diferencia: nuevo - anterior,
        pedidoId: pedido.id
      });
    }

    pedido.estadoPreparacion = "enviado";
    pedido.fechaEnvio = new Date().toISOString();
    if (seguimiento) pedido.seguimiento = seguimiento;
    claveClientePedido(pedido);

    try {
      pedido.albaran = { numero: await generarNumeroDocumento("ALB"), fecha: new Date().toISOString() };
      const pdfAlbaran = await construirAlbaranPDF(pedido);
      await enviarAlbaranPorEmail(pedido, pdfAlbaran);
    } catch (error) {
      console.error(`No se pudo generar/enviar el albarán del pedido ${pedido.id}:`, error);
    }

    await redisSet("stock_real", stockReal);
    await redisSet("stock_reservado", reservado);
    await redisSet("pedidos", pedidos);
    await redisSet("movimientos", movimientos);

    res.json({ success: true, pedido });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo marcar el pedido como enviado" });
  }
});

// Añadir o corregir el seguimiento de un pedido ya enviado; con avisar=true se le manda por email al cliente.
app.put("/api/pedidos/:id/seguimiento", requiereAdmin, async (req, res) => {
  try {
    const pedidos = await leerPedidos();
    const pedido = pedidos.find(p => p.id === req.params.id);
    if (!pedido) return res.status(404).json({ error: "Pedido no encontrado" });
    if (pedido.estadoPreparacion !== "enviado") {
      return res.status(400).json({ error: "El seguimiento se añade a pedidos ya marcados como enviados" });
    }

    let seguimiento;
    try {
      seguimiento = normalizarSeguimiento(req.body && req.body.seguimiento);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    pedido.seguimiento = seguimiento; // vacío = se quita
    claveClientePedido(pedido);
    await redisSet("pedidos", pedidos);

    let avisado = false;
    if (req.body && req.body.avisar && seguimiento) {
      try {
        await enviarSeguimientoPorEmail(pedido);
        avisado = true;
      } catch (error) {
        console.error(`No se pudo enviar el seguimiento por email del pedido ${pedido.numeroPedido}:`, error);
        return res.json({ success: true, pedido, avisado: false, aviso: "Guardado, pero no se pudo enviar el email al cliente." });
      }
    }

    res.json({ success: true, pedido, avisado });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar el seguimiento" });
  }
});

// ---- Mis pedidos (clientes) ----
const MIS_PEDIDOS_MAX_IP = 6;            // enlaces pedidos por IP...
const MIS_PEDIDOS_MAX_EMAIL = 3;         // ...y por email...
const MIS_PEDIDOS_VENTANA_MS = 15 * 60 * 1000; // ...cada 15 minutos
const MIS_PEDIDOS_MAX_FALLOS = 20;       // accesos no válidos por IP cada 15 minutos

function demasiadosFallosAcceso(req) {
  return vecesEnVentana(`mis-pedidos-fallo|${ipCliente(req)}`, MIS_PEDIDOS_VENTANA_MS) >= MIS_PEDIDOS_MAX_FALLOS;
}

// El cliente escribe su email y, si tiene pedidos, recibe un enlace de acceso. La respuesta es siempre la misma
// (no se revela si un email ha comprado o no).
app.post("/api/mis-pedidos/enlace", async (req, res) => {
  const respuesta = { ok: true, mensaje: "Si hay pedidos con ese email, te acabamos de enviar un enlace para verlos. Revisa también la carpeta de spam." };
  try {
    const email = normalizarEmail(req.body && req.body.email);
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 200) {
      return res.status(400).json({ error: "Escribe un email válido." });
    }

    const claveIp = `mis-pedidos-ip|${ipCliente(req)}`;
    const claveEmail = `mis-pedidos-email|${email}`;
    if (vecesEnVentana(claveIp, MIS_PEDIDOS_VENTANA_MS) >= MIS_PEDIDOS_MAX_IP) {
      return res.status(429).json({ error: "Has pedido varios enlaces seguidos. Espera unos minutos y vuelve a intentarlo." });
    }
    registrarVez(claveIp);
    if (vecesEnVentana(claveEmail, MIS_PEDIDOS_VENTANA_MS) >= MIS_PEDIDOS_MAX_EMAIL) return res.json(respuesta);
    registrarVez(claveEmail);

    const pedidos = await leerPedidos();
    const suyos = pedidos.filter(p =>
      ESTADOS_PAGO_VISIBLES_CLIENTE.includes(p.estadoPago) && normalizarEmail(p.cliente && p.cliente.email) === email);
    if (suyos.length === 0) return res.json(respuesta);

    const token = crypto.randomBytes(32).toString("base64url");
    await redisComando("SET", `mis_pedidos_enlace:${huellaAcceso(token)}`, JSON.stringify(email), "EX", MIS_PEDIDOS_ENLACE_S);

    const nombre = (suyos[suyos.length - 1].cliente || {}).nombre || "";
    await enviarCorreo({
      from: REMITENTE_EMAIL,
      to: email,
      subject: `Tu acceso a Mis pedidos · ${EMPRESA.nombreComercial}`,
      html: `
        <p>Hola ${escaparHtml(nombre)},</p>
        <p>Pulsa el botón para ver tus pedidos en ${EMPRESA.nombreComercial}: su estado, tus facturas, tus albaranes y el seguimiento de los envíos.</p>
        ${botonCorreo(`${URL_WEB}/mis-pedidos.html#t=${token}`, "Ver mis pedidos")}
        <p style="font-size:13px;color:#6b6459;">El enlace sirve una sola vez y caduca en 30 minutos. Si no lo has pedido tú, puedes ignorar este correo: nadie podrá ver tus pedidos sin él.</p>
      `
    });
    res.json(respuesta);
  } catch (error) {
    console.error("Mis pedidos: no se pudo enviar el enlace de acceso:", error);
    res.status(500).json({ error: "No se pudo enviar el enlace. Inténtalo de nuevo en un rato." });
  }
});

// Cambia el enlace del email (un solo uso) por una sesión de 2 horas
app.post("/api/mis-pedidos/entrar", async (req, res) => {
  try {
    if (demasiadosFallosAcceso(req)) return res.status(429).json({ error: "Demasiados intentos. Espera unos minutos." });
    const token = String((req.body && req.body.token) || "");
    const clave = `mis_pedidos_enlace:${huellaAcceso(token)}`;
    const guardado = token.length > 20 ? await redisComando("GETDEL", clave) : null;
    if (!guardado) {
      registrarVez(`mis-pedidos-fallo|${ipCliente(req)}`);
      return res.status(401).json({ error: "El enlace ha caducado o ya se usó. Pide uno nuevo con tu email." });
    }
    const email = JSON.parse(guardado);
    const sesion = crypto.randomBytes(32).toString("base64url");
    await redisComando("SET", `mis_pedidos_sesion:${huellaAcceso(sesion)}`, JSON.stringify(email), "EX", MIS_PEDIDOS_SESION_S);
    res.json({ sesion: "s:" + sesion });
  } catch (error) {
    console.error("Mis pedidos: error al entrar:", error);
    res.status(500).json({ error: "No se pudo abrir tus pedidos. Inténtalo de nuevo." });
  }
});

app.get("/api/mis-pedidos", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    if (demasiadosFallosAcceso(req)) return res.status(429).json({ error: "Demasiados intentos. Espera unos minutos." });
    const pedidos = await pedidosDelAcceso(req.get("x-mis-pedidos"));
    if (!pedidos) {
      registrarVez(`mis-pedidos-fallo|${ipCliente(req)}`);
      return res.status(401).json({ error: "Tu acceso ha caducado. Pide un enlace nuevo con tu email." });
    }
    const lista = pedidos
      .slice()
      .sort((a, b) => String(b.fecha || "").localeCompare(String(a.fecha || "")))
      .map(pedidoParaCliente);
    res.json({ pedidos: lista });
  } catch (error) {
    console.error("Mis pedidos: error al leer:", error);
    res.status(500).json({ error: "No se pudieron cargar tus pedidos." });
  }
});

// Factura o albarán en PDF de uno de sus pedidos (por número de pedido)
app.get("/api/mis-pedidos/:numero/:tipo", async (req, res) => {
  try {
    res.set("Cache-Control", "no-store");
    const tipo = req.params.tipo;
    if (!["factura", "albaran"].includes(tipo)) return res.status(404).json({ error: "Documento no encontrado" });
    if (demasiadosFallosAcceso(req)) return res.status(429).json({ error: "Demasiados intentos. Espera unos minutos." });
    const pedidos = await pedidosDelAcceso(req.get("x-mis-pedidos"));
    if (!pedidos) {
      registrarVez(`mis-pedidos-fallo|${ipCliente(req)}`);
      return res.status(401).json({ error: "Tu acceso ha caducado. Pide un enlace nuevo con tu email." });
    }
    const pedido = pedidos.find(p => p.numeroPedido === req.params.numero);
    if (!pedido || !pedido[tipo]) return res.status(404).json({ error: "Este documento todavía no está disponible" });

    const pdf = tipo === "factura" ? await construirFacturaPDF(pedido) : await construirAlbaranPDF(pedido);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${pedido[tipo].numero}.pdf"`);
    res.send(pdf);
  } catch (error) {
    console.error("Mis pedidos: error al generar el documento:", error);
    res.status(500).json({ error: "No se pudo generar el documento" });
  }
});

app.get("/api/pedidos/:id/factura", requiereAdmin, async (req, res) => {
  try {
    const pedidos = await leerPedidos();
    const pedido = pedidos.find(p => p.id === req.params.id);

    if (!pedido || !pedido.factura) {
      return res.status(404).json({ error: "Este pedido todavía no tiene factura generada" });
    }

    const pdf = await construirFacturaPDF(pedido);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${pedido.factura.numero}.pdf"`);
    res.send(pdf);

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo generar la factura" });
  }
});

app.get("/api/pedidos/:id/albaran", requiereAdmin, async (req, res) => {
  try {
    const pedidos = await leerPedidos();
    const pedido = pedidos.find(p => p.id === req.params.id);

    if (!pedido || !pedido.albaran) {
      return res.status(404).json({ error: "Este pedido todavía no tiene albarán generado" });
    }

    const pdf = await construirAlbaranPDF(pedido);
    res.setHeader("Content-Type", "application/pdf");
    res.setHeader("Content-Disposition", `inline; filename="${pedido.albaran.numero}.pdf"`);
    res.send(pdf);

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo generar el albarán" });
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - STOCK Y PEDIDOS--------------------------------------------------------------------------------------------//

const resend = new Resend(process.env.RESEND_API_KEY);

// Resend (v6) NO lanza excepción cuando un envío falla: devuelve { data, error }. Sin comprobarlo, un correo
// rechazado (dominio sin verificar, clave inválida...) desaparece sin dejar rastro. Aquí se comprueba siempre:
// el error se lanza para que quien llama lo registre en los logs de Render.
// Además, para que los correos a clientes no caigan en spam:
//  - siempre llevan versión de texto plano (los filtros desconfían de los correos solo HTML);
//  - los que van a clientes se envuelven en una plantilla completa con los datos legales de la empresa en el pie;
//  - "Responder a" apunta al email de la empresa.
function htmlATexto(html) {
  return String(html || "")
    .replace(/<head[\s\S]*?<\/head>/gi, "")
    .replace(/\s*\n\s*/g, " ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|ul|h[1-6])>/gi, "\n\n")
    .replace(/<\/(div|li|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "• ")
    .replace(/<a [^>]*href="mailto:[^"]+"[^>]*>([^<]*)<\/a>/gi, "$1")
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([^<]*)<\/a>/gi, "$2 ($1)")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .split("\n").map(linea => linea.replace(/\s+/g, " ").trim()).join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Firma aprobada de AURINEGRA (versión Outlook, de D:\DMedina\Diseño\VARIOS PARA EMPAQUE\firma_AURINEGRA_outlook.html),
// firmada como equipo porque los correos de la web son automáticos. Las imágenes se sirven desde la web
// (img/correo/) en vez de ir incrustadas en base64: Gmail no muestra las incrustadas y suben la puntuación de spam.
// OJO: es una función (no una constante) porque usa EMPRESA, que se define más abajo en este archivo.
// Una constante se evaluaría al arrancar, antes de que EMPRESA exista, y el servidor no arrancaría.
const URL_WEB = "https://aurinegracafe.com";
const firmaCorreoHtml = () => `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;font-family:Calibri,Arial,sans-serif;font-size:13px;line-height:1.4;color:#2B1A12;margin-top:6px;">
  <tr>
    <td valign="top" width="96" style="width:96px;padding:0 16px 0 0;"><img src="${URL_WEB}/img/correo/firma-dm.png" width="80" height="80" alt="DM" style="display:block;border:0;"></td>
    <td valign="top" style="border-left:2px solid #C9A24B;padding:0 0 0 16px;">
      <div style="font-family:Georgia,'Times New Roman',serif;font-size:18px;font-weight:bold;color:#2B1A12;">Equipo AURINEGRA</div>
      <div style="font-size:11px;color:#B8923E;letter-spacing:1.5px;padding-top:2px;">Atención al cliente</div>
      <div style="font-size:13px;padding-top:7px;"><b>D’Medina Global Trade, S.L.</b> &nbsp;·&nbsp; AURINEGRA</div>
      <div style="padding-top:6px;line-height:1.6;">
        <span style="color:#B8923E;font-weight:bold;">T</span>&nbsp; ${EMPRESA.telefono}<br>
        <span style="color:#B8923E;font-weight:bold;">E</span>&nbsp; <a href="mailto:${EMPRESA.email}" style="color:#2B1A12;text-decoration:none;">${EMPRESA.email}</a><br>
        <span style="color:#B8923E;font-weight:bold;">W</span>&nbsp; <a href="${URL_WEB}" style="color:#2B1A12;text-decoration:none;">aurinegracafe.com</a><br>
        Vía Dos Castillas, 33, Ática 4, 1º · 28224 Pozuelo de Alarcón, Madrid
      </div>
    </td>
  </tr>
  <tr><td colspan="2" style="padding-top:12px;"><a href="${URL_WEB}"><img src="${URL_WEB}/img/correo/firma-banda.png" width="512" alt="AURINEGRA" style="display:block;border:0;width:100%;max-width:512px;height:auto;"></a></td></tr>
  <tr><td colspan="2" style="padding-top:8px;font-size:10px;line-height:1.45;color:#7A6E60;">
    D’Medina Global Trade, S.L. · NIF ${EMPRESA.cif} · ${escaparHtml(EMPRESA.direccion)} · Inscrita en el Registro Mercantil de Madrid, Hoja 897274, Inscripción 1.ª<br>
    Este mensaje y sus archivos adjuntos son confidenciales y están dirigidos exclusivamente a su destinatario. Si lo ha recibido por error, le rogamos que lo comunique al remitente y lo elimine. Sus datos se tratan para gestionar la relación comercial, conforme al RGPD; puede ejercer sus derechos escribiendo a ${EMPRESA.email}.<br>
    Recibe este correo porque ha realizado un pedido o una solicitud en aurinegracafe.com.
  </td></tr>
</table>`;

function plantillaCorreoCliente(contenido) {
  return `<!DOCTYPE html>
<html lang="es">
<head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><title>${EMPRESA.nombreComercial}</title></head>
<body style="margin:0;padding:0;background:#f5efe6;font-family:Arial,Helvetica,sans-serif;color:#2b1a12;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f5efe6;padding:24px 12px;">
    <tr><td align="center">
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:14px;overflow:hidden;">
        <tr><td style="background:#11100f;padding:18px 24px;text-align:center;">
          <span style="font-family:Georgia,serif;font-size:24px;font-weight:bold;letter-spacing:2px;color:#e2c47d;">${EMPRESA.nombreComercial}</span>
        </td></tr>
        <tr><td style="padding:24px;font-size:15px;line-height:1.6;color:#2b1a12;">
          ${contenido}
          <p style="margin-top:22px;">Un saludo,</p>
          ${firmaCorreoHtml()}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

async function enviarCorreo(opciones) {
  const destinos = Array.isArray(opciones.to) ? opciones.to : [opciones.to];
  const esInterno = destinos.every(d => String(d).toLowerCase() === EMPRESA.email || String(d).toLowerCase() === String(process.env.AVISO_PEDIDOS_EMAIL || "").toLowerCase());

  const html = opciones.html && !esInterno ? plantillaCorreoCliente(opciones.html) : opciones.html;
  opciones = {
    replyTo: EMPRESA.email,
    ...opciones,
    html,
    text: opciones.text || htmlATexto(html)
  };

  const { data, error } = await resend.emails.send(opciones);
  if (error) {
    const destino = Array.isArray(opciones.to) ? opciones.to.join(", ") : opciones.to;
    throw new Error(`Resend rechazó el correo "${opciones.subject}" a ${destino}: ${error.name || ""} ${error.message || JSON.stringify(error)}`);
  }
  console.log(`Correo enviado: "${opciones.subject}" → ${Array.isArray(opciones.to) ? opciones.to.join(", ") : opciones.to}`);
  return data;
}

//-------------------------------------------------------------------------------------------------ABRE - FACTURACIÓN (FACTURAS Y ALBARANES EN PDF)--------------------------------------------------------------------------------------------//

const EMPRESA = {
  nombre: "D’Medina Global Trade, S.L.",
  nombreComercial: "AURINEGRA",
  cif: "B05653621",
  direccion: "Vía Dos Castillas, 33, Ática 4, 1º, 28224 Pozuelo de Alarcón, Madrid",
  email: "info@aurinegracafe.com",
  telefono: "+34 660 736 866"
};

// Domicilios anteriores: una factura o albarán con fecha anterior a «desde» se vuelve a generar con el domicilio
// que tenía la empresa ese día (una copia debe ser idéntica a la original).
const DOMICILIOS_ANTERIORES = [
  { hasta: "2026-11-27", direccion: "Calle San Pedro del Pinatar, 24, 28939 Arroyomolinos, Madrid" }
];

function direccionEmpresaEn(fecha) {
  const dia = fecha ? new Date(fecha).toLocaleDateString("sv-SE", { timeZone: "Europe/Madrid" }) : "";
  const anterior = dia && DOMICILIOS_ANTERIORES.find(d => dia < d.hasta);
  return anterior ? anterior.direccion : EMPRESA.direccion;
}

// Remitente de todos los emails (facturas, albaranes, solicitudes). El dominio tiene que estar verificado en Resend.
const REMITENTE_EMAIL = `${EMPRESA.nombreComercial} <${EMPRESA.email}>`;

const IVA_TIPO = 0.10; // Los precios del catálogo ya incluyen este IVA

// Identidad visual de los PDF (factura/albarán), a juego con la web.
const LOGO_PATH = path.join(__dirname, "logo.png");
const COLOR_GOLD = "#a9822f";   // versión del dorado de la web ajustada para que se lea bien en fondo blanco impreso
const COLOR_BLACK = "#11100f";
const COLOR_MUTED = "#6b6459";

async function redisIncr(key) {
  if (!redisConfigurado()) throw new Error("UPSTASH_REDIS_REST_URL / UPSTASH_REDIS_REST_TOKEN no configurados");

  const response = await fetch(`${REDIS_URL}/incr/${encodeURIComponent(key)}`, {
    headers: { Authorization: `Bearer ${REDIS_TOKEN}` }
  });

  if (!response.ok) throw new Error(`Redis INCR "${key}" falló`);

  const data = await response.json();
  return data.result;
}

// Numeración correlativa por año y tipo de documento (FACT / ALB). Nunca se reutiliza ni se salta un número.
async function generarNumeroDocumento(prefijo) {
  const año = new Date().getFullYear();
  const contador = await redisIncr(`contador_${prefijo.toLowerCase()}_${año}`);
  return `${prefijo}-${año}-${String(contador).padStart(4, "0")}`;
}

function desglosarIva(totalConIva) {
  const base = totalConIva / (1 + IVA_TIPO);
  const iva = totalConIva - base;
  return {
    base: Math.round(base * 100) / 100,
    iva: Math.round(iva * 100) / 100
  };
}

function totalPedido(pedido) {
  return pedido.items.reduce((suma, item) => suma + Number(item.precioUnitario) * Number(item.cantidad), 0);
}

function etiquetaPeso(peso) {
  return peso === "1000" || Number(peso) === 1000 ? "1 kg" : `${peso} g`;
}

// DNI/NIE/CIF normalizado -> clave única de la ficha de cliente (no se duplica aunque cambien mayúsculas/guiones).
function claveCliente(cliente) {
  return String((cliente && cliente.dni) || "").trim().toUpperCase().replace(/[-\s]/g, "");
}

// ¿El nombre de este pedido corresponde al titular ya registrado con ese DNI/CIF?
// Tolerante: ignora tildes, mayúsculas, puntuación y palabras de relleno ("de", "la", "S.L."...), y acepta que
// un nombre tenga palabras de más (segundo nombre/apellido): "JULIANA MEDINA" = "JULIANA ANDREA MEDINA OROZCO".
const PALABRAS_RELLENO = new Set(["DE", "DEL", "LA", "LAS", "LOS", "EL", "Y", "SL", "SLU", "SA", "SAU", "SC", "CB", "SCOOP", "SOCIEDAD", "LIMITADA", "ANONIMA"]);

function normalizarNombre(texto) {
  return String(texto || "")
    .normalize("NFD").replace(/[̀-ͯ]/g, "")   // quita tildes (Ñ → N en los dos lados por igual)
    .toUpperCase()
    .replace(/[.'’`´]/g, "")                             // "S.L." → "SL", "D'MEDINA" → "DMEDINA"
    .replace(/[^A-Z0-9]+/g, " ")
    .trim();
}

function mismoTitular(ficha, cliente) {
  const nombreFicha = normalizarNombre(`${ficha.nombre || ""} ${ficha.apellidos || ""}`);
  const nombrePedido = normalizarNombre(`${cliente.nombre || ""} ${cliente.apellidos || ""}`);
  if (!nombreFicha || !nombrePedido) return true; // sin datos con que comparar: no se bloquea

  const sinEspacios = (s) => s.replace(/ /g, "");
  if (sinEspacios(nombreFicha).includes(sinEspacios(nombrePedido)) || sinEspacios(nombrePedido).includes(sinEspacios(nombreFicha))) {
    return true;
  }

  const palabras = (s) => new Set(s.split(" ").filter(p => p.length > 1 && !PALABRAS_RELLENO.has(p)));
  const a = palabras(nombreFicha);
  const b = palabras(nombrePedido);
  if (a.size === 0 || b.size === 0) return true;
  const [menor, mayor] = a.size <= b.size ? [a, b] : [b, a];
  return [...menor].every(p => mayor.has(p));
}

// Se llama solo tras confirmarse el pago: crea o actualiza la ficha del cliente y añade la factura a su historial.
async function actualizarFichaCliente(pedido) {
  const cliente = pedido.cliente;
  const clave = claveCliente(cliente);
  if (!clave) return;

  const clientes = await leerClientes();
  const existente = clientes[clave] || { primeraCompra: new Date().toISOString(), facturas: [] };

  // Base/IVA del cliente suman café + envío cuando lo hay: el desglose por tipo
  // exacto vive en el PDF de la factura, aquí solo se guarda el total a efectos de historial.
  const totalCafe = Number(totalPedido(pedido).toFixed(2));
  const { base: baseCafe, iva: ivaCafe } = desglosarIva(totalCafe);
  const envio = pedido.envio && !pedido.envio.gratuito ? pedido.envio : null;

  const total = Number((totalCafe + (envio ? envio.total : 0)).toFixed(2));
  const base = Number((baseCafe + (envio ? envio.base : 0)).toFixed(2));
  const iva = Number((ivaCafe + (envio ? envio.iva : 0)).toFixed(2));

  clientes[clave] = {
    ...existente,
    tipo: cliente.tipoCliente === "empresa" ? "empresa" : "particular",
    nombre: cliente.nombre || "",
    apellidos: cliente.apellidos || "",
    dni: cliente.dni,
    telefono: cliente.telefono || "",
    email: cliente.email || "",
    direccion: cliente.direccion || "",
    codigoPostal: cliente.codigoPostal || "",
    localidad: cliente.localidad || "",
    provincia: cliente.provincia || "",
    ultimaCompra: new Date().toISOString(),
    facturas: [
      ...(existente.facturas || []),
      {
        numero: pedido.factura.numero,
        fecha: pedido.factura.fecha,
        pedidoId: pedido.id,
        base,
        iva,
        total
      }
    ]
  };

  await redisSet("clientes", clientes);
}

function generarPdfBuffer(dibujar) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({ size: "A4", margin: 50 });
    const partes = [];

    doc.on("data", parte => partes.push(parte));
    doc.on("end", () => resolve(Buffer.concat(partes)));
    doc.on("error", reject);

    dibujar(doc);
    doc.end();
  });
}

function dibujarCabeceraEmpresa(doc, tituloDocumento, numero, fecha) {
  const logoExiste = fs.existsSync(LOGO_PATH);
  const xTexto = logoExiste ? 106 : 50;
  let y = 50;

  if (logoExiste) {
    try {
      doc.image(LOGO_PATH, 50, 44, { width: 46 });
    } catch (error) {
      console.error("No se pudo insertar el logo en el PDF:", error.message);
    }
  }

  doc.font("Times-Bold").fontSize(20).fillColor(COLOR_GOLD).text(EMPRESA.nombreComercial, xTexto, y);
  y += 25;

  doc.font("Helvetica").fontSize(8.5).fillColor(COLOR_MUTED);
  [EMPRESA.nombre, `CIF: ${EMPRESA.cif}`, direccionEmpresaEn(fecha), `${EMPRESA.email} · ${EMPRESA.telefono}`].forEach(linea => {
    doc.text(linea, xTexto, y);
    y += 11;
  });

  let yDer = 50;
  doc.font("Times-Bold").fontSize(16).fillColor(COLOR_BLACK).text(tituloDocumento, 50, yDer, { align: "right" });
  yDer += 22;
  doc.font("Helvetica").fontSize(10).fillColor(COLOR_MUTED);
  doc.text(`Nº: ${numero}`, 50, yDer, { align: "right" });
  yDer += 14;
  // Fecha en hora de Madrid (el servidor de Render va en UTC): debe coincidir con la fecha de expedición registrada.
  doc.text(`Fecha: ${new Date(fecha).toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" })}`, 50, yDer, { align: "right" });
  yDer += 14;

  doc.y = Math.max(y, yDer, 108) + 8;
  doc.moveTo(50, doc.y).lineTo(545, doc.y).strokeColor(COLOR_GOLD).lineWidth(1.3).stroke();
  doc.y += 16;
  doc.lineWidth(1);
  doc.font("Helvetica").fillColor(COLOR_BLACK);
}

function dibujarDatosCliente(doc, cliente, ancho = 495) {
  const c = cliente || {};
  const esEmpresa = c.tipoCliente === "empresa";

  doc.font("Times-Bold").fontSize(11).fillColor(COLOR_GOLD).text("Datos del cliente", 50, doc.y, { width: ancho });
  doc.moveDown(0.3);
  doc.font("Helvetica").fontSize(10).fillColor(COLOR_BLACK)
    .text(`${c.nombre || ""} ${c.apellidos || ""}`.trim(), { width: ancho })
    .text(`${paisCliente(c) === "PT" ? "NIF" : esEmpresa ? "CIF" : "DNI/NIE"}: ${c.dni || "—"}`, { width: ancho })
    .text(c.direccion || "", { width: ancho })
    .text(`${c.codigoPostal || ""} ${c.localidad || ""} (${c.provincia || ""})${paisCliente(c) === "PT" ? " · PORTUGAL" : ""}`, { width: ancho })
    .text(`${c.email || ""} · ${c.telefono || ""}`, { width: ancho });
  doc.moveDown(1.5);
}

// Código QR de VERI*FACTU (Orden HAC/1177/2024): al inicio de la factura, entre 30 y 40 mm, con la leyenda.
const LADO_QR = 99; // 35 mm en puntos PDF

async function qrFacturaPng(factura) {
  if (!qrImprimible(factura)) return null;
  return QRCode.toBuffer(factura.verifactu.qr, { errorCorrectionLevel: "M", margin: 0, width: 400 });
}

function dibujarQrVerifactu(doc, png, y) {
  const x = 545 - LADO_QR;
  doc.image(png, x, y, { width: LADO_QR, height: LADO_QR });
  doc.font("Helvetica-Bold").fontSize(8).fillColor(COLOR_BLACK).text("VERI*FACTU", x - 10, y + LADO_QR + 4, { width: LADO_QR + 20, align: "center" });
  doc.font("Helvetica").fontSize(6.5).fillColor(COLOR_MUTED)
    .text("Factura verificable en la sede electrónica de la AEAT", x - 10, doc.y + 1, { width: LADO_QR + 20, align: "center" });
  return doc.y;
}

// Pasa de los items/envío del pedido a líneas genéricas de factura: descripción, cantidad,
// precio unitario SIN IVA, tipo de IVA de esa línea y total CON IVA. El café va al 10% y el
// envío (si lo hay) al tipo guardado en el pedido (10%; 21% en pedidos antiguos).
function construirLineasFactura(pedido) {
  const lineas = pedido.items.map(item => {
    const precioConIva = Number(item.precioUnitario);
    return {
      descripcion: `${item.nombre} · Lote ${item.lote} · ${etiquetaPeso(item.peso)} · ${item.molienda} · ${item.tueste}` +
        (item.descuentoPorcentaje ? ` · Dto. ${item.suscripcion ? "suscripción" : "bienvenida"} ${item.descuentoPorcentaje} %` : ""),
      cantidad: item.cantidad,
      precioUnitarioSinIva: Math.round((precioConIva / (1 + IVA_TIPO)) * 100) / 100,
      tipoIva: IVA_TIPO,
      totalConIva: precioConIva * item.cantidad
    };
  });

  // Normalmente una sola línea (al 10 %). Si el pedido mezclara productos a distintos tipos de IVA,
  // el envío sale repartido en una línea por tipo (mismo total).
  const partesEnvio = lineasIvaEnvio(pedido.envio);
  for (const parte of partesEnvio) {
    lineas.push({
      descripcion: `Gastos de envío (${etiquetaZonaEnvio(pedido.envio)})` + (partesEnvio.length > 1 ? ` · parte al ${Math.round(parte.tipo * 100)} %` : ""),
      cantidad: 1,
      precioUnitarioSinIva: parte.base,
      tipoIva: parte.tipo,
      totalConIva: parte.total
    });
  }

  return lineas;
}

function construirLineasAlbaran(pedido) {
  return pedido.items.map(item => ({
    descripcion: `${item.nombre} · Lote ${item.lote} · ${etiquetaPeso(item.peso)} · ${item.molienda} · ${item.tueste}`,
    cantidad: item.cantidad
  }));
}

// lineas: [{ descripcion, cantidad, precioUnitarioSinIva?, tipoIva?, totalConIva? }]
function dibujarTablaItems(doc, lineas, { conPrecios }) {
  const x = 50;
  const anchoDesc = conPrecios ? 195 : 350;
  const anchoCant = 40;
  const anchoPrecio = 95;
  const anchoIva = 35;
  const anchoTotal = 75;

  const colCant = x + anchoDesc;
  const colPrecio = colCant + anchoCant;
  const colIva = colPrecio + anchoPrecio;
  const colTotal = colIva + anchoIva;

  function cabeceraTabla() {
    const y = doc.y;
    doc.font("Helvetica-Bold").fontSize(9).fillColor(COLOR_GOLD);
    doc.text("Producto", x, y, { width: anchoDesc });
    doc.text("Cant.", colCant, y, { width: anchoCant, align: "right" });
    if (conPrecios) {
      doc.text("Precio (sin IVA)", colPrecio, y, { width: anchoPrecio, align: "right" });
      doc.text("IVA", colIva, y, { width: anchoIva, align: "right" });
      doc.text("Total", colTotal, y, { width: anchoTotal, align: "right" });
    }
    // Altura fija de 2 líneas: si alguna etiqueta de cabecera llega a partirse en dos renglones,
    // nunca choca con la línea divisoria de abajo.
    doc.y = y + 24;
    doc.moveTo(x, doc.y).lineTo(545, doc.y).strokeColor(COLOR_GOLD).stroke();
    doc.y += 8;
    doc.font("Helvetica").fillColor(COLOR_BLACK);
  }

  cabeceraTabla();

  lineas.forEach(linea => {
    if (doc.y > 680) {
      doc.addPage();
      doc.y = 50;
      cabeceraTabla();
    }

    const y = doc.y;
    const alturaDesc = doc.heightOfString(linea.descripcion, { width: anchoDesc });

    doc.font("Helvetica").fontSize(9).fillColor(COLOR_BLACK).text(linea.descripcion, x, y, { width: anchoDesc });
    doc.text(String(linea.cantidad), colCant, y, { width: anchoCant, align: "right" });

    if (conPrecios) {
      doc.text(`${linea.precioUnitarioSinIva.toFixed(2)} €`, colPrecio, y, { width: anchoPrecio, align: "right" });
      doc.text(`${Math.round(linea.tipoIva * 100)}%`, colIva, y, { width: anchoIva, align: "right" });
      doc.text(`${linea.totalConIva.toFixed(2)} €`, colTotal, y, { width: anchoTotal, align: "right" });
    }

    doc.y = y + Math.max(alturaDesc, 14) + 6;
  });

  doc.moveDown(0.3);
  doc.moveTo(x, doc.y).lineTo(545, doc.y).strokeColor(COLOR_GOLD).stroke();
  doc.moveDown(0.8);
}

// Tabla de desglose de IVA: una fila por cada tipo aplicado (% · Base imponible · Cuota IVA · Total)
// y una fila final de TOTAL que suma todos los tipos. Es la forma correcta de facturar cuando
// una misma factura mezcla conceptos a distinto tipo. Si dos grupos comparten tipo (café y envío
// al 10%), se juntan en una sola fila.
function dibujarDesgloseIva(doc, grupos) {
  const x = 50;
  const anchoPct = 60;
  const anchoBase = 150;
  const anchoIva = 150;
  const colPct = x;
  const colBase = colPct + anchoPct;
  const colIva = colBase + anchoBase;
  const colTotal = colIva + anchoIva;
  const anchoTotal = 545 - colTotal;

  const yCab = doc.y;
  doc.font("Helvetica-Bold").fontSize(9).fillColor(COLOR_GOLD);
  doc.text("% IVA", colPct, yCab, { width: anchoPct });
  doc.text("Base imponible", colBase, yCab, { width: anchoBase, align: "right" });
  doc.text("Cuota IVA", colIva, yCab, { width: anchoIva, align: "right" });
  doc.text("Total", colTotal, yCab, { width: anchoTotal, align: "right" });
  doc.y = yCab + 14;
  doc.moveTo(x, doc.y).lineTo(545, doc.y).strokeColor(COLOR_GOLD).stroke();
  doc.y += 8;

  let totalBase = 0, totalIva = 0, totalGeneral = 0;

  grupos.forEach(grupo => {
    const y = doc.y;
    doc.font("Helvetica").fontSize(10).fillColor(COLOR_BLACK);
    doc.text(`${Math.round(grupo.pct * 100)}%`, colPct, y, { width: anchoPct });
    doc.text(`${grupo.base.toFixed(2)} €`, colBase, y, { width: anchoBase, align: "right" });
    doc.text(`${grupo.iva.toFixed(2)} €`, colIva, y, { width: anchoIva, align: "right" });
    doc.text(`${grupo.total.toFixed(2)} €`, colTotal, y, { width: anchoTotal, align: "right" });
    doc.y = y + 16;

    totalBase += grupo.base;
    totalIva += grupo.iva;
    totalGeneral += grupo.total;
  });

  doc.moveTo(x, doc.y).lineTo(545, doc.y).strokeColor(COLOR_GOLD).stroke();
  doc.y += 6;

  const yTotal = doc.y;
  doc.font("Helvetica-Bold").fontSize(11).fillColor(COLOR_GOLD);
  doc.text("TOTAL", colPct, yTotal, { width: anchoPct });
  doc.text(`${totalBase.toFixed(2)} €`, colBase, yTotal, { width: anchoBase, align: "right" });
  doc.text(`${totalIva.toFixed(2)} €`, colIva, yTotal, { width: anchoIva, align: "right" });
  doc.text(`${totalGeneral.toFixed(2)} €`, colTotal, yTotal, { width: anchoTotal, align: "right" });
  doc.y = yTotal + 22;
  doc.font("Helvetica").fillColor(COLOR_BLACK);
}

async function construirFacturaPDF(pedido) {
  const qrPng = await qrFacturaPng(pedido.factura);

  return generarPdfBuffer(doc => {
    dibujarCabeceraEmpresa(doc, "FACTURA", pedido.factura.numero, pedido.factura.fecha);

    // Con QR, la referencia del pedido y los datos del cliente se estrechan para dejarle sitio a la derecha.
    const yInicio = doc.y;
    const anchoTexto = qrPng ? 495 - LADO_QR - 25 : 495;
    const yFinQr = qrPng ? dibujarQrVerifactu(doc, qrPng, yInicio) : 0;
    doc.y = yInicio;

    if (pedido.numeroPedido) {
      doc.font("Helvetica").fontSize(9).fillColor(COLOR_MUTED).text(`Pedido: ${pedido.numeroPedido}`, 50, yInicio, { width: anchoTexto, align: qrPng ? "left" : "right" });
      doc.moveDown(1);
    }

    dibujarDatosCliente(doc, pedido.cliente, anchoTexto);
    doc.y = Math.max(doc.y, yFinQr + 12);

    const lineas = construirLineasFactura(pedido);
    dibujarTablaItems(doc, lineas, { conPrecios: true });

    const totalCafe = totalPedido(pedido);
    const { base: baseCafe, iva: ivaCafe } = desglosarIva(totalCafe);

    const grupos = agruparPorTipo([
      { pct: IVA_TIPO, base: baseCafe, iva: ivaCafe, total: totalCafe },
      ...lineasIvaEnvio(pedido.envio).map(p => ({ pct: p.tipo, base: p.base, iva: p.iva, total: p.total }))
    ], "pct", ["base", "iva", "total"]);

    dibujarDesgloseIva(doc, grupos);

    if (pedido.envio && pedido.envio.gratuito) {
      doc.font("Helvetica").fontSize(8).fillColor(COLOR_MUTED).text(
        "Envío gratuito aplicado por importe de pedido.", 50, doc.y, { width: 495 }
      );
      doc.moveDown(1);
    }

    doc.font("Helvetica").fontSize(8).fillColor(COLOR_MUTED).text(
      "Factura emitida conforme al Reglamento por el que se regulan las obligaciones de facturación (RD 1619/2012). Conserve este documento a efectos fiscales.",
      50, doc.y, { width: 495 }
    );
  });
}

async function construirAlbaranPDF(pedido) {
  return generarPdfBuffer(doc => {
    dibujarCabeceraEmpresa(doc, "ALBARÁN DE ENTREGA", pedido.albaran.numero, pedido.albaran.fecha);

    doc.font("Helvetica").fontSize(9).fillColor(COLOR_MUTED);
    if (pedido.numeroPedido) doc.text(`Pedido: ${pedido.numeroPedido}`, { align: "right" });
    if (pedido.factura) doc.text(`Factura: ${pedido.factura.numero}`, { align: "right" });
    doc.moveDown(1);

    dibujarDatosCliente(doc, pedido.cliente);
    dibujarTablaItems(doc, construirLineasAlbaran(pedido), { conPrecios: false });

    doc.moveDown(3);
    doc.font("Helvetica").fontSize(10).fillColor(COLOR_BLACK).text("Recibido conforme:", 50, doc.y);
    doc.moveDown(3);
    doc.moveTo(50, doc.y).lineTo(250, doc.y).strokeColor(COLOR_MUTED).stroke();
    doc.fontSize(8).fillColor(COLOR_MUTED).text("Firma y fecha", 50, doc.y + 4);
  });
}

async function enviarFacturaPorEmail(pedido, pdfBuffer) {
  const email = pedido.cliente && pedido.cliente.email;
  if (!email) return;

  await enviarCorreo({
    from: REMITENTE_EMAIL,
    to: email,
    subject: `Tu pedido ${pedido.numeroPedido || ""} en ${EMPRESA.nombreComercial}: factura ${pedido.factura.numero}`.replace("  ", " "),
    html: (() => {
      const r = resumenPedidoTexto(pedido);
      return `
        <p>Hola ${escaparHtml((pedido.cliente && pedido.cliente.nombre) || "")},</p>
        ${(() => {
          const pre = (pedido.items || []).find(i => i.preventa);
          return pre
            ? `<p>Gracias por tu compra en ${EMPRESA.nombreComercial}. Hemos recibido el pago de tu pedido
               <strong>${escaparHtml(pedido.numeroPedido || "")}</strong> y tu bolsa queda <strong>reservada</strong>.</p>
               <p style="padding:10px 14px;background:#f6efe0;border-left:3px solid #b8923e;"><strong>Café en preventa:</strong>
               te lo enviaremos ${escaparHtml(cuandoLlega(pre.llegada || "próximamente"))}, en cuanto llegue y esté tostado.</p>`
            : `<p>Gracias por tu compra en ${EMPRESA.nombreComercial}. Hemos recibido el pago de tu pedido
               <strong>${escaparHtml(pedido.numeroPedido || "")}</strong> y ya lo estamos preparando.</p>`;
        })()}
        <p><strong>Resumen de tu pedido:</strong></p>
        <ul style="padding-left:18px;margin:0 0 12px;">${r.lineas.map(l => `<li>${escaparHtml(l)}</li>`).join("")}</ul>
        <p><strong>Total:</strong> ${escaparHtml(r.total)} (IVA incluido)<br>
           <strong>Envío a:</strong> ${escaparHtml(r.direccion)}</p>
        <p>Te adjuntamos la factura <strong>${escaparHtml(pedido.factura.numero)}</strong> en PDF.
           Te avisaremos en cuanto el pedido salga hacia tu dirección.</p>
        <p>Puedes ver el estado de tu pedido, tu factura y, cuando salga, el seguimiento del envío en <strong>Mis pedidos</strong>.
           No necesitas crear una cuenta: te basta con este email.</p>
        ${botonCorreo(enlacePedidoCliente(pedido), "Ver mi pedido")}
        <p>Si tienes cualquier duda, responde a este correo o escríbenos por WhatsApp al ${EMPRESA.telefono}.</p>
      `;
    })(),
    attachments: [{ filename: `${pedido.factura.numero}.pdf`, content: pdfBuffer }]
  });
}

// ---- Avisos internos a la empresa (email siempre; WhatsApp solo si está configurado) ----
// AVISO_PEDIDOS_EMAIL: a quién avisar (por defecto, el email de la empresa).
// WhatsApp vía CallMeBot (gratuito, solo para tu propio número): WHATSAPP_AVISO_TELEFONO (+34...) y WHATSAPP_AVISO_APIKEY.
// Un fallo al avisar nunca debe romper la confirmación del pago, por eso todo va en try/catch.

function escaparHtml(texto) {
  return String(texto == null ? "" : texto)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function resumenPedidoTexto(pedido) {
  const c = pedido.cliente || {};
  const lineas = (pedido.items || []).map(i =>
    `${i.cantidad} × ${i.nombre} · ${i.proceso} · Lote ${i.lote} · ${i.peso === "1000" ? "1 kg" : i.peso + " g"}` +
    (i.preventa ? ` · ${textoPreventa(i.llegada || "próximamente")}` : "")
  );
  const totalCafe = (pedido.items || []).reduce((s, i) => s + Number(i.precioUnitario || 0) * Number(i.cantidad || 0), 0);
  const envio = pedido.envio && !pedido.envio.gratuito ? Number(pedido.envio.total || 0) : 0;
  return {
    cliente: `${c.nombre || ""} ${c.apellidos || ""}`.trim(),
    contacto: [c.email, c.telefono].filter(Boolean).join(" · "),
    direccion: [c.direccion, c.codigoPostal, c.localidad, c.provincia].filter(Boolean).join(", "),
    lineas,
    total: (totalCafe + envio).toFixed(2).replace(".", ",") + " €"
  };
}

async function avisarWhatsApp(texto) {
  const telefono = process.env.WHATSAPP_AVISO_TELEFONO;
  const apikey = process.env.WHATSAPP_AVISO_APIKEY;
  if (!telefono || !apikey) return;
  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(telefono)}&text=${encodeURIComponent(texto)}&apikey=${encodeURIComponent(apikey)}`;
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`CallMeBot respondió ${resp.status}`);
}

const ETIQUETA_PREFERENCIA = { email: "Email", whatsapp: "WhatsApp", sms: "SMS" };

// Mensaje listo para mandar al cliente por WhatsApp/SMS desde el móvil con un toque.
// (El envío automático a clientes por WhatsApp/SMS necesita un proveedor de pago: Twilio o WhatsApp Business.)
function mensajeParaCliente(pedido, tipo) {
  const nombre = (pedido.cliente && pedido.cliente.nombre) || "";
  const num = pedido.numeroPedido || "";
  if (tipo === "transferencia") {
    return `Hola ${nombre}, somos ${EMPRESA.nombreComercial}. Hemos recibido tu pedido ${num}. Lo enviaremos en cuanto llegue tu transferencia (pon ${num} en el concepto). ¡Gracias!`;
  }
  return `Hola ${nombre}, somos ${EMPRESA.nombreComercial}. Hemos recibido el pago de tu pedido ${num}; tienes la factura en tu email. Te avisaremos cuando salga hacia tu dirección. ¡Gracias!`;
}

function bloquePreferenciaContacto(pedido, tipo) {
  if (tipo === "sin_stock") return "";
  const c = pedido.cliente || {};
  const pref = c.preferenciaContacto || "email";
  const movil = String(c.telefono || "").replace(/[\s-]/g, "");
  const texto = encodeURIComponent(mensajeParaCliente(pedido, tipo));
  let enlace = "";
  if (pref === "whatsapp" && movil) {
    enlace = `<a href="https://wa.me/34${movil}?text=${texto}">Escribirle por WhatsApp (mensaje ya redactado)</a>`;
  } else if (pref === "sms" && movil) {
    enlace = `<a href="sms:+34${movil}?body=${texto}">Enviarle un SMS (mensaje ya redactado)</a>`;
  }
  return `<p><strong>Prefiere que le avisemos por:</strong> ${escaparHtml(ETIQUETA_PREFERENCIA[pref] || "Email")}${enlace ? `<br>${enlace}` : ""}</p>`;
}

// Al cliente que eligió transferencia: confirmación del pedido y qué poner en el concepto.
async function enviarAvisoTransferenciaCliente(pedido) {
  const email = pedido.cliente && pedido.cliente.email;
  if (!email) return;
  const num = pedido.numeroPedido || "";
  try {
    await enviarCorreo({
      from: REMITENTE_EMAIL,
      to: email,
      subject: `Pedido ${num} · pendiente de transferencia · ${EMPRESA.nombreComercial}`,
      html: `
        <p>Hola ${escaparHtml((pedido.cliente && pedido.cliente.nombre) || "")},</p>
        <p>Hemos recibido tu pedido <strong>${escaparHtml(num)}</strong>.</p>
        ${(() => {
          const t = pedido.instruccionesTransferencia;
          if (!t || !t.iban) {
            return `<p>Para la transferencia usa los datos bancarios que te mostró Stripe al confirmar el pedido y escribe
              <strong>${escaparHtml(num)}</strong> en el concepto, junto con la referencia que te indicó Stripe.</p>`;
          }
          const concepto = [t.referencia, num].filter(Boolean).join(" ");
          return `
            <p>Datos para la transferencia:</p>
            <p><strong>Titular:</strong> ${escaparHtml(t.titular || "")}<br>
               <strong>IBAN:</strong> ${escaparHtml(t.iban)}<br>
               ${t.bic ? `<strong>BIC:</strong> ${escaparHtml(t.bic)}<br>` : ""}
               ${t.importe != null ? `<strong>Importe:</strong> ${escaparHtml(t.importe.toFixed(2).replace(".", ","))} €<br>` : ""}
               <strong>Concepto:</strong> ${escaparHtml(concepto)}</p>
            <p>Copia el concepto tal cual: así el pago se asocia a tu pedido automáticamente.</p>
            ${t.url ? `<p><a href="${escaparHtml(t.url)}">Ver las instrucciones de pago</a></p>` : ""}`;
        })()}
        <p>En cuanto recibamos el pago te enviaremos la factura y prepararemos tu café.</p>
        <p>Puedes ver el estado de tu pedido en cualquier momento en <strong>Mis pedidos</strong>:</p>
        ${botonCorreo(enlacePedidoCliente(pedido), "Ver mi pedido")}
      `
    });
  } catch (error) {
    console.error(`No se pudo enviar el aviso de transferencia al cliente del pedido ${num}:`, error);
  }
}

// tipo: "pagado" | "transferencia" | "sin_stock"
async function avisarEmpresaPedido(pedido, tipo, pdfFactura) {
  const r = resumenPedidoTexto(pedido);
  const num = pedido.numeroPedido || "";
  const titulos = {
    pagado: `💰 Pedido pagado ${num} · ${r.total}`,
    transferencia: `⏳ Pedido ${num} pendiente de transferencia · ${r.total}`,
    sin_stock: `⚠️ Pedido ${num} PAGADO SIN STOCK · revisar`
  };
  const explicacion = {
    pagado: "El cliente ha pagado. Ya tiene su factura por email; el pedido está listo para preparar y enviar.",
    transferencia: "El cliente ha elegido transferencia bancaria. Stripe avisará cuando llegue el dinero y entonces se facturará automáticamente. No envíes todavía.",
    sin_stock: `El pago se ha cobrado pero no hay stock suficiente. ${pedido.avisoStock || ""}`
  };

  try {
    await enviarCorreo({
      from: REMITENTE_EMAIL,
      to: process.env.AVISO_PEDIDOS_EMAIL || EMPRESA.email,
      subject: titulos[tipo],
      html: `
        <h2>${escaparHtml(titulos[tipo])}</h2>
        <p>${escaparHtml(explicacion[tipo])}</p>
        <p><strong>Cliente:</strong> ${escaparHtml(r.cliente)}<br>
           <strong>Contacto:</strong> ${escaparHtml(r.contacto)}<br>
           <strong>Dirección:</strong> ${escaparHtml(r.direccion)}</p>
        <ul>${r.lineas.map(l => `<li>${escaparHtml(l)}</li>`).join("")}</ul>
        <p><strong>Total:</strong> ${escaparHtml(r.total)}${pedido.factura ? ` · Factura ${escaparHtml(pedido.factura.numero)}` : ""}</p>
        ${bloquePreferenciaContacto(pedido, tipo)}
      `,
      attachments: pdfFactura && pedido.factura
        ? [{ filename: `${pedido.factura.numero}.pdf`, content: pdfFactura }]
        : undefined
    });
  } catch (error) {
    console.error(`No se pudo enviar el aviso por email del pedido ${num}:`, error);
  }

  try {
    await avisarWhatsApp(`${titulos[tipo]}\n${r.cliente}\n${r.lineas.join("\n")}`);
  } catch (error) {
    console.error(`No se pudo enviar el aviso por WhatsApp del pedido ${num}:`, error);
  }
}

async function enviarAlbaranPorEmail(pedido, pdfBuffer) {
  const email = pedido.cliente && pedido.cliente.email;
  if (!email) return;

  await enviarCorreo({
    from: REMITENTE_EMAIL,
    to: email,
    subject: `Tu pedido ${pedido.numeroPedido || ""} va en camino · ${EMPRESA.nombreComercial}`.replace("  ", " "),
    html: `
      <p>Hola ${escaparHtml((pedido.cliente && pedido.cliente.nombre) || "")},</p>
      <p>Tu pedido <strong>${escaparHtml(pedido.numeroPedido || "")}</strong> ya ha salido hacia tu dirección. Adjuntamos el albarán de entrega.</p>
      ${bloqueSeguimientoHtml(pedido)}
      <p>Puedes ver el estado de tu pedido, tu factura y el seguimiento cuando quieras en <strong>Mis pedidos</strong>:</p>
      ${botonCorreo(enlacePedidoCliente(pedido), "Ver mi pedido")}
    `,
    attachments: [{ filename: `${pedido.albaran.numero}.pdf`, content: pdfBuffer }]
  });
}

// ---- Seguimiento del transportista y zona «Mis pedidos» (sin contraseña) ----
// Cada pedido tiene una clave privada (claveCliente) para el botón «Ver mi pedido» de los correos: abre solo ese pedido.
// Para ver todos sus pedidos, el cliente pide en mis-pedidos.html un enlace a su email: sirve una vez y caduca a los 30 min;
// al usarlo se abre una sesión de 2 horas. En Redis solo se guarda la huella (SHA-256) de esos enlaces y sesiones.

const ESTADOS_PAGO_VISIBLES_CLIENTE = ["esperando_transferencia", "pagado", "pagado_sin_stock", "cancelado"];
const MIS_PEDIDOS_ENLACE_S = 30 * 60;
const MIS_PEDIDOS_SESION_S = 2 * 60 * 60;

function claveClientePedido(pedido) {
  if (!pedido.claveCliente) pedido.claveCliente = crypto.randomBytes(24).toString("base64url");
  return pedido.claveCliente;
}

function enlacePedidoCliente(pedido) {
  return `${URL_WEB}/mis-pedidos.html#p=${claveClientePedido(pedido)}`;
}

function botonCorreo(url, texto) {
  return `<p style="margin:18px 0;"><a href="${escaparHtml(url)}" style="display:inline-block;background:#c8a96a;color:#11100f;padding:12px 24px;border-radius:30px;text-decoration:none;font-weight:bold;">${escaparHtml(texto)}</a></p>`;
}

function huellaAcceso(texto) {
  return crypto.createHash("sha256").update(String(texto)).digest("hex");
}

function normalizarEmail(email) {
  return String(email || "").trim().toLowerCase();
}

// Datos del transportista que escribe ella en el panel. Todo opcional; el enlace tiene que ser http(s).
function normalizarSeguimiento(datos) {
  const d = datos || {};
  const transportista = String(d.transportista || "").trim().replace(/\s+/g, " ").slice(0, 60);
  const numero = String(d.numero || "").trim().replace(/\s+/g, " ").slice(0, 80);
  let url = String(d.url || "").trim().slice(0, 500);
  if (url && !/^https?:\/\//i.test(url)) url = "https://" + url;
  if (url) {
    try {
      const u = new URL(url);
      if (!["http:", "https:"].includes(u.protocol)) throw new Error();
      url = u.toString();
    } catch (e) {
      throw new Error("El enlace de seguimiento no es válido. Cópialo tal cual de la web del transportista.");
    }
  }
  if (!transportista && !numero && !url) return null;
  return { transportista, numero, url, fecha: new Date().toISOString() };
}

function bloqueSeguimientoHtml(pedido) {
  const s = pedido.seguimiento;
  if (!s) return "";
  return `
    <div style="margin:16px 0;padding:14px 16px;border:1px solid #e2c47d;border-radius:12px;background:#fffaf0;">
      <p style="margin:0 0 6px;"><strong>Seguimiento del envío</strong></p>
      <p style="margin:0;">
        ${s.transportista ? `Transportista: <strong>${escaparHtml(s.transportista)}</strong><br>` : ""}
        ${s.numero ? `Número de seguimiento: <strong>${escaparHtml(s.numero)}</strong>` : ""}
      </p>
      ${s.url ? botonCorreo(s.url, "Seguir mi envío") : ""}
    </div>`;
}

function estadoPedidoCliente(pedido) {
  if (pedido.estadoPago === "cancelado") return { codigo: "cancelado", texto: "Cancelado" };
  if (pedido.estadoPago === "esperando_transferencia") return { codigo: "transferencia", texto: "Esperando tu transferencia" };
  if (pedido.estadoPreparacion === "enviado") return { codigo: "enviado", texto: "Enviado" };
  return { codigo: "preparacion", texto: "Pagado · en preparación" };
}

// Lo que ve el cliente de su pedido (nunca la clave, el DNI ni datos internos)
function pedidoParaCliente(pedido) {
  const r = resumenPedidoTexto(pedido);
  return {
    numero: pedido.numeroPedido || "",
    fecha: pedido.fecha || null,
    estado: estadoPedidoCliente(pedido),
    lineas: r.lineas,
    total: r.total,
    direccion: r.direccion,
    factura: pedido.factura ? pedido.factura.numero : null,
    albaran: pedido.albaran ? pedido.albaran.numero : null,
    // Preventa: cuándo se envía (para el aviso de «Mis pedidos»)
    preventa: (() => { const i = (pedido.items || []).find(x => x.preventa); return i ? textoPreventa(i.llegada || "próximamente") : null; })(),
    fechaEnvio: pedido.fechaEnvio || null,
    seguimiento: pedido.seguimiento
      ? { transportista: pedido.seguimiento.transportista, numero: pedido.seguimiento.numero, url: pedido.seguimiento.url }
      : null
  };
}

function compararSeguro(a, b) {
  const x = crypto.createHash("sha256").update(String(a)).digest();
  const y = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
}

// Qué pedidos puede ver quien trae este acceso: "s:<sesión>" (todos los de su email) o "p:<clave>" (solo ese pedido)
async function pedidosDelAcceso(acceso) {
  const valor = String(acceso || "");
  const pedidos = await leerPedidos();
  const visibles = pedidos.filter(p => ESTADOS_PAGO_VISIBLES_CLIENTE.includes(p.estadoPago));

  if (valor.startsWith("s:") && valor.length > 20) {
    const email = await redisGet(`mis_pedidos_sesion:${huellaAcceso(valor.slice(2))}`, null);
    if (!email) return null;
    return visibles.filter(p => normalizarEmail(p.cliente && p.cliente.email) === email);
  }
  if (valor.startsWith("p:") && valor.length > 20) {
    const clave = valor.slice(2);
    const pedido = visibles.find(p => p.claveCliente && compararSeguro(p.claveCliente, clave));
    return pedido ? [pedido] : null;
  }
  return null;
}

async function enviarSeguimientoPorEmail(pedido) {
  const email = pedido.cliente && pedido.cliente.email;
  if (!email || !pedido.seguimiento) return;
  await enviarCorreo({
    from: REMITENTE_EMAIL,
    to: email,
    subject: `Seguimiento de tu pedido ${pedido.numeroPedido || ""} · ${EMPRESA.nombreComercial}`.replace("  ", " "),
    html: `
      <p>Hola ${escaparHtml((pedido.cliente && pedido.cliente.nombre) || "")},</p>
      <p>Ya tienes los datos para seguir el envío de tu pedido <strong>${escaparHtml(pedido.numeroPedido || "")}</strong>.</p>
      ${bloqueSeguimientoHtml(pedido)}
      <p>También los tienes, junto con tu factura y tu albarán, en <strong>Mis pedidos</strong>:</p>
      ${botonCorreo(enlacePedidoCliente(pedido), "Ver mi pedido")}
    `
  });
}

//-------------------------------------------------------------------------------------------------CIERRA - FACTURACIÓN--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - VERI*FACTU (REGISTRO DE FACTURAS EN LA AEAT)--------------------------------------------------------------------------------------------//

// Este servidor es el sistema de facturación de la empresa (RD 1007/2023): las facturas de la tienda (FACT) y las de
// mayoristas que pide el ERP (FM) se numeran aquí y, con VERIFACTU_ACTIVO=1, cada una genera un registro de alta
// encadenado (una única cadena de huellas para todas las series) que se remite a la AEAT desde una cola.
// Sin VERIFACTU_ACTIVO todo funciona como antes: solo numeración, sin registro ni QR.
//
// Variables de entorno: VERIFACTU_ACTIVO=1, VERIFACTU_ENTORNO=pruebas|produccion,
// VERIFACTU_CERT_PATH (Secret File de Render con el .p12/.pfx) o VERIFACTU_CERT_BASE64, VERIFACTU_CERT_PASSWORD.
// Opcional: VERIFACTU_DESDE=AAAA-MM-DD (p. ej. 2027-01-01). Con ella, VERI*FACTU se enciende solo ese día
// a las 00:00 hora de Madrid; antes de esa fecha todo funciona como si no estuviera activo.
// Si la fecha está mal escrita no se activa nunca (más vale no enviar que enviar antes de tiempo).
const VERIFACTU_DESDE_TEXTO = String(process.env.VERIFACTU_DESDE || "").trim();
const VERIFACTU_DESDE = !VERIFACTU_DESDE_TEXTO ? ""
  : /^\d{4}-\d{2}-\d{2}$/.test(VERIFACTU_DESDE_TEXTO) ? VERIFACTU_DESDE_TEXTO
  : "9999-12-31";
if (VERIFACTU_DESDE === "9999-12-31") {
  console.error(`VERI*FACTU: VERIFACTU_DESDE="${VERIFACTU_DESDE_TEXTO}" no tiene el formato AAAA-MM-DD; VERI*FACTU queda apagado.`);
}

function hoyMadridISO() {
  const [dia, mes, anio] = verifactu.fechaMadrid(new Date()).split("-");
  return `${anio}-${mes}-${dia}`;
}

const VERIFACTU = {
  configurado: process.env.VERIFACTU_ACTIVO === "1",
  desde: VERIFACTU_DESDE,
  get activo() {
    return this.configurado && (!this.desde || hoyMadridISO() >= this.desde);
  },
  entorno: process.env.VERIFACTU_ENTORNO === "produccion" ? "produccion" : "pruebas",
  sistema: {
    nombreRazon: EMPRESA.nombre,
    nif: EMPRESA.cif,
    nombre: "AURINEGRA FACTURACION",
    id: "AU",
    version: "1.0",
    numeroInstalacion: process.env.VERIFACTU_INSTALACION || "RENDER-1"
  }
};
const SERIES_RESERVADAS = ["FACT", "ALB", "PED"];

// Las claves de Redis llevan el entorno: la cadena de pruebas y la de producción son independientes,
// así que al pasar a producción la primera factura real empieza su propia cadena (PrimerRegistro).
function vfClave(nombre) {
  return `verifactu_${VERIFACTU.entorno}_${nombre}`;
}

// El QR solo se imprime con el entorno de producción: el de pruebas no sirve para que el cliente coteje la factura.
function qrImprimible(factura) {
  return Boolean(factura && factura.verifactu && factura.verifactu.entorno === "produccion");
}

function certificadoVerifactu() {
  const ruta = process.env.VERIFACTU_CERT_PATH;
  const base64 = process.env.VERIFACTU_CERT_BASE64;
  const pfx = base64 ? Buffer.from(base64, "base64") : (ruta && fs.existsSync(ruta) ? fs.readFileSync(ruta) : null);

  if (!pfx) throw new Error("Falta el certificado electrónico (VERIFACTU_CERT_PATH o VERIFACTU_CERT_BASE64)");
  return { pfx, passphrase: process.env.VERIFACTU_CERT_PASSWORD || "" };
}

// registro: { id, tipo: "alta" | "anulacion", numSerie, fechaExpedicion, tipoFactura, importeTotal, huella, xml,
//             estado: "pendiente" | "Correcto" | "AceptadoConErrores" | "Incorrecto", error, csv, creado, enviado }
async function leerRegistroVerifactu(id) { return redisGet(vfClave(`registro:${id}`), null); }
async function guardarRegistroVerifactu(registro) { await redisSet(vfClave(`registro:${registro.id}`), registro); }

// Añade un registro al final de la cadena. Debe llamarse dentro del bloqueo de la cadena (vfClave("lock_cadena")).
async function encadenarRegistro(construir, datosRegistro) {
  const ahora = new Date();
  const anterior = await redisGet(vfClave("ultimo"), null);
  const { huella, xml } = construir({
    nifEmisor: EMPRESA.cif,
    marcaTemporal: verifactu.marcaTemporal(ahora),
    huellaAnterior: anterior ? anterior.huella : "",
    anterior,
    sistema: VERIFACTU.sistema
  });

  const id = await redisComando("INCR", vfClave("contador_registros"));
  await guardarRegistroVerifactu({ id, ...datosRegistro, huella, xml, estado: "pendiente", creado: ahora.toISOString() });
  await redisComando("RPUSH", vfClave("cola"), id);
  await redisSet(vfClave("ultimo"), {
    nifEmisor: EMPRESA.cif, numSerie: datosRegistro.numSerie, fechaExpedicion: datosRegistro.fechaExpedicion, huella, registroId: id
  });
  return { id, huella };
}

// Emite una factura: siguiente número de su serie y, con VERI*FACTU, su registro de alta.
// datos: { serie, tipoFactura, descripcion, destinatario, desglose: [{ tipo, base, cuota, tipoRE?, cuotaRE?, exencion? }],
//          cuotaTotal, importeTotal, facturasRectificadas? }  (importes en céntimos)
// idempotencia: clave opcional para que un reintento del ERP no emita la misma factura dos veces.
async function emitirFactura(datos, idempotencia = null) {
  const factura = await conBloqueo(vfClave("lock_cadena"), async () => {
    if (idempotencia) {
      const previa = await redisGet(`factura_emitida:${idempotencia}`, null);
      if (previa) return previa;
    }

    const ahora = new Date();
    const numero = await generarNumeroDocumento(datos.serie);
    const fechaExpedicion = verifactu.fechaMadrid(ahora);
    const emitida = { numero, fecha: ahora.toISOString(), fechaExpedicion };

    if (VERIFACTU.activo) {
      const { id, huella } = await encadenarRegistro(
        base => verifactu.registroAlta({ ...base, ...datos, nombreEmisor: EMPRESA.nombre, numSerie: numero, fechaExpedicion }),
        { tipo: "alta", numSerie: numero, fechaExpedicion, tipoFactura: datos.tipoFactura, importeTotal: datos.importeTotal }
      );
      await redisSet(vfClave(`factura:${numero}`), id);
      emitida.verifactu = {
        registroId: id,
        huella,
        entorno: VERIFACTU.entorno,
        qr: verifactu.urlQR({ nifEmisor: EMPRESA.cif, numSerie: numero, fechaExpedicion, importeTotal: datos.importeTotal, entorno: VERIFACTU.entorno })
      };
    }

    if (idempotencia) await redisSet(`factura_emitida:${idempotencia}`, emitida);
    return emitida;
  });

  procesarColaVerifactu().catch(error => console.error("VERI*FACTU: error procesando la cola:", error.message));
  return factura;
}

// Junta las filas que comparten el mismo tipo de IVA sumando sus importes (VERI*FACTU y el PDF
// esperan una sola línea de desglose por tipo). Los importes se suman redondeados a céntimos.
function agruparPorTipo(filas, campoTipo, campos) {
  const grupos = [];
  for (const fila of filas) {
    const existente = grupos.find(g => g[campoTipo] === fila[campoTipo]);
    if (!existente) { grupos.push({ ...fila }); continue; }
    for (const campo of campos) existente[campo] = Math.round((existente[campo] + fila[campo]) * 100) / 100;
  }
  return grupos;
}

// Datos de registro de la factura de un pedido de la tienda: café al 10 % y, si lo hay, envío a su
// tipo (10 %, o 21 % en pedidos antiguos), con los mismos importes redondeados que aparecen en el PDF.
function datosFacturaPedido(pedido) {
  const totalCafe = Number(totalPedido(pedido).toFixed(2));
  const { base, iva } = desglosarIva(totalCafe);
  const filas = [{ tipo: 10, base: verifactu.aCentimos(base), cuota: verifactu.aCentimos(iva) }];
  for (const parte of lineasIvaEnvio(pedido.envio)) {
    filas.push({
      tipo: Math.round(parte.tipo * 100),
      base: verifactu.aCentimos(parte.base),
      cuota: verifactu.aCentimos(parte.iva)
    });
  }
  const desglose = agruparPorTipo(filas, "tipo", ["base", "cuota"]);

  const cuotaTotal = desglose.reduce((suma, d) => suma + d.cuota, 0);
  const c = pedido.cliente || {};
  const nombreDestinatario = `${c.nombre || ""} ${c.apellidos || ""}`.trim();
  // Cliente de Portugal: se identifica con IDOtro (país PT). Empresa: NIF-IVA (tipo 02, «PT» + NIF);
  // particular: documento oficial de su país de residencia (tipo 04, su NIF portugués).
  const destinatario = paisCliente(c) === "PT"
    ? (c.tipoCliente === "empresa"
      ? { nombre: nombreDestinatario, pais: "PT", idType: "02", id: `PT${claveCliente(c)}` }
      : { nombre: nombreDestinatario, pais: "PT", idType: "04", id: claveCliente(c) })
    : { nombre: nombreDestinatario, nif: claveCliente(c) };
  return {
    serie: "FACT",
    tipoFactura: "F1",
    descripcion: "Venta de café en la tienda online",
    destinatario,
    desglose,
    cuotaTotal,
    importeTotal: desglose.reduce((suma, d) => suma + d.base, 0) + cuotaTotal
  };
}

// Anula el registro de una factura expedida por error (no sustituye a una rectificativa).
async function anularFactura(numSerie) {
  if (!VERIFACTU.activo) throw new Error("VERI*FACTU no está activo");

  const resultado = await conBloqueo(vfClave("lock_cadena"), async () => {
    const idAlta = await redisGet(vfClave(`factura:${numSerie}`), null);
    const alta = idAlta && await leerRegistroVerifactu(idAlta);
    if (!alta) throw Object.assign(new Error("No hay registro de esa factura"), { status: 404 });
    if (alta.anulada) throw Object.assign(new Error("La factura ya estaba anulada"), { status: 400 });

    const { id } = await encadenarRegistro(
      base => verifactu.registroAnulacion({ ...base, numSerie, fechaExpedicion: alta.fechaExpedicion }),
      { tipo: "anulacion", numSerie, fechaExpedicion: alta.fechaExpedicion }
    );
    await guardarRegistroVerifactu({ ...alta, anulada: id });
    return { registroId: id };
  });

  procesarColaVerifactu().catch(error => console.error("VERI*FACTU: error procesando la cola:", error.message));
  return resultado;
}

// Envía a la AEAT los registros en cola, respetando el TiempoEsperaEnvio que indique la AEAT
// (o antes, si se acumulan 1000). Un fallo de comunicación deja los registros en cola para el siguiente intento.
let enviandoVerifactu = false;

async function procesarColaVerifactu() {
  if (!VERIFACTU.activo || !redisConfigurado() || enviandoVerifactu) return;
  enviandoVerifactu = true;

  try {
    const ids = (await redisComando("LRANGE", vfClave("cola"), 0, verifactu.MAX_REGISTROS_POR_ENVIO - 1)) || [];
    const esperaHasta = Number(await redisGet(vfClave("espera_hasta"), 0));
    if (ids.length === 0 || (Date.now() < esperaHasta && ids.length < verifactu.MAX_REGISTROS_POR_ENVIO)) return;

    const registros = (await Promise.all(ids.map(leerRegistroVerifactu))).filter(Boolean);
    let respuesta;
    try {
      const sobre = verifactu.sobreEnvio({ nombreRazon: EMPRESA.nombre, nif: EMPRESA.cif }, registros.map(r => r.xml));
      respuesta = await verifactu.enviar(sobre, { entorno: VERIFACTU.entorno, certificado: certificadoVerifactu() });
    } catch (error) {
      await redisSet(vfClave("espera_hasta"), Date.now() + verifactu.ESPERA_POR_DEFECTO_S * 1000);
      await redisSet(vfClave("ultimo_error"), { fecha: new Date().toISOString(), error: error.message });
      console.error("VERI*FACTU: no se pudo enviar a la AEAT, se reintentará:", error.message);
      return;
    }

    const lineas = new Map(respuesta.lineas.map(l => [`${l.operacion === "Anulacion" ? "anulacion" : "alta"}|${l.numSerie}`, l]));
    const sinRespuesta = [];
    for (const registro of registros) {
      const linea = lineas.get(`${registro.tipo}|${registro.numSerie}`);
      if (!linea) {
        sinRespuesta.push(registro.id);
        continue;
      }
      // Un duplicado significa que la AEAT ya tenía ese registro (p. ej. de un envío anterior sin respuesta).
      const estado = linea.codigoError === "3000" && linea.estadoDuplicado
        ? (linea.estadoDuplicado === "Correcta" ? "Correcto" : linea.estadoDuplicado === "AceptadaConErrores" ? "AceptadoConErrores" : "Incorrecto")
        : linea.estado;
      await guardarRegistroVerifactu({
        ...registro, estado, codigoError: linea.codigoError, error: linea.error, csv: respuesta.csv, enviado: new Date().toISOString()
      });
      if (estado === "Incorrecto") console.error(`VERI*FACTU: registro ${registro.numSerie} rechazado: ${linea.codigoError} ${linea.error}`);
    }

    // Se sacan de la cola los enviados; los que no vinieron en la respuesta vuelven al final.
    await redisComando("LTRIM", vfClave("cola"), ids.length, -1);
    if (sinRespuesta.length) await redisComando("RPUSH", vfClave("cola"), ...sinRespuesta);
    await redisSet(vfClave("espera_hasta"), Date.now() + respuesta.esperaSegundos * 1000);
    await redisSet(vfClave("ultimo_envio"), { fecha: new Date().toISOString(), estado: respuesta.estadoEnvio, csv: respuesta.csv, registros: registros.length });
    await redisSet(vfClave("ultimo_error"), null);
  } finally {
    enviandoVerifactu = false;
  }
}

// Si hay fecha de inicio, el temporizador corre desde ya: procesarColaVerifactu no hace nada hasta ese día.
if (VERIFACTU.configurado) {
  console.log(VERIFACTU.activo
    ? `VERI*FACTU activo (entorno: ${VERIFACTU.entorno})`
    : `VERI*FACTU programado: se activa el ${VERIFACTU.desde} (entorno: ${VERIFACTU.entorno})`);
  setInterval(() => procesarColaVerifactu().catch(error => console.error("VERI*FACTU:", error.message)), 60 * 1000);
}

// Estado para el ERP/panel: cola, último envío y los últimos registros (sin el XML).
app.get("/api/verifactu/estado", requiereAdmin, async (req, res) => {
  try {
    const total = Number(await redisGet(vfClave("contador_registros"), 0));
    const ids = [];
    for (let id = total; id > 0 && ids.length < 200; id--) ids.push(id);
    const crudos = ids.length ? await redisComando("MGET", ...ids.map(id => vfClave(`registro:${id}`))) : [];
    const registros = crudos.filter(Boolean).map(texto => {
      const { xml, ...resumen } = JSON.parse(texto);
      return resumen;
    });

    res.json({
      activo: VERIFACTU.activo,
      programadoDesde: VERIFACTU.configurado && !VERIFACTU.activo ? VERIFACTU.desde : "",
      entorno: VERIFACTU.entorno,
      enCola: Number(await redisComando("LLEN", vfClave("cola"))),
      ultimoEnvio: await redisGet(vfClave("ultimo_envio"), null),
      ultimoError: await redisGet(vfClave("ultimo_error"), null),
      registros
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer el estado de VERI*FACTU" });
  }
});

app.post("/api/verifactu/enviar", requiereAdmin, async (req, res) => {
  try {
    await redisSet(vfClave("espera_hasta"), 0);
    await procesarColaVerifactu();
    res.json({ success: true, enCola: Number(await redisComando("LLEN", vfClave("cola"))) });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.post("/api/verifactu/anular", requiereAdmin, async (req, res) => {
  try {
    res.json({ success: true, ...(await anularFactura(String((req.body || {}).numero || ""))) });
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message });
  }
});

function validarFacturaErp(d) {
  if (!d || typeof d !== "object") return "Faltan los datos de la factura";
  if (!/^[\w-]{8,64}$/.test(String(d.idempotencia || ""))) return "Falta la clave de idempotencia";
  if (!/^[A-Z0-9]{1,10}$/.test(String(d.serie || "")) || SERIES_RESERVADAS.includes(d.serie)) return "Serie no válida";
  if (!["F1", "F2", "R1", "R2", "R3", "R4", "R5"].includes(d.tipoFactura)) return "Tipo de factura no válido";
  if (d.tipoFactura.startsWith("R") && !(Array.isArray(d.facturasRectificadas) && d.facturasRectificadas.length)) {
    return "Una rectificativa debe indicar la factura rectificada";
  }
  const dest = d.destinatario;
  if (d.tipoFactura !== "F2" && !(dest && dest.nombre && (dest.nif || (dest.pais && dest.id)))) return "Faltan los datos del destinatario";
  if (!Array.isArray(d.desglose) || d.desglose.length < 1 || d.desglose.length > 12) return "El desglose debe tener entre 1 y 12 líneas";

  const enteros = d.desglose.flatMap(l => [l.base, l.cuota || 0, l.cuotaRE || 0]).concat([d.cuotaTotal, d.importeTotal]);
  if (!enteros.every(Number.isInteger)) return "Los importes deben ir en céntimos (enteros)";
  const cuotas = d.desglose.reduce((s, l) => s + (l.cuota || 0) + (l.cuotaRE || 0), 0);
  const bases = d.desglose.reduce((s, l) => s + l.base, 0);
  if (cuotas !== d.cuotaTotal || bases + cuotas !== d.importeTotal) return "Los totales no cuadran con el desglose";
  return null;
}

// El ERP emite aquí las facturas de mayoristas: así toda la facturación comparte numeración, cadena y envío a la AEAT.
app.post("/api/facturas-erp", requiereAdmin, async (req, res) => {
  try {
    const d = req.body;
    const error = validarFacturaErp(d);
    if (error) return res.status(400).json({ error });

    const factura = await emitirFactura({
      serie: d.serie,
      tipoFactura: d.tipoFactura,
      descripcion: String(d.descripcion || "Venta de café").slice(0, 500),
      destinatario: d.destinatario,
      desglose: d.desglose,
      cuotaTotal: d.cuotaTotal,
      importeTotal: d.importeTotal,
      tipoRectificativa: d.tipoRectificativa,
      facturasRectificadas: d.facturasRectificadas
    }, `erp-${d.idempotencia}`);
    res.json(factura);
  } catch (error) {
    console.error("No se pudo emitir la factura del ERP:", error);
    res.status(500).json({ error: "No se pudo emitir la factura" });
  }
});

//-------------------------------------------------------------------------------------------------CIERRA - VERI*FACTU--------------------------------------------------------------------------------------------//


/**-------------------------------------------------------------------------------------------------ABRE - EMAIL IONOS--------------------------------------------------------------------------------------------
const transporter = nodemailer.createTransport({
  host: "smtp.ionos.es",
  port: 587,
  secure: false,
  auth: {
    user: process.env.EMAIL_USER,
    pass: process.env.EMAIL_PASS
  },
  tls: {
    rejectUnauthorized: false
  }
});
//-------------------------------------------------------------------------------------------------CIERRA - EMAIL IONOS--------------------------------------------------------------------------------------------*/


//-------------------------------------------------------------------------------------------------ABRE - VALIDACIÓN DE DATOS DEL CLIENTE--------------------------------------------------------------------------------------------//

function validarDniNie(valor) {
  const v = String(valor || "").trim().toUpperCase().replace(/[-\s]/g, "");
  const dniRegex = /^(\d{8})([A-Z])$/;
  const nieRegex = /^([XYZ])(\d{7})([A-Z])$/;
  const letras = "TRWAGMYFPDXBNJZSQVHLCKE";
  let numero, letra;

  if (dniRegex.test(v)) {
    const m = v.match(dniRegex);
    numero = parseInt(m[1], 10);
    letra = m[2];
  } else if (nieRegex.test(v)) {
    const m = v.match(nieRegex);
    const prefijo = { X: "0", Y: "1", Z: "2" }[m[1]];
    numero = parseInt(prefijo + m[2], 10);
    letra = m[3];
  } else {
    return false;
  }

  return letras[numero % 23] === letra;
}

// Validación de formato del CIF (letra de tipo de entidad + 7 dígitos + dígito/letra de control).
// No recalcula el dígito de control (depende del tipo de entidad): solo valida el formato.
function validarCif(valor) {
  const v = String(valor || "").trim().toUpperCase().replace(/[-\s]/g, "");
  return /^[ABCDEFGHJNPQRSUVW]\d{7}[0-9A-J]$/.test(v);
}

function validarClienteServidor(cliente) {
  if (!cliente || typeof cliente !== "object") return "Faltan los datos de envío y facturación";

  const esEmpresa = cliente.tipoCliente === "empresa";

  const requeridos = esEmpresa
    ? ["nombre", "dni", "telefono", "email", "direccion", "codigoPostal", "localidad", "provincia"]
    : ["nombre", "apellidos", "dni", "telefono", "email", "direccion", "codigoPostal", "localidad", "provincia"];

  for (const campo of requeridos) {
    if (!cliente[campo] || !String(cliente[campo]).trim()) {
      return `Falta el campo "${campo}" en los datos de envío/facturación`;
    }
  }

  const pais = paisCliente(cliente);
  if (pais === "PT") {
    if (!validarNifPortugal(cliente.dni)) return "El NIF portugués no es válido (9 cifras)";
    if (!/^(\+?351)?9\d{8}$/.test(String(cliente.telefono).replace(/[\s-]/g, ""))) return "El telemóvel no es válido (9 cifras, empieza por 9)";
  } else {
    if (esEmpresa) {
      if (!validarCif(cliente.dni)) return "El CIF no es válido";
    } else if (!validarDniNie(cliente.dni)) {
      return "El DNI/NIF/NIE no es válido";
    }
    if (!/^[67]\d{8}$/.test(String(cliente.telefono).replace(/[\s-]/g, ""))) return "El teléfono móvil no es válido";
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(cliente.email).trim())) return "El email no es válido";

  // Código postal y destino: las mismas reglas que el cálculo del envío (envios.js)
  const destino = envios.destinoEnvio(pais, cliente.codigoPostal);
  if (destino.error) return destino.error;
  const territorio = envios.CONFIG.territorios[destino.territorio];
  if (territorio && territorio.ventaActiva === false) return territorio.aviso || "De momento no enviamos a ese destino";

  return null;
}

// NIF de Portugal: 9 cifras y la última es de control (módulo 11)
function validarNifPortugal(valor) {
  const v = String(valor || "").trim().toUpperCase().replace(/^PT/, "").replace(/[-\s]/g, "");
  if (!/^\d{9}$/.test(v)) return false;
  let suma = 0;
  for (let i = 0; i < 8; i++) suma += Number(v[i]) * (9 - i);
  const control = 11 - (suma % 11);
  return (control >= 10 ? 0 : control) === Number(v[8]);
}

//-------------------------------------------------------------------------------------------------CIERRA - VALIDACIÓN DE DATOS DEL CLIENTE--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - CONFIRMACIÓN DE PAGO (solo se llama desde el webhook, nunca desde el navegador)--------------------------------------------------------------------------------------------//

// Stripe confirma que el pago se ha cobrado de verdad: aquí (y solo aquí) se reserva el stock y se registra el movimiento.
async function confirmarPagoPedido(session) {
  // Compra de una tarjeta regalo: no es un pedido de café (no reserva stock ni factura aún)
  if (session.metadata && session.metadata.tipo === "regalo") {
    await activarTarjetaRegalo(session);
    return;
  }

  const pedidos = await leerPedidos();
  const pedido = pedidos.find(p => p.id === session.id);

  if (!pedido) {
    console.error(`Webhook: no se encontró el pedido para la sesión ${session.id}`);
    return;
  }

  if (pedido.estadoPago === "pagado") {
    return; // Stripe puede reenviar el mismo evento más de una vez: no reservamos dos veces
  }

  // Pago confirmado: si llevaba código de bienvenida, queda gastado
  try {
    await marcarCodigoBienvenidaUsado(pedido);
  } catch (error) {
    console.error(`No se pudo marcar como usado el código del pedido ${pedido.numeroPedido || pedido.id}:`, error.message);
  }
  // Si se pagó (en parte) con tarjeta regalo, el saldo retenido se gasta
  try {
    await consumirSaldoRegalo(pedido);
  } catch (error) {
    console.error(`No se pudo descontar el saldo regalo del pedido ${pedido.numeroPedido || pedido.id}:`, error.message);
  }
  // Primer mes de una suscripción: se da de alta con la tarjeta guardada
  try {
    await crearSuscripcionDesdePedido(pedido, session);
  } catch (error) {
    console.error(`No se pudo crear la suscripción del pedido ${pedido.numeroPedido || pedido.id}:`, error.message);
  }

  const stockReal = await leerStockReal();
  const reservado = await leerReservado();
  const movimientos = await leerMovimientos();

  // Revalidamos stock por si ha cambiado entre que se creó la sesión y que se confirmó el pago
  const faltantes = [];
  for (const item of pedido.items) {
    const real = Number(vacioParaCodigo(stockReal, item.lote)[item.peso] || 0);
    const yaReservado = Number(vacioParaCodigo(reservado, item.lote)[item.peso] || 0);
    const disponible = Math.max(0, real - yaReservado);

    if (item.cantidad > disponible) {
      faltantes.push(`${item.lote} / ${item.peso} g (necesita ${item.cantidad}, disponible ${disponible})`);
    }
  }

  if (faltantes.length > 0) {
    pedido.estadoPago = "pagado_sin_stock";
    pedido.avisoStock = `Pago confirmado pero sin stock suficiente: ${faltantes.join("; ")}. Revisar manualmente.`;
    await redisSet("pedidos", pedidos);
    console.error(`ATENCIÓN: el pedido ${pedido.id} se ha pagado pero no hay stock suficiente. Revisar a mano.`);
    await avisarEmpresaPedido(pedido, "sin_stock");
    return;
  }

  for (const item of pedido.items) {
    reservado[item.lote] = vacioParaCodigo(reservado, item.lote);
    const anterior = Number(reservado[item.lote][item.peso] || 0);
    reservado[item.lote][item.peso] = anterior + item.cantidad;

    movimientos.push({
      fecha: new Date().toISOString(),
      codigo: item.lote,
      peso: item.peso,
      tipo: "reserva",
      campo: "reservado",
      anterior,
      nuevo: anterior + item.cantidad,
      diferencia: item.cantidad,
      pedidoId: pedido.id,
      observaciones: "Reserva creada al confirmarse el pago"
    });
  }

  pedido.estadoPago = "pagado";
  pedido.estadoPreparacion = pedido.estadoPreparacion || "pendiente";
  pedido.referenciaPago = {
    proveedor: String(session.id).startsWith("reg_") ? "tarjeta_regalo" : "stripe",
    sessionId: session.id,
    paymentIntentId: session.payment_intent || null
  };

  let pdfFactura = null;
  try {
    // Si Stripe reenvía el evento tras un fallo a medias, la clave del pedido evita emitir otra factura.
    pedido.factura = await emitirFactura(datosFacturaPedido(pedido), `pedido-${pedido.id}`);
    pdfFactura = await construirFacturaPDF(pedido);
    await actualizarFichaCliente(pedido);
  } catch (error) {
    console.error(`No se pudo generar la factura del pedido ${pedido.id}:`, error);
  }

  // El correo va aparte: si falla, la factura y la ficha del cliente quedan igualmente guardadas
  if (pdfFactura) {
    try {
      await enviarFacturaPorEmail(pedido, pdfFactura);
    } catch (error) {
      console.error(`No se pudo enviar la factura por email del pedido ${pedido.numeroPedido || pedido.id}:`, error.message);
    }
  }

  await redisSet("stock_reservado", reservado);
  await redisSet("movimientos", movimientos);
  await redisSet("pedidos", pedidos);

  // Aviso a la empresa (con la factura adjunta) cuando ya está todo guardado
  await avisarEmpresaPedido(pedido, "pagado", pdfFactura);
}

// La sesión de pago caducó sin que el cliente pagara: como ya no se reserva nada al crearla, solo hay que marcar el pedido.
async function cancelarPedidoExpirado(session) {
  await liberarSaldoRegalo(session.id);
  if (session.metadata && session.metadata.tipo === "regalo") {
    const tarjetas = await leerTarjetasRegalo();
    const t = tarjetas.find(x => x.sessionId === session.id && x.estado === "pendiente_pago");
    if (t) { t.estado = "cancelada"; await redisSet("tarjetas_regalo", tarjetas); }
    return;
  }
  const pedidos = await leerPedidos();
  const pedido = pedidos.find(p => p.id === session.id);

  if (!pedido || pedido.estadoPago !== "pendiente_pago") return;

  pedido.estadoPago = "cancelado";
  await redisSet("pedidos", pedidos);
}

// El cliente eligió transferencia: el checkout ha terminado pero el dinero aún no ha llegado.
// No se reserva stock ni se factura hasta checkout.session.async_payment_succeeded.
async function marcarEsperandoTransferencia(session) {
  const pedidos = await leerPedidos();
  const pedido = pedidos.find(p => p.id === session.id);

  if (!pedido || pedido.estadoPago !== "pendiente_pago") return;

  pedido.estadoPago = "esperando_transferencia";

  // Datos de la transferencia que genera Stripe (IBAN propio del pedido, referencia y página con las instrucciones)
  try {
    if (session.payment_intent) {
      const pi = await stripe.paymentIntents.retrieve(session.payment_intent);
      const ins = pi.next_action && pi.next_action.display_bank_transfer_instructions;
      if (ins) {
        const iban = (ins.financial_addresses || []).find(f => f.iban);
        pedido.instruccionesTransferencia = {
          url: ins.hosted_instructions_url || null,
          referencia: ins.reference || null,
          importe: typeof ins.amount_remaining === "number" ? ins.amount_remaining / 100 : null,
          iban: iban ? iban.iban.iban : null,
          bic: iban ? iban.iban.bic : null,
          titular: iban ? iban.iban.account_holder_name : null
        };
      }
    }
  } catch (error) {
    console.error(`No se pudieron leer los datos de transferencia del pedido ${pedido.numeroPedido}:`, error);
  }

  claveClientePedido(pedido); // para el botón «Ver mi pedido» del correo al cliente (se guarda aquí, antes de enviarlo)
  await redisSet("pedidos", pedidos);

  await avisarEmpresaPedido(pedido, "transferencia");
  await enviarAvisoTransferenciaCliente(pedido);
}

// La transferencia no llegó (o el pago diferido falló): el pedido se cancela.
async function cancelarPedidoPagoFallido(session) {
  await liberarSaldoRegalo(session.id);
  const pedidos = await leerPedidos();
  const pedido = pedidos.find(p => p.id === session.id);

  if (!pedido || (pedido.estadoPago !== "pendiente_pago" && pedido.estadoPago !== "esperando_transferencia")) return;

  pedido.estadoPago = "cancelado";
  pedido.avisoPago = "El pago diferido (transferencia) no se completó.";
  await redisSet("pedidos", pedidos);
}

//-------------------------------------------------------------------------------------------------CIERRA - CONFIRMACIÓN DE PAGO--------------------------------------------------------------------------------------------//

app.post("/create-checkout-session", async (req, res) => {
  try {
    const { carrito, cliente } = req.body;

    // Sin aceptar las condiciones de venta no se puede pagar (la casilla está en el carrito)
    if (req.body.aceptaCondiciones !== true) {
      return res.status(400).json({ error: "Para continuar, marca la casilla de aceptación de las condiciones de venta." });
    }

    // Cada intento crea un pedido pendiente y gasta un número de pedido: como mucho 15 por hora por IP
    const claveCheckout = `checkout|${ipCliente(req)}`;
    if (vecesEnVentana(claveCheckout, 60 * 60 * 1000) >= 15) {
      return res.status(429).json({ error: "Demasiados intentos de pago seguidos. Espera un poco o escríbenos por WhatsApp." });
    }
    registrarVez(claveCheckout);

    if (!Array.isArray(carrito) || carrito.length === 0) {
      return res.status(400).json({ error: "El carrito está vacío" });
    }

    const errorCliente = validarClienteServidor(cliente);
    if (errorCliente) {
      return res.status(400).json({ error: errorCliente });
    }

    // Cómo quiere el cliente que le avisemos (la factura va siempre por email)
    if (!["email", "whatsapp", "sms"].includes(cliente.preferenciaContacto)) {
      cliente.preferenciaContacto = "email";
    }

    // Solo se guardan los campos conocidos, como texto, con longitud máxima y sin < > (nada de HTML/código
    // en datos que luego se muestran en el panel, los emails y la factura).
    const LIMITES_CLIENTE = {
      tipoCliente: 20, nombre: 100, apellidos: 100, dni: 20, telefono: 20, email: 120,
      direccion: 160, codigoPostal: 8, localidad: 80, provincia: 80, preferenciaContacto: 10, pais: 2
    };
    cliente.pais = paisCliente(cliente);   // "ES" o "PT"; cualquier otra cosa se toma como España
    for (const campo of Object.keys(cliente)) {
      if (!LIMITES_CLIENTE[campo]) delete cliente[campo];
    }
    for (const [campo, max] of Object.entries(LIMITES_CLIENTE)) {
      if (cliente[campo] != null) {
        cliente[campo] = String(cliente[campo]).replace(/[<>]/g, "").trim().slice(0, max);
      }
    }

    // Se vuelve a validar tras limpiar (p. ej. un nombre que solo tuviera "<>" quedaría vacío)
    const errorTrasLimpiar = validarClienteServidor(cliente);
    if (errorTrasLimpiar) {
      return res.status(400).json({ error: errorTrasLimpiar });
    }

    // Un DNI/CIF ya registrado a nombre de otra persona o empresa no se puede usar con otro nombre.
    // No se dice a nombre de quién está (sería revelar datos de otro cliente).
    try {
      const clientes = await leerClientes();
      const ficha = clientes[claveCliente(cliente)];
      if (ficha && !mismoTitular(ficha, cliente)) {
        // Seguro por si alguien se salta el aviso del formulario (que ya lo comprueba mientras se rellena)
        return res.status(409).json({ campo: "dni", error: mensajeTitularDistinto(cliente) });
      }
    } catch (error) {
      console.error("No se pudo comprobar el titular del DNI/CIF (se continúa con el pago):", error);
    }

    // Suscripción y tarjeta regalo se compran solas (no se mezclan con otros productos en el mismo pago)
    const especiales = carrito.filter(i => i && (i.tipo === "suscripcion" || i.tipo === "regalo"));
    let esSuscripcion = false;
    if (especiales.length) {
      if (carrito.length !== 1) {
        return res.status(400).json({ error: "La suscripción y la tarjeta regalo se pagan solas: termina primero tu otra compra o quítala del carrito." });
      }
      const extras = await leerConfigExtras();
      if (carrito[0].tipo === "regalo") {
        if (!extras.regalosActivos) return res.status(400).json({ error: "Las tarjetas regalo no están disponibles ahora mismo." });
        return await crearPagoTarjetaRegalo(res, carrito[0], cliente, extras);
      }
      if (!extras.suscripcionesActivas) return res.status(400).json({ error: "La suscripción no está disponible ahora mismo." });
      if (req.body.codigoDescuento) return res.status(400).json({ error: "La suscripción ya lleva su descuento y no se puede usar con otros códigos." });
      // La suscripción es siempre 2 bolsas de 250 g (el servidor lo fija, no el navegador)
      carrito[0].peso = PESO_SUSCRIPCION;
      carrito[0].cantidad = BOLSAS_SUSCRIPCION;
      esSuscripcion = true;
    }

    const catalogo = await leerCatalogo();
    const stockReal = await leerStockReal();
    const reservado = await leerReservado();
    const publicacion = await leerPublicacion();

    // Formatos que ya no se publican (p. ej. un 500 g que quedó en un carrito antiguo): no se venden.
    for (const item of carrito) {
      const lote = catalogo[item && item.lote];
      if (lote && !pesoPublicado(publicacion, lote.proceso, item.peso)) {
        return res.status(400).json({
          error: `El formato de ${etiquetaPeso(item.peso)} de ${lote.proceso} ya no está a la venta. Quítalo del carrito para continuar.`
        });
      }
    }

    // unidades necesarias por lote + formato en este pedido (varias líneas pueden compartir el mismo lote/formato)
    const unidadesNecesarias = {}; // "CODIGO|peso" -> unidades

    const lineItems = carrito.map(item => {
      const lote = catalogo[item.lote];

      if (!lote || lote.estado !== "activo") {
        throw new Error(`El lote "${item.lote}" ya no está disponible`);
      }
      if (esSuscripcion && esPreventa(lote)) {
        throw new Error("La suscripción no está disponible para el café en preventa.");
      }

      // La molienda solo puede ser una de las permitidas (si no, en grano); el nombre del producto lo pone el servidor
      // (antes llegaba del navegador y acababa en Stripe, la factura y el panel tal cual).
      item.molienda = MOLIENDAS_VALIDAS.includes(item.molienda) ? item.molienda : MOLIENDA_UNICA;
      item.nombre = EMPRESA.nombreComercial;

      const precioUnitario = Number(lote.precios[item.peso]);

      if (!Number.isFinite(precioUnitario)) {
        throw new Error(`El formato de ${item.peso} g no existe para el lote "${item.lote}"`);
      }

      const cantidad = Number(item.cantidad);

      if (!Number.isInteger(cantidad) || cantidad < 1) {
        throw new Error(`Cantidad inválida para el lote "${item.lote}"`);
      }

      const clave = `${item.lote}|${item.peso}`;
      unidadesNecesarias[clave] = (unidadesNecesarias[clave] || 0) + cantidad;

      return {
        precioUnitario,
        cantidad,
        item,
        lote,
        lineItem: {
          price_data: {
            currency: "eur",
            product_data: {
              name: item.nombre,
              description: [esPreventa(lote) && textoPreventa(llegadaPreventa(lote)).toUpperCase(), `Lote ${lote.codigo}`, lote.proceso, `${item.peso} g`, item.molienda, etiquetaTueste(lote) && `Tueste ${etiquetaTueste(lote)}`].filter(Boolean).join(" · ")
            },
            unit_amount: Math.round(precioUnitario * 100)
          },
          quantity: cantidad
        }
      };
    });

    for (const clave of Object.keys(unidadesNecesarias)) {
      const [codigoLote, peso] = clave.split("|");
      const real = Number(vacioParaCodigo(stockReal, codigoLote)[peso] || 0);
      const yaReservado = Number(vacioParaCodigo(reservado, codigoLote)[peso] || 0);
      const disponible = Math.max(0, real - yaReservado);

      if (unidadesNecesarias[clave] > disponible) {
        return res.status(409).json({
          error: `No hay stock suficiente del lote "${codigoLote}" en formato ${peso} g. Disponible: ${disponible} unidades.`
        });
      }
    }

    // Código de bienvenida de la newsletter: se vuelve a comprobar aquí (primera compra, sin usar, sin caducar).
    // El descuento se aplica al precio de cada bolsa, así la factura, VERI*FACTU y Stripe cuadran solos.
    let descuento = null;
    // Código de entrega en mano (familia, amigos, vecinos): sin gastos de envío. No se suma a otros códigos.
    const entregaMano = !esSuscripcion && Boolean(req.body.codigoDescuento) && await esCodigoEntregaMano(req.body.codigoDescuento);
    if (esSuscripcion) {
      const pct = Number((await leerConfigExtras()).descuentoSuscripcion);
      for (const li of lineItems) {
        const original = li.precioUnitario;
        const rebajado = redondear2(original * (1 - pct / 100));
        li.precioOriginal = original;
        li.precioUnitario = rebajado;
        li.lineItem.price_data.unit_amount = Math.round(rebajado * 100);
        li.lineItem.price_data.product_data.name = `${EMPRESA.nombreComercial} · Suscripción mensual (1.er mes)`;
        li.lineItem.price_data.product_data.description += ` · Descuento suscripción ${pct} %`;
      }
      descuento = { tipo: "suscripcion", porcentaje: pct, importe: redondear2(lineItems.reduce((s, li) => s + (li.precioOriginal - li.precioUnitario) * li.cantidad, 0)) };
    } else if (!entregaMano && req.body.codigoDescuento && !/^REGALO-/i.test(String(req.body.codigoDescuento).trim())) {
      try {
        const valido = await validarCodigoBienvenida(req.body.codigoDescuento, cliente);
        let importe = 0;
        for (const li of lineItems) {
          const original = li.precioUnitario;
          const rebajado = Math.round(original * (1 - valido.porcentaje / 100) * 100) / 100;
          importe += (original - rebajado) * li.cantidad;
          li.precioOriginal = original;
          li.precioUnitario = rebajado;
          li.lineItem.price_data.unit_amount = Math.round(rebajado * 100);
          li.lineItem.price_data.product_data.description += ` · Descuento bienvenida ${valido.porcentaje} %`;
        }
        descuento = { tipo: "bienvenida", codigo: valido.codigo, porcentaje: valido.porcentaje, importe: Math.round(importe * 100) / 100 };
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }

    // El importe del café (con su 10% de IVA) decide si hay portes: nunca nos fiamos de lo que
    // calculó el navegador, se recalcula aquí con los precios reales del catálogo.
    const totalCafe = lineItems.reduce((suma, li) => suma + li.precioUnitario * li.cantidad, 0);
    // Envío por cajas y zona (envios.js). Se guarda en el pedido con la zona de Correos, las cajas
    // y el coste de Correos sin IVA (datos internos: el cliente solo ve el precio y el plazo).
    let envio = await calcularEnvioServidor({
      pais: cliente.pais,
      codigoPostal: cliente.codigoPostal,
      unidades: lineItems.map(li => ({ peso: li.item.peso, cantidad: li.cantidad })),
      importeCafe: totalCafe,
      gruposIva: [{ tipo: IVA_TIPO, valor: totalCafe }]
    });
    if (!envio.ok) return res.status(400).json({ campo: "cp", error: envio.error });
    if (!envio.ventaActiva) return res.status(400).json({ campo: "cp", error: envio.aviso });
    delete envio.ok;
    if (entregaMano) {
      envio = { ...envio, gratuito: true, base: 0, iva: 0, total: 0, desglose: [], entregaMano: true };
    }
    if (!envio.gratuito && !(envio.total > 0)) {
      return res.status(400).json({ campo: "cp", error: "No se pudo calcular el envío. Revisa el código postal." });
    }

    const stripeLineItems = lineItems.map(li => li.lineItem);

    if (!envio.gratuito) {
      stripeLineItems.push({
        price_data: {
          currency: "eur",
          product_data: {
            name: "Gastos de envío",
            description: `Envío a ${etiquetaZonaEnvio(envio)} · ${envio.plazo} (IVA incluido)`
          },
          unit_amount: Math.round(envio.total * 100)
        },
        quantity: 1
      });
    }

    // El número de pedido se genera ANTES de crear el pago para que viaje a Stripe: aparece en
    // el Dashboard, en el recibo, en la página de pago (texto para el concepto de la transferencia)
    // y en la página de éxito.
    const numeroPedido = await generarNumeroDocumento("PED");

    // Sin payment_method_types: Stripe enseña los métodos activados en el Dashboard
    // (Configuración → Métodos de pago): tarjeta, Bizum, PayPal, Apple/Google Pay, Klarna...
    // La transferencia bancaria NO se ofrece: Stripe solo da IBAN extranjeros (IE, FR, DE, NL) y al cliente
    // le genera desconfianza. Si alguna vez llega un pago diferido, el webhook ya lo gestiona (async_payment_*).
    const datosSesion = {
      client_reference_id: numeroPedido,
      payment_intent_data: {
        description: `Pedido ${numeroPedido} · ${EMPRESA.nombreComercial}`,
        metadata: { numeroPedido }
      },
      custom_text: {
        submit: {
          message: `Pedido ${numeroPedido}. Te enviaremos la factura por email en cuanto se confirme el pago.`
        }
      },
      line_items: stripeLineItems,
      mode: "payment",
      customer_email: cliente.email,
      success_url: `https://cafedmedina-web.onrender.com/success.html?pedido=${encodeURIComponent(numeroPedido)}`,
      cancel_url: "https://cafedmedina-web.onrender.com/cancel.html",
      metadata: {
        numeroPedido,
        preferenciaContacto: cliente.preferenciaContacto,
        nombre: cliente.nombre,
        apellidos: cliente.apellidos,
        dni: cliente.dni,
        telefono: cliente.telefono,
        direccion: cliente.direccion,
        codigoPostal: cliente.codigoPostal,
        localidad: cliente.localidad,
        provincia: cliente.provincia
      }
    };

    // Preventa: que quede claro en la página de pago que el café se envía cuando llegue
    const lineaPreventa = lineItems.find(li => esPreventa(li.lote));
    if (lineaPreventa) {
      datosSesion.custom_text.submit.message += ` ${textoPreventa(llegadaPreventa(lineaPreventa.lote))}: te lo enviaremos en cuanto llegue el café.`;
    }
    if (entregaMano) {
      datosSesion.custom_text.submit.message += " Entrega en mano o recogida en persona: sin gastos de envío.";
    }

    // Suscripción: solo tarjeta, y Stripe la guarda para cobrar los meses siguientes sin que el cliente vuelva a entrar
    if (esSuscripcion) {
      datosSesion.payment_method_types = ["card"];
      datosSesion.customer_creation = "always";
      datosSesion.payment_intent_data.setup_future_usage = "off_session";
      datosSesion.custom_text.submit.message = `Pedido ${numeroPedido}. Suscripción mensual: guardaremos tu tarjeta para los próximos envíos; te avisaremos ${(await leerConfigExtras()).diasAvisoSuscripcion} días antes de cada cobro y puedes cancelarla cuando quieras.`;
    }

    const datosPedido = () => ({
      numeroPedido,
      fecha: new Date().toISOString(),
      estadoPago: "pendiente_pago",
      estadoPreparacion: "pendiente",
      // Constancia de que el cliente aceptó las condiciones de venta antes de pagar (casilla del carrito)
      condicionesAceptadas: { fecha: new Date().toISOString(), version: CONDICIONES_VERSION },
      cliente,
      items: lineItems.map(li => ({
        nombre: li.item.nombre,
        proceso: li.lote.proceso,
        lote: li.lote.codigo,
        peso: li.item.peso,
        molienda: li.item.molienda,
        tueste: etiquetaTueste(li.lote),
        cantidad: li.cantidad,
        precioUnitario: li.precioUnitario,
        ...(descuento ? { precioOriginal: li.precioOriginal, descuentoPorcentaje: descuento.porcentaje } : {}),
        ...(esSuscripcion ? { suscripcion: true } : {}),
        ...(esPreventa(li.lote) ? { preventa: true, llegada: llegadaPreventa(li.lote) } : {})
      })),
      envio,
      ...(descuento ? { descuento } : {}),
      ...(esSuscripcion ? { suscripcionNueva: true, origen: "suscripcion" } : {})
    });

    // Tarjeta regalo: el saldo se descuenta del total (café + envío). Si lo cubre entero, el pedido queda
    // pagado sin pasar por Stripe; si no, se paga la diferencia con un cupón de un solo uso.
    const codigoRegalo = !esSuscripcion && req.body.codigoDescuento && /^REGALO-/i.test(String(req.body.codigoDescuento).trim())
      ? normalizarCodigo(req.body.codigoDescuento) : null;
    if (codigoRegalo) {
      const totalConEnvio = redondear2(totalCafe + (envio.gratuito ? 0 : envio.total));
      let resultado;
      try {
        resultado = await conBloqueo(`bloqueo:regalo:${codigoRegalo}`, async () => {
          const { tarjetas, t, libre } = await validarTarjetaRegalo(codigoRegalo);
          let usar = redondear2(Math.min(libre, totalConEnvio));
          const resto = redondear2(totalConEnvio - usar);
          // Stripe no cobra menos de 0,50 €: si quedaran unos céntimos, se usa algo menos de saldo
          if (resto > 0 && resto < COBRO_MINIMO_STRIPE) usar = redondear2(totalConEnvio - COBRO_MINIMO_STRIPE);
          const pago = { codigo: t.codigo, importe: usar, restoPagado: redondear2(totalConEnvio - usar) };

          if (pago.restoPagado <= 0) {
            const id = `reg_${crypto.randomUUID()}`;
            t.retenciones = (t.retenciones || []).concat({ pedidoId: id, importe: usar, hasta: new Date(Date.now() + 10 * 60 * 1000).toISOString() });
            await redisSet("tarjetas_regalo", tarjetas);
            const pedidos = await leerPedidos();
            pedidos.push({ id, ...datosPedido(), pagoTarjetaRegalo: pago });
            await redisSet("pedidos", pedidos);
            return { completo: true, id };
          }

          const cupon = await stripe.coupons.create({
            amount_off: Math.round(usar * 100),
            currency: "eur",
            duration: "once",
            max_redemptions: 1,
            name: `Tarjeta regalo ${t.codigo}`.slice(0, 40)
          });
          datosSesion.discounts = [{ coupon: cupon.id }];
          datosSesion.expires_at = Math.floor(Date.now() / 1000) + 60 * 60;
          datosSesion.custom_text.submit.message = `Pedido ${numeroPedido}. Se han descontado ${formatoEuros(usar)} de tu tarjeta regalo.`;
          const session = await stripe.checkout.sessions.create(datosSesion);
          t.retenciones = (t.retenciones || []).concat({ pedidoId: session.id, importe: usar, hasta: new Date(Date.now() + 65 * 60 * 1000).toISOString() });
          await redisSet("tarjetas_regalo", tarjetas);
          const pedidos = await leerPedidos();
          pedidos.push({ id: session.id, ...datosPedido(), pagoTarjetaRegalo: { ...pago, cupon: cupon.id } });
          await redisSet("pedidos", pedidos);
          return { completo: false, id: session.id };
        });
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }

      if (resultado.completo) {
        await confirmarPagoPedido({ id: resultado.id, payment_intent: null, metadata: {} });
        return res.json({ pagadoConRegalo: true, numeroPedido });
      }
      return res.json({ id: resultado.id });
    }

    const session = await stripe.checkout.sessions.create(datosSesion);

    // IMPORTANTE: aquí NO se reserva stock ni se crea movimiento todavía.
    // El pedido queda "pendiente_pago" hasta que Stripe confirme el cobro por webhook
    // (evento checkout.session.completed) — así nunca se bloquea stock por pagos
    // abandonados o fallidos.
    //
    // numeroPedido es solo una referencia legible (PED-2026-0001...) para mostrar al cliente
    // y en el panel admin: el id real de Stripe (cs_test_... / cs_live_...) nunca debe mostrarse.
    const pedidos = await leerPedidos();
    pedidos.push({ id: session.id, ...datosPedido() });
    await redisSet("pedidos", pedidos);

    res.json({ id: session.id });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message || "Error creando el pago" });
  }
});



// ---- NEWSLETTER, DESCUENTO DE BIENVENIDA Y OPINIONES EN GOOGLE ----
// Alta en dos pasos (doble confirmación): la persona deja su email, le llega un enlace y solo al pulsarlo queda
// suscrita y recibe su código de bienvenida. El código es de un solo uso y solo vale si es su PRIMERA compra
// (ni el email ni el DNI han comprado antes). Los suscriptores se guardan en Redis («newsletter»).
// Opiniones: unos días después de marcar un pedido como enviado se pide al cliente su opinión en Google
// (solo si en el panel hay un enlace de reseña de Google, y solo para pedidos enviados desde que se configuró).
const CONFIG_MARKETING_DEFECTO = {
  descuentoBienvenida: 10,      // % de descuento del código de bienvenida
  diasValidezCodigo: 90,        // días que vale el código desde que se confirma la suscripción
  enlaceResenaGoogle: "",       // enlace «Pedir reseñas» de Google Business Profile
  diasTrasEnvioResena: 7,       // días después del envío para pedir la opinión
  resenasDesde: null            // fecha desde la que se piden opiniones (se pone sola al guardar el enlace)
};
const MAX_SUSCRIPTORES = 20000;
const ESTADOS_PAGADO = ["pagado", "pagado_sin_stock"];

async function leerConfigMarketing() {
  return { ...CONFIG_MARKETING_DEFECTO, ...(await redisGet("config_marketing", {})) };
}

async function leerSuscriptores() { return redisGet("newsletter", []); }

function emailValido(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function generarCodigoBienvenida(existentes) {
  const letras = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // sin 0/O ni 1/I para que no se confundan
  for (let intento = 0; intento < 20; intento++) {
    const bytes = crypto.randomBytes(6);
    const codigo = "BIENVENIDA-" + Array.from(bytes, b => letras[b % letras.length]).join("");
    if (!existentes.has(codigo)) return codigo;
  }
  throw new Error("No se pudo generar un código único");
}

function normalizarCodigo(codigo) {
  return String(codigo || "").trim().toUpperCase().replace(/\s+/g, "").slice(0, 40);
}

// ¿Ha comprado ya antes este email o este DNI? (pedidos pagados o fichas de cliente)
async function yaHaComprado(email, dni) {
  const e = normalizarEmail(email);
  const d = claveCliente({ dni });
  const pedidos = await leerPedidos();
  if (pedidos.some(p => ESTADOS_PAGADO.includes(p.estadoPago) && p.cliente &&
      ((e && normalizarEmail(p.cliente.email) === e) || (d && claveCliente(p.cliente) === d)))) {
    return true;
  }
  const clientes = await leerClientes();
  if (d && clientes[d]) return true;
  return Object.values(clientes).some(f => e && normalizarEmail(f && f.email) === e);
}

// Comprueba un código de bienvenida para un cliente. Devuelve { porcentaje } o lanza un error con el motivo.
async function validarCodigoBienvenida(codigo, cliente) {
  const c = normalizarCodigo(codigo);
  if (!c) throw new Error("Escribe el código de descuento.");
  const suscriptores = await leerSuscriptores();
  const s = suscriptores.find(x => x.codigo === c);
  if (!s || !s.confirmado) throw new Error("Este código de descuento no existe.");
  if (s.codigoUsado) throw new Error("Este código de descuento ya se ha usado.");
  const config = await leerConfigMarketing();
  const caduca = new Date(s.fechaCodigo).getTime() + Number(config.diasValidezCodigo) * 24 * 60 * 60 * 1000;
  if (Date.now() > caduca) throw new Error("Este código de descuento ha caducado.");
  if (await yaHaComprado(cliente && cliente.email, cliente && cliente.dni)) {
    throw new Error("El código de bienvenida solo vale para la primera compra, y con este email o DNI ya se ha comprado antes.");
  }
  const porcentaje = Number(config.descuentoBienvenida);
  if (!(porcentaje > 0 && porcentaje < 100)) throw new Error("Ahora mismo no hay descuento de bienvenida activo.");
  return { codigo: c, porcentaje };
}

// Se llama al confirmarse el pago: el código queda gastado
async function marcarCodigoBienvenidaUsado(pedido) {
  if (!pedido.descuento || !pedido.descuento.codigo) return;
  const suscriptores = await leerSuscriptores();
  const s = suscriptores.find(x => x.codigo === pedido.descuento.codigo);
  if (!s || s.codigoUsado) return;
  s.codigoUsado = { fecha: new Date().toISOString(), pedido: pedido.numeroPedido || pedido.id };
  await redisSet("newsletter", suscriptores);
}

app.get("/api/config-marketing", async (req, res) => {
  try {
    const c = await leerConfigMarketing();
    res.json({ descuentoBienvenida: c.descuentoBienvenida, enlaceResenaGoogle: c.enlaceResenaGoogle });
  } catch (error) {
    res.json({ descuentoBienvenida: CONFIG_MARKETING_DEFECTO.descuentoBienvenida, enlaceResenaGoogle: "" });
  }
});

app.get("/api/config-marketing-admin", requiereAdmin, async (req, res) => {
  try {
    res.json(await leerConfigMarketing());
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer la configuración" });
  }
});

app.put("/api/config-marketing", requiereAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const actual = await leerConfigMarketing();
    const descuento = Number(b.descuentoBienvenida);
    const dias = Number(b.diasValidezCodigo);
    const diasResena = Number(b.diasTrasEnvioResena);
    const enlace = textoCorto(b.enlaceResenaGoogle, 300);

    if (!Number.isFinite(descuento) || descuento < 0 || descuento > 50) return res.status(400).json({ error: "El descuento tiene que estar entre 0 y 50 %." });
    if (!Number.isInteger(dias) || dias < 1 || dias > 730) return res.status(400).json({ error: "Los días de validez tienen que estar entre 1 y 730." });
    if (!Number.isInteger(diasResena) || diasResena < 1 || diasResena > 60) return res.status(400).json({ error: "Los días para pedir la opinión tienen que estar entre 1 y 60." });
    if (enlace && !/^https:\/\/[^\s<>"]+$/.test(enlace)) return res.status(400).json({ error: "El enlace de Google tiene que empezar por https://" });

    const config = {
      descuentoBienvenida: Math.round(descuento * 100) / 100,
      diasValidezCodigo: dias,
      diasTrasEnvioResena: diasResena,
      enlaceResenaGoogle: enlace,
      // Al poner el enlace por primera vez se empieza a contar desde hoy: no se escribe a clientes antiguos
      resenasDesde: enlace ? (actual.resenasDesde || new Date().toISOString()) : actual.resenasDesde
    };
    await redisSet("config_marketing", config);
    res.json({ success: true, config });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar la configuración" });
  }
});

// Alta: guarda el email (sin confirmar) y manda el enlace de confirmación
app.post("/api/newsletter", async (req, res) => {
  try {
    const b = req.body || {};
    if (b.web) return res.json({ success: true }); // campo trampa: bots

    const claveIp = `newsletter|${ipCliente(req)}`;
    if (vecesEnVentana(claveIp, 60 * 60 * 1000) >= 5) {
      return res.status(429).json({ error: "Has hecho varios intentos seguidos. Inténtalo más tarde." });
    }
    registrarVez(claveIp);

    const email = normalizarEmail(textoCorto(b.email, 120));
    if (!emailValido(email)) return res.status(400).json({ error: "El email no es válido." });
    if (b.acepta !== true) return res.status(400).json({ error: "Tienes que aceptar la política de privacidad para suscribirte." });

    const suscriptores = await leerSuscriptores();
    let s = suscriptores.find(x => x.email === email);

    // Ya suscrito y confirmado: misma respuesta (no se dice si un email está o no en la lista)
    if (s && s.confirmado && !s.baja) return res.json({ success: true });

    // Como mucho 3 correos de confirmación al día al mismo email
    if (vecesEnVentana(`newsletter-email|${email}`, 24 * 60 * 60 * 1000) >= 3) return res.json({ success: true });
    registrarVez(`newsletter-email|${email}`);

    const ahora = new Date().toISOString();
    if (!s) {
      if (suscriptores.length >= MAX_SUSCRIPTORES) return res.status(503).json({ error: "Ahora mismo no podemos apuntar a más personas. Escríbenos por WhatsApp." });
      s = { id: crypto.randomUUID(), email, fecha: ahora, confirmado: false, tokenBaja: crypto.randomBytes(24).toString("hex") };
      suscriptores.push(s);
    }
    s.baja = null;
    s.tokenConfirmar = crypto.randomBytes(24).toString("hex");
    s.consentimiento = { fecha: ahora, texto: "Acepta recibir la newsletter de AURINEGRA y la política de privacidad" };
    await redisSet("newsletter", suscriptores);

    const config = await leerConfigMarketing();
    const enlace = `${URL_WEB}/api/newsletter/confirmar?t=${s.tokenConfirmar}`;
    await enviarCorreo({
      from: REMITENTE_EMAIL,
      to: email,
      subject: "Confirma tu suscripción a AURINEGRA",
      html: `
        <p>¡Hola!</p>
        <p>Gracias por querer unirte a la newsletter de AURINEGRA. Para terminar, confirma tu email pulsando el botón:</p>
        ${botonCorreo(enlace, "Confirmar suscripción")}
        ${config.descuentoBienvenida > 0 ? `<p>Al confirmar te enviaremos tu código de bienvenida con un <strong>${config.descuentoBienvenida} % de descuento</strong> en tu primera compra.</p>` : ""}
        <p style="font-size:13px;color:#7A6E60;">Si no has sido tú, ignora este mensaje: no te apuntaremos.</p>
      `
    });

    res.json({ success: true });
  } catch (error) {
    console.error("Error en alta de newsletter:", error);
    res.status(500).json({ error: "No se pudo completar la suscripción. Inténtalo de nuevo." });
  }
});

// Confirmación (enlace del correo): queda suscrito y recibe su código de bienvenida
app.get("/api/newsletter/confirmar", async (req, res) => {
  try {
    const token = String(req.query.t || "");
    if (!/^[a-f0-9]{48}$/.test(token)) return res.redirect("/newsletter.html?estado=error");

    const suscriptores = await leerSuscriptores();
    const s = suscriptores.find(x => x.tokenConfirmar && compararSeguro(x.tokenConfirmar, token));
    if (!s) return res.redirect("/newsletter.html?estado=error");

    const primeraVez = !s.confirmado;
    s.confirmado = true;
    s.fechaConfirmacion = s.fechaConfirmacion || new Date().toISOString();
    s.baja = null;
    s.tokenConfirmar = null;

    const config = await leerConfigMarketing();
    // Código de bienvenida: uno por persona, solo si nunca ha comprado
    if (primeraVez && !s.codigo && config.descuentoBienvenida > 0 && !(await yaHaComprado(s.email, ""))) {
      s.codigo = generarCodigoBienvenida(new Set(suscriptores.map(x => x.codigo).filter(Boolean)));
      s.fechaCodigo = new Date().toISOString();
    }
    await redisSet("newsletter", suscriptores);

    if (primeraVez) {
      const baja = `${URL_WEB}/api/newsletter/baja?t=${s.tokenBaja}`;
      try {
        await enviarCorreo({
          from: REMITENTE_EMAIL,
          to: s.email,
          subject: s.codigo ? `Tu ${config.descuentoBienvenida} % de bienvenida en AURINEGRA` : "Bienvenido a AURINEGRA",
          html: `
            <p>¡Ya formas parte de AURINEGRA!</p>
            <p>Te escribiremos de vez en cuando con los nuevos lotes, historias de la finca y recetas. Sin saturarte.</p>
            ${s.codigo ? `
              <p>Como bienvenida, aquí tienes tu código con un <strong>${config.descuentoBienvenida} % de descuento</strong> en tu primera compra:</p>
              <p style="text-align:center;margin:22px 0;"><span style="display:inline-block;padding:12px 22px;border:2px dashed #C9A24B;border-radius:10px;font-size:20px;font-weight:bold;letter-spacing:2px;color:#2B1A12;">${s.codigo}</span></p>
              <p>Escríbelo en el carrito, en «¿Tienes un código de descuento?». Vale durante ${config.diasValidezCodigo} días, para una sola compra, y solo si es tu primer pedido en AURINEGRA.</p>
              ${botonCorreo(`${URL_WEB}/tienda.html`, "Ir a la tienda")}` : ""}
            <p style="font-size:12px;color:#7A6E60;margin-top:24px;">Si no quieres recibir más correos, puedes <a href="${baja}" style="color:#7A6E60;">darte de baja aquí</a>.</p>
          `
        });
      } catch (error) {
        console.error("No se pudo enviar el correo de bienvenida:", error.message);
      }
    }

    res.redirect("/newsletter.html?estado=ok");
  } catch (error) {
    console.error("Error al confirmar newsletter:", error);
    res.redirect("/newsletter.html?estado=error");
  }
});

// Baja (enlace del pie de los correos): deja de recibir la newsletter
app.get("/api/newsletter/baja", async (req, res) => {
  try {
    const token = String(req.query.t || "");
    if (!/^[a-f0-9]{48}$/.test(token)) return res.redirect("/newsletter.html?estado=error");
    const suscriptores = await leerSuscriptores();
    const s = suscriptores.find(x => x.tokenBaja && compararSeguro(x.tokenBaja, token));
    if (s && !s.baja) {
      s.baja = new Date().toISOString();
      await redisSet("newsletter", suscriptores);
    }
    res.redirect("/newsletter.html?estado=baja");
  } catch (error) {
    console.error("Error en baja de newsletter:", error);
    res.redirect("/newsletter.html?estado=error");
  }
});

// Carrito: comprobar un código antes de pagar (el descuento se vuelve a comprobar al crear el pago)
app.post("/api/descuento/comprobar", async (req, res) => {
  try {
    const claveIp = `descuento|${ipCliente(req)}`;
    if (vecesEnVentana(claveIp, 60 * 60 * 1000) >= 20) {
      return res.status(429).json({ error: "Demasiados intentos. Inténtalo más tarde." });
    }
    registrarVez(claveIp);
    const b = req.body || {};
    if (/^REGALO-/i.test(String(b.codigo || "").trim())) {
      const { t, libre } = await validarTarjetaRegalo(b.codigo);
      return res.json({ valido: true, tipo: "regalo", codigo: t.codigo, saldo: libre, caduca: t.caduca });
    }
    if (await esCodigoEntregaMano(b.codigo)) {
      return res.json({ valido: true, tipo: "entregaMano", codigo: normalizarCodigoEntregaMano(b.codigo) });
    }
    const resultado = await validarCodigoBienvenida(b.codigo, { email: textoCorto(b.email, 120), dni: textoCorto(b.dni, 20) });
    res.json({ valido: true, codigo: resultado.codigo, porcentaje: resultado.porcentaje });
  } catch (error) {
    res.status(400).json({ valido: false, error: error.message });
  }
});

app.get("/api/newsletter", requiereAdmin, async (req, res) => {
  try {
    const lista = await leerSuscriptores();
    // Los tokens no salen del servidor
    res.json(lista.slice().reverse().map(({ tokenConfirmar, tokenBaja, ...resto }) => resto));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer la lista de suscriptores" });
  }
});

// Borrar a una persona de la lista (derecho de supresión)
app.delete("/api/newsletter/:id", requiereAdmin, async (req, res) => {
  try {
    const lista = await leerSuscriptores();
    const restantes = lista.filter(s => s.id !== req.params.id);
    if (restantes.length === lista.length) return res.status(404).json({ error: "No encontrado" });
    await redisSet("newsletter", restantes);
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo borrar" });
  }
});

// Pide la opinión en Google a los clientes con el pedido enviado hace los días configurados (una vez por pedido)
async function pedirOpinionesPendientes() {
  if (!redisConfigurado()) return;
  const config = await leerConfigMarketing();
  if (!config.enlaceResenaGoogle || !config.resenasDesde) return;

  const limite = Date.now() - Number(config.diasTrasEnvioResena) * 24 * 60 * 60 * 1000;
  const desde = new Date(config.resenasDesde).getTime();
  const pendientes = (await leerPedidos()).filter(p =>
    p.estadoPreparacion === "enviado" && p.fechaEnvio && !p.opinionPedida &&
    p.cliente && emailValido(normalizarEmail(p.cliente.email)) &&
    new Date(p.fechaEnvio).getTime() <= limite && new Date(p.fechaEnvio).getTime() >= desde
  ).slice(0, 20);

  for (const pedido of pendientes) {
    try {
      await enviarCorreo({
        from: REMITENTE_EMAIL,
        to: pedido.cliente.email,
        subject: "¿Qué te ha parecido tu café AURINEGRA?",
        html: `
          <p>Hola ${escaparHtml(pedido.cliente.nombre || "")}:</p>
          <p>Hace unos días te llegó tu pedido <strong>${escaparHtml(pedido.numeroPedido || "")}</strong> y nos encantaría saber qué te ha parecido el café.</p>
          <p>Tu opinión en Google nos ayuda muchísimo a que otras personas descubran el café de nuestra familia. Solo te llevará un minuto:</p>
          ${botonCorreo(config.enlaceResenaGoogle, "Dejar mi opinión en Google")}
          <p>Y si algo no ha estado a la altura, respóndenos a este correo: queremos saberlo y arreglarlo.</p>
        `
      });
    } catch (error) {
      console.error(`No se pudo pedir la opinión del pedido ${pedido.numeroPedido || pedido.id}:`, error.message);
      continue;
    }
    // Se vuelve a leer justo antes de guardar para no pisar cambios hechos mientras se enviaban los correos
    const pedidos = await leerPedidos();
    const p = pedidos.find(x => x.id === pedido.id);
    if (p) {
      p.opinionPedida = new Date().toISOString();
      await redisSet("pedidos", pedidos);
    }
  }
}

setTimeout(() => pedirOpinionesPendientes().catch(error => console.error("Opiniones:", error.message)), 2 * 60 * 1000);
setInterval(() => pedirOpinionesPendientes().catch(error => console.error("Opiniones:", error.message)), 6 * 60 * 60 * 1000);

// ---- SUSCRIPCIÓN MENSUAL Y TARJETAS REGALO ----
// Las dos están APAGADAS hasta que se activan en el panel (pestaña «Suscripción y regalos»).
//
// Suscripción: 2 bolsas de 250 g al mes con descuento (5 %). El primer mes se paga en el carrito con tarjeta y Stripe
// guarda la tarjeta. Como cada lote tiene su precio, cada mes el importe se calcula con el lote que esté a la venta:
// 5 días antes se avisa por email (lote e importe, con opción de saltar ese mes o cancelar) y el día del cobro se cobra
// lo avisado. Cada cobro crea un pedido normal (factura, stock, emails). Los gastos de envío se cobran como en la tienda.
//
// Tarjeta regalo: se compra por bolsas de 250 g al precio del lote de la tienda + envío a Península, y funciona como
// SALDO en euros (el lote puede cambiar antes de canjearla). Caduca a los meses configurados (3). Se canjea en el carrito
// con su código; si el saldo no llega, el resto se paga con tarjeta. La factura se hace al canjear (la venta de la
// tarjeta solo genera un justificante): CONFIRMAR CON LA GESTORÍA antes de activar.
const CONFIG_EXTRAS_DEFECTO = {
  suscripcionesActivas: false,
  descuentoSuscripcion: 5,      // %
  diasAvisoSuscripcion: 5,      // días antes del cobro en que se avisa
  regalosActivos: false,
  caducidadRegaloMeses: 3,
  maxBolsasRegalo: 6
};
const BOLSAS_SUSCRIPCION = 2;
const PESO_SUSCRIPCION = "250";
const COBRO_MINIMO_STRIPE = 0.5;

async function leerConfigExtras() {
  return { ...CONFIG_EXTRAS_DEFECTO, ...(await redisGet("config_extras", {})) };
}
async function leerSuscripciones() { return redisGet("suscripciones", []); }
async function leerTarjetasRegalo() { return redisGet("tarjetas_regalo", []); }

function redondear2(n) { return Math.round(Number(n) * 100) / 100; }
function formatoEuros(n) { return Number(n).toLocaleString("es-ES", { style: "currency", currency: "EUR" }); }
function fechaLarga(iso) {
  return new Date(iso).toLocaleDateString("es-ES", { day: "numeric", month: "long", year: "numeric", timeZone: "Europe/Madrid" });
}

// Mismo día del mes siguiente (el 31 pasa al último día del mes si no existe)
function sumarMeses(iso, meses) {
  const f = new Date(iso);
  const dia = f.getUTCDate();
  f.setUTCDate(1);
  f.setUTCMonth(f.getUTCMonth() + meses);
  const ultimo = new Date(Date.UTC(f.getUTCFullYear(), f.getUTCMonth() + 1, 0)).getUTCDate();
  f.setUTCDate(Math.min(dia, ultimo));
  return f.toISOString();
}

// Lote que se vende ahora en bolsas de 250 g (activo, publicado y con stock libre). Si se indica uno preferido y
// sigue disponible, se usa ese.
async function loteDisponible250(unidades, preferido) {
  const catalogo = await leerCatalogo();
  const stockReal = await leerStockReal();
  const reservado = await leerReservado();
  const publicacion = await leerPublicacion();
  const candidatos = Object.values(catalogo).filter(lote => {
    if (!lote || lote.estado !== "activo" || esPreventa(lote) || !Number.isFinite(Number(lote.precios && lote.precios[PESO_SUSCRIPCION]))) return false;
    if (!pesoPublicado(publicacion, lote.proceso, PESO_SUSCRIPCION)) return false;
    const libre = Number(vacioParaCodigo(stockReal, lote.codigo)[PESO_SUSCRIPCION] || 0) - Number(vacioParaCodigo(reservado, lote.codigo)[PESO_SUSCRIPCION] || 0);
    return libre >= unidades;
  });
  return candidatos.find(l => l.codigo === preferido) || candidatos[0] || null;
}

function precioBolsaSuscripcion(lote, config) {
  return redondear2(Number(lote.precios[PESO_SUSCRIPCION]) * (1 - Number(config.descuentoSuscripcion) / 100));
}

function enlaceSuscripcion(s) { return `${URL_WEB}/suscripcion.html?t=${s.token}`; }

function suscripcionParaCliente(s) {
  return {
    estado: s.estado,
    desde: s.fecha,
    proximoCobro: s.proximoCobro,
    saltarProximo: s.saltar === s.proximoCobro,
    molienda: s.molienda,
    aviso: s.aviso ? { lote: s.aviso.lote, proceso: s.aviso.proceso, total: s.aviso.total, sinCafe: Boolean(s.aviso.sinCafe) } : null,
    nombre: s.cliente && s.cliente.nombre
  };
}

// Se llama al confirmarse el pago del primer mes (pedido.suscripcionNueva): da de alta la suscripción con la tarjeta guardada
async function crearSuscripcionDesdePedido(pedido, session) {
  if (!pedido.suscripcionNueva || pedido.suscripcionId) return;
  let paymentMethod = null;
  let customer = session.customer || null;
  try {
    if (session.payment_intent) {
      const pi = await stripe.paymentIntents.retrieve(session.payment_intent);
      paymentMethod = typeof pi.payment_method === "string" ? pi.payment_method : (pi.payment_method && pi.payment_method.id);
      customer = customer || (typeof pi.customer === "string" ? pi.customer : (pi.customer && pi.customer.id));
    }
  } catch (error) {
    console.error("Suscripción: no se pudo leer la tarjeta guardada:", error.message);
  }

  const ahora = new Date().toISOString();
  const s = {
    id: crypto.randomUUID(),
    token: crypto.randomBytes(24).toString("hex"),
    estado: paymentMethod && customer ? "activa" : "revisar",
    fecha: ahora,
    cliente: pedido.cliente,
    molienda: pedido.items[0] && pedido.items[0].molienda,
    ultimoLote: pedido.items[0] && pedido.items[0].lote,
    stripeCustomer: customer,
    stripePaymentMethod: paymentMethod,
    proximoCobro: sumarMeses(ahora, 1),
    aviso: null,
    saltar: null,
    historial: [{ fecha: ahora, pedido: pedido.numeroPedido, importe: redondear2(totalPedido(pedido) + (pedido.envio && !pedido.envio.gratuito ? pedido.envio.total : 0)) }]
  };
  const lista = await leerSuscripciones();
  lista.push(s);
  await redisSet("suscripciones", lista);
  pedido.suscripcionId = s.id;

  try {
    await enviarCorreo({
      from: REMITENTE_EMAIL,
      to: pedido.cliente.email,
      subject: "Tu suscripción AURINEGRA está activa",
      html: `
        <p>Hola ${escaparHtml(pedido.cliente.nombre || "")}:</p>
        <p>¡Gracias por suscribirte! Cada mes te enviaremos <strong>2 bolsas de 250 g</strong> del lote que tengamos a la venta,
           con un <strong>${(await leerConfigExtras()).descuentoSuscripcion} % de descuento</strong>.</p>
        <p>Tu próximo envío se cobrará el <strong>${fechaLarga(s.proximoCobro)}</strong>. Unos días antes te escribiremos con el lote
           y el importe exacto, por si quieres saltarte ese mes.</p>
        <p>Puedes saltarte un mes o cancelar cuando quieras, sin permanencia, desde aquí:</p>
        ${botonCorreo(enlaceSuscripcion(s), "Gestionar mi suscripción")}
      `
    });
  } catch (error) {
    console.error("Suscripción: no se pudo enviar el correo de alta:", error.message);
  }
  if (s.estado === "revisar") {
    await avisarEmpresaTexto("⚠️ Suscripción sin tarjeta guardada", `La suscripción del pedido ${pedido.numeroPedido} se ha creado pero Stripe no devolvió la tarjeta guardada. Revísala en el panel.`);
  }
}

async function avisarEmpresaTexto(asunto, texto) {
  try {
    await enviarCorreo({ from: REMITENTE_EMAIL, to: process.env.AVISO_PEDIDOS_EMAIL || EMPRESA.email, subject: asunto, html: `<p>${escaparHtml(texto)}</p>` });
  } catch (error) {
    console.error("No se pudo avisar a la empresa:", error.message);
  }
}

// Revisión periódica: avisos 5 días antes y cobros del día. En exclusiva (bloqueo) para no cobrar dos veces.
async function procesarSuscripciones() {
  if (!redisConfigurado()) return;
  const config = await leerConfigExtras();
  if (!config.suscripcionesActivas) return;

  await conBloqueo("bloqueo:suscripciones", async () => {
    const lista = await leerSuscripciones();
    const ahora = Date.now();
    let cambios = false;

    for (const s of lista) {
      if (s.estado !== "activa") continue;
      const cobro = new Date(s.proximoCobro).getTime();

      // 1) Aviso previo con el lote y el importe (se guarda: es lo que se cobrará)
      if (!s.aviso && ahora >= cobro - Number(config.diasAvisoSuscripcion) * 864e5) {
        const lote = await loteDisponible250(BOLSAS_SUSCRIPCION, s.ultimoLote);
        if (!lote) {
          s.aviso = { fecha: new Date().toISOString(), sinCafe: true };
        } else {
          const precioBolsa = precioBolsaSuscripcion(lote, config);
          const totalCafe = redondear2(precioBolsa * BOLSAS_SUSCRIPCION);
          // Envío de la suscripción: 2 bolsas de 250 g (caja pequeña) a la zona del suscriptor
          const calculado = await calcularEnvioServidor({
            pais: paisCliente(s.cliente), codigoPostal: s.cliente.codigoPostal,
            unidades: [{ peso: PESO_SUSCRIPCION, cantidad: BOLSAS_SUSCRIPCION }],
            importeCafe: totalCafe, gruposIva: [{ tipo: IVA_TIPO, valor: totalCafe }]
          });
          let envio;
          if (calculado.ok) {
            delete calculado.ok;
            envio = calculado;
          } else {
            // No debería pasar (el código postal se validó al suscribirse): se cobra la caja pequeña de Zona 3
            const reserva = await calcularEnvioServidor({
              zonaFija: { zona: envios.CONFIG.zonaTarjetaRegalo, territorio: "peninsula" },
              unidades: [{ peso: PESO_SUSCRIPCION, cantidad: BOLSAS_SUSCRIPCION }],
              importeCafe: totalCafe, gruposIva: [{ tipo: IVA_TIPO, valor: totalCafe }]
            });
            delete reserva.ok;
            envio = reserva;
            await avisarEmpresaTexto("Suscripción: envío sin calcular",
              `No se pudo calcular el envío de la suscripción de ${s.cliente.email} (${calculado.error}). Se ha usado la tarifa de Zona 3.`);
          }
          s.aviso = {
            fecha: new Date().toISOString(), lote: lote.codigo, proceso: lote.proceso, tueste: etiquetaTueste(lote),
            precioOriginal: Number(lote.precios[PESO_SUSCRIPCION]), precioBolsa, envio, total: redondear2(totalCafe + (envio.gratuito ? 0 : envio.total))
          };
        }
        cambios = true;
        await redisSet("suscripciones", lista);
        try {
          await enviarCorreo({
            from: REMITENTE_EMAIL,
            to: s.cliente.email,
            subject: s.aviso.sinCafe ? "Este mes no hay envío de tu suscripción" : `Tu próximo envío AURINEGRA: ${formatoEuros(s.aviso.total)} el ${fechaLarga(s.proximoCobro)}`,
            html: s.aviso.sinCafe ? `
              <p>Hola ${escaparHtml(s.cliente.nombre || "")}:</p>
              <p>Este mes no tenemos café disponible para tu suscripción, así que <strong>no te cobraremos nada</strong>. Tu suscripción sigue activa y el mes que viene lo volvemos a intentar.</p>
              ${botonCorreo(enlaceSuscripcion(s), "Gestionar mi suscripción")}` : `
              <p>Hola ${escaparHtml(s.cliente.nombre || "")}:</p>
              <p>El <strong>${fechaLarga(s.proximoCobro)}</strong> te cobraremos tu envío mensual de AURINEGRA:</p>
              <ul>
                <li>2 bolsas de 250 g · Lote ${escaparHtml(s.aviso.lote)} · ${escaparHtml(s.aviso.proceso || "")} · ${escaparHtml(s.molienda || "")}</li>
                <li>${formatoEuros(s.aviso.precioBolsa)} la bolsa (precio de tienda ${formatoEuros(s.aviso.precioOriginal)} − ${config.descuentoSuscripcion} %)</li>
                <li>Envío: ${s.aviso.envio.gratuito ? "gratis" : formatoEuros(s.aviso.envio.total)}</li>
                <li><strong>Total: ${formatoEuros(s.aviso.total)}</strong> (IVA incluido)</li>
              </ul>
              <p>Si este mes no lo necesitas, puedes saltártelo; y si quieres, cancelar la suscripción. Sin permanencia:</p>
              ${botonCorreo(enlaceSuscripcion(s), "Saltar este mes o cancelar")}`
          });
        } catch (error) {
          console.error("Suscripción: no se pudo enviar el aviso:", error.message);
        }
      }

      // 2) Cobro del día (si no se ha saltado y había café)
      if (ahora >= cobro && s.aviso) {
        const saltado = s.saltar === s.proximoCobro || s.aviso.sinCafe;
        if (!saltado) {
          await cobrarSuscripcion(s, config);
        } else {
          s.historial = (s.historial || []).concat({ fecha: new Date().toISOString(), saltado: true, motivo: s.aviso.sinCafe ? "sin café disponible" : "saltado por el cliente" });
        }
        if (s.estado === "activa") {
          s.proximoCobro = sumarMeses(s.proximoCobro, 1);
          s.aviso = null;
          s.saltar = null;
        }
        cambios = true;
        await redisSet("suscripciones", lista);
      }
    }
    if (cambios) await redisSet("suscripciones", lista);
  }, { esperaMs: 2000, duracionMs: 10 * 60 * 1000 });
}

// Crea el pedido del mes y lo cobra con la tarjeta guardada. Si el cobro falla, la suscripción queda en pausa.
async function cobrarSuscripcion(s, config) {
  const a = s.aviso;
  const catalogo = await leerCatalogo();
  const lote = catalogo[a.lote];
  // Si el lote avisado ya no tiene stock libre, se busca otro y se cobra el MENOR de los dos importes
  const disponible = await loteDisponible250(BOLSAS_SUSCRIPCION, a.lote);
  if (!lote || !disponible) {
    s.historial = (s.historial || []).concat({ fecha: new Date().toISOString(), saltado: true, motivo: "sin stock el día del cobro" });
    await avisarEmpresaTexto("Suscripción sin stock", `No había stock para la suscripción de ${s.cliente.email} (lote ${a.lote}). No se ha cobrado este mes.`);
    return;
  }
  let loteFinal = lote, precioBolsa = a.precioBolsa, envio = a.envio;
  if (disponible.codigo !== a.lote) {
    loteFinal = disponible;
    precioBolsa = Math.min(a.precioBolsa, precioBolsaSuscripcion(disponible, config));
  }
  const totalCafe = redondear2(precioBolsa * BOLSAS_SUSCRIPCION);
  const total = redondear2(totalCafe + (envio.gratuito ? 0 : envio.total));

  const numeroPedido = await generarNumeroDocumento("PED");
  const pedido = {
    id: `sus_${crypto.randomUUID()}`,
    numeroPedido,
    fecha: new Date().toISOString(),
    estadoPago: "pendiente_pago",
    estadoPreparacion: "pendiente",
    origen: "suscripcion",
    suscripcionId: s.id,
    cliente: s.cliente,
    items: [{
      nombre: EMPRESA.nombreComercial, proceso: loteFinal.proceso, lote: loteFinal.codigo, peso: PESO_SUSCRIPCION,
      molienda: s.molienda, tueste: etiquetaTueste(loteFinal), cantidad: BOLSAS_SUSCRIPCION,
      precioUnitario: precioBolsa, precioOriginal: Number(loteFinal.precios[PESO_SUSCRIPCION]), descuentoPorcentaje: config.descuentoSuscripcion, suscripcion: true
    }],
    envio
  };
  const pedidos = await leerPedidos();
  pedidos.push(pedido);
  await redisSet("pedidos", pedidos);

  try {
    const pi = await stripe.paymentIntents.create({
      amount: Math.round(total * 100),
      currency: "eur",
      customer: s.stripeCustomer,
      payment_method: s.stripePaymentMethod,
      off_session: true,
      confirm: true,
      description: `Pedido ${numeroPedido} · Suscripción ${EMPRESA.nombreComercial}`,
      metadata: { numeroPedido, suscripcion: s.id }
    }, { idempotencyKey: `suscripcion-${s.id}-${s.proximoCobro}` });

    if (pi.status !== "succeeded") throw new Error(`Estado del cobro: ${pi.status}`);
    await confirmarPagoPedido({ id: pedido.id, payment_intent: pi.id });
    s.ultimoLote = loteFinal.codigo;
    s.historial = (s.historial || []).concat({ fecha: new Date().toISOString(), pedido: numeroPedido, importe: total });
  } catch (error) {
    console.error(`Suscripción ${s.id}: el cobro ha fallado:`, error.message);
    const lista = await leerPedidos();
    const p = lista.find(x => x.id === pedido.id);
    if (p) { p.estadoPago = "cancelado"; p.avisoPago = `Cobro de suscripción rechazado: ${error.message}`; await redisSet("pedidos", lista); }
    s.estado = "pago_fallido";
    s.historial = (s.historial || []).concat({ fecha: new Date().toISOString(), fallo: error.message });
    try {
      await enviarCorreo({
        from: REMITENTE_EMAIL,
        to: s.cliente.email,
        subject: "No hemos podido cobrar tu suscripción AURINEGRA",
        html: `
          <p>Hola ${escaparHtml(s.cliente.nombre || "")}:</p>
          <p>Hoy tocaba el cobro de tu envío mensual, pero el banco lo ha rechazado (puede que la tarjeta haya caducado o necesite una confirmación).
             <strong>No se ha cobrado nada</strong> y tu suscripción queda en pausa.</p>
          <p>Para seguir, vuelve a suscribirte desde la tienda con tu tarjeta, o respóndenos a este correo y te ayudamos.</p>
          ${botonCorreo(`${URL_WEB}/tienda.html`, "Ir a la tienda")}
        `
      });
    } catch (e) {
      console.error("Suscripción: no se pudo avisar del fallo:", e.message);
    }
    await avisarEmpresaTexto("⚠️ Cobro de suscripción rechazado", `No se pudo cobrar la suscripción de ${s.cliente.email} (${formatoEuros(total)}): ${error.message}. Queda en pausa.`);
  }
}

setTimeout(() => procesarSuscripciones().catch(error => console.error("Suscripciones:", error.message)), 3 * 60 * 1000);
setInterval(() => procesarSuscripciones().catch(error => console.error("Suscripciones:", error.message)), 60 * 60 * 1000);

// Página del cliente (enlace de los correos): ver, saltar el próximo envío o cancelar
async function suscripcionDelToken(token) {
  if (!/^[a-f0-9]{48}$/.test(String(token || ""))) return { lista: null, s: null };
  const lista = await leerSuscripciones();
  return { lista, s: lista.find(x => compararSeguro(x.token, token)) || null };
}

app.get("/api/suscripcion", async (req, res) => {
  try {
    const { s } = await suscripcionDelToken(req.query.t);
    if (!s) return res.status(404).json({ error: "Este enlace no es válido." });
    res.json(suscripcionParaCliente(s));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo cargar la suscripción" });
  }
});

app.post("/api/suscripcion/:accion", async (req, res) => {
  try {
    const accion = req.params.accion;
    if (!["saltar", "reanudar", "cancelar"].includes(accion)) return res.status(404).json({ error: "No encontrado" });
    const { lista, s } = await suscripcionDelToken(req.body && req.body.t);
    if (!s) return res.status(404).json({ error: "Este enlace no es válido." });
    if (s.estado !== "activa") return res.status(400).json({ error: "Esta suscripción no está activa." });

    if (accion === "saltar") s.saltar = s.proximoCobro;
    if (accion === "reanudar") s.saltar = null;
    if (accion === "cancelar") {
      s.estado = "cancelada";
      s.fechaCancelacion = new Date().toISOString();
    }
    await redisSet("suscripciones", lista);

    if (accion === "cancelar") {
      try {
        await enviarCorreo({
          from: REMITENTE_EMAIL,
          to: s.cliente.email,
          subject: "Has cancelado tu suscripción AURINEGRA",
          html: `<p>Hola ${escaparHtml(s.cliente.nombre || "")}:</p><p>Tu suscripción queda cancelada: no te cobraremos nada más. Gracias por haber confiado en nuestro café; aquí nos tienes cuando quieras volver.</p>`
        });
      } catch (error) {
        console.error("Suscripción: no se pudo confirmar la cancelación:", error.message);
      }
      await avisarEmpresaTexto("Suscripción cancelada", `${s.cliente.email} ha cancelado su suscripción.`);
    }
    res.json(suscripcionParaCliente(s));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo completar la acción. Inténtalo de nuevo." });
  }
});

// ---- Tarjetas regalo ----
function generarCodigoRegalo(existentes) {
  const letras = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  for (let intento = 0; intento < 20; intento++) {
    const b = crypto.randomBytes(8);
    const t = Array.from(b, x => letras[x % letras.length]).join("");
    const codigo = `REGALO-${t.slice(0, 4)}-${t.slice(4)}`;
    if (!existentes.has(codigo)) return codigo;
  }
  throw new Error("No se pudo generar un código único");
}

// Saldo que se puede usar ahora (descontando lo retenido por pagos en curso que no han caducado)
function saldoLibre(tarjeta) {
  const ahora = Date.now();
  const retenido = (tarjeta.retenciones || []).filter(r => new Date(r.hasta).getTime() > ahora).reduce((s, r) => s + r.importe, 0);
  return redondear2(Math.max(0, tarjeta.saldo - retenido));
}

async function validarTarjetaRegalo(codigo) {
  const c = normalizarCodigo(codigo);
  const config = await leerConfigExtras();
  if (!config.regalosActivos) throw new Error("Este código de descuento no existe.");
  const tarjetas = await leerTarjetasRegalo();
  const t = tarjetas.find(x => x.codigo === c && x.estado === "activa");
  if (!t) throw new Error("Esta tarjeta regalo no existe.");
  if (Date.now() > new Date(t.caduca).getTime()) throw new Error(`Esta tarjeta regalo caducó el ${fechaLarga(t.caduca)}.`);
  const libre = saldoLibre(t);
  if (libre <= 0) throw new Error("Esta tarjeta regalo ya no tiene saldo.");
  return { tarjetas, t, libre };
}

// Precio de una tarjeta regalo de N bolsas: N × precio de la bolsa de 250 g del lote + envío de esas bolsas
// a la zona fija de config-envios.js (zonaTarjetaRegalo, Zona 3): aún no se sabe a dónde irá.
async function precioTarjetaRegalo(codigoLote, bolsas) {
  const catalogo = await leerCatalogo();
  const lote = catalogo[codigoLote];
  const publicacion = await leerPublicacion();
  if (!lote || lote.estado !== "activo" || esPreventa(lote) || !pesoPublicado(publicacion, lote.proceso, PESO_SUSCRIPCION) || !Number.isFinite(Number(lote.precios[PESO_SUSCRIPCION]))) {
    throw new Error("Ese café ya no está a la venta. Recarga la tienda.");
  }
  const cafe = redondear2(Number(lote.precios[PESO_SUSCRIPCION]) * bolsas);
  const envio = await calcularEnvioServidor({
    zonaFija: { zona: envios.CONFIG.zonaTarjetaRegalo, territorio: "peninsula" },
    unidades: [{ peso: PESO_SUSCRIPCION, cantidad: bolsas }],
    importeCafe: cafe, gruposIva: [{ tipo: IVA_TIPO, valor: cafe }]
  });
  if (!envio.ok) throw new Error(envio.error);
  return { lote, cafe, envio: envio.gratuito ? 0 : envio.total, total: redondear2(cafe + (envio.gratuito ? 0 : envio.total)) };
}

// Compra de una tarjeta regalo (sale del carrito como único artículo). No reserva stock ni factura:
// la factura se emite cuando se canjea, con el café que se elija entonces.
async function crearPagoTarjetaRegalo(res, item, cliente, extras) {
  const bolsas = Number(item.bolsas);
  if (!Number.isInteger(bolsas) || bolsas < 1 || bolsas > extras.maxBolsasRegalo) {
    return res.status(400).json({ error: `La tarjeta regalo puede ser de 1 a ${extras.maxBolsasRegalo} bolsas.` });
  }
  const para = item.para || {};
  const nombrePara = String(para.nombre || "").replace(/[<>]/g, "").trim().slice(0, 80);
  const emailPara = String(para.email || "").trim().toLowerCase().slice(0, 120);
  if (!nombrePara) return res.status(400).json({ error: "Escribe el nombre de la persona a la que regalas." });
  if (!emailValido(emailPara)) return res.status(400).json({ error: "El email de la persona a la que regalas no es válido." });
  const mensaje = String(item.mensaje || "").replace(/[<>]/g, "").trim().slice(0, 500);
  let fechaEnvio = null;
  if (item.fechaEnvio) {
    const f = new Date(`${String(item.fechaEnvio).slice(0, 10)}T09:00:00+01:00`);
    const hoy = new Date(); hoy.setHours(0, 0, 0, 0);
    const limite = new Date(); limite.setFullYear(limite.getFullYear() + 1);
    if (isNaN(f.getTime()) || f < hoy || f > limite) return res.status(400).json({ error: "La fecha de envío del regalo tiene que ser entre hoy y dentro de un año." });
    fechaEnvio = f.toISOString();
  }

  let precio;
  try {
    precio = await precioTarjetaRegalo(String(item.lote || ""), bolsas);
  } catch (error) {
    return res.status(400).json({ error: error.message });
  }

  const numeroPedido = await generarNumeroDocumento("REG");
  const session = await stripe.checkout.sessions.create({
    client_reference_id: numeroPedido,
    payment_intent_data: {
      description: `Tarjeta regalo ${numeroPedido} · ${EMPRESA.nombreComercial}`,
      metadata: { numeroPedido, tipo: "regalo" }
    },
    line_items: [{
      price_data: {
        currency: "eur",
        product_data: {
          name: `Tarjeta regalo ${EMPRESA.nombreComercial}`,
          description: `${bolsas} ${bolsas === 1 ? "bolsa" : "bolsas"} de 250 g con envío · para ${nombrePara} · válida ${extras.caducidadRegaloMeses} meses`
        },
        unit_amount: Math.round(precio.total * 100)
      },
      quantity: 1
    }],
    mode: "payment",
    customer_email: cliente.email,
    success_url: `https://cafedmedina-web.onrender.com/success.html?pedido=${encodeURIComponent(numeroPedido)}`,
    cancel_url: "https://cafedmedina-web.onrender.com/cancel.html",
    metadata: { numeroPedido, tipo: "regalo" }
  });

  const tarjetas = await leerTarjetasRegalo();
  tarjetas.push({
    id: crypto.randomUUID(),
    sessionId: session.id,
    numeroPedido,
    estado: "pendiente_pago",
    fecha: new Date().toISOString(),
    comprador: cliente,
    para: { nombre: nombrePara, email: emailPara },
    mensaje,
    fechaEnvio,
    bolsas,
    lote: precio.lote.codigo,
    importe: precio.total
  });
  await redisSet("tarjetas_regalo", tarjetas);
  return res.json({ id: session.id });
}

app.get("/api/config-extras", async (req, res) => {
  try {
    const c = await leerConfigExtras();
    res.json({ suscripcionesActivas: c.suscripcionesActivas, descuentoSuscripcion: c.descuentoSuscripcion,
      regalosActivos: c.regalosActivos, caducidadRegaloMeses: c.caducidadRegaloMeses, maxBolsasRegalo: c.maxBolsasRegalo });
  } catch (error) {
    res.json({ suscripcionesActivas: false, regalosActivos: false });
  }
});

app.put("/api/config-extras", requiereAdmin, async (req, res) => {
  try {
    const b = req.body || {};
    const descuento = Number(b.descuentoSuscripcion);
    const meses = Number(b.caducidadRegaloMeses);
    const dias = Number(b.diasAvisoSuscripcion);
    if (!Number.isFinite(descuento) || descuento < 0 || descuento > 30) return res.status(400).json({ error: "El descuento de la suscripción tiene que estar entre 0 y 30 %." });
    if (!Number.isInteger(meses) || meses < 1 || meses > 24) return res.status(400).json({ error: "La caducidad de la tarjeta regalo tiene que estar entre 1 y 24 meses." });
    if (!Number.isInteger(dias) || dias < 2 || dias > 15) return res.status(400).json({ error: "El aviso antes del cobro tiene que ser de 2 a 15 días." });
    const config = {
      ...(await leerConfigExtras()),
      suscripcionesActivas: b.suscripcionesActivas === true,
      regalosActivos: b.regalosActivos === true,
      descuentoSuscripcion: Math.round(descuento * 100) / 100,
      caducidadRegaloMeses: meses,
      diasAvisoSuscripcion: dias
    };
    await redisSet("config_extras", config);
    res.json({ success: true, config });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar" });
  }
});

app.get("/api/regalo/precio", async (req, res) => {
  try {
    const config = await leerConfigExtras();
    if (!config.regalosActivos) return res.status(404).json({ error: "No disponible" });
    const bolsas = Number(req.query.bolsas);
    if (!Number.isInteger(bolsas) || bolsas < 1 || bolsas > config.maxBolsasRegalo) return res.status(400).json({ error: "Número de bolsas no válido" });
    const p = await precioTarjetaRegalo(String(req.query.lote || ""), bolsas);
    res.json({ cafe: p.cafe, envio: p.envio, total: p.total });
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

// Se llama al confirmarse el pago de una tarjeta regalo: se activa y se manda (o se programa) al destinatario
async function activarTarjetaRegalo(session) {
  const tarjetas = await leerTarjetasRegalo();
  const t = tarjetas.find(x => x.sessionId === session.id);
  if (!t || t.estado !== "pendiente_pago") return;
  const config = await leerConfigExtras();
  const ahora = new Date().toISOString();
  t.estado = "activa";
  t.fechaPago = ahora;
  t.codigo = generarCodigoRegalo(new Set(tarjetas.map(x => x.codigo).filter(Boolean)));
  t.caduca = sumarMeses(ahora, config.caducidadRegaloMeses);
  t.saldo = t.importe;
  t.paymentIntent = session.payment_intent || null;
  await redisSet("tarjetas_regalo", tarjetas);

  try {
    await enviarCorreo({
      from: REMITENTE_EMAIL,
      to: t.comprador.email,
      subject: `Tu tarjeta regalo AURINEGRA (${formatoEuros(t.importe)})`,
      html: `
        <p>Hola ${escaparHtml(t.comprador.nombre || "")}:</p>
        <p>Gracias por regalar AURINEGRA. Este es el justificante de tu compra:</p>
        <ul>
          <li>Tarjeta regalo de <strong>${formatoEuros(t.importe)}</strong> (${t.bolsas} ${t.bolsas === 1 ? "bolsa" : "bolsas"} de 250 g con envío)</li>
          <li>Para: ${escaparHtml(t.para.nombre)} (${escaparHtml(t.para.email)})</li>
          <li>Se le enviará: ${t.fechaEnvio && new Date(t.fechaEnvio) > new Date() ? fechaLarga(t.fechaEnvio) : "ahora mismo"}</li>
          <li>Código: <strong>${t.codigo}</strong> · válido hasta el ${fechaLarga(t.caduca)}</li>
          <li>Pedido ${escaparHtml(t.numeroPedido)}</li>
        </ul>
        <p>La factura se emite cuando se canjea la tarjeta.</p>
      `
    });
  } catch (error) {
    console.error("Regalo: no se pudo enviar el justificante:", error.message);
  }
  await avisarEmpresaTexto("🎁 Tarjeta regalo vendida", `${t.comprador.email} ha comprado una tarjeta regalo de ${formatoEuros(t.importe)} para ${t.para.email} (${t.numeroPedido}).`);
  await enviarRegalosProgramados();
}

// Manda al destinatario las tarjetas pagadas cuya fecha de envío ya ha llegado
async function enviarRegalosProgramados() {
  if (!redisConfigurado()) return;
  const tarjetas = await leerTarjetasRegalo();
  const pendientes = tarjetas.filter(t => t.estado === "activa" && !t.enviadaDestinatario && (!t.fechaEnvio || new Date(t.fechaEnvio).getTime() <= Date.now()));
  for (const t of pendientes) {
    try {
      await enviarCorreo({
        from: REMITENTE_EMAIL,
        to: t.para.email,
        subject: `${t.comprador.nombre || "Alguien"} te regala café AURINEGRA`,
        html: `
          <p>Hola ${escaparHtml(t.para.nombre)}:</p>
          <p><strong>${escaparHtml(t.comprador.nombre || "Alguien especial")}</strong> te regala café de especialidad AURINEGRA, del cafetal de nuestra familia en Mistrató (Colombia).</p>
          ${t.mensaje ? `<p style="margin:18px 0;padding:14px 18px;border-left:3px solid #C9A24B;background:#faf6ee;font-style:italic;">${escaparHtml(t.mensaje).replace(/\n/g, "<br>")}</p>` : ""}
          <p>Tu tarjeta regalo tiene <strong>${formatoEuros(t.importe)}</strong> de saldo (${t.bolsas} ${t.bolsas === 1 ? "bolsa" : "bolsas"} de 250 g con el envío incluido):</p>
          <p style="text-align:center;margin:22px 0;"><span style="display:inline-block;padding:12px 22px;border:2px dashed #C9A24B;border-radius:10px;font-size:20px;font-weight:bold;letter-spacing:2px;color:#2B1A12;">${t.codigo}</span></p>
          <p>Elige tu café en la tienda y escribe el código en el carrito, en «¿Tienes un código de descuento?». Es válido hasta el <strong>${fechaLarga(t.caduca)}</strong>; si no gastas todo el saldo en un pedido, lo que sobre se queda para otro.</p>
          ${botonCorreo(`${URL_WEB}/tienda.html`, "Elegir mi café")}
        `
      });
      const lista = await leerTarjetasRegalo();
      const x = lista.find(y => y.id === t.id);
      if (x) { x.enviadaDestinatario = new Date().toISOString(); await redisSet("tarjetas_regalo", lista); }
    } catch (error) {
      console.error(`Regalo ${t.id}: no se pudo enviar al destinatario:`, error.message);
    }
  }
}
setInterval(() => enviarRegalosProgramados().catch(error => console.error("Regalos:", error.message)), 60 * 60 * 1000);

// Al confirmarse el pago de un pedido pagado (en parte) con tarjeta regalo: la retención pasa a gasto
async function consumirSaldoRegalo(pedido) {
  const uso = pedido.pagoTarjetaRegalo;
  if (!uso || uso.consumido) return;
  const tarjetas = await leerTarjetasRegalo();
  const t = tarjetas.find(x => x.codigo === uso.codigo);
  if (!t) return;
  t.retenciones = (t.retenciones || []).filter(r => r.pedidoId !== pedido.id);
  t.saldo = redondear2(Math.max(0, t.saldo - uso.importe));
  t.usos = (t.usos || []).concat({ fecha: new Date().toISOString(), pedido: pedido.numeroPedido, importe: uso.importe });
  await redisSet("tarjetas_regalo", tarjetas);
  uso.consumido = true;
}

// Pago no completado: se libera lo retenido
async function liberarSaldoRegalo(pedidoId) {
  const tarjetas = await leerTarjetasRegalo();
  let cambio = false;
  for (const t of tarjetas) {
    const antes = (t.retenciones || []).length;
    t.retenciones = (t.retenciones || []).filter(r => r.pedidoId !== pedidoId);
    if (t.retenciones.length !== antes) cambio = true;
  }
  if (cambio) await redisSet("tarjetas_regalo", tarjetas);
}

app.get("/api/suscripciones-admin", requiereAdmin, async (req, res) => {
  try {
    const [subs, tarjetas, config] = await Promise.all([leerSuscripciones(), leerTarjetasRegalo(), leerConfigExtras()]);
    res.json({
      config,
      suscripciones: subs.slice().reverse().map(({ token, stripePaymentMethod, ...resto }) => resto),
      // Solo las pagadas (las «pendiente_pago» y «cancelada» son pagos que no se terminaron)
      tarjetas: tarjetas.slice().reverse().filter(t => t.estado !== "pendiente_pago" && t.estado !== "cancelada").map(t => ({ ...t, saldoLibre: saldoLibre(t) }))
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer" });
  }
});

app.post("/api/suscripciones-admin/:id/cancelar", requiereAdmin, async (req, res) => {
  try {
    const lista = await leerSuscripciones();
    const s = lista.find(x => x.id === req.params.id);
    if (!s) return res.status(404).json({ error: "No encontrada" });
    s.estado = "cancelada";
    s.fechaCancelacion = new Date().toISOString();
    await redisSet("suscripciones", lista);
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo cancelar" });
  }
});

// ---- Solicitudes de profesionales (contacto.html) ----
// Llegan a info@ con el formato de AURINEGRA, con «Responder» directo al cliente y un Excel (CSV) adjunto
// con TODAS las solicitudes recibidas (se guardan en Redis, «solicitudes_profesionales»).
const CAMPOS_CONTACTO = {
  nombre: ["Nombre", 100], empresa: ["Empresa", 120], email: ["Email", 120], telefono: ["Teléfono", 25],
  pais: ["País", 60], tipo: ["Tipo de cliente", 40], volumen: ["Volumen", 40], mensaje: ["Mensaje", 3000]
};

// Excel (.xlsx) con formato AURINEGRA: cabecera negra y dorada, columnas a medida, filtros, fila fija y fechas reales.
// Excel guarda las fechas sin zona horaria: se pasa a la hora de Madrid para que se vea la hora real.
function horaMadrid(iso) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Madrid", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
    .formatToParts(new Date(iso)).map(x => [x.type, x.value]));
  return new Date(Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second));
}

async function excelSolicitudes(lista) {
  const ExcelJS = require("exceljs");
  const libro = new ExcelJS.Workbook();
  libro.creator = "AURINEGRA";
  const hoja = libro.addWorksheet("Solicitudes", { views: [{ state: "frozen", ySplit: 3 }] });

  const columnas = [
    { clave: "fecha", titulo: "Fecha", ancho: 18 },
    { clave: "nombre", titulo: "Nombre", ancho: 26 },
    { clave: "empresa", titulo: "Empresa", ancho: 26 },
    { clave: "email", titulo: "Email", ancho: 30 },
    { clave: "telefono", titulo: "Teléfono", ancho: 17 },
    { clave: "pais", titulo: "País", ancho: 12 },
    { clave: "tipo", titulo: "Tipo de cliente", ancho: 18 },
    { clave: "volumen", titulo: "Volumen", ancho: 20 },
    { clave: "mensaje", titulo: "Mensaje", ancho: 60 },
    { clave: "respondido", titulo: "Respondido", ancho: 16 }
  ];
  hoja.columns = columnas.map(c => ({ key: c.clave, width: c.ancho }));

  // Título
  hoja.mergeCells(1, 1, 1, columnas.length);
  const titulo = hoja.getCell(1, 1);
  titulo.value = "AURINEGRA · Solicitudes de profesionales";
  titulo.font = { name: "Georgia", size: 15, bold: true, color: { argb: "FFE2C47D" } };
  titulo.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF11100F" } };
  titulo.alignment = { vertical: "middle", indent: 1 };
  hoja.getRow(1).height = 28;
  hoja.mergeCells(2, 1, 2, columnas.length);
  const sub = hoja.getCell(2, 1);
  sub.value = `Generado el ${new Date().toLocaleString("es-ES", { timeZone: "Europe/Madrid" })} · ${lista.length} solicitud(es)`;
  sub.font = { italic: true, size: 10, color: { argb: "FF7A6E60" } };
  sub.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFF5EFE6" } };
  sub.alignment = { indent: 1 };

  // Cabecera
  const cab = hoja.getRow(3);
  columnas.forEach((c, i) => {
    const celda = cab.getCell(i + 1);
    celda.value = c.titulo;
    celda.font = { bold: true, color: { argb: "FF11100F" } };
    celda.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFC9A24B" } };
    celda.alignment = { vertical: "middle" };
    celda.border = { bottom: { style: "thin", color: { argb: "FF8A6A36" } } };
  });
  cab.height = 20;

  // Datos (lo más reciente arriba); filas alternas en crema
  lista.forEach((s, n) => {
    const fila = hoja.addRow({
      fecha: horaMadrid(s.fecha), nombre: s.nombre, empresa: s.empresa, email: s.email,
      telefono: String(s.telefono || ""), pais: s.pais, tipo: s.tipo, volumen: s.volumen, mensaje: s.mensaje,
      respondido: s.respondido
        ? `☑ Sí${s.fechaRespondido ? " · " + new Date(s.fechaRespondido).toLocaleDateString("es-ES", { timeZone: "Europe/Madrid" }) : ""}`
        : "☐ Pendiente"
    });
    fila.getCell("fecha").numFmt = "dd/mm/yyyy hh:mm";
    fila.getCell("email").value = s.email ? { text: s.email, hyperlink: `mailto:${s.email}` } : "";
    fila.getCell("email").font = { color: { argb: "FF8A6A36" }, underline: true };
    fila.eachCell({ includeEmpty: true }, celda => {
      celda.alignment = { vertical: "top", wrapText: true };
      if (n % 2 === 1) celda.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FFFBF7F0" } };
      celda.border = { bottom: { style: "hair", color: { argb: "FFE5D9C3" } } };
    });
    const r = fila.getCell("respondido");
    r.font = { bold: true, color: { argb: s.respondido ? "FF2E7D32" : "FFB23A1E" } };
    r.fill = { type: "pattern", pattern: "solid", fgColor: { argb: s.respondido ? "FFE6F2E2" : "FFFBE9E4" } };
  });

  hoja.autoFilter = { from: { row: 3, column: 1 }, to: { row: 3, column: columnas.length } };
  return Buffer.from(await libro.xlsx.writeBuffer());
}

// Panel de administración: lista, casilla «Respondido» y descarga del Excel acumulado
app.get("/api/solicitudes-profesionales", requiereAdmin, async (req, res) => {
  try {
    res.json(await redisGet("solicitudes_profesionales", []));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudieron leer las solicitudes" });
  }
});

app.post("/api/solicitudes-profesionales/:id/respondido", requiereAdmin, async (req, res) => {
  try {
    const lista = await redisGet("solicitudes_profesionales", []);
    const s = lista.find(x => x.id === req.params.id);
    if (!s) return res.status(404).json({ error: "Solicitud no encontrada" });
    s.respondido = req.body && typeof req.body.respondido === "boolean" ? req.body.respondido : !s.respondido;
    s.fechaRespondido = s.respondido ? new Date().toISOString() : null;
    await redisSet("solicitudes_profesionales", lista);
    res.json(s);
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar" });
  }
});

// Borra una solicitud (p. ej. las de prueba). Solo desde el panel de administración.
app.delete("/api/solicitudes-profesionales/:id", requiereAdmin, async (req, res) => {
  try {
    const lista = await redisGet("solicitudes_profesionales", []);
    const resto = lista.filter(x => x.id !== req.params.id);
    if (resto.length === lista.length) return res.status(404).json({ error: "Solicitud no encontrada" });
    await redisSet("solicitudes_profesionales", resto);
    res.json({ success: true, quedan: resto.length });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo borrar la solicitud" });
  }
});

app.get("/api/solicitudes-profesionales/excel", requiereAdmin, async (req, res) => {
  try {
    const lista = await redisGet("solicitudes_profesionales", []);
    res.setHeader("Content-Type", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet");
    res.setHeader("Content-Disposition", 'attachment; filename="Solicitudes profesionales AURINEGRA.xlsx"');
    res.setHeader("Cache-Control", "no-store");
    res.send(await excelSolicitudes(lista));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo generar el Excel" });
  }
});

app.post("/contacto", async (req, res) => {
  try {
    const claveIp = `contacto|${ipCliente(req)}`;
    if (vecesEnVentana(claveIp, 60 * 60 * 1000) >= 8) {
      return res.status(429).json({ error: "Has enviado varias solicitudes seguidas. Inténtalo de nuevo en un rato." });
    }

    const b = req.body || {};
    const datos = {};
    for (const [campo, [etiqueta, max]] of Object.entries(CAMPOS_CONTACTO)) {
      datos[campo] = String(b[campo] || "").trim().slice(0, max);
      if (!datos[campo]) return res.status(400).json({ campo, error: `Falta el dato «${etiqueta}».` });
      // todo en MAYÚSCULAS salvo el email (en minúsculas) y el mensaje (tal cual lo escribe el cliente)
      if (campo === "email") datos[campo] = datos[campo].toLowerCase();
      else if (campo !== "mensaje") datos[campo] = datos[campo].toUpperCase();
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(datos.email)) return res.status(400).json({ campo: "email", error: "El email no es válido." });
    if (datos.telefono.replace(/\D/g, "").length < 9) return res.status(400).json({ campo: "telefono", error: "El teléfono no es válido." });
    registrarVez(claveIp);

    const solicitud = { id: Date.now().toString(36), fecha: new Date().toISOString(), ...datos, respondido: false, fechaRespondido: null };
    let todas = [solicitud];
    try {
      const previas = await redisGet("solicitudes_profesionales", []);
      todas = [solicitud, ...(Array.isArray(previas) ? previas : [])];
      await redisSet("solicitudes_profesionales", todas);
    } catch (e) {
      console.error("No se pudo guardar la solicitud profesional en Redis:", e);
    }

    const fila = (k) => `<tr>
        <td style="padding:6px 12px 6px 0;color:#8a6a36;font-size:12px;font-weight:bold;text-transform:uppercase;letter-spacing:.5px;white-space:nowrap;vertical-align:top;">${CAMPOS_CONTACTO[k][0]}</td>
        <td style="padding:6px 0;color:#2b1a12;font-size:15px;">${escaparHtml(datos[k])}</td></tr>`;
    const contenido = `
      <h2 style="font-family:Georgia,serif;color:#2b1a12;margin:0 0 4px;">Nueva solicitud profesional</h2>
      <p style="margin:0 0 16px;color:#7a6e60;">Recibida desde aurinegracafe.com/contacto · ${escaparHtml(new Date(solicitud.fecha).toLocaleString("es-ES", { timeZone: "Europe/Madrid" }))}</p>
      <table role="presentation" cellpadding="0" cellspacing="0" style="border-collapse:collapse;width:100%;border-top:2px solid #C9A24B;">
        ${["nombre", "empresa", "email", "telefono", "pais", "tipo", "volumen"].map(fila).join("")}
      </table>
      <div style="margin-top:16px;padding:14px 16px;background:#f5efe6;border-left:3px solid #C9A24B;border-radius:6px;white-space:pre-wrap;color:#2b1a12;">${escaparHtml(datos.mensaje)}</div>
      <p style="margin-top:18px;">
        <a href="mailto:${encodeURIComponent(datos.email)}?subject=${encodeURIComponent("AURINEGRA · Su solicitud de información comercial")}"
           style="display:inline-block;background:#C9A24B;color:#11100f;text-decoration:none;font-weight:bold;padding:10px 20px;border-radius:30px;">Responder a ${escaparHtml(datos.nombre)}</a>
      </p>
      <p style="font-size:12px;color:#7a6e60;">Adjunto: Excel con todas las solicitudes profesionales recibidas (${todas.length}). También puedes pulsar «Responder» en tu correo: la respuesta irá directamente al cliente.</p>`;

    await enviarCorreo({
      from: REMITENTE_EMAIL,
      to: EMPRESA.email,
      replyTo: datos.email,                          // «Responder» va al cliente
      subject: `Solicitud profesional · ${datos.empresa} (${datos.tipo})`,
      html: plantillaCorreoCliente(contenido),       // formato AURINEGRA (cabecera y firma)
      attachments: [{
        filename: `solicitudes-profesionales-aurinegra-${new Date().toISOString().slice(0, 10)}.xlsx`,
        content: await excelSolicitudes(todas)
      }]
    });

    res.json({ success: true });
  } catch (error) {
    console.error("Error en solicitud profesional:", error);
    res.status(500).json({ error: "No se pudo enviar la solicitud. Inténtalo de nuevo o escríbenos a info@aurinegracafe.com." });
  }
});



// Cualquier dirección que no exista: página 404 con el estilo de la web (las llamadas /api/ siguen respondiendo JSON)
app.use((req, res) => {
  if (req.method === "GET" && !req.path.startsWith("/api/") && req.accepts("html")) {
    return res.status(404).sendFile(path.join(__dirname, "404.html"));
  }
  res.status(404).json({ error: "No encontrado" });
});

const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Tienda funcionando en puerto ${PORT}`);
});
