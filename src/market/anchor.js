'use strict';
const { scanLogs, MAX_BLOCKS } = require('../learn/rpc');
const { ingestSwaps, SWAP_TOPIC } = require('./ingest');

// The price anchor of a fresh database (managed trading). The market step calls the swaps complete
// only once a stored swap left the price a pool read shows, so on a pool nobody trades a fresh
// start would wait for an outside swap that may never come: no quiet swap, and Module B in RISK
// (swaps_behind) for good. The seeder finds the pool's newest swap by reading its Swap logs
// backwards from the head, a few seconds a tick, and stores that block's swaps as any ingest does.
// It reads the chain only: the stored swap is the chain's, and the market step's own price check
// still decides whether the swaps are complete.

// 10,000 blocks a query: a provider's node refuses more (HTTP 413 from the read RPC at 20,000,
// measured 2026-12-13), though Montra's own allows 100,000 for an indexed topic. A query took 80 ms
// there and 2 s on Montra's, so a tick's reading stops at a time budget as well as a count: it
// stays well inside the agent's lease on either.
const QUERIES_PER_TICK = 50;
const TICK_BUDGET_MS = 3000;
const MAX_QUERIES = 5000; // in all (50 million blocks): past it the seeder gives up, and the agent waits for a swap as before

const num = (hex) => Number(BigInt(hex));

// The newest block at or under toBlock with a Swap of the pool, reading back at most maxQueries
// queries, and no further once `expired()` says the time is up (checked after each query).
// → { block, lowest, queries }: block is null when none was found; lowest is the lowest block read
// (the next call carries on under it), toBlock + 1 when nothing was read.
async function lastSwapBlock(rpc, poolInfo, { toBlock, maxQueries = QUERIES_PER_TICK, expired = null }) {
  let block = null;
  let lowest = toBlock + 1;
  if (toBlock < 0) return { block, lowest: 0, queries: 0 };
  const { queries } = await scanLogs(rpc, {
    address: poolInfo.addresses.poolManager, topics: [SWAP_TOPIC, poolInfo.poolId], fromBlock: 0, toBlock,
    maxBlocks: MAX_BLOCKS, descending: true, maxQueries,
    onRange: (logs, range) => {
      lowest = range.from;
      if (!logs.length) return Boolean(expired && expired());
      block = Math.max(...logs.map((l) => num(l.blockNumber)));
      return true;
    },
  });
  return { block, lowest, queries };
}

// One per agent run. step(read) is called on a tick that found no swap stored: it reads on from
// where the last call stopped and, once it has the block, stores its swaps. → what happened, for
// the log: null (nothing to say), or { seeded, block } / { gaveUp, lowest }. It throws what the RPC
// throws: the caller logs it, and the next tick reads the same blocks again.
function createAnchorSeeder({ rpc, db, ourAddress = null, queriesPerTick = QUERIES_PER_TICK, tickBudgetMs = TICK_BUDGET_MS, maxQueries = MAX_QUERIES, ingest = ingestSwaps, now = Date.now }) {
  let next = null; // the block the next read starts at, going down
  let found = null; // the newest swap's block, once known, until its swaps are stored
  let asked = 0;
  let done = false;
  return {
    get done() { return done; },
    async step(poolInfo, read) {
      if (done) return null;
      if (found === null) {
        if (next === null) next = read.blockNumber;
        const budget = Math.min(queriesPerTick, maxQueries - asked);
        const until = now() + tickBudgetMs;
        const r = await lastSwapBlock(rpc, poolInfo, { toBlock: next, maxQueries: budget, expired: () => now() >= until });
        asked += r.queries;
        next = r.lowest - 1;
        if (r.block === null) {
          if (next < 0 || asked >= maxQueries) { done = true; return { gaveUp: true, lowest: r.lowest }; }
          return null;
        }
        found = r.block;
      }
      // Stored as the tick's own ingest stores swaps. Short of the block (a trader the node did not
      // return) nothing of it is stored, and the next tick asks again.
      const ing = await ingest({ rpc, db, poolInfo, ourAddress, fromBlock: found, toBlock: found });
      if (ing.cursor < found) return null;
      done = true;
      return { seeded: true, block: found };
    },
  };
}

module.exports = { lastSwapBlock, createAnchorSeeder, QUERIES_PER_TICK, TICK_BUDGET_MS, MAX_QUERIES };
