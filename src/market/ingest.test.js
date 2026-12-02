'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getAddress, toQuantity } = require('ethers');
const { ingestSwaps, MAX_BLOCKS } = require('./ingest');
const { resolvePool } = require('./pool');
const { POOL_MANAGER, HOOK } = require('../montra/abi');
const { A } = require('../../test/helpers/montra');
const { poolWorld, POOL_ID, TOKEN_ADDR, BLOCK0, timeOf } = require('../../test/helpers/pool');
const { RpcError } = require('../rpc/client');
const { startMongo } = require('../../test/helpers/mongo');

let mongo;
test.before(async () => { mongo = await startMongo(); });
test.after(async () => { if (mongo) await mongo.stop(); });
test.beforeEach(async () => {
  await mongo.db.collection('swaps').deleteMany({});
  await mongo.db.collection('corpus_swaps').deleteMany({});
});

const WALLET = '0x00000000000000000000000000000000000000AA';
const STRANGER = '0x00000000000000000000000000000000000000bb';
const E15 = 10n ** 15n;
const E18 = 10n ** 18n;
const tx = (n) => '0x' + n.toString(16).padStart(64, '0');
const at = (block, index, hash) => ({ blockNumber: toQuantity(block), logIndex: toQuantity(index), transactionHash: hash, removed: false });

// The pool's quote (MONTRA) is currency0: a buy pays amount0 in (negative) and takes amount1 out.
// Its `fee` is v4's own swap fee, the pool's LP fee (docs 1150): 1% unless a test says otherwise.
function swapLog({ block, index, hash, amount0, amount1, sqrtPriceX96 = 2n * 2n ** 96n, liquidity = 10n ** 20n, tick = -600, fee = 10_000 }) {
  const ev = POOL_MANAGER.encodeEventLog('Swap', [POOL_ID, A.router, amount0, amount1, sqrtPriceX96, liquidity, tick, fee]);
  return { address: A.poolManager, topics: ev.topics, data: ev.data, ...at(block, index, hash) };
}
function feeLog({ block, index, hash, zeroForOne, fee, protocolPart }) {
  const ev = HOOK.encodeEventLog('FeeAccrued', [POOL_ID, zeroForOne, -1000n, fee, protocolPart]);
  return { address: A.hook, topics: ev.topics, data: ev.data, ...at(block, index, hash) };
}
const buy = (block, index, hash, q = E18, t = 4n * E18) => swapLog({ block, index, hash, amount0: -q, amount1: t });
const sell = (block, index, hash, q = E18, t = 4n * E18) => swapLog({ block, index, hash, amount0: q, amount1: -t });

async function world({ logs = [], from = {}, latest = BLOCK0 + 100 } = {}) {
  const w = poolWorld({ latest, extra: {
    eth_getLogs: ([f]) => logs.filter((l) => getAddress(l.address) === getAddress(f.address) && l.topics[0] === f.topics[0] && l.topics[1] === f.topics[1]
      && num(l.blockNumber) >= num(f.fromBlock) && num(l.blockNumber) <= num(f.toBlock)),
    eth_getTransactionByHash: ([h]) => (from[h] ? { hash: h, from: from[h], blockNumber: '0x1' } : null),
  } });
  const poolInfo = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  w.rpc.calls.length = 0;
  return { rpc: w.rpc, poolInfo };
}
const num = (h) => Number(BigInt(h));
const lookups = (rpc) => rpc.calls.filter((c) => c.method === 'eth_getTransactionByHash').map((c) => c.params[0]);

