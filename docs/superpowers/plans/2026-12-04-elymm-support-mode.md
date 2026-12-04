# ELYMM Support Mode Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build support mode: an opt-in overlay on the agent's strategy, behind two keys (`SUPPORT_MODE_ALLOWED` and the operator's `support` command). While it is on, the agent trades on smaller moves, leans towards buying dips, blocks trades a front-runner could profit from (`frontrun_guard`), and spends a budget plus the creator fees it claims, then switches itself off.

**Architecture:**
- `src/engine/support.js` is pure. It reads `state.support` and works out the floor and what is left of the budget, the overlay `decideSignal` and the risk checks take, support mode's state table, and the drawdown peak's basis. No other file knows the document's shape.
- `decideSignal` and `runChecks` take the overlay as an optional argument. When it is `null` they run today's code path unchanged; that covers support mode off, and always the shadow and the replay, which never pass it. The tick builds the overlay in step 12 from the stored state.
- The agent is the only writer of `state.support`:
  - the `support` command, planned in `src/agent/supportCommands.js`;
  - every kill, in the kill's own write;
  - the support step (`src/agent/supportStep.js`), which runs after steps 3-10, fixes the start at the first valuation, and switches support mode off;
  - the funding booking: `bookFunding` counts fees in and sweeps out, once per step key.
- The server only inserts commands. It renders `GET /api/status` → `support` and the `support` event.

**Tech Stack:** Node.js ≥ 22, CommonJS, ethers 6, mongodb 6, express 4, `node --test`, mongodb-memory-server. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-04-elymm-support-mode-design.md` ("spec §N"), approved by the owner on 2026-12-04. Read the sections a task cites before you start it.

## Global Constraints

**Runtime and libraries**
- Node.js ≥ 22 and CommonJS (`'use strict';` + `require`). No TypeScript, no build step, no new npm dependencies, and no change to `package.json`.
- Config comes only from `loadConfig(env)`, which is pure. Every new environment variable:
  - is parsed strictly: a bad value throws `ConfigError` `<NAME>: <why>`, naming the range, as the other settings do;
  - is listed in `.env.example` with its default, and in the README;
  - keeps `test/envExample.test.js` passing.
- Every repository function takes the MongoDB `Db` as its first argument.

**Support mode off changes nothing**
- With `state.support` absent, off or unreadable, `decideSignal` and `runChecks` get `support = null`. They then return exactly what they return today: the 16 checks in today's order, today's thresholds, sizes and reason strings.
- The shadow (`src/agent/shadow.js`) and the replay (`src/learn/replay/`) never pass the overlay (spec §8). `tradeStats` returns today's object unless a caller asks for `impactSide`.
- Each task says how it proves this. The existing suite (1414 tests at the base) passes after every task with no existing test edited.

**Integrity (spec §1 "What it is not", spec §5)**
- These stay enforced in code, and support mode cannot change them:
  - `MIN_TRADE_GAP_SEC` (60 s) and `MAX_TRADES_PER_HOUR` (20);
  - the opposite-side gap, never below 10 minutes;
  - `MAX_VOLUME_SHARE_PCT` (20%) and `MAX_NET_BUY_PCT_24H` (20%);
  - `MAX_IMPACT_BPS` (100) and `MAX_WINDOW_MOVE_BPS` (300);
  - the anti-snipe check;
  - the daily-loss pause (5%) and the drawdown kill (15%), with hard ceilings of 10% and 25%;
  - the state machine (`manipulated` and `unknown` never trade);
  - Claude's caution (its `suggest` can only make a trade more careful);
  - one trading wallet.

  Support mode adds one check. It never removes or loosens one.
- No task adds a scheduled, patterned or self-matching trade. Every trade still comes from `decideSignal` answering the price's distance from the reference against real buyers and sellers. There is no timer, no count of buys, and no randomised timing (spec §12).
- `SUPPORT_BAND_FEE_MULT` and `SUPPORT_SELL_MULT` are at least 1 in config, and `decideSignal` enforces that floor again.

**Settings (spec §7, verbatim)**

| Setting | Default | Allowed |
| --- | --- | --- |
| `SUPPORT_MODE_ALLOWED` | `false` | bool |
| `SUPPORT_BUDGET_PCT` | 10 | above 0, at most 25 |
| `SUPPORT_BAND_FEE_MULT` | 1 | 1 to 2 |
| `SUPPORT_EDGE_BPS` | 10 | 0 to 500 |
| `SUPPORT_SELL_MULT` | 1.5 | 1 to 3 |
| `SUPPORT_TARGET_TOKEN_PCT` | 60 | 50 to 80 |
| `SUPPORT_FRONTRUN_PCT` | 80 | above 0, at most 100 |

Support mode's `trending_down` row (spec §4.2): threshold ×1.5, size ×0.5, buys allowed, sells allowed.

**Safety**
- Nothing in this plan signs or sends a transaction, or loads a key.
- Tests never touch the network. `npm test` preloads `test/helpers/noNetwork.js`, and a focused run is `node --test --import ./test/helpers/noNetwork.js <files>`.
- Fail closed (spec §10):
  - an unknown fee, capital or impact history blocks the trade;
  - a support document that cannot be read counts as off;
  - while the capital is unknown, support mode stays as it is and nothing trades.
- Free text that is stored or shown goes through the repo's redaction:
  - the public view passes `offReason` through `safeError` (`src/api/serialize.js`, built on `src/redact.js`);
  - support mode stores no free text from a request, since the command body is `{ on }` only;
  - its log lines carry only enum values and numbers.
- Write ownership:
  - the agent alone writes `state.support`;
  - the server writes only `commands`;
  - the learner reads `state.support` and writes nothing new.

**Repo**
- Work in the worktree `.worktrees/feat-support-mode`, branch `feat/support-mode`. Commit after each task, and end each commit message with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- Every commit has LF line endings. `git ls-files --eol <files>` must show `i/lf    w/lf` for each. Never push. Never commit `.env`, keystores or keys.
- The steps below are exact edits:
  - "Create `path`:" writes the block as the whole file.
  - "Append to `path`:" adds the block at the end of the file, after one blank line.
  - "Replace in `path`, this:" … "with this:" replaces a text that occurs exactly once in the file. If it does not match exactly once, stop and report it: the repo has moved.
- `npm test` ends with 0 failures after every task. Each task gives its expected test counts.
- Support logic lives in `src/engine/support.js`, `src/agent/supportCommands.js` and `src/agent/supportStep.js`. `tick.js`, `commands.js` and `limitEffects.js` only wire it in.

## Spec points this plan interprets

The spec leaves these open. Each is decided here, with the reason, and the tasks follow it.

1. **The start is fixed at the first valuation after the command, not when the command is applied.** The command step (tick step 1) has no valuation, and spec §3 wants `startQuote` "valued as the daily-loss check values it". The command stores support mode on, with `since: null`. The support step then fixes `since`, `startQuote` and `mode` on the same tick's valuation, before any decision. While `since` is null, the overlay does not apply and no funding is counted.
2. **`since` is chain time: the block time of that valuation.** `at` (the command applied) and `offAt` are the agent's clock, like every other `at` in `state`.
3. **"The capital, valued as the daily-loss check values it" is `val.capitalQuote` of the row the agent trades on:** the paper row in paper mode, the live row in live mode. That is the value `lossLimits` checks.
4. **A switch between paper and live turns support mode off, with a new `offReason`, `mode_changed`.** Its start was the other row's capital, so its floor no longer means anything. The operator turns it on again for the new row.
5. **Two keys, like live trading.** If `SUPPORT_MODE_ALLOWED` is taken away while support mode is on, the next tick turns it off with a new `offReason`, `not_allowed`. The overlay also requires the key.
6. **Every kill turns it off, in the kill's own write:** the operator's `kill`, the drawdown kill (`applyEffects`) and the fee-recipient kill (`watchRecipient`). Each also emits a `support` event. The support step backstops any kill it finds with support mode still on.
7. **`on` while the agent is killed is rejected with `killed`.** A kill has just turned support mode off, and only a resume ends the kill.
8. **`on: true` without the key answers `422 support_not_allowed`, as spec §3 says.** The repo's other environment refusals (`live`, `funding_run`, `intel_run`) answer `409 not_allowed_by_env`. Kept as specified; see "Where the spec is incomplete", item 4.
9. **`on` while on, and `off` while off, are applied and change nothing.** Their result carries `unchanged: true`, so the operator can see that the budget was not refreshed.
10. **`budgetPct` is captured when support mode is switched on.** The other `SUPPORT_*` settings are read from the deployment on every decision, so a redeploy with a new band changes the band but never the budget already granted.
11. **The floor is checked on every tick with a valuation and no unsettled send, paused or not.** Spec §6.2 says "each decision", but a paused agent makes none. Checking anyway keeps the public `budgetLeftQuote` right, and turns support mode off as soon as the budget is spent. A tick whose sends are unsettled (`sendsBlocked`, `settleFailed`) does not check the floor: its balances may be stale, and that tick does not trade anyway.
12. **The funding count:**
    - every funding step booked into the live row while support mode is on and started is counted once, by the step's key (`<fundingId>:<step>`): money in goes to `feesInQuote`, money out to the owner goes to `outQuote`;
    - this holds in paper mode too, as spec §11 asks;
    - the count and the step's key go in one atomic update of `state`, so a booking retried by recovery is never counted twice.
13. **The floor subtracts `max(0, outQuote − feesInQuote)` only for a live start, and the peak basis subtracts `max(0, feesInQuote − outQuote)` only on the live row** (fix pass 1: a sweep counts against the fees first, so a fee passed through to the owner moves neither). Funding moves the live wallet's money, never the paper row's. A paper floor lowered by a live sweep would let support mode spend more on paper than it was given.
14. **"The peak is not raised by the fees" needs two changes:**
    - `bookFunding` moves the peak, for a booking support mode counts on a live start, by `fundingPeakDeltaQuote` (support.js): `-Δ max(0, outQuote − feesInQuote)` (fix pass 3). The fees do not raise it, a fee that passes through to the owner leaves it, a sweep beyond the fees lowers it by the excess, and money in that refills an earlier excess raises it back. A paper start, or a booking not counted, moves it by the amount as today;
    - `rollDay`'s running maximum uses a basis, the capital less `max(0, feesInQuote − outQuote)` (live row, support mode on), because otherwise the next valuation raises the peak to the capital, fees included, anyway.

    When support mode turns off, the next valuation's basis is the capital again, so the peak becomes the higher of the stored peak and the capital "at that moment" (spec §6.3).
15. **`budgetLeftQuote` uses the capital of the last valuation.** The support step stores it as `support.capitalQuote` each tick it changes, because the server has no valuation of its own.
16. **The public `support` object is always present.** Before support mode was ever on, `on` is `false` and every other field is `null`. A stored support document that cannot be read shows as off.
17. **When `support` events and status events fire:**
    - a `support` event fires when the start is fixed, and on every turn-off (by the operator, by the agent, or with a kill);
    - the operator's `on` command emits only the usual `status`, since the start is not known yet;
    - the agent's own start and stop also emit a `status` event with a new `reason`, `"support"`.
18. **The sell threshold keeps today's skew term:** sell when `d > t × SUPPORT_SELL_MULT × (1 + max(0, −skew) × 2)`.
19. **The `t` a proposal reports is the side's own threshold.**
    - A sell, or a sell that waits (`sells_off`, `below_min_trade`), reports the sell threshold, and its reason string shows it.
    - A wait before a side is chosen (`inside_band`, `state_*`, `no_capital`) reports the buy threshold, `t`.
    - A trade made while support mode is on has a reason ending in `, support mode`.
20. **Support mode's `trending_down` row replaces only that row of the active version's table.** It also applies to the `state` risk check (the support table is passed as `stateTable`). `manipulated` and `unknown` keep their fixed never-trade rows, and Claude's `suggest` still multiplies in.
21. **How `frontrun_guard` measures:**
    - the same side's impact counts the trades of the current mode only (paper or live, every version, as `window_move` does);
    - pending trades count and reverted ones do not;
    - the measure is the price move, not the slippage: each trade's `max(0, impactBps)` goes through `priceMoveBps` (`((1 + i/1e4)² − 1) × 1e4`, in `src/market/price.js`), and the moves are summed (fix pass 2; the mid moves about twice the slippage);
    - a same-side trade in the hour whose impact is not a number makes the history unknown, so it blocks;
    - the limit uses the pool's `totalFee`, not the early-buy fee.
22. **`frontrun_guard` appears in a decision's checks only while support mode is on (17 checks).** Off, the list is today's 16. A frontend should read check codes, not positions.
23. **The learner and auto mode:**
    - auto mode skips step 2 while support mode is on, including before its start is fixed, and logs it once per support session (keyed by `support.at`);
    - the agent also refuses a learner's `strategy_activate` while support mode is on (`support_on`), so a learner process from an older build cannot activate either;
    - an operator's approval is applied.

## Where the spec is incomplete

These are notes for the owner. None of them blocks the plan, which handles each as described above.

1. **Spec §6.3 ("while support mode is on it does not raise the peak").** Skipping the raise in `bookFunding` is not enough. `rollDay` raises the peak to the capital on every valuation, so the fees would reach the peak on the next tick. See interpretation 14.
2. **Spec §11 ("a funding claim … in paper mode, raises the day start but not the peak").** Funding books only to the live row, in paper mode too. The paper row's day start and peak never see fees, so the test checks the live row's.
3. **Spec §6.1 (the floor less the sweeps beyond the fees) in paper mode.** A sweep moves money out of the live wallet, not the paper row. Read literally, it would lower a paper floor. See interpretation 13.
4. **Spec §3's `422`** differs from the repo's `409 not_allowed_by_env` for every other environment refusal. Kept as specified.
5. **Spec §3's `startQuote` ("capital at that moment")** cannot be read when the command is applied, because the command step has no valuation. See interpretation 1.
6. **Spec §3's three `offReason` values** cover no switch between paper and live, and no deployment key taken away. See interpretations 4 and 5.
7. **Spec §6.2 ("each decision checks the floor").** A paused agent makes no decision. See interpretation 11.
8. **Spec §4.3 ("price impact" of the agent's trades).** The stored `impactBps` is a fill's slippage, about half the move of the mid. Fix pass 2 sums the price move (`priceMoveBps`). Tasks 8, 10 and 11 use the price move where their text shows summed impact.
8. **Fix pass 1 (floor and peak basis).** Tasks 7-11 must use `floorQuote = start × (1 − b) − max(0, outQuote − feesInQuote)` and the peak basis `capital − max(0, feesInQuote − outQuote)` (through `support.js`) wherever their text below shows the old formula.

## Shared shapes (every task uses these names exactly)

### `config.support` (Task 1)

```js
support: { allowed: false, budgetPct: 10, bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 }
```

### `state.support` (Task 5 writes it; Tasks 6, 7 and 8 update it)

```js
{
  on: true,                    // false once it is off
  since: null,                 // Date: chain time of the start; null until the first valuation after "on"
  startQuote: null,            // number > 0: the capital the start was valued at
  budgetPct: 10,               // SUPPORT_BUDGET_PCT when it was switched on
  feesInQuote: 0,              // funding moved into the trading wallet while it was on and started
  outQuote: 0,                 // funding swept from the trading wallet to the owner while it was on and started
  capitalQuote: null,          // the capital at the last valuation (for budgetLeftQuote)
  mode: null,                  // 'paper' | 'live': the row the start was valued on
  by: 'ab12cd34',              // the operator key's fingerprint (cmd.by)
  at: Date,                    // when the agent applied the command (agent clock)
  offAt: null,                 // Date (agent clock) once it is off
  offReason: null,             // 'operator' | 'budget_spent' | 'kill' | 'mode_changed' | 'not_allowed'
  fundingKeys: [],             // the funding step keys already counted, the last 50
}
```

### `src/engine/support.js` (Task 2)

- `readSupport(stored)` → the normalised support (the fields above but `fundingKeys`), or `null` (absent or unreadable: off).
- `supportStarted(s)` → `true` when on and `since` is set.
- `floorQuote(s)` → `startQuote × (1 − budgetPct / 100) − (mode === 'live' ? max(0, outQuote − feesInQuote) : 0)`, or `null` (fix pass 1: a sweep counts against the fees first).
- `budgetLeftQuote(s, capitalQuote = s.capitalQuote)` → `max(0, capital − floor)`, or `null`.
- `supportOverlay(s, config)` → `null`, or the frozen `{ bandFeeMult, edgeBps, sellMult, targetTokenPct, frontrunPct }`.
- `supportTable(table)` → the table with `trending_down` set to `SUPPORT_TRENDING_DOWN`.
- `peakBasisQuote({ support, mode, capitalQuote })` → a number: the capital less `max(0, feesInQuote − outQuote)` for a live start on the live row, else the capital.
- Every helper takes what `readSupport` returns, never the stored document. `budgetLeftQuote` is within [0, capital].
- `OFF_REASONS`, `SUPPORT_TRENDING_DOWN`.

### Events and views

- The `support` event's stored data is `{ support: <state.support as stored> }`. `eventView` renders it as `supportView(d.support)`.
- `supportView(stored)` → `{ on, since, budgetPct, startQuote, floorQuote, budgetLeftQuote, feesInQuote, offAt, offReason }`, used by `GET /api/status` → `support` and by the event.
- A `status` event with `reason: 'support'` means the agent fixed the start or turned support mode off.

## File structure

| File | Responsibility | Task |
| --- | --- | --- |
| `src/config.js`, `.env.example` | the seven `SUPPORT_*` settings | 1 |
| `src/engine/support.js` (new) | pure: read `state.support`, the floor, the overlay, the table, the peak basis | 2 |
| `src/engine/signal.js` | `decideSignal(..., support)`: the band, the lean, the trending_down row | 3 |
| `src/db/trades.js` | `tradeStats(..., impactSide)`: the same side's impact over 60 min | 4 |
| `src/risk/checks.js`, `src/risk/index.js` | `frontrun_guard`, `SUPPORT_ORDER`, `runChecks` picks the order | 4 |
| `src/agent/checkContext.js` | `checkProposal(..., support)` | 4 |
| `src/agent/supportCommands.js` (new) | `planSupport`, `supportOffPatch`, `emitSupport` | 5 |
| `src/db/commands.js`, `src/db/events.js`, `src/agent/commands.js` | the `support` command and event type; a kill turns it off | 5 |
| `src/exec/portfolio.js`, `src/funding/claim.js` | the peak basis; fees in and sweeps out counted once | 6 |
| `src/agent/supportStep.js` (new) | start, budget, kill, key and mode checks on each tick | 7 |
| `src/agent/tick.js`, `src/agent/limitEffects.js`, `src/agent/marketStep.js` | wiring: the step, the overlay, the kills, the peak basis | 8 |
| `src/learn/trials.js`, `src/agent/strategyCommands.js` | auto mode skips while it is on | 9 |
| `src/api/operator.js`, `src/api/serialize.js` | `POST /api/operator/support`, `support` in status and events | 10 |
| `docs/API.md`, `README.md`, `DEPLOY.md`, `.env.example` | how it works, how to turn it on, how to watch it | 10, 11 |

## Task order

| Task | Title | Suite after |
| --- | --- | --- |
| 1 | Support mode settings | 1416 |
| 2 | The pure support module | 1423 |
| 3 | `decideSignal` with the overlay | 1429 |
| 4 | `frontrun_guard` | 1433 |
| 5 | The `support` command, and kills turn it off | 1438 |
| 6 | Funding counted, and the peak without the fees | 1442 |
| 7 | The support step | 1447 |
| 8 | Support mode in the tick | 1454 |
| 9 | The learner leaves activations to the operator | 1456 |
| 10 | The operator route, the status and the event | 1459 |
| 11 | Documentation | 1460 |

Each task depends on the ones before it. The base suite is 1414 tests, all passing.

## Tasks

### Task 1: Support mode settings

**Spec:** §3 (the deployment key), §7 (settings and ranges).

**Files:**
- Modify: `src/config.js` (a `support` block after `learn`)
- Modify: `.env.example` (a `# --- Support mode (agent.js) ---` block before the API block)
- Test: `src/config.test.js` (append); `test/envExample.test.js` (unchanged, must pass)

