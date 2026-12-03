'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { Collection } = require('mongodb');
const { deferredAllowlist } = require('../send/allowlist');
const { createSendContext } = require('../send/context');
const { createSendsRepo } = require('../db/sends');
const { acquireLock } = require('../db/lock');
const { getState, patchState } = require('../db/state');
const { insertCommand } = require('../db/commands');
const { insertTrade } = require('../db/trades');
const { insertBands } = require('../db/bands');
const { decisionsPage } = require('../db/decisions');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { baselineParams, withParam, diffParams } = require('../strategy/params');
const { ensureBaseline, insertCandidate, setVersionStatus, getVersion, strategyStateOf } = require('../strategy/versions');
const { seedShadow } = require('./shadow');
const { createAgent } = require('./tick');
const { rollbackDueOf } = require('./commandShared');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { TRADING_KEY, liveWorld, liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { warmHistory, NOT_SEEDED } = require('../../test/helpers/agentHarness');

const trading = new Wallet(TRADING_KEY);
const E18 = 10n ** 18n;
const OWNER = 'test-agent';
const HOUR_MS = 3_600_000;
const traderA = '0xa11ce00000000000000000000000000000000a11';
const traderB = '0xb0b0000000000000000000000000000000000b0b';
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const fresh = async () => { await clearDatabase(db); };
const failing = (d) => d.checks.filter((c) => !c.ok).map((c) => c.code);
const reasons = async (type) => (await db.collection('events').find({ type }).toArray()).map((e) => e.data.reason);

// Fault injection in the driver: the next `method` call on collection `name` whose arguments pass
// `when` throws, once. (The driver's findOne calls find, so `when` picks the query.) → restore().
function failOnce(name, method, when = () => true) {
  const real = Collection.prototype[method];
  Collection.prototype[method] = function failing(...args) {
    if (this.collectionName === name && when(...args)) {
      Collection.prototype[method] = real;
      throw new Error(`injected: ${name}.${method} failed`);
    }
    return real.apply(this, args);
  };
  return () => { Collection.prototype[method] = real; };
}

// One agent on the fake chain, as tick.test.js builds it: its trading context dry unless
// LIVE_SWAPS_ALLOWED, guarded by the deferred allowlist init() sets, its sender wrapped in a spy
// that keeps every send in `sends`. The agent lock is taken for the test's ticks.
async function agentFor({ env = {}, switches = null, sleep = null } = {}) {
  const clock = fakeClock(Date.parse('2026-12-01T12:00:00Z'));
  const world = liveWorld({ now: clock.now });
  const config = liveConfig(env);
  const log = quietLog();
  const ctx = createSendContext({
    config, wallet: trading, repo: createSendsRepo(db), dryRun: !config.live.swapsAllowed, allowlist: deferredAllowlist(),
    read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep,
  });
  const sends = [];
  const inner = ctx.sender;
  ctx.sender = { send: (x) => { sends.push(x); return inner.send(x); }, resend: (x) => inner.resend(x) };
  const agent = createAgent({
    config, db, readRpc: world.rpc, sendCtxs: { trading: ctx, fee: null }, wallets: { trading, fee: null },
    now: clock.now, sleep: sleep || clock.sleep, log, owner: OWNER,
  });
  await getState(db, config);
  if (switches) await patchState(db, { switches });
  await warmHistory(db, world, clock); // three minutes of history before the test (N3)
  await acquireLock(db, OWNER, 60_000, { nowMs: clock.now() });
  return { clock, world, config, log, ctx, sends, agent };
}

// Three quiet ticks with two other traders' swaps (pool volume for the volume-share check), then
// the price dips 1.5% under the reference and a fourth tick runs: the baseline buys, at calm.
async function dipAndTick(a) {
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.setMid(0.000985);
  await a.agent.tick();
}

// A candidate built from the baseline with `changes`, made the shadow as Task 4's strategy_shadow
// does: its status, and state.strategy.shadowId / shadowStartedAt.
async function startShadow(a, { changes = {} } = {}) {
  await ensureBaseline(db, a.config);
  const base = baselineParams(a.config);
  const params = Object.entries(changes).reduce((p, [name, value]) => withParam(p, name, value), base);
  const v = await insertCandidate(db, { config: a.config, params, parentId: 'v1.0', cycleId: null, changes: diffParams(base, params) });
  await setVersionStatus(db, v._id, 'shadow');
  await patchState(db, { strategy: { activeId: 'v1.0', shadowId: v._id, shadowStartedAt: new Date(a.clock.now()), probation: null } });
  return v;
}

// A learned version active on probation, the baseline retired and running as its shadow: the state
// Task 4's strategy_activate leaves.
async function startProbation(a) {
  await ensureBaseline(db, a.config);
  const base = baselineParams(a.config);
  const params = withParam(base, 'edgeBps', 60);
  const v = await insertCandidate(db, { config: a.config, params, parentId: 'v1.0', cycleId: null, changes: diffParams(base, params) });
  for (const status of ['shadow', 'proposed', 'active']) await setVersionStatus(db, v._id, status);
  await setVersionStatus(db, 'v1.0', 'retired');
  const now = a.clock.now();
  await patchState(db, { strategy: { activeId: v._id, shadowId: 'v1.0', shadowStartedAt: new Date(now), probation: { previousId: 'v1.0', until: new Date(now + 48 * HOUR_MS) } } });
  return v;
}

// v1.0, then v1.1 (edgeBps 60), now v1.2 (edgeBps 52) active on probation with v1.1, retired, as
// its previous version and its shadow: the state two activations leave. The versions are written
// under the environment's full ranges; the agent may run with narrower ones (LEARN_RANGE_EDGE_BPS
// narrowed during the probation). → [v1.1, v1.2].
async function secondProbation(a) {
  const wide = liveConfig();
  await ensureBaseline(db, wide);
  const base = baselineParams(wide);
  const add = async (edgeBps, parentId) => {
    const params = withParam(base, 'edgeBps', edgeBps);
    return insertCandidate(db, { config: wide, params, parentId, cycleId: null, changes: diffParams(base, params) });
  };
  const v11 = await add(60, 'v1.0');
  const v12 = await add(52, v11._id);
  await setVersionStatus(db, 'v1.0', 'retired');
  for (const status of ['active', 'retired']) await setVersionStatus(db, v11._id, status);
  await setVersionStatus(db, v12._id, 'active');
  const now = a.clock.now();
  await patchState(db, { strategy: { activeId: v12._id, shadowId: v11._id, shadowStartedAt: new Date(now), probation: { previousId: v11._id, until: new Date(now + 48 * HOUR_MS) } } });
  return [v11, v12];
}

// A paper portfolio of 1000 quote and no token, against a day start and a peak of our choosing.
const seedPaper = (over) => savePortfolio(db, 'paper', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01', avgCost: 0.001 }), ...over });

// A filled sell of 1 quote, landed at the chain time when it is called (before the first tick).
const sellAt = (a, over) => insertTrade(db, {
  decisionId: null, side: 'sell', status: 'filled', blockNumber: a.world.head(), blockTime: a.world.timeOf(a.world.head()),
  amountInRaw: String(1000n * E18), amountOutRaw: String(E18), quoteRaw: String(E18), tokenRaw: String(1000n * E18), price: 0.001,
  expectedOutRaw: String(E18), minOutRaw: '0', slippageBps: 0, impactBps: 0, feeRaw: '0', gasWei: '0', txHash: null, at: new Date(a.clock.now()), ...over,
});

test('a shadow trades on paper beside the active version in rows of its own, and the paper rows are exactly what they are without it', async () => {
  const run = async (shadow) => {
    await fresh();
    const a = await agentFor();
    const v = shadow ? await startShadow(a) : null;
    await dipAndTick(a);
    const paperDecisions = (await db.collection('decisions').find({ mode: 'paper' }).sort({ id: 1 }).toArray()).map(({ _id, id, tradeId, ...d }) => d);
    const { _id, id, decisionId, ...paperTrade } = await db.collection('trades').findOne({ mode: 'paper' });
    const { _id: rowId, updatedAt, ...paperRow } = await getPortfolio(db, 'paper');
    return { v, paperDecisions, paperTrade, paperRow };
  };
  const without = await run(false);
  assert.equal(without.paperTrade.status, 'filled');
  assert.equal(await getPortfolio(db, 'shadow'), null, 'no shadow: nothing of one is written');
  assert.equal(await db.collection('decisions').countDocuments({ mode: 'shadow' }), 0);
  assert.equal(await db.collection('trades').countDocuments({ mode: 'shadow' }), 0);

  const withShadow = await run(true);
  assert.deepEqual(withShadow.paperTrade, without.paperTrade);
  assert.deepEqual(withShadow.paperRow, without.paperRow);
  assert.deepEqual(withShadow.paperDecisions, without.paperDecisions);

  const { v } = withShadow;
  const st = await db.collection('trades').findOne({ mode: 'shadow' });
  assert.deepEqual([st.versionId, st.side, st.status, st.txHash], [v._id, 'buy', 'filled', null]);
  const sd = await db.collection('decisions').findOne({ id: st.decisionId });
  assert.deepEqual([sd.mode, sd.versionId, sd.outcome, sd.tradeId], ['shadow', v._id, 'shadow_filled', st.id]);
  assert.ok(sd.checks.length >= 16 && sd.checks.every((c) => c.ok), 'every check ran, and passed');
  const pd = await db.collection('decisions').findOne({ mode: 'paper', outcome: 'paper_filled' });
  assert.deepEqual(sd.effective, pd.effective, 'on the same effective state');
  const row = await getPortfolio(db, 'shadow');
  assert.equal(row.versionId, v._id);
  assert.equal(BigInt(row.quoteRaw), 1000n * E18 - BigInt(st.quoteRaw) - BigInt(st.gasWei), 'seeded with the paper row\'s 1000 and no token, less the buy and its gas (HYPE is the quote)');
  assert.equal(row.today.trades, 1);
  const feed = await db.collection('events').find({ type: { $in: ['decision', 'trade'] } }).toArray();
  assert.ok(feed.length >= 2 && feed.every((e) => e.data.mode !== 'shadow'), 'no SSE event carries a shadow row');
  assert.ok((await decisionsPage(db, { limit: 200 })).every((d) => d.mode !== 'shadow'));
});

test('the shadow\'s checks run on its own history: its own recent sell blocks its buy, while the paper buy beside it goes through', async () => {
  const a = await agentFor();
  const v = await startShadow(a);
  await sellAt(a, { mode: 'shadow', versionId: v._id });
  await dipAndTick(a);
  const shadow = await db.collection('decisions').findOne({ mode: 'shadow', outcome: { $ne: 'wait' } });
  assert.equal(shadow.outcome, 'blocked');
  assert.ok(failing(shadow).includes('opposite_side_gap'));
  assert.ok(failing(shadow).includes('min_trade_gap'));
  assert.equal(await db.collection('trades').countDocuments({ mode: 'shadow' }), 1, 'only the sell it was given');
  const t = await db.collection('trades').findOne({ mode: 'paper' });
  assert.deepEqual([t.side, t.status], ['buy', 'filled']);
  assert.deepEqual(failing(await db.collection('decisions').findOne({ id: t.decisionId })), []);
});

test('a paper sell blocks the paper buy but not the shadow\'s, and another version\'s shadow sell does not count for this one', async () => {
  const a = await agentFor();
  const v = await startShadow(a);
  await sellAt(a, { mode: 'paper', versionId: 'v1.0' });
  await sellAt(a, { mode: 'shadow', versionId: 'v1.9' });
  await dipAndTick(a);
  const paper = await db.collection('decisions').findOne({ mode: 'paper', outcome: { $ne: 'wait' } });
  assert.equal(paper.outcome, 'blocked');
  assert.ok(failing(paper).includes('opposite_side_gap'));
  const shadow = await db.collection('decisions').findOne({ mode: 'shadow', outcome: { $ne: 'wait' } });
  assert.deepEqual([shadow.outcome, shadow.versionId], ['shadow_filled', v._id]);
  assert.deepEqual(failing(shadow), []);
});

test('the shadow\'s own drawdown kill stops only the shadow: the agent is not killed, no status event, and the paper buy goes through', async () => {
  const a = await agentFor();
  const v = await startShadow(a);
  const { shadowStartedAt } = strategyStateOf(await getState(db, a.config));
  await seedShadow({ db, config: a.config, poolInfo: a.world.poolInfo(), versionId: v._id, startedAt: shadowStartedAt, mid: 0.001, nowMs: a.clock.now() });
  await db.collection('portfolio').updateOne({ _id: 'shadow' }, { $set: { peakCapitalQuote: 1250 } });
  await dipAndTick(a);
  const state = await getState(db, a.config);
  assert.equal(state.kill, null);
  assert.equal(state.pauses.daily_loss, null);
  assert.deepEqual((await reasons('status')).filter((r) => r === 'risk'), []);
  const row = await getPortfolio(db, 'shadow');
  assert.equal(row.versionId, v._id, 'this trial\'s row: not seeded again');
  assert.match(row.kill.reason, /drawdown/);
  assert.deepEqual(row.trial.breaches.map((x) => x.code), ['drawdown']);
  assert.equal(await db.collection('decisions').countDocuments({ mode: 'shadow' }), 0, 'killed on its first tick: it never decided');
  assert.equal((await db.collection('trades').findOne({ mode: 'paper' })).status, 'filled');
});

test('the shadow never sends: with live swaps on, an agent with a shadow sends exactly what it sends without one', async () => {
  const run = async (shadow) => {
    await fresh();
    const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
    a.world.setHype(trading.address, 1000n * E18);
    if (shadow) await startShadow(a);
    await dipAndTick(a);
    return {
      sends: a.sends.length,
      attempts: a.world.attempts.length,
      raw: a.world.rpc.calls.filter((c) => c.method === 'eth_sendRawTransaction').length,
      sent: a.world.sent.map((s) => [s.tx.to, s.tx.data, String(s.tx.value)]),
    };
  };
  const without = await run(false);
  assert.equal(without.sends, 1, 'the live buy');
  const withShadow = await run(true);
  assert.deepEqual(withShadow, without);
  assert.equal(await db.collection('trades').countDocuments({ mode: 'live' }), 1);
  const st = await db.collection('trades').findOne({ mode: 'shadow' });
  assert.deepEqual([st.side, st.status, st.txHash], ['buy', 'filled', null], 'the shadow bought too, on paper');
});

// Final-review item 3: the shadow starts from the paper row's actual split (30 % here), never from
// its own targetTokenPct (60) bought for free at mid, so it is compared from the same position.
test('a fresh shadow is seeded once per trial, from the paper row\'s actual balances: on its first tick, not again, then afresh for a new shadowId and for the same version in a new trial', async () => {
  const a = await agentFor();
  await savePortfolio(db, 'paper', newPortfolio({ startQuoteRaw: 700n * E18, startTokenRaw: 300000n * E18, day: '2026-12-01', avgCost: 0.001 }));
  const v = await startShadow(a, { changes: { targetTokenPct: 60 } });
  const started = strategyStateOf(await getState(db, a.config)).shadowStartedAt;
  await a.agent.tick();
  const { mid } = await db.collection('snapshots').findOne(NOT_SEEDED);
  let row = await getPortfolio(db, 'shadow');
  assert.deepEqual([row.mode, row.versionId, row.startedAt], ['shadow', v._id, started]);
  assert.deepEqual([row.quoteRaw, row.tokenRaw], [String(700n * E18), String(300000n * E18)], 'the paper row\'s 700 and 300,000 tokens, not 60 % of its capital');
  assert.equal(row.avgCost, mid);

  const mark = () => db.collection('portfolio').updateOne({ _id: 'shadow' }, { $set: { quoteRaw: String(650n * E18) } });
  await mark();
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await getPortfolio(db, 'shadow')).quoteRaw, String(650n * E18), 'not seeded again');

  const base = baselineParams(a.config);
  const params = withParam(base, 'targetTokenPct', 40);
  const w = await insertCandidate(db, { config: a.config, params, parentId: 'v1.0', cycleId: null, changes: diffParams(base, params) });
  await setVersionStatus(db, w._id, 'shadow');
  const next = new Date(a.clock.now() + 5000);
  await patchState(db, { strategy: { activeId: 'v1.0', shadowId: w._id, shadowStartedAt: next, probation: null } });
  a.clock.advance(5000);
  await a.agent.tick();
  row = await getPortfolio(db, 'shadow');
  assert.deepEqual([row.versionId, row.startedAt, row.quoteRaw], [w._id, next, String(700n * E18)]);
  assert.ok(await db.collection('decisions').countDocuments({ mode: 'shadow', versionId: v._id }) >= 1, 'the earlier trial\'s decisions stay');

  await mark();
  const again = new Date(a.clock.now() + 5000);
  await patchState(db, { 'strategy.shadowStartedAt': again });
  a.clock.advance(5000);
  await a.agent.tick();
  row = await getPortfolio(db, 'shadow');
  assert.deepEqual([row.versionId, row.startedAt, row.quoteRaw], [w._id, again, String(700n * E18)]);
});

