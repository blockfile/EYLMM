'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { fingerprint } = require('./auth');
const { eventView } = require('./serialize');
const { applyCommands } = require('../agent/commands');
const { ensureIndexes } = require('../db/index');
const { startMongo } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, STRANGER, POOL } = require('../../test/helpers/apiSeed');
const { seedLearning } = require('../../test/helpers/learnSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');
const { shortHash } = require('../market/price');

const KEY = 'operator-test-key-0123456789';
const BY = fingerprint(KEY);
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn) {
  const config = liveConfig({ OPERATOR_API_KEY: KEY, ...env });
  await db.dropDatabase();
  await ensureIndexes(db);
  await seedApi(db, config);
  await seedLearning(db, config);
  const server = await listen(createApp({ db, config, now: () => NOW }));
  const op = (method, path, body, key = KEY) => request(server.base, `/api/operator${path}`, { method, body, headers: key ? { 'x-api-key': key } : {} });
  try { return await fn({ op, base: server.base, config }); } finally { await server.close(); }
}

// Everything but `commands` and its counter, to prove the operator routes write nothing else.
async function everythingElse() {
  const out = {};
  for (const { name } of await db.listCollections().toArray()) {
    if (name === 'commands') continue;
    const docs = await db.collection(name).find(name === 'counters' ? { _id: { $ne: 'commands' } } : {}).toArray();
    out[name] = JSON.stringify(docs);
  }
  return out;
}

test('every new operator route needs the key: 503 without OPERATOR_API_KEY, 401 with a wrong or missing one', async () => {
  const routes = [['POST', '/strategy/approve', { versionId: 'v1.2' }], ['POST', '/strategy/reject', { versionId: 'v1.2', reason: 'no' }], ['POST', '/strategy/rollback', {}], ['POST', '/learning/run', {}]];
  await withApp({ OPERATOR_API_KEY: '' }, async ({ op }) => {
    for (const [m, p, b] of routes) {
      const r = await op(m, p, b);
      assert.deepEqual([r.status, r.body.error.code], [503, 'operator_disabled'], p);
    }
  });
  await withApp({}, async ({ op }) => {
    for (const [m, p, b] of routes) {
      assert.equal((await op(m, p, b, 'wrong')).status, 401, p);
      assert.equal((await op(m, p, b, null)).status, 401, p);
    }
    assert.equal(await db.collection('commands').countDocuments(), 0);
  });
});

test('approve, reject, rollback and run are 202 { command: { id, status: pending } }, stored as the right command type, and nothing else is written', async () => {
  await withApp({}, async ({ op }) => {
    const before = await everythingElse();
    const sent = [
      ['/strategy/approve', { versionId: 'v1.2' }],
      ['/strategy/reject', { versionId: 'v1.2', reason: '  the gain is too small to bother  ' }],
      ['/strategy/rollback', { toId: 'v1.0', reason: 'back to the baseline' }],
      ['/strategy/rollback', {}],
      ['/learning/run', {}],
    ];
    for (const [path, body] of sent) {
      const r = await op('POST', path, body);
      assert.equal(r.status, 202, `${path}: ${r.text}`);
      assert.deepEqual(Object.keys(r.body.command), ['id', 'status']);
      assert.equal(r.body.command.status, 'pending');
    }
    const rows = await db.collection('commands').find().sort({ id: 1 }).toArray();
    assert.deepEqual(rows.map((c) => c.type), ['strategy_activate', 'strategy_reject', 'strategy_rollback', 'strategy_rollback', 'learning_run']);
    assert.ok(rows.every((c) => c.by === BY && c.status === 'pending'), 'by the operator\'s key fingerprint, never "learner"');
    assert.deepEqual(rows[0].body, { versionId: 'v1.2' });
    assert.deepEqual(rows[1].body, { versionId: 'v1.2', reason: 'the gain is too small to bother' }, 'the body as validateCommand normalised it');
    assert.deepEqual(rows[2].body, { toId: 'v1.0', reason: 'back to the baseline' });
    assert.deepEqual(rows[3].body, { toId: 'v1.0' }, 'the target the server resolved: the version retired last');
    assert.deepEqual(rows[4].body, {});
    assert.deepEqual(await everythingElse(), before, 'the server only queues commands');
  });
});

