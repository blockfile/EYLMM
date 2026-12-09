'use strict';
// The support sim's answer key against the chain (README.md, "supportCheck.js"): reads
// out/support-key.jsonl and out/support-summary.json (or a kept run's, --run), reads the pool's swaps
// over the run's blocks from the fork the way ELYMM's ingest reads them (readback.js readSwapLogs: the
// trader is tx.from), and runs supportKey.js checkKey. Evidence in support-check.json next to the key;
// exit 1 if a check fails.
//
//   node scripts/fork-sim/supportCheck.js [--run support-runs/<fromBlock>-<token>] [--rpc http://127.0.0.1:8545]
//
// --run: a run kept under out/ (the summary's `archive`), on the fork still running. The first check
// is that the key is from this fork, after its fork block (and, with no --run, on out/launch.json's
// token). When it fails, nothing else is read from the chain.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { FILES, OUT_DIR, readJson } = require('./config');
const { connectFork, ForkGuardError } = require('./safety');
const { forkUrlFromArgs } = require('./fork');
const { recordedFork, assertEnvOnFork } = require('./simenv');
const { readSwapLogs } = require('./readback');
const K = require('./supportKey');

const SAME = 'the key is from this fork (fork block, anvil pid), after its fork block, and on this token';

function report(dir, summary, checks, chainSwaps) {
  const passed = checks.filter((c) => c.ok).length;
  for (const c of checks) console.log(`support-check: ${c.ok ? 'PASS' : 'FAIL'} ${c.name} (${typeof c.detail === 'string' ? c.detail : JSON.stringify(c.detail)})`);
  const file = path.join(dir, K.KEY_FILES.check);
  fs.writeFileSync(file, `${JSON.stringify({ checkedAt: new Date().toISOString(), ok: passed === checks.length, passed, total: checks.length, fromBlock: summary.fromBlock, toBlock: summary.toBlock, chainSwaps, checks }, null, 2)}\n`);
  console.log(`support-check: ${passed}/${checks.length} checks passed; evidence in ${path.relative(process.cwd(), file)}`);
  if (passed !== checks.length) process.exitCode = 1;
}

async function main() {
  const { values } = parseArgs({ options: { rpc: { type: 'string' }, run: { type: 'string' } } });
  const dir = values.run ? path.resolve(OUT_DIR, values.run) : OUT_DIR;
  const { records, summary } = K.readKey({ dir });
  const launch = values.run ? null : readJson(FILES.launch);
  const fork = recordedFork();
  const provider = await connectFork(forkUrlFromArgs(values.rpc), { port: Number(fork.port) });
  try {
    const probe = await assertEnvOnFork({ MONTRA_RPC_URL: provider.forkUrl, READ_RPC_URL: provider.forkUrl }, fork);
    const d = summary.detector || {};
    const why = [];
    if (!summary.fork || summary.fork.forkBlockNumber !== probe.forkBlockNumber || summary.fork.anvilPid !== fork.anvilPid) {
      why.push('the summary names another fork: its swaps went with it (fork.js --stop discards a fork\'s state)');
    }
    if (!(Number(summary.fromBlock) > probe.forkBlockNumber)) why.push(`the run's first block ${summary.fromBlock} is not after the fork block ${probe.forkBlockNumber}`);
    if (String(d.token).toLowerCase() !== String(summary.token).toLowerCase()) why.push('the summary\'s detector names another token than the run');
    if (launch && String(summary.token).toLowerCase() !== String(launch.token).toLowerCase()) {
      why.push(`the summary's token is not out/launch.json's: check a kept run with --run ${summary.archive}`);
    }
    if (why.length) {
      report(dir, summary, [{ name: SAME, ok: false, detail: why.join('; ') }], null);
      return;
    }
    // The pool as the summary's detector names it: readSwapLogs reads the PoolManager's Swap and the
    // hook's FeeAccrued for this pool id.
    const pool = { token: d.token, poolId: d.poolId, hook: d.hook, quoteIsCurrency0: true, addresses: { poolManager: d.poolManager } };
    const logs = await readSwapLogs({ url: provider.forkUrl, launch: pool, fromBlock: summary.fromBlock, toBlock: summary.toBlock });
    const times = new Map();
    for (const b of new Set(logs.swaps.map((s) => s.block))) times.set(b, (await provider.getBlock(b)).timestamp);
    const chainSwaps = logs.swaps.map((s) => ({ ...s, time: times.get(s.block) }));
    report(dir, summary, [
      { name: SAME, ok: true, detail: `fork block ${probe.forkBlockNumber}, ${summary.symbol} ${summary.token}, blocks ${summary.fromBlock}-${summary.toBlock}` },
      ...K.checkKey({ records, summary, chainSwaps }),
    ], chainSwaps.length);
  } finally {
    provider.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof ForkGuardError ? err.message : err.stack || err.message);
    process.exit(1);
  });
}
