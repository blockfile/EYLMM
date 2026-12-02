'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ZeroAddress, getAddress } = require('ethers');
const { scanLaunches, chooseCorpus, backfillCorpus, backfillOwn, pruneCorpus, TOKEN_LAUNCHED_TOPIC } = require('./corpus');
const { activeCorpus } = require('../db/corpus');
const { LENS } = require('../montra/abi');
const { SWAP_TOPIC } = require('../market/ingest');
const { resolvePool } = require('../market/pool');
const { loadAddresses } = require('../montra/registry');
const { A, testConfig } = require('../../test/helpers/montra');
const { launchWorld, tokenAt, poolIdOf, timeOf, TRADER } = require('../../test/helpers/launches');
const { startMongo } = require('../../test/helpers/mongo');
const { overlayRpc } = require('../../test/helpers/fakeRpc');
const { RpcError } = require('../rpc/client');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => {
  for (const name of ['corpus_launches', 'corpus_tokens', 'corpus_swaps', 'swaps', 'state']) await mongo.db.collection(name).deleteMany({});
});

const DAY = 86_400;
const T0 = 300_000; // the block the cycle runs at; the window is T0 − 2 days (127,200) to T0
const NOW = timeOf(T0);
const OWN = tokenAt(1);
const [T2, T3, T4, T5, T6, T7, T8] = [2, 3, 4, 5, 6, 7, 8].map(tokenAt);
const WALLET = getAddress('0x00000000000000000000000000000000000000aa');
const OTHER_HOOK = getAddress('0x00000000000000000000000000000000000038ec');
const lower = (a) => a.toLowerCase();
const num = (h) => Number(BigInt(h));

const base = testConfig();
// Two days of window and at least 3 swaps a day: a token needs 6 swaps in the window.
const cfg = (learn = {}) => ({ ...base, learn: { ...base.learn, windowDays: 2, corpusSize: 3, corpusMinSwapsDay: 3, corpusRefreshDays: 7, corpusTokens: [], ...learn } });

// n swaps from block `from`, every `step` blocks, buys and sells in turn.
const swapsAt = (from, n, step = 10) => Array.from({ length: n }, (_, i) => ({ block: from + i * step, side: i % 2 ? 'sell' : 'buy' }));

function market({ logCap } = {}) {
  return launchWorld({
    latest: 1_000_000,
    ...(logCap ? { logCap } : {}),
    quoteDecimals: { [A.kntq]: 6 },
    launches: [
      // The own token: active today, never in the corpus. 100,500 was the trading wallet's swap. The
      // two swaps stage 1 stored (250,000 and 260,000) each have their own price, liquidity and tick,
      // and the second is past the pool's LP line (an LP fee of 0.3 %).
      { token: OWN, block: 100_000, swaps: [{ block: 100_000, side: 'buy' }, { block: 100_500, side: 'sell', trader: WALLET }, { block: 101_000, side: 'buy' },
        ...[250_000, 260_000].map((block, i) => ({ block, side: 'buy', sqrtPriceX96: 2n ** 96n * BigInt(i + 2), liquidity: 10n ** 20n * BigInt(i + 3), tick: 6_000 * (i + 1), lpFee: 3000 * i }))] },
      // Another quote: 7 swaps today, each with its own liquidity and tick.
      { token: T2, quote: A.kntq, block: 110_000, swaps: swapsAt(250_000, 7).map((s, i) => ({ ...s, liquidity: 10n ** 20n * BigInt(i + 1), tick: -600 + 100 * i })) },
      // 2 swaps today, 5 earlier in the window, 1 before it.
      { token: T3, block: 120_000, swaps: [{ block: 120_500, side: 'buy' }, ...swapsAt(150_000, 5), ...swapsAt(280_000, 2)] },
      // 8 swaps today, and 2 after T0.
      { token: T4, block: 130_000, swaps: [...swapsAt(260_000, 8), ...swapsAt(350_000, 2)] },
      // Busy in the window, but not today.
      { token: T5, block: 140_000, swaps: swapsAt(200_000, 10) },
      // Active today, but 4 swaps in the window: too few.
      { token: T6, block: 145_000, swaps: [{ block: 150_000, side: 'buy' }, ...swapsAt(290_000, 3)] },
      // The busiest today, through a hook Montra's registry does not name.
      { token: T7, block: 146_000, hook: OTHER_HOOK, swaps: swapsAt(270_000, 9) },
      // HYPE-quoted, never traded.
      { token: T8, quote: ZeroAddress, block: 147_000 },
    ],
    // A pool no Montra launch names (another v4 pool on the same PoolManager).
    strays: swapsAt(240_000, 20).map((s) => ({ ...s, poolId: '0x' + 'ee'.repeat(32) })),
  });
}