test('pairs each Swap with its FeeAccrued in the same transaction and stores buys and sells', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({
    logs: [
      // A buy: the hook takes its fee before the swap, so FeeAccrued comes first.
      feeLog({ block: b, index: 3, hash: tx(1), zeroForOne: true, fee: 10n * E15, protocolPart: 3n * E15 }),
      buy(b, 4, tx(1), 990n * E15, 3960n * E15),
      // A sell: the fee is taken after the swap.
      sell(b + 1, 0, tx(2), 500n * E15, 2n * E18),
      feeLog({ block: b + 1, index: 1, hash: tx(2), zeroForOne: false, fee: 5n * E15, protocolPart: E15 }),
    ],
    from: { [tx(1)]: WALLET, [tx(2)]: STRANGER },
  });
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, ourAddress: WALLET, fromBlock: BLOCK0, toBlock: BLOCK0 + 5 });
  const common = { priceAfter: 0.25, liquidity: '100000000000000000000', tick: -600, sqrtPriceX96: '158456325028528675187087900672', lpFeePips: 10_000 };
  assert.deepEqual(out.swaps, [
    { txHash: tx(1), logIndex: 4, blockNumber: b, blockTime: timeOf(b), trader: WALLET.toLowerCase(), side: 'buy',
      quoteRaw: (990n * E15).toString(), tokenRaw: (3960n * E15).toString(), quote: 0.99, token: 3.96, ...common,
      feeRaw: (10n * E15).toString(), protocolPartRaw: (3n * E15).toString(), ours: true, oursBy: 'trading' },
    { txHash: tx(2), logIndex: 0, blockNumber: b + 1, blockTime: timeOf(b + 1), trader: STRANGER.toLowerCase(), side: 'sell',
      quoteRaw: (500n * E15).toString(), tokenRaw: (2n * E18).toString(), quote: 0.5, token: 2, ...common,
      feeRaw: (5n * E15).toString(), protocolPartRaw: E15.toString(), ours: false },
  ]);
  assert.equal(out.cursor, BLOCK0 + 5);
  const stored = await mongo.db.collection('swaps').find({}, { projection: { _id: 0 } }).sort({ blockNumber: 1 }).toArray();
  assert.deepEqual(stored, out.swaps);
});

test('two swaps in one transaction pair in order, and a transaction whose fees do not match gets none', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({
    logs: [
      // Buy then sell in one transaction: FeeAccrued(buy), Swap(buy), Swap(sell), FeeAccrued(sell).
      feeLog({ block: b, index: 0, hash: tx(1), zeroForOne: true, fee: 7n, protocolPart: 1n }),
      buy(b, 1, tx(1)),
      sell(b, 2, tx(1)),
      feeLog({ block: b, index: 3, hash: tx(1), zeroForOne: false, fee: 9n, protocolPart: 2n }),
      // A swap with no FeeAccrued at all.
      buy(b, 4, tx(2)),
      // A removed (reorged) log is ignored.
      { ...buy(b, 5, tx(3)), removed: true },
    ],
    from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER, [tx(3)]: STRANGER },
  });
  const { swaps } = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b });
  assert.deepEqual(swaps.map((s) => [s.logIndex, s.side, s.feeRaw, s.protocolPartRaw]), [
    [1, 'buy', '7', '1'],
    [2, 'sell', '9', '2'],
    [4, 'buy', null, null],
  ]);
  assert.ok(swaps.every((s) => s.ours === false), 'no wallet given: nothing is ours');
});

test('a range over 10,000 blocks is read whole, in queries within the indexed 100,000-block limit', async () => {
  const { rpc, poolInfo } = await world({ latest: 30_000 });
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: 1, toBlock: 25_000 });
  assert.deepEqual(out, { swaps: [], cursor: 25_000, stuck: null });
  const ranges = (address) => rpc.calls.filter((c) => c.method === 'eth_getLogs' && getAddress(c.params[0].address) === address)
    .map((c) => [num(c.params[0].fromBlock), num(c.params[0].toBlock)]);
  assert.deepEqual(ranges(A.poolManager), [[1, 25_000]]);
  assert.deepEqual(ranges(A.hook), [[1, 25_000]]);
  assert.equal(MAX_BLOCKS, 10_000, 'the window callers ingest at once');
  const q = rpc.calls.find((c) => c.method === 'eth_getLogs').params[0];
  assert.equal(q.topics[1], POOL_ID, 'filtered by the pool id (topic 1)');
});

test('ingesting the same range twice stores each swap once', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({ logs: [buy(b, 0, tx(1)), sell(b + 1, 0, tx(2))], from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER } });
  await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 1 });
  const again = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 1 });
  assert.equal(again.cursor, b + 1);
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 2);
});

test('at most maxTxLookups transactions are looked up; the cursor stops before the first swap left over', async () => {
  const b = BLOCK0 + 1;
  const logs = [buy(b, 0, tx(1)), buy(b + 1, 0, tx(2)), sell(b + 1, 1, tx(2)), buy(b + 2, 0, tx(3))];
  const { rpc, poolInfo } = await world({ logs, from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER, [tx(3)]: STRANGER } });
  const first = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 10, maxTxLookups: 2 });
  assert.deepEqual(first.swaps.map((s) => s.txHash), [tx(1), tx(2), tx(2)]);
  assert.equal(first.cursor, b + 1);
  assert.deepEqual(lookups(rpc), [tx(1), tx(2)], 'one lookup per transaction, never the third');
  const next = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: first.cursor + 1, toBlock: b + 10, maxTxLookups: 2 });
  assert.deepEqual(next.swaps.map((s) => s.txHash), [tx(3)]);
  assert.equal(next.cursor, b + 10);
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 4);
});

