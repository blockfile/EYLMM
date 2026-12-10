'use strict';
// Montra's launches for the backtest (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part
// 2): the factory's TokenLaunched events, found by pool id or by token (both indexed topics, so 100,000
// blocks a query, newest first, riding out Montra's refusals: scan.js), only HYPE-quoted pools kept, and
// what the pick and the replay read of each token. Reads go through the read-only client (chain.js) only.
const { getAddress, zeroPadValue, ZeroAddress } = require('ethers');
const { FACTORY, ERC20, TOKEN, HOOK } = require('../../src/montra/abi');
const { txFor } = require('../../src/montra/call');
const { scanPatiently } = require('./scan');

const LAUNCH_TOPIC = FACTORY.getEvent('TokenLaunched').topicHash;
// A log filter may list 100 addresses and topics at most (Montra's RPC, -32602, measured 2026-12-10): the
// factory, the event and up to 98 pool ids. 90 leaves room.
const IDS_PER_QUERY = 90;

const num = (hex) => Number(BigInt(hex));
const lower = (a) => String(a).toLowerCase();
const BATCH = 50; // calls a batch (chain.js: Montra refuses a bigger one whole)

// Text from a permissionless token (its symbol) as the terminal may show it: the C0 and C1 control
// characters and the bidi controls (U+202A-202E, U+2066-2069) removed. The HTML escapes its text instead.
const printable = (text) => String(text).replace(/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, '');
const shortAddress = (a) => `${a.slice(0, 6)}…${a.slice(-4)}`;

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
// names (not Montra's) is simply absent. A refusal is ridden out by scanPatiently (scan.js): a group
// carries on from the range refused, for the pools still left, and what it found stays found. `log`
// (optional) gets one line a group: its number, how many of its pools were found, how many pool ids are
// left to look up, the chain's calls so far; and scanPatiently's line for each cut or wait.
async function findLaunchesByPool(chain, { factory, poolIds, toBlock, log = () => {}, sleep }) {
  const found = new Map();
  const ids = [...new Set(poolIds.map(lower))];
  const groups = Math.ceil(ids.length / IDS_PER_QUERY);
  for (let i = 0; i < ids.length; i += IDS_PER_QUERY) {
    const group = ids.slice(i, i + IDS_PER_QUERY);
    const left = new Set(group);
    const label = `launch lookup: group ${i / IDS_PER_QUERY + 1} of ${groups}`;
    await scanPatiently(chain, {
      address: factory, topics: () => [LAUNCH_TOPIC, null, null, [...left]], fromBlock: 0, toBlock, descending: true, label, log, sleep,
      onRange: (logs) => {
        for (const l of logs) {
          const launch = decodeLaunch(l);
          if (left.delete(launch.poolId)) found.set(launch.poolId, launch);
        }
        return left.size === 0;
      },
    });
    log(`${label}: ${group.length - left.size} of ${group.length} found (${found.size} in all), ${ids.length - i - group.length} pool ids left, ${chain.calls} calls so far`);
  }
  return found;
}

// The pools a known Montra hook registered: Set(poolId, lowercase), from each hook's poolConfig(poolId)
// (its `exists`), in batched eth_calls, BATCH a batch. Every Montra launch registers its pool with its hook;
// the PoolManager is shared, and most pools that swap on it are not Montra's (56 of 90 busy ones, measured
// 2026-12-10). No TokenLaunched names those, so a lookup for them reads the factory's whole history, down
// to block 0: there Montra's node takes 4-12 s a 100,000-block query (below about block 11.4M) and answers
// -32603 "nodes cannot be reached" past about 12 s, so such a lookup fails however long it waits. A pool
// whose read is answered with an error, or with bytes that do not decode, is kept (the lookup decides), so
// an unreadable answer drops nothing.
async function registeredPools(chain, { hooks, poolIds }) {
  const ids = [...new Set(poolIds.map(lower))];
  const reads = ids.flatMap((poolId) => hooks.map((hook) => ({ poolId, req: { method: 'eth_call', params: [txFor({ to: hook, iface: HOOK, fn: 'poolConfig', args: [poolId] }), 'latest'] } })));
  const mayExist = (o) => {
    if (o.error) return true;
    try { return Boolean(HOOK.decodeFunctionResult('poolConfig', o.result)[0].exists); } catch { return true; }
  };
  const registered = new Set();
  for (let i = 0; i < reads.length; i += BATCH) {
    const part = reads.slice(i, i + BATCH);
    const out = await chain.batch(part.map((r) => r.req));
    out.forEach((o, k) => { if (mayExist(o)) registered.add(part[k].poolId); });
  }
  return registered;
}

