'use strict';
// A stub of the backtest's read-only chain client (scripts/backtest/chain.js): { host, calls, requests,
// call, batch } over in-memory logs, blocks and contract answers. It keeps Montra's log limits strictly
// (10,000 blocks a query, 100,000 when it names a contract and an indexed topic, 100 addresses and
// topics a filter): a query past them fails the test instead of being halved. No network.
const { toQuantity } = require('ethers');
const { POOL_MANAGER, HOOK, FACTORY } = require('../../src/montra/abi');
const { RpcError } = require('../../src/rpc/client');

const lower = (x) => String(x).toLowerCase();
const hex = (n) => toQuantity(n);
const ZERO32 = `0x${'00'.repeat(32)}`;

// A log as eth_getLogs returns it; blockTimestamp only when `time` is given (some nodes leave it out).
function logOf({ address, data, topics, block, logIndex = 0, time, tx }) {
  const log = { address, topics, data, blockNumber: hex(block), logIndex: hex(logIndex), transactionHash: tx, transactionIndex: '0x0', blockHash: ZERO32, removed: false };
  if (time !== undefined && time !== null) log.blockTimestamp = hex(time);
  return log;
}

// A PoolManager Swap log. amount0 / amount1 carry v4's signs: negative is what the swapper paid in.
function swapLog({ poolManager, poolId, block, logIndex = 0, time, tx, sender = `0x${'11'.repeat(20)}`, amount0, amount1, sqrtPriceX96, liquidity, tick = 0, fee = 0 }) {
  const { data, topics } = POOL_MANAGER.encodeEventLog('Swap', [poolId, sender, amount0, amount1, sqrtPriceX96, liquidity, tick, fee]);
  return logOf({ address: poolManager, data, topics, block, logIndex, time, tx });
}

// A LaunchHook FeeAccrued log (the hook's fee of one swap, in the quote).
function feeLog({ hook, poolId, block, logIndex = 0, time, tx, zeroForOne, amountSpecified = 0n, fee, protocolPart = 0n }) {
  const { data, topics } = HOOK.encodeEventLog('FeeAccrued', [poolId, zeroForOne, amountSpecified, fee, protocolPart]);
  return logOf({ address: hook, data, topics, block, logIndex, time, tx });
}

// A LaunchFactory TokenLaunched log.
function launchLog({ factory, token, creator = `0x${'22'.repeat(20)}`, poolId, quote, quoteIsCurrency0 = true, supply = 10n ** 27n, block, logIndex = 0, time, tx }) {
  const { data, topics } = FACTORY.encodeEventLog('TokenLaunched', [token, creator, poolId, 1n, quote, quoteIsCurrency0, supply, 0, creator, false, 0n, 0n]);
  return logOf({ address: factory, data, topics, block, logIndex, time, tx });
}

// logs: the chain's logs. head: the latest block. timeOf(n): block n's time. contracts: { address:
// { iface, answers: { fn: [values] | (args) => [values] } } } for eth_call (a call to anything else
// reverts). logFault(filter, n): the nth eth_getLogs query (from 0) is answered with the error it returns.
function fakeChain({ logs = [], head = 0, timeOf = (n) => 1_700_000_000 + Math.floor(n / 9), chainId = 99901, contracts = {}, logFault } = {}) {
  const requests = [];
  let logQueries = 0;
  const byAddress = new Map(Object.entries(contracts).map(([a, c]) => [lower(a), c]));

  function getLogs(f) {
    const from = Number(BigInt(f.fromBlock));
    const to = Number(BigInt(f.toBlock));
    const topics = f.topics || [];
    const listed = (f.address ? 1 : 0) + topics.reduce((n, t) => n + (Array.isArray(t) ? t.length : t ? 1 : 0), 0);
    if (listed > 100) throw new RpcError({ code: -32602, message: 'a log filter may list 100 addresses and topics at most' });
    const indexed = Boolean(f.address) && topics.slice(1).some((t) => t !== null && t !== undefined);
    const limit = indexed ? 100_000 : 10_000;
    if (to - from + 1 > limit) throw new Error(`fakeChain: eth_getLogs over ${to - from + 1} blocks, past the ${limit} the node answers`);
    const match = (log) => (!f.address || lower(log.address) === lower(f.address))
      && topics.every((t, i) => t === null || t === undefined || (Array.isArray(t) ? t.map(lower).includes(lower(log.topics[i])) : lower(t) === lower(log.topics[i])));
    return logs.filter((l) => {
      const b = Number(BigInt(l.blockNumber));
      return b >= from && b <= to && match(l);
    });
  }

  function ethCall(tx) {
    const c = byAddress.get(lower(tx.to));
    const parsed = c && c.iface.parseTransaction({ data: tx.data });
    if (!parsed || !(parsed.name in c.answers)) throw new RpcError({ code: 3, message: 'execution reverted' });
    const a = c.answers[parsed.name];
    return c.iface.encodeFunctionResult(parsed.name, typeof a === 'function' ? a(parsed.args) : a);
  }

  function answer(method, params) {
    requests.push({ method, params });
    if (method === 'eth_chainId') return hex(chainId);
    if (method === 'eth_blockNumber') return hex(head);
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'latest' ? head : Number(BigInt(params[0]));
      return n > head ? null : { number: hex(n), timestamp: hex(timeOf(n)) };
    }
    if (method === 'eth_getLogs') {
      const fault = logFault && logFault(params[0], logQueries);
      logQueries += 1;
      if (fault) throw fault; // an error answer injected for a test: logFault(filter, index of this query) → error | undefined
      return getLogs(params[0]);
    }
    if (method === 'eth_call') return ethCall(params[0]);
    throw new Error(`fakeChain: no answer for ${method}`);
  }

  const chain = {
    host: 'https://rpc.example.com',
    calls: 0,
    requests,
    async call(method, params = []) {
      chain.calls += 1;
      return answer(method, params);
    },
    async batch(reqs) {
      chain.calls += reqs.length;
      return reqs.map((r) => {
        try {
          return { result: answer(r.method, r.params || []) };
        } catch (error) {
          return { error };
        }
      });
    },
  };
  return chain;
}

// sqrtPriceX96 of a HYPE pool (HYPE is currency0, both sides 18 decimals) whose mid is `mid` HYPE a token.
const sqrtForMid = (mid) => BigInt(Math.round(Math.sqrt(1 / mid) * 2 ** 96));

module.exports = { fakeChain, logOf, swapLog, feeLog, launchLog, sqrtForMid };
