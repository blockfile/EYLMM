'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLog } = require('./log');

function capture(level) {
  const lines = [];
  const log = createLog({ name: 'agent', level, write: (l) => lines.push(l), now: () => new Date('2026-12-01T00:00:00.000Z') });
  return { log, lines };
}

test('one line per call: time, level, name, message and JSON data', () => {
  const { log, lines } = capture('debug');
  log.info('tick done', { block: 12, amount: 5n });
  log.debug('plain');
  assert.deepEqual(lines, [
    '2026-12-01T00:00:00.000Z INFO [agent] tick done {"block":12,"amount":"5"}',
    '2026-12-01T00:00:00.000Z DEBUG [agent] plain',
  ]);
});

test('lines below the level are dropped; info is the default', () => {
  const { log, lines } = capture('warn');
  log.debug('a');
  log.info('b');
  log.warn('c');
  log.error('d');
  assert.deepEqual(lines.map((l) => l.split(' ')[1]), ['WARN', 'ERROR']);
  const d = [];
  createLog({ name: 'x', write: (l) => d.push(l) }).debug('hidden');
  assert.equal(d.length, 0);
});

test('errors are written as name and message', () => {
  const { log, lines } = capture('info');
  const err = new Error('boom');
  err.code = -32005;
  log.error('read failed', { err });
  assert.match(lines[0], /\{"err":\{"name":"Error","message":"boom","code":-32005\}\}$/);
});

test('fields that name key material are redacted at any depth', () => {
  const { log, lines } = capture('info');
  log.info('cfg', { keys: { tradingPrivateKey: '0xsecret', keystorePassphrase: 'pw' }, operatorApiKey: 'k', privateKey: '0xabc', token: '0x7a11' });
  assert.ok(!/0xsecret|"pw"|"k"|0xabc/.test(lines[0]), lines[0]);
  assert.match(lines[0], /"token":"0x7a11"/);
});

test('an unknown level is refused', () => {
  assert.throws(() => createLog({ name: 'x', level: 'verbose' }), /log level must be one of debug, info, warn, error/);
});