test('when the agent trades live, a shadow trial starts from the live row\'s balances, the row it is compared against', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 800n * E18);
  a.world.setBalance(a.world.poolInfo().token, trading.address, 150000n * E18);
  await startShadow(a, { changes: { targetTokenPct: 30 } });
  await a.agent.tick();
  const live = await getPortfolio(db, 'live');
  const row = await getPortfolio(db, 'shadow');
  assert.deepEqual([live.quoteRaw, live.tokenRaw], [String(800n * E18), String(150000n * E18)]);
  assert.deepEqual([row.quoteRaw, row.tokenRaw], [live.quoteRaw, live.tokenRaw], 'the wallet\'s 800 HYPE and 150,000 tokens, not PAPER_START_QUOTE split at 30 %');
  assert.equal(a.sends.length, 0);
});

test('a shadow version that fails validation is refused once, with an error log and a status event: no shadow runs, and paper trading goes on', async () => {
  const a = await agentFor();
  await ensureBaseline(db, a.config);
  const now = new Date(a.clock.now());
  await db.collection('strategies').insertOne({
    _id: 'v1.1', seq: 2, label: 'v1.1', parentId: 'v1.0', source: 'learned', params: { ...baselineParams(a.config), edgeBps: 5000 },
    changes: [{ param: 'edgeBps', from: 50, to: 5000 }], cycleId: null, status: 'shadow', statusAt: now, createdAt: now, activatedAt: null, retiredAt: null,
    evidence: { replay: null, stress: null, own: null, shadow: null }, explanation: null, reason: null,
  });
  await patchState(db, { strategy: { activeId: 'v1.0', shadowId: 'v1.1', shadowStartedAt: now, probation: null } });
  await dipAndTick(a);
  assert.equal(await getPortfolio(db, 'shadow'), null);
  assert.equal(await db.collection('decisions').countDocuments({ mode: 'shadow' }), 0);
  assert.equal(a.log.lines.filter((l) => l.level === 'error' && /shadow version v1\.1 refused/.test(l.message)).length, 1);
  assert.deepEqual((await reasons('status')).filter((r) => r === 'strategy_invalid'), ['strategy_invalid']);
  assert.equal((await db.collection('trades').findOne({ mode: 'paper' })).status, 'filled');
});

