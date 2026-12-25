'use strict';
/**
 * ============================================================================
 *  MOTOR DE COTIZACIONES MULTIPROVEEDOR (quotes.cjs)
 * ============================================================================
 *  FASE 1 del nuevo flujo: cotizar en todos los proveedores y comparar.
 *  (FASE 2, preparar el envío del proveedor elegido, está en server.cjs.)
 *
 *  - compare(): ejecuta los adaptadores de providers/.
 *      · Los que usan el celular (channel "android") van EN FILA, uno tras
 *        otro, porque hay un solo celular.
 *      · Los demás (cálculo local, futuras APIs/web) van EN PARALELO, cada
 *        uno con su tiempo límite.
 *  - Cada resultado se guarda en la tabla provider_quotes con su tipo de
 *    precio (real / sugerido / estimado), fecha y duración.
 *  - Servicios: SOLO envíos, en DOS FLUJOS SEPARADOS:
 *      · "moto": el flujo normal (pestaña "Envíos"), se cotiza al importar.
 *      · "auto": envío en auto para paquetes grandes (pestaña "Envíos en
 *        auto"); se cotiza SOLO cuando el operador lo pide.
 *    Cada cotización guarda su servicio; la mejor opción y la elección se
 *    calculan siempre dentro del mismo servicio.
 *  - chooseProvider(): guarda en provider_choices qué proveedor eligió el
 *    operador, con su precio y cuál era la mejor opción en ese momento.
 *
 *  Estados posibles de un resultado:
 *    ok              precio obtenido
 *    sin_tarifa      se intentó pero no se pudo leer un precio confiable
 *    sin_datos       (estimación) faltan datos para calcular
 *    no_implementado proveedor investigado pero aún sin integrar
 *    error           fallo inesperado (mensaje en "message")
 * ============================================================================
 */

const { provider: yango } = require('../providers/yango.cjs');
const { provider: yangoApi } = require('../providers/yango-api.cjs');
const { provider: indrive } = require('../providers/indrive.cjs');
const { provider: uber } = require('../providers/uber.cjs');
const { provider: estimacion } = require('../providers/estimacion.cjs');

/** Proveedores en el orden en que se muestran. */
// yango_api (API oficial, sin celular) va primero: responde en ~1 s si hay token.
const PROVIDERS = [yangoApi, yango, indrive, uber, estimacion];

/** Servicios de envío admitidos. */
const SERVICES = ['moto', 'auto'];

/**
 * Servicio de una fila guardada. Las filas de v0.4.0 guardaban un texto
 * ("Envíos en moto"); todas eran de moto.
 */
const serviceOf = row => (row.service === 'auto' ? 'auto' : 'moto');

// ---------------------------------------------------------------------------
// 1. BASE DE DATOS
// ---------------------------------------------------------------------------

