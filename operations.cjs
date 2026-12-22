'use strict';
/**
 * ============================================================================
 *  REGISTRO DE OPERACIONES Y PRECIOS (operations.cjs)
 * ============================================================================
 *  Una fila por cada etapa de un pedido (cotización, preparación, solicitud,
 *  seguimiento), con los datos para comparar precios y revisar tiempos:
 *
 *    pedido · fecha y hora · etapa · resultado · proveedor
 *    precio delivery del JSON · precio cotizado · precio final confirmado
 *    diferencia (cotizado/final − JSON) · distancia · estado del envío
 *    celular usado · duración · reintentos · error · enlace de seguimiento
 *
 *  También guarda el ENLACE DE SEGUIMIENTO de cada pedido (tabla
 *  tracking_links): solo enlaces reales (leídos en la pantalla de la app o
 *  pegados por el operador). Nunca se genera un enlace.
 *
 *  No guarda credenciales, tokens, teléfonos ni nombres de clientes.
 *  Importes en CENTAVOS. Se integra en los cierres (reports.cjs) y se
 *  descarga en CSV desde el panel.
 * ============================================================================
 */

/** Crea las tablas si no existen. */
function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS operations (
    id INTEGER PRIMARY KEY,
    order_id TEXT NOT NULL,
    at TEXT NOT NULL,
    stage TEXT NOT NULL,
    result TEXT NOT NULL,
    provider TEXT,
    json_cents INTEGER,
    quote_cents INTEGER,
    final_cents INTEGER,
    diff_cents INTEGER,
    distance_m INTEGER,
    status TEXT,
    device TEXT,
    duration_ms INTEGER,
    retries INTEGER,
    error TEXT,
    tracking_url TEXT
  );
  CREATE INDEX IF NOT EXISTS operations_order ON operations(order_id, id);
  CREATE TABLE IF NOT EXISTS tracking_links (
    order_id TEXT PRIMARY KEY,
    url TEXT NOT NULL,
    source TEXT NOT NULL,
    at TEXT NOT NULL
  );`);
}

/**
 * Precio de delivery que trae el JSON del pedido (metadata.base), en
 * centavos. Solo es REFERENCIA para comparar: nunca se usa como cotización.
 * null si no hay o si la moneda no es bolivianos.
 */
function jsonCents(meta) {
  const base = meta?.base;
  if (typeof base !== 'number' || !Number.isFinite(base) || base < 0) return null;
  if (meta.currency && !/^(bob|bs)$/i.test(meta.currency)) return null;
  return Math.round(base * 100);
}

/**
 * Anota una operación. op = { order_id, stage, result, provider?, meta?,
 * quote_cents?, final_cents?, distance_m?, status?, device?, duration_ms?,
 * retries?, error?, tracking_url? }. Nunca lanza error (el registro no debe
 * cortar la operación real).
 */
function record(db, op, at = new Date().toISOString()) {
  try {
    const json = jsonCents(op.meta);
    const price = op.final_cents ?? op.quote_cents ?? null;
    db.prepare(
      `INSERT INTO operations(order_id,at,stage,result,provider,json_cents,quote_cents,final_cents,
        diff_cents,distance_m,status,device,duration_ms,retries,error,tracking_url)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
    ).run(
      String(op.order_id),
      at,
      String(op.stage),
      String(op.result),
      op.provider ?? null,
      json,
      op.quote_cents ?? null,
      op.final_cents ?? null,
      json != null && price != null ? price - json : null,
      op.distance_m ?? null,
      op.status ?? null,
      op.device ?? null,
      op.duration_ms == null ? null : Math.round(op.duration_ms),
      op.retries ?? null,
      op.error ? String(op.error).slice(0, 300) : null,
      op.tracking_url ?? null
    );
  } catch {}
}

/** Operaciones de un pedido (más recientes primero) o de todos. */
function list(db, orderId = null, limit = 200) {
  return orderId
    ? db
        .prepare('SELECT * FROM operations WHERE order_id=? ORDER BY id DESC LIMIT ?')
        .all(orderId, limit)
    : db.prepare('SELECT * FROM operations ORDER BY id DESC LIMIT ?').all(limit);
}

/**
 * ¿Es un enlace de seguimiento aceptable? Solo https y sin espacios
 * (máx. 500 caracteres). Devuelve el enlace limpio o null.
 */
function cleanUrl(text) {
  const s = String(text || '').trim();
  if (!s || s.length > 500 || /\s/.test(s)) return null;
  try {
    const u = new URL(s);
    return u.protocol === 'https:' ? u.href : null;
  } catch {
    return null;
  }
}

/** Guarda (o reemplaza) el enlace de seguimiento de un pedido. source: 'pantalla' | 'operador'. */
function saveTracking(db, orderId, url, source, at = new Date().toISOString()) {
  db.prepare(
    'INSERT INTO tracking_links VALUES(?,?,?,?) ON CONFLICT(order_id) DO UPDATE SET url=excluded.url,source=excluded.source,at=excluded.at'
  ).run(String(orderId), url, source, at);
}

/** Enlace de seguimiento guardado de un pedido, o null. */
function tracking(db, orderId) {
  return db.prepare('SELECT * FROM tracking_links WHERE order_id=?').get(String(orderId)) || null;
}

/**
 * Busca enlaces reales en los textos de una pantalla (p. ej. la de Yango tras
 * Pedir). Devuelve el primer https que parezca de seguimiento, o null.
 */
function findTrackingUrl(texts) {
  for (const t of texts || []) {
    const m = String(t).match(/https:\/\/[^\s"'<>]+/);
    if (m) return cleanUrl(m[0]);
  }
  return null;
}

// ---------------------------------------------------------------------------
// EXPORTACIÓN CSV (Excel: separador ";" y BOM para las tildes)
// ---------------------------------------------------------------------------
const cell = v => {
  let s = String(v ?? '');
  if (/^\s*[=+\-@\t\r\n]/.test(s)) s = "'" + s; // evita fórmulas en Excel
  return '"' + s.replace(/"/g, '""') + '"';
};
const bs = v => (v == null ? '' : (v / 100).toFixed(2));

function csv(rows) {
  const head = [
    'Pedido',
    'Fecha UTC',
    'Etapa',
    'Resultado',
    'Proveedor',
    'Precio JSON Bs',
    'Cotizado Bs',
    'Final Bs',
    'Diferencia Bs',
    'Distancia km',
    'Estado',
    'Celular',
    'Duracion s',
    'Reintentos',
    'Error',
    'Seguimiento'
  ];
  const lines = rows.map(r =>
    [
      r.order_id,
      r.at,
      r.stage,
      r.result,
      r.provider,
      bs(r.json_cents),
      bs(r.quote_cents),
      bs(r.final_cents),
      bs(r.diff_cents),
      r.distance_m == null ? '' : (r.distance_m / 1000).toFixed(1),
      r.status,
      r.device,
      r.duration_ms == null ? '' : (r.duration_ms / 1000).toFixed(1),
      r.retries,
      r.error,
      r.tracking_url
    ]
      .map(cell)
      .join(';')
  );
  return '\ufeff' + [head.map(cell).join(';'), ...lines].join('\r\n');
}

module.exports = {
  init,
  jsonCents,
  record,
  list,
  cleanUrl,
  saveTracking,
  tracking,
  findTrackingUrl,
  csv
};
