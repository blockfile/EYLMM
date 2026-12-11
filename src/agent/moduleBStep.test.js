'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createModuleBStep } = require('./moduleBStep');
const { getState, patchState } = require('../db/state');
const { insertSwaps } = require('../db/swaps');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');

// Module B's step (Module B plan, Task 7; V2.0 7.5, 8.2, 8.9, 14.1, 16.6), on a real database.
const ENV = { STRATEGY_MODE: 'candle', B_MODES: 'true', B_MODE_HOLD_MIN: '1', CANDLE_MIN_FLOW_QUOTE: '0.5' };
const T0 = 1_800_000_000; // a :00 bucket start: the agent's first read with B_MODES=true
const US = '0x00000000000000000000000000000000000000d4';
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const CALM = Object.freeze({
  state: 'calm', source: 'rules', reasons: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: null,
});
// The market step's answer at chain time `sec`: a read, a tape of 31 one-minute points at `mid` (or
// the `points` given) with the given swaps, and a valuation.
const mAt = (sec, { complete = true, swaps = [], mid = 0.001, buyFee = 2000, effective = CALM, tokenValueShare = 0.5, points = null } = {}) => ({
  read: { blockNumber: sec, blockTime: sec, mid, totalFee: 2000, buyFee, earlyBuyFeeUntil: 0 },
  tape: { points: points || Array.from({ length: 31 }, (_, k) => ({ blockTime: sec - (30 - k) * 60, mid })), swaps, complete },
  val: { capitalQuote: 1000, tokenValueShare },
  effective,
});

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// The step as one agent process builds it. at(sec): a tick at chain time `sec`, the server clock
// with it; none(nowMs): a tick whose read failed.
async function stepper(env = ENV) {
  const config = liveConfig(env);
  const log = quietLog();
  const step = createModuleBStep({ db, config, log, tradingAddress: US, excluded: [] });
  const at = async (sec, opts = {}) => step({ state: await getState(db, config), nowMs: sec * 1000, m: mAt(sec, opts) });
  const none = async (nowMs) => step({ state: await getState(db, config), nowMs, m: null });
  return { config, log, step, at, none };
}
const statuses = async () => (await db.collection('events').find({ type: 'status' }).sort({ seq: 1 }).toArray()).map((e) => e.data.reason);
const stored = async () => (await db.collection('state').findOne({ _id: 'agent' })).moduleB;
const plain = (b) => ({ ...b, causes: [...b.causes] });

test('B_MODES off: no moduleB; nothing stored, logged or sent', async () => {
  const { config, log, step } = await stepper({ STRATEGY_MODE: 'candle' });
  const state = await getState(db, config);
  const out = await step({ state, nowMs: T0 * 1000, m: mAt(T0) });
  assert.equal(out.moduleB, null);
  assert.equal(out.state, state);
  assert.equal(await stored(), undefined);
  assert.deepEqual([await statuses(), log.lines], [[], []]);
});

test('a fresh start: RISK (restart) until the 30-minute window is covered, B_MODE_HOLD_MIN more, then WARMUP; a pool with no swap reads LOW under it, so no trade', async () => {
  const { at, log } = await stepper();
  const first = (await at(T0)).moduleB;
  assert.deepEqual(plain(first), { mode: 'risk', group: 'stop', causes: ['restart'], buyFactor: 0, sellFactor: 0, tradeFromSec: null });
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.causes));
  assert.deepEqual((await at(T0 + 30 * 60)).moduleB.causes, ['restart'], 'the window [T0, T0 + 30 min) starts before the first read');
  assert.deepEqual(plain((await at(T0 + 31 * 60)).moduleB), { mode: 'risk', group: 'stop', causes: [], buyFactor: 0, sellFactor: 0, tradeFromSec: null }, 'covered: the hold');
  const warm = (await at(T0 + 32 * 60)).moduleB;
  assert.deepEqual(plain(warm), { mode: 'warmup', group: null, causes: [], buyFactor: 0, sellFactor: 0, tradeFromSec: T0 + 32 * 60 }, 'LOW under WARMUP: no buys by the owner\'s default, no sells under the heavy edge');
  const doc = await stored();
  assert.deepEqual([doc.coveredFrom, doc.mode, doc.since, doc.tradeFromSec], [T0 + 1, 'warmup', new Date((T0 + 32 * 60) * 1000), T0 + 32 * 60]);
  assert.deepEqual(doc.market, { mode: 'warmup', minute: T0 / 60 + 31, episode: null, below: 'low' });
  assert.deepEqual(doc.baseline, { ready: false, samples: 0, median: null, mad: null, base: 1, bucketEnd: T0 + 1800 });
  assert.deepEqual(doc.inputs, { at: T0 + 32 * 60, v30: 0, ns30: 0, i30: null, n30: 0, sellers30: 0, runs30: 0, hi30: 0.001, p: 0.001 });
  assert.deepEqual(await statuses(), ['module_b', 'module_b']);
  assert.deepEqual(log.lines.map((l) => l.message), ['module B: start -> risk (stop: restart)', 'module B: risk -> warmup']);
});

