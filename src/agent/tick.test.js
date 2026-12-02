'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, keccak256 } = require('ethers');
const { HOLDERS, HOOK, LENS, SPLITTER } = require('../montra/abi');
const { RpcError } = require('../rpc/client');
const { buildHypeTransfer } = require('../montra/trade');
const { shortHash } = require('../market/price');
const { NotAllowedError, buildAllowlist, deferredAllowlist } = require('../send/allowlist');
const { createSendContext } = require('../send/context');
const { runStep } = require('../send/steps');
const { createSendsRepo } = require('../db/sends');
const { acquireLock } = require('../db/lock');
const { getState, patchState } = require('../db/state');
const { insertDecision } = require('../db/decisions');
const { insertTrade } = require('../db/trades');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertCommand, listCommands, finishCommand } = require('../db/commands');
const { applyCommands } = require('./commands');
const { insertFunding } = require('../db/funding');
const { nextSeq } = require('../db/counters');
const { liveSwap, STUCK_AFTER } = require('../exec/live');
const { newPortfolio } = require('../exec/portfolio');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { createAgent, LockLostError } = require('./tick');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { fakeAnthropic, okReply, CALM_READ } = require('../../test/helpers/fakeAnthropic');
const { W, TRADING_KEY, FEE_KEY, liveWorld, liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const fee = new Wallet(FEE_KEY);
const E18 = 10n ** 18n;
const OWNER = 'test-agent';
const traderA = '0xa11ce00000000000000000000000000000000a11';
const traderB = '0xb0b0000000000000000000000000000000000b0b';
let mongo;
let db;
// startMongo builds every index once; each test starts from empty collections (clearDatabase,
// which drops no tables: see test/helpers/mongo.js).
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// One agent on the fake chain, its contexts built as agent.js builds them: dry unless the
// environment allows a live action, each sender guarded at construction by one shared deferred
// allowlist that the agent's init() sets. Each guarded sender is wrapped in a spy, so `sends`
// (trading) and `feeSends` hold every send handed to the sender, and `resends` every re-send of
// held bytes from either (a refused one too: it never reaches signing).
// `agentDb` is the database the agent itself is given (the test's own reads and writes use `db`).
async function agentFor({ env = {}, world: worldOpts = {}, switches = null, anthropicClient = null, readRpc = null, sleep = null, withFee = false, agentDb = null } = {}) {
  const clock = fakeClock(Date.parse('2026-12-01T12:00:00Z'));
  const world = liveWorld({ now: clock.now, ...worldOpts });
  const config = liveConfig(env);
  const log = quietLog();
  const dryRun = !(config.live.swapsAllowed || (config.live.fundingAllowed && config.funding.mode !== 'off'));
  const allowlist = deferredAllowlist();
  const resends = [];
  const spied = (wallet, into) => {
    const c = createSendContext({ config, wallet, repo: createSendsRepo(db), dryRun, allowlist, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
    const inner = c.sender;
    c.sender = { send: (a) => { into.push(a); return inner.send(a); }, resend: (a) => { resends.push(a); return inner.resend(a); } };
    return c;
  };
  const sends = [];
  const feeSends = [];
  const ctx = spied(trading, sends);
  const feeCtx = withFee ? spied(fee, feeSends) : null;
  const agent = createAgent({
    config, db: agentDb || db, readRpc: readRpc ? readRpc(world.rpc) : world.rpc, sendCtxs: { trading: ctx, fee: feeCtx }, wallets: { trading, fee: withFee ? fee : null },
    anthropicClient, now: clock.now, sleep: sleep || clock.sleep, log, owner: OWNER,
  });
  await getState(db, config);
  if (switches) await patchState(db, { switches });
  return { clock, world, config, log, ctx, feeCtx, sends, feeSends, resends, agent };
}

// Three quiet ticks with two other traders' swaps (pool volume for the volume-share check), then
// the price dips 1.5% under the reference: inside the engine's band at calm, a buy.
async function dipAndTick(a, { lock = true } = {}) {
  if (lock) await acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.setMid(0.000985);
}

const sendCalls = (world) => world.rpc.calls.filter((c) => c.method === 'eth_sendRawTransaction');
// A live context of an earlier run (its sends are the test's setup), on the same allowlist the agent builds.
const earlierContext = (a) => createSendContext({
  config: a.config, wallet: trading, repo: createSendsRepo(db), dryRun: false, read: a.world.rpc, sendRpc: a.world.rpc, now: a.clock.now, sleep: a.clock.sleep,
  allowlist: buildAllowlist({ poolInfo: a.world.poolInfo(), tradingAddress: trading.address, ownerAddress: W.owner }),
});
const lock = (a) => acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
const waitFor = async (check) => { for (let i = 0; i < 200 && !(await check()); i += 1) await new Promise((r) => setImmediate(r)); };
const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
// Funding from the splitter: the trading wallet holds 2000 of its 10000, so 10 claimable brings 2.
const FUND_ENV = { LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'splitter', SPLITTER: W.splitter, AI_MAX_CAPITAL_QUOTE: '1000000' };
const FUND_WORLD = { recipient: W.splitter, claimable: 10n * E18, split: { recipients: [HOLDERS, trading.address], shares: [8000, 2000] } };
// A paper portfolio of 1000 quote and no token, against a day start and a peak of our choosing.
const seedPaper = (over) => savePortfolio(db, 'paper', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01', avgCost: 0.001 }), ...over });

test('ticks on the fake chain reach a paper fill, and with the live switches off nothing is ever sent', async () => {
  const a = await agentFor();
  await dipAndTick(a);
  await a.agent.tick();

  const swaps = await db.collection('swaps').find().toArray();
  assert.equal(swaps.length, 2, 'the other traders\' swaps were ingested');
  assert.ok(await db.collection('snapshots').countDocuments() >= 4);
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

test('both switches on: a live buy is sent through the allowlist, filled from its receipt, and books our self-rebate', async () => {
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', FUNDING_MODE: 'splitter', SPLITTER: W.splitter },
    world: { recipient: W.splitter, split: { recipients: [HOLDERS, trading.address], shares: [8000, 2000] } },
    switches: { swaps: true, funding: false },
  });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  await a.agent.tick();

  assert.equal(a.sends.length, 1);
  const t = await db.collection('trades').findOne();
  assert.equal(t.mode, 'live');
  assert.equal(t.status, 'filled');
  assert.equal(t.txHash, a.world.sent[0].hash);
  assert.equal((await db.collection('decisions').findOne({ id: t.decisionId })).outcome, 'live_filled');
  const fee = BigInt(t.feeRaw);
  assert.equal(t.creatorPartRaw, String(fee - fee / 4n));
  const live = await getPortfolio(db, 'live');
  const expected = (Number(fee - fee / 4n) / 1e18) * 0.2; // our splitter slot is 2000 of 10000
  assert.ok(Math.abs(live.selfRebateQuote - expected) < 1e-12, `${live.selfRebateQuote} vs ${expected}`);
});

test('Claude\'s read never blocks the tick, and once it lands the next tick merges it', async () => {
  let release;
  const client = fakeAnthropic([() => new Promise((r) => { release = () => r(okReply({ ...CALM_READ, state: 'volatile', confidence: 0.9 })); })]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key', INTEL_TIMEOUT_MS: '5000' }, anthropicClient: client });
  await acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
  await a.agent.tick(); // resolves while Claude has not answered
  assert.equal(client.calls.length, 1);
  assert.equal(await db.collection('intel').countDocuments(), 0);
  assert.equal((await db.collection('snapshots').findOne()).effective.source, 'rules');

  release();
  for (let i = 0; i < 200 && (await db.collection('intel').countDocuments()) === 0; i += 1) await new Promise((r) => setImmediate(r));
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

test('start() settles an unsettled send before the first tick, which then books the pending live trade', async () => {
  let agent;
  // The loop's sleep between ticks stops the agent: start() runs recovery and exactly one tick.
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false },
    sleep: async () => { agent.stop(); },
  });
  agent = a.agent;
  a.world.setHype(trading.address, 1000n * E18);
  // A previous run: a live buy whose receipt was never seen.
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const amountIn = 10n * E18;
  const expectedOutRaw = a.world.outFor('buy', amountIn);
  const proposal = { action: 'buy', amountInRaw: amountIn, expectedOutRaw, minOutRaw: (expectedOutRaw * 99n) / 100n, impactBps: 1 };
  a.world.state.next = { hold: true };
  const pending = await liveSwap({ ctx: earlierContext(a), db, poolInfo: a.world.poolInfo(), proposal, decisionId: decision.id, config: a.config });
  assert.equal(pending.status, 'pending');
  await insertTrade(db, pending);
  a.world.land(pending.txHash);

  await agent.start();

  const row = await createSendsRepo(db).findSend({ cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap' });
  assert.equal(row.status, 'mined');
  const settledAt = a.log.lines.findIndex((l) => /settled/.test(l.message));
  const firstTick = a.log.lines.findIndex((l) => /^tick 1 /.test(l.message));
  assert.ok(settledAt >= 0 && settledAt < firstTick, 'recovery ran before the first tick');
  const t = await db.collection('trades').findOne({ decisionId: decision.id });
  assert.equal(t.status, 'filled');
  assert.equal((await db.collection('decisions').findOne({ id: decision.id })).outcome, 'live_filled');
  assert.equal(a.world.sent.length, 1, 'nothing new was signed');
  assert.equal(await db.collection('locks').countDocuments(), 0, 'stop() released the lock');
  // Booked into the live portfolio once: by the tick that saw it settle, never again.
  assert.equal((await getPortfolio(db, 'live')).today.trades, 1);
  await acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
  await agent.tick();
  const live = await getPortfolio(db, 'live');
  assert.equal(live.today.trades, 1);
  assert.equal(live.feesQuote, Number(BigInt(t.feeRaw)) / 1e18);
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
  assert.equal(await db.collection('snapshots').countDocuments(), 1);
  const stale = await db.collection('anomalies').findOne({ type: 'stale_data' });
  assert.ok(stale);
  assert.ok((await db.collection('events').find({ type: 'anomaly' }).toArray()).length >= 1);
});

// ---- carried requirements (reviews of Tasks 5-13) ----

test('Claude\'s input names traders only by short hash: no full address reaches the request or the stored read', async () => {
  const client = fakeAnthropic([okReply()]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key' }, anthropicClient: client });
  await lock(a);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  await a.agent.tick();
  await waitFor(async () => (await db.collection('intel').countDocuments()) > 0);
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
  assert.equal(await cursor(), a.world.head());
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
  assert.equal(await cursor(), a.world.head());
});

test('the loss limits are checked on every tick with a valuation, even when nothing is proposed: a daily loss pauses until 00:00 UTC, a drawdown kills', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 }); // 9% down today, 9% from the peak
  await a.agent.tick(); // the first tick seeds the reference: the engine would wait
  let state = await getState(db, a.config);
  assert.deepEqual(state.pauses.daily_loss.until, new Date('2026-12-02T00:00:00Z'));
  assert.equal(state.kill, null);
  assert.equal(await db.collection('decisions').countDocuments(), 0, 'no proposal was checked');
  assert.deepEqual((await db.collection('events').find({ type: 'status' }).toArray()).map((e) => e.data.reason), ['risk']);

  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await db.collection('events').find({ type: 'status' }).toArray()).length, 1, 'a pause already in force is not written again');

  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 }); // flat today, 20% from the peak
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.kill.by, 'agent');
  assert.match(state.kill.reason, /drawdown/);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('a loss limit tripped while nothing is proposed stops funding too', async () => {
  const a = await agentFor({ env: FUND_ENV, world: FUND_WORLD, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 });
  await a.agent.tick();
  assert.ok((await getState(db, a.config)).pauses.daily_loss);
  assert.equal(await db.collection('funding').countDocuments(), 0);
  assert.equal(a.world.sent.length, 0);
  // The same tick without the loss: the cycle is due and runs.
  await patchState(db, { 'pauses.daily_loss': null });
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1000 });
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'done');
});

