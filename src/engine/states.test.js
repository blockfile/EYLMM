'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { STATE_TABLE, rowFor } = require('./states');
const { STATE_ORDER } = require('../intel/merge');

test('the multipliers are the spec 5.1 table', () => {
  assert.deepEqual(STATE_TABLE.calm, { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true });
  assert.deepEqual(STATE_TABLE.trending_up, { thresholdMult: 1.25, sizeMult: 0.75, allowBuys: true, allowSells: true });
  assert.deepEqual(STATE_TABLE.trending_down, { thresholdMult: 1.5, sizeMult: 0.5, allowBuys: false, allowSells: true });
  assert.deepEqual(STATE_TABLE.thin, { thresholdMult: 1.5, sizeMult: 0.5, allowBuys: true, allowSells: true });
  assert.deepEqual(STATE_TABLE.volatile, { thresholdMult: 2, sizeMult: 0.5, allowBuys: true, allowSells: true });
});

test('manipulated and unknown never trade', () => {
  for (const s of ['manipulated', 'unknown']) {
    assert.deepEqual(STATE_TABLE[s], { thresholdMult: null, sizeMult: 0, allowBuys: false, allowSells: false });
  }
});

test('every state has a frozen row, and an unrecognised state gets the unknown row', () => {
  for (const s of STATE_ORDER) assert.ok(Object.isFrozen(STATE_TABLE[s]), s);
  assert.ok(Object.isFrozen(STATE_TABLE));
  assert.equal(rowFor('sideways'), STATE_TABLE.unknown);
  assert.equal(rowFor('calm'), STATE_TABLE.calm);
});
