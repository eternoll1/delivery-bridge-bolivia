'use strict';
/**
 * ============================================================================
 *  LECTURA DE PANTALLA POR OCR (ocr.cjs)
 * ============================================================================
 *  Para apps cuya pantalla NO se puede leer con uiautomator (Uber responde
 *  "could not get idle state" porque su mapa nunca deja de animarse).
 *
 *  Cómo funciona:
 *   1. Captura de pantalla del celular: `adb exec-out screencap -p` (PNG).
 *   2. Se guarda en un archivo temporal y se pasa a tools/ocr.ps1, que usa el
 *      reconocedor de texto que trae Windows (sin instalar nada, sin internet).
 *   3. Se devuelve cada renglón con su posición: { x, y, w, h, text }.
 *  La imagen temporal se borra siempre al terminar (contiene datos de la app).
 *
 *  Medido en la PC del operador (16/12/2026): ~0,7 s por imagen 1080×2400.
 *
 *  Funciones auxiliares para interpretar la lectura:
 *   - price(text):      "Bs 34" / "Bs34" / "Bs 34,50" → centavos (o null)
 *   - sameRow(a, b):    ¿dos renglones están a la misma altura?
 *   - near(lines, re):  renglones cuyo texto cumple la expresión
 * ============================================================================
 */

const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const SCRIPT = path.join(__dirname, 'tools', 'ocr.ps1');

// ---------------------------------------------------------------------------
// 1. INTERPRETAR LA SALIDA DEL SCRIPT
// ---------------------------------------------------------------------------

/**
 * Convierte la salida de ocr.ps1 en { language, lines: [{x,y,w,h,text}] }.
 * Las líneas mal formadas se ignoran.
 */
function parseOcr(out) {
  let language = null;
  const lines = [];
  for (const raw of String(out).split(/\r?\n/)) {
    const parts = raw.split('\t');
    if (parts[0] === 'IDIOMA') {
      language = parts[1] || null;
      continue;
    }
    if (parts.length < 5) continue;
    const [x, y, w, h] = parts.slice(0, 4).map(Number);
    const text = parts.slice(4).join('\t').trim();
    if ([x, y, w, h].every(Number.isFinite) && text) lines.push({ x, y, w, h, text });
  }
  return { language, lines };
}

/**
 * Precio en bolivianos a centavos. Acepta "Bs 34", "Bs34", "Bs 34,50",
 * "Bs. 34.50" y "BOB 34". Devuelve null si el texto no es SOLO un precio
 * (así no se confunde con "Ahorra Bs 5 en tu próximo viaje", por ejemplo).
 */
function price(text) {
  const m = String(text)
    .trim()
    .match(/^(?:bs\.?|bob)\s*(\d{1,4})(?:[.,](\d{1,2}))?$/i);
  if (!m) return null;
  return Number(m[1]) * 100 + (m[2] ? Number(m[2].padEnd(2, '0')) : 0);
}

/** ¿Están a la misma altura? (centros verticales a menos de tol píxeles) */
function sameRow(a, b, tol = 30) {
  return Math.abs(a.y + a.h / 2 - (b.y + b.h / 2)) <= tol;
}

/** Renglones cuyo texto (sin tildes, minúsculas) cumple la expresión regular. */
function near(lines, re) {
  const fold = s => s.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
  return lines.filter(l => re.test(fold(l.text)));
}

// ---------------------------------------------------------------------------
// 2. CAPTURA + OCR
// ---------------------------------------------------------------------------

/** Ejecuta ocr.ps1 sobre un archivo PNG. Devuelve el texto de salida. */
function runScript(file, timeout = 15000) {
  return new Promise((resolve, reject) =>
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-Path', file],
      { timeout, windowsHide: true, encoding: 'utf8', maxBuffer: 4 << 20 },
      (e, out, err) => (e ? reject(Error('OCR de Windows: ' + (err || e.message).trim())) : resolve(out))
    )
  );
}

/**
 * Captura la pantalla del celular y la lee con OCR.
 *  - run: función ADB (adb.cjs) que devuelve un Buffer
 * Devuelve { language, lines, ms } (ms = duración total).
 */
async function screenText(run, { script = runScript } = {}) {
  const t0 = Date.now();
  const png = await run(['exec-out', 'screencap', '-p']);
  // Un PNG válido empieza con la firma 89 50 4E 47.
  if (!Buffer.isBuffer(png) || png.length < 1000 || png.readUInt32BE(0) !== 0x89504e47)
    throw Error('La captura de pantalla del celular no es una imagen válida.');
  const file = path.join(os.tmpdir(), 'yb-ocr-' + crypto.randomBytes(6).toString('hex') + '.png');
  fs.writeFileSync(file, png);
  try {
    const r = parseOcr(await script(file));
    return { ...r, ms: Date.now() - t0 };
  } finally {
    fs.rmSync(file, { force: true });
  }
}

module.exports = { parseOcr, price, sameRow, near, screenText, runScript, SCRIPT };