test('funding that runFunding booked is kept: the tick neither books it again nor saves over it', async () => {
  const a = await agentFor({ env: { ...FUND_ENV, LIVE_SWAPS_ALLOWED: 'true' }, world: FUND_WORLD, switches: { swaps: true, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'done');
  let live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, 2);
  assert.ok(Math.abs(live.dayStartCapitalQuote - 1002) < 1e-9, `day start ${live.dayStartCapitalQuote}`);
  assert.ok(Math.abs(live.peakCapitalQuote - 1002) < 1e-9, `peak ${live.peakCapitalQuote}`);
  a.clock.advance(5000);
  await a.agent.tick();
  live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, 2);
  assert.ok(Math.abs(live.dayStartCapitalQuote - 1002) < 1e-9, `day start ${live.dayStartCapitalQuote}`);
  assert.equal(await db.collection('funding').countDocuments(), 1);
});

test('no funding cycle starts while a funding send may still land', async () => {
  const a = await agentFor({ env: { ...FUND_ENV, OWNER_ADDRESS: W.owner }, world: FUND_WORLD, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  // A previous cycle whose last send went out and was never seen again.
  await nextSeq(db, 'funding'); // the next cycle would be #2, so a second cycle would show
  await insertFunding(db, { id: 1, mode: 'splitter' });
  const earlier = earlierContext(a);
  a.world.state.next = { hold: true };
  await assert.rejects(runStep(earlier, {
    cycleId: 'funding:1', leg: 'funding', step: 'to-owner', kind: 'transfer', cap: 21000n,
    build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }),
  }), (err) => err.maybeSent === true);
  await lock(a);
  await a.agent.tick();
  assert.equal(await db.collection('funding').countDocuments(), 1);
  assert.equal((await db.collection('funding').findOne({ id: 1 })).status, 'running');
  assert.equal(a.world.sent.length, 1, 'nothing new was signed');
});

// s1b-39: step 2's recovery abandons every running cycle whose sends are settled, and an unsettled
// send stops step 11 before it looks, so the guard is the last line: here a cycle is running when
// step 11 reads (it appears once the due check reads the chain, after recovery).
const CREATOR_CLAIMABLE = LENS.getFunction('creatorClaimable').selector;
const isClaimableRead = (params) => Boolean(params[0] && typeof params[0].data === 'string' && params[0].data.startsWith(CREATOR_CLAIMABLE));

test('s1b-39: a funding cycle still running when one is due: no other starts, nothing is sent, and it is logged', async () => {
  let appeared = false;
  const readRpc = (rpc) => overlayRpc(rpc, {
    eth_call: async (params, next) => {
      if (!appeared && isClaimableRead(params)) {
        appeared = true;
        await insertFunding(db, { id: 1, mode: 'splitter' });
      }
      return next();
    },
  });
  const a = await agentFor({ env: FUND_ENV, world: FUND_WORLD, switches: { swaps: false, funding: true }, readRpc });
  a.world.setHype(trading.address, 1000n * E18);
  await nextSeq(db, 'funding'); // a second cycle would be #2
  await lock(a);
  await a.agent.tick();
  assert.equal(appeared, true, 'the funding check ran');
  assert.equal(await db.collection('funding').countDocuments(), 1);
  assert.equal((await db.collection('funding').findOne({ id: 1 })).status, 'running');
  assert.equal(a.world.sent.length, 0);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /funding is due, but a cycle is still running/.test(l.message)));
});

test('s1b-45: a failed read of the running funding cycles never fails the tick: no funding, and the tick still finishes', async () => {
  // The first `find` on funding is step 2's recovery; the second, step 11's, fails.
  let finds = 0;
  const agentDb = dbOverriding('funding', 'find', (call, args) => {
    finds += 1;
    if (finds === 2) throw new Error('funding read down');
    return call(...args);
  });
  const a = await agentFor({ env: FUND_ENV, world: FUND_WORLD, switches: { swaps: false, funding: true }, agentDb });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal(finds, 2, 'step 11 read the running cycles');
  assert.equal(await db.collection('snapshots').countDocuments(), 1);
  assert.equal((await getState(db, a.config)).lastTickAt.getTime(), a.clock.now());
  assert.equal(await db.collection('funding').countDocuments(), 0, 'no cycle on an unknown');
  assert.equal(a.world.sent.length, 0);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /reading the running funding cycles failed: funding read down/.test(l.message)));
});

test('s1b-36: a funding collect that lands after its cycle stopped is booked by the next tick\'s recovery, once', async () => {
  const COLLECT = SPLITTER.getFunction('collect').selector;
  let held = null;
  const onSend = (rec) => {
    if (held || !String(rec.tx.data).startsWith(COLLECT)) return null;
    held = rec.hash;
    return { receipt: false };
  };
  const a = await agentFor({ env: FUND_ENV, world: { ...FUND_WORLD, onSend }, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'running', 'the collect may still land');
  assert.equal(await getPortfolio(db, 'live'), null);
  a.world.land(held);
  a.clock.advance(5000);
  await a.agent.tick();
  const f = await db.collection('funding').findOne();
  assert.equal(f.status, 'failed');
  assert.match(f.error, /abandoned/);
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 2);
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await getPortfolio(db, 'live')).fundingQuote, 2, 'booked once');
});

// M2 (Task 4 fix round 1): a funding send step 2 leaves unsettled may land before step 3 reads the
// wallet. The world moves the money when it takes the send (a held receipt is still to come), so the
// next tick's wallet read is exactly that. Each test: tick 1 funds (its send held), tick 2 values the
// wallet with the send unsettled, then the send lands and tick 3's recovery books it.
const LIVE_FUND_ENV = { ...FUND_ENV, LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner };
const holdFirst = (match) => {
  const held = { hash: null };
  held.onSend = (rec) => {
    if (held.hash || !match(rec)) return null;
    held.hash = rec.hash;
    return { receipt: false };
  };
  return held;
};
const near = (x, want, what) => assert.ok(Math.abs(x - want) < 1e-9, `${what} ${x}, expected ${want}`);

test('M2: a funding return that leaves the wallet before it is booked sets no kill and no daily-loss pause', async () => {
  const held = holdFirst((rec) => String(rec.tx.to).toLowerCase() === W.owner.toLowerCase());
  // A cap of 500: the 1002 after the collect sweeps 502 to the owner, half the capital.
  const a = await agentFor({ env: { ...LIVE_FUND_ENV, AI_MAX_CAPITAL_QUOTE: '500' }, world: { ...FUND_WORLD, onSend: held.onSend }, switches: { swaps: true, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  const f = await db.collection('funding').findOne();
  assert.equal(f.status, 'running', 'the return may still land');
  assert.equal(f.toOwnerRaw, String(502n * E18));
  a.clock.advance(5000);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.equal(state.kill, null, 'not killed on a capital the return has left before it is booked');
  assert.ok(!(state.pauses && state.pauses.daily_loss), 'no daily-loss pause either');
  let live = await getPortfolio(db, 'live');
  near(live.peakCapitalQuote, 1002, 'peak');
  near(live.dayStartCapitalQuote, 1002, 'day start');
  a.world.land(held.hash);
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.kill, null);
  assert.ok(!(state.pauses && state.pauses.daily_loss));
  live = await getPortfolio(db, 'live');
  near(live.fundingQuote, -500, 'funding');
  near(live.peakCapitalQuote, 500, 'peak, once the return is booked');
  near(live.dayStartCapitalQuote, 500, 'day start, once the return is booked');
});

test('M2: a collect that reaches the wallet before it is booked does not raise the stored peak', async () => {
  const COLLECT = SPLITTER.getFunction('collect').selector;
  const held = holdFirst((rec) => String(rec.tx.data).startsWith(COLLECT));
  const a = await agentFor({ env: LIVE_FUND_ENV, world: { ...FUND_WORLD, onSend: held.onSend }, switches: { swaps: true, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'running', 'the collect may still land');
  a.clock.advance(5000);
  await a.agent.tick();
  let live = await getPortfolio(db, 'live');
  near(live.peakCapitalQuote, 1000, 'peak while the collect is not booked');
  near(live.dayStartCapitalQuote, 1000, 'day start while the collect is not booked');
  a.world.land(held.hash);
  a.clock.advance(5000);
  await a.agent.tick();
  live = await getPortfolio(db, 'live');
  near(live.fundingQuote, 2, 'funding');
  near(live.peakCapitalQuote, 1002, 'peak: the collect counted once');
  near(live.dayStartCapitalQuote, 1002, 'day start');
});

test('every live send context, trading and fee, is behind the allowlist: a transaction off it is refused before signing', async () => {
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'recipient', AI_MAX_CAPITAL_QUOTE: '1000000', OWNER_ADDRESS: W.owner },
    world: { recipient: fee.address }, withFee: true,
  });
  const persist = async () => {};
  const toOwner = { ...buildHypeTransfer({ to: W.owner, amount: 1n }), gasLimit: 21000n };
  // Before the agent has resolved the pool, the deferred allowlist refuses even what it will allow.
  await assert.rejects(a.ctx.sender.send({ wallet: trading, tx: toOwner, kind: 'transfer', persist }), /not built yet/);
  await lock(a);
  await a.agent.tick();
  assert.equal(a.ctx.allowlist.isSet(), true, 'init() set the real list');
  const calls = a.world.rpc.calls.length;
  await assert.rejects(a.ctx.sender.send({ wallet: trading, tx: { ...buildHypeTransfer({ to: W.stranger, amount: 1n }), gasLimit: 21000n }, kind: 'transfer', persist }), NotAllowedError);
  const redirect = { to: W.hook, data: HOOK.encodeFunctionData('updateRecipient', [a.world.pool.poolId, W.stranger]), value: 0n, gasLimit: 100_000n };
  await assert.rejects(a.feeCtx.sender.send({ wallet: fee, tx: redirect, kind: 'trade', persist }), NotAllowedError);
  assert.equal(a.world.rpc.calls.length, calls, 'refused before any nonce read, signature or send');
  assert.equal(a.world.attempts.length, 0);
});

test('a live swap whose approval may have gone out is recorded as an error, never as a block, and nothing trades until it settles', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', GAS_TOPUP_MAX_QUOTE: '5' }, world: { quote: 'erc20' }, switches: { swaps: true, funding: false } });
  a.world.setQuote(trading.address, 1000n * E18);
  a.world.setHype(trading.address, 10n * E18);
  await dipAndTick(a);
  a.world.state.next = { hold: true }; // the approval is taken but its receipt never comes
  await a.agent.tick();
  const decision = await db.collection('decisions').findOne({ outcome: { $ne: 'wait' } });
  assert.equal(decision.outcome, 'error');
  assert.ok(decision.checks.length >= 16 && decision.checks.every((c) => c.ok), 'every check passed: it was not blocked');
  assert.ok(decision.error);
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.equal(a.world.sent.length, 1);
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal(await db.collection('decisions').countDocuments({ outcome: { $ne: 'wait' } }), 1, 'no new proposal behind the unsettled approval');
  assert.equal(a.world.sent.length, 1);
});

