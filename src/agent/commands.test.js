'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyCommands, validateCommand, planCommand, modeOf, fundingLive, applyRollback, emitLearning } = require('./commands');
const { limitBounds, clampLimits } = require('../risk/limits');
const { insertCommand, listCommands, pendingCommands, finishCommand } = require('../db/commands');
const { ensureBaseline } = require('../strategy/versions');
const { baselineParams, withParam } = require('../strategy/params');
const { getState, patchState } = require('../db/state');
const { savePortfolio } = require('../db/portfolio');
const { insertTrade } = require('../db/trades');
const { createSendsRepo } = require('../db/sends');
const { newPortfolio } = require('../exec/portfolio');
const { eventsAfter } = require('../db/events');
const { strategyContext } = require('./strategyCommands');
const { spyDb, dbWithMethods, dbOverriding } = require('../../test/helpers/dbProxy');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const DAY = 86_400_000;
const seedRow = (mode) => savePortfolio(db, mode, newPortfolio({ startQuoteRaw: 0n, day: '2026-12-01' }));
let mongo;
let db;
// startMongo builds every index once; each test starts from empty collections (clearDatabase,
// which drops no tables: see test/helpers/mongo.js).
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

async function run(config, ...commands) {
  await getState(db, config);
  for (const [type, body] of commands) await insertCommand(db, { type, body, by: 'ab12cd34' });
  return applyCommands({ db, config, nowMs: NOW });
}

// ---- validateCommand (pure; the server uses it too) ----

test('validateCommand checks body shapes', () => {
  const config = liveConfig();
  assert.deepEqual(validateCommand('pause', { reason: '  maintenance ' }, config), { ok: true, body: { reason: 'maintenance' } });
  assert.equal(validateCommand('pause', {}, config).code, 'bad_request');
  assert.equal(validateCommand('pause', { reason: 'x'.repeat(201) }, config).code, 'bad_request');
  assert.equal(validateCommand('kill', { reason: 'x', extra: 1 }, config).code, 'bad_request');
  assert.deepEqual(validateCommand('resume', {}, config), { ok: true, body: {} });
  assert.deepEqual(validateCommand('resume', { confirm: 'resume-after-kill' }, config), { ok: true, body: { confirm: 'resume-after-kill' } });
  assert.equal(validateCommand('resume', { confirm: 'yes' }, config).code, 'bad_request');
  assert.equal(validateCommand('live', {}, config).code, 'bad_request');
  assert.equal(validateCommand('live', { swaps: 'true' }, config).code, 'bad_request');
  assert.equal(validateCommand('limits', [], config).code, 'bad_request');
  assert.equal(validateCommand('nonsense', {}, config).code, 'bad_request');
});

test('validateCommand: the environment caps the live switches, intel and funding', () => {
  const off = liveConfig();
  const r = validateCommand('live', { swaps: true }, off);
  assert.deepEqual([r.status, r.code], [409, 'not_allowed_by_env']);
  assert.equal(validateCommand('live', { funding: true }, off).code, 'not_allowed_by_env');
  assert.deepEqual(validateCommand('live', { swaps: false, funding: false }, off), { ok: true, body: { swaps: false, funding: false } });
  assert.equal(validateCommand('intel_run', {}, off).code, 'not_allowed_by_env');
  assert.equal(validateCommand('funding_run', {}, off).code, 'not_allowed_by_env');
  const on = liveConfig({ LIVE_SWAPS_ALLOWED: 'true', ANTHROPIC_API_KEY: 'k' });
  assert.equal(validateCommand('live', { swaps: true }, on).ok, true);
  assert.equal(validateCommand('intel_run', {}, on).ok, true);
});

test('validateCommand: limits move freely toward careful and up to the ceiling the other way', () => {
  const config = liveConfig({ HARD_MAX_TRADE_PCT: '8', MAX_TRADE_QUOTE: '250' });
  assert.deepEqual(validateCommand('limits', { maxTradePct: 1, maxImpactBps: 0 }, config), { ok: true, body: { maxTradePct: 1, maxImpactBps: 0 } });
  assert.deepEqual(validateCommand('limits', { maxTradePct: 8 }, config), { ok: true, body: { maxTradePct: 8 } });
  assert.deepEqual(validateCommand('limits', { maxTradePct: 8.5 }, config), {
    ok: false, status: 422, code: 'above_ceiling', message: 'maxTradePct 8.5 is above its ceiling 8 (HARD_MAX_TRADE_PCT)', limit: 'maxTradePct', ceiling: 8,
  });
  // No HARD_ ceiling: the env value is the ceiling.
  assert.equal(validateCommand('limits', { maxWindowMoveBps: 301 }, config).ceiling, 300);
  assert.equal(validateCommand('limits', { maxTradesPerHour: 21 }, config).message, 'maxTradesPerHour 21 is above its ceiling 20 (MAX_TRADES_PER_HOUR)');
  assert.equal(validateCommand('limits', { maxTradeQuote: 300 }, config).code, 'above_ceiling');
  assert.equal(validateCommand('limits', { maxTradeQuote: null }, config).code, 'above_ceiling', 'no cap is less careful than 250');
  assert.deepEqual(validateCommand('limits', { maxTradeQuote: null }, liveConfig()), { ok: true, body: { maxTradeQuote: null } });
  // The gaps are more careful when larger; oppositeSideGapSec never under 600.
  assert.deepEqual(validateCommand('limits', { oppositeSideGapSec: 900, minTradeGapSec: 120 }, config), { ok: true, body: { oppositeSideGapSec: 900, minTradeGapSec: 120 } });
  assert.deepEqual(validateCommand('limits', { oppositeSideGapSec: 599 }, config), {
    ok: false, status: 422, code: 'below_floor', message: 'oppositeSideGapSec 599 is below its floor 600 (OPPOSITE_SIDE_GAP_SEC)', limit: 'oppositeSideGapSec', floor: 600,
  });
  assert.equal(validateCommand('limits', { minTradeGapSec: 30 }, config).code, 'below_floor');
  assert.equal(validateCommand('limits', { minTradeGapSec: 61.5 }, config).code, 'bad_request');
  assert.equal(validateCommand('limits', { maxTradePct: -1 }, config).code, 'bad_request');
  assert.equal(validateCommand('limits', { maxTradePct: '5' }, config).code, 'bad_request');
  assert.equal(validateCommand('limits', { madeUp: 1 }, config).code, 'bad_request');
  assert.deepEqual(Object.keys(limitBounds(config)).sort(), Object.keys(config.limits).sort());
});

test('clampLimits re-clamps stored limits to the environment: ceilings, floors, missing keys; a corrupt one is left as it is', () => {
  const config = liveConfig({ HARD_MAX_TRADE_PCT: '6', OPPOSITE_SIDE_GAP_SEC: '900', MAX_TRADE_QUOTE: '50' });
  const stored = { ...config.limits, maxTradePct: 9, oppositeSideGapSec: 600, minTradeGapSec: 120, maxTradeQuote: null, maxImpactBps: 'lots', legacy: 1 };
  delete stored.maxDrawdownPct;
  const { limits, changes, corrupt } = clampLimits(stored, config);
  assert.equal(limits.maxTradePct, 6, 'above the lowered HARD_MAX_TRADE_PCT: its ceiling');
  assert.equal(limits.oppositeSideGapSec, 900, 'below its raised floor: the floor');
  assert.equal(limits.minTradeGapSec, 120, 'more careful than the floor: kept');
  assert.equal(limits.maxTradeQuote, 50, 'no cap is above MAX_TRADE_QUOTE: the cap');
  assert.equal(limits.maxImpactBps, 'lots', 'not a number: left as it is, never replaced by the environment value');
  assert.equal(limits.maxDrawdownPct, 15, 'missing: filled from the environment');
  assert.equal(limits.legacy, 1, 'an unknown key is left as it is');
  assert.deepEqual(changes.map((c) => c.key).sort(), ['maxDrawdownPct', 'maxTradePct', 'maxTradeQuote', 'oppositeSideGapSec']);
  assert.deepEqual(changes.find((c) => c.key === 'maxTradePct'), { key: 'maxTradePct', from: 9, to: 6, why: 'above its ceiling HARD_MAX_TRADE_PCT=6' });
  assert.deepEqual(corrupt, [{ key: 'maxImpactBps', value: 'lots', why: 'a number, 0 or more, is required' }]);
  // Within every bound: nothing changes. No MAX_TRADE_QUOTE: a stored null (no cap) stands, a missing one is null.
  assert.deepEqual(clampLimits({ ...limits, maxImpactBps: 100 }, config), { limits: { ...limits, maxImpactBps: 100 }, changes: [], corrupt: [] });
  const open = liveConfig();
  assert.deepEqual(clampLimits({ ...open.limits, maxTradeQuote: null }, open).changes, []);
  const { maxTradeQuote, ...noCap } = open.limits;
  const filled = clampLimits(noCap, open);
  assert.equal(filled.limits.maxTradeQuote, null);
  assert.deepEqual(filled.changes.map((c) => c.key), ['maxTradeQuote']);
  assert.deepEqual(clampLimits(undefined, open).limits, { ...open.limits });
});

test('clampLimits: a stored limit not a finite number of its kind is corrupt, and kept; stored limits that are not an object are corrupt whole', () => {
  const config = liveConfig({ MAX_TRADE_QUOTE: '50' });
  const stored = {
    ...config.limits, maxTradePct: null, maxImpactBps: '100', maxWindowMoveBps: -1, maxVolumeSharePct: Infinity, maxNetBuyPct24h: NaN,
    maxTradesPerHour: 2.5, minTradeGapSec: { $numberInt: '60' }, maxDailyLossPct: true,
  };
  const { limits, changes, corrupt } = clampLimits(stored, config);
  assert.deepEqual(changes, [], 'nothing corrupt is filled or clamped');
  assert.deepEqual(corrupt.map((c) => [c.key, c.why]), [
    ['maxTradePct', 'a number is required'],
    ['maxImpactBps', 'a number, 0 or more, is required'],
    ['maxWindowMoveBps', 'a number, 0 or more, is required'],
    ['maxVolumeSharePct', 'a number, 0 or more, is required'],
    ['maxNetBuyPct24h', 'a number, 0 or more, is required'],
    ['minTradeGapSec', 'a number, 0 or more, is required'],
    ['maxTradesPerHour', 'a whole number is required'],
    ['maxDailyLossPct', 'a number, 0 or more, is required'],
  ]);
  for (const { key } of corrupt) assert.equal(limits[key], stored[key], `${key} is kept as stored`);
  assert.deepEqual(corrupt[0], { key: 'maxTradePct', value: null, why: 'a number is required' });
  // 0 is a number of every kind; null is maxTradeQuote's "no cap" (here clamped to its MAX_TRADE_QUOTE).
  const zeros = Object.fromEntries(Object.keys(config.limits).map((k) => [k, 0]));
  assert.deepEqual(clampLimits({ ...zeros, maxTradeQuote: null }, config).corrupt, []);
  // Stored limits that are not an object, null among them (only undefined means none yet): every
  // limit is corrupt, none is filled, nothing to save.
  for (const whole of ['5', 5, [5], true, null]) {
    const out = clampLimits(whole, config);
    assert.deepEqual([out.changes, out.corrupt.map((c) => c.key)], [[], Object.keys(config.limits)], String(whole));
    assert.ok(out.corrupt.every((c) => c.why === 'the stored limits are not an object'));
  }
});

test('modeOf is live only with the env switch, the runtime switch and a trading key; fundingLive likewise', () => {
  const on = liveConfig({ LIVE_SWAPS_ALLOWED: 'true' });
  const state = { switches: { swaps: true, funding: true } };
  assert.equal(modeOf({ config: on, state, tradingAddress: '0x1' }), 'live');
  assert.equal(modeOf({ config: on, state, tradingAddress: null }), 'paper');
  assert.equal(modeOf({ config: on, state: { switches: { swaps: false } }, tradingAddress: '0x1' }), 'paper');
  assert.equal(modeOf({ config: liveConfig(), state, tradingAddress: '0x1' }), 'paper');
  const fund = liveConfig({ LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'splitter', SPLITTER: '0x5911000000000000000000000000000000005911', AI_MAX_CAPITAL_QUOTE: '10' });
  assert.equal(fundingLive({ config: fund, state }), true);
  assert.equal(fundingLive({ config: fund, state: { switches: { funding: false } } }), false);
  assert.equal(fundingLive({ config: liveConfig(), state }), false);
});

// ---- applyCommands (the agent side) ----

