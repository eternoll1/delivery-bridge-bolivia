'use strict';
/**
 * PRUEBA AUTOMÁTICA — ejecutar con: node test-importer.cjs
 * Prueba importer.cjs con seis pedidos anonimizados: lotes, envolturas
 * (orders/data/...), alias de campos, errores y motivos de "solo consulta".
 * No usa el celular ni la base real. Si todo va bien imprime una línea con "OK".
 */
const assert = require('node:assert/strict');
const { parseOrders, normalize } = require('../src/core/importer.cjs');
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
// Ubicaciones por coordenadas o Google Maps (22/12/2026).
{
  const { parseLocation, isShortMapsLink } = require('../src/core/importer.cjs');
  assert.deepStrictEqual(parseLocation('-17.7853, -63.1812'), [-17.7853, -63.1812]);
  assert.deepStrictEqual(parseLocation('-17.7853 -63.1812'), [-17.7853, -63.1812]);
  assert.deepStrictEqual(
    parseLocation(
      'https://www.google.com/maps/place/Tienda/@-17.78,-63.18,17z/data=!3m1!4b1!4m6!3m5!8m2!3d-17.7836!4d-63.1821'
    ),
    [-17.7836, -63.1821]
  );
  assert.deepStrictEqual(
    parseLocation('https://www.google.com/maps?q=-17.7851,-63.1802'),
    [-17.7851, -63.1802]
  );
  assert.deepStrictEqual(
    parseLocation('https://www.google.com/maps/search/-17.7851,+-63.1802?entry=tts'),
    [-17.7851, -63.1802]
  );
  assert.deepStrictEqual(
    parseLocation('https://www.google.com/maps/@-17.79,-63.17,15z'),
    [-17.79, -63.17]
  );
  assert.strictEqual(parseLocation('https://maps.google.com/?q=Plaza+principal'), null);
  assert.strictEqual(parseLocation('0, 0'), null);
  assert.strictEqual(parseLocation('-95, 10'), null);
  assert(isShortMapsLink('https://maps.app.goo.gl/AbCd123'));
  assert(!isShortMapsLink('https://www.google.com/maps/@-17.79,-63.17,15z'));
  // Pedido con ubicaciones escritas en lugar de latitud/longitud.
  const o = normalize({
    id: 'M-1',
    from_location: '-17.7836, -63.1821',
    to_location: 'https://www.google.com/maps?q=-17.7851,-63.1802',
    customerName: 'Cliente Prueba',
    customerPhone: '70000000',
    status: 'pending'
  });
  assert.deepStrictEqual(o.coords, [-17.7836, -63.1821, -17.7851, -63.1802]);
  assert(o.url.includes('start-lat=-17.7836') && o.url.includes('end-lon=-63.1802'));
  assert.throws(
    () =>
      normalize({
        id: 'M-2',
        from_location: 'https://maps.app.goo.gl/x',
        to_location: '1,1',
        customerName: 'A',
        customerPhone: '70000000'
      }),
    /Enlace corto/
  );
  assert.throws(
    () =>
      normalize({
        id: 'M-3',
        from_location: 'cerca de la plaza',
        to_location: '1,1',
        customerName: 'A',
        customerPhone: '70000000'
      }),
    /no reconocida/
  );
}

console.log(
  'Importador: seis casos anonimizados, lotes, envolturas, aliases, errores, bloqueos y ubicaciones (coordenadas / Google Maps) OK'
);
module.exports = { samples, pending };
