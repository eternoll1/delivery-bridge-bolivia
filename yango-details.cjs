'use strict';
/**
 * ============================================================================
 *  PREPARACIÓN DEL FORMULARIO DE ENVÍO EN YANGO (yango-details.cjs)
 * ============================================================================
 *  Automatiza en el celular los pasos posteriores a la cotización, hasta
 *  dejar el formulario listo para que una PERSONA pulse "Pedir":
 *
 *    1. Abrir la ruta y obtener una tarifa estable   (openAndQuote, de yango-ui.cjs)
 *    2. Tocar la tarifa "Envíos en moto"
 *    3. Tocar "Ingresar detalles"
 *    4. En "Destinatario", elegir "Yo" y pulsar "Siguiente"
 *    5. Escribir el mensaje de RECOGIDA y comprobar que quedó bien escrito
 *    6. Escribir el mensaje de ENTREGA y comprobar que quedó bien escrito
 *    7. Leer el precio del botón "Pedir" (prepareDetails NO lo pulsa)
 *    8. requestOrder(): pulsar "Pedir" SOLO tras la confirmación explícita del
 *       operador en el panel, con el mismo precio que confirmó.
 *
 *  Regla de seguridad en todo el archivo: si algo no se reconoce con certeza,
 *  se lanza un error y se deja el resto al operador ("fallar cerrado").
 *
 *  Los elementos de pantalla se identifican por su resource-id de Yango
 *  (p. ej. com.yandex.yango:id/delivery_united_summary_order_button) y por
 *  su texto plegado (sin tildes, en minúsculas; ver fold() en yango-ui.cjs).
 * ============================================================================
 */
const {
  nodes,
  fare,
  center,
  inspect,
  dumpXml,
  openAndQuote,
  fold,
  createTimer,
  promoClose
} = require('./yango-ui.cjs');

// ---------------------------------------------------------------------------
// 1. PEQUEÑAS UTILIDADES PARA TRABAJAR CON NODOS DE PANTALLA
// ---------------------------------------------------------------------------

/** Espera ms milisegundos. */
const sleep = ms => new Promise(r => setTimeout(r, ms));
/** Caracteres por cada `input text` (con textos largos algunos teclados pierden letras). */
const TYPE_CHUNK = 40;
/** ¿El nodo n tiene el resource-id "com.yandex.yango:id/<id>"? */
const rid = (n, id) => n['resource-id'] === 'com.yandex.yango:id/' + id;
/** Devuelve el único elemento de la lista, o null si hay 0 o más de 1 (evita ambigüedades). */
const only = a => (a.length === 1 ? a[0] : null);
/** Rectángulo del nodo en pantalla: [izquierda, arriba, derecha, abajo] en píxeles. */
const rect = n => {
  const m = n?.bounds?.match(/^\[(\d+),(\d+)\]\[(\d+),(\d+)\]$/);
  return m ? m.slice(1).map(Number) : null;
};
/** Coordenada vertical superior del nodo (NaN si no tiene posición). */
const y = n => rect(n)?.[1] ?? NaN;
/** Busca hacia arriba en el árbol el primer contenedor con ese resource-id. */
const ancestor = (n, id) => {
  for (let p = n?.parent; p; p = p.parent) if (rid(p, id)) return p;
  return null;
};
/** ¿El rectángulo r está completamente dentro del rectángulo b (y tiene tamaño)? */
const inside = (r, b) =>
  r &&
  b &&
  r[0] >= b[0] &&
  r[1] >= b[1] &&
  r[2] <= b[2] &&
  r[3] <= b[3] &&
  r[3] > r[1] &&
  r[2] > r[0];

// ---------------------------------------------------------------------------
// 2. RECONOCIMIENTO DE PANTALLAS
// ---------------------------------------------------------------------------

/**
 * Analiza el formulario "Remitente y receptor" de Yango.
 * Devuelve:
 *  - ready:      ¿se reconoce el formulario?
 *  - recipient:  la fila "Destinatario"; me = true si dice "Destinatario Yo"
 *  - pickup / delivery: campo de texto del comentario de recogida / entrega
 *                (solo si es visible y está por encima del botón Pedir)
 *  - pickupActivate / deliveryActivate: la etiqueta que hay que tocar para
 *                desplegar el campo, cuando todavía está plegado
 *  - scroll:     el contenedor desplazable del formulario
 *  - button / price: el botón "Pedir" y el precio que muestra (en centavos)
 */
