'use strict';
/**
 * ============================================================================
 *  ADAPTADOR UBER — ENVÍOS / "ENTREGA A PEDIDO" (providers/uber.cjs)
 * ============================================================================
 *  Investigado en Samsung A72 (16/12/2026), Uber 4.661.10004 (com.ubercab):
 *   - Pestaña "Envíos" → "Entrega a pedido" → "Enviar". Muestra
 *     "Opciones de entrega" con precios de **Moto** y **Auto**
 *     (p. ej. Curuyuqui → Av. Brasil: Moto Bs 8, Auto Bs 16).
 *   - El buscador de direcciones ACEPTA COORDENADAS ("-17.785,-63.17") y
 *     devuelve la dirección más cercana como primer resultado. Así el origen
 *     y el destino son los del pedido, no una dirección parecida.
 *   - La pantalla del editor de direcciones SÍ se lee con uiautomator
 *     (ub__step_search_text_view = campo con foco). La pantalla con mapa
 *     ("Opciones de entrega") NO: uiautomator responde "could not get idle
 *     state". Esa se lee con el OCR de Windows (ocr.cjs).
 *   - El enlace oficial m.uber.com/ul/?action=setPickup… abre VIAJES, no
 *     envíos: no se usa.
 *
 *  Recorrido:
 *    Inicio → pestaña "Envíos" → "Enviar" → editor (destino con foco)
 *    → escribir coordenadas → primer resultado → "Opciones de entrega"
 *    → tocar la línea del origen → editor (origen con foco) → coordenadas
 *    → primer resultado → "Opciones de entrega" → leer Moto / Auto (OCR).
 *  NUNCA se toca "Siguiente" ni ninguna opción de la lista de precios.
 * ============================================================================
 */

const ui = require('../android/android-ui.cjs');
const ocr = require('../android/ocr.cjs');
const { createTimer } = require('../yango/yango-ui.cjs');

const PKG = 'com.ubercab';

/**
 * Direcciones que Uber ya resolvió para unas coordenadas (memoria del
 * servidor). Si el origen de la pantalla ya es el de la sucursal, no se
 * vuelve a buscar: ahorra ~6 s por pedido de la misma sucursal.
 */
const resolved = new Map();
const key = (lat, lon) => Number(lat).toFixed(5) + ',' + Number(lon).toFixed(5);

/** Texto de coordenadas tal como se escribe en el buscador. */
const coordText = (lat, lon) => `${Number(lat)},${Number(lon)}`;

// ---------------------------------------------------------------------------
// 1. RECONOCER PANTALLAS
// ---------------------------------------------------------------------------

/**
 * Editor de direcciones (uiautomator). Devuelve { pickup, dropoff, results }
 * o null. Los dos campos se ordenan por altura: arriba origen, abajo destino.
 * results = filas de resultados (las que tienen descripción), sin "Obtén más
 * resultados" ni "Establece la ubicación en el mapa".
 */
function editor(a) {
  if (!a || !ui.byId(a, 'ub__multi_location_editor_view').length) return null;
  const fields = [...ui.byId(a, 'ub__step_search_text_view'), ...ui.byId(a, 'ub__step_placeholder_text_view')]
    .filter(n => ui.rect(n))
    .sort((x, y) => ui.rect(x)[1] - ui.rect(y)[1]);
  if (fields.length < 2) return null;
  const top = Math.max(ui.rect(fields[1])[3], ...ui.byId(a, 'ub__multi_location_editor_container').map(n => ui.rect(n)?.[3] || 0));
  const results = a
    .filter(n => n.clickable === 'true' && n['content-desc'] && ui.rect(n) && ui.rect(n)[1] >= top)
    .filter(n => !/^(obten mas resultados|establece la ubicacion)/.test(ui.fold(n['content-desc'])))
    .sort((x, y) => ui.rect(x)[1] - ui.rect(y)[1])
    .map(n => {
      // Título = primer texto dentro de la fila.
      const r = ui.rect(n);
      const title = a.find(t => t.text && ui.rect(t) && ui.rect(t)[1] >= r[1] && ui.rect(t)[3] <= r[3]);
      return { node: n, title: title ? title.text : n['content-desc'].split(',')[0] };
    });
  return { pickup: fields[0], dropoff: fields[1], results };
}

/**
 * Pantalla "Opciones de entrega" leída por OCR. Devuelve
 * { from, to, moto, auto, notice } o null si no es esa pantalla.
 *  - from / to: las dos líneas de la ruta arriba (origen y destino)
 *  - moto / auto: centavos. Cada precio pertenece a la etiqueta "Moto" o
 *    "Auto" más cercana POR ENCIMA (la tarjeta seleccionada es más alta y su
 *    precio queda más abajo que su título).
 */
