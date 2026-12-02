'use strict';
const { toQuantity } = require('ethers');
const { POOL_MANAGER, HOOK } = require('../montra/abi');
const { insertSwaps } = require('../db/swaps');
const { toNum, midFromSqrt } = require('./price');
const { OURS_BY } = require('./metrics');
const { scanLogs, MAX_BLOCKS_INDEXED } = require('../learn/rpc');

// PoolManager: Swap(bytes32 indexed id, address indexed sender, int128 amount0, int128 amount1,
//                   uint160 sqrtPriceX96, uint128 liquidity, int24 tick, uint24 fee)
// LaunchHook:  FeeAccrued(bytes32 indexed poolId, bool zeroForOne, int256 amountSpecified,
//                         uint256 fee, uint256 protocolPart)
// Both ABIs are in src/montra/abis.json.
const SWAP = POOL_MANAGER.getEvent('Swap');
const FEE_ACCRUED = HOOK.getEvent('FeeAccrued');
const MAX_BLOCKS = 10_000; // the window callers ingest at once (a query may span more: MAX_BLOCKS_INDEXED)
const BATCH = 50; // docs 2026-12-03 2518: at most 50 calls a batch; a bigger one is refused whole

const num = (hex) => Number(BigInt(hex));
const abs = (x) => (x < 0n ? -x : x);
const byPosition = (a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;

async function batchAll(rpc, requests) {
  const out = [];
  for (let i = 0; i < requests.length; i += BATCH) out.push(...(await rpc.batch(requests.slice(i, i + BATCH))));
  return out;
}

// One event's logs for the pool over [fromBlock, toBlock]. Montra allows 100,000 blocks for a query
// naming a contract and an indexed topic, and answers at most 10,000 logs (docs 2026-12-03 2519);
// scanLogs splits a range the node refuses for holding more, and halves one it is too busy for.
async function getLogs(rpc, { address, topic, poolId, fromBlock, toBlock }) {
  const out = [];
  await scanLogs(rpc, {
    address, topics: [topic, poolId], fromBlock, toBlock, maxBlocks: MAX_BLOCKS_INDEXED,
    onRange: (logs) => { for (const l of logs) if (!l.removed) out.push(l); },
  });
  return out;
}

const where = (log) => ({
  txHash: String(log.transactionHash).toLowerCase(),
  logIndex: num(log.logIndex),
  blockNumber: num(log.blockNumber),
  blockTime: log.blockTimestamp ? num(log.blockTimestamp) : null, // some nodes put it on the log
});

function decodeSwap(log) {
  const { args } = POOL_MANAGER.parseLog({ topics: log.topics, data: log.data });
  return { ...where(log), amount0: args.amount0, amount1: args.amount1, sqrtPriceX96: args.sqrtPriceX96, liquidity: args.liquidity, tick: Number(args.tick), lpFee: Number(args.fee) };
}

function decodeFee(log) {
  const { args } = HOOK.parseLog({ topics: log.topics, data: log.data });
  return { ...where(log), zeroForOne: args.zeroForOne, fee: args.fee, protocolPart: args.protocolPart };
}

// v4 signs a Swap's amounts from the swapper's side: negative is what the swapper paid in.
const zeroForOneOf = (sw) => sw.amount0 < 0n || (sw.amount0 === 0n && sw.amount1 > 0n);

// FeeAccrued is emitted once per swap, so it pairs one-to-one with the PoolManager's Swap
// (docs 1445): before it when the hook takes its fee in beforeSwap, after it otherwise. Within a
// transaction the k-th Swap of the pool goes with the k-th FeeAccrued. A transaction whose counts
// or directions disagree gets no fee (null) rather than a wrong one.
function pairFees(swaps, fees) {
  const group = (list) => {
    const m = new Map();
    for (const x of list) {
      if (!m.has(x.txHash)) m.set(x.txHash, []);
      m.get(x.txHash).push(x);
    }
    for (const v of m.values()) v.sort((a, b) => a.logIndex - b.logIndex);
    return m;
  };
  const feesByTx = group(fees);
  const out = new Map();
  for (const [tx, list] of group(swaps)) {
    const f = feesByTx.get(tx) || [];
    const ok = f.length === list.length && list.every((sw, k) => zeroForOneOf(sw) === f[k].zeroForOne);
    list.forEach((sw, k) => out.set(`${tx}:${sw.logIndex}`, ok ? f[k] : null));
  }
  return out;
}

// A stored swap. quoteRaw / tokenRaw are the Swap's own amounts, unsigned. The hook's fee (feeRaw,
// in the quote) is outside them: a buyer paid quoteRaw + feeRaw, a seller got quoteRaw − feeRaw.
// lpFeePips is the Swap's own `fee`, v4's swap fee: the pool's LP fee, zero until its LP line
// (docs 1150, 1432), charged inside the Swap's amounts.
function toSwap(sw, fee, poolInfo) {
  const q = poolInfo.quoteIsCurrency0 ? sw.amount0 : sw.amount1;
  const t = poolInfo.quoteIsCurrency0 ? sw.amount1 : sw.amount0;
  return {
    txHash: sw.txHash,
    logIndex: sw.logIndex,
    blockNumber: sw.blockNumber,
    blockTime: sw.blockTime,
    trader: null,
    // A buy pays the quote in: currency0 in when the quote is currency0. The same rule pairs the
    // swap's fee (zeroForOneOf), so a swap with a zero quote amount gets one side from both.
    side: zeroForOneOf(sw) === poolInfo.quoteIsCurrency0 ? 'buy' : 'sell',
    quoteRaw: abs(q).toString(),
    tokenRaw: abs(t).toString(),
    quote: toNum(abs(q), poolInfo.quoteDecimals),
    token: toNum(abs(t), poolInfo.tokenDecimals),
    priceAfter: midFromSqrt(sw.sqrtPriceX96, poolInfo),
    sqrtPriceX96: sw.sqrtPriceX96.toString(),
    liquidity: sw.liquidity.toString(),
    tick: sw.tick,
    lpFeePips: sw.lpFee,
    feeRaw: fee ? fee.fee.toString() : null,
    protocolPartRaw: fee ? fee.protocolPart.toString() : null,
    ours: false,
  };
}

// The first block not to write this call, or null to write all: the block of the first swap whose
// transaction would be lookup number maxTxLookups + 1. The first block with swaps is always taken
// whole, or a block holding more transactions than the budget would stop the cursor for good.
function budgetCut(swaps, maxTxLookups) {
  const seen = new Set();
  const first = swaps.length ? swaps[0].blockNumber : null;
  for (const s of swaps) {
    if (seen.has(s.txHash)) continue;
    if (seen.size >= maxTxLookups && s.blockNumber !== first) return s.blockNumber;
    seen.add(s.txHash);
  }
  return null;
}

// The trader of each transaction: its `from`, lowercased, by batched eth_getTransactionByHash.
// A transaction the node does not return (null or an item error) is left out; `firstError` says
// why the first such one was (the item's error message, or that the node returned nothing).
async function lookupTraders(rpc, hashes) {
  const traders = new Map();
  let firstError = null;
  if (!hashes.length) return { traders, firstError };
  const res = await batchAll(rpc, hashes.map((h) => ({ method: 'eth_getTransactionByHash', params: [h] })));
  res.forEach((r, i) => {
    if (!r.error && r.result && r.result.from) traders.set(hashes[i], String(r.result.from).toLowerCase());
    else if (firstError === null) firstError = r.error ? String(r.error.message || r.error.code) : `the node returned no transaction for ${hashes[i]}`;
  });
  return { traders, firstError };
}

// The trader already stored for each of these transactions (the corpus read stays on its unique
// { poolId, txHash, logIndex } index by naming the poolId).
async function storedTraders(db, collection, extra, hashes) {
  const filter = { ...(extra.poolId ? { poolId: extra.poolId } : {}), txHash: { $in: hashes } };
  const rows = hashes.length ? await db.collection(collection).find(filter, { projection: { _id: 0, txHash: 1, trader: 1 } }).toArray() : [];
  return new Map(rows.filter((r) => typeof r.trader === 'string' && r.trader).map((r) => [r.txHash, r.trader]));
}

// Block times (unix seconds) for the swaps' blocks: from the log when the node gave it, else one
// batched eth_getBlockByNumber for the blocks still missing.
async function blockTimes(rpc, swaps) {
  const times = new Map();
  for (const s of swaps) if (s.blockTime !== null) times.set(s.blockNumber, s.blockTime);
  const missing = [...new Set(swaps.map((s) => s.blockNumber).filter((n) => !times.has(n)))];
  if (!missing.length) return times;
  const res = await batchAll(rpc, missing.map((n) => ({ method: 'eth_getBlockByNumber', params: [toQuantity(n), false] })));
  res.forEach((r, i) => {
    if (r.error) throw r.error;
    if (!r.result) throw new Error(`ingestSwaps: the node has no block ${missing[i]}`);
    times.set(missing[i], num(r.result.timestamp));
  });
  return times;
}

// Reads the pool's swaps in [fromBlock, toBlock] (spec 3 step 4) and stores them once each, in
// `collection` ('swaps' by default) with `extra` merged into every document (the corpus passes
// { poolId }). Returns the swaps written this call (ascending) and the new cursor: the last block
// whose swaps are all stored. Swaps whose trader is not known yet (past the lookup budget, or a
// transaction the node did not return) are not written, and the cursor stops before their block:
// `stuck` is then { block, reason }, else null. A swap by `ourAddress` is marked ours, with `oursBy`
// saying how (src/market/metrics.js OURS_BY): the trading address's (the default), or OURS_ADDRESS's.
async function ingestSwaps({ rpc, db, poolInfo, ourAddress = null, oursBy = OURS_BY.trading, fromBlock, toBlock, maxTxLookups = 50, collection = 'swaps', extra = {} }) {
  if (!Number.isInteger(fromBlock) || !Number.isInteger(toBlock)) throw new Error('ingestSwaps needs whole fromBlock and toBlock');
  if (!Object.values(OURS_BY).includes(oursBy)) throw new Error(`ingestSwaps: oursBy must be one of ${Object.values(OURS_BY).join(', ')}, got ${String(oursBy)}`);
  if (fromBlock > toBlock) return { swaps: [], cursor: fromBlock - 1, stuck: null };
  const range = { poolId: poolInfo.poolId, fromBlock, toBlock };
  const [swapLogs, feeLogs] = await Promise.all([
    getLogs(rpc, { ...range, address: poolInfo.addresses.poolManager, topic: SWAP.topicHash }),
    getLogs(rpc, { ...range, address: poolInfo.hook, topic: FEE_ACCRUED.topicHash }),
  ]);
  const decoded = swapLogs.map(decodeSwap).sort(byPosition);
  const fees = pairFees(decoded, feeLogs.map(decodeFee));
  const all = decoded.map((sw) => toSwap(sw, fees.get(`${sw.txHash}:${sw.logIndex}`), poolInfo));

  let cut = budgetCut(all, maxTxLookups);
  let keep = cut === null ? all : all.filter((s) => s.blockNumber < cut);
  const hashes = [...new Set(keep.map((s) => s.txHash))];
  const traders = await storedTraders(db, collection, extra, hashes);
  const looked = await lookupTraders(rpc, hashes.filter((h) => !traders.has(h)));
  for (const [h, t] of looked.traders) traders.set(h, t);
  let stuck = null;
  const unknown = keep.find((s) => !traders.has(s.txHash));
  if (unknown) {
    cut = unknown.blockNumber;
    keep = keep.filter((s) => s.blockNumber < cut);
    stuck = { block: cut, reason: looked.firstError };
  }
  const times = await blockTimes(rpc, keep);
  const ours = ourAddress ? String(ourAddress).toLowerCase() : null;
  for (const s of keep) {
    s.trader = traders.get(s.txHash);
    s.ours = ours !== null && s.trader === ours;
    if (s.ours) s.oursBy = oursBy;
    s.blockTime = times.get(s.blockNumber);
    for (const [k, v] of Object.entries(extra)) if (!(k in s)) s[k] = v;
  }
  await insertSwaps(db, keep, { collection });
  return { swaps: keep, cursor: cut === null ? toBlock : cut - 1, stuck };
}

module.exports = { ingestSwaps, pairFees, MAX_BLOCKS, SWAP_TOPIC: SWAP.topicHash, FEE_ACCRUED_TOPIC: FEE_ACCRUED.topicHash };
