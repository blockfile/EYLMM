'use strict';
const { toQuantity } = require('ethers');
const { GAS, buildBuy, buildSell } = require('../montra/trade');
const { toNum } = require('../market/price');
const { quoteExactInAt } = require('../market/pool');

// Spec 5.3 "Paper". The fill is priced at the landing block: the first block whose timestamp is
// at least the decision block's time plus PAPER_LATENCY_SEC. Paper fills do not move the pool.
const REVERT_GAS = 60000n;
const PIPS = 1000000n;
const big = (x) => BigInt(x ?? 0);
const isRevert = (err) => Boolean(err && (err.revert || err.code === 3));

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
  } catch {
    return GAS.swapCap;
  }
}

async function paperFill({ rpc, poolInfo, proposal, latencySec, waitForBlock, from = null }) {
  const side = proposal.action;
  if (side !== 'buy' && side !== 'sell') throw new Error(`paperFill: cannot fill a ${side} proposal`);
  const amountInRaw = big(proposal.amountInRaw);
  const expectedOutRaw = big(proposal.expectedOutRaw);
  const minOutRaw = big(proposal.minOutRaw);
  const block = await waitForBlock(proposal.blockTime + latencySec);
  const baseFee = big(block.baseFeePerGas);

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
  };
}

module.exports = { paperFill, paperLegs, paperReverts, REVERT_GAS };