test('a restart is RISK (restart) again until the window is covered from the stored first read; then the hold (V2.0 8.9 rule 5)', async () => {
  const one = await stepper();
  for (const k of [0, 31, 32]) await one.at(T0 + k * 60);
  const two = await stepper(); // a new process on the same database
  assert.deepEqual((await two.at(T0 + 40 * 60, { complete: false })).moduleB.causes, ['restart']);
  const held = (await two.at(T0 + 40 * 60 + 5)).moduleB;
  assert.deepEqual([held.mode, held.causes], ['risk', []]);
  assert.equal((await stored()).coveredFrom, T0 + 1);
  const back = (await two.at(T0 + 41 * 60 + 5)).moduleB;
  assert.deepEqual([back.mode, back.tradeFromSec], ['warmup', T0 + 42 * 60]);
  assert.equal(two.log.lines[0].message, 'module B: start (stopped in warmup) -> risk (stop: restart)');
});

test('a restart after a downtime with no reads of its own: the refilled swaps\' prices make the candles, so a sell-off in it is SELL-OFF after the hold (V2.0 7.2, 8.9 rule 5)', async () => {
  const one = await stepper();
  for (const k of [0, 31, 32]) await one.at(T0 + k * 60);
  // Down from T0 + 32 min. The ingest refills six sells of 1 from four wallets, every other minute
  // from T0 + 41 min, each 1% lower. The agent's own reads stop at T0 + 32 min.
  const C3 = '0x00000000000000000000000000000000000000c3';
  const C4 = '0x00000000000000000000000000000000000000c4';
  const sellers = [A, B, C3, C4];
  const swaps = Array.from({ length: 6 }, (_, j) => {
    const blockTime = T0 + (41 + 2 * j) * 60 + 10;
    return {
      txHash: `0x${(j + 1).toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber: blockTime, blockTime, trader: sellers[j % 4], side: 'sell', quote: 1, ours: false,
      priceAfter: 0.001 * 0.99 ** (j + 1),
    };
  });
  const mid = swaps[5].priceAfter;
  const old = Array.from({ length: 33 }, (_, k) => ({ blockTime: T0 + k * 60, mid: 0.001 }));
  const two = await stepper(); // a new process on the same database
  const tick = (sec) => two.at(sec, { swaps, mid, points: [...old, { blockTime: sec, mid }] });
  assert.deepEqual((await tick(T0 + 70 * 60)).moduleB.causes, ['restart']);
  const held = (await tick(T0 + 70 * 60 + 5)).moduleB;
  assert.deepEqual([held.mode, held.causes], ['risk', []]);
  const doc = await stored();
  assert.deepEqual([doc.inputs.runs30, doc.inputs.sellers30, doc.inputs.ns30], [6, 4, 6], 'S1: 6 x base 1 from 4 sellers in 6 red runs');
  assert.equal(doc.market.mode, 'sell_off');
  const after = (await tick(T0 + 71 * 60 + 5)).moduleB;
  assert.deepEqual([after.mode, after.buyFactor, after.sellFactor], ['sell_off', 0, 0]);
});

test('a restart during SELL-OFF keeps its episode low: SELL-OFF until that low is 30 minutes old (14.1)', async () => {
  const { config } = await stepper();
  await getState(db, config);
  await patchState(db, {
    moduleB: {
      coveredFrom: T0 + 1, mode: 'sell_off', since: new Date((T0 + 90 * 60) * 1000), group: null, causes: [], tradeFromSec: null,
      market: { mode: 'sell_off', minute: T0 / 60 + 104, episode: { startSec: T0 + 90 * 60, low: 0.0009, lowSec: T0 + 100 * 60, lastMinute: T0 / 60 + 104 } },
      baseline: null, inputs: null,
    },
  });
  const { at } = await stepper();
  const seen = new Map();
  for (let k = 106; k <= 131; k += 1) seen.set(k, (await at(T0 + k * 60, { mid: 0.00095 })).moduleB.mode);
  assert.deepEqual([seen.get(106), seen.get(107)], ['risk', 'risk'], 'the restart, then the hold');
  for (let k = 108; k <= 129; k += 1) assert.equal(seen.get(k), 'sell_off', `minute ${k}`);
  assert.equal(seen.get(130), 'warmup', 'read at T0 + 130 min: the low of T0 + 100 min is 30 minutes old');
  assert.equal((await stored()).tradeFromSec, T0 + 130 * 60);
});

test('the causes: anti-snipe, the market state, Claude\'s pause, a pause, the daily loss, swaps or reads behind; a kill is EMERGENCY', async () => {
  const { at, none } = await stepper();
  for (const k of [0, 31, 32, 33]) await at(T0 + k * 60);
  const t = T0 + 33 * 60;
  const causesAt = async (sec, opts) => [...(await at(sec, opts)).moduleB.causes];
  assert.deepEqual(await causesAt(t + 5, { buyFee: 50000 }), ['anti_snipe'], 'the buy fee above the pool fee');
  assert.deepEqual(await causesAt(t + 10, { effective: { ...CALM, state: 'unknown' } }), ['state_unknown']);
  assert.deepEqual(await causesAt(t + 15, { effective: { ...CALM, state: 'manipulated' } }), ['state_manipulated']);
  assert.deepEqual(await causesAt(t + 20, { effective: { ...CALM, suggest: { ...CALM.suggest, pause_minutes: 10 } } }), ['claude_pause']);
  await patchState(db, { 'pauses.claude': { reason: 'claude', at: new Date(t * 1000), until: new Date((t + 600) * 1000) } });
  assert.deepEqual(await causesAt(t + 25), ['claude_pause']);
  await patchState(db, { 'pauses.claude': null, 'pauses.operator': { reason: 'test', at: new Date(t * 1000), until: null } });
  assert.deepEqual(await causesAt(t + 30), ['paused']);
  await patchState(db, { 'pauses.operator': null, 'pauses.daily_loss': { reason: 'loss', at: new Date(t * 1000), until: new Date((t + 86400) * 1000) } });
  const daily = (await at(t + 35)).moduleB;
  assert.deepEqual([daily.mode, daily.group, daily.causes, daily.sellFactor], ['risk', 'stop', ['paused', 'daily_loss'], 0], 'Stop wins');
  await patchState(db, { 'pauses.daily_loss': null });
  // V2.0 7.5: RISK once the stored swaps or the reads are more than STALE_RISK_SEC behind.
  const u0 = t + 60;
  for (let u = u0; u <= u0 + 300; u += 30) assert.deepEqual(await causesAt(u, { complete: false }), [], `${u - u0} s behind`);
  assert.deepEqual(await causesAt(u0 + 301, { complete: false }), ['swaps_behind']);
  await patchState(db, { lastGoodReadAt: new Date((u0 + 301) * 1000) });
  assert.deepEqual((await none((u0 + 601) * 1000)).moduleB.causes, ['swaps_behind'], 'no read: the last good one is 300 s old');
  assert.deepEqual((await none((u0 + 602) * 1000)).moduleB.causes, ['stale_data', 'swaps_behind']);
  assert.deepEqual(await causesAt(u0 + 603), [], 'whole again');
  await patchState(db, { kill: { reason: 'test', at: new Date(t * 1000), by: 'operator' } });
  const killed = (await at(u0 + 610)).moduleB;
  assert.deepEqual([killed.mode, killed.group, killed.buyFactor, killed.sellFactor], ['emergency', null, 0, 0]);
});

// Final review, Important 1: the documented recovery path. A kill beside an operator's pause, then
// one confirmed resume, which clears both in the same write (commands.js 'resume'). B_MODE_HOLD_MIN 1.
const { planCommand, CONFIRM_KILL } = require('./commands');

test('a kill and a pause cleared by one confirmed resume: RISK for B_MODE_HOLD_MIN from the resume, then the market\'s mode (V2.0 8.9 rule 1)', async () => {
  const { config, at, log } = await stepper();
  for (const k of [0, 31, 32, 33]) await at(T0 + k * 60);
  const t = T0 + 33 * 60;
  const apply = async (type, body, sec) => {
    const plan = planCommand({ type, body, by: 'ab12cd34' }, { state: await getState(db, config), config, nowMs: sec * 1000 });
    assert.ok(plan.patch, JSON.stringify(plan));
    await patchState(db, plan.patch);
  };
  await apply('kill', { reason: 'drawdown' }, t + 1);
  await apply('pause', { reason: 'failed transactions' }, t + 2);
  const killed = (await at(t + 5)).moduleB;
  assert.deepEqual([killed.mode, killed.causes], ['emergency', ['paused']]);
  assert.equal((await at(t + 125)).moduleB.mode, 'emergency', 'killed and paused for 2 minutes');
  await apply('resume', { confirm: CONFIRM_KILL }, t + 128);
  const held = (await at(t + 130)).moduleB;
  assert.deepEqual(plain(held), { mode: 'risk', group: 'stop', causes: [], buyFactor: 0, sellFactor: 0, tradeFromSec: T0 + 32 * 60 }, 'no cause since the resume: held');
  assert.equal((await at(t + 189)).moduleB.mode, 'risk', '59 s with no cause');
  const back = (await at(t + 190)).moduleB;
  assert.deepEqual([back.mode, back.tradeFromSec], ['warmup', t + 240], 'B_MODE_HOLD_MIN with no cause; candles from the next minute start');
  assert.deepEqual(log.lines.map((l) => l.message).slice(-3), ['module B: warmup -> emergency', 'module B: emergency -> risk (stop: holding)', 'module B: risk -> warmup']);
});

test('the baseline gets ready from covered buckets: WARMUP until then, NORMAL near the base, LOW after 30 minutes under 0.8 x base', async () => {
  const { at } = await stepper({ ...ENV, BASELINE_SKIP_H: '0', BASELINE_MIN_SAMPLES: '12', BASELINE_LOOKBACK_H: '24' });
  // A buy and a sell of 1 every 5 minutes: 12 a bucket. From minute 390 (T0 + 6.5 h) buys only.
  const swaps = [];
  const sw = (blockTime, side, trader) => ({
    txHash: `0x${(swaps.length + 1).toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber: blockTime, blockTime, trader, side, quote: 1, ours: false,
  });
  for (let j = 0; j < 96; j += 1) {
    swaps.push(sw(T0 + j * 300 + 10, 'buy', A));
    if (j < 78) swaps.push(sw(T0 + j * 300 + 20, 'sell', B));
  }
  await insertSwaps(db, swaps);
  const modes = new Map();
  for (let k = 0; k <= 450; k += 1) {
    const sec = T0 + k * 60;
    modes.set(k, (await at(sec, { swaps: swaps.filter((x) => x.blockTime <= sec) })).moduleB.mode);
  }
  assert.deepEqual([389, 390, 429, 430].map((k) => modes.get(k)), ['warmup', 'normal', 'normal', 'low']);
  const doc = await stored();
  assert.deepEqual([doc.baseline.ready, doc.baseline.samples, doc.baseline.base], [true, 14, 12]);
  assert.deepEqual([doc.inputs.v30, doc.inputs.n30, doc.inputs.i30], [6, 6, 1]);
});

// Final review, Important 2: the hard line "bot and owner volume never count as organic". The step
// has no fail-open default: its caller names the trading wallet (null with none) and the wallets
// organic flow leaves out (the tick: EXCLUDED_WALLETS, OWNER_ADDRESS and the fee wallet).
test('the step is never built without the trading wallet and the wallets organic flow leaves out', () => {
  const config = liveConfig(ENV);
  const log = quietLog();
  assert.throws(() => createModuleBStep({ db, config, log, tradingAddress: US }), /excluded/);
  assert.throws(() => createModuleBStep({ db, config, log, tradingAddress: US, excluded: null }), /excluded/);
  assert.throws(() => createModuleBStep({ db, config, log, tradingAddress: US, excluded: US }), /excluded/);
  assert.throws(() => createModuleBStep({ db, config, log, excluded: [] }), /tradingAddress/);
  assert.equal(typeof createModuleBStep({ db, config, log, tradingAddress: null, excluded: [] }), 'function', 'no trading wallet');
});

// The owner's wallets (config.excludedWallets: EXCLUDED_WALLETS and OWNER_ADDRESS) are left out
// whatever list the step is given: stepper() gives it none.
test('organic flow leaves out OWNER_ADDRESS, EXCLUDED_WALLETS and the trading wallet, even from a step given no list', async () => {
  const OWN = '0x00000000000000000000000000000000000000e5';
  const DEV = '0x00000000000000000000000000000000000000f6';
  const { at } = await stepper({ ...ENV, OWNER_ADDRESS: OWN, EXCLUDED_WALLETS: DEV });
  const sw = (n, trader, side, quote) => ({
    txHash: `0x${n.toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber: T0 + 1200 + n, blockTime: T0 + 1200 + n, trader, side, quote, ours: false,
  });
  // In the window of every evaluation from T0 + 31 min: a stranger's buy of 2 beside the owner's,
  // the excluded wallet's and the trading wallet's (not marked ours) swaps.
  const swaps = [sw(1, A, 'buy', 2), sw(2, OWN, 'buy', 5), sw(3, DEV, 'sell', 7), sw(4, US, 'buy', 11)];
  for (const k of [0, 31, 32]) await at(T0 + k * 60, { swaps: swaps.filter((x) => x.blockTime <= T0 + k * 60) });
  const doc = await stored();
  assert.equal(doc.inputs.at, T0 + 32 * 60);
  assert.deepEqual([doc.inputs.v30, doc.inputs.n30, doc.inputs.sellers30, doc.inputs.ns30], [2, 1, 0, -2], 'the stranger\'s buy alone');
});