const logQueries = (rpc) => rpc.calls.filter((c) => c.method === 'eth_getLogs').map((c) => ({
  address: getAddress(c.params[0].address), topics: c.params[0].topics, from: num(c.params[0].fromBlock), to: num(c.params[0].toBlock),
}));
const naming = (rpc, token) => logQueries(rpc).filter((q) => q.topics[1] === poolIdOf(token));

async function scanned(w) {
  const addresses = await loadAddresses(w.rpc, A.registry);
  await scanLaunches({ rpc: w.rpc, db: mongo.db, addresses, toBlock: T0 });
  w.rpc.calls.length = 0;
  return addresses;
}
const choose = (w, config = cfg(), at = T0) => chooseCorpus({ rpc: w.rpc, db: mongo.db, config, ownToken: OWN, ownQuote: A.montra, nowSec: timeOf(at), toBlock: at });
async function chosen(w, config = cfg()) {
  await scanned(w);
  await choose(w, config);
  w.rpc.calls.length = 0;
}
const ids = (tokens) => tokens.map((t) => t._id);
const poolCount = (token) => mongo.db.collection('corpus_swaps').countDocuments({ poolId: poolIdOf(token) });

test('scanLaunches stores every TokenLaunched from block 0, 10,000 blocks a query, and keeps its cursor', async () => {
  const w = market();
  const addresses = await loadAddresses(w.rpc, A.registry);
  w.rpc.calls.length = 0;
  assert.deepEqual(await scanLaunches({ rpc: w.rpc, db: mongo.db, addresses, toBlock: T0 }), { added: 8, cursor: T0 });
  const queries = logQueries(w.rpc);
  assert.equal(queries.length, 31, '0 … 300,000 in 10,000-block queries');
  assert.deepEqual(queries[0], { address: A.factory, topics: [TOKEN_LAUNCHED_TOPIC], from: 0, to: 9_999 });
  assert.deepEqual(queries[30], { address: A.factory, topics: [TOKEN_LAUNCHED_TOPIC], from: 300_000, to: 300_000 });
  const docs = await mongo.db.collection('corpus_launches').find({ poolId: { $exists: true } }).sort({ block: 1 }).toArray();
  assert.deepEqual(docs[1], { _id: lower(T2), token: lower(T2), poolId: poolIdOf(T2), quote: lower(A.kntq), quoteIsCurrency0: false, block: 110_000 });
  assert.equal(docs[0].quoteIsCurrency0, true, 'MONTRA (0x063f…) sorts below the token');
  w.rpc.calls.length = 0;
  assert.deepEqual(await scanLaunches({ rpc: w.rpc, db: mongo.db, addresses, toBlock: T0 }), { added: 0, cursor: T0 });
  assert.equal(logQueries(w.rpc).length, 0, 'nothing new to read');
});

test('a launch scan cut short by maxQueries resumes at its cursor, and a later scan reads only new blocks', async () => {
  const w = market();
  const addresses = await loadAddresses(w.rpc, A.registry);
  assert.deepEqual(await scanLaunches({ rpc: w.rpc, db: mongo.db, addresses, toBlock: T0, maxQueries: 12 }), { added: 2, cursor: 119_999 });
  w.rpc.calls.length = 0;
  assert.deepEqual(await scanLaunches({ rpc: w.rpc, db: mongo.db, addresses, toBlock: T0 }), { added: 6, cursor: T0 });
  assert.equal(logQueries(w.rpc)[0].from, 120_000);
  w.rpc.calls.length = 0;
  assert.deepEqual(await scanLaunches({ rpc: w.rpc, db: mongo.db, addresses, toBlock: T0 + 25_000 }), { added: 0, cursor: T0 + 25_000 });
  assert.deepEqual(logQueries(w.rpc).map((q) => [q.from, q.to]), [[300_001, 310_000], [310_001, 320_000], [320_001, 325_000]]);
});

