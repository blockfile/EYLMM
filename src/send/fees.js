'use strict';

// Elysium charges tips in full, and ethers v6 falls back to a 1 gwei tip when
// eth_maxPriorityFeePerGas fails, which about triples a transaction's cost.
// So every transaction gets these fields from us, complete, before signing.

const ELYSIUM = 99901;

function feeFieldsFromBase(baseFeePerGas, chainId = ELYSIUM) {
  const base = BigInt(baseFeePerGas);
  const floor = (base * 11n + 9n) / 10n; // ceil(1.1 × base)
  const doubled = base * 2n;
  return { type: 2, chainId, maxPriorityFeePerGas: 0n, maxFeePerGas: doubled > floor ? doubled : floor };
}

async function feeFields(rpc, chainId = ELYSIUM) {
  const block = await rpc.call('eth_getBlockByNumber', ['latest', false]);
  if (!block || block.baseFeePerGas === undefined || block.baseFeePerGas === null) {
    throw new Error('latest block has no baseFeePerGas; refusing to fall back to a legacy gas price');
  }
  return feeFieldsFromBase(block.baseFeePerGas, chainId);
}

function raiseTo(fields, need) {
  const n = BigInt(need);
  return n > fields.maxFeePerGas ? { ...fields, maxFeePerGas: n } : fields;
}

module.exports = { feeFieldsFromBase, feeFields, raiseTo };
