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
  // A number is taken as it is: a run's settings read back (checkKey's settingsAt) must give the same
  // values, and 0.0000001 is stored as 1e-7, which prints in exponent form.
  const tiny = L.readSettings({ SIM_OUTSIDE_MIN_HYPE: '0.0000001' });
  assert.equal(tiny.outsideMinHype, 1e-7);
  assert.equal(L.readSettings({ SIM_OUTSIDE_MIN_HYPE: tiny.outsideMinHype }).outsideMinHype, 1e-7);
  assert.equal(L.readSettings({ SIM_LADDER_MAX_HYPE: 1e21 }).ladderMaxHype, 1e21);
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
    // A number that is not finite is refused as well.
    [{ SIM_QUIET_MIN: Infinity }, /^Error: SIM_QUIET_MIN: not a number: "Infinity"$/],
    [{ SIM_QUIET_MIN: NaN }, /^Error: SIM_QUIET_MIN: not a number: "NaN"$/],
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
const PURE = ['scripts/fork-sim/supportLogic.js', 'scripts/fork-sim/supportScenario.js', 'scripts/fork-sim/supportKey.js', 'scripts/fork-sim/supportRun.js'];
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

// ---- Task 4: outside swaps, the bot's switch and quiet round trips ----

const BOT = '0x00000000000000000000000000000000000000b0';
const TRADER = '0x00000000000000000000000000000000000000a1';
const OWNER = '0x00000000000000000000000000000000000000c0';
const S = L.readSettings({});
// A swap in block `time` (the fork makes one block a second). hype: the pool-side HYPE.
const sw = (time, price, { trader = TRADER, side = 'buy', hype = 1 } = {}) => ({
  block: time, time, price, trader, side, poolQuoteHype: hype, tx: `0x${time.toString(16).padStart(64, '0')}`,
});
const ctx = (now, price, swaps, settings = S) => ({ now, block: now, price, swaps, settings });
const fill = (time, { hypeRaw = 0n, tokensRaw = 0n } = {}) => ({ tx: `0xf${time}`, block: time, time, hypeRaw, tokensRaw });
// What decide() returned, past its state: [events, action].
const outcome = (r) => [r.events, r.action];

test('outside swaps: a buy or a sell of at least SIM_OUTSIDE_MIN_HYPE (pool side) by any wallet but the bot\'s, the owner\'s too; an outside buy is one that buys', () => {
  const o = { bots: [BOT], outsideMinHype: 0.015 };
  assert.equal(L.isOutsideSwap(sw(1, 1, { hype: 0.015 }), o), true);
  assert.equal(L.isOutsideSwap(sw(1, 1, { side: 'sell', hype: 0.015 }), o), true);
  assert.equal(L.isOutsideSwap(sw(1, 1, { hype: 0.0149 }), o), false);
  assert.equal(L.isOutsideSwap(sw(1, 1, { side: 'sell', hype: 0.0149 }), o), false);
  assert.equal(L.isOutsideSwap(sw(1, 1, { trader: BOT, hype: 5 }), o), false);
  assert.equal(L.isOutsideSwap(sw(1, 1, { trader: `0x${BOT.slice(2).toUpperCase()}`, side: 'sell', hype: 5 }), o), false);
  assert.equal(L.isOutsideSwap(sw(1, 1, { trader: OWNER, hype: 1 }), o), true);
  // A checksummed bots list (the caller did not lowercase it) still knows the bot's own swap.
  const checksummed = { bots: ['0x00000000000000000000000000000000000000B0'], outsideMinHype: 0.015 };
  assert.equal(L.isOutsideSwap(sw(1, 1, { trader: BOT, hype: 5 }), checksummed), false);
  assert.equal(L.isOutsideBuy(sw(1, 1, { trader: BOT, hype: 5 }), checksummed), false);
  assert.equal(L.isOutsideSwap(sw(1, 1, { trader: OWNER, hype: 5 }), checksummed), true);
  assert.equal(L.isOutsideBuy(sw(1, 1, { hype: 0.015 }), o), true);
  assert.equal(L.isOutsideBuy(sw(1, 1, { side: 'sell', hype: 5 }), o), false);
  assert.equal(L.isOutsideBuy(sw(1, 1, { trader: BOT, hype: 5 }), o), false);
});

test('the quiet clock: the last outside swap, a buy or a sell, even one before the sim\'s start, or the sim\'s start when there is none; the bot\'s swaps and dust never reset it', () => {
  const st = L.newState({ startAt: 500, bots: [BOT] });
  assert.equal(L.quietSince(st, [], S).since, 500);
  assert.equal(L.quietSince(st, [sw(100, 1)], S).since, 100);
  assert.equal(L.quietSince(st, [sw(100, 1, { trader: BOT }), sw(200, 1, { hype: 0.01 })], S).since, 500, 'no outside swap yet: the sim\'s start');
  const swaps = [sw(1000, 1), sw(1100, 1.1, { side: 'sell' }), sw(1200, 1.1, { trader: BOT }), sw(1300, 1, { hype: 0.01 }), sw(1400, 1, { side: 'sell', hype: 0.01 })];
  const q = L.quietSince(st, swaps, S);
  assert.equal(q.since, 1100);
  assert.equal(q.lastOutsideSwap.tx, swaps[1].tx);
});

