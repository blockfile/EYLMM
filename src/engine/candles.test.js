'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ownTradesOf, excludedTradesOf, counterTraders, buildCandles, ownVwap, jitterFor } = require('./candles');

const US = '0x00000000000000000000000000000000000000aa';
const BOB = '0x0000000000000000000000000000000000000b0b';
const EVE = '0x0000000000000000000000000000000000000e5e';
const T0 = 6000; // minute 100 starts here
const swap = (blockTime, trader, side, quote, priceAfter = 1) => ({ blockTime, trader, side, quote, priceAfter, ours: false });
const point = (blockTime, mid) => ({ blockTime, mid });

test('ownTradesOf keeps filled buys and sells with a time, oldest first, and nulls a quote or price it cannot read', () => {
  const rows = [
    { side: 'sell', status: 'filled', blockTime: 200, price: 2, quote: 10 },
    { side: 'buy', status: 'filled', blockTime: 100, price: 1, quote: 5 },
    { side: 'buy', status: 'reverted', blockTime: 150, price: 1, quote: 5 },
    { side: 'buy', status: 'pending', blockTime: null, price: 1, quote: 5 },
    { side: 'buy', status: 'filled', blockTime: null, at: new Date(300_000), price: null, quote: 0 },
    { side: 'buy', status: 'filled', blockTime: null, at: 'never', price: 1, quote: 5 },
    { side: 'hold', status: 'filled', blockTime: 120, price: 1, quote: 5 },
  ];
  assert.deepEqual(ownTradesOf(rows, { quoteOf: (t) => t.quote }), [
    { side: 'buy', time: 100, quote: 5, price: 1 },
    { side: 'sell', time: 200, quote: 10, price: 2 },
    { side: 'buy', time: 300, quote: null, price: null },
  ]);
  assert.deepEqual(ownTradesOf(rows, { quoteOf: (t) => t.quote, sinceSec: 150 }).map((t) => t.time), [200, 300]);
  assert.deepEqual(ownTradesOf(null), []);
});

test('counterTraders: a trader who took the other side soon after our trades, often enough, is marked', () => {
  const ownTrades = [{ side: 'buy', time: 1000 }, { side: 'buy', time: 2000 }, { side: 'sell', time: 3000 }];
  const swaps = [
    swap(1010, EVE, 'sell', 5), swap(1020, EVE, 'sell', 5), // two swaps after one trade of ours: one hit
    swap(2100, EVE, 'sell', 5),
    swap(3060, EVE, 'buy', 5),
    swap(1010, BOB, 'sell', 5), // once only
    swap(2050, BOB, 'buy', 5), // the same side as ours: not against us
    swap(3500, BOB, 'buy', 5), // too late
  ];
  const args = { swaps, ownTrades, nowSec: 4000, reactSec: 120, minHits: 3, lookbackSec: 3600, ourAddress: US };
  assert.deepEqual([...counterTraders(args)], [EVE]);
  assert.deepEqual([...counterTraders({ ...args, minHits: 1 })].sort(), [BOB, EVE].sort());
  assert.deepEqual([...counterTraders({ ...args, lookbackSec: 1500 })], [], 'older trades of ours fall out of the window');
  assert.deepEqual([...counterTraders({ ...args, reactSec: 5 })], []);
});

test('counterTraders never marks our own address, whatever its case, nor a swap flagged ours', () => {
  const ownTrades = [{ side: 'buy', time: 1000 }];
  const swaps = [swap(1010, US.toUpperCase().replace('0X', '0x'), 'sell', 5), { ...swap(1011, BOB, 'sell', 5), ours: true }];
  assert.equal(counterTraders({ swaps, ownTrades, nowSec: 2000, reactSec: 120, minHits: 1, lookbackSec: 3600, ourAddress: US }).size, 0);
});