test('the shadow version is validated against the stored v1.0\'s ranges, as the active one is: a value only the environment\'s ranges would refuse runs', async () => {
  const a = await agentFor();
  // v1.0 was seeded when EDGE_BPS was 400 (outside the built-in 10 to 300: its range widens to
  // 400); the environment now says 50.
  await ensureBaseline(db, liveConfig({ EDGE_BPS: '400' }));
  const v = await startShadow(a, { changes: { edgeBps: 350 } });
  await a.agent.tick();
  assert.deepEqual(a.log.lines.filter((l) => l.level === 'error').map((l) => l.message), []);
  const row = await getPortfolio(db, 'shadow');
  assert.equal(row.versionId, v._id);
  assert.equal(await db.collection('decisions').countDocuments({ mode: 'shadow', versionId: v._id }), 1);
});

test('probation: a daily-loss pause this tick sets on the paper row rolls the new version back at once, before any decision', async () => {
  const a = await agentFor();
  const v = await startProbation(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 }); // 9% down today
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.ok(state.pauses.daily_loss, 'the pause is set');
  const s = strategyStateOf(state);
  assert.deepEqual([s.activeId, s.shadowId, s.probation], ['v1.0', null, null]);
  assert.equal(rollbackDueOf(state), null, 'the rollback took the marker with it');
  const rolled = await getVersion(db, v._id);
  assert.deepEqual([rolled.status, rolled.reason], ['rolled_back', 'loss_limit: daily_loss on the paper row'], 'the trigger, on the version');
  assert.equal((await getVersion(db, 'v1.0')).status, 'active');
  assert.deepEqual(await reasons('learning'), ['rolled_back']);
  const learning = await db.collection('events').findOne({ type: 'learning' });
  assert.deepEqual([learning.data.versionId, learning.data.detail.reason, learning.data.detail.by], ['v1.0', 'loss_limit: daily_loss on the paper row', 'agent'], 'and on the learning event');
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /daily_loss on the paper row .*rolled back to v1\.0/.test(l.message)));
  assert.equal(await getPortfolio(db, 'shadow'), null, 'the probation shadow never ran: the rollback came first');
});

