'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { trackRecord, latestTrackRecord, latestTrackRecordCycle } = require('./trackRecord');

const E18 = 10n ** 18n;
const T0 = Date.UTC(2026, 11, 1, 10, 0); // a whole minute, so snapshots fall on minutes
const at = (i) => new Date(T0 + i * 60_000);
const sec = (i) => (T0 + i * 60_000) / 1000;
// A flat-ish climb to i = 49, then a market that alternates 1.05 / 1.07 every minute.
const midAt = (i) => (i < 50 ? 1 + 0.001 * i : 1.05 + (i % 2) * 0.02);
const rulesAt = (i) => {
  if (i >= 11 && i <= 20) return 'volatile';
  if (i >= 51 && i <= 59) return 'manipulated';
  if (i >= 91 && i <= 120) return 'trending_down';
  return 'calm';
};

let mongo;
let db;
test.before(async () => { mongo = await startMongo({ indexes: false }); db = mongo.db; }); // no TTL index: the fixtures are dated 2026-12-01
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const read = (id, i, state) => ({ id, at: at(i), parsed: state ? { state, confidence: 0.8 } : null, error: state ? null : 'timeout' });
const trade = (id, i, side, quote, tokens, extra = {}) => ({
  id, mode: 'paper', status: 'filled', side, blockTime: sec(i), quoteRaw: (E18 * BigInt(quote)).toString(), tokenRaw: (E18 * BigInt(tokens)).toString(), ...extra,
});

async function seed() {
  await db.collection('snapshots').insertMany(Array.from({ length: 181 }, (_, i) => ({ at: at(i), blockTime: sec(i), mid: midAt(i), rulesState: rulesAt(i) })));
  await db.collection('intel').insertMany([
    read(0, -5, 'unknown'), // before the window
    read(1, 10, 'volatile'), // ticks 11..40: volatile on 10 of 30, exactly a third: confirmed
    read(2, 50, 'thin'), // ticks 51..80: manipulated (more careful) on 9 of 30: not confirmed
    read(3, 90, 'trending_up'), // ticks 91..120: trending_down (more careful) on all: confirmed
    read(4, 100, null), // a failed read: never counted
    read(5, 125, 'volatile'), // ticks 126..155: calm on all: not confirmed
    read(6, 170, 'calm'), // 30 minutes have not followed it yet
  ]);
  await db.collection('trades').insertMany([
    trade(1, 5, 'buy', 10, 100), // basis 0.1, before any read
    trade(2, 20, 'sell', 6, 50), // R1 in force: 6 - 50 * 0.1 = +1
    trade(3, 55, 'buy', 20, 100), // basis (0.1 * 50 + 20) / 150 = 1/6
    trade(4, 70, 'sell', 12, 60), // R2 in force: 12 - 60 / 6 = +2
    trade(5, 95, 'sell', 4, 30), // R3 in force: 4 - 30 / 6 = -1
    trade(6, 140, 'sell', 3, 10), // R5 in force: 3 - 10 / 6 = +1.333333
    trade(7, 160, 'sell', 3, 10), // no read in force any more: books nothing
    trade(8, 21, 'sell', 100, 1, { mode: 'shadow' }), // a shadow fill never counts
    trade(9, 22, 'sell', 100, 1, { status: 'reverted' }),
  ]);
}

test('the per-state table: confirmation by STATE_ORDER and the one-third rule, realized volatility and change at +30 min, P&L of the fills while in force', async () => {
  await seed();
  const tr = await trackRecord({ db, fromMs: T0, toMs: T0 + 180 * 60_000 });
  assert.deepEqual(Object.keys(tr.byState), ['volatile', 'thin', 'trending_up'], 'STATE_ORDER; calm (not yet followed), unknown (before the window) and the failed read are absent');
  assert.equal(tr.from, T0);
  assert.equal(tr.to, T0 + 180 * 60_000);

  const { volatile, thin, trending_up: up } = tr.byState;
  assert.equal(volatile.n, 2);
  assert.equal(volatile.confirmedPct, 50);
  assert.equal(volatile.meanChangePct, 2, '(4% + 0%) / 2');
  assert.ok(volatile.meanVol > 0.0085 && volatile.meanVol < 0.0115, `mean of ~0 and ~0.0195, got ${volatile.meanVol}`);
  assert.equal(volatile.pnlQuote, 2.333333, '+1 and +1.333333');

  assert.deepEqual({ n: thin.n, confirmedPct: thin.confirmedPct, meanChangePct: thin.meanChangePct, pnlQuote: thin.pnlQuote }, { n: 1, confirmedPct: 0, meanChangePct: 2.94, pnlQuote: 2 });
  assert.ok(thin.meanVol > 0.015 && thin.meanVol < 0.025, `15 min volatility of an alternating market, got ${thin.meanVol}`);

  assert.deepEqual({ n: up.n, confirmedPct: up.confirmedPct, meanChangePct: up.meanChangePct, pnlQuote: up.pnlQuote }, { n: 1, confirmedPct: 100, meanChangePct: 0, pnlQuote: -1 });
});