test('the outside volume: the pool-side HYPE of the outside swaps, buys and sells, in the last SIM_LOW_VOLUME_WINDOW_MIN; a swap leaves the window that long after it, to the second', () => {
  const st = L.newState({ startAt: 0, bots: [BOT] });
  const swaps = [sw(100, 1, { hype: 0.25 }), sw(200, 1, { side: 'sell', hype: 0.125 }), sw(300, 1, { trader: BOT, hype: 2 }), sw(400, 1, { hype: 0.01 })];
  assert.equal(L.outsideVolume(st, swaps, 400, S), 0.375, 'the bot\'s swap and the dust are not outside volume');
  assert.equal(L.outsideVolume(st, swaps, 100 + 1800 - 1, S), 0.375);
  assert.equal(L.outsideVolume(st, swaps, 100 + 1800, S), 0.125);
  assert.equal(L.outsideVolume(st, swaps, 200 + 1800, S), 0);
  assert.equal(L.outsideVolume(st, swaps, 150, S), 0.25, 'a swap after now is not seen');
});

test('quiet: the bot starts STOPPED; SIM_QUIET_MIN after the last outside swap it activates (\'quiet\', with the values that decided it) and buys at once; after the hold it sells exactly what the buy got; the next one SIM_QUIET_EVERY_MIN after the last one\'s buy', () => {
  const swaps = [sw(1000, 1)];
  let st = L.newState({ startAt: 0, bots: [BOT] });
  assert.equal(st.active, null);
  assert.equal(L.nextEventAt(st, { swaps, settings: S }), 1600);
  assert.deepEqual(outcome(L.decide(st, ctx(1599, 1, swaps))), [[], null]);
  const r = L.decide(st, ctx(1600, 1, swaps));
  const [act] = r.events;
  assert.deepEqual(
    { event: act.event, label: act.label, id: act.id, reason: act.reason, quietSince: act.quietSince, quietForMin: act.quietForMin, lastOutsideSwapTx: act.lastOutsideSwapTx, outsideVolumeHype: act.outsideVolumeHype },
    { event: 'quiet_activate', label: 'quiet_round_trip', id: 'A1', reason: 'quiet', quietSince: 1000, quietForMin: 10, lastOutsideSwapTx: swaps[0].tx, outsideVolumeHype: 1 },
  );
  assert.deepEqual([act.quietMinSetting, act.lowVolumeWindowMin, act.lowVolumeHype, act.lowVolumeGapMin, act.outsideMinHype], [10, 30, 0.5, 5, 0.015]);
  assert.equal(act.h24Tx, swaps[0].tx, 'the view names the swap whose close is the high');
  const draw = L.drawRoundTrip(S.seed, 'RT1', S);
  assert.deepEqual(
    { label: r.action.label, id: r.action.id, step: r.action.step, side: r.action.side, hypeWei: r.action.hypeWei, holdSec: r.action.holdSec, activationId: r.action.trigger.activationId },
    { label: 'quiet_round_trip', id: 'RT1', step: 'quiet_buy', side: 'buy', hypeWei: draw.buyWei, holdSec: draw.holdSec, activationId: 'A1' },
  );
  st = L.recordFill(r.state, r.action, fill(1601, { hypeRaw: draw.buyWei, tokensRaw: 123456789n }));
  swaps.push(sw(1601, 1.01, { trader: BOT, hype: 0.1 }));
  const due = 1601 + draw.holdSec;
  assert.equal(L.nextEventAt(st, { swaps, settings: S }), due);
  assert.equal(L.decide(st, ctx(due - 1, 1.01, swaps)).action, null);
  const sell = L.decide(st, ctx(due, 1.01, swaps)).action;
  assert.deepEqual({ id: sell.id, step: sell.step, side: sell.side, tokensRaw: sell.tokensRaw }, { id: 'RT1', step: 'quiet_sell', side: 'sell', tokensRaw: 123456789n });
  assert.deepEqual([sell.trigger.heldSec, sell.trigger.activationId, sell.trigger.afterStop], [draw.holdSec, 'A1', false]);
  st = L.recordFill(st, sell, fill(due + 1, { hypeRaw: 1n, tokensRaw: 123456789n }));
  swaps.push(sw(due + 1, 1, { trader: BOT, side: 'sell', hype: 0.09 }));
  assert.equal(st.roundTrip, null);
  // Still active: the next one SIM_QUIET_EVERY_MIN after the last one's buy, in the same activation.
  assert.equal(L.nextEventAt(st, { swaps, settings: S }), 1601 + 300);
  const next = L.decide(st, ctx(1901, 1, swaps));
  assert.deepEqual([next.events, next.action.id, next.action.trigger.activationId], [[], 'RT2', 'A1']);
});