function form(a) {
  const title = a.some(n => n.label === 'remitente y receptor' && rid(n, 'top'));
  const scroll = only(
    a.filter(n => rid(n, 'delivery_united_summary_scroll') && n.scrollable === 'true')
  );
  const recycler = only(a.filter(n => rid(n, 'delivery_points_recycler')));
  // Encabezados de las dos secciones del formulario.
  const pickup = only(
    a.filter(n => n.label === 'ubicacion de recoleccion' && rid(n, 'delivery_point_title_extended'))
  );
  const drop = only(
    a.filter(n => n.label === 'destino de la entrega' && rid(n, 'delivery_point_title_extended'))
  );
  const recipient = only(
    a.filter(n => rid(n, 'contact_group_extended') && n.label.startsWith('destinatario'))
  );
  const button = only(
    a.filter(n => rid(n, 'delivery_united_summary_order_button') && n.label.startsWith('pedir'))
  );
  // Todos los campos de texto y todas las etiquetas "Detalles y fotos de la dirección".
  const inputs = a.filter(
    n => rid(n, 'component_list_item_input') && n.class === 'android.widget.EditText'
  );
  const labels = a.filter(
    n => rid(n, 'component_list_item_title') && n.label === 'detalles y fotos de la direccion'
  );

  /**
   * Encuentra el campo de comentario de UNA sección (recogida o entrega).
   * start = encabezado de la sección; end = encabezado de la siguiente (o null).
   * Primero intenta por contenedores (ancestros); si no los hay, por posición vertical.
   */
  const section = (start, end) => {
    if (!start) return {};
    const group = ancestor(start, 'delivery_point_content_extended');
    // La etiqueta "Detalles y fotos..." que pertenece a esta sección.
    const lab = only(
      labels.filter(n =>
        group
          ? ancestor(n, 'delivery_point_content_extended') === group
          : y(n) > y(start) && (!end || y(n) < y(end))
      )
    );
    if (!lab) return {};
    const comment = ancestor(lab, 'delivery_point_comment_extended');
    const b = rect(scroll || recycler),
      l = rect(lab),
      p = rect(button);
    // Visible = por encima del botón Pedir y dentro del área desplazable.
    const visible = r => r && p && r[3] <= p[1] && (!b || inside(r, b));
    // El campo de texto: dentro del mismo contenedor de comentario, o justo
    // debajo de la etiqueta (máx. 80 px) si no hay contenedor.
    const input = only(
      inputs.filter(n => {
        const r = rect(n);
        return (
          visible(r) &&
          l &&
          (comment
            ? ancestor(n, 'delivery_point_comment_extended') === comment
            : r[1] >= l[3] && r[1] - l[3] <= 80 && (!end || r[3] <= y(end)))
        );
      })
    );
    // Si el campo aún no existe (plegado), la etiqueta visible sirve para activarlo.
    const activate =
      comment && group && visible(l) && l[3] - l[1] >= 18 && inside(l, rect(comment)) ? lab : null;
    return { input, activate };
  };

  const pick = section(pickup, drop),
    del = section(drop, null);
  return {
    ready: !!(title && button && (scroll || recycler || pickup || drop)),
    recipient,
    pickup: pick.input || null,
    delivery: del.input || null,
    pickupActivate: pick.activate,
    deliveryActivate: del.activate,
    scroll: scroll || recycler,
    button,
    price: button ? fare(button.label) : null,
    me: recipient?.label === 'destinatarioyo' || recipient?.label === 'destinatario yo'
  };
}

/**
 * Reconoce el selector nativo "Destinatario" (opciones "Yo" y "No compartir").
 * Devuelve el nodo "Yo" si el selector está en primer plano, o null.
 * Se exige que los tres textos existan y estén en el orden vertical esperado,
 * porque el XML puede incluir también el formulario que queda detrás.
 */
