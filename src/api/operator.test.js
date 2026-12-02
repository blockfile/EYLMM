'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { fingerprint } = require('./auth');
const { applyCommands } = require('../agent/commands');
const { ensureIndexes } = require('../db/index');
const { insertTrade } = require('../db/trades');
const { createSendsRepo } = require('../db/sends');
const { startMongo } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, TRADING } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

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

test('without OPERATOR_API_KEY every operator route is 503; a wrong or missing key is 401', async () => {
  await withApp({ OPERATOR_API_KEY: '' }, async ({ op }) => {
    const r = await op('POST', '/pause', { reason: 'x' });
    assert.deepEqual([r.status, r.body.error.code], [503, 'operator_disabled']);
    assert.equal((await op('GET', '/commands')).status, 503);
  });
  await withApp({}, async ({ op }) => {
    assert.equal((await op('POST', '/pause', { reason: 'x' }, 'wrong')).status, 401);
    assert.equal((await op('POST', '/pause', { reason: 'x' }, null)).status, 401);
  });
});

test('each command is 202 { command: { id, status: pending } }, stored with the key\'s fingerprint, and nothing else is written', async () => {
  await withApp({ LIVE_SWAPS_ALLOWED: 'true', ANTHROPIC_API_KEY: 'k' }, async ({ op }) => {
    const before = await everythingElse();
    const sent = [
      ['POST', '/pause', { reason: 'maintenance' }],
      ['POST', '/kill', { reason: 'odd fills' }],
      ['POST', '/resume', { confirm: 'resume-after-kill' }],
      ['POST', '/live', { swaps: true }],
      ['PUT', '/limits', { maxTradePct: 2, oppositeSideGapSec: 900 }],
      ['POST', '/intel/run', {}],
    ];
    const ids = [];
    for (const [method, path, body] of sent) {
      const r = await op(method, path, body);
      assert.equal(r.status, 202, `${path}: ${r.text}`);
      assert.deepEqual(Object.keys(r.body.command), ['id', 'status']);
      assert.equal(r.body.command.status, 'pending');
      ids.push(r.body.command.id);
    }
    assert.deepEqual(ids, [1, 2, 3, 4, 5, 6]);
    const rows = await db.collection('commands').find().sort({ id: 1 }).toArray();
    assert.deepEqual(rows.map((c) => c.type), ['pause', 'kill', 'resume', 'live', 'limits', 'intel_run']);
    assert.ok(rows.every((c) => c.by === BY && c.status === 'pending'));
    assert.deepEqual(rows[4].body, { maxTradePct: 2, oppositeSideGapSec: 900 });
    assert.deepEqual(await everythingElse(), before);
  });
});

test('validation answers at once: 400 for a bad body, 409 when the environment forbids, 422 past a bound', async () => {
  await withApp({}, async ({ op }) => {
    const bad = await op('POST', '/pause', {});
    assert.deepEqual([bad.status, bad.body.error.code], [400, 'bad_request']);
    const conf = await op('POST', '/resume', { confirm: 'yes please' });
    assert.equal(conf.status, 400);
    const env = await op('POST', '/live', { swaps: true });
    assert.deepEqual([env.status, env.body.error.code], [409, 'not_allowed_by_env']);
    assert.equal((await op('POST', '/live', { funding: true })).status, 409);
    assert.equal((await op('POST', '/intel/run', {})).status, 409);
    assert.equal((await op('POST', '/funding/run', {})).status, 409);
    const high = await op('PUT', '/limits', { maxTradePct: 11 });
    assert.equal(high.status, 422);
    assert.deepEqual(high.body.error, { code: 'above_ceiling', message: 'maxTradePct 11 is above its ceiling 10 (HARD_MAX_TRADE_PCT)', limit: 'maxTradePct', ceiling: 10 });
    const low = await op('PUT', '/limits', { oppositeSideGapSec: 120 });
    assert.deepEqual([low.status, low.body.error.code, low.body.error.floor], [422, 'below_floor', 600]);
    assert.equal(await db.collection('commands').countDocuments(), 0, 'a refused command is never stored');
  });
});