test('probation: a drawdown kill this tick sets on the live row rolls back too', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true' }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 });
  const v = await startProbation(a);
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.kill.by, 'agent');
  assert.deepEqual([strategyStateOf(state).activeId, strategyStateOf(state).probation, rollbackDueOf(state)], ['v1.0', null, null]);
  assert.deepEqual([(await getVersion(db, v._id)).status, (await getVersion(db, v._id)).reason], ['rolled_back', 'loss_limit: drawdown on the live row']);
  assert.deepEqual(await reasons('learning'), ['rolled_back']);
  assert.equal((await db.collection('events').findOne({ type: 'learning' })).data.detail.reason, 'loss_limit: drawdown on the live row');
  assert.ok(a.log.lines.some((l) => /drawdown on the live row/.test(l.message)));
  assert.equal(a.sends.length, 0);
});

test('no rollback without probation, nor for a loss-limit pause that was already in force', async () => {
  // A shadow trial, no probation: the paper row's daily loss pauses the agent; the versions stay.
  const a = await agentFor();
  const v = await startShadow(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 });
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.ok(state.pauses.daily_loss);
  assert.deepEqual([strategyStateOf(state).activeId, strategyStateOf(state).shadowId], ['v1.0', v._id]);
  assert.equal(rollbackDueOf(state), null, 'no probation: no rollback is due');
  assert.deepEqual(await reasons('learning'), []);
  assert.ok(await getPortfolio(db, 'shadow'), 'the shadow is seeded and valued');
  assert.equal(await db.collection('decisions').countDocuments({ mode: 'shadow' }), 0, 'but while the agent is paused it does not decide');

  // Probation, with the daily-loss pause already in force before the tick: this tick sets nothing.
  await fresh();
  const b = await agentFor();
  const w = await startProbation(b);
  await patchState(db, { 'pauses.daily_loss': { reason: 'the daily loss limit was reached', at: new Date(b.clock.now() - 60_000), until: new Date('2026-12-02T00:00:00Z') } });
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 });
  await b.agent.tick();
  state = await getState(db, b.config);
  assert.equal(strategyStateOf(state).activeId, w._id);
  assert.ok(strategyStateOf(state).probation);
  assert.equal(rollbackDueOf(state), null);
  assert.equal((await getVersion(db, w._id)).status, 'active');
  assert.deepEqual(await reasons('learning'), []);
});

