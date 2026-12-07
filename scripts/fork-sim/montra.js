'use strict';
// Montra on the fork, for the simulation scripts. Reads go through ELYMM's own code (src/montra,
// src/rpc/client.js) with its RPC set to the fork URL, after the guard. Sends go through a signer
// from safety.js, with Elysium's fee fields set here (type 2, no tip, max fee twice the base fee),
// as ELYMM sets them (src/send/fees.js), so ethers never fills in a 1 gwei tip.
const { AbiCoder, MaxUint256, ZeroAddress, ZeroHash, concat, getAddress, getCreate2Address, hexlify, keccak256, randomBytes } = require('ethers');
const { createRpc } = require('../../src/rpc/client');
const { loadAddresses, isKnownHook } = require('../../src/montra/registry');
const { FACTORY, HOOK, LENS, ROUTER, TOKEN, SPLITTER, POOL_MANAGER, ERC20, ALL_ERRORS } = require('../../src/montra/abi');
const { callView, callMany } = require('../../src/montra/call');
const { CHAIN_ID, REGISTRY } = require('./config');
const { assertLocalFork } = require('./safety');

const HYPE = ZeroAddress;
const DYNAMIC_FEE = 0x800000;
const TICK_SPACING = 200;
const coder = AbiCoder.defaultAbiCoder();
// The HYPE rows sit on a grid at ids 0-39 (5 tiers x 8 windows; montra-launcher implementation facts
// 3.3, still so on 2026-12-08): they are read first, the rest of the menu only if none matched.
const HYPE_GRID_ROWS = 40;
// The anti-snipe windows Montra's menu offers, in seconds (0: none).
const WINDOWS = [0, 5, 10, 30, 60, 300, 900, 1800];

// ELYMM's read client on the fork URL, after the guard. Never a send: allowSend false.
async function readRpc(url) {
  await assertLocalFork(url);
  return createRpc({ url, allowSend: false });
}

// Montra's addresses from the registry (ELYMM's loadAddresses).
const montraAddresses = (rpc) => loadAddresses(rpc, REGISTRY);

const keyTuple = (k) => [k.currency0, k.currency1, k.fee, k.tickSpacing, k.hooks];

// A revert as "Name(args)" when the Montra ABIs know it.
function revertName(err) {
  const data = err && (err.data || (err.info && err.info.error && err.info.error.data) || (err.error && err.error.data));
  if (typeof data === 'string' && data.startsWith('0x') && data.length >= 10) {
    try {
      const p = ALL_ERRORS.parseError(data);
      if (p) return `${p.name}(${p.args.map(String).join(', ')})`;
    } catch { /* unknown error */ }
    return `revert ${data.slice(0, 10)}`;
  }
  return (err && (err.shortMessage || err.message)) || String(err);
}

// The menu row for (quote, tier, window): enabled, published, well formed. Several matches: refused.
async function findLaunchRow(rpc, factory, { tierPct, windowSec, quote = HYPE }) {
  if (!WINDOWS.includes(windowSec)) throw new Error(`Montra offers anti-snipe windows of ${WINDOWS.join(', ')} seconds, not ${windowSec}`);
  const [count] = await callView(rpc, { to: factory, iface: FACTORY, fn: 'configCount' });
  const n = Number(count);
  const q = getAddress(quote);
  const scan = async (from, to) => {
    const ids = Array.from({ length: Math.max(0, to - from) }, (_, i) => from + i);
    const hits = [];
    for (let i = 0; i < ids.length; i += 20) {
      const chunk = ids.slice(i, i + 20);
      const rows = await callMany(rpc, chunk.map((id) => ({ to: factory, iface: FACTORY, fn: 'getConfig', args: [id] })));
      rows.forEach(([c], k) => {
        const start = Number(c.earlyBuyFeeStartPips);
        const window = Number(c.earlyBuyFeeWindow);
        const wellFormed = (start === 0 && window === 0) || (start > 0 && window > 0);
        if (c.exists && c.enabled && wellFormed && getAddress(c.quote) === q && Number(c.totalFeePips) === Math.round(tierPct * 10000) && window === windowSec) {
          hits.push({ id: chunk[k], config: c });
        }
      });
    }
    return hits;
  };
  let hits = await scan(0, Math.min(HYPE_GRID_ROWS, n));
  if (!hits.length && n > HYPE_GRID_ROWS) hits = await scan(HYPE_GRID_ROWS, n);
  if (hits.length > 1) throw new Error(`Montra's menu has several rows for ${tierPct}% with a ${windowSec}s window (ids ${hits.map((h) => h.id).join(', ')}); refusing to guess`);
  if (!hits.length) throw new Error(`Montra's menu has no enabled row for ${tierPct}% with a ${windowSec}s window`);
  const { id, config: c } = hits[0];
  return {
    id,
    quote: getAddress(c.quote),
    totalFeePips: Number(c.totalFeePips),
    totalFeeMinPips: Number(c.totalFeeMinPips),
    protocolFeePips: Number(c.protocolFeePips),
    lpFeePips: Number(c.lpFeePips),
    earlyBuyFeeStartPips: Number(c.earlyBuyFeeStartPips),
    earlyBuyFeeWindow: Number(c.earlyBuyFeeWindow),
    moduleSetId: Number(c.moduleSetId),
    baseSupply: BigInt(c.baseSupply),
    startTick: Number(c.startTick),
  };
}

