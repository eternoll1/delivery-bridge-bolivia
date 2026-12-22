'use strict';
/**
 * ============================================================================
 *  DETECTOR DE USO MANUAL DEL CELULAR (touch-guard.cjs)
 * ============================================================================
 *  Problema (16/12/2026): mientras el bridge cotizaba, alguien usaba el mismo
 *  celular a mano (WhatsApp, Yango). ADB y la persona se pisaron.
 *
 *  Cómo se detecta, sin root ni apps extra:
 *   - `adb shell getevent` muestra los eventos del HARDWARE (pantalla táctil,
 *     botones de volumen y encendido).
 *   - Los toques que hace el bridge (`input tap`, `input text`) se inyectan
 *     en Android por software y NO pasan por el hardware: no aparecen.
 *     Comprobado en el A72: 15 s escuchando + 1 toque por ADB = 0 eventos.
 *   → Cualquier evento que llegue = una persona tocó el celular.
 *
 *  Uso:
 *   const guard = createTouchGuard({ adb, serial });
 *   guard.start();                       // escucha en segundo plano
 *   guard.recentlyUsed(8000)             // ¿lo tocaron en los últimos 8 s?
 *   const run2 = guard.wrap(run, since)  // run que se niega a seguir si lo
 *                                        // tocaron después de `since`
 *  Se ignoran sensores que generan eventos solos (agarre, tapa, proximidad).
 * ============================================================================
 */

const { spawn: nodeSpawn } = require('child_process');

/** Dispositivos de entrada que NO indican a una persona usando el celular. */
const IGNORED = /grip|hall|proximity|meta_event|jack|sensor/i;

/** Error que cortan los comandos ADB cuando hay interferencia. */
class InterferenceError extends Error {
  constructor(msg) {
    super(msg);
    this.code = 'INTERFERENCIA';
    this.status = 409; // respuesta HTTP del servidor: conflicto (celular ocupado)
  }
}

/**
 * Lee la salida de `getevent -l` (sin -q) línea a línea:
 *   add device 9: /dev/input/event2
 *     name:     "sec_touchscreen"
 *   /dev/input/event2: EV_ABS       ABS_MT_POSITION_X    0000021c
 * Devuelve una función que recibe cada línea y llama a onTouch(dispositivo)
 * cuando el evento viene de un dispositivo "humano".
 */
function createParser(onTouch) {
  const names = {}; // ruta del dispositivo → nombre
  let lastAdded = null;
  return line => {
    const add = line.match(/^add device \d+:\s*(\S+)/);
    if (add) return void (lastAdded = add[1]);
    const name = line.match(/^\s+name:\s*"([^"]*)"/);
    if (name && lastAdded) return void (names[lastAdded] = name[1]);
    const ev = line.match(/^(\/dev\/input\/\S+):\s*(EV_\w+)/);
    if (!ev || ev[2] === 'EV_SYN') return;
    const dev = names[ev[1]] || ev[1];
    if (!IGNORED.test(dev)) onTouch(dev);
  };
}

function createTouchGuard({ adb, serial, spawn = nodeSpawn, now = Date.now, log = () => {} }) {
  let child = null,
    active = false,
    lastTouch = 0, // momento del último evento humano (ms)
    lastDevice = null,
    restartTimer = null;

  function start() {
    if (active) return;
    active = true;
    launch();
  }

  function launch() {
    if (!active) return;
    const s = typeof serial === 'function' ? serial() : serial; // puede cambiar desde el panel
    const args = s ? ['-s', s, 'shell', 'getevent', '-l'] : ['shell', 'getevent', '-l'];
    try {
      child = spawn(adb, args, { windowsHide: true });
    } catch (e) {
      log('touch-guard: no se pudo iniciar getevent: ' + e.message);
      return scheduleRestart();
    }
    const parse = createParser(dev => {
      lastTouch = now();
      lastDevice = dev;
    });
    let buf = '';
    child.stdout.on('data', d => {
      buf += d.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop();
      lines.forEach(parse);
    });
    child.on('error', () => {});
    // Si el celular se desconecta o adb se reinicia: volver a intentar.
    child.on('exit', () => {
      child = null;
      scheduleRestart();
    });
  }

  function scheduleRestart() {
    if (!active || restartTimer) return;
    restartTimer = setTimeout(() => {
      restartTimer = null;
      launch();
    }, 5000);
    restartTimer.unref?.();
  }

  function stop() {
    active = false;
    clearTimeout(restartTimer);
    restartTimer = null;
    try {
      child?.kill();
    } catch {}
    child = null;
  }

  /** ¿Una persona tocó el celular en los últimos `ms` milisegundos? */
  const recentlyUsed = ms => lastTouch > 0 && now() - lastTouch < ms;
  /** ¿Lo tocaron después del momento `since`? */
  const touchedSince = since => lastTouch >= since;

  /**
   * Envuelve la función `run` de ADB: si alguien tocó el celular después de
   * `since`, ya no envía más comandos (lanza InterferenceError).
   */
  function wrap(run, since) {
    const wrapped = async args => {
      if (touchedSince(since))
        throw new InterferenceError(
          'Se usó el celular a mano durante la consulta. Se detuvo para no interferir.'
        );
      return run(args);
    };
    Object.defineProperty(wrapped, 'fastReads', { get: () => !!run.fastReads });
    return wrapped;
  }

  const status = () => ({
    listening: !!child,
    last_touch: lastTouch ? new Date(lastTouch).toISOString() : null,
    last_device: lastDevice
  });

  /** Vuelve a escuchar (p. ej. tras elegir otro celular en el panel). */
  function restart() {
    stop();
    lastTouch = 0;
    start();
  }

  return { start, stop, restart, recentlyUsed, touchedSince, wrap, status, _parse: createParser };
}

module.exports = { createTouchGuard, createParser, InterferenceError, IGNORED };
