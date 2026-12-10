# Ladder Backtest Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A read-only command-line backtest that replays the owner's Module A dip-buy ladder (exactly as the support sim runs it) over the real swaps of two Montra tokens on Elysium (chain 99901) and writes a JSON, a CSV and a PHT-timed PDF report.

**Architecture:** Everything lives under `scripts/backtest/`. Four pure modules (`settings.js`, `window.js`, `replay.js`, `pht.js`) hold the logic. The reading modules (`chain.js`, `history.js`, `launches.js`) reach the chain only through a paced, allowlisted, Elysium-only JSON-RPC client built on `src/learn/rpc.js`. Two CLIs (`pick.js`, `run.js`) tie them together, and `report.js` builds the report and prints the PDF with headless Chrome or Edge. The ladder itself is `scripts/fork-sim/supportLogic.js`'s `viewOf` and `ladderStep`, exported unchanged.

**Tech Stack:** Node.js 22+ (CommonJS), `node:test` and `node:assert/strict`, ethers v6 (already a dependency), ELYMM's own `src/` modules (`src/learn/rpc.js`, `src/montra/abi.js`, `src/montra/call.js`, `src/montra/registry.js`, `src/market/ingest.js`, `src/market/price.js`, `src/learn/replay/impact.js`, `src/learn/replay/market.js`, `src/redact.js`, `src/config.js`), headless Chrome or Edge for the PDF.

**Spec:** `docs/superpowers/specs/2026-12-10-ladder-backtest-design.md`. Worktree `D:/projects/EYLMM/.worktrees/feat-ladder-backtest`, branch `feat/ladder-backtest`.

## Global Constraints

The spec's hard lines, verbatim:

- **Read-only.** The backtest never signs or sends a transaction, and it holds no key. Its RPC client
  allows only `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_getLogs`, `eth_call` and
  `eth_getTransactionByHash`. Any other method is refused before a request is made. It also refuses to
  run unless the chain id is 99901.
- **Isolation.** The code lives under `scripts/backtest/`. Nothing in `src/` or any entry point loads
  it, and the existing isolation test covers that. The backtest may load `src/` modules and
  `scripts/fork-sim/supportLogic.js` (pure).
- **No network in `npm test`.** The tests feed made-up swaps. The real run is a manual command.
- **Never print an RPC URL whole.** Print the scheme and host only.
- **The same ladder as the sim.** Reuse `supportLogic.js`'s `viewOf` and `ladderStep`, exported
  unchanged, with the sim's state from `newState`. The fork-sim's tests must still pass.
- **Every number is a setting with the owner's default:**

  | Setting | Default |
  | --- | --- |
  | `BT_DUMP_TRIGGER_PCT` | 35 |
  | `BT_DUMP_WINDOW_H` | 24 |
  | `BT_LADDER_FIRST_HYPE` | 0.1 |
  | `BT_LADDER_STEP_HYPE` | 0.1 |
  | `BT_FOLLOW_WAIT_MIN` | 5 |
  | `BT_LADDER_MAX_BUYS` | 10 |
  | `BT_LADDER_MAX_HYPE` | 2 |
  | `BT_LADDER_STOP_BELOW_PCT` | 0 (off) |
  | `BT_OUTSIDE_MIN_HYPE` | 0.015 |
  | `BT_WINDOW_H` | 48 |
  | `BT_LOOKBACK_DAYS` | 30 |
  | `BT_MIN_SWAPS` | 100 |

  The ladder settings map one to one onto the sim's `SIM_*` settings and pass through its
  `readSettings`, so they are checked by the same rules.

The spec's limits, stated in every report, verbatim:

- The replay can't know how real traders would have reacted to the bot's buys.
- The bot's own price push is not carried into later trades (it is shown per buy).
- Market cap is in HYPE (no USD price source is read).

For every task:

- Transcribe the code in this plan exactly. It was assembled and run in a scratch copy of this branch: each task's tests failed as stated before its code existed and passed after. Do not "improve" it, rename anything or reorder exports: later tasks depend on the exact names.
- Every test is a `node:test` file under `test/`. No test touches the network, Mongo, or any file outside a temporary directory it makes and removes. `npm test` preloads `test/helpers/noNetwork.js`, so a stray request fails at once.
- The pure modules (`scripts/backtest/settings.js`, `window.js`, `replay.js`, `pht.js`) read no file, open no network, start no process and never call `Date.now()`. `test/backtestPurity.test.js` enforces what they load and that their code names no network, file write or process call. Only `chain.js`, the readers in `history.js` and `launches.js` (through `chain.js`'s client), `pick.js`, `report.js`'s writer and printer, and `run.js` touch the network, files or processes.
- Run one task's tests with `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js <files>`, and the whole suite with `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Both from the worktree root. The suite has 1902 tests before Task 1.
- After writing a file, check it has no raw control bytes (some editors turn `\0`-style escapes into real ones): `grep -nP '[\x00-\x08\x0b\x0c\x0e-\x1f]' <file>` prints nothing.
- Commit at the end of each task with the message given. Every message ends with the line `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Commit only the files the task names.
- Nothing in `src/`, `agent.js`, `server.js`, `learner.js`, `ecosystem.config.js`, `scripts/check.js`, `deploy/` or the package scripts may load or name the backtest. `test/forkSimIsolation.test.js` enforces this from Task 1 on.
- Never send a transaction, never read or print `.env`, keys or secrets, and never print an RPC URL whole. The real runs (`pick.js`, `run.js`) are manual and are not part of any task.

---

## File structure

| File | Task | Responsibility |
| --- | --- | --- |
| `scripts/fork-sim/supportLogic.js` | 1 | Modify: export `viewOf` and `ladderStep` (unchanged). |
| `scripts/backtest/settings.js` | 1 | Pure. The twelve `BT_*` settings, the ladder's nine through the sim's `readSettings`. |
| `scripts/backtest/chain.js` | 2 | Read-only client: method allowlist, chain id 99901, pacing, batched block times, coarse block-to-time lookup. |
| `scripts/backtest/history.js` | 3 | One pool's `Swap` logs decoded as `src/market/ingest.js` does; exact times and hook fees over the replayed span. |
| `scripts/backtest/window.js` | 4 | Pure. The deepest fall, the anchor, the 48 h window and its warm-up. |
| `scripts/backtest/replay.js` | 5 | Pure. The sim's ladder walked over real swaps, each buy priced with `impact.js`. |
| `scripts/backtest/pht.js` | 6 | Pure. Philippine time on a 12-hour clock, a folder stamp, UTC ISO. |
| `scripts/backtest/launches.js` | 6 | `TokenLaunched` lookups by pool id and by token, token reads, the replay target. |
| `scripts/backtest/pick.js` | 6 | CLI. The low-cap and high-cap picks, `out/pick.json`. |
| `scripts/backtest/.gitignore` | 6 | Ignores `out/`. |
| `scripts/backtest/report.js` | 7 | The CSV, the chart, the HTML, the browser lookup, the PDF print, the output folder. |
| `scripts/backtest/run.js` | 7 | CLI. One backtest from `--token` or `--pick`. |
| `scripts/backtest/README.md` | 8 | How to run it, the settings, the outputs, the limits, the read-only rules, the measured chain. |
| `test/helpers/backtestChain.js` | 3 | Stub chain client over in-memory logs, blocks and contract answers, keeping Montra's log limits. |
| `test/backtestSettings.test.js` | 1 | 4 tests. |
| `test/backtestPurity.test.js` | 1, 4, 5, 6 | 2 tests; each pure module joins its list. |
| `test/forkSimIsolation.test.js` | 1 | Modify: names the backtest; 1 new test. |
| `test/backtestChain.test.js` | 2 | 6 tests. |
| `test/backtestHistory.test.js` | 3 | 4 tests. |
| `test/backtestWindow.test.js` | 4 | 8 tests. |
| `test/backtestReplay.test.js` | 5 | 8 tests. |
| `test/backtestPht.test.js` | 6 | 3 tests. |
| `test/backtestPick.test.js` | 6 | 7 tests. |
| `test/backtestReport.test.js` | 7 | 7 tests. |
| `test/backtestRun.test.js` | 7 | 3 tests. |
| `test/backtestDocs.test.js` | 8 | 2 tests. |

Suite totals, measured in the scratch copy: before Task 1 1902, after Task 1 1909, after Task 2 1915, after Task 3 1919, after Task 4 1927, after Task 5 1935, after Task 6 1945, after Task 7 1955, after Task 8 1957.

## Facts this plan rests on (measured on Elysium, 2026-12-10, read-only)

- Chain id 99901. Head 21,581,234 at 2026-12-10T10:36:51Z; block 1 at 2026-10-19T12:00:00Z.
- About 32,077 blocks an hour over the last 100,000 blocks (about 8.9 a second); the lifetime average is about 4.8 a second, so the rate has changed. Block times are read, never assumed: the coarse lookup samples a block every 1,000,000 (`TIMELINE_STEP`) and interpolates.
- Logs carry `blockTimestamp`.
- `eth_getLogs` answers 10,000 blocks a query (`MAX_BLOCKS` in `src/learn/rpc.js`), or 100,000 when the query names a contract and an indexed topic (`MAX_BLOCKS_INDEXED`). Past the limit the node answers -32005 with no data, which `isBusyAnswer` treats as busy, so `scanLogs` halves the range.
- A log filter may list at most 100 addresses and topics (error -32602, measured with an OR-list of 134 pool ids), so launches are looked up 90 pool ids a query (`IDS_PER_QUERY`).
- A `TokenLaunched` query with topic0 only over 100,000 blocks is refused; by a pool-id OR-list over 100,000 blocks it is answered.
- A Montra swap's transaction carries the hook's `FeeAccrued` before the `Swap`. A pool whose swaps have no `FeeAccrued` is not Montra's.
- In the last 10,000 blocks: 57 `TokenLaunched` (55 HYPE-quoted). In the last 5,000 blocks: 497 swaps across 134 pools.

## Spec readings this plan takes

- **Decisions per block.** The spec says "decide after each swap". The replay decides after each block of swaps, because a block is read whole and its swaps share one second.
- **The bot list.** The spec says "the bot list empty". The replay passes `['backtest-bot']`, a trader id no real swap has: every real swap is still outside, and the bot's own buys (which join its view's swaps, as the sim's do) can never count as followers.
- **The swap's fee.** The spec's one `fee` field is two: `feePips` (the hook's fee, from the paired `FeeAccrued`) and `lpFeePips` (the `Swap` event's own fee). `impact.js` needs both.
- **Coarse times.** The window is found on each log's own `blockTimestamp`. The interpolated lookup fills in only where a log lacks one, and the replayed span (warm-up and window, an hour either side) is made exact.
- **The warm-up and the first 24 h.** The warm-up is `BT_DUMP_WINDOW_H` hours, and the deepest fall is searched only from `BT_DUMP_WINDOW_H` after the first swap, so every candidate has a full rolling high. A history too short for warm-up plus window is refused, never shortened.
- **The pick.** It finds launches by pool-id OR-list (newest first, stopping once all are found) rather than reading every `TokenLaunched` since genesis (about 2,158 queries). The cap uses the pool's newest swap's `sqrtPriceX96`.
- **Fixed, not settings:** the 12 h lead (`LEAD_H`), the pick's 48 h counting window, the report's 1 h lead before each run, the pace of 10 calls a second and 50 a batch.
- **Re-arming.** The ladder is evaluated only at decision points, so a re-arm by time passing between swaps waits for the next swap or due time.

---

### Task 1: Settings, the sim's ladder exported, and the purity and isolation guards

**Files:**
- Modify: `scripts/fork-sim/supportLogic.js` (its `module.exports`, at the end of the file)
- Modify: `test/forkSimIsolation.test.js`
- Create: `scripts/backtest/settings.js`
- Create: `test/backtestSettings.test.js`, `test/backtestPurity.test.js`

**Interfaces:**
- Consumes: `supportLogic.js`'s `SETTINGS` (rows `[SIM_NAME, key, default, kind]`), `readSettings(env)` → frozen settings object, `decide`, `newState`, and its internal `viewOf(ctx)` and `ladderStep(state, view, ctx)`.
- Produces:
  - `supportLogic.js` also exports `viewOf` and `ladderStep`, unchanged.
  - `settings.js` exports `{ SETTINGS, LADDER, LEAD_H, readBacktestSettings, settingsTable }`:
    - `LEAD_H = 12`.
    - `LADDER`: frozen `[BT_NAME, SIM_NAME]` pairs for the nine ladder settings.
    - `SETTINGS`: frozen `[BT_NAME, default]` rows for all twelve, in the spec's order.
    - `readBacktestSettings(env = {})` → frozen `{ ladder, windowH, lookbackDays, minSwaps }`, where `ladder` is the sim's `readSettings` result (keys `dumpTriggerPct`, `dumpWindowH`, `ladderFirstHype`, `ladderStepHype`, `followWaitMin`, `ladderMaxBuys`, `ladderMaxHype`, `ladderStopBelowPct`, `outsideMinHype`, and the sim's others at their defaults). Throws `Error` naming the `BT_*` setting.
    - `settingsTable(settings)` → `{ BT_DUMP_TRIGGER_PCT: 35, ... }` for all twelve.
  - `test/backtestPurity.test.js` holds `const PURE = [...]`, which Tasks 4, 5 and 6 extend.

- [ ] **Step 1: Write the failing tests**

Create `test/backtestSettings.test.js`:

```js
'use strict';
// The backtest's settings (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, "Hard lines"):
// the owner's twelve numbers, the ladder's nine passed through the support sim's readSettings.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');
const S = require('../scripts/backtest/settings');

// The spec's table, verbatim (0 is "0 (off)" there).
const TABLE = {
  BT_DUMP_TRIGGER_PCT: 35, BT_DUMP_WINDOW_H: 24, BT_LADDER_FIRST_HYPE: 0.1, BT_LADDER_STEP_HYPE: 0.1, BT_FOLLOW_WAIT_MIN: 5,
  BT_LADDER_MAX_BUYS: 10, BT_LADDER_MAX_HYPE: 2, BT_LADDER_STOP_BELOW_PCT: 0, BT_OUTSIDE_MIN_HYPE: 0.015,
  BT_WINDOW_H: 48, BT_LOOKBACK_DAYS: 30, BT_MIN_SWAPS: 100,
};

test('settings: the defaults are the owner\'s table, in its order, frozen two levels deep', () => {
  assert.deepEqual(S.SETTINGS.map(([name]) => name), Object.keys(TABLE));
  assert.deepEqual(Object.fromEntries(S.SETTINGS), TABLE);
  assert.ok(Object.isFrozen(S.SETTINGS) && S.SETTINGS.every((t) => Object.isFrozen(t)));
  const s = S.readBacktestSettings({});
  assert.ok(Object.isFrozen(s) && Object.isFrozen(s.ladder));
  assert.deepEqual(S.settingsTable(s), TABLE);
  assert.deepEqual({ ...s.ladder }, { ...L.readSettings({}) });
  assert.equal(s.windowH, 48);
  assert.equal(s.lookbackDays, 30);
  assert.equal(s.minSwaps, 100);
});

test('settings: each ladder setting sets its SIM_* twin, through readSettings; SIM_* in the environment is ignored', () => {
  const s = S.readBacktestSettings({
    BT_DUMP_TRIGGER_PCT: '40', BT_DUMP_WINDOW_H: '12', BT_LADDER_FIRST_HYPE: '0.2', BT_LADDER_STEP_HYPE: '0.3', BT_FOLLOW_WAIT_MIN: '7',
    BT_LADDER_MAX_BUYS: '4', BT_LADDER_MAX_HYPE: '1.5', BT_LADDER_STOP_BELOW_PCT: '80', BT_OUTSIDE_MIN_HYPE: '0.05',
    BT_WINDOW_H: '36', BT_LOOKBACK_DAYS: '14', BT_MIN_SWAPS: '50',
    SIM_DUMP_TRIGGER_PCT: '50', PATH: '/usr/bin',
  });
  assert.deepEqual(
    { ...s.ladder },
    { ...L.readSettings({}), dumpTriggerPct: 40, dumpWindowH: 12, ladderFirstHype: 0.2, ladderStepHype: 0.3, followWaitMin: 7, ladderMaxBuys: 4, ladderMaxHype: 1.5, ladderStopBelowPct: 80, outsideMinHype: 0.05 },
  );
  assert.equal(s.windowH, 36);
  assert.equal(s.lookbackDays, 14);
  assert.equal(s.minSwaps, 50);
  // Numbers are taken as they are; blank means the default.
  assert.equal(S.readBacktestSettings({ BT_WINDOW_H: 24.5, BT_DUMP_TRIGGER_PCT: ' ' }).windowH, 24.5);
  assert.equal(S.readBacktestSettings({ BT_DUMP_TRIGGER_PCT: '' }).ladder.dumpTriggerPct, 35);
});

test('settings: a refusal names the BT_* setting, never its SIM_* twin', () => {
  for (const [env, re] of [
    [{ BT_NOPE: '1' }, /^BT_NOPE: not a backtest setting$/],
    [{ BT_DUMP_TRIGGER_PCT: '100' }, /^BT_DUMP_TRIGGER_PCT: must be above 0 and below 100, got 100$/],
    [{ BT_LADDER_MAX_HYPE: '0.05' }, /^BT_LADDER_MAX_HYPE: must be at least BT_LADDER_FIRST_HYPE \(0\.1\), got 0\.05$/],
    [{ BT_LADDER_MAX_BUYS: '1.5' }, /^BT_LADDER_MAX_BUYS: must be a whole number, got 1\.5$/],
    [{ BT_LADDER_STOP_BELOW_PCT: '20' }, /^BT_LADDER_STOP_BELOW_PCT: must be 0 \(off\), or above BT_DUMP_TRIGGER_PCT \(35\) and below 100, got 20$/],
    [{ BT_FOLLOW_WAIT_MIN: '0x10' }, /^BT_FOLLOW_WAIT_MIN: not a number: "0x10"$/],
    [{ BT_WINDOW_H: '12' }, /^BT_WINDOW_H: must be above 12 \(the window starts 12 h before the anchor\), got 12$/],
    [{ BT_WINDOW_H: '1e2' }, /^BT_WINDOW_H: not a number: "1e2"$/],
    [{ BT_LOOKBACK_DAYS: '0' }, /^BT_LOOKBACK_DAYS: must be above 0, got 0$/],
    [{ BT_MIN_SWAPS: '0' }, /^BT_MIN_SWAPS: must be at least 1, got 0$/],
    [{ BT_MIN_SWAPS: '2.5' }, /^BT_MIN_SWAPS: must be a whole number, got 2\.5$/],
  ]) {
    assert.throws(() => S.readBacktestSettings(env), (err) => re.test(err.message) && !/SIM_/.test(err.message), JSON.stringify(env));
  }
});

test('the support sim exports viewOf and ladderStep, and they are the ladder decide() runs', () => {
  assert.equal(typeof L.viewOf, 'function');
  assert.equal(typeof L.ladderStep, 'function');
  const settings = L.readSettings({});
  const swaps = [
    { block: 1, time: 0, price: 1, trader: '0xaa', side: 'buy', poolQuoteHype: 1, tx: '0x01' },
    { block: 2, time: 120, price: 0.6, trader: '0xbb', side: 'sell', poolQuoteHype: 1, tx: '0x02' },
  ];
  const view = L.viewOf({ now: 120, block: 2, price: 0.6, swaps, settings });
  assert.equal(view.h24, 1);
  assert.equal(view.h24Tx, '0x01');
  assert.ok(Math.abs(view.drawdownPct - 40) < 1e-9);
  const state = L.newState({ startAt: 0, bots: ['bot'] });
  const step = L.ladderStep(state, view, { swaps, settings });
  assert.deepEqual(step.events.map((e) => e.event), ['episode_open']);
  assert.equal(step.action.step, 'ladder_buy_1');
  assert.equal(step.action.hypeWei, L.toWei(0.1));
  // decide() makes the same decision: the ladder goes before the round trips.
  const d = L.decide(state, { now: 120, block: 2, price: 0.6, swaps, settings });
  assert.deepEqual(d.action, step.action);
});
```

Create `test/backtestPurity.test.js` (Tasks 4, 5 and 6 each add one path to `PURE`):

```js
'use strict';
// The backtest's pure modules (spec "Parts": the window finder and the replay are pure, and so are the
// settings and the PHT clock) open no network, no file and no process. What they may load is a list:
// each other, the support sim's supportLogic.js, ELYMM's own src/ modules (loading is not opening; the
// source scan below keeps the pure modules from calling a network), and packages. The backtest's
// reading and writing modules (chain.js, history.js, launches.js, pick.js, report.js, run.js) and any
// other file under scripts/ fail here.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const PURE = ['scripts/backtest/settings.js'];
const ALLOWED_SCRIPTS = ['scripts/fork-sim/supportLogic.js'];
// What a pure module (or what it loads) may require of Node itself: never a network-capable built-in.
// src/learn/random.js (through supportLogic.js) needs crypto.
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
const NETWORK = /\b(fetch|WebSocket|XMLHttpRequest|EventSource|createRequire|spawn|spawnSync|execSync|execFile|writeFileSync|writeFile|mkdirSync)\b|Provider\b|FetchRequest|process\.binding|\bimport\s*\(/;
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

test('the backtest\'s pure modules load nothing but each other, supportLogic.js, src/ and packages, and name no network, file write or process', () => {
  const { loaded, builtins } = loadIn(PURE.map((p) => `./${p}`));
  for (const p of PURE) assert.ok(loaded.includes(p), `${p} was loaded`);
  const project = loaded.filter((p) => !/(^|\/)node_modules\//.test(p));
  assert.deepEqual(project.filter((p) => !PURE.includes(p) && !ALLOWED_SCRIPTS.includes(p) && !p.startsWith('src/')), []);
  assert.deepEqual(builtins.filter((b) => !ALLOWED_BUILTINS.includes(b)), [], 'a pure module (or what it loads) required a built-in off the list');
  for (const p of PURE) {
    const hit = NETWORK.exec(stripComments(fs.readFileSync(path.join(ROOT, p), 'utf8')));
    assert.equal(hit, null, `${p} names ${hit && hit[0]}`);
  }
});

test('the purity checks bite: probes in a temporary directory (never the repo)', () => {
  for (const text of [
    "module.exports = () => fetch('http://127.0.0.1:8545');\n",
    "const { spawnSync } = require('node:child_process');\nmodule.exports = () => spawnSync('chrome');\n",
    "module.exports = (f) => require('node:fs').writeFileSync(f, 'x');\n",
    "module.exports = () => import('node:http');\n",
  ]) assert.ok(NETWORK.test(stripComments(text)), text);
  assert.ok(!NETWORK.test(stripComments("// fetch(url) and spawnSync in a comment\nconst a = 1;\n")), 'comments are not flagged');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-purity-'));
  try {
    const f = path.join(tmp, 'net.js');
    fs.writeFileSync(f, "require('node:https'); require('node:child_process'); module.exports = 1;\n");
    assert.deepEqual(loadIn([f]).builtins.filter((b) => !ALLOWED_BUILTINS.includes(b)).sort(), ['child_process', 'https']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
```

In `test/forkSimIsolation.test.js`, make three edits.

Replace the header comment's second rule:

```js
//   - no file names the fork-sim, a support sim module, or createRequire, even in a comment (src/ has
//     no reason to name them).
```

with:

```js
//   - no file names the fork-sim, a support sim module, the backtest (scripts/backtest, which loads
//     supportLogic.js), or createRequire, even in a comment (src/ has no reason to name them).
```

Replace:

```js
// The fork-sim by name (with or without its dash), a support sim module by name, and createRequire
// (a require that a scan for require( would not see).
const FORBIDDEN_NAMES = [/fork-?sim/i, /\bsupport(?:Logic|Scenario|Key|Run|Chain|Sim|Check|E2E)\b/, /\bcreateRequire\b/];
```

with:

```js
// The fork-sim by name (with or without its dash), a support sim module by name, the backtest by name,
// and createRequire (a require that a scan for require( would not see).
const FORBIDDEN_NAMES = [/fork-?sim/i, /\bsupport(?:Logic|Scenario|Key|Run|Chain|Sim|Check|E2E)\b/, /\bbacktest\b/i, /\bcreateRequire\b/];
```

Append this test at the end of the file (`findingsOf` is the file's existing scanner helper):

```js
test('the scan covers the backtest: src/ loading scripts/backtest, literal or computed, is named, and the deployment never names it', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'backtest')), 'scripts/backtest exists');
  const file = path.join(ROOT, 'src', 'x', 'probe.js');
  for (const t of [
    "const r = require('../../scripts/backtest/replay');",
    "require(path.join(__dirname, '..', '..', 'scripts', 'backtest', 'chain'));",
    "const p = 'backtest'; require(`../../scripts/${p}/settings`);",
    "// see the Backtest tool",
  ]) assert.ok(findingsOf(ROOT, file, t).length > 0, t);
  assert.deepEqual(findingsOf(ROOT, file, "const r = require('../learn/replay/impact');"), []);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'ecosystem.config.js'), 'utf8'), /backtest/i);
  for (const f of fs.readdirSync(path.join(ROOT, 'deploy'))) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'deploy', f), 'utf8'), /backtest/i, f);
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const [name, cmd] of Object.entries(scripts)) if (name !== 'test') assert.doesNotMatch(cmd, /backtest/i, name);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestSettings.test.js test/backtestPurity.test.js test/forkSimIsolation.test.js`

Expected: FAIL, `ℹ tests 8`, `ℹ fail 3`:
- `test/backtestSettings.test.js` fails to load: `Error: Cannot find module '../scripts/backtest/settings'`.
- "the backtest's pure modules load nothing but each other, ..." fails: the child prints `Error: Cannot find module './scripts/backtest/settings.js'`.
- "the scan covers the backtest: ..." fails: `AssertionError [ERR_ASSERTION]: scripts/backtest exists`.

- [ ] **Step 3: Write the implementation**

In `scripts/fork-sim/supportLogic.js`, add one line to `module.exports` (change nothing else in the file):

```js
module.exports = {
  SETTINGS, LABELS, MINUTE, readSettings, simEnvOf, toWei, minuteCloses, rollingHigh,
  isOutsideSwap, isOutsideBuy, quietSince, outsideVolume, drawRoundTrip, newState, decide, recordFill, nextEventAt, closeRun, tokensToSell, hypeToBuy,
  viewOf, ladderStep,
};
```

Create `scripts/backtest/settings.js`:

```js
'use strict';
// The backtest's settings (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, "Hard lines"):
// every number is a setting with the owner's default. The ladder's nine map one to one onto the support
// sim's SIM_* settings and go through its readSettings, so the same rules check them; a refusal names
// the BT_* setting. The backtest's own three (the window, the lookback, the pick's swap bar) are checked
// here. Pure: no file, no network, no clock.
const L = require('../fork-sim/supportLogic');

