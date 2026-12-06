'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { NEUTRAL_SUGGEST, clampSuggest, mergeStates } = require('./merge');

const IC = { minConfidence: 0.5, everyMin: 10 };
const NOW = Date.UTC(2026, 11, 1, 12, 0);
const read = (parsed, { id = 7, ageMin = 1 } = {}) => ({ id, at: new Date(NOW - ageMin * 60000), parsed });
const claude = (o = {}) => ({ state: 'calm', confidence: 0.8, reasons: ['flow is two-way'], risk_flags: [], suggest: { ...NEUTRAL_SUGGEST }, ...o });
const rules = (state, reasons = [`rules say ${state}`]) => ({ state, reasons });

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

test('a confidence above 1 or Infinity is ignored: the rules decide', () => {
  for (const confidence of [1.5, Infinity]) {
    const e = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'thin', confidence })), nowMs: NOW, intelConfig: IC });
    assert.equal(e.state, 'calm');
    assert.equal(e.source, 'rules');
  }
  assert.equal(mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'thin', confidence: 1 })), nowMs: NOW, intelConfig: IC }).source, 'claude');
});

test('a NaN or string confidence is ignored', () => {
  for (const confidence of [NaN, '0.9']) {
    const e = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'thin', confidence })), nowMs: NOW, intelConfig: IC });
    assert.equal(e.source, 'rules');
  }
});

test('reasons that are not an array of strings add nothing and never throw', () => {
  const e = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'thin', reasons: 'abc' })), nowMs: NOW, intelConfig: IC });
  assert.deepEqual(e.reasons, ['rules say calm']);
  const e5 = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'thin', reasons: 5 })), nowMs: NOW, intelConfig: IC });
  assert.deepEqual(e5.reasons, ['rules say calm']);
  const mixed = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'thin', reasons: ['ok', 3, null] })), nowMs: NOW, intelConfig: IC });
  assert.deepEqual(mixed.reasons, ['rules say calm', 'claude: ok']);
});

test('a read dated more than a minute ahead does not count; 30 s ahead does', () => {
  const ahead = (ms) => ({ id: 1, at: new Date(NOW + ms), parsed: claude({ state: 'thin' }) });
  assert.equal(mergeStates({ rules: rules('calm'), intel: ahead(24 * 3600000), nowMs: NOW, intelConfig: IC }).source, 'rules');
  assert.equal(mergeStates({ rules: rules('calm'), intel: ahead(30000), nowMs: NOW, intelConfig: IC }).source, 'claude');
});

test('an unparsable read date is ignored', () => {
  const e = mergeStates({ rules: rules('calm'), intel: { id: 1, at: 'not a date', parsed: claude({ state: 'thin' }) }, nowMs: NOW, intelConfig: IC });
  assert.equal(e.source, 'rules');
});

test('a suggest with extra fields keeps only the five', () => {
  const e = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'thin', suggest: { ...NEUTRAL_SUGGEST, size_mult: 0.5, extra: 1, wallet: '0x1' } })), nowMs: NOW, intelConfig: IC });
  assert.deepEqual(Object.keys(e.suggest).sort(), ['allow_buys', 'allow_sells', 'pause_minutes', 'size_mult', 'threshold_mult']);
  assert.equal(e.suggest.size_mult, 0.5);
});

test('state __proto__ normalises to unknown', () => {
  assert.equal(mergeStates({ rules: rules('__proto__'), intel: null, nowMs: NOW, intelConfig: IC }).state, 'unknown');
  assert.equal(mergeStates({ rules: rules('calm'), intel: read(claude({ state: '__proto__' })), nowMs: NOW, intelConfig: IC }).state, 'unknown');
});

test('rules with no reasons give an empty list plus Claude\'s', () => {
  assert.deepEqual(mergeStates({ rules: { state: 'calm' }, intel: null, nowMs: NOW, intelConfig: IC }).reasons, []);
  const e = mergeStates({ rules: { state: 'calm' }, intel: read(claude({ state: 'thin' })), nowMs: NOW, intelConfig: IC });
  assert.deepEqual(e.reasons, ['claude: flow is two-way']);
});

