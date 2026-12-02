'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { STATE_TABLE, STATE_ORDER, rowFor } = require('./states');

test('the multipliers are the spec 5.1 table', () => {
  assert.deepEqual(STATE_TABLE.calm, { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true });
  assert.deepEqual(STATE_TABLE.trending_up, { thresholdMult: 1.25, sizeMult: 0.75, allowBuys: true, allowSells: true });
  assert.deepEqual(STATE_TABLE.trending_down, { thresholdMult: 1.5, sizeMult: 0.5, allowBuys: false, allowSells: true });
  assert.deepEqual(STATE_TABLE.thin, { thresholdMult: 1.5, sizeMult: 0.5, allowBuys: true, allowSells: true });
  assert.deepEqual(STATE_TABLE.volatile, { thresholdMult: 2, sizeMult: 0.5, allowBuys: true, allowSells: true });
});

test('the order runs from most to least careful', () => {
  assert.deepEqual([...STATE_ORDER], ['manipulated', 'unknown', 'volatile', 'thin', 'trending_down', 'trending_up', 'calm']);
  assert.ok(Object.isFrozen(STATE_ORDER));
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

test('rowFor reads a strategy table for the learnable rows, never for manipulated or unknown, and fails closed', () => {
  const table = {
    trending_down: { thresholdMult: 2, sizeMult: 0.25, allowBuys: true, allowSells: true },
    manipulated: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true },
    unknown: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true },
  };
  assert.equal(rowFor('trending_down', table), table.trending_down);
  assert.equal(rowFor('manipulated', table), STATE_TABLE.manipulated);
  assert.equal(rowFor('unknown', table), STATE_TABLE.unknown);
  assert.equal(rowFor('calm', table), STATE_TABLE.unknown, 'a state the table does not name');
  assert.equal(rowFor('toString', table), STATE_TABLE.unknown, 'own keys only');
  assert.equal(rowFor('calm', null), STATE_TABLE.calm, 'no table: stage 1');
  assert.equal(rowFor('calm'), STATE_TABLE.calm);
});
