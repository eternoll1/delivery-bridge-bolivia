'use strict';
/**
 * ============================================================================
 *  INTERFAZ WEB DEL PANEL (public/app.js) — se ejecuta en el navegador
 * ============================================================================
 *  Secciones de este archivo:
 *    1. Utilidades: llamadas a la API, mensajes, formato de dinero y distancia
 *    2. Formulario de registro (nuevo / editar) y tabla de registros
 *    3. Abrir una ruta manualmente y estado del USB
 *    4. Visor del celular: capturas periódicas, toques y deslizamientos
 *    5. Pestañas y "Cierres e historial" (reportes, descargas, respaldo)
 *    6. Importar pedidos JSON y consultar / preparar en Yango
 *    7. Panel "Preparar detalles": mensajes y plantillas por sucursal
 *
 *  Toda la lógica importante (base de datos, celular) está en el servidor;
 *  aquí solo se muestran datos y se envían órdenes a /api/....
 *  Los textos se insertan siempre con textContent (nunca HTML), por seguridad.
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// 1. UTILIDADES
// ---------------------------------------------------------------------------

// $('id') = atajo de document.getElementById. El token viene en la página
// (el servidor lo inserta) y se envía en cada llamada a la API.
const $ = id => document.getElementById(id),
  token = document.querySelector('meta[name=bridge-token]').content;

/**
 * Llama a la API del servidor. Sin data → GET; con data → POST con JSON.
 * Si el servidor responde con error, lanza un Error con su mensaje.
 */
async function api(p, data, { timeoutMs = 0 } = {}) {
  // timeoutMs > 0: se corta la petición si el servidor no responde a tiempo.
  const ctl = timeoutMs ? new AbortController() : null;
  const t = ctl && setTimeout(() => ctl.abort(), timeoutMs);
  const r = await fetch('/api/' + p, {
    signal: ctl?.signal,
    headers: {
      'X-Bridge-Token': token,
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    ...(data === undefined ? {} : { method: 'POST', body: JSON.stringify(data) })
  })
    .catch(e => {
      throw e.name === 'AbortError' ? Error('El servidor no respondió a tiempo.') : e;
    })
    .finally(() => clearTimeout(t));
  if (!r.ok) {
    let msg = 'Error ' + r.status;
    try {
      msg = (await r.json()).error || msg;
    } catch {}
    throw Error(msg);
  }
  return r;
}
/** Muestra un mensaje de estado (abajo de la página y bajo el visor del celular). */
function msg(t) {
  $('message').textContent = t;
  $('viewerResult').textContent = t;
}
const form = $('record'); // formulario de registro
let editId = null, // id del registro que se está editando (null = registro nuevo)
  rows = []; // todos los registros, tal como los devuelve /api/records
/** Centavos → "Bs 12,50" (formato boliviano). */
const money = n =>
  n == null
    ? '—'
    : 'Bs ' +
      (n / 100).toLocaleString('es-BO', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** Metros → "2,08 km". */
const km = n =>
  n == null ? '—' : (n / 1000).toLocaleString('es-BO', { maximumFractionDigits: 3 }) + ' km';

// ---------------------------------------------------------------------------
// 2. FORMULARIO DE REGISTRO Y TABLA
// ---------------------------------------------------------------------------

/** Limpia el formulario para crear un registro nuevo. */
function reset() {
  clearDetails();
  $('routeDetail').textContent = '';
  $('liveQuote').textContent = '';
  form.reset();
  editId = null;
  $('form-title').textContent = 'Nuevo registro';
}
$('reset').onclick = reset;
/**
 * Carga un registro en el formulario para editarlo y abre su panel de
 * detalles. Los importes se pasan de centavos/metros a Bs/km para mostrarlos.
 * Devuelve la promesa de carga de detalles (por si alguien quiere esperarla).
 */
function edit(r) {
  showWork();
  const pendingDetails = loadDetails(r);
  showSavedQuotes(r);
  $('routeDetail').textContent = '';
  showQuote(r);
  editId = r.id;
  for (const k of [
    'order_id',
    'order_name',
    'customer',
    'phone',
    'branch',
    'payment',
    'status',
    'notes'
  ])
    form.elements[k].value = r[k];
  for (const [k, v, f] of [
    ['distance', r.distance_m, 1000],
    ['quote', r.quote_cents, 100],
    ['final', r.final_cents, 100]
  ])
    form.elements[k].value = v == null ? '' : v / f;
  $('form-title').textContent = 'Editar orden ' + r.order_id;
  form.scrollIntoView({ behavior: 'smooth', block: 'center' });
  return pendingDetails;
}
/** Vuelve a pedir todos los registros al servidor (y refresca el reporte si está visible). */
async function load() {
  rows = await (await api('records')).json();
  if (!$('reportView').hidden) await refreshReport();
}
/**
 * Dibuja la tabla de registros (pestaña Cierres). Por cada fila, botones:
 *  - Editar            → carga el registro en el formulario
 *  - Ruta              → muestra origen, destino y datos del proveedor
 *  - Consultar ruta    → abre la ruta en Yango y guarda la tarifa
 *  - Preparar en Yango → (solo elegibles) cotiza y rellena el formulario
 */
function renderRows(filtered) {
  const tbody = $('rows');
  tbody.replaceChildren();
  if (!filtered.length) {
    const tr = tbody.insertRow(),
      td = tr.insertCell();
    td.colSpan = 7;
    td.textContent = 'Todavía no hay registros.';
    return;
  }
  for (const r of filtered) {
    const tr = tbody.insertRow();
    // Columnas: orden, cliente, distancia, cotización, costo final, estado.
    for (const text of [
      r.order_id + ' / ' + r.order_name,
      r.customer + ' · ' + r.phone,
      km(r.distance_m),
      r.live_quote
        ? money(JSON.parse(r.live_quote).preRequest ?? JSON.parse(r.live_quote).moto) + ' (moto)'
        : money(r.quote_cents),
      money(r.final_cents),
      (r.source_status ? 'Origen: ' + r.source_status + ' · ' : '') +
        (r.eligible === 0 ? 'Solo consulta' : r.status + ' / ' + r.payment)
    ])
      tr.insertCell().textContent = text;
    const btn = document.createElement('button');
    btn.className = 'secondary';
    btn.textContent = 'Editar';
    btn.onclick = () => edit(r);
    const cell = tr.insertCell();
    cell.append(btn);
    // Botones extra solo para pedidos importados (los que tienen metadata).
    if (r.metadata) {
      const meta = JSON.parse(r.metadata);
      const detail = document.createElement('button');
      detail.className = 'secondary';
      detail.textContent = 'Ruta';
      detail.onclick = () => {
        edit(r);
        $('routeDetail').textContent =
          'Recogida: ' +
          meta.from +
          '\nEntrega: ' +
          meta.to +
          '\nProveedor: ' +
          meta.provider +
          ' · ' +
          (meta.providerId || 'Sin referencia') +
          '\nCosto original: ' +
          (meta.base == null ? 'Sin dato' : meta.base + ' ' + meta.currency) +
          '\nEstado original: ' +
          r.source_status;
      };
      cell.append(' ', detail);
      const preview = document.createElement('button');
      preview.className = 'secondary';
      preview.textContent = 'Consultar ruta';
      preview.onclick = async () => {
        preview.disabled = true;
        try {
          await consultOrder(r.order_id);
        } catch (e) {
          msg(e.message);
        } finally {
          preview.disabled = false;
        }
      };
      cell.append(' ', preview);
      const compareBtn = document.createElement('button');
      compareBtn.className = 'secondary';
      compareBtn.textContent = 'Comparar precios';
      compareBtn.onclick = async () => {
        compareBtn.disabled = true;
        try {
          await compareOrder(r.order_id, 'moto');
        } catch (e) {
          msg(e.message);
        } finally {
          compareBtn.disabled = false;
        }
      };
      cell.append(' ', compareBtn, quoteSnapshot(r, meta));
      if (r.eligible === 1 && ['Pendiente', 'Cotizado'].includes(r.status)) {
        const prepare = document.createElement('button');
        prepare.textContent = 'Preparar en Yango';
        prepare.onclick = async () => {
          if (
            !confirm(
              'Verifica que la orden sigue pendiente y sin otro repartidor. ¿Preparar la ruta y los mensajes sin pedir repartidor?'
            )
          )
            return;
          prepare.disabled = true;
          try {
            await consultOrder(r.order_id, 'prepare');
          } catch (e) {
            msg(e.message);
          } finally {
            prepare.disabled = false;
          }
        };
        cell.append(' ', prepare);
      }
    }
  }
}
/**
 * Texto bajo "Comparar precios": hora en que se generó el pedido (según el
 * JSON importado) y los precios de la última comparación, con su hora. Todo
 * sale de la base (provider_quotes): queda guardado aunque se cierre el panel.
 */
function quoteSnapshot(r, meta) {
  const box = document.createElement('small');
  box.className = 'quote-snap';
  const created =
    meta.created && !Number.isNaN(Date.parse(meta.created))
      ? boliviaTime(meta.created)
      : meta.created;
  const lines = ['Pedido generado: ' + (created || 'sin dato')];
  const q = r.quote_snapshot;
  if (q) {
    const others = q.prices
      .filter(p => p.provider !== q.provider)
      .map(p => providerName(p.provider) + ' ' + money(p.price_cents));
    lines.push(
      'Cotizado ' +
        boliviaTime(q.at) +
        ': ' +
        providerName(q.provider) +
        ' ' +
        money(q.price_cents) +
        ' (mejor)' +
        (others.length ? ' · ' + others.join(' · ') : '')
    );
  } else lines.push('Sin cotización guardada');
  box.textContent = lines.join('\n');
  return box;
}

// Guardar el formulario (crea o actualiza según editId).
form.onsubmit = async e => {
  e.preventDefault();
  const btn = form.querySelector('button[type=submit]');
  btn.disabled = true;
  try {
    await api('records', { ...Object.fromEntries(new FormData(form)), id: editId });
    await load();
    reset();
    msg('Registro guardado en SQLite.');
  } catch (e) {
    msg(e.message);
  } finally {
    btn.disabled = false;
  }
};

// ---------------------------------------------------------------------------
// 3. ABRIR UNA RUTA MANUALMENTE Y ESTADO DEL USB
// ---------------------------------------------------------------------------

// Botón "Cargar ruta de ejemplo": rellena un enlace de ejemplo en Santa Cruz.
$('sample').onclick = () => {
  $('url').value =
    'https://yango.go.link/route?start-lat=-17.78329&start-lon=-63.18212&end-lat=-17.7645&end-lon=-63.1950&ref=yangobridge&adj_t=vokme8e_nd9s9z9&lang=es&adj_deeplink_js=1&adj_fallback=https%3A%2F%2Fyango.com%2F';
};
// Botón "Enviar por Yango": abre el enlace escrito (o la app si está vacío) y cotiza.
$('open').onclick = async () => {
  const b = $('open');
  b.disabled = true;
  try {
    if (!active) toggle();
    msg('Abriendo Yango…');
    const r = await (await api('open', { url: $('url').value.trim() })).json();
    msg(
      r.quote
        ? 'Envíos en moto ' + money(r.quote.moto) + ' · Consulta sin pedido vinculado.'
        : r.warning || 'Yango recibió el comando. No se ha confirmado ningún envío.'
    );
    refreshScreen();
  } catch (e) {
    msg(e.message);
  } finally {
    b.disabled = false;
  }
};
/** Consulta si el celular está conectado por USB y lo muestra arriba a la derecha. */
async function status() {
  try {
    const s = await (await api('status')).json();
    $('status').textContent = s.connected ? '● Android conectado' : 'Android no conectado';
  } catch {
    $('status').textContent = 'Android no conectado';
  }
}
$('refresh').onclick = () => {
  status();
  loadDevices();
};

/** Llena "Celular en uso" con los celulares conectados (A72, A26…). */
async function loadDevices() {
  const sel = $('deviceSelect');
  try {
    const d = await (await api('devices')).json();
    sel.replaceChildren();
    if (!d.devices.length) sel.append(new Option('Ningún celular conectado', ''));
    else if (!d.selected && d.devices.length > 1) sel.append(new Option('Elige un celular…', ''));
    for (const x of d.devices) {
      const label =
        (x.model || 'Celular') +
        ' · ' +
        x.serial +
        (x.state === 'device' ? '' : ' (' + x.state + ')');
      sel.append(new Option(label, x.serial, false, x.serial === d.selected));
    }
    if (!d.selected && d.devices.length === 1) sel.value = d.devices[0].serial;
  } catch (e) {
    sel.replaceChildren(new Option(e.message, ''));
  }
}
$('deviceSelect').onchange = async e => {
  const serial = e.target.value;
  if (!serial) return;
  try {
    const d = await (await api('devices/select', { serial })).json();
    msg('Celular en uso: ' + (d.model || serial) + '.');
    status();
    refreshScreen();
  } catch (err) {
    msg(err.message);
    loadDevices();
  }
};
loadDevices();

// ---------------------------------------------------------------------------
// 4. VISOR DEL CELULAR
// ---------------------------------------------------------------------------
// No es video: se pide una captura PNG cada ~0,9 s. "generation" es un número
// que cambia cada vez que se pausa/reanuda, para descartar capturas que
// llegan tarde de un ciclo anterior.
let active = false, // ¿el visor está encendido?
  generation = 0, // ciclo actual del visor
  timer = null, // temporizador de la próxima captura
  objectUrl = null, // URL temporal de la imagen mostrada (se libera al cambiarla)
  touchBusy = false; // ¿hay un toque enviándose?
const img = $('screen');
/** Enciende o pausa el visor. */
function toggle() {
  active = !active;
  generation++;
  clearTimeout(timer);
  $('toggle').textContent = active ? 'Pausar pantalla' : 'Mostrar pantalla';
  $('back').disabled = !active;
  $('placeholder').hidden = false;
  $('placeholder').textContent = active ? 'Cargando pantalla…' : 'Pantalla pausada';
  img.hidden = true;
  if (objectUrl) {
    URL.revokeObjectURL(objectUrl);
    objectUrl = null;
  }
  img.removeAttribute('src');
  if (active) frame(generation);
}
$('toggle').onclick = toggle;
/**
 * Pide una captura nueva de inmediato, SIN ocultar la imagen actual (antes se
 * reiniciaba el visor y, si la captura tardaba, quedaba en "Cargando…").
 */
function refreshScreen() {
  if (!active) return toggle();
  generation++;
  clearTimeout(timer);
  frame(generation);
}
let lastFrameAt = 0, // momento de la última captura recibida
  frameFails = 0; // capturas fallidas seguidas (para espaciar los reintentos)
/** Pide una captura, la muestra y programa la siguiente (solo si sigue en el mismo ciclo g). */
async function frame(g) {
  if (!active || g !== generation) return;
  try {
    // Máx. 10 s por captura: si el celular no responde no se queda colgado.
    const blob = await (await api('screen', undefined, { timeoutMs: 10000 })).blob();
    if (!active || g !== generation) return;
    lastFrameAt = Date.now();
    frameFails = 0;
    const next = URL.createObjectURL(blob);
    const old = objectUrl;
    objectUrl = next;
    img.src = next;
    img.hidden = false;
    $('placeholder').hidden = true;
    if (old) URL.revokeObjectURL(old);
  } catch (e) {
    if (active && g === generation) {
      frameFails++;
      // Se conserva la última imagen (si hay) y se avisa su antigüedad; el
      // visor sigue reintentando solo.
      const age = lastFrameAt ? Math.round((Date.now() - lastFrameAt) / 1000) : null;
      $('placeholder').hidden = false;
      $('placeholder').textContent =
        e.message + (age != null ? ` · Última imagen de hace ${age} s.` : '') + ' Reintentando…';
      if (!lastFrameAt) img.hidden = true;
    }
  } finally {
    // Reintentos espaciados si falla seguido (0,9 s → máx. 5 s).
    if (active && g === generation)
      timer = setTimeout(() => frame(g), Math.min(900 * 2 ** frameFails, 5000));
  }
}
/** Posición del ratón sobre la imagen, en proporción 0-1 (el servidor la pasa a píxeles). */
function pos(e) {
  const r = img.getBoundingClientRect();
  return {
    x: Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)),
    y: Math.max(0, Math.min(1, (e.clientY - r.top) / r.height))
  };
}
// Clic = toque; arrastrar más del 2,5 % de la imagen = deslizamiento.
// No se permite tocar mientras hay una automatización en curso (consulting).
let start = null; // punto donde empezó a presionarse
img.onpointerdown = e => {
  if (!active || consulting || touchBusy || !img.naturalWidth) return;
  e.preventDefault();
  img.setPointerCapture(e.pointerId);
  start = pos(e);
};
img.onpointercancel = () => (start = null);
img.onpointerup = async e => {
  if (!start || !active || touchBusy) {
    start = null;
    return;
  }
  const a = start,
    z = pos(e);
  start = null;
  touchBusy = true;
  try {
    await api('touch', Math.hypot(z.x - a.x, z.y - a.y) > 0.025 ? { ...a, x2: z.x, y2: z.y } : a);
  } catch (e) {
    msg(e.message);
  } finally {
    touchBusy = false;
  }
};
// Botón "← Atrás" del visor.
$('back').onclick = async () => {
  if (consulting) return;
  try {
    await api('back', {});
  } catch (e) {
    msg(e.message);
  }
};
// ---------------------------------------------------------------------------
// 5. PESTAÑAS Y CIERRES E HISTORIAL
// ---------------------------------------------------------------------------

