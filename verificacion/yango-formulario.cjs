'use strict';
/**
 * PRUEBA AUTOMÁTICA — ejecutar con: node test-details.cjs
 * Prueba yango-details.cjs con pantallas XML simuladas: dos campos separados
 * (recogida/entrega), desplazamiento, destinatario "Yo", lectura del precio y
 * que NO se sobrescriba un campo que ya tenía otro texto.
 * No usa el celular ni la base real. Si todo va bien imprime una línea con "OK".
 */
const assert = require('node:assert/strict');
const { nodes } = require('../src/yango/yango-ui.cjs');
const {
  form,
  recipientChoice,
  recipientNext,
  prepareDetails,
  textForAdb,
  render,
  requestOrder
} = require('../src/yango/yango-details.cjs');
const esc = s => String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const node = (label, bounds, opts = {}) =>
  '<node ' +
  Object.entries({
    package: 'com.yandex.yango',
    text: '',
    'content-desc': label,
    bounds,
    clickable: 'true',
    enabled: 'true',
    ...opts
  })
    .map(([k, v]) => `${k}="${esc(v)}"`)
    .join(' ') +
  ' />';
const id = s => 'com.yandex.yango:id/' + s;
const xml = (...n) => '<hierarchy>' + n.join('') + '</hierarchy>';
const quote = xml(
  node('Enviar un paquete', '[0,1365][1080,1512]'),
  node('Envíos', '[707,1829][853,1903]'),
  node('Servicio Envíos en moto, Bs13, 4 min', '[42,1924][324,2150]'),
  node('Ingresar detalles', '[168,2193][912,2340]', { clickable: 'false' })
);
const expanded = xml(
  node('Envíos en moto', '[42,480][1000,550]'),
  node('Para paquetes pequeños y documentos', '[42,560][1000,610]'),
  node('Mochila de envíos garantizada', '[42,1120][1000,1230]'),
  node('Ingresar detalles', '[168,2193][912,2340]', { clickable: 'false' })
);
const messages = {
  pickup: 'Motoclick. Recoger pedido de Sara.',
  delivery: 'Entregar a Sara. Llamar al +59170000000.'
};
function details({ me = true, scroll = false, focus = '', pickup = '', delivery = '' } = {}) {
  const title = (label, b) =>
    node('', b, { text: label, 'resource-id': id('delivery_point_title_extended') });
  const label = b =>
    node('', b, {
      text: 'Detalles y fotos de la dirección',
      'resource-id': id('component_list_item_title')
    });
  const input = (key, b) =>
    node('', b, {
      text: key === 'pickup' ? pickup : delivery,
      class: 'android.widget.EditText',
      'resource-id': id('component_list_item_input'),
      focused: String(focus === key)
    });
  return xml(
    node('', '[42,138][1038,191]', { text: 'Remitente y receptor', 'resource-id': id('top') }),
    node('', '[0,86][1080,1278]', {
      'resource-id': id('delivery_united_summary_scroll'),
      scrollable: 'true'
    }),
    title('Ubicación de recolección', '[21,220][1059,283]'),
    label('[42,656][499,699]'),
    ...(!scroll ? [input('pickup', '[42,699][891,741]')] : []),
    title('Destino de la entrega', '[21,789][1059,852]'),
    node(me ? 'DestinatarioYo' : 'DestinatarioOtro', '[0,897][1080,1055]', {
      'resource-id': id('contact_group_extended')
    }),
    label(scroll ? '[42,1202][499,1236]' : '[42,1270][499,1278]'),
    ...(scroll ? [input('delivery', '[42,1236][891,1278]')] : []),
    node('Pedir, Bs14', '[21,1299][1059,1457]', {
      'resource-id': id('delivery_united_summary_order_button')
    })
  );
}
const contactText = (text, bounds) =>
  node('', bounds, {
    text,
    clickable: 'false',
    class: 'android.widget.TextView',
    'resource-id': id('top')
  });