test('pause sets the operator pause; resume clears the operator, daily-loss and barred pauses', async () => {
  const config = liveConfig();
  const [p] = await run(config, ['pause', { reason: 'maintenance' }]);
  assert.deepEqual(p, { id: 1, type: 'pause', status: 'applied', result: { paused: true } });
  let state = await getState(db, config);
  assert.deepEqual(state.pauses.operator, { reason: 'maintenance', at: new Date(NOW), until: null });
  await patchState(db, { 'pauses.barred': { reason: 'barred', at: new Date(NOW), until: new Date(NOW + 3600_000) } });
  const [r] = await run(config, ['resume', {}]);
  assert.equal(r.status, 'applied');
  assert.deepEqual(r.result, { cleared: ['operator', 'barred'] });
  state = await getState(db, config);
  assert.equal(state.pauses.operator, null);
  assert.equal(state.pauses.barred, null);
  const status = (await eventsAfter(db, 0)).filter((e) => e.type === 'status');
  assert.equal(status.length, 2);
  assert.deepEqual(status[0].data.command, { id: 1, type: 'pause', status: 'applied', result: { paused: true } });
  assert.equal(status[0].data.state.pauses.operator.reason, 'maintenance');
  const [row] = await listCommands(db, { limit: 1 });
  assert.equal(row.status, 'applied');
});

test('kill holds until resume confirms it: a plain resume is rejected and changes nothing', async () => {
  const config = liveConfig();
  await run(config, ['kill', { reason: 'something is off' }]);
  assert.deepEqual((await getState(db, config)).kill, { reason: 'something is off', at: new Date(NOW), by: 'ab12cd34' });
  const [plain] = await run(config, ['resume', {}]);
  assert.equal(plain.status, 'rejected');
  assert.equal(plain.result.code, 'killed');
  assert.match(plain.result.message, /resume-after-kill/);
  assert.ok((await getState(db, config)).kill);
  await seedRow('paper');
  await seedRow('live');
  const [confirmed] = await run(config, ['resume', { confirm: 'resume-after-kill' }]);
  assert.equal(confirmed.status, 'applied');
  // Clearing a kill re-baselines the drawdown peak at the next valuation, so it does not come straight back.
  assert.deepEqual(confirmed.result, { cleared: ['kill'], rebaseline: ['drawdown'] });
  // Each portfolio row there is, at its own next valuation.
  assert.deepEqual((await getState(db, config)).rebaseline, { drawdown: { commandIds: [confirmed.id], at: new Date(NOW), modes: ['paper', 'live'] } });
  assert.equal((await getState(db, config)).kill, null);
});

test('a live switch the environment forbids is rejected; one it allows is applied', async () => {
  const off = liveConfig();
  const [r] = await run(off, ['live', { swaps: true }]);
  assert.equal(r.status, 'rejected');
  assert.equal(r.result.code, 'not_allowed_by_env');
  assert.equal((await getState(db, off)).switches.swaps, false);
  const on = liveConfig({ LIVE_SWAPS_ALLOWED: 'true' });
  const [a] = await run(on, ['live', { swaps: true }]);
  assert.equal(a.status, 'applied');
  assert.deepEqual(a.result, { switches: { swaps: true, funding: false, learning: false, bands: true } });
  assert.equal((await getState(db, on)).switches.swaps, true);
});

test('a live command works against a stage 2 state document without bands', async () => {
  const on = liveConfig({ LIVE_SWAPS_ALLOWED: 'true' });
  const { defaultState, STATE_ID } = require('../db/state');
  const stage2 = defaultState(on);
  delete stage2.bands;
  delete stage2.switches.bands;
  await db.collection('state').insertOne({ _id: STATE_ID, ...stage2 });
  const [a] = await run(on, ['live', { swaps: true }]);
  assert.equal(a.status, 'applied');
  assert.equal((await getState(db, on)).switches.swaps, true);
});

test('limits: more careful is applied, less careful up to the ceiling is applied, past it is rejected', async () => {
  const config = liveConfig();
  const [careful, upTo, past, gap] = await run(config,
    ['limits', { maxTradePct: 2, oppositeSideGapSec: 1200 }],
    ['limits', { maxTradePct: 10 }],
    ['limits', { maxDrawdownPct: 30 }],
    ['limits', { oppositeSideGapSec: 300 }]);
  assert.equal(careful.status, 'applied');
  assert.equal(upTo.status, 'applied');
  assert.deepEqual([past.status, past.result.code], ['rejected', 'above_ceiling']);
  assert.deepEqual([gap.status, gap.result.code], ['rejected', 'below_floor']);
  const { limits } = await getState(db, config);
  assert.equal(limits.maxTradePct, 10);
  assert.equal(limits.oppositeSideGapSec, 1200);
  assert.equal(limits.maxDrawdownPct, 15);
});

test('M-3: the limits_corrupt pause holds until a limits command leaves every limit valid; a resume never clears it', async () => {
  const config = liveConfig();
  await getState(db, config);
  const at = new Date(NOW - DAY);
  const pause = { reason: 'stored runtime limits not valid: maxImpactBps, maxDrawdownPct; trading is paused until a limits command sets them', at, until: null };
  await patchState(db, { 'limits.maxImpactBps': 'lots', 'limits.maxDrawdownPct': 'see https://example.invalid', 'limits.legacy': 'x', 'pauses.limits_corrupt': pause });
  const [resume, part] = await run(config, ['resume', {}], ['limits', { maxImpactBps: 80 }]);
  assert.deepEqual([resume.status, resume.result], ['applied', { cleared: [] }]);
  assert.equal(part.status, 'applied');
  // The result never carries a stored corrupt value (nor a stored key that is not a limit): the
  // status event puts it on the public stream.
  assert.deepEqual(part.result, { limits: { ...config.limits, maxImpactBps: 80, maxDrawdownPct: null }, corrupt: ['maxDrawdownPct'] });
  const events = (await eventsAfter(db, 0)).filter((e) => e.type === 'status' && e.data.command && e.data.command.id === part.id);
  assert.equal(events.length, 1);
  assert.doesNotMatch(JSON.stringify(events[0].data.command), /example\.invalid|legacy/);
  let state = await getState(db, config);
  assert.deepEqual([state.pauses.limits_corrupt.at, state.pauses.limits_corrupt.until], [at, null], 'still in force, from when it was set');
  assert.match(state.pauses.limits_corrupt.reason, /not valid: maxDrawdownPct;/, 'it names what is left');
  const [done] = await run(config, ['limits', { maxDrawdownPct: 12 }]);
  assert.deepEqual(done.result, { limits: { ...config.limits, maxImpactBps: 80, maxDrawdownPct: 12 }, cleared: ['limits_corrupt'] });
  state = await getState(db, config);
  assert.equal(state.pauses.limits_corrupt, null);
  assert.deepEqual(state.limits, { ...config.limits, maxImpactBps: 80, maxDrawdownPct: 12, legacy: 'x' });
  // With no such pause, a limits command answers as before.
  const [plain] = await run(config, ['limits', { maxTradePct: 2 }]);
  assert.deepEqual(plain.result, { limits: { ...config.limits, maxImpactBps: 80, maxDrawdownPct: 12, maxTradePct: 2 } });
  // A limit stored corrupt with no pause in force (the agent sets the pause at its next start):
  // shown as null and named, and no pause is made here.
  await patchState(db, { 'limits.maxWindowMoveBps': 'lots' });
  const [other] = await run(config, ['limits', { maxTradePct: 3 }]);
  assert.deepEqual(other.result, { limits: { ...config.limits, maxImpactBps: 80, maxDrawdownPct: 12, maxTradePct: 3, maxWindowMoveBps: null }, corrupt: ['maxWindowMoveBps'] });
  assert.equal((await getState(db, config)).pauses.limits_corrupt, null);
});

test('M-3: a limits command replaces stored limits that are not an object, and the pause holds until every limit is set', async () => {
  const config = liveConfig();
  await getState(db, config);
  await patchState(db, { limits: 'garbage', 'pauses.limits_corrupt': { reason: 'stored runtime limits not valid', at: new Date(NOW), until: null } });
  const [first] = await run(config, ['limits', { maxTradePct: 2 }]);
  assert.equal(first.status, 'applied', 'never a dotted write into a string, which MongoDB refuses');
  assert.deepEqual(first.result, { limits: { maxTradePct: 2 }, corrupt: Object.keys(config.limits).filter((k) => k !== 'maxTradePct') });
  let state = await getState(db, config);
  assert.deepEqual(state.limits, { maxTradePct: 2 });
  assert.ok(state.pauses.limits_corrupt, 'the others are not set yet');
  const [rest] = await run(config, ['limits', { ...config.limits, maxTradePct: 2 }]);
  assert.deepEqual(rest.result, { limits: { ...config.limits, maxTradePct: 2 }, cleared: ['limits_corrupt'] });
  state = await getState(db, config);
  assert.deepEqual(state.limits, { ...config.limits, maxTradePct: 2 });
  assert.equal(state.pauses.limits_corrupt, null);
});

test('intel_run and funding_run set their request flags; funding_run needs the runtime switch', async () => {
  const config = liveConfig({ ANTHROPIC_API_KEY: 'k', LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'splitter', SPLITTER: '0x5911000000000000000000000000000000005911', AI_MAX_CAPITAL_QUOTE: '10' });
  const [intel, fundOff] = await run(config, ['intel_run', {}], ['funding_run', {}]);
  assert.equal(intel.status, 'applied');
  assert.deepEqual([fundOff.status, fundOff.result.code], ['rejected', 'funding_off']);
  const [, fund] = await run(config, ['live', { funding: true }], ['funding_run', {}]);
  assert.equal(fund.status, 'applied');
  const state = await getState(db, config);
  assert.equal(state.intelRequested, true);
  assert.equal(state.fundingRequested, true);
});

test('a resume that clears the daily-loss pause asks for the day start to be re-baselined; one that clears neither asks nothing', async () => {
  const config = liveConfig();
  await getState(db, config);
  await seedRow('paper');
  await patchState(db, { 'pauses.daily_loss': { reason: 'the daily loss limit was reached', at: new Date(NOW), until: new Date(NOW + 3600_000) } });
  const [r] = await run(config, ['resume', {}]);
  assert.deepEqual(r.result, { cleared: ['daily_loss'], rebaseline: ['daily'] });
  assert.deepEqual((await getState(db, config)).rebaseline, { daily: { commandIds: [r.id], at: new Date(NOW), modes: ['paper'] } });
  const [plain] = await run(config, ['pause', { reason: 'x' }], ['resume', {}]).then((x) => x.slice(1));
  assert.deepEqual(plain.result, { cleared: ['operator'] });
  assert.deepEqual((await getState(db, config)).rebaseline, { daily: { commandIds: [r.id], at: new Date(NOW), modes: ['paper'] } }, 'unchanged');
});

test('a resume counts only pauses still in force: one whose time is up is nulled silently, never listed as cleared, never re-baselined', async () => {
  const config = liveConfig();
  await getState(db, config);
  await seedRow('paper');
  await patchState(db, {
    'pauses.daily_loss': { reason: 'the daily loss limit was reached', at: new Date(NOW - 2 * DAY), until: new Date(NOW - DAY) },
    'pauses.barred': { reason: 'barred', at: new Date(NOW - 2 * 3600_000), until: new Date(NOW - 3600_000) },
    'pauses.operator': { reason: 'maintenance', at: new Date(NOW - DAY), until: null },
  });
  const [r] = await run(config, ['resume', {}]);
  assert.deepEqual(r.result, { cleared: ['operator'] });
  const state = await getState(db, config);
  assert.equal(state.rebaseline, undefined, 'no day-start re-baseline days after the loss');
  assert.deepEqual([state.pauses.daily_loss, state.pauses.barred, state.pauses.operator], [null, null, null]);
});

test('with no portfolio row yet there is nothing to re-baseline: the first valuation seeds the day start and the peak', async () => {
  const config = liveConfig();
  await run(config, ['kill', { reason: 'x' }]);
  const [r] = await run(config, ['resume', { confirm: 'resume-after-kill' }]);
  assert.deepEqual(r.result, { cleared: ['kill'] });
  assert.equal((await getState(db, config)).rebaseline, undefined);
});

test('a second resume merges into the flag already there: both ids, the union of the modes, the later time', async () => {
  const config = liveConfig();
  await getState(db, config);
  await seedRow('paper');
  await patchState(db, { 'pauses.daily_loss': { reason: 'the daily loss limit was reached', at: new Date(NOW), until: new Date(NOW + 3600_000) } });
  const [first] = await run(config, ['resume', {}]);
  await seedRow('live');
  const later = NOW + 3600_000;
  await patchState(db, { 'pauses.daily_loss': { reason: 'the daily loss limit was reached', at: new Date(NOW), until: new Date(later + 3600_000) } });
  await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  const [second] = await applyCommands({ db, config, nowMs: later });
  assert.deepEqual((await getState(db, config)).rebaseline, { daily: { commandIds: [first.id, second.id], at: new Date(later), modes: ['paper', 'live'] } });
});

test('a resume merges into a flag of the old shape (one commandId), and leaves an expired flag behind', async () => {
  const config = liveConfig();
  await getState(db, config);
  await seedRow('paper');
  const flag = (at, commandId) => ({ 'rebaseline.daily': { commandId, at, modes: ['live'] } });
  await patchState(db, { ...flag(new Date(NOW - 1000), 41), 'pauses.daily_loss': { reason: 'x', at: new Date(NOW), until: new Date(NOW + 3600_000) } });
  const [r] = await run(config, ['resume', {}]);
  assert.deepEqual((await getState(db, config)).rebaseline.daily, { commandIds: [41, r.id], at: new Date(NOW), modes: ['live', 'paper'] });
  await patchState(db, { ...flag(new Date(NOW - 25 * 3600_000), 42), 'pauses.daily_loss': { reason: 'x', at: new Date(NOW), until: new Date(NOW + 3600_000) } });
  const [r2] = await run(config, ['resume', {}]);
  assert.deepEqual((await getState(db, config)).rebaseline.daily, { commandIds: [r2.id], at: new Date(NOW), modes: ['paper'] }, 'a flag past its 24 h is not revived');
});

