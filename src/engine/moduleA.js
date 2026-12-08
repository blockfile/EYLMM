'use strict';
const { known, windowInputs, baselineOf } = require('./moduleBMetrics');
const {
  A_WINDOWS, highOf, lowOf, sliceFrom, closesOf, maskBefore, ownLifts, pOutOf, flowOf, sellerSpread, greenFlowPerHour, rmsOf, sellsOf,
} = require('./moduleAMetrics');
const { EPS, SCORE_VERSION, healthScore, healthInputs, costFloor, plannedSizes, timeframeScore } = require('./moduleAScores');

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

// Whether the minute leaves its episode severe (V2.0 9.2), before the scores exist: stepEpisode
// decides the trigger, the clocks and the severe flag before it reads a score, so a run with none
// gives the flag the scored run will set. The planned sizes need it in the same minute (Module A
// plan, spec point 10: W is N1 when severe; final review F4).
const NO_SCORES = Object.freeze({ health: Object.freeze({ total: 0 }), timeframe: Object.freeze({ total: 0, s5Held: false, s6Held: false }) });
function severeAfter(step) {
  const r = stepEpisode({ ...step, scores: NO_SCORES });
  return Boolean(r.episode && r.episode.severe);
}

// The per-minute row (Module A plan, Task 6; V2.0 9.6: "Every evaluation writes one decision
// record"). One evaluation of minute M, in five passes. Each pass is one linear walk over the swaps
// or the closes, and assessSteps yields after each, so the step (Task 8) hands the event loop back
// to the tick between them: the tick waits at most one pass. Above MAX_SWAPS no pass runs.
const STALE_MS = 30_000; // the data gate (V2.0 7.5): a read, or the head block, older than this
const CLOSE_MINUTES = 10080 + 61; // 7 days, and S1's close at t - 7 d up to 59 minutes before it
const MAX_SWAPS = 300_000; // about 30 swaps a minute for 7 days; the closes pass took 33 to 47 ms at this size
const PASSES = Object.freeze(['closes', 'p_out', 'baseline', 'flows', 'since_high']);
const OUTCOMES = Object.freeze(['scored', 'no_score', 'unknown']);
const REASONS = Object.freeze(['stale_read', 'swaps_behind', 'backfill_running', 'timeout', 'error', 'too_many_swaps']);
const NO_FLAGS = Object.freeze({ paused: false, antiSnipe: false, manipulated: false }); // unread with the gates failing

// The freshness and ingest gates (V2.0 7.5, 9.3): a reason, or null when they pass.
function gateOf({ nowMs, readAt, read, tapeComplete }) {
  if (!(known(readAt) && nowMs - readAt <= STALE_MS)) return 'stale_read';
  if (!(read && known(read.blockTime) && nowMs - read.blockTime * 1000 <= STALE_MS)) return 'stale_read';
  if (tapeComplete !== true) return 'swaps_behind';
  return null;
}

// A record, its keys always in this order. An ELIGIBLE verdict names what this build did not check.
function rowOf(f) {
  return {
    at: new Date(f.nowMs), minute: f.M, t: (f.M + 1) * 60, mode: f.mode ?? null, scoreVersion: SCORE_VERSION, outcome: f.outcome, reason: f.reason ?? null,
    ageSec: known(f.ageSec) ? f.ageSec : null, young: typeof f.young === 'boolean' ? f.young : null, mark: known(f.mark) ? f.mark : null,
    trigger: f.trigger ?? null, episode: f.episode ?? null, change: f.change ?? null, health: f.health ?? null, timeframe: f.timeframe ?? null,
    cost: f.cost ?? null, sizing: f.sizing ?? null, ownShare: known(f.ownShare) ? f.ownShare : null, blocks: f.blocks || [], vetoes: f.vetoes || [],
    verdict: f.verdict, unchecked: f.verdict === 'eligible' ? [...UNCHECKED] : [],
  };
}

// A minute with no score: a data gate failed (no_score), or the computation failed, ran out of time
// or had too many swaps (unknown). The state holds, but the 6 h and 120 min clocks run (V2.0 9.6).
function unscored({ M, nowMs, mode, outcome, reason, stored, coveredFrom, settings }) {
  const T = (M + 1) * 60;
  const ageSec = known(coveredFrom) ? T - coveredFrom : null;
  const r = stepEpisode({
    stored, T, M, closes: [], firstMinute: M, coverMinute: M + 1, gatesOk: false, scores: null, mid: null, ownShare: null, flags: NO_FLAGS, ageSec, settings,
  });
  return { row: rowOf({ M, nowMs, mode, outcome, reason, ageSec, young: r.young, mark: r.mark, episode: r.episode, change: r.change, verdict: r.verdict }), next: r.next };
}

