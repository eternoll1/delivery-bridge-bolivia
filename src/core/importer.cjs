'use strict';
/**
 * ============================================================================
 *  IMPORTADOR DE PEDIDOS (importer.cjs)
 * ============================================================================
 *  Convierte el JSON que se pega en la página (pedidos de Motoclick u otra
 *  plataforma) en objetos "normalizados" que el servidor guarda en SQLite.
 *
 *  Flujo:
 *    texto pegado ──► parseOrders() ──► [objetos crudos] ──► normalize() ──► pedido limpio
 *
 *  - parseOrders(): acepta un objeto, un array, envolturas tipo {orders:[...]}
 *                   o varios objetos pegados uno tras otro (separados por
 *                   espacios o líneas de guiones).
 *  - normalize():   valida un pedido, unifica los nombres de campo (camelCase
 *                   y snake_case), decide si es ELEGIBLE para preparar un envío
 *                   y construye el enlace de ruta de Yango.
 *
 *  Este archivo NO toca la base de datos ni el celular: solo transforma datos.
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// 1. LECTURA DEL TEXTO PEGADO
// ---------------------------------------------------------------------------

/**
 * "Desenvuelve" el JSON hasta llegar a los pedidos.
 * Un objeto se considera pedido si tiene id / order_id / orderId.
 * Si no, se busca UNA sola envoltura conocida: orders, data, results u order.
 * Solo se miran esas claves explícitas (nunca se buscan pedidos dentro de
 * objetos de conductor o de estado, para no confundirlos con pedidos).
 */
// Explicit wrappers only; never search nested driver or status objects for orders.
function unwrap(v, depth = 0) {
  // Protección contra JSON demasiado anidado.
  if (depth > 5) throw Error('Demasiados niveles de envoltura JSON.');
  // Un array: desenvolver cada elemento y aplanar el resultado.
  if (Array.isArray(v)) return v.flatMap(x => unwrap(x, depth + 1));
  if (!v || typeof v !== 'object') throw Error('Se esperaba un objeto de pedido.');
  // Tiene un identificador: es un pedido.
  if (v.id != null || v.order_id != null || v.orderId != null) return [v];
  // Buscar la envoltura; si hay más de una, no adivinamos.
  const keys = ['orders', 'data', 'results', 'order'].filter(
    k => v[k] != null && typeof v[k] === 'object'
  );
  if (keys.length > 1) throw Error('Envoltura ambigua: indica el array de pedidos.');
  // Sin envoltura: se devuelve tal cual y normalize() dará el error si falta el ID.
  return keys.length ? unwrap(v[keys[0]], depth + 1) : [v];
}

/**
 * Convierte el texto pegado en una lista de objetos de pedido (sin validar).
 * 1) Intenta leerlo como un único JSON válido.
 * 2) Si falla, lo recorre carácter por carácter separando objetos {...}
 *    consecutivos (respetando llaves dentro de textos entre comillas).
 */
function parseOrders(text) {
  if (typeof text !== 'string' || !text.trim())
    throw Error('Pega un JSON o selecciona un archivo.');
  text = text.trim();

  // Intento 1: JSON normal (un objeto o un array).
  let parsed,
    valid = false;
  try {
    parsed = JSON.parse(text);
    valid = true;
  } catch {}
  if (valid) return unwrap(parsed);

  // Intento 2: varios objetos seguidos.
  // Accept pasted objects separated by whitespace or horizontal dashed lines.
  const results = [];
  let start = -1, // posición donde empieza el objeto actual (-1 = fuera de un objeto)
    depth = 0, // nivel de llaves { } abiertas
    quoted = false, // ¿estamos dentro de un texto entre comillas?
    escaped = false; // ¿el carácter anterior fue una barra invertida \ ?
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    // Fuera de un objeto: solo se permiten espacios y guiones separadores.
    if (start < 0) {
      if (/[\s-]/.test(c)) continue;
      if (c !== '{') throw Error('Formato de lote invalido. Usa objetos JSON o un array.');
      start = i;
      depth = 1;
      continue;
    }
    // Dentro de comillas: las llaves no cuentan; solo buscamos el cierre.
    if (quoted) {
      if (escaped) escaped = false;
      else if (c === '\\') escaped = true;
      else if (c === '"') quoted = false;
      continue;
    }
    if (c === '"') quoted = true;
    else if (c === '{') depth++;
    else if (c === '}' && --depth === 0) {
      // Se cerró el objeto completo: lo leemos como JSON.
      results.push(JSON.parse(text.slice(start, i + 1)));
      start = -1;
    }
  }
  if (start >= 0 || !results.length) throw Error('JSON incompleto.');
  return results.flatMap(x => unwrap(x));
}