test('a launch query over the log cap is split until each answer fits', async () => {
  const w = launchWorld({ latest: 1_000_000, logCap: 1, launches: [140_000, 145_000, 146_000].map((block, i) => ({ token: tokenAt(i + 2), block })) });
  const addresses = await loadAddresses(w.rpc, A.registry);
  assert.deepEqual(await scanLaunches({ rpc: w.rpc, db: mongo.db, addresses, toBlock: T0 }), { added: 3, cursor: T0 });
  assert.ok(logQueries(w.rpc).length > 31, 'the range 140,000 … 149,999 was asked again in parts');
});

test('chooseCorpus takes pools active today with enough swaps in the window, own quote first, never the own token', async () => {
  const w = market();
  await scanned(w);
  const corpus = await choose(w);
  assert.deepEqual(ids(corpus), [T4, T3, T2].map(lower), 'MONTRA-quoted by today\'s swaps (8, 2), then KNTQ');
  const t2 = corpus[2];
  assert.deepEqual({ ...t2, chosenAt: t2.chosenAt.toISOString() }, {
    _id: lower(T2), token: lower(T2), poolId: poolIdOf(T2), hook: lower(A.hook), quote: lower(A.kntq), quoteIsCurrency0: false,
    quoteDecimals: 6, tokenDecimals: 18, launchBlock: 110_000, reason: 'chosen', swaps24h: 7, rank: 2, active: true, cursor: null,
    chosenAt: new Date(NOW * 1000).toISOString(),
  });
  assert.deepEqual(ids(await activeCorpus(mongo.db)), ids(corpus));
  const day = logQueries(w.rpc).filter((q) => q.topics.length === 1);
  assert.ok(day.length > 0 && day.every((q) => q.address === A.poolManager && q.topics[0] === SWAP_TOPIC && q.from >= T0 - DAY && q.to - q.from < 10_000),
    'one Swap-topic scan of the last day, 10,000 blocks a query');
  assert.equal(naming(w.rpc, T5).length, 0, 'not active today: never counted');
  assert.equal(naming(w.rpc, T7).length, 0, 'an unknown hook: never counted');
  assert.equal(naming(w.rpc, OWN).length, 0, 'the own token: never counted');
  assert.ok(naming(w.rpc, T6).length > 0, 'counted, and below the bar');
});

test('chooseCorpus stops at corpusSize, and counts a window only until it reaches the bar', async () => {
  const w = market();
  await scanned(w);
  assert.deepEqual(ids(await choose(w, cfg({ corpusSize: 2 }))), [T4, T3].map(lower));
  assert.equal(naming(w.rpc, T4).length, 1, 'its 6th swap was in its newest 100,000 blocks');
  assert.equal(naming(w.rpc, T3).length, 2);
  assert.equal(naming(w.rpc, T2).length, 0, 'the corpus was full before it');
  assert.ok(naming(w.rpc, T3).every((q) => q.address === A.poolManager && q.to - q.from < 100_000 && q.from >= T0 - 2 * DAY));
});

test('a choice stands for corpusRefreshDays, then is made again; a dropped token keeps its cursor', async () => {
  const w = market();
  await scanned(w);
  await choose(w);
  await mongo.db.collection('corpus_tokens').updateOne({ _id: lower(T4) }, { $set: { cursor: 290_000 } });
  w.rpc.calls.length = 0;
  assert.deepEqual(ids(await choose(w, cfg(), T0 + 6 * DAY)), [T4, T3, T2].map(lower));
  assert.equal(w.rpc.calls.length, 0, 'no read while the choice stands');
  assert.deepEqual(await choose(w, cfg(), T0 + 7 * DAY), [], 'nothing traded in the day before');
  assert.ok(logQueries(w.rpc).length > 0, 'chosen again');
  const t4 = await mongo.db.collection('corpus_tokens').findOne({ _id: lower(T4) });
  assert.deepEqual([t4.active, t4.cursor], [false, 290_000]);
});