// ---- review fix round 1 ----

// Bytes signed and recorded 'sent' that never reached the node: their nonce is unused, so a resend
// would broadcast them for the first time.
async function unbroadcast(cycleId) {
  const raw = await trading.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await createSendsRepo(db).recordSend({ cycleId, leg: 'swap', step: 'swap', status: 'sent', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: trading.address });
  return keccak256(raw);
}
const swapRow = (cycleId) => createSendsRepo(db).findSend({ cycleId, leg: 'swap', step: 'swap' });

// start() runs recovery and then exactly one tick: the loop's sleep stops the agent.
async function startOnce(opts) {
  let agent = null;
  const a = await agentFor({ ...opts, sleep: async () => { agent.stop(); } });
  agent = a.agent;
  return a;
}

test('with LIVE_SWAPS_ALLOWED but the swaps switch off, held trade bytes whose nonce is unused are not re-sent on start or in a tick; with it on they are', async () => {
  // Funding is fully on, so step 2 runs: it must not settle the swaps switch's row by re-sending it.
  const a = await startOnce({ env: { ...FUND_ENV, LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, world: FUND_WORLD, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  const hash = await unbroadcast('trade:5');
  await a.agent.start();
  assert.ok(a.log.lines.some((l) => /^tick 1 /.test(l.message)), 'start() ran its tick');
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:5')).status, 'sent');
  assert.equal(await db.collection('funding').countDocuments(), 0, 'and the unsettled row holds funding back');

  await patchState(db, { 'switches.swaps': true });
  await lock(a);
  await a.agent.tick();
  assert.equal(a.resends.length, 1);
  assert.equal(a.world.sent[0].hash, hash);
  assert.equal((await swapRow('trade:5')).status, 'mined');
});

test('with its switch off, a held send whose receipt exists is settled from the receipt alone', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner } });
  a.world.setHype(trading.address, 1000n * E18);
  const earlier = earlierContext(a);
  a.world.state.next = { hold: true };
  await assert.rejects(runStep(earlier, {
    cycleId: 'trade:6', leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n,
    build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }),
  }), (err) => err.maybeSent === true);
  a.world.land(a.world.sent[0].hash);
  await a.agent.start();
  assert.equal((await swapRow('trade:6')).status, 'mined');
  assert.equal(a.resends.length, 0, 'never through the sender');
  assert.equal(a.world.attempts.length, 1, 'only the original broadcast');
  assert.ok(a.log.lines.some((l) => /settled from its receipt/.test(l.message)));
});

test('while killed nothing is re-sent, even with both switches on', async () => {
  const a = await startOnce({ env: { ...FUND_ENV, LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, world: FUND_WORLD, switches: { swaps: true, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await patchState(db, { kill: { reason: 'checking', at: new Date(a.clock.now()), by: 'ab12cd34' } });
  await unbroadcast('trade:7');
  await a.agent.start(); // recovery at start, then step 2 of a live tick
  assert.ok(a.log.lines.some((l) => /^tick 1 live/.test(l.message)));
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:7')).status, 'sent');
});

test('a confirmed resume after a drawdown kill re-baselines the peak: the next tick does not kill again, and the agent can trade', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill.by, 'agent');
  const cmd = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  const at = new Date(a.clock.now());
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.kill, null, 'not killed again');
  assert.equal(state.rebaseline.drawdown, null, 'done once');
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1000);
  const [row] = await listCommands(db, { limit: 1 });
  assert.equal(row.id, cmd.id);
  assert.deepEqual(row.result, {
    cleared: ['kill'], rebaseline: ['drawdown'],
    rebaselined: { paper: { drawdown: { field: 'peakCapitalQuote', from: 1250, to: 1000, at } } },
  });
  const status = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'rebaseline');
  assert.equal(status.length, 1);
  assert.deepEqual(status[0].data.command.result.rebaselined.paper.drawdown.to, 1000);

  a.clock.advance(5000);
  a.world.setMid(0.000985);
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 1);
  assert.equal((await getState(db, a.config)).kill, null);
});

test('each confirmed resume allows a further MAX_DRAWDOWN_PCT loss from the capital it re-baselined to', async () => {
  const a = await agentFor({ env: { HARD_MAX_DAILY_LOSS_PCT: '50', MAX_DAILY_LOSS_PCT: '50' } }); // the daily limit stays out of the way
  const capital = (q) => db.collection('portfolio').updateOne({ _id: 'paper' }, { $set: { quoteRaw: String(BigInt(q) * E18) } });
  const resume = () => insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  const step = async () => { a.clock.advance(5000); await a.agent.tick(); return getState(db, a.config); };
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await a.agent.tick();
  await resume();
  assert.equal((await step()).kill, null);
  await capital(860); // 14% under the new peak of 1000
  assert.equal((await step()).kill, null);
  await capital(840); // 16%
  assert.equal((await step()).kill.by, 'agent');
  await resume();
  assert.equal((await step()).kill, null);
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 840);
});

test('a resume after a daily-loss pause still in force clears it and re-baselines the day start: no new pause, and the agent trades', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 });
  await a.agent.tick();
  assert.ok((await getState(db, a.config)).pauses.daily_loss);
  const cmd = await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  const at = new Date(a.clock.now());
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).pauses.daily_loss, null);
  assert.equal((await getPortfolio(db, 'paper')).dayStartCapitalQuote, 1000);
  const [row] = await listCommands(db, { limit: 1 });
  assert.equal(row.id, cmd.id);
  assert.deepEqual(row.result, {
    cleared: ['daily_loss'], rebaseline: ['daily'],
    rebaselined: { paper: { daily: { field: 'dayStartCapitalQuote', from: 1100, to: 1000, at } } },
  });

  a.clock.advance(5000);
  a.world.setMid(0.000985);
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.deepEqual([t.mode, t.side, t.status], ['paper', 'buy', 'filled']);
  assert.equal((await db.collection('decisions').findOne({ id: t.decisionId })).outcome, 'paper_filled');
  assert.equal((await getState(db, a.config)).pauses.daily_loss, null, 'and no new pause after it');
});

test('a live buy pending across ticks, with its tokens already in the wallet, books avgCost once', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  a.world.state.next = { hold: true }; // the swap is taken and moves the wallet, but no receipt is seen
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.equal(t.status, 'pending');
  assert.ok(a.world.balanceOf(W.token, trading.address) > 0n, 'the wallet already holds the tokens');
  a.clock.advance(5000);
  await a.agent.tick(); // still unsettled: the stored row keeps its own balances
  assert.equal((await getPortfolio(db, 'live')).tokenRaw, '0');
  a.world.land(t.txHash);
  a.clock.advance(5000);
  await a.agent.tick();
  const filled = await db.collection('trades').findOne({ id: t.id });
  assert.equal(filled.status, 'filled');
  const live = await getPortfolio(db, 'live');
  const price = (Number(BigInt(filled.quoteRaw)) / 1e18) / (Number(BigInt(filled.tokenRaw)) / 1e18);
  assert.ok(Math.abs(live.avgCost - price) / price < 1e-9, `avgCost ${live.avgCost} vs fill price ${price}`);
  assert.equal(live.today.trades, 1);
  assert.equal(live.tokenRaw, a.world.balanceOf(W.token, trading.address).toString(), 'the wallet is the truth again');
});

