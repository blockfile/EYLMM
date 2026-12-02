'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('./state');

const NOW = Date.UTC(2026, 11, 3, 12);
const later = (ms) => new Date(NOW + ms);

test('statuses and the moves between them', () => {
  assert.deepEqual([...S.COUNTED], ['pending_mint', 'live', 'pending_burn', 'unknown']);
  assert.deepEqual([...S.IN_POOL], ['live', 'pending_burn']);
  assert.equal(S.canMoveBand('pending_mint', 'live'), true);
  assert.equal(S.canMoveBand('live', 'pending_burn'), true);
  assert.equal(S.canMoveBand('pending_burn', 'live'), true, 'a reverted burn');
  assert.equal(S.canMoveBand('removed', 'live'), false);
  assert.equal(S.canMoveBand('failed', 'live'), false);
});

test('bandsStateOf supplies the defaults for a stage 2 state document; bands are on unless switched off', () => {
  assert.deepEqual(S.bandsStateOf({ switches: { swaps: false } }), { on: true, hold: null, removeDue: null, ladder: null, lastPostAt: null, removedAt: null, unvaluedSince: null, summary: null });
  assert.equal(S.bandsStateOf({ switches: { bands: false } }).on, false);
  assert.equal(S.bandsStateOf(null).on, true);
  assert.deepEqual(S.bandsStateOf({ bands: { hold: { reason: 'self_cross' } } }).hold, { reason: 'self_cross' });
});

test('band mode (spec §A2): paper, or off with a why', () => {
  const ok = { ok: true, why: null };
  assert.deepEqual(S.bandModeOf({ state: {}, swapMode: 'paper', poolCheck: ok }), { mode: 'paper', why: null });
  assert.deepEqual(S.bandModeOf({ state: {}, swapMode: 'live', poolCheck: ok }), { mode: 'off', why: 'live_swaps' });
  assert.deepEqual(S.bandModeOf({ state: { switches: { bands: false } }, swapMode: 'paper', poolCheck: ok }), { mode: 'off', why: 'bands_off' });
  assert.deepEqual(S.bandModeOf({ state: { bands: { hold: { reason: 'self_cross' } } }, swapMode: 'paper', poolCheck: ok }), { mode: 'off', why: 'hold' });
  assert.deepEqual(S.bandModeOf({ state: {}, swapMode: 'paper', poolCheck: { ok: false, why: 'pool_sealed' } }), { mode: 'off', why: 'pool_sealed' });
});

test('removal triggers (spec §A9), in order; stale data is not one', () => {
  const paper = { mode: 'paper', why: null };
  const t = (state, o = {}) => S.removalTrigger({ state, band: paper, limits: { bandsMaxPct: 40 }, effective: { state: 'calm' }, nowMs: NOW, ...o });
  assert.equal(t({}), null);
  assert.equal(t({}, { effective: null }), null, 'no read: a hold, never a removal');
  assert.deepEqual(t({ bands: { removeDue: { reason: 'operator_pause', returnCapital: false } } }), { reason: 'operator_pause', returnCapital: false });
  assert.deepEqual(t({ kill: { reason: 'x' } }), { reason: 'kill', returnCapital: false });
  assert.deepEqual(t({ pauses: { daily_loss: { until: later(1000) } } }), { reason: 'daily_loss', returnCapital: false });
  assert.equal(t({ pauses: { daily_loss: { until: later(-1000) } } }), null, 'a pause that has ended');
  assert.deepEqual(t({ pauses: { limits_corrupt: { until: null } } }), { reason: 'limits_corrupt', returnCapital: false });
  assert.deepEqual(t({}, { effective: { state: 'manipulated' } }), { reason: 'state_manipulated', returnCapital: false });
  assert.deepEqual(t({}, { effective: { state: 'unknown' } }), { reason: 'state_unknown', returnCapital: false });
  assert.equal(t({ bands: { unvaluedSince: new Date(NOW - 599_999) } }), null);
  assert.deepEqual(t({ bands: { unvaluedSince: new Date(NOW - 600_000) } }), { reason: 'book_unvalued', returnCapital: false });
  assert.deepEqual(t({}, { band: { mode: 'off', why: 'bands_off' } }), { reason: 'bands_off', returnCapital: true });
  assert.deepEqual(t({ bands: { hold: { reason: 'bands_remove_all' } } }, { band: { mode: 'off', why: 'hold' } }), { reason: 'bands_remove_all', returnCapital: false });
  assert.deepEqual(t({}, { band: { mode: 'off', why: 'pool_policy' } }), { reason: 'pool_policy', returnCapital: false });
  assert.deepEqual(t({}, { limits: { bandsMaxPct: 0 } }), { reason: 'max_pct_zero', returnCapital: true });
});

test('holds (spec §A9) keep the bands and stop placements', () => {
  const h = (state, o = {}) => S.bandHolds({ state, nowMs: NOW, effective: { state: 'calm', suggest: { pause_minutes: 0 } }, hasValuation: true, unvalued: false, tradePending: false, ...o });
  assert.deepEqual(h({}), []);
  assert.deepEqual(h({ pauses: { operator: { until: null } } }), ['pause_operator']);
  assert.deepEqual(h({ pauses: { barred: { until: later(1) } } }), ['pause_barred']);
  assert.deepEqual(h({}, { effective: { state: 'calm', suggest: { pause_minutes: 5 } } }), ['claude_pause']);
  assert.deepEqual(h({ strategy: { rollbackDue: { reason: 'x' } } }), ['rollback_due']);
  assert.deepEqual(h({}, { hasValuation: false }), ['no_read']);
  assert.deepEqual(h({}, { unvalued: true }), ['book_unvalued']);
  assert.deepEqual(h({}, { tradePending: true }), ['trade_pending']);
});

test('a stored bands.on cannot override the switch; a removal check survives a malformed hold and a missing band', () => {
  assert.equal(S.bandsStateOf({ switches: { bands: false }, bands: { on: true } }).on, false);
  assert.equal(S.removalTrigger({ state: { bands: { hold: {} } }, band: { mode: 'off', why: 'hold' }, limits: {}, effective: null, nowMs: NOW }).reason, 'hold');
  assert.equal(S.removalTrigger({ state: {}, limits: {}, effective: null, nowMs: NOW }), null);
});