test('a bad body is 400 bad_request and an unknown version is 404 not_found; nothing is stored', async () => {
  await withApp({}, async ({ op }) => {
    for (const body of [{}, { versionId: 'v2.1' }, { versionId: 'x' }, { versionId: 'v1.' }, { versionId: 5 }, { versionId: 'v1.2', extra: 1 }]) {
      const r = await op('POST', '/strategy/approve', body);
      assert.deepEqual([r.status, r.body.error.code], [400, 'bad_request'], JSON.stringify(body));
    }
    assert.equal((await op('POST', '/strategy/reject', { reason: 'no' })).status, 400);
    assert.equal((await op('POST', '/strategy/reject', { versionId: 'v1.2' })).status, 400, 'a rejection needs its reason');
    assert.equal((await op('POST', '/strategy/reject', { versionId: 'v1.2', reason: 'x'.repeat(201) })).status, 400);
    assert.equal((await op('POST', '/strategy/rollback', { toId: 'latest' })).status, 400);
    assert.equal((await op('POST', '/strategy/rollback', { toId: 'v1.0', reason: '' })).status, 400);
    assert.equal((await op('POST', '/learning/run', { x: 1 })).status, 400);
    for (const [path, body] of [['/strategy/approve', { versionId: 'v1.99' }], ['/strategy/reject', { versionId: 'v1.99', reason: 'no' }], ['/strategy/rollback', { toId: 'v1.99' }]]) {
      const r = await op('POST', path, body);
      assert.deepEqual([r.status, r.body.error.code], [404, 'not_found'], path);
      assert.match(r.body.error.message, /v1\.99/);
    }
    assert.equal(await db.collection('commands').countDocuments(), 0);
  });
});

test('POST /api/operator/live takes learning: 409 not_allowed_by_env without LEARN_AUTO_ALLOWED, 202 with it; turning it off is always allowed', async () => {
  await withApp({}, async ({ op }) => {
    const r = await op('POST', '/live', { learning: true });
    assert.deepEqual([r.status, r.body.error.code], [409, 'not_allowed_by_env']);
    assert.equal((await op('POST', '/live', { learning: false })).status, 202);
    assert.equal((await op('POST', '/live', { learning: 'yes' })).status, 400);
  });
  await withApp({ LEARN_AUTO_ALLOWED: 'true' }, async ({ op, base, config }) => {
    const r = await op('POST', '/live', { learning: true });
    assert.equal(r.status, 202);
    assert.deepEqual((await db.collection('commands').findOne({ id: r.body.command.id })).body, { learning: true });
    await applyCommands({ db, config, nowMs: NOW });
    const state = await db.collection('state').findOne({ _id: 'agent' });
    assert.equal(state.switches.learning, true);
    assert.deepEqual((await request(base, '/api/status')).body.switches.learning, { env: true, runtime: true, live: true });
    assert.equal((await request(base, '/api/status')).body.mode, 'paper', 'auto mode never turns live trading on');
  });
});

test('GET /api/operator/commands lists the strategy commands, their bodies cleaned', async () => {
  await withApp({}, async ({ op }) => {
    await op('POST', '/strategy/reject', { versionId: 'v1.2', reason: `see https://leak.example/k and ${STRANGER}` });
    await op('POST', '/learning/run', {});
    const r = await op('GET', '/commands');
    assert.deepEqual(r.body.items.map((c) => [c.type, c.by, c.status]), [['learning_run', BY, 'pending'], ['strategy_reject', BY, 'pending']]);
    assert.equal(r.body.items[1].body.reason, `see [url] and ${shortHash(STRANGER)}`);
    assert.ok(!r.text.includes('leak.example'));
  });
});

test('approve then the agent\'s next tick: the version is active on probation, and GET /api/strategy and /api/status say so', async () => {
  await withApp({}, async ({ op, base, config }) => {
    const r = await op('POST', '/strategy/approve', { versionId: 'v1.2' });
    assert.equal(r.status, 202);
    await applyCommands({ db, config, nowMs: NOW });
    const cmds = await op('GET', '/commands');
    assert.deepEqual([cmds.body.items[0].type, cmds.body.items[0].status], ['strategy_activate', 'applied']);
    const strategy = await request(base, '/api/strategy');
    assert.equal(strategy.body.active.id, 'v1.2');
    assert.equal(strategy.body.active.status, 'active');
    assert.equal(strategy.body.proposed, null);
    assert.deepEqual([strategy.body.probation.previousId, strategy.body.probation.hoursLeft], ['v1.1', config.learn.probationHours]);
    assert.deepEqual([strategy.body.shadow.kind, strategy.body.shadow.version.id, strategy.body.shadow.hoursLeft], ['probation', 'v1.1', config.learn.probationHours]);
    assert.equal((await request(base, '/api/status')).body.strategy.active, 'v1.2');
    const versions = await request(base, '/api/strategy/versions');
    assert.deepEqual(versions.body.items.map((v) => [v.id, v.status]), [['v1.3', 'rejected'], ['v1.2', 'active'], ['v1.1', 'retired'], ['v1.0', 'retired']]);
    const ev = await db.collection('events').findOne({ type: 'learning' });
    assert.equal(ev.data.reason, 'activated');
    // The stream shows who acted as a role, never the key's fingerprint.
    const shown = eventView(ev, { config, pool: POOL, nowMs: NOW });
    assert.deepEqual([shown.data.versionId, shown.data.detail.previousId, shown.data.detail.by], ['v1.2', 'v1.1', 'operator']);
    assert.ok(!JSON.stringify(shown).includes(BY));
  });
});

