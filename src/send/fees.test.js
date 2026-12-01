'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { feeFieldsFromBase, feeFields, raiseTo } = require('./fees');
const { fakeRpc } = require('../../test/helpers/fakeRpc');

test('type 2, tip exactly 0, cap at twice the base fee', () => {
  const f = feeFieldsFromBase('0x1dcd6500'); // 0.5 gwei
  assert.deepEqual(f, { type: 2, chainId: 99901, maxPriorityFeePerGas: 0n, maxFeePerGas: 1_000_000_000n });
});

test('the cap never falls below 1.1x base (rounded up)', () => {
  assert.equal(feeFieldsFromBase(0n).maxFeePerGas, 0n);
  assert.equal(feeFieldsFromBase(1n).maxFeePerGas, 2n);
  assert.equal(feeFieldsFromBase(10n).maxFeePerGas, 20n);
});

test('feeFields reads the latest block base fee', async () => {
  const rpc = fakeRpc({ eth_getBlockByNumber: ([tag, full]) => { assert.equal(tag, 'latest'); assert.equal(full, false); return { baseFeePerGas: '0x3b9aca00' }; } });
  const f = await feeFields(rpc);
  assert.equal(f.maxFeePerGas, 2_000_000_000n);
  assert.equal(f.maxPriorityFeePerGas, 0n);
});

test('a block without baseFeePerGas is an error, never a silent legacy price', async () => {
  const rpc = fakeRpc({ eth_getBlockByNumber: () => ({}) });
  await assert.rejects(feeFields(rpc), /baseFeePerGas/);
});

test('raiseTo only ever raises', () => {
  const f = feeFieldsFromBase(10n);
  assert.equal(raiseTo(f, 50n).maxFeePerGas, 50n);
  assert.equal(raiseTo(f, 5n).maxFeePerGas, 20n);
  assert.equal(raiseTo(f, '0x40').maxFeePerGas, 64n);
});