**Interfaces:**
- Consumes: `reader` in `src/config.js` (`r.bool`, `r.num` with `{ gt, min, max }`).
- Produces: `config.support = { allowed, budgetPct, bandFeeMult, edgeBps, sellMult, targetTokenPct, frontrunPct }`, deep-frozen with the rest of the config.

**Support mode off:** `allowed` defaults to `false`, and nothing reads `config.support` yet. `.env.example` with its blanks filled still equals the defaults (`test/envExample.test.js`).

- [ ] **Step 1: Write the failing tests**

Append to `src/config.test.js`:

```js
// ---- Support mode (support spec 7) ----

test('support mode: off by default, with the spec\'s defaults; every setting is read', () => {
  assert.deepEqual({ ...load().support }, { allowed: false, budgetPct: 10, bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });
  const c = load({
    SUPPORT_MODE_ALLOWED: 'true', SUPPORT_BUDGET_PCT: '25', SUPPORT_BAND_FEE_MULT: '2', SUPPORT_EDGE_BPS: '0',
    SUPPORT_SELL_MULT: '3', SUPPORT_TARGET_TOKEN_PCT: '80', SUPPORT_FRONTRUN_PCT: '100',
  });
  assert.deepEqual({ ...c.support }, { allowed: true, budgetPct: 25, bandFeeMult: 2, edgeBps: 0, sellMult: 3, targetTokenPct: 80, frontrunPct: 100 });
  assert.ok(Object.isFrozen(c.support));
});

test('a support setting outside its range stops the start with its name and the range', () => {
  throwsFor({ SUPPORT_BUDGET_PCT: '0' }, /^ConfigError: SUPPORT_BUDGET_PCT: must be above 0 and at most 25, got 0$/);
  throwsFor({ SUPPORT_BUDGET_PCT: '26' }, /^ConfigError: SUPPORT_BUDGET_PCT: must be above 0 and at most 25, got 26$/);
  throwsFor({ SUPPORT_BAND_FEE_MULT: '0.9' }, /^ConfigError: SUPPORT_BAND_FEE_MULT: must be between 1 and 2, got 0.9$/);
  throwsFor({ SUPPORT_EDGE_BPS: '501' }, /^ConfigError: SUPPORT_EDGE_BPS: must be between 0 and 500, got 501$/);
  throwsFor({ SUPPORT_SELL_MULT: '3.5' }, /^ConfigError: SUPPORT_SELL_MULT: must be between 1 and 3, got 3.5$/);
  throwsFor({ SUPPORT_TARGET_TOKEN_PCT: '45' }, /^ConfigError: SUPPORT_TARGET_TOKEN_PCT: must be between 50 and 80, got 45$/);
  throwsFor({ SUPPORT_FRONTRUN_PCT: '0' }, /^ConfigError: SUPPORT_FRONTRUN_PCT: must be above 0 and at most 100, got 0$/);
  throwsFor({ SUPPORT_MODE_ALLOWED: 'yes please' }, /^ConfigError: SUPPORT_MODE_ALLOWED: must be true or false, got "yes please"$/);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/config.test.js`
Expected: `ℹ fail 2`. The first test fails its `deepEqual` (`config.support` is undefined, so the spread is `{}`), and the second with `Missing expected exception`.

- [ ] **Step 3: Read the settings**

Replace in `src/config.js`, this:

```js
    learn: learnConfig(r, env),
    api: {
```

with this:

```js
    learn: learnConfig(r, env),
    // Support mode (support spec 7): the deployment key and the overlay's settings. budgetPct is
    // taken when it is switched on; the others are read on every decision while it is on.
    support: {
      allowed: r.bool('SUPPORT_MODE_ALLOWED', false),
      budgetPct: r.num('SUPPORT_BUDGET_PCT', 10, { gt: 0, max: 25 }),
      bandFeeMult: r.num('SUPPORT_BAND_FEE_MULT', 1, { min: 1, max: 2 }),
      edgeBps: r.num('SUPPORT_EDGE_BPS', 10, { min: 0, max: 500 }),
      sellMult: r.num('SUPPORT_SELL_MULT', 1.5, { min: 1, max: 3 }),
      targetTokenPct: r.num('SUPPORT_TARGET_TOKEN_PCT', 60, { min: 50, max: 80 }),
      frontrunPct: r.num('SUPPORT_FRONTRUN_PCT', 80, { gt: 0, max: 100 }),
    },
    api: {
```

Replace in `.env.example`, this:

```
LEARN_RANGE_STATES_VOLATILE_SIZE_MULT=

# --- API (server.js) ---
```

with this:

```
LEARN_RANGE_STATES_VOLATILE_SIZE_MULT=

# --- Support mode (agent.js) ---
SUPPORT_MODE_ALLOWED=false
SUPPORT_BUDGET_PCT=10
SUPPORT_BAND_FEE_MULT=1
SUPPORT_EDGE_BPS=10
SUPPORT_SELL_MULT=1.5
SUPPORT_TARGET_TOKEN_PCT=60
SUPPORT_FRONTRUN_PCT=80

# --- API (server.js) ---
```

(Task 11 adds the comments to this block.)

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/config.test.js test/envExample.test.js`
Expected: `ℹ tests 30`, `ℹ pass 30`, `ℹ fail 0`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1416`, `ℹ pass 1416`, `ℹ fail 0`. Every existing test passes unchanged, which proves the defaults change nothing.

- [ ] **Step 6: Commit**

```bash
git add src/config.js src/config.test.js .env.example
git ls-files --eol src/config.js src/config.test.js .env.example
git commit -m "Support mode: settings" -m "config.support reads SUPPORT_MODE_ALLOWED (default false) and the overlay's six settings with the spec's ranges; .env.example lists them at their defaults." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: each of the three lines starts `i/lf    w/lf`.

---

### Task 2: The pure support module

**Spec:** §3 (the stored fields), §4.2 (the `trending_down` row), §6.1 (the floor), §6.3 (the peak), §9 (`budgetLeftQuote`), §10 (unreadable means off).

**Files:**
- Create: `src/engine/support.js`
- Test: `src/engine/support.test.js` (new)

**Interfaces:**
- Consumes: `STATE_TABLE` from `src/engine/states.js`; `config.support` (Task 1).
- Produces: everything listed under "Shared shapes" → `src/engine/support.js`.

**Support mode off:** a new module that nothing requires yet.

- [ ] **Step 1: Write the failing tests**

Create `src/engine/support.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  readSupport, supportStarted, floorQuote, budgetLeftQuote, supportOverlay, supportTable, peakBasisQuote, OFF_REASONS, SUPPORT_TRENDING_DOWN,
} = require('./support');
const { STATE_TABLE, rowFor } = require('./states');
const { loadConfig } = require('../config');

const BASE_ENV = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1' };
const allowed = loadConfig({ ...BASE_ENV, SUPPORT_MODE_ALLOWED: 'true' });
const T = new Date('2026-12-01T12:00:00Z');
const PENDING = {
  on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
  by: 'ab12cd34', at: T, offAt: null, offReason: null, fundingKeys: [],
};
const STARTED = { ...PENDING, since: T, startQuote: 1000, capitalQuote: 1000, mode: 'paper' };

test('readSupport: none is null; a pending and a started support read as stored, without the funding keys', () => {
  for (const x of [undefined, null, 'on', [], {}, { on: 'yes' }]) assert.equal(readSupport(x), null);
  assert.deepEqual(readSupport(PENDING), {
    on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
    by: 'ab12cd34', at: T, offAt: null, offReason: null,
  });
  assert.equal(readSupport(STARTED).startQuote, 1000);
  assert.equal(supportStarted(readSupport(PENDING)), false);
  assert.equal(supportStarted(readSupport(STARTED)), true);
  assert.equal(supportStarted(null), false);
});

test('readSupport: an on support with a field the floor or the overlay needs unsound reads as null (off, support spec 10)', () => {
  for (const bad of [
    { budgetPct: 0 }, { budgetPct: 26 }, { budgetPct: '10' }, { feesInQuote: -1 }, { outQuote: NaN }, { since: 'yesterday' },
    { startQuote: 0 }, { startQuote: null }, { mode: 'shadow' }, { mode: null }, { fundingKeys: 'k' },
  ]) assert.equal(readSupport({ ...STARTED, ...bad }), null, JSON.stringify(bad));
  assert.equal(readSupport({ ...PENDING, startQuote: 500 }), null, 'a start without its time');
});

test('readSupport: an off support is kept for the status, each unsound field as null', () => {
  const off = readSupport({ ...STARTED, on: false, offAt: T, offReason: 'budget_spent', budgetPct: 'x', startQuote: -5 });
  assert.deepEqual([off.on, off.offReason, off.offAt, off.budgetPct, off.startQuote, off.since], [false, 'budget_spent', T, null, null, T]);
  assert.equal(readSupport({ ...STARTED, on: false, offReason: 'bored' }).offReason, null);
  assert.deepEqual([...OFF_REASONS], ['operator', 'budget_spent', 'kill', 'mode_changed', 'not_allowed']);
});

test('the floor: the start less the budget, less the sweeps of a live start; fees in never move it; what is left is never below 0', () => {
  assert.equal(floorQuote(readSupport(PENDING)), null);
  assert.equal(floorQuote(readSupport(STARTED)), 900);
  assert.equal(floorQuote(readSupport({ ...STARTED, feesInQuote: 300 })), 900, 'fees raise the capital, not the floor');
  assert.equal(floorQuote(readSupport({ ...STARTED, mode: 'live', feesInQuote: 300, outQuote: 120 })), 780);
  assert.equal(floorQuote(readSupport({ ...STARTED, outQuote: 120 })), 900, 'on paper, the live wallet\'s sweeps are not the paper row\'s');
  const s = readSupport({ ...STARTED, capitalQuote: 950 });
  assert.equal(budgetLeftQuote(s), 50);
  assert.equal(budgetLeftQuote(s, 1200), 300);
  assert.equal(budgetLeftQuote(s, 850), 0);
  assert.equal(budgetLeftQuote(s, NaN), null);
  assert.equal(budgetLeftQuote(readSupport(PENDING), 1000), null);
  assert.equal(floorQuote(null), null);
  assert.equal(budgetLeftQuote(null), null);
});

test('supportOverlay: the deployment\'s settings while on, started and allowed; null otherwise', () => {
  assert.deepEqual({ ...supportOverlay(readSupport(STARTED), allowed) }, { bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });
  const tuned = loadConfig({ ...BASE_ENV, SUPPORT_MODE_ALLOWED: 'true', SUPPORT_EDGE_BPS: '25', SUPPORT_SELL_MULT: '2' });
  const o = supportOverlay(readSupport(STARTED), tuned);
  assert.deepEqual([o.edgeBps, o.sellMult], [25, 2]);
  assert.equal(supportOverlay(readSupport(PENDING), allowed), null, 'not started yet');
  assert.equal(supportOverlay(readSupport({ ...STARTED, on: false }), allowed), null);
  assert.equal(supportOverlay(null, allowed), null);
  assert.equal(supportOverlay(readSupport(STARTED), loadConfig(BASE_ENV)), null, 'without the deployment key');
});

test('supportTable: the version\'s rows, with trending_down buying on 1.5x the band at half size; manipulated and unknown never trade', () => {
  const custom = { ...STATE_TABLE, calm: Object.freeze({ thresholdMult: 1.2, sizeMult: 0.8, allowBuys: true, allowSells: true }) };
  const t = supportTable(custom);
  assert.deepEqual({ ...t.trending_down }, { thresholdMult: 1.5, sizeMult: 0.5, allowBuys: true, allowSells: true });
  assert.equal(t.trending_down, SUPPORT_TRENDING_DOWN);
  assert.equal(t.calm, custom.calm, 'the other rows are the version\'s');
  assert.equal(supportTable(null).volatile, STATE_TABLE.volatile, 'no table: stage 1\'s');
  assert.equal(rowFor('manipulated', t).sizeMult, 0);
  assert.equal(rowFor('unknown', t).sizeMult, 0);
  assert.equal(supportTable('bad'), 'bad', 'a table that is not an object stays as it is: rowFor reads it as unknown');
  assert.equal(STATE_TABLE.trending_down.allowBuys, false, 'stage 1\'s table is not changed');
});

