'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../config');
const { STATE_TABLE } = require('../engine/states');
const {
  PARAMS, LEARNABLE_STATES, baselineParams, rangesFor, widenings, getParam, withParam,
  validateParams, applyChanges, diffParams, switchesSideOn, strategyOf,
} = require('./params');

const BASE = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5' };
const cfg = (over = {}) => loadConfig({ ...BASE, ...over });
const baseline = (over) => baselineParams(cfg(over));
const clone = (o) => JSON.parse(JSON.stringify(o));
const mutated = (fn, over) => { const p = clone(baseline(over)); fn(p); return p; };
const ranges = (over) => rangesFor(cfg(over), baseline(over));

test('PARAMS lists the spec table in order, with the built-in ranges and env keys', () => {
  assert.equal(PARAMS.length, 26);
  assert.ok(Object.isFrozen(PARAMS) && PARAMS.every((p) => Object.isFrozen(p)));
  assert.equal(new Set(PARAMS.map((p) => p.name)).size, 26);
  assert.deepEqual(PARAMS.slice(0, 7).map((p) => [p.name, p.range]), [
    ['edgeBps', [10, 300]], ['refHalflifeMin', [5, 240]], ['targetTokenPct', [20, 80]], ['sizeScale', [0.1, 1]],
    ['volHigh', [0.01, 0.1]], ['thinImpactBps', [30, 300]], ['trendPct', [3, 30]],
  ]);
  const thresholds = PARAMS.filter((p) => p.name.endsWith('.thresholdMult'));
  assert.deepEqual(thresholds.map((p) => p.name), ['trending_up', 'trending_down', 'thin', 'volatile'].map((s) => `states.${s}.thresholdMult`));
  assert.ok(thresholds.every((p) => p.kind === 'number' && p.range[0] === 1 && p.range[1] === 4));
  const sizes = PARAMS.filter((p) => p.name.endsWith('.sizeMult'));
  assert.deepEqual(sizes.map((p) => p.name), LEARNABLE_STATES.map((s) => `states.${s}.sizeMult`));
  assert.ok(sizes.every((p) => p.kind === 'number' && p.range[0] === 0 && p.range[1] === 1));
  const bools = PARAMS.filter((p) => p.kind === 'boolean');
  assert.equal(bools.length, 10);
  assert.ok(bools.every((p) => p.range === null && /\.(allowBuys|allowSells)$/.test(p.name)));
  assert.ok(!PARAMS.some((p) => p.name === 'states.calm.thresholdMult'), 'calm.thresholdMult is fixed, not a param');
  assert.deepEqual(LEARNABLE_STATES, ['calm', 'trending_up', 'trending_down', 'thin', 'volatile']);
  const byName = Object.fromEntries(PARAMS.map((p) => [p.name, p.envKey]));
  assert.equal(byName.edgeBps, 'EDGE_BPS');
  assert.equal(byName.refHalflifeMin, 'REF_HALFLIFE_MIN');
  assert.equal(byName['states.trending_up.thresholdMult'], 'STATES_TRENDING_UP_THRESHOLD_MULT');
  assert.equal(byName['states.thin.allowBuys'], 'STATES_THIN_ALLOW_BUYS');
});

test('baselineParams reproduces the stage 1 environment and STATE_TABLE, and is valid as it stands', () => {
  const c = cfg();
  const p = baselineParams(c);
  assert.deepEqual({ ...p, states: undefined }, {
    edgeBps: 50, refHalflifeMin: 30, targetTokenPct: 50, sizeScale: 1, volHigh: 0.03, thinImpactBps: 100, trendPct: 10, states: undefined,
  });
  assert.deepEqual(Object.keys(p.states), LEARNABLE_STATES);
  for (const s of LEARNABLE_STATES) {
    assert.deepEqual(p.states[s], { thresholdMult: s === 'calm' ? 1 : STATE_TABLE[s].thresholdMult, sizeMult: STATE_TABLE[s].sizeMult, allowBuys: STATE_TABLE[s].allowBuys, allowSells: STATE_TABLE[s].allowSells }, s);
  }
  assert.equal(p.states.trending_down.allowBuys, false);
  assert.deepEqual(validateParams(p, rangesFor(c, p)), { ok: true, errors: [] });
  const tuned = cfg({ EDGE_BPS: '5', TARGET_TOKEN_PCT: '90', REF_HALFLIFE_MIN: '300', VOL_HIGH: '0.2' });
  const q = baselineParams(tuned);
  assert.equal(q.edgeBps, 5);
  assert.equal(q.targetTokenPct, 90);
  assert.equal(validateParams(q, rangesFor(tuned, q)).ok, true, 'a stage 1 value outside its built-in range still gives a valid baseline');
});

