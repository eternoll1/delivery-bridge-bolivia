'use strict';
/**
 * Pruebas de v0.5.1 (sin celular ni base real):
 *  1. adb.cjs: tras un mini corte del USB espera al celular y repite UNA vez;
 *     un tiempo agotado no se repite (el comando pudo haberse ejecutado).
 *  2. automation-log.cjs: anota comandos sin el texto escrito (privacidad).
 *  3. quotes.quoteSnapshots: hora y precios de la última comparación.
 */
const assert = require('assert');
const { DatabaseSync } = require('node:sqlite');
const { createAdb, isDisconnected } = require('../src/android/adb.cjs');
const { createAutomationLog, summarize } = require('../src/android/automation-log.cjs');
const quotes = require('../src/core/quotes.cjs');

/** exec falso: responde según la lista `script` y anota cada llamada. */
function fakeExec(script) {
  const calls = [];
  const exec = (bin, args, opts, cb) => {
    calls.push(args.join(' '));
    const step = script.shift() || { out: 'ok' };
    setImmediate(() => cb(step.err || null, Buffer.from(step.out || ''), step.stderr || ''));
  };
  return { exec, calls };
}

(async () => {
  // --- 1. Reconexión de ADB ---------------------------------------------------
  assert.ok(isDisconnected("error: device 'X' not found"));
  assert.ok(isDisconnected('error: device offline'));
  assert.ok(isDisconnected('adb: no devices/emulators found'));
  assert.ok(!isDisconnected('Command failed: timeout'));

  // Corte: falla, espera al celular y repite el MISMO comando una vez.
  let f = fakeExec([
    { err: new Error('Command failed'), stderr: 'error: device offline' },
    { out: '' }, // wait-for-device
    { out: 'listo' }
  ]);
  let run = createAdb({ adb: 'adb', serial: 'S1', exec: f.exec });
  assert.strictEqual(String(await run(['shell', 'input', 'tap', '1', '2'])), 'listo');
  assert.deepStrictEqual(f.calls, [
    '-s S1 shell input tap 1 2',
    '-s S1 wait-for-device',
    '-s S1 shell input tap 1 2'
  ]);

  // Tiempo agotado: NO se repite.
  f = fakeExec([{ err: Object.assign(new Error('timeout'), { killed: true }), stderr: '' }]);
  run = createAdb({ adb: 'adb', exec: f.exec });
  await assert.rejects(run(['shell', 'input', 'tap', '1', '2']), e => e.status === 503);
  assert.deepStrictEqual(f.calls, ['shell input tap 1 2']); // sin serial: sin -s

  // El celular no vuelve: error claro y sin repetir el comando.
  f = fakeExec([
    { err: new Error('x'), stderr: "error: device 'S1' not found" },
    { err: new Error('timeout') }
  ]);
  run = createAdb({ adb: 'adb', serial: 'S1', exec: f.exec });
  await assert.rejects(run(['shell', 'ls']), /No hay celular conectado/);
  // Mensajes claros según lo que respondió adb (A72 + A26 conectados, sin autorizar…).
  {
    const { explainAdb } = require('../src/android/adb.cjs');
    assert.match(
      explainAdb('error: more than one device/emulator', new Error('x'), 12000),
      /más de un celular/
    );
    assert.match(explainAdb('error: device unauthorized.', new Error('x'), 12000), /autorizó/);
    assert.match(
      explainAdb('', Object.assign(new Error('spawn'), { code: 'ENOENT' }), 12000),
      /adb\.exe/
    );
    assert.match(explainAdb('', Object.assign(new Error('t'), { killed: true }), 12000), /12 s/);
  }
  assert.strictEqual(f.calls.length, 2);

  // --- 2. Registro de la automatización ---------------------------------------
  assert.strictEqual(
    summarize(['shell', 'input', 'text', 'Calle%sFalsa%s123']),
    'shell input text (15 caracteres)'
  );
  // Forma real de android-ui typeText: una sola cadena con comillas.
  assert.strictEqual(
    summarize(['shell', "input text 'Avenida%sGerman%sBusch%s6'"]),
    'shell input text (22 caracteres)'
  );
  const written = [];
  const log = createAutomationLog({
    dir: 'X',
    now: () => new Date('2026-12-17T14:00:00Z'),
    write: (file, text) => written.push([file.replace(/\\/g, '/'), text])
  });
  const base = async args => {
    if (args[1] === 'falla') throw new Error('ADB no responde');
    return 'ok';
  };
  base.fastReads = true;
  const traced = log.wrap(base, 'adb');
  assert.strictEqual(traced.fastReads, true);
  await traced(['shell', 'input', 'text', 'Av.%sSecreta']);
  await traced(['exec-out', 'screencap', '-p']); // el visor no se anota
  await assert.rejects(traced(['shell', 'falla']));
  assert.strictEqual(written.length, 2);
  assert.strictEqual(written[0][0], 'X/automatizacion-2026-12-17.log');
  assert.match(
    written[0][1],
    /^2026-12-17 10:00:00\.000 \[adb\] shell input text \(11 caracteres\) · \d+ ms\n$/
  );
  assert.ok(!written[0][1].includes('Secreta'));
  assert.match(written[1][1], /ERROR: ADB no responde/);

  // --- 3. Foto de la última comparación ---------------------------------------
  const db = new DatabaseSync(':memory:');
  quotes.installQuotes(db);
  const save = (order, provider, cents, at, extra = {}) =>
    quotes.saveQuote(db, order, {
      provider,
      service: 'moto',
      price_cents: cents,
      price_type: extra.type || 'real',
      status: extra.status || 'ok',
      at
    });
  // Comparación vieja (no cuenta) y comparación nueva de 9990001.
  save('9990001', 'yango', 500, '2026-12-17T10:00:00Z');
  save('9990001', 'yango', 600, '2026-12-17T14:00:00Z');
  save('9990001', 'uber', 400, '2026-12-17T14:00:30Z');
  save('9990001', 'estimacion', 300, '2026-12-17T14:00:31Z', { type: 'estimado' });
  save('9990001', 'indrive', null, '2026-12-17T14:01:00Z', { status: 'interferencia' });
  const snap = quotes.quoteSnapshots(db)['9990001'];
  assert.strictEqual(snap.provider, 'uber');
  assert.strictEqual(snap.price_cents, 400);
  assert.strictEqual(snap.at, '2026-12-17T14:00:30.000Z');
  assert.deepStrictEqual(
    snap.prices.map(p => p.provider + ' ' + p.price_cents),
    ['uber 400', 'yango 600']
  );

  // Delivery Agent: si no se puede instalar, se avisa UNA vez y no se reintenta.
  {
    const { createAgent } = require('../src/android/agent.cjs');
    const calls = [];
    const logs = [];
    const run = async args => {
      calls.push(args.join(' '));
      if (args[0] === 'install') throw new Error('INSTALL_FAILED_TEST');
      return Buffer.from(''); // sin instrumentación instalada
    };
    const ag = createAgent({ adb: 'adb', serial: () => 'S1', run, log: m => logs.push(m) });
    const apk = require('../src/android/agent.cjs').apkExists();
    assert.strictEqual(await ag.start(), false);
    const n = calls.length;
    assert.strictEqual(await ag.start(), false); // segunda vez: sin comandos nuevos
    assert.strictEqual(calls.length, n);
    assert.ok(ag.status().no_disponible);
    // Con la APK presente se intentó instalar; sin ella, ni siquiera se intenta.
    assert.strictEqual(
      calls.some(c => c.startsWith('install')),
      apk
    );
  }

  console.log(
    'Automatización: reconexión de ADB, registro sin datos personales y foto de cotización OK'
  );
})().catch(e => {
  console.error(e);
  process.exit(1);
});
