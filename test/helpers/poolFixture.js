'use strict';
// A Montra pool fixture (native HYPE quote as currency0, 18 decimals both sides) and a fake RPC
// whose LaunchRouter answers quoteExactIn from a test-supplied function. No network.
const { ZeroAddress, getAddress } = require('ethers');
const { ROUTER } = require('../../src/montra/abi');
const { fakeRpc } = require('./fakeRpc');
const { RpcError } = require('../../src/rpc/client');
const { ethCallHandler } = require('./ethCall');

const ADDR = Object.freeze({
  token: getAddress('0x7a11000000000000000000000000000000007a11'),
  hook: getAddress('0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec'),
  lens: getAddress('0xb4c202910c40c3a83f6c55683460790aaec487d4'),
  router: getAddress('0xc6e9a8e1a99023b67067b8a3605403b8d7b3a157'),
  poolManager: getAddress('0xe2e105d3f7209a9da11f83ccf3e7398a753823f1'),
  quoter: getAddress('0x379f556c5a748bd7cc9baf0f7a344094ac1814f5'),
  universalRouter: getAddress('0xa13f7611115752deb2b13813bdde16a5073e4b45'),
  permit2: getAddress('0x000000000022d473030f116ddee9f6b43ac78ba3'),
  factory: getAddress('0x38d3ef3a06d18fa3286fb5deafe611be725fcd15'),
});

function poolInfoFixture(overrides = {}) {
  return {
    token: ADDR.token.toLowerCase(),
    hook: ADDR.hook,
    poolId: `0x${'aa'.repeat(32)}`,
    key: { currency0: ZeroAddress, currency1: ADDR.token, fee: 0x800000, tickSpacing: 200, hooks: ADDR.hook },
    quote: ZeroAddress,
    quoteIsNative: true,
    quoteIsCurrency0: true,
    tokenDecimals: 18,
    quoteDecimals: 18,
    quoteSymbol: 'HYPE',
    tokenSymbol: 'TKN',
    addresses: {
      lens: ADDR.lens, router: ADDR.router, poolManager: ADDR.poolManager, quoter: ADDR.quoter,
      universalRouter: ADDR.universalRouter, permit2: ADDR.permit2, factory: ADDR.factory,
    },
    ...overrides,
  };
}

// quote(side, amountIn, blockTag) → bigint, or throw to make the eth_call fail.
// estimateGas(params) → hex string, or throw; leaving it out makes eth_estimateGas fail.
function routerRpc({ poolInfo = poolInfoFixture(), quote, estimateGas } = {}) {
  const quotes = [];
  let blockTag = null;
  const handler = ethCallHandler({ [poolInfo.addresses.router]: { iface: ROUTER, fns: {
    quoteExactIn: ([, zeroForOne, amountIn]) => {
      const side = zeroForOne === poolInfo.quoteIsCurrency0 ? 'buy' : 'sell';
      quotes.push({ side, amountIn: BigInt(amountIn), blockTag });
      return [quote(side, BigInt(amountIn), blockTag)];
    },
  } } });
  const rpc = fakeRpc({
    eth_call: (params) => {
      blockTag = params[1];
      return handler(params);
    },
    eth_estimateGas: (params) => {
      if (!estimateGas) throw new RpcError({ code: -32601, message: 'fake: eth_estimateGas unavailable' });
      return estimateGas(params);
    },
  });
  return { rpc, quotes };
}

module.exports = { ADDR, poolInfoFixture, routerRpc };
