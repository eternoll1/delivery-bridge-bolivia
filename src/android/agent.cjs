'use strict';
/**
 * ============================================================================
 *  DELIVERY AGENT — CONEXIÓN DESDE EL BRIDGE (agent.cjs)
 * ============================================================================
 *  La APK auxiliar (agent-android/) lee la pantalla en ~0,1 s en lugar de los
 *  2,7–3,2 s de `uiautomator dump` (medido en el A72 el 16/12/2026), con el
 *  MISMO XML (comprobado: 111 nodos iguales en inDrive "Detalles").
 *
 *  Cómo se integra sin tocar los adaptadores:
 *   wrapRun(run) devuelve una función `run` igual a la de ADB, pero cuando el
 *   comando es una lectura (`uiautomator dump`) responde con el XML del
 *   agente. Todo lo demás (tocar, escribir, abrir enlaces) sigue por ADB.
 *
 *  Alternativa ADB (siempre disponible):
 *   Android permite UNA sola conexión de lectura a la vez: con el agente en
 *   marcha, `uiautomator dump` falla. Por eso, si el agente deja de responder,
 *   se detiene y se vuelve a `uiautomator` automáticamente.
 *
 *  Seguridad: puerto solo en 127.0.0.1 del celular (adb forward), token
 *  aleatorio en cada arranque, solo lectura. Nunca toca la pantalla.
 *
 *  Encendido por defecto; se apaga con $env:YANGO_AGENTE = "no". Si la APK no
 *  está compilada o no se puede instalar, se avisa UNA vez y se sigue con ADB.
 * ============================================================================
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { spawn: nodeSpawn } = require('child_process');

const PKG = 'bo.deliverybridge.agent';
const INSTRUMENTATION = PKG + '/.AgentInstrumentation';
const DEFAULT_PORT = 28734;
const APK = path.join(
  __dirname,
  '..',
  '..',
  'agent-android',
  'app',
  'build',
  'outputs',
  'apk',
  'debug',
  'app-debug.apk'
);

/** ¿Es un comando de lectura de pantalla de uiautomator? Devuelve 'normal', 'rapida' o null. */
function readKind(args) {
  const s = args.join(' ');
  if (!/uiautomator dump/.test(s)) return null;
  // `timeout 4 uiautomator dump`: lectura rápida para mapas animados (Uber).
  return /\btimeout\b/.test(s) ? 'rapida' : 'normal';
}

/** ¿Está la APK compilada en el equipo? (agent-android/app/build/outputs/apk/debug) */
const apkExists = () => fs.existsSync(APK);

function createAgent({
  adb,
  serial,
  run,
  port = DEFAULT_PORT,
  spawn = nodeSpawn,
  fetchImpl = fetch,
  log = () => {}
}) {
  let token = null,
    child = null,
    ready = false,
    starting = null;
  // Motivo por el que el agente no se puede usar en un celular (APK ausente,
  // instalación fallida…). Se recuerda por celular: NO se reintenta en cada
  // cotización; se sigue con ADB normal.
  const unavailable = new Map();
  const serialNow = () => (typeof serial === 'function' ? serial() : serial) || '';
  const stats = { agent: 0, fallback: 0, agentMs: 0 };

  const base = `http://127.0.0.1:${port}`;
  const get = async (p, timeoutMs = 4000) => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetchImpl(base + p, {
        headers: { 'X-Agent-Token': token },
        signal: ctl.signal
      });
      if (r.status !== 200) throw Error('Agente respondió ' + r.status);
      return await r.text();
    } finally {
      clearTimeout(t);
    }
  };

  /** Instala la APK si falta, abre el puerto y arranca el agente. true si quedó listo. */
  async function start() {
    if (ready) return true;
    if (starting) return starting;
    const dev = serialNow();
    if (unavailable.has(dev)) return false; // ya se avisó: seguir con ADB
    starting = (async () => {
      try {
        const list = (await run(['shell', 'pm', 'list', 'instrumentation'])).toString();
        if (!list.includes(INSTRUMENTATION)) {
          // 1) ¿Existe la APK compilada? (no viene en el repositorio)
          if (!apkExists()) {
            unavailable.set(
              dev,
              'Delivery Agent no instalado y falta la APK (' +
                APK +
                '). Compílala con "gradle assembleDebug" en agent-android (ver README). Se usa ADB normal.'
            );
            log(unavailable.get(dev));
            return false;
          }
          log('Instalando Delivery Agent en el celular…');
          try {
            await run(['install', '-r', APK]);
          } catch (e) {
            unavailable.set(
              dev,
              'No se pudo instalar Delivery Agent: ' + e.message + ' Se usa ADB normal.'
            );
            log(unavailable.get(dev));
            return false;
          }
        }
        await run(['forward', `tcp:${port}`, `tcp:${port}`]);
        token = crypto.randomBytes(18).toString('hex');
        const args = [
          'shell',
          'am',
          'instrument',
          '-w',
          '-e',
          'token',
          token,
          '-e',
          'port',
          String(port),
          INSTRUMENTATION
        ];
        child = spawn(adb, dev ? ['-s', dev, ...args] : args, { windowsHide: true });
        child.on('error', () => {});
        child.on('exit', () => {
          child = null;
          ready = false;
        });
        // Esperar a que responda (máx. ~6 s).
        for (let i = 0; i < 30; i++) {
          try {
            await get('/ping', 800);
            ready = true;
            log('Delivery Agent listo.');
            return true;
          } catch {
            await new Promise(r => setTimeout(r, 200));
          }
        }
        await stop();
        return false;
      } catch (e) {
        log('Delivery Agent no disponible: ' + e.message);
        await stop();
        return false;
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  /** Detiene el agente (libera la lectura para `uiautomator dump`). */
  async function stop() {
    ready = false;
    try {
      child?.kill();
    } catch {}
    child = null;
    try {
      await run(['shell', 'am', 'force-stop', PKG]);
    } catch {}
  }

  /**
   * Envuelve `run`: las lecturas de pantalla van al agente; el resto, a ADB.
   *  - normal: espera hasta 300 ms de pantalla quieta (máx. 1500 ms)
   *  - rápida: mapas animados que nunca se quedan quietos (máx. 600 ms)
   */
  function wrapRun(adbRun) {
    const wrapped = async args => {
      const kind = readKind(args);
      if (!kind || !ready) return adbRun(args);
      const t0 = Date.now();
      try {
        const q = kind === 'rapida' ? '/tree?quiet=250&max=600' : '/tree?quiet=300&max=1500';
        const xml = await get(q);
        stats.agent++;
        stats.agentMs += Date.now() - t0;
        return Buffer.from(xml, 'utf8');
      } catch (e) {
        // Fallo del agente: detenerlo y seguir con uiautomator (ADB).
        log('Delivery Agent falló (' + e.message + '); se vuelve a uiautomator.');
        stats.fallback++;
        await stop();
        return adbRun(args);
      }
    };
    // Los adaptadores ven esta marca y exigen que el precio se mantenga
    // 1,5 s (con lecturas de ~0,3 s, "dos lecturas iguales" no basta).
    Object.defineProperty(wrapped, 'fastReads', { get: () => ready });
    return wrapped;
  }

  const status = () => ({
    ready,
    no_disponible: unavailable.get(serialNow()) || null,
    lecturas_agente: stats.agent,
    promedio_ms: stats.agent ? Math.round(stats.agentMs / stats.agent) : null,
    vueltas_a_adb: stats.fallback
  });

  return { start, stop, wrapRun, status, isReady: () => ready };
}

module.exports = { createAgent, readKind, apkExists, PKG, APK, INSTRUMENTATION };