// The native contact sheet can expose the underlying summary in the same XML.
// Recognize the foreground selector by its three exact text labels and layout.
function recipientChoice(a) {
  const textNode = label =>
    only(
      a.filter(
        n =>
          fold(n.text) === label &&
          rid(n, 'top') &&
          n.class === 'android.widget.TextView' &&
          rect(n)
      )
    );
  const title = textNode('destinatario'),
    me = textNode('yo'),
    skip = textNode('no compartir');
  if (!title || !me || !skip) return null;
  const t = rect(title),
    m = rect(me),
    s = rect(skip);
  // Título arriba, luego "Yo", luego "No compartir", alineados a la izquierda.
  if (!(t[3] < m[1] && m[3] < s[1] && m[2] > m[0] && m[3] > m[1] && m[0] === s[0])) return null;
  return me;
}

/**
 * Busca el botón "Siguiente" del selector Destinatario (debajo de "No compartir").
 * Solo se acepta mientras el selector está reconocido en primer plano.
 */
// Only accept Siguiente while the foreground contact selector is recognized.
// Some builds expose the button as a non-clickable child of its native row.
function recipientNext(a) {
  const me = recipientChoice(a);
  if (!me) return null;
  const skip = only(a.filter(n => fold(n.text) === 'no compartir' && rid(n, 'top')));
  const candidates = a.filter(
    n =>
      [fold(n.text), fold(n['content-desc'])].includes('siguiente') &&
      n.enabled !== 'false' &&
      rect(n) &&
      y(n) > rect(skip)[3] &&
      center({ ...n, clickable: 'true' })
  );
  if (!candidates.length) return null;
  // Prefer a clickable container when the exact label is repeated by its child.
  const clickable = candidates.filter(n => n.clickable === 'true');
  return only(clickable.length ? clickable : candidates);
}

// ---------------------------------------------------------------------------
// 3. TEXTOS: MENSAJES, PLANTILLAS Y TECLADO
// ---------------------------------------------------------------------------

/**
 * Adapta un mensaje para escribirlo con `adb shell input text`.
 * Ese comando solo admite ASCII básico: se quitan tildes, se compactan espacios
 * y se rechaza el texto si queda algún carácter no compatible o un "%".
 */
function textForAdb(text) {
  const s = text
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s || s.length > 700 || !/^[\x20-\x7e]+$/.test(s) || s.includes('%'))
    throw Error(
      'Texto no compatible con el teclado ADB. Edita el mensaje o ingresalo manualmente.'
    );
  return s;
}

/**
 * Rellena una plantilla de mensaje. Variables admitidas:
 * {sucursal}, {cliente}, {telefono}, {orden}.
 */
function render(template, values) {
  return template.replace(/\{(sucursal|cliente|telefono|orden)\}/g, (_, key) => values[key]);
}

/**
 * ¿Está visible el teclado en pantalla (IME)? Se lee de `dumpsys window displays`.
 * Devuelve true / false, o null si el dato es desconocido o contradictorio
 * (en ese caso NUNCA se pulsa Atrás, para no cerrar el formulario por error).
 */
// Android 14 WindowManager exposes the actual IME InsetsSource visibility.
// Unknown format or contradictory sources must never trigger Back.
function imeVisible(dump) {
  const values = [];
  for (const line of String(dump).split(/\r?\n/)) {
    if (!/\b(?:type|mType)\s*=\s*ime\b/i.test(line)) continue;
    const match = line.match(/\b(?:visible|mVisible)\s*=\s*(true|false)\b/i);
    if (match) values.push(match[1].toLowerCase() === 'true');
  }
  return values.length && values.every(v => v === values[0]) ? values[0] : null;
}

// ---------------------------------------------------------------------------
// 4. FLUJO PRINCIPAL
// ---------------------------------------------------------------------------

