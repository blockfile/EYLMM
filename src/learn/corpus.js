'use strict';
const { ZeroAddress, getAddress } = require('ethers');
const { ERC20, FACTORY, LENS, POOL_MANAGER } = require('../montra/abi');
const { callMany } = require('../montra/call');
const { RpcError } = require('../rpc/client');
const { loadAddresses } = require('../montra/registry');
const { ingestSwaps, MAX_BLOCKS: INGEST_BLOCKS, SWAP_TOPIC } = require('../market/ingest');
const { fillSwapLiquidity } = require('../db/swaps');
const { STATE_ID } = require('../db/state');
const {
  insertLaunches, launchScanCursor, setLaunchScanCursor, allLaunches, getLaunch, activeCorpus, writeCorpus, setCorpusCursor,
  ownBackfill, setOwnBackfill, deleteCorpusSwapsBefore,
} = require('../db/corpus');
const { scanLogs, blockAtTime, countCalls, MAX_BLOCKS, MAX_BLOCKS_INDEXED } = require('./rpc');

// History for the learner (spec 5.2, 5.3): Montra's launches, the corpus of other tokens chosen
// from them, their swaps, and the own token's swaps from its launch on. Every read is bounded
// (a query count or a call budget) and resumable from a cursor stored after each step.
const DAY_SEC = 86_400;
const TOKEN_LAUNCHED_TOPIC = FACTORY.getEvent('TokenLaunched').topicHash;
const NATIVE = ZeroAddress; // '0x000…000', the quote address of a HYPE pool
const CANDIDATES_PER_SLOT = 3; // at most 3 × LEARN_CORPUS_SIZE active pools are examined per choice
const LOOKUPS_PER_INGEST = 500; // traders looked up per ingestSwaps call (ten batches of 50)
const PRUNE_GRACE_DAYS = 7; // spec 5.2: corpus swaps are kept for the window plus 7 days
const num = (hex) => Number(BigInt(hex));
// The node's own answer that a call reverted (an HTTP failure, a 5xx or a 429, is an RpcError too but no answer).
const isRevert = (err) => err instanceof RpcError && (err.code === 3 || Boolean(err.revert) || /execution reverted/i.test(String(err.message)));
const lower = (a) => String(a).toLowerCase();

function decodeLaunch(log) {
  const { args } = FACTORY.parseLog({ topics: log.topics, data: log.data });
  const token = lower(args.token);
  return { _id: token, token, poolId: lower(args.poolId), quote: lower(args.quote), quoteIsCurrency0: Boolean(args.quoteIsCurrency0), block: num(log.blockNumber) };
}

// TokenLaunched logs from the factory (docs 1885) into corpus_launches, from block 0 the first time
// (no launch comes before the factory's deployment, docs 457) and from the stored cursor after.
// The query names the factory and the event only, so 10,000 blocks a query (docs 2192); the cursor
// is stored after each one, and at most maxQueries are made a call.
async function scanLaunches({ rpc, db, addresses, toBlock, maxQueries = 5_000 }) {
  const last = await launchScanCursor(db);
  let cursor = last === null ? -1 : last;
  let added = 0;
  await scanLogs(rpc, {
    address: addresses.factory, topics: [TOKEN_LAUNCHED_TOPIC], fromBlock: cursor + 1, toBlock, maxBlocks: MAX_BLOCKS, maxQueries,
    onRange: async (logs, range) => {
      added += await insertLaunches(db, logs.map(decodeLaunch));
      await setLaunchScanCursor(db, range.to);
      cursor = range.to;
    },
  });
  return { added, cursor };
}

