'use strict';
// One pool's history for the backtest (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md,
// part 3): its PoolManager Swap logs over the lookback, decoded the way src/market/ingest.js decodes
// them, and over the replayed span exact block times and the hook's fee of each swap (FeeAccrued,
// paired by ingest.js's own pairFees). The decoders are pure; the readers reach the chain only through
// the read-only client (chain.js).
const { POOL_MANAGER, HOOK } = require('../../src/montra/abi');
const { toNum, midFromSqrt } = require('../../src/market/price');
const { pairFees } = require('../../src/market/ingest');
const { feePipsOf } = require('../../src/learn/replay/market');
const { blockTimes } = require('./chain');
const { scanPatiently } = require('./scan');

const SWAP_TOPIC = POOL_MANAGER.getEvent('Swap').topicHash;
const FEE_TOPIC = HOOK.getEvent('FeeAccrued').topicHash;
// The replayed span's exact times and fees are read this far either side of it: a coarse time can be
// off by minutes, never by an hour.
const SPAN_MARGIN_SEC = 3600;

const num = (hex) => Number(BigInt(hex));
const abs = (x) => (x < 0n ? -x : x);
const byPosition = (a, b) => a.block - b.block || a.logIndex - b.logIndex;

// A PoolManager Swap log → a backtest swap, as ingest.js's decodeSwap and toSwap read it: v4 signs the
// amounts from the swapper's side (negative: paid in), and a buy pays the quote in. meta:
// { quoteIsCurrency0, quoteDecimals, tokenDecimals }. → { block, logIndex, time (the log's
// blockTimestamp, null when the node left it out), timeExact, tx, side, amount0, amount1, quoteRaw,
// tokenRaw, poolQuoteHype (the quote the pool's Swap moved, after the hook's fee), tokens, price (the
// mid after the swap, HYPE a token), sqrtPriceX96, liquidity, lpFeePips (Swap's own fee: the pool's LP
// fee), feeRaw and feePips (the hook's fee: null until attachFees pairs it) }.
function decodeSwapLog(log, meta) {
  const { args } = POOL_MANAGER.parseLog({ topics: log.topics, data: log.data });
  const { amount0, amount1 } = args;
  const zeroForOne = amount0 < 0n || (amount0 === 0n && amount1 > 0n);
  const q = meta.quoteIsCurrency0 ? amount0 : amount1;
  const t = meta.quoteIsCurrency0 ? amount1 : amount0;
  return {
    block: num(log.blockNumber),
    logIndex: num(log.logIndex),
    time: log.blockTimestamp ? num(log.blockTimestamp) : null,
    timeExact: Boolean(log.blockTimestamp),
    tx: String(log.transactionHash).toLowerCase(),
    side: zeroForOne === meta.quoteIsCurrency0 ? 'buy' : 'sell',
    amount0,
    amount1,
    quoteRaw: abs(q),
    tokenRaw: abs(t),
    poolQuoteHype: toNum(abs(q), meta.quoteDecimals),
    tokens: toNum(abs(t), meta.tokenDecimals),
    price: midFromSqrt(args.sqrtPriceX96, meta),
    sqrtPriceX96: args.sqrtPriceX96,
    liquidity: args.liquidity,
    lpFeePips: Number(args.fee),
    feeRaw: null,
    feePips: null,
  };
}

// The hook's FeeAccrued logs paired with the swaps by ingest.js's pairFees (the k-th Swap of a
// transaction with its k-th FeeAccrued, directions checked), and each paired swap's fee rate in pips by
// the learner's feePipsOf. A swap with no pair keeps feeRaw and feePips null. New objects; the input is
// not changed.
function attachFees(swaps, feeLogs) {
  const fees = feeLogs.map((log) => {
    const { args } = HOOK.parseLog({ topics: log.topics, data: log.data });
    return { txHash: String(log.transactionHash).toLowerCase(), logIndex: num(log.logIndex), zeroForOne: args.zeroForOne, fee: args.fee, protocolPart: args.protocolPart };
  });
  const paired = pairFees(swaps.map((s) => ({ txHash: s.tx, logIndex: s.logIndex, amount0: s.amount0, amount1: s.amount1 })), fees);
  return swaps.map((s) => {
    const f = paired.get(`${s.tx}:${s.logIndex}`);
    if (!f) return { ...s };
    return { ...s, feeRaw: f.fee, feePips: feePipsOf({ feeRaw: f.fee, side: s.side, quoteRaw: s.quoteRaw }) };
  });
}

// One event's logs for the pool over [fromBlock, toBlock], oldest first. The query names the contract and
// the pool id (an indexed topic), so 100,000 blocks a query; scanLogs splits a range the node refuses for
// holding too many logs, and halves one it is too busy for; scanPatiently (scan.js) carries on from a
// range Montra refuses, in half-size ranges, and waits out an outage. `label` starts its lines to `log`.
async function readPoolLogs(chain, { address, topic, poolId, fromBlock, toBlock, label = 'log read', log, sleep }) {
  const out = [];
  if (fromBlock > toBlock) return out;
  await scanPatiently(chain, {
    address, topics: [topic, poolId], fromBlock, toBlock, label, log, sleep,
    onRange: (logs) => { out.push(...logs); },
  });
  return out;
}

// The pool's swaps over [fromBlock, toBlock], in chain order. A swap whose log carries no time gets the
// coarse one from `timeline` (timeExact false): good enough to find the window, never to replay it.
async function readSwaps(chain, { poolManager, poolId, meta, fromBlock, toBlock, timeline, log, sleep }) {
  const logs = await readPoolLogs(chain, { address: poolManager, topic: SWAP_TOPIC, poolId, fromBlock, toBlock, label: 'swap history', log, sleep });
  return logs.map((l) => decodeSwapLog(l, meta)).map((s) => (s.time === null ? { ...s, time: timeline.timeAt(s.block) } : s)).sort(byPosition);
}

// The replayed span made exact: the swaps timed (coarse or not) from fromSec - SPAN_MARGIN_SEC to toSec +
// SPAN_MARGIN_SEC get their block's exact time where theirs was coarse (batched block reads), and the
// hook's fee from its FeeAccrued logs over the span's blocks. Every other swap is returned as it was.
async function refineSpan(chain, { swaps, fromSec, toSec, hook, poolId, log, sleep }) {
  const inSpan = (s) => s.time >= fromSec - SPAN_MARGIN_SEC && s.time <= toSec + SPAN_MARGIN_SEC;
  const span = swaps.filter(inSpan);
  if (!span.length) return swaps;
  const coarse = span.filter((s) => !s.timeExact);
  const times = coarse.length ? await blockTimes(chain, coarse.map((s) => s.block)) : new Map();
  const exact = span.map((s) => (s.timeExact ? s : { ...s, time: times.get(s.block), timeExact: true }));
  const feeLogs = await readPoolLogs(chain, { address: hook, topic: FEE_TOPIC, poolId, fromBlock: exact[0].block, toBlock: exact[exact.length - 1].block, label: 'fee history', log, sleep });
  const refined = attachFees(exact, feeLogs);
  let k = 0;
  return swaps.map((s) => (inSpan(s) ? refined[k++] : s));
}

module.exports = { SWAP_TOPIC, FEE_TOPIC, SPAN_MARGIN_SEC, decodeSwapLog, attachFees, readPoolLogs, readSwaps, refineSpan };
