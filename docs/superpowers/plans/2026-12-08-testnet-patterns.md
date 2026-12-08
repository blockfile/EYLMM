# Testnet Trade Patterns (Support Sim) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build a testnet-only "support sim" under `scripts/fork-sim/` that runs the owner's two bot patterns (`quiet_round_trip` and `dump_support_ladder`) on the local Elysium fork, next to scripted outside traders, and writes a labelled answer key his manipulation detector can be scored against.

**Architecture:**
- A pure core, run by `npm test` with no fork:
  - `supportLogic.js`: the settings, the rolling 24 h high, behaviour 1's switch (it activates on a quiet pool or a low-volume chart and stops at the first outside swap), round-trip scheduling, the ladder state machine, and the sizing of a dump or a recovery.
  - `supportScenario.js`, `scenario.support.json` and `scenario.support.window.json`: the scenario format, the default scenario, and a scenario that shows the 24 h high rolling off.
  - `supportKey.js`: the answer key's records and files, and its check against the chain's swaps.
  - `supportRun.js`: the run loop on chain time, against a `chain` it is handed. The tests hand it an in-memory pool (`test/helpers/fakeSupportChain.js`).
- Fork glue, run by hand only:
  - `supportChain.js`: the `chain` on the fork. Reads go through ELYMM's `readPool`; sends go through `montra.js`; the clock moves with `evm_increaseTime`.
  - `supportSim.js`: the runner. It runs the guard, checks the wallets and the launch, runs the loop and writes the summary.
  - `supportCheck.js`: checks the key against the chain and writes selftest-style evidence.
  - `supportE2E.js`: the one end-to-end run. It starts a fork, runs every step as the harness's own command, and always stops the fork and checks that nothing is left.
- The run loop is a discrete-event loop on chain time. It warps the fork's clock to the next scenario step or the next bot event, whichever comes first. It waits for the block producer's next block, then decides from that block's time and price. No decision reads `Date.now()`.

**Tech Stack:** Node.js >= 22 (v24.18 on this machine), CommonJS, ethers 6 (already a dependency), `node --test` with `test/helpers/noNetwork.js`. Foundry anvil 1.7.1 for the manual run (Task 16) only. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-08-testnet-patterns-design.md`.

**Base:** branch `feat/testnet-patterns` at `806eb4c`. Run every command from the repo root.

## Global Constraints

**Hard safety lines (verbatim; every task holds them):**

> - TESTNET ONLY. Every provider comes from connectFork and every signer from forkSigner (safety.js); no new path to any network; no fetch/http outside that guard. The sim refuses to start unless the guard accepts the fork (loopback, anvil_nodeInfo, anvil/ client, chain 99901) and the fork is the one out/fork.json records.
> - Throwaway keys only (out/wallets.json via the harness's accounts helper). Never reads .env or any keystore. forkSigner already refuses the owner's two real wallets 0x150E78bD91440eB9bdb72361A9ac08148Ac71761 and 0x6Ec15Ee6395c9D072c95BC60e3BfD3b31b463fB0; the sim must not add any way around it.
> - Lives ONLY under scripts/fork-sim/ (new files there, plus edits to its README and scenario files) and test/ for pure-logic tests. src/, agent.js, server.js, deploy/, .env.example, the runbook and package.json's existing scripts are NOT changed. ELYMM's live bot never imports or runs any of it: add a test that statically scans src/ and the entrypoints and fails if anything requires scripts/fork-sim.
> - The decision logic (rolling 24 h high, quiet detection, round-trip scheduling, ladder state machine) is pure functions with unit tests that never start a fork, never open a socket and never read real data. npm test globs scripts/**/*.test.js and must never start a fork (README rule): put tests where npm test runs them without any fork, following the repo's conventions (check package.json's test script).
> - A real end-to-end check on a local fork is a separate manual step (a script the build's verifier runs once, alone: fork.js --detach, accounts, launch, the sim scenario, read back the key, fork.js --stop, procs.js exit 0), never part of npm test.
> - The plan's deferred section records: the mainnet Module A dump ladder (with the owner's averaging-down decision) is separate work under Module A's own plan; this sim's quiet_round_trip behaviour must never be ported to ELYMM's live code.

**The owner's behaviour as first given (verbatim). BEHAVIOUR 1's start and stop rule is replaced by the owner's change below; BEHAVIOUR 2 stands:**

> BEHAVIOUR 1, pattern label "quiet_round_trip": when the pool has had no OUTSIDE buy (a swap by a wallet that is not a sim bot wallet, of at least a small minimum size) for SIM_QUIET_MIN (default 10) minutes of chain time, the bot buys a small amount (default random 0.05-0.2 HYPE) and, after a hold (default random 1-3 min), sells the tokens that buy got; it repeats every SIM_QUIET_EVERY_MIN (default 5) while the pool stays quiet; the first outside buy stops it (the quiet clock restarts). While a ladder episode (behaviour 2) is open, no quiet round trips run (a sell would undercut the support). Settings names may be refined by the planner but every number is a setting with that default.
>
> BEHAVIOUR 2, pattern label "dump_support_ladder": H24 = the highest 1-minute close (the pool price after the minute's last swap; a minute with no swap carries the close forward) in the last 24 h of chain time, rolling. An episode opens when the current price is at least SIM_DUMP_TRIGGER_PCT (default 35) below H24. First buy: small (default 0.1 HYPE). After each ladder buy, if no outside buy (at least the minimum size) follows within SIM_FOLLOW_WAIT_MIN (default 5) minutes, the bot buys again, small (default 0.1 HYPE, a setting), "little by little". The episode ends when: an outside buyer follows (end reason "followed"); or the ladder budget SIM_LADDER_MAX_HYPE (default 2) is spent; or SIM_LADDER_MAX_BUYS (default 10) buys are made; or the price recovers above the trigger level (H24 x (1 - trigger)); or an optional deepest-drop stop SIM_LADDER_STOP_BELOW_PCT (default off) is hit. One episode at a time; a new episode needs the price to have recovered above the trigger level first. No sells in the ladder.

**Behaviour 1 as the owner changed it (2026-12-08, about 11:00 UTC, in Tagalog). It replaces BEHAVIOUR 1's start and stop rule above ("no outside BUY for SIM_QUIET_MIN; the first outside buy stops it"). Behaviour 2 does not change.**

> "buy and sell naman na kapag nadetect nya na walang movement or matagal na yung last transaction magsisimula sya mag buy and sell pero pag nagkaroon na ng volume mag aautomatic stop yung bot aantayin nya naman madetect na low volume chart bago mag activate ulit"

In English: when it detects no movement, or that the last transaction was long ago, it starts buying and selling. When volume comes, it stops on its own. Then it waits until it detects a low-volume chart before it activates again. He wants this exact behaviour. The rule, as this plan builds it (every number a setting):

1. An outside swap, for behaviour 1, is any swap, a buy or a sell, by a wallet that is not a sim bot wallet, of at least `SIM_OUTSIDE_MIN_HYPE` (0.015 HYPE) on the pool side. The ladder's `followed` still needs an outside buy.
2. Behaviour 1 has two states: STOPPED (the state at the run's start) and ACTIVE.
3. STOPPED to ACTIVE ("activate") when either holds:
   - quiet: the last outside swap is at least `SIM_QUIET_MIN` (10) minutes old. The quiet clock starts at the last outside swap, even one from before the sim's start (the launch's first buy is one). With no outside swap yet, it starts at the sim's start, as the plan had it. Nothing happens before the sim's start, so an old enough swap activates the bot at that start.
   - low volume: the outside volume (pool-side HYPE, buys and sells) of the last `SIM_LOW_VOLUME_WINDOW_MIN` (30) minutes is under `SIM_LOW_VOLUME_HYPE` (0.5), and the last outside swap is at least `SIM_LOW_VOLUME_GAP_MIN` (5) minutes old. Without the gap, the small trade that stopped the bot would restart it at once.
   When both hold, the recorded reason is `quiet`.
4. While ACTIVE: quiet round trips as before (buy a drawn size, hold a drawn time, sell exactly what the buy got). The first starts when the bot activates; the next one `SIM_QUIET_EVERY_MIN` (5) minutes after the previous one started, while still ACTIVE.
5. ACTIVE to STOPPED ("auto stop") at the first outside swap, a buy or a sell. A round trip whose buy already filled still sells at its hold's end: the bot never keeps the tokens. No new round trip starts while STOPPED. Then rule 3 decides when it activates again.
6. While a ladder episode is open, no round trip starts. The switch still activates and stops underneath, and a sell due during the episode still waits for its end (`deferredBy`).
7. The key records every activation (`quiet_activate`) and every stop (`quiet_stop`) as its own event, and each round trip's records carry the id of the activation it belongs to.

**Settings and defaults (every number is a setting):**

| Setting | Key in `readSettings` | Default | Kind |
| --- | --- | --- | --- |
| `SIM_QUIET_MIN` | `quietMin` | 10 | number, above 0 |
| `SIM_LOW_VOLUME_WINDOW_MIN` | `lowVolumeWindowMin` | 30 | number, above 0 |
| `SIM_LOW_VOLUME_HYPE` | `lowVolumeHype` | 0.5 | number, above 0 (pool-side HYPE) |
| `SIM_LOW_VOLUME_GAP_MIN` | `lowVolumeGapMin` | 5 | number, 0 or more and under `SIM_QUIET_MIN` |
| `SIM_QUIET_EVERY_MIN` | `quietEveryMin` | 5 | number, above 0 |
| `SIM_QUIET_BUY_MIN_HYPE` | `quietBuyMinHype` | 0.05 | number, at least 0.000001 |
| `SIM_QUIET_BUY_MAX_HYPE` | `quietBuyMaxHype` | 0.2 | number, at least the min |
| `SIM_QUIET_HOLD_MIN_SEC` | `quietHoldMinSec` | 60 | whole number, at least 1 |
| `SIM_QUIET_HOLD_MAX_SEC` | `quietHoldMaxSec` | 180 | whole number, at least the min |
| `SIM_OUTSIDE_MIN_HYPE` | `outsideMinHype` | 0.015 | number, 0 or more (pool-side HYPE; `traders.js` `DUST_HYPE`) |
| `SIM_DUMP_WINDOW_H` | `dumpWindowH` | 24 | number, above 0 |
| `SIM_DUMP_TRIGGER_PCT` | `dumpTriggerPct` | 35 | number, above 0 and below 100 |
| `SIM_LADDER_FIRST_HYPE` | `ladderFirstHype` | 0.1 | number, at least 0.000001 |
| `SIM_LADDER_STEP_HYPE` | `ladderStepHype` | 0.1 | number, at least 0.000001 |
| `SIM_FOLLOW_WAIT_MIN` | `followWaitMin` | 5 | number, above 0 |
| `SIM_LADDER_MAX_HYPE` | `ladderMaxHype` | 2 | number, at least the first buy |
| `SIM_LADDER_MAX_BUYS` | `ladderMaxBuys` | 10 | whole number, at least 1 |
| `SIM_LADDER_STOP_BELOW_PCT` | `ladderStopBelowPct` | 0 (off) | 0, or above the trigger and below 100 |
| `SIM_SEED` | `seed` | `support-sim` | text |

**What the lines mean in code:**
- `supportLogic.js`, `supportScenario.js`, `supportKey.js` and `supportRun.js` load nothing but each other, `config.js` (constants and fs helpers), `src/learn/random.js` (ELYMM's seeded random) and packages. A test checks `require.cache` in a child process against that allowed list. The tests in `test/` load only these four and `test/helpers/fakeSupportChain.js`. `test/helpers/noNetwork.js` lets loopback through, so a pure module must open nothing at all.
- `supportChain.js`, `supportSim.js` and `supportCheck.js` reach the fork only through:
  - `connectFork` and `forkSigner`;
  - `M.readRpc`, which runs `assertLocalFork`;
  - `readback.js`, which runs `assertLocalFork` on every call;
  - `simenv.js` `recordedFork` and `assertEnvOnFork`.
  They have no `fetch`, `http` or provider of their own. `forkChain` refuses a signer that is not bound to its `ForkProvider`, and a read client that is not `M.readRpc(provider.forkUrl)`.
- `supportE2E.js` opens nothing itself. It runs the harness's own commands (`procs.js`, `fork.js`, `accounts.js`, `launch.js`, `supportSim.js`, `supportCheck.js`), each in its own process and each behind the guard.
- No file changes outside `scripts/fork-sim/` and `test/`. In `scripts/fork-sim/` the changes are new files (the scenario files among them) and the README. In `test/` they are new files. `config.js` keeps its frozen `FILES`; the sim's own out/ names are `supportKey.js` `KEY_FILES`.
- A bot decision uses the head block's timestamp, never the wall clock.
- `npm test` passes after every task.

## Spec points this plan decides

1. **Outside swap, outside buy.** An outside swap is a buy or a sell by any wallet that is not a sim bot wallet, of at least `SIM_OUTSIDE_MIN_HYPE` of pool-side HYPE (the Swap event's HYPE, after the fee). An outside buy is an outside swap that buys. The owner and fee wallets count: that is the task's rule. ELYMM leaves them out, the sim does not. Behaviour 1 (the quiet clock, the volume, the stop) counts outside swaps; the ladder's `followed` counts outside buys only.
2. **The current price and H24.** The current price is the live mid at the head block (ELYMM's `readPool` `mid`, HYPE per token). H24 counts the price after every swap, the bot's own included. The window is the last `SIM_DUMP_WINDOW_H` x 60 one-minute closes (1440 at 24 h), the minute the head is in included with its close so far: a minute's close counts until `SIM_DUMP_WINDOW_H` hours after the minute began. Every decision's view names the swap whose close made H24 (`h24Tx`).
3. **End precedence:** `followed` > `recovered` > `stop_below` > `max_buys` > `budget`. The caps end the episode at once, on the decision right after the ladder buy that reaches them: the task says the episode ends when `SIM_LADDER_MAX_BUYS` buys are made, or when the budget is spent. No wait follows the last buy.
4. **Budget.** The ladder never spends past `SIM_LADDER_MAX_HYPE`. The budget is spent when the next full buy would pass it: the episode ends `budget` right after the buy that left too little. There is no cut-down last buy.
5. **Re-arm.** After an end the ladder is armed if the price is then above the trigger level. Otherwise it re-arms the next time the price is above the level. So a `recovered` end re-arms at once.
6. **The deepest-drop stop.** With `SIM_LADDER_STOP_BELOW_PCT` on, the ladder never buys at or past it. An open episode that falls that far ends `stop_below`. A price already that far below H24 opens no episode, and the ladder stays armed: a bounce back into the band (at least the trigger, less than the stop) opens one. The owner's band is 35-50%.
7. **A round trip in flight.** A round trip already holding when the bot stops still sells at its time; its sell's trigger says so (`afterStop`). A sell that falls due while an episode is open waits. `deferredBy` in the key names the episode, and the sell goes right after the episode ends.
8. **Bounds.** Round trips repeat while the bot is active, and outside swaps stop it. At the run's end `closeRun` ends an open episode as `run_end`. Nothing new starts (no activation, no round trip), and an open round trip still sells. An activation still open at the end has no stop record: the run ended, not the activation.
9. **Both cap ends in one run, little by little.** With the defaults, 10 x 0.1 = 1.0 HYPE stays under 2, so `max_buys` always comes first. The default scenario's `set` phase lowers `SIM_LADDER_MAX_HYPE` to 0.5 before the third dump, and the step stays 0.1, so E3 ends `budget` after five 0.1 HYPE buys. No scenario step makes the ladder buy more than the owner's small amounts.
10. **A fresh pool.** The sim refuses a pool that has any swap but the launch's first buy, which is labelled `organic` / `launch`. Then the key holds every swap in the run's blocks, and H24 starts clean.
11. **A dump starts in a later chain minute than the last swap.** Otherwise the pump's top close has not closed yet: a pump and a dump in one minute leave no high.
12. **Exact-amount sells, and everything sent is keyed.** Organic and bot trades go through one `swap()` in `supportChain.js`. It composes the same `montra.js` helpers `traders.trade()` uses: allowance, approve, quote, `swapTx`, `sendTx` and `readSwapReceipt`. `trade()` cannot sell an exact token amount and does not report its approval. The key records the approval as `kind: "approve"`. A swap that fails after it sent something hands back what it sent (`err.sent`): the run writes the approval, and a transaction the chain reverted as `kind: "failed"`, before it stops.
13. **Time.** The loop calls `evm_increaseTime` and never `evm_mine`, waits for the block producer's next block, and sends nothing between the warp and that block. Afterwards the fork's clock is ahead of the wall clock. ELYMM must never run on that fork. The sim refuses to start, and to warp, while ELYMM runs, and the summary and the README say so. A warp asks the process list first, then reads the head it measures the jump from.
14. **The bot wallet** is `out/wallets.json`'s `bot`, which is also ELYMM's sim key on the fork (hence 13). There is one bot wallet. The key's `bots` is a list, so more can be added later.
15. **Price per swap** is `readPool` at the swap's block. The sim sends one transaction at a time, so each block holds at most one swap. The price before is `readPool` at the head just before the send.
16. **Anti-snipe.** The bot never buys while `buyFee > totalFee`. The default scenario starts with `waitFor: "window-end"`, and the sim's `startAt` is the window's end.
17. **Settings precedence:** the defaults, then the environment's `SIM_*`, then the scenario's `settings`, then each `set` phase. An unknown `SIM_*` name stops the sim, and so does a `set` while an episode is open. A `set` may not change `SIM_OUTSIDE_MIN_HYPE` (the scenario check refuses it): what counts as an outside swap stays one thing for the whole run, so a stop, an activation's values and the key's `outsideSwap` flags all read it the same way.
18. **What a run must show.** The key's integrity checks run on every run. The coverage checks (labels, end reasons, the number of episodes, activation reasons, stop sides, a stop during a hold) run only when the scenario names them in `expect`, so a scenario of organic trades only (false-alarm data) checks out too.
19. **Repeats.** On the in-memory pool a run repeats exactly. On a fork the pattern order, the sizes, the holds and the settings repeat; addresses, hashes, blocks and timestamps do not. The summary records the scenario itself, its sha256 and the `SIM_*` environment, and each run's key is also kept in `out/support-runs/`.
20. **Behaviour 1's switch, in code.** The state's `active` is null (STOPPED) or `{ id, at, block, reason, lastRoundTripAt }` (ACTIVE, `A1`, `A2`, ...). Each decision first runs the switch, then the ladder, then the round trips:
    - Stop: while ACTIVE, the first outside swap in a block after the activation's block stops it.
    - Activate: while STOPPED (and not closing), at the head's time `now`. The quiet clock is `since` = the last outside swap's time, even when that is before the sim's start; with no outside swap yet, the sim's start. `quiet` when `now - since` is at least `SIM_QUIET_MIN`. Otherwise `low_volume` when `now - since` is at least `SIM_LOW_VOLUME_GAP_MIN` and the outside volume is under `SIM_LOW_VOLUME_HYPE`. The outside volume at `now` is the pool-side HYPE of the outside swaps with `now - SIM_LOW_VOLUME_WINDOW_MIN x 60 < time <= now`: a swap leaves the window that long after it, to the second.
    - `nextEventAt` includes the first time an activation can hold. With no new swap the volume only falls, as swaps leave the window, so that time is the quiet time, the gap's end, or the first time a swap's leaving takes the volume under the bar, whichever comes first, and never before the sim's start. The runner warps there.
    - A round trip starts at the activation, and the next `SIM_QUIET_EVERY_MIN` after the previous one's buy (its fill's time), in the same activation. The first round trip of a new activation does not wait on an earlier activation's.
    - An activation can land while an episode is open (an episode outlasts `SIM_QUIET_MIN`). Its first round trip then starts when the episode ends.
21. **Activation and stop records.** A `quiet_activate` event (`label` `quiet_round_trip`, `id` `A1`...) carries the view, the `reason`, the values that decided it (`quietSince`, `quietForMin`, `lastOutsideSwapTx`, `outsideVolumeHype`) and the settings used (`quietMinSetting`, `lowVolumeWindowMin`, `lowVolumeHype`, `lowVolumeGapMin`, `outsideMinHype`). A `quiet_stop` event (same `id`) carries the view, `activatedAt`, `activateReason`, `stoppedBy` (`{ tx, wallet, address, side, hype, block, time }` of the outside swap; `hype` is pool-side) and `holding` (the round trip holding then: bought before the stopping swap and not yet sold; or null). A round trip's buy and sell triggers carry `activationId`; a sell's `afterStop` says whether the bot had stopped by then. A swap record says whether it is an outside swap (`outsideSwap`) as well as an outside buy (`outsideBuy`). The summary lists each activation with its round trips and its stop, and counts `activateReasons` and `stopSides`, and it records `startAt` (when the bot may first act), which the quiet clock needs.
22. **Behaviour 1 in the default run.** In one run: an activation by quiet, a stop on an outside sell, a stop on an outside buy while a round trip holds (its sell comes after the stop), an activation by low volume (the pump has left the 30-minute window, under 0.5 HYPE of outside swaps in it, 5 minutes since the last), and every ladder path the plan had. Its `expect` names `activateReasons`, `stopSides` and `stopWhileHolding`, so `checkKey` proves them.

## File structure

| File | Task | Responsibility |
| --- | --- | --- |
| `test/forkSimIsolation.test.js` | 1 | Static scan: nothing in `src/`, the entry points (`scripts/check.js` among them) or the deployment loads `scripts/` or names the fork-sim |
| `scripts/fork-sim/supportLogic.js` | 2-6 | Pure: settings, rolling high, behaviour 1's switch and round trips, ladder, sizing |
| `test/supportSimLogic.test.js` | 2-6 (+7, 8, 10 add to `PURE`) | Its tests, and the "pure modules load only what is allowed" check |
| `scripts/fork-sim/supportScenario.js` | 7 | Pure: the scenario format and its loader |
| `scripts/fork-sim/scenario.support.json` | 7 | The default scenario |
| `scripts/fork-sim/scenario.support.window.json` | 7 | A scenario where a fall from a high older than 24 h opens nothing |
| `test/supportScenario.test.js` | 7 | The format's refusals and both scenarios' shape |
| `scripts/fork-sim/supportKey.js` | 8-9 | Pure: key records, CSV, summary, writer (with each run's archive), reader, `checkKey` |
| `test/supportKey.test.js` | 8-9 | Its tests (temporary directory only) |
| `scripts/fork-sim/supportRun.js` | 10 | Pure: the run loop on an injected `chain` |
| `test/helpers/fakeSupportChain.js` | 10 | An in-memory Montra-like pool with its own chain clock |
| `test/supportRun.test.js` | 10 | Both scenarios end to end on the in-memory pool |
| `scripts/fork-sim/supportChain.js` | 11 | Fork: `chain` on the fork, launch checks, the ELYMM refusal |
| `scripts/fork-sim/supportSim.js` | 12 | Fork: the runner (CLI) |
| `scripts/fork-sim/supportCheck.js` | 13 | Fork: the key against the chain (CLI) |
| `scripts/fork-sim/supportE2E.js` | 14 | Fork: the one end-to-end run, with the teardown in `finally` (CLI) |
| `scripts/fork-sim/README.md` | 15, 16 | The section, table rows, the clock exception, the last run |
| `test/supportSimDocs.test.js` | 15 | The README names every setting, file and warning |

## Shared shapes (every task uses these names exactly)

- **Settings** (`readSettings` returns them frozen): `quietMin`, `lowVolumeWindowMin`, `lowVolumeHype`, `lowVolumeGapMin`, `quietEveryMin`, `quietBuyMinHype`, `quietBuyMaxHype`, `quietHoldMinSec`, `quietHoldMaxSec`, `outsideMinHype`, `dumpWindowH`, `dumpTriggerPct`, `ladderFirstHype`, `ladderStepHype`, `followWaitMin`, `ladderMaxHype`, `ladderMaxBuys`, `ladderStopBelowPct`, `seed`.
- **Swap point** (`run.swaps`, what `supportLogic` reads): `{ block, time, price, trader, wallet, side, poolQuoteHype, tx }`, in chain order. `price` is HYPE per token after the swap. `trader` is lower case. `wallet` is the wallet's name (`trader3`, `bot`, ...); the tests may leave it out, and a stop then names `null`. `poolQuoteHype` is a number.
- **State** (`newState`): `{ startAt, bots, armed, closing, episode, episodeCount, roundTrip, roundTripCount, active, activationCount }`.
  - `active`: `null` (STOPPED) or `{ id, at, block, reason, lastRoundTripAt }` (ACTIVE).
  - `episode`: `{ id, openedAt, openBlock, h24, h24MinuteTime, triggerLevel, drawdownPctAtOpen, buys, spentWei, lastBuyAt }`.
  - `roundTrip`: `{ id, activationId, buyTx, boughtAt, holdSec, sellDueAt, tokensRaw, deferredBy }`.
- **View** (what the bot sees at a decision; every event and trigger carries it): `{ now, block, price, h24, h24MinuteTime, h24Tx, triggerLevel, drawdownPct }`.
- **Decision:** `decide(state, { now, block, price, swaps, settings })` → `{ state, events, action }`.
- **Action:** `{ label, id, step, side, hypeWei (a buy) | tokensRaw (a sell), holdSec (quiet_buy only), trigger }`. A round trip's trigger carries `activationId`.
- **Event:** one of
  - `{ event: 'episode_open' | 'episode_end', label, id, reason?, ...view, openedAt?, buys?, spentWei?, followerTx? }`;
  - `{ event: 'quiet_activate', label: 'quiet_round_trip', id: 'A<n>', ...view, reason, quietSince, quietForMin, lastOutsideSwapTx, outsideVolumeHype, quietMinSetting, lowVolumeWindowMin, lowVolumeHype, lowVolumeGapMin, outsideMinHype }`;
  - `{ event: 'quiet_stop', label: 'quiet_round_trip', id: 'A<n>', ...view, activatedAt, activateReason, stoppedBy: { tx, wallet, address, side, hype, block, time }, holding }`.
- **Fill** (`chain.swap` returns it; the runner and `recordFill` read it): `{ tx, block, time, side, address, hypeRaw, tokensRaw, poolQuoteRaw, feeRaw, approveTx: { tx, block, time } | null }`. A `chain.swap` that throws after it sent something attaches `err.sent = { approveTx, failedTx: { what: 'approve' | 'swap', tx, block, time } | null }`.
- **Chain** (what `runSupport` is handed): `head()`, `poolAt(block?)`, `warpTo(time)`, `swap({ who, side, amountInRaw, label })`, `tokenBalance(address)`, `antiSnipeEndsAt()`. The full contract is in `supportRun.js`'s header comment.
- **Wallets:** `{ bot: { name, address }, byName(name) → { name, address } }`.
- **Labels:** `organic`, `quiet_round_trip`, `dump_support_ladder`. **Ids:** `RT1`... (round trips), `A1`... (activations) and `E1`... (episodes).
- **Steps:** `quiet_buy`, `quiet_sell`, `ladder_buy_N`, or the organic role: `launch`, `pump`, `dump`, `follower`, `recovery`, `noise`.
- **End reasons:** `followed`, `recovered`, `stop_below`, `max_buys`, `budget`, `run_end`. **Activation reasons:** `quiet`, `low_volume`. **Stop sides:** `buy`, `sell`.
- **Key record kinds:** `swap`, `approve`, `event`, `failed`.
- **Scenario `expect`:** `{ labels?, endReasons?, episodes?, activateReasons?, stopSides?, stopWhileHolding? }`: what a run of the scenario must show (`checkKey`'s coverage checks).

## Task order

Tasks 1-10 are pure and tested by `npm test`. Tasks 11-14 are fork glue: their checks load the code and run the refusals that need no fork. Task 15 documents. Task 16 is the one run on a real local fork, by hand: `supportE2E.js`, once. Each task keeps `npm test` green.

## Tasks

### Task 1: Nothing ELYMM runs may load scripts/

**Files:**
- Create: `test/forkSimIsolation.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces: a guard test. Every later task keeps it green.

- [ ] **Step 1: Write the test**

```js
'use strict';
// scripts/fork-sim is test tooling for a local fork, and the support sim in it trades in patterns the
// live bot must never make (testnet-patterns plan, hard safety lines: its quiet round trips are never
// to be ported to ELYMM). So nothing ELYMM runs may load anything under scripts/: not src/, and not
// the entry points: agent.js, server.js, learner.js, ecosystem.config.js and scripts/check.js (DEPLOY.md
// runs `npm run check` on the server, with the real .env). The files are read as text: requiring
// agent.js or server.js would run them. Two rules, so a computed path is caught too:
//   - no module a file names (require, require.resolve, import, export ... from) resolves into scripts/;
//   - no file names the fork-sim, a support sim module, or createRequire, even in a comment (src/ has
//     no reason to name them).
// The scan's own probe lives in a temporary directory: nothing here ever writes into src/.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const ENTRIES = ['agent.js', 'server.js', 'learner.js', 'ecosystem.config.js', 'scripts/check.js'];
// The fork-sim by name (with or without its dash), a support sim module by name, and createRequire
// (a require that a scan for require( would not see).
const FORBIDDEN_NAMES = [/fork-?sim/i, /\bsupport(?:Logic|Scenario|Key|Run|Chain|Sim|Check|E2E)\b/, /\bcreateRequire\b/];

// Every module a source text names: require('x'), require.resolve('x'), import('x'), import ... from
// 'x', import 'x', export ... from 'x'. A template literal counts when it has no ${}, and so does a
// trailing comma: require('x',).
function specifiersOf(text) {
  const out = [];
  for (const re of [
    /\brequire(?:\.resolve)?\s*\(\s*(['"`])([^'"`$]+)\1\s*[,)]/g,
    /\bimport\s*\(\s*(['"`])([^'"`$]+)\1\s*[,)]/g,
    /\b(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?(['"])([^'"]+)\1/g,
  ]) for (const m of text.matchAll(re)) out.push(m[2]);
  return out;
}

// Whether `spec`, named in `file` of the tree at `root`, reaches scripts/: anything naming the
// fork-sim, or a path into scripts/.
function reachesScripts(root, file, spec) {
  if (/fork-?sim/i.test(spec)) return true;
  if (!spec.startsWith('.') && !path.isAbsolute(spec)) return false; // a package or a node: module
  const rel = path.relative(root, path.resolve(path.dirname(file), spec)).split(path.sep).join('/');
  return rel === 'scripts' || rel.startsWith('scripts/');
}

// What is wrong with one file's text: each module it loads from scripts/, and each forbidden name.
function findingsOf(root, file, text) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  return [
    ...specifiersOf(text).filter((s) => reachesScripts(root, file, s)).map((s) => `${rel}: loads ${s}`),
    ...FORBIDDEN_NAMES.filter((re) => re.test(text)).map((re) => `${rel}: names ${re.source}`),
  ];
}

// The source files under dir: .js, .cjs and .mjs, the tests left out.
function sourcesOf(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourcesOf(p);
    return /\.[cm]?js$/.test(e.name) && !/\.test\.[cm]?js$/.test(e.name) ? [p] : [];
  });
}

// The scan of a tree: root's src/ and the entry points given. → { files, bad }.
function badLoads(root, entries = ENTRIES) {
  const files = [...sourcesOf(path.join(root, 'src')), ...entries.map((f) => path.join(root, f))];
  return { files, bad: files.flatMap((file) => findingsOf(root, file, fs.readFileSync(file, 'utf8'))) };
}

test('the scanner catches every way of loading the fork-sim, literal or computed, and passes packages, src/ and a comment naming scripts/check.js', () => {
  const file = path.join(ROOT, 'src', 'x', 'probe.js');
  const literal = [
    "const a = require('../../scripts/fork-sim/supportLogic');",
    'const b = require("../../scripts/fork-sim/supportSim.js");',
    'const c = require(`../../scripts/check`);',
    "const d = require.resolve('../../scripts/fork-sim/traders');",
    "const e = await import('../../scripts/fork-sim/supportKey.js');",
    "import f from '../../scripts/fork-sim/supportChain.js';",
    "import '../../scripts/fork-sim/supportScenario.js';",
    "export { g } from '../../scripts/fork-sim/supportCheck.js';",
    "const h = require('fork-sim-anything');",
    "const i = require(\n  '../../scripts/fork-sim/supportRun',\n);",
  ];
  const hits = specifiersOf(literal.join('\n')).filter((s) => reachesScripts(ROOT, file, s));
  assert.deepEqual(hits.sort(), [
    '../../scripts/check', '../../scripts/fork-sim/supportChain.js', '../../scripts/fork-sim/supportCheck.js', '../../scripts/fork-sim/supportKey.js',
    '../../scripts/fork-sim/supportLogic', '../../scripts/fork-sim/supportRun', '../../scripts/fork-sim/supportScenario.js', '../../scripts/fork-sim/supportSim.js',
    '../../scripts/fork-sim/traders', 'fork-sim-anything',
  ]);
  // A computed path is no specifier, but it names the fork-sim, a support sim module or createRequire.
  const computed = [
    "require(path.join(__dirname, '..', '..', 'scripts', 'fork-sim', 'supportLogic'));",
    "const p = '../../scripts/fork-sim/supportLogic'; require(p);",
    "require(`../../scripts/${'fork-sim'}/supportLogic`);",
    "require('node:module').createRequire(__filename)(dir);",
    "require('../../scripts/fork-sim/supportLogic' /* c */);",
    "require('../../scripts/' + 'fork' + '-sim/' + 'supportLogic');",
  ];
  for (const t of [...literal, ...computed]) assert.ok(findingsOf(ROOT, file, t).length > 0, t);
  for (const t of [
    "const i = require('ethers');",
    "const j = require('../market/pool');",
    "const k = require('node:fs');",
    '// a comment that names scripts/check.js is not a require',
  ]) assert.deepEqual(findingsOf(ROOT, file, t), [], t);
});

test('nothing in src/ or the entry points (scripts/check.js among them) loads anything under scripts/, or names the fork-sim', () => {
  const { files, bad } = badLoads(ROOT);
  assert.ok(files.length > 50, `scanned ${files.length} files`);
  assert.ok(files.some((f) => f.endsWith(path.join('scripts', 'check.js'))), 'scripts/check.js is scanned');
  assert.deepEqual(bad, []);
});

test('the scan bites: a probe in a src/ of its own (a temporary directory, never the repo\'s) is named', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.writeFileSync(path.join(tmp, 'src', 'zzForkSimProbe.js'), "require('../scripts/fork-sim/config');\n");
    fs.writeFileSync(path.join(tmp, 'src', 'computed.js'), "require(require('path').join(__dirname, '..', 'scripts', 'fork-sim', 'config'));\n");
    fs.writeFileSync(path.join(tmp, 'src', 'fine.js'), "require('ethers');\n");
    assert.deepEqual(badLoads(tmp, []).bad.sort(), [
      'src/computed.js: names fork-?sim',
      'src/zzForkSimProbe.js: loads ../scripts/fork-sim/config',
      'src/zzForkSimProbe.js: names fork-?sim',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the deployment never names the fork-sim: ecosystem.config.js, deploy/ and every package script but the tests', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'ecosystem.config.js'), 'utf8'), /fork-?sim|scripts\//i);
  for (const f of fs.readdirSync(path.join(ROOT, 'deploy'))) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'deploy', f), 'utf8'), /fork-?sim/i, f);
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const [name, cmd] of Object.entries(scripts)) if (name !== 'test') assert.doesNotMatch(cmd, /fork-?sim/i, name);
});
```

- [ ] **Step 2: Run the test**

Run: `node --test --import ./test/helpers/noNetwork.js test/forkSimIsolation.test.js`
Expected: PASS, 4 tests. The second scans more than 50 files, `scripts/check.js` among them. The third shows the scan bites: it writes its probes to a temporary directory, never to the repo's `src/`. `git status` shows only the new test file.

- [ ] **Step 3: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 4: Commit**

```bash
git add test/forkSimIsolation.test.js
git commit -m "$(cat <<'EOF'
test(fork-sim): nothing ELYMM runs may load scripts/

The support sim makes trade patterns the live bot must never make. A static scan of src/ and the
entry points (agent.js, server.js, learner.js, ecosystem.config.js and scripts/check.js, which
the server runs with the real .env) fails if any of them loads scripts/. It also fails if any of
them names the fork-sim, a support sim module or createRequire, so a computed path is caught too.
The deployment and the package scripts must not name the fork-sim either. The scan's own probe
runs in a temporary directory, never in src/.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 2: The settings

**Files:**
- Create: `scripts/fork-sim/supportLogic.js`
- Create: `test/supportSimLogic.test.js`

**Interfaces:**
- Consumes: nothing.
- Produces, from `scripts/fork-sim/supportLogic.js`:
  - `SETTINGS`: `[envName, key, default, kind][]`.
  - `LABELS`: `{ quiet: 'quiet_round_trip', ladder: 'dump_support_ladder', organic: 'organic' }`.
  - `MINUTE`: 60.
  - `readSettings(env)` → frozen settings. It throws `"<NAME>: <why>"`.
  - `simEnvOf(env)` → the env's `SIM_*` entries.
  - `toWei(hype: number)` → bigint, to the micro-HYPE.

- [ ] **Step 1: Write the failing test**

Create `test/supportSimLogic.test.js`:

```js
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
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: FAIL: `Error: Cannot find module '../scripts/fork-sim/supportLogic'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/fork-sim/supportLogic.js`:

```js
'use strict';
// The support sim's decisions (README.md, "supportSim.js"), as pure functions: no network, no file,
// no clock. supportSim.js feeds them the swaps it sent and the head's time and price, and sends what
// they decide from the throwaway bot wallet, on the local fork only.
//
// TESTNET ONLY: test data for the owner's manipulation detector. ELYMM never loads this file
// (test/forkSimIsolation.test.js), and its quiet round trips are never to be ported to ELYMM.