// One closed minute M (V2.0 9.2-9.7), pass by pass: the closes (masked before coverage); t_H and
// p_out; the volume baseline; the last day's flows (I30, 6 h, 1 h, F); the flows since t_H. Then the
// sizes and the cost floor, both scores, our share of the sells since t_H, and the episode.
function* assessSteps(a) {
  const {
    M, nowMs, read, readAt, tapeComplete, probe, capitalQuote, removable, swaps, prevPrice, coveredFrom, flags, mode, stored, config, ourAddress, excluded, maxImpactBps,
  } = a;
  const s = config.moduleA;
  const T = (M + 1) * 60;
  const ageSec = known(coveredFrom) ? T - coveredFrom : null;
  const gate = gateOf({ nowMs, readAt, read, tapeComplete });
  if (gate) return unscored({ M, nowMs, mode, outcome: 'no_score', reason: gate, stored, coveredFrom, settings: s });
  if (Array.isArray(swaps) && swaps.length > MAX_SWAPS) return unscored({ M, nowMs, mode, outcome: 'unknown', reason: 'too_many_swaps', stored, coveredFrom, settings: s });
  const firstMinute = M - CLOSE_MINUTES + 1;
  const coverMinute = known(coveredFrom) ? Math.ceil(coveredFrom / 60) : M + 1;
  const raw = closesOf({ swaps, prevPrice, firstMinute, count: CLOSE_MINUTES });
  const closes = maskBefore(raw, firstMinute, coverMinute);
  yield 'closes';
  const ref = highRef({ episode: stored.episode, closes, firstMinute, coverMinute, M });
  const pOut = pOutOf({ closes, firstMinute, hMinute: ref ? ref.minute : null, lifts: ownLifts({ swaps, prevPrice, ourAddress }) });
  yield 'p_out';
  const baseline = baselineOf({ swaps, nowSec: T, coveredFrom, coveredTo: read.blockTime, launchSec: coveredFrom, ourAddress, excluded, settings: config.moduleB });
  yield 'baseline';
  const minSwapQuote = config.outsideSwapMinQuote;
  const day = sliceFrom(swaps, T - A_WINDOWS.w24h);
  // I30 reads only the 30-minute window: its swaps, and the close of the minute before it as the
  // price it opens at, which is what windowInputs finds when it is given every swap.
  const before = raw[M - A_WINDOWS.w30m / 60 - firstMinute];
  const wi = windowInputs({
    swaps: sliceFrom(day, T - A_WINDOWS.w30m), points: known(before) ? [{ blockTime: T - A_WINDOWS.w30m - 1, mid: before }] : [], nowSec: T, ourAddress, excluded,
    minSwapQuote, metricMinSwaps: config.moduleB.metricMinSwaps,
  });
  const flow6h = flowOf({ swaps: day, from: T - A_WINDOWS.w6h, to: T, ourAddress, excluded, minSwapQuote });
  const flow1h = flowOf({ swaps: sliceFrom(day, T - A_WINDOWS.w1h), from: T - A_WINDOWS.w1h, to: T, ourAddress, excluded, minSwapQuote });
  const F = greenFlowPerHour({ swaps: day, closes, firstMinute, M, ourAddress, excluded });
  yield 'flows';
  const spreadFrom = ref ? (ref.minute + 1) * 60 : null;
  const sinceHigh = ref ? sliceFrom(swaps, spreadFrom) : null;
  const spread = ref ? sellerSpread(flowOf({ swaps: sinceHigh, from: spreadFrom, to: T, ourAddress, excluded, minSwapQuote }), T, config.moduleB.metricMinSwaps) : null;
  const sells = ref ? sellsOf({ swaps: sinceHigh, from: spreadFrom, to: T, ourAddress, excluded }) : null;
  yield 'since_high';
  const young = isYoung(ageSec, s);
  const ownShare = sells && sells.all > 0 ? sells.own / sells.all : null;
  const step = { stored, T, M, closes, firstMinute, coverMinute, gatesOk: true, mid: read.mid, ownShare, flags, ageSec, settings: s };
  const sizing = plannedSizes({ capitalQuote, settings: s, minTradeQuote: Number(config.engine.minTradeQuote), severe: severeAfter(step) });
  const cost = costFloor({ totalFee: read.totalFee, blockNumber: read.blockNumber, probe, qPlan: sizing.qPlan, k: s.costFloorK, maxImpactBps });
  const health = healthScore(healthInputs({
    T, coveredFrom, W: sizing.W, F, exitSliceFlowPct: s.exitSliceFlowPct, removable, flow6h, flow1h, baseline, floorQuote: config.moduleB.baselineFloorQuote,
    i30: wi ? wi.i30 : null, sigma: rmsOf(closes.slice(-61)), spread, spreadFrom,
  }));
  const timeframe = timeframeScore({ pOut, firstMinute, M, hMinute: ref ? ref.minute : null, coverMinute, rtc: cost.rtc, k: s.costFloorK, young });
  const r = stepEpisode({ ...step, scores: { health, timeframe } });
  return {
    row: rowOf({
      M, nowMs, mode, outcome: 'scored', ageSec, young: r.young, mark: r.mark, trigger: r.trigger, episode: r.episode, change: r.change, health, timeframe, cost, sizing,
      ownShare, blocks: r.blocks, vetoes: r.vetoes, verdict: r.verdict,
    }),
    next: r.next,
  };
}

// assessSteps run to its end at once (the pure tests; the step runs it pass by pass).
function assess(a) {
  const it = assessSteps(a);
  let r = it.next();
  while (!r.done) r = it.next();
  return r.value;
}

module.exports = {
  STATES, ENDED, VERDICTS, TRIGGER_REASONS, BLOCKS, VETOES, END_REASONS, UNCHECKED, HIGH_WINDOW_MIN, STALE_MS, CLOSE_MINUTES, MAX_SWAPS, PASSES, OUTCOMES, REASONS,
  restore, highRef, stepEpisode, gateOf, rowOf, unscored, assessSteps, assess,
};