test('a reason is trimmed before its length is checked: 150 characters and 60 trailing spaces are accepted, trimmed', () => {
  const config = liveConfig();
  const reason = `${'x'.repeat(150)}${' '.repeat(60)}`;
  const trimmed = 'x'.repeat(150);
  assert.deepEqual(validateCommand('pause', { reason }, config), { ok: true, body: { reason: trimmed } });
  assert.deepEqual(validateCommand('kill', { reason }, config), { ok: true, body: { reason: trimmed } });
  assert.deepEqual(validateCommand('strategy_reject', { versionId: 'v1.3', reason }, config), { ok: true, body: { versionId: 'v1.3', reason: trimmed } });
  assert.deepEqual(validateCommand('trade_settle', { tradeId: 1, amountOutRaw: '100', reason }, config), { ok: true, body: { tradeId: 1, amountOutRaw: '100', reason: trimmed } });
  assert.equal(validateCommand('pause', { reason: `${'x'.repeat(201)}  ` }, config).code, 'bad_request', 'still over 200 once trimmed');
  assert.equal(validateCommand('kill', { reason: ' '.repeat(10) }, config).code, 'bad_request');
});

test('validateCommand limits: Object.prototype names, an empty body and bad values are all 400, never an empty or polluted command', () => {
  const config = liveConfig();
  const bodies = [{ constructor: 5 }, { toString: 1 }, { valueOf: 1 }, { hasOwnProperty: 1 }, JSON.parse('{"__proto__":5}'), {}, [], { maxTradePct: { x: 1 } }, JSON.parse('{"maxTradePct":1e999}')];
  for (const body of bodies) {
    const v = validateCommand('limits', body, config);
    assert.equal(v.ok, false, JSON.stringify(body));
    assert.deepEqual([v.status, v.code], [400, 'bad_request'], JSON.stringify(body));
  }
});

// ---- stage 2: validating strategy commands and live.learning, the learning event ----

test('validateCommand: strategy command bodies name a version as v1.<n>, a reject says why, a rollback may name its target', () => {
  const config = liveConfig();
  for (const type of ['strategy_shadow', 'strategy_propose', 'strategy_activate', 'strategy_probation_pass']) {
    assert.deepEqual(validateCommand(type, { versionId: 'v1.12' }, config), { ok: true, body: { versionId: 'v1.12' } }, type);
    for (const versionId of [undefined, 'v2.1', 'v1.', 'v1.1234567', 'V1.1', ' v1.1', 1.1]) {
      const r = validateCommand(type, { versionId }, config);
      assert.deepEqual([r.status, r.code], [400, 'bad_request'], `${type} ${versionId}`);
    }
    assert.equal(validateCommand(type, { versionId: 'v1.1', reason: 'x' }, config).code, 'bad_request', `${type}: unknown field`);
    assert.equal(validateCommand(type, JSON.parse('{"__proto__":{"versionId":"v1.1"}}'), config).code, 'bad_request', `${type}: __proto__`);
  }
  assert.deepEqual(validateCommand('strategy_reject', { versionId: 'v1.3', reason: '  worse on fees ' }, config), { ok: true, body: { versionId: 'v1.3', reason: 'worse on fees' } });
  assert.equal(validateCommand('strategy_reject', { versionId: 'v1.3' }, config).code, 'bad_request', 'a reject says why');
  assert.equal(validateCommand('strategy_reject', { versionId: 'v1.3', reason: '   ' }, config).code, 'bad_request');
  assert.equal(validateCommand('strategy_reject', { versionId: 'v1.3', reason: 'x'.repeat(201) }, config).code, 'bad_request');
  assert.deepEqual(validateCommand('strategy_probation_pass', { versionId: 'v1.3', note: ' unjudged: no marks in the window ' }, config), { ok: true, body: { versionId: 'v1.3', note: 'unjudged: no marks in the window' } }, 'a pass may say how it was judged');
  assert.equal(validateCommand('strategy_probation_pass', { versionId: 'v1.3', note: '  ' }, config).code, 'bad_request');
  assert.equal(validateCommand('strategy_probation_pass', { versionId: 'v1.3', note: 'x'.repeat(201) }, config).code, 'bad_request');
  assert.deepEqual(validateCommand('strategy_rollback', undefined, config), { ok: true, body: {} });
  assert.deepEqual(validateCommand('strategy_rollback', { toId: 'v1.0', reason: ' loss ' }, config), { ok: true, body: { toId: 'v1.0', reason: 'loss' } });
  assert.equal(validateCommand('strategy_rollback', { toId: 'previous' }, config).code, 'bad_request');
  assert.equal(validateCommand('strategy_rollback', { reason: '' }, config).code, 'bad_request');
  assert.equal(validateCommand('strategy_rollback', { versionId: 'v1.0' }, config).code, 'bad_request', 'a rollback names toId');
  assert.deepEqual(validateCommand('learning_run', {}, config), { ok: true, body: {} });
  assert.equal(validateCommand('learning_run', { now: true }, config).code, 'bad_request');
});

test('validateCommand live.learning: true needs LEARN_AUTO_ALLOWED, false always passes', () => {
  const off = liveConfig();
  const r = validateCommand('live', { learning: true }, off);
  assert.deepEqual([r.status, r.code], [409, 'not_allowed_by_env']);
  assert.match(r.message, /LEARN_AUTO_ALLOWED/);
  assert.deepEqual(validateCommand('live', { learning: false }, off), { ok: true, body: { learning: false } });
  assert.equal(validateCommand('live', { learning: 'yes' }, off).code, 'bad_request');
  const on = liveConfig({ LEARN_AUTO_ALLOWED: 'true' });
  assert.deepEqual(validateCommand('live', { swaps: false, learning: true }, on), { ok: true, body: { swaps: false, learning: true } });
});

test('emitLearning writes a learning event with every field, and refuses a reason it does not know', async () => {
  const seq = await emitLearning(db, { reason: 'cycle_finished', cycleId: 'c7' });
  const [e] = await eventsAfter(db, seq - 1);
  assert.deepEqual([e.type, e.data], ['learning', { reason: 'cycle_finished', versionId: null, cycleId: 'c7', detail: null }]);
  await assert.rejects(emitLearning(db, { reason: 'promoted', versionId: 'v1.1' }), /unknown reason "promoted"/);
  assert.equal((await eventsAfter(db, 0)).length, 1);
});

test('live.learning: applied when LEARN_AUTO_ALLOWED is true, rejected at the agent when the environment forbids it; off always applies', async () => {
  const off = liveConfig();
  const [refused] = await run(off, ['live', { learning: true }]);
  assert.deepEqual([refused.status, refused.result.code], ['rejected', 'not_allowed_by_env']);
  assert.equal((await getState(db, off)).switches.learning, false);
  const on = liveConfig({ LEARN_AUTO_ALLOWED: 'true' });
  const [applied] = await run(on, ['live', { learning: true }]);
  assert.equal(applied.status, 'applied');
  assert.deepEqual(applied.result, { switches: { swaps: false, funding: false, learning: true, bands: true } });
  assert.equal((await getState(db, on)).switches.learning, true);
  const [offAgain] = await run(off, ['live', { learning: false }]);
  assert.equal(offAgain.status, 'applied');
  assert.equal((await getState(db, off)).switches.learning, false);
});

// ---- stage 2: applying strategy commands ----

const HOUR = 3_600_000;
const NO_STRATEGY = { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null };

// The state, and the baseline v1.0 active, as the agent's init leaves them.
async function strategyWorld(env = {}) {
  const config = liveConfig(env);
  await getState(db, config);
  await ensureBaseline(db, config);
  return config;
}

// A learned version as Task 2 stores one (spec 3.2), in the status given; edgeBps 60 unless `params`.
async function putVersion(config, id, { status = 'candidate', params = null, activatedAt = null, retiredAt = null, parentId = 'v1.0' } = {}) {
  await db.collection('strategies').insertOne({
    _id: id, seq: Number(id.slice(3)) + 1, label: id, parentId, source: 'learned',
    params: params || withParam(baselineParams(config), 'edgeBps', 60), changes: [{ param: 'edgeBps', from: 50, to: 60 }], cycleId: 'c1',
    status, statusAt: new Date(NOW - HOUR), createdAt: new Date(NOW - 2 * HOUR), activatedAt, retiredAt,
    evidence: { replay: null, stress: null, own: null, shadow: null }, explanation: null, reason: null,
  });
}

const retire = (id, atMs) => db.collection('strategies').updateOne({ _id: id }, { $set: { status: 'retired', retiredAt: new Date(atMs) } });
const setStrategy = (over) => patchState(db, { strategy: { ...NO_STRATEGY, ...over } });
const strategyNow = async (config) => (await getState(db, config)).strategy;
const versionOf = (id) => db.collection('strategies').findOne({ _id: id });
const statusOf = async (id) => (await versionOf(id)).status;
const learningEvents = async () => (await eventsAfter(db, 0)).filter((e) => e.type === 'learning').map((e) => e.data);
const codes = (done) => done.map((c) => [c.status, c.result.code]);

async function runAs(by, config, ...commands) {
  await getState(db, config);
  for (const [type, body] of commands) await insertCommand(db, { type, body, by });
  return applyCommands({ db, config, nowMs: NOW });
}

// v1.1 active on probation since an hour ago; v1.0 retired, running as its shadow.
async function onProbation(config) {
  await retire('v1.0', NOW - HOUR);
  await putVersion(config, 'v1.1', { status: 'active', activatedAt: new Date(NOW - HOUR) });
  await setStrategy({ activeId: 'v1.1', shadowId: 'v1.0', shadowStartedAt: new Date(NOW - HOUR), probation: { previousId: 'v1.0', until: new Date(NOW + 47 * HOUR) } });
}

// `db` as the agent sees it, except that every write to the collection `name` (each one `when`
// picks, given the method and its arguments) throws: the process dies there.
function failingWrites(realDb, name, when = () => true) {
  const WRITE = /^(insert|update|replace|delete|bulkWrite|findOneAnd)/;
  return dbWithMethods(realDb, name, (p, call) => (WRITE.test(p)
    ? (...args) => (when(p, args) ? Promise.reject(new Error('the process died here')) : call(...args))
    : null));
}

test('a candidate is shadowed, proposed, approved by the operator and passes probation: statuses, state.strategy and one learning event each', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1');
  const [shadow] = await runAs('learner', config, ['strategy_shadow', { versionId: 'v1.1' }]);
  assert.deepEqual(shadow, {
    id: 1, type: 'strategy_shadow', status: 'applied',
    result: { versions: [{ id: 'v1.1', from: 'candidate', to: 'shadow' }], strategy: { ...NO_STRATEGY, shadowId: 'v1.1', shadowStartedAt: new Date(NOW) } },
  });
  assert.deepEqual(await strategyNow(config), { ...NO_STRATEGY, shadowId: 'v1.1', shadowStartedAt: new Date(NOW) });
  assert.equal(await statusOf('v1.1'), 'shadow');

  const [proposed] = await runAs('learner', config, ['strategy_propose', { versionId: 'v1.1' }]);
  assert.equal(proposed.status, 'applied');
  assert.deepEqual(await strategyNow(config), NO_STRATEGY, 'the trial is over');
  assert.equal(await statusOf('v1.1'), 'proposed');

  const [approved] = await run(config, ['strategy_activate', { versionId: 'v1.1' }]);
  const until = new Date(NOW + 48 * HOUR);
  assert.equal(approved.status, 'applied');
  assert.deepEqual(approved.result.versions, [{ id: 'v1.0', from: 'active', to: 'retired' }, { id: 'v1.1', from: 'proposed', to: 'active' }]);
  assert.deepEqual(await strategyNow(config), { activeId: 'v1.1', shadowId: 'v1.0', shadowStartedAt: new Date(NOW), probation: { previousId: 'v1.0', until } });
  const [v0, v1] = [await versionOf('v1.0'), await versionOf('v1.1')];
  assert.deepEqual([v0.status, v1.status], ['retired', 'active']);
  assert.ok(v0.retiredAt instanceof Date && v1.activatedAt instanceof Date);
  const at = new Date(NOW);
  assert.deepEqual([v1.activatedAt, v1.statusAt, v0.retiredAt, v0.statusAt], [at, at, at, at], 'the agent\'s clock, not the wall clock');

  const [passed] = await runAs('learner', config, ['strategy_probation_pass', { versionId: 'v1.1' }]);
  assert.equal(passed.status, 'applied');
  assert.deepEqual(passed.result.versions, []);
  assert.deepEqual(await strategyNow(config), { ...NO_STRATEGY, activeId: 'v1.1' }, 'the shadow stops');
  assert.equal(await statusOf('v1.0'), 'retired', 'the previous version stays retired');

  assert.deepEqual(await learningEvents(), [
    { reason: 'shadow_started', versionId: 'v1.1', cycleId: null, detail: null },
    { reason: 'proposed', versionId: 'v1.1', cycleId: null, detail: null },
    { reason: 'activated', versionId: 'v1.1', cycleId: null, detail: { previousId: 'v1.0', probationUntil: until, by: 'operator' } },
    { reason: 'probation_passed', versionId: 'v1.1', cycleId: null, detail: { previousId: 'v1.0' } },
  ]);
  const status = (await eventsAfter(db, 0)).filter((e) => e.type === 'status');
  assert.deepEqual(status.map((e) => e.data.command.type), ['strategy_shadow', 'strategy_propose', 'strategy_activate', 'strategy_probation_pass']);
  assert.equal(status[2].data.state.strategy.activeId, 'v1.1', 'each status event carries the new state.strategy');
});

