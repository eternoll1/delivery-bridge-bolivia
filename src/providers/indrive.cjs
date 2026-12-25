'use strict';
/**
 * ============================================================================
 *  ADAPTADOR inDrive — ENTREGAS (providers/indrive.cjs)
 * ============================================================================
 *  Investigado en Samsung A72 (16/12/2026), inDrive 5.197.0
 *  (sinet.startup.inDriver):
 *   - inDrive NO acepta coordenadas: ni enlace con coordenadas ni búsqueda
 *     ("-17.785,-63.17" → "No hay resultados" o "Calle 17", que es incorrecto).
 *   - SÍ encuentra la dirección que Yango resolvió desde las coordenadas
 *     ("Avenida Brasil 60", "Curuyuqui 3"). Por eso inDrive se cotiza DESPUÉS
 *     de Yango, con las direcciones de origen y destino que mostró Yango.
 *   - La búsqueda devuelve la misma dirección en otras ciudades (423 km,
 *     552 km): se elige la coincidencia EXACTA más cercana y a menos de 25 km.
 *   - Caso real (16/12/2026): "Agustín Saavedra 464" solo existía en inDrive
 *     en MONTERO (50,9 km); con un límite de 60 km se cotizó Bs 53,9, un
 *     precio falso. Ahora: límite 25 km y el destino debe estar en la MISMA
 *     ciudad que el origen (texto entre paréntesis en "Detalles").
 *   - v0.4.2: si no hay coincidencia exacta se busca también sin el primer
 *     nombre ("Saavedra 464") y se aceptan candidatos PARECIDOS ("A.
 *     Saavedra 464"), pero solo si el mapa lo confirma: el rumbo de los
 *     marcadores A→B en pantalla debe coincidir (±20°) con el rumbo real
 *     entre las coordenadas del pedido. Si no coincide se prueba el siguiente
 *     candidato (máx. 3); si no se puede verificar, NO se cotiza.
 *   - El precio que muestra es "desde Bs10,4" debajo de "Ofrece tu precio":
 *     es un precio MÍNIMO SUGERIDO (inDrive negocia; el repartidor puede
 *     ofertar otro). Por eso su tipo de precio es "sugerido", no "real".
 *   - Entregas no separa moto / auto antes de ofertar: solo se usa en el
 *     flujo de moto.
 *   - La pantalla se lee con el Delivery Agent (o uiautomator), por identificadores estables.
 *
 *  Recorrido (pantallas reconocidas):
 *    menú → "Entregas" → "Entrega con repartidor" (campos De / A)
 *    → "Introduce tu ruta" (buscador) → "Detalles de la solicitud" (precio)
 *  Cotizar NUNCA toca "Ofrece tu precio". Enviar (sección 4) escribe el
 *  teléfono del destinatario y el comentario, y pulsa "Ofrece tu precio" UNA
 *  vez, solo tras la confirmación explícita del operador en el panel.
 * ============================================================================
 */

const ui = require('../android/android-ui.cjs');
const { createTimer, dumpXml, nodes } = require('../yango/yango-ui.cjs');
const { imeVisible, visibleTexts } = require('../yango/yango-details.cjs');

const PKG = 'sinet.startup.inDriver';
/** Distancia máxima (desde el celular) para aceptar una dirección encontrada. */
const MAX_KM = 25;

/** Ciudad entre paréntesis: "Curuyuqui 3 (Santa Cruz de la Sierra)" → "santa cruz de la sierra". */
/**
 * Esperas después de cada acción (ms). Son cortas a propósito: cada lectura de
 * pantalla (uiautomator) ya tarda ~3 s en el A72 y espera a que la pantalla
 * quede quieta, así que funciona como espera. Medido el 16/12/2026: con las
 * esperas anteriores (900–1500 ms) la cotización tardaba ~40 s en frío.
 */
const AFTER_TAP = 300; // tras tocar (cambio de pantalla)
const AFTER_TYPE = 500; // tras escribir (llegan los resultados del buscador)
const RETRY = 300; // antes de releer la misma pantalla
const SEARCH_MS = 8000; // tiempo mínimo que se espera a los resultados del buscador (red lenta)
const RETYPE_MS = 4000; // espera antes de volver a escribir si el campo no muestra la búsqueda
const ROUTE_SETTLE_MS = 2500; // espera mínima con la ruta correcta antes de leer el precio
const STALE_WAIT_MS = 5000; // si el precio sigue igual al de la recogida anterior, forzar el recálculo

/**
 * Localidad de trabajo. inDrive muestra bajo cada resultado su zona ("Norte",
 * "Centro") o su localidad ("Cotoca", "Montero"). Caso real (17/12/2026): al
 * buscar "Busch 433" eligió "Germán Busch 433 · Cotoca" (13,8 km) y se quedó
 * tocándolo. Los resultados de OTRA localidad se descartan.
 */
const CITY = ui.fold(process.env.YANGO_CIUDAD || 'Santa Cruz de la Sierra');
/** Localidades vecinas de Santa Cruz que tienen calles con los mismos nombres. */
const OTHER_TOWNS = [
  'montero',
  'cotoca',
  'warnes',
  'la guardia',
  'el torno',
  'porongo',
  'portachuelo',
  'okinawa',
  'mineros',
  'pailon',
  'samaipata',
  'buena vista',
  'yapacani',
  'san julian'
];
/** ¿El subtítulo del resultado es otra localidad (no la de trabajo)? */
const otherTown = sub => {
  const t = ui.fold(sub || '').trim();
  return (
    !!t &&
    !t.includes(CITY) &&
    OTHER_TOWNS.some(x => t === x || t.startsWith(x + ' ') || t.endsWith(' ' + x))
  );
};

const cityOf = text =>
  ui.fold((String(text).match(/\(([^)]+)\)\s*$/) || [])[1] || '').trim() || null;

// ---------------------------------------------------------------------------
// 1. RECONOCER LA PANTALLA
// ---------------------------------------------------------------------------

/** "desde Bs10,4" → 1040 centavos (o null). */
function priceFrom(text) {
  const m = ui.fold(text).match(/^desde\s*bs\.?\s*(\d{1,4})(?:[.,](\d{1,2}))?$/);
  return m ? Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, '0')) : 0) : null;
}

/**
 * Resultados del buscador: [{ node, text, km }]. La distancia está en otro
 * nodo de la misma fila (se empareja por altura).
 */