// What ingestSwaps and the replay need of each launch, from the reads resolvePool makes (the lens's
// tokenView for the pool's hook, the token's and the quote's decimals), in batched eth_calls. A
// launch whose hook Montra's registry does not name comes back null (docs 451). With `skipErrors`
// (the automatic choice) a throw from the batch is retried one launch at a time, and a launch whose
// reads revert comes back null too (logged), so one unreadable token does not fail the choice. Any
// other error (a timeout, a rate limit) still throws, so a transient failure fails the collect step
// and cannot empty the corpus; without `skipErrors` (a listed corpus) every throw stands.
async function describeLaunches(rpc, addresses, launches, { skipErrors = false, log = null } = {}) {
  const known = new Set(addresses.hooks.map(lower));
  const describeBatch = async (batch) => {
    const calls = [];
    for (const l of batch) {
      calls.push({ to: addresses.lens, iface: LENS, fn: 'tokenView', args: [getAddress(l.token)] });
      calls.push({ to: getAddress(l.token), iface: ERC20, fn: 'decimals' });
      if (getAddress(l.quote) !== NATIVE) calls.push({ to: getAddress(l.quote), iface: ERC20, fn: 'decimals' });
    }
    const out = await callMany(rpc, calls);
    let k = 0;
    return batch.map((l) => {
      const [view] = out[k++];
      const tokenDecimals = Number(out[k++][0]);
      const quoteDecimals = getAddress(l.quote) === NATIVE ? 18 : Number(out[k++][0]);
      const hook = lower(view.key.hooks);
      if (!known.has(hook)) return null;
      return { _id: l._id, token: l.token, poolId: l.poolId, hook, quote: l.quote, quoteIsCurrency0: l.quoteIsCurrency0, quoteDecimals, tokenDecimals, launchBlock: l.block };
    });
  };
  if (!skipErrors) return describeBatch(launches);
  try {
    return await describeBatch(launches);
  } catch (err) {
    if (!isRevert(err)) throw err;
    const each = [];
    for (const l of launches) {
      try {
        each.push((await describeBatch([l]))[0]);
      } catch (e) {
        if (!isRevert(e)) throw e;
        if (log) log.warn(`corpus: skipping launch ${l.token}, its reads revert (${e.message})`);
        each.push(null);
      }
    }
    return each;
  }
}

// Swaps in [fromBlock, toBlock] per launched pool: one scan of the PoolManager's Swap event (no
// indexed topic, so 10,000 blocks a query), counting only the pools in `pools`.
async function swapsByPool(rpc, { poolManager, pools, fromBlock, toBlock }) {
  const counts = new Map();
  await scanLogs(rpc, {
    address: poolManager, topics: [SWAP_TOPIC], fromBlock, toBlock, maxBlocks: MAX_BLOCKS,
    onRange: (logs) => {
      for (const log of logs) {
        const poolId = lower(log.topics[1]);
        if (pools.has(poolId)) counts.set(poolId, (counts.get(poolId) || 0) + 1);
      }
    },
  });
  return counts;
}

// One pool's Swap logs in [fromBlock, toBlock], newest first (the query names the pool id: 100,000
// blocks a query), counted only until `atLeast`: the bar is all the choice needs, and counting a
// busy pool's whole window would read every one of its swaps.
async function countSwaps(rpc, { poolManager, poolId, fromBlock, toBlock, atLeast }) {
  let n = 0;
  await scanLogs(rpc, {
    address: poolManager, topics: [SWAP_TOPIC, poolId], fromBlock, toBlock, maxBlocks: MAX_BLOCKS_INDEXED, descending: true,
    onRange: (logs) => {
      n += logs.length;
      return n >= atLeast;
    },
  });
  return n;
}

// LEARN_CORPUS_TOKENS replaces the choice (spec 5.2): the listed launches, in the listed order.
async function chooseListed({ rpc, db, config, listed, current, chosenAt }) {
  if (current.length === listed.length && current.every((t, i) => t.reason === 'listed' && t._id === listed[i])) return current;
  const launches = new Map((await allLaunches(db)).map((l) => [l._id, l]));
  const missing = listed.filter((t) => !launches.has(t));
  if (missing.length) throw new Error(`LEARN_CORPUS_TOKENS: ${missing.join(', ')} not among the Montra launches scanned so far`);
  const addresses = await loadAddresses(rpc, config.registry);
  const described = await describeLaunches(rpc, addresses, listed.map((t) => launches.get(t)));
  const refused = listed.filter((t, i) => !described[i]);
  if (refused.length) throw new Error(`LEARN_CORPUS_TOKENS: ${refused.join(', ')} trade through a hook Montra's registry does not name`);
  return writeCorpus(db, described.map((d, rank) => ({ ...d, reason: 'listed', swaps24h: null, rank })), chosenAt);
}

