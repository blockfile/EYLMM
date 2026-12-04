'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSupportStep } = require('./supportStep');
const { getState, patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const BLOCK_TIME = NOW / 1000 - 2;
const config = liveConfig({ SUPPORT_MODE_ALLOWED: 'true' });
const PENDING = {
  on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
  by: 'ab12cd34', at: new Date(NOW - 60_000), offAt: null, offReason: null, fundingKeys: [],
};
const STARTED = { ...PENDING, since: new Date(NOW - 30_000), startQuote: 1000, capitalQuote: 1000, mode: 'paper' };
const market = (capitalQuote) => ({ read: { blockTime: BLOCK_TIME }, val: { capitalQuote } });

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// One support step on a stored support (and kill), as the tick runs it after steps 3-10.
async function step(support, { mode = 'paper', m = market(1000), settled = true, cfg = config, kill = null } = {}) {
  await getState(db, cfg);
  await patchState(db, { support, kill });
  const log = quietLog();
  const out = await createSupportStep({ db, config: cfg, log })({ state: await getState(db, cfg), mode, nowMs: NOW, m, settled });
  const events = await db.collection('events').find({}).sort({ seq: 1 }).toArray();
  return { out, stored: (await getState(db, cfg)).support, log, events };
}

test('a pending start is fixed on this valuation: chain time, the capital and the mode, with a support event and a status', async () => {
  const r = await step(PENDING, { m: market(1234.5) });
  assert.deepEqual([r.stored.on, r.stored.since, r.stored.startQuote, r.stored.mode, r.stored.capitalQuote], [true, new Date(BLOCK_TIME * 1000), 1234.5, 'paper', 1234.5]);
  assert.deepEqual(r.out.support, r.stored, 'the state it returns is read again');
  assert.deepEqual(r.events.map((e) => [e.type, e.data.reason ?? null]), [['support', null], ['status', 'support']]);
  assert.equal(r.events[0].data.support.startQuote, 1234.5);
  assert.deepEqual(r.log.lines.map((l) => [l.level, l.message]), [['info', 'support mode on: paper capital 1234.5, budget 10%']]);
});

test('no valuation, an unsettled send, or a capital that is not a number leaves it as it is; so does support mode off', async () => {
  for (const opts of [{ m: null }, { settled: false }, { m: market(NaN) }, { m: market(0) }]) {
    await clearDatabase(db);
    const r = await step(PENDING, opts);
    assert.deepEqual(r.stored, PENDING, JSON.stringify(opts));
    assert.equal(r.events.length, 0);
  }
  for (const support of [STARTED, { ...STARTED, on: false, offAt: new Date(NOW), offReason: 'operator' }, { ...STARTED, budgetPct: 'ten' }]) {
    await clearDatabase(db);
    const r = await step(support, { m: null });
    assert.deepEqual(r.stored, support);
    assert.equal(r.events.length, 0);
  }
  await clearDatabase(db);
  const unreadable = { ...STARTED, budgetPct: 'ten' };
  const r = await step(unreadable, { m: market(500) });
  assert.deepEqual(r.stored, unreadable, 'an unreadable support is off, and is left alone');
});

test('the capital at or below the floor turns it off (budget_spent); above it, the capital is kept for the status', async () => {
  let r = await step(STARTED, { m: market(950) });
  assert.deepEqual([r.stored.on, r.stored.capitalQuote], [true, 950]);
  assert.equal(r.out.support.capitalQuote, 950);
  assert.equal(r.events.length, 0);
  await clearDatabase(db);
  r = await step(STARTED, { m: market(900) });
  assert.deepEqual([r.stored.on, r.stored.offReason, r.stored.offAt, r.stored.capitalQuote], [false, 'budget_spent', new Date(NOW), 900]);
  assert.deepEqual(r.events.map((e) => [e.type, e.data.reason ?? null]), [['support', null], ['status', 'support']]);
  assert.deepEqual(r.log.lines.map((l) => [l.level, l.message]), [['warn', 'support mode off: budget_spent']]);
});

test('on a live start, fees in leave the floor where it is and only sweeps beyond the fees lower it', async () => {
  const passThrough = { ...STARTED, mode: 'live', feesInQuote: 50, outQuote: 30 }; // sweeps within the fees: floor stays 900
  let r = await step(passThrough, { mode: 'live', m: market(901) });
  assert.equal(r.stored.on, true);
  await clearDatabase(db);
  r = await step(passThrough, { mode: 'live', m: market(900) });
  assert.deepEqual([r.stored.on, r.stored.offReason], [false, 'budget_spent']);
  await clearDatabase(db);
  const live = { ...STARTED, mode: 'live', feesInQuote: 20, outQuote: 50 }; // 30 beyond the fees: floor 900 - 30 = 870
  r = await step(live, { mode: 'live', m: market(875) });
  assert.equal(r.stored.on, true);
  await clearDatabase(db);
  r = await step(live, { mode: 'live', m: market(870) });
  assert.deepEqual([r.stored.on, r.stored.offReason], [false, 'budget_spent']);
});

test('a kill, the deployment key taken away, or the other row traded turns it off, valuation or not', async () => {
  let r = await step(STARTED, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' }, m: null });
  assert.deepEqual([r.stored.on, r.stored.offReason, r.stored.offAt], [false, 'kill', new Date(NOW)]);
  await clearDatabase(db);
  r = await step(PENDING, { cfg: liveConfig() });
  assert.deepEqual([r.stored.on, r.stored.offReason], [false, 'not_allowed']);
  await clearDatabase(db);
  r = await step(STARTED, { mode: 'live', m: null });
  assert.deepEqual([r.stored.on, r.stored.offReason], [false, 'mode_changed']);
  assert.deepEqual(r.events.map((e) => e.type), ['support', 'status']);
});