test('strategy_shadow needs a candidate, and is refused during a trial, during probation and while a version waits as proposed', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1');
  await putVersion(config, 'v1.2', { status: 'rejected' });
  const shadow = (versionId) => runAs('learner', config, ['strategy_shadow', { versionId }]);
  const first = await runAs('learner', config,
    ['strategy_shadow', { versionId: 'v1.9' }],
    ['strategy_shadow', { versionId: 'v1.2' }],
    ['strategy_shadow', { versionId: 'v1.0' }],
    ['strategy_shadow', { versionId: '1.1' }]);
  assert.deepEqual(codes(first), [['rejected', 'unknown_version'], ['rejected', 'wrong_status'], ['rejected', 'wrong_status'], ['rejected', 'bad_request']]);
  assert.match(first[1].result.message, /v1\.2 is rejected/);

  await putVersion(config, 'v1.3', { status: 'shadow' });
  await setStrategy({ shadowId: 'v1.3', shadowStartedAt: new Date(NOW - HOUR) });
  assert.deepEqual(codes(await shadow('v1.1')), [['rejected', 'trial_running']]);

  // Probation: the version replaced runs as the shadow (the check reads state.strategy alone).
  await setStrategy({ activeId: 'v1.4', shadowId: 'v1.0', shadowStartedAt: new Date(NOW - HOUR), probation: { previousId: 'v1.0', until: new Date(NOW + HOUR) } });
  assert.deepEqual(codes(await shadow('v1.1')), [['rejected', 'probation_running']]);

  await setStrategy({});
  await putVersion(config, 'v1.5', { status: 'proposed' });
  const [waiting] = await shadow('v1.1');
  assert.deepEqual([waiting.status, waiting.result.code], ['rejected', 'proposal_waiting']);
  assert.match(waiting.result.message, /v1\.5 is proposed/);

  assert.equal(await statusOf('v1.1'), 'candidate');
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.deepEqual(await learningEvents(), [], 'no learning event for a refusal');
  assert.equal((await eventsAfter(db, 0)).filter((e) => e.type === 'status').length, 7, 'a status event for each, as for every command');
});

test('strategy_propose needs the version in the running shadow trial', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1');
  await putVersion(config, 'v1.2', { status: 'shadow' });
  const done = await runAs('learner', config, ['strategy_propose', { versionId: 'v1.1' }], ['strategy_propose', { versionId: 'v1.2' }]);
  assert.deepEqual(codes(done), [['rejected', 'wrong_status'], ['rejected', 'not_the_shadow']]);
  assert.deepEqual([await statusOf('v1.1'), await statusOf('v1.2')], ['candidate', 'shadow']);
});

test('strategy_reject rejects a proposed version, or one in its shadow trial and ends the trial, with its reason', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1', { status: 'proposed' });
  await putVersion(config, 'v1.2', { status: 'shadow' });
  await putVersion(config, 'v1.3');
  await setStrategy({ shadowId: 'v1.2', shadowStartedAt: new Date(NOW - HOUR) });
  const [proposed, shadow, candidate, active, noReason] = await run(config,
    ['strategy_reject', { versionId: 'v1.1', reason: '  not convinced by the stress results ' }],
    ['strategy_reject', { versionId: 'v1.2', reason: 'the shadow lost to paper' }],
    ['strategy_reject', { versionId: 'v1.3', reason: 'x' }],
    ['strategy_reject', { versionId: 'v1.0', reason: 'x' }],
    ['strategy_reject', { versionId: 'v1.3' }]);
  assert.equal(proposed.status, 'applied');
  assert.deepEqual(proposed.result.versions, [{ id: 'v1.1', from: 'proposed', to: 'rejected' }]);
  assert.equal(proposed.result.strategy.shadowId, 'v1.2', 'another version\'s trial goes on');
  assert.equal(shadow.status, 'applied');
  assert.deepEqual(shadow.result.strategy, NO_STRATEGY, 'its own trial ends');
  assert.deepEqual(codes([candidate, active, noReason]), [['rejected', 'wrong_status'], ['rejected', 'wrong_status'], ['rejected', 'bad_request']]);
  const [v1, v2] = [await versionOf('v1.1'), await versionOf('v1.2')];
  assert.deepEqual([v1.status, v1.reason], ['rejected', 'not convinced by the stress results']);
  assert.deepEqual([v2.status, v2.reason], ['rejected', 'the shadow lost to paper']);
  assert.deepEqual([await statusOf('v1.3'), await statusOf('v1.0')], ['candidate', 'active']);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.deepEqual(await learningEvents(), [
    { reason: 'rejected', versionId: 'v1.1', cycleId: null, detail: { reason: 'not convinced by the stress results' } },
    { reason: 'rejected', versionId: 'v1.2', cycleId: null, detail: { reason: 'the shadow lost to paper' } },
  ]);
});

test('the learner activates only with LEARN_AUTO_ALLOWED and the learning switch both on, and never a version that switches a side back on', async () => {
  const off = await strategyWorld();
  const sideOn = withParam(baselineParams(off), 'states.trending_down.allowBuys', true); // false in the baseline
  await putVersion(off, 'v1.1', { status: 'proposed' });
  await putVersion(off, 'v1.2', { status: 'proposed', params: sideOn });
  const activate = async (config, versionId) => codes(await runAs('learner', config, ['strategy_activate', { versionId }]))[0];
  await patchState(db, { 'switches.learning': true });
  assert.deepEqual(await activate(off, 'v1.1'), ['rejected', 'not_allowed_by_env'], 'the environment forbids it');
  const on = liveConfig({ LEARN_AUTO_ALLOWED: 'true' });
  await patchState(db, { 'switches.learning': false });
  assert.deepEqual(await activate(on, 'v1.1'), ['rejected', 'learning_off'], 'the runtime switch is off');
  await patchState(db, { 'switches.learning': true });
  assert.deepEqual(await activate(on, 'v1.2'), ['rejected', 'needs_operator'], 'trending_down buys back on: the operator decides');
  assert.deepEqual([(await strategyNow(on)).activeId, await statusOf('v1.1'), await statusOf('v1.2')], ['v1.0', 'proposed', 'proposed'], 'nothing changed so far');
  assert.deepEqual((await activate(on, 'v1.1'))[0], 'applied', 'both keys on, no side switched back on');
  assert.equal((await strategyNow(on)).activeId, 'v1.1');
  assert.deepEqual((await learningEvents()).map((e) => [e.reason, e.versionId, e.detail.by]), [['activated', 'v1.1', 'learner']]);
});

test('the operator approves any proposed version, one that switches a side back on too, with the auto keys off; probation lasts LEARN_PROBATION_HOURS', async () => {
  const config = await strategyWorld({ LEARN_PROBATION_HOURS: '12' });
  await putVersion(config, 'v1.1', { status: 'proposed', params: withParam(baselineParams(config), 'states.trending_down.allowBuys', true) });
  const [approved, again] = await run(config, ['strategy_activate', { versionId: 'v1.1' }], ['strategy_activate', { versionId: 'v1.1' }]);
  assert.equal(approved.status, 'applied');
  assert.deepEqual([again.status, again.result.code], ['rejected', 'wrong_status'], 'active now, not proposed');
  assert.deepEqual(await strategyNow(config), { activeId: 'v1.1', shadowId: 'v1.0', shadowStartedAt: new Date(NOW), probation: { previousId: 'v1.0', until: new Date(NOW + 12 * HOUR) } });
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.1')], ['retired', 'active']);
});

test('strategy_probation_pass needs a probation, and the version on it', async () => {
  const config = await strategyWorld();
  assert.deepEqual(codes(await runAs('learner', config, ['strategy_probation_pass', { versionId: 'v1.0' }])), [['rejected', 'no_probation']]);
  await onProbation(config);
  const before = await strategyNow(config);
  assert.deepEqual(codes(await runAs('learner', config, ['strategy_probation_pass', { versionId: 'v1.0' }])), [['rejected', 'not_on_probation']]);
  assert.deepEqual(await strategyNow(config), before);
  assert.deepEqual(await learningEvents(), []);
  // A pass the learner could not judge says so in its event.
  const [passed] = await runAs('learner', config, ['strategy_probation_pass', { versionId: 'v1.1', note: 'unjudged: no marks in the window' }]);
  assert.equal(passed.status, 'applied');
  assert.deepEqual(await learningEvents(), [{ reason: 'probation_passed', versionId: 'v1.1', cycleId: null, detail: { previousId: 'v1.0', note: 'unjudged: no marks in the window' } }]);
});

test('strategy_activate whose active version has no document is refused unknown_version, and writes nothing', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1', { status: 'proposed' });
  await db.collection('strategies').deleteOne({ _id: 'v1.0' });
  const [r] = await run(config, ['strategy_activate', { versionId: 'v1.1' }]);
  assert.deepEqual([r.status, r.result.code], ['rejected', 'unknown_version']);
  assert.match(r.result.message, /the active version v1\.0 is not in strategies/);
  assert.equal(await statusOf('v1.1'), 'proposed');
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
});

test('an activation leaves state.switches alone', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1', { status: 'proposed' });
  await patchState(db, { switches: { swaps: true, funding: false, learning: true } });
  const before = (await getState(db, config)).switches;
  const [r] = await run(config, ['strategy_activate', { versionId: 'v1.1' }]);
  assert.equal(r.status, 'applied');
  assert.equal((await strategyNow(config)).activeId, 'v1.1');
  assert.deepEqual((await getState(db, config)).switches, before);
  assert.deepEqual(before, { swaps: true, funding: false, learning: true });
});

// s2-18: the context of a strategy command used to load every retired version, whole.
test('the context of a strategy command holds no retired version, except the latest for a rollback with no toId', async () => {
  const config = await strategyWorld();
  await retire('v1.0', NOW - 100 * DAY);
  for (let i = 1; i <= 50; i += 1) await putVersion(config, `v1.${i}`, { status: 'retired', activatedAt: new Date(NOW - (100 - i) * DAY), retiredAt: new Date(NOW - (60 - i) * DAY) });
  await putVersion(config, 'v1.51', { status: 'proposed' });
  await putVersion(config, 'v1.52', { status: 'active', activatedAt: new Date(NOW - DAY) });
  await setStrategy({ activeId: 'v1.52' });
  const state = await getState(db, config);
  // v1.0 is always loaded (the ranges are built around it), and here it is retired too.
  const retiredIn = (versions) => [...versions.values()].filter((v) => v.status === 'retired' && v._id !== 'v1.0').map((v) => v._id);

  const activate = spyDb(db);
  const forActivate = await strategyContext(activate.db, { versionId: 'v1.51' }, state, 'strategy_activate');
  assert.deepEqual(retiredIn(forActivate), [], 'no retired version for an activation');
  assert.ok(forActivate.has('v1.51') && forActivate.has('v1.52') && forActivate.has('v1.0'));
  assert.equal(activate.readsOf('strategies').some((c) => JSON.stringify(c.args).includes('retired')), false, 'and none is even read');

  const rollback = await strategyContext(db, {}, state, 'strategy_rollback');
  assert.deepEqual(retiredIn(rollback), ['v1.50'], 'only the latest');
  assert.equal(rollback.has('v1.49'), false);
  const named = await strategyContext(db, { toId: 'v1.3' }, state, 'strategy_rollback');
  assert.deepEqual(retiredIn(named), ['v1.3'], 'a toId loads that version, not the latest');

  const [r] = await run(config, ['strategy_rollback', {}]);
  assert.equal(r.status, 'applied');
  assert.deepEqual(r.result.versions.map((v) => v.id), ['v1.52', 'v1.51', 'v1.50'], 'the version retired last, as before');
});

test('strategy_rollback during probation returns to the previous version and ends the probation', async () => {
  const config = await strategyWorld();
  await onProbation(config);
  const [r] = await run(config, ['strategy_rollback', {}]);
  assert.equal(r.status, 'applied');
  assert.deepEqual(r.result.versions, [{ id: 'v1.1', from: 'active', to: 'rolled_back' }, { id: 'v1.0', from: 'retired', to: 'active' }]);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.1')], ['active', 'rolled_back']);
  assert.deepEqual([(await versionOf('v1.0')).activatedAt, (await versionOf('v1.1')).statusAt], [new Date(NOW), new Date(NOW)], 'the agent\'s clock');
  assert.deepEqual(await learningEvents(), [{ reason: 'rolled_back', versionId: 'v1.0', cycleId: null, detail: { fromId: 'v1.1', reason: null, by: 'operator', rejected: [] } }]);
});

