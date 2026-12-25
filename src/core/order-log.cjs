'use strict';
/**
 * ============================================================================
 *  HISTORIAL DEL PEDIDO Y VIGILANCIA "SIN REPARTIDOR" (order-log.cjs)
 * ============================================================================
 *  1. Historial (tabla order_log): todo lo que le pasa a un pedido, con fecha
 *     y hora exactas (UTC en la base; el panel la muestra en hora de Bolivia):
 *       importado, cotización de cada proveedor, elección, preparación,
 *       cambios de estado, alertas, eventos de la API de Yango…
 *     Es solo de escritura: nunca se edita ni se borra una línea.
 *
 *  2. Vigilancia: si un pedido lleva más de N minutos (5 por defecto) en
 *     "Solicitado" sin pasar a "En camino", se considera que NO se encontró
 *     repartidor: pasa a "En revisión", se anota en el historial y el panel
 *     avisa al operador de turno (notificación + sonido).
 *     El momento de "Solicitado" sale de la bitácora report_events, así
 *     funciona igual si el estado lo puso el operador o la API de Yango.
 * ============================================================================
 */

/** Minutos sin repartidor antes de pasar a revisión (YANGO_MINUTOS_REVISION). */
const REVIEW_MINUTES = Math.max(1, Number(process.env.YANGO_MINUTOS_REVISION) || 5);

/** Crea la tabla del historial (si no existe). */
function installLog(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS order_log (
    id INTEGER PRIMARY KEY,
    order_id TEXT NOT NULL,
    at TEXT NOT NULL,
    event TEXT NOT NULL,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS order_log_order ON order_log(order_id, id);`);
}

/**
 * Anota un evento en el historial del pedido.
 *  - event:  palabra corta ("importado", "cotizacion", "eleccion", "estado"…)
 *  - detail: texto legible para el operador (sin tokens ni datos de pago)
 * Nunca lanza error: el historial no debe interrumpir la operación.
 */
function logEvent(db, orderId, event, detail = null, at = new Date().toISOString()) {
  try {
    db.prepare('INSERT INTO order_log(order_id,at,event,detail) VALUES(?,?,?,?)').run(
      String(orderId),
      at,
      String(event),
      detail == null ? null : String(detail).slice(0, 2000)
    );
  } catch {}
}

/** Historial de un pedido, del más antiguo al más reciente. */
function orderLog(db, orderId, limit = 300) {
  return db
    .prepare('SELECT at,event,detail FROM order_log WHERE order_id=? ORDER BY id DESC LIMIT ?')
    .all(orderId, limit)
    .reverse();
}

/**
 * Pedidos que llevan más de `minutes` en "Solicitado": pasan a "En revisión".
 * Devuelve [{ order_id, since, minutes }] de los que se movieron.
 * Solo toca pedidos cuyo estado ACTUAL sigue siendo "Solicitado".
 */
function reviewStalled(db, { minutes = REVIEW_MINUTES, now = Date.now() } = {}) {
  const rows = db
    .prepare(
      `SELECT s.order_id, MAX(e.at) AS since
         FROM shipments s
         JOIN report_events e
           ON e.order_id = s.order_id AND e.entity = 'shipments'
          AND json_extract(e.after_json,'$.status') = 'Solicitado'
          AND json_extract(e.before_json,'$.status') IS NOT 'Solicitado'
        WHERE s.status = 'Solicitado'
        GROUP BY s.order_id`
    )
    .all();
  const moved = [];
  for (const r of rows) {
    const waited = (now - Date.parse(r.since)) / 60000;
    if (!(waited >= minutes)) continue;
    const at = new Date(now).toISOString();
    const res = db
      .prepare("UPDATE shipments SET status='En revisión', updated_at=? WHERE order_id=? AND status='Solicitado'")
      .run(at, r.order_id);
    if (!res.changes) continue;
    logEvent(
      db,
      r.order_id,
      'sin_repartidor',
      `No se encontró repartidor en ${Math.round(waited)} min (solicitado ${r.since}). Pedido en revisión.`,
      at
    );
    moved.push({ order_id: r.order_id, since: r.since, minutes: Math.round(waited) });
  }
  return moved;
}

module.exports = { installLog, logEvent, orderLog, reviewStalled, REVIEW_MINUTES };