test('rangesFor: built-in, narrowed by LEARN_RANGE_*, then widened to include the baseline value', () => {
  const r = ranges();
  assert.equal(Object.keys(r).length, 16, 'number params only');
  assert.deepEqual(r.edgeBps, [10, 300]);
  assert.deepEqual(r['states.volatile.thresholdMult'], [1, 4]);
  assert.equal(r['states.thin.allowBuys'], undefined);
  assert.deepEqual(ranges({ LEARN_RANGE_EDGE_BPS: '20,100' }).edgeBps, [20, 100]);
  assert.deepEqual(ranges({ LEARN_RANGE_EDGE_BPS: '20,100', EDGE_BPS: '150' }).edgeBps, [20, 150]);
  assert.deepEqual(ranges({ LEARN_RANGE_EDGE_BPS: '20,100', EDGE_BPS: '15' }).edgeBps, [15, 100]);
  assert.deepEqual(ranges({ EDGE_BPS: '5' }).edgeBps, [5, 300]);
  assert.deepEqual(ranges({ LEARN_RANGE_STATES_THIN_SIZE_MULT: '0.2,0.8' })['states.thin.sizeMult'], [0.2, 0.8]);
  const out = ranges({ LEARN_RANGE_EDGE_BPS: '20,100' });
  assert.deepEqual(out['states.thin.thresholdMult'], [1, 4], 'a range that is not set stays built-in');
});

test('getParam and withParam read and write dotted paths without touching the input', () => {
  const p = baseline();
  const before = clone(p);
  assert.equal(getParam(p, 'edgeBps'), 50);
  assert.equal(getParam(p, 'states.trending_up.thresholdMult'), 1.25);
  assert.equal(getParam(p, 'states.thin.allowBuys'), true);
  assert.equal(getParam(p, 'states.nope.sizeMult'), undefined);
  const q = withParam(p, 'states.volatile.thresholdMult', 3);
  assert.equal(q.states.volatile.thresholdMult, 3);
  assert.equal(p.states.volatile.thresholdMult, 2);
  assert.notEqual(q, p);
  assert.notEqual(q.states, p.states);
  assert.notEqual(q.states.thin, p.states.thin);
  assert.equal(withParam(p, 'edgeBps', 80).edgeBps, 80);
  assert.deepEqual(p, before);
  assert.throws(() => withParam(p, 'bogus', 1), /unknown param/);
  assert.throws(() => withParam(p, 'states.calm.thresholdMult', 2), /unknown param/);
});