// hd-15: a fill written filled but not yet booked (a crash, or a booking that threw) is booked by
// step 2 on a later tick. Until then step 9 keeps the stored live row: re-based onto the wallet,
// which already shows the fill, the row would then book it a second time.
test('a fill left unbooked keeps step 9 from re-basing the live row onto the wallet', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  const tokens = 990n * E18;
  a.world.setHype(trading.address, 999n * E18);
  a.world.setBalance(W.token, trading.address, tokens); // the wallet already shows the buy
  await savePortfolio(db, 'live', newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }));
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const blockTime = Math.floor(a.clock.now() / 1000) - 60;
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'filled', blockNumber: 1, blockTime, at: new Date(blockTime * 1000),
    amountInRaw: String(E18), amountOutRaw: String(tokens), quoteRaw: String(E18), tokenRaw: String(tokens), expectedOutRaw: String(tokens), minOutRaw: String(tokens),
    impactBps: 1, feeRaw: '0', creatorPartRaw: '0', gasWei: '0', txHash: '0x' + '12'.repeat(32), booked: false,
  });
  // A send recovery cannot settle (from a wallet this agent has no key for) keeps step 2 from running.
  const raw = await fee.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await createSendsRepo(db).recordSend({ cycleId: 'funding:1', leg: 'collect', step: 'collect', status: 'sent', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: fee.address });
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('trades').findOne({ id: t.id })).booked, false, 'step 2 did not run');
  assert.equal((await getPortfolio(db, 'live')).tokenRaw, '0', 'the stored row keeps its own balances');

  await db.collection('sends').deleteMany({ cycle_id: 'funding:1' });
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await db.collection('trades').findOne({ id: t.id })).booked, true);
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.today.trades, live.bookedTradeIds], [1, [t.id]]);
  assert.ok(Math.abs(live.avgCost - 1 / 990) < 1e-15, `avgCost ${live.avgCost}: one booking's, 1 quote for 990 tokens`);
  assert.equal(live.tokenRaw, String(tokens), 'the wallet is the truth again');
});

test('Claude\'s input carries inventory and P&L from the last valuation: numbers only', async () => {
  const client = fakeAnthropic([okReply(), okReply()]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key', PAPER_START_TOKEN: '1000' }, anthropicClient: client });
  await lock(a);
  await a.agent.tick();
  await waitFor(async () => (await db.collection('intel').countDocuments()) > 0);
  assert.equal((await db.collection('intel').findOne({ id: 1 })).input.summary.inventory, null, 'nothing valued before the first tick');
  const { valuation: v } = await db.collection('snapshots').findOne();
  await insertCommand(db, { type: 'intel_run', body: {}, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  await waitFor(async () => (await db.collection('intel').countDocuments()) > 1);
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

test('Montra\'s bar on a live swap pauses the agent for an hour and emits a status event', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await dipAndTick(a);
  a.world.state.next = { refuse: new RpcError({ code: -32005, message: 'barred for an hour', data: { montra: 'barred' } }) };
  const at = a.clock.now();
  await a.agent.tick();
  const { barred } = (await getState(db, a.config)).pauses;
  assert.deepEqual([barred.at, barred.until], [new Date(at), new Date(at + 3_600_000)]);
  assert.match(barred.reason, /barred/);
  assert.deepEqual((await db.collection('events').find({ type: 'status' }).toArray()).map((e) => e.data.reason), ['barred']);
  assert.equal((await db.collection('decisions').findOne({ outcome: { $ne: 'wait' } })).outcome, 'error');
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('a live row killed by its drawdown is re-baselined at its own next valuation, so it does not kill again when swaps return', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await lock(a);
  await a.agent.tick(); // live: 20% under the peak
  assert.equal((await getState(db, a.config)).kill.by, 'agent');

  // Swaps off, then a confirmed resume: the paper tick that follows has no live valuation.
  await insertCommand(db, { type: 'live', body: { swaps: false }, by: 'ab12cd34' });
  const cmd = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.equal(state.kill, null);
  assert.deepEqual(state.rebaseline.drawdown.modes, ['live'], 'kept for the live row until it is valued');
  assert.equal((await getPortfolio(db, 'live')).peakCapitalQuote, 1250);

  // Swaps back on: the live row is re-baselined before its loss limits run.
  await insertCommand(db, { type: 'live', body: { swaps: true }, by: 'ab12cd34' });
  a.clock.advance(5000);
  const at = new Date(a.clock.now());
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.kill, null, 'not killed again');
  assert.equal(state.rebaseline.drawdown, null);
  assert.equal((await getPortfolio(db, 'live')).peakCapitalQuote, 1000);
  const [row] = (await listCommands(db, { limit: 10 })).filter((c) => c.id === cmd.id);
  assert.deepEqual(row.result.rebaselined, { live: { drawdown: { field: 'peakCapitalQuote', from: 1250, to: 1000, at } } });
  const status = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'rebaseline');
  assert.equal(status.length, 1);
  assert.equal(status[0].data.command.result.rebaselined.live.drawdown.to, 1000);
});

// s1b-44: the flag is cleared and its status sent only once the re-baselined row is saved.
test('a re-baseline whose row could not be saved keeps its flag: the next tick re-baselines and clears it', async () => {
  let failNext = false;
  const agentDb = dbOverriding('portfolio', 'replaceOne', async (call, args) => {
    if (failNext) { failNext = false; throw new Error('portfolio write failed'); }
    return call(...args);
  });
  const a = await agentFor({ agentDb });
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill.by, 'agent');
  const cmd = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  failNext = true;
  await assert.rejects(a.agent.tick(), /portfolio write failed/);
  let state = await getState(db, a.config);
  assert.deepEqual(state.rebaseline.drawdown.modes, ['paper'], 'the flag is still there');
  assert.deepEqual(state.rebaseline.drawdown.commandIds, [cmd.id]);
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1250, 'the old row was kept');
  assert.equal((await listCommands(db, { limit: 1 }))[0].result.rebaselined, undefined, 'no note yet');
  assert.equal((await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'rebaseline').length, 0);

  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.rebaseline.drawdown, null);
  assert.equal(state.kill, null);
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1000);
  assert.equal((await listCommands(db, { limit: 1 }))[0].result.rebaselined.paper.drawdown.to, 1000);
});

// s1b-46: a mode not valued within 24 h of the resume keeps its old baseline.
test('a re-baseline flag 25 h old is dropped with a warning, and no re-baseline is applied', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1100 });
  const cmd = await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  await patchState(db, { 'rebaseline.drawdown': { commandIds: [cmd.id], at: new Date(a.clock.now() - 25 * 3_600_000), modes: ['paper', 'live'] } });
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.rebaseline.drawdown, null, 'cleared');
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1100, 'the old baseline stays');
  const warn = a.log.lines.find((l) => l.level === 'warn' && /re-baseline/.test(l.message));
  assert.ok(warn, 'warned');
  assert.match(warn.message, new RegExp(`#${cmd.id}`));
  assert.match(warn.message, /paper, live/);
  assert.equal((await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'rebaseline').length, 0, 'nothing was re-baselined');
});

test('a flag just under 24 h old is still applied', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1100 });
  await patchState(db, { 'rebaseline.drawdown': { commandIds: [999], at: new Date(a.clock.now() - 23 * 3_600_000), modes: ['paper'] } });
  await a.agent.tick();
  assert.equal((await getPortfolio(db, 'paper')).peakCapitalQuote, 1000);
  assert.equal((await getState(db, a.config)).rebaseline.drawdown, null);
});

// s1b-47: two resumes before the next valuation are both noted.
test('two confirmed resumes before the next valuation: both commands carry rebaselined.paper', async () => {
  const a = await agentFor();
  await lock(a);
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill.by, 'agent');
  const first = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  await applyCommands({ db, config: a.config, nowMs: a.clock.now() });
  await patchState(db, { kill: { reason: 'again', at: new Date(a.clock.now()), by: 'agent' } });
  const second = await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.rebaseline.drawdown, null);
  const rows = (await listCommands(db, { limit: 10 })).filter((c) => [first.id, second.id].includes(c.id));
  assert.equal(rows.length, 2);
  for (const row of rows) assert.equal(row.result.rebaselined.paper.drawdown.to, 1000, `command ${row.id}`);
});

// Task 4's hold: while a live funding send is unsettled the row is kept as stored and nothing is
// re-baselined, so the flag stays and no note is made until a tick that is not held.
test('while a live funding send is unsettled the re-baseline waits, flag and note both, and happens once it settles', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1100 });
  const cmd = await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  await finishCommand(db, cmd.id, { status: 'applied', result: { cleared: ['kill'], rebaseline: ['drawdown'] } });
  await patchState(db, { 'rebaseline.drawdown': { commandIds: [cmd.id], at: new Date(a.clock.now()), modes: ['live'] } });
  const raw = await fee.signTransaction({ type: 2, chainId: 99901, nonce: 0, to: W.owner, value: 1n, data: '0x', gasLimit: 21000n, maxFeePerGas: 10n ** 9n, maxPriorityFeePerGas: 0n });
  await createSendsRepo(db).recordSend({ cycleId: 'funding:1', leg: 'collect', step: 'collect', status: 'sent', raw, hash: keccak256(raw), nonce: 0, dryRun: false, from: fee.address });
  await lock(a);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.deepEqual(state.rebaseline.drawdown.modes, ['live'], 'the flag waits');
  assert.equal((await getPortfolio(db, 'live')).peakCapitalQuote, 1100);
  assert.equal((await listCommands(db, { limit: 1 }))[0].result.rebaselined, undefined, 'no note');

  await db.collection('sends').deleteMany({ cycle_id: 'funding:1' });
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.rebaseline.drawdown, null);
  assert.equal((await getPortfolio(db, 'live')).peakCapitalQuote, 1000);
  assert.equal((await listCommands(db, { limit: 1 }))[0].result.rebaselined.live.drawdown.to, 1000);
});

test('start() applies commands queued while the agent was down before recovery: a queued kill means nothing is re-sent', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await unbroadcast('trade:9');
  await insertCommand(db, { type: 'kill', body: { reason: 'stop everything' }, by: 'ab12cd34' });
  await a.agent.start();
  assert.equal((await getState(db, a.config)).kill.reason, 'stop everything');
  assert.equal((await listCommands(db, { limit: 1 }))[0].status, 'applied');
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:9')).status, 'sent');
});

test('start() applies a queued swaps-off before recovery: nothing is re-sent', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await unbroadcast('trade:10');
  await insertCommand(db, { type: 'live', body: { swaps: false }, by: 'ab12cd34' });
  await a.agent.start();
  assert.equal((await getState(db, a.config)).switches.swaps, false);
  assert.equal(a.resends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:10')).status, 'sent');
});

// ---- final review fixes ----

