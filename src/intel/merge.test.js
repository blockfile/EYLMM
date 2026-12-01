'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { STATE_ORDER, NEUTRAL_SUGGEST, clampSuggest, mergeStates } = require('./merge');

const IC = { minConfidence: 0.5, everyMin: 10 };
const NOW = Date.UTC(2026, 11, 1, 12, 0);
const read = (parsed, { id = 7, ageMin = 1 } = {}) => ({ id, at: new Date(NOW - ageMin * 60000), parsed });
const claude = (o = {}) => ({ state: 'calm', confidence: 0.8, reasons: ['flow is two-way'], risk_flags: [], suggest: { ...NEUTRAL_SUGGEST }, ...o });
const rules = (state, reasons = [`rules say ${state}`]) => ({ state, reasons });

test('the order runs from most to least careful', () => {
  assert.deepEqual([...STATE_ORDER], ['manipulated', 'unknown', 'volatile', 'thin', 'trending_down', 'trending_up', 'calm']);
  assert.ok(Object.isFrozen(STATE_ORDER));
});

test('clampSuggest holds every field inside its clamp', () => {
  assert.deepEqual(clampSuggest({ threshold_mult: 0.2, size_mult: 4, allow_buys: true, allow_sells: false, pause_minutes: 500 }),
    { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: false, pause_minutes: 120 });
  assert.deepEqual(clampSuggest({ threshold_mult: 9, size_mult: -1, pause_minutes: -5 }),
    { threshold_mult: 3, size_mult: 0, allow_buys: true, allow_sells: true, pause_minutes: 0 });
});

test('clampSuggest fills missing or malformed fields with the neutral values', () => {
  assert.deepEqual(clampSuggest(undefined), { ...NEUTRAL_SUGGEST });
  assert.deepEqual(clampSuggest({ threshold_mult: 'x', size_mult: NaN, allow_buys: 'no', pause_minutes: Infinity }), { ...NEUTRAL_SUGGEST });
});

test('with no read the rules decide and the suggest is neutral', () => {
  const e = mergeStates({ rules: rules('thin'), intel: null, nowMs: NOW, intelConfig: IC });
  assert.deepEqual(e, { state: 'thin', source: 'rules', reasons: ['rules say thin'], suggest: { ...NEUTRAL_SUGGEST }, intelId: null });
});

test('a more careful Claude wins the state, and its suggest is clamped', () => {
  const e = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'volatile', suggest: { threshold_mult: 5, size_mult: 0.5, allow_buys: false, allow_sells: true, pause_minutes: 10 } })), nowMs: NOW, intelConfig: IC });
  assert.equal(e.state, 'volatile');
  assert.equal(e.source, 'claude');
  assert.equal(e.intelId, 7);
  assert.deepEqual(e.suggest, { threshold_mult: 3, size_mult: 0.5, allow_buys: false, allow_sells: true, pause_minutes: 10 });
  assert.deepEqual(e.reasons, ['rules say calm', 'claude: flow is two-way']);
});

test('a less careful Claude cannot lift the rules state, but its careful suggest still applies', () => {
  const e = mergeStates({ rules: rules('trending_down'), intel: read(claude({ state: 'calm', suggest: { ...NEUTRAL_SUGGEST, size_mult: 0.25 } })), nowMs: NOW, intelConfig: IC });
  assert.equal(e.state, 'trending_down');
  assert.equal(e.source, 'rules');
  assert.equal(e.suggest.size_mult, 0.25);
});

test('a read below the confidence floor is ignored', () => {
  const e = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'manipulated', confidence: 0.49 })), nowMs: NOW, intelConfig: IC });
  assert.equal(e.state, 'calm');
  assert.equal(e.intelId, null);
  assert.deepEqual(e.suggest, { ...NEUTRAL_SUGGEST });
});

test('a read counts up to exactly 2 x everyMin old, and not a millisecond after', () => {
  const at20 = { id: 1, at: new Date(NOW - 20 * 60000), parsed: claude({ state: 'thin' }) };
  assert.equal(mergeStates({ rules: rules('calm'), intel: at20, nowMs: NOW, intelConfig: IC }).state, 'thin');
  assert.equal(mergeStates({ rules: rules('calm'), intel: at20, nowMs: NOW + 1, intelConfig: IC }).state, 'calm');
});

test('a failed read (parsed null) falls back to the rules', () => {
  const failed = { id: 3, at: new Date(NOW), parsed: null, error: 'timeout' };
  const e = mergeStates({ rules: rules('calm'), intel: failed, nowMs: NOW, intelConfig: IC });
  assert.equal(e.state, 'calm');
  assert.equal(e.source, 'rules');
});

test('an unrecognised state from either side is treated as unknown', () => {
  assert.equal(mergeStates({ rules: rules('sideways'), intel: null, nowMs: NOW, intelConfig: IC }).state, 'unknown');
  assert.equal(mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'sideways' })), nowMs: NOW, intelConfig: IC }).state, 'unknown');
});
