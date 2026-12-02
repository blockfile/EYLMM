'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getState, patchState, activePauses } = require('./state');
const { loadConfig } = require('../config');
const { startMongo } = require('../../test/helpers/mongo');

const config = loadConfig({ MONGODB_URI: 'mongodb://x', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5', MAX_TRADE_PCT: '3' });
let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => { await mongo.db.collection('state').deleteMany({}); });

test('patchState refuses before the state document exists', async () => {
  await assert.rejects(patchState(mongo.db, { lastTickAt: new Date() }), /no state document yet/);
});

test('the first getState creates the defaults; limits are a copy of config.limits', async () => {
  const s = await getState(mongo.db, config);
  assert.deepEqual(s, {
    _id: 'agent',
    ingestCursor: null, ref: null,
    switches: { swaps: false, funding: false, learning: false, bands: true },
    strategy: { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null },
    bands: { hold: null, removeDue: null, ladder: null, lastPostAt: null, removedAt: null, unvaluedSince: null, summary: null },
    limits: { ...config.limits },
    pauses: { operator: null, daily_loss: null, barred: null, claude: null, limits_corrupt: null },
    kill: null,
    lastIntelAt: null, intelRequested: false, fundingRequested: false, lastFundingAt: null, lastGasTopupAt: null,
    lastTickAt: null, lastGoodReadAt: null, startedAt: null,
  });
  assert.equal(s.limits.maxTradePct, 3);
});

test('a stored state is returned as it is, never reset to the config', async () => {
  await getState(mongo.db, config);
  await patchState(mongo.db, { 'limits.maxTradePct': 2, ingestCursor: 1234 });
  const again = await getState(mongo.db, config);
  assert.equal(again.limits.maxTradePct, 2);
  assert.equal(again.ingestCursor, 1234);
});

test('patchState sets dotted paths and returns the new document', async () => {
  await getState(mongo.db, config);
  const at = new Date('2026-12-01T12:00:00.000Z');
  const s = await patchState(mongo.db, { 'switches.swaps': true, 'pauses.operator': { reason: 'manual', at, until: null }, ref: { value: 0.5, blockTime: 100 } });
  assert.equal(s.switches.swaps, true);
  assert.equal(s.switches.funding, false, 'siblings are untouched');
  assert.deepEqual(s.pauses.operator, { reason: 'manual', at, until: null });
  assert.equal(s.pauses.claude, null);
  assert.deepEqual(s.ref, { value: 0.5, blockTime: 100 });
  assert.deepEqual(await patchState(mongo.db, {}), s, 'an empty patch reads the document');
});

test('activePauses lists kill first, then every pause in force; an expired pause is over', () => {
  const now = Date.parse('2026-12-01T12:00:00.000Z');
  const state = {
    kill: { reason: 'drawdown', at: new Date(now - 1000), by: 'drawdown' },
    pauses: {
      operator: { reason: 'manual', at: new Date(now - 5000), until: null },
      daily_loss: { reason: 'loss', at: new Date(now - 5000), until: new Date(now + 60_000) },
      barred: { reason: 'barred', at: new Date(now - 7_200_000), until: new Date(now - 1) },
      claude: null,
    },
  };
  assert.deepEqual(activePauses(state, now), [
    { by: 'kill', reason: 'drawdown', until: null },
    { by: 'operator', reason: 'manual', until: null },
    { by: 'daily_loss', reason: 'loss', until: new Date(now + 60_000) },
  ]);
  assert.deepEqual(activePauses({ kill: null, pauses: { operator: null, daily_loss: null, barred: null, claude: null } }, now), []);
  // A corrupt stored limit's pause (hardening Task 4, M-3): no end until a limits command clears it.
  assert.deepEqual(activePauses({ kill: null, pauses: { limits_corrupt: { reason: 'stored runtime limits not valid: maxTradePct', at: new Date(now), until: null } } }, now), [
    { by: 'limits_corrupt', reason: 'stored runtime limits not valid: maxTradePct', until: null },
  ]);
  assert.deepEqual(activePauses({ kill: null, pauses: { claude: { reason: 'thin', until: new Date(now) } } }, now), [], 'until == now is over');
});

test('a stage 1 state document without strategy or switches.learning is returned unchanged', async () => {
  const { defaultState, STATE_ID } = require('./state');
  const { strategyStateOf } = require('../strategy/versions');
  const stage1 = defaultState(config);
  delete stage1.strategy;
  delete stage1.switches.learning;
  await mongo.db.collection('state').insertOne({ _id: STATE_ID, ...stage1 });
  const s = await getState(mongo.db, config);
  assert.equal(s.strategy, undefined, 'getState does not backfill: the agent patches it in init');
  assert.equal(s.switches.learning, undefined);
  assert.deepEqual(strategyStateOf(s), { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null });
});