test('item 1: stored limits are re-clamped to the environment at start; a missing key is filled; a status event says so', async () => {
  // An earlier deploy let the operator set maxTradePct 9; this one lowers HARD_MAX_TRADE_PCT to 6.
  const a = await startOnce({ env: { HARD_MAX_TRADE_PCT: '6', OPPOSITE_SIDE_GAP_SEC: '900' } });
  const { maxDrawdownPct, ...older } = a.config.limits;
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { limits: { ...older, maxTradePct: 9, oppositeSideGapSec: 600 } } });
  await a.agent.start();
  const { limits } = await getState(db, a.config);
  assert.equal(limits.maxTradePct, 6);
  assert.equal(limits.oppositeSideGapSec, 900);
  assert.equal(limits.maxDrawdownPct, 15, 'filled from MAX_DRAWDOWN_PCT');
  assert.equal(limits.maxTradeQuote, null);
  const clamped = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'limits_clamped');
  assert.equal(clamped.length, 1);
  assert.equal(clamped[0].data.state.limits.maxTradePct, 6);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /maxTradePct 9 -> 6/.test(l.message)));
});

test('item 3: a pending live trade whose receipt cannot be read as a fill never stops the tick; after 10 tries it is marked stuck, once', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  // A previous run's swap row is mined, but its receipt has no Swap log (here: a plain transfer).
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const earlier = earlierContext(a);
  const r = await runStep(earlier, { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const t = await insertTrade(db, { id: null, mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: '1', expectedOutRaw: '1', minOutRaw: '1', impactBps: 1, txHash: r.hash, at: new Date(a.clock.now()) });
  await lock(a);
  await a.agent.tick();
  assert.equal(await db.collection('snapshots').countDocuments(), 1, 'the tick went on to its snapshot');
  let row = await db.collection('trades').findOne({ id: t.id });
  assert.equal(row.status, 'pending', 'left pending: trading stays blocked behind it');
  assert.equal(row.resolveAttempts, 1);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && new RegExp(`trade #${t.id}`).test(l.message)));
  for (let i = 0; i < 10; i += 1) { a.clock.advance(5000); await a.agent.tick(); }
  row = await db.collection('trades').findOne({ id: t.id });
  assert.equal(row.status, 'pending');
  assert.equal(row.stuck, true);
  assert.match(row.error, /Swap/);
  assert.equal(await db.collection('snapshots').countDocuments(), 11);
  const stuck = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'trade_stuck');
  assert.equal(stuck.length, 1, 'one status event, when it became stuck');
  assert.equal(await db.collection('decisions').countDocuments({ outcome: { $in: ['live_filled', 'paper_filled'] } }), 0, 'nothing traded behind it');
});

// hd-1: a mined swap whose receipt the node does not return counts as a failed read too.
test('a pending live trade whose mined swap has no receipt is marked stuck and sends one trade_stuck status', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const hash = '0x' + 'ab'.repeat(32); // mined in the ledger; the node has no receipt for it
  await createSendsRepo(db).recordSend({ cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', status: 'mined', hash, nonce: 0, dryRun: false, from: trading.address });
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: hash, at: new Date(a.clock.now()), resolveAttempts: STUCK_AFTER - 1, resolveError: 'no receipt yet',
  });
  await lock(a);
  await a.agent.tick();
  const row = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([row.status, row.resolveAttempts, row.stuck], ['pending', STUCK_AFTER, true]);
  assert.match(row.error, /no receipt/);
  const stuck = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'trade_stuck');
  assert.equal(stuck.length, 1, 'one status event, when it became stuck');
  assert.equal(await db.collection('snapshots').countDocuments(), 1, 'the tick went on to its snapshot');
});

test('item 4: with a trading key and live swaps allowed, start is refused while the pool\'s fee recipient is the trading wallet', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { recipient: trading.address } });
  await assert.rejects(a.agent.start(), /fee recipient is the trading wallet/);
  assert.equal(await db.collection('locks').countDocuments(), 0, 'the lock is released');
  assert.equal(a.world.attempts.length, 0);
  // Paper only (live swaps not allowed): the check does not apply.
  const p = await startOnce({ world: { recipient: trading.address } });
  await p.agent.start();
  assert.ok(p.log.lines.some((l) => /^tick 1 /.test(l.message)));
});

test('item 4: a fee recipient that later becomes the trading wallet is caught within 10 minutes and kills the agent', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill, null);
  a.world.state.recipient = trading.address;
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill, null, 'not read again yet');
  a.clock.advance(10 * 60_000);
  await lock(a);
  await a.agent.tick();
  const { kill } = await getState(db, a.config);
  assert.equal(kill.by, 'agent');
  assert.match(kill.reason, /fee recipient .*trading wallet/);
  const events = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'recipient_is_trading');
  assert.equal(events.length, 1);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('I-1: live swaps on a quote that is not HYPE refuse to start while GAS_TOPUP_MAX_QUOTE is blank', async () => {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { quote: 'erc20' } });
  await assert.rejects(a.agent.start(), /GAS_TOPUP_MAX_QUOTE is required with LIVE_SWAPS_ALLOWED=true/);
  assert.equal(await db.collection('locks').countDocuments(), 0, 'the lock is released');
  assert.equal(await db.collection('snapshots').countDocuments(), 0, 'no tick ran');
  assert.equal(a.world.attempts.length, 0);
  // With it set, it starts.
  const s = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', GAS_TOPUP_MAX_QUOTE: '5' }, world: { quote: 'erc20' } });
  await s.agent.start();
  assert.ok(s.log.lines.some((l) => /^tick 1 /.test(l.message)));
  // Paper only (live swaps not allowed), or a HYPE quote: the check does not apply.
  const p = await startOnce({ world: { quote: 'erc20' } });
  await p.agent.start();
  assert.ok(p.log.lines.some((l) => /^tick 1 /.test(l.message)));
  const n = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true' } });
  await n.agent.start();
  assert.ok(n.log.lines.some((l) => /^tick 1 /.test(l.message)));
});

test('item 5: start() waits for a crashed agent\'s lease (plus 5 s), polling every 5 s, then takes the lock', async () => {
  let agent = null;
  const sleeps = [];
  const a = await agentFor({
    sleep: async (ms) => {
      sleeps.push(ms);
      a.clock.advance(ms);
      if (a.log.lines.some((l) => /^tick 1 /.test(l.message))) agent.stop();
    },
  });
  agent = a.agent;
  const t0 = a.clock.now();
  await acquireLock(db, 'crashed-agent', 60_000, { nowMs: t0 - 50_000 }); // its lease ends 10 s from now
  await a.agent.start();
  assert.ok(a.log.lines.some((l) => /^tick 1 /.test(l.message)), 'it started and ticked');
  const waited = sleeps.filter((ms) => ms <= 5000);
  assert.ok(waited.length >= 3 && waited.every((ms) => ms > 0 && ms <= 5000), `polled every 5 s: ${waited}`);
  const lockedAt = a.log.lines.find((l) => /took the agent lock/.test(l.message));
  assert.ok(lockedAt, 'it says it took the lock after waiting');
  assert.ok(a.log.lines.some((l) => /waiting for the agent lock/.test(l.message)));
});

test('item 5: start() gives up after two leases when another agent keeps the lock', async () => {
  const sleeps = [];
  const a = await agentFor({ sleep: async (ms) => { sleeps.push(ms); a.clock.advance(ms); } });
  const t0 = a.clock.now();
  await acquireLock(db, 'live-agent', 60_000, { nowMs: t0 + 10 * 60_000 }); // renewed far ahead, as a live agent's would be
  await assert.rejects(a.agent.start(), /another ELYMM agent holds the lock .*120 s/);
  const waited = a.clock.now() - t0;
  assert.ok(waited >= 120_000 && waited <= 125_000, `gave up after ${waited} ms`);
  assert.equal((await db.collection('locks').findOne({ _id: 'agent' })).owner, 'live-agent');
});

