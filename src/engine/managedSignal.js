'use strict';
const { rowFor } = require('./states');
const { clampSuggest } = require('../intel/merge');
const { toNum, toRaw } = require('../market/price');

const minimum = (a, b) => a < b ? a : b;
const subtract = (a, b) => a > b ? a - b : 0n;
const EXIT_INTERVAL_SEC = 30 * 60;
// The most a trade may be under MAX_TRADE_PCT, a hair inside it: a trade sized at the limit itself is
// refused by the trade_size check whenever the arithmetic rounds up (66.73271027157165 against 15%
// of 444.88473514381093, live on 2026-12-12), and a quiet swap is sized at exactly that limit.
const pctCapQuote = (capitalQuote, pct) => (capitalQuote * pct / 100) * (1 - 1e-9);

function managedBalances({ ledger, balances, poolInfo, config }) {
  const minTradeRaw = toRaw(config.engine.minTradeQuote, poolInfo.quoteDecimals);
  const gasReserve = poolInfo.quoteIsNative ? config.gas.reserveHype : 0n;
  const quoteRaw = subtract(BigInt(balances.quoteRaw), gasReserve);
  const feeRaw = minimum(BigInt(ledger?.availableQuoteRaw ?? 0), quoteRaw);
  const heldRaw = BigInt(ledger?.tokenRaw ?? 0);
  const quietRaw = BigInt(ledger?.quiet?.tokenRaw ?? 0);
  return {
    minTradeRaw, feeRaw, heldRaw,
    fundingAvailable: minTradeRaw > 0n && feeRaw >= minTradeRaw,
    inventoryKnown: heldRaw + quietRaw <= BigInt(balances.tokenRaw),
  };
}

function managedBuyBudget(funds, feeCapPct = 25) {
  const feeCap = funds.feeRaw * BigInt(feeCapPct) / 100n;
  return minimum(feeCap, subtract(funds.feeRaw, funds.minTradeRaw));
}

function managedSignal({ ledger, funds, market, effective, engine, limits, strategy, stateTable, depthCap, capitalQuote, tokenValueShare, maxTokenPct, read, poolInfo }) {
  const state = effective.state;
  const d = market.drawdownPct == null ? 0 : -market.drawdownPct / 100;
  const base = { state, d, t: 0.35 };
  const wait = (reason) => ({ ...base, action: 'wait', sizeQuote: 0, reason });
  if (!funds.fundingAvailable) return wait('managed_fee_funds_low');
  if (!funds.inventoryKnown) return wait('managed_inventory_mismatch');
  if (effective.suggest?.pause_minutes > 0) return wait('managed_claude_pause');
  const row = rowFor(state, stateTable);
  const suggest = clampSuggest(effective.suggest);
  if (!(row.sizeMult > 0)) return wait(`state_${state}`);

  const { quoteDecimals, tokenDecimals } = poolInfo;
  const costRaw = BigInt(ledger.costQuoteRaw);
  const hasPosition = funds.heldRaw > 0n && costRaw > 0n;
  const avgEntry = hasPosition ? toNum(costRaw, quoteDecimals) / toNum(funds.heldRaw, tokenDecimals) : 0;
  const sell = hasPosition && read.mid >= 2 * avgEntry * (1 - 8 * Number.EPSILON);
  const action = sell ? 'sell' : 'buy';
  const depth = depthCap?.[action];
  if (depthCap && !(Number.isFinite(depth) && depth >= 0)) return wait('no_depth');
  const maxTrade = Math.min(pctCapQuote(capitalQuote, limits.maxTradePct), limits.maxTradeQuote ?? Infinity, depth ?? Infinity);
  const scale = Math.min(1, Math.max(0, strategy.sizeScale)) * row.sizeMult * suggest.size_mult;

  let maxInputRaw;
  let initialQuote;
  let metadata;
  if (sell) {
    if (market.sellPaused) return wait(market.sellReason ?? 'managed_sell_paused');
    if (!(row.allowSells && suggest.allow_sells)) return wait('sells_off');
    if (!(market.exitFlowQuote > 0)) return wait('managed_no_outside_buying');
    if (ledger.lastSellSec !== null && read.blockTime - ledger.lastSellSec < EXIT_INTERVAL_SEC) return wait('managed_profit_interval');
    if (!(market.lastOutsideBuySec > (ledger.lastSellSec ?? 0) && read.blockTime - market.lastOutsideBuySec <= 15 * 60)) {
      return wait('managed_no_fresh_buying');
    }
    maxInputRaw = funds.heldRaw / 10n;
    initialQuote = Math.min(toNum(maxInputRaw, tokenDecimals) * read.mid, market.exitFlowQuote);
    metadata = { kind: 'profit' };
  } else {
    if (market.buyPaused || !market.eligible || market.recovery?.recovered !== true || market.episodeId == null) {
      return wait(market.buyReason ?? 'managed_wait_for_dip');
    }
    if (market.episodeId === ledger.lastEntryEpisodeId) return wait('managed_episode_filled');
    if (!(row.allowBuys && suggest.allow_buys)) return wait('buys_off');
    if (!(tokenValueShare < maxTokenPct / 100)) return wait('inventory_full');
    maxInputRaw = managedBuyBudget(funds);
    initialQuote = toNum(maxInputRaw, quoteDecimals);
    metadata = { kind: 'entry', episodeId: market.episodeId };
  }
  const sizeQuote = Math.min(maxTrade, initialQuote) * scale;
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return wait('below_min_trade');
  return {
    ...base, action, sizeQuote, maxInputRaw, managed: metadata,
    reason: sell ? 'managed_profit_take' : 'managed_recovered_dip',
    ...(depthCap ? { depthCapQuote: depth } : {}),
  };
}

// Round the required price up in raw quote units. Both the quote and the encoded minimum must clear it.
function profitFloorRaw(ledger, inputRaw) {
  const tokens = BigInt(ledger.tokenRaw);
  return (2n * BigInt(ledger.costQuoteRaw) * inputRaw + tokens - 1n) / tokens;
}

module.exports = { managedBalances, managedBuyBudget, managedSignal, profitFloorRaw, pctCapQuote };
