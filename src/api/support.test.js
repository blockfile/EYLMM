'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { eventView, statusView } = require('./serialize');
const { patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

const KEY = 'operator-test-key-0123456789';
const OFF = { on: false, since: null, budgetPct: null, startQuote: null, floorQuote: null, budgetLeftQuote: null, feesInQuote: null, offAt: null, offReason: null };
// A live start of 1000 with 40 in fees and 25 swept: the sweep is within the fees, so the floor is
// 1000 x 0.9 = 900, and a capital of 950 leaves 50.
const STARTED = {
  on: true, since: new Date(NOW - 3_600_000), startQuote: 1000, budgetPct: 10, feesInQuote: 40, outQuote: 25, capitalQuote: 950, mode: 'live',
  by: 'ab12cd34', at: new Date(NOW - 3_700_000), offAt: null, offReason: null, fundingKeys: ['3:collect', '4:to-owner'],
};
// 65 swept against 40 in fees: 25 beyond them (the wallet's own money) lowers the floor to 875.
const SWEPT = { ...STARTED, outQuote: 65 };

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn) {
  const config = liveConfig({ OPERATOR_API_KEY: KEY, ...env });
  await clearDatabase(db);
  await seedApi(db, config);
  const server = await listen(createApp({ db, config, now: () => NOW }));
  try { return await fn({ base: server.base, config }); } finally { await server.close(); }
}
const post = (base, body, key = KEY) => request(base, '/api/operator/support', { method: 'POST', body, headers: key ? { 'x-api-key': key } : {} });

test('POST /api/operator/support: 202 and a pending command; on without SUPPORT_MODE_ALLOWED is 422; a bad body is 400; no key is 401', async () => {
  await withApp({}, async ({ base }) => {
    const refused = await post(base, { on: true });
    assert.deepEqual([refused.status, refused.body.error.code], [422, 'support_not_allowed']);
    assert.equal((await post(base, { on: false })).status, 202, 'off is always accepted');
    assert.equal((await post(base, { on: 'yes' })).status, 400);
    assert.equal((await post(base, { on: false }, null)).status, 401);
    assert.equal(await db.collection('commands').countDocuments(), 1);
  });
  await withApp({ SUPPORT_MODE_ALLOWED: 'true' }, async ({ base }) => {
    const r = await post(base, { on: true });
    assert.equal(r.status, 202);
    assert.deepEqual(Object.keys(r.body.command), ['id', 'status']);
    const cmd = await db.collection('commands').findOne({ id: r.body.command.id });
    assert.deepEqual([cmd.type, cmd.body, cmd.status], ['support', { on: true }, 'pending']);
  });
});

test('GET /api/status -> support: off and null before it was ever on; then the start, the floor and what is left; unreadable reads as off', async () => {
  await withApp({}, async ({ base }) => {
    const status = async () => (await request(base, '/api/status')).body.support;
    assert.deepEqual(await status(), OFF);
    await patchState(db, { support: STARTED });
    assert.deepEqual(await status(), {
      on: true, since: new Date(NOW - 3_600_000).toISOString(), budgetPct: 10, startQuote: 1000, floorQuote: 900, budgetLeftQuote: 50, feesInQuote: 40, offAt: null, offReason: null,
    });
    await patchState(db, { support: SWEPT });
    const swept = await status();
    assert.deepEqual([swept.floorQuote, swept.budgetLeftQuote], [875, 75], 'a sweep beyond the fees lowers the floor');
    await patchState(db, { 'support.on': false, 'support.offAt': new Date(NOW), 'support.offReason': 'budget_spent' });
    const off = await status();
    assert.deepEqual([off.on, off.offAt, off.offReason, off.floorQuote], [false, new Date(NOW).toISOString(), 'budget_spent', 875]);
    await patchState(db, { support: { on: true, budgetPct: 'ten' } });
    assert.deepEqual(await status(), OFF, 'a support that cannot be read shows as off');
  });
});

test('GET /api/status -> support: a pending start (on, start not fixed) shows the budget and leaves the start, floor and what is left null', async () => {
  await withApp({}, async ({ base }) => {
    await patchState(db, { support: { ...STARTED, since: null, startQuote: null, capitalQuote: null, mode: null, feesInQuote: 0, outQuote: 0, fundingKeys: [] } });
    const v = (await request(base, '/api/status')).body.support;
    assert.deepEqual(v, { ...OFF, on: true, budgetPct: 10, feesInQuote: 0 });
    assert.deepEqual([v.startQuote, v.floorQuote, v.budgetLeftQuote, v.since], [null, null, null, null]);
  });
});

test('the public support view carries no operator id and no funding keys', async () => {
  await withApp({}, async ({ base }) => {
    await patchState(db, { support: STARTED });
    const res = await request(base, '/api/status');
    assert.deepEqual(Object.keys(res.body.support).sort(), Object.keys(OFF).sort());
    const text = JSON.stringify(res.body);
    assert.ok(!text.includes('ab12cd34') && !text.includes('to-owner') && !text.includes('fundingKeys'));
  });
});

test('the support event and the status event leak no operator id and no funding keys either, and carry exactly the nine fields', () => {
  const config = liveConfig();
  const ctx = { config, pool: POOL, nowMs: NOW };
  const support = eventView({ seq: 7, type: 'support', data: { support: STARTED } }, ctx);
  const status = eventView({ seq: 9, type: 'status', data: { state: { support: STARTED }, effectiveState: null, command: null, reason: 'support' } }, ctx);
  assert.deepEqual(Object.keys(support.data).sort(), Object.keys(OFF).sort());
  assert.deepEqual(Object.keys(status.data.support).sort(), Object.keys(OFF).sort());
  for (const [name, view] of [['support event', support], ['status event', status]]) {
    const text = JSON.stringify(view);
    for (const secret of ['ab12cd34', 'to-owner', '4:to-owner', 'fundingKeys', '"by"']) assert.ok(!text.includes(secret), `the ${name} leaks ${secret}`);
  }
});

test('a support event renders as GET /api/status -> support; a status event carries it too', () => {
  const config = liveConfig();
  const ev = eventView({ seq: 7, type: 'support', data: { support: STARTED } }, { config, pool: POOL, nowMs: NOW });
  assert.deepEqual(ev, { id: 7, type: 'support', data: statusView({ config, state: { support: STARTED }, nowMs: NOW }).support });
  assert.equal(ev.data.budgetLeftQuote, 50);
  assert.deepEqual(eventView({ seq: 8, type: 'support', data: {} }, { config, pool: POOL, nowMs: NOW }).data, OFF);
  const status = eventView({ seq: 9, type: 'status', data: { state: { support: STARTED }, effectiveState: null, command: null, reason: 'support' } }, { config, pool: POOL, nowMs: NOW });
  assert.deepEqual([status.data.support.on, status.data.reason], [true, 'support']);
});