test('strategy_rollback to toId returns to any version active before; without one or a probation, to the version retired last', async () => {
  const config = await strategyWorld();
  await retire('v1.0', NOW - 3 * DAY);
  await putVersion(config, 'v1.1', { status: 'retired', activatedAt: new Date(NOW - 3 * DAY), retiredAt: new Date(NOW - DAY) });
  await putVersion(config, 'v1.2', { status: 'active', activatedAt: new Date(NOW - DAY) });
  await setStrategy({ activeId: 'v1.2' });
  const [to] = await run(config, ['strategy_rollback', { toId: 'v1.0', reason: 'back to the baseline' }]);
  assert.deepEqual(to.result.versions, [{ id: 'v1.2', from: 'active', to: 'rolled_back' }, { id: 'v1.0', from: 'retired', to: 'active' }]);
  assert.equal((await versionOf('v1.2')).reason, 'back to the baseline');
  assert.equal(await statusOf('v1.1'), 'retired', 'untouched');
  const [last] = await run(config, ['strategy_rollback', {}]);
  assert.deepEqual(last.result.versions, [{ id: 'v1.0', from: 'active', to: 'rolled_back' }, { id: 'v1.1', from: 'retired', to: 'active' }]);
  const [back] = await run(config, ['strategy_rollback', { toId: 'v1.2' }]);
  assert.equal(back.status, 'applied', 'a version rolled back was active before: it can be returned to');
  assert.deepEqual(await strategyNow(config), { ...NO_STRATEGY, activeId: 'v1.2' });
  assert.deepEqual((await learningEvents()).map((e) => [e.versionId, e.detail.fromId, e.detail.reason]), [['v1.0', 'v1.2', 'back to the baseline'], ['v1.1', 'v1.0', null], ['v1.2', 'v1.1', null]]);
});

test('strategy_rollback is refused with nothing to return to, and for a version never active, the active one or an unknown one', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1');
  const done = await run(config,
    ['strategy_rollback', {}],
    ['strategy_rollback', { toId: 'v1.1' }],
    ['strategy_rollback', { toId: 'v1.0' }],
    ['strategy_rollback', { toId: 'v1.7' }],
    ['strategy_rollback', { toId: 'latest' }]);
  assert.deepEqual(codes(done), [['rejected', 'no_rollback_target'], ['rejected', 'never_active'], ['rejected', 'already_active'], ['rejected', 'unknown_version'], ['rejected', 'bad_request']]);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.1')], ['active', 'candidate']);
});

test('a rollback during a candidate\'s shadow trial ends the trial: the candidate is rejected', async () => {
  const config = await strategyWorld();
  await retire('v1.0', NOW - DAY);
  await putVersion(config, 'v1.1', { status: 'active', activatedAt: new Date(NOW - DAY) });
  await putVersion(config, 'v1.2', { status: 'shadow' });
  await setStrategy({ activeId: 'v1.1', shadowId: 'v1.2', shadowStartedAt: new Date(NOW - HOUR) });
  const [r] = await run(config, ['strategy_rollback', {}]);
  assert.deepEqual(r.result.versions, [
    { id: 'v1.1', from: 'active', to: 'rolled_back' },
    { id: 'v1.2', from: 'shadow', to: 'rejected' },
    { id: 'v1.0', from: 'retired', to: 'active' },
  ]);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.match((await versionOf('v1.2')).reason, /rolled back during its shadow trial/);
  assert.deepEqual((await learningEvents()).map((e) => e.detail.rejected), [['v1.2']], 'the rejected candidate is named in the event');
});

test('the rolled_back event names every version the rollback rejected: the candidate on trial, then each proposed one in order', async () => {
  const config = await strategyWorld();
  await retire('v1.0', NOW - DAY);
  await putVersion(config, 'v1.1', { status: 'active', activatedAt: new Date(NOW - DAY) });
  await putVersion(config, 'v1.2', { status: 'shadow', parentId: 'v1.1' });
  await putVersion(config, 'v1.4', { status: 'proposed', parentId: 'v1.1' });
  await putVersion(config, 'v1.3', { status: 'proposed', parentId: 'v1.1' });
  await setStrategy({ activeId: 'v1.1', shadowId: 'v1.2', shadowStartedAt: new Date(NOW - HOUR) });
  const [r] = await run(config, ['strategy_rollback', {}]);
  assert.equal(r.status, 'applied');
  assert.deepEqual((await learningEvents())[0].detail.rejected, ['v1.2', 'v1.3', 'v1.4']);
});

test('a rollback with no reason overwrites a stale reason on the version it rolls back', async () => {
  const config = await strategyWorld();
  await retire('v1.0', NOW - DAY);
  await putVersion(config, 'v1.1', { status: 'active', activatedAt: new Date(NOW - DAY) });
  // What a replayed plan can leave: the version active, still carrying a reason from an earlier rollback.
  await db.collection('strategies').updateOne({ _id: 'v1.1' }, { $set: { reason: 'reconciled at start: a rollback to v1.0 was cut short' } });
  await setStrategy({ activeId: 'v1.1' });
  const [r] = await run(config, ['strategy_rollback', {}]);
  assert.equal(r.status, 'applied');
  assert.deepEqual([await statusOf('v1.1'), (await versionOf('v1.1')).reason], ['rolled_back', null]);
});

// Final-review item 1 (the review's probe): v1.1 active, its child v1.2 proposed, the operator
// rolls back to v1.0. Before the fix the learner's activation of v1.2 was then applied (edgeBps
// 50 -> 78.125, past the 25 % a promotion may move it), undoing the rollback.
test('a rollback rejects every proposed version as superseded, so the learner cannot activate one on top of it', async () => {
  const config = await strategyWorld({ LEARN_AUTO_ALLOWED: 'true' });
  const base = baselineParams(config);
  const p11 = withParam(base, 'edgeBps', 62.5);
  await retire('v1.0', NOW - DAY);
  await putVersion(config, 'v1.1', { status: 'active', params: p11, activatedAt: new Date(NOW - DAY) });
  await putVersion(config, 'v1.2', { status: 'proposed', params: withParam(p11, 'edgeBps', 78.125), parentId: 'v1.1' });
  await setStrategy({ activeId: 'v1.1' });
  await patchState(db, { 'switches.learning': true });
  const [rb] = await run(config, ['strategy_rollback', { toId: 'v1.0' }]);
  assert.equal(rb.status, 'applied');
  assert.deepEqual(rb.result.versions, [
    { id: 'v1.1', from: 'active', to: 'rolled_back' },
    { id: 'v1.2', from: 'proposed', to: 'rejected' },
    { id: 'v1.0', from: 'retired', to: 'active' },
  ]);
  const v12 = await versionOf('v1.2');
  assert.deepEqual([v12.status, v12.reason, v12.statusAt], ['rejected', 'superseded by rollback to v1.0', new Date(NOW)]);

  const [act] = await runAs('learner', config, ['strategy_activate', { versionId: 'v1.2' }]);
  assert.deepEqual([act.status, act.result.code], ['rejected', 'wrong_status']);
  assert.equal((await strategyNow(config)).activeId, 'v1.0', 'the rollback stands');
  assert.equal((await versionOf('v1.0')).params.edgeBps, 50);
});

test('a version measured against another than the active one is refused stale_parent: the learner\'s and the operator\'s activation, and its shadow trial', async () => {
  const config = await strategyWorld({ LEARN_AUTO_ALLOWED: 'true' });
  await patchState(db, { 'switches.learning': true });
  // v1.0 is active; v1.3 and v1.4 were made against v1.1 (rolled back since, say).
  await putVersion(config, 'v1.3', { status: 'proposed', parentId: 'v1.1' });
  await putVersion(config, 'v1.4', { parentId: 'v1.1' });
  const [byLearner] = await runAs('learner', config, ['strategy_activate', { versionId: 'v1.3' }]);
  const [byOperator] = await run(config, ['strategy_activate', { versionId: 'v1.3' }]);
  await db.collection('strategies').updateOne({ _id: 'v1.3' }, { $set: { status: 'rejected' } }); // no proposal waiting
  const [shadow] = await runAs('learner', config, ['strategy_shadow', { versionId: 'v1.4' }]);
  assert.deepEqual(codes([byLearner, byOperator, shadow]), [['rejected', 'stale_parent'], ['rejected', 'stale_parent'], ['rejected', 'stale_parent']]);
  assert.match(byOperator.result.message, /v1\.3 was measured against v1\.1, but v1\.0 is active/);
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.4')], ['active', 'candidate']);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.deepEqual(await learningEvents(), []);
});

// Final-review item 6: the agent refuses at plan time a version it would refuse to run (its
// loadStrategy and loadShadow validate against the ranges built around the stored v1.0).
test('a version that fails the agent\'s ranges is refused invalid_params: its shadow trial, its approval, and a rollback to it', async () => {
  const config = await strategyWorld({ LEARN_RANGE_EDGE_BPS: '10,55' }); // edgeBps 60 is out
  await putVersion(config, 'v1.1');
  const [shadow] = await runAs('learner', config, ['strategy_shadow', { versionId: 'v1.1' }]);
  await db.collection('strategies').updateOne({ _id: 'v1.1' }, { $set: { status: 'rejected' } });
  await putVersion(config, 'v1.2', { status: 'proposed' });
  const [approve] = await run(config, ['strategy_activate', { versionId: 'v1.2' }]);
  await db.collection('strategies').updateOne({ _id: 'v1.2' }, { $set: { status: 'rejected' } });
  await putVersion(config, 'v1.3', { status: 'retired', activatedAt: new Date(NOW - DAY), retiredAt: new Date(NOW - HOUR) });
  const [rollback] = await run(config, ['strategy_rollback', { toId: 'v1.3' }]);
  assert.deepEqual(codes([shadow, approve, rollback]), [['rejected', 'invalid_params'], ['rejected', 'invalid_params'], ['rejected', 'invalid_params']]);
  assert.match(approve.result.message, /v1\.2 fails the agent's ranges: .*edgeBps/);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.equal(await statusOf('v1.0'), 'active');
  assert.deepEqual(await learningEvents(), []);
});

test('plan-time validation uses the agent\'s ranges, built around the stored v1.0, not the current environment\'s', async () => {
  // v1.0 was seeded with EDGE_BPS 400 (its range widens to 400); the environment now says 50.
  await ensureBaseline(db, liveConfig({ EDGE_BPS: '400' }));
  const config = await strategyWorld();
  await putVersion(config, 'v1.1', { params: withParam(baselineParams(config), 'edgeBps', 350) });
  const [shadow] = await runAs('learner', config, ['strategy_shadow', { versionId: 'v1.1' }]);
  assert.equal(shadow.status, 'applied', 'valid around the stored v1.0, as loadShadow reads it');
});

// Final-review item 2: the agent's own rollback, made due by a loss limit during probation.
const DUE = { reason: 'loss_limit: daily_loss on the paper row', at: new Date(NOW - 60_000) };
const markDue = () => patchState(db, { 'strategy.rollbackDue': DUE });
// A state patch (patchState), not getState's upsert of the defaults.
const statePatch = (method, args) => !(args[1] && args[1].$setOnInsert);

test('while the agent\'s rollback is due, a probation pass and an activation are refused rollback_due and the marker stays', async () => {
  const config = await strategyWorld();
  await onProbation(config);
  await putVersion(config, 'v1.2', { status: 'proposed', parentId: 'v1.1' });
  await markDue();
  const before = await strategyNow(config);
  const [pass] = await runAs('learner', config, ['strategy_probation_pass', { versionId: 'v1.1' }]);
  const [approve] = await run(config, ['strategy_activate', { versionId: 'v1.2' }]);
  assert.deepEqual(codes([pass, approve]), [['rejected', 'rollback_due'], ['rejected', 'rollback_due']]);
  assert.match(pass.result.message, /loss_limit: daily_loss on the paper row/);
  assert.deepEqual(await strategyNow(config), before, 'the probation, and the marker, as they were');
  assert.deepEqual([await statusOf('v1.1'), await statusOf('v1.2')], ['active', 'proposed']);
  assert.deepEqual(await learningEvents(), []);
});

test('every strategy write but a rollback keeps the due rollback\'s marker; a rollback clears it', async () => {
  const config = await strategyWorld();
  await onProbation(config);
  // Contrived, to reach a whole-object write while the marker is set: a candidate in its trial.
  await putVersion(config, 'v1.3', { status: 'shadow', parentId: 'v1.1' });
  await patchState(db, { 'strategy.shadowId': 'v1.3' });
  await markDue();
  const [rejected] = await runAs('learner', config, ['strategy_reject', { versionId: 'v1.3', reason: 'the shadow lost to paper' }]);
  assert.equal(rejected.status, 'applied');
  const kept = await strategyNow(config);
  assert.equal(kept.shadowId, null, 'its strategy write landed');
  assert.deepEqual(kept.rollbackDue, DUE, 'and kept the marker');
  const [rb] = await run(config, ['strategy_rollback', { toId: 'v1.0' }]);
  assert.equal(rb.status, 'applied');
  assert.deepEqual(await strategyNow(config), NO_STRATEGY, 'the rollback is the write that clears it');
});

test('a saved probation pass replayed after the agent\'s own rollback is refused (stale_plan), not written over it', async () => {
  const config = await strategyWorld();
  await onProbation(config);
  const cmd = await insertCommand(db, { type: 'strategy_probation_pass', body: { versionId: 'v1.1' }, by: 'learner' });
  // The plan is saved, then the process dies at its state write.
  await assert.rejects(applyCommands({ db: failingWrites(db, 'state', statePatch), config, nowMs: NOW }), /the process died here/);
  assert.ok((await pendingCommands(db))[0].plan);
  // At the next start the due rollback is applied before the commands.
  assert.equal((await applyRollback({ db, config, nowMs: NOW + 5000, reason: DUE.reason, by: 'agent' })).status, 'applied');
  const [done] = await applyCommands({ db, config, nowMs: NOW + 5000 });
  assert.deepEqual([done.id, done.status, done.result.code], [cmd.id, 'rejected', 'stale_plan']);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY, 'v1.0 stays active: the pass did not restore v1.1');
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.1')], ['active', 'rolled_back']);
  assert.deepEqual((await learningEvents()).map((e) => e.reason), ['rolled_back']);
});

