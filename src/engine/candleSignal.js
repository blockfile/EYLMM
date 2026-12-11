'use strict';
const { rowFor } = require('./states');
const { supportTable } = require('./support');
const { clampSuggest } = require('../intel/merge');
const { ownVwap, MINUTE } = require('./candles');

// The candle strategy's decision (docs/superpowers/specs/2026-12-06-elymm-candle-strategy-design.md).
// Pure. It answers in decideSignal's shape, so the proposal, the risk checks and the fills after it
// are the ones the band strategy uses: { action, reason, d, t, sizeQuote, state [, depthCapQuote] }.
// Here `d` is the move the closed candles made (negative for a drop) and `t` the move a trade needs.
//
// A buy supports the chart: the last closed candles fell, others sold more than they bought, and
// the fall was not our own sale. A sell is a clip: the last closed candles rose on others' buying,
// the rise was not our own buy, and it takes only a share of what others bought in the last candle,
// so there is inventory left for the next round. Never the other side of the owner's own trading:
// a fall his wallets sold into is not bought, nor a rise they bought into sold (owner_move).
// Against traders who trade the other way round us: their volume counts for nothing (candles.js
// marks them), we never buy above what we lately sold at nor sell under what we lately bought at,
// and each minute's delay and size are jittered.
//
//   candles      buildCandles' closed candles, oldest first (a gap is null)
//   ownTrades    ownTradesOf's rows
//   ownerTrades  excludedTradesOf's rows: the owner's wallets' trades; null while they cannot all be
//                known (the stored swaps stop short of the read), and then no trade (swaps_behind).
//                Anything else throws
//   jitter       jitterFor's { delaySec, size } for the minute nowSec is in
//   settings     config.candle
//   strategy     the active version's view: targetTokenPct is not used here, sizeScale and table are
//   moduleB      Module B's actions for this tick (src/agent/moduleBStep.js; V2.0 8.3, 8.9 rule 3), or
//                null with B_MODES off, and then nothing below changes. After every other wait, a side
//                it has off waits buys_off or sells_off, a run that started before its tradeFromSec
//                waits missed_candles, and a factor under 1 shrinks the size once, after every cap
//                (the answer's `full` is then the trade before it: { sizeQuote, reason })
// The table is read with support mode's trending_down row (half size, buys allowed): holding a
// falling chart is what this strategy is for. manipulated and unknown still never trade.

const sum = (list, f) => list.reduce((a, c) => a + f(c), 0);
const pct = (x) => `${(x * 100).toFixed(2)}%`;
// Module B's factor on a side (V2.0 8.3): never above 1; anything that is not a number is 0 (off).
const sideFactor = (b, action) => {
  const f = action === 'buy' ? b.buyFactor : b.sellFactor;
  return typeof f === 'number' && Number.isFinite(f) ? Math.min(1, Math.max(0, f)) : 0;
};

// The unbroken run of candles at the end of the list that all go one way (`red`: close < open),
// at most `max` long, oldest first. Empty when the last candle is a gap or goes the other way.
function trailingRun(candles, red, max) {
  const run = [];
  for (let i = candles.length - 1; i >= 0 && run.length < max; i -= 1) {
    const c = candles[i];
    if (!c || !(red ? c.close < c.open : c.close > c.open)) break;
    run.unshift(c);
  }
  return run;
}