test('LEARN_CORPUS_TOKENS replaces the choice: the listed launches in order, without the own token, nothing counted', async () => {
  const w = market();
  await scanned(w);
  const config = cfg({ corpusTokens: [T6, T5, T8, OWN].map(lower) });
  const corpus = await choose(w, config);
  assert.deepEqual(ids(corpus), [T6, T5, T8].map(lower));
  assert.ok(corpus.every((t) => t.reason === 'listed' && t.swaps24h === null && t.hook === lower(A.hook)));
  assert.deepEqual([corpus[2].quote, corpus[2].quoteIsCurrency0, corpus[2].quoteDecimals], [ZeroAddress, true, 18], 'HYPE: 18 decimals, no read');
  assert.equal(logQueries(w.rpc).length, 0, 'no swap was counted');
  w.rpc.calls.length = 0;
  assert.deepEqual(ids(await choose(w, config)), [T6, T5, T8].map(lower));
  assert.equal(w.rpc.calls.length, 0, 'the same list: kept as it is');
  await assert.rejects(choose(w, cfg({ corpusTokens: [lower(tokenAt(99))] })), /LEARN_CORPUS_TOKENS: 0xc0[0-9a-f]+ not among the Montra launches/);
  await assert.rejects(choose(w, cfg({ corpusTokens: [lower(T7)] })), /hook Montra's registry does not name/);
});

test('backfillCorpus reads each corpus token\'s window into corpus_swaps with poolId, trader, liquidity and tick', async () => {
  const w = market();
  await chosen(w);
  assert.deepEqual(await backfillCorpus({ rpc: w.rpc, db: mongo.db, config: cfg(), toBlock: T0, nowSec: NOW }), { tokens: 3, swaps: 22, gaps: [] });
  assert.deepEqual([await poolCount(T4), await poolCount(T3), await poolCount(T2)], [8, 7, 7]);
  assert.equal(await mongo.db.collection('corpus_swaps').countDocuments({ blockNumber: 120_500 }), 0, 'before the window');
  const t2 = w.launches.find((l) => l.token === T2);
  const rows = await mongo.db.collection('corpus_swaps').find({ poolId: poolIdOf(T2) }).sort({ blockNumber: 1 }).toArray();
  assert.deepEqual(rows.map((r) => [r.txHash, r.logIndex, r.side, r.trader, r.liquidity, r.tick]),
    t2.swaps.map((s) => [s.txHash, s.logIndex, s.side, lower(TRADER), s.liquidity.toString(), s.tick]));
  assert.deepEqual((await activeCorpus(mongo.db)).map((t) => t.cursor), [T0, T0, T0]);
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 0, 'nothing written to the own swaps');
});

test('a later backfill reads only the blocks after each cursor', async () => {
  const w = market();
  await chosen(w);
  await backfillCorpus({ rpc: w.rpc, db: mongo.db, config: cfg(), toBlock: T0, nowSec: NOW });
  w.rpc.calls.length = 0;
  assert.deepEqual(await backfillCorpus({ rpc: w.rpc, db: mongo.db, config: cfg(), toBlock: T0, nowSec: NOW }), { tokens: 3, swaps: 0, gaps: [] });
  assert.equal(logQueries(w.rpc).length, 0);
  const T1 = T0 + 60_000;
  assert.deepEqual(await backfillCorpus({ rpc: w.rpc, db: mongo.db, config: cfg(), toBlock: T1, nowSec: timeOf(T1) }), { tokens: 3, swaps: 2, gaps: [] });
  assert.ok(logQueries(w.rpc).every((q) => q.from > T0 && q.to <= T1));
  assert.equal(await poolCount(T4), 10);
});

