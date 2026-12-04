'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyCommands, validateCommand, planCommand } = require('./commands');
const { planSupport, supportOffPatch } = require('./supportCommands');
const { insertCommand, listCommands } = require('../db/commands');
const { getState, patchState } = require('../db/state');
const { EVENT_TYPES } = require('../db/events');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig } = require('../../test/helpers/liveWorld');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const AT = new Date(NOW);
const allowed = liveConfig({ SUPPORT_MODE_ALLOWED: 'true' });
const ON = {
  on: true, since: new Date(NOW - 60_000), startQuote: 1000, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: 1000, mode: 'paper',
  by: 'ab12cd34', at: new Date(NOW - 120_000), offAt: null, offReason: null, fundingKeys: [],
};

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

test('validateCommand support: { on } only; on needs SUPPORT_MODE_ALLOWED (422 support_not_allowed); off is always accepted', () => {
  const off = liveConfig();
  assert.deepEqual(validateCommand('support', { on: true }, allowed), { ok: true, body: { on: true } });
  assert.deepEqual(validateCommand('support', { on: false }, off), { ok: true, body: { on: false } });
  assert.deepEqual(validateCommand('support', { on: true }, off), { ok: false, status: 422, code: 'support_not_allowed', message: 'SUPPORT_MODE_ALLOWED is not true on this deployment' });
  for (const body of [{}, { on: 'true' }, { on: 1 }, { on: true, budgetPct: 20 }, null, []]) {
    const v = validateCommand('support', body, allowed);
    assert.deepEqual([v.ok, v.status], [false, 400], JSON.stringify(body));
  }
  assert.ok(EVENT_TYPES.includes('support'));
});

test('planSupport: on stores a fresh support with the budget and no start yet; on again, off again, and on while killed do not', () => {
  assert.deepEqual(planSupport({ on: true }, { state: { kill: null }, config: allowed, at: AT, by: 'ab12cd34' }), {
    patch: {
      support: {
        on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
        by: 'ab12cd34', at: AT, offAt: null, offReason: null, fundingKeys: [],
      },
    },
    result: { on: true, budgetPct: 10 },
  });
  assert.deepEqual(planSupport({ on: true }, { state: { support: ON }, config: allowed, at: AT, by: 'ab12cd34' }), { patch: {}, result: { on: true, unchanged: true } }, 'the budget is never refreshed');
  assert.deepEqual(planSupport({ on: false }, { state: {}, config: allowed, at: AT }), { patch: {}, result: { on: false, unchanged: true } });
  const spent = { ...ON, on: false, offAt: AT, offReason: 'budget_spent' };
  assert.deepEqual(planSupport({ on: false }, { state: { support: spent }, config: allowed, at: AT }), { patch: {}, result: { on: false, unchanged: true } });
  assert.equal(planSupport({ on: true }, { state: { kill: { reason: 'x' } }, config: allowed, at: AT }).reject.code, 'killed');
  assert.equal(planCommand({ type: 'support', body: { on: false }, by: 'learner' }, { state: {}, config: allowed, nowMs: NOW }).reject.code, 'operator_only');
});

test('off, and any kill, turn it off with when and why; an unreadable support is already off', () => {
  assert.deepEqual(planSupport({ on: false }, { state: { support: ON }, config: allowed, at: AT }), {
    patch: { 'support.on': false, 'support.offAt': AT, 'support.offReason': 'operator' }, result: { on: false, offReason: 'operator' }, supportEvent: true,
  });
  const kill = { type: 'kill', body: { reason: 'odd fills' }, by: 'ab12cd34' };
  assert.deepEqual(planCommand(kill, { state: { support: ON }, config: allowed, nowMs: NOW }), {
    patch: { kill: { reason: 'odd fills', at: AT, by: 'ab12cd34' }, 'support.on': false, 'support.offAt': AT, 'support.offReason': 'kill' },
    result: { killed: true },
    supportEvent: true,
  });
  assert.deepEqual(planCommand(kill, { state: {}, config: allowed, nowMs: NOW }), {
    patch: { kill: { reason: 'odd fills', at: AT, by: 'ab12cd34' } }, result: { killed: true },
  }, 'without support mode a kill is what it was');
  assert.deepEqual(supportOffPatch({ support: { on: true, budgetPct: 'ten' } }, 'kill', AT), {});
  assert.deepEqual(supportOffPatch({ support: 'on' }, 'kill', AT), {});
  assert.deepEqual(supportOffPatch(null, 'kill', AT), {});
});