// The corpus (spec 5.2), from the launches scanLaunches stored (call it first). A choice stands for
// LEARN_CORPUS_REFRESH_DAYS. Then: the launched pools, other than the own token's, with a swap in
// the last 24 h; the own token's quote first, then by those 24 h swaps (then by address); at most
// 3 × LEARN_CORPUS_SIZE of them, whose hook Montra's registry names, are examined in that order, and
// each is taken when it has at least LEARN_CORPUS_MIN_SWAPS_DAY × LEARN_WINDOW_DAYS swaps in the
// window, until LEARN_CORPUS_SIZE are taken. Writes corpus_tokens and returns the corpus.
async function chooseCorpus({ rpc, db, config, ownToken, ownQuote, nowSec, toBlock, log = null }) {
  const learn = config.learn;
  const own = lower(ownToken);
  const chosenAt = new Date(nowSec * 1000);
  const current = await activeCorpus(db);
  const listed = [...new Set(learn.corpusTokens.map(lower))].filter((t) => t !== own);
  if (listed.length) return chooseListed({ rpc, db, config, listed, current, chosenAt });
  const standing = current.length > 0 && current.every((t) => t.reason === 'chosen')
    && nowSec - current[0].chosenAt.getTime() / 1000 < learn.corpusRefreshDays * DAY_SEC;
  if (standing) return current;

  const pools = new Map((await allLaunches(db)).filter((l) => l.token !== own).map((l) => [l.poolId, l]));
  const addresses = await loadAddresses(rpc, config.registry);
  const dayFrom = await blockAtTime(rpc, nowSec - DAY_SEC, toBlock);
  const recent = await swapsByPool(rpc, { poolManager: addresses.poolManager, pools, fromBlock: dayFrom, toBlock });
  const ownQuoteId = lower(ownQuote);
  const candidates = [...recent].map(([poolId, swaps24h]) => ({ launch: pools.get(poolId), swaps24h }))
    .sort((a, b) => (b.launch.quote === ownQuoteId) - (a.launch.quote === ownQuoteId) || b.swaps24h - a.swaps24h || (a.launch.token < b.launch.token ? -1 : 1))
    .slice(0, CANDIDATES_PER_SLOT * learn.corpusSize);
  const chosen = [];
  if (candidates.length) {
    const described = await describeLaunches(rpc, addresses, candidates.map((c) => c.launch), { skipErrors: true, log });
    const windowFrom = await blockAtTime(rpc, nowSec - learn.windowDays * DAY_SEC, toBlock);
    const bar = learn.corpusMinSwapsDay * learn.windowDays;
    for (let i = 0; i < candidates.length && chosen.length < learn.corpusSize; i++) {
      const d = described[i];
      if (!d) continue;
      const n = await countSwaps(rpc, { poolManager: addresses.poolManager, poolId: d.poolId, fromBlock: Math.max(windowFrom, d.launchBlock), toBlock, atLeast: bar });
      if (n >= bar) chosen.push({ ...d, reason: 'chosen', swaps24h: candidates[i].swaps24h, rank: chosen.length });
    }
  }
  return writeCorpus(db, chosen, chosenAt);
}

