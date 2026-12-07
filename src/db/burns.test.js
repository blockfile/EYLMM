'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  insertBurn, paperBurnOnce, settleBurn, openBurns, blockingBurn, lastBurn, burnTotals, burnsPage, stampOwed,
} = require('./burns');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const AT = new Date('2026-12-01T12:00:00Z');
const trade = (id, mode, over = {}) => db.collection('trades').insertOne({ id, mode, status: 'filled', side: 'buy', tokenRaw: '1000', ...over });

test('stampOwed writes the owed and the bps on a trade once: a second stamp, at another bps, changes nothing', async () => {
  await trade(1, 'live');
  assert.deepEqual(await stampOwed(db, { tradeId: 1, owedRaw: 10n, bps: 100 }), { burnOwedRaw: '10', burnBps: 100 });
  assert.deepEqual(await stampOwed(db, { tradeId: 1, owedRaw: 50n, bps: 500 }), { burnOwedRaw: '10', burnBps: 100 }, 'the first stamp stands');
  const t = await db.collection('trades').findOne({ id: 1 });
  assert.deepEqual([t.burnOwedRaw, t.burnBps], ['10', 100]);
  await assert.rejects(stampOwed(db, { tradeId: 99, owedRaw: 1n, bps: 100 }), /trade #99/);
});

test('insertBurn numbers each burn; settleBurn moves only a sent burn, once', async () => {
  const b = await insertBurn(db, { mode: 'live', status: 'sent', amountRaw: 500n, at: AT, cycleId: null, from: '0xabc' });
  assert.equal(b.id, 1);
  assert.equal(b.amountRaw, '500', 'raw amounts are kept as strings');
  const done = await settleBurn(db, 1, { status: 'confirmed', burnedRaw: 500n, txHash: '0x11', settledAt: AT });
  assert.deepEqual([done.status, done.burnedRaw, done.txHash], ['confirmed', '500', '0x11']);
  assert.equal(await settleBurn(db, 1, { status: 'failed', burnedRaw: 0n }), null, 'a settled burn is never moved again');
  assert.equal((await db.collection('burns').findOne({ id: 1 })).status, 'confirmed');
  assert.equal((await insertBurn(db, { mode: 'live', status: 'sent', amountRaw: '1', at: AT })).id, 2);
});

test('paperBurnOnce writes one confirmed paper burn per trade; the second call returns the first', async () => {
  const first = await paperBurnOnce(db, { tradeId: 7, amountRaw: 25n, at: AT });
  assert.equal(first.inserted, true);
  assert.deepEqual(
    { ...first.burn, _id: undefined },
    { _id: undefined, id: 1, mode: 'paper', status: 'confirmed', tradeId: 7, amountRaw: '25', burnedRaw: '25', at: AT, settledAt: AT, txHash: null, cycleId: null, from: null, error: null },
  );
  const again = await paperBurnOnce(db, { tradeId: 7, amountRaw: 99n, at: AT });
  assert.equal(again.inserted, false);
  assert.equal(again.burn.amountRaw, '25', 'the stored amount, never the new one');
  assert.equal(await db.collection('burns').countDocuments({ mode: 'paper' }), 1);
  await assert.rejects(paperBurnOnce(db, { tradeId: 8, amountRaw: 0n, at: AT }), /above 0/);
});

test('burnTotals adds owed from the stamped trades of the mode, burned from confirmed and failed burns, in flight from sent ones', async () => {
  await trade(1, 'live', { burnOwedRaw: '100' });
  await trade(2, 'live', { burnOwedRaw: '50' });
  await trade(3, 'live'); // not stamped (BURN_PCT was 0)
  await trade(4, 'paper', { burnOwedRaw: '7' });
  await insertBurn(db, { mode: 'live', status: 'confirmed', amountRaw: 60n, burnedRaw: 60n, at: AT });
  await insertBurn(db, { mode: 'live', status: 'failed', amountRaw: 10n, burnedRaw: 4n, at: AT }); // the chain burned 4 of it
  await insertBurn(db, { mode: 'live', status: 'sent', amountRaw: 30n, at: AT });
  await insertBurn(db, { mode: 'live', status: 'refused', amountRaw: 999n, burnedRaw: 0n, at: AT });
  await insertBurn(db, { mode: 'live', status: 'dropped', amountRaw: 999n, burnedRaw: 0n, at: AT });
  await paperBurnOnce(db, { tradeId: 4, amountRaw: 7n, at: AT });
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: 150n, burnedRaw: 64n, inFlightRaw: 30n, confirmed: 1, owing: 2 });
  assert.deepEqual(await burnTotals(db, 'paper'), { owedRaw: 7n, burnedRaw: 7n, inFlightRaw: 0n, confirmed: 1, owing: 1 });
  await clearDatabase(db);
  assert.deepEqual(await burnTotals(db, 'live'), { owedRaw: 0n, burnedRaw: 0n, inFlightRaw: 0n, confirmed: 0, owing: 0 });
});

