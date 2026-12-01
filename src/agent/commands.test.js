'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyCommands, validateCommand, limitBounds, clampLimits, modeOf, fundingLive } = require('./commands');
const { insertCommand, listCommands } = require('../db/commands');
const { getState, patchState } = require('../db/state');
const { savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { eventsAfter } = require('../db/events');
const { ensureIndexes } = require('../db/index');
const { startMongo } = require('../../test/helpers/mongo');
const { liveConfig } = require('../../test/helpers/liveWorld');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const DAY = 86_400_000;
const seedRow = (mode) => savePortfolio(db, mode, newPortfolio({ startQuoteRaw: 0n, day: '2026-12-01' }));
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await db.dropDatabase(); await ensureIndexes(db); });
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

test('clampLimits re-clamps stored limits to the environment: ceilings, floors, missing and malformed keys', () => {
  const config = liveConfig({ HARD_MAX_TRADE_PCT: '6', OPPOSITE_SIDE_GAP_SEC: '900', MAX_TRADE_QUOTE: '50' });
  const stored = { ...config.limits, maxTradePct: 9, oppositeSideGapSec: 600, minTradeGapSec: 120, maxTradeQuote: null, maxImpactBps: 'lots', legacy: 1 };
  delete stored.maxDrawdownPct;
  const { limits, changes } = clampLimits(stored, config);
  assert.equal(limits.maxTradePct, 6, 'above the lowered HARD_MAX_TRADE_PCT: its ceiling');
  assert.equal(limits.oppositeSideGapSec, 900, 'below its raised floor: the floor');
  assert.equal(limits.minTradeGapSec, 120, 'more careful than the floor: kept');
  assert.equal(limits.maxTradeQuote, 50, 'no cap is above MAX_TRADE_QUOTE: the cap');
  assert.equal(limits.maxImpactBps, 100, 'not a number: the environment value');
  assert.equal(limits.maxDrawdownPct, 15, 'missing: filled from the environment');
  assert.equal(limits.legacy, 1, 'an unknown key is left as it is');
  assert.deepEqual(changes.map((c) => c.key).sort(), ['maxDrawdownPct', 'maxImpactBps', 'maxTradePct', 'maxTradeQuote', 'oppositeSideGapSec']);
  assert.deepEqual(changes.find((c) => c.key === 'maxTradePct'), { key: 'maxTradePct', from: 9, to: 6, why: 'above its ceiling HARD_MAX_TRADE_PCT=6' });
  // Within every bound: nothing changes. No MAX_TRADE_QUOTE: a stored null (no cap) stands, a missing one is null.
  assert.deepEqual(clampLimits(limits, config).changes, []);
  const open = liveConfig();
  assert.deepEqual(clampLimits({ ...open.limits, maxTradeQuote: null }, open).changes, []);
  const { maxTradeQuote, ...noCap } = open.limits;
  const filled = clampLimits(noCap, open);
  assert.equal(filled.limits.maxTradeQuote, null);
  assert.deepEqual(filled.changes.map((c) => c.key), ['maxTradeQuote']);
  assert.deepEqual(clampLimits(undefined, open).limits, { ...open.limits });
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
  assert.deepEqual((await getState(db, config)).rebaseline, { drawdown: { commandId: confirmed.id, at: new Date(NOW), modes: ['paper', 'live'] } });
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
  assert.deepEqual(a.result, { switches: { swaps: true, funding: false, learning: false } });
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
  assert.deepEqual((await getState(db, config)).rebaseline, { daily: { commandId: r.id, at: new Date(NOW), modes: ['paper'] } });
  const [plain] = await run(config, ['pause', { reason: 'x' }], ['resume', {}]).then((x) => x.slice(1));
  assert.deepEqual(plain.result, { cleared: ['operator'] });
  assert.deepEqual((await getState(db, config)).rebaseline, { daily: { commandId: r.id, at: new Date(NOW), modes: ['paper'] } }, 'unchanged');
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

test('validateCommand limits: Object.prototype names, an empty body and bad values are all 400, never an empty or polluted command', () => {
  const config = liveConfig();
  const bodies = [{ constructor: 5 }, { toString: 1 }, { valueOf: 1 }, { hasOwnProperty: 1 }, JSON.parse('{"__proto__":5}'), {}, [], { maxTradePct: { x: 1 } }, JSON.parse('{"maxTradePct":1e999}')];
  for (const body of bodies) {
    const v = validateCommand('limits', body, config);
    assert.equal(v.ok, false, JSON.stringify(body));
    assert.deepEqual([v.status, v.code], [400, 'bad_request'], JSON.stringify(body));
  }
});
