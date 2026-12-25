'use strict';
/**
 * Pruebas de los adaptadores de Uber e inDrive con PANTALLAS REALES
 * capturadas en el Samsung A72 el 16/12/2026 (carpeta verificacion/pantallas/, con el
 * teléfono anonimizado). No usan el celular.
 * Ejecutar: node test-providers.cjs
 */
const assert = require('assert');
const fs = require('fs');
const { nodes } = require('../src/yango/yango-ui.cjs');
const ui = require('../src/android/android-ui.cjs');
const indrive = require('../src/providers/indrive.cjs');
const uber = require('../src/providers/uber.cjs');
const quotes = require('../src/core/quotes.cjs');

const screen = (name, pkg) => nodes(fs.readFileSync(__dirname + '/pantallas/' + name + '.xml', 'utf8'), pkg);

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

  // 6b. Uber 25/12/2026 (A72): "Opciones de entrega" legible con uiautomator, con Auto
  //     seleccionado: el precio de Auto está como texto dentro de su fila.
  const opt2 = uber.optionsFromNodes(screen('uber-opciones-legible', uber.PKG));
  assert.deepEqual(
    [opt2.from, opt2.to, opt2.moto, opt2.auto],
    ['Libertad Esquina', 'Manuel Güemes 10', 700, 2900]
  );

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

  // --- inDrive v0.5.2: destino por enlace geo:, servicio Entregas y otras localidades.
  {
    const ind = require('../src/providers/indrive.cjs');
    const PKG = ind.PKG;
    assert.strictEqual(ind.geoLink([-17.77, -63.19, -17.774383, -63.1869202]), 'geo:-17.774383,-63.1869202');
    assert.strictEqual(ind.geoLink([1, 2]), null);
    assert.strictEqual(ind.geoLink([0, 0, 'x', 1]), null);
    // Servicios tras el enlace: "Entregas" visible, oculta (hay que desplazar) y visible tras desplazar.
    let c = ind.classify(screen('indrive-servicios-geo', PKG));
    assert.strictEqual(c.kind, 'servicios');
    assert.strictEqual(c.entregas.text, 'Entregas');
    c = ind.classify(screen('indrive-servicios-sin-entregas', PKG));
    assert.strictEqual(c.kind, 'servicios');
    assert.strictEqual(c.entregas, null);
    assert.ok(ind.classify(screen('indrive-servicios-desplazada', PKG)).entregas);
    // "Entregas" recortado al borde de la lista (8 px de alto): no se toca.
    {
      const { nodes } = require('../src/yango/yango-ui.cjs');
      const xml = fs
        .readFileSync(__dirname + '/pantallas/indrive-servicios-sin-entregas.xml', 'utf8')
        .replace('text="Moto"', 'text="Entregas"');
      assert.strictEqual(ind.classify(nodes(xml, PKG)).entregas, null);
    }
    // Detalles con el destino puesto por coordenadas.
    c = ind.classify(screen('indrive-detalles-geo', PKG));
    assert.strictEqual(c.kind, 'detalles');
    assert.strictEqual(c.dropoff.text, 'Av. Busch 433 (Centro)');
    assert.strictEqual(c.price, 2060);
    // Caso real del cuelgue: "Germán Busch 433 · Cotoca" ya no es candidato.
    c = ind.classify(screen('indrive-ruta-cotoca', PKG));
    assert.strictEqual(c.kind, 'ruta');
    assert.strictEqual(c.items.find(i => i.km === 13.8).sub, 'Cotoca');
    const picks = ind.candidates(c.items, 'Avenida German Busch, 433').map(i => i.text + ' · ' + i.sub);
    assert.ok(!picks.some(p => /Cotoca|Montero/.test(p)), picks.join(' | '));
    assert.ok(ind.otherTown('Cotoca') && ind.otherTown('Montero') && !ind.otherTown('Norte'));
    assert.ok(!ind.otherTown('Santa Cruz de la Sierra') && !ind.otherTown(null));
    // El campo puede mostrar la búsqueda con espacios o mayúsculas.
    assert.ok(ind.fieldShows('Busch 6 ', 'busch 6'));
    assert.ok(!ind.fieldShows('Avenida German Busch 6', 'busch 7'));
    assert.ok(!ind.fieldShows('', 'busch 6'));
    // Recogidas aprendidas: se guardan en el archivo y se recuperan al reiniciar.
    {
      const os = require('os'),
        path = require('path');
      const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'indrive-')), 'recogidas.json');
      fs.writeFileSync(file, JSON.stringify({ 'avenida german busch 6': { query: 1, text: 'Avenida Busch 6' }, malo: { query: 'x' } }));
      ind.learnedPickups.clear();
      ind.useLearnedFile(file);
      assert.deepStrictEqual(ind.learnedPickups.get('avenida german busch 6'), { query: 1, text: 'Avenida Busch 6' });
      assert.ok(!ind.learnedPickups.has('malo'));
      ind.learnedPickups.clear();
    }
  }

  console.log('Proveedores: direcciones, inDrive (detalles, buscador, enlace geo, Entregas, localidades), Uber (editor, opciones, OCR) y ruta de Yango OK');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