test('validateParams names each failure', () => {
  const r = ranges();
  assert.deepEqual(validateParams(baseline(), r), { ok: true, errors: [] });
  const bad = (fn, re) => {
    const out = validateParams(mutated(fn), r);
    assert.equal(out.ok, false);
    assert.ok(out.errors.some((e) => re.test(e)), `${re} in ${JSON.stringify(out.errors)}`);
  };
  bad((p) => { delete p.edgeBps; }, /^edgeBps: missing/);
  bad((p) => { p.edgeBps = NaN; }, /^edgeBps: must be a finite number/);
  bad((p) => { p.edgeBps = '50'; }, /^edgeBps: must be a finite number/);
  bad((p) => { p.edgeBps = Infinity; }, /^edgeBps: must be a finite number/);
  bad((p) => { p.edgeBps = 301; }, /^edgeBps: 301 is outside 10 to 300/);
  bad((p) => { p.sizeScale = 0.05; }, /^sizeScale: 0.05 is outside 0.1 to 1/);
  bad((p) => { p.states.thin.thresholdMult = 0.5; }, /^states\.thin\.thresholdMult: 0.5 is outside 1 to 4/);
  bad((p) => { p.states.volatile.sizeMult = 1.5; }, /^states\.volatile\.sizeMult: 1.5 is outside 0 to 1/);
  bad((p) => { p.states.thin.allowBuys = 'yes'; }, /^states\.thin\.allowBuys: must be a boolean/);
  bad((p) => { delete p.states.thin.allowSells; }, /^states\.thin\.allowSells: missing/);
  bad((p) => { p.foo = 1; }, /^foo: unknown key/);
  bad((p) => { p.states.thin.extra = 1; }, /^states\.thin\.extra: unknown key/);
  bad((p) => { p.states.rare = { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true }; }, /^states\.rare: unknown key/);
  bad((p) => { p.states.manipulated = { thresholdMult: null, sizeMult: 0, allowBuys: false, allowSells: false }; }, /^states\.manipulated: .*never trades/);
  bad((p) => { p.states.unknown = { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true }; }, /^states\.unknown: .*never trades/);
  bad((p) => { p.states.calm.thresholdMult = 1.5; }, /^states\.calm\.thresholdMult: must be 1/);
  bad((p) => { delete p.states.calm.thresholdMult; }, /^states\.calm\.thresholdMult: must be 1/);
  bad((p) => { delete p.states.volatile; }, /^states\.volatile: missing/);
  bad((p) => { delete p.states; }, /^states: must be an object/);
  assert.equal(validateParams(null, r).ok, false);
  assert.equal(validateParams([], r).ok, false);
  assert.equal(validateParams('x', r).ok, false);
  // The ranges handed in are the ones that bind, not the built-in ones.
  const narrow = { ...r, edgeBps: [40, 60] };
  assert.equal(validateParams(withParam(baseline(), 'edgeBps', 70), narrow).ok, false);
  assert.equal(validateParams(withParam(baseline(), 'edgeBps', 70), r).ok, true);
});

test('applyChanges drops unknown and fixed names and wrong kinds', () => {
  const from = baseline();
  const r = ranges();
  const out = applyChanges({
    from, ranges: r, maxStepPct: 25,
    changes: {
      bogus: 1, 'states.calm.thresholdMult': 2, 'states.manipulated.allowBuys': true, 'states.unknown.sizeMult': 1,
      edgeBps: '60', sizeScale: NaN, 'states.thin.allowBuys': 1, 'states.thin.sizeMult': true,
    },
  });
  assert.deepEqual(out.applied, []);
  assert.deepEqual(out.dropped.map((d) => [d.param, d.reason]), [
    ['bogus', 'unknown_param'], ['states.calm.thresholdMult', 'unknown_param'], ['states.manipulated.allowBuys', 'unknown_param'],
    ['states.unknown.sizeMult', 'unknown_param'], ['edgeBps', 'wrong_kind'], ['sizeScale', 'wrong_kind'],
    ['states.thin.allowBuys', 'wrong_kind'], ['states.thin.sizeMult', 'wrong_kind'],
  ]);
  assert.equal(out.dropped[4].value, '60');
  assert.deepEqual(out.params, from);
  assert.notEqual(out.params, from);
});

test('applyChanges clamps a number into its range, then into maxStepPct of its current value', () => {
  const from = baseline();
  const r = ranges();
  // Range only (a step wide enough not to bind): 500 -> 300.
  const wide = applyChanges({ from, ranges: r, maxStepPct: 1000, changes: { edgeBps: 500, trendPct: 1 } });
  assert.deepEqual(wide.applied, [
    { param: 'edgeBps', from: 50, to: 300, clamped: true, clampedFrom: 500 },
    { param: 'trendPct', from: 10, to: 3, clamped: true, clampedFrom: 1 },
  ]);
  assert.equal(wide.params.edgeBps, 300);
  assert.equal(wide.params.trendPct, 3);
  // Step only: 50 +- 25 % = 37.5 .. 62.5, both inside the range.
  const up = applyChanges({ from, ranges: r, maxStepPct: 25, changes: { edgeBps: 100 } });
  assert.deepEqual(up.applied, [{ param: 'edgeBps', from: 50, to: 62.5, clamped: true, clampedFrom: 100 }]);
  const down = applyChanges({ from, ranges: r, maxStepPct: 25, changes: { edgeBps: 12 } });
  assert.deepEqual(down.applied, [{ param: 'edgeBps', from: 50, to: 37.5, clamped: true, clampedFrom: 12 }]);
  // Range first, then step: 500 -> 300 -> 62.5.
  const both = applyChanges({ from, ranges: r, maxStepPct: 25, changes: { edgeBps: 500 } });
  assert.equal(both.applied[0].to, 62.5);
  assert.equal(both.applied[0].clampedFrom, 500);
  // Inside both: applied as asked, no clamp marker.
  const fine = applyChanges({ from, ranges: r, maxStepPct: 25, changes: { edgeBps: 55 } });
  assert.deepEqual(fine.applied, [{ param: 'edgeBps', from: 50, to: 55 }]);
  assert.equal(fine.params.edgeBps, 55);
  // The ranges handed in bind (a narrowed range).
  const narrow = applyChanges({ from, ranges: { ...r, edgeBps: [40, 52] }, maxStepPct: 1000, changes: { edgeBps: 90 } });
  assert.equal(narrow.params.edgeBps, 52);
  // The input is untouched and the result is a valid version.
  assert.equal(from.edgeBps, 50);
  assert.equal(validateParams(both.params, r).ok, true);
});