function options(lines) {
  const fold = s => ui.fold(s).trim();
  if (!lines.some(l => fold(l.text) === 'opciones de entrega')) return null;
  const route = lines.filter(l => l.y < 230 && l.x > 150 && l.x < 800).sort((a, b) => a.y - b.y);
  const labels = lines.filter(l => ['moto', 'auto'].includes(fold(l.text)));
  const out = { from: route[0]?.text || null, to: route[1]?.text || null, moto: null, auto: null, notice: null };
  // Punto a tocar para editar la ruta (línea del origen).
  if (route[0]) out.tap = [route[0].x + Math.floor(route[0].w / 2), route[0].y + Math.floor(route[0].h / 2)];
  for (const p of lines.filter(l => ocr.price(l.text) != null && l.x > 700)) {
    const owner = labels.filter(l => l.y <= p.y + 30).sort((a, b) => b.y - a.y)[0];
    if (owner) out[fold(owner.text)] = ocr.price(p.text);
  }
  const notice = lines.find(l => /tarifas mas altas/.test(ui.fold(l.text)));
  if (notice) out.notice = 'Uber avisa tarifas más altas de lo normal.';
  return out;
}

/**
 * La misma pantalla "Opciones de entrega" leída con uiautomator, cuando Uber
 * la deja leer (si el mapa está quieto). Es más precisa que el OCR:
 *   ruta:   descripción "Av Santos Dumont 300 hasta Saavedra 464"
 *   moto:   descripción "Moto,Tarifa: Bs 6,…"
 *   auto:   descripción "Seleccionaste ,Auto,…" + texto "Bs 13" dentro de la fila
 * Devuelve el mismo formato que options() o null.
 */
function optionsFromNodes(a) {
  if (!a || !ui.byText(a, /^opciones de entrega$/)) return null;
  const routeNode = a.find(n => / hasta /.test(n['content-desc'] || ''));
  const m = routeNode?.['content-desc'].match(/^(.*?) hasta (.*)$/);
  const out = { from: m?.[1] || null, to: m?.[2] || null, moto: null, auto: null, notice: null };
  if (routeNode) out.tap = ui.mid(routeNode);
  for (const row of a.filter(n => n['content-desc'] && ui.rect(n))) {
    const parts = row['content-desc'].split(',').map(p => ui.fold(p).trim());
    const product = parts.find(p => p === 'moto' || p === 'auto');
    if (!product) continue;
    const fare = row["content-desc"].match(/tarifa:\s*(bs\s*\d{1,4}(?:[.,]\d{1,2})?)(?!\d)/i);
    let cents = fare ? ocr.price(fare[1]) : null;
    if (cents == null) {
      // Precio como texto dentro de la fila.
      const r = ui.rect(row);
      const t = a.find(n => n.text && ui.rect(n) && ocr.price(n.text) != null && ui.rect(n)[1] >= r[1] && ui.rect(n)[3] <= r[3]);
      cents = t ? ocr.price(t.text) : null;
    }
    if (cents != null) out[product] = cents;
  }
  if (ui.byText(a, /tarifas mas altas/)) out.notice = 'Uber avisa tarifas más altas de lo normal.';
  return out;
}

// ---------------------------------------------------------------------------
// 2. COTIZAR
// ---------------------------------------------------------------------------

/**
 * Cotiza un envío en Uber (moto y auto en la misma lectura).
 *  - order.coords = [latOrigen, lonOrigen, latDestino, lonDestino]
 *  - order.service = 'moto' | 'auto' (qué precio se devuelve como principal)
 */
/**
 * Esperas tras cada acción (ms). La lectura siguiente (uiautomator ~2,5 s u
 * OCR ~1 s) ya da tiempo a que cambie la pantalla. Antes: 1500 / 2000 ms.
 */
const AFTER_TYPE = 600; // tras escribir coordenadas (llegan resultados)
const AFTER_PICK = 1200; // tras elegir una dirección (se recalcula la ruta)
const AFTER_TAP = 700; // tras tocar la ruta (abre el editor)

/**
 * Toca un punto calculado con OCR SOLO si Uber está delante en ese momento.
 * El OCR lee cualquier app; si el operador cambió de app, no se toca nada.
 * Devuelve false si Uber no está delante.
 */
async function tapInUber(run, point) {
  if ((await ui.foregroundPackage(run)) !== PKG) return false;
  await ui.tapAt(run, point);
  return true;
}

