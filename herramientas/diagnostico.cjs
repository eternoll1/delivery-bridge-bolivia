'use strict';
/**
 * ============================================================================
 *  DIAGNÓSTICO EN EL CELULAR (diagnostico.cjs)
 * ============================================================================
 *  Herramienta para VALIDAR en el dispositivo real antes de cambiar el sistema.
 *  No pulsa "Pedir" ni confirma nada: solo lee configuración o abre rutas para
 *  cotizar, igual que el botón "Consultar ruta".
 *
 *  Uso (con el servidor DETENIDO, para no usar el celular a la vez):
 *    node herramientas/diagnostico.cjs apps          → apps instaladas y enlaces que declaran
 *    node herramientas/diagnostico.cjs yango [N]     → mide N rondas (por defecto 2) del enlace
 *                                         de Yango con y sin tariffClass=courier
 *    node herramientas/diagnostico.cjs lote          → 3 rutas de una misma sucursal + 1 repetida,
 *                                         en modo seguro y en modo rápido; compara
 *                                         precios, destinos y tiempos
 *
 *  Cada ejecución guarda un informe JSON en D:\YangoBridge\diagnosticos\.
 * ============================================================================
 */
const fs = require('node:fs');
const path = require('node:path');
const { createAdb, quoteShell, root } = require('../src/android/adb.cjs');
const { openAndQuote } = require('../src/yango/yango-ui.cjs');
const { normalize } = require('../src/core/importer.cjs');

const run = createAdb({ timeout: 20000 });
const outDir = path.join(root, 'diagnosticos');

