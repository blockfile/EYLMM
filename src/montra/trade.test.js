'use strict';
const { getAddress } = require('ethers');
const test = require('node:test');
const assert = require('node:assert/strict');
const T = require('./trade');
const { LENS, ROUTER, ERC20, HYPE } = require('./abi');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { ethCallHandler } = require('../../test/helpers/ethCall');

const LENS_ADDR = '0x0000000000000000000000000000000000000f02';
const ROUTER_ADDR = '0x0000000000000000000000000000000000000f03';
const TOKEN = '0x00000000000000000000000000000000000000d1';
const KEY = { currency0: HYPE, currency1: TOKEN, fee: 0x800000, tickSpacing: 200, hooks: '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC' };

// A toy curve: out = in * 1000 / (1 + in / 1e18), decreasing marginal output.
const curve = (amountIn) => (amountIn * 1000n * 10n ** 18n) / (10n ** 18n + amountIn);

function resultFor(fn, amountOut) {
  const outs = ROUTER.getFunction(fn).outputs;
  return outs.map((o, i) => (i === 0 ? amountOut : o.baseType === 'bool' ? false : 0n));
}
function lensRpc() {
  return fakeRpc({ eth_call: ethCallHandler({ [ROUTER_ADDR]: { iface: ROUTER, fns: {
    quoteExactIn: (args) => resultFor('quoteExactIn', curve(BigInt(args[2]))),
  } } }) });
}

test('quoteExactIn passes key, direction and amount', async () => {
  const rpc = lensRpc();
  assert.equal(await T.quoteExactIn(rpc, ROUTER_ADDR, { key: KEY, zeroForOne: true, amountIn: 10n ** 18n }), curve(10n ** 18n));
});

test('planBurst prices buy k as quote(S_k) - quote(S_{k-1}) at one block', async () => {
  const rpc = lensRpc();
  const amounts = [10n ** 17n, 2n * 10n ** 17n, 10n ** 17n];
  const plan = await T.planBurst(rpc, ROUTER_ADDR, { key: KEY, zeroForOne: true, amounts, slippageBps: 100, blockTag: '0x10' });
  const S = [0n, 10n ** 17n, 3n * 10n ** 17n, 4n * 10n ** 17n];
  plan.forEach((p, k) => {
    assert.equal(p.amountIn, amounts[k]);
    assert.equal(p.expectedOut, curve(S[k + 1]) - curve(S[k]));
    assert.equal(p.minOut, (p.expectedOut * 9900n) / 10000n);
  });
  const evals = rpc.calls.filter((c) => c.method === 'eth_call');
  assert.equal(evals.length, 3);
  assert.ok(evals.every((c) => c.params[1] === '0x10'));
});

test('buy on HYPE carries value = amountIn exactly; sell and ERC-20 buy carry 0', () => {
  const buy = T.buildBuy({ router: ROUTER_ADDR, key: KEY, quoteIsCurrency0: true, quote: HYPE, amountIn: 7n, minOut: 1n, recipient: TOKEN, deadline: 100 });
  assert.equal(buy.value, 7n);
  assert.equal(buy.to, ROUTER_ADDR);
  const args = ROUTER.decodeFunctionData('swapExactIn', buy.data)[0];
  assert.equal(args.zeroForOne, true);
  assert.equal(args.amountIn, 7n);
  assert.equal(args.minAmountOut, 1n);
  const sell = T.buildSell({ router: ROUTER_ADDR, key: KEY, quoteIsCurrency0: true, amountIn: 5n, minOut: 1n, recipient: TOKEN, deadline: 100 });
  assert.equal(sell.value, 0n);
  assert.equal(ROUTER.decodeFunctionData('swapExactIn', sell.data)[0].zeroForOne, false);
  const erc = T.buildBuy({ router: ROUTER_ADDR, key: KEY, quoteIsCurrency0: false, quote: '0x00000000000000000000000000000000000000aa', amountIn: 7n, minOut: 1n, recipient: TOKEN, deadline: 100 });
  assert.equal(erc.value, 0n);
  assert.equal(ROUTER.decodeFunctionData('swapExactIn', erc.data)[0].zeroForOne, false);
});

