'use strict';
const crypto = require('crypto');
const { rowFor } = require('./states');
const { supportTable } = require('./support');
const { clampSuggest } = require('../intel/merge');
const { ownVwap } = require('./candles');

// Quiet-period buys (QUIET_BUYS): when nobody has traded the pool for a while, one small buy, so
// the chart does not sit flat. After every five quiet buys, emit one matching sell signal.
// Each buy is real spending out of its own daily budget (QUIET_DAILY_BUDGET_QUOTE), and every risk
// check but volume_share still runs on it (in a pool nobody else trades, our share of the volume
// is the whole of it: the budget is the cap there). Pure: nothing here reads a clock or the chain.

const REASON = 'quiet buy';
const SELL_EVERY = 5;
const isQuietReason = (reason) => typeof reason === 'string' && (reason === REASON || reason.startsWith(`${REASON}:`));

function tradeSide(trade) {
  return String(trade && (trade.side || trade.action || trade.type || '')).toLowerCase();
}

function quietBuysSinceLastSell(ownTrades) {
  const trades = Array.isArray(ownTrades) ? ownTrades : [];
  let lastSell = -1;
  for (let i = trades.length - 1; i >= 0; i -= 1) {
    if (tradeSide(trades[i]) === 'sell') {
      lastSell = i;
      break;
    }
  }
  return trades.slice(lastSell + 1).filter((trade) => tradeSide(trade) === 'buy' && isQuietReason(trade.reason));
}

function tokenAmountOf(trade) {
  const value = trade && (trade.sizeToken ?? trade.tokenAmount ?? trade.amountToken ?? trade.tokens ?? trade.amountOut);
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

// How long to wait after the last trade anyone made, and how much to buy then: drawn from the
// process's secret and that trade's time, so the same until the next trade and not computable
// from outside. → { waitSec in [minSec, maxSec], sizeQuote in [sizeMinQuote, sizeMaxQuote] }
function quietPlan(lastActivitySec, salt, { minSec, maxSec, sizeMinQuote, sizeMaxQuote }) {
  const h = crypto.createHmac('sha256', salt).update(`quiet:${lastActivitySec}`).digest();
  const a = h.readUInt32BE(0) / 2 ** 32;
  const b = h.readUInt32BE(4) / 2 ** 32;
  const lo = Math.min(minSec, maxSec);
  const hi = Math.max(minSec, maxSec);
  const sLo = Math.min(Number(sizeMinQuote), Number(sizeMaxQuote));
  const sHi = Math.max(Number(sizeMinQuote), Number(sizeMaxQuote));
  return { waitSec: Math.floor(lo + a * (hi - lo + 1)), sizeQuote: sLo + b * (sHi - sLo) };
}

// The last time anyone traded: the newest swap on the tape or trade of ours (a paper trade is not
// on the chain), else `fallbackSec` (the first price the agent saw: it has watched since then).
function lastActivityOf({ swaps, ownTrades, fallbackSec }) {
  let last = -Infinity;
  for (const s of swaps || []) if (typeof s.blockTime === 'number' && s.blockTime > last) last = s.blockTime;
  for (const t of ownTrades || []) if (typeof t.time === 'number' && t.time > last) last = t.time;
  return Number.isFinite(last) ? last : fallbackSec;
}

// The decision, in decideSignal's shape, or null while the pool is not quiet long enough yet (the
// candle strategy's own wait stands then).
//   plan              quietPlan's
//   spent24hQuote     what quiet buys spent over the last 24 h
function decideQuiet({ settings, nowSec, lastActivitySec, plan, spent24hQuote, mid, ownTrades = [], candle, capitalQuote, tokenValueShare, effective, engine, limits, strategy, depthCap = null }) {
  if (!settings || !settings.enabled) return null;
  if (!(Number.isFinite(lastActivitySec) && Number.isFinite(nowSec))) return null;
  const quietSec = nowSec - lastActivitySec;
  if (!(quietSec >= plan.waitSec)) return null;
  const state = effective && effective.state ? effective.state : 'unknown';
  const wait = (reason) => ({ action: 'wait', reason, d: 0, t: 0, sizeQuote: 0, state });
  if (!(Number.isFinite(mid) && mid > 0)) return wait('no_price');
  const row = rowFor(state, supportTable(strategy ? strategy.table : null));
  const suggest = clampSuggest(effective && effective.suggest);
  if (row.sizeMult === 0) return wait(`state_${state}`);

  const quietBuys = quietBuysSinceLastSell(ownTrades);
  if (quietBuys.length >= SELL_EVERY) {
    if (row.allowSells === false || suggest.allow_sells === false) return wait('sells_off');
    if (!(tokenValueShare > 0)) return wait('no_inventory');
    const accumulatedToken = quietBuys.reduce((sum, trade) => sum + tokenAmountOf(trade), 0);
    if (!(accumulatedToken > 0)) return wait('no_bought_token_amount');
    return {
      action: 'sell',
      reason: `${REASON}: sell after ${SELL_EVERY} buys`,
      d: 0,
      t: 0,
      sizeToken: accumulatedToken,
      state,
    };
  }

  if (!(row.allowBuys && suggest.allow_buys)) return wait('buys_off');

  if (!(capitalQuote > 0)) return wait('no_capital');
  if (!(tokenValueShare < candle.maxTokenPct / 100)) return wait('inventory_full');
  const soldAt = ownVwap(ownTrades, 'sell', nowSec - candle.memoryMin * 60);
  if (soldAt !== null && mid > soldAt) return wait('above_last_sell');

  let sizeQuote = plan.sizeQuote;
  const left = Number(settings.dailyBudgetQuote) - spent24hQuote;
  if (!(left >= Number(engine.minTradeQuote)) || !(left > 0)) return wait('quiet_budget_spent');
  sizeQuote = Math.min(sizeQuote, left, (capitalQuote * limits.maxTradePct) / 100);
  if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) sizeQuote = Math.min(sizeQuote, Number(limits.maxTradeQuote));
  let capQuote = null;
  if (depthCap !== null && depthCap !== undefined) {
    const side = typeof depthCap === 'object' ? depthCap.buy : undefined;
    if (!(typeof side === 'number' && Number.isFinite(side) && side >= 0)) return wait('no_depth');
    capQuote = side;
    sizeQuote = Math.min(sizeQuote, capQuote);
  }
  const withCap = (r) => (capQuote === null ? r : { ...r, depthCapQuote: capQuote });
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return withCap(wait('below_min_trade'));
  const mins = Math.floor(quietSec / 60);
  return withCap({ action: 'buy', reason: `${REASON}: no trade for ${mins} min`, d: 0, t: 0, sizeQuote, state });
}

module.exports = { quietPlan, lastActivityOf, decideQuiet, isQuietReason, REASON, SELL_EVERY };
