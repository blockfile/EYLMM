'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideCandle, trailingRun } = require('./candleSignal');
const { STATE_TABLE } = require('./states');

const SETTINGS = {
  dropBps: 50, riseBps: 50, dropCandles: 3, upCandles: 2, buySharePct: 50, sellSharePct: 25, maxTokenPct: 80, memoryMin: 60,
  counterReactSec: 120, counterMinHits: 3, counterLookbackMin: 360, delayMaxSec: 20, sizeJitterPct: 25, minFlowQuote: 0,
};
const LIMITS = { maxTradePct: 5, maxTradeQuote: null };
const ENGINE = { minTradeQuote: '1' };
const NOW = 6000 + 30; // 30 s into minute 100
const candle = (open, close, v = {}) => ({
  minute: 0, open, close, high: Math.max(open, close), low: Math.min(open, close),
  outBuy: 0, outSell: 0, counterBuy: 0, counterSell: 0, ourBuy: 0, ourSell: 0, ...v,
});
// Two red candles, 100 → 99 → 98, on 200 of outside selling against 40 of outside buying.
const FALL = [candle(100, 100), candle(100, 99, { outSell: 120, outBuy: 40 }), candle(99, 98, { outSell: 80 })];
// Two green candles, 100 → 101 → 102, the last on 80 of outside buying.
const RISE = [candle(100, 100), candle(100, 101, { outBuy: 60 }), candle(101, 102, { outBuy: 80 })];
const decide = (over = {}) => decideCandle({
  candles: FALL, mid: 98, nowSec: NOW, ownTrades: [], ownerTrades: [], jitter: { delaySec: 0, size: 1 }, settings: SETTINGS,
  capitalQuote: 10_000, tokenValueShare: 0.5, effective: { state: 'calm' }, engine: ENGINE, limits: LIMITS,
  strategy: { sizeScale: 1, table: STATE_TABLE }, ...over,
});
const waits = (r, reason) => { assert.equal(r.action, 'wait', r.reason); assert.equal(r.reason, reason); assert.equal(r.sizeQuote, 0); };

test('trailingRun: the unbroken run at the end, one way only, capped, stopping at a gap', () => {
  const [a, b, c] = [candle(3, 2), candle(2, 1), candle(1, 0.5)];
  assert.deepEqual(trailingRun([candle(1, 2), a, b, c], true, 5), [a, b, c]);
  assert.deepEqual(trailingRun([a, b, c], true, 2), [b, c]);
  assert.deepEqual(trailingRun([a, null, c], true, 5), [c]);
  assert.deepEqual(trailingRun([a, b, null], true, 5), []);
  assert.deepEqual(trailingRun([a, b, c], false, 5), []);
});

test('a fall others made is bought: half of their net selling, in decideSignal\'s shape', () => {
  const r = decide();
  assert.equal(r.action, 'buy');
  assert.equal(r.sizeQuote, 80, 'half of 200 sold less 40 bought');
  assert.equal(r.state, 'calm');
  assert.ok(Math.abs(r.d + 0.02) < 1e-12 && r.t === 0.005, 'd is the 2% fall, t the 0.5% a buy needs');
  assert.match(r.reason, /^2 red candles fell 2\.00% on outside selling/);
});

test('a single red candle is enough, and a fall under the threshold waits', () => {
  assert.equal(decide({ candles: [candle(100, 101), candle(101, 100, { outSell: 50 })], mid: 100 }).action, 'buy');
  waits(decide({ candles: [candle(100, 99.7, { outSell: 50 })], mid: 99.7 }), 'no_move');
  waits(decide({ candles: [candle(100, 100.2), candle(100.2, 100.3)], mid: 100.3 }), 'no_move');
});

test('no candle, a gap in the last minute, no price or no capital waits', () => {
  waits(decide({ candles: [] }), 'no_candle');
  waits(decide({ candles: [...FALL, null] }), 'no_candle');
  waits(decide({ mid: NaN }), 'no_price');
  waits(decide({ capitalQuote: 0 }), 'no_capital');
});

