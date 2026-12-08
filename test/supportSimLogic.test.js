'use strict';
// The support sim's pure logic (testnet-patterns plan; scripts/fork-sim/README.md, "supportSim.js").
// No fork, no socket, no file: these tests feed the functions made-up swaps and times.
const path = require('node:path');
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');

const ROOT = path.join(__dirname, '..');

// ---- Task 2: settings ----

const DEFAULTS = {
  quietMin: 10, lowVolumeWindowMin: 30, lowVolumeHype: 0.5, lowVolumeGapMin: 5, quietEveryMin: 5, quietBuyMinHype: 0.05, quietBuyMaxHype: 0.2,
  quietHoldMinSec: 60, quietHoldMaxSec: 180, outsideMinHype: 0.015, dumpWindowH: 24, dumpTriggerPct: 35, ladderFirstHype: 0.1, ladderStepHype: 0.1,
  followWaitMin: 5, ladderMaxHype: 2, ladderMaxBuys: 10, ladderStopBelowPct: 0, seed: 'support-sim',
};

test('settings: the owner\'s numbers are the defaults, every one can be set, and the result is frozen', () => {
  assert.deepEqual({ ...L.readSettings({}) }, DEFAULTS);
  assert.ok(Object.isFrozen(L.readSettings({})));
  const s = L.readSettings({
    SIM_QUIET_MIN: '12', SIM_LOW_VOLUME_WINDOW_MIN: '20', SIM_LOW_VOLUME_HYPE: '0.4', SIM_LOW_VOLUME_GAP_MIN: '3', SIM_QUIET_EVERY_MIN: '6',
    SIM_QUIET_BUY_MIN_HYPE: '0.06', SIM_QUIET_BUY_MAX_HYPE: '0.3', SIM_QUIET_HOLD_MIN_SEC: '30', SIM_QUIET_HOLD_MAX_SEC: '90', SIM_OUTSIDE_MIN_HYPE: '0.02',
    SIM_DUMP_WINDOW_H: '12', SIM_DUMP_TRIGGER_PCT: '40', SIM_LADDER_FIRST_HYPE: '0.2', SIM_LADDER_STEP_HYPE: '0.05', SIM_FOLLOW_WAIT_MIN: '3',
    SIM_LADDER_MAX_HYPE: '1', SIM_LADDER_MAX_BUYS: '4', SIM_LADDER_STOP_BELOW_PCT: '50', SIM_SEED: 'run-2',
  });
  assert.deepEqual({ ...s }, {
    quietMin: 12, lowVolumeWindowMin: 20, lowVolumeHype: 0.4, lowVolumeGapMin: 3, quietEveryMin: 6, quietBuyMinHype: 0.06, quietBuyMaxHype: 0.3,
    quietHoldMinSec: 30, quietHoldMaxSec: 90, outsideMinHype: 0.02, dumpWindowH: 12, dumpTriggerPct: 40, ladderFirstHype: 0.2, ladderStepHype: 0.05,
    followWaitMin: 3, ladderMaxHype: 1, ladderMaxBuys: 4, ladderStopBelowPct: 50, seed: 'run-2',
  });
  // Numbers from a scenario file work as well as strings from the environment; blank is the default.
  assert.equal(L.readSettings({ SIM_QUIET_MIN: 12, SIM_FOLLOW_WAIT_MIN: '' }).quietMin, 12);
  assert.equal(L.readSettings({ SIM_FOLLOW_WAIT_MIN: '' }).followWaitMin, 5);
  // The low-volume gap may be 0: then only the volume decides.
  assert.equal(L.readSettings({ SIM_LOW_VOLUME_GAP_MIN: 0 }).lowVolumeGapMin, 0);
});

test('settings: the outside-swap minimum is ELYMM\'s dust rule, as traders.js states it', () => {
  const traders = fs.readFileSync(path.join(ROOT, 'scripts', 'fork-sim', 'traders.js'), 'utf8');
  const m = /const DUST_HYPE = ([0-9.]+);/.exec(traders);
  assert.ok(m, 'traders.js states DUST_HYPE');
  assert.equal(L.readSettings({}).outsideMinHype, Number(m[1]));
});

