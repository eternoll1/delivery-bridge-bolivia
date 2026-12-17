'use strict';
/**
 * Pruebas de los adaptadores de Uber e inDrive con PANTALLAS REALES
 * capturadas en el Samsung A72 el 16/12/2026 (carpeta fixtures/, con el
 * teléfono anonimizado). No usan el celular.
 * Ejecutar: node test-providers.cjs
 */
const assert = require('assert');
const fs = require('fs');
const { nodes } = require('./yango-ui.cjs');
const ui = require('./android-ui.cjs');
const indrive = require('./providers/indrive.cjs');
const uber = require('./providers/uber.cjs');
const quotes = require('./quotes.cjs');

const screen = (name, pkg) => nodes(fs.readFileSync(__dirname + '/fixtures/' + name + '.xml', 'utf8'), pkg);

(async () => {
  // 1. Direcciones escritas de forma distinta por cada app.
  assert(ui.sameAddress('Calle Curuyuqui, 3', 'Curuyuqui 3 (Santa Cruz de la Sierra)'));
  assert(ui.sameAddress('Avenida Brasil, 60', 'Avenida Brasil 60'));
  assert(!ui.sameAddress('Avenida Brasil, 60', 'Calle Brasil 61'));
  assert(!ui.sameAddress('', ''));
  assert(ui.similarity('Padre Jose Arce 13', 'Padre José Arce 13') === 1);
  assert(ui.similarity('Ubicaciön', 'Ubicación') > 0.8); // error típico de OCR
  assert.equal(ui.distanceKm('552,7 km'), 552.7);
  assert.equal(ui.distanceKm('60 m'), 0.06);

  // 2. inDrive — "Detalles de la solicitud": origen, destino y precio "desde".
  const det = indrive.classify(screen('indrive-detalles', indrive.PKG));
  assert.equal(det.kind, 'detalles');
  assert(ui.sameAddress(det.pickup.text, 'Calle Curuyuqui, 3'));
  assert(ui.sameAddress(det.dropoff.text, 'Saturnino Saucedo, 2795'));
  assert.equal(det.price, 1090);
  assert.equal(indrive.priceFrom('desde Bs10,4'), 1040);
  assert.equal(indrive.priceFrom('desde Bs 12'), 1200);
  assert.equal(indrive.priceFrom('Ofrece tu precio'), null);

  // 3. inDrive — buscador: la misma dirección aparece en otras ciudades
  //    (423 km, 552 km); se elige la de Santa Cruz (la más cercana, < 60 km).
  const bus = indrive.classify(screen('indrive-buscador', indrive.PKG));
  assert.equal(bus.kind, 'ruta');
  assert(bus.items.length >= 3);
  const pick = indrive.chooseItem(bus.items, 'Avenida Brasil, 60');
  assert(pick && pick.km < 60, 'debe elegir la dirección local');
  assert.equal(indrive.chooseItem(bus.items, 'Avenida Inexistente 1'), null);

  // 3b. Caso real: "Agustín Saavedra 464" solo existe en MONTERO (50,9 km) → no se elige.
  const mont = indrive.classify(screen('indrive-buscador-montero', indrive.PKG));
  assert.equal(mont.items[0].km, 50.9);
  assert.equal(indrive.chooseItem(mont.items, 'Agustín Saavedra, 464'), null);
  assert.equal(indrive.cityOf('Calle Agustín Saavedra 464 (Montero)'), 'montero');
  assert.equal(indrive.cityOf('Curuyuqui 3'), null);
  assert.equal(indrive.candidates(mont.items, 'Agustín Saavedra, 464').length, 0, 'Montero queda fuera por distancia');

  // 3b'. Cambio de inDrive (16/12/2026, misma versión 5.197.0): identificadores
  //      sin el prefijo del paquete y campos "De X" / "A Y" con la última ruta.
  const menu2 = indrive.classify(screen('indrive-menu-2026-12', indrive.PKG));
  assert.equal(menu2.kind, 'menu', 'menú con id "widget_services_grid_item_courier" sin prefijo');
  const ini = indrive.classify(screen('indrive-inicio-2026-12', indrive.PKG));
  assert.equal(ini.kind, 'inicio');
  assert.equal(ini.from.text, 'Curuyuqui 3');
  assert.equal(ini.to.text, 'Avenida Brasil 60');
  assert.equal(ui.byId([{ 'resource-id': 'x:id/abc' }, { 'resource-id': 'abc' }, { 'resource-id': 'zabc' }], 'abc').length, 2);

  // 3c. Direcciones ambiguas: candidatos parecidos y variantes de búsqueda.
  const target = 'Agustín Saavedra, 464';
  assert(indrive.looseAddress('A. Saavedra 464', target), '"A." es la inicial de Agustín');
  assert(indrive.looseAddress('Calle Saavedra 464', target), 'puede omitir el nombre');
  assert(!indrive.looseAddress('Z. Saavedra 464', target), '"Z." es otra calle');
  assert(!indrive.looseAddress('A. Saavedra 465', target), 'otra altura');
  assert(!indrive.looseAddress('Saavedra', target), 'sin altura no vale');
  assert.deepEqual(indrive.queries(target), ['Agustín Saavedra 464', 'saavedra 464']);
  assert.deepEqual(indrive.queries('Avenida Brasil, 60'), ['Avenida Brasil 60']);
  const items = [
    { text: 'Z. Saavedra 464', km: 3 },
    { text: 'A. Saavedra 464', km: 5 },
    { text: 'Saavedra 464', km: 2 },
    { text: 'Agustín Saavedra 464', km: 9 },
    { text: 'Agustín Saavedra 464', km: 50.9 }
  ];
  const cands = indrive.candidates(items, target);
  assert.deepEqual(
    cands.map(c => [c.text, c.km, c.exact]),
    [
      ['Agustín Saavedra 464', 9, true],
      ['Saavedra 464', 2, false],
      ['A. Saavedra 464', 5, false]
    ],
    'exactas primero, luego parecidas por cercanía; sin "Z." ni la de Montero'
  );
  assert.deepEqual(
    indrive.candidates(items, target, ['Agustín Saavedra 464', 'Saavedra 464']).map(c => c.text),
    ['A. Saavedra 464'],
    'los descartados en el mapa no se repiten'
  );

  // 3d. Verificación en el mapa con los marcadores reales de "Detalles".
  //     A (348,1106) → B (870,719): en pantalla apunta a 53° (noreste).
  const detNodes = det.nodes;
  const mk = indrive.markers(detNodes);
  assert.deepEqual(mk, { a: [348, 1106], b: [870, 719] });
  assert.equal(Math.round(indrive.screenBearing(mk.a, mk.b)), 53);
  assert.equal(Math.round(indrive.screenBearing([0, 0], [0, -10])), 0, 'arriba = norte');
  assert.equal(Math.round(indrive.screenBearing([0, 0], [10, 0])), 90, 'derecha = este');
  // Destino ~1 km al este y ~745 m al norte → rumbo real ≈ 53°.
  const ne = [-17.8, -63.18, -17.8 + 745 / 110574, -63.18 + 1000 / (Math.cos((17.8 * Math.PI) / 180) * 111320)];
  const okCheck = indrive.routeCheck(detNodes, ne);
  assert.equal(okCheck.ok, true, JSON.stringify(okCheck));
  assert(okCheck.diff <= 2);
  // Misma calle en otro lugar (destino al suroeste) → no coincide.
  const sw = [ne[0], ne[1], ne[0] - (ne[2] - ne[0]), ne[1] - (ne[3] - ne[1])];
  assert.equal(indrive.routeCheck(detNodes, sw).ok, false);
  // Ruta muy corta, sin coordenadas o sin marcadores → no se puede verificar.
  assert.equal(indrive.routeCheck(detNodes, [-17.8, -63.18, -17.8005, -63.18]).ok, null);
  assert.equal(indrive.routeCheck(detNodes, undefined).ok, null);
  assert.equal(indrive.routeCheck(screen('indrive-buscador', indrive.PKG), ne).ok, null);

  // 4. inDrive sin direcciones de Yango: no toca el celular.
  const noRoute = await indrive.provider.quote({ run: () => assert.fail('no debe usar ADB') }, {});
  assert.equal(noRoute.status, 'sin_datos');

  // 5. Uber — editor de direcciones: arriba origen, abajo destino, resultados.
  const ed = uber.editor(screen('uber-editor', uber.PKG));
  assert(ed, 'editor reconocido');
  assert.equal(ed.pickup.focused, 'true');
  assert.equal(ed.pickup.text, '-17.785,-63.17');
  assert.equal(ed.results[0].title, 'Padre Jose Arce 13');
  assert(!ed.results.some(r => /obten mas/.test(ui.fold(r.node['content-desc']))));

  // 6. Uber — "Opciones de entrega" leída con uiautomator: Moto y Auto.
  const opt = uber.optionsFromNodes(screen('uber-opciones', uber.PKG));
  assert.deepEqual([opt.from, opt.to, opt.moto, opt.auto], ['Av Santos Dumont 300', 'Saavedra 464', 600, 1300]);
  assert(opt.tap);

  // 7. Uber — la misma pantalla leída por OCR (salida real del OCR de Windows).
  const lines = [
    [427, 132, 269, 18, 'Av Santos Dumont 300'],
    [444, 165, 193, 22, 'Saavedra 464'],
    [349, 1505, 382, 35, 'Opciones de entrega'],
    [241, 1627, 86, 26, 'Auto'],
    [903, 1803, 69, 20, 'Bs 13'],
    [941, 1991, 61, 24, 'Bs6'],
    [242, 1992, 80, 24, 'Moto']
  ].map(([x, y, w, h, text]) => ({ x, y, w, h, text }));
  const o2 = uber.options(lines);
  assert.deepEqual([o2.from, o2.to, o2.moto, o2.auto], ['Av Santos Dumont 300', 'Saavedra 464', 600, 1300]);
  assert.equal(uber.options(lines.filter(l => l.text !== 'Opciones de entrega')), null);

  // 8. Uber sin coordenadas: no toca el celular.
  const noCoords = await uber.provider.quote({ run: () => assert.fail('no debe usar ADB') }, {});
  assert.equal(noCoords.status, 'sin_datos');

  // 9. El comparador pasa a inDrive las direcciones que resolvió Yango.
  let seen = null;
  const fake = (id, r) => ({ id, name: id, channel: 'android', priceType: 'real', enabled: true, quote: async (c, o) => r(o) });
  await quotes.compare({
    ctx: {},
    order: { coords: [1, 2, 3, 4] },
    providers: [
      fake('yango', () => ({ status: 'ok', price_cents: 700, extra: { route: { from: 'A 1', to: 'B 2' } } })),
      fake('indrive', o => ((seen = o.route), { status: 'ok', price_cents: 900 }))
    ]
  });
  assert.deepEqual(seen, { from: 'A 1', to: 'B 2' });

  console.log('Proveedores: direcciones, inDrive (detalles, buscador), Uber (editor, opciones, OCR) y ruta de Yango OK');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
