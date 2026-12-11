'use strict';
const { known } = require('./moduleBMetrics');
const { A_WINDOWS } = require('./moduleAMetrics');

// Module A's scores (Module A plan, Tasks 3 and 4; V2.0 9.3, 9.4, 9.5, 9.8). Pure. The bands are
// constants of a versioned table, never settings (V2.0 9.3): a change needs a new SCORE_VERSION and
// a replay, and every record stores the version. Unrounded values are compared (V2.0 9.7).

const SCORE_VERSION = 'a1.0';
const EPS = 1e-9; // absolute for shares and points; relative for prices (geq)
const geq = (a, b) => a >= b * (1 - EPS);
const WHY = Object.freeze(['band', 'missing', 'sample', 'short']);

// V2.0 9.3: 'le' scores the first band whose edge the value is at or under; 'ge', at or over.
const HEALTH = Object.freeze({
  h1: { dir: 'le', bands: [[6, 20], [24, 12], [72, 5]] }, // exit time, hours
  h2: { dir: 'le', bands: [[0.25, 10], [0.5, 5]] }, // removable depth
  h3: { dir: 'ge', bands: [[1, 10], [0.5, 5]] }, // volume vs baseline
  h4: { dir: 'ge', bands: [[15, 10], [8, 5]] }, // outside traders
  h5: { dir: 'ge', bands: [[0, 10], [-0.3, 5]] }, // imbalance
  h6: { dir: 'le', bands: [[0.5, 10], [1, 5]] }, // selling slowdown
  h7: { dir: 'le', bands: [[0.015, 15], [0.03, 10], [0.05, 5]] }, // volatility
  h8: { dir: 'h8' }, // seller spread: <= 30% 6; else silent >= 60 min 4; else 0
  h9: { dir: 'le', bands: [[0.1, 3]] }, // outside-LP exit
  h10: { dir: 'le', bands: [[0, 3]] }, // unmatched fee or route changes
  h11: { dir: 'ge', bands: [[-0.1, 3], [-0.25, 1]] }, // Montra-wide context
});

function metricOf(key, input) {
  const x = input !== null && typeof input === 'object' ? input : { value: null, why: 'missing' };
  let out;
  if (x.why) out = { value: known(x.value) ? x.value : null, points: 0, reason: WHY.includes(x.why) ? x.why : 'missing' };
  else if (!known(x.value)) out = { value: null, points: 0, reason: 'missing' };
  else {
    const row = HEALTH[key];
    let points = 0;
    if (row.dir === 'h8') points = x.value <= 0.3 + EPS ? 6 : known(x.silentMin) && x.silentMin >= 60 - EPS ? 4 : 0;
    else {
      for (const [edge, p] of row.bands) {
        if (row.dir === 'le' ? x.value <= edge + EPS : x.value >= edge - EPS) { points = p; break; }
      }
    }
    out = { value: x.value, points, reason: points ? null : 'band' };
  }
  if (key === 'h8') out.silentMin = known(x.silentMin) ? x.silentMin : null;
  return out;
}

// The Market Health Score (V2.0 9.3): 0 to 100, each metric once. A missing input scores 0.
function healthScore(inputs) {
  const metrics = {};
  let total = 0;
  for (const key of Object.keys(HEALTH)) {
    metrics[key] = metricOf(key, inputs ? inputs[key] : null);
    total += metrics[key].points;
  }
  return { total, metrics };
}

// H1 (V2.0 9.3): T_exit = W ÷ (A_EXIT_SLICE_FLOW_PCT × F), in hours; null when F is not above 0.
function exitHours({ W, F, exitSliceFlowPct }) {
  if (!known(W) || !known(F) || !(F > 0)) return null;
  return W / ((exitSliceFlowPct / 100) * F);
}

