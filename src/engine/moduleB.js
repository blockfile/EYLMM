'use strict';

// Module B's modes (Module B plan; V2.0 8.2, 8.3, 8.9). Pure: inputs in, a mode out. Nothing here
// reads a clock, a database or the chain. A test that reads an unknown (null) input is not met
// (V2.0 8.2), and every unknown counts against a trade.

// The modes in priority order (V2.0 8.2): one earlier in the list replaces a later one at once.
const MODES = Object.freeze(['emergency', 'risk', 'sell_off', 'warmup', 'high', 'low', 'normal']);
// The modes the market's last 30 minutes give; EMERGENCY and RISK come from the causes.
const MARKET_MODES = Object.freeze(['sell_off', 'warmup', 'high', 'low', 'normal']);
// After one of these ends, a trade needs candles that all closed after it ended (V2.0 8.9 rule 3).
const STOP_MODES = Object.freeze(['emergency', 'risk', 'sell_off']);

const { known } = require('./moduleBMetrics');

// A SELL-OFF episode (V2.0 8.2): when it began, its lowest 1-minute close, the start of that close's
// minute, and the last minute it has read. It begins at the minute S1 or S2 first holds.
function startEpisode(inputs) {
  const sec = inputs.minute * 60;
  return { startSec: sec, low: known(inputs.p) ? inputs.p : null, lowSec: sec, lastMinute: inputs.minute };
}

// The episode with the closes it has not read yet: a close under its low is the new low.
function trackLow(episode, closes) {
  let { low, lowSec, lastMinute } = episode;
  for (const c of Array.isArray(closes) ? closes : []) {
    if (!c || !Number.isInteger(c.minute) || c.minute <= episode.lastMinute) continue;
    if (known(c.close) && (low === null || c.close < low)) {
      low = c.close;
      lowSec = c.minute * 60;
    }
    lastMinute = Math.max(lastMinute, c.minute);
  }
  return { ...episode, low, lowSec, lastMinute };
}

// The market's mode for the minute that just closed (V2.0 8.2):
//   inputs         windowInputs' answer for that minute (src/engine/moduleBMetrics.js)
//   base           the baseline's base (V2.0 7.4: BASELINE_FLOOR_QUOTE until it is ready)
//   baselineReady  whether the baseline is ready
//   ageSec         the token's age (Module B plan: from the first pool read with B_MODES=true)
//   l1             L1 over B_LOW_HOLD_MIN: true, false, or null while its history is not covered
//   episode        the SELL-OFF episode in progress, or null
// → { mode, episode, below }: mode is one of MARKET_MODES; episode is null once SELL-OFF has ended.
// SELL-OFF ends once S1 and S2 are false and its lowest close is at least B_SELLOFF_EXIT_MIN old.
// below, on every answer, is the mode the market would be in under WARMUP: 'high' (H), 'low' (L1 or
// L2, an unknown L1 included) or null (NORMAL). WARMUP never trades more than it (actionsOf).
function marketModeOf({ inputs, base, baselineReady, ageSec, l1, episode = null, settings: s }) {
  const i = inputs;
  const evalSec = (i.minute + 1) * 60; // the end of the minute read
  const s1 = known(i.ns30) && known(base) && i.ns30 >= s.selloffNetSellX * base
    && known(i.sellers30) && i.sellers30 >= s.selloffMinSellers
    && known(i.runs30) && i.runs30 >= s.selloffMinRedRuns;
  const s2 = known(i.p) && known(i.hi30) && i.p <= i.hi30 * (1 - s.selloffDropPct / 100)
    && known(i.i30) && i.i30 <= s.selloffImbalance;
  const h = known(i.v30) && known(base) && i.v30 >= s.highVolumeX * base
    && known(i.i30) && Math.abs(i.i30) <= s.highMaxImbalance;
  const l2 = !(known(i.n30) && i.n30 >= s.lowMinSwaps);
  const below = h ? 'high' : l1 !== false || l2 ? 'low' : null;
  const ep = episode ? trackLow(episode, i.closes) : null;
  if (s1 || s2) return { mode: 'sell_off', episode: ep || startEpisode(i), below };
  if (ep && !(evalSec - ep.lowSec >= s.selloffExitMin * 60)) return { mode: 'sell_off', episode: ep, below };
  if (!(known(ageSec) && ageSec >= s.warmupAgeH * 3600) || baselineReady !== true) return { mode: 'warmup', episode: null, below };
  if (h) return { mode: 'high', episode: null, below };
  if (l1 !== false || l2) return { mode: 'low', episode: null, below };
  return { mode: 'normal', episode: null, below };
}

// The RISK causes this slice sees (V2.0 8.2's RISK table; Module B plan, "Spec points" 10), in the
// order they are shown. daily_loss is the only Reduce-only one; every other cause is Stop.
const CAUSES = Object.freeze([
  'restart', 'stale_data', 'swaps_behind', 'window_incomplete', 'anti_snipe', 'paused', 'daily_loss', 'claude_pause',
  'state_manipulated', 'state_unknown',
]);
const REDUCE_ONLY = Object.freeze(['daily_loss']);
const RISK_GROUPS = Object.freeze(['stop', 'reduce_only']);