/** Día de hoy (o de la fecha d) en Bolivia, formato AAAA-MM-DD. */
function localDay(d = new Date()) {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'America/La_Paz',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
}
/** Muestra la pestaña "Preparar envíos". */
function showWork() {
  $('workView').hidden = false;
  $('reportView').hidden = true;
  $('tabWork').className = '';
  $('tabReport').className = 'secondary';
  $('tabWork').setAttribute('aria-pressed', 'true');
  $('tabReport').setAttribute('aria-pressed', 'false');
}
/** Muestra la pestaña "Cierres e historial" y carga el reporte. */
function showReport() {
  $('workView').hidden = true;
  $('reportView').hidden = false;
  $('tabWork').className = 'secondary';
  $('tabReport').className = '';
  $('tabWork').setAttribute('aria-pressed', 'false');
  $('tabReport').setAttribute('aria-pressed', 'true');
  refreshReport();
}
/** Parámetros del periodo elegido (?from=&to=&basis=) para la API de reportes. */
function reportQuery() {
  return new URLSearchParams({
    from: $('reportFrom').value,
    to: $('reportTo').value,
    basis: $('reportBasis').value
  }).toString();
}
// reportSeq evita que una respuesta lenta pise a una consulta más reciente.
let reportSeq = 0;
/** Pide el reporte del periodo y actualiza los indicadores y la tabla. */
async function refreshReport() {
  const seq = ++reportSeq;
  try {
    $('reportStatus').textContent = 'Consultando…';
    const d = await (await api('reports?' + reportQuery())).json();
    if (seq !== reportSeq) return;
    const s = d.summary;
    $('count').textContent = s.records;
    $('km').textContent = km(s.distance_m);
    $('total').textContent = s.final_count ? money(s.final_cents) : 'Sin costos finales';
    $('reportCounts').textContent =
      `Con cotizacion: ${s.quoted} · Con costo final registrado: ${s.final_count} · Solo consulta: ${s.consult_only} · Movimientos del periodo: ${s.events}`;
    $('reportStatus').textContent =
      `Periodo: ${d.period.from || 'inicio'} a ${d.period.to || 'sin limite'} · Hora Bolivia. Bitacora desde ${localDay(new Date(d.baseline_at))}.`;
    const ids = new Set(d.records.map(r => r.order_id));
    renderRows(rows.filter(r => ids.has(r.order_id)));
  } catch (e) {
    if (seq === reportSeq) $('reportStatus').textContent = e.message;
  }
}
/** Fija el rango de fechas y refresca el reporte. */
function setDays(from, to) {
  $('reportFrom').value = from;
  $('reportTo').value = to;
  refreshReport();
}
// Botones de pestañas y atajos de periodo (Hoy, Esta semana —desde el lunes—, Todo).
$('tabWork').onclick = showWork;
$('tabReport').onclick = showReport;
$('today').onclick = () => setDays(localDay(), localDay());
$('week').onclick = () => {
  const today = localDay(),
    d = new Date(today + 'T12:00:00Z');
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  setDays(d.toISOString().slice(0, 10), today);
};
$('allDays').onclick = () => setDays('', '');
$('applyReport').onclick = refreshReport;
$('reportFrom').value = localDay();
$('reportTo').value = localDay();
/** Descarga el reporte del periodo como archivo (format = 'csv' o 'json'). */
async function downloadReport(format) {
  try {
    const r = await api('reports/' + format + '?' + reportQuery()),
      blob = await r.blob(),
      url = URL.createObjectURL(blob),
      a = document.createElement('a');
    a.href = url;
    a.download =
      (r.headers.get('Content-Disposition') || '').match(/filename="([^"]+)"/)?.[1] ||
      'delivery.' + format;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    $('reportStatus').textContent = e.message;
  }
}
$('export').onclick = () => downloadReport('csv');
$('exportJson').onclick = () => downloadReport('json');
// Registro de operaciones y precios (todas las operaciones, CSV para Excel).
$('exportOps').onclick = async () => {
  try {
    const blob = await (await api('operations/csv')).blob(),
      url = URL.createObjectURL(blob),
      a = document.createElement('a');
    a.href = url;
    a.download = 'operaciones.csv';
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (e) {
    $('reportStatus').textContent = e.message;
  }
};
// Botón "Crear respaldo SQLite".
$('backup').onclick = async () => {
  const b = $('backup');
  b.disabled = true;
  try {
    const r = await (await api('reports/backup', {})).json();
    $('reportStatus').textContent = 'Respaldo guardado en backups/sqlite/' + r.file;
  } catch (e) {
    $('reportStatus').textContent = e.message;
  } finally {
    b.disabled = false;
  }
};
// Al cerrar la pestaña: detener el visor y liberar la imagen.
window.addEventListener('pagehide', () => {
  active = false;
  generation++;
  clearTimeout(timer);
  if (objectUrl) URL.revokeObjectURL(objectUrl);
});
// Arranque de la página: cargar registros y comprobar el celular.
load().catch(e => msg(e.message));
status();

// ---------------------------------------------------------------------------
// 6. IMPORTAR PEDIDOS Y CONSULTAR / PREPARAR EN YANGO
// ---------------------------------------------------------------------------

// Elegir un archivo JSON: su contenido se copia en el cuadro de texto.
$('importFile').onchange = async e => {
  const f = e.target.files[0];
  if (!f) return;
  if (f.size > 1800000) {
    $('importResult').textContent = 'Archivo demasiado grande.';
    return;
  }
  $('importText').value = await f.text();
};
// Botón "Pedido de ejemplo": pega un pedido ficticio (no es un cliente real).
$('importSample').onclick = () => {
  $('importText').value = JSON.stringify(
    {
      id: 'DEMO-001',
      status: 'pending',
      storeName: 'Comercio ficticio',
      customerName: 'Cliente de prueba',
      customerPhone: '+59170000000',
      from_address: 'Plaza de prueba',
      to_address: 'Destino de prueba',
      from_latitude: -17.78329,
      from_longitude: -63.18212,
      to_latitude: -17.7645,
      to_longitude: -63.195,
      meters_estimated_distance: 2080,
      currency: 'BOB',
      base_cost: 10
    },
    null,
    2
  );
};
/** Muestra la última cotización guardada del registro r (moto, auto, cargo, precio antes de Pedir). */
function showQuote(r) {
  const q = r?.live_quote ? JSON.parse(r.live_quote) : null;
  $('liveQuote').textContent = q
    ? `Última cotización Yango (Envíos): Moto ${money(q.moto)} · Auto ${money(q.auto)} · Cargo desde ${money(q.cargo)}. ${new Date(q.at).toLocaleString('es-BO')}. ${q.preRequest != null ? 'Precio antes de Pedir: ' + money(q.preRequest) + '. ' : ''}No es un costo final.`
    : '';
}
// true mientras el celular está ocupado con una consulta/preparación
// (bloquea toques manuales y otras consultas desde la página).
let consulting = false;
/**
 * Abre la ruta de un pedido en Yango y guarda la tarifa.
 *  - mode 'preview': solo cotizar (si autoDetails = true, también preparar)
 *  - mode 'prepare': cotizar y preparar el formulario
 * Después recarga los registros, muestra el pedido y el resultado.
 */
async function consultOrder(id, mode = 'preview', autoDetails = false, force = false) {
  if (consulting) throw Error('Hay una consulta en curso.');
  consulting = true;
  try {
    if (!active) toggle();
    msg(
      'Abriendo ruta ' +
        id +
        ' y leyendo tarifas de Envíos' +
        (autoDetails || mode === 'prepare' ? ' y preparando detalles si procede' : '') +
        '…'
    );
    const r = await (await api('orders/' + mode, { order_id: id, autoDetails, force })).json();
    await load();
    const order = rows.find(x => x.order_id === id);
    if (order) {
      await edit(order);
      const m = JSON.parse(order.metadata);
      $('routeDetail').textContent =
        'Recogida: ' +
        m.from +
        '\nEntrega: ' +
        m.to +
        '\nEstado original: ' +
        order.source_status +
        (order.eligible === 0 ? ' · Solo consulta.' : '');
    }
    refreshScreen();
    if (r.prepared) {
      const t =
        'Destinatario Yo y ambos mensajes verificados. Precio antes de Pedir: ' +
        money(r.prepared.price) +
        '. Revisa direcciones y mensajes. No se solicitó un repartidor.';
      $('detailsStatus').textContent = t;
      msg(t);
    } else if (r.detailsWarning) {
      $('detailsStatus').textContent = r.detailsWarning;
      msg(r.detailsWarning);
    } else
      msg(
        r.quote
          ? 'Ruta ' +
              id +
              ' · Envíos en moto ' +
              money(r.quote.moto) +
              ' · Cotización guardada. Verifica las direcciones en el mapa. No se solicitó un repartidor.'
          : r.warning || 'Ruta abierta. No se guardó una nueva tarifa.'
      );
    return r;
  } finally {
    consulting = false;
  }
}
// ---------------------------------------------------------------------------
// 6b. COMPARADOR DE PRECIOS (FASE 1) Y ELECCIÓN DEL PROVEEDOR (FASE 2)
// ---------------------------------------------------------------------------

// La opción "flujo anterior" se recuerda en este navegador.
$('autoPrepare').checked = localStorage.getItem('autoPrepare') === '1';
$('autoPrepare').onchange = () =>
  localStorage.setItem('autoPrepare', $('autoPrepare').checked ? '1' : '0');

let compareOrderId = null; // pedido que muestra el comparador
let compareRow = null; // fila (pedido) del comparador, para recargar sus cotizaciones
// Servicio de la pestaña activa: 'moto' (Envíos, por defecto) o 'auto'.
let currentService = 'moto';
// Cambia en cada dibujo del comparador: una respuesta vieja no tapa una más nueva.
let quoteViewSeq = 0;

/** Textos para el usuario de cada tipo de precio y estado. */
const PRICE_TYPES = {
  real: 'Tarifa real',
  sugerido: 'Precio sugerido (negociable)',
  estimado: 'Estimación interna (no es tarifa)'
};
const STATUSES = {
  consultando: 'Consultando…',
  ok: 'Servicio de entrega',
  sin_tarifa: 'Sin tarifa confiable',
  sin_datos: 'Faltan datos',
  no_disponible: 'No ofrece este servicio',
  no_implementado: 'Pendiente de integración',
  detenido: 'No consultado (detenido)',
  interferencia: 'Celular en uso: no se cotizó',
  error: 'Error'
};
/** Nombre visible de cada proveedor (las filas guardadas solo traen el id). */
const PROVIDER_NAMES = {
  yango_api: 'Yango (API)',
  yango: 'Yango',
  indrive: 'inDrive',
  uber: 'Uber',
  estimacion: 'Estimación interna'
};
const SERVICE_TEXT = {
  moto: ['Transporte de paquetes en moto', 'Modo predeterminado'],
  auto: ['Envío en auto', 'Para paquetes grandes · se cotiza solo cuando lo pides']
};
const providerName = id => PROVIDER_NAMES[id] || id;

/** "hace 3 min" a partir de segundos. */
function ago(seconds) {
  if (seconds == null) return 'ahora';
  if (seconds < 60) return 'hace ' + seconds + ' s';
  if (seconds < 3600) return 'hace ' + Math.round(seconds / 60) + ' min';
  return 'hace ' + Math.round(seconds / 3600) + ' h';
}

/** Igual que cheapest() del servidor: precio real o sugerido más barato. */
function cheapestOf(list) {
  const ok = list.filter(
    q => q.status === 'ok' && q.price_type !== 'estimado' && q.price_cents != null
  );
  ok.sort((a, b) => a.price_cents - b.price_cents);
  return ok[0]?.provider || null;
}

/** Marca la pestaña de servicio activa y su descripción. */
function showServiceTab(service) {
  currentService = service;
  $('svcMoto').setAttribute('aria-pressed', String(service === 'moto'));
  $('svcAuto').setAttribute('aria-pressed', String(service === 'auto'));
  const [title, sub] = SERVICE_TEXT[service];
  $('serviceMode').querySelector('strong').textContent = title;
  $('serviceMode').querySelector('span').textContent = sub;
}

/**
 * Dibuja la lista del comparador (una fila por proveedor, como tarjetas).
 *  - results:  resultados por proveedor del servicio actual
 *  - cheapest: proveedor más barato (solo precios reales o sugeridos)
 *  - eligible: si el pedido admite elegir y preparar un envío
 *  - choice:   última elección guardada de este servicio (o null)
 */
function renderCompare(
  id,
  results,
  { cheapest = null, eligible = false, forceable = false, note = '', choice = null } = {}
) {
  quoteViewSeq++;
  compareOrderId = id;
  $('comparePanel').hidden = false;
  $('compareTitle').textContent = 'Comparador de envíos · pedido ' + id;
  $('compareStatus').textContent =
    note +
    (choice
      ? ' · Elegido: ' +
        providerName(choice.provider) +
        ' ' +
        money(choice.price_cents) +
        (choice.best_provider && choice.best_provider !== choice.provider
          ? ' (la mejor opción era ' +
            providerName(choice.best_provider) +
            ' ' +
            money(choice.best_cents) +
            ')'
          : '')
      : '');
  showOrderExtras(id);
  showYangoLink(id, results);
  const list = $('compareRows');
  list.replaceChildren();
  // Primero los que tienen precio (del más barato al más caro), luego el resto.
  const sorted = [...results].sort(
    (a, b) =>
      (a.price_cents == null) - (b.price_cents == null) ||
      (a.price_cents || 0) - (b.price_cents || 0)
  );
  for (const q of sorted) {
    // La API de Yango sin token no se muestra (solo ocuparía espacio).
    if (q.status === 'no_configurado') continue;
    const li = document.createElement('li');
    li.dataset.provider = q.provider;
    if (q.provider === cheapest) li.classList.add('best');
    if (choice?.provider === q.provider) li.classList.add('chosen');
    if (q.status !== 'ok') li.classList.add('muted');
    // Columna 1: proveedor, distintivos y estado / tipo de precio / antigüedad.
    const who = document.createElement('div');
    who.className = 'who';
    const name = document.createElement('strong');
    name.textContent = q.name || providerName(q.provider);
    const badge = text => {
      const b = document.createElement('span');
      b.className = 'badge';
      b.textContent = text;
      name.append(b);
    };
    if (q.provider === cheapest) badge('Mejor opción');
    if (choice?.provider === q.provider) badge('Elegido');
    const sub = document.createElement('span');
    sub.textContent =
      (STATUSES[q.status] || q.status) +
      (q.status === 'ok' && q.price_type !== 'real' ? ' · ' + PRICE_TYPES[q.price_type] : '') +
      ' · ' +
      (q.reused ? 'reutilizada, ' : '') +
      ago(q.age_s) +
      (q.duration_ms
        ? ' · ' +
          (q.duration_ms / 1000).toLocaleString('es-BO', { maximumFractionDigits: 1 }) +
          ' s'
        : '');
    sub.title = q.message || '';
    who.append(name, sub);
    if (q.message && q.status === 'ok') {
      const detail = document.createElement('span');
      detail.textContent = ' · ' + q.message;
      sub.append(detail);
    }
    // Columna 2: precio.
    const price = document.createElement('div');
    price.className = 'price';
    price.textContent = q.price_cents != null ? money(q.price_cents) : '—';
    // Columna 3: acciones.
    const acts = document.createElement('div');
    acts.className = 'acts';
    const button = (text, title, onclick, secondary = false) => {
      const btn = document.createElement('button');
      btn.textContent = text;
      if (secondary) btn.className = 'secondary';
      // Envío forzado: cualquier pedido "solo consulta" (una confirmación con los motivos).
      btn.disabled = !(eligible || forceable);
      btn.title = eligible
        ? title
        : forceable
          ? 'ENVÍO FORZADO: el pedido figura completado o con repartidor en el origen'
          : 'No enviable ni con envío forzado (p. ej. entrega externa, cancelado, prueba o costo final)';
      btn.onclick = () => onclick(btn);
      acts.append(btn);
    };
    if (q.status === 'ok' && q.price_type !== 'estimado') {
      // "Enviar": guarda la elección, prepara el envío (Yango: Yo y mensajes;
      // inDrive: teléfono y comentario) y pide la ÚLTIMA confirmación con el
      // precio real antes de pulsar Pedir / Ofrece tu precio (ver finalRequest).
      button(
        // Si no es elegible ni forzable (cancelado, entrega externa, prueba…),
        // el botón dice "No enviable" en lugar de un "forzado" desactivado.
        !eligible && !forceable
          ? 'No enviable'
          : (choice?.provider === q.provider ? 'Enviar de nuevo' : 'Enviar') +
              (eligible ? '' : ' (forzado)'),
        canAutoPrepare(q.provider)
          ? 'Prepara Yango (Yo y mensajes) y pide la última confirmación antes de Pedir'
          : q.provider === 'indrive'
            ? 'Escribe teléfono y comentario en inDrive y pide la última confirmación'
            : 'Guarda la elección; el envío se completa en la app de ' + providerName(q.provider),
        btn => sendWith(id, q, btn, !eligible),
        choice?.provider === q.provider
      );
    }
    li.append(who, price, acts);
    list.append(li);
  }
}

/**
 * Orden de consulta. Hay un solo celular, así que las apps van una tras otra;
 * se pide cada grupo por separado para MOSTRAR CADA PRECIO APENAS LLEGA
 * (Yango ~13 s, luego Uber, luego inDrive) en lugar de esperar a todos.
 * inDrive va después de Yango porque usa las direcciones que Yango resolvió.
 */
const COMPARE_STEPS = {
  // yango_api (API oficial) responde en ~1 s si hay token; luego el celular.
  moto: [['yango_api', 'estimacion'], ['yango'], ['uber'], ['indrive']],
  auto: [['yango_api', 'indrive', 'estimacion'], ['yango'], ['uber']]
};

/**
 * "Detener": el operador ya vio un precio que le sirve y no quiere esperar al
 * resto. No corta a un proveedor a medias (podría dejar una app en una
 * pantalla intermedia): termina el actual y no consulta los siguientes.
 */
let stopCompare = false;
$('compareStop').onclick = () => {
  stopCompare = true;
  $('compareStop').disabled = true;
  msg('Se detendrá al terminar el proveedor actual.');
};

/**
 * Pide al servidor un paso del comparador. Si la conexión se corta (el
 * navegador no recibe respuesta), espera 3 s y lo intenta una vez más.
 * Los errores con respuesta del servidor (409, 400…) no se repiten.
 */
async function compareStep(id, service, providers) {
  const ask = async () =>
    (await api('quotes/compare', { order_id: id, service, providers })).json();
  try {
    return await ask();
  } catch (e) {
    if (!(e instanceof TypeError)) throw e; // TypeError = sin conexión con el servidor
    msg('Corte de conexión. Reintentando ' + providers.map(providerName).join(', ') + '…');
    await new Promise(r => setTimeout(r, 3000));
    return ask();
  }
}

// ---------------------------------------------------------------------------
// ¿DÓNDE COTIZAR? (diálogo antes de comparar en moto)
// ---------------------------------------------------------------------------
//  Al pulsar Enter (o Comparar precios / Cotizar de nuevo) se pregunta en qué
//  apps cotizar. Viene marcada la última elección guardada; la primera vez,
//  solo Yango (el proveedor prioritario). Menos apps = respuesta más rápida.

const PICK_KEY = 'compareProviders';
const PHONE_PROVIDERS = ['yango', 'indrive', 'uber'];

/** Última elección guardada (por defecto, solo Yango). */
function savedProviders() {
  try {
    const v = JSON.parse(localStorage.getItem(PICK_KEY));
    if (Array.isArray(v) && v.length && v.every(p => PHONE_PROVIDERS.includes(p))) return v;
  } catch {}
  return ['yango'];
}

/**
 * Muestra el diálogo y devuelve la lista elegida (p. ej. ['yango', 'indrive'])
 * o null si el operador cancela. Enter confirma.
 */
function askProviders() {
  const dlg = $('providerPick');
  const boxes = [...dlg.querySelectorAll('input[name=p]')];
  const saved = savedProviders();
  for (const b of boxes) b.checked = saved.includes(b.value);
  return new Promise(resolve => {
    dlg.onclose = () => {
      const picked = boxes.filter(b => b.checked).map(b => b.value);
      if (dlg.returnValue !== 'ok' || !picked.length) return resolve(null);
      localStorage.setItem(PICK_KEY, JSON.stringify(picked));
      resolve(picked);
    };
    dlg.returnValue = '';
    dlg.showModal();
    $('providerPickOk').focus();
  });
}

/**
 * Pasos del comparador solo con los proveedores elegidos. La API de Yango y la
 * estimación interna no usan el celular: la API va con Yango, la estimación siempre.
 */
function pickedSteps(steps, picked) {
  if (!picked) return steps;
  const keep = p =>
    p === 'estimacion' || (p === 'yango_api' ? picked.includes('yango') : picked.includes(p));
  return steps.map(g => g.filter(keep)).filter(g => g.length);
}

/**
 * FASE 1: cotizar el pedido (servicio de la pestaña activa).
 *  - picked: proveedores elegidos; si no se indica (moto), se pregunta con el
 *    diálogo. null en auto = todos.
 */
/** Pedidos con envío forzado ya autorizado por el operador en esta sesión. */
const forcedOk = new Set();

/** Motivos de "solo consulta" de un pedido importado (completado, prueba…). */
function reasonsOf(id) {
  const r = rows.find(x => x.order_id === id);
  try {
    return JSON.parse(r.metadata).reasons || [];
  } catch {
    return [];
  }
}

/**
 * Autorización ÚNICA de envío forzado al cotizar (Enter / Comparar precios):
 * si algún pedido es "solo consulta" se muestra UNA confirmación con sus
 * motivos. Aceptar lo habilita para Enviar; cancelar cotiza solo como consulta.
 */
function authorizeForced(ids) {
  const pending = ids.filter(
    id => rows.find(x => x.order_id === id)?.eligible === 0 && !forcedOk.has(id)
  );
  if (!pending.length) return;
  const lines = pending.map(id => '• ' + id + ': ' + (reasonsOf(id).join('; ') || 'no pendiente'));
  const ok = confirm(
    'ENVÍO FORZADO\n\n' +
      lines.join('\n') +
      '\n\nFigura completado, de prueba u otro motivo. Si lo envías se solicitará un repartidor ' +
      'REAL.\n\n¿Estás seguro? (Aceptar: cotizar y permitir Enviar · Cancelar: solo cotizar)'
  );
  if (ok) pending.forEach(id => forcedOk.add(id));
}

async function compareOrder(id, service = currentService, picked) {
  if (consulting) throw Error('Hay una consulta en curso.');
  if (service === 'moto' && picked === undefined) {
    picked = await askProviders();
    if (!picked) return void msg('Cotización cancelada.');
    authorizeForced([id]);
  }
  consulting = true;
  stopCompare = false;
  $('compareStop').hidden = false;
  $('compareStop').disabled = false;
  try {
    if (!active) toggle();
    showServiceTab(service);
    $('comparePanel').hidden = false;
    msg('Comparando precios del pedido ' + id + '. No se solicita ningún repartidor.');
    // Filas "Consultando…" para todos; se reemplazan a medida que llegan.
    const steps = pickedSteps(COMPARE_STEPS[service], service === 'moto' ? picked : null);
    const byProvider = new Map(
      steps
        .flat()
        .map(p => [
          p,
          { provider: p, status: 'consultando', price_type: 'real', price_cents: null }
        ])
    );
    let d = null;
    const t0 = Date.now();
    const draw = note => {
      const list = [...byProvider.values()];
      renderCompare(id, list, {
        cheapest: cheapestOf(list),
        eligible: d?.eligible ?? false,
        forceable: d?.forceable ?? false,
        note
      });
    };
    draw('Consultando envío en ' + service + ' del pedido ' + id + '…');
    for (const [i, providers] of steps.entries()) {
      if (stopCompare && d) {
        // Los que faltan quedan marcados como no consultados.
        for (const p of steps.slice(i).flat())
          byProvider.set(p, {
            provider: p,
            status: 'detenido',
            price_type: 'real',
            price_cents: null,
            message: 'Detenido por el operador.'
          });
        break;
      }
      // Un corte (USB, red o servidor) en un paso NO detiene el flujo: ese
      // proveedor queda con error y se sigue con el siguiente.
      try {
        const step = await compareStep(id, service, providers);
        d = step;
        for (const q of step.results) byProvider.set(q.provider, q);
      } catch (e) {
        for (const p of providers)
          byProvider.set(p, {
            provider: p,
            status: 'error',
            price_type: 'real',
            price_cents: null,
            message: e.message
          });
      }
      const pending = steps
        .slice(i + 1)
        .flat()
        .map(providerName);
      draw(
        pending.length
          ? 'Consultando ' +
              pending.join(', ') +
              '… (' +
              Math.round((Date.now() - t0) / 1000) +
              ' s)'
          : 'Listo en ' + Math.round((Date.now() - t0) / 1000) + ' s.'
      );
    }
    await load();
    const order = rows.find(x => x.order_id === id);
    compareRow = order || compareRow;
    if (order) edit(order);
    const list = [...byProvider.values()];
    const cheapest = cheapestOf(list);
    renderCompare(id, list, {
      cheapest,
      eligible: d?.eligible ?? false,
      forceable: d?.forceable ?? false,
      note:
        (!d
          ? 'No se pudo cotizar: revisa el celular y el servidor, y pulsa "Cotizar de nuevo".'
          : d.eligible
            ? 'Pulsa "Enviar" en el proveedor elegido; la elección queda guardada.'
            : compareRow && !['Pendiente', 'Cotizado'].includes(compareRow.status)
              ? 'Estado del envío: ' +
                compareRow.status +
                '. Si cancelaste la solicitud en la app, pulsa "Volver a Pendiente" y cotiza de nuevo.'
              : 'Solo consulta: ' +
                (d.reasons.join('; ') || 'pedido no pendiente') +
                (d.forceable
                  ? forcedOk.has(id)
                    ? '. Envío forzado AUTORIZADO: pulsa "Enviar (forzado)".'
                    : '. Puedes usar "Enviar (forzado)" (pide una confirmación).'
                  : '. No enviable: este motivo no admite envío forzado.')) +
        ' (' +
        Math.round((Date.now() - t0) / 1000) +
        ' s)'
    });
    refreshScreen();
    const best = list.find(q => q.provider === cheapest);
    msg(
      best
        ? 'Mejor opción: ' + providerName(best.provider) + ' ' + money(best.price_cents) + '.'
        : 'Comparación terminada sin precios reales.'
    );
  } finally {
    consulting = false;
    $('compareStop').hidden = true;
  }
}

// --- Estado del envío e historial del pedido (v0.4.2) -----------------------

/** Fecha y hora de Bolivia, p. ej. "16/12/2026, 08:41:05". */
const boliviaTime = iso =>
  new Date(iso).toLocaleString('es-BO', { timeZone: 'America/La_Paz', hour12: false });

/** Muestra los botones de estado y el historial del pedido id. */
async function showOrderExtras(id) {
  const r = rows.find(x => x.order_id === id);
  $('statusActions').hidden = !r;
  if (r) $('shipmentStatus').textContent = 'Estado: ' + r.status;
  // "Volver a Pendiente" solo tiene sentido tras una solicitud (Solicitado / En revisión).
  $('markPending').hidden = !r || !['Solicitado', 'En revisión'].includes(r.status);
  showProcess(r);
  showTracking(r);
  showOperations(id);
  try {
    const d = await (await api('orders/log?order_id=' + encodeURIComponent(id))).json();
    if (id !== compareOrderId) return; // ya se muestra otro pedido
    const list = $('logList');
    list.replaceChildren();
    for (const e of d.log) {
      const li = document.createElement('li');
      li.className = 'ev-' + e.event;
      const t = document.createElement('time');
      t.dateTime = e.at;
      t.textContent = boliviaTime(e.at);
      li.append(t, ' ' + e.event.replace('_', ' ') + (e.detail ? ': ' + e.detail : ''));
      list.append(li);
    }
    $('logBox').querySelector('summary').textContent =
      'Historial del pedido (' + d.log.length + ')';
  } catch {}
}

/** Nombre de cada etapa del proceso (registro de operaciones). */
const STAGES = {
  preparado: 'Preparado (falta la última confirmación)',
  enviada_sin_confirmar: 'Solicitud enviada, resultado sin confirmar: revisa el celular',
  confirmada: 'Solicitud confirmada (Yango busca repartidor)',
  error: 'Último intento con error (no se repite solo)'
};

/** Etapa del proceso y precio del JSON frente al cotizado. */
function showProcess(r) {
  const el = $('processInfo');
  if (!r) return void (el.hidden = true);
  const quote = r.quote_cents;
  const parts = [];
  if (r.process_stage) parts.push('Proceso: ' + (STAGES[r.process_stage] || r.process_stage));
  if (r.json_cents != null) {
    parts.push('Delivery en el JSON: ' + money(r.json_cents));
    if (quote != null) {
      const d = quote - r.json_cents;
      parts.push(
        'Cotizado: ' +
          money(quote) +
          ' (diferencia ' +
          (d >= 0 ? '+' : '−') +
          money(Math.abs(d)) +
          ')'
      );
    }
  }
  el.textContent = parts.join(' · ');
  el.hidden = !parts.length;
}

/** Enlace de seguimiento: lo muestra con "Copiar" o pide pegarlo. */
function showTracking(r) {
  const box = $('trackingBox');
  box.hidden = !r || !['Solicitado', 'En revisión', 'En camino', 'Entregado'].includes(r.status);
  if (box.hidden) return;
  const url = r.tracking_url;
  $('trackingText').textContent = url ? 'Seguimiento:' : 'Seguimiento: aún no disponible.';
  $('trackingLink').hidden = $('copyTracking').hidden = !url;
  if (url) {
    $('trackingLink').href = url;
    $('trackingLink').textContent = url;
  }
}
$('copyTracking').onclick = async () => {
  try {
    await navigator.clipboard.writeText($('trackingLink').href);
    msg('Enlace de seguimiento copiado.');
  } catch {
    msg('No se pudo copiar; el enlace es: ' + $('trackingLink').href);
  }
};
$('saveTracking').onclick = async () => {
  if (!compareOrderId) return;
  try {
    await api('orders/tracking', { order_id: compareOrderId, url: $('trackingInput').value });
    $('trackingInput').value = '';
    await load();
    showOrderExtras(compareOrderId);
    msg('Enlace de seguimiento guardado.');
  } catch (e) {
    msg(e.message);
  }
};

/** Historial de operaciones del pedido (precios, tiempos, celular, errores). */
async function showOperations(id) {
  try {
    const d = await (await api('operations?order_id=' + encodeURIComponent(id))).json();
    if (id !== compareOrderId) return;
    const tb = $('opsList');
    tb.replaceChildren();
    const bsOrEmpty = c => (c == null ? '' : money(c));
    for (const o of d.operations) {
      const tr = document.createElement('tr');
      for (const v of [
        boliviaTime(o.at),
        o.stage,
        o.result,
        providerName(o.provider || ''),
        bsOrEmpty(o.json_cents),
        bsOrEmpty(o.quote_cents),
        bsOrEmpty(o.final_cents),
        o.diff_cents == null ? '' : (o.diff_cents >= 0 ? '+' : '−') + money(Math.abs(o.diff_cents)),
        o.device || '',
        o.duration_ms == null ? '' : (o.duration_ms / 1000).toFixed(1),
        o.error || ''
      ]) {
        const td = document.createElement('td');
        td.textContent = v;
        tr.append(td);
      }
      tb.append(tr);
    }
    $('opsBox').querySelector('summary').textContent =
      'Historial de operaciones (' + d.operations.length + ')';
  } catch {}
}

// ---------------------------------------------------------------------------
// ENLACE / QR DE YANGO
// ---------------------------------------------------------------------------
//  El enlace https://yango.go.link/route?... es el mismo que Motoclick pone en
//  su QR. El celular por USB no lo escanea: el servidor lo abre directo (más
//  rápido). Aquí se muestra para escanearlo con otro celular o copiarlo, junto
//  con la ruta que resolvió Yango (la que luego usa inDrive).

let yangoUrl = null; // enlace del pedido que muestra el comparador

/** Ruta { from, to } que leyó Yango en la cotización (o null). */
function yangoRouteOf(results) {
  const y = results.find(q => q.provider === 'yango' && q.status === 'ok');
  return y?.extra?.route || y?.details?.extra?.route || null;
}

function showYangoLink(id, results) {
  const r = rows.find(x => x.order_id === id);
  let meta = null;
  try {
    meta = r?.metadata ? JSON.parse(r.metadata) : null;
  } catch {}
  const changed = yangoUrl !== (meta?.url || null);
  yangoUrl = meta?.url || null;
  $('yangoLink').hidden = !yangoUrl;
  if (!yangoUrl) return;
  if (changed) {
    $('qrBox').hidden = true; // otro pedido: ocultar el QR anterior
    $('showQr').textContent = 'Ver QR de Yango';
  }
  const route = yangoRouteOf(results);
  $('yangoRoute').textContent = route
    ? 'Ruta según Yango: ' + (route.from || '¿origen?') + ' → ' + (route.to || '¿destino?')
    : 'Ruta según Yango: se mostrará al terminar la cotización de Yango.';
}

$('showQr').onclick = () => {
  const box = $('qrBox');
  if (!box.hidden) {
    box.hidden = true;
    $('showQr').textContent = 'Ver QR de Yango';
    return;
  }
  try {
    // El SVG solo contiene números (coordenadas de los cuadros): seguro como HTML.
    box.innerHTML = QR.svg(yangoUrl, { escala: 4 });
    box.hidden = false;
    $('showQr').textContent = 'Ocultar QR';
  } catch (e) {
    msg('No se pudo generar el QR: ' + e.message);
  }
};

$('copyLink').onclick = async () => {
  try {
    await navigator.clipboard.writeText(yangoUrl);
    msg('Enlace de Yango copiado.');
  } catch {
    msg('No se pudo copiar; el enlace es: ' + yangoUrl);
  }
};

/** Cambia el estado del envío (botones "Ya pedí", "Repartidor asignado"…). */
async function setShipmentStatus(status, note) {
  if (!compareOrderId) return;
  try {
    await api('orders/status', { order_id: compareOrderId, status, note });
    await load();
    msg('Pedido ' + compareOrderId + ': ' + status + '.');
    showOrderExtras(compareOrderId);
  } catch (e) {
    msg(e.message);
  }
}
$('markRequested').onclick = () => {
  if (
    confirm(
      '¿Ya pulsaste Pedir en la app? Desde ahora se cuenta el tiempo: si en 5 min no hay repartidor, el pedido pasa a revisión.'
    )
  )
    setShipmentStatus('Solicitado');
};
$('markOnWay').onclick = () => setShipmentStatus('En camino');
$('markDelivered').onclick = () => setShipmentStatus('Entregado');
// Tras cancelar la solicitud en la app (p. ej. una prueba), el pedido vuelve a
// Pendiente para poder cotizar y enviar de nuevo.
$('markPending').onclick = () => {
  if (
    confirm(
      '¿Cancelaste la solicitud en la app y NO hay repartidor en camino?\n' +
        'El pedido vuelve a Pendiente y se podrá enviar de nuevo.'
    )
  )
    setShipmentStatus('Pendiente', 'solicitud cancelada en la app');
};

/** ¿El panel puede preparar este proveedor en el celular? Solo Yango moto está validado. */
const canAutoPrepare = provider => provider === 'yango' && currentService === 'moto';

/**
 * Botón "Enviar" de un proveedor:
 *  1. Pide confirmación al operador.
 *  2. Guarda la elección (proveedor, servicio y precio de ese momento).
 *  3. Solo en Yango moto: RECIÉN AHORA prepara el formulario en el celular
 *     (moto, destinatario "Yo" y los dos mensajes). No pulsa "Pedir": eso lo
 *     hace el operador en la app.
 *  En Uber e inDrive solo se guarda la elección: el envío se completa en su app.
 */
async function sendWith(id, q, btn, force = false) {
  const name = providerName(q.provider);
  const auto = canAutoPrepare(q.provider);
  // Envío FORZADO: el aviso con los motivos va en esta misma confirmación
  // (una sola). Si ya se autorizó al cotizar con Enter, se recuerda.
  const warning = force
    ? '⚠ ENVÍO FORZADO: ' +
      (reasonsOf(id).join('; ') || 'pedido no pendiente') +
      '.\nSe solicitará un repartidor REAL igualmente.\n\n'
    : '';
  const question =
    warning +
    'Pedido ' +
    id +
    ' · ' +
    name +
    ' ' +
    money(q.price_cents) +
    '.\n' +
    'Verifica que el pedido sigue pendiente y sin otro repartidor.\n\n' +
    (auto
      ? 'Se guardará la elección y se prepararán los detalles en Yango (destinatario Yo y mensajes).\n' +
        'Antes de pulsar "Pedir" te pediré una ÚLTIMA confirmación con el precio real.'
      : q.provider === 'indrive'
        ? 'Se guardará la elección y se escribirán en inDrive el teléfono del cliente y el comentario.\n' +
          'Antes de pulsar "Ofrece tu precio" te pediré una ÚLTIMA confirmación con el precio real.'
        : q.provider === 'uber' && currentService === 'moto'
          ? 'Se guardará la elección y en Uber se elegirá Moto y se escribirán el nombre y teléfono del cliente y las instrucciones.\n' +
            'Antes de pulsar "Confirmar entrega" te pediré una ÚLTIMA confirmación con el precio real.'
          : 'Se guardará la elección. Completa el envío en la app de ' +
            name +
            ' (no se pide nada desde aquí).') +
    '\n\n¿Continuar?';
  if (!confirm(question)) return;
  if (force) forcedOk.add(id);
  btn.disabled = true;
  try {
    const d = await (
      await api('quotes/choose', {
        order_id: id,
        provider: q.provider,
        service: currentService,
        force
      })
    ).json();
    msg(
      'Elección guardada: ' +
        name +
        ' (' +
        currentService +
        ') ' +
        money(d.choice.price_cents) +
        '.'
    );
    if (auto) {
      // consultOrder deja el formulario listo; luego, la confirmación final.
      const r = await consultOrder(id, 'prepare', false, force);
      if (r?.prepared?.price) await finalRequest(id, 'yango', r.prepared.price, force);
    } else if (q.provider === 'indrive') {
      msg('inDrive: escribiendo teléfono del cliente y comentario…');
      const f = await (await api('orders/indrive-fill', { order_id: id, force })).json();
      refreshScreen();
      await finalRequest(id, 'indrive', f.price, force);
    } else if (q.provider === 'uber' && currentService === 'moto') {
      msg('Uber: eligiendo Moto y escribiendo destinatario e instrucciones…');
      const f = await (await api('orders/uber-fill', { order_id: id, force })).json();
      refreshScreen();
      await finalRequest(id, 'uber', f.price, force);
    } else {
      msg(
        'Elección guardada: ' +
          name +
          ' ' +
          money(d.choice.price_cents) +
          '. Solicítalo en la app de ' +
          name +
          '; no se pidió nada.'
      );
    }
    if (compareRow) await showSavedQuotes(compareRow);
  } catch (e) {
    msg(e.message);
  } finally {
    btn.disabled = false;
  }
}

/**
 * Confirmación FINAL y solicitud real: pulsa "Pedir" (Yango) u "Ofrece tu
 * precio" (inDrive) UNA vez, con el precio exacto mostrado aquí. Si el operador
 * cancela, el formulario queda listo en el celular y no se solicita nada.
 */
async function finalRequest(id, provider, price, force) {
  const name = providerName(provider);
  const button = { yango: 'Pedir', indrive: 'Ofrece tu precio', uber: 'Confirmar entrega' }[provider];
  const ok = confirm(
    'ÚLTIMA CONFIRMACIÓN · pedido ' +
      id +
      (force ? ' (FORZADO)' : '') +
      '\n\n' +
      name +
      ' listo en el celular: ' +
      money(price) +
      (provider === 'indrive' ? ' (precio "desde")' : '') +
      '.\n' +
      'Se pulsará "' +
      button +
      '" y se solicitará un repartidor REAL.\n\n¿Solicitar ahora?'
  );
  if (!ok)
    return void msg(
      name + ' quedó listo en el celular, sin solicitar. Puedes pulsar "' + button + '" a mano.'
    );
  msg('Solicitando en ' + name + '…');
  try {
    const d = await (
      await api('orders/request', { order_id: id, provider, expected_cents: price, force })
    ).json();
    const t =
      d.status === 'Solicitado'
        ? name + ': "' + button + '" pulsado. Pedido ' + id + ' → Solicitado. Revisa el celular.'
        : name +
          ': "' +
          button +
          '" pulsado' +
          (d.left ? '' : ' pero la pantalla no cambió') +
          '. Pedido ' +
          id +
          ' → En revisión: confirma en el celular si se publicó la solicitud.';
    msg(t + (d.tracking_url ? ' Seguimiento: ' + d.tracking_url : ''));
    $('detailsStatus').textContent =
      t + (d.after?.length ? '\nPantalla: ' + d.after.slice(0, 6).join(' · ') : '');
  } finally {
    refreshScreen();
    await load();
  }
}

/** Muestra en el comparador las últimas cotizaciones guardadas del pedido r (servicio actual). */
async function showSavedQuotes(r) {
  if (!r?.metadata) {
    $('comparePanel').hidden = true;
    return;
  }
  compareRow = r;
  const seq = ++quoteViewSeq;
  try {
    const d = await (
      await api('quotes?order_id=' + encodeURIComponent(r.order_id) + '&service=' + currentService)
    ).json();
    if (seq !== quoteViewSeq) return; // ya se dibujó algo más reciente
    const eligible =
      r.eligible === 1 && ['Pendiente', 'Cotizado'].includes(r.status) && r.final_cents == null;
    const forceable = !!r.forceable;
    if (!d.latest.length) {
      // Sin cotizaciones de este servicio: en moto se oculta; en auto se invita a cotizar.
      if (currentService === 'moto') $('comparePanel').hidden = true;
      else
        renderCompare(r.order_id, [], {
          eligible,
          note: 'Sin cotización en auto. Pulsa "Cotizar de nuevo".'
        });
      return;
    }
    renderCompare(r.order_id, d.latest, {
      eligible,
      forceable,
      choice: d.choice,
      cheapest: cheapestOf(d.latest),
      note: 'Últimas cotizaciones guardadas. Pulsa "Cotizar de nuevo" para actualizar.'
    });
  } catch (e) {
    $('compareStatus').textContent = e.message;
  }
}

$('compareAgain').onclick = async () => {
  if (!compareOrderId) return;
  try {
    await compareOrder(compareOrderId);
  } catch (e) {
    msg(e.message);
  }
};
// Pestañas de servicio. "Envíos en auto" solo cotiza al abrirla si aún no
// hay precios de auto (y si la moto se cotizó hace poco, Yango responde al instante).
$('svcMoto').onclick = () => {
  showServiceTab('moto');
  if (compareRow) showSavedQuotes(compareRow);
};
$('svcAuto').onclick = async () => {
  showServiceTab('auto');
  if (!compareOrderId) return;
  try {
    const d = await (
      await api('quotes?order_id=' + encodeURIComponent(compareOrderId) + '&service=auto')
    ).json();
    if (d.latest.length && compareRow) await showSavedQuotes(compareRow);
    else await compareOrder(compareOrderId, 'auto');
  } catch (e) {
    msg(e.message);
  }
};

// ---------------------------------------------------------------------------
// 6c. AVISOS: CAMBIOS DE ESTADO DEL REPARTIDOR
// ---------------------------------------------------------------------------
// Cada 5 s se pregunta al servidor qué cambió desde el último evento visto.
// Todos los paneles abiertos reciben el aviso, así lo ve el operador que esté
// de turno. Avisa con: tarjeta en pantalla + sonido + notificación de Windows
// (si el operador la permitió con el botón "Activar avisos").

let lastEventId = null; // último evento conocido (null = aún no se consultó)

/** Pitido corto con la tarjeta de sonido (sin archivos de audio). */
function beep() {
  try {
    const ctx = new AudioContext();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.frequency.value = 880;
    gain.gain.value = 0.15;
    osc.connect(gain).connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.25);
  } catch {}
}

