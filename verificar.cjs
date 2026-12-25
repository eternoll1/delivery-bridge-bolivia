'use strict';
/**
 * ============================================================================
 *  VERIFICACIÓN COMPLETA (verificar.cjs)
 * ============================================================================
 *  Ejecuta todas las verificaciones automáticas de la carpeta verificacion/
 *  (importación, cotizaciones, Yango, inDrive, Uber, cierres, ADB…) con
 *  pantallas reales anonimizadas. No usa el celular ni la base de datos.
 *
 *  Uso:  node verificar.cjs          (todas)
 *        node verificar.cjs yango    (solo las que contienen "yango")
 *  Termina con código 1 si alguna falla.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const DIR = path.join(__dirname, 'verificacion');
const filtro = process.argv[2] || '';

const archivos = fs
  .readdirSync(DIR)
  .filter(f => f.endsWith('.cjs') && f.includes(filtro))
  .sort();

let fallas = 0;
const inicio = Date.now();
for (const f of archivos) {
  const t = Date.now();
  const r = spawnSync(process.execPath, [path.join(DIR, f)], {
    cwd: __dirname,
    encoding: 'utf8'
  });
  const ms = Date.now() - t;
  if (r.status === 0) {
    console.log(`  OK     ${f.padEnd(26)} ${ms} ms`);
  } else {
    fallas++;
    console.log(`  FALLA  ${f.padEnd(26)} ${ms} ms`);
    console.log((r.stdout || '') + (r.stderr || ''));
  }
}

console.log(
  `\n${archivos.length - fallas}/${archivos.length} correctas en ${Date.now() - inicio} ms`
);
process.exit(fallas ? 1 : 0);