function searchItems(a) {
  const dists = ui.byId(a, 'autocomplete_list_item_distance_text');
  return ui.byId(a, 'autocomplete_list_item_text').map(node => {
    const r = ui.rect(node);
    const cy = r ? (r[1] + r[3]) / 2 : -1;
    const d = dists.find(x => {
      const q = ui.rect(x);
      return q && Math.abs((q[1] + q[3]) / 2 - cy) < 60;
    });
    // Subtítulo: el texto sin id que empieza justo debajo del título, alineado a la izquierda.
    const sub = r
      ? a.find(n => {
          const q = ui.rect(n);
          return (
            n !== node &&
            n.text &&
            !n['resource-id'] &&
            q &&
            q[0] === r[0] &&
            Math.abs(q[1] - r[3]) < 10
          );
        })
      : null;
    return {
      node,
      text: node.text,
      km: d ? ui.distanceKm(d.text) : null,
      sub: sub ? sub.text : null
    };
  });
}

/**
 * Elige el resultado que corresponde a la dirección buscada: misma dirección
 * (ver android-ui addressKey) y la más cercana, a menos de MAX_KM.
 */
function chooseItem(items, target) {
  return (
    items
      .filter(i => ui.sameAddress(i.text, target) && i.km != null && i.km <= MAX_KM)
      .sort((a, b) => a.km - b.km)[0] || null
  );
}

// ---------------------------------------------------------------------------
// 1b. DIRECCIONES AMBIGUAS: CANDIDATOS "PARECIDOS" Y VARIANTES DE BÚSQUEDA
// ---------------------------------------------------------------------------
//  Caso real: Yango llama "Agustín Saavedra, 464" a una calle que inDrive
//  conoce como "A. Saavedra 464"; buscando el nombre completo, inDrive solo
//  encuentra la de Montero. Solución: buscar también sin el primer nombre
//  ("Saavedra 464") y aceptar candidatos PARECIDOS, pero SOLO si después se
//  verifican en el mapa (ver 1c). Un candidato parecido sin verificar nunca
//  se cotiza.

/** Palabras de la clave de dirección (ver android-ui addressKey). */
const words = s => ui.addressKey(s).split(' ').filter(Boolean);

/**
 * ¿El resultado se parece a la dirección buscada?
 *  - mismos números (la altura "464" es obligatoria),
 *  - cada palabra del resultado está en la buscada, o es su inicial
 *    ("a" ↔ "agustin"). "Z. Saavedra" NO se parece a "Agustín Saavedra".
 *  - el resultado puede omitir palabras ("Saavedra 464").
 */
function looseAddress(item, target) {
  const wi = words(item),
    wt = words(target);
  const nums = w => w.filter(x => /^\d/.test(x)).join(' ');
  if (!nums(wt) || nums(wi) !== nums(wt)) return false;
  const names = wi.filter(x => !/^\d/.test(x));
  if (!names.length) return false;
  return names.every(x => wt.includes(x) || (x.length === 1 && wt.some(t => t[0] === x)));
}

/**
 * Candidatos ordenados: primero las coincidencias exactas, después las
 * parecidas; dentro de cada grupo, la más cercana. Siempre a menos de MAX_KM
 * y sin los que ya se descartaron (`skip`: textos rechazados en el mapa).
 */
function candidates(items, target, skip = []) {
  return items
    .filter(i => i.km != null && i.km <= MAX_KM && !skip.includes(i.text) && !otherTown(i.sub))
    .map(i => ({ ...i, exact: ui.sameAddress(i.text, target) }))
    .filter(i => i.exact || looseAddress(i.text, target))
    .sort((a, b) => b.exact - a.exact || a.km - b.km);
}

/**
 * Textos a escribir en el buscador, en orden: el nombre completo y, si la
 * calle tiene más de una palabra, sin la primera ("Agustín Saavedra 464" →
 * "Saavedra 464").
 */
function queries(target) {
  const clean = String(target).replace(/,/g, ' ').replace(/\s+/g, ' ').trim();
  const w = words(target);
  const names = w.filter(x => !/^\d/.test(x));
  const list = [clean];
  if (names.length >= 2) list.push(w.slice(w.indexOf(names[1])).join(' '));
  return list;
}

// ---------------------------------------------------------------------------
// 1c. VERIFICACIÓN EN EL MAPA (rumbo A → B)
// ---------------------------------------------------------------------------
//  En "Detalles de la solicitud" inDrive dibuja los marcadores de origen (A)
//  y destino (B). El mapa está orientado al norte, así que el ángulo de la
//  flecha A→B en la pantalla debe coincidir con el rumbo real entre las
//  coordenadas del pedido. Si difiere más de BEARING_TOLERANCE, la dirección
//  elegida es otra calle con el mismo nombre.

/** Diferencia máxima aceptada entre rumbos, en grados. */
const BEARING_TOLERANCE = 20;
/** Por debajo de esta distancia el rumbo no es fiable: no se verifica. */
const MIN_CHECK_M = 300;

/** Centros de los marcadores A y B (o null si no están en pantalla). */
function markers(a) {
  const find = re => a.find(n => re.test(n['content-desc'] || ''));
  const A = find(/PointAPassenger$/),
    B = find(/PointBPassenger$/);
  const center = n => (ui.mid(n) || []).map(Number);
  const pa = A && center(A),
    pb = B && center(B);
  return pa?.length === 2 && pb?.length === 2 ? { a: pa, b: pb } : null;
}

/** Rumbo en la pantalla de p a q (0° = arriba/norte, 90° = derecha/este). */
function screenBearing(p, q) {
  return ((Math.atan2(q[0] - p[0], -(q[1] - p[1])) * 180) / Math.PI + 360) % 360;
}

/** Rumbo y distancia reales entre dos puntos [lat, lon] (aprox. plana, válida en ciudad). */
function geoVector(from, to) {
  const latMid = (((from[0] + to[0]) / 2) * Math.PI) / 180;
  const east = (to[1] - from[1]) * Math.cos(latMid) * 111320;
  const north = (to[0] - from[0]) * 110574;
  return {
    bearing: ((Math.atan2(east, north) * 180) / Math.PI + 360) % 360,
    meters: Math.hypot(east, north)
  };
}

/** Diferencia entre dos ángulos, de 0 a 180°. */
const angleDiff = (x, y) => Math.abs(((x - y + 540) % 360) - 180);

/**
 * Compara la ruta dibujada con las coordenadas del pedido
 * (coords = [latOrigen, lonOrigen, latDestino, lonDestino]).
 * Devuelve { ok: true|false|null, diff, screen, real }; ok = null cuando no se
 * puede verificar (sin marcadores, sin coordenadas o ruta muy corta).
 */