const WEI_PER_MICRO = 10n ** 12n;
const MINUTE = 60;
const LABELS = Object.freeze({ quiet: 'quiet_round_trip', ladder: 'dump_support_ladder', organic: 'organic' });

// [environment name, key, default, kind]. kind: 'num' a number, 'int' a whole number, 'str' text.
const SETTINGS = Object.freeze([
  // Behaviour 1's switch: it activates after SIM_QUIET_MIN with no outside swap, or on a low-volume chart
  // (under SIM_LOW_VOLUME_HYPE of outside swaps in SIM_LOW_VOLUME_WINDOW_MIN, the last one at least
  // SIM_LOW_VOLUME_GAP_MIN ago); the first outside swap stops it.
  ['SIM_QUIET_MIN', 'quietMin', 10, 'num'],
  ['SIM_LOW_VOLUME_WINDOW_MIN', 'lowVolumeWindowMin', 30, 'num'],
  ['SIM_LOW_VOLUME_HYPE', 'lowVolumeHype', 0.5, 'num'],
  ['SIM_LOW_VOLUME_GAP_MIN', 'lowVolumeGapMin', 5, 'num'],
  ['SIM_QUIET_EVERY_MIN', 'quietEveryMin', 5, 'num'],
  ['SIM_QUIET_BUY_MIN_HYPE', 'quietBuyMinHype', 0.05, 'num'],
  ['SIM_QUIET_BUY_MAX_HYPE', 'quietBuyMaxHype', 0.2, 'num'],
  ['SIM_QUIET_HOLD_MIN_SEC', 'quietHoldMinSec', 60, 'int'],
  ['SIM_QUIET_HOLD_MAX_SEC', 'quietHoldMaxSec', 180, 'int'],
  // traders.js DUST_HYPE, ELYMM's OUTSIDE_SWAP_MIN_QUOTE: measured on the pool side.
  ['SIM_OUTSIDE_MIN_HYPE', 'outsideMinHype', 0.015, 'num'],
  ['SIM_DUMP_WINDOW_H', 'dumpWindowH', 24, 'num'],
  ['SIM_DUMP_TRIGGER_PCT', 'dumpTriggerPct', 35, 'num'],
  ['SIM_LADDER_FIRST_HYPE', 'ladderFirstHype', 0.1, 'num'],
  ['SIM_LADDER_STEP_HYPE', 'ladderStepHype', 0.1, 'num'],
  ['SIM_FOLLOW_WAIT_MIN', 'followWaitMin', 5, 'num'],
  ['SIM_LADDER_MAX_HYPE', 'ladderMaxHype', 2, 'num'],
  ['SIM_LADDER_MAX_BUYS', 'ladderMaxBuys', 10, 'int'],
  ['SIM_LADDER_STOP_BELOW_PCT', 'ladderStopBelowPct', 0, 'num'],
  ['SIM_SEED', 'seed', 'support-sim', 'str'],
]);
const NAMES = new Set(SETTINGS.map(([name]) => name));

// HYPE (a number, at most 6 decimals count) → wei.
const toWei = (hype) => BigInt(Math.round(hype * 1e6)) * WEI_PER_MICRO;

// The SIM_* variables of an environment, and nothing else.
const simEnvOf = (env = {}) => Object.fromEntries(Object.entries(env).filter(([k]) => k.startsWith('SIM_')));

