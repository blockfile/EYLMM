'use strict';
const { toQuantity } = require('ethers');
const { createRpc, isBusyAnswer } = require('../rpc/client');
const { guardSends } = require('../send/dryrun');

// The learner's chain access (spec 1, 5.2): a read-only, paced client, and the log reads its
// history collection is built from. Montra's read limits (docs 2026-12-03 2517-2519): a log query
// spans at most 10,000 blocks, or 100,000 when it names a contract and an indexed topic, and
// answers at most 10,000 logs. An answer over that cap is refused ("query returned more than 10000
// results: ask for a smaller range", as measured on Montra's RPC), and so is a range over the limit
// (-32005 with no data: "query exceeds max block range 10000: ask for 10000 blocks at a time, or
// name a contract and an indexed topic to ask for up to 100000", measured on 2026-12-03).
const MAX_BLOCKS = 10_000;
const MAX_BLOCKS_INDEXED = 100_000;
const LOG_CAP = 10_000;
const TOO_MANY_LOGS = /more than [\d,]+ results|ask for a smaller range|too many results|response size exceeded/i;

const realSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Spaces the client's POSTs so that at most `perSec` JSON-RPC calls start a second: a batch of n
// calls holds n slots. It sits under createRpc, so createRpc's retries are paced too.
function pacedFetch(fetchImpl, { perSec, now, sleep }) {
  const slotMs = 1000 / perSec;
  let freeAt = -Infinity;
  return async function paced(url, init) {
    const body = JSON.parse(init.body);
    const calls = Array.isArray(body) ? Math.max(1, body.length) : 1;
    const t = now();
    const startAt = Math.max(t, freeAt);
    freeAt = startAt + calls * slotMs;
    if (startAt > t) await sleep(startAt - t);
    return fetchImpl(url, init);
  };
}

// The learner's client (spec 1): READ_RPC_URL, paced at LEARN_RPC_PER_SEC calls a second, and
// unable to send twice over: createRpc with allowSend: false, wrapped by guardSends in dry run as
// scripts/check.js is. Montra's busy and rate-limit replies are retried by createRpc, reads only,
// exactly as for the agent; a log query answered busy is halved by scanLogs instead.
function createLearnerRpc(config, { fetchImpl = globalThis.fetch, now = Date.now, sleep = realSleep } = {}) {
  const perSec = config.learn.rpcPerSec;
  if (!(perSec > 0)) throw new Error(`createLearnerRpc: config.learn.rpcPerSec must be above 0, got ${perSec}`);
  const rpc = createRpc({ url: config.readRpcUrl, fetchImpl: pacedFetch(fetchImpl, { perSec, now, sleep }), sleep, allowSend: false });
  return guardSends(rpc, { dryRun: true });
}

// The same client, counting the calls made through it (`count`; a batch of n counts n): the
// learner's collect steps stop at a call budget and carry on next cycle.
function countCalls(rpc) {
  const counted = {
    url: rpc.url,
    count: 0,
    call(method, params) {
      counted.count += 1;
      return rpc.call(method, params);
    },
    batch(requests) {
      counted.count += requests.length;
      return rpc.batch(requests);
    },
  };
  return counted;
}

// Busy answers one scan halves before it gives up: a node busy for every range would otherwise be
// asked about log2(maxBlocks) + 1 times (about 18 for 100,000 blocks, some 80 s at the 4.4 s a busy
// answer took on 2026-12-03), past the agent's 60 s lease. Since only the halving chain meets busy
// answers (see scanLogs), 4 let a scan finish on a node busy above a sixteenth of maxBlocks.
const MAX_BUSY = 4;