function routeCheck(a, coords) {
  const m = markers(a);
  if (
    !m ||
    !Array.isArray(coords) ||
    coords.length < 4 ||
    coords.some(c => !Number.isFinite(Number(c)))
  )
    return { ok: null };
  const c = coords.map(Number);
  const real = geoVector([c[0], c[1]], [c[2], c[3]]);
  if (real.meters < MIN_CHECK_M) return { ok: null };
  const screen = screenBearing(m.a, m.b);
  const diff = angleDiff(screen, real.bearing);
  return {
    ok: diff <= BEARING_TOLERANCE,
    diff: Math.round(diff),
    screen: Math.round(screen),
    real: Math.round(real.bearing)
  };
}

/**
 * Clasifica la pantalla actual de inDrive:
 *  - ruta:     buscador "Introduce tu ruta" (campos De y A)
 *  - detalles: "Detalles de la solicitud" con lugar de recogida/entrega y precio
 *  - inicio:   "Entrega con repartidor" (aún sin destino)
 *  - menu:     pantalla principal con el servicio "Entregas"
 *  - desconocida
 */
function classify(a) {
  const dep = ui.byId(a, 'autocomplete_departure_field')[0];
  const dest = ui.byId(a, 'autocomplete_destination_field')[0];
  if (dep && dest) return { kind: 'ruta', dep, dest, items: searchItems(a) };
  const places = ui
    .byId(a, 'order_form_fields_edit_text_building')
    .sort((x, y) => ui.rect(x)[1] - ui.rect(y)[1]);
  if (ui.byText(a, /^detalles de la solicitud$/) && places.length >= 2) {
    const p = a.map(n => priceFrom(n.text)).find(v => v != null) ?? null;
    return { kind: 'detalles', pickup: places[0], dropoff: places[1], price: p, nodes: a };
  }
  if (ui.byText(a, /^entrega con repartidor$/)) {
    // Campos "De" y "A". La descripción es "De" / "A" si están vacíos y
    // "De Curuyuqui 3" / "A Avenida Brasil 60" si ya tienen dirección
    // (inDrive recuerda la última ruta).
    const field = word =>
      ui
        .byId(a, 'form_input_text_middle')
        .find(n => new RegExp('^' + word + '(\\s|$)').test(ui.fold(n['content-desc'])));
    return { kind: 'inicio', from: field('de'), to: field('a') };
  }
  // Servicios (Viaje, Moto, Entregas…): aparece tras abrir el enlace geo:.
  const tariffs = ui.byId(a, 'sbs_tariff_title');
  if (tariffs.length)
    return {
      kind: 'servicios',
      // Solo si se ve entero: un título recortado al borde de la lista no responde al toque.
      entregas:
        tariffs.find(n => {
          const r = ui.rect(n);
          return /^entregas$/.test(ui.fold(n.text)) && r && r[3] - r[1] >= 30;
        }) || null
    };
  const courier = ui.byId(a, 'widget_services_grid_item_courier')[0];
  if (courier) return { kind: 'menu', courier };
  return { kind: 'desconocida' };
}

// ---------------------------------------------------------------------------
// 2. COTIZAR
// ---------------------------------------------------------------------------

/**
 * Cotiza una entrega en inDrive.
 *  - order.route = { from, to }: direcciones que mostró Yango para la ruta
 *    (compare() las pasa automáticamente después de cotizar Yango).
 * Devuelve { status, price_cents, message, extra: { route }, timings }.
 */