/** Muestra un aviso: tarjeta en pantalla (10 s) y notificación del sistema. */
function notifyStatus(e) {
  const review = e.to_status === 'En revisión';
  const title = review
    ? 'Pedido ' + e.order_id + ': no se encontró repartidor. En revisión'
    : 'Pedido ' + e.order_id + ': ' + e.to_status;
  const body =
    (e.from_status ? 'Antes: ' + e.from_status + ' · ' : '') +
    [e.customer, e.branch].filter(Boolean).join(' · ');
  const card = document.createElement('div');
  card.className =
    'toast' + (e.to_status === 'Cancelado' ? ' cancelado' : review ? ' revision' : '');
  card.textContent = title;
  const small = document.createElement('small');
  small.textContent = body;
  card.append(small);
  card.onclick = () => card.remove();
  $('toasts').append(card);
  // Los avisos de revisión se quedan hasta que el operador los toque.
  if (!review) setTimeout(() => card.remove(), 10000);
  beep();
  if ('Notification' in window && Notification.permission === 'granted')
    new Notification(title, { body, tag: 'pedido-' + e.order_id + '-' + e.id });
}

/** Consulta los cambios nuevos y avisa de cada uno. */
async function pollNotifications() {
  try {
    const q = lastEventId == null ? '' : '?after=' + lastEventId;
    const d = await (await api('notifications' + q)).json();
    if (lastEventId != null) d.items.forEach(notifyStatus);
    // Si hubo más de 50 cambios, se continúa desde el último aviso mostrado.
    lastEventId = d.items.length === 50 ? d.items[49].id : d.last_id;
    if (d.items.length) {
      load().catch(() => {});
      if (compareOrderId && d.items.some(e => e.order_id === compareOrderId))
        showOrderExtras(compareOrderId);
    }
  } catch {}
}