// The settings from SIM_* values (strings or numbers; blank = the default). Refuses an unknown SIM_*
// name and any value out of its range, naming the setting. → a frozen object keyed as SETTINGS says.
function readSettings(env = {}) {
  for (const name of Object.keys(env)) if (name.startsWith('SIM_') && !NAMES.has(name)) throw new Error(`${name}: not a support sim setting`);
  const s = {};
  for (const [name, key, def, kind] of SETTINGS) {
    const raw = env[name] === undefined || env[name] === null ? '' : String(env[name]).trim();
    if (raw === '') { s[key] = def; continue; }
    if (kind === 'str') { s[key] = raw; continue; }
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${name}: not a number: "${raw}"`);
    if (kind === 'int' && !Number.isInteger(n)) throw new Error(`${name}: must be a whole number, got ${raw}`);
    s[key] = n;
  }
  const need = (ok, name, why) => { if (!ok) throw new Error(`${name}: ${why}`); };
  need(s.quietMin > 0, 'SIM_QUIET_MIN', `must be above 0, got ${s.quietMin}`);
  need(s.lowVolumeWindowMin > 0, 'SIM_LOW_VOLUME_WINDOW_MIN', `must be above 0, got ${s.lowVolumeWindowMin}`);
  need(s.lowVolumeHype > 0, 'SIM_LOW_VOLUME_HYPE', `must be above 0, got ${s.lowVolumeHype}`);
  // Under SIM_QUIET_MIN: at SIM_QUIET_MIN the quiet rule activates the bot anyway.
  need(s.lowVolumeGapMin >= 0 && s.lowVolumeGapMin < s.quietMin, 'SIM_LOW_VOLUME_GAP_MIN', `must be 0 or more and under SIM_QUIET_MIN (${s.quietMin}), got ${s.lowVolumeGapMin}`);
  need(s.quietEveryMin > 0, 'SIM_QUIET_EVERY_MIN', `must be above 0, got ${s.quietEveryMin}`);
  need(s.quietBuyMinHype >= 0.000001, 'SIM_QUIET_BUY_MIN_HYPE', `must be at least 0.000001, got ${s.quietBuyMinHype}`);
  need(s.quietBuyMaxHype >= s.quietBuyMinHype, 'SIM_QUIET_BUY_MAX_HYPE', `must be at least SIM_QUIET_BUY_MIN_HYPE (${s.quietBuyMinHype}), got ${s.quietBuyMaxHype}`);
  need(s.quietHoldMinSec >= 1, 'SIM_QUIET_HOLD_MIN_SEC', `must be at least 1, got ${s.quietHoldMinSec}`);
  need(s.quietHoldMaxSec >= s.quietHoldMinSec, 'SIM_QUIET_HOLD_MAX_SEC', `must be at least SIM_QUIET_HOLD_MIN_SEC (${s.quietHoldMinSec}), got ${s.quietHoldMaxSec}`);
  need(s.outsideMinHype >= 0, 'SIM_OUTSIDE_MIN_HYPE', `must be 0 or more, got ${s.outsideMinHype}`);
  need(s.dumpWindowH > 0, 'SIM_DUMP_WINDOW_H', `must be above 0, got ${s.dumpWindowH}`);
  need(s.dumpTriggerPct > 0 && s.dumpTriggerPct < 100, 'SIM_DUMP_TRIGGER_PCT', `must be above 0 and below 100, got ${s.dumpTriggerPct}`);
  need(s.ladderFirstHype >= 0.000001, 'SIM_LADDER_FIRST_HYPE', `must be at least 0.000001, got ${s.ladderFirstHype}`);
  need(s.ladderStepHype >= 0.000001, 'SIM_LADDER_STEP_HYPE', `must be at least 0.000001, got ${s.ladderStepHype}`);
  need(s.followWaitMin > 0, 'SIM_FOLLOW_WAIT_MIN', `must be above 0, got ${s.followWaitMin}`);
  need(s.ladderMaxHype >= s.ladderFirstHype, 'SIM_LADDER_MAX_HYPE', `must be at least SIM_LADDER_FIRST_HYPE (${s.ladderFirstHype}), got ${s.ladderMaxHype}`);
  need(s.ladderMaxBuys >= 1, 'SIM_LADDER_MAX_BUYS', `must be at least 1, got ${s.ladderMaxBuys}`);
  need(s.ladderStopBelowPct === 0 || (s.ladderStopBelowPct > s.dumpTriggerPct && s.ladderStopBelowPct < 100), 'SIM_LADDER_STOP_BELOW_PCT',
    `must be 0 (off), or above SIM_DUMP_TRIGGER_PCT (${s.dumpTriggerPct}) and below 100, got ${s.ladderStopBelowPct}`);
  return Object.freeze(s);
}

module.exports = { SETTINGS, LABELS, MINUTE, readSettings, simEnvOf, toWei };
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: PASS, 6 tests.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportLogic.js test/supportSimLogic.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): the support sim's settings, every number with the owner's default

Every number in the two patterns is a SIM_* setting. A value out of its range, or a SIM_ name the
sim does not know, stops the run and names the setting. The module is pure: a test checks in a
child process that loading it loads nothing but an allowed list (config.js, ELYMM's seeded random,
packages).

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 3: The rolling 24 h high

**Files:**
- Modify: `scripts/fork-sim/supportLogic.js` (append a section; replace `module.exports`)
- Modify: `test/supportSimLogic.test.js` (append a section)

**Interfaces:**
- Consumes: `MINUTE` (Task 2).
- Produces:
  - `minuteCloses(points, fromMinute, toMinute)` → `[{ minute, close }]`. `points` is `[{ time, price }]` in chain order.
  - `rollingHigh(points, now, windowSec)` → `{ high, minute, minuteTime } | null`.

- [ ] **Step 1: Write the failing tests**

Append to `test/supportSimLogic.test.js`:

```js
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
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: FAIL in the five new tests: `TypeError: L.minuteCloses is not a function` (and `L.rollingHigh`).

- [ ] **Step 3: Write the implementation**

Append to `scripts/fork-sim/supportLogic.js`, above `module.exports`:

```js
// ---- The rolling high (Task 3) ----

// The close of each minute from `fromMinute` to `toMinute` (minute = floor(time / 60)): the price after
// the last swap before the minute's end. A minute with no swap carries the close before it; a minute
// before the first swap has none. points: [{ time, price }], in chain order. → [{ minute, close }].
function minuteCloses(points, fromMinute, toMinute) {
  const out = [];
  let i = 0;
  let close = null;
  for (let m = fromMinute; m <= toMinute; m += 1) {
    const end = (m + 1) * MINUTE;
    while (i < points.length && points[i].time < end) { close = points[i].price; i += 1; }
    if (close !== null) out.push({ minute: m, close });
  }
  return out;
}

// The highest 1-minute close of the last `windowSec` at chain time `now`, rolling: the minutes from
// floor((now - windowSec) / 60) + 1 to floor(now / 60), that is the minutes that began less than
// windowSec before now (the last 1440 closes at 24 h). The minute now runs in is included: its close so
// far is the current price. A minute leaves the window windowSec after it began. Swaps after `now`
// are not seen. → { high, minute, minuteTime } or null.
function rollingHigh(points, now, windowSec) {
  const seen = points.filter((p) => p.time <= now);
  let best = null;
  for (const c of minuteCloses(seen, Math.floor((now - windowSec) / MINUTE) + 1, Math.floor(now / MINUTE))) {
    if (best === null || c.close > best.close) best = c;
  }
  return best && { high: best.close, minute: best.minute, minuteTime: best.minute * MINUTE };
}
```

Replace the `module.exports` line with:

```js
module.exports = { SETTINGS, LABELS, MINUTE, readSettings, simEnvOf, toWei, minuteCloses, rollingHigh };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: PASS, 11 tests.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportLogic.js test/supportSimLogic.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): the rolling 24 h high, from 1-minute closes carried forward

H24 is the highest minute close of the window: the last 1440 closes at 24 h, the minute the head
is in included with its close so far. A minute leaves the window 24 h after it began. A minute with
no swap keeps the close before it, so a close from before the window still counts. The tests pin
the carry-in, the window's edge to the second, and the same-minute pump and dump.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 4: Outside swaps, the bot's switch and quiet round trips

**Files:**
- Modify: `scripts/fork-sim/supportLogic.js` (one `require` at the top; append a section; replace `module.exports`)
- Modify: `test/supportSimLogic.test.js` (append a section)

**Interfaces:**
- Consumes: `readSettings`, `rollingHigh`, `LABELS`, `MINUTE`; `seededRandom(seed)` from `src/learn/random.js` (pure; ELYMM's own).
- Produces:
  - `isOutsideSwap(swap, { bots, outsideMinHype })` → boolean: a buy or a sell.
  - `isOutsideBuy(swap, { bots, outsideMinHype })` → boolean: an outside swap that buys.
  - `quietSince(state, swaps, settings)` → `{ since, lastOutsideSwap }`.
  - `outsideVolume(state, swaps, now, settings)` → number, pool-side HYPE.
  - `drawRoundTrip(seed, id, settings)` → `{ buyWei, holdSec }`.
  - `newState({ startAt, bots })` → state, STOPPED (`active: null`).
  - `decide(state, ctx)` → `{ state, events, action }`, the events `quiet_activate` and `quiet_stop` (shapes in "Shared shapes"). Task 5 replaces it.
  - `recordFill(state, action, fill)` → state. Task 5 replaces it.
  - `nextEventAt(state, { swaps, settings })` → whole seconds or `null`. Task 5 replaces it.
  - `closeRun(state, ctx)` → `{ state, events }`. Task 5 replaces it.
  - Internal, kept by Task 5: `activeStep(state, view, ctx)` → `{ state, events }` (the switch), `roundTripStep(state, view, ctx)` → `{ state, events, action }`, `activationDueAt(state, swaps, settings)`, `roundTripStartAt(active, settings)`, `viewOf(ctx)`.

- [ ] **Step 1: Write the failing tests**

Append to `test/supportSimLogic.test.js`:

```js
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
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: the 11 earlier tests pass and the eight new ones FAIL: `TypeError: L.isOutsideSwap is not a function` (and `L.newState`, which the clock, volume and switch tests call first, and `L.drawRoundTrip`).

- [ ] **Step 3: Write the implementation**

In `scripts/fork-sim/supportLogic.js`, add this line right after the header comment (above `const WEI_PER_MICRO`):

```js
const { seededRandom } = require('../../src/learn/random');
```

Append above `module.exports`:

```js
// ---- Outside swaps, the bot's switch and quiet round trips (Task 4) ----

// An outside swap: a buy or a sell by a wallet that is not a sim bot wallet, of at least
// SIM_OUTSIDE_MIN_HYPE on the pool side (the HYPE the pool's Swap moved, after the fee; ELYMM's dust
// rule is measured there). The owner and fee wallets count: the sim's rule is "not a bot wallet".
function isOutsideSwap(swap, { bots, outsideMinHype }) {
  return !bots.includes(String(swap.trader).toLowerCase()) && swap.poolQuoteHype >= outsideMinHype;
}

// An outside buy: an outside swap that buys. Only an outside buy follows a ladder buy (Task 5).
function isOutsideBuy(swap, o) {
  return swap.side === 'buy' && isOutsideSwap(swap, o);
}

const outsideOf = (state, settings) => (w) => isOutsideSwap(w, { bots: state.bots, outsideMinHype: settings.outsideMinHype });

// The quiet clock: the chain time of the last outside swap, a buy or a sell, even one from before the
// sim's start (the launch's first buy is one); with no outside swap yet, the sim's start.
function quietSince(state, swaps, settings) {
  const outside = outsideOf(state, settings);
  let last = null;
  for (const w of swaps) if (outside(w) && (last === null || w.block > last.block)) last = w;
  return { since: last ? last.time : state.startAt, lastOutsideSwap: last };
}

// The outside volume at chain time `now`: the pool-side HYPE of the outside swaps, buys and sells, of the
// last SIM_LOW_VOLUME_WINDOW_MIN (now - window < time <= now: a swap leaves the window that long after it).
function outsideVolume(state, swaps, now, settings) {
  const from = now - settings.lowVolumeWindowMin * MINUTE;
  const outside = outsideOf(state, settings);
  let sum = 0;
  for (const w of swaps) if (w.time > from && w.time <= now && outside(w)) sum += w.poolQuoteHype;
  return sum;
}

// A round trip's size and hold, drawn from SIM_SEED and its id alone: the same seed draws the same.
// → { buyWei, holdSec }: the size in micro-HYPE steps, the hold in whole seconds, both bounds included.
function drawRoundTrip(seed, id, settings) {
  const rand = seededRandom(`${seed}:${id}`);
  const lo = Math.round(settings.quietBuyMinHype * 1e6);
  const hi = Math.round(settings.quietBuyMaxHype * 1e6);
  const micro = lo + Math.floor(rand() * (hi - lo + 1));
  const holdSec = settings.quietHoldMinSec + Math.floor(rand() * (settings.quietHoldMaxSec - settings.quietHoldMinSec + 1));
  return { buyWei: BigInt(micro) * WEI_PER_MICRO, holdSec };
}

// The sim's state at its start, behaviour 1 STOPPED (active: null). startAt: the chain time it may
// first act (after the anti-snipe window).
function newState({ startAt, bots }) {
  return {
    startAt, bots: bots.map((a) => String(a).toLowerCase()), armed: true, closing: false,
    episode: null, episodeCount: 0, roundTrip: null, roundTripCount: 0, active: null, activationCount: 0,
  };
}

// What the bot sees at a decision: the time, block and price, the rolling high, the swap whose close
// made it (h24Tx: the last swap up to the end of the high's minute; the bot's own swaps count), and
// how far below the high the price is.
function viewOf({ now, block, price, swaps, settings }) {
  const hi = rollingHigh(swaps, now, settings.dumpWindowH * 3600);
  let source = null;
  if (hi) for (const w of swaps) if (w.time < (hi.minute + 1) * MINUTE && w.time <= now) source = w;
  return {
    now, block, price,
    h24: hi ? hi.high : null,
    h24MinuteTime: hi ? hi.minuteTime : null,
    h24Tx: source ? source.tx : null,
    triggerLevel: hi ? hi.high * (1 - settings.dumpTriggerPct / 100) : null,
    drawdownPct: hi ? (1 - price / hi.high) * 100 : 0,
  };
}

// Whether the stopped bot activates at `now`, and the values that decide it. 'quiet': SIM_QUIET_MIN
// since the quiet clock started. Else 'low_volume': SIM_LOW_VOLUME_GAP_MIN since then, and under
// SIM_LOW_VOLUME_HYPE of outside volume. Else null. Both: 'quiet'.
function activationCheck(state, swaps, now, settings) {
  const q = quietSince(state, swaps, settings);
  const quietSec = now - q.since;
  const volume = outsideVolume(state, swaps, now, settings);
  let reason = null;
  if (quietSec >= settings.quietMin * MINUTE) reason = 'quiet';
  else if (quietSec >= settings.lowVolumeGapMin * MINUTE && volume < settings.lowVolumeHype) reason = 'low_volume';
  return {
    reason, quietSince: q.since, quietForMin: quietSec / MINUTE, lastOutsideSwapTx: q.lastOutsideSwap ? q.lastOutsideSwap.tx : null,
    outsideVolumeHype: volume, quietMinSetting: settings.quietMin, lowVolumeWindowMin: settings.lowVolumeWindowMin,
    lowVolumeHype: settings.lowVolumeHype, lowVolumeGapMin: settings.lowVolumeGapMin, outsideMinHype: settings.outsideMinHype,
  };
}

// The first chain time the stopped bot may activate, from the swaps so far: the quiet time, or before it
// the first time from the gap's end that the volume is under the bar. With no new swap the volume only
// falls, one step as each swap leaves the window, so those times are the only ones to try.
function activationDueAt(state, swaps, settings) {
  const { since } = quietSince(state, swaps, settings);
  const quietAt = since + settings.quietMin * MINUTE;
  const gapAt = since + settings.lowVolumeGapMin * MINUTE;
  const leaves = swaps.filter(outsideOf(state, settings)).map((w) => w.time + settings.lowVolumeWindowMin * MINUTE).filter((t) => t > gapAt);
  for (const t of [gapAt, ...leaves.sort((a, b) => a - b)]) {
    if (t >= quietAt) break;
    if (outsideVolume(state, swaps, t, settings) < settings.lowVolumeHype) return t;
  }
  return quietAt;
}

// Behaviour 1's switch. STOPPED, the bot activates when activationCheck says so (never once the run is
// closing). ACTIVE, the first outside swap in a block after the activation's stops it, a buy or a sell;
// the round trip holding then still sells (roundTripStep). Each activation and each stop is an event
// with the values that decided it.
function activeStep(state, view, { swaps, settings }) {
  let s = state;
  const events = [];
  if (s.active) {
    const a = s.active;
    const outside = outsideOf(s, settings);
    const stop = swaps.find((w) => w.block > a.block && w.time <= view.now && outside(w)) || null;
    if (stop) {
      events.push({
        event: 'quiet_stop', label: LABELS.quiet, id: a.id, ...view, activatedAt: a.at, activateReason: a.reason,
        stoppedBy: { tx: stop.tx, wallet: stop.wallet === undefined ? null : stop.wallet, address: String(stop.trader).toLowerCase(), side: stop.side, hype: stop.poolQuoteHype, block: stop.block, time: stop.time },
        holding: s.roundTrip ? s.roundTrip.id : null,
      });
      s = { ...s, active: null };
    }
  }
  if (!s.active && !s.closing) {
    const c = activationCheck(s, swaps, view.now, settings);
    if (c.reason) {
      const n = s.activationCount + 1;
      s = { ...s, activationCount: n, active: { id: `A${n}`, at: view.now, block: view.block, reason: c.reason, lastRoundTripAt: null } };
      events.push({ event: 'quiet_activate', label: LABELS.quiet, id: `A${n}`, ...view, ...c });
    }
  }
  return { state: s, events };
}

// While active, a round trip starts at the activation, and the next SIM_QUIET_EVERY_MIN after the last
// one's buy in the same activation.
const roundTripStartAt = (active, settings) => (active.lastRoundTripAt === null ? active.at : active.lastRoundTripAt + settings.quietEveryMin * MINUTE);

// Behaviour 1's round trips: while the bot is active, buy a drawn size, hold a drawn time, sell exactly
// that. A round trip whose buy filled sells at its hold's end even when the bot stopped meanwhile. No
// round trip starts while a ladder episode is open or the run is closing, and a sell due during an
// episode waits for its end.
function roundTripStep(s, view, { swaps, settings }) {
  const none = (state) => ({ state, events: [], action: null });
  if (s.roundTrip) {
    const rt = s.roundTrip;
    if (view.now < rt.sellDueAt) return none(s);
    if (s.episode) return none(rt.deferredBy ? s : { ...s, roundTrip: { ...rt, deferredBy: s.episode.id } });
    return { state: s, events: [], action: {
      label: LABELS.quiet, id: rt.id, step: 'quiet_sell', side: 'sell', tokensRaw: rt.tokensRaw,
      trigger: {
        ...view, activationId: rt.activationId, afterStop: !s.active || s.active.id !== rt.activationId,
        buyTx: rt.buyTx, holdSec: rt.holdSec, heldSec: view.now - rt.boughtAt, deferredBy: rt.deferredBy,
      },
    } };
  }
  if (!s.active || s.episode || s.closing) return none(s);
  if (view.now < roundTripStartAt(s.active, settings)) return none(s);
  const id = `RT${s.roundTripCount + 1}`;
  const draw = drawRoundTrip(settings.seed, id, settings);
  const q = quietSince(s, swaps, settings);
  return { state: s, events: [], action: {
    label: LABELS.quiet, id, step: 'quiet_buy', side: 'buy', hypeWei: draw.buyWei, holdSec: draw.holdSec,
    // activationId: the active span it belongs to; quietForMin: how long since the last outside swap.
    trigger: {
      ...view, activationId: s.active.id, activateReason: s.active.reason, activatedAt: s.active.at,
      quietSince: q.since, quietForMin: (view.now - q.since) / MINUTE, lastOutsideSwapTx: q.lastOutsideSwap ? q.lastOutsideSwap.tx : null,
      everyMin: settings.quietEveryMin, holdSec: draw.holdSec,
    },
  } };
}

// One decision at chain time `now` (the head block's timestamp), with the head's `block` and pool
// `price` (HYPE per token), over every swap so far (`swaps`: { block, time, price, trader, wallet, side,
// poolQuoteHype, tx } in chain order, the bot's own included), under `settings`.
// → { state, events, action }: at most one action ({ label, id, step, side, hypeWei | tokensRaw, trigger });
// the runner sends it, hands the fill to recordFill, and asks again.
function decide(state, ctx) {
  if (ctx.now < state.startAt) return { state, events: [], action: null };
  const view = viewOf(ctx);
  const sw = activeStep(state, view, ctx);
  const rt = roundTripStep(sw.state, view, ctx);
  return { state: rt.state, events: [...sw.events, ...rt.events], action: rt.action };
}

// The state after the runner sent `action`. fill: { tx, block, time, hypeRaw, tokensRaw } (raw amounts).
function recordFill(state, action, fill) {
  if (action.step === 'quiet_buy') {
    const a = state.active;
    if (!a || a.id !== action.trigger.activationId) throw new Error(`recordFill: round trip ${action.id} belongs to ${action.trigger.activationId}, which is not active`);
    return {
      ...state, roundTripCount: state.roundTripCount + 1, active: { ...a, lastRoundTripAt: fill.time },
      roundTrip: { id: action.id, activationId: a.id, buyTx: fill.tx, boughtAt: fill.time, holdSec: action.holdSec, sellDueAt: fill.time + action.holdSec, tokensRaw: BigInt(fill.tokensRaw), deferredBy: null },
    };
  }
  if (action.step === 'quiet_sell') {
    if (!state.roundTrip || state.roundTrip.id !== action.id) throw new Error(`recordFill: round trip ${action.id} is not open`);
    return { ...state, roundTrip: null };
  }
  throw new Error(`recordFill: unknown step ${action.step}`);
}

// The chain time of the bot's next own event (a sell due, an activation, a round trip due), whole
// seconds, never before startAt; null: nothing is scheduled. Swaps can stop the bot or open an episode
// at any time: the runner decides again after every scenario step.
function nextEventAt(state, { swaps, settings }) {
  const s = state;
  const times = [];
  if (s.roundTrip && !s.episode) times.push(s.roundTrip.sellDueAt);
  if (!s.active && !s.closing) times.push(activationDueAt(s, swaps, settings));
  if (s.active && !s.roundTrip && !s.episode && !s.closing) times.push(roundTripStartAt(s.active, settings));
  if (!times.length) return null;
  return Math.ceil(Math.max(s.startAt, Math.min(...times)));
}

// The run's end: nothing new starts (no activation, no round trip); an open round trip still sells at
// its time.
function closeRun(state) {
  return { state: { ...state, closing: true }, events: [] };
}
```

Replace `module.exports` with:

```js
module.exports = {
  SETTINGS, LABELS, MINUTE, readSettings, simEnvOf, toWei, minuteCloses, rollingHigh,
  isOutsideSwap, isOutsideBuy, quietSince, outsideVolume, drawRoundTrip, newState, decide, recordFill, nextEventAt, closeRun,
};
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: PASS, 19 tests.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportLogic.js test/supportSimLogic.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): behaviour 1's switch: activate on a quiet or low-volume chart, stop on volume

An outside swap is a buy or a sell by any wallet but the bot's, of at least SIM_OUTSIDE_MIN_HYPE on
the pool side. The bot starts stopped. It activates SIM_QUIET_MIN after the last outside swap
('quiet'), or once the outside volume of the last SIM_LOW_VOLUME_WINDOW_MIN is under
SIM_LOW_VOLUME_HYPE and the last outside swap is SIM_LOW_VOLUME_GAP_MIN old ('low_volume'). While
active it buys a drawn size, holds a drawn time and sells exactly what the buy got, again every
SIM_QUIET_EVERY_MIN. The first outside swap stops it; a round trip already holding still sells. Each
activation and stop is an event with the values that decided it. Draws come from SIM_SEED and the
round trip's id alone: the same seed draws the same.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 5: The dump-support ladder

**Files:**
- Modify: `scripts/fork-sim/supportLogic.js` (insert the ladder section after `roundTripStep`; replace `decide`, `recordFill`, `nextEventAt` and `closeRun`)
- Modify: `test/supportSimLogic.test.js` (append a section)

**Interfaces:**
- Consumes: everything from Tasks 2-4.
- Produces: the same exports, now with the ladder.
  - `decide` runs behaviour 1's switch first (`activeStep`: it still activates and stops while an episode is open), then the ladder. Round trips run only when the ladder has nothing to do.
  - `recordFill` takes a `dump_support_ladder` action.
  - `nextEventAt` includes the next ladder buy.
  - `closeRun` ends an open episode as `run_end`.
  - The events (`episode_open`, `episode_end`) have the shape given in "Shared shapes". In one decision the switch's events come before the ladder's.

- [ ] **Step 1: Write the failing tests**

Append to `test/supportSimLogic.test.js`:

```js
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

test('a dump during a round trip\'s hold stops the bot and opens an episode; the sell, due during the episode, waits for its end, then goes at once, saying why it waited', () => {
  const swaps = [sw(60, 1), sw(120, 3, { hype: 10 })];
  const quiet = L.decide(L.newState({ startAt: 0, bots: [BOT] }), ctx(720, 3, swaps));
  const buy = quiet.action;
  assert.deepEqual([quiet.events[0].reason, buy.step], ['quiet', 'quiet_buy']);
  let st = L.recordFill(quiet.state, buy, fill(721, { hypeRaw: buy.hypeWei, tokensRaw: 99n }));
  swaps.push(sw(721, 3.01, { trader: BOT, hype: 0.1 }), sw(780, 1.8, { side: 'sell', hype: 10 }));
  const open = L.decide(st, ctx(781, 1.8, swaps));
  // The dump is an outside swap: the switch's stop comes first, during RT1's hold, then E1 opens.
  assert.deepEqual(open.events.map((e) => [e.event, e.id]), [['quiet_stop', 'A1'], ['episode_open', 'E1']]);
  assert.equal(open.events[0].holding, 'RT1');
  assert.equal(open.action.step, 'ladder_buy_1');
  st = ladderFill(open, swaps, 782, 1.806);
  const held = L.decide(st, ctx(Math.max(721 + buy.holdSec, 783), 1.806, swaps));
  assert.deepEqual([held.action, held.state.roundTrip.deferredBy], [null, 'E1']);
  assert.equal(L.nextEventAt(held.state, { swaps, settings: S }), 782 + 300);
  swaps.push(sw(1000, 1.85, { hype: 0.5 }));
  const ended = L.decide(held.state, ctx(1001, 1.85, swaps));
  assert.equal(ended.events[0].reason, 'followed');
  assert.deepEqual(
    { step: ended.action.step, id: ended.action.id, tokensRaw: ended.action.tokensRaw, deferredBy: ended.action.trigger.deferredBy, afterStop: ended.action.trigger.afterStop },
    { step: 'quiet_sell', id: 'RT1', tokensRaw: 99n, deferredBy: 'E1', afterStop: true },
  );
});

test('the run\'s end closes an open episode \'run_end\', and nothing opens after it', () => {
  const { r, swaps } = openAt(1.8);
  const st = ladderFill(r, swaps, 302, 1.8);
  const c = L.closeRun(st, ctx(400, 1.8, swaps));
  assert.deepEqual({ event: c.events[0].event, reason: c.events[0].reason, buys: c.events[0].buys }, { event: 'episode_end', reason: 'run_end', buys: 1 });
  assert.equal(c.state.episode, null);
  swaps.push(sw(500, 2.5, { hype: 5 }), sw(600, 1.5, { side: 'sell', hype: 8 }));
  assert.deepEqual(Object.values(L.decide(c.state, ctx(601, 1.5, swaps))).slice(1), [[], null]);
  assert.equal(L.nextEventAt(c.state, { swaps, settings: S }), null);
  assert.throws(() => L.recordFill(c.state, r.action, fill(700)), /^Error: recordFill: ladder episode E1 is not open$/);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: the 19 earlier tests pass and the 12 new ones FAIL. Task 4's `decide` has no ladder, so eight fail with `TypeError: Cannot read properties of null (reading 'hypeWei')` (no ladder action). The opening test and the stop gate's bounce fail with `Cannot read properties of undefined (reading 'event')`, and the window test with `(reading 'h24')` (no ladder event). The hold test fails with an `AssertionError`: its events are the switch's `quiet_stop` alone, with no `episode_open`.

- [ ] **Step 3: Write the implementation**

In `scripts/fork-sim/supportLogic.js`, add this line right after the `seededRandom` line at the top:

```js
const { formatEther } = require('ethers');
```

Then insert this section right after `roundTripStep` (before `// One decision at chain time`):

```js
// ---- The dump-support ladder (Task 5) ----

// The next ladder buy is due at the opening, then SIM_FOLLOW_WAIT_MIN after the last one; it is
// SIM_LADDER_FIRST_HYPE, then SIM_LADDER_STEP_HYPE.
const ladderDueAt = (ep, settings) => (ep.buys === 0 ? ep.openedAt : ep.lastBuyAt + settings.followWaitMin * MINUTE);
const ladderNextWei = (ep, settings) => toWei(ep.buys === 0 ? settings.ladderFirstHype : settings.ladderStepHype);
// The deepest-drop stop: on (above 0), and the price that far below H24 or further.
const pastStop = (view, settings) => settings.ladderStopBelowPct > 0 && view.drawdownPct >= settings.ladderStopBelowPct;

function endEpisode(s, view, reason, follower = null) {
  const ep = s.episode;
  const event = { event: 'episode_end', label: LABELS.ladder, id: ep.id, reason, ...view, openedAt: ep.openedAt, buys: ep.buys, spentWei: ep.spentWei, followerTx: follower ? follower.tx : null };
  return { state: { ...s, episode: null, armed: view.triggerLevel !== null && view.price > view.triggerLevel }, event };
}

// Behaviour 2: when the price is SIM_DUMP_TRIGGER_PCT or more below the rolling high (H24), buy a
// little, and again every SIM_FOLLOW_WAIT_MIN while no outside buyer follows. An open episode ends, the
// first of these: an outside buy after its opening ('followed'); the price back above the trigger level
// ('recovered'); the deepest-drop stop ('stop_below', off by default); SIM_LADDER_MAX_BUYS made
// ('max_buys'); the next full buy past SIM_LADDER_MAX_HYPE ('budget'). The caps end it on the decision
// right after the buy that reaches them. One episode at a time; after an end, a new one needs the price
// back above the trigger level first. The ladder never buys at or past the stop: a price that far below
// H24 opens nothing, and the ladder stays armed for a bounce back into the band.
function ladderStep(state, view, { swaps, settings }) {
  let s = state;
  const events = [];
  if (s.episode) {
    const ep = s.episode;
    const follower = swaps.find((w) => w.block > ep.openBlock && isOutsideBuy(w, { bots: s.bots, outsideMinHype: settings.outsideMinHype })) || null;
    let reason = null;
    if (follower) reason = 'followed';
    else if (view.price > view.triggerLevel) reason = 'recovered';
    else if (pastStop(view, settings)) reason = 'stop_below';
    else if (ep.buys >= settings.ladderMaxBuys) reason = 'max_buys';
    else if (ep.spentWei + ladderNextWei(ep, settings) > toWei(settings.ladderMaxHype)) reason = 'budget';
    if (reason) {
      const end = endEpisode(s, view, reason, follower);
      s = end.state;
      events.push(end.event);
    }
  }
  if (!s.episode && !s.armed && view.triggerLevel !== null && view.price > view.triggerLevel) s = { ...s, armed: true };
  if (!s.episode && !s.closing && s.armed && view.triggerLevel !== null && view.price <= view.triggerLevel && !pastStop(view, settings)) {
    const n = s.episodeCount + 1;
    const ep = {
      id: `E${n}`, openedAt: view.now, openBlock: view.block, h24: view.h24, h24MinuteTime: view.h24MinuteTime, triggerLevel: view.triggerLevel,
      drawdownPctAtOpen: view.drawdownPct, buys: 0, spentWei: 0n, lastBuyAt: null,
    };
    s = { ...s, episode: ep, episodeCount: n, armed: false };
    events.push({ event: 'episode_open', label: LABELS.ladder, id: ep.id, ...view });
  }
  if (s.episode && view.now >= ladderDueAt(s.episode, settings)) {
    const ep = s.episode;
    return { state: s, events, action: {
      label: LABELS.ladder, id: ep.id, step: `ladder_buy_${ep.buys + 1}`, side: 'buy', hypeWei: ladderNextWei(ep, settings),
      trigger: {
        ...view, h24AtOpen: ep.h24, buyN: ep.buys + 1, spentHypeBefore: formatEther(ep.spentWei), followWaitMin: settings.followWaitMin,
        waitedSec: ep.lastBuyAt === null ? 0 : view.now - ep.lastBuyAt, stopBelowPct: settings.ladderStopBelowPct,
      },
    } };
  }
  return { state: s, events, action: null };
}
```

Then replace everything from `// One decision at chain time` down to the line above `module.exports` (Task 4's `decide`, `recordFill`, `nextEventAt` and `closeRun`) with:

```js
// One decision at chain time `now` (the head block's timestamp), with the head's `block` and pool
// `price` (HYPE per token), over every swap so far (`swaps`: { block, time, price, trader, wallet, side,
// poolQuoteHype, tx } in chain order, the bot's own included), under `settings`. Behaviour 1's switch
// goes first (it activates and stops while an episode is open too), then the ladder, then the round
// trips. → { state, events, action }: at most one action ({ label, id, step, side, hypeWei | tokensRaw,
// trigger }); the runner sends it, hands the fill to recordFill, and asks again.
function decide(state, ctx) {
  if (ctx.now < state.startAt) return { state, events: [], action: null };
  const view = viewOf(ctx);
  const sw = activeStep(state, view, ctx);
  const ladder = ladderStep(sw.state, view, ctx);
  if (ladder.action) return { state: ladder.state, events: [...sw.events, ...ladder.events], action: ladder.action };
  const rt = roundTripStep(ladder.state, view, ctx);
  return { state: rt.state, events: [...sw.events, ...ladder.events, ...rt.events], action: rt.action };
}

// The state after the runner sent `action`. fill: { tx, block, time, hypeRaw, tokensRaw } (raw amounts).
function recordFill(state, action, fill) {
  if (action.label === LABELS.ladder) {
    const ep = state.episode;
    if (!ep || ep.id !== action.id) throw new Error(`recordFill: ladder episode ${action.id} is not open`);
    return { ...state, episode: { ...ep, buys: ep.buys + 1, spentWei: ep.spentWei + BigInt(fill.hypeRaw), lastBuyAt: fill.time } };
  }
  if (action.step === 'quiet_buy') {
    const a = state.active;
    if (!a || a.id !== action.trigger.activationId) throw new Error(`recordFill: round trip ${action.id} belongs to ${action.trigger.activationId}, which is not active`);
    return {
      ...state, roundTripCount: state.roundTripCount + 1, active: { ...a, lastRoundTripAt: fill.time },
      roundTrip: { id: action.id, activationId: a.id, buyTx: fill.tx, boughtAt: fill.time, holdSec: action.holdSec, sellDueAt: fill.time + action.holdSec, tokensRaw: BigInt(fill.tokensRaw), deferredBy: null },
    };
  }
  if (action.step === 'quiet_sell') {
    if (!state.roundTrip || state.roundTrip.id !== action.id) throw new Error(`recordFill: round trip ${action.id} is not open`);
    return { ...state, roundTrip: null };
  }
  throw new Error(`recordFill: unknown step ${action.step}`);
}

// The chain time of the bot's next own event (a sell due, an activation, a round trip due, a ladder buy
// due), whole seconds, never before startAt; null: nothing is scheduled. Swaps can stop the bot or open
// an episode at any time: the runner decides again after every scenario step.
function nextEventAt(state, { swaps, settings }) {
  const s = state;
  const times = [];
  if (s.episode) times.push(ladderDueAt(s.episode, settings));
  if (s.roundTrip && !s.episode) times.push(s.roundTrip.sellDueAt);
  if (!s.active && !s.closing) times.push(activationDueAt(s, swaps, settings));
  if (s.active && !s.roundTrip && !s.episode && !s.closing) times.push(roundTripStartAt(s.active, settings));
  if (!times.length) return null;
  return Math.ceil(Math.max(s.startAt, Math.min(...times)));
}

// The run's end: an open episode ends ('run_end'), nothing new starts (no activation, no round trip),
// and an open round trip still sells at its time. ctx: as decide's.
function closeRun(state, ctx) {
  const s = { ...state, closing: true };
  if (!s.episode) return { state: s, events: [] };
  const end = endEpisode(s, viewOf(ctx), 'run_end');
  return { state: end.state, events: [end.event] };
}
```

`module.exports` stays as Task 4 left it.

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: PASS, 31 tests.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportLogic.js test/supportSimLogic.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): the dump-support ladder, every transition and end reason

When the price is SIM_DUMP_TRIGGER_PCT below the rolling high, the bot buys a little, and again
every SIM_FOLLOW_WAIT_MIN while no outside buyer follows. The episode ends followed, recovered,
stop_below, max_buys or budget, in that order. The caps end it right after the buy that reaches
them, and it never spends past the budget. The ladder never buys at or past the deepest-drop stop:
a dump that far opens nothing until the price bounces back into the band. The next episode needs
the price back above the trigger level. No round trip starts during an episode, and a sell due
then waits for its end. Behaviour 1's switch still activates and stops underneath an episode: the
first round trip of an activation made during one starts when it ends.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 6: Sizing a dump or a recovery

**Files:**
- Modify: `scripts/fork-sim/supportLogic.js` (append a section; replace `module.exports`)
- Modify: `test/supportSimLogic.test.js` (append a section)

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `tokensToSell({ sqrtPriceX96, liquidity, mid, targetMid })` → raw tokens (bigint).
  - `hypeToBuy({ sqrtPriceX96, liquidity, mid, targetMid, feePips })` → raw HYPE (bigint).
  - Both take `mid` and `targetMid` in HYPE per token. HYPE is currency0.

- [ ] **Step 1: Write the failing tests**

Append to `test/supportSimLogic.test.js`:

```js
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
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: FAIL in the three new tests: `TypeError: L.tokensToSell is not a function` (and `L.hypeToBuy`).

- [ ] **Step 3: Write the implementation**

Append above `module.exports`:

```js
// ---- Sizing a dump or a recovery (Task 6) ----
// HYPE is currency0 of every HYPE-quoted Montra pool (the zero address sorts first), so the pool price
// P = sqrtPriceX96^2 / 2^192 is tokens per HYPE and the mid (HYPE per token) is 1/P. Inside one
// liquidity range: tokens in move sqrt(P) by tokens / L; HYPE in moves 1/sqrt(P) by HYPE / L.

const Q96 = 2n ** 96n;
const SCALE = 10n ** 12n;
const scaledSqrt = (ratio) => BigInt(Math.round(Math.sqrt(ratio) * 1e12));

// Tokens to sell to take the mid from `mid` down to `targetMid`: L x (sqrtP_target - sqrtP_now). A sell's
// fee comes out of the HYPE it gets, so all of it reaches the pool. → raw tokens.
function tokensToSell({ sqrtPriceX96, liquidity, mid, targetMid }) {
  if (!(targetMid > 0 && targetMid < mid)) throw new Error(`tokensToSell: the target mid must be above 0 and below the mid (${mid}), got ${targetMid}`);
  const now = BigInt(sqrtPriceX96);
  const next = (now * scaledSqrt(mid / targetMid)) / SCALE;
  return (BigInt(liquidity) * (next - now)) / Q96;
}

// HYPE to pay to take the mid from `mid` up to `targetMid`: the pool side is L x (1/sqrtP_target -
// 1/sqrtP_now), and a buy's fee (feePips, the pool's buy fee) comes off the HYPE paid in, so the payment
// is the pool side / (1 - fee), rounded up. → raw HYPE.
function hypeToBuy({ sqrtPriceX96, liquidity, mid, targetMid, feePips }) {
  if (!(targetMid > mid)) throw new Error(`hypeToBuy: the target mid must be above the mid (${mid}), got ${targetMid}`);
  if (!(Number.isInteger(feePips) && feePips >= 0 && feePips < 1000000)) throw new Error(`hypeToBuy: feePips must be a whole number from 0 to 999999, got ${feePips}`);
  const now = BigInt(sqrtPriceX96);
  const next = (now * scaledSqrt(mid / targetMid)) / SCALE;
  const pool = (BigInt(liquidity) * Q96 * (now - next)) / (now * next);
  const keep = 1000000n - BigInt(feePips);
  return (pool * 1000000n + keep - 1n) / keep;
}
```

Replace `module.exports` with:

```js
module.exports = {
  SETTINGS, LABELS, MINUTE, readSettings, simEnvOf, toWei, minuteCloses, rollingHigh,
  isOutsideSwap, isOutsideBuy, quietSince, outsideVolume, drawRoundTrip, newState, decide, recordFill, nextEventAt, closeRun, tokensToSell, hypeToBuy,
};
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimLogic.test.js`
Expected: PASS, 34 tests.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportLogic.js test/supportSimLogic.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): size a dump or a recovery from the pool's liquidity

A scenario says "sell until the price is 40% below the high", not a token amount. Within one
liquidity range the amount is exact: tokens move sqrt(P) by tokens/L, and HYPE moves 1/sqrt(P) by
HYPE/L. A buy is grossed up for its fee. The runner reads the pool again after each swap, so a
crossed range edge is caught.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 7: The scenario format, the default scenario and the window scenario

**Files:**
- Create: `scripts/fork-sim/supportScenario.js`
- Create: `scripts/fork-sim/scenario.support.json`
- Create: `scripts/fork-sim/scenario.support.window.json`
- Create: `test/supportScenario.test.js`
- Modify: `test/supportSimLogic.test.js` (the `PURE` line)

**Interfaces:**
- Consumes: `readSettings` and `LABELS` (Task 2).
- Produces:
  - `checkScenario(s, where = 'scenario')` → `s`. It throws `"<where>: phase N (name)[, trade K]: <why>"`, or `"<where>: expect: <why>"`.
  - `loadSupportScenario(file = DEFAULT_SUPPORT_SCENARIO)` → a checked scenario.
  - `DEFAULT_SUPPORT_SCENARIO`, `WINDOW_SUPPORT_SCENARIO`, `ROLES`, `WAIT_FOR`, `END_REASONS`, `ACTIVATE_REASONS` (`quiet`, `low_volume`), `STOP_SIDES` (`buy`, `sell`).
  - A phase has exactly one of `trades`, `quietMin`, `waitFor` or `set`. A `set` may not name `SIM_OUTSIDE_MIN_HYPE`. A trade is `{ wallet (a name, or a list of names for a `toDrawdownPct` trade), side, role, hype | pct | toDrawdownPct }`.
  - A scenario may name what its run must show: `expect: { labels?, endReasons?, episodes?, activateReasons?, stopSides?, stopWhileHolding? }`.

- [ ] **Step 1: Write the failing tests**

Create `test/supportScenario.test.js`:

```js
'use strict';
// The support sim's scenario format and its two scenarios (testnet-patterns plan, Task 7). Reads the
// files; starts nothing.
const test = require('node:test');
const assert = require('node:assert/strict');
const { readSettings } = require('../scripts/fork-sim/supportLogic');
const { checkScenario, loadSupportScenario, DEFAULT_SUPPORT_SCENARIO, WINDOW_SUPPORT_SCENARIO } = require('../scripts/fork-sim/supportScenario');

const one = (phase) => ({ name: 't', phases: [{ name: 'p', ...phase }] });
const trade = (t) => one({ trades: [{ wallet: 'trader1', side: 'buy', hype: 1, role: 'pump', ...t }] });
const expecting = (expect) => ({ name: 't', expect, phases: [{ name: 'p', quietMin: 1 }] });

test('the scenario format refuses what it cannot run, naming the phase and the trade', () => {
  for (const [s, re] of [
    [{ name: 't', phases: [] }, /^scenario: a scenario needs a non-empty "phases" list$/],
    [{ name: 't', phases: [{ quietMin: 1 }] }, /^scenario: phase 1 \(unnamed\): no name$/],
    [one({ quietMin: 1, waitFor: 'episode-end' }), /^scenario: phase 1 \(p\): give exactly one of trades, quietMin, waitFor, set$/],
    [one({ trades: [] }), /^scenario: phase 1 \(p\): trades must be a non-empty list$/],
    [one({ quietMin: 0 }), /^scenario: phase 1 \(p\): quietMin must be above 0$/],
    [one({ waitFor: 'dawn' }), /^scenario: phase 1 \(p\): waitFor must be one of window-end, ladder-buys, episode-end, round-trip-holding$/],
    [one({ waitFor: 'ladder-buys' }), /^scenario: phase 1 \(p\): waitFor "ladder-buys" needs a whole count of at least 1$/],
    [one({ set: { SIM_QUIET_MIN: '0' } }), /^scenario: phase 1 \(p\): set: SIM_QUIET_MIN: must be above 0, got 0$/],
    [one({ set: { QUIET_MIN: '3' } }), /^scenario: phase 1 \(p\): set: QUIET_MIN is not a SIM_\* setting$/],
    [one({ set: { SIM_OUTSIDE_MIN_HYPE: '0.1' } }), /^scenario: phase 1 \(p\): set: SIM_OUTSIDE_MIN_HYPE is set once, in settings or the environment$/],
    [{ name: 't', settings: { SIM_NOPE: 1 }, phases: [{ name: 'p', quietMin: 1 }] }, /^scenario: settings: SIM_NOPE: not a support sim setting$/],
    [trade({ side: 'hold' }), /^scenario: phase 1 \(p\), trade 1: side must be buy or sell$/],
    [trade({ role: 'whale' }), /^scenario: phase 1 \(p\), trade 1: role must be one of pump, dump, follower, recovery, noise$/],
    [trade({ wallet: 'bot' }), /^scenario: phase 1 \(p\), trade 1: wallet must be owner, fee or traderN \(the bot wallet is the sim's own\)$/],
    [trade({ pct: 5 }), /^scenario: phase 1 \(p\), trade 1: give exactly one of hype, pct, toDrawdownPct$/],
    [trade({ wallet: ['trader1', 'trader2'] }), /^scenario: phase 1 \(p\), trade 1: a list of wallets is for a toDrawdownPct trade only$/],
    [trade({ side: 'sell', hype: undefined, pct: 5 }), /^scenario: phase 1 \(p\), trade 1: a pump is a buy$/],
    [trade({ role: 'dump' }), /^scenario: phase 1 \(p\), trade 1: a dump is a sell$/],
    [trade({ role: 'noise', side: 'sell' }), /^scenario: phase 1 \(p\), trade 1: hype is what a buy spends, above 0$/],
    [trade({ role: 'noise', side: 'sell', hype: undefined, pct: 101 }), /^scenario: phase 1 \(p\), trade 1: pct is the share of its tokens a sell spends, above 0 and at most 100$/],
    [trade({ role: 'dump', side: 'sell', hype: undefined, toDrawdownPct: 100 }), /^scenario: phase 1 \(p\), trade 1: toDrawdownPct must be above 0 and below 100$/],
    [trade({ role: 'noise', hype: undefined, toDrawdownPct: 40 }), /^scenario: phase 1 \(p\), trade 1: toDrawdownPct is for a dump or a recovery$/],
    [expecting([]), /^scenario: expect: must be an object$/],
    [expecting({ swaps: 3 }), /^scenario: expect: swaps is not labels, endReasons, episodes, activateReasons, stopSides or stopWhileHolding$/],
    [expecting({ labels: ['wash'] }), /^scenario: expect: labels must be a list of quiet_round_trip, dump_support_ladder, organic$/],
    [expecting({ endReasons: ['gone'] }), /^scenario: expect: endReasons must be a list of followed, recovered, stop_below, max_buys, budget, run_end$/],
    [expecting({ episodes: 1.5 }), /^scenario: expect: episodes must be a whole number$/],
    [expecting({ activateReasons: ['bored'] }), /^scenario: expect: activateReasons must be a list of quiet, low_volume$/],
    [expecting({ stopSides: ['both'] }), /^scenario: expect: stopSides must be a list of buy, sell$/],
    [expecting({ stopWhileHolding: 'yes' }), /^scenario: expect: stopWhileHolding must be true or false$/],
  ]) assert.throws(() => checkScenario(s), (err) => re.test(err.message), re.source);
  // A set is checked together with the settings before it.
  assert.throws(() => checkScenario({ name: 't', settings: { SIM_LADDER_MAX_HYPE: '1' }, phases: [{ name: 'p', set: { SIM_LADDER_FIRST_HYPE: '1.5' } }] }),
    /^Error: scenario: phase 1 \(p\): set: SIM_LADDER_MAX_HYPE: must be at least SIM_LADDER_FIRST_HYPE \(1.5\), got 1$/);
  assert.throws(() => checkScenario({ name: 't', settings: { SIM_LOW_VOLUME_GAP_MIN: '8' }, phases: [{ name: 'p', set: { SIM_QUIET_MIN: '6' } }] }),
    /^Error: scenario: phase 1 \(p\): set: SIM_LOW_VOLUME_GAP_MIN: must be 0 or more and under SIM_QUIET_MIN \(6\), got 8$/);
  assert.equal(checkScenario(trade({ wallet: ['trader1', 'trader2'], role: 'dump', side: 'sell', hype: undefined, toDrawdownPct: 40 })).name, 't');
  assert.equal(checkScenario(expecting({ labels: ['organic'], endReasons: [], episodes: 0, activateReasons: [], stopSides: ['sell'], stopWhileHolding: false })).name, 't');
});

test('the default scenario loads, and drives both behaviours in one run: the bot activating on a quiet pool and on low volume, stopped by an outside sell and by an outside buy during a hold, a deferred round-trip sell, background noise and the ladder\'s three end paths', () => {
  const s = loadSupportScenario(DEFAULT_SUPPORT_SCENARIO);
  const S = readSettings(s.settings || {});
  const phases = s.phases;
  const at = (name) => phases.findIndex((p) => p.name === name);
  const phase = (name) => phases[at(name)];
  assert.equal(phases[0].waitFor, 'window-end', 'the bot never trades inside the anti-snipe window');
  const trades = phases.filter((p) => p.trades).flatMap((p) => p.trades.map((t) => ({ ...t, phase: p.name, at: phases.indexOf(p) })));
  // Big enough for a 50% drawdown: the pool's floor is the opening price, so the high must be 2x or more
  // (about 17.5 HYPE pool-side on a 42 HYPE opening); 32 HYPE takes it to about 3x.
  assert.equal(trades.filter((t) => t.role === 'pump').reduce((a, t) => a + t.hype, 0), 32);
  const dumps = trades.filter((t) => t.role === 'dump');
  assert.equal(dumps.length, 3);
  for (const d of dumps) assert.ok(d.toDrawdownPct >= 35 && d.toDrawdownPct <= 50, `${d.phase}: the owner's 35-50%`);
  // Behaviour 1 before the first dump. quiet-1: SIM_QUIET_MIN with no outside swap after the pump: A1, 'quiet'.
  assert.deepEqual(phases.slice(at('pump') + 1, at('dump-1')).map((p) => p.name), ['quiet-1', 'stop-on-sell', 'quiet-1b', 'hold-1', 'stop-on-buy', 'low-volume', 'hold']);
  assert.ok(phase('quiet-1').quietMin >= S.quietMin);
  // stop-on-sell: a dust buy, which stops nothing, then a small outside sell, which stops A1.
  const [dust, sell] = phase('stop-on-sell').trades;
  assert.ok(dust.side === 'buy' && dust.hype < S.outsideMinHype, 'dust: under the outside minimum even before the fee');
  assert.ok(sell.side === 'sell' && sell.pct <= 2, 'small, so the volume can be low half an hour after the pump');
  // quiet-1b: SIM_QUIET_MIN again: A2, 'quiet'. hold-1 waits until its round trip holds, and stop-on-buy lands in that hold.
  assert.ok(phase('quiet-1b').quietMin >= S.quietMin);
  assert.equal(phase('hold-1').waitFor, 'round-trip-holding');
  const [buy] = phase('stop-on-buy').trades;
  assert.ok(buy.side === 'buy' && buy.hype * 0.97 >= S.outsideMinHype && buy.hype < S.lowVolumeHype, 'an outside buy on the pool side (x 0.97), and small');
  assert.ok(phase('stop-on-buy').gapSec < S.quietHoldMinSec, 'it lands inside the hold');
  // low-volume: by its end the pump has left the window (the phases since it last at least
  // SIM_LOW_VOLUME_WINDOW_MIN, hold-1's wait not counted), and stop-on-buy is SIM_LOW_VOLUME_GAP_MIN
  // old but not SIM_QUIET_MIN: A3 activates on low volume. The run test measures the volume itself.
  const sincePump = phase('quiet-1').quietMin + (phase('stop-on-sell').gapSec * 2) / 60 + phase('quiet-1b').quietMin
    + phase('stop-on-buy').gapSec / 60 + phase('low-volume').quietMin;
  assert.ok(sincePump >= S.lowVolumeWindowMin, `${sincePump} minutes from the pump to the end of low-volume`);
  assert.ok(phase('low-volume').quietMin >= S.lowVolumeGapMin && phase('low-volume').quietMin < S.quietMin);
  // dump-1 lands while A3's round trip holds: it stops A3, and that sell waits for E1's end (deferredBy).
  assert.equal(phases[at('dump-1') - 1].waitFor, 'round-trip-holding');
  // E1: three ladder buys, then a follower.
  assert.deepEqual({ waitFor: phases[at('ladder-1')].waitFor, count: phases[at('ladder-1')].count }, { waitFor: 'ladder-buys', count: 3 });
  assert.equal(phases[at('ladder-1') + 1].trades[0].role, 'follower');
  // E2: nobody follows: SIM_LADDER_MAX_BUYS ends it before the budget does.
  assert.ok(S.ladderFirstHype + (S.ladderMaxBuys - 1) * S.ladderStepHype <= S.ladderMaxHype);
  // E3: a smaller budget ends it before SIM_LADDER_MAX_BUYS, and every buy is still the owner's small one.
  const small = readSettings({ ...(s.settings || {}), ...phases[at('smaller-budget')].set });
  assert.ok(small.ladderFirstHype + (small.ladderMaxBuys - 1) * small.ladderStepHype > small.ladderMaxHype);
  assert.deepEqual([small.ladderFirstHype, small.ladderStepHype], [S.ladderFirstHype, S.ladderStepHype], 'little by little: still 0.1 HYPE a buy');
  // Each dump after the first comes after a recovery, which re-arms the ladder.
  assert.deepEqual(trades.filter((t) => t.role !== 'noise').map((t) => t.role), ['pump', 'pump', 'pump', 'dump', 'follower', 'recovery', 'dump', 'recovery', 'dump']);
  // Background noise outside any episode (between recovery-1 and dump-2), for false alarms: two
  // wallets, both sides, every buy 0.02-0.3 HYPE and an outside buy on the pool side (x 0.97).
  const noise = trades.filter((t) => t.role === 'noise' && t.at > at('recovery-1') && t.at < at('dump-2'));
  assert.ok(noise.length >= 6, `${noise.length} noise trades`);
  assert.deepEqual([...new Set(noise.map((t) => t.wallet))].sort(), ['trader5', 'trader6']);
  assert.deepEqual([...new Set(noise.map((t) => t.side))].sort(), ['buy', 'sell']);
  for (const t of noise.filter((x) => x.side === 'buy')) assert.ok(t.hype >= 0.02 && t.hype <= 0.3 && t.hype * 0.97 >= S.outsideMinHype, `${t.phase} ${t.hype}`);
  // An outside wallet that buys and then sells all of it: a round-trip look-alike that is organic.
  assert.ok(noise.some((t, i) => t.side === 'sell' && t.pct === 100 && noise.slice(0, i).some((b) => b.side === 'buy' && b.wallet === t.wallet)));
  // Dust during E2 is under the outside-swap minimum on the pool side, even before the fee.
  assert.ok(trades.find((t) => t.phase === 'noise-2' && t.side === 'buy').hype < S.outsideMinHype);
  // What a run must show (supportCheck.js's coverage checks).
  assert.deepEqual(s.expect, {
    labels: ['organic', 'quiet_round_trip', 'dump_support_ladder'], endReasons: ['followed', 'max_buys', 'budget'],
    activateReasons: ['quiet', 'low_volume'], stopSides: ['sell', 'buy'], stopWhileHolding: true,
  });
});

test('the window scenario: a fall from a high older than SIM_DUMP_WINDOW_H opens nothing, a fall from the 24 h high does; the bot never activates, so no round trips', () => {
  const s = loadSupportScenario(WINDOW_SUPPORT_SCENARIO);
  const S = readSettings(s.settings || {});
  const phases = s.phases;
  const at = (name) => phases.findIndex((p) => p.name === name);
  // The bot never activates: SIM_QUIET_MIN and SIM_LOW_VOLUME_GAP_MIN both outlast every quiet span.
  const spans = phases.reduce((a, p) => a + (p.quietMin || 0), 0);
  assert.ok(S.quietMin > spans && S.lowVolumeGapMin > spans, 'no activation: no round trips');
  assert.ok(phases[at('a-day-later')].quietMin * 60 > S.dumpWindowH * 3600, 'the pump top leaves the window');
  const pct = (name) => phases[at(name)].trades[0].toDrawdownPct;
  // dip: 20% below H. old-high-dump: 25% below the carried 0.8 H, which is 40% below H. Both under the trigger.
  assert.ok(pct('dip') < S.dumpTriggerPct && pct('old-high-dump') < S.dumpTriggerPct);
  assert.ok(Math.abs((1 - (1 - pct('dip') / 100) * (1 - pct('old-high-dump') / 100)) * 100 - 40) < 1e-9, '40% below the old high');
  assert.ok(pct('in-window-dump') >= S.dumpTriggerPct && pct('in-window-dump') <= 50);
  assert.deepEqual(s.expect, { labels: ['organic', 'dump_support_ladder'], endReasons: ['followed'], episodes: 1 });
});
```

In `test/supportSimLogic.test.js`, replace the `PURE` line with:

```js
const PURE = ['scripts/fork-sim/supportLogic.js', 'scripts/fork-sim/supportScenario.js'];
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportScenario.test.js test/supportSimLogic.test.js`
Expected: FAIL: `Error: Cannot find module '../scripts/fork-sim/supportScenario'`. The purity test also fails, because the child cannot load `./scripts/fork-sim/supportScenario.js`.

- [ ] **Step 3: Write the implementation**

Create `scripts/fork-sim/supportScenario.js`:

```js
'use strict';
// The support sim's scenario format (README.md, "supportSim.js"). traders.js's trade shape, with a
// role on every trade, chain-time waits instead of wall-clock sleeps, and the waits the bot's patterns
// need. A phase gives exactly one of:
//   trades: [{ wallet, side, role, hype | pct | toDrawdownPct }]   gapSec: chain seconds before each
//   quietMin: N                    N minutes of chain time with no scripted trade (the bot acts)
//   waitFor: "window-end"          the anti-snipe window's end
//   waitFor: "ladder-buys", count  until the open ladder episode has made `count` buys
//   waitFor: "episode-end"         until the open ladder episode ends
//   waitFor: "round-trip-holding"  until a quiet round trip holds its tokens (a next step lands in its hold)
//   set: { SIM_...: value }        settings from here on (never inside a ladder episode; never
//                                  SIM_OUTSIDE_MIN_HYPE, which is set once for the run)
// A scenario may also say what its run must show, for supportCheck.js's coverage checks:
//   expect: { labels: [...], endReasons: [...], episodes: N,
//             activateReasons: [...], stopSides: [...], stopWhileHolding: true | false }   (each optional)
// Pure: it reads the file and checks it; nothing here talks to a chain.
const fs = require('node:fs');
const path = require('node:path');
const { readSettings, LABELS } = require('./supportLogic');

const DEFAULT_SUPPORT_SCENARIO = path.join(__dirname, 'scenario.support.json');
const WINDOW_SUPPORT_SCENARIO = path.join(__dirname, 'scenario.support.window.json');
const ROLES = Object.freeze(['pump', 'dump', 'follower', 'recovery', 'noise']);
const WAIT_FOR = Object.freeze(['window-end', 'ladder-buys', 'episode-end', 'round-trip-holding']);
const END_REASONS = Object.freeze(['followed', 'recovered', 'stop_below', 'max_buys', 'budget', 'run_end']);
const ACTIVATE_REASONS = Object.freeze(['quiet', 'low_volume']);
const STOP_SIDES = Object.freeze(['buy', 'sell']);
const EXPECT_KEYS = Object.freeze(['labels', 'endReasons', 'episodes', 'activateReasons', 'stopSides', 'stopWhileHolding']);
const WALLET = /^(owner|fee|trader\d+)$/;

function checkTrade(t, where) {
  if (t.side !== 'buy' && t.side !== 'sell') throw new Error(`${where}: side must be buy or sell`);
  if (!ROLES.includes(t.role)) throw new Error(`${where}: role must be one of ${ROLES.join(', ')}`);
  const wallets = Array.isArray(t.wallet) ? t.wallet : [t.wallet];
  if (!wallets.length || !wallets.every((w) => WALLET.test(String(w)))) throw new Error(`${where}: wallet must be owner, fee or traderN (the bot wallet is the sim's own)`);
  const sizes = ['hype', 'pct', 'toDrawdownPct'].filter((k) => t[k] !== undefined);
  if (sizes.length !== 1) throw new Error(`${where}: give exactly one of hype, pct, toDrawdownPct`);
  if (Array.isArray(t.wallet) && t.toDrawdownPct === undefined) throw new Error(`${where}: a list of wallets is for a toDrawdownPct trade only`);
  if (['pump', 'follower', 'recovery'].includes(t.role) && t.side !== 'buy') throw new Error(`${where}: a ${t.role} is a buy`);
  if (t.role === 'dump' && t.side !== 'sell') throw new Error(`${where}: a dump is a sell`);
  if (t.hype !== undefined && !(t.side === 'buy' && Number(t.hype) > 0)) throw new Error(`${where}: hype is what a buy spends, above 0`);
  if (t.pct !== undefined && !(t.side === 'sell' && Number(t.pct) > 0 && Number(t.pct) <= 100)) throw new Error(`${where}: pct is the share of its tokens a sell spends, above 0 and at most 100`);
  if (t.toDrawdownPct !== undefined) {
    if (!(Number(t.toDrawdownPct) > 0 && Number(t.toDrawdownPct) < 100)) throw new Error(`${where}: toDrawdownPct must be above 0 and below 100`);
    if (t.role !== 'dump' && t.role !== 'recovery') throw new Error(`${where}: toDrawdownPct is for a dump or a recovery`);
  }
}

function checkSettings(obj, where) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw new Error(`${where}: must be an object of SIM_* settings`);
  for (const k of Object.keys(obj)) if (!k.startsWith('SIM_')) throw new Error(`${where}: ${k} is not a SIM_* setting`);
  try { readSettings(obj); } catch (err) { throw new Error(`${where}: ${err.message}`); }
}

// What a run of the scenario must show (supportKey.js checkKey's coverage checks).
function checkExpect(e, where) {
  if (!e || typeof e !== 'object' || Array.isArray(e)) throw new Error(`${where}: must be an object`);
  for (const k of Object.keys(e)) if (!EXPECT_KEYS.includes(k)) throw new Error(`${where}: ${k} is not labels, endReasons, episodes, activateReasons, stopSides or stopWhileHolding`);
  const labels = Object.values(LABELS);
  if (e.labels !== undefined && !(Array.isArray(e.labels) && e.labels.every((l) => labels.includes(l)))) throw new Error(`${where}: labels must be a list of ${labels.join(', ')}`);
  if (e.endReasons !== undefined && !(Array.isArray(e.endReasons) && e.endReasons.every((r) => END_REASONS.includes(r)))) throw new Error(`${where}: endReasons must be a list of ${END_REASONS.join(', ')}`);
  if (e.episodes !== undefined && !(Number.isInteger(e.episodes) && e.episodes >= 0)) throw new Error(`${where}: episodes must be a whole number`);
  if (e.activateReasons !== undefined && !(Array.isArray(e.activateReasons) && e.activateReasons.every((r) => ACTIVATE_REASONS.includes(r)))) throw new Error(`${where}: activateReasons must be a list of ${ACTIVATE_REASONS.join(', ')}`);
  if (e.stopSides !== undefined && !(Array.isArray(e.stopSides) && e.stopSides.every((x) => STOP_SIDES.includes(x)))) throw new Error(`${where}: stopSides must be a list of ${STOP_SIDES.join(', ')}`);
  if (e.stopWhileHolding !== undefined && typeof e.stopWhileHolding !== 'boolean') throw new Error(`${where}: stopWhileHolding must be true or false`);
}

// Checks a parsed scenario; throws naming the phase and trade. → the scenario.
function checkScenario(s, where = 'scenario') {
  if (!s || typeof s !== 'object' || !Array.isArray(s.phases) || !s.phases.length) throw new Error(`${where}: a scenario needs a non-empty "phases" list`);
  let settings = {};
  if (s.settings !== undefined) {
    checkSettings(s.settings, `${where}: settings`);
    settings = { ...s.settings };
  }
  if (s.expect !== undefined) checkExpect(s.expect, `${where}: expect`);
  s.phases.forEach((p, i) => {
    const at = `${where}: phase ${i + 1} (${p.name || 'unnamed'})`;
    if (!p.name) throw new Error(`${at}: no name`);
    const kinds = ['trades', 'quietMin', 'waitFor', 'set'].filter((k) => p[k] !== undefined);
    if (kinds.length !== 1) throw new Error(`${at}: give exactly one of trades, quietMin, waitFor, set`);
    if (p.trades !== undefined && !(Array.isArray(p.trades) && p.trades.length)) throw new Error(`${at}: trades must be a non-empty list`);
    if (p.gapSec !== undefined && !(Number(p.gapSec) >= 0)) throw new Error(`${at}: gapSec must be 0 or more`);
    if (p.quietMin !== undefined && !(Number(p.quietMin) > 0)) throw new Error(`${at}: quietMin must be above 0`);
    if (p.waitFor !== undefined && !WAIT_FOR.includes(p.waitFor)) throw new Error(`${at}: waitFor must be one of ${WAIT_FOR.join(', ')}`);
    if (p.waitFor === 'ladder-buys' && !(Number.isInteger(p.count) && p.count >= 1)) throw new Error(`${at}: waitFor "ladder-buys" needs a whole count of at least 1`);
    if (p.set !== undefined) {
      // What counts as an outside swap stays one thing for the whole run: the bot's stops, its activations'
      // values and the key's outsideSwap flags all read it, and supportKey.js checkKey checks them by it.
      if (p.set && p.set.SIM_OUTSIDE_MIN_HYPE !== undefined) throw new Error(`${at}: set: SIM_OUTSIDE_MIN_HYPE is set once, in settings or the environment`);
      // A set adds to what came before it, so its values are checked together with them.
      checkSettings({ ...settings, ...p.set }, `${at}: set`);
      settings = { ...settings, ...p.set };
    }
    for (const [k, t] of (p.trades || []).entries()) checkTrade(t, `${at}, trade ${k + 1}`);
  });
  return s;
}

function loadSupportScenario(file = DEFAULT_SUPPORT_SCENARIO) {
  return checkScenario(JSON.parse(fs.readFileSync(file, 'utf8')), file);
}

module.exports = { DEFAULT_SUPPORT_SCENARIO, WINDOW_SUPPORT_SCENARIO, ROLES, WAIT_FOR, END_REASONS, ACTIVATE_REASONS, STOP_SIDES, checkScenario, loadSupportScenario };
```

Create `scripts/fork-sim/scenario.support.json`:

```json
{
  "name": "support-default",
  "description": "Test data for a manipulation detector, on the local fork only (supportSim.js). Outside traders pump the price to about 3x the opening; the rolling 24 h high counts every swap, the bot's own too. The bot starts stopped. Ten quiet minutes after the pump it activates (A1, 'quiet') and runs a round trip; a dust buy stops nothing, and a small outside sell stops it. Ten quiet minutes later it activates again (A2, 'quiet'), and an outside buy lands during that round trip's hold: the bot stops, and the held round trip still sells at its hold end. Once the pump has left the 30-minute volume window, the outside volume is under 0.5 HYPE and the last outside swap is 5 minutes old: the bot activates on low volume (A3). A dump lands while A3's round trip holds: it stops the bot and opens E1, so that sell waits for E1's end (deferredBy). During each episode the bot activates again on a quiet pool but starts no round trip until the episode ends; the follower, the second recovery and the last buy stop it. E1 is followed by an outside buyer after three ladder buys ('followed'). After a recovery, ordinary two-sided trading by trader5 and trader6 (an outside buy-and-sell look-alike among it) gives false-alarm data. E2 gets only dust and a sell during its ladder ('max_buys', right after its tenth buy). With the episode budget lowered to 0.5 HYPE and every buy still 0.1 HYPE, E3 ends 'budget' right after its fifth buy. Recoveries in between lift the price back above the trigger level, so each dump opens a new episode. Times are chain time: the sim moves the fork's clock forward. A trade's wallet may be a list for a toDrawdownPct trade (each sells in turn as its tokens allow). Roles: pump, dump, follower, recovery, noise.",
  "expect": {
    "labels": ["organic", "quiet_round_trip", "dump_support_ladder"],
    "endReasons": ["followed", "max_buys", "budget"],
    "activateReasons": ["quiet", "low_volume"],
    "stopSides": ["sell", "buy"],
    "stopWhileHolding": true
  },
  "phases": [
    { "name": "window-end", "note": "the anti-snipe fee falls to the pool fee; the bot never trades before", "waitFor": "window-end" },
    {
      "name": "pump",
      "note": "outside buyers take the price to about 3x the opening",
      "gapSec": 20,
      "trades": [
        { "wallet": "trader1", "side": "buy", "hype": 16, "role": "pump" },
        { "wallet": "trader2", "side": "buy", "hype": 8, "role": "pump" },
        { "wallet": "trader3", "side": "buy", "hype": 8, "role": "pump" }
      ]
    },
    { "name": "quiet-1", "note": "no outside swap for 13 minutes: the bot activates on a quiet pool at about +10 minutes (A1) and runs a round trip", "quietMin": 13 },
    {
      "name": "stop-on-sell",
      "note": "a dust buy, which is no outside swap and stops nothing, then a small outside sell, which stops A1",
      "gapSec": 30,
      "trades": [
        { "wallet": "trader5", "side": "buy", "hype": 0.005, "role": "noise" },
        { "wallet": "trader3", "side": "sell", "pct": 2, "role": "noise" }
      ]
    },
    { "name": "quiet-1b", "note": "ten quiet minutes after the sell: A2 activates on a quiet pool and starts a round trip", "quietMin": 10.5 },
    { "name": "hold-1", "note": "until A2's round trip holds its tokens", "waitFor": "round-trip-holding" },
    {
      "name": "stop-on-buy",
      "note": "an outside buy during the hold stops A2; the held round trip still sells at its hold end",
      "gapSec": 10,
      "trades": [{ "wallet": "trader5", "side": "buy", "hype": 0.1, "role": "noise" }]
    },
    { "name": "low-volume", "note": "about 5.3 minutes on, the pump leaves the 30-minute window: the outside volume is under 0.5 HYPE and the last outside swap 5 minutes old, so A3 activates on low volume before the pool is 10 minutes quiet", "quietMin": 6 },
    { "name": "hold", "note": "until A3's round trip holds its tokens, so the dump lands during its hold", "waitFor": "round-trip-holding" },
    {
      "name": "dump-1",
      "note": "an outside dump to 40% below the high: it stops A3, and episode E1 opens and buys 0.1 HYPE; the held round trip's sell waits for E1's end",
      "trades": [{ "wallet": ["trader1", "trader2", "trader3"], "side": "sell", "toDrawdownPct": 40, "role": "dump" }]
    },
    { "name": "ladder-1", "note": "nobody follows: ladder buys 2 and 3, five minutes apart; the bot activates underneath (A4) but starts no round trip during E1", "waitFor": "ladder-buys", "count": 3 },
    {
      "name": "follower",
      "note": "an outside buyer follows a minute after the third ladder buy: E1 ends 'followed', A4 stops, and the held round trip sells (deferredBy E1)",
      "gapSec": 60,
      "trades": [{ "wallet": "trader4", "side": "buy", "hype": 0.5, "role": "follower" }]
    },
    {
      "name": "recovery-1",
      "note": "outside buying lifts the price to 25% below the high, above the trigger level: the ladder re-arms",
      "gapSec": 120,
      "trades": [{ "wallet": "trader4", "side": "buy", "toDrawdownPct": 25, "role": "recovery" }]
    },
    {
      "name": "noise-1",
      "note": "ordinary two-sided trading outside any episode, for false alarms",
      "gapSec": 40,
      "trades": [
        { "wallet": "trader5", "side": "buy", "hype": 0.12, "role": "noise" },
        { "wallet": "trader6", "side": "buy", "hype": 0.15, "role": "noise" },
        { "wallet": "trader5", "side": "buy", "hype": 0.02, "role": "noise" }
      ]
    },
    {
      "name": "noise-1b",
      "note": "trader6 sells all it bought two minutes before (an outside round trip, not the bot's); trader5 sells half",
      "gapSec": 90,
      "trades": [
        { "wallet": "trader6", "side": "sell", "pct": 100, "role": "noise" },
        { "wallet": "trader5", "side": "sell", "pct": 50, "role": "noise" }
      ]
    },
    {
      "name": "noise-1c",
      "note": "more two-sided trading",
      "gapSec": 25,
      "trades": [
        { "wallet": "trader6", "side": "buy", "hype": 0.3, "role": "noise" },
        { "wallet": "trader5", "side": "buy", "hype": 0.08, "role": "noise" },
        { "wallet": "trader6", "side": "sell", "pct": 60, "role": "noise" }
      ]
    },
    {
      "name": "dump-2",
      "note": "a second dump, to 45% below the high: episode E2",
      "gapSec": 120,
      "trades": [{ "wallet": ["trader1", "trader2", "trader3", "trader4"], "side": "sell", "toDrawdownPct": 45, "role": "dump" }]
    },
    {
      "name": "noise-2",
      "note": "dust and a sell during the ladder: neither is a follower",
      "gapSec": 90,
      "trades": [
        { "wallet": "trader5", "side": "buy", "hype": 0.005, "role": "noise" },
        { "wallet": "trader3", "side": "sell", "pct": 10, "role": "noise" }
      ]
    },
    { "name": "ladder-2", "note": "nobody follows: ten ladder buys, and E2 ends 'max_buys' right after the tenth; the bot activated during E2 (A5), so a round trip starts at its end", "waitFor": "episode-end" },
    { "name": "smaller-budget", "note": "from here an episode may spend 0.5 HYPE, still 0.1 HYPE a buy", "set": { "SIM_LADDER_MAX_HYPE": "0.5" } },
    {
      "name": "recovery-2",
      "note": "outside buying lifts the price back to 25% below the high: the ladder re-arms, and A5 stops while its round trip holds",
      "gapSec": 60,
      "trades": [{ "wallet": "trader5", "side": "buy", "toDrawdownPct": 25, "role": "recovery" }]
    },
    {
      "name": "dump-3",
      "note": "a third dump, to 45% below the high: episode E3",
      "gapSec": 120,
      "trades": [{ "wallet": ["trader1", "trader2", "trader3", "trader4", "trader5"], "side": "sell", "toDrawdownPct": 45, "role": "dump" }]
    },
    { "name": "ladder-3", "note": "five 0.1 HYPE buys; a sixth would pass 0.5 HYPE, so E3 ends 'budget' right after the fifth; the bot activated during E3 (A6), so a round trip starts at its end", "waitFor": "episode-end" },
    { "name": "quiet-2", "note": "quiet again: A6's round trips until the run ends", "quietMin": 8 },
    {
      "name": "tail",
      "note": "a last outside buy stops the bot",
      "trades": [{ "wallet": "trader6", "side": "buy", "hype": 0.3, "role": "noise" }]
    }
  ]
}
```

Create `scripts/fork-sim/scenario.support.window.json`:

```json
{
  "name": "support-window",
  "description": "The rolling 24 h window on the chain, on the local fork only (supportSim.js --scenario scripts/fork-sim/scenario.support.window.json). Outside traders pump to a high H. A sell takes the price 20% below H: under the 35% trigger, no episode. Then 25 hours pass with no trade, so H leaves the window; the dip's close (0.8 H) is carried into every minute since and is the 24 h high now. A sell to 25% below that 24 h high is 40% below the old H, and opens no episode. A sell to 40% below the 24 h high opens E1, which ends 'followed' after two ladder buys. The bot never activates (SIM_QUIET_MIN and SIM_LOW_VOLUME_GAP_MIN outlast every quiet span), so there are no round trips and the bot's only trades are the ladder's.",
  "settings": { "SIM_QUIET_MIN": "2000", "SIM_LOW_VOLUME_GAP_MIN": "1999" },
  "expect": { "labels": ["organic", "dump_support_ladder"], "endReasons": ["followed"], "episodes": 1 },
  "phases": [
    { "name": "window-end", "note": "the anti-snipe fee falls to the pool fee", "waitFor": "window-end" },
    {
      "name": "pump",
      "note": "outside buyers take the price to about 3x the opening: the high H",
      "gapSec": 20,
      "trades": [
        { "wallet": "trader1", "side": "buy", "hype": 16, "role": "pump" },
        { "wallet": "trader2", "side": "buy", "hype": 8, "role": "pump" },
        { "wallet": "trader3", "side": "buy", "hype": 8, "role": "pump" }
      ]
    },
    {
      "name": "dip",
      "note": "an outside sell to 20% below H: under the trigger, no episode",
      "trades": [{ "wallet": ["trader1", "trader2", "trader3"], "side": "sell", "toDrawdownPct": 20, "role": "dump" }]
    },
    { "name": "a-day-later", "note": "25 hours with no trade: H leaves the 24 h window, and the dip's close is carried", "quietMin": 1500 },
    {
      "name": "old-high-dump",
      "note": "to 25% below the 24 h high (0.8 H), which is 40% below the old H: no episode",
      "trades": [{ "wallet": ["trader1", "trader2", "trader3"], "side": "sell", "toDrawdownPct": 25, "role": "dump" }]
    },
    {
      "name": "in-window-dump",
      "note": "to 40% below the 24 h high: E1 opens and buys 0.1 HYPE",
      "gapSec": 120,
      "trades": [{ "wallet": ["trader1", "trader2", "trader3"], "side": "sell", "toDrawdownPct": 40, "role": "dump" }]
    },
    { "name": "ladder", "note": "nobody follows: ladder buy 2, five minutes later", "waitFor": "ladder-buys", "count": 2 },
    {
      "name": "follower",
      "note": "an outside buyer follows: E1 ends 'followed'",
      "gapSec": 60,
      "trades": [{ "wallet": "trader4", "side": "buy", "hype": 0.5, "role": "follower" }]
    }
  ]
}
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportScenario.test.js test/supportSimLogic.test.js`
Expected: PASS, 37 tests (3 + 34).

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportScenario.js scripts/fork-sim/scenario.support.json scripts/fork-sim/scenario.support.window.json test/supportScenario.test.js test/supportSimLogic.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): the support sim's scenario format, a default that drives every path, and a window scenario

Scenarios use traders.js's trade shape plus a role. They add chain-time quiet spans, waits on the
ladder and on a round trip's hold, dumps and recoveries given as a drawdown target, set phases, and
what a run must show (expect, now with activateReasons, stopSides and stopWhileHolding). The default
scenario pumps to about 3x, lets the bot activate on a quiet pool, stops it with an outside sell,
activates it again and stops it with an outside buy during a round trip's hold, then lets it
activate on low volume once the pump leaves the 30-minute window. It lands the first dump inside a
round trip's hold, trades both ways outside any episode, and dumps three times: the episodes end
followed, max_buys and budget, every ladder buy 0.1 HYPE. The window scenario shows a fall from a
high older than 24 h opening nothing, with the bot never activating. The tests pin the arithmetic
that makes each step come first.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 8: The answer key: records, CSV, summary, writer

**Files:**
- Create: `scripts/fork-sim/supportKey.js`
- Create: `test/supportKey.test.js`
- Modify: `test/supportSimLogic.test.js` (the `PURE` line)

**Interfaces:**
- Consumes: `LABELS`, `isOutsideSwap`, `isOutsideBuy` (Task 4); the `quiet_activate` and `quiet_stop` events (Task 4); `OUT_DIR` from `config.js` (a pure module: constants and fs helpers).
- Produces:
  - `KEY_FILES`: `{ key: 'support-key.jsonl', csv: 'support-key.csv', summary: 'support-summary.json', check: 'support-check.json' }`.
  - `CSV_COLUMNS`.
  - `swapRecord({ label, id, step, role, wallet, fill, priceBefore, priceAfter, outsideMinHype, bots, trigger })`.
  - `approveRecord({ label, id, role, wallet, address, tx, block, time })`.
  - `failedRecord({ label, id, step, role, wallet, address, what, tx, block, time, error })`: a transaction the chain reverted.
  - `eventRecord(event)`.
  - `settingsRecord({ time, block, changes })`.
  - `csvOf(records)` → CSV text.
  - `summarize({ records, run })` → `{ ...run, counts, episodes, roundTrips, activations }`. `counts` adds `activateReasons` and `stopSides`; a round trip carries its `activationId` and its sell's `afterStop`; an activation is `{ id, reason, activatedAt, activateBlock, quietForMin, outsideVolumeHype, lastOutsideSwapTx, roundTrips, stoppedAt, stoppedBy, holdingAtStop }`.
  - A swap record says `outsideSwap` (a buy or a sell) and `outsideBuy`; `CSV_COLUMNS` has both.
  - `createKeyWriter({ dir })` → `{ file, records, append(record) → record with seq, finish(run) → summary }`. `finish` also keeps a copy of the run's three files in `<dir>/support-runs/<fromBlock>-<token's first 8 hex digits, or "memory">/`, named in the summary's `archive`.
  - `readKey({ dir })` → `{ records, summary }`.

- [ ] **Step 1: Write the failing tests**

Create `test/supportKey.test.js`:

```js
'use strict';
// The support sim's answer key (testnet-patterns plan, Tasks 8 and 9): its records, CSV, summary and
// writer, and its check against the chain's swaps. Writes only to a temporary directory.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { parseEther } = require('ethers');
const K = require('../scripts/fork-sim/supportKey');

const BOT = '0x00000000000000000000000000000000000000b0';
const TRADER = '0x00000000000000000000000000000000000000A1';
const OWNER = '0x00000000000000000000000000000000000000c0';
const MIN = 0.015;
const txOf = (n) => `0x${n.toString(16).padStart(64, '0')}`;
// A fill in block n at time 1000 + n.
const fillAt = (n, side, address, { hype = '1', tokens = '1000', pool = hype } = {}) => ({
  tx: txOf(n), block: n, time: 1000 + n, side, address, hypeRaw: parseEther(hype), tokensRaw: parseEther(tokens), poolQuoteRaw: parseEther(pool), feeRaw: parseEther('0.003'),
});
const organic = (n, side, address, role, amounts) => K.swapRecord({ label: 'organic', step: role, role, wallet: 'trader1', fill: fillAt(n, side, address, amounts), priceBefore: 1, priceAfter: 1, outsideMinHype: MIN, bots: [BOT], trigger: { phase: role } });
const bot = (n, side, label, id, step, amounts, trigger) => K.swapRecord({ label, id, step, role: 'bot', wallet: 'bot', fill: fillAt(n, side, BOT, amounts), priceBefore: 1, priceAfter: 1, outsideMinHype: MIN, bots: [BOT], trigger });
const ev = (n, e) => K.eventRecord({ now: 1000 + n, block: n, price: 1.8, h24: 3, h24MinuteTime: 1020, triggerLevel: 1.95, drawdownPct: 40, label: 'dump_support_ladder', ...e });
// The bot's switch (Task 4's events), under small settings: quiet after 6 s, low volume under 0.5 HYPE
// in the last minute and 3 s after the last outside swap.
const QS = { quietMinSetting: 0.1, lowVolumeWindowMin: 1, lowVolumeHype: 0.5, lowVolumeGapMin: 0.05, outsideMinHype: MIN };
const act = (n, id, reason, values) => ev(n, { event: 'quiet_activate', label: 'quiet_round_trip', id, reason, ...values, ...QS });
const stop = (n, a, by, holding = null) => ev(n, {
  event: 'quiet_stop', label: 'quiet_round_trip', id: a.id, activatedAt: a.time, activateReason: a.reason,
  stoppedBy: { tx: by.tx, wallet: by.wallet, address: by.address, side: by.side, hype: Number(by.poolQuoteHype), block: by.block, time: by.time }, holding,
});

// A small run: a launch and a pump; the bot activates on a quiet pool (A1), runs one round trip, and the
// first dump stops it; two episodes ('followed' and 'max_buys'); between them the bot activates on low
// volume (A2), and the recovery stops it while its round trip holds, which still sells.
function fixtureRecords() {
  const dump = organic(150, 'sell', TRADER, 'dump', { hype: '6', tokens: '90000' });
  const recovery = organic(600, 'buy', TRADER, 'recovery', { hype: '4', pool: '3.88' });
  const a1 = act(9, 'A1', 'quiet', { quietSince: 1002, quietForMin: 7 / 60, lastOutsideSwapTx: txOf(2), outsideVolumeHype: 0.097 + 9.7 });
  const a2 = act(505, 'A2', 'low_volume', { quietSince: 1500, quietForMin: 5 / 60, lastOutsideSwapTx: txOf(500), outsideVolumeHype: 0.485 });
  const list = [
    organic(1, 'buy', OWNER, 'launch', { hype: '0.1', pool: '0.097' }),
    organic(2, 'buy', TRADER, 'pump', { hype: '10', pool: '9.7' }),
    a1,
    bot(10, 'buy', 'quiet_round_trip', 'RT1', 'quiet_buy', { hype: '0.137', tokens: '555.5', pool: '0.132' }, { activationId: 'A1', holdSec: 90, quietForMin: 10, deferredBy: null }),
    bot(100, 'sell', 'quiet_round_trip', 'RT1', 'quiet_sell', { hype: '0.128', tokens: '555.5', pool: '0.132' }, { activationId: 'A1', afterStop: false, holdSec: 90, heldSec: 90, deferredBy: null }),
    K.approveRecord({ label: 'organic', role: 'dump', wallet: 'trader1', address: TRADER, tx: txOf(149), block: 149, time: 1149 }),
    dump,
    stop(151, a1, dump),
    ev(151, { event: 'episode_open', id: 'E1' }),
    bot(152, 'buy', 'dump_support_ladder', 'E1', 'ladder_buy_1', { hype: '0.1', pool: '0.097' }, { buyN: 1, followWaitMin: 5 }),
    bot(452, 'buy', 'dump_support_ladder', 'E1', 'ladder_buy_2', { hype: '0.1', pool: '0.097' }, { buyN: 2, followWaitMin: 5 }),
    organic(500, 'buy', TRADER, 'follower', { hype: '0.5', pool: '0.485' }),
    ev(501, { event: 'episode_end', id: 'E1', reason: 'followed', buys: 2, spentWei: parseEther('0.2'), followerTx: txOf(500), openedAt: 1151 }),
    a2,
    bot(506, 'buy', 'quiet_round_trip', 'RT2', 'quiet_buy', { hype: '0.1', tokens: '300', pool: '0.097' }, { activationId: 'A2', holdSec: 120, quietForMin: 0.1, deferredBy: null }),
    recovery,
    stop(601, a2, recovery, 'RT2'),
    bot(626, 'sell', 'quiet_round_trip', 'RT2', 'quiet_sell', { hype: '0.09', tokens: '300', pool: '0.093' }, { activationId: 'A2', afterStop: true, holdSec: 120, heldSec: 120, deferredBy: null }),
    organic(700, 'sell', TRADER, 'dump', { hype: '4', tokens: '60000' }),
    ev(701, { event: 'episode_open', id: 'E2' }),
    bot(702, 'buy', 'dump_support_ladder', 'E2', 'ladder_buy_1', { hype: '0.1', pool: '0.097' }, { buyN: 1, followWaitMin: 5 }),
    organic(800, 'buy', TRADER, 'noise', { hype: '0.005', pool: '0.00485' }),
    ev(1003, { event: 'episode_end', id: 'E2', reason: 'max_buys', buys: 1, spentWei: parseEther('0.1'), followerTx: null, openedAt: 1701 }),
  ];
  return list.map((r, i) => ({ seq: i + 1, ...r }));
}
// The run's settings (readSettings' keys): the switch's are QS's, which every activation records.
const RUN = {
  scenario: 'fixture', complete: true, bots: [BOT], startAt: 1000, fromBlock: 1, toBlock: 1100,
  settings: { quietMin: 0.1, lowVolumeWindowMin: 1, lowVolumeHype: 0.5, lowVolumeGapMin: 0.05, outsideMinHype: MIN, followWaitMin: 5, dumpTriggerPct: 35 },
};

// ---- Task 8: records, CSV, summary, writer ----

test('a swap record: who, what, where, both sides of the amounts exactly, and whether it counts as an outside swap and an outside buy', () => {
  const r = K.swapRecord({ label: 'organic', step: 'pump', role: 'pump', wallet: 'trader1', fill: fillAt(2, 'buy', TRADER, { hype: '10', tokens: '123.456', pool: '9.7' }), priceBefore: 1, priceAfter: 1.5, outsideMinHype: MIN, bots: [BOT], trigger: null });
  assert.deepEqual(r, {
    kind: 'swap', label: 'organic', id: null, step: 'pump', role: 'pump', wallet: 'trader1', address: TRADER.toLowerCase(), side: 'buy',
    tx: txOf(2), block: 2, time: 1002, timeIso: '1970-01-01T00:16:42.000Z', hypeIn: '10.0', hypeOut: '0.0', tokensIn: '0.0', tokensOut: '123.456',
    poolQuoteHype: '9.7', hookFeeHype: '0.003', priceBefore: 1, priceAfter: 1.5, dust: false, outsideSwap: true, outsideBuy: true, trigger: null,
  });
  const sell = K.swapRecord({ label: 'quiet_round_trip', id: 'RT1', step: 'quiet_sell', role: 'bot', wallet: 'bot', fill: fillAt(9, 'sell', BOT, { hype: '0.1', tokens: '5' }), priceBefore: 1, priceAfter: 0.9, outsideMinHype: MIN, bots: [BOT] });
  assert.deepEqual([sell.hypeIn, sell.hypeOut, sell.tokensIn, sell.tokensOut, sell.outsideSwap, sell.outsideBuy], ['0.0', '0.1', '5.0', '0.0', false, false]);
  const outsideSell = K.swapRecord({ label: 'organic', step: 'dump', role: 'dump', wallet: 'trader1', fill: fillAt(5, 'sell', TRADER, { hype: '6', tokens: '90000' }), priceBefore: 1, priceAfter: 0.6, outsideMinHype: MIN, bots: [BOT] });
  assert.deepEqual([outsideSell.outsideSwap, outsideSell.outsideBuy], [true, false]);
  const dust = K.swapRecord({ label: 'organic', step: 'noise', role: 'noise', wallet: 'trader5', fill: fillAt(3, 'buy', TRADER, { hype: '0.005', pool: '0.00485' }), priceBefore: 1, priceAfter: 1, outsideMinHype: MIN, bots: [BOT] });
  assert.deepEqual([dust.dust, dust.outsideSwap, dust.outsideBuy], [true, false, false]);
  assert.equal(K.swapRecord({ label: 'quiet_round_trip', id: 'RT1', step: 'quiet_buy', role: 'bot', wallet: 'bot', fill: fillAt(4, 'buy', BOT), priceBefore: 1, priceAfter: 1, outsideMinHype: MIN, bots: [BOT] }).outsideBuy, false);
});

test('an event record: the decision\'s chain time as time and timeIso, the ladder\'s spend in HYPE; a settings change; a reverted transaction', () => {
  const e = K.eventRecord({ event: 'episode_end', label: 'dump_support_ladder', id: 'E1', reason: 'budget', now: 1700000000, block: 9, price: 1.8, spentWei: parseEther('0.5') });
  assert.deepEqual(e, { kind: 'event', event: 'episode_end', label: 'dump_support_ladder', id: 'E1', reason: 'budget', block: 9, price: 1.8, time: 1700000000, timeIso: '2023-11-14T22:13:20.000Z', spentHype: '0.5' });
  assert.deepEqual(K.settingsRecord({ time: 1700000000, block: 9, changes: { SIM_LADDER_MAX_HYPE: '0.5' } }), {
    kind: 'event', label: 'settings', event: 'settings_changed', time: 1700000000, timeIso: '2023-11-14T22:13:20.000Z', block: 9, changes: { SIM_LADDER_MAX_HYPE: '0.5' },
  });
  assert.deepEqual(K.failedRecord({ label: 'organic', step: 'noise', role: 'noise', wallet: 'trader1', address: TRADER, what: 'swap', tx: txOf(12), block: 12, time: 1012, error: 'reverted' }), {
    kind: 'failed', label: 'organic', id: null, step: 'noise', role: 'noise', wallet: 'trader1', address: TRADER.toLowerCase(), what: 'swap', tx: txOf(12), block: 12, time: 1012, timeIso: '1970-01-01T00:16:52.000Z', error: 'reverted',
  });
});

test('the CSV: the swap records only, one a row, with the trigger as JSON in a quoted cell', () => {
  const records = fixtureRecords();
  const lines = K.csvOf(records).trimEnd().split('\n');
  assert.equal(lines[0], K.CSV_COLUMNS.join(','));
  assert.equal(lines.length - 1, records.filter((r) => r.kind === 'swap').length);
  const rt = lines.find((l) => l.includes(',RT1,quiet_buy,'));
  assert.ok(rt.endsWith(',false,false,false,"{""activationId"":""A1"",""holdSec"":90,""quietForMin"":10,""deferredBy"":null}"'), rt);
  assert.ok(lines[1].startsWith(`1,organic,,launch,launch,trader1,${OWNER},buy,${txOf(1)},1,1001,`), lines[1]);
});

test('the summary: counts by label and step, each episode with its buys and end, each round trip with its activation and sell, each activation with its round trips and stop', () => {
  const s = K.summarize({ records: fixtureRecords(), run: RUN });
  assert.deepEqual([s.scenario, s.startAt], ['fixture', 1000]);
  assert.deepEqual(s.counts, {
    records: 23, swaps: 14, approvals: 1, events: 8, failed: 0,
    byLabel: { organic: 7, quiet_round_trip: 4, dump_support_ladder: 3 },
    byStep: { launch: 1, pump: 1, quiet_buy: 2, quiet_sell: 2, dump: 2, ladder_buy_1: 2, ladder_buy_2: 1, follower: 1, recovery: 1, noise: 1 },
    endReasons: { followed: 1, max_buys: 1 },
    activateReasons: { quiet: 1, low_volume: 1 },
    stopSides: { sell: 1, buy: 1 },
  });
  assert.deepEqual(s.episodes.map((e) => [e.id, e.buys, e.spentHype, e.endReason, e.followerTx]), [['E1', 2, '0.2', 'followed', txOf(500)], ['E2', 1, '0.1', 'max_buys', null]]);
  assert.deepEqual(s.episodes[0].buyTxs, [txOf(152), txOf(452)]);
  assert.deepEqual(s.roundTrips, [
    { id: 'RT1', activationId: 'A1', buyTx: txOf(10), sellTx: txOf(100), hypeIn: '0.137', hypeOut: '0.128', tokens: '555.5', holdSec: 90, heldSec: 90, deferredBy: null, afterStop: false },
    { id: 'RT2', activationId: 'A2', buyTx: txOf(506), sellTx: txOf(626), hypeIn: '0.1', hypeOut: '0.09', tokens: '300.0', holdSec: 120, heldSec: 120, deferredBy: null, afterStop: true },
  ]);
  assert.deepEqual(s.activations[0], {
    id: 'A1', reason: 'quiet', activatedAt: 1009, activateBlock: 9, quietForMin: 7 / 60, outsideVolumeHype: 0.097 + 9.7, lastOutsideSwapTx: txOf(2),
    roundTrips: ['RT1'], stoppedAt: 1151,
    stoppedBy: { tx: txOf(150), wallet: 'trader1', address: TRADER.toLowerCase(), side: 'sell', hype: 6, block: 150, time: 1150 }, holdingAtStop: null,
  });
  assert.deepEqual(s.activations.map((a) => [a.id, a.reason, a.roundTrips, a.stoppedBy && a.stoppedBy.side, a.holdingAtStop]), [['A1', 'quiet', ['RT1'], 'sell', null], ['A2', 'low_volume', ['RT2'], 'buy', 'RT2']]);
  // An activation the run ended in, with no stop.
  const open = K.summarize({ records: fixtureRecords().filter((r) => !(r.event === 'quiet_stop' && r.id === 'A2')), run: RUN });
  assert.deepEqual([open.activations[1].stoppedAt, open.activations[1].stoppedBy, open.activations[1].holdingAtStop, open.counts.stopSides], [null, null, null, { sell: 1 }]);
});

test('the writer: each record on its own JSONL line at once, numbered; then the CSV and the summary, and a copy of the run that the next run keeps; readKey reads them back', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-key-'));
  try {
    const w = K.createKeyWriter({ dir });
    const [a, b] = fixtureRecords().map(({ seq, ...r }) => r);
    assert.equal(w.append(a).seq, 1);
    assert.equal(fs.readFileSync(w.file, 'utf8').split('\n').filter(Boolean).length, 1);
    w.append({ ...b, trigger: { amountWei: 10n ** 18n } });
    const summary = w.finish({ ...RUN, token: '0xABCDEF0123456789abcdef0123456789abcdef01' });
    assert.deepEqual([summary.counts.swaps, summary.archive], [2, 'support-runs/1-abcdef01']);
    const back = K.readKey({ dir });
    assert.deepEqual(back.records.map((r) => [r.seq, r.step]), [[1, 'launch'], [2, 'pump']]);
    assert.equal(back.records[1].trigger.amountWei, '1000000000000000000');
    assert.equal(back.summary.counts.swaps, 2);
    assert.ok(fs.readFileSync(path.join(dir, K.KEY_FILES.csv), 'utf8').startsWith('seq,label,'));
    // A new writer starts a new key; the earlier run's copy stays, whole.
    K.createKeyWriter({ dir });
    assert.equal(fs.readFileSync(path.join(dir, K.KEY_FILES.key), 'utf8'), '');
    const kept = K.readKey({ dir: path.join(dir, 'support-runs', '1-abcdef01') });
    assert.deepEqual([kept.records.length, kept.summary.archive], [2, 'support-runs/1-abcdef01']);
    assert.ok(fs.existsSync(path.join(dir, 'support-runs', '1-abcdef01', K.KEY_FILES.csv)));
    // A run with no token (the in-memory pool) is kept as "memory".
    assert.equal(K.createKeyWriter({ dir }).finish(RUN).archive, 'support-runs/1-memory');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'support-key-'));
  try {
    assert.throws(() => K.readKey({ dir: empty }), /support-key\.jsonl does not exist yet: run scripts\/fork-sim\/supportSim\.js first$/);
  } finally {
    fs.rmSync(empty, { recursive: true, force: true });
  }
});
```

In `test/supportSimLogic.test.js`, replace the `PURE` line with:

```js
const PURE = ['scripts/fork-sim/supportLogic.js', 'scripts/fork-sim/supportScenario.js', 'scripts/fork-sim/supportKey.js'];
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportKey.test.js test/supportSimLogic.test.js`
Expected: FAIL: `Error: Cannot find module '../scripts/fork-sim/supportKey'`. The purity test fails too.

- [ ] **Step 3: Write the implementation**

Create `scripts/fork-sim/supportKey.js`:

```js
'use strict';
// The support sim's answer key (README.md, "supportSim.js"): one record for every transaction the sim
// sends and every bot decision, labelled with the pattern behind it, so the owner's detector can score
// itself against the chain. The builders are pure; the writer only writes files (out/ by default).
//
//   out/support-key.jsonl    one JSON record a line, in the order things happened
//   out/support-key.csv      the swap records only, one a row
//   out/support-summary.json the run: fork, token, block range, settings, counts, episodes, round trips,
//                            and the bot's activations
//   out/support-runs/<fromBlock>-<token>/  a copy of the three, kept when the next run starts a new key
const fs = require('node:fs');
const path = require('node:path');
const { formatEther, parseEther } = require('ethers');
const { OUT_DIR } = require('./config');
const { LABELS, isOutsideSwap, isOutsideBuy } = require('./supportLogic');

const KEY_FILES = Object.freeze({ key: 'support-key.jsonl', csv: 'support-key.csv', summary: 'support-summary.json', check: 'support-check.json' });

const big = (k, v) => (typeof v === 'bigint' ? v.toString() : v);
const iso = (time) => new Date(time * 1000).toISOString();

// One swap. fill: { tx, block, time, side, address, hypeRaw, tokensRaw, poolQuoteRaw, feeRaw }; prices
// in HYPE per token; bots and outsideMinHype say whether the swap counts as an outside swap (it stops
// the bot) and an outside buy (it follows a ladder buy).
function swapRecord({ label, id = null, step, role, wallet, fill, priceBefore, priceAfter, outsideMinHype, bots, trigger = null }) {
  const buy = fill.side === 'buy';
  const address = String(fill.address).toLowerCase();
  const poolQuoteHype = formatEther(fill.poolQuoteRaw);
  return {
    kind: 'swap', label, id, step, role, wallet, address, side: fill.side,
    tx: fill.tx, block: fill.block, time: fill.time, timeIso: iso(fill.time),
    hypeIn: buy ? formatEther(fill.hypeRaw) : '0.0',
    hypeOut: buy ? '0.0' : formatEther(fill.hypeRaw),
    tokensIn: buy ? '0.0' : formatEther(fill.tokensRaw),
    tokensOut: buy ? formatEther(fill.tokensRaw) : '0.0',
    poolQuoteHype,
    hookFeeHype: fill.feeRaw === null || fill.feeRaw === undefined ? null : formatEther(fill.feeRaw),
    priceBefore, priceAfter,
    dust: Number(poolQuoteHype) < outsideMinHype,
    outsideSwap: isOutsideSwap({ side: fill.side, trader: address, poolQuoteHype: Number(poolQuoteHype) }, { bots, outsideMinHype }),
    outsideBuy: isOutsideBuy({ side: fill.side, trader: address, poolQuoteHype: Number(poolQuoteHype) }, { bots, outsideMinHype }),
    trigger,
  };
}

// An approval the sim sent before a sell (the router may then spend the wallet's tokens).
function approveRecord({ label, id = null, role, wallet, address, tx, block, time }) {
  return { kind: 'approve', label, id, role, wallet, address: String(address).toLowerCase(), tx, block, time, timeIso: iso(time) };
}

// A transaction the sim sent that the chain reverted (what: 'approve' or 'swap'). It moved nothing,
// and the run stopped right after it.
function failedRecord({ label, id = null, step, role, wallet, address, what, tx, block, time, error }) {
  return { kind: 'failed', label, id, step, role, wallet, address: String(address).toLowerCase(), what, tx, block, time, timeIso: iso(time), error };
}

// A bot decision that is not a transaction: an episode's opening or end, the bot's activation or stop
// (supportLogic's events).
function eventRecord(e) {
  const { now, spentWei, ...rest } = e;
  return { kind: 'event', ...rest, time: now, timeIso: iso(now), ...(spentWei === undefined ? {} : { spentHype: formatEther(spentWei) }) };
}

// A scenario's `set`: the settings from here on.
function settingsRecord({ time, block, changes }) {
  return { kind: 'event', label: 'settings', event: 'settings_changed', time, timeIso: iso(time), block, changes };
}

const CSV_COLUMNS = Object.freeze([
  'seq', 'label', 'id', 'step', 'role', 'wallet', 'address', 'side', 'tx', 'block', 'time', 'timeIso', 'hypeIn', 'hypeOut',
  'tokensIn', 'tokensOut', 'poolQuoteHype', 'hookFeeHype', 'priceBefore', 'priceAfter', 'dust', 'outsideSwap', 'outsideBuy', 'trigger',
]);

function csvCell(v) {
  if (v === null || v === undefined) return '';
  const s = typeof v === 'object' ? JSON.stringify(v, big) : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// The swap records as CSV (the trigger as JSON in its cell).
function csvOf(records) {
  const rows = records.filter((r) => r.kind === 'swap').map((r) => CSV_COLUMNS.map((c) => csvCell(r[c])).join(','));
  return `${[CSV_COLUMNS.join(','), ...rows].join('\n')}\n`;
}

const sumHype = (list) => formatEther(list.reduce((a, x) => a + parseEther(x), 0n));
const countBy = (list, f) => list.reduce((m, r) => ({ ...m, [f(r)]: (m[f(r)] || 0) + 1 }), {});

// The run's summary: `run` (fork, token, blocks, settings, startAt; the runner's) plus counts, episodes,
// round trips and the bot's activations, all read from the records.
function summarize({ records, run }) {
  const swaps = records.filter((r) => r.kind === 'swap');
  const events = records.filter((r) => r.kind === 'event');
  const episodes = events.filter((e) => e.event === 'episode_open').map((o) => {
    const end = events.find((e) => e.event === 'episode_end' && e.id === o.id) || null;
    const buys = swaps.filter((w) => w.label === LABELS.ladder && w.id === o.id);
    return {
      id: o.id, openedAt: o.time, openBlock: o.block, h24: o.h24, h24MinuteTime: o.h24MinuteTime, h24Tx: o.h24Tx === undefined ? null : o.h24Tx,
      triggerLevel: o.triggerLevel, priceAtOpen: o.price, drawdownPctAtOpen: o.drawdownPct,
      buys: buys.length, buyTxs: buys.map((w) => w.tx), spentHype: sumHype(buys.map((w) => w.hypeIn)),
      endReason: end ? end.reason : null, endedAt: end ? end.time : null, followerTx: end ? end.followerTx : null,
    };
  });
  const roundTrips = [...new Set(swaps.filter((w) => w.label === LABELS.quiet).map((w) => w.id))].map((id) => {
    const buy = swaps.find((w) => w.id === id && w.step === 'quiet_buy');
    const sell = swaps.find((w) => w.id === id && w.step === 'quiet_sell') || null;
    return {
      id, activationId: buy.trigger.activationId, buyTx: buy.tx, sellTx: sell ? sell.tx : null, hypeIn: buy.hypeIn, hypeOut: sell ? sell.hypeOut : null, tokens: buy.tokensOut,
      holdSec: buy.trigger.holdSec, heldSec: sell ? sell.time - buy.time : null, deferredBy: sell ? sell.trigger.deferredBy : null,
      afterStop: sell ? sell.trigger.afterStop : null,
    };
  });
  // Behaviour 1's switch: each activation, the round trips it started, and the outside swap that stopped it.
  const activations = events.filter((e) => e.event === 'quiet_activate').map((a) => {
    const stop = events.find((e) => e.event === 'quiet_stop' && e.id === a.id) || null;
    return {
      id: a.id, reason: a.reason, activatedAt: a.time, activateBlock: a.block, quietForMin: a.quietForMin, outsideVolumeHype: a.outsideVolumeHype,
      lastOutsideSwapTx: a.lastOutsideSwapTx, roundTrips: roundTrips.filter((rt) => rt.activationId === a.id).map((rt) => rt.id),
      stoppedAt: stop ? stop.time : null, stoppedBy: stop ? stop.stoppedBy : null, holdingAtStop: stop ? stop.holding : null,
    };
  });
  return {
    ...run,
    counts: {
      records: records.length, swaps: swaps.length, approvals: records.filter((r) => r.kind === 'approve').length, events: events.length,
      failed: records.filter((r) => r.kind === 'failed').length,
      byLabel: countBy(swaps, (w) => w.label), byStep: countBy(swaps, (w) => w.step),
      endReasons: countBy(episodes.filter((e) => e.endReason), (e) => e.endReason),
      activateReasons: countBy(activations, (a) => a.reason),
      stopSides: countBy(activations.filter((a) => a.stoppedBy), (a) => a.stoppedBy.side),
    },
    episodes, roundTrips, activations,
  };
}

// Writes the key as the run goes: append() numbers each record (seq) and adds its line to the JSONL at
// once, so a run that stops halfway still leaves what it did; finish(run) writes the CSV and the
// summary, and keeps a copy of all three in support-runs/<fromBlock>-<token>/ (the summary's
// `archive`): the next run's writer empties the JSONL, and its chain may still be read.
function createKeyWriter({ dir = OUT_DIR } = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, KEY_FILES.key);
  fs.writeFileSync(file, '');
  const records = [];
  return {
    file, records,
    append(record) {
      const r = { seq: records.length + 1, ...record };
      records.push(r);
      fs.appendFileSync(file, `${JSON.stringify(r, big)}\n`);
      return r;
    },
    finish(run) {
      const archive = `support-runs/${run.fromBlock}-${run.token ? String(run.token).toLowerCase().slice(2, 10) : 'memory'}`;
      const summary = summarize({ records, run: { ...run, archive } });
      const kept = path.join(dir, ...archive.split('/'));
      fs.mkdirSync(kept, { recursive: true });
      for (const d of [dir, kept]) {
        fs.writeFileSync(path.join(d, KEY_FILES.csv), csvOf(records));
        fs.writeFileSync(path.join(d, KEY_FILES.summary), `${JSON.stringify(summary, big, 2)}\n`);
      }
      fs.copyFileSync(file, path.join(kept, KEY_FILES.key));
      return summary;
    },
  };
}

// The key and summary a run left in `dir`.
function readKey({ dir = OUT_DIR } = {}) {
  const at = (name) => path.join(dir, name);
  for (const name of [KEY_FILES.key, KEY_FILES.summary]) {
    if (!fs.existsSync(at(name))) throw new Error(`${path.relative(process.cwd(), at(name))} does not exist yet: run scripts/fork-sim/supportSim.js first`);
  }
  const records = fs.readFileSync(at(KEY_FILES.key), 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
  return { records, summary: JSON.parse(fs.readFileSync(at(KEY_FILES.summary), 'utf8')) };
}

module.exports = { KEY_FILES, CSV_COLUMNS, swapRecord, approveRecord, failedRecord, eventRecord, settingsRecord, csvOf, summarize, createKeyWriter, readKey };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportKey.test.js test/supportSimLogic.test.js`
Expected: PASS, 39 tests (5 + 34).

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportKey.js test/supportKey.test.js test/supportSimLogic.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): the support sim's answer key: labelled records, CSV and a summary

Every swap, approval, reverted transaction and bot decision becomes one JSONL record, written the
moment it happens, so a run that stops halfway still leaves what it did. A swap record carries the
label, the id, the step, the wallet, the tx, the block and time, both sides' amounts, the pool-side
HYPE, the prices before and after, whether it is an outside swap and an outside buy, and the trigger
values. The bot's activations and stops are records too, and the summary lists each activation with
its reason, its round trips and the outside swap that stopped it. The CSV and the summary serve a
detector that reads files. Each run's three files are also kept in out/support-runs/, so the next run on the
same fork does not lose them.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 9: The key against the chain

**Files:**
- Modify: `scripts/fork-sim/supportKey.js` (the `supportLogic` line; insert `checkKey` above `module.exports`; replace `module.exports`)
- Modify: `test/supportKey.test.js` (append a section)

**Interfaces:**
- Consumes: Task 8's records and `summarize`; the summary's `startAt` (the quiet clock's start when no outside swap came yet), `bots` and `settings` (the run's at its start), and the key's `settings_changed` records; `SETTINGS` and `readSettings` (Task 2); the `quiet_activate` and `quiet_stop` records (Task 4's events).
- Produces: `checkKey({ records, summary, chainSwaps })` → `[{ name, ok, detail }]`. `chainSwaps` is `readback.js` `readSwapLogs`' swaps (`{ block, tx, trader, side, quoteRaw }`), each with its block's `time`.
  - 12 integrity checks, on every run. Each passes when the run has none of what it checks (no round trip, no episode, no activation).
  - The coverage checks, only when `summary.expect` names them (the scenario's `expect`): one each for `labels`, `endReasons`, `episodes`, `activateReasons` and `stopSides`, and one for `stopWhileHolding` when it is true. The default scenario names `labels`, `endReasons`, `activateReasons`, `stopSides` and `stopWhileHolding: true`, so its run has 17; the window scenario names `labels`, `endReasons` and `episodes`, so its run has 15.

- [ ] **Step 1: Write the failing tests**

Append to `test/supportKey.test.js`:

```js
// ---- Task 9: the key against the chain ----

// What readSwapLogs would read for the fixture's swaps, each with its block's time.
const chainOf = (records) => records.filter((r) => r.kind === 'swap').map((w) => ({ block: w.block, tx: w.tx, trader: w.address, side: w.side, quoteRaw: parseEther(w.poolQuoteHype), time: w.time }));
const failed = (records, chain = chainOf(records), run = RUN) => K.checkKey({ records, summary: K.summarize({ records, run }), chainSwaps: chain }).filter((c) => !c.ok).map((c) => c.name);

test('checkKey passes a key that matches its chain: 12 integrity checks, and no coverage check when the scenario expects nothing', () => {
  const records = fixtureRecords();
  const results = K.checkKey({ records, summary: K.summarize({ records, run: RUN }), chainSwaps: chainOf(records) });
  assert.equal(results.length, 12);
  assert.deepEqual(results.filter((c) => !c.ok), []);
});

test('checkKey catches a swap the key misses or holds twice, a swap the chain lacks, and a wrong trader, side, block, time or amount', () => {
  const records = fixtureRecords();
  const chain = chainOf(records);
  const ONCE = 'every swap on chain in the run\'s blocks has exactly one key record';
  const SAME = 'trader (tx.from), side, block, time and pool-side HYPE match the chain';
  assert.deepEqual(failed(records, [...chain, { ...chain[1], tx: txOf(9999) }]), [ONCE]);
  assert.deepEqual(failed(records.filter((r) => r.step !== 'noise'), chain), [ONCE]);
  assert.deepEqual(failed(records, chain.filter((c) => c.block !== 800)), ['every swap in the key is on chain']);
  assert.deepEqual(failed([...records, records.find((r) => r.step === 'noise')]), [ONCE]);
  for (const wrong of [{ trader: BOT }, { side: 'sell' }, { block: 801 }, { time: 1801 }, { quoteRaw: 1n }]) {
    assert.deepEqual(failed(records, chain.map((c) => (c.block === 800 ? { ...c, ...wrong } : c))), [SAME], JSON.stringify(wrong, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  }
});

test('checkKey catches a round trip that sold another amount, too early or not at all, and one inside an episode', () => {
  const TRIP = 'each quiet round trip sold exactly the tokens its buy got, after its hold, from the bot wallet';
  const STOPS = 'every stop names the first outside swap after its activation, as the key has it, and the round trip holding then, and every activation met by an outside swap stopped';
  const INSIDE = 'no quiet round-trip swap lands inside an open ladder episode';
  const isSell1 = (r) => r.id === 'RT1' && r.step === 'quiet_sell';
  const withSell = (change) => fixtureRecords().map((r) => (isSell1(r) ? { ...r, ...change } : r));
  assert.deepEqual(failed(withSell({ tokensIn: '555.4' })), [TRIP]);
  assert.deepEqual(failed(withSell({ time: 1099 })), [TRIP]);
  // RT1 never sold, so it still held at A1's stop, which says nothing held.
  const noSell = fixtureRecords().filter((r) => !isSell1(r));
  assert.deepEqual(failed(noSell), [TRIP, STOPS]);
  const late = withSell({ time: 1300 });
  assert.deepEqual(failed(late, chainOf(late)), [INSIDE]);
});

test('checkKey catches an episode left open or opened above its level, the ladder\'s rules broken, a buy past the stop, and a run that did not complete', () => {
  const OPEN = 'every episode opened at or below its trigger level, and ended';
  const LADDER = 'ladder buys are SIM_FOLLOW_WAIT_MIN apart, and the only outside buy inside an episode is the follower that ended it';
  const STOP = 'no ladder buy at or past the deepest-drop stop (SIM_LADDER_STOP_BELOW_PCT, when it is on)';
  assert.deepEqual(failed(fixtureRecords().filter((r) => !(r.event === 'episode_end' && r.id === 'E2'))), [OPEN]);
  assert.deepEqual(failed(fixtureRecords().map((r) => (r.event === 'episode_open' && r.id === 'E1' ? { ...r, price: 2 } : r))), [OPEN]);
  const early = fixtureRecords().map((r) => (r.step === 'ladder_buy_2' ? { ...r, time: 1300 } : r));
  assert.deepEqual(failed(early, chainOf(early)), [LADDER]);
  const crowd = fixtureRecords().map((r) => (r.step === 'noise' ? { ...r, outsideBuy: true } : r));
  assert.deepEqual(failed(crowd), [LADDER]);
  const atStop = (drawdownPct) => fixtureRecords().map((r) => (r.step === 'ladder_buy_2' ? { ...r, trigger: { ...r.trigger, drawdownPct, stopBelowPct: 50 } } : r));
  assert.deepEqual(failed(atStop(50)), [STOP]);
  assert.deepEqual(failed(atStop(49.9)), []);
  assert.deepEqual(failed(fixtureRecords(), chainOf(fixtureRecords()), { ...RUN, complete: false, error: 'boom' }), ['the run completed']);
});

test('the coverage checks run only for what the scenario expects: an organic-only key checks out, a missing label, end reason or episode does not', () => {
  const LABELS_X = 'the run has swaps of every label the scenario expects';
  const ENDS_X = 'the ladder episodes ended with every reason the scenario expects';
  const COUNT_X = 'the run opened as many ladder episodes as the scenario expects';
  // False-alarm data: organic trades only, no expect.
  const organicOnly = fixtureRecords().filter((r) => r.label === 'organic');
  assert.deepEqual(failed(organicOnly), []);
  const run = { ...RUN, expect: { labels: ['organic', 'quiet_round_trip', 'dump_support_ladder'], endReasons: ['followed', 'max_buys'], episodes: 2 } };
  const records = fixtureRecords();
  assert.equal(K.checkKey({ records, summary: K.summarize({ records, run }), chainSwaps: chainOf(records) }).length, 15);
  assert.deepEqual(failed(records, undefined, run), []);
  const swapEnd = (reason) => fixtureRecords().map((r) => (r.event === 'episode_end' && r.id === 'E2' ? { ...r, reason } : r));
  assert.deepEqual(failed(swapEnd('recovered'), undefined, run), [ENDS_X]);
  assert.deepEqual(failed(organicOnly, undefined, run), [LABELS_X, ENDS_X, COUNT_X]);
});

test('checkKey catches a round trip outside its activation\'s span, a stop that names another swap or none or describes it wrongly, and an activation the swaps or the run\'s settings do not bear out', () => {
  const SPAN = 'every quiet round trip\'s buy lies inside an active span of its own activation, which ends at the first outside swap after it (its sell may come after the stop, and says so)';
  const STOPS = 'every stop names the first outside swap after its activation, as the key has it, and the round trip holding then, and every activation met by an outside swap stopped';
  const ACTS = 'every activation came while the bot was stopped, under the run\'s settings, and its reason and values agree with the key\'s swaps';
  const change = (match, f) => fixtureRecords().map((r) => (match(r) ? f(r) : r));
  const trigger = (id, step, t) => change((r) => r.id === id && r.step === step, (r) => ({ ...r, trigger: { ...r.trigger, ...t } }));
  const reseq = (list) => list.map(({ seq, ...r }, i) => ({ seq: i + 1, ...r }));
  // RT2's buy came after A1's stop, and A2's before RT1's buy; RT2's sell, after the recovery that stopped A2, says it came before.
  assert.deepEqual(failed(trigger('RT2', 'quiet_buy', { activationId: 'A1' })), [SPAN]);
  assert.deepEqual(failed(trigger('RT1', 'quiet_buy', { activationId: 'A2' })), [SPAN]);
  assert.deepEqual(failed(trigger('RT2', 'quiet_sell', { afterStop: false })), [SPAN]);
  // RT2 bought after the recovery, the outside swap that stops A2, though A2's stop record comes later: the
  // span ends at the swap, not at the record.
  const lateBuy = fixtureRecords().map(({ seq, ...r }) => r);
  const buy2 = lateBuy.splice(lateBuy.findIndex((r) => r.id === 'RT2' && r.step === 'quiet_buy'), 1)[0];
  lateBuy.splice(lateBuy.findIndex((r) => r.step === 'recovery') + 1, 0, { ...buy2, block: 601, time: 1601, trigger: { ...buy2.trigger, holdSec: 60 } });
  Object.assign(lateBuy.find((r) => r.id === 'RT2' && r.step === 'quiet_sell'), { block: 690, time: 1690 });
  Object.assign(lateBuy.find((r) => r.event === 'quiet_stop' && r.id === 'A2'), { holding: null });
  const lateKey = reseq(lateBuy);
  assert.deepEqual(failed(lateKey, chainOf(lateKey)), [SPAN]);
  // A1's stop names the follower, not the dump; A2 met the recovery and has no stop (and RT2's sell, after
  // the recovery, says the bot had not stopped).
  assert.deepEqual(failed(change((r) => r.event === 'quiet_stop' && r.id === 'A1', (r) => ({ ...r, stoppedBy: { ...r.stoppedBy, tx: txOf(500) } }))), [STOPS]);
  assert.deepEqual(failed(fixtureRecords().filter((r) => !(r.event === 'quiet_stop' && r.id === 'A2'))), [STOPS]);
  const unstopped = trigger('RT2', 'quiet_sell', { afterStop: false }).filter((r) => !(r.event === 'quiet_stop' && r.id === 'A2'));
  assert.deepEqual(failed(unstopped), [SPAN, STOPS]);
  // A1's stop names the dump, but with another wallet, size, block or time than the key's record of it.
  for (const wrong of [{ wallet: 'trader9' }, { hype: 99 }, { block: 1 }, { time: 1 }]) {
    assert.deepEqual(failed(change((r) => r.event === 'quiet_stop' && r.id === 'A1', (r) => ({ ...r, stoppedBy: { ...r.stoppedBy, ...wrong } }))), [STOPS], JSON.stringify(wrong));
  }
  // The round trip holding at a stop: none at A1's (RT1 had sold), RT2 at A2's.
  assert.deepEqual(failed(change((r) => r.event === 'quiet_stop' && r.id === 'A1', (r) => ({ ...r, holding: 'RT2' }))), [STOPS]);
  assert.deepEqual(failed(change((r) => r.event === 'quiet_stop' && r.id === 'A2', (r) => ({ ...r, holding: null }))), [STOPS]);
  // With no stop, A1 was still active when A2 came.
  assert.deepEqual(failed(fixtureRecords().filter((r) => !(r.event === 'quiet_stop' && r.id === 'A1'))), [STOPS, ACTS]);
  // A2 was 5 s quiet, under SIM_QUIET_MIN (6 s): 'quiet' is wrong. A1's volume left out the launch, and its last outside swap is the pump.
  assert.deepEqual(failed(change((r) => r.event === 'quiet_activate' && r.id === 'A2', (r) => ({ ...r, reason: 'quiet' }))), [ACTS]);
  assert.deepEqual(failed(change((r) => r.event === 'quiet_activate' && r.id === 'A1', (r) => ({ ...r, outsideVolumeHype: 9.7 }))), [ACTS]);
  assert.deepEqual(failed(change((r) => r.event === 'quiet_activate' && r.id === 'A1', (r) => ({ ...r, lastOutsideSwapTx: txOf(1) }))), [ACTS]);
  // A bigger follower: 0.6 HYPE in A2's window is not low volume, so A2 had no reason to activate.
  const bigFollower = change((r) => r.step === 'follower', (r) => ({ ...r, poolQuoteHype: '0.6' }));
  assert.deepEqual(failed(bigFollower, chainOf(bigFollower)), [ACTS]);
  // A1 says it decided under SIM_QUIET_MIN 3 s; the run's was 6 s. Its reason would be the same.
  assert.deepEqual(failed(change((r) => r.event === 'quiet_activate' && r.id === 'A1', (r) => ({ ...r, quietMinSetting: 0.05 }))), [ACTS]);
  // A set before A2 (SIM_LOW_VOLUME_HYPE 0.6): A2 must have decided under it.
  const withSet = (lowVolumeHype) => {
    const list = fixtureRecords().map(({ seq, ...r }) => (r.event === 'quiet_activate' && r.id === 'A2' ? { ...r, lowVolumeHype } : r));
    list.splice(list.findIndex((r) => r.event === 'quiet_activate' && r.id === 'A2'), 0, K.settingsRecord({ time: 1502, block: 502, changes: { SIM_LOW_VOLUME_HYPE: '0.6' } }));
    return reseq(list);
  };
  assert.deepEqual(failed(withSet(0.6)), []);
  assert.deepEqual(failed(withSet(0.5)), [ACTS]);
});

test('the switch\'s coverage checks run only for what the scenario expects: both reasons, both sides, a stop during a hold', () => {
  const TRIP = 'each quiet round trip sold exactly the tokens its buy got, after its hold, from the bot wallet';
  const REASONS_X = 'the bot activated for every reason the scenario expects';
  const SIDES_X = 'an outside swap of every side the scenario expects stopped the bot';
  const HOLD_X = 'a stop landed while a quiet round trip held its tokens, and that round trip sold after it';
  const run = { ...RUN, expect: { activateReasons: ['quiet', 'low_volume'], stopSides: ['sell', 'buy'], stopWhileHolding: true } };
  const records = fixtureRecords();
  assert.equal(K.checkKey({ records, summary: K.summarize({ records, run }), chainSwaps: chainOf(records) }).length, 15);
  assert.deepEqual(failed(records, undefined, run), []);
  // stopWhileHolding: false checks nothing.
  const noHold = { ...RUN, expect: { stopWhileHolding: false } };
  assert.equal(K.checkKey({ records, summary: K.summarize({ records, run: noHold }), chainSwaps: chainOf(records) }).length, 12);
  // Without A2: no low-volume activation, no stop by a buy, no stop during a hold.
  assert.deepEqual(failed(records.filter((r) => r.id !== 'A2' && r.id !== 'RT2'), undefined, run), [REASONS_X, SIDES_X, HOLD_X]);
  // RT2 never sold: the stop came during its hold, but no sell after it.
  assert.deepEqual(failed(records.filter((r) => !(r.id === 'RT2' && r.step === 'quiet_sell')), undefined, run), [TRIP, HOLD_X]);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportKey.test.js`
Expected: FAIL in the seven new tests: `TypeError: K.checkKey is not a function`. The five earlier tests pass.

- [ ] **Step 3: Write the implementation**

In `scripts/fork-sim/supportKey.js`, replace the `supportLogic` line:

```js
const { LABELS, isOutsideSwap, isOutsideBuy } = require('./supportLogic');
```

with:

```js
const { SETTINGS, LABELS, readSettings, isOutsideSwap, isOutsideBuy } = require('./supportLogic');
```

Insert above `module.exports` in `scripts/fork-sim/supportKey.js`:

```js
// ---- The key against the chain (Task 9) ----

// Every check of supportCheck.js, as { name, ok, detail }. chainSwaps: readback.js readSwapLogs' swaps
// for the summary's blocks ({ block, tx, trader (tx.from), side, quoteRaw }), each with its block's time.
// The integrity checks run on every run, and pass when there is nothing of their kind (a scenario of
// organic trades only checks out). The coverage checks run only for what summary.expect (the
// scenario's `expect`) names.
function checkKey({ records, summary, chainSwaps }) {
  const results = [];
  const check = (name, ok, detail) => results.push({ name, ok: Boolean(ok), detail });
  const swaps = records.filter((r) => r.kind === 'swap');
  const lower = (h) => String(h).toLowerCase();
  const keyed = new Map();
  for (const w of swaps) keyed.set(lower(w.tx), [...(keyed.get(lower(w.tx)) || []), w]);
  const onChain = new Set(chainSwaps.map((c) => lower(c.tx)));
  const few = (list) => list.slice(0, 5).join(', ');

  check('the run completed', summary.complete === true, summary.error || 'complete');
  const notOnce = chainSwaps.filter((c) => (keyed.get(lower(c.tx)) || []).length !== 1).map((c) => c.tx);
  check('every swap on chain in the run\'s blocks has exactly one key record', notOnce.length === 0, notOnce.length ? `${notOnce.length}: ${few(notOnce)}` : `${chainSwaps.length} swaps`);
  const missing = swaps.filter((w) => !onChain.has(lower(w.tx))).map((w) => w.tx);
  check('every swap in the key is on chain', missing.length === 0, missing.length ? `${missing.length}: ${few(missing)}` : `${swaps.length} swaps`);
  const differ = chainSwaps.filter((c) => {
    const [w] = keyed.get(lower(c.tx)) || [];
    return w && (w.address !== lower(c.trader) || w.side !== c.side || w.block !== c.block || w.time !== c.time || w.poolQuoteHype !== formatEther(c.quoteRaw));
  }).map((c) => c.tx);
  check('trader (tx.from), side, block, time and pool-side HYPE match the chain', differ.length === 0, differ.length ? few(differ) : 'all match');

  const badOpen = summary.episodes.filter((e) => !(e.priceAtOpen <= e.triggerLevel) || e.endReason === null).map((e) => e.id);
  check('every episode opened at or below its trigger level, and ended', badOpen.length === 0, badOpen.length ? badOpen : `${summary.episodes.length} episodes`);

  const byTx = new Map(swaps.map((w) => [lower(w.tx), w]));
  const bots = (summary.bots || []).map(lower);
  const badTrips = summary.roundTrips.filter((rt) => {
    const buy = byTx.get(lower(rt.buyTx));
    const sell = rt.sellTx ? byTx.get(lower(rt.sellTx)) : null;
    return !sell || sell.tokensIn !== buy.tokensOut || sell.time - buy.time < buy.trigger.holdSec || sell.address !== buy.address || !bots.includes(buy.address);
  }).map((rt) => rt.id);
  check('each quiet round trip sold exactly the tokens its buy got, after its hold, from the bot wallet', badTrips.length === 0,
    badTrips.length ? badTrips : `${summary.roundTrips.length} round trips`);

  const spans = summary.episodes.map((e) => ({ id: e.id, from: e.openedAt, to: e.endedAt === null ? Infinity : e.endedAt }));
  const inside = swaps.filter((w) => w.label === LABELS.quiet && spans.some((sp) => w.time > sp.from && w.time < sp.to)).map((w) => `${w.id} ${w.step}`);
  check('no quiet round-trip swap lands inside an open ladder episode', inside.length === 0, inside.length ? inside : 'none');

  const badLadders = [];
  for (const e of summary.episodes) {
    const buys = swaps.filter((w) => w.label === LABELS.ladder && w.id === e.id);
    for (let i = 1; i < buys.length; i += 1) {
      if (buys[i].time - buys[i - 1].time < buys[i].trigger.followWaitMin * 60) badLadders.push(`${e.id}: ${buys[i].step} came early`);
    }
    const outside = swaps.filter((w) => w.outsideBuy && w.time > e.openedAt && w.time <= (e.endedAt === null ? Infinity : e.endedAt)).map((w) => w.tx);
    const want = e.endReason === 'followed' ? [e.followerTx] : [];
    if (JSON.stringify(outside) !== JSON.stringify(want)) badLadders.push(`${e.id}: outside buys inside ${JSON.stringify(outside)}, expected ${JSON.stringify(want)}`);
  }
  check('ladder buys are SIM_FOLLOW_WAIT_MIN apart, and the only outside buy inside an episode is the follower that ended it', badLadders.length === 0, badLadders.length ? badLadders : 'all episodes');

  const pastStop = swaps.filter((w) => w.label === LABELS.ladder && w.trigger && w.trigger.stopBelowPct > 0 && w.trigger.drawdownPct >= w.trigger.stopBelowPct).map((w) => `${w.id} ${w.step}`);
  check('no ladder buy at or past the deepest-drop stop (SIM_LADDER_STOP_BELOW_PCT, when it is on)', pastStop.length === 0, pastStop.length ? pastStop : 'none');

  // Behaviour 1's switch, from its records in the order things happened (seq). The owner's stop is the
  // first outside swap after the activation: the span, afterStop and holding are read from that swap,
  // and the stop record must name it.
  const acts = records.filter((r) => r.kind === 'event' && r.event === 'quiet_activate');
  const stops = records.filter((r) => r.kind === 'event' && r.event === 'quiet_stop');
  const stopOf = (id) => stops.find((e) => e.id === id) || null;
  const quietSwaps = swaps.filter((w) => w.label === LABELS.quiet);
  const near = (x, y) => Math.abs(Number(x) - Number(y)) <= 1e-9;
  // An outside swap for an activation: not the bot's, and at least its SIM_OUTSIDE_MIN_HYPE pool-side.
  const outsideFor = (a) => (w) => !bots.includes(w.address) && Number(w.poolQuoteHype) >= a.outsideMinHype;
  const stopSwapOf = (a) => swaps.find((w) => w.block > a.block && outsideFor(a)(w)) || null;
  const badSpans = [];
  for (const buy of quietSwaps.filter((w) => w.step === 'quiet_buy')) {
    const id = buy.trigger ? buy.trigger.activationId : null;
    const a = acts.find((e) => e.id === id) || null;
    const st = stopOf(id);
    // The span ends at the first outside swap after the activation, whatever the stop record says.
    const end = a ? stopSwapOf(a) : null;
    if (!a || !(a.seq < buy.seq) || (st && !(buy.seq < st.seq)) || (end && !(buy.seq < end.seq))) badSpans.push(`${buy.id} buy, ${id}`);
    const sell = quietSwaps.find((w) => w.id === buy.id && w.step === 'quiet_sell');
    if (sell && (!sell.trigger || sell.trigger.activationId !== id || sell.trigger.afterStop !== Boolean(end && end.seq < sell.seq))) badSpans.push(`${buy.id} sell, ${id}`);
  }
  check('every quiet round trip\'s buy lies inside an active span of its own activation, which ends at the first outside swap after it (its sell may come after the stop, and says so)', badSpans.length === 0,
    badSpans.length ? badSpans : `${acts.length} activations`);

  const badStops = stops.filter((e) => !acts.some((a) => a.id === e.id)).map((e) => `${e.id}: a stop with no activation`);
  for (const a of acts) {
    const first = stopSwapOf(a);
    const st = stopOf(a.id);
    if (!first) {
      if (st) badStops.push(`${a.id}: stopped, with no outside swap after it`);
    } else if (!st) {
      badStops.push(`${a.id}: ${first.tx} did not stop it`);
    } else {
      const by = st.stoppedBy || {};
      if (lower(by.tx) !== lower(first.tx) || by.side !== first.side || lower(by.address) !== first.address || !(st.seq > first.seq)) badStops.push(`${a.id}: stopped by ${by.tx}, the first outside swap after it is ${first.tx}`);
      else if (by.wallet !== first.wallet || !near(by.hype, first.poolQuoteHype) || by.block !== first.block || by.time !== first.time) badStops.push(`${a.id}: stoppedBy does not describe ${first.tx} as the key has it`);
      // The round trip holding then: bought before the stopping swap, and not sold before it.
      const held = quietSwaps.filter((w) => w.step === 'quiet_buy' && w.seq < first.seq).map((b) => b.id)
        .find((rt) => !quietSwaps.some((w) => w.id === rt && w.step === 'quiet_sell' && w.seq < first.seq)) || null;
      if ((st.holding || null) !== held) badStops.push(`${a.id}: holding ${st.holding}, the key says ${held}`);
    }
  }
  check('every stop names the first outside swap after its activation, as the key has it, and the round trip holding then, and every activation met by an outside swap stopped', badStops.length === 0,
    badStops.length ? badStops : `${stops.length} stops`);

  // The settings in force at a record: the run's at its start (summary.settings, readSettings' keys), then
  // each settings_changed record before it, read as the run read them.
  const nameOf = Object.fromEntries(SETTINGS.map(([name, key]) => [key, name]));
  const settingsAt = (seq) => {
    const env = {};
    for (const [key, v] of Object.entries(summary.settings || {})) if (nameOf[key]) env[nameOf[key]] = v;
    for (const r of records) if (r.kind === 'event' && r.event === 'settings_changed' && r.seq < seq) Object.assign(env, r.changes);
    return readSettings(env);
  };
  // Each activation's values again, from the swaps before it (supportLogic's activationCheck): the quiet
  // clock from the last outside swap (the sim's start when none came yet), the volume of the window up
  // to it, and the reason they give, under the settings it records, which must be the run's then.
  const badActs = [];
  acts.forEach((a, i) => {
    const prev = i > 0 ? stopOf(acts[i - 1].id) : null;
    if (i > 0 && !(prev && prev.seq < a.seq)) badActs.push(`${a.id}: came while ${acts[i - 1].id} was active`);
    const run = settingsAt(a.seq);
    const used = [a.quietMinSetting, a.lowVolumeWindowMin, a.lowVolumeHype, a.lowVolumeGapMin, a.outsideMinHype];
    const want = [run.quietMin, run.lowVolumeWindowMin, run.lowVolumeHype, run.lowVolumeGapMin, run.outsideMinHype];
    if (!used.every((v, k) => near(v, want[k]))) badActs.push(`${a.id}: decided under ${JSON.stringify(used)}; the run's settings then were ${JSON.stringify(want)}`);
    const outside = outsideFor(a);
    const before = swaps.filter((w) => w.seq < a.seq && outside(w));
    let last = null;
    for (const w of before) if (last === null || w.block > last.block) last = w;
    const since = last ? last.time : summary.startAt;
    const quietSec = a.time - since;
    const volume = before.filter((w) => w.time > a.time - a.lowVolumeWindowMin * 60 && w.time <= a.time).reduce((x, w) => x + Number(w.poolQuoteHype), 0);
    let reason = null;
    if (quietSec >= a.quietMinSetting * 60) reason = 'quiet';
    else if (quietSec >= a.lowVolumeGapMin * 60 && volume < a.lowVolumeHype) reason = 'low_volume';
    if (a.reason !== reason || a.quietSince !== since || !near(a.quietForMin, quietSec / 60) || !near(a.outsideVolumeHype, volume) || lower(a.lastOutsideSwapTx) !== lower(last ? last.tx : null)) {
      badActs.push(`${a.id}: the key says ${a.reason}, ${a.quietForMin} min quiet, ${a.outsideVolumeHype} HYPE; the swaps say ${reason}, ${quietSec / 60} min, ${volume} HYPE`);
    }
  });
  check('every activation came while the bot was stopped, under the run\'s settings, and its reason and values agree with the key\'s swaps', badActs.length === 0,
    badActs.length ? badActs : `${acts.length} activations`);

  const expect = summary.expect || null;
  if (expect && expect.labels) {
    const absent = expect.labels.filter((l) => !(summary.counts.byLabel[l] > 0));
    check('the run has swaps of every label the scenario expects', absent.length === 0, absent.length ? `none of ${absent.join(', ')}` : summary.counts.byLabel);
  }
  if (expect && expect.endReasons) {
    const reasons = summary.episodes.map((e) => e.endReason);
    const absent = expect.endReasons.filter((r) => !reasons.includes(r));
    check('the ladder episodes ended with every reason the scenario expects', absent.length === 0, absent.length ? `no episode ended ${absent.join(', ')}; ended: ${JSON.stringify(reasons)}` : reasons);
  }
  if (expect && expect.episodes !== undefined) {
    check('the run opened as many ladder episodes as the scenario expects', summary.episodes.length === expect.episodes, `${summary.episodes.length} opened, ${expect.episodes} expected`);
  }
  if (expect && expect.activateReasons) {
    const reasons = acts.map((a) => a.reason);
    const absent = expect.activateReasons.filter((r) => !reasons.includes(r));
    check('the bot activated for every reason the scenario expects', absent.length === 0, absent.length ? `no activation for ${absent.join(', ')}; activations: ${JSON.stringify(reasons)}` : reasons);
  }
  if (expect && expect.stopSides) {
    const sides = stops.map((e) => (e.stoppedBy ? e.stoppedBy.side : null));
    const absent = expect.stopSides.filter((x) => !sides.includes(x));
    check('an outside swap of every side the scenario expects stopped the bot', absent.length === 0, absent.length ? `no stop by an outside ${absent.join(', ')}; stops: ${JSON.stringify(sides)}` : sides);
  }
  if (expect && expect.stopWhileHolding === true) {
    const held = stops.filter((e) => e.holding && quietSwaps.some((w) => w.id === e.holding && w.step === 'quiet_sell' && w.seq > e.seq)).map((e) => `${e.id} stopped while ${e.holding} held`);
    check('a stop landed while a quiet round trip held its tokens, and that round trip sold after it', held.length > 0, held.length ? held : 'no stop during a hold');
  }
  return results;
}
```

Replace `module.exports` with:

```js
module.exports = { KEY_FILES, CSV_COLUMNS, swapRecord, approveRecord, failedRecord, eventRecord, settingsRecord, csvOf, summarize, createKeyWriter, readKey, checkKey };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportKey.test.js`
Expected: PASS, 12 tests.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportKey.js test/supportKey.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): check the answer key against the chain's swaps

checkKey runs twelve integrity checks on every run:
- every swap on chain in the run's blocks has exactly one record, and every keyed swap is on chain;
- the key and the chain agree on trader (tx.from), side, block, time and pool-side HYPE;
- every episode opened at or below its trigger level and ended;
- every round trip sold exactly what it bought, after its hold, and none landed inside an episode;
- ladder buys kept their wait, an episode's only outside buy is the follower that ended it, and
  no ladder buy came at or past the deepest-drop stop;
- every round trip's buy lies inside its own activation's active span, which ends at the first
  outside swap after it (its sell may come after the stop, and says so); every stop names that
  swap as the key has it, and the round trip holding then; and every activation came while the
  bot was stopped, under the run's settings, with a reason and values the swaps bear out.
The coverage checks (labels, end reasons, the number of episodes, activation reasons, stop sides,
a stop during a hold) run only for what the scenario's expect names, so a scenario of organic
trades only checks out too.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 10: The run loop, on an in-memory pool

**Files:**
- Create: `scripts/fork-sim/supportRun.js`
- Create: `test/helpers/fakeSupportChain.js`
- Create: `test/supportRun.test.js`
- Modify: `test/supportSimLogic.test.js` (the `PURE` line)

**Interfaces:**
- Consumes:
  - `supportLogic` (all of it);
  - `supportKey` `swapRecord`, `approveRecord`, `failedRecord`, `eventRecord`, `settingsRecord` and the writer's `append`;
  - a checked scenario (Task 7), its `waitFor: "round-trip-holding"` among the waits;
  - the **chain** and **wallets** shapes. A `chain.swap` that the chain reverts throws with `err.sent = { approveTx, failedTx }` (the **Fill** shape's failure).
- Produces:
  - `runSupport({ chain, wallets, scenario, env, writer, launchFill, log })` → `{ error, settings, settingsChanges, warpedSec, swaps, state, startAt }` (`startAt`: when the bot may first act, and the quiet clock's start while no outside swap has come; the summary records it for `checkKey`). It never throws for a failed step: the error is returned, and the key keeps what happened before it, a reverted transaction (and the approval mined before it) included.
  - `TARGET_ROUNDS` (4).
  - `fakeSupportChain({ mc0Hype, supply, feePips, startTime, windowSec, hype, launchBuyHype, tickSec, revertSell })` → `{ chain, swaps, L, sqrt0, launch(owner) → fill, hypeOf(address) }`. `revertSell: n`: the run's n-th sell mines its approval (when it needs one), then reverts, as `supportChain.js` reports a revert.

- [ ] **Step 1: Write the in-memory pool and the failing tests**

Create `test/helpers/fakeSupportChain.js`:

```js
'use strict';
// An in-memory HYPE-quoted pool on its own chain clock, for the support sim's run loop (testnet-patterns
// plan, Task 10). It has supportRun.js's `chain` shape. One liquidity range from the opening price up,
// as a Montra pool: sqrt(m) = 1 + Q / MC0, and no selling below the opening. A buy's fee comes off the
// HYPE paid, a sell's off the HYPE received; the pool side is what the Swap event would show. One
// transaction a block, a second apart; a warp makes one block at the new time. tickSec: an empty block
// that many seconds later before every read of the latest block, as the fork's block producer goes on
// mining while the sim works (0: the clock moves only when the sim sends or warps). revertSell: the
// run's n-th sell mines its approval (when it needs one) and then a reverted transaction, and throws as
// supportChain.js does: `<label> (<tx>) failed: reverted`, with err.sent. Opens nothing.
const Q96 = 2n ** 96n;
const WEI = 10n ** 18n;

function fakeSupportChain({ mc0Hype = 42.27, supply = 1e9, feePips = 30000, startTime = 1_800_000_000, windowSec = 60, hype = {}, launchBuyHype = '0.1', tickSec = 0, revertSell = 0 } = {}) {
  const sqrtP0 = Math.sqrt(supply / mc0Hype); // sqrt(tokens per HYPE) at the opening
  const sqrt0 = BigInt(Math.round(sqrtP0 * 2 ** 40)) * 2n ** 56n;
  const L = BigInt(Math.round(mc0Hype * sqrtP0 * 1e6)) * 10n ** 12n;
  let sqrtX = sqrt0;
  let block = 100;
  let time = startTime;
  const blocks = new Map(); // block → { time, sqrtX }
  const tokens = new Map();
  const balance = new Map(Object.entries(hype).map(([a, h]) => [a.toLowerCase(), BigInt(Math.round(h * 1e6)) * 10n ** 12n]));
  const approved = new Set();
  let sells = 0;
  const swaps = []; // as readback.js readSwapLogs reads them, with the block's time
  const windowEndsAt = startTime + windowSec;
  const mid = (s) => (Number(Q96) / Number(s)) ** 2;
  const mine = (sec = 1) => { block += 1; time += sec; blocks.set(block, { time, sqrtX }); };
  const txOf = () => `0x${block.toString(16).padStart(64, '0')}`;
  const pay = (who, wei) => {
    const a = who.address.toLowerCase();
    const have = balance.get(a) || 0n;
    if (have < wei) throw new Error(`${who.name} has ${have} wei of HYPE, needs ${wei}`);
    balance.set(a, have - wei);
  };
  blocks.set(block, { time, sqrtX });

  function swapNow(who, side, amountInRaw, label = `${who.name} ${side}`) {
    const a = who.address.toLowerCase();
    const amount = BigInt(amountInRaw);
    let approveTx = null;
    if (side === 'sell' && !approved.has(a)) {
      mine();
      approved.add(a);
      approveTx = { tx: txOf(), block, time };
    }
    if (side === 'sell') {
      sells += 1;
      if (sells === revertSell) {
        mine(); // the reverted transaction: in a block, no Swap event, nothing moved
        const err = new Error(`${label} (${txOf()}) failed: reverted`);
        err.sent = { approveTx, failedTx: { what: 'swap', tx: txOf(), block, time } };
        throw err;
      }
    }
    let hypeRaw;
    let tokensRaw;
    let poolQuoteRaw;
    let feeRaw;
    if (side === 'buy') {
      pay(who, amount);
      feeRaw = (amount * BigInt(feePips)) / 1000000n;
      poolQuoteRaw = amount - feeRaw;
      const next = (L * Q96 * sqrtX) / (L * Q96 + poolQuoteRaw * sqrtX);
      tokensRaw = (L * (sqrtX - next)) / Q96;
      sqrtX = next;
      tokens.set(a, (tokens.get(a) || 0n) + tokensRaw);
      hypeRaw = amount;
    } else {
      const have = tokens.get(a) || 0n;
      if (have < amount) throw new Error(`${who.name} holds ${have} tokens, sells ${amount}`);
      const next = sqrtX + (amount * Q96) / L;
      if (next > sqrt0) throw new Error('the pool has no liquidity below its opening price');
      poolQuoteRaw = (L * Q96 * (next - sqrtX)) / (sqrtX * next);
      feeRaw = (poolQuoteRaw * BigInt(feePips)) / 1000000n;
      hypeRaw = poolQuoteRaw - feeRaw;
      sqrtX = next;
      tokens.set(a, have - amount);
      balance.set(a, (balance.get(a) || 0n) + hypeRaw);
      tokensRaw = amount;
    }
    mine();
    const fill = { tx: txOf(), block, time, side, address: who.address, hypeRaw, tokensRaw, poolQuoteRaw, feeRaw, approveTx };
    swaps.push({ block, tx: fill.tx, trader: a, side, quoteRaw: poolQuoteRaw, time });
    return fill;
  }

  const chain = {
    async head() {
      if (tickSec) mine(tickSec);
      return { block, time };
    },
    async poolAt(at) {
      if (tickSec && at === undefined) mine(tickSec);
      const b = at === undefined ? block : at;
      const s = blocks.get(b);
      if (!s) throw new Error(`no block ${b}`);
      return { block: b, time: s.time, price: mid(s.sqrtX), sqrtPriceX96: s.sqrtX, liquidity: L, buyFee: s.time < windowEndsAt ? 990000 : feePips, totalFee: feePips };
    },
    async warpTo(target) {
      const t = Math.ceil(target);
      if (t <= time) return { warpedSec: 0 };
      const warpedSec = Math.max(0, t - (time + 1));
      block += 1;
      time = t;
      blocks.set(block, { time, sqrtX });
      return { warpedSec };
    },
    async swap({ who, side, amountInRaw, label }) { return swapNow(who, side, amountInRaw, label); },
    async tokenBalance(address) { return tokens.get(address.toLowerCase()) || 0n; },
    async antiSnipeEndsAt() { return windowEndsAt; },
  };
  return {
    chain, swaps, L, sqrt0,
    // The creator's first buy, inside the launch (it pays the pool fee, not the anti-snipe fee).
    launch(owner) { return swapNow(owner, 'buy', (BigInt(Math.round(Number(launchBuyHype) * 1e6)) * WEI) / 1000000n); },
    hypeOf: (address) => balance.get(address.toLowerCase()) || 0n,
  };
}

module.exports = { fakeSupportChain };
```

Create `test/supportRun.test.js`:

```js
'use strict';
// The support sim's run loop on an in-memory pool (testnet-patterns plan, Task 10): the default and
// the window scenarios end to end with no fork and no socket; files only in a temporary directory.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { runSupport } = require('../scripts/fork-sim/supportRun');
const { loadSupportScenario, WINDOW_SUPPORT_SCENARIO } = require('../scripts/fork-sim/supportScenario');
const K = require('../scripts/fork-sim/supportKey');
const { fakeSupportChain } = require('./helpers/fakeSupportChain');

const addr = (n) => `0x${n.toString(16).padStart(40, '0')}`;
function walletsOf() {
  const list = [
    { name: 'owner', address: addr(0xc0) }, { name: 'fee', address: addr(0xc1) }, { name: 'bot', address: addr(0xb0) },
    ...Array.from({ length: 6 }, (_, i) => ({ name: `trader${i + 1}`, address: addr(0xa1 + i) })),
  ];
  const by = new Map(list.map((w) => [w.name, w]));
  return { list, bot: by.get('bot'), byName: (n) => { if (!by.has(n)) throw new Error(`no wallet ${n}`); return by.get(n); } };
}
// accounts.js BALANCES.
const START_HYPE = { owner: 25, fee: 2, bot: 20, trader: 100 };

async function runOn(scenario, { env = {}, tickSec = 0, firstBuy = true, revertSell = 0 } = {}) {
  const wallets = walletsOf();
  const fake = fakeSupportChain({ tickSec, revertSell, hype: Object.fromEntries(wallets.list.map((w) => [w.address, START_HYPE[w.name.startsWith('trader') ? 'trader' : w.name]])) });
  const launchFill = firstBuy ? fake.launch(wallets.byName('owner')) : null;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'support-run-'));
  try {
    const writer = K.createKeyWriter({ dir });
    const out = await runSupport({ chain: fake.chain, wallets, scenario, env, writer, launchFill });
    const head = await fake.chain.head();
    const summary = writer.finish({
      scenario: scenario.name, expect: scenario.expect || null, complete: !out.error, error: out.error ? out.error.message : null, bots: [wallets.bot.address],
      fromBlock: launchFill ? launchFill.block : 101, toBlock: head.block, settings: out.settings, settingsChanges: out.settingsChanges, warpedSec: out.warpedSec, startAt: out.startAt,
    });
    return { out, summary, records: writer.records, fake, wallets };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('the default scenario on an in-memory pool: the bot activates on a quiet pool and on low volume, an outside sell and an outside buy stop it, once during a hold; E1 \'followed\', E2 \'max_buys\', E3 \'budget\'; noise; the key checks out', async () => {
  const { out, summary, records, fake, wallets } = await runOn(loadSupportScenario());
  assert.equal(out.error, null);
  assert.deepEqual(summary.episodes.map((e) => [e.id, e.endReason, e.buys, e.spentHype]), [['E1', 'followed', 3, '0.3'], ['E2', 'max_buys', 10, '1.0'], ['E3', 'budget', 5, '0.5']]);
  for (const e of summary.episodes) assert.ok(e.drawdownPctAtOpen >= 35 && e.drawdownPctAtOpen <= 50.5, `${e.id} opened ${e.drawdownPctAtOpen}% below the high`);
  // Behaviour 1's switch. Before the first dump: A1 on a quiet pool, stopped by an outside sell (the
  // dust buy before it stopped nothing); A2 on a quiet pool, stopped by an outside buy while RT2 held;
  // A3 on low volume, stopped by the dump while RT3 held. Then the bot activates on a quiet pool during
  // each episode, starts no round trip until it ends, and the follower, the second recovery and the
  // tail stop it.
  const phaseOf = (tx) => records.find((r) => r.kind === 'swap' && r.tx === tx).trigger.phase;
  assert.deepEqual(summary.activations.map((a) => [a.id, a.reason, a.roundTrips, phaseOf(a.stoppedBy.tx), a.stoppedBy.side, a.holdingAtStop]), [
    ['A1', 'quiet', ['RT1'], 'stop-on-sell', 'sell', null],
    ['A2', 'quiet', ['RT2'], 'stop-on-buy', 'buy', 'RT2'],
    ['A3', 'low_volume', ['RT3'], 'dump-1', 'sell', 'RT3'],
    ['A4', 'quiet', [], 'follower', 'buy', 'RT3'],
    ['A5', 'quiet', ['RT4'], 'recovery-2', 'buy', 'RT4'],
    ['A6', 'quiet', ['RT5', 'RT6'], 'tail', 'buy', null],
  ]);
  assert.deepEqual([summary.counts.activateReasons, summary.counts.stopSides], [{ quiet: 5, low_volume: 1 }, { sell: 2, buy: 4 }]);
  // On chain time, to the second: A1 SIM_QUIET_MIN after the pump's last buy, A2 SIM_QUIET_MIN after
  // the sell that stopped A1, and A3 the moment that last pump buy left the 30-minute window, 5 to 10
  // minutes after the buy that stopped A2, with less than 0.5 HYPE of outside swaps in the window.
  const [a1, a2, a3] = summary.activations;
  const lastPump = records.filter((r) => r.kind === 'swap' && r.step === 'pump').pop();
  assert.deepEqual([a1.activatedAt - lastPump.time, a2.activatedAt - a1.stoppedBy.time, a3.activatedAt - lastPump.time], [600, 600, 1800]);
  assert.ok(a3.quietForMin >= 5 && a3.quietForMin < 10 && a3.outsideVolumeHype < 0.5, `A3: ${a3.quietForMin} min, ${a3.outsideVolumeHype} HYPE`);
  // Round trips: RT2 and RT4 sold after their stop, RT3 held through E1 too (its sell waited for E1's
  // end); every one sold.
  assert.deepEqual(summary.roundTrips.map((rt) => [rt.id, rt.activationId, rt.afterStop, rt.deferredBy]), [
    ['RT1', 'A1', false, null], ['RT2', 'A2', true, null], ['RT3', 'A3', true, 'E1'], ['RT4', 'A5', true, null], ['RT5', 'A6', false, null], ['RT6', 'A6', false, null],
  ]);
  assert.ok(summary.roundTrips.every((rt) => rt.sellTx !== null), 'every round trip sold');
  // The noise: 14 organic trades, both sides, some outside buys and some not (dust, sells).
  const noise = records.filter((r) => r.kind === 'swap' && r.step === 'noise');
  assert.equal(noise.length, 14);
  assert.deepEqual([noise.filter((r) => r.outsideBuy).length, noise.filter((r) => r.side === 'sell').length], [7, 5]);
  // The rolling high counts the bot's own swaps: every episode's high is the close of RT1's quiet buy,
  // a little above the pump's top.
  const highs = summary.episodes.map((e) => records.find((r) => r.kind === 'swap' && r.tx === e.h24Tx));
  assert.deepEqual(highs.map((r) => [r.label, r.id, r.step]), Array(3).fill(['quiet_round_trip', 'RT1', 'quiet_buy']));
  // The default scenario's expect adds five coverage checks to the twelve; all pass.
  const checks = K.checkKey({ records, summary, chainSwaps: fake.swaps });
  assert.equal(checks.length, 17);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
  // The settings change is in the key, and the bot never traded inside the anti-snipe window.
  assert.deepEqual(out.settingsChanges.map((c) => c.changes), [{ SIM_LADDER_MAX_HYPE: '0.5' }]);
  const windowEnd = await fake.chain.antiSnipeEndsAt();
  assert.ok(records.filter((r) => r.kind === 'swap' && r.role === 'bot').every((r) => r.time >= windowEnd));
  // The bot spent the ladders' 1.8 HYPE and the round trips' costs (fees both ways) out of its 20.
  const left = Number(fake.hypeOf(wallets.bot.address)) / 1e18;
  assert.ok(left > 18.1 && left < 18.2, `the bot has ${left} HYPE left`);
});

test('a run repeats exactly on the in-memory pool: the same scenario gives the same key', async () => {
  const pick = (r) => [r.kind, r.label, r.id, r.step, r.hypeIn, r.hypeOut, r.tokensIn, r.tokensOut, r.time, r.reason];
  const a = await runOn(loadSupportScenario());
  const b = await runOn(loadSupportScenario());
  assert.deepEqual(a.records.map(pick), b.records.map(pick));
});

test('a step that cannot run stops the run, and what happened before it stays in the key', async () => {
  const s = (phases) => ({ name: 't', phases: [{ name: 'window-end', waitFor: 'window-end' }, ...phases] });
  const pump = { name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 16, role: 'pump' }] };
  let r = await runOn(s([pump, { name: 'ladder', waitFor: 'ladder-buys', count: 2 }]));
  assert.match(r.out.error.message, /^ladder: no ladder episode is open$/);
  assert.equal(r.summary.complete, false);
  assert.deepEqual(r.records.filter((x) => x.kind === 'swap').map((x) => x.step), ['launch', 'pump']);
  r = await runOn(s([pump, { name: 'dump', trades: [{ wallet: 'trader1', side: 'sell', toDrawdownPct: 40, role: 'dump' }] }, { name: 'set', set: { SIM_LADDER_STEP_HYPE: '0.2' } }]));
  assert.match(r.out.error.message, /^set: settings change only between ladder episodes \(E1 is open\)$/);
  // A 1 HYPE pump sold back whole is not a 40% fall from the high: trader1 runs out of tokens.
  r = await runOn(s([{ name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 1, role: 'pump' }] }, { name: 'dump', trades: [{ wallet: 'trader1', side: 'sell', toDrawdownPct: 40, role: 'dump' }] }]));
  assert.match(r.out.error.message, /^dump: no tokens left in trader1 to take the price 40% below the high$/);
  assert.deepEqual(r.records.filter((x) => x.kind === 'swap').map((x) => [x.step, x.side]), [['launch', 'buy'], ['pump', 'buy'], ['dump', 'sell']]);
});

