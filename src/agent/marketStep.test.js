'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createMarketStep } = require('./marketStep');
const { createLimitEffects } = require('./limitEffects');
const { createBandRuntime } = require('../bands/runtime');
const repo = require('../db/bands');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio, bandsOf } = require('../exec/portfolio');
const { toQuantity } = require('ethers');
const { ROUTER } = require('../montra/abi');
const { readPool } = require('../market/pool');
const { NO_USABLE_PRICE } = require('../bands/valueBook');
const { sqrtAtTick, tickAtSqrt, liquidityForAmount0 } = require('../market/v4math');
const { baselineParams, strategyOf } = require('../strategy/params');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { liveWorld, liveConfig, quietLog } = require('../../test/helpers/liveWorld');

// Steps 3-10 with the band book (stage 3 spec §A6 step 9, §A8): market() on the fake chain, with the
// real band runtime and limit effects, wrapped where a test needs to see or force a call.

const E18 = 10n ** 18n;
const DAY = '2026-12-03';
const OURS = '0x0a0a00000000000000000000000000000000a0a0';
const KEY_ADDRESS = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// One market step on a fresh fake chain, a minute in (so the cursor can sit blocks behind the head).
// `wrap(runtime, calls)` may replace runtime methods; `calls` records valueBook and lossLimits in order.
// `rpc(worldRpc)` may wrap the read RPC that both the runtime and the step use.
async function stepFor({ env = {}, world: worldOpts = {}, wrap = null, tradingAddress = null, anthropicClient = null, rpc: rpcWrap = null } = {}) {
  const clock = fakeClock(Date.parse(`${DAY}T12:00:00Z`));
  const world = liveWorld({ now: clock.now, ...worldOpts });
  clock.advance(60_000);
  const config = liveConfig({ BANDS_MAX_PCT: '40', ...env });
  const log = quietLog();
  const poolInfo = world.poolInfo();
  const readRpc = rpcWrap ? rpcWrap(world.rpc) : world.rpc;
  await getState(db, config);
  const runtime = createBandRuntime({ config, db, readRpc, now: clock.now, log });
  await runtime.init(poolInfo);
  const calls = [];
  const recorded = {
    ...runtime,
    valueBook: async (args) => { calls.push(['valueBook', args]); return runtime.valueBook(args); },
  };
  const bands = wrap ? wrap(recorded, calls) : recorded;
  const effects = createLimitEffects({ db, config, log, now: clock.now });
  const lossLimits = async (args) => { calls.push(['lossLimits', args]); return effects.lossLimits(args); };
  const step = createMarketStep({ config, db, readRpc, anthropicClient, now: clock.now, log, tradingAddress, rebaseline: effects.rebaseline, lossLimits, bands });
  step.setPool(poolInfo);
  await step.seedHistory();
  const strategy = { id: 'v1.0', view: strategyOf(baselineParams(config)) };
  let ticks = 0;
  const market = async (o = {}) => step.market({ state: await getState(db, config), mode: 'paper', nowMs: clock.now(), strategy, ticks: (ticks += 1), ...o });
  return { clock, world, config, log, poolInfo, runtime, calls, market };
}

// A paper row of 1000: 600 trading quote, 400 idle in the book, flat on the day (row and trading part).
const bookRow = () => ({
  ...newPortfolio({ startQuoteRaw: 600n * E18, day: DAY, avgCost: 0.001 }),
  dayStartCapitalQuote: 1000, peakCapitalQuote: 1000,
  bands: { ...bandsOf({}), quoteRaw: (400n * E18).toString() },
  trading: { day: DAY, dayStartCapitalQuote: 600, peakCapitalQuote: 600 },
});

