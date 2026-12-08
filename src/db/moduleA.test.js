'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { insertScore, scoresPage } = require('./moduleA');
const { insertSwaps, swapFlowsBetween, priceBefore, firstSwapTime } = require('./swaps');
const { emitEvent, eventsAfter, EVENT_TYPES } = require('./events');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

// Module A's storage (Module A plan, Task 7): one row a closed minute, its event, and the swap reads.
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });
const row = (minute, outcome = 'scored') => ({ at: new Date(minute * 60_000), minute, t: (minute + 1) * 60, outcome });

test('module_scores: ids from 1, newest first, a cursor, at most one row a minute', async () => {
  assert.deepEqual(await insertScore(db, row(10)), { id: 1, ...row(10) });
  assert.equal((await insertScore(db, row(11, 'no_score'))).id, 2);
  assert.deepEqual((await scoresPage(db, {})).map((r) => r.id), [2, 1]);
  assert.deepEqual((await scoresPage(db, { before: 2 })).map((r) => r.id), [1]);
  assert.deepEqual((await scoresPage(db, { limit: 1 })).map((r) => r.id), [2]);
  assert.ok(!('_id' in (await scoresPage(db, {}))[0]));
  await assert.rejects(insertScore(db, row(11)), (err) => err.code === 11000, 'a second row for minute 11');
  assert.throws(() => scoresPage(db, { before: 'x' }), /before: not a module A evaluation cursor/);
});

test('module_a is an event type, and its data is the row as stored', async () => {
  assert.ok(EVENT_TYPES.includes('module_a'));
  const saved = await insertScore(db, row(20));
  const seq = await emitEvent(db, 'module_a', saved);
  const [e] = await eventsAfter(db, seq - 1);
  assert.deepEqual([e.type, e.data], ['module_a', saved]);
});

test('the swap reads Module A needs: [from, until) in chain order with prices; the price before a second; the first swap', async () => {
  const sw = (blockNumber, logIndex, blockTime, priceAfter) => ({
    txHash: `0x${blockNumber.toString(16)}${logIndex}`, blockNumber, logIndex, blockTime, trader: '0x00000000000000000000000000000000000000a1', side: 'buy', quote: 1, ours: false, priceAfter,
    amountInRaw: '1',
  });
  assert.equal(await firstSwapTime(db), null);
  assert.equal(await priceBefore(db, 1000), null);
  await insertSwaps(db, [sw(12, 0, 160, 1.2), sw(10, 1, 100, 1.1), sw(10, 0, 100, 1.0), sw(13, 0, 220, 1.3)]);
  const got = await swapFlowsBetween(db, 100, 220);
  assert.deepEqual(got.map((s) => [s.blockNumber, s.logIndex, s.priceAfter]), [[10, 0, 1.0], [10, 1, 1.1], [12, 0, 1.2]]);
  assert.deepEqual(Object.keys(got[0]).sort(), ['blockNumber', 'blockTime', 'logIndex', 'ours', 'priceAfter', 'quote', 'side', 'trader', 'txHash']);
  assert.equal(await priceBefore(db, 160), 1.1, 'the later of two swaps in the same second');
  assert.equal(await priceBefore(db, 100), null);
  assert.equal(await firstSwapTime(db), 100);
});
