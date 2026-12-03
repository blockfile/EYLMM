'use strict';
const { toQuantity } = require('ethers');
const { GAS, buildBuy, buildSell } = require('../montra/trade');
const { big, toNum } = require('../market/price');
const { quoteExactInAt } = require('../market/pool');
const { RpcError } = require('../rpc/client');
const { isRevert } = require('../montra/errors');
const { URL_RE } = require('../redact');

// Spec 5.3 "Paper". The fill is priced at the landing block: the first block whose timestamp is
// at least the decision block's time plus PAPER_LATENCY_SEC. Paper fills do not move the pool.
const REVERT_GAS = 60000n;
const PIPS = 1000000n;

// A paper swap reverts when the swap itself would revert at the landing block (outRaw null: no
// quote) or would deliver less than its minimum out.
const paperReverts = (outRaw, minOutRaw) => outRaw === null || outRaw < big(minOutRaw);

// A filled paper swap's legs: the quote and the token that moved, and the hook's fee, which it
// takes on the quote leg: off the input on a buy, off the output on a sell (feePips: the
// proposal's, the fee the swap pays).
function paperLegs({ side, amountInRaw, outRaw, feePips }) {
  const fee = BigInt(Math.round(Number(feePips) || 0));
  const [quoteRaw, tokenRaw] = side === 'buy' ? [amountInRaw, outRaw] : [outRaw, amountInRaw];
  const feeRaw = side === 'buy' ? (amountInRaw * fee) / PIPS : fee < PIPS ? (outRaw * fee) / (PIPS - fee) : 0n;
  return { quoteRaw, tokenRaw, feeRaw };
}

async function swapGas(rpc, poolInfo, { side, amountInRaw, minOutRaw, from, block }) {
  if (!from) return GAS.swapCap; // a router swap cannot be estimated without a sender
  const common = {
    router: poolInfo.addresses.router, key: poolInfo.key, quoteIsCurrency0: poolInfo.quoteIsCurrency0,
    amountIn: amountInRaw, minOut: minOutRaw, recipient: from, deadline: BigInt(block.timestamp + 60),
  };
  const tx = side === 'buy' ? buildBuy({ ...common, quote: poolInfo.quote }) : buildSell(common);
  try {
    const out = await rpc.call('eth_estimateGas', [{ from, to: tx.to, data: tx.data, value: toQuantity(tx.value || 0n) }, toQuantity(block.number)]);
    const gas = BigInt(out);
    return gas > 0n ? gas : GAS.swapCap;
  } catch (err) {
    // Only the node's answer falls back to the cap; a transport error throws and the tick retries.
    if (err instanceof RpcError) return GAS.swapCap;
    throw err;
  }
}

// Why a path is missing, short and redacted, as it is stored on the fill: the read's error may embed
// the RPC's URL (which can carry an API key) and long hex (addresses, call data). Never served: the
// trade serializer is a whitelist.
const PATH_ERROR_MAX = 160;
const HEX_RUN = /(?:0x)?[0-9a-fA-F]{40,}/g;
function pathErrorOf(stage, err) {
  const text = String(err instanceof Error ? err.message : err).replace(URL_RE, '[url]').replace(HEX_RUN, '[hex]');
  return `${stage}: ${text.length > PATH_ERROR_MAX ? `${text.slice(0, PATH_ERROR_MAX)}...` : text}`;
}

// A filled paper swap's executed path, for detection (stage 3 spec §A5.8): `readPathAt` reads the
// pool at the landing block, and `fillPath` (src/bands/paper.js's, passed in by the agent: the
// learner's replay loads this file and must load no band code) computes the path from that read.
// Both fields null when either fails, with the reason in `pathError` ('read: …' or 'path: …') so a
// systematic cause shows: the fill stands, and bands:check counts it unchecked. A path with no end
// (a read with no seed liquidity) keeps its start, and fillPath's `why` as its pathError (final
// review T8).
async function pathAt({ readPathAt, fillPath }, blockNumber, proposal, poolInfo) {
  const none = (stage, err) => ({ startSqrtPriceX96: null, endSqrtPriceX96: null, pathError: pathErrorOf(stage, err) });
  let read;
  try {
    read = await readPathAt(blockNumber);
  } catch (err) {
    return none('read', err);
  }
  try {
    const path = fillPath({ read, proposal, poolInfo });
    const start = path.startSqrtPriceX96 ?? null;
    const end = path.endSqrtPriceX96 ?? null;
    const pathError = start === null || end === null ? pathErrorOf('path', path.why || 'the path has no end') : null;
    return { startSqrtPriceX96: start, endSqrtPriceX96: end, pathError };
  } catch (err) {
    return none('path', err);
  }
}