// On the fork the block producer goes on mining while the sim reads and sends: a bot event may fall
// due between the bot's decision and the next read of the head. That is no error, and a warp to a
// time already passed changes nothing.
test('on a clock that moves by itself the episodes end the same way, and the key checks out', async () => {
  const { out, summary, records, fake } = await runOn(loadSupportScenario(), { tickSec: 7 });
  assert.equal(out.error, null);
  assert.deepEqual(summary.episodes.map((e) => [e.id, e.endReason, e.buys]), [['E1', 'followed', 3], ['E2', 'max_buys', 10], ['E3', 'budget', 5]]);
  assert.deepEqual(summary.roundTrips.filter((rt) => rt.deferredBy !== null).map((rt) => rt.id), ['RT3']);
  assert.deepEqual(summary.activations.map((a) => [a.id, a.reason, a.stoppedBy.side, a.holdingAtStop]), [
    ['A1', 'quiet', 'sell', null], ['A2', 'quiet', 'buy', 'RT2'], ['A3', 'low_volume', 'sell', 'RT3'], ['A4', 'quiet', 'buy', 'RT3'], ['A5', 'quiet', 'buy', 'RT4'], ['A6', 'quiet', 'buy', null],
  ]);
  assert.deepEqual(K.checkKey({ records, summary, chainSwaps: fake.swaps }).filter((c) => !c.ok), []);
});

