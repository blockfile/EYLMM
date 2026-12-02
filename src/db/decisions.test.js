'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { insertDecision, updateDecision, decisionsPage, plain } = require('./decisions');

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => { await db.collection('decisions').deleteMany({}); });

const AT = new Date(Date.UTC(2026, 11, 1, 12));
const decision = (o = {}) => ({
  at: AT, mode: 'paper', blockNumber: 100, mid: 0.001, ref: 0.00102,
  effective: { state: 'calm', source: 'rules', reasons: [], suggest: {}, intelId: null },
  proposal: { action: 'buy', reason: 't', d: -0.05, t: 0.025, amountInRaw: 10n ** 18n, amountInQuote: 1, expectedOutRaw: 5n, minOutRaw: 4n, impactBps: 12, blockNumber: 100, blockTime: 1000, state: 'calm', feePips: 10000 },
  checks: [{ ok: true, code: 'paused', detail: 'ok' }], outcome: 'paper_filled', tradeId: null, error: null, ...o,
});

test('plain turns bigints into strings and leaves Dates alone', () => {
  assert.deepEqual(plain({ a: 1n, b: [2n, { c: 3n }], d: AT, e: null }), { a: '1', b: ['2', { c: '3' }], d: AT, e: null });
});

test('insertDecision stores the proposal with bigints as strings and assigns increasing ids', async () => {
  const a = await insertDecision(db, decision());
  const b = await insertDecision(db, decision());
  assert.ok(b.id > a.id);
  const stored = await db.collection('decisions').findOne({ id: a.id });
  assert.equal(stored.proposal.amountInRaw, '1000000000000000000');
  assert.equal(stored.proposal.minOutRaw, '4');
  assert.equal(stored.at.getTime(), AT.getTime());
});

test('updateDecision patches the outcome and the trade id', async () => {
  const d = await insertDecision(db, decision({ outcome: 'live_pending' }));
  const u = await updateDecision(db, d.id, { outcome: 'live_filled', tradeId: 7 });
  assert.equal(u.outcome, 'live_filled');
  assert.equal(u.tradeId, 7);
});

test('decisionsPage is newest first, filters by mode and pages with before', async () => {
  const ids = [];
  for (const mode of ['paper', 'live', 'paper', 'paper']) ids.push((await insertDecision(db, decision({ mode }))).id);
  const page = await decisionsPage(db, { limit: 2 });
  assert.deepEqual(page.map((d) => d.id), [ids[3], ids[2]]);
  assert.deepEqual((await decisionsPage(db, { limit: 2, before: ids[2] })).map((d) => d.id), [ids[1], ids[0]]);
  assert.deepEqual((await decisionsPage(db, { mode: 'paper' })).map((d) => d.id), [ids[3], ids[2], ids[0]]);
});

test('decisionsPage without a mode leaves shadow decisions out; mode shadow lists only them', async () => {
  const p = await insertDecision(db, decision({ mode: 'paper' }));
  const s = await insertDecision(db, decision({ mode: 'shadow', versionId: 'v1.1', outcome: 'shadow_filled' }));
  const w = await insertDecision(db, decision({ mode: 'shadow', versionId: 'v1.1', outcome: 'wait' }));
  const l = await insertDecision(db, decision({ mode: 'live', outcome: 'live_filled' }));
  assert.deepEqual((await decisionsPage(db, {})).map((d) => d.id), [l.id, p.id]);
  assert.deepEqual((await decisionsPage(db, { limit: 1 })).map((d) => d.id), [l.id]);
  assert.deepEqual((await decisionsPage(db, { before: l.id })).map((d) => d.id), [p.id]);
  assert.deepEqual((await decisionsPage(db, { mode: 'shadow' })).map((d) => d.id), [w.id, s.id]);
});

test('decisionsPage refuses a before that is empty, zero or not a whole id', async () => {
  for (const before of ['', 0, '0', -1, 1.5, 'abc', '1e3', NaN]) {
    await assert.rejects(decisionsPage(db, { before }), /before: not a decision cursor/, `before ${JSON.stringify(before)}`);
  }
});
