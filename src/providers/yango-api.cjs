'use strict';
/**
 * ============================================================================
 *  YANGO DELIVERY — API OFICIAL (providers/yango-api.cjs)
 * ============================================================================
 *  API "Express" de Yango Delivery para cuentas de empresa. Documentación
 *  oficial (leída el 16/12/2026):
 *   - Inicio y acceso: todas las peticiones van a https://b2b.delivery.yango.tech
 *     con el token OAuth en el encabezado Authorization. El token se obtiene
 *     en la cuenta de empresa (pestaña Integración → "Obtener token"), a
 *     través del manager de Yango Delivery. No caduca, salvo que se cambie la
 *     contraseña de la cuenta.
 *   - POST /b2b/cargo/integration/v2/check-price  → precio SIN crear pedido
 *     (price, currency_rules.code, eta en minutos, distance_meters).
 *     Coordenadas en orden [longitud, latitud]. taxi_class: courier / express / cargo.
 *   - POST /b2b/cargo/integration/v2/claims/create?request_id=…  → crea el pedido
 *   - POST /b2b/cargo/integration/v2/claims/info?claim_id=…      → estado
 *   - POST /b2b/cargo/integration/v2/claims/accept?claim_id=…    → confirmar
 *     (body { version }); la oferta de precio vale ~10 minutos.
 *   (Ver yango-envios.cjs para crear, confirmar y seguir pedidos.)
 *
 *  Configuración (NUNCA en el código ni en la base):
 *   - Archivo D:\YangoBridge\config\yango-api.json (fuera de web/):
 *       { "token": "…", "host": "https://b2b.delivery.yango.tech",
 *         "remitente": { "nombre": "…", "telefono": "+591…", "email": "…" },
 *         "envios": false }
 *   - o variables YANGO_API_TOKEN / YANGO_API_HOST / YANGO_API_ENVIOS=si
 *   Sin token, este proveedor aparece como "Sin configurar" y no hace nada.
 *   "envios": true habilita CREAR pedidos reales (con confirmación del operador).
 *
 *  Servicio → taxi_class: moto = "courier", auto = "express".
 *  ⚠ Pendiente de validar con una cuenta real (no hay token todavía): que en
 *    Bolivia "courier" corresponda a moto y "express" a auto, y la moneda BOB.
 * ============================================================================
 */

const fs = require('fs');
const path = require('path');

const CONFIG_FILE = path.join(__dirname, '..', '..', '..', 'config', 'yango-api.json');
const DEFAULT_HOST = 'https://b2b.delivery.yango.tech';
const TAXI_CLASS = { moto: 'courier', auto: 'express' };

// ---------------------------------------------------------------------------
// 1. CONFIGURACIÓN
// ---------------------------------------------------------------------------

/**
 * Lee la configuración (archivo o variables de entorno). Devuelve
 * { token, host, sender, sending } o { token: null } si no hay token.
 * El token nunca se devuelve al navegador ni se escribe en logs.
 */
function loadConfig(file = CONFIG_FILE) {
  let c = {};
  try {
    c = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {}
  const token = process.env.YANGO_API_TOKEN || c.token || null;
  return {
    token: token && String(token).trim() ? String(token).trim() : null,
    host: (process.env.YANGO_API_HOST || c.host || DEFAULT_HOST).replace(/\/+$/, ''),
    sender: c.remitente || null,
    sending: process.env.YANGO_API_ENVIOS === 'si' || c.envios === true
  };
}

/** Estado público (sin token) para el panel. */
function publicStatus(cfg = loadConfig()) {
  return {
    configured: !!cfg.token,
    host: cfg.host,
    sending: !!(cfg.token && cfg.sending),
    sender: !!(cfg.sender?.nombre && cfg.sender?.telefono && cfg.sender?.email)
  };
}

// ---------------------------------------------------------------------------
// 2. CLIENTE HTTP
// ---------------------------------------------------------------------------

/**
 * Llama a la API. path = "/b2b/cargo/integration/v2/…", query = { claim_id… }.
 * Devuelve el JSON. Lanza Error con .status y .code (de la API) si falla.
 * Tiempo límite: 10 s.
 */
async function call(cfg, apiPath, { query = null, body = {}, fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  if (!cfg.token) throw Object.assign(Error('API de Yango sin configurar (falta el token).'), { status: 503 });
  const url = new URL(cfg.host + apiPath);
  for (const [k, v] of Object.entries(query || {})) url.searchParams.set(k, String(v));
  let res;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer ' + cfg.token,
        'Accept-Language': 'es',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs)
    });
  } catch (e) {
    throw Object.assign(Error('API de Yango sin respuesta: ' + e.message), { status: 504 });
  }
  let data = null;
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    const code = data?.code || 'http_' + res.status;
    const human =
      res.status === 401 || res.status === 403
        ? 'Token de Yango inválido o sin permiso.'
        : res.status === 429
          ? 'Yango: demasiadas solicitudes, espera unos segundos.'
          : `Yango respondió ${res.status} (${code})` + (data?.message ? ': ' + data.message : '');
    throw Object.assign(Error(human), { status: res.status, code });
  }
  return data;
}