test('item 8: a TOKEN other than the one this database was used for refuses to start, naming MONGODB_DB', async () => {
  const a = await startOnce();
  await patchState(db, { info: { version: '0.1.0', tradingAddress: null, pool: { token: '0x1111111111111111111111111111111111111111', poolId: '0x01' } } });
  await assert.rejects(a.agent.start(), /TOKEN .*MONGODB_DB/);
  assert.equal(await db.collection('snapshots').countDocuments(), 0);
  assert.equal((await getState(db, a.config)).info.pool.token, '0x1111111111111111111111111111111111111111', 'the stored pool is not overwritten');
  // The same token, in another case: it starts.
  await patchState(db, { 'info.pool.token': W.token.toUpperCase().replace('0X', '0x') });
  await a.agent.start();
  assert.ok(a.log.lines.some((l) => /^tick 1 /.test(l.message)));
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

test('item 11: the MONTRA pairing (an ERC-20 quote that is currency1): pool read, mid, depth, ingest sides, and a live buy read from its receipt', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', GAS_TOPUP_MAX_QUOTE: '5' }, world: { quote: 'erc20' }, switches: { swaps: true, funding: false } });
  assert.equal(a.world.pool.quoteIsCurrency0, false, 'the fixture: the token 0x7e57… sorts before the quote 0x9a07…, so the quote is currency1');
  a.world.setQuote(trading.address, 1000n * E18);
  a.world.setHype(trading.address, 10n * E18); // gas: an ERC-20 quote is not HYPE
  await dipAndTick(a);

  // Pool read and mid: quote per token, the right way up.
  const [first] = await db.collection('snapshots').find().sort({ at: 1 }).limit(1).toArray();
  assert.ok(Math.abs(first.mid - 0.001) / 0.001 < 1e-6, `mid ${first.mid}`);
  assert.equal(first.valuation.mode, 'live');
  assert.ok(Math.abs(first.valuation.capitalQuote - 1000) < 1e-9, `capital ${first.valuation.capitalQuote}`);
  // Depth: small, finite impacts both ways (the probe sizes are in the quote, converted at mid for a sell).
  assert.equal(first.depth.length, 3);
  for (const p of first.depth) for (const bps of [p.buyImpactBps, p.sellImpactBps]) assert.ok(Number.isFinite(bps) && bps >= 0 && bps < 10, `impact ${bps} bps`);

  // Ingest: the other traders' buy and sell, with the quote amounts on the quote's side.
  const byTrader = Object.fromEntries((await db.collection('swaps').find().toArray()).map((s) => [s.trader.toLowerCase(), s]));
  const buy = byTrader[traderA.toLowerCase()];
  const sell = byTrader[traderB.toLowerCase()];
  assert.equal(buy.side, 'buy');
  assert.equal(sell.side, 'sell');
  assert.ok(Math.abs(buy.quote - 150 * 0.998) < 0.01, `buy quote ${buy.quote}`);
  assert.ok(Math.abs(buy.token - (150 * 0.998) / 0.001) / buy.token < 0.01, `buy token ${buy.token}`);
  assert.ok(Math.abs(sell.token - 150 / 0.001) < 1, `sell token ${sell.token}`);
  assert.ok(Math.abs(sell.priceAfter - 0.001) / 0.001 < 1e-6, `price after ${sell.priceAfter}`);

  // The dip: a live buy, the quote approved to LaunchRouter, the fill read from the receipt.
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.deepEqual([t.mode, t.side, t.status], ['live', 'buy', 'filled']);
  const [approve, swap] = a.world.sent.map((x) => x.tx);
  assert.equal(approve.to, W.quote);
  assert.equal(swap.to, W.router);
  const amountIn = BigInt(t.amountInRaw);
  assert.equal(t.quoteRaw, String(amountIn), 'a buy paid the pool\'s quote plus the fee: the whole amount in');
  assert.equal(t.tokenRaw, String(a.world.outFor('buy', amountIn)));
  assert.equal(t.feeRaw, String(a.world.feeFor('buy', amountIn)));
  assert.ok(Math.abs(t.price - 0.000985 / 0.998) / t.price < 0.01, `price ${t.price}`);
  const live = await getPortfolio(db, 'live');
  assert.equal(live.tokenRaw, t.tokenRaw);
  assert.equal(BigInt(live.quoteRaw), 1000n * E18 - amountIn);
});

test('item 5: stop() while start() waits for the lock: start() returns without taking it, and nothing runs', async () => {
  let agent = null;
  const a = await agentFor({ sleep: async (ms) => { a.clock.advance(ms); if (a.clock.now() - t0 >= 10_000) agent.stop(); } });
  agent = a.agent;
  const t0 = a.clock.now();
  await acquireLock(db, 'crashed-agent', 60_000, { nowMs: t0 - 30_000 }); // 30 s of its lease left
  await a.agent.start();
  assert.equal((await db.collection('locks').findOne({ _id: 'agent' })).owner, 'crashed-agent', 'never taken');
  assert.ok(!a.log.lines.some((l) => /^tick 1 /.test(l.message)), 'no tick');
  assert.equal(a.world.rpc.calls.length, 0, 'no pool read, no recovery');
  assert.ok(a.clock.now() - t0 < 30_000, 'it stopped waiting at once');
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
  await waitFor(async () => (await db.collection('intel').countDocuments()) > 0);
  const summary = (await db.collection('intel').findOne({ id: 1 })).input.summary;
  assert.deepEqual(summary.trackRecord, { windowHours: 48, byState: { thin: { n: 4, confirmedPct: 25, meanVol: 0.0123, meanChangePct: -1.5, pnlQuote: 0.4 } } });
  assert.doesNotMatch(JSON.stringify(client.calls[0]), ADDRESS);
  assert.match(client.calls[0].messages[0].content, /"trackRecord":\{"windowHours":48/);

  await db.collection('learning_cycles').deleteMany({});
  await insertCommand(db, { type: 'intel_run', body: {}, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  await waitFor(async () => (await db.collection('intel').countDocuments()) > 1);
  const second = (await db.collection('intel').findOne({ id: 2 })).input.summary;
  assert.equal('trackRecord' in second, false, 'no learning cycle: the stage 1 input');
  assert.equal(client.calls[1].messages[0].content.includes('trackRecord'), false);
});

// ---- trade_settle (hardening Task 3): the operator settles a stuck live trade ----

const SETTLE_REASON = 'read on the explorer';
const eventsOf = async (type, id) => (await db.collection('events').find({ type }).sort({ seq: 1 }).toArray()).map((e) => e.data).filter((d) => d.id === id);

// A live buy of 1 HYPE that a previous run made: its swap is mined and its receipt reads as a fill,
// but the trade was left pending and marked stuck (as after 10 failed reads). The live row holds
// the wallet as it was before the buy. With `settle`, the operator's trade_settle is queued with
// what the buy really received. Then one tick, and what it booked.
async function stuckBuyTicked({ settle }) {
  await clearDatabase(db);
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }));
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const expected = a.world.outFor('buy', E18);
  const proposal = { action: 'buy', amountInRaw: E18, expectedOutRaw: expected, minOutRaw: (expected * 99n) / 100n, impactBps: 1 };
  const fill = await liveSwap({ ctx: earlierContext(a), db, poolInfo: a.world.poolInfo(), proposal, decisionId: decision.id, config: a.config });
  assert.equal(fill.status, 'filled', 'the receipt reads as a fill');
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(expected), minOutRaw: String(proposal.minOutRaw),
    impactBps: 1, txHash: fill.txHash, at: new Date(a.clock.now()), stuck: true, error: 'its fill could not be read after 10 attempts: rpc down', resolveAttempts: 10,
  });
  await db.collection('decisions').updateOne({ id: decision.id }, { $set: { tradeId: t.id } });
  if (settle) await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw: fill.amountOutRaw, reason: SETTLE_REASON }, by: 'ab12cd34' });
  await lock(a);
  await a.agent.tick();
  return {
    fill,
    trade: await db.collection('trades').findOne({ id: t.id }, { projection: { _id: 0 } }),
    portfolio: await getPortfolio(db, 'live'),
    decision: await db.collection('decisions').findOne({ id: decision.id }, { projection: { _id: 0 } }),
    tradeEvents: await eventsOf('trade', t.id),
    decisionEvents: await eventsOf('decision', decision.id),
    commands: await listCommands(db, { limit: 10 }),
  };
}

test('trade_settle: the operator\'s settle books a stuck trade as its receipt would have: the trade, the live row, the decision and their events', async () => {
  const read = await stuckBuyTicked({ settle: false }); // step 2 reads the fill from its receipt
  const settled = await stuckBuyTicked({ settle: true }); // step 1 settles it from the operator's amount
  const { feeRaw, creatorPartRaw, settledBy, settleReason, ...booked } = settled.trade;
  const { feeRaw: readFee, creatorPartRaw: readCreator, ...readBooked } = read.trade;
  assert.equal(readBooked.status, 'filled');
  assert.deepEqual(booked, readBooked, 'every field a fill books: amounts, price, slippage, gas, block and time');
  assert.deepEqual([feeRaw, creatorPartRaw, settledBy, settleReason], [null, null, 'operator', SETTLE_REASON]);
  assert.equal(readFee, read.fill.feeRaw);
  // The live row: the same inventory, cost basis, P&L, gas and trade count. Only the fee is not known
  // (and savePortfolio stamps updatedAt from the wall clock).
  const withoutFees = ({ _id, updatedAt, feesQuote, today: { feesQuote: todayFees, ...today }, ...rest }) => ({ ...rest, today });
  assert.deepEqual(withoutFees(settled.portfolio), withoutFees(read.portfolio));
  assert.equal(settled.portfolio.today.trades, 1);
  assert.deepEqual([settled.portfolio.feesQuote, read.portfolio.feesQuote > 0], [0, true]);
  // The decision has the same outcome; its note says the operator settled it.
  assert.deepEqual([read.decision.outcome, read.decision.error], ['live_filled', null]);
  assert.equal(settled.decision.outcome, 'live_filled');
  assert.equal(settled.decision.error, 'settled by the operator; gas from its receipt');
  // One decision event and one trade event each, as the trade settles.
  for (const x of [read, settled]) {
    assert.deepEqual(x.decisionEvents.map((d) => d.outcome), ['live_filled']);
    assert.deepEqual(x.tradeEvents.map((d) => [d.status, d.stuck]), [['filled', undefined]]);
  }
  const [cmd] = settled.commands;
  assert.deepEqual([cmd.type, cmd.status], ['trade_settle', 'applied']);
  assert.deepEqual(cmd.result, { tradeId: settled.trade.id, status: 'filled', amountOutRaw: settled.fill.amountOutRaw, gasWei: settled.trade.gasWei, note: settled.decision.error });
});

test('trade_settle books a stuck trade once, with live swaps switched off too: a second settle is already_settled, nothing is left pending, and the live row counts one trade', async () => {
  // Swaps off (mode paper), as an operator may leave them while a trade is stuck: step 2 does not
  // run, and the settle still books the live row.
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: false, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  // A previous run's swap row is mined, but its receipt has no Swap log (here: a plain transfer).
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const r = await runStep(earlierContext(a), { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: r.hash, at: new Date(a.clock.now()), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  const body = { tradeId: t.id, amountOutRaw: String(995n * E18), reason: SETTLE_REASON };
  await insertCommand(db, { type: 'trade_settle', body, by: 'ab12cd34' });
  await insertCommand(db, { type: 'trade_settle', body, by: 'ab12cd34' });
  await lock(a);
  await a.agent.tick();
  const codesNow = async () => (await listCommands(db, { limit: 10 })).reverse().map((c) => [c.status, c.status === 'rejected' ? c.result.code : null]);
  assert.deepEqual(await codesNow(), [['applied', null], ['rejected', 'already_settled']]);
  const row = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([row.status, row.amountOutRaw, row.settledBy, row.stuck], ['filled', String(995n * E18), 'operator', undefined]);
  assert.equal(await db.collection('trades').countDocuments({ mode: 'live', status: 'pending' }), 0, 'nothing pending: trading is no longer blocked behind it');
  const live = await getPortfolio(db, 'live');
  assert.deepEqual([live.today.trades, live.tokenRaw, live.gasWei], [1, String(995n * E18), String(60_000n * 500_000_000n)], 'booked on a new live row: the token received and the receipt\'s gas');
  assert.equal((await db.collection('decisions').findOne({ id: decision.id })).outcome, 'live_filled');
  assert.ok(a.log.lines.some((l) => l.level === 'info' && new RegExp(`live trade #${t.id} .*settled by the operator`).test(l.message)));
  // A third on a later tick is refused the same way and books nothing more.
  await insertCommand(db, { type: 'trade_settle', body, by: 'ab12cd34' });
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  assert.deepEqual((await codesNow()).slice(2), [['rejected', 'already_settled']]);
  assert.equal((await getPortfolio(db, 'live')).today.trades, 1);
  assert.equal((await eventsOf('trade', t.id)).length, 1, 'one trade event: settled once');
});

// Final review item 1: a settle never books a trade without a time. With no block readable while it
// settles, the agent books it at the trade's own time plus DEADLINE_SEC (the latest the router could
// have mined it), so the integrity checks count it as recent.
test('trade_settle: with no block readable while it settles, the agent books the trade at its own time plus DEADLINE_SEC, marked, and the decision says so', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner, DEADLINE_SEC: '45' }, switches: { swaps: false, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick(); // init, with the chain readable
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const r = await runStep(earlierContext(a), { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const at = new Date(a.clock.now());
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: r.hash, at, stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw: String(995n * E18), reason: SETTLE_REASON }, by: 'ab12cd34' });
  const real = a.world.rpc.call.bind(a.world.rpc);
  a.world.rpc.call = async (m, args) => (m === 'eth_getTransactionReceipt' || m === 'eth_getBlockByNumber' ? Promise.reject(new Error('rpc down')) : real(m, args));
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  const [cmd] = await listCommands(db, { limit: 1 });
  assert.deepEqual([cmd.type, cmd.status], ['trade_settle', 'applied']);
  const row = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([row.status, row.blockNumber, row.blockTime, row.blockTimeFrom], ['filled', null, at.getTime() / 1000 + 45, 'settle']);
  const { error } = await db.collection('decisions').findOne({ id: decision.id });
  assert.equal(error, 'settled by the operator; its receipt could not be read, so gas is booked as 0, and it is booked at its own time plus DEADLINE_SEC, 45 s (the router mines it no later)');
});

