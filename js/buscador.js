// Buscador de la web (lupa junto al carrito). Busca en las páginas, recetas, preguntas frecuentes
// y en los lotes a la venta (/api/lotes, siempre actualizados con el panel). No necesita nada más.
(function () {
  "use strict";

  // ---- Lo que se puede encontrar (t = título, d = descripción, u = enlace, k = palabras extra) ----
  const INDICE = [
    { t: "Tienda", d: "Compra AURINEGRA en grano o molido bajo pedido.", u: "tienda.html", k: "comprar precio cafe bolsa 250 g lote grano molido pedido carrito" },
    { t: "Pasaporte del café", d: "Productores, fincas, altitud, perfil sensorial y recorrido de cada lote.", u: "pasaporte.html", k: "pasaporte trazabilidad origen finca productor ramon medina mistrato altitud variedades cata puntos sca codigo rasca" },
    { t: "Contenido exclusivo de tu lote", d: "Escribe el código del rasca de tu bolsa y ve la ficha completa de tu lote.", u: "pasaporte.html#exclusivo", k: "rasca codigo bolsa ficha de cata exclusivo" },
    { t: "Nuestra historia", d: "Cuatro generaciones de una familia cafetera de Mistrató.", u: "historia.html", k: "historia familia generaciones narciso luis ramon sobre nosotros quienes somos" },
    { t: "Preparación", d: "Recetas paso a paso, cantidades y molienda.", u: "preparacion.html", k: "preparar receta metodo molienda molinillo cantidad agua" },
    { t: "Espresso", d: "Receta de espresso: dosis, molienda y tiempo.", u: "preparacion.html#espresso", k: "expreso cafetera express receta" },
    { t: "Moka / cafetera italiana", d: "Receta de café en moka.", u: "preparacion.html#moka", k: "italiana moka receta" },
    { t: "Filtro V60 / Chemex", d: "Receta de café de filtro.", u: "preparacion.html#filtro", k: "v60 chemex filtro goteo pour over receta" },
    { t: "Prensa francesa", d: "Receta de café en prensa francesa.", u: "preparacion.html#prensa", k: "prensa francesa french press receta" },
    { t: "Profesionales", d: "Hostelería, tiendas gourmet y distribuidores: contacto comercial.", u: "contacto.html", k: "profesional cafeteria restaurante hotel tienda distribuidor horeca mayorista empresa" },
    { t: "Contacto", d: "Email, teléfono y WhatsApp.", u: "index.html#contacto", k: "contacto email telefono whatsapp llamar escribir" },
    { t: "Mis pedidos", d: "Tus pedidos, facturas y seguimiento del envío, sin cuenta.", u: "mis-pedidos.html", k: "pedido seguimiento factura envio donde esta mi pedido cuenta" },
    { t: "Preguntas frecuentes", d: "Envíos, pagos, devoluciones, conservación…", u: "preguntas-frecuentes.html", k: "faq ayuda dudas preguntas" },
    { t: "Condiciones de venta", d: "Pagos, envíos, devoluciones y desistimiento.", u: "condiciones-venta.html", k: "condiciones devolucion desistimiento garantia legal" },
    // Preguntas frecuentes (se abren directamente)
    { t: "¿Qué significa 86+ puntos SCA?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-sca", k: "puntos sca puntuacion especialidad cata" },
    { t: "¿En grano o molido?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-molido", k: "grano molido molienda molinillo" },
    { t: "¿Cuándo se tostó mi café?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-tueste", k: "tueste fecha tostado frescura fresco" },
    { t: "¿Cómo conservo el café?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-conservar", k: "conservar guardar nevera caducidad valvula zip" },
    { t: "¿A dónde enviáis?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-destinos", k: "envio peninsula baleares canarias ceuta melilla" },
    { t: "¿Cuánto cuesta el envío?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-coste", k: "envio gratis gastos coste precio" },
    { t: "¿Cuánto tarda en llegar?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-plazo", k: "plazo entrega tarda dias envio" },
    { t: "¿Cómo puedo pagar?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-pago", k: "pago tarjeta bizum paypal transferencia stripe" },
    { t: "¿Recibo factura? ¿Puedo comprar como empresa?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-factura", k: "factura empresa autonomo cif nif" },
    { t: "¿Puedo devolver el café?", d: "Preguntas frecuentes", u: "preguntas-frecuentes.html#faq-devolucion", k: "devolver devolucion desistimiento reembolso roto dañado" },
    { t: "Política de privacidad", d: "Cómo tratamos tus datos.", u: "politica-privacidad.html", k: "privacidad datos rgpd" },
    { t: "Aviso legal", d: "Datos de la empresa.", u: "aviso-legal.html", k: "legal empresa cif" }
  ];
  const SUGERENCIAS = ["tienda.html", "pasaporte.html", "preparacion.html", "preguntas-frecuentes.html#faq-coste", "mis-pedidos.html"];

  const quitarTildes = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  const seguro = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

  // ---- Estilos ----
  const css = document.createElement("style");
  css.textContent = `
    .buscador-envoltura{display:flex;align-items:center;gap:6px}
    .buscar-btn{width:34px;height:34px;display:flex;align-items:center;justify-content:center;background:none;border:0;padding:0;cursor:pointer;color:#e2c47d;flex-shrink:0;z-index:10001}
    .buscar-btn svg{width:21px;height:21px}
    .buscar-btn:hover{color:#fff}
    .buscador-capa{position:fixed;inset:0;z-index:100001;background:rgba(10,9,8,.72);backdrop-filter:blur(4px);-webkit-backdrop-filter:blur(4px);display:flex;justify-content:center;align-items:flex-start;padding:9vh 16px 16px}
    .buscador-capa[hidden]{display:none}
    .buscador-panel{width:100%;max-width:640px;background:#f6f0e6;border-radius:22px;box-shadow:0 24px 60px rgba(0,0,0,.45);overflow:hidden;font-family:'Lato',Arial,sans-serif;color:#2a2520}
    .buscador-campo{display:flex;align-items:center;gap:10px;padding:14px 16px;border-bottom:1px solid rgba(138,106,54,.25);background:#fff}
    .buscador-campo svg{width:20px;height:20px;color:#8a6a36;flex-shrink:0}
    .buscador-campo input{flex:1;border:0;outline:0;font:400 17px 'Lato',Arial,sans-serif;background:transparent;color:#2a2520;min-width:0;-webkit-appearance:none;appearance:none}
    .buscador-campo input::-webkit-search-cancel-button,.buscador-campo input::-webkit-search-decoration{-webkit-appearance:none;display:none}
    .buscador-cerrar{border:0;background:none;font-size:26px;line-height:1;color:#8a6a36;cursor:pointer;padding:0 4px}
    .buscador-lista{list-style:none;margin:0;padding:8px;max-height:60vh;overflow-y:auto}
    .buscador-lista li a{display:block;padding:11px 14px;border-radius:12px;text-decoration:none;color:#2a2520}
    .buscador-lista li a:hover,.buscador-lista li a.activo{background:rgba(200,169,106,.2)}
    .buscador-lista strong{display:block;font-weight:900;color:#3a2418;font-size:15px}
    .buscador-lista span{display:block;font-size:13px;color:#6d6258;margin-top:2px}
    .buscador-lista .etq{display:inline-block;font-size:10px;font-weight:900;letter-spacing:1px;text-transform:uppercase;color:#8a6a36;margin:0 0 3px}
    .buscador-vacio{padding:18px;color:#6d6258;font-size:14px}
    .buscador-titulo{padding:10px 14px 2px;font-size:11px;font-weight:900;letter-spacing:1.5px;text-transform:uppercase;color:#8a6a36}
  `;
  document.head.appendChild(css);

  const LUPA = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="M20 20l-4.6-4.6"/></svg>';

  // ---- Botón junto al carrito ----
  const carrito = document.querySelector("header .cart-link");
  const cabecera = document.querySelector("header");
  if (!cabecera) return;
  const boton = document.createElement("button");
  boton.type = "button";
  boton.className = "buscar-btn";
  boton.setAttribute("aria-label", "Buscar en la web");
  boton.innerHTML = LUPA;
  let envoltura = null;
  if (carrito) {
    envoltura = document.createElement("span");
    envoltura.className = "buscador-envoltura";
    carrito.parentNode.insertBefore(envoltura, carrito);
    envoltura.appendChild(boton);
    envoltura.appendChild(carrito);
  } else {
    cabecera.appendChild(boton);
  }

  // En el móvil el carrito va colocado a mano (absolute) a la derecha: la lupa se pone justo a su izquierda
  function colocar() {
    if (!carrito || !envoltura) return;
    envoltura.style.display = "";
    boton.style.position = boton.style.top = boton.style.right = "";
    if (getComputedStyle(carrito).position === "absolute") {
      envoltura.style.display = "contents";
      const c = carrito.getBoundingClientRect(), h = cabecera.getBoundingClientRect();
      boton.style.position = "absolute";
      boton.style.top = (c.top - h.top + (c.height - 34) / 2) + "px";
      boton.style.right = (h.right - c.left + 4) + "px";
    }
  }
  colocar();
  window.addEventListener("resize", colocar);
  window.addEventListener("load", colocar);

  // ---- Ventana del buscador ----
  const capa = document.createElement("div");
  capa.className = "buscador-capa";
  capa.hidden = true;
  capa.innerHTML = `
    <div class="buscador-panel" role="dialog" aria-modal="true" aria-label="Buscar en AURINEGRA">
      <div class="buscador-campo">
        ${LUPA}
        <input type="search" placeholder="Busca un café, una receta, envíos…" autocomplete="off" spellcheck="false" aria-label="Buscar">
        <button type="button" class="buscador-cerrar" aria-label="Cerrar">×</button>
      </div>
      <ul class="buscador-lista"></ul>
    </div>`;
  document.body.appendChild(capa);
  const campo = capa.querySelector("input");
  const lista = capa.querySelector(".buscador-lista");

  // Lotes a la venta (se piden una vez, la primera vez que se abre el buscador)
  let lotes = null;
  async function cargarLotes() {
    if (lotes) return;
    lotes = [];
    try {
      const r = await fetch("/api/lotes");
      if (!r.ok) return;
      Object.values(await r.json()).filter(l => l.estado !== "archivado").forEach(l => {
        const prods = (l.productoresInfo || []).map(p => `${p.nombre} ${p.municipio || ""} ${p.departamento || ""}`).join(" ");
        const puntos = Number(l.puntaje) > 0 ? ` · ${Number(l.puntaje).toLocaleString("es-ES")} puntos SCA` : "";
        lotes.push({
          t: `Lote ${l.codigo}${l.proceso ? " · " + l.proceso : ""}`,
          d: [l.variedad, l.finca && "Finca " + l.finca].filter(Boolean).join(" · ") + puntos,
          u: "tienda.html?lote=" + encodeURIComponent(l.codigo),
          k: [l.proceso, l.variedad, l.finca, l.altitud, l.perfil, l.etiquetaNotas, l.cosecha, prods, "cafe lote comprar"].join(" "),
          lote: true
        });
      });
      if (!capa.hidden) buscar();
    } catch (e) { /* sin conexión: solo páginas */ }
  }

  function puntuar(e, palabras) {
    const t = quitarTildes(e.t), todo = quitarTildes(`${e.t} ${e.d} ${e.k}`);
    let p = 0;
    for (const w of palabras) {
      if (!todo.includes(w)) return 0;
      p += t.includes(w) ? 3 : 1;
      if (t.startsWith(w)) p += 2;
    }
    return p + (e.lote ? 1 : 0);
  }

  let resultados = [], activo = 0;
  function pintar(titulo) {
    activo = 0;
    if (!resultados.length) {
      lista.innerHTML = `<li class="buscador-vacio">No hemos encontrado nada. Prueba con otra palabra o escríbenos por WhatsApp.</li>`;
      return;
    }
    lista.innerHTML = (titulo ? `<li class="buscador-titulo">${titulo}</li>` : "") + resultados.map((e, i) => `
      <li><a href="${seguro(e.u)}" class="${i === 0 ? "activo" : ""}">
        ${e.lote ? '<span class="etq">Café a la venta</span>' : ""}
        <strong>${seguro(e.t)}</strong>${e.d ? `<span>${seguro(e.d)}</span>` : ""}</a></li>`).join("");
  }

  function buscar() {
    const palabras = quitarTildes(campo.value).split(/\s+/).filter(w => w.length > 1);
    if (!palabras.length) {
      resultados = (lotes || []).slice(0, 2).concat(SUGERENCIAS.map(u => INDICE.find(e => e.u === u)).filter(Boolean));
      return pintar("Sugerencias");
    }
    resultados = (lotes || []).concat(INDICE)
      .map(e => ({ e, p: puntuar(e, palabras) }))
      .filter(x => x.p > 0)
      .sort((a, b) => b.p - a.p)
      .slice(0, 8)
      .map(x => x.e);
    pintar("");
  }

  function abrir() {
    capa.hidden = false;
    document.documentElement.style.overflow = "hidden";
    campo.value = "";
    buscar();
    cargarLotes();
    setTimeout(() => campo.focus(), 30);
  }
  function cerrar() {
    capa.hidden = true;
    document.documentElement.style.overflow = "";
    boton.focus();
  }

  boton.addEventListener("click", abrir);
  capa.querySelector(".buscador-cerrar").addEventListener("click", cerrar);
  capa.addEventListener("click", e => { if (e.target === capa) cerrar(); });
  lista.addEventListener("click", e => { if (e.target.closest("a")) cerrar(); });
  campo.addEventListener("input", buscar);
  campo.addEventListener("keydown", e => {
    const enlaces = lista.querySelectorAll("a");
    if (e.key === "Escape") { cerrar(); return; }
    if (!enlaces.length) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      enlaces[activo].classList.remove("activo");
      activo = (activo + (e.key === "ArrowDown" ? 1 : -1) + enlaces.length) % enlaces.length;
      enlaces[activo].classList.add("activo");
      enlaces[activo].scrollIntoView({ block: "nearest" });
    } else if (e.key === "Enter") {
      e.preventDefault();
      location.href = enlaces[activo].getAttribute("href");
      cerrar();
    }
  });
  document.addEventListener("keydown", e => {
    if (e.key === "Escape" && !capa.hidden) cerrar();
  });
})();
