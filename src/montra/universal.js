'use strict';
const { AbiCoder, Interface, ZeroAddress } = require('ethers');

const coder = AbiCoder.defaultAbiCoder();
const UNIVERSAL_ROUTER = new Interface(['function execute(bytes commands, bytes[] inputs, uint256 deadline) payable']);
const QUOTER = new Interface([
  'function quoteExactInput((address exactCurrency, (address intermediateCurrency, uint24 fee, int24 tickSpacing, address hooks, bytes hookData)[] path, uint128 exactAmount) params) returns (uint256 amountOut, uint256 gasEstimate)',
]);
const PERMIT2 = new Interface([
  'function approve(address token, address spender, uint160 amount, uint48 expiration)',
  'function allowance(address user, address token, address spender) view returns (uint160 amount, uint48 expiration, uint48 nonce)',
]);
const MAX_UINT160 = (1n << 160n) - 1n;
const V4_SWAP = '0x10';
const SWAP_EXACT_IN_SETTLE_TAKE = '0x070c0f';
const EXACT_IN = 'tuple(address,tuple(address,uint24,int24,address,bytes)[],uint256[],uint128,uint128)';

const pathTuple = (path) => path.map((p) => [p.intermediateCurrency, p.fee, p.tickSpacing, p.hooks, p.hookData || '0x']);

// MONTRA → (MONTRA's own Montra pool) → its quote → (a plain v4 pool) → HYPE. If MONTRA's pool
// were quoted in HYPE the second hop would not be needed.
function gasPath(montraPool, { fee, tickSpacing }) {
  const first = { intermediateCurrency: montraPool.quote, fee: montraPool.key.fee, tickSpacing: montraPool.key.tickSpacing, hooks: montraPool.key.hooks, hookData: '0x' };
  if (montraPool.quote === ZeroAddress) return [first];
  return [first, { intermediateCurrency: ZeroAddress, fee, tickSpacing, hooks: ZeroAddress, hookData: '0x' }];
}

function encodeExactIn({ currencyIn, path, amountIn, minOut, currencyOut }) {
  const params = [
    coder.encode([EXACT_IN], [[currencyIn, pathTuple(path), [], amountIn, minOut]]),
    coder.encode(['address', 'uint256'], [currencyIn, amountIn]),
    coder.encode(['address', 'uint256'], [currencyOut, minOut]),
  ];
  return coder.encode(['bytes', 'bytes[]'], [SWAP_EXACT_IN_SETTLE_TAKE, params]);
}

function buildExecute({ universalRouter, swapInput, deadline }) {
  return { to: universalRouter, data: UNIVERSAL_ROUTER.encodeFunctionData('execute', [V4_SWAP, [swapInput], deadline]), value: 0n };
}

// The quoter is not a view; eth_call it (docs 705).
async function quoteRoute(rpc, quoter, { currencyIn, path, amountIn, blockTag = 'latest' }) {
  const data = QUOTER.encodeFunctionData('quoteExactInput', [[currencyIn, pathTuple(path), amountIn]]);
  const out = await rpc.call('eth_call', [{ to: quoter, data }, blockTag]);
  return BigInt(QUOTER.decodeFunctionResult('quoteExactInput', out)[0]);
}

module.exports = { V4_SWAP, SWAP_EXACT_IN_SETTLE_TAKE, EXACT_IN, UNIVERSAL_ROUTER, QUOTER, PERMIT2, MAX_UINT160, gasPath, encodeExactIn, buildExecute, quoteRoute };
