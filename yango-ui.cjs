'use strict';
/**
 * ============================================================================
 *  LECTURA DE LA PANTALLA DE YANGO Y COTIZACIÓN (yango-ui.cjs)
 * ============================================================================
 *  Cómo "ve" el programa la pantalla del celular:
 *    1. Pide a Android un volcado XML de la interfaz con `uiautomator dump`.
 *       Ese XML lista cada elemento visible (botones, textos) con su texto,
 *       su descripción de accesibilidad y su posición en pantalla (bounds).
 *    2. nodes() convierte el XML en una lista de objetos JavaScript.
 *    3. inspect() busca en esa lista la pantalla de Envíos y sus precios.
 *
 *  openAndQuote() abre una ruta en Yango y devuelve la tarifa de moto SOLO si
 *  la lee dos veces seguidas igual (tarifa "estable") y es de la ruta nueva.
 *
 *  Todos los textos se comparan "plegados" con fold(): sin tildes, en
 *  minúsculas y con espacios simples ("Envíos" → "envios").
 * ============================================================================
 */

// ---------------------------------------------------------------------------
// 1. UTILIDADES DE TEXTO Y XML
// ---------------------------------------------------------------------------

/** Espera ms milisegundos. */
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** Normaliza un texto para comparar: quita tildes, pasa a minúsculas y compacta espacios. */
const fold = s =>
  String(s || '')
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();