async function moduleSet(rpc, factory, moduleSetId) {
  const [set] = await callView(rpc, { to: factory, iface: FACTORY, fn: 'getModuleSet', args: [moduleSetId] });
  return { hook: getAddress(set.hook), tokenMaster: getAddress(set.tokenMaster), splitterMaster: getAddress(set.splitterMaster) };
}

// Address predictions, as the owner's launch tooling makes them (montra-launcher src/montra/launch.js).
const CLONE_PREFIX = '0x3d602d80600a3d3981f3363d3d373d3d3d363d73';
const CLONE_SUFFIX = '0x5af43d82803e903d91602b57fd5bf3';
const cloneInitCodeHash = (master) => keccak256(concat([CLONE_PREFIX, getAddress(master), CLONE_SUFFIX]));

function predictTokenLocal({ factory, sender, salt, tokenMaster }) {
  const innerSalt = keccak256(coder.encode(['address', 'bytes32'], [sender, salt]));
  return getCreate2Address(getAddress(factory), innerSalt, cloneInitCodeHash(tokenMaster));
}

function poolKeyFor({ quote, token, hook }) {
  const q = getAddress(quote);
  const t = getAddress(token);
  const [currency0, currency1] = BigInt(q) < BigInt(t) ? [q, t] : [t, q];
  return { currency0, currency1, fee: DYNAMIC_FEE, tickSpacing: TICK_SPACING, hooks: getAddress(hook) };
}

const poolIdOf = (key) => keccak256(coder.encode(['address', 'address', 'uint24', 'int24', 'address'], keyTuple(key)));

const newSalt = () => hexlify(randomBytes(32));

function launchParams({ name, symbol, metadataURI, logo, description, configId, supply = 0n, salt, recipients, shares, firstBuyAmount, firstBuyMinOut }) {
  return {
    name, symbol, metadataURI,
    profile: { logo, description, socials: { telegram: '', twitter: '', discord: '', website: '', extra: '' } },
    configId: BigInt(configId), supply: BigInt(supply), salt,
    feeRecipients: recipients, feeShares: shares,
    firstBuyAmount: BigInt(firstBuyAmount), firstBuyMinOut: BigInt(firstBuyMinOut),
    permit: { deadline: 0n, v: 0, r: ZeroHash, s: ZeroHash },
  };
}

// Elysium's fee fields: type 2, no tip, max fee twice the latest base fee (ELYMM's send/fees.js).
async function feeFields(provider) {
  const block = await provider.getBlock('latest');
  if (!block || block.baseFeePerGas === null || block.baseFeePerGas === undefined) throw new Error('the latest block has no base fee');
  return { type: 2, chainId: BigInt(CHAIN_ID), maxPriorityFeePerGas: 0n, maxFeePerGas: block.baseFeePerGas * 2n };
}

// Sends one transaction and waits for its receipt; a revert throws with the decoded reason.
// gasLimit: given, else the estimate x 1.3.
async function sendTx(signer, tx, { label = 'transaction', gasLimit = null } = {}) {
  let gas = gasLimit;
  if (gas === null) {
    try {
      gas = ((await signer.estimateGas({ ...tx, from: signer.address })) * 13n) / 10n;
    } catch (err) {
      throw new Error(`${label} would revert: ${revertName(err)}`);
    }
  }
  const sent = await signer.sendTransaction({ ...tx, ...(await feeFields(signer.provider)), gasLimit: gas });
  let receipt;
  try {
    receipt = await sent.wait();
  } catch (err) {
    throw new Error(`${label} (${sent.hash}) failed: ${revertName(err)}`);
  }
  if (!receipt || receipt.status !== 1) throw new Error(`${label} (${sent.hash}) reverted`);
  return receipt;
}