test('a block holding more transactions than the budget is still written whole, in batches of at most 50', async () => {
  const b = BLOCK0 + 1;
  const logs = Array.from({ length: 60 }, (_, i) => buy(b, i, tx(i + 1)));
  logs.push(buy(b + 1, 0, tx(61)));
  const from = Object.fromEntries(Array.from({ length: 61 }, (_, i) => [tx(i + 1), STRANGER]));
  const { rpc, poolInfo } = await world({ logs, from });
  const sizes = [];
  const inner = rpc.batch;
  rpc.batch = async (reqs) => { sizes.push(reqs.length); return inner(reqs); };
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 5, maxTxLookups: 1 });
  assert.equal(out.swaps.length, 60);
  assert.ok(out.swaps.every((s) => s.blockNumber === b));
  assert.equal(out.cursor, b);
  assert.deepEqual(sizes, [50, 10, 1], 'traders in 50 + 10, then the one block time');
});

test('a transaction the node does not return yet stops the cursor before its block', async () => {
  const b = BLOCK0 + 1;
  const logs = [buy(b, 0, tx(1)), sell(b + 1, 0, tx(2)), buy(b + 2, 0, tx(3))];
  const { rpc, poolInfo } = await world({ logs, from: { [tx(1)]: STRANGER, [tx(3)]: STRANGER } }); // tx(2) unknown
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 5 });
  assert.deepEqual(out.swaps.map((s) => s.txHash), [tx(1)]);
  assert.equal(out.cursor, b);
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 1);
  assert.deepEqual(out.stuck, { block: b + 1, reason: `the node returned no transaction for ${tx(2)}` });
});

test('a block time on the log spares the block read', async () => {
  const b = BLOCK0 + 1;
  const log = { ...buy(b, 0, tx(1)), blockTimestamp: toQuantity(1_900_000_000) };
  const { rpc, poolInfo } = await world({ logs: [log], from: { [tx(1)]: STRANGER } });
  const { swaps } = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b });
  assert.equal(swaps[0].blockTime, 1_900_000_000);
  assert.equal(rpc.calls.filter((c) => c.method === 'eth_getBlockByNumber').length, 0);
});

test('fromBlock past toBlock reads nothing and keeps the cursor', async () => {
  const { rpc, poolInfo } = await world();
  assert.deepEqual(await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: BLOCK0 + 6, toBlock: BLOCK0 + 5 }), { swaps: [], cursor: BLOCK0 + 5, stuck: null });
  assert.equal(rpc.calls.length, 0);
});

test('a swap keeps the Swap event\'s liquidity and sqrtPriceX96 (decimal strings), tick and LP fee (numbers)', async () => {
  const b = BLOCK0 + 1;
  const uint128Max = 2n ** 128n - 1n;
  const uint160Max = 2n ** 160n - 1n;
  const { rpc, poolInfo } = await world({
    logs: [
      swapLog({ block: b, index: 0, hash: tx(1), amount0: -E18, amount1: 4n * E18, liquidity: uint128Max, tick: -8388608, sqrtPriceX96: uint160Max, fee: 0 }),
      swapLog({ block: b + 1, index: 0, hash: tx(2), amount0: E18, amount1: -4n * E18, liquidity: 5n, tick: 887271, fee: 3000 }),
      swapLog({ block: b + 2, index: 0, hash: tx(3), amount0: E18, amount1: -4n * E18, fee: 1_000_000 }), // v4's MAX_LP_FEE
    ],
    from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER, [tx(3)]: STRANGER },
  });
  const { swaps } = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 2 });
  assert.deepEqual(swaps.map((s) => [s.liquidity, s.tick]), [[uint128Max.toString(), -8388608], ['5', 887271], ['100000000000000000000', -600]]);
  assert.equal(swaps[0].sqrtPriceX96, uint160Max.toString(), 'no precision lost to a JS number');
  assert.equal(swaps[1].sqrtPriceX96, (2n * 2n ** 96n).toString());
  assert.equal(typeof swaps[0].liquidity, 'string');
  assert.equal(typeof swaps[0].tick, 'number');
  // The pool's LP fee in pips (Swap's `fee`, docs 1150): zero below the LP line, the tier's past it.
  assert.deepEqual(swaps.map((s) => s.lpFeePips), [0, 3000, 1_000_000]);
  const stored = await mongo.db.collection('swaps').find({}, { projection: { _id: 0 } }).sort({ blockNumber: 1 }).toArray();
  assert.deepEqual(stored.map((s) => [s.liquidity, s.tick, s.sqrtPriceX96, s.lpFeePips]), swaps.map((s) => [s.liquidity, s.tick, s.sqrtPriceX96, s.lpFeePips]));
});