// A bid of 100 quote three spacings above the world's price, and its place post decided 10 s ago
// (landing 3 s later), with the stored cursor 10 blocks behind the head.
async function placePending(a) {
  const read = await readPool(a.world.rpc, a.poolInfo);
  const T0 = Math.floor(tickAtSqrt(read.sqrtPriceX96) / 200) * 200;
  const lo = T0 + 600;
  const liquidity = liquidityForAmount0(sqrtAtTick(lo), sqrtAtTick(lo + 200), 100n * E18);
  await repo.insertBands(db, [{
    id: 1, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: lo, tickUpper: lo + 200, liquidity: liquidity.toString(),
    amountRaw: (100n * E18).toString(), amount0Max: (100n * E18).toString(), amount1Max: '0', status: 'pending_mint', tokenId: null, mintPostId: 1, burnPostId: null,
    decidedAt: new Date(a.clock.now() - 10_000), liveAt: null, liveAtPos: null, removedAt: null, removedAtPos: null, convertedAt: null, last: null,
    feesQuoteRaw: '0', feesTokenRaw: '0', returned: false, reason: null,
  }]);
  await repo.insertPost(db, {
    id: 1, mode: 'paper', purpose: 'place', ladderId: 1, bandsIn: [1], bandsOut: [], reason: 'no_bands', decidedAt: new Date(a.clock.now() - 10_000),
    decidedSec: read.blockTime - 10, decidedBlock: read.blockNumber - 10, decidedSqrtPriceX96: read.sqrtPriceX96.toString(), deadline: null, landsAt: read.blockTime - 7,
    sendKey: null, status: 'pending', txHash: null, nonce: null, gasWei: null, revert: null, resolvedAt: null, error: null, budget: null, prevLadder: null, centreTick: T0,
  });
  await patchState(db, {
    ingestCursor: read.blockNumber - 10,
    'bands.ladder': { id: 1, mode: 'paper', centreTick: T0, decidedAt: new Date(a.clock.now() - 10_000), landedAt: null, returnPending: false },
  });
  return read;
}

const lossCall = (calls) => calls.find(([name]) => name === 'lossLimits');
const warned = (log, re) => log.lines.filter((l) => (l.level === 'warn' || l.level === 'error') && re.test(l.message));

test('step 9 lands a due paper post through market(): valueBook gets step 4\'s cursor, then rollTrading scales the band gas out, then the loss limits run (Task 12 amendments)', async () => {
  const a = await stepFor();
  await savePortfolio(db, 'paper', bookRow());
  const read = await placePending(a);
  const m = await a.market();

  // Step 4 read the blocks after the stored cursor; its own cursor stops one block short of the read
  // (M12), and with the read past the landing time that is what lets a quiet pool's post land.
  const [, args] = a.calls.find(([name]) => name === 'valueBook');
  assert.equal(args.ingestCursor, m.read.blockNumber - 1, 'the cursor after step 4, not the stored one');
  assert.equal((await repo.getPost(db, 1)).status, 'landed');
  assert.equal((await repo.getBand(db, 1)).status, 'live');
  assert.equal((await getState(db, a.config)).ingestCursor, m.read.blockNumber - 1);

  // The order: valueBook (the landing and its gas), then rollTrading, then the loss limits.
  assert.deepEqual(a.calls.map(([name]) => name), ['valueBook', 'lossLimits']);
  const [, limits] = lossCall(a.calls);
  assert.equal(limits.hasBook, true);
  const gasQuote = Number(BigInt(bandsOf(limits.portfolio).gasWei)) / 1e18;
  assert.ok(gasQuote > 0, 'the landing charged band gas');
  assert.equal(bandsOf(limits.portfolio).tradingGasPendingQuote, 0, 'rollTrading scaled the gas out before the loss limits ran');
  assert.ok(Math.abs(limits.val.tradingMeasureQuote - (600 - gasQuote)) < 1e-9, 'the measure is the trading quote less the gas');
  assert.ok(Math.abs(limits.val.tradingMeasureQuote / limits.portfolio.trading.dayStartCapitalQuote - 1) < 1e-12, 'so band gas does not move the trading part\'s day %');
  assert.ok(Math.abs(limits.val.tradingMeasureQuote / limits.portfolio.trading.peakCapitalQuote - 1) < 1e-12);
  assert.deepEqual(strip_(limits.portfolio), strip_(await getPortfolio(db, 'paper')), 'the loss limits saw the row as saved');

  // The answer and the snapshot carry the book.
  assert.equal(m.hasBook, true);
  assert.equal(m.bandsUnvalued, false);
  assert.deepEqual(m.rollbackEffects, []);
  assert.equal(m.tradingLiquidationQuoteRaw, 0n, 'no trading tokens');
  assert.equal(m.book.idle.quoteRaw, 300n * E18);
  assert.ok(m.book.positions.quoteRaw > 99n * E18 && m.book.positions.quoteRaw <= 100n * E18);
  assert.ok(Math.abs(m.val.capitalQuote - (1000 - gasQuote)) < 1e-6, 'the book is in the capital');
  const v = m.snapshot.valuation;
  assert.deepEqual(Object.keys(v.bands).sort(), ['capPct', 'degraded', 'idleQuoteRaw', 'idleTokenRaw', 'positionsQuoteRaw', 'positionsTokenRaw', 'rho', 'uncollectedQuoteRaw', 'uncollectedTokenRaw', 'valueQuote']);
  assert.equal(v.bands.capPct, 40);
  assert.equal(v.bands.valueQuote, m.val.bandBookQuote);
  assert.equal(v.bands.idleQuoteRaw, (300n * E18).toString());
  assert.equal(v.bands.positionsQuoteRaw, m.book.positions.quoteRaw.toString());
  assert.equal(v.bands.degraded, false);
  assert.equal(v.tradingMeasureQuote, limits.val.tradingMeasureQuote);
  const stored = await db.collection('snapshots').findOne({ blockNumber: read.blockNumber }, { projection: { _id: 0 } });
  assert.ok(stored.valuation.bands, 'the stored snapshot has the book too');
});

