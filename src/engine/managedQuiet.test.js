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
  // The configured cap is the cap: nothing is hard-wired under it (0.05 HYPE was, until 2026-12-13).
  const wide = { ...inputs, maxQuote: 0.5 };
  assert.equal(managedQuietSignal(wide).sizeQuote, 0.25); // a quarter of the fee credit, under the 0.5 cap
  assert.equal(approvedQuietQuote({ ...wide, proposal: { action: 'buy', amountInRaw: e18 / 4n } }), 0.5);
  assert.equal(approvedQuietQuote({ ...wide, proposal: { action: 'buy', amountInRaw: e18 / 4n + 1n } }), null);
  assert.equal(managedQuietSignal({ ...wide, maxQuote: 0.1 }).sizeQuote, 0.1);
  const larger = inputs; // capped at the configured 0.05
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
    ledger: { quiet: { tokenRaw: String(maximum), lastFillSide: 'buy', lastFillSec: sec - 60 } },
    rolls: { intervalSec: 60, side: 0.9 },
  };
  const sell = { action: 'sell', amountInRaw: maximum, expectedOutRaw: maximum };
  for (const intervalSec of [60, 90, 120]) {
    const candidate = {
      ...afterBuy, rolls: { intervalSec },
      ledger: { quiet: { ...afterBuy.ledger.quiet, lastFillSec: sec - intervalSec + 1 } },
    };
    assert.equal(managedQuietSignal(candidate).reason, 'managed_quiet_interval');
    assert.equal(approvedQuietQuote({ ...candidate, proposal: sell }), null);
    candidate.ledger.quiet.lastFillSec -= 1;
    assert.equal(managedQuietSignal(candidate).action, 'sell');
    assert.equal(approvedQuietQuote({ ...candidate, proposal: sell }), 0.05);
  }
  assert.equal(managedQuietSignal({
    ...afterBuy, ledger: { quiet: { ...afterBuy.ledger.quiet, tokenRaw: '1' } },
  }).reason, 'below_min_trade');
  afterBuy.ledger.quiet.lastFillSide = 'sell';
  assert.equal(managedQuietSignal(afterBuy).action, 'sell');
  afterBuy.ledger.quiet.lastFillSide = 'buy';
  afterBuy.ledger.quiet.buys = 1;
  for (const [buys, side, action] of [
    [1, 0.2, 'sell'], [1, 0.4, 'buy'],
    [2, 0.4, 'sell'], [2, 0.6, 'buy'],
    [3, 0.9, 'sell'],
  ]) {
    const candidate = {
      ...afterBuy, rolls: { ...afterBuy.rolls, side },
      ledger: { quiet: { ...afterBuy.ledger.quiet, buys } },
    };
    assert.equal(managedQuietSignal(candidate).action, action);
    assert.equal(approvedQuietQuote({ ...candidate, proposal: buy }), action === 'buy' ? 0.05 : null);
    assert.equal(approvedQuietQuote({ ...candidate, proposal: sell }), action === 'sell' ? 0.05 : null);
  }
  // A random early sale can wait for another eligible buy if the lot is still too small.
  assert.equal(managedQuietSignal({
    ...afterBuy, rolls: { ...afterBuy.rolls, side: 0 },
    ledger: { quiet: { ...afterBuy.ledger.quiet, tokenRaw: '1' } },
  }).action, 'buy');
  // Stop accumulating if the fee allowance or wallet inventory limit prevents another buy.
  for (const guarded of [
    { ...afterBuy, funds: { ...inputs.funds, feeRaw: 3n * inputs.funds.minTradeRaw } },
    { ...afterBuy, tokenValueShare: 0.5 },
  ]) {
    assert.equal(managedQuietSignal(guarded).action, 'sell');
    assert.equal(approvedQuietQuote({ ...guarded, proposal: sell }), 0.05);
    assert.equal(approvedQuietQuote({ ...guarded, proposal: buy }), null);
  }
  afterBuy.ledger.quiet.buys = 3;
  assert.equal(managedQuietSignal(afterBuy).action, 'sell');
  afterBuy.ledger.quiet.tokenRaw = '0';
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

