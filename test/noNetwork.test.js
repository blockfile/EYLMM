'use strict';
// M14 (final review): no test may reach the network. `npm test` preloads test/helpers/noNetwork.js
// (--import), which refuses any fetch and any http or https request to a host that is not loopback
// (mongodb-memory-server's download host excepted, should its binary ever be missing). Required here
// too, so this file is guarded even when run on its own. The refused hosts are reserved ones
// (RFC 5737 documentation addresses and the .invalid TLD), so even a broken guard reaches no real host.
// Read before this file loads the guard itself (N5): only the preload can have set it by now.
const PRELOADED = globalThis[Symbol.for('elymm.test.networkGuard')] === true;
const fs = require('fs');
const path = require('path');
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const https = require('https');
const net = require('net');
const tls = require('tls');
const http2 = require('http2');
const { installed, isAllowedHost } = require('./helpers/noNetwork');

test('M14: the network guard is on in every test process', () => {
  assert.equal(installed(), true);
  assert.equal(globalThis.fetch.name, 'guardedFetch');
});

// N5 (final re-review): the file above loads the guard itself, so it could not tell a dropped
// `--import`. This one reads what the preload left before anything here loaded it, and the script.
// Outside `npm test` (a single file run by hand) there is no preload to find; the script check below
// still catches a dropped `--import`, so only that half runs then.
test('N5: npm test preloads the guard: it was on before this file loaded it, and the test script names it', () => {
  if (process.env.npm_lifecycle_event === 'test') assert.equal(PRELOADED, true, 'the guard was not preloaded: run the tests with npm test (node --test --import ./test/helpers/noNetwork.js)');
  const { scripts } = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8'));
  assert.match(scripts.test, /--import \.\/test\/helpers\/noNetwork\.js/);
});

test('N5: raw sockets to a non-loopback host are refused too: net, tls and http2', async () => {
  assert.throws(() => net.connect({ host: '192.0.2.10', port: 80 }), /network guard: net connection to 192\.0\.2\.10 refused/);
  assert.throws(() => net.createConnection(443, '198.51.100.20'), /network guard/);
  assert.throws(() => tls.connect(443, 'guard-test.invalid'), /network guard: tls connection to guard-test\.invalid refused/);
  assert.throws(() => tls.connect({ host: '203.0.113.7', port: 443 }), /network guard/);
  assert.throws(() => http2.connect('https://rpc.guard-test.invalid'), /network guard: http2 connection to rpc\.guard-test\.invalid refused/);
  // Loopback still connects.
  const server = net.createServer((sock) => sock.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const got = await new Promise((resolve, reject) => {
      const sock = net.connect({ host: '127.0.0.1', port: server.address().port });
      let data = '';
      sock.on('data', (d) => { data += d; });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
    assert.equal(got, 'ok');
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('M14: fetch, http and https to a non-loopback host are refused before any connection', async () => {
  await assert.rejects(globalThis.fetch('https://rpc.guard-test.invalid', { method: 'POST', body: '{}' }), /network guard: fetch to rpc\.guard-test\.invalid refused/);
  await assert.rejects(globalThis.fetch(new URL('http://203.0.113.7:8545/')), /network guard/);
  assert.throws(() => https.request('https://api.guard-test.invalid/v1/messages'), /network guard: https request to api\.guard-test\.invalid refused/);
  assert.throws(() => http.get({ host: '192.0.2.11', path: '/' }), /network guard: http request to 192\.0\.2\.11 refused/);
  assert.throws(() => https.get({ hostname: 'rpc2.guard-test.invalid' }), /network guard/);
});

test('M14: loopback and the mongod download host are allowed', async () => {
  for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '::1', '[::1]', 'fastdl.mongodb.org']) assert.equal(isAllowedHost(h), true, h);
  for (const h of ['example.com', '10.0.0.1', '0.0.0.0', 'localhost.example.com']) assert.equal(isAllowedHost(h), false, h);
  // A local server answers through the guard.
  const server = http.createServer((req, res) => res.end('ok'));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    const res = await globalThis.fetch(`http://127.0.0.1:${server.address().port}/`);
    assert.equal(await res.text(), 'ok');
  } finally {
    await new Promise((r) => server.close(r));
  }
});
