'use strict';
/**
 * Pruebas de ocr.cjs (lectura de pantalla por OCR de Windows).
 * No usan el celular ni el OCR real: la captura y el script son simulados.
 * Ejecutar: node test-ocr.cjs
 */
const assert = require('assert');
const ocr = require('../src/android/ocr.cjs');

(async () => {
  // 1. Interpretar la salida del script (incluye una línea mal formada).
  const out = 'IDIOMA\ten-US\n242\t1348\t112\t26\tUberX\nbasura\n911\t1347\t92\t26\tBs 34\r\n';
  const r = ocr.parseOcr(out);
  assert.equal(r.language, 'en-US');
  assert.equal(r.lines.length, 2);
  assert.deepEqual(r.lines[0], { x: 242, y: 1348, w: 112, h: 26, text: 'UberX' });

  // 2. Precios: solo textos que son únicamente un precio.
  assert.equal(ocr.price('Bs 34'), 3400);
  assert.equal(ocr.price('Bs34'), 3400);
  assert.equal(ocr.price('Bs 34,50'), 3450);
  assert.equal(ocr.price('Bs. 7.5'), 750);
  assert.equal(ocr.price('BOB 12'), 1200);
  assert.equal(ocr.price('Ahorra Bs 5'), null);
  assert.equal(ocr.price('34'), null);

  // 3. Misma fila y búsqueda sin tildes.
  assert(ocr.sameRow(r.lines[0], r.lines[1]));
  assert(!ocr.sameRow(r.lines[0], { y: 1500, h: 20 }));
  assert.equal(ocr.near([{ text: 'Envíos' }, { text: 'Viajes' }], /envios/).length, 1);

  // 4. Captura simulada: PNG válido → se lee y el archivo temporal se borra.
  const png = Buffer.alloc(2000);
  png.writeUInt32BE(0x89504e47, 0);
  let file;
  const res = await ocr.screenText(async () => png, {
    script: async f => {
      file = f;
      return out;
    }
  });
  assert.equal(res.lines.length, 2);
  assert(!require('fs').existsSync(file), 'la imagen temporal debe borrarse');

  // 5. Captura inválida → error claro, sin llamar al OCR.
  await assert.rejects(
    ocr.screenText(async () => Buffer.from('error'), { script: () => assert.fail() }),
    /no es una imagen/
  );
  console.log('OCR: salida, precios, filas, captura y limpieza OK');
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