// One filter's logs over [fromBlock, toBlock], one query at a time, in ranges of at most maxBlocks
// blocks: oldest first, or newest first with `descending`. A query refused for holding too many
// logs, or answered with logCap logs (perhaps cut short), is split in two and asked again; a single
// block refused that way is an error. A query the node is too busy for (Montra's busy answer:
// isBusyAnswer in src/rpc/client.js, which the client does not retry for eth_getLogs) is split in
// two too, and every range asked after it, fresh or still waiting to be read (the other half
// included), is at most half its size: a node too slow for a range stays too slow for it, so only
// the halving itself meets busy answers. The window never grows within one call. A single block too
// busy to read is an error, and so is a busy answer past maxBusy in one call: both throw the busy
// answer, never return early, since a caller such as ingestSwaps reads on without looking at
// `complete`. Removed (reorged) logs are dropped. After each range, `onRange(logs, { from, to })`
// runs in reading order and may return true to stop. At most maxQueries queries are made. Returns
// { queries, complete }: complete is true only when every block was read, false when it stopped
// early (onRange or maxQueries) with blocks left unread.
async function scanLogs(rpc, { address, topics, fromBlock, toBlock, maxBlocks, descending = false, maxQueries = Infinity, maxBusy = MAX_BUSY, logCap = LOG_CAP, onRange }) {
  let edge = descending ? toBlock : fromBlock; // where the next fresh range starts
  let window = maxBlocks; // the most blocks a query asks for; only a busy answer shrinks it
  let busy = 0; // busy answers so far in this call
  const split = []; // halves of a refused range; the next to read is last
  const next = () => {
    while (split.length) {
      const r = split.pop();
      if (r.to - r.from + 1 <= window) return r;
      // A range waiting since before the window shrank: its first `window` blocks in reading order
      // are read now, the rest stays on the stack (cut again when its turn comes). Nothing is dropped.
      const [now, later] = descending
        ? [{ from: r.to - window + 1, to: r.to }, { from: r.from, to: r.to - window }]
        : [{ from: r.from, to: r.from + window - 1 }, { from: r.from + window, to: r.to }];
      split.push(later, now);
    }
    if (descending ? edge < fromBlock : edge > toBlock) return null;
    const r = descending ? { from: Math.max(fromBlock, edge - window + 1), to: edge } : { from: edge, to: Math.min(toBlock, edge + window - 1) };
    edge = descending ? r.from - 1 : r.to + 1;
    return r;
  };
  let queries = 0;
  for (let r = next(); r; r = next()) {
    if (queries >= maxQueries) return { queries, complete: false };
    queries += 1;
    let logs = null;
    try {
      logs = (await rpc.call('eth_getLogs', [{ address, topics, fromBlock: toQuantity(r.from), toBlock: toQuantity(r.to) }])) || [];
    } catch (err) {
      if (TOO_MANY_LOGS.test(String(err && err.message))) {
        if (r.from === r.to) throw new Error(`eth_getLogs: block ${r.from} alone holds more logs than the node answers (${err.message})`);
      } else if (isBusyAnswer(err)) {
        busy += 1;
        if (r.from === r.to || busy > maxBusy) throw err;
        window = Math.min(window, Math.max(1, Math.floor((r.to - r.from + 1) / 2)));
      } else {
        throw err;
      }
    }
    if (logs === null || (logs.length >= logCap && r.from < r.to)) {
      const mid = Math.floor((r.from + r.to) / 2);
      const lower = { from: r.from, to: mid };
      const upper = { from: mid + 1, to: r.to };
      if (descending) split.push(lower, upper); else split.push(upper, lower);
      continue;
    }
    if (onRange && (await onRange(logs.filter((l) => !l.removed), r)) === true) return { queries, complete: false };
  }
  return { queries, complete: true };
}

// The first block in [0, toBlock] whose time is at or after tSec (unix seconds), or toBlock + 1
// when none is: a binary search over block headers, about log2(toBlock) + 1 reads.
async function blockAtTime(rpc, tSec, toBlock) {
  const timeOf = async (n) => {
    const block = await rpc.call('eth_getBlockByNumber', [toQuantity(n), false]);
    if (!block) throw new Error(`blockAtTime: the node has no block ${n}`);
    return Number(BigInt(block.timestamp));
  };
  if ((await timeOf(toBlock)) < tSec) return toBlock + 1;
  let lo = 0;
  let hi = toBlock; // the time of hi is at or after tSec
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((await timeOf(mid)) >= tSec) hi = mid; else lo = mid + 1;
  }
  return lo;
}

module.exports = { createLearnerRpc, countCalls, scanLogs, blockAtTime, MAX_BLOCKS, MAX_BLOCKS_INDEXED, LOG_CAP, MAX_BUSY };