test('peakBasisQuote: the capital less the fees it was given, only while support mode is on for the live row', () => {
  const live = readSupport({ ...STARTED, mode: 'live', feesInQuote: 40 });
  assert.equal(peakBasisQuote({ support: live, mode: 'live', capitalQuote: 1040 }), 1000);
  assert.equal(peakBasisQuote({ support: live, mode: 'paper', capitalQuote: 1040 }), 1040);
  assert.equal(peakBasisQuote({ support: readSupport({ ...STARTED, feesInQuote: 40 }), mode: 'paper', capitalQuote: 1040 }), 1040);
  assert.equal(peakBasisQuote({ support: readSupport({ ...STARTED, mode: 'live', feesInQuote: 40, on: false }), mode: 'live', capitalQuote: 1040 }), 1040);
  assert.equal(peakBasisQuote({ support: null, mode: 'live', capitalQuote: 1040 }), 1040);
  assert.ok(Number.isNaN(peakBasisQuote({ support: live, mode: 'live', capitalQuote: NaN })));
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/support.test.js`
Expected: FAIL with `Cannot find module './support'`.

- [ ] **Step 3: Write the module**

Create `src/engine/support.js`:

```js
'use strict';
const { STATE_TABLE } = require('./states');

// Support mode (docs/superpowers/specs/2026-12-04-elymm-support-mode-design.md): an opt-in
// overlay on the active strategy, stored as state.support. Pure: what the decision, the risk
// checks, the floor, the peak and the public status read from that document. Nothing else reads
// its fields.

// Why support mode turned off. The spec's three, and two more: the row the agent trades on changed
// (its start was the other row's capital), and the deployment key was taken away.
const OFF_REASONS = Object.freeze(['operator', 'budget_spent', 'kill', 'mode_changed', 'not_allowed']);
const MODES = Object.freeze(['paper', 'live']);
const MAX_BUDGET_PCT = 25; // SUPPORT_BUDGET_PCT's range (src/config.js)
// Spec 4.2: in trending_down, support mode buys too, on 1.5x the threshold and at half size.
const SUPPORT_TRENDING_DOWN = Object.freeze({ thresholdMult: 1.5, sizeMult: 0.5, allowBuys: true, allowSells: true });

const isObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
const finite = (x) => typeof x === 'number' && Number.isFinite(x);
const dateOf = (d) => (d instanceof Date && Number.isFinite(d.getTime()) ? d : null);
const blank = (x) => x === null || x === undefined;

// state.support as the agent and the API read it (every field but fundingKeys), or null when there
// is none or it cannot be read: then it is off (spec 10). An `on` document needs a budget in
// (0, 25], fees and sweeps of at least 0, funding keys that are a list, and either no start yet
// (since null: switched on, fixed at the next valuation) or a start with its time, a capital
// above 0 and its mode. An `off` one is kept for the status, with each unsound field as null.
function readSupport(stored) {
  if (!isObject(stored) || typeof stored.on !== 'boolean') return null;
  const s = {
    on: stored.on,
    since: dateOf(stored.since),
    startQuote: finite(stored.startQuote) && stored.startQuote > 0 ? stored.startQuote : null,
    budgetPct: finite(stored.budgetPct) && stored.budgetPct > 0 && stored.budgetPct <= MAX_BUDGET_PCT ? stored.budgetPct : null,
    feesInQuote: finite(stored.feesInQuote) && stored.feesInQuote >= 0 ? stored.feesInQuote : null,
    outQuote: finite(stored.outQuote) && stored.outQuote >= 0 ? stored.outQuote : null,
    capitalQuote: finite(stored.capitalQuote) ? stored.capitalQuote : null,
    mode: MODES.includes(stored.mode) ? stored.mode : null,
    by: typeof stored.by === 'string' ? stored.by : null,
    at: dateOf(stored.at),
    offAt: dateOf(stored.offAt),
    offReason: OFF_REASONS.includes(stored.offReason) ? stored.offReason : null,
  };
  if (!s.on) return s;
  if (s.budgetPct === null || s.feesInQuote === null || s.outQuote === null) return null;
  if (stored.fundingKeys !== undefined && !Array.isArray(stored.fundingKeys)) return null;
  if (blank(stored.since)) return blank(stored.startQuote) ? s : null;
  return s.since !== null && s.startQuote !== null && s.mode !== null ? s : null;
}

// On, and its start fixed: the overlay applies, the floor is checked, funding is counted.
const supportStarted = (s) => Boolean(s && s.on && s.since !== null);

// Spec 6.1: floorQuote = startQuote × (1 − budgetPct / 100) − outQuote. Sweeps lower it only for a
// live start: on paper, funding moves the live wallet's money, never the paper row's.
// → a number, or null before the start is fixed.
function floorQuote(s) {
  if (!s || s.since === null || s.startQuote === null || s.budgetPct === null) return null;
  const out = s.mode === 'live' ? s.outQuote ?? 0 : 0;
  return s.startQuote * (1 - s.budgetPct / 100) - out;
}

// Spec 9: the capital less the floor, never below 0. The capital defaults to the last valuation the
// agent stored on it. → a number, or null when either is unknown.
function budgetLeftQuote(s, capitalQuote = s ? s.capitalQuote : null) {
  const floor = floorQuote(s);
  if (floor === null || !finite(capitalQuote)) return null;
  return Math.max(0, capitalQuote - floor);
}

// What decideSignal and the risk checks take while support mode is on, started and allowed by the
// deployment (two keys, spec 3), from the deployment's settings (spec 7). Null otherwise: today's
// strategy, unchanged.
function supportOverlay(s, config) {
  if (!supportStarted(s) || !config.support || !config.support.allowed) return null;
  const c = config.support;
  return Object.freeze({ bandFeeMult: c.bandFeeMult, edgeBps: c.edgeBps, sellMult: c.sellMult, targetTokenPct: c.targetTokenPct, frontrunPct: c.frontrunPct });
}

// Spec 4.2: the active version's table (stage 1's when it has none) with support mode's
// trending_down row. The other rows stay the version's. A table that is not an object is returned
// as it is: rowFor reads every state of it as unknown, and nothing trades.
function supportTable(table) {
  const rows = table ?? STATE_TABLE;
  if (!isObject(rows)) return rows;
  return Object.freeze({ ...rows, trending_down: SUPPORT_TRENDING_DOWN });
}

// Spec 6.3: while support mode is on for the live row, the drawdown peak follows the capital less
// the fees it was given (feesInQuote), so spending them never trips the kill. Any other time, the
// capital itself.
function peakBasisQuote({ support, mode, capitalQuote }) {
  if (supportStarted(support) && support.mode === 'live' && mode === 'live' && finite(capitalQuote)) return capitalQuote - (support.feesInQuote ?? 0);
  return capitalQuote;
}

module.exports = { readSupport, supportStarted, floorQuote, budgetLeftQuote, supportOverlay, supportTable, peakBasisQuote, OFF_REASONS, SUPPORT_TRENDING_DOWN };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/support.test.js`
Expected: `ℹ tests 7`, `ℹ pass 7`, `ℹ fail 0`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1423`, `ℹ pass 1423`, `ℹ fail 0`.

- [ ] **Step 6: Commit**

```bash
git add src/engine/support.js src/engine/support.test.js
git ls-files --eol src/engine/support.js src/engine/support.test.js
git commit -m "Support mode: the pure support module" -m "src/engine/support.js reads state.support (unreadable means off), and works out the floor and the budget left, the overlay decideSignal and the checks take, support mode's trending_down row, and the drawdown peak's basis." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: both lines start `i/lf    w/lf`.

---

### Task 3: `decideSignal` with the overlay

**Spec:** §4.1 (the band and its one-fee floor), §4.2 (the sell multiplier, the target, the `trending_down` row, the other rows, size on the side's threshold), §5 (Claude's caution).

**Files:**
- Modify: `src/engine/signal.js` (`decideSignal` takes `support = null`)
- Test: `src/engine/signal.test.js` (append)

**Interfaces:**
- Consumes: `supportTable` from `src/engine/support.js` (Task 2). The overlay's shape is `{ bandFeeMult, edgeBps, sellMult, targetTokenPct, frontrunPct }`.
- Produces: `decideSignal({ ..., strategy = null, support = null })` → `{ action, reason, d, t, sizeQuote, state }`. While support mode is on, `t` is the side's own threshold and `reason` ends `, support mode`.

**Support mode off:** with `support` null, every line computes what it computes today: `c` is `2 × totalFee / 1e6`, the edge and the target are the strategy's, and the sell threshold is `t`. The 21 existing tests in `src/engine/signal.test.js` pass unchanged, including the grid test 'the baseline version decides exactly as stage 1 …'. The shadow and the replay never pass `support`.

- [ ] **Step 1: Write the failing tests**

Append to `src/engine/signal.test.js`:

```js
// ---- Support mode (support spec 4.1, 4.2) ----
// The overlay at the spec's defaults. A 1% pool: the band is one fee plus 10 bps, 1.1%. The token
// share is at support mode's 60% target unless a test says otherwise, so the skew is 0.
const SUPPORT = Object.freeze({ bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });
const sup = (o = {}) => sig({ support: SUPPORT, tokenValueShare: 0.6, ...o });

test('support mode: on a 1% pool the band is one fee plus 10 bps (1.1%), against 2.5% without it', () => {
  close(sig({ mid: 0.985 }).t, 0.025);
  assert.equal(sig({ mid: 0.985 }).reason, 'inside_band');
  const s = sup({ mid: 0.985 });
  close(s.t, 0.011);
  assert.equal(s.action, 'buy');
  assert.equal(s.reason, 'd -1.50% beyond t 1.10%, skew 0.00, support mode');
  close(s.sizeQuote, 50 * (0.015 / 0.022));
});

test('support mode: the band never drops below one pool fee, whatever SUPPORT_BAND_FEE_MULT says', () => {
  close(sup({ support: { ...SUPPORT, bandFeeMult: 0.5 }, mid: 0.98 }).t, 0.011);
  close(sup({ support: { ...SUPPORT, bandFeeMult: 2, edgeBps: 0 }, mid: 0.98 }).t, 0.02);
});

test('support mode: a sale needs SUPPORT_SELL_MULT times the band, and is sized and reported on that threshold', () => {
  assert.equal(sup({ mid: 1.015 }).reason, 'inside_band', '1.5% is under 1.5 x 1.1%');
  const s = sup({ mid: 1.02 });
  assert.equal(s.action, 'sell');
  close(s.t, 0.0165);
  close(s.sizeQuote, 50 * (0.02 / 0.033));
  assert.match(s.reason, /beyond t 1\.65%, skew 0\.00, support mode$/);
  close(sup({ mid: 0.98 }).sizeQuote, 50 * (0.02 / 0.022));
});

test('support mode: the inventory target is SUPPORT_TARGET_TOKEN_PCT in the skew term', () => {
  // Half in the token: the skew is -0.1 against 60%, so a sale needs 1.2 x 1.65% = 1.98%.
  assert.equal(sup({ mid: 1.019, tokenValueShare: 0.5 }).reason, 'inside_band');
  assert.equal(sup({ mid: 1.02, tokenValueShare: 0.5 }).action, 'sell');
  // 70% in the token: the skew is +0.1, so a buy needs 1.2 x 1.1% = 1.32%.
  assert.equal(sup({ mid: 0.987, tokenValueShare: 0.7 }).reason, 'inside_band');
  assert.equal(sup({ mid: 0.986, tokenValueShare: 0.7 }).action, 'buy');
});

test('support mode: trending_down buys on 1.5x the band at half size; manipulated and unknown still never trade', () => {
  const down = eff('trending_down');
  assert.equal(sig({ mid: 0.95, effective: down }).reason, 'buys_off', 'today trending_down never buys');
  const s = sup({ mid: 0.95, effective: down });
  assert.equal(s.action, 'buy');
  close(s.t, 0.0165);
  close(s.sizeQuote, 25);
  assert.equal(sup({ mid: 1.05, effective: down }).action, 'sell');
  for (const st of ['manipulated', 'unknown']) assert.equal(sup({ mid: 0.5, effective: eff(st) }).reason, `state_${st}`);
});

test('support mode keeps the active version\'s other rows, and Claude\'s suggest can still only make it more careful', () => {
  const table = { ...STATE_TABLE, volatile: { thresholdMult: 3, sizeMult: 0.25, allowBuys: true, allowSells: false } };
  const strategy = { edgeBps: 50, targetTokenPct: 50, sizeScale: 1, table };
  const v = sup({ mid: 0.95, effective: eff('volatile'), strategy });
  assert.equal(v.action, 'buy');
  close(v.t, 0.033);
  close(v.sizeQuote, 50 * (0.05 / 0.066) * 0.25);
  assert.equal(sup({ mid: 1.1, effective: eff('volatile'), strategy }).reason, 'sells_off');
  const careful = sup({ mid: 0.95, effective: eff('calm', { threshold_mult: 2, size_mult: 0.5, allow_buys: false }) });
  close(careful.t, 0.022);
  assert.equal(careful.reason, 'buys_off');
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/signal.test.js`
Expected: `ℹ fail 6`. For example, `0.025 is not 0.011`: `decideSignal` ignores `support`.

- [ ] **Step 3: Take the overlay in `decideSignal`**

Replace in `src/engine/signal.js`, this:

```js
const { clampSuggest } = require('../intel/merge');
```

with this:

```js
const { clampSuggest } = require('../intel/merge');
const { supportTable } = require('./support');
```

Replace in `src/engine/signal.js`, this:

```js
// Spec 5.1 steps 2-7. Pure. `strategy` is the active version's runtime view (stage 2 spec 3.1,
// strategyOf: { edgeBps, targetTokenPct, sizeScale, table }; other keys are ignored). Left out, it
// is stage 1's (stage1Strategy). `engine` still gives minTradeQuote. sizeScale can only shrink a
// trade: it is clamped to [0, 1], and a value that is not a number waits (below_min_trade).
function decideSignal({ mid, ref, totalFee, capitalQuote, tokenValueShare, effective, engine, limits, strategy = null }) {
  const s = strategy || stage1Strategy(engine);
  const refValue = ref !== null && typeof ref === 'object' ? ref.value : ref;
  const state = effective && effective.state ? effective.state : 'unknown';
  const wait = (reason, d = 0, t = 0) => ({ action: 'wait', reason, d, t, sizeQuote: 0, state });
  if (!(Number.isFinite(mid) && mid > 0) || !(Number.isFinite(refValue) && refValue > 0)) return wait('no_price');

  const row = rowFor(state, s.table);
  const suggest = clampSuggest(effective && effective.suggest);
  const d = (mid - refValue) / refValue;
  const c = (2 * totalFee) / 1e6;
  const t = (c + s.edgeBps / 1e4) * (row.thresholdMult ?? 1) * suggest.threshold_mult;
  if (row.sizeMult === 0) return wait(`state_${state}`, d, t);
  if (!(capitalQuote > 0)) return wait('no_capital', d, t);

  const skew = tokenValueShare - s.targetTokenPct / 100;
  let action = 'wait';
  if (d < -t * (1 + Math.max(0, skew) * 2)) action = 'buy';
  else if (d > t * (1 + Math.max(0, -skew) * 2)) action = 'sell';
  if (action === 'wait') return wait('inside_band', d, t);
  if (action === 'buy' && !(row.allowBuys && suggest.allow_buys)) return wait('buys_off', d, t);
  if (action === 'sell' && !(row.allowSells && suggest.allow_sells)) return wait('sells_off', d, t);

  let maxTrade = (capitalQuote * limits.maxTradePct) / 100;
  if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) maxTrade = Math.min(maxTrade, Number(limits.maxTradeQuote));
  const sizeScale = Math.min(1, Math.max(0, s.sizeScale));
  const sizeQuote = maxTrade * Math.min(1, Math.abs(d) / (2 * t)) * row.sizeMult * suggest.size_mult * sizeScale;
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return wait('below_min_trade', d, t);

  const reason = `d ${(d * 100).toFixed(2)}% beyond t ${(t * 100).toFixed(2)}%, skew ${skew.toFixed(2)}`;
  return { action, reason, d, t, sizeQuote, state };
}
```

with this:

```js
// Spec 5.1 steps 2-7. Pure. `strategy` is the active version's runtime view (stage 2 spec 3.1,
// strategyOf: { edgeBps, targetTokenPct, sizeScale, table }; other keys are ignored). Left out, it
// is stage 1's (stage1Strategy). `engine` still gives minTradeQuote. sizeScale can only shrink a
// trade: it is clamped to [0, 1], and a value that is not a number waits (below_min_trade).
// `support` is support mode's overlay (src/engine/support.js supportOverlay). Null while support
// mode is off: then every line decides as it did before it. While it is on (support spec 4.1, 4.2)
// the band's base is bandFeeMult pool fees (never under one) plus its edgeBps, a sale needs
// sellMult times the band (never less than the band), the inventory target is its targetTokenPct,
// and trending_down buys (supportTable). A side's own threshold sizes its trade and is the `t`
// returned. The shadow and the replay never pass it.
function decideSignal({ mid, ref, totalFee, capitalQuote, tokenValueShare, effective, engine, limits, strategy = null, support = null }) {
  const s = strategy || stage1Strategy(engine);
  const refValue = ref !== null && typeof ref === 'object' ? ref.value : ref;
  const state = effective && effective.state ? effective.state : 'unknown';
  const wait = (reason, d = 0, t = 0) => ({ action: 'wait', reason, d, t, sizeQuote: 0, state });
  if (!(Number.isFinite(mid) && mid > 0) || !(Number.isFinite(refValue) && refValue > 0)) return wait('no_price');

  const row = rowFor(state, support ? supportTable(s.table) : s.table);
  const suggest = clampSuggest(effective && effective.suggest);
  const d = (mid - refValue) / refValue;
  const c = support ? (Math.max(1, support.bandFeeMult) * totalFee) / 1e6 : (2 * totalFee) / 1e6;
  const edgeBps = support ? support.edgeBps : s.edgeBps;
  const t = (c + edgeBps / 1e4) * (row.thresholdMult ?? 1) * suggest.threshold_mult;
  if (row.sizeMult === 0) return wait(`state_${state}`, d, t);
  if (!(capitalQuote > 0)) return wait('no_capital', d, t);

  const targetTokenPct = support ? support.targetTokenPct : s.targetTokenPct;
  const skew = tokenValueShare - targetTokenPct / 100;
  const tSell = support ? t * Math.max(1, support.sellMult) : t;
  let action = 'wait';
  if (d < -t * (1 + Math.max(0, skew) * 2)) action = 'buy';
  else if (d > tSell * (1 + Math.max(0, -skew) * 2)) action = 'sell';
  if (action === 'wait') return wait('inside_band', d, t);
  const tSide = action === 'sell' ? tSell : t;
  if (action === 'buy' && !(row.allowBuys && suggest.allow_buys)) return wait('buys_off', d, tSide);
  if (action === 'sell' && !(row.allowSells && suggest.allow_sells)) return wait('sells_off', d, tSide);

  let maxTrade = (capitalQuote * limits.maxTradePct) / 100;
  if (limits.maxTradeQuote !== null && limits.maxTradeQuote !== undefined) maxTrade = Math.min(maxTrade, Number(limits.maxTradeQuote));
  const sizeScale = Math.min(1, Math.max(0, s.sizeScale));
  const sizeQuote = maxTrade * Math.min(1, Math.abs(d) / (2 * tSide)) * row.sizeMult * suggest.size_mult * sizeScale;
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return wait('below_min_trade', d, tSide);

  const reason = `d ${(d * 100).toFixed(2)}% beyond t ${(tSide * 100).toFixed(2)}%, skew ${skew.toFixed(2)}${support ? ', support mode' : ''}`;
  return { action, reason, d, t: tSide, sizeQuote, state };
}
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/signal.test.js`
Expected: `ℹ tests 27`, `ℹ pass 27`, `ℹ fail 0`. That is the 21 existing tests, unchanged, plus 6 new ones.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1429`, `ℹ pass 1429`, `ℹ fail 0`. Every caller of `decideSignal` (the tick, the shadow, the replay) still passes no `support`, and their tests pass unchanged.

- [ ] **Step 6: Commit**

```bash
git add src/engine/signal.js src/engine/signal.test.js
git ls-files --eol src/engine/signal.js src/engine/signal.test.js
git commit -m "Support mode: decideSignal takes the overlay" -m "With support mode's overlay, the band is SUPPORT_BAND_FEE_MULT pool fees (never under one) plus SUPPORT_EDGE_BPS, a sale needs SUPPORT_SELL_MULT times it, the target is SUPPORT_TARGET_TOKEN_PCT and trending_down buys at half size. Without it, nothing changes." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: both lines start `i/lf    w/lf`.

---

### Task 4: `frontrun_guard`

**Spec:** §4.3 (the measure, the limit, unknowns, the placement), §10 (fail closed), §11 (the guard at, over, unknown, opposite side).

**Files:**
- Modify: `src/db/trades.js` (`tradeStats` takes `impactSide = null`)
- Modify: `src/risk/checks.js` (`frontrun_guard`, `SUPPORT_ORDER`)
- Modify: `src/risk/index.js` (`runChecks` runs `SUPPORT_ORDER` when `ctx.support` is set)
- Modify: `src/agent/checkContext.js` (`checkProposal` takes `support = null`)
- Test: `src/db/trades.test.js`, `src/risk/checks.test.js`, `src/risk/index.test.js` (append to each)

**Interfaces:**
- Consumes: the overlay (Task 2's shape; `frontrunPct` is read here).
- Produces:
  - `tradeStats(db, { mode, versionId, blockTimeNow, quoteDecimals, impactSide = null })`. With `impactSide`, its answer also has `sideMove60mBps`: the summed `priceMoveBps` of that side's impacts (fix pass 2; the first version summed slippage as `sideImpact60mBps`).
  - `frontrun_guard(ctx)`, which reads `ctx.poolRead.totalFee`, `ctx.support.frontrunPct`, `ctx.sideMove60mBps` and `ctx.proposal.impactBps` (which it converts with `priceMoveBps`).
  - `SUPPORT_ORDER`: the 17 codes, with `frontrun_guard` right after `window_move`.
  - `checkProposal({ ..., support = null })`. With `support` set, the context also carries `support` and `sideMove60mBps`.

**Support mode off:**
- `runChecks` runs `ORDER` unless `ctx.support` is set. The existing tests in `src/risk/index.test.js` still see 16 results in `ORDER`.
- `tradeStats` without `impactSide` returns today's object. The pinned `deepEqual` in `src/db/trades.test.js` passes unchanged.
- `checkProposal` without `support` builds today's context. The shadow and the tick (until Task 8) pass none.

- [ ] **Step 1: Write the failing tests**

Append to `src/db/trades.test.js`:

```js
// Support mode's frontrun_guard (support spec 4.3): the same side's impact in the last hour.
test('tradeStats with impactSide: the same side\'s impact over 60 min, pending counted, reverts and older trades left out; an unknown impact is NaN', async () => {
  await insertTrade(db, trade({ blockTime: NOW - 600, impactBps: 30 }));
  await insertTrade(db, trade({ status: 'pending', blockTime: null, blockNumber: null, quoteRaw: '0', amountInRaw: q(2), impactBps: 12 }));
  await insertTrade(db, trade({ side: 'sell', blockTime: NOW - 300, impactBps: 40 }));
  await insertTrade(db, trade({ status: 'reverted', blockTime: NOW - 200, quoteRaw: '0', impactBps: 50 }));
  await insertTrade(db, trade({ blockTime: NOW - 4000, impactBps: 70 }));
  await insertTrade(db, trade({ mode: 'live', blockTime: NOW - 100, impactBps: 90 }));
  const side = (impactSide) => tradeStats(db, { mode: 'paper', blockTimeNow: NOW, quoteDecimals: 18, impactSide });
  const buys = await side('buy');
  assert.equal(buys.sideImpact60mBps, 42);
  assert.equal(buys.ourImpact60mBps, 82, 'window_move still sums both sides');
  assert.equal((await side('sell')).sideImpact60mBps, 40, 'the other side\'s trades do not count');
  assert.equal(Object.hasOwn(await stats(), 'sideImpact60mBps'), false, 'left out without impactSide');
  await insertTrade(db, trade({ blockTime: NOW - 60, impactBps: null }));
  assert.ok(Number.isNaN((await side('buy')).sideImpact60mBps));
  assert.equal((await side('sell')).sideImpact60mBps, 40);
});
```

Append to `src/risk/checks.test.js`:

```js
// ---- frontrun_guard (support spec 4.3) ----
const SUPPORT = Object.freeze({ bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });

test('frontrun_guard: the same side\'s impact over 60 min plus this trade\'s, at most 80% of a round trip\'s fees (160 bps on a 1% pool)', () => {
  ok(C.frontrun_guard(riskCtx({ support: SUPPORT, sideImpact60mBps: 140 })), 'frontrun_guard'); // 140 + 20 = 160: at the limit
  const r = C.frontrun_guard(riskCtx({ support: SUPPORT, sideImpact60mBps: 141 }));
  blocked(r, 'frontrun_guard');
  assert.match(r.detail, /161\.00 bps > 160\.00/);
  ok(C.frontrun_guard(riskCtx({ support: SUPPORT, sideImpact60mBps: 290, poolRead: { totalFee: 20000 } })), 'frontrun_guard'); // a 2% pool: 320 bps
  ok(C.frontrun_guard(riskCtx({ support: { ...SUPPORT, frontrunPct: 100 }, sideImpact60mBps: 180 })), 'frontrun_guard');
});

test('frontrun_guard: an unknown fee, share or same-side history blocks; a negative impact never offsets', () => {
  for (const over of [
    { poolRead: { totalFee: undefined } }, { poolRead: { totalFee: null } }, { sideImpact60mBps: NaN }, { sideImpact60mBps: undefined },
    { proposal: { impactBps: null } }, { support: { ...SUPPORT, frontrunPct: undefined } }, { support: null },
  ]) blocked(C.frontrun_guard(riskCtx({ support: SUPPORT, sideImpact60mBps: 0, ...over })), 'frontrun_guard');
  ok(C.frontrun_guard(riskCtx({ support: SUPPORT, sideImpact60mBps: -500, proposal: { impactBps: 150 } })), 'frontrun_guard');
  blocked(C.frontrun_guard(riskCtx({ support: SUPPORT, sideImpact60mBps: -500, proposal: { impactBps: 161 } })), 'frontrun_guard');
});
```

Append to `src/risk/index.test.js`:

```js
test('with support mode\'s overlay, frontrun_guard runs too: 17 checks, right after window_move', () => {
  const { SUPPORT_ORDER } = require('./checks');
  const support = { bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 };
  const r = runChecks(riskCtx({ support, sideImpact60mBps: 0 }));
  assert.equal(r.ok, true);
  assert.equal(r.results.length, 17);
  assert.deepEqual(r.results.map((x) => x.code), [...SUPPORT_ORDER]);
  assert.deepEqual(SUPPORT_ORDER.slice(7, 10), ['price_impact', 'window_move', 'frontrun_guard']);
  assert.deepEqual(SUPPORT_ORDER.filter((c) => c !== 'frontrun_guard'), [...ORDER], 'every other check, in the same order');
  const over = runChecks(riskCtx({ support, sideImpact60mBps: 150 }));
  assert.deepEqual(over.results.filter((x) => !x.ok).map((x) => x.code), ['frontrun_guard']);
  assert.equal(runChecks(riskCtx({ sideImpact60mBps: 150 })).results.length, 16, 'without the overlay it does not run');
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/db/trades.test.js src/risk/checks.test.js src/risk/index.test.js`
Expected: `ℹ fail 4`. The guard tests fail with `C.frontrun_guard is not a function`. The `tradeStats` test fails because `sideImpact60mBps` is `undefined`, not `42`. The order test fails because there are 16 results, not 17.

- [ ] **Step 3: Measure the same side in `tradeStats`**

Replace in `src/db/trades.js`, this:

```js
async function tradeStats(db, { mode, versionId = null, blockTimeNow, quoteDecimals }) {
```

with this:

```js
// With `impactSide` ('buy' or 'sell': support mode's frontrun_guard) the answer also has
// sideImpact60mBps: the summed impact (each at least 0) of that side's trades in the last hour,
// pending ones counted, reverts left out. One whose impact is not a number makes it NaN, which
// blocks. Without it, the answer is exactly as before.
async function tradeStats(db, { mode, versionId = null, blockTimeNow, quoteDecimals, impactSide = null }) {
```

Replace in `src/db/trades.js`, this:

```js
  let netBuy24hQuote = 0;
  for (const t of recent) {
```

with this:

```js
  let netBuy24hQuote = 0;
  let sideImpact60mBps = 0;
  for (const t of recent) {
```

Replace in `src/db/trades.js`, this:

```js
      ourVol60mQuote += quote;
    }
```

with this:

```js
      ourVol60mQuote += quote;
      if (t.side === impactSide) sideImpact60mBps += Number.isFinite(t.impactBps) ? Math.max(0, t.impactBps) : NaN;
    }
```

Replace in `src/db/trades.js`, this:

```js
  return {
    lastBuyAt: await lastOf({ side: 'buy' }, ['filled']),
    lastSellAt: await lastOf({ side: 'sell' }, ['filled']),
    lastTradeAt: await lastOf({}, ['filled', 'reverted']),
    tradesLastHour,
    ourImpact60mBps,
    ourVol60mQuote,
    netBuy24hQuote,
  };
}
```

with this:

```js
  const stats = {
    lastBuyAt: await lastOf({ side: 'buy' }, ['filled']),
    lastSellAt: await lastOf({ side: 'sell' }, ['filled']),
    lastTradeAt: await lastOf({}, ['filled', 'reverted']),
    tradesLastHour,
    ourImpact60mBps,
    ourVol60mQuote,
    netBuy24hQuote,
  };
  return impactSide === null ? stats : { ...stats, sideImpact60mBps };
}
```

- [ ] **Step 4: The check and its order**

Replace in `src/risk/checks.js`, this:

```js
  'daily_loss', 'drawdown', 'state', 'band_in_range',
]);
```

with this:

```js
  'daily_loss', 'drawdown', 'state', 'band_in_range',
]);
// Support mode (support spec 4.3): frontrun_guard runs too, right after price_impact and window_move.
const AFTER_WINDOW_MOVE = ORDER.indexOf('window_move') + 1;
const SUPPORT_ORDER = Object.freeze([...ORDER.slice(0, AFTER_WINDOW_MOVE), 'frontrun_guard', ...ORDER.slice(AFTER_WINDOW_MOVE)]);
```

Replace in `src/risk/checks.js`, this:

```js
function volume_share(ctx) {
```

with this:

```js
// Support mode only (support spec 4.3): the price impact of our trades on this side over the last
// 60 min, plus this one's, at most SUPPORT_FRONTRUN_PCT of a round trip's fees: 2 × totalFee, in bps
// (100 pips are 1 bp). A scalper who runs ahead of those trades then pays more in fees than they
// move the price. An unknown fee, share or same-side history blocks.
function frontrun_guard(ctx) {
  const code = 'frontrun_guard';
  const fee = num(ctx.poolRead && ctx.poolRead.totalFee);
  const pct = num(ctx.support && ctx.support.frontrunPct);
  const past = num(ctx.sideImpact60mBps);
  const now = num(ctx.proposal.impactBps);
  if (!finite(fee, pct, past, now) || fee < 0 || !(pct > 0)) return fail(code, 'fee or same-side impact history unknown');
  const max = (pct / 100) * ((2 * fee) / 100);
  const total = Math.max(0, past) + Math.max(0, now); // a negative impact never offsets the hour
  if (total > max) return fail(code, `our ${ctx.proposal.action} impact over 60 min would be ${total.toFixed(2)} bps > ${max.toFixed(2)} (${pct}% of a round trip's fees)`);
  return pass(code, `${total.toFixed(2)} of ${max.toFixed(2)} bps`);
}

function volume_share(ctx) {
```

Replace in `src/risk/checks.js`, this:

```js
  window_move, volume_share, net_buy, balance, daily_loss, drawdown, state, band_in_range,
});

module.exports = { ...CHECKS, CHECKS, ORDER };
```

with this:

```js
  window_move, frontrun_guard, volume_share, net_buy, balance, daily_loss, drawdown, state, band_in_range,
});