/**
 * Ejecuta el flujo completo (pasos 1-7 de la cabecera) en el celular.
 *
 * Parámetros:
 *  - run:        función que ejecuta comandos ADB
 *  - url:        enlace de ruta de Yango
 *  - messages:   { pickup, delivery } mensajes a escribir
 *  - quoteShell: escapa texto para la shell de Android
 *  - pause:      función de espera (reemplazable en pruebas)
 *  - open:       función que abre y cotiza la ruta; el servidor puede pasar una
 *                que reutiliza una cotización recién hecha, para no abrirla dos veces
 *
 * Devuelve { verified, recipient: 'Yo', typed, price, quote, at, timings, reads }.
 *  - timings: milisegundos de cada etapa (para saber dónde se va el tiempo)
 *  - reads:   cuántas lecturas reales de pantalla se hicieron
 *
 * Optimización (v0.4.0): cada lectura de pantalla cuesta ~2,5 s. Si desde la
 * última lectura NO se tocó nada (ni toque, ni texto, ni deslizamiento, ni
 * Atrás), se reutiliza esa misma lectura en lugar de volver a pedirla. Cualquier
 * acción sobre el celular la invalida, así que nunca se decide con datos viejos
 * después de actuar.
 * Lanza un error explicativo en cuanto algo no coincide.
 */
