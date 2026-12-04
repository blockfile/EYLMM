'use strict';
const { STATE_TABLE, rowFor } = require('./states');
const { clampSuggest } = require('../intel/merge');
const { supportTable } = require('./support');

// Stage 1's strategy: the environment's knobs, full size and the fixed state table.
const stage1Strategy = (engine) => ({ edgeBps: engine.edgeBps, targetTokenPct: engine.targetTokenPct, sizeScale: 1, table: STATE_TABLE });

// Spec 5.1 steps 2-7. Pure. `strategy` is the active version's runtime view (stage 2 spec 3.1,
// strategyOf: { edgeBps, targetTokenPct, sizeScale, table }; other keys are ignored). Left out, it
// is stage 1's (stage1Strategy). `engine` still gives minTradeQuote. sizeScale can only shrink a
// trade: it is clamped to [0, 1], and a value that is not a number waits (below_min_trade).
// `support` is support mode's overlay (src/engine/support.js supportOverlay). Null while support
// mode is off: then every line decides as it did before it. While it is on (support spec 4.1, 4.2)
// the band's base is bandFeeMult pool fees (never under one) plus its edgeBps, a sale needs
// sellMult times the band (never less than the band), the inventory target is its targetTokenPct,
// and trending_down buys (supportTable). A side's own threshold sizes its trade and is the `t`
// returned. The shadow and the replay never pass it.
// `depthCap` is depth sizing's cap (depth sizing spec 5.1): null while SIZE_TO_DEPTH is off (and in
// the replay, which never passes one), and then every line decides as it did before it. While it is
// on, the tick passes { buy, sell } to the decision and the shadow alike, a side null when the last
// probe cannot say: the largest trade is capped on the trade's side before any scaling, a cap under
// MIN_TRADE_QUOTE waits pool_too_thin (a capital or MAX_TRADE_QUOTE under it stays below_min_trade), and a side with no usable cap waits no_depth (fail closed).
// Once a cap is applied, the result carries it as depthCapQuote.
function decideSignal({ mid, ref, totalFee, capitalQuote, tokenValueShare, effective, engine, limits, strategy = null, support = null, depthCap = null }) {
  const s = strategy || stage1Strategy(engine);
  const refValue = ref !== null && typeof ref === 'object' ? ref.value : ref;
  const state = effective && effective.state ? effective.state : 'unknown';
  const wait = (reason, d = 0, t = 0) => ({ action: 'wait', reason, d, t, sizeQuote: 0, state });
  if (!(Number.isFinite(mid) && mid > 0) || !(Number.isFinite(refValue) && refValue > 0)) return wait('no_price');

  const row = rowFor(state, support ? supportTable(s.table) : s.table);
  const suggest = clampSuggest(effective && effective.suggest);
  const d = (mid - refValue) / refValue;
  const c = support ? (Math.max(1, support.bandFeeMult) * totalFee) / 1e6 : (2 * totalFee) / 1e6;
  const edgeBps = support ? Math.max(0, support.edgeBps) : s.edgeBps;
  const t = (c + edgeBps / 1e4) * (row.thresholdMult ?? 1) * suggest.threshold_mult;
  if (row.sizeMult === 0) return wait(`state_${state}`, d, t);
  if (!(capitalQuote > 0)) return wait('no_capital', d, t);

  const targetTokenPct = support ? support.targetTokenPct : s.targetTokenPct;
  const skew = tokenValueShare - targetTokenPct / 100;
  const tSell = support ? t * Math.max(1, support.sellMult) : t;
  let action = 'wait';
  if (d < -t * (1 + Math.max(0, skew) * 2)) action = 'buy';
  else if (d > tSell * (1 + Math.max(0, -skew) * 2)) action = 'sell';
  if (action === 'wait') return wait('inside_band', d, t);
  const tSide = action === 'sell' ? tSell : t;
  if (action === 'buy' && !(row.allowBuys && suggest.allow_buys)) return wait('buys_off', d, tSide);
  if (action === 'sell' && !(row.allowSells && suggest.allow_sells)) return wait('sells_off', d, tSide);

  let maxTrade = (capitalQuote * limits.maxTradePct) / 100;
  if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) maxTrade = Math.min(maxTrade, Number(limits.maxTradeQuote));
  // Depth sizing: a cap on this side can only lower the largest trade. Anything but a finite number
  // of at least 0 (null, NaN, text, a depthCap that is not an object) is no usable cap.
  let capQuote = null;
  if (depthCap !== null && depthCap !== undefined) {
    const side = typeof depthCap === 'object' ? depthCap[action] : undefined;
    if (!(typeof side === 'number' && Number.isFinite(side) && side >= 0)) return wait('no_depth', d, tSide);
    capQuote = side;
    maxTrade = Math.min(maxTrade, capQuote);
    // pool_too_thin names the pool: only when its cap is itself under the minimum. A capital or a
    // MAX_TRADE_QUOTE under the minimum is today's below_min_trade, as with the setting off.
    if (capQuote < Number(engine.minTradeQuote)) return { ...wait('pool_too_thin', d, tSide), depthCapQuote: capQuote };
  }
  const withCap = (r) => (capQuote === null ? r : { ...r, depthCapQuote: capQuote });
  const sizeScale = Math.min(1, Math.max(0, s.sizeScale));
  const sizeQuote = maxTrade * Math.min(1, Math.abs(d) / (2 * tSide)) * row.sizeMult * suggest.size_mult * sizeScale;
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return withCap(wait('below_min_trade', d, tSide));

  const reason = `d ${(d * 100).toFixed(2)}% beyond t ${(tSide * 100).toFixed(2)}%, skew ${skew.toFixed(2)}${support ? ', support mode' : ''}`;
  return withCap({ action, reason, d, t: tSide, sizeQuote, state });
}

module.exports = { decideSignal };
