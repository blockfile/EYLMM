'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLog, exitOnFailure } = require('./log');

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
  log.info('cfg', { keys: { tradingPrivateKey: '0xsecret', keystorePassphrase: 'pw' }, operatorApiKey: 'k', privateKey: '0xabc', token: '0x7a11000000000000000000000000000000007a11' });
  assert.ok(!/0xsecret|"pw"|"k"|0xabc/.test(lines[0]), lines[0]);
  assert.match(lines[0], /"token":"0x7a11000000000000000000000000000000007a11"/);
});

test('an unknown level is refused', () => {
  assert.throws(() => createLog({ name: 'x', level: 'verbose' }), /log level must be one of debug, info, warn, error/);
});

test('redaction is by pattern: names that smell of a secret are redacted at any depth', () => {
  const { log, lines } = capture('info');
  log.info('cfg', {
    authorization: 'Bearer abc', Authorization: 'x', 'x-api-key': 'k1', api_key: 'k2', apikey: 'k3', secretValue: 's', dbPassword: 'p', passwd: 'q',
    nested: [{ accessToken: 'tok1', refreshToken: 'tok2', seedPhrase: 'w', mnemonicWords: 'm', keystoreJson: '{}', userPrivKey: 'z' }],
  });
  for (const leak of ['Bearer abc', '"x"', 'k1', 'k2', 'k3', '"s"', '"p"', 'tok1', 'tok2', '"w"', '"m"', '"{}"', '"z"']) assert.ok(!lines[0].includes(leak), `${leak} in ${lines[0]}`);
  assert.equal((lines[0].match(/\[redacted\]/g) || []).length, 14);
});

test('known-safe names with "token", "pass" or "seed" in them are not redacted', () => {
  const { log, lines } = capture('info');
  const ADDR = (b) => `0x${b.repeat(20)}`;
  const safe = {
    token: ADDR('a1'), tokens: 3, tokenAddress: ADDR('aa'), tokenAddr: ADDR('ab'), tokenPct: 50, targetTokenPct: 40, startTokenPct: 10, tokenRaw: '12', startTokenRaw: '5',
    tokenDecimals: 18, tokenSymbol: 'ELY', tokenValueShare: 0.4, tokenValue: 1, tokenAmt: 2, tokenAt: 3, tokensBefore: 4, ownToken: ADDR('ac'), storedToken: ADDR('ad'),
    corpusTokens: [ADDR('ae')], corpus_tokens: 2, own_token: ADDR('af'), max_tokens: 100, input_tokens: 7, output_tokens: 8, cache_read_input_tokens: 9,
    cache_creation_input_tokens: 10, inputTokens: 11, toToken: ADDR('b0'), tokenDec: 18,
    pass: true, passes: 2, passed: 3, passing: 1, passthrough: 0, seeded: true, seededAt: 5, seedBalances: 1, seedShadow: 2, keystoreName: 'TRADING_KEYSTORE',
    probation_passed: 1, strategy_probation_pass: 1, authority: 'a', unauthorized: 'u',
  };
  log.info('data', safe);
  assert.ok(!lines[0].includes('[redacted]'), lines[0]);
  const parsed = JSON.parse(lines[0].slice(lines[0].indexOf('{')));
  assert.deepEqual(parsed, safe);
});

test('a 64-hex 0x string next to "key" or "private" is redacted in values and error messages; a tx hash is not', () => {
  const { log, lines } = capture('info');
  const k = `0x${'ab12'.repeat(16)}`;
  const upper = `0X${'CD34'.repeat(16)}`;
  const tx = `0x${'ef56'.repeat(16)}`;
  log.error('bad', { text: `private key ${k} rejected`, other: `key=${k}`, after: `${k} is the private key`, up: `private key: ${upper}`, err: new Error(`invalid private key ${k}`), hash: `tx hash ${tx} mined`, bare: tx });
  assert.ok(!lines[0].includes(k) && !lines[0].includes(upper.slice(2)), lines[0]);
  assert.ok(lines[0].includes(tx), 'a tx hash stays');
  assert.equal(lines[0].split(tx).length - 1, 2);
  assert.match(lines[0], /private key \[redacted\] rejected/);
  const { log: l2, lines: out } = capture('info');
  l2.info(`loaded private key ${k}`);
  assert.ok(!out[0].includes(k));
});

test('a circular structure does not throw: a placeholder is written', () => {
  const { log, lines } = capture('info');
  const a = { name: 'a' };
  a.self = a;
  assert.doesNotThrow(() => log.info('loop', a));
  assert.match(lines[0], /^2026-12-01T00:00:00.000Z INFO \[agent\] loop /);
  assert.match(lines[0], /\[unserializable\]/);
  assert.equal(lines.length, 1);
});

