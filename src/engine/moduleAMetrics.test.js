'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const MA = require('./moduleAMetrics');
const { minuteCandles, quoteOf, isSide, inWindow } = require('./moduleBMetrics');
const { isOurs } = require('../market/metrics');

// Module A's measurements (Module A plan, Task 2; V2.0 9.2, 9.3, 9.4). Minute F0 starts at F0 x 60.
const F0 = 1000;
const US = '0x00000000000000000000000000000000000000d4';
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const C = '0x00000000000000000000000000000000000000c3';
const OWNER = '0x00000000000000000000000000000000000000e0';
const sw = (sec, trader, side, quote, priceAfter = null) => ({
  txHash: `0x${sec.toString(16)}`, blockNumber: sec, logIndex: 0, blockTime: sec, trader, side, quote, ours: trader === US, priceAfter,
});
const fixed = (xs, d = 4) => xs.map((x) => (x === null ? null : x.toFixed(d)));

test('the windows, and the functions Module A shares with Module B and the metrics', () => {
  assert.deepEqual(MA.A_WINDOWS, { w5m: 300, w15m: 900, w30m: 1800, w1h: 3600, w6h: 21600, w24h: 86400, w7d: 604800 });
  assert.ok(Object.isFrozen(MA.A_WINDOWS));
  assert.equal(typeof minuteCandles, 'function');
  assert.equal(quoteOf({ quote: '-2.5' }), 2.5);
  assert.deepEqual([isSide({ side: 'sell' }), isSide({ side: 'mint' })], [true, false]);
  assert.deepEqual([inWindow({ blockTime: 60 }, 60, 120), inWindow({ blockTime: 120 }, 60, 120)], [true, false]);
  assert.equal(isOurs({ trader: US.toUpperCase().replace('0X', '0x') }, US), true);
});

test('sliceFrom: the swaps from a second on, by binary search over chain order', () => {
  const swaps = [sw(100, A, 'buy', 1), sw(160, B, 'sell', 1), sw(160, C, 'sell', 1), sw(220, A, 'buy', 1)];
  assert.deepEqual(MA.sliceFrom(swaps, 160).map((s) => s.trader), [B, C, A]);
  assert.deepEqual(MA.sliceFrom(swaps, 161).map((s) => s.trader), [A]);
  assert.deepEqual(MA.sliceFrom(swaps, 0), swaps);
  assert.deepEqual(MA.sliceFrom(swaps, 221), []);
  assert.deepEqual(MA.sliceFrom([], 5), []);
  assert.equal(MA.sliceFrom(null, 0), null, 'not a list: returned as it is, for the measurements to refuse');
});

test('1-min closes carry the last price forward; before the first price they are null; masking hides uncovered minutes (V2.0 9.2)', () => {
  const swaps = [sw(F0 * 60 + 90, A, 'sell', 1, 0.95), sw(F0 * 60 + 200, B, 'buy', 1, 1.1)];
  assert.deepEqual(MA.closesOf({ swaps, prevPrice: null, firstMinute: F0, count: 5 }), [null, 0.95, 0.95, 1.1, 1.1]);
  const withPrev = MA.closesOf({ swaps, prevPrice: 1, firstMinute: F0, count: 5 });
  assert.deepEqual(withPrev, [1, 0.95, 0.95, 1.1, 1.1]);
  assert.deepEqual(MA.maskBefore(withPrev, F0, F0 + 2), [null, null, 0.95, 1.1, 1.1]);
});

test('highs and lows: inclusive minutes, the latest of equal values, null with no known close', () => {
  const closes = [1, 3, null, 3, 0.5];
  assert.deepEqual(MA.highOf(closes, F0, F0, F0 + 4), { value: 3, minute: F0 + 3 });
  assert.deepEqual(MA.lowOf(closes, F0, F0, F0 + 3), { value: 1, minute: F0 });
  assert.deepEqual(MA.lowOf(closes, F0, F0 - 9, F0 + 99), { value: 0.5, minute: F0 + 4 }, 'clamped to the series');
  assert.equal(MA.highOf([null, null], F0, F0, F0 + 1), null);
});

test('V2.0 16.4: p_out takes Module B\'s 2.45% of lifts out, so the raw low of 96 is 93.7', () => {
  const pOut = MA.pOutOf({ closes: [150, 96], firstMinute: F0, hMinute: F0, lifts: [{ minute: F0 + 1, lift: Math.log(1.0245) }] });
  assert.deepEqual(fixed(pOut, 1), ['150.0', '93.7']);
});