async function quote({ run, quoteShell, pause = ui.sleep, readText = ocr.screenText }, order) {
  const c = order.coords;
  if (!Array.isArray(c) || c.length !== 4 || !c.every(Number.isFinite))
    return { status: 'sin_datos', message: 'El pedido no tiene coordenadas de origen y destino.' };
  const service = order.service === 'auto' ? 'auto' : 'moto';
  const want = {
    pickup: { lat: c[0], lon: c[1] },
    dropoff: { lat: c[2], lon: c[3] }
  };
  const done = {}; // campo → dirección elegida en esta cotización
  const timer = createTimer();
  await ui.launch(run, PKG);
  await pause(1200);
  timer.mark('abrir Uber');

  // Precio estable: 2 lecturas iguales (ADB) o 1,5 s igual (agente).
  const priceStable = ui.stability(run);
  const factor = ui.readFactor(run); // más lecturas permitidas con el agente
  let lastRead = null,
    backs = 0,
    // true cuando la siguiente pantalla es la del mapa ("Opciones de entrega"):
    // entonces se lee directo con OCR (1 s) sin intentar uiautomator.
    // Al abrir, Uber suele volver a una pantalla con mapa: se empieza por OCR.
    expectMap = true;
  // true cuando el mapa se pudo leer con uiautomator al menos una vez. Visto el
  // 25/12/2026 (A72): Uber ya deja leer "Opciones de entrega" con uiautomator; el
  // OCR confundía etiquetas del mapa ("BARRIO") con la ruta y alternar ambos
  // impedía tener dos lecturas iguales del precio. Con esto se usa solo uiautomator.
  let mapReadable = false;
  const waits = {};
  let unknown = 0; // lecturas seguidas sin pantalla reconocida
  let tabTaps = 0; // veces que se tocó la pestaña Envíos sin ver "Enviar"
  // Tras tocar la ruta, lecturas en las que se ESPERA a que abra el editor sin
  // volver a tocar. Con el agente (lecturas de ~0,2 s) se veía aún la pantalla
  // anterior y se tocaba la ruta en bucle (25/12/2026: 60 s perdidos).
  let routeWait = 0;
  let routeTaps = 0;
  const lostFocus = () => ({
    status: 'sin_tarifa',
    message: 'Uber dejó de estar en primer plano (¿alguien usa el celular?). No se cotizó.',
    timings: timer.done('reconocer')
  });
  for (let step = 0; step < 26 * factor; step++) {
    // 1) ¿Editor de direcciones? (legible con uiautomator, con límite de 4 s)
    // Con el agente (run.fastReads) el árbol del mapa SÍ se puede leer (no
    // espera a que se quede quieto): se intenta siempre y el OCR queda de respaldo.
    const skippedDump = expectMap && !run.fastReads && !mapReadable;
    const a = skippedDump ? null : await ui.quickScreen(run, PKG, 4);
    expectMap = false;
    const ed = editor(a);
    // "Revisa la entrega" (envío a medio preparar): Atrás vuelve a las opciones
    // con la misma ruta. Se reconoce al instante en vez de releerla como desconocida.
    if (!ed && a && ui.byText(a, /^revisa la entrega$/)) {
      if (backs >= 3)
        return {
          status: 'sin_tarifa',
          message: 'Uber sigue en "Revisa la entrega". Revisa el celular; no se cotizó.',
          timings: timer.done('reconocer')
        };
      backs++;
      await ui.back(run);
      await pause(900);
      continue;
    }
    if (ed) {
      unknown = 0;
      routeWait = 0;
      const field = ed.pickup.focused === 'true' ? 'pickup' : ed.dropoff.focused === 'true' ? 'dropoff' : null;
      // Rellenar primero el destino (cambia en cada pedido) y luego el origen
      // si hace falta. Probado el 16/12/2026: tras elegir una dirección Uber
      // SIEMPRE vuelve al mapa (no pasa solo al otro campo), así que el orden
      // no ahorra tiempo; el origen de la sucursal se recuerda (resolved).
      const need = !done.dropoff ? 'dropoff' : !done.pickup ? 'pickup' : null;
      if (!need) {
        // Ambos elegidos pero el editor sigue abierto: volver a las opciones.
        await ui.back(run);
        await pause(900);
        continue;
      }
      if (field !== need) {
        await ui.tap(run, ed[need]);
        await pause(700);
        continue;
      }
      const text = coordText(want[need].lat, want[need].lon);
      if (ui.fold(ed[need].text) !== ui.fold(text)) {
        await ui.clearFocused(run);
        await ui.typeText(run, quoteShell, text);
        waits[need] = 0;
        timer.mark('escribir coordenadas');
        await pause(AFTER_TYPE);
        continue;
      }
      const first = ed.results[0];
      if (!first) {
        waits[need] = (waits[need] || 0) + 1;
        if (waits[need] >= 4 * factor)
          return { status: 'sin_tarifa', message: 'Uber no encontró la ubicación de las coordenadas.', timings: timer.done('buscar') };
        await pause(700);
        continue;
      }
      done[need] = first.title;
      resolved.set(key(want[need].lat, want[need].lon), first.title);
      await ui.tap(run, first.node);
      timer.mark('elegir dirección');
      // Uber vuelve al mapa ("Opciones de entrega"): leer directo por OCR.
      expectMap = true;
      await pause(AFTER_PICK);
      continue;
    }

    // 2) "Opciones de entrega": uiautomator si la deja leer; si no, OCR.
    //    El OCR lee lo que haya en pantalla, sea de la app que sea: antes de
    //    tocar nada según el OCR, comprobar que Uber está delante (16/12/2026:
    //    sin esta comprobación se llegó a tocar dentro de Yango).
    let lines = null;
    let opt = optionsFromNodes(a);
    if (opt) mapReadable = true;
    if (!opt && (await ui.foregroundPackage(run)) !== PKG)
      return {
        status: 'sin_tarifa',
        message: 'Uber dejó de estar en primer plano. No se cotizó; revisa el celular.',
        timings: timer.done('reconocer')
      };
    if (!opt) {
      lines = (await readText(run)).lines;
      opt = options(lines);
    }
    if (opt) {
      unknown = 0;
      // Si la ruta en pantalla ya es la del pedido (direcciones resueltas antes), no hace falta buscar.
      for (const f of ['pickup', 'dropoff']) {
        const known = resolved.get(key(want[f].lat, want[f].lon));
        const shown = f === 'pickup' ? opt.from : opt.to;
        if (!done[f] && known && ui.similarity(known, shown) >= 0.8) done[f] = known;
      }
      if (!done.dropoff || !done.pickup) {
        // Tocar la ruta (arriba) abre el editor (el foco va al origen).
        if (!opt.tap) return { status: 'sin_tarifa', message: 'No se encontró la ruta en la pantalla de Uber.', timings: timer.done('ruta') };
        if (routeWait > 0) {
          routeWait--;
          await pause(300);
          continue;
        }
        // Visto el 25/12/2026: si la lista de opciones queda EXPANDIDA (pantalla
        // completa) la ruta queda oculta y tocarla no hace nada; deslizar tampoco
        // la recoge. Atrás vuelve al inicio de Uber y se entra de nuevo por Envíos.
        if (routeTaps === 2) {
          routeTaps++;
          await ui.back(run);
          await pause(1200);
          continue;
        }
        if (++routeTaps > 5)
          return {
            status: 'sin_tarifa',
            message: 'Uber no abrió el editor de direcciones. No se cotizó.',
            timings: timer.done('ruta')
          };
        if (!(await tapInUber(run, opt.tap))) return lostFocus();
        routeWait = run.fastReads ? 6 : 1;
        await pause(AFTER_TAP);
        continue;
      }
      // Verificar que la ruta mostrada sea la elegida (tolerante a errores de OCR).
      if (ui.similarity(opt.from, done.pickup) < 0.75 || ui.similarity(opt.to, done.dropoff) < 0.75) {
        lastRead = null;
        priceStable.reset();
        await pause(800);
        if (step > 18) break;
        continue;
      }
      const read = JSON.stringify([opt.moto, opt.auto]);
      if (priceStable(read) && (opt.moto != null || opt.auto != null)) {
        const cents = service === 'auto' ? opt.auto : opt.moto;
        if (cents == null)
          return { status: 'sin_tarifa', message: `Uber no mostró envío en ${service} para esta ruta.`, timings: timer.done('leer precio') };
        return {
          status: 'ok',
          price_cents: cents,
          message: `Ruta Uber: ${done.pickup} → ${done.dropoff}` + (opt.notice ? ' · ' + opt.notice : ''),
          extra: { moto: opt.moto, auto: opt.auto, route: { from: done.pickup, to: done.dropoff } },
          timings: timer.done('leer precio')
        };
      }
      lastRead = read;
      expectMap = !mapReadable; // segunda lectura: por OCR solo si el mapa no se lee con uiautomator
      await pause(500);
      continue;
    }

    // 3) Inicio de Uber: pestaña "Envíos" y luego "Enviar".
    //    Primero con los textos de uiautomator / agente (ya leídos, 0 s); el OCR
    //    (~1,5 s) solo si no aparecen. Los nodos se convierten al formato del OCR.
    if (!lines && a) {
      const fromNodes = a
        .filter(n => n.text && ui.rect(n))
        .map(n => {
          const r = ui.rect(n);
          return { text: n.text, x: r[0], y: r[1], w: r[2] - r[0], h: r[3] - r[1] };
        });
      const has = re => fromNodes.some(l => re.test(ui.fold(l.text).trim()));
      if (has(/^enviar$/) || has(/^envios$/)) lines = fromNodes;
    }
    if (!lines) lines = (await readText(run)).lines;
    const f = l => ui.fold(l.text).trim();
    const enviar = lines.find(l => f(l) === 'enviar');
    if (enviar && lines.some(l => /entrega a pedido/.test(f(l)))) {
      if (!(await tapInUber(run, [enviar.x + 50, enviar.y + 12]))) return lostFocus();
      await pause(1000);
      continue;
    }
    const tab = lines.find(l => f(l) === 'envios' && l.y < 330);
    if (tab) {
      // Visto el 16/12/2026 a las 23:30: la pestaña Envíos solo mostraba
      // "¿Entregar en…?" sin "Entrega a pedido" (servicio no disponible a esa
      // hora). Antes se tocaba la pestaña sin fin (~140 s); ahora, 3 intentos.
      if (++tabTaps > 3)
        return {
          status: 'sin_tarifa',
          message: 'Uber Envíos no muestra la opción de entrega en este momento (¿fuera de horario?). No se cotizó.',
          timings: timer.done('buscar Envíos')
        };
      if (!(await tapInUber(run, [tab.x + Math.floor(tab.w / 2), tab.y + Math.floor(tab.h / 2)])))
        return lostFocus();
      await pause(1000);
      continue;
    }
    // Si esta pantalla solo se miró por OCR, probar con uiautomator antes de
    // decidir que es desconocida (p. ej. el editor de direcciones).
    if (skippedDump) continue;
    // Puede estar cargando (p. ej. recalculando la ruta): releer hasta 2 veces
    // antes de pulsar Atrás.
    if (++unknown <= 2) {
      await pause(400);
      continue;
    }
    unknown = 0;
    // Pantalla desconocida (p. ej. opciones de VIAJE): Atrás, máx. 3 veces, solo en Uber.
    if ((await ui.foregroundPackage(run)) !== PKG || backs >= 3)
      return { status: 'sin_tarifa', message: 'Pantalla de Uber no reconocida. Revisa el celular; no se cotizó.', timings: timer.done('reconocer') };
    backs++;
    await ui.back(run);
    await pause(1200);
  }
  return { status: 'sin_tarifa', message: 'Uber no mostró un precio estable. No se cotizó.', timings: timer.done('esperar precio') };
}