// The window starts this many hours before the anchor (decision 3); BT_WINDOW_H must be longer.
const LEAD_H = 12;

// [BT_* name, the SIM_* name it sets].
const LADDER = Object.freeze([
  ['BT_DUMP_TRIGGER_PCT', 'SIM_DUMP_TRIGGER_PCT'],
  ['BT_DUMP_WINDOW_H', 'SIM_DUMP_WINDOW_H'],
  ['BT_LADDER_FIRST_HYPE', 'SIM_LADDER_FIRST_HYPE'],
  ['BT_LADDER_STEP_HYPE', 'SIM_LADDER_STEP_HYPE'],
  ['BT_FOLLOW_WAIT_MIN', 'SIM_FOLLOW_WAIT_MIN'],
  ['BT_LADDER_MAX_BUYS', 'SIM_LADDER_MAX_BUYS'],
  ['BT_LADDER_MAX_HYPE', 'SIM_LADDER_MAX_HYPE'],
  ['BT_LADDER_STOP_BELOW_PCT', 'SIM_LADDER_STOP_BELOW_PCT'],
  ['BT_OUTSIDE_MIN_HYPE', 'SIM_OUTSIDE_MIN_HYPE'],
].map((t) => Object.freeze(t)));

// The backtest's own: [name, key, default, kind]. kind: 'num' a number, 'int' a whole number.
const OWN = Object.freeze([
  ['BT_WINDOW_H', 'windowH', 48, 'num'],
  ['BT_LOOKBACK_DAYS', 'lookbackDays', 30, 'num'],
  ['BT_MIN_SWAPS', 'minSwaps', 100, 'int'],
].map((t) => Object.freeze(t)));

const simRow = (sim) => L.SETTINGS.find(([name]) => name === sim);

// Every setting with its default, in the spec's order: [name, default].
const SETTINGS = Object.freeze([
  ...LADDER.map(([bt, sim]) => Object.freeze([bt, simRow(sim)[2]])),
  ...OWN.map(([bt, , def]) => Object.freeze([bt, def])),
]);
const NAMES = new Set(SETTINGS.map(([name]) => name));

// A value as readSettings reads one: a number as it is, a string only as a plain decimal (Number()
// would also take 0x10, 1e1 and Infinity); blank → null (the default).
function numberOf(name, value, kind) {
  const raw = value === undefined || value === null ? '' : String(value).trim();
  if (raw === '') return null;
  const n = typeof value === 'number' ? value : /^-?\d+(\.\d+)?$/.test(raw) ? Number(raw) : NaN;
  if (!Number.isFinite(n)) throw new Error(`${name}: not a number: "${raw}"`);
  if (kind === 'int' && !Number.isInteger(n)) throw new Error(`${name}: must be a whole number, got ${raw}`);
  return n;
}

// The settings from BT_* values (strings or numbers; blank = the default). Only BT_* names are read:
// SIM_* values in the environment are the sim's, never the backtest's. Refuses an unknown BT_* name and
// any value out of its range, naming the BT_* setting. → frozen { ladder: readSettings' frozen result
// (the sim's keys: dumpTriggerPct, ladderFirstHype, ...), windowH, lookbackDays, minSwaps }.
function readBacktestSettings(env = {}) {
  for (const name of Object.keys(env)) if (name.startsWith('BT_') && !NAMES.has(name)) throw new Error(`${name}: not a backtest setting`);
  const simEnv = {};
  for (const [bt, sim] of LADDER) if (env[bt] !== undefined) simEnv[sim] = env[bt];
  let ladder;
  try {
    ladder = L.readSettings(simEnv);
  } catch (err) {
    throw new Error(err.message.replace(/\bSIM_(?=[A-Z])/g, 'BT_'));
  }
  const own = {};
  for (const [name, key, def, kind] of OWN) {
    const n = numberOf(name, env[name], kind);
    own[key] = n === null ? def : n;
  }
  const need = (ok, name, why) => { if (!ok) throw new Error(`${name}: ${why}`); };
  need(own.windowH > LEAD_H, 'BT_WINDOW_H', `must be above ${LEAD_H} (the window starts ${LEAD_H} h before the anchor), got ${own.windowH}`);
  need(own.lookbackDays > 0, 'BT_LOOKBACK_DAYS', `must be above 0, got ${own.lookbackDays}`);
  need(own.minSwaps >= 1, 'BT_MIN_SWAPS', `must be at least 1, got ${own.minSwaps}`);
  return Object.freeze({ ladder, ...own });
}

// The settings as the owner names them: { BT_DUMP_TRIGGER_PCT: 35, ... }, for the report.
function settingsTable(s) {
  return Object.fromEntries([
    ...LADDER.map(([bt, sim]) => [bt, s.ladder[simRow(sim)[1]]]),
    ...OWN.map(([bt, key]) => [bt, s[key]]),
  ]);
}

module.exports = { SETTINGS, LADDER, LEAD_H, readBacktestSettings, settingsTable };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestSettings.test.js test/backtestPurity.test.js test/forkSimIsolation.test.js`

Expected: PASS, `ℹ tests 11`, `ℹ pass 11`, `ℹ fail 0`.

Then run the support sim's tests, which must still pass: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js test/supportKey.test.js test/supportRun.test.js test/supportScenario.test.js test/supportSimDocs.test.js`. Expected: PASS, `ℹ fail 0`.

Then the full suite: `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Expected: `ℹ tests 1909`, `ℹ fail 0` (1902 + 7 new).

- [ ] **Step 5: Commit**

```bash
git add scripts/fork-sim/supportLogic.js scripts/backtest/settings.js test/backtestSettings.test.js test/backtestPurity.test.js test/forkSimIsolation.test.js
git commit -m "feat(backtest): BT_* settings through the sim's readSettings, viewOf and ladderStep exported

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: The read-only chain client

**Files:**
- Create: `scripts/backtest/chain.js`
- Create: `test/backtestChain.test.js`

**Interfaces:**
- Consumes: `src/learn/rpc.js` `createLearnerRpc({ readRpcUrl, learn: { rpcPerSec } }, { fetchImpl, now, sleep })` → `{ call(method, params), batch(requests) }` (a batch answers `[{ result } | { error }]` in order); `src/redact.js` `redactUrl(url)` → scheme and host; `src/config.js` `DEFAULT_RPC`.
- Produces: `chain.js` exports `{ CHAIN_ID, ALLOWED_METHODS, PER_SEC, BATCH, TIMELINE_STEP, createChain, assertChainId, headBlock, blockTimes, makeTimeline, sampleTimeline }`:
  - `CHAIN_ID = 99901`; `ALLOWED_METHODS` = the six methods of the hard lines; `PER_SEC = 10`; `BATCH = 50`; `TIMELINE_STEP = 1_000_000`.
  - `createChain({ url = DEFAULT_RPC, fetchImpl, perSec, now, sleep } = {})` → `{ host, calls, call(method, params), batch(requests) }`. `host` is scheme and host only; `calls` counts every call (a batch of n counts n). A method off the list throws `` `${method} refused: the backtest reads only (...)` `` before any request.
  - `assertChainId(chain)` → `99901`, else throws `` `chain id ${id}: the backtest runs on Elysium (chain 99901) only` ``.
  - `headBlock(chain)` → `{ number, time }`.
  - `blockTimes(chain, blocks)` → `Map(block → unix seconds)`, `BATCH` calls a batch; a missing block throws `the node has no block N`.
  - `makeTimeline(samples /* [{ block, time }] */)` → `{ samples, timeAt(block), blockAt(time) }`, piecewise linear, extrapolated past the ends, `blockAt` floored and at least 0.
  - `sampleTimeline(chain, { fromBlock = 1, toBlock, step = TIMELINE_STEP })` → a timeline over sampled blocks `fromBlock, fromBlock + step, ..., toBlock`.
  - Every later reader takes a `chain` with this shape: `{ host, calls, call, batch }`.

- [ ] **Step 1: Write the failing test**

Create `test/backtestChain.test.js`:

```js
'use strict';
// The backtest's read-only chain client (spec part 1): the method allowlist, the chain-id refusal, the
// URL never printed whole, and the block-time lookups. A stub transport answers: no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../scripts/backtest/chain');

// A fetch that answers JSON-RPC from `handler(request)` → { result } | { error }, and records every POST.
function stubFetch(handler) {
  const posts = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    posts.push({ url, body });
    const answer = (req) => ({ jsonrpc: '2.0', id: req.id, ...handler(req) });
    const out = Array.isArray(body) ? body.map(answer) : answer(body);
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => out };
  };
  return { fetchImpl, posts };
}

// A chain whose block n was made at 1,700,000,000 + n / 2 (two blocks a second), id 99901 unless told.
const hex = (n) => `0x${n.toString(16)}`;
function stubChain({ chainId = 99901 } = {}) {
  const s = stubFetch((req) => {
    if (req.method === 'eth_chainId') return { result: hex(chainId) };
    if (req.method === 'eth_getBlockByNumber') {
      const tag = req.params[0];
      const n = tag === undefined || tag === 'latest' ? 1000 : Number(BigInt(tag));
      return n > 1000 ? { result: null } : { result: { number: hex(n), timestamp: hex(1_700_000_000 + Math.floor(n / 2)) } };
    }
    return { result: '0x0' };
  });
  return { ...s, chain: C.createChain({ url: 'https://user:secret@rpc.example.com/v1/KEY123?apikey=KEY456', fetchImpl: s.fetchImpl, now: () => 0, sleep: async () => {} }) };
}

test('the allowlist is the spec\'s six read methods; anything else is refused before a request is made', async () => {
  assert.deepEqual([...C.ALLOWED_METHODS], ['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_call', 'eth_getTransactionByHash']);
  assert.ok(Object.isFrozen(C.ALLOWED_METHODS));
  const { chain, posts } = stubChain();
  for (const m of C.ALLOWED_METHODS) await chain.call(m, []);
  assert.equal(posts.length, 6);
  for (const m of ['eth_sendRawTransaction', 'eth_sendTransaction', 'eth_sign', 'personal_sign', 'eth_getBalance', 'eth_estimateGas', 'debug_traceTransaction', 'anvil_setCode']) {
    await assert.rejects(chain.call(m, []), new RegExp(`^Error: ${m} refused: the backtest reads only`), m);
  }
  await assert.rejects(chain.batch([{ method: 'eth_call', params: [] }, { method: 'eth_sendRawTransaction', params: ['0x00'] }]), /eth_sendRawTransaction refused/);
  assert.equal(posts.length, 6, 'no refused call reached the transport');
  assert.equal(chain.calls, 6);
});

test('the client counts its calls (a batch of n counts n) and shows its RPC as scheme and host only', async () => {
  const { chain, posts } = stubChain();
  assert.equal(chain.host, 'https://rpc.example.com');
  assert.doesNotMatch(JSON.stringify(Object.keys(chain)), /url/i, 'the client carries no url to print');
  await chain.batch([{ method: 'eth_chainId', params: [] }, { method: 'eth_blockNumber', params: [] }]);
  assert.equal(chain.calls, 2);
  assert.equal(posts.length, 1);
});

test('the chain id must be 99901', async () => {
  assert.equal(await C.assertChainId(stubChain().chain), 99901);
  for (const id of [1, 31337, 99902]) {
    await assert.rejects(C.assertChainId(stubChain({ chainId: id }).chain), new RegExp(`^Error: chain id ${id}: the backtest runs on Elysium \\(chain 99901\\) only$`));
  }
});

test('the head block, and block times read in batches of at most 50 calls', async () => {
  const { chain, posts } = stubChain();
  assert.deepEqual(await C.headBlock(chain), { number: 1000, time: 1_700_000_500 });
  posts.length = 0;
  const blocks = Array.from({ length: 120 }, (_, i) => i * 3);
  const times = await C.blockTimes(chain, [...blocks, 3, 6]);
  assert.equal(times.size, 120);
  assert.equal(times.get(9), 1_700_000_004);
  assert.deepEqual(posts.map((p) => p.body.length), [50, 50, 20]);
  for (const p of posts) for (const req of p.body) assert.equal(req.method, 'eth_getBlockByNumber');
  await assert.rejects(C.blockTimes(chain, [2000]), /the node has no block 2000/);
});

test('the coarse lookup: piecewise linear between sampled blocks, extrapolated past them, never below block 0', () => {
  // 1 block a second up to block 100, then 4 a second.
  const tl = C.makeTimeline([{ block: 500, time: 1200 }, { block: 0, time: 1000 }, { block: 100, time: 1100 }]);
  assert.deepEqual(tl.samples.map((s) => s.block), [0, 100, 500]);
  assert.equal(tl.timeAt(50), 1050);
  assert.equal(tl.timeAt(300), 1150);
  assert.equal(tl.timeAt(900), 1300);
  assert.equal(tl.blockAt(1050), 50);
  assert.equal(tl.blockAt(1150), 300);
  assert.equal(tl.blockAt(1300), 900);
  assert.equal(tl.blockAt(900), 0);
  assert.throws(() => C.makeTimeline([{ block: 1, time: 5 }]), /at least two sampled blocks/);
  assert.throws(() => C.makeTimeline([{ block: 1, time: 5 }, { block: 2, time: 4 }]), /block 2 is older than block 1/);
});

test('sampleTimeline reads fromBlock, every step after it, and toBlock, in one batch', async () => {
  const { chain, posts } = stubChain();
  const tl = await C.sampleTimeline(chain, { fromBlock: 1, toBlock: 1000, step: 300 });
  assert.deepEqual(tl.samples.map((s) => s.block), [1, 301, 601, 901, 1000]);
  assert.equal(posts.length, 1);
  assert.equal(tl.timeAt(401), 1_700_000_200);
  assert.equal(C.TIMELINE_STEP, 1_000_000);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestChain.test.js`

Expected: FAIL, `ℹ tests 1`, `ℹ fail 1`: `Error: Cannot find module '../scripts/backtest/chain'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/backtest/chain.js`:

```js
'use strict';
// The backtest's chain access (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 1):
// read-only, paced, Elysium only. Built on the learner's client (src/learn/rpc.js: createRpc with sends
// off, wrapped by guardSends, its POSTs paced), with a method allowlist in front that refuses anything
// else before a request is made. It never holds a key and never signs. The RPC is shown as scheme and
// host only (src/redact.js): a URL may carry an API key in its path or query.
const { toQuantity } = require('ethers');
const { createLearnerRpc } = require('../../src/learn/rpc');
const { redactUrl } = require('../../src/redact');
const { DEFAULT_RPC } = require('../../src/config');

const CHAIN_ID = 99901;
const ALLOWED_METHODS = Object.freeze(['eth_chainId', 'eth_blockNumber', 'eth_getBlockByNumber', 'eth_getLogs', 'eth_call', 'eth_getTransactionByHash']);
const PER_SEC = 10; // JSON-RPC calls a second, a batch of n counting n
const BATCH = 50; // calls a batch: Montra refuses a bigger one whole (docs 2026-12-03 2518)
const TIMELINE_STEP = 1_000_000; // blocks between the coarse lookup's samples (about 31 h at 8.9 blocks a second)

function refuse(method) {
  if (!ALLOWED_METHODS.includes(method)) throw new Error(`${method} refused: the backtest reads only (${ALLOWED_METHODS.join(', ')})`);
}

// The client: { host, calls, call(method, params), batch(requests) }. `calls` counts every call made
// (a batch of n counts n). fetchImpl, now and sleep are for tests (a stub transport, no waiting).
function createChain({ url = DEFAULT_RPC, fetchImpl = globalThis.fetch, perSec = PER_SEC, now, sleep } = {}) {
  const inner = createLearnerRpc({ readRpcUrl: url, learn: { rpcPerSec: perSec } }, { fetchImpl, now, sleep });
  const chain = {
    host: redactUrl(url),
    calls: 0,
    async call(method, params = []) {
      refuse(method);
      chain.calls += 1;
      return inner.call(method, params);
    },
    async batch(requests) {
      for (const r of requests) refuse(r.method);
      chain.calls += requests.length;
      return inner.batch(requests);
    },
  };
  return chain;
}

// Refuses any chain but Elysium's. → the chain id.
async function assertChainId(chain) {
  const id = Number(BigInt(await chain.call('eth_chainId', [])));
  if (id !== CHAIN_ID) throw new Error(`chain id ${id}: the backtest runs on Elysium (chain ${CHAIN_ID}) only`);
  return id;
}

// The latest block: { number, time }.
async function headBlock(chain) {
  const b = await chain.call('eth_getBlockByNumber', ['latest', false]);
  if (!b) throw new Error('the node returned no latest block');
  return { number: Number(BigInt(b.number)), time: Number(BigInt(b.timestamp)) };
}

// Exact block times: Map(block → unix seconds), from batched eth_getBlockByNumber, BATCH calls a batch.
async function blockTimes(chain, blocks) {
  const list = [...new Set(blocks)].sort((a, b) => a - b);
  const times = new Map();
  for (let i = 0; i < list.length; i += BATCH) {
    const part = list.slice(i, i + BATCH);
    const out = await chain.batch(part.map((n) => ({ method: 'eth_getBlockByNumber', params: [toQuantity(n), false] })));
    out.forEach((r, k) => {
      if (r.error) throw r.error;
      if (!r.result) throw new Error(`the node has no block ${part[k]}`);
      times.set(part[k], Number(BigInt(r.result.timestamp)));
    });
  }
  return times;
}

// The coarse lookup between sampled blocks ([{ block, time }], any order, at least two blocks):
// piecewise linear, the end segments extrapolated, blockAt never below 0. Elysium's block rate has
// changed over its life (about 4.8 blocks a second on average since 2026-10-19, 8.9 in December), so
// one straight line from genesis would not do. → { samples, timeAt(block), blockAt(time) }.
function makeTimeline(samples) {
  const pts = [...new Map(samples.map((s) => [s.block, { block: s.block, time: s.time }])).values()].sort((a, b) => a.block - b.block);
  if (pts.length < 2) throw new Error('makeTimeline needs at least two sampled blocks');
  for (let i = 1; i < pts.length; i += 1) {
    if (pts[i].time < pts[i - 1].time) throw new Error(`makeTimeline: block ${pts[i].block} is older than block ${pts[i - 1].block}`);
  }
  // The segment whose right end is the first sample past v (the last segment past the samples).
  const segment = (key, v) => {
    let i = 0;
    while (i < pts.length - 2 && pts[i + 1][key] < v) i += 1;
    return [pts[i], pts[i + 1]];
  };
  return {
    samples: pts,
    timeAt(block) {
      const [a, b] = segment('block', block);
      return Math.round(a.time + ((block - a.block) * (b.time - a.time)) / (b.block - a.block));
    },
    blockAt(time) {
      const [a, b] = segment('time', time);
      if (b.time === a.time) return a.block;
      return Math.max(0, Math.floor(a.block + ((time - a.time) * (b.block - a.block)) / (b.time - a.time)));
    },
  };
}

// The coarse lookup sampled at fromBlock, every `step` blocks after it, and toBlock (one batched read).
async function sampleTimeline(chain, { fromBlock = 1, toBlock, step = TIMELINE_STEP }) {
  if (!(Number.isInteger(toBlock) && toBlock > fromBlock)) throw new Error(`sampleTimeline needs toBlock above fromBlock (${fromBlock}), got ${toBlock}`);
  const blocks = [];
  for (let b = fromBlock; b < toBlock; b += step) blocks.push(b);
  blocks.push(toBlock);
  const times = await blockTimes(chain, blocks);
  return makeTimeline(blocks.map((block) => ({ block, time: times.get(block) })));
}

module.exports = { CHAIN_ID, ALLOWED_METHODS, PER_SEC, BATCH, TIMELINE_STEP, createChain, assertChainId, headBlock, blockTimes, makeTimeline, sampleTimeline };
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestChain.test.js`

Expected: PASS, `ℹ tests 6`, `ℹ pass 6`, `ℹ fail 0`.

Then the full suite: `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Expected: `ℹ tests 1915`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/backtest/chain.js test/backtestChain.test.js
git commit -m "feat(backtest): read-only Elysium client with a method allowlist and block times

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 3: A pool's history, and the stub chain the later tests share

**Files:**
- Create: `test/helpers/backtestChain.js`
- Create: `scripts/backtest/history.js`
- Create: `test/backtestHistory.test.js`

**Interfaces:**
- Consumes: Task 2's `blockTimes(chain, blocks)` and the `chain` shape; `src/montra/abi.js` `POOL_MANAGER`, `HOOK`, `FACTORY` (ethers `Interface`s); `src/market/price.js` `toNum(raw, decimals)`, `midFromSqrt(sqrtPriceX96, { quoteIsCurrency0, quoteDecimals, tokenDecimals })`; `src/market/ingest.js` `pairFees(swaps, fees)` → `Map('tx:logIndex' → fee | null)`; `src/learn/replay/market.js` `feePipsOf({ feeRaw, side, quoteRaw })`; `src/learn/rpc.js` `scanLogs(chain, { address, topics, fromBlock, toBlock, maxBlocks, descending, onRange })` and `MAX_BLOCKS_INDEXED`; `src/rpc/client.js` `RpcError`.
- Produces:
  - `test/helpers/backtestChain.js` exports `{ fakeChain, logOf, swapLog, feeLog, launchLog, sqrtForMid }`:
    - `fakeChain({ logs, head, timeOf, chainId = 99901, contracts })` → `{ host: 'https://rpc.example.com', calls, requests, call, batch }`. It enforces 100 addresses and topics a filter (`RpcError` -32602) and 10,000 blocks a query, or 100,000 with a contract and an indexed topic (a plain `Error`, so the test fails instead of the range being halved). `contracts`: `{ [address]: { iface, answers: { fn: [values] | (args) => [values] } } }` for `eth_call`; anything else reverts.
    - `swapLog({ poolManager, poolId, block, logIndex, time, tx, amount0, amount1, sqrtPriceX96, liquidity, tick, fee })`, `feeLog({ hook, poolId, block, logIndex, time, tx, zeroForOne, fee })`, `launchLog({ factory, token, poolId, quote, quoteIsCurrency0, supply, block, logIndex, time, tx })`: logs as `eth_getLogs` returns them, with `blockTimestamp` only when `time` is given.
    - `sqrtForMid(mid)` → the `sqrtPriceX96` of a HYPE-quoted pool (HYPE currency0, 18 decimals both) at that mid.
  - `history.js` exports `{ SWAP_TOPIC, FEE_TOPIC, SPAN_MARGIN_SEC, decodeSwapLog, attachFees, readPoolLogs, readSwaps, refineSpan }`:
    - A swap: `{ block, logIndex, time, timeExact, tx, side: 'buy' | 'sell', amount0, amount1, quoteRaw, tokenRaw, poolQuoteHype, tokens, price, sqrtPriceX96, liquidity, lpFeePips, feeRaw, feePips }` (`feeRaw` and `feePips` null until paired).
    - `decodeSwapLog(log, meta)`; `attachFees(swaps, feeLogs)` → new swaps with `feeRaw` and `feePips`.
    - `readPoolLogs(chain, { address, topic, poolId, fromBlock, toBlock })` → raw logs.
    - `readSwaps(chain, { poolManager, poolId, meta, fromBlock, toBlock, timeline })` → swaps in chain order, a log with no time getting `timeline.timeAt(block)` (`timeExact: false`).
    - `refineSpan(chain, { swaps, fromSec, toSec, hook, poolId })` → the same swaps, those within `SPAN_MARGIN_SEC` (3600) of `[fromSec, toSec]` made exact and paired with their `FeeAccrued`.
    - `meta` everywhere: `{ quoteIsCurrency0, quoteDecimals, tokenDecimals }`.

- [ ] **Step 1: Write the stub chain and the failing test**

Create `test/helpers/backtestChain.js`:

```js
'use strict';
// A stub of the backtest's read-only chain client (scripts/backtest/chain.js): { host, calls, requests,
// call, batch } over in-memory logs, blocks and contract answers. It keeps Montra's log limits strictly
// (10,000 blocks a query, 100,000 when it names a contract and an indexed topic, 100 addresses and
// topics a filter): a query past them fails the test instead of being halved. No network.
const { toQuantity } = require('ethers');
const { POOL_MANAGER, HOOK, FACTORY } = require('../../src/montra/abi');
const { RpcError } = require('../../src/rpc/client');

const lower = (x) => String(x).toLowerCase();
const hex = (n) => toQuantity(n);
const ZERO32 = `0x${'00'.repeat(32)}`;

// A log as eth_getLogs returns it; blockTimestamp only when `time` is given (some nodes leave it out).
function logOf({ address, data, topics, block, logIndex = 0, time, tx }) {
  const log = { address, topics, data, blockNumber: hex(block), logIndex: hex(logIndex), transactionHash: tx, transactionIndex: '0x0', blockHash: ZERO32, removed: false };
  if (time !== undefined && time !== null) log.blockTimestamp = hex(time);
  return log;
}