test('p_out: our buys\' lifts from after the high on, our sells left in; an unknown lift makes the rest unknown (V2.0 9.4)', () => {
  const swaps = [sw(F0 * 60 + 70, US, 'buy', 5, 1.1), sw(F0 * 60 + 130, B, 'sell', 2, 1.0), sw(F0 * 60 + 190, A, 'buy', 9, 1.2)];
  const closes = MA.closesOf({ swaps, prevPrice: 1, firstMinute: F0, count: 4 });
  const lifts = MA.ownLifts({ swaps, prevPrice: 1, ourAddress: US });
  assert.deepEqual(lifts.map((l) => [l.minute, l.lift.toFixed(6)]), [[F0 + 1, Math.log(1.1).toFixed(6)]]);
  assert.deepEqual(fixed(MA.pOutOf({ closes, firstMinute: F0, hMinute: F0, lifts })), ['1.0000', '1.0000', '0.9091', '1.0909']);
  assert.deepEqual(MA.pOutOf({ closes, firstMinute: F0, hMinute: F0 + 1, lifts }), closes, 'a lift at or before the high is not taken out');
  const blind = [sw(F0 * 60 + 70, B, 'sell', 1, null), sw(F0 * 60 + 71, US, 'buy', 5, 1.1)];
  const blindLifts = MA.ownLifts({ swaps: blind, prevPrice: 1, ourAddress: US });
  assert.deepEqual(blindLifts, [{ minute: F0 + 1, lift: null }]);
  assert.deepEqual(MA.pOutOf({ closes: [1, 1.1, 1.1], firstMinute: F0, hMinute: F0, lifts: blindLifts }), [1, null, null]);
  assert.deepEqual(MA.pOutOf({ closes: [1, 2], firstMinute: F0, hMinute: null, lifts }), [1, 2], 'with no high, p_out is the close');
  // Three of our buys: one at F0+2, two in one minute at F0+3. Each lift is against the price after
  // the swap before it, and lifts in one minute add up.
  const at = (minute, sec, trader, side, price) => sw(minute * 60 + sec, trader, side, 1, price);
  const three = [
    at(F0, 10, A, 'buy', 2.0), at(F0 + 1, 10, B, 'sell', 1.5),
    at(F0 + 2, 10, US, 'buy', 1.65), at(F0 + 2, 20, B, 'sell', 1.4),
    at(F0 + 3, 10, US, 'buy', 1.54), at(F0 + 3, 20, US, 'buy', 1.617), at(F0 + 4, 10, B, 'sell', 1.3),
  ];
  const threeLifts = MA.ownLifts({ swaps: three, prevPrice: 1, ourAddress: US });
  assert.deepEqual(threeLifts.map((l) => [l.minute, Math.exp(l.lift).toFixed(5)]), [[F0 + 2, '1.10000'], [F0 + 3, '1.10000'], [F0 + 3, '1.05000']]);
  const threeCloses = MA.closesOf({ swaps: three, prevPrice: 1, firstMinute: F0, count: 5 });
  assert.deepEqual(fixed(MA.pOutOf({ closes: threeCloses, firstMinute: F0, hMinute: F0, lifts: threeLifts }), 5), ['2.00000', '1.50000', '1.27273', '1.27273', '1.02322']);
});

test('organic flow: never ours or the owner\'s; counts and wallets only from qualifying swaps; the largest seller\'s share and silence (V2.0 9.3 H3, H4, H6, H8)', () => {
  const from = F0 * 60;
  const swaps = [
    sw(from + 10, A, 'buy', 2), sw(from + 20, B, 'sell', 3), sw(from + 30, C, 'sell', 0.5),
    sw(from + 40, US, 'buy', 50), sw(from + 50, OWNER, 'sell', 40), sw(from + 300, A, 'buy', 9),
  ];
  const f = MA.flowOf({ swaps, from, to: from + 300, ourAddress: US, excluded: [OWNER], minSwapQuote: 1 });
  assert.deepEqual([f.v, f.b, f.s, f.n, f.u], [5.5, 2, 3.5, 2, 2]);
  assert.deepEqual([...f.sellers.entries()], [[B, { s: 3, lastSec: from + 20 }], [C, { s: 0.5, lastSec: from + 30 }]]);
  const spread = MA.sellerSpread(f, from + 140, 2);
  assert.deepEqual([spread.share.toFixed(4), spread.silentMin, spread.sells], [(3 / 3.5).toFixed(4), 2, 3.5]);
  const tie = MA.flowOf({ swaps: [sw(from, A, 'sell', 2), sw(from + 600, B, 'sell', 2)], from, to: from + 900, ourAddress: US, excluded: [], minSwapQuote: 1 });
  assert.equal(MA.sellerSpread(tie, from + 900, 2).silentMin, 5, 'equal sellers: the one that sold last');
  assert.deepEqual(MA.sellerSpread(MA.flowOf({ swaps: [], from, to: from + 60, ourAddress: US, excluded: [], minSwapQuote: 1 }), from + 60, 1), { share: null, silentMin: null, sells: 0 });
});

