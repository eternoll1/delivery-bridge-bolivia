'use strict';
/**
 * Prueba del generador de QR (public/qr.js).
 *  La matriz "de referencia" del enlace de Yango se verificó el 16/12/2026
 *  decodificándola con un lector independiente (jsQR, fuera del proyecto):
 *  25 de 25 textos (1 a 660 bytes, con tildes) se leyeron bien.
 *  Esta prueba detecta cualquier cambio accidental en el generador.
 */
const assert = require('node:assert');
const crypto = require('node:crypto');
const QR = require('../public/qr.js');

const url =
  'https://yango.go.link/route?start-lat=-17.80406437442183&start-lon=-63.18046531636772' +
  '&end-lat=-17.793767350001797&end-lon=-63.16553077675815&ref=yangobridge&adj_t=vokme8e_nd9s9z9' +
  '&lang=es&adj_deeplink_js=1&adj_fallback=https%3A%2F%2Fyango.com%2F';

const huella = m =>
  crypto
    .createHash('sha256')
    .update(m.map(r => r.map(b => (b ? 1 : 0)).join('')).join('\n'))
    .digest('hex');

// 1. El enlace real de Yango: versión 11 (61×61) y la misma matriz verificada.
const m = QR.matriz(url);
assert.equal(m.length, 61);
assert.equal(huella(m), 'e88742fbf888fac4175a1ef40e037089fc5e412135de68af6e9f3a496b2f1d0e');

// 2. Cuadros de las tres esquinas (7×7: borde negro, anillo blanco, centro negro).
for (const [x0, y0] of [[0, 0], [54, 0], [0, 54]]) {
  for (let i = 0; i < 7; i++) {
    assert(m[y0][x0 + i] && m[y0 + 6][x0 + i] && m[y0 + i][x0] && m[y0 + i][x0 + 6]);
  }
  assert(!m[y0 + 1][x0 + 1] && m[y0 + 3][x0 + 3]);
}
assert(m[61 - 8][8], 'módulo oscuro fijo');

// 3. Tamaños: texto corto → versión 1; demasiado largo → error claro.
assert.equal(QR.matriz('hola').length, 21);
assert.throws(() => QR.matriz('x'.repeat(700)), /demasiado largo/);

// 4. SVG: solo números en el dibujo (seguro para insertarlo en la página).
const svg = QR.svg(url);
assert.match(svg, /^<svg [^>]+><rect [^>]+\/><path d="[M0-9 hvz-]+" fill="#000"\/><\/svg>$/);

console.log('QR: enlace de Yango (v11), esquinas, tamaños y SVG seguro OK');