test('a URL in a message or a value keeps its host and loses its path, query and userinfo', () => {
  const { log, lines } = capture('info');
  log.error('read failed: https://node.example/v2/KEY123?apikey=s3 and wss://u:pw@ws.example:8546/KEY456', { err: new Error('failed https://node.example/v2/KEY123'), url: 'http://h.example/x/KEY789' });
  assert.ok(!/KEY\d|s3|pw@/.test(lines[0]), lines[0]);
  for (const host of ['node.example', 'ws.example:8546', 'h.example']) assert.ok(lines[0].includes(host), lines[0]);
});

test('an allowlisted name shows only a boolean, a number or an address: other values are redacted', () => {
  const { log, lines } = capture('info');
  log.info('x', { pass: 'hunter2', token: 'abc', tokenRaw: 'sk-live-xyz' });
  assert.ok(!/hunter2|abc|sk-live/.test(lines[0]), lines[0]);
  assert.equal((lines[0].match(/\[redacted\]/g) || []).length, 3);
  const addr = '0x' + 'ab'.repeat(20);
  const { log: l2, lines: out } = capture('info');
  l2.info('y', { token: addr, pass: false, tokenRaw: '12345', tokensBefore: 7n });
  assert.ok(out[0].includes(addr) && out[0].includes('"pass":false') && out[0].includes('"tokenRaw":"12345"') && out[0].includes('"tokensBefore":"7"'), out[0]);
});

test('an allowlisted name holding a container shows it only when every leaf is a safe value', () => {
  const { log, lines } = capture('info');
  log.info('x', { pass: ['hunter2'], token: { v: 'x' }, tokens: [{ a: 'secret-text' }] });
  assert.ok(!/hunter2|secret-text|"x"/.test(lines[0]), lines[0]);
  assert.equal((lines[0].match(/\[redacted\]/g) || []).length, 3);
  const addr = `0x${'cd'.repeat(20)}`;
  const { log: l2, lines: out } = capture('info');
  l2.info('y', { corpusTokens: [addr, addr], tokens: { a: 1, b: 5, c: false } });
  assert.ok(out[0].includes(`"corpusTokens":["${addr}","${addr}"]`) && out[0].includes('"tokens":{"a":1,"b":5,"c":false}'), out[0]);
});

// Final review of stage 2.1, item 6: the entry files' last line went to stderr with a raw err.message,
// past the log's redaction. A driver or RPC error can carry a URL with its API key.
test('exitOnFailure: the line an entry file prints as it stops is redacted as a log line is, and it exits 1', () => {
  const written = [];
  const exits = [];
  const key = `0x${'ab'.repeat(32)}`;
  exitOnFailure('agent', { stderr: { write: (s) => written.push(s) }, exit: (n) => exits.push(n) })(new Error(`request to https://node.example/v2/KEY123?apikey=s3 failed; private key ${key}`));
  assert.deepEqual(exits, [1]);
  assert.deepEqual(written, ['ELYMM agent stopped: request to https://node.example failed; private key [redacted]\n']);
  const other = [];
  exitOnFailure('API', { stderr: { write: (s) => other.push(s) }, exit: () => {} })('not an Error');
  assert.deepEqual(other, ['ELYMM API stopped: not an Error\n']);
});

test('item 6.1: a bare 64-hex key next to "key" or "private" is redacted, a bare tx hash is not', () => {
  const { redactText } = require('./log');
  const hex = 'ab'.repeat(32);
  assert.ok(!redactText(`privateKey ${hex}`).includes('abab'));
  assert.ok(!redactText(`key=0x${hex}`).includes('abab'));
  assert.equal(redactText(`tx ${hex}`), `tx ${hex}`);
  assert.equal(redactText(`tx 0x${hex}`), `tx 0x${hex}`);
});

test('item 6.3: a decimal string is shown only under a raw name or startToken; hostOnly keeps the punctuation after a URL', () => {
  const { redactText } = require('./log');
  const { log, lines } = capture('info');
  log.info('x', { pass: '123456', token: '999' });
  assert.equal((lines[0].match(/\[redacted\]/g) || []).length, 2, lines[0]);
  const { log: l2, lines: out } = capture('info');
  l2.info('y', { tokenRaw: '12345', startTokenRaw: '5', startToken: '7' });
  assert.ok(out[0].includes('"tokenRaw":"12345"') && out[0].includes('"startTokenRaw":"5"') && out[0].includes('"startToken":"7"'), out[0]);
  assert.equal(redactText('see (https://node.example/k).'), 'see (https://node.example).');
});
