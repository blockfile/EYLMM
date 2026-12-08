'use strict';
const { known } = require('./moduleBMetrics');
const { highOf, lowOf } = require('./moduleAMetrics');
const { EPS } = require('./moduleAScores');

// Module A's trigger and episode (Module A plan, Task 5; V2.0 9.2, 9.6, 9.7). Pure. Watch-only: an
// ELIGIBLE episode buys nothing in this build, so no state past ELIGIBLE exists and no fill, lot or
// approval is ever recorded. CANDIDATE lasts no time: the first evaluation runs in the trigger's
// minute, and the record shows the change from it.

const STATES = Object.freeze(['candidate', 'wait', 'severe', 'eligible', 'rejected', 'expired']);
const ENDED = Object.freeze(['rejected', 'expired']);
const VERDICTS = Object.freeze(['none', ...STATES]);
const TRIGGER_REASONS = Object.freeze(['paused', 'no_high', 'drawdown_under_trigger', 'too_young', 'reentry_blocked', 'own_sells']);
const BLOCKS = Object.freeze(['paused', 'not_a_dip', 'own_sells', 'anti_snipe', 's5_failed', 's6_failed']);
const VETOES = Object.freeze(['manipulated']);
const END_REASONS = Object.freeze(['window_over', 'severe_timeout', 'manipulated', 'floor_miss']);
// What ELIGIBLE has not checked in this build: the mode (V2.0 9.10), the risk checks (section 10),
// the tranche rules (9.8), the sell route and token verification (9.6 vetoes).
const UNCHECKED = Object.freeze(['mode', 'risk_checks', 'tranche', 'sell_route', 'verification']);
const HIGH_WINDOW_MIN = 1440; // A_HIGH_WINDOW_H, 24 h (fixed in this build)
const FIELDS = ['id', 'state', 'triggerSec', 'triggerMinute', 'high', 'highMinute', 'low', 'd', 'dmax', 'severe', 'severeSec', 'approved', 'eligibleSec', 'endedSec', 'endReason'];

const numOrNull = (x) => x === null || known(x);
const isYoung = (ageSec, s) => !(ageSec >= s.fullAgeDays * 86400); // an unknown age is young (V2.0 9.7)
const ownSellsOver = (ownShare, s) => known(ownShare) && ownShare > s.ownSellMaxPct / 100 + EPS;
// The episode's low follows every close since its trigger, so a missed minute misses no low.
function followLow(ep, closes, firstMinute, M) {
  const low = lowOf(closes, firstMinute, ep.triggerMinute, M);
  if (low) ep.low = Math.min(ep.low, low.value);
}

// A stored open episode as it was, or null when it is not one.
function episodeOf(e) {
  if (!e || typeof e !== 'object') return null;
  const ok = Number.isInteger(e.id) && e.id >= 1 && STATES.includes(e.state) && !ENDED.includes(e.state)
    && known(e.triggerSec) && Number.isInteger(e.triggerMinute) && known(e.high) && e.high > 0 && Number.isInteger(e.highMinute) && known(e.low)
    && numOrNull(e.d) && numOrNull(e.dmax) && typeof e.severe === 'boolean' && numOrNull(e.severeSec) && typeof e.approved === 'boolean'
    && numOrNull(e.eligibleSec) && e.endedSec === null && e.endReason === null;
  return ok ? Object.fromEntries(FIELDS.map((k) => [k, e[k]])) : null;
}

