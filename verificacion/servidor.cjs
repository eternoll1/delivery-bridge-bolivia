'use strict';
/**
 * Verificación estática de server.cjs: cada función auxiliar que el servidor
 * llama debe estar definida. El 18/12/2026 se perdieron orderMessages,
 * typedMessages, setSendStatus y saveDiagnostic y la solicitud real fallaba
 * sin que ninguna verificación lo notara. No arranca el servidor.
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const src = fs.readFileSync(path.join(__dirname, '..', 'server.cjs'), 'utf8');

// Funciones auxiliares del servidor que usan las rutas de envío y cierre.
const helpers = [
  'orderMessages',
  'typedMessages',
  'setSendStatus',
  'saveDiagnostic',
  'isForceable',
  'canSend',
  'str',
  'fail',
  'logError',
  'deviceLabel',
  'expandMapsLink',
  'resolveShortLinks'
];

const missing = helpers.filter(name => {
  const used = new RegExp(`[^.\\w]${name}\\(`).test(src);
  const defined = new RegExp(`(?:async\\s+)?function\\s+${name}\\s*\\(|const\\s+${name}\\s*=`).test(
    src
  );
  return used && !defined;
});
assert.deepEqual(missing, [], 'Funciones usadas pero no definidas: ' + missing.join(', '));

// El módulo de cada proveedor con envío automático debe exportar sus funciones.
const uber = require('../src/providers/uber.cjs');
const indrive = require('../src/providers/indrive.cjs');
assert.equal(typeof uber.prepareSend, 'function');
assert.equal(typeof uber.requestSend, 'function');
assert.equal(typeof indrive.fillDetails, 'function');
assert.equal(typeof indrive.requestOffer, 'function');

console.log('Servidor: funciones auxiliares definidas y proveedores con envío OK');