test('low volume: under SIM_LOW_VOLUME_HYPE of outside swaps in the window and SIM_LOW_VOLUME_GAP_MIN since the last one, the bot activates (\'low_volume\') before SIM_QUIET_MIN; not before the gap, nor while a bigger swap is in the window; \'quiet\' when both hold', () => {
  const st = L.newState({ startAt: 0, bots: [BOT] });
  // Small outside trades: 0.25 + 0.125 HYPE, the last at 1800.
  const small = [sw(1500, 1, { hype: 0.25 }), sw(1800, 1, { side: 'sell', hype: 0.125 })];
  assert.equal(L.nextEventAt(st, { swaps: small, settings: S }), 2100, 'SIM_LOW_VOLUME_GAP_MIN after the last outside swap');
  assert.deepEqual(outcome(L.decide(st, ctx(2099, 1, small))), [[], null]);
  const low = L.decide(st, ctx(2100, 1, small));
  assert.deepEqual(
    { event: low.events[0].event, id: low.events[0].id, reason: low.events[0].reason, quietForMin: low.events[0].quietForMin, outsideVolumeHype: low.events[0].outsideVolumeHype, buy: low.action.step },
    { event: 'quiet_activate', id: 'A1', reason: 'low_volume', quietForMin: 5, outsideVolumeHype: 0.375, buy: 'quiet_buy' },
  );
  // 2 HYPE at 400 is in the window until 2200: the bot waits for it to leave, which comes before the quiet (2400).
  const big = [sw(400, 1, { hype: 2 }), ...small];
  assert.equal(L.nextEventAt(st, { swaps: big, settings: S }), 2200);
  assert.deepEqual(outcome(L.decide(st, ctx(2199, 1, big))), [[], null]);
  assert.equal(L.decide(st, ctx(2200, 1, big)).events[0].reason, 'low_volume');
  // 2 HYPE at 700 would stay until 2500: the quiet comes first.
  const later = [sw(700, 1, { hype: 2 }), ...small];
  assert.equal(L.nextEventAt(st, { swaps: later, settings: S }), 2400);
  assert.equal(L.decide(st, ctx(2400, 1, later)).events[0].reason, 'quiet');
  // Both hold at 2400 with the small trades alone: the reason is 'quiet'.
  assert.equal(L.decide(st, ctx(2400, 1, small)).events[0].reason, 'quiet');
  // Fractional minute settings at chain-scale times: nextEventAt names the first second the bot activates,
  // for every two-decimal value (a time is compared with the same sum that computes it, never a difference).
  const SINCE = 1765000000;
  const cs = L.newState({ startAt: 0, bots: [BOT] });
  const first = (swaps, settings, reason, label) => {
    const at = L.nextEventAt(cs, { swaps, settings });
    const hit = L.decide(cs, ctx(at, 1, swaps, settings));
    assert.deepEqual([label, hit.events.map((e) => e.event), hit.events[0] && hit.events[0].reason], [label, ['quiet_activate'], reason]);
    assert.deepEqual([label, L.decide(cs, ctx(at - 1, 1, swaps, settings)).events], [label, []], 'one second earlier it does nothing');
  };
  for (let i = 1; i <= 20000; i++) {
    const v = (i / 100).toFixed(2);
    // The quiet rule alone: no gap, the volume over the bar for the whole of it (a 1000-minute window).
    first([sw(SINCE, 1, { hype: 1 })], L.readSettings({ SIM_QUIET_MIN: v, SIM_LOW_VOLUME_GAP_MIN: '0', SIM_LOW_VOLUME_WINDOW_MIN: '1000' }), 'quiet', `quiet ${v}`);
    // The gap alone: the quiet time far off, the volume under the bar.
    first([sw(SINCE, 1, { hype: 0.1 })], L.readSettings({ SIM_QUIET_MIN: '1000', SIM_LOW_VOLUME_GAP_MIN: v }), 'low_volume', `gap ${v}`);
    // The window alone: no gap, the one swap over the bar until it leaves the window.
    first([sw(SINCE, 1, { hype: 1 })], L.readSettings({ SIM_QUIET_MIN: '1000', SIM_LOW_VOLUME_GAP_MIN: '0', SIM_LOW_VOLUME_WINDOW_MIN: v }), 'low_volume', `window ${v}`);
  }
});

