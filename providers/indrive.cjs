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
 *   - La pantalla se lee con uiautomator (identificadores estables).
 *
 *  Recorrido (pantallas reconocidas):
 *    menú → "Entregas" → "Entrega con repartidor" (campos De / A)
 *    → "Introduce tu ruta" (buscador) → "Detalles de la solicitud" (precio)
 *  NUNCA se toca "Ofrece tu precio" ni ningún botón de enviar la solicitud.
 *  Tampoco se escriben teléfonos ni comentarios.
 * ============================================================================
 */

const ui = require('../android-ui.cjs');
const { createTimer } = require('../yango-ui.cjs');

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
const SEARCH_MS = 5000; // tiempo mínimo que se espera a los resultados del buscador

const cityOf = text => ui.fold((String(text).match(/\(([^)]+)\)\s*$/) || [])[1] || '').trim() || null;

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
    return { node, text: node.text, km: d ? ui.distanceKm(d.text) : null };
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
    .filter(i => i.km != null && i.km <= MAX_KM && !skip.includes(i.text))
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
  if (!m || !Array.isArray(coords) || coords.length < 4 || coords.some(c => !Number.isFinite(Number(c))))
    return { ok: null };
  const c = coords.map(Number);
  const real = geoVector([c[0], c[1]], [c[2], c[3]]);
  if (real.meters < MIN_CHECK_M) return { ok: null };
  const screen = screenBearing(m.a, m.b);
  const diff = angleDiff(screen, real.bearing);
  return { ok: diff <= BEARING_TOLERANCE, diff: Math.round(diff), screen: Math.round(screen), real: Math.round(real.bearing) };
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
      ui.byId(a, 'form_input_text_middle').find(n => new RegExp('^' + word + '(\\s|$)').test(ui.fold(n['content-desc'])));
    return { kind: 'inicio', from: field('de'), to: field('a') };
  }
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
  if (!from || !to)
    return {
      status: 'sin_datos',
      message: 'inDrive no acepta coordenadas: necesita las direcciones que resolvió Yango (cotiza Yango primero).'
    };
  const timer = createTimer();
  await ui.launch(run, PKG);
  await pause(1200);
  timer.mark('abrir inDrive');

  const target = { pickup: from, dropoff: to };
  // Estado por campo (pickup / dropoff):
  const chosen = { pickup: null, dropoff: null }; // { text, exact } del resultado tocado
  const rejected = { pickup: [], dropoff: [] }; // textos descartados por el mapa
  const qi = { pickup: 0, dropoff: 0 }; // variante de búsqueda en uso (ver queries)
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
    ui.sameAddress(text, target[field]) || (chosen[field] && ui.sameAddress(text, chosen[field].text));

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

    // --- Detalles: ¿origen y destino correctos? → verificar mapa → leer precio.
    if (s.kind === 'detalles') {
      const pickOk = matches(s.pickup.text, 'pickup');
      const dropOk = matches(s.dropoff.text, 'dropoff');
      if (!pickOk || !dropOk) {
        await ui.tap(run, pickOk ? s.dropoff : s.pickup);
        typedFor = null;
        await pause(AFTER_TAP);
        continue;
      }
      // Origen y destino en ciudades distintas: la dirección elegida no es la del pedido.
      const c1 = cityOf(s.pickup.text),
        c2 = cityOf(s.dropoff.text);
      if (c1 && c2 && c1 !== c2) {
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

      // Verificación en el mapa: el rumbo A→B debe coincidir con las coordenadas.
      const check = routeCheck(s.nodes, order.coords);
      const loose = ['pickup', 'dropoff'].filter(f => chosen[f] && !chosen[f].exact);
      if (check.ok === false) {
        // Dos lecturas seguidas (el mapa puede estar moviéndose) antes de decidir.
        if (++mismatches < 2 * factor) {
          await pause(RETRY);
          continue;
        }
        const field = loose.includes('dropoff') ? 'dropoff' : loose[0];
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
      if (check.ok === null && loose.length)
        return {
          status: 'sin_tarifa',
          message: `inDrive solo encontró una dirección parecida (${loose.map(f => chosen[f].text).join(', ')}) y no se pudo verificar en el mapa. No se cotizó.`,
          timings: timer.done('verificar mapa')
        };

      if (s.price != null && priceStable([s.price, s.pickup.text, s.dropoff.text])) {
        const route = { from: s.pickup.text, to: s.dropoff.text };
        const verified = check.ok ? ` Ruta verificada en el mapa (diferencia de rumbo ${check.diff}°).` : '';
        return {
          status: 'ok',
          price_cents: s.price,
          message: `Precio mínimo sugerido ("desde"); el repartidor puede ofertar otro. Ruta inDrive: ${route.from} → ${route.to}.${verified}`,
          extra: { route, check },
          timings: timer.done('leer precio')
        };
      }
      // Hay rutas en las que inDrive no muestra "desde Bs…" (visto el
      // 16/12/2026 en Curuyuqui → Avenida Brasil 60): no esperar en vano.
      if (s.price == null && ++noPrice >= 6 * factor)
        return {
          status: 'sin_tarifa',
          message: 'inDrive no mostró precio sugerido para esta ruta (la ruta sí es correcta). No se cotizó.',
          timings: timer.done('esperar precio')
        };
      await pause(RETRY);
      continue;
    }

    // --- Buscador: escribir la dirección en el campo con foco y elegir el resultado.
    if (s.kind === 'ruta') {
      const field = s.dep.focused === 'true' ? 'pickup' : s.dest.focused === 'true' ? 'dropoff' : null;
      if (!field) {
        await ui.tap(run, s.dest);
        await pause(AFTER_TAP);
        continue;
      }
      const node = field === 'pickup' ? s.dep : s.dest;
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
      // rápidas del agente). No reescribir antes de 1,5 s.
      if (typedFor === field && ui.addressKey(node.text) !== ui.addressKey(query) && Date.now() - typedAt[field] < 1500) {
        await pause(RETRY);
        continue;
      }
      if (typedFor !== field || ui.addressKey(node.text) !== ui.addressKey(query)) {
        await ui.clearFocused(run);
        await ui.typeText(run, quoteShell, query);
        typedFor = field;
        waits[field] = 0;
        typedAt[field] = Date.now();
        timer.mark('escribir dirección');
        await pause(AFTER_TYPE);
        continue;
      }
      const pick = candidates(s.items, target[field], rejected[field])[0];
      if (!pick) {
        // Dar tiempo a que lleguen los resultados (3 lecturas); luego probar
        // la siguiente variante de búsqueda; si no quedan, rendirse.
        //  Si ya hay resultados y ninguno sirve, no hace falta esperar más.
        waits[field] = (waits[field] || 0) + 1;
        // Además, al menos SEARCH_MS desde que se escribió: con el agente las
        // lecturas son rápidas y la búsqueda de inDrive puede tardar más.
        if (waits[field] >= (s.items.length ? 2 : 3) * factor && Date.now() - (typedAt[field] || 0) >= SEARCH_MS) {
          if (qi[field] + 1 < variants.length) {
            qi[field]++;
            typedFor = null;
            continue;
          }
          const why = rejected[field].length
            ? `ninguna dirección parecida a "${target[field]}" coincidió con las coordenadas en el mapa (descartadas: ${rejected[field].join(', ')})`
            : `no encontró "${target[field]}" a menos de ${MAX_KM} km`;
          return {
            status: 'sin_tarifa',
            message: `inDrive: ${why}. No se cotizó.`,
            timings: timer.done('buscar dirección')
          };
        }
        await pause(RETRY);
        continue;
      }
      await ui.tap(run, pick.node);
      chosen[field] = { text: pick.text, exact: pick.exact };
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

const provider = {
  id: 'indrive',
  name: 'inDrive',
  service: 'Entregas (precio sugerido)',
  services: ['moto'], // Entregas no separa moto/auto antes de ofertar
  channel: 'android',
  priceType: 'sugerido',
  enabled: true,
  canPrepare: false,
  validation:
    'Validado en Samsung A72 (2026-12-16): Entregas encuentra las direcciones de Yango; precio "desde" (mínimo sugerido, negociable).',
  quote
};

module.exports = {
  provider,
  classify,
  chooseItem,
  searchItems,
  priceFrom,
  cityOf,
  looseAddress,
  candidates,
  queries,
  markers,
  screenBearing,
  geoVector,
  routeCheck,
  PKG,
  MAX_KM
};