test('collection and extra send each swap, with the extra fields, to another collection', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({ logs: [buy(b, 0, tx(1)), sell(b + 1, 0, tx(2))], from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER } });
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 1, collection: 'corpus_swaps', extra: { poolId: POOL_ID } });
  assert.equal(out.cursor, b + 1);
  assert.ok(out.swaps.every((s) => s.poolId === POOL_ID), 'the returned swaps carry the extra fields');
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 0, 'the own collection is untouched');
  const stored = await mongo.db.collection('corpus_swaps').find({}, { projection: { _id: 0 } }).sort({ blockNumber: 1 }).toArray();
  assert.deepEqual(stored, out.swaps);
  assert.deepEqual(stored.map((s) => [s.poolId, s.side, s.liquidity, s.tick]), [
    [POOL_ID, 'buy', '100000000000000000000', -600],
    [POOL_ID, 'sell', '100000000000000000000', -600],
  ]);
  await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 1, collection: 'corpus_swaps', extra: { poolId: POOL_ID } });
  assert.equal(await mongo.db.collection('corpus_swaps').countDocuments(), 2, 'a second read stores nothing twice');
});

test('the same transaction and log index under two poolIds are two corpus rows', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({ logs: [buy(b, 0, tx(1))], from: { [tx(1)]: STRANGER } });
  for (const poolId of ['0xaa', '0xbb']) {
    await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b, collection: 'corpus_swaps', extra: { poolId } });
  }
  const rows = await mongo.db.collection('corpus_swaps').find({}).sort({ poolId: 1 }).toArray();
  assert.deepEqual(rows.map((r) => r.poolId), ['0xaa', '0xbb']);
});

test('a range over 100,000 blocks is cut into queries of at most 100,000 blocks', async () => {
  const { rpc, poolInfo } = await world({ latest: 130_000 });
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: 1, toBlock: 100_001 });
  assert.equal(out.cursor, 100_001);
  const ranges = rpc.calls.filter((c) => c.method === 'eth_getLogs' && getAddress(c.params[0].address) === A.poolManager)
    .map((c) => [num(c.params[0].fromBlock), num(c.params[0].toBlock)]);
  assert.deepEqual(ranges, [[1, 100_000], [100_001, 100_001]]);
});

test('swaps at blocks 10,000 and 10,001 (either side of a chunk boundary) come back in order and are stored', async () => {
  const { rpc, poolInfo } = await world({ logs: [sell(10_001, 0, tx(2)), buy(10_000, 0, tx(1))], from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER }, latest: 20_000 });
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: 1, toBlock: 15_000 });
  assert.deepEqual(out.swaps.map((s) => [s.blockNumber, s.side]), [[10_000, 'buy'], [10_001, 'sell']]);
  assert.equal(out.cursor, 15_000);
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 2);
});

test('a lookup budget that cuts in a later chunk stops the cursor before the cut block', async () => {
  const { rpc, poolInfo } = await world({ logs: [buy(10_000, 0, tx(1)), buy(10_001, 0, tx(2))], from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER }, latest: 20_000 });
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: 1, toBlock: 15_000, maxTxLookups: 1 });
  assert.deepEqual(out.swaps.map((s) => s.blockNumber), [10_000]);
  assert.equal(out.cursor, 10_000);
  assert.equal(out.stuck, null, 'a budget cut is not a stuck cursor');
});