test('probation: a rollback whose first attempt throws stays due and is applied on the next tick, before the commands queued meanwhile', async () => {
  const a = await agentFor();
  const v = await startProbation(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 });
  // applyRollback's read of the versions it needs (getVersions: _id $in).
  const restore = failOnce('strategies', 'find', (filter) => Boolean(filter && filter._id && filter._id.$in));
  try {
    await a.agent.tick();
  } finally {
    restore();
  }
  let state = await getState(db, a.config);
  assert.ok(state.pauses.daily_loss);
  assert.equal(strategyStateOf(state).activeId, v._id, 'not rolled back yet');
  assert.equal(rollbackDueOf(state).reason, 'loss_limit: daily_loss on the paper row', 'the marker was written with the pause, and kept');
  assert.ok(a.log.lines.some((l) => l.level === 'error' && /rolling back to v1\.0 failed: injected/.test(l.message)));
  assert.deepEqual(await reasons('learning'), []);

  // Meanwhile the learner passes the probation: the due rollback comes first, so the pass is refused.
  await insertCommand(db, { type: 'strategy_probation_pass', body: { versionId: v._id }, by: 'learner' });
  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.deepEqual([strategyStateOf(state).activeId, strategyStateOf(state).probation, rollbackDueOf(state)], ['v1.0', null, null]);
  assert.deepEqual([(await getVersion(db, v._id)).status, (await getVersion(db, 'v1.0')).status], ['rolled_back', 'active']);
  assert.deepEqual(await reasons('learning'), ['rolled_back']);
  const pass = await db.collection('commands').findOne({ type: 'strategy_probation_pass' });
  assert.deepEqual([pass.status, pass.result.code], ['rejected', 'no_probation']);
});