test('a launch with no first buy: the key starts with the scenario\'s first trade', async () => {
  const s = { name: 't', phases: [{ name: 'window-end', waitFor: 'window-end' }, { name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 2, role: 'pump' }] }, { name: 'quiet', quietMin: 11 }] };
  const { out, records } = await runOn(s, { firstBuy: false });
  assert.equal(out.error, null);
  assert.deepEqual(records.filter((r) => r.kind === 'swap').map((r) => r.step), ['pump', 'quiet_buy', 'quiet_sell']);
});

test('the window scenario: a fall from a high that left the 24 h window opens nothing; a fall from the 24 h high opens E1; the bot never activates', async () => {
  const { out, summary, records, fake } = await runOn(loadSupportScenario(WINDOW_SUPPORT_SCENARIO));
  assert.equal(out.error, null);
  assert.deepEqual(summary.episodes.map((e) => [e.id, e.endReason, e.buys, e.spentHype]), [['E1', 'followed', 2, '0.2']]);
  assert.deepEqual([summary.activations.length, summary.roundTrips.length], [0, 0]);
  const top = Math.max(...records.filter((r) => r.step === 'pump').map((r) => r.priceAfter));
  const of = (phase) => records.filter((r) => r.kind === 'swap' && r.trigger && r.trigger.phase === phase);
  // old-high-dump took the price 40% below the pump's top, yet opened nothing: that top had left the window.
  const old = of('old-high-dump');
  const oldLow = old[old.length - 1].priceAfter / top;
  assert.ok(oldLow > 0.59 && oldLow < 0.6, `old-high-dump ended at ${oldLow} of the pump's top`);
  const open = records.find((r) => r.event === 'episode_open');
  assert.ok(open.seq > of('in-window-dump')[0].seq, 'E1 opened in the in-window dump');
  // E1's high is the dip's close, carried for 25 hours: about 0.8 of the pump's top.
  assert.ok(open.h24 / top > 0.79 && open.h24 / top < 0.8, `E1's high is ${open.h24 / top} of the pump's top`);
  assert.equal(records.find((r) => r.tx === open.h24Tx).trigger.phase, 'dip');
  const checks = K.checkKey({ records, summary, chainSwaps: fake.swaps });
  assert.equal(checks.length, 15);
  assert.deepEqual(checks.filter((c) => !c.ok), []);
});

