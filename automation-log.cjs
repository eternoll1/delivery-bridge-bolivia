'use strict';
/**
 * ============================================================================
 * REGISTRO DE LA AUTOMATIZACIÓN — automation-log.cjs
 * ============================================================================
 * Anota, línea por línea, lo que el servidor le hace al celular: cada comando
 * ADB (o lectura del agente), cuánto tardó y si falló, más el inicio y el fin
 * de cada proveedor. Sirve para saber DÓNDE se quedó una cotización o una
 * preparación cuando "la pantalla se queda y no avanza".
 *
 * Archivo: D:\YangoBridge\logs\automatizacion-AAAA-MM-DD.log (uno por día,
 * fuera del repositorio).
 *
 * Privacidad: el texto que se escribe en el celular (direcciones, mensajes)
 * NO se guarda: `input text` queda como "input text (N caracteres)".
 * Las capturas de pantalla del visor (cada ~1 s) no se anotan.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');

/** Resume un comando ADB sin datos personales, p. ej. "shell input tap 540 1800". */
function summarize(args) {
  // Los comandos pueden venir partidos ("input", "text", "...") o en una sola
  // cadena ("input text 'Calle%s1'", así los envía android-ui typeText).
  const a = args.map(String).flatMap(x => {
    const m = x.match(/^(input\s+text)\s+(.*)$/s);
    return m ? [...m[1].split(/\s+/), m[2]] : [x];
  });
  const i = a.indexOf('text');
  if (a.includes('input') && i >= 0) {
    // Largo del texto real (sin comillas ni los %s que reemplazan espacios).
    const typed = a.slice(i + 1).join(' ').replace(/^'|'$/g, '').replace(/%s/g, ' ');
    return [...a.slice(0, i + 1), `(${typed.length} caracteres)`].join(' ');
  }
  // Enlaces largos (deep links con coordenadas): solo el inicio.
  return a
    .map(x => (x.length > 60 ? x.slice(0, 40) + '…' : x))
    .join(' ')
    .slice(0, 200);
}

/** ¿Es una captura del visor? (no se anota: serían cientos de líneas). */
const isScreencap = args => args.map(String).includes('screencap');

/**
 * Crea el registro.
 *  - dir:   carpeta de los archivos .log
 *  - now:   reloj (inyectable en las pruebas)
 *  - write: función que agrega texto a un archivo (inyectable en las pruebas)
 * Devuelve { note(texto), wrap(run, etiqueta) }.
 */
function createAutomationLog({
  dir,
  now = () => new Date(),
  write = (file, text) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(file, text);
  }
}) {
  /** Hora local de Bolivia (UTC-4) para leer el archivo fácilmente. */
  const stamp = d => new Date(d.getTime() - 4 * 3600e3).toISOString().replace('T', ' ').slice(0, 23);
  const day = d => stamp(d).slice(0, 10);

  /** Agrega una línea al registro del día. Nunca lanza errores. */
  function note(text) {
    try {
      const d = now();
      write(path.join(dir, `automatizacion-${day(d)}.log`), `${stamp(d)} ${text}\n`);
    } catch {}
  }

  /**
   * Envuelve una función run(args) de ADB: anota cada comando con su duración
   * y resultado. Conserva la marca fastReads del run original (agente).
   */
  function wrap(run, label) {
    const traced = async args => {
      if (isScreencap(args)) return run(args);
      const t0 = Date.now();
      try {
        const out = await run(args);
        note(`[${label}] ${summarize(args)} · ${Date.now() - t0} ms`);
        return out;
      } catch (e) {
        note(`[${label}] ${summarize(args)} · ${Date.now() - t0} ms · ERROR: ${e.message}`);
        throw e;
      }
    };
    Object.defineProperty(traced, 'fastReads', { get: () => !!run.fastReads });
    return traced;
  }

  return { note, wrap };
}

module.exports = { createAutomationLog, summarize };