// Final-review item 2. A rollback that keeps failing stays due: meanwhile the version it would
// replace never trades (not even once its daily-loss pause is over at 00:00 UTC), the shadow does
// not decide, and a probation pass the learner queued cannot overtake it.
test('probation: while a rollback is due and failing, nothing trades, the shadow does not decide and a probation pass is refused', async () => {
  const a = await agentFor();
  const v = await startProbation(a);
  // What is left after midnight: the marker, and a daily-loss pause that has ended.
  const at = new Date(a.clock.now() - 13 * HOUR_MS);
  await patchState(db, {
    'pauses.daily_loss': { reason: 'the daily loss limit was reached', at, until: new Date(a.clock.now() - 60_000) },
    'strategy.rollbackDue': { reason: 'loss_limit: daily_loss on the paper row', at },
  });
  await insertCommand(db, { type: 'strategy_probation_pass', body: { versionId: v._id }, by: 'learner' });
  // The rollback's state write (state.strategy back to v1.0) fails on every try.
  const real = Collection.prototype.findOneAndUpdate;
  Collection.prototype.findOneAndUpdate = function failing(filter, update, ...rest) {
    const s = update && update.$set && update.$set.strategy;
    if (this.collectionName === 'state' && s && s.activeId === 'v1.0') throw new Error('injected: the rollback\'s state write failed');
    return real.call(this, filter, update, ...rest);
  };
  try {
    await dipAndTick(a);
  } finally {
    Collection.prototype.findOneAndUpdate = real;
  }
  const state = await getState(db, a.config);
  assert.deepEqual([strategyStateOf(state).activeId, rollbackDueOf(state).reason], [v._id, 'loss_limit: daily_loss on the paper row'], 'still due');
  const pass = await db.collection('commands').findOne({ type: 'strategy_probation_pass' });
  assert.deepEqual([pass.status, pass.result.code], ['rejected', 'rollback_due']);
  assert.equal(await db.collection('trades').countDocuments(), 0, 'no paper trade in the dip, and no shadow trade');
  assert.equal(await db.collection('decisions').countDocuments(), 0, 'no decision at all while it is due');

  a.clock.advance(5000);
  await a.agent.tick();
  const after = await getState(db, a.config);
  assert.deepEqual([strategyStateOf(after).activeId, rollbackDueOf(after)], ['v1.0', null]);
  assert.equal((await getVersion(db, v._id)).status, 'rolled_back');
});

// Task 13 amendment (from Task 12): on a tick whose row step 9 could not value (`m.val` null, a band
// book that cannot be valued), neither the paper row nor the shadow decides. The shadow's own row is
// still valued, as while the agent is paused.
test('a tick whose row cannot be valued makes no shadow decision either, though the shadow row is still valued', async () => {
  const a = await agentFor({ env: { BANDS_MAX_PCT: '40' } });
  await startShadow(a);
  // An unknown paper band (unproven): within its 600 s the book is not valued.
  await insertBands(db, [{ id: 9, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: 80000, tickUpper: 80200, liquidity: '1', amountRaw: '1', status: 'unknown', liveAt: null, removedAt: null, convertedAt: null }]);
  await dipAndTick(a);
  assert.equal(await db.collection('decisions').countDocuments({ mode: 'shadow' }), 0, 'no shadow decision on an unvalued tick');
  assert.equal(await db.collection('decisions').countDocuments(), 0);
  const row = await getPortfolio(db, 'shadow');
  assert.ok(row && row.trial && row.trial.ms > 0, 'the shadow row is still valued every tick');
});

