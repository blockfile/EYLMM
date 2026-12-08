'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getAddress } = require('ethers');
const { LENS } = require('../montra/abi');
const { shortHash } = require('../market/price');
const { acquireLock } = require('../db/lock');
const { getState } = require('../db/state');
const { getPortfolio } = require('../db/portfolio');
const { insertCommand, listCommands } = require('../db/commands');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { dbFailing, dbOverriding } = require('../../test/helpers/dbProxy');
const { LockLostError, createAgent } = require('./tick');
const { fakeAnthropic, okReply, CALM_READ } = require('../../test/helpers/fakeAnthropic');
const { W, quietLog } = require('../../test/helpers/liveWorld');
const { NOT_SEEDED, trading, fee, E18, OWNER, traderA, traderB, agentFor, dipAndTick, sendCalls, lock, ADDRESS, FUND_ENV, FUND_WORLD, unbroadcast, setupDb, waitForIntel } = require('../../test/helpers/agentHarness');

let db;
setupDb((d) => { db = d; });

test('the stored snapshot holds each window\'s outside flow: the owner\'s and the fee wallet\'s swaps are not outside', async () => {
  const a = await agentFor({ env: { EXCLUDED_WALLETS: traderB }, withFee: true });
  await lock(a);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 40 });
  a.world.externalSwap({ trader: fee.address, side: 'buy', quote: 25 });
  await a.agent.tick();
  // A swap's quote is the Swap event's, net of the hook's fee: read back as stored.
  const quoteOf = new Map((await db.collection('swaps').find().toArray()).map((s) => [s.trader.toLowerCase(), s.quote]));
  const w = (await db.collection('snapshots').findOne(NOT_SEEDED, { sort: { at: -1 } })).metrics.w5m;
  assert.equal(w.trades, 3);
  assert.ok(Math.abs(w.poolVolQuote - [...quoteOf.values()].reduce((x, y) => x + y, 0)) < 1e-9, `pool volume ${w.poolVolQuote}`);
  assert.deepEqual([w.outsideTrades, w.outsideBuyVolQuote, w.outsideSellVolQuote, w.outsideVolQuote], [1, quoteOf.get(traderA), 0, quoteOf.get(traderA)]);
});

test('the agent names its fee wallet in state.info at its start, for the API\'s owner marks; null with none loaded', async () => {
  const none = await agentFor();
  await lock(none);
  await none.agent.tick();
  assert.equal((await getState(db, none.config)).info.feeAddress, null);
  const withFee = await agentFor({ withFee: true });
  await lock(withFee);
  await withFee.agent.tick();
  assert.equal((await getState(db, withFee.config)).info.feeAddress, fee.address);
});

test('ticks on the fake chain reach a paper fill, and with the live switches off nothing is ever sent', async () => {
  const a = await agentFor();
  await dipAndTick(a);
  await a.agent.tick();

  const swaps = await db.collection('swaps').find().toArray();
  assert.equal(swaps.length, 2, 'the other traders\' swaps were ingested');
  assert.ok(await db.collection('snapshots').countDocuments(NOT_SEEDED) >= 4);
  const trades = await db.collection('trades').find().toArray();
  assert.equal(trades.length, 1);
  assert.equal(trades[0].mode, 'paper');
  assert.equal(trades[0].side, 'buy');
  assert.equal(trades[0].status, 'filled');
  const decision = await db.collection('decisions').findOne({ id: trades[0].decisionId });
  assert.equal(decision.outcome, 'paper_filled');
  assert.equal(decision.tradeId, trades[0].id);
  assert.ok(decision.checks.length >= 16 && decision.checks.every((c) => c.ok));
  const paper = await getPortfolio(db, 'paper');
  assert.equal(BigInt(paper.tokenRaw), BigInt(trades[0].tokenRaw));
  const types = new Set((await db.collection('events').find().toArray()).map((e) => e.type));
  for (const t of ['tick', 'decision', 'trade']) assert.ok(types.has(t), `a ${t} event`);

  // Live off: the sender was never reached, nothing was broadcast, the context is dry, and no raw
  // send RPC is exposed on it (guardSends' DryRunError fence is tested in dryrun.test.js).
  assert.equal(a.sends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal(sendCalls(a.world).length, 0);
  assert.equal(a.ctx.dryRun, true);
  assert.equal(a.ctx.sendRpc, undefined);
});

test('with LIVE_SWAPS_ALLOWED but the runtime switch off, it still trades on paper only', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' } });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  await a.agent.tick();
  assert.equal((await db.collection('trades').findOne()).mode, 'paper');
  assert.equal(a.sends.length, 0);
  assert.equal(a.world.attempts.length, 0);
});

