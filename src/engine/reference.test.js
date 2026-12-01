'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { updateRef } = require('./reference');

const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} is not ${b}`);

test('the first good mid seeds the reference', () => {
  assert.deepEqual(updateRef(null, 2, 1000, 30), { value: 2, blockTime: 1000 });
});

test('after one half-life the reference has moved halfway to mid', () => {
  const r = updateRef({ value: 1, blockTime: 0 }, 2, 1800, 30);
  close(r.value, 1.5);
  assert.equal(r.blockTime, 1800);
});

test('two half-lives move it three quarters, in one step or in two', () => {
  close(updateRef({ value: 1, blockTime: 0 }, 2, 3600, 30).value, 1.75);
  close(updateRef(updateRef({ value: 1, blockTime: 0 }, 2, 1800, 30), 2, 3600, 30).value, 1.75);
});

test('no time passing, or a block from the past, leaves it unchanged', () => {
  const prev = { value: 1, blockTime: 1000 };
  assert.deepEqual(updateRef(prev, 5, 1000, 30), prev);
  assert.deepEqual(updateRef(prev, 5, 900, 30), prev);
});

test('a bad mid is ignored', () => {
  const prev = { value: 1, blockTime: 1000 };
  for (const bad of [0, -1, NaN, Infinity]) assert.deepEqual(updateRef(prev, bad, 2000, 30), prev);
  assert.equal(updateRef(null, NaN, 2000, 30), null);
});
