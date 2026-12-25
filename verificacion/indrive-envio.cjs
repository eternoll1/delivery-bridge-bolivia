'use strict';
/**
 * PRUEBA AUTOMÁTICA — ejecutar con: node test-envio.cjs
 * Envío en inDrive (providers/indrive.cjs, sección 4) con un celular simulado
 * a partir de la pantalla real "Detalles de la solicitud" (fixture anonimizado):
 *  - fillDetails escribe el teléfono del destinatario y el comentario, y
 *    nunca toca "Ofrece tu precio";
 *  - requestOffer pulsa "Ofrece tu precio" UNA vez, solo con la misma ruta,
 *    teléfono, comentario y precio confirmados.
 * No usa el celular ni la base real. Si todo va bien imprime una línea con "OK".
 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { quoteShell } = require('../src/android/adb.cjs');
const indrive = require('../src/providers/indrive.cjs');

const base = fs.readFileSync(__dirname + '/pantallas/indrive-detalles-geo.xml', 'utf8');
const ROUTE = { from: 'Calle Prueba', to: 'Av. Busch 433 (Centro)' };
const PHONE = '+591 70000001'; // teléfono de prueba (anonimizado)
const COMMENT = 'Entregar a Cliente Prueba. Llamar al 70000001.';
const pause = async () => {};

// Posiciones (centro) de los elementos del fixture.
const Y_RECIPIENT = 1504,
  Y_COMMENT = 1936,
  Y_BUTTON = 2245;

/** Celular simulado: estado de los campos, del teclado y de la pantalla. */
function phone({ recipient = '+591 ', comment = '', price = 'desde Bs20,6' } = {}) {
  const st = { recipient, comment, focus: '', ime: false, screen: 'detalles', taps: [], typed: [] };
  const render = () => {
    if (st.screen !== 'detalles')
      return '<hierarchy><node package="sinet.startup.inDriver" text="Pantalla siguiente" bounds="[0,0][1080,200]" /></hierarchy>';
    let x = base.replace('desde Bs20,6', price);
    // Teléfono del destinatario (el segundo campo de teléfono).
    x = x.replace(
      /text="\+591 " (resource-id="sinet\.startup\.inDriver:id\/ui_phone_compact_layout_edit_text"[^>]*?)focused="false"/,
      (_, mid) => `text="${st.recipient}" ${mid}focused="${st.focus === 'recipient'}"`
    );
    // Comentario (vacío = marcador "Comentarios para el repartidor, Opcional").
    x = x.replace(
      /text="Comentarios para el repartidor, Opcional" (resource-id="[^"]*order_description"[^>]*?)focused="false"/,
      (_, mid) =>
        `text="${st.comment || 'Comentarios para el repartidor, Opcional'}" ${mid}focused="${st.focus === 'comment'}"`
    );
    return x;
  };
  const run = async args => {
    if (args[0] === 'exec-out') return Buffer.from(render());
    if (args[1] === 'dumpsys')
      return Buffer.from(`InsetsSource type=ime frame=[0,0][0,0] visible=${st.ime}`);
    const cmd = args.slice(1).join(' ');
    if (cmd.startsWith('input tap')) {
      const y = Number(args[4]);
      st.taps.push(y);
      if (Math.abs(y - Y_RECIPIENT) < 60) Object.assign(st, { focus: 'recipient', ime: true });
      else if (Math.abs(y - Y_COMMENT) < 80) Object.assign(st, { focus: 'comment', ime: true });
      else if (Math.abs(y - Y_BUTTON) < 70) st.screen = 'siguiente';
      return Buffer.from('');
    }
    if (cmd.startsWith('input text ')) {
      const t = cmd.slice(11).replace(/^'|'$/g, '').replace(/%s/g, ' ');
      st.typed.push(t);
      if (st.focus === 'recipient') st.recipient += t;
      else if (st.focus === 'comment') st.comment += t;
      return Buffer.from('');
    }
    if (cmd === 'input keyevent 4') {
      // Atrás con el teclado abierto lo cierra; sin teclado saldría de la pantalla.
      if (st.ime) st.ime = false;
      else st.screen = 'fuera';
      return Buffer.from('');
    }
    return Buffer.from('');
  };
  return { st, run };
}

(async () => {
  // --- Utilidades ---------------------------------------------------------
  assert.equal(indrive.localPhone('+591 7000 0001'), '70000001');
  assert.equal(indrive.localPhone('59170000001'), '70000001');
  assert.equal(indrive.localPhone('3330000'), null);
  assert.equal(indrive.commentFor('Llamá  al  ñandú'), 'Llama al nandu');
  assert(indrive.commentFor('palabra '.repeat(40)).length <= 200);

  // --- Paso A: rellenar ---------------------------------------------------
  const p = phone();
  const filled = await indrive.fillDetails(
    { run: p.run, quoteShell, pause },
    { route: ROUTE, phone: PHONE, comment: COMMENT }
  );
  assert.equal(filled.price, 2060);
  assert.equal(p.st.recipient, '+591 70000001');
  assert.equal(p.st.comment, COMMENT);
  assert.equal(p.st.ime, false); // teclado cerrado al terminar
  assert(
    !p.st.taps.some(y => Math.abs(y - Y_BUTTON) < 70),
    'fillDetails no pulsa Ofrece tu precio'
  );
  assert.equal(p.st.screen, 'detalles');

  // Ruta distinta a la cotizada: no se escribe nada.
  const q = phone();
  await assert.rejects(
    indrive.fillDetails(
      { run: q.run, quoteShell, pause },
      { route: { ...ROUTE, to: 'Otra 1' }, phone: PHONE, comment: COMMENT }
    ),
    /no es la cotizada/
  );
  assert.equal(q.st.typed.length, 0);

  // Teléfono del destinatario con OTRO número: no se sobrescribe.
  const o = phone({ recipient: '+591 71111111' });
  await assert.rejects(
    indrive.fillDetails(
      { run: o.run, quoteShell, pause },
      { route: ROUTE, phone: PHONE, comment: COMMENT }
    ),
    /otro número/
  );
  assert.equal(o.st.typed.length, 0);

  // --- Paso B: Ofrece tu precio -------------------------------------------
  // Precio distinto al confirmado: no se pulsa.
  await assert.rejects(
    indrive.requestOffer(
      { run: p.run, pause },
      { route: ROUTE, phone: PHONE, comment: COMMENT, expected: 1990 }
    ),
    /precio cambió/
  );
  assert.equal(p.st.screen, 'detalles');
  // Sin el teléfono del destinatario: no se pulsa.
  const n = phone();
  await assert.rejects(
    indrive.requestOffer(
      { run: n.run, pause },
      { route: ROUTE, phone: PHONE, comment: COMMENT, expected: 2060 }
    ),
    /teléfono/
  );
  assert.equal(n.st.taps.length, 0);
  // Todo igual a lo confirmado: un solo toque en el botón.
  const before = p.st.taps.length;
  const r = await indrive.requestOffer(
    { run: p.run, pause },
    { route: ROUTE, phone: PHONE, comment: COMMENT, expected: 2060 }
  );
  assert.equal(p.st.taps.length - before, 1);
  assert(Math.abs(p.st.taps.at(-1) - Y_BUTTON) < 70);
  assert.equal(r.left, true);
  assert.deepEqual(r.after, ['Pantalla siguiente']);

  console.log(
    'Envío inDrive: teléfono, comentario, verificación y un solo toque en Ofrece tu precio OK'
  );
})().catch(e => {
  console.error(e);
  process.exitCode = 1;
});
