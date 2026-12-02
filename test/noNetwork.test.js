'use strict';
// M14 (final review): no test may reach the network. `npm test` preloads test/helpers/noNetwork.js
// (--import), which refuses any fetch and any http or https request to a host that is not loopback
// (mongodb-memory-server's download host excepted, should its binary ever be missing). Required here
// too, so this file is guarded even when run on its own.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const https = require('https');
const { installed, isAllowedHost } = require('./helpers/noNetwork');

test('M14: the network guard is on in every test process', () => {
  assert.equal(installed(), true);
  assert.equal(globalThis.fetch.name, 'guardedFetch');
});

test('M14: fetch, http and https to a non-loopback host are refused before any connection', async () => {
  await assert.rejects(globalThis.fetch('https://rpc.montramarkets.xyz', { method: 'POST', body: '{}' }), /network guard: fetch to rpc\.montramarkets\.xyz refused/);
  await assert.rejects(globalThis.fetch(new URL('http://203.0.113.7:8545/')), /network guard/);
  assert.throws(() => https.request('https://api.anthropic.com/v1/messages'), /network guard: https request to api\.anthropic\.com refused/);
  assert.throws(() => http.get({ host: 'example.com', path: '/' }), /network guard: http request to example\.com refused/);
  assert.throws(() => https.get({ hostname: 'rpc.elysium.kinetiq.xyz' }), /network guard/);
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