async function quote({ run, quoteShell, pause = ui.sleep }, order) {
  const from = order.route?.from,
    to = order.route?.to;
  // La recogida siempre se busca por texto; la entrega no hace falta si hay coordenadas.
  if (!from || (!to && !geoLink(order.coords)))
    return {
      status: 'sin_datos',
      message:
        'inDrive no acepta coordenadas: necesita las direcciones que resolvió Yango (cotiza Yango primero).'
    };
  const timer = createTimer();
  // Entrega por COORDENADAS (validado el 17/12/2026 en inDrive 5.197.0): el
  // enlace geo:lat,lon abre inDrive con el destino ya puesto en ese punto
  // exacto, sin buscar ni escribir la dirección. Luego basta tocar "Entregas".
  // La recogida queda en la ubicación del celular y se corrige con el buscador.
  const geo = geoLink(order.coords);
  const openGeo = () =>
    run([
      'shell',
      'am',
      'start',
      '-W',
      '-a',
      'android.intent.action.VIEW',
      '-d',
      quoteShell(geo),
      '-p',
      PKG
    ]);
  if (geo) await openGeo();
  else await ui.launch(run, PKG);
  await pause(1200);
  timer.mark(geo ? 'abrir inDrive con el destino' : 'abrir inDrive');
  // geoDrop: el destino es el del enlace geo: (no hace falta buscarlo). Solo se
  // da por hecho al ver la pantalla de servicios que abre el enlace. Caso real
  // (17/12/2026): con inDrive en el buscador, el enlace llevó al menú SIN
  // destino; se reintenta (máx. 2) y, si no, se busca la entrega por texto.
  let geoDrop = false,
    geoPending = !!geo,
    geoTries = 1;
  let swipes = 0, // desplazamientos de la lista de servicios buscando "Entregas"
    entregasTaps = 0; // toques a "Entregas" sin salir de la pantalla de servicios
  // Último resultado tocado: si se toca dos veces sin avanzar, se descarta.
  let lastPick = null;
  // ¿Ya se aprendió esta recogida? Empezar por la búsqueda que funcionó.
  const learned = learnedPickups.get(ui.addressKey(from)) || null;
  let keyboardBacks = 0, // Atrás usados para cerrar el teclado (máx. 2)
    noMarkers = 0; // lecturas de "Detalles" sin los marcadores A/B del mapa

  const target = { pickup: from, dropoff: to };
  // Estado por campo (pickup / dropoff):
  const chosen = { pickup: null, dropoff: null }; // { text, exact } del resultado tocado
  const rejected = { pickup: [], dropoff: [] }; // textos descartados por el mapa
  const qi = { pickup: 0, dropoff: 0 }; // variante de búsqueda en uso (ver queries)
  const tried = { pickup: 1, dropoff: 1 }; // variantes ya probadas por campo
  const secondRound = { pickup: false, dropoff: false }; // ¿ya se repitió la búsqueda?
  if (learned) qi.pickup = learned.query; // empezar por la búsqueda que ya funcionó
  // Precio VIEJO: el que mostraba "Detalles" con otra recogida (p. ej. la
  // ubicación del celular). Caso real (17/12/2026, con el agente): se leyó
  // Bs 19,90 de la recogida anterior en vez de Bs 8,90; inDrive tarda unos
  // segundos en recalcular. Ver ROUTE_SETTLE_MS y STALE_WAIT_MS.
  let stalePrice = null,
    routeOkSince = 0, // desde cuándo "Detalles" muestra la ruta correcta
    reselected = false; // ya se volvió a elegir la recogida para forzar el recálculo
  const waits = {}; // lecturas sin resultado válido, por campo
  const typedAt = {}; // cuándo se escribió la búsqueda, por campo
  let backs = 0,
    // Precio estable: 2 lecturas iguales (ADB) o 1,5 s igual (agente).
    priceStable = ui.stability(run),
    // Con el agente las lecturas son ~10 veces más rápidas: más lecturas.
    factor = ui.readFactor(run),
    mismatches = 0, // lecturas seguidas con el rumbo equivocado
    retries = 0, // candidatos descartados en total
    noPrice = 0, // lecturas de "Detalles" correctos sin precio
    unknown = 0, // lecturas seguidas de una pantalla no reconocida
    typedFor = null; // campo en el que ya se escribió la búsqueda

  /** ¿El texto de "Detalles" corresponde a lo elegido (o a lo buscado)? */
  const matches = (text, field) =>
    ui.sameAddress(text, target[field]) ||
    (chosen[field] && ui.sameAddress(text, chosen[field].text));

  for (let step = 0; step < 30 * factor; step++) {
    let a;
    try {
      a = await ui.screen(run, PKG);
    } catch (e) {
      if (e.code === 'INTERFERENCIA') throw e; // uso manual: no reintentar
      await pause(500);
      continue;
    }
    const s = classify(a);
    if (s.kind !== 'desconocida') unknown = 0;
    if (s.kind !== 'ruta') lastPick = null; // la pantalla avanzó: el último toque sí respondió
    if (geoPending && s.kind === 'servicios') {
      geoPending = false;
      geoDrop = true; // el enlace aplicó el destino
    } else if (geoPending && s.kind !== 'desconocida') {
      if (geoTries < 2 || !to) {
        // Cerrar el buscador (si está abierto) y volver a enviar el enlace.
        const close = s.kind === 'ruta' && ui.byId(a, 'autocomplete_close_button')[0];
        if (close) {
          await ui.tap(run, close);
          await pause(AFTER_TAP);
        }
        if (geoTries >= 3)
          return {
            status: 'sin_tarifa',
            message: 'inDrive no aceptó el destino por coordenadas. No se cotizó.',
            timings: timer.done('abrir con destino')
          };
        geoTries++;
        await openGeo();
        timer.mark('reenviar enlace geo');
        await pause(1200);
        continue;
      }
      geoPending = false; // seguir con la búsqueda por texto de la entrega
      timer.mark('enlace geo sin efecto: búsqueda por texto');
    }

    // --- Detalles: ¿origen y destino correctos? → verificar mapa → leer precio.
    if (s.kind === 'detalles') {
      const pickOk = matches(s.pickup.text, 'pickup');
      const dropOk = geoDrop || matches(s.dropoff.text, 'dropoff');
      if (!pickOk || !dropOk) {
        if (s.price != null) stalePrice = s.price;
        routeOkSince = 0;
        await ui.tap(run, pickOk ? s.dropoff : s.pickup);
        typedFor = null;
        await pause(AFTER_TAP);
        continue;
      }
      // Origen y destino en ciudades distintas: la dirección elegida no es la del pedido.
      const c1 = cityOf(s.pickup.text),
        c2 = cityOf(s.dropoff.text);
      // (Con el destino por coordenadas no aplica: el paréntesis es la ZONA,
      // p. ej. "(Centro)", y la verificación del mapa ya cubre el caso.)
      if (!geoDrop && c1 && c2 && c1 !== c2) {
        // Puede venir de una cotización anterior: se vuelve a buscar el destino
        // (el buscador ya descarta lo que está a más de MAX_KM, como Montero).
        if (retries >= 3)
          return {
            status: 'sin_tarifa',
            message: `inDrive ubicó la dirección en otra ciudad (${s.dropoff.text}). No se cotizó.`,
            timings: timer.done('verificar ruta')
          };
        chosen.dropoff = null;
        retries++;
        priceStable.reset();
        await ui.tap(run, s.dropoff);
        typedFor = null;
        timer.mark('descartar otra ciudad');
        await pause(AFTER_TAP);
        continue;
      }

      // Tras elegir la recogida, inDrive pone el foco en "Teléfono del
      // remitente" y abre el teclado: la hoja sube y TAPA el mapa (no se ven
      // los marcadores A/B). Se cierra con UN Atrás, solo si hay un campo con
      // foco y Android confirma que el teclado está visible (si hay dudas, no).
      if (
        keyboardBacks < 2 &&
        s.nodes.some(n => n.focused === 'true' && /EditText/.test(n.class || ''))
      ) {
        let visible = null;
        try {
          visible = imeVisible((await run(['shell', 'dumpsys', 'window', 'displays'])).toString());
        } catch (e) {
          if (e.code === 'INTERFERENCIA') throw e;
        }
        if (visible === true) {
          keyboardBacks++;
          await ui.back(run);
          timer.mark('cerrar teclado');
          await pause(AFTER_TAP);
          continue;
        }
      }
      // Verificación en el mapa: el rumbo A→B debe coincidir con las coordenadas.
      const check = routeCheck(s.nodes, order.coords);
      const loose = ['pickup', 'dropoff'].filter(f => chosen[f] && !chosen[f].exact);
      if (check.ok === false) {
        // Dos lecturas seguidas (el mapa puede estar moviéndose) antes de decidir.
        if (++mismatches < 2 * factor) {
          await pause(RETRY);
          continue;
        }
        // Con el destino por coordenadas, si el mapa no coincide la culpable es la recogida.
        const field = loose.includes('dropoff')
          ? 'dropoff'
          : loose[0] || (geoDrop && chosen.pickup ? 'pickup' : null);
        if (!field || retries >= 3)
          return {
            status: 'sin_tarifa',
            message: `La ruta que dibuja inDrive no coincide con las coordenadas del pedido (rumbo ${check.screen}° en pantalla vs ${check.real}° real). No se cotizó.`,
            timings: timer.done('verificar mapa')
          };
        // Descartar ese candidato y volver a buscar el campo.
        rejected[field].push(chosen[field].text);
        chosen[field] = null;
        retries++;
        mismatches = 0;
        priceStable.reset();
        await ui.tap(run, field === 'pickup' ? s.pickup : s.dropoff);
        typedFor = null;
        timer.mark('descartar candidato');
        await pause(AFTER_TAP);
        continue;
      }
      mismatches = 0;
      // Un candidato "parecido" sin poder verificarlo en el mapa no se cotiza.
      // Antes se espera un poco: el mapa tarda en dibujar los marcadores.
      // Con la entrega fijada por coordenadas (geo:), una recogida parecida se
      // acepta sin mapa si está en la ciudad de trabajo: mismo número, mismas
      // palabras (looseAddress) y no es otra localidad. Con la hoja de
      // "Detalles" expandida, el mapa deja los marcadores bajo la barra de
      // estado y no siempre se pueden leer (visto el 17/12/2026).
      const cityOk =
        geoDrop &&
        loose.length === 1 &&
        loose[0] === 'pickup' &&
        ui.fold(chosen.pickup.sub || '').includes(CITY);
      if (check.ok === null && loose.length && !cityOk && ++noMarkers < 4 * factor) {
        await pause(RETRY * 2);
        continue;
      }
      if (check.ok === null && loose.length && !cityOk)
        return {
          status: 'sin_tarifa',
          message: `inDrive solo encontró una dirección parecida (${loose.map(f => chosen[f].text).join(', ')}) y no se pudo verificar en el mapa. No se cotizó.`,
          timings: timer.done('verificar mapa')
        };

      // Ruta correcta: dar tiempo a que inDrive recalcule. Un precio igual al
      // de la recogida anterior se acepta solo tras STALE_WAIT_MS (puede
      // coincidir de verdad, pero normalmente es el viejo).
      if (!routeOkSince) routeOkSince = Date.now();
      const settled = Date.now() - routeOkSince;
      // ¿Parece el precio viejo? (±10 %; caso real: Bs 20,60 → 20,80 sin recalcular
      // durante más de 40 s, cuando el precio de la ruta era Bs 8,90).
      const looksStale =
        stalePrice != null &&
        s.price != null &&
        Math.abs(s.price - stalePrice) <= Math.max(100, stalePrice * 0.1);
      if (looksStale && settled >= STALE_WAIT_MS && !reselected) {
        // Forzar el recálculo: volver a elegir la recogida (una sola vez).
        reselected = true;
        routeOkSince = 0;
        priceStable.reset();
        await ui.tap(run, s.pickup);
        typedFor = null;
        lastPick = null;
        timer.mark('forzar recálculo del precio');
        await pause(AFTER_TAP);
        continue;
      }
      const fresh =
        settled >= ROUTE_SETTLE_MS && (!looksStale || (reselected && settled >= STALE_WAIT_MS));
      if (s.price != null && fresh && priceStable([s.price, s.pickup.text, s.dropoff.text])) {
        const route = { from: s.pickup.text, to: s.dropoff.text };
        // Aprender la recogida solo si la ruta se verificó en el mapa o fue exacta.
        if (chosen.pickup && (check.ok || chosen.pickup.exact || cityOk))
          learnPickup(ui.addressKey(from), { query: qi.pickup, text: chosen.pickup.text });
        const verified = check.ok
          ? ` Ruta verificada en el mapa (diferencia de rumbo ${check.diff}°).`
          : cityOk && check.ok === null
            ? ` Entrega por coordenadas; recogida parecida verificada por número y ciudad (${chosen.pickup.sub}).`
            : '';
        // Sigue igual al precio de la recogida anterior aun después de volver a
        // elegirla: puede ser real (p. ej. el celular está en la sucursal), pero se avisa.
        const warn = looksStale
          ? ' ATENCIÓN: igual al precio con la recogida anterior; verifícalo en la app antes de elegirlo.'
          : '';
        return {
          status: 'ok',
          price_cents: s.price,
          message: `Precio mínimo sugerido ("desde"); el repartidor puede ofertar otro. Ruta inDrive: ${route.from} → ${route.to}.${verified}${warn}`,
          extra: { route, check },
          timings: timer.done('leer precio')
        };
      }
      // Hay rutas en las que inDrive no muestra "desde Bs…" (visto el
      // 16/12/2026 en Curuyuqui → Avenida Brasil 60): no esperar en vano.
      if (s.price == null && ++noPrice >= 6 * factor)
        return {
          status: 'sin_tarifa',
          message:
            'inDrive no mostró precio sugerido para esta ruta (la ruta sí es correcta). No se cotizó.',
          timings: timer.done('esperar precio')
        };
      await pause(RETRY);
      continue;
    }

    // --- Buscador: escribir la dirección en el campo con foco y elegir el resultado.
    if (s.kind === 'ruta') {
      let field =
        s.dep.focused === 'true' ? 'pickup' : s.dest.focused === 'true' ? 'dropoff' : null;
      // Con el destino por coordenadas solo se busca la recogida.
      if (geoDrop && field === 'dropoff') field = null;
      if (!field) {
        await ui.tap(run, geoDrop ? s.dep : s.dest);
        await pause(AFTER_TAP);
        continue;
      }
      const node = field === 'pickup' ? s.dep : s.dest;
      // Recogida aprendida y visible entre los resultados (recientes): tocarla
      // sin escribir. Vale solo si sigue dentro de MAX_KM y en la localidad.
      if (
        field === 'pickup' &&
        learned &&
        !chosen.pickup &&
        !rejected.pickup.includes(learned.text)
      ) {
        const seen = s.items.find(
          i => i.text === learned.text && i.km != null && i.km <= MAX_KM && !otherTown(i.sub)
        );
        if (seen) {
          await ui.tap(run, seen.node);
          chosen.pickup = {
            text: seen.text,
            exact: ui.sameAddress(seen.text, target.pickup),
            sub: seen.sub
          };
          lastPick = { field, text: seen.text, n: 0 };
          timer.mark('elegir recogida aprendida');
          await pause(AFTER_TAP);
          continue;
        }
      }
      const variants = queries(target[field]);
      // ¿El campo YA tiene una de nuestras búsquedas (p. ej. de la cotización
      // anterior) y hay un candidato válido? Usarlo sin volver a escribir.
      if (typedFor !== field) {
        const shown = variants.findIndex(v => ui.addressKey(v) === ui.addressKey(node.text));
        if (shown >= 0 && candidates(s.items, target[field], rejected[field]).length) {
          qi[field] = shown;
          typedFor = field;
          typedAt[field] = Date.now();
          waits[field] = 0;
        }
      }
      const query = variants[qi[field]];
      // Recién escrito: el campo puede tardar en mostrar el texto (lecturas
      // rápidas del agente). No reescribir antes de RETYPE_MS (caso real:
      // "busch 6" se escribió 3 veces seguidas con 1,5 s).
      if (
        typedFor === field &&
        !fieldShows(node.text, query) &&
        Date.now() - typedAt[field] < RETYPE_MS
      ) {
        await pause(RETRY);
        continue;
      }
      if (typedFor !== field || !fieldShows(node.text, query)) {
        await ui.clearFocused(run);
        await ui.typeText(run, quoteShell, query);
        typedFor = field;
        waits[field] = 0;
        typedAt[field] = Date.now();
        timer.mark('escribir dirección');
        await pause(AFTER_TYPE);
        continue;
      }
      let pick = candidates(s.items, target[field], rejected[field])[0];
      // ¿Ya se tocó este mismo resultado y la pantalla no avanzó? (caso real:
      // 20 toques seguidos al mismo punto). Al segundo intento se descarta.
      if (pick && lastPick?.field === field && lastPick.text === pick.text && ++lastPick.n >= 2) {
        rejected[field].push(pick.text);
        lastPick = null;
        timer.mark('descartar resultado que no responde');
        pick = candidates(s.items, target[field], rejected[field])[0];
      }
      if (!pick) {
        // Dar tiempo a que lleguen los resultados (3 lecturas); luego probar
        // la siguiente variante de búsqueda; si no quedan, rendirse.
        //  Si ya hay resultados y ninguno sirve, no hace falta esperar más.
        waits[field] = (waits[field] || 0) + 1;
        // Además, al menos SEARCH_MS desde que se escribió: con el agente las
        // lecturas son rápidas y la búsqueda de inDrive puede tardar más.
        if (
          waits[field] >= (s.items.length ? 2 : 3) * factor &&
          Date.now() - (typedAt[field] || 0) >= SEARCH_MS
        ) {
          // Se prueban TODAS las variantes, aunque se haya empezado por la
          // aprendida (caso real 17/12/2026: "Busch 6" sin resultados en 8 s
          // y se rindió sin probar la búsqueda completa).
          tried[field]++;
          if (tried[field] <= variants.length) {
            qi[field] = (qi[field] + 1) % variants.length;
            typedFor = null;
            continue;
          }
          // Segunda vuelta (una sola): la búsqueda de inDrive a veces no
          // responde a la primera escritura (caso real 17/12/2026: "Busch 6"
          // sin resultados en 8 s; escrita de nuevo a mano, sí los mostró).
          if (!secondRound[field]) {
            secondRound[field] = true;
            tried[field] = 1;
            qi[field] = field === 'pickup' && learned ? learned.query : 0;
            typedFor = null;
            timer.mark('segunda vuelta de búsqueda');
            continue;
          }
          const why = rejected[field].length
            ? `ninguna dirección parecida a "${target[field]}" coincidió con las coordenadas en el mapa (descartadas: ${rejected[field].join(', ')})`
            : `no encontró "${target[field]}" a menos de ${MAX_KM} km`;
          // Lo que sí mostró el buscador (para el registro) y cerrar el
          // buscador: inDrive no queda "colgado" con el teclado abierto.
          const seen = s.items
            .slice(0, 4)
            .map(
              i =>
                `${i.text}${i.sub ? ' · ' + i.sub : ''}${i.km != null ? ' · ' + i.km + ' km' : ''}`
            )
            .join('; ');
          const close = ui.byId(a, 'autocomplete_close_button')[0];
          if (close) await ui.tap(run, close).catch(() => {});
          return {
            status: 'sin_tarifa',
            message:
              `inDrive: ${why}. No se cotizó.` + (seen ? ` Resultados vistos: ${seen}.` : ''),
            timings: timer.done('buscar dirección')
          };
        }
        await pause(RETRY);
        continue;
      }
      await ui.tap(run, pick.node);
      if (lastPick?.field !== field || lastPick.text !== pick.text)
        lastPick = { field, text: pick.text, n: 0 };
      chosen[field] = { text: pick.text, exact: pick.exact, sub: pick.sub };
      timer.mark('elegir dirección');
      typedFor = null;
      await pause(AFTER_TAP);
      continue;
    }

    // --- Inicio ("Entrega con repartidor"): primero el ORIGEN si no es el del
    //     pedido (así no hay que volver a buscarlo desde "Detalles"); si ya lo
    //     es, el destino.
    if (s.kind === 'inicio' && (s.from || s.to)) {
      const fromOk = s.from && matches(s.from.text, 'pickup');
      await ui.tap(run, !fromOk && s.from ? s.from : s.to || s.from);
      await pause(AFTER_TAP);
      continue;
    }
    // --- Servicios (tras el enlace geo:): tocar "Entregas"; si no se ve,
    //     desplazar la lista hacia arriba (máx. 3 veces). Nunca otro servicio.
    if (s.kind === 'servicios') {
      if (s.entregas && entregasTaps < 2) {
        entregasTaps++;
        await ui.tap(run, s.entregas);
        timer.mark('elegir Entregas');
        await pause(AFTER_TAP);
        continue;
      }
      entregasTaps = 0;
      if (++swipes > 3)
        return {
          status: 'sin_tarifa',
          message: 'inDrive no mostró el servicio "Entregas". No se cotizó.',
          timings: timer.done('buscar Entregas')
        };
      await run(['shell', 'input', 'swipe', '540', '1900', '540', '1300', '300']);
      await pause(AFTER_TAP);
      continue;
    }
    if (s.kind === 'menu') {
      await ui.tap(run, s.courier);
      await pause(AFTER_TAP);
      continue;
    }
    // Pantalla desconocida: puede estar cargando (recién abierta). Releer hasta
    // 2 veces antes de volver atrás; luego atrás como máximo 3 veces, solo
    // dentro de inDrive.
    if (++unknown <= 2 * factor) {
      await pause(RETRY);
      continue;
    }
    unknown = 0;
    if ((await ui.foregroundPackage(run)) !== PKG || backs >= 3)
      return {
        status: 'sin_tarifa',
        message: 'Pantalla de inDrive no reconocida. Revisa el celular; no se cotizó.',
        timings: timer.done('reconocer pantalla')
      };
    backs++;
    await ui.back(run);
    await pause(AFTER_TAP);
  }
  return {
    status: 'sin_tarifa',
    message: 'inDrive no mostró un precio estable. No se cotizó.',
    timings: timer.done('esperar precio')
  };
}

