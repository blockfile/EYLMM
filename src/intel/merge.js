'use strict';
const { STATE_ORDER } = require('../engine/states');

// Spec section 4, rules 2 and 3: the effective state is the more careful of rules and Claude,
// and Claude's suggest is clamped so it can only make the engine more careful.
const NEUTRAL_SUGGEST = Object.freeze({ threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 });

const norm = (s) => (STATE_ORDER.includes(s) ? s : 'unknown');
const rank = (s) => STATE_ORDER.indexOf(norm(s));
const clampNum = (x, lo, hi, dflt) => (typeof x === 'number' && Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : dflt);

function clampSuggest(suggest) {
  const s = suggest && typeof suggest === 'object' ? suggest : {};
  return {
    threshold_mult: clampNum(s.threshold_mult, 1, 3, 1),
    size_mult: clampNum(s.size_mult, 0, 1, 1),
    allow_buys: s.allow_buys !== false, // only an explicit false switches a side off
    allow_sells: s.allow_sells !== false,
    pause_minutes: clampNum(s.pause_minutes, 0, 120, 0),
  };
}

function claudeCounts(intel, nowMs, intelConfig) {
  if (!intel || !intel.parsed) return false;
  const { confidence } = intel.parsed;
  if (!(typeof confidence === 'number' && confidence >= intelConfig.minConfidence && confidence <= 1)) return false;
  const at = new Date(intel.at).getTime();
  // One minute of clock skew into the future, no more.
  return Number.isFinite(at) && at <= nowMs + 60_000 && nowMs - at <= 2 * intelConfig.everyMin * 60000;
}

// What Claude's read may do (INTEL_CAN_HALT, INTEL_CAN_SHRINK, INTEL_MAX_PAUSE_MIN). With canHalt
// false, Claude advises only: a read of manipulated or unknown counts as volatile (it trades, at
// that row's size), and its pause and its switching a side off are dropped. With canShrink false,
// its size_mult is 1: its state still picks the table's row, but it no longer shrinks a trade on
// top of that. threshold_mult still applies. The rules' own manipulated and unknown (anomalies,
// missing history) are untouched: they still stop every trade. maxPauseMin caps the pause it may
// ask for. All left out: as before (it may halt, shrink, and pause up to 120 min).
const HALTING = Object.freeze(['manipulated', 'unknown']);
function claudeLimited(state, suggest, intelConfig) {
  const canHalt = intelConfig.canHalt !== false;
  const maxPause = typeof intelConfig.maxPauseMin === 'number' && Number.isFinite(intelConfig.maxPauseMin) ? Math.max(0, intelConfig.maxPauseMin) : 120;
  const sized = intelConfig.canShrink === false ? { ...suggest, size_mult: 1 } : suggest;
  if (canHalt) return { state, suggest: { ...sized, pause_minutes: Math.min(sized.pause_minutes, maxPause) } };
  return {
    state: HALTING.includes(state) ? 'volatile' : state,
    suggest: { ...sized, allow_buys: true, allow_sells: true, pause_minutes: 0 },
  };
}

function mergeStates({ rules, intel = null, nowMs, intelConfig }) {
  const rulesState = norm(rules.state);
  const reasons = [...(rules.reasons || [])];
  if (!claudeCounts(intel, nowMs, intelConfig)) {
    return { state: rulesState, source: 'rules', reasons, suggest: { ...NEUTRAL_SUGGEST }, intelId: null };
  }
  const limited = claudeLimited(norm(intel.parsed.state), clampSuggest(intel.parsed.suggest), intelConfig);
  const claudeState = limited.state;
  const claudeWins = rank(claudeState) < rank(rulesState);
  const claudeReasons = Array.isArray(intel.parsed.reasons) ? intel.parsed.reasons.filter((r) => typeof r === 'string') : [];
  for (const r of claudeReasons) reasons.push(`claude: ${r}`);
  return {
    state: claudeWins ? claudeState : rulesState,
    source: claudeWins ? 'claude' : 'rules',
    reasons,
    suggest: limited.suggest,
    intelId: intel.id ?? null,
  };
}

module.exports = { NEUTRAL_SUGGEST, clampSuggest, mergeStates };