test('GET /api/operator/commands lists who did what, newest first, paged; the agent\'s result shows there and in /api/status', async () => {
  await withApp({}, async ({ op, base, config }) => {
    await op('POST', '/pause', { reason: 'maintenance' });
    await op('POST', '/resume', {});
    await op('POST', '/kill', { reason: 'odd fills' });
    await applyCommands({ db, config, nowMs: NOW });
    const r = await op('GET', '/commands?limit=2');
    assert.deepEqual(r.body.items.map((c) => [c.id, c.type, c.status, c.by]), [[3, 'kill', 'applied', BY], [2, 'resume', 'applied', BY]]);
    assert.equal(r.body.next, 2);
    const older = await op('GET', `/commands?before=${r.body.next}`);
    assert.deepEqual(older.body.items.map((c) => c.id), [1]);
    assert.equal(older.body.items[0].appliedAt, new Date(older.body.items[0].appliedAt).toISOString());
    const status = await request(base, '/api/status');
    assert.equal(status.body.killed, true);
    assert.equal(status.body.kill.by, 'operator');
  });
});

test('GET /api/operator/commands scrubs free text in a stored body or result, and never shows the key', async () => {
  await withApp({}, async ({ op }) => {
    await db.collection('commands').insertOne({ id: 9, type: 'pause', body: { reason: 'see https://rpc.example/key123 now' }, by: BY, at: new Date(NOW), status: 'rejected', result: { code: 'x', message: `failed at https://rpc.example/secret-key 0x${'ab'.repeat(40)}` }, appliedAt: new Date(NOW) });
    const r = await op('GET', '/commands');
    const text = JSON.stringify(r.body);
    assert.ok(!text.includes('rpc.example') && !text.includes('secret-key') && !text.includes('key123'), text);
    assert.ok(!text.includes('ab'.repeat(40)), text);
    assert.ok(!text.includes(KEY));
    assert.equal(r.body.items[0].by, BY);
  });
});

test('malformed bodies are 4xx in the JSON error format and never stored', async () => {
  await withApp({}, async ({ op, base }) => {
    const put = (body) => request(base, '/api/operator/limits', { method: 'PUT', body, headers: { 'x-api-key': KEY } });
    for (const raw of ['{"constructor":5}', '{"toString":1}', '{"__proto__":5}', '{}', '[]', '{"maxTradePct":{"x":1}}', '{"maxTradePct":1e999}']) {
      const r = await put(raw);
      assert.equal(r.status, 400, raw);
      assert.equal(r.body.error.code, 'bad_request', raw);
    }
    const badJson = await request(base, '/api/operator/pause', { method: 'POST', body: '{"reason":', headers: { 'x-api-key': KEY } });
    assert.deepEqual([badJson.status, badJson.body.error.code], [400, 'bad_json']);
    const big = await request(base, '/api/operator/pause', { method: 'POST', body: JSON.stringify({ reason: 'x'.repeat(20000) }), headers: { 'x-api-key': KEY } });
    assert.deepEqual([big.status, big.body.error.code], [413, 'too_large']);
    assert.equal(await db.collection('commands').countDocuments(), 0);
    assert.equal((await op('GET', '/commands')).body.items.length, 0);
  });
});

// ---- trade_settle (hardening Task 3): the operator settles a stuck live trade ----

// A live sell of 1000 that expected 1000 back (at least 990), pending and stuck.
const STUCK_TRADE = {
  mode: 'live', decisionId: 77, side: 'sell', status: 'pending', amountInRaw: '1000', expectedOutRaw: '1000', minOutRaw: '990', impactBps: 1,
  txHash: `0x${'cd'.repeat(32)}`, at: new Date(NOW), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
};
// A trade and its swap's ledger row (`status` null: no row), as the agent left them.
async function putStuck(over = {}, status = 'mined') {
  const t = await insertTrade(db, { ...STUCK_TRADE, ...over });
  if (status) await createSendsRepo(db).recordSend({ cycleId: `trade:${t.decisionId}`, leg: 'swap', step: 'swap', status, hash: t.txHash, nonce: 1, dryRun: false, from: TRADING });
  return t;
}

test('POST /trades/:id/settle queues trade_settle for a stuck live trade, with the trade the path names; nothing else is written', async () => {
  await withApp({}, async ({ op }) => {
    const t = await putStuck();
    const before = await everythingElse();
    const r = await op('POST', `/trades/${t.id}/settle`, { amountOutRaw: '0995', reason: ' read on the explorer ' });
    assert.equal(r.status, 202, r.text);
    assert.deepEqual(r.body, { command: { id: 1, status: 'pending' } });
    const rows = await db.collection('commands').find().toArray();
    assert.deepEqual(rows.map((c) => [c.type, c.by, c.status, c.body]), [['trade_settle', BY, 'pending', { tradeId: t.id, amountOutRaw: '995', reason: 'read on the explorer' }]]);
    assert.deepEqual(await everythingElse(), before);
  });
});