/** ¿El campo muestra la búsqueda escrita? (inDrive puede añadir espacios o mayúsculas). */
const fieldShows = (text, query) => {
  const t = ui.addressKey(text || ''),
    q = ui.addressKey(query);
  return !!q && (t === q || t.includes(q));
};

/**
 * Recogidas aprendidas (en memoria, mientras corre el servidor). La recogida
 * suele ser la sucursal, la misma en muchos pedidos. Cuando inDrive cotiza con
 * la ruta VERIFICADA, se recuerda qué búsqueda funcionó y qué resultado se
 * eligió: la próxima vez se toca directo si aparece entre los recientes, o se
 * escribe de una vez la búsqueda buena.
 *   clave: dirección de Yango (addressKey) → { query: índice de queries(), text }
 */
const learnedPickups = new Map();
let learnedFile = null; // archivo donde se guardan (lo indica el servidor)

/**
 * Guarda las recogidas aprendidas en un archivo JSON para no olvidarlas al
 * reiniciar el servidor. Solo contiene direcciones de SUCURSALES (recogida),
 * nunca datos de clientes. El servidor lo pone en D:\YangoBridge\database\.
 */
function useLearnedFile(file) {
  learnedFile = file;
  try {
    const data = JSON.parse(require('fs').readFileSync(file, 'utf8'));
    for (const [k, v] of Object.entries(data))
      if (Number.isInteger(v?.query) && typeof v.text === 'string') learnedPickups.set(k, v);
  } catch {} // sin archivo todavía: se crea al aprender la primera
}

