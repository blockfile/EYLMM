'use strict';
const crypto = require('crypto');
const { rowFor } = require('./states');
const { supportTable } = require('./support');
const { clampSuggest } = require('../intel/merge');

// Inventory unwind (UNWIND): tokens the agent bought on others' dumps are sold back bit by bit while
// the pool is quiet, so quote is ready for the next dump. It starts once the agent has bought nothing
// for UNWIND_AFTER_MIN (tokens are interchangeable: first in, first out means "the newest buy is that
// old"), sells a random UNWIND_SLICE_MIN_PCT to UNWIND_SLICE_MAX_PCT of the token held, one slice
// after a random UNWIND_MIN_SEC to UNWIND_MAX_SEC with no trade by anyone, and stops once the token
// is under UNWIND_STOP_TOKEN_PCT of the wallet. It can run alongside QUIET_BUYS; when both are
// enabled, the tick gives an actionable unwind sell priority over a quiet buy. After each filled
// unwind sell, the next eligible quiet decision buys back 50% of that sold quote value.
// Pure: nothing here reads a clock or the chain.

const REASON = 'inventory unwind';
const isUnwindReason = (reason) => typeof reason === 'string' && reason.startsWith(REASON);

// The wait after the last trade anyone made and this slice's share of the token held: drawn from the
// process's secret and that trade's time, so the same until the next trade and not computable from
// outside. → { waitSec in [minSec, maxSec], slicePct in [sliceMinPct, sliceMaxPct] }
function unwindPlan(lastActivitySec, salt, { minSec, maxSec, sliceMinPct, sliceMaxPct }) {
  const h = crypto.createHmac('sha256', salt).update(`unwind:${lastActivitySec}`).digest();
  const a = h.readUInt32BE(0) / 2 ** 32;
  const b = h.readUInt32BE(4) / 2 ** 32;
  const lo = Math.min(minSec, maxSec);
  const hi = Math.max(minSec, maxSec);
  const pLo = Math.min(sliceMinPct, sliceMaxPct);
  const pHi = Math.max(sliceMinPct, sliceMaxPct);
  return { waitSec: Math.floor(lo + a * (hi - lo + 1)), slicePct: pLo + b * (pHi - pLo) };
}

// The time of our newest filled buy, or null when there is none in ownTrades.
function lastBuyOf(ownTrades) {
  let last = null;
  for (const t of ownTrades || []) if (t.side === 'buy' && typeof t.time === 'number' && (last === null || t.time > last)) last = t.time;
  return last;
}

function lastOwnTradeOf(ownTrades) {
  let last = null;
  for (const trade of ownTrades || []) {
    if (!trade || typeof trade !== 'object') continue;
    if (!last || (typeof trade.time === 'number' && trade.time >= (Number(last.time) || -Infinity))) last = trade;
  }
  return last;
}

function quoteOf(trade) {
  const value = trade && (trade.quote ?? trade.quoteAmount ?? trade.amountInQuote ?? trade.sizeQuote);
  const amount = Number(value);
  return Number.isFinite(amount) && amount > 0 ? amount : 0;
}

// The decision, in decideSignal's shape, or null when there is nothing to unwind now (the candle
// strategy's own wait stands then): switched off, the pool not quiet for the drawn wait, a buy of ours
// too recent, or the token already under the stop.
function decideUnwind({ settings, nowSec, lastActivitySec, lastBuySec, ownTrades = [], plan, mid, capitalQuote, tokenValueShare, effective, engine, limits, depthCap = null }) {
  if (!settings || !settings.enabled) return null;
  if (!(Number.isFinite(nowSec) && Number.isFinite(lastActivitySec))) return null;
  if (!(nowSec - lastActivitySec >= plan.waitSec)) return null;
  if (lastBuySec !== null && lastBuySec !== undefined && nowSec - lastBuySec < settings.afterMin * 60) return null;
  const stop = settings.stopTokenPct / 100;
  if (!(tokenValueShare > stop) || !(capitalQuote > 0)) return null;
  const state = effective && effective.state ? effective.state : 'unknown';
  const wait = (reason) => ({ action: 'wait', reason, d: 0, t: 0, sizeQuote: 0, state });
  if (!(Number.isFinite(mid) && mid > 0)) return wait('no_price');
  const row = rowFor(state, supportTable(null));
  const suggest = clampSuggest(effective && effective.suggest);
  if (row.sizeMult === 0) return wait(`state_${state}`);

  const lastOwnTrade = lastOwnTradeOf(ownTrades);
  if (lastOwnTrade && lastOwnTrade.side === 'sell' && isUnwindReason(lastOwnTrade.reason)) {
    if (!(row.allowBuys && suggest.allow_buys)) return wait('buys_off');
    let sizeQuote = quoteOf(lastOwnTrade) * 0.5;
    sizeQuote = Math.min(sizeQuote, (capitalQuote * limits.maxTradePct) / 100);
    if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) sizeQuote = Math.min(sizeQuote, Number(limits.maxTradeQuote));
    let capQuote = null;
    if (depthCap !== null && depthCap !== undefined) {
      const side = typeof depthCap === 'object' ? depthCap.buy : undefined;
      if (!(typeof side === 'number' && Number.isFinite(side) && side >= 0)) return wait('no_depth');
      capQuote = side;
      sizeQuote = Math.min(sizeQuote, capQuote);
    }
    if (!(sizeQuote >= Number(engine.minTradeQuote))) return capQuote === null ? wait('below_min_trade') : { ...wait('below_min_trade'), depthCapQuote: capQuote };
    const buyback = { action: 'buy', reason: `${REASON}: buy back 50% of last unwind`, d: 0, t: 0, sizeQuote, state };
    return capQuote === null ? buyback : { ...buyback, depthCapQuote: capQuote };
  }

  if (!(row.allowSells && suggest.allow_sells)) return wait('sells_off');

  const tokenValue = tokenValueShare * capitalQuote;
  // What is above the stop. Less than a minimum trade: the unwind is done, and says nothing.
  const room = tokenValue - stop * capitalQuote;
  if (!(room >= Number(engine.minTradeQuote))) return null;
  // The slice, and never past the stop: the last one lands the token on UNWIND_STOP_TOKEN_PCT.
  let sizeQuote = Math.min(tokenValue * (plan.slicePct / 100), room);
  sizeQuote = Math.min(sizeQuote, (capitalQuote * limits.maxTradePct) / 100);
  if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) sizeQuote = Math.min(sizeQuote, Number(limits.maxTradeQuote));
  let capQuote = null;
  if (depthCap !== null && depthCap !== undefined) {
    const side = typeof depthCap === 'object' ? depthCap.sell : undefined;
    if (!(typeof side === 'number' && Number.isFinite(side) && side >= 0)) return wait('no_depth');
    capQuote = side;
    sizeQuote = Math.min(sizeQuote, capQuote);
  }
  const withCap = (r) => (capQuote === null ? r : { ...r, depthCapQuote: capQuote });
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return withCap(wait('below_min_trade'));
  const idle = lastBuySec === null || lastBuySec === undefined ? 'no recent buy' : `no buy for ${Math.floor((nowSec - lastBuySec) / 60)} min`;
  return withCap({ action: 'sell', reason: `${REASON}: ${plan.slicePct.toFixed(1)}% of the token held, ${idle}`, d: 0, t: 0, sizeQuote, state });
}

module.exports = { unwindPlan, lastBuyOf, decideUnwind, isUnwindReason, REASON };