test('buildCandles: closed minutes only, each opening at the close before it, with volumes split three ways', () => {
  const points = [point(T0 - 30, 100), point(T0 + 10, 99), point(T0 + 50, 98), point(T0 + 70, 98.5), point(T0 + 130, 97)];
  const swaps = [
    swap(T0 + 20, BOB, 'sell', 40, 98.5), swap(T0 + 30, EVE, 'sell', 7, 98.2), swap(T0 + 40, BOB, 'buy', 10, 98.4),
    swap(T0 + 80, BOB, 'buy', 25, 99.5), { ...swap(T0 + 90, US, 'buy', 99, 99.6), ours: true },
    swap(T0 + 125, BOB, 'sell', 1000, 90), // the minute still open: not a candle yet
  ];
  const ownTrades = [{ side: 'buy', time: T0 + 85, quote: 12, price: 99 }, { side: 'sell', time: T0 + 15, quote: 3, price: 99 }];
  const candles = buildCandles({ points, swaps, ownTrades, nowSec: T0 + 135, count: 2, ourAddress: US, counters: new Set([EVE]) });
  assert.deepEqual(candles, [
    { minute: 100, open: 100, close: 98, high: 100, low: 98, outBuy: 10, outSell: 40, counterBuy: 0, counterSell: 7, ourBuy: 0, ourSell: 3 },
    { minute: 101, open: 98, close: 99.6, high: 99.6, low: 98, outBuy: 25, outSell: 0, counterBuy: 0, counterSell: 0, ourBuy: 12, ourSell: 0 },
  ]);
});

test('buildCandles: a minute with no price is a gap, and the candle after it opens at its own first price', () => {
  const points = [point(T0 + 5, 100), point(T0 + 125, 90), point(T0 + 170, 91)];
  const candles = buildCandles({ points, swaps: [], nowSec: T0 + 185, count: 3 });
  assert.equal(candles[1], null);
  assert.deepEqual([candles[0].open, candles[0].close], [100, 100], 'no price before it: it opens at its own first');
  assert.deepEqual([candles[2].open, candles[2].close], [90, 91], 'not at the stale 100');
  assert.deepEqual(buildCandles({ points: [], swaps: [], nowSec: T0, count: 2 }), [null, null]);
});

test('buildCandles ignores prices that are not numbers above 0', () => {
  const points = [point(T0 + 5, 100), point(T0 + 10, NaN), point(T0 + 15, 0), point(T0 + 20, -3)];
  const [c] = buildCandles({ points, swaps: [swap(T0 + 30, BOB, 'buy', 5, null)], nowSec: T0 + 60, count: 1 });
  assert.deepEqual([c.open, c.close, c.high, c.low, c.outBuy], [100, 100, 100, 100, 5]);
});

test('ownVwap: the quote-weighted price of one side since a time, null when there is none', () => {
  const own = [
    { side: 'sell', time: 100, quote: 10, price: 2 }, { side: 'sell', time: 200, quote: 30, price: 4 },
    { side: 'buy', time: 150, quote: 50, price: 9 }, { side: 'sell', time: 250, quote: null, price: null },
  ];
  assert.equal(ownVwap(own, 'sell', 0), 40 / (10 / 2 + 30 / 4));
  assert.equal(ownVwap(own, 'sell', 150), 4);
  assert.equal(ownVwap(own, 'sell', 300), null);
  assert.equal(ownVwap([], 'buy', 0), null);
});

test('jitterFor: the same for a minute, different between minutes and salts, within its bounds, and only ever smaller', () => {
  const salt = Buffer.alloc(32, 7);
  const opts = { delayMaxSec: 20, sizePct: 25 };
  assert.deepEqual(jitterFor(500, salt, opts), jitterFor(500, salt, opts));
  const seen = new Set();
  for (let m = 0; m < 400; m += 1) {
    const j = jitterFor(m, salt, opts);
    assert.ok(Number.isInteger(j.delaySec) && j.delaySec >= 0 && j.delaySec <= 20, `delay ${j.delaySec}`);
    assert.ok(j.size > 0.75 - 1e-12 && j.size <= 1, `size ${j.size}`);
    seen.add(j.delaySec);
  }
  assert.ok(seen.size > 10, 'the delays spread over the range');
  assert.notDeepEqual(jitterFor(500, salt, opts), jitterFor(500, Buffer.alloc(32, 8), opts));
  assert.deepEqual(jitterFor(500, salt, { delayMaxSec: 0, sizePct: 0 }), { delaySec: 0, size: 1 });
});

