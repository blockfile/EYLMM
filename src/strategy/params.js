'use strict';
const { STATE_TABLE } = require('../engine/states');

// The parameter set a strategy version holds (spec 3.1). Pure: no config import, no I/O.
// A version's params:
//   { edgeBps, refHalflifeMin, targetTokenPct, sizeScale, volHigh, thinImpactBps, trendPct,
//     states: { <state>: { thresholdMult, sizeMult, allowBuys, allowSells } } }
// `states.calm.thresholdMult` is always 1 and is not a param; `manipulated` and `unknown` never trade
// and are not in params at all (strategyOf adds their fixed rows).

const LEARNABLE_STATES = Object.freeze(['calm', 'trending_up', 'trending_down', 'thin', 'volatile']);
const NEVER_TRADE_STATES = Object.freeze(['manipulated', 'unknown']);
const TOP_KEYS = Object.freeze(['edgeBps', 'refHalflifeMin', 'targetTokenPct', 'sizeScale', 'volHigh', 'thinImpactBps', 'trendPct']);
const ROW_KEYS = Object.freeze(['thresholdMult', 'sizeMult', 'allowBuys', 'allowSells']);

// 'states.trending_up.thresholdMult' -> 'STATES_TRENDING_UP_THRESHOLD_MULT'
const envKeyOf = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/\./g, '_').toUpperCase();
const spec = (name, kind, range = null) => Object.freeze({ name, kind, range: range ? Object.freeze([...range]) : null, envKey: envKeyOf(name) });

const PARAMS = Object.freeze([
  spec('edgeBps', 'number', [10, 300]),
  spec('refHalflifeMin', 'number', [5, 240]),
  spec('targetTokenPct', 'number', [20, 80]),
  spec('sizeScale', 'number', [0.1, 1]),
  spec('volHigh', 'number', [0.01, 0.1]),
  spec('thinImpactBps', 'number', [30, 300]),
  spec('trendPct', 'number', [3, 30]),
  ...['trending_up', 'trending_down', 'thin', 'volatile'].map((s) => spec(`states.${s}.thresholdMult`, 'number', [1, 4])),
  ...LEARNABLE_STATES.map((s) => spec(`states.${s}.sizeMult`, 'number', [0, 1])),
  ...LEARNABLE_STATES.flatMap((s) => [spec(`states.${s}.allowBuys`, 'boolean'), spec(`states.${s}.allowSells`, 'boolean')]),
]);
const BY_NAME = new Map(PARAMS.map((p) => [p.name, p]));
const ORDER = new Map(PARAMS.map((p, i) => [p.name, i]));

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

function getParam(params, name) {
  let v = params;
  for (const k of name.split('.')) {
    if (!isObj(v)) return undefined;
    v = v[k];
  }
  return v;
}

// A new object; the input is untouched. Only names in PARAMS can be set.
function withParam(params, name, value) {
  if (!BY_NAME.has(name)) throw new Error(`unknown param: ${name}`);
  const next = structuredClone(params);
  const path = name.split('.');
  let o = next;
  for (const k of path.slice(0, -1)) o = o[k];
  o[path[path.length - 1]] = value;
  return next;
}

// One state's row as a version and the runtime view carry it (calm's threshold is fixed at 1).
const rowOf = (row, s) => ({ thresholdMult: s === 'calm' ? 1 : row.thresholdMult, sizeMult: row.sizeMult, allowBuys: row.allowBuys, allowSells: row.allowSells });

// Stage 1's environment values and STATE_TABLE, as a version (the baseline v1.0).
function baselineParams(config) {
  const states = {};
  for (const s of LEARNABLE_STATES) {
    const row = STATE_TABLE[s];
    states[s] = rowOf(row, s);
  }
  return {
    edgeBps: config.engine.edgeBps,
    refHalflifeMin: config.engine.refHalflifeMin,
    targetTokenPct: config.engine.targetTokenPct,
    sizeScale: 1,
    volHigh: config.intel.volHigh,
    thinImpactBps: config.intel.thinImpactBps,
    trendPct: config.intel.trendPct,
    states,
  };
}

// The one widening rule (spec 3.1): every number param whose base range (config.learn.ranges when
// set, else the built-in one; `narrowed` says which) does not hold the baseline's value, as
// { name, value, from: [lo, hi], to: [lo, hi] with the value included, narrowed }.
function widenings(config, baseline) {
  const out = [];
  for (const p of PARAMS) {
    if (p.kind !== 'number') continue;
    const set = config.learn.ranges[p.name];
    const [lo, hi] = set || p.range;
    const v = getParam(baseline, p.name);
    if (typeof v === 'number' && Number.isFinite(v) && (v < lo || v > hi)) {
      out.push({ name: p.name, value: v, from: [lo, hi], to: [Math.min(lo, v), Math.max(hi, v)], narrowed: Boolean(set) });
    }
  }
  return out;
}

// The built-in range, narrowed by config.learn.ranges (config already checked it lies inside), then
// widened to include the baseline's value so the baseline is always valid as it stands (spec 3.1).
function rangesFor(config, baseline) {
  const out = {};
  for (const p of PARAMS) {
    if (p.kind === 'number') out[p.name] = config.learn.ranges[p.name] || p.range;
  }
  for (const w of widenings(config, baseline)) out[w.name] = w.to;
  return out;
}