async function prepareDetails(
  run,
  url,
  messages,
  quoteShell,
  { pause = sleep, open = openAndQuote, pollPause = 250 } = {}
) {
  // Validar ambos textos ANTES de tocar el celular.
  const typed = { pickup: textForAdb(messages.pickup), delivery: textForAdb(messages.delivery) };

  // --- Funciones auxiliares internas -------------------------------------

  const timer = createTimer();
  let reads = 0;
  /** Última lectura válida; se borra en cuanto se actúa sobre el celular. */
  let cached = null;

  /** Ejecuta una acción sobre el celular e invalida la lectura guardada. */
  const act = args => {
    cached = null;
    return run(args);
  };

  /**
   * Lee la pantalla (hasta 3 intentos). Devuelve { xml, a: lista de nodos }.
   * fresh = true obliga a leer de nuevo aunque haya una lectura guardada
   * (se usa al esperar un cambio, porque la pantalla puede seguir animándose).
   */
  const get = async (fresh = false) => {
    if (cached && !fresh) return cached;
    let last;
    for (let i = 0; i < 3; i++) {
      try {
        reads++;
        const xml = await dumpXml(run);
        cached = { xml, a: nodes(xml) };
        return cached;
      } catch (e) {
        last = e;
        await pause(500);
      }
    }
    throw Error('No se pudo leer la interfaz Android: ' + last.message);
  };

  /** Etapa actual; se usa en los mensajes de error para saber dónde se detuvo. */
  let stage = 'reconocer ruta';

  /**
   * Lee la pantalla hasta 4 veces hasta que fn() devuelva algo distinto de null.
   * Si nunca ocurre, lanza un error indicando la etapa.
   */
  // El primer intento puede usar la lectura guardada; los siguientes leen de
  // nuevo porque se está esperando un cambio en pantalla.
  let promos = 0; // anuncios cerrados durante la preparación (máx. 2)
  const wait = async fn => {
    for (let i = 0; i < 4; i++) {
      const s = await get(i > 0),
        v = fn(s);
      if (v) return v;
      // Pantalla no reconocida tapada por un anuncio: cerrarlo y volver a mirar.
      const promo = promos < 2 && promoClose(s.a);
      if (promo) {
        promos++;
        await tap(promo);
        continue;
      }
      await pause(pollPause);
    }
    throw Error('No se pudo ' + stage + '. Continúa manualmente; no se solicitó ningún envío.');
  };

  /**
   * Toca el centro de un nodo. known = true permite tocar un nodo que no se
   * declara clicable pero que sabemos que responde (p. ej. el texto "Yo").
   */
  const tap = async (n, known = false) => {
    const p = center(known && n ? { ...n, clickable: 'true' } : n);
    if (!p) throw Error('Elemento no identificable. Continúa manualmente.');
    await act(['shell', 'input', 'tap', ...p]);
    await pause(650);
  };

  /** Lee el formulario actual y exige que esté reconocido y con destinatario "Yo". */
  const current = async () => {
    const a = (await get()).a;
    const f = form(a);
    if (recipientChoice(a) || !f.ready)
      throw Error('Formulario no reconocido; no se solicitará ningún envío.');
    if (f.recipient && !f.me) throw Error('El destinatario cambió; verifica manualmente.');
    return f;
  };

  /** Desliza el formulario hacia abajo (down = true) o hacia arriba, dentro de su área. */
  async function scroll(f, down) {
    const b = rect(f.scroll);
    if (!f.ready || !b || b[3] - b[1] < 220)
      throw Error('No se pudo desplazar el formulario con seguridad.');
    // Deslizar en el borde derecho (88 % del ancho), entre el 36 % y el 72 % del alto.
    const x = Math.floor(b[0] + (b[2] - b[0]) * 0.88),
      lo = Math.floor(b[1] + (b[3] - b[1]) * 0.36),
      hi = Math.floor(b[1] + (b[3] - b[1]) * 0.72);
    await act([
      'shell',
      'input',
      'swipe',
      String(x),
      String(down ? hi : lo),
      String(x),
      String(down ? lo : hi),
      '450'
    ]);
    await pause(600);
  }

  /**
   * Localiza el campo de texto de recogida ("pickup") o entrega ("delivery").
   * Si está plegado, toca su etiqueta para desplegarlo; si no se ve, desplaza
   * el formulario (hasta 4 veces).
   */
  async function findField(key) {
    for (let i = 0; i < 5; i++) {
      const f = await current();
      if (f[key]) return f[key];
      if (f[key + 'Activate']) {
        await tap(f[key + 'Activate'], true);
        try {
          return await wait(({ a }) => {
            const v = form(a);
            return !recipientChoice(a) && v.ready && v.me && v[key]?.focused === 'true'
              ? v[key]
              : null;
          });
        } catch (e) {
          throw Error('No se activo el campo de ' + key + '. ' + e.message);
        }
      }
      if (i < 4 && f.scroll) await scroll(f, key === 'delivery');
      else break;
    }
    throw Error(
      'No se encontró el campo de ' +
        (key === 'pickup' ? 'recogida' : 'entrega') +
        '. Completa manualmente; no se solicitó ningún envío.'
    );
  }

  /**
   * Cierra el teclado con UNA pulsación de Atrás, solo si se confirma que el
   * campo tiene el foco y el teclado está visible. Si hay dudas, no hace nada
   * (un Atrás de más podría cerrar el formulario).
   */
  // The IME service can retain stale flags after its window disappears. Use the
  // actual IME insets source from WindowManager, and fail closed on ambiguity.
  /** Escribe el texto en el campo con foco, por partes (el teclado pierde letras con textos largos). */
  async function typeChunks(value) {
    for (let i = 0; i < value.length; i += TYPE_CHUNK) {
      const part = value.slice(i, i + TYPE_CHUNK);
      // En `input text` los espacios se envían como %s.
      await act(['shell', `input text ${quoteShell(part.replace(/ /g, '%s'))}`]);
      if (i + TYPE_CHUNK < value.length) await pause(120);
    }
  }

  /** Borra el campo con foco: Ctrl+A + Borrar y, por si el teclado no lo admite, Borrar n veces. */
  async function clearField(n) {
    try {
      await act(['shell', 'input', 'keycombination', '113', '29']); // no existe en Android antiguos
    } catch {}
    await act(['shell', 'input', 'keyevent', '67']);
    if (n > 0) await act(['shell', 'input', 'keyevent', ...Array(Math.min(n, 400)).fill('67')]);
    await pause(300);
  }

  async function hideKeyboard(key) {
    const f = await current();
    if (f[key]?.focused !== 'true') return false;
    let visible = null;
    try {
      visible = imeVisible((await run(['shell', 'dumpsys', 'window', 'displays'])).toString());
    } catch {}
    if (visible !== true) return false;
    // Exactly one Back, only while the focused field and visible IME are confirmed.
    await act(['shell', 'input', 'keyevent', '4']);
    await pause(650);
    await current();
    return true;
  }

  // --- Paso 1: abrir la ruta y exigir una cotización nueva -----------------
  const opened = await open(run, url, quoteShell, { pause });
  timer.mark('abrir y cotizar ruta');
  if (!opened.quote)
    throw Error('No se verificó una cotización nueva de esta ruta. Vuelve a consultar.');
  let s = await get(true);
  if (!inspect(s.xml).ready) throw Error('No está visible la cotización de Envíos.');

  // --- Paso 2: tocar la tarifa de moto -------------------------------------
  const moto = only(
    s.a.filter(n => n.label.startsWith('servicio envios en moto') && fare(n.label) !== null)
  );
  await tap(moto);
  timer.mark('tocar tarifa moto');

  // --- Paso 3: encontrar y tocar "Ingresar detalles" -----------------------
  // Puede estar en la pantalla normal o en la ficha ampliada de la tarifa de moto.
  // Tapping the motorcycle tariff may open its expanded product information sheet.
  // It no longer contains the map's Enviar un paquete title or Envíos tab.
  stage = 'localizar Ingresar detalles en la ficha de moto';
  const detailsButton = await wait(({ xml, a }) => {
    // Si ya se abrió el formulario o el selector, no es la pantalla esperada.
    if (
      a.some(
        n =>
          n.label === 'remitente y receptor' ||
          rid(n, 'delivery_united_summary_order_button') ||
          n.label === 'destinatario'
      )
    )
      return null;
    const normal = inspect(xml).ready;
    // Ficha ampliada: título de moto + alguno de sus textos descriptivos.
    const expanded =
      a.some(n =>
        [n.label, fold(n.text)].some(
          v => v === 'envios en moto' || v.startsWith('servicio envios en moto')
        )
      ) &&
      a.some(n =>
        [n.label, fold(n.text)].some(
          v =>
            v.includes('para paquetes pequenos y documentos') ||
            v.includes('mochila de envios garantizada') ||
            v.includes('peso maximo del paquete')
        )
      );
    const button = only(
      a.filter(n => n.label === 'ingresar detalles' && center({ ...n, clickable: 'true' }))
    );
    return (normal || expanded) && button ? button : null;
  });
  await tap(detailsButton, true);
  timer.mark('ingresar detalles');

  // --- Paso 4: destinatario "Yo" -------------------------------------------
  // "Ingresar detalles" puede abrir directamente el selector o el formulario.
  stage = 'abrir Remitente y receptor';
  const initial = await wait(({ a }) => {
    const choice = recipientChoice(a);
    if (choice) return { choice };
    const v = form(a);
    return v.ready && v.recipient ? { form: v } : null;
  });
  let f = initial.form;
  if (initial.choice || !f.me) {
    stage = 'seleccionar destinatario Yo';
    // Si estamos en el formulario, abrir el selector tocando "Destinatario".
    if (!initial.choice) await tap(f.recipient);
    const choice = await wait(({ a }) => recipientChoice(a));
    // The observed TextView is not clickable, but tapping its center targets its native row.
    // Siguiente already visible can mean a selection was retained. Always
    // explicitly select Yo unless its own accessibility state confirms it.
    if (choice.selected !== 'true' && choice.checked !== 'true') await tap(choice, true);
    stage = 'confirmar destinatario con Siguiente';
    // Tras elegir "Yo": o aparece "Siguiente", o el selector se cierra solo.
    const transition = await wait(({ a }) => {
      if (recipientChoice(a)) {
        const next = recipientNext(a);
        return next ? { next } : null;
      }
      const v = form(a);
      return v.ready && v.me ? { form: v } : null;
    });
    if (transition.next) {
      await tap(transition.next, true);
      stage = 'verificar que el destinatario sea Yo';
      f = await wait(({ a }) => {
        if (recipientChoice(a)) return null;
        const v = form(a);
        return v.ready && v.me ? v : null;
      });
    } else f = transition.form;
  }
  timer.mark('destinatario Yo');

  // --- Pasos 5 y 6: escribir y verificar cada mensaje ----------------------
  // Robustez (A72 / A26, 22/12/2026): el segundo campo a veces no recibía el
  // foco o el teclado perdía letras con textos largos. Ahora:
  //  - se escribe por partes de TYPE_CHUNK caracteres;
  //  - si el campo no toma el foco, se vuelve a buscar y tocar (1 vez);
  //  - si el texto leído no es IDÉNTICO al del JSON, se borra lo que
  //    escribimos y se reescribe (1 vez). Si sigue mal: error, no se avanza.
  //  Un campo con OTRO texto que no escribimos nosotros nunca se sobrescribe.
  const focusedEmpty =
    key =>
    ({ a }) => {
      const v = form(a);
      return v.ready && v[key]?.focused === 'true' && !v[key].text ? v[key] : null;
    };
  const shows =
    (key, value) =>
    ({ a }) => {
      const v = form(a);
      return v.ready && v[key]?.text === value ? v : null;
    };
  /** Como wait(), pero devuelve null en lugar de lanzar error. */
  const tryWait = async fn => {
    try {
      return await wait(fn);
    } catch {
      return null;
    }
  };
  for (const key of ['pickup', 'delivery']) {
    const label = key === 'pickup' ? 'recogida' : 'entrega';
    stage = 'escribir y verificar ' + label;
    const value = typed[key];
    let wrote = false; // ¿ya escribimos algo en este campo?
    for (let attempt = 0; attempt < 2; attempt++) {
      let input = await findField(key);
      if (input.text === value) break;
      if (input.text && !wrote)
        throw Error(
          'El campo de ' + label + ' contiene otro texto. No se sobrescribió; revísalo manualmente.'
        );
      // 1) Foco: tocar el campo y esperar a que esté enfocado.
      if (input.focused !== 'true') await tap(input);
      if (wrote) {
        // Reintento: borrar nuestro texto incompleto antes de reescribir.
        await clearField(input.text.length);
      }
      if (!(await tryWait(focusedEmpty(key)))) {
        if (attempt === 0) continue; // volver a buscar y tocar el campo
        throw Error(
          'El campo de ' + label + ' no tomó el foco. Escríbelo a mano; no se pidió nada.'
        );
      }
      // 2) Escribir por partes y releer.
      await typeChunks(value);
      wrote = true;
      await pause(450);
      if (await tryWait(shows(key, value))) break;
      if (attempt === 1)
        throw Error(
          'El campo de ' +
            label +
            ' no quedó igual al mensaje del pedido. Revísalo; no se pidió nada.'
        );
    }
    // Each message is read back from its own field before leaving it. Avoid
    // reopening the fields just to verify again: doing so can dismiss the summary.
    await hideKeyboard(key);
    timer.mark(key === 'pickup' ? 'mensaje recogida' : 'mensaje entrega');
  }
  // Comprobación de AMBOS campos antes de seguir (si están a la vista).
  {
    const v = await current();
    for (const key of ['pickup', 'delivery'])
      if (v[key] && v[key].text !== typed[key])
        throw Error(
          'El mensaje de ' + key + ' no coincide con el pedido. Revísalo; no se pidió nada.'
        );
  }

  // --- Paso 7: verificación final y precio (sin pulsar Pedir) --------------
  // Never tap Pedir. If the keyboard visibility was uncertain, leave it alone.
  f = await current();
  for (const key of ['pickup', 'delivery']) {
    if (f[key] && f[key].text !== typed[key])
      throw Error('El texto visible de ' + key + ' cambió. Revisa manualmente.');
  }
  if (f.price === null)
    throw Error('No se pudo leer el precio antes de Pedir. Revisa manualmente.');
  return {
    verified: true,
    recipient: 'Yo',
    typed,
    price: f.price,
    quote: opened.quote,
    at: new Date().toISOString(),
    timings: timer.done('verificación final'),
    reads
  };
}