/** Crea la tabla del historial de cotizaciones (si no existe). */
function installQuotes(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS provider_quotes (
    id INTEGER PRIMARY KEY,
    order_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    service TEXT,
    price_cents INTEGER,
    price_type TEXT NOT NULL,
    status TEXT NOT NULL,
    message TEXT,
    duration_ms INTEGER,
    details TEXT,
    at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS provider_quotes_order ON provider_quotes(order_id, at);
  CREATE TABLE IF NOT EXISTS provider_choices (
    id INTEGER PRIMARY KEY,
    order_id TEXT NOT NULL,
    provider TEXT NOT NULL,
    service TEXT NOT NULL,
    price_cents INTEGER NOT NULL,
    quote_id INTEGER NOT NULL,
    best_provider TEXT,
    best_cents INTEGER,
    options TEXT NOT NULL,
    chosen_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS provider_choices_order ON provider_choices(order_id, id);`);
  // v0.4.1: precio opcional del envío en auto. Bases anteriores no tienen la columna.
  const cols = db.prepare('PRAGMA table_info(provider_quotes)').all().map(c => c.name);
  if (!cols.includes('auto_cents')) db.exec('ALTER TABLE provider_quotes ADD COLUMN auto_cents INTEGER');
}

/** Guarda un resultado normalizado en provider_quotes. */
function saveQuote(db, orderId, r) {
  db.prepare(
    'INSERT INTO provider_quotes(order_id,provider,service,price_cents,auto_cents,price_type,status,message,duration_ms,details,at) VALUES(?,?,?,?,?,?,?,?,?,?,?)'
  ).run(
    orderId,
    r.provider,
    r.service,
    r.price_cents,
    r.auto_cents ?? null,
    r.price_type,
    r.status,
    r.message,
    r.duration_ms,
    JSON.stringify({ timings: r.timings || null, mode: r.mode || null, extra: r.extra || null }),
    r.at
  );
}

/**
 * Última cotización de cada proveedor para un pedido, más el historial
 * reciente. Cada fila lleva age_s (antigüedad en segundos).
 */
function latestQuotes(db, orderId, limit = 30, service = 'moto') {
  const now = Date.now();
  const rows = db
    .prepare('SELECT * FROM provider_quotes WHERE order_id=? ORDER BY id DESC LIMIT ?')
    .all(orderId, limit * 2)
    .filter(r => serviceOf(r) === service)
    .slice(0, limit)
    .map(r => ({
      service,
      ...r,
      details: r.details ? JSON.parse(r.details) : null,
      age_s: Math.round((now - Date.parse(r.at)) / 1000)
    }));
  const latest = {};
  for (const r of rows) if (!latest[r.provider]) latest[r.provider] = r;
  return {
    latest: PROVIDERS.map(p => latest[p.id]).filter(Boolean),
    history: rows,
    choice: latestChoice(db, orderId, service)
  };
}

/**
 * Datos para la estimación interna: [{ km, cents }] de cotizaciones reales
 * de Yango moto con distancia conocida (la última de cada pedido).
 */
/** Minutos que abarca una misma comparación (los proveedores van uno tras otro). */
const SNAPSHOT_WINDOW_MS = 10 * 60 * 1000;

/**
 * "Foto" de la última comparación de cada pedido (envío en moto), para la
 * tabla de registros: hora de la cotización, mejor precio de ese momento y
 * todos los precios leídos. Solo precios reales o sugeridos (nunca la
 * estimación interna). Devuelve { [order_id]: { at, provider, price_cents,
 * price_type, prices: [{ provider, price_cents, price_type, at }] } }.
 */
function quoteSnapshots(db) {
  const rows = db
    .prepare(
      "SELECT order_id, provider, service, price_cents, price_type, at FROM provider_quotes WHERE status='ok' AND price_cents IS NOT NULL AND price_type!='estimado' ORDER BY at DESC"
    )
    .all()
    .filter(r => serviceOf(r) === 'moto');
  const out = {};
  for (const r of rows) {
    const snap = (out[r.order_id] ||= { last: Date.parse(r.at), prices: [] });
    // Solo la comparación más reciente: lecturas de hasta 10 min antes de la última.
    if (snap.last - Date.parse(r.at) > SNAPSHOT_WINDOW_MS) continue;
    // Un precio por proveedor (el más reciente).
    if (snap.prices.some(p => p.provider === r.provider)) continue;
    snap.prices.push({ provider: r.provider, price_cents: r.price_cents, price_type: r.price_type, at: r.at });
  }
  for (const [id, snap] of Object.entries(out)) {
    const best = [...snap.prices].sort((a, b) => a.price_cents - b.price_cents)[0];
    out[id] = {
      at: new Date(snap.last).toISOString(), // hora de la última lectura de esa comparación
      provider: best.provider, // mejor opción de ese momento
      price_cents: best.price_cents,
      price_type: best.price_type,
      prices: snap.prices
    };
  }
  return out;
}

function yangoHistory(db) {
  return db
    .prepare(
      'SELECT s.distance_m, q.data FROM live_quotes q JOIN shipments s ON s.order_id=q.order_id WHERE s.distance_m IS NOT NULL'
    )
    .all()
    .map(r => ({ km: r.distance_m / 1000, cents: JSON.parse(r.data).moto }))
    .filter(p => Number.isFinite(p.km) && p.km > 0 && Number.isFinite(p.cents) && p.cents > 0);
}

// ---------------------------------------------------------------------------
// 2. COMPARACIÓN
// ---------------------------------------------------------------------------

/** Convierte lo que devuelve un adaptador al formato común (service = moto/auto). */
function normalizeResult(p, r, durationMs, service = 'moto') {
  return {
    provider: p.id,
    name: p.name,
    service,
    price_cents: r.status === 'ok' && Number.isFinite(r.price_cents) ? r.price_cents : null,
    // Envío en auto (opcional): solo si el proveedor lo informó.
    auto_cents: r.status === 'ok' && Number.isFinite(r.auto_cents) ? r.auto_cents : null,
    price_type: p.priceType,
    status: r.status || 'error',
    message: r.message || null,
    can_prepare: !!p.canPrepare && r.status === 'ok',
    duration_ms: durationMs,
    timings: r.timings || null,
    mode: r.mode || null,
    extra: r.extra || null,
    raw: r.raw || null,
    at: new Date().toISOString()
  };
}

/** Rechaza la promesa si tarda más de ms milisegundos. */
function withTimeout(promise, ms, name) {
  let t;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      t = setTimeout(() => reject(Error(`${name}: sin respuesta en ${ms / 1000} s`)), ms);
    })
  ]).finally(() => clearTimeout(t));
}

/**
 * Cotiza un pedido en todos los proveedores.
 *  - ctx:       { run, quoteShell, history } (lo que necesitan los adaptadores)
 *  - order:     { order_id, url, coords, distance_m }
 *  - providers: lista de adaptadores (por defecto, todos)
 *  - cached:    { [providerId]: resultado ya normalizado } para reutilizar
 *               una cotización reciente en lugar de repetirla
 * Devuelve la lista de resultados normalizados, en el orden de providers.
 */
/** Si alguien tocó el celular en estos últimos ms, no se usa para cotizar. */
const GUARD_IDLE_MS = 8000;

async function compare({ ctx, order, providers = PROVIDERS, cached = {}, timeoutMs = 20000, service = 'moto' }) {
  if (!SERVICES.includes(service)) throw Error('Servicio no válido: moto o auto.');
  order = { ...order, service };
  // ¿Este proveedor ofrece el servicio pedido? (p.services; por defecto, ambos)
  const offers = p => (p.services || SERVICES).includes(service);
  const runOne = async p => {
    if (cached[p.id]) return { ...cached[p.id], service, reused: true };
    if (!offers(p))
      return normalizeResult(p, { status: 'no_disponible', message: `${p.name}: sin envío en ${service}.` }, 0, service);
    const t0 = Date.now();
    // Detector de uso manual (touch-guard.cjs, opcional en ctx.guard): si una
    // persona está usando el celular, no se cotiza con él; si lo toca durante
    // la consulta, se cortan los comandos ADB y el resultado se descarta.
    const phone = p.channel === 'android' && ctx.guard;
    const busyMsg = 'El celular se está usando a mano. No se cotizó para no interferir; inténtalo cuando esté libre.';
    if (phone && ctx.guard.recentlyUsed(GUARD_IDLE_MS))
      return normalizeResult(p, { status: 'interferencia', message: busyMsg }, 0, service);
    const pctx = phone ? { ...ctx, run: ctx.guard.wrap(ctx.run, t0) } : ctx;
    const r = await runQuote(p, pctx, t0, phone);
    // Registro de la automatización (opcional): resultado de cada proveedor.
    ctx.trace?.(
      `${p.name} ${service}: ${r.status}` +
        (r.price_cents != null ? ` Bs ${(r.price_cents / 100).toFixed(2)}` : '') +
        ` · ${(r.duration_ms / 1000).toFixed(1)} s` +
        (r.status !== 'ok' && r.message ? ' · ' + r.message : '')
    );
    return r;
  };
  /** Ejecuta la cotización de un proveedor y la normaliza (nunca lanza). */
  const runQuote = async (p, pctx, t0, phone) => {
    ctx.trace?.(`${p.name} ${service}: inicio`);
    try {
      // Los del celular no llevan tiempo límite aquí: cortar a mitad dejaría
      // el celular ocupado. Ya tienen sus propios límites por comando ADB.
      const task = p.quote(pctx, order);
      const r = p.channel === 'android' && p.enabled ? await task : await withTimeout(task, timeoutMs, p.name);
      if (phone && ctx.guard.touchedSince(t0))
        return normalizeResult(p, { status: 'interferencia', message: 'Se tocó el celular durante la consulta: resultado descartado.' }, Date.now() - t0, service);
      return normalizeResult(p, r, Date.now() - t0, service);
    } catch (e) {
      const status = e.code === 'INTERFERENCIA' ? 'interferencia' : 'error';
      return normalizeResult(p, { status, message: e.message }, Date.now() - t0, service);
    }
  };
  const usesPhone = p => p.channel === 'android' && p.enabled && offers(p) && !cached[p.id];
  // En paralelo: todo lo que no usa el celular (o está desactivado / reutilizado).
  const parallel = providers.filter(p => !usesPhone(p));
  const parallelResults = Promise.all(parallel.map(runOne));
  // En fila: los que usan el celular.
  const byId = {};
  // Las direcciones que resolvió Yango pasan a los siguientes (inDrive las usa).
  if (cached.yango?.extra?.route) order.route = cached.yango.extra.route;
  for (const p of providers.filter(usesPhone)) {
    byId[p.id] = await runOne(p);
    if (p.id === 'yango' && byId[p.id].status === 'ok' && byId[p.id].extra?.route)
      order = { ...order, route: byId[p.id].extra.route };
  }
  (await parallelResults).forEach((r, i) => (byId[parallel[i].id] = r));
  return providers.map(p => byId[p.id]);
}

/**
 * Elige la opción más barata de ENVÍO EN MOTO entre los precios REALES o
 * SUGERIDOS disponibles (nunca la estimación interna). El precio en auto no
 * cuenta: es una alternativa para paquetes grandes.
 * Devuelve el id del proveedor o null.
 */
function cheapest(results) {
  const ok = results.filter(r => r.status === 'ok' && r.price_type !== 'estimado' && r.price_cents != null);
  ok.sort((a, b) => a.price_cents - b.price_cents);
  return ok[0]?.provider || null;
}

// ---------------------------------------------------------------------------
// 3. ELECCIÓN DEL OPERADOR
// ---------------------------------------------------------------------------

/** Tiempo máximo (segundos) que una cotización sirve para elegir: las tarifas cambian. */
const CHOICE_MAX_AGE_S = 15 * 60;

/** Última elección guardada de un pedido (o null); con service, solo de ese servicio. */
function latestChoice(db, orderId, service = null) {
  const r = service
    ? db
        .prepare('SELECT * FROM provider_choices WHERE order_id=? AND service=? ORDER BY id DESC LIMIT 1')
        .get(orderId, service)
    : db.prepare('SELECT * FROM provider_choices WHERE order_id=? ORDER BY id DESC LIMIT 1').get(orderId);
  return r ? { ...r, options: JSON.parse(r.options) } : null;
}

/**
 * Registra qué proveedor y servicio eligió el operador.
 *  - Solo se puede elegir una cotización REAL o SUGERIDA, con estado ok,
 *    del servicio pedido (moto o auto) y con menos de CHOICE_MAX_AGE_S.
 *  - Se guarda también la mejor opción de moto del momento y un resumen de
 *    todas las opciones, para poder revisar después por qué se eligió.
 * Elegir NO solicita ningún envío: eso sigue siendo manual en la app.
 * Lanza un Error con .status (400/409) si la elección no es válida.
 */
function chooseProvider(db, orderId, providerId, service = 'moto', now = Date.now()) {
  const bad = (message, status = 409) => Object.assign(Error(message), { status });
  if (!['moto', 'auto'].includes(service)) throw bad('Servicio no válido: moto o auto.', 400);
  if (!PROVIDERS.some(p => p.id === providerId)) throw bad('Proveedor desconocido.', 400);
  const { latest } = latestQuotes(db, orderId, 50, service);
  const q = latest.find(r => r.provider === providerId);
  const price = q && q.price_cents;
  if (!q || q.status !== 'ok' || price == null)
    throw bad(`No hay un precio de envío en ${service} de este proveedor. Compara de nuevo.`);
  if (q.price_type === 'estimado') throw bad('Una estimación interna no se puede elegir como envío.');
  const age = Math.round((now - Date.parse(q.at)) / 1000);
  if (age > CHOICE_MAX_AGE_S)
    throw bad(`La cotización tiene ${Math.round(age / 60)} min. Compara de nuevo antes de elegir.`);
  const usable = latest.filter(r => (now - Date.parse(r.at)) / 1000 <= CHOICE_MAX_AGE_S);
  const best = cheapest(usable);
  const bestRow = usable.find(r => r.provider === best);
  const options = latest.map(r => ({
    provider: r.provider,
    status: r.status,
    price_type: r.price_type,
    price_cents: r.price_cents,
    at: r.at
  }));
  const chosenAt = new Date(now).toISOString();
  const info = db
    .prepare(
      'INSERT INTO provider_choices(order_id,provider,service,price_cents,quote_id,best_provider,best_cents,options,chosen_at) VALUES(?,?,?,?,?,?,?,?,?)'
    )
    .run(orderId, providerId, service, price, q.id, best, bestRow?.price_cents ?? null, JSON.stringify(options), chosenAt);
  return latestChoice(db, orderId, service) || { id: Number(info.lastInsertRowid) };
}

/** Descripción de los proveedores para la interfaz (nombre, estado de validación…). */
function providerInfo() {
  return PROVIDERS.map(p => ({
    id: p.id,
    name: p.name,
    service: p.service,
    services: p.services || SERVICES,
    channel: p.channel,
    price_type: p.priceType,
    enabled: p.enabled,
    can_prepare: p.canPrepare,
    validation: p.validation
  }));
}

module.exports = {
  PROVIDERS,
  SERVICES,
  serviceOf,
  installQuotes,
  saveQuote,
  latestQuotes,
  yangoHistory,
  quoteSnapshots,
  compare,
  cheapest,
  chooseProvider,
  latestChoice,
  CHOICE_MAX_AGE_S,
  normalizeResult,
  providerInfo
};
