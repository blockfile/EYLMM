'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bandsSnapshot, lpOf } = require('./snapshot');

test('lpOf reads the opening from the seed tick the pool\'s orientation uses, and only a whole number counts', () => {
  const read = { stage: 4, poolLpFee: 3000, lpFee: 3000, lpLineTick: 1, lpLineHeldSeconds: 2, lpLineHoldSeconds: 3, seedTickLower: 100, seedTickUpper: 200, seedLiquidity: 5n };
  assert.deepEqual(lpOf(read, { quoteIsCurrency0: true }), { stage: 4, poolLpFee: 3000, lpFee: 3000, lpLineTick: 1, lpLineHeldSeconds: 2, lpLineHoldSeconds: 3, openingTick: 200, seedLiquidity: '5' });
  assert.equal(lpOf(read, { quoteIsCurrency0: false }).openingTick, 100);
  assert.equal(lpOf({ ...read, seedTickUpper: 1n }, { quoteIsCurrency0: true }).openingTick, null, 'a bigint tick is not a whole Number');
  assert.deepEqual(lpOf({}, { quoteIsCurrency0: true }), { stage: null, poolLpFee: null, lpFee: null, lpLineTick: null, lpLineHeldSeconds: null, lpLineHoldSeconds: null, openingTick: null, seedLiquidity: null });
});

test('bandsSnapshot carries the book as strings and the cap only when it is a number', () => {
  const valued = { book: { idle: { quoteRaw: 1n, tokenRaw: 2n }, positions: { quoteRaw: 3n, tokenRaw: 4n }, uncollected: { quoteRaw: 5n, tokenRaw: 6n } }, degraded: 0 };
  assert.deepEqual(bandsSnapshot(valued, { bandBookQuote: 9, rho: 0.5 }, 40), {
    valueQuote: 9, capPct: 40, rho: 0.5, idleQuoteRaw: '1', idleTokenRaw: '2', positionsQuoteRaw: '3', positionsTokenRaw: '4', uncollectedQuoteRaw: '5', uncollectedTokenRaw: '6', degraded: false,
  });
  assert.equal(bandsSnapshot(valued, { bandBookQuote: 9, rho: 0.5 }, undefined).capPct, null);
});