const contacts = xml(
  contactText('Destinatario', '[42,133][1038,196]'),
  contactText('Yo', '[42,557][933,600]'),
  contactText('No compartir', '[42,715][933,758]')
);
const nextNode = node('Siguiente', '[21,2160][1059,2305]', { class: 'android.widget.Button' });
const contactsSelected = xml(contacts.slice(11, -12), nextNode);
assert.equal(recipientNext(nodes(contactsSelected)).label, 'siguiente');
assert.equal(recipientNext(nodes(contacts)), null);
assert.equal(recipientNext(nodes(xml(nextNode))), null);
const overlay = xml(contacts.slice(11, -12), details({ me: false }).slice(11, -12));
assert.equal(recipientChoice(nodes(contacts)).text, 'Yo');
assert.equal(recipientChoice(nodes(overlay)).text, 'Yo');
assert.equal(form(nodes(overlay)).ready, true);
assert.equal(recipientChoice(nodes(details())), null);
assert.equal(
  recipientChoice(
    nodes(
      xml(contactText('Destinatario', '[42,133][1038,196]'), contactText('Yo', '[42,557][933,600]'))
    )
  ),
  null
);
assert.equal(form(nodes(details())).pickup.text, '');
assert.equal(form(nodes(details())).delivery, null);
assert.equal(form(nodes(details({ scroll: true }))).pickup, null);
assert.equal(form(nodes(details({ scroll: true }))).delivery.text, '');
assert.equal(textForAdb('ubicación'), 'ubicacion');
assert.throws(() => textForAdb('abc%s'));
assert.equal(render('{cliente} {telefono}', { cliente: 'Sara', telefono: '123' }), 'Sara 123');
async function scenario(existing = '', expand = false, contactMode = 'normal', lossy = false) {
  let lost = false; // lossy: la 1.ª escritura de la entrega pierde letras (teclado)
  let stage = 'quote',
    chosen = false,
    me = false,
    scroll = false,
    focus = '',
    pickup = existing,
    delivery = '';
  const calls = [];
  const run = async args => {
    if (args[0] === 'exec-out')
      return Buffer.from(
        stage === 'quote'
          ? quote
          : stage === 'expanded'
            ? expanded
            : stage === 'contacts'
              ? chosen
                ? xml(overlay.slice(11, -12), nextNode)
                : contactMode === 'normal'
                  ? contacts
                  : overlay
              : details({ me, scroll, focus, pickup, delivery })
      );
    if (args[1] === 'dumpsys') return Buffer.from('mInputShown=false');
    if (args[1] === 'input') {
      calls.push(args);
      if (args[2] === 'swipe') {
        scroll = Number(args[4]) > Number(args[6]);
        focus = '';
      } else if (args[2] === 'tap') {
        const y = Number(args[4]);
        assert(
          y < 1299 || stage === 'quote' || stage === 'expanded' || stage === 'contacts',
          'Pedir must never be tapped'
        );
        if (stage === 'quote') {
          if (y > 2150) stage = contactMode === 'direct' ? 'contacts' : 'details';
          else if (expand) stage = 'expanded';
        } else if (stage === 'expanded') {
          assert(y > 2150);
          stage = contactMode === 'direct' ? 'contacts' : 'details';
        } else if (stage === 'contacts') {
          if (!chosen) {
            assert.equal(y, 578);
            if (contactMode === 'next') {
              chosen = true;
            } else {
              me = true;
              stage = 'details';
            }
          } else {
            assert.equal(y, 2232);
            me = true;
            stage = 'details';
          }
        } else if (!me && y > 850 && y < 1100) stage = 'contacts';
        else if (y < 800) focus = 'pickup';
        else if (y >= 1236 && y <= 1278) focus = 'delivery';
        else throw Error('Unexpected tap ' + y);
      } else if (args[2] === 'keyevent' && args.includes('67')) {
        // Borrar: vacía el campo con foco.
        if (focus === 'pickup') pickup = '';
        else if (focus === 'delivery') delivery = '';
      }
    } else if (args[0] === 'shell' && args[1].startsWith('input text ')) {
      calls.push(args);
      assert(focus);
      // Se AÑADE lo escrito (por partes), como hace el teclado real.
      let t = args[1].slice('input text '.length).replace(/^'|'$/g, '').replace(/%s/g, ' ');
      if (lossy && focus === 'delivery' && !lost) {
        lost = true;
        t = t.slice(0, -2); // el teclado se "come" dos letras
      }
      if (focus === 'pickup') pickup += t;
      else delivery += t;
    }
    return Buffer.from('OK');
  };
  const opts = { pause: async () => {}, open: async () => ({ quote: { moto: 1300, at: 'test' } }) };
  if (existing) {
    await assert.rejects(
      prepareDetails(run, 'url', messages, s => "'" + s + "'", opts),
      /otro texto/
    );
    assert(!calls.some(a => a[1].startsWith('input text ')));
    return;
  }
  const r = await prepareDetails(run, 'url', messages, s => "'" + s + "'", opts);
  assert.equal(r.price, 1400);
  assert.equal(r.recipient, 'Yo');
  assert.deepEqual(r.typed, messages);
  assert.equal(pickup, messages.pickup);
  assert.equal(delivery, messages.delivery);
  // Una escritura por campo (≤ 40 caracteres). Con pérdida de letras, la
  // entrega se borra y se reescribe una vez.
  assert.equal(calls.filter(a => a[1].startsWith('input text ')).length, lossy ? 3 : 2);
}
/**
 * requestOrder (pulsar "Pedir" tras la confirmación del operador): solo con el
 * formulario listo, destinatario Yo y el MISMO precio; se pulsa una sola vez.
 */
