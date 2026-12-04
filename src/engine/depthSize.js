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

module.exports = { depthCapQuote };
