'use strict';
/**
 * PRUEBA AUTOMÁTICA — ejecutar con: node test-reports.cjs
 * Prueba reports.cjs sobre una base temporal: fechas en hora de Bolivia,
 * filtros por periodo, bitácora, CSV, JSON y respaldo SQLite.
 * No usa el celular ni la base real. Si todo va bien imprime una línea con "OK".
 */
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const r = require('../src/core/reports.cjs');
const db = new DatabaseSync(':memory:');
db.exec(
  `CREATE TABLE shipments(id INTEGER PRIMARY KEY,order_id TEXT UNIQUE,order_name TEXT,customer TEXT,phone TEXT,branch TEXT,distance_m INTEGER,quote_cents INTEGER,final_cents INTEGER,payment TEXT,status TEXT,notes TEXT,created_at TEXT,updated_at TEXT);CREATE TABLE imported_orders(order_id TEXT PRIMARY KEY,source_status TEXT,eligible INTEGER,metadata TEXT);CREATE TABLE live_quotes(order_id TEXT PRIMARY KEY,route_url TEXT,data TEXT);CREATE TABLE detail_drafts_v24(order_id TEXT PRIMARY KEY,pickup TEXT,delivery TEXT);`
);
const add = db.prepare('INSERT INTO shipments VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
add.run(
  1,
  'TEST-1',
  'Pedido',
  'Cliente ficticio',
  '+59170000000',
  'Sucursal',
  990,
  1000,
  null,
  'Sin definir',
  'Cotizado',
  '',
  '2026-12-13T03:59:59Z',
  '2026-12-13T03:59:59Z'
);
r.installAudit(db);
r.installAudit(db);
assert.equal(db.prepare('SELECT COUNT(*) n FROM report_events').get().n, 1);
add.run(
  2,
  'TEST-2',
  'Pedido',
  'Cliente ficticio',
  '70000000',
  'Sucursal',
  2000,
  1200,
  1300,
  'Tarjeta',
  'Entregado',
  '',
  '2026-12-13T04:00:00Z',
  '2026-12-13T04:00:00Z'
);
db.prepare('INSERT INTO imported_orders VALUES(?,?,?,?)').run(
  'TEST-2',
  'pending',
  1,
  JSON.stringify({ from: 'Origen', to: 'Destino', coords: [-17, -63, -17.1, -63.1] })
);
db.prepare('INSERT INTO detail_drafts_v24 VALUES(?,?,?)').run('TEST-2', 'Recoger', 'Entregar');
db.prepare('INSERT INTO live_quotes VALUES(?,?,?)').run(
  'TEST-2',
  'https://example.com',
  JSON.stringify({ moto: 1200 })
);
db.prepare('UPDATE live_quotes SET data=? WHERE order_id=?').run(
  JSON.stringify({ moto: 1300 }),
  'TEST-2'
);
const p = r.period(new URLSearchParams('from=2026-12-13&to=2026-12-13'));
const d = r.buildReport(db, p);
assert.equal(d.records.length, 1);
assert.equal(d.records[0].order_id, 'TEST-2');
assert.equal(d.summary.final_cents, 1300);
assert.equal(d.records[0].pickup, 'Recoger');
assert.equal(r.day('2026-12-13T03:59:59Z'), '2026-12-12');
assert.equal(r.day('2026-12-13T04:00:00Z'), '2026-12-13');
const all = r.buildReport(db, r.period(new URLSearchParams()));
assert.equal(all.records.length, 2);
assert(
  all.events.some(
    e =>
      e.entity === 'live_quotes' &&
      e.action === 'update' &&
      JSON.parse(e.before_json.data).moto === 1200
  )
);
assert(r.csv(d).includes('Destino'));
assert(r.csv(d).includes('Entregar'));
assert.throws(() => r.period(new URLSearchParams('from=2026-02-31')));
assert.throws(() => r.period(new URLSearchParams('from=2026-12-14&to=2026-12-13')));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bridge-report-'));
try {
  const bk = r.backup(db, dir, true);
  assert(bk.created);
  assert(!r.backup(db, dir, true).created);
  const copy = new DatabaseSync(path.join(dir, bk.file));
  assert.equal(copy.prepare('SELECT COUNT(*) n FROM shipments').get().n, 2);
  assert.equal(copy.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
  copy.close();
  assert(r.backup(db, dir).created);
} finally {
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
console.log('Reportes: fechas Bolivia, filtros, bitacora, CSV, JSON y respaldo SQLite OK');
