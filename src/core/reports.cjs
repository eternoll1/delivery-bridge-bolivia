'use strict';
/**
 * ============================================================================
 *  REPORTES, BITÁCORA Y RESPALDOS (reports.cjs)
 * ============================================================================
 *  - installAudit(): crea la "bitácora" (tabla report_events). Unos triggers
 *                    de SQLite anotan automáticamente cada alta, cambio o
 *                    borrado en las tablas principales, con el antes y el después.
 *  - period() / buildReport(): arman el cierre de un rango de fechas.
 *  - csv():          exporta el cierre a CSV compatible con Excel.
 *  - backup():       copia consistente de toda la base SQLite.
 *
 *  Todas las fechas de reportes se interpretan en hora de Bolivia (America/La_Paz).
 *  Los importes están en CENTAVOS en la base; aquí se pasan a Bs con 2 decimales.
 * ============================================================================
 */
const fs = require('node:fs');
const path = require('node:path');

// ---------------------------------------------------------------------------
// 1. FECHAS Y PERIODOS (hora de Bolivia)
// ---------------------------------------------------------------------------

const zone = 'America/La_Paz';

/** Devuelve el día "AAAA-MM-DD" en Bolivia para una fecha ISO (por defecto, ahora). */
function day(iso = new Date()) {
  const d = new Date(iso);
  if (!Number.isFinite(+d)) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: zone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).formatToParts(d);
  const get = k => parts.find(p => p.type === k).value;
  return `${get('year')}-${get('month')}-${get('day')}`;
}

/** ¿Es "AAAA-MM-DD" una fecha real? (rechaza cosas como 2026-02-31). */
function validDay(s) {
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(s) &&
    Number.isFinite(Date.parse(s + 'T00:00:00Z')) &&
    new Date(s + 'T00:00:00Z').toISOString().slice(0, 10) === s
  );
}

/**
 * Lee el periodo pedido en la URL (?from=&to=&basis=).
 *  - from / to: días en Bolivia; vacío = sin límite.
 *  - basis: "registered" (fecha en que se registró el pedido) o
 *           "activity" (pedidos con algún movimiento en el periodo).
 */
function period(query) {
  const from = query.get('from') || '',
    to = query.get('to') || '',
    basis = query.get('basis') || 'registered';
  if (
    (from && !validDay(from)) ||
    (to && !validDay(to)) ||
    (from && to && from > to) ||
    !['registered', 'activity'].includes(basis)
  )
    throw Object.assign(Error('Rango de fechas invalido.'), { status: 400 });
  return { from, to, basis, timezone: zone };
}

/** ¿La fecha cae dentro del periodo p? (comparando días de Bolivia como texto). */
function within(date, p) {
  const d = day(date);
  return !!d && (!p.from || d >= p.from) && (!p.to || d <= p.to);
}

/** Convierte un texto JSON guardado en la base a objeto (o null si está vacío). */
const parse = v => (v ? JSON.parse(v) : null);

// ---------------------------------------------------------------------------
// 2. BITÁCORA AUTOMÁTICA (triggers de SQLite)
// ---------------------------------------------------------------------------

/** Tablas vigiladas por la bitácora y las columnas que se copian en cada evento. */
const columns = {
  shipments: [
    'id',
    'order_id',
    'order_name',
    'customer',
    'phone',
    'branch',
    'distance_m',
    'quote_cents',
    'final_cents',
    'payment',
    'status',
    'notes',
    'created_at',
    'updated_at'
  ],
  imported_orders: ['order_id', 'source_status', 'eligible', 'metadata'],
  live_quotes: ['order_id', 'route_url', 'data'],
  detail_drafts_v24: ['order_id', 'pickup', 'delivery']
};

/** Genera SQL "json_object('col', PREFIJO.col, ...)" para guardar una fila como JSON. */
const object = (keys, prefix) =>
  'json_object(' + keys.map(k => `'${k}',${prefix}.${k}`).join(',') + ')';

/**
 * Crea (si no existen) la tabla report_events y los triggers de la bitácora.
 * Por cada tabla vigilada hay 3 triggers: insert, update y delete.
 * La primera vez guarda además una "línea base" (baseline) con el estado de
 * todos los registros existentes, porque los cambios anteriores no se conocen.
 */