// ---------------------------------------------------------------------------
// 5. SOLICITAR (pulsar "Pedir") — SOLO con confirmación explícita del operador
// ---------------------------------------------------------------------------

/** Textos visibles de una pantalla (máx. 30), con los números largos ocultos (teléfonos). */
function visibleTexts(a) {
  const out = [];
  for (const n of a) {
    const t = String(n.text || n['content-desc'] || '').trim();
    if (t && !out.includes(t)) out.push(t.replace(/\d[\d\s]{6,}\d/g, '•••'));
  }
  return out.slice(0, 30);
}

/**
 * Diálogo "Sin número de apartamento" que Yango muestra tras pulsar Pedir.
 * Devuelve el punto [x, y] del botón "Continuar sin número" o null.
 */
function noApartmentContinue(a) {
  const title = a.some(n => fold(n.text) === 'sin numero de apartamento');
  if (!title) return null;
  const btn = only(
    a.filter(n => fold(n.text) === 'continuar sin numero' && /Button/.test(n.class || ''))
  );
  return btn ? center({ ...btn, clickable: 'true' }) : null;
}

/**
 * Pulsa "Pedir" en el formulario "Remitente y receptor" ya preparado.
 * El servidor solo la llama después de que el operador confirmó en el panel
 * el precio exacto (expected, en centavos). Antes de pulsar se exige:
 *  - formulario reconocido, sin el selector de destinatario encima;
 *  - destinatario "Yo";
 *  - precio del botón igual al confirmado (si cambió, NO se pulsa);
 *  - si se pasan los mensajes (typed), que los campos visibles los muestren.
 * Se pulsa UNA sola vez. Después se espera a que el formulario desaparezca;
 * si sigue ahí, se avisa y NO se vuelve a pulsar (podría duplicar el pedido).
 * Devuelve { requested: true, price, at, after: textos visibles, xml }.
 */
