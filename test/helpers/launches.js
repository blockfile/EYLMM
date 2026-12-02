'use strict';
// Several Montra launches on a fake Elysium, for the learner's history tests: the registry, the
// lens's tokenView, each token's poolId, symbol and decimals and each quote's, blocks with their
// times (block n at GENESIS + n: one a second), the factory's TokenLaunched logs, each pool's Swap
// and FeeAccrued logs, and the trader behind each transaction. eth_getLogs keeps Montra's read
// limits (docs 2192): 10,000 blocks a query, or 100,000 when the query names a contract and an
// indexed topic, and at most `logCap` logs an answer, refused past it with Montra's message. Reads
// only: nothing here can send.
const { ZeroAddress, decodeBytes32String, getAddress, toQuantity } = require('ethers');
const { ERC20, FACTORY, HOOK, LENS, POOL_MANAGER, REGISTRY, TOKEN } = require('../../src/montra/abi');
const { RpcError } = require('../../src/rpc/client');
const { fakeRpc } = require('./fakeRpc');
const { ethCallHandler } = require('./ethCall');
const { A, poolOf } = require('./montra');
const { poolViewOf } = require('./pool');

const GENESIS = 1_800_000_000; // block 0's time
const timeOf = (n) => GENESIS + n;
const E18 = 10n ** 18n;
const SQRT_ONE = 2n ** 96n;
const CREATOR = getAddress('0x00000000000000000000000000000000000000c1');
const TRADER = getAddress('0x00000000000000000000000000000000000000b0');

// tokenAt(1) = 0xc000…0001. These sort above MONTRA (0x063f…: a MONTRA quote is currency0) and
// below KNTQ (0xe45a…: a KNTQ quote is currency1).
const tokenAt = (i) => getAddress('0xc0' + i.toString(16).padStart(38, '0'));
const poolIdOf = (token) => '0x' + token.slice(2).toLowerCase().padStart(64, '0');
const txHashOf = (i) => '0x' + i.toString(16).padStart(64, '0');
const same = (a, b) => getAddress(a) === getAddress(b);
const num = (hex) => Number(BigInt(hex));

// One position of a topic filter: null matches anything, a string one value, an array any of them.
function topicMatches(want, got) {
  if (want === null || want === undefined) return true;
  const list = Array.isArray(want) ? want : [want];
  return list.some((w) => String(w).toLowerCase() === String(got || '').toLowerCase());
}

