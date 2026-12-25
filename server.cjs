'use strict';
/**
 * ============================================================================
 *  SERVIDOR PRINCIPAL DE YANGO BRIDGE (server.cjs)
 * ============================================================================
 *  Arranque:  cd D:\YangoBridge\web  →  node server.cjs  →  http://127.0.0.1:3000
 *
 *  Este archivo hace cuatro cosas:
 *    1. Configuración y base de datos SQLite (crea las tablas si no existen).
 *    2. Utilidades: validación de datos, comandos ADB al celular, capturas.
 *    3. Servidor HTTP: entrega la página web y atiende la API /api/...
 *    4. Bloqueo "busy": solo una automatización del celular a la vez.
 *
 *  Mapa de la API (todas exigen el encabezado X-Bridge-Token de la página):
 *    GET  /api/records             lista de registros
 *    GET  /api/providers           proveedores y su estado de validación
 *    GET  /api/quotes?order_id=    últimas cotizaciones por proveedor de un pedido
 *    POST /api/quotes/compare      FASE 1: cotizar y comparar todos los proveedores
 *    POST /api/quotes/choose       guardar el proveedor y servicio que elige el operador
 *    GET  /api/notifications?after= cambios de estado del envío (para avisar al operador)
 *    GET  /api/orders/log?order_id=  historial del pedido con fecha y hora
 *    POST /api/orders/status       cambiar solo el estado del envío (botones del panel)
 *    GET  /api/yango-api/status    ¿API de Yango configurada? (sin mostrar el token)
 *    POST /api/yango-api/create    crear hasta 4 pedidos en Yango (sin confirmar)
 *    POST /api/yango-api/accept    confirmar esos pedidos (Yango busca repartidor)
 *    GET  /api/yango-api/claims?ids= estado de los pedidos enviados por API
 *    GET  /api/reports[/csv|/json] cierre de un periodo (ver reports.cjs)
 *    GET  /api/status              ¿está el celular conectado?
 *    GET  /api/screen              captura PNG de la pantalla del celular
 *    GET  /api/export              CSV simple de todos los registros
 *    POST /api/reports/backup      respaldo manual de la base
 *    POST /api/orders/import       importar pedidos JSON
 *    POST /api/details/draft       mensajes y plantillas de un pedido
 *    POST /api/details/save        guardar mensaje y/o plantilla de sucursal
 *    POST /api/details/prepare     reintentar preparación del formulario en Yango
 *    POST /api/orders/preview      abrir ruta y cotizar (opcional: preparar)
 *    POST /api/orders/prepare      abrir ruta, cotizar y preparar formulario
 *    POST /api/orders/indrive-fill escribir teléfono y comentario en inDrive
 *    POST /api/orders/uber-fill    elegir Moto y escribir destinatario e instrucciones en Uber
 *    POST /api/orders/request      pulsar Pedir / Ofrece tu precio (confirmado)
 *    POST /api/records             crear o editar un registro manual
 *    POST /api/open                abrir un enlace de ruta o la app de Yango
 *    POST /api/touch               tocar / deslizar en el celular
 *    POST /api/back                pulsar Atrás en el celular
 *
 *  Regla de oro: "Pedir" / "Ofrece tu precio" solo se pulsan con confirmación
 *  explícita del operador (precio exacto). Nunca se toca el método de pago.
 *  Importes en CENTAVOS (Bs 12,50 → 1250) y distancias en METROS.
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// 1. MÓDULOS Y CONFIGURACIÓN
// ---------------------------------------------------------------------------
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { parseOrders, normalize, isShortMapsLink } = require('./src/core/importer.cjs');
const { openAndQuote } = require('./src/yango/yango-ui.cjs');
const { prepareDetails, render, requestOrder, textForAdb } = require('./src/yango/yango-details.cjs');
const indrive = require('./src/providers/indrive.cjs');
const uber = require('./src/providers/uber.cjs');
const { DatabaseSync } = require('node:sqlite');
const reports = require('./src/core/reports.cjs');
const quotes = require('./src/core/quotes.cjs');
const orderLog = require('./src/core/order-log.cjs');
const operations = require('./src/core/operations.cjs');
const yangoApi = require('./src/providers/yango-api.cjs');
const envios = require('./src/yango/yango-envios.cjs');
const yango = require('./src/providers/yango.cjs');
const { createAdb, quoteShell } = require('./src/android/adb.cjs');
const { createTouchGuard } = require('./src/android/touch-guard.cjs');
const { createAutomationLog } = require('./src/android/automation-log.cjs');
const { createAgent, readKind, PKG: AGENT_PKG } = require('./src/android/agent.cjs');

// Carpeta raíz del proyecto (D:\YangoBridge), un nivel por encima de web/.
const root = path.resolve(__dirname, '..');
// Ruta de adb.exe y número de serie del celular. Se pueden cambiar con las
// variables de entorno YANGO_ADB y YANGO_DEVICE.
const adb = process.env.YANGO_ADB || path.join(root, 'android-sdk', 'platform-tools', 'adb.exe');
// Serie del celular: sin YANGO_DEVICE, ADB usa el único conectado.
// Celular en uso: YANGO_DEVICE, el último elegido en el panel (archivo
// database\dispositivo.txt) o, si no hay, el único conectado. Se puede cambiar
// desde "Celular remoto" (A72, A26…) sin reiniciar el servidor.
const deviceFile = path.join(root, 'database', 'dispositivo.txt');
let device = process.env.YANGO_DEVICE || '';
if (!device)
  try {
    device = fs.readFileSync(deviceFile, 'utf8').trim();
  } catch {}
const serial = () => device;
// Solo escucha en 127.0.0.1: no es accesible desde otros equipos de la red.
const port = 3000,
  host = '127.0.0.1';
// Token aleatorio nuevo en cada arranque. Se inserta en la página y la API
// lo exige; así otra web abierta en el navegador no puede usar la API.
const token = crypto.randomBytes(32).toString('hex');

// ---------------------------------------------------------------------------
// 2. BASE DE DATOS SQLITE
// ---------------------------------------------------------------------------
//  shipments            registro principal de cada envío (uno por order_id)
//  imported_orders      datos del pedido importado: estado de origen,
//                       elegibilidad y metadata (JSON normalizado)
//  live_quotes          última cotización leída en Yango (moto/auto/cargo)
//  branch_templates_v24 plantillas de mensajes por sucursal
//  detail_drafts_v24    mensajes de recogida/entrega editados por pedido
//  branch_templates / detail_drafts  tablas antiguas (v0.2.3), ya sin uso
const dbPath = path.join(root, 'database', 'yango-bridge.sqlite');
fs.mkdirSync(path.dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000;
CREATE TABLE IF NOT EXISTS shipments (id INTEGER PRIMARY KEY, order_id TEXT NOT NULL UNIQUE, order_name TEXT NOT NULL, customer TEXT NOT NULL, phone TEXT NOT NULL, branch TEXT NOT NULL, distance_m INTEGER, quote_cents INTEGER, final_cents INTEGER, payment TEXT NOT NULL, status TEXT NOT NULL, notes TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);`);
db.exec(
  `CREATE TABLE IF NOT EXISTS imported_orders (order_id TEXT PRIMARY KEY REFERENCES shipments(order_id), source_status TEXT NOT NULL, eligible INTEGER NOT NULL, metadata TEXT NOT NULL);`
);
db.exec(
  'CREATE TABLE IF NOT EXISTS live_quotes (order_id TEXT PRIMARY KEY, route_url TEXT NOT NULL, data TEXT NOT NULL);'
);
db.exec(
  'CREATE TABLE IF NOT EXISTS branch_templates (branch_key TEXT PRIMARY KEY, template TEXT NOT NULL); CREATE TABLE IF NOT EXISTS detail_drafts (order_id TEXT PRIMARY KEY, message TEXT NOT NULL);'
);
db.exec(
  'CREATE TABLE IF NOT EXISTS branch_templates_v24 (branch_key TEXT PRIMARY KEY, pickup TEXT NOT NULL, delivery TEXT NOT NULL); CREATE TABLE IF NOT EXISTS detail_drafts_v24 (order_id TEXT PRIMARY KEY, pickup TEXT NOT NULL, delivery TEXT NOT NULL);'
);
// Bitácora automática de cambios (triggers en reports.cjs).
reports.installAudit(db);
// Historial de cotizaciones por proveedor (tabla provider_quotes, en quotes.cjs).
quotes.installQuotes(db);
orderLog.installLog(db);
operations.init(db); // registro de operaciones y precios + enlaces de seguimiento
envios.installClaims(db);

// Registro de errores: D:\YangoBridge\logs\bridge-AAAA-MM-DD.log (un archivo por día).
const logDir = path.join(root, 'logs');
function logError(context, e) {
  try {
    fs.mkdirSync(logDir, { recursive: true });
    const line = `${new Date().toISOString()} [${context}] ${e?.message || e}\n`;
    fs.appendFileSync(path.join(logDir, `bridge-${reports.day()}.log`), line);
  } catch {}
}

// Respaldo diario: al arrancar y luego se comprueba cada minuto si cambió el día.
const backupDir = path.join(root, 'backups', 'sqlite');
function dailyBackup() {
  try {
    reports.backup(db, backupDir, true);
  } catch (e) {
    console.error('Respaldo diario: ' + e.message);
  }
}
dailyBackup();
setInterval(dailyBackup, 60000).unref();
// Vigilancia: pedidos "Solicitado" sin repartidor tras N minutos → "En revisión".
// El cambio de estado queda en la bitácora y los paneles abiertos avisan.
setInterval(() => {
  try {
    for (const m of orderLog.reviewStalled(db))
      console.log(`Sin repartidor: ${m.order_id} (${m.minutes} min) → En revisión`);
  } catch (e) {
    logError('vigilancia sin repartidor', e);
  }
}, 30000).unref();
// Seguimiento de los pedidos enviados por la API de Yango (cada 20 s).
let tracking = false;
setInterval(async () => {
  if (tracking) return;
  tracking = true;
  try {
    for (const c of await envios.trackClaims(db))
      console.log(`Yango API ${c.order_id}: ${c.from} → ${c.to}`);
  } catch (e) {
    logError('seguimiento Yango API', e);
  } finally {
    tracking = false;
  }
}, 20000).unref();

// ---------------------------------------------------------------------------
// 3. CONSTANTES DEL NEGOCIO
// ---------------------------------------------------------------------------

// Mensajes por defecto si la sucursal no tiene plantilla propia.
const defaultTemplates = {
  pickup:
    'Indicar que viene de Motoclick a la tienda {sucursal}. Recoger el pedido a nombre de {cliente}.',
  delivery:
    'Entregar el pedido a {cliente} en la ubicacion indicada. Cualquier consulta o inconveniente, llamar al cliente {cliente} al numero {telefono}.'
};
// Clave de sucursal = comercio + coordenadas exactas de recogida.
const branchKey = m => JSON.stringify([m.merchant || m.store, m.coords.slice(0, 2)]);
// Valores permitidos en los desplegables del formulario manual.
// "En revisión" (v0.4.2): no se encontró repartidor a tiempo (ver order-log.cjs).
const statuses = [
  'Pendiente',
  'Cotizado',
  'Solicitado',
  'En camino',
  'Entregado',
  'Cancelado',
  'En revisión'
];
/** Estados del repartidor: al pasar a uno de ellos se notifica al operador. */
const driverStatuses = ['Solicitado', 'En camino', 'Entregado', 'Cancelado', 'En revisión'];
const payments = ['Sin definir', 'Efectivo', 'QR', 'Tarjeta'];