// RISK's group (V2.0 8.2): Reduce-only when every cause is a Reduce-only one; Stop when any is not
// ("When causes of both groups apply, Stop wins"); null with no cause.
function riskGroupOf(causes) {
  if (!Array.isArray(causes) || causes.length === 0) return null;
  return causes.every((c) => REDUCE_ONLY.includes(c)) ? 'reduce_only' : 'stop';
}

// The mode the causes and the market ask for (V2.0 8.2, 8.9 rule 1): EMERGENCY while killed; RISK
// while any cause holds, and until B_MODE_HOLD_MIN after the causes last cleared (clearSinceMs),
// after EMERGENCY too: a confirmed resume clears the kill and the pauses in one write. A kill with no
// cause for B_MODE_HOLD_MIN gets no extra hold. Else the market's mode. No market mode, or one that
// is not a market mode, is RISK.
function desiredMode({ killed, causes, prevMode, clearSinceMs, marketMode, nowMs, holdMs }) {
  if (killed) return 'emergency';
  if (causes.length) return 'risk';
  if ((prevMode === 'risk' || prevMode === 'emergency') && !(Number.isFinite(clearSinceMs) && nowMs - clearSinceMs >= holdMs)) return 'risk';
  return MARKET_MODES.includes(marketMode) ? marketMode : 'risk';
}

// The hold (V2.0 8.2): a mode is held at least B_MODE_HOLD_MIN before a lower-priority mode replaces
// it; a higher-priority mode replaces it at once. A desired mode that is not a mode is RISK.
function nextMode({ prev, desired, nowMs, holdMs }) {
  const want = MODES.includes(desired) ? desired : 'risk';
  if (!prev || !MODES.includes(prev.mode) || !Number.isFinite(prev.sinceMs)) return { mode: want, sinceMs: nowMs };
  if (want === prev.mode) return prev;
  if (MODES.indexOf(want) < MODES.indexOf(prev.mode)) return { mode: want, sinceMs: nowMs };
  return nowMs - prev.sinceMs >= holdMs ? { mode: want, sinceMs: nowMs } : prev;
}

// V2.0 8.9 rule 3: when EMERGENCY, RISK or SELL-OFF ends, a trade needs a run of candles that all
// started at or after the next minute start, ceil(nowSec / 60) * 60, so all closed after the mode
// ended. It never moves back. → seconds, or tradeFromSec as it was.
function tradeFromOf({ from, to, nowSec, tradeFromSec = null }) {
  if (from === to || !STOP_MODES.includes(from) || STOP_MODES.includes(to)) return tradeFromSec;
  const end = Math.ceil(nowSec / 60) * 60;
  return Number.isFinite(tradeFromSec) ? Math.max(tradeFromSec, end) : end;
}

// A percentage as a factor from 0 to 1; anything that is not a number is 0 (off).
const pctOf = (x) => (known(x) ? Math.min(1, Math.max(0, x / 100)) : 0);

// The actions by mode (V2.0 8.3, with the owner's choice): the factor on each side's size, from 0
// (off) to 1. LOW sells only with the wallet's token share at or above CANDLE_HEAVY_TOKEN_PCT, which
// stands in for V2.0's B_BAND_MAX_PCT (its 100 never sells in LOW). WARMUP trades at
// B_WARMUP_SCALE_PCT, and never more on a side than the mode under it (`below`, marketModeOf's)
// allows, so the owner's stops hold in WARMUP too (Module B plan, "Spec points" 14). A `below` that
// is not 'high', 'low' or null is off. An unknown mode is off.
function actionsOf({ mode, group = null, settings: s, heavyTokenPct = 100, tokenValueShare = null, below }) {
  switch (mode) {
    case 'normal': return { buyFactor: 1, sellFactor: 1 };
    case 'warmup': {
      const w = pctOf(s.warmupScalePct);
      if (below === null) return { buyFactor: w, sellFactor: w };
      if (below !== 'high' && below !== 'low') return { buyFactor: 0, sellFactor: 0 };
      const under = actionsOf({ mode: below, group, settings: s, heavyTokenPct, tokenValueShare });
      return { buyFactor: Math.min(w, under.buyFactor), sellFactor: Math.min(w, under.sellFactor) };
    }
    case 'high': return { buyFactor: 0, sellFactor: s.highSells === true ? 1 : 0 };
    case 'low': {
      const heavy = known(heavyTokenPct) && heavyTokenPct < 100 && known(tokenValueShare) && tokenValueShare >= heavyTokenPct / 100;
      return { buyFactor: pctOf(s.lowShareScalePct), sellFactor: heavy ? 1 : 0 };
    }
    case 'risk': return group === 'reduce_only' ? { buyFactor: 0, sellFactor: 1 } : { buyFactor: 0, sellFactor: 0 };
    default: return { buyFactor: 0, sellFactor: 0 };
  }
}

module.exports = {
  MODES, MARKET_MODES, STOP_MODES, CAUSES, REDUCE_ONLY, RISK_GROUPS, marketModeOf, riskGroupOf, desiredMode, nextMode, tradeFromOf, actionsOf,
};
