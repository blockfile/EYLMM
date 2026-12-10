#!/usr/bin/env node
'use strict';
// The token pick (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 2 and decision 2):
//
//   node scripts/backtest/pick.js [--low <token address>] [--high <token address>]
//
// Counts every pool's swaps over the last 48 h (PoolManager-wide Swap scans, in 100,000-block segments), finds the launches of
// the pools with at least BT_MIN_SWAPS of them that Montra's hook registered (the factory's TokenLaunched by pool id), keeps the
// HYPE-quoted ones, and reads each one's market cap in HYPE: the mid from its last swap's sqrtPriceX96
// times its total supply. The smallest cap is the low pick, the largest the high pick; --low and --high
// replace either. Prints both and writes scripts/backtest/out/pick.json for run.js --pick. Read-only:
// chain.js's client, Elysium only.
const fs = require('node:fs');
const path = require('node:path');
const { isAddress } = require('ethers');
const { DEFAULT_REGISTRY } = require('../../src/config');
const { loadAddresses } = require('../../src/montra/registry');
const { hostOnly } = require('../../src/redact');
const { toNum } = require('../../src/market/price');
const { scanLogs, MAX_BLOCKS, MAX_BLOCKS_INDEXED } = require('../../src/learn/rpc');
const { CHAIN_ID, createChain, assertChainId, headBlock, sampleTimeline } = require('./chain');
const { SWAP_TOPIC, decodeSwapLog } = require('./history');
const { registeredPools, findLaunchesByPool, resolveLaunch, describeTokens, isHypeQuoted, targetOf, printable } = require('./launches');
const { isWaitAnswer, GROUP_WAIT_MS } = require('./scan');
const { readBacktestSettings, settingsTable } = require('./settings');
const { phtDateTime } = require('./pht');

const OUT_DIR = path.join(__dirname, 'out');
const PICK_FILE = path.join(OUT_DIR, 'pick.json');
const PICK_WINDOW_SEC = 48 * 3600; // the spec's "swaps over the last 48 h"
const SEGMENT_BLOCKS = 100_000; // blocks a swap-count segment spans: each is its own scan, with its own busy budget
const SEGMENT_WAIT_MS = GROUP_WAIT_MS; // the wait before each time a segment refused past its scan's budget is scanned again, whole: 30 s, then 60 s
const SEGMENT_RETRIES = SEGMENT_WAIT_MS.length; // such re-scans of one segment: 5 more tries, 6 in all
const USAGE = 'usage: node scripts/backtest/pick.js [--low <token address>] [--high <token address>]';

class UsageError extends Error {}

const num = (hex) => Number(BigInt(hex));
const lower = (a) => String(a).toLowerCase();

// --low <token>, --high <token>, each at most once. → { low, high } (lowercase or null).
function parseArgs(argv) {
  const out = { low: null, high: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a !== '--low' && a !== '--high') throw new UsageError(`unknown argument "${a}"`);
    const v = argv[i + 1];
    if (v === undefined || !isAddress(v)) throw new UsageError(`${a} needs a token address, got ${v === undefined ? 'nothing' : `"${v}"`}`);
    const key = a.slice(2);
    if (out[key] !== null) throw new UsageError(`${a} given twice`);
    out[key] = lower(v);
    i += 1;
  }
  return out;
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// A Swap log's amount0 and amount1 (int128, ABI-encoded as the first two 32-byte words of its data).
const amountsOf = (log) => [0, 1].map((k) => BigInt.asIntN(256, BigInt(`0x${log.data.slice(2 + 64 * k, 66 + 64 * k)}`)));
const abs = (x) => (x < 0n ? -x : x);
const noFlow = () => ({ net0: 0n, gross0: 0n, net1: 0n, gross1: 0n });
const addFlow = (f, g) => ({ net0: f.net0 + g.net0, gross0: f.gross0 + g.gross0, net1: f.net1 + g.net1, gross1: f.gross1 + g.gross1 });

const isNewer = (a, b) => num(a.blockNumber) > num(b.blockNumber) || (num(a.blockNumber) === num(b.blockNumber) && num(a.logIndex) > num(b.logIndex));

