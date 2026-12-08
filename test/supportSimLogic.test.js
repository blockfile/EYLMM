'use strict';
// The support sim's pure logic (testnet-patterns plan; scripts/fork-sim/README.md, "supportSim.js").
// No fork, no socket, no file: these tests feed the functions made-up swaps and times.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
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
  // The table is frozen two levels deep: a tuple cannot be changed, so no default can be.
  assert.ok(Object.isFrozen(L.SETTINGS) && L.SETTINGS.every((t) => Object.isFrozen(t)));
  assert.throws(() => { L.SETTINGS[0][2] = 99; }, TypeError);
  assert.equal(L.readSettings({}).quietMin, 10);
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
    // Only a plain decimal is a number here: hex, binary, exponent and Infinity are refused.
    [{ SIM_QUIET_MIN: '0x10' }, /^Error: SIM_QUIET_MIN: not a number: "0x10"$/],
    [{ SIM_QUIET_MIN: '0b11' }, /^Error: SIM_QUIET_MIN: not a number: "0b11"$/],
    [{ SIM_QUIET_MIN: '1e1' }, /^Error: SIM_QUIET_MIN: not a number: "1e1"$/],
    [{ SIM_QUIET_MIN: 'Infinity' }, /^Error: SIM_QUIET_MIN: not a number: "Infinity"$/],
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
    [{ SIM_QUIET_HOLD_MAX_SEC: '90.5' }, /^Error: SIM_QUIET_HOLD_MAX_SEC: must be a whole number, got 90.5$/],
    [{ SIM_DUMP_TRIGGER_PCT: '0' }, /^Error: SIM_DUMP_TRIGGER_PCT: must be above 0 and below 100, got 0$/],
    [{ SIM_DUMP_TRIGGER_PCT: '100' }, /^Error: SIM_DUMP_TRIGGER_PCT: must be above 0 and below 100, got 100$/],
    [{ SIM_LADDER_FIRST_HYPE: '0' }, /^Error: SIM_LADDER_FIRST_HYPE: must be at least 0.000001, got 0$/],
    [{ SIM_LADDER_STEP_HYPE: '0' }, /^Error: SIM_LADDER_STEP_HYPE: must be at least 0.000001, got 0$/],
    [{ SIM_FOLLOW_WAIT_MIN: '0' }, /^Error: SIM_FOLLOW_WAIT_MIN: must be above 0, got 0$/],
    [{ SIM_LADDER_MAX_HYPE: '0.05' }, /^Error: SIM_LADDER_MAX_HYPE: must be at least SIM_LADDER_FIRST_HYPE \(0.1\), got 0.05$/],
    [{ SIM_LADDER_MAX_BUYS: '0' }, /^Error: SIM_LADDER_MAX_BUYS: must be at least 1, got 0$/],
    [{ SIM_LADDER_MAX_BUYS: '2.5' }, /^Error: SIM_LADDER_MAX_BUYS: must be a whole number, got 2.5$/],
    [{ SIM_LADDER_STOP_BELOW_PCT: '35' }, /^Error: SIM_LADDER_STOP_BELOW_PCT: must be 0 \(off\), or above SIM_DUMP_TRIGGER_PCT \(35\) and below 100, got 35$/],
    [{ SIM_LADDER_STOP_BELOW_PCT: '100' }, /^Error: SIM_LADDER_STOP_BELOW_PCT: must be 0 \(off\), or above SIM_DUMP_TRIGGER_PCT \(35\) and below 100, got 100$/],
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

// What a pure module may require of Node itself. A network-capable built-in (http, https, http2, net,
// tls, dgram, dns, child_process, worker_threads, cluster, inspector) never belongs on this list: it
// would let a pure module open a socket or a process, and loopback (anvil) passes noNetwork.js.
// config.js needs fs/os/path, src/learn/random.js crypto, the key writer and sha256 fs/path/crypto.
// Only requires made by project files count: ethers loads http/https for its providers inside
// node_modules, and loading is not opening; the source scan below keeps the pure modules from calling them.
const ALLOWED_BUILTINS = ['fs', 'os', 'path', 'crypto'];

// Loads files in a child process; → { loaded: project-relative paths in require.cache, builtins: ids
// (node: prefix and subpath stripped) that project files required }.
function loadIn(files) {
  const script = `
    const Module = require('node:module');
    const builtins = new Set();
    const orig = Module.prototype.require;
    Module.prototype.require = function (id) {
      if (!/(^|[\\\\/])node_modules[\\\\/]/.test(this.filename || '') && Module.isBuiltin(id)) builtins.add(String(id).replace(/^node:/, '').split('/')[0]);
      return orig.apply(this, arguments);
    };
    for (const m of ${JSON.stringify(files)}) require(m);
    console.log(JSON.stringify({ cache: Object.keys(require.cache), builtins: [...builtins] }));`;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.signal, null, 'the child was not killed (a handle left open at load would hang it)');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  return { loaded: out.cache.map((p) => path.relative(ROOT, p).split(path.sep).join('/')), builtins: out.builtins };
}