/** Texto del botón según el permiso de notificaciones del navegador. */
function notifyButton() {
  const p = 'Notification' in window ? Notification.permission : 'denied';
  $('notifyToggle').textContent = p === 'granted' ? '🔔 Avisos activos' : '🔔 Activar avisos';
  $('notifyToggle').disabled = p === 'granted';
}
$('notifyToggle').onclick = async () => {
  if (!('Notification' in window))
    return msg('Este navegador no admite notificaciones; los avisos se verán en pantalla.');
  await Notification.requestPermission();
  notifyButton();
  if (Notification.permission === 'granted')
    notifyStatus({ id: 0, order_id: 'prueba', to_status: 'avisos activados' });
};
notifyButton();
pollNotifications();
setInterval(pollNotifications, 5000);

/** Lista los pedidos recién importados, cada uno con su botón "Comparar precios". */
function renderImported(result) {
  const area = $('importedList');
  area.replaceChildren();
  const stale = new Set(result.staleIds || []);
  for (const id of new Set([...result.orderIds, ...stale])) {
    const r = rows.find(x => x.order_id === id);
    if (!r) continue;
    const m = r.metadata ? JSON.parse(r.metadata) : {};
    const row = document.createElement('div');
    row.className = 'imported-row';
    const info = document.createElement('span');
    info.textContent =
      '#' +
      id +
      ' · ' +
      r.branch +
      ' · ' +
      km(r.distance_m) +
      ' · ' +
      (r.source_status || 'Sin estado') +
      ' · ' +
      (r.eligible === 1 ? 'Preparación si sigue pendiente' : 'Solo consulta') +
      (stale.has(id) ? ' · Se conserva la versión más reciente' : '');
    const btn = document.createElement('button');
    btn.className = 'secondary';
    btn.textContent = 'Comparar precios';
    btn.onclick = async () => {
      if (consulting) return;
      btn.disabled = true;
      try {
        await compareOrder(id, 'moto');
      } catch (e) {
        msg(e.message);
      } finally {
        btn.disabled = false;
      }
    };
    // Casilla para enviar varios a la vez (solo pedidos elegibles).
    const pick = document.createElement('input');
    pick.type = 'checkbox';
    pick.className = 'pick';
    pick.value = id;
    pick.disabled = r.eligible !== 1;
    pick.title = r.eligible === 1 ? 'Seleccionar para enviar varios a la vez' : 'Solo consulta';
    // Estado del envío por la API (si se envió por ahí).
    const apiState = document.createElement('small');
    apiState.className = 'api-state';
    apiState.dataset.id = id;
    row.append(pick, info, apiState, btn);
    area.append(row);
  }
  // Barra de acciones para varios pedidos.
  // Todos los pedidos importados (también completados o de prueba: para ellos
  // compareMany pide una sola autorización de envío forzado).
  const eligibleIds = [...new Set([...result.orderIds, ...stale])].filter(id =>
    rows.some(x => x.order_id === id)
  );
  if (eligibleIds.length > 1 || apiStatus?.sending) {
    const bar = document.createElement('div');
    bar.className = 'actions';
    const all = document.createElement('button');
    all.className = 'secondary';
    all.textContent = 'Comparar todos (' + eligibleIds.length + ')';
    all.onclick = () => compareMany(eligibleIds, all);
    bar.append(all);
    if (apiStatus?.sending) {
      const send = document.createElement('button');
      send.textContent = 'Enviar seleccionados por Yango API (máx. 4)';
      send.onclick = () => sendByApi(send);
      bar.append(send);
    }
    area.append(bar);
  }
  refreshApiStates();
}

