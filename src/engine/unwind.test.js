'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { unwindPlan, lastBuyOf, decideUnwind, isUnwindReason } = require('./unwind');

const SETTINGS = { enabled: true, afterMin: 15, stopTokenPct: 20, minSec: 60, maxSec: 180, sliceMinPct: 2, sliceMaxPct: 5 };
const NOW = 100_000;
// 1000 of capital, half of it in token: 500 of token, 4% of it a slice of 20.
const decide = (over = {}) => decideUnwind({
  settings: SETTINGS, nowSec: NOW, lastActivitySec: NOW - 200, lastBuySec: NOW - 16 * 60, plan: { waitSec: 120, slicePct: 4 }, mid: 1,
  capitalQuote: 1000, tokenValueShare: 0.5, effective: { state: 'calm' }, engine: { minTradeQuote: '5' }, limits: { maxTradePct: 5, maxTradeQuote: null }, ...over,
});
const waits = (r, reason) => { assert.equal(r.action, 'wait'); assert.equal(r.reason, reason); assert.equal(r.sizeQuote, 0); };

test('unwindPlan: the same for one last trade, within its bounds, different between trades and salts', () => {
  const salt = Buffer.alloc(32, 5);
  assert.deepEqual(unwindPlan(700, salt, SETTINGS), unwindPlan(700, salt, SETTINGS));
  const seen = new Set();
  for (let t = 0; t < 300; t += 1) {
    const p = unwindPlan(t, salt, SETTINGS);
    assert.ok(Number.isInteger(p.waitSec) && p.waitSec >= 60 && p.waitSec <= 180, `wait ${p.waitSec}`);
    assert.ok(p.slicePct >= 2 && p.slicePct <= 5, `slice ${p.slicePct}`);
    seen.add(p.waitSec);
  }
  assert.ok(seen.size > 50);
  assert.notDeepEqual(unwindPlan(700, salt, SETTINGS), unwindPlan(700, Buffer.alloc(32, 6), SETTINGS));
});

test('lastBuyOf: our newest buy, null with none', () => {
  assert.equal(lastBuyOf([{ side: 'buy', time: 5 }, { side: 'sell', time: 9 }, { side: 'buy', time: 7 }]), 7);
  assert.equal(lastBuyOf([{ side: 'sell', time: 9 }]), null);
  assert.equal(lastBuyOf(null), null);
});

test('a quiet pool with an old enough pile sells a slice of the token held', () => {
  const r = decide();
  assert.deepEqual([r.action, r.sizeQuote], ['sell', 20]);
  assert.equal(r.reason, 'inventory unwind: 4.0% of the token held, no buy for 16 min');
  assert.ok(isUnwindReason(r.reason) && !isUnwindReason('quiet buy: no trade for 2 min') && !isUnwindReason(undefined));
  assert.equal(decide({ lastBuySec: null }).reason, 'inventory unwind: 4.0% of the token held, no recent buy');
});

test('after an unwind sell, the next eligible decision buys back half its quote', () => {
  const r = decide({ ownTrades: [{ side: 'sell', time: NOW - 200, quote: 40, reason: 'inventory unwind: 4.0% of the token held, no buy for 16 min' }] });
  assert.deepEqual([r.action, r.sizeQuote, r.reason], ['buy', 20, 'inventory unwind: buy back 50% of last unwind']);
});

test('nothing to unwind: switched off, not quiet long enough, a recent buy of ours, or the token at the stop', () => {
  assert.equal(decide({ settings: { ...SETTINGS, enabled: false } }), null);
  assert.equal(decide({ settings: null }), null);
  assert.equal(decide({ lastActivitySec: NOW - 119 }), null);
  assert.equal(decide({ lastBuySec: NOW - 14 * 60 }), null, 'bought 14 min ago');
  assert.equal(decide({ tokenValueShare: 0.2 }), null);
  assert.equal(decide({ tokenValueShare: 0.1 }), null);
  assert.equal(decide({ capitalQuote: 0 }), null);
});

test('the last slice lands on the stop, never under it', () => {
  assert.equal(decide({ tokenValueShare: 0.21 }).sizeQuote.toFixed(6), (8.4).toFixed(6), 'a 4% slice of 210 is under the 10 left above the stop');
  assert.equal(decide({ tokenValueShare: 0.21, plan: { waitSec: 120, slicePct: 10 } }).sizeQuote.toFixed(6), (10).toFixed(6), 'a 10% slice of 210 is cut to the 10 above the stop');
  assert.equal(decide({ tokenValueShare: 0.203 }), null, '3 above the stop, under a minimum trade: done');
});

test('the trade-size limits and depth sizing cap a slice', () => {
  assert.equal(decide({ plan: { waitSec: 120, slicePct: 50 } }).sizeQuote, 50, 'MAX_TRADE_PCT of the capital');
  assert.equal(decide({ limits: { maxTradePct: 5, maxTradeQuote: 12 } }).sizeQuote, 12);
  const capped = decide({ depthCap: { buy: 900, sell: 8 } });
  assert.deepEqual([capped.sizeQuote, capped.depthCapQuote], [8, 8]);
  waits(decide({ depthCap: { buy: 900, sell: null } }), 'no_depth');
  waits(decide({ depthCap: { buy: 900, sell: 3 } }), 'below_min_trade');
});

test('manipulated and unknown never trade, and a side switched off holds', () => {
  waits(decide({ effective: { state: 'manipulated' } }), 'state_manipulated');
  waits(decide({ effective: null }), 'state_unknown');
  waits(decide({ effective: { state: 'calm', suggest: { allow_sells: false } } }), 'sells_off');
  waits(decide({ mid: 0 }), 'no_price');
  assert.equal(decide({ effective: { state: 'volatile' } }).sizeQuote, 20, 'the slice is the operator\'s percentage, not halved');
});