test('probation: a tick that fails after the loss limit tripped (its snapshot write) leaves the rollback due, and the next tick applies it', async () => {
  const a = await agentFor();
  const v = await startProbation(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 });
  const restore = failOnce('snapshots', 'insertOne');
  try {
    await assert.rejects(a.agent.tick(), /injected: snapshots\.insertOne failed/);
  } finally {
    restore();
  }
  let state = await getState(db, a.config);
  assert.ok(state.pauses.daily_loss);
  assert.equal(strategyStateOf(state).activeId, v._id);
  assert.equal(rollbackDueOf(state).reason, 'loss_limit: daily_loss on the paper row');

  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.deepEqual([strategyStateOf(state).activeId, rollbackDueOf(state)], ['v1.0', null]);
  assert.equal((await getVersion(db, v._id)).status, 'rolled_back');
  assert.deepEqual(await reasons('learning'), ['rolled_back']);
});

test('probation: a refused rollback (the previous version is gone) clears the marker with one error log, and is not tried again', async () => {
  const a = await agentFor();
  const v = await startProbation(a);
  await a.agent.tick(); // a quiet tick: v1.0 is read, as the shadow
  await db.collection('strategies').deleteOne({ _id: 'v1.0' });
  await db.collection('portfolio').updateOne({ _id: 'paper' }, { $set: { dayStartCapitalQuote: 1100 } });
  a.clock.advance(5000);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.ok(state.pauses.daily_loss);
  assert.equal(rollbackDueOf(state), null);
  assert.deepEqual([strategyStateOf(state).activeId, (await getVersion(db, v._id)).status], [v._id, 'active']);
  const refused = () => a.log.lines.filter((l) => l.level === 'error' && /rollback to v1\.0 was refused \(unknown_version\)/.test(l.message)).length;
  assert.equal(refused(), 1);
  assert.deepEqual(await reasons('learning'), []);

  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(rollbackDueOf(state), null);
  assert.equal(refused(), 1, 'not tried again');
});

// Stage 2 parked item 1: an operator who narrows LEARN_RANGE_* during a probation can make the
// previous version fail the agent's ranges. The agent's own rollback then lands on v1.0, instead of
// leaving the breaching version trading.
test('probation: when the previous version fails the agent\'s ranges, the due rollback lands on v1.0, and the marker is gone', async () => {
  const a = await agentFor({ env: { LEARN_RANGE_EDGE_BPS: '10,55' } }); // v1.1's edgeBps 60 is out
  const [v11, v12] = await secondProbation(a);
  await seedPaper({ dayStartCapitalQuote: 1100, peakCapitalQuote: 1100 }); // 9% down today
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.ok(state.pauses.daily_loss, 'the pause is set');
  const s = strategyStateOf(state);
  assert.deepEqual([s.activeId, s.shadowId, s.probation, rollbackDueOf(state)], ['v1.0', null, null, null]);
  assert.deepEqual([(await getVersion(db, v12._id)).status, (await getVersion(db, v12._id)).reason], ['rolled_back', 'loss_limit: daily_loss on the paper row']);
  assert.deepEqual([(await getVersion(db, v11._id)).status, (await getVersion(db, 'v1.0')).status], ['retired', 'active']);
  const learning = await db.collection('events').find({ type: 'learning' }).toArray();
  assert.deepEqual(learning.map((e) => [e.data.reason, e.data.versionId, e.data.detail.fromId, e.data.detail.by]), [['rolled_back', 'v1.0', v12._id, 'agent']]);
  const errors = a.log.lines.filter((l) => l.level === 'error').map((l) => l.message);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /^loss_limit: daily_loss on the paper row during v1\.2's probation: the rollback to v1\.1 was refused \(invalid_params\): v1\.1 fails the agent's ranges: edgeBps: 60 is outside 10 to 55; rolling back to v1\.0 instead$/);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /daily_loss on the paper row .*rolled back to v1\.0/.test(l.message)));
});

