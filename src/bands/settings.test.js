'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TICK_SPACING, EDGE_TICK, LP_STAGES, lpStageName, poolCheck, settingsView } = require('./settings');
const { limitBounds } = require('../risk/limits');
const { liveConfig } = require('../../test/helpers/liveWorld');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');

const ZERO = '0x0000000000000000000000000000000000000000';

test('the constants of spec §A3.1 and the LP stages (docs 1480-1486)', () => {
  assert.equal(TICK_SPACING, 200);
  assert.equal(EDGE_TICK, 887200);
  assert.deepEqual(LP_STAGES, ['Below', 'Crossed', 'Graduated', 'LpCrossed', 'LpActive']);
  assert.equal(lpStageName(4), 'LpActive');
  assert.equal(lpStageName(9), null);
});

test('poolCheck: bands are off on a pool whose spacing is not 200, that is sealed, or that names a policy (spec §A2)', () => {
  const pool = poolInfoFixture();
  const read = { liquiditySealed: false, liquidityPolicy: ZERO };
  assert.deepEqual(poolCheck(read, pool), { ok: true, why: null });
  assert.deepEqual(poolCheck(null, pool), { ok: true, why: null });
  assert.deepEqual(poolCheck(read, poolInfoFixture({ key: { ...pool.key, tickSpacing: 60 } })), { ok: false, why: 'pool_tick_spacing' });
  assert.deepEqual(poolCheck({ ...read, liquiditySealed: true }, pool), { ok: false, why: 'pool_sealed' });
  assert.deepEqual(poolCheck({ ...read, liquidityPolicy: '0x00000000000000000000000000000000000000aa' }, pool), { ok: false, why: 'pool_policy' });
});

test('settingsView is the API\'s settings object (spec §A10.1)', () => {
  const c = liveConfig({ BANDS_MAX_PCT: '40' });
  assert.deepEqual(settingsView(c, { bandsMaxPct: 25 }), {
    count: 3, sides: 'both', widthSpacings: 1, gapSpacings: 2, guardSpacings: 1, behindGuardSpacings: 1,
    recentreSpacings: 2, minRecentreSec: 300, paperLatencySec: 3, maxPct: 25, maxPctCeiling: 60,
  });
});

test('bandsMaxPct is a runtime limit: lower is more careful, its ceiling is BANDS_MAX_PCT_CEILING', () => {
  const b = limitBounds(liveConfig({ BANDS_MAX_PCT: '40' })).bandsMaxPct;
  assert.deepEqual(b, { moreCareful: 'lower', ceiling: 60, env: 'BANDS_MAX_PCT_CEILING', whole: false });
});

test('liveConfig keeps the stage 1/2 agent tests free of bands unless a test opts in (Plan ruling 3)', () => {
  assert.equal(liveConfig().limits.bandsMaxPct, 0);
  assert.equal(liveConfig({ BANDS_MAX_PCT: '40' }).limits.bandsMaxPct, 40);
});