test('a swap with a zero quote amount takes its side from the direction its FeeAccrued implies, for both pairings', async () => {
  const b = BLOCK0 + 1;
  // Quote is currency0 (the pool as built): amount0 0 and the token out is zeroForOne, a buy.
  const first = await world({
    logs: [feeLog({ block: b, index: 0, hash: tx(1), zeroForOne: true, fee: 1n, protocolPart: 0n }), swapLog({ block: b, index: 1, hash: tx(1), amount0: 0n, amount1: E18 })],
    from: { [tx(1)]: STRANGER },
  });
  const out = await ingestSwaps({ rpc: first.rpc, db: mongo.db, poolInfo: first.poolInfo, fromBlock: b, toBlock: b });
  assert.deepEqual(out.swaps.map((s) => [s.side, s.feeRaw]), [['buy', '1']]);
  // Quote is currency1: amount1 0 and the token (currency0) out is oneForZero, a buy again.
  await mongo.db.collection('swaps').deleteMany({});
  const second = await world({
    logs: [feeLog({ block: b, index: 0, hash: tx(2), zeroForOne: false, fee: 2n, protocolPart: 0n }), swapLog({ block: b, index: 1, hash: tx(2), amount0: E18, amount1: 0n })],
    from: { [tx(2)]: STRANGER },
  });
  const flipped = { ...second.poolInfo, quoteIsCurrency0: false };
  const out2 = await ingestSwaps({ rpc: second.rpc, db: mongo.db, poolInfo: flipped, fromBlock: b, toBlock: b });
  assert.deepEqual(out2.swaps.map((s) => [s.side, s.feeRaw]), [['buy', '2']]);
});

test('an item error on a transaction lookup writes nothing for its block, stops the cursor and says why', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({ logs: [buy(b, 0, tx(1)), buy(b + 1, 0, tx(2))], from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER } });
  const inner = rpc.batch;
  rpc.batch = async (reqs) => (await inner(reqs)).map((r, i) => (reqs[i].method === 'eth_getTransactionByHash' && reqs[i].params[0] === tx(2)
    ? { error: { code: -32000, message: 'missing trie node' } } : r));
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 5 });
  assert.deepEqual(out.swaps.map((s) => s.txHash), [tx(1)]);
  assert.equal(out.cursor, b);
  assert.equal(out.stuck.block, b + 1);
  assert.match(out.stuck.reason, /missing trie node/);
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 1);
});

test('a range ingested again looks up no trader for swaps already stored', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({ logs: [buy(b, 0, tx(1)), sell(b + 1, 0, tx(2))], from: { [tx(1)]: STRANGER, [tx(2)]: STRANGER } });
  const first = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 1 });
  assert.equal(lookups(rpc).length, 2);
  rpc.calls.length = 0;
  const again = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 1 });
  assert.deepEqual(lookups(rpc), []);
  assert.deepEqual(again.swaps.map((s) => [s.txHash, s.trader]), first.swaps.map((s) => [s.txHash, s.trader]));
  assert.equal(await mongo.db.collection('swaps').countDocuments(), 2);
});

test('the corpus read of stored traders names the poolId: another pool\'s row for the same transaction is not used', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({ logs: [buy(b, 0, tx(1))], from: { [tx(1)]: STRANGER } });
  const opts = { rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b, collection: 'corpus_swaps' };
  await ingestSwaps({ ...opts, extra: { poolId: '0xaa' } });
  rpc.calls.length = 0;
  await ingestSwaps({ ...opts, extra: { poolId: '0xaa' } });
  assert.deepEqual(lookups(rpc), [], 'the same pool: no lookup');
  await ingestSwaps({ ...opts, extra: { poolId: '0xbb' } });
  assert.deepEqual(lookups(rpc), [tx(1)], 'another pool: looked up');
});

test('extra never overwrites a swap\'s own fields, only adds the ones it lacks', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({ logs: [buy(b, 0, tx(1))], from: { [tx(1)]: STRANGER } });
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b, extra: { txHash: 'x', poolId: 'p' } });
  assert.equal(out.swaps[0].txHash, tx(1));
  assert.equal(out.swaps[0].poolId, 'p');
});

test('an answer of too many logs is split until the node takes it', async () => {
  const b = BLOCK0 + 1;
  const logs = Array.from({ length: 6 }, (_, i) => buy(b + i, 0, tx(i + 1)));
  const from = Object.fromEntries(logs.map((l, i) => [tx(i + 1), STRANGER]));
  const { rpc, poolInfo } = await world({ logs, from });
  const inner = rpc.call;
  rpc.call = async (method, params) => {
    const found = await inner(method, params);
    if (method === 'eth_getLogs' && found.length > 3) throw new RpcError({ code: -32602, message: 'query returned more than 3 results: ask for a smaller range' });
    return found;
  };
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 20 });
  assert.deepEqual(out.swaps.map((s) => s.txHash), logs.map((_, i) => tx(i + 1)));
  assert.equal(out.cursor, b + 20);
});