test('a quiet buy can be drawn smaller, never under the minimum trade and never over its full size', () => {
  const e18 = 10n ** 18n;
  const inputs = {
    maxQuote: 1, read, tape, ourAddress,
    ledger: {}, funds: { fundingAvailable: true, inventoryKnown: true, feeRaw: 400n * e18, minTradeRaw: 20n * e18 },
    market: { buyReason: null }, effective: { state: 'calm' }, engine: { minTradeQuote: '20' },
    limits: { maxTradeQuote: 80, maxTradePct: 50, oppositeSideGapSec: 300 },
    strategy: { sizeScale: 1 }, capitalQuote: 1000, tokenValueShare: 0, maxTokenPct: 80,
    poolInfo: { quoteDecimals: 18, tokenDecimals: 18, quoteIsNative: false }, paperQuoteCapRaw: 500n * e18,
  };
  const sizeAt = (sizeFactor) => managedQuietSignal({ ...inputs, sizeFactor }).sizeQuote;
  assert.equal(managedQuietSignal(inputs).sizeQuote, 80); // no factor: the full size
  assert.equal(sizeAt(1), 80);
  assert.equal(sizeAt(0.5), 40);
  assert.equal(sizeAt(0.75), 60);
  assert.equal(sizeAt(0.1), 20); // not under MIN_TRADE_QUOTE
  for (const bad of [0, -1, 1.5, NaN, null, 'x']) assert.equal(sizeAt(bad), 80);
  // The sale sells the whole lot, whatever the factor.
  const lot = { quiet: { tokenRaw: String(30n * e18), costQuoteRaw: String(30n * e18), lastFillSec: sec - 400, lastFillSide: 'buy' } };
  const sale = managedQuietSignal({ ...inputs, ledger: lot, sizeFactor: 0.5, rolls: { intervalSec: 120 } });
  assert.equal(sale.action, 'sell');
  assert.equal(sale.sizeQuote, 30);
  assert.equal(sale.sellAllRaw, 30n * e18);
});

test('quiet percentage sizing enforces exact input bounds and the creator fee cap', () => {
  const e18 = 10n ** 18n;
  const inputs = {
    maxQuote: 20, read, tape, ourAddress, sizeRange: { minPct: 20, maxPct: 40 },
    ledger: {}, funds: { fundingAvailable: true, inventoryKnown: true, feeRaw: 10n * e18, minTradeRaw: e18 },
    market: { buyReason: null }, effective: { state: 'calm' }, engine: { minTradeQuote: '1' },
    limits: { maxTradePct: 20 }, strategy: { sizeScale: 1 }, capitalQuote: 200, tokenValueShare: 0, maxTokenPct: 80,
    poolInfo: { quoteDecimals: 18, tokenDecimals: 18, quoteIsNative: true },
  };
  const sellInputs = { ...inputs, ledger: { quiet: { tokenRaw: String(10n * e18) } } };
  const requested = { sizeRange: { minPct: 30, maxPct: 50 }, feeCapPct: 40 };
  for (const [data, action, min, max] of [
    [inputs, 'buy', 18n * e18 / 10n, 25n * e18 / 10n],
    [{ ...inputs, feeCapPct: 40 }, 'buy', 18n * e18 / 10n, 36n * e18 / 10n],
    [{ ...inputs, ...requested }, 'buy', 27n * e18 / 10n, 4n * e18],
    [sellInputs, 'sell', 2n * e18, 4n * e18],
    [{ ...sellInputs, ...requested }, 'sell', 3n * e18, 5n * e18],
  ]) {
    const proposal = (amountInRaw) => ({ action, amountInRaw, expectedOutRaw: amountInRaw });
    for (const [size, expected] of [[0, min], [0.5, (min + max) / 2n], [1, max]]) {
      const signal = managedQuietSignal({ ...data, rolls: { size } });
      assert.equal(signal.action, action);
      assert.equal(signal.amountInRaw, expected);
      assert.equal(approvedQuietQuote({ ...data, proposal: proposal(expected) }), 20);
    }
    assert.equal(approvedQuietQuote({ ...data, proposal: proposal(min - 1n) }), null);
    assert.equal(approvedQuietQuote({ ...data, proposal: proposal(max + 1n) }), null);
    assert.equal(managedQuietSignal({ ...data, maxQuote: 1.5 }).reason, 'managed_quiet_size_range');
  }
  const fixed = { ...inputs, sizeRange: { minPct: 40, maxPct: 40 }, funds: { ...inputs.funds, feeRaw: 10n * e18 + 1n } };
  assert.equal(managedQuietSignal(fixed).reason, 'managed_quiet_size_range');
  const signal = managedQuietSignal({ ...fixed, feeCapPct: 40 });
  assert.equal(signal.action, 'buy');
  assert.equal(signal.amountInRaw, 36n * e18 / 10n);
  assert.equal(approvedQuietQuote({ ...fixed, feeCapPct: 40, proposal: signal }), 20);
});

