'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { requireOperator, fingerprint } = require('./auth');
const { liveConfig } = require('../../test/helpers/liveWorld');

function call(mw, key) {
  const res = { statusCode: 200, body: null };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  const req = { get: (h) => (h.toLowerCase() === 'x-api-key' ? key : undefined) };
  let passed = false;
  mw(req, res, () => { passed = true; });
  return { passed, res, req };
}

test('fingerprint is the first 8 hex of sha256(key)', () => {
  assert.equal(fingerprint('k'), crypto.createHash('sha256').update('k').digest('hex').slice(0, 8));
});

test('without OPERATOR_API_KEY every operator route answers 503 operator_disabled', () => {
  const r = call(requireOperator(liveConfig()), 'anything');
  assert.equal(r.passed, false);
  assert.deepEqual([r.res.statusCode, r.res.body.error.code], [503, 'operator_disabled']);
});

test('a missing or wrong key is 401, whatever its length; the right key passes with its fingerprint', () => {
  const mw = requireOperator(liveConfig({ OPERATOR_API_KEY: 'correct horse battery staple' }));
  for (const key of [undefined, '', 'x', 'correct horse battery stapl', 'correct horse battery staple!']) {
    const r = call(mw, key);
    assert.equal(r.passed, false, String(key));
    assert.deepEqual([r.res.statusCode, r.res.body.error.code], [401, 'unauthorized']);
  }
  const ok = call(mw, 'correct horse battery staple');
  assert.equal(ok.passed, true);
  assert.deepEqual(ok.req.operator, { by: fingerprint('correct horse battery staple') });
});