test('the first outside swap after the activation stops the bot, a sell or a buy, and dust and the bot\'s own swaps do not; a round trip holding still sells; nothing starts until it activates again, the gap after the stopping trade', () => {
  // One small outside buy: the volume is low, so the bot activates the gap later.
  const swaps = [sw(1000, 1, { hype: 0.125 })];
  let r = L.decide(L.newState({ startAt: 0, bots: [BOT] }), ctx(1300, 1, swaps));
  assert.deepEqual([r.events[0].reason, r.action.id], ['low_volume', 'RT1']);
  let st = L.recordFill(r.state, r.action, fill(1301, { hypeRaw: r.action.hypeWei, tokensRaw: 5n }));
  const due = 1301 + r.action.holdSec;
  swaps.push(sw(1301, 1.01, { trader: BOT, hype: 0.1 }), sw(1310, 1.01, { hype: 0.01 }));
  r = L.decide(st, ctx(1311, 1.01, swaps));
  assert.deepEqual([r.events, r.state.active.id], [[], 'A1'], 'the bot\'s own buy and dust stop nothing');
  // An outside sell during RT1's hold stops it.
  swaps.push(sw(1320, 1, { trader: OWNER, side: 'sell', hype: 0.25 }));
  r = L.decide(st, ctx(1320, 1, swaps));
  assert.deepEqual(
    { event: r.events[0].event, id: r.events[0].id, activatedAt: r.events[0].activatedAt, holding: r.events[0].holding, stoppedBy: r.events[0].stoppedBy, active: r.state.active, action: r.action },
    { event: 'quiet_stop', id: 'A1', activatedAt: 1300, holding: 'RT1', stoppedBy: { tx: swaps[3].tx, wallet: null, address: OWNER, side: 'sell', hype: 0.25, block: 1320, time: 1320 }, active: null, action: null },
  );
  st = r.state;
  // RT1 still sells at its time, and says the bot had stopped.
  assert.equal(L.nextEventAt(st, { swaps, settings: S }), due);
  const sell = L.decide(st, ctx(due, 1, swaps));
  assert.deepEqual([sell.events, sell.action.step, sell.action.trigger.activationId, sell.action.trigger.afterStop], [[], 'quiet_sell', 'A1', true]);
  st = L.recordFill(sell.state, sell.action, fill(due + 1, { tokensRaw: 5n }));
  swaps.push(sw(due + 1, 0.99, { trader: BOT, side: 'sell', hype: 0.1 }));
  // Stopped: no round trip, and no activation until SIM_LOW_VOLUME_GAP_MIN after the sell that stopped it.
  assert.equal(L.nextEventAt(st, { swaps, settings: S }), 1620);
  assert.deepEqual(outcome(L.decide(st, ctx(1619, 0.99, swaps))), [[], null]);
  r = L.decide(st, ctx(1620, 0.99, swaps));
  assert.deepEqual([r.events[0].id, r.events[0].reason, r.events[0].outsideVolumeHype, r.action.id, r.action.trigger.activationId], ['A2', 'low_volume', 0.375, 'RT2', 'A2']);
  // An outside buy during RT2's hold stops it too.
  st = L.recordFill(r.state, r.action, fill(1621, { hypeRaw: r.action.hypeWei, tokensRaw: 6n }));
  swaps.push(sw(1621, 1, { trader: BOT, hype: 0.1 }), sw(1650, 1.02, { hype: 0.5 }));
  r = L.decide(st, ctx(1650, 1.02, swaps));
  assert.deepEqual([r.events[0].event, r.events[0].id, r.events[0].holding, r.events[0].stoppedBy.side, r.events[0].stoppedBy.hype], ['quiet_stop', 'A2', 'RT2', 'buy', 0.5]);
  // SIM_LOW_VOLUME_GAP_MIN 0: the activation lands in the block of the small outside swap, which does not stop it.
  const G = L.readSettings({ SIM_LOW_VOLUME_GAP_MIN: '0' });
  const gs = [sw(1000, 1, { hype: 0.125 })];
  r = L.decide(L.newState({ startAt: 0, bots: [BOT] }), ctx(1000, 1, gs, G));
  assert.deepEqual([r.events[0].reason, r.events[0].id, r.action.id], ['low_volume', 'A1', 'RT1']);
  st = L.recordFill(r.state, r.action, fill(1001, { tokensRaw: 9n }));
  const gdue = 1001 + r.action.holdSec;
  r = L.decide(st, ctx(1001, 1, gs, G));
  assert.deepEqual([r.events, r.state.active.id], [[], 'A1'], 'the swap in the activation block stops nothing');
  // A later small outside swap stops A1 and, the gap being 0, activates A2 in the same decision; RT1 still holds.
  gs.push(sw(1020, 1, { hype: 0.1 }));
  r = L.decide(st, ctx(1020, 1, gs, G));
  assert.deepEqual([r.events.map((e) => e.event + ':' + e.id), r.state.active.id, r.state.roundTrip.id, r.action], [['quiet_stop:A1', 'quiet_activate:A2'], 'A2', 'RT1', null]);
  // The swap in A2's own block (1020) does not stop A2; RT1 sells with its own activation id, after A1's stop.
  const gsell = L.decide(r.state, ctx(gdue, 1, gs, G));
  assert.deepEqual([gsell.events, gsell.state.active.id, gsell.action.step, gsell.action.trigger.activationId, gsell.action.trigger.afterStop], [[], 'A2', 'quiet_sell', 'A1', true]);
  // An unknown step is refused.
  assert.throws(() => L.recordFill(st, { step: 'quiet_other', id: 'RT1' }, fill(1)), /^Error: recordFill: unknown step quiet_other$/);
});

test('round-trip draws: from SIM_SEED and the id alone, inside the settings\' bounds, and not all alike', () => {
  assert.deepEqual(L.drawRoundTrip('a', 'RT1', S), L.drawRoundTrip('a', 'RT1', S));
  assert.notDeepEqual(L.drawRoundTrip('a', 'RT1', S), L.drawRoundTrip('b', 'RT1', S));
  const draws = Array.from({ length: 50 }, (_, i) => L.drawRoundTrip(S.seed, `RT${i + 1}`, S));
  for (const d of draws) {
    assert.ok(d.buyWei >= 50000000000000000n && d.buyWei <= 200000000000000000n, String(d.buyWei));
    assert.equal(d.buyWei % 1000000000000n, 0n);
    assert.ok(Number.isInteger(d.holdSec) && d.holdSec >= 60 && d.holdSec <= 180, String(d.holdSec));
  }
  assert.ok(new Set(draws.map((d) => d.buyWei)).size > 10);
  assert.ok(new Set(draws.map((d) => d.holdSec)).size > 10);
});

test('nothing happens before the sim\'s start; once the run closes nothing activates and no round trip starts, though one holding still sells', () => {
  const swaps = [sw(1000, 1)];
  let st = L.newState({ startAt: 5000, bots: [BOT] });
  // The last outside swap (1000) is more than SIM_QUIET_MIN old at the sim's start: the bot activates
  // ('quiet') the moment it may act, and not before.
  assert.equal(L.nextEventAt(st, { swaps, settings: S }), 5000);
  assert.deepEqual(outcome(L.decide(st, ctx(4999, 1, swaps))), [[], null]);
  const r = L.decide(st, ctx(5000, 1, swaps));
  assert.deepEqual([r.events[0].reason, r.events[0].quietSince, r.events[0].quietForMin, r.action.step], ['quiet', 1000, 4000 / 60, 'quiet_buy']);
  // A small outside swap 2 minutes before the start: low volume, SIM_LOW_VOLUME_GAP_MIN after that swap.
  const small = [sw(4880, 1, { hype: 0.25 })];
  assert.equal(L.nextEventAt(st, { swaps: small, settings: S }), 5180);
  const low = L.decide(st, ctx(5180, 1, small));
  assert.deepEqual([low.events[0].reason, low.events[0].quietSince, low.events[0].quietForMin], ['low_volume', 4880, 5]);
  st = L.recordFill(r.state, r.action, fill(5001, { tokensRaw: 7n }));
  st = L.closeRun(st, ctx(5010, 1, swaps)).state;
  const due = 5001 + r.action.holdSec;
  assert.equal(L.nextEventAt(st, { swaps, settings: S }), due);
  const sell = L.decide(st, ctx(due, 1, swaps)).action;
  assert.equal(sell.step, 'quiet_sell');
  st = L.recordFill(st, sell, fill(due + 1, { tokensRaw: 7n }));
  assert.equal(L.nextEventAt(st, { swaps, settings: S }), null);
  assert.deepEqual(outcome(L.decide(st, ctx(due + 3600, 1, swaps))), [[], null], 'still active, but no round trip once the run closes');
  // An outside swap stops it; closing, it does not activate again.
  swaps.push(sw(due + 100, 1, { hype: 0.5 }));
  const late = L.decide(st, ctx(due + 3600, 1, swaps));
  assert.deepEqual([late.events.map((e) => e.event), late.action], [['quiet_stop'], null]);
  assert.equal(L.nextEventAt(late.state, { swaps, settings: S }), null);
  assert.throws(() => L.recordFill(st, sell, fill(due + 2)), /^Error: recordFill: round trip RT1 is not open$/);
  // A round trip's buy is recorded only while its own activation is active.
  assert.throws(() => L.recordFill(L.newState({ startAt: 0, bots: [BOT] }), r.action, fill(5001)), /^Error: recordFill: round trip RT1 belongs to A1, which is not active$/);
});