// ---------------------------------------------------------------------------
// 3. ENVÍO DIRECTO (preparar y, tras la confirmación final, "Confirmar entrega")
// ---------------------------------------------------------------------------
/*
 * Recorrido validado en el Samsung A72 el 25/12/2026:
 *   "Opciones de entrega" → fila Moto → "Siguiente" (order_selection_request_button)
 *   → "Revisa la entrega" (uiautomator): bloque de recogida (dirección, contacto,
 *     "Agrega instrucciones") y bloque de entrega (dirección, "Espera en la puerta",
 *     "Agrega instrucciones"), y el botón "Confirmar entrega • Bs N".
 *   → "Agrega instrucciones" abre un editor WEB que uiautomator no ve: se lee por OCR.
 *       Entrega:  "Contacto de entrega" (Nombre, +591 Número de teléfono),
 *                 "Agrega detalles para ayudar al repartidor…", "Guardar y continuar".
 *       Recogida: "Contacto de recolección" (la cuenta del usuario: no se toca),
 *                 "Agrega detalles…", "Guardar y continuar".
 * El método de pago es el que tenga la cuenta: no se cambia.
 * "Confirmar entrega" se pulsa SOLO en requestSend(), tras la confirmación final.
 */

const AFTER_EDIT = 900; // tras abrir o guardar el editor web
const AFTER_FIELD = 500; // tras tocar un campo del editor (aparece el teclado)
const CHUNK = 40; // caracteres por cada "input text" (textos largos se pierden)

