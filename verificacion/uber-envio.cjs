'use strict';
/**
 * Verificación del envío directo en Uber (src/providers/uber.cjs) con la pantalla
 * "Revisa la entrega" real del Samsung A72 (25/12/2026), anonimizada, y la
 * lectura OCR real del editor de entrega. No usa el celular.
 */
const assert = require('assert');
const fs = require('fs');
const { nodes } = require('../src/yango/yango-ui.cjs');
const uber = require('../src/providers/uber.cjs');

const xml = fs.readFileSync(__dirname + '/pantallas/uber-revisa-entrega.xml', 'utf8');
const route = { from: 'Libertad Esquina', to: 'Manuel Güemes 10' };

// 1. "Revisa la entrega": bloques de recogida y entrega, precio y botón final.
const rv = uber.review(nodes(xml, uber.PKG), route);
assert(rv && rv.ok, 'revisión reconocida');
assert.equal(rv.price, 700);
assert(rv.button, 'botón Confirmar entrega');
assert.deepEqual(rv.pickup.lines, ['Esperar en la acera • Tienda Ejemplo', 'Pedido de ejemplo']);
assert.deepEqual(rv.dropoff.lines, ['Espera en la puerta • Cliente', 'Entregar en la puerta']);

// Otra ruta: se reconoce la pantalla pero no coincide (nunca se pulsa).
assert.equal(uber.review(nodes(xml, uber.PKG), { from: 'Av Busch 1', to: 'Calle Prueba 9' }).ok, false);

// 2. Editor web de entrega leído por OCR (salida real del OCR de Windows).
const line = (x, y, w, h, text) => ({ x, y, w, h, text });
const ed = uber.webEditor([
  line(365, 135, 350, 30, 'Manuel Güemes 10'),
  line(53, 437, 301, 32, 'Contacto de entrega'),
  line(88, 523, 99, 23, 'Cliente'),
  line(54, 628, 290, 26, 'Nümero de teléfono'),
  line(784, 528, 220, 25, 'Agreqar contacto'),
  line(281, 724, 225, 22, '+591 70000000'),
  line(54, 1310, 425, 32, 'Instrucciones para la entrega'),
  line(130, 1411, 290, 26, 'Esperar junto a la acera'),
  line(89, 1561, 301, 38, 'Entregar en la puertal'),
  line(43, 1975, 957, 25, 'Confirmo que tengo permiso del destinatario para que la app de Uber envie un'),
  line(353, 2233, 375, 39, 'Guardar y continuar')
]);
assert.equal(ed.kind, 'dropoff');
assert.equal(ed.name.text, 'Cliente');
assert.equal(ed.phone.text, '+591 70000000');
assert.equal(ed.details.text, 'Entregar en la puertal');
assert.equal(ed.save.text, 'Guardar y continuar');

// Editor de recogida: sin nombre ni teléfono editables (son de la cuenta).
const pk = uber.webEditor([
  line(43, 472, 354, 25, 'Contacto de recolecci6n'),
  line(42, 519, 534, 30, 'Tienda Ejemplo • 70000000'),
  line(54, 1110, 417, 25, 'Instrucciones de recolecci6n'),
  line(129, 1210, 291, 28, 'Esperar junto a la acera'),
  line(86, 1368, 859, 30, 'Agrega detalles para ayudar al repartidor a encontrarte en la'),
  line(353, 2233, 375, 39, 'Guardar y continuar')
]);
assert.equal(pk.kind, 'pickup');
assert.equal(pk.name, null);
assert.equal(pk.phone, null);
assert(/^agrega detalles/i.test(pk.details.text));

// 3. Confirmación final: solo se pulsa con precio, ruta y mensajes iguales.
(async () => {
  const taps = [];
  const fakeRun = async args => {
    const s = args.join(' ');
    if (/dumpsys activity activities/.test(s))
      return Buffer.from('mResumedActivity: ActivityRecord{1 u0 com.ubercab/.Main t1}');
    if (/uiautomator dump/.test(s)) return Buffer.from(xml);
    if (/input tap/.test(s)) taps.push(s);
    return Buffer.from('');
  };
  const order = {
    route,
    name: 'Cliente',
    pickupMsg: 'Pedido de ejemplo',
    deliveryMsg: 'Entregar en la puerta'
  };
  const pause = async () => {};

  // Precio distinto al confirmado → no se pulsa.
  await assert.rejects(
    uber.requestSend({ run: fakeRun, pause }, { ...order, expected: 800 }),
    /precio de Uber cambió/
  );
  // Mensaje distinto → no se pulsa.
  await assert.rejects(
    uber.requestSend({ run: fakeRun, pause }, { ...order, deliveryMsg: 'Otro mensaje distinto del pedido', expected: 700 }),
    /no coinciden/
  );
  assert.equal(taps.length, 0, 'nada pulsado');

  // Todo igual → se pulsa UNA vez "Confirmar entrega".
  const done = await uber.requestSend({ run: fakeRun, pause }, { ...order, expected: 700 });
  assert.equal(taps.length, 1);
  assert(done.tapped);
  console.log('Uber envío: revisión, editores web y confirmación final OK');
})().catch(e => {
  console.error(e);
  process.exit(1);
});