// ---- Task 5: the dump-support ladder ----

// A pump to 3 in minute 2, then a dump at 300 (minute 5): the rolling high is 3.
const LEVEL = 3 * (1 - S.dumpTriggerPct / 100);
function openAt(price, settings = S) {
  const swaps = [sw(60, 1), sw(120, 3, { hype: 10 }), sw(300, price, { side: 'sell', hype: 10 })];
  const r = L.decide(L.newState({ startAt: 0, bots: [BOT] }), ctx(301, price, swaps, settings));
  return { r, swaps };
}
// The runner's part of a ladder buy: the bot's swap on the chain, and its fill recorded.
function ladderFill(r, swaps, time, price) {
  swaps.push(sw(time, price, { trader: BOT, hype: 0.097 }));
  return L.recordFill(r.state, r.action, fill(time, { hypeRaw: r.action.hypeWei, tokensRaw: 1000n }));
}

test('an episode opens when the price is SIM_DUMP_TRIGGER_PCT below the rolling high, not before, and buys SIM_LADDER_FIRST_HYPE at once', () => {
  const above = openAt(LEVEL * 1.001).r;
  assert.deepEqual([above.events, above.action], [[], null]);
  const { r } = openAt(LEVEL);
  const e = r.events[0];
  assert.deepEqual({ n: r.events.length, event: e.event, label: e.label, id: e.id, h24: e.h24, h24MinuteTime: e.h24MinuteTime }, { n: 1, event: 'episode_open', label: 'dump_support_ladder', id: 'E1', h24: 3, h24MinuteTime: 120 });
  assert.ok(Math.abs(e.drawdownPct - 35) < 1e-9);
  assert.deepEqual(
    { label: r.action.label, id: r.action.id, step: r.action.step, side: r.action.side, hypeWei: r.action.hypeWei, buyN: r.action.trigger.buyN },
    { label: 'dump_support_ladder', id: 'E1', step: 'ladder_buy_1', side: 'buy', hypeWei: 100000000000000000n, buyN: 1 },
  );
});

test('with no follower, the next ladder buy comes SIM_FOLLOW_WAIT_MIN after the last one, at SIM_LADDER_STEP_HYPE', () => {
  const S2 = L.readSettings({ SIM_LADDER_STEP_HYPE: '0.2' });
  const { r, swaps } = openAt(1.8, S2);
  let st = ladderFill(r, swaps, 302, 1.806);
  assert.equal(L.nextEventAt(st, { swaps, settings: S2 }), 602);
  assert.equal(L.decide(st, ctx(601, 1.806, swaps, S2)).action, null);
  const next = L.decide(st, ctx(602, 1.806, swaps, S2));
  assert.deepEqual(
    { step: next.action.step, hypeWei: next.action.hypeWei, waitedSec: next.action.trigger.waitedSec, spentHypeBefore: next.action.trigger.spentHypeBefore },
    { step: 'ladder_buy_2', hypeWei: 200000000000000000n, waitedSec: 300, spentHypeBefore: '0.1' },
  );
  st = ladderFill(next, swaps, 603, 1.81);
  assert.deepEqual([st.episode.buys, st.episode.spentWei], [2, 300000000000000000n]);
});

test('an outside buy of at least SIM_OUTSIDE_MIN_HYPE ends the episode \'followed\'; dust, outside sells and the bot\'s own buys do not; a new one needs the price back above the trigger level', () => {
  const { r, swaps } = openAt(1.8);
  const st = ladderFill(r, swaps, 302, 1.806);
  swaps.push(sw(400, 1.805, { hype: 0.01 }), sw(410, 1.79, { side: 'sell', hype: 1 }));
  let d = L.decide(st, ctx(420, 1.79, swaps));
  assert.deepEqual(d.events, []);
  assert.ok(d.state.episode);
  swaps.push(sw(500, 1.85, { hype: 0.5 }));
  d = L.decide(d.state, ctx(501, 1.85, swaps));
  const e = d.events[0];
  assert.deepEqual({ event: e.event, id: e.id, reason: e.reason, buys: e.buys, followerTx: e.followerTx }, { event: 'episode_end', id: 'E1', reason: 'followed', buys: 1, followerTx: swaps[swaps.length - 1].tx });
  assert.deepEqual([d.state.episode, d.state.armed, d.action], [null, false, null]);
  swaps.push(sw(900, 1.7, { side: 'sell' }));
  d = L.decide(d.state, ctx(901, 1.7, swaps));
  assert.deepEqual([d.events, d.action], [[], null]);
  swaps.push(sw(1000, 2.0, { hype: 3 }));
  d = L.decide(d.state, ctx(1001, 2.0, swaps));
  assert.equal(d.state.armed, true);
  swaps.push(sw(1100, 1.8, { side: 'sell', hype: 3 }));
  d = L.decide(d.state, ctx(1101, 1.8, swaps));
  assert.deepEqual([d.events[0].id, d.action.step], ['E2', 'ladder_buy_1']);
});

