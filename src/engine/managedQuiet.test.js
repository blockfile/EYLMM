'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { quietMarket, managedQuietSignal, approvedQuietQuote } = require('./managedQuiet');

const sec = 1_790_000_000;
const ourAddress = '0x0000000000000000000000000000000000000001';
const read = { blockTime: sec, blockNumber: 1000, mid: 1 };
const tape = { complete: true, coveredFromSec: sec - 2000, points: [{ blockTime: sec - 1800, mid: 1 }], swaps: [] };

test('quiet eligibility requires complete coverage and leaves the cycle for real flow or a price excursion', () => {
  assert.equal(quietMarket({ read, tape, ourAddress }), null);
  assert.equal(quietMarket({ read, tape: { ...tape, coveredFromSec: sec - 1799 }, ourAddress }), 'managed_quiet_history');
  assert.equal(quietMarket({ read, tape: { ...tape, complete: false }, ourAddress }), 'managed_quiet_history');
  const swap = { blockTime: sec - 1, blockNumber: 999, quote: 0.02, priceAfter: 1 };
  assert.equal(quietMarket({ read, tape: { ...tape, swaps: [swap] }, ourAddress }), 'managed_quiet_activity');
  const ownSwap = { ...swap, trader: ourAddress };
  assert.equal(quietMarket({ read, tape: { ...tape, swaps: [ownSwap] }, ourAddress }), null);
  const ownExcursion = { ...ownSwap, priceAfter: 1.02 };
  assert.equal(quietMarket({ read, tape: { ...tape, swaps: [ownExcursion] }, ourAddress }), 'managed_quiet_price_move');
});

test('quiet swaps can restart during a regular recovery hold once the active hazard has cleared', () => {
  const e18 = 10n ** 18n;
  const inputs = {
    maxQuote: 0.05, read, tape, ourAddress,
    ledger: {}, funds: { fundingAvailable: true, inventoryKnown: true, feeRaw: e18, minTradeRaw: e18 / 100n },
    market: { buyReason: null, buyPausedAtSec: null, sellPausedAtSec: null },
    effective: { state: 'calm' }, engine: { minTradeQuote: '0.01' },
    limits: { maxTradeQuote: 1, maxTradePct: 20, oppositeSideGapSec: 300 },
    strategy: { sizeScale: 1 }, capitalQuote: 10, tokenValueShare: 0, maxTokenPct: 50,
    poolInfo: { quoteDecimals: 18, tokenDecimals: 18, quoteIsNative: true },
  };
  assert.equal(managedQuietSignal(inputs).action, 'buy');
  const held = { ...inputs.market, buyPausedAtSec: sec - 100, buyReason: 'awaiting_recovery' };
  assert.equal(managedQuietSignal({ ...inputs, market: held }).action, 'buy');
  const withInventory = { ...inputs, market: { ...held, sellPausedAtSec: sec - 20 }, ledger: { quiet: { tokenRaw: String(e18 / 20n) } } };
  assert.equal(managedQuietSignal(withInventory).action, 'sell');
  for (const reason of ['rapid_drop_5m', 'rapid_drop_15m', 'sandwich', 'repeated_counter_flow', 'module_b_sell_off', 'module_b_risk', 'module_b_emergency']) {
    for (const candidate of [inputs, withInventory]) {
      const signal = managedQuietSignal({ ...candidate, market: { ...held, buyReason: reason } });
      assert.equal(signal.action, 'wait');
      assert.equal(signal.reason, reason);
    }
  }
  const noFees = managedQuietSignal({ ...withInventory, funds: { ...inputs.funds, fundingAvailable: false } });
  assert.equal(noFees.reason, 'managed_fee_funds_low');

  const maximum = e18 / 20n;
  const larger = { ...inputs, maxQuote: 0.5 };
  assert.equal(managedQuietSignal(larger).sizeQuote, 0.05);
  const buy = { action: 'buy', amountInRaw: maximum };
  assert.equal(approvedQuietQuote({ ...larger, proposal: buy }), 0.05);
  assert.equal(approvedQuietQuote({ ...larger, proposal: { ...buy, amountInRaw: maximum + 1n } }), null);
  const limited = { ...larger, funds: { ...inputs.funds, feeRaw: 4n * inputs.funds.minTradeRaw } };
  assert.equal(managedQuietSignal(limited).sizeQuote, 0.01);
  assert.equal(approvedQuietQuote({ ...limited, proposal: { ...buy, amountInRaw: inputs.funds.minTradeRaw + 1n } }), null);
  assert.equal(approvedQuietQuote({ ...withInventory, proposal: { action: 'sell', amountInRaw: maximum, expectedOutRaw: maximum + 1n } }), null);
  assert.equal(managedQuietSignal({ ...larger, effective: { state: 'calm', suggest: { allow_sells: false } } }).reason, 'managed_quiet_side_paused');
  assert.equal(managedQuietSignal({ ...larger, poolInfo: { ...inputs.poolInfo, quoteIsNative: false } }), null);
  const nonNativePaper = {
    ...larger, poolInfo: { ...inputs.poolInfo, quoteIsNative: false }, paperQuoteCapRaw: maximum / 2n,
  };
  assert.equal(managedQuietSignal(nonNativePaper).sizeQuote, 0.025);
  assert.equal(approvedQuietQuote({ ...nonNativePaper, proposal: { ...buy, amountInRaw: maximum / 2n } }), 0.025);
  assert.equal(approvedQuietQuote({ ...nonNativePaper, proposal: buy }), null);

  const afterBuy = {
    ...inputs, limits: { ...inputs.limits, oppositeSideGapSec: 180 },
    ledger: { quiet: { tokenRaw: String(maximum), lastFillSide: 'buy', lastFillSec: sec - 299 } },
  };
  assert.equal(managedQuietSignal(afterBuy).reason, 'managed_quiet_interval');
  afterBuy.ledger.quiet.lastFillSec -= 1;
  assert.equal(managedQuietSignal(afterBuy).action, 'sell');
  assert.equal(managedQuietSignal({
    ...afterBuy, ledger: { quiet: { ...afterBuy.ledger.quiet, tokenRaw: '1' } },
  }).reason, 'below_min_trade');
  afterBuy.ledger.quiet.lastFillSide = 'sell';
  assert.equal(managedQuietSignal(afterBuy).action, 'buy');
});

