'use strict';
/**
 * Pruebas de la API de Yango Delivery (providers/yango-api.cjs y
 * yango-envios.cjs) contra un SIMULADOR que responde como describe la
 * documentación oficial. No se conecta a Yango ni usa un token real.
 * Ejecutar: node test-yango-api.cjs
 */
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const reports = require('../src/core/reports.cjs');
const log = require('../src/core/order-log.cjs');
const api = require('../src/providers/yango-api.cjs');
const envios = require('../src/yango/yango-envios.cjs');

// --- Simulador de Yango ------------------------------------------------------
const calls = [];
let claimSeq = 0;
const claims = {}; // claim_id → { status, version, script: [estados siguientes] }
function fakeYango(url, init) {
  const u = new URL(url);
  const body = JSON.parse(init.body);
  calls.push({ path: u.pathname, query: Object.fromEntries(u.searchParams), body, headers: init.headers });
  const json = (status, data) => ({ ok: status < 400, status, json: async () => data });
  if (init.headers.Authorization !== 'Bearer TOKEN-PRUEBA') return json(401, { code: 'unauthorized', message: 'no' });
  const p = u.pathname.replace('/b2b/cargo/integration/v2/', '');
  if (p === 'check-price')
    return json(200, { price: '7.50', currency_rules: { code: 'BOB' }, eta: 12, distance_meters: 3200 });
  if (p === 'claims/create') {
    const id = 'c'.repeat(31) + ++claimSeq;
    claims[id] = { status: 'new', version: 1, script: ['estimating', 'ready_for_approval'] };
    return json(200, { id, status: 'new', version: 1 });
  }
  const c = claims[u.searchParams.get('claim_id')];
  if (!c) return json(404, { code: 'not_found', message: 'Claim not found' });
  if (p === 'claims/info') {
    if (c.script.length) c.status = c.script.shift();
    return json(200, {
      id: u.searchParams.get('claim_id'),
      status: c.status,
      version: c.version,
      pricing: { offer: { price: '8.00' } },
      performer_info: c.status === 'performer_found' ? { courier_name: 'Juan', car_number: '1234ABC' } : undefined
    });
  }
  if (p === 'claims/accept') {
    if (body.version !== c.version) return json(409, { code: 'old_version', message: 'old' });
    c.status = 'accepted';
    return json(200, { id: u.searchParams.get('claim_id'), status: 'accepted', version: c.version });
  }
  return json(404, { code: 'not_found' });
}

const cfg = { token: 'TOKEN-PRUEBA', host: 'https://b2b.delivery.yango.tech', sender: { nombre: 'Sucursal', telefono: '+59170000000', email: 'a@b.c' }, sending: true };