/** Texto sin tildes ni espacios repetidos, apto para `input text` (o error). */
function adbText(text, label) {
  const s = String(text || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length > 500 || !/^[\x20-\x7e]+$/.test(s) || s.includes('%'))
    throw Error(`${label}: texto no compatible con el teclado ADB. Edítalo o escríbelo a mano.`);
  return s;
}

/** Teléfono boliviano de 8 dígitos (sin +591) o error. */
function bolivianPhone(phone) {
  const d = String(phone || '')
    .replace(/\D/g, '')
    .replace(/^591(?=\d{8}$)/, '');
  if (!/^[67]\d{7}$/.test(d)) throw Error('Teléfono del cliente no válido para Uber: ' + phone);
  return d;
}

/** ¿El texto mostrado (posiblemente cortado con "…") coincide con el escrito? */
function sameStart(shown, typed) {
  const s = ui.fold(String(shown || '')).replace(/(\.\.\.|…)$/, '').trim();
  const t = ui.fold(String(typed || '')).trim();
  if (!s || !t) return false;
  // Se comparan los primeros 30 caracteres: el OCR y la revisión pueden cortar el
  // texto largo, pero un texto mostrado más CORTO que eso (p. ej. uno anterior) no vale.
  const n = Math.min(t.length, 30);
  if (s.length < n) return false;
  return ui.similarity(s.slice(0, n), t.slice(0, n)) >= 0.8;
}

/** Nombre completo igual (tolerante a errores leves del OCR). */
function sameName(shown, typed) {
  const s = ui.fold(String(shown || '')).trim();
  const t = ui.fold(String(typed || '')).trim();
  return !!s && !!t && ui.similarity(s, t) >= 0.85;
}

/**
 * "Revisa la entrega" (uiautomator). Devuelve null si no es esa pantalla; si lo
 * es: { ok, pickup, dropoff, price, button, rows }. route = { from, to } de la
 * cotización, para ubicar cada bloque. ok = false si la ruta no coincide.
 */
function review(a, route) {
  if (!a || !ui.byText(a, /^revisa la entrega$/)) return null;
  const top = n => ui.rect(n)[1];
  const all = a.filter(n => n.text && ui.rect(n)).sort((x, y) => top(x) - top(y));
  const button = all.find(n => /^confirmar entrega/.test(ui.fold(n.text)));
  const priceNode =
    button && all.find(n => ocr.price(n.text) != null && Math.abs(top(n) - top(button)) < 25);
  // Filas de la ruta: columna izquierda, entre la cabecera y "Entrega en moto".
  const kind = all.find(n => /^entrega en (moto|auto)/.test(ui.fold(n.text)));
  const limit = kind ? top(kind) : 1000;
  const rows = all.filter(
    n => top(n) > 380 && top(n) < limit && ui.rect(n)[0] >= 140 && ui.rect(n)[0] <= 240
  );
  const out = {
    ok: false,
    price: priceNode ? ocr.price(priceNode.text) : null,
    button,
    rows: rows.map(n => n.text)
  };
  const iFrom = rows.findIndex(n => ui.similarity(n.text, route.from) >= 0.75);
  const iTo = rows.findIndex((n, i) => i > iFrom && ui.similarity(n.text, route.to) >= 0.75);
  if (iFrom < 0 || iTo < 0) return out;
  const block = (s, e) => ({
    address: rows[s].text,
    nodes: rows.slice(s + 1, e),
    lines: rows.slice(s + 1, e).map(n => n.text)
  });
  return { ...out, ok: true, pickup: block(iFrom, iTo), dropoff: block(iTo, rows.length) };
}

