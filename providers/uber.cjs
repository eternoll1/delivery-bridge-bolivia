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

const ui = require('../android-ui.cjs');
const ocr = require('../ocr.cjs');
const { createTimer } = require('../yango-ui.cjs');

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
  const waits = {};
  let unknown = 0; // lecturas seguidas sin pantalla reconocida
  let tabTaps = 0; // veces que se tocó la pestaña Envíos sin ver "Enviar"
  const lostFocus = () => ({
    status: 'sin_tarifa',
    message: 'Uber dejó de estar en primer plano (¿alguien usa el celular?). No se cotizó.',
    timings: timer.done('reconocer')
  });
  for (let step = 0; step < 26 * factor; step++) {
    // 1) ¿Editor de direcciones? (legible con uiautomator, con límite de 4 s)
    // Con el agente (run.fastReads) el árbol del mapa SÍ se puede leer (no
    // espera a que se quede quieto): se intenta siempre y el OCR queda de respaldo.
    const skippedDump = expectMap && !run.fastReads;
    const a = skippedDump ? null : await ui.quickScreen(run, PKG, 4);
    expectMap = false;
    const ed = editor(a);
    if (ed) {
      unknown = 0;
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
        if (!(await tapInUber(run, opt.tap))) return lostFocus();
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
      expectMap = true; // segunda lectura de precios: directo por OCR
      await pause(500);
      continue;
    }

    // 3) Inicio de Uber: pestaña "Envíos" y luego "Enviar".
    if (!lines) lines = (await readText(run)).lines;
    const f = l => ui.fold(l.text).trim();
    const enviar = lines.find(l => f(l) === 'enviar');
    if (enviar && lines.some(l => /entrega a pedido/.test(f(l)))) {
      if (!(await tapInUber(run, [enviar.x + 50, enviar.y + 12]))) return lostFocus();
      await pause(1500);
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
      await pause(1500);
      continue;
    }
    // Si esta pantalla solo se miró por OCR, probar con uiautomator antes de
    // decidir que es desconocida (p. ej. el editor de direcciones).
    if (skippedDump) continue;
    // Puede estar cargando (p. ej. recalculando la ruta): releer hasta 2 veces
    // antes de pulsar Atrás.
    if (++unknown <= 2 * factor) {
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
    'Validado en Samsung A72 (2026-12-16): Envíos → Enviar, búsqueda por coordenadas, precios Moto/Auto leídos por OCR.',
  quote
};

module.exports = { provider, deepLink, editor, options, optionsFromNodes, resolved, PKG };
