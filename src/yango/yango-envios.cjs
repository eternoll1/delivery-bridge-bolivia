'use strict';
/**
 * ============================================================================
 *  ENVÍOS POR LA API DE YANGO DELIVERY (yango-envios.cjs)
 * ============================================================================
 *  Permite enviar VARIOS pedidos a la vez (p. ej. 3 o 4) sin el celular:
 *
 *   1. createClaims(): crea un "claim" por pedido (en paralelo). Yango lo
 *      evalúa (estimating → ready_for_approval) y devuelve el precio ofertado.
 *      Esto NO pide repartidor todavía.
 *   2. acceptClaims(): SOLO cuando el operador confirma en el panel, se
 *      confirma cada claim (claims/accept con su versión). Ahí Yango empieza a
 *      buscar repartidor. La oferta de precio vale ~10 min.
 *   3. trackClaims(): cada 20 s consulta claims/info de los claims activos,
 *      anota cada cambio de estado en el historial del pedido y actualiza el
 *      estado del envío (lo que dispara los avisos del panel):
 *         accepted / performer_lookup / performer_draft → Solicitado
 *         performer_found … delivery_arrived            → En camino
 *         delivered / delivered_finish                   → Entregado
 *         performer_not_found                            → En revisión (sin repartidor)
 *         cancelled… / failed / estimating_failed        → En revisión
 *
 *  Reglas (las mismas del resto del bridge):
 *   - Solo pedidos elegibles: pendientes, sin repartidor, sin costo final.
 *   - Crear pedidos reales requiere el token Y "envios": true en la
 *     configuración (ver providers/yango-api.cjs), y la confirmación explícita
 *     del operador. Sin eso, nada se envía.
 *   - Nada de esto está validado todavía con una cuenta real.
 * ============================================================================
 */

const crypto = require('crypto');
const api = require('../providers/yango-api.cjs');
const { logEvent } = require('../core/order-log.cjs');

/** Estados de Yango → texto para el operador y estado del envío en el bridge. */
const CLAIM_STATES = {
  new: ['Pedido creado en Yango', null],
  estimating: ['Yango está calculando el precio', null],
  estimating_failed: ['Yango no pudo calcular el precio', 'En revisión'],
  ready_for_approval: ['Precio listo, falta confirmar', null],
  accepted: ['Confirmado; empieza la búsqueda', 'Solicitado'],
  performer_lookup: ['Buscando repartidor', 'Solicitado'],
  performer_draft: ['Buscando repartidor', 'Solicitado'],
  performer_found: ['Repartidor asignado, va a recoger', 'En camino'],
  performer_not_found: ['No se encontró repartidor', 'En revisión'],
  pickup_arrived: ['El repartidor llegó a recoger', 'En camino'],
  ready_for_pickup_confirmation: ['Esperando código de recogida', 'En camino'],
  pickuped: ['Paquete recogido', 'En camino'],
  delivery_arrived: ['El repartidor llegó al destino', 'En camino'],
  ready_for_delivery_confirmation: ['Esperando código de entrega', 'En camino'],
  pay_waiting: ['Esperando pago', 'En camino'],
  delivered: ['Entregado', 'Entregado'],
  delivered_finish: ['Entregado (finalizado)', 'Entregado'],
  returning: ['Devolviendo el paquete', 'En revisión'],
  return_arrived: ['Llegó para devolver', 'En revisión'],
  ready_for_return_confirmation: ['Esperando confirmar devolución', 'En revisión'],
  returned: ['Devuelto', 'En revisión'],
  returned_finish: ['Devuelto (finalizado)', 'En revisión'],
  failed: ['Error en Yango', 'En revisión'],
  cancelled: ['Cancelado', 'Cancelado'],
  cancelled_with_payment: ['Cancelado con cargo', 'Cancelado'],
  cancelled_by_taxi: ['El repartidor canceló', 'En revisión'],
  cancelled_with_items_on_hands: ['Cancelado con el paquete en manos del repartidor', 'En revisión']
};

/** Estados finales: ya no se consultan. */
const FINAL = new Set([
  'delivered_finish',
  'returned_finish',
  'failed',
  'cancelled',
  'cancelled_with_payment',
  'cancelled_by_taxi',
  'cancelled_with_items_on_hands',
  'performer_not_found',
  'estimating_failed'
]);