/**
 * Editor web de instrucciones leído por OCR. Devuelve null si no es el editor, o
 * { kind: 'dropoff' | 'pickup', name, phone, details, save } (líneas OCR).
 */
function webEditor(lines) {
  const f = l => ui.fold(l.text).trim();
  const contact = lines.find(l => /^contacto de (entrega|recolec)/.test(f(l)));
  if (!contact) return null;
  const kind = /entrega/.test(f(contact)) ? 'dropoff' : 'pickup';
  const save = lines.find(l => /^guardar y continuar/.test(f(l)));
  const instr = lines.find(l => /^instrucciones (para la entrega|de recolec)/.test(f(l)));
  const legal = lines.find(l => /^confirmo que tengo permiso/.test(f(l)));
  const byY = (x, y) => x.y - y.y;
  // Detalles: primera línea de la columna izquierda bajo las opciones de instrucciones.
  const details = instr
    ? lines
        .filter(
          l =>
            l.y > instr.y + 160 &&
            l.x < 200 &&
            (!legal || l.y < legal.y) &&
            (!save || l.y < save.y)
        )
        .sort(byY)[0] || null
    : null;
  const name =
    kind === 'dropoff'
      ? lines.filter(l => l.y > contact.y + 40 && l.y < contact.y + 150 && l.x < 300).sort(byY)[0] ||
        null
      : null;
  const phone =
    kind === 'dropoff' ? lines.find(l => /^\+?591/.test(l.text.replace(/\s/g, ''))) || null : null;
  return { kind, name, phone, details, save };
}

/** Dígitos del teléfono mostrado en el editor (sin el +591). */
const shownPhone = line =>
  line
    ? line.text
        .replace(/[Oo]/g, '0') // confusión típica del OCR
        .replace(/\D/g, '')
        .replace(/^591/, '')
    : '';

/** Centro de una línea OCR. */
const center = l => [l.x + Math.floor(l.w / 2), l.y + Math.floor(l.h / 2)];

/** Escribe por partes en el campo con foco (textos largos se pierden en un solo comando). */
async function typeChunks(run, quoteShell, text) {
  for (let i = 0; i < text.length; i += CHUNK)
    await run(['shell', 'input text ' + quoteShell(text.slice(i, i + CHUNK).replace(/ /g, '%s'))]);
}

/** Cierra el teclado con UN Atrás, solo si Android confirma que está visible. */
async function closeKeyboard(run, pause) {
  let visible = null;
  try {
    const { imeVisible } = require('../yango/yango-details.cjs');
    visible = imeVisible((await run(['shell', 'dumpsys', 'window', 'displays'])).toString());
  } catch (e) {
    if (e.code === 'INTERFERENCIA') throw e;
  }
  if (visible !== true) return false;
  await ui.back(run);
  await pause(400);
  return true;
}

/**
 * Rellena un editor web (entrega o recogida) y lo guarda. values =
 * { name?, phone?, details }. Cada campo se verifica por OCR y se reescribe una
 * vez si no quedó igual; si sigue mal, error sin guardar.
 */
async function fillEditor(ctx, kind, values) {
  const { run, quoteShell, pause, readText } = ctx;
  const read = async () => {
    if ((await ui.foregroundPackage(run)) !== PKG) throw Error('Uber dejó de estar en primer plano.');
    return webEditor((await readText(run)).lines);
  };
  let ed = await read();
  if (!ed || ed.kind !== kind) {
    await pause(AFTER_EDIT);
    ed = await read();
  }
  if (!ed || ed.kind !== kind)
    throw Error(`No se abrió el editor de ${kind === 'dropoff' ? 'entrega' : 'recogida'} de Uber.`);
  const fields = [
    ['name', 'nombre', v => sameName(ed.name?.text, v)],
    ['phone', 'teléfono', v => shownPhone(ed.phone) === v],
    ['details', 'instrucciones', v => sameStart(ed.details?.text, v)]
  ].filter(([k]) => values[k]);
  for (const [k, label, ok] of fields) {
    for (let attempt = 1; !ok(values[k]); attempt++) {
      if (attempt > 2) throw Error(`Uber: el campo ${label} no quedó igual al pedido.`);
      const line = ed[k];
      if (!line) throw Error(`Uber: no se encontró el campo ${label} en el editor.`);
      // Teléfono: tocar a la derecha del "+591" (a la izquierda está el selector de país).
      await ui.tapAt(run, k === 'phone' ? [line.x + line.w - 30, center(line)[1]] : center(line));
      await pause(AFTER_FIELD);
      await ui.clearFocused(run);
      await typeChunks(run, quoteShell, values[k]);
      await closeKeyboard(run, pause);
      ed = await read();
      // El cursor que parpadea al final del campo confunde al OCR (visto el
      // 25/12/2026: "70000000" leído como "70000004"): releer antes de reescribir.
      for (let r = 0; r < 2 && ed && !ok(values[k]); r++) {
        await pause(450);
        ed = await read();
      }
      if (!ed) throw Error('Uber cerró el editor mientras se escribía.');
    }
  }
  if (!ed.save) {
    await closeKeyboard(run, pause);
    ed = await read();
  }
  if (!ed?.save) throw Error('Uber: no se encontró "Guardar y continuar".');
  await ui.tapAt(run, center(ed.save));
  await pause(AFTER_EDIT);
}

