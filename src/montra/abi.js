'use strict';
const { Interface, ZeroAddress } = require('ethers');
const abis = require('./abis.json');

// abis.json is { from, contracts: { <ContractName>: [fragments…] } }.
// Contract names: LaunchpadRegistry, LaunchFactory, LaunchHook, LaunchToken,
// LaunchLens, LaunchRouter, QuoteRegistry, FeeSplitter, PoolManager, … (see
// docs/research/implementation-facts.md §1).
function iface(key) {
  const fragments = abis.contracts && abis.contracts[key];
  if (!Array.isArray(fragments)) throw new Error(`abis.json has no ABI for "${key}"`);
  return new Interface(fragments);
}

const REGISTRY = iface('LaunchpadRegistry');
const FACTORY = iface('LaunchFactory');
const LENS = iface('LaunchLens');
const ROUTER = iface('LaunchRouter');
const HOOK = iface('LaunchHook');
const TOKEN = iface('LaunchToken');
const QUOTE_REGISTRY = iface('QuoteRegistry');
const POOL_MANAGER = iface('PoolManager');
const SPLITTER = iface('FeeSplitter');

const ERC20 = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function transfer(address to, uint256 amount) returns (bool)',
  'function decimals() view returns (uint8)',
  'function symbol() view returns (string)',
  'error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)',
  'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
]);

function allErrors() {
  const seen = new Map();
  for (const fragments of Object.values(abis.contracts)) {
    for (const f of fragments || []) {
      if (f.type !== 'error') continue;
      const sig = `${f.name}(${(f.inputs || []).map((i) => i.type).join(',')})`;
      if (!seen.has(sig)) seen.set(sig, f);
    }
  }
  for (const f of ERC20.fragments.filter((x) => x.type === 'error')) seen.set(f.format('sighash'), JSON.parse(f.format('json')));
  return new Interface([...seen.values()]);
}

module.exports = {
  REGISTRY, FACTORY, LENS, ROUTER, HOOK, TOKEN, QUOTE_REGISTRY, POOL_MANAGER, SPLITTER, ERC20,
  ALL_ERRORS: allErrors(),
  HYPE: ZeroAddress,
  HOLDERS: '0x0000000000000000000000000000000000000001',
};