test('the price back above the trigger level ends it \'recovered\', the ladder\'s own buys included, and re-arms at once', () => {
  const { r, swaps } = openAt(LEVEL * 0.999);
  const st = ladderFill(r, swaps, 302, LEVEL * 1.002);
  const d = L.decide(st, ctx(303, LEVEL * 1.002, swaps));
  assert.deepEqual({ reason: d.events[0].reason, buys: d.events[0].buys, armed: d.state.armed }, { reason: 'recovered', buys: 1, armed: true });
  swaps.push(sw(400, 1.8, { side: 'sell', hype: 3 }));
  assert.equal(L.decide(d.state, ctx(401, 1.8, swaps)).events[0].id, 'E2');
});

test('the SIM_LADDER_MAX_BUYS-th buy ends the episode \'max_buys\' at once, on the decision right after it: no extra buy, no extra wait; the bot activates underneath, yet no round trip runs meanwhile', () => {
  const { r, swaps } = openAt(1.8);
  let st = ladderFill(r, swaps, 302, 1.8);
  let t = 302;
  for (let n = 2; n <= 10; n += 1) {
    assert.equal(L.decide(st, ctx(t + 150, 1.8, swaps)).action, null, 'no round trip during the episode, active or not');
    t += 300;
    const d = L.decide(st, ctx(t, 1.8, swaps));
    assert.equal(d.action.step, `ladder_buy_${n}`);
    t += 1;
    st = ladderFill(d, swaps, t, 1.8);
  }
  assert.deepEqual([st.episode.buys, st.episode.spentWei], [10, 1000000000000000000n]);
  // SIM_QUIET_MIN after the dump (300), at the next decision (903), the bot activated under the episode.
  assert.deepEqual([st.active.id, st.active.reason, st.active.at], ['A1', 'quiet', 903]);
  const end = L.decide(st, ctx(t, 1.8, swaps));
  assert.deepEqual(
    { reason: end.events[0].reason, buys: end.events[0].buys, spentWei: end.events[0].spentWei, now: end.events[0].now },
    { reason: 'max_buys', buys: 10, spentWei: 1000000000000000000n, now: t },
  );
  // Once the episode is over, the active bot's first round trip starts at once.
  assert.deepEqual([end.action.label, end.action.step, end.action.trigger.activationId], ['quiet_round_trip', 'quiet_buy', 'A1']);
  // End precedence: the stop, and the cap over the budget, are named before max_buys.
  const reach = (settings, n) => {
    const o = openAt(1.8, settings);
    let s2 = ladderFill(o.r, o.swaps, 302, 1.8);
    let u = 302;
    for (let k = 2; k <= n; k += 1) {
      u += 300;
      const d = L.decide(s2, ctx(u, 1.8, o.swaps, settings));
      u += 1;
      s2 = ladderFill(d, o.swaps, u, 1.8);
    }
    return { s2, u, swaps: o.swaps };
  };
  const SP = L.readSettings({ SIM_LADDER_STOP_BELOW_PCT: '50' });
  const stopped = reach(SP, 10);
  assert.equal(stopped.s2.episode.buys, 10);
  stopped.swaps.push(sw(stopped.u + 10, 1.4, { side: 'sell', hype: 2 }));
  assert.equal(L.decide(stopped.s2, ctx(stopped.u + 11, 1.4, stopped.swaps, SP)).events.find((e) => e.event === 'episode_end').reason, 'stop_below', 'the 10th buy, then a fall past the stop: stop_below, not max_buys');
  const SB = L.readSettings({ SIM_LADDER_MAX_BUYS: '2', SIM_LADDER_MAX_HYPE: '0.25' });
  const capped = reach(SB, 2);
  assert.equal(L.decide(capped.s2, ctx(capped.u, 1.8, capped.swaps, SB)).events[0].reason, 'max_buys', 'the cap and the budget both reached: max_buys');
});

test('the ladder never spends past SIM_LADDER_MAX_HYPE: right after the buy that leaves too little for the next full one, it ends \'budget\', with no cut-down buy', () => {
  const S45 = L.readSettings({ SIM_LADDER_MAX_HYPE: '0.45' });
  const { r, swaps } = openAt(1.8, S45);
  let st = ladderFill(r, swaps, 302, 1.8);
  let t = 302;
  for (let n = 2; n <= 4; n += 1) {
    assert.equal(L.decide(st, ctx(t + 150, 1.8, swaps, S45)).events.length, 0, 'still inside the budget');
    t += 300;
    const d = L.decide(st, ctx(t, 1.8, swaps, S45));
    assert.deepEqual({ step: d.action.step, hypeWei: d.action.hypeWei }, { step: `ladder_buy_${n}`, hypeWei: 100000000000000000n });
    t += 1;
    st = ladderFill(d, swaps, t, 1.8);
  }
  assert.equal(st.episode.spentWei, 400000000000000000n);
  const end = L.decide(st, ctx(t, 1.8, swaps, S45));
  assert.deepEqual({ reason: end.events[0].reason, buys: end.events[0].buys, spentWei: end.events[0].spentWei }, { reason: 'budget', buys: 4, spentWei: 400000000000000000n });
  assert.equal(end.state.episode, null);
  assert.equal(end.action.label, 'quiet_round_trip', 'no 0.05 HYPE ladder buy');
});