test('POST /trades/:id/settle answers at once for a trade it cannot settle, a swap not mined, or an amount out of bounds: 404, 409, 422, 400; nothing is stored', async () => {
  await withApp({}, async ({ op }) => {
    const stuck = await putStuck();
    const pendingOnly = await putStuck({ decisionId: 78, stuck: false });
    const filled = await putStuck({ decisionId: 79, status: 'filled', stuck: false });
    const reverted = await putStuck({ decisionId: 80 }, 'reverted');
    const noRow = await putStuck({ decisionId: 81 }, null);
    const zeroMin = await putStuck({ decisionId: 82, minOutRaw: '0' });
    const paper = (await db.collection('trades').findOne({ mode: 'paper' })).id; // seedApi's
    const good = { amountOutRaw: '995', reason: 'read on the explorer' };
    const cases = [
      [999, good, 404, 'unknown_trade'],
      ['abc', good, 404, 'unknown_trade'],
      ['01', good, 404, 'unknown_trade'],
      [paper, good, 409, 'not_stuck'],
      [pendingOnly.id, good, 409, 'not_stuck'],
      [filled.id, good, 409, 'already_settled'],
      [reverted.id, good, 409, 'swap_not_mined'],
      [noRow.id, good, 409, 'swap_not_mined'],
      [stuck.id, { ...good, amountOutRaw: '989' }, 422, 'invalid_amount'], // under minOutRaw
      [stuck.id, { ...good, amountOutRaw: '9950' }, 422, 'invalid_amount'], // 995 with a digit appended
      [stuck.id, { ...good, amountOutRaw: '9900' }, 422, 'invalid_amount'], // exactly 10 × minOutRaw
      [zeroMin.id, good, 422, 'invalid_amount'], // a stored minOutRaw of 0 bounds nothing
      [stuck.id, { ...good, amountOutRaw: '0' }, 400, 'invalid_amount'],
      [stuck.id, { ...good, amountOutRaw: 995 }, 400, 'invalid_amount'],
      [stuck.id, { amountOutRaw: '995' }, 400, 'bad_request'], // reason is required, as for kill
      [stuck.id, { ...good, tradeId: stuck.id }, 400, 'bad_request'], // the path names the trade
      [stuck.id, { ...good, gasWei: '1' }, 400, 'bad_request'],
      [stuck.id, [], 400, 'bad_request'],
    ];
    for (const [id, body, status, code] of cases) {
      const r = await op('POST', `/trades/${id}/settle`, body);
      assert.deepEqual([r.status, r.body.error && r.body.error.code], [status, code], `${id} ${JSON.stringify(body)}: ${r.text}`);
    }
    assert.equal(await db.collection('commands').countDocuments(), 0, 'a refused command is never stored');
    // minOutRaw itself is allowed, and anything under 10 times it.
    assert.equal((await op('POST', `/trades/${stuck.id}/settle`, { ...good, amountOutRaw: '990' })).status, 202);
    assert.equal((await op('POST', `/trades/${stuck.id}/settle`, { ...good, amountOutRaw: '9899' })).status, 202);
  });
});

test('item 6.8: an operator route that throws answers a clean JSON 500', async () => {
  const express = require('express');
  const { requireOperator } = require('./auth');
  const config = liveConfig({ OPERATOR_API_KEY: KEY });
  const operator = express.Router();
  operator.use(requireOperator(config));
  operator.post('/boom', () => { throw new Error('boom https://node.example/KEY'); });
  const server = await listen(createApp({ db, config, now: () => NOW, operator }));
  try {
    const r = await request(server.base, '/api/operator/boom', { method: 'POST', headers: { 'x-api-key': KEY }, body: {} });
    assert.equal(r.status, 500);
    assert.equal(r.body.error.code, 'internal');
    assert.ok(!/KEY|node\.example/.test(r.text), r.text);
  } finally { await server.close(); }
});

test('item 6.9: path variants and other methods cannot reach an operator handler without a key', async () => {
  await withApp({}, async ({ base }) => {
    const before = await db.collection('commands').countDocuments();
    for (const [method, path] of [['POST', '//api/operator/pause'], ['POST', '/api/operator/pause/'], ['POST', '/API/OPERATOR/PAUSE'], ['PUT', '/api/operator/pause'], ['OPTIONS', '/api/operator/pause']]) {
      const r = await request(base, path, { method, body: method === 'OPTIONS' ? undefined : { reason: 'x' } });
      assert.ok([401, 404, 204].includes(r.status), `${method} ${path} -> ${r.status}`);
      if (method !== 'OPTIONS') assert.notEqual(r.status, 204);
    }
    assert.equal(await db.collection('commands').countDocuments(), before, 'no command was stored');
  });
});
