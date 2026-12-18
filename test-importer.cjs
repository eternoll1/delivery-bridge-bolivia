'use strict';
/**
 * PRUEBA AUTOMÁTICA — ejecutar con: node test-importer.cjs
 * Prueba importer.cjs con seis pedidos anonimizados: lotes, envolturas
 * (orders/data/...), alias de campos, errores y motivos de "solo consulta".
 * No usa el celular ni la base real. Si todo va bien imprime una línea con "OK".
 */
const assert = require('node:assert/strict');
const { parseOrders, normalize } = require('./importer.cjs');
// Reduced, anonymized fixtures based on the six provided orders; no customer PII.
const samples = [
  [
    4461762,
    'QPOS',
    'QPOS',
    'complete',
    250,
    'USD',
    46810,
    [-17.763038777965104, -63.19657802581787, -17.762835037277, -63.198382319752]
  ],
  [
    4461712,
    'QPOS',
    'QPOS',
    'complete',
    710,
    'USD',
    46807,
    [-17.763038777965104, -63.19657802581787, -17.767331947213, -63.196669030924]
  ],
  [
    4460813,
    'QPOS',
    'QPOS',
    'complete',
    1210,
    'USD',
    46810,
    [-17.7213560618854, -63.16383898258209, -17.71906502768, -63.157694832383]
  ],
  [
    4460073,
    'Motoclick',
    'Pollos de Oro Centro',
    'canceled',
    1360,
    'BOB',
    null,
    [-17.791308901264433, -63.18169277322085, -17.7968577, -63.17644719999999]
  ],
  [
    4501241,
    'Motoclick',
    'Pollos de Oro Busch',
    'complete',
    2120,
    'BOB',
    46810,
    [-17.77394234295635, -63.19143708121671, -17.7728419, -63.1765234]
  ],
  [
    4500129,
    'SAP',
    'SAP',
    'complete',
    8169.000000000001,
    'USD',
    46810,
    [-17.744473, -63.172723, -17.6992324, -63.18240509999999]
  ]
].map(
  (
    [id, orderProvider, storeName, status, meters_estimated_distance, currency, driverId, c],
    i
  ) => ({
    id,
    orderProvider,
    storeName,
    status,
    meters_estimated_distance,
    currency,
    driverId,
    driver_id: null,
    driverOrderStatus: driverId ? 'complete' : null,
    assignedDrivers: driverId ? [{ id: driverId, is_bot: 1 }] : [],
    orderStatus: [{ status: 'pending' }, { status }],
    is_canceled: 0,
    isTest: 0,
    customerName: ' Cliente de Prueba Á ',
    customerPhone: i < 3 ? '+591 70000000' : '70000000',
    from_latitude: c[0],
    from_longitude: c[1],
    to_latitude: c[2],
    to_longitude: c[3],
    from_address: 'Origen de prueba',
    to_address: 'Destino de prueba',
    details: i === 3 ? '[{"name":"Genérico"}]' : null,
    updatedAt: '2026-12-13T21:00:25Z'
  })
);
for (const text of [
  JSON.stringify(samples),
  samples.map(x => JSON.stringify(x)).join('\n\n'),
  samples.map(x => JSON.stringify(x)).join('\n-----\n'),
  '\ufeff' + JSON.stringify({ data: { orders: samples } })
]) {
  const result = parseOrders(text).map(normalize);
  assert.equal(result.length, 6);
  assert(result.every(x => !x.eligible && x.reasons.length > 0));
  assert.deepEqual(
    result.map(x => x.dist),
    [250, 710, 1210, 1360, 2120, 8169]
  );
  assert.equal(result[0].customer, 'Cliente de Prueba Á');
  assert.equal(result[0].phone, '+59170000000');
  assert.equal(result[3].status, 'canceled');
  assert.equal(result[0].currency, 'USD');
  assert.equal(result[3].currency, 'BOB');
}
const pending = {
  ...samples[0],
  id: 'TEST-031',
  status: 'pending',
  driverId: null,
  driverOrderStatus: null,
  assignedDrivers: [],
  orderStatus: []
};
assert(normalize(pending).eligible);
assert(!normalize({ ...pending, is_test: 1 }).eligible);
assert(!normalize({ ...pending, driver_id: 123 }).eligible);
assert(!normalize({ ...pending, orderStatus: [{ status: 'dispatched' }] }).eligible);
assert(!normalize({ ...pending, is_canceled: 1 }).eligible);
assert.throws(() => normalize({ ...pending, to_latitude: null }), /Coordenada invalida/);
assert.throws(() => parseOrders('{"id":1'), /JSON incompleto/);
assert.throws(() => parseOrders('{"data":[],"orders":[]}'), /ambigua/);
const alias = {
  ...pending,
  id: undefined,
  orderId: 'ALT-1',
  from_latitude: undefined,
  fromLatitude: String(pending.from_latitude),
  customerName: ' ',
  name_user: 'Cliente alternativo',
  customerPhone: null,
  phone_user: '+591 70000000'
};
assert.equal(normalize(alias).id, 'ALT-1');
assert(normalize(alias).eligible);
assert.equal(normalize(alias).customer, 'Cliente alternativo');
// Envío forzado (autorizado 17/12/2026): solo pedidos completados o con repartidor.
{
  const { forceable } = require('./importer.cjs');
  const done = [
    'Estado original: complete',
    'Tiene conductor o estado de conductor registrado',
    'Historial con despacho, entrega o cancelacion'
  ];
  assert.strictEqual(forceable(done), true);
  assert.strictEqual(forceable(['Estado original: delivered']), true);
  assert.strictEqual(forceable([]), false); // elegible: no hace falta forzar
  assert.strictEqual(forceable(['Pedido marcado como prueba']), false);
  assert.strictEqual(forceable([...done, 'Pedido marcado como prueba']), false);
  assert.strictEqual(forceable(['Estado original: canceled']), false);
  assert.strictEqual(forceable([...done, 'Cancelado']), false);
  assert.strictEqual(forceable([...done, 'Reembolso']), false);
  assert.strictEqual(forceable(['Retiro por cliente']), false);
  assert.strictEqual(forceable(['Asignacion en curso']), false);
}

console.log(
  'Importador: seis casos anonimizados, lotes, envolturas, aliases, errores y bloqueos y envío forzado OK'
);
module.exports = { samples, pending };