// One token's launch (TokenLaunched by token, newest first, refusals ridden out by scanPatiently), or null.
async function findLaunchByToken(chain, { factory, token, toBlock, log, sleep }) {
  let found = null;
  await scanPatiently(chain, {
    address: factory, topics: [LAUNCH_TOPIC, zeroPadValue(lower(token), 32)], fromBlock: 0, toBlock, descending: true, label: 'launch lookup', log, sleep,
    onRange: (logs) => {
      if (logs.length) found = decodeLaunch(logs[0]);
      return found !== null;
    },
  });
  return found;
}

// What the pick and the replay read of each token, in batched eth_calls: its symbol, decimals and total
// supply, and the hook it trades through (FeeAccrued comes from there). Each token's four answers are
// decoded on their own: a token is permissionless, so one whose symbol() reverts or is not UTF-8 gets a
// short address for a symbol, and one whose decimals(), totalSupply() or hook() cannot be read is
// { token, skipped: why } and fails nothing else. → [{ symbol, tokenDecimals, totalSupply, hook } or
// { token, skipped }] in the tokens' order.
async function describeTokens(chain, { tokens }) {
  const calls = [];
  for (const token of tokens) {
    const to = getAddress(token);
    calls.push({ to, iface: ERC20, fn: 'symbol' }, { to, iface: ERC20, fn: 'decimals' }, { to, iface: TOKEN, fn: 'totalSupply' }, { to, iface: TOKEN, fn: 'hook' });
  }
  const answers = [];
  for (let i = 0; i < calls.length; i += BATCH) {
    const part = calls.slice(i, i + BATCH);
    const out = await chain.batch(part.map((c) => ({ method: 'eth_call', params: [txFor(c), 'latest'] })));
    out.forEach((o, k) => answers.push(o.error ? { error: o.error } : { result: o.result, call: part[k] }));
  }
  // One answer decoded: its first value, or throws what went wrong (a revert, bytes that do not decode).
  const read = (a) => {
    if (a.error) throw a.error;
    return a.call.iface.decodeFunctionResult(a.call.fn, a.result)[0];
  };
  return tokens.map((token, i) => {
    const a = answers.slice(4 * i, 4 * i + 4);
    let symbol;
    try { symbol = String(read(a[0])); } catch { symbol = shortAddress(lower(token)); }
    const need = (k, fn, make) => {
      try { return { value: make(read(a[k])) }; } catch (e) { return { skipped: `${fn}() could not be read: ${String(e.message).split('\n')[0]}` }; }
    };
    const parts = [need(1, 'decimals', Number), need(2, 'totalSupply', BigInt), need(3, 'hook', lower)];
    const bad = parts.find((p) => p.skipped);
    if (bad) return { token: lower(token), skipped: bad.skipped };
    return { symbol, tokenDecimals: parts[0].value, totalSupply: parts[1].value, hook: parts[2].value };
  });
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
  if (d.skipped) throw new Error(`${launch.token}: ${d.skipped}`);
  return targetOf(launch, d);
}

module.exports = { LAUNCH_TOPIC, IDS_PER_QUERY, decodeLaunch, isHypeQuoted, registeredPools, findLaunchesByPool, findLaunchByToken, describeTokens, printable, targetOf, resolveLaunch };