test('a backfill out of calls records each token\'s gap at its cursor, and the next one carries on', async () => {
  const w = market();
  await chosen(w);
  const short = await backfillCorpus({ rpc: w.rpc, db: mongo.db, config: cfg(), toBlock: T0, nowSec: NOW, maxCalls: 30 });
  assert.equal(short.gaps.length, 3);
  for (const g of short.gaps) {
    const t = await mongo.db.collection('corpus_tokens').findOne({ _id: g.token });
    assert.deepEqual(g, { token: t._id, poolId: t.poolId, fromBlock: t.cursor + 1, toBlock: T0, reason: 'budget' });
  }
  const rest = await backfillCorpus({ rpc: w.rpc, db: mongo.db, config: cfg(), toBlock: T0, nowSec: NOW });
  assert.deepEqual(rest.gaps, []);
  assert.equal(short.swaps + rest.swaps, 22);
  assert.equal(await mongo.db.collection('corpus_swaps').countDocuments(), 22);
});

test('a transaction the node does not return stops only that token, at its block, as a gap', async () => {
  const w = market();
  await chosen(w);
  w.unknownTx.add(w.launches.find((l) => l.token === T3).swaps.find((s) => s.block === 150_020).txHash);
  const out = await backfillCorpus({ rpc: w.rpc, db: mongo.db, config: cfg(), toBlock: T0, nowSec: NOW });
  assert.deepEqual(out.gaps, [{ token: lower(T3), poolId: poolIdOf(T3), fromBlock: 150_020, toBlock: T0, reason: 'stuck' }]);
  assert.equal((await mongo.db.collection('corpus_tokens').findOne({ _id: lower(T3) })).cursor, 150_019);
  assert.deepEqual([await poolCount(T4), await poolCount(T3), await poolCount(T2)], [8, 2, 7]);
  assert.equal(out.swaps, 17);
});

// What stage 1 left: the agent's own rows from block 250,000 on, without liquidity or tick, and its
// state with the ingest cursor and the trading address.
async function stage1(w) {
  const own = w.launches.find((l) => l.token === OWN);
  await mongo.db.collection('swaps').insertMany(own.swaps.filter((s) => s.block >= 250_000).map((s) => ({
    txHash: s.txHash, logIndex: s.logIndex, blockNumber: s.block, blockTime: timeOf(s.block), trader: lower(s.trader), side: s.side, ours: false,
  })));
  await mongo.db.collection('state').insertOne({ _id: 'agent', ingestCursor: 270_000, info: { tradingAddress: WALLET } });
  return resolvePool(w.rpc, { registry: A.registry, token: OWN });
}

test('backfillOwn reads the own pool from its launch to the agent\'s first swap, and fills liquidity on stage 1 rows', async () => {
  const w = market();
  await scanned(w);
  const poolInfo = await stage1(w);
  w.rpc.calls.length = 0;
  assert.deepEqual(await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 }), { swaps: 3, filled: 2, launchBlock: 100_000 });
  const own = w.launches.find((l) => l.token === OWN);
  const rows = await mongo.db.collection('swaps').find({}).sort({ blockNumber: 1 }).toArray();
  assert.deepEqual(rows.map((r) => [r.txHash, r.liquidity, r.tick, r.sqrtPriceX96, r.lpFeePips]),
    own.swaps.map((s) => [s.txHash, s.liquidity.toString(), s.tick, s.sqrtPriceX96.toString(), s.lpFee]), 'each stage 1 row filled from its own Swap log, its LP fee too');
  assert.deepEqual(rows.slice(-2).map((r) => r.lpFeePips), [0, 3000]);
  assert.deepEqual(rows.map((r) => r.ours), [false, true, false, false, false], 'the trading wallet\'s swap is ours');
  assert.ok(logQueries(w.rpc).every((q) => q.topics[1] === poolInfo.poolId && q.from >= 100_000 && q.to <= 260_000));
  assert.deepEqual(await mongo.db.collection('state').findOne({ _id: 'agent' }), { _id: 'agent', ingestCursor: 270_000, info: { tradingAddress: WALLET } }, 'state untouched');
});