// A PoolManager Swap log. amount0 / amount1 carry v4's signs: negative is what the swapper paid in.
function swapLog({ poolManager, poolId, block, logIndex = 0, time, tx, sender = `0x${'11'.repeat(20)}`, amount0, amount1, sqrtPriceX96, liquidity, tick = 0, fee = 0 }) {
  const { data, topics } = POOL_MANAGER.encodeEventLog('Swap', [poolId, sender, amount0, amount1, sqrtPriceX96, liquidity, tick, fee]);
  return logOf({ address: poolManager, data, topics, block, logIndex, time, tx });
}

// A LaunchHook FeeAccrued log (the hook's fee of one swap, in the quote).
function feeLog({ hook, poolId, block, logIndex = 0, time, tx, zeroForOne, amountSpecified = 0n, fee, protocolPart = 0n }) {
  const { data, topics } = HOOK.encodeEventLog('FeeAccrued', [poolId, zeroForOne, amountSpecified, fee, protocolPart]);
  return logOf({ address: hook, data, topics, block, logIndex, time, tx });
}

// A LaunchFactory TokenLaunched log.
function launchLog({ factory, token, creator = `0x${'22'.repeat(20)}`, poolId, quote, quoteIsCurrency0 = true, supply = 10n ** 27n, block, logIndex = 0, time, tx }) {
  const { data, topics } = FACTORY.encodeEventLog('TokenLaunched', [token, creator, poolId, 1n, quote, quoteIsCurrency0, supply, 0, creator, false, 0n, 0n]);
  return logOf({ address: factory, data, topics, block, logIndex, time, tx });
}

// logs: the chain's logs. head: the latest block. timeOf(n): block n's time. contracts: { address:
// { iface, answers: { fn: [values] | (args) => [values] } } } for eth_call (a call to anything else
// reverts).
function fakeChain({ logs = [], head = 0, timeOf = (n) => 1_700_000_000 + Math.floor(n / 9), chainId = 99901, contracts = {} } = {}) {
  const requests = [];
  const byAddress = new Map(Object.entries(contracts).map(([a, c]) => [lower(a), c]));

  function getLogs(f) {
    const from = Number(BigInt(f.fromBlock));
    const to = Number(BigInt(f.toBlock));
    const topics = f.topics || [];
    const listed = (f.address ? 1 : 0) + topics.reduce((n, t) => n + (Array.isArray(t) ? t.length : t ? 1 : 0), 0);
    if (listed > 100) throw new RpcError({ code: -32602, message: 'a log filter may list 100 addresses and topics at most' });
    const indexed = Boolean(f.address) && topics.slice(1).some((t) => t !== null && t !== undefined);
    const limit = indexed ? 100_000 : 10_000;
    if (to - from + 1 > limit) throw new Error(`fakeChain: eth_getLogs over ${to - from + 1} blocks, past the ${limit} the node answers`);
    const match = (log) => (!f.address || lower(log.address) === lower(f.address))
      && topics.every((t, i) => t === null || t === undefined || (Array.isArray(t) ? t.map(lower).includes(lower(log.topics[i])) : lower(t) === lower(log.topics[i])));
    return logs.filter((l) => {
      const b = Number(BigInt(l.blockNumber));
      return b >= from && b <= to && match(l);
    });
  }

  function ethCall(tx) {
    const c = byAddress.get(lower(tx.to));
    const parsed = c && c.iface.parseTransaction({ data: tx.data });
    if (!parsed || !(parsed.name in c.answers)) throw new RpcError({ code: 3, message: 'execution reverted' });
    const a = c.answers[parsed.name];
    return c.iface.encodeFunctionResult(parsed.name, typeof a === 'function' ? a(parsed.args) : a);
  }

  function answer(method, params) {
    requests.push({ method, params });
    if (method === 'eth_chainId') return hex(chainId);
    if (method === 'eth_blockNumber') return hex(head);
    if (method === 'eth_getBlockByNumber') {
      const n = params[0] === 'latest' ? head : Number(BigInt(params[0]));
      return n > head ? null : { number: hex(n), timestamp: hex(timeOf(n)) };
    }
    if (method === 'eth_getLogs') return getLogs(params[0]);
    if (method === 'eth_call') return ethCall(params[0]);
    throw new Error(`fakeChain: no answer for ${method}`);
  }

  const chain = {
    host: 'https://rpc.example.com',
    calls: 0,
    requests,
    async call(method, params = []) {
      chain.calls += 1;
      return answer(method, params);
    },
    async batch(reqs) {
      chain.calls += reqs.length;
      return reqs.map((r) => {
        try {
          return { result: answer(r.method, r.params || []) };
        } catch (error) {
          return { error };
        }
      });
    },
  };
  return chain;
}

// sqrtPriceX96 of a HYPE pool (HYPE is currency0, both sides 18 decimals) whose mid is `mid` HYPE a token.
const sqrtForMid = (mid) => BigInt(Math.round(Math.sqrt(1 / mid) * 2 ** 96));

module.exports = { fakeChain, logOf, swapLog, feeLog, launchLog, sqrtForMid };
```

Create `test/backtestHistory.test.js`:

```js
'use strict';
// One pool's history for the backtest (spec part 3): Swap logs decoded the way src/market/ingest.js
// decodes them, the hook's fee paired, exact times for the replayed span. Logs are made with the real
// ABIs (encodeEventLog); the chain is the stub in test/helpers/backtestChain.js. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('../scripts/backtest/history');
const { makeTimeline } = require('../scripts/backtest/chain');
const { midFromSqrt } = require('../src/market/price');
const { fakeChain, swapLog, feeLog } = require('./helpers/backtestChain');

const PM = '0x00000000000000000000000000000000000000a1';
const HOOK = '0x00000000000000000000000000000000000000b2';
const POOL = `0x${'ab'.repeat(32)}`;
const OTHER = `0x${'cd'.repeat(32)}`;
const META = { quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 };
const E18 = 10n ** 18n;
const SQRT = 1000n << 96n; // mid 1e-6 HYPE a token
const tx = (n) => `0x${n.toString(16).padStart(64, '0')}`;

test('a buy and a sell decode as ingest.js reads them: the sign says who paid, the quote side says buy or sell', () => {
  const buy = H.decodeSwapLog(swapLog({ poolManager: PM, poolId: POOL, block: 7, logIndex: 3, time: 1_700_000_100, tx: tx(1), amount0: -97n * 10n ** 15n, amount1: 96_000n * E18, sqrtPriceX96: SQRT, liquidity: 5n * 10n ** 24n, fee: 0 }), META);
  assert.deepEqual(
    { block: buy.block, logIndex: buy.logIndex, time: buy.time, timeExact: buy.timeExact, tx: buy.tx, side: buy.side, quoteRaw: buy.quoteRaw, tokenRaw: buy.tokenRaw, lpFeePips: buy.lpFeePips, feePips: buy.feePips },
    { block: 7, logIndex: 3, time: 1_700_000_100, timeExact: true, tx: tx(1), side: 'buy', quoteRaw: 97n * 10n ** 15n, tokenRaw: 96_000n * E18, lpFeePips: 0, feePips: null },
  );
  assert.equal(buy.poolQuoteHype, 0.097);
  assert.equal(buy.tokens, 96_000);
  assert.equal(buy.sqrtPriceX96, SQRT);
  assert.equal(buy.liquidity, 5n * 10n ** 24n);
  assert.equal(buy.price, midFromSqrt(SQRT, META));
  assert.ok(Math.abs(buy.price - 1e-6) < 1e-18);
  const sell = H.decodeSwapLog(swapLog({ poolManager: PM, poolId: POOL, block: 8, tx: tx(2), amount0: 5n * 10n ** 16n, amount1: -50_000n * E18, sqrtPriceX96: SQRT, liquidity: 1n, fee: 2500 }), META);
  assert.equal(sell.side, 'sell');
  assert.equal(sell.lpFeePips, 2500);
  assert.equal(sell.time, null, 'no blockTimestamp on the log: no time yet');
  assert.equal(sell.timeExact, false);
  // The quote as currency1: paying currency1 in is the buy.
  const flipped = { quoteIsCurrency0: false, quoteDecimals: 18, tokenDecimals: 18 };
  const b1 = H.decodeSwapLog(swapLog({ poolManager: PM, poolId: POOL, block: 9, tx: tx(3), amount0: 10n * E18, amount1: -E18, sqrtPriceX96: SQRT, liquidity: 1n }), flipped);
  assert.equal(b1.side, 'buy');
  assert.equal(b1.poolQuoteHype, 1);
  assert.equal(b1.tokens, 10);
});

test('the hook\'s fee pairs with its swap (k-th with k-th in a transaction) and reads as pips; a mismatch or a missing fee stays null', () => {
  const mk = (n, logIndex, amount0, amount1, t) => H.decodeSwapLog(swapLog({ poolManager: PM, poolId: POOL, block: n, logIndex, time: 1_700_000_000 + n, tx: t, amount0, amount1, sqrtPriceX96: SQRT, liquidity: 1n }), META);
  const swaps = [
    mk(10, 1, -97n * 10n ** 15n, 96_000n * E18, tx(10)), // a buy of 0.1 gross, 3% to the hook first
    mk(10, 3, 5n * 10n ** 16n, -50_000n * E18, tx(10)), // a sell, same transaction
    mk(11, 1, -E18, 1n, tx(11)), // a buy whose fee log says it was a sell: no fee
    mk(12, 1, -E18, 1n, tx(12)), // no fee log at all
  ];
  const fees = [
    feeLog({ hook: HOOK, poolId: POOL, block: 10, logIndex: 0, tx: tx(10), zeroForOne: true, fee: 3n * 10n ** 15n }),
    feeLog({ hook: HOOK, poolId: POOL, block: 10, logIndex: 2, tx: tx(10), zeroForOne: false, fee: 15n * 10n ** 14n }),
    feeLog({ hook: HOOK, poolId: POOL, block: 11, logIndex: 0, tx: tx(11), zeroForOne: false, fee: 1n }),
  ];
  const out = H.attachFees(swaps, fees);
  assert.deepEqual(out.map((s) => s.feePips), [30000, 30000, null, null]);
  assert.deepEqual(out.map((s) => s.feeRaw), [3n * 10n ** 15n, 15n * 10n ** 14n, null, null]);
  assert.equal(swaps[0].feePips, null, 'the input is not changed');
});

test('readSwaps reads the pool\'s Swap logs by its pool id, 100,000 blocks a query, in chain order; a log with no time gets the coarse one', async () => {
  const s = (block, logIndex, time, poolId = POOL) => swapLog({ poolManager: PM, poolId, block, logIndex, time, tx: tx(block * 10 + logIndex), amount0: -E18, amount1: E18, sqrtPriceX96: SQRT, liquidity: 1n });
  const chain = fakeChain({ head: 250_000, logs: [s(230_000, 0, 1_700_025_555), s(10, 1, 1_700_000_001), s(10, 0, 1_700_000_001), s(120_000, 0, null), s(120_000, 1, 1_700_013_333, OTHER)] });
  const timeline = makeTimeline([{ block: 0, time: 1_700_000_000 }, { block: 250_000, time: 1_700_027_777 }]);
  const swaps = await H.readSwaps(chain, { poolManager: PM, poolId: POOL, meta: META, fromBlock: 0, toBlock: 250_000, timeline });
  assert.deepEqual(swaps.map((x) => [x.block, x.logIndex, x.time, x.timeExact]), [
    [10, 0, 1_700_000_001, true], [10, 1, 1_700_000_001, true], [120_000, 0, timeline.timeAt(120_000), false], [230_000, 0, 1_700_025_555, true],
  ]);
  const queries = chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => r.params[0]);
  assert.deepEqual(queries.map((q) => [Number(q.fromBlock), Number(q.toBlock)]), [[0, 99_999], [100_000, 199_999], [200_000, 250_000]]);
  for (const q of queries) assert.deepEqual(q.topics, [H.SWAP_TOPIC, POOL]);
});

