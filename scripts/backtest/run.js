#!/usr/bin/env node
'use strict';
// The backtest (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, parts 3 to 6):
//
//   node scripts/backtest/run.js --token <token address>
//   node scripts/backtest/run.js --pick low|high
//
// Reads one HYPE-quoted Montra pool's swaps over the last BT_LOOKBACK_DAYS days, finds the window around
// its deepest fall, replays the owner's dip-buy ladder over it, and writes the report to
// scripts/backtest/out/<symbol>-<window start>/. --pick replays a token pick.js chose (out/pick.json).
// Read-only: chain.js's client, Elysium only. Sends nothing, signs nothing, reads no key.
const path = require('node:path');
const { isAddress } = require('ethers');
const { DEFAULT_REGISTRY } = require('../../src/config');
const { loadAddresses } = require('../../src/montra/registry');
const { hostOnly } = require('../../src/redact');
const { CHAIN_ID, createChain, assertChainId, headBlock, sampleTimeline } = require('./chain');
const { readSwaps, refineSpan } = require('./history');
const { findWindow } = require('./window');
const { replay } = require('./replay');
const { resolveLaunch, printable } = require('./launches');
const { PICK_FILE, readPick } = require('./pick');
const { readBacktestSettings } = require('./settings');
const { buildReport, writeReport, findChrome } = require('./report');
const { phtDateTime } = require('./pht');

const OUT_DIR = path.join(__dirname, 'out');
const USAGE = 'usage: node scripts/backtest/run.js --token <token address> | --pick low|high';
const DAY = 86400;
const HOUR = 3600;

class UsageError extends Error {}

const shown = (v) => (v === undefined ? 'nothing' : `"${v}"`);

// Exactly one of --token <address> and --pick low|high. → { token (lowercase) or null, pick or null }.
function parseArgs(argv) {
  const out = { token: null, pick: null };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const v = argv[i + 1];
    if (a === '--token') {
      if (out.token !== null) throw new UsageError('--token given twice');
      if (v === undefined || !isAddress(v)) throw new UsageError(`--token needs a token address, got ${shown(v)}`);
      out.token = v.toLowerCase();
    } else if (a === '--pick') {
      if (out.pick !== null) throw new UsageError('--pick given twice');
      if (v !== 'low' && v !== 'high') throw new UsageError(`--pick needs low or high, got ${shown(v)}`);
      out.pick = v;
    } else {
      throw new UsageError(`unknown argument "${a}"`);
    }
    i += 1;
  }
  if ((out.token === null) === (out.pick === null)) throw new UsageError('give one of --token and --pick');
  return out;
}

// One backtest on a chain client: the pool's history over the lookback (coarse times where a log has
// none), the window, the span made exact with the hook's fees (refine: refineSpan, a stub in tests), the
// replay, the report. target:
// launches.js targetOf's shape. addresses: the registry's. head: { number, time }. chrome: findChrome's.
// → { report, files: writeReport's answer }.
async function runBacktest({ chain, addresses, target, settings, head, outRoot = OUT_DIR, chrome = findChrome(), log = () => {}, refine = refineSpan }) {
  const meta = { quoteIsCurrency0: target.quoteIsCurrency0, quoteDecimals: 18, tokenDecimals: target.tokenDecimals };
  const timeline = await sampleTimeline(chain, { toBlock: head.number });
  const lookFrom = head.time - settings.lookbackDays * DAY;
  const fromBlock = Math.max(target.launchBlock || 0, timeline.blockAt(lookFrom - HOUR));
  log(`backtest: reading ${printable(target.symbol)}'s swaps from block ${fromBlock} to ${head.number}`);
  const read = await readSwaps(chain, { poolManager: addresses.poolManager, poolId: target.poolId, meta, fromBlock, toBlock: head.number, timeline, log: (m) => log(`backtest: ${m}`) });
  const history = read.filter((s) => s.time >= lookFrom);
  const w = findWindow(history, { dumpWindowH: settings.ladder.dumpWindowH, dumpTriggerPct: settings.ladder.dumpTriggerPct, windowH: settings.windowH });
  log(`backtest: ${history.length} swaps; the window is ${phtDateTime(w.from)} to ${phtDateTime(w.to)} PHT`);
  const swaps = await refine(chain, { swaps: history, fromSec: w.warmFrom, toSec: w.to, hook: target.hook, poolId: target.poolId, log: (m) => log(`backtest: ${m}`) });
  // A coarse time (the timeline's estimate, off by minutes or more) must never be replayed or printed as exact.
  const coarse = swaps.find((s) => s.time >= w.warmFrom && s.time <= w.to && s.timeExact !== true);
  if (coarse) throw new Error(`block ${coarse.block} is in the replayed span but its time is only a coarse estimate: the run is stopped rather than replay or print it as exact`);
  const result = replay({ swaps, window: w, settings: settings.ladder, meta });
  const report = buildReport({ target, settings, window: w, result, swaps, host: chain.host, head, calls: chain.calls });
  const files = writeReport({ report, outRoot, chrome });
  return { report, files };
}

async function main(argv = process.argv.slice(2), env = process.env, { pickFile = PICK_FILE, outRoot = OUT_DIR } = {}) {
  let args;
  let settings;
  let target = null;
  try {
    args = parseArgs(argv);
    settings = readBacktestSettings(env);
    if (args.pick) target = readPick(args.pick, pickFile);
  } catch (err) {
    console.error(`backtest: ${err.message}\n${USAGE}`);
    return 2;
  }
  try {
    const chain = createChain();
    console.log(`backtest: reading ${chain.host} (read-only, chain ${CHAIN_ID})`);
    await assertChainId(chain);
    const head = await headBlock(chain);
    const addresses = await loadAddresses(chain, DEFAULT_REGISTRY);
    if (!target) target = await resolveLaunch(chain, { factory: addresses.factory, token: args.token, toBlock: head.number });
    const { report, files } = await runBacktest({ chain, addresses, target, settings, head, outRoot, log: (m) => console.log(m) });
    const r = report.result;
    console.log(`backtest: ${r.buys.length} buys in ${r.episodes.length} ladder runs, ${r.spentHype.toFixed(4)} HYPE spent, ${r.tokensHeld.toFixed(2)} tokens held, worth ${r.valueAtLast.toFixed(4)} HYPE at the last price, ${r.exitHype === null ? 'not priceable if sold at the window\'s end' : `${r.exitHype.toFixed(4)} HYPE if sold at the window's end`}`);
    console.log(`backtest: wrote ${path.relative(process.cwd(), files.dir)} (${chain.calls} calls to ${chain.host})`);
    if (files.pdfSkipped) console.log(`backtest: no PDF: ${files.pdfSkipped}; the HTML is there to print`);
    return 0;
  } catch (err) {
    console.error(`backtest: ${hostOnly(err.message)}`);
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { OUT_DIR, UsageError, parseArgs, refineSpan, runBacktest, main };