test('a second backfillOwn reads nothing: the span is done and every row has its liquidity', async () => {
  const w = market();
  await scanned(w);
  const poolInfo = await stage1(w);
  await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 });
  w.rpc.calls.length = 0;
  assert.deepEqual(await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 }), { swaps: 0, filled: 0, launchBlock: 100_000 });
  assert.equal(logQueries(w.rpc).length, 0);
});

test('a backfillOwn out of calls carries on from its cursor at the next call', async () => {
  const w = market();
  await scanned(w);
  const poolInfo = await stage1(w);
  const first = await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0, maxCalls: 1 });
  assert.equal(first.swaps, 3, 'the first span (100,000 … 109,999) holds all three');
  const job = await mongo.db.collection('corpus_launches').findOne({ _id: 'own_backfill' });
  assert.deepEqual([job.from, job.until, job.cursor], [100_000, 249_999, 109_999]);
  w.rpc.calls.length = 0;
  const next = await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 });
  assert.deepEqual(next, { swaps: 0, filled: 2, launchBlock: 100_000 });
  assert.ok(logQueries(w.rpc).filter((q) => q.to <= 249_999).every((q) => q.from >= 110_000), 'the span carried on from its cursor');
});

test('before the launch scan has seen the own token, backfillOwn only fills liquidity', async () => {
  const w = market();
  const poolInfo = await stage1(w);
  assert.deepEqual(await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 }), { swaps: 0, filled: 2, launchBlock: null });
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 2);
});

test('pruneCorpus deletes corpus swaps older than the window plus 7 days', async () => {
  const cutoff = NOW - (2 + 7) * DAY;
  await mongo.db.collection('corpus_swaps').insertMany([cutoff - 1, cutoff, NOW].map((blockTime, i) => ({ poolId: '0xp', txHash: `0x0${i}`, logIndex: 0, blockTime })));
  assert.equal(await pruneCorpus(mongo.db, cfg(), NOW), 1);
  assert.deepEqual((await mongo.db.collection('corpus_swaps').find({}).sort({ blockTime: 1 }).toArray()).map((s) => s.blockTime), [cutoff, NOW]);
});

test('rows no Swap log holds are marked tried and skipped, so they do not starve a later row', async () => {
  const w = market();
  const poolInfo = await stage1(w);
  const fake = [240_000, 241_000].map((blockNumber, i) => ({
    txHash: '0x' + (0xdead00 + i).toString(16).padStart(64, '0'), logIndex: 0, blockNumber, blockTime: timeOf(blockNumber), trader: lower(WALLET), side: 'buy', ours: false,
  }));
  await mongo.db.collection('swaps').insertMany(fake);
  const run = () => backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0, maxRows: 2 });
  assert.equal((await run()).filled, 0, 'the 2 oldest rows are no pool log: nothing to fill');
  assert.deepEqual((await mongo.db.collection('swaps').find({ fillTried: true }).toArray()).map((r) => r.blockNumber).sort(), [240_000, 241_000]);
  assert.equal((await run()).filled, 2, 'the next call reaches the fillable rows');
  assert.equal(await mongo.db.collection('swaps').countDocuments({ fillTried: true }), 2, 'filled rows are not marked');
  assert.equal(await mongo.db.collection('swaps').countDocuments({ liquidity: { $exists: true } }), 2);
});

test('a span the scan did not finish marks nothing tried', async () => {
  const w = market({ logCap: 1 }); // a query holding 2 logs is refused and split, one query more each time
  const poolInfo = await stage1(w);
  await mongo.db.collection('swaps').insertOne({ txHash: '0x' + 'cd'.repeat(32), logIndex: 0, blockNumber: 240_000, blockTime: timeOf(240_000), trader: lower(WALLET), side: 'buy', ours: false });
  const out = await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0, maxCalls: 2 });
  assert.equal(logQueries(w.rpc).length, 2, 'the span needed more than the 2 queries the budget allowed');
  assert.equal(out.filled, 1, 'the half it read was filled');
  assert.equal(await mongo.db.collection('swaps').countDocuments({ fillTried: true }), 0, 'unread rows are not marked: the span was not read completely');
  w.rpc.calls.length = 0;
  await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 });
  assert.deepEqual((await mongo.db.collection('swaps').find({ fillTried: true }).toArray()).map((r) => r.blockNumber), [240_000], 'a complete read marks the row no log holds');
});