// ---------------------------------------------------------------------------
// 4. UTILIDADES: CONSULTAS Y VALIDACIÓN
// ---------------------------------------------------------------------------

/**
 * Todos los registros con sus datos de importación y última cotización (más
 * nuevos primero). quote_snapshot: hora y precios de la última comparación.
 */
const list = () => {
  const snapshots = quotes.quoteSnapshots(db);
  // Última etapa del proceso de cada pedido (registro de operaciones).
  const stages = {};
  for (const o of db
    .prepare(
      "SELECT order_id,stage,result FROM operations WHERE id IN (SELECT MAX(id) FROM operations WHERE stage IN ('preparacion','solicitud') GROUP BY order_id)"
    )
    .all())
    stages[o.order_id] =
      o.stage === 'preparacion' && o.result === 'preparado' ? 'preparado' : o.result;
  return db
    .prepare(
      'SELECT s.*, i.source_status, i.eligible, i.metadata, q.data AS live_quote, t.url AS tracking_url FROM shipments s LEFT JOIN imported_orders i ON s.order_id=i.order_id LEFT JOIN live_quotes q ON q.order_id=s.order_id LEFT JOIN tracking_links t ON t.order_id=s.order_id ORDER BY s.id DESC'
    )
    .all()
    .map(r => ({
      ...r,
      quote_snapshot: snapshots[r.order_id] || null,
      forceable: !!r.metadata && isForceable(r) && canSend(r, true),
      // Precio de delivery del JSON (referencia, nunca cotización) y etapa del proceso.
      json_cents: r.metadata ? operations.jsonCents(JSON.parse(r.metadata)) : null,
      process_stage: stages[r.order_id] || null
    }));
};

/**
 * Lanza un error "controlado": su mensaje se muestra al usuario tal cual,
 * con el código HTTP indicado (400 = dato inválido, 404, 409 = conflicto…).
 */
function fail(msg, status = 400) {
  throw Object.assign(new Error(msg), { status });
}

/**
 * ¿Se puede enviar (elegir y preparar) este pedido?
 *  - r: fila con eligible, metadata, status y final_cents
 *  - force: el operador confirmó el ENVÍO FORZADO en el panel.
 * Normal: elegible, Pendiente/Cotizado y sin costo final. Forzado: además
 * cualquier pedido "solo consulta" (isForceable; autorizado por el
 * usuario 17-18/12/2026). Nunca si aquí ya está Solicitado/En camino/
 * Entregado o tiene costo final: evita pedir dos veces el mismo envío.
 */
function canSend(r, force = false) {
  if (!['Pendiente', 'Cotizado'].includes(r.status) || r.final_cents != null) return false;
  if (r.eligible) return true;
  return force === true && isForceable(r);
}
/**
 * ¿El pedido (no elegible) admite envío forzado? Cualquier pedido importado
 * "solo consulta", sea cual sea el motivo (autorizado 18/12/2026).
 */
function isForceable(r) {
  return !r.eligible && !!r.metadata;
}
/**
 * Mensajes de recogida y entrega de un pedido (fila shipments + metadata):
 * los guardados en detail_drafts_v24 o, si no hay, los de la plantilla.
 */
function orderMessages(r) {
  const meta = JSON.parse(r.metadata);
  const templates =
    db
      .prepare('SELECT pickup,delivery FROM branch_templates_v24 WHERE branch_key=?')
      .get(branchKey(meta)) || defaultTemplates;
  const values = {
    sucursal: r.branch || r.order_name,
    cliente: r.customer,
    telefono: r.phone,
    orden: r.order_id
  };
  return (
    db
      .prepare('SELECT pickup,delivery FROM detail_drafts_v24 WHERE order_id=?')
      .get(r.order_id) || {
      pickup: render(templates.pickup, values),
      delivery: render(templates.delivery, values)
    }
  );
}
/** Mensajes tal como se escribieron en Yango (o null si no son compatibles). */
function typedMessages(m) {
  try {
    return { pickup: textForAdb(m.pickup), delivery: textForAdb(m.delivery) };
  } catch {
    return null;
  }
}
/** Cambia el estado del envío tras pulsar el botón de solicitud y lo anota. */
function setSendStatus(id, prev, next, why) {
  const now = new Date().toISOString();
  db.prepare('UPDATE shipments SET status=?, updated_at=? WHERE order_id=?').run(next, now, id);
  orderLog.logEvent(db, id, 'estado', `${prev} → ${next} (${why})`, now);
}
/** Guarda la pantalla tras la solicitud en D:\YangoBridge\diagnosticos (local). */
function saveDiagnostic(id, providerId, xml) {
  try {
    const dir = path.join(root, 'diagnosticos');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(
      dir,
      `${providerId}-tras-solicitar-${String(id).replace(/[^\w-]/g, '_')}-${Date.now()}.xml`
    );
    fs.writeFileSync(file, xml);
    return file;
  } catch (e) {
    logError('diagnostico ' + id, e);
    return null;
  }
}
/**
 * Expande un enlace CORTO de Google Maps (maps.app.goo.gl) siguiendo sus
 * redirecciones (máx. 5, 6 s en total) hasta el enlace largo, que sí tiene
 * coordenadas. Solo se consulta a Google el propio enlace de Google; no se
 * envía ningún otro dato. Devuelve el enlace largo o lanza un error claro.
 */
async function expandMapsLink(link) {
  let url = link;
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), 6000);
  try {
    for (let i = 0; i < 5; i++) {
      const r = await fetch(url, { redirect: 'manual', signal: ctl.signal });
      const next = r.headers.get('location');
      if (!next) break;
      url = new URL(next, url).href;
      // Página de consentimiento de Google: el destino real va en "continue".
      const cont = new URL(url).searchParams.get('continue');
      if (/consent\.google\./.test(url) && cont) url = cont;
      if (!isShortMapsLink(url)) break;
    }
  } catch (e) {
    throw Error(
      'No se pudo abrir el enlace corto de Google Maps (' +
        (e.name === 'AbortError' ? 'sin respuesta' : e.message) +
        '). Pega las coordenadas o el enlace largo.'
    );
  } finally {
    clearTimeout(t);
  }
  if (isShortMapsLink(url))
    throw Error('El enlace corto de Google Maps no llevó a una ubicación. Pega las coordenadas.');
  return url;
}
/** Expande en el lugar los enlaces cortos de origen/destino de cada pedido. */
async function resolveShortLinks(orders) {
  const keys = [
    'from_location',
    'fromLocation',
    'origen',
    'merchant_location',
    'from_maps',
    'to_location',
    'toLocation',
    'destino',
    'to_maps'
  ];
  for (const o of orders)
    if (o && typeof o === 'object')
      for (const k of keys)
        if (isShortMapsLink(o[k])) o[k] = await expandMapsLink(String(o[k]).trim());
}

/** Lee un texto: recorta espacios, limita a n caracteres y puede exigir que no esté vacío. */
function str(v, n, required = false) {
  if (typeof v !== 'string') v = '';
  v = v.trim();
  if (v.length > n || (required && !v)) fail('Revisa los campos obligatorios o la longitud.');
  return v;
}
/**
 * Convierte un número decimal positivo a entero multiplicando por factor
 * (Bs → centavos con factor 100, km → metros con factor 1000). Vacío = null.
 */
function scaled(v, factor, max) {
  if (v === null || v === undefined || v === '') return null;
  if (!['string', 'number'].includes(typeof v) || !/^\d+(\.\d{1,3})?$/.test(String(v)))
    fail('Introduce un valor numerico positivo.');
  const n = Number(v);
  if (!Number.isFinite(n) || n > max) fail('Valor fuera de rango.');
  return Math.round(n * factor);
}
/**
 * Valida el formulario manual de un registro. Devuelve los valores en el
 * orden de las columnas de shipments (order_id … notes).
 */
function validate(b) {
  const s = str(b.status, 30),
    p = str(b.payment, 30);
  if (!statuses.includes(s) || !payments.includes(p)) fail('Estado o pago invalido.');
  return [
    str(b.order_id, 80, true),
    str(b.order_name, 160, true),
    str(b.customer, 160, true),
    str(b.phone, 40, true),
    str(b.branch, 120),
    scaled(b.distance, 1000, 10000),
    scaled(b.quote, 100, 100000),
    scaled(b.final, 100, 100000),
    p,
    s,
    str(b.notes, 1000)
  ];
}

// ---------------------------------------------------------------------------
// 5. CONTROL DEL CELULAR POR ADB
// ---------------------------------------------------------------------------

/**
 * Ejecuta un comando ADB en el celular configurado (máx. 12 s por comando).
 * Devuelve la salida como Buffer (bytes), necesario para las capturas PNG.
 * (La implementación está en adb.cjs, compartida con la herramienta de diagnóstico.)
 * Cada comando queda anotado en logs\automatizacion-AAAA-MM-DD.log
 * (automation-log.cjs) para saber dónde se quedó una automatización.
 */
const automationLog = createAutomationLog({ dir: logDir });
// inDrive: recogidas aprendidas (direcciones de sucursal) guardadas entre reinicios.
indrive.useLearnedFile(path.join(root, 'database', 'indrive-recogidas.json'));
const baseAdb = createAdb({ adb, serial });
const runAdb = automationLog.wrap(baseAdb, 'adb');
// ADB sin celular elegido (para listar los dispositivos conectados).
const listAdb = createAdb({ adb, serial: '' });
/** Modelo de cada celular (getprop), para registros y para el panel. */
const models = new Map();
async function deviceModel() {
  if (!device) return null;
  if (!models.has(device))
    models.set(
      device,
      (await runAdb(['shell', 'getprop', 'ro.product.model']).catch(() => Buffer.from('')))
        .toString()
        .trim() || null
    );
  return models.get(device);
}
/** "Modelo (serie)" del celular en uso, para el registro de operaciones. */
async function deviceLabel() {
  const m = await deviceModel().catch(() => null);
  return [m, device].filter(Boolean).join(' · ') || 'único conectado';
}
/** Celulares conectados: [{ serial, state, model }] (de `adb devices -l`). */
async function listDevices() {
  const out = (await listAdb(['devices', '-l'])).toString();
  return out
    .split(/\r?\n/)
    .slice(1)
    .map(l => l.trim())
    .filter(Boolean)
    .map(l => {
      const [s, state] = l.split(/\s+/);
      const model = (l.match(/\bmodel:(\S+)/) || [])[1] || null;
      return { serial: s, state, model: model && model.replace(/_/g, ' ') };
    });
}

