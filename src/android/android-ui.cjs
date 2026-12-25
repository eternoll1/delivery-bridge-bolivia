'use strict';
/**
 * ============================================================================
 *  AYUDAS COMUNES PARA AUTOMATIZAR APPS ANDROID (android-ui.cjs)
 * ============================================================================
 *  Funciones que usan los adaptadores de Uber e inDrive (providers/):
 *   - leer la pantalla (uiautomator) de UNA app concreta
 *   - tocar, escribir y borrar texto
 *   - abrir una app y saber cuál está en primer plano
 *   - comparar direcciones escritas de forma distinta
 *     ("Calle Curuyuqui 3" = "Curuyuqui 3 (Santa Cruz de la Sierra)")
 *
 *  Nada de esto pulsa botones de pedir, ofertar ni pagar: cada adaptador
 *  decide qué toca y lo documenta.
 * ============================================================================
 */

const { dumpXml, nodes, fold, foregroundPackage } = require('../yango/yango-ui.cjs');

const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 1. LECTURA DE PANTALLA
// ---------------------------------------------------------------------------

/** Nodos de la app pkg en pantalla. Lanza error si uiautomator no responde. */
async function screen(run, pkg) {
  return nodes(await dumpXml(run), pkg);
}

/**
 * Igual que screen(), pero devuelve null si uiautomator no puede leer la
 * pantalla (por ejemplo Uber con el mapa animado: "could not get idle state").
 */
async function tryScreen(run, pkg) {
  try {
    return await screen(run, pkg);
  } catch (e) {
    if (e.code === 'INTERFERENCIA') throw e; // uso manual: no reintentar
    return null;
  }
}

/**
 * Lectura RÁPIDA con límite de tiempo, para apps con mapas animados (Uber).
 * uiautomator espera a que la pantalla "se quede quieta"; si nunca ocurre,
 * tarda ~11 s en rendirse y el respaldo otros ~11 s (medido: 23 s). Aquí se
 * usa el comando timeout de Android: si en `secs` segundos no hay XML, se
 * corta y se devuelve null (medido: 4,2 s; no deja procesos colgados).
 */
async function quickScreen(run, pkg, secs = 4) {
  try {
    const out = (await run(['exec-out', 'timeout', String(secs), 'uiautomator', 'dump', '/dev/tty'])).toString('utf8');
    const start = out.indexOf('<?xml') >= 0 ? out.indexOf('<?xml') : out.indexOf('<hierarchy');
    const end = out.lastIndexOf('</hierarchy>');
    if (start < 0 || end <= start) return null;
    return nodes(out.slice(start, end + '</hierarchy>'.length), pkg);
  } catch (e) {
    if (e.code === 'INTERFERENCIA') throw e; // uso manual: no reintentar
    return null;
  }
}

/** Rectángulo [x1, y1, x2, y2] de un nodo (o null). */
function rect(n) {
  const m = n?.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  return m ? m.slice(1).map(Number) : null;
}

/** Centro de un nodo como [x, y] en texto (para `input tap`). */
function mid(n) {
  const r = rect(n);
  if (!r || r[2] <= r[0] || r[3] <= r[1]) return null;
  return [String(Math.floor((r[0] + r[2]) / 2)), String(Math.floor((r[1] + r[3]) / 2))];
}

/**
 * Nodos cuyo resource-id es "<paquete>:id/<id>" o solo "<id>".
 * (inDrive, desde una actualización del 16/12/2026, publica algunos
 * identificadores sin el prefijo del paquete: "widget_services_grid_item_courier".)
 */
function byId(list, id) {
  return list.filter(n => {
    const rid = n['resource-id'] || '';
    return rid === id || rid.endsWith(':id/' + id);
  });
}

/** Primer nodo cuyo texto (plegado, sin tildes) cumple la expresión. */
function byText(list, re) {
  return list.find(n => re.test(fold(n.text)));
}

// ---------------------------------------------------------------------------
// 2. ACCIONES
// ---------------------------------------------------------------------------

/** Toca un punto [x, y] (texto o número). */
async function tapAt(run, [x, y]) {
  await run(['shell', 'input', 'tap', String(x), String(y)]);
}

/** Toca el centro de un nodo; error si no tiene posición. */
async function tap(run, n) {
  const p = mid(n);
  if (!p) throw Error('Elemento sin posición en pantalla.');
  await tapAt(run, p);
}

/** Borra el campo de texto que tiene el foco (Ctrl+A y Suprimir). */
async function clearFocused(run) {
  await run(['shell', 'input', 'keycombination', '113', '29']); // Ctrl + A
  await run(['shell', 'input', 'keyevent', '67']); // borrar
}