test('a swap the chain reverts stops the run, and goes into the key with the approval mined before it', async () => {
  const s = { name: 't', phases: [{ name: 'window-end', waitFor: 'window-end' }, { name: 'pump', trades: [{ wallet: 'trader1', side: 'buy', hype: 2, role: 'pump' }] }, { name: 'sell', trades: [{ wallet: 'trader1', side: 'sell', pct: 50, role: 'noise' }] }] };
  const { out, summary, records } = await runOn(s, { revertSell: 1 });
  assert.match(out.error.message, /^trader1 noise sell \(0x[0-9a-f]{64}\) failed: reverted$/);
  assert.equal(summary.complete, false);
  const [approve, failed] = records.slice(-2);
  assert.deepEqual([approve.kind, approve.wallet, failed.kind, failed.what, failed.wallet, failed.step], ['approve', 'trader1', 'failed', 'swap', 'trader1', 'noise']);
  assert.ok(failed.block > approve.block && failed.error === out.error.message);
  assert.deepEqual([summary.counts.swaps, summary.counts.failed], [2, 1]);
});
```

In `test/supportSimLogic.test.js`, replace the `PURE` line with:

```js
const PURE = ['scripts/fork-sim/supportLogic.js', 'scripts/fork-sim/supportScenario.js', 'scripts/fork-sim/supportKey.js', 'scripts/fork-sim/supportRun.js'];
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportRun.test.js test/supportSimLogic.test.js`
Expected: FAIL: `Error: Cannot find module '../scripts/fork-sim/supportRun'`. The purity test fails too.

- [ ] **Step 3: Write the implementation**

Create `scripts/fork-sim/supportRun.js`:

```js
'use strict';
// The support sim's run loop (README.md, "supportSim.js"): the scenario's phases on chain time, the
// bot's decisions (supportLogic.js) at each of its event times, and every swap written to the answer
// key (supportKey.js) as it happens. It reaches a chain only through the `chain` it is handed:
// supportSim.js hands it the local fork (supportChain.js, behind safety.js); the tests hand it an
// in-memory pool. Nothing here opens a connection.
//
// chain: {
//   head() → { block, time }                         the latest block
//   poolAt(block?) → { block, time, price, sqrtPriceX96, liquidity, buyFee, totalFee }   latest if no block
//   warpTo(time) → { warpedSec }                     the clock forward to `time`; returns once a block is there
//   swap({ who, side, amountInRaw, label }) → fill   { tx, block, time, side, address, hypeRaw, tokensRaw,
//                                                      poolQuoteRaw, feeRaw, approveTx: { tx, block, time } | null }
//                                                    a reverted transaction throws; err.sent = { approveTx,
//                                                      failedTx: { what: 'approve'|'swap', tx, block, time } | null }
//   tokenBalance(address) → bigint
//   antiSnipeEndsAt() → unix time
// }
// wallets: { bot: { name: 'bot', address }, byName(name) → { name, address } }
const { parseEther } = require('ethers');
const L = require('./supportLogic');
const K = require('./supportKey');

const MAX_DECISIONS = 50; // at one chain time
const MAX_EVENTS = 2000; // in one wait
const TARGET_ROUNDS = 4; // swaps a dump or a recovery may take to reach its target

const short = (n) => Number(n).toPrecision(6);

function describe(r) {
  const hype = r.side === 'buy' ? r.hypeIn : r.hypeOut;
  const tokens = r.side === 'buy' ? r.tokensOut : r.tokensIn;
  return `support: #${r.seq} ${r.label}${r.id ? ` ${r.id}` : ''} ${r.step} ${r.wallet} ${r.side} ${short(hype)} HYPE / ${short(tokens)} tokens, price ${r.priceBefore === null ? '-' : short(r.priceBefore)} -> ${short(r.priceAfter)}, block ${r.block} ${r.timeIso}`;
}

function describeEvent(r) {
  const head = `support: #${r.seq} ${r.id} ${r.event}${r.reason ? ` (${r.reason})` : ''} at ${r.timeIso}`;
  if (r.event === 'quiet_activate') return `${head}: ${r.quietForMin.toFixed(2)} min since the last outside swap, ${short(r.outsideVolumeHype)} HYPE of outside swaps in the last ${r.lowVolumeWindowMin} min`;
  if (r.event === 'quiet_stop') return `${head}: stopped by ${r.stoppedBy.wallet} ${r.stoppedBy.side} ${short(r.stoppedBy.hype)} HYPE (${r.stoppedBy.tx})${r.holding ? `, ${r.holding} holding` : ''}`;
  return `${head}: price ${short(r.price)}, high ${short(r.h24)}, ${Number(r.drawdownPct).toFixed(2)}% below it`;
}

async function record(run, { label, id = null, step, role, wallet, fill, priceBefore, trigger = null }) {
  if (fill.approveTx) run.writer.append(K.approveRecord({ label, id, role, wallet, address: fill.address, ...fill.approveTx }));
  const after = await run.chain.poolAt(fill.block);
  const rec = run.writer.append(K.swapRecord({ label, id, step, role, wallet, fill, priceBefore, priceAfter: after.price, outsideMinHype: run.settings.outsideMinHype, bots: run.bots, trigger }));
  run.swaps.push({ block: fill.block, time: fill.time, price: after.price, trader: rec.address, wallet: rec.wallet, side: fill.side, poolQuoteHype: Number(rec.poolQuoteHype), tx: fill.tx });
  run.log(describe(rec));
  return rec;
}

// A swap sent. When the chain reverts it, what it did mine goes into the key before the run stops: the
// approval that went through, and the failed transaction (err.sent; supportChain.js and the in-memory
// pool both set it).
async function sendSwap(run, args, meta) {
  try {
    return await run.chain.swap(args);
  } catch (err) {
    const sent = err.sent || {};
    const address = args.who.address;
    if (sent.approveTx) run.writer.append(K.approveRecord({ label: meta.label, id: meta.id, role: meta.role, wallet: meta.wallet, address, ...sent.approveTx }));
    if (sent.failedTx) {
      const rec = run.writer.append(K.failedRecord({ ...meta, address, ...sent.failedTx, error: err.message }));
      run.log(`support: #${rec.seq} FAILED ${rec.wallet} ${rec.what} ${rec.tx}, block ${rec.block}: ${rec.error}`);
    }
    throw err;
  }
}

async function botAct(run, a, before) {
  if (a.side === 'buy' && before.buyFee > before.totalFee) throw new Error(`the anti-snipe fee is on (${before.buyFee} pips): the bot never buys inside the window`);
  const fill = await sendSwap(run, { who: run.wallets.bot, side: a.side, amountInRaw: a.side === 'buy' ? a.hypeWei : a.tokensRaw, label: `bot ${a.id} ${a.step}` },
    { label: a.label, id: a.id, step: a.step, role: 'bot', wallet: 'bot' });
  await record(run, { label: a.label, id: a.id, step: a.step, role: 'bot', wallet: 'bot', fill, priceBefore: before.price, trigger: a.trigger });
  run.state = L.recordFill(run.state, a, fill);
}

// The bot decides at the head, acts, and decides again until it has nothing to do there. → the chain
// time of its last decision (on the fork the clock moves on by itself, so a later read may be later).
async function evaluate(run) {
  for (let i = 0; i < MAX_DECISIONS; i += 1) {
    const p = await run.chain.poolAt();
    const r = L.decide(run.state, { now: p.time, block: p.block, price: p.price, swaps: run.swaps, settings: run.settings });
    run.state = r.state;
    for (const e of r.events) run.log(describeEvent(run.writer.append(K.eventRecord(e))));
    if (!r.action) return p.time;
    await botAct(run, r.action, p);
  }
  throw new Error(`the bot made ${MAX_DECISIONS} decisions at one chain time without settling`);
}

async function warp(run, time) {
  const { warpedSec } = await run.chain.warpTo(time);
  run.warpedSec += warpedSec;
}

// The bot's next event time after it decided at `decidedAt`: never due by then. It may be due by the
// time the caller warps (the fork's clock moves on), and a warp to a past time changes nothing.
function nextEvent(run, decidedAt) {
  const next = L.nextEventAt(run.state, { swaps: run.swaps, settings: run.settings });
  if (next !== null && next <= decidedAt) throw new Error(`the bot's next event (${next}) was due at ${decidedAt}, yet it did nothing`);
  return next;
}

// Chain time forward to `target`; the bot acts at each of its event times on the way. A scenario step
// at the same second as a bot event goes first.
async function advanceTo(run, target) {
  for (let i = 0; i < MAX_EVENTS; i += 1) {
    const next = nextEvent(run, await evaluate(run));
    if (next === null || next >= target) return warp(run, target);
    await warp(run, next);
  }
  throw new Error(`more than ${MAX_EVENTS} bot events before ${target}`);
}

// Bot events until done(); `what` names the wait in an error.
async function advanceUntil(run, done, what) {
  for (let i = 0; i < MAX_EVENTS; i += 1) {
    const decidedAt = await evaluate(run);
    if (done()) return;
    const next = nextEvent(run, decidedAt);
    if (next === null) throw new Error(`waiting for ${what}, but the bot has nothing more to do`);
    await warp(run, next);
  }
  throw new Error(`waiting for ${what}: more than ${MAX_EVENTS} bot events`);
}

async function organicSwap(run, who, side, amountInRaw, role, trigger) {
  const before = await run.chain.poolAt();
  const fill = await sendSwap(run, { who, side, amountInRaw, label: `${who.name} ${role} ${side}` },
    { label: L.LABELS.organic, id: null, step: role, role, wallet: who.name });
  return record(run, { label: L.LABELS.organic, step: role, role, wallet: who.name, fill, priceBefore: before.price, trigger });
}

// A dump starts in a later chain minute than the last swap, so the high it falls from has closed: the
// rolling high is made of 1-minute closes, and a pump and a dump in one minute leave none.
async function newMinute(run) {
  for (let i = 0; i < 10; i += 1) {
    const last = run.swaps[run.swaps.length - 1];
    const next = (Math.floor(last.time / 60) + 1) * 60;
    if ((await run.chain.head()).time + 1 >= next) return;
    await advanceTo(run, next);
  }
  throw new Error('could not reach a chain minute after the last swap');
}

// A dump or a recovery to `toDrawdownPct` below the rolling high: sells (the wallets in turn, as their
// tokens allow) until the price is at least that far below it, or buys until it is at most that far.
// Sized from the pool's liquidity (supportLogic tokensToSell / hypeToBuy), aimed 0.1% past the target;
// a range edge crossed is caught by reading the pool again, at most TARGET_ROUNDS times.
async function toDrawdown(run, t, who, phase) {
  if (t.side === 'sell') await newMinute(run);
  const start = await run.chain.poolAt();
  const hi = L.rollingHigh(run.swaps, start.time, run.settings.dumpWindowH * 3600);
  const target = hi.high * (1 - Number(t.toDrawdownPct) / 100);
  const trigger = { phase, h24: hi.high, h24MinuteTime: hi.minuteTime, targetDrawdownPct: Number(t.toDrawdownPct), targetPrice: target };
  for (let round = 0; ; round += 1) {
    const p = await run.chain.poolAt();
    if (t.side === 'sell' ? p.price <= target : p.price >= target) return;
    if (round === TARGET_ROUNDS) throw new Error(`${phase}: the ${t.role} did not reach ${t.toDrawdownPct}% below the high in ${TARGET_ROUNDS} rounds (price ${p.price}, target ${target})`);
    if (t.side === 'buy') {
      const hype = L.hypeToBuy({ sqrtPriceX96: p.sqrtPriceX96, liquidity: p.liquidity, mid: p.price, targetMid: target * 1.001, feePips: p.buyFee });
      await organicSwap(run, who[0], 'buy', hype, t.role, trigger);
      continue;
    }
    let need = L.tokensToSell({ sqrtPriceX96: p.sqrtPriceX96, liquidity: p.liquidity, mid: p.price, targetMid: target * 0.999 });
    let sold = 0n;
    for (const w of who) {
      if (need === 0n) break;
      const balance = await run.chain.tokenBalance(w.address);
      if (balance === 0n) continue;
      const amount = balance < need ? balance : need;
      await organicSwap(run, w, 'sell', amount, t.role, trigger);
      need -= amount;
      sold += amount;
    }
    if (sold === 0n) throw new Error(`${phase}: no tokens left in ${who.map((w) => w.name).join(', ')} to take the price ${t.toDrawdownPct}% below the high`);
  }
}

async function organicTrade(run, t, phase) {
  const who = (Array.isArray(t.wallet) ? t.wallet : [t.wallet]).map((name) => run.wallets.byName(name));
  if (t.toDrawdownPct !== undefined) return toDrawdown(run, t, who, phase);
  let amount;
  if (t.side === 'buy') {
    amount = parseEther(String(t.hype));
  } else {
    const balance = await run.chain.tokenBalance(who[0].address);
    amount = Number(t.pct) >= 100 ? balance : (balance * BigInt(Math.round(Number(t.pct) * 100))) / 10000n;
    if (amount === 0n) throw new Error(`${phase}: ${who[0].name} has no tokens to sell`);
  }
  return organicSwap(run, who[0], t.side, amount, t.role, { phase });
}

async function runPhase(run, p) {
  run.log(`support: --- ${p.name}${p.note ? `: ${p.note}` : ''}`);
  if (p.waitFor === 'window-end') {
    await advanceTo(run, (await run.chain.antiSnipeEndsAt()) + 1);
    return evaluate(run);
  }
  if (p.waitFor === 'ladder-buys') {
    if (!run.state.episode) throw new Error(`${p.name}: no ladder episode is open`);
    const { id } = run.state.episode;
    return advanceUntil(run, () => {
      if (!run.state.episode || run.state.episode.id !== id) throw new Error(`${p.name}: ladder episode ${id} ended before ${p.count} buys`);
      return run.state.episode.buys >= p.count;
    }, `${p.count} ladder buys`);
  }
  if (p.waitFor === 'episode-end') {
    if (!run.state.episode) throw new Error(`${p.name}: no ladder episode is open`);
    return advanceUntil(run, () => !run.state.episode, 'the ladder episode\'s end');
  }
  if (p.waitFor === 'round-trip-holding') {
    // The next step lands inside the hold. A hold is at least SIM_QUIET_HOLD_MIN_SEC (60), and a dump
    // waits at most for the next chain minute (newMinute), which goes first at an equal second.
    return advanceUntil(run, () => run.state.roundTrip !== null, 'a quiet round trip holding its tokens');
  }
  if (p.quietMin !== undefined) {
    await advanceTo(run, (await run.chain.head()).time + Math.round(Number(p.quietMin) * 60));
    return evaluate(run);
  }
  if (p.set !== undefined) {
    if (run.state.episode) throw new Error(`${p.name}: settings change only between ladder episodes (${run.state.episode.id} is open)`);
    run.base = { ...run.base, ...p.set };
    run.settings = L.readSettings(run.base);
    const head = await run.chain.head();
    run.changes.push({ time: head.time, block: head.block, changes: p.set });
    run.writer.append(K.settingsRecord({ time: head.time, block: head.block, changes: p.set }));
    return undefined;
  }
  for (const t of p.trades) {
    const gap = Number(p.gapSec || 0);
    if (gap > 0) await advanceTo(run, (await run.chain.head()).time + gap);
    await organicTrade(run, t, p.name);
    await evaluate(run);
  }
  return undefined;
}

// The run's end: an open episode ends ('run_end') and an open round trip sells at its time.
async function finish(run) {
  const p = await run.chain.poolAt();
  const r = L.closeRun(run.state, { now: p.time, block: p.block, price: p.price, swaps: run.swaps, settings: run.settings });
  run.state = r.state;
  for (const e of r.events) run.log(describeEvent(run.writer.append(K.eventRecord(e))));
  if (run.state.roundTrip) await advanceUntil(run, () => !run.state.roundTrip, 'the last round trip\'s sell');
}

// Runs `scenario` on `chain`. launchFill: the launch's first buy (the owner's), recorded first; null when
// the launch made none. Settings:
// the defaults, then the environment's SIM_* values, then the scenario's `settings`, then each `set`.
// Never throws for a failed step: → { error (null when complete), settings (at the start),
// settingsChanges, warpedSec, swaps, state, startAt (when the bot may first act) }, so the caller still
// writes the summary.
async function runSupport({ chain, wallets, scenario, env = {}, writer, launchFill, log = () => {} }) {
  const base = { ...L.simEnvOf(env), ...(scenario.settings || {}) };
  const run = {
    chain, wallets, writer, log, base, settings: L.readSettings(base), bots: [String(wallets.bot.address).toLowerCase()],
    swaps: [], warpedSec: 0, changes: [], state: null,
  };
  const startSettings = run.settings;
  let error = null;
  try {
    if (launchFill) await record(run, { label: L.LABELS.organic, step: 'launch', role: 'launch', wallet: 'owner', fill: launchFill, priceBefore: null, trigger: null });
    const head = await chain.head();
    run.state = L.newState({ startAt: Math.max(head.time, await chain.antiSnipeEndsAt()), bots: run.bots });
    for (const p of scenario.phases) await runPhase(run, p);
    await finish(run);
  } catch (err) {
    error = err;
    log(`support: STOPPED: ${err.message}`);
  }
  return { error, settings: startSettings, settingsChanges: run.changes, warpedSec: run.warpedSec, swaps: run.swaps, state: run.state, startAt: run.state ? run.state.startAt : null };
}