// ---------------------------------------------------------------------------
// 6d. VARIOS PEDIDOS A LA VEZ
// ---------------------------------------------------------------------------

/** Estado de la API de Yango (token y envío habilitado). Se consulta al abrir. */
let apiStatus = null;
api('yango-api/status')
  .then(r => r.json())
  .then(d => (apiStatus = d))
  .catch(() => {});

/**
 * Compara varios pedidos, uno tras otro (un solo celular). Si la API de Yango
 * está configurada, su precio llega al instante en cada uno.
 */
async function compareMany(ids, btn) {
  const picked = await askProviders(); // una sola pregunta para todo el lote
  if (!picked) return void msg('Cotización cancelada.');
  authorizeForced(ids); // una sola autorización para los pedidos de solo consulta
  btn.disabled = true;
  try {
    for (const [i, id] of ids.entries()) {
      msg('Comparando ' + (i + 1) + ' de ' + ids.length + ': pedido ' + id + '…');
      await compareOrder(id, 'moto', picked);
    }
    msg('Listo: ' + ids.length + ' pedidos comparados. Revisa cada uno en el comparador.');
  } catch (e) {
    msg(e.message);
  } finally {
    btn.disabled = false;
  }
}

/**
 * Envía hasta 4 pedidos por la API de Yango Delivery:
 *  1. crea los pedidos (sin confirmar) y muestra el precio de cada uno;
 *  2. SOLO si el operador confirma, Yango busca repartidor para todos.
 */
