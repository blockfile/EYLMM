'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { managedBalances, managedSignal, profitFloorRaw } = require('./managedSignal');
const { mergeStates } = require('../intel/merge');

const nowSec = 1_800_000;
const poolInfo = { quoteDecimals: 2, tokenDecimals: 2, quoteIsNative: false };
const ledger = { availableQuoteRaw: '4000', tokenRaw: '0', costQuoteRaw: '0', lastEntryEpisodeId: null, lastSellSec: null };
const market = { eligible: true, recovery: { recovered: true }, episodeId: 'drawdown-1800000', buyPaused: false, sellPaused: false, exitFlowQuote: 500, lastOutsideBuySec: nowSec - 10 };
const engine = { minTradeQuote: '1' };
const config = { engine, gas: { reserveHype: 1n } };

function signal({ m = market, basis = ledger, effective = { state: 'calm' }, mid = 0.65, quoteRaw = 100_000n } = {}) {
  const funds = managedBalances({ ledger: basis, balances: { quoteRaw, tokenRaw: 100_000n }, poolInfo, config });
  return managedSignal({
    ledger: basis, funds, market: m, effective, engine, limits: { maxTradePct: 20, maxTradeQuote: 20 },
    strategy: { sizeScale: 1 }, capitalQuote: 100, tokenValueShare: 0.1, maxTokenPct: 80,
    read: { mid, blockTime: nowSec }, poolInfo,
  });
}

test('the 35% signal budgets only eligible fee funds and consumes each episode once', () => {
  const buy = signal();
  assert.equal(buy.action, 'buy');
  assert.equal(buy.sizeQuote, 10);
  assert.equal(buy.maxInputRaw, 1000n);
  assert.equal(signal({ quoteRaw: 105n }).reason, 'below_min_trade', 'retain one minimum trade of wallet reserve');
  assert.equal(signal({ basis: { ...ledger, lastEntryEpisodeId: market.episodeId } }).reason, 'managed_episode_filled');
  assert.equal(signal({ m: { ...market, recovery: { recovered: false } } }).action, 'wait');
});

test('fee starvation blocks the profit exit even with 2x inventory and active outside buying', () => {
  const basis = { ...ledger, availableQuoteRaw: '0', tokenRaw: '5000', costQuoteRaw: '3000' };
  assert.equal(signal({ basis, mid: 1.3 }).reason, 'managed_fee_funds_low');
  const funded = { ...basis, availableQuoteRaw: '100' };
  const sell = signal({ basis: funded, mid: 1.3 });
  assert.equal(sell.action, 'sell');
  assert.equal(sell.maxInputRaw, 500n);
  assert.equal(profitFloorRaw(funded, sell.maxInputRaw), 600n);
  assert.equal(profitFloorRaw({ ...funded, costQuoteRaw: '3001' }, sell.maxInputRaw), 601n);
  assert.equal(signal({ basis: funded, mid: 1.3, m: { ...market, sellPaused: true, sellReason: 'rapid_drop_5m' } }).reason, 'rapid_drop_5m');
  assert.equal(signal({ basis: { ...funded, lastSellSec: nowSec - 60 }, mid: 1.3 }).reason, 'managed_profit_interval');
  assert.equal(signal({ basis: funded, mid: 1.3, m: { ...market, lastOutsideBuySec: nowSec - 901 } }).reason, 'managed_no_fresh_buying');
});

test('only a fresh valid Claude review can reduce or veto a locally eligible order', () => {
  const rules = { state: 'calm' };
  const nowMs = nowSec * 1000;
  const intelConfig = { everyMin: 10, minConfidence: 0.5, canHalt: true };
  const review = (suggest, ageMs = 0) => mergeStates({ rules, nowMs, intelConfig, intel: {
    id: 1, at: new Date(nowMs - ageMs), parsed: { state: 'calm', confidence: 0.9, suggest },
  } });
  assert.equal(signal({ effective: review({ size_mult: 0.5 }) }).sizeQuote, 5);
  assert.equal(signal({ effective: review({ allow_buys: false }) }).reason, 'buys_off');
  assert.equal(signal({ effective: review({ allow_buys: false }, 30 * 60_000) }).sizeQuote, 10);
  assert.equal(signal({ effective: mergeStates({ rules, nowMs, intelConfig, intel: { parsed: null } }) }).sizeQuote, 10);
});