/** ¿La revisión muestra el destinatario y los dos mensajes del pedido? */
function reviewMatches(rv, want) {
  const d = rv.dropoff.lines,
    p = rv.pickup.lines;
  const contact = d.find(t => t.includes('•'));
  return {
    name: !!contact && sameName(contact.split('•').pop(), want.name),
    delivery: d.some(t => sameStart(t, want.deliveryMsg)),
    pickup: p.some(t => sameStart(t, want.pickupMsg))
  };
}

/**
 * Prepara el envío en Uber SIN solicitarlo: elige el servicio, pulsa "Siguiente",
 * escribe nombre y teléfono del cliente y las instrucciones de entrega y de
 * recogida. Devuelve { price, route, timings } con el precio de "Confirmar entrega".
 *  - order = { route: {from, to}, service, name, phone, pickupMsg, deliveryMsg }
 * Lanza un error explicativo ante cualquier pantalla o dato que no coincida.
 */
async function prepareSend(
  { run, quoteShell, pause = ui.sleep, readText = ocr.screenText },
  order
) {
  const want = {
    name: adbText(order.name || 'Cliente', 'Nombre del cliente'),
    phone: bolivianPhone(order.phone),
    pickupMsg: adbText(order.pickupMsg, 'Mensaje de recogida'),
    deliveryMsg: adbText(order.deliveryMsg, 'Mensaje de entrega')
  };
  const route = order.route;
  if (!route?.from || !route?.to) throw Error('Falta la ruta de Uber. Cotiza Uber primero.');
  const service = order.service === 'auto' ? 'auto' : 'moto';
  const ctx = { run, quoteShell, pause, readText };
  const timer = createTimer();
  const fg = async () => {
    if ((await ui.foregroundPackage(run)) !== PKG)
      throw Error('Uber no está en primer plano. Abre Uber y cotiza de nuevo.');
  };

  // 1) "Opciones de entrega" → servicio → "Siguiente" (hasta ver "Revisa la entrega").
  let rv = null;
  let editorBacks = 0;
  for (let step = 0; step < 14 && !rv; step++) {
    await fg();
    const a = await ui.quickScreen(run, PKG, 4);
    rv = review(a, route);
    if (rv) break;
    // "Confirma el punto de partida" (visto el 25/12/2026 tras "Siguiente"): solo
    // fija el pin de recogida. Se continúa si la dirección es la de la ruta.
    const pin = a && ui.byText(a, /^confirma el punto de (partida|entrega|destino|recogida)/);
    if (pin) {
      const pickupPin = /partida|recogida/.test(ui.fold(pin.text));
      const want = pickupPin ? route.from : route.to;
      const shown = a.find(n => n.text && n !== pin && ui.similarity(n.text, want) >= 0.75);
      if (!shown) throw Error(`Uber pide confirmar un punto que no es el de la ruta (${pin.text}).`);
      const next = a.find(n => /^siguiente$/i.test((n.text || '').trim()));
      if (!next) throw Error('Uber: no se encontró "Siguiente" al confirmar el punto.');
      await ui.tap(run, next);
      timer.mark('confirmar punto');
      await pause(1200);
      continue;
    }
    // Editor web abierto (p. ej. de un intento anterior): Atrás lo cierra sin
    // guardar y vuelve a "Revisa la entrega".
    if (a && ui.byId(a, 'embedded_web_view').length && editorBacks < 2) {
      editorBacks++;
      await ui.back(run);
      await pause(AFTER_EDIT);
      continue;
    }
    const opt = optionsFromNodes(a);
    if (!opt) {
      await pause(500);
      continue;
    }
    if (ui.similarity(opt.from, route.from) < 0.75 || ui.similarity(opt.to, route.to) < 0.75)
      throw Error(`La ruta en Uber (${opt.from} → ${opt.to}) no es la cotizada. Cotiza de nuevo.`);
    const row = a.find(n => {
      const parts = (n['content-desc'] || '').split(',').map(p => ui.fold(p).trim());
      return ui.rect(n) && parts.includes(service);
    });
    if (!row) throw Error(`Uber no muestra ${service} en "Opciones de entrega".`);
    if (ui.fold(row['content-desc']).startsWith('seleccionaste')) {
      const next =
        ui.byId(a, 'order_selection_request_button')[0] || a.find(n => /^siguiente$/i.test(n.text || ''));
      if (!next) throw Error('Uber: no se encontró el botón "Siguiente".');
      await ui.tap(run, next);
      timer.mark('elegir ' + service);
      await pause(1200);
    } else {
      await ui.tap(run, row);
      await pause(700);
    }
  }
  if (!rv) throw Error('Uber no llegó a "Revisa la entrega".');
  if (!rv.ok)
    throw Error('La ruta de "Revisa la entrega" no es la cotizada: ' + rv.rows.slice(0, 4).join(' | '));

  // 2) Editor de entrega: nombre, teléfono e instrucciones (siempre: fija el teléfono).
  await ui.tap(run, rv.dropoff.nodes[rv.dropoff.nodes.length - 1] || rv.dropoff.nodes[0]);
  await pause(AFTER_EDIT);
  await fillEditor(ctx, 'dropoff', {
    name: want.name,
    phone: want.phone,
    details: want.deliveryMsg
  });
  timer.mark('datos de entrega');

  // 3) Editor de recogida: instrucciones (se omite si ya coinciden).
  rv = review(await ui.screen(run, PKG), route);
  if (!rv?.ok) throw Error('Uber no volvió a "Revisa la entrega" tras guardar la entrega.');
  if (!reviewMatches(rv, want).pickup) {
    await ui.tap(run, rv.pickup.nodes[rv.pickup.nodes.length - 1]);
    await pause(AFTER_EDIT);
    await fillEditor(ctx, 'pickup', { details: want.pickupMsg });
    timer.mark('instrucciones de recogida');
    rv = review(await ui.screen(run, PKG), route);
  }

  // 4) Verificación final en "Revisa la entrega".
  if (!rv?.ok) throw Error('Uber no volvió a "Revisa la entrega".');
  const m = reviewMatches(rv, want);
  const missing = [!m.name && 'nombre', !m.delivery && 'mensaje de entrega', !m.pickup && 'mensaje de recogida'].filter(Boolean);
  if (missing.length) throw Error('Uber: no quedó igual: ' + missing.join(', ') + '.');
  if (rv.price == null || !rv.button) throw Error('Uber: no se leyó el precio de "Confirmar entrega".');
  return { price: rv.price, route: { from: rv.pickup.address, to: rv.dropoff.address }, timings: timer.done('verificar') };
}