// The Health inputs at T, the end of the evaluation minute (V2.0 9.3). A window that starts before
// `coveredFrom` is short: its metric scores 0 with the reason 'short' and still shows its value.
// H9, H10 and H11 need the Montra API or events this build does not read: 'missing'.
function healthInputs({ T, coveredFrom, W, F, exitSliceFlowPct, removable, flow6h, flow1h, baseline, floorQuote, i30, sigma, spread, spreadFrom }) {
  const missing = () => ({ value: null, why: 'missing' });
  const short = (fromSec) => known(fromSec) && !(known(coveredFrom) && fromSec >= coveredFrom);
  const mark = (fromSec, x) => (short(fromSec) ? { ...x, why: 'short' } : x);
  let h1;
  if (!known(F) || !known(W)) h1 = missing();
  else if (!(F > 0)) h1 = { value: null, why: 'band' }; // F = 0 is a measurement: 0 points (V2.0 9.3)
  else if (!(W > 0)) h1 = { value: null, why: 'band' }; // nothing to exit is no exit time: 0 points, as F = 0 (fails closed)
  else h1 = { value: exitHours({ W, F, exitSliceFlowPct }) };
  let h3;
  if (!flow6h) h3 = missing();
  else if (!(baseline && baseline.ready === true && known(baseline.base) && baseline.base > 0)) h3 = { value: null, why: 'sample' };
  else h3 = { value: flow6h.v / (12 * baseline.base) };
  return {
    h1: mark(T - A_WINDOWS.w24h, h1),
    h2: known(removable) ? { value: removable } : missing(),
    h3: mark(T - A_WINDOWS.w6h, h3),
    h4: mark(T - A_WINDOWS.w6h, flow6h ? { value: flow6h.u } : missing()),
    h5: mark(T - A_WINDOWS.w30m, known(i30) ? { value: i30 } : { value: null, why: 'sample' }),
    h6: mark(T - A_WINDOWS.w6h, flow6h && flow1h ? { value: flow1h.s / Math.max((flow6h.s - flow1h.s) / 5, 2 * floorQuote) } : missing()),
    h7: mark(T - 61 * 60, known(sigma) ? { value: sigma } : missing()),
    h8: mark(spreadFrom, !spread ? missing() : !known(spread.share) ? { value: null, why: 'sample' } : { value: spread.share, silentMin: spread.silentMin }),
    h9: missing(),
    h10: missing(),
    h11: missing(),
  };
}

// The cost floor (V2.0 9.5): f from the latest block's total fee; i_buy, the buy impact at the size
// V2.0 9.8 would buy; RTC = 2 f + i_buy; floor = k × RTC. Unknown parts give null.
// V2.0 9.8 sizes every buy down to q_impact, the size whose impact is MAX_IMPACT_BPS, so i_buy is
// never above that cap (V2.0 9.5's example takes i_buy at q_impact). i_buy is the shortfall beyond
// the fee of the smallest fresh depth probe whose amount is at least Q_plan (src/engine/depthSize.js
// probes 0.25x, 1x and 4x) when that is at most the cap ('probe'); otherwise, and when no fresh
// probe is that large, it is the cap itself ('cap'): the most a buy may cost.
function costFloor({ totalFee, blockNumber, probe, qPlan, k, maxImpactBps }) {
  const f = known(totalFee) && totalFee >= 0 ? totalFee / 1e6 : null;
  const cap = known(maxImpactBps) && maxImpactBps > 0 ? maxImpactBps / 1e4 : null;
  let probed = null;
  const p = probe !== null && typeof probe === 'object' ? probe : {};
  if (p.stale === false && known(p.probeQuote) && p.probeQuote > 0 && Array.isArray(p.depth) && known(qPlan) && qPlan > 0) {
    const fits = p.depth
      .filter((d) => d && known(d.mult) && known(d.buyImpactBps) && p.probeQuote * d.mult >= qPlan)
      .sort((a, b) => a.mult - b.mult);
    if (fits.length) probed = Math.max(0, fits[0].buyImpactBps) / 1e4;
  }
  let iBuy = null;
  let iBuySource = null;
  if (probed !== null && (cap === null || probed <= cap)) [iBuy, iBuySource] = [probed, 'probe'];
  else if (cap !== null) [iBuy, iBuySource] = [cap, 'cap'];
  const rtc = f !== null && iBuy !== null ? 2 * f + iBuy : null;
  return { f, block: Number.isInteger(blockNumber) ? blockNumber : null, qPlan: known(qPlan) ? qPlan : null, iBuy, iBuySource, rtc, k, floor: rtc === null ? null : k * rtc };
}