test('a post the stored cursor alone could not prove has landed: with step 4 stuck behind its landing time it waits, and lands once step 4 catches up', async () => {
  // Step 4 cannot read the pool's logs: the cursor stays where it was stored, 10 blocks behind.
  let logsDown = true;
  const a = await stepFor();
  const logs = a.world.handlers.eth_getLogs;
  a.world.handlers.eth_getLogs = (params) => {
    if (logsDown) throw new Error('logs down');
    return logs(params);
  };
  await savePortfolio(db, 'paper', bookRow());
  await placePending(a);
  const first = await a.market();
  assert.ok(first.val, 'the row is still valued');
  assert.equal((await repo.getPost(db, 1)).status, 'pending', 'not landed on the stored cursor');
  logsDown = false;
  a.clock.advance(5000);
  await a.market();
  assert.equal((await repo.getPost(db, 1)).status, 'landed');
});

test('a read no price can be valued from (valueBook throws) leaves the row unvalued: no loss limits, no save, and a snapshot with valuation null (Task 12 amendment, Plan ruling 16)', async () => {
  const noPrice = () => Object.assign(new Error('valueBook: the read has no usable price (0)'), { code: NO_USABLE_PRICE });
  const a = await stepFor({ wrap: (b) => ({ ...b, valueBook: async () => { throw noPrice(); } }) });
  const row = bookRow();
  await savePortfolio(db, 'paper', row);
  const m = await a.market();
  assert.ok(m, 'not a failed tick');
  assert.equal(m.val, null);
  assert.equal(m.bandsUnvalued, true);
  assert.deepEqual([m.book, m.hasBook, m.tradingLiquidationQuoteRaw, m.rollbackEffects], [null, false, null, null]);
  assert.equal(lossCall(a.calls), undefined, 'no loss limits on an unvalued row');
  assert.equal(m.snapshot.valuation, null);
  assert.equal(await db.collection('snapshots').countDocuments({ valuation: null }), 1, 'the snapshot is still written for market data');
  assert.deepEqual(strip_(await getPortfolio(db, 'paper')), strip_(row), 'the row is not saved');
  assert.equal(warned(a.log, /no usable price/).length, 1);
  assert.equal((await getState(db, a.config)).ingestCursor, m.read.blockNumber - 1, 'the rest of the tick goes on');
});