/** Guarda el informe en diagnosticos/<tipo>-<fecha>.json y devuelve la ruta. */
function save(kind, data) {
  fs.mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, `${kind}-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
  return file;
}

// ---------------------------------------------------------------------------
// 1. APPS Y ENLACES DECLARADOS
// ---------------------------------------------------------------------------

const PACKAGES = {
  yango: 'com.yandex.yango',
  indrive: 'sinet.startup.inDriver',
  uber: 'com.ubercab'
};

/** Lee de `dumpsys package` la versión, esquemas, dominios y rutas que declara la app. */
async function appInfo(pkg) {
  const dump = (await run(['shell', 'dumpsys', 'package', pkg])).toString();
  if (!dump.includes('versionName=')) return { installed: false };
  const uniq = re => [...new Set([...dump.matchAll(re)].map(m => m[1]))].sort();
  let verified = [];
  try {
    const links = (await run(['shell', 'pm', 'get-app-links', pkg])).toString();
    verified = [...links.matchAll(/^\s+([\w.-]+): verified/gm)].map(m => m[1]).sort();
  } catch {}
  return {
    installed: true,
    version: dump.match(/versionName=(\S+)/)?.[1],
    schemes: uniq(/Scheme: "([^"]+)"/g),
    authorities: uniq(/Authority: "([^"]+)"/g),
    paths: uniq(/Path: "PatternMatcher\{([^}]+)\}"/g),
    verifiedAppLinks: verified
  };
}

async function apps() {
  const model = (await run(['shell', 'getprop', 'ro.product.model'])).toString().trim();
  const android = (await run(['shell', 'getprop', 'ro.build.version.release'])).toString().trim();
  const report = { at: new Date().toISOString(), model, android, apps: {} };
  for (const [id, pkg] of Object.entries(PACKAGES)) {
    report.apps[id] = { package: pkg, ...(await appInfo(pkg)) };
    const a = report.apps[id];
    console.log(`\n${id.toUpperCase()} (${pkg}) — ${a.installed ? 'versión ' + a.version : 'NO instalada'}`);
    if (a.installed) {
      console.log('  esquemas:', a.schemes.join(', '));
      console.log('  enlaces verificados:', a.verifiedAppLinks.join(', ') || '(ninguno)');
    }
  }
  console.log('\nInforme completo:', save('apps', report));
}

// ---------------------------------------------------------------------------
// 2. YANGO: ¿tariffClass=courier abre Envíos directamente? ¿es más rápido?
// ---------------------------------------------------------------------------

/** Ruta de prueba: el ejemplo de Motoclick en Santa Cruz. */
const SAMPLE = {
  id: 'DIAG-1',
  status: 'pending',
  customerName: 'Diagnostico',
  customerPhone: '70000000',
  from_latitude: -17.80406437442183,
  from_longitude: -63.18046531636772,
  to_latitude: -17.793767350001797,
  to_longitude: -63.16553077675815
};

/** Las tres variantes de enlace a comparar. */
function variants(o) {
  const current = normalize(o).url; // enlace que genera hoy el Bridge
  const c = [o.from_latitude, o.from_longitude, o.to_latitude, o.to_longitude];
  return {
    'A actual': current,
    'B actual+courier': current + '&tariffClass=courier',
    'C formato Motoclick':
      'https://yango.go.link/route' +
      `?start-lat=${c[0]}&start-lon=${c[1]}&end-lat=${c[2]}&end-lon=${c[3]}` +
      '&tariffClass=courier&ref=web'
  };
}

async function yango(rounds) {
  const urls = variants(SAMPLE);
  const results = [];
  console.log(`Midiendo ${rounds} ronda(s) de ${Object.keys(urls).length} variantes. No toques el celular.`);
  for (let r = 1; r <= rounds; r++) {
    for (const [name, url] of Object.entries(urls)) {
      let res;
      try {
        res = await openAndQuote(run, url, quoteShell);
      } catch (e) {
        res = { error: e.message };
      }
      const row = {
        ronda: r,
        variante: name,
        ok: !!res.quote,
        motoBs: res.quote ? res.quote.moto / 100 : null,
        tocoPestanaEnvios: res.tabTapped,
        lecturas: res.reads,
        totalMs: res.timings?.total,
        etapas: res.timings,
        aviso: res.warning || res.error || null
      };
      results.push(row);
      console.log(
        `ronda ${r} | ${name.padEnd(20)} | ${row.ok ? 'Bs ' + row.motoBs : 'SIN TARIFA'} | ` +
          `tocó Envíos: ${row.tocoPestanaEnvios ? 'sí' : 'no'} | lecturas: ${row.lecturas} | ${row.totalMs} ms`
      );
    }
  }
  // Resumen por variante.
  const summary = {};
  for (const name of Object.keys(urls)) {
    const rows = results.filter(x => x.variante === name);
    const ok = rows.filter(x => x.ok);
    summary[name] = {
      exitos: `${ok.length}/${rows.length}`,
      promedioMs: ok.length ? Math.round(ok.reduce((s, x) => s + x.totalMs, 0) / ok.length) : null,
      vecesQueTocoEnvios: rows.filter(x => x.tocoPestanaEnvios).length,
      precios: [...new Set(ok.map(x => x.motoBs))]
    };
  }
  console.log('\nResumen:');
  console.table(summary);
  console.log('Informe completo:', save('yango', { at: new Date().toISOString(), urls, results, summary }));
}

// ---------------------------------------------------------------------------
// 3. LOTE: modo seguro vs modo rápido, mismo origen y distintos destinos
// ---------------------------------------------------------------------------

/** Tres destinos en Santa Cruz desde el mismo origen (como pedidos de una misma sucursal). */
const DESTINOS = [
  [-17.793767350001797, -63.16553077675815],
  [-17.7700, -63.1850],
  [-17.7850, -63.1700]
];

async function lote() {
  const urlFor = ([lat, lon]) =>
    normalize({ ...SAMPLE, to_latitude: lat, to_longitude: lon }).url + '&tariffClass=courier';
  // Ruta 1, 2, 3 y otra vez la 3 (para probar la recotización de la misma ruta).
  const secuencia = [0, 1, 2, 2];
  const results = [];
  for (const [modo, fast] of [['seguro', false], ['rapido', true]]) {
    for (const d of secuencia) {
      let res;
      try {
        res = await openAndQuote(run, urlFor(DESTINOS[d]), quoteShell, { fast });
      } catch (e) {
        res = { error: e.message };
      }
      const row = {
        modo,
        ruta: d + 1,
        modoReal: res.mode,
        motoBs: res.quote ? res.quote.moto / 100 : null,
        destinoYango: res.quote?.route?.to || null,
        totalMs: res.timings?.total,
        etapas: res.timings,
        aviso: res.warning || res.error || null
      };
      results.push(row);
      console.log(
        `${modo.padEnd(6)} | ruta ${row.ruta} | ${String(row.modoReal).padEnd(14)} | ` +
          `${row.motoBs != null ? 'Bs ' + row.motoBs : 'SIN TARIFA'} | ${row.totalMs} ms | destino: ${row.destinoYango}`
      );
    }
  }
  // ¿Coinciden precio y destino de cada ruta entre ambos modos?
  const check = DESTINOS.map((_, i) => {
    const s = results.find(r => r.modo === 'seguro' && r.ruta === i + 1);
    const f = results.find(r => r.modo === 'rapido' && r.ruta === i + 1);
    return { ruta: i + 1, seguroBs: s.motoBs, rapidoBs: f.motoBs, mismoDestino: s.destinoYango === f.destinoYango };
  });
  const avg = m => {
    const ok = results.filter(r => r.modo === m && r.motoBs != null);
    return ok.length ? Math.round(ok.reduce((s, r) => s + r.totalMs, 0) / ok.length) : null;
  };
  console.log('\nComparación por ruta:');
  console.table(check);
  console.log(`Promedio seguro: ${avg('seguro')} ms | Promedio rápido: ${avg('rapido')} ms`);
  console.log('Informe completo:', save('lote', { at: new Date().toISOString(), results, check }));
}

// ---------------------------------------------------------------------------
// 4. ENTRADA
// ---------------------------------------------------------------------------
(async () => {
  const [cmd = 'apps', arg] = process.argv.slice(2);
  if ((await run(['get-state'])).toString().trim() !== 'device')
    throw Error('Celular no conectado o sin autorizar.');
  if (cmd === 'apps') await apps();
  else if (cmd === 'yango') await yango(Math.max(1, Math.min(5, Number(arg) || 2)));
  else if (cmd === 'lote') await lote();
  else console.log('Uso: node herramientas/diagnostico.cjs apps | yango [rondas] | lote');
})().catch(e => {
  console.error('Error:', e.message);
  process.exitCode = 1;
});