// Montra's busy answer (no data) for a log query over more than `over` blocks: scanLogs halves the range.
const busyOver = (rpc, over) => overlayRpc(rpc, {
  eth_getLogs: ([f], next) => (num(f.toBlock) - num(f.fromBlock) + 1 > over
    ? Promise.reject(new RpcError({ code: -32005, message: 'this RPC is busy; try again in a second' }))
    : next()),
});

test('a span the node was too busy to read in full marks nothing tried, and a single busy block fails the fill', async () => {
  const w = market();
  const poolInfo = await stage1(w);
  await mongo.db.collection('swaps').insertOne({ txHash: '0x' + 'cd'.repeat(32), logIndex: 0, blockNumber: 240_000, blockTime: timeOf(240_000), trader: lower(WALLET), side: 'buy', ours: false });
  // The span is 240,000 to 260,000: busy, then 240,000-249,999 (its lower half cut to the 10,000-block
  // window) read; the budget ends there, before 250,000 and 260,000.
  const busy = busyOver(w.rpc, 10_000);
  const out = await backfillOwn({ rpc: busy, db: mongo.db, config: cfg(), poolInfo, toBlock: T0, maxCalls: 2 });
  assert.equal(logQueries(busy).length, 2);
  assert.equal(out.filled, 0, 'neither stored swap\'s range was read');
  assert.equal(await mongo.db.collection('swaps').countDocuments({ fillTried: true }), 0, 'unread rows are not marked: the span was not read completely');
  // A node too busy even for one block: the scan throws, and nothing is marked.
  await assert.rejects(backfillOwn({ rpc: busyOver(w.rpc, 0), db: mongo.db, config: cfg(), poolInfo, toBlock: T0 }), /busy/);
  assert.equal(await mongo.db.collection('swaps').countDocuments({ fillTried: true }), 0);
  // With the budget to finish, the halved ranges read the whole span.
  const done = await backfillOwn({ rpc: busyOver(w.rpc, 10_000), db: mongo.db, config: cfg(), poolInfo, toBlock: T0 });
  assert.equal(done.filled, 2);
  assert.deepEqual((await mongo.db.collection('swaps').find({ fillTried: true }).toArray()).map((r) => r.blockNumber), [240_000], 'a complete read marks the row no log holds');
});

test('a row stored with a liquidity but no LP fee gets its lpFeePips from the next backfillOwn', async () => {
  const w = market();
  const poolInfo = await stage1(w);
  const own = w.launches.find((l) => l.token === OWN);
  const s = own.swaps.find((x) => x.block === 260_000);
  await mongo.db.collection('swaps').updateOne({ blockNumber: 260_000 }, { $set: { liquidity: s.liquidity.toString(), tick: s.tick, sqrtPriceX96: s.sqrtPriceX96.toString() } });
  assert.deepEqual(await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 }), { swaps: 0, filled: 2, launchBlock: null });
  const rows = await mongo.db.collection('swaps').find({}).sort({ blockNumber: 1 }).toArray();
  assert.deepEqual(rows.map((r) => r.lpFeePips), [0, 3000]);
  assert.deepEqual(rows.map((r) => r.liquidity), own.swaps.slice(-2).map((x) => x.liquidity.toString()), 'the same liquidity back');
  w.rpc.calls.length = 0;
  assert.equal((await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 })).filled, 0);
  assert.equal(logQueries(w.rpc).length, 0, 'a row with both is not read again');
});

