'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { HOLDERS, HOOK } = require('../montra/abi');
const { buildHypeTransfer } = require('../montra/trade');
const { shortHash } = require('../market/price');
const { DryRunError } = require('../send/dryrun');
const { NotAllowedError } = require('../send/allowlist');
const { createSendContext } = require('../send/context');
const { runStep } = require('../send/steps');
const { createSendsRepo } = require('../db/sends');
const { acquireLock } = require('../db/lock');
const { getState, patchState } = require('../db/state');
const { insertDecision } = require('../db/decisions');
const { insertTrade } = require('../db/trades');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertCommand } = require('../db/commands');
const { insertFunding } = require('../db/funding');
const { nextSeq } = require('../db/counters');
const { ensureIndexes } = require('../db/index');
const { liveSwap } = require('../exec/live');
const { newPortfolio } = require('../exec/portfolio');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { createAgent, LockLostError } = require('./tick');
const { startMongo } = require('../../test/helpers/mongo');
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
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await db.dropDatabase(); await ensureIndexes(db); });
test.after(async () => { await mongo.stop(); });

// One agent on the fake chain. Each context's sender is wrapped in a spy before the agent wraps it
// again in the allowlist, so `sends` (trading) and `feeSends` hold every send that reached the real
// sender. The contexts are dry unless the environment allows a live action, as agent.js builds them.
async function agentFor({ env = {}, world: worldOpts = {}, switches = null, anthropicClient = null, readRpc = null, sleep = null, withFee = false } = {}) {
  const clock = fakeClock(Date.parse('2026-12-01T12:00:00Z'));
  const world = liveWorld({ now: clock.now, ...worldOpts });
  const config = liveConfig(env);
  const log = quietLog();
  const dryRun = !(config.live.swapsAllowed || (config.live.fundingAllowed && config.funding.mode !== 'off'));
  const spied = (wallet, into) => {
    const c = createSendContext({ config, wallet, repo: createSendsRepo(db), dryRun, read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
    const inner = c.sender;
    c.sender = { send: (a) => { into.push(a); return inner.send(a); }, resend: (a) => inner.resend(a) };
    return c;
  };
  const sends = [];
  const feeSends = [];
  const ctx = spied(trading, sends);
  const feeCtx = withFee ? spied(fee, feeSends) : null;
  const agent = createAgent({
    config, db, readRpc: readRpc ? readRpc(world.rpc) : world.rpc, sendCtxs: { trading: ctx, fee: feeCtx }, wallets: { trading, fee: withFee ? fee : null },
    anthropicClient, now: clock.now, sleep: sleep || clock.sleep, log, owner: OWNER,
  });
  await getState(db, config);
  if (switches) await patchState(db, { switches });
  return { clock, world, config, log, ctx, feeCtx, sends, feeSends, agent };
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

  // Live off: the sender was never reached, nothing was broadcast, and the send RPC refuses.
  assert.equal(a.sends.length, 0);
  assert.equal(a.world.attempts.length, 0);
  assert.equal(sendCalls(a.world).length, 0);
  await assert.rejects(a.ctx.sendRpc.call('eth_sendRawTransaction', ['0x00']), DryRunError);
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
  const pending = await liveSwap({ ctx: a.ctx, db, poolInfo: a.world.poolInfo(), proposal, decisionId: decision.id, config: a.config });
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
  const earlier = createSendContext({ config: a.config, wallet: trading, repo: createSendsRepo(db), dryRun: false, read: a.world.rpc, sendRpc: a.world.rpc, now: a.clock.now, sleep: a.clock.sleep });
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

test('every live send context, trading and fee, is behind the allowlist: a transaction off it is refused before signing', async () => {
  const a = await agentFor({
    env: { LIVE_SWAPS_ALLOWED: 'true', LIVE_FUNDING_ALLOWED: 'true', FUNDING_MODE: 'recipient', AI_MAX_CAPITAL_QUOTE: '1000000', OWNER_ADDRESS: W.owner },
    world: { recipient: fee.address }, withFee: true,
  });
  await lock(a);
  await a.agent.tick();
  const persist = async () => {};
  await assert.rejects(a.ctx.sender.send({ wallet: trading, tx: { ...buildHypeTransfer({ to: W.stranger, amount: 1n }), gasLimit: 21000n }, kind: 'transfer', persist }), NotAllowedError);
  const redirect = { to: W.hook, data: HOOK.encodeFunctionData('updateRecipient', [a.world.pool.poolId, W.stranger]), value: 0n, gasLimit: 100_000n };
  await assert.rejects(a.feeCtx.sender.send({ wallet: fee, tx: redirect, kind: 'trade', persist }), NotAllowedError);
  assert.equal(a.sends.length, 0);
  assert.equal(a.feeSends.length, 0);
  assert.equal(a.world.attempts.length, 0);
});

test('a live swap whose approval may have gone out is recorded as an error, never as a block, and nothing trades until it settles', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, world: { quote: 'erc20' }, switches: { swaps: true, funding: false } });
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