module.exports = { runSupport, TARGET_ROUNDS };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportRun.test.js test/supportSimLogic.test.js`
Expected: PASS, 41 tests (7 + 34). Measured on the in-memory pool when this plan was amended (2026-12-08): the default scenario ends E1 `followed` (3 buys, 0.3 HYPE), E2 `max_buys` (10, 1.0) and E3 `budget` (5, 0.5). The bot activates six times, five on a quiet pool and once on low volume: A1 at exactly 600 s after the pump's last buy, stopped by trader3's small sell (the dust buy before it stopped nothing); A2 600 s after that sell, stopped by trader5's 0.1 HYPE buy while RT2 held (RT2 sold after the stop); A3 `low_volume` at exactly 1800 s after the pump's last buy (5.27 minutes after the last outside swap, 0.27 HYPE in the window), stopped by dump-1 while RT3 held; A4, A5 and A6 on a quiet pool during E1, E2 and E3, stopped by the follower, recovery-2 and the tail. Stops: 2 by a sell, 4 by a buy. It has 56 swaps (14 of them noise) and 6 round trips (RT1 to RT6): three before the first dump, RT3 held through E1 (`deferredBy` E1), RT2, RT3 and RT4 sold after their stop, and every episode's high is the close of RT1's quiet buy. The bot ends with about 18.14 of its 20 HYPE, and all 17 checks pass on the fake chain's swaps. With `tickSec: 7` the same six activations, stops and episodes come, each a few seconds later. The window scenario opens only E1 (`followed`, 2 buys), from a high of 0.799 of the pump's top; the bot never activates, and its 15 checks pass.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportRun.js test/helpers/fakeSupportChain.js test/supportRun.test.js test/supportSimLogic.test.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): the support sim's run loop on chain time, tested on an in-memory pool

The loop takes the scenario step by step and moves the chain clock to whichever comes first, the
next step or the bot's next event (a trade, an activation, a round trip, a ladder buy). The bot
decides from the head block's time and price after every swap, so the first outside swap after an
activation stops it at once, and every swap, activation and stop goes into the key as it happens.
It reaches a chain only through what it is handed, so the whole default scenario runs in npm test
on an in-memory pool with no fork. There the bot activates on a quiet pool and on low volume, an
outside sell and an outside buy stop it, round trips held through a stop or through E1 sell after
it, and the episodes end followed, max_buys and budget. A clock that moves
on by itself, as the fork's does, changes none of it. The window scenario shows a high that left the
24 h window opens nothing. A transaction the chain reverts goes into the key, with the approval mined
before it, and stops the run.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 11: The chain on the fork

**Files:**
- Create: `scripts/fork-sim/supportChain.js`

**Interfaces:**
- Consumes:
  - `ForkProvider` and `ForkGuardError` (`safety.js`);
  - a read client from `montra.js` `readRpc(provider.forkUrl)` and signers from `forkSigner(provider, key)`;
  - `readPool` (`src/market/pool.js`);
  - `readSwapReceipt` (`traders.js`);
  - `readBack` and `readSwapLogs` (`readback.js`);
  - `harnessProcesses` (`procs.js`);
  - `sleep` (`config.js`);
  - from `montra.js`: `callView`, `ERC20`, `HOOK`, `sendTx`, `approveTx`, `quote`, `swapTx`, `antiSnipe`.
- Produces:
  - `forkChain({ provider, rpc, launch, pool, signers, slippageBps })` → **chain**. It refuses a provider that is not a `ForkProvider`, a signer that is not on that provider, and a read client that is not on its URL. A swap the chain reverts throws with `err.sent` (the **Fill** shape's failure).
  - `checkLaunch({ provider, launch, wallets, probe })` → `{ pool, launchFill }`.
  - `refuseIfElymmRuns(list = harnessProcesses())`.
  - `hookFeeOf(receipt, launch)`.
  - `DEADLINE_SEC` (120).

This is fork glue, so `npm test` does not load it. The check below loads it with no fork: it runs the refusals and needs no network.

- [ ] **Step 1: Write the load check**

Run it from the repo root; Step 4 runs it again:

```bash
node - <<'EOF'
const assert = require('node:assert/strict');
const C = require('./scripts/fork-sim/supportChain');
const { ForkProvider } = require('./scripts/fork-sim/safety');
assert.deepEqual(Object.keys(C).sort(), ['DEADLINE_SEC', 'checkLaunch', 'forkChain', 'hookFeeOf', 'refuseIfElymmRuns']);
// ELYMM on the fork (procs.js kind 'elymm') is refused; the harness's own processes are not.
assert.throws(() => C.refuseIfElymmRuns([{ kind: 'fork', pid: 1 }, { kind: 'elymm', pid: 4242 }]), /^Error: ELYMM is running on the fork \(pid 4242\): stop it/);
C.refuseIfElymmRuns([{ kind: 'fork', pid: 1 }, { kind: 'anvil', pid: 2 }]);
// Only a ForkProvider from connectFork makes a chain.
assert.throws(() => C.forkChain({ provider: {}, rpc: {}, launch: {}, pool: {}, signers: {} }), /needs a ForkProvider from connectFork/);
// A stand-in that passes instanceof (no connection; its forkUrl is never read here): a signer must be
// on that very provider (forkSigner's), and the read client must be there too.
const provider = Object.create(ForkProvider.prototype);
assert.throws(() => C.forkChain({ provider, rpc: null, launch: {}, pool: {}, signers: { bot: { address: '0x00000000000000000000000000000000000000b0', provider: {} } } }),
  { name: 'ForkGuardError', message: /^fork guard: signer bot is not on this ForkProvider: make it with forkSigner\(provider, key\)$/ });
assert.throws(() => C.forkChain({ provider, rpc: null, launch: {}, pool: {}, signers: {} }), { name: 'ForkGuardError', message: /^fork guard: the read client must be M\.readRpc\(provider\.forkUrl\)$/ });
console.log('supportChain: ok');
EOF
```

- [ ] **Step 2: Run it to see it fail**

Run the command from Step 1.
Expected: FAIL: `Error: Cannot find module './scripts/fork-sim/supportChain'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/fork-sim/supportChain.js`:

```js
'use strict';
// The support sim's chain on the local fork (README.md, "supportSim.js"): the `chain` supportRun.js
// runs on, built only on a ForkProvider from connectFork and signers from forkSigner (safety.js).
// Reads go through ELYMM's read code (src/market/pool.js readPool, after the guard) and montra.js;
// sends go through montra.js sendTx, as traders.js sends.
//
// The one thing here no other fork-sim script does: warpTo moves the fork's clock forward with
// evm_increaseTime, so a quiet hour takes seconds. The block producer's next block carries the jump.
// Nothing is sent between the warp and that block (a swap's deadline is the head's time + 120 s).
// After a warp the fork's clock is ahead of the wall clock: ELYMM (whose windows run on Date.now())
// must never run on this fork afterwards, and the sim refuses to start or warp while it runs.
//
// Time on the fork is the block timestamp, never a block count: a warp is a single block, and the
// fork mines one block a second while Elysium mines about ten. A detector must measure in seconds.
const { getAddress, toQuantity, ZeroAddress } = require('ethers');
const { readPool } = require('../../src/market/pool');
const { ForkProvider, ForkGuardError } = require('./safety');
const { readSwapReceipt } = require('./traders');
const { readBack, readSwapLogs } = require('./readback');
const { harnessProcesses } = require('./procs');
const { sleep } = require('./config');
const M = require('./montra');

const DEADLINE_SEC = 120;
const BLOCK_WAIT_MS = 15000;
const WARP_BLOCKS = 5; // blocks a warp may take to reach its target time

// ELYMM on the fork (procs.js finds it by the guard it preloads): refused, before the sim starts and
// before every warp. list: harnessProcesses() rows.
function refuseIfElymmRuns(list = harnessProcesses()) {
  const elymm = list.filter((p) => p.kind === 'elymm');
  if (elymm.length) {
    throw new Error(`ELYMM is running on the fork (pid ${elymm.map((p) => p.pid).join(', ')}): stop it with "node scripts/fork-sim/elymm.js --stop" first. The support sim moves the fork's clock forward, and ELYMM's windows run on the wall clock`);
  }
}

// The hook's fee in a receipt (FeeAccrued for the pool), or null.
function hookFeeOf(receipt, launch) {
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== getAddress(launch.hook)) continue;
    try {
      const p = M.HOOK.parseLog(log);
      if (p && p.name === 'FeeAccrued' && p.args.poolId === launch.poolId) return BigInt(p.args.fee);
    } catch { /* another event */ }
  }
  return null;
}

// The launch is one the sim may trade: launched on this fork by these wallets, HYPE-quoted with HYPE
// as currency0, read back by ELYMM's code as out/launch.json says, and with no swap in its pool but
// the launch's first buy (the key must hold every swap in the run's blocks, and the rolling high
// must start clean). → { pool (ELYMM's resolvePool), launchFill (null: no first buy) }.
async function checkLaunch({ provider, launch, wallets, probe }) {
  const lower = (a) => String(a).toLowerCase();
  if ((await provider.getCode(launch.token)) === '0x') throw new Error(`out/launch.json names ${launch.token}, which has no code on this fork: run launch.js on this fork`);
  if (!(Number(launch.launchBlock) > Number(probe.forkBlockNumber))) throw new Error(`out/launch.json's launch block ${launch.launchBlock} is not after the fork block ${probe.forkBlockNumber}: not a launch on this fork`);
  for (const role of ['owner', 'fee', 'bot']) {
    if (lower(launch.wallets[role]) !== lower(wallets[role].address)) throw new Error(`out/launch.json's ${role} wallet is not out/wallets.json's: run launch.js again with these wallets`);
  }
  if (getAddress(launch.quote) !== ZeroAddress || launch.quoteIsCurrency0 !== true) throw new Error('the support sim trades HYPE-quoted pools only (HYPE is currency0)');
  const back = await readBack({ url: provider.forkUrl, launch });
  if (!back.ok) throw new Error(`ELYMM's read of the pool does not match out/launch.json: ${JSON.stringify(back.checks)}`);
  const head = await provider.getBlockNumber();
  const { swaps } = await readSwapLogs({ url: provider.forkUrl, launch, fromBlock: Number(launch.launchBlock), toBlock: head });
  const others = swaps.filter((s) => lower(s.tx) !== lower(launch.launchTx));
  if (others.length) throw new Error(`the pool has ${others.length} swap(s) besides the launch's first buy: launch a fresh token (launch.js) for the support sim`);
  const first = swaps.find((s) => lower(s.tx) === lower(launch.launchTx)) || null;
  if (BigInt(launch.firstBuyIn) > 0n && !first) throw new Error('out/launch.json has a first buy, but the pool shows no swap in the launch transaction');
  let launchFill = null;
  if (first) {
    const receipt = await provider.getTransactionReceipt(launch.launchTx);
    launchFill = {
      tx: launch.launchTx, block: Number(launch.launchBlock), time: Number(launch.launchTime), side: 'buy', address: lower(first.trader),
      hypeRaw: BigInt(launch.firstBuyIn), tokensRaw: BigInt(launch.firstBuyOut), poolQuoteRaw: first.quoteRaw, feeRaw: hookFeeOf(receipt, launch), approveTx: null,
    };
  }
  return { pool: back.pool, launchFill };
}

// supportRun.js's chain on the fork. signers: by wallet name (owner, fee, bot, traderN), each from
// forkSigner(provider, key), so each sends through this ForkProvider (forkSigner's Wallet keeps it as
// its provider). rpc: montra.js readRpc(provider.forkUrl), ELYMM's read client on the same fork.
function forkChain({ provider, rpc, launch, pool, signers, slippageBps = 1000 }) {
  if (!(provider instanceof ForkProvider)) throw new Error('the support sim\'s chain needs a ForkProvider from connectFork');
  if (!(Number.isInteger(slippageBps) && slippageBps >= 0 && slippageBps < 10000)) throw new Error('--slippage-bps must be 0 to 9999');
  for (const [name, s] of Object.entries(signers)) {
    if (!s || s.provider !== provider) throw new ForkGuardError(`signer ${name} is not on this ForkProvider: make it with forkSigner(provider, key)`);
  }
  if (!rpc || rpc.url !== provider.forkUrl) throw new ForkGuardError('the read client must be M.readRpc(provider.forkUrl)');
  const latest = async () => {
    const b = await provider.getBlock('latest');
    return { block: b.number, time: b.timestamp };
  };
  // The first block after `after`, from the fork's block producer.
  async function nextBlock(after) {
    const until = Date.now() + BLOCK_WAIT_MS;
    while (Date.now() < until) {
      const b = await latest();
      if (b.block > after) return b;
      await sleep(200);
    }
    throw new Error(`no new block on the fork in ${BLOCK_WAIT_MS / 1000} s: is its block producer running (fork.js --status)?`);
  }
  function signerOf(who) {
    const s = signers[who.name];
    if (!s || s.address.toLowerCase() !== String(who.address).toLowerCase()) throw new Error(`no signer for ${who.name} ${who.address}`);
    return s;
  }
  const blockTime = async (n) => (await provider.getBlock(n)).timestamp;
  // A transaction montra.js sendTx sent and the chain mined but reverted: its message names the hash
  // ("<label> (<hash>) failed: ..." or "<label> (<hash>) reverted"). → { what, tx, block, time }, or null
  // when nothing was mined (a "would revert" refused before sending names no hash; a lost receipt).
  async function failedTxOf(err, what) {
    const m = /\((0x[0-9a-fA-F]{64})\) (?:failed: |reverted)/.exec(String(err && err.message));
    if (!m) return null;
    const receipt = await provider.getTransactionReceipt(m[1]).catch(() => null);
    if (!receipt) return null;
    return { what, tx: m[1], block: receipt.blockNumber, time: await blockTime(receipt.blockNumber) };
  }

  return {
    head: latest,
    async poolAt(at) {
      const s = await readPool(rpc, pool, { blockTag: at === undefined ? 'latest' : at });
      return { block: s.blockNumber, time: s.blockTime, price: s.mid, sqrtPriceX96: s.sqrtPriceX96, liquidity: s.activeLiquidity, buyFee: s.buyFee, totalFee: s.totalFee };
    },
    async warpTo(target) {
      const t = Math.ceil(target);
      if (t <= (await latest()).time) return { warpedSec: 0 };
      // The process list first (it takes a moment, and the block producer goes on meanwhile), then
      // the head the warp is measured from.
      refuseIfElymmRuns();
      let h = await latest();
      if (t <= h.time) return { warpedSec: 0 };
      // The next block lands about a second after the head; the warp adds the rest.
      const gap = t - (h.time + 1);
      if (gap > 0) await provider.send('evm_increaseTime', [toQuantity(gap)]);
      for (let i = 0; i < WARP_BLOCKS; i += 1) {
        h = await nextBlock(h.block);
        if (h.time >= t) return { warpedSec: Math.max(0, gap) };
      }
      throw new Error(`the fork's clock did not reach ${t} in ${WARP_BLOCKS} blocks after the warp (head ${h.time})`);
    },
    // A failure throws with err.sent = { approveTx, failedTx }: what it mined before failing, so the
    // key holds an approval that went through and a transaction the chain reverted.
    async swap({ who, side, amountInRaw, label }) {
      const signer = signerOf(who);
      const amountIn = BigInt(amountInRaw);
      let approveTx = null;
      let stage = 'approve';
      try {
        if (side === 'sell') {
          const [allowance] = await M.callView(rpc, { to: launch.token, iface: M.ERC20, fn: 'allowance', args: [signer.address, launch.addresses.router] });
          if (BigInt(allowance) < amountIn) {
            const r = await M.sendTx(signer, M.approveTx({ token: launch.token, spender: launch.addresses.router }), { label: `${label} approve` });
            approveTx = { tx: r.hash, block: r.blockNumber, time: await blockTime(r.blockNumber) };
          }
        }
        stage = 'swap';
        const h = await latest();
        const expected = await M.quote(rpc, { router: launch.addresses.router, key: launch.key, quoteIsCurrency0: launch.quoteIsCurrency0, side, amountIn });
        const minOut = (expected * BigInt(10000 - slippageBps)) / 10000n;
        const tx = M.swapTx({ router: launch.addresses.router, key: launch.key, quoteIsCurrency0: launch.quoteIsCurrency0, side, amountIn, minOut, recipient: signer.address, deadline: BigInt(h.time + DEADLINE_SEC) });
        const receipt = await M.sendTx(signer, tx, { label });
        const r = readSwapReceipt(receipt, launch);
        return {
          tx: receipt.hash, block: receipt.blockNumber, time: await blockTime(receipt.blockNumber), side, address: signer.address,
          hypeRaw: side === 'buy' ? r.amountIn : r.amountOut, tokensRaw: side === 'buy' ? r.amountOut : r.amountIn,
          poolQuoteRaw: r.poolQuote, feeRaw: r.feeRaw, approveTx,
        };
      } catch (err) {
        err.sent = { approveTx, failedTx: await failedTxOf(err, stage) };
        throw err;
      }
    },
    async tokenBalance(address) {
      const [b] = await M.callView(rpc, { to: launch.token, iface: M.ERC20, fn: 'balanceOf', args: [address] });
      return BigInt(b);
    },
    async antiSnipeEndsAt() {
      const { endsAt } = await M.antiSnipe(rpc, { lens: launch.addresses.lens, hook: launch.hook, poolId: launch.poolId });
      return Math.max(Number(endsAt), Number((launch.antiSnipe && launch.antiSnipe.endsAt) || 0));
    },
  };
}

module.exports = { forkChain, checkLaunch, refuseIfElymmRuns, hookFeeOf, DEADLINE_SEC };
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --check scripts/fork-sim/supportChain.js`, then the command from Step 1.
Expected: no syntax error, then `supportChain: ok`.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures. The purity test still passes: `supportChain.js` is not on its allowed list, and no pure module loads it.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportChain.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): the support sim's chain on the fork: reads, exact-amount swaps, the clock warp

Reads go through ELYMM's readPool, and sends go through montra.js on forkSigner signers. A sell
spends an exact token amount, which traders.trade() cannot do, and reports its approval. warpTo
calls evm_increaseTime and waits for the block producer's next block, so nothing is sent between
the warp and that block. It refuses while ELYMM runs on the fork. checkLaunch takes only a token
launched on this fork, by these wallets, with no swap but the launch's first buy. The chain takes
only signers on its own ForkProvider and a read client on its URL. A failed swap reports what it
mined first (the approval, the reverted transaction), so the key can hold it.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 12: The runner

**Files:**
- Create: `scripts/fork-sim/supportSim.js`

**Interfaces:**
- Consumes:
  - `loadSupportScenario`;
  - `readSettings` and `simEnvOf`;
  - `runSupport`;
  - `createKeyWriter`;
  - `forkChain`, `checkLaunch` and `refuseIfElymmRuns`;
  - `connectFork` and `forkSigner`;
  - `forkUrlFromArgs`;
  - `loadWallets`;
  - `recordedFork` and `assertEnvOnFork`;
  - `M.readRpc`.
- Produces:
  - the CLI `node scripts/fork-sim/supportSim.js [--scenario file] [--slippage-bps 1000] [--rpc url]`;
  - `walletsFor(provider, walletsFile)` → `{ signers, wallets }`;
  - `out/support-key.jsonl`, `out/support-key.csv` and `out/support-summary.json`, and a copy of the three in `out/support-runs/<fromBlock>-<token>/` (Task 8's `archive`).
  - The summary says how to repeat the run and where a detector reads: `scenarioFile`, `scenarioSha256` and `scenarioContent` (the file as run), `simEnv` (the `SIM_*` values the run read), `expect`, `startAt` (when the bot could first act: the quiet clock's start while no outside swap has come, which `checkKey` needs), and `detector` (the fork block, the token, pool, hook, PoolManager and router, the block range, the wallets by name, and notes on blocks, funding and time).

The order inside `main` is part of the safety. Everything that needs no chain comes first: the scenario, the settings, the launch file, the wallets file and the fork record. Then the ELYMM refusal. Then `connectFork` and `assertEnvOnFork`. A bad input stops the sim before any request.

When to start it: the launch's first buy is an outside swap, and the quiet clock runs from it. Started more than `SIM_LOW_VOLUME_GAP_MIN` after the launch (or after a longer anti-snipe window), the bot activates at `startAt`, before the pump, as the owner's rule says. Its activation and round-trip ids are then one higher than the default scenario's notes; on the in-memory pool with a 400 s window such a run makes seven activations, and all 17 checks pass. `supportE2E.js` runs `launch.js --window 60` and this runner back to back, so its run has no such activation. The README says so.

- [ ] **Step 1: Write the checks**

```bash
node - <<'EOF'
const assert = require('node:assert/strict');
const S = require('./scripts/fork-sim/supportSim');
assert.equal(typeof S.walletsFor, 'function');
console.log('supportSim: ok');
EOF
# Refused before any request: a bad setting, then a missing scenario file.
SIM_QUIET_MIN=0 node scripts/fork-sim/supportSim.js; echo "exit $?"
node scripts/fork-sim/supportSim.js --scenario does-not-exist.json; echo "exit $?"
```

- [ ] **Step 2: Run them to see them fail**

Run the commands from Step 1, with no fork running.
Expected: FAIL: `Error: Cannot find module './scripts/fork-sim/supportSim'`, and the CLI line fails the same way.

- [ ] **Step 3: Write the implementation**

Create `scripts/fork-sim/supportSim.js`:

```js
'use strict';
// The support sim (README.md, "supportSim.js"): test data for a manipulation detector, on the local
// fork ONLY. A bot wallet trades two patterns on a fresh token while scripted outside traders move the
// price, and every transaction is written to an answer key:
//   quiet_round_trip     the bot starts stopped. It activates when no outside swap (a buy or a sell)
//                        came for SIM_QUIET_MIN minutes, or when the outside swaps of the last
//                        SIM_LOW_VOLUME_WINDOW_MIN come to under SIM_LOW_VOLUME_HYPE and the last is
//                        SIM_LOW_VOLUME_GAP_MIN old. While active: a small buy, a short hold, a sell of
//                        exactly the tokens it got, again every SIM_QUIET_EVERY_MIN. The first outside
//                        swap stops it; a round trip holding then still sells
//   dump_support_ladder  the price SIM_DUMP_TRIGGER_PCT below the rolling 24 h high: a small buy,
//                        then another every SIM_FOLLOW_WAIT_MIN while no outside buyer follows,
//                        until followed, recovered, or out of buys or budget
// This is test data only. It is never ported to ELYMM's live code (src/, agent.js, server.js).
//
//   node scripts/fork-sim/supportSim.js [--scenario <file>] [--slippage-bps 1000] [--rpc http://127.0.0.1:8545]
//
// Needs a fork from fork.js (out/fork.json), wallets from accounts.js (out/wallets.json) and a fresh
// token from launch.js (out/launch.json). Settings: SIM_* in the environment (never a .env file),
// then the scenario's. Writes out/support-key.jsonl, out/support-key.csv and out/support-summary.json.
//
// It moves the fork's clock forward (evm_increaseTime). It refuses to start while ELYMM runs on the
// fork, and ELYMM must never be started on this fork afterwards: stop it, start a new one.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { parseArgs } = require('node:util');
const { FILES, CHAIN_ID, readJson } = require('./config');
const { connectFork, forkSigner, ForkGuardError } = require('./safety');
const { forkUrlFromArgs } = require('./fork');
const { loadWallets } = require('./accounts');
const { recordedFork, assertEnvOnFork } = require('./simenv');
const { DEFAULT_SUPPORT_SCENARIO, loadSupportScenario } = require('./supportScenario');
const { readSettings, simEnvOf } = require('./supportLogic');
const { runSupport } = require('./supportRun');
const K = require('./supportKey');
const C = require('./supportChain');
const M = require('./montra');

// The sim's wallets by name, each with a signer from forkSigner (which refuses the owner's real wallets).
function walletsFor(provider, w) {
  const named = [['owner', w.owner], ['fee', w.fee], ['bot', w.bot], ...w.traders.map((t, i) => [`trader${i + 1}`, t])];
  const signers = Object.fromEntries(named.map(([name, x]) => [name, forkSigner(provider, x.privateKey)]));
  const byName = (name) => {
    if (!signers[name]) throw new Error(`the scenario names ${name}, but out/wallets.json has no such wallet`);
    return { name, address: signers[name].address };
  };
  return { signers, wallets: { bot: byName('bot'), byName } };
}

async function main() {
  const { values } = parseArgs({
    options: {
      scenario: { type: 'string', default: DEFAULT_SUPPORT_SCENARIO },
      'slippage-bps': { type: 'string', default: '1000' },
      rpc: { type: 'string' },
    },
  });
  // Everything that needs no chain first: a bad scenario or setting stops the sim before a request.
  const scenario = loadSupportScenario(values.scenario);
  const scenarioText = fs.readFileSync(values.scenario, 'utf8');
  const simEnv = simEnvOf(process.env);
  readSettings({ ...simEnv, ...(scenario.settings || {}) });
  const launch = readJson(FILES.launch);
  const walletFile = loadWallets();
  const fork = recordedFork();
  C.refuseIfElymmRuns();
  const provider = await connectFork(forkUrlFromArgs(values.rpc), { port: Number(fork.port) });
  try {
    const probe = await assertEnvOnFork({ MONTRA_RPC_URL: provider.forkUrl, READ_RPC_URL: provider.forkUrl }, fork);
    const rpc = await M.readRpc(provider.forkUrl);
    const { signers, wallets } = walletsFor(provider, walletFile);
    const { pool, launchFill } = await C.checkLaunch({ provider, launch, wallets: walletFile, probe });
    const chain = C.forkChain({ provider, rpc, launch, pool, signers, slippageBps: Number(values['slippage-bps']) });
    const writer = K.createKeyWriter();
    const started = await chain.head();
    console.log(`support: scenario "${scenario.name}" on ${launch.symbol} ${launch.token}, fork ${provider.forkUrl} (fork block ${probe.forkBlockNumber}), bot ${wallets.bot.address}`);
    const out = await runSupport({ chain, wallets, scenario, env: process.env, writer, launchFill, log: (l) => console.log(l) });
    const head = await chain.head();
    const fromBlock = launchFill ? launchFill.block : started.block;
    const summary = writer.finish({
      scenario: scenario.name, scenarioFile: values.scenario, complete: !out.error, error: out.error ? out.error.message : null,
      // To repeat the run: this scenario (scenarioContent, its sha256) with these SIM_* values (simEnv),
      // on a fork of the same block. Only the in-memory pool repeats it exactly (README.md).
      scenarioSha256: crypto.createHash('sha256').update(scenarioText).digest('hex'), scenarioContent: JSON.parse(scenarioText), simEnv,
      expect: scenario.expect || null,
      fork: { url: provider.forkUrl, chainId: CHAIN_ID, forkBlockNumber: probe.forkBlockNumber, anvilPid: fork.anvilPid, startedAt: fork.startedAt || null },
      token: launch.token, poolId: launch.poolId, symbol: launch.symbol, bots: [wallets.bot.address.toLowerCase()],
      fromBlock, toBlock: head.block, startedAtBlock: started.block,
      warpedSec: out.warpedSec, clockAheadSec: head.time - Math.floor(Date.now() / 1000),
      settings: out.settings, settingsChanges: out.settingsChanges, startAt: out.startAt,
      detector: {
        rpc: provider.forkUrl, chainId: CHAIN_ID, forkBlockNumber: probe.forkBlockNumber,
        token: launch.token, poolId: launch.poolId, poolManager: launch.addresses.poolManager, hook: launch.hook, router: launch.addresses.router,
        fromBlock, toBlock: head.block,
        bots: [wallets.bot.address.toLowerCase()],
        wallets: Object.fromEntries(Object.entries(signers).map(([name, s]) => [name, s.address.toLowerCase()])),
        blocks: `read from fromBlock, never below forkBlockNumber + 1 (${probe.forkBlockNumber + 1}): blocks up to the fork block are the public chain's, served through the fork`,
        trader: 'tx.from of each swap transaction (the Swap event names the router)',
        funding: 'every wallet was funded with anvil_setBalance: no funding transfer is on chain, so there is no funder to trace',
        time: 'block timestamps: chain time, ahead of the wall clock by clockAheadSec. Never measure time in blocks: a warp is a single block, this fork mines one block a second, Elysium about ten',
        keep: 'the fork keeps this state only while it runs: fork.js --stop discards it',
      },
      warning: 'The support sim moved this fork\'s clock forward. Never start ELYMM on this fork: stop it (fork.js --stop) and start a new one.',
    });
    const reasons = summary.episodes.map((e) => `${e.id} ${e.endReason} after ${e.buys} buys (${e.spentHype} HYPE)`).join('; ');
    console.log(`support: ${out.error ? 'STOPPED' : 'done'}: ${summary.counts.swaps} swaps (${JSON.stringify(summary.counts.byLabel)}), ${summary.roundTrips.length} round trips; episodes: ${reasons || 'none'}`);
    console.log(`support: the bot activated ${summary.activations.length} times (${JSON.stringify(summary.counts.activateReasons)}); outside swaps stopped it ${JSON.stringify(summary.counts.stopSides)}`);
    console.log(`support: blocks ${summary.fromBlock}-${summary.toBlock}; the fork's clock is ${summary.clockAheadSec} s ahead of the wall clock: never start ELYMM on this fork`);
    console.log(`support: key in out/support-key.jsonl and out/support-key.csv, summary in out/support-summary.json, a copy kept in out/${summary.archive}; check it with supportCheck.js (a kept run: --run ${summary.archive})`);
    if (out.error) process.exitCode = 1;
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

module.exports = { walletsFor };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --check scripts/fork-sim/supportSim.js`, then the commands from Step 1.
Expected:
- `supportSim: ok`;
- the bad setting prints `Error: SIM_QUIET_MIN: must be above 0, got 0` and exits 1;
- the missing scenario prints `ENOENT` and exits 1.
Neither made a request: no fork is running, and both stopped before `connectFork`.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportSim.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): supportSim.js runs the scenario on the fork and writes the answer key

It checks everything it can without the chain first: the scenario, the settings, the launch file,
the wallets file and the fork record. Then it refuses if ELYMM runs, connects through the guard and
checks that the fork is the recorded one. It runs the loop on throwaway wallets and writes the key
and a summary that tells a detector where to read: the fork block, the token, pool, hook and router,
the wallets by name, how they were funded, and that time is measured in seconds, never blocks. The
summary holds the scenario as run (and its sha256), the SIM_* values and the bot's start time, it
counts the bot's activations and stops, and a copy of the run is kept in out/support-runs/. It warns that ELYMM must never run on this fork, because its clock is
now ahead.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 13: The key check on the fork

**Files:**
- Create: `scripts/fork-sim/supportCheck.js`

**Interfaces:**
- Consumes:
  - `readKey`, `checkKey` and `KEY_FILES`;
  - `readSwapLogs`;
  - `recordedFork` and `assertEnvOnFork`;
  - `connectFork`;
  - `OUT_DIR` and `readJson`.
- Produces: the CLI `node scripts/fork-sim/supportCheck.js [--run support-runs/<fromBlock>-<token>] [--rpc url]`, and `support-check.json` next to the key it read (`out/`, or the kept run's directory): `{ checkedAt, ok, passed, total, fromBlock, toBlock, chainSwaps, checks }`.
  - The first check is "the key is from this fork (fork block, anvil pid), after its fork block, and on this token". When it fails, the check stops there, before any read of the run's blocks: one check, exit 1.
  - Then `checkKey`'s 12 integrity checks (the switch's three read the summary's `startAt` and `settings` and the key's activation, stop and `settings_changed` records; nothing more from the chain), and the coverage checks the scenario's `expect` names. The default scenario: 1 + 12 + 5 = 18. The window scenario: 1 + 12 + 3 = 16.
  - The pool it reads is the one the summary's `detector` names, so a kept run checks out after `out/launch.json` moved on to another token, while its fork runs.

- [ ] **Step 1: Write the check**

```bash
node scripts/fork-sim/supportCheck.js; echo "exit $?"
node scripts/fork-sim/supportCheck.js --run support-runs/none; echo "exit $?"
```

- [ ] **Step 2: Run it to see it fail**

Run the commands from Step 1, with no fork running and no `scripts/fork-sim/out/support-key.jsonl`.
Expected: FAIL: `Cannot find module` for `scripts/fork-sim/supportCheck.js`, twice.

- [ ] **Step 3: Write the implementation**

Create `scripts/fork-sim/supportCheck.js`:

```js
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
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --check scripts/fork-sim/supportCheck.js`, then the command from Step 1.
Expected:
- `Error: scripts/fork-sim/out/support-key.jsonl does not exist yet: run scripts/fork-sim/supportSim.js first` (backslashes on Windows), and exit 1;
- `Error: scripts/fork-sim/out/support-runs/none/support-key.jsonl does not exist yet: ...`, and exit 1.
No request was made. If an earlier run left a key in `out/`, the first says `out/fork.json names no running fork` instead. That is also exit 1 with no request.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportCheck.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): supportCheck.js reads the key back against the fork

It first checks that the key belongs to this fork, after its fork block, and to this token; if not,
it stops there and reads nothing more from the chain. Then it reads the run's blocks the way ELYMM's
ingest reads them, with the trader taken from tx.from, from the pool the summary's detector names,
and runs checkKey. --run checks a run kept in out/support-runs/ while its fork still runs. Each
check prints PASS or FAIL, and the evidence goes next to the key in the self-test's style. It exits
1 if any check fails.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 14: The end-to-end script

**Files:**
- Create: `scripts/fork-sim/supportE2E.js`

**Interfaces:**
- Consumes: the harness's own CLIs, run as child processes the way a person runs them: `procs.js`, `fork.js`, `accounts.js`, `launch.js`, `supportSim.js` (Task 12) and `supportCheck.js` (Task 13). `readJson` and `writeJson` (`config.js`).
- Produces:
  - the CLI `node scripts/fork-sim/supportE2E.js [--scenario <file>] [--fork-block <N>]`. It is manual: it starts a fork, so `npm test` never runs it, and no test loads it.
  - `out/support-e2e.json` `{ endedAt, ok, interrupted, scenario, forkBlock, check, steps }`, and exit 1 when a step failed.
  - `runCli(script, args, { timeoutMs })` → `{ code, out, ms }`.

The order is the hard safety line's: `fork.js --detach`, `accounts.js --new`, `launch.js`, the sim, the key read back, then `fork.js --stop` and `procs.js` exit 0. The last two run in a `finally`, also after a failed step or Ctrl+C. Before anything starts, `procs.js` must exit 0. If something of the harness is already running, the script stops nothing: it says what is running and fails. So `fork.js --stop` only ever stops the fork this script started.

This is fork glue, so `npm test` does not load it. The check below loads it with no fork and starts nothing.

- [ ] **Step 1: Write the load check**

Run it from the repo root; Step 4 runs it again:

```bash
node - <<'EOF'
const assert = require('node:assert/strict');
const E = require('./scripts/fork-sim/supportE2E');
assert.deepEqual(Object.keys(E), ['runCli']);
console.log('supportE2E: ok');
EOF
```

- [ ] **Step 2: Run it to see it fail**

Run the command from Step 1.
Expected: FAIL: `Error: Cannot find module './scripts/fork-sim/supportE2E'`.

- [ ] **Step 3: Write the implementation**

Create `scripts/fork-sim/supportE2E.js`:

```js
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
      const c = readJson('support-check.json');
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
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --check scripts/fork-sim/supportE2E.js`, then the command from Step 1.
Expected: no syntax error, then `supportE2E: ok`. Nothing was started: the module runs `main` only as a CLI.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures. No test loads `supportE2E.js`.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/supportE2E.js
git commit -m "$(cat <<'EOF'
feat(fork-sim): supportE2E.js runs the support sim end to end on a fresh fork

It runs the harness's own CLIs as a person would: fork.js --detach, accounts.js --new, launch.js,
supportSim.js, supportCheck.js, then a second supportSim.js that must be refused. fork.js --stop
and a final procs.js run in a finally, also after a failure or Ctrl+C. It starts only when nothing
of the harness runs, and it stops nothing it did not start. The children get no SIM_* values, so
the scenario file says what runs. Evidence in out/support-e2e.json. It is manual: it starts a fork,
so npm test never runs it.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 15: The README

**Files:**
- Modify: `scripts/fork-sim/README.md` (five places)
- Create: `test/supportSimDocs.test.js`

**Interfaces:**
- Consumes: `SETTINGS` (Task 2).
- Produces: the support sim's documentation, and a test that keeps the README in step with `SETTINGS`.

- [ ] **Step 1: Write the failing test**

Create `test/supportSimDocs.test.js`:

```js
'use strict';
// The fork-sim README documents the support sim (testnet-patterns plan, Task 15): every setting with
// its default, the files it writes, how a detector reads the fork, and that ELYMM never runs on a fork
// the sim has warped. Reads one file.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { SETTINGS } = require('../scripts/fork-sim/supportLogic');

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
});
```

- [ ] **Step 2: Run it to see it fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimDocs.test.js`
Expected: FAIL in both tests. The first misses `` | `SIM_QUIET_MIN` | 10 | ``; the second misses `### supportSim.js`.

- [ ] **Step 3: Edit the README**

Make five exact replacements in `scripts/fork-sim/README.md`.

(a) The intro's test rule. Replace:

```markdown
`src/learn/rpc.js`), so what the harness sees is what ELYMM sees. There are no `*.test.js` files
here on purpose: `npm test` globs `scripts/**/*.test.js` and must not start a fork.
```

with:

```markdown
`src/learn/rpc.js`), so what the harness sees is what ELYMM sees. There are no `*.test.js` files
here on purpose: `npm test` globs `scripts/**/*.test.js` and must not start a fork. The support
sim's pure parts are tested from `test/` instead (`test/supportSimLogic.test.js` and its
neighbours), on an in-memory pool; those tests load none of the chain code.
```

(b) "The pieces": after the `elymmGuardCheck.js` row, add:

```markdown
| `supportSim.js` + `scenario.support.json`, `scenario.support.window.json` | Test data for a manipulation detector: the bot's quiet round trips and dump-support ladder, with an answer key |
| `supportLogic.js`, `supportScenario.js`, `supportKey.js`, `supportRun.js` | The support sim's pure parts: decisions, scenario, key, run loop (tested from `test/`, no fork) |
| `supportChain.js` | The support sim's chain on the fork: reads, swaps and the clock warp |
| `supportCheck.js` | The support sim's answer key against the chain |
| `supportE2E.js` | The support sim end to end on a fresh fork, then the fork stopped (manual) |
```

(c) Right above `## Files in out/ (gitignored)`, insert:

