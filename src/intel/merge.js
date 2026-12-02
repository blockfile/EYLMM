'use strict';

// Spec section 4, rules 2 and 3: the effective state is the more careful of rules and Claude,
// and Claude's suggest is clamped so it can only make the engine more careful.
const STATE_ORDER = Object.freeze(['manipulated', 'unknown', 'volatile', 'thin', 'trending_down', 'trending_up', 'calm']);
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

function mergeStates({ rules, intel = null, nowMs, intelConfig }) {
  const rulesState = norm(rules.state);
  const reasons = [...(rules.reasons || [])];
  if (!claudeCounts(intel, nowMs, intelConfig)) {
    return { state: rulesState, source: 'rules', reasons, suggest: { ...NEUTRAL_SUGGEST }, intelId: null };
  }
  const claudeState = norm(intel.parsed.state);
  const claudeWins = rank(claudeState) < rank(rulesState);
  const claudeReasons = Array.isArray(intel.parsed.reasons) ? intel.parsed.reasons.filter((r) => typeof r === 'string') : [];
  for (const r of claudeReasons) reasons.push(`claude: ${r}`);
  return {
    state: claudeWins ? claudeState : rulesState,
    source: claudeWins ? 'claude' : 'rules',
    reasons,
    suggest: clampSuggest(intel.parsed.suggest),
    intelId: intel.id ?? null,
  };
}

module.exports = { STATE_ORDER, NEUTRAL_SUGGEST, clampSuggest, mergeStates };