module.exports = { ...CHECKS, CHECKS, ORDER, SUPPORT_ORDER };
```

Replace in `src/risk/index.js`, this:

```js
const { CHECKS, ORDER } = require('./checks');
```

with this:

```js
const { CHECKS, ORDER, SUPPORT_ORDER } = require('./checks');
```

Replace in `src/risk/index.js`, this:

```js
  const results = ORDER.map((code) => {
```

with this:

```js
  // Support mode's overlay (ctx.support) adds frontrun_guard; without it, today's 16 checks.
  const results = (ctx.support ? SUPPORT_ORDER : ORDER).map((code) => {
```

- [ ] **Step 5: Pass the overlay through `checkProposal`**

Replace in `src/agent/checkContext.js`, this:

```js
// read (readAt) to now(), read here at check time (final review item 14). → runChecks' result.
async function checkProposal({
  db, config, poolInfo, mode, versionId = null, read, readAt, now, proposal, limits, state, effective, capitalQuote, portfolio, balances, stateTable,
}) {
  const stats = await tradeStats(db, { mode, versionId, blockTimeNow: read.blockTime, quoteDecimals: poolInfo.quoteDecimals });
```

with this:

```js
// read (readAt) to now(), read here at check time (final review item 14). `support` is support
// mode's overlay (null while it is off): with it, frontrun_guard runs too, on this mode's
// impact on the proposal's side over the last hour (support spec 4.3). → runChecks' result.
async function checkProposal({
  db, config, poolInfo, mode, versionId = null, read, readAt, now, proposal, limits, state, effective, capitalQuote, portfolio, balances, stateTable, support = null,
}) {
  const side = support ? { impactSide: proposal.action } : {};
  const stats = await tradeStats(db, { mode, versionId, blockTimeNow: read.blockTime, quoteDecimals: poolInfo.quoteDecimals, ...side });
```

Replace in `src/agent/checkContext.js`, this:

```js
    balances, gasReserveHype: config.gas.reserveHype, quoteIsNative: poolInfo.quoteIsNative, bandInRange: false, stateTable,
  });
```

with this:

```js
    balances, gasReserveHype: config.gas.reserveHype, quoteIsNative: poolInfo.quoteIsNative, bandInRange: false, stateTable,
    ...(support ? { support, sideImpact60mBps: stats.sideImpact60mBps } : {}),
  });
```

- [ ] **Step 6: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/db/trades.test.js src/risk/checks.test.js src/risk/index.test.js`
Expected: `ℹ tests 84`, `ℹ pass 84`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1433`, `ℹ pass 1433`, `ℹ fail 0`. The agent, shadow and replay tests, which check full decisions with 16 checks, pass unchanged.

- [ ] **Step 8: Commit**

```bash
git add src/db/trades.js src/db/trades.test.js src/risk/checks.js src/risk/checks.test.js src/risk/index.js src/risk/index.test.js src/agent/checkContext.js
git ls-files --eol src/db/trades.js src/db/trades.test.js src/risk/checks.js src/risk/checks.test.js src/risk/index.js src/risk/index.test.js src/agent/checkContext.js
git commit -m "Support mode: frontrun_guard" -m "While support mode's overlay is given, runChecks runs a 17th check after window_move: our same-side impact over 60 min plus the trade's must stay within SUPPORT_FRONTRUN_PCT of 2 x totalFee; an unknown fee or history blocks. tradeStats measures the side only when asked; without the overlay nothing changes." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: every line starts `i/lf    w/lf`.

---

### Task 5: The `support` command, and kills turn it off

**Spec:** §3 (the two keys, `on`/`off`, the stored fields, the no-op, the kill), §9 (support events).

**Files:**
- Create: `src/agent/supportCommands.js`
- Modify: `src/db/commands.js` (`COMMAND_TYPES` gains `'support'`)
- Modify: `src/db/events.js` (`EVENT_TYPES` gains `'support'`)
- Modify: `src/agent/commands.js` (validate and plan `support`; a `kill` turns support mode off; `applyCommands` emits the `support` event)
- Test: `src/agent/supportCommands.test.js` (new)

**Interfaces:**
- Consumes:
  - `readSupport` (Task 2);
  - `refuse` from `src/agent/commandShared.js`;
  - `emitEvent`, `STATE_ID`.
- Produces:
  - `validateCommand('support', { on })` → `{ ok: true, body: { on } }`, or `{ ok: false, status: 422, code: 'support_not_allowed', message: 'SUPPORT_MODE_ALLOWED is not true on this deployment' }`, or a 400 `bad_request`.
  - `planSupport(body, { state, config, at, by })` → `{ patch, result, supportEvent? }` or `{ reject }`.
  - `supportOffPatch(state, reason, at)` → `{ 'support.on': false, 'support.offAt': at, 'support.offReason': reason }`, or `{}` when support mode is not on.
  - `emitSupport(db)` → the event's seq. Its data is `{ support: <state.support as stored> }`.
  - `planCommand` for `kill` adds `supportOffPatch(state, 'kill', at)` to its patch, and `supportEvent: true` when support mode was on.

**Support mode off:**
- A `kill` with support mode off plans exactly today's `{ patch: { kill }, result: { killed: true } }`; the new test asserts it.
- The 63 tests in `src/agent/commands.test.js` pass unchanged.
- `EVENT_TYPES` and `COMMAND_TYPES` only gain an entry.

- [ ] **Step 1: Write the failing tests**

Create `src/agent/supportCommands.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { applyCommands, validateCommand, planCommand } = require('./commands');
const { planSupport, supportOffPatch } = require('./supportCommands');
const { insertCommand, listCommands } = require('../db/commands');
const { getState, patchState } = require('../db/state');
const { EVENT_TYPES } = require('../db/events');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig } = require('../../test/helpers/liveWorld');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const AT = new Date(NOW);
const allowed = liveConfig({ SUPPORT_MODE_ALLOWED: 'true' });
const ON = {
  on: true, since: new Date(NOW - 60_000), startQuote: 1000, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: 1000, mode: 'paper',
  by: 'ab12cd34', at: new Date(NOW - 120_000), offAt: null, offReason: null, fundingKeys: [],
};

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

test('validateCommand support: { on } only; on needs SUPPORT_MODE_ALLOWED (422 support_not_allowed); off is always accepted', () => {
  const off = liveConfig();
  assert.deepEqual(validateCommand('support', { on: true }, allowed), { ok: true, body: { on: true } });
  assert.deepEqual(validateCommand('support', { on: false }, off), { ok: true, body: { on: false } });
  assert.deepEqual(validateCommand('support', { on: true }, off), { ok: false, status: 422, code: 'support_not_allowed', message: 'SUPPORT_MODE_ALLOWED is not true on this deployment' });
  for (const body of [{}, { on: 'true' }, { on: 1 }, { on: true, budgetPct: 20 }, null, []]) {
    const v = validateCommand('support', body, allowed);
    assert.deepEqual([v.ok, v.status], [false, 400], JSON.stringify(body));
  }
  assert.ok(EVENT_TYPES.includes('support'));
});

test('planSupport: on stores a fresh support with the budget and no start yet; on again, off again, and on while killed do not', () => {
  assert.deepEqual(planSupport({ on: true }, { state: { kill: null }, config: allowed, at: AT, by: 'ab12cd34' }), {
    patch: {
      support: {
        on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
        by: 'ab12cd34', at: AT, offAt: null, offReason: null, fundingKeys: [],
      },
    },
    result: { on: true, budgetPct: 10 },
  });
  assert.deepEqual(planSupport({ on: true }, { state: { support: ON }, config: allowed, at: AT, by: 'ab12cd34' }), { patch: {}, result: { on: true, unchanged: true } }, 'the budget is never refreshed');
  assert.deepEqual(planSupport({ on: false }, { state: {}, config: allowed, at: AT }), { patch: {}, result: { on: false, unchanged: true } });
  const spent = { ...ON, on: false, offAt: AT, offReason: 'budget_spent' };
  assert.deepEqual(planSupport({ on: false }, { state: { support: spent }, config: allowed, at: AT }), { patch: {}, result: { on: false, unchanged: true } });
  assert.equal(planSupport({ on: true }, { state: { kill: { reason: 'x' } }, config: allowed, at: AT }).reject.code, 'killed');
  assert.equal(planCommand({ type: 'support', body: { on: false }, by: 'learner' }, { state: {}, config: allowed, nowMs: NOW }).reject.code, 'operator_only');
});

test('off, and any kill, turn it off with when and why; an unreadable support is already off', () => {
  assert.deepEqual(planSupport({ on: false }, { state: { support: ON }, config: allowed, at: AT }), {
    patch: { 'support.on': false, 'support.offAt': AT, 'support.offReason': 'operator' }, result: { on: false, offReason: 'operator' }, supportEvent: true,
  });
  const kill = { type: 'kill', body: { reason: 'odd fills' }, by: 'ab12cd34' };
  assert.deepEqual(planCommand(kill, { state: { support: ON }, config: allowed, nowMs: NOW }), {
    patch: { kill: { reason: 'odd fills', at: AT, by: 'ab12cd34' }, 'support.on': false, 'support.offAt': AT, 'support.offReason': 'kill' },
    result: { killed: true },
    supportEvent: true,
  });
  assert.deepEqual(planCommand(kill, { state: {}, config: allowed, nowMs: NOW }), {
    patch: { kill: { reason: 'odd fills', at: AT, by: 'ab12cd34' } }, result: { killed: true },
  }, 'without support mode a kill is what it was');
  assert.deepEqual(supportOffPatch({ support: { on: true, budgetPct: 'ten' } }, 'kill', AT), {});
  assert.deepEqual(supportOffPatch({ support: 'on' }, 'kill', AT), {});
  assert.deepEqual(supportOffPatch(null, 'kill', AT), {});
});

test('applyCommands: on, then off, each finished with its result; the off sends a status, then a support event', async () => {
  await getState(db, allowed);
  await insertCommand(db, { type: 'support', body: { on: true }, by: 'ab12cd34' });
  await applyCommands({ db, config: allowed, nowMs: NOW });
  let s = (await getState(db, allowed)).support;
  assert.deepEqual([s.on, s.since, s.startQuote, s.budgetPct, s.by, s.at], [true, null, null, 10, 'ab12cd34', AT]);
  assert.deepEqual((await listCommands(db, { limit: 1 }))[0].result, { on: true, budgetPct: 10 });
  assert.equal(await db.collection('events').countDocuments({ type: 'support' }), 0, 'no support event until its start is fixed');

  await insertCommand(db, { type: 'support', body: { on: false }, by: 'ab12cd34' });
  await applyCommands({ db, config: liveConfig(), nowMs: NOW + 5000 });
  s = (await getState(db, allowed)).support;
  assert.deepEqual([s.on, s.offAt, s.offReason], [false, new Date(NOW + 5000), 'operator']);
  const events = await db.collection('events').find({}).sort({ seq: 1 }).toArray();
  assert.deepEqual(events.map((e) => e.type), ['status', 'status', 'support']);
  assert.equal(events[2].data.support.offReason, 'operator');
});

test('an operator kill turns support mode off in the same write, with a support event after the status', async () => {
  await getState(db, allowed);
  await patchState(db, { support: ON });
  await insertCommand(db, { type: 'kill', body: { reason: 'odd fills' }, by: 'ab12cd34' });
  await applyCommands({ db, config: allowed, nowMs: NOW });
  const state = await getState(db, allowed);
  assert.equal(state.kill.reason, 'odd fills');
  assert.deepEqual([state.support.on, state.support.offReason, state.support.offAt, state.support.startQuote], [false, 'kill', AT, 1000]);
  assert.deepEqual((await db.collection('events').find({}).sort({ seq: 1 }).toArray()).map((e) => e.type), ['status', 'support']);
  assert.deepEqual((await listCommands(db, { limit: 1 }))[0].result, { killed: true });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/supportCommands.test.js`
Expected: FAIL with `Cannot find module './supportCommands'`.

- [ ] **Step 3: The command and event types**

Replace in `src/db/commands.js`, this:

```js
  'trade_settle',
];
```

with this:

```js
  'trade_settle',
  // Support mode's runtime switch (support spec 3).
  'support',
];
```

Replace in `src/db/events.js`, this:

```js
const EVENT_TYPES = ['tick', 'decision', 'trade', 'intel', 'anomaly', 'funding', 'status', 'learning'];
```

with this:

```js
// `support` (support spec 9): support mode's start was fixed, or it turned off; its data is emitSupport's.
const EVENT_TYPES = ['tick', 'decision', 'trade', 'intel', 'anomaly', 'funding', 'status', 'learning', 'support'];
```

- [ ] **Step 4: Plan the command**

Create `src/agent/supportCommands.js`:

```js
'use strict';
const { STATE_ID } = require('../db/state');
const { emitEvent } = require('../db/events');
const { readSupport } = require('../engine/support');
const { refuse } = require('./commandShared');

// Support mode's runtime switch (support spec 3), and what turns it off. commands.js plans the
// `support` command with planSupport; a kill from any source turns support mode off in its own
// patch (supportOffPatch); a start or a stop goes out as a `support` event (emitSupport).

// The patch that turns support mode off, with when and why (one of OFF_REASONS), or {} when it is
// not on. A stored support that cannot be read is off already (spec 10), and is left as it is.
function supportOffPatch(state, reason, at) {
  const s = readSupport(state && state.support);
  if (!s || !s.on) return {};
  return { 'support.on': false, 'support.offAt': at, 'support.offReason': reason };
}

// `support` { on }. On, from off, stores a fresh document with no start yet: the tick fixes `since`,
// `startQuote` and `mode` at its next valuation (supportStep.js). The budget is SUPPORT_BUDGET_PCT
// now; the other settings are read on each decision. On while on and off while off change nothing
// (the budget is never refreshed). Off is always accepted. On is refused while the agent is
// killed: the kill turned support mode off, and only a resume ends it.
// → { patch, result, supportEvent? } or { reject }.
function planSupport(body, { state, config, at, by }) {
  const s = readSupport(state.support);
  const on = Boolean(s && s.on);
  if (body.on) {
    if (on) return { patch: {}, result: { on: true, unchanged: true } };
    if (state.kill) return refuse('killed', 'the agent is killed: resume it before support mode can be turned on');
    const { budgetPct } = config.support;
    return {
      patch: {
        support: {
          on: true, since: null, startQuote: null, budgetPct, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
          by: by || 'operator', at, offAt: null, offReason: null, fundingKeys: [],
        },
      },
      result: { on: true, budgetPct },
    };
  }
  if (!on) return { patch: {}, result: { on: false, unchanged: true } };
  return { patch: supportOffPatch(state, 'operator', at), result: { on: false, offReason: 'operator' }, supportEvent: true };
}

// The `support` event: state.support as stored. eventView renders it as GET /api/status → support.
// → its seq.
async function emitSupport(db) {
  const doc = await db.collection('state').findOne({ _id: STATE_ID }, { projection: { support: 1 } });
  return emitEvent(db, 'support', { support: doc && doc.support !== undefined ? doc.support : null });
}

module.exports = { planSupport, supportOffPatch, emitSupport };
```

Replace in `src/agent/commands.js`, this:

```js
const { settleRefusal, settleContext, settleOutcome } = require('./settleCommands');
```

with this:

```js
const { settleRefusal, settleContext, settleOutcome } = require('./settleCommands');
const { planSupport, supportOffPatch, emitSupport } = require('./supportCommands');
```

Replace in `src/agent/commands.js`, this:

```js
    default:
      return bad(`unknown command "${type}"`);
```

with this:

```js
    // Support mode's runtime switch (support spec 3): on needs the deployment key, off never does.
    case 'support': {
      const extra = onlyKeys(b, ['on']);
      if (extra) return bad(`unknown field "${extra}"`);
      if (typeof b.on !== 'boolean') return bad('on: true or false');
      if (b.on && !config.support.allowed) return { ok: false, status: 422, code: 'support_not_allowed', message: 'SUPPORT_MODE_ALLOWED is not true on this deployment' };
      return { ok: true, body: { on: b.on } };
    }
    default:
      return bad(`unknown command "${type}"`);
```

Replace in `src/agent/commands.js`, this:

```js
    case 'kill':
      return { patch: { kill: { reason: v.body.reason, at, by: cmd.by || 'operator' } }, result: { killed: true } };
```

with this:

```js
    // A kill also turns support mode off, in the same write (support spec 3).
    case 'kill': {
      const off = supportOffPatch(state, 'kill', at);
      const plan = { patch: { kill: { reason: v.body.reason, at, by: cmd.by || 'operator' }, ...off }, result: { killed: true } };
      return Object.keys(off).length ? { ...plan, supportEvent: true } : plan;
    }
    case 'support':
      return planSupport(v.body, { state, config, at, by: cmd.by });
```

Replace in `src/agent/commands.js`, this:

```js
    await emitStatus(db, config, { command });
    if (status === 'applied' && out.learning) await emitLearning(db, out.learning);
```

with this:

```js
    await emitStatus(db, config, { command });
    if (status === 'applied' && out.learning) await emitLearning(db, out.learning);
    if (status === 'applied' && out.supportEvent) await emitSupport(db);
```

- [ ] **Step 5: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/supportCommands.test.js src/agent/commands.test.js src/db/events.test.js`
Expected: `ℹ tests 72`, `ℹ pass 72`, `ℹ fail 0`.

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1438`, `ℹ pass 1438`, `ℹ fail 0`.

- [ ] **Step 7: Commit**

```bash
git add src/agent/supportCommands.js src/agent/supportCommands.test.js src/agent/commands.js src/db/commands.js src/db/events.js
git ls-files --eol src/agent/supportCommands.js src/agent/supportCommands.test.js src/agent/commands.js src/db/commands.js src/db/events.js
git commit -m "Support mode: the support command, and a kill turns it off" -m "support { on } is validated on the server and the agent (on needs SUPPORT_MODE_ALLOWED: 422 support_not_allowed) and planned in supportCommands.js: on stores a fresh support with SUPPORT_BUDGET_PCT and no start yet, on again changes nothing, off turns it off. An operator kill turns it off in the same write; each turn-off emits a support event." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: every line starts `i/lf    w/lf`.

---

### Task 6: Funding counted, and the peak without the fees

**Spec:** §6.1 (fees in and sweeps out), §6.3 (the day start and the peak), §11 (a funding claim while on).

**Files:**
- Modify: `src/exec/portfolio.js` (`rollDay` takes `peakBasisQuote`)
- Modify: `src/funding/claim.js` (`countSupportFunding`; `bookFunding` counts and skips the peak raise)
- Test: `src/exec/portfolio.test.js` (append); `src/funding/claim.support.test.js` (new)

**Interfaces:**
- Consumes: `readSupport`, `supportStarted` (Task 2); `STATE_ID` from `src/db/state.js`.
- Produces:
  - `rollDay(portfolio, { day, capitalQuote, peakBasisQuote = capitalQuote })`. Task 8 passes the basis from `marketStep`.
  - `bookFunding(db, poolInfo, signedRaw, nowMs, key)` updates `state.support.feesInQuote` (money in) or `outQuote` (money out) once per key, and leaves the peak alone for money in while support mode counts it.

**Support mode off:**
- `rollDay` without a basis uses the capital, as today. The existing `rollDay` tests pass unchanged.
- `bookFunding` with no started support writes exactly today's portfolio; the new test proves this for an absent, pending and off support. The existing tests in `src/funding/claim.test.js` and `src/agent/recover.test.js` pass unchanged.

- [ ] **Step 1: Write the failing tests**

Append to `src/exec/portfolio.test.js`:

```js
test('rollDay: a peak basis under the capital (support mode leaving its fees out) raises the peak only to the basis', () => {
  const a = rollDay(start(), { day: '2026-12-01', capitalQuote: 110, peakBasisQuote: 100 });
  assert.equal(a.portfolio.peakCapitalQuote, 100);
  assert.equal(a.portfolio.dayStartCapitalQuote, 110, 'the day start is the capital, as before');
  assert.equal(rollDay(a.portfolio, { day: '2026-12-01', capitalQuote: 120 }).portfolio.peakCapitalQuote, 120, 'left out, the basis is the capital');
  assert.equal(rollDay(a.portfolio, { day: '2026-12-01', capitalQuote: 120, peakBasisQuote: NaN }).portfolio.peakCapitalQuote, 100);
});
```

Create `src/funding/claim.support.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { bookFunding } = require('./claim');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig } = require('../../test/helpers/liveWorld');

// Support mode and the funding booking (support spec 6.1, 6.3): its own file, because
// claim.test.js keeps the state document between tests.
const E18 = 10n ** 18n;
const NOW = Date.parse('2026-12-01T12:00:00Z');
const config = liveConfig({ SUPPORT_MODE_ALLOWED: 'true' });
const poolInfo = poolInfoFixture();
const ON = {
  on: true, since: new Date(NOW - 60_000), startQuote: 1000, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: 1000, mode: 'live',
  by: 'ab12cd34', at: new Date(NOW - 120_000), offAt: null, offReason: null, fundingKeys: [],
};
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const liveRow = () => savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1000 });
const live = async () => {
  const p = await getPortfolio(db, 'live');
  return [p.fundingQuote, p.dayStartCapitalQuote, p.peakCapitalQuote];
};