async function requestOrder(run, expected, { typed = null, pause = sleep, polls = 10 } = {}) {
  const read = async () => {
    const xml = await dumpXml(run);
    return { xml, a: nodes(xml) };
  };
  const { a } = await read();
  const f = form(a);
  if (noApartmentContinue(a))
    throw Error(
      'Yango muestra "Sin número de apartamento": Pedir ya se pulsó. Decide en el celular.'
    );
  if (recipientChoice(a) || !f.ready || !f.button)
    throw Error('Yango no muestra el formulario listo. No se pulsó Pedir.');
  if (!f.me) throw Error('El destinatario no es "Yo". No se pulsó Pedir.');
  if (f.price == null || f.price !== expected)
    throw Error(
      `El precio cambió (Bs ${((f.price ?? 0) / 100).toFixed(2)}). No se pulsó Pedir; vuelve a confirmar.`
    );
  if (typed)
    for (const key of ['pickup', 'delivery'])
      if (f[key] && f[key].text !== typed[key])
        throw Error('El mensaje de ' + key + ' cambió en el celular. No se pulsó Pedir.');
  const p = center({ ...f.button, clickable: 'true' });
  if (!p) throw Error('Botón Pedir no identificable. No se pulsó.');
  await run(['shell', 'input', 'tap', ...p]);
  const at = new Date().toISOString();
  // Esperar a que el formulario desaparezca (Yango pasa a buscar repartidor).
  // Si Yango pregunta "Sin número de apartamento" (validado 17/12/2026), se
  // pulsa "Continuar sin número" UNA vez: es parte de la misma solicitud que
  // el operador ya confirmó. No se escribe ningún número.
  let last = null,
    dialogTaps = 0;
  for (let i = 0; i < polls; i++) {
    await pause(700);
    try {
      last = await read();
    } catch {
      continue; // pantalla en transición: se vuelve a leer
    }
    const go = noApartmentContinue(last.a);
    if (go) {
      if (dialogTaps++ >= 1) break; // el diálogo no se cerró: dejarlo al operador
      await run(['shell', 'input', 'tap', ...go]);
      i = 0; // dar tiempo de nuevo tras el diálogo
      continue;
    }
    if (!form(last.a).button)
      return {
        requested: true,
        price: f.price,
        at,
        after: visibleTexts(last.a),
        xml: last.xml,
        dialog: dialogTaps > 0
      };
  }
  const e = Error(
    'Se pulsó Pedir pero el formulario sigue en pantalla. Revisa el celular; NO se volvió a pulsar.'
  );
  e.xml = last?.xml || null;
  e.tapped = true;
  throw e;
}

module.exports = {
  requestOrder,
  noApartmentContinue,
  visibleTexts,
  form,
  recipientChoice,
  recipientNext,
  textForAdb,
  render,
  prepareDetails,
  imeVisible
};
