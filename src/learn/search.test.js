'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { searchCandidates } = require('./search');
const { loadConfig } = require('../config');
const {
  PARAMS, baselineParams, rangesFor, getParam, diffParams, validateParams,
} = require('../strategy/params');

const config = loadConfig({ MONGODB_URI: 'mongodb://x', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5', MAX_TRADE_PCT: '3' });
const active = baselineParams(config);
const ranges = rangesFor(config, active);
const BOOLEANS = new Set(PARAMS.filter((p) => p.kind === 'boolean').map((p) => p.name));

const run = (over = {}) => searchCandidates({ active, ranges, maxStepPct: 25, size: 24, seed: 'c1', ...over });

test('returns `size` distinct candidates with 1 to 3 changes each', () => {
  const out = run();
  assert.equal(out.length, 24);
  assert.deepEqual(out.map((c) => c.id), Array.from({ length: 24 }, (_, i) => `s${i + 1}`));
  const seen = new Set();
  for (const c of out) {
    assert.equal(c.source, 'search');
    const n = Object.keys(c.changes).length;
    assert.ok(n >= 1 && n <= 3, `${c.id} moves ${n} params`);
    const key = JSON.stringify(Object.entries(c.changes).sort());
    assert.ok(!seen.has(key), `${c.id} duplicates an earlier candidate`);
    seen.add(key);
  }
});

test('every change is a number inside its range and inside the step bound; booleans never move', () => {
  for (const c of run({ size: 60, seed: 'wide' })) {
    assert.deepEqual(c.dropped, []);
    assert.equal(c.applied.length, Object.keys(c.changes).length);
    for (const a of c.applied) {
      assert.ok(!BOOLEANS.has(a.param), `${a.param} is a boolean`);
      assert.notEqual(a.param, 'states.calm.thresholdMult');
      assert.equal(typeof a.to, 'number');
      const [min, max] = ranges[a.param];
      assert.ok(a.to >= min - 1e-9 && a.to <= max + 1e-9, `${a.param}=${a.to} outside [${min}, ${max}]`);
      assert.ok(Math.abs(a.to - a.from) <= Math.abs(a.from) * 0.25 + 1e-9, `${a.param} moved ${a.from} -> ${a.to}`);
      assert.equal(a.from, getParam(active, a.param));
      assert.equal(c.changes[a.param], a.to);
      assert.equal(getParam(c.params, a.param), a.to);
    }
  }
});

test('candidate params are the active version with only the changes applied, and validate', () => {
  for (const c of run()) {
    assert.deepEqual(validateParams(c.params, ranges), { ok: true, errors: [] });
    assert.deepEqual(diffParams(active, c.params).map((d) => d.param).sort(), Object.keys(c.changes).sort());
  }
});

test('the step bound is honoured when it is tight', () => {
  for (const c of run({ maxStepPct: 1, size: 30 })) {
    for (const a of c.applied) assert.ok(Math.abs(a.to - a.from) <= Math.abs(a.from) * 0.01 + 1e-9, `${a.param}: ${a.from} -> ${a.to}`);
  }
});

test('the same seed gives the same candidates; a different seed gives different ones', () => {
  assert.deepEqual(run({ seed: 'cycle-7' }), run({ seed: 'cycle-7' }));
  assert.notDeepEqual(run({ seed: 'cycle-7' }).map((c) => c.changes), run({ seed: 'cycle-8' }).map((c) => c.changes));
});

test('the active params are not mutated', () => {
  const before = JSON.stringify(active);
  run();
  assert.equal(JSON.stringify(active), before);
});

test('across many candidates the search reaches every number param family', () => {
  const touched = new Set();
  for (const c of run({ size: 200, seed: 'coverage' })) for (const p of Object.keys(c.changes)) touched.add(p);
  for (const p of ['edgeBps', 'refHalflifeMin', 'targetTokenPct', 'sizeScale', 'volHigh', 'thinImpactBps', 'trendPct', 'states.volatile.thresholdMult', 'states.calm.sizeMult']) {
    assert.ok(touched.has(p), `${p} never searched`);
  }
});