test('the largest seller\'s share needs the minimum sample: one qualifying sell among dust is no share (V2.0 7.3, 9.3 H8)', () => {
  const from = F0 * 60;
  const dust = [sw(from + 10, A, 'sell', 2), ...[11, 12, 13, 14].map((d) => sw(from + d, B, 'sell', 0.1))];
  const f = MA.flowOf({ swaps: dust, from, to: from + 60, ourAddress: US, excluded: [], minSwapQuote: 1 });
  assert.equal(f.n, 1, 'only the sell of 2 qualifies');
  const thin = MA.sellerSpread(f, from + 60, 3);
  assert.deepEqual([thin.share, thin.silentMin, thin.sells.toFixed(4)], [null, null, '2.4000'], 'the sells are still shown');
  const g = MA.flowOf({ swaps: [...dust, sw(from + 20, C, 'buy', 1), sw(from + 30, C, 'sell', 1)], from, to: from + 60, ourAddress: US, excluded: [], minSwapQuote: 1 });
  assert.equal(g.n, 3);
  const full = MA.sellerSpread(g, from + 60, 3);
  assert.deepEqual([full.share.toFixed(4), full.silentMin.toFixed(4)], [(2 / 3.4).toFixed(4), (50 / 60).toFixed(4)]);
});

test('organic flow refuses what it cannot read: a list of swaps and a list of addresses', () => {
  assert.equal(MA.flowOf({ swaps: null, from: 0, to: 60, ourAddress: US, excluded: [], minSwapQuote: 1 }), null);
  assert.equal(MA.flowOf({ swaps: [], from: 0, to: 60, ourAddress: US, excluded: 'nobody', minSwapQuote: 1 }), null);
  assert.equal(MA.sellerSpread(null, 60, 3), null);
});

test('F: organic net buying summed over the green 1-min candles of the last 24 h, per hour (V2.0 9.3 H1)', () => {
  const M = F0 + 2000;
  const first = M - 1500;
  const at = (minute, s) => sw(minute * 60 + 30, s.trader, s.side, s.quote, s.price);
  const swaps = [
    at(M - 1450, { trader: A, side: 'buy', quote: 99, price: 2 }), // green, but 24 h 10 min ago
    at(M - 1449, { trader: B, side: 'sell', quote: 1, price: 1 }), // red, and back to 1
    at(M - 10, { trader: A, side: 'buy', quote: 12, price: 1.1 }), // green, net +12
    at(M - 5, { trader: A, side: 'buy', quote: 5, price: 1.2 }), at(M - 5, { trader: B, side: 'sell', quote: 6, price: 1.05 }), // red
    at(M - 3, { trader: B, side: 'sell', quote: 1, price: 1.0 }), at(M - 3, { trader: US, side: 'buy', quote: 30, price: 1.3 }), // green, organic net -1
  ];
  const closes = MA.closesOf({ swaps, prevPrice: 1, firstMinute: first, count: M - first + 1 });
  assert.equal(MA.greenFlowPerHour({ swaps, closes, firstMinute: first, M, ourAddress: US, excluded: [] }), 0.5);
  assert.equal(MA.greenFlowPerHour({ swaps, closes, firstMinute: first, M, ourAddress: US, excluded: 7 }), null);
});

test('σ: the RMS of 60 one-minute log returns; anything short of 61 known closes is null (V2.0 9.3 H7)', () => {
  assert.equal(MA.rmsOf(new Array(61).fill(2)), 0);
  const zigzag = Array.from({ length: 61 }, (_, j) => (j % 2 ? 1.02 : 1));
  assert.equal(MA.rmsOf(zigzag).toFixed(6), Math.log(1.02).toFixed(6));
  assert.equal(MA.rmsOf(new Array(60).fill(1)), null);
  assert.equal(MA.rmsOf([...new Array(60).fill(1), null]), null);
});

test('own sells (the trading wallet and the excluded wallets) against every sell since the high (V2.0 9.2 rule 5, 7.1); the removable share of in-range liquidity (V2.0 9.3 H2)', () => {
  const from = F0 * 60;
  const swaps = [sw(from + 1, US, 'sell', 11), sw(from + 2, A, 'sell', 50), sw(from + 3, OWNER, 'sell', 39), sw(from + 4, US, 'buy', 70), sw(from - 1, US, 'sell', 500)];
  assert.deepEqual(MA.sellsOf({ swaps, from, to: from + 60, ourAddress: US, excluded: [OWNER] }), { own: 50, all: 100 });
  assert.deepEqual(MA.sellsOf({ swaps, from, to: from + 60, ourAddress: US, excluded: [] }), { own: 11, all: 100 });
  assert.equal(MA.sellsOf({ swaps, from, to: from + 60, ourAddress: US, excluded: 'nobody' }), null);
  const pool = { seedLiquidity: 75n, seedTickLower: -100, seedTickUpper: 100, activeLiquidity: 100n, tick: 5 };
  assert.equal(MA.removableShare(pool), 0.25);
  assert.equal(MA.removableShare({ ...pool, seedLiquidity: 100n }), 0);
  assert.equal(MA.removableShare({ ...pool, tick: 100 }), 1, 'the seed out of range: none of the active liquidity is the seed');
  assert.equal(MA.removableShare({ ...pool, activeLiquidity: 0n }), 0, 'no liquidity, nothing to pull');
  assert.equal(MA.removableShare({ ...pool, seedLiquidity: 75 }), null);
  assert.equal(MA.removableShare({ ...pool, tick: 'x' }), null);
});