test('the deepest-drop stop is off by default; with SIM_LADDER_STOP_BELOW_PCT=50 a fall to 50% below the high ends it \'stop_below\'', () => {
  for (const [settings, reason] of [[S, null], [L.readSettings({ SIM_LADDER_STOP_BELOW_PCT: '50' }), 'stop_below']]) {
    const { r, swaps } = openAt(1.8, settings);
    const st = ladderFill(r, swaps, 302, 1.8);
    swaps.push(sw(400, 1.5, { side: 'sell', hype: 2 }));
    const d = L.decide(st, ctx(401, 1.5, swaps, settings));
    assert.equal(d.events.length ? d.events[0].reason : null, reason);
  }
});

test('a dump at or past the deepest-drop stop opens nothing and buys nothing; the ladder stays armed, and a bounce back into the band opens an episode', () => {
  const S50 = L.readSettings({ SIM_LADDER_STOP_BELOW_PCT: '50' });
  const { r, swaps } = openAt(3 * 0.4, S50);
  assert.deepEqual([r.events, r.action, r.state.episode, r.state.armed], [[], null, null, true], '60% below the high: past the stop');
  swaps.push(sw(400, 3 * 0.55, { hype: 0.5 }));
  const d = L.decide(r.state, ctx(401, 3 * 0.55, swaps, S50));
  assert.deepEqual([d.events[0].event, d.events[0].id, d.action.step], ['episode_open', 'E1', 'ladder_buy_1']);
  assert.ok(Math.abs(d.events[0].drawdownPct - 45) < 1e-9);
  assert.equal(d.action.trigger.stopBelowPct, 50);
});

test('an outside buy that also lifts the price over the trigger level ends the episode \'followed\', not \'recovered\'', () => {
  const { r, swaps } = openAt(LEVEL * 0.999);
  const st = ladderFill(r, swaps, 302, LEVEL);
  swaps.push(sw(400, LEVEL * 1.05, { hype: 2 }));
  assert.equal(L.decide(st, ctx(401, LEVEL * 1.05, swaps)).events[0].reason, 'followed');
});

test('the high is the highest close within SIM_DUMP_WINDOW_H: a close that left the window no longer counts', () => {
  const swaps = [sw(60, 1), sw(120, 3, { hype: 10 }), sw(180, 2, { side: 'sell', hype: 5 }), sw(3900, 1.25, { side: 'sell', hype: 3 })];
  const st = L.newState({ startAt: 0, bots: [BOT] });
  const day = L.decide(st, ctx(3901, 1.25, swaps)).events[0];
  const hour = L.decide(st, ctx(3901, 1.25, swaps, L.readSettings({ SIM_DUMP_WINDOW_H: '1' }))).events[0];
  assert.deepEqual([day.h24, hour.h24], [3, 2]);
  assert.ok(Math.abs(hour.drawdownPct - 37.5) < 1e-9);
});

test('a dump during a round trip\'s hold stops the bot and opens an episode; the sell, due during the episode, waits for its end, then goes at once, saying why it waited, however the episode ends', () => {
  // Driven on the runner's schedule: decide after each fill, at nextEventAt, and after each scenario step.
  const setup = (settings = S) => {
    const swaps = [sw(60, 1), sw(120, 3, { hype: 10 })];
    const quiet = L.decide(L.newState({ startAt: 0, bots: [BOT] }), ctx(720, 3, swaps, settings));
    const buy = quiet.action;
    assert.deepEqual([quiet.events[0].reason, buy.step], ['quiet', 'quiet_buy']);
    let st = L.recordFill(quiet.state, buy, fill(721, { hypeRaw: buy.hypeWei, tokensRaw: 99n }));
    swaps.push(sw(721, 3.01, { trader: BOT, hype: 0.1 }), sw(780, 1.8, { side: 'sell', hype: 10 }));
    const open = L.decide(st, ctx(781, 1.8, swaps, settings));
    // The dump is an outside swap: the switch's stop comes first, during RT1's hold, then E1 opens.
    assert.deepEqual(open.events.map((e) => [e.event, e.id]), [['quiet_stop', 'A1'], ['episode_open', 'E1']]);
    assert.equal(open.events[0].holding, 'RT1');
    assert.equal(open.action.step, 'ladder_buy_1');
    st = ladderFill(open, swaps, 782, 1.806);
    const dueAt = 721 + buy.holdSec;
    assert.ok(dueAt > 782 && dueAt < 1000, 'the sell falls due inside the first ladder gap');
    const after = L.decide(st, ctx(782, 1.806, swaps, settings));
    assert.equal(after.action, null);
    return { swaps, st: after.state };
  };
  const sellOf = (r) => ({ step: r.action.step, id: r.action.id, tokensRaw: r.action.tokensRaw, deferredBy: r.action.trigger.deferredBy, afterStop: r.action.trigger.afterStop });
  const SOLD = { step: 'quiet_sell', id: 'RT1', tokensRaw: 99n, deferredBy: 'E1', afterStop: true };
  // A follower lands in the first ladder gap: no decision falls between the sell's due time and the end.
  {
    const { swaps, st } = setup();
    assert.equal(L.nextEventAt(st, { swaps, settings: S }), 782 + 300);
    swaps.push(sw(1000, 1.85, { hype: 0.5 }));
    const ended = L.decide(st, ctx(1001, 1.85, swaps));
    assert.equal(ended.events[0].reason, 'followed');
    assert.deepEqual(sellOf(ended), SOLD);
  }
  // SIM_LADDER_MAX_BUYS 2: the second buy is a ladder action, taken while the sell is due; the next decision ends the episode.
  {
    const S2 = L.readSettings({ SIM_LADDER_MAX_BUYS: '2' });
    const { swaps, st } = setup(S2);
    const second = L.decide(st, ctx(782 + 300, 1.806, swaps, S2));
    assert.equal(second.action.step, 'ladder_buy_2');
    assert.equal(second.state.roundTrip.deferredBy, 'E1');
    const st2 = ladderFill(second, swaps, 1083, 1.806);
    const ended = L.decide(st2, ctx(1083, 1.806, swaps, S2));
    assert.equal(ended.events[0].reason, 'max_buys');
    assert.deepEqual(sellOf(ended), SOLD);
  }
  // The run ends during the episode, after the sell fell due.
  {
    const { swaps, st } = setup();
    const c = L.closeRun(st, ctx(1000, 1.806, swaps));
    assert.equal(c.events[0].reason, 'run_end');
    assert.equal(c.state.roundTrip.deferredBy, 'E1');
    assert.deepEqual(sellOf(L.decide(c.state, ctx(1000, 1.806, swaps))), SOLD);
  }
});

