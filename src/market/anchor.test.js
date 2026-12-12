'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { lastSwapBlock, createAnchorSeeder } = require('./anchor');
const { SWAP_TOPIC } = require('./ingest');

const POOL_MANAGER = '0x00000000000000000000000000000000000000aa';
const POOL_ID = `0x${'11'.repeat(32)}`;
const pool = { poolId: POOL_ID, addresses: { poolManager: POOL_MANAGER } };
const hex = (n) => `0x${n.toString(16)}`;

// A node holding Swap logs of the pool at the given blocks. `asked` lists each query's range.
function chain(swapBlocks, { fail = () => false } = {}) {
  const asked = [];
  return {
    asked,
    async call(method, [filter]) {
      assert.equal(method, 'eth_getLogs');
      assert.equal(filter.address, POOL_MANAGER);
      assert.deepEqual(filter.topics, [SWAP_TOPIC, POOL_ID]);
      const from = Number(BigInt(filter.fromBlock));
      const to = Number(BigInt(filter.toBlock));
      asked.push([from, to]);
      if (fail(asked.length)) throw new Error('rpc down');
      return swapBlocks.filter((b) => b >= from && b <= to).map((b) => ({ blockNumber: hex(b) }));
    },
  };
}

test('the newest swap block is found reading back from the head, 10,000 blocks a query', async () => {
  const rpc = chain([12_000, 15_000, 15_007]);
  assert.deepEqual(await lastSwapBlock(rpc, pool, { toBlock: 40_000 }), { block: 15_007, lowest: 10_001, queries: 3 });
  assert.deepEqual(rpc.asked, [[30_001, 40_000], [20_001, 30_000], [10_001, 20_000]]);
});

test('a read stops at its query budget and says where the next one carries on', async () => {
  const rpc = chain([5]);
  assert.deepEqual(await lastSwapBlock(rpc, pool, { toBlock: 40_000, maxQueries: 2 }), { block: null, lowest: 20_001, queries: 2 });
  assert.deepEqual(await lastSwapBlock(rpc, pool, { toBlock: 20_000, maxQueries: 5 }), { block: 5, lowest: 1, queries: 2 });
});

test('the seeder reads a few queries a tick, then stores the newest swap block once and is done', async () => {
  const rpc = chain([4_200]);
  const stored = [];
  const seeder = createAnchorSeeder({
    rpc, db: 'db', ourAddress: '0xme', queriesPerTick: 2,
    ingest: async (args) => { stored.push(args); return { swaps: [{}], cursor: args.toBlock }; },
  });
  assert.equal(await seeder.step(pool, { blockNumber: 35_000 }), null); // 35,000 down to 15,001
  assert.equal(seeder.done, false);
  assert.deepEqual(await seeder.step(pool, { blockNumber: 35_009 }), { seeded: true, block: 4_200 });
  assert.equal(seeder.done, true);
  assert.deepEqual(stored, [{ rpc, db: 'db', poolInfo: pool, ourAddress: '0xme', fromBlock: 4_200, toBlock: 4_200 }]);
  assert.deepEqual(rpc.asked, [[25_001, 35_000], [15_001, 25_000], [5_001, 15_000], [0, 5_000]]);
  assert.equal(await seeder.step(pool, { blockNumber: 35_020 }), null);
  assert.equal(rpc.asked.length, 4);
});

test('an ingest that stops short of the block stores nothing, and the next tick asks for that block again', async () => {
  const rpc = chain([90]);
  let short = true;
  const blocks = [];
  const seeder = createAnchorSeeder({
    rpc, db: 'db',
    ingest: async ({ fromBlock }) => { blocks.push(fromBlock); return { swaps: [], cursor: short ? fromBlock - 1 : fromBlock }; },
  });
  assert.equal(await seeder.step(pool, { blockNumber: 1000 }), null);
  short = false;
  assert.deepEqual(await seeder.step(pool, { blockNumber: 1010 }), { seeded: true, block: 90 });
  assert.deepEqual(blocks, [90, 90]);
  assert.equal(rpc.asked.length, 1); // the logs are not read again
});

test('a pool with no swap at all, or none within the query limit, is given up on once', async () => {
  const none = createAnchorSeeder({ rpc: chain([]), db: 'db', ingest: () => assert.fail('nothing to store') });
  assert.deepEqual(await none.step(pool, { blockNumber: 15_000 }), { gaveUp: true, lowest: 0 });
  assert.equal(none.done, true);
  const far = createAnchorSeeder({ rpc: chain([3]), db: 'db', queriesPerTick: 2, maxQueries: 3, ingest: () => assert.fail('never reached') });
  assert.equal(await far.step(pool, { blockNumber: 90_000 }), null);
  assert.deepEqual(await far.step(pool, { blockNumber: 90_000 }), { gaveUp: true, lowest: 60_001 });
  assert.equal(await far.step(pool, { blockNumber: 90_000 }), null);
});

test('a tick\'s reading stops when its time is up, and the next tick carries on under it', async () => {
  const rpc = chain([500]);
  let clock = 0;
  const timed = { ...rpc, call: async (...a) => { clock += 2000; return rpc.call(...a); } };
  const seeder = createAnchorSeeder({ rpc: timed, db: 'db', tickBudgetMs: 3000, now: () => clock, ingest: async ({ toBlock }) => ({ swaps: [{}], cursor: toBlock }) });
  assert.equal(await seeder.step(pool, { blockNumber: 40_000 }), null); // two queries: 4 s is past the 3 s
  assert.equal(rpc.asked.length, 2);
  assert.deepEqual(await seeder.step(pool, { blockNumber: 40_000 }), { seeded: true, block: 500 });
  assert.deepEqual(rpc.asked, [[30_001, 40_000], [20_001, 30_000], [10_001, 20_000], [1, 10_000]]);
});

test('a read that fails throws, and the next tick reads the same blocks again', async () => {
  const rpc = chain([25_050], { fail: (n) => n === 2 });
  const seeder = createAnchorSeeder({ rpc, db: 'db', ingest: async ({ toBlock }) => ({ swaps: [{}], cursor: toBlock }) });
  await assert.rejects(seeder.step(pool, { blockNumber: 40_000 }), /rpc down/);
  assert.deepEqual(await seeder.step(pool, { blockNumber: 40_000 }), { seeded: true, block: 25_050 });
  assert.deepEqual(rpc.asked, [[30_001, 40_000], [20_001, 30_000], [30_001, 40_000], [20_001, 30_000]]);
});