function decideCandle({ candles, mid, nowSec, ownTrades = [], ownerTrades, jitter, settings, capitalQuote, tokenValueShare, effective, engine, limits, strategy, depthCap = null, moduleB = null }) {
  // Without the owner's trades it cannot tell whether a move was his: no decision (fail closed).
  if (ownerTrades !== null && !Array.isArray(ownerTrades)) throw new Error('decideCandle: ownerTrades must be a list');
  const state = effective && effective.state ? effective.state : 'unknown';
  const wait = (reason, d = 0, t = 0) => ({ action: 'wait', reason, d, t, sizeQuote: 0, state });
  if (!(Number.isFinite(mid) && mid > 0)) return wait('no_price');
  const list = Array.isArray(candles) ? candles : [];
  const last = list.length ? list[list.length - 1] : null;
  if (!last) return wait('no_candle');

  const row = rowFor(state, supportTable(strategy ? strategy.table : null));
  const suggest = clampSuggest(effective && effective.suggest);
  if (row.sizeMult === 0) return wait(`state_${state}`);
  if (!(capitalQuote > 0)) return wait('no_capital');

  const dropT = settings.dropBps / 1e4;
  const riseT = settings.riseBps / 1e4;
  const reds = trailingRun(list, true, settings.dropCandles);
  const greens = trailingRun(list, false, settings.upCandles);
  const drop = reds.length ? (reds[0].open - last.close) / reds[0].open : 0;
  const rise = greens.length === settings.upCandles ? (last.close - greens[0].open) / greens[0].open : 0;

  let action = 'wait';
  if (reds.length && drop >= dropT) action = 'buy';
  else if (greens.length === settings.upCandles && rise >= riseT) action = 'sell';
  if (action === 'wait') return wait('no_move', reds.length ? -drop : rise, reds.length ? dropT : riseT);
  const d = action === 'buy' ? -drop : rise;
  const t = action === 'buy' ? dropT : riseT;
  const no = (reason) => wait(reason, d, t);

  // One trade a candle, and not before this minute's delay has passed.
  const minuteStart = Math.floor(nowSec / MINUTE) * MINUTE;
  if (ownTrades.some((o) => o.time >= minuteStart)) return no('traded_this_candle');
  if (nowSec < minuteStart + jitter.delaySec) return no('jitter_delay');
  if (action === 'buy' && !(row.allowBuys && suggest.allow_buys)) return no('buys_off');
  if (action === 'sell' && !(row.allowSells && suggest.allow_sells)) return no('sells_off');

  const since = nowSec - settings.memoryMin * 60;
  // CANDLE_MIN_FLOW_QUOTE: the least outside net flow a trade answers, the flow itself and not our
  // share of it. A setting that is not a number of at least 0 never trades (fail closed).
  const minFlow = Number.isFinite(settings.minFlowQuote) && settings.minFlowQuote >= 0 ? settings.minFlowQuote : Infinity;
  // Review 2026-12-08 (F4): ELYMM never trades against the owner's wallets. A trade of theirs on the
  // other side from ours, from the run's first candle to now (the open minute too), however small and
  // whatever others traded beside it, stops the trade: the move, or its timing, may be the owner's.
  // A side or time that cannot be read counts against, and so do trades not all known (null).
  const ownerWait = (run) => {
    if (ownerTrades === null) return 'swaps_behind';
    const from = run[0].minute * MINUTE;
    return ownerTrades.some((o) => !o || (o.side !== action && !(o.time < from))) ? 'owner_move' : null;
  };
  let flow; // others' net flow that sizes the trade, in quote
  let heavy = false;
  let sellPct = settings.sellSharePct;
  if (action === 'buy') {
    const run = reds;
    const outSell = sum(run, (c) => c.outSell);
    const outNet = outSell - sum(run, (c) => c.outBuy);
    // A fall our own sale made is not one to buy back; nor is one only counter-traders made.
    if (sum(run, (c) => c.ourSell) >= outSell && sum(run, (c) => c.ourSell) > 0) return no('own_move');
    if (!(outNet > 0)) return no(sum(run, (c) => c.counterSell) > 0 ? 'counter_traders_only' : 'no_outside_selling');
    if (!(outNet >= minFlow)) return no('flow_too_small');
    const owner = ownerWait(run);
    if (owner) return no(owner);
    if (mid > run[0].open) return no('recovered');
    if (!(tokenValueShare < settings.maxTokenPct / 100)) return no('inventory_full');
    // CANDLE_BUY_ABOVE_SELL: the operator lets a buy into real selling go above our recent sells.
    if (!settings.buyAboveSell) {
      const soldAt = ownVwap(ownTrades, 'sell', since);
      if (soldAt !== null && mid > soldAt) return no('above_last_sell');
    }
    flow = outNet * (settings.buySharePct / 100);
  } else {
    const run = greens;
    const outBuy = sum(run, (c) => c.outBuy);
    if (sum(run, (c) => c.ourBuy) >= outBuy && sum(run, (c) => c.ourBuy) > 0) return no('own_move');
    const lastNet = last.outBuy - last.outSell;
    if (!(lastNet > 0)) return no(last.counterBuy > 0 ? 'counter_traders_only' : 'no_outside_buying');
    if (!(lastNet >= minFlow)) return no('flow_too_small');
    const owner = ownerWait(run);
    if (owner) return no(owner);
    if (mid < last.open) return no('reversing');
    if (!(tokenValueShare > 0)) return no('no_tokens');
    // CANDLE_SELL_BELOW_BUY: the operator lets a sell into real buying go under our recent buys.
    if (!settings.sellBelowBuy) {
      const boughtAt = ownVwap(ownTrades, 'buy', since);
      if (boughtAt !== null && mid < boughtAt) return no('below_last_buy');
    }
    // A heavy inventory takes a bigger share of the real buying, to free quote for the next dip.
    heavy = Number.isFinite(settings.heavyTokenPct) && settings.heavyTokenPct < 100 && tokenValueShare >= settings.heavyTokenPct / 100;
    sellPct = heavy ? Math.max(settings.sellSharePct, settings.heavySellSharePct) : settings.sellSharePct;
    flow = lastNet * (sellPct / 100);
  }

  // The largest trade, as the band strategy caps it (signal.js): the limits, then depth sizing.
  let maxTrade = (capitalQuote * limits.maxTradePct) / 100;
  if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) maxTrade = Math.min(maxTrade, Number(limits.maxTradeQuote));
  let capQuote = null;
  if (depthCap !== null && depthCap !== undefined) {
    const side = typeof depthCap === 'object' ? depthCap[action] : undefined;
    if (!(typeof side === 'number' && Number.isFinite(side) && side >= 0)) return no('no_depth');
    capQuote = side;
    maxTrade = Math.min(maxTrade, capQuote);
    if (capQuote < Number(engine.minTradeQuote)) return { ...no('pool_too_thin'), depthCapQuote: capQuote };
  }
  const withCap = (r) => (capQuote === null ? r : { ...r, depthCapQuote: capQuote });
  const sizeScale = Math.min(1, Math.max(0, strategy ? strategy.sizeScale : 1));
  const shrink = Math.min(1, Math.max(0, jitter.size));
  // CANDLE_BUY_FULL_SIZE: a dip-buy is not shrunk by the state row (volatile, thin, trending_*), so a
  // big dump gets a buy the chart shows. A row of 0 already returned above; sells keep the row.
  const stateMult = action === 'buy' && settings.buyFullSize === true ? 1 : row.sizeMult;
  const fullQuote = Math.min(maxTrade, flow) * stateMult * suggest.size_mult * sizeScale * shrink;
  if (!(fullQuote >= Number(engine.minTradeQuote))) return withCap(no('below_min_trade'));
  // Module B (V2.0 8.3, 8.9 rule 3), after every wait above, so it only ever takes a trade away or
  // shrinks it. A side its mode has off waits buys_off or sells_off, as the state table's does. A run
  // that started before tradeFromSec (when EMERGENCY, RISK or SELL-OFF ended) waits missed_candles:
  // a missed candle is never traded late. A factor under 1 shrinks the size once, after every cap.
  // With moduleB null, bFactor is 1 and the size is fullQuote.
  const bFactor = moduleB ? sideFactor(moduleB, action) : 1;
  if (!(bFactor > 0)) return withCap(no(action === 'buy' ? 'buys_off' : 'sells_off'));
  const trigger = action === 'buy' ? reds : greens; // the run the trade answers
  if (moduleB && moduleB.tradeFromSec !== null && !(trigger[0].minute * MINUTE >= moduleB.tradeFromSec)) return withCap(no('missed_candles'));
  const sizeQuote = fullQuote * bFactor;
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return withCap(no('below_min_trade'));

  const n = action === 'buy' ? reds.length : greens.length;
  const reason = action === 'buy'
    ? `${n} red candle${n > 1 ? 's' : ''} fell ${pct(drop)} on outside selling: buying ${settings.buySharePct}% of it`
    : `${n} green candle${n > 1 ? 's' : ''} rose ${pct(rise)} on outside buying: selling ${sellPct}% of the last candle's${heavy ? ' (inventory heavy)' : ''}`;
  // A trade Module B shrank says so, " (warmup: 50% size)", and carries the size and reason it had
  // before the factor: the tick checks that full trade first, so a check that refuses it refuses
  // the smaller one too (Module B plan, "Spec points" 24).
  if (bFactor < 1) {
    const scaled = `${reason} (${moduleB.mode}: ${Math.round(bFactor * 100)}% size)`;
    return withCap({ action, reason: scaled, d, t, sizeQuote, state, full: { sizeQuote: fullQuote, reason } });
  }
  return withCap({ action, reason, d, t, sizeQuote, state });
}

module.exports = { decideCandle, trailingRun };
