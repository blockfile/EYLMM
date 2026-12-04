'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const M = require('./market');

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => {
  await db.collection('snapshots').deleteMany({});
  await db.collection('anomalies').deleteMany({});
});

const T = Date.UTC(2026, 11, 1, 12, 0);
const anomaly = (key, atMs, ttlMs = 60000) => ({ type: 'price_jump', severity: 'warn', key, evidence: { movePct: 9 }, at: new Date(atMs), expiresAt: new Date(atMs + ttlMs) });

test('snapshots: latest is the newest, since is ascending from a date, with an optional projection', async () => {
  for (const i of [0, 1, 2]) await M.insertSnapshot(db, { at: new Date(T + i * 5000), blockNumber: 100 + i, blockTime: T / 1000 + i * 5, mid: 1 + i, metrics: { big: true } });
  assert.equal((await M.latestSnapshot(db)).blockNumber, 102);
  const since = await M.snapshotsSince(db, new Date(T + 5000));
  assert.deepEqual(since.map((s) => s.blockNumber), [101, 102]);
  const lean = await M.snapshotsSince(db, new Date(T), { projection: { _id: 0, blockTime: 1, mid: 1 } });
  assert.deepEqual(lean[0], { blockTime: T / 1000, mid: 1 });
});

test('latestProbe: the newest snapshot that holds a depth probe, with its time, the probe and the amount it was taken at', async () => {
  assert.equal(await M.latestProbe(db), null, 'none yet');
  const depth = [{ mult: 0.25, buyImpactBps: 1, sellImpactBps: 1 }, { mult: 1, buyImpactBps: 4, sellImpactBps: 4 }, { mult: 4, buyImpactBps: 16, sellImpactBps: 16 }];
  await M.insertSnapshot(db, { at: new Date(T), mid: 1, depth, probeQuote: 50 });
  await M.insertSnapshot(db, { at: new Date(T + 5000), mid: 1, depth: null, probeQuote: null });
  await M.insertSnapshot(db, { at: new Date(T + 10_000), mid: 1, seeded: true });
  assert.deepEqual(await M.latestProbe(db), { at: new Date(T), depth, probeQuote: 50 });
  await M.insertSnapshot(db, { at: new Date(T + 15_000), mid: 1, depth });
  assert.deepEqual(await M.latestProbe(db), { at: new Date(T + 15_000), depth }, 'one stored without its amount has none');
});

test('insertAnomalies returns only the new ones and never overwrites a stored key', async () => {
  const first = await M.insertAnomalies(db, [anomaly('k1', T), anomaly('k2', T)]);
  assert.deepEqual(first.map((a) => a.key), ['k1', 'k2']);
  const again = await M.insertAnomalies(db, [{ ...anomaly('k1', T + 1000), evidence: { movePct: 99 } }, anomaly('k3', T)]);
  assert.deepEqual(again.map((a) => a.key), ['k3']);
  const stored = await db.collection('anomalies').findOne({ key: 'k1' });
  assert.equal(stored.evidence.movePct, 9);
});

test('liveAnomalies are the unexpired ones, newest first', async () => {
  await M.insertAnomalies(db, [anomaly('old', T - 120000), anomaly('live1', T - 30000), anomaly('live2', T - 10000)]);
  const live = await M.liveAnomalies(db, new Date(T));
  assert.deepEqual(live.map((a) => a.key), ['live2', 'live1']);
});

test('anomaliesPage is newest first, pages with before, and caps the limit', async () => {
  for (let i = 0; i < 5; i += 1) await M.insertAnomalies(db, [anomaly(`p${i}`, T + i)]);
  const page = await M.anomaliesPage(db, { limit: 2 });
  assert.deepEqual(page.map((a) => a.key), ['p4', 'p3']);
  const next = await M.anomaliesPage(db, { limit: 2, before: page[1]._id.toHexString() });
  assert.deepEqual(next.map((a) => a.key), ['p2', 'p1']);
  assert.equal((await M.anomaliesPage(db, { limit: 10000 })).length, 5);
  await assert.rejects(() => M.anomaliesPage(db, { before: 'nope' }), /before/);
});

test('stale_data stays live through a 6-minute outage that is still going on', async () => {
  const { detectAnomalies } = require('../market/anomalies');
  const lastGood = T;
  let nowMs = lastGood;
  for (let minute = 0; minute <= 6; minute += 1) {
    nowMs = lastGood + 30000 + minute * 60000;
    const found = detectAnomalies({ newSwaps: [], recentSwaps: [], prevSnapshot: null, snapshot: null, lastGoodReadAt: new Date(lastGood), nowMs });
    await M.insertAnomalies(db, found);
  }
  const live = await M.liveAnomalies(db, new Date(nowMs));
  assert.ok(live.some((a) => a.type === 'stale_data'), 'stale_data should still be live');
});

test('stale_data is live at every step of a 7 s tick across 3 buckets of one outage', async () => {
  const { detectAnomalies } = require('../market/anomalies');
  const lastGood = T;
  const endMs = lastGood + 30000 + 3 * 300000 + 60000;
  for (let nowMs = lastGood + 30000; nowMs <= endMs; nowMs += 7000) {
    const found = detectAnomalies({ newSwaps: [], recentSwaps: [], prevSnapshot: null, snapshot: null, lastGoodReadAt: new Date(lastGood), nowMs });
    await M.insertAnomalies(db, found);
    // The instant before the next 7 s tick: the row must outlive the whole gap, not only the detection instant.
    const live = await M.liveAnomalies(db, new Date(nowMs + 6999));
    assert.ok(live.some((a) => a.type === 'stale_data'), `no live stale_data at ${nowMs + 6999}`);
  }
});