// Each corpus token's Swap and FeeAccrued logs, with traders, through stage 1's ingestSwaps into
// corpus_swaps (spec 5.2): from its cursor (the window's start, or its launch, the first time) to
// toBlock, 10,000 blocks an ingest, the cursor stored after each. Each token gets an equal share of
// maxCalls; a token whose share runs out, or whose ingest cannot move (a transaction the node does
// not return yet), is recorded as a gap and carries on at the next cycle. The budget is soft:
// maxCalls is checked between ingests, so a token may overshoot its share by one ingest, and the
// setup reads (the addresses, blockAtTime) are counted but not budgeted.
async function backfillCorpus({ rpc, db, config, toBlock, nowSec, maxCalls = 20_000 }) {
  const tokens = await activeCorpus(db);
  const out = { tokens: tokens.length, swaps: 0, gaps: [] };
  if (!tokens.length) return out;
  const counted = countCalls(rpc);
  const { poolManager } = await loadAddresses(counted, config.registry);
  const windowFrom = await blockAtTime(counted, nowSec - config.learn.windowDays * DAY_SEC, toBlock);
  const share = Math.max(1, Math.floor(maxCalls / tokens.length));
  for (const t of tokens) {
    const poolInfo = { poolId: t.poolId, hook: t.hook, quoteIsCurrency0: t.quoteIsCurrency0, quoteDecimals: t.quoteDecimals, tokenDecimals: t.tokenDecimals, addresses: { poolManager } };
    const stopAt = counted.count + share;
    let from = Math.max(windowFrom, t.launchBlock, Number.isInteger(t.cursor) ? t.cursor + 1 : 0);
    let reason = null;
    while (from <= toBlock) {
      if (counted.count >= stopAt) { reason = 'budget'; break; }
      const r = await ingestSwaps({
        rpc: counted, db, poolInfo, fromBlock: from, toBlock: Math.min(toBlock, from + INGEST_BLOCKS - 1),
        maxTxLookups: LOOKUPS_PER_INGEST, collection: 'corpus_swaps', extra: { poolId: t.poolId },
      });
      out.swaps += r.swaps.length;
      if (r.cursor < from) { reason = 'stuck'; break; }
      await setCorpusCursor(db, t._id, r.cursor);
      from = r.cursor + 1;
    }
    if (reason) out.gaps.push({ token: t._id, poolId: t.poolId, fromBlock: from, toBlock, reason });
  }
  return out;
}

// Stage 1 rows lack the Swap event's liquidity, tick, sqrtPriceX96 and fee (lpFeePips, the pool's
// LP fee; spec 5.1); a row stored with a liquidity but no LP fee is read again for the fee. They are
// read back from the pool's Swap logs, oldest rows first and at most maxRows a call, one query
// (naming the pool id: 100,000 blocks) per span of rows, and written with fillSwapLiquidity after
// each span. A row the pool's logs do not hold, in a span read completely, is marked fillTried and
// not selected again (it would otherwise fill the front of the list for good). Returns how many rows
// were filled.
async function fillOwnLiquidity({ rpc, db, poolInfo, maxCalls, maxRows }) {
  const missing = { fillTried: { $ne: true }, $or: [{ liquidity: { $exists: false } }, { lpFeePips: { $exists: false } }] };
  const rows = await db.collection('swaps').find(missing, { projection: { _id: 0, txHash: 1, logIndex: 1, blockNumber: 1 } })
    .sort({ blockNumber: 1, logIndex: 1 }).limit(maxRows).toArray();
  const wanted = new Set(rows.map((r) => `${r.txHash}:${r.logIndex}`));
  let filled = 0;
  for (let i = 0; i < rows.length && rpc.count < maxCalls;) {
    const fromBlock = rows[i].blockNumber;
    let j = i;
    while (j < rows.length && rows[j].blockNumber < fromBlock + MAX_BLOCKS_INDEXED) j += 1;
    const found = [];
    const scan = await scanLogs(rpc, {
      address: poolInfo.addresses.poolManager, topics: [SWAP_TOPIC, poolInfo.poolId], fromBlock, toBlock: rows[j - 1].blockNumber, maxBlocks: MAX_BLOCKS_INDEXED,
      maxQueries: Math.max(1, maxCalls - rpc.count),
      onRange: (logs) => {
        for (const log of logs) {
          const txHash = lower(log.transactionHash);
          const logIndex = num(log.logIndex);
          if (!wanted.has(`${txHash}:${logIndex}`)) continue;
          const { args } = POOL_MANAGER.parseLog({ topics: log.topics, data: log.data });
          found.push({ txHash, logIndex, liquidity: args.liquidity.toString(), tick: Number(args.tick), sqrtPriceX96: args.sqrtPriceX96.toString(), lpFeePips: Number(args.fee) });
        }
      },
    });
    if (found.length) filled += await fillSwapLiquidity(db, found);
    if (scan.complete) {
      // The $or has up to maxRows clauses, each served by the unique { txHash, logIndex } index on swaps.
      const got = new Set(found.map((f) => `${f.txHash}:${f.logIndex}`));
      const absent = rows.slice(i, j).filter((r) => !got.has(`${r.txHash}:${r.logIndex}`));
      if (absent.length) await db.collection('swaps').updateMany({ $or: absent.map((r) => ({ txHash: r.txHash, logIndex: r.logIndex })) }, { $set: { fillTried: true } });
    }
    i = j;
  }
  return filled;
}