// Swaps per pool over [fromBlock, toBlock], counted from sinceSec on (the log's time, else the coarse
// lookup's), with PoolManager-wide Swap scans: no indexed topic, so 10,000 blocks a query. The span runs
// in SEGMENT_BLOCKS segments, each its own scanLogs call, so a node busy in one dense stretch halves only
// that segment's window and spends only its busy budget. A segment's counts are gathered apart and merged
// when it completes; one that throws Montra's busy answer or a wait-type refusal anyway (a short
// outage) is scanned again whole (up to SEGMENT_RETRIES more times, SEGMENT_WAIT_MS apart), never counting a swap twice. Any other error throws
// at once. log(line) reports each finished segment. → Map(poolId → { poolId, swaps, last: the pool's
// newest Swap log, flow: each currency's net and gross flow over the counted swaps, raw: { net0, gross0,
// net1, gross1 } }).
async function countSwapsByPool(chain, { poolManager, fromBlock, toBlock, sinceSec, timeline, log = () => {}, sleep = sleepMs }) {
  const pools = new Map();
  const total = Math.ceil((toBlock - fromBlock + 1) / SEGMENT_BLOCKS);
  let counted = 0;
  for (let i = 0; i < total; i += 1) {
    const from = fromBlock + i * SEGMENT_BLOCKS;
    const to = Math.min(toBlock, from + SEGMENT_BLOCKS - 1);
    let local = null;
    for (let attempt = 0; local === null; attempt += 1) {
      const part = new Map();
      try {
        await scanLogs(chain, {
          address: poolManager, topics: [SWAP_TOPIC], fromBlock: from, toBlock: to, maxBlocks: MAX_BLOCKS,
          onRange: (logs) => {
            for (const l of logs) {
              const time = l.blockTimestamp ? num(l.blockTimestamp) : timeline.timeAt(num(l.blockNumber));
              if (time < sinceSec) continue;
              const poolId = lower(l.topics[1]);
              const p = part.get(poolId) || { poolId, swaps: 0, last: null, flow: noFlow() };
              const [a0, a1] = amountsOf(l);
              p.swaps += 1;
              if (!p.last || isNewer(l, p.last)) p.last = l;
              p.flow = addFlow(p.flow, { net0: a0, gross0: abs(a0), net1: a1, gross1: abs(a1) });
              part.set(poolId, p);
            }
          },
        });
        local = part;
      } catch (err) {
        if (!isWaitAnswer(err) || attempt >= SEGMENT_RETRIES) throw err;
        const wait = SEGMENT_WAIT_MS[attempt];
        log(`pick: segment ${i + 1}/${total}: the RPC refused (${hostOnly(String(err.message).split('\n')[0])}), asking again in ${wait / 1000} s (try ${attempt + 2} of ${SEGMENT_RETRIES + 1})`);
        await sleep(wait);
      }
    }
    for (const [poolId, q] of local) {
      const p = pools.get(poolId) || { poolId, swaps: 0, last: null, flow: noFlow() };
      p.swaps += q.swaps;
      p.flow = addFlow(p.flow, q.flow);
      if (q.last && (!p.last || isNewer(q.last, p.last))) p.last = q.last;
      pools.set(poolId, p);
      counted += q.swaps;
    }
    log(`pick: segment ${i + 1}/${total}: ${counted} swaps so far, ${chain.calls} calls`);
  }
  return pools;
}

// A pool's newest Swap log at or before toBlock (by pool id, newest first), or null.
async function lastSwapLog(chain, { poolManager, poolId, toBlock }) {
  let last = null;
  await scanLogs(chain, {
    address: poolManager, topics: [SWAP_TOPIC, poolId], fromBlock: 0, toBlock, maxBlocks: MAX_BLOCKS_INDEXED, descending: true,
    onRange: (logs) => {
      for (const log of logs) if (!last || num(log.blockNumber) > num(last.blockNumber) || (num(log.blockNumber) === num(last.blockNumber) && num(log.logIndex) > num(last.logIndex))) last = log;
      return last !== null;
    },
  });
  return last;
}

// The token side's net flow over the counted swaps as a % of its gross flow (0: every token bought was
// sold back, as in a volume bot's round trips; 100: one way only), to 4 decimals; null with no flow.
function netPctOf(flow, quoteIsCurrency0) {
  const [net, gross] = quoteIsCurrency0 ? [flow.net1, flow.gross1] : [flow.net0, flow.gross0];
  return gross === 0n ? null : Number((abs(net) * 1_000_000n) / gross) / 10_000;
}