test('a saved probation pass replayed while a rollback is due is refused rollback_due; one whose state write landed is finished', async () => {
  const config = await strategyWorld();
  await onProbation(config);
  await insertCommand(db, { type: 'strategy_probation_pass', body: { versionId: 'v1.1' }, by: 'learner' });
  await assert.rejects(applyCommands({ db: failingWrites(db, 'state', statePatch), config, nowMs: NOW }), /the process died here/);
  await markDue();
  const [due] = await applyCommands({ db, config, nowMs: NOW + 5000 });
  assert.deepEqual([due.status, due.result.code], ['rejected', 'rollback_due']);
  assert.deepEqual((await strategyNow(config)).rollbackDue, DUE);
  assert.ok((await strategyNow(config)).probation, 'the probation goes on until the rollback');

  // Without a marker, a pass whose state write landed before the crash is finished as planned.
  await patchState(db, { 'strategy.rollbackDue': null });
  await insertCommand(db, { type: 'strategy_probation_pass', body: { versionId: 'v1.1' }, by: 'learner' });
  // It dies once its state write has landed, as it finishes the command.
  const finishing = (method) => method === 'findOneAndUpdate';
  await assert.rejects(applyCommands({ db: failingWrites(db, 'commands', finishing), config, nowMs: NOW + 10_000 }), /the process died here/);
  assert.equal((await strategyNow(config)).probation, null, 'its state write landed');
  const [finished] = await applyCommands({ db, config, nowMs: NOW + 15_000 });
  assert.equal(finished.status, 'applied');
  assert.deepEqual((await learningEvents()).map((e) => [e.reason, e.versionId]), [['probation_passed', 'v1.1']]);
});

test('applyRollback: the agent\'s own rollback during probation, by the agent with its trigger, with no command', async () => {
  const config = await strategyWorld();
  await onProbation(config);
  const out = await applyRollback({ db, config, nowMs: NOW, reason: 'loss_limit', by: 'agent' });
  assert.equal(out.status, 'applied');
  assert.deepEqual(out.result.strategy, NO_STRATEGY);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.1')], ['active', 'rolled_back']);
  assert.equal((await versionOf('v1.1')).reason, 'loss_limit');
  assert.deepEqual(await learningEvents(), [{ reason: 'rolled_back', versionId: 'v1.0', cycleId: null, detail: { fromId: 'v1.1', reason: 'loss_limit', by: 'agent', rejected: [] } }]);
  assert.deepEqual((await eventsAfter(db, 0)).filter((e) => e.type === 'status').map((e) => e.data.reason), ['strategy_rollback']);
  assert.equal(await db.collection('commands').countDocuments(), 0, 'it queues nothing');
  // No probation now, and nothing retired: there is nothing to return to.
  const again = await applyRollback({ db, config, nowMs: NOW + 5000, reason: 'loss_limit', by: 'agent' });
  assert.deepEqual([again.status, again.result.code], ['rejected', 'no_rollback_target']);
  assert.equal((await learningEvents()).length, 1);
});

// Stage 2 parked item 1: a LEARN_RANGE_* narrowed during a probation can make the previous version
// fail the agent's ranges; the agent then rolls back to v1.0, named as toId.
test('applyRollback takes a toId: the agent\'s own rollback to v1.0 when the previous version fails its ranges', async () => {
  const config = await strategyWorld({ LEARN_RANGE_EDGE_BPS: '10,55' }); // edgeBps 60 is out
  await retire('v1.0', NOW - 2 * DAY);
  await putVersion(config, 'v1.1', { status: 'retired', activatedAt: new Date(NOW - 2 * DAY), retiredAt: new Date(NOW - HOUR) });
  await putVersion(config, 'v1.2', { status: 'active', activatedAt: new Date(NOW - HOUR), parentId: 'v1.1', params: withParam(baselineParams(config), 'edgeBps', 52) });
  await setStrategy({ activeId: 'v1.2', shadowId: 'v1.1', shadowStartedAt: new Date(NOW - HOUR), probation: { previousId: 'v1.1', until: new Date(NOW + 47 * HOUR) } });
  await markDue();
  const refused = await applyRollback({ db, config, nowMs: NOW, reason: DUE.reason, by: 'agent' });
  assert.deepEqual([refused.status, refused.result.code], ['rejected', 'invalid_params']);
  assert.match(refused.result.message, /v1\.1 fails the agent's ranges: edgeBps: 60 is outside 10 to 55/);

  const out = await applyRollback({ db, config, nowMs: NOW, reason: DUE.reason, by: 'agent', toId: 'v1.0' });
  assert.equal(out.status, 'applied');
  assert.deepEqual(out.result.versions, [{ id: 'v1.2', from: 'active', to: 'rolled_back' }, { id: 'v1.0', from: 'retired', to: 'active' }]);
  assert.deepEqual(await strategyNow(config), NO_STRATEGY, 'the probation is over, and the marker is gone with it');
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.1'), await statusOf('v1.2')], ['active', 'retired', 'rolled_back']);
  assert.equal((await versionOf('v1.2')).reason, DUE.reason);
  assert.deepEqual(await learningEvents(), [{ reason: 'rolled_back', versionId: 'v1.0', cycleId: null, detail: { fromId: 'v1.2', reason: DUE.reason, by: 'agent', rejected: [] } }]);
  assert.equal(await db.collection('commands').countDocuments(), 0, 'it queues nothing');
});

test('the agent leaves learning_run pending for the learner and applies the commands around it', async () => {
  const config = liveConfig();
  const done = await run(config, ['pause', { reason: 'x' }], ['learning_run', {}], ['resume', {}]);
  assert.deepEqual(done.map((c) => [c.type, c.status]), [['pause', 'applied'], ['resume', 'applied']]);
  const [learn] = await pendingCommands(db, { types: ['learning_run'] });
  assert.equal(learn.status, 'pending');
  assert.deepEqual(await applyCommands({ db, config, nowMs: NOW + 5000 }), [], 'never applied, however often the agent looks');
  assert.equal(planCommand(learn, { state: await getState(db, config), config, nowMs: NOW }).reject.code, 'learner_only');
});

test('a strategy command cut short after the state was written is finished from its saved plan on the next pass', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1', { status: 'proposed' });
  const cmd = await insertCommand(db, { type: 'strategy_activate', body: { versionId: 'v1.1' }, by: 'ab12cd34' });
  // The process dies at its first version write: the state is written, no version is relabelled.
  await assert.rejects(applyCommands({ db: failingWrites(db, 'strategies'), config, nowMs: NOW }), /the process died here/);
  const [stuck] = await pendingCommands(db);
  assert.equal(stuck.id, cmd.id);
  assert.ok(stuck.plan, 'the plan was saved before anything was written');
  assert.equal((await strategyNow(config)).activeId, 'v1.1');
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.1')], ['active', 'proposed']);
  // The next pass does the same writes: no new plan from the half-written documents.
  const [done] = await applyCommands({ db, config, nowMs: NOW + 5000 });
  assert.equal(done.status, 'applied');
  assert.deepEqual([await statusOf('v1.0'), await statusOf('v1.1')], ['retired', 'active']);
  assert.deepEqual([(await versionOf('v1.0')).retiredAt, (await versionOf('v1.1')).activatedAt], [new Date(NOW), new Date(NOW)], 'the times saved in the plan, not the replay\'s');
  assert.deepEqual(await strategyNow(config), { activeId: 'v1.1', shadowId: 'v1.0', shadowStartedAt: new Date(NOW), probation: { previousId: 'v1.0', until: new Date(NOW + 48 * HOUR) } });
  assert.deepEqual((await learningEvents()).map((e) => e.reason), ['activated']);
});

test('a strategy command finished by someone else before its plan is saved is left alone: nothing is written', async () => {
  const config = await strategyWorld();
  await putVersion(config, 'v1.1');
  await insertCommand(db, { type: 'strategy_shadow', body: { versionId: 'v1.1' }, by: 'learner' });
  // `db` as the agent sees it, except that the command is finished elsewhere just before its plan is saved.
  const racing = dbOverriding(db, 'commands', 'updateOne', async (call, [filter, ...args]) => {
    await finishCommand(db, filter.id, { status: 'rejected', result: { code: 'elsewhere' } });
    return call(filter, ...args);
  });
  assert.deepEqual(await applyCommands({ db: racing, config, nowMs: NOW }), []);
  assert.equal(await statusOf('v1.1'), 'candidate');
  assert.deepEqual(await strategyNow(config), NO_STRATEGY);
  assert.deepEqual(await eventsAfter(db, 0), [], 'no status event, no learning event');
});

test('only the operator\'s commands change the switches, the limits, a pause or a kill: the learner\'s, the agent\'s and an unknown sender\'s are refused operator_only', async () => {
  const config = liveConfig({ LIVE_SWAPS_ALLOWED: 'true' });
  await getState(db, config);
  await patchState(db, { kill: { reason: 'drawdown', at: new Date(NOW), by: 'agent' } });
  const before = await getState(db, config);
  const asLearner = await runAs('learner', config,
    ['live', { swaps: true }],
    ['limits', { maxTradePct: 1 }],
    ['resume', { confirm: 'resume-after-kill' }],
    ['pause', { reason: 'x' }]);
  assert.deepEqual(codes(asLearner), Array(4).fill(['rejected', 'operator_only']));
  for (const by of ['agent', null, 'someone', 'AB12CD34']) {
    assert.deepEqual(codes(await runAs(by, config, ['live', { swaps: true }])), [['rejected', 'operator_only']], String(by));
  }
  assert.deepEqual(await getState(db, config), before, 'nothing changed');
  assert.equal((await run(config, ['live', { swaps: true }]))[0].status, 'applied', 'the operator\'s own is applied');
});

test('an activation from any sender but the operator gets the learner\'s gates, and its learning event never says operator', async () => {
  const off = await strategyWorld();
  await putVersion(off, 'v1.1', { status: 'proposed' });
  for (const by of ['agent', null, 'someone', 'AB12CD34']) {
    assert.deepEqual(codes(await runAs(by, off, ['strategy_activate', { versionId: 'v1.1' }])), [['rejected', 'not_allowed_by_env']], String(by));
  }
  const on = liveConfig({ LEARN_AUTO_ALLOWED: 'true' });
  assert.deepEqual(codes(await runAs('someone', on, ['strategy_activate', { versionId: 'v1.1' }])), [['rejected', 'learning_off']]);
  await patchState(db, { 'switches.learning': true });
  assert.equal((await runAs('someone', on, ['strategy_activate', { versionId: 'v1.1' }]))[0].status, 'applied');
  assert.deepEqual((await learningEvents()).map((e) => e.detail.by), ['unknown']);
});

// ---- trade_settle (hardening Task 3): the operator settles a stuck live trade ----

// A live buy paying 1000 for an expected 5000 (at least 4900), still pending; STUCK marks it stuck.
const TRADE = { mode: 'live', side: 'buy', status: 'pending', amountInRaw: '1000', expectedOutRaw: '5000', minOutRaw: '4900', impactBps: 1, txHash: `0x${'ab'.repeat(32)}` };
const STUCK = { stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10 };
// Each trade has its own decision, and its swap's ledger row has the status `row` (null: no row).
let nextDecisionId = 500;
async function putTrade(over = {}, row = 'mined') {
  const t = await insertTrade(db, { decisionId: (nextDecisionId += 1), at: new Date(NOW), ...TRADE, ...over });
  if (row) await createSendsRepo(db).recordSend({ cycleId: `trade:${t.decisionId}`, leg: 'swap', step: 'swap', status: row, hash: TRADE.txHash, nonce: 1, dryRun: false, from: null });
  return t;
}
const settleBody = (tradeId, amountOutRaw = '5000') => ({ tradeId, amountOutRaw, reason: 'read on the explorer' });