/** Recuerda una recogida verificada y la guarda en el archivo (si hay). */
function learnPickup(key, value) {
  learnedPickups.set(key, value);
  if (!learnedFile) return;
  try {
    require('fs').writeFileSync(
      learnedFile,
      JSON.stringify(Object.fromEntries(learnedPickups), null, 2)
    );
  } catch {}
}

/**
 * Enlace geo: del DESTINO del pedido (coords = [latO, lonO, latD, lonD]) o
 * null si las coordenadas no son válidas.
 */
function geoLink(coords) {
  if (!Array.isArray(coords) || coords.length < 4) return null;
  const [lat, lon] = [Number(coords[2]), Number(coords[3])];
  if (!Number.isFinite(lat) || !Number.isFinite(lon) || Math.abs(lat) > 90 || Math.abs(lon) > 180)
    return null;
  return `geo:${lat},${lon}`;
}

// ---------------------------------------------------------------------------
// 4. ENVIAR — SOLO con confirmación explícita del operador en el panel
// ---------------------------------------------------------------------------
//  Paso A (fillDetails): en "Detalles de la solicitud" ya cotizada, escribir el
//    teléfono del DESTINATARIO (cliente) y el comentario para el repartidor.
//    No toca el teléfono del remitente ni el método de pago.
//  Paso B (requestOffer): tras confirmar el precio en el panel, pulsar UNA vez
//    "Ofrece tu precio". La pantalla siguiente AÚN NO está validada: se guarda
//    tal cual (diagnóstico) y se deja al operador; no se toca nada más.