test('settings: a value out of its range, or an unknown SIM_ name, stops the run, naming the setting', () => {
  for (const [env, re] of [
    [{ SIM_QUIET_MINS: '10' }, /^Error: SIM_QUIET_MINS: not a support sim setting$/],
    [{ SIM_QUIET_MIN: 'ten' }, /^Error: SIM_QUIET_MIN: not a number: "ten"$/],
    [{ SIM_QUIET_MIN: '0' }, /^Error: SIM_QUIET_MIN: must be above 0, got 0$/],
    [{ SIM_LOW_VOLUME_WINDOW_MIN: '0' }, /^Error: SIM_LOW_VOLUME_WINDOW_MIN: must be above 0, got 0$/],
    [{ SIM_LOW_VOLUME_HYPE: '0' }, /^Error: SIM_LOW_VOLUME_HYPE: must be above 0, got 0$/],
    [{ SIM_LOW_VOLUME_GAP_MIN: '-1' }, /^Error: SIM_LOW_VOLUME_GAP_MIN: must be 0 or more and under SIM_QUIET_MIN \(10\), got -1$/],
    [{ SIM_LOW_VOLUME_GAP_MIN: '10' }, /^Error: SIM_LOW_VOLUME_GAP_MIN: must be 0 or more and under SIM_QUIET_MIN \(10\), got 10$/],
    [{ SIM_QUIET_MIN: '4' }, /^Error: SIM_LOW_VOLUME_GAP_MIN: must be 0 or more and under SIM_QUIET_MIN \(4\), got 5$/],
    [{ SIM_QUIET_EVERY_MIN: '-1' }, /^Error: SIM_QUIET_EVERY_MIN: must be above 0, got -1$/],
    [{ SIM_QUIET_BUY_MIN_HYPE: '0' }, /^Error: SIM_QUIET_BUY_MIN_HYPE: must be at least 0.000001, got 0$/],
    [{ SIM_QUIET_BUY_MAX_HYPE: '0.04' }, /^Error: SIM_QUIET_BUY_MAX_HYPE: must be at least SIM_QUIET_BUY_MIN_HYPE \(0.05\), got 0.04$/],
    [{ SIM_QUIET_HOLD_MIN_SEC: '1.5' }, /^Error: SIM_QUIET_HOLD_MIN_SEC: must be a whole number, got 1.5$/],
    [{ SIM_QUIET_HOLD_MIN_SEC: '0' }, /^Error: SIM_QUIET_HOLD_MIN_SEC: must be at least 1, got 0$/],
    [{ SIM_QUIET_HOLD_MAX_SEC: '59' }, /^Error: SIM_QUIET_HOLD_MAX_SEC: must be at least SIM_QUIET_HOLD_MIN_SEC \(60\), got 59$/],
    [{ SIM_OUTSIDE_MIN_HYPE: '-0.1' }, /^Error: SIM_OUTSIDE_MIN_HYPE: must be 0 or more, got -0.1$/],
    [{ SIM_DUMP_WINDOW_H: '0' }, /^Error: SIM_DUMP_WINDOW_H: must be above 0, got 0$/],
    [{ SIM_DUMP_TRIGGER_PCT: '100' }, /^Error: SIM_DUMP_TRIGGER_PCT: must be above 0 and below 100, got 100$/],
    [{ SIM_LADDER_FIRST_HYPE: '0' }, /^Error: SIM_LADDER_FIRST_HYPE: must be at least 0.000001, got 0$/],
    [{ SIM_LADDER_STEP_HYPE: '0' }, /^Error: SIM_LADDER_STEP_HYPE: must be at least 0.000001, got 0$/],
    [{ SIM_FOLLOW_WAIT_MIN: '0' }, /^Error: SIM_FOLLOW_WAIT_MIN: must be above 0, got 0$/],
    [{ SIM_LADDER_MAX_HYPE: '0.05' }, /^Error: SIM_LADDER_MAX_HYPE: must be at least SIM_LADDER_FIRST_HYPE \(0.1\), got 0.05$/],
    [{ SIM_LADDER_MAX_BUYS: '0' }, /^Error: SIM_LADDER_MAX_BUYS: must be at least 1, got 0$/],
    [{ SIM_LADDER_MAX_BUYS: '2.5' }, /^Error: SIM_LADDER_MAX_BUYS: must be a whole number, got 2.5$/],
    [{ SIM_LADDER_STOP_BELOW_PCT: '30' }, /^Error: SIM_LADDER_STOP_BELOW_PCT: must be 0 \(off\), or above SIM_DUMP_TRIGGER_PCT \(35\) and below 100, got 30$/],
  ]) assert.throws(() => L.readSettings(env), (err) => re.test(`Error: ${err.message}`), JSON.stringify(env));
});

test('settings: simEnvOf keeps the SIM_ variables of an environment and nothing else', () => {
  assert.deepEqual(L.simEnvOf({ SIM_QUIET_MIN: '3', PATH: '/bin', TRADING_PRIVATE_KEY: '0xabc', SIMPLE: 'x' }), { SIM_QUIET_MIN: '3' });
});

test('settings: toWei counts HYPE to the micro-HYPE', () => {
  assert.equal(L.toWei(0.1), 100000000000000000n);
  assert.equal(L.toWei(2), 2000000000000000000n);
  assert.equal(L.toWei(0.015), 15000000000000000n);
});

// The pure modules open nothing and load none of the harness's chain code: a test in test/ may load
// them, and npm test must never start a fork (scripts/fork-sim/README.md). So what they may load is a
// list: each other, config.js (constants and fs helpers), ELYMM's seeded random, and packages. Any
// other file (safety.js, montra.js, elymmGuard.js, which replaces fetch, src/rpc, ...) fails here.
const PURE = ['scripts/fork-sim/supportLogic.js'];
const ALLOWED = ['scripts/fork-sim/config.js', 'src/learn/random.js'];

test('the support sim\'s pure modules load nothing but each other, config.js, src/learn/random.js and packages', () => {
  const script = `for (const m of ${JSON.stringify(PURE.map((p) => `./${p}`))}) require(m); console.log(JSON.stringify(Object.keys(require.cache)))`;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const loaded = JSON.parse(r.stdout).map((p) => path.relative(ROOT, p).split(path.sep).join('/'));
  for (const p of PURE) assert.ok(loaded.includes(p), `${p} was loaded`);
  assert.deepEqual(loaded.filter((p) => !/(^|\/)node_modules\//.test(p) && !PURE.includes(p) && !ALLOWED.includes(p)), []);
});