function validateParams(params, ranges = {}) {
  const errors = [];
  if (!isObj(params)) return { ok: false, errors: ['params: must be an object'] };
  for (const k of Object.keys(params)) {
    if (k !== 'states' && !TOP_KEYS.includes(k)) errors.push(`${k}: unknown key`);
  }
  const states = params.states;
  if (!isObj(states)) {
    errors.push('states: must be an object');
  } else {
    for (const k of Object.keys(states)) {
      if (LEARNABLE_STATES.includes(k)) continue;
      errors.push(NEVER_TRADE_STATES.includes(k) ? `states.${k}: this state never trades and is not a parameter` : `states.${k}: unknown key`);
    }
    for (const s of LEARNABLE_STATES) {
      const row = states[s];
      if (!isObj(row)) { errors.push(`states.${s}: missing`); continue; }
      for (const k of Object.keys(row)) if (!ROW_KEYS.includes(k)) errors.push(`states.${s}.${k}: unknown key`);
    }
    if (isObj(states.calm) && states.calm.thresholdMult !== 1) errors.push('states.calm.thresholdMult: must be 1');
  }
  for (const p of PARAMS) {
    const parts = p.name.split('.');
    if (parts[0] === 'states' && !(isObj(states) && isObj(states[parts[1]]))) continue; // reported above
    const v = getParam(params, p.name);
    if (v === undefined) { errors.push(`${p.name}: missing`); continue; }
    if (p.kind === 'boolean') {
      if (typeof v !== 'boolean') errors.push(`${p.name}: must be a boolean`);
      continue;
    }
    if (typeof v !== 'number' || !Number.isFinite(v)) { errors.push(`${p.name}: must be a finite number`); continue; }
    const [lo, hi] = ranges[p.name] || p.range;
    if (v < lo || v > hi) errors.push(`${p.name}: ${v} is outside ${lo} to ${hi}`);
  }
  return { ok: errors.length === 0, errors };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Apply a { name: value } change set to `from`. Unknown or fixed names, and values of the wrong kind,
// are dropped. A number is clamped into its range, then into `from x (1 +- maxStepPct/100)`; a clamp
// is recorded on the applied entry as { clamped: true, clampedFrom }. A parameter whose current
// value is 0 steps by maxStepPct of its range width instead (else a zeroed row could never recover).
function applyChanges({ from, changes, ranges = {}, maxStepPct = null }) {
  const applied = [];
  const dropped = [];
  let params = structuredClone(from);
  for (const [name, value] of Object.entries(changes || {})) {
    const p = BY_NAME.get(name);
    if (!p) { dropped.push({ param: name, value, reason: 'unknown_param' }); continue; }
    const cur = getParam(params, name);
    if (p.kind === 'boolean') {
      if (typeof value !== 'boolean') { dropped.push({ param: name, value, reason: 'wrong_kind' }); continue; }
      if (value === cur) { dropped.push({ param: name, value, reason: 'no_change' }); continue; }
      params = withParam(params, name, value);
      applied.push({ param: name, from: cur, to: value });
      continue;
    }
    if (typeof value !== 'number' || !Number.isFinite(value)) { dropped.push({ param: name, value, reason: 'wrong_kind' }); continue; }
    const [lo, hi] = ranges[name] || p.range;
    let v = clamp(value, lo, hi);
    if (Number.isFinite(maxStepPct)) {
      const span = cur === 0 ? ((hi - lo) * maxStepPct) / 100 : (Math.abs(cur) * maxStepPct) / 100;
      const stepLo = Math.max(lo, cur - span);
      const stepHi = Math.min(hi, cur + span);
      if (stepLo <= stepHi) v = clamp(v, stepLo, stepHi);
    }
    if (v === cur) { dropped.push({ param: name, value, reason: 'no_change' }); continue; }
    params = withParam(params, name, v);
    applied.push(v === value ? { param: name, from: cur, to: v } : { param: name, from: cur, to: v, clamped: true, clampedFrom: value });
  }
  applied.sort((a, b) => ORDER.get(a.param) - ORDER.get(b.param));
  return { params, applied, dropped };
}

// Every param that differs between two versions, in PARAMS order.
function diffParams(a, b) {
  const out = [];
  for (const p of PARAMS) {
    const x = getParam(a, p.name);
    const y = getParam(b, p.name);
    if (x !== y) out.push({ param: p.name, from: x, to: y });
  }
  return out;
}

// True when some allowBuys / allowSells goes false -> true (auto mode never does that, spec 9).
function switchesSideOn(from, to) {
  return PARAMS.some((p) => p.kind === 'boolean' && getParam(from, p.name) === false && getParam(to, p.name) === true);
}

// The runtime view the engine, the classifier and the replay read.
function strategyOf(params) {
  const table = {};
  for (const s of LEARNABLE_STATES) {
    const row = params.states[s];
    table[s] = rowOf(row, s);
  }
  for (const s of NEVER_TRADE_STATES) table[s] = { thresholdMult: null, sizeMult: 0, allowBuys: false, allowSells: false };
  return {
    edgeBps: params.edgeBps,
    targetTokenPct: params.targetTokenPct,
    sizeScale: params.sizeScale,
    refHalflifeMin: params.refHalflifeMin,
    table,
    classifier: { volHigh: params.volHigh, thinImpactBps: params.thinImpactBps, trendPct: params.trendPct },
  };
}

module.exports = {
  PARAMS, LEARNABLE_STATES, baselineParams, rangesFor, widenings, getParam, withParam, validateParams, applyChanges, diffParams, switchesSideOn, strategyOf,
};