test('a third is the line: 9 of 30 ticks is not confirmed, 10 of 30 is', async () => {
  await seed();
  const only = (id) => db.collection('intel').deleteMany({ id: { $nin: [id] } });
  await only(2); // thin, 9 of 30
  assert.equal((await trackRecord({ db, fromMs: T0, toMs: T0 + 180 * 60_000 })).byState.thin.confirmedPct, 0);
  await db.collection('snapshots').updateOne({ blockTime: sec(60) }, { $set: { rulesState: 'thin' } }); // 10 of 30
  assert.equal((await trackRecord({ db, fromMs: T0, toMs: T0 + 180 * 60_000 })).byState.thin.confirmedPct, 100);
});

test('a read with no tick after it is left out, and with no reads the table is empty', async () => {
  await db.collection('intel').insertOne(read(1, 10, 'calm'));
  assert.deepEqual((await trackRecord({ db, fromMs: T0, toMs: T0 + 180 * 60_000 })).byState, {});
  await seed();
  await db.collection('snapshots').deleteMany({ at: { $gt: at(10), $lte: at(40) } });
  const tr = await trackRecord({ db, fromMs: T0, toMs: T0 + 180 * 60_000 });
  assert.equal(tr.byState.volatile.n, 1, 'only the read at 125 min is left');
});

test('a fill after a read that got no verdict is not credited to the read before it', async () => {
  await db.collection('snapshots').insertMany(Array.from({ length: 20 }, (_, i) => ({ at: at(i), blockTime: sec(i), mid: 1, rulesState: 'calm' })));
  await db.collection('intel').insertMany([read(1, 0, 'calm'), read(2, 20, 'thin')]); // no tick follows the second
  await db.collection('trades').insertMany([trade(1, -5, 'buy', 10, 100), trade(2, 25, 'sell', 20, 100)]); // +10, 25 min after the first read
  const tr = await trackRecord({ db, fromMs: T0 - 10 * 60_000, toMs: T0 + 100 * 60_000 });
  assert.deepEqual(Object.keys(tr.byState), ['calm'], 'the unevaluated read has no row');
  assert.equal(tr.byState.calm.pnlQuote, 0);
});

test('the window is limited to 7 days and a bad window throws', async () => {
  const day = 86_400_000;
  const tr = await trackRecord({ db, fromMs: T0 - 30 * day, toMs: T0 });
  assert.equal(tr.from, T0 - 7 * day);
  await assert.rejects(trackRecord({ db, fromMs: T0, toMs: T0 }), /fromMs/);
  await assert.rejects(trackRecord({ db, fromMs: NaN, toMs: T0 }), /fromMs/);
});

test('latestTrackRecord: the newest finished cycle that has one, else null', async () => {
  assert.equal(await latestTrackRecord(db), null, 'no learning_cycles collection yet');
  const cycles = db.collection('learning_cycles');
  const old = { byState: { calm: { n: 3, confirmedPct: 100, meanVol: 0.001, meanChangePct: 0.5, pnlQuote: 0 } }, from: 1, to: 2 };
  const fresh = { byState: { thin: { n: 2, confirmedPct: 50, meanVol: 0.01, meanChangePct: -1, pnlQuote: 1 } }, from: 3, to: 4 };
  await cycles.insertMany([
    { _id: 'c1', seq: 1, status: 'finished', trackRecord: old },
    { _id: 'c2', seq: 2, status: 'finished', trackRecord: fresh },
    { _id: 'c3', seq: 3, status: 'running', trackRecord: { byState: {}, from: 5, to: 6 } },
    { _id: 'c4', seq: 4, status: 'finished' },
    { _id: 'c5', seq: 5, status: 'failed', trackRecord: old },
  ]);
  assert.deepEqual(await latestTrackRecord(db), fresh);
});

test('latestTrackRecordCycle: that cycle\'s id, finish time and track record (what GET /api/intel/track-record serves), else null', async () => {
  assert.equal(await latestTrackRecordCycle(db), null);
  const tr = { byState: { calm: { n: 1, confirmedPct: 100, meanVol: 0.001, meanChangePct: 0, pnlQuote: 0 } }, from: 1, to: 2 };
  const finishedAt = new Date(T0);
  await db.collection('learning_cycles').insertMany([
    { _id: 'c1', seq: 1, status: 'finished', finishedAt, trackRecord: tr, candidates: [{ id: 's1' }], steps: { collect: {} } },
    { _id: 'c2', seq: 2, status: 'finished', finishedAt: new Date(T0 + 1), trackRecord: null },
  ]);
  assert.deepEqual(await latestTrackRecordCycle(db), { _id: 'c1', finishedAt, trackRecord: tr }, 'nothing else of the cycle is read');
  assert.deepEqual(await latestTrackRecord(db), tr);
});
