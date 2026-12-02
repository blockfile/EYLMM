'use strict';
const { toNum, toRaw, impactBps } = require('../market/price');
const { quoteExactInAt } = require('../market/pool');

// A number or decimal string to raw units, truncated, never rounded up (see toRaw).
const rawOf = (value, decimals) => toRaw(value, decimals);

function waitProposal(signal, poolRead, reason = signal.reason) {
  return {
    action: 'wait', reason, d: signal.d, t: signal.t,
    amountInRaw: 0n, amountInQuote: 0, expectedOutRaw: 0n, minOutRaw: 0n, impactBps: 0,
    blockNumber: poolRead.blockNumber, blockTime: poolRead.blockTime, state: signal.state, feePips: poolRead.totalFee,
  };
}

// The order a buy or sell signal asks for: a buy spends sizeQuote of the quote; a sell spends
// sizeQuote's worth of tokens at mid, at most the tokens held (tokenRaw). Pure.
// → { amountInRaw, amountInQuote }, or { wait: reason } when there is nothing to trade or the
// amount is under MIN_TRADE_QUOTE.
function orderSize({ signal, mid, tokenRaw, poolInfo, engine }) {
  let amountInRaw;
  let amountInQuote;
  if (signal.action === 'buy') {
    amountInRaw = rawOf(signal.sizeQuote, poolInfo.quoteDecimals);
    amountInQuote = toNum(amountInRaw, poolInfo.quoteDecimals);
  } else {
    const wanted = rawOf(signal.sizeQuote / mid, poolInfo.tokenDecimals);
    const have = BigInt(tokenRaw ?? 0);
    amountInRaw = wanted < have ? wanted : have;
    amountInQuote = toNum(amountInRaw, poolInfo.tokenDecimals) * mid;
  }
  if (amountInRaw <= 0n) return { wait: signal.action === 'sell' ? 'no_tokens' : 'below_min_trade' };
  // Truncation to raw units only ever shrinks the amount, by at most one raw unit: far under 1e-9 relative.
  // signal.js has already held the size to the minimum, so a sell sized at it must not be refused for that.
  if (amountInQuote < Number(engine.minTradeQuote) * (1 - 1e-9)) return { wait: 'below_min_trade' };
  return { amountInRaw, amountInQuote };
}

// The minimum out after SLIPPAGE_BPS, rounded down.
const minOutOf = (expectedOutRaw, slippageBps) => (BigInt(expectedOutRaw) * BigInt(10000 - slippageBps)) / 10000n;

// The proposal for an order (orderSize's) and its quote at the block read. Pure.
function tradeProposal({ signal, poolRead, poolInfo, order, expectedOutRaw, engine }) {
  const side = signal.action;
  const { mid } = poolRead;
  return {
    action: side,
    reason: signal.reason,
    d: signal.d,
    t: signal.t,
    amountInRaw: order.amountInRaw,
    amountInQuote: order.amountInQuote,
    expectedOutRaw,
    minOutRaw: minOutOf(expectedOutRaw, engine.slippageBps),
    impactBps: impactBps({ side, amountInRaw: order.amountInRaw, amountOutRaw: expectedOutRaw, mid, totalFee: poolRead.totalFee, poolInfo }),
    blockNumber: poolRead.blockNumber,
    blockTime: poolRead.blockTime,
    state: signal.state,
    feePips: side === 'buy' ? poolRead.buyFee : poolRead.totalFee,
  };
}

// Spec 5.1 "The result is a proposal": the amount in, the expected out from quoteExactIn at the
// block that was read, the minimum out after slippage, and the price impact beyond the fee.
async function buildProposal({ rpc, poolInfo, poolRead, signal, balances, engine }) {
  if (signal.action !== 'buy' && signal.action !== 'sell') return waitProposal(signal, poolRead);
  const order = orderSize({ signal, mid: poolRead.mid, tokenRaw: balances.tokenRaw, poolInfo, engine });
  if (order.wait) return waitProposal(signal, poolRead, order.wait);
  const expectedOutRaw = await quoteExactInAt(rpc, poolInfo, { side: signal.action, amountInRaw: order.amountInRaw, blockTag: poolRead.blockNumber });
  return tradeProposal({ signal, poolRead, poolInfo, order, expectedOutRaw, engine });
}

// Stage 3 spec §A5.6 step 4: the proposal again at a smaller amount, quoted at the read's block, its
// reason marked "; fit to own bands". `proposal` stands in for the signal (action, reason, d, t,
// state). → the new proposal.
async function requoteProposal({ rpc, poolInfo, poolRead, proposal, amountInRaw, engine }) {
  const side = proposal.action;
  const amountInQuote = side === 'buy' ? toNum(amountInRaw, poolInfo.quoteDecimals) : toNum(amountInRaw, poolInfo.tokenDecimals) * poolRead.mid;
  const expectedOutRaw = await quoteExactInAt(rpc, poolInfo, { side, amountInRaw, blockTag: poolRead.blockNumber });
  const out = tradeProposal({ signal: proposal, poolRead, poolInfo, order: { amountInRaw, amountInQuote }, expectedOutRaw, engine });
  return { ...out, reason: `${proposal.reason}; fit to own bands` };
}

module.exports = { buildProposal, waitProposal, orderSize, minOutOf, tradeProposal, requoteProposal };
