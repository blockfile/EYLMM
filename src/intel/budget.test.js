'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { costOf, spentToday } = require('./budget');

const IC = { priceInPerMtok: 4, priceOutPerMtok: 20 };
const close = (a, b) => assert.ok(Math.abs(a - b) < 1e-12, `${a} is not ${b}`);

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => { await db.collection('intel').deleteMany({}); });

test('costOf counts input, cache reads at 0.1x, cache writes at 1.25x and output', () => {
  const usage = { input_tokens: 1000, output_tokens: 500, cache_read_input_tokens: 2000, cache_creation_input_tokens: 400 };
  // (1000 + 200 + 500) x $4/M + 500 x $20/M = 0.0068 + 0.01
  close(costOf(usage, IC), 0.0168);
});

test('costOf treats missing or bad fields as zero, and no usage as free', () => {
  close(costOf({ input_tokens: 1_000_000 }, IC), 4);
  close(costOf({ output_tokens: -5, input_tokens: 'x' }, IC), 0);
  assert.equal(costOf(null, IC), 0);
});

test('spentToday sums only the current UTC day', async () => {
  const day = Date.UTC(2026, 11, 1);
  await db.collection('intel').insertMany([
    { id: 1, at: new Date(day - 1), costUsd: 7 },
    { id: 2, at: new Date(day), costUsd: 0.25 },
    { id: 3, at: new Date(day + 10 * 3600000), costUsd: 0.5 },
    { id: 4, at: new Date(day + 86400000), costUsd: 9 },
    { id: 5, at: new Date(day + 3600000) },
  ]);
  close(await spentToday(db, day + 12 * 3600000), 0.75);
  assert.equal(await spentToday(db, day + 3 * 86400000), 0);
});
