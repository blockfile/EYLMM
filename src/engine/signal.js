'use strict';
const { STATE_TABLE, rowFor } = require('./states');
const { clampSuggest } = require('../intel/merge');

// Stage 1's strategy: the environment's knobs, full size and the fixed state table.
const stage1Strategy = (engine) => ({ edgeBps: engine.edgeBps, targetTokenPct: engine.targetTokenPct, sizeScale: 1, table: STATE_TABLE });

// Spec 5.1 steps 2-7. Pure. `strategy` is the active version's runtime view (stage 2 spec 3.1,
// strategyOf: { edgeBps, targetTokenPct, sizeScale, table }; other keys are ignored). Left out, it
// is stage 1's (stage1Strategy). `engine` still gives minTradeQuote. sizeScale can only shrink a
// trade: it is clamped to [0, 1], and a value that is not a number waits (below_min_trade).
function decideSignal({ mid, ref, totalFee, capitalQuote, tokenValueShare, effective, engine, limits, strategy = null }) {
  const s = strategy || stage1Strategy(engine);
  const refValue = ref !== null && typeof ref === 'object' ? ref.value : ref;
  const state = effective && effective.state ? effective.state : 'unknown';
  const wait = (reason, d = 0, t = 0) => ({ action: 'wait', reason, d, t, sizeQuote: 0, state });
  if (!(Number.isFinite(mid) && mid > 0) || !(Number.isFinite(refValue) && refValue > 0)) return wait('no_price');

  const row = rowFor(state, s.table);
  const suggest = clampSuggest(effective && effective.suggest);
  const d = (mid - refValue) / refValue;
  const c = (2 * totalFee) / 1e6;
  const t = (c + s.edgeBps / 1e4) * (row.thresholdMult ?? 1) * suggest.threshold_mult;
  if (row.sizeMult === 0) return wait(`state_${state}`, d, t);
  if (!(capitalQuote > 0)) return wait('no_capital', d, t);

  const skew = tokenValueShare - s.targetTokenPct / 100;
  let action = 'wait';
  if (d < -t * (1 + Math.max(0, skew) * 2)) action = 'buy';
  else if (d > t * (1 + Math.max(0, -skew) * 2)) action = 'sell';
  if (action === 'wait') return wait('inside_band', d, t);
  if (action === 'buy' && !(row.allowBuys && suggest.allow_buys)) return wait('buys_off', d, t);
  if (action === 'sell' && !(row.allowSells && suggest.allow_sells)) return wait('sells_off', d, t);

  let maxTrade = (capitalQuote * limits.maxTradePct) / 100;
  if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) maxTrade = Math.min(maxTrade, Number(limits.maxTradeQuote));
  const sizeScale = Math.min(1, Math.max(0, s.sizeScale));
  const sizeQuote = maxTrade * Math.min(1, Math.abs(d) / (2 * t)) * row.sizeMult * suggest.size_mult * sizeScale;
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return wait('below_min_trade', d, t);

  const reason = `d ${(d * 100).toFixed(2)}% beyond t ${(t * 100).toFixed(2)}%, skew ${skew.toFixed(2)}`;
  return { action, reason, d, t, sizeQuote, state };
}

module.exports = { decideSignal };