// hd-13: start() applies the commands queued while the agent was down (tick.js startUp), with the
// tick's settle hook. A stuck live buy that a previous run left (its swap mined, its receipt with no
// Swap log), a trade_settle for it of `amountOutRaw` queued, and a kill behind it; then start(),
// which applies them before its one tick.
async function settleQueuedAtStart(amountOutRaw) {
  const a = await startOnce({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }));
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const r = await runStep(earlierContext(a), { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: r.hash, at: new Date(a.clock.now()), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw, reason: SETTLE_REASON }, by: 'ab12cd34' });
  await insertCommand(db, { type: 'kill', body: { reason: 'stop after the settle' }, by: 'ab12cd34' });
  await a.agent.start();
  const cmds = (await listCommands(db, { limit: 10 })).reverse().map((c) => [c.type, c.status, c.status === 'rejected' ? c.result.code : null]);
  return { a, t, cmds, trade: await db.collection('trades').findOne({ id: t.id }), live: await getPortfolio(db, 'live'), state: await getState(db, a.config) };
}

test('start() applies a trade_settle queued while the agent was down, and the kill queued behind it', async () => {
  const { t, cmds, trade, live, state } = await settleQueuedAtStart(String(995n * E18));
  assert.deepEqual(cmds, [['trade_settle', 'applied', null], ['kill', 'applied', null]]);
  assert.deepEqual([trade.status, trade.settledBy, trade.amountOutRaw, trade.stuck, trade.booked], ['filled', 'operator', String(995n * E18), undefined, true]);
  // Booked onto the live row once (its tick then takes the balances from the wallet).
  assert.deepEqual([live.today.trades, live.bookedTradeIds], [1, [t.id]]);
  assert.ok(Math.abs(live.avgCost - 1 / 995) < 1e-15, `avgCost ${live.avgCost}: 1 quote for 995 tokens`);
  assert.equal(state.kill.reason, 'stop after the settle');
});

test('start() rejects a queued trade_settle under minOutRaw (invalid_amount) with nothing booked, and still applies the kill queued behind it', async () => {
  const { cmds, trade, live, state } = await settleQueuedAtStart(String(989n * E18));
  assert.deepEqual(cmds, [['trade_settle', 'rejected', 'invalid_amount'], ['kill', 'applied', null]]);
  assert.deepEqual([trade.status, trade.stuck, trade.booked], ['pending', true, undefined]);
  assert.deepEqual([live.today.trades, live.avgCost, live.bookedTradeIds], [0, 0, undefined], 'nothing booked');
  assert.equal(state.kill.reason, 'stop after the settle');
});

// ---- stage 1 parked items M-1, M-2, M-3 (hardening Task 4) ----

// The test's db, with `method` of `collection` replaced by `fn(call, args)`: `call(...args)` is the
// real method. Every other call goes straight through.
function dbOverriding(collection, method, fn) {
  const wrap = (coll) => new Proxy(coll, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target);
      if (typeof v !== 'function') return v;
      if (prop !== method) return v.bind(target);
      return (...args) => fn((...a) => v.apply(target, a), args);
    },
  });
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') return (name, ...rest) => (name === collection ? wrap(target.collection(name, ...rest)) : target.collection(name, ...rest));
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

// The test's db, with the first `op` on the `locks` collection held open: the operation itself runs
// (a lock it takes is in the database), and only its answer waits for release(). `reached`
// resolves once it is held.
function heldLocksDb(op) {
  let release = null;
  let reachedNow = null;
  const gate = new Promise((r) => { release = r; });
  const reached = new Promise((r) => { reachedNow = r; });
  let first = true;
  const proxy = dbOverriding('locks', op, async (call, args) => {
    const out = await call(...args);
    if (first) { first = false; reachedNow(); await gate; }
    return out;
  });
  return { db: proxy, reached, release: () => release() };
}

// What start() must not have done after init: no command applied, no recovery, no start.
async function assertNothingStarted(a, { cycleId, op }) {
  assert.equal((await listCommands(db, { limit: 1 }))[0].status, 'pending', `${op}: the queued command is not applied`);
  assert.equal(a.resends.length, 0, `${op}: nothing re-sent`);
  assert.equal((await swapRow(cycleId)).status, 'sent', `${op}: the held send is not settled`);
  const s = await getState(db, a.config);
  assert.equal(s.startedAt, null, `${op}: not started`);
  assert.equal(await db.collection('events').countDocuments({ type: 'status' }), 0, `${op}: no status event`);
}

for (const op of ['findOne', 'findOneAndUpdate']) {
  test(`M-1: stop() while start()'s lock ${op} is in flight: no init, command or recovery runs, and no lock is left`, async () => {
    const held = heldLocksDb(op);
    const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false }, agentDb: held.db });
    a.world.setHype(trading.address, 1000n * E18);
    await unbroadcast('trade:12'); // recovery would re-send it
    await insertCommand(db, { type: 'pause', body: { reason: 'queued while it was down' }, by: 'ab12cd34' });
    const started = a.agent.start();
    await held.reached; // findOneAndUpdate: the lock is already ours in the database
    const stopped = a.agent.stop();
    held.release();
    assert.equal(await started, undefined, 'start() returns without starting');
    await stopped;
    assert.equal(await db.collection('locks').countDocuments(), 0, 'no lock is left');
    assert.equal(a.world.rpc.calls.length, 0, 'no init: the pool was never read');
    assert.equal((await getState(db, a.config)).info, undefined, 'init wrote nothing');
    await assertNothingStarted(a, { cycleId: 'trade:12', op });
  });
}

test('M-1: stop() while start() runs init: the lock stays held until start() comes to rest, and no command or recovery runs', async () => {
  let release = null;
  let reachedNow = null;
  const gate = new Promise((r) => { release = r; });
  const reached = new Promise((r) => { reachedNow = r; });
  let first = true;
  // init's first chain read is held open.
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false },
    readRpc: (rpc) => overlayRpc(rpc, { eth_call: async (p, next) => { if (first) { first = false; reachedNow(); await gate; } return next(); } }),
  });
  a.world.setHype(trading.address, 1000n * E18);
  await unbroadcast('trade:13');
  await insertCommand(db, { type: 'pause', body: { reason: 'queued while it was down' }, by: 'ab12cd34' });
  const started = a.agent.start();
  await reached;
  let stopDone = false;
  const stopped = a.agent.stop().then(() => { stopDone = true; });
  await waitFor(() => stopDone);
  assert.equal(stopDone, false, 'stop() waits for start() to come to rest');
  assert.equal((await db.collection('locks').findOne({ _id: 'agent' })).owner, OWNER, 'the lock is not released under init');
  release();
  assert.equal(await started, undefined, 'start() returns without starting');
  await stopped;
  assert.equal(await db.collection('locks').countDocuments(), 0, 'then the lock is given back');
  assert.ok(a.log.lines.some((l) => /stopped while starting/.test(l.message)));
  await assertNothingStarted(a, { cycleId: 'trade:13', op: 'init' });
  assert.equal(a.world.attempts.length, 0, 'nothing broadcast');
});

// The recipient read (LaunchHook.recipientOf) among the agent's eth_calls.
const RECIPIENT_OF = HOOK.getFunction('recipientOf').selector;
const isRecipientRead = (params) => Boolean(params[0] && typeof params[0].data === 'string' && params[0].data.startsWith(RECIPIENT_OF));
const statusCount = async (reason) => (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === reason).length;

test('M-2: a confirmed resume after a fee-recipient kill reads the recipient again on that tick: still the trading wallet, it kills again before any send', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await lock(a);
  await a.agent.tick();
  a.world.state.recipient = trading.address;
  a.clock.advance(10 * 60_000);
  await lock(a);
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill.by, 'agent', 'the recipient check killed it');
  assert.equal(await statusCount('recipient_is_trading'), 1);
  // While it is killed the price dips under the reference: a buy, once it may trade again.
  await dipAndTick(a);
  await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  await a.agent.tick();
  assert.deepEqual((await listCommands(db, { limit: 1 }))[0].result.cleared, ['kill'], 'the resume cleared the kill');
  const { kill } = await getState(db, a.config);
  assert.equal(kill && kill.by, 'agent', 'killed again on that tick, not up to 10 minutes later');
  assert.match(kill.reason, /fee recipient .*trading wallet/);
  assert.equal(await statusCount('recipient_is_trading'), 2);
  assert.equal(a.sends.length, 0, 'nothing was sent');
  assert.equal(await db.collection('trades').countDocuments(), 0);
  // Fixed on chain: the next confirmed resume reads it at once, and the agent trades.
  a.world.state.recipient = W.stranger;
  await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill, null);
  assert.equal(await db.collection('trades').countDocuments({ mode: 'live', status: 'filled' }), 1);
});