test('while support mode is on, fees in raise feesInQuote and the day start but not the peak; a sweep out raises outQuote and lowers both', async () => {
  await getState(db, config);
  await patchState(db, { support: ON });
  await liveRow();
  await bookFunding(db, poolInfo, 2n * E18, NOW, '7:collect');
  assert.deepEqual(await live(), [2, 1002, 1000]);
  await bookFunding(db, poolInfo, -E18, NOW, '7:to-owner');
  assert.deepEqual(await live(), [1, 1001, 999]);
  const s = (await getState(db, config)).support;
  assert.deepEqual([s.feesInQuote, s.outQuote, s.fundingKeys], [2, 1, ['7:collect', '7:to-owner']]);
});

test('each step is counted once by its key, even when the count was written and the portfolio save was not', async () => {
  await getState(db, config);
  await patchState(db, { support: { ...ON, feesInQuote: 2, fundingKeys: ['8:collect'] } }); // the count of a booking cut short
  await liveRow();
  await bookFunding(db, poolInfo, 2n * E18, NOW, '8:collect'); // recovery books it again
  await bookFunding(db, poolInfo, 2n * E18, NOW, '8:collect');
  assert.deepEqual(await live(), [2, 1002, 1000]);
  const s = (await getState(db, config)).support;
  assert.deepEqual([s.feesInQuote, s.fundingKeys], [2, ['8:collect']]);
});