// launches: [{ token, quote = A.montra (ZeroAddress: HYPE), block, hook = A.hook, tokenDecimals = 18,
//              swaps: [{ block, side: 'buy' | 'sell', quoteRaw = 1e18, tokenRaw = 4e18, trader,
//                        sqrtPriceX96 = 2^96, liquidity = 1e21, tick = 0, fee = quoteRaw / 100 (the hook's),
//                        lpFee = 0 (the Swap event's own fee, the pool's LP fee in pips) }] }]
// strays: Swap logs of pools no launch names: [{ poolId, block, side }]
// A returned launch with `revertView = true` makes the lens's tokenView revert for it, `failView = true` fail with a 503.
// opts: latest (head block), logCap (10,000), knownHooks ([A.hook]), quoteDecimals ({ [quote]: n }, 18).
// Returns { rpc, launches (each with token, quote, hook, poolId, quoteIsCurrency0, block, and its
// swaps with txHash and logIndex), logs, latest, unknownTx (a Set: add a hash to make the node
// forget that transaction) }.
function launchWorld({ latest, launches = [], strays = [], logCap = 10_000, knownHooks = [A.hook], quoteDecimals = {} } = {}) {
  let nextTx = 1;
  const events = []; // { block, address, encoded, hash, trader, swap }
  const swapEvents = (poolId, quoteIsCurrency0, hook, s) => {
    const hash = txHashOf(nextTx++);
    const quoteRaw = BigInt(s.quoteRaw ?? E18);
    const tokenRaw = BigInt(s.tokenRaw ?? 4n * E18);
    const buy = s.side !== 'sell';
    const q = buy ? -quoteRaw : quoteRaw; // v4 signs from the swapper's side: negative is paid in
    const t = buy ? tokenRaw : -tokenRaw;
    const [amount0, amount1] = quoteIsCurrency0 ? [q, t] : [t, q];
    const zeroForOne = buy ? quoteIsCurrency0 : !quoteIsCurrency0;
    const swap = {
      ...s, side: buy ? 'buy' : 'sell', txHash: hash, trader: getAddress(s.trader ?? TRADER), quoteRaw, tokenRaw,
      sqrtPriceX96: BigInt(s.sqrtPriceX96 ?? SQRT_ONE), liquidity: BigInt(s.liquidity ?? 10n ** 21n), tick: s.tick ?? 0,
      fee: BigInt(s.fee ?? quoteRaw / 100n), lpFee: s.lpFee ?? 0,
    };
    const fee = { block: s.block, hash, trader: swap.trader, address: hook,
      encoded: HOOK.encodeEventLog('FeeAccrued', [poolId, zeroForOne, -quoteRaw, swap.fee, swap.fee / 4n]) };
    const sw = { block: s.block, hash, trader: swap.trader, address: A.poolManager, swap,
      encoded: POOL_MANAGER.encodeEventLog('Swap', [poolId, A.router, amount0, amount1, swap.sqrtPriceX96, swap.liquidity, swap.tick, swap.lpFee]) };
    // The hook takes a buy's fee before the swap and a sell's after it (docs 1875).
    events.push(...(buy ? [fee, sw] : [sw, fee]));
    return swap;
  };

  const out = launches.map((l) => {
    const token = getAddress(l.token);
    const quote = getAddress(l.quote ?? A.montra);
    const hook = getAddress(l.hook ?? A.hook);
    const pool = poolOf(token, quote);
    const key = { ...pool.key, hooks: hook };
    const poolId = poolIdOf(token);
    events.push({ block: l.block, hash: txHashOf(nextTx++), trader: CREATOR, address: A.factory,
      encoded: FACTORY.encodeEventLog('TokenLaunched', [token, CREATOR, poolId, 1n, quote, pool.quoteIsCurrency0, 10n ** 27n, 0, CREATOR, false, 0n, 0n]) });
    const swaps = (l.swaps || []).map((s) => swapEvents(poolId, pool.quoteIsCurrency0, hook, s));
    return { token, quote, hook, key, poolId, quoteIsCurrency0: pool.quoteIsCurrency0, block: l.block, tokenDecimals: l.tokenDecimals ?? 18, swaps };
  });
  for (const s of strays) swapEvents(s.poolId, true, A.hook, s);

  events.sort((a, b) => a.block - b.block); // stable: a block's logs keep the order they were made in
  const perBlock = new Map();
  const logs = events.map((e) => {
    const logIndex = perBlock.get(e.block) || 0;
    perBlock.set(e.block, logIndex + 1);
    if (e.swap) e.swap.logIndex = logIndex;
    return { address: e.address, topics: e.encoded.topics, data: e.encoded.data, blockNumber: toQuantity(e.block),
      logIndex: toQuantity(logIndex), transactionHash: e.hash, removed: false };
  });
  const head = latest ?? Math.max(0, ...events.map((e) => e.block));
  const txs = new Map(events.map((e) => [e.hash, { from: e.trader, block: e.block }]));
  const unknownTx = new Set();

  const book = {
    factory: A.factory, lens: A.lens, router: A.router, poolManager: A.poolManager, quoteRegistry: A.quoteRegistry,
    universalRouter: A.universalRouter, permit2: A.permit2, quoter: A.quoter,
  };
  const hooks = knownHooks.map((h) => getAddress(h));
  const contracts = {
    [A.registry]: { iface: REGISTRY, fns: {
      get: ([name]) => [book[decodeBytes32String(name)] || ZeroAddress],
      hooks: () => [hooks],
      isKnownHook: ([h]) => [hooks.includes(getAddress(h))],
    } },
    [A.lens]: { iface: LENS, fns: {
      tokenView: ([t]) => {
        const l = out.find((x) => same(x.token, t));
        if (l && l.failView) throw new RpcError({ code: 503, message: 'service unavailable' });
        if (!l || l.revertView) throw new RpcError({ code: 3, message: 'execution reverted', data: '0x' });
        return poolViewOf({ key: l.key, quoteIsCurrency0: l.quoteIsCurrency0, sqrtPriceX96: SQRT_ONE, tick: 0, activeLiquidity: 10n ** 21n,
          totalFee: 10_000, creatorFee: 7_000, buyFee: 10_000, earlyBuyFeeUntil: 0 });
      },
    } },
  };
  for (const l of out) {
    contracts[l.token] = { iface: TOKEN, fns: { poolId: () => [l.poolId], symbol: () => ['TKN'], decimals: () => [BigInt(l.tokenDecimals)] } };
  }
  for (const q of new Set(out.map((l) => l.quote))) {
    if (q === ZeroAddress) continue;
    contracts[q] = { iface: ERC20, fns: { symbol: () => ['Q'], decimals: () => [BigInt(quoteDecimals[q] ?? 18)] } };
  }

  const rpc = fakeRpc({
    eth_call: ethCallHandler(contracts),
    eth_getBlockByNumber: ([tag]) => {
      const n = tag === 'latest' ? head : num(tag);
      if (n < 0 || n > head) return null;
      return { number: toQuantity(n), timestamp: toQuantity(timeOf(n)), baseFeePerGas: toQuantity(500_000_000n) };
    },
    eth_getTransactionByHash: ([h]) => {
      const tx = txs.get(h);
      if (!tx || unknownTx.has(h)) return null;
      return { hash: h, from: tx.from, blockNumber: toQuantity(tx.block) };
    },
    eth_getLogs: ([f]) => {
      const from = num(f.fromBlock);
      const to = num(f.toBlock);
      if (to > head) throw new RpcError({ code: -32000, message: `block range extends beyond the head ${head}` });
      const topics = f.topics || [];
      const indexed = topics.slice(1).some((t) => t !== null && t !== undefined);
      const maxBlocks = f.address && indexed ? 100_000 : 10_000;
      if (to - from + 1 > maxBlocks) throw new RpcError({ code: -32602, message: `query exceeds max block range ${maxBlocks}` });
      const found = logs.filter((l) => num(l.blockNumber) >= from && num(l.blockNumber) <= to
        && (!f.address || same(l.address, f.address)) && topics.every((t, i) => topicMatches(t, l.topics[i])));
      if (found.length > logCap) throw new RpcError({ code: -32602, message: `query returned more than ${logCap} results: ask for a smaller range` });
      return found;
    },
  });
  return { rpc, launches: out, logs, latest: head, unknownTx };
}

module.exports = { launchWorld, tokenAt, poolIdOf, timeOf, GENESIS, CREATOR, TRADER };