test('burnTotals is exact on raw amounts far past a double, and fails closed on a stored amount that is not one', async () => {
  const big = 10n ** 30n;
  await trade(1, 'live', { burnOwedRaw: String(big + 1n) });
  await trade(2, 'live', { burnOwedRaw: String(big + 2n) });
  await insertBurn(db, { mode: 'live', status: 'confirmed', amountRaw: big + 1n, burnedRaw: big + 1n, at: AT });
  const t = await burnTotals(db, 'live');
  assert.equal(t.owedRaw, 2n * big + 3n);
  assert.equal(t.burnedRaw, big + 1n);
  await trade(3, 'live', { burnOwedRaw: 'oops' });
  await assert.rejects(burnTotals(db, 'live'));
  await db.collection('trades').deleteOne({ id: 3 });
  await trade(4, 'live', { burnOwedRaw: '-5' });
  await assert.rejects(burnTotals(db, 'live'), /not a whole raw amount/);
});

test('openBurns lists live sent burns oldest first; blockingBurn names a sent burn or a failed one nobody has reviewed', async () => {
  assert.equal(await blockingBurn(db), null);
  await insertBurn(db, { mode: 'live', status: 'confirmed', amountRaw: 1n, burnedRaw: 1n, at: AT });
  await insertBurn(db, { mode: 'live', status: 'refused', amountRaw: 1n, burnedRaw: 0n, at: AT });
  await paperBurnOnce(db, { tradeId: 1, amountRaw: 1n, at: AT });
  assert.equal(await blockingBurn(db), null, 'confirmed, refused and paper burns block nothing');
  await insertBurn(db, { mode: 'live', status: 'failed', amountRaw: 1n, burnedRaw: 0n, at: AT, error: 'no log' });
  assert.equal((await blockingBurn(db)).id, 4);
  await db.collection('burns').updateOne({ id: 4 }, { $set: { reviewedAt: AT } });
  assert.equal(await blockingBurn(db), null, 'a failed burn an operator has reviewed blocks nothing');
  await insertBurn(db, { mode: 'live', status: 'sent', amountRaw: 2n, at: AT });
  await insertBurn(db, { mode: 'live', status: 'sent', amountRaw: 3n, at: AT });
  assert.equal((await blockingBurn(db)).id, 5);
  assert.deepEqual((await openBurns(db)).map((b) => b.id), [5, 6]);
});

test('lastBurn is the newest burn of the mode; burnsPage pages newest first by id', async () => {
  assert.equal(await lastBurn(db, 'live'), null);
  for (let i = 0; i < 5; i += 1) await insertBurn(db, { mode: 'live', status: 'confirmed', amountRaw: 1n, burnedRaw: 1n, at: new Date(AT.getTime() + i * 1000) });
  await paperBurnOnce(db, { tradeId: 9, amountRaw: 1n, at: AT });
  assert.equal((await lastBurn(db, 'live')).id, 5);
  assert.equal((await lastBurn(db, 'paper')).id, 6);
  assert.deepEqual((await burnsPage(db, { mode: 'live', limit: 2 })).map((b) => b.id), [5, 4]);
  assert.deepEqual((await burnsPage(db, { mode: 'live', limit: 2, before: 4 })).map((b) => b.id), [3, 2]);
  assert.deepEqual((await burnsPage(db, { mode: 'paper' })).map((b) => b.id), [6]);
  assert.equal((await burnsPage(db, { mode: 'live' }))[0]._id, undefined);
});