// ---------------------------------------------------------------------------
// 2. NORMALIZACIÓN Y ELEGIBILIDAD DE UN PEDIDO
// ---------------------------------------------------------------------------

/** Devuelve el primer valor que no esté vacío (sirve para aceptar alias de campos). */
const pick = (...v) => v.find(x => x != null && String(x).trim() !== '');

// ---------------------------------------------------------------------------
// UBICACIONES: COORDENADAS O ENLACE DE GOOGLE MAPS (22/12/2026)
// ---------------------------------------------------------------------------

/** ¿Es un enlace corto de Google Maps (hay que abrirlo para ver las coordenadas)? */
const isShortMapsLink = s =>
  /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl\/maps|g\.co\/kgs)\//i.test(String(s || '').trim());

/** [lat, lon] válidos o null. */
function validPair(lat, lon) {
  const a = Number(lat),
    b = Number(lon);
  if (!Number.isFinite(a) || !Number.isFinite(b) || Math.abs(a) > 90 || Math.abs(b) > 180)
    return null;
  if (a === 0 && b === 0) return null; // 0,0 = sin ubicación
  return [a, b];
}

/**
 * Lee una ubicación escrita por el operador:
 *  - coordenadas: "-17.7853, -63.1812" (también con espacio o punto y coma);
 *  - enlace de Google Maps (largo): usa, por orden de precisión, el punto del
 *    lugar (!3d…!4d…), q= / query= / ll= / destination=, /search/ o /place/
 *    con coordenadas, y por último el centro del mapa (@lat,lon).
 * Devuelve [lat, lon] o null. Los enlaces CORTOS (maps.app.goo.gl) los
 * expande antes el servidor (resolveShortLinks).
 */