test('backfillOwn that cannot go on says where it is stuck', async () => {
  const w = market();
  await scanned(w);
  const poolInfo = await stage1(w);
  const own = w.launches.find((l) => l.token === OWN);
  w.unknownTx.add(own.swaps.find((s) => s.block === 100_500).txHash);
  const out = await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 });
  assert.deepEqual(out.stuck, { fromBlock: 100_500 });
  assert.equal(out.swaps, 1, 'the swap before it was stored');
  const done = await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 });
  assert.deepEqual(done.stuck, { fromBlock: 100_500 }, 'and it still is, next call');
  w.unknownTx.clear();
  assert.equal((await backfillOwn({ rpc: w.rpc, db: mongo.db, config: cfg(), poolInfo, toBlock: T0 })).stuck, undefined, 'a call that finishes carries none');
});

test('an automatic choice skips a launch whose tokenView reverts, and a listed corpus naming it still throws', async () => {
  const w = market();
  w.launches.find((l) => l.token === T3).revertView = true;
  await scanned(w);
  const warned = [];
  const out = await chooseCorpus({ rpc: w.rpc, db: mongo.db, config: cfg(), ownToken: OWN, ownQuote: A.montra, nowSec: NOW, toBlock: T0, log: { warn: (m) => warned.push(m) } });
  assert.deepEqual(ids(out), [T4, T2].map(lower), 'T3 is skipped, the others are chosen');
  assert.equal(warned.length, 1);
  assert.ok(warned[0].includes(lower(T3)), 'the skipped launch is logged');
  await assert.rejects(choose(w, cfg({ corpusTokens: [T3, T4].map(lower) })), /execution reverted/);
});

test('a launch whose read fails for any other reason than a revert fails the choice and leaves the corpus as it was', async () => {
  const w = market();
  await scanned(w);
  assert.deepEqual(ids(await choose(w, cfg({ corpusTokens: [T6, T5].map(lower) }))), [T6, T5].map(lower));
  w.launches.find((l) => l.token === T3).failView = true;
  await assert.rejects(choose(w), /service unavailable/);
  assert.deepEqual(ids(await activeCorpus(mongo.db)), [T6, T5].map(lower), 'the corpus was not rewritten or deactivated');
});

test('only 3 x corpusSize candidates are described and counted', async () => {
  const w = market();
  await scanned(w);
  // Active today, own quote first: T7 (9; unknown hook), T4 (8), T6 (3), then T3 (2) and, on another quote, T2 (7).
  const out = await choose(w, cfg({ corpusSize: 1, corpusMinSwapsDay: 100 }));
  assert.deepEqual(out, [], 'none has 200 swaps');
  assert.deepEqual([T4, T6].map((t) => naming(w.rpc, t).length > 0), [true, true]);
  assert.deepEqual([T3, T2, T7].map((t) => naming(w.rpc, t).length), [0, 0, 0], 'the 4th and 5th are not counted, the unknown hook never is');
  const tokenViews = w.rpc.calls.filter((c) => c.method === 'eth_call' && c.params[0].data.startsWith(LENS.getFunction('tokenView').selector));
  assert.equal(tokenViews.length, 3, 'exactly 3 x corpusSize candidates were described');
});

test('changing LEARN_CORPUS_TOKENS between two calls replaces the corpus, and the old tokens turn inactive', async () => {
  const w = market();
  await scanned(w);
  assert.deepEqual(ids(await choose(w, cfg({ corpusTokens: [T6, T5].map(lower) }))), [T6, T5].map(lower));
  assert.deepEqual(ids(await choose(w, cfg({ corpusTokens: [T5, T8].map(lower) }))), [T5, T8].map(lower));
  const all = await mongo.db.collection('corpus_tokens').find({}).sort({ _id: 1 }).toArray();
  assert.deepEqual(all.map((t) => [t._id, t.active]), [[lower(T5), true], [lower(T6), false], [lower(T8), true]]);
  assert.deepEqual(ids(await activeCorpus(mongo.db)), [T5, T8].map(lower));
  assert.deepEqual(ids(await choose(w, cfg())), [T4, T3, T2].map(lower), 'no list: the automatic choice replaces the listed one');
  assert.equal((await mongo.db.collection('corpus_tokens').findOne({ _id: lower(T5) })).active, false);
});
