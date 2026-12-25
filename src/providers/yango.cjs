'use strict';
/**
 * ============================================================================
 *  ADAPTADOR YANGO (providers/yango.cjs)
 * ============================================================================
 *  Cotiza "Envíos en moto" abriendo la ruta en la app de Yango del celular.
 *
 *  Validado en Samsung A72 / Android 14 / Yango 5.107.1 (2026-12-16):
 *   - tariffClass=courier abre directamente la categoría Envíos (no hace
 *     falta tocar la pestaña) y da el mismo precio que el enlace sin él.
 *   - Modo rápido: mismos precios y destinos que el modo seguro en 3 rutas
 *     de una misma sucursal; ~12-14 s por ruta frente a 21-31 s de antes.
 *
 *  Configuración (variables de entorno, opcionales):
 *   YANGO_TARIFF_CLASS=off   → no añadir tariffClass=courier al enlace
 *   YANGO_MODO=seguro        → usar siempre el método original (más lento)
 * ============================================================================
 */
const { openAndQuote, dumpXml, inspect } = require('../yango/yango-ui.cjs');

const config = {
  tariffClass: (process.env.YANGO_TARIFF_CLASS || 'courier').toLowerCase(),
  fast: (process.env.YANGO_MODO || 'rapido').toLowerCase() !== 'seguro'
};

/** Añade tariffClass=courier al enlace de ruta (si está activado y no lo trae ya). */
function routeUrl(url) {
  if (!config.tariffClass || config.tariffClass === 'off') return url;
  const u = new URL(url);
  if (!u.searchParams.has('tariffClass')) u.searchParams.set('tariffClass', config.tariffClass);
  return u.href;
}

/** Opciones para openAndQuote según la configuración (modo rápido o seguro). */
function openOptions(extra = {}) {
  return { fast: config.fast, ...extra };
}

/**
 * Lee la pantalla actual de Yango y devuelve el resultado de inspect()
 * (ready, moto, from, to…). Sirve para comprobar si la ruta cotizada sigue
 * a la vista antes de preparar el envío, sin volver a abrirla.
 */
async function currentScreen(run) {
  return inspect(await dumpXml(run));
}

const provider = {
  id: 'yango',
  name: 'Yango',
  service: 'Envíos (moto y auto)',
  services: ['moto', 'auto'],
  channel: 'android', // usa el celular: se ejecuta en fila, nunca en paralelo con otra app
  priceType: 'real',
  enabled: true,
  canPrepare: true,
  validation:
    'Validado en Samsung A72 (2026-12-16): tariffClass=courier abre Envíos directamente; modo rápido con mismos precios y destinos que el modo seguro.',

  /** Cotiza la ruta del pedido. order.url = enlace guardado al importar. */
  async quote({ run, quoteShell }, order) {
    return toResult(await openAndQuote(run, routeUrl(order.url), quoteShell, openOptions()), order.service);
  }
};

/**
 * Convierte el resultado de openAndQuote al formato de los adaptadores
 * ({ status, price_cents, message, extra, timings, mode, raw }).
 * service = 'moto' (Envíos en moto) o 'auto' (Envíos en auto): la pantalla de
 * Envíos muestra ambos, así que una sola lectura sirve para los dos.
 */
function toResult(r, service = 'moto') {
  const base = { timings: r.timings, mode: r.mode, raw: r };
  if (!r.quote) return { ...base, status: 'sin_tarifa', message: r.warning };
  const cents = service === 'auto' ? r.quote.auto : r.quote.moto;
  if (cents == null)
    return { ...base, status: 'sin_tarifa', message: `Yango no mostró un precio único de envío en ${service}.` };
  return {
    ...base,
    status: 'ok',
    price_cents: cents,
    message: r.quote.route?.to ? `Destino según Yango: ${r.quote.route.to}` : null,
    auto_cents: r.quote.auto ?? null, // envío en auto (opcional, paquetes grandes)
    extra: { auto: r.quote.auto, cargo: r.quote.cargo, route: r.quote.route }
  };
}

module.exports = { provider, routeUrl, openOptions, currentScreen, toResult, config };