test('a fall our own sale made is not bought back', () => {
  const ours = [candle(100, 100), candle(100, 98, { ourSell: 90, outSell: 30 })];
  waits(decide({ candles: ours }), 'own_move');
  assert.equal(decide({ candles: [candle(100, 100), candle(100, 98, { ourSell: 20, outSell: 30 })] }).action, 'buy', 'others sold more than we did');
});

test('counter-traders\' selling neither triggers nor sizes a buy', () => {
  waits(decide({ candles: [candle(100, 98, { counterSell: 500 })] }), 'counter_traders_only');
  waits(decide({ candles: [candle(100, 98)] }), 'no_outside_selling');
  waits(decide({ candles: [candle(100, 98, { outSell: 30, outBuy: 30, counterSell: 500 })] }), 'counter_traders_only');
  assert.equal(decide({ candles: [candle(100, 98, { outSell: 60, counterSell: 500 })] }).sizeQuote, 30, 'sized on the others only');
});

test('never a buy above the average price of our own recent sells; an older sell is forgotten', () => {
  const sold = (time, price) => ({ side: 'sell', time, quote: 50, price });
  waits(decide({ ownTrades: [sold(NOW - 600, 97)] }), 'above_last_sell');
  assert.equal(decide({ ownTrades: [sold(NOW - 600, 98.5)] }).action, 'buy');
  assert.equal(decide({ ownTrades: [sold(NOW - 3601, 97)] }).action, 'buy', 'outside CANDLE_MEMORY_MIN');
});

// CANDLE_BUY_ABOVE_SELL (2026-12-06): in an uptrend our sells were all lower on the climb, so a real
// dump was never bought back. With it on, a buy into real selling may go above our recent sells.
test('CANDLE_BUY_ABOVE_SELL: a buy into real selling no longer waits for the price to fall under our recent sells', () => {
  const sold = [{ side: 'sell', time: NOW - 600, quote: 50, price: 97 }];
  const above = { ...SETTINGS, buyAboveSell: true };
  const r = decide({ ownTrades: sold, settings: above });
  assert.deepEqual([r.action, r.sizeQuote], ['buy', 80]);
  waits(decide({ ownTrades: sold, settings: above, candles: [candle(100, 98)] }), 'no_outside_selling');
  waits(decide({ ownTrades: sold, settings: above, mid: 100.5 }), 'recovered');
  waits(decide({ ownTrades: sold, settings: above, tokenValueShare: 0.8 }), 'inventory_full');
  waits(decide({ ownTrades: sold, settings: { ...SETTINGS, buyAboveSell: false } }), 'above_last_sell');
});

test('a buy waits once the price is back above the fall\'s start, or the inventory is full', () => {
  waits(decide({ mid: 100.5 }), 'recovered');
  waits(decide({ tokenValueShare: 0.8 }), 'inventory_full');
  assert.equal(decide({ tokenValueShare: 0.79 }).action, 'buy');
});

test('a rise on others\' buying is clipped: a quarter of their net buying in the last candle', () => {
  const r = decide({ candles: RISE, mid: 102 });
  assert.equal(r.action, 'sell');
  assert.equal(r.sizeQuote, 20, 'a quarter of 80');
  assert.ok(Math.abs(r.d - 0.02) < 1e-12 && r.t === 0.005);
  assert.match(r.reason, /^2 green candles rose 2\.00% on outside buying/);
});

test('a sell needs every one of the last CANDLE_UP_CANDLES candles green', () => {
  waits(decide({ candles: [candle(100, 99.9), candle(99.9, 102, { outBuy: 80 })], mid: 102 }), 'no_move');
  const one = decide({ candles: [candle(100, 99.9), candle(99.9, 102, { outBuy: 80 })], mid: 102, settings: { ...SETTINGS, upCandles: 1 } });
  assert.equal(one.action, 'sell');
  assert.match(one.reason, /^1 green candle rose 2\.10% on outside buying/);
});

