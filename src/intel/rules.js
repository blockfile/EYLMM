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

function classifyByRules({ metrics, anomalies = [], depth = null, intelConfig: config }) {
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
  if (critical.length) hits.push(['manipulated', criticalReason]);
  if (Number.isFinite(vol) && vol >= intelConfig.volHigh) hits.push(['volatile', `15 min volatility ${vol.toFixed(4)} >= ${intelConfig.volHigh}`]);
  if (Number.isFinite(impact) && impact >= intelConfig.thinImpactBps) hits.push(['thin', `1x depth impact ${impact.toFixed(1)} bps >= ${intelConfig.thinImpactBps}`]);
  if (Number.isFinite(change) && change > intelConfig.trendPct) hits.push(['trending_up', `1 h change ${change.toFixed(2)}% > ${intelConfig.trendPct}%`]);
  else if (Number.isFinite(change) && change < -intelConfig.trendPct) hits.push(['trending_down', `1 h change ${change.toFixed(2)}% < -${intelConfig.trendPct}%`]);
  if (!hits.length) return { state: 'calm', reasons: ['no rule fired'] };
  const state = hits.map(([s]) => s).sort((a, b) => STATE_ORDER.indexOf(a) - STATE_ORDER.indexOf(b))[0];
  return { state, reasons: hits.map(([, reason]) => reason) };
}

module.exports = { classifyByRules };