// The own token (spec 5.3): its swaps from its TokenLaunched block (the launch's own block, where
// the creator's first buy is, docs 1860) up to the block before the first swap the agent stored, or
// its ingest cursor when it has stored none, into `swaps` with stage 1's ingest; then liquidity
// and tick on the rows that lack them. The span is fixed at the first call and its cursor kept in
// corpus_launches, so a later call carries on and a finished one reads nothing. `state` is only
// read: the agent's cursor, and its trading address to mark our own swaps. The collect step passes
// `config` with the other arguments; nothing here reads it. maxCalls is soft: it is checked between
// ingests, so the call may overshoot it by one ingest, and then the liquidity fill starts only while
// the count is still under it. A call that cannot go on (a transaction the node does not return)
// carries `stuck: { fromBlock }`.
async function backfillOwn({ rpc, db, poolInfo, toBlock, maxCalls = 20_000, maxRows = 5_000 }) {
  const counted = countCalls(rpc);
  const token = lower(poolInfo.token);
  const state = await db.collection('state').findOne({ _id: STATE_ID });
  const launch = await getLaunch(db, token);
  const out = { swaps: 0, filled: 0, launchBlock: launch ? launch.block : null };
  if (launch) {
    let job = await ownBackfill(db);
    if (!job || job.token !== token) {
      const first = await db.collection('swaps').find({}, { projection: { blockNumber: 1 } }).sort({ blockNumber: 1 }).limit(1).next();
      const agentCursor = state && Number.isInteger(state.ingestCursor) ? state.ingestCursor : toBlock;
      const until = Math.min(toBlock, first ? first.blockNumber - 1 : agentCursor);
      job = await setOwnBackfill(db, { token, from: launch.block, until, cursor: launch.block - 1 });
    }
    const ourAddress = state && state.info && state.info.tradingAddress ? state.info.tradingAddress : null;
    let from = job.cursor + 1;
    while (from <= job.until && counted.count < maxCalls) {
      const r = await ingestSwaps({ rpc: counted, db, poolInfo, ourAddress, fromBlock: from, toBlock: Math.min(job.until, from + INGEST_BLOCKS - 1), maxTxLookups: LOOKUPS_PER_INGEST });
      out.swaps += r.swaps.length;
      if (r.cursor < from) { // a transaction the node does not return yet: the next cycle tries again
        out.stuck = { fromBlock: from };
        break;
      }
      await setOwnBackfill(db, { cursor: r.cursor });
      from = r.cursor + 1;
    }
  }
  out.filled = await fillOwnLiquidity({ rpc: counted, db, poolInfo, maxCalls, maxRows });
  return out;
}

// Corpus swaps older than the window plus 7 days (spec 5.2). Returns how many were deleted.
async function pruneCorpus(db, config, nowSec) {
  return deleteCorpusSwapsBefore(db, nowSec - (config.learn.windowDays + PRUNE_GRACE_DAYS) * DAY_SEC);
}

module.exports = { scanLaunches, chooseCorpus, backfillCorpus, backfillOwn, pruneCorpus, describeLaunches, TOKEN_LAUNCHED_TOPIC };
