'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { toQuantity } = require('ethers');
const { createPendingTrades } = require('./pendingTrades');
const { newManagedLedger } = require('../engine/managedLedger');
const { newPortfolio } = require('../exec/portfolio');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertDecision } = require('../db/decisions');
const { bookLandedFunding } = require('../funding/claim');
const { SPLITTER } = require('../montra/abi');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { W, liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { failingOnce } = require('../../test/helpers/dbProxy');

const NOW_MS = Date.parse('2026-12-01T12:00:00Z');
const NOW_SEC = NOW_MS / 1000;
const poolInfo = poolInfoFixture();
const hash = `0x${'4b'.repeat(32)}`;
const entry = { action: 'buy', amountInRaw: '10', expectedOutRaw: '30', minOutRaw: '23', impactBps: 1, managed: { kind: 'entry', episodeId: 5 } };
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const seed = (mode, managed) => savePortfolio(db, mode, {
  ...newPortfolio({ startQuoteRaw: 100n, startTokenRaw: 700n, day: '2026-12-01' }), managed,
});

function booking(agentDb, trading = null) {
  const pending = createPendingTrades({ db: agentDb, config: liveConfig(), log: quietLog(), now: () => NOW_MS, ctxs: { trading } });
  pending.setPool(poolInfo, 0);
  return pending;
}

test('paper fill retries share the portfolio booking key', async () => {
  await seed('paper', newManagedLedger(NOW_MS - 1, 25n));
  const decision = await insertDecision(db, { mode: 'paper', outcome: 'paper_filled', proposal: entry, at: new Date(NOW_MS) });
  const fill = { side: 'buy', status: 'filled', quoteRaw: '10', tokenRaw: '25', gasWei: '1', blockTime: NOW_SEC };
  const pending = booking(failingOnce(db, 'trades', 'updateOne'));
  await assert.rejects(pending.recordStep12({ mode: 'paper', decision, fill, outcome: 'paper_filled', error: null }), /trades\.updateOne failed/);
  const saved = await getPortfolio(db, 'paper');
  assert.equal(saved.tokenRaw, '725');
  assert.deepEqual(saved.managed, {
    activatedAtMs: NOW_MS - 1, availableQuoteRaw: '15', tokenRaw: '25', costQuoteRaw: '10', lastEntryEpisodeId: 5, lastSellSec: null,
  });
  await pending.finishUnbooked('paper');
  assert.deepEqual(await getPortfolio(db, 'paper'), saved);
  assert.equal((await db.collection('trades').findOne({ decisionId: decision.id })).booked, true);
});

test('an orphan live buy applies the same ledger when its receipt is settled by the operator', async () => {
  const initial = { ...newManagedLedger(NOW_MS - 1), availableQuoteRaw: '25' };
  await seed('live', initial);
  const decision = await insertDecision(db, { mode: 'live', outcome: 'live_pending', tradeId: null, proposal: entry, at: new Date(NOW_MS) });
  let status = 'sent';
  const pending = booking(db, {
    repo: { findSend: async () => ({ hash, status }) },
    read: { call: async (method) => method === 'eth_getBlockByNumber' ? { timestamp: toQuantity(NOW_SEC) } : null },
  });
  await pending.adoptOrphans();
  await pending.finishPendingTrades();
  assert.deepEqual((await getPortfolio(db, 'live')).managed, initial);

  const trade = await db.collection('trades').findOne({ decisionId: decision.id });
  status = 'mined';
  await db.collection('trades').updateOne({ id: trade.id }, { $set: { stuck: true } });
  const settled = await pending.settleHook({ tradeId: trade.id, amountOutRaw: '24', reason: 'received 24 raw units' });
  assert.equal(settled.result.status, 'filled');
  await pending.finishPendingTrades();
  assert.deepEqual((await getPortfolio(db, 'live')).managed, {
    ...initial, availableQuoteRaw: '15', tokenRaw: '24', costQuoteRaw: '10', lastEntryEpisodeId: 5,
  });
});

test('recovery credits only landed funding from active cycles and applies a splitter sweep after the collect', async () => {
  await seed('live', newManagedLedger(NOW_MS));
  const mined = (step) => ({ step, status: 'mined' });
  const recover = (doc, rows) => bookLandedFunding({ db, poolInfo, doc, repo: { getSends: async () => rows }, nowMs: NOW_MS + 1000 });
  await recover({ id: 1, mode: 'recipient', toTradingRaw: '15', at: new Date(NOW_MS - 1) }, [mined('to-trading')]);
  const split = { id: 2, mode: 'splitter', collectRaw: '12', toTradingRaw: '10', toOwnerRaw: '14', at: new Date(NOW_MS) };
  const steps = [mined('to-owner'), mined('collect')];
  await recover(split, steps);
  await recover(split, steps);
  assert.equal((await getPortfolio(db, 'live')).managed.availableQuoteRaw, '0');
  const recipient = { id: 3, mode: 'recipient', toTradingRaw: '20', at: new Date(NOW_MS + 1) };
  await recover(recipient, [{ step: 'to-trading', status: 'sent' }, mined('claim'), mined('to-owner')]);
  await recover(recipient, [{ step: 'to-trading', status: 'reverted' }, mined('claim')]);
  assert.equal((await getPortfolio(db, 'live')).managed.availableQuoteRaw, '0');
  await recover(recipient, [mined('to-trading')]);
  await recover(recipient, [mined('to-trading')]);
  const live = await getPortfolio(db, 'live');
  assert.equal(live.managed.availableQuoteRaw, '20');
  assert.deepEqual(live.fundingBooked, ['1:to-trading', '2:collect', '2:to-owner', '3:to-trading']);
});

test('recovery credits the collected amount only when a held splitter collect has matching receipt evidence', async () => {
  await seed('live', newManagedLedger(NOW_MS));
  const recipient = W.owner;
  const row = { step: 'collect', status: 'mined', from: recipient, hash };
  const doc = { id: 1, mode: 'splitter', at: new Date(NOW_MS), collectRaw: '50', toTradingRaw: null };
  const args = { db, poolInfo, repo: { getSends: async () => [row] }, nowMs: NOW_MS + 1000, splitter: W.splitter };
  const read = (logs) => ({ call: async () => ({ status: '0x1', logs }) });
  await bookLandedFunding({ ...args, doc, read: read([]) });
  assert.equal((await getPortfolio(db, 'live')).managed.availableQuoteRaw, '0', 'no credit for the amount requested');
  const collected = SPLITTER.encodeEventLog('Collected', [recipient, recipient, 19n]);
  await bookLandedFunding({ ...args, doc: { ...doc, id: 2 }, read: read([{ address: W.splitter, ...collected }]) });
  assert.equal((await getPortfolio(db, 'live')).managed.availableQuoteRaw, '19');
});
