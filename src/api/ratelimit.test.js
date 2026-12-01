'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { rateLimit } = require('./ratelimit');

function call(limiter, ip) {
  const res = { statusCode: 200, headers: {}, body: null };
  res.set = (k, v) => { res.headers[k] = v; return res; };
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (b) => { res.body = b; return res; };
  let passed = false;
  limiter({ ip }, res, () => { passed = true; });
  return { passed, res };
}

test('each address gets perMin requests a minute, then 429 with retry-after until its minute ends', () => {
  let t = 1_000_000;
  const limiter = rateLimit({ perMin: 2, now: () => t });
  assert.equal(call(limiter, '1.1.1.1').passed, true);
  t += 10_000;
  assert.equal(call(limiter, '1.1.1.1').passed, true);
  const third = call(limiter, '1.1.1.1');
  assert.equal(third.passed, false);
  assert.equal(third.res.statusCode, 429);
  assert.equal(third.res.headers['retry-after'], '50');
  assert.equal(third.res.body.error.code, 'rate_limited');
  assert.equal(call(limiter, '2.2.2.2').passed, true, 'another address has its own minute');
  t += 50_000;
  assert.equal(call(limiter, '1.1.1.1').passed, true, 'a new minute');
});
