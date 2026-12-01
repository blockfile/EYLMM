'use strict';
const { getAddress, MaxUint256, toQuantity } = require('ethers');
const { LENS, ROUTER, ERC20, HYPE } = require('./abi');
const { callView, callMany, latestBlock } = require('./call');

const GAS = { hypeTransfer: 21000n, approve: 100000n, swapCap: 350000n };

const keyTuple = (k) => [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks];
const buyDirection = (quoteIsCurrency0) => Boolean(quoteIsCurrency0);
const sellDirection = (quoteIsCurrency0) => !quoteIsCurrency0;

async function tokenView(rpc, lens, token) {
  const [v] = await callView(rpc, { to: lens, iface: LENS, fn: 'tokenView', args: [token] });
  // Field names per implementation-facts.md §1.
  const k = v.key;
  const key = { currency0: getAddress(k.currency0), currency1: getAddress(k.currency1), fee: Number(k.fee), tickSpacing: Number(k.tickSpacing), hooks: getAddress(k.hooks) };
  const quoteIsCurrency0 = Boolean(v.config.quoteIsCurrency0);
  return { key, quoteIsCurrency0, quote: quoteIsCurrency0 ? key.currency0 : key.currency1, raw: v };
}

// quoteExactIn is on LaunchRouter (not the lens) and is not a view; eth_call it anyway.
async function quoteExactIn(rpc, router, { key, zeroForOne, amountIn, blockTag = 'latest' }) {
  const r = await callView(rpc, { to: router, iface: ROUTER, fn: 'quoteExactIn', args: [keyTuple(key), zeroForOne, amountIn], blockTag });
  return BigInt(r[0]);
}

// Buy k gets quote(S_k) - quote(S_{k-1}), S the running sum of amounts, all at one block.
// An omitted or 'latest' blockTag is resolved once to a concrete block number, because
// callMany sends chunks of 50 and a new block between chunks would break the math.
// Each entry carries the blockTag it was priced at.
async function planBurst(rpc, router, { key, zeroForOne, amounts, slippageBps, blockTag = 'latest' }) {
  if (blockTag === 'latest') blockTag = toQuantity((await latestBlock(rpc)).number);
  const cumulative = [];
  let s = 0n;
  for (const a of amounts) { s += a; cumulative.push(s); }
  const quotes = await callMany(rpc, cumulative.map((amountIn) => ({ to: router, iface: ROUTER, fn: 'quoteExactIn', args: [keyTuple(key), zeroForOne, amountIn] })), { blockTag });
  let prev = 0n;
  return amounts.map((amountIn, k) => {
    const q = BigInt(quotes[k][0]);
    const expectedOut = q - prev;
    prev = q;
    return { amountIn, expectedOut, minOut: (expectedOut * BigInt(10000 - slippageBps)) / 10000n, blockTag };
  });
}

function swap({ router, key, zeroForOne, amountIn, minOut, recipient, deadline, value }) {
  return { to: router, data: ROUTER.encodeFunctionData('swapExactIn', [[keyTuple(key), zeroForOne, amountIn, minOut, recipient, deadline]]), value };
}

function buildBuy({ router, key, quoteIsCurrency0, quote, amountIn, minOut, recipient, deadline }) {
  const native = getAddress(quote) === HYPE;
  return swap({ router, key, zeroForOne: buyDirection(quoteIsCurrency0), amountIn, minOut, recipient, deadline, value: native ? amountIn : 0n });
}

function buildSell({ router, key, quoteIsCurrency0, amountIn, minOut, recipient, deadline }) {
  return swap({ router, key, zeroForOne: sellDirection(quoteIsCurrency0), amountIn, minOut, recipient, deadline, value: 0n });
}

const buildApprove = ({ token, spender, amount = MaxUint256 }) => ({ to: token, data: ERC20.encodeFunctionData('approve', [spender, amount]), value: 0n });
const buildTransfer = ({ token, to, amount }) => ({ to: token, data: ERC20.encodeFunctionData('transfer', [to, amount]), value: 0n });
const buildHypeTransfer = ({ to, amount }) => ({ to, data: '0x', value: amount });

module.exports = { GAS, tokenView, quoteExactIn, planBurst, buildBuy, buildSell, buildApprove, buildTransfer, buildHypeTransfer, buyDirection, sellDirection, keyTuple };
