'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { insertIntel, latestIntel, intelPage, intelView } = require('./intel');

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => { await db.collection('intel').deleteMany({}); });

const T = Date.UTC(2026, 11, 1, 12, 0);
const read = { state: 'calm', confidence: 0.8, reasons: ['quiet'], risk_flags: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 } };
const doc = (i, o = {}) => ({ at: new Date(T + i * 1000), model: 'claude-opus-5-5', input: { rulesState: 'calm', summary: {} }, output: JSON.stringify(read), parsed: read, error: null, usage: null, costUsd: 0.01, latencyMs: 900, trigger: 'schedule', ...o });

test('insertIntel assigns increasing ids and latestIntel returns the newest', async () => {
  const a = await insertIntel(db, doc(0));
  const b = await insertIntel(db, doc(1));
  assert.ok(b.id > a.id);
  assert.equal((await latestIntel(db)).id, b.id);
});

test('latestIntel is null on an empty collection', async () => {
  assert.equal(await latestIntel(db), null);
});

test('intelPage is newest first and pages with before', async () => {
  const ids = [];
  for (let i = 0; i < 4; i += 1) ids.push((await insertIntel(db, doc(i))).id);
  const page = await intelPage(db, { limit: 2 });
  assert.deepEqual(page.map((d) => d.id), [ids[3], ids[2]]);
  const next = await intelPage(db, { limit: 2, before: page[1].id });
  assert.deepEqual(next.map((d) => d.id), [ids[1], ids[0]]);
  await assert.rejects(() => intelPage(db, { before: 'x' }), /before/);
});

test('intelView shows the read and the error, not the input', () => {
  const v = intelView({ ...doc(0), id: 5 });
  assert.deepEqual(Object.keys(v).sort(), ['at', 'confidence', 'costUsd', 'error', 'id', 'latencyMs', 'model', 'reasons', 'risk_flags', 'state', 'suggest', 'trigger']);
  assert.equal(v.state, 'calm');
  const failed = intelView({ ...doc(1), id: 6, parsed: null, output: null, error: 'timeout' });
  assert.equal(failed.state, null);
  assert.deepEqual(failed.reasons, []);
  assert.equal(failed.error, 'timeout');
});
