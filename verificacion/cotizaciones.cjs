'use strict';
/**
 * PRUEBA AUTOMÁTICA — ejecutar con: node test-quotes.cjs
 * Prueba lo nuevo de la v0.4.0:
 *  - enlace de Yango con tariffClass=courier
 *  - lectura de pantalla en 1 comando (y respaldo con archivo)
 *  - huella de pantalla con origen y destino
 *  - modo rápido: acepta ruta nueva sin pulsar Atrás; si la ruta es la misma
 *    que antes, recurre al modo seguro
 *  - lectura previa cuando otra app (Uber) impide leer la pantalla
 *  - estimación interna (recta de mínimos cuadrados)
 *  - comparador: celular en fila, resto en paralelo, tiempo límite,
 *    reutilización y elección del más barato (nunca la estimación)
 * No usa el celular ni la base real. Si todo va bien imprime una línea con "OK".
 */
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { openAndQuote, dumpXml, inspect, signatureOf, nodes } = require('../src/yango/yango-ui.cjs');
const { routeUrl } = require('../src/providers/yango.cjs');
const { fit, provider: estimacion } = require('../src/providers/estimacion.cjs');
const quotes = require('../src/core/quotes.cjs');

// --- Pantallas simuladas de Yango -------------------------------------------
const node = (label, clickable = false) =>
  `<node package="com.yandex.yango" text="" content-desc="${label}" clickable="${clickable}" enabled="true" bounds="[707,1829][853,1903]"/>`;
const xml = (...items) => `<?xml version="1.0"?><hierarchy>${items.join('')}</hierarchy>`;
const route = (dest, price = 7) =>
  xml(
    node('Enviar un paquete'),
    node('Tu dirección, Calle Curuyuqui, 3,'),
    node(`Yendo a, ${dest} , • 6 min`),
    node('Envíos'),
    node(`Servicio Envíos en moto, Bs${price} , Irá por ti a las 2 min`, true),
    node('Ingresar detalles')
  );
const home = xml(node('¿A dónde vamos?'));

/** Celular simulado: cada lectura de pantalla consume el siguiente estado. */
const mock = (states, { foreground = 'com.yandex.yango' } = {}) => {
  const commands = [];
  return {
    commands,
    run: async args => {
      commands.push(args.join(' '));
      if (args[0] === 'exec-out') {
        const s = states.shift();
        if (s === 'NO_IDLE') return Buffer.from('ERROR: could not get idle state.');
        return Buffer.from((s || home) + 'UI hierchary dumped to: /dev/tty');
      }
      if (args[1] === 'uiautomator') return Buffer.from('ERROR: could not get idle state.');
      if (args[1] === 'dumpsys')
        return Buffer.from(`  topResumedActivity=ActivityRecord{abc u0 ${foreground}/.Main t1}`);
      return Buffer.from('Status: ok');
    }
  };
};
const fast = { fast: true, pause: async () => {} };