test('probation: when the fallback to v1.0 is refused too, the marker is cleared with an error log, and the active version stays', async () => {
  const a = await agentFor({ env: { LEARN_RANGE_EDGE_BPS: '10,55' } });
  const [v11, v12] = await secondProbation(a);
  await a.agent.tick(); // a quiet tick
  await db.collection('strategies').deleteOne({ _id: 'v1.0' });
  await db.collection('portfolio').updateOne({ _id: 'paper' }, { $set: { dayStartCapitalQuote: 1100 } });
  a.clock.advance(5000);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.ok(state.pauses.daily_loss);
  assert.equal(rollbackDueOf(state), null);
  assert.deepEqual([strategyStateOf(state).activeId, (await getVersion(db, v12._id)).status, (await getVersion(db, v11._id)).status], [v12._id, 'active', 'retired']);
  const refusals = () => a.log.lines.filter((l) => l.level === 'error' && /rollback to v1\.\d was refused/.test(l.message)).map((l) => l.message);
  assert.equal(refusals().length, 2);
  assert.match(refusals()[0], /the rollback to v1\.1 was refused \(invalid_params\): .*; rolling back to v1\.0 instead$/);
  assert.match(refusals()[1], /the rollback to v1\.0 was refused too \(unknown_version\): there is no version v1\.0$/);
  assert.deepEqual(await reasons('learning'), []);

  a.clock.advance(5000);
  await a.agent.tick();
  state = await getState(db, a.config);
  assert.equal(rollbackDueOf(state), null);
  assert.equal(refusals().length, 2, 'not tried again');
});

test('a rollback left due by a crash is applied when the agent starts, before the commands queued while it was down', async () => {
  let agent = null;
  const a = await agentFor({ sleep: async () => { agent.stop(); } }); // start() runs one tick
  agent = a.agent;
  const v = await startProbation(a);
  // What a tick that died after writing the pause and its marker leaves behind.
  const at = new Date(a.clock.now() - 60_000);
  await patchState(db, {
    'pauses.daily_loss': { reason: 'the daily loss limit was reached', at, until: new Date('2026-12-02T00:00:00Z') },
    'strategy.rollbackDue': { reason: 'loss_limit: daily_loss on the paper row', at },
  });
  await insertCommand(db, { type: 'strategy_probation_pass', body: { versionId: v._id }, by: 'learner' });
  await a.agent.start();
  const state = await getState(db, a.config);
  assert.deepEqual([strategyStateOf(state).activeId, strategyStateOf(state).probation, rollbackDueOf(state)], ['v1.0', null, null]);
  assert.equal((await getVersion(db, v._id)).status, 'rolled_back');
  assert.deepEqual(await reasons('learning'), ['rolled_back']);
  const pass = await db.collection('commands').findOne({ type: 'strategy_probation_pass' });
  assert.deepEqual([pass.status, pass.result.code], ['rejected', 'no_probation']);
});

// Final-fix follow-up (C1's shadow twin): the shadow's fill was inserted, applied to the row in
// memory, and the row saved only at the end of runShadow, so a throw in between (its decision's
// update, here) lost the fill from the shadow row for good. It is now written `booked: false`,
// booked onto the shadow row once, saved, then marked booked; the next tick books what a throw left.
test('a shadow fill whose decision update throws is booked onto the shadow row by the next tick, once; a second pass books nothing, and the paper row is untouched', async () => {
  const a = await agentFor();
  const v = await startShadow(a);
  // The shadow's own decision update ($set of its tradeId alone) fails once, on the dip's tick.
  const restore = failOnce('decisions', 'updateOne', (filter, update) => Boolean(update && update.$set && Object.keys(update.$set).length === 1 && 'tradeId' in update.$set));
  try {
    await dipAndTick(a);
  } finally {
    restore();
  }
  const st = await db.collection('trades').findOne({ mode: 'shadow' });
  assert.deepEqual([st.versionId, st.status], [v._id, 'filled']);
  assert.ok(a.log.lines.some((l) => l.level === 'warn' && /injected: decisions\.updateOne failed/.test(l.message)), 'the shadow step failed and was logged');
  const paperBefore = await getPortfolio(db, 'paper');

  a.clock.advance(5000);
  await a.agent.tick();
  const row = await getPortfolio(db, 'shadow');
  assert.equal(BigInt(row.quoteRaw), 1000n * E18 - BigInt(st.quoteRaw) - BigInt(st.gasWei), 'the buy and its gas, once');
  assert.equal(BigInt(row.tokenRaw), BigInt(st.tokenRaw));
  assert.deepEqual([row.today.trades, row.bookedTradeIds], [1, [st.id]]);
  assert.equal((await db.collection('trades').findOne({ id: st.id })).booked, true);
  assert.equal((await db.collection('decisions').findOne({ id: st.decisionId })).tradeId, st.id);

  a.clock.advance(5000);
  await a.agent.tick();
  const again = await getPortfolio(db, 'shadow');
  assert.deepEqual([again.quoteRaw, again.tokenRaw, again.today.trades, again.bookedTradeIds], [row.quoteRaw, row.tokenRaw, 1, [st.id]], 'a second pass books nothing');
  const paper = await getPortfolio(db, 'paper');
  assert.ok(!(paper.bookedTradeIds || []).includes(st.id), 'the paper row never books a shadow trade');
  assert.equal(paper.today.trades, paperBefore.today.trades);
});
