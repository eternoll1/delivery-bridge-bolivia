'use strict';
/**
 * ============================================================================
 *  CONEXIÓN CON EL CELULAR POR ADB (adb.cjs)
 * ============================================================================
 *  Crea la función "run" que ejecuta un comando ADB en un celular concreto.
 *  La usan el servidor (server.cjs) y la herramienta de diagnóstico
 *  (diagnostico.cjs), para que ambos hablen con el celular de la misma forma.
 *
 *  Ejemplo:
 *    const run = createAdb({ adb: 'C:\\...\\adb.exe', serial: 'SERIAL' });
 *    const salida = await run(['shell', 'echo', 'hola']);   // → Buffer
 * ============================================================================
 */
const path = require('node:path');
const { execFile } = require('node:child_process');

/** Carpeta raíz del proyecto (D:\YangoBridge), un nivel por encima de web/. */
const root = path.resolve(__dirname, '..');

/**
 * Ruta de adb.exe y serie del celular por defecto (se cambian con YANGO_ADB / YANGO_DEVICE).
 * Sin YANGO_DEVICE, ADB usa el único celular conectado (con varios, hay que definirla).
 */
const defaults = {
  adb: process.env.YANGO_ADB || path.join(root, 'android-sdk', 'platform-tools', 'adb.exe'),
  serial: process.env.YANGO_DEVICE || ''
};

/**
 * Devuelve una función run(args) que ejecuta `adb [-s <serial>] <args...>`.
 *  - Devuelve la salida como Buffer (bytes), necesario para capturas PNG.
 *  - timeout: milisegundos máximos por comando (12 s por defecto).
 *  - Si falla, lanza un error con mensaje claro y status 503.
 */
function createAdb({
  adb = defaults.adb,
  serial = defaults.serial,
  timeout = 12000,
  reconnectMs = RECONNECT_MS,
  exec = execFile
} = {}) {
  const target = serial ? ['-s', serial] : [];

  /** Ejecuta un comando adb y devuelve { err, out, stderr }. */
  const once = (args, ms) =>
    new Promise(resolve =>
      exec(
        adb,
        [...target, ...args],
        { encoding: 'buffer', timeout: ms, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (err, out, stderr) => resolve({ err, out, stderr: String(stderr || '') })
      )
    );

  return async function runAdb(args) {
    let r = await once(args, timeout);
    // Mini corte del USB: el comando NO llegó al celular (adb lo dice en
    // stderr). Se espera a que vuelva y se repite UNA vez. Si el error es otro
    // (p. ej. tiempo agotado), no se repite: el comando pudo haberse ejecutado.
    if (r.err && isDisconnected(r.stderr + ' ' + (r.err.message || ''))) {
      const back = await once(['wait-for-device'], reconnectMs);
      if (!back.err) r = await once(args, timeout);
    }
    if (r.err)
      throw Object.assign(
        new Error('ADB no responde. Comprueba el USB, desbloqueo y autorizacion.'),
        { status: 503, cause: r.err }
      );
    return r.out;
  };
}

/** Milisegundos que se espera a que el celular vuelva tras un corte del USB. */
const RECONNECT_MS = 20000;

/** ¿El error de adb indica que el celular se desconectó (el comando no se envió)? */
function isDisconnected(text) {
  return /device (?:'[^']*' )?not found|device offline|no devices\/emulators found/i.test(
    text
  );
}

/**
 * Encierra un texto entre comillas simples para la shell de Android, de modo
 * que ningún carácter (espacios, ;, $, &…) se interprete como comando.
 */
function quoteShell(s) {
  return "'" + s.replace(/'/g, "'\\''") + "'";
}

module.exports = { createAdb, isDisconnected, quoteShell, defaults, root };