// Each trade_settle in `bodies` from `by`, applied with a settleTrade that records what it is given
// and answers `answer(body)` ({ result } or { reject }). `log` is passed to applyCommands.
async function settleAs(by, config, bodies, answer = (b) => ({ result: { tradeId: b.tradeId, status: 'filled' } }), { log = null, after = [] } = {}) {
  await getState(db, config);
  for (const body of bodies) await insertCommand(db, { type: 'trade_settle', body, by });
  for (const [type, body] of after) await insertCommand(db, { type, body, by });
  const calls = [];
  const settleTrade = async (body) => { calls.push(body); return answer(body); };
  return { done: await applyCommands({ db, config, nowMs: NOW, settleTrade, log }), calls };
}

test('validateCommand trade_settle: a trade id, the amount received as a decimal string over 0, and a reason', () => {
  const config = liveConfig();
  const ok = { tradeId: 7, amountOutRaw: '0012345', reason: '  read on the explorer ' };
  assert.deepEqual(validateCommand('trade_settle', ok, config), { ok: true, body: { tradeId: 7, amountOutRaw: '12345', reason: 'read on the explorer' } });
  for (const amountOutRaw of [undefined, null, 12345, '0', '000', '-5', '1.5', '1e3', ' 12', '0x10', '']) {
    const r = validateCommand('trade_settle', { ...ok, amountOutRaw }, config);
    assert.deepEqual([r.ok, r.status, r.code], [false, 400, 'invalid_amount'], String(amountOutRaw));
  }
  for (const tradeId of [undefined, null, 0, -1, 1.5, '7', 2 ** 53]) {
    assert.equal(validateCommand('trade_settle', { ...ok, tradeId }, config).code, 'bad_request', String(tradeId));
  }
  assert.equal(validateCommand('trade_settle', { tradeId: 7, amountOutRaw: '1' }, config).code, 'bad_request', 'reason is required, as for kill');
  assert.equal(validateCommand('trade_settle', { ...ok, reason: '  ' }, config).code, 'bad_request');
  assert.equal(validateCommand('trade_settle', { ...ok, reason: 'x'.repeat(201) }, config).code, 'bad_request');
  assert.equal(validateCommand('trade_settle', { ...ok, gasWei: '1' }, config).code, 'bad_request');
});