test('applyChanges steps a state row off zero by a share of its range', () => {
  const r = ranges();
  const zeroed = withParam(baseline(), 'states.thin.sizeMult', 0);
  const out = applyChanges({ from: zeroed, ranges: r, maxStepPct: 25, changes: { 'states.thin.sizeMult': 1 } });
  assert.deepEqual(out.applied, [{ param: 'states.thin.sizeMult', from: 0, to: 0.25, clamped: true, clampedFrom: 1 }]);
});

test('applyChanges sets booleans, ignores the step, and drops a no-op', () => {
  const from = baseline();
  const r = ranges();
  const out = applyChanges({
    from, ranges: r, maxStepPct: 25,
    changes: { 'states.trending_down.allowBuys': true, 'states.thin.allowSells': false, 'states.calm.allowBuys': true, edgeBps: 50, 'states.thin.sizeMult': 0.5 },
  });
  assert.deepEqual(out.applied, [
    { param: 'states.thin.allowSells', from: true, to: false },
    { param: 'states.trending_down.allowBuys', from: false, to: true },
  ].sort((a, b) => PARAMS.findIndex((p) => p.name === a.param) - PARAMS.findIndex((p) => p.name === b.param)));
  assert.deepEqual(out.dropped.map((d) => [d.param, d.reason]).sort(), [
    ['edgeBps', 'no_change'], ['states.calm.allowBuys', 'no_change'], ['states.thin.sizeMult', 'no_change'],
  ]);
  assert.equal(out.params.states.trending_down.allowBuys, true);
  assert.equal(out.params.states.thin.allowSells, false);
  assert.equal(from.states.trending_down.allowBuys, false);
  // A change that clamps back to the current value is a no-op too.
  const stuck = applyChanges({ from: withParam(from, 'edgeBps', 300), ranges: r, maxStepPct: 25, changes: { edgeBps: 400 } });
  assert.deepEqual(stuck.applied, []);
  assert.deepEqual(stuck.dropped.map((d) => [d.param, d.reason]), [['edgeBps', 'no_change']]);
  assert.deepEqual(applyChanges({ from, ranges: r, maxStepPct: 25, changes: {} }), { params: from, applied: [], dropped: [] });
});

test('diffParams lists changed params in PARAMS order', () => {
  const a = baseline();
  assert.deepEqual(diffParams(a, clone(a)), []);
  let b = withParam(a, 'states.volatile.thresholdMult', 3);
  b = withParam(b, 'trendPct', 12);
  b = withParam(b, 'states.thin.allowSells', false);
  b = withParam(b, 'edgeBps', 60);
  assert.deepEqual(diffParams(a, b), [
    { param: 'edgeBps', from: 50, to: 60 },
    { param: 'trendPct', from: 10, to: 12 },
    { param: 'states.volatile.thresholdMult', from: 2, to: 3 },
    { param: 'states.thin.allowSells', from: true, to: false },
  ]);
  assert.deepEqual(diffParams(b, a).map((d) => [d.param, d.from, d.to]), [
    ['edgeBps', 60, 50], ['trendPct', 12, 10], ['states.volatile.thresholdMult', 3, 2], ['states.thin.allowSells', false, true],
  ]);
});