// The planned sizes (V2.0 9.8), first terms only: C_A = min(A_CEILING_PCT × capital,
// A_CEILING_MAX_QUOTE); P = A_POSITION_CEILING_PCT × C_A; N_k = A_TRANCHEk_PCT × P. W, for H1, is the
// tranches still allowed (no lot is held in this build); a severe episode never buys tranche 2.
// Q_plan, for the cost floor, is tranche 1 at least MIN_TRADE_QUOTE.
function plannedSizes({ capitalQuote, settings: s, minTradeQuote, severe }) {
  if (!(known(capitalQuote) && capitalQuote >= 0) || !known(s.ceilingMaxQuote)) {
    return { capitalQuote: known(capitalQuote) ? capitalQuote : null, ceiling: null, position: null, n1: null, n2: null, W: null, qPlan: null };
  }
  const ceiling = Math.min((s.ceilingPct / 100) * capitalQuote, s.ceilingMaxQuote);
  const position = (s.positionCeilingPct / 100) * ceiling;
  const n1 = (s.tranche1Pct / 100) * position;
  const n2 = (s.tranche2Pct / 100) * position;
  return { capitalQuote, ceiling, position, n1, n2, W: severe ? n1 : n1 + n2, qPlan: Math.max(n1, known(minTradeQuote) ? minTradeQuote : 0) };
}

// The six disjoint segments (V2.0 9.4): segment k holds minutes M - from + 1 to M - to. S1 and S2
// read hourly closes (minutes j with (j + 1) mod 60 = 0); S3 to S6 every 1-min close.
const SEGMENTS = Object.freeze([
  { key: 's1', from: 10080, to: 1440, weight: 10, hourly: true },
  { key: 's2', from: 1440, to: 360, weight: 20, hourly: true },
  { key: 's3', from: 360, to: 60, weight: 20 },
  { key: 's4', from: 60, to: 15, weight: 25 },
  { key: 's5', from: 15, to: 5, weight: 15 },
  { key: 's6', from: 5, to: 0, weight: 10 },
].map(Object.freeze));