test('a quiet buy sized by MAX_TRADE_PCT passes the trade_size check (live 2026-12-12: 15% of 444.88473514381093)', () => {
  const { trade_size: tradeSize } = require('../risk/checks');
  const { toRaw, toNum } = require('../market/price');
  const e18 = 10n ** 18n;
  for (const [capitalQuote, maxTradePct] of [[444.88473514381093, 15], [446.2166919693394, 20], [379.28418817393849, 15], [1000 / 3, 7]]) {
    const limits = { maxTradeQuote: 210, maxTradePct, oppositeSideGapSec: 300 };
    const signal = managedQuietSignal({
      maxQuote: 0.05, paperQuoteCapRaw: 209n * e18, read, tape, ourAddress,
      ledger: {}, funds: { fundingAvailable: true, inventoryKnown: true, feeRaw: 400n * e18, minTradeRaw: 20n * e18 },
      market: { buyReason: null }, effective: { state: 'calm' }, engine: { minTradeQuote: '20' }, limits,
      strategy: { sizeScale: 1 }, capitalQuote, tokenValueShare: 0, maxTokenPct: 80,
      poolInfo: { quoteDecimals: 18, tokenDecimals: 18, quoteIsNative: false },
    });
    assert.equal(signal.action, 'buy');
    // The proposal's amount, as buildProposal makes it: the size in raw units, truncated, and back.
    const amountInQuote = toNum(toRaw(signal.sizeQuote, 18), 18);
    assert.equal(tradeSize({ capitalQuote, limits, proposal: { amountInQuote } }).ok, true, `${amountInQuote} of ${maxTradePct}% of ${capitalQuote}`);
    assert.ok(amountInQuote > capitalQuote * maxTradePct / 100 * (1 - 1e-8), 'and it is the limit to within a hundred-millionth');
  }
});