test('switchesSideOn is true only when a side goes from false to true', () => {
  const a = baseline();
  assert.equal(switchesSideOn(a, a), false);
  assert.equal(switchesSideOn(a, withParam(a, 'states.trending_down.allowBuys', true)), true, 'false -> true');
  assert.equal(switchesSideOn(a, withParam(a, 'states.thin.allowSells', false)), false, 'true -> false');
  assert.equal(switchesSideOn(a, withParam(withParam(a, 'edgeBps', 80), 'states.thin.sizeMult', 0.1)), false, 'numbers never count');
  const off = withParam(a, 'states.volatile.allowSells', false);
  assert.equal(switchesSideOn(off, a), true, 'turning a side back on from a learned version');
  assert.equal(switchesSideOn(off, withParam(a, 'states.trending_down.allowBuys', true)), true, 'one on among others');
});

test('strategyOf on the baseline equals stage 1: STATE_TABLE and the engine and classifier values', () => {
  const c = cfg();
  const s = strategyOf(baselineParams(c));
  assert.equal(s.edgeBps, c.engine.edgeBps);
  assert.equal(s.targetTokenPct, c.engine.targetTokenPct);
  assert.equal(s.refHalflifeMin, c.engine.refHalflifeMin);
  assert.equal(s.sizeScale, 1);
  assert.deepEqual(s.classifier, { volHigh: c.intel.volHigh, thinImpactBps: c.intel.thinImpactBps, trendPct: c.intel.trendPct });
  assert.deepEqual(s.table, { ...STATE_TABLE });
  assert.deepEqual(s.table.manipulated, { thresholdMult: null, sizeMult: 0, allowBuys: false, allowSells: false });
  assert.deepEqual(s.table.unknown, { thresholdMult: null, sizeMult: 0, allowBuys: false, allowSells: false });
  assert.deepEqual(Object.keys(s).sort(), ['classifier', 'edgeBps', 'refHalflifeMin', 'sizeScale', 'table', 'targetTokenPct']);
});

test('strategyOf follows a learned version and shares nothing with it', () => {
  let p = withParam(baseline(), 'edgeBps', 80);
  p = withParam(p, 'sizeScale', 0.5);
  p = withParam(p, 'volHigh', 0.05);
  p = withParam(p, 'states.volatile.thresholdMult', 3);
  p = withParam(p, 'states.thin.allowBuys', false);
  const s = strategyOf(p);
  assert.equal(s.edgeBps, 80);
  assert.equal(s.sizeScale, 0.5);
  assert.equal(s.classifier.volHigh, 0.05);
  assert.equal(s.table.volatile.thresholdMult, 3);
  assert.equal(s.table.thin.allowBuys, false);
  assert.equal(s.table.calm.thresholdMult, 1);
  assert.equal(s.table.manipulated.sizeMult, 0);
  s.table.volatile.thresholdMult = 99;
  assert.equal(p.states.volatile.thresholdMult, 3);
});

test('widenings: every number param whose base range does not hold the baseline value, and which range it was', () => {
  assert.deepEqual(widenings(cfg(), baseline()), []);
  assert.deepEqual(widenings(cfg({ EDGE_BPS: '5', TREND_PCT: '40' }), baseline({ EDGE_BPS: '5', TREND_PCT: '40' })), [
    { name: 'edgeBps', value: 5, from: [10, 300], to: [5, 300], narrowed: false },
    { name: 'trendPct', value: 40, from: [3, 30], to: [3, 40], narrowed: false },
  ]);
  const c = cfg({ LEARN_RANGE_EDGE_BPS: '60,100' });
  assert.deepEqual(widenings(c, baseline()), [{ name: 'edgeBps', value: 50, from: [60, 100], to: [50, 100], narrowed: true }]);
  assert.deepEqual(rangesFor(c, baseline()).edgeBps, [50, 100]);
});

test('applyChanges: without maxStepPct a number is only range-clamped; a current value outside its range falls back to the range clamp', () => {
  const from = baseline();
  const r = ranges();
  const free = applyChanges({ from, ranges: r, changes: { edgeBps: 500 } });
  assert.deepEqual(free.applied, [{ param: 'edgeBps', from: 50, to: 300, clamped: true, clampedFrom: 500 }]);
  // cur 50 is outside [100, 200]; the step window [37.5, 62.5] misses the range, so only the range binds.
  const out = applyChanges({ from, ranges: { ...r, edgeBps: [100, 200] }, maxStepPct: 25, changes: { edgeBps: 90 } });
  assert.deepEqual(out.applied, [{ param: 'edgeBps', from: 50, to: 100, clamped: true, clampedFrom: 90 }]);
});