test('reject then the agent\'s next tick: the version is rejected with its reason, and the learner is told through a learning event', async () => {
  await withApp({}, async ({ op, base, config }) => {
    await op('POST', '/strategy/reject', { versionId: 'v1.2', reason: 'not now' });
    await applyCommands({ db, config, nowMs: NOW });
    const v = await request(base, '/api/strategy/versions/v1.2');
    assert.deepEqual([v.body.status, v.body.reason], ['rejected', 'not now']);
    assert.equal((await request(base, '/api/strategy')).body.proposed, null);
    assert.equal((await db.collection('events').findOne({ type: 'learning' })).data.reason, 'rejected');
  });
});

test('rollback then the agent\'s next tick: the named version is active again and the one it replaces is rolled_back', async () => {
  await withApp({}, async ({ op, base, config }) => {
    await op('POST', '/strategy/rollback', { toId: 'v1.0', reason: 'back to the baseline' });
    await applyCommands({ db, config, nowMs: NOW });
    const strategy = await request(base, '/api/strategy');
    assert.deepEqual([strategy.body.active.id, strategy.body.shadow, strategy.body.probation], ['v1.0', null, null]);
    const v11 = await request(base, '/api/strategy/versions/v1.1');
    assert.deepEqual([v11.body.status, v11.body.reason], ['rolled_back', 'back to the baseline']);
    const ev = await db.collection('events').findOne({ type: 'learning' });
    assert.deepEqual([ev.data.reason, ev.data.versionId, ev.data.detail.by], ['rolled_back', 'v1.0', 'operator']);
  });
});

// Final-review item 7: a rollback with no toId named whatever the agent found when it applied it.
// The server now resolves the target as the operator sees the state, and stores it as toId.
test('a rollback without toId is stored with the target the server resolved: during probation the previous version, else the version retired last; 409 without one', async () => {
  await withApp({}, async ({ op, config }) => {
    const HOUR = 3_600_000;
    const { params } = await db.collection('strategies').findOne({ _id: 'v1.0' });
    const retired = (id, seq, retiredAgoMs) => ({
      _id: id, seq, label: id, parentId: 'v1.0', source: 'learned', params, changes: [], cycleId: null, status: 'retired',
      statusAt: new Date(NOW - retiredAgoMs), createdAt: new Date(NOW - 9 * HOUR), activatedAt: new Date(NOW - 8 * HOUR), retiredAt: new Date(NOW - retiredAgoMs),
      evidence: { replay: null, stress: null, own: null, shadow: null }, explanation: null, reason: null,
    });
    await db.collection('strategies').insertOne(retired('v1.9', 10, HOUR)); // retired after v1.0
    const stored = async (body) => {
      const r = await op('POST', '/strategy/rollback', body);
      assert.equal(r.status, 202, r.text);
      return (await db.collection('commands').findOne({ id: r.body.command.id })).body;
    };
    assert.deepEqual(await stored({ reason: 'it felt off' }), { toId: 'v1.9', reason: 'it felt off' }, 'no probation: the version retired last');
    assert.deepEqual(await stored({ toId: 'v1.0' }), { toId: 'v1.0' }, 'a named target is kept');

    await db.collection('state').updateOne({ _id: 'agent' }, { $set: { 'strategy.shadowId': 'v1.0', 'strategy.probation': { previousId: 'v1.0', until: new Date(NOW + HOUR) } } });
    assert.deepEqual(await stored({}), { toId: 'v1.0' }, 'during probation: the version it replaced');

    // The agent applies what the operator saw, though another version was retired since.
    // (Finished, not deleted: the agent holds a command whose lower id is missing for 2 s.)
    await db.collection('commands').updateMany({}, { $set: { status: 'applied' } });
    await db.collection('state').updateOne({ _id: 'agent' }, { $set: { 'strategy.shadowId': null, 'strategy.probation': null } });
    await stored({});
    await db.collection('strategies').insertOne(retired('v1.8', 9, 1000));
    const [done] = await applyCommands({ db, config, nowMs: NOW });
    assert.deepEqual([done.status, done.result.strategy.activeId], ['applied', 'v1.9']);

    // Nothing to roll back to: 409, and nothing stored.
    await db.collection('strategies').updateMany({ status: 'retired' }, { $set: { status: 'rejected' } });
    await db.collection('commands').deleteMany({});
    const none = await op('POST', '/strategy/rollback', {});
    assert.deepEqual([none.status, none.body.error.code], [409, 'no_rollback_target']);
    assert.equal(await db.collection('commands').countDocuments(), 0);
  });
});

test('learning/run leaves a pending learning_run for the learner: the agent does not apply it', async () => {
  await withApp({}, async ({ op, config }) => {
    await op('POST', '/learning/run', {});
    await applyCommands({ db, config, nowMs: NOW });
    const row = await db.collection('commands').findOne({ type: 'learning_run' });
    assert.deepEqual([row.status, row.appliedAt], ['pending', null]);
  });
});