test('a rise our own buy made, or one only counter-traders bought, is not sold into', () => {
  waits(decide({ candles: [candle(100, 101, { ourBuy: 70 }), candle(101, 102, { outBuy: 60 })], mid: 102 }), 'own_move');
  waits(decide({ candles: [candle(100, 101, { outBuy: 5 }), candle(101, 102, { counterBuy: 300 })], mid: 102 }), 'counter_traders_only');
  waits(decide({ candles: [candle(100, 101, { outBuy: 5 }), candle(101, 102)], mid: 102 }), 'no_outside_buying');
  waits(decide({ candles: [candle(100, 101, { outBuy: 90 }), candle(101, 102, { outBuy: 40, outSell: 40 })], mid: 102 }), 'no_outside_buying');
});

test('never a sell under the average price of our own recent buys, nor while the price gives the candle back, nor with no token', () => {
  const bought = (price) => [{ side: 'buy', time: NOW - 600, quote: 50, price }];
  waits(decide({ candles: RISE, mid: 102, ownTrades: bought(103) }), 'below_last_buy');
  assert.equal(decide({ candles: RISE, mid: 102, ownTrades: bought(101.5) }).action, 'sell');
  waits(decide({ candles: RISE, mid: 100.9 }), 'reversing');
  waits(decide({ candles: RISE, mid: 102, tokenValueShare: 0 }), 'no_tokens');
});

test('one trade a candle, and none before the minute\'s delay has passed', () => {
  waits(decide({ ownTrades: [{ side: 'buy', time: 6005, quote: 5, price: 90 }] }), 'traded_this_candle');
  assert.equal(decide({ ownTrades: [{ side: 'buy', time: 5999, quote: 5, price: 90 }] }).action, 'buy');
  waits(decide({ jitter: { delaySec: 31, size: 1 } }), 'jitter_delay');
  assert.equal(decide({ jitter: { delaySec: 30, size: 1 } }).action, 'buy');
});

test('the size is capped by the limits, shrunk by the state row, Claude, the version and the jitter, never grown', () => {
  assert.equal(decide({ capitalQuote: 1000 }).sizeQuote, 50, 'MAX_TRADE_PCT of the capital');
  assert.equal(decide({ limits: { maxTradePct: 5, maxTradeQuote: 30 } }).sizeQuote, 30);
  assert.equal(decide({ effective: { state: 'volatile' } }).sizeQuote, 40, 'the volatile row halves it');
  assert.equal(decide({ strategy: { sizeScale: 0.5, table: STATE_TABLE } }).sizeQuote, 40);
  assert.equal(decide({ strategy: { sizeScale: 7, table: STATE_TABLE } }).sizeQuote, 80, 'a scale above 1 is 1');
  assert.equal(decide({ jitter: { delaySec: 0, size: 0.75 } }).sizeQuote, 60);
  assert.equal(decide({ jitter: { delaySec: 0, size: 1.5 } }).sizeQuote, 80, 'a jitter above 1 is 1');
  assert.equal(decide({ effective: { state: 'calm', suggest: { size_mult: 0.5 } } }).sizeQuote, 40);
  waits(decide({ candles: [candle(100, 98, { outSell: 1 })] }), 'below_min_trade');
});

test('trending_down buys at half size (holding a falling chart is the point); manipulated and unknown never trade', () => {
  const r = decide({ effective: { state: 'trending_down' } });
  assert.deepEqual([r.action, r.sizeQuote], ['buy', 40]);
  waits(decide({ effective: { state: 'manipulated' } }), 'state_manipulated');
  waits(decide({ effective: { state: 'unknown' } }), 'state_unknown');
  waits(decide({ effective: null }), 'state_unknown');
  waits(decide({ strategy: { sizeScale: 1, table: 'broken' } }), 'state_calm');
});

test('Claude\'s allow_buys and allow_sells are honoured', () => {
  waits(decide({ effective: { state: 'calm', suggest: { allow_buys: false } } }), 'buys_off');
  waits(decide({ candles: RISE, mid: 102, effective: { state: 'calm', suggest: { allow_sells: false } } }), 'sells_off');
});

