'use strict';
// 400 fixed decideCandle inputs (Module B plan, Task 6). test/fixtures/candleSignal.golden.json holds
// decideCandle's answers to them as written at 965c7c2, before Module B, and
// src/engine/candleSignal.modesOff.test.js checks that they never change with the modes off.
// Deterministic: a seeded generator, no clock.
const { STATE_TABLE } = require('../../src/engine/states');

// mulberry32: a small seeded generator, so every run draws the same cases.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NOW = 6000 + 30; // 30 s into minute 100
const SETTINGS = Object.freeze({
  dropBps: 50, riseBps: 50, dropCandles: 3, upCandles: 2, buySharePct: 50, sellSharePct: 25, maxTokenPct: 80, memoryMin: 60,
  counterReactSec: 120, counterMinHits: 3, counterLookbackMin: 360, delayMaxSec: 20, sizeJitterPct: 25, minFlowQuote: 0,
  sellBelowBuy: false, heavyTokenPct: 100, heavySellSharePct: 25, buyFullSize: false, buyAboveSell: false,
});
const c = (minute, open, close, v = {}) => ({
  minute, open, close, high: Math.max(open, close), low: Math.min(open, close),
  outBuy: 0, outSell: 0, counterBuy: 0, counterSell: 0, ourBuy: 0, ourSell: 0, ...v,
});
// The closed candles before minute 100.
const RUNS = [
  [c(97, 100, 100), c(98, 100, 99, { outSell: 120, outBuy: 40 }), c(99, 99, 98, { outSell: 80 })], // a fall others sold
  [c(97, 100, 100), c(98, 100, 101, { outBuy: 60 }), c(99, 101, 102, { outBuy: 80 })], // a rise others bought
  [c(98, 100, 99.8, { outSell: 30 }), c(99, 99.8, 99.7, { outSell: 20 })], // a fall under the threshold
  [c(98, 100, 100), c(99, 100, 98, { ourSell: 90, outSell: 30 })], // our own sale
  [c(97, 100, 99, { outSell: 50 }), c(98, 99, 98, { outSell: 50 }), null], // a gap last
  [c(98, 100, 100), c(99, 100, 98, { counterSell: 500 })], // only counter-traders sold
  [c(98, 100, 100), c(99, 100, 102, { ourBuy: 90, outBuy: 30 })], // our own buy
  [c(98, 100, 101), c(99, 101, 102)], // a rise nobody bought
  [c(97, 100, 97, { outSell: 5000 }), c(98, 97, 95, { outSell: 3000, outBuy: 100 }), c(99, 95, 94, { outSell: 2000 })], // a dump
  [c(98, 100, 100.3, { outBuy: 5 }), c(99, 100.3, 100.6, { outBuy: 0.4 })], // a small rise
  [],
];
// Our own trades (ownTradesOf's rows) and the owner's (excludedTradesOf's; null: not all known).
const OWN = [
  [],
  [{ side: 'sell', time: NOW - 600, quote: 50, price: 97 }],
  [{ side: 'buy', time: NOW - 600, quote: 50, price: 103 }],
  [{ side: 'buy', time: NOW - 10, quote: 20, price: 98 }],
  [{ side: 'sell', time: NOW - 4000, quote: 50, price: 90 }],
];
const OWNER = [null, [], [{ side: 'sell', time: 5950 }], [{ side: 'buy', time: 5950 }], [{ side: 'sell', time: 5000 }]];
const JITTER = [{ delaySec: 0, size: 1 }, { delaySec: 45, size: 1 }, { delaySec: 0, size: 0.8 }, { delaySec: 10, size: 0.75 }];
const SETTING_VARIANTS = [
  {}, { minFlowQuote: 100 }, { heavyTokenPct: 60, heavySellSharePct: 50 }, { buyFullSize: true }, { buyAboveSell: true },
  { sellBelowBuy: true }, { dropCandles: 1, upCandles: 1 }, { dropBps: 300, riseBps: 300 },
];
const CAPITAL = [10000, 500, 30, 0];
const SHARE = [0, 0.5, 0.65, 0.85];
const SUGGEST = { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 };
const EFFECTIVE = [
  { state: 'calm' }, { state: 'volatile' }, { state: 'thin' }, { state: 'trending_down' }, { state: 'trending_up' },
  { state: 'manipulated' }, { state: 'unknown' }, null,
  { state: 'calm', suggest: { ...SUGGEST, size_mult: 0.5 } },
  { state: 'calm', suggest: { ...SUGGEST, allow_buys: false, allow_sells: false } },
];
const LIMITS = [{ maxTradePct: 5, maxTradeQuote: null }, { maxTradePct: 5, maxTradeQuote: '30' }, { maxTradePct: 20, maxTradeQuote: 1 }];
const STRATEGY = [{ sizeScale: 1, table: STATE_TABLE }, { sizeScale: 0.5, table: STATE_TABLE }, null];
const DEPTH = [null, { buy: 40, sell: 30 }, { buy: 0.5, sell: 0.5 }, { buy: null, sell: 30 }, 'x'];
const MIDS = [1, 0.99, 1.01, 1.03];
const ENGINE = Object.freeze({ minTradeQuote: '1' });

// `count` cases. An odd one draws every input. An even one keeps plain the inputs that most often
// stop a trade (a fall, a rise or a dump others made, the mid at the last close, no trades of ours
// or the owner's, no delay, capital 10000, a calm, volatile or trending_down state), so that more
// cases reach the size and the trade.
function candleCases(count = 400) {
  const rand = mulberry32(20261208);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const cases = [];
  for (let i = 0; i < count; i += 1) {
    const wide = i % 2 === 1;
    const candles = wide ? pick(RUNS) : pick([RUNS[0], RUNS[1], RUNS[8], RUNS[9]]);
    const last = candles.length ? candles[candles.length - 1] : null;
    cases.push({
      candles,
      mid: (last ? last.close : 100) * (wide ? pick(MIDS) : 1),
      nowSec: NOW,
      ownTrades: wide ? pick(OWN) : [],
      ownerTrades: wide ? pick(OWNER) : [],
      jitter: wide ? pick(JITTER) : { delaySec: 0, size: pick([1, 0.8]) },
      settings: { ...SETTINGS, ...pick(SETTING_VARIANTS) },
      capitalQuote: wide ? pick(CAPITAL) : 10000,
      tokenValueShare: wide ? pick(SHARE) : pick([0.5, 0.65]),
      effective: wide ? pick(EFFECTIVE) : pick([EFFECTIVE[0], EFFECTIVE[1], EFFECTIVE[3]]),
      engine: ENGINE,
      limits: pick(LIMITS),
      strategy: pick(STRATEGY),
      depthCap: wide ? pick(DEPTH) : pick([null, DEPTH[1]]),
    });
  }
  return cases;
}

// JSON that keeps what JSON.stringify loses: -0, NaN, the infinities and undefined.
function encode(value) {
  return JSON.stringify(value, (key, x) => {
    if (x === undefined) return '<undefined>';
    if (typeof x !== 'number') return x;
    if (Object.is(x, -0)) return '<-0>';
    if (Number.isNaN(x)) return '<NaN>';
    if (x === Infinity) return '<Infinity>';
    if (x === -Infinity) return '<-Infinity>';
    return x;
  });
}

module.exports = { candleCases, encode, NOW, SETTINGS };