(async () => {
  // 1. Enlace con tariffClass=courier (sin duplicarlo si ya viene).
  const u = 'https://yango.go.link/route?start-lat=1&start-lon=2&end-lat=3&end-lon=4';
  assert.equal(new URL(routeUrl(u)).searchParams.get('tariffClass'), 'courier');
  assert.equal(routeUrl(u + '&tariffClass=x').match(/tariffClass/g).length, 1);

  // 2. Lectura en 1 comando: se recorta el texto que añade uiautomator al final.
  let m = mock([route('Avenida Brasil, 60')]);
  const x = await dumpXml(m.run);
  assert(x.endsWith('</hierarchy>'));
  assert.equal(m.commands.length, 1);

  // 3. La huella incluye el destino (sin minutos) y direcciones legibles.
  const a = inspect(route('Avenida Brasil, 60'));
  const b = inspect(route('Saturnino Saucedo, 2795'));
  assert.notEqual(a.signature, b.signature);
  assert.equal(signatureOf(nodes(route('X', 7))), signatureOf(nodes(route('X', 9))));
  assert.equal(a.to, 'Avenida Brasil, 60');
  assert.equal(a.from, 'Calle Curuyuqui, 3');

  // 4. Modo rápido, ruta nueva: sin pulsar Atrás, dos lecturas iguales.
  m = mock([route('Ruta vieja', 6), route('Ruta nueva', 9), route('Ruta nueva', 9)]);
  let r = await openAndQuote(m.run, u, s => s, fast);
  assert.equal(r.mode, 'rapido');
  assert.equal(r.quote.moto, 900);
  assert.equal(r.quote.route.to, 'Ruta nueva');
  assert(!m.commands.some(c => c.includes('keyevent 4')), 'no debe pulsar Atrás');

  // 5. Modo rápido, misma ruta que antes: recurre al modo seguro (pulsa Atrás).
  m = mock([route('Igual'), route('Igual'), route('Igual'), route('Igual'), home, route('Igual'), route('Igual')]);
  r = await openAndQuote(m.run, u, s => s, fast);
  assert.equal(r.mode, 'rapido->seguro');
  assert.equal(r.quote.moto, 700);
  assert(m.commands.some(c => c.includes('keyevent 4')));

  // 6. Otra app delante impide leer (Uber): igual se cotiza Yango.
  m = mock(['NO_IDLE', route('Destino'), route('Destino')], { foreground: 'com.ubercab' });
  r = await openAndQuote(m.run, u, s => s, fast);
  assert.equal(r.quote?.moto, 700);
  // ...pero si delante está Yango y no se puede leer, no se arriesga: modo seguro.
  m = mock(['NO_IDLE', 'NO_IDLE', 'NO_IDLE', 'NO_IDLE', 'NO_IDLE', 'NO_IDLE', 'NO_IDLE', 'NO_IDLE']);
  r = await openAndQuote(m.run, u, s => s, fast);
  assert.equal(r.quote, null);

  // 7. Estimación interna.
  assert.equal(fit([{ km: 1, cents: 500 }]), null);
  const pts = [1, 2, 3, 4, 5].map(km => ({ km, cents: 400 + 100 * km }));
  const f = fit(pts);
  assert(Math.abs(f.a - 400) < 1e-6 && Math.abs(f.b - 100) < 1e-6);
  let e = await estimacion.quote({ history: () => pts }, { distance_m: 3000 });
  assert.equal(e.status, 'ok');
  assert.equal(e.price_cents, 700);
  e = await estimacion.quote({ history: () => pts }, { distance_m: null });
  assert.equal(e.status, 'sin_datos');

  // 8. Comparador: celular en fila, el resto en paralelo; errores y tiempo límite.
  const order_ = [];
  const fake = (id, channel, ms, result) => ({
    id,
    name: id,
    service: 's',
    channel,
    priceType: id === 'est' ? 'estimado' : 'real',
    enabled: true,
    canPrepare: id === 'a1',
    async quote() {
      order_.push('inicio ' + id);
      await new Promise(res => setTimeout(res, ms));
      order_.push('fin ' + id);
      if (result instanceof Error) throw result;
      return result;
    }
  });
  const providers = [
    fake('a1', 'android', 30, { status: 'ok', price_cents: 1500 }),
    fake('a2', 'android', 10, { status: 'ok', price_cents: 1300 }),
    fake('web', 'web', 500, { status: 'ok', price_cents: 1000 }),
    fake('est', 'local', 5, { status: 'ok', price_cents: 200 }),
    fake('bad', 'local', 5, new Error('fallo'))
  ];
  const res = await quotes.compare({ ctx: {}, order: {}, providers, timeoutMs: 100 });
  assert.deepEqual(res.map(x => x.provider), ['a1', 'a2', 'web', 'est', 'bad']);
  assert(order_.indexOf('fin a1') < order_.indexOf('inicio a2'), 'el celular va en fila');
  assert(order_.indexOf('inicio est') < order_.indexOf('fin a1'), 'lo local va en paralelo');
  assert.equal(res[2].status, 'error'); // superó el tiempo límite
  assert.equal(res[4].status, 'error');
  assert.equal(res[0].can_prepare, true);
  assert.equal(quotes.cheapest(res), 'a2'); // la estimación (Bs 2) nunca se elige
  // Reutilización: no vuelve a ejecutar el adaptador.
  order_.length = 0;
  const res2 = await quotes.compare({
    ctx: {},
    order: {},
    providers: providers.slice(0, 1),
    cached: { a1: { provider: 'a1', status: 'ok', price_cents: 1400 } }
  });
  assert.equal(res2[0].reused, true);
  assert.equal(order_.length, 0);

  // 9. inDrive y Uber sin direcciones/coordenadas: "sin_datos" sin tocar el celular.
  const real = await quotes.compare({
    ctx: { history: () => pts },
    order: { distance_m: 2000 },
    providers: quotes.PROVIDERS.filter(p => !['yango', 'yango_api'].includes(p.id))
  });
  assert.deepEqual(real.map(x => x.status), ['sin_datos', 'sin_datos', 'ok']);

  // 10. Historial en SQLite.
  const db = new DatabaseSync(':memory:');
  quotes.installQuotes(db);
  for (const q of res) quotes.saveQuote(db, 'P1', q);
  const h = quotes.latestQuotes(db, 'P1');
  assert.equal(h.history.length, 5);
  assert(h.history.every(q => q.age_s >= 0));

  // 11. Elección del operador (provider_choices).
  const cdb = new DatabaseSync(':memory:');
  quotes.installQuotes(cdb);
  quotes.installQuotes(cdb); // idempotente: no falla al reiniciar el servidor
  const now = Date.now();
  const at = new Date(now).toISOString();
  const row = (provider, price, extra = {}) => ({
    provider, service: 'moto', price_cents: price, price_type: 'real',
    status: 'ok', message: null, duration_ms: 1, at, ...extra
  });
  quotes.saveQuote(cdb, 'C1', row('yango', 700));
  quotes.saveQuote(cdb, 'C1', row('uber', 900));
  quotes.saveQuote(cdb, 'C1', row('estimacion', 500, { price_type: 'estimado' }));
  // Flujo separado de auto: solo Yango cotizó en auto.
  quotes.saveQuote(cdb, 'C1', row('yango', 1500, { service: 'auto' }));
  // Las filas de auto no se mezclan con las de moto.
  assert.equal(quotes.latestQuotes(cdb, 'C1').latest.length, 3);
  assert.equal(quotes.latestQuotes(cdb, 'C1', 30, 'auto').latest.length, 1);
  // Filas antiguas (v0.4.0) con texto de servicio cuentan como moto.
  assert.equal(quotes.serviceOf({ service: 'Envíos en moto' }), 'moto');
  // Elegir Uber aunque Yango sea más barato: se guarda, con la mejor opción del momento.
  const c1 = quotes.chooseProvider(cdb, 'C1', 'uber', 'moto', now);
  assert.equal(c1.provider, 'uber');
  assert.equal(c1.price_cents, 900);
  assert.equal(c1.best_provider, 'yango'); // la estimación (500) nunca es "mejor opción"
  assert.equal(c1.best_cents, 700);
  assert.equal(c1.options.length, 3);
  // Auto de Yango.
  assert.equal(quotes.chooseProvider(cdb, 'C1', 'yango', 'auto', now).price_cents, 1500);
  assert.equal(quotes.latestQuotes(cdb, 'C1', 30, 'auto').choice.service, 'auto');
  assert.equal(quotes.latestQuotes(cdb, 'C1').choice.provider, 'uber'); // la de moto sigue intacta
  // Rechazos: sin precio de auto, estimación, proveedor desconocido, cotización vieja.
  assert.throws(() => quotes.chooseProvider(cdb, 'C1', 'uber', 'auto', now), /auto/);
  assert.throws(() => quotes.chooseProvider(cdb, 'C1', 'estimacion', 'moto', now), /estimaci/i);
  assert.throws(() => quotes.chooseProvider(cdb, 'C1', 'otro', 'moto', now), /desconocido/);
  assert.throws(() => quotes.chooseProvider(cdb, 'C1', 'yango', 'bici', now), /moto o auto/);
  assert.throws(
    () => quotes.chooseProvider(cdb, 'C1', 'yango', 'moto', now + (quotes.CHOICE_MAX_AGE_S + 60) * 1000),
    /Compara de nuevo/
  );
  assert.equal(cdb.prepare('SELECT COUNT(*) n FROM provider_choices').get().n, 2);

  // 12. Comparar en auto: la estimación no participa; Yango devuelve su precio de auto.
  const autoRes = await quotes.compare({
    ctx: { history: () => pts },
    order: { distance_m: 2000 },
    service: 'auto',
    providers: quotes.PROVIDERS.filter(p => !['yango', 'yango_api'].includes(p.id))
  });
  assert.equal(autoRes.find(x => x.provider === 'estimacion').status, 'no_disponible');
  assert(autoRes.every(x => x.service === 'auto'));
  const yAuto = require('../src/providers/yango.cjs').toResult({ quote: { moto: 700, auto: 1500 } }, 'auto');
  assert.equal(yAuto.price_cents, 1500);
  assert.equal(require('../src/providers/yango.cjs').toResult({ quote: { moto: 700, auto: null } }, 'auto').status, 'sin_tarifa');
  await assert.rejects(quotes.compare({ ctx: {}, order: {}, service: 'bici' }), /moto o auto/);

  console.log('Cotizaciones: courier, lectura rapida, huella, modo rapido, otra app, estimacion, comparador, historial, eleccion y moto/auto OK');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
