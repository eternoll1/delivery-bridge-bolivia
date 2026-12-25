'use strict';
/**
 * Pruebas del detector de uso manual (touch-guard.cjs) y de su efecto en el
 * comparador. No usan el celular: getevent se simula.
 */
const assert = require('assert');
const { EventEmitter } = require('events');
const { createTouchGuard, createParser } = require('../src/android/touch-guard.cjs');
const quotes = require('../src/core/quotes.cjs');

// 1. Parser: solo cuentan los dispositivos "humanos".
const seen = [];
const parse = createParser(d => seen.push(d));
[
  'add device 5: /dev/input/event5',
  '  name:     "grip_sensor"',
  'add device 9: /dev/input/event2',
  '  name:     "sec_touchscreen"',
  'add device 12: /dev/input/event7',
  '  name:     "gpio-keys"',
  '/dev/input/event5: EV_ABS       ABS_DISTANCE         00000001', // sensor de agarre: se ignora
  '/dev/input/event2: EV_SYN       SYN_REPORT           00000000', // separador: se ignora
  '/dev/input/event2: EV_ABS       ABS_MT_POSITION_X    0000021c', // dedo en la pantalla
  '/dev/input/event7: EV_KEY       KEY_VOLUMEDOWN       DOWN' // botón de volumen
].forEach(parse);
assert.deepEqual(seen, ['sec_touchscreen', 'gpio-keys']);

// 2. Detector con getevent simulado y reloj controlado.
let clock = 1000;
const child = new EventEmitter();
child.stdout = new EventEmitter();
child.kill = () => {};
const guard = createTouchGuard({ adb: 'adb', serial: 'X', spawn: () => child, now: () => clock });
guard.start();
assert.equal(guard.recentlyUsed(8000), false, 'sin toques: libre');
child.stdout.emit('data', Buffer.from('add device 9: /dev/input/event2\n  name:     "sec_touchscreen"\n'));
clock = 5000;
child.stdout.emit('data', Buffer.from('/dev/input/event2: EV_ABS ABS_MT_POSITION_X 0000021c\n'));
assert.equal(guard.recentlyUsed(8000), true);
clock = 14000;
assert.equal(guard.recentlyUsed(8000), false, 'pasaron 9 s: libre de nuevo');
assert.equal(guard.touchedSince(4000), true);
assert.equal(guard.touchedSince(6000), false);

// 3. wrap(): después de un toque ya no sale ningún comando ADB.
(async () => {
  const sent = [];
  const run = async args => (sent.push(args.join(' ')), Buffer.from(''));
  const since = 15000;
  const guarded = guard.wrap(run, since);
  await guarded(['shell', 'input', 'tap', '1', '1']);
  clock = 16000;
  child.stdout.emit('data', Buffer.from('/dev/input/event2: EV_ABS ABS_MT_POSITION_Y 00000100\n'));
  await assert.rejects(() => guarded(['shell', 'input', 'tap', '2', '2']), e => e.code === 'INTERFERENCIA' && e.status === 409);
  assert.deepEqual(sent, ['shell input tap 1 1'], 'el segundo toque no se envió');

  // 4. Comparador: celular en uso → no se usa; toque a mitad → resultado descartado.
  const phone = (id, onQuote) => ({ id, name: id, channel: 'android', enabled: true, priceType: 'real', services: ['moto'], quote: onQuote });
  const fakeGuard = (recent, touched) => ({ recentlyUsed: () => recent, touchedSince: () => touched, wrap: r => r });
  let called = false;
  const busy = await quotes.compare({
    ctx: { run, guard: fakeGuard(true, false) },
    order: { order_id: 'T' },
    providers: [phone('yango', async () => ((called = true), { status: 'ok', price_cents: 800 }))]
  });
  assert.equal(busy[0].status, 'interferencia');
  assert.equal(called, false, 'no se tocó el celular');
  const mid = await quotes.compare({
    ctx: { run, guard: fakeGuard(false, true) },
    order: { order_id: 'T' },
    providers: [phone('yango', async () => ({ status: 'ok', price_cents: 800 }))]
  });
  assert.equal(mid[0].status, 'interferencia');
  assert.equal(mid[0].price_cents, null, 'precio descartado');
  const free = await quotes.compare({
    ctx: { run, guard: fakeGuard(false, false) },
    order: { order_id: 'T' },
    providers: [phone('yango', async () => ({ status: 'ok', price_cents: 800 }))]
  });
  assert.equal(free[0].price_cents, 800);
  guard.stop();
  console.log('Detector de uso manual: parser, reloj, corte de comandos y comparador OK');
})().catch(e => {
  console.error(e);
  process.exit(1);
});