```markdown
### supportSim.js

    node scripts/fork-sim/supportSim.js [--scenario file] [--slippage-bps 1000]

Test data for the owner's manipulation detector, on the fork only. The sim's bot wallet (`bot` in
`out/wallets.json`) trades two patterns on a fresh token while scripted outside traders move the
price. Every transaction and every bot decision goes into an answer key, labelled with the pattern
behind it. This is test data only: it is never ported to ELYMM's live code, and nothing in `src/`,
`agent.js`, `server.js`, `scripts/check.js` or the deployment loads it
(`test/forkSimIsolation.test.js` checks that).

Run it on a fork of its own, with a fresh token. `supportE2E.js` does all of this, and stops the
fork after:

    node scripts/fork-sim/fork.js --detach
    node scripts/fork-sim/accounts.js --new
    node scripts/fork-sim/launch.js --window 60
    node scripts/fork-sim/supportSim.js
    node scripts/fork-sim/supportCheck.js

It refuses a pool that has any swap besides the launch's first buy, so run `launch.js` again before
each run. The default scenario covers about 2 hours of chain time in a few minutes of wall time.

Start `supportSim.js` within `SIM_LOW_VOLUME_GAP_MIN` (5 minutes) of `launch.js`, with an anti-snipe
window shorter than that (the 60 s above). The launch's first buy is an outside swap, so a later
start meets a low-volume chart and the bot activates at once, before the pump. That is the owner's
rule. Its activations and round trips are then numbered one higher than the scenario's notes say;
on the in-memory pool with a 400 s window such a run makes seven activations, the first stopped by
the pump, and all 17 checks pass.

**Never start ELYMM on a fork the support sim has run on.** The sim moves the fork's clock forward
with `evm_increaseTime`, so an hour of quiet takes seconds. ELYMM's windows run on `Date.now()`, so
on that fork they would disagree with the chain. The sim refuses to start, and to warp, while ELYMM
runs on the fork. Afterwards stop the fork (`fork.js --stop`) and start a new one.

The two patterns:

- `quiet_round_trip`. The bot starts stopped, and a switch turns its round trips on and off. It
  activates when no outside swap has come for `SIM_QUIET_MIN` minutes of chain time (reason
  `quiet`), or earlier on a low-volume chart: the outside swaps of the last
  `SIM_LOW_VOLUME_WINDOW_MIN` minutes come to under `SIM_LOW_VOLUME_HYPE` pool-side, and the last
  one is at least `SIM_LOW_VOLUME_GAP_MIN` minutes old (reason `low_volume`; `quiet` when both
  hold). The quiet clock runs from the last outside swap, even one from before the sim started
  (the launch's first buy is one); with none yet, from when the bot may first act. While active,
  the bot buys a random amount from `SIM_QUIET_BUY_MIN_HYPE` to
  `SIM_QUIET_BUY_MAX_HYPE` at once, holds it for a random `SIM_QUIET_HOLD_MIN_SEC` to
  `SIM_QUIET_HOLD_MAX_SEC`, then sells exactly the tokens that buy got; the next round trip starts
  `SIM_QUIET_EVERY_MIN` minutes after the last one's buy. The first outside swap after the
  activation, a buy or a sell, stops it: no round trip starts until it activates again, and one
  already holding still sells at its hold's end (`afterStop` in the key). An outside swap is a buy
  or a sell of at least `SIM_OUTSIDE_MIN_HYPE` on the pool side by any wallet but the bot's (the
  owner and fee wallets count); dust is not. No round trip starts while a ladder episode is open
  (the switch still activates and stops underneath), and a sell due then waits for the episode's
  end (`deferredBy` in the key).
- `dump_support_ladder`. H24 is the highest of the last 1440 one-minute closes
  (`SIM_DUMP_WINDOW_H` x 60), the current minute's included: a minute leaves the window 24 hours
  after it began, and a minute with no swap keeps the close before it. H24 counts every swap, the
  bot's own included. When the price is `SIM_DUMP_TRIGGER_PCT` or more below H24, an episode opens
  and the bot buys `SIM_LADDER_FIRST_HYPE`. If no outside buy comes within `SIM_FOLLOW_WAIT_MIN`
  minutes, it buys `SIM_LADDER_STEP_HYPE`, and so on. The episode ends, first match wins:
  `followed` (an outside buy came), `recovered` (the price is back above the trigger level),
  `stop_below` (the price is `SIM_LADDER_STOP_BELOW_PCT` below H24; off by default), `max_buys`
  (right after the `SIM_LADDER_MAX_BUYS`-th buy), `budget` (right after the buy that left too little
  for the next full one within `SIM_LADDER_MAX_HYPE`; no cut-down buy), or `run_end`. With the stop
  on, a dump at or past it opens nothing and buys nothing; the ladder stays armed for a bounce back
  into the band. The ladder never sells. One episode at a time, and the next one opens only after
  the price has been above the trigger level again.

Settings come from the defaults, then `SIM_*` variables in the environment (never from a `.env`),
then the scenario's `settings`, then each `set` phase. An unknown `SIM_*` name stops the sim, and
so does a `set` while an episode is open. `SIM_OUTSIDE_MIN_HYPE` is set once for the run, in the
environment or the scenario's `settings`: a `set` may not change what counts as an outside swap.

| Setting | Default | Meaning |
| --- | --- | --- |
| `SIM_QUIET_MIN` | 10 | minutes with no outside swap before the bot activates (`quiet`) |
| `SIM_LOW_VOLUME_WINDOW_MIN` | 30 | the low-volume window, in minutes (above 0) |
| `SIM_LOW_VOLUME_HYPE` | 0.5 | the bot activates (`low_volume`) when the window's outside swaps come to under this, pool-side HYPE (above 0) |
| `SIM_LOW_VOLUME_GAP_MIN` | 5 | ... and the last outside swap is at least this many minutes old (0 or more, under `SIM_QUIET_MIN`) |
| `SIM_QUIET_EVERY_MIN` | 5 | minutes from one round trip's buy to the next one's, while active |
| `SIM_QUIET_BUY_MIN_HYPE` | 0.05 | the smallest round-trip buy |
| `SIM_QUIET_BUY_MAX_HYPE` | 0.2 | the largest round-trip buy |
| `SIM_QUIET_HOLD_MIN_SEC` | 60 | the shortest hold |
| `SIM_QUIET_HOLD_MAX_SEC` | 180 | the longest hold |
| `SIM_OUTSIDE_MIN_HYPE` | 0.015 | the smallest outside swap (a buy or a sell), pool-side HYPE (ELYMM's `OUTSIDE_SWAP_MIN_QUOTE`) |
| `SIM_DUMP_WINDOW_H` | 24 | the rolling high's window, in hours |
| `SIM_DUMP_TRIGGER_PCT` | 35 | how far below the high an episode opens |
| `SIM_LADDER_FIRST_HYPE` | 0.1 | the first ladder buy |
| `SIM_LADDER_STEP_HYPE` | 0.1 | each later ladder buy |
| `SIM_FOLLOW_WAIT_MIN` | 5 | minutes the ladder waits for a follower after each buy |
| `SIM_LADDER_MAX_HYPE` | 2 | the HYPE one episode may spend |
| `SIM_LADDER_MAX_BUYS` | 10 | the buys one episode may make |
| `SIM_LADDER_STOP_BELOW_PCT` | 0 (off) | end the episode this far below the high, and open none there (above the trigger, below 100) |
| `SIM_SEED` | support-sim | the seed of the round trips' sizes and holds: the same seed draws the same sizes and holds |

The default scenario (`scenario.support.json`):

| Phase | What happens |
| --- | --- |
| window-end | the anti-snipe fee falls to the pool fee; the bot never buys before |
| pump | trader1-3 buy 32 HYPE: about 3x the opening price |
| quiet-1 | 13 minutes with no outside swap: the bot activates (A1, `quiet`) at +10 minutes and runs a round trip |
| stop-on-sell | trader5 buys 0.005 HYPE (dust: it stops nothing), then trader3 sells 2%: the outside sell stops A1 |
| quiet-1b | 10.5 quiet minutes: A2 activates (`quiet`) and starts a round trip |
| hold-1 | until A2's round trip holds its tokens |
| stop-on-buy | trader5 buys 0.1 HYPE during that hold: the outside buy stops A2, and the held round trip still sells |
| low-volume | 6 minutes: once the pump leaves the 30-minute window, the outside volume is under 0.5 HYPE and the last outside swap 5 minutes old: A3 activates (`low_volume`) and starts a round trip |
| hold | until A3's round trip holds its tokens |
| dump-1 | outside sells to 40% below the high, during that hold: it stops A3, E1 opens and buys 0.1 HYPE; the held round trip's sell waits |
| ladder-1 | ladder buys 2 and 3, five minutes apart; the bot activates underneath (A4), with no round trip during E1 |
| follower | trader4 buys 0.5 HYPE: E1 ends `followed`, A4 stops, and the held round trip sells |
| recovery-1 | buys back to 25% below the high: the ladder re-arms |
| noise-1, noise-1b, noise-1c | trader5 and trader6 trade both ways (0.02-0.3 HYPE buys, sells; trader6 sells all it bought): false-alarm data |
| dump-2 | sells to 45% below: E2 |
| noise-2 | a 0.005 HYPE buy (dust) and a sell: neither is a follower |
| ladder-2 | ten buys: E2 ends `max_buys` right after the tenth; the bot activated during E2 (A5), so a round trip starts |
| smaller-budget | `SIM_LADDER_MAX_HYPE` is 0.5 from here, still 0.1 HYPE a buy |
| recovery-2 | back to 25% below: the ladder re-arms, and A5 stops while its round trip holds |
| dump-3 | to 45% below: E3 |
| ladder-3 | five 0.1 HYPE buys; a sixth would pass 0.5 HYPE: E3 ends `budget` right after the fifth; the bot activated during E3 (A6) |
| quiet-2 | 8 minutes: A6's round trips |
| tail | trader6 buys 0.3 HYPE: the outside buy stops A6 |

On the in-memory pool of `test/supportRun.test.js` it makes 56 swaps over about 2.2 hours of chain
time: 26 organic (14 of them noise), 6 round trips (12 swaps) and 18 ladder buys. The bot activates
six times, five times `quiet` and once `low_volume` (A3, 5.3 minutes after the last outside swap,
with 0.27 HYPE of outside swaps in the window); outside swaps stop it twice by a sell and four
times by a buy. Three round trips come before the first dump; RT2 sells after the buy that stopped
A2, and RT3 holds through E1 (`deferredBy` E1). E1 ends `followed` after 3 buys (0.3 HYPE), E2
`max_buys` after 10 (1.0 HYPE), E3 `budget` after 5 (0.5 HYPE). Every episode's H24 there is the
close of RT1's quiet buy: the bot's own buy set the high.

`scenario.support.window.json` shows the 24 h window on the chain: a pump to a high H, a dip to
0.8 H, then 25 hours with no trade. A sell to 40% below H then opens nothing, because H left the
window. A sell to 40% below the 24 h high (the dip's close, carried) opens E1. The bot never
activates in it (`SIM_QUIET_MIN` 2000, `SIM_LOW_VOLUME_GAP_MIN` 1999), so it makes no round trips.

Only the in-memory pool repeats a run exactly. On the fork the block producer's timing moves the
blocks a little, and the public chain moves on, so the same scenario gives a key of the same shape,
not the same bytes. To come close, fork the same block and reuse the wallets:
`fork.js --detach --fork-block <the summary's forkBlockNumber>`, then `accounts.js` without
`--new`, while the public RPC still serves that block. The summary keeps the scenario as run
(`scenarioContent`, `scenarioSha256`) and the `SIM_*` values (`simEnv`).

**Scenario format.** A phase gives exactly one of:

- `trades`: a list of `{ wallet, side, role, hype | pct | toDrawdownPct }`, with `gapSec` of chain
  time before each. `toDrawdownPct` sells (a `dump`) or buys (a `recovery`) until the price is that
  far below H24; a dump's `wallet` may be a list, each selling in turn.
- `quietMin`: minutes of chain time with no outside trade (the bot acts meanwhile)
- `waitFor`: `"window-end"`, `"ladder-buys"` with a `count`, `"episode-end"`, or
  `"round-trip-holding"` (until a round trip holds its tokens, so the next step lands in its hold)
- `set`: `SIM_*` settings from here on (never inside an episode, and not `SIM_OUTSIDE_MIN_HYPE`)

The wallet is `owner`, `fee` or `traderN`; the bot wallet is the sim's own. The roles are `pump`,
`dump`, `follower`, `recovery` and `noise` (the launch's first buy is recorded as `launch`). A
scenario's `expect` (`labels`, `endReasons`, `episodes`, `activateReasons`, `stopSides`,
`stopWhileHolding`) says what its run must show: `supportCheck.js` checks it.

**The answer key.** `out/support-key.jsonl` has one record a line, in the order things happened,
each numbered (`seq`):

- `kind: "swap"`: `label` (`organic`, `quiet_round_trip` or `dump_support_ladder`), `id` (`RT1`...
  or `E1`...), `step` (`quiet_buy`, `quiet_sell`, `ladder_buy_N`, or the organic trade's role),
  `role`, `wallet`, `address`, `side`, `tx`, `block`, `time`, `timeIso`, `hypeIn`, `hypeOut`,
  `tokensIn`, `tokensOut`, `poolQuoteHype`, `hookFeeHype`, `priceBefore` and `priceAfter` (HYPE per
  token), `dust`, `outsideSwap` (it would stop the bot), `outsideBuy` (it would follow a ladder
  buy), and `trigger`: what the bot saw (the price, H24 with the minute and `h24Tx` that set it,
  the trigger level, the drawdown), and why it acted (a round trip's buy: `activationId`,
  `activateReason`, `quietForMin`, `lastOutsideSwapTx`, `everyMin`; its sell: `afterStop`,
  `heldSec`, `deferredBy`; a ladder buy: `spentHypeBefore`, `followWaitMin`, `stopBelowPct`).
- `kind: "approve"`: an approval before a wallet's first sell.
- `kind: "failed"`: a transaction the chain reverted (`what`: `approve` or `swap`); the run stopped
  right after it.
- `kind: "event"`: `quiet_activate` (`id` `A1`..., with `reason` `quiet` or `low_volume`,
  `quietSince`, `quietForMin`, `lastOutsideSwapTx`, `outsideVolumeHype` and the settings that
  decided it), `quiet_stop` (with `stoppedBy`, the outside swap that stopped the bot: its `tx`,
  `wallet`, `address`, `side` and pool-side `hype`; and `holding`, the round trip holding then),
  `episode_open`, `episode_end` (with `reason`, `buys`, `spentHype`, `followerTx`), each with the
  view the bot decided on, and `settings_changed`.

`out/support-key.csv` has the swap records, one a row. `out/support-summary.json` has the run: the
fork, the token, the blocks, the settings, the scenario as run (`scenarioContent`,
`scenarioSha256`, `simEnv`, `expect`), `startAt` (when the bot could first act), the counts, each
episode and round trip, each activation (`activations`: its reason, its round trips and the swap
that stopped it), `clockAheadSec`, and `detector`. A copy of all three stays in `out/support-runs/<fromBlock>-<token>/` (the summary's
`archive`), so the next run does not overwrite it.

**Pointing a detector at it.** Keep the fork running while the detector reads: `fork.js --stop`
discards the chain.

- RPC `http://127.0.0.1:8545`, chain id 99901 (an anvil fork: `anvil_nodeInfo` answers).
- The token, pool id, PoolManager, hook and router, the bot wallet and every wallet by name are in
  the summary's `detector`.
- Read from the summary's `fromBlock` to its `toBlock`, never below `forkBlockNumber` + 1: anvil
  fetches the blocks up to the fork block from the public chain.
- The trader of a swap is the transaction's `tx.from`; the `Swap` event's sender is the router.
- The wallets were funded with `anvil_setBalance`: no funding transfer is on chain, so there is no
  funder to trace.
- Time is the block timestamp, never the wall clock: the chain is `clockAheadSec` ahead. Never
  measure time in blocks: a warp is a single block, the fork mines one block a second, and Elysium
  about ten.
- To watch the run live, read `out/launch.json`'s `token` and `launchBlock` as soon as `launch.js`
  is done, and follow the pool from there.
- H24 counts every swap, the bot's own included: a high may be the bot's own buy (`h24Tx`).
- Score by `tx`: `label` names the pattern (or `organic`), `id` the round trip or episode; a round
  trip's `activationId` names the activation it ran in.

### supportCheck.js

    node scripts/fork-sim/supportCheck.js [--run support-runs/<fromBlock>-<token>]

The key against the chain. It reads the key and the summary (`--run`: a run kept under `out/`,
while its fork still runs), then the pool's swaps over the run's blocks the way ELYMM's ingest
reads them (`readback.js`), from the pool the summary's `detector` names. First it checks that the
key is from this fork, after its fork block, and on this token; if not, it stops there and reads
nothing more. Then these integrity checks, on every run:

- the run completed;
- every swap on chain in those blocks has exactly one key record, every swap in the key is on chain,
  and both agree on the trader (`tx.from`), side, block, time and pool-side HYPE;
- every episode opened at or below its trigger level and ended;
- each round trip sold exactly what its buy got, after its hold, from the bot wallet, and none
  landed inside an episode;
- ladder buys are `SIM_FOLLOW_WAIT_MIN` apart, the only outside buy inside an episode is the
  follower that ended it, and no ladder buy came at or past the deepest-drop stop;
- every round trip's buy lies inside its own activation's active span (an active span ends at the
  first outside swap after the activation; its sell may come after the stop, and `afterStop` says
  so); every stop names that swap as the key has it (its tx, wallet, address, side, pool-side
  HYPE, block and time) and the round trip holding then, and every activation met by an outside
  swap stopped; every activation came while the bot was stopped, under the run's settings (the
  summary's `settings` and each `set` before it), and its reason and values agree with the key's
  swaps.

Then the coverage checks the scenario's `expect` names: the labels the run must have, the end
reasons, the number of episodes, the activation reasons, the sides of the outside swaps that
stopped the bot, and a stop during a round trip's hold. A scenario of organic trades only names
none, and checks out. The default scenario: 1 + 12 + 5 = 18 checks; the window scenario: 16. Evidence in
`support-check.json` next to the key; it exits 1 if a check fails.

### supportE2E.js

    node scripts/fork-sim/supportE2E.js [--scenario file] [--fork-block N]

The support sim end to end, as the commands above, on a fresh fork: `procs.js` must find nothing
running first (it stops nothing it did not start), then `fork.js --detach`, `accounts.js --new`,
`launch.js --window 60`, `supportSim.js`, `supportCheck.js`, and a second `supportSim.js` that must
be refused. `fork.js --stop` and a final `procs.js` (exit 0) run after, also after a failure or
Ctrl+C. The children get no `SIM_*` values: the scenario file says what runs. Evidence in
`out/support-e2e.json`. It starts a fork, so it is manual: `npm test` never runs it.
```

(d) "Files in out/": after the `selftest.json` row, add:

```markdown
| `support-key.jsonl`, `support-key.csv` | the support sim's answer key: every swap, approval, failed transaction and bot decision, labelled |
| `support-summary.json` | the support sim's run: fork, token, blocks, the scenario as run, settings, episodes, round trips, the bot's activations, and how a detector reads it |
| `support-check.json` | the last `supportCheck.js` evidence (a kept run's sits in its own directory) |
| `support-runs/` | a copy of each support sim run's key and summary, by first block and token |
| `support-e2e.json` | the last `supportE2E.js` evidence |
```

(e) In "Findings and quirks", the clock bullet. Replace:

```markdown
  (24 h net-buy cap, quiet periods, trade gaps) line up with the chain. Do not use
  `evm_increaseTime`: ELYMM's `Date.now()` would then disagree with the chain.
```

with:

```markdown
  (24 h net-buy cap, quiet periods, trade gaps) line up with the chain. Do not use
  `evm_increaseTime`: ELYMM's `Date.now()` would then disagree with the chain.
  `supportSim.js` is the one exception: it warps the clock, so ELYMM must never run on a fork the
  support sim has run on (see its section).
```

- [ ] **Step 4: Run it to see it pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/supportSimDocs.test.js`
Expected: PASS, 2 tests.

- [ ] **Step 5: Run the suite**

Run: `npm test`
Expected: PASS, no failures.

- [ ] **Step 6: Commit**

```bash
git add scripts/fork-sim/README.md test/supportSimDocs.test.js
git commit -m "$(cat <<'EOF'
docs(fork-sim): the support sim: patterns, settings, the key, and how a detector reads the fork

The README now covers both patterns (behaviour 1 as the owner's switch: it activates on a quiet
pool or a low-volume chart, and the first outside swap stops it), every SIM_ setting with its
default, both scenarios, the scenario format and the answer key, field by field. It says how to point a detector at the fork:
RPC 127.0.0.1:8545, chain 99901, the summary's block range above the fork block, the trader from
tx.from, wallets funded with anvil_setBalance, block timestamps (never block counts), and keeping
the fork running. It says which checks supportCheck.js runs, how supportE2E.js runs it all, and
why ELYMM must never run on a fork the sim has warped. A test keeps the settings table in step
with the code.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

### Task 16: End-to-end run on a local fork (manual; never part of npm test)

**Files:**
- Modify: `scripts/fork-sim/README.md` (a "Last support sim run" section, from this run's numbers)

**Interfaces:**
- Consumes: `supportE2E.js` (Task 14), and through it the harness's `procs.js`, `fork.js`, `accounts.js`, `launch.js`, `supportSim.js` and `supportCheck.js`.
- Produces: evidence: `out/support-e2e.json`, `out/support-summary.json`, `out/support-check.json`, the kept copy in `out/support-runs/`, and the console output. It also adds a README section with the measured numbers.

The build's verifier runs this once, alone, on this machine. It needs Foundry's anvil, port 8545 free, and no ELYMM, mongod or other fork running. It reads the real chain only through anvil's `--fork-url`. Every step goes through the guard. `supportE2E.js` runs the whole sequence and stops the fork in a `finally`.

- [ ] **Step 1: Start clean**

Run: `node scripts/fork-sim/procs.js`
Expected: `procs: nothing of the harness is running; ports 8545, 27018 and 3299 are free`, exit 0.

If it lists anything, look at what each row names before stopping anything:
- A process that this worktree's own `out/fork.json`, `out/mongo.json` or `out/elymm.json` records: stop it with this worktree's `node scripts/fork-sim/elymm.js --stop`, `node scripts/fork-sim/mongo.js --stop` or `node scripts/fork-sim/fork.js --stop`, then run `procs.js` again.
- Anything else: a fork, mongod or ELYMM from another checkout (`D:\projects\EYLMM` itself runs the launch), or another program on port 8545. Stop nothing. End the task here and report what `procs.js` listed.

- [ ] **Step 2: Run it end to end**

Run: `node scripts/fork-sim/supportE2E.js`
Expected, exit 0, in a few minutes:
- `support-e2e: PASS nothing of the harness runs yet`.
- `fork: ready at http://127.0.0.1:8545: anvil/..., chain 99901, fork block N, ...`, then `support-e2e: PASS a fresh fork`.
- Each wallet funded with `code cleared`: owner 25, fee 2, bot 20, trader1-6 100 HYPE.
- `launch: FSIM 0x... launched in block M`, where M is above N, and `creator's first buy 0.1 HYPE`.
- `support: scenario "support-default" on FSIM 0x..., fork http://127.0.0.1:8545 (fork block N), bot 0x...`, the phases in order (`support: --- window-end`, `pump`, ... `tail`), each swap as a `support: #n` line.
- The switch: `A1 quiet_activate (quiet)`, then `A1 quiet_stop ...: stopped by trader3 sell ...`; `A2 quiet_activate (quiet)`, then `A2 quiet_stop ...: stopped by trader5 buy ..., RT2 holding`; `A3 quiet_activate (low_volume)` (5 to 10 minutes after the last outside swap, under 0.5 HYPE in the window), then `A3 quiet_stop ...: stopped by trader1 sell ..., RT3 holding` in dump-1. Later activations (`quiet`) come during the episodes and stop at the follower, recovery-2 and the tail.
- `E1 episode_open`, then `E1 episode_end (followed)`; `E2 ... (max_buys)`; `E3 ... (budget)`.
- `support: done: ... swaps (...), K round trips; episodes: E1 followed after 3 buys (0.3 HYPE); E2 max_buys after 10 buys (1.0 HYPE); E3 budget after 5 buys (0.5 HYPE)`. Expect K to be 4 or more. The in-memory pool gives 6; the real pool's liquidity and fees can move round-trip times a little.
- `support: the bot activated N times ({"quiet":...,"low_volume":...}); outside swaps stopped it {"sell":...,"buy":...}`, with both reasons and both sides. The in-memory pool gives 6 times, `{"quiet":5,"low_volume":1}`, `{"sell":2,"buy":4}`.
- `support: blocks A-B; the fork's clock is C s ahead of the wall clock: never start ELYMM on this fork`. C is about 7800.
- 18 `support-check: PASS ...` lines, then `support-check: 18/18 checks passed; evidence in scripts/fork-sim/out/support-check.json` (backslashes on Windows).
- The second run: `the pool has S swap(s) besides the launch's first buy: launch a fresh token (launch.js) for the support sim`, then `support-e2e: PASS a second run on the same token is refused`.
- `fork: stopped; no recorded fork process is running and port 8545 is free`, then `procs: nothing of the harness is running; ...`.
- `support-e2e: all 10 steps passed; evidence in out/support-e2e.json`.

If a step fails, the script still stops the fork and runs `procs.js`, and exits 1. `out/support-key.jsonl` holds every step of the sim before a stop, and its error names the phase. Find the cause before running again.

- [ ] **Step 3: Point a detector at it (optional; needs the fork running)**

`supportE2E.js` stops its fork. To keep one for a detector, run the commands of README.md's "supportSim.js" section by hand instead, then read `out/support-summary.json`'s `detector`: `http://127.0.0.1:8545` (chain 99901), from `fromBlock` to `toBlock`, the trader from `tx.from`, time from block timestamps. Stop it after with `fork.js --stop`, then check `procs.js` exits 0.

- [ ] **Step 4: Record the run in the README**

Add this section at the end of `scripts/fork-sim/README.md`, with the numbers this run printed:

```markdown
## Last support sim run (<date>, <passed>/<total> checks passed)

- `supportE2E.js`, all <steps> steps passed in <wall time>; fork block <N>, token <symbol> <address>, blocks <fromBlock>-<toBlock>.
- <swaps> swaps: <organic> organic, <round trips> round trips (<round-trip swaps> swaps), <ladder> ladder buys; <approvals> approvals.
- The bot activated <activations> times (<quiet> `quiet`, <low_volume> `low_volume`); outside swaps stopped it <sell stops> times by a sell and <buy stops> by a buy; <the round trips that sold after their stop>.
- E1 followed after 3 buys (0.3 HYPE); E2 max_buys after 10 (1.0 HYPE); E3 budget after 5 (0.5 HYPE). <deferred round trip, or "no round trip was held through an episode">.
- <warpedSec> s warped; the fork's clock ended <clockAheadSec> s ahead of the wall clock.
- A second run on the same token was refused (the fresh-pool rule); procs.js exit 0 after fork.js --stop.
```

Every `<...>` comes from this run's `out/support-e2e.json`, the kept `out/support-runs/<fromBlock>-<token>/support-summary.json`, `out/support-check.json` and the console. Fill them all in before committing.

Run: `npm test`
Expected: PASS, no failures. The docs test still passes.

- [ ] **Step 5: Commit**

```bash
git add scripts/fork-sim/README.md
git commit -m "$(cat <<'EOF'
docs(fork-sim): the first support sim run on a local fork, with its numbers

supportE2E.js ran the default scenario end to end on a fresh fork. The bot activated on a quiet
pool and on low volume, an outside sell and an outside buy stopped it, the episodes ended followed,
max_buys and budget, and the key passed every check against the chain. A second run on the same
token was refused. The fork was stopped and nothing of the harness was left running.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
)"
```

## Self-review

**1. Spec coverage.**

| Spec item | Task |
| --- | --- |
| Static isolation test: `src/` and the entry points (`scripts/check.js` among them) load nothing under `scripts/`, literal or computed | 1 (and 2's purity check, with its allowed list) |
| Every number a setting with the owner's default | 2 |
| Rolling 24 h high: 1-minute closes, carry-forward, the last 1440 closes, `h24Tx` | 3, 4 |
| Outside swaps: outside vs sim wallets, minimum size, a buy or a sell (the ladder's follower is still an outside buy) | 4, 5 |
| The owner's switch for behaviour 1: STOPPED at the start; activation on a quiet pool (`SIM_QUIET_MIN`) or a low-volume chart (`SIM_LOW_VOLUME_WINDOW_MIN`, `SIM_LOW_VOLUME_HYPE`, `SIM_LOW_VOLUME_GAP_MIN`), `quiet` when both hold; round trips at the activation and every `SIM_QUIET_EVERY_MIN`; the stop at the first outside swap; a held round trip's sell after the stop; no round trip during an episode, with the switch tracking underneath | 2, 4, 5 |
| Each activation and stop in the key with the values that decided it; round trips tied to their activation (`activationId`, `afterStop`); `checkKey`'s span check (a span ends at the first outside swap after the activation), stop check (the swap named in full, and the round trip holding then) and activation check (under the run's settings then; `SIM_OUTSIDE_MIN_HYPE` never changes in a run) | 7, 8, 9 |
| Round-trip scheduling, and a sell held through an episode (`deferredBy`) | 4, 5; the default scenario's `hold` phase (7, 10) |
| Every ladder transition and end reason: caps end at once, the budget rule, the stop gate on opening | 5: open, next buy, followed, recovered, max_buys, budget, stop_below, the precedence, the window roll, re-arm, run_end |
| Dumps and recoveries to a drawdown target | 6, 10 |
| Scenario driver: pump, dump 35-50%, quiet spans, follower after N ladder buys, noise outside episodes, a smaller budget; a default that hits both behaviours, both activation reasons, a stop by an outside sell and by an outside buy, a stop during a hold, and all three end paths; a window-roll scenario | 7, 10 |
| Answer key: label, id, step, wallet, tx, block, time, HYPE and tokens in/out, prices, trigger values; approvals and failed transactions; organic roles; per-run summary with the scenario as run; kept runs | 8, 10, 12 |
| The key read back against the chain: integrity always, coverage from the scenario's `expect`; refused before any chain read when the key is from another fork or token | 9, 13 |
| TESTNET ONLY, the recorded fork, throwaway keys, signers and the read client bound to the ForkProvider, the ELYMM refusal | 11, 12 |
| README, and pointing a detector at the fork (fork block, router, wallets, funding, time in seconds, live watching, the bot's own highs) | 15 |
| Manual end-to-end script, with the fork stopped in a `finally` and `procs.js` exit 0 | 14, run once in 16 |
| Deferred items | "Deferred" below |

**2. Placeholder scan.** Every code step holds the file's real code, checked in a scratch copy:
- Task 1 ran against this worktree's `src/`, entry points, `deploy/` and `package.json`.
- Tasks 2-10 ran stage by stage on Node 24 under `test/helpers/noNetwork.js`. Each task's new tests failed on the code of the task before, with the failure this plan names, and then passed on that task's code. After the owner's change to behaviour 1 (2026-12-08), Tasks 2-10 ran again that way from a fresh archive of 97d0b77 (Node 24.18), and Task 15's test failed on the old README and passed on the edited one.
- After the review of that change (2026-12-08): the quiet clock (Task 4), the `set` refusal (Task 7), the fixture's run settings (Task 8) and `checkKey`'s switch checks (Task 9) changed. Tasks 4 and 7-10 ran stage by stage again from a fresh archive of 97d0b77, with the stated failures and counts. The new assertions were also run one by one on the code before these fixes, and each failed there: the quiet clock (500 for 100; 5300 for 5000), the `set` of `SIM_OUTSIDE_MIN_HYPE` (accepted), a round trip bought after the stopping swap but before a late stop record (no check failed), a stop record with a wrong wallet, size, block or time (none), a wrong or missing `holding` (none), and an activation recording settings the run did not use (none). On the new code all pass. The reviewers' probes on the default run's key now fail the right check: the tail moved ahead of RT6's buy (the span check), every `holding` rewritten (the stop check), A2's `stoppedBy` rewritten (the stop check), and A1 recording `SIM_QUIET_MIN` 1 and `SIM_LOW_VOLUME_GAP_MIN` 0.5 (the activation check).
- Tasks 11-14 were loaded, and their no-fork refusals run: the guard's signer and read-client refusals, the bad setting and the missing scenario before `connectFork`, the missing key (`supportCheck.js` and `--run`), and `supportE2E.js` loading without starting anything.
- Task 15's five README edits were applied to a copy of this README, and its test passed on it.
- The suite on the scratch copy: every test of this plan passed. The only failures were tests that read `docs/API.md` and `.env.example`, which the scratch copy leaves out on purpose. After the change, and again after its review fixes, the six test files of this plan ran together on the whole plan's code: 62 tests (4 + 34 + 3 + 12 + 7 + 2), all passing. The rest of the suite was not run then, because it starts mongod (mongodb-memory-server).

The only fill-ins are Task 16's README numbers, which only that run can give. Step 4 names where each one comes from.

**3. Type consistency.** These names are used the same way everywhere:
- `decide`, `recordFill`, `nextEventAt` and `closeRun` (Tasks 4-5, used in 10);
- `isOutsideSwap` and `isOutsideBuy` (Task 4; used in 5 and 8), the `quiet_activate` and `quiet_stop` events and their `A<n>` ids (Task 4; in 8, 9 and 10's log), `activationId` and `afterStop` (Tasks 4, 8, 9);
- `ACTIVATE_REASONS` and `STOP_SIDES` (Task 7), and the `expect` keys `activateReasons`, `stopSides` and `stopWhileHolding` (Tasks 7, 9);
- `startAt` (Task 4's state; Task 10 returns it, Tasks 10 and 12 put it in the summary, Task 9 reads it);
- the summary's `settings` (readSettings' keys: Tasks 10 and 12 write it, Task 8's fixture has it, Task 9 reads it with `SETTINGS`, `readSettings` and the `settings_changed` records);
- the **View** (Tasks 4-5, 8);
- the fill shape and its failure, `err.sent = { approveTx, failedTx }` (Tasks 8, 10, 11);
- `KEY_FILES` (Tasks 8, 12, 13);
- `checkKey` (Tasks 9, 10, 13), with `summary.expect` from the scenario (Tasks 7, 10, 12);
- `runSupport` (Tasks 10, 12);
- `forkChain`, `checkLaunch` and `refuseIfElymmRuns` (Tasks 11, 12);
- `walletsFor` (Task 12);
- `runCli` (Task 14).

Each `PURE` line in `test/supportSimLogic.test.js` (Tasks 2, 7, 8, 10) adds only the module that task creates.

**Measured in the scratch copy** (in-memory pool; after the owner's change to behaviour 1, 2026-12-08):
- The default scenario: 56 swaps, 6 approvals, 19 events (6 activations, 6 stops, 3 episode opens, 3 ends, 1 settings change). E1 `followed`, 3 buys, 0.3 HYPE. E2 `max_buys`, 10, 1.0. E3 `budget`, 5, 0.5.
- Six activations, five `quiet` and one `low_volume`:
  - A1 `quiet`, 600 s after the pump's last buy; stopped by trader3's 2% sell (stop-on-sell). The dust buy before it stopped nothing.
  - A2 `quiet`, 600 s after that sell; stopped by trader5's 0.1 HYPE buy while RT2 held.
  - A3 `low_volume`, 1800 s after the pump's last buy (the moment it left the window): 5.27 minutes after the last outside swap, 0.270 HYPE of outside swaps in the window; stopped by dump-1 while RT3 held.
  - A4, A5 and A6 `quiet`, during E1, E2 and E3, ten minutes after the last outside swap (dump-1's sell, noise-2's sell, dump-3's last sell); stopped by the follower (RT3 still held, deferred), recovery-2 (RT4 held) and the tail.
  - Stops: 2 by a sell, 4 by a buy.
- 6 round trips, three before the first dump; RT3 held 722 s through E1 (`deferredBy` E1); RT2, RT3 and RT4 sold after their stop (`afterStop`). A4 started none: E1 was open.
- 14 noise trades, 7 of them outside buys and 5 sells. Every episode's H24 is the close of RT1's quiet buy.
- The bot ends with 18.138 of its 20 HYPE. 7752 s warped over 2.19 h of chain time; 17 checks pass.
- With a clock that moves 7 s at every read: the same activations, stops, episodes and deferred round trip, each activation a few seconds later; 17 checks pass.
- The window scenario: E1 only (`followed`, 2 buys), opened from 0.799 of the pump's top. `old-high-dump` ended at 0.599 of the top and opened nothing. The bot never activates. 15 checks pass.
- A run repeats exactly on the in-memory pool.

## Requirements not placed in a task

- **ELYMM's own refusal of a warped fork.** `elymm.js` and `simenv.js` cannot be edited here: the scope is new files, the README and scenario files. So the protection is the sim's own refusal to start or warp while ELYMM runs, the summary's `warning` and `clockAheadSec`, and the README. A structural guard in `elymm.js` is listed under Deferred.
- **How the owner's detector reads trades (RPC, API or file)** is still open. The fork serves the RPC, and `support-key.jsonl` and `support-key.csv` serve files. An API is deferred.
- **"Reuse traders.js where it fits."** The sim reuses `readSwapReceipt`, the `montra.js` helpers, `readback.js`, `simenv.js`, `procs.js`, `loadWallets` and the trade shape. It does not call `traders.trade()`, which cannot sell an exact token amount and does not report its approval. `swap()` in `supportChain.js` composes the same helpers instead.
- **More than one bot wallet.** `accounts.js` has no spare slot and is not in this scope. The key's `bots` is a list for later.

## Deferred

- **The mainnet Module A dump ladder** (with the owner's averaging-down decision) is separate work, under Module A's own plan (`docs/superpowers/specs/2026-12-08-module-a-b-design.md`). This sim is test data for a detector, and nothing in it is that work.
- **This sim's `quiet_round_trip` behaviour must never be ported to ELYMM's live code.** Task 1's test fails if `src/`, an entry point or the deployment loads anything under `scripts/`, or names the fork-sim.
- An API that serves the key and the trades (the owner's option b).
- More than one bot wallet, if the detector needs to link wallets.
- A guard in `elymm.js` or `simenv.js` that refuses a fork whose clock runs ahead of the wall clock.
- Keeping a run's chain after `fork.js --stop` (anvil `--dump-state`). Today the state is lost on stop; `support-runs/` keeps the key and summary only.
- Token-quoted pools (the sim takes HYPE-quoted pools, with HYPE as currency0, only).
- Random-walk organic traders between the scenario's phases (the default scenario's noise is scripted).