test('without support mode, before its start is fixed, or once it is off, the fees raise the peak as before and nothing is counted', async () => {
  const pending = { ...ON, since: null, startQuote: null, mode: null, capitalQuote: null };
  const off = { ...ON, on: false, offAt: new Date(NOW), offReason: 'operator' };
  for (const support of [undefined, pending, off]) {
    await clearDatabase(db);
    await getState(db, config);
    if (support) await patchState(db, { support });
    await liveRow();
    await bookFunding(db, poolInfo, 2n * E18, NOW, '9:collect');
    assert.deepEqual(await live(), [2, 1002, 1002], JSON.stringify(support && support.on));
    const s = (await getState(db, config)).support;
    if (support) assert.deepEqual([s.feesInQuote, s.fundingKeys], [0, []]);
  }
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/exec/portfolio.test.js src/funding/claim.support.test.js`
Expected: `ℹ fail 3`:
- the `rollDay` test, `110 !== 100`;
- the first funding test, the peak at `1002` and not `1000`;
- the count test, the peak at `1002` and not `1000`.

The third funding test (support mode off) already passes.

- [ ] **Step 3: The peak basis in `rollDay`**

Replace in `src/exec/portfolio.js`, this:

```js
function rollDay(portfolio, { day, capitalQuote }) {
  const p = copy(portfolio);
  if (Number.isFinite(capitalQuote)) p.peakCapitalQuote = Math.max(p.peakCapitalQuote || 0, capitalQuote);
```

with this:

```js
// `peakBasisQuote` is what may raise the drawdown peak: the capital, unless support mode leaves out
// the fees it was given (src/engine/support.js peakBasisQuote, support spec 6.3).
function rollDay(portfolio, { day, capitalQuote, peakBasisQuote = capitalQuote }) {
  const p = copy(portfolio);
  if (Number.isFinite(peakBasisQuote)) p.peakCapitalQuote = Math.max(p.peakCapitalQuote || 0, peakBasisQuote);
```

- [ ] **Step 4: Count the funding in `bookFunding`**

Replace in `src/funding/claim.js`, this:

```js
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
```

with this:

```js
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { STATE_ID } = require('../db/state');
const { readSupport, supportStarted } = require('../engine/support');
```

Replace in `src/funding/claim.js`, this:

```js
const FUNDING_BOOKED_KEEP = 50;
```

with this:

```js
const FUNDING_BOOKED_KEEP = 50;
const SUPPORT_KEYS_KEEP = 50;

// Support mode (support spec 6.1, 6.3): while it is on and started, each funding step booked here is
// counted on state.support, once by its key: money in to feesInQuote, money out to the owner to
// outQuote. The count and the key go in one atomic update, so a booking repeated by recovery after a
// crash is not counted twice. → whether support mode counts this booking (its fees then do not raise
// the peak).
async function countSupportFunding(db, amount, key) {
  const coll = db.collection('state');
  const doc = await coll.findOne({ _id: STATE_ID }, { projection: { support: 1 } });
  if (!supportStarted(readSupport(doc && doc.support))) return false;
  const field = amount >= 0 ? 'support.feesInQuote' : 'support.outQuote';
  await coll.updateOne(
    { _id: STATE_ID, 'support.on': true, 'support.fundingKeys': { $ne: key } },
    { $inc: { [field]: Math.abs(amount) }, $push: { 'support.fundingKeys': { $each: [key], $slice: -SUPPORT_KEYS_KEEP } } },
  );
  return true;
}
```

Replace in `src/funding/claim.js`, this:

```js
  const amount = (signedRaw < 0n ? -1 : 1) * toNum(signedRaw < 0n ? -signedRaw : signedRaw, poolInfo.quoteDecimals);
  const out = {
```

with this:

```js
  const amount = (signedRaw < 0n ? -1 : 1) * toNum(signedRaw < 0n ? -signedRaw : signedRaw, poolInfo.quoteDecimals);
  // Support mode counts it first, by the same key: should the save below fail, recovery books it
  // again here and the count is not doubled.
  const support = await countSupportFunding(db, amount, key);
  const out = {
```

Replace in `src/funding/claim.js`, this:

```js
  if (p.peakCapitalQuote > 0) out.peakCapitalQuote = Math.max(0, p.peakCapitalQuote + amount);
```

with this:

```js
  // While support mode counts it, money in does not raise the peak (support spec 6.3): spending the
  // fees it was given never trips the kill. A sweep out still lowers it.
  if (p.peakCapitalQuote > 0 && !(support && amount > 0)) out.peakCapitalQuote = Math.max(0, p.peakCapitalQuote + amount);
```

- [ ] **Step 5: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/exec/portfolio.test.js src/funding/claim.support.test.js src/funding/claim.test.js src/agent/recover.test.js`
Expected: `ℹ tests 59`, `ℹ pass 59`, `ℹ fail 0`.

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1442`, `ℹ pass 1442`, `ℹ fail 0`. The funding tick tests (`src/agent/tick.funding.test.js`), which check the day start and the peak after a claim, pass unchanged.

- [ ] **Step 7: Commit**

```bash
git add src/exec/portfolio.js src/exec/portfolio.test.js src/funding/claim.js src/funding/claim.support.test.js
git ls-files --eol src/exec/portfolio.js src/exec/portfolio.test.js src/funding/claim.js src/funding/claim.support.test.js
git commit -m "Support mode: funding counted, and the peak without the fees" -m "While support mode is on and started, bookFunding counts each step once by its key (fees in to feesInQuote, sweeps out to outQuote) in one atomic state update, and money in no longer raises the live peak. rollDay takes a peak basis, so the next valuation does not raise the peak with the fees either." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: every line starts `i/lf    w/lf`.

---

### Task 7: The support step

**Spec:** §3 (the start, the kill), §6.2 (switching itself off), §10 (unknown capital).

**Files:**
- Create: `src/agent/supportStep.js`
- Test: `src/agent/supportStep.test.js` (new)

**Interfaces:**
- Consumes:
  - `readSupport`, `supportStarted`, `floorQuote` (Task 2);
  - `supportOffPatch`, `emitSupport` (Task 5);
  - `emitStatus` (`src/agent/commands.js`);
  - `getState`, `patchState`.
- Produces: `createSupportStep({ db, config, log })` → `supportStep({ state, mode, nowMs, m, settled })` → the state, read again when it changed. `m` is `market()`'s answer (`m.read.blockTime`, `m.val.capitalQuote`) or `null`.

**Support mode off:** the step returns the state it was given and writes nothing when support mode is absent, off or unreadable; the tests below check this. Nothing calls it until Task 8.

- [ ] **Step 1: Write the failing tests**

Create `src/agent/supportStep.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSupportStep } = require('./supportStep');
const { getState, patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const NOW = Date.parse('2026-12-01T12:00:00Z');
const BLOCK_TIME = NOW / 1000 - 2;
const config = liveConfig({ SUPPORT_MODE_ALLOWED: 'true' });
const PENDING = {
  on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
  by: 'ab12cd34', at: new Date(NOW - 60_000), offAt: null, offReason: null, fundingKeys: [],
};
const STARTED = { ...PENDING, since: new Date(NOW - 30_000), startQuote: 1000, capitalQuote: 1000, mode: 'paper' };
const market = (capitalQuote) => ({ read: { blockTime: BLOCK_TIME }, val: { capitalQuote } });

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// One support step on a stored support (and kill), as the tick runs it after steps 3-10.
async function step(support, { mode = 'paper', m = market(1000), settled = true, cfg = config, kill = null } = {}) {
  await getState(db, cfg);
  await patchState(db, { support, kill });
  const log = quietLog();
  const out = await createSupportStep({ db, config: cfg, log })({ state: await getState(db, cfg), mode, nowMs: NOW, m, settled });
  const events = await db.collection('events').find({}).sort({ seq: 1 }).toArray();
  return { out, stored: (await getState(db, cfg)).support, log, events };
}

test('a pending start is fixed on this valuation: chain time, the capital and the mode, with a support event and a status', async () => {
  const r = await step(PENDING, { m: market(1234.5) });
  assert.deepEqual([r.stored.on, r.stored.since, r.stored.startQuote, r.stored.mode, r.stored.capitalQuote], [true, new Date(BLOCK_TIME * 1000), 1234.5, 'paper', 1234.5]);
  assert.deepEqual(r.out.support, r.stored, 'the state it returns is read again');
  assert.deepEqual(r.events.map((e) => [e.type, e.data.reason ?? null]), [['support', null], ['status', 'support']]);
  assert.equal(r.events[0].data.support.startQuote, 1234.5);
  assert.deepEqual(r.log.lines.map((l) => [l.level, l.message]), [['info', 'support mode on: paper capital 1234.5, budget 10%']]);
});

test('no valuation, an unsettled send, or a capital that is not a number leaves it as it is; so does support mode off', async () => {
  for (const opts of [{ m: null }, { settled: false }, { m: market(NaN) }, { m: market(0) }]) {
    await clearDatabase(db);
    const r = await step(PENDING, opts);
    assert.deepEqual(r.stored, PENDING, JSON.stringify(opts));
    assert.equal(r.events.length, 0);
  }
  for (const support of [STARTED, { ...STARTED, on: false, offAt: new Date(NOW), offReason: 'operator' }, { ...STARTED, budgetPct: 'ten' }]) {
    await clearDatabase(db);
    const r = await step(support, { m: null });
    assert.deepEqual(r.stored, support);
    assert.equal(r.events.length, 0);
  }
  await clearDatabase(db);
  const unreadable = { ...STARTED, budgetPct: 'ten' };
  const r = await step(unreadable, { m: market(500) });
  assert.deepEqual(r.stored, unreadable, 'an unreadable support is off, and is left alone');
});

test('the capital at or below the floor turns it off (budget_spent); above it, the capital is kept for the status', async () => {
  let r = await step(STARTED, { m: market(950) });
  assert.deepEqual([r.stored.on, r.stored.capitalQuote], [true, 950]);
  assert.equal(r.out.support.capitalQuote, 950);
  assert.equal(r.events.length, 0);
  await clearDatabase(db);
  r = await step(STARTED, { m: market(900) });
  assert.deepEqual([r.stored.on, r.stored.offReason, r.stored.offAt, r.stored.capitalQuote], [false, 'budget_spent', new Date(NOW), 900]);
  assert.deepEqual(r.events.map((e) => [e.type, e.data.reason ?? null]), [['support', null], ['status', 'support']]);
  assert.deepEqual(r.log.lines.map((l) => [l.level, l.message]), [['warn', 'support mode off: budget_spent']]);
});

test('on a live start, fees in leave the floor where it is and sweeps out lower it', async () => {
  const live = { ...STARTED, mode: 'live', feesInQuote: 50, outQuote: 30 }; // floor 900 - 30 = 870
  let r = await step(live, { mode: 'live', m: market(875) });
  assert.equal(r.stored.on, true);
  await clearDatabase(db);
  r = await step(live, { mode: 'live', m: market(870) });
  assert.deepEqual([r.stored.on, r.stored.offReason], [false, 'budget_spent']);
});

test('a kill, the deployment key taken away, or the other row traded turns it off, valuation or not', async () => {
  let r = await step(STARTED, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' }, m: null });
  assert.deepEqual([r.stored.on, r.stored.offReason, r.stored.offAt], [false, 'kill', new Date(NOW)]);
  await clearDatabase(db);
  r = await step(PENDING, { cfg: liveConfig() });
  assert.deepEqual([r.stored.on, r.stored.offReason], [false, 'not_allowed']);
  await clearDatabase(db);
  r = await step(STARTED, { mode: 'live', m: null });
  assert.deepEqual([r.stored.on, r.stored.offReason], [false, 'mode_changed']);
  assert.deepEqual(r.events.map((e) => e.type), ['support', 'status']);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/supportStep.test.js`
Expected: FAIL with `Cannot find module './supportStep'`.

- [ ] **Step 3: Write the step**

Create `src/agent/supportStep.js`:

```js
'use strict';
const { getState, patchState } = require('../db/state');
const { readSupport, supportStarted, floorQuote } = require('../engine/support');
const { emitStatus } = require('./commands');
const { supportOffPatch, emitSupport } = require('./supportCommands');

// Support mode on each tick (support spec 3, 6.2, 10). It runs after steps 3-10 and before funding
// or any decision, on this tick's valuation of the row the agent trades on: the capital the
// daily-loss check values (`m.val.capitalQuote`). In order:
// - off, absent, or a document that cannot be read: nothing (it is off);
// - a kill: off, `kill` (every kill turns it off in its own write; this catches one that did not);
// - the deployment key taken away (SUPPORT_MODE_ALLOWED): off, `not_allowed`;
// - started on the other row (paper <-> live): off, `mode_changed`, since its start was that row's;
// - no valuation, a send not yet settled, or a capital that is not a number: left as it is (this
//   tick does not trade either);
// - switched on and not started: the start is fixed now, at chain time, from this capital and mode;
// - the capital at or below the floor (the budget and the claimed fees spent): off, `budget_spent`;
// - else the capital is kept on it, for the public status's budgetLeftQuote.
// A start and each stop write a `support` event and a `status` (reason 'support'), and a log line
// with enum values and numbers only. → the state, read again when it changed.
function createSupportStep({ db, config, log }) {
  async function announce(level, message) {
    await emitSupport(db);
    await emitStatus(db, config, { reason: 'support' });
    log[level](message);
    return getState(db, config);
  }

  async function off(state, reason, nowMs, capitalQuote = null) {
    const patch = supportOffPatch(state, reason, new Date(nowMs));
    if (capitalQuote !== null) patch['support.capitalQuote'] = capitalQuote;
    await patchState(db, patch);
    return announce('warn', `support mode off: ${reason}`);
  }

  return async function supportStep({ state, mode, nowMs, m, settled }) {
    const s = readSupport(state.support);
    if (!s || !s.on) return state;
    if (state.kill) return off(state, 'kill', nowMs);
    if (!config.support.allowed) return off(state, 'not_allowed', nowMs);
    if (supportStarted(s) && s.mode !== mode) return off(state, 'mode_changed', nowMs);
    const capital = m && m.val ? m.val.capitalQuote : NaN;
    if (!settled || !Number.isFinite(capital)) return state;
    if (!supportStarted(s)) {
      if (!(capital > 0)) return state;
      await patchState(db, {
        'support.since': new Date(m.read.blockTime * 1000), 'support.startQuote': capital, 'support.mode': mode, 'support.capitalQuote': capital,
      });
      return announce('info', `support mode on: ${mode} capital ${capital}, budget ${s.budgetPct}%`);
    }
    if (capital <= floorQuote(s)) return off(state, 'budget_spent', nowMs, capital);
    if (capital !== s.capitalQuote) return patchState(db, { 'support.capitalQuote': capital });
    return state;
  };
}

module.exports = { createSupportStep };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/supportStep.test.js`
Expected: `ℹ tests 5`, `ℹ pass 5`, `ℹ fail 0`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1447`, `ℹ pass 1447`, `ℹ fail 0`.

- [ ] **Step 6: Commit**

```bash
git add src/agent/supportStep.js src/agent/supportStep.test.js
git ls-files --eol src/agent/supportStep.js src/agent/supportStep.test.js
git commit -m "Support mode: the support step" -m "createSupportStep fixes the start (chain time, capital, mode) at the first valuation after the command, turns support mode off on a kill, a missing deployment key, a switch between paper and live, or the capital at the floor, keeps the last capital for the status, and leaves it alone while the capital is unknown." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: both lines start `i/lf    w/lf`.

---

### Task 8: Support mode in the tick

**Spec:** §3 (a kill turns it off), §4 (the overlay applies), §5 (every limit holds), §6.2 (the floor before the decision), §6.3 (the peak), §11 (the tick-level tests in paper mode).

**Files:**
- Modify: `src/agent/tick.js` (the support step after the rollback re-read, the overlay in step 12, the fee-recipient kill turns it off)
- Modify: `src/agent/limitEffects.js` (the drawdown kill turns it off)
- Modify: `src/agent/marketStep.js` (step 9 passes the peak basis to `rollDay`)
- Test: `src/agent/tick.support.test.js` (new)

**Interfaces:**
- Consumes:
  - `createSupportStep` (Task 7);
  - `supportOffPatch`, `emitSupport` (Task 5);
  - `readSupport`, `supportOverlay`, `supportTable`, `peakBasisQuote` (Task 2);
  - `decideSignal(..., support)` (Task 3);
  - `checkProposal(..., support)` (Task 4);
  - `rollDay(..., peakBasisQuote)` (Task 6).
- Produces: no new exports. The tick runs `supportStep` after steps 3-10, and step 12 decides and checks with the overlay while support mode is on.

**Support mode off:**
- The step returns the state untouched.
- `supportOverlay` is `null`, so `decideSignal` and `checkProposal` get `null` and the `stateTable` is the version's own.
- `peakBasisQuote` is the capital.
- `supportOffPatch` is `{}`, so every kill writes today's patch.

Every existing agent test (`src/agent/tick*.test.js`, `src/agent/shadow.test.js`) passes unchanged. The new "today" test also pins the base behaviour on the same sell-off.

- [ ] **Step 1: Write the failing tests**

Create `src/agent/tick.support.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertCommand } = require('../db/commands');
const { newPortfolio } = require('../exec/portfolio');
const { W } = require('../../test/helpers/liveWorld');
const { trading, E18, traderA, traderB, agentFor, lock, FUND_ENV, FUND_WORLD, seedPaper, statusCount, setupDb } = require('../../test/helpers/agentHarness');

let db;
setupDb((d) => { db = d; });

// TREND_PCT 3: a 4% fall in the hour reads trending_down.
const SUPPORT_ENV = { SUPPORT_MODE_ALLOWED: 'true', TREND_PCT: '3' };
const supportOn = () => insertCommand(db, { type: 'support', body: { on: true }, by: 'ab12cd34' });
const lastDecision = () => db.collection('decisions').find().sort({ id: -1 }).limit(1).next();
const supportOf = async (a) => (await getState(db, a.config)).support;
const supportEvents = () => db.collection('events').find({ type: 'support' }).sort({ seq: 1 }).toArray();
const near = (a, b, why) => assert.ok(Math.abs(a - b) < 1e-9, `${why}: ${a} is not ${b}`);

// Three quiet ticks at the start price, with other traders' volume (for the volume-share check),
// then a 4% sell-off: the market reads trending_down.
async function sellOff(a) {
  await lock(a);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.agent.tick();
  a.clock.advance(5000);
  await a.agent.tick();
  a.clock.advance(5000);
  a.world.setMid(0.00096);
  await a.agent.tick();
}

test('a sell-off in trending_down: today the agent waits, buys_off', async () => {
  const a = await agentFor({ env: { TREND_PCT: '3' } });
  await sellOff(a);
  const d = await lastDecision();
  assert.deepEqual([d.effective.state, d.outcome, d.proposal.reason], ['trending_down', 'wait', 'buys_off']);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('the same sell-off in support mode: it buys the dip in trending_down at half size, passing all 17 checks; a second buy 5 s later is blocked by the trade gap', async () => {
  const a = await agentFor({ env: SUPPORT_ENV });
  await supportOn();
  await sellOff(a);
  const support = await supportOf(a);
  assert.deepEqual([support.on, support.startQuote, support.mode, support.budgetPct], [true, 1000, 'paper', 10]);
  const t = await db.collection('trades').findOne();
  assert.equal(t && t.side, 'buy', 'support mode bought the dip');
  const d = await db.collection('decisions').findOne({ id: t.decisionId });
  assert.deepEqual([d.effective.state, d.outcome], ['trending_down', 'paper_filled']);
  assert.match(d.proposal.reason, /, support mode$/);
  near(d.proposal.t, 0.0045, 'the band: (1 x 0.2% + 10 bps) x 1.5');
  near(d.proposal.amountInQuote, 25, 'half of a full 50 (5% of 1000)');
  assert.equal(d.checks.length, 17);
  assert.deepEqual(d.checks.filter((c) => !c.ok), []);
  assert.deepEqual(d.checks.find((c) => c.code === 'state'), { ok: true, code: 'state', detail: 'trending_down' });
  assert.equal(d.checks.findIndex((c) => c.code === 'frontrun_guard'), d.checks.findIndex((c) => c.code === 'window_move') + 1);

  a.clock.advance(5000);
  await a.agent.tick();
  const next = await lastDecision();
  assert.equal(next.outcome, 'blocked');
  assert.ok(next.checks.filter((c) => !c.ok).map((c) => c.code).includes('min_trade_gap'), 'MIN_TRADE_GAP_SEC still holds');
  assert.equal(await db.collection('trades').countDocuments(), 1);
});

test('the budget spent: support mode turns itself off, says so, and the same tick decides with today\'s strategy', async () => {
  const a = await agentFor({ env: SUPPORT_ENV });
  await supportOn();
  await lock(a);
  await a.agent.tick(); // the start is fixed at 1000
  assert.equal((await supportOf(a)).startQuote, 1000);
  // 890 left: under the floor of 900. The day start and the peak follow it, so no loss limit trips.
  await seedPaper({ quoteRaw: String(890n * E18), dayStartCapitalQuote: 890, peakCapitalQuote: 890 });
  a.clock.advance(5000);
  // 1% under the reference: past today's 0.9% band too, so this tick's decision differs from the
  // last one (an inside_band wait) and is written.
  a.world.setMid(0.00099);
  const offAt = new Date(a.clock.now());
  await a.agent.tick();
  const s = await supportOf(a);
  assert.deepEqual([s.on, s.offReason, s.offAt, s.capitalQuote], [false, 'budget_spent', offAt, 890]);
  assert.deepEqual((await supportEvents()).map((e) => [e.data.support.on, e.data.support.offReason]), [[true, null], [false, 'budget_spent']]);
  assert.equal(await statusCount('support'), 2);
  const d = await lastDecision();
  assert.deepEqual([d.proposal.action, d.proposal.reason], ['buy', 'd -1.00% beyond t 0.90%, skew -0.50'], 'today\'s band and target, no support mode');
  near(d.proposal.t, 0.009, 'today\'s band: 2 x 0.2% + 50 bps');
  assert.equal(d.checks.length, 16, 'no frontrun_guard');
});

test('a funding claim while support mode is on, in paper mode: feesInQuote and the live day start rise, the live peak does not', async () => {
  const a = await agentFor({ env: { ...FUND_ENV, SUPPORT_MODE_ALLOWED: 'true' }, world: FUND_WORLD, switches: { swaps: false, funding: true } });
  a.world.setHype(trading.address, 1000n * E18);
  await savePortfolio(db, 'live', { ...newPortfolio({ startQuoteRaw: 1000n * E18, day: '2026-12-01' }), dayStartCapitalQuote: 1000, peakCapitalQuote: 1000 });
  await supportOn();
  await lock(a);
  await a.agent.tick();
  assert.equal((await db.collection('funding').findOne()).status, 'done');
  const s = await supportOf(a);
  assert.deepEqual([s.on, s.mode, s.startQuote, s.feesInQuote, s.outQuote], [true, 'paper', 1000, 2, 0]);
  const live = await getPortfolio(db, 'live');
  assert.equal(live.fundingQuote, 2);
  near(live.dayStartCapitalQuote, 1002, 'the day start');
  assert.equal(live.peakCapitalQuote, 1000, 'the fees it was given do not raise the peak');
});

test('the drawdown kill turns support mode off in the same write', async () => {
  const a = await agentFor({ env: SUPPORT_ENV });
  await supportOn();
  await lock(a);
  await a.agent.tick();
  await seedPaper({ dayStartCapitalQuote: 1000, peakCapitalQuote: 1250 }); // 20% under the peak
  a.clock.advance(5000);
  const at = new Date(a.clock.now());
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.equal(state.kill.by, 'agent');
  assert.deepEqual([state.support.on, state.support.offReason, state.support.offAt], [false, 'kill', at]);
  assert.deepEqual((await supportEvents()).map((e) => e.data.support.offReason), [null, 'kill']);
  assert.equal(await db.collection('trades').countDocuments(), 0);
});

test('the fee-recipient kill turns support mode off in the same write', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', SUPPORT_MODE_ALLOWED: 'true' }, world: { recipient: W.stranger }, switches: { swaps: true, funding: false } });
  a.world.setHype(trading.address, 1000n * E18);
  await supportOn();
  await lock(a);
  await a.agent.tick();
  assert.deepEqual([(await supportOf(a)).on, (await supportOf(a)).mode], [true, 'live']);
  a.world.state.recipient = trading.address;
  a.clock.advance(10 * 60_000);
  await lock(a);
  await a.agent.tick();
  const state = await getState(db, a.config);
  assert.match(state.kill.reason, /fee recipient .*trading wallet/);
  assert.deepEqual([state.support.on, state.support.offReason], [false, 'kill']);
  assert.equal(await statusCount('recipient_is_trading'), 1);
  assert.deepEqual((await supportEvents()).map((e) => e.data.support.offReason), [null, 'kill']);
});

test('a switch from paper to live turns support mode off (mode_changed): its start was the paper row\'s capital', async () => {
  const a = await agentFor({ env: { LIVE_SWAPS_ALLOWED: 'true', SUPPORT_MODE_ALLOWED: 'true' } });
  a.world.setHype(trading.address, 1000n * E18);
  await supportOn();
  await lock(a);
  await a.agent.tick();
  assert.equal((await supportOf(a)).mode, 'paper');
  await patchState(db, { 'switches.swaps': true });
  a.clock.advance(5000);
  await a.agent.tick();
  const s = await supportOf(a);
  assert.deepEqual([s.on, s.offReason], [false, 'mode_changed']);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/tick.support.test.js`
Expected: `ℹ fail 6`. The first test (today's behaviour) passes. The others fail because no start is fixed (for example, `startQuote` is `null`, not `1000`).

- [ ] **Step 3: Wire the step, the overlay and the kills into the tick**

Replace in `src/agent/tick.js`, this:

```js
const { decideSignal } = require('../engine/signal');
```

with this:

```js
const { decideSignal } = require('../engine/signal');
const { readSupport, supportOverlay, supportTable } = require('../engine/support');
```

Replace in `src/agent/tick.js`, this:

```js
const { createMarketStep } = require('./marketStep');
```

with this:

```js
const { createMarketStep } = require('./marketStep');
const { createSupportStep } = require('./supportStep');
const { supportOffPatch, emitSupport } = require('./supportCommands');
```

Replace in `src/agent/tick.js`, this:

```js
  const { setPool: setMarketPool, seedHistory, market } = createMarketStep({
    config, db, readRpc, anthropicClient, now, log, tradingAddress, rebaseline, lossLimits,
  });
```

with this:

```js
  const { setPool: setMarketPool, seedHistory, market } = createMarketStep({
    config, db, readRpc, anthropicClient, now, log, tradingAddress, rebaseline, lossLimits,
  });
  // Support mode (supportStep.js): its start and its end, on each tick's valuation.
  const supportStep = createSupportStep({ db, config, log });
```

Replace in `src/agent/tick.js`, this:

```js
    await patchState(db, { kill: { reason, at: new Date(nowMs), by: 'agent' } });
    await emitStatus(db, config, { reason: 'recipient_is_trading' });
```

with this:

```js
    // The kill turns support mode off in the same write (support spec 3).
    const off = supportOffPatch(s, 'kill', new Date(nowMs));
    await patchState(db, { kill: { reason, at: new Date(nowMs), by: 'agent' }, ...off });
    await emitStatus(db, config, { reason: 'recipient_is_trading' });
    if (Object.keys(off).length) await emitSupport(db);
```

Replace in `src/agent/tick.js`, this:

```js
    let proposal;
    try {
      const signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits: runtimeLimitsOf(state), strategy: strategy.view });
```

with this:

```js
    // Support mode's overlay (support spec 4): null while it is off or not started, and then the
    // decision and the checks are today's. Its table goes to the `state` check as well.
    const support = supportOverlay(readSupport(state.support), config);
    const stateTable = support ? supportTable(strategy.view.table) : strategy.view.table;
    let proposal;
    try {
      const signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits: runtimeLimitsOf(state), strategy: strategy.view, support });
```

Replace in `src/agent/tick.js`, this:

```js
      capitalQuote: val.capitalQuote, portfolio, balances, stateTable: strategy.view.table,
    });
```

with this:

```js
      capitalQuote: val.capitalQuote, portfolio, balances, stateTable, support,
    });
```

Replace in `src/agent/tick.js`, this:

```js
    state = await rollbackIfDue({ state: await getState(db, config), nowMs });

    // 11.
```

with this:

```js
    state = await rollbackIfDue({ state: await getState(db, config), nowMs });
    // Support mode (support spec 6.2): its start, or its end (a kill, the budget spent), on this
    // tick's valuation, before funding counts on it and before any decision.
    state = await supportStep({ state, mode, nowMs, m, settled: !sendsBlocked && !settleFailed });

    // 11.
```

Replace in `src/agent/limitEffects.js`, this:

```js
const { lossEffects, lossTrips } = require('./checkContext');
```

with this:

```js
const { lossEffects, lossTrips } = require('./checkContext');
const { supportOffPatch, emitSupport } = require('./supportCommands');
```

Replace in `src/agent/limitEffects.js`, this:

```js
    if (trips.kill) patch.kill = { ...trips.kill, by: 'agent' };
```

with this:

```js
    // A kill turns support mode off in the same write (support spec 3).
    if (trips.kill) Object.assign(patch, { kill: { ...trips.kill, by: 'agent' } }, supportOffPatch(s, 'kill', new Date(nowMs)));
```

Replace in `src/agent/limitEffects.js`, this:

```js
    await emitStatus(db, config, { reason: 'risk' });
```

with this:

```js
    await emitStatus(db, config, { reason: 'risk' });
    if (patch['support.on'] === false) await emitSupport(db);
```

Replace in `src/agent/marketStep.js`, this:

```js
const { newPortfolio, valuation, rollDay, utcDay } = require('../exec/portfolio');
```

with this:

```js
const { newPortfolio, valuation, rollDay, utcDay } = require('../exec/portfolio');
const { readSupport, peakBasisQuote } = require('../engine/support');
```

Replace in `src/agent/marketStep.js`, this:

```js
      const rolled = rollDay(portfolio, { day: utcDay(nowMs), capitalQuote: val.capitalQuote });
```

with this:

```js
      // Support mode on the live row leaves the fees it was given out of the peak (support spec 6.3).
      const peakBasis = peakBasisQuote({ support: readSupport(state.support), mode, capitalQuote: val.capitalQuote });
      const rolled = rollDay(portfolio, { day: utcDay(nowMs), capitalQuote: val.capitalQuote, peakBasisQuote: peakBasis });
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/tick.support.test.js`
Expected: `ℹ tests 7`, `ℹ pass 7`, `ℹ fail 0`.

- [ ] **Step 5: Run the agent's other tests**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/tick.test.js src/agent/tick.lifecycle.test.js src/agent/tick.funding.test.js src/agent/tick.live.test.js src/agent/tick.strategy.test.js src/agent/tick.shadow.test.js src/agent/shadow.test.js`
Expected: `ℹ tests 133`, `ℹ pass 133`, `ℹ fail 0`: the same tests as before this task, unchanged.

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1454`, `ℹ pass 1454`, `ℹ fail 0`.

- [ ] **Step 7: Commit**

```bash
git add src/agent/tick.js src/agent/limitEffects.js src/agent/marketStep.js src/agent/tick.support.test.js
git ls-files --eol src/agent/tick.js src/agent/limitEffects.js src/agent/marketStep.js src/agent/tick.support.test.js
git commit -m "Support mode: in the tick" -m "The tick runs the support step after steps 3-10, decides and checks with the overlay while support mode is on (its trending_down row in the state check too), turns it off with the drawdown and fee-recipient kills, and rolls the live peak on the capital less the fees it was given. Paper tests: a sell-off bought within every limit, the budget spent, a funding claim, the kills, a switch to live." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: every line starts `i/lf    w/lf`.

---

### Task 9: The learner leaves activations to the operator

**Spec:** §8 (auto mode does not activate while on and logs that it skipped; an operator can still activate).

**Files:**
- Modify: `src/learn/trials.js` (step 2 skips while support mode is on, and logs once)
- Modify: `src/agent/strategyCommands.js` (a learner's `strategy_activate` is refused with `support_on`)
- Test: `src/learn/trials.test.js`, `src/agent/commands.test.js` (append to each)

**Interfaces:**
- Consumes: `readSupport` (Task 2).
- Produces:
  - `checkTrials` queues no `strategy_activate` while `state.support` reads as on (pending included). It logs `auto mode skipped: support mode is on …` once per `support.at`.
  - `planStrategy('strategy_activate')` for a non-operator refuses with `{ reject: { code: 'support_on', … } }` while support mode is on.

**Support mode off:** `readSupport` is `null` or off, so step 2 and the activation run as today. The existing auto-mode tests in `src/learn/trials.test.js` and `src/agent/commands.test.js` pass unchanged, and the new test checks that auto mode goes on once support mode is off.

- [ ] **Step 1: Write the failing tests**

Append to `src/learn/trials.test.js`:

```js
// Support mode (support spec 8): auto mode does not chase profit while support mode gives it up.
test('auto mode does not activate while support mode is on, and logs that it skipped, once', async () => {
  const config = testConfig({ LEARN_AUTO_ALLOWED: 'true' });
  await versions(config);
  await setVersionStatus(db, 'v1.1', 'proposed');
  await patchState(db, {
    'switches.learning': true,
    support: {
      on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
      by: 'ab12cd34', at: new Date(T0), offAt: null, offReason: null, fundingKeys: [],
    },
  });
  const log = quietLog();
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0, log }), []);
  assert.deepEqual(await checkTrials({ db, config, nowMs: T0 + 60_000, log }), []);
  assert.equal(log.lines.filter((l) => /^auto mode skipped: support mode is on/.test(l.message)).length, 1);
  assert.equal(await db.collection('commands').countDocuments(), 0);
  await patchState(db, { 'support.on': false, 'support.offReason': 'operator', 'support.offAt': new Date(T0 + 120_000) });
  assert.deepEqual((await checkTrials({ db, config, nowMs: T0 + 180_000, log })).map((a) => [a.type, a.body]), [['strategy_activate', { versionId: 'v1.1' }]], 'once it is off, auto mode goes on');
});
```

Append to `src/agent/commands.test.js`:

```js
test('support mode on: the learner\'s activation is refused (support_on), the operator\'s is applied', async () => {
  const config = await strategyWorld({ LEARN_AUTO_ALLOWED: 'true' });
  await putVersion(config, 'v1.1', { status: 'proposed' });
  await patchState(db, {
    'switches.learning': true,
    support: {
      on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
      by: 'ab12cd34', at: new Date(NOW), offAt: null, offReason: null, fundingKeys: [],
    },
  });
  assert.deepEqual(codes(await runAs('learner', config, ['strategy_activate', { versionId: 'v1.1' }])), [['rejected', 'support_on']]);
  assert.equal(await statusOf('v1.1'), 'proposed');
  const [approved] = await run(config, ['strategy_activate', { versionId: 'v1.1' }]);
  assert.equal(approved.status, 'applied');
  assert.equal((await strategyNow(config)).activeId, 'v1.1');
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/learn/trials.test.js src/agent/commands.test.js`
Expected: `ℹ fail 2`. The learner queues the activation (the `[]` comparison fails), and the agent applies the learner's activation (`applied`, not `rejected`).

- [ ] **Step 3: Skip auto mode while support mode is on**

Replace in `src/learn/trials.js`, this:

```js
const { corruptLimitKeys, runtimeLimitsOf } = require('../risk/limits');
```

with this:

```js
const { corruptLimitKeys, runtimeLimitsOf } = require('../risk/limits');
const { readSupport } = require('../engine/support');
```

Replace in `src/learn/trials.js`, this:

```js
const warnedNoShadow = new Set();
```

with this:

```js
const warnedNoShadow = new Set();
// The support mode sessions (state.support.at) whose skipped auto mode was logged: once each.
const warnedSupport = new Set();
```

Replace in `src/learn/trials.js`, this:

```js
  if (limitsOk && L.autoAllowed && state.switches && state.switches.learning === true) {
    const active = await getVersion(db, s.activeId);
```

with this:

```js
  // Nor while support mode is on (support spec 8): it gives up the profit this chases. Logged once
  // per session; an operator can still approve a version, and support mode applies over it.
  const supportNow = readSupport(state.support);
  const autoOn = limitsOk && L.autoAllowed && state.switches && state.switches.learning === true;
  if (autoOn && supportNow && supportNow.on) {
    const key = supportNow.at ? supportNow.at.toISOString() : 'on';
    if (log && !warnedSupport.has(key)) {
      warnedSupport.add(key);
      log.info('auto mode skipped: support mode is on, so no proposed version is activated automatically (an operator can still approve one)');
    }
  } else if (autoOn) {
    const active = await getVersion(db, s.activeId);
```

- [ ] **Step 4: The agent refuses a learner's activation while support mode is on**

Replace in `src/agent/strategyCommands.js`, this:

```js
const { switchesSideOn } = require('../strategy/params');
```

with this:

```js
const { switchesSideOn } = require('../strategy/params');
const { readSupport } = require('../engine/support');
```

Replace in `src/agent/strategyCommands.js`, this:

```js
        if (switchesSideOn(active.params, v.params)) return refuse('needs_operator', `${v._id} switches a side back on for a state: only the operator can approve it`);
```

with this:

```js
        if (switchesSideOn(active.params, v.params)) return refuse('needs_operator', `${v._id} switches a side back on for a state: only the operator can approve it`);
        // Support mode (support spec 8): no automatic activation while it is on.
        const support = readSupport(state.support);
        if (support && support.on) return refuse('support_on', 'support mode is on: auto mode activates no version while it is (the operator can approve one)');
```

- [ ] **Step 5: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/learn/trials.test.js src/agent/commands.test.js`
Expected: `ℹ tests 89`, `ℹ pass 89`, `ℹ fail 0`.

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1456`, `ℹ pass 1456`, `ℹ fail 0`.

- [ ] **Step 7: Commit**

```bash
git add src/learn/trials.js src/learn/trials.test.js src/agent/strategyCommands.js src/agent/commands.test.js
git ls-files --eol src/learn/trials.js src/learn/trials.test.js src/agent/strategyCommands.js src/agent/commands.test.js
git commit -m "Support mode: auto mode leaves activations to the operator" -m "While support mode is on, the learner's auto mode queues no activation and logs once that it skipped, and the agent refuses a learner's activation (support_on). An operator's approval is applied." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: every line starts `i/lf    w/lf`.

---

### Task 10: The operator route, the status and the event

**Spec:** §3 (`POST /api/operator/support`, 422), §9 (the public status fields, the `support` events).

**Files:**
- Modify: `src/api/operator.js` (`POST /support`)
- Modify: `src/api/serialize.js` (`supportView`; `statusView` → `support`; `eventView` → `support`)
- Modify: `docs/API.md` (the `GET /api/status` example gains `support`, which `src/api/learningDocs.test.js` checks against the live answer)
- Test: `src/api/support.test.js` (new)

**Interfaces:**
- Consumes:
  - `validateCommand('support')` (Task 5);
  - `readSupport`, `floorQuote`, `budgetLeftQuote` (Task 2);
  - `safeError`, `iso`, `num` in `serialize.js`.
- Produces:
  - `POST /api/operator/support` → `202 { command: { id, status: 'pending' } }`, `422 support_not_allowed`, or `400 bad_request`.
  - `supportView(stored)` → `{ on, since, budgetPct, startQuote, floorQuote, budgetLeftQuote, feesInQuote, offAt, offReason }`.
  - `GET /api/status` → `support`; `eventView` for `support` events.

**Support mode off:** `statusView` gains one key, `support`, which is all null with `on: false` while support mode is off. No other field changes. `src/api/public.test.js`, `serialize.test.js`, `learningViews.test.js` and `operator.test.js` pass unchanged. `learningDocs.test.js` passes once the example carries the key.

- [ ] **Step 1: Write the failing tests**

Create `src/api/support.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { eventView, statusView } = require('./serialize');
const { patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

const KEY = 'operator-test-key-0123456789';
const OFF = { on: false, since: null, budgetPct: null, startQuote: null, floorQuote: null, budgetLeftQuote: null, feesInQuote: null, offAt: null, offReason: null };
// A live start of 1000 with 40 in fees and 25 swept: the floor is 900 - 25 = 875, and 950 leaves 75.
const STARTED = {
  on: true, since: new Date(NOW - 3_600_000), startQuote: 1000, budgetPct: 10, feesInQuote: 40, outQuote: 25, capitalQuote: 950, mode: 'live',
  by: 'ab12cd34', at: new Date(NOW - 3_700_000), offAt: null, offReason: null, fundingKeys: ['3:collect', '4:to-owner'],
};

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn) {
  const config = liveConfig({ OPERATOR_API_KEY: KEY, ...env });
  await clearDatabase(db);
  await seedApi(db, config);
  const server = await listen(createApp({ db, config, now: () => NOW }));
  try { return await fn({ base: server.base, config }); } finally { await server.close(); }
}
const post = (base, body, key = KEY) => request(base, '/api/operator/support', { method: 'POST', body, headers: key ? { 'x-api-key': key } : {} });

test('POST /api/operator/support: 202 and a pending command; on without SUPPORT_MODE_ALLOWED is 422; a bad body is 400; no key is 401', async () => {
  await withApp({}, async ({ base }) => {
    const refused = await post(base, { on: true });
    assert.deepEqual([refused.status, refused.body.error.code], [422, 'support_not_allowed']);
    assert.equal((await post(base, { on: false })).status, 202, 'off is always accepted');
    assert.equal((await post(base, { on: 'yes' })).status, 400);
    assert.equal((await post(base, { on: false }, null)).status, 401);
    assert.equal(await db.collection('commands').countDocuments(), 1);
  });
  await withApp({ SUPPORT_MODE_ALLOWED: 'true' }, async ({ base }) => {
    const r = await post(base, { on: true });
    assert.equal(r.status, 202);
    assert.deepEqual(Object.keys(r.body.command), ['id', 'status']);
    const cmd = await db.collection('commands').findOne({ id: r.body.command.id });
    assert.deepEqual([cmd.type, cmd.body, cmd.status], ['support', { on: true }, 'pending']);
  });
});

test('GET /api/status → support: off and null before it was ever on; then the start, the floor and what is left; unreadable reads as off', async () => {
  await withApp({}, async ({ base }) => {
    const status = async () => (await request(base, '/api/status')).body.support;
    assert.deepEqual(await status(), OFF);
    await patchState(db, { support: STARTED });
    assert.deepEqual(await status(), {
      on: true, since: new Date(NOW - 3_600_000).toISOString(), budgetPct: 10, startQuote: 1000, floorQuote: 875, budgetLeftQuote: 75, feesInQuote: 40, offAt: null, offReason: null,
    });
    await patchState(db, { 'support.on': false, 'support.offAt': new Date(NOW), 'support.offReason': 'budget_spent' });
    const off = await status();
    assert.deepEqual([off.on, off.offAt, off.offReason, off.floorQuote], [false, new Date(NOW).toISOString(), 'budget_spent', 875]);
    await patchState(db, { support: { on: true, budgetPct: 'ten' } });
    assert.deepEqual(await status(), OFF, 'a support that cannot be read shows as off');
  });
});

test('a support event renders as GET /api/status → support; a status event carries it too', () => {
  const config = liveConfig();
  const ev = eventView({ seq: 7, type: 'support', data: { support: STARTED } }, { config, pool: POOL, nowMs: NOW });
  assert.deepEqual(ev, { id: 7, type: 'support', data: statusView({ config, state: { support: STARTED }, nowMs: NOW }).support });
  assert.equal(ev.data.budgetLeftQuote, 75);
  assert.deepEqual(eventView({ seq: 8, type: 'support', data: {} }, { config, pool: POOL, nowMs: NOW }).data, OFF);
  const status = eventView({ seq: 9, type: 'status', data: { state: { support: STARTED }, effectiveState: null, command: null, reason: 'support' } }, { config, pool: POOL, nowMs: NOW });
  assert.deepEqual([status.data.support.on, status.data.reason], [true, 'support']);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/api/support.test.js`
Expected: `ℹ fail 3`. The route answers `404 not_found`, and `support` is `undefined` in the status and the event.

- [ ] **Step 3: The route**

Replace in `src/api/operator.js`, this:

```js
  r.post('/live', submit('live'));
```

with this:

```js
  r.post('/live', submit('live'));
  // Support mode's runtime switch (support spec 3): { "on": true | false }.
  r.post('/support', submit('support'));
```

- [ ] **Step 4: The view, in the status and the event**

Replace in `src/api/serialize.js`, this:

```js
const { strategyStateOf, BASELINE_ID } = require('../strategy/versions');
```

with this:

```js
const { strategyStateOf, BASELINE_ID } = require('../strategy/versions');
const { readSupport, floorQuote, budgetLeftQuote } = require('../engine/support');
```

Replace in `src/api/serialize.js`, this:

```js
function statusView({ config, state, effectiveState = null, nowMs }) {
```

with this:

```js
// Support mode (support spec 9), in GET /api/status and the `support` event. Always there: before it
// was ever on, `on` is false and every other field null, and a stored support that cannot be read
// shows the same (it is off). budgetLeftQuote is the capital of the agent's last valuation less the
// floor, never below 0.
function supportView(stored) {
  const s = readSupport(stored);
  if (!s) return { on: false, since: null, budgetPct: null, startQuote: null, floorQuote: null, budgetLeftQuote: null, feesInQuote: null, offAt: null, offReason: null };
  return {
    on: s.on,
    since: iso(s.since),
    budgetPct: num(s.budgetPct),
    startQuote: num(s.startQuote),
    floorQuote: num(floorQuote(s)),
    budgetLeftQuote: num(budgetLeftQuote(s)),
    feesInQuote: num(s.feesInQuote),
    offAt: iso(s.offAt),
    offReason: safeError(s.offReason),
  };
}

function statusView({ config, state, effectiveState = null, nowMs }) {
```

Replace in `src/api/serialize.js`, this:

```js
    kill: s.kill ? { reason: safeError(s.kill.reason), at: iso(s.kill.at), by: s.kill.by === 'agent' ? 'agent' : 'operator' } : null,
```

with this:

```js
    kill: s.kill ? { reason: safeError(s.kill.reason), at: iso(s.kill.at), by: s.kill.by === 'agent' ? 'agent' : 'operator' } : null,
    support: supportView(s.support),
```

Replace in `src/api/serialize.js`, this:

```js
    case 'learning': data = learningEventView(d); break;
```

with this:

```js
    case 'learning': data = learningEventView(d); break;
    case 'support': data = supportView(d.support); break;
```

Replace in `src/api/serialize.js`, this:

```js
  PAPER_BIAS, ALIVE_MS,
};
```

with this:

```js
  supportView, PAPER_BIAS, ALIVE_MS,
};
```

- [ ] **Step 5: The status example in the API docs**

Replace in `docs/API.md`, this:

```
  "pauses": [],
  "killed": false,
  "kill": null,
```

with this:

```
  "pauses": [],
  "killed": false,
  "kill": null,
  "support": {"on": true, "since": "2026-12-01T09:00:00.000Z", "budgetPct": 10, "startQuote": 1000, "floorQuote": 875, "budgetLeftQuote": 75, "feesInQuote": 40, "offAt": null, "offReason": null},
```

(Task 11 documents the fields.)

- [ ] **Step 6: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/api/support.test.js src/api/learningDocs.test.js src/api/public.test.js src/api/serialize.test.js src/api/operator.test.js`
Expected: `ℹ tests 52`, `ℹ pass 52`, `ℹ fail 0`.

- [ ] **Step 7: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1459`, `ℹ pass 1459`, `ℹ fail 0`.

- [ ] **Step 8: Commit**

```bash
git add src/api/operator.js src/api/serialize.js src/api/support.test.js docs/API.md
git ls-files --eol src/api/operator.js src/api/serialize.js src/api/support.test.js docs/API.md
git commit -m "Support mode: the operator route, the status and the event" -m "POST /api/operator/support queues the support command (422 support_not_allowed without the deployment key). GET /api/status and the status event carry support { on, since, budgetPct, startQuote, floorQuote, budgetLeftQuote, feesInQuote, offAt, offReason }, always present; the support event renders the same view." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: every line starts `i/lf    w/lf`.

---

### Task 11: Documentation

**Spec:** §3, §4, §6.4 (the funding settings), §7, §9, §11 (the owner's paper test first).

**Files:**
- Modify: `docs/API.md`:
  - the `support` status field;
  - the `support` status reason;
  - the stream table, the stream `status` example and a `support` example;
  - the route section;
  - the market state and risk check references;
  - the kill route.
- Modify: `README.md` (a "Support mode" section)
- Modify: `DEPLOY.md` (how to turn it on, fund it and watch it on paper first)
- Modify: `.env.example` (the support block, with its comments)
- Test: `src/api/learningDocs.test.js` (append)

**Interfaces:**
- Consumes: `eventView` (Task 10), and the `shapeDiff` and `streamExample` helpers already in `src/api/learningDocs.test.js`.
- Produces: docs only, and a test that keeps them in step with the code.

**Support mode off:** documentation only. The docs say that the deployment key defaults to off and that nothing changes without it.

- [ ] **Step 1: Write the failing test**

Append to `src/api/learningDocs.test.js`:

```js
test('support mode is documented: its route, its status field and reason, its event, its risk check, and its settings', () => {
  assert.ok(DOC.includes('\n### `POST /api/operator/support`\n'), 'the route has its section');
  assert.match(DOC, /\| `support` \|/, 'the stream table lists the support event');
  assert.ok(DOC.includes('`"support"`'), 'the status reason is documented');
  assert.ok(DOC.includes('`frontrun_guard`'), 'the risk check is documented');
  const started = {
    on: true, since: new Date(NOW - 3_600_000), startQuote: 1000, budgetPct: 10, feesInQuote: 40, outQuote: 25, capitalQuote: 950, mode: 'live',
    by: 'ab12cd34', at: new Date(NOW - 3_700_000), offAt: null, offReason: null, fundingKeys: [],
  };
  const real = eventView({ seq: 1, type: 'support', data: { support: started } }, { config, pool: POOL, nowMs: NOW }).data;
  assert.deepEqual(shapeDiff(real, streamExample('support')), []);
  assert.deepEqual(shapeDiff(real, streamExample('status').support), [], 'the stream\'s status example carries it too');
  const read = (f) => fs.readFileSync(path.join(__dirname, '..', '..', f), 'utf8');
  const [readme, env, deploy] = [read('README.md'), read('.env.example'), read('DEPLOY.md')];
  for (const name of ['SUPPORT_MODE_ALLOWED', 'SUPPORT_BUDGET_PCT', 'SUPPORT_BAND_FEE_MULT', 'SUPPORT_EDGE_BPS', 'SUPPORT_SELL_MULT', 'SUPPORT_TARGET_TOKEN_PCT', 'SUPPORT_FRONTRUN_PCT']) {
    assert.match(readme, new RegExp(`\\b${name}\\b`), `${name} is missing from the README`);
    assert.match(env, new RegExp(`^# .*\\n${name}=|^${name}=`, 'm'), `${name} is missing from .env.example`);
  }
  for (const s of ['SUPPORT_MODE_ALLOWED=true', '/api/operator/support', 'FUNDING_AI_PCT=100', 'AI_MAX_CAPITAL_QUOTE', '"on":false']) assert.ok(deploy.includes(s), `DEPLOY.md says ${s}`);
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/api/learningDocs.test.js`
Expected: `ℹ fail 1`, with `docs/API.md` missing the route section.

- [ ] **Step 3: The API reference**

Replace in `docs/API.md`, this:

```
- `killed` and `kill`: a stop that only an operator's `resume` with `{"confirm":"resume-after-kill"}` clears. `kill.by` is `"operator"`, or `"agent"` when the agent set it: the drawdown limit, or the pool's fee recipient becoming the trading wallet (`kill.reason` says which).
```

with this:

```
- `killed` and `kill`: a stop that only an operator's `resume` with `{"confirm":"resume-after-kill"}` clears. `kill.by` is `"operator"`, or `"agent"` when the agent set it: the drawdown limit, or the pool's fee recipient becoming the trading wallet (`kill.reason` says which).
- `support`: support mode (see [`POST /api/operator/support`](#post-apioperatorsupport)). It is always there. Before it was ever on, `on` is `false` and every other field is `null`.
  - `on`: whether it is on now.
  - `since`: when its start was fixed, in chain time. It is `null` until the agent's first valuation after it was turned on.
  - `budgetPct` and `startQuote`: the budget, and the capital it counts from (the paper row's on paper, the trading wallet's live).
  - `floorQuote`: `startQuote` less the budget, and, for a live start, less what was swept from the trading wallet to the owner since. When the capital falls to it, support mode turns itself off.
  - `budgetLeftQuote`: the capital at the agent's last valuation less `floorQuote`, never below 0. The creator fees claimed while it is on count in it.
  - `feesInQuote`: the creator fees the funding cycle moved into the trading wallet while it was on.
  - `offAt` and `offReason`: when and why it turned off. `offReason` is one of:
    - `"operator"`;
    - `"budget_spent"`;
    - `"kill"`;
    - `"mode_changed"`: the agent switched between paper and live;
    - `"not_allowed"`: the deployment no longer sets `SUPPORT_MODE_ALLOWED`.

    Both are `null` while it is on.
```

Replace in `docs/API.md`, this:

```
  - `"recipient_is_trading"`: the pool's fee recipient became the trading wallet, and the agent killed itself;
```

with this:

```
  - `"recipient_is_trading"`: the pool's fee recipient became the trading wallet, and the agent killed itself;
  - `"support"`: support mode started (the agent fixed its start at a valuation) or turned itself off (`support.offReason` says why). A `support` event follows;
```

Replace in `docs/API.md`, this:

```
| `learning` | a learning cycle finishes, a shadow trial starts, a version is proposed, activated, rejected or rolled back, or a probation passes | `{ reason, versionId, cycleId, detail }` (below) |
```

with this:

```
| `learning` | a learning cycle finishes, a shadow trial starts, a version is proposed, activated, rejected or rolled back, or a probation passes | `{ reason, versionId, cycleId, detail }` (below) |
| `support` | support mode's start is fixed, or it turns off (by the operator, by itself, or with a kill) | a `GET /api/status` → `support` object |
```

Replace in `docs/API.md`, this:

```
  "killed": false,
  "kill": null,
  "token": "0x7e57000000000000000000000000000000007e57",
```

with this:

```
  "killed": false,
  "kill": null,
  "support": {"on": false, "since": "2026-12-01T09:00:00.000Z", "budgetPct": 10, "startQuote": 1000, "floorQuote": 900, "budgetLeftQuote": 0, "feesInQuote": 0, "offAt": "2026-12-01T11:40:00.000Z", "offReason": "budget_spent"},
  "token": "0x7e57000000000000000000000000000000007e57",
```

Replace in `docs/API.md`, this:

````
`tick`

```json
{
  "at": "2026-12-01T12:00:00.000Z",
````

with this:

````
`support`

```json
{"on": false, "since": "2026-12-01T09:00:00.000Z", "budgetPct": 10, "startQuote": 1000, "floorQuote": 900, "budgetLeftQuote": 0, "feesInQuote": 0, "offAt": "2026-12-01T11:40:00.000Z", "offReason": "budget_spent"}
```

`tick`

```json
{
  "at": "2026-12-01T12:00:00.000Z",
````

Replace in `docs/API.md`, this:

```
Body `{ "reason": "…" }`. It stops trading and funding until a `resume` with the confirm.
```

with this:

```
Body `{ "reason": "…" }`. It stops trading and funding until a `resume` with the confirm. It also turns support mode off (`offReason` `"kill"`).
```

Replace in `docs/API.md`, this:

````
### `PUT /api/operator/limits`
````

with this:

````
### `POST /api/operator/support`

Body `{ "on": true|false }`. This is the runtime switch of support mode, an overlay on the active strategy. While it is on, the agent:
- trades on smaller moves;
- leans towards buying dips;
- blocks trades whose impact a front-runner could profit from (`frontrun_guard`, see [Risk checks](#risk-checks));
- spends a budget plus the creator fees it claims, then turns itself off.

It never trades on a schedule or in a pattern. Every trade still answers a move of the price away from the reference.

`on: true` answers `422 support_not_allowed` unless the deployment sets `SUPPORT_MODE_ALLOWED=true`:

```json
{
  "error": {"code": "support_not_allowed", "message": "SUPPORT_MODE_ALLOWED is not true on this deployment"}
}
```

`on: false` is always accepted.

The agent applies the command on its next tick:
- **On** stores support mode with no start yet. The result is `{"on": true, "budgetPct": 10}`.
  - At its next valuation, the agent fixes the start: `since` (chain time) and `startQuote` (the capital of the row it trades on, paper or live). The budget is `SUPPORT_BUDGET_PCT` of that capital.
  - On is rejected `killed` while the agent is killed.
- **On while on**, and **off while off**, change nothing (`"unchanged": true`). The budget is never refreshed.
- **Off** turns it off at once (`offReason` `"operator"`).

It turns itself off:
- when the capital falls to `floorQuote` (`"budget_spent"`);
- on any kill (`"kill"`);
- when the agent switches between paper and live (`"mode_changed"`);
- when the deployment no longer allows it (`"not_allowed"`).

Each start and stop sends a `support` event, and the agent's own sends a `status` event with `reason` `"support"`. The next decision then uses the strategy as it is without support mode. Turn it on again for a fresh budget from the capital at that moment.

While it is on:
- The band's base is `SUPPORT_BAND_FEE_MULT` pool fees (never under one) plus `SUPPORT_EDGE_BPS`, instead of two fees plus `EDGE_BPS`. On a 1% pool that is 1.1% instead of 2.5%. The market state's and Claude's multipliers apply as before.
- A sale needs `SUPPORT_SELL_MULT` times the band. The inventory target is `SUPPORT_TARGET_TOKEN_PCT`.
- In `trending_down` it buys too, on 1.5 times the band and at half size. `manipulated` and `unknown` still never trade.
- The creator fees the funding cycle claims are spendable on top of the budget. They raise the day's starting capital, so the daily-loss pause still paces the spending, but not the drawdown peak, so spending them never trips the kill.
- A decision's `reason` ends in `support mode`, and its checks include `frontrun_guard`.

The integrity limits behind every other check do not change: the trade gaps, trades per hour, volume share, net buying, impact, window move, the loss limits and the state machine.

While it is on, the learner's auto mode activates no version. An operator's approval still applies, and support mode runs over the new version.

### `PUT /api/operator/limits`
````

Replace in `docs/API.md`, this:

```
| `trending_down` | does not buy, and sells only on bigger moves. |
```

with this:

```
| `trending_down` | does not buy, and sells only on bigger moves. While support mode is on, it also buys, on bigger moves and at half size. |
```

Replace in `docs/API.md`, this:

```
The limits behind them are in `GET /api/limits`.
```

with this:

```
While support mode is on, a 17th check runs right after `window_move`: `frontrun_guard`. It blocks a trade when the price move (not the slippage: the mid moves about twice a fill's slippage) of our trades on the same side over the last 60 minutes, plus this trade's, would be above `SUPPORT_FRONTRUN_PCT` (80% by default) of a round trip's fees (twice the pool's fee: 160 bps on a 1% pool). An unknown fee or impact history blocks too, and the block reason says which.

The limits behind them are in `GET /api/limits`.
```

- [ ] **Step 4: The README**

Replace in `README.md`, this:

```
## Learning
```

with this:

```
## Support mode

An opt-in overlay on the strategy, for our own single-token deployment (`docs/superpowers/specs/2026-12-04-elymm-support-mode-design.md`).

While it is on, the agent:
- trades on smaller moves;
- leans towards buying dips;
- blocks trades whose impact a front-runner could profit from;
- spends a budget plus the creator fees it claims.

Then it turns itself off, and the agent goes back to its strategy.

It never trades on a schedule or in a pattern. The integrity limits stay as they are: trade gaps, trades per hour, volume share, net buying, impact, window move, the loss limits and the state machine.

- **Two keys.** Set `SUPPORT_MODE_ALLOWED=true` on the deployment, then send `POST /api/operator/support` with `{"on": true}`. `{"on": false}` turns it off at any time. The steps are in [DEPLOY.md](DEPLOY.md), "Support mode".
- **The budget.**
  - It is `SUPPORT_BUDGET_PCT` (10% by default) of the capital when support mode starts, on the row the agent trades on.
  - The floor is that capital less the budget, and, for a live start, less anything swept to the owner since.
  - At or below the floor, support mode turns itself off (`budget_spent`). A kill, a switch between paper and live, or the deployment key taken away also turn it off.
- **The fees.** Every creator fee the funding cycle moves into the trading wallet while support mode is on is spendable on top of the budget. It raises the day's starting capital, so the daily-loss pause still paces the spending, but not the drawdown peak, so spending it never trips the kill. To keep the fees in the trading wallet, set `FUNDING_AI_PCT=100` and an `AI_MAX_CAPITAL_QUOTE` high enough to hold them.
- **Settings:**
  - `SUPPORT_BAND_FEE_MULT` and `SUPPORT_EDGE_BPS` set the band: one pool fee plus 10 bps by default, never under one fee;
  - `SUPPORT_SELL_MULT` is how much bigger a rise a sale needs (1.5);
  - `SUPPORT_TARGET_TOKEN_PCT` is the inventory target (60%);
  - `SUPPORT_FRONTRUN_PCT` is the front-running guard's share of a round trip's fees (80%).
- **Watching it:**
  - `GET /api/status` → `support` (`floorQuote`, `budgetLeftQuote`, `feesInQuote`);
  - the `support` events on the stream;
  - each decision's `reason` (`support mode`) and checks (`frontrun_guard`).
- **The learner.** While support mode is on, auto mode activates no version and logs that it skipped. You can still approve one.

## Learning
```

- [ ] **Step 5: DEPLOY.md**

Replace in `DEPLOY.md`, this:

```
A command is stored, and the agent applies it on its next tick. Every operator route, with its body and answers, is in `docs/API.md`.
```

with this:

````
A command is stored, and the agent applies it on its next tick. Every operator route, with its body and answers, is in `docs/API.md`.

### Support mode

Support mode is an opt-in overlay on the strategy (README, "Support mode"). While it is on, the agent:
- trades on smaller moves;
- leans towards buying dips;
- refuses trades a front-runner could profit from;
- spends a budget plus the creator fees it claims, then switches itself off.

The integrity limits and the loss limits still apply. Try it on paper first.

1. **The deployment key.** In `.env`, set `SUPPORT_MODE_ALLOWED=true`. The other `SUPPORT_*` settings keep their defaults unless you change them (see `.env.example`). Then restart:

   ```bash
   pm2 restart ecosystem.config.js --update-env
   ```

2. **Fund it with the claimed creator fees** (optional). Automatic funding must already run: `FUNDING_MODE`, `LIVE_FUNDING_ALLOWED=true` and the runtime `funding` switch. Then set `FUNDING_AI_PCT=100`, and an `AI_MAX_CAPITAL_QUOTE` high enough to hold the fees, so they stay in the trading wallet for support mode to spend. Restart as above.
3. **Turn it on, on paper.** Leave the runtime `swaps` switch off, so the agent trades on paper, and send:

   ```bash
   curl -s -X POST -H "x-api-key: $OPERATOR_API_KEY" -H "content-type: application/json" \
     -d '{"on":true}' http://127.0.0.1:3200/api/operator/support
   ```

   The budget (`SUPPORT_BUDGET_PCT`, 10% by default) counts from the paper capital at the agent's next valuation, about 5 s later. In paper mode the fees are still claimed into the live wallet. They show in `feesInQuote`, but the paper capital does not grow with them.
4. **Watch it.** Check these:
   - `GET /api/status` → `support` shows `since`, `startQuote`, `floorQuote`, `budgetLeftQuote` and `feesInQuote`:

     ```bash
     curl -s http://127.0.0.1:3200/api/status
     ```

   - `GET /api/decisions`: a decision made in support mode has a reason ending in `support mode`, and `frontrun_guard` among its checks;
   - the event stream sends a `support` event when support mode starts or stops.
5. **Turn it off** at any time:

   ```bash
   curl -s -X POST -H "x-api-key: $OPERATOR_API_KEY" -H "content-type: application/json" \
     -d '{"on":false}' http://127.0.0.1:3200/api/operator/support
   ```

   It also turns itself off:
   - when its budget is spent (`offReason` `budget_spent`);
   - on a kill (`kill`);
   - when the agent switches between paper and live (`mode_changed`);
   - when `SUPPORT_MODE_ALLOWED` is no longer true (`not_allowed`).

   Turning it on again starts a fresh budget from the capital at that moment.

Going live is the existing switch, `POST /api/operator/live {"swaps": true}`. Support mode turns off when the agent switches from paper to live. Turn it on again once the agent trades live, so that its budget counts from the live capital.
````

- [ ] **Step 6: The comments in `.env.example`**

Replace in `.env.example`, this:

```
# --- Support mode (agent.js) ---
SUPPORT_MODE_ALLOWED=false
SUPPORT_BUDGET_PCT=10
SUPPORT_BAND_FEE_MULT=1
SUPPORT_EDGE_BPS=10
SUPPORT_SELL_MULT=1.5
SUPPORT_TARGET_TOKEN_PCT=60
SUPPORT_FRONTRUN_PCT=80
```

with this:

```
# --- Support mode (agent.js): an opt-in overlay on the strategy. How to turn it on: DEPLOY.md, "Support mode" ---
# The deployment key: true lets the operator turn it on (POST /api/operator/support {"on": true}). Turning it off always works.
SUPPORT_MODE_ALLOWED=false
# The budget, a share of the capital when it starts (above 0, at most 25). The creator fees claimed while it is on are
# spendable on top: to keep them in the trading wallet, set FUNDING_AI_PCT=100 and AI_MAX_CAPITAL_QUOTE high enough.
SUPPORT_BUDGET_PCT=10
# The band: SUPPORT_BAND_FEE_MULT pool fees (1 to 2) plus SUPPORT_EDGE_BPS (0 to 500), instead of 2 fees plus EDGE_BPS.
SUPPORT_BAND_FEE_MULT=1
SUPPORT_EDGE_BPS=10
# A sale needs a rise this many times the band (1 to 3); the inventory target while it is on, in % (50 to 80).
SUPPORT_SELL_MULT=1.5
SUPPORT_TARGET_TOKEN_PCT=60
# The front-running guard: our same-side price impact over 60 min, at most this % of a round trip's fees (above 0, at most 100).
SUPPORT_FRONTRUN_PCT=80
```

- [ ] **Step 7: Run the docs tests to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/api/learningDocs.test.js test/envExample.test.js`
Expected: `ℹ tests 12`, `ℹ pass 12`, `ℹ fail 0`.

- [ ] **Step 8: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1460`, `ℹ pass 1460`, `ℹ fail 0`.

- [ ] **Step 9: Commit**

```bash
git add docs/API.md README.md DEPLOY.md .env.example src/api/learningDocs.test.js
git ls-files --eol docs/API.md README.md DEPLOY.md .env.example src/api/learningDocs.test.js
git commit -m "Support mode: documentation" -m "docs/API.md documents the operator route, the status field and reason, the support event, frontrun_guard and the trending_down row; the README explains support mode and its settings; DEPLOY.md says how to turn it on, fund it with the claimed fees and watch it on paper first; .env.example explains each setting." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

Expected from `git ls-files --eol`: every line starts `i/lf    w/lf`.

---

## Self-review

**1. Spec coverage**

| Spec | Where |
| --- | --- |
| §1 the overlay's four behaviours | Tasks 3 (band, lean), 4 (guard), 6-8 (budget and fees) |
| §1 "what it is not": no schedule, no pattern | Global Constraints; every trade still comes from `decideSignal` (Task 8 uses it unchanged in its place) |
| §2 S1 own deployment only | The deployment key is per deployment (Task 1); creator tokens are out of scope (§12) |
| §2 S2 the budget, then back to today's strategy | Tasks 2 (floor), 7 (budget_spent), 8 (the same tick decides on today's strategy) |
| §2 S3 the claimed fees are spendable | Task 6 (counted, day start up, peak not), Task 2 (fees never move the floor) |
| §3 two keys, 422, off always | Tasks 1, 5, 10 |
| §3 the stored fields, no-op, off fields | Tasks 5 (command), 7 (start), Shared shapes |
| §3 pause keeps it on; kill turns it off | Task 7 (nothing reads pauses), Tasks 5 and 8 (all three kills) |
| §3 paper and live | Tasks 7 and 8 (the start's mode; `mode_changed`) |
| §4.1 the band and its floor | Task 3 (tests at 1.1%, and `bandFeeMult` 0.5 clamped to 1); Task 1 (range) |
| §4.2 sell ×1.5, target 60, trending_down row, other rows, size on the side's threshold | Task 3; the `state` check in Task 8 |
| §4.3 the guard: measure, limit, unknowns, placement | Task 4 |
| §5 limits unchanged | Global Constraints; Task 4 adds a check and removes none; Task 8's tick test shows the trade gap blocking |
| §6.1 the floor with fees in and sweeps out | Tasks 2 and 6 |
| §6.2 switches itself off, event and status, today's decision | Tasks 7 and 8 |
| §6.3 the day start raised, the peak not, the peak after it turns off | Tasks 6 and 8 (basis); interpretation 14 |
| §6.4 funding settings | Task 11 (README, DEPLOY.md, `.env.example`) |
| §7 settings and ranges | Task 1 |
| §8 learner auto mode skips and logs; operator still activates; shadow and replay on base; Claude unchanged | Task 9; Task 3 (shadow and replay never pass `support`); Task 3's suggest test |
| §9 the public status and events | Task 10; docs in Task 11 |
| §10 unknowns fail closed; unreadable is off; capital unknown leaves it | Tasks 2, 4 and 7 |
| §11 unit tests | Tasks 1-7 |
| §11 tick-level, paper | Task 8: sell-off, budget spent, funding claim, kill (plus the fee-recipient kill and a switch to live) |
| §11 API: route, status fields, learner skip | Tasks 10 and 9 |
| §12 out of scope | Nothing built for creator tokens, live bands or randomised timing |

**2. Placeholder scan.** Every step has its code or its command and expected output. No "TBD", "similar to" or unexplained helper. Every helper used in a test is defined in that file or comes from an existing test helper named in its `require`.

**3. Type consistency.**
- `readSupport`, `supportStarted`, `floorQuote`, `budgetLeftQuote`, `supportOverlay`, `supportTable`, `peakBasisQuote`, `OFF_REASONS` and `SUPPORT_TRENDING_DOWN` (Task 2) are used under those names in Tasks 3, 6, 7, 8, 9 and 10.
- `planSupport`, `supportOffPatch` and `emitSupport` (Task 5) are used in Tasks 7 and 8.
- `createSupportStep` (Task 7) is used in Task 8.
- `SUPPORT_ORDER` and `impactSide`/`sideImpact60mBps` (Task 4) are used in Task 4 only, through `checkProposal`'s `support`, which Task 8 passes.
- `supportView` (Task 10) is used by `statusView` and `eventView`.
- The overlay's keys (`bandFeeMult`, `edgeBps`, `sellMult`, `targetTokenPct`, `frontrunPct`) match `config.support` (Task 1).
- The stored document's keys match "Shared shapes" in every writer (Tasks 5, 6, 7) and reader (Task 2).
