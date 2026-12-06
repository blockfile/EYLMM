'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { quietPlan, lastActivityOf, decideQuiet, isQuietReason } = require('./quietBuy');
const { STATE_TABLE } = require('./states');

const SETTINGS = { enabled: true, minSec: 60, maxSec: 300, sizeMinQuote: 6, sizeMaxQuote: 8, dailyBudgetQuote: 20 };
const CANDLE = { maxTokenPct: 80, memoryMin: 60 };
const NOW = 10_000;
const decide = (over = {}) => decideQuiet({
  settings: SETTINGS, nowSec: NOW, lastActivitySec: NOW - 400, plan: { waitSec: 120, sizeQuote: 7 }, spent24hQuote: 0, mid: 1, ownTrades: [], candle: CANDLE,
  capitalQuote: 1000, tokenValueShare: 0.5, effective: { state: 'calm' }, engine: { minTradeQuote: '5' }, limits: { maxTradePct: 5, maxTradeQuote: null },
  strategy: { sizeScale: 1, table: STATE_TABLE }, ...over,
});
const waits = (r, reason) => { assert.equal(r.action, 'wait'); assert.equal(r.reason, reason); assert.equal(r.sizeQuote, 0); };

test('quietPlan: the same for one last trade, within its bounds, different between trades and salts', () => {
  const salt = Buffer.alloc(32, 3);
  assert.deepEqual(quietPlan(500, salt, SETTINGS), quietPlan(500, salt, SETTINGS));
  const waitsSeen = new Set();
  for (let t = 0; t < 300; t += 1) {
    const p = quietPlan(t, salt, SETTINGS);
    assert.ok(Number.isInteger(p.waitSec) && p.waitSec >= 60 && p.waitSec <= 300, `wait ${p.waitSec}`);
    assert.ok(p.sizeQuote >= 6 && p.sizeQuote <= 8, `size ${p.sizeQuote}`);
    waitsSeen.add(p.waitSec);
  }
  assert.ok(waitsSeen.size > 50);
  assert.notDeepEqual(quietPlan(500, salt, SETTINGS), quietPlan(500, Buffer.alloc(32, 4), SETTINGS));
  assert.deepEqual(quietPlan(1, salt, { minSec: 90, maxSec: 90, sizeMinQuote: 2, sizeMaxQuote: 2 }), { waitSec: 90, sizeQuote: 2 });
});

test('lastActivityOf: the newest swap or trade of ours, else the fallback', () => {
  assert.equal(lastActivityOf({ swaps: [{ blockTime: 5 }, { blockTime: 9 }], ownTrades: [{ time: 7 }], fallbackSec: 1 }), 9);
  assert.equal(lastActivityOf({ swaps: [{ blockTime: 5 }], ownTrades: [{ time: 7 }], fallbackSec: 1 }), 7);
  assert.equal(lastActivityOf({ swaps: [], ownTrades: [], fallbackSec: 3 }), 3);
});

test('a pool quiet for the drawn wait gets one small buy; before that, or switched off, nothing', () => {
  const r = decide();
  assert.deepEqual([r.action, r.sizeQuote, r.state], ['buy', 7, 'calm']);
  assert.equal(r.reason, 'quiet buy: no trade for 6 min');
  assert.ok(isQuietReason(r.reason) && !isQuietReason('1 red candle fell') && !isQuietReason(null));
  assert.equal(decide({ lastActivitySec: NOW - 119 }), null);
  assert.equal(decide({ settings: { ...SETTINGS, enabled: false } }), null);
  assert.equal(decide({ settings: null }), null);
});

test('it is never a sell, and it stops at its daily budget', () => {
  assert.equal(decide({ spent24hQuote: 14 }).sizeQuote, 6, 'only what is left of the budget');
  waits(decide({ spent24hQuote: 16 }), 'quiet_budget_spent');
  waits(decide({ spent24hQuote: 20 }), 'quiet_budget_spent');
});

test('the candle strategy\'s buy gates hold: state, switched-off buys, inventory, our recent sells', () => {
  waits(decide({ effective: { state: 'manipulated' } }), 'state_manipulated');
  waits(decide({ effective: null }), 'state_unknown');
  waits(decide({ effective: { state: 'calm', suggest: { allow_buys: false } } }), 'buys_off');
  waits(decide({ tokenValueShare: 0.8 }), 'inventory_full');
  waits(decide({ ownTrades: [{ side: 'sell', time: NOW - 600, quote: 50, price: 0.9 }] }), 'above_last_sell');
  assert.equal(decide({ ownTrades: [{ side: 'sell', time: NOW - 600, quote: 50, price: 1.1 }] }).action, 'buy');
  waits(decide({ capitalQuote: 0 }), 'no_capital');
  waits(decide({ mid: NaN }), 'no_price');
});

test('the limits and depth sizing cap it, and under the minimum it waits', () => {
  assert.equal(decide({ limits: { maxTradePct: 5, maxTradeQuote: 6.5 } }).sizeQuote, 6.5);
  assert.equal(decide({ capitalQuote: 120 }).sizeQuote, 6, 'MAX_TRADE_PCT of the capital');
  const capped = decide({ depthCap: { buy: 5.5, sell: 1 } });
  assert.deepEqual([capped.sizeQuote, capped.depthCapQuote], [5.5, 5.5]);
  waits(decide({ depthCap: { buy: null, sell: 9 } }), 'no_depth');
  waits(decide({ depthCap: { buy: 2, sell: 9 } }), 'below_min_trade');
});
