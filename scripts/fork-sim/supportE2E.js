'use strict';
// The support sim end to end on a fresh local fork (README.md, "supportE2E.js"). Manual: it starts a
// fork, so it is never part of npm test. It runs the harness's own CLIs one after another, as a person
// would, each through the guard:
//   0. procs.js                        nothing of the harness runs (exit 0); if something does, this
//                                      script stops nothing: it says so and fails
//   1. fork.js --detach                a fresh fork (--fork-block N: of that block), out/fork.json
//   2. accounts.js --new               throwaway wallets, funded with anvil_setBalance
//   3. launch.js --window 60           a fresh token
//   4. supportSim.js                   the scenario on the fork, and the answer key
//   5. supportCheck.js                 the key against the chain (out/support-check.json, all pass)
//   6. supportSim.js again             refused: the pool has swaps besides the launch's first buy
//   7. fork.js --stop                  always, also after a failed step or Ctrl+C
//   8. procs.js                        nothing left (exit 0)
// Each step's output is shown as it comes. Evidence in out/support-e2e.json; exit 1 if a step failed.
// The children get this environment without its SIM_* values, so the run's settings are the defaults
// and the scenario's: what the scenario file says is what runs.
//
//   node scripts/fork-sim/supportE2E.js [--scenario <file>] [--fork-block <N>]
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseArgs } = require('node:util');
const { readJson, writeJson } = require('./config');
const { KEY_FILES } = require('./supportKey');

const REPO = path.resolve(__dirname, '..', '..');
const MIN = 60_000;
const EVIDENCE = 'support-e2e.json';

// One harness CLI from the repo root, its output shown as it comes and kept. A step that outlasts
// timeoutMs is killed. → { code (null when killed), out, ms }.
function runCli(script, args, { timeoutMs }) {
  return new Promise((resolve) => {
    const started = Date.now();
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('SIM_')));
    const child = spawn(process.execPath, [path.join(__dirname, script), ...args], { cwd: REPO, env, windowsHide: true });
    let out = '';
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      from.on('data', (d) => { out += d; to.write(d); });
    }
    const timer = setTimeout(() => {
      out += `\n[support-e2e: killed after ${timeoutMs / 1000} s]\n`;
      child.kill();
    }, timeoutMs);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: null, out: out + '[support-e2e: ' + err.message + ']', ms: Date.now() - started });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, ms: Date.now() - started });
    });
  });
}

async function main() {
  const { values } = parseArgs({ options: { scenario: { type: 'string' }, 'fork-block': { type: 'string' } } });
  const scenarioArgs = values.scenario ? ['--scenario', values.scenario] : [];
  const steps = [];
  let interrupted = false;
  let check = null;
  // A Ctrl+C reaches the running child too. The steps still to come are skipped, but the fork is
  // stopped and the final check runs.
  process.on('SIGINT', () => {
    interrupted = true;
    console.log('\nsupport-e2e: interrupted: the fork is stopped next, then the final check');
  });

  // → whether the step passed: exit `expect`, and `match` in its output when given.
  async function step(name, script, args, { timeoutMs, expect = 0, match = null, teardown = false }) {
    const command = `node scripts/fork-sim/${script}${args.length ? ` ${args.join(' ')}` : ''}`;
    if (interrupted && !teardown) {
      steps.push({ name, command, ok: false, skipped: 'interrupted' });
      return false;
    }
    console.log(`\nsupport-e2e: --- ${name}: ${command}`);
    const r = await runCli(script, args, { timeoutMs });
    const ok = r.code === expect && (!match || match.test(r.out));
    steps.push({ name, command, ok, exitCode: r.code, expectedExit: expect, seconds: Math.round(r.ms / 1000), tail: r.out.trim().split(/\r?\n/).slice(-12) });
    console.log(`support-e2e: ${ok ? 'PASS' : 'FAIL'} ${name} (exit ${r.code}, ${Math.round(r.ms / 1000)} s)`);
    return ok;
  }

  function finish() {
    const ok = steps.length > 0 && steps.every((s) => s.ok);
    writeJson(EVIDENCE, { endedAt: new Date().toISOString(), ok, interrupted, scenario: values.scenario || 'scripts/fork-sim/scenario.support.json', forkBlock: values['fork-block'] || 'latest', check, steps });
    console.log(`\nsupport-e2e: ${ok ? 'all' : 'NOT all'} ${steps.length} steps passed; evidence in out/${EVIDENCE}`);
    for (const s of steps) console.log(`support-e2e:   ${s.ok ? 'PASS' : 'FAIL'} ${s.name}${s.skipped ? ` (skipped: ${s.skipped})` : ''}`);
    if (!ok) process.exitCode = 1;
  }

  if (!(await step('nothing of the harness runs yet', 'procs.js', [], { timeoutMs: MIN }))) {
    console.log('support-e2e: something of the harness is running (listed above). This script stops nothing it did not start:');
    console.log('support-e2e: stop it as README.md "Stopping and the final check" says, then run this again.');
    return finish();
  }
  try {
    const forkArgs = ['--detach', ...(values['fork-block'] ? ['--fork-block', values['fork-block']] : [])];
    const ran = await step('a fresh fork', 'fork.js', forkArgs, { timeoutMs: 5 * MIN })
      && await step('throwaway wallets', 'accounts.js', ['--new'], { timeoutMs: 3 * MIN })
      && await step('a fresh token', 'launch.js', ['--window', '60'], { timeoutMs: 5 * MIN })
      && await step('the support sim', 'supportSim.js', scenarioArgs, { timeoutMs: 45 * MIN })
      && await step('the key against the chain', 'supportCheck.js', [], { timeoutMs: 10 * MIN });
    if (ran) {
      const c = readJson(KEY_FILES.check);
      check = { ok: c.ok, passed: c.passed, total: c.total, fromBlock: c.fromBlock, toBlock: c.toBlock, chainSwaps: c.chainSwaps };
      steps.push({ name: 'out/support-check.json says every check passed', ok: c.ok === true && c.passed === c.total, detail: `${c.passed}/${c.total}` });
      await step('a second run on the same token is refused', 'supportSim.js', scenarioArgs, { timeoutMs: 5 * MIN, expect: 1, match: /besides the launch's first buy/ });
    }
  } finally {
    await step('the fork stopped', 'fork.js', ['--stop'], { timeoutMs: 3 * MIN, teardown: true });
    await step('nothing of the harness left', 'procs.js', [], { timeoutMs: MIN, teardown: true });
    finish();
  }
  return undefined;
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { runCli };
