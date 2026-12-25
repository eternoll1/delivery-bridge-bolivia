'use strict';
/**
 * PRUEBA AUTOMÁTICA — ejecutar con: node test-ui.cjs
 * Prueba yango-ui.cjs: reconocimiento de la pestaña Envíos, lectura de
 * precios, rechazo de una ruta vieja y pantalla no reconocida.
 * No usa el celular ni la base real. Si todo va bien imprime una línea con "OK".
 */
const assert = require('node:assert/strict');
const { inspect, openAndQuote } = require('../src/yango/yango-ui.cjs');
const node = (label, clickable = false) =>
  `<node package="com.yandex.yango" text="" content-desc="${label}" clickable="${clickable}" enabled="true" bounds="[707,1829][853,1903]"/>`;
const xml = (...items) => `<?xml version="1.0"?><hierarchy>${items.join('')}</hierarchy>`;
const route = (price = 23) =>
  xml(
    node('Enviar un paquete'),
    node('Envíos'),
    node(`Servicio Envíos en moto, Mayor demanda, Bs${price}&#8239;, Irá por ti a las 4 min`, true),
    node('Servicio Envíos en auto, Bs37, Irá por ti a las 9 min', true),
    node('Servicio Cargo, desde Bs89', true),
    node('Ingresar detalles')
  );
const home = xml(node('¿A dónde vamos?')),
  transit = xml(node('Transporte'), node('Envíos', true));
const mock = states => {
  const commands = [];
  return {
    commands,
    run: async args => {
      commands.push(args);
      return Buffer.from(args[0] === 'exec-out' ? states.shift() || home : 'OK');
    }
  };
};
(async () => {
  assert.equal(inspect(route()).moto, 2300);
  assert.equal(inspect(route()).auto, 3700);
  assert.equal(inspect(route()).cargo, 8900);
  assert.equal(inspect(route('23,50')).moto, 2350);
  assert.equal(inspect(transit).ready, false);
  let m = mock([home, transit, route(), route()]);
  let r = await openAndQuote(m.run, 'https://yango.go.link/route', s => s, {
    pause: async () => {}
  });
  assert.equal(r.quote.moto, 2300);
  assert(m.commands.some(a => a.join(' ') === 'shell input tap 780 1866'));
  assert(!m.commands.some(a => a.join(' ').includes('2193')));
  m = mock([route(17), home, route(23), route(23)]);
  r = await openAndQuote(m.run, 'https://yango.go.link/route', s => s, { pause: async () => {} });
  assert.equal(r.quote.moto, 2300);
  m = mock([route(17), route(17), ...Array(6).fill(route(17))]);
  r = await openAndQuote(m.run, 'https://yango.go.link/route', s => s, { pause: async () => {} });
  assert.equal(r.quote, null);
  m = mock([home, ...Array(6).fill(home)]);
  r = await openAndQuote(m.run, 'https://yango.go.link/route', s => s, { pause: async () => {} });
  assert.equal(r.quote, null);
  // Anuncios: se cierra solo con UN botón de cierre conocido y sin palabras
  // de confirmación (Pedir, Destinatario…) en pantalla.
  {
    const { promoClose, nodes } = require('../src/yango/yango-ui.cjs');
    const n = (label, extra = '') =>
      `<node package="com.yandex.yango" text="${label}" content-desc="" clickable="true" enabled="true" bounds="[100,100][500,200]" ${extra}/>`;
    const scr = (...x) => nodes('<hierarchy>' + x.join('') + '</hierarchy>');
    assert.equal(promoClose(scr(n('¡Nueva promo!'), n('Ahora no'))).label, 'ahora no');
    assert.equal(promoClose(scr(n('Oferta'), n('Cerrar'), n('Pedir'))), null);
    assert.equal(promoClose(scr(n('Sin número de apartamento'), n('Cerrar'))), null);
    assert.equal(promoClose(scr(n('Cerrar'), n('Omitir'))), null); // dos botones: no se adivina
  }
  console.log('UI fixtures: category, prices, stale route, missing UI and promos OK');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