/**
 * Detector de uso manual (touch-guard.cjs): escucha la pantalla táctil y los
 * botones del celular. Si una persona lo está usando, no se automatiza; si lo
 * toca durante una automatización, se cortan los comandos ADB.
 * Desactivar: $env:YANGO_DETECTOR = "off".
 */
const touchGuard = createTouchGuard({ adb, serial });
const DETECTOR_ON = (process.env.YANGO_DETECTOR || '').toLowerCase() !== 'off';
if (DETECTOR_ON) touchGuard.start();
process.on('exit', () => touchGuard.stop());
const BUSY_PHONE =
  'El celular se está usando a mano. Espera a que esté libre (8 s sin tocarlo) y vuelve a intentar.';

/**
 * Delivery Agent (agent.cjs + agent-android/): lee la pantalla en ~0,1 s en
 * lugar de ~3 s. SOLO se usa para COTIZAR. Encendido por defecto desde v0.5.2;
 * se apaga con $env:YANGO_AGENTE = "no" (si falla, vuelve solo a ADB).
 * Android permite una sola lectura de pantalla a la vez: mientras el agente
 * corre, `uiautomator dump` falla. Por eso rawRun lo detiene antes de
 * cualquier lectura directa por ADB (preparar el formulario, etc.).
 */
const AGENT_ON = (process.env.YANGO_AGENTE || 'si').toLowerCase() !== 'no';
const agent = createAgent({
  adb,
  serial,
  run: baseAdb,
  log: m => {
    console.log('[agente] ' + m);
    automationLog.note('[agente] ' + m);
  }
});
// Se registra aquí (y no en baseAdb) para no anotar dos veces cada comando.
const agentRun = automationLog.wrap(agent.wrapRun(baseAdb), 'agente');
process.on('exit', () => {
  if (agent.isReady()) agent.stop();
});

// Un agente que quedó corriendo de un arranque anterior bloquearía
// `uiautomator dump`: se detiene al iniciar (si se usa, arranca al cotizar).
runAdb(['shell', 'am', 'force-stop', AGENT_PKG]).catch(() => {});

/** ADB directo (sin agente): si el agente está leyendo, lo detiene primero. */
async function rawRun(args) {
  if (agent.isReady() && readKind(args)) await agent.stop();
  return runAdb(args);
}

/** run de ADB protegido para automatizar: falla si alguien usa el celular. */
function guardedRun(since = Date.now()) {
  if (touchGuard.recentlyUsed(8000)) fail(BUSY_PHONE, 409);
  return touchGuard.wrap(rawRun, since);
}
// Estado compartido del servidor:
let pendingScreen = null; // captura en curso (si dos pestañas la piden a la vez, se comparte)
let screenSize = null; // [ancho, alto] en píxeles de la última captura
let busy = false; // true mientras hay una automatización en el celular (bloqueo)