// EXCLUDED_WALLETS (2026-12-08): the owner's own wallets (dev, cold, team) are never market flow.
const OWNER = '0x0000000000000000000000000000000000000c0c';
const OWNER_MIXED = '0x0000000000000000000000000000000000000C0C';

test('buildCandles: an excluded wallet\'s swaps move the price but are neither outside nor counter-trader flow', () => {
  const points = [point(T0 - 30, 100)];
  const swaps = [
    swap(T0 + 10, OWNER, 'buy', 500, 103), // the owner's buy alone makes the candle green
    swap(T0 + 20, BOB, 'buy', 4, 103.1),
    swap(T0 + 30, OWNER_MIXED, 'sell', 50, 102), // whatever its case
    swap(T0 + 40, EVE, 'sell', 7, 102.5),
  ];
  const args = { points, swaps, nowSec: T0 + 65, count: 1, ourAddress: US, counters: new Set([EVE, OWNER]) };
  const [c] = buildCandles({ ...args, excluded: [OWNER] });
  assert.deepEqual(c, { minute: 100, open: 100, close: 102.5, high: 103.1, low: 100, outBuy: 4, outSell: 0, counterBuy: 0, counterSell: 7, ourBuy: 0, ourSell: 0 });
  const [plain] = buildCandles({ ...args, counters: new Set([EVE]) });
  assert.deepEqual([plain.outBuy, plain.outSell], [504, 50], 'not excluded, the same swaps are outside flow');
  assert.throws(() => buildCandles({ ...args, excluded: OWNER }), /excluded/, 'a list that is not one fails closed');
});

test('counterTraders never marks an excluded wallet, however often it takes the other side', () => {
  const ownTrades = [{ side: 'buy', time: 1000 }, { side: 'buy', time: 2000 }, { side: 'sell', time: 3000 }];
  const swaps = [
    swap(1010, OWNER, 'sell', 5), swap(2010, OWNER, 'sell', 5), swap(3010, OWNER, 'buy', 5),
    swap(1020, EVE, 'sell', 5), swap(2020, EVE, 'sell', 5), swap(3020, EVE, 'buy', 5),
  ];
  const args = { swaps, ownTrades, nowSec: 4000, reactSec: 120, minHits: 3, lookbackSec: 3600, ourAddress: US };
  assert.deepEqual([...counterTraders(args)].sort(), [EVE, OWNER].sort(), 'not excluded: both are marked');
  assert.deepEqual([...counterTraders({ ...args, excluded: [OWNER_MIXED] })], [EVE]);
  assert.throws(() => counterTraders({ ...args, excluded: 7 }), /excluded/);
});

// Review 2026-12-08 (F4): the owner's own trades, for decideCandle's owner_move.
test('excludedTradesOf: every swap of an excluded wallet, whatever its case or size, as { side, time }; nobody else\'s', () => {
  const swaps = [
    swap(T0 + 10, OWNER, 'buy', 0.001, 103), // however small
    swap(T0 + 20, BOB, 'buy', 4, 103.1),
    swap(T0 + 30, OWNER_MIXED, 'sell', 50, 102),
    { ...swap(T0 + 40, US, 'sell', 7), ours: true },
    { ...swap(T0 + 50, OWNER, 'sell', 0), quote: null }, // a quote it cannot read: still theirs
  ];
  assert.deepEqual(excludedTradesOf({ swaps, excluded: [OWNER] }), [
    { side: 'buy', time: T0 + 10 }, { side: 'sell', time: T0 + 30 }, { side: 'sell', time: T0 + 50 },
  ]);
  assert.deepEqual(excludedTradesOf({ swaps, excluded: [] }), []);
  assert.deepEqual(excludedTradesOf({ swaps: null, excluded: [OWNER] }), []);
  assert.throws(() => excludedTradesOf({ swaps, excluded: OWNER }), /excluded/, 'a list that is not one fails closed');
});