/**
 * Pulsa "Confirmar entrega" UNA vez, solo si "Revisa la entrega" muestra la misma
 * ruta, destinatario, mensajes y el precio exacto que confirmó el operador.
 * Devuelve { tapped: true, left, after, xml }. Un error con e.tapped = true
 * significa que el botón SÍ se pulsó (resultado desconocido: no repetir).
 */
async function requestSend({ run, pause = ui.sleep }, order) {
  const want = {
    name: adbText(order.name || 'Cliente', 'Nombre del cliente'),
    pickupMsg: adbText(order.pickupMsg, 'Mensaje de recogida'),
    deliveryMsg: adbText(order.deliveryMsg, 'Mensaje de entrega')
  };
  if ((await ui.foregroundPackage(run)) !== PKG) throw Error('Uber no está en primer plano. No se pulsó nada.');
  const rv = review(await ui.screen(run, PKG), order.route);
  if (!rv) throw Error('Uber no está en "Revisa la entrega". No se pulsó nada.');
  if (!rv.ok) throw Error('La ruta de Uber cambió. No se pulsó nada.');
  const m = reviewMatches(rv, want);
  if (!m.name || !m.delivery || !m.pickup)
    throw Error('Destinatario o mensajes de Uber no coinciden. No se pulsó nada.');
  if (rv.price !== order.expected)
    throw Error(
      `El precio de Uber cambió (Bs ${(rv.price / 100).toFixed(2)}). No se pulsó nada; vuelve a confirmar.`
    );
  if (!rv.button) throw Error('Uber: no se encontró "Confirmar entrega". No se pulsó nada.');
  await ui.tap(run, rv.button);
  // Desde aquí el botón YA se pulsó: nunca se repite.
  try {
    await pause(2500);
    const { dumpXml, nodes } = require('../yango/yango-ui.cjs');
    const xml = await dumpXml(run).catch(() => '');
    const a = xml ? nodes(xml, PKG) : [];
    const after = a.map(n => n.text || n['content-desc']).filter(Boolean).slice(0, 30);
    return { tapped: true, left: !review(a, order.route), after, xml };
  } catch (e) {
    e.tapped = true;
    throw e;
  }
}

/** Enlace oficial de Uber (abre VIAJES, no envíos; se conserva solo como referencia). */
function deepLink([fromLat, fromLon, toLat, toLon]) {
  return (
    'https://m.uber.com/ul/?action=setPickup' +
    `&pickup[latitude]=${fromLat}&pickup[longitude]=${fromLon}` +
    `&dropoff[latitude]=${toLat}&dropoff[longitude]=${toLon}`
  );
}

const provider = {
  id: 'uber',
  name: 'Uber',
  service: 'Entrega a pedido (moto y auto)',
  services: ['moto', 'auto'],
  channel: 'android',
  priceType: 'real',
  enabled: true,
  canPrepare: false,
  validation:
    'Validado en Samsung A72: cotización por coordenadas (16/12/2026, uiautomator desde 25/12/2026) y recorrido de envío hasta "Confirmar entrega" (25/12/2026).',
  quote
};

module.exports = {
  provider,
  deepLink,
  editor,
  options,
  optionsFromNodes,
  review,
  webEditor,
  prepareSend,
  requestSend,
  resolved,
  PKG
};
