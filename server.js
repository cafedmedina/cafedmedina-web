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

const app = express();

app.use(cors());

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
const CONDICIONES_VERSION = "2026-12-14";

// La foto de un productor se sube desde el panel ya reducida (JPEG de ~900 px): necesita más que los 100 KB por defecto.
app.use("/api/productores", express.json({ limit: "1mb" }));
app.use(express.json());

//-------------------------------------------------------------------------------------------------ABRE - CATÁLOGO (PRECIOS Y FICHAS, VIVE EN GIT)--------------------------------------------------------------------------------------------//

const CATALOGO_FILE = path.join(__dirname, "data", "lotes.json");
const PESOS_VALIDOS = ["250", "500", "1000"];
const ESTADOS_VALIDOS = ["activo", "archivado"];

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

// umbralGratis: importe del café (con su IVA del 10% incluido) a partir del cual no se cobra envío.
// tarifaBase: coste del envío sin IVA cuando no se llega al umbral. Son valores de partida, editables
// desde el panel admin en cuanto haya tarifas reales de transportista (MRW, SEUR, InPost...).
// tarifaBaleares: igual que tarifaBase, para códigos postales 07xxx. DHL cobra más a Palma (zona B)
// que a la Península (zona A), y el resto de islas puede llevar recargo: se aplica a todo Baleares.
const CONFIG_ENVIO_DEFECTO = { umbralGratis: 60, tarifaBase: 8, tarifaBaleares: 10 };

async function leerConfigEnvio() {
  return { ...CONFIG_ENVIO_DEFECTO, ...(await redisGet("config_envio", CONFIG_ENVIO_DEFECTO)) };
}

// Zona de envío según el código postal. Canarias (35, 38), Ceuta (51) y Melilla (52) quedan fuera:
// no llevan IVA sino IGIC/IPSI y el envío requiere trámite aduanero.
const ZONAS_ENVIO = {
  peninsula: "Península",
  baleares: "Baleares"
};

function zonaEnvio(codigoPostal) {
  const prefijo = String(codigoPostal || "").trim().slice(0, 2);
  if (["35", "38", "51", "52"].includes(prefijo)) return null;
  return prefijo === "07" ? "baleares" : "peninsula";
}

function etiquetaZonaEnvio(envio) {
  return ZONAS_ENVIO[envio && envio.zona] || ZONAS_ENVIO.peninsula;
}

app.get("/api/config-envio", async (req, res) => {
  try {
    res.json({ ...(await leerConfigEnvio()), ivaTipo: IVA_ENVIO_TIPO });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo leer la configuración de envío" });
  }
});

app.put("/api/config-envio", requiereAdmin, async (req, res) => {
  try {
    const umbralGratis = Number(req.body.umbralGratis);
    const tarifaBase = Number(req.body.tarifaBase);
    const tarifaBaleares = Number(req.body.tarifaBaleares);

    if (!Number.isFinite(umbralGratis) || umbralGratis < 0) {
      return res.status(400).json({ error: "El importe mínimo para envío gratis no es válido" });
    }
    if (!Number.isFinite(tarifaBase) || tarifaBase < 0) {
      return res.status(400).json({ error: "La tarifa de envío a Península no es válida" });
    }
    if (!Number.isFinite(tarifaBaleares) || tarifaBaleares < 0) {
      return res.status(400).json({ error: "La tarifa de envío a Baleares no es válida" });
    }

    const config = { umbralGratis, tarifaBase, tarifaBaleares };
    await redisSet("config_envio", config);
    res.json({ success: true, config });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "No se pudo guardar la configuración de envío" });
  }
});