async function sendByApi(btn) {
  const ids = [...document.querySelectorAll('#importedList .pick:checked')].map(x => x.value);
  if (!ids.length || ids.length > 4) return msg('Selecciona entre 1 y 4 pedidos.');
  if (
    !confirm(
      'Verifica que los pedidos ' +
        ids.join(', ') +
        ' siguen pendientes y sin repartidor. ¿Crear los envíos en Yango (todavía sin confirmar)?'
    )
  )
    return;
  btn.disabled = true;
  try {
    msg('Creando ' + ids.length + ' envíos en Yango…');
    const created = (
      await (await api('yango-api/create', { order_ids: ids, service: 'moto' })).json()
    ).results;
    const ready = created.filter(r => r.ok && r.status === 'ready_for_approval');
    const lines = created.map(r =>
      r.ok
        ? '#' +
          r.order_id +
          ': ' +
          (r.price_cents != null ? money(r.price_cents) : 'sin precio') +
          ' (' +
          r.status +
          ')'
        : '#' + r.order_id + ': ERROR ' + r.error
    );
    refreshApiStates();
    if (!ready.length) return msg('Ningún envío quedó listo para confirmar. ' + lines.join(' · '));
    const total = ready.reduce((s, r) => s + (r.price_cents || 0), 0);
    if (
      !confirm(
        'Precios ofrecidos por Yango:\n' +
          lines.join('\n') +
          '\n\nTotal ' +
          money(total) +
          '. ¿CONFIRMAR ' +
          ready.length +
          ' envío(s)? Yango buscará repartidor.'
      )
    )
      return msg('Envíos creados pero NO confirmados. La oferta vence en ~10 min.');
    const acc = (
      await (await api('yango-api/accept', { order_ids: ready.map(r => r.order_id) })).json()
    ).results;
    msg(
      acc
        .map(r => '#' + r.order_id + ': ' + (r.ok ? 'buscando repartidor' : 'ERROR ' + r.error))
        .join(' · ')
    );
    await load();
    refreshApiStates();
  } catch (e) {
    msg(e.message);
  } finally {
    btn.disabled = false;
  }
}