// The network entry points a pure module's code (comments removed) must never name.
const NETWORK = /\b(fetch|WebSocket|XMLHttpRequest|EventSource|createRequire)\b|Provider\b|FetchRequest|process\.binding|\bimport\s*\(/;
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

test('the support sim\'s pure modules load nothing but each other, config.js, src/learn/random.js and packages, open no network, and hold no handle', () => {
  const { loaded, builtins } = loadIn(PURE.map((p) => `./${p}`));
  for (const p of PURE) assert.ok(loaded.includes(p), `${p} was loaded`);
  assert.deepEqual(loaded.filter((p) => !/(^|\/)node_modules\//.test(p) && !PURE.includes(p) && !ALLOWED.includes(p)), []);
  // Built-ins never enter require.cache, so they are watched at require time.
  assert.deepEqual(builtins.filter((b) => !ALLOWED_BUILTINS.includes(b)), [], 'a pure module (or config.js, random.js) required a built-in off the list');
  // The source holds no call that reaches a network.
  for (const p of PURE) {
    const hit = NETWORK.exec(stripComments(fs.readFileSync(path.join(ROOT, p), 'utf8')));
    assert.equal(hit, null, `${p} names a network entry point: ${hit && hit[0]}`);
  }
  // The checks bite: probes in a temporary directory (never the repo).
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'purity-probe-'));
  try {
    const probe = (name, text) => { const f = path.join(tmp, name); fs.writeFileSync(f, text); return f; };
    for (const [name, text] of [
      ['fetch.js', "module.exports = () => fetch('http://127.0.0.1:8545');\n"],
      ['provider.js', "const { JsonRpcProvider } = require('ethers');\nmodule.exports = () => new JsonRpcProvider('http://127.0.0.1:8545');\n"],
      ['dyn.js', "module.exports = () => import('node:http');\n"],
      ['binding.js', "module.exports = () => process.binding('tcp_wrap');\n"],
    ]) assert.ok(NETWORK.test(stripComments(text)), `${name} is flagged`);
    assert.ok(!NETWORK.test(stripComments("// fetch(url) in a comment\n/* new JsonRpcProvider() */\nconst a = 1; // createRequire\n")), 'comments are not flagged');
    const http = probe('http.js', "require('node:http'); require('fs/promises'); module.exports = 1;\n");
    assert.deepEqual(loadIn([http]).builtins.sort(), ['fs', 'http']);
    assert.deepEqual(loadIn([http]).builtins.filter((b) => !ALLOWED_BUILTINS.includes(b)), ['http']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

// ---- Task 3: the rolling 24 h high ----

const DAY = 24 * 3600;
const pt = (time, price) => ({ time, price });

test('minute closes: the last swap of each minute is its close; a minute with no swap carries the close before it', () => {
  const points = [pt(10, 1), pt(50, 2), pt(130, 5), pt(170, 4)];
  assert.deepEqual(L.minuteCloses(points, 0, 4), [
    { minute: 0, close: 2 }, { minute: 1, close: 2 }, { minute: 2, close: 4 }, { minute: 3, close: 4 }, { minute: 4, close: 4 },
  ]);
  // Before the first swap there is no close at all.
  assert.deepEqual(L.minuteCloses([pt(130, 5)], 0, 2), [{ minute: 2, close: 5 }]);
});

test('rolling high: the highest 1-minute close of the window, not the highest swap inside a minute', () => {
  const points = [pt(60, 1), pt(130, 3.2), pt(150, 3), pt(200, 2)];
  assert.deepEqual(L.rollingHigh(points, 300, DAY), { high: 3, minute: 2, minuteTime: 120 });
  assert.equal(L.rollingHigh([], 300, DAY), null);
  // A swap after `now` is not seen yet.
  assert.equal(L.rollingHigh([pt(60, 1), pt(400, 9)], 300, DAY).high, 1);
});

test('rolling high: the window is the last 1440 one-minute closes, the current one included; a minute leaves it 24 h after the minute began, to the second', () => {
  const points = [pt(30, 10), pt(90, 4)];
  assert.equal(L.rollingHigh(points, DAY - 1, DAY).high, 10);
  assert.equal(L.rollingHigh(points, DAY, DAY).high, 4);
});

test('rolling high: the close carried in from before the window counts (the last swap 25 h ago sets every minute since)', () => {
  assert.deepEqual(L.rollingHigh([pt(0, 5)], 25 * 3600, DAY), { high: 5, minute: 61, minuteTime: 3660 });
});

test('rolling high: a pump and a dump in the same minute leave no high (the dump must come a minute later)', () => {
  assert.equal(L.rollingHigh([pt(60, 1), pt(600, 3), pt(610, 1.8)], 615, DAY).high, 1.8);
  assert.equal(L.rollingHigh([pt(60, 1), pt(600, 3), pt(660, 1.8)], 665, DAY).high, 3);
});