// INTEL_CAN_HALT and INTEL_MAX_PAUSE_MIN (2026-12-06): Claude advising without stopping the bot.
test('INTEL_CAN_HALT false: a manipulated read trades as volatile, with no pause and no side switched off; its sizing still applies', () => {
  const advise = { ...IC, canHalt: false, maxPauseMin: 120 };
  const suggest = { threshold_mult: 2, size_mult: 0.5, allow_buys: false, allow_sells: true, pause_minutes: 15 };
  for (const state of ['manipulated', 'unknown']) {
    const e = mergeStates({ rules: rules('calm'), intel: read(claude({ state, suggest })), nowMs: NOW, intelConfig: advise });
    assert.equal(e.state, 'volatile', state);
    assert.equal(e.source, 'claude');
    assert.deepEqual(e.suggest, { threshold_mult: 2, size_mult: 0.5, allow_buys: true, allow_sells: true, pause_minutes: 0 });
  }
  const sells = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'calm', suggest: { ...suggest, allow_sells: false } })), nowMs: NOW, intelConfig: advise });
  assert.deepEqual([sells.suggest.allow_buys, sells.suggest.allow_sells], [true, true]);
});

test('INTEL_CAN_HALT false never lifts the rules\' own stops, nor a careful Claude state below them', () => {
  const advise = { ...IC, canHalt: false };
  for (const state of ['manipulated', 'unknown']) {
    const e = mergeStates({ rules: rules(state), intel: read(claude({ state: 'calm' })), nowMs: NOW, intelConfig: advise });
    assert.deepEqual([e.state, e.source], [state, 'rules']);
  }
  assert.equal(mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'thin' })), nowMs: NOW, intelConfig: advise }).state, 'thin');
  assert.equal(mergeStates({ rules: rules('volatile'), intel: read(claude({ state: 'manipulated' })), nowMs: NOW, intelConfig: advise }).source, 'rules');
});

test('INTEL_MAX_PAUSE_MIN caps the pause Claude asks for; left out, it is the 120 min clamp as before', () => {
  const ask = (pause_minutes, intelConfig) => mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'manipulated', suggest: { ...NEUTRAL_SUGGEST, pause_minutes } })), nowMs: NOW, intelConfig }).suggest.pause_minutes;
  assert.equal(ask(15, { ...IC, maxPauseMin: 5 }), 5);
  assert.equal(ask(3, { ...IC, maxPauseMin: 5 }), 3);
  assert.equal(ask(15, { ...IC, maxPauseMin: 0 }), 0);
  assert.equal(ask(500, IC), 120);
  assert.equal(mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'manipulated' })), nowMs: NOW, intelConfig: { ...IC, maxPauseMin: 5 } }).state, 'manipulated', 'a capped pause still lets it halt by state');
});

// INTEL_CAN_SHRINK (2026-12-06): Claude's size_mult left out of the sizing.
test('INTEL_CAN_SHRINK false: Claude\'s size_mult is 1; its state, threshold and the other switches are as before', () => {
  const suggest = { threshold_mult: 2, size_mult: 0.4, allow_buys: false, allow_sells: true, pause_minutes: 15 };
  const e = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'volatile', suggest })), nowMs: NOW, intelConfig: { ...IC, canShrink: false } });
  assert.deepEqual([e.state, e.source], ['volatile', 'claude']);
  assert.deepEqual(e.suggest, { threshold_mult: 2, size_mult: 1, allow_buys: false, allow_sells: true, pause_minutes: 15 });
  const both = mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'manipulated', suggest })), nowMs: NOW, intelConfig: { ...IC, canShrink: false, canHalt: false } });
  assert.deepEqual([both.state, both.suggest], ['volatile', { threshold_mult: 2, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }]);
  for (const intelConfig of [IC, { ...IC, canShrink: true }]) {
    assert.equal(mergeStates({ rules: rules('calm'), intel: read(claude({ state: 'calm', suggest })), nowMs: NOW, intelConfig }).suggest.size_mult, 0.4, 'left out or true: as before');
  }
});