test('depth sizing caps the trade on its side, and fails closed without a usable cap', () => {
  const capped = decide({ depthCap: { buy: 25, sell: 900 } });
  assert.deepEqual([capped.action, capped.sizeQuote, capped.depthCapQuote], ['buy', 25, 25]);
  waits(decide({ depthCap: { buy: null, sell: 900 } }), 'no_depth');
  waits(decide({ depthCap: 'x' }), 'no_depth');
  const thin = decide({ depthCap: { buy: 0.5, sell: 900 } });
  waits(thin, 'pool_too_thin');
  assert.equal(thin.depthCapQuote, 0.5);
  assert.equal(decide({ candles: RISE, mid: 102, depthCap: { buy: null, sell: 8 } }).sizeQuote, 8);
});

// CANDLE_SELL_BELOW_BUY, CANDLE_HEAVY_TOKEN_PCT, CANDLE_HEAVY_SELL_SHARE_PCT (2026-12-06): while the
// wallet holds a lot of token, sell a bigger share of real buying, and below our recent buy price.
test('CANDLE_SELL_BELOW_BUY: a sell into real buying no longer waits for the price to pass our recent buys', () => {
  const bought = [{ side: 'buy', time: NOW - 600, quote: 50, price: 103 }];
  waits(decide({ candles: RISE, mid: 102, ownTrades: bought }), 'below_last_buy');
  const r = decide({ candles: RISE, mid: 102, ownTrades: bought, settings: { ...SETTINGS, sellBelowBuy: true } });
  assert.deepEqual([r.action, r.sizeQuote], ['sell', 20]);
  waits(decide({ candles: [candle(100, 101, { outBuy: 5 }), candle(101, 102)], mid: 102, settings: { ...SETTINGS, sellBelowBuy: true } }), 'no_outside_buying');
});