// A partir del total del café (con IVA) y la zona del cliente, calcula si hay portes y su importe
// (base + IVA del envío). El umbral de envío gratis es el mismo para todas las zonas.
function calcularEnvio(totalCafeConIva, config, zona) {
  if (totalCafeConIva >= config.umbralGratis) {
    return { gratuito: true, base: 0, iva: 0, total: 0, tipo: IVA_ENVIO_TIPO, zona };
  }

  const base = Number(zona === "baleares" ? config.tarifaBaleares : config.tarifaBase);
  const iva = Math.round(base * IVA_ENVIO_TIPO * 100) / 100;
  const total = Math.round((base + iva) * 100) / 100;

  return { gratuito: false, base, iva, total, tipo: IVA_ENVIO_TIPO, zona };
}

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

    lotes[codigo] = { ...catalogo[codigo], fichaCata: fs.existsSync(rutaFichaCata(codigo)), stock };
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

  if (!lote || req.get("x-visor-cata") !== "1") {
    return res.status(404).json({ error: "Ficha de cata no disponible" });
  }

  const ruta = rutaFichaCata(lote.codigo);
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
  if (!lote || lote.estado === "archivado") {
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
    res.json({ ...publico, fichaCata: fs.existsSync(rutaFichaCata(lote.codigo)), productoresInfo: productoresDelLote(lote, await leerProductores()) });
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
    const ruta = rutaFichaCata(lote.codigo);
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

  if (!catalogo[codigo]) {
    return res.redirect(302, "/pasaporte.html");
  }

  res.redirect(302, `/ficha-cata.html?lote=${encodeURIComponent(codigo)}`);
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
    .text(`${esEmpresa ? "CIF" : "DNI/NIE"}: ${c.dni || "—"}`, { width: ancho })
    .text(c.direccion || "", { width: ancho })
    .text(`${c.codigoPostal || ""} ${c.localidad || ""} (${c.provincia || ""})`, { width: ancho })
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
      descripcion: `${item.nombre} · Lote ${item.lote} · ${etiquetaPeso(item.peso)} · ${item.molienda} · ${item.tueste}`,
      cantidad: item.cantidad,
      precioUnitarioSinIva: Math.round((precioConIva / (1 + IVA_TIPO)) * 100) / 100,
      tipoIva: IVA_TIPO,
      totalConIva: precioConIva * item.cantidad
    };
  });

  if (pedido.envio && !pedido.envio.gratuito) {
    lineas.push({
      descripcion: `Gastos de envío (${etiquetaZonaEnvio(pedido.envio)})`,
      cantidad: 1,
      precioUnitarioSinIva: pedido.envio.base,
      tipoIva: tipoIvaEnvio(pedido.envio),
      totalConIva: pedido.envio.total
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

    const envio = pedido.envio && !pedido.envio.gratuito ? pedido.envio : null;

    const grupos = agruparPorTipo([
      { pct: IVA_TIPO, base: baseCafe, iva: ivaCafe, total: totalCafe },
      ...(envio ? [{ pct: tipoIvaEnvio(envio), base: envio.base, iva: envio.iva, total: envio.total }] : [])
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
        <p>Gracias por tu compra en ${EMPRESA.nombreComercial}. Hemos recibido el pago de tu pedido
           <strong>${escaparHtml(pedido.numeroPedido || "")}</strong> y ya lo estamos preparando.</p>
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
    `${i.cantidad} × ${i.nombre} · ${i.proceso} · Lote ${i.lote} · ${i.peso === "1000" ? "1 kg" : i.peso + " g"}`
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
const VERIFACTU = {
  activo: process.env.VERIFACTU_ACTIVO === "1",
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
  const envio = pedido.envio && !pedido.envio.gratuito ? pedido.envio : null;
  if (envio) {
    filas.push({
      tipo: Math.round(tipoIvaEnvio(envio) * 100),
      base: verifactu.aCentimos(envio.base),
      cuota: verifactu.aCentimos(envio.iva)
    });
  }
  const desglose = agruparPorTipo(filas, "tipo", ["base", "cuota"]);

  const cuotaTotal = desglose.reduce((suma, d) => suma + d.cuota, 0);
  const c = pedido.cliente || {};
  return {
    serie: "FACT",
    tipoFactura: "F1",
    descripcion: "Venta de café en la tienda online",
    destinatario: { nombre: `${c.nombre || ""} ${c.apellidos || ""}`.trim(), nif: claveCliente(c) },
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

if (VERIFACTU.activo) {
  console.log(`VERI*FACTU activo (entorno: ${VERIFACTU.entorno})`);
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

  if (esEmpresa) {
    if (!validarCif(cliente.dni)) return "El CIF no es válido";
  } else if (!validarDniNie(cliente.dni)) {
    return "El DNI/NIF/NIE no es válido";
  }

  if (!/^[67]\d{8}$/.test(String(cliente.telefono).replace(/[\s-]/g, ""))) return "El teléfono móvil no es válido";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(cliente.email).trim())) return "El email no es válido";
  if (!/^(0[1-9]|[1-4]\d|5[0-2])\d{3}$/.test(String(cliente.codigoPostal).trim())) return "El código postal no es válido";
  if (!zonaEnvio(cliente.codigoPostal)) return "De momento solo enviamos a Península y Baleares";

  return null;
}

//-------------------------------------------------------------------------------------------------CIERRA - VALIDACIÓN DE DATOS DEL CLIENTE--------------------------------------------------------------------------------------------//

//-------------------------------------------------------------------------------------------------ABRE - CONFIRMACIÓN DE PAGO (solo se llama desde el webhook, nunca desde el navegador)--------------------------------------------------------------------------------------------//

// Stripe confirma que el pago se ha cobrado de verdad: aquí (y solo aquí) se reserva el stock y se registra el movimiento.
async function confirmarPagoPedido(session) {
  const pedidos = await leerPedidos();
  const pedido = pedidos.find(p => p.id === session.id);

  if (!pedido) {
    console.error(`Webhook: no se encontró el pedido para la sesión ${session.id}`);
    return;
  }

  if (pedido.estadoPago === "pagado") {
    return; // Stripe puede reenviar el mismo evento más de una vez: no reservamos dos veces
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
    proveedor: "stripe",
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
      direccion: 160, codigoPostal: 5, localidad: 80, provincia: 80, preferenciaContacto: 10
    };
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
              description: [`Lote ${lote.codigo}`, lote.proceso, `${item.peso} g`, item.molienda, etiquetaTueste(lote) && `Tueste ${etiquetaTueste(lote)}`].filter(Boolean).join(" · ")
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

    // El importe del café (con su 10% de IVA) decide si hay portes: nunca nos fiamos de lo que
    // calculó el navegador, se recalcula aquí con los precios reales del catálogo.
    const totalCafe = lineItems.reduce((suma, li) => suma + li.precioUnitario * li.cantidad, 0);
    const configEnvio = await leerConfigEnvio();
    const envio = calcularEnvio(totalCafe, configEnvio, zonaEnvio(cliente.codigoPostal));

    const stripeLineItems = lineItems.map(li => li.lineItem);

    if (!envio.gratuito) {
      stripeLineItems.push({
        price_data: {
          currency: "eur",
          product_data: {
            name: "Gastos de envío",
            description: `Envío a ${etiquetaZonaEnvio(envio)} (IVA ${Math.round(envio.tipo * 100)}% incluido)`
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

    const session = await stripe.checkout.sessions.create(datosSesion);

    // IMPORTANTE: aquí NO se reserva stock ni se crea movimiento todavía.
    // El pedido queda "pendiente_pago" hasta que Stripe confirme el cobro por webhook
    // (evento checkout.session.completed) — así nunca se bloquea stock por pagos
    // abandonados o fallidos.
    //
    // numeroPedido es solo una referencia legible (PED-2026-0001...) para mostrar al cliente
    // y en el panel admin: el id real de Stripe (cs_test_... / cs_live_...) nunca debe mostrarse.
    const pedidos = await leerPedidos();
    pedidos.push({
      id: session.id,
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
        precioUnitario: li.precioUnitario
      })),
      envio
    });
    await redisSet("pedidos", pedidos);

    res.json({ id: session.id });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: error.message || "Error creando el pago" });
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



const PORT = process.env.PORT || 3000;

app.listen(PORT, () => {
  console.log(`Tienda funcionando en puerto ${PORT}`);
});