// The launch receipt's TokenLaunched, FeeSplitterDeployed and PoolManager Initialize.
function decodeLaunch(receipt, { factory, poolManager }) {
  let launched = null;
  let splitter = null;
  let init = null;
  for (const log of receipt.logs) {
    const at = getAddress(log.address);
    if (at === getAddress(factory)) {
      try {
        const p = FACTORY.parseLog(log);
        if (p && p.name === 'TokenLaunched') launched = p.args;
        if (p && p.name === 'FeeSplitterDeployed') splitter = p.args;
      } catch { /* another factory event */ }
    } else if (at === getAddress(poolManager)) {
      try {
        const p = POOL_MANAGER.parseLog(log);
        if (p && p.name === 'Initialize') init = p.args;
      } catch { /* another pool manager event */ }
    }
  }
  if (!launched) throw new Error('no TokenLaunched in the launch receipt');
  return {
    token: getAddress(launched.token),
    creator: getAddress(launched.creator),
    poolId: launched.poolId,
    configId: Number(launched.configId),
    quote: getAddress(launched.quote),
    quoteIsCurrency0: launched.quoteIsCurrency0,
    supply: BigInt(launched.supply),
    feeRecipient: getAddress(launched.feeRecipient),
    feeLocked: launched.feeLocked,
    firstBuyIn: BigInt(launched.firstBuyIn),
    firstBuyOut: BigInt(launched.firstBuyOut),
    splitter: splitter ? { address: getAddress(splitter.splitter), recipients: [...splitter.recipients].map(getAddress), shares: [...splitter.shares].map(Number) } : null,
    key: init ? { currency0: getAddress(init.currency0), currency1: getAddress(init.currency1), fee: Number(init.fee), tickSpacing: Number(init.tickSpacing), hooks: getAddress(init.hooks) } : null,
  };
}

// The anti-snipe state now: lens.buyFeeSchedule and hook.currentBuyFeeRate, in pips.
async function antiSnipe(rpc, { lens, hook, poolId }) {
  const [[startPips, endPips, startsAt, endsAt, nowPips], [rate]] = await callMany(rpc, [
    { to: lens, iface: LENS, fn: 'buyFeeSchedule', args: [hook, poolId] },
    { to: hook, iface: HOOK, fn: 'currentBuyFeeRate', args: [poolId] },
  ]);
  return { startPips: Number(startPips), endPips: Number(endPips), startsAt: Number(startsAt), endsAt: Number(endsAt), nowPips: Number(nowPips), currentBuyFeeRate: Number(rate) };
}

// LaunchRouter.quoteExactIn (not a view; eth_call). side: 'buy' spends HYPE, 'sell' spends token.
async function quote(rpc, { router, key, quoteIsCurrency0, side, amountIn, blockTag = 'latest' }) {
  const zeroForOne = side === 'buy' ? Boolean(quoteIsCurrency0) : !quoteIsCurrency0;
  const [out] = await callView(rpc, { to: router, iface: ROUTER, fn: 'quoteExactIn', args: [keyTuple(key), zeroForOne, amountIn], blockTag });
  return BigInt(out);
}

function swapTx({ router, key, quoteIsCurrency0, side, amountIn, minOut, recipient, deadline }) {
  const zeroForOne = side === 'buy' ? Boolean(quoteIsCurrency0) : !quoteIsCurrency0;
  const nativeIn = (zeroForOne ? key.currency0 : key.currency1) === HYPE;
  return {
    to: router,
    data: ROUTER.encodeFunctionData('swapExactIn', [[keyTuple(key), zeroForOne, amountIn, minOut, recipient, deadline]]),
    value: nativeIn ? amountIn : 0n,
  };
}

const approveTx = ({ token, spender, amount = MaxUint256 }) => ({ to: token, data: ERC20.encodeFunctionData('approve', [spender, amount]), value: 0n });

module.exports = {
  HYPE, WINDOWS, DYNAMIC_FEE, TICK_SPACING,
  readRpc, montraAddresses, isKnownHook, findLaunchRow, moduleSet, predictTokenLocal, poolKeyFor, poolIdOf, newSalt,
  launchParams, feeFields, sendTx, decodeLaunch, antiSnipe, quote, swapTx, approveTx, keyTuple, revertName,
  FACTORY, HOOK, LENS, ROUTER, TOKEN, SPLITTER, POOL_MANAGER, ERC20, callView, callMany,
};
