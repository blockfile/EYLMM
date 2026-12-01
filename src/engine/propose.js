'use strict';
const { toNum, toRaw, impactBps } = require('../market/price');
const { quoteExactInAt } = require('../market/pool');

// A JS number to raw units via a fixed-point string (never exponent notation).
const rawOf = (value, decimals) => toRaw(value.toFixed(Math.min(decimals, 20)), decimals);

function waitProposal(signal, poolRead, reason = signal.reason) {
  return {
    action: 'wait', reason, d: signal.d, t: signal.t,
    amountInRaw: 0n, amountInQuote: 0, expectedOutRaw: 0n, minOutRaw: 0n, impactBps: 0,
    blockNumber: poolRead.blockNumber, blockTime: poolRead.blockTime, state: signal.state, feePips: poolRead.totalFee,
  };
}

// Spec 5.1 "The result is a proposal": the amount in, the expected out from quoteExactIn at the
// block that was read, the minimum out after slippage, and the price impact beyond the fee.
async function buildProposal({ rpc, poolInfo, poolRead, signal, balances, engine }) {
  if (signal.action !== 'buy' && signal.action !== 'sell') return waitProposal(signal, poolRead);
  const side = signal.action;
  const { mid } = poolRead;
  let amountInRaw;
  let amountInQuote;
  if (side === 'buy') {
    amountInRaw = rawOf(signal.sizeQuote, poolInfo.quoteDecimals);
    amountInQuote = toNum(amountInRaw, poolInfo.quoteDecimals);
  } else {
    const wanted = rawOf(signal.sizeQuote / mid, poolInfo.tokenDecimals);
    const have = BigInt(balances.tokenRaw ?? 0);
    amountInRaw = wanted < have ? wanted : have;
    amountInQuote = toNum(amountInRaw, poolInfo.tokenDecimals) * mid;
  }
  if (amountInRaw <= 0n) return waitProposal(signal, poolRead, side === 'sell' ? 'no_tokens' : 'below_min_trade');
  if (amountInQuote < Number(engine.minTradeQuote)) return waitProposal(signal, poolRead, 'below_min_trade');

  const expectedOutRaw = await quoteExactInAt(rpc, poolInfo, { side, amountInRaw, blockTag: poolRead.blockNumber });
  const minOutRaw = (expectedOutRaw * BigInt(10000 - engine.slippageBps)) / 10000n;
  return {
    action: side,
    reason: signal.reason,
    d: signal.d,
    t: signal.t,
    amountInRaw,
    amountInQuote,
    expectedOutRaw,
    minOutRaw,
    impactBps: impactBps({ side, amountInRaw, amountOutRaw: expectedOutRaw, mid, totalFee: poolRead.totalFee, poolInfo }),
    blockNumber: poolRead.blockNumber,
    blockTime: poolRead.blockTime,
    state: signal.state,
    feePips: side === 'buy' ? poolRead.buyFee : poolRead.totalFee,
  };
}

module.exports = { buildProposal };