test('any other throw out of valueBook is unvalued too, and logged as an error on every tick (Task 12 review, Minor 1)', async () => {
  const a = await stepFor({ wrap: (b) => ({ ...b, valueBook: async () => { throw new Error('emitStatus down'); } }) });
  await savePortfolio(db, 'paper', bookRow());
  const m = await a.market();
  assert.deepEqual([m.val, m.bandsUnvalued, m.snapshot.valuation], [null, true, null]);
  a.clock.advance(5000);
  await a.market();
  assert.equal(a.log.lines.filter((l) => l.level === 'error' && /emitStatus down/.test(l.message)).length, 2, 'every tick: no 600 s rule reaches it');
  assert.equal(lossCall(a.calls), undefined);
});

test('a book valueBook answers unvalued ({ ok: false, why }) is logged with its why once per episode, and again in the next one (Task 12 amendment)', async () => {
  const answers = [];
  const a = await stepFor({
    wrap: (b) => ({ ...b, valueBook: async (args) => (answers.length ? answers.shift() : b.valueBook(args)) }),
  });
  const unknown = { ok: false, why: 'own band #3 unknown', since: new Date(0) };
  answers.push(unknown, unknown);
  const m = await a.market();
  assert.equal(m.val, null);
  assert.equal(m.bandsUnvalued, true);
  assert.equal(m.snapshot.valuation, null);
  a.clock.advance(5000);
  await a.market();
  assert.equal(warned(a.log, /own band #3 unknown/).length, 1, 'once for the episode');
  a.clock.advance(5000);
  const valued = await a.market();
  assert.ok(valued.val, 'the book values again: the episode is over');
  answers.push(unknown);
  a.clock.advance(5000);
  await a.market();
  assert.equal(warned(a.log, /own band #3 unknown/).length, 2, 'a new episode is logged again');
});

test('a commit that throws after the row is saved is logged, and the tick goes on: the loss limits run and the snapshot is written (Task 12 amendment)', async () => {
  const a = await stepFor({
    wrap: (b) => ({ ...b, valueBook: async (args) => ({ ...(await b.valueBook(args)), commit: async () => { throw new Error('band documents down'); } }) }),
  });
  await savePortfolio(db, 'paper', bookRow());
  const m = await a.market();
  assert.ok(m.val);
  assert.equal(m.hasBook, true);
  assert.equal(warned(a.log, /band documents down/).length, 1);
  assert.ok(lossCall(a.calls), 'the loss limits still ran');
  assert.ok(m.snapshot.valuation.bands);
  assert.equal(await db.collection('snapshots').countDocuments({ 'valuation.bands': { $ne: null } }), 1);
  assert.ok((await getPortfolio(db, 'paper')).trading, 'the row was saved');
});

test('with a book, one liquidation values every token and a second the trading tokens alone, both by the router\'s quote at the read\'s block, as the band step\'s moves value them (spec §A8.1, §A8.5; Task 11 review)', async () => {
  const a = await stepFor();
  const tradingTokens = 100_000n * E18;
  const idleTokens = 50_000n * E18;
  await savePortfolio(db, 'paper', { ...bookRow(), tokenRaw: tradingTokens.toString(), bands: { ...bandsOf({}), quoteRaw: (400n * E18).toString(), tokenRaw: idleTokens.toString() } });
  a.world.rpc.calls.length = 0;
  const m = await a.market();
  const tradingLiq = a.world.outFor('sell', tradingTokens);
  const allLiq = a.world.outFor('sell', tradingTokens + idleTokens);
  assert.equal(m.hasBook, true);
  assert.equal(m.tradingLiquidationQuoteRaw, tradingLiq);
  assert.equal(m.snapshot.valuation.liquidationQuoteRaw, allLiq.toString());
  assert.ok(Math.abs(m.val.tradingMeasureQuote - (600 + Number(tradingLiq) / 1e18)) < 1e-9, 'the measure: the trading quote and its tokens\' own sale');
  assert.ok(Math.abs(m.val.capitalQuote - (600 + 400 + Number(allLiq) / 1e18)) < 1e-9);
  const sales = a.world.rpc.calls
    .filter((c) => c.method === 'eth_call' && String(c.params[0].data).startsWith(ROUTER.getFunction('quoteExactIn').selector))
    .map((c) => ({ amountIn: ROUTER.decodeFunctionData('quoteExactIn', c.params[0].data)[2], tag: c.params[1] }))
    .filter((c) => c.amountIn === tradingTokens || c.amountIn === tradingTokens + idleTokens);
  assert.deepEqual(sales, [{ amountIn: tradingTokens + idleTokens, tag: toQuantity(m.read.blockNumber) }, { amountIn: tradingTokens, tag: toQuantity(m.read.blockNumber) }]);
});

test('the trading measure and its baselines are kept on every valuation with a book, a day roll included, and the stage 1 total on the row (spec §A8.5, R1)', async () => {
  const a = await stepFor();
  // Yesterday's row, the trading part down a little: the day rolls both.
  await savePortfolio(db, 'paper', { ...bookRow(), day: '2026-12-02', trading: { day: '2026-12-02', dayStartCapitalQuote: 650, peakCapitalQuote: 700 } });
  const m = await a.market();
  const p = await getPortfolio(db, 'paper');
  assert.equal(p.day, DAY);
  assert.equal(p.dayStartCapitalQuote, m.val.capitalQuote);
  assert.deepEqual(p.trading, { day: DAY, dayStartCapitalQuote: m.val.tradingMeasureQuote, peakCapitalQuote: 700 });
  assert.equal(m.val.tradingMeasureQuote, 600);
  assert.equal(await db.collection('pnl_daily').countDocuments({ mode: 'paper', day: '2026-12-02' }), 1);
});

test('with no band book the row values exactly as stage 1: no bands or trading field, no valuation.bands, no rollback effects', async () => {
  const a = await stepFor({ env: { BANDS_MAX_PCT: '0' } });
  const m = await a.market();
  const p = await getPortfolio(db, 'paper');
  assert.equal('bands' in p, false);
  assert.equal('trading' in p, false);
  assert.equal(m.hasBook, false);
  assert.equal(m.rollbackEffects, null);
  assert.equal(m.tradingLiquidationQuoteRaw, m.snapshot.valuation.liquidationQuoteRaw === '0' ? 0n : BigInt(m.snapshot.valuation.liquidationQuoteRaw));
  assert.equal(m.val.tradingMeasureQuote, m.val.capitalQuote);
  assert.equal(m.val.capitalQuote, 1000);
  assert.equal(m.snapshot.valuation.bands, null);
  assert.equal(lossCall(a.calls)[1].hasBook, false);
});

test('the snapshot carries own active liquidity, and a read of it that fails counts 0 with a warning (spec §A6 step 10, review M18)', async () => {
  let own = 123n;
  const a = await stepFor({ wrap: (b) => ({ ...b, ownActiveLiquidity: async () => { if (own === null) throw new Error('bands down'); return own; } }) });
  const m = await a.market();
  assert.equal(m.snapshot.ownActiveLiquidity, '123');
  own = null;
  a.clock.advance(5000);
  const m2 = await a.market();
  assert.equal(m2.snapshot.ownActiveLiquidity, '0');
  assert.equal(warned(a.log, /own active liquidity could not be read: bands down/).length, 1);
});

test('the snapshot carries the pool\'s LP stage and line, the seed, and the opening (the seed tick openingTickOf reads, by orientation)', async () => {
  const lp = { stage: 4, lpFee: 3000, lpLineTick: 120200 };
  const native = await stepFor({ world: lp });
  const m = await native.market();
  assert.deepEqual(m.snapshot.lp, {
    stage: 4, poolLpFee: 3000, lpFee: 3000, lpLineTick: 120200, lpLineHeldSeconds: 0, lpLineHoldSeconds: 600,
    openingTick: 169800, seedLiquidity: String(native.world.state.seedLiquidity),
  });
  assert.equal(native.poolInfo.quoteIsCurrency0, true, 'the quote is currency0: the opening is the seed\'s upper tick');

  await clearDatabase(db);
  const erc = await stepFor({ world: { ...lp, quote: 'erc20' } });
  const m2 = await erc.market();
  assert.equal(erc.poolInfo.quoteIsCurrency0, false);
  assert.equal(m2.snapshot.lp.openingTick, -169800, 'the quote is currency1: the opening is the seed\'s lower tick');
});

test('OURS_ADDRESS marks a key-less instance\'s swaps by that address ours, and step 4 runs detection on them; with a trading key the key\'s address is ours (re-review N8, Plan ruling 18)', async () => {
  const detect = [];
  const wrap = (b) => ({ ...b, detectSwaps: async (args) => { detect.push(args); return b.detectSwaps(args); } });
  const a = await stepFor({ env: { OURS_ADDRESS: OURS }, wrap });
  await a.market();
  a.clock.advance(2000);
  a.world.externalSwap({ trader: OURS, side: 'buy', quote: 5 });
  a.world.externalSwap({ trader: '0xb0b0000000000000000000000000000000000b0b', side: 'sell', quote: 5 });
  a.clock.advance(3000);
  const m = await a.market();
  const stored = await db.collection('swaps').find({}, { projection: { _id: 0, trader: 1, ours: 1, oursBy: 1 } }).toArray();
  assert.deepEqual(stored.map((s) => [s.trader, s.ours, s.oursBy]), [[OURS, true, 'ours_address'], ['0xb0b0000000000000000000000000000000000b0b', false, undefined]]);
  // Plan ruling 18 (Task 12 review): only the ingest marks it; metrics keep the trading address.
  assert.ok(m.snapshot.metrics.w5m.poolVolQuote > 0);
  assert.deepEqual([m.snapshot.metrics.w5m.ourShare, m.snapshot.metrics.w5m.ourVolQuote], [0, 0], 'the live wallet\'s volume is not our volume here');
  assert.equal(detect.length, 1);
  assert.equal(detect[0].tradingKey, false, 'reported only: no trading key');
  assert.deepEqual(detect[0].swaps.filter((s) => s.ours).map((s) => s.trader), [OURS]);

  await clearDatabase(db);
  detect.length = 0;
  const k = await stepFor({ env: { OURS_ADDRESS: OURS }, wrap, tradingAddress: KEY_ADDRESS });
  await k.market();
  k.clock.advance(2000);
  k.world.externalSwap({ trader: OURS, side: 'buy', quote: 5 });
  k.world.externalSwap({ trader: KEY_ADDRESS, side: 'sell', quote: 5 });
  k.clock.advance(3000);
  const mk = await k.market();
  assert.deepEqual((await db.collection('swaps').find().sort({ logIndex: 1 }).toArray()).map((s) => [s.ours, s.oursBy]), [[false, undefined], [true, 'trading']], 'OURS_ADDRESS is read only without a trading key');
  assert.ok(mk.snapshot.metrics.w5m.ourShare > 0, 'the trading address\'s swaps are our volume');
  assert.equal(detect.length, 1);
  assert.equal(detect[0].tradingKey, true);
});

test('Claude\'s input reads an OURS_ADDRESS swap as not ours, in its swaps and its metrics (Plan ruling 18, Task 12 review)', async () => {
  const { fakeAnthropic, okReply } = require('../../test/helpers/fakeAnthropic');
  const client = fakeAnthropic([okReply()]);
  const a = await stepFor({ env: { OURS_ADDRESS: OURS, ANTHROPIC_API_KEY: 'test-key' }, anthropicClient: client });
  a.world.externalSwap({ trader: OURS, side: 'buy', quote: 5 });
  await a.market(); // the first read ingests the head block, then asks Claude
  for (let i = 0; i < 2000 && !(await db.collection('events').countDocuments({ type: 'intel' })); i += 1) await new Promise((r) => setImmediate(r));
  const intel = await db.collection('intel').findOne();
  assert.ok(intel, 'Claude was asked');
  assert.equal((await db.collection('swaps').findOne()).ours, true, 'the band code still sees it ours');
  assert.deepEqual(intel.input.summary.swaps.map((w) => w.ours), [false]);
  assert.equal(intel.input.summary.metrics.w5m.ourShare, 0);
});

test('Claude\'s input carries the runtime limits without bandsMaxPct: bands add nothing to it (final review M3)', async () => {
  const { fakeAnthropic, okReply } = require('../../test/helpers/fakeAnthropic');
  const client = fakeAnthropic([okReply()]);
  const a = await stepFor({ env: { ANTHROPIC_API_KEY: 'test-key', BANDS_MAX_PCT: '40' }, anthropicClient: client });
  await a.market();
  for (let i = 0; i < 2000 && !(await db.collection('events').countDocuments({ type: 'intel' })); i += 1) await new Promise((r) => setImmediate(r));
  const intel = await db.collection('intel').findOne();
  assert.ok(intel, 'Claude was asked');
  const { limits } = intel.input.summary;
  assert.equal(typeof limits.maxTradePct, 'number', 'the stage 2 limits are there');
  assert.equal('bandsMaxPct' in limits, false);
});

test('a detection that throws is logged and the tick goes on', async () => {
  const a = await stepFor({ env: { OURS_ADDRESS: OURS }, wrap: (b) => ({ ...b, detectSwaps: async () => { throw new Error('swaps down'); } }) });
  await a.market();
  a.clock.advance(2000);
  a.world.externalSwap({ trader: OURS, side: 'buy', quote: 5 });
  a.clock.advance(3000);
  const m = await a.market();
  assert.ok(m.val);
  assert.equal(warned(a.log, /band detection of the new swaps failed: swaps down/).length, 1);
});

// A row without Mongo's _id and the save's own time (savePortfolio sets updatedAt), for comparisons.
function strip_(p) { const { _id, updatedAt, ...rest } = p || {}; return rest; }

test('the probation\'s first valuation re-baselines the trading part to its measure: a drawdown from before it rolls nothing back (Task 12 review, Important 2)', async () => {
  const a = await stepFor();
  // The trading part is 25% under its peak (800 → 600), the total flat; a new version is on probation.
  await savePortfolio(db, 'paper', { ...bookRow(), trading: { day: DAY, dayStartCapitalQuote: 600, peakCapitalQuote: 800 } });
  const until = new Date(a.clock.now() + 86_400_000);
  await patchState(db, { strategy: { activeId: 'v1.3', shadowId: 'v1.2', shadowStartedAt: new Date(a.clock.now()), probation: { previousId: 'v1.2', until } } });
  const m = await a.market();
  assert.deepEqual(m.rollbackEffects, []);
  assert.equal((await getState(db, a.config)).strategy.rollbackDue, undefined);
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual([p.trading.dayStartCapitalQuote, p.trading.peakCapitalQuote, p.trading.probation], [600, 600, `v1.3@${until.toISOString()}`]);
  // A loss of its own then makes the rollback due, once.
  await savePortfolio(db, 'paper', { ...p, quoteRaw: (500n * E18).toString() });
  a.clock.advance(5000);
  const lost = await a.market();
  assert.equal(lost.rollbackEffects.length, 2);
  assert.match((await getState(db, a.config)).strategy.rollbackDue.reason, /trading part$/);
  assert.deepEqual((await getPortfolio(db, 'paper')).trading.tripped, { daily_loss: true, drawdown: true });
  assert.deepEqual(strip_(lost.portfolio), strip_(await getPortfolio(db, 'paper')), 'market() answers the row as saved, its trips included');
});

test('rollTrading runs before the resume\'s re-baseline: the trading day start is the measure exactly, with pending band gas scaled out of the peak (Task 12 review, Minor 4)', async () => {
  const a = await stepFor();
  // 0.5 of band gas is pending: the measure was 600.5 before it.
  await savePortfolio(db, 'paper', { ...bookRow(), bands: { ...bookRow().bands, tradingGasPendingQuote: 0.5 }, trading: { day: DAY, dayStartCapitalQuote: 650, peakCapitalQuote: 700 } });
  await patchState(db, { 'rebaseline.daily': { commandId: 3, at: new Date(a.clock.now()), modes: ['paper'] } });
  const m = await a.market();
  assert.equal(m.val.tradingMeasureQuote, 600);
  const p = await getPortfolio(db, 'paper');
  assert.equal(p.trading.dayStartCapitalQuote, 600, 'the re-baseline came last: run first, the gas scaling would leave 600 × 600 / 600.5');
  assert.equal(p.trading.peakCapitalQuote, 700 * (600 / 600.5));
  assert.equal(p.bands.tradingGasPendingQuote, 0);
});

// --- Final review M6: a liquidation quote that fails on a row with a band book ---

// The read RPC with the router's quoteExactIn reverting while `fail.on` (selling every token the row
// holds passes the opening, say).
const QUOTE_SELECTOR = ROUTER.getFunction('quoteExactIn').selector;
const quoteFails = (fail) => (rpc) => new Proxy(rpc, {
  get(t, p) {
    if (p === 'call') {
      return async (method, params) => {
        if (fail.on && method === 'eth_call' && String(params[0] && params[0].data).startsWith(QUOTE_SELECTOR)) throw new Error('execution reverted: past the opening');
        return t.call(method, params);
      };
    }
    const v = Reflect.get(t, p, t);
    return typeof v === 'function' ? v.bind(t) : v;
  },
});
// A book row whose trading part also holds tokens, so step 9 asks the router for their sale.
const withTokens = () => ({ ...bookRow(), tokenRaw: (10n * E18).toString() });
const statusReasons = async () => (await db.collection('events').find({ type: 'status' }).toArray()).map((e) => e.data.reason);

test('a liquidation quote that fails on a row with a band book leaves the book unvalued under the 600 s rule: the 60 s alert, then its removal (final review M6)', async () => {
  const fail = { on: false };
  const a = await stepFor({ rpc: quoteFails(fail) });
  await savePortfolio(db, 'paper', withTokens());
  assert.ok(await a.market(), 'valued while the quote works');
  fail.on = true;
  const t0 = a.clock.now();
  assert.equal(await a.market(), null, 'no valuation, as before');
  assert.equal((await getState(db, a.config)).bands.unvaluedSince.getTime(), t0, 'the episode starts');
  assert.deepEqual(await statusReasons(), []);
  a.clock.advance(61_000);
  assert.equal(await a.market(), null);
  assert.equal((await getState(db, a.config)).bands.unvaluedSince.getTime(), t0, 'the same episode');
  assert.deepEqual(await statusReasons(), ['band_book_unvalued'], 'alerted after 60 s');
  assert.ok(warned(a.log, /past the opening/).length >= 1);
  // 600 s in, the band step removes every band, with no read.
  a.clock.advance(540_000);
  await repo.insertBands(db, [{ id: 9, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: 0, tickUpper: 200, liquidity: '1', amountRaw: '1', status: 'live', liveAt: new Date(t0), removedAt: null }]);
  const out = await a.runtime.step({ state: await getState(db, a.config), swapMode: 'paper', m: null, nowMs: a.clock.now(), blocked: false, lockOrStop: async () => {} });
  assert.deepEqual([out.action, out.reason], ['remove_all', 'book_unvalued']);
});

test('the quote working again ends the episode: the next valuation clears unvaluedSince; a row with no book is left to stage 1\'s rule (final review M6)', async () => {
  const fail = { on: true };
  const a = await stepFor({ rpc: quoteFails(fail) });
  await savePortfolio(db, 'paper', withTokens());
  assert.equal(await a.market(), null);
  assert.ok((await getState(db, a.config)).bands.unvaluedSince);
  fail.on = false;
  a.clock.advance(5000);
  assert.ok(await a.market());
  assert.equal((await getState(db, a.config)).bands.unvaluedSince, null);

  await clearDatabase(db);
  const b = await stepFor({ rpc: quoteFails({ on: true }) });
  await savePortfolio(db, 'paper', { ...newPortfolio({ startQuoteRaw: 600n * E18, startTokenRaw: 10n * E18, day: DAY, avgCost: 0.001 }), dayStartCapitalQuote: 600, peakCapitalQuote: 600 });
  assert.equal(await b.market(), null);
  assert.equal((await getState(db, b.config)).bands.unvaluedSince, null, 'no book: nothing for the band rule to remove');
});