// The Timeframe Score (V2.0 9.4) on p_out (`pOut`, index j is minute firstMinute + j). Minutes before
// `coverMinute` are not covered. hMinute is t_H, or null with no high. A segment that contains t_H is
// a new low; one that ends before t_H scores full points. E for S3 to S6 is the lowest p_out from
// t_H to the minute before the segment. A bounce or a higher low must clear k × RTC (V2.0 9.5); an
// unknown RTC counts none. Young (V2.0 9.7): S1 is dropped and the total is (S2 + ... + S6) × 100 ÷
// 90; a segment with no covered minute scores 0 ('short'), and a partly covered one is scored and
// marked short. Otherwise a segment with no covered minute, or a covered close that is unknown,
// scores 0 ('missing'). With no known covered S1 close, a young S2 reads L1 as the first known close, a
// stand-in for V2.0 9.4's opening price, and is marked short.
const YOUNG_WEIGHT = SEGMENTS.filter((seg) => seg.key !== 's1').reduce((a, seg) => a + seg.weight, 0); // 90
function timeframeScore({ pOut, firstMinute, M, hMinute, coverMinute, rtc, k, young }) {
  const n = Array.isArray(pOut) ? pOut.length : 0;
  const covered = (j) => j >= coverMinute && j >= firstMinute && j - firstMinute < n;
  const at = (j) => (covered(j) && known(pOut[j - firstMinute]) ? pOut[j - firstMinute] : null);
  const isHour = (j) => (j + 1) % 60 === 0;
  const hourAtOrBefore = (j) => j - ((j + 1) % 60);
  const lowOver = (from, to, hourly = false) => {
    let low = null;
    for (let j = from; j <= to; j += 1) {
      if (hourly && !isHour(j)) continue;
      const v = at(j);
      if (v !== null && (low === null || v < low)) low = v;
    }
    return low;
  };
  const firstKnown = () => {
    for (let j = Math.max(firstMinute, coverMinute); j <= M; j += 1) if (at(j) !== null) return at(j);
    return null;
  };
  const bounce = known(rtc) ? 1 + k * rtc : null;
  const segments = {};
  for (const seg of SEGMENTS) {
    const lo = M - seg.from + 1;
    const hi = M - seg.to;
    const minutes = [];
    for (let j = lo; j <= hi; j += 1) if (!seg.hourly || isHour(j)) minutes.push(j);
    const cov = minutes.filter(covered);
    const vals = cov.map(at);
    const rec = {
      points: 0, weight: seg.weight, reason: null, short: cov.length < minutes.length, dropped: false, held: null,
      low: vals.length && vals.every((v) => v !== null) ? Math.min(...vals) : null, ref: null, value: null,
    };
    segments[seg.key] = rec;
    const missing = () => {
      rec.reason = 'missing';
      if (seg.key === 's5' || seg.key === 's6') rec.held = false;
    };
    if (young && seg.key === 's1') {
      rec.dropped = true;
      rec.reason = 'short';
      continue;
    }
    if (young && !cov.length) {
      missing();
      rec.reason = 'short';
      continue;
    }
    if (rec.low === null) { missing(); continue; }
    if (seg.key === 's1') {
      const c24 = at(hourAtOrBefore(M - 1440));
      const c7d = at(hourAtOrBefore(M - 10080));
      if (c24 === null || c7d === null) { missing(); continue; }
      rec.ref = c7d;
      rec.value = c24 / c7d - 1;
      rec.points = rec.value >= -0.2 - EPS ? 10 : rec.value >= -0.4 - EPS ? 5 : 0;
    } else if (seg.key === 's2') {
      const s1Known = lowOver(M - SEGMENTS[0].from + 1, M - SEGMENTS[0].to, true);
      const standIn = s1Known === null && young;
      const l1 = s1Known !== null ? s1Known : standIn ? firstKnown() : null;
      if (l1 === null) { missing(); continue; }
      if (standIn) rec.short = true;
      rec.ref = l1;
      rec.value = rec.low;
      rec.points = geq(rec.low, l1) ? 20 : geq(rec.low, 0.9 * l1) ? 10 : 0;
    } else {
      if (hMinute === null || hMinute === undefined) { missing(); continue; }
      if (hi < hMinute) { // ends before the high: no data after it (V2.0 9.4)
        rec.points = seg.weight;
        if (seg.key === 's5' || seg.key === 's6') rec.held = true;
        rec.value = rec.low;
        continue;
      }
      const contains = lo <= hMinute && hMinute <= hi;
      if (contains) rec.low = lowOver(hMinute, hi); // its fall is the dump itself: never the minutes before the high (V2.0 9.4)
      const e = contains ? null : lowOver(hMinute, lo - 1);
      if (!contains && e === null) { missing(); continue; }
      const newLow = contains || !geq(rec.low, e);
      rec.ref = e;
      if (seg.key === 's3') {
        const last = at(hi);
        rec.value = last;
        rec.points = !newLow ? 20 : bounce !== null && last !== null && geq(last, rec.low * bounce) ? 10 : 0;
      } else if (seg.key === 's4') {
        rec.value = rec.low;
        rec.points = newLow ? 0 : bounce !== null && geq(rec.low, e * bounce) ? 25 : 15;
      } else {
        rec.value = rec.low;
        rec.held = !newLow;
        rec.points = rec.held ? seg.weight : 0;
      }
    }
    if (!rec.points) rec.reason = 'band';
  }
  const sum = Object.values(segments).reduce((a, r) => a + r.points, 0); // a dropped S1 has 0 points
  const total = young ? (sum * 100) / YOUNG_WEIGHT : sum;
  return { total, young: Boolean(young), s5Held: segments.s5.held === true, s6Held: segments.s6.held === true, segments };
}

module.exports = { SCORE_VERSION, EPS, geq, WHY, HEALTH, SEGMENTS, healthScore, exitHours, healthInputs, costFloor, plannedSizes, timeframeScore };