function installAudit(db) {
  db.exec(
    `CREATE TABLE IF NOT EXISTS report_events (id INTEGER PRIMARY KEY, at TEXT NOT NULL, order_id TEXT NOT NULL, entity TEXT NOT NULL, action TEXT NOT NULL, before_json TEXT, after_json TEXT); CREATE INDEX IF NOT EXISTS report_events_order ON report_events(order_id,at); CREATE INDEX IF NOT EXISTS report_events_at ON report_events(at); CREATE TABLE IF NOT EXISTS report_config(key TEXT PRIMARY KEY,value TEXT NOT NULL);`
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    // Triggers: [evento, valor "antes", valor "después", fila de la que sale el order_id]
    for (const [table, keys] of Object.entries(columns)) {
      const old = object(keys, 'OLD'),
        next = object(keys, 'NEW');
      for (const [event, b, a, ref] of [
        ['INSERT', 'NULL', next, 'NEW'],
        ['UPDATE', old, next, 'NEW'],
        ['DELETE', old, 'NULL', 'OLD']
      ]) {
        db.exec(
          `CREATE TRIGGER IF NOT EXISTS reports_${table}_${event.toLowerCase()} AFTER ${event} ON ${table} BEGIN INSERT INTO report_events(at,order_id,entity,action,before_json,after_json) VALUES(strftime('%Y-%m-%dT%H:%M:%fZ','now'),${ref}.order_id,'${table}','${event.toLowerCase()}',${b},${a}); END;`
        );
      }
    }
    // Línea base: solo la primera vez que arranca esta versión.
    if (!db.prepare("SELECT 1 FROM report_config WHERE key='baseline'").get()) {
      for (const [table, keys] of Object.entries(columns)) {
        db.exec(
          `INSERT INTO report_events(at,order_id,entity,action,after_json) SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now'),t.order_id,'${table}','baseline',${object(keys, 't')} FROM ${table} t;`
        );
      }
      db.prepare('INSERT INTO report_config VALUES(?,?)').run('baseline', new Date().toISOString());
    }
    db.exec('COMMIT');
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}

// ---------------------------------------------------------------------------
// 3. CIERRE DE UN PERIODO
// ---------------------------------------------------------------------------

/**
 * Arma el reporte del periodo p:
 *  - records: pedidos del periodo (por fecha de registro o por actividad)
 *  - events:  movimientos de la bitácora de esos pedidos dentro del periodo
 *  - summary: totales (registros, cotizados, costo final, distancia…)
 * Nota: los datos son los valores ACTUALES, no un cierre contable congelado.
 */
function buildReport(db, p) {
  // Eventos de la bitácora dentro del periodo.
  const events = db
    .prepare('SELECT * FROM report_events ORDER BY id')
    .all()
    .filter(e => within(e.at, p));
  const active = new Set(events.map(e => e.order_id));
  // Todos los pedidos con sus datos relacionados (importación, cotización, mensajes).
  const all = db
    .prepare(
      `SELECT s.*,i.source_status,i.eligible,i.metadata,q.route_url,q.data AS live_quote,d.pickup,d.delivery FROM shipments s LEFT JOIN imported_orders i ON s.order_id=i.order_id LEFT JOIN live_quotes q ON s.order_id=q.order_id LEFT JOIN detail_drafts_v24 d ON s.order_id=d.order_id ORDER BY s.id DESC`
    )
    .all();
  // Filtrar según el tipo de periodo elegido.
  // Última elección de proveedor de cada pedido (tabla de quotes.cjs, v0.4.1).
  // Si la tabla aún no existe (bases o pruebas antiguas), no hay elecciones.
  const choices = {};
  if (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='provider_choices'").get()
  )
    for (const c of db.prepare('SELECT * FROM provider_choices ORDER BY id').all())
      choices[c.order_id] = c;
  const rows = all
    .filter(r => (p.basis === 'activity' ? active.has(r.order_id) : within(r.created_at, p)))
    .map(r => ({
      ...r,
      metadata: parse(r.metadata),
      live_quote: parse(r.live_quote),
      choice: choices[r.order_id]
        ? { ...choices[r.order_id], options: parse(choices[r.order_id].options) }
        : null
    }));
  const ids = new Set(rows.map(r => r.order_id));
  const selectedEvents = events
    .filter(e => ids.has(e.order_id))
    .map(e => ({ ...e, before_json: parse(e.before_json), after_json: parse(e.after_json) }));
  // Registro de operaciones y precios (operations.cjs) de los pedidos del periodo.
  const ops = db
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='operations'")
    .get()
    ? db
        .prepare('SELECT * FROM operations ORDER BY id')
        .all()
        .filter(o => ids.has(o.order_id) && within(o.at, p))
    : [];
  const finals = rows.filter(r => r.final_cents !== null);
  return {
    period: p,
    generated_at: new Date().toISOString(),
    baseline_at: db.prepare("SELECT value FROM report_config WHERE key='baseline'").get()?.value,
    summary: {
      records: rows.length,
      consult_only: rows.filter(r => r.eligible === 0).length,
      quoted: rows.filter(r => r.quote_cents !== null).length,
      final_count: finals.length,
      final_cents: finals.reduce((s, r) => s + r.final_cents, 0),
      distance_m: rows.reduce((s, r) => s + (r.distance_m || 0), 0),
      events: selectedEvents.length,
      operations: ops.length
    },
    records: rows,
    events: selectedEvents,
    operations: ops
  };
}

// ---------------------------------------------------------------------------
// 4. EXPORTACIÓN CSV (Excel)
// ---------------------------------------------------------------------------

/**
 * Prepara una celda de CSV: la encierra entre comillas y, si empieza por
 * = + - @ (que Excel interpretaría como fórmula), le antepone un apóstrofo.
 * Esto evita la "inyección de fórmulas" al abrir el archivo en Excel.
 */
const csvCell = v => {
  let s = String(v ?? '');
  if (/^\s*[=+\-@\t\r\n]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
};

/** Centavos → texto en Bs con 2 decimales ("" si no hay valor). */
const amount = v => (v == null ? '' : (v / 100).toFixed(2));

/** Genera el CSV del reporte (separador ";" y BOM UTF-8 para que Excel lea las tildes). */
function csv(report) {
  const head = [
    'Orden',
    'Pedido',
    'Cliente',
    'Telefono',
    'Sucursal',
    'Proveedor',
    'Referencia proveedor',
    'Ciudad',
    'Origen',
    'Destino',
    'Lat origen',
    'Lon origen',
    'Lat destino',
    'Lon destino',
    'Distancia km',
    'Cotizacion Bs',
    'Moto Bs',
    'Auto Bs',
    'Cargo desde Bs',
    'Fecha cotizacion UTC',
    'Precio antes de Pedir Bs',
    'Fecha precio antes de Pedir UTC',
    'Costo final registrado Bs',
    'Pago registrado Yango',
    'Estado Yango',
    'Estado original',
    'Solo consulta',
    'Pago original',
    'Costo original',
    'Moneda original',
    'Observaciones',
    'Mensaje recogida',
    'Mensaje entrega',
    'Fecha original UTC',
    'Actualizacion original UTC',
    'Registro UTC',
    'Dia registro Bolivia',
    'Actualizado UTC',
    'Ruta',
    // Elección del operador (al final, para no mover las columnas anteriores).
    'Proveedor elegido',
    'Servicio elegido',
    'Precio elegido Bs',
    'Mejor opcion moto',
    'Mejor precio moto Bs',
    'Fecha eleccion UTC'
  ];
  // Una fila por pedido, en el mismo orden que los encabezados.
  const rows = report.records.map(r => {
    const m = r.metadata || {},
      q = r.live_quote || {};
    return [
      r.order_id,
      r.order_name,
      r.customer,
      r.phone,
      r.branch,
      m.provider,
      m.providerId,
      m.city,
      m.from,
      m.to,
      ...(m.coords || ['', '', '', '']),
      r.distance_m == null ? '' : r.distance_m / 1000,
      amount(r.quote_cents),
      amount(q.moto),
      amount(q.auto),
      amount(q.cargo),
      q.at,
      amount(q.preRequest),
      q.preRequestAt,
      amount(r.final_cents),
      r.payment,
      r.eligible === 0 ? '' : r.status,
      r.source_status,
      r.eligible === 0 ? 'Si' : 'No',
      m.originalPayment,
      m.base,
      m.currency,
      r.notes,
      r.pickup,
      r.delivery,
      m.created,
      m.sourceUpdated,
      r.created_at,
      day(r.created_at),
      r.updated_at,
      m.url || r.route_url,
      r.choice?.provider,
      r.choice?.service,
      amount(r.choice?.price_cents),
      r.choice?.best_provider,
      amount(r.choice?.best_cents),
      r.choice?.chosen_at
    ];
  });
  return '﻿' + [head, ...rows].map(r => r.map(csvCell).join(';')).join('\r\n');
}

// ---------------------------------------------------------------------------
// 5. RESPALDOS
// ---------------------------------------------------------------------------

/**
 * Copia toda la base a la carpeta dir usando "VACUUM INTO" (copia consistente
 * aunque el servidor esté funcionando).
 *  - automatic = true: un archivo por día (delivery-diario-AAAA-MM-DD.sqlite);
 *                      si ya existe el de hoy, no hace nada.
 *  - automatic = false: respaldo manual con fecha, hora y sufijo aleatorio.
 * Escribe primero a un archivo temporal y luego lo renombra, para que nunca
 * quede un respaldo a medias con el nombre definitivo.
 */
function backup(db, dir, automatic = false) {
  fs.mkdirSync(dir, { recursive: true });
  const stamp = day();
  const file = path.join(
    dir,
    automatic
      ? `delivery-diario-${stamp}.sqlite`
      : `delivery-manual-${new Date().toISOString().replace(/[:.]/g, '-')}-${require('node:crypto').randomBytes(3).toString('hex')}.sqlite`
  );
  if (automatic && fs.existsSync(file)) return { file: path.basename(file), created: false };
  const tmp = file + '.tmp-' + require('node:crypto').randomBytes(4).toString('hex');
  try {
    db.prepare('VACUUM INTO ?').run(tmp);
    fs.renameSync(tmp, file);
  } finally {
    if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
  }
  return { file: path.basename(file), created: true };
}

module.exports = { day, period, installAudit, buildReport, csv, backup };
