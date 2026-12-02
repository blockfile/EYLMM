'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { INTEL_SCHEMA, validateIntel, boundIntel } = require('./schema');

const good = () => ({
  state: 'thin', confidence: 0.7, reasons: ['1x impact is 140 bps'], risk_flags: ['liquidity_withdrawn'],
  suggest: { threshold_mult: 1.5, size_mult: 0.5, allow_buys: true, allow_sells: true, pause_minutes: 0 },
});

test('INTEL_SCHEMA is the spec 4 output, closed, with no unsupported keywords', () => {
  assert.equal(INTEL_SCHEMA.type, 'object');
  assert.deepEqual(INTEL_SCHEMA.required, ['state', 'confidence', 'reasons', 'risk_flags', 'suggest']);
  assert.equal(INTEL_SCHEMA.additionalProperties, false);
  assert.deepEqual(INTEL_SCHEMA.properties.state.enum, ['calm', 'trending_up', 'trending_down', 'volatile', 'thin', 'manipulated', 'unknown']);
  assert.equal(INTEL_SCHEMA.properties.suggest.additionalProperties, false);
  assert.deepEqual(INTEL_SCHEMA.properties.suggest.required, ['threshold_mult', 'size_mult', 'allow_buys', 'allow_sells', 'pause_minutes']);
  const text = JSON.stringify(INTEL_SCHEMA);
  for (const k of ['minimum', 'maximum', 'minLength', 'maxLength', 'minItems', 'maxItems', 'multipleOf']) assert.ok(!text.includes(`"${k}"`), k);
});

test('a valid read passes', () => {
  assert.deepEqual(validateIntel(good()), { ok: true, errors: [] });
});

test('a missing or unexpected top-level field fails', () => {
  const { reasons, ...rest } = good();
  assert.deepEqual(validateIntel(rest).errors, ['missing reasons']);
  assert.deepEqual(validateIntel({ ...good(), trade: 'buy' }).errors, ['unexpected trade']);
});

test('a wrong state, an out-of-range confidence or a non-string reason fails', () => {
  assert.match(validateIntel({ ...good(), state: 'sideways' }).errors[0], /^state/);
  assert.match(validateIntel({ ...good(), confidence: 1.5 }).errors[0], /^confidence/);
  assert.match(validateIntel({ ...good(), confidence: NaN }).errors[0], /^confidence/);
  assert.match(validateIntel({ ...good(), reasons: ['ok', 3] }).errors[0], /^reasons/);
});

test('reasons and risk_flags must be arrays of strings, not a string, object or array with non-strings', () => {
  for (const k of ['reasons', 'risk_flags']) {
    for (const bad of ['quiet market', { 0: 'x' }, null, 5, [null], [['nested']], [{ a: 1 }]]) {
      const r = validateIntel({ ...good(), [k]: bad });
      assert.equal(r.ok, false, `${k} = ${JSON.stringify(bad)}`);
      assert.equal(r.errors[0], `${k}: not an array of strings`);
    }
    assert.equal(validateIntel({ ...good(), [k]: [] }).ok, true);
  }
});

test('a malformed suggest fails field by field', () => {
  const r = validateIntel({ ...good(), suggest: { threshold_mult: '2', size_mult: 1, allow_buys: 1, allow_sells: true, extra: 0 } });
  assert.equal(r.ok, false);
  assert.deepEqual(r.errors, ['suggest.threshold_mult: not a number', 'suggest.allow_buys: not a boolean', 'missing suggest.pause_minutes', 'unexpected suggest.extra']);
});

test('a non-object reply fails', () => {
  for (const x of [null, 'calm', 3, ['calm']]) assert.equal(validateIntel(x).ok, false);
});

test('boundIntel cuts reasons to 5, risk_flags to 10 and each string to 300 characters', () => {
  const g = { ...good(), reasons: Array.from({ length: 7 }, (_, i) => (i === 0 ? 'x'.repeat(5000) : `r${i}`)), risk_flags: Array.from({ length: 12 }, (_, i) => `f${i}`) };
  const b = boundIntel(g);
  assert.equal(b.reasons.length, 5);
  assert.ok(b.reasons.every((r) => r.length <= 300));
  assert.equal(b.risk_flags.length, 10);
  assert.equal(b.state, g.state);
  assert.equal(g.reasons.length, 7, 'the input is not mutated');
});