test('refineSpan: the replayed span (with an hour either side) gets exact block times and the hook\'s fees; the rest is left as it was', async () => {
  const sw = (block, time) => swapLog({ poolManager: PM, poolId: POOL, block, time, tx: tx(block), amount0: -97n * 10n ** 15n, amount1: E18, sqrtPriceX96: SQRT, liquidity: 1n });
  const fe = (block) => feeLog({ hook: HOOK, poolId: POOL, block, tx: tx(block), zeroForOne: true, fee: 3n * 10n ** 15n });
  const timeOf = (n) => 1_700_000_000 + n;
  const chain = fakeChain({ head: 20_000, timeOf, logs: [sw(100, null), sw(5_000, 1_700_005_000), sw(9_000, null), sw(12_000, null), sw(19_000, 1_700_019_000), fe(100), fe(5_000), fe(9_000), fe(12_000), fe(19_000)] });
  const timeline = makeTimeline([{ block: 0, time: 1_700_000_000 }, { block: 20_000, time: 1_700_020_500 }]);
  const swaps = await H.readSwaps(chain, { poolManager: PM, poolId: POOL, meta: META, fromBlock: 0, toBlock: 20_000, timeline });
  chain.requests.length = 0;
  // The span: 1,700,008,000 to 1,700,010,000, so the swaps timed 1,700,004,400 to 1,700,013,600 (coarse).
  const out = await H.refineSpan(chain, { swaps, fromSec: 1_700_008_000, toSec: 1_700_010_000, hook: HOOK, poolId: POOL });
  assert.deepEqual(out.map((x) => [x.block, x.time, x.timeExact, x.feePips]), [
    [100, timeline.timeAt(100), false, null],
    [5_000, 1_700_005_000, true, 30000],
    [9_000, 1_700_009_000, true, 30000],
    [12_000, 1_700_012_000, true, 30000],
    [19_000, 1_700_019_000, true, null],
  ]);
  const blockReads = chain.requests.filter((r) => r.method === 'eth_getBlockByNumber').map((r) => Number(r.params[0]));
  assert.deepEqual(blockReads, [9_000, 12_000], 'only the span\'s coarse times are read');
  const feeQuery = chain.requests.find((r) => r.method === 'eth_getLogs').params[0];
  assert.deepEqual([feeQuery.address, feeQuery.topics, Number(feeQuery.fromBlock), Number(feeQuery.toBlock)], [HOOK, [H.FEE_TOPIC, POOL], 5_000, 12_000]);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestHistory.test.js`

Expected: FAIL, `ℹ tests 1`, `ℹ fail 1`: `Error: Cannot find module '../scripts/backtest/history'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/backtest/history.js`:

```js
'use strict';
// One pool's history for the backtest (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md,
// part 3): its PoolManager Swap logs over the lookback, decoded the way src/market/ingest.js decodes
// them, and over the replayed span exact block times and the hook's fee of each swap (FeeAccrued,
// paired by ingest.js's own pairFees). The decoders are pure; the readers reach the chain only through
// the read-only client (chain.js).
const { POOL_MANAGER, HOOK } = require('../../src/montra/abi');
const { toNum, midFromSqrt } = require('../../src/market/price');
const { pairFees } = require('../../src/market/ingest');
const { feePipsOf } = require('../../src/learn/replay/market');
const { scanLogs, MAX_BLOCKS_INDEXED } = require('../../src/learn/rpc');
const { blockTimes } = require('./chain');

const SWAP_TOPIC = POOL_MANAGER.getEvent('Swap').topicHash;
const FEE_TOPIC = HOOK.getEvent('FeeAccrued').topicHash;
// The replayed span's exact times and fees are read this far either side of it: a coarse time can be
// off by minutes, never by an hour.
const SPAN_MARGIN_SEC = 3600;

const num = (hex) => Number(BigInt(hex));
const abs = (x) => (x < 0n ? -x : x);
const byPosition = (a, b) => a.block - b.block || a.logIndex - b.logIndex;

// A PoolManager Swap log → a backtest swap, as ingest.js's decodeSwap and toSwap read it: v4 signs the
// amounts from the swapper's side (negative: paid in), and a buy pays the quote in. meta:
// { quoteIsCurrency0, quoteDecimals, tokenDecimals }. → { block, logIndex, time (the log's
// blockTimestamp, null when the node left it out), timeExact, tx, side, amount0, amount1, quoteRaw,
// tokenRaw, poolQuoteHype (the quote the pool's Swap moved, after the hook's fee), tokens, price (the
// mid after the swap, HYPE a token), sqrtPriceX96, liquidity, lpFeePips (Swap's own fee: the pool's LP
// fee), feeRaw and feePips (the hook's fee: null until attachFees pairs it) }.
function decodeSwapLog(log, meta) {
  const { args } = POOL_MANAGER.parseLog({ topics: log.topics, data: log.data });
  const { amount0, amount1 } = args;
  const zeroForOne = amount0 < 0n || (amount0 === 0n && amount1 > 0n);
  const q = meta.quoteIsCurrency0 ? amount0 : amount1;
  const t = meta.quoteIsCurrency0 ? amount1 : amount0;
  return {
    block: num(log.blockNumber),
    logIndex: num(log.logIndex),
    time: log.blockTimestamp ? num(log.blockTimestamp) : null,
    timeExact: Boolean(log.blockTimestamp),
    tx: String(log.transactionHash).toLowerCase(),
    side: zeroForOne === meta.quoteIsCurrency0 ? 'buy' : 'sell',
    amount0,
    amount1,
    quoteRaw: abs(q),
    tokenRaw: abs(t),
    poolQuoteHype: toNum(abs(q), meta.quoteDecimals),
    tokens: toNum(abs(t), meta.tokenDecimals),
    price: midFromSqrt(args.sqrtPriceX96, meta),
    sqrtPriceX96: args.sqrtPriceX96,
    liquidity: args.liquidity,
    lpFeePips: Number(args.fee),
    feeRaw: null,
    feePips: null,
  };
}

// The hook's FeeAccrued logs paired with the swaps by ingest.js's pairFees (the k-th Swap of a
// transaction with its k-th FeeAccrued, directions checked), and each paired swap's fee rate in pips by
// the learner's feePipsOf. A swap with no pair keeps feeRaw and feePips null. New objects; the input is
// not changed.
function attachFees(swaps, feeLogs) {
  const fees = feeLogs.map((log) => {
    const { args } = HOOK.parseLog({ topics: log.topics, data: log.data });
    return { txHash: String(log.transactionHash).toLowerCase(), logIndex: num(log.logIndex), zeroForOne: args.zeroForOne, fee: args.fee, protocolPart: args.protocolPart };
  });
  const paired = pairFees(swaps.map((s) => ({ txHash: s.tx, logIndex: s.logIndex, amount0: s.amount0, amount1: s.amount1 })), fees);
  return swaps.map((s) => {
    const f = paired.get(`${s.tx}:${s.logIndex}`);
    if (!f) return { ...s };
    return { ...s, feeRaw: f.fee, feePips: feePipsOf({ feeRaw: f.fee, side: s.side, quoteRaw: s.quoteRaw }) };
  });
}

// One event's logs for the pool over [fromBlock, toBlock]. The query names the contract and the pool id
// (an indexed topic), so 100,000 blocks a query; scanLogs splits a range the node refuses for holding
// too many logs, and halves one it is too busy for.
async function readPoolLogs(chain, { address, topic, poolId, fromBlock, toBlock }) {
  const out = [];
  if (fromBlock > toBlock) return out;
  await scanLogs(chain, {
    address, topics: [topic, poolId], fromBlock, toBlock, maxBlocks: MAX_BLOCKS_INDEXED,
    onRange: (logs) => { out.push(...logs); },
  });
  return out;
}

// The pool's swaps over [fromBlock, toBlock], in chain order. A swap whose log carries no time gets the
// coarse one from `timeline` (timeExact false): good enough to find the window, never to replay it.
async function readSwaps(chain, { poolManager, poolId, meta, fromBlock, toBlock, timeline }) {
  const logs = await readPoolLogs(chain, { address: poolManager, topic: SWAP_TOPIC, poolId, fromBlock, toBlock });
  return logs.map((l) => decodeSwapLog(l, meta)).map((s) => (s.time === null ? { ...s, time: timeline.timeAt(s.block) } : s)).sort(byPosition);
}

// The replayed span made exact: the swaps timed (coarse or not) from fromSec - SPAN_MARGIN_SEC to toSec +
// SPAN_MARGIN_SEC get their block's exact time where theirs was coarse (batched block reads), and the
// hook's fee from its FeeAccrued logs over the span's blocks. Every other swap is returned as it was.
async function refineSpan(chain, { swaps, fromSec, toSec, hook, poolId }) {
  const inSpan = (s) => s.time >= fromSec - SPAN_MARGIN_SEC && s.time <= toSec + SPAN_MARGIN_SEC;
  const span = swaps.filter(inSpan);
  if (!span.length) return swaps;
  const coarse = span.filter((s) => !s.timeExact);
  const times = coarse.length ? await blockTimes(chain, coarse.map((s) => s.block)) : new Map();
  const exact = span.map((s) => (s.timeExact ? s : { ...s, time: times.get(s.block), timeExact: true }));
  const feeLogs = await readPoolLogs(chain, { address: hook, topic: FEE_TOPIC, poolId, fromBlock: exact[0].block, toBlock: exact[exact.length - 1].block });
  const refined = attachFees(exact, feeLogs);
  let k = 0;
  return swaps.map((s) => (inSpan(s) ? refined[k++] : s));
}

module.exports = { SWAP_TOPIC, FEE_TOPIC, SPAN_MARGIN_SEC, decodeSwapLog, attachFees, readPoolLogs, readSwaps, refineSpan };
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestHistory.test.js`

Expected: PASS, `ℹ tests 4`, `ℹ pass 4`, `ℹ fail 0`.

Then the full suite: `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Expected: `ℹ tests 1919`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add test/helpers/backtestChain.js scripts/backtest/history.js test/backtestHistory.test.js
git commit -m "feat(backtest): a pool's swaps decoded as ingest does, exact times and hook fees over the span

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: The window finder

**Files:**
- Create: `scripts/backtest/window.js`
- Create: `test/backtestWindow.test.js`
- Modify: `test/backtestPurity.test.js` (the `PURE` line)

**Interfaces:**
- Consumes: `supportLogic.js` `MINUTE` (60) and `rollingHigh(points, now, windowSec)` → `{ high, minute, minuteTime } | null`; Task 1's `LEAD_H`.
- Produces: `window.js` exports `{ rollingHighs, findWindow }`:
  - `rollingHighs(points /* [{ time, price }] in chain order */, windowSec)` → `[high]` by index, equal to `rollingHigh` at each point.
  - `findWindow(swaps /* [{ time, price, block, logIndex }] */, { dumpWindowH, dumpTriggerPct, windowH })` → `{ from, to, warmFrom, anchor: { time, block, price, drawdownPct }, deepest: { time, block, price, high, highTime, drawdownPct }, reachedTrigger, shift: 'none' | 'left' | 'right', historyFrom, historyTo }` (unix seconds). Throws `findWindow: no swaps`, or `` `findWindow: the history runs ${h} h; the window needs ${h} h (a ${h} h warm-up and ${h} h)` ``.

- [ ] **Step 1: Write the failing test**

Create `test/backtestWindow.test.js`:

```js
'use strict';
// The window finder (spec part 4, decision 3): the deepest fall below the rolling 24 h high, the anchor
// on the way down to it, and the 48 h window around it, shifted (never shortened) into the history.
// Made-up swaps; no network.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');
const W = require('../scripts/backtest/window');
const { seededRandom } = require('../src/learn/random');

const H = 3600;
const T0 = 20428 * 86400; // a UTC midnight
const SETTINGS = { dumpWindowH: 24, dumpTriggerPct: 35, windowH: 48 };

// A swap every 10 minutes for `hours`, at 1.0 unless `at` (index → price) says otherwise.
function history(hours, at = {}, price = () => 1) {
  const out = [];
  for (let k = 0; k <= hours * 6; k += 1) out.push({ block: 1000 + k, logIndex: 0, time: T0 + k * 600, price: k in at ? at[k] : price(k) });
  return out;
}
const close = (a, b) => Math.abs(a - b) < 1e-9;

test('rollingHighs: at each swap, the high rollingHigh reads at that swap\'s time from the swaps up to it', () => {
  const rand = seededRandom('window-test');
  const points = [];
  let t = T0;
  let p = 1;
  for (let i = 0; i < 300; i += 1) {
    t += 1 + Math.floor(rand() * 900);
    p *= 0.9 + rand() * 0.2;
    points.push({ time: t, price: p });
  }
  const highs = W.rollingHighs(points, 24 * H);
  for (let i = 0; i < points.length; i += 1) assert.equal(highs[i], L.rollingHigh(points.slice(0, i + 1), points[i].time, 24 * H).high, `swap ${i}`);
  // A short window forgets an old high.
  const pts = [{ time: T0, price: 5 }, { time: T0 + 120, price: 1 }, { time: T0 + 4000, price: 2 }];
  assert.deepEqual(W.rollingHighs(pts, H), [5, 5, 2]);
});

test('a dip inside the lookback: the deepest point, the anchor where the fall first reached the trigger, the window 12 h before it', () => {
  const swaps = history(144, { 432: 0.9, 433: 0.8, 434: 0.7, 435: 0.6, 436: 0.5, 437: 0.7 });
  const w = W.findWindow(swaps, SETTINGS);
  assert.deepEqual({ time: w.deepest.time, block: w.deepest.block, price: w.deepest.price, high: w.deepest.high }, { time: T0 + 436 * 600, block: 1436, price: 0.5, high: 1 });
  assert.ok(close(w.deepest.drawdownPct, 50));
  assert.equal(w.deepest.highTime, T0 + 436 * 600 - 24 * H + 60, 'the high is the oldest minute still inside the 24 h: its carried close is 1');
  assert.deepEqual({ time: w.anchor.time, block: w.anchor.block, price: w.anchor.price }, { time: T0 + 435 * 600, block: 1435, price: 0.6 });
  assert.ok(close(w.anchor.drawdownPct, 40));
  assert.equal(w.reachedTrigger, true);
  assert.equal(w.from, T0 + 435 * 600 - 12 * H);
  assert.equal(w.to, w.from + 48 * H);
  assert.equal(w.warmFrom, w.from - 24 * H);
  assert.equal(w.shift, 'none');
  assert.deepEqual([w.historyFrom, w.historyTo], [T0, T0 + 144 * H]);
});

test('a dip at the left edge: the window shifts right to start 24 h after the first swap; a crash in the first 24 h is not looked at', () => {
  const swaps = history(144, { 12: 0.1, 156: 0.5 });
  const w = W.findWindow(swaps, SETTINGS);
  assert.equal(w.deepest.time, T0 + 26 * H, 'the 90% crash at 2 h has no 24 h high to fall from');
  assert.equal(w.anchor.time, T0 + 26 * H);
  assert.equal(w.from, T0 + 24 * H);
  assert.equal(w.to, T0 + 72 * H);
  assert.equal(w.warmFrom, T0);
  assert.equal(w.shift, 'right');
});

test('a dip at the right edge: the window shifts left to end at the last swap', () => {
  const swaps = history(144, { 804: 0.5 });
  const w = W.findWindow(swaps, SETTINGS);
  assert.equal(w.anchor.time, T0 + 134 * H);
  assert.equal(w.to, T0 + 144 * H);
  assert.equal(w.from, T0 + 96 * H);
  assert.equal(w.shift, 'left');
});

test('no dip: the deepest point is the first one with a 24 h high to fall from, at 0%, and is the anchor', () => {
  const w = W.findWindow(history(144, {}, (k) => 1 + k * 0.001), SETTINGS);
  assert.equal(w.deepest.drawdownPct, 0);
  assert.equal(w.deepest.time, T0 + 24 * H);
  assert.equal(w.reachedTrigger, false);
  assert.deepEqual(w.anchor, { time: w.deepest.time, block: w.deepest.block, price: w.deepest.price, drawdownPct: 0 });
  assert.equal(w.from, T0 + 24 * H);
  assert.equal(w.shift, 'right');
});

test('a dip that never reaches the trigger: the deepest point itself is the anchor', () => {
  const w = W.findWindow(history(144, { 432: 0.9, 433: 0.8, 434: 0.85 }), SETTINGS);
  assert.equal(w.reachedTrigger, false);
  assert.equal(w.anchor.time, T0 + 433 * 600);
  assert.ok(close(w.anchor.drawdownPct, 20));
  assert.equal(w.from, T0 + 433 * 600 - 12 * H);
});

test('a young token: 72 h of swaps is just enough (24 h warm-up and 48 h); 71 h is refused, never shortened', () => {
  const w = W.findWindow(history(72, { 180: 0.5 }), SETTINGS);
  assert.deepEqual([w.from, w.to, w.warmFrom], [T0 + 24 * H, T0 + 72 * H, T0]);
  assert.throws(() => W.findWindow(history(71, { 180: 0.5 }), SETTINGS), /^Error: findWindow: the history runs 71 h; the window needs 72 h \(a 24 h warm-up and 48 h\)$/);
  assert.throws(() => W.findWindow([], SETTINGS), /findWindow: no swaps/);
});

test('the settings drive it: a 12 h high, a 45% trigger and a 24 h window', () => {
  const swaps = history(144, { 432: 0.9, 433: 0.8, 434: 0.7, 435: 0.6, 436: 0.5, 437: 0.7 });
  const w = W.findWindow(swaps, { dumpWindowH: 12, dumpTriggerPct: 45, windowH: 24 });
  assert.equal(w.anchor.time, T0 + 436 * 600);
  assert.equal(w.from, T0 + 436 * 600 - 12 * H);
  assert.equal(w.to, w.from + 24 * H);
  assert.equal(w.warmFrom, w.from - 12 * H);
});
```

In `test/backtestPurity.test.js`, replace:

```js
const PURE = ['scripts/backtest/settings.js'];
```

with:

```js
const PURE = ['scripts/backtest/settings.js', 'scripts/backtest/window.js'];
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestWindow.test.js test/backtestPurity.test.js`

Expected: FAIL, `ℹ tests 3`, `ℹ fail 2`: `test/backtestWindow.test.js` fails to load with `Error: Cannot find module '../scripts/backtest/window'`, and the first purity test fails with the child's `Error: Cannot find module './scripts/backtest/window.js'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/backtest/window.js`:

```js
'use strict';
// The window finder (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 4 and decision
// 3). Pure: no file, no network, no clock.
//   - The deepest fall: the swap furthest below its rolling high (1-minute closes over BT_DUMP_WINDOW_H,
//     as supportLogic's rollingHigh reads them), among the swaps with that much history before them
//     (a swap in the first BT_DUMP_WINDOW_H hours has no full rolling high to fall from).
//   - The anchor: on the way down to that point, the first swap at or past the trigger level
//     (BT_DUMP_TRIGGER_PCT below the rolling high), the swaps from it to the deepest one all at or past
//     it. If the fall never got that far, the deepest point itself.
//   - The window: from LEAD_H hours before the anchor, BT_WINDOW_H hours long, shifted (never
//     shortened) to start no earlier than BT_DUMP_WINDOW_H hours after the first swap and to end no
//     later than the last swap. The warm-up is the BT_DUMP_WINDOW_H hours before it.
const { MINUTE, rollingHigh } = require('../fork-sim/supportLogic');
const { LEAD_H } = require('./settings');

const HOUR = 3600;
const hours = (sec) => Math.round((sec / HOUR) * 10) / 10;

// The rolling high at each point (points: [{ time, price }] in chain order), as rollingHigh(points up to
// it, its time, windowSec) reads it: the highest 1-minute close of the minutes that began less than
// windowSec before, the current minute's close so far being the point's own price. One pass, with a
// sliding maximum over the minute closes. → [high] by index.
function rollingHighs(points, windowSec) {
  const n = points.length;
  if (!n) return [];
  const first = Math.floor(points[0].time / MINUTE);
  const last = Math.floor(points[n - 1].time / MINUTE);
  // closes[m - first]: the price after the last point before minute m's end (carried through a quiet minute).
  const closes = new Array(last - first + 1);
  let j = 0;
  let close = null;
  for (let m = first; m <= last; m += 1) {
    while (j < n && points[j].time < (m + 1) * MINUTE) { close = points[j].price; j += 1; }
    closes[m - first] = close;
  }
  const out = new Array(n);
  const dq = []; // minutes whose closes fall from front to back
  let head = 0;
  let pushed = first - 1; // the last minute pushed
  for (let i = 0; i < n; i += 1) {
    const now = points[i].time;
    const current = Math.floor(now / MINUTE);
    const oldest = Math.floor((now - windowSec) / MINUTE) + 1;
    while (pushed < current - 1) {
      pushed += 1;
      const c = closes[pushed - first];
      while (dq.length > head && closes[dq[dq.length - 1] - first] <= c) dq.pop();
      dq.push(pushed);
    }
    while (dq.length > head && dq[head] < oldest) head += 1;
    const before = dq.length > head ? closes[dq[head] - first] : -Infinity;
    out[i] = Math.max(points[i].price, before);
  }
  return out;
}

// swaps: [{ time, price, block }] (any order; sorted here by time, block, logIndex). settings:
// { dumpWindowH, dumpTriggerPct, windowH }. → { from, to, warmFrom (unix seconds), anchor: { time,
// block, price, drawdownPct }, deepest: { time, block, price, high, highTime, drawdownPct },
// reachedTrigger, shift: 'none' | 'left' | 'right', historyFrom, historyTo }. Throws when the history is
// shorter than the warm-up and the window together.
function findWindow(swaps, { dumpWindowH, dumpTriggerPct, windowH }) {
  const pts = swaps.filter((s) => Number.isFinite(s.time) && s.price > 0)
    .sort((a, b) => a.time - b.time || (a.block || 0) - (b.block || 0) || (a.logIndex || 0) - (b.logIndex || 0));
  if (!pts.length) throw new Error('findWindow: no swaps');
  const warmSec = Math.round(dumpWindowH * HOUR);
  const span = Math.round(windowH * HOUR);
  const first = pts[0].time;
  const last = pts[pts.length - 1].time;
  const earliest = first + warmSec;
  if (last - earliest < span) {
    throw new Error(`findWindow: the history runs ${hours(last - first)} h; the window needs ${hours(warmSec + span)} h (a ${hours(warmSec)} h warm-up and ${hours(span)} h)`);
  }
  const highs = rollingHighs(pts, warmSec);
  const fall = (i) => (1 - pts[i].price / highs[i]) * 100;
  let d = -1;
  for (let i = 0; i < pts.length; i += 1) if (pts[i].time >= earliest && (d < 0 || fall(i) > fall(d))) d = i;
  const reachedTrigger = fall(d) >= dumpTriggerPct;
  let a = d;
  if (reachedTrigger) while (a > 0 && pts[a - 1].time >= earliest && fall(a - 1) >= dumpTriggerPct) a -= 1;
  let from = pts[a].time - LEAD_H * HOUR;
  let shift = 'none';
  if (from + span > last) { from = last - span; shift = 'left'; }
  if (from < earliest) { from = earliest; shift = 'right'; }
  const point = (i) => ({ time: pts[i].time, block: pts[i].block, price: pts[i].price, drawdownPct: fall(i) });
  const hi = rollingHigh(pts.slice(0, d + 1), pts[d].time, warmSec);
  return {
    from, to: from + span, warmFrom: from - warmSec,
    anchor: point(a),
    deepest: { ...point(d), high: highs[d], highTime: hi.minuteTime },
    reachedTrigger, shift, historyFrom: first, historyTo: last,
  };
}

module.exports = { rollingHighs, findWindow };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestWindow.test.js test/backtestPurity.test.js`

Expected: PASS, `ℹ tests 10`, `ℹ pass 10`, `ℹ fail 0`.

Then the full suite: `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Expected: `ℹ tests 1927`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/backtest/window.js test/backtestWindow.test.js test/backtestPurity.test.js
git commit -m "feat(backtest): the window around the deepest fall from the rolling high

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: The ladder replay

**Files:**
- Create: `scripts/backtest/replay.js`
- Create: `test/backtestReplay.test.js`
- Modify: `test/backtestPurity.test.js` (the `PURE` line)

**Interfaces:**
- Consumes: `supportLogic.js` `newState({ startAt, bots })`, `viewOf(ctx)`, `ladderStep(state, view, { swaps, settings })` → `{ state, events, action }`, `recordFill(state, action, fill)`, `closeRun(state, ctx)` → `{ state, events }`, `MINUTE`; `src/learn/replay/impact.js` `quoteOut({ sqrtPriceX96, liquidity, feePips, lpFeePips, side, amountInRaw, poolMeta })` → `{ amountOutRaw, feeRaw, sqrtPriceAfterX96, impactBps, ... }`; `src/market/price.js` `midFromSqrt`, `toNum`; Task 3's swap shape; Task 4's window (`{ warmFrom, from, to }` used here); Task 1's `readBacktestSettings(...).ladder`.
- Produces: `replay.js` exports `{ BOT, trimStart, replay, episodesOf }`:
  - `BOT = 'backtest-bot'`.
  - `trimStart(seen, lo, now, windowSec, keepFrom = null)` → the first index the view at `now` needs.
  - `replay({ swaps, window: { warmFrom, from, to }, settings /* the ladder's */, meta })` → `{ buys, episodes, events, spentHype, tokensHeld, startPrice, lastPrice, lowPrice, lowTime, valueAtLast, valueAtLow, resultHype, pushTotalPct, windowSwaps }`.
  - A buy: `{ n, episode, step, buyN, time, block, hypeWei, hypeIn, tokensRaw, tokensOut, feeHype, feePips, lpFeePips, priceBefore, priceAfter, impactBps, pushPct, pushTotalPct, h24, triggerLevel, drawdownPct, lastSwapTx }`.
  - An episode (`episodesOf(events, meta)`): `{ id, openedAt, openPrice, h24, triggerLevel, drawdownPctAtOpen, endedAt, endReason /* followed | recovered | stop_below | max_buys | budget | run_end */, endPrice, followerTx, buys, spentHype }`.
  - Throws `replay: no swap before the window starts`, and `replay: no swap in the replayed span carries the hook's fee, so a buy cannot be priced`.

- [ ] **Step 1: Write the failing test**

Create `test/backtestReplay.test.js`:

```js
'use strict';
// The replay (spec part 5): the support sim's ladder over made-up real swaps, every buy priced with
// impact.js on the pool as the last swap left it. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');
const R = require('../scripts/backtest/replay');
const { readBacktestSettings } = require('../scripts/backtest/settings');
const { quoteOut } = require('../src/learn/replay/impact');
const { midFromSqrt, toNum } = require('../src/market/price');
const { sqrtForMid } = require('./helpers/backtestChain');
const { seededRandom } = require('../src/learn/random');

const H = 3600;
const T0 = 20428 * 86400;
const WIN = { warmFrom: T0, from: T0 + 24 * H, to: T0 + 72 * H };
const META = { quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 };
const LIQ = 10n ** 21n;
const LADDER = readBacktestSettings({}).ladder;
const D = T0 + 25 * H + 120; // the dump, an hour into the window

let n = 0;
// A real swap at `time` leaving the mid at `price`, in a block of its own (one block a second, so chain
// order is time order).
function sw(time, price, { side = 'sell', hype = 1, feePips = 30000 } = {}) {
  n += 1;
  const sqrtPriceX96 = sqrtForMid(price);
  return { block: time - T0 + 1, logIndex: 0, time, timeExact: true, tx: `0x${n.toString(16).padStart(64, '0')}`, side, poolQuoteHype: hype, tokens: hype / price, price: midFromSqrt(sqrtPriceX96, META), sqrtPriceX96, liquidity: LIQ, lpFeePips: 0, feePips, feeRaw: null };
}
// Swaps at `price` every `every` seconds from `from` to `to`, both included.
const flat = (from, to, price, every = 600) => { const out = []; for (let t = from; t <= to; t += every) out.push(sw(t, price)); return out; };
const run = (swaps, settings = LADDER) => R.replay({ swaps, window: WIN, settings, meta: META });
const ladder = (env) => readBacktestSettings(env).ladder;

test('followed: buys at the dump and 5 minutes later (between swaps, on the last swap\'s pool), until an outside buyer follows', () => {
  const dump = sw(D, 0.6, { hype: 5 });
  const follower = sw(D + 420, 0.62, { side: 'buy', hype: 0.5 });
  const r = run([...flat(T0, T0 + 25 * H, 1), dump, follower, ...flat(D + H, WIN.to, 0.62, H)]);
  assert.deepEqual(r.buys.map((b) => [b.episode, b.buyN, b.time, b.block, b.hypeIn]), [['E1', 1, D, dump.block, 0.1], ['E1', 2, D + 300, dump.block, 0.1]]);
  // Buy 2 is due between swaps: priced on the dump's pool, as buy 1 was (the bot's own push is not carried).
  const q = quoteOut({ sqrtPriceX96: dump.sqrtPriceX96, liquidity: LIQ, feePips: 30000, lpFeePips: 0, side: 'buy', amountInRaw: 10n ** 17n, poolMeta: META });
  for (const b of r.buys) {
    assert.equal(b.tokensRaw, q.amountOutRaw);
    assert.equal(b.priceBefore, dump.price);
    assert.equal(b.priceAfter, midFromSqrt(q.sqrtPriceAfterX96, META));
    assert.equal(b.impactBps, q.impactBps);
    assert.equal(b.feeHype, toNum(q.feeRaw, 18));
    assert.ok(b.pushPct > 0);
    assert.equal(b.h24, 1);
  }
  assert.equal(r.buys[1].pushTotalPct, r.buys[0].pushPct + r.buys[1].pushPct);
  assert.deepEqual(r.episodes.map((e) => [e.id, e.openedAt, e.endedAt, e.endReason, e.followerTx, e.buys, e.spentHype]), [['E1', D, D + 420, 'followed', follower.tx, 2, 0.2]]);
  assert.equal(r.spentHype, 0.2);
  assert.equal(r.tokensHeld, toNum(2n * q.amountOutRaw, 18));
  assert.equal(r.lastPrice, sw(0, 0.62).price);
  assert.equal(r.lowPrice, dump.price);
  assert.equal(r.lowTime, D);
  assert.equal(r.valueAtLast, r.tokensHeld * r.lastPrice);
  assert.equal(r.valueAtLow, r.tokensHeld * r.lowPrice);
  assert.equal(r.resultHype, r.valueAtLast - 0.2);
});

test('recovered: the price back above the trigger level with no outside buy (a dust buy lifts it) ends the run', () => {
  const lift = sw(D + 120, 0.7, { side: 'buy', hype: 0.01 });
  const r = run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), lift, ...flat(D + H, WIN.to, 0.7, H)]);
  assert.equal(r.buys.length, 1);
  assert.deepEqual(r.episodes.map((e) => [e.endReason, e.endedAt, e.followerTx]), [['recovered', D + 120, null]]);
});

test('max_buys: the cap ends the run on the decision right after the buy that reaches it; the bot\'s own buys never follow', () => {
  const r = run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), ...flat(D + H, WIN.to, 0.6, H)], ladder({ BT_LADDER_MAX_BUYS: '3' }));
  assert.deepEqual(r.buys.map((b) => b.time), [D, D + 300, D + 600]);
  assert.deepEqual(r.episodes.map((e) => [e.endReason, e.endedAt, e.buys]), [['max_buys', D + 600, 3]]);
});

test('budget: the next full buy past BT_LADDER_MAX_HYPE ends the run', () => {
  const r = run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), ...flat(D + H, WIN.to, 0.6, H)], ladder({ BT_LADDER_FIRST_HYPE: '0.5', BT_LADDER_STEP_HYPE: '0.5', BT_LADDER_MAX_HYPE: '1.2' }));
  assert.deepEqual(r.buys.map((b) => [b.time, b.hypeIn]), [[D, 0.5], [D + 300, 0.5]]);
  assert.deepEqual(r.episodes.map((e) => [e.endReason, e.endedAt, e.spentHype]), [['budget', D + 300, 1]]);
});

test('run_end: a run still open at the window\'s end closes there', () => {
  const late = WIN.to - 420;
  const r = run([...flat(T0, late - 600, 1), sw(late, 0.6)]);
  assert.deepEqual(r.buys.map((b) => b.time), [late, late + 300]);
  assert.deepEqual(r.episodes.map((e) => [e.endReason, e.endedAt, e.buys]), [['run_end', WIN.to, 2]]);
});

test('the warm-up is seen, not decided on: a dump in it opens nothing until the window starts', () => {
  const r = run([...flat(T0, T0 + 22 * H, 1), sw(T0 + 22 * H + 60, 0.6), ...flat(WIN.from + H, WIN.to, 0.6, H)], ladder({ BT_LADDER_MAX_BUYS: '2' }));
  assert.equal(r.startPrice, sw(0, 0.6).price);
  assert.deepEqual(r.buys.map((b) => b.time), [WIN.from, WIN.from + 300]);
  assert.equal(r.episodes[0].openedAt, WIN.from);
});

test('a buy cannot be priced without the hook\'s fee, and the window needs a swap before it', () => {
  const noFee = (s) => ({ ...s, feePips: null });
  assert.throws(() => run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6)].map(noFee)), /no swap in the replayed span carries the hook's fee/);
  assert.throws(() => run([sw(WIN.from + H, 1)]), /no swap before the window starts/);
});

test('trimStart keeps what the view reads: the same rolling high, high swap and follower on the slice as on everything', () => {
  const rand = seededRandom('trim-test');
  const W = 24 * H;
  for (let round = 0; round < 20; round += 1) {
    const seen = [];
    let t = T0;
    for (let k = 0; k < 400; k += 1) {
      t += Math.floor(rand() * 600);
      seen.push({ block: k, time: t, price: 0.5 + rand(), trader: rand() < 0.2 ? R.BOT : null, side: rand() < 0.5 ? 'buy' : 'sell', poolQuoteHype: rand(), tx: `t${k}` });
    }
    const keepFrom = rand() < 0.5 ? null : Math.floor(rand() * 400);
    const now = seen[399].time;
    const lo = R.trimStart(seen, 0, now, W, keepFrom);
    if (keepFrom !== null) assert.ok(lo <= keepFrom);
    const view = (list) => L.viewOf({ now, block: 399, price: seen[399].price, swaps: list, settings: LADDER });
    assert.deepEqual(view(seen.slice(lo)), view(seen));
    const openBlock = keepFrom === null ? 0 : keepFrom - 1;
    const follower = (list) => list.find((w) => w.block > openBlock && L.isOutsideBuy(w, { bots: [R.BOT], outsideMinHype: 0.015 }));
    if (keepFrom !== null) assert.equal(follower(seen.slice(lo)), follower(seen));
  }
});
```

In `test/backtestPurity.test.js`, replace:

```js
const PURE = ['scripts/backtest/settings.js', 'scripts/backtest/window.js'];
```

with:

```js
const PURE = ['scripts/backtest/settings.js', 'scripts/backtest/window.js', 'scripts/backtest/replay.js'];
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestReplay.test.js test/backtestPurity.test.js`

Expected: FAIL, `ℹ tests 3`, `ℹ fail 2`: `test/backtestReplay.test.js` fails to load with `Error: Cannot find module '../scripts/backtest/replay'`, and the first purity test fails with the child's `Error: Cannot find module './scripts/backtest/replay.js'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/backtest/replay.js`:

```js
'use strict';
// The replay (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 5): the owner's dip-buy
// ladder, exactly as the support sim runs it (supportLogic's viewOf, ladderStep, newState, recordFill
// and closeRun, unchanged), walked over one pool's real swaps. The ladder only: no round trips. Pure: no
// file, no network, no clock.
//   - The warm-up's swaps (the BT_DUMP_WINDOW_H hours before the window) are seen, never decided on.
//   - The bot decides at the window's start, after each block of real swaps (it reads a block whole),
//     and at each ladder buy's due time. A block at the same second as a due time goes first.
//   - A buy is priced exactly (src/learn/replay/impact.js quoteOut, Montra's two fees) on the pool as the
//     last real swap left it: a buy due between swaps uses the last swap's state.
//   - The bot's buys join the swaps its view sees (as the sim's do), under a trader id no real swap has,
//     so every real swap is an outside swap and none of the bot's is. They are not carried into the pool
//     state: later real swaps happen as recorded, and each buy's push is reported instead.
//   - At the window's end an open episode closes as run_end.
const L = require('../fork-sim/supportLogic');
const { quoteOut } = require('../../src/learn/replay/impact');
const { midFromSqrt, toNum } = require('../../src/market/price');

const BOT = 'backtest-bot';
const MAX_DECISIONS = 50; // at one time

// The ladder's next buy time, as supportLogic's ladderDueAt (not exported) has it: at the opening, then
// SIM_FOLLOW_WAIT_MIN after the last buy.
const ladderDueAt = (ep, settings) => (ep.buys === 0 ? ep.openedAt : ep.lastBuyAt + settings.followWaitMin * L.MINUTE);

// The first index of `seen` (the view's swaps, in time order) a decision at `now` needs, from `lo` on:
// the last swap before now - windowSec (its close carries into the window's first minute) and every
// swap after it, but never past keepFrom (the first swap after an open episode's opening: its follower
// check reads them all). viewOf and ladderStep decide the same on seen.slice(trimStart(...)) as on seen.
function trimStart(seen, lo, now, windowSec, keepFrom = null) {
  let i = lo;
  while (i + 1 < seen.length && seen[i + 1].time < now - windowSec && (keepFrom === null || i + 1 <= keepFrom)) i += 1;
  return i;
}

const viewSwap = (s) => ({ block: s.block, time: s.time, price: s.price, trader: null, side: s.side, poolQuoteHype: s.poolQuoteHype, tx: s.tx });
const hasFee = (s) => s.feePips !== null && s.feePips !== undefined;

// swaps: the pool's swaps (history.js's shape: block, logIndex, time, tx, side, poolQuoteHype, price,
// sqrtPriceX96, liquidity, lpFeePips, feePips), any order. window: { warmFrom, from, to }. settings: the
// ladder's (readBacktestSettings(...).ladder). meta: { quoteIsCurrency0, quoteDecimals, tokenDecimals }.
// → { buys, episodes, events, spentHype, tokensHeld, startPrice, lastPrice, lowPrice, lowTime,
//     valueAtLast, valueAtLow, resultHype, pushTotalPct, windowSwaps }.
function replay({ swaps, window: w, settings, meta }) {
  const all = swaps.filter((s) => Number.isFinite(s.time)).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  const windowSec = settings.dumpWindowH * 3600;
  const firstFee = all.find((s) => s.time >= w.warmFrom && s.time <= w.to && hasFee(s));
  const seen = [];
  let lo = 0;
  let epFrom = null;
  let last = null; // the last real swap: the pool's state
  let fee = null; // the hook's fee in pips, from the last swap that paired one
  const push = (s) => {
    seen.push(viewSwap(s));
    last = s;
    if (hasFee(s)) fee = s.feePips;
  };

  // The warm-up: before warmFrom only the last swap counts (its close carries); then every swap to the start.
  let i = 0;
  let before = null;
  while (i < all.length && all[i].time < w.warmFrom) { before = all[i]; i += 1; }
  if (before) push(before);
  while (i < all.length && all[i].time <= w.from) { push(all[i]); i += 1; }
  if (!last) throw new Error('replay: no swap before the window starts');
  const startPrice = last.price;

  let state = L.newState({ startAt: w.from, bots: [BOT] });
  const buys = [];
  const events = [];
  let spentWei = 0n;
  let tokensRaw = 0n;

  const visible = (now) => {
    lo = trimStart(seen, lo, now, windowSec, epFrom);
    return seen.slice(lo);
  };

  function buy(action, view, now, block) {
    const rate = fee !== null ? fee : firstFee ? firstFee.feePips : null;
    if (rate === null) throw new Error('replay: no swap in the replayed span carries the hook\'s fee, so a buy cannot be priced');
    const q = quoteOut({ sqrtPriceX96: last.sqrtPriceX96, liquidity: last.liquidity, feePips: rate, lpFeePips: last.lpFeePips, side: 'buy', amountInRaw: action.hypeWei, poolMeta: meta });
    const priceAfter = midFromSqrt(q.sqrtPriceAfterX96, meta);
    const pushPct = (priceAfter / last.price - 1) * 100;
    const tx = `backtest:${action.id}:${action.step}`;
    const b = {
      n: buys.length + 1, episode: action.id, step: action.step, buyN: action.trigger.buyN, time: now, block,
      hypeWei: action.hypeWei, hypeIn: toNum(action.hypeWei, meta.quoteDecimals), tokensRaw: q.amountOutRaw, tokensOut: toNum(q.amountOutRaw, meta.tokenDecimals),
      feeHype: toNum(q.feeRaw, meta.quoteDecimals), feePips: rate, lpFeePips: last.lpFeePips,
      priceBefore: last.price, priceAfter, impactBps: q.impactBps, pushPct,
      pushTotalPct: (buys.length ? buys[buys.length - 1].pushTotalPct : 0) + pushPct,
      h24: view.h24, triggerLevel: view.triggerLevel, drawdownPct: view.drawdownPct, lastSwapTx: last.tx,
    };
    buys.push(b);
    spentWei += action.hypeWei;
    tokensRaw += q.amountOutRaw;
    seen.push({ block, time: now, price: priceAfter, trader: BOT, side: 'buy', poolQuoteHype: toNum(action.hypeWei - q.feeRaw, meta.quoteDecimals), tx });
    state = L.recordFill(state, action, { tx, block, time: now, hypeRaw: action.hypeWei, tokensRaw: q.amountOutRaw });
  }

  function decideAt(now, block) {
    for (let k = 0; k < MAX_DECISIONS; k += 1) {
      const sw = visible(now);
      const view = L.viewOf({ now, block, price: last.price, swaps: sw, settings });
      const r = L.ladderStep(state, view, { swaps: sw, settings });
      state = r.state;
      for (const e of r.events) {
        events.push(e);
        if (e.event === 'episode_open') epFrom = seen.length;
        if (e.event === 'episode_end') epFrom = null;
      }
      if (!r.action) return;
      buy(r.action, view, now, block);
    }
    throw new Error(`replay: ${MAX_DECISIONS} decisions at ${now} without settling`);
  }

  const nextDue = () => (state.episode ? ladderDueAt(state.episode, settings) : null);
  function dueUntil(limit, inclusive) {
    for (let due = nextDue(); due !== null && (inclusive ? due <= limit : due < limit); due = nextDue()) {
      decideAt(due, last.block);
      if (nextDue() === due) throw new Error(`replay: the ladder buy due at ${due} did not happen`);
    }
  }

  decideAt(w.from, last.block);
  while (i < all.length && all[i].time <= w.to) {
    const { block, time } = all[i];
    dueUntil(time, false);
    while (i < all.length && all[i].block === block) { push(all[i]); i += 1; }
    decideAt(time, block);
  }
  dueUntil(w.to, true);
  const end = L.closeRun(state, { now: w.to, block: last.block, price: last.price, swaps: visible(w.to), settings });
  state = end.state;
  events.push(...end.events);

  const inWindow = all.filter((s) => s.time > w.from && s.time <= w.to);
  let lowPrice = startPrice;
  let lowTime = w.from;
  for (const s of inWindow) if (s.price < lowPrice) { lowPrice = s.price; lowTime = s.time; }
  const spentHype = toNum(spentWei, meta.quoteDecimals);
  const tokensHeld = toNum(tokensRaw, meta.tokenDecimals);
  const valueAtLast = tokensHeld * last.price;
  return {
    buys, episodes: episodesOf(events, meta), events,
    spentHype, tokensHeld, startPrice, lastPrice: last.price, lowPrice, lowTime,
    valueAtLast, valueAtLow: tokensHeld * lowPrice, resultHype: valueAtLast - spentHype,
    pushTotalPct: buys.length ? buys[buys.length - 1].pushTotalPct : 0,
    windowSwaps: all.filter((s) => s.time >= w.from && s.time <= w.to).length,
  };
}

// The ladder runs from the events: [{ id, openedAt, openPrice, h24, triggerLevel, drawdownPctAtOpen,
// endedAt, endReason, endPrice, followerTx, buys, spentHype }].
function episodesOf(events, meta) {
  const out = [];
  for (const e of events) {
    if (e.event === 'episode_open') {
      out.push({ id: e.id, openedAt: e.now, openPrice: e.price, h24: e.h24, triggerLevel: e.triggerLevel, drawdownPctAtOpen: e.drawdownPct, endedAt: null, endReason: null, endPrice: null, followerTx: null, buys: 0, spentHype: 0 });
    } else if (e.event === 'episode_end') {
      const ep = out.find((x) => x.id === e.id);
      Object.assign(ep, { endedAt: e.now, endReason: e.reason, endPrice: e.price, followerTx: e.followerTx, buys: e.buys, spentHype: toNum(e.spentWei, meta.quoteDecimals) });
    }
  }
  return out;
}

module.exports = { BOT, trimStart, replay, episodesOf };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestReplay.test.js test/backtestPurity.test.js`

Expected: PASS, `ℹ tests 10`, `ℹ pass 10`, `ℹ fail 0`.

Then the support sim's tests (`test/supportSimLogic.test.js test/supportKey.test.js test/supportRun.test.js test/supportScenario.test.js test/supportSimDocs.test.js`, same command). Expected: `ℹ fail 0`.

Then the full suite: `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Expected: `ℹ tests 1935`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/backtest/replay.js test/backtestReplay.test.js test/backtestPurity.test.js
git commit -m "feat(backtest): the sim's ladder replayed over real swaps, each buy priced with impact.js

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Philippine time, launches, and the token pick

**Files:**
- Create: `scripts/backtest/pht.js`, `scripts/backtest/launches.js`, `scripts/backtest/pick.js`, `scripts/backtest/.gitignore`
- Create: `test/backtestPht.test.js`, `test/backtestPick.test.js`
- Modify: `test/backtestPurity.test.js` (the `PURE` line)

**Interfaces:**
- Consumes: Task 2's `CHAIN_ID`, `createChain`, `assertChainId`, `headBlock`, `sampleTimeline`; Task 3's `SWAP_TOPIC`, `decodeSwapLog` and the stub chain; Task 1's `readBacktestSettings`, `settingsTable`; `src/montra/abi.js` `FACTORY`, `ERC20`, `TOKEN`, `REGISTRY`; `src/montra/call.js` `callMany(chain, [{ to, iface, fn, args }])` → decoded results; `src/montra/registry.js` `loadAddresses(chain, registry)` → `{ factory, poolManager, ... }`; `src/config.js` `DEFAULT_REGISTRY`; `src/redact.js` `hostOnly(message)`; `src/learn/rpc.js` `scanLogs`, `MAX_BLOCKS`, `MAX_BLOCKS_INDEXED`.
- Produces:
  - `pht.js` exports `{ phtTime, phtDate, phtDateTime, phtHour, phtStamp, utcIso }`, each `(unixSeconds) → string`: `3:04:05 PM`, `Thursday, December 10, 2026`, `Dec 10, 2026, 3:04:05 PM`, `Dec 10, 3 PM`, `20261210-1504PHT`, `2026-12-10T07:04:05Z`.
  - `launches.js` exports `{ LAUNCH_TOPIC, IDS_PER_QUERY (90), decodeLaunch, isHypeQuoted, findLaunchesByPool, findLaunchByToken, describeTokens, targetOf, resolveLaunch }`:
    - A launch: `{ token, creator, poolId, quote, quoteIsCurrency0, supply, block, time, tx }`.
    - `findLaunchesByPool(chain, { factory, poolIds, toBlock })` → `Map(poolId → launch)`; `findLaunchByToken(chain, { factory, token, toBlock })` → launch or null.
    - `describeTokens(chain, { tokens })` → `[{ symbol, tokenDecimals, totalSupply, hook }]`.
    - A target (`targetOf(launch, described)`): `{ token, symbol, poolId, hook, tokenDecimals, quoteIsCurrency0, totalSupply, launchBlock, launchTime, launchTx }`. Task 7 replays a target.
    - `resolveLaunch(chain, { factory, token, toBlock })` → a target, or throws `` `${token}: no TokenLaunched from Montra's factory names this token` `` or `` `${token}: quoted in ${quote}, not HYPE: the backtest replays HYPE-quoted pools only` ``.
  - `pick.js` exports `{ PICK_FILE, PICK_WINDOW_SEC, UsageError, parseArgs, countSwapsByPool, lastSwapLog, entryOf, rankPicks, pick, writePick, readPick, describeEntry, main }`:
    - `PICK_FILE` = `scripts/backtest/out/pick.json`.
    - `readPick(side /* 'low' | 'high' */, file = PICK_FILE)` → a target (Task 7's `run.js --pick`); throws `... does not exist: run node scripts/backtest/pick.js first` or `pick.json has no <side> pick`.
    - `main(argv, env)` → exit code: 0, 2 for a usage or settings error (before any read), 1 for a failed read.

- [ ] **Step 1: Write the failing tests**

Create `test/backtestPht.test.js`:

```js
'use strict';
// PHT on a 12-hour clock (spec "Testing": the report's PHT formatting at the AM/PM and midnight edges).
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../scripts/backtest/pht');

const utc = (...a) => Date.UTC(...a) / 1000;

test('PHT midnight is 12:00:00 AM of the next day; the second before is 11:59:59 PM', () => {
  const midnight = utc(2026, 11, 9, 16, 0, 0); // 2026-12-09T16:00:00Z
  assert.equal(P.phtTime(midnight), '12:00:00 AM');
  assert.equal(P.phtDate(midnight), 'Thursday, December 10, 2026');
  assert.equal(P.phtDateTime(midnight), 'Dec 10, 2026, 12:00:00 AM');
  assert.equal(P.phtTime(midnight - 1), '11:59:59 PM');
  assert.equal(P.phtDate(midnight - 1), 'Wednesday, December 9, 2026');
  assert.equal(P.phtStamp(midnight), '20261210-0000PHT');
  assert.equal(P.utcIso(midnight), '2026-12-09T16:00:00Z');
});

test('PHT noon is 12:00:00 PM; the second before is 11:59:59 AM; an hour prints as one', () => {
  const noon = utc(2026, 11, 10, 4, 0, 0);
  assert.equal(P.phtTime(noon), '12:00:00 PM');
  assert.equal(P.phtTime(noon - 1), '11:59:59 AM');
  assert.equal(P.phtTime(noon + 3 * 3600 + 4 * 60 + 5), '3:04:05 PM');
  assert.equal(P.phtHour(noon + 3 * 3600), 'Dec 10, 3 PM');
  assert.equal(P.phtStamp(noon + 3 * 3600 + 4 * 60 + 5), '20261210-1504PHT');
});

test('every PHT string uses a plain space before AM and PM, never U+202F; a fractional second is fine', () => {
  for (const f of [P.phtTime, P.phtDate, P.phtDateTime, P.phtHour]) assert.doesNotMatch(f(utc(2026, 11, 10, 7, 4, 5)), /[\u202f\u00a0]/);
  assert.equal(P.phtTime(utc(2026, 11, 10, 7, 4, 5) + 0.5), '3:04:05 PM');
  assert.equal(P.utcIso(utc(2026, 11, 10, 7, 4, 5) + 0.5), '2026-12-10T07:04:05Z');
});
```

Create `test/backtestPick.test.js`:

```js
'use strict';
// The token pick (spec part 2): launches found by pool id or token, HYPE-quoted pools only, swaps counted
// per pool, the market cap in HYPE, the low and high picks, pick.json, and the CLI's refusals. The chain
// is the stub in test/helpers/backtestChain.js; the CLI child gets the network guard too. No network.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeBytes32String, decodeBytes32String, ZeroAddress, zeroPadValue } = require('ethers');
const { REGISTRY, TOKEN } = require('../src/montra/abi');
const { DEFAULT_REGISTRY } = require('../src/config');
const { midFromSqrt } = require('../src/market/price');
const LA = require('../scripts/backtest/launches');
const P = require('../scripts/backtest/pick');
const { readBacktestSettings } = require('../scripts/backtest/settings');
const { fakeChain, swapLog, launchLog } = require('./helpers/backtestChain');

const ROOT = path.join(__dirname, '..');
const NO_NETWORK = pathToFileURL(path.join(__dirname, 'helpers', 'noNetwork.js')).href;
const E18 = 10n ** 18n;
const ADDR = {
  factory: '0x00000000000000000000000000000000000000f1', lens: '0x00000000000000000000000000000000000000f2', router: '0x00000000000000000000000000000000000000f3',
  poolManager: '0x00000000000000000000000000000000000000f4', quoteRegistry: '0x00000000000000000000000000000000000000f5', universalRouter: '0x00000000000000000000000000000000000000f6',
  permit2: '0x00000000000000000000000000000000000000f7', quoter: '0x00000000000000000000000000000000000000f8',
};
const HOOK = '0x00000000000000000000000000000000000000b2';
const USDG = '0x00000000000000000000000000000000000000c3';
const id = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const token = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const tx = (n) => `0x${(n + 0xabc0000).toString(16).padStart(64, '0')}`;

// The registry and each token answer as Montra's do.
function contracts(tokens) {
  const out = { [DEFAULT_REGISTRY]: { iface: REGISTRY, answers: { get: (args) => [ADDR[decodeBytes32String(args[0])]], hooks: [[HOOK]] } } };
  for (const [addr, symbol, supply] of tokens) out[addr] = { iface: TOKEN, answers: { symbol: [symbol], decimals: [18], totalSupply: [supply], hook: [HOOK] } };
  return out;
}

test('the pick: the smallest and largest market cap among those with enough swaps; a tie goes to the lower address', () => {
  const c = (t, capHype, swaps48h) => ({ token: t, capHype, swaps48h });
  const r = P.rankPicks([c('0x03', 50, 200), c('0x01', 5, 99), c('0x02', 20, 100), c('0x05', 900, 1000), c('0x04', NaN, 500), c('0x06', 0, 500), c('0x00', 20, 300)], { minSwaps: 100 });
  assert.deepEqual(r.ranked.map((x) => x.token), ['0x00', '0x02', '0x03', '0x05']);
  assert.equal(r.low.token, '0x00');
  assert.equal(r.high.token, '0x05');
  const one = P.rankPicks([c('0x07', 3, 100)], { minSwaps: 100 });
  assert.equal(one.low, one.high);
  assert.deepEqual(P.rankPicks([], { minSwaps: 1 }), { low: null, high: null, ranked: [] });
});

test('swaps per pool: one PoolManager-wide scan, 10,000 blocks a query, counted from the start time, with each pool\'s newest swap', async () => {
  const s = (poolId, block, logIndex = 0) => swapLog({ poolManager: ADDR.poolManager, poolId, block, logIndex, time: 1_700_000_000 + block, tx: tx(block * 10 + logIndex), amount0: -E18, amount1: E18, sqrtPriceX96: 1000n << 96n, liquidity: 1n });
  const chain = fakeChain({ head: 30_000, timeOf: (n) => 1_700_000_000 + n, logs: [s(id(1), 4_000), s(id(1), 6_000), s(id(1), 24_000, 2), s(id(1), 24_000, 1), s(id(2), 15_000), s(id(3), 5_999)] });
  const pools = await P.countSwapsByPool(chain, { poolManager: ADDR.poolManager, fromBlock: 0, toBlock: 25_000, sinceSec: 1_700_005_000, timeline: null });
  assert.deepEqual([...pools.values()].map((p) => [p.poolId, p.swaps, Number(p.last.blockNumber), Number(p.last.logIndex)]).sort(), [[id(1), 3, 24_000, 2], [id(2), 1, 15_000, 0], [id(3), 1, 5_999, 0]]);
  const ranges = chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => [Number(r.params[0].fromBlock), Number(r.params[0].toBlock), r.params[0].topics.length]);
  assert.deepEqual(ranges, [[0, 9_999, 1], [10_000, 19_999, 1], [20_000, 25_000, 1]]);
});

test('launches by pool id: 90 ids a query, newest first, each group stopping once all its pools are found; only HYPE-quoted pools count', async () => {
  const ids = Array.from({ length: 95 }, (_, i) => id(i + 1));
  const logs = ids.slice(0, 94).map((p, i) => launchLog({ factory: ADDR.factory, token: token(i + 1), poolId: p, quote: i === 93 ? USDG : ZeroAddress, block: i < 90 ? 300_000 : 100_000, time: 1_700_000_000 + i, tx: tx(i) }));
  const chain = fakeChain({ head: 350_000, logs });
  const found = await LA.findLaunchesByPool(chain, { factory: ADDR.factory, poolIds: ids, toBlock: 350_000 });
  assert.equal(found.size, 94, 'the 95th pool has no launch: not Montra\'s');
  assert.deepEqual(found.get(id(1)), { token: token(1), creator: `0x${'22'.repeat(20)}`, poolId: id(1), quote: ZeroAddress, quoteIsCurrency0: true, supply: 10n ** 27n, block: 300_000, time: 1_700_000_000, tx: tx(0) });
  assert.equal(LA.isHypeQuoted(found.get(id(1))), true);
  assert.equal(LA.isHypeQuoted(found.get(id(94))), false);
  const queries = chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => [r.params[0].topics[3].length, Number(r.params[0].fromBlock), Number(r.params[0].toBlock)]);
  assert.deepEqual(queries, [
    [90, 250_001, 350_000], // the first 90, all found in the newest range
    [5, 250_001, 350_000], [5, 150_001, 250_000], [5, 50_001, 150_000], [5, 0, 50_000], // the last 5: one is never found
  ]);
});

test('one token\'s launch: found by its token topic, refused when unknown or not HYPE-quoted, described by batched reads', async () => {
  const logs = [
    launchLog({ factory: ADDR.factory, token: token(1), poolId: id(1), quote: ZeroAddress, block: 120_000, time: 1_700_120_000, tx: tx(1) }),
    launchLog({ factory: ADDR.factory, token: token(2), poolId: id(2), quote: USDG, quoteIsCurrency0: false, block: 130_000, time: 1_700_130_000, tx: tx(2) }),
  ];
  const chain = fakeChain({ head: 200_000, logs, contracts: contracts([[token(1), 'AAA', 10n ** 27n]]) });
  const t = await LA.resolveLaunch(chain, { factory: ADDR.factory, token: token(1).toUpperCase().replace('0X', '0x'), toBlock: 200_000 });
  assert.deepEqual(t, { token: token(1), symbol: 'AAA', poolId: id(1), hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 120_000, launchTime: 1_700_120_000, launchTx: tx(1) });
  const topic = chain.requests.find((r) => r.method === 'eth_getLogs').params[0].topics[1];
  assert.equal(topic, zeroPadValue(token(1), 32));
  await assert.rejects(LA.resolveLaunch(chain, { factory: ADDR.factory, token: token(2), toBlock: 200_000 }), /quoted in 0x0+c3, not HYPE/);
  await assert.rejects(LA.resolveLaunch(chain, { factory: ADDR.factory, token: token(9), toBlock: 200_000 }), /no TokenLaunched from Montra's factory names this token/);
});

test('pick(): busy HYPE-quoted Montra pools only, capped by their newest swap\'s mid times the supply; an override replaces a side', async () => {
  const head = 400_000;
  const timeOf = (n) => 1_700_000_000 + n; // one block a second
  const sqrtA = 1000n << 96n; // mid 1e-6
  const sqrtB = BigInt(Math.round(Math.sqrt(1e5))) << 96n; // mid about 1e-5
  const sqrtC = 100n << 96n; // mid 1e-4
  const logs = [];
  const swaps = (poolId, sqrt, blocks) => blocks.forEach((b, k) => logs.push(swapLog({ poolManager: ADDR.poolManager, poolId, block: b, time: timeOf(b), tx: tx(b), amount0: -E18, amount1: E18, sqrtPriceX96: k === blocks.length - 1 ? sqrt : 7n << 96n, liquidity: 1n })));
  swaps(id(1), sqrtA, [225_000, 240_000, 250_000, 260_000]); // A: the first is before the 48 h
  swaps(id(2), sqrtB, [241_000, 251_000, 261_000]);
  swaps(id(3), sqrtC, [242_000, 252_000, 262_000]); // C: quoted in USDG
  swaps(id(4), sqrtC, [243_000, 253_000, 263_000]); // D: no Montra launch
  swaps(id(5), sqrtC, [244_000, 254_000]); // E: too few swaps
  logs.push(
    launchLog({ factory: ADDR.factory, token: token(1), poolId: id(1), quote: ZeroAddress, block: 50_000, time: timeOf(50_000), tx: tx(1) }),
    launchLog({ factory: ADDR.factory, token: token(2), poolId: id(2), quote: ZeroAddress, block: 60_000, time: timeOf(60_000), tx: tx(2) }),
    launchLog({ factory: ADDR.factory, token: token(3), poolId: id(3), quote: USDG, quoteIsCurrency0: false, block: 70_000, time: timeOf(70_000), tx: tx(3) }),
    launchLog({ factory: ADDR.factory, token: token(5), poolId: id(5), quote: ZeroAddress, block: 80_000, time: timeOf(80_000), tx: tx(5) }),
  );
  const chain = fakeChain({ head, timeOf, logs, contracts: contracts([[token(1), 'AAA', 10n ** 27n], [token(2), 'BBB', 10n ** 27n], [token(5), 'EEE', 10n ** 27n]]) });
  const settings = readBacktestSettings({ BT_MIN_SWAPS: '3' });
  const r = await P.pick({ chain, settings });
  assert.deepEqual([r.pools, r.busy, r.candidates], [5, 4, 2]);
  assert.equal(r.low.token, token(1));
  assert.equal(r.low.swaps48h, 3);
  assert.equal(r.low.price, midFromSqrt(sqrtA, { quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 }));
  assert.equal(r.low.capHype, r.low.price * 1e9);
  assert.ok(Math.abs(r.low.capHype - 1000) < 1e-6);
  assert.deepEqual([r.high.token, r.high.symbol, r.high.hook, r.high.launchBlock, r.high.launchTime], [token(2), 'BBB', HOOK, 60_000, timeOf(60_000)]);
  assert.equal(r.settings.BT_MIN_SWAPS, 3);
  assert.equal(r.calls, chain.calls);
  // An override: E has too few swaps for the pick, but the owner may still choose it.
  const o = await P.pick({ chain, settings, overrides: { low: token(5), high: null } });
  assert.deepEqual([o.low.token, o.low.swaps48h, o.low.override, o.high.token], [token(5), 2, true, token(2)]);
});

test('pick.json: written with bigints as strings, read back as run.js replays a side; a missing side or file is refused', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-pick-'));
  try {
    const file = path.join(tmp, 'out', 'pick.json');
    const low = { token: token(1), symbol: 'AAA', poolId: id(1), hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 5, launchTime: 1_700_000_005, launchTx: tx(1), swaps48h: 120, price: 1e-6, priceBlock: 9, capHype: 1000 };
    P.writePick({ low, high: null }, file);
    assert.match(fs.readFileSync(file, 'utf8'), /"totalSupply": "1000000000000000000000000000"/);
    assert.deepEqual(P.readPick('low', file), { token: token(1), symbol: 'AAA', poolId: id(1), hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 5, launchTime: 1_700_000_005, launchTx: tx(1) });
    assert.throws(() => P.readPick('high', file), /pick\.json has no high pick/);
    assert.throws(() => P.readPick('low', path.join(tmp, 'none.json')), /does not exist: run node scripts\/backtest\/pick\.js first/);
    assert.match(P.describeEntry('low', low), /^pick: low cap  AAA  0x0+1\n {6}pool 0x0+1\n {6}cap 1,000 HYPE, 120 swaps in the last 48 h, launched Nov 15, 2023, 6:13:25 AM PHT$/);
    assert.match(P.describeEntry('high', null), /none/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the CLI refuses bad arguments and bad settings before it reads anything', () => {
  for (const [argv, re] of [
    [['--bogus'], /unknown argument "--bogus"/], [['--low'], /--low needs a token address, got nothing/], [['--high', 'xyz'], /--high needs a token address, got "xyz"/],
    [['--low', token(1), '--low', token(2)], /--low given twice/],
  ]) assert.throws(() => P.parseArgs(argv), (err) => err instanceof P.UsageError && re.test(err.message), argv.join(' '));
  assert.deepEqual(P.parseArgs(['--high', token(1).toUpperCase().replace('0X', '0x')]), { low: null, high: token(1) });
  for (const [argv, env, re] of [[['--bogus'], {}, /unknown argument/], [[], { BT_MIN_SWAPS: '0' }, /BT_MIN_SWAPS: must be at least 1/]]) {
    const r = spawnSync(process.execPath, ['--import', NO_NETWORK, path.join(ROOT, 'scripts', 'backtest', 'pick.js'), ...argv], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000 });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, re);
    assert.match(r.stderr, /usage: node scripts\/backtest\/pick\.js/);
    assert.equal(r.stdout, '', 'nothing was read');
  }
});
```

In `test/backtestPurity.test.js`, replace:

```js
const PURE = ['scripts/backtest/settings.js', 'scripts/backtest/window.js', 'scripts/backtest/replay.js'];
```

with:

```js
const PURE = ['scripts/backtest/settings.js', 'scripts/backtest/window.js', 'scripts/backtest/replay.js', 'scripts/backtest/pht.js'];
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestPht.test.js test/backtestPick.test.js test/backtestPurity.test.js`

Expected: FAIL, `ℹ tests 4`, `ℹ fail 3`: `Error: Cannot find module '../scripts/backtest/pht'`, `Error: Cannot find module '../scripts/backtest/launches'`, and the first purity test with the child's `Error: Cannot find module './scripts/backtest/pht.js'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/backtest/pht.js`:

```js
'use strict';
// Philippine time (PHT: Asia/Manila, UTC+8, no daylight saving) on a 12-hour clock, for everything the
// backtest prints. Intl in Node 20 and later puts a narrow no-break space (U+202F) before AM and PM; it
// is printed as a plain space, so a CSV or a terminal shows it as one. Pure.
const ZONE = 'Asia/Manila';
const fmt = (opts) => new Intl.DateTimeFormat('en-US', { timeZone: ZONE, hour12: true, ...opts });
const TIME = fmt({ hour: 'numeric', minute: '2-digit', second: '2-digit' });
const DATE = fmt({ weekday: 'long', month: 'long', day: 'numeric', year: 'numeric' });
const DATE_TIME = fmt({ month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit' });
const HOUR_OF = fmt({ month: 'short', day: 'numeric', hour: 'numeric' });
const OFFSET_SEC = 8 * 3600;

const plain = (s) => s.replace(/[\u202f\u00a0]/g, ' ');
const at = (sec) => new Date(sec * 1000);

const phtTime = (sec) => plain(TIME.format(at(sec))); // 3:04:05 PM
const phtDate = (sec) => plain(DATE.format(at(sec))); // Thursday, December 10, 2026
const phtDateTime = (sec) => plain(DATE_TIME.format(at(sec))); // Dec 10, 2026, 3:04:05 PM
const phtHour = (sec) => plain(HOUR_OF.format(at(sec))); // Dec 10, 3 PM
const utcIso = (sec) => at(Math.floor(sec)).toISOString().replace('.000Z', 'Z'); // 2026-12-10T07:04:05Z

// A folder-safe stamp of a PHT time, to the minute: 20261210-1504PHT.
function phtStamp(sec) {
  const d = at(Math.floor(sec) + OFFSET_SEC);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}-${p(d.getUTCHours())}${p(d.getUTCMinutes())}PHT`;
}

module.exports = { phtTime, phtDate, phtDateTime, phtHour, phtStamp, utcIso };
```

Create `scripts/backtest/launches.js`:

```js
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
```

Create `scripts/backtest/pick.js`:

```js
#!/usr/bin/env node
'use strict';
// The token pick (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 2 and decision 2):
//
//   node scripts/backtest/pick.js [--low <token address>] [--high <token address>]
//
// Counts every pool's swaps over the last 48 h (one PoolManager-wide Swap scan), finds the launches of
// the pools with at least BT_MIN_SWAPS of them (the factory's TokenLaunched by pool id), keeps the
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
const { findLaunchesByPool, resolveLaunch, describeTokens, isHypeQuoted, targetOf } = require('./launches');
const { readBacktestSettings, settingsTable } = require('./settings');
const { phtDateTime } = require('./pht');

const OUT_DIR = path.join(__dirname, 'out');
const PICK_FILE = path.join(OUT_DIR, 'pick.json');
const PICK_WINDOW_SEC = 48 * 3600; // the spec's "swaps over the last 48 h"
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

// Swaps per pool over [fromBlock, toBlock], counted from sinceSec on (the log's time, else the coarse
// lookup's), with one PoolManager-wide Swap scan: no indexed topic, so 10,000 blocks a query. →
// Map(poolId → { poolId, swaps, last: the pool's newest Swap log }).
async function countSwapsByPool(chain, { poolManager, fromBlock, toBlock, sinceSec, timeline }) {
  const pools = new Map();
  await scanLogs(chain, {
    address: poolManager, topics: [SWAP_TOPIC], fromBlock, toBlock, maxBlocks: MAX_BLOCKS,
    onRange: (logs) => {
      for (const log of logs) {
        const time = log.blockTimestamp ? num(log.blockTimestamp) : timeline.timeAt(num(log.blockNumber));
        if (time < sinceSec) continue;
        const poolId = lower(log.topics[1]);
        const p = pools.get(poolId) || { poolId, swaps: 0, last: null };
        p.swaps += 1;
        if (!p.last || num(log.blockNumber) > num(p.last.blockNumber) || (num(log.blockNumber) === num(p.last.blockNumber) && num(log.logIndex) > num(p.last.logIndex))) p.last = log;
        pools.set(poolId, p);
      }
    },
  });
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

// A pick: the target (launches.js targetOf) with its swaps in the last 48 h, its mid now (from its newest
// swap) and its market cap in HYPE (the mid times the total supply).
function entryOf(target, { swaps, last }) {
  const s = decodeSwapLog(last, { quoteIsCurrency0: target.quoteIsCurrency0, quoteDecimals: 18, tokenDecimals: target.tokenDecimals });
  return { ...target, swaps48h: swaps, price: s.price, priceBlock: s.block, capHype: s.price * toNum(target.totalSupply, target.tokenDecimals) };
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
  const pools = await countSwapsByPool(chain, { poolManager: addresses.poolManager, fromBlock, toBlock: head.number, sinceSec, timeline });
  const busy = [...pools.values()].filter((p) => p.swaps >= settings.minSwaps);
  log(`pick: ${pools.size} pools swapped, ${busy.length} of them at least ${settings.minSwaps} times; finding their launches`);
  const launches = await findLaunchesByPool(chain, { factory: addresses.factory, poolIds: busy.map((p) => p.poolId), toBlock: head.number });
  const hype = busy.filter((p) => launches.has(p.poolId) && isHypeQuoted(launches.get(p.poolId)));
  const described = hype.length ? await describeTokens(chain, { tokens: hype.map((p) => launches.get(p.poolId).token) }) : [];
  const candidates = hype.map((p, i) => entryOf(targetOf(launches.get(p.poolId), described[i]), p));
  const ranked = rankPicks(candidates, settings);
  const picks = { low: ranked.low, high: ranked.high };
  for (const side of ['low', 'high']) {
    if (!overrides[side]) continue;
    const target = await resolveLaunch(chain, { factory: addresses.factory, token: overrides[side], toBlock: head.number });
    const counted = pools.get(target.poolId);
    const last = counted ? counted.last : await lastSwapLog(chain, { poolManager: addresses.poolManager, poolId: target.poolId, toBlock: head.number });
    if (!last) throw new Error(`${target.token}: its pool has never swapped`);
    picks[side] = { ...entryOf(target, { swaps: counted ? counted.swaps : 0, last }), override: true };
  }
  return {
    pickedAt: head.time, head, host: chain.host, settings: settingsTable(settings),
    pools: pools.size, busy: busy.length, candidates: candidates.length, low: picks.low, high: picks.high, calls: chain.calls,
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
    `pick: ${name}  ${e.symbol}  ${e.token}${e.override ? '  (your choice)' : ''}`,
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

module.exports = { PICK_FILE, PICK_WINDOW_SEC, UsageError, parseArgs, countSwapsByPool, lastSwapLog, entryOf, rankPicks, pick, writePick, readPick, describeEntry, main };
```

Create `scripts/backtest/.gitignore`:

```gitignore
# What the backtest writes: pick.json and one folder per replay (backtest.json, swaps.csv, the HTML and the PDF).
out/
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestPht.test.js test/backtestPick.test.js test/backtestPurity.test.js`

Expected: PASS, `ℹ tests 12`, `ℹ pass 12`, `ℹ fail 0`.

Then the full suite: `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Expected: `ℹ tests 1945`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/backtest/pht.js scripts/backtest/launches.js scripts/backtest/pick.js scripts/backtest/.gitignore test/backtestPht.test.js test/backtestPick.test.js test/backtestPurity.test.js
git commit -m "feat(backtest): PHT clock, Montra launch lookups and the low/high cap pick

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: The report and the run

**Files:**
- Create: `scripts/backtest/report.js`, `scripts/backtest/run.js`
- Create: `test/backtestReport.test.js`, `test/backtestRun.test.js`

**Interfaces:**
- Consumes: `supportLogic.js` `minuteCloses(points, fromMinute, toMinute)` → `[{ minute, close }]`, `rollingHigh`, `MINUTE`; Task 1's `readBacktestSettings`, `settingsTable`; Task 2's `CHAIN_ID`, `createChain`, `assertChainId`, `headBlock`, `sampleTimeline`; Task 3's `readSwaps`, `refineSpan`, the stub chain; Task 4's `findWindow`; Task 5's `replay` and its result; Task 6's `pht.js`, `resolveLaunch`, a target, `PICK_FILE`, `readPick`; `src/montra/registry.js` `loadAddresses`; `src/config.js` `DEFAULT_REGISTRY`; `src/redact.js` `hostOnly`.
- Produces:
  - `report.js` exports `{ LIMITS, COLORS, DETAIL_LEAD_SEC, endText, csvOf, minuteTriggers, chartSvg, buildReport, hourlyRows, htmlOf, findChrome, printPdf, writeReport }`:
    - `LIMITS`: the spec's three sentences, frozen. Task 8's docs test reads them.
    - `csvOf({ swaps, buys })` → CSV text with the header `time_pht,time_utc,block,log_index,who,side,hype,tokens,price_after,run,buy,impact_bps,push_pct,tx`.
    - `minuteTriggers(closes, { fromMinute, toMinute, windowMin, triggerPct })` → `[{ minute, level }]`.
    - `chartSvg({ closes, triggers, buys, from, to, width, height })` → an SVG string.
    - `buildReport({ target, settings, window, result, swaps, host, head, calls })` → `{ token, symbol, poolId, hook, launchBlock, launchTime, chainId, host, head, calls, settings /* settingsTable */, window, result, swaps /* the window's real swaps: { time, block, logIndex, tx, side, hype, tokens, price } */, chart: { closes, triggers }, limits }`.
    - `htmlOf(report)` → the HTML document.
    - `findChrome(env, { exists, platform })` → `{ bin, why }`.
    - `printPdf({ bin, htmlFile, pdfFile, spawn })` → `{ ok, why }`.
    - `writeReport({ report, outRoot, chrome, spawn })` → `{ dir, json, csv, html, pdf, pdfSkipped }`.
  - `run.js` exports `{ OUT_DIR, UsageError, parseArgs, runBacktest, main }`:
    - `parseArgs(argv)` → `{ token, pick }`, exactly one set.
    - `runBacktest({ chain, addresses, target, settings, head, outRoot, chrome, log })` → `{ report, files }`.
    - `main(argv, env, { pickFile, outRoot })` → exit code: 0, 2 for a usage, settings or pick-file error (before any read), 1 for a failed read.

- [ ] **Step 1: Write the failing tests**

Create `test/backtestReport.test.js`:

```js
'use strict';
// The report (spec part 6): swaps.csv, the chart, backtest-PHT.html with the limits and the sections in
// the spec's order, the browser lookup and the PDF print (with a stub in place of the browser), and the
// output folder in a temporary directory. No network, no browser.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');
const RP = require('../scripts/backtest/report');
const R = require('../scripts/backtest/replay');
const { readBacktestSettings } = require('../scripts/backtest/settings');
const { midFromSqrt } = require('../src/market/price');
const { sqrtForMid } = require('./helpers/backtestChain');

const H = 3600;
const T0 = 20428 * 86400; // 2025-12-06T00:00:00Z, 8:00 AM PHT
const META = { quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 };
const SETTINGS = readBacktestSettings({});
const D = T0 + 25 * H + 120; // the dump, an hour into the window
const WINDOW = {
  warmFrom: T0, from: T0 + 24 * H, to: T0 + 72 * H, anchor: { time: D, block: D - T0 + 1, price: 0.6, drawdownPct: 40 },
  deepest: { time: D, block: D - T0 + 1, price: 0.6, high: 1, highTime: D - 60, drawdownPct: 40 }, reachedTrigger: true, shift: 'none', historyFrom: T0, historyTo: T0 + 72 * H,
};
const TARGET = { token: '0x00000000000000000000000000000000000000a1', symbol: 'DIP', poolId: `0x${'07'.repeat(32)}`, hook: '0x00000000000000000000000000000000000000b2', tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 1, launchTime: T0, launchTx: `0x${'ab'.repeat(32)}` };

let n = 0;
// A real swap at `time` leaving the mid at `price`, one block a second (chain order is time order).
function sw(time, price, { side = 'sell', hype = 1 } = {}) {
  n += 1;
  const sqrtPriceX96 = sqrtForMid(price);
  return { block: time - T0 + 1, logIndex: 0, time, timeExact: true, tx: `0x${n.toString(16).padStart(64, '0')}`, side, poolQuoteHype: hype, tokens: hype / price, price: midFromSqrt(sqrtPriceX96, META), sqrtPriceX96, liquidity: 10n ** 21n, lpFeePips: 0, feePips: 30000, feeRaw: null };
}
const flat = (from, to, price, every) => { const out = []; for (let t = from; t <= to; t += every) out.push(sw(t, price)); return out; };
// Flat at 1, a dump to 0.6, flat at 0.6 an hour apart: ten buys five minutes apart, then max_buys.
const SWAPS = [...flat(T0, T0 + 25 * H, 1, 600), sw(D, 0.6, { hype: 5 }), ...flat(D + H, T0 + 72 * H, 0.6, H)];
const RESULT = R.replay({ swaps: SWAPS, window: WINDOW, settings: SETTINGS.ladder, meta: META });
const report = (over = {}) => RP.buildReport({ target: { ...TARGET, ...over }, settings: SETTINGS, window: WINDOW, result: RESULT, swaps: SWAPS, host: 'https://rpc.example.com', head: { number: 999, time: T0 + 80 * H }, calls: 42 });

test('swaps.csv: every real swap and the bot\'s buys by time, PHT and UTC, a block\'s real swaps before the bot\'s buy, quoted as needed', () => {
  const s = { time: T0 + 60, block: 61, logIndex: 2, tx: '0xaa', side: 'sell', hype: 1.5, tokens: 3, price: 0.5 };
  const b = { time: T0 + 60, block: 61, n: 1, hypeIn: 0.1, tokensOut: 0.19, priceAfter: 0.51, episode: 'E1', buyN: 1, impactBps: 12.5, pushPct: 2 };
  const later = { ...s, time: T0 + 120, block: 121, logIndex: 0, tx: '0xbb', side: 'buy' };
  const csv = RP.csvOf({ swaps: [later, s], buys: [b] });
  assert.deepEqual(csv.split('\n'), [
    'time_pht,time_utc,block,log_index,who,side,hype,tokens,price_after,run,buy,impact_bps,push_pct,tx',
    '"Dec 6, 2025, 8:01:00 AM",2025-12-06T00:01:00Z,61,2,outside,sell,1.5,3,0.5,,,,,0xaa',
    '"Dec 6, 2025, 8:01:00 AM",2025-12-06T00:01:00Z,61,,bot (replayed),buy,0.1,0.19,0.51,E1,1,12.5,2,',
    '"Dec 6, 2025, 8:02:00 AM",2025-12-06T00:02:00Z,121,0,outside,buy,1.5,3,0.5,,,,,0xbb',
    '',
  ]);
});

test('the chart: the trigger level is the rolling high\'s at each minute\'s last second; price, trigger and buys drawn, no NaN', () => {
  const pts = [sw(T0 + 30, 1), sw(T0 + 200, 1.4), sw(T0 + 205, 0.9), sw(T0 + 900, 0.5), sw(T0 + 1300, 0.7)];
  const closes = L.minuteCloses(pts, Math.floor(T0 / 60) - 20, Math.floor((T0 + 1500) / 60));
  const fromMinute = Math.floor(T0 / 60);
  const toMinute = fromMinute + 25;
  const t = RP.minuteTriggers(closes, { fromMinute, toMinute, windowMin: 10, triggerPct: 35 });
  assert.equal(t.length, toMinute - fromMinute + 1);
  for (const { minute, level } of t) assert.equal(level, L.rollingHigh(pts, minute * 60 + 59, 600).high * (1 - 35 / 100), `minute ${minute - fromMinute}`);
  const r = report();
  const svg = RP.chartSvg({ closes: r.chart.closes, triggers: r.chart.triggers, buys: r.result.buys, from: WINDOW.from, to: WINDOW.to });
  assert.ok(!/NaN|Infinity|undefined/.test(svg));
  assert.match(svg, /<polyline class="price" fill="none" stroke="#257de0" stroke-width="2"/);
  assert.match(svg, /<polyline class="trigger" fill="none" stroke="#f47230" stroke-width="1.5" stroke-dasharray="5 4"/);
  assert.equal(svg.match(/<circle class="buy" [^>]*fill="#00b894" stroke="#ffffff"/g).length, 10);
  assert.match(svg, />Dec 8, 2 AM</, 'a PHT hour label every 6 hours');
  const one = RP.chartSvg({ closes: [{ minute: fromMinute, close: 2 }], triggers: [], buys: [], from: T0, to: T0 + H });
  assert.ok(!/NaN|Infinity/.test(one), 'a flat price draws too');
});

test('buildReport: the window\'s real swaps, the settings by their BT_* names, the chart from the window\'s start, the limits; no clock', () => {
  const r = report();
  assert.deepEqual([r.symbol, r.token, r.chainId, r.host, r.calls], ['DIP', TARGET.token, 99901, 'https://rpc.example.com', 42]);
  assert.equal(r.settings.BT_DUMP_TRIGGER_PCT, 35);
  assert.equal(r.settings.BT_WINDOW_H, 48);
  assert.equal(r.swaps.length, SWAPS.filter((s) => s.time >= WINDOW.from && s.time <= WINDOW.to).length);
  assert.deepEqual(Object.keys(r.swaps[0]), ['time', 'block', 'logIndex', 'tx', 'side', 'hype', 'tokens', 'price']);
  assert.equal(r.chart.closes[0].minute, WINDOW.from / 60);
  assert.equal(r.chart.triggers[0].minute, WINDOW.from / 60);
  assert.equal(r.chart.triggers[0].level, SWAPS[0].price * (1 - 35 / 100));
  assert.equal(r.result.buys.length, 10);
  assert.deepEqual(r.result.episodes.map((e) => e.endReason), ['max_buys']);
  assert.deepEqual(r.limits, [
    'The replay can\'t know how real traders would have reacted to the bot\'s buys.',
    'The bot\'s own price push is not carried into later trades (it is shown per buy).',
    'Market cap is in HYPE (no USD price source is read).',
  ]);
  assert.deepEqual(report(), r, 'the same inputs build the same report');
});

test('the HTML: the limits, the sections in order, every bot buy and run, the run\'s swaps from an hour before it, the other hours summarised, all escaped', () => {
  const html = RP.htmlOf(report({ symbol: '<b>&"x' }));
  for (const l of RP.LIMITS) assert.ok(html.includes(l), l);
  const order = ['1. Summary', '2. Price', '3. The bot\'s buys', '4. Ladder runs', '5. The real swaps during each run', '6. Hourly summary of the rest of the window', '7. Settings'];
  const at = order.map((h) => html.indexOf(`<h2>${h}</h2>`));
  assert.ok(at.every((i) => i > 0), 'every section is there');
  assert.deepEqual([...at].sort((a, b) => a - b), at, 'in order');
  assert.ok(!html.includes('<b>&"x'), 'the symbol is escaped');
  assert.ok(html.includes('&lt;b&gt;&amp;&quot;x'));
  assert.equal((html.match(/<tr class="bot">/g) || []).length, 20, 'ten buys in their table, ten in the run\'s swaps');
  assert.match(html, /it ended because the 10-buy cap was reached/);
  const detail = html.slice(html.indexOf('<h2>5.'), html.indexOf('<h2>6.'));
  assert.match(detail, /Dec 7, 2025, 8:02:00 AM to 9:47:00 AM PHT/, 'from an hour before the opening (9:02 AM) to the run\'s end');
  assert.equal((detail.match(/>outside</g) || []).length, 7, 'the six flat swaps of the hour before, and the dump');
  const hourly = html.slice(html.indexOf('<h2>6.'), html.indexOf('<h2>7.'));
  assert.equal((hourly.match(/<tr><td class="time">/g) || []).length, 46, '48 hours less the two the run\'s detail covers');
  assert.match(html, /BT_LADDER_STOP_BELOW_PCT<\/td><td class="num">0 \(off\)/);
  assert.match(html, /all times Philippine time \(PHT\)/);
});

test('the browser: CHROME_BIN when set (refused when missing), else Chrome before Edge in their usual places, else none with the reason', () => {
  const has = (...paths) => (p) => paths.includes(p);
  assert.deepEqual(RP.findChrome({ CHROME_BIN: 'D:/c/chrome.exe' }, { exists: has('D:/c/chrome.exe'), platform: 'win32' }), { bin: 'D:/c/chrome.exe', why: null });
  assert.deepEqual(RP.findChrome({ CHROME_BIN: 'D:/none.exe' }, { exists: has('C:/Program Files/Google/Chrome/Application/chrome.exe'), platform: 'win32' }), { bin: null, why: 'CHROME_BIN (D:/none.exe) does not exist' });
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
  const chrome = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
  assert.deepEqual(RP.findChrome({}, { exists: has(edge, chrome), platform: 'win32' }), { bin: chrome, why: null });
  assert.deepEqual(RP.findChrome({ CHROME_BIN: ' ' }, { exists: has(edge), platform: 'win32' }), { bin: edge, why: null });
  assert.deepEqual(RP.findChrome({}, { exists: has('/usr/bin/chromium'), platform: 'linux' }), { bin: '/usr/bin/chromium', why: null });
  assert.deepEqual(RP.findChrome({}, { exists: () => false, platform: 'darwin' }), { bin: null, why: 'no Chrome or Edge found (set CHROME_BIN to one)' });
});

test('printPdf: headless, no header or footer, a throwaway profile removed afterwards; a failed print says why', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-print-'));
  try {
    const htmlFile = path.join(tmp, 'r.html');
    const pdfFile = path.join(tmp, 'r.pdf');
    fs.writeFileSync(htmlFile, '<p>x</p>');
    const seen = [];
    const ok = RP.printPdf({ bin: 'chrome', htmlFile, pdfFile, spawn: (bin, args) => { seen.push({ bin, args, profile: fs.existsSync(args[3].slice('--user-data-dir='.length)) }); fs.writeFileSync(pdfFile, '%PDF'); return { status: 0 }; } });
    assert.deepEqual(ok, { ok: true, why: null });
    const { bin, args, profile } = seen[0];
    assert.equal(bin, 'chrome');
    assert.deepEqual(args.slice(0, 3), ['--headless=new', '--disable-gpu', '--no-pdf-header-footer']);
    assert.match(args[3], /^--user-data-dir=.*bt-chrome-/);
    assert.equal(profile, true, 'the profile existed while the browser ran');
    assert.equal(fs.existsSync(args[3].slice('--user-data-dir='.length)), false, 'and is gone after');
    assert.deepEqual(args.slice(4), [`--print-to-pdf=${pdfFile}`, pathToFileURL(htmlFile).href]);
    fs.rmSync(pdfFile);
    assert.deepEqual(RP.printPdf({ bin: 'c', htmlFile, pdfFile, spawn: () => ({ status: 3 }) }), { ok: false, why: 'the browser exited with 3' });
    assert.deepEqual(RP.printPdf({ bin: 'c', htmlFile, pdfFile, spawn: () => ({ error: new Error('ENOENT') }) }), { ok: false, why: 'the browser did not run: ENOENT' });
    assert.deepEqual(RP.printPdf({ bin: 'c', htmlFile, pdfFile, spawn: () => ({ status: 0 }) }), { ok: false, why: 'the browser wrote no PDF' });
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('writeReport: out/<symbol>-<window start, PHT>/ with the JSON (bigints as strings), the CSV, the HTML, and the PDF or why it was skipped', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-report-'));
  try {
    const r = report({ symbol: 'DI/P' });
    const skipped = RP.writeReport({ report: r, outRoot: tmp, chrome: { bin: null, why: 'no Chrome or Edge found (set CHROME_BIN to one)' } });
    assert.equal(skipped.dir, path.join(tmp, 'DI_P-20251207-0800PHT'));
    assert.deepEqual(fs.readdirSync(skipped.dir).sort(), ['backtest-PHT.html', 'backtest.json', 'swaps.csv']);
    assert.deepEqual([skipped.pdf, skipped.pdfSkipped], [null, 'no Chrome or Edge found (set CHROME_BIN to one)']);
    const json = JSON.parse(fs.readFileSync(skipped.json, 'utf8'));
    assert.equal(json.result.buys[0].hypeWei, '100000000000000000');
    assert.equal(json.chart, undefined, 'the chart\'s points are not kept');
    assert.deepEqual(json.limits, RP.LIMITS);
    assert.equal(fs.readFileSync(skipped.csv, 'utf8').trim().split('\n').length, 1 + r.swaps.length + 10);
    const printed = RP.writeReport({ report: r, outRoot: tmp, chrome: { bin: 'chrome', why: null }, spawn: (bin, args) => { fs.writeFileSync(args[4].slice('--print-to-pdf='.length), '%PDF'); return { status: 0 }; } });
    assert.deepEqual([printed.pdf, printed.pdfSkipped], [path.join(skipped.dir, 'backtest-PHT.pdf'), null]);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
```

Create `test/backtestRun.test.js`:

```js
'use strict';
// The backtest's CLI (spec part 6): its arguments, its refusals before it reads anything, and one whole
// run on the stub chain (test/helpers/backtestChain.js): five days of a pool's swaps, some logs with no
// time, the hook's fees paired, a dump, ten ladder buys, the report written to a temporary directory
// with the PDF skipped. No network, no browser.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const assert = require('node:assert/strict');
const RUN = require('../scripts/backtest/run');
const { readBacktestSettings } = require('../scripts/backtest/settings');
const { fakeChain, swapLog, feeLog, sqrtForMid } = require('./helpers/backtestChain');

const ROOT = path.join(__dirname, '..');
const NO_NETWORK = pathToFileURL(path.join(__dirname, 'helpers', 'noNetwork.js')).href;
const TOKEN = '0x00000000000000000000000000000000000000a1';
const HOOK = '0x00000000000000000000000000000000000000b2';
const POOL_MANAGER = '0x00000000000000000000000000000000000000f4';
const POOL = `0x${'07'.repeat(32)}`;
const E18 = 10n ** 18n;
const T0 = 20428 * 86400; // block 0's time; one block a second
const H = 3600;
const tx = (n) => `0x${n.toString(16).padStart(64, '0')}`;

test('arguments: exactly one of --token <address> and --pick low|high', () => {
  assert.deepEqual(RUN.parseArgs(['--token', TOKEN.toUpperCase().replace('0X', '0x')]), { token: TOKEN, pick: null });
  assert.deepEqual(RUN.parseArgs(['--pick', 'high']), { token: null, pick: 'high' });
  for (const [argv, re] of [
    [[], /give one of --token and --pick/], [['--token', TOKEN, '--pick', 'low'], /give one of --token and --pick/],
    [['--token'], /--token needs a token address, got nothing/], [['--token', '0x12'], /--token needs a token address, got "0x12"/],
    [['--pick', 'mid'], /--pick needs low or high, got "mid"/], [['--pick', 'low', '--pick', 'high'], /--pick given twice/],
    [['--token', TOKEN, '--token', TOKEN], /--token given twice/], [['--bogus'], /unknown argument "--bogus"/],
  ]) assert.throws(() => RUN.parseArgs(argv), (err) => err instanceof RUN.UsageError && re.test(err.message), argv.join(' '));
});

test('the CLI refuses bad arguments, bad settings and a missing pick before it reads anything', async (t) => {
  for (const [argv, env, re] of [
    [['--pick', 'mid'], {}, /--pick needs low or high/],
    [['--token', TOKEN], { BT_WINDOW_H: '12' }, /BT_WINDOW_H: must be above 12/],
    [['--token', TOKEN], { BT_LADDER_MAX_BUYS: '1.5' }, /BT_LADDER_MAX_BUYS/],
    [['--token', TOKEN], { BT_BOGUS: '1' }, /BT_BOGUS: not a backtest setting/],
  ]) {
    const r = spawnSync(process.execPath, ['--import', NO_NETWORK, path.join(ROOT, 'scripts', 'backtest', 'run.js'), ...argv], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000 });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, re);
    assert.doesNotMatch(r.stderr, /SIM_/);
    assert.match(r.stderr, /usage: node scripts\/backtest\/run\.js --token <token address> \| --pick low\|high/);
    assert.equal(r.stdout, '', 'nothing was read');
  }
  const errors = [];
  t.mock.method(console, 'error', (m) => { errors.push(m); });
  t.mock.method(console, 'log', () => { throw new Error('nothing is printed before a read'); });
  const code = await RUN.main(['--pick', 'low'], {}, { pickFile: path.join(os.tmpdir(), 'bt-no-such-dir', 'pick.json') });
  assert.equal(code, 2);
  assert.match(errors[0], /pick\.json does not exist: run node scripts\/backtest\/pick\.js first/);
});

// Five days of a pool's swaps, every 600 blocks: flat at 1, a dump to 0.5 three days and an hour in,
// held two hours, flat at 1 again. Every swap a sell of 1 HYPE with its hook fee (3%) in a
// FeeAccrued just before it; every fifth Swap log has no time.
function chainOf() {
  const head = 5 * 86400;
  const D = 3 * 86400 + H;
  const logs = [];
  for (let b = 600; b <= head; b += 600) {
    const price = b >= D && b < D + 2 * H ? 0.5 : 1;
    const hash = tx(b);
    logs.push(feeLog({ hook: HOOK, poolId: POOL, block: b, logIndex: 0, time: T0 + b, tx: hash, zeroForOne: false, fee: 3n * 10n ** 16n }));
    logs.push(swapLog({ poolManager: POOL_MANAGER, poolId: POOL, block: b, logIndex: 1, time: b % 3000 === 0 ? undefined : T0 + b, tx: hash, amount0: E18, amount1: -BigInt(Math.round(1e18 / price)), sqrtPriceX96: sqrtForMid(price), liquidity: 10n ** 21n }));
  }
  return { chain: fakeChain({ head, timeOf: (n) => T0 + n, logs }), head: { number: head, time: T0 + head }, D: T0 + D };
}

test('a whole run on the stub chain: the window around the dump, ten buys then max_buys, the JSON and CSV written, the PDF skipped with the reason', async () => {
  const { chain, head, D } = chainOf();
  const target = { token: TOKEN, symbol: 'DIP', poolId: POOL, hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 500, launchTime: T0 + 500, launchTx: tx(500) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-run-'));
  try {
    const lines = [];
    const { report, files } = await RUN.runBacktest({
      chain, addresses: { poolManager: POOL_MANAGER }, target, settings: readBacktestSettings({}), head, outRoot: tmp,
      chrome: { bin: null, why: 'no Chrome or Edge found (set CHROME_BIN to one)' }, log: (m) => lines.push(m),
    });
    assert.deepEqual([report.window.anchor.time, report.window.from, report.window.to, report.window.warmFrom, report.window.shift], [D, D - 12 * H, D + 36 * H, D - 36 * H, 'none']);
    assert.deepEqual(report.result.buys.map((b) => b.time), Array.from({ length: 10 }, (_, k) => D + 300 * k));
    assert.ok(report.result.buys.every((b) => b.feePips === 30000 && b.hypeIn === 0.1));
    assert.deepEqual(report.result.episodes.map((e) => [e.openedAt, e.endedAt, e.endReason, e.buys]), [[D, D + 2700, 'max_buys', 10]]);
    assert.equal(report.result.windowSwaps, 48 * 6 + 1);
    assert.equal(report.calls, chain.calls);
    // Reads only: the stub's limits held (100,000 blocks a Swap query), and only blocks and logs were asked for.
    assert.deepEqual([...new Set(chain.requests.map((r) => r.method))].sort(), ['eth_getBlockByNumber', 'eth_getLogs']);
    const swapQueries = chain.requests.filter((r) => r.method === 'eth_getLogs' && r.params[0].address === POOL_MANAGER);
    assert.deepEqual(swapQueries.map((r) => Number(r.params[0].fromBlock)), [500, 100_500, 200_500, 300_500, 400_500]);
    const feeQueries = chain.requests.filter((r) => r.method === 'eth_getLogs' && r.params[0].address === HOOK);
    const span = [D - 37 * H - T0, D + 37 * H - T0]; // the warm-up and the window, an hour either side
    assert.deepEqual(feeQueries.map((r) => [Number(r.params[0].fromBlock), Number(r.params[0].toBlock)]), [[span[0], span[0] + 99_999], [span[0] + 100_000, span[0] + 199_999], [span[0] + 200_000, span[1]]], 'the hook\'s fees are read over the replayed span only');
    assert.deepEqual([files.pdf, files.pdfSkipped], [null, 'no Chrome or Edge found (set CHROME_BIN to one)']);
    assert.deepEqual(fs.readdirSync(files.dir).sort(), ['backtest-PHT.html', 'backtest.json', 'swaps.csv']);
    assert.equal(JSON.parse(fs.readFileSync(files.json, 'utf8')).window.from, D - 12 * H);
    assert.equal(fs.readFileSync(files.csv, 'utf8').trim().split('\n').length, 1 + 48 * 6 + 1 + 10);
    assert.match(lines.join('\n'), /the window is Dec 8, 2025, 9:00:00 PM to Dec 10, 2025, 9:00:00 PM PHT/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestReport.test.js test/backtestRun.test.js`

Expected: FAIL, `ℹ tests 2`, `ℹ fail 2`: `Error: Cannot find module '../scripts/backtest/report'` and `Error: Cannot find module '../scripts/backtest/run'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/backtest/report.js`:

```js
'use strict';
// The backtest's report (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 6): in
// scripts/backtest/out/<symbol>-<window start>/, backtest.json (settings, window, result), swaps.csv
// (every real swap in the window and the bot's buys, PHT and UTC) and backtest-PHT.pdf, printed by
// headless Chrome (or Edge) from backtest-PHT.html as the support sim's run report was. A missing browser
// is reported, and the JSON and CSV are still written. The builders (csvOf, chartSvg, buildReport,
// htmlOf) are pure; writeReport writes the files and printPdf runs the browser.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const { minuteCloses, MINUTE } = require('../fork-sim/supportLogic');
const { settingsTable } = require('./settings');
const { phtTime, phtDate, phtDateTime, phtHour, phtStamp, utcIso } = require('./pht');

// Stated in every report (spec "Limits stated in every report").
const LIMITS = Object.freeze([
  'The replay can\'t know how real traders would have reacted to the bot\'s buys.',
  'The bot\'s own price push is not carried into later trades (it is shown per buy).',
  'Market cap is in HYPE (no USD price source is read).',
]);
const DETAIL_LEAD_SEC = 3600; // each ladder run's swaps are listed from 1 h before it opened
const HOUR = 3600;
// The chart's colours: the price, the trigger level (dashed too) and the bot's buys (ringed markers),
// with text in ink. Checked for colour-blind separation; the buys are also listed in a table.
const COLORS = Object.freeze({ price: '#257de0', trigger: '#f47230', buy: '#00b894', ink: '#191919', muted: '#666666', grid: '#e3e6eb' });

const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
const sig = (x) => (x === null || x === undefined || !Number.isFinite(x) ? '—' : Number(x).toPrecision(5));
const hype = (x) => Number(x).toFixed(4);
const tokens = (x) => (Number(x) >= 1000 ? Math.round(Number(x)).toLocaleString('en-US') : Number(x).toPrecision(4));
const pct = (x) => `${Number(x).toFixed(1)}%`;
const csvField = (v) => {
  const s = v === null || v === undefined ? '' : String(v);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

// Why a ladder run ended, in words that follow "it ended because".
function endText(reason, table) {
  return {
    followed: 'an outside buyer followed',
    recovered: 'the price recovered above the trigger level',
    stop_below: 'the price fell past the deepest-drop stop',
    max_buys: `the ${table.BT_LADDER_MAX_BUYS}-buy cap was reached`,
    budget: `the ${table.BT_LADDER_MAX_HYPE} HYPE budget was reached`,
    run_end: 'the window ended',
  }[reason] || reason;
}

// swaps.csv: every real swap of the window and the bot's buys, by time (a block's real swaps before the
// bot's buy decided after it). rows: the report's swaps ({ time, block, logIndex, tx, side, hype, tokens,
// price }); buys: replay's.
function csvOf({ swaps, buys }) {
  const head = ['time_pht', 'time_utc', 'block', 'log_index', 'who', 'side', 'hype', 'tokens', 'price_after', 'run', 'buy', 'impact_bps', 'push_pct', 'tx'];
  const rows = [
    ...swaps.map((s) => ({ key: [s.time, 0, s.block, s.logIndex], cells: [phtDateTime(s.time), utcIso(s.time), s.block, s.logIndex, 'outside', s.side, s.hype, s.tokens, s.price, '', '', '', '', s.tx] })),
    ...buys.map((b) => ({ key: [b.time, 1, b.block, b.n], cells: [phtDateTime(b.time), utcIso(b.time), b.block, '', 'bot (replayed)', 'buy', b.hypeIn, b.tokensOut, b.priceAfter, b.episode, b.buyN, b.impactBps, b.pushPct, ''] })),
  ].sort((a, b) => a.key[0] - b.key[0] || a.key[1] - b.key[1] || a.key[2] - b.key[2] || a.key[3] - b.key[3]);
  return `${[head, ...rows.map((r) => r.cells)].map((r) => r.map(csvField).join(',')).join('\n')}\n`;
}

// The trigger level at each minute of [fromMinute, toMinute]: the highest 1-minute close of the minutes
// that began less than windowMin minutes before the minute's end, times (1 - triggerPct / 100), as the
// ladder's view reads it at that minute's last second. closes: minuteCloses' output, warm-up included.
function minuteTriggers(closes, { fromMinute, toMinute, windowMin, triggerPct }) {
  const byMinute = new Map(closes.map((c) => [c.minute, c.close]));
  const out = [];
  const dq = [];
  let head = 0;
  let pushed = fromMinute - windowMin;
  for (let m = fromMinute; m <= toMinute; m += 1) {
    while (pushed < m) {
      pushed += 1;
      if (!byMinute.has(pushed)) continue;
      const c = byMinute.get(pushed);
      while (dq.length > head && byMinute.get(dq[dq.length - 1]) <= c) dq.pop();
      dq.push(pushed);
    }
    while (dq.length > head && dq[head] <= m - windowMin) head += 1;
    if (dq.length > head) out.push({ minute: m, level: byMinute.get(dq[head]) * (1 - triggerPct / 100) });
  }
  return out;
}

// The price chart, an inline SVG: the 1-minute closes, the trigger level (dashed) and the bot's buys
// (ringed dots at the price each was made at), over [from, to], with price and PHT hour labels.
function chartSvg({ closes, triggers, buys, from, to, width = 720, height = 260 }) {
  const pad = { l: 64, r: 12, t: 10, b: 28 };
  const values = [...closes.map((c) => c.close), ...triggers.map((t) => t.level), ...buys.map((b) => b.priceBefore)].filter((v) => Number.isFinite(v));
  let lo = Math.min(...values);
  let hi = Math.max(...values);
  if (!(hi > lo)) { lo *= 0.9; hi = hi * 1.1 || 1; }
  const span = hi - lo;
  lo -= span * 0.05;
  hi += span * 0.05;
  const x = (t) => pad.l + ((t - from) / (to - from)) * (width - pad.l - pad.r);
  const y = (v) => pad.t + ((hi - v) / (hi - lo)) * (height - pad.t - pad.b);
  const f = (n) => n.toFixed(1);
  const line = (pts) => pts.map(([t, v]) => `${f(x(t))},${f(y(v))}`).join(' ');
  const grid = [];
  for (let k = 0; k <= 4; k += 1) {
    const v = lo + ((hi - lo) * k) / 4;
    grid.push(`<line x1="${pad.l}" x2="${width - pad.r}" y1="${f(y(v))}" y2="${f(y(v))}" stroke="${COLORS.grid}" stroke-width="0.75"/>`
      + `<text x="${pad.l - 6}" y="${f(y(v) + 3)}" text-anchor="end" font-size="8" fill="${COLORS.muted}">${esc(v.toPrecision(3))}</text>`);
  }
  for (let t = Math.ceil(from / (6 * HOUR)) * 6 * HOUR; t <= to - (to - from) * 0.04; t += 6 * HOUR) {
    grid.push(`<line x1="${f(x(t))}" x2="${f(x(t))}" y1="${pad.t}" y2="${height - pad.b}" stroke="${COLORS.grid}" stroke-width="0.75"/>`
      + `<text x="${f(x(t))}" y="${height - pad.b + 12}" text-anchor="middle" font-size="8" fill="${COLORS.muted}">${esc(phtHour(t))}</text>`);
  }
  const priceLine = `<polyline class="price" fill="none" stroke="${COLORS.price}" stroke-width="2" stroke-linejoin="round" points="${line(closes.map((c) => [c.minute * MINUTE, c.close]))}"/>`;
  const triggerLine = `<polyline class="trigger" fill="none" stroke="${COLORS.trigger}" stroke-width="1.5" stroke-dasharray="5 4" points="${line(triggers.map((t) => [t.minute * MINUTE, t.level]))}"/>`;
  const dots = buys.map((b) => `<circle class="buy" cx="${f(x(b.time))}" cy="${f(y(b.priceBefore))}" r="4" fill="${COLORS.buy}" stroke="#ffffff" stroke-width="2"/>`).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" role="img" aria-label="Price, trigger level and the bot's buys over the window">`
    + `${grid.join('')}<line x1="${pad.l}" x2="${width - pad.r}" y1="${height - pad.b}" y2="${height - pad.b}" stroke="${COLORS.muted}" stroke-width="0.75"/>`
    + `${triggerLine}${priceLine}${dots}</svg>`;
}

// Everything the report shows, from run.js's pieces. target: launches.js targetOf's shape. settings:
// readBacktestSettings'. window: findWindow's. result: replay's. swaps: the history replay ran on. head:
// { number, time }. → a plain object (bigints kept; toJson writes them as strings).
function buildReport({ target, settings, window: w, result, swaps, host, head, calls }) {
  const table = settingsTable(settings);
  const inWindow = swaps.filter((s) => s.time >= w.from && s.time <= w.to)
    .map((s) => ({ time: s.time, block: s.block, logIndex: s.logIndex, tx: s.tx, side: s.side, hype: s.poolQuoteHype, tokens: s.tokens, price: s.price }));
  const points = swaps.filter((s) => s.time <= w.to);
  const closesAll = minuteCloses(points, Math.floor(w.warmFrom / MINUTE), Math.floor(w.to / MINUTE));
  const fromMinute = Math.floor(w.from / MINUTE);
  const toMinute = Math.floor(w.to / MINUTE);
  return {
    token: target.token, symbol: target.symbol, poolId: target.poolId, hook: target.hook, launchBlock: target.launchBlock, launchTime: target.launchTime,
    chainId: 99901, host, head, calls, settings: table,
    window: { warmFrom: w.warmFrom, from: w.from, to: w.to, anchor: w.anchor, deepest: w.deepest, reachedTrigger: w.reachedTrigger, shift: w.shift },
    result: {
      buys: result.buys, episodes: result.episodes, spentHype: result.spentHype, tokensHeld: result.tokensHeld, startPrice: result.startPrice,
      lastPrice: result.lastPrice, lowPrice: result.lowPrice, lowTime: result.lowTime, valueAtLast: result.valueAtLast, valueAtLow: result.valueAtLow,
      resultHype: result.resultHype, pushTotalPct: result.pushTotalPct, windowSwaps: result.windowSwaps,
    },
    swaps: inWindow,
    chart: {
      closes: closesAll.filter((c) => c.minute >= fromMinute),
      triggers: minuteTriggers(closesAll, { fromMinute, toMinute, windowMin: Math.round(settings.ladder.dumpWindowH * 60), triggerPct: settings.ladder.dumpTriggerPct }),
    },
    limits: LIMITS,
  };
}

// The hours of [from, to) not covered by a ladder run's detail (from 1 h before it opened to its end):
// [{ start, swaps, buys, sells, hypeBought, hypeSold, open, low, high, close }]. Prices carry over an
// hour with no swap.
function hourlyRows(report) {
  const { from, to } = report.window;
  const ranges = report.result.episodes.map((e) => [e.openedAt - DETAIL_LEAD_SEC, e.endedAt]);
  const rows = [];
  let close = report.result.startPrice;
  for (let start = Math.floor(from / HOUR) * HOUR; start < to; start += HOUR) {
    const end = start + HOUR;
    const inHour = report.swaps.filter((s) => s.time >= start && s.time < end);
    const open = close;
    let low = open;
    let high = open;
    for (const s of inHour) { low = Math.min(low, s.price); high = Math.max(high, s.price); close = s.price; }
    if (ranges.some(([a, b]) => start < b && end > a)) continue;
    const buys = inHour.filter((s) => s.side === 'buy');
    const sells = inHour.filter((s) => s.side === 'sell');
    rows.push({ start, swaps: inHour.length, buys: buys.length, sells: sells.length, hypeBought: buys.reduce((a, s) => a + s.hype, 0), hypeSold: sells.reduce((a, s) => a + s.hype, 0), open, low, high, close });
  }
  return rows;
}

function htmlOf(report) {
  const r = report.result;
  const w = report.window;
  const t = report.settings;
  const runRows = r.episodes.map((e) => `<tr><td><b>${esc(e.id)}</b></td><td class="time">${phtTime(e.openedAt)}</td><td class="time">${phtTime(e.endedAt)}</td><td class="num">${e.buys}</td><td class="num">${hype(e.spentHype)}</td><td class="num">${pct(e.drawdownPctAtOpen)}</td><td>${esc(endText(e.endReason, t))}${e.followerTx ? ` <span class="mono">(${esc(e.followerTx.slice(0, 10))}…)</span>` : ''}</td></tr>`).join('\n');
  const buyRows = r.buys.map((b) => `<tr class="bot"><td class="num">${b.n}</td><td class="time">${phtTime(b.time)}</td><td>${esc(b.episode)} #${b.buyN}</td><td class="num">${hype(b.hypeIn)}</td><td class="num">${tokens(b.tokensOut)}</td><td class="num">${sig(b.priceBefore)}</td><td class="num">${sig(b.priceAfter)}</td><td class="num">${b.impactBps.toFixed(1)}</td><td class="num">${b.pushPct.toFixed(3)}%</td><td class="num">${b.pushTotalPct.toFixed(3)}%</td></tr>`).join('\n');
  const detail = r.episodes.map((e) => {
    const from = e.openedAt - DETAIL_LEAD_SEC;
    const rows = [
      ...report.swaps.filter((s) => s.time >= from && s.time <= e.endedAt).map((s) => ({ time: s.time, k: 0, html: `<tr><td class="time">${phtTime(s.time)}</td><td>outside</td><td class="side ${s.side}">${s.side.toUpperCase()}</td><td class="num">${hype(s.hype)}</td><td class="num">${tokens(s.tokens)}</td><td class="num">${sig(s.price)}</td><td class="mono">${esc(s.tx.slice(0, 12))}…</td></tr>` })),
      ...r.buys.filter((b) => b.episode === e.id).map((b) => ({ time: b.time, k: 1, html: `<tr class="bot"><td class="time">${phtTime(b.time)}</td><td>bot (replayed) ${esc(b.episode)} #${b.buyN}</td><td class="side buy">BUY</td><td class="num">${hype(b.hypeIn)}</td><td class="num">${tokens(b.tokensOut)}</td><td class="num">${sig(b.priceAfter)}</td><td class="dim">no transaction</td></tr>` })),
    ].sort((a, b) => a.time - b.time || a.k - b.k);
    return `<h3>Every real swap during run ${esc(e.id)} <span class="dim">(${phtDateTime(from)} to ${phtTime(e.endedAt)} PHT; it ended because ${esc(endText(e.endReason, t))})</span></h3>
<table><thead><tr><th>Time (PHT)</th><th>Who</th><th>Side</th><th class="num">HYPE</th><th class="num">Tokens</th><th class="num">Price after</th><th>Tx</th></tr></thead><tbody>
${rows.map((x) => x.html).join('\n') || '<tr><td colspan="7" class="dim">no swap</td></tr>'}
</tbody></table>`;
  }).join('\n');
  const hours = hourlyRows(report).map((h) => `<tr><td class="time">${esc(phtHour(h.start))}</td><td class="num">${h.swaps}</td><td class="num">${h.buys}</td><td class="num">${h.sells}</td><td class="num">${hype(h.hypeBought)}</td><td class="num">${hype(h.hypeSold)}</td><td class="num">${sig(h.open)}</td><td class="num">${sig(h.low)}</td><td class="num">${sig(h.high)}</td><td class="num">${sig(h.close)}</td></tr>`).join('\n');
  const settingsRows = Object.entries(t).map(([k, v]) => `<tr><td class="mono">${esc(k)}</td><td class="num">${esc(v)}${k === 'BT_LADDER_STOP_BELOW_PCT' && v === 0 ? ' (off)' : ''}</td></tr>`).join('\n');
  const result = r.resultHype;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Dip-buy ladder backtest: ${esc(report.symbol)} (PHT)</title>
<style>
@page { size: A4; margin: 14mm 12mm; }
* { box-sizing: border-box; }
body { font-family: "Segoe UI", Arial, sans-serif; font-size: 9pt; color: ${COLORS.ink}; margin: 0; }
h1 { font-size: 17pt; margin: 0 0 2pt; }
h2 { font-size: 11.5pt; margin: 14pt 0 5pt; padding-bottom: 3pt; border-bottom: 1.5pt solid ${COLORS.ink}; break-after: avoid; }
h3 { font-size: 9.5pt; margin: 10pt 0 4pt; break-after: avoid; }
p { margin: 3pt 0 5pt; line-height: 1.4; }
.sub { color: ${COLORS.muted}; margin: 0 0 10pt; }
.cards { display: grid; grid-template-columns: repeat(4, 1fr); gap: 6pt; margin: 8pt 0 6pt; }
.card { border: 0.75pt solid #d5d9e0; border-radius: 4pt; padding: 6pt 8pt; }
.card .k { font-size: 7.5pt; color: ${COLORS.muted}; text-transform: uppercase; letter-spacing: 0.4pt; }
.card .v { font-size: 13pt; font-weight: 600; margin-top: 2pt; font-variant-numeric: tabular-nums; }
.card .v small { font-size: 8pt; font-weight: 400; color: ${COLORS.muted}; }
.note-box { background: #f4f6f9; border-left: 3pt solid #8a94a6; padding: 6pt 9pt; margin: 6pt 0; }
.note-box ul { margin: 2pt 0 0 14pt; padding: 0; }
table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; }
thead { display: table-header-group; }
th { text-align: left; font-weight: 600; font-size: 7.5pt; text-transform: uppercase; letter-spacing: 0.3pt; color: ${COLORS.muted}; border-bottom: 1pt solid ${COLORS.ink}; padding: 3pt 4pt; }
td { padding: 2.4pt 4pt; border-bottom: 0.5pt solid ${COLORS.grid}; vertical-align: top; }
tr { break-inside: avoid; }
td.num, th.num { text-align: right; white-space: nowrap; }
td.time { white-space: nowrap; }
td.side { font-weight: 700; font-size: 8pt; }
td.side.buy { color: #11734b; } td.side.sell { color: #b3261e; }
tr.bot td { background: #e6f7f2; }
.pos { color: #11734b; font-weight: 600; } .neg { color: #b3261e; font-weight: 600; }
.dim { color: #7a8290; font-weight: 400; } .mono { font-family: Consolas, monospace; font-size: 8.3pt; }
.legend { font-size: 8pt; color: ${COLORS.muted}; margin: 2pt 0 4pt; }
.legend span { display: inline-block; width: 14pt; height: 0; vertical-align: 3pt; margin: 0 4pt 0 10pt; }
.legend .dot { width: 8pt; height: 8pt; border-radius: 50%; vertical-align: 0; background: ${COLORS.buy}; }
.foot { margin-top: 12pt; font-size: 7.5pt; color: #7a8290; border-top: 0.5pt solid #d5d9e0; padding-top: 5pt; }
</style></head><body>
<h1>Dip-buy ladder backtest: ${esc(report.symbol)}</h1>
<div class="sub">Montra token <span class="mono">${esc(report.token)}</span> on Elysium (chain ${report.chainId}) · window ${phtDateTime(w.from)} to ${phtDateTime(w.to)} · all times Philippine time (PHT)</div>

<div class="cards">
  <div class="card"><div class="k">Bot buys</div><div class="v">${r.buys.length} <small>in ${r.episodes.length} ladder run${r.episodes.length === 1 ? '' : 's'}</small></div></div>
  <div class="card"><div class="k">HYPE spent</div><div class="v">${hype(r.spentHype)}</div></div>
  <div class="card"><div class="k">Tokens held</div><div class="v">${tokens(r.tokensHeld)}</div></div>
  <div class="card"><div class="k">Result at the last price</div><div class="v ${result >= 0 ? 'pos' : 'neg'}">${result >= 0 ? '+' : '−'}${hype(Math.abs(result))} <small>HYPE</small></div></div>
</div>

<h2>1. Summary</h2>
<p>The window is the ${Math.round((w.to - w.from) / HOUR)} hours around ${esc(report.symbol)}'s deepest fall from its rolling ${t.BT_DUMP_WINDOW_H} h high in the history read: <b>${pct(w.deepest.drawdownPct)}</b> below ${sig(w.deepest.high)} HYPE, at ${phtDateTime(w.deepest.time)} PHT. ${w.reachedTrigger ? `The price first reached the trigger level (${t.BT_DUMP_TRIGGER_PCT}% below the high) on the way down at ${phtDateTime(w.anchor.time)} PHT, and the window starts 12 hours before that` : `The price never reached the trigger level (${t.BT_DUMP_TRIGGER_PCT}% below the high), so the window starts 12 hours before the deepest point`}${w.shift === 'none' ? '' : `, shifted ${w.shift} to stay inside the history`}. The ${t.BT_DUMP_WINDOW_H} hours before it were replayed too, unscored, so the rolling high is right from its first second.</p>
<p>The bot spent <b>${hype(r.spentHype)} HYPE</b> on ${r.buys.length} buys and holds <b>${tokens(r.tokensHeld)}</b> tokens. At the window's last price (${sig(r.lastPrice)} HYPE) they are worth <b>${hype(r.valueAtLast)} HYPE</b>; at its lowest (${sig(r.lowPrice)} HYPE, ${phtDateTime(r.lowTime)} PHT) ${hype(r.valueAtLow)} HYPE. Its buys would have pushed the price up ${r.pushTotalPct.toFixed(3)}% in all. ${r.windowSwaps} real swaps traded in the window.</p>
<div class="note-box"><b>Limits.</b><ul>${LIMITS.map((l) => `<li>${esc(l)}</li>`).join('')}</ul></div>

<h2>2. Price</h2>
<div class="legend"><span style="border-top: 2pt solid ${COLORS.price}"></span>Price (1-minute closes, HYPE a token)<span style="border-top: 2pt dashed ${COLORS.trigger}"></span>Trigger level (${t.BT_DUMP_TRIGGER_PCT}% below the rolling ${t.BT_DUMP_WINDOW_H} h high)<span class="dot"></span>Bot buy (replayed, at the price it was made at)</div>
${chartSvg({ closes: report.chart.closes, triggers: report.chart.triggers, buys: r.buys, from: w.from, to: w.to })}

<h2>3. The bot's buys</h2>
<table><thead><tr><th class="num">#</th><th>Time (PHT)</th><th>Run</th><th class="num">HYPE in</th><th class="num">Tokens out</th><th class="num">Price before</th><th class="num">Price after</th><th class="num">Impact (bps)</th><th class="num">Push</th><th class="num">Push, all</th></tr></thead><tbody>
${buyRows || '<tr><td colspan="10" class="dim">The ladder made no buy in this window.</td></tr>'}
</tbody></table>
<p>Each buy is priced on the pool as the last real swap left it, with Montra's two fees. "Push" is how far the buy alone would have lifted the price; it is not carried into the real swaps after it.</p>

<h2>4. Ladder runs</h2>
<table><thead><tr><th>Run</th><th>Opened</th><th>Ended</th><th class="num">Buys</th><th class="num">HYPE</th><th class="num">Drop at open</th><th>How it ended</th></tr></thead><tbody>
${runRows || '<tr><td colspan="7" class="dim">No ladder run opened in this window.</td></tr>'}
</tbody></table>

<h2>5. The real swaps during each run</h2>
${detail || '<p class="dim">No ladder run, so no detail.</p>'}

<h2>6. Hourly summary of the rest of the window</h2>
<table><thead><tr><th>Hour (PHT)</th><th class="num">Swaps</th><th class="num">Buys</th><th class="num">Sells</th><th class="num">HYPE bought</th><th class="num">HYPE sold</th><th class="num">Open</th><th class="num">Low</th><th class="num">High</th><th class="num">Close</th></tr></thead><tbody>
${hours || '<tr><td colspan="10" class="dim">Every hour is in a run\'s detail above.</td></tr>'}
</tbody></table>

<h2>7. Settings</h2>
<table><thead><tr><th>Setting</th><th class="num">Value</th></tr></thead><tbody>
${settingsRows}
</tbody></table>

<div class="foot">Pool <span class="mono">${esc(report.poolId)}</span> · read from ${esc(report.host)} (read-only) up to block ${report.head.number} (${phtDateTime(report.head.time)} PHT) in ${report.calls} calls · ${esc(phtDate(w.from))}. Every swap with PHT and UTC times and its transaction is in swaps.csv; the settings, window and result in backtest.json.</div>
</body></html>`;
}

// The browser to print with: CHROME_BIN when set, else Chrome's or Edge's usual place. → { bin, why }:
// bin null when there is none, why saying so.
const BROWSERS = Object.freeze({
  win32: ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe', 'C:/Program Files/Microsoft/Edge/Application/msedge.exe'],
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'],
});
function findChrome(env = process.env, { exists = fs.existsSync, platform = process.platform } = {}) {
  const set = env.CHROME_BIN === undefined || env.CHROME_BIN === null ? '' : String(env.CHROME_BIN).trim();
  if (set) return exists(set) ? { bin: set, why: null } : { bin: null, why: `CHROME_BIN (${set}) does not exist` };
  const bin = (BROWSERS[platform] || []).find((p) => exists(p)) || null;
  return bin ? { bin, why: null } : { bin: null, why: 'no Chrome or Edge found (set CHROME_BIN to one)' };
}

// Prints htmlFile to pdfFile with headless Chrome or Edge, on a throwaway profile. → { ok, why }.
function printPdf({ bin, htmlFile, pdfFile, spawn = spawnSync }) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-chrome-'));
  try {
    const r = spawn(bin, ['--headless=new', '--disable-gpu', '--no-pdf-header-footer', `--user-data-dir=${profile}`, `--print-to-pdf=${pdfFile}`, pathToFileURL(htmlFile).href], { stdio: 'ignore', timeout: 120_000 });
    if (r.error) return { ok: false, why: `the browser did not run: ${r.error.message}` };
    if (r.status !== 0) return { ok: false, why: `the browser exited with ${r.status}` };
    if (!fs.existsSync(pdfFile)) return { ok: false, why: 'the browser wrote no PDF' };
    return { ok: true, why: null };
  } finally {
    fs.rmSync(profile, { recursive: true, force: true });
  }
}

// JSON with bigints as decimal strings.
const toJson = (value) => JSON.stringify(value, (k, v) => (typeof v === 'bigint' ? v.toString() : v), 2);

// Writes the report's folder: out/<symbol>-<window start, PHT>/ with backtest.json, swaps.csv,
// backtest-PHT.html and, when a browser is found, backtest-PHT.pdf. chrome: findChrome's answer.
// → { dir, json, csv, html, pdf (null when skipped), pdfSkipped (why, or null) }.
function writeReport({ report, outRoot, chrome, spawn = spawnSync }) {
  const dir = path.join(outRoot, `${String(report.symbol).replace(/[^A-Za-z0-9_-]/g, '_')}-${phtStamp(report.window.from)}`);
  fs.mkdirSync(dir, { recursive: true });
  const files = { dir, json: path.join(dir, 'backtest.json'), csv: path.join(dir, 'swaps.csv'), html: path.join(dir, 'backtest-PHT.html'), pdf: null, pdfSkipped: null };
  const { chart, ...kept } = report;
  fs.writeFileSync(files.json, `${toJson(kept)}\n`);
  fs.writeFileSync(files.csv, csvOf({ swaps: report.swaps, buys: report.result.buys }));
  fs.writeFileSync(files.html, htmlOf(report));
  if (!chrome.bin) {
    files.pdfSkipped = chrome.why;
    return files;
  }
  const pdf = path.join(dir, 'backtest-PHT.pdf');
  const printed = printPdf({ bin: chrome.bin, htmlFile: files.html, pdfFile: pdf, spawn });
  if (printed.ok) files.pdf = pdf; else files.pdfSkipped = printed.why;
  return files;
}

module.exports = { LIMITS, COLORS, DETAIL_LEAD_SEC, endText, csvOf, minuteTriggers, chartSvg, buildReport, hourlyRows, htmlOf, findChrome, printPdf, writeReport };
```

Create `scripts/backtest/run.js`:

```js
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
const { resolveLaunch } = require('./launches');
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
// none), the window, the span made exact with the hook's fees, the replay, the report. target:
// launches.js targetOf's shape. addresses: the registry's. head: { number, time }. chrome: findChrome's.
// → { report, files: writeReport's answer }.
async function runBacktest({ chain, addresses, target, settings, head, outRoot = OUT_DIR, chrome = findChrome(), log = () => {} }) {
  const meta = { quoteIsCurrency0: target.quoteIsCurrency0, quoteDecimals: 18, tokenDecimals: target.tokenDecimals };
  const timeline = await sampleTimeline(chain, { toBlock: head.number });
  const lookFrom = head.time - settings.lookbackDays * DAY;
  const fromBlock = Math.max(target.launchBlock || 0, timeline.blockAt(lookFrom - HOUR));
  log(`backtest: reading ${target.symbol}'s swaps from block ${fromBlock} to ${head.number}`);
  const read = await readSwaps(chain, { poolManager: addresses.poolManager, poolId: target.poolId, meta, fromBlock, toBlock: head.number, timeline });
  const history = read.filter((s) => s.time >= lookFrom);
  const w = findWindow(history, { dumpWindowH: settings.ladder.dumpWindowH, dumpTriggerPct: settings.ladder.dumpTriggerPct, windowH: settings.windowH });
  log(`backtest: ${history.length} swaps; the window is ${phtDateTime(w.from)} to ${phtDateTime(w.to)} PHT`);
  const swaps = await refineSpan(chain, { swaps: history, fromSec: w.warmFrom, toSec: w.to, hook: target.hook, poolId: target.poolId });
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
    console.log(`backtest: ${r.buys.length} buys in ${r.episodes.length} ladder runs, ${r.spentHype.toFixed(4)} HYPE spent, ${r.tokensHeld.toFixed(2)} tokens held, worth ${r.valueAtLast.toFixed(4)} HYPE at the last price`);
    console.log(`backtest: wrote ${path.relative(process.cwd(), files.dir)} (${chain.calls} calls to ${chain.host})`);
    if (files.pdfSkipped) console.log(`backtest: no PDF: ${files.pdfSkipped}; the HTML is there to print`);
    return 0;
  } catch (err) {
    console.error(`backtest: ${hostOnly(err.message)}`);
    return 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

module.exports = { OUT_DIR, UsageError, parseArgs, runBacktest, main };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestReport.test.js test/backtestRun.test.js`

Expected: PASS, `ℹ tests 10`, `ℹ pass 10`, `ℹ fail 0`.

Then the full suite: `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Expected: `ℹ tests 1955`, `ℹ fail 0`.

- [ ] **Step 5: Commit**

```bash
git add scripts/backtest/report.js scripts/backtest/run.js test/backtestReport.test.js test/backtestRun.test.js
git commit -m "feat(backtest): run.js and the report: JSON, CSV, chart and PHT PDF

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: The README, pinned to the code

**Files:**
- Create: `scripts/backtest/README.md`
- Create: `test/backtestDocs.test.js`

**Interfaces:**
- Consumes: Task 1's `SETTINGS`; Task 2's `ALLOWED_METHODS`, `CHAIN_ID`, `PER_SEC`, `BATCH`; Task 7's `LIMITS`.
- Produces: `scripts/backtest/README.md`, whose settings table rows are exactly `` | `BT_NAME` | default | `` in `SETTINGS` order (`0 (off)` for `BT_LADDER_STOP_BELOW_PCT`).

- [ ] **Step 1: Write the failing test**

Create `test/backtestDocs.test.js`:

```js
'use strict';
// The backtest's README (spec "Hard lines" and "Limits stated in every report"): its settings table is
// the code's, row for row and in order; it states the report's limits as the report does, the client's
// method allowlist as the client has it, the commands, and the outputs. Reads the README only.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { SETTINGS } = require('../scripts/backtest/settings');
const { LIMITS } = require('../scripts/backtest/report');
const { ALLOWED_METHODS, CHAIN_ID, PER_SEC, BATCH } = require('../scripts/backtest/chain');

const README = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'backtest', 'README.md'), 'utf8');
const shown = (name, def) => (name === 'BT_LADDER_STOP_BELOW_PCT' ? '0 (off)' : String(def));

test('the README\'s settings table is the code\'s: every setting with its default, in order, and no other', () => {
  const rows = [...README.matchAll(/^\| `(BT_[A-Z_]+)` \| (.+) \|$/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(rows, SETTINGS.map(([name, def]) => [name, shown(name, def)]));
  const named = new Set([...README.matchAll(/\bBT_[A-Z_]+[A-Z]\b/g)].map((m) => m[0]));
  assert.deepEqual([...named].filter((n) => !SETTINGS.some(([name]) => name === n)), [], 'the README names no setting the code lacks');
});

test('the README states the report\'s limits, the client\'s allowlist and pace, the commands and the outputs', () => {
  for (const l of LIMITS) assert.ok(README.includes(`- ${l}`), l);
  const allow = ALLOWED_METHODS.map((m) => `\`${m}\``);
  assert.match(README.replace(/\s+/g, ' '), new RegExp(`allows only ${allow.slice(0, -1).join(', ')} and ${allow[allow.length - 1]}`));
  assert.match(README, new RegExp(`chain id is ${CHAIN_ID}`));
  assert.match(README.replace(/\s+/g, ' '), new RegExp(`paced at ${PER_SEC} calls a second \\(a batch of n counts n\\), ${BATCH} calls a batch`));
  for (const s of [
    'node scripts/backtest/pick.js', 'node scripts/backtest/run.js --pick low', 'node scripts/backtest/run.js --pick high', 'node scripts/backtest/run.js --token 0x…',
    '`scripts/backtest/out/pick.json`', '`backtest.json`', '`swaps.csv`', '`backtest-PHT.html`', '`backtest-PHT.pdf`', '`CHROME_BIN`', '`bot (replayed)`',
    'never prints an RPC URL whole', 'test/forkSimIsolation.test.js', 'test/backtestPurity.test.js',
  ]) assert.ok(README.includes(s), s);
  assert.match(README, /never\s+signs\s+or\s+sends\s+a\s+transaction/);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestDocs.test.js`

Expected: FAIL, `ℹ tests 1`, `ℹ fail 1`: `Error: ENOENT: no such file or directory, open '...scripts\backtest\README.md'` (slashes as your platform has them).

- [ ] **Step 3: Write the README**

Create `scripts/backtest/README.md`:

````markdown
# Ladder backtest

The owner's dip-buy ladder (Module A, exactly as the support sim runs it) replayed over real Montra
history on Elysium (chain 99901): what it would have bought, when, at what price, and how each ladder
run ended. Spec: `docs/superpowers/specs/2026-12-10-ladder-backtest-design.md`.

It is read-only. It never signs or sends a transaction, holds no key and reads no `.env`.

## Commands

```bash
node scripts/backtest/pick.js                      # choose the low-cap and high-cap tokens
node scripts/backtest/pick.js --low 0x… --high 0x… # or replace either choice
node scripts/backtest/run.js --pick low            # replay the low-cap pick
node scripts/backtest/run.js --pick high           # replay the high-cap pick
node scripts/backtest/run.js --token 0x…           # replay any HYPE-quoted Montra token
```

`pick.js` prints both picks (ticker, address, pool id, market cap in HYPE, swaps in the last 48 h,
launch time in PHT) and writes `scripts/backtest/out/pick.json`. Show the picks to the owner before
running `run.js`. `run.js --pick` reads `pick.json` and refuses to start without it.

Both exit 2 on a bad argument or setting (before anything is read) and 1 on a failed read.

## Settings

Every number is a setting with the owner's default, set in the environment
(`BT_WINDOW_H=72 node scripts/backtest/run.js --pick low`):

| Setting | Default |
| --- | --- |
| `BT_DUMP_TRIGGER_PCT` | 35 |
| `BT_DUMP_WINDOW_H` | 24 |
| `BT_LADDER_FIRST_HYPE` | 0.1 |
| `BT_LADDER_STEP_HYPE` | 0.1 |
| `BT_FOLLOW_WAIT_MIN` | 5 |
| `BT_LADDER_MAX_BUYS` | 10 |
| `BT_LADDER_MAX_HYPE` | 2 |
| `BT_LADDER_STOP_BELOW_PCT` | 0 (off) |
| `BT_OUTSIDE_MIN_HYPE` | 0.015 |
| `BT_WINDOW_H` | 48 |
| `BT_LOOKBACK_DAYS` | 30 |
| `BT_MIN_SWAPS` | 100 |

The nine ladder settings map one to one onto the support sim's `SIM_*` settings and pass through its
`readSettings`, so the same rules check them. A refusal names the `BT_*` setting. `SIM_*` values in the
environment are never read. An unknown `BT_*` name is refused. `BT_WINDOW_H` must be above 12 (the
window starts 12 h before the anchor).

## What a run does

1. **History.** The pool's `Swap` logs over the last `BT_LOOKBACK_DAYS` days (or since launch), by
   pool id: one query per 100,000 blocks.
2. **Window.** The deepest fall below the rolling `BT_DUMP_WINDOW_H` high (1-minute closes, as the
   sim's `rollingHigh`). The anchor is the first swap on the way down at or past the trigger level
   (`BT_DUMP_TRIGGER_PCT` below the high), or the deepest point if the fall never got that far. The
   window starts 12 h before the anchor and runs `BT_WINDOW_H` hours, shifted (never shortened) to
   start no earlier than `BT_DUMP_WINDOW_H` hours after the first swap and to end no later than the
   last. The `BT_DUMP_WINDOW_H` hours before it are the warm-up: replayed, never decided on. A history
   shorter than the warm-up and the window together is refused.
3. **Exact span.** Over the warm-up and the window (an hour either side), exact block times where a
   log carried none, and the hook's fee of each swap from its `FeeAccrued` log, paired as
   `src/market/ingest.js` pairs them.
4. **Replay.** The sim's `viewOf` and `ladderStep`, unchanged, decide at the window's start, after
   each block of real swaps, and at each ladder buy's due time. Each buy is priced exactly
   (`src/learn/replay/impact.js`, Montra's two fees) on the pool as the last real swap left it. The
   bot's buys join what its view sees, under a trader id no real swap has, so every real swap is an
   outside swap. At the window's end an open run closes as `run_end`.
5. **Report.** Written to `scripts/backtest/out/<symbol>-<window start>/` (`out/` is git-ignored).

## Outputs

- `backtest.json`: the settings, the window, the result (every buy, every ladder run, HYPE spent,
  tokens held, their value at the last and the lowest price), and every real swap in the window.
- `swaps.csv`: every real swap in the window and the bot's buys, by time, with PHT and UTC times and
  the transaction. The bot's rows say `bot (replayed)` and have no transaction.
- `backtest-PHT.html` and `backtest-PHT.pdf`: a summary, a price chart (1-minute closes, the trigger
  line, the bot's buys marked), the bot's buys, each ladder run and how it ended, every real swap
  during each run (from 1 h before it opened to its end), an hourly summary of the rest of the window,
  and the settings. Times are PHT, 12-hour.

The PDF is printed by headless Chrome (or Edge) from the HTML. Set `CHROME_BIN` to choose the browser.
Without one, the run says so and still writes the JSON, the CSV and the HTML.

## Limits stated in every report

- The replay can't know how real traders would have reacted to the bot's buys.
- The bot's own price push is not carried into later trades (it is shown per buy).
- Market cap is in HYPE (no USD price source is read).

## Read-only rules

- The client (`chain.js`) allows only `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`,
  `eth_getLogs`, `eth_call` and `eth_getTransactionByHash`. Any other method is refused before a
  request is made.
- It refuses to run unless the chain id is 99901.
- It never prints an RPC URL whole: the scheme and host only (a URL may carry a key).
- It is paced at 10 calls a second (a batch of n counts n), 50 calls a batch.
- Nothing in `src/`, the entry points, `ecosystem.config.js`, `deploy/` or the package scripts loads
  or names it (`test/forkSimIsolation.test.js`). The window finder, the replay, the settings and the
  PHT clock are pure (`test/backtestPurity.test.js`).

## The chain, as measured on 2026-12-10

- About 8.9 blocks a second (32,077 blocks an hour over the last 100,000 blocks); the lifetime average
  is about 4.8, so the rate has changed. Block times are read, never assumed.
- Logs carry `blockTimestamp`.
- `eth_getLogs` answers 10,000 blocks a query, or 100,000 when the query names a contract and an
  indexed topic. A filter may list at most 100 addresses and topics, so the pick asks for launches 90
  pool ids at a time.
- About 180 launches an hour and 497 swaps across 134 pools in 5,000 blocks (about 9 minutes) at the
  time measured. Most pools are not busy: the pick keeps those with `BT_MIN_SWAPS` swaps in 48 h.

## Cost

- `pick.js`: one PoolManager-wide `Swap` query per 10,000 blocks of the last 48 h (about 154 at the
  measured rate), launch lookups by pool id (up to 216 queries per 90 busy pools, newest first, stopping
  once all are found), and four reads per HYPE-quoted candidate.
- `run.js`: one `Swap` query per 100,000 blocks of the lookback, one `FeeAccrued` query per 100,000
  blocks of the replayed span, a batch of sampled block times, and the token's launch lookup for
  `--token`.

At 10 calls a second either can take a few minutes.

## Tests

`npm test` runs them with no network (`test/helpers/noNetwork.js`): `test/backtestSettings.test.js`,
`test/backtestPurity.test.js`, `test/backtestChain.test.js`, `test/backtestHistory.test.js`,
`test/backtestWindow.test.js`, `test/backtestReplay.test.js`, `test/backtestPht.test.js`,
`test/backtestPick.test.js`, `test/backtestReport.test.js`, `test/backtestRun.test.js` and
`test/backtestDocs.test.js`. The real run is manual.
````

- [ ] **Step 4: Run the test to verify it passes**

Run: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtestDocs.test.js`

Expected: PASS, `ℹ tests 2`, `ℹ pass 2`, `ℹ fail 0`.

Then every backtest and support sim test together: `MONGOMS_RUNTIME_DOWNLOAD=false node --test --import ./test/helpers/noNetwork.js test/backtest*.test.js test/forkSim*.test.js test/support*.test.js`. Expected: `ℹ tests 121`, `ℹ fail 0`.

Then the full suite: `MONGOMS_RUNTIME_DOWNLOAD=false npm test`. Expected: `ℹ tests 1957`, `ℹ pass 1957`, `ℹ fail 0`.

Then the CLIs' refusals, which read nothing (each prints a usage line and exits 2):

```bash
node scripts/backtest/run.js; echo "exit $?"                      # give one of --token and --pick
node scripts/backtest/run.js --pick mid; echo "exit $?"           # --pick needs low or high, got "mid"
BT_WINDOW_H=12 node scripts/backtest/run.js --pick low; echo "exit $?"  # BT_WINDOW_H: must be above 12 ...
node scripts/backtest/pick.js --bogus; echo "exit $?"             # unknown argument "--bogus"
```

- [ ] **Step 5: Commit**

```bash
git add scripts/backtest/README.md test/backtestDocs.test.js
git commit -m "feat(backtest): README with the settings table, limits and read-only rules, pinned by a test

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## After the plan: the manual run (not a task)

With the owner's go, from the worktree root:

1. `node scripts/backtest/pick.js`. Show the owner both picks: ticker, address, pool id, cap in HYPE, swaps in 48 h, launch time in PHT.
2. `node scripts/backtest/run.js --pick low`, then `--pick high`. Each writes `scripts/backtest/out/<symbol>-<window start>/`.

The pick reads one `Swap` query per 10,000 blocks of the last 48 h (about 154 at the measured rate) and then looks up launches. A run reads one `Swap` query per 100,000 blocks of the lookback and one `FeeAccrued` query per 100,000 blocks of the replayed span. At 10 calls a second each takes a few minutes.