test('M-2: the re-read comes from the state: a resume whose batch failed after it cleared the kill still has the recipient read before any send', async () => {
  let failId = null;
  // A command's finish fails once (a database blip), after the resume before it was applied.
  const agentDb = dbOverriding('commands', 'findOneAndUpdate', async (call, [filter, ...rest]) => {
    if (failId !== null && filter && filter.id === failId && filter.status === 'pending') {
      failId = null;
      throw new Error('a database blip');
    }
    return call(filter, ...rest);
  });
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false }, agentDb });
  a.world.setHype(trading.address, 1000n * E18);
  await patchState(db, { kill: { reason: 'the pool\'s fee recipient is now the trading wallet', at: new Date(a.clock.now()), by: 'agent' } });
  await dipAndTick(a); // killed throughout; init read the recipient (a stranger then)
  a.world.state.recipient = trading.address;
  await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  failId = (await insertCommand(db, { type: 'limits', body: { maxTradePct: 4 }, by: 'ab12cd34' })).id;
  await assert.rejects(a.agent.tick(), /a database blip/);
  assert.equal((await getState(db, a.config)).kill, null, 'the resume cleared the kill before the batch failed');
  assert.equal(a.sends.length, 0);
  // The next tick: the limits command is applied again, and neither command says a kill was cleared.
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  const { kill } = await getState(db, a.config);
  assert.equal(kill && kill.by, 'agent', 'the recipient was read again: still the trading wallet, killed again');
  assert.equal(await statusCount('recipient_is_trading'), 1);
  assert.equal(a.sends.length, 0, 'nothing was sent');
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('M-2: while the recipient read a resume asked for fails, nothing is sent or re-sent; the next tick that reads it re-sends and trades', async () => {
  let failRead = false;
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false },
    readRpc: (rpc) => overlayRpc(rpc, { eth_call: async (p, next) => { if (failRead && isRecipientRead(p)) throw new Error('read timed out'); return next(); } }),
  });
  a.world.setHype(trading.address, 1000n * E18);
  await patchState(db, { kill: { reason: 'the pool\'s fee recipient is now the trading wallet', at: new Date(a.clock.now()), by: 'agent' } });
  await dipAndTick(a);
  await unbroadcast('trade:14'); // held bytes that step 2 re-sends once it may
  await insertCommand(db, { type: 'resume', body: { confirm: 'resume-after-kill' }, by: 'ab12cd34' });
  failRead = true;
  await a.agent.tick();
  assert.equal((await getState(db, a.config)).kill, null, 'the resume was applied');
  assert.equal(a.sends.length, 0, 'the recipient is not known: nothing is sent');
  assert.equal(a.resends.length, 0, 'nor re-sent');
  assert.equal(a.world.attempts.length, 0);
  assert.equal((await swapRow('trade:14')).status, 'sent');
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /fee recipient failed: read timed out.*nothing is sent until it is read/.test(l.message)));
  failRead = false;
  a.clock.advance(5000);
  await lock(a);
  await a.agent.tick();
  assert.equal(a.resends.length, 1, 'read, and not the trading wallet: the held bytes are re-sent');
  assert.equal((await swapRow('trade:14')).status, 'mined');
  assert.equal(await db.collection('trades').countDocuments({ mode: 'live', status: 'filled' }), 1, 'and it trades');
  assert.equal((await getState(db, a.config)).kill, null);
});

test('M-3: a corrupt stored limit is never replaced by the environment: an error, a limits_corrupt status and pause until a limits command sets it; a valid one above its ceiling is still clamped', async () => {
  const a = await agentFor({ env: { HARD_MAX_TRADE_PCT: '6' } });
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { 'limits.maxTradePct': 9, 'limits.maxImpactBps': 'lots' } });
  await dipAndTick(a); // the first tick's init re-clamps the stored limits
  let state = await getState(db, a.config);
  assert.equal(state.limits.maxTradePct, 6, 'valid, above the lowered ceiling: clamped as before');
  assert.equal(state.limits.maxImpactBps, 'lots', 'corrupt: left as it is, not replaced by MAX_IMPACT_BPS');
  assert.deepEqual([state.pauses.limits_corrupt.until, state.pauses.limits_corrupt.at], [null, new Date(Date.parse('2026-12-01T12:00:00Z'))]);
  assert.match(state.pauses.limits_corrupt.reason, /not valid: maxImpactBps;/);
  assert.equal(await statusCount('limits_clamped'), 1);
  assert.equal(await statusCount('limits_corrupt'), 1);
  const [corrupt] = (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'limits_corrupt');
  assert.equal(corrupt.data.state.pauses.limits_corrupt.reason, state.pauses.limits_corrupt.reason);
  assert.ok(a.log.lines.some((l) => l.level === 'error' && /maxImpactBps 'lots'/.test(l.message)));
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /maxTradePct 9 -> 6/.test(l.message)));
  assert.ok(!a.log.lines.some((l) => l.level === 'warn' && /maxImpactBps .*->/.test(l.message)), 'never logged as a clamp');
  // The price has dipped: a buy, but the pause holds, and a resume does not clear it.
  await insertCommand(db, { type: 'resume', body: {}, by: 'ab12cd34' });
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 0);
  assert.ok((await getState(db, a.config)).pauses.limits_corrupt);
  // The operator sets it: the pause is cleared, and the agent trades.
  await insertCommand(db, { type: 'limits', body: { maxImpactBps: 100 }, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(state.pauses.limits_corrupt, null);
  assert.equal(state.limits.maxImpactBps, 100);
  assert.equal(await db.collection('trades').countDocuments({ mode: 'paper', status: 'filled' }), 1);
});

// Final review of stage 2.1, item 2: the tick read state.limits.maxTradePct (the depth probe) and
// passed state.limits to the loss checks, so stored limits of null threw on every tick: "tick
// failed", and no snapshot, tick event or lastTickAt, so /api/status showed the agent dead. The
// tick reads limits that are not an object as none: each check fails closed, and the pause holds.
test('M-3: stored limits of null never fail a tick: each writes its snapshot, tick event and lastTickAt, and trading stays paused limits_corrupt', async () => {
  const a = await agentFor();
  await db.collection('state').updateOne({ _id: 'agent' }, { $set: { limits: null } });
  await lock(a);
  await a.agent.tick(); // init sets the pause; this tick probes the depth
  for (let i = 0; i < 2; i += 1) {
    a.clock.advance(5000);
    await lock(a);
    await a.agent.tick();
  }
  const state = await getState(db, a.config);
  assert.equal(state.limits, null, 'left as it is');
  assert.match(state.pauses.limits_corrupt.reason, /^stored runtime limits not valid: maxTradePct, /);
  assert.equal(state.lastTickAt.getTime(), a.clock.now());
  assert.equal(await db.collection('snapshots').countDocuments(), 3);
  assert.equal(await db.collection('events').countDocuments({ type: 'tick' }), 3);
  assert.equal(await db.collection('decisions').countDocuments(), 0, 'paused: nothing is proposed');
  assert.ok(!a.log.lines.some((l) => l.level === 'warn' && /shadow|depth probe failed/.test(l.message)));
});

test('M-3: a restart with the limits_corrupt pause already in force keeps it from when it was set, naming what is corrupt now', async () => {
  const a = await agentFor();
  const since = new Date(Date.parse('2026-11-30T08:00:00Z'));
  await db.collection('state').updateOne({ _id: 'agent' }, {
    $set: { 'limits.maxDrawdownPct': null, 'pauses.limits_corrupt': { reason: 'stored runtime limits not valid: maxImpactBps; trading is paused until a limits command sets them', at: since, until: null } },
  });
  await lock(a);
  await a.agent.tick(); // init, as after a restart
  const { pauses } = await getState(db, a.config);
  assert.deepEqual([pauses.limits_corrupt.at, pauses.limits_corrupt.until], [since, null], 'in force since it was first set');
  assert.match(pauses.limits_corrupt.reason, /not valid: maxDrawdownPct;/);
  assert.equal(await statusCount('limits_corrupt'), 1);
  assert.ok(a.log.lines.some((l) => l.level === 'error' && /maxDrawdownPct null \(a number is required\)/.test(l.message)));
});

test('trade_settle: a settle that throws (a database error) is rejected settle_failed and logged; a kill queued behind it still applies, and the tick goes on', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', OWNER_ADDRESS: W.owner }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  const decision = await insertDecision(db, { at: new Date(a.clock.now()), mode: 'live', outcome: 'live_pending', proposal: null, checks: [], tradeId: null, error: null });
  const r = await runStep(earlierContext(a), { cycleId: `trade:${decision.id}`, leg: 'swap', step: 'swap', kind: 'transfer', cap: 21000n, build: async () => buildHypeTransfer({ to: W.owner, amount: 1n }) });
  const t = await insertTrade(db, {
    mode: 'live', decisionId: decision.id, side: 'buy', status: 'pending', amountInRaw: String(E18), expectedOutRaw: String(1000n * E18), minOutRaw: String(990n * E18),
    impactBps: 1, txHash: r.hash, at: new Date(a.clock.now()), stuck: true, error: 'its fill could not be read after 10 attempts: no Swap log', resolveAttempts: 10,
  });
  await insertCommand(db, { type: 'trade_settle', body: { tradeId: t.id, amountOutRaw: String(995n * E18), reason: SETTLE_REASON }, by: 'ab12cd34' });
  await insertCommand(db, { type: 'kill', body: { reason: 'stop now' }, by: 'ab12cd34' });
  // The settle's read of the send ledger fails once.
  const findSend = a.ctx.repo.findSend;
  let failures = 1;
  a.ctx.repo.findSend = async (key) => {
    if (failures > 0) {
      failures -= 1;
      throw new Error('mongo down');
    }
    return findSend(key);
  };
  await lock(a);
  await a.agent.tick();
  const cmds = (await listCommands(db, { limit: 10 })).reverse();
  assert.deepEqual(cmds.map((c) => [c.type, c.status, c.status === 'rejected' ? c.result.code : null]), [['trade_settle', 'rejected', 'settle_failed'], ['kill', 'applied', null]]);
  assert.equal((await getState(db, a.config)).kill.reason, 'stop now');
  const row = await db.collection('trades').findOne({ id: t.id });
  assert.deepEqual([row.status, row.stuck], ['pending', true], 'nothing was settled');
  assert.ok(a.log.lines.some((l) => l.level === 'error' && new RegExp(`settling trade #${t.id} failed: mongo down`).test(l.message)));
  assert.equal(await db.collection('snapshots').countDocuments(), 1, 'the tick went on to its snapshot');
});
