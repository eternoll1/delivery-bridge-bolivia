'use strict';
/**
 * Pruebas del historial del pedido y de la vigilancia "sin repartidor"
 * (order-log.cjs). Base en memoria; no usa el celular.
 * Ejecutar: node test-log.cjs
 */
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const reports = require('../src/core/reports.cjs');
const log = require('../src/core/order-log.cjs');

const db = new DatabaseSync(':memory:');
db.exec(
  `CREATE TABLE shipments(id INTEGER PRIMARY KEY,order_id TEXT UNIQUE,order_name TEXT,customer TEXT,phone TEXT,branch TEXT,distance_m INTEGER,quote_cents INTEGER,final_cents INTEGER,payment TEXT,status TEXT,notes TEXT,created_at TEXT,updated_at TEXT);CREATE TABLE imported_orders(order_id TEXT PRIMARY KEY,source_status TEXT,eligible INTEGER,metadata TEXT);CREATE TABLE live_quotes(order_id TEXT PRIMARY KEY,route_url TEXT,data TEXT);CREATE TABLE detail_drafts_v24(order_id TEXT PRIMARY KEY,pickup TEXT,delivery TEXT);`
);
reports.installAudit(db); // la bitácora registra cuándo un pedido pasó a "Solicitado"
log.installLog(db);
log.installLog(db); // idempotente

const add = id =>
  db.prepare(
    "INSERT INTO shipments(order_id,order_name,customer,phone,branch,payment,status,notes,created_at,updated_at) VALUES(?,'P','C','7','S','Sin definir','Pendiente','',?,?)"
  ).run(id, new Date().toISOString(), new Date().toISOString());
const setStatus = (id, status) => db.prepare('UPDATE shipments SET status=? WHERE order_id=?').run(status, id);
const statusOf = id => db.prepare('SELECT status FROM shipments WHERE order_id=?').get(id).status;

// 1. Historial: orden cronológico y textos.
add('A');
log.logEvent(db, 'A', 'importado', 'Pedido importado');
log.logEvent(db, 'A', 'cotizacion', 'Yango moto: ok Bs 7.00');
const h = log.orderLog(db, 'A');
assert.deepEqual(h.map(e => e.event), ['importado', 'cotizacion']);
assert(h.every(e => !Number.isNaN(Date.parse(e.at))));

// 2. Vigilancia: "Solicitado" hace 6 min → En revisión; hace 2 min → sigue igual.
add('B');
setStatus('A', 'Solicitado');
setStatus('B', 'Solicitado');
const now = Date.now();
// Simular que A se solicitó hace 6 min y B hace 2 min (fecha del evento en la bitácora).
const ago = m => new Date(now - m * 60000).toISOString();
db.prepare("UPDATE report_events SET at=? WHERE order_id='A' AND json_extract(after_json,'$.status')='Solicitado'").run(ago(6));
db.prepare("UPDATE report_events SET at=? WHERE order_id='B' AND json_extract(after_json,'$.status')='Solicitado'").run(ago(2));
const moved = log.reviewStalled(db, { minutes: 5, now });
assert.deepEqual(moved.map(m => m.order_id), ['A']);
assert.equal(statusOf('A'), 'En revisión');
assert.equal(statusOf('B'), 'Solicitado');
assert.equal(log.orderLog(db, 'A').at(-1).event, 'sin_repartidor');
assert(/No se encontró repartidor/.test(log.orderLog(db, 'A').at(-1).detail));

// 3. No se repite: ya está en revisión.
assert.equal(log.reviewStalled(db, { minutes: 5, now }).length, 0);

// 4. Si B consigue repartidor, no pasa a revisión aunque pase el tiempo.
setStatus('B', 'En camino');
assert.equal(log.reviewStalled(db, { minutes: 5, now: now + 10 * 60000 }).length, 0);

// 5. Se cuenta desde la ÚLTIMA vez que pasó a "Solicitado" (reintento).
setStatus('A', 'Solicitado'); // el operador vuelve a pedir
assert.equal(log.reviewStalled(db, { minutes: 5, now: Date.now() + 60000 }).length, 0);
assert.equal(log.reviewStalled(db, { minutes: 5, now: Date.now() + 6 * 60000 }).length, 1);

console.log('Historial: eventos, vigilancia 5 min, sin repetidos, reintento y repartidor encontrado OK');