test('applyCommands: on, then off, each finished with its result; the off sends a status, then a support event', async () => {
  await getState(db, allowed);
  await insertCommand(db, { type: 'support', body: { on: true }, by: 'ab12cd34' });
  await applyCommands({ db, config: allowed, nowMs: NOW });
  let s = (await getState(db, allowed)).support;
  assert.deepEqual([s.on, s.since, s.startQuote, s.budgetPct, s.by, s.at], [true, null, null, 10, 'ab12cd34', AT]);
  assert.deepEqual((await listCommands(db, { limit: 1 }))[0].result, { on: true, budgetPct: 10 });
  assert.equal(await db.collection('events').countDocuments({ type: 'support' }), 0, 'no support event until its start is fixed');

  await insertCommand(db, { type: 'support', body: { on: false }, by: 'ab12cd34' });
  await applyCommands({ db, config: liveConfig(), nowMs: NOW + 5000 });
  s = (await getState(db, allowed)).support;
  assert.deepEqual([s.on, s.offAt, s.offReason], [false, new Date(NOW + 5000), 'operator']);
  const events = await db.collection('events').find({}).sort({ seq: 1 }).toArray();
  assert.deepEqual(events.map((e) => e.type), ['status', 'status', 'support']);
  assert.equal(events[2].data.support.offReason, 'operator');
});

test('an operator kill turns support mode off in the same write, with a support event after the status', async () => {
  await getState(db, allowed);
  await patchState(db, { support: ON });
  await insertCommand(db, { type: 'kill', body: { reason: 'odd fills' }, by: 'ab12cd34' });
  await applyCommands({ db, config: allowed, nowMs: NOW });
  const state = await getState(db, allowed);
  assert.equal(state.kill.reason, 'odd fills');
  assert.deepEqual([state.support.on, state.support.offReason, state.support.offAt, state.support.startQuote], [false, 'kill', AT, 1000]);
  assert.deepEqual((await db.collection('events').find({}).sort({ seq: 1 }).toArray()).map((e) => e.type), ['status', 'support']);
  assert.deepEqual((await listCommands(db, { limit: 1 }))[0].result, { killed: true });
});

test('an on queued while the key was set, applied after the key was removed, is refused by the agent and leaves state.support alone', async () => {
  await getState(db, allowed);
  await insertCommand(db, { type: 'support', body: { on: true }, by: 'ab12cd34' }); // queued with the deployment key set
  await applyCommands({ db, config: liveConfig(), nowMs: NOW }); // the agent restarted without it
  const cmd = (await listCommands(db, { limit: 1 }))[0];
  assert.equal(cmd.status, 'rejected');
  assert.match(JSON.stringify(cmd.result), /support_not_allowed/);
  assert.equal((await getState(db, allowed)).support ?? null, null);
  assert.equal(await db.collection('events').countDocuments({ type: 'support' }), 0);
});

test('a kill on a support that has not started yet (since null) turns it off with offReason kill, and keeps the start empty', async () => {
  await getState(db, allowed);
  await patchState(db, { support: { ...ON, since: null, startQuote: null, mode: null, capitalQuote: null } });
  await insertCommand(db, { type: 'kill', body: { reason: 'odd fills' }, by: 'ab12cd34' });
  await applyCommands({ db, config: allowed, nowMs: NOW });
  const { support, kill } = await getState(db, allowed);
  assert.ok(kill.reason);
  assert.deepEqual([support.on, support.offReason, support.offAt, support.since, support.startQuote], [false, 'kill', AT, null, null]);
  assert.deepEqual((await db.collection('events').find({}).sort({ seq: 1 }).toArray()).map((e) => e.type), ['status', 'support']);
});