test('trade_settle is refused at the agent for an unknown trade, one not stuck, one already settled, and an amount under minOutRaw or 10 times it; nothing is settled', async () => {
  const config = liveConfig();
  const stuck = await putTrade(STUCK);
  const pendingOnly = await putTrade();
  const paper = await putTrade({ mode: 'paper', status: 'filled' });
  const filled = await putTrade({ status: 'filled' });
  const before = await db.collection('trades').find().sort({ id: 1 }).toArray();
  const { done, calls } = await settleAs('ab12cd34', config, [
    settleBody(999),
    settleBody(paper.id),
    settleBody(pendingOnly.id),
    settleBody(filled.id),
    settleBody(stuck.id, '4899'), // under minOutRaw: the router would have reverted it
    settleBody(stuck.id, '49500'), // 4950 with a digit appended: at least 10 × minOutRaw
    settleBody(stuck.id, '49000'), // exactly 10 × minOutRaw
  ]);
  assert.deepEqual(codes(done), [
    ['rejected', 'unknown_trade'], ['rejected', 'not_stuck'], ['rejected', 'not_stuck'], ['rejected', 'already_settled'],
    ['rejected', 'invalid_amount'], ['rejected', 'invalid_amount'], ['rejected', 'invalid_amount'],
  ]);
  assert.match(done[4].result.message, /under the trade's minOutRaw 4900/);
  assert.match(done[5].result.message, /10 times the trade's minOutRaw 4900/);
  assert.deepEqual(calls, [], 'settleTrade was never asked');
  assert.deepEqual(await db.collection('trades').find().sort({ id: 1 }).toArray(), before);
  // minOutRaw itself is allowed, and anything under 10 times it (an expectedOutRaw far below makes no difference).
  const edges = await settleAs('ab12cd34', config, [settleBody(stuck.id, '4900'), settleBody(stuck.id, '48999')]);
  assert.deepEqual(edges.done.map((c) => c.status), ['applied', 'applied']);
});

test('trade_settle fails closed on a stored minOutRaw that is missing, malformed or 0: invalid_amount', async () => {
  const config = liveConfig();
  const ids = [];
  for (const minOutRaw of [undefined, null, '', 'abc', '-1', '0', 4900]) ids.push((await putTrade({ ...STUCK, minOutRaw })).id);
  const { done, calls } = await settleAs('ab12cd34', config, ids.map((id) => settleBody(id)));
  assert.deepEqual(codes(done), ids.map(() => ['rejected', 'invalid_amount']));
  assert.match(done[0].result.message, /no minOutRaw over 0/);
  assert.deepEqual(calls, []);
});

test('trade_settle is refused swap_not_mined unless its swap\'s ledger row is mined: reverted, dropped, refused, still sent, or no row', async () => {
  const config = liveConfig();
  const cases = [
    ['reverted', /swap reverted: the agent books it reverted from its receipt/], ['dropped', /swap was dropped: it never ran/], ['refused', /swap was refused/],
    ['sent', /swap is still sent: the agent settles the send first/], [null, /swap has no ledger row: it never went out/],
  ];
  const ids = [];
  for (const [row] of cases) ids.push((await putTrade(STUCK, row)).id);
  const { done, calls } = await settleAs('ab12cd34', config, ids.map((id) => settleBody(id)));
  assert.deepEqual(codes(done), ids.map(() => ['rejected', 'swap_not_mined']));
  cases.forEach(([row, why], i) => assert.match(done[i].result.message, why, String(row)));
  assert.deepEqual(calls, [], 'settleTrade was never asked');
});

test('trade_settle is the operator\'s: the learner, the agent and an unknown sender are refused operator_only, and nothing is settled', async () => {
  const config = liveConfig();
  const t = await putTrade(STUCK);
  for (const by of ['learner', 'agent', null, 'someone', 'AB12CD34']) {
    const { done, calls } = await settleAs(by, config, [settleBody(t.id)]);
    assert.deepEqual(codes(done), [['rejected', 'operator_only']], String(by));
    assert.deepEqual(calls, [], String(by));
  }
  assert.equal((await db.collection('trades').findOne({ id: t.id })).status, 'pending');
});

test('trade_settle hands the stuck trade to settleTrade and records its result; a refusal it answers (settled meanwhile, a swap not mined) rejects the command', async () => {
  const config = liveConfig();
  const t = await putTrade(STUCK);
  const before = await getState(db, config);
  const result = { tradeId: t.id, status: 'filled', amountOutRaw: '5000', gasWei: '0', note: 'settled by the operator' };
  const first = await settleAs('ab12cd34', config, [settleBody(t.id)], () => ({ result }));
  assert.deepEqual(first.calls, [settleBody(t.id)]);
  assert.deepEqual(first.done, [{ id: 1, type: 'trade_settle', status: 'applied', result }]);
  const [status] = (await eventsAfter(db, 0)).filter((e) => e.type === 'status');
  assert.deepEqual(status.data.command, { id: 1, type: 'trade_settle', status: 'applied', result });
  // Still pending and stuck when planned, but settleTrade refuses: it settled meanwhile (by its
  // receipt, or another command), or its swap's ledger row is not mined.
  for (const code of ['already_settled', 'swap_not_mined']) {
    const reject = { code, message: `trade #${t.id}: ${code}` };
    const again = await settleAs('ab12cd34', config, [settleBody(t.id)], () => ({ reject }));
    assert.deepEqual(again.done.map((c) => [c.status, c.result]), [['rejected', reject]]);
  }
  assert.deepEqual(await getState(db, config), before, 'trade_settle never writes the state');
});

test('a throw from settleTrade never leaves applyCommands: it is logged, the settle is rejected settle_failed, and a kill queued behind it applies', async () => {
  const config = liveConfig();
  const t = await putTrade(STUCK);
  const log = quietLog();
  const { done, calls } = await settleAs('ab12cd34', config, [settleBody(t.id)], () => { throw new Error('mongo down'); }, { log, after: [['kill', { reason: 'stop now' }]] });
  assert.equal(calls.length, 1);
  assert.deepEqual(done.map((c) => [c.type, c.status, c.result.code ?? null]), [['trade_settle', 'rejected', 'settle_failed'], ['kill', 'applied', null]]);
  assert.match(done[0].result.message, new RegExp(`settling trade #${t.id} failed: mongo down`));
  assert.equal((await getState(db, config)).kill.reason, 'stop now');
  assert.ok(log.lines.some((l) => l.level === 'error' && /settling trade #\d+ failed: mongo down/.test(l.message)));
  assert.deepEqual(await pendingCommands(db), [], 'both finished');
});

test('without a settleTrade (no chain reads to settle with), a trade_settle the agent would apply stays pending, and the commands around it apply', async () => {
  const config = liveConfig();
  const t = await putTrade(STUCK);
  await getState(db, config);
  await insertCommand(db, { type: 'pause', body: { reason: 'x' }, by: 'ab12cd34' });
  await insertCommand(db, { type: 'trade_settle', body: settleBody(t.id), by: 'ab12cd34' });
  await insertCommand(db, { type: 'trade_settle', body: settleBody(t.id), by: 'learner' });
  await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  const done = await applyCommands({ db, config, nowMs: NOW });
  assert.deepEqual(done.map((c) => [c.id, c.type, c.status]), [[1, 'pause', 'applied'], [3, 'trade_settle', 'rejected'], [4, 'resume', 'applied']]);
  assert.deepEqual((await pendingCommands(db)).map((c) => c.id), [2]);
});

// ---- the band commands (stage 3 spec §A10.4, Task 14) ----

{
  const bandConfig = liveConfig({ BANDS_MAX_PCT: '40' });

  test('the band commands validate their bodies (spec §A10.4)', () => {
    assert.deepEqual(validateCommand('bands_on', { on: true }, bandConfig), { ok: true, body: {} });
    assert.deepEqual(validateCommand('bands_on', {}, bandConfig), { ok: true, body: {} });
    assert.equal(validateCommand('bands_on', { on: false }, bandConfig).ok, false);
    assert.deepEqual(validateCommand('bands_off', { on: false, reason: ' too thin ' }, bandConfig), { ok: true, body: { reason: 'too thin' } });
    assert.equal(validateCommand('bands_off', { on: false }, bandConfig).code, 'bad_request');
    assert.equal(validateCommand('bands_remove_all', { reason: 'x'.repeat(201) }, bandConfig).ok, false);
    assert.equal(validateCommand('bands_remove_all', { reason: 'x', more: 1 }, bandConfig).message, 'unknown field "more"');
    assert.deepEqual(validateCommand('pause', { reason: 'm', removeBands: true }, bandConfig), { ok: true, body: { reason: 'm', removeBands: true } });
    assert.deepEqual(validateCommand('pause', { reason: 'm', removeBands: false }, bandConfig), { ok: true, body: { reason: 'm' } });
    assert.equal(validateCommand('pause', { reason: 'm', removeBands: 'yes' }, bandConfig).ok, false);
    assert.equal(validateCommand('kill', { reason: 'm', removeBands: true }, bandConfig).ok, false, 'a kill removes the bands anyway');
  });

  test('bands_remove_all and bands_off apply under a kill, persist the removal, and post it through the tick\'s hook', async () => {
    await getState(db, bandConfig);
    await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
    await insertCommand(db, { type: 'bands_remove_all', body: { reason: 'checking' }, by: 'ab12cd34' });
    const asked = [];
    const [done] = await applyCommands({ db, config: bandConfig, nowMs: NOW, bandRemoval: async (reason) => { asked.push(reason); return 'posted'; } });
    assert.deepEqual([done.status, done.result], ['applied', { removal: 'posted' }]);
    assert.deepEqual(asked, ['bands_remove_all']);
    const s = await getState(db, bandConfig);
    assert.deepEqual([s.bands.hold.reason, s.bands.hold.by, s.bands.removeDue.reason], ['bands_remove_all', 'operator', 'bands_remove_all']);
    await insertCommand(db, { type: 'bands_off', body: { reason: 'off' }, by: 'ab12cd34' });
    const [off] = await applyCommands({ db, config: bandConfig, nowMs: NOW });
    assert.deepEqual(off.result, { removal: 'due' }, 'without the hook the removal stays due');
    const s2 = await getState(db, bandConfig);
    assert.deepEqual([s2.switches.bands, s2.bands.removeDue.reason, s2.bands.removeDue.returnCapital], [false, 'bands_off', true]);
  });

  test('bands_on switches paper bands on and clears the hold, naming what it cleared', async () => {
    await getState(db, bandConfig);
    await patchState(db, { 'switches.bands': false, 'bands.hold': { reason: 'self_cross', at: new Date(NOW), by: 'agent' } });
    await insertCommand(db, { type: 'bands_on', body: {}, by: 'ab12cd34' });
    const [on] = await applyCommands({ db, config: bandConfig, nowMs: NOW });
    assert.deepEqual(on.result, { cleared: ['bands_off', 'self_cross'] });
    const s = await getState(db, bandConfig);
    assert.deepEqual([s.switches.bands, s.bands.hold], [true, null]);
  });

  test('a pause with removeBands persists the removal (review M19); a hook that throws leaves it due', async () => {
    await getState(db, bandConfig);
    await insertCommand(db, { type: 'pause', body: { reason: 'm', removeBands: true }, by: 'ab12cd34' });
    const [p] = await applyCommands({ db, config: bandConfig, nowMs: NOW, log: quietLog(), bandRemoval: async () => { throw new Error('db down'); } });
    assert.deepEqual(p.result, { paused: true, removal: 'due' });
    assert.equal((await getState(db, bandConfig)).bands.removeDue.reason, 'operator_pause');
  });

  test('the learner cannot send a band command', async () => {
    await getState(db, bandConfig);
    await insertCommand(db, { type: 'bands_off', body: { reason: 'x' }, by: 'learner' });
    const [r] = await applyCommands({ db, config: bandConfig, nowMs: NOW });
    assert.deepEqual([r.status, r.result.code], ['rejected', 'operator_only']);
  });
}

// ---- the band commands: the Task 14 amendments, order, authority and the switches ----

{
  const bandConfig = liveConfig({ BANDS_MAX_PCT: '40' });
  const OP = 'ab12cd34';
  const due = (reason, returnCapital = false) => ({ reason, at: new Date(NOW - 60_000), alertedAt: new Date(NOW - 30_000), returnCapital });
  // applyCommands with a hook that records each call and what removeDue held at that moment.
  async function applyRecorded(answer = 'due', extra = {}) {
    const calls = [];
    const bandRemoval = async (reason) => {
      calls.push({ reason, removeDue: (await getState(db, bandConfig)).bands.removeDue });
      return answer;
    };
    return { done: await applyCommands({ db, config: bandConfig, nowMs: NOW, bandRemoval, ...extra }), calls };
  }

  test('each removing command writes its removal to removeDue before it calls the hook, which does not write it (Task 14 amendment)', async () => {
    const cases = [
      ['bands_off', { reason: 'off' }, 'bands_off', true],
      ['bands_remove_all', { reason: 'all' }, 'bands_remove_all', false],
      ['pause', { reason: 'm', removeBands: true }, 'operator_pause', false],
    ];
    for (const [type, body, reason, returnCapital] of cases) {
      await clearDatabase(db);
      await getState(db, bandConfig);
      await insertCommand(db, { type, body, by: OP });
      const { done, calls } = await applyRecorded('nothing_to_remove');
      assert.equal(calls.length, 1, `${type}: the hook is asked once`);
      assert.equal(calls[0].reason, reason, type);
      assert.deepEqual(calls[0].removeDue, { reason, at: new Date(NOW), alertedAt: null, returnCapital }, `${type}: the removal was in removeDue when the hook ran`);
      assert.equal(done[0].result.removal, 'nothing_to_remove', type);
    }
  });

  test('a hook that throws is logged as a warning naming the removal, the removal stays due, and the commands after it apply', async () => {
    await getState(db, bandConfig);
    await insertCommand(db, { type: 'bands_remove_all', body: { reason: 'all' }, by: OP });
    await insertCommand(db, { type: 'kill', body: { reason: 'k' }, by: OP });
    const log = quietLog();
    const done = await applyCommands({ db, config: bandConfig, nowMs: NOW, log, bandRemoval: async () => { throw new Error('db down'); } });
    assert.deepEqual(done.map((c) => [c.type, c.status, c.result]), [['bands_remove_all', 'applied', { removal: 'due' }], ['kill', 'applied', { killed: true }]]);
    assert.deepEqual(log.lines.filter((l) => l.level === 'warn').map((l) => l.message), ['posting the band removal (bands_remove_all) failed: db down; it stays due']);
    assert.equal((await getState(db, bandConfig)).bands.removeDue.reason, 'bands_remove_all');
  });

  test('a command that removes nothing never asks the hook: a pause without removeBands, bands_on, a kill', async () => {
    await getState(db, bandConfig);
    for (const [type, body] of [['pause', { reason: 'm' }], ['bands_on', {}], ['kill', { reason: 'k' }]]) await insertCommand(db, { type, body, by: OP });
    const { done, calls } = await applyRecorded('posted');
    assert.deepEqual(done.map((c) => [c.type, c.status]), [['pause', 'applied'], ['bands_on', 'applied'], ['kill', 'applied']]);
    assert.deepEqual(done.map((c) => c.result.removal), [undefined, undefined, undefined]);
    assert.deepEqual(calls, []);
    assert.equal((await getState(db, bandConfig)).bands.removeDue, null);
  });

  test('bands_on clears a removal still due for bands_off, bands_remove_all or a self-cross, which it lifts (Task 14 amendment)', async () => {
    const cases = [
      [{ 'switches.bands': false, 'bands.removeDue': due('bands_off', true) }, ['bands_off']],
      [{ 'bands.hold': { reason: 'bands_remove_all', at: new Date(NOW), by: 'operator' }, 'bands.removeDue': due('bands_remove_all') }, ['bands_remove_all']],
      [{ 'bands.hold': { reason: 'self_cross', at: new Date(NOW), by: 'agent' }, 'bands.removeDue': due('self_cross') }, ['self_cross']],
      [{ 'bands.removeDue': due('bands_off', true) }, ['bands_off']],
      // A hold with no reason is named 'hold', as removalTrigger names its removal.
      [{ 'bands.hold': { at: new Date(NOW), by: 'agent' }, 'bands.removeDue': due('hold') }, ['hold']],
    ];
    for (const [patch, cleared] of cases) {
      await clearDatabase(db);
      await getState(db, bandConfig);
      await patchState(db, patch);
      await insertCommand(db, { type: 'bands_on', body: {}, by: OP });
      const { done } = await applyRecorded();
      assert.deepEqual(done[0].result, { cleared }, JSON.stringify(patch));
      const s = await getState(db, bandConfig);
      assert.deepEqual([s.switches.bands, s.bands.hold, s.bands.removeDue], [true, null, null], JSON.stringify(patch));
    }
  });

  test('bands_on never clears a removal it does not lift: a pause\'s, a kill\'s, a market state\'s, an unvalued book\'s, a cap of 0', async () => {
    for (const reason of ['operator_pause', 'kill', 'daily_loss', 'state_unknown', 'book_unvalued', 'max_pct_zero', 'pool_tick_spacing']) {
      await clearDatabase(db);
      await getState(db, bandConfig);
      await patchState(db, { 'switches.bands': false, 'bands.removeDue': due(reason) });
      await insertCommand(db, { type: 'bands_on', body: {}, by: OP });
      const { done } = await applyRecorded();
      assert.deepEqual(done[0].result, { cleared: ['bands_off'] }, reason);
      const s = await getState(db, bandConfig);
      assert.deepEqual([s.switches.bands, s.bands.removeDue], [true, due(reason)], reason);
    }
  });

  test('a removing command never replaces a removal bands_on cannot lift, so a later bands_on cannot drop it; it replaces one bands_on lifts', async () => {
    await getState(db, bandConfig);
    await patchState(db, { 'bands.removeDue': due('operator_pause') });
    for (const [type, body] of [['bands_off', { reason: 'off' }], ['bands_remove_all', { reason: 'all' }], ['bands_on', {}]]) await insertCommand(db, { type, body, by: OP });
    const { done, calls } = await applyRecorded('due');
    assert.deepEqual(calls.map((c) => c.reason), ['bands_off', 'bands_remove_all'], 'each still asks the hook under its own reason');
    assert.deepEqual(done.map((c) => c.result), [{ removal: 'due' }, { removal: 'due' }, { cleared: ['bands_off', 'bands_remove_all'] }]);
    assert.deepEqual((await getState(db, bandConfig)).bands.removeDue, due('operator_pause'), 'the pause\'s removal is still due');

    await clearDatabase(db);
    await getState(db, bandConfig);
    await patchState(db, { 'switches.bands': false, 'bands.removeDue': due('bands_off', true) });
    await insertCommand(db, { type: 'pause', body: { reason: 'm', removeBands: true }, by: OP });
    await insertCommand(db, { type: 'bands_on', body: {}, by: OP });
    await applyRecorded('due');
    assert.deepEqual((await getState(db, bandConfig)).bands.removeDue, { reason: 'operator_pause', at: new Date(NOW), alertedAt: null, returnCapital: false }, 'the pause replaced the bands_off removal, and bands_on left it');
  });

  test('band commands apply once each, in id order: bands_off then bands_on ends on with nothing due; bands_on then bands_off ends off with the removal due', async () => {
    await getState(db, bandConfig);
    await insertCommand(db, { type: 'bands_off', body: { reason: 'off' }, by: OP });
    await insertCommand(db, { type: 'bands_on', body: {}, by: OP });
    const first = await applyRecorded('due');
    assert.deepEqual(first.done.map((c) => [c.id, c.type, c.result]), [[1, 'bands_off', { removal: 'due' }], [2, 'bands_on', { cleared: ['bands_off'] }]]);
    assert.equal(first.calls.length, 1);
    let s = await getState(db, bandConfig);
    assert.deepEqual([s.switches.bands, s.bands.removeDue], [true, null]);
    const again = await applyRecorded('due');
    assert.deepEqual([again.done, again.calls], [[], []], 'an applied command is never applied again');

    await insertCommand(db, { type: 'bands_on', body: {}, by: OP });
    await insertCommand(db, { type: 'bands_off', body: { reason: 'off again' }, by: OP });
    const second = await applyRecorded('due');
    assert.deepEqual(second.done.map((c) => [c.id, c.type]), [[3, 'bands_on'], [4, 'bands_off']]);
    s = await getState(db, bandConfig);
    assert.deepEqual([s.switches.bands, s.bands.removeDue.reason], [false, 'bands_off']);
    assert.deepEqual((await listCommands(db, { limit: 10 })).map((c) => c.status), ['applied', 'applied', 'applied', 'applied']);
  });

  test('the band commands and a removing pause are the operator\'s alone: the learner, the agent and an unknown sender are refused operator_only, the hook is never asked, and nothing is written', async () => {
    await getState(db, bandConfig);
    await patchState(db, { 'switches.bands': false, 'bands.hold': { reason: 'self_cross', at: new Date(NOW), by: 'agent' } });
    const before = await getState(db, bandConfig);
    const sent = [['bands_on', {}], ['bands_off', { reason: 'x' }], ['bands_remove_all', { reason: 'x' }], ['pause', { reason: 'x', removeBands: true }]];
    for (const by of ['learner', 'agent', 'someone', null]) for (const [type, body] of sent) await insertCommand(db, { type, body, by });
    const { done, calls } = await applyRecorded('posted');
    assert.equal(done.length, 16);
    assert.ok(done.every((c) => c.status === 'rejected' && c.result.code === 'operator_only'), JSON.stringify(done.map((c) => c.result)));
    assert.deepEqual(calls, []);
    assert.deepEqual(await getState(db, bandConfig), before);
  });

  test('a band body the routes never send is refused by validateCommand too: bands_off with on true, bands_on with a reason, remove-all with on', () => {
    assert.deepEqual(validateCommand('bands_off', { on: true, reason: 'x' }, bandConfig), { ok: false, status: 400, code: 'bad_request', message: 'on: false turns paper bands off' });
    assert.deepEqual(validateCommand('bands_on', { on: 'yes' }, bandConfig).message, 'on: true turns paper bands on');
    assert.equal(validateCommand('bands_on', { reason: 'x' }, bandConfig).message, 'unknown field "reason"');
    assert.equal(validateCommand('bands_remove_all', { on: false, reason: 'x' }, bandConfig).message, 'unknown field "on"');
    assert.equal(validateCommand('bands_off', [], bandConfig).message, 'the body must be a JSON object');
    assert.deepEqual(validateCommand('bands_on', null, bandConfig), { ok: true, body: {} });
  });

  test('nothing here turns a live switch on: the live command takes no bands key, and bands_on writes only the band switch and the band state', async () => {
    assert.deepEqual(validateCommand('live', { bands: true }, bandConfig), { ok: false, status: 400, code: 'bad_request', message: 'unknown field "bands"' });
    assert.equal(validateCommand('live', { bandsLive: true }, bandConfig).ok, false);
    assert.equal(validateCommand('bands_on', { on: true, live: true }, bandConfig).message, 'unknown field "live"');
    const plan = planCommand({ id: 1, type: 'bands_on', body: {}, by: OP }, { state: await getState(db, bandConfig), config: bandConfig, nowMs: NOW });
    assert.deepEqual(Object.keys(plan.patch).sort(), ['bands.hold', 'switches.bands']);
    for (const [type, body] of [['bands_off', { reason: 'x' }], ['bands_remove_all', { reason: 'x' }]]) {
      const p = planCommand({ id: 1, type, body, by: OP }, { state: await getState(db, bandConfig), config: bandConfig, nowMs: NOW });
      assert.ok(Object.keys(p.patch).every((k) => k === 'switches.bands' || k.startsWith('bands.')), `${type}: ${Object.keys(p.patch)}`);
      assert.notEqual(p.patch['switches.bands'], true, type);
    }
  });
}
