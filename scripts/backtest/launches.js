'use strict';
// Montra's launches for the backtest (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part
// 2): the factory's TokenLaunched events, found by pool id or by token (both indexed topics, so 100,000
// blocks a query, newest first), only HYPE-quoted pools kept, and what the pick and the replay read of
// each token. Reads go through the read-only client (chain.js) only.
const { getAddress, zeroPadValue, ZeroAddress } = require('ethers');
const { FACTORY, ERC20, TOKEN } = require('../../src/montra/abi');
const { callMany } = require('../../src/montra/call');
const { scanLogs, MAX_BLOCKS_INDEXED } = require('../../src/learn/rpc');

const LAUNCH_TOPIC = FACTORY.getEvent('TokenLaunched').topicHash;
// A log filter may list 100 addresses and topics at most (Montra's RPC, -32602, measured 2026-12-10): the
// factory, the event and up to 98 pool ids. 90 leaves room.
const IDS_PER_QUERY = 90;

const num = (hex) => Number(BigInt(hex));
const lower = (a) => String(a).toLowerCase();

// A TokenLaunched log → { token, creator, poolId, quote, quoteIsCurrency0, supply, block, time (the
// log's blockTimestamp or null), tx }, addresses and ids lowercase.
function decodeLaunch(log) {
  const { args } = FACTORY.parseLog({ topics: log.topics, data: log.data });
  return {
    token: lower(args.token), creator: lower(args.creator), poolId: lower(args.poolId), quote: lower(args.quote),
    quoteIsCurrency0: Boolean(args.quoteIsCurrency0), supply: args.supply, block: num(log.blockNumber),
    time: log.blockTimestamp ? num(log.blockTimestamp) : null, tx: lower(log.transactionHash),
  };
}

// HYPE is the zero address (src/montra/abi.js HYPE).
const isHypeQuoted = (launch) => launch.quote === ZeroAddress;

// The launches of these pools: Map(poolId → launch). TokenLaunched by pool id (IDS_PER_QUERY ids a
// query), newest first, each group until all of its pools are found or block 0 is read. A pool no launch
// names (not Montra's) is simply absent.
async function findLaunchesByPool(chain, { factory, poolIds, toBlock }) {
  const found = new Map();
  const ids = [...new Set(poolIds.map(lower))];
  for (let i = 0; i < ids.length; i += IDS_PER_QUERY) {
    const group = ids.slice(i, i + IDS_PER_QUERY);
    const left = new Set(group);
    await scanLogs(chain, {
      address: factory, topics: [LAUNCH_TOPIC, null, null, group], fromBlock: 0, toBlock, maxBlocks: MAX_BLOCKS_INDEXED, descending: true,
      onRange: (logs) => {
        for (const log of logs) {
          const launch = decodeLaunch(log);
          if (left.delete(launch.poolId)) found.set(launch.poolId, launch);
        }
        return left.size === 0;
      },
    });
  }
  return found;
}

// One token's launch (TokenLaunched by token, newest first), or null.
async function findLaunchByToken(chain, { factory, token, toBlock }) {
  let found = null;
  await scanLogs(chain, {
    address: factory, topics: [LAUNCH_TOPIC, zeroPadValue(lower(token), 32)], fromBlock: 0, toBlock, maxBlocks: MAX_BLOCKS_INDEXED, descending: true,
    onRange: (logs) => {
      if (logs.length) found = decodeLaunch(logs[0]);
      return found !== null;
    },
  });
  return found;
}

// What the pick and the replay read of each token, in batched eth_calls: its symbol, decimals and total
// supply, and the hook it trades through (FeeAccrued comes from there). → [{ symbol, tokenDecimals,
// totalSupply, hook }] in the tokens' order.
async function describeTokens(chain, { tokens }) {
  const calls = [];
  for (const token of tokens) {
    const to = getAddress(token);
    calls.push({ to, iface: ERC20, fn: 'symbol' }, { to, iface: ERC20, fn: 'decimals' }, { to, iface: TOKEN, fn: 'totalSupply' }, { to, iface: TOKEN, fn: 'hook' });
  }
  const out = await callMany(chain, calls);
  return tokens.map((_, i) => ({
    symbol: String(out[4 * i][0]),
    tokenDecimals: Number(out[4 * i + 1][0]),
    totalSupply: BigInt(out[4 * i + 2][0]),
    hook: lower(out[4 * i + 3][0]),
  }));
}

// A token to replay: { token, symbol, poolId, hook, tokenDecimals, quoteIsCurrency0, totalSupply,
// launchBlock, launchTime, launchTx }.
function targetOf(launch, d) {
  return {
    token: launch.token, symbol: d.symbol, poolId: launch.poolId, hook: d.hook, tokenDecimals: d.tokenDecimals, quoteIsCurrency0: launch.quoteIsCurrency0,
    totalSupply: d.totalSupply, launchBlock: launch.block, launchTime: launch.time, launchTx: launch.tx,
  };
}

// One token, from its address: its launch (refused when Montra's factory never launched it, or when it is
// not HYPE-quoted) and what describeTokens reads of it. → targetOf's shape.
async function resolveLaunch(chain, { factory, token, toBlock }) {
  const launch = await findLaunchByToken(chain, { factory, token, toBlock });
  if (!launch) throw new Error(`${lower(token)}: no TokenLaunched from Montra's factory names this token`);
  if (!isHypeQuoted(launch)) throw new Error(`${launch.token}: quoted in ${launch.quote}, not HYPE: the backtest replays HYPE-quoted pools only`);
  const [d] = await describeTokens(chain, { tokens: [launch.token] });
  return targetOf(launch, d);
}

module.exports = { LAUNCH_TOPIC, IDS_PER_QUERY, decodeLaunch, isHypeQuoted, findLaunchesByPool, findLaunchByToken, describeTokens, targetOf, resolveLaunch };
