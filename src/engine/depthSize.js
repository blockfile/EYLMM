'use strict';
const { MULTS } = require('../market/depth');

// Depth sizing (docs/superpowers/specs/2026-12-05-elymm-depth-sizing-design.md): the largest trade
// the pool takes at a target impact, read from the last depth probe. Pure.

const isNum = (x) => typeof x === 'number' && Number.isFinite(x);

// One side's cap from its points (size, impact) in ascending size (spec 4). `impacts` are the raw
// probe values; any that is not a finite number makes the side unknown (null). An impact below 0
// counts as 0. A refused probe is REFUSED_BPS and needs no special case.
function sideCap(sizes, impacts, targetBps) {
  if (!impacts.every(isNum)) return null;
  const imp = impacts.map((x) => Math.max(0, x));
  // Rule 3: the smallest probe already moves the price past the target. A straight line through the
  // origin: impact grows at least linearly with size where liquidity does not deepen further out,
  // and the price_impact check on the real quote catches the other case.
  if (imp[0] > targetBps) return sizes[0] * (targetBps / imp[0]);
  // Rule 4: the last probe of the run, from the smallest, that stays at or under the target. Stopping
  // at the first crossing (not the largest probe anywhere under it) is the careful reading for probes
  // that are not monotonic: a larger probe under the target after a crossing never raises the cap.
  let k = 0;
  while (k + 1 < imp.length && imp[k + 1] <= targetBps) k += 1;
  if (k === imp.length - 1) return sizes[k]; // never above what was measured
  // Guard (spec 4): not monotonic between k and k + 1. With k found as above the next impact is
  // always above the target and so above this one; kept so the line below never divides by 0.
  if (!(imp[k + 1] > imp[k])) return sizes[k];
  return sizes[k] + ((targetBps - imp[k]) / (imp[k + 1] - imp[k])) * (sizes[k + 1] - sizes[k]);
}

// Spec 4: { buy, sell } in quote units, each the largest trade on that side whose impact the probe
// puts at or under targetBps, or null for a side it cannot say. Null as a whole when `depth` is not
// a list holding the three mults (0.25, 1, 4), or `probeQuote` (the 1x amount it was taken at) or
// `targetBps` is not a finite number above 0. A cap is never above 4 × probeQuote.
function depthCapQuote(input) {
  const { depth, probeQuote, targetBps } = input !== null && typeof input === 'object' ? input : {};
  if (!Array.isArray(depth) || !(isNum(probeQuote) && probeQuote > 0) || !(isNum(targetBps) && targetBps > 0)) return null;
  const points = MULTS.map((mult) => depth.find((p) => p !== null && typeof p === 'object' && p.mult === mult));
  if (points.some((p) => p === undefined)) return null;
  const sizes = MULTS.map((mult) => mult * probeQuote);
  return {
    buy: sideCap(sizes, points.map((p) => p.buyImpactBps), targetBps),
    sell: sideCap(sizes, points.map((p) => p.sellImpactBps), targetBps),
  };
}

// Spec 3: the target impact, DEPTH_TARGET_PCT % of the smaller of the effective MAX_IMPACT_BPS limit
// and the classifier's THIN_IMPACT_BPS. → bps, or null when an input is not a finite number or the
// target is not above 0 (a MAX_IMPACT_BPS of 0 takes no trade at all): no cap is trusted then.
function depthTargetBps({ targetPct, maxImpactBps, thinImpactBps } = {}) {
  if (![targetPct, maxImpactBps, thinImpactBps].every(isNum)) return null;
  const bps = (targetPct / 100) * Math.min(maxImpactBps, thinImpactBps);
  return bps > 0 ? bps : null;
}

const NO_CAP = Object.freeze({ buy: null, sell: null });

// Spec 5.3, what the tick works from once per tick (and the status shows): null while the setting
// (config.depthSizing) is off, so every decision is today's. On: the target, the 1x amount the
// stored depth was taken at, and the cap per side. A stale probe (`stale` anything but false), no
// probe, a probe without its amount or no target trusts no cap: both sides null, and a decision
// then waits no_depth. → null | { targetBps, probeQuote, cap: { buy, sell } }.
function depthSizingOf({ settings, depth, probeQuote, stale, maxImpactBps, thinImpactBps } = {}) {
  if (!settings || settings.on !== true) return null;
  const targetBps = depthTargetBps({ targetPct: settings.targetPct, maxImpactBps, thinImpactBps });
  const fit = stale === false ? depthCapQuote({ depth, probeQuote, targetBps }) : null;
  return {
    targetBps,
    probeQuote: isNum(probeQuote) && probeQuote > 0 ? probeQuote : null,
    cap: fit ? { buy: fit.buy, sell: fit.sell } : { ...NO_CAP },
  };
}

// Spec 5.2: the next probe's 1x amount with the setting on. `capitalCap` is today's amount (the
// largest trade the capital and the limits allow); with a cap on both sides it is
// max(minTradeQuote, min(capitalCap, cap.buy, cap.sell)), so the probes home in on the size the agent
// would trade and the 4x probe always looks above it. No cap yet (the first probe, a side null), or
// a capitalCap that is not above 0 (no probe, as today): capitalCap.
function fittedProbeQuote({ capitalCap, cap, minTradeQuote }) {
  const usable = (x) => isNum(x) && x >= 0;
  if (!(capitalCap > 0) || !cap || typeof cap !== 'object' || !usable(cap.buy) || !usable(cap.sell)) return capitalCap;
  return Math.max(minTradeQuote, Math.min(capitalCap, cap.buy, cap.sell));
}

module.exports = { depthCapQuote, depthTargetBps, depthSizingOf, fittedProbeQuote };