// Module A's stored memory (state.moduleA) after a restart. An episode that cannot be read is
// dropped: watch-only, nothing rides on it.
function restore(x) {
  const s = x && typeof x === 'object' ? x : {};
  const episode = episodeOf(s.episode);
  const l = s.lastEnded;
  const lastEnded = l && typeof l === 'object' && Number.isInteger(l.id) && known(l.endedSec) && Number.isInteger(l.endMinute) && known(l.low)
    ? {
      id: l.id, endedSec: l.endedSec, endMinute: l.endMinute, low: l.low,
      triggerMinute: Number.isInteger(l.triggerMinute) ? l.triggerMinute : l.endMinute, lowFinal: l.lowFinal !== false,
    } : null;
  const count = Number.isInteger(s.episodeCount) && s.episodeCount >= 0 ? s.episodeCount : 0;
  return { episodeCount: Math.max(count, episode ? episode.id : 0, lastEnded ? lastEnded.id : 0), episode, lastEnded };
}

// t_H and H for this minute: the open episode's frozen high, else the 24 h high (V2.0 9.2).
function highRef({ episode, closes, firstMinute, coverMinute, M }) {
  if (episode) return { value: episode.high, minute: episode.highMinute };
  return highOf(closes, firstMinute, Math.max(M - HIGH_WINDOW_MIN + 1, coverMinute), M);
}