/** Captura la pantalla del celular en PNG y recuerda su tamaño para los toques. */
async function screen() {
  if (!pendingScreen)
    pendingScreen = runAdb(['exec-out', 'screencap', '-p'])
      .then(buf => {
        if (buf.length < 24 || buf.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a')
          fail('Captura no disponible.', 503);
        screenSize = [buf.readUInt32BE(16), buf.readUInt32BE(20)];
        return buf;
      })
      .finally(() => (pendingScreen = null));
  return pendingScreen;
}
/** Ejecuta un comando manual (toque, Atrás…) solo si no hay otra automatización en curso. */
async function control(args) {
  if (busy) fail('Hay otro comando en curso.', 409);
  busy = true;
  try {
    return await runAdb(args);
  } finally {
    busy = false;
  }
}
/**
 * Convierte una posición relativa de la imagen (0 a 1) en píxeles reales
 * del celular, usando el tamaño de la última captura.
 */
function point(x, y) {
  if (
    !screenSize ||
    typeof x !== 'number' ||
    typeof y !== 'number' ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    x < 0 ||
    x > 1 ||
    y < 0 ||
    y > 1
  )
    fail('Actualiza la pantalla antes de tocar.');
  return [
    Math.min(screenSize[0] - 1, Math.floor(x * screenSize[0])),
    Math.min(screenSize[1] - 1, Math.floor(y * screenSize[1]))
  ];
}

// ---------------------------------------------------------------------------
// 5b. COTIZACIONES DE YANGO: abrir, reutilizar y guardar
// ---------------------------------------------------------------------------

/**
 * Abre la ruta del pedido en Yango (con tariffClass=courier y modo rápido,
 * ver providers/yango.cjs).
 * reuse = true (FASE 2, preparar): si la última cotización de este pedido es
 * de hace menos de 3 minutos y Yango SIGUE mostrando exactamente ese mismo
 * origen y destino, se reutiliza la pantalla sin volver a abrir la ruta
 * (ahorra ~13 s). Si algo no coincide, se abre de nuevo normalmente.
 */
async function yangoOpen(orderId, url, { reuse = false } = {}) {
  if (reuse) {
    const last = quotes
      .latestQuotes(db, orderId, 5)
      .latest.find(q => q.provider === 'yango' && q.status === 'ok' && q.age_s <= 180);
    const route = last?.details?.extra?.route;
    if (route?.from && route?.to) {
      try {
        const t0 = Date.now();
        const s = await yango.currentScreen(rawRun);
        if (s.ready && s.moto != null && s.from === route.from && s.to === route.to)
          return {
            opened: true,
            category: 'Envíos',
            quote: {
              moto: s.moto,
              auto: s.auto,
              cargo: s.cargo,
              at: new Date().toISOString(),
              route: { from: s.from, to: s.to }
            },
            warning: null,
            mode: 'reutilizada',
            timings: { 'comprobar pantalla': Date.now() - t0, total: Date.now() - t0 }
          };
      } catch {}
    }
  }
  return openAndQuote(guardedRun(), yango.routeUrl(url), quoteShell, yango.openOptions());
}

/**
 * Guarda una cotización de Yango como "última cotización" del pedido
 * (live_quotes) y, si el pedido sigue pendiente y sin costo final, actualiza
 * su cotización y lo marca "Cotizado" (o mantiene el estado si es solo consulta).
 */
function storeYangoQuote(id, url, quote, current) {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.prepare(
      'INSERT INTO live_quotes VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET route_url=excluded.route_url,data=excluded.data'
    ).run(id, url, JSON.stringify(quote));
    if (['Pendiente', 'Cotizado'].includes(current.status) && current.final_cents == null)
      db.prepare('UPDATE shipments SET quote_cents=?,status=?,updated_at=? WHERE order_id=?').run(
        quote.moto,
        current.eligible ? 'Cotizado' : current.status,
        new Date().toISOString(),
        id
      );
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

/** Registra en el historial (provider_quotes) un resultado crudo de Yango. */
function logYangoQuote(id, result) {
  try {
    const r = quotes.normalizeResult(
      yango.provider,
      yango.toResult(result),
      result.timings?.total ?? null
    );
    quotes.saveQuote(db, id, r);
    if (r.status !== 'ok') logError('yango ' + id, r.message);
  } catch (e) {
    logError('historial ' + id, e);
  }
}

// ---------------------------------------------------------------------------
// 6. UTILIDADES HTTP
// ---------------------------------------------------------------------------

/** Lee el cuerpo JSON de una petición (máx. ~2 MB). Debe ser un objeto. */
function body(req) {
  return new Promise((resolve, reject) => {
    let s = '';
    req.setEncoding('utf8');
    req.on('data', c => {
      s += c;
      if (s.length > 2000000) {
        reject(Object.assign(new Error('Solicitud demasiado grande.'), { status: 413 }));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        const b = JSON.parse(s);
        if (!b || typeof b !== 'object' || Array.isArray(b)) throw Error();
        resolve(b);
      } catch {
        reject(Object.assign(new Error('JSON invalido.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}
/** Celda de CSV segura para Excel (evita que un texto se ejecute como fórmula). */
function csvCell(v) {
  let s = String(v ?? '');
  if (/^\s*[=+\-@\t\r\n]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}
// Archivos estáticos que puede pedir el navegador (lista cerrada).
const files = {
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/qr.js': ['qr.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8']
};
const base = `http://${host}:${port}`;

// ===========================================================================
// 7. SERVIDOR HTTP: cada petición pasa por aquí
// ===========================================================================
const server = http.createServer(async (req, res) => {
  // Encabezados de seguridad: sin caché, sin incrustar la página en otras webs
  // y solo scripts/estilos propios (Content-Security-Policy).
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' blob:; script-src 'self'; style-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
  );
  /** Envía la respuesta (convierte a JSON si el tipo es JSON). */
  const send = (status, data, type = 'application/json; charset=utf-8') => {
    res.writeHead(status, { 'Content-Type': type });
    res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
  };
  try {
    // --- Seguridad: solo se aceptan peticiones dirigidas a 127.0.0.1/localhost
    //     (protege contra ataques de "DNS rebinding").
    if (![`${host}:${port}`, `localhost:${port}`].includes(req.headers.host))
      fail('Solo acceso local.', 403);
    const u = new URL(req.url, base),
      p = u.pathname;

    // --- Página web y archivos estáticos ------------------------------------
    // La página se entrega con el token de sesión insertado en lugar de __TOKEN__.
    if (req.method === 'GET' && p === '/') {
      return send(
        200,
        fs
          .readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
          .replace('__TOKEN__', token),
        'text/html; charset=utf-8'
      );
    }
    if (req.method === 'GET' && files[p]) {
      const [f, t] = files[p];
      return send(200, fs.readFileSync(path.join(__dirname, 'public', f)), t);
    }
    if (!p.startsWith('/api/')) fail('No encontrado.', 404);

    // --- A partir de aquí, todo es API: exige token y origen local ----------
    if (req.headers['x-bridge-token'] !== token)
      fail('Sesion local invalida. Recarga la pagina.', 403);
    if (req.headers.origin && ![base, `http://localhost:${port}`].includes(req.headers.origin))
      fail('Origen no permitido.', 403);

    // =======================================================================
    // API de LECTURA (GET)
    // =======================================================================

    // Lista de registros para la tabla.
    if (req.method === 'GET' && p === '/api/records') return send(200, list());

    // Proveedores disponibles y su estado de validación.
    if (req.method === 'GET' && p === '/api/providers')
      return send(200, { providers: quotes.providerInfo(), yango: yango.config });

    // Últimas cotizaciones de cada proveedor para un pedido (con antigüedad).
    // --- Notificaciones de estado del envío --------------------------------
    // Cada panel abierto pregunta cada pocos segundos "¿qué cambió después del
    // evento N?". La fuente es la bitácora (report_events), que ya registra
    // todo cambio de shipments: un cambio de estado hecho a mano, por otro
    // operador o (en el futuro) por el seguimiento automático, avisa igual.
    // Solo se avisan los estados del repartidor, no Pendiente → Cotizado.
    // Sin "after" (primera llamada) se devuelve solo el último id, para no
    // repetir avisos antiguos al abrir la página.
    if (req.method === 'GET' && p === '/api/notifications') {
      const lastId = db.prepare('SELECT COALESCE(MAX(id),0) AS n FROM report_events').get().n;
      const after = Number(u.searchParams.get('after'));
      if (!Number.isInteger(after) || after < 0) return send(200, { last_id: lastId, items: [] });
      const items = db
        .prepare(
          `SELECT id, at, order_id,
                  json_extract(before_json,'$.status') AS from_status,
                  json_extract(after_json,'$.status') AS to_status,
                  json_extract(after_json,'$.customer') AS customer,
                  json_extract(after_json,'$.branch') AS branch
           FROM report_events
           WHERE id > ? AND entity='shipments' AND action='update'
             AND json_extract(before_json,'$.status') IS NOT json_extract(after_json,'$.status')
           ORDER BY id LIMIT 50`
        )
        .all(after)
        .filter(e => driverStatuses.includes(e.to_status));
      return send(200, { last_id: lastId, items });
    }

    // Historial del pedido (order_log), con fecha y hora de cada evento.
    if (req.method === 'GET' && p === '/api/orders/log')
      return send(200, {
        log: orderLog.orderLog(db, str(u.searchParams.get('order_id'), 80, true))
      });

    // ?service=auto para el flujo de envío en auto (por defecto, moto).
    if (req.method === 'GET' && p === '/api/quotes') {
      const service = u.searchParams.get('service') || 'moto';
      if (!quotes.SERVICES.includes(service)) fail('Servicio no válido: moto o auto.');
      return send(
        200,
        quotes.latestQuotes(db, str(u.searchParams.get('order_id'), 80, true), 30, service)
      );
    }

    // Cierre de periodo: en pantalla (JSON), descarga CSV o descarga JSON.
    if (
      req.method === 'GET' &&
      ['/api/reports', '/api/reports/csv', '/api/reports/json'].includes(p)
    ) {
      const period = reports.period(u.searchParams),
        report = reports.buildReport(db, period),
        name = `delivery-${period.basis}-${period.from || 'inicio'}-${period.to || 'hoy'}`;
      if (p.endsWith('/csv')) {
        res.setHeader('Content-Disposition', `attachment; filename="${name}.csv"`);
        return send(200, reports.csv(report), 'text/csv; charset=utf-8');
      }
      if (p.endsWith('/json'))
        res.setHeader('Content-Disposition', `attachment; filename="${name}.json"`);
      return send(200, report);
    }

    // ¿El celular está conectado y autorizado? (adb get-state → "device")
    // Registro de operaciones y precios: JSON (por pedido o todos) o CSV.
    if (req.method === 'GET' && p === '/api/operations')
      return send(200, {
        operations: operations.list(db, u.searchParams.get('order_id') || null, 500)
      });
    if (req.method === 'GET' && p === '/api/operations/csv') {
      res.setHeader('Content-Disposition', 'attachment; filename="operaciones.csv"');
      return send(
        200,
        operations.csv(operations.list(db, null, 100000)),
        'text/csv; charset=utf-8'
      );
    }

    // Celulares conectados y el que está en uso (A72, A26…).
    if (req.method === 'GET' && p === '/api/devices')
      return send(200, {
        selected: device,
        model: await deviceModel().catch(() => null),
        devices: await listDevices()
      });

    if (req.method === 'GET' && p === '/api/status') {
      const out = (await runAdb(['get-state'])).toString().trim();
      // manual_use: detector de uso manual (último toque físico, sin datos de la pantalla).
      return send(200, {
        connected: out === 'device',
        manual_use: touchGuard.status(),
        agent: { enabled: AGENT_ON, ...agent.status() }
      });
    }

    // Captura de pantalla del celular (la página la pide cada ~0,9 s).
    // API de Yango Delivery: ¿configurada? (sin mostrar el token) y estado de
    // los pedidos creados por API. Los envíos (create/accept) están más abajo.
    if (req.method === 'GET' && p === '/api/yango-api/status')
      return send(200, yangoApi.publicStatus());
    if (req.method === 'GET' && p === '/api/yango-api/claims') {
      const ids = String(u.searchParams.get('ids') || '')
        .split(',')
        .map(x => x.trim())
        .filter(Boolean)
        .slice(0, 50);
      return send(200, { claims: envios.claimsOf(db, ids) });
    }
    if (req.method === 'GET' && p === '/api/screen') return send(200, await screen(), 'image/png');

    // Exportación CSV simple de todos los registros (versión anterior a los cierres).
    if (req.method === 'GET' && p === '/api/export') {
      const rows = [
        [
          'Orden',
          'Pedido',
          'Cliente',
          'Telefono',
          'Sucursal',
          'Distancia km',
          'Cotizacion Bs',
          'Ultima moto Bs',
          'Ultimo auto Bs',
          'Ultimo cargo desde Bs',
          'Fecha cotizacion UTC',
          'Precio antes de Pedir Bs',
          'Fecha precio antes de Pedir UTC',
          'Costo final Bs',
          'Pago',
          'Estado Yango',
          'Estado original',
          'Solo consulta',
          'Observaciones',
          'Creado UTC',
          'Actualizado UTC'
        ],
        ...list().map(r => [
          r.order_id,
          r.order_name,
          r.customer,
          r.phone,
          r.branch,
          r.distance_m == null ? '' : r.distance_m / 1000,
          r.quote_cents == null ? '' : (r.quote_cents / 100).toFixed(2),
          ...(() => {
            const q = r.live_quote ? JSON.parse(r.live_quote) : {};
            return [q.moto, q.auto, q.cargo]
              .map(v => (v == null ? '' : (v / 100).toFixed(2)))
              .concat(
                q.at || '',
                q.preRequest == null ? '' : (q.preRequest / 100).toFixed(2),
                q.preRequestAt || ''
              );
          })(),
          r.final_cents == null ? '' : (r.final_cents / 100).toFixed(2),
          r.payment,
          r.eligible === 0 ? '' : r.status,
          r.source_status ?? '',
          r.eligible === 0 ? 'Si' : 'No',
          r.notes,
          r.created_at,
          r.updated_at
        ])
      ];
      res.setHeader('Content-Disposition', 'attachment; filename="envios.csv"');
      return send(
        200,
        '\ufeff' + rows.map(r => r.map(csvCell).join(';')).join('\r\n'),
        'text/csv; charset=utf-8'
      );
    }
    // =======================================================================
    // API de ACCIONES (POST con cuerpo JSON)
    // =======================================================================
    if (req.method !== 'POST') fail('No encontrado.', 404);
    if (!(req.headers['content-type'] || '').startsWith('application/json'))
      fail('Formato invalido.', 415);
    const b = await body(req);

    // --- Elegir el celular en uso ----------------------------------------
    // Solo si no hay una automatización en curso. Se detiene el agente y se
    // reinicia el detector de uso manual para el nuevo celular.
    if (p === '/api/devices/select') {
      const s = str(b.serial, 80, true);
      if (busy) fail('Espera a que termine el comando de Android.', 409);
      const found = (await listDevices()).find(d => d.serial === s);
      if (!found) fail('Ese celular no está conectado.', 404);
      if (found.state !== 'device')
        fail(
          'El celular no está listo (' +
            found.state +
            '): desbloquéalo y autoriza la depuración USB.',
          409
        );
      if (agent.isReady()) await agent.stop();
      device = s;
      screenSize = null;
      if (DETECTOR_ON) touchGuard.restart();
      try {
        fs.writeFileSync(deviceFile, s);
      } catch {}
      automationLog.note('[dispositivo] en uso: ' + (found.model || s));
      return send(200, { ok: true, selected: s, model: found.model });
    }

    // --- Respaldo manual de la base --------------------------------------
    if (p === '/api/reports/backup') {
      if (busy) fail('Espera que termine la preparacion.', 409);
      return send(200, reports.backup(db, backupDir));
    }

    // --- Importar pedidos -------------------------------------------------
    // Acepta {text: "..."} (texto pegado), {orders: [...]} o {order: {...}}.
    // Para cada pedido:
    //   - nuevo                 → se inserta (estado Pendiente)
    //   - existente sin cambios → se cuenta como "sin cambios"
    //   - versión más vieja     → se ignora (stale)
    //   - registro manual con el mismo ID → no se toca (conflicts)
    //   - existente con cambios → se actualiza; si cambian las coordenadas se
    //     borran la cotización y los mensajes guardados, porque ya no valen.
    // Todo el lote va en una transacción: o se guarda entero o nada.
    if (p === '/api/orders/import') {
      if (busy) fail('Espera a que termine el comando de Android.', 409);
      let orders;
      try {
        orders =
          typeof b.text === 'string'
            ? parseOrders(b.text)
            : Array.isArray(b.orders)
              ? b.orders
              : [b.order];
      } catch (e) {
        fail(e.message);
      }
      if (!orders.length || orders.length > 100) fail('Importa entre 1 y 100 pedidos por lote.');
      // Enlaces cortos de Google Maps → enlace largo con coordenadas.
      try {
        await resolveShortLinks(orders);
      } catch (e) {
        fail(e.message, 422);
      }
      // Contadores y listas para el resumen que se muestra al usuario.
      let imported = 0,
        updated = 0,
        duplicates = 0,
        stale = 0,
        errors = [],
        orderIds = [],
        staleIds = [],
        conflicts = [];
      const now = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        for (let i = 0; i < orders.length; i++) {
          // Validar y normalizar; si falla, se anota el error y se sigue con el siguiente.
          let o;
          try {
            o = normalize(orders[i]);
          } catch (e) {
            errors.push({
              index: i + 1,
              id:
                typeof orders[i]?.id === 'number' || typeof orders[i]?.id === 'string'
                  ? String(orders[i].id)
                  : null,
              error: e.message
            });
            continue;
          }
          // customer y phone van en shipments; el resto (meta) en imported_orders.
          const { customer, phone, ...meta } = o;
          // ¿Ya existía este pedido?
          const prior = db
            .prepare(
              'SELECT s.*, i.metadata FROM shipments s LEFT JOIN imported_orders i ON i.order_id=s.order_id WHERE s.order_id=?'
            )
            .get(o.id);
          if (prior) {
            // Existe pero fue creado a mano (sin metadata): no se sobrescribe.
            if (!prior.metadata) {
              conflicts.push(o.id);
              duplicates++;
              continue;
            }
            const old = JSON.parse(prior.metadata),
              before = Date.parse(old.sourceUpdated),
              incoming = Date.parse(o.sourceUpdated);
            // La versión que llega es más antigua que la guardada: se ignora.
            if (Number.isFinite(before) && (!Number.isFinite(incoming) || incoming < before)) {
              stale++;
              staleIds.push(o.id);
              continue;
            }
            // Idéntico a lo guardado: nada que hacer.
            if (
              JSON.stringify(old) === JSON.stringify(meta) &&
              prior.customer === o.customer &&
              prior.phone === o.phone
            ) {
              duplicates++;
              orderIds.push(o.id);
              continue;
            }
            // Hay cambios. ¿Cambió la ruta (coordenadas)?
            const changed = JSON.stringify(old.coords) !== JSON.stringify(o.coords);
            // Si cambió la ruta, el cliente, el teléfono o la sucursal, los
            // mensajes guardados ya no sirven: se borran para regenerarlos.
            if (
              changed ||
              prior.customer !== o.customer ||
              prior.phone !== o.phone ||
              prior.branch !== o.store
            ) {
              db.prepare('DELETE FROM detail_drafts WHERE order_id=?').run(o.id);
              db.prepare('DELETE FROM detail_drafts_v24 WHERE order_id=?').run(o.id);
            }
            // Si cambió la ruta, la cotización vieja tampoco sirve.
            if (changed) db.prepare('DELETE FROM live_quotes WHERE order_id=?').run(o.id);
            // Se vuelve a "Pendiente" solo si aún no se había pedido ni pagado.
            const resetQuote =
              changed &&
              ['Pendiente', 'Cotizado'].includes(prior.status) &&
              prior.final_cents == null;
            db.prepare(
              'UPDATE shipments SET order_name=?,customer=?,phone=?,branch=?,distance_m=?,quote_cents=?,status=?,updated_at=? WHERE order_id=?'
            ).run(
              o.store,
              o.customer,
              o.phone,
              o.store,
              o.dist,
              resetQuote ? null : prior.quote_cents,
              resetQuote ? 'Pendiente' : prior.status,
              now,
              o.id
            );
            db.prepare(
              'UPDATE imported_orders SET source_status=?,eligible=?,metadata=? WHERE order_id=?'
            ).run(o.status, o.eligible ? 1 : 0, JSON.stringify(meta), o.id);
            updated++;
            orderIds.push(o.id);
            orderLog.logEvent(
              db,
              o.id,
              'importado',
              'Reimportado (datos actualizados). Estado de origen: ' + o.status
            );
            continue;
          }
          // Pedido nuevo: crear el registro y sus datos de importación.
          db.prepare(
            'INSERT INTO shipments(order_id,order_name,customer,phone,branch,distance_m,quote_cents,final_cents,payment,status,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,NULL,NULL,?,?,?,?,?)'
          ).run(
            o.id,
            o.store,
            o.customer,
            o.phone,
            o.store,
            o.dist,
            'Sin definir',
            'Pendiente',
            o.instructions,
            now,
            now
          );
          db.prepare('INSERT INTO imported_orders VALUES(?,?,?,?)').run(
            o.id,
            o.status,
            o.eligible ? 1 : 0,
            JSON.stringify(meta)
          );
          imported++;
          orderIds.push(o.id);
          orderLog.logEvent(
            db,
            o.id,
            'importado',
            'Pedido importado. Estado de origen: ' +
              o.status +
              (o.eligible ? '' : ' (solo consulta)')
          );
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      return send(200, {
        imported,
        updated,
        duplicates,
        stale,
        errors,
        orderIds,
        staleIds,
        conflicts
      });
    }
    // --- FASE 1: comparar precios de todos los proveedores -----------------
    // Cotiza el pedido en Yango (celular), inDrive y Uber (cuando estén
    // integrados) y la estimación interna. No escribe nombres, teléfonos ni
    // mensajes en ninguna app y nunca solicita un repartidor (eso es
    // /api/orders/request, tras la confirmación final del operador).
    // reuseSeconds (opcional, máx. 600): reutilizar una cotización de Yango
    // de este pedido si tiene menos de esos segundos.
    // service: 'moto' (por defecto, pestaña Envíos) o 'auto' (pestaña Envíos
    // en auto, solo cuando el operador lo pide).
    // providers (opcional): ["yango"], ["uber"]… para cotizar por partes. El
    // panel lo usa para mostrar cada proveedor apenas termina, en vez de
    // esperar a los tres (un solo celular: van uno tras otro).
    if (p === '/api/quotes/compare') {
      const id = str(b.order_id, 80, true);
      const service = b.service == null ? 'moto' : str(b.service, 10, true);
      if (!quotes.SERVICES.includes(service)) fail('Servicio no válido: moto o auto.');
      const known = quotes.PROVIDERS.map(q => q.id);
      if (
        b.providers != null &&
        (!Array.isArray(b.providers) ||
          !b.providers.length ||
          !b.providers.every(x => known.includes(x)))
      )
        fail('Lista de proveedores no válida.');
      const providers = quotes.PROVIDERS.filter(q => !b.providers || b.providers.includes(q.id));
      const sql =
        'SELECT s.status,s.distance_m,s.final_cents,i.eligible,i.metadata FROM imported_orders i JOIN shipments s ON s.order_id=i.order_id WHERE s.order_id=?';
      const r = db.prepare(sql).get(id);
      if (!r) fail('Orden importada no encontrada.', 404);
      const meta = JSON.parse(r.metadata);
      if (busy) fail('Hay otra ruta o comando en curso.', 409);
      busy = true;
      try {
        // ¿Hay cotizaciones recientes que se puedan reutilizar?
        const cached = {};
        const reuse = Number.isInteger(b.reuseSeconds)
          ? Math.min(600, Math.max(0, b.reuseSeconds))
          : 0;
        const fromRow = (pid, row, cents) => ({
          ...quotes.normalizeResult(
            quotes.PROVIDERS.find(q => q.id === pid),
            { status: 'ok', price_cents: cents, message: row.message },
            0,
            service
          ),
          at: row.at,
          age_s: row.age_s,
          extra: row.details?.extra || null
        });
        const motoRows = quotes.latestQuotes(db, id, 10, 'moto').latest;
        if (reuse > 0) {
          for (const last of quotes.latestQuotes(db, id, 10, service).latest)
            if (last.provider === 'yango' && last.status === 'ok' && last.age_s <= reuse)
              cached.yango = fromRow('yango', last, last.price_cents);
        }
        // Envío en auto: Yango y Uber muestran moto y auto en la MISMA pantalla.
        // Si la lectura de moto tiene menos de 3 min, el precio de auto sale de
        // ella sin volver a abrir la app (respuesta inmediata). derived: se
        // guarda como fila de auto (con la hora de la lectura original) para
        // poder elegirla después.
        if (service === 'auto')
          for (const pid of ['yango', 'uber']) {
            const moto = motoRows.find(
              q => q.provider === pid && q.status === 'ok' && q.age_s <= 180
            );
            if (!cached[pid] && moto?.details?.extra?.auto != null)
              cached[pid] = { ...fromRow(pid, moto, moto.details.extra.auto), derived: true };
          }
        // Direcciones que resolvió Yango (inDrive busca la RECOGIDA por ese texto).
        // Las direcciones de un pedido no cambian (si se reimporta con otra ruta,
        // se descarta todo): sirve la última lectura de Yango, aunque sea antigua.
        // Así se puede cotizar solo inDrive sin volver a abrir Yango.
        const yangoRow = quotes
          .latestQuotes(db, id, 30, 'moto')
          .history.find(
            q => q.provider === 'yango' && q.status === 'ok' && q.details?.extra?.route
          );
        const order = {
          order_id: id,
          url: meta.url,
          coords: meta.coords,
          distance_m: r.distance_m,
          route: yangoRow?.details?.extra?.route || null
        };
        // Con el agente activado, las lecturas de la cotización van por él (si no
        // arranca, agentRun sigue por ADB automáticamente).
        if (AGENT_ON) await agent.start();
        const ctx = {
          run: AGENT_ON ? agentRun : rawRun,
          guard: touchGuard,
          quoteShell,
          history: () => quotes.yangoHistory(db),
          // Registro de la automatización: inicio y fin de cada proveedor.
          trace: text => automationLog.note(`[pedido ${id}] ${text}`)
        };
        const results = await quotes.compare({ ctx, order, cached, service, providers });
        // Si el pedido se reimportó con otra ruta durante la consulta, no se guarda nada.
        const current = db.prepare(sql).get(id);
        if (!current || JSON.parse(current.metadata).url !== meta.url)
          fail('La ruta cambio durante la consulta. Vuelve a importar o consultar.', 409);
        for (const q of results) {
          if (q.reused && !q.derived) continue;
          quotes.saveQuote(db, id, q);
          if (q.status !== 'no_configurado')
            orderLog.logEvent(
              db,
              id,
              'cotizacion',
              `${q.name || q.provider} ${q.service}: ${q.status}` +
                (q.price_cents != null
                  ? ` Bs ${(q.price_cents / 100).toFixed(2)} (${q.price_type})`
                  : '') +
                (q.duration_ms ? ` · ${(q.duration_ms / 1000).toFixed(1)} s` : '') +
                (q.status !== 'ok' && q.message ? ' · ' + q.message : '')
            );
          if (q.status === 'error') logError(q.provider + ' ' + id, q.message);
          if (q.status !== 'no_configurado' && q.provider !== 'estimacion')
            operations.record(db, {
              order_id: id,
              stage: 'cotizacion',
              result: q.status,
              provider: q.provider,
              meta,
              quote_cents: q.price_cents,
              distance_m: r.distance_m,
              status: current.status,
              device: await deviceLabel(),
              duration_ms: q.duration_ms,
              error: q.status === 'ok' ? null : q.message
            });
        }
        const y = results.find(q => q.provider === 'yango');
        if (y?.status === 'ok' && !y.reused && y.raw?.quote)
          storeYangoQuote(id, meta.url, y.raw.quote, current);
        const eligible =
          !!current.eligible &&
          ['Pendiente', 'Cotizado'].includes(current.status) &&
          current.final_cents == null;
        return send(200, {
          order_id: id,
          service,
          eligible,
          // Envío forzado disponible (pedido completado o con repartidor en el origen).
          forceable: !eligible && canSend(current, true),
          reasons: meta.reasons || [],
          cheapest: quotes.cheapest(results),
          // "raw" (datos internos de la lectura) no se envía al navegador.
          results: results.map(({ raw, ...q }) => ({
            ...q,
            can_prepare: q.can_prepare && eligible
          }))
        });
      } finally {
        busy = false;
      }
    }

    // --- Envíos por la API de Yango Delivery (varios a la vez) ---------------
    //   (status y claims son GET: están más arriba, antes del filtro de POST)
    //   create: crea los pedidos en Yango (máx. 4) y devuelve el precio ofertado.
    //           NO pide repartidor todavía.
    //   accept: el operador confirma → Yango busca repartidor.
    //   claims: estado de los pedidos creados por API.
    if (p === '/api/yango-api/create' || p === '/api/yango-api/accept') {
      const ids = Array.isArray(b.order_ids)
        ? [...new Set(b.order_ids.map(x => str(x, 80, true)))]
        : [];
      if (!ids.length || ids.length > 4) fail('Elige entre 1 y 4 pedidos.');
      // Solo pedidos elegibles: pendientes / cotizados, sin repartidor ni costo final.
      const rowsById = {};
      for (const id of ids) {
        const r = db
          .prepare(
            'SELECT s.*,i.eligible,i.metadata FROM shipments s JOIN imported_orders i ON i.order_id=s.order_id WHERE s.order_id=?'
          )
          .get(id);
        if (!r) fail('Pedido no encontrado: ' + id, 404);
        const okStatus = p.endsWith('create')
          ? ['Pendiente', 'Cotizado']
          : ['Pendiente', 'Cotizado', 'En revisión'];
        if (!r.eligible || !okStatus.includes(r.status) || r.final_cents != null)
          fail('Pedido ' + id + ': histórico, asignado o con costo final. No se envía.', 409);
        rowsById[id] = r;
      }
      try {
        if (p.endsWith('accept')) return send(200, { results: await envios.acceptClaims(db, ids) });
        const service = b.service === 'auto' ? 'auto' : 'moto';
        const orders = ids.map(id => {
          const r = rowsById[id],
            meta = JSON.parse(r.metadata);
          const templates =
            db
              .prepare('SELECT pickup,delivery FROM branch_templates_v24 WHERE branch_key=?')
              .get(branchKey(meta)) || defaultTemplates;
          const values = {
            sucursal: r.branch || r.order_name,
            cliente: r.customer,
            telefono: r.phone,
            orden: r.order_id
          };
          const msgs = db
            .prepare('SELECT pickup,delivery FROM detail_drafts_v24 WHERE order_id=?')
            .get(id) || {
            pickup: render(templates.pickup, values),
            delivery: render(templates.delivery, values)
          };
          return {
            order_id: id,
            coords: meta.coords,
            from: meta.from,
            to: meta.to,
            customer: r.customer,
            phone: r.phone,
            branch: r.branch,
            pickup: msgs.pickup,
            delivery: msgs.delivery
          };
        });
        return send(200, { results: await envios.createClaims(db, orders, service) });
      } catch (e) {
        if (e.status) fail(e.message, e.status);
        throw e;
      }
    }

    // --- Cambiar solo el estado del envío ------------------------------------
    // Botones del panel: "Ya pedí" (Solicitado: empieza a contar el tiempo sin
    // repartidor), "Repartidor asignado" (En camino), "Entregado"…
    // Queda en el historial y en la bitácora (y por tanto en los avisos).
    if (p === '/api/orders/status') {
      const id = str(b.order_id, 80, true),
        next = str(b.status, 30, true),
        note = str(b.note, 200);
      // "Pendiente" solo para deshacer una solicitud cancelada en la app
      // (desde Solicitado o En revisión y sin costo final).
      if (!driverStatuses.includes(next) && next !== 'Pendiente')
        fail('Estado no válido para el envío.');
      const r = db.prepare('SELECT status,final_cents FROM shipments WHERE order_id=?').get(id);
      if (!r) fail('Pedido no encontrado.', 404);
      if (
        next === 'Pendiente' &&
        (!['Solicitado', 'En revisión'].includes(r.status) || r.final_cents != null)
      )
        fail('Solo un pedido Solicitado o En revisión, sin costo final, vuelve a Pendiente.', 409);
      if (r.status === next) return send(200, { ok: true, status: next, unchanged: true });
      const now = new Date().toISOString();
      db.prepare('UPDATE shipments SET status=?, updated_at=? WHERE order_id=?').run(next, now, id);
      orderLog.logEvent(
        db,
        id,
        'estado',
        `${r.status} → ${next} (operador)` + (note ? ' · ' + note : ''),
        now
      );
      return send(200, { ok: true, status: next });
    }

    // --- Elegir proveedor ----------------------------------------------------
    // Guarda en provider_choices qué proveedor (yango/indrive/uber) y servicio
    // (moto/auto) eligió el operador, a partir de una cotización real reciente.
    // No solicita nada: solo deja registro. Pedidos completados, cancelados,
    // asignados o con costo final no admiten elección.
    if (p === '/api/quotes/choose') {
      const id = str(b.order_id, 80, true),
        providerId = str(b.provider, 20, true),
        service = b.service == null ? 'moto' : str(b.service, 10, true);
      const r = db
        .prepare(
          'SELECT s.status,s.final_cents,i.eligible,i.metadata FROM imported_orders i JOIN shipments s ON s.order_id=i.order_id WHERE s.order_id=?'
        )
        .get(id);
      if (!r) fail('Orden importada no encontrada.', 404);
      const forced = !r.eligible && b.force === true;
      if (!canSend(r, b.force === true))
        fail(
          'Pedido histórico, asignado o con costo final: solo consulta, no se elige proveedor.',
          409
        );
      if (forced)
        orderLog.logEvent(
          db,
          id,
          'forzado',
          'Envío FORZADO por el operador (pedido no pendiente en el origen): ' +
            (JSON.parse(r.metadata).reasons || []).join('; ')
        );
      try {
        const choice = quotes.chooseProvider(db, id, providerId, service);
        orderLog.logEvent(
          db,
          id,
          'eleccion',
          `Elegido ${providerId} ${service} Bs ${(choice.price_cents / 100).toFixed(2)}` +
            (choice.best_provider && choice.best_provider !== providerId
              ? ` (mejor opción: ${choice.best_provider} Bs ${(choice.best_cents / 100).toFixed(2)})`
              : ' (mejor opción)')
        );
        const provider = quotes.PROVIDERS.find(q => q.id === providerId);
        return send(200, { ok: true, choice, can_prepare: !!provider.canPrepare });
      } catch (e) {
        if (e.status) fail(e.message, e.status);
        throw e;
      }
    }

    // --- Mensajes de recogida/entrega (panel "Preparar detalles") ----------
    //   draft:   devuelve plantillas, mensajes actuales y si es elegible
    //   save:    guarda el mensaje del pedido (y opcionalmente la plantilla)
    //   prepare: guarda y rellena el formulario en Yango (yango-details.cjs)
    if (['/api/details/draft', '/api/details/save', '/api/details/prepare'].includes(p)) {
      const id = str(b.order_id, 80, true),
        r = db
          .prepare(
            'SELECT s.*,i.eligible,i.metadata FROM shipments s JOIN imported_orders i ON i.order_id=s.order_id WHERE s.order_id=?'
          )
          .get(id);
      if (!r) fail('Orden importada no encontrada.', 404);
      // Plantilla de la sucursal (o la de por defecto) y mensajes del pedido
      // (los guardados o, si no hay, generados desde la plantilla).
      const m = JSON.parse(r.metadata),
        key = branchKey(m),
        templates =
          db
            .prepare('SELECT pickup,delivery FROM branch_templates_v24 WHERE branch_key=?')
            .get(key) || defaultTemplates;
      const generate = t =>
        render(t, {
          sucursal: r.branch || r.order_name,
          cliente: r.customer,
          telefono: r.phone,
          orden: r.order_id
        });
      const messages = db
        .prepare('SELECT pickup,delivery FROM detail_drafts_v24 WHERE order_id=?')
        .get(id) || { pickup: generate(templates.pickup), delivery: generate(templates.delivery) };
      if (p === '/api/details/draft')
        return send(200, {
          templates,
          messages,
          eligible:
            !!r.eligible && ['Pendiente', 'Cotizado'].includes(r.status) && r.final_cents === null
        });
      if (busy) fail('Hay otro comando en curso.', 409);
      const pickup = str(b.messages?.pickup, 700, true),
        delivery = str(b.messages?.delivery, 700, true);
      const save = () =>
        db
          .prepare(
            'INSERT INTO detail_drafts_v24 VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET pickup=excluded.pickup,delivery=excluded.delivery'
          )
          .run(id, pickup, delivery);
      if (p === '/api/details/save') {
        // Las plantillas deben incluir {cliente} y, la de entrega, {telefono}.
        if (b.templates !== undefined) {
          const a = str(b.templates?.pickup, 700, true),
            d = str(b.templates?.delivery, 700, true);
          if (!a.includes('{cliente}') || !d.includes('{cliente}') || !d.includes('{telefono}'))
            fail('Recogida requiere {cliente}; entrega requiere {cliente} y {telefono}.');
          db.prepare(
            'INSERT INTO branch_templates_v24 VALUES(?,?,?) ON CONFLICT(branch_key) DO UPDATE SET pickup=excluded.pickup,delivery=excluded.delivery'
          ).run(key, a, d);
        }
        save();
        return send(200, { ok: true });
      }
      // details/prepare: solo pedidos elegibles, pendientes y sin costo final.
      if (!r.eligible || !['Pendiente', 'Cotizado'].includes(r.status) || r.final_cents !== null)
        fail('Pedido histórico, asignado o con costo final: solo consulta.', 409);
      save();
      busy = true;
      try {
        let result;
        try {
          // Reutiliza la pantalla si Yango sigue mostrando la ruta recién cotizada.
          result = await prepareDetails(
            guardedRun(),
            yango.routeUrl(m.url),
            { pickup, delivery },
            quoteShell,
            {
              open: async () => {
                const opened = await yangoOpen(id, m.url, { reuse: true });
                logYangoQuote(id, opened);
                return opened;
              }
            }
          );
        } catch (e) {
          logError('preparar ' + id, e);
          orderLog.logEvent(db, id, 'error', 'Preparación en Yango incompleta: ' + e.message);
          fail(e.message, 422);
        }
        // Guardar la cotización y el precio leído en el botón Pedir.
        const q = result.quote;
        db.exec('BEGIN IMMEDIATE');
        try {
          db.prepare(
            'INSERT INTO live_quotes VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET route_url=excluded.route_url,data=excluded.data'
          ).run(
            id,
            m.url,
            JSON.stringify({ ...q, preRequest: result.price, preRequestAt: result.at })
          );
          db.prepare(
            'UPDATE shipments SET quote_cents=?,status=?,updated_at=? WHERE order_id=?'
          ).run(result.price ?? q.moto, 'Cotizado', result.at, id);
          db.exec('COMMIT');
        } catch (e) {
          db.exec('ROLLBACK');
          throw e;
        }
        orderLog.logEvent(
          db,
          id,
          'preparado',
          `Formulario de Yango listo (destinatario Yo, mensajes verificados), Bs ${(result.price / 100).toFixed(2)}. Falta pulsar Pedir.`
        );
        return send(200, {
          ok: true,
          price: result.price,
          typed: result.typed,
          recipient: result.recipient,
          timings: result.timings,
          reads: result.reads
        });
      } finally {
        busy = false;
      }
    }
    // --- Consultar / preparar un pedido importado ---------------------------
    //   preview: abre la ruta en Yango y guarda la tarifa. Si autoDetails es
    //            true (al importar un solo pedido) también prepara el formulario.
    //   prepare: abre, cotiza y prepara el formulario (solo pedidos elegibles).
    // Aquí nunca se pulsa "Pedir": eso lo hace /api/orders/request.
    if (p === '/api/orders/prepare' || p === '/api/orders/preview') {
      const id = str(b.order_id, 80, true),
        r = db
          .prepare(
            'SELECT s.status,s.final_cents,i.eligible,i.metadata FROM imported_orders i JOIN shipments s ON s.order_id=i.order_id WHERE s.order_id=?'
          )
          .get(id);
      if (!r) fail('Orden importada no encontrada.', 404);
      const force = p === '/api/orders/prepare' && b.force === true;
      if (
        p === '/api/orders/prepare' &&
        !canSend({ ...r, final_cents: r.final_cents ?? null }, force)
      )
        fail('Orden no elegible para preparar otro envio.', 409);
      const { url } = JSON.parse(r.metadata);
      if (busy) fail('Hay otra ruta o comando en curso.', 409);
      busy = true;
      try {
        // Paso 1: abrir la ruta y leer la tarifa. Al PREPARAR (fase 2) se
        // reutiliza la pantalla si sigue mostrando la ruta recién cotizada.
        const result = await yangoOpen(id, url, { reuse: p === '/api/orders/prepare' });
        logYangoQuote(id, result);
        // Releer el pedido: si se reimportó con otra ruta mientras tanto, abortar.
        const current = db
          .prepare(
            'SELECT i.metadata,i.eligible,s.status,s.final_cents FROM imported_orders i JOIN shipments s ON s.order_id=i.order_id WHERE i.order_id=?'
          )
          .get(id);
        if (!current || JSON.parse(current.metadata).url !== url)
          fail('La ruta cambio durante la consulta. Vuelve a importar o consultar.', 409);
        // Paso 2: guardar la tarifa. El estado pasa a "Cotizado" solo si el
        // pedido era elegible y aún no tenía costo final.
        if (result.quote) storeYangoQuote(id, url, result.quote, current);
        // Paso 3 (opcional): preparar el formulario sobre la MISMA ruta ya abierta,
        // sin volver a abrirla (por eso se pasa open: async () => result).
        // Continue on the very same verified route; no second am start / quote cycle.
        let prepared = null,
          detailsWarning = null;
        const wantsDetails = p === '/api/orders/prepare' || b.autoDetails === true;
        if (wantsDetails && result.quote && canSend(current, force)) {
          const row = db.prepare('SELECT * FROM shipments WHERE order_id=?').get(id),
            meta = JSON.parse(current.metadata);
          const templates =
            db
              .prepare('SELECT pickup,delivery FROM branch_templates_v24 WHERE branch_key=?')
              .get(branchKey(meta)) || defaultTemplates;
          const values = {
            sucursal: row.branch || row.order_name,
            cliente: row.customer,
            telefono: row.phone,
            orden: row.order_id
          };
          const messages = db
            .prepare('SELECT pickup,delivery FROM detail_drafts_v24 WHERE order_id=?')
            .get(id) || {
            pickup: render(templates.pickup, values),
            delivery: render(templates.delivery, values)
          };
          try {
            const details = await prepareDetails(guardedRun(), url, messages, quoteShell, {
              open: async () => result
            });
            db.exec('BEGIN IMMEDIATE');
            try {
              db.prepare(
                'INSERT INTO live_quotes VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET route_url=excluded.route_url,data=excluded.data'
              ).run(
                id,
                url,
                JSON.stringify({
                  ...result.quote,
                  preRequest: details.price,
                  preRequestAt: details.at
                })
              );
              db.prepare(
                'UPDATE shipments SET quote_cents=?,status=?,updated_at=? WHERE order_id=?'
              ).run(details.price ?? result.quote.moto, 'Cotizado', details.at, id);
              db.prepare(
                'INSERT INTO detail_drafts_v24 VALUES(?,?,?) ON CONFLICT(order_id) DO UPDATE SET pickup=excluded.pickup,delivery=excluded.delivery'
              ).run(id, messages.pickup, messages.delivery);
              db.exec('COMMIT');
            } catch (e) {
              db.exec('ROLLBACK');
              throw e;
            }
            orderLog.logEvent(
              db,
              id,
              'preparado',
              `Formulario de Yango listo (destinatario Yo, mensajes verificados), Bs ${(details.price / 100).toFixed(2)}. Falta pulsar Pedir.`
            );
            operations.record(db, {
              order_id: id,
              stage: 'preparacion',
              result: 'preparado',
              provider: 'yango',
              meta,
              quote_cents: details.price,
              status: 'Cotizado',
              device: await deviceLabel(),
              duration_ms: details.timings?.total
            });
            prepared = {
              price: details.price,
              recipient: details.recipient,
              typed: details.typed,
              timings: details.timings, // ms por etapa del formulario
              reads: details.reads
            };
          } catch (e) {
            // Si falla el formulario, la cotización ya quedó guardada; solo se avisa.
            logError('preparar ' + id, e);
            orderLog.logEvent(db, id, 'error', 'Preparación en Yango incompleta: ' + e.message);
            operations.record(db, {
              order_id: id,
              stage: 'preparacion',
              result: 'error',
              provider: 'yango',
              meta,
              quote_cents: result.quote?.moto,
              status: current.status,
              device: await deviceLabel(),
              error: e.message
            });
            detailsWarning = 'Cotización guardada, pero preparación incompleta: ' + e.message;
          }
        } else if (wantsDetails && !canSend(current, force))
          detailsWarning =
            'Solo consulta; no se prepararon detalles. ' +
            (JSON.parse(current.metadata).reasons || []).join('; ') +
            (current.final_cents !== null ? ' · Costo final ya registrado.' : '');
        return send(200, {
          ok: true,
          url,
          preview: p === '/api/orders/preview',
          ...result,
          prepared,
          detailsWarning
        });
      } finally {
        busy = false;
      }
    }
    // --- Enviar de verdad (solo con confirmación explícita del operador) ----
    //   indrive-fill: en "Detalles" de inDrive escribe el teléfono del
    //                 destinatario y el comentario; devuelve el precio actual.
    //   uber-fill:    en Uber elige Moto, pulsa "Siguiente" y escribe nombre,
    //                 teléfono e instrucciones; devuelve el precio de "Confirmar entrega".
    //   request:      pulsa UNA vez "Pedir" (Yango), "Ofrece tu precio" (inDrive)
    //                 o "Confirmar entrega" (Uber) con el precio exacto confirmado.
    // Exige: pedido enviable (canSend, también forzado), elección guardada de
    // ese proveedor y el celular libre. Tras pulsar, el estado cambia para que
    // el mismo pedido no se pueda volver a solicitar por error.
    if (
      p === '/api/orders/indrive-fill' ||
      p === '/api/orders/uber-fill' ||
      p === '/api/orders/request'
    ) {
      const id = str(b.order_id, 80, true),
        force = b.force === true,
        providerId =
          p === '/api/orders/indrive-fill'
            ? 'indrive'
            : p === '/api/orders/uber-fill'
              ? 'uber'
              : str(b.provider, 20, true);
      if (!['yango', 'indrive', 'uber'].includes(providerId)) fail('Proveedor sin envío automático.');
      const r = db
        .prepare(
          'SELECT s.*,i.eligible,i.metadata FROM shipments s JOIN imported_orders i ON i.order_id=s.order_id WHERE s.order_id=?'
        )
        .get(id);
      if (!r) fail('Orden importada no encontrada.', 404);
      if (!canSend(r, force)) fail('Pedido no enviable (estado, costo final o no elegible).', 409);
      const choice = quotes.latestChoice(db, id, 'moto');
      if (choice?.provider !== providerId)
        fail('Primero elige ' + providerId + ' con el botón Enviar.', 409);
      const expected = p === '/api/orders/request' ? Number(b.expected_cents) : null;
      if (p === '/api/orders/request' && !(Number.isSafeInteger(expected) && expected > 0))
        fail('Falta el precio confirmado.');
      const messages = orderMessages(r);
      const indriveRoute = () => {
        const q = quotes
          .latestQuotes(db, id, 30, 'moto')
          .history.find(
            h => h.provider === 'indrive' && h.status === 'ok' && h.details?.extra?.route
          );
        if (!q) fail('No hay cotización inDrive con ruta. Cotiza inDrive primero.', 409);
        return q.details.extra.route;
      };
      // Ruta de la última cotización Uber (direcciones que Uber eligió).
      const uberRoute = () => {
        const q = quotes
          .latestQuotes(db, id, 30, 'moto')
          .history.find(h => h.provider === 'uber' && h.status === 'ok' && h.details?.extra?.route);
        if (!q) fail('No hay cotización Uber con ruta. Cotiza Uber primero.', 409);
        return q.details.extra.route;
      };
      const uberOrder = () => ({
        route: uberRoute(),
        service: 'moto',
        name: r.customer || 'Cliente',
        phone: r.phone,
        pickupMsg: messages.pickup,
        deliveryMsg: messages.delivery
      });
      if (busy) fail('Hay otro comando en curso.', 409);
      busy = true;
      try {
        // Yango: lectura directa por ADB (la misma que preparó el formulario).
        // inDrive y Uber: por el agente, igual que al cotizar (lecturas de ~0,3 s).
        const fast = AGENT_ON && providerId !== 'yango';
        let run;
        if (fast) {
          await agent.start();
          if (touchGuard.recentlyUsed(8000)) fail(BUSY_PHONE, 409);
          run = touchGuard.wrap(agentRun, Date.now());
        } else run = guardedRun();
        const tag = force ? ' [FORZADO]' : '';
        if (p === '/api/orders/indrive-fill') {
          const route = indriveRoute();
          let filled;
          try {
            filled = await indrive.fillDetails(
              { run, quoteShell },
              { route, phone: r.phone, comment: messages.delivery }
            );
          } catch (e) {
            orderLog.logEvent(db, id, 'error', 'inDrive: detalles incompletos: ' + e.message);
            fail(e.message, 422);
          }
          orderLog.logEvent(
            db,
            id,
            'preparado',
            `inDrive listo (teléfono del destinatario y comentario escritos), desde Bs ${(filled.price / 100).toFixed(2)}. Falta confirmar "Ofrece tu precio".` +
              tag
          );
          return send(200, { ok: true, price: filled.price, route: filled.route });
        }
        if (p === '/api/orders/uber-fill') {
          const t0 = Date.now();
          let filled;
          try {
            filled = await uber.prepareSend({ run, quoteShell }, uberOrder());
          } catch (e) {
            orderLog.logEvent(db, id, 'error', 'Uber: envío no preparado: ' + e.message);
            operations.record(db, {
              order_id: id,
              stage: 'preparacion',
              result: 'error',
              provider: 'uber',
              meta: JSON.parse(r.metadata),
              distance_m: r.distance_m,
              status: r.status,
              device: await deviceLabel(),
              duration_ms: Date.now() - t0,
              error: e.message
            });
            fail(e.message, 422);
          }
          operations.record(db, {
            order_id: id,
            stage: 'preparacion',
            result: 'preparado',
            provider: 'uber',
            meta: JSON.parse(r.metadata),
            quote_cents: filled.price,
            distance_m: r.distance_m,
            status: r.status,
            device: await deviceLabel(),
            duration_ms: Date.now() - t0
          });
          orderLog.logEvent(
            db,
            id,
            'preparado',
            `Uber listo (moto, destinatario, teléfono e instrucciones escritos), Bs ${(filled.price / 100).toFixed(2)}. Falta confirmar "Confirmar entrega".` +
              tag
          );
          return send(200, { ok: true, price: filled.price, route: filled.route });
        }
        // --- request ---
        let done;
        const t0 = Date.now(),
          meta = JSON.parse(r.metadata),
          // Intentos anteriores de solicitud de este pedido (para "reintentos").
          tries = db
            .prepare("SELECT COUNT(*) AS n FROM operations WHERE order_id=? AND stage='solicitud'")
            .get(id).n;
        const op = extra =>
          operations.record(db, {
            order_id: id,
            stage: 'solicitud',
            provider: providerId,
            meta,
            final_cents: expected,
            distance_m: r.distance_m,
            duration_ms: Date.now() - t0,
            retries: tries,
            ...extra
          });
        try {
          done =
            providerId === 'yango'
              ? await requestOrder(run, expected, { typed: typedMessages(messages) })
              : providerId === 'uber'
                ? await uber.requestSend({ run }, { ...uberOrder(), expected })
                : await indrive.requestOffer(
                    { run },
                    { route: indriveRoute(), phone: r.phone, comment: messages.delivery, expected }
                  );
        } catch (e) {
          if (e.xml) saveDiagnostic(id, providerId, e.xml);
          orderLog.logEvent(
            db,
            id,
            'error',
            `Solicitud ${providerId}${tag}: ${e.message}` +
              (e.tapped ? ' (el botón SÍ se pulsó)' : '')
          );
          if (e.tapped)
            setSendStatus(id, r.status, 'En revisión', 'botón pulsado sin confirmar el cambio');
          // Resultado DESCONOCIDO si el botón se pulsó: nunca se repite solo.
          op({
            result: e.tapped ? 'enviada_sin_confirmar' : 'error',
            status: e.tapped ? 'En revisión' : r.status,
            device: await deviceLabel(),
            error: e.message
          });
          fail(e.message, 422);
        }
        const file = done.xml ? saveDiagnostic(id, providerId, done.xml) : null;
        // Yango: el formulario desapareció → Solicitado. inDrive y Uber: la
        // pantalla siguiente aún no está validada → En revisión (lo confirma el operador).
        const next = providerId === 'yango' ? 'Solicitado' : 'En revisión';
        const label = {
          yango: 'Pedir',
          indrive: 'Ofrece tu precio',
          uber: 'Confirmar entrega'
        }[providerId];
        setSendStatus(id, r.status, next, `${label} pulsado`);
        // Enlace de seguimiento: solo si la pantalla siguiente muestra uno REAL.
        const trackingUrl = operations.findTrackingUrl(done.after);
        if (trackingUrl) operations.saveTracking(db, id, trackingUrl, 'pantalla');
        // Etapas: preparado → solicitud enviada (botón pulsado) → confirmado
        // (Yango dejó el formulario y pasó a buscar repartidor).
        const stage = providerId === 'yango' ? 'confirmada' : 'enviada_sin_confirmar';
        op({
          result: stage,
          status: next,
          device: await deviceLabel(),
          tracking_url: trackingUrl
        });
        orderLog.logEvent(
          db,
          id,
          'solicitud',
          `${label} pulsado en ${providerId} por Bs ${(expected / 100).toFixed(2)} (confirmado por el operador)${tag}. ` +
            (done.left === false ? 'La pantalla NO cambió; revisa el celular. ' : '') +
            'Pantalla siguiente: ' +
            (done.after || []).slice(0, 8).join(' | ')
        );
        return send(200, {
          ok: true,
          status: next,
          stage,
          tracking_url: trackingUrl,
          after: done.after,
          left: done.left !== false,
          diagnostic: file
        });
      } finally {
        busy = false;
      }
    }
    // --- Enlace de seguimiento (lo pega el operador desde la app) ----------
    // Solo https. Se guarda con el pedido y en el registro de operaciones.
    if (p === '/api/orders/tracking') {
      const id = str(b.order_id, 80, true),
        url = operations.cleanUrl(b.url);
      if (!url) fail('Enlace no válido: debe empezar por https:// y no tener espacios.');
      const r = db
        .prepare(
          'SELECT s.status,s.distance_m,i.metadata FROM shipments s LEFT JOIN imported_orders i ON i.order_id=s.order_id WHERE s.order_id=?'
        )
        .get(id);
      if (!r) fail('Pedido no encontrado.', 404);
      operations.saveTracking(db, id, url, 'operador');
      orderLog.logEvent(db, id, 'seguimiento', 'Enlace de seguimiento guardado: ' + url);
      operations.record(db, {
        order_id: id,
        stage: 'seguimiento',
        result: 'guardado',
        meta: r.metadata ? JSON.parse(r.metadata) : null,
        distance_m: r.distance_m,
        status: r.status,
        tracking_url: url
      });
      return send(200, { ok: true, url });
    }

    // --- Crear o editar un registro desde el formulario manual -------------
    // Con id → editar ese registro; sin id → crear uno nuevo.
    // A un pedido importado no se le puede cambiar el ID de orden.
    if (p === '/api/records') {
      if (busy) fail('Espera a que termine el comando de Android.', 409);
      const v = validate(b),
        now = new Date().toISOString();
      try {
        if (b.id !== undefined && b.id !== null) {
          if (!Number.isSafeInteger(b.id) || b.id < 1) fail('ID invalido.');
          const existing = db
            .prepare(
              'SELECT s.order_id,s.status,i.source_status FROM shipments s LEFT JOIN imported_orders i ON s.order_id=i.order_id WHERE s.id=?'
            )
            .get(b.id);
          if (existing?.source_status && existing.order_id !== v[0])
            fail('No se puede cambiar el ID de una orden importada.');
          const result = db
            .prepare(
              'UPDATE shipments SET order_id=?,order_name=?,customer=?,phone=?,branch=?,distance_m=?,quote_cents=?,final_cents=?,payment=?,status=?,notes=?,updated_at=? WHERE id=?'
            )
            .run(...v, now, b.id);
          if (!result.changes) fail('Registro no encontrado.', 404);
          // v[9] = estado (ver validate()).
          if (existing && existing.status !== v[9])
            orderLog.logEvent(db, v[0], 'estado', `${existing.status} → ${v[9]} (operador)`, now);
        } else
          db.prepare(
            'INSERT INTO shipments(order_id,order_name,customer,phone,branch,distance_m,quote_cents,final_cents,payment,status,notes,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)'
          ).run(...v, now, now);
      } catch (e) {
        if (String(e.message).includes('UNIQUE constraint'))
          fail('Ya existe esa orden. Edita el registro existente.', 409);
        throw e;
      }
      return send(200, { ok: true });
    }
    // --- Abrir un enlace de ruta (solo https://yango.go.link/route) y cotizar,
    //     o, sin enlace, simplemente abrir la app de Yango.
    if (p === '/api/open') {
      if (b.url) {
        let link;
        try {
          link = new URL(b.url);
        } catch {
          fail('Enlace invalido.');
        }
        if (
          link.protocol !== 'https:' ||
          link.hostname !== 'yango.go.link' ||
          link.port ||
          link.username ||
          link.password ||
          link.pathname !== '/route' ||
          link.href.length > 3000
        )
          fail('Solo se admite https://yango.go.link/route para esta prueba.');
        if (busy) fail('Hay otra ruta o comando en curso.', 409);
        busy = true;
        try {
          return send(200, {
            ok: true,
            ...(await openAndQuote(
              guardedRun(),
              yango.routeUrl(link.href),
              quoteShell,
              yango.openOptions()
            ))
          });
        } finally {
          busy = false;
        }
      } else {
        await control([
          'shell',
          'monkey',
          '-p',
          'com.yandex.yango',
          '-c',
          'android.intent.category.LAUNCHER',
          '1'
        ]);
      }
      return send(200, { ok: true });
    }
    // --- Control manual desde el visor: toque, deslizamiento y Atrás --------
    // Toque si solo llega (x, y); deslizamiento si llega también (x2, y2).
    if (p === '/api/touch') {
      const a = point(b.x, b.y);
      if (b.x2 !== undefined) {
        const z = point(b.x2, b.y2);
        await control(['shell', 'input', 'swipe', ...a.map(String), ...z.map(String), '350']);
      } else await control(['shell', 'input', 'tap', ...a.map(String)]);
      return send(200, { ok: true });
    }
    if (p === '/api/back') {
      await control(['shell', 'input', 'keyevent', '4']);
      return send(200, { ok: true });
    }
    fail('No encontrado.', 404);
  } catch (e) {
    // Errores controlados (con status) se muestran al usuario; los inesperados
    // se ocultan con un mensaje genérico y se escriben en la consola.
    if (!res.headersSent)
      send(e.status || 500, {
        error: e.status ? e.message : 'Error interno. Revisa la consola del servidor.'
      });
    if (!e.status) {
      console.error(e.message);
      logError('servidor ' + req.method + ' ' + req.url, e);
    }
  }
});

// ---------------------------------------------------------------------------
// 8. ARRANQUE
// ---------------------------------------------------------------------------
server.listen(port, host, () =>
  console.log(
    `Yango Bridge: ${base}\nSQLite: ${dbPath}\nDispositivo: ${device || 'el único conectado'}\n` +
      `Yango: tariffClass=${yango.config.tariffClass}, modo ${yango.config.fast ? 'rapido' : 'seguro'}\n` +
      'Solo acceso local. Ctrl+C para cerrar.'
  )
);