async function requestScenarios() {
  // Pantalla según cuántos toques hubo: 0 → screens[0], 1 → screens[1]…
  const fake = (screens, taps) => async args => {
    if (args[0] === 'exec-out')
      return Buffer.from(screens[Math.min(taps.length, screens.length - 1)]);
    if (args[2] === 'tap') taps.push(args.slice(3).map(Number));
    return Buffer.from('');
  };
  const pause = async () => {};
  const searching = xml(node('Buscando repartidor', '[0,500][1080,600]'));
  // Precio distinto al confirmado: no se pulsa.
  let taps = [];
  await assert.rejects(requestOrder(fake([details()], taps), 1300, { pause }), /precio cambió/);
  assert.equal(taps.length, 0);
  // Destinatario que no es "Yo": no se pulsa.
  await assert.rejects(requestOrder(fake([details({ me: false })], taps), 1400, { pause }), /Yo/);
  assert.equal(taps.length, 0);
  // Mensaje distinto en el celular: no se pulsa.
  await assert.rejects(
    requestOrder(fake([details({ pickup: 'otro' })], taps), 1400, {
      pause,
      typed: { pickup: 'Motoclick', delivery: '' }
    }),
    /cambió/
  );
  assert.equal(taps.length, 0);
  // Todo correcto: un toque en el centro de Pedir y el formulario desaparece.
  const r = await requestOrder(fake([details(), searching], taps), 1400, { pause });
  assert.equal(r.requested, true);
  assert.deepEqual(taps, [[540, 1378]]);
  assert.deepEqual(r.after, ['Buscando repartidor']);
  // Diálogo "Sin número de apartamento" (pantalla real anonimizada): se pulsa
  // "Continuar sin número" una vez y luego desaparece el formulario.
  const dialog = require('node:fs').readFileSync(
    __dirname + '/pantallas/yango-sin-apartamento.xml',
    'utf8'
  );
  taps = [];
  const d = await requestOrder(fake([details(), dialog, searching], taps), 1400, { pause });
  assert.equal(d.requested, true);
  assert.equal(d.dialog, true);
  assert.deepEqual(taps, [
    [540, 1378],
    [298, 1330]
  ]);
  // Si el diálogo ya está en pantalla (Pedir ya pulsado antes), no se pulsa nada.
  taps = [];
  await assert.rejects(requestOrder(fake([dialog], taps), 1100, { pause }), /ya se pulsó/);
  assert.equal(taps.length, 0);
  // El formulario no desaparece: error y NO se vuelve a pulsar.
  taps = [];
  await assert.rejects(
    requestOrder(fake([details()], taps), 1400, { pause, polls: 3 }),
    e => e.tapped === true
  );
  assert.equal(taps.length, 1);
}
(async () => {
  await scenario();
  await scenario('', true);
  await scenario('', true, 'overlay');
  await scenario('', false, 'direct');
  await scenario('', true, 'next');
  await scenario('texto anterior');
  await scenario('', false, 'normal', true); // teclado que pierde letras: reintento
  await requestScenarios();
  console.log(
    'Detalles: dos campos separados, scroll, destinatario Yo, precio y bloqueo de texto anterior OK'
  );
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
