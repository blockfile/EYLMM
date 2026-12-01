'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { AbiCoder, ZeroAddress } = require('ethers');
const { encodeExactIn, buildExecute, gasPath, UNIVERSAL_ROUTER } = require('./universal');

const coder = AbiCoder.defaultAbiCoder();
const MONTRA = '0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327';
const KNTQ = '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0';
const HOOK = '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC';
const montraPool = { quote: KNTQ, key: { fee: 0x800000, tickSpacing: 200, hooks: HOOK } };

test('the gas path is MONTRA\'s launch pool into KNTQ, then the plain pool into HYPE', () => {
  const path = gasPath(montraPool, { fee: 3000, tickSpacing: 60 });
  assert.deepEqual(path, [
    { intermediateCurrency: KNTQ, fee: 0x800000, tickSpacing: 200, hooks: HOOK, hookData: '0x' },
    { intermediateCurrency: ZeroAddress, fee: 3000, tickSpacing: 60, hooks: ZeroAddress, hookData: '0x' },
  ]);
});

test('a MONTRA pool quoted in HYPE needs one hop', () => {
  const path = gasPath({ ...montraPool, quote: ZeroAddress }, { fee: 3000, tickSpacing: 60 });
  assert.equal(path.length, 1);
  assert.equal(path[0].intermediateCurrency, ZeroAddress);
});

test('execute is one V4_SWAP of SWAP_EXACT_IN, SETTLE_ALL, TAKE_ALL in the deployed router\'s structs', () => {
  const path = gasPath(montraPool, { fee: 3000, tickSpacing: 60 });
  const input = encodeExactIn({ currencyIn: MONTRA, path, amountIn: 1000n, minOut: 7n, currencyOut: ZeroAddress });
  const tx = buildExecute({ universalRouter: '0xa13f7611115752deb2b13813bdde16a5073e4b45', swapInput: input, deadline: 123n });
  assert.equal(tx.value, 0n);
  const [commands, inputs, deadline] = UNIVERSAL_ROUTER.decodeFunctionData('execute', tx.data);
  assert.equal(commands, '0x10');
  assert.equal(deadline, 123n);
  const [actions, params] = coder.decode(['bytes', 'bytes[]'], inputs[0]);
  assert.equal(actions, '0x070c0f');
  const [exactIn] = coder.decode(['tuple(address,tuple(address,uint24,int24,address,bytes)[],uint256[],uint128,uint128)'], params[0]);
  assert.equal(exactIn[0], MONTRA);
  assert.equal(exactIn[1].length, 2);
  assert.equal(exactIn[1][0][0], KNTQ);
  assert.deepEqual([...exactIn[2]], []);
  assert.equal(exactIn[3], 1000n);
  assert.equal(exactIn[4], 7n);
  assert.deepEqual([...coder.decode(['address', 'uint256'], params[1])], [MONTRA, 1000n]);
  assert.deepEqual([...coder.decode(['address', 'uint256'], params[2])], [ZeroAddress, 7n]);
});
