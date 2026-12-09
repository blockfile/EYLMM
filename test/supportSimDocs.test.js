'use strict';
// The fork-sim README documents the support sim (testnet-patterns plan, Task 15): every setting with
// its default, the files it writes, how a detector reads the fork, and that ELYMM never runs on a fork
// the sim has warped. Reads the README and the two scenario files.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { SETTINGS } = require('../scripts/fork-sim/supportLogic');
const { checkKey } = require('../scripts/fork-sim/supportKey');
const { loadSupportScenario, DEFAULT_SUPPORT_SCENARIO, WINDOW_SUPPORT_SCENARIO } = require('../scripts/fork-sim/supportScenario');

const README = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'fork-sim', 'README.md'), 'utf8');

test('the README lists every SIM_* setting with its default', () => {
  for (const [name, , def] of SETTINGS) {
    const shown = name === 'SIM_LADDER_STOP_BELOW_PCT' ? '0 (off)' : String(def);
    assert.ok(README.includes(`| \`${name}\` | ${shown} |`), `| \`${name}\` | ${shown} |`);
  }
});

test('the README says what the sim writes, how a detector reads the fork, and that ELYMM never runs on a warped fork', () => {
  for (const s of [
    '### supportSim.js', '### supportCheck.js', '### supportE2E.js', '`scenario.support.json`', '`scenario.support.window.json`',
    '`support-key.jsonl`', '`support-key.csv`', '`support-summary.json`', '`support-check.json`', '`support-e2e.json`', '`support-runs/`',
    '`quiet_round_trip`', '`dump_support_ladder`', '`quiet_activate`', '`quiet_stop`', '`low_volume`', '`afterStop`', '`activations`', 'http://127.0.0.1:8545', 'chain id 99901', '`tx.from`', '`forkBlockNumber`',
    '`anvil_setBalance`', '`--run`', '`scenarioSha256`', '`--fork-block`',
    'never ported to ELYMM', '`supportSim.js` is the one exception', 'test/supportSimLogic.test.js',
  ]) assert.ok(README.includes(s), s);
  // Prose wraps, so these allow any whitespace between the words.
  assert.match(README, /never\s+start\s+ELYMM\s+on\s+a\s+fork\s+the\s+support\s+sim\s+has\s+run\s+on/i);
  assert.match(README, /never\s+measure\s+time\s+in\s+blocks/i);
  assert.match(README, /H24\s+counts\s+every\s+swap,\s+the\s+bot's\s+own\s+included/);
  // Behaviour 1 as the owner changed it: a switch that activates and stops.
  assert.match(README, /The\s+bot\s+starts\s+stopped/);
  assert.match(README, /The\s+first\s+outside\s+swap\s+after\s+the\s+activation,\s+a\s+buy\s+or\s+a\s+sell,\s+stops\s+it/);
  // supportCheck.js's counts, from the code: its own fork check, checkKey's integrity checks (an empty
  // key gets every one of them and no coverage check), and a coverage check for each thing the
  // scenario's expect names (stopWhileHolding only when true).
  const integrity = checkKey({ records: [], summary: { complete: true, episodes: [], roundTrips: [], bots: [] }, chainSwaps: [] }).length;
  const coverage = (file) => Object.entries(loadSupportScenario(file).expect).filter(([k, v]) => k !== 'stopWhileHolding' || v === true).length;
  const [d, w] = [coverage(DEFAULT_SUPPORT_SCENARIO), coverage(WINDOW_SUPPORT_SCENARIO)];
  const counts = new RegExp(`The\\s+default\\s+scenario:\\s+1\\s+\\+\\s+${integrity}\\s+\\+\\s+${d}\\s+=\\s+${1 + integrity + d}\\s+checks;\\s+the\\s+window\\s+scenario:\\s+${1 + integrity + w}\\.`);
  assert.ok(counts.test(README), `the README's supportCheck.js counts: ${counts.source}`);
});