const given = (x) => x !== null && x !== undefined;

async function paperFill({ rpc, poolInfo, proposal, latencySec, waitForBlock, from = null, readPathAt = null, fillPath = null }) {
  const side = proposal.action;
  if (side !== 'buy' && side !== 'sell') throw new Error(`paperFill: cannot fill a ${side} proposal`);
  if (!Number.isInteger(proposal.feePips) || proposal.feePips < 0 || proposal.feePips >= 1_000_000) {
    throw new Error(`paperFill: the proposal's feePips ${proposal.feePips} is not a whole number in [0, 1000000)`);
  }
  const wantsPath = given(readPathAt) || given(fillPath);
  if (wantsPath && (typeof readPathAt !== 'function' || typeof fillPath !== 'function')) {
    throw new Error('paperFill: readPathAt needs fillPath (src/bands/paper.js\'s, passed in by the agent), and both must be functions');
  }
  const amountInRaw = big(proposal.amountInRaw);
  const expectedOutRaw = big(proposal.expectedOutRaw);
  const minOutRaw = big(proposal.minOutRaw);
  const block = await waitForBlock(proposal.blockTime + latencySec);
  if (!(Number.isSafeInteger(block.number) && Number.isFinite(block.timestamp) && block.timestamp >= proposal.blockTime + latencySec)) {
    throw new Error(`paperFill: the landing block ${block.number} at ${block.timestamp} is before ${proposal.blockTime + latencySec}`);
  }
  if (typeof block.baseFeePerGas !== 'bigint' || block.baseFeePerGas <= 0n) {
    throw new Error(`paperFill: the landing block ${block.number} has no usable base fee (${block.baseFeePerGas})`);
  }
  const baseFee = block.baseFeePerGas;

  let outRaw = null; // null: the swap itself would revert at the landing block
  try {
    outRaw = await quoteExactInAt(rpc, poolInfo, { side, amountInRaw, blockTag: block.number });
  } catch (err) {
    if (!isRevert(err)) throw err;
  }
  const slippageBps = outRaw !== null && expectedOutRaw > 0n ? Number(((expectedOutRaw - outRaw) * 1000000n) / expectedOutRaw) / 100 : null;
  const base = {
    id: null, mode: 'paper', decisionId: null, side, blockNumber: block.number, blockTime: block.timestamp,
    amountInRaw: amountInRaw.toString(), expectedOutRaw: expectedOutRaw.toString(), minOutRaw: minOutRaw.toString(),
    slippageBps, impactBps: proposal.impactBps, txHash: null, at: new Date(block.timestamp * 1000),
  };

  if (paperReverts(outRaw, minOutRaw)) {
    return { ...base, status: 'reverted', amountOutRaw: '0', quoteRaw: '0', tokenRaw: '0', price: null, feeRaw: '0', gasWei: (REVERT_GAS * baseFee).toString() };
  }

  const gas = await swapGas(rpc, poolInfo, { side, amountInRaw, minOutRaw, from, block });
  const path = wantsPath ? await pathAt({ readPathAt, fillPath }, block.number, proposal, poolInfo) : null;
  const { quoteRaw, tokenRaw, feeRaw } = paperLegs({ side, amountInRaw, outRaw, feePips: proposal.feePips });
  const tokens = toNum(tokenRaw, poolInfo.tokenDecimals);
  return {
    ...base,
    status: 'filled',
    amountOutRaw: outRaw.toString(),
    quoteRaw: quoteRaw.toString(),
    tokenRaw: tokenRaw.toString(),
    price: tokens > 0 ? toNum(quoteRaw, poolInfo.quoteDecimals) / tokens : null,
    feeRaw: feeRaw.toString(),
    gasWei: (gas * baseFee).toString(),
    ...(path || {}),
  };
}

module.exports = { paperFill, paperLegs, paperReverts, REVERT_GAS };
