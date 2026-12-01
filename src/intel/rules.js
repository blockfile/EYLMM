'use strict';
const { STATE_ORDER } = require('./merge');

// Spec section 4, rule 1. Runs every tick; pure.
function oneXImpact(depth) {
  if (!Array.isArray(depth)) return null;
  const probe = depth.find((d) => d.mult === 1);
  if (!probe) return null;
  const worst = Math.max(Number(probe.buyImpactBps), Number(probe.sellImpactBps));
  return Number.isFinite(worst) ? worst : null;
}

function classifyByRules({ metrics, anomalies = [], depth = null, intelConfig }) {
  if (!metrics || !metrics.w15m || !metrics.w1h) return { state: 'unknown', reasons: ['no metrics yet'] };
  const hits = [];
  const critical = anomalies.filter((a) => a.severity === 'critical');
  if (critical.length) hits.push(['manipulated', `critical anomaly: ${[...new Set(critical.map((a) => a.type))].join(', ')}`]);
  const vol = metrics.w15m.volatility;
  if (vol >= intelConfig.volHigh) hits.push(['volatile', `15 min volatility ${vol.toFixed(4)} >= ${intelConfig.volHigh}`]);
  const impact = oneXImpact(depth);
  if (impact !== null && impact >= intelConfig.thinImpactBps) hits.push(['thin', `1x depth impact ${impact.toFixed(1)} bps >= ${intelConfig.thinImpactBps}`]);
  const change = metrics.w1h.priceChangePct;
  if (change > intelConfig.trendPct) hits.push(['trending_up', `1 h change ${change.toFixed(2)}% > ${intelConfig.trendPct}%`]);
  else if (change < -intelConfig.trendPct) hits.push(['trending_down', `1 h change ${change.toFixed(2)}% < -${intelConfig.trendPct}%`]);
  if (!hits.length) return { state: 'calm', reasons: ['no rule fired'] };
  const state = hits.map(([s]) => s).sort((a, b) => STATE_ORDER.indexOf(a) - STATE_ORDER.indexOf(b))[0];
  return { state, reasons: hits.map(([, reason]) => reason) };
}

module.exports = { classifyByRules };