// One minute of Module A's lifecycle (V2.0 9.2, 9.6). T is the end of minute M. Steps, in order:
// a provisional ended low re-read; the clocks (they run without data and while paused); then, with
// the gates passing, the open episode's evaluation, or the trigger and a new candidate's first
// evaluation. With the gates failing, `closes` may be empty: only the clocks run.
function stepEpisode({ stored, T, M, closes, firstMinute, coverMinute, gatesOk, scores, mid, ownShare, flags, ageSec, settings: s }) {
  let { episodeCount, lastEnded } = stored;
  let episode = stored.episode ? { ...stored.episode } : null;
  if (gatesOk && lastEnded && lastEnded.lowFinal === false) { // it ended with no data: read its low now
    const l = lowOf(closes, firstMinute, lastEnded.triggerMinute, lastEnded.endMinute);
    lastEnded = { ...lastEnded, low: l ? Math.min(lastEnded.low, l.value) : lastEnded.low, lowFinal: true };
  }
  const young = isYoung(ageSec, s);
  const mark = young ? s.youngPass : s.scorePass;
  const out = { change: null, trigger: null, blocks: [], vetoes: [], mark, young };
  const close = known(closes[M - firstMinute]) ? closes[M - firstMinute] : null;
  const end = (ep, to, reason) => {
    out.change = { from: ep.state, to, reason };
    ep.state = to;
    ep.endedSec = T;
    ep.endReason = reason;
    lastEnded = { id: ep.id, endedSec: T, endMinute: M, low: ep.low, triggerMinute: ep.triggerMinute, lowFinal: gatesOk === true };
  };

  function evaluate(ep, from) {
    followLow(ep, closes, firstMinute, M);
    const sinceHigh = lowOf(closes, firstMinute, ep.highMinute, M);
    ep.d = close === null ? null : 1 - close / ep.high;
    ep.dmax = sinceHigh ? 1 - sinceHigh.value / ep.high : null;
    if (flags.paused) { // the state holds; the clocks ran above (V2.0 9.2)
      out.blocks = ['paused'];
      return;
    }
    if (known(ep.dmax) && ep.dmax > s.severePct / 100 + EPS && !ep.severe) { // sticky (V2.0 9.6)
      ep.severe = true;
      ep.severeSec = T;
    }
    const h = scores.health.total;
    const tf = scores.timeframe.total;
    const floorMiss = h < s.healthWaitMin - EPS || tf < s.timeframeWaitMin - EPS;
    if (flags.manipulated) out.vetoes = ['manipulated'];
    let to;
    let reason = null;
    if (out.vetoes.length) { to = 'rejected'; reason = 'manipulated'; }
    else if (floorMiss && !s.floorMissWait) { to = 'rejected'; reason = 'floor_miss'; }
    else if (ep.severe && !ep.approved) to = 'severe';
    else {
      const passed = h >= mark - EPS && tf >= mark - EPS && scores.timeframe.s5Held === true && scores.timeframe.s6Held === true;
      const blocks = [];
      if (!(known(mid) && mid <= (1 - s.triggerMinPct / 100) * ep.high * (1 + EPS))) blocks.push('not_a_dip');
      if (ownSellsOver(ownShare, s)) blocks.push('own_sells');
      if (flags.antiSnipe) blocks.push('anti_snipe');
      if (scores.timeframe.s5Held !== true) blocks.push('s5_failed');
      if (scores.timeframe.s6Held !== true) blocks.push('s6_failed');
      out.blocks = blocks;
      to = passed && !blocks.length ? 'eligible' : 'wait';
    }
    if (ENDED.includes(to)) {
      ep.state = from;
      end(ep, to, reason);
      return;
    }
    if (to === 'eligible' && from !== 'eligible') ep.eligibleSec = T;
    ep.state = to;
    if (from !== to) out.change = { from, to, reason: null };
  }

  function triggerOf() {
    const high = highRef({ episode: null, closes, firstMinute, coverMinute, M });
    const reasons = [];
    let d = null;
    let dmax = null;
    if (flags.paused) reasons.push('paused');
    if (!high || close === null) reasons.push('no_high');
    else {
      d = 1 - close / high.value;
      dmax = 1 - lowOf(closes, firstMinute, high.minute, M).value / high.value;
      if (!(d >= s.triggerMinPct / 100 - EPS)) reasons.push('drawdown_under_trigger');
    }
    if (!(ageSec >= s.minAgeH * 3600)) reasons.push('too_young');
    if (lastEnded && !(T >= lastEnded.endedSec + s.reentryCooldownH * 3600)) {
      const since = lowOf(closes, firstMinute, lastEnded.endMinute + 1, M);
      if (!(since && since.value <= lastEnded.low * (1 - s.reentryNewLowPct / 100) * (1 + EPS))) reasons.push('reentry_blocked');
    }
    if (ownSellsOver(ownShare, s)) reasons.push('own_sells');
    return {
      high: high ? high.value : null, highMinute: high ? high.minute : null, close, d, dmax, opened: reasons.length === 0,
      reasons: TRIGGER_REASONS.filter((r) => reasons.includes(r)),
    };
  }

  const wasOpen = Boolean(episode);
  if (episode) { // the clocks (V2.0 9.6), first
    followLow(episode, closes, firstMinute, M);
    if (T >= episode.triggerSec + s.candidateMaxH * 3600) end(episode, 'expired', 'window_over');
    else if (episode.severe && !episode.approved && T >= episode.severeSec + s.severeApprovalMin * 60) end(episode, 'rejected', 'severe_timeout');
  }
  if (gatesOk && episode && !ENDED.includes(episode.state)) evaluate(episode, episode.state);
  else if (gatesOk && !wasOpen) {
    out.trigger = triggerOf();
    if (out.trigger.opened) {
      episodeCount += 1;
      episode = {
        id: episodeCount, state: 'candidate', triggerSec: T, triggerMinute: M, high: out.trigger.high, highMinute: out.trigger.highMinute, low: close,
        d: out.trigger.d, dmax: out.trigger.dmax, severe: false, severeSec: null, approved: false, eligibleSec: null, endedSec: null, endReason: null,
      };
      evaluate(episode, 'candidate');
    }
  }
  const ended = Boolean(episode && ENDED.includes(episode.state));
  return {
    next: { episodeCount, episode: episode && !ended ? episode : null, lastEnded },
    episode,
    change: out.change,
    trigger: out.trigger,
    verdict: episode ? episode.state : 'none',
    mark,
    young,
    blocks: out.blocks,
    vetoes: out.vetoes,
  };
}

module.exports = {
  STATES, ENDED, VERDICTS, TRIGGER_REASONS, BLOCKS, VETOES, END_REASONS, UNCHECKED, HIGH_WINDOW_MIN, restore, highRef, stepEpisode,
};