(async () => {
  // 1. Sin token: el proveedor no hace nada.
  const none = await api.provider.quote({ yangoApiConfig: () => ({ token: null }) }, { coords: [1, 2, 3, 4] });
  assert.equal(none.status, 'no_configurado');
  assert.equal(api.publicStatus({ token: null, host: 'x' }).configured, false);
  assert(!JSON.stringify(api.publicStatus(cfg)).includes('TOKEN'), 'el token nunca se expone');

  // 2. check-price: [longitud, latitud], token en Authorization, BOB → centavos.
  const q = await api.provider.quote(
    { yangoApiConfig: () => cfg, fetchImpl: fakeYango },
    { coords: [-17.804, -63.18, -17.785, -63.17], service: 'moto' }
  );
  assert.equal(q.status, 'ok');
  assert.equal(q.price_cents, 750);
  const cp = calls.at(-1);
  assert.equal(cp.path, '/b2b/cargo/integration/v2/check-price');
  assert.deepEqual(cp.body.route_points[0].coordinates, [-63.18, -17.804]);
  assert.equal(cp.body.requirements.taxi_class, 'courier');
  assert.equal(cp.headers['Accept-Language'], 'es');
  // auto → express
  await api.provider.quote({ yangoApiConfig: () => cfg, fetchImpl: fakeYango }, { coords: [-17.804, -63.18, -17.785, -63.17], service: 'auto' });
  assert.equal(calls.at(-1).body.requirements.taxi_class, 'express');
  // Token inválido → mensaje claro.
  const bad = await api.provider.quote({ yangoApiConfig: () => ({ ...cfg, token: 'X' }), fetchImpl: fakeYango }, { coords: [1, 2, 3, 4] });
  assert.equal(bad.status, 'error');
  assert(/Token de Yango/.test(bad.message));

  // --- Base con pedidos -----------------------------------------------------
  const db = new DatabaseSync(':memory:');
  db.exec(
    `CREATE TABLE shipments(id INTEGER PRIMARY KEY,order_id TEXT UNIQUE,order_name TEXT,customer TEXT,phone TEXT,branch TEXT,distance_m INTEGER,quote_cents INTEGER,final_cents INTEGER,payment TEXT,status TEXT,notes TEXT,created_at TEXT,updated_at TEXT);CREATE TABLE imported_orders(order_id TEXT PRIMARY KEY,source_status TEXT,eligible INTEGER,metadata TEXT);CREATE TABLE live_quotes(order_id TEXT PRIMARY KEY,route_url TEXT,data TEXT);CREATE TABLE detail_drafts_v24(order_id TEXT PRIMARY KEY,pickup TEXT,delivery TEXT);`
  );
  reports.installAudit(db);
  log.installLog(db);
  envios.installClaims(db);
  const order = id => {
    db.prepare("INSERT INTO shipments(order_id,order_name,customer,phone,branch,payment,status,notes,created_at,updated_at) VALUES(?,'P','Cliente','70000000','Sucursal','Sin definir','Pendiente','',?,?)").run(id, new Date().toISOString(), new Date().toISOString());
    return { order_id: id, coords: [-17.804, -63.18, -17.785, -63.17], from: 'Curuyuqui 3', to: 'Av. Brasil 60', customer: 'Cliente', phone: '70000000', branch: 'Sucursal', pickup: 'Recoger', delivery: 'Entregar' };
  };
  const status = id => db.prepare('SELECT status FROM shipments WHERE order_id=?').get(id).status;

  // 3. Protecciones: envío desactivado, falta remitente, más de 4.
  await assert.rejects(envios.createClaims(db, [order('X1')], 'moto', { cfg: { ...cfg, sending: false }, fetchImpl: fakeYango }), /desactivado/);
  await assert.rejects(envios.createClaims(db, [order('X2')], 'moto', { cfg: { ...cfg, sender: null }, fetchImpl: fakeYango }), /remitente/);
  await assert.rejects(envios.createClaims(db, [1, 2, 3, 4, 5].map(i => order('M' + i)), 'moto', { cfg, fetchImpl: fakeYango }), /Máximo 4/);

  // 4. Tres pedidos A LA VEZ: se crean y quedan listos para confirmar (sin pedir repartidor).
  const ids = ['A', 'B', 'C'];
  const created = await envios.createClaims(db, ids.map(order), 'moto', { cfg, fetchImpl: fakeYango, waitMs: 1 });
  assert(created.every(r => r.ok && r.status === 'ready_for_approval' && r.price_cents === 800));
  const body = calls.filter(c => c.path.endsWith('claims/create'))[0];
  assert(body.query.request_id.startsWith('A-'));
  assert.equal(body.body.route_points[0].type, 'source');
  assert.deepEqual(body.body.route_points[1].address.coordinates, [-63.17, -17.785]);
  assert.equal(body.body.route_points[0].contact.email, 'a@b.c');
  assert.equal(body.body.items[0].droppof_point, 2);
  assert(ids.every(id => status(id) === 'Pendiente'), 'crear no cambia el estado');

  // 5. No se duplica un pedido activo.
  const dup = await envios.createClaims(db, [{ ...order('Z'), order_id: 'A' }], 'moto', { cfg, fetchImpl: fakeYango, waitMs: 1 });
  assert(!dup[0].ok && /activo/.test(dup[0].error));

  // 6. Confirmar → "Solicitado" (empieza a contar el tiempo sin repartidor).
  const acc = await envios.acceptClaims(db, ids, { cfg, fetchImpl: fakeYango });
  assert(acc.every(r => r.ok));
  assert(ids.every(id => status(id) === 'Solicitado'));

  // 7. Seguimiento: A encuentra repartidor y entrega; B no encuentra repartidor.
  const cid = id => db.prepare('SELECT claim_id FROM yango_claims WHERE order_id=?').get(id).claim_id;
  claims[cid('A')].script = ['performer_found', 'delivered_finish'];
  claims[cid('B')].script = ['performer_not_found'];
  claims[cid('C')].script = ['performer_lookup'];
  await envios.trackClaims(db, { cfg, fetchImpl: fakeYango });
  assert.equal(status('A'), 'En camino');
  assert(/Juan/.test(log.orderLog(db, 'A').at(-1).detail));
  assert.equal(status('B'), 'En revisión');
  assert.equal(log.orderLog(db, 'B').at(-1).event, 'sin_repartidor');
  assert.equal(status('C'), 'Solicitado');
  await envios.trackClaims(db, { cfg, fetchImpl: fakeYango });
  assert.equal(status('A'), 'Entregado');
  // B ya es estado final: no se vuelve a consultar.
  const before = calls.length;
  claims[cid('B')].script = ['performer_found'];
  await envios.trackClaims(db, { cfg, fetchImpl: fakeYango });
  assert(!calls.slice(before).some(c => c.query.claim_id === cid('B')));

  console.log('Yango API: precio, token, coordenadas, protecciones, 3 pedidos a la vez, confirmar y seguimiento OK');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