test('heavy inventory: at CANDLE_HEAVY_TOKEN_PCT or more in token, the sell takes the heavy share of real buying', () => {
  const heavy = { ...SETTINGS, heavyTokenPct: 30, heavySellSharePct: 80 };
  const r = decide({ candles: RISE, mid: 102, tokenValueShare: 0.3, settings: heavy });
  assert.deepEqual([r.action, r.sizeQuote], ['sell', 64], '80% of the 80 bought');
  assert.match(r.reason, /selling 80% of the last candle's \(inventory heavy\)$/);
  assert.equal(decide({ candles: RISE, mid: 102, tokenValueShare: 0.29, settings: heavy }).sizeQuote, 20, 'under it: the usual 25%');
  assert.equal(decide({ candles: RISE, mid: 102, tokenValueShare: 0.5, settings: { ...heavy, heavySellSharePct: 10 } }).sizeQuote, 20, 'never smaller than the usual share');
  waits(decide({ candles: [candle(100, 101), candle(101, 102)], mid: 102, tokenValueShare: 0.9, settings: heavy }), 'no_outside_buying');
  assert.equal(decide({ tokenValueShare: 0.5, settings: heavy }).sizeQuote, 80, 'a buy is unchanged');
});

// CANDLE_BUY_FULL_SIZE (2026-12-06): a dip-buy is not halved by the state row, so a big dump gets a
// buy big enough to see on the chart. Sells keep the row; manipulated and unknown still never trade.
test('CANDLE_BUY_FULL_SIZE: a buy keeps its full size in volatile, thin, trending_down and trending_up', () => {
  const full = { ...SETTINGS, buyFullSize: true };
  for (const state of ['volatile', 'thin', 'trending_down', 'trending_up', 'calm']) {
    const r = decide({ effective: { state }, settings: full });
    assert.deepEqual([r.action, r.sizeQuote], ['buy', 80], state);
  }
  assert.equal(decide({ effective: { state: 'volatile' } }).sizeQuote, 40, 'off: the row halves it as before');
  assert.equal(decide({ effective: { state: 'volatile' }, settings: full, capitalQuote: 1000 }).sizeQuote, 50, 'the limits still cap it');
  assert.equal(decide({ effective: { state: 'volatile' }, settings: full, jitter: { delaySec: 0, size: 0.75 } }).sizeQuote, 60, 'and the jitter still shrinks it');
  assert.equal(decide({ effective: { state: 'volatile' }, settings: full, depthCap: { buy: 25, sell: 900 } }).sizeQuote, 25, 'and the depth cap');
});

test('CANDLE_BUY_FULL_SIZE: a sell still takes the row, and manipulated and unknown still never trade', () => {
  const full = { ...SETTINGS, buyFullSize: true };
  assert.equal(decide({ candles: RISE, mid: 102, effective: { state: 'volatile' }, settings: full }).sizeQuote, 10, 'half of the 20');
  waits(decide({ effective: { state: 'manipulated' }, settings: full }), 'state_manipulated');
  waits(decide({ effective: { state: 'unknown' }, settings: full }), 'state_unknown');
});

// CANDLE_MIN_FLOW_QUOTE (2026-12-08): a trade answers outside flow of at least this much quote.
test('CANDLE_MIN_FLOW_QUOTE: a buy needs the run\'s outside net selling to reach it, not our share of it', () => {
  // FALL: 200 sold less 40 bought is 160 of outside net selling; the buy is half of it, 80.
  const at = (minFlowQuote) => decide({ settings: { ...SETTINGS, minFlowQuote } });
  assert.deepEqual([at(160).action, at(160).sizeQuote], ['buy', 80], 'exactly the minimum is enough');
  waits(at(160.01), 'flow_too_small');
  assert.equal(at(100).action, 'buy', 'compared with the 160 others sold, not the 80 we would buy');
});

test('CANDLE_MIN_FLOW_QUOTE: a sell needs the last candle\'s outside net buying to reach it', () => {
  // RISE: the last candle has 80 of outside buying; the sell is a quarter of it, 20.
  const at = (minFlowQuote) => decide({ candles: RISE, mid: 102, settings: { ...SETTINGS, minFlowQuote } });
  assert.deepEqual([at(80).action, at(80).sizeQuote], ['sell', 20]);
  waits(at(80.01), 'flow_too_small');
  assert.equal(at(30).action, 'sell', 'compared with the 80 others bought, not the 20 we would sell');
  const runBig = [candle(100, 101, { outBuy: 500 }), candle(101, 102, { outBuy: 50, outSell: 10 })];
  waits(decide({ candles: runBig, mid: 102, settings: { ...SETTINGS, minFlowQuote: 41 } }), 'flow_too_small');
  assert.equal(decide({ candles: runBig, mid: 102, settings: { ...SETTINGS, minFlowQuote: 40 } }).action, 'sell', 'the last candle\'s net 40, not the run\'s');
});

test('CANDLE_MIN_FLOW_QUOTE: 0 is off, and a setting that is not a number of at least 0 fails closed', () => {
  assert.equal(decide({ settings: { ...SETTINGS, minFlowQuote: 0 } }).action, 'buy');
  for (const bad of [undefined, null, NaN, -1, '0']) {
    waits(decide({ settings: { ...SETTINGS, minFlowQuote: bad } }), 'flow_too_small');
    waits(decide({ candles: RISE, mid: 102, settings: { ...SETTINGS, minFlowQuote: bad } }), 'flow_too_small');
  }
});

// The owner's own trading (review 2026-12-08, F4): ELYMM is never the other side of it. A fall the
// owner's wallets (EXCLUDED_WALLETS, OWNER_ADDRESS, the fee wallet) sold into is never bought, nor a
// rise they bought into sold, however much others traded beside them: from the first candle of the
// run to now, the minute still open included.
const minutesFrom = (list, first) => list.map((c, i) => ({ ...c, minute: first + i }));
// FALL and RISE as minutes 97 to 99: each run is minutes 98 and 99 (from 5880 s), and NOW is in minute 100.
const FALL_AT = minutesFrom(FALL, 97);
const RISE_AT = minutesFrom(RISE, 97);
const owner = (side, time) => ({ side, time });

test('owner_move: a fall the owner\'s wallets sold into is never bought, from the run\'s first candle to now', () => {
  assert.equal(decide({ candles: FALL_AT }).action, 'buy', 'others alone: the buy goes');
  for (const time of [5880, 5950, 5999, 6010]) waits(decide({ candles: FALL_AT, ownerTrades: [owner('sell', time)] }), 'owner_move');
  const dumped = minutesFrom([candle(100, 100), candle(100, 99, { outSell: 5000 }), candle(99, 98, { outSell: 5000 })], 97);
  waits(decide({ candles: dumped, ownerTrades: [owner('sell', 5900)] }), 'owner_move'); // however much others sold beside them
  waits(decide({ candles: FALL_AT, ownerTrades: [owner(undefined, 5900)] }), 'owner_move'); // a side that cannot be read counts against
  waits(decide({ candles: FALL_AT, ownerTrades: [owner('sell', NaN)] }), 'owner_move'); // and so does a time
  // A sale before the run is not the fall it answers; their buy is on our own side.
  assert.equal(decide({ candles: FALL_AT, ownerTrades: [owner('sell', 5879), owner('buy', 5900), owner('buy', 6010)] }).action, 'buy');
});

test('owner_move: a rise the owner\'s wallets bought into is never sold into, from the run\'s first candle to now', () => {
  const sell = (ownerTrades) => decide({ candles: RISE_AT, mid: 102, ownerTrades });
  assert.equal(sell([]).action, 'sell');
  for (const time of [5880, 5950, 6010]) waits(sell([owner('buy', time)]), 'owner_move');
  assert.equal(sell([owner('buy', 5879), owner('sell', 5900), owner('sell', 6010)]).action, 'sell');
});

test('owner_move: only after the flow checks, so a run nobody else traded still says so', () => {
  waits(decide({ candles: minutesFrom([candle(100, 100), candle(100, 98)], 98), ownerTrades: [owner('sell', 5950)] }), 'no_outside_selling');
  waits(decide({ candles: minutesFrom([candle(100, 101), candle(101, 102)], 98), mid: 102, ownerTrades: [owner('buy', 5900)] }), 'no_outside_buying');
});

test('owner_move: the owner\'s trades must be a list (fail closed)', () => {
  for (const bad of [undefined, 'x', {}]) assert.throws(() => decide({ ownerTrades: bad }), /ownerTrades/);
});

test('swaps_behind: while the owner\'s trades cannot all be known (null: the stored swaps are behind), no trade goes', () => {
  waits(decide({ candles: FALL_AT, ownerTrades: null }), 'swaps_behind');
  waits(decide({ candles: RISE_AT, mid: 102, ownerTrades: null }), 'swaps_behind');
  // Where no trade would go anyway, the wait says why.
  waits(decide({ candles: [candle(100, 99.7, { outSell: 50 })], mid: 99.7, ownerTrades: null }), 'no_move');
  waits(decide({ candles: minutesFrom([candle(100, 100), candle(100, 98)], 98), ownerTrades: null }), 'no_outside_selling');
});

// ---- Module B's actions (Module B plan, Task 6; V2.0 8.3, 8.9 rule 3) ----
const B = (over = {}) => ({ mode: 'normal', group: null, causes: [], buyFactor: 1, sellFactor: 1, tradeFromSec: null, ...over });

test('Module B: a side its mode has off waits buys_off or sells_off, after every other wait', () => {
  waits(decide({ moduleB: B({ mode: 'low', buyFactor: 0, sellFactor: 0 }) }), 'buys_off');
  waits(decide({ candles: RISE, mid: 102, moduleB: B({ mode: 'high', buyFactor: 0, sellFactor: 0 }) }), 'sells_off');
  assert.equal(decide({ candles: RISE, mid: 102, moduleB: B({ mode: 'high', buyFactor: 0, sellFactor: 1 }) }).action, 'sell', 'HIGH with B_HIGH_SELLS');
  waits(decide({ moduleB: B({ mode: 'risk', group: 'stop', causes: ['paused'], buyFactor: 0, sellFactor: 0 }) }), 'buys_off');
  waits(decide({ moduleB: B({ buyFactor: NaN }) }), 'buys_off');
  // A wait the strategy makes without the modes comes first.
  const off = B({ mode: 'low', buyFactor: 0 });
  waits(decide({ candles: [candle(100, 99.7, { outSell: 50 })], mid: 99.7, moduleB: off }), 'no_move');
  waits(decide({ ownTrades: [{ side: 'buy', time: NOW - 5, quote: 1, price: 98 }], moduleB: off }), 'traded_this_candle');
  waits(decide({ capitalQuote: 30, limits: { maxTradePct: 1, maxTradeQuote: null }, moduleB: off }), 'below_min_trade');
});

test('Module B: a factor under 1 shrinks the size once, after every cap, and the reason says so; 1 changes nothing', () => {
  const warm = B({ mode: 'warmup', buyFactor: 0.5, sellFactor: 0.5 });
  const bought = decide({ moduleB: warm });
  assert.deepEqual([bought.action, bought.sizeQuote], ['buy', 40], 'half of the 80 it buys without the modes');
  assert.match(bought.reason, /^2 red candles fell 2\.00% on outside selling: buying 50% of it \(warmup: 50% size\)$/);
  assert.deepEqual(bought.full, { sizeQuote: 80, reason: '2 red candles fell 2.00% on outside selling: buying 50% of it' }, 'the trade it shrank, for the tick to check first');
  const sold = decide({ candles: RISE, mid: 102, moduleB: warm });
  assert.deepEqual([sold.action, sold.sizeQuote], ['sell', 10], 'half of the 20 it sells without the modes');
  assert.match(sold.reason, /: selling 25% of the last candle's \(warmup: 50% size\)$/);
  assert.deepEqual(decide({ moduleB: B() }), decide(), 'NORMAL: exactly as without the modes');
  assert.deepEqual(decide({ moduleB: B({ buyFactor: 7 }) }), decide(), 'never above 1');
  assert.equal(decide({ moduleB: B({ mode: 'low', buyFactor: 0.5 }) }).sizeQuote, 40);
  assert.equal(decide({ capitalQuote: 30 }).sizeQuote, 1.5, 'without the modes: 5% of 30');
  waits(decide({ capitalQuote: 30, moduleB: warm }), 'below_min_trade');
});

test('Module B: after EMERGENCY, RISK or SELL-OFF, a run that started before tradeFromSec waits missed_candles (V2.0 8.9 rule 3)', () => {
  // FALL_AT: candle 97 flat, 98 and 99 red. RISE_AT: 98 and 99 green.
  assert.deepEqual(decide({ candles: FALL_AT, moduleB: B({ tradeFromSec: 98 * 60 }) }), decide({ candles: FALL_AT }), 'the run starts at 98');
  waits(decide({ candles: FALL_AT, moduleB: B({ tradeFromSec: 98 * 60 + 1 }) }), 'missed_candles');
  waits(decide({ candles: RISE_AT, mid: 102, moduleB: B({ tradeFromSec: 99 * 60 }) }), 'missed_candles');
  const fresh = minutesFrom([candle(100, 100), candle(100, 98, { outSell: 100 })], 98);
  const r = decide({ candles: fresh, moduleB: B({ tradeFromSec: 99 * 60 }) });
  assert.deepEqual([r.action, r.sizeQuote], ['buy', 50], 'a run of candle 99 alone');
  waits(decide({ candles: FALL_AT, moduleB: B({ tradeFromSec: undefined }) }), 'missed_candles');
  waits(decide({ candles: [{ ...candle(100, 99, { outSell: 100 }), minute: undefined }], moduleB: B({ tradeFromSec: 0 }) }), 'missed_candles');
});

test('Module B, the 14.1 row: a red run with 0.4 of organic net selling waits flow_too_small (V2.0\'s below_min_flow); 0.5 trades', () => {
  // B_MODES=true needs CANDLE_MIN_FLOW_QUOTE above 0 (Task 1); 0.5 is V2.0's B_MIN_FLOW_HYPE.
  const settings = { ...SETTINGS, minFlowQuote: 0.5 };
  const run = (outSell) => [candle(100, 100), candle(100, 98, { outSell })];
  const engine = { minTradeQuote: '0.05' };
  for (const b of [B(), B({ mode: 'warmup', buyFactor: 0.5, sellFactor: 0.5 })]) {
    waits(decide({ candles: run(0.4), settings, engine, moduleB: b }), 'flow_too_small');
    assert.equal(decide({ candles: run(0.5), settings, engine, moduleB: b }).action, 'buy', b.mode);
  }
});
