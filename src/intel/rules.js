'use strict';
const { STATE_ORDER } = require('../engine/states');

// Spec section 4, rule 1. Runs every tick; pure.
// Returns undefined when there is no 1x probe to read, NaN when the probe value is not finite.
function oneXImpact(depth) {
  if (!Array.isArray(depth)) return undefined;
  const probe = depth.find((d) => d && d.mult === 1);
  if (!probe) return undefined;
  // No coercion: Number(null) is 0, which would read a missing side as no impact.
  if (typeof probe.buyImpactBps !== 'number' || typeof probe.sellImpactBps !== 'number') return NaN;
  return Math.max(probe.buyImpactBps, probe.sellImpactBps);
}

// Thin or missing market history is unknown, never calm (final review M5).
// - A window the rules read (15 min, 1 h) needs at least MIN_POINTS prices, and no stretch longer
//   than half the window without one (computeMetrics' `points` and `gapSec`; a stretch counts from
//   the last price before the window when there is one). So a restart after a gap, whose hour would
//   hold only the minutes since at a price that may have moved meanwhile, is unknown until the gap
//   is less than half of each window (7.5 min for the 15 min window, 30 min for the hour); a fresh
//   start, with no price before, waits for its first MIN_POINTS prices.
// - The 1x depth probe must be there, and no older than depthMaxAgeSec: three probe intervals
//   (DEPTH_EVERY_TICKS ticks of TICK_MS; replay steps in a replay), and never under 5 minutes, so
//   a probe that fails a few times in a row does not stop trading but one that keeps failing does.
const MIN_POINTS = 3;
// Volatility is the spread of one-minute returns between adjacent minutes: the 15 min window needs
// at least MIN_RETURNS of them (3 minutes in a row with a price) before it is measured, so a fresh
// start reads unknown for its first 2-3 minutes, not 0 volatility (final re-review N3).
const MIN_RETURNS = 2;
const WINDOW_SEC = Object.freeze({ w15m: 900, w1h: 3600 });
const depthMaxAgeSec = (depthEveryTicks, tickSec) => Math.max(300, 3 * depthEveryTicks * tickSec);

// `depthStale`: the caller found its last probe older than depthMaxAgeSec.
function classifyByRules({ metrics, anomalies = [], depth = null, depthStale = false, intelConfig: config }) {
  const intelConfig = config && typeof config === 'object' ? config : {};
  const list = Array.isArray(anomalies) ? anomalies : [];
  const critical = list.filter((a) => a && typeof a === 'object' && a.severity === 'critical');
  const criticalReason = `critical anomaly: ${[...new Set(critical.map((a) => a.type))].join(', ')}`;
  if (!metrics || !metrics.w15m || !metrics.w1h) {
    // Both states block trading; a critical anomaly is the truer reason.
    return critical.length ? { state: 'manipulated', reasons: [criticalReason, 'no metrics yet'] } : { state: 'unknown', reasons: ['no metrics yet'] };
  }
  const hits = [];
  // Fail closed: a threshold that is not a finite number would make every comparison false (calm).
  const badThresholds = ['volHigh', 'thinImpactBps', 'trendPct']
    .filter((k) => !(intelConfig && typeof intelConfig[k] === 'number' && Number.isFinite(intelConfig[k])));
  if (badThresholds.length) hits.push(['unknown', `classifier thresholds not valid: ${badThresholds.join(', ')}`]);
  // Fail closed: a missing or non-finite value the rules read is unknown (spec section 4), not calm.
  const vol = metrics.w15m.volatility;
  const change = metrics.w1h.priceChangePct;
  const impact = oneXImpact(depth);
  const bad = [];
  if (!Number.isFinite(vol)) bad.push('15 min volatility not finite');
  if (!Number.isFinite(change)) bad.push('1 h price change not finite');
  if (impact !== undefined && !Number.isFinite(impact)) bad.push('1x depth impact not finite');
  if (bad.length) hits.push(['unknown', `metrics not finite: ${bad.join('; ')}`]);
  if (impact === undefined) hits.push(['unknown', 'no 1x depth probe']);
  else if (depthStale) hits.push(['unknown', '1x depth probe too old']);
  for (const [w, name] of [['w15m', '15 min'], ['w1h', '1 h']]) {
    const { points, gapSec } = metrics[w];
    if (!(Number.isInteger(points) && points >= MIN_POINTS)) hits.push(['unknown', `too little history: the ${name} window holds ${points ?? 'no count of'} prices, under ${MIN_POINTS}`]);
    else if (!(Number.isFinite(gapSec) && gapSec <= WINDOW_SEC[w] / 2)) hits.push(['unknown', `too little history: the ${name} window has ${Number.isFinite(gapSec) ? `${Math.round(gapSec)} s` : 'an unknown stretch'} without a price, over half of it`]);
  }
  const { returns } = metrics.w15m;
  if (!(Number.isInteger(returns) && returns >= MIN_RETURNS)) hits.push(['unknown', `too little history: the 15 min window has ${returns ?? 'no count of'} one-minute returns, under ${MIN_RETURNS}: its volatility is not measurable`]);
  if (critical.length) hits.push(['manipulated', criticalReason]);
  if (Number.isFinite(vol) && vol >= intelConfig.volHigh) hits.push(['volatile', `15 min volatility ${vol.toFixed(4)} >= ${intelConfig.volHigh}`]);
  if (Number.isFinite(impact) && !depthStale && impact >= intelConfig.thinImpactBps) hits.push(['thin', `1x depth impact ${impact.toFixed(1)} bps >= ${intelConfig.thinImpactBps}`]);
  if (Number.isFinite(change) && change > intelConfig.trendPct) hits.push(['trending_up', `1 h change ${change.toFixed(2)}% > ${intelConfig.trendPct}%`]);
  else if (Number.isFinite(change) && change < -intelConfig.trendPct) hits.push(['trending_down', `1 h change ${change.toFixed(2)}% < -${intelConfig.trendPct}%`]);
  if (!hits.length) return { state: 'calm', reasons: ['no rule fired'] };
  const state = hits.map(([s]) => s).sort((a, b) => STATE_ORDER.indexOf(a) - STATE_ORDER.indexOf(b))[0];
  return { state, reasons: hits.map(([, reason]) => reason) };
}

module.exports = { classifyByRules, depthMaxAgeSec, MIN_POINTS, MIN_RETURNS };