const V2 = '/b2b/cargo/integration/v2/';
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Crea la tabla de claims (si no existe). */
function installClaims(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS yango_claims (
    order_id TEXT PRIMARY KEY,
    claim_id TEXT,
    request_id TEXT NOT NULL,
    service TEXT NOT NULL,
    status TEXT NOT NULL,
    version INTEGER,
    price_cents INTEGER,
    courier TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    accepted_at TEXT
  );`);
}

/** [lon, lat] para la API. */
const lonLat = (lat, lon) => [Number(lon), Number(lat)];

/**
 * Cuerpo de claims/create para un pedido (campos según la documentación).
 *  - o: { order_id, coords, from, to, customer, phone, branch, pickup, delivery }
 *  - sender: { nombre, telefono, email } (remitente; email obligatorio en origen)
 */
function claimBody(o, service, sender) {
  const c = o.coords;
  return {
    items: [
      {
        title: 'Pedido ' + o.order_id,
        quantity: 1,
        cost_value: '0',
        cost_currency: 'BOB',
        pickup_point: 1,
        droppof_point: 2 // así se escribe en la documentación de claims/create
      }
    ],
    route_points: [
      {
        point_id: 1,
        visit_order: 1,
        type: 'source',
        address: { fullname: o.from || o.branch || 'Origen', coordinates: lonLat(c[0], c[1]), comment: o.pickup || undefined },
        contact: { name: o.branch || sender.nombre, phone: sender.telefono, email: sender.email }
      },
      {
        point_id: 2,
        visit_order: 2,
        type: 'destination',
        address: { fullname: o.to || 'Destino', coordinates: lonLat(c[2], c[3]), comment: o.delivery || undefined },
        contact: { name: o.customer || 'Cliente', phone: o.phone }
      }
    ],
    client_requirements: { taxi_class: api.TAXI_CLASS[service] },
    emergency_contact: { name: sender.nombre, phone: sender.telefono },
    comment: 'Motoclick · pedido ' + o.order_id
  };
}

/** Precio ofertado (centavos) de claims/info, o null. */
const offerCents = info => {
  const v = Number(info?.pricing?.offer?.price ?? info?.pricing?.final_price);
  return Number.isFinite(v) ? Math.round(v * 100) : null;
};

/**
 * Crea claims para varios pedidos A LA VEZ (máx. 4) y espera a que Yango los
 * evalúe. NO los confirma. Devuelve [{ order_id, ok, claim_id, status, price_cents, error }].
 */
async function createClaims(db, orders, service, { cfg = api.loadConfig(), fetchImpl, waitMs = 1500, tries = 8 } = {}) {
  if (!cfg.token) throw Object.assign(Error('API de Yango sin configurar.'), { status: 503 });
  if (!cfg.sending) throw Object.assign(Error('El envío por API está desactivado ("envios": false).'), { status: 409 });
  if (!cfg.sender?.nombre || !cfg.sender?.telefono || !cfg.sender?.email)
    throw Object.assign(Error('Falta el remitente (nombre, teléfono y email) en config\\yango-api.json.'), { status: 409 });
  if (orders.length > 4) throw Object.assign(Error('Máximo 4 pedidos a la vez.'), { status: 400 });
  return Promise.all(
    orders.map(async o => {
      const now = new Date().toISOString();
      // request_id: una por pedido; si se reintenta tras un error de red, la misma.
      const prev = db.prepare('SELECT * FROM yango_claims WHERE order_id=?').get(o.order_id);
      if (prev?.claim_id && !FINAL.has(prev.status))
        return { order_id: o.order_id, ok: false, error: 'Ya tiene un envío de Yango activo (' + prev.status + ').' };
      const requestId = prev && !prev.claim_id ? prev.request_id : o.order_id + '-' + crypto.randomBytes(6).toString('hex');
      db.prepare(
        `INSERT INTO yango_claims(order_id,claim_id,request_id,service,status,version,price_cents,courier,created_at,updated_at,accepted_at)
         VALUES(?,NULL,?,?,'creando',NULL,NULL,NULL,?,?,NULL)
         ON CONFLICT(order_id) DO UPDATE SET claim_id=NULL,request_id=excluded.request_id,service=excluded.service,status='creando',version=NULL,price_cents=NULL,courier=NULL,updated_at=excluded.updated_at,accepted_at=NULL`
      ).run(o.order_id, requestId, service, now, now);
      try {
        const created = await api.call(cfg, V2 + 'claims/create', {
          query: { request_id: requestId },
          body: claimBody(o, service, cfg.sender),
          fetchImpl
        });
        let info = created;
        // Esperar la evaluación (estimating → ready_for_approval).
        for (let i = 0; i < tries && ['new', 'estimating'].includes(info.status); i++) {
          await sleep(waitMs);
          info = await api.call(cfg, V2 + 'claims/info', { query: { claim_id: created.id }, fetchImpl });
        }
        const cents = offerCents(info);
        db.prepare('UPDATE yango_claims SET claim_id=?,status=?,version=?,price_cents=?,updated_at=? WHERE order_id=?').run(
          created.id,
          info.status,
          info.version ?? null,
          cents,
          new Date().toISOString(),
          o.order_id
        );
        logEvent(
          db,
          o.order_id,
          'yango_api',
          `Pedido creado en Yango (sin confirmar). Estado: ${CLAIM_STATES[info.status]?.[0] || info.status}` +
            (cents != null ? ` · oferta Bs ${(cents / 100).toFixed(2)}` : '')
        );
        return { order_id: o.order_id, ok: true, claim_id: created.id, status: info.status, price_cents: cents };
      } catch (e) {
        db.prepare("UPDATE yango_claims SET status='error_creacion',updated_at=? WHERE order_id=?").run(new Date().toISOString(), o.order_id);
        logEvent(db, o.order_id, 'error', 'No se pudo crear el pedido en Yango: ' + e.message);
        return { order_id: o.order_id, ok: false, error: e.message };
      }
    })
  );
}

/**
 * Confirma los claims "ready_for_approval" de los pedidos indicados (el
 * operador ya confirmó en el panel). Yango empieza a buscar repartidor.
 */
async function acceptClaims(db, orderIds, { cfg = api.loadConfig(), fetchImpl } = {}) {
  if (!cfg.token || !cfg.sending) throw Object.assign(Error('Envío por API desactivado.'), { status: 409 });
  return Promise.all(
    orderIds.map(async id => {
      const c = db.prepare('SELECT * FROM yango_claims WHERE order_id=?').get(id);
      if (!c?.claim_id) return { order_id: id, ok: false, error: 'No hay un pedido de Yango creado.' };
      if (c.status !== 'ready_for_approval')
        return { order_id: id, ok: false, error: 'No está listo para confirmar (' + c.status + ').' };
      try {
        const r = await api.call(cfg, V2 + 'claims/accept', {
          query: { claim_id: c.claim_id },
          body: { version: c.version },
          fetchImpl
        });
        const now = new Date().toISOString();
        db.prepare('UPDATE yango_claims SET status=?,version=?,updated_at=?,accepted_at=? WHERE order_id=?').run(
          r.status || 'accepted',
          r.version ?? c.version,
          now,
          now,
          id
        );
        // Pasa a "Solicitado": desde aquí cuenta el tiempo sin repartidor.
        db.prepare("UPDATE shipments SET status='Solicitado', updated_at=? WHERE order_id=?").run(now, id);
        logEvent(db, id, 'yango_api', `Envío confirmado por el operador (Bs ${(c.price_cents / 100).toFixed(2)}). Buscando repartidor.`, now);
        return { order_id: id, ok: true, status: r.status || 'accepted' };
      } catch (e) {
        logEvent(db, id, 'error', 'No se pudo confirmar en Yango: ' + e.message);
        return { order_id: id, ok: false, error: e.message };
      }
    })
  );
}

/**
 * Consulta los claims activos y aplica los cambios de estado. Devuelve la
 * lista de cambios [{ order_id, from, to }]. Se llama cada 20 s desde el servidor.
 */
async function trackClaims(db, { cfg = api.loadConfig(), fetchImpl } = {}) {
  if (!cfg.token) return [];
  const active = db
    .prepare("SELECT * FROM yango_claims WHERE claim_id IS NOT NULL AND accepted_at IS NOT NULL")
    .all()
    .filter(c => !FINAL.has(c.status));
  const changes = [];
  for (const c of active) {
    let info;
    try {
      info = await api.call(cfg, V2 + 'claims/info', { query: { claim_id: c.claim_id }, fetchImpl });
    } catch {
      continue; // se reintenta en la siguiente vuelta
    }
    if (!info?.status || info.status === c.status) continue;
    const now = new Date().toISOString();
    const p = info.performer_info;
    const courier = p ? [p.courier_name, p.car_model, p.car_number].filter(Boolean).join(' · ') : c.courier;
    db.prepare('UPDATE yango_claims SET status=?,version=?,courier=?,updated_at=? WHERE order_id=?').run(
      info.status,
      info.version ?? c.version,
      courier || null,
      now,
      c.order_id
    );
    const [text, local] = CLAIM_STATES[info.status] || [info.status, null];
    logEvent(db, c.order_id, info.status === 'performer_not_found' ? 'sin_repartidor' : 'yango_estado', text + (courier && courier !== c.courier ? ' · ' + courier : ''), now);
    if (local) {
      const s = db.prepare('SELECT status FROM shipments WHERE order_id=?').get(c.order_id);
      if (s && s.status !== local)
        db.prepare('UPDATE shipments SET status=?, updated_at=? WHERE order_id=?').run(local, now, c.order_id);
    }
    changes.push({ order_id: c.order_id, from: c.status, to: info.status });
  }
  return changes;
}

/** Claims de Yango de varios pedidos (para el panel). */
function claimsOf(db, orderIds) {
  const out = {};
  for (const id of orderIds) {
    const c = db.prepare('SELECT order_id,status,price_cents,courier,service,created_at,accepted_at FROM yango_claims WHERE order_id=?').get(id);
    if (c) out[id] = { ...c, text: CLAIM_STATES[c.status]?.[0] || c.status };
  }
  return out;
}

module.exports = { installClaims, createClaims, acceptClaims, trackClaims, claimsOf, claimBody, CLAIM_STATES, FINAL };