// A pick: the target (launches.js targetOf) with its swaps in the last 48 h, the net of its token flow
// over them (netPctOf; null when not counted), its mid now (from its newest swap) and its market cap in
// HYPE (the mid times the total supply).
function entryOf(target, { swaps, last, flow = null }) {
  const s = decodeSwapLog(last, { quoteIsCurrency0: target.quoteIsCurrency0, quoteDecimals: 18, tokenDecimals: target.tokenDecimals });
  return { ...target, swaps48h: swaps, netPct: flow ? netPctOf(flow, target.quoteIsCurrency0) : null, price: s.price, priceBlock: s.block, capHype: s.price * toNum(target.totalSupply, target.tokenDecimals) };
}

// The pick among candidates (entryOf's shape): those with at least minSwaps swaps and a cap above 0, by
// cap (then by token address); the smallest is low, the largest high. → { low, high, ranked }.
function rankPicks(candidates, { minSwaps }) {
  const ranked = candidates.filter((c) => c.swaps48h >= minSwaps && Number.isFinite(c.capHype) && c.capHype > 0)
    .sort((a, b) => a.capHype - b.capHype || (a.token < b.token ? -1 : 1));
  return { low: ranked[0] || null, high: ranked[ranked.length - 1] || null, ranked };
}

// The whole pick on a chain client. overrides: { low, high } token addresses (or null). log: progress.
async function pick({ chain, settings, overrides = { low: null, high: null }, log = () => {} }) {
  await assertChainId(chain);
  const head = await headBlock(chain);
  const addresses = await loadAddresses(chain, DEFAULT_REGISTRY);
  const timeline = await sampleTimeline(chain, { toBlock: head.number });
  const sinceSec = head.time - PICK_WINDOW_SEC;
  const fromBlock = Math.max(0, timeline.blockAt(sinceSec - 3600));
  log(`pick: counting each pool's swaps over the last 48 h (blocks ${fromBlock} to ${head.number})`);
  const pools = await countSwapsByPool(chain, { poolManager: addresses.poolManager, fromBlock, toBlock: head.number, sinceSec, timeline, log });
  const busy = [...pools.values()].filter((p) => p.swaps >= settings.minSwaps);
  // Only pools a Montra hook registered are looked up: no launch names the others (launches.js registeredPools).
  const registered = await registeredPools(chain, { hooks: addresses.hooks, poolIds: busy.map((p) => p.poolId) });
  log(`pick: ${pools.size} pools swapped, ${busy.length} of them at least ${settings.minSwaps} times, ${registered.size} of those registered by Montra's hook; finding their launches`);
  const launches = await findLaunchesByPool(chain, { factory: addresses.factory, poolIds: [...registered], toBlock: head.number, log: (m) => log(`pick: ${m}`) });
  const quoted = busy.filter((p) => launches.has(p.poolId) && isHypeQuoted(launches.get(p.poolId)));
  // A pool whose trades net to under BT_MIN_NET_PCT of its token volume traded back and forth, as a volume
  // bot's round trips do (the first low-cap pick, 2026-12-11: 102 swaps netting exactly 0 tokens): its
  // swap count says nothing of demand, so it is not picked. 0 turns the filter off.
  const organic = quoted.filter((p) => {
    const pct = netPctOf(p.flow, launches.get(p.poolId).quoteIsCurrency0);
    return pct === null || pct >= settings.minNetPct;
  });
  const roundTrips = quoted.length - organic.length;
  if (roundTrips) log(`pick: ${roundTrips} of ${quoted.length} HYPE-quoted busy pools traded back and forth (their trades net to under ${settings.minNetPct}% of their token volume, as a volume bot's do) and are left out`);
  // A replay needs the warm-up and the window of history: a token launched less than that ago (by its own
  // time, else the coarse lookup's) would only be refused by run.js.
  const needSec = (settings.ladder.dumpWindowH + settings.windowH) * 3600;
  const launchedAt = (l) => (l.time === null || l.time === undefined ? timeline.timeAt(l.block) : l.time);
  const hype = organic.filter((p) => launchedAt(launches.get(p.poolId)) <= head.time - needSec);
  const tooYoung = organic.length - hype.length;
  if (tooYoung) log(`pick: ${tooYoung} of ${organic.length} busy pools were launched less than ${settings.ladder.dumpWindowH + settings.windowH} h ago and are left out (a replay needs ${settings.ladder.dumpWindowH} h of warm-up and a ${settings.windowH} h window)`);
  const described = hype.length ? await describeTokens(chain, { tokens: hype.map((p) => launches.get(p.poolId).token) }) : [];
  const skipped = described.filter((d) => d.skipped).map((d) => ({ token: d.token, why: d.skipped }));
  for (const k of skipped) log(`pick: skipped ${k.token}: ${k.why}`);
  const candidates = hype.map((p, i) => (described[i].skipped ? null : entryOf(targetOf(launches.get(p.poolId), described[i]), p))).filter(Boolean);
  const ranked = rankPicks(candidates, settings);
  const picks = { low: ranked.low, high: ranked.high };
  for (const side of ['low', 'high']) {
    if (!overrides[side]) continue;
    const target = await resolveLaunch(chain, { factory: addresses.factory, token: overrides[side], toBlock: head.number });
    const counted = pools.get(target.poolId);
    const last = counted ? counted.last : await lastSwapLog(chain, { poolManager: addresses.poolManager, poolId: target.poolId, toBlock: head.number });
    if (!last) throw new Error(`${target.token}: its pool has never swapped`);
    picks[side] = { ...entryOf(target, { swaps: counted ? counted.swaps : 0, last, flow: counted ? counted.flow : null }), override: true };
  }
  return {
    pickedAt: head.time, head, host: chain.host, settings: settingsTable(settings),
    pools: pools.size, busy: busy.length, registered: registered.size, roundTrips, tooYoung, skipped, candidates: candidates.length, low: picks.low, high: picks.high, calls: chain.calls,
  };
}