test('directions', () => {
  assert.equal(T.buyDirection(true), true);
  assert.equal(T.sellDirection(true), false);
  assert.equal(T.buyDirection(false), false);
  assert.equal(T.sellDirection(false), true);
});

test('approve, ERC-20 transfer and HYPE transfer', () => {
  const a = T.buildApprove({ token: TOKEN, spender: ROUTER_ADDR });
  assert.equal(ERC20.decodeFunctionData('approve', a.data)[1], 2n ** 256n - 1n);
  const t = T.buildTransfer({ token: TOKEN, to: ROUTER_ADDR, amount: 9n });
  assert.equal(ERC20.decodeFunctionData('transfer', t.data)[1], 9n);
  assert.deepEqual(T.buildHypeTransfer({ to: TOKEN, amount: 3n }), { to: TOKEN, data: '0x', value: 3n });
  assert.deepEqual(T.GAS, { hypeTransfer: 21000n, approve: 100000n, swapCap: 350000n });
});

test('tokenView returns key and quoteIsCurrency0 from the lens struct', async () => {
  const out = LENS.getFunction('tokenView').outputs[0];
  const fill = (p) => {
    if (p.baseType === 'tuple') return p.components.map(fill);
    if (p.baseType === 'bool') return false;
    if (p.baseType === 'address') return '0x0000000000000000000000000000000000000000';
    return 0n;
  };
  const view = fill(out);
  const ci = (n) => out.components.findIndex((c) => c.name === n);
  view[ci('key')] = [KEY.currency0, KEY.currency1, KEY.fee, KEY.tickSpacing, KEY.hooks];
  const cfg = out.components[ci('config')];
  const cfgVals = fill(cfg);
  cfgVals[cfg.components.findIndex((c) => c.name === 'quoteIsCurrency0')] = true;
  view[ci('config')] = cfgVals;
  const rpc = fakeRpc({ eth_call: ethCallHandler({ [LENS_ADDR]: { iface: LENS, fns: { tokenView: () => [view] } } }) });
  const r = await T.tokenView(rpc, LENS_ADDR, TOKEN);
  assert.deepEqual(r.key, { ...KEY, currency1: getAddress(TOKEN), hooks: getAddress(KEY.hooks) });
  assert.equal(r.quoteIsCurrency0, true);
  assert.equal(r.quote, HYPE);
});

test('planBurst pins one block when blockTag is omitted, across several callMany chunks', async () => {
  const inner = ethCallHandler({ [ROUTER_ADDR]: { iface: ROUTER, fns: { quoteExactIn: (args) => resultFor('quoteExactIn', curve(BigInt(args[2]))) } } });
  const rpc = fakeRpc({
    eth_call: inner,
    eth_getBlockByNumber: () => ({ number: '0x20', timestamp: '0x1', baseFeePerGas: '0x1' }),
  });
  const amounts = Array.from({ length: 60 }, () => 10n ** 16n);
  const plan = await T.planBurst(rpc, ROUTER_ADDR, { key: KEY, zeroForOne: true, amounts, slippageBps: 100 });
  const evals = rpc.calls.filter((c) => c.method === 'eth_call');
  assert.equal(evals.length, 60);
  assert.ok(evals.every((c) => c.params[1] === '0x20'));
  assert.ok(plan.every((p) => p.blockTag === '0x20'));
});

test('planBurst with an explicit blockTag does not read the latest block', async () => {
  const rpc = lensRpc();
  const plan = await T.planBurst(rpc, ROUTER_ADDR, { key: KEY, zeroForOne: true, amounts: [10n ** 17n], slippageBps: 100, blockTag: '0x10' });
  assert.equal(rpc.calls.filter((c) => c.method === 'eth_getBlockByNumber').length, 0);
  assert.equal(plan[0].blockTag, '0x10');
});