test('Claude\'s read never blocks the tick, and once it lands the next tick merges it', async () => {
  let release;
  const client = fakeAnthropic([() => new Promise((r) => { release = () => r(okReply({ ...CALM_READ, state: 'volatile', confidence: 0.9 })); })]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key', INTEL_TIMEOUT_MS: '5000' }, anthropicClient: client });
  await acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
  await a.agent.tick(); // resolves while Claude has not answered
  assert.equal(client.calls.length, 1);
  assert.equal(await db.collection('intel').countDocuments(), 0);
  assert.equal((await db.collection('snapshots').findOne(NOT_SEEDED)).effective.source, 'rules');
  // M5: the rules need 3 prices before they read calm (an unknown state Claude cannot loosen).
  a.clock.advance(5000);
  await a.agent.tick();

  release();
  await waitForIntel(db, 1);
  a.clock.advance(5000);
  await a.agent.tick();
  const latest = await db.collection('snapshots').find().sort({ at: -1 }).limit(1).next();
  assert.equal(latest.effectiveState, 'volatile');
  assert.equal(latest.effective.source, 'claude');
  assert.equal(client.calls.length, 1, 'not due again for INTEL_EVERY_MIN');
});

test('a lost lock stops trading at once: the tick throws before any fill, and every later tick refuses', async () => {
  const a = await agentFor();
  await dipAndTick(a);
  await db.collection('locks').updateOne({ _id: 'agent' }, { $set: { owner: 'someone-else' } });
  await assert.rejects(a.agent.tick(), LockLostError);
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.equal(await db.collection('decisions').countDocuments({ outcome: { $ne: 'wait' } }), 0);
  const calls = a.world.rpc.calls.length;
  await assert.rejects(a.agent.tick(), LockLostError);
  assert.equal(a.world.rpc.calls.length, calls, 'nothing read or sent after the lock was lost');
});

test('an operator pause stops trading until a resume', async () => {
  const a = await agentFor();
  await dipAndTick(a);
  await insertCommand(db, { type: 'pause', body: { reason: 'checking something' }, by: 'ab12cd34' });
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 0);
  a.clock.advance(5000);
  await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 1);
});

test('a failed read writes no snapshot, and 30 s without a good read is a stale_data anomaly', async () => {
  let failing = false;
  const a = await agentFor({ readRpc: (rpc) => overlayRpc(rpc, { eth_getBlockByNumber: (p, next) => (failing ? Promise.reject(new Error('node down')) : next()) }) });
  await acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
  await a.agent.tick();
  failing = true;
  a.clock.advance(35_000);
  await a.agent.tick();
  assert.equal(await db.collection('snapshots').countDocuments(NOT_SEEDED), 1);
  const stale = await db.collection('anomalies').findOne({ type: 'stale_data' });
  assert.ok(stale);
  assert.ok((await db.collection('events').find({ type: 'anomaly' }).toArray()).length >= 1);
});