// JSON with bigints as decimal strings.
const toJson = (value) => JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

function writePick(result, file = PICK_FILE) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${toJson(result)}\n`);
  return file;
}

// The target pick.json holds for `side` ('low' or 'high'), as run.js replays it.
function readPick(side, file = PICK_FILE) {
  if (!fs.existsSync(file)) throw new Error(`${path.relative(process.cwd(), file)} does not exist: run node scripts/backtest/pick.js first`);
  const e = JSON.parse(fs.readFileSync(file, 'utf8'))[side];
  if (!e) throw new Error(`${path.basename(file)} has no ${side} pick`);
  return {
    token: e.token, symbol: e.symbol, poolId: e.poolId, hook: e.hook, tokenDecimals: e.tokenDecimals, quoteIsCurrency0: e.quoteIsCurrency0,
    totalSupply: BigInt(e.totalSupply), launchBlock: e.launchBlock, launchTime: e.launchTime, launchTx: e.launchTx,
  };
}

const fmtHype = (x) => (x >= 1000 ? Math.round(x).toLocaleString('en-US') : x.toPrecision(4));

function describeEntry(side, e) {
  const name = `${side} cap`;
  if (!e) return `pick: ${name}: none (no HYPE-quoted Montra pool swapped BT_MIN_SWAPS times in 48 h)`;
  const launched = e.launchTime === null || e.launchTime === undefined ? 'at an unknown time' : `${phtDateTime(e.launchTime)} PHT`;
  return [
    `pick: ${name}  ${printable(e.symbol)}  ${e.token}${e.override ? '  (your choice)' : ''}`,
    `      pool ${e.poolId}`,
    `      cap ${fmtHype(e.capHype)} HYPE, ${e.swaps48h} swaps in the last 48 h, launched ${launched}`,
  ].join('\n');
}

async function main(argv = process.argv.slice(2), env = process.env) {
  let args;
  let settings;
  try {
    args = parseArgs(argv);
    settings = readBacktestSettings(env);
  } catch (err) {
    console.error(`pick: ${err.message}\n${USAGE}`);
    return 2;
  }
  try {
    const chain = createChain();
    console.log(`pick: reading ${chain.host} (read-only, chain ${CHAIN_ID})`);
    const result = await pick({ chain, settings, overrides: args, log: (m) => console.log(m) });
    for (const side of ['low', 'high']) console.log(describeEntry(side, result[side]));
    const file = writePick(result);
    console.log(`pick: wrote ${path.relative(process.cwd(), file)} (${result.candidates} candidates, ${chain.calls} calls to ${chain.host})`);
    return 0;
  } catch (err) {
    console.error(`pick: ${hostOnly(err.message)}`);
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { PICK_FILE, PICK_WINDOW_SEC, SEGMENT_BLOCKS, UsageError, parseArgs, countSwapsByPool, lastSwapLog, entryOf, rankPicks, pick, writePick, readPick, describeEntry, main };