/** Solo los dígitos de un texto. */
const digits = s => String(s || '').replace(/\D/g, '');

/**
 * Teléfono boliviano de 8 dígitos (6xxxxxxx o 7xxxxxxx) a partir del del
 * pedido, con o sin +591. Devuelve null si no es válido.
 */
function localPhone(phone) {
  let d = digits(phone);
  if (d.length === 11 && d.startsWith('591')) d = d.slice(3);
  return /^[67]\d{7}$/.test(d) ? d : null;
}

/**
 * Comentario apto para inDrive: ASCII (sin tildes), espacios simples y máx.
 * 200 caracteres (límite del campo), cortado en una palabra si hace falta.
 */
function commentFor(text) {
  let s = String(text || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/[^\x20-\x7e]/g, ' ')
    .replace(/%/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (s.length > 200)
    s = s
      .slice(0, 200)
      .replace(/\s+\S*$/, '')
      .trim();
  return s;
}

/**
 * Lee el formulario "Detalles de la solicitud" con sus campos de envío:
 *  sender / recipient: teléfonos (el primero va con la recogida, el segundo
 *  con la entrega); comment: comentario; button: "Ofrece tu precio".
 * Devuelve null si la pantalla no es Detalles.
 */
function sendForm(a) {
  const s = classify(a);
  if (s.kind !== 'detalles') return null;
  const top = n => ui.rect(n)?.[1] ?? NaN;
  const phones = ui.byId(a, 'ui_phone_compact_layout_edit_text').sort((x, y) => top(x) - top(y));
  const recipient = phones.filter(n => top(n) > top(s.dropoff));
  const sender = phones.filter(n => top(n) > top(s.pickup) && top(n) < top(s.dropoff));
  const comments = ui.byId(a, 'order_form_fields_edit_text_order_description');
  const comment = comments.length === 1 ? comments[0] : null;
  // El texto vacío del comentario es el marcador "Comentarios para el repartidor…".
  const commentText =
    comment && !/^comentarios para el repartidor/.test(ui.fold(comment.text)) ? comment.text : '';
  const label = a.filter(n => ui.fold(n.text) === 'ofrece tu precio');
  // El botón real es el Button que contiene el texto; si no, el propio texto.
  const lr = label.length === 1 ? ui.rect(label[0]) : null;
  const box =
    lr &&
    a.find(n => {
      const r = ui.rect(n);
      return (
        /Button/.test(n.class || '') &&
        r &&
        r[0] <= lr[0] &&
        r[1] <= lr[1] &&
        r[2] >= lr[2] &&
        r[3] >= lr[3]
      );
    });
  return {
    pickup: s.pickup,
    dropoff: s.dropoff,
    price: s.price,
    sender: sender.length === 1 ? sender[0] : null,
    recipient: recipient.length >= 1 ? recipient[0] : null,
    comment,
    commentText,
    button: box || (label.length === 1 ? label[0] : null),
    nodes: a
  };
}

/** ¿La ruta del formulario es la misma que se cotizó ({ from, to })? */
const sameRoute = (f, route) =>
  !!route && f.pickup.text === route.from && f.dropoff.text === route.to;

/**
 * Lectura de inDrive para enviar: { xml, a, f } (f = sendForm o null).
 */
async function readSend(run) {
  const xml = await dumpXml(run);
  const a = nodes(xml, PKG);
  return { xml, a, f: sendForm(a) };
}

/** Cierra el teclado con UN Atrás, solo si Android confirma que está visible. */
async function closeKeyboard(run, pause) {
  let visible = null;
  try {
    visible = imeVisible((await run(['shell', 'dumpsys', 'window', 'displays'])).toString());
  } catch (e) {
    if (e.code === 'INTERFERENCIA') throw e;
  }
  if (visible !== true) return false;
  await ui.back(run);
  await pause(AFTER_TAP + 300);
  return true;
}

/**
 * Paso A: escribe el teléfono del destinatario y el comentario en Detalles.
 *  - route: { from, to } de la última cotización inDrive (debe coincidir).
 *  - phone: teléfono del cliente; comment: mensaje de entrega.
 * Si inDrive no está en Detalles, lo trae al frente una vez (sin reiniciar).
 * Nunca sobrescribe un campo que ya tenga OTRO texto. No pulsa ningún botón
 * de envío. Devuelve { price, phone, comment, route }.
 */
async function fillDetails({ run, quoteShell, pause = ui.sleep }, { route, phone, comment }) {
  const want = localPhone(phone);
  if (!want)
    throw Error('Teléfono del cliente no válido para inDrive (8 dígitos). No se escribió nada.');
  const text = commentFor(comment);
  let s = await readSend(run);
  if (!s.f) {
    await ui.launch(run, PKG);
    await pause(1500);
    s = await readSend(run);
  }
  if (!s.f) throw Error('inDrive no está en "Detalles de la solicitud". Vuelve a cotizar inDrive.');
  if (!sameRoute(s.f, route))
    throw Error(
      'La ruta en inDrive no es la cotizada (' +
        s.f.pickup.text +
        ' → ' +
        s.f.dropoff.text +
        '). Vuelve a cotizar.'
    );

  // --- Teléfono del destinatario ------------------------------------------
  const phoneOk = f => f.recipient && digits(f.recipient.text).endsWith(want);
  if (!phoneOk(s.f)) {
    if (!s.f.recipient) throw Error('No se encontró el teléfono del destinatario en inDrive.');
    const extra = digits(s.f.recipient.text).replace(/^591/, '');
    if (extra)
      throw Error('El teléfono del destinatario ya tiene otro número. No se sobrescribió.');
    await ui.tap(run, s.f.recipient);
    await pause(AFTER_TAP + 300);
    s = await readSend(run);
    if (!s.f?.recipient || s.f.recipient.focused !== 'true')
      throw Error('No se pudo enfocar el teléfono del destinatario. Complétalo en el celular.');
    await ui.typeText(run, quoteShell, want);
    await pause(AFTER_TYPE);
    s = await readSend(run);
    if (!s.f || !phoneOk(s.f))
      throw Error('El teléfono del destinatario no quedó escrito. Revísalo en el celular.');
  }

  // --- Comentario para el repartidor --------------------------------------
  if (text && s.f.commentText !== text) {
    if (s.f.commentText) throw Error('El comentario ya tiene otro texto. No se sobrescribió.');
    // Con el teclado abierto el comentario puede quedar tapado: cerrarlo antes.
    if (await closeKeyboard(run, pause)) s = await readSend(run);
    if (!s.f?.comment) throw Error('No se encontró el campo de comentario en inDrive.');
    await ui.tap(run, s.f.comment);
    await pause(AFTER_TAP + 300);
    s = await readSend(run);
    if (!s.f?.comment || s.f.comment.focused !== 'true')
      throw Error('No se pudo enfocar el comentario. Complétalo en el celular.');
    await ui.typeText(run, quoteShell, text);
    await pause(AFTER_TYPE);
    s = await readSend(run);
    if (!s.f || s.f.commentText !== text)
      throw Error('El comentario no quedó escrito igual. Revísalo en el celular.');
  }

  // --- Verificación final (teclado cerrado, todo en su sitio) -------------
  if (await closeKeyboard(run, pause)) s = await readSend(run);
  if (!s.f || !sameRoute(s.f, route) || !phoneOk(s.f) || (text && s.f.commentText !== text))
    throw Error('El formulario de inDrive cambió al cerrar el teclado. Revísalo en el celular.');
  if (s.f.price == null || !s.f.button)
    throw Error('No se ve el precio ni el botón "Ofrece tu precio".');
  return { price: s.f.price, phone: want, comment: text, route };
}

/**
 * Paso B: pulsa UNA vez "Ofrece tu precio" tras la confirmación del operador.
 * Exige la misma ruta, teléfono, comentario y precio (expected) que se
 * confirmaron. La pantalla siguiente no se interpreta (aún sin validar):
 * se devuelve { after: textos visibles, xml, left: true si dejó Detalles }.
 */
async function requestOffer({ run, pause = ui.sleep }, { route, phone, comment, expected }) {
  const want = localPhone(phone),
    text = commentFor(comment);
  let s = await readSend(run);
  if (s.f && (await closeKeyboard(run, pause))) s = await readSend(run);
  if (!s.f) throw Error('inDrive ya no está en "Detalles de la solicitud". No se pulsó nada.');
  if (!sameRoute(s.f, route)) throw Error('La ruta en inDrive cambió. No se pulsó nada.');
  if (!want || !digits(s.f.recipient?.text).endsWith(want))
    throw Error('Falta el teléfono del destinatario. No se pulsó nada.');
  if (text && s.f.commentText !== text) throw Error('El comentario cambió. No se pulsó nada.');
  if (s.f.price !== expected)
    throw Error(
      `El precio cambió (Bs ${((s.f.price ?? 0) / 100).toFixed(2)}). No se pulsó nada; vuelve a confirmar.`
    );
  if (!s.f.button) throw Error('No se ve "Ofrece tu precio". No se pulsó nada.');
  await ui.tap(run, s.f.button);
  const at = new Date().toISOString();
  let last = null;
  for (let i = 0; i < 8; i++) {
    await pause(700);
    try {
      last = await readSend(run);
    } catch (e) {
      if (e.code === 'INTERFERENCIA') throw e;
      continue;
    }
    if (!last.f) break;
  }
  return {
    at,
    price: s.f.price,
    left: !!last && !last.f,
    after: last ? visibleTexts(last.a) : [],
    xml: last?.xml || null
  };
}

const provider = {
  id: 'indrive',
  name: 'inDrive',
  service: 'Entregas (precio sugerido)',
  services: ['moto'], // Entregas no separa moto/auto antes de ofertar
  channel: 'android',
  priceType: 'sugerido',
  enabled: true,
  // canPrepare se refiere al formulario de Yango; inDrive se prepara con
  // fillDetails / requestOffer (sección 4) desde /api/orders/indrive-fill y request.
  canPrepare: false,
  validation:
    'Validado en Samsung A72 (2026-12-16): Entregas encuentra las direcciones de Yango; precio "desde" (mínimo sugerido, negociable).',
  quote
};

module.exports = {
  provider,
  fillDetails,
  requestOffer,
  sendForm,
  localPhone,
  commentFor,
  classify,
  chooseItem,
  searchItems,
  priceFrom,
  cityOf,
  looseAddress,
  candidates,
  queries,
  geoLink,
  otherTown,
  learnedPickups,
  useLearnedFile,
  fieldShows,
  markers,
  screenBearing,
  geoVector,
  routeCheck,
  PKG,
  MAX_KM
};