test('a node busy for every range fails the ingest after 5 busy answers, and nothing is stored', async () => {
  const b = BLOCK0 + 1;
  const { rpc, poolInfo } = await world({ logs: [buy(b, 0, tx(1))], from: { [tx(1)]: STRANGER } });
  const asked = new Map(); // address → log queries
  const inner = rpc.call;
  rpc.call = async (method, params) => {
    if (method !== 'eth_getLogs') return inner(method, params);
    const a = getAddress(params[0].address);
    asked.set(a, (asked.get(a) || 0) + 1);
    throw new RpcError({ code: -32005, message: 'this RPC is busy; try again in a second' });
  };
  await assert.rejects(ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: b, toBlock: b + 99_999 }), /busy/);
  await new Promise((resolve) => setImmediate(resolve)); // the other event's scan, read beside it, ends too
  assert.deepEqual([...asked.values()], [5, 5], 'each event\'s scan: four halvings, then the fifth busy answer is thrown');
  assert.equal(await mongo.db.collection('swaps').countDocuments({}), 0);
});

test('a node busy above 20,000 blocks still serves a 100,000-block catch-up: the swaps are stored and the cursor moves', async () => {
  // Asked whole, each pending half over 20,000 blocks cost a busy answer of its own: the fifth threw
  // after half the span, every tick, and the cursor never moved.
  const swaps = [10_000, 45_000, 60_000, 95_000].map((at, i) => buy(at, 0, tx(i + 1)));
  const from = Object.fromEntries(swaps.map((_, i) => [tx(i + 1), STRANGER]));
  const { rpc, poolInfo } = await world({ logs: swaps, from, latest: 120_000 });
  const busy = new Map(); // address → busy answers
  const inner = rpc.call;
  rpc.call = async (method, params) => {
    if (method === 'eth_getLogs' && num(params[0].toBlock) - num(params[0].fromBlock) + 1 > 20_000) {
      const a = getAddress(params[0].address);
      busy.set(a, (busy.get(a) || 0) + 1);
      throw new RpcError({ code: -32005, message: 'this RPC is busy; try again in a second' });
    }
    return inner(method, params);
  };
  const out = await ingestSwaps({ rpc, db: mongo.db, poolInfo, fromBlock: 1, toBlock: 100_000 });
  assert.equal(out.cursor, 100_000);
  assert.deepEqual(out.swaps.map((s) => s.blockNumber), [10_000, 45_000, 60_000, 95_000]);
  assert.equal(await mongo.db.collection('swaps').countDocuments({}), 4);
  assert.deepEqual([...busy.values()], [3, 3], 'each event\'s scan: the halving chain alone (100,000, 50,000, 25,000)');
});

test('a swap marked ours records how (stage 3, Task 12 review): the trading address by default, or OURS_ADDRESS; others carry no mark', async () => {
  const b = BLOCK0 + 1;
  const logs = [buy(b, 1, tx(1)), sell(b, 2, tx(2))];
  const from = { [tx(1)]: WALLET, [tx(2)]: STRANGER };
  let w = await world({ logs, from });
  const byTrading = await ingestSwaps({ rpc: w.rpc, db: mongo.db, poolInfo: w.poolInfo, ourAddress: WALLET, fromBlock: b, toBlock: b });
  assert.deepEqual(byTrading.swaps.map((s) => [s.ours, s.oursBy]), [[true, 'trading'], [false, undefined]]);
  await mongo.db.collection('swaps').deleteMany({});
  w = await world({ logs, from });
  const byAddress = await ingestSwaps({ rpc: w.rpc, db: mongo.db, poolInfo: w.poolInfo, ourAddress: WALLET, oursBy: 'ours_address', fromBlock: b, toBlock: b });
  assert.deepEqual(byAddress.swaps.map((s) => [s.ours, s.oursBy]), [[true, 'ours_address'], [false, undefined]]);
  const stored = await mongo.db.collection('swaps').find({}, { projection: { _id: 0, ours: 1, oursBy: 1 } }).sort({ logIndex: 1 }).toArray();
  assert.deepEqual(stored, [{ ours: true, oursBy: 'ours_address' }, { ours: false }]);
  await assert.rejects(ingestSwaps({ rpc: w.rpc, db: mongo.db, poolInfo: w.poolInfo, ourAddress: WALLET, oursBy: 'someone', fromBlock: b, toBlock: b }), /oursBy/);
});