test('the run\'s end closes an open episode \'run_end\', and nothing opens after it', () => {
  const { r, swaps } = openAt(1.8);
  const st = ladderFill(r, swaps, 302, 1.8);
  const c = L.closeRun(st, ctx(400, 1.8, swaps));
  assert.deepEqual({ event: c.events[0].event, reason: c.events[0].reason, buys: c.events[0].buys }, { event: 'episode_end', reason: 'run_end', buys: 1 });
  assert.equal(c.state.episode, null);
  // The price climbs back over the level (re-arming the ladder, which ignores closing), then falls under it
  // again: only the closing run keeps the ladder from opening.
  swaps.push(sw(500, 2.5, { hype: 5 }));
  const up = L.decide(c.state, ctx(501, 2.5, swaps));
  assert.deepEqual([up.state.armed, up.state.closing, up.events, up.action], [true, true, [], null]);
  swaps.push(sw(600, 1.5, { side: 'sell', hype: 8 }));
  assert.deepEqual(outcome(L.decide(up.state, ctx(601, 1.5, swaps))), [[], null]);
  assert.equal(L.nextEventAt(c.state, { swaps, settings: S }), null);
  assert.throws(() => L.recordFill(c.state, r.action, fill(700)), /^Error: recordFill: ladder episode E1 is not open$/);
});

// ---- Task 6: sizing a dump or a recovery ----

const Q96 = 2n ** 96n;

test('tokensToSell: L x (sqrtP_target - sqrtP_now), exact inside one range', () => {
  // P = 1 token per HYPE (mid 1); a mid of 0.64 is sqrtP 1.25: a quarter of L in tokens.
  assert.equal(L.tokensToSell({ sqrtPriceX96: Q96, liquidity: 10n ** 20n, mid: 1, targetMid: 0.64 }), 25000000000000000000n);
  assert.throws(() => L.tokensToSell({ sqrtPriceX96: Q96, liquidity: 1n, mid: 1, targetMid: 1.2 }), /^Error: tokensToSell: the target mid must be above 0 and below the mid \(1\), got 1.2$/);
});

test('hypeToBuy: the pool side L x (1/sqrtP_target - 1/sqrtP_now), grossed up for the buy fee and rounded up', () => {
  // A mid of 1.5625 is sqrtP 0.8: a quarter of L reaches the pool; at 3% the payment is that / 0.97.
  assert.equal(L.hypeToBuy({ sqrtPriceX96: Q96, liquidity: 10n ** 20n, mid: 1, targetMid: 1.5625, feePips: 0 }), 25000000000000000000n);
  assert.equal(L.hypeToBuy({ sqrtPriceX96: Q96, liquidity: 10n ** 20n, mid: 1, targetMid: 1.5625, feePips: 30000 }), 25773195876288659794n);
  assert.throws(() => L.hypeToBuy({ sqrtPriceX96: Q96, liquidity: 1n, mid: 1, targetMid: 0.9, feePips: 0 }), /^Error: hypeToBuy: the target mid must be above the mid \(1\), got 0.9$/);
  assert.throws(() => L.hypeToBuy({ sqrtPriceX96: Q96, liquidity: 1n, mid: 1, targetMid: 2, feePips: 1000000 }), /^Error: hypeToBuy: feePips must be a whole number from 0 to 999999, got 1000000$/);
});

test('sizing both ways: a sell from sqrtP 3 to 4 is L tokens, a buy back from 4 to 3 is L / 12 HYPE (fee 0), to 1e-11', () => {
  const L0 = 123456789000000000000n;
  const near = (x, want) => (x > want ? x - want : want - x) * 10n ** 11n <= want;
  const tokens = L.tokensToSell({ sqrtPriceX96: 3n * Q96, liquidity: L0, mid: 1 / 9, targetMid: 1 / 16 });
  assert.ok(near(tokens, L0), String(tokens));
  const hype = L.hypeToBuy({ sqrtPriceX96: 4n * Q96, liquidity: L0, mid: 1 / 16, targetMid: 1 / 9, feePips: 0 });
  assert.ok(near(hype, L0 / 12n), String(hype));
});
