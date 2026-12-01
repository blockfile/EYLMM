'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { seededRandom } = require('./random');

const take = (rand, n) => Array.from({ length: n }, () => rand());

test('the same seed gives the same sequence, another seed another one', () => {
  assert.deepEqual(take(seededRandom('c12'), 50), take(seededRandom('c12'), 50));
  assert.notDeepEqual(take(seededRandom('c12'), 50), take(seededRandom('c13'), 50));
});

test('the sequence is pinned: sha256 of the seed into sfc32, so a stored cycle can be replayed on any machine', () => {
  assert.deepEqual(take(seededRandom('c1'), 3), [0.9577632506843656, 0.22551806434057653, 0.9254435047041625]);
});

test('values lie in [0, 1) and spread evenly over it', () => {
  const xs = take(seededRandom('spread'), 100_000);
  assert.ok(xs.every((x) => x >= 0 && x < 1));
  const mean = xs.reduce((s, x) => s + x, 0) / xs.length;
  assert.ok(Math.abs(mean - 0.5) < 0.01, `mean ${mean}`);
  const deciles = new Array(10).fill(0);
  for (const x of xs) deciles[Math.floor(x * 10)] += 1;
  for (const n of deciles) assert.ok(n > 9500 && n < 10500, `decile count ${n}`);
});

test('a seed that is not a non-empty string is refused', () => {
  for (const bad of ['', null, undefined, 42, {}]) assert.throws(() => seededRandom(bad), /seed must be a non-empty string/);
});