/**
 * Escribe texto en el campo con foco. `input text` solo admite ASCII: se
 * quitan tildes (la búsqueda de direcciones las tolera) y los espacios se
 * envían como %s.
 */
async function typeText(run, quoteShell, text) {
  const s = String(text)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length > 200 || !/^[\x20-\x7e]+$/.test(s) || s.includes('%'))
    throw Error('Texto no compatible con el teclado ADB: ' + text);
  await run(['shell', 'input text ' + quoteShell(s.replace(/ /g, '%s'))]);
}

/** Abre una app como si se tocara su icono (si ya estaba abierta, vuelve a ella). */
async function launch(run, pkg) {
  await run(['shell', 'monkey', '-p', pkg, '-c', 'android.intent.category.LAUNCHER', '1']);
}

/** Pulsa Atrás. */
async function back(run) {
  await run(['shell', 'input', 'keyevent', '4']);
}

// ---------------------------------------------------------------------------
// 3. DIRECCIONES
// ---------------------------------------------------------------------------

/** Palabras de tipo de vía que cada app escribe (o no) a su manera. */
const STREET_WORDS = new Set(['calle', 'c', 'avenida', 'av', 'avda', 'pasaje', 'pje', 'radial', 'anillo']);

/**
 * Clave para comparar direcciones: sin tildes, minúsculas, sin la ciudad entre
 * paréntesis, sin signos y sin palabras de tipo de vía.
 *   "Calle Curuyuqui, 3"                  → "curuyuqui 3"
 *   "Curuyuqui 3 (Santa Cruz de la Sierra)" → "curuyuqui 3"
 */
function addressKey(s) {
  return fold(s)
    .replace(/\(.*?\)/g, ' ')
    .replace(/[^a-z0-9 ]+/g, ' ')
    .split(/\s+/)
    .filter(w => w && !STREET_WORDS.has(w))
    .join(' ');
}

/** ¿Es la misma dirección? (misma clave) */
function sameAddress(a, b) {
  const ka = addressKey(a),
    kb = addressKey(b);
  return !!ka && ka === kb;
}

/**
 * Parecido entre dos textos de 0 a 1 (1 = iguales), tolerante a errores de
 * OCR ("Ubicaciön" por "Ubicación"). Distancia de Levenshtein normalizada.
 */
function similarity(a, b) {
  a = addressKey(a);
  b = addressKey(b);
  if (!a || !b) return 0;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return 1 - d[a.length][b.length] / Math.max(a.length, b.length);
}

/** "8,2 km" / "552,7 km" / "60 m" → kilómetros (o null). */
function distanceKm(text) {
  const m = fold(text).match(/^(\d+(?:[.,]\d+)?)\s*(km|m)$/);
  if (!m) return null;
  const v = Number(m[1].replace(',', '.'));
  return m[2] === 'km' ? v : v / 1000;
}

// ---------------------------------------------------------------------------
// 4. LECTURAS RÁPIDAS (Delivery Agent)
// ---------------------------------------------------------------------------
//  Con uiautomator cada lectura tarda ~3 s y espera a que la pantalla esté
//  quieta: dos lecturas seguidas iguales ya demuestran que un precio es
//  estable. Con el agente (run.fastReads) una lectura tarda ~0,3 s, así que:
//   - los límites "N lecturas" se multiplican (readFactor) y
//   - un valor solo es estable si se mantiene igual STABLE_MS (stability).

const STABLE_MS = 1500;

/** Multiplicador de los límites de lecturas: 3 con el agente, 1 con ADB. */
const readFactor = run => (run && run.fastReads ? 3 : 1);

/**
 * Detector de valor estable. stable(v) devuelve true cuando v es igual al de
 * la lectura anterior y (con el agente) lleva al menos STABLE_MS sin cambiar.
 * reset() olvida lo visto (p. ej. al cambiar la ruta).
 */
function stability(run, ms = STABLE_MS, now = Date.now) {
  let last,
    since = 0,
    has = false;
  const stable = value => {
    const k = JSON.stringify(value);
    const t = now();
    if (!has || k !== last) {
      has = true;
      last = k;
      since = t;
      return false;
    }
    return t - since >= (run && run.fastReads ? ms : 0);
  };
  stable.reset = () => (has = false);
  return stable;
}

module.exports = {
  readFactor,
  stability,
  STABLE_MS,
  sleep,
  screen,
  tryScreen,
  quickScreen,
  rect,
  mid,
  byId,
  byText,
  tapAt,
  tap,
  clearFocused,
  typeText,
  launch,
  back,
  foregroundPackage,
  addressKey,
  sameAddress,
  similarity,
  distanceKm,
  fold
};
