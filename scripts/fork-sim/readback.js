'use strict';
// The launched pool as ELYMM sees it (README.md, "readback.js"): ELYMM's own read code, with its
// RPC client pointed at the fork URL after the guard.
//   - src/market/pool.js: resolvePool (registry addresses, LaunchLens.tokenView, a registry-known
//     hook, the token's poolId, symbols), readPool (LaunchLens.poolView at one block), quoteExactInAt;
//   - src/learn/rpc.js scanLogs with the filters ELYMM's ingest uses (src/market/ingest.js): the
//     PoolManager's Swap and the hook's FeeAccrued, topic1 = the pool id, the trader as tx.from.
// (ingest.js itself is not loaded: it needs MongoDB, and its db module is being changed elsewhere.)
//
//   node scripts/fork-sim/readback.js [--rpc http://127.0.0.1:8545]
const { parseArgs } = require('node:util');
const { formatEther, getAddress, parseEther } = require('ethers');
const { createRpc } = require('../../src/rpc/client');
const { resolvePool, readPool, quoteExactInAt } = require('../../src/market/pool');
const { scanLogs, MAX_BLOCKS_INDEXED } = require('../../src/learn/rpc');
const { POOL_MANAGER, HOOK } = require('../../src/montra/abi');
const { FILES, REGISTRY, readJson } = require('./config');
const { assertLocalFork, ForkGuardError } = require('./safety');
const { forkUrlFromArgs } = require('./fork');

const SWAP = POOL_MANAGER.getEvent('Swap');
const FEE_ACCRUED = HOOK.getEvent('FeeAccrued');

// ELYMM's pool read of the launched token, checked against out/launch.json.
async function readBack({ url, launch }) {
  await assertLocalFork(url);
  const rpc = createRpc({ url, allowSend: false });
  const pool = await resolvePool(rpc, { registry: REGISTRY, token: launch.token });
  const state = await readPool(rpc, pool, {});
  const buyIn = parseEther('0.1');
  const sellIn = parseEther('100000');
  const [buyOut, sellOut] = await Promise.all([
    quoteExactInAt(rpc, pool, { side: 'buy', amountInRaw: buyIn, blockTag: state.blockNumber }),
    quoteExactInAt(rpc, pool, { side: 'sell', amountInRaw: sellIn, blockTag: state.blockNumber }),
  ]);
  const same = (a, b) => getAddress(a) === getAddress(b);
  const keyMatches = ['currency0', 'currency1', 'hooks'].every((k) => same(pool.key[k], launch.key[k])) && pool.key.fee === launch.key.fee && pool.key.tickSpacing === launch.key.tickSpacing;
  const checks = {
    token: same(pool.token, launch.token),
    poolId: pool.poolId === launch.poolId.toLowerCase(),
    hook: same(pool.hook, launch.hook),
    key: keyMatches,
    router: same(pool.addresses.router, launch.addresses.router),
    quoteIsNative: pool.quoteIsNative === true && pool.quoteSymbol === 'HYPE',
    symbol: pool.tokenSymbol === launch.symbol,
  };
  return { pool, state, quotes: { buy01HypeTokens: buyOut, sell100kTokensHype: sellOut }, checks, ok: Object.values(checks).every(Boolean) };
}

// The pool's swaps in [fromBlock, toBlock] the way ELYMM's ingest reads them.
async function readSwapLogs({ url, launch, fromBlock = launch.launchBlock, toBlock = null }) {
  await assertLocalFork(url);
  const rpc = createRpc({ url, allowSend: false });
  const head = toBlock === null ? Number(BigInt(await rpc.call('eth_blockNumber', []))) : toBlock;
  const get = async (address, topic) => {
    const out = [];
    await scanLogs(rpc, { address, topics: [topic, launch.poolId], fromBlock, toBlock: head, maxBlocks: MAX_BLOCKS_INDEXED, onRange: (logs) => { out.push(...logs); } });
    return out;
  };
  const [swapLogs, feeLogs] = await Promise.all([get(launch.addresses.poolManager, SWAP.topicHash), get(launch.hook, FEE_ACCRUED.topicHash)]);
  const hashes = [...new Set(swapLogs.map((l) => l.transactionHash))];
  const txs = await rpc.batch(hashes.map((h) => ({ method: 'eth_getTransactionByHash', params: [h] })));
  const traderOf = new Map(hashes.map((h, i) => [h, txs[i].result ? String(txs[i].result.from).toLowerCase() : null]));
  const swaps = swapLogs.map((l) => {
    const { args } = POOL_MANAGER.parseLog({ topics: l.topics, data: l.data });
    // v4 signs amounts from the swapper's side: negative is what it paid in (ingest.js zeroForOneOf).
    const zeroForOne = args.amount0 < 0n || (args.amount0 === 0n && args.amount1 > 0n);
    const q = launch.quoteIsCurrency0 ? args.amount0 : args.amount1;
    return {
      block: Number(BigInt(l.blockNumber)),
      tx: l.transactionHash,
      trader: traderOf.get(l.transactionHash),
      side: zeroForOne === launch.quoteIsCurrency0 ? 'buy' : 'sell',
      quoteRaw: q < 0n ? -q : q,
      hasBlockTimestamp: l.blockTimestamp !== undefined && l.blockTimestamp !== null,
    };
  });
  return { fromBlock, toBlock: head, swaps, swapLogs: swapLogs.length, feeLogs: feeLogs.length, tradersKnown: swaps.every((s) => s.trader) };
}

async function main() {
  const { values } = parseArgs({ options: { rpc: { type: 'string' } } });
  const url = forkUrlFromArgs(values.rpc);
  const launch = readJson(FILES.launch);
  const r = await readBack({ url, launch });
  const s = r.state;
  console.log(`readback: ELYMM resolvePool: ${r.pool.tokenSymbol}/${r.pool.quoteSymbol} ${r.pool.token}, pool ${r.pool.poolId}, hook ${r.pool.hook}, quote native ${r.pool.quoteIsNative}, currency0 is quote ${r.pool.quoteIsCurrency0}`);
  console.log(`readback: ELYMM readPool @ block ${s.blockNumber} (time ${s.blockTime}): mid ${s.mid} HYPE/token, tick ${s.tick}, liquidity ${s.activeLiquidity}, totalFee ${s.totalFee} pips, buyFee ${s.buyFee} pips, creatorFee ${s.creatorFee} pips, earlyBuyFeeUntil ${s.earlyBuyFeeUntil}${s.buyFee > s.totalFee ? '  [anti-snipe fee on]' : ''}`);
  console.log(`readback: quotes: 0.1 HYPE buys ${r.quotes.buy01HypeTokens} wei of token; 100,000 tokens sell for ${r.quotes.sell100kTokensHype} wei of HYPE`);
  console.log(`readback: checks against out/launch.json: ${JSON.stringify(r.checks)} -> ${r.ok ? 'OK' : 'MISMATCH'}`);
  const logs = await readSwapLogs({ url, launch });
  console.log(`readback: ELYMM-style log scan, blocks ${logs.fromBlock}-${logs.toBlock}: ${logs.swapLogs} Swap logs, ${logs.feeLogs} FeeAccrued logs, traders known: ${logs.tradersKnown}`);
  for (const w of logs.swaps) console.log(`readback:   block ${w.block} ${w.side.padEnd(4)} ${formatEther(w.quoteRaw)} HYPE (pool side) by ${w.trader}`);
  if (!r.ok) process.exitCode = 1;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof ForkGuardError ? err.message : err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { readBack, readSwapLogs };