/** Decodifica entidades XML (&amp; &#233; …) a sus caracteres reales. */
function unxml(s) {
  return s.replace(/&(#x[\da-f]+|#\d+|amp|quot|apos|lt|gt);/gi, (_, v) => {
    if (v[0] === '#') {
      const n = v[1].toLowerCase() === 'x' ? parseInt(v.slice(2), 16) : Number(v.slice(1));
      return n <= 0x10ffff ? String.fromCodePoint(n) : '';
    }
    return { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>' }[v] || '';
  });
}

/**
 * Convierte el XML de uiautomator en una lista plana de nodos de Yango.
 * Cada nodo tiene sus atributos (text, bounds, resource-id, clickable…),
 * un campo "label" (texto plegado) y una referencia oculta a su nodo "parent".
 * Por defecto solo devuelve los nodos de Yango (com.yandex.yango); con pkg se
 * elige otra app (inDrive, Uber) y con pkg = null se devuelven todos.
 */
function nodes(xml, pkg = 'com.yandex.yango') {
  if (!/<hierarchy\b/.test(xml) || !/<\/hierarchy>/.test(xml))
    throw Error('Android no devolvio una jerarquia completa.');
  const out = [],
    stack = []; // pila de nodos abiertos, para saber quién es el padre de quién
  for (const m of xml.matchAll(/<node\b([^>]+)>|<\/node\s*>/g)) {
    // Etiqueta de cierre </node>: salimos de ese nivel.
    if (m[1] === undefined) {
      stack.pop();
      continue;
    }
    // Leer todos los atributos nombre="valor" de la etiqueta.
    const a = Object.fromEntries(
      [...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map(x => [x[1], unxml(x[2])])
    );
    // label = descripción de accesibilidad o, si no hay, el texto visible.
    const n = { ...a, label: fold(a['content-desc'] || a.text) };
    // "parent" no enumerable: no aparece al serializar, pero se puede recorrer.
    Object.defineProperty(n, 'parent', { value: stack.at(-1) || null });
    // Solo los nodos de la app indicada (por defecto Yango); pkg = null → todos.
    if (!pkg || n.package === pkg) out.push(n);
    // Si la etiqueta no es auto-cerrada (<node ... />), sus hijos vienen después.
    if (!/\/\s*$/.test(m[1])) stack.push(n);
  }
  return out;
}

// ---------------------------------------------------------------------------
// 2. RECONOCIMIENTO DE LA PANTALLA DE ENVÍOS
// ---------------------------------------------------------------------------

/**
 * Extrae un precio "Bs 12,50" de un texto y lo devuelve en CENTAVOS (1250).
 * Devuelve null si no hay precio o está fuera de rango.
 */
function fare(s) {
  const m = s.match(/\bbs\s*(\d+(?:[.,]\d{1,2})?)(?!\d|[.,]\d)/i);
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  return n > 0 && n <= 100000 ? Math.round(n * 100) : null;
}

/**
 * Analiza una captura XML y dice en qué estado está la pantalla:
 *  - tab:     el nodo de la pestaña "Envíos" (para poder tocarla)
 *  - title:   ¿se ve "Enviar un paquete"?
 *  - details: ¿se ve el botón "Ingresar detalles"?
 *  - moto / auto / cargo: precios en centavos (solo si hay UN precio único)
 *  - ready:   true si es la pantalla de cotización de Envíos, sin ventanas encima
 *  - signature: "huella" de la pantalla (textos sin precios ni minutos) para
 *               detectar si la ruta cambió respecto a la pantalla anterior.
 */
// ---------------------------------------------------------------------------
// ANUNCIOS Y VENTANAS PROMOCIONALES (22/12/2026, pendiente de validar en el A72/A26)
// ---------------------------------------------------------------------------
/** Botones con los que se cierra una promoción (texto plegado, exacto). */
const PROMO_CLOSE = [
  'cerrar',
  'close',
  'ahora no',
  'omitir',
  'no, gracias',
  'no gracias',
  'mas tarde'
];
/** Si aparece cualquiera de estas palabras NO es una promoción: no se toca nada. */
const NEVER_CLOSE = [
  'pedir',
  'confirmar',
  'pagar',
  'metodo de pago',
  'sin numero de apartamento',
  'remitente y receptor',
  'destinatario',
  'cancelar pedido',
  'ingresar numero'
];
/**
 * Botón para cerrar un anuncio o promoción, o null. Conservador: solo si hay
 * UN botón de cierre conocido, clicable, y ninguna palabra de confirmación o
 * pago en pantalla (nunca se confunde con "Pedir" ni con un diálogo del pedido).
 * Solo se usa cuando la pantalla esperada NO se reconoce.
 */
function promoClose(a) {
  const word = (label, w) => label === w || label.startsWith(w + ' ') || label.startsWith(w + ',');
  if (a.some(n => NEVER_CLOSE.some(w => word(n.label, w)))) return null;
  const close = a.filter(n => PROMO_CLOSE.includes(n.label) && center(n));
  return close.length === 1 ? close[0] : null;
}

function inspect(xml) {
  const a = nodes(xml),
    tab = a.find(n => n.label === 'envios'),
    title = a.some(n => n.label === 'enviar un paquete'),
    details = a.some(n => n.label === 'ingresar detalles');
  // Nodos cuyo texto empieza por "servicio <nombre>", p. ej. "servicio envios en moto, bs 12".
  const service = label => a.filter(n => n.label.startsWith('servicio ' + label));
  // Si aparecen precios distintos para el mismo servicio, no adivinamos: null.
  const unique = arr => {
    const prices = [...new Set(arr.map(n => fare(n.label)).filter(n => n !== null))];
    return prices.length === 1 ? prices[0] : null;
  };
  const moto = unique(service('envios en moto')),
    auto = unique(service('envios en auto')),
    cargo = unique(service('cargo'));
  // ¿Hay abierta otra pantalla (formulario de remitente/destinatario)?
  const modal = a.some(
    n =>
      n.label === 'remitente y receptor' ||
      n.label === 'destinatario' ||
      n['resource-id']?.endsWith('/delivery_united_summary_order_button')
  );
  const ready = !modal && title && details && !!tab && moto !== null;
  // Direcciones que muestra Yango (texto original, sin el prefijo de accesibilidad
  // "Tu dirección," / "Yendo a," ni el tiempo "• 6 min").
  const original = n => (n ? (n['content-desc'] || n.text || '').trim() : '');
  const clean = s =>
    s
      .replace(/^[^,]*,\s*/, '')
      .replace(/\s*•.*$/, '')
      .replace(/[\s,]+$/, '') || null;
  const from = clean(original(a.find(n => n.label.startsWith('tu direccion,'))));
  const to = clean(original(a.find(n => n.label.startsWith('yendo a,'))));
  return {
    // Botón para cerrar una promoción (solo si no se ve la cotización).
    promo: ready ? null : promoClose(a),
    from,
    to,
    tab,
    title,
    details,
    ready,
    moto,
    auto,
    cargo,
    signature: signatureOf(a)
  };
}

/**
 * "Huella" de una pantalla: todos sus textos, sin precios ni tiempos de espera.
 * Sirve para saber si la ruta mostrada cambió.
 * Los textos con precio ("servicio ... bs7 ...") se descartan enteros; a los
 * demás solo se les quita el tiempo ("yendo a, saturnino saucedo 2795, • 6 min"
 * → "yendo a, saturnino saucedo 2795,"). Así la huella incluye el ORIGEN y el
 * DESTINO (antes el destino se descartaba por contener "min").
 */
function signatureOf(a) {
  return JSON.stringify(
    a
      .map(n => n.label.replace(/(•\s*)?(\d+\s*h\s*)?\d+\s*(min|minutos)\b/g, '').trim())
      .filter(s => s && !/\bbs\s*\d/.test(s))
  );
}

/**
 * Calcula el punto central de un nodo para tocarlo con `input tap`.
 * Devuelve null si el nodo no es clicable, está deshabilitado o tiene
 * coordenadas imposibles (así nunca se toca a ciegas).
 */
function center(n) {
  const m = n?.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  if (!m || n.clickable !== 'true' || n.enabled === 'false') return null;
  const [x, y, X, Y] = m.slice(1).map(Number);
  if (X <= x || Y <= y || X > 10000 || Y > 10000) return null;
  return [String(Math.floor((x + X) / 2)), String(Math.floor((y + Y) / 2))];
}

// ---------------------------------------------------------------------------
// 3. COMUNICACIÓN CON EL CELULAR (vía la función run = ADB)
// ---------------------------------------------------------------------------

/**
 * Pide a Android el XML de la pantalla actual.
 * Método rápido (validado en el A72, Android 14): un solo comando
 * `exec-out uiautomator dump /dev/tty`, que devuelve el XML directamente
 * seguido del texto "UI hierchary dumped to: /dev/tty". Ahorra ~0,7 s por
 * lectura frente al método con archivo (4 comandos ADB).
 * Si la respuesta no trae una jerarquía completa, usa el método con archivo.
 */
async function dumpXml(run) {
  try {
    const out = (await run(['exec-out', 'uiautomator', 'dump', '/dev/tty'])).toString('utf8');
    const start = out.indexOf('<?xml') >= 0 ? out.indexOf('<?xml') : out.indexOf('<hierarchy');
    const end = out.lastIndexOf('</hierarchy>');
    if (start >= 0 && end > start) return out.slice(start, end + '</hierarchy>'.length);
  } catch {}
  return dumpXmlFile(run);
}

/**
 * Método anterior (respaldo): guarda el XML en un archivo temporal del
 * celular, lo lee y lo borra siempre.
 */
async function dumpXmlFile(run) {
  const f = '/data/local/tmp/yango_bridge_ui.xml';
  try {
    await run(['shell', 'rm', '-f', f]);
    const out = await run(['shell', 'uiautomator', 'dump', f]);
    if (/ERROR|Exception/i.test(out.toString()))
      throw Error('UI Automator no pudo leer la pantalla.');
    return (await run(['exec-out', 'cat', f])).toString('utf8');
  } finally {
    try {
      await run(['shell', 'rm', '-f', f]);
    } catch {}
  }
}

/** Atajo: captura la pantalla y la analiza con inspect(). */
async function dump(run) {
  return inspect(await dumpXml(run));
}

/** Paquete de la app que está en primer plano (p. ej. "com.ubercab"), o null si no se sabe. */
async function foregroundPackage(run) {
  try {
    const out = (await run(['shell', 'dumpsys', 'activity', 'activities'])).toString();
    return (
      out.match(
        /(?:topResumedActivity|mResumedActivity)[=:]\s*ActivityRecord\{\S+ u\d+ ([\w.]+)\//
      )?.[1] || null
    );
  } catch {
    return null;
  }
}

/**
 * Lectura de la pantalla ANTES de abrir una ruta.
 * PRIMERO se pregunta qué app está delante (~0,3 s): si NO es Yango, no puede
 * haber una cotización vieja de Yango a la vista y se continúa con un estado
 * "no listo" SIN leer la pantalla. Esto importa porque leer la pantalla de
 * Uber (mapa siempre animado) hace esperar a uiautomator ~23 s antes de
 * rendirse (medido el 16/12/2026: Yango pasó de 42 s a ~13 s tras Uber).
 * Si Yango está delante (o no se sabe), se lee la pantalla; si falla, null.
 */
async function dumpBefore(run) {
  const fg = await foregroundPackage(run);
  if (fg && fg !== 'com.yandex.yango') return { ready: false, signature: null, foreground: fg };
  try {
    return await dump(run);
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// 4. ABRIR UNA RUTA Y LEER LA TARIFA
// ---------------------------------------------------------------------------

/** Tiempo que una tarifa debe mantenerse igual con lecturas rápidas (agente). */
const STABLE_MS = 1500;

/**
 * Abre la ruta (url) en Yango y espera una tarifa de moto confiable.
 * Elige el modo:
 *  - fast: true  → modo RÁPIDO (openAndQuoteFast), sin pulsar Atrás antes.
 *  - por defecto → modo SEGURO (openAndQuoteSafe), el método original.
 */
async function openAndQuote(run, url, quoteShell, opts = {}) {
  return opts.fast
    ? openAndQuoteFast(run, url, quoteShell, opts)
    : openAndQuoteSafe(run, url, quoteShell, opts);
}

/** Envía el enlace a la app de Yango (`am start`). Lanza error si Android lo rechaza. */
async function openLink(run, url, quoteShell) {
  const out = await run([
    'shell',
    `am start -W -a android.intent.action.VIEW -d ${quoteShell(url)} -p com.yandex.yango`
  ]);
  if (/Error:|unable to resolve|Status: timeout/i.test(out.toString()))
    throw Object.assign(Error('Yango no acepto el enlace.'), { status: 422 });
}

/**
 * MODO RÁPIDO.
 * Diferencias con el modo seguro:
 *  - No pulsa Atrás ni vuelve a leer antes de abrir el enlace (ahorra ~5 s).
 *  - Espera inicial y pausas entre lecturas más cortas (cada lectura de
 *    pantalla ya tarda ~2,5 s en el A72, así que funciona como espera).
 * Cómo garantiza que la tarifa es de la ruta NUEVA: la huella de la pantalla
 * (origen + destino) debe ser distinta de la que había antes de abrir el enlace.
 * Si dos lecturas siguen mostrando la misma ruta que antes (porque se cotiza
 * otra vez la misma ruta, o el enlace no se aplicó), no puede demostrarlo y
 * repite la cotización con el modo seguro.
 */
async function openAndQuoteFast(
  run,
  url,
  quoteShell,
  { pause = sleep, initialWait = 800, readPause = 300 } = {}
) {
  const timer = createTimer();
  let reads = 0,
    tapped = false,
    promos = 0; // anuncios cerrados
  const before = await dumpBefore(run);
  // Sin lectura previa no se puede comparar: usar directamente el modo seguro.
  if (!before) return openAndQuoteSafe(run, url, quoteShell, { pause });
  timer.mark('leer pantalla previa');
  await openLink(run, url, quoteShell);
  timer.mark('abrir enlace');
  await pause(initialWait);
  timer.mark('espera inicial');

  let previous = null,
    last = null,
    sameAsBefore = 0; // lecturas listas que muestran la MISMA ruta que antes
  const measures = () => ({
    timings: timer.done('lecturas hasta tarifa estable'),
    tabTapped: tapped,
    reads,
    mode: 'rapido'
  });
  // Con Delivery Agent (run.fastReads) las lecturas tardan ~0,3 s en vez de
  // ~3 s: se permiten más lecturas y la tarifa debe mantenerse 1,5 s igual.
  const fastReads = !!run.fastReads;
  const maxReads = fastReads ? 18 : 6;
  let stableSince = 0; // desde cuándo se ve la misma tarifa y ruta
  for (let i = 0; i < maxReads; i++) {
    try {
      reads++;
      last = await dump(run);
    } catch (e) {
      if (e.code === 'INTERFERENCIA') throw e; // uso manual: no reintentar
      previous = null;
      await pause(readPause);
      continue;
    }
    // Aún no se ve la cotización: tocar la pestaña Envíos (una vez) y seguir.
    if (!last.ready) {
      previous = null;
      // Un anuncio tapa la pantalla: cerrarlo (máx. 2 veces) y seguir.
      if (last.promo && promos < 2) {
        promos++;
        await run(['shell', 'input', 'tap', ...center(last.promo)]);
        timer.mark('cerrar anuncio');
        await pause(readPause);
        continue;
      }
      const p = center(last.tab);
      if (p && !tapped) {
        await run(['shell', 'input', 'tap', ...p]);
        tapped = true;
      }
      await pause(readPause);
      continue;
    }
    // Misma ruta que antes de abrir: puede que el enlace aún no se aplicó.
    if (before.ready && last.signature === before.signature) {
      previous = null;
      if (++sameAsBefore >= 2) break;
      await pause(readPause);
      continue;
    }
    // Dos lecturas seguidas iguales de la ruta nueva: tarifa estable.
    const same = previous && previous.moto === last.moto && previous.signature === last.signature;
    if (!same) stableSince = Date.now();
    if (same && (!fastReads || Date.now() - stableSince >= STABLE_MS)) {
      return {
        opened: true,
        category: 'Envíos',
        quote: {
          moto: last.moto,
          auto: last.auto === previous.auto ? last.auto : null,
          cargo: last.cargo === previous.cargo ? last.cargo : null,
          at: new Date().toISOString(),
          // Direcciones que Yango interpretó (para que el operador las verifique).
          route: { from: last.from, to: last.to }
        },
        warning: null,
        ...measures()
      };
    }
    previous = last;
    await pause(readPause);
  }

  // No se pudo demostrar que la ruta sea nueva: repetir con el modo seguro.
  if (sameAsBefore >= 2) {
    const first = timer.done('intento rapido');
    const safe = await openAndQuoteSafe(run, url, quoteShell, { pause });
    return {
      ...safe,
      mode: 'rapido->seguro',
      reads: reads + safe.reads,
      tabTapped: tapped || safe.tabTapped,
      timings: {
        'intento rapido': first.total,
        ...safe.timings,
        total: first.total + safe.timings.total
      }
    };
  }
  return {
    opened: true,
    category: last?.ready ? 'Envíos' : null,
    quote: null,
    warning:
      'Ruta abierta, pero no se pudo verificar una tarifa nueva y estable. Revisa el mapa y vuelve a consultar. No se guardo una cotizacion automatica.',
    ...measures()
  };
}

/**
 * MODO SEGURO (método original, validado en el A72).
 *
 * Pasos:
 *  1. Mira cómo está la pantalla ANTES ("before").
 *  2. Si ya hay una cotización abierta, pulsa Atrás una vez para cerrarla
 *     (solo desde esa pantalla, nunca desde pago o confirmación).
 *  3. Abre el enlace con `am start` dirigido a la app de Yango.
 *  4. Hasta 6 lecturas de pantalla:
 *     - si no está la pantalla de Envíos lista, toca la pestaña "Envíos" (una vez);
 *     - descarta lecturas idénticas a la ruta vieja;
 *     - acepta la tarifa cuando dos lecturas seguidas coinciden.
 *  5. Si no lo logra, devuelve quote: null con una advertencia.
 *
 * Parámetros:
 *  - run:         función que ejecuta un comando ADB (inyectada para poder simularla en pruebas)
 *  - quoteShell:  función que escapa un texto para la shell de Android
 *  - pause:       función de espera (en pruebas se reemplaza para ir rápido)
 *  - initialWait: milisegundos de espera tras abrir el enlace (2300 = valor validado en el A72)
 *
 * Además del resultado, devuelve datos de medición:
 *  - timings:   milisegundos de cada etapa (ver createTimer)
 *  - tabTapped: true si hubo que tocar la pestaña "Envíos" (si el enlace ya
 *               abre Envíos directamente, será false)
 *  - reads:     cuántas lecturas de pantalla hicieron falta tras abrir
 */
async function openAndQuoteSafe(run, url, quoteShell, { pause = sleep, initialWait = 2300 } = {}) {
  const timer = createTimer();
  let reads = 0;
  let promos = 0; // anuncios cerrados
  // --- Paso 1 y 2: estado previo y limpieza de una cotización anterior.
  const before = await dumpBefore(run);
  let cleared = false;
  timer.mark('leer pantalla previa');
  // Only navigate back from the verified package quote screen, never from payment or confirmation.
  if (before?.ready) {
    try {
      await run(['shell', 'input', 'keyevent', '4']); // 4 = tecla Atrás de Android
      await pause(700);
      const x = await dump(run);
      cleared = !x.title && !x.details;
    } catch {}
    timer.mark('cerrar cotizacion anterior');
  }

  // --- Paso 3: abrir el enlace en Yango.
  await openLink(run, url, quoteShell);
  timer.mark('abrir enlace');
  await pause(initialWait); // dar tiempo a que cargue el mapa y las tarifas
  timer.mark('espera inicial');

  // --- Paso 4: lecturas repetidas hasta tener una tarifa estable.
  let previous = null, // lectura anterior válida (para comparar)
    last = null, // lectura más reciente
    tapped = false; // ¿ya tocamos la pestaña Envíos?
  // Datos de medición que acompañan a cualquier resultado.
  const measures = () => ({
    timings: timer.done('lecturas hasta tarifa estable'),
    tabTapped: tapped,
    reads,
    mode: 'seguro'
  });
  // Con Delivery Agent (run.fastReads) las lecturas tardan ~0,3 s en vez de
  // ~3 s: se permiten más lecturas y la tarifa debe mantenerse 1,5 s igual.
  const fastReads = !!run.fastReads;
  const maxReads = fastReads ? 18 : 6;
  let stableSince = 0; // desde cuándo se ve la misma tarifa y ruta
  for (let i = 0; i < maxReads; i++) {
    try {
      reads++;
      last = await dump(run);
    } catch (e) {
      if (e.code === 'INTERFERENCIA') throw e; // uso manual: no reintentar
      previous = null;
      await pause(650);
      continue;
    }
    // Aún no se ve la cotización: tocar la pestaña Envíos (solo una vez) y esperar.
    if (!last.ready) {
      previous = null;
      // Un anuncio tapa la pantalla: cerrarlo (máx. 2 veces) y seguir.
      if (last.promo && promos < 2) {
        promos++;
        await run(['shell', 'input', 'tap', ...center(last.promo)]);
        await pause(900);
        continue;
      }
      const p = center(last.tab);
      if (p && !tapped) {
        await run(['shell', 'input', 'tap', ...p]);
        tapped = true;
      }
      await pause(900);
      continue;
    }
    // ¿Es realmente la ruta nueva? Si la pantalla es igual a la de antes y no se
    // pudo cerrar la anterior, podría ser la cotización vieja: se descarta.
    // Refuse an unchanged old route unless the previous quote screen was cleared first.
    const fresh = !!before && (!before.ready || cleared || before.signature !== last.signature);
    if (!fresh) {
      previous = null;
      await pause(900);
      continue;
    }
    // Dos lecturas seguidas iguales: la tarifa es estable y se acepta.
    const same = previous && previous.moto === last.moto && previous.signature === last.signature;
    if (!same) stableSince = Date.now();
    if (same && (!fastReads || Date.now() - stableSince >= STABLE_MS)) {
      return {
        opened: true,
        category: 'Envíos',
        quote: {
          moto: last.moto,
          // Auto y cargo solo se guardan si también coinciden en ambas lecturas.
          auto: last.auto === previous.auto ? last.auto : null,
          cargo: last.cargo === previous.cargo ? last.cargo : null,
          at: new Date().toISOString(),
          // Direcciones que Yango interpretó (para que el operador las verifique).
          route: { from: last.from, to: last.to }
        },
        warning: null,
        ...measures()
      };
    }
    previous = last;
    await pause(900);
  }

  // --- Paso 5: no se pudo confirmar una tarifa.
  return {
    opened: true,
    category: last?.ready ? 'Envíos' : null,
    quote: null,
    warning:
      'Ruta abierta, pero no se pudo verificar una tarifa nueva y estable. Revisa el mapa y vuelve a consultar. No se guardo una cotizacion automatica.',
    ...measures()
  };
}

// ---------------------------------------------------------------------------
// 5. MEDICIÓN DE TIEMPOS
// ---------------------------------------------------------------------------

/**
 * Cronómetro por etapas. Uso:
 *   const t = createTimer();  ...  t.mark('abrir enlace');  ...  t.done('fin')
 * done() devuelve { 'abrir enlace': 812, ..., total: 5230 } en milisegundos.
 */
function createTimer() {
  const start = Date.now();
  let last = start;
  const stages = {};
  return {
    mark(name) {
      const now = Date.now();
      stages[name] = (stages[name] || 0) + (now - last);
      last = now;
    },
    done(name) {
      if (name) this.mark(name);
      return { ...stages, total: Date.now() - start };
    }
  };
}

module.exports = {
  promoClose,
  inspect,
  center,
  openAndQuote,
  openAndQuoteFast,
  openAndQuoteSafe,
  dumpXml,
  nodes,
  fold,
  fare,
  createTimer,
  signatureOf,
  foregroundPackage
};