test('the quiet ladder sizes consecutive sales of the accumulated lot', () => {
  const e18 = 10n ** 18n;
  const { bookManagedFill } = require('./managedLedger');
  const base = {
    maxQuote: 1, read, tape, ourAddress, ladder: true,
    funds: { fundingAvailable: true, inventoryKnown: true, feeRaw: 4000n * e18, minTradeRaw: 20n * e18 },
    market: { buyReason: null }, effective: { state: 'calm' }, engine: { minTradeQuote: '20' },
    limits: { maxTradeQuote: 100, maxTradePct: 50, oppositeSideGapSec: 300 },
    strategy: { sizeScale: 1 }, capitalQuote: 10000, tokenValueShare: 0, maxTokenPct: 80,
    poolInfo: { quoteDecimals: 18, tokenDecimals: 18, quoteIsNative: false }, paperQuoteCapRaw: 500n * e18,
  };
  const held = (quote, sells, side) => ({ quiet: {
    tokenRaw: String(BigInt(Math.round(quote / read.mid * 1e6)) * 10n ** 12n), costQuoteRaw: String(BigInt(quote) * e18),
    sells, lastFillSec: sec - 400, lastFillSide: side,
  } });
  const at = (ledger, { rolls, ...extra } = {}) => managedQuietSignal({
    ...base, ledger, ...extra, rolls: { intervalSec: 120, ...rolls },
  });
  const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 1e-6, `${actual} is not ${expected}`);

  // First sale: 25% to 40% of the lot, by the draw; not the whole lot.
  const low = at(held(100, 0, 'buy'), { rolls: { size: 0 } });
  assert.equal(low.action, 'sell');
  near(low.sizeQuote, 25);
  assert.equal(low.sellAllRaw, undefined);
  near(at(held(100, 0, 'buy'), { rolls: { size: 1 } }).sizeQuote, 40);
  near(at(held(100, 0, 'buy')).sizeQuote, 25); // no draw: the least
  const secondSale = at(held(70, 1, 'sell'));
  assert.equal(secondSale.action, 'sell');
  near(secondSale.sizeQuote, 38.5);
  // Second sale: 55% to 65%. Third: all of it.
  near(at(held(100, 1, 'buy'), { rolls: { size: 0.5 } }).sizeQuote, 60);
  const last = at(held(100, 2, 'buy'), { rolls: { size: 0.5 } });
  near(last.sizeQuote, 100);
  assert.equal(last.sellAllRaw, BigInt(held(100, 2, 'buy').quiet.tokenRaw));
  // A step that would leave less than a minimum trade sells all of it.
  const small = at(held(30, 0, 'buy'), { rolls: { size: 0 } });
  near(small.sizeQuote, 30);
  assert.ok(small.sellAllRaw > 0n);
  // Without the ladder a sale sells the lot at once.
  assert.ok(at(held(100, 0, 'buy'), { ladder: false }).sellAllRaw > 0n);

  // The ledger counts the sales of a lot and starts again when it is empty.
  const trade = (side, token, quote, blockTime) => ({ status: 'filled', side, tokenRaw: String(token), quoteRaw: String(quote), blockTime });
  let ledger = { availableQuoteRaw: String(1000n * e18), tokenRaw: '0', costQuoteRaw: '0' };
  const fill = (...args) => { ledger = bookManagedFill(ledger, trade(...args), { kind: 'quiet' }); return ledger.quiet; };
  assert.equal(fill('buy', 100n, 100n * e18, 1).sells, 0);
  assert.equal(fill('sell', 30n, 30n * e18, 2).sells, 1);
  assert.equal(fill('buy', 30n, 30n * e18, 3).sells, 1);
  assert.equal(fill('sell', 60n, 60n * e18, 4).sells, 2);
  assert.equal(fill('buy', 60n, 60n * e18, 5).sells, 2);
  assert.equal(fill('sell', 100n, 100n * e18, 6).sells, 0);
  assert.equal(ledger.quiet.tokenRaw, '0');
});
