'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { deferredAllowlist } = require('../send/allowlist');
const { createSendContext } = require('../send/context');
const { createSendsRepo } = require('../db/sends');
const { acquireLock } = require('../db/lock');
const { getState, patchState } = require('../db/state');
const { insertCommand } = require('../db/commands');
const { updateRef } = require('../engine/reference');
const { baselineParams, getParam, withParam } = require('../strategy/params');
const {
  ensureBaseline, getVersion, insertCandidate, setVersionStatus, versionsWithStatus, strategyStateOf, baselineRanges, agentRanges, learnRangesOf,
} = require('../strategy/versions');
const { rollbackTargetOf } = require('./commands');
const { createAgent } = require('./tick');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { waitForIntel } = require('../../test/helpers/agentHarness');
const { fakeClock } = require('../../test/helpers/clock');
const { fakeAnthropic, okReply } = require('../../test/helpers/fakeAnthropic');
const { TRADING_KEY, liveWorld, liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const OWNER = 'test-agent';
const traderA = '0xa11ce00000000000000000000000000000000a11';
const traderB = '0xb0b0000000000000000000000000000000000b0b';
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// From tick.test.js: one paper agent on the fake chain, its trading context dry and guarded by a
// deferred allowlist, as agent.js builds it with the live switches off.
async function agentFor({ env = {}, anthropicClient = null } = {}) {
  const clock = fakeClock(Date.parse('2026-12-01T12:00:00Z'));
  const world = liveWorld({ now: clock.now });
  const config = liveConfig(env);
  const log = quietLog();
  const ctx = createSendContext({ config, wallet: trading, repo: createSendsRepo(db), dryRun: true, allowlist: deferredAllowlist(), read: world.rpc, sendRpc: world.rpc, now: clock.now, sleep: clock.sleep });
  const agent = createAgent({
    config, db, readRpc: world.rpc, sendCtxs: { trading: ctx, fee: null }, wallets: { trading, fee: null },
    anthropicClient, now: clock.now, sleep: clock.sleep, log, owner: OWNER,
  });
  await getState(db, config);
  return { clock, world, config, log, agent };
}

const lock = (a) => acquireLock(db, OWNER, 60_000, { nowMs: a.clock.now() });
// From tick.test.js: three quiet ticks with two other traders' swaps (pool volume for the
// volume-share check), then the price dips 1.5% under the reference: a buy for stage 1.
async function dipAndTick(a) {
  await lock(a);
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

// dipAndTick, then: the dip buys; a 2% rise 5 s later proposes a sell that the gaps block; 11
// minutes on, the reference has followed the price and it waits.
async function buyBlockWait(a) {
  await dipAndTick(a);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.setMid(0.00102);
  await a.agent.tick();
  a.clock.advance(660_000);
  await a.agent.tick();
}

// What stage 1's code (main at 0d6fc51) decided on buyBlockWait, captured by running it: every
// decision, the one trade, and the reference price of each of the six snapshots.
const STAGE1_DECISIONS = [
  { outcome: 'wait', ref: 0.001, mid: 0.001, state: 'calm', action: 'wait', reason: 'inside_band', d: 0, t: 0.009000000000000001, amountInRaw: '0', expectedOutRaw: '0', minOutRaw: '0', blocked: [] },
  { outcome: 'paper_filled', ref: 0.0009999711466536344, mid: 0.0009850000000000002, state: 'calm', action: 'buy', reason: 'd -1.50% beyond t 0.90%, skew -0.50', d: -0.0149715786337782, t: 0.009000000000000001, amountInRaw: '41587718427161654000', expectedOutRaw: '42134839503614000000000', minOutRaw: '41924165306095930000000', blocked: [] },
  { outcome: 'blocked', ref: 0.0010000327536798385, mid: 0.00102, state: 'calm', action: 'sell', reason: 'd 2.00% beyond t 0.90%, skew -0.46', d: 0.019966592340788614, t: 0.009000000000000001, amountInRaw: '42134839503614000000000', expectedOutRaw: '42889737846000000000', minOutRaw: '42675289156770000000', blocked: ['opposite_side_gap', 'min_trade_gap', 'volume_share'] },
  { outcome: 'wait', ref: 0.0010045139552311189, mid: 0.00102, state: 'calm', action: 'wait', reason: 'inside_band', d: 0.015416455578576967, t: 0.009000000000000001, amountInRaw: '0', expectedOutRaw: '0', minOutRaw: '0', blocked: [] },
];
// M5 (final review): thin or gapped history is unknown, never calm. v1.0 decides as stage 1 did,
// except on the cold start's first ticks (under 3 prices: a wait, state unknown, before stage 1's
// first wait) and after buyBlockWait's 11 min jump (a gap over half the 15 min window: its wait is
// unknown, not calm). So these are stage 1's decisions with those two unknown waits.
const unknownWait = (d) => ({ ...d, state: 'unknown', reason: 'state_unknown' });
const V1_DECISIONS = [unknownWait(STAGE1_DECISIONS[0]), ...STAGE1_DECISIONS.slice(0, 3), unknownWait(STAGE1_DECISIONS[3])];
const V1_RULES_STATES = ['unknown', 'unknown', 'calm', 'calm', 'calm', 'unknown'];
const STAGE1_TRADE = { side: 'buy', status: 'filled', amountInRaw: '41587718427161654000', tokenRaw: '42134839503614000000000', quoteRaw: '41587718427161654000' };
const STAGE1_REFS = [0.001, 0.001, 0.001, 0.0009999711466536344, 0.0010000327536798385, 0.0010045139552311189];

const decisionView = (d) => ({
  outcome: d.outcome, ref: d.ref, mid: d.mid, state: d.effective.state, action: d.proposal.action, reason: d.proposal.reason, d: d.proposal.d, t: d.proposal.t,
  amountInRaw: d.proposal.amountInRaw, expectedOutRaw: d.proposal.expectedOutRaw, minOutRaw: d.proposal.minOutRaw, blocked: d.checks.filter((c) => !c.ok).map((c) => c.code),
});
const tradeView = (t) => ({ side: t.side, status: t.status, amountInRaw: t.amountInRaw, tokenRaw: t.tokenRaw, quoteRaw: t.quoteRaw });

// A learned version: the baseline with `changes` ({ name: value }), stored through insertCandidate
// and made active the way Task 4's strategy_activate leaves it (this task has no commands). → its id.
async function activate(a, changes) {
  await ensureBaseline(db, a.config);
  const base = baselineParams(a.config);
  let params = base;
  for (const [name, value] of Object.entries(changes)) params = withParam(params, name, value);
  const v = await insertCandidate(db, {
    config: a.config, params, parentId: 'v1.0', changes: Object.entries(changes).map(([param, to]) => ({ param, from: getParam(base, param), to })),
  });
  await setVersionStatus(db, v._id, 'active');
  await patchState(db, { 'strategy.activeId': v._id });
  return v._id;
}

// A version document written past insertCandidate's validation (as a corrupt or hand-edited one
// would be), made active.
async function activateRaw(a, id, seq, params) {
  const at = new Date(a.clock.now());
  await db.collection('strategies').insertOne({
    _id: id, seq, label: id, parentId: 'v1.0', source: 'learned', params, changes: [], cycleId: null,
    status: 'active', statusAt: at, createdAt: at, activatedAt: at, retiredAt: null,
    evidence: { replay: null, stress: null, own: null, shadow: null }, explanation: null, reason: null,
  });
  await patchState(db, { 'strategy.activeId': id });
}

const refusals = async () => (await db.collection('events').find({ type: 'status' }).toArray()).filter((e) => e.data.reason === 'strategy_invalid');
const refusedLogs = (a) => a.log.lines.filter((l) => l.level === 'error' && /^strategy v1\.\d+ refused/.test(l.message));

test('the baseline v1.0 reproduces stage 1\'s decisions exactly, and every decision and trade carries its versionId', async () => {
  const a = await agentFor();
  await buyBlockWait(a);

  const decisions = await db.collection('decisions').find().sort({ id: 1 }).toArray();
  assert.deepEqual(decisions.map(decisionView), V1_DECISIONS);
  const trades = await db.collection('trades').find().sort({ id: 1 }).toArray();
  assert.deepEqual(trades.map(tradeView), [STAGE1_TRADE]);
  const snapshots = await db.collection('snapshots').find().sort({ at: 1 }).toArray();
  assert.deepEqual(snapshots.map((s) => s.ref), STAGE1_REFS);
  assert.deepEqual(snapshots.map((s) => s.rulesState), V1_RULES_STATES);

  for (const d of decisions) assert.equal(d.versionId, 'v1.0', `decision #${d.id}`);
  assert.equal(trades[0].versionId, 'v1.0');
  const v1 = await getVersion(db, 'v1.0');
  assert.deepEqual([v1.source, v1.status], ['baseline', 'active']);
  assert.deepEqual(v1.params, baselineParams(a.config));
  assert.deepEqual(a.agent.strategyView(), { activeId: 'v1.0', shadowId: null, probation: null });
  assert.equal((await refusals()).length, 0);
});

test('a stage 1 state document gains its strategy pointers at init, and v1.0 is written', async () => {
  const a = await agentFor();
  await db.collection('state').updateOne({ _id: 'agent' }, { $unset: { strategy: '', 'switches.learning': '' } });
  await lock(a);
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.deepEqual(state.strategy, { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null });
  assert.deepEqual(await db.collection('strategies').find().map((v) => [v._id, v.status]).toArray(), [['v1.0', 'active']]);
  assert.equal((await db.collection('decisions').findOne()).versionId, 'v1.0');
});

test('a learned version with a higher edgeBps waits on the dip that the baseline buys', async () => {
  const a = await agentFor();
  const id = await activate(a, { edgeBps: 200 });
  await dipAndTick(a);
  await a.agent.tick();

  assert.equal(await db.collection('trades').countDocuments(), 0);
  const dip = await db.collection('snapshots').find().sort({ at: -1 }).limit(1).next();
  assert.equal(dip.d, STAGE1_DECISIONS[1].d, 'the same 1.5% dip as the baseline\'s buy');
  // One wait, written once the rules read calm (after the cold start's unknown one, M5) and not
  // again while it stays the same.
  const decisions = await db.collection('decisions').find().toArray();
  assert.deepEqual(decisions.map((d) => [d.versionId, d.outcome, d.proposal.reason]), [[id, 'wait', 'state_unknown'], [id, 'wait', 'inside_band']]);
  assert.ok(Math.abs(decisions[1].proposal.t - 0.024) < 1e-12, `t ${decisions[1].proposal.t}: the 0.4% fee floor plus 200 bps`);
  assert.deepEqual(a.agent.strategyView(), { activeId: id, shadowId: null, probation: null });
});

test('sizeScale 0.5 halves the trade the baseline makes on the same dip', async () => {
  const a = await agentFor();
  const id = await activate(a, { sizeScale: 0.5 });
  await dipAndTick(a);
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.equal(t.versionId, id);
  assert.equal(t.side, 'buy');
  assert.equal(t.amountInRaw, '20793859213580827000', 'half of stage 1\'s 41587718427161654000');
  const d = await db.collection('decisions').findOne({ id: t.decisionId });
  assert.deepEqual([d.versionId, d.outcome], [id, 'paper_filled']);
});

test('the reference half-life and the classifier thresholds come from the active version', async () => {
  const a = await agentFor();
  const id = await activate(a, { refHalflifeMin: 5, trendPct: 3 });
  await dipAndTick(a);
  a.world.setMid(0.00096); // 4% under the start: past a 3% trend, inside stage 1's 10%
  await a.agent.tick();

  const snapshots = await db.collection('snapshots').find().sort({ at: 1 }).toArray();
  let ref = null;
  for (const s of snapshots) {
    ref = updateRef(ref, s.mid, s.blockTime, 5);
    assert.equal(s.ref, ref.value, `snapshot at ${s.blockTime}: a 5 min half-life`);
  }
  const stage1Ref = updateRef({ value: 0.001, blockTime: snapshots[2].blockTime }, snapshots[3].mid, snapshots[3].blockTime, 30).value;
  assert.notEqual(snapshots[3].ref, stage1Ref, 'not the environment\'s 30 min');
  assert.equal(snapshots[3].rulesState, 'trending_down');

  const last = await db.collection('decisions').find().sort({ id: -1 }).limit(1).next();
  assert.deepEqual([last.versionId, last.effective.state, last.proposal.reason], [id, 'trending_down', 'buys_off']);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('a side the active version switches on trades: the state risk check reads the version\'s table', async () => {
  const a = await agentFor();
  const id = await activate(a, { trendPct: 3, 'states.trending_down.allowBuys': true });
  await dipAndTick(a);
  a.world.setMid(0.00096);
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.ok(t, 'stage 1\'s table would block a trending_down buy');
  const d = await db.collection('decisions').findOne({ id: t.decisionId });
  assert.deepEqual([d.versionId, d.outcome, d.effective.state, t.side], [id, 'paper_filled', 'trending_down', 'buy']);
  assert.deepEqual(d.checks.find((c) => c.code === 'state'), { ok: true, code: 'state', detail: 'trending_down' });
});

test('an invalid active version is refused once, logged and announced, and the agent keeps trading on the last good version', async () => {
  const a = await agentFor();
  const good = await activate(a, { edgeBps: 200 });
  await dipAndTick(a); // three ticks on the good version
  const base = baselineParams(a.config);
  // 5 bps is under the 10 bps floor: run, it would buy this dip, as the 50 bps baseline would.
  await activateRaw(a, 'v1.98', 98, { ...base, edgeBps: 5 });
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal(await db.collection('trades').countDocuments(), 0, 'still on 200 bps: the dip waits');
  assert.equal((await refusals()).length, 1, 'once, not every tick');
  assert.equal(refusedLogs(a).length, 1);
  assert.match(refusedLogs(a)[0].message, /^strategy v1\.98 refused: .*edgeBps.*; staying on v1\.\d+$/);
  assert.deepEqual(a.agent.strategyView(), { activeId: good, shadowId: null, probation: null });

  // A risk limit and a manipulated row are not parameters: refused as well.
  await activateRaw(a, 'v1.99', 99, { ...base, maxTradePct: 50, states: { ...base.states, manipulated: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true } } });
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await refusals()).length, 2);
  assert.match(refusedLogs(a)[1].message, /^strategy v1\.99 refused: .*maxTradePct.*states\.manipulated/);
  assert.equal(await db.collection('trades').countDocuments(), 0);
  for (const d of await db.collection('decisions').find().toArray()) assert.equal(d.versionId, good);
  assert.equal((await getState(db, a.config)).strategy.activeId, 'v1.99', 'the agent refuses it; it does not rewrite state.strategy');
});

test('an invalid active version before any good one: the agent runs the baseline built from the environment, as v1.0', async () => {
  const a = await agentFor();
  await ensureBaseline(db, a.config);
  await activateRaw(a, 'v1.98', 98, { ...baselineParams(a.config), edgeBps: 5 });
  await dipAndTick(a);
  await a.agent.tick();
  const t = await db.collection('trades').findOne();
  assert.deepEqual(tradeView(t), STAGE1_TRADE, 'the baseline\'s buy, not the larger one 5 bps would make');
  assert.equal(t.versionId, 'v1.0');
  assert.equal((await refusals()).length, 1);
  assert.equal(a.agent.strategyView().activeId, 'v1.0');
});

test('the version is read again when activeId changes: v1.0, then a wider edge, then v1.0 again', async () => {
  const a = await agentFor();
  await dipAndTick(a); // three ticks on v1.0, then the dip
  assert.equal(a.agent.strategyView().activeId, 'v1.0');
  const wide = await activate(a, { edgeBps: 200 });
  await a.agent.tick();
  assert.equal(a.agent.strategyView().activeId, wide);
  assert.equal(await db.collection('trades').countDocuments(), 0);
  const waits = await db.collection('decisions').find({ versionId: wide }).toArray();
  assert.equal(waits.length, 1, 'a wait under another version is written, though v1.0 wrote the same wait 15 s ago');
  assert.ok(Math.abs(waits[0].proposal.t - 0.024) < 1e-12);

  await patchState(db, { 'strategy.activeId': 'v1.0' });
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal(a.agent.strategyView().activeId, 'v1.0');
  const t = await db.collection('trades').findOne();
  assert.deepEqual([t.side, t.status, t.versionId], ['buy', 'filled', 'v1.0']);
});

test('Claude\'s input shows the active version\'s engine settings, not the environment\'s', async () => {
  const client = fakeAnthropic([okReply()]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key' }, anthropicClient: client });
  await activate(a, { edgeBps: 120, targetTokenPct: 40, refHalflifeMin: 60 });
  await lock(a);
  await a.agent.tick();
  await waitForIntel(db);
  const { engine } = (await db.collection('intel').findOne()).input.summary;
  assert.deepEqual([engine.edgeBps, engine.targetTokenPct, engine.refHalflifeMin], [120, 40, 60]);
  assert.equal(engine.slippageBps, a.config.engine.slippageBps, 'the rest is config.engine as before');
});

test('an unknown active id is refused once with a strategy_invalid status event, and the agent stays on v1.0', async () => {
  const a = await agentFor();
  await ensureBaseline(db, a.config);
  await patchState(db, { 'strategy.activeId': 'v9.9' });
  await lock(a);
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  assert.equal((await refusals()).length, 1, 'once, not every tick');
  assert.equal(a.log.lines.filter((l) => l.level === 'error' && /^strategy v9\.9 refused: no such version; staying on v1\.0$/.test(l.message)).length, 1);
  assert.equal(a.agent.strategyView().activeId, 'v1.0');
  assert.equal((await getState(db, a.config)).strategy.activeId, 'v9.9', 'the agent refuses it; it does not rewrite state.strategy');
  for (const d of await db.collection('decisions').find().toArray()) assert.equal(d.versionId, 'v1.0');
});

test('strategyView before the first tick has no active id', async () => {
  const a = await agentFor();
  assert.deepEqual(a.agent.strategyView(), { activeId: null, shadowId: null, probation: null });
});

test('with v1.0 active, the input engine of Claude is config.engine', async () => {
  const client = fakeAnthropic([okReply()]);
  const a = await agentFor({ env: { ANTHROPIC_API_KEY: 'test-key' }, anthropicClient: client });
  await lock(a);
  await a.agent.tick();
  await waitForIntel(db);
  const { engine } = (await db.collection('intel').findOne()).input.summary;
  assert.deepEqual(engine, a.config.engine);
});

// The realistic cut-short activation: the state names v1.1 but its document is still `proposed`,
// and v1.0's still `active`.
test('at start an activation cut short is finished: the version of the active id becomes active, the other retired with no reason, both logged', async () => {
  const a = await agentFor();
  await ensureBaseline(db, a.config);
  const v = await insertCandidate(db, { config: a.config, params: withParam(baselineParams(a.config), 'edgeBps', 60), parentId: 'v1.0', cycleId: null, changes: [] });
  await setVersionStatus(db, v._id, 'proposed');
  await patchState(db, { 'strategy.activeId': v._id });
  assert.deepEqual([(await getVersion(db, v._id)).activatedAt, (await getVersion(db, 'v1.0')).status], [null, 'active']);
  await lock(a);
  await a.agent.tick();
  const [now, old] = [await getVersion(db, v._id), await getVersion(db, 'v1.0')];
  assert.deepEqual([now.status, old.status, old.reason], ['active', 'retired', null]);
  assert.ok(now.activatedAt instanceof Date);
  const warned = a.log.lines.filter((l) => l.level === 'warn' && /^version /.test(l.message)).map((l) => l.message);
  assert.deepEqual(warned.sort(), [
    `version ${v._id}: proposed -> active at start (state.strategy.activeId is ${v._id})`,
    `version v1.0: active -> retired at start (state.strategy.activeId is ${v._id})`,
  ].sort());
  assert.equal(a.agent.strategyView().activeId, v._id);
});

// The start's warnings about the stored v1.0 (spec 3.1; ruling added during Task 3).
const baselineWarnings = (a) => a.log.lines.filter((l) => l.level === 'warn' && /baseline v1\.0/.test(l.message)).map((l) => l.message);

test('a stage 1 value outside its built-in range widens that range with one warning per start, and v1.0 runs as it stands', async () => {
  const a = await agentFor({ env: { EDGE_BPS: '5', TREND_PCT: '40' } });
  await lock(a);
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  assert.deepEqual(baselineWarnings(a), [
    'strategy baseline v1.0: edgeBps 5 is outside its built-in range 10 to 300; the range is widened to include it',
    'strategy baseline v1.0: trendPct 40 is outside its built-in range 3 to 30; the range is widened to include it',
  ], 'once each over two ticks; the in-range params are not named');
  assert.deepEqual([(await getVersion(db, 'v1.0')).params.edgeBps, a.agent.strategyView().activeId], [5, 'v1.0']);
  assert.equal((await refusals()).length, 0);
});

test('a LEARN_RANGE_* narrowed to exclude v1.0 is widened back with one warning, and v1.0 still validates', async () => {
  const a = await agentFor({ env: { LEARN_RANGE_EDGE_BPS: '60,100' } }); // v1.0's edgeBps is 50
  await lock(a);
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  assert.deepEqual(baselineWarnings(a), [
    'strategy baseline v1.0: edgeBps 50 is outside LEARN_RANGE_EDGE_BPS 60,100; the range is widened to include it',
  ]);
  assert.equal(a.agent.strategyView().activeId, 'v1.0');
  assert.equal((await refusals()).length, 0);
});

test('a v1.0 seeded outside the built-in range stays valid under a later environment: its params run, nothing is refused', async () => {
  const a = await agentFor(); // this start's environment: EDGE_BPS 50
  await ensureBaseline(db, liveConfig({ EDGE_BPS: '5' })); // v1.0, as an earlier start at 5 bps seeded it
  await dipAndTick(a);
  await a.agent.tick();

  assert.equal((await refusals()).length, 0);
  assert.equal(refusedLogs(a).length, 0);
  assert.equal(a.agent.strategyView().activeId, 'v1.0');
  const decisions = await db.collection('decisions').find().sort({ id: 1 }).toArray();
  // The cold start's unknown wait (M5), then the calm one and the buy.
  assert.deepEqual(decisions.map((d) => [d.versionId, d.outcome]), [['v1.0', 'wait'], ['v1.0', 'wait'], ['v1.0', 'paper_filled']]);
  for (const d of decisions) assert.ok(Math.abs(d.proposal.t - 0.0045) < 1e-12, `t ${d.proposal.t}: the 0.4% fee floor plus v1.0's 5 bps, not the environment's 50`);
  assert.deepEqual(baselineWarnings(a), [
    'strategy baseline v1.0: edgeBps 5 is outside its built-in range 10 to 300; the range is widened to include it',
    'EDGE_BPS is 50, but the stored baseline v1.0 has edgeBps 5: v1.0\'s value is in force (the environment seeds v1.0 once, at the first start)',
  ]);
});

test('a stage 1 env value changed after v1.0 was seeded: v1.0\'s value stays in force, with one warning per changed value', async () => {
  await ensureBaseline(db, liveConfig()); // the first start: EDGE_BPS 50, TREND_PCT 10
  const a = await agentFor({ env: { EDGE_BPS: '80', TREND_PCT: '20' } });
  await buyBlockWait(a);

  const decisions = await db.collection('decisions').find().sort({ id: 1 }).toArray();
  assert.deepEqual(decisions.map(decisionView), V1_DECISIONS, 'stage 1\'s decisions (with M5\'s unknown waits) at v1.0\'s 50 bps, not the environment\'s 80');
  for (const d of decisions) assert.equal(d.versionId, 'v1.0', `decision #${d.id}`);
  assert.deepEqual(baselineWarnings(a), [
    'EDGE_BPS is 80, but the stored baseline v1.0 has edgeBps 50: v1.0\'s value is in force (the environment seeds v1.0 once, at the first start)',
    'TREND_PCT is 20, but the stored baseline v1.0 has trendPct 10: v1.0\'s value is in force (the environment seeds v1.0 once, at the first start)',
  ]);
  assert.equal((await refusals()).length, 0);
  assert.equal((await getVersion(db, 'v1.0')).params.edgeBps, 50, 'v1.0 is never rewritten');
});

// Final-review item 8: a partly written applyRollback (state first, then the versions) can leave the
// version documents disagreeing with state.strategy.activeId. Stage 2 parked item 2: an extra
// `active` activated after the active id's version is the one a cut-short rollback demoted.
test('at start the version documents are reconciled with state.strategy.activeId: one active, a later-activated extra rolled_back, any other retired, each change logged', async () => {
  const a = await agentFor();
  const v1 = await ensureBaseline(db, a.config);
  const base = baselineParams(a.config);
  const add = async (edgeBps, status, atMs) => {
    const params = withParam(base, 'edgeBps', edgeBps);
    const v = await insertCandidate(db, { config: a.config, params, parentId: 'v1.0', cycleId: null, changes: [] });
    await setVersionStatus(db, v._id, status, { at: new Date(atMs) });
    return v._id;
  };
  // v1.1 and v1.2 both "active" in their documents, v1.0 "retired"; the state says v1.0. v1.1 was
  // activated before v1.0 was, v1.2 after.
  const v10At = v1.activatedAt.getTime();
  const v11 = await add(60, 'active', v10At - 3_600_000);
  const v12 = await add(70, 'active', v10At + 3_600_000);
  await setVersionStatus(db, 'v1.0', 'retired', { at: new Date(v10At + 7_200_000) });
  await lock(a);
  await a.agent.tick();
  const status = async (id) => (await getVersion(db, id)).status;
  assert.deepEqual([await status('v1.0'), await status(v11), await status(v12)], ['active', 'retired', 'rolled_back']);
  assert.equal((await getVersion(db, v11)).reason, null);
  assert.equal((await getVersion(db, v12)).reason, 'reconciled at start: a rollback to v1.0 was cut short');
  const warned = a.log.lines.filter((l) => l.level === 'warn' && /^version /.test(l.message)).map((l) => l.message);
  assert.deepEqual(warned.sort(), [
    `version ${v11}: active -> retired at start (state.strategy.activeId is v1.0)`,
    `version ${v12}: active -> rolled_back at start (state.strategy.activeId is v1.0: a rollback to v1.0 was cut short)`,
    'version v1.0: retired -> active at start (state.strategy.activeId is v1.0)',
  ].sort());
  assert.equal((await db.collection('decisions').findOne()).versionId, 'v1.0');

  // A second start finds nothing to change.
  const b = await agentFor();
  await lock(b);
  await b.agent.tick();
  assert.deepEqual(b.log.lines.filter((l) => /^version /.test(l.message)), []);
});

// Stage 2 parked item 2: reconcile used to mark the version a cut-short rollback demoted `retired`,
// with the newest retiredAt, so an operator rollback with no toId then resolved to the very version
// that breached.
test('after the agent\'s own rollback was cut short, a rollback with no toId never resolves to the version it demoted', async () => {
  const a = await agentFor();
  await ensureBaseline(db, a.config);
  const ago = (hours) => new Date(a.clock.now() - hours * 3_600_000); // the agent's clock
  const base = baselineParams(a.config);
  const add = async (edgeBps, parentId) => (await insertCandidate(db, { config: a.config, params: withParam(base, 'edgeBps', edgeBps), parentId, cycleId: null, changes: [] }))._id;
  const v11 = await add(60, 'v1.0');
  const v12 = await add(70, v11);
  // v1.0, then v1.1, then v1.2 on probation; the agent's rollback to v1.1 wrote the state and died.
  await setVersionStatus(db, v11, 'active', { at: ago(2) });
  await setVersionStatus(db, 'v1.0', 'retired', { at: ago(2) });
  await setVersionStatus(db, v12, 'active', { at: ago(1) });
  await setVersionStatus(db, v11, 'retired', { at: ago(1) });
  await patchState(db, { strategy: { activeId: v11, shadowId: null, shadowStartedAt: null, probation: null } });
  await lock(a);
  await a.agent.tick();
  assert.deepEqual([(await getVersion(db, v12)).status, (await getVersion(db, v12)).reason], ['rolled_back', `reconciled at start: a rollback to ${v11} was cut short`]);
  assert.deepEqual([(await getVersion(db, v11)).status, (await getVersion(db, 'v1.0')).status], ['active', 'retired']);

  // The server's resolution and the agent's agree: the version retired last is v1.0.
  const state = await getState(db, a.config);
  assert.equal(rollbackTargetOf(strategyStateOf(state), await versionsWithStatus(db, ['retired'])), 'v1.0');
  await insertCommand(db, { type: 'strategy_rollback', body: {}, by: 'ab12cd34' });
  a.clock.advance(5000);
  await a.agent.tick();
  const cmd = await db.collection('commands').findOne({ type: 'strategy_rollback' });
  assert.equal(cmd.status, 'applied');
  assert.deepEqual(cmd.result.versions, [{ id: v11, from: 'active', to: 'rolled_back' }, { id: 'v1.0', from: 'retired', to: 'active' }]);
  assert.equal(strategyStateOf(await getState(db, a.config)).activeId, 'v1.0');
  assert.equal((await getVersion(db, v12)).status, 'rolled_back', 'the breaching version is never active again');
});

// Stage 2 parked item 4: the learner predicts the agent's refusals with the ranges the agent writes.
test('init writes the agent\'s ranges to state.learnRanges, and writes them again at every start', async () => {
  const a = await agentFor({ env: { LEARN_RANGE_EDGE_BPS: '20,70' } });
  await lock(a);
  await a.agent.tick();
  let state = await getState(db, a.config);
  assert.deepEqual(state.learnRanges, learnRangesOf(await baselineRanges(db, a.config)));
  assert.deepEqual(state.learnRanges.edgeBps, [20, 70]);
  assert.deepEqual(await agentRanges(db, liveConfig(), state), await baselineRanges(db, a.config), 'a learner with a wider environment reads the agent\'s');

  // The next start, under the full built-in range, writes its own.
  await patchState(db, { learnRanges: 'stale' });
  const b = await agentFor();
  await lock(b);
  await b.agent.tick();
  state = await getState(db, b.config);
  assert.deepEqual(state.learnRanges, learnRangesOf(await baselineRanges(db, b.config)));
  assert.deepEqual(state.learnRanges.edgeBps, [10, 300]);
});

test('a stored v1.0 that fails validation refuses the start: there is no good version to run', async () => {
  const a = await agentFor();
  await ensureBaseline(db, a.config);
  await db.collection('strategies').updateOne({ _id: 'v1.0' }, { $set: { 'params.edgeBps': 'fifty' } });
  await lock(a);
  await assert.rejects(a.agent.tick(), /the stored baseline v1\.0 is invalid: edgeBps: must be a finite number/);
  assert.equal(await db.collection('decisions').countDocuments(), 0);
  assert.equal(await db.collection('snapshots').countDocuments(), 0);
});
