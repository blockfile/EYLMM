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

module.exports = { MODES, MARKET_MODES, STOP_MODES, marketModeOf };