/** Muestra junto a cada pedido importado el estado de su envío por API. */
async function refreshApiStates() {
  const tags = [...document.querySelectorAll('#importedList .api-state')];
  if (!tags.length || !apiStatus?.configured) return;
  try {
    const d = await (
      await api('yango-api/claims?ids=' + encodeURIComponent(tags.map(t => t.dataset.id).join(',')))
    ).json();
    for (const t of tags) {
      const c = d.claims[t.dataset.id];
      t.textContent = c ? 'Yango API: ' + c.text + (c.courier ? ' · ' + c.courier : '') : '';
    }
  } catch {}
}
setInterval(refreshApiStates, 20000);
/**
 * Botón "Importar y preparar" (o Enter en el cuadro de texto):
 *  1. Envía el JSON al servidor y muestra el resumen (importados, errores…).
 *  2. Si era UN solo pedido, lo abre en Yango automáticamente y, si es
 *     elegible, prepara también el formulario.
 *  3. Si era un lote, solo se guarda; cada pedido se consulta desde la lista.
 */
async function importAndOpen() {
  const b = $('importOrders');
  if (b.disabled || consulting) return;
  b.disabled = true;
  $('importResult').textContent = 'Procesando JSON…';
  $('importedList').replaceChildren();
  try {
    const r = await (await api('orders/import', { text: $('importText').value })).json();
    $('importResult').textContent =
      `Importados: ${r.imported} | Actualizados: ${r.updated} | Sin cambios: ${r.duplicates} | Versiones antiguas omitidas: ${r.stale} | Errores: ${r.errors.length}` +
      r.errors
        .map(x => '\nPedido ' + x.index + (x.id ? ' (#' + x.id + ')' : '') + ': ' + x.error)
        .join('') +
      (r.conflicts?.length
        ? '\nIDs de registros manuales no sobrescritos: ' + r.conflicts.join(', ')
        : '');
    await load();
    renderImported(r);
    if (
      r.orderIds.length === 1 &&
      r.errors.length === 0 &&
      r.stale === 0 &&
      r.imported + r.updated + r.duplicates === 1
    ) {
      const order = rows.find(x => x.order_id === r.orderIds[0]);
      if (order) {
        await edit(order);
        const m = JSON.parse(order.metadata);
        $('routeDetail').textContent =
          'Recogida: ' +
          m.from +
          '\nEntrega: ' +
          m.to +
          '\nEstado original: ' +
          order.source_status +
          (order.eligible === 0 ? ' · Solo consulta. ' + (m.reasons || []).join('; ') : '');
        if ($('autoPrepare').checked)
          await consultOrder(order.order_id, 'preview', order.eligible === 1); // flujo anterior
        else await compareOrder(order.order_id, 'moto'); // fase 1: comparar precios
        if (order.eligible === 0)
          $('importResult').textContent +=
            ' · Pedido histórico: cotización solamente. ' + (m.reasons || []).join('; ');
      }
    } else if (r.orderIds.length > 1) {
      $('importResult').textContent +=
        ' · Lote guardado; consulta cada tarifa desde la lista de importación.';
    }
  } catch (e) {
    msg(e.message);
    $('importResult').textContent += ' · ' + e.message;
  } finally {
    b.disabled = false;
  }
}
$('importOrders').onclick = importAndOpen;