test('Claude\'s input names traders only by short hash: no full address reaches the request or the stored read', async () => {
  const client = fakeAnthropic([okReply()]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key' }, anthropicClient: client });
  await lock(a);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  await a.agent.tick();
  await waitForIntel(db, 1);
  assert.equal(client.calls.length, 1);
  const request = JSON.stringify(client.calls[0]);
  assert.doesNotMatch(request, ADDRESS);
  assert.ok(request.includes(shortHash(traderA)));
  const doc = await db.collection('intel').findOne();
  assert.doesNotMatch(JSON.stringify(doc.input), ADDRESS);
  assert.equal(doc.input.summary.swaps.length, 1);
  assert.equal(doc.input.summary.swaps[0].trader, shortHash(traderA));
  assert.equal(doc.input.summary.pool.tokenSymbol, 'TKN');
  assert.equal(typeof doc.input.summary.market.mid, 'number');
});

test('the ingest cursor moves only with what ingestSwaps returns, and a cursor stuck behind unknown traders is logged', async () => {
  let hide = false;
  const a = await agentFor({ readRpc: (rpc) => overlayRpc(rpc, { eth_getTransactionByHash: (p, next) => (hide ? Promise.resolve(null) : next()) }) });
  const cursor = async () => (await getState(db, a.config)).ingestCursor;
  const stuck = () => a.log.lines.filter((l) => l.level === 'warn' && /cursor/.test(l.message)).length;
  await lock(a);
  await a.agent.tick();
  // A block short of the pool read's: the head block is read again next tick (M12).
  assert.equal(await cursor(), a.world.head() - 1);
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  const swapBlock = a.world.head();
  hide = true; // the node no longer returns the transaction, so its trader is unknown
  await a.agent.tick();
  assert.equal(await cursor(), swapBlock - 1, 'up to the block before the swap whose trader is unknown');
  assert.equal(stuck(), 0, 'the cursor still moved this tick');
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal(await cursor(), swapBlock - 1);
  assert.equal(stuck(), 1);
  assert.equal(await db.collection('swaps').countDocuments(), 0);
  hide = false;
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal(await db.collection('swaps').countDocuments(), 1);
  assert.equal(await cursor(), a.world.head() - 1);
});

test('Claude\'s input carries inventory and P&L from the last valuation: numbers only', async () => {
  const client = fakeAnthropic([okReply(), okReply()]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key', PAPER_START_TOKEN: '1000' }, anthropicClient: client });
  await lock(a);
  await a.agent.tick();
  await waitForIntel(db, 1);
  assert.equal((await db.collection('intel').findOne({ id: 1 })).input.summary.inventory, null, 'nothing valued before the first tick');
  const { valuation: v } = await db.collection('snapshots').findOne(NOT_SEEDED);
  await insertCommand(db, { type: 'intel_run', body: {}, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  await waitForIntel(db, 2);
  const inventory = (await db.collection('intel').findOne({ id: 2 })).input.summary.inventory;
  assert.deepEqual(inventory, { mode: 'paper', capitalQuote: v.capitalQuote, tokenValueShare: v.tokenValueShare, unrealizedQuote: v.unrealizedQuote, realizedQuote: 0 });
  assert.ok(v.tokenValueShare > 0 && v.unrealizedQuote < 0, 'real numbers: tokens held, valued after the fee');
});

test('a lock lost before the tick starts: no command is applied, nothing is read or sent', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await unbroadcast('trade:8');
  await insertCommand(db, { type: 'pause', body: { reason: 'checking' }, by: 'ab12cd34' });
  await acquireLock(db, 'someone-else', 60_000, { nowMs: a.clock.now() });
  await assert.rejects(a.agent.tick(), LockLostError);
  assert.equal((await listCommands(db, { limit: 1 }))[0].status, 'pending');
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal(a.world.rpc.calls.length, 0);
});

test('a lock lost while funding is checked stops the tick before any funding send', async () => {
  let steal = false;
  const claimable = LENS.getFunction('creatorClaimable').selector;
  const a = await agentFor({
    env: FUND_ENV, world: FUND_WORLD, switches: { swaps: false, funding: true },
    readRpc: (rpc) => overlayRpc(rpc, {
      eth_call: async (p, next) => {
        if (steal && String(p[0].data).startsWith(claimable)) await db.collection('locks').updateOne({ _id: 'agent' }, { $set: { owner: 'someone-else' } });
        return next();
      },
    }),
  });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  steal = true; // taken while fundingDue reads what is claimable
  await assert.rejects(a.agent.tick(), LockLostError);
  assert.equal(await db.collection('funding').countDocuments(), 0);
  assert.equal(a.world.attempts.length, 0);
});

test('item 14: stale_data is measured at check time against the time of the successful pool read', async () => {
  let slow = false;
  let clock = null;
  // On the dip tick, the swap ingest after the pool read takes 31 s.
  const a = await agentFor({ readRpc: (rpc) => overlayRpc(rpc, { eth_getLogs: async (p, next) => { if (slow) { slow = false; clock.advance(31_000); } return next(); } }) });
  clock = a.clock;
  await dipAndTick(a);
  slow = true;
  await a.agent.tick();
  const d = await db.collection('decisions').findOne({ outcome: { $ne: 'wait' } });
  assert.equal(d.outcome, 'blocked');
  const stale = d.checks.find((c) => c.code === 'stale_data');
  assert.equal(stale.ok, false);
  assert.match(stale.detail, /31 s old/);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('a tick applies the operator\'s approval before it reads the market, and leaves learning_run to the learner', async () => {
  const { ensureBaseline } = require('../strategy/versions');
  const { baselineParams, withParam } = require('../strategy/params');
  const a = await agentFor();
  await lock(a);
  const t0 = a.clock.now();
  await ensureBaseline(db, a.config);
  await db.collection('strategies').insertOne({
    _id: 'v1.1', seq: 2, label: 'v1.1', parentId: 'v1.0', source: 'learned', params: withParam(baselineParams(a.config), 'edgeBps', 60),
    changes: [{ param: 'edgeBps', from: 50, to: 60 }], cycleId: 'c1', status: 'proposed', statusAt: new Date(t0), createdAt: new Date(t0),
    activatedAt: null, retiredAt: null, evidence: { replay: null, stress: null, own: null, shadow: null }, explanation: null, reason: null,
  });
  const learn = await insertCommand(db, { type: 'learning_run', body: {}, by: 'ab12cd34' });
  const approve = await insertCommand(db, { type: 'strategy_activate', body: { versionId: 'v1.1' }, by: 'ab12cd34' });
  await a.agent.tick();
  const statusById = Object.fromEntries((await listCommands(db)).map((c) => [c.id, c.status]));
  assert.deepEqual([statusById[approve.id], statusById[learn.id]], ['applied', 'pending']);
  assert.equal(a.agent.strategyView().activeId, 'v1.1', 'this tick already runs the approved version');
  assert.deepEqual((await getState(db, a.config)).strategy.probation, { previousId: 'v1.0', until: new Date(t0 + 48 * 3_600_000) });
});

test('Claude\'s input carries the latest finished cycle\'s track record: numbers only, and nothing when there is no cycle', async () => {
  const trackRecord = { from: 1, to: 1 + 48 * 3600_000, byState: { thin: { n: 4, confirmedPct: 25, meanVol: 0.0123, meanChangePct: -1.5, pnlQuote: 0.4 } } };
  const older = { from: 1, to: 2, byState: { calm: { n: 9, confirmedPct: 99, meanVol: 0, meanChangePct: 0, pnlQuote: 0 } } };
  await db.collection('learning_cycles').insertMany([
    { _id: 'c1', seq: 1, status: 'finished', trackRecord: older },
    { _id: 'c2', seq: 2, status: 'finished', trackRecord },
    { _id: 'c3', seq: 3, status: 'running', trackRecord: older },
  ]);
  const client = fakeAnthropic([okReply(), okReply()]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key' }, anthropicClient: client });
  await lock(a);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  await a.agent.tick();
  await waitForIntel(db, 1);
  const summary = (await db.collection('intel').findOne({ id: 1 })).input.summary;
  assert.deepEqual(summary.trackRecord, { windowHours: 48, byState: { thin: { n: 4, confirmedPct: 25, meanVol: 0.0123, meanChangePct: -1.5, pnlQuote: 0.4 } } });
  assert.doesNotMatch(JSON.stringify(client.calls[0]), ADDRESS);
  assert.match(client.calls[0].messages[0].content, /"trackRecord":\{"windowHours":48/);

  await db.collection('learning_cycles').deleteMany({});
  await insertCommand(db, { type: 'intel_run', body: {}, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  await waitForIntel(db, 2);
  const second = (await db.collection('intel').findOne({ id: 2 })).input.summary;
  assert.equal('trackRecord' in second, false, 'no learning cycle: the stage 1 input');
  assert.equal(client.calls[1].messages[0].content.includes('trackRecord'), false);
});

// C1 (final review): step 12's own fill is booked exactly once, as step 2 books: written `booked:
// false`, booked onto its row and saved at once, then marked booked. A throw between the trade's
// insert and the booking (here the decision's update, or the trade's event) never loses it: the next
// tick books it.
test('C1: a paper fill whose decision update fails is booked once by the next tick, with its decision finished', async () => {
  const a = await agentFor({ agentDb: dbFailing(db, 'decisions', 'updateOne', 1, 'transient db error') });
  await dipAndTick(a);
  const before = await getPortfolio(db, 'paper');
  await assert.rejects(a.agent.tick(), /transient db error/);
  const [t] = await db.collection('trades').find().toArray();
  assert.deepEqual([t.mode, t.status], ['paper', 'filled']);
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 1, 'no second trade');
  const after = await getPortfolio(db, 'paper');
  assert.equal(BigInt(after.tokenRaw) - BigInt(before.tokenRaw), BigInt(t.tokenRaw));
  assert.deepEqual([after.today.trades, after.bookedTradeIds], [1, [t.id]]);
  assert.equal((await db.collection('trades').findOne({ id: t.id })).booked, true);
  const decision = await db.collection('decisions').findOne({ id: t.decisionId });
  assert.deepEqual([decision.outcome, decision.tradeId, decision.error], ['paper_filled', t.id, null]);
});

test('C1: a paper fill whose trade event fails is booked in the same tick, once', async () => {
  const a = await agentFor({ agentDb: dbOverriding(db, 'events', 'insertOne', (call, [doc, ...rest]) => (
    doc.type === 'trade' ? Promise.reject(new Error('events down')) : call(doc, ...rest))) });
  await dipAndTick(a);
  const before = await getPortfolio(db, 'paper');
  await a.agent.tick();
  const [t] = await db.collection('trades').find().toArray();
  assert.deepEqual([t.status, t.booked], ['filled', true]);
  a.clock.advance(5000);
  await a.agent.tick();
  const after = await getPortfolio(db, 'paper');
  assert.equal(BigInt(after.tokenRaw) - BigInt(before.tokenRaw), BigInt(t.tokenRaw));
  assert.deepEqual([after.today.trades, after.bookedTradeIds], [1, [t.id]]);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /paper trade #\d+ .*is booked, but its events were not sent: events down/.test(l.message)));
});

// M5 (final review): missing or thin market history is unknown, never calm.
const isProbe = (reqs) => reqs.length > 0 && reqs.every((r) => r.method === 'eth_call' && String(r.params[0].to).toLowerCase() === W.router.toLowerCase());

test('M5: a depth probe that fails every tick leaves the state unknown, and nothing trades on the dip', async () => {
  const a = await agentFor({ readRpc: (rpc) => ({ ...rpc, call: (m, p) => rpc.call(m, p), batch: (reqs) => (isProbe(reqs) ? Promise.reject(new Error('probe down')) : rpc.batch(reqs)) }) });
  await dipAndTick(a);
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 0);
  const latest = await db.collection('snapshots').find().sort({ at: -1 }).limit(1).next();
  assert.equal(latest.rulesState, 'unknown');
  assert.ok(latest.effective.reasons.some((r) => /no 1x depth probe/.test(r)), latest.effective.reasons.join('; '));
  const d = await db.collection('decisions').find().sort({ id: -1 }).limit(1).next();
  assert.deepEqual([d.outcome, d.proposal.reason], ['wait', 'state_unknown']);
});

test('M5: a restart after a 2 h gap, at a price that moved meanwhile, is unknown: the hour is not read as calm', async () => {
  const a = await agentFor();
  await dipAndTick(a);
  a.world.setMid(0.001);
  for (let i = 0; i < 3; i += 1) {
    a.clock.advance(5000);
    await a.agent.tick();
  }
  assert.equal((await db.collection('snapshots').find().sort({ at: -1 }).limit(1).next()).rulesState, 'calm');
  // Down for 2 h; the price fell 1.5 % meanwhile (a buy, were the hour read as calm). A new agent.
  a.clock.advance(2 * 3_600_000);
  a.world.setMid(0.000985);
  const b = createAgent({ config: a.config, db, readRpc: a.world.rpc, wallets: { trading }, now: a.clock.now, sleep: a.clock.sleep, log: quietLog(), owner: OWNER });
  await lock(a);
  for (let i = 0; i < 3; i += 1) {
    a.clock.advance(5000);
    await b.tick();
  }
  const latest = await db.collection('snapshots').find().sort({ at: -1 }).limit(1).next();
  assert.equal(latest.rulesState, 'unknown');
  assert.ok(latest.effective.reasons.some((r) => /without a price, over half of it/.test(r)), latest.effective.reasons.join('; '));
  assert.equal(await db.collection('trades').countDocuments(), 0, 'no buy on the unread hour');
});

// M12 (final review): reads come from nodes a block apart (docs 2026-12-03 2505), and a node that
// clamps a log range past its own head (older geth stops at a missing header with no error) would
// let the ingest cursor pass a block it never read. Ingest stops a block short of the pool read.
test('M12: a log node a block behind the pool read never lets the ingest cursor pass a swap it did not return', async () => {
  let world = null;
  const a = await agentFor({ readRpc: (rpc) => overlayRpc(rpc, { eth_getLogs: async (p, next) => (await next()).filter((l) => Number(BigInt(l.blockNumber)) < world.head()) }) });
  world = a.world;
  await lock(a);
  await a.agent.tick();
  a.clock.advance(5000);
  const hash = a.world.externalSwap({ trader: traderA, side: 'buy', quote: 50 }); // in the head block
  await a.agent.tick();
  const { ingestCursor } = await getState(db, a.config);
  assert.ok(ingestCursor < a.world.head(), `the cursor ${ingestCursor} stays short of the head ${a.world.head()}`);
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await db.collection('swaps').find({ txHash: hash }).toArray()).length, 1, 'ingested once the node has the block');
});

// N3 (final re-review): 3 prices made the windows readable, but volatility (the spread of returns
// between adjacent minutes) read 0 on them: a fresh database read calm for its first 2-3 minutes.
test('N3: a fresh database with 3 prices in under 2 minutes reads unknown, not calm; 3 minutes on it reads calm', async () => {
  const a = await agentFor({ history: false });
  await lock(a);
  for (let i = 0; i < 3; i += 1) {
    if (i) a.clock.advance(5000);
    await a.agent.tick();
  }
  let latest = await db.collection('snapshots').find().sort({ at: -1 }).limit(1).next();
  assert.equal(latest.rulesState, 'unknown');
  assert.ok(latest.effective.reasons.some((r) => /15 min window has 0 one-minute returns, under 2: its volatility is not measurable/.test(r)), latest.effective.reasons.join('; '));
  // A tick a minute, three minutes in a row: 2 returns, and the market reads calm.
  for (let i = 0; i < 3; i += 1) {
    a.clock.advance(55_000);
    await lock(a);
    await a.agent.tick();
  }
  latest = await db.collection('snapshots').find().sort({ at: -1 }).limit(1).next();
  assert.equal(latest.rulesState, 'calm', latest.effective.reasons.join('; '));
});

// Review 2026-12-08 (failclosed-4): ingest names a swap's trader by its transaction's sender, so a
// contract wallet (a Safe, a smart account) listed in EXCLUDED_WALLETS would never match its own
// swaps: its trading would count as outside flow while the operator believes it left out.
const SAFE = '0x00000000000000000000000000000000000005af';
const DELEGATED = '0x0000000000000000000000000000000000000d71';
const WALLET_CODE = Object.freeze({ [getAddress(SAFE)]: '0x6080604052', [getAddress(DELEGATED)]: `0xef0100${'ab'.repeat(20)}` });

test('init refuses an EXCLUDED_WALLETS wallet that holds contract code, before anything is read or written for the pool', async () => {
  const a = await agentFor({ env: { EXCLUDED_WALLETS: `${DELEGATED},${SAFE}` }, world: { code: WALLET_CODE }, history: false });
  await lock(a);
  await assert.rejects(a.agent.tick(), /^Error: EXCLUDED_WALLETS: 0x0{37}5af holds contract code: a swap's trader is its transaction's sender/);
  assert.equal(await db.collection('snapshots').countDocuments(), 0, 'nothing ran');
  assert.ok(a.world.rpc.calls.some((c) => c.method === 'eth_getCode'));
});

test('init: an EIP-7702 delegated account in EXCLUDED_WALLETS is an account, and a contract OWNER_ADDRESS (left out whether listed or not) only warns', async () => {
  const a = await agentFor({ env: { EXCLUDED_WALLETS: DELEGATED, OWNER_ADDRESS: SAFE }, world: { code: WALLET_CODE } });
  await lock(a);
  await a.agent.tick();
  assert.ok(await db.collection('snapshots').countDocuments(NOT_SEEDED) >= 1, 'the agent runs');
  const warned = a.log.lines.filter((l) => l.level === 'warn' && /OWNER_ADDRESS 0x0{37}5af holds contract code/.test(l.message));
  assert.equal(warned.length, 1, a.log.lines.map((l) => l.message).join('\n'));
  assert.match(warned[0].message, /list the accounts that send its transactions in EXCLUDED_WALLETS/);
});
