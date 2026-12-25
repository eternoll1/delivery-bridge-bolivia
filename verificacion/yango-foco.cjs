'use strict';
/**
 * PRUEBA AUTOMÁTICA — ejecutar con: node test-focus.cjs
 * Prueba casos difíciles del formulario: secciones anidadas, campos plegados,
 * errores transitorios al leer la pantalla y el cierre del teclado (nunca un
 * Atrás de más ni pulsar Pedir).
 * No usa el celular ni la base real. Si todo va bien imprime una línea con "OK".
 */
const assert = require('node:assert/strict');
const { nodes } = require('../src/yango/yango-ui.cjs');
const { form, prepareDetails, imeVisible } = require('../src/yango/yango-details.cjs');
const id = s => 'com.yandex.yango:id/' + s;
const n = (text, bounds, resource, extra = {}, children = '') =>
  '<node ' +
  Object.entries({
    package: 'com.yandex.yango',
    text,
    'content-desc': '',
    bounds,
    'resource-id': id(resource),
    clickable: 'false',
    enabled: 'true',
    ...extra
  })
    .map(([k, v]) => `${k}="${String(v).replace(/&/g, '&amp;').replace(/"/g, '&quot;')}"`)
    .join(' ') +
  '>' +
  children +
  '</node>';
const xml = (...s) => '<hierarchy>' + s.join('') + '</hierarchy>';
const label = 'Detalles y fotos de la dirección';
const messages = {
  pickup: 'Motoclick. Recoger pedido de Sara.',
  delivery: 'Entregar a Sara. Llamar al +59170000000.'
};
function details(focus = '', values = { pickup: '', delivery: '' }) {
  const opened = !!focus,
    shift = opened ? 600 : 0;
  const b = (x, y, X, Y) => `[${x},${y - shift}][${X},${Y - shift}]`;
  const section = (key, top, labY, heading) =>
    n(
      '',
      b(0, top, 1080, labY + 142),
      'delivery_point_content_extended',
      { class: 'android.view.ViewGroup' },
      n(heading, b(21, top, 1059, top + 63), 'delivery_point_title_extended') +
        (key === 'delivery'
          ? n('', b(0, top + 63, 1080, top + 221), 'contact_group_extended', {
              'content-desc': 'DestinatarioYo',
              clickable: 'true'
            })
          : '') +
        n(
          '',
          b(0, labY - 34, 933, labY + 124),
          'delivery_point_comment_extended',
          { class: 'android.widget.Button', clickable: String(focus !== key) },
          n(label, b(42, labY, 499, labY + 43), 'component_list_item_title') +
            (focus === key
              ? n(values[key], b(42, labY + 43, 891, labY + 85), 'component_list_item_input', {
                  class: 'android.widget.EditText',
                  focused: 'true',
                  clickable: 'true'
                })
              : '')
        )
    );
  // In the unfocused state, the real dump has no EditText and no summary ScrollView.
  // With keyboard, keep both sections accessible for this fixture (the delivery field may be clipped on real devices).
  return xml(
    n('Remitente y receptor', b(42, 738, 1038, 791), 'top'),
    n(
      '',
      b(0, 686, 1080, 2020),
      'delivery_points_recycler',
      { class: 'androidx.recyclerview.widget.RecyclerView' },
      section('pickup', 865, 1301, 'Ubicación de recolección') +
        section('delivery', 1434, 1870, 'Destino de la entrega')
    ),
    n('', b(21, 2060, 1059, 2218), 'delivery_united_summary_order_button', {
      'content-desc': 'Pedir, Bs9',
      clickable: 'true'
    })
  );
}
const f = form(nodes(details()));
assert(f.ready && f.me);
assert.equal(f.pickup, null);
assert.equal(f.delivery, null);
assert(f.pickupActivate && f.deliveryActivate);
assert.equal(form(nodes(details('pickup'))).pickup.focused, 'true');
assert.equal(form(nodes(details('pickup'))).delivery, null);
assert.equal(form(nodes(details('delivery'))).delivery.focused, 'true');
assert.equal(form(nodes(details('delivery'))).pickup, null);
const quote = xml(
  n('', '[0,1365][1080,1512]', 'x', { 'content-desc': 'Enviar un paquete' }),
  n('', '[707,1829][853,1903]', 'x', { 'content-desc': 'Envíos' }),
  n('', '[42,1924][324,2150]', 'x', {
    'content-desc': 'Servicio Envíos en moto, Bs13, 4 min',
    clickable: 'true'
  }),
  n('', '[168,2193][912,2340]', 'x', { 'content-desc': 'Ingresar detalles' })
);
async function scenario(mode) {
  let stage = 'quote',
    focus = '',
    values = { pickup: '', delivery: '' },
    typed = 0,
    activations = [];
  let failedOnce = false,
    backs = 0;
  const run = async args => {
    if (args[0] === 'exec-out') {
      if (stage === 'details' && !failedOnce) {
        failedOnce = true;
        throw Error('transient dump failure');
      }
      const out = Buffer.from(stage === 'quote' ? quote : details(focus, values));
      if (mode === 'auto' && focus === 'delivery' && values.delivery) focus = '';
      return out;
    }
    if (args[1] === 'dumpsys')
      return Buffer.from(
        mode === 'unknown' && focus === 'delivery'
          ? 'mInputShown=true'
          : 'InsetsSource type=ime visible=' + !!focus + '\nmInputShown=true'
      );
    if (args[1] === 'input' && args[2] === 'keyevent') {
      assert.equal(args[3], '4');
      assert(focus, 'Back without keyboard');
      backs++;
      focus = '';
    }
    if (args[1] === 'input' && args[2] === 'tap') {
      const y = Number(args[4]);
      if (stage === 'quote') {
        if (y > 2150) stage = 'details';
      } else {
        assert(!focus);
        if (y === 1322) focus = 'pickup';
        else if (y === 1891) focus = 'delivery';
        else throw Error('unexpected tap ' + y);
        activations.push(focus);
      }
    }
    if (args[1].startsWith('input text ')) {
      assert(focus);
      values[focus] = messages[focus];
      typed++;
    }
    return Buffer.from('OK');
  };
  const r = await prepareDetails(run, 'url', messages, s => "'" + s + "'", {
    pause: async () => {},
    open: async () => ({ quote: { moto: 1300 } })
  });
  assert.equal(r.price, 900);
  assert.equal(typed, 2);
  assert.deepEqual(values, messages);
  assert.deepEqual(activations, ['pickup', 'delivery']);
  assert.equal(focus, mode === 'unknown' ? 'delivery' : '');
  assert.equal(backs, mode === 'normal' ? 2 : 1);
}
(async () => {
  for (const mode of ['normal', 'auto', 'unknown']) await scenario(mode);
  console.log(
    'Focus: nested sections, retry, automatic keyboard dismissal, stale/unknown IME, no extra Back or Pedir OK'
  );
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});

assert.equal(imeVisible('InsetsSource id=3 type=ime frame=[0,1600][1080,2400] visible=true'), true);
assert.equal(imeVisible('InsetsSource type=ime visible=false\nmInputShown=true'), false);
assert.equal(imeVisible('mInputShown=true'), null);
assert.equal(
  imeVisible('InsetsSource type=ime visible=true\nInsetsSource type=ime visible=false'),
  null
);