/**
 * Pedido por coordenadas o enlace de Google Maps (sin JSON): arma el pedido
 * y usa el mismo camino que "Importar y comparar". El servidor lee las
 * coordenadas (y expande los enlaces cortos de Google Maps).
 */
$('quickImport').onclick = () => {
  const v = id => $(id).value.trim();
  if (!v('quickFrom') || !v('quickTo'))
    return msg('Escribe la ubicación del comercio y la del cliente.');
  if (!v('quickCustomer') || !v('quickPhone'))
    return msg('Faltan el nombre y el teléfono del cliente.');
  const order = {
    id: v('quickId') || 'M-' + new Date().toISOString().replace(/\D/g, '').slice(2, 14),
    storeName: v('quickStore') || 'Pedido manual',
    from_location: v('quickFrom'),
    to_location: v('quickTo'),
    customerName: v('quickCustomer'),
    customerPhone: v('quickPhone'),
    status: 'pending'
  };
  $('importText').value = JSON.stringify(order, null, 2);
  importAndOpen();
};
// Enter importa; Shift+Enter inserta un salto de línea.
$('importText').addEventListener('keydown', e => {
  if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
  e.preventDefault();
  importAndOpen();
});

// ---------------------------------------------------------------------------
// 7. PANEL "PREPARAR DETALLES DEL ENVÍO"
// ---------------------------------------------------------------------------
let detailOrder = null, // pedido cuyo panel de detalles está abierto
  detailSeq = 0; // cambia al cambiar de pedido, para ignorar respuestas viejas
/** Oculta el panel de detalles. */
function clearDetails() {
  detailSeq++;
  detailOrder = null;
  $('detailsPanel').hidden = true;
}
/**
 * Abre el panel para el pedido importado r: carga sus mensajes y las
 * plantillas de su sucursal, y habilita "Reintentar preparación" solo si es elegible.
 */
async function loadDetails(r) {
  clearDetails();
  if (!r.metadata) return;
  const seq = detailSeq;
  detailOrder = r;
  $('detailsPanel').hidden = false;
  for (const k of ['pickup', 'delivery']) {
    $(k + 'Message').value = '';
    $(k + 'Template').value = '';
  }
  $('prepareDetails').disabled = true;
  $('saveDraft').disabled = true;
  $('saveTemplate').disabled = true;
  $('regenerate').disabled = true;
  $('detailsStatus').textContent = 'Cargando instrucciones…';
  try {
    const d = await (await api('details/draft', { order_id: r.order_id })).json();
    if (seq !== detailSeq) return;
    for (const k of ['pickup', 'delivery']) {
      $(k + 'Message').value = d.messages[k];
      $(k + 'Template').value = d.templates[k];
    }
    $('saveDraft').disabled = false;
    $('saveTemplate').disabled = false;
    $('regenerate').disabled = false;
    $('prepareDetails').disabled = !d.eligible || r.final_cents != null;
    $('detailsStatus').textContent = d.eligible
      ? 'Revisa el mensaje antes de preparar.'
      : 'Solo consulta. ' +
        (JSON.parse(r.metadata).reasons || []).join('; ') +
        ' No se preparará otro envío.';
  } catch (e) {
    if (seq === detailSeq) $('detailsStatus').textContent = e.message;
  }
}
/** Botón "Regenerar mensaje": rellena los mensajes a partir de las plantillas. */
function gen() {
  if (!detailOrder) return;
  const r = detailOrder,
    v = {
      sucursal: r.branch || r.order_name,
      cliente: r.customer,
      telefono: r.phone,
      orden: r.order_id
    };
  for (const k of ['pickup', 'delivery'])
    $(k + 'Message').value = $(k + 'Template').value.replace(
      /\{(sucursal|cliente|telefono|orden)\}/g,
      (_, k) => v[k]
    );
}
$('regenerate').onclick = gen;
/** Lee los dos cuadros de recogida/entrega: readPair('Message') o readPair('Template'). */
const readPair = s => ({ pickup: $('pickup' + s).value, delivery: $('delivery' + s).value });
/** Guarda el mensaje del pedido; si template = true, guarda también la plantilla de la sucursal. */
async function saveDetails(template) {
  if (!detailOrder || consulting) return;
  const seq = detailSeq,
    id = detailOrder.order_id;
  try {
    await api('details/save', {
      order_id: id,
      messages: readPair('Message'),
      ...(template ? { templates: readPair('Template') } : {})
    });
    if (seq === detailSeq)
      $('detailsStatus').textContent = template
        ? 'Plantilla guardada para esta sucursal.'
        : 'Mensaje guardado.';
  } catch (e) {
    if (seq === detailSeq) $('detailsStatus').textContent = e.message;
  }
}
$('saveDraft').onclick = () => saveDetails(false);
$('saveTemplate').onclick = () => saveDetails(true);
/**
 * Botón "Reintentar preparación": pide confirmación, vuelve a abrir la ruta y
 * rellena el formulario de Yango con los mensajes editados. No pulsa Pedir.
 */
$('prepareDetails').onclick = async () => {
  if (consulting || !detailOrder) return;
  const r = detailOrder,
    id = r.order_id,
    seq = detailSeq,
    messages = readPair('Message');
  if (!messages.pickup.trim() || !messages.delivery.trim()) return;
  if (
    !confirm(
      'Verifica que el pedido ' +
        id +
        ' sigue sin otro repartidor. Se abrirá la ruta y se preparará el formulario, sin solicitar envío. ¿Continuar?'
    )
  )
    return;
  consulting = true;
  $('prepareDetails').disabled = true;
  try {
    if (!active) toggle();
    msg('Preparando destinatario Yo e instrucciones…');
    const d = await (await api('details/prepare', { order_id: id, messages })).json();
    await load();
    const current = rows.find(x => x.order_id === id);
    if (current && seq === detailSeq) {
      form.elements.quote.value = current.quote_cents == null ? '' : current.quote_cents / 100;
      showQuote(current);
      $('detailsStatus').textContent =
        'Destinatario Yo y ambos mensajes verificados. ' +
        (d.price != null
          ? 'Precio antes de Pedir: ' + money(d.price) + '. '
          : 'No se pudo leer el precio final de preparación. ') +
        (d.typed.pickup !== messages.pickup || d.typed.delivery !== messages.delivery
          ? 'Texto escrito con normalización de caracteres. '
          : '') +
        'Revisa Android antes de confirmar.';
    }
    msg('Detalles preparados. No se solicitó ningún repartidor.');
  } catch (e) {
    msg(e.message);
    if (seq === detailSeq) $('detailsStatus').textContent = e.message;
  } finally {
    consulting = false;
    if (seq === detailSeq) $('prepareDetails').disabled = false;
    refreshScreen();
  }
};