/** Punto de ruta para check-price: coordenadas en orden [longitud, latitud]. */
const point = (id, lat, lon, fullname) => ({ id, coordinates: [Number(lon), Number(lat)], fullname });

/**
 * Precio preliminar (no crea pedido).
 *  - coords = [latOrigen, lonOrigen, latDestino, lonDestino]
 *  - service = 'moto' | 'auto'
 * Devuelve { cents, currency, eta_min, distance_m, raw }.
 */
async function checkPrice(cfg, coords, service, { from = 'Origen', to = 'Destino', fetchImpl } = {}) {
  const data = await call(cfg, '/b2b/cargo/integration/v2/check-price', {
    fetchImpl,
    body: {
      items: [{ quantity: 1, pickup_point: 1, dropoff_point: 2 }],
      route_points: [point(1, coords[0], coords[1], from), point(2, coords[2], coords[3], to)],
      requirements: { taxi_class: TAXI_CLASS[service] },
      skip_door_to_door: false
    }
  });
  const price = Number(data?.price);
  if (!Number.isFinite(price)) throw Error('Yango no devolvió un precio.');
  return {
    cents: Math.round(price * 100),
    currency: data.currency_rules?.code || null,
    eta_min: data.eta ?? null,
    distance_m: data.distance_meters ?? null,
    raw: data
  };
}

// ---------------------------------------------------------------------------
// 3. PROVEEDOR PARA EL COMPARADOR
// ---------------------------------------------------------------------------

const provider = {
  id: 'yango_api',
  name: 'Yango (API)',
  service: 'Yango Delivery API (moto y auto)',
  services: ['moto', 'auto'],
  channel: 'api', // no usa el celular: va en paralelo con los demás (~1 s)
  priceType: 'real',
  get enabled() {
    return !!loadConfig().token;
  },
  canPrepare: false,
  validation:
    'Según la documentación oficial (16/12/2026). Pendiente de validar con el token de la cuenta de empresa.',

  async quote(ctx, order) {
    const cfg = (ctx.yangoApiConfig || loadConfig)();
    if (!cfg.token)
      return { status: 'no_configurado', message: 'Falta el token de Yango Delivery (ver config\\yango-api.json).' };
    const c = order.coords;
    if (!Array.isArray(c) || c.length !== 4 || !c.every(Number.isFinite))
      return { status: 'sin_datos', message: 'El pedido no tiene coordenadas.' };
    const t0 = Date.now();
    try {
      const r = await checkPrice(cfg, c, order.service === 'auto' ? 'auto' : 'moto', {
        from: order.route?.from || 'Origen',
        to: order.route?.to || 'Destino',
        fetchImpl: ctx.fetchImpl
      });
      if (r.currency && r.currency !== 'BOB')
        return { status: 'sin_tarifa', message: `Yango devolvió el precio en ${r.currency}, no en bolivianos.` };
      return {
        status: 'ok',
        price_cents: r.cents,
        message:
          (r.eta_min != null ? `Llega en ~${r.eta_min} min` : 'Precio de la API') +
          (r.distance_m != null ? ` · ${(r.distance_m / 1000).toFixed(1)} km` : ''),
        extra: { eta_min: r.eta_min, distance_m: r.distance_m },
        timings: { api: Date.now() - t0, total: Date.now() - t0 }
      };
    } catch (e) {
      // Sin vehículos o ruta imposible: no es un error del bridge.
      if (e.status === 409) return { status: 'sin_tarifa', message: e.message };
      return { status: 'error', message: e.message };
    }
  }
};

module.exports = { provider, loadConfig, publicStatus, call, checkPrice, TAXI_CLASS, CONFIG_FILE };