function parseLocation(text) {
  if (Array.isArray(text) && text.length === 2) return validPair(text[0], text[1]);
  if (text && typeof text === 'object')
    return validPair(text.lat ?? text.latitude, text.lon ?? text.lng ?? text.longitude);
  let s = String(text ?? '').trim();
  if (!s) return null;
  const num = '(-?\\d{1,3}(?:\\.\\d+)?)';
  // 1) Coordenadas sueltas.
  let m = s.match(new RegExp('^' + num + '\\s*[,;\\s]\\s*' + num + '$'));
  if (m) return validPair(m[1], m[2]);
  if (!/^https?:\/\//i.test(s)) return null;
  try {
    s = decodeURIComponent(s);
  } catch {}
  // 2) Punto exacto del lugar.
  m = s.match(new RegExp('!3d' + num + '!4d' + num));
  if (m) return validPair(m[1], m[2]);
  // 3) Parámetros con coordenadas.
  m = s.match(
    new RegExp('[?&](?:q|query|ll|destination|daddr|center)=' + num + '\\s*,\\s*\\+?' + num)
  );
  if (m) return validPair(m[1], m[2]);
  // 4) /search/lat,lon  /place/lat,lon  /dir/.../lat,lon (el último par)
  const pairs = [...s.matchAll(new RegExp('/' + num + ',\\s*\\+?' + num + '(?=[/?,&]|$)', 'g'))];
  if (pairs.length) return validPair(pairs.at(-1)[1], pairs.at(-1)[2]);
  // 5) Centro del mapa (menos preciso).
  m = s.match(new RegExp('@' + num + ',' + num));
  if (m) return validPair(m[1], m[2]);
  return null;
}

/**
 * Valida y limpia un pedido crudo. Devuelve un objeto con nombres fijos.
 * Lanza un error (con mensaje en español) si falta algo obligatorio.
 *
 * Campos obligatorios: ID, 4 coordenadas, nombre y teléfono del cliente.
 * "eligible" = true solo si el pedido sigue pendiente y no tiene nada que
 * impida pedir un repartidor (conductor asignado, cancelado, prueba, etc.).
 */
function normalize(o) {
  if (!o || typeof o !== 'object' || Array.isArray(o))
    throw Error('Cada pedido debe ser un objeto.');

  // Lee un campo de texto: acepta número o texto, recorta espacios y limita el largo.
  const text = (v, max) => {
    if (v == null) return '';
    if (!['number', 'string'].includes(typeof v)) throw Error('Campo de texto invalido.');
    const s = String(v).trim();
    if (s.length > max) throw Error('Campo demasiado largo.');
    return s;
  };

  // --- Identificador: solo letras, números, guion, punto, guion bajo y dos puntos.
  const id = text(pick(o.id, o.order_id, o.orderId), 80);
  if (!id || !/^[-\w.:]+$/.test(id)) throw Error('ID de orden invalido.');

  // --- Coordenadas de origen y destino (latitud ±90, longitud ±180).
  const coord = (key, max, alias) => {
    const v = pick(o[key], o[alias]);
    if (
      !['string', 'number'].includes(typeof v) ||
      String(v).trim() === '' ||
      !Number.isFinite(Number(v)) ||
      Math.abs(Number(v)) > max
    )
      throw Error('Coordenada invalida: ' + key);
    return Number(v);
  };
  // Ubicación escrita como coordenadas "lat, lon" o enlace de Google Maps
  // (origen = comercio, destino = cliente). Si viene, tiene prioridad.
  const place = (label, ...values) => {
    const v = pick(...values);
    if (v == null) return null;
    if (isShortMapsLink(v))
      throw Error(`Enlace corto de Google Maps sin expandir (${label}). Vuelve a importar.`);
    const c = parseLocation(v);
    if (!c)
      throw Error(
        `Ubicación de ${label} no reconocida: usa "lat, lon" o un enlace de Google Maps.`
      );
    return c;
  };
  const fromPlace = place(
    'origen',
    o.from_location,
    o.fromLocation,
    o.origen,
    o.merchant_location,
    o.from_maps
  );
  const toPlace = place('destino', o.to_location, o.toLocation, o.destino, o.to_maps);
  // Orden fijo: [lat origen, lon origen, lat destino, lon destino]
  const coords = [
    ...(fromPlace || [
      coord('from_latitude', 90, 'fromLatitude'),
      coord('from_longitude', 180, 'fromLongitude')
    ]),
    ...(toPlace || [
      coord('to_latitude', 90, 'toLatitude'),
      coord('to_longitude', 180, 'toLongitude')
    ])
  ];
  // 0,0 significa "sin ubicación" (es un punto en el océano).
  if ((coords[0] === 0 && coords[1] === 0) || (coords[2] === 0 && coords[3] === 0))
    throw Error('Coordenadas sin ubicacion.');

  // --- Comercio y cliente.
  const store =
    text(pick(o.storeName, o.store_name, o.orderProvider, o.order_provider), 120) || 'Sin comercio';
  const customer = text(pick(o.customerName, o.name_user), 160),
    // Al teléfono se le quitan espacios, paréntesis y guiones.
    phone = text(pick(o.customerPhone, o.phone_user), 40).replace(/[\s()-]/g, '');
  if (!customer) throw Error('Falta nombre del cliente: customerName o name_user.');
  if (!phone) throw Error('Falta telefono del cliente: customerPhone o phone_user.');

  // --- Elegibilidad: se junta cada motivo por el que NO se debe preparar un envío.
  const status = text(o.status, 60).toLowerCase() || 'desconocido';
  // ¿Ya tiene un conductor (repartidor) asignado en el sistema de origen?
  const driver = Boolean(
    o.driverId ||
    o.driver_id ||
    o.driverOrderStatus ||
    o.driver_order_id ||
    (Array.isArray(o.assignedDrivers) && o.assignedDrivers.length)
  );
  // Interpreta banderas que pueden venir como true, 1, "1" o "true".
  const flag = v => v === true || v === 1 || v === '1' || v === 'true';
  // ¿El historial de estados ya incluye despacho, entrega o cancelación?
  const history = Array.isArray(o.orderStatus) ? o.orderStatus : [];
  const terminal = history.some(x =>
    ['complete', 'completed', 'delivered', 'canceled', 'cancelled', 'dispatched'].includes(
      String(x?.status).toLowerCase()
    )
  );
  const reasons = [];
  if (!['pending', 'accepted', 'ready'].includes(status))
    reasons.push('Estado original: ' + status);
  if (driver) reasons.push('Tiene conductor o estado de conductor registrado');
  if (terminal) reasons.push('Historial con despacho, entrega o cancelacion');
  if (flag(o.isPickup) || flag(o.is_pickup)) reasons.push('Retiro por cliente');
  if (flag(o.is_canceled) || flag(o.isCanceled)) reasons.push('Cancelado');
  if (flag(o.isRefund) || flag(o.is_refund)) reasons.push('Reembolso');
  if (flag(o.isTest) || flag(o.is_test)) reasons.push('Pedido marcado como prueba');
  if (flag(o.is_external_delivery) || flag(o.isExternalDelivery)) reasons.push('Entrega externa');
  if (flag(o.is_assigning) || flag(o.isAssigning)) reasons.push('Asignacion en curso');
  // Elegible = ningún motivo en contra. Si no es elegible, el pedido es "solo consulta".
  const eligible = reasons.length === 0;

  // --- Distancia estimada en metros (opcional, máximo 10.000 km).
  const rawDist = pick(o.meters_estimated_distance, o.metersEstimatedDistance);
  const dist = rawDist == null ? null : Number(rawDist);
  if (dist !== null && (!Number.isFinite(dist) || dist < 0 || dist > 1e7))
    throw Error('Distancia invalida.');

  // --- Enlace profundo (deeplink) que abre la ruta directamente en la app de Yango.
  const u = new URL('https://yango.go.link/route');
  u.search = new URLSearchParams({
    'start-lat': coords[0],
    'start-lon': coords[1],
    'end-lat': coords[2],
    'end-lon': coords[3],
    ref: 'yangobridge',
    adj_t: 'vokme8e_nd9s9z9',
    lang: 'es',
    adj_deeplink_js: '1',
    adj_fallback: 'https://yango.com/'
  }).toString();

  // --- Resultado normalizado. customer y phone van a la tabla shipments;
  //     el resto se guarda como "metadata" (JSON) en imported_orders.
  return {
    id,
    store,
    customer,
    phone,
    status,
    eligible,
    reasons,
    dist: dist === null ? null : Math.round(dist),
    coords,
    url: u.href,
    from: text(pick(o.from_address, o.from_address_geocoder, o.fromAddress), 500),
    to: text(pick(o.to_address, o.to_address_geocoder, o.toAddress), 500),
    provider: text(pick(o.orderProvider, o.order_provider), 120),
    providerId: text(o.provider_id, 160),
    city: text(o.cityName, 100),
    merchant: text(o.merchant_id, 80),
    instructions: text(o.instructions, 1000),
    originalPayment: text(pick(o.paymentMode, o.payment_mode), 80),
    currency: text(o.currency, 10),
    // Costo original del pedido (solo referencia, en su moneda original).
    base:
      o.base_cost == null
        ? null
        : typeof o.base_cost === 'number' && Number.isFinite(o.base_cost)
          ? o.base_cost
          : null,
    created: text(pick(o.createdAt, o.creation_date), 80),
    // Fecha de última actualización en el origen: sirve para ignorar versiones viejas.
    sourceUpdated: text(pick(o.updatedAt, o.updated_at), 80)
  };
}

module.exports = { parseOrders, normalize, parseLocation, isShortMapsLink };
