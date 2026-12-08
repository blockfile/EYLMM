# Module A Scores (Slice A1, Watch-Only) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Module A scores every closed chain minute and records the result. It works out the trigger, the episode, the Health Score, the Timeframe Score, the cost floor and the eligibility verdict. It records the minute and shows it in `/api/status`, on a public route and as an SSE event. It buys nothing and changes nothing the agent does.

**Architecture:**
- Three pure files in `src/engine/` do the work:
  - `moduleAMetrics.js` builds the series: closes, p_out, flows, σ and removable depth;
  - `moduleAScores.js` holds the versioned score tables, the cost floor and the planned sizes;
  - `moduleA.js` holds the trigger and episode lifecycle and `assess()`, which builds one row per minute.
- `src/agent/moduleAStep.js` runs `assess()` once per closed chain minute. It is a job the tick starts and never awaits. One job runs at a time, and its slot stays busy until both its computation and its record have settled; a minute that finds the slot busy is skipped and logged. `assess` is a generator of five passes, and the job hands the event loop back to the tick between passes, so the tick waits at most one pass. The computation has a 20 s budget, checked between passes, and the record has its own 20 s budget. The job reads the database only: H2's seed range comes from the tick's pool read, so Module A makes no RPC call.
- Each minute is one `module_scores` row and one `module_a` event, and `state.moduleA` is updated.
- The API reads those.
- With `A_SCORES=false` (the default) the step returns at once and touches nothing.

**Tech Stack:**
- Node ≥ 22, CommonJS, `'use strict'`. No new dependency and no `package.json` change.
- MongoDB through the existing `src/db` modules.
- Tests use `node:test` and `node:assert/strict` on `mongodb-memory-server` (`test/helpers/mongo`).

## Global Constraints

**Build base and the HARD LINES:**
- **Build base.** Build on branch `feat/module-b-modes` after Module B (head `4876bb4`, or later on that branch). Use Module B's names exactly, and reuse `minuteCandles`, `windowInputs`, `baselineOf` and `organicFilter`. Module A lives in its own files. Touch a shared file only at the exact anchors shown.
- HARD LINES, verbatim:
  - "Never send a transaction, never create a paper or live trade, never change candle or Module B decisions."
  - "A Module A error or slow computation never stops or delays the tick. It fails to 'unknown' with a reason, logged. Its cost per tick is bounded, or it runs on its own interval; the plan must say which."
    - **This plan: its own interval, with a bounded cost per pass.** One job per closed chain minute. The tick starts it as its last line and never awaits it. The job's slot stays busy until its computation and its record have both settled, so jobs never pile up; a minute that finds the slot busy is skipped with a warn line.
    - JavaScript has one thread, so a timer cannot interrupt synchronous work. The computation is therefore split into five synchronous passes (`assessSteps`, Task 6), and the job yields to the event loop after each one. The tick waits at most one pass. Measured on a 200,000-swap pool, the longest pass (the closes) took 24 to 30 ms. Above `MAX_SWAPS` (300,000 swaps) the minute is not computed at all: it records `unknown` with the reason `too_many_swaps`.
    - The 20 s computation budget covers the awaited database reads and is checked between passes; a minute over it records `unknown` with the reason `timeout`. The record has its own 20 s budget. At stop, `run()` waits for the job, capped at 45 s.
    - Module A makes no RPC call: H2's seed range comes from the tick's own pool read (Task 8 adds three fields to `readPool`).
  - "Bot and owner (EXCLUDED_WALLETS/OWNER_ADDRESS) swaps are never organic."
  - "Volume is never a goal."
  - "No existing check, cap, test or assertion is weakened or reordered."

**Design values, verbatim from V2.0** (`docs/superpowers/specs/2026-12-08-module-a-b-design.md`):
- 9.2, the trigger:
  - "D ≥ A_TRIGGER_MIN_PCT (30%)."
  - "Token age ≥ A_MIN_AGE_H (24 h, **Required**)"
  - "Our own sells since t_H are at most A_OWN_SELL_MAX_PCT (10%, new setting) of all sell volume since t_H."
  - "The candidate is **severe** when Dmax > A_SEVERE_PCT (50%). At the trigger the episode freezes H = H24 and t_H"
- 9.2, the episode:
  - "Floor miss: Health under A_HEALTH_WAIT_MIN (60 points) or Timeframe under A_TIMEFRAME_WAIT_MIN (65 points) (9.6). Before the first fill it rejects the episode, as the table shows, unless A_FLOOR_MISS_WAIT is true; the episode then waits instead (9.10)."
  - "Clocks: while a data gate fails or the token is paused, the state holds, but the 6 h and 120 min clocks keep running."
  - "EXPIRED | A_CANDIDATE_MAX_H (6 h) after the trigger with no fill"
  - "No answer within 120 min, or a decline, gives REJECTED."
  - Re-entry: "a 1-min close at least A_REENTRY_NEW_LOW_PCT (10%) under the ended episode's low, or A_REENTRY_COOLDOWN_H (6 h) since the episode ended."
- 9.3, the Health Score:
  - "Bands are constants of a versioned scoring table, not .env settings. A change needs a new score version and a replay. Every decision record stores the version."
  - "A metric whose input is missing, stale or below its minimum sample scores 0. The score fails closed."
  - "T_exit = W ÷ (A_EXIT_SLICE_FLOW_PCT × F), in h"
  - "σ = sqrt( (1/60) × Σ ln(c_j ÷ c_(j−1))² )"
- 9.4, the Timeframe Score:
  - "Version 1.0's weights (10/20/20/25/15/10) are kept."
  - "Must pass: if S5 or S6 fails, there is no buy that minute, whatever the total (9.6)."
- 9.5, the cost floor: "RTC    = 2 × f + i_buy" and "floor  = A_COST_FLOOR_K × RTC                   A_COST_FLOOR_K = 1.0".
- 9.6 and 9.7, eligibility and young tokens:
  - "mark = A_YOUNG_PASS if young else A_SCORE_PASS   # 85 or 80"
  - "TF_young = (S2 + S3 + S4 + S5 + S6) × 100 ÷ 90"
  - "Compare unrounded values; show one decimal."

**ELYMM conventions:**
- `loadConfig(env)` is pure.
- Failures use `fail('NAME', 'why')`, which raises `ConfigError` with the message `NAME: why`. Use the existing range messages ("must be above X and at most Y", "must be between X and Y", "must be at least X", "must be above X", "must be a whole number, got V").
- Log lines carry enums and numbers only, never `err.message`, because an RPC URL holds a key.
- Comments cite `(V2.0 9.x)`.
- Test command: `node --test --import ./test/helpers/noNetwork.js <files>`. Full suite: `npm test`. Never run `npm run check`.
- Commits:
  - Subject `feat(module-a): …`, then `- area: what` bullets, then `Suite N/N.` with the count `npm test` printed.
  - End with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
  - Commit with `git commit -F - <<'EOF'`, and use LF line endings.
- Edit forms used below:
  - "Create `path`";
  - "Replace in `path`", where the old text occurs exactly once;
  - "Append to `path`", at the end of the file.

## Repo facts that differ from the task text

- `feat/launch-day` is at `806eb4c`, not `e0c7ff5`. Module B is complete on `feat/module-b-modes` (Module B plan, 11 tasks, last `4876bb4`). So this plan gives a test-count delta per task, never a total. Its base is whatever `npm test` prints on the build branch before Task 1.
- The design's HYPE names read `_QUOTE` here, as in Module B (`BASELINE_FLOOR_QUOTE`): `A_CEILING_MAX_HYPE` becomes `A_CEILING_MAX_QUOTE`.
- ELYMM has no launch time. Module A's stand-in is the coverage start:
  - the first stored swap, when the own backfill is absent, for another token, or done;
  - otherwise the first read of this process.
- ELYMM has no wallet registry. V2.0 7.1's registry holds the hot wallet, `COLD_RESERVE` and `OWNER_ADDRESS`, so "our own" means every one of them. ELYMM's stand-in for the registry is the set `organicFilter` refuses: the trading wallet, `config.excludedWallets` (`EXCLUDED_WALLETS`, to which `loadConfig` always adds `OWNER_ADDRESS`) and the fee wallet. ELYMM has no `COLD_RESERVE` setting; a cold wallet belongs in `EXCLUDED_WALLETS`. The own-sells share uses that set. p_out removes the trading wallet's buys only, because only those buys are ours to remove (spec point 24).
- `readPool` decodes `poolView`'s config, which holds the seed range, but returns only `tick` and `activeLiquidity`. Task 8 adds `seedLiquidity`, `seedTickLower` and `seedTickUpper` to its return, so H2 reads the same block as everything else and Module A makes no RPC call.

## Spec points this plan interprets

1. **Coverage and short windows.**
   - Minute j is covered when j × 60 ≥ `coveredFrom`. Closes before that are masked to null.
   - A Health window that starts before coverage is short. Its metric scores 0 with the reason `short`, and the value is still shown.
   - A Timeframe segment partly before coverage is scored on its covered minutes and marked `short`. One with no covered minute scores 0: `missing`, or `short` on a young token.
2. **Closes for 7 days.** They are rebuilt each minute from stored swaps (swaps have no TTL; only a swap moves a v4 price). Nothing new is retained: the 7-day retention is the swaps' own.
3. **The minute.** M is the last closed chain minute, `floor(read.blockTime / 60) - 1`. Its end is `T = (M + 1) × 60`. Windows are `[T − w, T)`. A tick with no read starts nothing while the last read is at most 30 s (`STALE_MS`) old. After that, each tick records the wall-clock minute `floor(now() / 60000) − 1` as `no_score` (`stale_read`), so the episode's clocks run while the reads are down (V2.0 9.2, "Clocks").
4. **Organic.** Organic is `organicFilter`: never the trading wallet, `EXCLUDED_WALLETS`, `OWNER_ADDRESS` or the fee wallet. Counter-traders count as organic, as in Module B. H8 counts every seller `organicFilter` keeps.
5. **Segment minutes.** Segment k holds minutes M − from + 1 … M − to.
   - S1 and S2 read hourly closes, the minutes j with (j + 1) mod 60 = 0.
   - The close at t − 24 h is the last hourly close at or before minute M − 1440. The close at t − 7 d is the last one at or before M − 10080.
6. **t_H precedence.** A segment that contains t_H is a new low, including when t_H is the segment's last minute. A segment that ends before t_H scores full points. t_H is the latest minute among equal highs.
7. **E for S3 to S6.** E is the lowest p_out close from t_H to the minute before the segment starts.
8. **Young L1.** L1 is the lowest covered hourly close in S1's range. With none, a young token's S2 reads the first known close as a stand-in for V2.0 9.4's opening price, and S2 is marked `short`. Deriving the opening price from the seed range is deferred.
9. **Cost.**
   - f is the tick read's `totalFee` (latest block).
   - V2.0 9.8 sizes every buy down to q_impact, the size whose impact is `MAX_IMPACT_BPS`, so i_buy is never above that cap (V2.0 9.5's example takes i_buy at q_impact). i_buy is the `buyImpactBps` of the smallest fresh depth probe whose amount is at least Q_plan when that is at most the cap (`iBuySource: "probe"`). Above the cap, or with no such probe, i_buy is the cap itself (`"cap"`). The cap is the runtime `maxImpactBps` limit, else `config.limits.maxImpactBps`.
   - RTC is unknown only without a fee or a cap. Then no bounce counts: a new low in S3 scores 0, and S4 scores at most 15.
10. **Sizes, first terms only.**
    - C_A = min(A_CEILING_PCT × capital, A_CEILING_MAX_QUOTE), with capital = `m.val.capitalQuote`.
    - P = A_POSITION_CEILING_PCT × C_A, and N_k = A_TRANCHEk_PCT × P.
    - W = N1 + N2 (N1 if severe). Q_plan = max(N1, MIN_TRADE_QUOTE).
    - q_impact enters only through the cost cap (point 9). q_exit and the volume cap are deferred. W is an upper bound, so H1 errs low.
11. **Trigger reasons.** Every failing condition is listed, in this order: `paused`, `no_high`, `drawdown_under_trigger`, `too_young`, `reentry_blocked`, `own_sells`.
12. **A pause.** Any active pause except Claude's (the kill included) holds the episode: block `paused`, no state change. While paused no new candidate opens. A Claude pause changes no state (9.6: AI never changes a state). The `manipulated` veto comes only from the tick's effective state `manipulated` with source `rules`, never from Claude's view (Task 8's `flagsOf`).
13. **Not a dip.** It uses the read's mid against the frozen H.
14. **EPS.** EPS = 1e-9. Use an absolute EPS for shares and points, and a relative one for prices (`geq(a, b) = a >= b × (1 − EPS)`).
15. **Data gates.**
    - `stale_read`: the read is over 30 s old, or its block time is over 30 s behind the clock.
    - `swaps_behind`: the tape is not complete.
    - The gate is checked at the evaluation time: `now()` at the job's start plus its elapsed time, taken after the swaps are read. A read that ages past 30 s while the swaps load fails it.
    - A failed gate gives `no_score`. The clocks still run: `unscored` steps the episode with no closes, and so does an `unknown` minute (error, timeout, too many swaps).
16. **Candidate.** CANDIDATE lasts no time. The first record of an episode shows `change.from = "candidate"`.
17. **Episode low.** It is the lowest close from the trigger minute to now, re-read from the closes each minute, so a missed minute misses no low. An episode that ends on a minute whose gates failed keeps a provisional low (`lowFinal: false`); the next scored minute re-reads it from the closes before the re-entry check, so a low missed during the outage still counts.
18. **Episode clocks.** An episode that ends this minute by a clock gets no trigger check in the same minute.
19. **H2 and H8.**
    - H2 reads seed liquidity counted only when lower ≤ tick < upper. No active liquidity gives o = 0. The seed range and the active liquidity come from the same `readPool` call, at the read's block.
    - H8 scores ≤ 30% → 6. Over 30% with the largest seller silent ≥ 60 min → 4. Otherwise 0. Fewer than `METRIC_MIN_SWAPS` (`config.moduleB.metricMinSwaps`, 3) qualifying organic swaps since t_H, or no sells, gives the reason `sample` (V2.0 7.3).
20. **`A_CEILING_MAX_QUOTE` is required with `A_SCORES=true`.** It caps the planned sizes H1 and the cost read. `A_MIN_AGE_H` and `A_FULL_AGE_DAYS` are settable, as the task asks (V2.0 fixes `A_FULL_AGE_DAYS` in code).
21. **One row per minute.** A unique index on `minute` enforces it.
22. **The `module_a` event only.** Module A sends no `status` event, so the existing event sequences are unchanged.
23. **`eligible` is watch-only.** It carries `unchecked: ["mode", "risk_checks", "tranche", "sell_route", "verification"]`: the checks this slice does not run.
24. **Our own sells.** V2.0 7.1's registry (hot wallet, cold reserve, owner) is stood in for by the set `organicFilter` refuses: the trading wallet, `EXCLUDED_WALLETS` (with `OWNER_ADDRESS`) and the fee wallet. `ownShare` and the trigger's rule 5 use that set. A sell with no trader counts in the total only. p_out removes the trading wallet's buys only (owner choice 7).
25. **Young total.** TF_young = (S2 + … + S6) × 100 ÷ 90 (V2.0 9.7), unrounded, with only S1 dropped. An uncovered segment keeps its weight in the 90 and scores 0, so the first hours of a token cannot pass on a few segments.
26. **Cost and timing.** `assess` is a generator of five passes (closes, p_out, baseline, flows, since_high). The job yields between passes and checks its 20 s budget there; the record has its own 20 s. A pool with more than `MAX_SWAPS` (300,000) stored swaps in the 7-day window records `unknown` (`too_many_swaps`) without computing. One job at a time; a minute that closes while the slot is busy is skipped and logged once. `canWrite()` (the lease) and `close()` (stop) stop every write.

## File structure

| File | Responsibility |
|---|---|
| `src/engine/moduleAMetrics.js` (new) | Pure measurements: windows, 1-min closes, masking, highs and lows, our buys' lifts, p_out, organic flow, seller spread, green flow, σ, own sells, removable share |
| `src/engine/moduleAScores.js` (new) | Pure, versioned scores: Health table and inputs, exit time, cost floor, planned sizes, Timeframe segments and score |
| `src/engine/moduleA.js` (new) | Pure lifecycle: states, trigger, episode step, restore, data gates, the per-minute row (`assess`) |
| `src/db/moduleA.js` (new) | `module_scores`: insert one row, page newest first |
| `src/agent/moduleAStep.js` (new) | The per-minute job: coverage, the swap cache, flags, the busy slot, the pass-by-pass budget, record, event, log |
| `src/engine/moduleBMetrics.js` | Export `minuteCandles`, `quoteOf`, `isSide` and `inWindow` (one line) |
| `src/market/metrics.js` | Export `isOurs` (one line) |
| `src/market/pool.js`, `src/market/pool.test.js` | `readPool` returns the seed range it already decodes (three fields) |
| `src/config.js`, `src/config.test.js`, `.env.example`, `test/envExample.test.js` | The `A_*` settings |
| `src/db/swaps.js`, `src/db/index.js`, `src/db/events.js` | Swap reads with prices, `module_scores` indexes, the `module_a` event type |
| `src/agent/tick.js` | Build the step, start its minute as the last line of `tick()`, wait for it at stop, expose `moduleASettled` |
| `src/api/serialize.js`, `src/api/public.js`, `docs/API.md` | `moduleA` in the status, `GET /api/module-a/evaluations`, the event view, docs |
| `README.md`, `deploy/launch-token.env.example`, `test/launchTokenEnv.test.js` | The README section; off on launch day |

## Tasks and test-count deltas

| Task | What | Tests |
|---|---|---|
| 1 | Settings and `.env.example` | +4 |
| 2 | `moduleAMetrics.js` and the two shared exports | +12 |
| 3 | Health Score, cost floor, planned sizes | +7 |
| 4 | Timeframe Score | +10 |
| 5 | Trigger and episode lifecycle | +13 |
| 6 | `assess`: the per-minute row, in passes | +7 |
| 7 | Storage: `module_scores`, swap reads, event type | +3 |
| 8 | The step (the job) and the seed range in `readPool` | +14 |
| 9 | Tick wiring and the regression | +5 |
| 10 | API: status, route, event, docs | +5 |
| 11 | README and launch template | +2 |

The suite passes after every task. Task 1 adds every name to `.env.example` at once, because an existing test needs each name the config reads. Nothing calls the step before Task 9, and nothing serves Module A before Task 10.

---

### Task 1: Settings

**Files:**
- Modify: `src/config.js` (after the `moduleB` block; refusals after `B_LOW_HOLD_MIN`'s)
- Modify: `.env.example` (after `STALE_RISK_SEC=300`)
- Test: `src/config.test.js` (append), `test/envExample.test.js` (append)

**Interfaces:**
- Consumes: nothing new.
- Produces: `config.moduleA`, frozen:
  ```
  { on, minAgeH, fullAgeDays, triggerMinPct, severePct, severeApprovalMin, candidateMaxH,
    reentryNewLowPct, reentryCooldownH, scorePass, youngPass, healthWaitMin, timeframeWaitMin,
    floorMissWait, costFloorK, ownSellMaxPct, exitSliceFlowPct, ceilingPct, ceilingMaxQuote,
    positionCeilingPct, tranche1Pct, tranche2Pct }
  ```
  Percentages are in percent (30, not 0.3), `ceilingMaxQuote` is a number or null, `on` and `floorMissWait` are booleans, and all the others are numbers.

- [ ] **Step 1: Write the failing tests**

Append to `src/config.test.js`:

```js
// Module A's scores, watch-only (Module A plan, Task 1; V2.0 9.2-9.7).
const MODULE_A_DEFAULTS = {
  on: false, minAgeH: 24, fullAgeDays: 7, triggerMinPct: 30, severePct: 50, severeApprovalMin: 120, candidateMaxH: 6,
  reentryNewLowPct: 10, reentryCooldownH: 6, scorePass: 80, youngPass: 85, healthWaitMin: 60, timeframeWaitMin: 65,
  floorMissWait: false, costFloorK: 1, ownSellMaxPct: 10, exitSliceFlowPct: 50, ceilingPct: 25, ceilingMaxQuote: null,
  positionCeilingPct: 100, tranche1Pct: 25, tranche2Pct: 25,
};

test('Module A: off by default with V2.0\'s values; each setting is read', () => {
  assert.deepEqual({ ...load().moduleA }, MODULE_A_DEFAULTS);
  const c = load({
    A_SCORES: 'true', A_MIN_AGE_H: '12', A_FULL_AGE_DAYS: '3', A_TRIGGER_MIN_PCT: '25', A_SEVERE_PCT: '60', A_SEVERE_APPROVAL_MIN: '60',
    A_CANDIDATE_MAX_H: '4', A_REENTRY_NEW_LOW_PCT: '15', A_REENTRY_COOLDOWN_H: '8', A_SCORE_PASS: '82', A_YOUNG_PASS: '90',
    A_HEALTH_WAIT_MIN: '55', A_TIMEFRAME_WAIT_MIN: '70', A_FLOOR_MISS_WAIT: 'true', A_COST_FLOOR_K: '1.5', A_OWN_SELL_MAX_PCT: '5',
    A_EXIT_SLICE_FLOW_PCT: '40', A_CEILING_PCT: '20', A_CEILING_MAX_QUOTE: '10', A_POSITION_CEILING_PCT: '50', A_TRANCHE1_PCT: '20',
    A_TRANCHE2_PCT: '0',
  }).moduleA;
  assert.deepEqual({ ...c }, {
    on: true, minAgeH: 12, fullAgeDays: 3, triggerMinPct: 25, severePct: 60, severeApprovalMin: 60, candidateMaxH: 4,
    reentryNewLowPct: 15, reentryCooldownH: 8, scorePass: 82, youngPass: 90, healthWaitMin: 55, timeframeWaitMin: 70,
    floorMissWait: true, costFloorK: 1.5, ownSellMaxPct: 5, exitSliceFlowPct: 40, ceilingPct: 20, ceilingMaxQuote: 10,
    positionCeilingPct: 50, tranche1Pct: 20, tranche2Pct: 0,
  });
  assert.ok(Object.isFrozen(c));
});

test('Module A: each setting refuses a value out of its range', () => {
  for (const [over, re] of [
    [{ A_MIN_AGE_H: '1.5' }, /A_MIN_AGE_H: must be a whole number, got 1\.5/],
    [{ A_FULL_AGE_DAYS: '8' }, /A_FULL_AGE_DAYS: must be between 1 and 7/],
    [{ A_FULL_AGE_DAYS: '0' }, /A_FULL_AGE_DAYS: must be between 1 and 7/],
    [{ A_TRIGGER_MIN_PCT: '0' }, /A_TRIGGER_MIN_PCT: must be above 0 and at most 100/],
    [{ A_SEVERE_APPROVAL_MIN: '121' }, /A_SEVERE_APPROVAL_MIN: must be between 1 and 120/],
    [{ A_CANDIDATE_MAX_H: '7' }, /A_CANDIDATE_MAX_H: must be above 0 and at most 6/],
    [{ A_REENTRY_COOLDOWN_H: '0.5' }, /A_REENTRY_COOLDOWN_H: must be at least 1/],
    [{ A_SCORE_PASS: '79' }, /A_SCORE_PASS: must be between 80 and 100/],
    [{ A_YOUNG_PASS: '84' }, /A_YOUNG_PASS: must be between 85 and 100/],
    [{ A_COST_FLOOR_K: '0.9' }, /A_COST_FLOOR_K: must be at least 1/],
    [{ A_OWN_SELL_MAX_PCT: '26' }, /A_OWN_SELL_MAX_PCT: must be between 0 and 25/],
    [{ A_EXIT_SLICE_FLOW_PCT: '51' }, /A_EXIT_SLICE_FLOW_PCT: must be above 0 and at most 50/],
    [{ A_CEILING_PCT: '41' }, /A_CEILING_PCT: must be between 0 and 40/],
    [{ A_CEILING_MAX_QUOTE: '0' }, /A_CEILING_MAX_QUOTE: must be above 0/],
    [{ A_POSITION_CEILING_PCT: '101' }, /A_POSITION_CEILING_PCT: must be between 0 and 100/],
    [{ A_TRANCHE1_PCT: '0' }, /A_TRANCHE1_PCT: must be above 0 and at most 25/],
    [{ A_TRANCHE2_PCT: '26' }, /A_TRANCHE2_PCT: must be between 0 and 25/],
  ]) throwsFor(over, re);
});

test('Module A: a severe fall is deeper than a trigger, the wait floors sit under the pass mark, A_MIN_AGE_H fits the young period, and the scores need a ceiling', () => {
  throwsFor({ A_SEVERE_PCT: '30' }, /A_SEVERE_PCT: must be above A_TRIGGER_MIN_PCT \(30\), got 30/);
  throwsFor({ A_HEALTH_WAIT_MIN: '80' }, /A_HEALTH_WAIT_MIN: must be under A_SCORE_PASS \(80\), got 80/);
  throwsFor({ A_TIMEFRAME_WAIT_MIN: '90', A_SCORE_PASS: '90' }, /A_TIMEFRAME_WAIT_MIN: must be under A_SCORE_PASS \(90\), got 90/);
  throwsFor({ A_FULL_AGE_DAYS: '1', A_MIN_AGE_H: '25' }, /A_MIN_AGE_H: must be at most A_FULL_AGE_DAYS x 24 \(24\), got 25/);
  throwsFor({ A_SCORES: 'true' }, /A_CEILING_MAX_QUOTE: required when A_SCORES=true/);
  assert.equal(load({ A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' }).moduleA.on, true);
  assert.equal(load({ A_FULL_AGE_DAYS: '1', A_MIN_AGE_H: '24' }).moduleA.minAgeH, 24);
  assert.equal(load({ A_CEILING_MAX_QUOTE: '10' }).moduleA.on, false, 'a ceiling alone turns nothing on');
});
```

Append to `test/envExample.test.js`:

```js
const MODULE_A_NAMES = [
  'A_SCORES', 'A_MIN_AGE_H', 'A_FULL_AGE_DAYS', 'A_TRIGGER_MIN_PCT', 'A_SEVERE_PCT', 'A_SEVERE_APPROVAL_MIN', 'A_CANDIDATE_MAX_H',
  'A_REENTRY_NEW_LOW_PCT', 'A_REENTRY_COOLDOWN_H', 'A_SCORE_PASS', 'A_YOUNG_PASS', 'A_HEALTH_WAIT_MIN', 'A_TIMEFRAME_WAIT_MIN',
  'A_FLOOR_MISS_WAIT', 'A_COST_FLOOR_K', 'A_OWN_SELL_MAX_PCT', 'A_EXIT_SLICE_FLOW_PCT', 'A_CEILING_PCT', 'A_CEILING_MAX_QUOTE',
  'A_POSITION_CEILING_PCT', 'A_TRANCHE1_PCT', 'A_TRANCHE2_PCT',
];

test('.env.example lists the Module A settings, the scores off and the ceiling blank, with a comment on each (Module A plan, Task 1)', () => {
  assert.equal(MODULE_A_NAMES.length, 22);
  assert.equal(example.A_SCORES, 'false');
  assert.equal(example.A_CEILING_MAX_QUOTE, '');
  const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const name of MODULE_A_NAMES) assert.match(text, new RegExp(`^# .*\\n${name}=`, 'm'), `${name} has a comment line above it`);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/config.test.js test/envExample.test.js`

Expected: FAIL. `load().moduleA` is `undefined`, so `deepEqual` fails; `example.A_SCORES` is `undefined`.

- [ ] **Step 3: Write the implementation**

Replace in `src/config.js`, this:

```js
      staleRiskSec: r.num('STALE_RISK_SEC', 300, INT(60, 300)),
    },
    intel: {
```

with this:

```js
      staleRiskSec: r.num('STALE_RISK_SEC', 300, INT(60, 300)),
    },
    // Module A's scores, watch-only (Module A plan; V2.0 9.2-9.7). Off by default: with A_SCORES off
    // nothing is read, computed, stored or sent. The design's HYPE names read _QUOTE here. Bands are
    // code (src/engine/moduleAScores.js), never settings (V2.0 9.3).
    moduleA: {
      on: r.bool('A_SCORES', false),
      minAgeH: r.num('A_MIN_AGE_H', 24, INT(0)),
      fullAgeDays: r.num('A_FULL_AGE_DAYS', 7, INT(1, 7)),
      triggerMinPct: r.num('A_TRIGGER_MIN_PCT', 30, PCT),
      severePct: r.num('A_SEVERE_PCT', 50, PCT),
      severeApprovalMin: r.num('A_SEVERE_APPROVAL_MIN', 120, INT(1, 120)),
      candidateMaxH: r.num('A_CANDIDATE_MAX_H', 6, { gt: 0, max: 6 }),
      reentryNewLowPct: r.num('A_REENTRY_NEW_LOW_PCT', 10, PCT),
      reentryCooldownH: r.num('A_REENTRY_COOLDOWN_H', 6, { min: 1 }),
      scorePass: r.num('A_SCORE_PASS', 80, { min: 80, max: 100 }),
      youngPass: r.num('A_YOUNG_PASS', 85, { min: 85, max: 100 }),
      healthWaitMin: r.num('A_HEALTH_WAIT_MIN', 60, { min: 0, max: 100 }),
      timeframeWaitMin: r.num('A_TIMEFRAME_WAIT_MIN', 65, { min: 0, max: 100 }),
      floorMissWait: r.bool('A_FLOOR_MISS_WAIT', false),
      costFloorK: r.num('A_COST_FLOOR_K', 1, { min: 1 }),
      ownSellMaxPct: r.num('A_OWN_SELL_MAX_PCT', 10, { min: 0, max: 25 }),
      exitSliceFlowPct: r.num('A_EXIT_SLICE_FLOW_PCT', 50, { gt: 0, max: 50 }),
      ceilingPct: r.num('A_CEILING_PCT', 25, { min: 0, max: 40 }),
      ceilingMaxQuote: r.num('A_CEILING_MAX_QUOTE', null, { gt: 0 }),
      positionCeilingPct: r.num('A_POSITION_CEILING_PCT', 100, { min: 0, max: 100 }),
      tranche1Pct: r.num('A_TRANCHE1_PCT', 25, { gt: 0, max: 25 }),
      tranche2Pct: r.num('A_TRANCHE2_PCT', 25, { min: 0, max: 25 }),
    },
    intel: {
```

Replace in `src/config.js`, this:

```js
    fail('B_LOW_HOLD_MIN', `must be at most B_WARMUP_AGE_H x 60 - 30 (${mb.warmupAgeH * 60 - 30}): LOW's history must be covered when WARMUP ends, got ${mb.lowHoldMin}`);
  }
  // Keys never show in JSON.stringify, Object.keys or a spread of the config.
```

with this:

```js
    fail('B_LOW_HOLD_MIN', `must be at most B_WARMUP_AGE_H x 60 - 30 (${mb.warmupAgeH * 60 - 30}): LOW's history must be covered when WARMUP ends, got ${mb.lowHoldMin}`);
  }
  // Module A (Module A plan, Task 1; V2.0 9.2, 9.6, 9.7): a severe fall is deeper than a trigger,
  // the wait floors sit under the pass mark, and A_MIN_AGE_H falls inside the young period. With the
  // scores on, A_CEILING_MAX_QUOTE caps the planned sizes H1 and the cost floor read (V2.0 9.8).
  const ma = config.moduleA;
  if (!(ma.severePct > ma.triggerMinPct)) fail('A_SEVERE_PCT', `must be above A_TRIGGER_MIN_PCT (${ma.triggerMinPct}), got ${ma.severePct}`);
  if (!(ma.healthWaitMin < ma.scorePass)) fail('A_HEALTH_WAIT_MIN', `must be under A_SCORE_PASS (${ma.scorePass}), got ${ma.healthWaitMin}`);
  if (!(ma.timeframeWaitMin < ma.scorePass)) fail('A_TIMEFRAME_WAIT_MIN', `must be under A_SCORE_PASS (${ma.scorePass}), got ${ma.timeframeWaitMin}`);
  if (ma.minAgeH > ma.fullAgeDays * 24) fail('A_MIN_AGE_H', `must be at most A_FULL_AGE_DAYS x 24 (${ma.fullAgeDays * 24}), got ${ma.minAgeH}`);
  if (ma.on && ma.ceilingMaxQuote === null) {
    fail('A_CEILING_MAX_QUOTE', 'required when A_SCORES=true (design A_CEILING_MAX_HYPE, pilot 10): it caps the planned sizes the scores read');
  }
  // Keys never show in JSON.stringify, Object.keys or a spread of the config.
```

Replace in `.env.example`, this:

```
STALE_RISK_SEC=300

```

with this:

```
STALE_RISK_SEC=300

# --- Module A scores (watch-only): each closed minute scored and recorded; it buys nothing. README, "Module A scores" ---
# true: Module A scores every closed chain minute and records it (GET /api/module-a/evaluations). It sends nothing and changes no decision.
A_SCORES=false
# No candidate before the token is this many hours old (0 or more; design 24, Required).
A_MIN_AGE_H=24
# Under this many days old the token is young: S1 dropped, Timeframe out of S2 to S6's 90 points scaled to 100, pass mark A_YOUNG_PASS (1 to 7).
A_FULL_AGE_DAYS=7
# A candidate opens when the close is this % or more under the 24-hour high (above 0, at most 100).
A_TRIGGER_MIN_PCT=30
# Severe when the deepest fall since the high is above this % (above A_TRIGGER_MIN_PCT).
A_SEVERE_PCT=50
# A severe episode with no owner approval is rejected this many minutes after the flag (1 to 120).
A_SEVERE_APPROVAL_MIN=120
# An episode expires this many hours after its trigger (above 0, at most 6).
A_CANDIDATE_MAX_H=6
# After an episode ends, a new one needs a close this % under the ended episode's low (above 0, at most 100),
A_REENTRY_NEW_LOW_PCT=10
# or this many hours since it ended (1 or more).
A_REENTRY_COOLDOWN_H=6
# Pass mark for both scores from A_FULL_AGE_DAYS on (80 to 100).
A_SCORE_PASS=80
# Pass mark for both scores while young (85 to 100).
A_YOUNG_PASS=85
# Floor miss under this Health Score (0 to 100, under A_SCORE_PASS).
A_HEALTH_WAIT_MIN=60
# Floor miss under this Timeframe Score (0 to 100, under A_SCORE_PASS).
A_TIMEFRAME_WAIT_MIN=65
# false: a floor miss rejects the episode; true: it waits and is scored each minute instead.
A_FLOOR_MISS_WAIT=false
# A price move counts only if at least this many times the round-trip cost (1 or more).
A_COST_FLOOR_K=1
# No candidate, and a block, when our own sells since the high (the trading wallet, EXCLUDED_WALLETS, the fee wallet) are above this % of all sells (0 to 25).
A_OWN_SELL_MAX_PCT=10
# H1 exit time assumes selling into this % of outside buying (above 0, at most 50).
A_EXIT_SLICE_FLOW_PCT=50
# Module A's ceiling: this % of capital (0 to 40),
A_CEILING_PCT=25
# and never above this many quote units (above 0; required with A_SCORES=true; design pilot 10).
A_CEILING_MAX_QUOTE=
# The position: this % of the ceiling (0 to 100).
A_POSITION_CEILING_PCT=100
# Tranche 1: this % of the position (above 0, at most 25).
A_TRANCHE1_PCT=25
# Tranche 2: this % of the position (0 to 25).
A_TRANCHE2_PCT=25

```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/config.test.js test/envExample.test.js`

Expected: PASS, every test. The existing envExample tests also pass: every name the config reads is listed, and the blank ceiling is the default null.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 4 more tests than before this task.

```bash
git add src/config.js src/config.test.js .env.example test/envExample.test.js
git commit -F - <<'EOF'
feat(module-a): the A_* settings, off by default

- config: config.moduleA with V2.0's values; a severe fall deeper than a trigger, floors under the pass mark, A_MIN_AGE_H inside the young period, a ceiling required with A_SCORES=true
- .env.example: the 22 settings, each with a comment

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 2: Module A's measurements

**Files:**
- Create: `src/engine/moduleAMetrics.js`
- Modify: `src/engine/moduleBMetrics.js` (its exports line), `src/market/metrics.js` (its exports line)
- Test: `src/engine/moduleAMetrics.test.js`

**Interfaces:**
- Consumes:
  - `minuteCandles({ points, swaps, firstMinute, count })` → `[{ minute, open, close }]`, `known(x)`, `quoteOf(swap)`, `isSide(swap)`, `inWindow(swap, from, to)` and `WINDOW_SEC`, from `moduleBMetrics.js` (Module B defines the four helpers privately; this task exports them, so Module A never keeps a second copy);
  - `organicFilter({ ourAddress, excluded })` → a function or null, and `isOurs(swap, ourAddress)`, from `market/metrics.js`;
  - `MINUTE` (60) from `engine/candles`.
- Produces (all pure):
  - `A_WINDOWS` = `{ w5m: 300, w15m: 900, w30m: 1800, w1h: 3600, w6h: 21600, w24h: 86400, w7d: 604800 }`.
  - `sliceFrom(swaps, fromSec)` → the swaps with `blockTime >= fromSec`, found by binary search (swaps are in chain order). A value that is not an array is returned as it is, so the functions below still refuse it.
  - `closesOf({ swaps, prevPrice, firstMinute, count })` → `(number|null)[]`. Index j is minute `firstMinute + j`.
  - `maskBefore(closes, firstMinute, coverMinute)` → a copy, null before `coverMinute`.
  - `highOf(closes, firstMinute, from, to)` and `lowOf(…)` → `{ value, minute }` or null. Inclusive minutes; on a tie the latest minute wins.
  - `ownLifts({ swaps, prevPrice, ourAddress })` → `[{ minute, lift }]` for our buys. `lift` is `ln(after / before)`, or null when the price before is unknown.
  - `pOutOf({ closes, firstMinute, hMinute, lifts })` → `(number|null)[]`.
  - `flowOf({ swaps, from, to, ourAddress, excluded, minSwapQuote })` → `{ v, b, s, n, u, sellers }` or null. `sellers` is a `Map` from trader to `{ s, lastSec }`.
  - `sellerSpread(flow, T, minSwaps)` → `{ share, silentMin, sells }` or null. `share` and `silentMin` are null unless `flow.n >= minSwaps` and some sell is above 0 (V2.0 7.3). Callers pass `config.moduleB.metricMinSwaps`.
  - `greenFlowPerHour({ swaps, closes, firstMinute, M, ourAddress, excluded })` → a number or null.
  - `rmsOf(closes61)` → a number or null.
  - `sellsOf({ swaps, from, to, ourAddress, excluded })` → `{ own, all }`, or null when `excluded` is not a list of addresses. `own` is every sell `organicFilter` refuses for its wallet: the trading wallet, `excluded` (the owner's wallets and the fee wallet).
  - `removableShare({ seedLiquidity, seedTickLower, seedTickUpper, activeLiquidity, tick })` → a number or null.
  - Also exported from `moduleBMetrics.js`: `minuteCandles`, `quoteOf`, `isSide`, `inWindow`. Also exported from `market/metrics.js`: `isOurs`.

- [ ] **Step 1: Write the failing test**

Create `src/engine/moduleAMetrics.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const MA = require('./moduleAMetrics');
const { minuteCandles, quoteOf, isSide, inWindow } = require('./moduleBMetrics');
const { isOurs } = require('../market/metrics');

// Module A's measurements (Module A plan, Task 2; V2.0 9.2, 9.3, 9.4). Minute F0 starts at F0 x 60.
const F0 = 1000;
const US = '0x00000000000000000000000000000000000000d4';
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const C = '0x00000000000000000000000000000000000000c3';
const OWNER = '0x00000000000000000000000000000000000000e0';
const sw = (sec, trader, side, quote, priceAfter = null) => ({
  txHash: `0x${sec.toString(16)}`, blockNumber: sec, logIndex: 0, blockTime: sec, trader, side, quote, ours: trader === US, priceAfter,
});
const fixed = (xs, d = 4) => xs.map((x) => (x === null ? null : x.toFixed(d)));

test('the windows, and the functions Module A shares with Module B and the metrics', () => {
  assert.deepEqual(MA.A_WINDOWS, { w5m: 300, w15m: 900, w30m: 1800, w1h: 3600, w6h: 21600, w24h: 86400, w7d: 604800 });
  assert.ok(Object.isFrozen(MA.A_WINDOWS));
  assert.equal(typeof minuteCandles, 'function');
  assert.equal(quoteOf({ quote: '-2.5' }), 2.5);
  assert.deepEqual([isSide({ side: 'sell' }), isSide({ side: 'mint' })], [true, false]);
  assert.deepEqual([inWindow({ blockTime: 60 }, 60, 120), inWindow({ blockTime: 120 }, 60, 120)], [true, false]);
  assert.equal(isOurs({ trader: US.toUpperCase().replace('0X', '0x') }, US), true);
});

test('sliceFrom: the swaps from a second on, by binary search over chain order', () => {
  const swaps = [sw(100, A, 'buy', 1), sw(160, B, 'sell', 1), sw(160, C, 'sell', 1), sw(220, A, 'buy', 1)];
  assert.deepEqual(MA.sliceFrom(swaps, 160).map((s) => s.trader), [B, C, A]);
  assert.deepEqual(MA.sliceFrom(swaps, 161).map((s) => s.trader), [A]);
  assert.deepEqual(MA.sliceFrom(swaps, 0), swaps);
  assert.deepEqual(MA.sliceFrom(swaps, 221), []);
  assert.deepEqual(MA.sliceFrom([], 5), []);
  assert.equal(MA.sliceFrom(null, 0), null, 'not a list: returned as it is, for the measurements to refuse');
});

test('1-min closes carry the last price forward; before the first price they are null; masking hides uncovered minutes (V2.0 9.2)', () => {
  const swaps = [sw(F0 * 60 + 90, A, 'sell', 1, 0.95), sw(F0 * 60 + 200, B, 'buy', 1, 1.1)];
  assert.deepEqual(MA.closesOf({ swaps, prevPrice: null, firstMinute: F0, count: 5 }), [null, 0.95, 0.95, 1.1, 1.1]);
  const withPrev = MA.closesOf({ swaps, prevPrice: 1, firstMinute: F0, count: 5 });
  assert.deepEqual(withPrev, [1, 0.95, 0.95, 1.1, 1.1]);
  assert.deepEqual(MA.maskBefore(withPrev, F0, F0 + 2), [null, null, 0.95, 1.1, 1.1]);
});

test('highs and lows: inclusive minutes, the latest of equal values, null with no known close', () => {
  const closes = [1, 3, null, 3, 0.5];
  assert.deepEqual(MA.highOf(closes, F0, F0, F0 + 4), { value: 3, minute: F0 + 3 });
  assert.deepEqual(MA.lowOf(closes, F0, F0, F0 + 3), { value: 1, minute: F0 });
  assert.deepEqual(MA.lowOf(closes, F0, F0 - 9, F0 + 99), { value: 0.5, minute: F0 + 4 }, 'clamped to the series');
  assert.equal(MA.highOf([null, null], F0, F0, F0 + 1), null);
});

test('V2.0 16.4: p_out takes Module B\'s 2.45% of lifts out, so the raw low of 96 is 93.7', () => {
  const pOut = MA.pOutOf({ closes: [150, 96], firstMinute: F0, hMinute: F0, lifts: [{ minute: F0 + 1, lift: Math.log(1.0245) }] });
  assert.deepEqual(fixed(pOut, 1), ['150.0', '93.7']);
});

test('p_out: our buys\' lifts from after the high on, our sells left in; an unknown lift makes the rest unknown (V2.0 9.4)', () => {
  const swaps = [sw(F0 * 60 + 70, US, 'buy', 5, 1.1), sw(F0 * 60 + 130, B, 'sell', 2, 1.0), sw(F0 * 60 + 190, A, 'buy', 9, 1.2)];
  const closes = MA.closesOf({ swaps, prevPrice: 1, firstMinute: F0, count: 4 });
  const lifts = MA.ownLifts({ swaps, prevPrice: 1, ourAddress: US });
  assert.deepEqual(lifts.map((l) => [l.minute, l.lift.toFixed(6)]), [[F0 + 1, Math.log(1.1).toFixed(6)]]);
  assert.deepEqual(fixed(MA.pOutOf({ closes, firstMinute: F0, hMinute: F0, lifts })), ['1.0000', '1.0000', '0.9091', '1.0909']);
  assert.deepEqual(MA.pOutOf({ closes, firstMinute: F0, hMinute: F0 + 1, lifts }), closes, 'a lift at or before the high is not taken out');
  const blind = [sw(F0 * 60 + 70, B, 'sell', 1, null), sw(F0 * 60 + 71, US, 'buy', 5, 1.1)];
  const blindLifts = MA.ownLifts({ swaps: blind, prevPrice: 1, ourAddress: US });
  assert.deepEqual(blindLifts, [{ minute: F0 + 1, lift: null }]);
  assert.deepEqual(MA.pOutOf({ closes: [1, 1.1, 1.1], firstMinute: F0, hMinute: F0, lifts: blindLifts }), [1, null, null]);
  assert.deepEqual(MA.pOutOf({ closes: [1, 2], firstMinute: F0, hMinute: null, lifts }), [1, 2], 'with no high, p_out is the close');
  // Three of our buys: one at F0+2, two in one minute at F0+3. Each lift is against the price after
  // the swap before it, and lifts in one minute add up.
  const at = (minute, sec, trader, side, price) => sw(minute * 60 + sec, trader, side, 1, price);
  const three = [
    at(F0, 10, A, 'buy', 2.0), at(F0 + 1, 10, B, 'sell', 1.5),
    at(F0 + 2, 10, US, 'buy', 1.65), at(F0 + 2, 20, B, 'sell', 1.4),
    at(F0 + 3, 10, US, 'buy', 1.54), at(F0 + 3, 20, US, 'buy', 1.617), at(F0 + 4, 10, B, 'sell', 1.3),
  ];
  const threeLifts = MA.ownLifts({ swaps: three, prevPrice: 1, ourAddress: US });
  assert.deepEqual(threeLifts.map((l) => [l.minute, Math.exp(l.lift).toFixed(5)]), [[F0 + 2, '1.10000'], [F0 + 3, '1.10000'], [F0 + 3, '1.05000']]);
  const threeCloses = MA.closesOf({ swaps: three, prevPrice: 1, firstMinute: F0, count: 5 });
  assert.deepEqual(fixed(MA.pOutOf({ closes: threeCloses, firstMinute: F0, hMinute: F0, lifts: threeLifts }), 5), ['2.00000', '1.50000', '1.27273', '1.27273', '1.02322']);
});

test('organic flow: never ours or the owner\'s; counts and wallets only from qualifying swaps; the largest seller\'s share and silence (V2.0 9.3 H3, H4, H6, H8)', () => {
  const from = F0 * 60;
  const swaps = [
    sw(from + 10, A, 'buy', 2), sw(from + 20, B, 'sell', 3), sw(from + 30, C, 'sell', 0.5),
    sw(from + 40, US, 'buy', 50), sw(from + 50, OWNER, 'sell', 40), sw(from + 300, A, 'buy', 9),
  ];
  const f = MA.flowOf({ swaps, from, to: from + 300, ourAddress: US, excluded: [OWNER], minSwapQuote: 1 });
  assert.deepEqual([f.v, f.b, f.s, f.n, f.u], [5.5, 2, 3.5, 2, 2]);
  assert.deepEqual([...f.sellers.entries()], [[B, { s: 3, lastSec: from + 20 }], [C, { s: 0.5, lastSec: from + 30 }]]);
  const spread = MA.sellerSpread(f, from + 140, 2);
  assert.deepEqual([spread.share.toFixed(4), spread.silentMin, spread.sells], [(3 / 3.5).toFixed(4), 2, 3.5]);
  const tie = MA.flowOf({ swaps: [sw(from, A, 'sell', 2), sw(from + 600, B, 'sell', 2)], from, to: from + 900, ourAddress: US, excluded: [], minSwapQuote: 1 });
  assert.equal(MA.sellerSpread(tie, from + 900, 2).silentMin, 5, 'equal sellers: the one that sold last');
  assert.deepEqual(MA.sellerSpread(MA.flowOf({ swaps: [], from, to: from + 60, ourAddress: US, excluded: [], minSwapQuote: 1 }), from + 60, 1), { share: null, silentMin: null, sells: 0 });
});

test('the largest seller\'s share needs the minimum sample: one qualifying sell among dust is no share (V2.0 7.3, 9.3 H8)', () => {
  const from = F0 * 60;
  const dust = [sw(from + 10, A, 'sell', 2), ...[11, 12, 13, 14].map((d) => sw(from + d, B, 'sell', 0.1))];
  const f = MA.flowOf({ swaps: dust, from, to: from + 60, ourAddress: US, excluded: [], minSwapQuote: 1 });
  assert.equal(f.n, 1, 'only the sell of 2 qualifies');
  const thin = MA.sellerSpread(f, from + 60, 3);
  assert.deepEqual([thin.share, thin.silentMin, thin.sells.toFixed(4)], [null, null, '2.4000'], 'the sells are still shown');
  const g = MA.flowOf({ swaps: [...dust, sw(from + 20, C, 'buy', 1), sw(from + 30, C, 'sell', 1)], from, to: from + 60, ourAddress: US, excluded: [], minSwapQuote: 1 });
  assert.equal(g.n, 3);
  const full = MA.sellerSpread(g, from + 60, 3);
  assert.deepEqual([full.share.toFixed(4), full.silentMin.toFixed(4)], [(2 / 3.4).toFixed(4), (50 / 60).toFixed(4)]);
});

test('organic flow refuses what it cannot read: a list of swaps and a list of addresses', () => {
  assert.equal(MA.flowOf({ swaps: null, from: 0, to: 60, ourAddress: US, excluded: [], minSwapQuote: 1 }), null);
  assert.equal(MA.flowOf({ swaps: [], from: 0, to: 60, ourAddress: US, excluded: 'nobody', minSwapQuote: 1 }), null);
  assert.equal(MA.sellerSpread(null, 60, 3), null);
});

test('F: organic net buying summed over the green 1-min candles of the last 24 h, per hour (V2.0 9.3 H1)', () => {
  const M = F0 + 2000;
  const first = M - 1500;
  const at = (minute, s) => sw(minute * 60 + 30, s.trader, s.side, s.quote, s.price);
  const swaps = [
    at(M - 1450, { trader: A, side: 'buy', quote: 99, price: 2 }), // green, but 24 h 10 min ago
    at(M - 1449, { trader: B, side: 'sell', quote: 1, price: 1 }), // red, and back to 1
    at(M - 10, { trader: A, side: 'buy', quote: 12, price: 1.1 }), // green, net +12
    at(M - 5, { trader: A, side: 'buy', quote: 5, price: 1.2 }), at(M - 5, { trader: B, side: 'sell', quote: 6, price: 1.05 }), // red
    at(M - 3, { trader: B, side: 'sell', quote: 1, price: 1.0 }), at(M - 3, { trader: US, side: 'buy', quote: 30, price: 1.3 }), // green, organic net -1
  ];
  const closes = MA.closesOf({ swaps, prevPrice: 1, firstMinute: first, count: M - first + 1 });
  assert.equal(MA.greenFlowPerHour({ swaps, closes, firstMinute: first, M, ourAddress: US, excluded: [] }), 0.5);
  assert.equal(MA.greenFlowPerHour({ swaps, closes, firstMinute: first, M, ourAddress: US, excluded: 7 }), null);
});

test('σ: the RMS of 60 one-minute log returns; anything short of 61 known closes is null (V2.0 9.3 H7)', () => {
  assert.equal(MA.rmsOf(new Array(61).fill(2)), 0);
  const zigzag = Array.from({ length: 61 }, (_, j) => (j % 2 ? 1.02 : 1));
  assert.equal(MA.rmsOf(zigzag).toFixed(6), Math.log(1.02).toFixed(6));
  assert.equal(MA.rmsOf(new Array(60).fill(1)), null);
  assert.equal(MA.rmsOf([...new Array(60).fill(1), null]), null);
});

test('own sells (the trading wallet and the excluded wallets) against every sell since the high (V2.0 9.2 rule 5, 7.1); the removable share of in-range liquidity (V2.0 9.3 H2)', () => {
  const from = F0 * 60;
  const swaps = [sw(from + 1, US, 'sell', 11), sw(from + 2, A, 'sell', 50), sw(from + 3, OWNER, 'sell', 39), sw(from + 4, US, 'buy', 70), sw(from - 1, US, 'sell', 500)];
  assert.deepEqual(MA.sellsOf({ swaps, from, to: from + 60, ourAddress: US, excluded: [OWNER] }), { own: 50, all: 100 });
  assert.deepEqual(MA.sellsOf({ swaps, from, to: from + 60, ourAddress: US, excluded: [] }), { own: 11, all: 100 });
  assert.equal(MA.sellsOf({ swaps, from, to: from + 60, ourAddress: US, excluded: 'nobody' }), null);
  const pool = { seedLiquidity: 75n, seedTickLower: -100, seedTickUpper: 100, activeLiquidity: 100n, tick: 5 };
  assert.equal(MA.removableShare(pool), 0.25);
  assert.equal(MA.removableShare({ ...pool, seedLiquidity: 100n }), 0);
  assert.equal(MA.removableShare({ ...pool, tick: 100 }), 1, 'the seed out of range: none of the active liquidity is the seed');
  assert.equal(MA.removableShare({ ...pool, activeLiquidity: 0n }), 0, 'no liquidity, nothing to pull');
  assert.equal(MA.removableShare({ ...pool, seedLiquidity: 75 }), null);
  assert.equal(MA.removableShare({ ...pool, tick: 'x' }), null);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleAMetrics.test.js`

Expected: FAIL with `Cannot find module './moduleAMetrics'`.

- [ ] **Step 3: Write the implementation**

Replace in `src/engine/moduleBMetrics.js`, this:

```js
module.exports = { windowInputs, v30History, baselineOf, medianOf, known, WINDOW_SEC, BUCKET_SEC };
```

with this:

```js
module.exports = { windowInputs, v30History, baselineOf, medianOf, minuteCandles, quoteOf, isSide, inWindow, known, WINDOW_SEC, BUCKET_SEC };
```

Replace in `src/market/metrics.js`, this:

```js
module.exports = { computeMetrics, withOutsideFlow, organicFilter, volatilityOf, keepSince, WINDOWS };
```

with this:

```js
module.exports = { computeMetrics, withOutsideFlow, organicFilter, volatilityOf, keepSince, isOurs, WINDOWS };
```

Create `src/engine/moduleAMetrics.js`:

```js
'use strict';
const { MINUTE } = require('./candles');
const { minuteCandles, quoteOf, isSide, inWindow, known, WINDOW_SEC } = require('./moduleBMetrics');
const { organicFilter, isOurs } = require('../market/metrics');

// Module A's measurements (Module A plan, Task 2; V2.0 9.2, 9.3, 9.4). Pure: swaps and closes in,
// numbers out. Organic flow is organicFilter's, as Module B's: never the trading wallet, never the
// owner's wallets or the fee wallet (`excluded`), never a swap with no trader. A series is an array
// whose index j is minute firstMinute + j; a close is a number or null (unknown).

const A_WINDOWS = Object.freeze({ w5m: 300, w15m: 900, w30m: WINDOW_SEC, w1h: 3600, w6h: 21600, w24h: 86400, w7d: 604800 });

// The swaps from `fromSec` on. Swaps are in chain order, so their block times never fall: a binary
// search finds the first one, and a pass over the last day reads only the last day's swaps.
function sliceFrom(swaps, fromSec) {
  if (!Array.isArray(swaps)) return swaps;
  let lo = 0;
  let hi = swaps.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (swaps[mid] && swaps[mid].blockTime >= fromSec) hi = mid;
    else lo = mid + 1;
  }
  return swaps.slice(lo);
}

// `count` 1-min closes from `firstMinute` on (V2.0 9.2): the price after the minute's last swap, the
// close before carried forward. `prevPrice` is the price before the first minute, or null.
function closesOf({ swaps, prevPrice, firstMinute, count }) {
  const points = known(prevPrice) && prevPrice > 0 ? [{ blockTime: firstMinute * MINUTE - 1, mid: prevPrice }] : [];
  return minuteCandles({ points, swaps, firstMinute, count }).map((c) => c.close);
}

// The closes with every minute before `coverMinute` made unknown: the stored swaps do not cover it.
function maskBefore(closes, firstMinute, coverMinute) {
  return closes.map((c, j) => (firstMinute + j < coverMinute ? null : c));
}

function extremeOf(closes, firstMinute, from, to, better) {
  let out = null;
  const last = Math.min(to, firstMinute + closes.length - 1);
  for (let minute = Math.max(from, firstMinute); minute <= last; minute += 1) {
    const c = closes[minute - firstMinute];
    if (known(c) && (out === null || better(c, out.value))) out = { value: c, minute };
  }
  return out;
}
// The highest and the lowest known close over minutes [from, to]; of equal ones, the latest.
const highOf = (closes, firstMinute, from, to) => extremeOf(closes, firstMinute, from, to, (c, v) => c >= v);
const lowOf = (closes, firstMinute, from, to) => extremeOf(closes, firstMinute, from, to, (c, v) => c <= v);

// Our own buys' lifts (V2.0 9.4): ln(price after ÷ price before), the price before being the price
// after the swap before ours. `swaps` in chain order. An unknown price before gives a null lift.
function ownLifts({ swaps, prevPrice, ourAddress }) {
  const out = [];
  let before = known(prevPrice) && prevPrice > 0 ? prevPrice : null;
  for (const s of Array.isArray(swaps) ? swaps : []) {
    if (!s || !known(s.blockTime)) continue;
    const after = known(s.priceAfter) && s.priceAfter > 0 ? s.priceAfter : null;
    if (s.side === 'buy' && isOurs(s, ourAddress)) {
      out.push({ minute: Math.floor(s.blockTime / MINUTE), lift: before !== null && after !== null ? Math.log(after / before) : null });
    }
    before = after;
  }
  return out;
}

// p_out (V2.0 9.4): each close after the high's minute with our buys' lifts since then taken out;
// up to the high, the close. Once a lift is unknown, every later p_out is.
function pOutOf({ closes, firstMinute, hMinute, lifts }) {
  if (hMinute === null || hMinute === undefined) return [...closes];
  const perMinute = new Map();
  for (const l of lifts) {
    if (!(l.minute > hMinute)) continue;
    const was = perMinute.has(l.minute) ? perMinute.get(l.minute) : 0;
    perMinute.set(l.minute, was === null || l.lift === null ? null : was + l.lift);
  }
  let cum = 0;
  return closes.map((c, j) => {
    const minute = firstMinute + j;
    if (minute <= hMinute) return c;
    if (cum !== null && perMinute.has(minute)) cum = perMinute.get(minute) === null ? null : cum + perMinute.get(minute);
    return cum === null || !known(c) ? null : c * Math.exp(-cum);
  });
}

// Organic flow over [from, to) (V2.0 9.3):
//   v, b, s   organic volume, buys and sells (every organic swap)
//   n         qualifying transactions (organic, each at least minSwapQuote)
//   u         distinct wallets with a qualifying swap (H4)
//   sellers   trader -> { s, lastSec }: every organic seller (H8)
// → that, or null when the swaps are not a list or `excluded` is not a list of addresses.
function flowOf({ swaps, from, to, ourAddress = null, excluded = [], minSwapQuote }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps)) return null;
  let b = 0;
  let s = 0;
  const txs = new Set();
  const wallets = new Set();
  const sellers = new Map();
  for (const x of swaps) {
    if (!x || !inWindow(x, from, to) || !isSide(x) || !organic(x)) continue;
    const q = quoteOf(x);
    const who = x.trader.toLowerCase();
    if (x.side === 'buy') b += q;
    else {
      s += q;
      const t = sellers.get(who) || { s: 0, lastSec: x.blockTime };
      t.s += q;
      t.lastSec = Math.max(t.lastSec, x.blockTime);
      sellers.set(who, t);
    }
    if (q > 0 && q >= minSwapQuote) {
      wallets.add(who);
      if (typeof x.txHash === 'string' && x.txHash) txs.add(x.txHash.toLowerCase());
    }
  }
  return { v: b + s, b, s, n: txs.size, u: wallets.size, sellers };
}

// H8's input (V2.0 9.3): the largest seller's share of the sells in `flow`, and how many minutes
// before `T` it last sold. Of equal sellers, the one that sold last. As every share in V2.0 7.3, it
// needs at least `minSwaps` qualifying transactions (Module B's METRIC_MIN_SWAPS) and sells above 0;
// short of that, share and silentMin are null and only the sells are shown.
function sellerSpread(flow, T, minSwaps) {
  if (!flow) return null;
  let total = 0;
  let top = null;
  for (const x of flow.sellers.values()) {
    total += x.s;
    if (top === null || x.s > top.s || (x.s === top.s && x.lastSec > top.lastSec)) top = x;
  }
  if (!(flow.n >= minSwaps) || !(total > 0)) return { share: null, silentMin: null, sells: total };
  return { share: top.s / total, silentMin: (T - top.lastSec) / 60, sells: total };
}

// F (V2.0 9.3 H1): organic net buying summed over the green 1-min candles of minutes M - 1439 to M,
// ÷ 24. A green candle (close above the close before) whose organic net buying is not above 0 adds 0.
function greenFlowPerHour({ swaps, closes, firstMinute, M, ourAddress = null, excluded = [] }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps)) return null;
  const net = new Map();
  for (const x of swaps) {
    if (!x || !inWindow(x, (M - 1439) * MINUTE, (M + 1) * MINUTE) || !isSide(x) || !organic(x)) continue;
    const minute = Math.floor(x.blockTime / MINUTE);
    net.set(minute, (net.get(minute) || 0) + (x.side === 'buy' ? quoteOf(x) : -quoteOf(x)));
  }
  let sum = 0;
  for (let minute = M - 1439; minute <= M; minute += 1) {
    const open = closes[minute - 1 - firstMinute];
    const close = closes[minute - firstMinute];
    const n = net.get(minute) || 0;
    if (known(open) && known(close) && close > open && n > 0) sum += n;
  }
  return sum / 24;
}

// σ (V2.0 9.3 H7): sqrt((1/60) × Σ ln(c_j ÷ c_(j-1))²) over 61 closes; null unless all are known.
function rmsOf(closes) {
  if (!Array.isArray(closes) || closes.length !== 61 || !closes.every((c) => known(c) && c > 0)) return null;
  let sum = 0;
  for (let j = 1; j <= 60; j += 1) sum += Math.log(closes[j] / closes[j - 1]) ** 2;
  return Math.sqrt(sum / 60);
}

// Our own sells and every sell over [from, to) (V2.0 9.2 rule 5), in quote units. "Our own" is
// V2.0 7.1's registry: the hot wallet, the cold reserve and the owner. ELYMM's stand-in is what
// organicFilter refuses for its wallet: the trading wallet and `excluded` (EXCLUDED_WALLETS, which
// always holds OWNER_ADDRESS, and the fee wallet). A sell with no trader counts in `all` only.
// → { own, all }, or null when `excluded` is not a list of addresses.
function sellsOf({ swaps, from, to, ourAddress = null, excluded = [] }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic) return null;
  let own = 0;
  let all = 0;
  for (const x of Array.isArray(swaps) ? swaps : []) {
    if (!x || x.side !== 'sell' || !inWindow(x, from, to)) continue;
    all += quoteOf(x);
    const named = typeof x.trader === 'string' && x.trader !== '';
    if (isOurs(x, ourAddress) || (named && !organic(x))) own += quoteOf(x);
  }
  return { own, all };
}

// o (V2.0 9.3 H2): the share of active liquidity outside providers can pull, 1 - seed in range ÷
// active. The seed is in range when lower <= tick < upper. No active liquidity: 0. Unknown: null.
function removableShare({ seedLiquidity, seedTickLower, seedTickUpper, activeLiquidity, tick } = {}) {
  if (typeof seedLiquidity !== 'bigint' || typeof activeLiquidity !== 'bigint') return null;
  if (![seedTickLower, seedTickUpper, tick].every(Number.isInteger)) return null;
  if (activeLiquidity <= 0n) return 0;
  const seedIn = seedTickLower <= tick && tick < seedTickUpper ? seedLiquidity : 0n;
  return Math.max(0, 1 - Number((seedIn * 1_000_000n) / activeLiquidity) / 1e6);
}

module.exports = {
  A_WINDOWS, sliceFrom, closesOf, maskBefore, highOf, lowOf, ownLifts, pOutOf, flowOf, sellerSpread, greenFlowPerHour, rmsOf, sellsOf, removableShare,
};
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleAMetrics.test.js src/engine/moduleBMetrics.test.js`

Expected: PASS. Module B's tests are unchanged and still pass.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 12 more tests than before this task.

```bash
git add src/engine/moduleAMetrics.js src/engine/moduleAMetrics.test.js src/engine/moduleBMetrics.js src/market/metrics.js
git commit -F - <<'EOF'
feat(module-a): the measurements, pure

- engine: swaps from a second on, closes from swaps, masking, highs and lows, our buys' lifts and p_out, organic flow, seller spread (with the minimum sample), green flow, sigma, own sells (the excluded wallets included), removable share
- shared: minuteCandles, quoteOf, isSide, inWindow and isOurs exported (no change to any)

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 3: The Health Score, the cost floor and the planned sizes

**Files:**
- Create: `src/engine/moduleAScores.js`
- Test: `src/engine/moduleAScores.test.js`

**Interfaces:**
- Consumes: `known` and `windowInputs` from `moduleBMetrics.js` (the test reads I30 through `windowInputs`).
- Produces (all pure):
  - `SCORE_VERSION` = `'a1.0'`, `EPS` = `1e-9`, and `geq(a, b)` (relative, for prices).
  - `WHY` = `['band', 'missing', 'sample', 'short']`.
  - `HEALTH`: the frozen band table, keys `h1` to `h11` in order.
  - `healthScore(inputs)` → `{ total, metrics }`. `inputs` maps `hk` to `{ value, why?, silentMin? }`. Each metric is `{ value, points, reason }`; `h8` also has `silentMin`. `reason` is null when points are earned.
  - `exitHours({ W, F, exitSliceFlowPct })` → hours, or null when F ≤ 0 or unknown.
  - `healthInputs({ T, coveredFrom, W, F, exitSliceFlowPct, removable, flow6h, flow1h, baseline, floorQuote, i30, sigma, spread, spreadFrom })` → the `inputs` for `healthScore`. `h9`, `h10` and `h11` are always `missing` in A1.
  - `costFloor({ totalFee, blockNumber, probe, qPlan, k, maxImpactBps })` → `{ f, block, qPlan, iBuy, iBuySource, rtc, k, floor }`. `iBuySource` is `'probe'`, `'cap'` or null. `maxImpactBps` is the impact cap in basis points (the runtime `maxImpactBps` limit, else `config.limits.maxImpactBps`).
  - `plannedSizes({ capitalQuote, settings, minTradeQuote, severe })` → `{ capitalQuote, ceiling, position, n1, n2, W, qPlan }`.

- [ ] **Step 1: Write the failing test**

Create `src/engine/moduleAScores.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SCORE_VERSION, WHY, HEALTH, healthScore, exitHours, healthInputs, costFloor, plannedSizes } = require('./moduleAScores');
const { windowInputs } = require('./moduleBMetrics');

// The Health Score, the cost floor and the planned sizes (Module A plan, Task 3; V2.0 9.3, 9.5, 9.8).
const T = 100 * 86400;
const FLOW = (v, b, s, u) => ({ v, b, s, n: u, u, sellers: new Map() });
const FULL = Object.freeze({
  T, coveredFrom: 0, W: 5, F: 2, exitSliceFlowPct: 50, removable: 0, flow6h: FLOW(30, 20, 10, 15), flow1h: FLOW(4, 3, 1, 5),
  baseline: { ready: true, base: 2 }, floorQuote: 1, i30: 0.2, sigma: 0.01, spread: { share: 0.3, silentMin: 0, sells: 10 }, spreadFrom: T - 3600,
});
const reasons = (r) => Object.fromEntries(Object.entries(r.metrics).map(([k, m]) => [k, m.reason]));

test('V2.0 16.4 at 17:10: Health 85 from its example values (H9 to H11 fed in: this build cannot read them)', () => {
  const r = healthScore({
    h1: { value: exitHours({ W: 1.36, F: 0.8, exitSliceFlowPct: 50 }) }, h2: { value: 0 }, h3: { value: 21 / (12 * 2) }, h4: { value: 19 },
    h5: { value: 0.15 }, h6: { value: 1.5 / Math.max(1.8, 2) }, h7: { value: 0.022 }, h8: { value: 0.18, silentMin: 0 },
    h9: { value: 0 }, h10: { value: 0 }, h11: { value: -0.04 },
  });
  assert.equal(r.metrics.h1.value.toFixed(1), '3.4');
  assert.deepEqual(Object.values(r.metrics).map((x) => x.points), [20, 10, 5, 10, 10, 5, 10, 6, 3, 3, 3]);
  assert.equal(r.total, 85);
});

test('the bands: each edge belongs to the better band (V2.0 9.3)', () => {
  const pts = (key, value, extra = {}) => healthScore({ [key]: { value, ...extra } }).metrics[key].points;
  const rows = [
    ['h1', [[6, 20], [6.01, 12], [24, 12], [72, 5], [72.1, 0]]],
    ['h2', [[0.25, 10], [0.5, 5], [0.51, 0]]],
    ['h3', [[1, 10], [0.5, 5], [0.49, 0]]],
    ['h4', [[15, 10], [14, 5], [8, 5], [7, 0]]],
    ['h5', [[0, 10], [-0.3, 5], [-0.31, 0]]],
    ['h6', [[0.5, 10], [1, 5], [1.01, 0]]],
    ['h7', [[0.015, 15], [0.03, 10], [0.05, 5], [0.051, 0]]],
    ['h9', [[0.1, 3], [0.11, 0]]],
    ['h10', [[0, 3], [1, 0]]],
    ['h11', [[-0.1, 3], [-0.25, 1], [-0.26, 0]]],
  ];
  for (const [key, cases] of rows) for (const [value, want] of cases) assert.equal(pts(key, value), want, `${key} ${value}`);
  assert.equal(pts('h8', 0.3), 6);
  assert.equal(pts('h8', 0.31, { silentMin: 60 }), 4, 'one large seller, silent an hour');
  assert.equal(pts('h8', 0.31, { silentMin: 59 }), 0);
  assert.equal(healthScore({ h1: { value: 72.1 } }).metrics.h1.reason, 'band');
  assert.equal(healthScore({ h1: { value: 6 } }).metrics.h1.reason, null);
});

test('missing data scores 0 with its reason, and the score fails closed (V2.0 9.3 "Missing data")', () => {
  const none = healthScore({});
  assert.equal(none.total, 0);
  for (const m of Object.values(none.metrics)) assert.deepEqual([m.points, m.reason], [0, 'missing']);
  assert.deepEqual(healthScore({ h1: { value: 3, why: 'short' } }).metrics.h1, { value: 3, points: 0, reason: 'short' });
  assert.deepEqual(healthScore({ h3: { value: NaN } }).metrics.h3, { value: null, points: 0, reason: 'missing' });
  assert.deepEqual(healthScore({ h5: { value: 0.5, why: 'bogus' } }).metrics.h5, { value: 0.5, points: 0, reason: 'missing' });
  assert.deepEqual(healthScore({ h8: { value: 0.2, silentMin: 3 } }).metrics.h8, { value: 0.2, points: 6, reason: null, silentMin: 3 });
  assert.deepEqual(Object.keys(HEALTH), ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9', 'h10', 'h11']);
  assert.deepEqual([SCORE_VERSION, [...WHY]], ['a1.0', ['band', 'missing', 'sample', 'short']]);
});

test('the Health inputs of a calm, covered pool: 91, the most this build can give (H9 to H11 cannot be read yet)', () => {
  const r = healthScore(healthInputs(FULL));
  assert.deepEqual(Object.values(r.metrics).map((m) => m.points), [20, 10, 10, 10, 10, 10, 15, 6, 0, 0, 0]);
  assert.equal(r.total, 91);
  assert.deepEqual([r.metrics.h1.value, r.metrics.h3.value, r.metrics.h6.value], [5, 1.25, 0.5]);
  assert.deepEqual([reasons(r).h9, reasons(r).h10, reasons(r).h11], ['missing', 'missing', 'missing']);
});

test('short windows and a quiet pool: each metric says why it scored 0 (V2.0 9.3, 9.7)', () => {
  const young = healthScore(healthInputs({ ...FULL, coveredFrom: T - 7200 }));
  assert.deepEqual(reasons(young), { h1: 'short', h2: null, h3: 'short', h4: 'short', h5: null, h6: 'short', h7: null, h8: null, h9: 'missing', h10: 'missing', h11: 'missing' });
  assert.equal(young.total, 41);
  assert.equal(young.metrics.h1.value, 5, 'a short window still shows its value');
  const quiet = healthScore(healthInputs({
    ...FULL, F: 0, removable: null, flow6h: FLOW(0, 0, 0, 0), flow1h: FLOW(0, 0, 0, 0), baseline: { ready: false, base: 1 }, i30: null, sigma: 0,
    spread: { share: null, silentMin: null, sells: 0 },
  }));
  assert.deepEqual(reasons(quiet), { h1: 'band', h2: 'missing', h3: 'sample', h4: 'band', h5: 'sample', h6: null, h7: null, h8: 'sample', h9: 'missing', h10: 'missing', h11: 'missing' });
  assert.equal(quiet.total, 25, 'no selling and no moves: H6 and H7 only');
});

test('one buy of 5 in 30 minutes is under METRIC_MIN_SWAPS: I30 is unknown and H5 scores 0 for its sample (V2.0 9.3 H5, 7.3)', () => {
  const swap = { txHash: '0x1', blockNumber: 1, logIndex: 0, blockTime: T - 60, trader: '0x00000000000000000000000000000000000000a1', side: 'buy', quote: 5, ours: false, priceAfter: 1 };
  const got = windowInputs({ swaps: [swap], points: [], nowSec: T, ourAddress: '0x00000000000000000000000000000000000000d4', excluded: [], minSwapQuote: 0.015, metricMinSwaps: 3 });
  assert.equal(got.i30, null);
  assert.deepEqual(healthScore(healthInputs({ ...FULL, i30: got.i30 })).metrics.h5, { value: null, points: 0, reason: 'sample' });
});

test('the cost floor (V2.0 9.5) and the planned sizes (V2.0 9.8, first terms)', () => {
  const PROBE = { probeQuote: 1, stale: false, depth: [{ mult: 0.25, buyImpactBps: 40, sellImpactBps: 40 }, { mult: 1, buyImpactBps: 100, sellImpactBps: 90 }, { mult: 4, buyImpactBps: 450, sellImpactBps: 400 }] };
  const at = (probe, qPlan, k = 1, maxImpactBps = 100, totalFee = 30000) => costFloor({ totalFee, blockNumber: 77, probe, qPlan, k, maxImpactBps });
  const c = at(PROBE, 1);
  assert.deepEqual([c.f, c.block, c.qPlan, c.iBuy, c.iBuySource, c.rtc.toFixed(4), c.k, c.floor.toFixed(4)], [0.03, 77, 1, 0.01, 'probe', '0.0700', 1, '0.0700']);
  assert.deepEqual([at(PROBE, 2.5).iBuy, at(PROBE, 2.5).iBuySource], [0.01, 'cap'], 'the 4x probe costs 4.5%, but V2.0 9.8 sizes the buy down to q_impact: MAX_IMPACT_BPS');
  assert.deepEqual([at(PROBE, 2.5, 1, 500).iBuy, at(PROBE, 2.5, 1, 500).iBuySource], [0.045, 'probe'], 'the smallest probe at least Q_plan, under the cap');
  for (const [probe, qPlan, why] of [[PROBE, 4.1, 'past the largest probe'], [{ ...PROBE, stale: true }, 1, 'a stale probe'], [null, 1, 'no probe']]) {
    const u = at(probe, qPlan);
    assert.deepEqual([u.iBuy, u.iBuySource, u.rtc.toFixed(4)], [0.01, 'cap', '0.0700'], `${why}: i_buy is the most a buy may cost (V2.0 9.5 at q_impact)`);
  }
  assert.equal(at(null, 1, 2).floor.toFixed(4), '0.1400');
  assert.deepEqual([at(null, 1, 2, null).iBuy, at(null, 1, 2, null).floor], [null, null], 'no probe and no cap: unknown');
  assert.equal(at(PROBE, 1, 1, 100, null).rtc, null, 'no fee: unknown');
  assert.equal(at(PROBE, 1, 2, 100, 10000).floor.toFixed(4), '0.0600');
  const S = { ceilingPct: 25, ceilingMaxQuote: 10, positionCeilingPct: 100, tranche1Pct: 25, tranche2Pct: 25 };
  assert.deepEqual(plannedSizes({ capitalQuote: 40, settings: S, minTradeQuote: 1, severe: false }), { capitalQuote: 40, ceiling: 10, position: 10, n1: 2.5, n2: 2.5, W: 5, qPlan: 2.5 });
  assert.equal(plannedSizes({ capitalQuote: 40, settings: S, minTradeQuote: 1, severe: true }).W, 2.5, 'a severe episode never buys tranche 2');
  assert.equal(plannedSizes({ capitalQuote: 1000, settings: S, minTradeQuote: 1, severe: false }).ceiling, 10, 'A_CEILING_MAX_QUOTE caps it');
  assert.equal(plannedSizes({ capitalQuote: 4, settings: S, minTradeQuote: 1, severe: false }).qPlan, 1, 'never under MIN_TRADE_QUOTE');
  assert.deepEqual(plannedSizes({ capitalQuote: null, settings: S, minTradeQuote: 1, severe: false }), { capitalQuote: null, ceiling: null, position: null, n1: null, n2: null, W: null, qPlan: null });
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleAScores.test.js`

Expected: FAIL with `Cannot find module './moduleAScores'`.

- [ ] **Step 3: Write the implementation**

Create `src/engine/moduleAScores.js`:

```js
'use strict';
const { known } = require('./moduleBMetrics');

// Module A's scores (Module A plan, Tasks 3 and 4; V2.0 9.3, 9.4, 9.5, 9.8). Pure. The bands are
// constants of a versioned table, never settings (V2.0 9.3): a change needs a new SCORE_VERSION and
// a replay, and every record stores the version. Unrounded values are compared (V2.0 9.7).

const SCORE_VERSION = 'a1.0';
const EPS = 1e-9; // absolute for shares and points; relative for prices (geq)
const geq = (a, b) => a >= b * (1 - EPS);
const WHY = Object.freeze(['band', 'missing', 'sample', 'short']);

// V2.0 9.3: 'le' scores the first band whose edge the value is at or under; 'ge', at or over.
const HEALTH = Object.freeze({
  h1: { dir: 'le', bands: [[6, 20], [24, 12], [72, 5]] }, // exit time, hours
  h2: { dir: 'le', bands: [[0.25, 10], [0.5, 5]] }, // removable depth
  h3: { dir: 'ge', bands: [[1, 10], [0.5, 5]] }, // volume vs baseline
  h4: { dir: 'ge', bands: [[15, 10], [8, 5]] }, // outside traders
  h5: { dir: 'ge', bands: [[0, 10], [-0.3, 5]] }, // imbalance
  h6: { dir: 'le', bands: [[0.5, 10], [1, 5]] }, // selling slowdown
  h7: { dir: 'le', bands: [[0.015, 15], [0.03, 10], [0.05, 5]] }, // volatility
  h8: { dir: 'h8' }, // seller spread: <= 30% 6; else silent >= 60 min 4; else 0
  h9: { dir: 'le', bands: [[0.1, 3]] }, // outside-LP exit
  h10: { dir: 'le', bands: [[0, 3]] }, // unmatched fee or route changes
  h11: { dir: 'ge', bands: [[-0.1, 3], [-0.25, 1]] }, // Montra-wide context
});

function metricOf(key, input) {
  const x = input !== null && typeof input === 'object' ? input : { value: null, why: 'missing' };
  let out;
  if (x.why) out = { value: known(x.value) ? x.value : null, points: 0, reason: WHY.includes(x.why) ? x.why : 'missing' };
  else if (!known(x.value)) out = { value: null, points: 0, reason: 'missing' };
  else {
    const row = HEALTH[key];
    let points = 0;
    if (row.dir === 'h8') points = x.value <= 0.3 + EPS ? 6 : known(x.silentMin) && x.silentMin >= 60 - EPS ? 4 : 0;
    else {
      for (const [edge, p] of row.bands) {
        if (row.dir === 'le' ? x.value <= edge + EPS : x.value >= edge - EPS) { points = p; break; }
      }
    }
    out = { value: x.value, points, reason: points ? null : 'band' };
  }
  if (key === 'h8') out.silentMin = known(x.silentMin) ? x.silentMin : null;
  return out;
}

// The Market Health Score (V2.0 9.3): 0 to 100, each metric once. A missing input scores 0.
function healthScore(inputs) {
  const metrics = {};
  let total = 0;
  for (const key of Object.keys(HEALTH)) {
    metrics[key] = metricOf(key, inputs ? inputs[key] : null);
    total += metrics[key].points;
  }
  return { total, metrics };
}

// H1 (V2.0 9.3): T_exit = W ÷ (A_EXIT_SLICE_FLOW_PCT × F), in hours; null when F is not above 0.
function exitHours({ W, F, exitSliceFlowPct }) {
  if (!known(W) || !known(F) || !(F > 0)) return null;
  return W / ((exitSliceFlowPct / 100) * F);
}

// The Health inputs at T, the end of the evaluation minute (V2.0 9.3). A window that starts before
// `coveredFrom` is short: its metric scores 0 with the reason 'short' and still shows its value.
// H9, H10 and H11 need the Montra API or events this build does not read: 'missing'.
function healthInputs({ T, coveredFrom, W, F, exitSliceFlowPct, removable, flow6h, flow1h, baseline, floorQuote, i30, sigma, spread, spreadFrom }) {
  const missing = () => ({ value: null, why: 'missing' });
  const short = (fromSec) => known(fromSec) && !(known(coveredFrom) && fromSec >= coveredFrom);
  const mark = (fromSec, x) => (short(fromSec) ? { ...x, why: 'short' } : x);
  let h1;
  if (!known(F) || !known(W)) h1 = missing();
  else if (!(F > 0)) h1 = { value: null, why: 'band' }; // F = 0 is a measurement: 0 points (V2.0 9.3)
  else h1 = { value: exitHours({ W, F, exitSliceFlowPct }) };
  let h3;
  if (!flow6h) h3 = missing();
  else if (!(baseline && baseline.ready === true && known(baseline.base) && baseline.base > 0)) h3 = { value: null, why: 'sample' };
  else h3 = { value: flow6h.v / (12 * baseline.base) };
  return {
    h1: mark(T - 86400, h1),
    h2: known(removable) ? { value: removable } : missing(),
    h3: mark(T - 21600, h3),
    h4: mark(T - 21600, flow6h ? { value: flow6h.u } : missing()),
    h5: mark(T - 1800, known(i30) ? { value: i30 } : { value: null, why: 'sample' }),
    h6: mark(T - 21600, flow6h && flow1h ? { value: flow1h.s / Math.max((flow6h.s - flow1h.s) / 5, 2 * floorQuote) } : missing()),
    h7: mark(T - 61 * 60, known(sigma) ? { value: sigma } : missing()),
    h8: mark(spreadFrom, !spread ? missing() : !known(spread.share) ? { value: null, why: 'sample' } : { value: spread.share, silentMin: spread.silentMin }),
    h9: missing(),
    h10: missing(),
    h11: missing(),
  };
}

// The cost floor (V2.0 9.5): f from the latest block's total fee; i_buy, the buy impact at the size
// V2.0 9.8 would buy; RTC = 2 f + i_buy; floor = k × RTC. Unknown parts give null.
// V2.0 9.8 sizes every buy down to q_impact, the size whose impact is MAX_IMPACT_BPS, so i_buy is
// never above that cap (V2.0 9.5's example takes i_buy at q_impact). i_buy is the shortfall beyond
// the fee of the smallest fresh depth probe whose amount is at least Q_plan (src/engine/depthSize.js
// probes 0.25x, 1x and 4x) when that is at most the cap ('probe'); otherwise, and when no fresh
// probe is that large, it is the cap itself ('cap'): the most a buy may cost.
function costFloor({ totalFee, blockNumber, probe, qPlan, k, maxImpactBps }) {
  const f = known(totalFee) && totalFee >= 0 ? totalFee / 1e6 : null;
  const cap = known(maxImpactBps) && maxImpactBps > 0 ? maxImpactBps / 1e4 : null;
  let probed = null;
  const p = probe !== null && typeof probe === 'object' ? probe : {};
  if (p.stale === false && known(p.probeQuote) && p.probeQuote > 0 && Array.isArray(p.depth) && known(qPlan) && qPlan > 0) {
    const fits = p.depth
      .filter((d) => d && known(d.mult) && known(d.buyImpactBps) && p.probeQuote * d.mult >= qPlan)
      .sort((a, b) => a.mult - b.mult);
    if (fits.length) probed = Math.max(0, fits[0].buyImpactBps) / 1e4;
  }
  let iBuy = null;
  let iBuySource = null;
  if (probed !== null && (cap === null || probed <= cap)) [iBuy, iBuySource] = [probed, 'probe'];
  else if (cap !== null) [iBuy, iBuySource] = [cap, 'cap'];
  const rtc = f !== null && iBuy !== null ? 2 * f + iBuy : null;
  return { f, block: Number.isInteger(blockNumber) ? blockNumber : null, qPlan: known(qPlan) ? qPlan : null, iBuy, iBuySource, rtc, k, floor: rtc === null ? null : k * rtc };
}

// The planned sizes (V2.0 9.8), first terms only: C_A = min(A_CEILING_PCT × capital,
// A_CEILING_MAX_QUOTE); P = A_POSITION_CEILING_PCT × C_A; N_k = A_TRANCHEk_PCT × P. W, for H1, is the
// tranches still allowed (no lot is held in this build); a severe episode never buys tranche 2.
// Q_plan, for the cost floor, is tranche 1 at least MIN_TRADE_QUOTE.
function plannedSizes({ capitalQuote, settings: s, minTradeQuote, severe }) {
  if (!(known(capitalQuote) && capitalQuote >= 0) || !known(s.ceilingMaxQuote)) {
    return { capitalQuote: known(capitalQuote) ? capitalQuote : null, ceiling: null, position: null, n1: null, n2: null, W: null, qPlan: null };
  }
  const ceiling = Math.min((s.ceilingPct / 100) * capitalQuote, s.ceilingMaxQuote);
  const position = (s.positionCeilingPct / 100) * ceiling;
  const n1 = (s.tranche1Pct / 100) * position;
  const n2 = (s.tranche2Pct / 100) * position;
  return { capitalQuote, ceiling, position, n1, n2, W: severe ? n1 : n1 + n2, qPlan: Math.max(n1, known(minTradeQuote) ? minTradeQuote : 0) };
}

module.exports = { SCORE_VERSION, EPS, geq, WHY, HEALTH, healthScore, exitHours, healthInputs, costFloor, plannedSizes };
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleAScores.test.js`

Expected: PASS, 7 tests.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 7 more tests than before this task.

```bash
git add src/engine/moduleAScores.js src/engine/moduleAScores.test.js
git commit -F - <<'EOF'
feat(module-a): the Health Score, the cost floor and the planned sizes

- engine: the versioned Health table (a1.0) with a reason for every 0; short windows marked; H9-H11 missing in this build
- engine: RTC from the read's fee and the depth probe, i_buy never above MAX_IMPACT_BPS (V2.0 9.8 q_impact); the first sizing terms for W and Q_plan

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 4: The Timeframe Score

**Files:**
- Modify: `src/engine/moduleAScores.js` (its exports line)
- Test: `src/engine/moduleATimeframe.test.js`

**Interfaces:**
- Consumes:
  - `EPS`, `geq` and `known` (Task 3);
  - `pOutOf` (Task 2), used by the test only.
- Produces:
  - `SEGMENTS`: frozen `[{ key, from, to, weight, hourly? }]`, `s1` to `s6`.
  - `timeframeScore({ pOut, firstMinute, M, hMinute, coverMinute, rtc, k, young })` → `{ total, young, s5Held, s6Held, segments }`.
    - `segments` maps `s1`…`s6` to `{ points, weight, reason, short, dropped, held, low, ref, value }`.
    - `short` is true when some of the segment's minutes are not covered, and for S2 when L1 is the first known close (a stand-in).
    - `total` for a young token is (S2 + … + S6) × 100 ÷ 90, unrounded (V2.0 9.7): only S1 is dropped, and an uncovered segment scores 0 with the reason `short`.
    - `reason` is one of `WHY`, or null when the segment earns points.
    - `held` is a boolean for `s5` and `s6`, else null (true for a segment that ends before t_H).
    - `low` is the segment's lowest close. `ref` is E (S3 to S6), L1 (S2) or the close at t − 7 d (S1). `value` is r1 (S1), L2 (S2), the last close (S3) or the low (S4 to S6).

- [ ] **Step 1: Write the failing test**

Create `src/engine/moduleATimeframe.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { timeframeScore, SEGMENTS } = require('./moduleAScores');
const { pOutOf } = require('./moduleAMetrics');

// The Timeframe Score (Module A plan, Task 4; V2.0 9.4, 9.5, 9.7). M is the evaluation minute;
// M % 60 = 9, so the evaluation closes at hh:10 and hourly closes are 10, 70, 130, ... minutes ago.
// A series holds 10,141 closes, the oldest 10,140 minutes ago. series(base, marks): every close is
// `base`, then each [fromAgo, toAgo, value or (ago) => value] sets the minutes it spans.
const M = 29_000_169;
const N = 10_141;
const FIRST = M - N + 1;
function series(base, marks = []) {
  const out = new Array(N).fill(base);
  for (const [from, to, v] of marks) for (let ago = from; ago >= to; ago -= 1) out[N - 1 - ago] = typeof v === 'function' ? v(ago) : v;
  return out;
}
const one = (ago, v) => [ago, ago, v];
const score = (pOut, hAgo, more = {}) => timeframeScore({ pOut, firstMinute: FIRST, M, hMinute: M - hAgo, coverMinute: FIRST, rtc: 0.07, k: 1, young: false, ...more });
const points = (r, keys = ['s3', 's4', 's5', 's6']) => keys.map((k) => r.segments[k].points);
// V2.0 9.4's scenario rows. Each assumes S1 10 and S2 20 (a flat 100 before the high), RTC 7%.
const ROWS = {
  highUnder5: [series(100, [one(3, 120), [2, 0, 110]]), 3],
  high5to15Held: [series(100, [one(10, 120), [9, 0, 110]]), 10],
  high15to60Held: [series(100, [one(30, 120), [29, 0, 110]]), 30],
  high15to60NewLows: [series(100, [one(30, 120), [29, 0, (ago) => 90 + ago / 10]]), 30],
  high1to6hBounce: [series(100, [one(120, 120), one(60, 90), [59, 0, 96.3]]), 120],
  high1to6hHeld: [series(100, [one(120, 120), one(60, 90), [59, 0, 92]]), 120],
  high6to24hHeld: [series(100, [one(600, 120)]), 600],
  newLowsEverywhere: [series(100, [one(600, 120), [359, 0, (ago) => 50 + ago / 20]]), 600],
};

test('V2.0 16.4 at 17:10: S1 10, S2 20, S3 10 (new low 93.7, bounce to 101.6), S4 15, S5 15, S6 10: 80', () => {
  const pOut = series(100, [
    one(10090, 125), one(5050, 70), one(1450, 115), [1439, 361, 120], one(490, 150), [489, 361, 110], one(370, 104), one(365, 102.5), one(360, 105),
    one(342, 93.7), one(60, 101.6), one(30, 98.7),
  ]);
  const r = score(pOut, 490);
  assert.deepEqual(points(r, ['s1', 's2', 's3', 's4', 's5', 's6']), [10, 20, 10, 15, 15, 10]);
  assert.equal(r.total, 80);
  assert.equal(r.segments.s1.value.toFixed(2), '-0.08');
  assert.deepEqual([r.segments.s2.value, r.segments.s2.ref], [104, 70], 'L2 104 against L1 70');
  assert.deepEqual([r.segments.s3.low, r.segments.s3.ref, r.segments.s3.value], [93.7, 102.5, 101.6]);
  assert.deepEqual([r.segments.s4.low, r.segments.s4.ref], [98.7, 93.7]);
  assert.deepEqual([r.s5Held, r.s6Held, r.young], [true, true, false]);
  assert.deepEqual(SEGMENTS.map((s) => s.weight), [10, 20, 20, 25, 15, 10]);
});

test('V2.0 9.4\'s eight scenario rows', () => {
  for (const [name, want, total] of [
    ['highUnder5', [20, 25, 15, 0], 90], ['high5to15Held', [20, 25, 0, 10], 85], ['high15to60Held', [20, 0, 15, 10], 75],
    ['high15to60NewLows', [20, 0, 0, 0], 50], ['high1to6hBounce', [0, 25, 15, 10], 80], ['high1to6hHeld', [0, 15, 15, 10], 70],
    ['high6to24hHeld', [20, 15, 15, 10], 90], ['newLowsEverywhere', [0, 0, 0, 0], 30],
  ]) {
    const r = score(...ROWS[name]);
    assert.deepEqual(points(r), want, name);
    assert.equal(r.total, total, name);
    assert.deepEqual(points(r, ['s1', 's2']), [10, 20], name);
  }
  const s6 = score(...ROWS.highUnder5);
  assert.deepEqual([s6.s6Held, s6.segments.s6.reason], [false, 'band'], 'the segment holding the high is the dump itself');
});

test('a high in a segment\'s last minute makes that segment a new low; the segments before it score full (spec point 6)', () => {
  const r = score(series(100, [one(5, 120), [4, 0, 110]]), 5);
  assert.deepEqual(points(r), [20, 25, 0, 0], 'S5 holds minutes M-14 to M-5, so it holds t_H');
  assert.deepEqual([r.s5Held, r.s6Held, r.segments.s5.reason, r.segments.s6.ref], [false, false, 'band', 120]);
});

test('V2.0 9.4: Version 1.0\'s example re-scored on disjoint segments is 50', () => {
  const pOut = series(92, [
    [10140, 10080, 100], [1450, 1440, 84.6], one(1439, 84.6), [1438, 371, 70], [370, 360, 59.8], [359, 61, 57], one(60, 54.4),
    [59, 15, 54.62], [14, 5, 54.89], [4, 0, 55.06],
  ]);
  const r = score(pOut, 1439);
  assert.deepEqual(points(r, ['s1', 's2', 's3', 's4', 's5', 's6']), [10, 0, 0, 15, 15, 10]);
  assert.equal(r.total, 50);
  assert.equal(r.segments.s1.value.toFixed(3), '-0.154');
});

test('a bounce counts only past k × RTC (V2.0 9.5): 7.5% makes S4 15; an unknown RTC counts no bounce; k 2 at 3.5% is 7%', () => {
  assert.equal(score(...ROWS.high1to6hBounce, { rtc: 0.075 }).total, 70);
  const blind = score(series(100, [one(490, 150), one(342, 93.7), one(60, 101.6)]), 490, { rtc: null });
  assert.deepEqual(points(blind), [0, 15, 15, 10], 'no RTC: S3 no bounce, S4 held only');
  assert.equal(score(...ROWS.high1to6hBounce, { rtc: 0.035, k: 2 }).total, 80);
  const fourPct = series(100, [one(120, 120), one(60, 90), [59, 0, 93.6]]);
  assert.deepEqual(points(score(fourPct, 120, { rtc: 0.065 })), [0, 15, 15, 10], 'V2.0 14.1: a 4% higher low against a 6.5% round trip is held (15), not a bounce (25)');
});

test('S5 must pass: a new low 8 minutes ago fails it, whatever the total (V2.0 9.4, 9.6)', () => {
  const r = score(series(100, [one(120, 120), one(60, 90), [59, 0, 96.3], one(8, 89)]), 120);
  assert.deepEqual(points(r), [0, 25, 0, 10]);
  assert.deepEqual([r.total, r.s5Held, r.s6Held], [65, false, true]);
});

test('p_out, not the raw close: Module B\'s buys after the high lift the raw series, and only p_out shows the fall (V2.0 9.4)', () => {
  const raw = series(100, [one(490, 150), one(342, 93.7), [300, 61, 105], one(60, 101.6), [59, 0, 104]]);
  const lifts = [{ minute: M - 300, lift: Math.log(1.1) }];
  const pOut = pOutOf({ closes: raw, firstMinute: FIRST, hMinute: M - 490, lifts });
  assert.deepEqual(points(score(raw, 490)), [10, 25, 15, 10], 'raw: a bounce and a 7% higher low');
  assert.deepEqual(points(score(pOut, 490)), [0, 15, 15, 10], 'p_out: a new low at S3\'s end, no bounce, S4 only held');
});

test('young tokens (V2.0 9.7): S1 dropped, S2 to S6 × 100 ÷ 90: 77.8 and 88.9, compared unrounded', () => {
  const young = { young: true, coverMinute: M - 3 * 1440 };
  const a = score(...ROWS.high1to6hBounce, young);
  assert.deepEqual([a.total.toFixed(1), a.segments.s1.dropped, a.segments.s1.reason, a.young], ['77.8', true, 'short', true]);
  assert.equal(a.total, (70 * 100) / 90, 'the unrounded value, as V2.0 9.7 compares it');
  assert.equal(score(...ROWS.high6to24hHeld, young).total.toFixed(1), '88.9');
  // S1's covered hourly closes are unknown before minute M - 1500: no L1 from S1, so L1 is the first
  // known close, a stand-in (V2.0 9.4 gives the opening price), and S2 is marked short.
  const standIn = score(series(100, [[2000, 1500, null]]), 600, { young: true, coverMinute: M - 2000 });
  assert.deepEqual([standIn.segments.s1.low, standIn.segments.s2.points, standIn.segments.s2.ref, standIn.segments.s2.short], [null, 20, 100, true]);
});

test('the first minutes: an uncovered segment scores 0 and the total is still out of 90, so 20 minutes with a high 10 minutes ago and new lows since score 27.8 (V2.0 9.7)', () => {
  const pOut = series(1, [one(10, 1.5), [9, 0, (ago) => 1.4 - (9 - ago) / 100]]);
  const r = timeframeScore({ pOut, firstMinute: FIRST, M, hMinute: M - 10, coverMinute: M - 19, rtc: 0.07, k: 1, young: true });
  assert.deepEqual(['s1', 's2', 's3'].map((k) => [r.segments[k].dropped, r.segments[k].points, r.segments[k].reason]), [[true, 0, 'short'], [false, 0, 'short'], [false, 0, 'short']]);
  assert.deepEqual([r.segments.s4.points, r.segments.s4.short, r.segments.s5.points, r.segments.s6.points], [25, true, 0, 0], 'a partly covered segment is still scored, and marked short');
  assert.equal(r.total, (25 * 100) / 90);
  assert.equal(r.total.toFixed(1), '27.8');
});

test('from A_FULL_AGE_DAYS on, a missing S1 scores 0 and nothing is re-normalized: 80 (V2.0 9.7)', () => {
  const r = score(...ROWS.high6to24hHeld, { coverMinute: M - 2880 });
  assert.deepEqual([r.segments.s1.points, r.segments.s1.reason, r.segments.s1.short, r.segments.s1.dropped], [0, 'missing', true, false]);
  assert.equal(r.total, 80);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleATimeframe.test.js`

Expected: FAIL with `timeframeScore is not a function`.

- [ ] **Step 3: Write the implementation**

Replace in `src/engine/moduleAScores.js`, this:

```js
module.exports = { SCORE_VERSION, EPS, geq, WHY, HEALTH, healthScore, exitHours, healthInputs, costFloor, plannedSizes };
```

with this:

```js
// The six disjoint segments (V2.0 9.4): segment k holds minutes M - from + 1 to M - to. S1 and S2
// read hourly closes (minutes j with (j + 1) mod 60 = 0); S3 to S6 every 1-min close.
const SEGMENTS = Object.freeze([
  { key: 's1', from: 10080, to: 1440, weight: 10, hourly: true },
  { key: 's2', from: 1440, to: 360, weight: 20, hourly: true },
  { key: 's3', from: 360, to: 60, weight: 20 },
  { key: 's4', from: 60, to: 15, weight: 25 },
  { key: 's5', from: 15, to: 5, weight: 15 },
  { key: 's6', from: 5, to: 0, weight: 10 },
].map(Object.freeze));

// The Timeframe Score (V2.0 9.4) on p_out (`pOut`, index j is minute firstMinute + j). Minutes before
// `coverMinute` are not covered. hMinute is t_H, or null with no high. A segment that contains t_H is
// a new low; one that ends before t_H scores full points. E for S3 to S6 is the lowest p_out from
// t_H to the minute before the segment. A bounce or a higher low must clear k × RTC (V2.0 9.5); an
// unknown RTC counts none. Young (V2.0 9.7): S1 is dropped and the total is (S2 + ... + S6) × 100 ÷
// 90; a segment with no covered minute scores 0 ('short'), and a partly covered one is scored and
// marked short. Otherwise a segment with no covered minute, or a covered close that is unknown,
// scores 0 ('missing'). With no covered S1 close, a young S2 reads L1 as the first known close, a
// stand-in for V2.0 9.4's opening price, and is marked short.
const YOUNG_WEIGHT = SEGMENTS.filter((seg) => seg.key !== 's1').reduce((a, seg) => a + seg.weight, 0); // 90
function timeframeScore({ pOut, firstMinute, M, hMinute, coverMinute, rtc, k, young }) {
  const n = Array.isArray(pOut) ? pOut.length : 0;
  const covered = (j) => j >= coverMinute && j >= firstMinute && j - firstMinute < n;
  const at = (j) => (covered(j) && known(pOut[j - firstMinute]) ? pOut[j - firstMinute] : null);
  const isHour = (j) => (j + 1) % 60 === 0;
  const hourAtOrBefore = (j) => j - ((j + 1) % 60);
  const lowOver = (from, to) => {
    let low = null;
    for (let j = from; j <= to; j += 1) {
      const v = at(j);
      if (v !== null && (low === null || v < low)) low = v;
    }
    return low;
  };
  const firstKnown = () => {
    for (let j = Math.max(firstMinute, coverMinute); j <= M; j += 1) if (at(j) !== null) return at(j);
    return null;
  };
  const bounce = known(rtc) ? 1 + k * rtc : null;
  const segments = {};
  for (const seg of SEGMENTS) {
    const lo = M - seg.from + 1;
    const hi = M - seg.to;
    const minutes = [];
    for (let j = lo; j <= hi; j += 1) if (!seg.hourly || isHour(j)) minutes.push(j);
    const cov = minutes.filter(covered);
    const vals = cov.map(at);
    const rec = {
      points: 0, weight: seg.weight, reason: null, short: cov.length < minutes.length, dropped: false, held: null,
      low: vals.length && vals.every((v) => v !== null) ? Math.min(...vals) : null, ref: null, value: null,
    };
    segments[seg.key] = rec;
    const missing = () => {
      rec.reason = 'missing';
      if (seg.key === 's5' || seg.key === 's6') rec.held = false;
    };
    if (young && seg.key === 's1') {
      rec.dropped = true;
      rec.reason = 'short';
      continue;
    }
    if (young && !cov.length) {
      missing();
      rec.reason = 'short';
      continue;
    }
    if (rec.low === null) { missing(); continue; }
    if (seg.key === 's1') {
      const c24 = at(hourAtOrBefore(M - 1440));
      const c7d = at(hourAtOrBefore(M - 10080));
      if (c24 === null || c7d === null) { missing(); continue; }
      rec.ref = c7d;
      rec.value = c24 / c7d - 1;
      rec.points = rec.value >= -0.2 - EPS ? 10 : rec.value >= -0.4 - EPS ? 5 : 0;
    } else if (seg.key === 's2') {
      const standIn = segments.s1.low === null && young;
      const l1 = segments.s1.low !== null ? segments.s1.low : standIn ? firstKnown() : null;
      if (l1 === null) { missing(); continue; }
      if (standIn) rec.short = true;
      rec.ref = l1;
      rec.value = rec.low;
      rec.points = geq(rec.low, l1) ? 20 : geq(rec.low, 0.9 * l1) ? 10 : 0;
    } else {
      if (hMinute === null || hMinute === undefined) { missing(); continue; }
      if (hi < hMinute) { // ends before the high: no data after it (V2.0 9.4)
        rec.points = seg.weight;
        rec.held = true;
        rec.value = rec.low;
        continue;
      }
      const contains = lo <= hMinute && hMinute <= hi;
      const e = contains ? null : lowOver(hMinute, lo - 1);
      if (!contains && e === null) { missing(); continue; }
      const newLow = contains || !geq(rec.low, e);
      rec.ref = e;
      if (seg.key === 's3') {
        const last = at(hi);
        rec.value = last;
        rec.points = !newLow ? 20 : bounce !== null && last !== null && geq(last, rec.low * bounce) ? 10 : 0;
      } else if (seg.key === 's4') {
        rec.value = rec.low;
        rec.points = newLow ? 0 : bounce !== null && geq(rec.low, e * bounce) ? 25 : 15;
      } else {
        rec.value = rec.low;
        rec.held = !newLow;
        rec.points = rec.held ? seg.weight : 0;
      }
    }
    if (!rec.points) rec.reason = 'band';
  }
  const sum = Object.values(segments).reduce((a, r) => a + r.points, 0); // a dropped S1 has 0 points
  const total = young ? (sum * 100) / YOUNG_WEIGHT : sum;
  return { total, young: Boolean(young), s5Held: segments.s5.held === true, s6Held: segments.s6.held === true, segments };
}

module.exports = { SCORE_VERSION, EPS, geq, WHY, HEALTH, SEGMENTS, healthScore, exitHours, healthInputs, costFloor, plannedSizes, timeframeScore };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleATimeframe.test.js src/engine/moduleAScores.test.js`

Expected: PASS, 10 + 7 tests.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 10 more tests than before this task.

```bash
git add src/engine/moduleAScores.js src/engine/moduleATimeframe.test.js
git commit -F - <<'EOF'
feat(module-a): the Timeframe Score on p_out

- engine: six disjoint segments (10/20/20/25/15/10); t_H rules; E before each segment; bounce and higher low past k x RTC
- engine: young is (S2..S6) x 100 / 90 with only S1 dropped; an uncovered segment scores 0 (short); L1's stand-in marks S2 short; S5 and S6 must pass

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 5: The trigger and the episode lifecycle

**Files:**
- Create: `src/engine/moduleA.js`
- Test: `src/engine/moduleA.test.js`

**Interfaces:**
- Consumes:
  - `highOf` and `lowOf` (Task 2);
  - `EPS` (Task 3);
  - `known` (Module B);
  - `config.moduleA` (Task 1).
- Produces:
  - Frozen lists:
    - `STATES` = `['candidate', 'wait', 'severe', 'eligible', 'rejected', 'expired']`
    - `ENDED` = `['rejected', 'expired']`
    - `VERDICTS` = `['none', ...STATES]`
    - `TRIGGER_REASONS` = `['paused', 'no_high', 'drawdown_under_trigger', 'too_young', 'reentry_blocked', 'own_sells']`
    - `BLOCKS` = `['paused', 'not_a_dip', 'own_sells', 'anti_snipe', 's5_failed', 's6_failed']`
    - `VETOES` = `['manipulated']`
    - `END_REASONS` = `['window_over', 'severe_timeout', 'manipulated', 'floor_miss']`
    - `UNCHECKED` = `['mode', 'risk_checks', 'tranche', 'sell_route', 'verification']`
    - `HIGH_WINDOW_MIN` = 1440
  - An episode: `{ id, state, triggerSec, triggerMinute, high, highMinute, low, d, dmax, severe, severeSec, approved, eligibleSec, endedSec, endReason }`.
  - `restore(x)` → `{ episodeCount, episode, lastEnded }`. `episode` is the open episode or null. `lastEnded` is `{ id, endedSec, endMinute, low, triggerMinute, lowFinal }` or null. `lowFinal` is false when the episode ended in a minute with no data (its low may miss closes the stored swaps hold); the next minute with data re-reads the low over `triggerMinute … endMinute` and sets it true. A stored `lastEnded` without the two new fields restores with `triggerMinute = endMinute` and `lowFinal = true`.
  - `highRef({ episode, closes, firstMinute, coverMinute, M })` → `{ value, minute }` or null: the frozen H with an open episode, else the 24 h high.
  - `stepEpisode({ stored, T, M, closes, firstMinute, coverMinute, gatesOk, scores, mid, ownShare, flags, ageSec, settings })` → `{ next, episode, change, trigger, verdict, mark, young, blocks, vetoes }`.
    - `scores` is `{ health: { total }, timeframe: { total, s5Held, s6Held } }`.
    - `flags` is `{ paused, antiSnipe, manipulated }`.
    - `change` is `{ from, to, reason }` or null.
    - `trigger` is `{ high, highMinute, close, d, dmax, opened, reasons }`, or null when the trigger was not checked.

- [ ] **Step 1: Write the failing test**

Create `src/engine/moduleA.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { stepEpisode, restore, STATES, VERDICTS } = require('./moduleA');

// The trigger and the episode (Module A plan, Task 5; V2.0 9.2, 9.6, 9.7, 16.4). m('hh:mm') is the
// minute that closes at hh:mm on 2026-12-01; a step evaluates it at T = its end. The closes run from
// two days before 09:00. PRICE is V2.0 16.4's day: the 24 h high 150 at 09:00, 105 at 11:10, the
// low 96 at 11:28, 101 after, 100 from 17:10.
const DAY = Date.parse('2026-12-01T00:00:00Z') / 60000;
const m = (hhmm) => { const [h, mm] = hhmm.split(':').map(Number); return DAY + h * 60 + mm - 1; };
const FIRST = m('09:00') - 2 * 1440;
const S = Object.freeze({
  on: true, minAgeH: 24, fullAgeDays: 7, triggerMinPct: 30, severePct: 50, severeApprovalMin: 120, candidateMaxH: 6, reentryNewLowPct: 10,
  reentryCooldownH: 6, scorePass: 80, youngPass: 85, healthWaitMin: 60, timeframeWaitMin: 65, floorMissWait: false, costFloorK: 1,
  ownSellMaxPct: 10, exitSliceFlowPct: 50, ceilingPct: 25, ceilingMaxQuote: 10, positionCeilingPct: 100, tranche1Pct: 25, tranche2Pct: 25,
});
const CALM = Object.freeze({ paused: false, antiSnipe: false, manipulated: false });
const scores = (h, tf, s5Held = true, s6Held = true) => ({ health: { total: h }, timeframe: { total: tf, s5Held, s6Held } });
function PRICE(j) {
  if (j < m('09:00')) return 120;
  if (j === m('09:00')) return 150;
  if (j < m('11:10')) return 110;
  if (j === m('11:10')) return 105;
  if (j < m('11:28')) return 100;
  if (j === m('11:28')) return 96;
  if (j < m('17:10')) return 101;
  return 100;
}
// With the gates failing, the step gets no closes, as assess's unscored minute (Task 6) gives it.
function step(stored, hhmm, { price = PRICE, scores: sc = scores(85, 80), mid, ownShare = 0, flags = CALM, ageSec = 20 * 86400, settings = S, gatesOk = true } = {}) {
  const M = m(hhmm);
  const closes = [];
  if (gatesOk) for (let j = FIRST; j <= M; j += 1) closes.push(price(j));
  return stepEpisode({
    stored, T: (M + 1) * 60, M, closes, firstMinute: gatesOk ? FIRST : M, coverMinute: gatesOk ? FIRST : M + 1, gatesOk, scores: sc,
    mid: mid === undefined ? (gatesOk ? closes[closes.length - 1] : null) : mid, ownShare, flags, ageSec, settings,
  });
}
const secOf = (hhmm) => (m(hhmm) + 1) * 60;

test('V2.0 16.4: candidate 1 at 11:10 is rejected for its floor miss; 11:28 opens nothing; candidate 2 at 17:10 is ELIGIBLE', () => {
  const one = step(restore(null), '11:10', { scores: scores(70, 30, false, false) });
  assert.deepEqual([one.trigger.high, one.trigger.highMinute, one.trigger.close, one.trigger.d.toFixed(2), one.trigger.opened, one.trigger.reasons], [150, m('09:00'), 105, '0.30', true, []]);
  assert.deepEqual(one.change, { from: 'candidate', to: 'rejected', reason: 'floor_miss' });
  assert.deepEqual([one.verdict, one.episode.id, one.episode.endReason, one.episode.severe], ['rejected', 1, 'floor_miss', false]);
  assert.deepEqual(one.next, { episodeCount: 1, episode: null, lastEnded: { id: 1, endedSec: secOf('11:10'), endMinute: m('11:10'), low: 105, triggerMinute: m('11:10'), lowFinal: true } });
  const two = step(one.next, '11:28');
  assert.deepEqual([two.verdict, two.trigger.opened, two.trigger.reasons, two.trigger.dmax.toFixed(2)], ['none', false, ['reentry_blocked'], '0.36'], '96 is not 10% under 105 (94.5)');
  const three = step(two.next, '17:10');
  assert.deepEqual([three.verdict, three.episode.id, three.episode.severe, three.trigger.d.toFixed(3), three.episode.dmax.toFixed(2)], ['eligible', 2, false, '0.333', '0.36']);
  assert.deepEqual(three.change, { from: 'candidate', to: 'eligible', reason: null });
  assert.deepEqual([three.blocks, three.vetoes, three.mark, three.young, three.episode.eligibleSec], [[], [], 80, false, secOf('17:10')]);
});

test('A_FLOOR_MISS_WAIT true: candidate 1 waits, is scored each minute, and expires at 17:10, 6 h after its trigger (V2.0 16.4)', () => {
  const wait = { ...S, floorMissWait: true };
  const one = step(restore(null), '11:10', { scores: scores(70, 30, false, false), settings: wait });
  assert.deepEqual([one.verdict, one.change, one.blocks], ['wait', { from: 'candidate', to: 'wait', reason: null }, ['s5_failed', 's6_failed']]);
  const mid = step(one.next, '14:00', { scores: scores(70, 30, false, false), settings: wait });
  assert.deepEqual([mid.verdict, mid.change, mid.trigger, mid.episode.low], ['wait', null, null, 96]);
  const end = step(mid.next, '17:10', { settings: wait });
  assert.deepEqual([end.verdict, end.change, end.trigger], ['expired', { from: 'wait', to: 'expired', reason: 'window_over' }, null]);
  assert.deepEqual(end.next.lastEnded, { id: 1, endedSec: secOf('17:10'), endMinute: m('17:10'), low: 96, triggerMinute: m('11:10'), lowFinal: true });
});

test('an episode that expires with no data keeps a provisional low; the next minute with data re-reads it, so re-entry measures from the true low (V2.0 9.2)', () => {
  const wait = { ...S, floorMissWait: true };
  const price = (j) => (j === m('16:00') ? 80 : j > m('17:10') ? 85 : PRICE(j));
  const one = step(restore(null), '11:10', { price, scores: scores(70, 30, false, false), settings: wait });
  const mid = step(one.next, '14:00', { price, scores: scores(70, 30, false, false), settings: wait });
  const end = step(mid.next, '17:10', { price, settings: wait, gatesOk: false, scores: null });
  assert.deepEqual([end.verdict, end.change.reason], ['expired', 'window_over']);
  assert.deepEqual(end.next.lastEnded, { id: 1, endedSec: secOf('17:10'), endMinute: m('17:10'), low: 96, triggerMinute: m('11:10'), lowFinal: false }, 'the 16:00 close of 80 was never read');
  const after = step(end.next, '17:20', { price, settings: wait });
  assert.deepEqual([after.verdict, after.trigger.reasons], ['none', ['reentry_blocked']], '85 is 10% under 96, but not under 80');
  assert.deepEqual([after.next.lastEnded.low, after.next.lastEnded.lowFinal], [80, true]);
});

test('the trigger: D 29.9% opens nothing, 30% opens a candidate; Dmax 50% is not severe, 50.1% is (V2.0 9.2)', () => {
  const fall = (close, low = close) => (j) => (j < m('09:00') ? 90 : j === m('09:00') ? 100 : j === m('10:00') ? low : close);
  const at = (price) => step(restore(null), '10:30', { price });
  const a = at(fall(70.1));
  assert.deepEqual([a.verdict, a.trigger.reasons, a.trigger.d.toFixed(3)], ['none', ['drawdown_under_trigger'], '0.299']);
  assert.deepEqual([at(fall(70)).verdict, at(fall(70)).episode.id], ['eligible', 1]);
  const c = at(fall(60, 50));
  assert.deepEqual([c.verdict, c.episode.severe, c.trigger.dmax], ['eligible', false, 0.5]);
  const d = at(fall(60, 49.9));
  assert.deepEqual([d.verdict, d.episode.severe, d.episode.severeSec, d.change], ['severe', true, secOf('10:30'), { from: 'candidate', to: 'severe', reason: null }]);
});

test('no candidate on a flat pool (quiet minutes carry the close) or after one 13% dump (V2.0 16.2, 16.3)', () => {
  const flat = step(restore(null), '12:00', { price: () => 100 });
  assert.deepEqual([flat.verdict, flat.trigger.d, flat.trigger.highMinute, flat.trigger.reasons], ['none', 0, m('12:00'), ['drawdown_under_trigger']]);
  const dump = step(restore(null), '12:00', { price: (j) => (j < m('11:00') ? 100 : 87) });
  assert.deepEqual([dump.verdict, dump.trigger.d.toFixed(2), dump.trigger.reasons], ['none', '0.13', ['drawdown_under_trigger']]);
});

test('our own sells: over A_OWN_SELL_MAX_PCT of the sells since the high, no candidate, and a block on an open one (V2.0 9.2 rule 5, 9.6)', () => {
  assert.deepEqual(step(restore(null), '11:10', { ownShare: 0.11 }).trigger.reasons, ['own_sells']);
  const open = step(restore(null), '11:10', { ownShare: 0.1 });
  assert.equal(open.verdict, 'eligible', '10% is at most 10%');
  const later = step(open.next, '11:12', { ownShare: 0.11 });
  assert.deepEqual([later.verdict, later.blocks, later.change], ['wait', ['own_sells'], { from: 'eligible', to: 'wait', reason: null }]);
});

test('the marks: 80 and 80 pass; 79 waits; a Timeframe of 64 is a floor miss; 60 and 65 sit on the floors and wait (V2.0 9.6)', () => {
  const verdict = (h, tf) => { const r = step(restore(null), '11:10', { scores: scores(h, tf) }); return [r.verdict, r.episode.endReason]; };
  assert.deepEqual(verdict(80, 80), ['eligible', null]);
  assert.deepEqual(verdict(79, 80), ['wait', null]);
  assert.deepEqual(verdict(80, 64), ['rejected', 'floor_miss']);
  assert.deepEqual(verdict(59, 90), ['rejected', 'floor_miss']);
  assert.deepEqual(verdict(60, 65), ['wait', null]);
});

test('a second decline inside an open episode: the episode low follows it, and Dmax past 50% makes it SEVERE for good (V2.0 9.2)', () => {
  const price = (j) => (j < m('09:00') ? 90 : j === m('09:00') ? 100 : j < m('10:00') ? 70 : j < m('10:30') ? 49 : 60);
  const one = step(restore(null), '09:59', { price });
  assert.deepEqual([one.verdict, one.episode.low], ['eligible', 70]);
  const two = step(one.next, '10:10', { price });
  assert.deepEqual([two.verdict, two.episode.low, two.episode.severe, two.change], ['severe', 49, true, { from: 'eligible', to: 'severe', reason: null }]);
  const three = step(two.next, '10:40', { price });
  assert.deepEqual([three.verdict, three.episode.low, three.episode.severe, three.episode.severeSec], ['severe', 49, true, secOf('10:10')]);
});

test('re-entry: a close 10% under the ended episode\'s low, or 6 h since it ended (V2.0 9.2)', () => {
  const ended = step(restore(null), '11:10', { scores: scores(70, 30, false, false) }).next;
  const after = (c) => (j) => (j <= m('11:10') ? PRICE(j) : c);
  assert.deepEqual(step(ended, '13:10', { price: after(94.6) }).trigger.reasons, ['reentry_blocked']);
  const lower = step(ended, '13:10', { price: after(94.5) });
  assert.deepEqual([lower.verdict, lower.episode.id], ['eligible', 2]);
  assert.deepEqual(step(ended, '17:09', { price: after(101) }).trigger.reasons, ['reentry_blocked']);
  assert.equal(step(ended, '17:10', { price: after(101) }).verdict, 'eligible');
});

test('a severe episode with no approval is rejected 120 minutes after the flag, not at 119; the clock runs without data (V2.0 9.2, 9.6)', () => {
  const price = (j) => (j < m('09:00') ? 90 : j === m('09:00') ? 100 : 45);
  const one = step(restore(null), '10:00', { price });
  assert.deepEqual([one.verdict, one.episode.severeSec], ['severe', secOf('10:00')]);
  assert.equal(step(one.next, '11:59', { price }).verdict, 'severe');
  const late = step(one.next, '12:00', { price });
  assert.deepEqual([late.verdict, late.change, late.next.episode], ['rejected', { from: 'severe', to: 'rejected', reason: 'severe_timeout' }, null]);
  const blind = step(one.next, '12:00', { price, gatesOk: false, scores: null });
  assert.deepEqual([blind.verdict, blind.change.reason, blind.trigger], ['rejected', 'severe_timeout', null]);
});

test('young tokens: no trigger under A_MIN_AGE_H; A_YOUNG_PASS from 24 h; A_SCORE_PASS from A_FULL_AGE_DAYS (V2.0 9.7)', () => {
  const H = 3600;
  for (const ageSec of [2 * H, 24 * H - 60, null]) {
    const r = step(restore(null), '11:10', { ageSec });
    assert.deepEqual([r.verdict, r.trigger.reasons, r.young, r.mark], ['none', ['too_young'], true, 85], String(ageSec));
  }
  const day = step(restore(null), '11:10', { ageSec: 24 * H });
  assert.deepEqual([day.verdict, day.young, day.mark], ['wait', true, 85], 'Timeframe 80 is under the young mark');
  // V2.0 14.1: at 3 days, a Timeframe of 76 of 90 points is 84.4, under the young mark of 85: WAIT.
  const three = step(restore(null), '11:10', { ageSec: 3 * 86400, scores: scores(90, (76 * 100) / 90) });
  assert.deepEqual([three.verdict, three.mark, three.young], ['wait', 85, true]);
  assert.equal(step(restore(null), '11:10', { ageSec: 3 * 86400, scores: scores(90, 84.96) }).verdict, 'wait', 'shown as 85.0, compared unrounded (V2.0 9.7)');
  assert.equal(step(restore(null), '11:10', { ageSec: 3 * 86400, scores: scores(76, 90) }).verdict, 'wait', 'a Health of 76 is under the young mark too');
  assert.equal(step(restore(null), '11:10', { ageSec: 3 * 86400, scores: scores(85, 88.9) }).verdict, 'eligible');
  const full = step(restore(null), '11:10', { ageSec: 7 * 86400 });
  assert.deepEqual([full.verdict, full.young, full.mark], ['eligible', false, 80]);
});

test('a pause holds the state, the anti-snipe fee blocks, a manipulated market vetoes, and failed gates hold it (V2.0 9.2, 9.6)', () => {
  const open = step(restore(null), '11:10');
  const paused = step(open.next, '11:11', { flags: { ...CALM, paused: true }, scores: scores(10, 10) });
  assert.deepEqual([paused.verdict, paused.blocks, paused.change], ['eligible', ['paused'], null]);
  assert.deepEqual(step(restore(null), '11:10', { flags: { ...CALM, paused: true } }).trigger.reasons, ['paused']);
  const snipe = step(open.next, '11:11', { flags: { ...CALM, antiSnipe: true } });
  assert.deepEqual([snipe.verdict, snipe.blocks], ['wait', ['anti_snipe']]);
  const veto = step(open.next, '11:11', { flags: { ...CALM, manipulated: true } });
  assert.deepEqual([veto.verdict, veto.vetoes, veto.change], ['rejected', ['manipulated'], { from: 'eligible', to: 'rejected', reason: 'manipulated' }]);
  const blind = step(open.next, '11:11', { gatesOk: false, scores: null });
  assert.deepEqual([blind.verdict, blind.change, blind.trigger, blind.next.episode.state], ['eligible', null, null, 'eligible']);
  assert.ok(VERDICTS.includes('none') && STATES.every((s) => VERDICTS.includes(s)));
});

test('restore: a stored episode survives a restart as it was; anything else starts clean', () => {
  const open = step(restore(null), '11:10').next;
  assert.deepEqual(restore(JSON.parse(JSON.stringify(open))), open);
  assert.deepEqual(restore(null), { episodeCount: 0, episode: null, lastEnded: null });
  assert.deepEqual(restore({ episodeCount: 'x', episode: { id: 1, state: 'open' }, lastEnded: 7 }), { episodeCount: 0, episode: null, lastEnded: null });
  assert.equal(restore({ episodeCount: 0, episode: open.episode }).episodeCount, 1, 'never below a stored id');
  assert.equal(restore({ episode: { ...open.episode, state: 'rejected' } }).episode, null, 'an ended episode is not open');
  assert.deepEqual(restore({ lastEnded: { id: 3, endedSec: 600, endMinute: 9, low: 1.5 } }).lastEnded, { id: 3, endedSec: 600, endMinute: 9, low: 1.5, triggerMinute: 9, lowFinal: true }, 'the two newer fields default');
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleA.test.js`

Expected: FAIL with `Cannot find module './moduleA'`.

- [ ] **Step 3: Write the implementation**

Create `src/engine/moduleA.js`:

```js
'use strict';
const { known } = require('./moduleBMetrics');
const { highOf, lowOf } = require('./moduleAMetrics');
const { EPS } = require('./moduleAScores');

// Module A's trigger and episode (Module A plan, Task 5; V2.0 9.2, 9.6, 9.7). Pure. Watch-only: an
// ELIGIBLE episode buys nothing in this build, so no state past ELIGIBLE exists and no fill, lot or
// approval is ever recorded. CANDIDATE lasts no time: the first evaluation runs in the trigger's
// minute, and the record shows the change from it.

const STATES = Object.freeze(['candidate', 'wait', 'severe', 'eligible', 'rejected', 'expired']);
const ENDED = Object.freeze(['rejected', 'expired']);
const VERDICTS = Object.freeze(['none', ...STATES]);
const TRIGGER_REASONS = Object.freeze(['paused', 'no_high', 'drawdown_under_trigger', 'too_young', 'reentry_blocked', 'own_sells']);
const BLOCKS = Object.freeze(['paused', 'not_a_dip', 'own_sells', 'anti_snipe', 's5_failed', 's6_failed']);
const VETOES = Object.freeze(['manipulated']);
const END_REASONS = Object.freeze(['window_over', 'severe_timeout', 'manipulated', 'floor_miss']);
// What ELIGIBLE has not checked in this build: the mode (V2.0 9.10), the risk checks (section 10),
// the tranche rules (9.8), the sell route and token verification (9.6 vetoes).
const UNCHECKED = Object.freeze(['mode', 'risk_checks', 'tranche', 'sell_route', 'verification']);
const HIGH_WINDOW_MIN = 1440; // A_HIGH_WINDOW_H, 24 h (fixed in this build)
const FIELDS = ['id', 'state', 'triggerSec', 'triggerMinute', 'high', 'highMinute', 'low', 'd', 'dmax', 'severe', 'severeSec', 'approved', 'eligibleSec', 'endedSec', 'endReason'];

const numOrNull = (x) => x === null || known(x);
// A stored open episode as it was, or null when it is not one.
function episodeOf(e) {
  if (!e || typeof e !== 'object') return null;
  const ok = Number.isInteger(e.id) && e.id >= 1 && STATES.includes(e.state) && !ENDED.includes(e.state)
    && known(e.triggerSec) && Number.isInteger(e.triggerMinute) && known(e.high) && e.high > 0 && Number.isInteger(e.highMinute) && known(e.low)
    && numOrNull(e.d) && numOrNull(e.dmax) && typeof e.severe === 'boolean' && numOrNull(e.severeSec) && typeof e.approved === 'boolean'
    && numOrNull(e.eligibleSec) && e.endedSec === null && e.endReason === null;
  return ok ? Object.fromEntries(FIELDS.map((k) => [k, e[k]])) : null;
}

// Module A's stored memory (state.moduleA) after a restart. An episode that cannot be read is
// dropped: watch-only, nothing rides on it.
function restore(x) {
  const s = x && typeof x === 'object' ? x : {};
  const episode = episodeOf(s.episode);
  const l = s.lastEnded;
  const lastEnded = l && typeof l === 'object' && Number.isInteger(l.id) && known(l.endedSec) && Number.isInteger(l.endMinute) && known(l.low)
    ? {
      id: l.id, endedSec: l.endedSec, endMinute: l.endMinute, low: l.low,
      triggerMinute: Number.isInteger(l.triggerMinute) ? l.triggerMinute : l.endMinute, lowFinal: l.lowFinal !== false,
    } : null;
  const count = Number.isInteger(s.episodeCount) && s.episodeCount >= 0 ? s.episodeCount : 0;
  return { episodeCount: Math.max(count, episode ? episode.id : 0, lastEnded ? lastEnded.id : 0), episode, lastEnded };
}

// t_H and H for this minute: the open episode's frozen high, else the 24 h high (V2.0 9.2).
function highRef({ episode, closes, firstMinute, coverMinute, M }) {
  if (episode) return { value: episode.high, minute: episode.highMinute };
  return highOf(closes, firstMinute, Math.max(M - HIGH_WINDOW_MIN + 1, coverMinute), M);
}

// One minute of Module A's lifecycle (V2.0 9.2, 9.6). T is the end of minute M. Steps, in order:
// a provisional ended low re-read; the clocks (they run without data and while paused); then, with
// the gates passing, the open episode's evaluation, or the trigger and a new candidate's first
// evaluation. With the gates failing, `closes` may be empty: only the clocks run.
function stepEpisode({ stored, T, M, closes, firstMinute, coverMinute, gatesOk, scores, mid, ownShare, flags, ageSec, settings: s }) {
  let { episodeCount, lastEnded } = stored;
  let episode = stored.episode ? { ...stored.episode } : null;
  if (gatesOk && lastEnded && lastEnded.lowFinal === false) { // it ended with no data: read its low now
    const l = lowOf(closes, firstMinute, lastEnded.triggerMinute, lastEnded.endMinute);
    lastEnded = { ...lastEnded, low: l ? Math.min(lastEnded.low, l.value) : lastEnded.low, lowFinal: true };
  }
  const young = !(ageSec >= s.fullAgeDays * 86400); // unknown age is young
  const mark = young ? s.youngPass : s.scorePass;
  const out = { change: null, trigger: null, blocks: [], vetoes: [], mark, young };
  const close = known(closes[M - firstMinute]) ? closes[M - firstMinute] : null;
  const end = (ep, to, reason) => {
    out.change = { from: ep.state, to, reason };
    ep.state = to;
    ep.endedSec = T;
    ep.endReason = reason;
    lastEnded = { id: ep.id, endedSec: T, endMinute: M, low: ep.low, triggerMinute: ep.triggerMinute, lowFinal: gatesOk === true };
  };

  function evaluate(ep, from) {
    const low = lowOf(closes, firstMinute, ep.triggerMinute, M);
    if (low) ep.low = Math.min(ep.low, low.value);
    const sinceHigh = lowOf(closes, firstMinute, ep.highMinute, M);
    ep.d = close === null ? null : 1 - close / ep.high;
    ep.dmax = sinceHigh ? 1 - sinceHigh.value / ep.high : null;
    if (flags.paused) { // the state holds; the clocks ran above (V2.0 9.2)
      out.blocks = ['paused'];
      return;
    }
    if (known(ep.dmax) && ep.dmax > s.severePct / 100 + EPS && !ep.severe) { // sticky (V2.0 9.6)
      ep.severe = true;
      ep.severeSec = T;
    }
    const h = scores.health.total;
    const tf = scores.timeframe.total;
    const floorMiss = h < s.healthWaitMin - EPS || tf < s.timeframeWaitMin - EPS;
    if (flags.manipulated) out.vetoes = ['manipulated'];
    let to;
    let reason = null;
    if (out.vetoes.length) { to = 'rejected'; reason = 'manipulated'; }
    else if (floorMiss && !s.floorMissWait) { to = 'rejected'; reason = 'floor_miss'; }
    else if (ep.severe && !ep.approved) to = 'severe';
    else {
      const passed = h >= mark - EPS && tf >= mark - EPS && scores.timeframe.s5Held === true && scores.timeframe.s6Held === true;
      const blocks = [];
      if (!(known(mid) && mid <= (1 - s.triggerMinPct / 100) * ep.high * (1 + EPS))) blocks.push('not_a_dip');
      if (known(ownShare) && ownShare > s.ownSellMaxPct / 100 + EPS) blocks.push('own_sells');
      if (flags.antiSnipe) blocks.push('anti_snipe');
      if (scores.timeframe.s5Held !== true) blocks.push('s5_failed');
      if (scores.timeframe.s6Held !== true) blocks.push('s6_failed');
      out.blocks = blocks;
      to = passed && !blocks.length ? 'eligible' : 'wait';
    }
    if (ENDED.includes(to)) {
      ep.state = from;
      end(ep, to, reason);
      return;
    }
    if (to === 'eligible' && from !== 'eligible') ep.eligibleSec = T;
    ep.state = to;
    if (from !== to) out.change = { from, to, reason: null };
  }

  function triggerOf() {
    const high = highRef({ episode: null, closes, firstMinute, coverMinute, M });
    const reasons = [];
    let d = null;
    let dmax = null;
    if (flags.paused) reasons.push('paused');
    if (!high || close === null) reasons.push('no_high');
    else {
      d = 1 - close / high.value;
      dmax = 1 - lowOf(closes, firstMinute, high.minute, M).value / high.value;
      if (!(d >= s.triggerMinPct / 100 - EPS)) reasons.push('drawdown_under_trigger');
    }
    if (!(ageSec >= s.minAgeH * 3600)) reasons.push('too_young');
    if (lastEnded && !(T >= lastEnded.endedSec + s.reentryCooldownH * 3600)) {
      const since = lowOf(closes, firstMinute, lastEnded.endMinute + 1, M);
      if (!(since && since.value <= lastEnded.low * (1 - s.reentryNewLowPct / 100) * (1 + EPS))) reasons.push('reentry_blocked');
    }
    if (known(ownShare) && ownShare > s.ownSellMaxPct / 100 + EPS) reasons.push('own_sells');
    return {
      high: high ? high.value : null, highMinute: high ? high.minute : null, close, d, dmax, opened: reasons.length === 0,
      reasons: TRIGGER_REASONS.filter((r) => reasons.includes(r)),
    };
  }

  const wasOpen = Boolean(episode);
  if (episode) { // the clocks (V2.0 9.6), first
    const low = lowOf(closes, firstMinute, episode.triggerMinute, M);
    if (low) episode.low = Math.min(episode.low, low.value);
    if (T >= episode.triggerSec + s.candidateMaxH * 3600) end(episode, 'expired', 'window_over');
    else if (episode.severe && !episode.approved && T >= episode.severeSec + s.severeApprovalMin * 60) end(episode, 'rejected', 'severe_timeout');
  }
  if (gatesOk && episode && !ENDED.includes(episode.state)) evaluate(episode, episode.state);
  else if (gatesOk && !wasOpen) {
    out.trigger = triggerOf();
    if (out.trigger.opened) {
      episodeCount += 1;
      episode = {
        id: episodeCount, state: 'candidate', triggerSec: T, triggerMinute: M, high: out.trigger.high, highMinute: out.trigger.highMinute, low: close,
        d: out.trigger.d, dmax: out.trigger.dmax, severe: false, severeSec: null, approved: false, eligibleSec: null, endedSec: null, endReason: null,
      };
      evaluate(episode, 'candidate');
    }
  }
  const ended = Boolean(episode && ENDED.includes(episode.state));
  return {
    next: { episodeCount, episode: episode && !ended ? episode : null, lastEnded },
    episode,
    change: out.change,
    trigger: out.trigger,
    verdict: episode ? episode.state : 'none',
    mark,
    young,
    blocks: out.blocks,
    vetoes: out.vetoes,
  };
}

module.exports = {
  STATES, ENDED, VERDICTS, TRIGGER_REASONS, BLOCKS, VETOES, END_REASONS, UNCHECKED, HIGH_WINDOW_MIN, restore, highRef, stepEpisode,
};
```

- [ ] **Step 4: Run the test to verify it passes**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleA.test.js`

Expected: PASS, 13 tests.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 13 more tests than before this task.

```bash
git add src/engine/moduleA.js src/engine/moduleA.test.js
git commit -F - <<'EOF'
feat(module-a): the trigger and the episode lifecycle, watch-only

- engine: the trigger from the 24 h high with every failing reason; H frozen at the trigger; the episode low re-read from the closes
- engine: the 6 h and 120 min clocks run without data and while paused; floor miss, veto, severe, wait and eligible; re-entry by new low or cooldown
- engine: an episode that ends with no data keeps a provisional low, re-read at the next minute with data
- engine: restore after a restart

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 6: `assess`, the per-minute row

**Files:**
- Modify: `src/engine/moduleA.js` (its requires and its exports)
- Test: `src/engine/moduleA.assess.test.js`

**Interfaces:**
- Consumes:
  - Task 2: `sliceFrom`, `closesOf`, `maskBefore`, `ownLifts`, `pOutOf`, `flowOf`, `sellerSpread(flow, T, minSwaps)`, `greenFlowPerHour`, `rmsOf`, `sellsOf({ …, excluded })`.
  - Tasks 3 and 4: `SCORE_VERSION`, `healthScore`, `healthInputs`, `costFloor({ …, maxImpactBps })`, `plannedSizes`, `timeframeScore`.
  - Task 5: `stepEpisode`, `highRef`, `restore`.
  - Module B: `windowInputs`, `baselineOf` and `WINDOW_SEC`, with `config.moduleB`'s baseline settings and `METRIC_MIN_SWAPS`.
  - Config: `config.outsideSwapMinQuote` and `config.engine.minTradeQuote` (a decimal string).
- Produces:
  - `STALE_MS` = 30000, `CLOSE_MINUTES` = 10141, `MAX_SWAPS` = 300000.
  - `PASSES` = `['closes', 'p_out', 'baseline', 'flows', 'since_high']`: what `assessSteps` yields, in order.
  - `OUTCOMES` = `['scored', 'no_score', 'unknown']`, `REASONS` = `['stale_read', 'swaps_behind', 'timeout', 'error', 'too_many_swaps']`.
  - `gateOf({ nowMs, readAt, read, tapeComplete })` → a reason, or null.
  - `rowOf(fields)` → a row with the keys, in this order:
    ```
    at, minute, t, mode, scoreVersion, outcome, reason, ageSec, young, mark, trigger, episode,
    change, health, timeframe, cost, sizing, ownShare, blocks, vetoes, verdict, unchecked
    ```
  - `unscored({ M, nowMs, mode, outcome, reason, stored, coveredFrom, settings })` → `{ row, next }`: a minute with no score (`outcome` `no_score` or `unknown`). Only the episode clocks run (`stepEpisode` with `gatesOk: false` and no closes), so a 6 h or 120 min clock still ends an episode in a minute that has no data or whose computation failed.
  - `assessSteps(a)`: a generator. It yields each name of `PASSES` after that pass, then returns `{ row, next }`. A failing gate or more than `MAX_SWAPS` swaps returns at once, with no yield.
  - `assess(a)` → `{ row, next }`: `assessSteps` run to the end in one go (the tests use it).
  - `a` is `{ M, nowMs, read, readAt, tapeComplete, probe, capitalQuote, removable, swaps, prevPrice, coveredFrom, flags, mode, stored, config, ourAddress, excluded, maxImpactBps }`.
    - `swaps` are in chain order and cover `[firstMinute × 60, read.blockTime]`, where `firstMinute = M − CLOSE_MINUTES + 1`.
    - `prevPrice` is the price before that.
    - `maxImpactBps` is the impact cap for the cost floor (Task 3).
    - `next` is the `stored` for the next minute.

- [ ] **Step 1: Write the failing test**

Create `src/engine/moduleA.assess.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assess, assessSteps, restore, CLOSE_MINUTES, MAX_SWAPS, PASSES } = require('./moduleA');
const { loadConfig } = require('../config');

// One minute of Module A end to end on pure inputs (Module A plan, Task 6; V2.0 9.2-9.7). The pool
// has one swap a minute, `minutes` of them up to minute M: trader A buys 1 on odd minutes ago, B
// sells 1 on even ones, at `price(ago)`. The evaluation is at T, the end of minute M; the tick is 2 s
// later; the read is in minute M + 1.
const ENV = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7e57000000000000000000000000000000007e57', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1', A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
const CONFIG = loadConfig(ENV);
const WAIT_CONFIG = loadConfig({ ...ENV, A_FLOOR_MISS_WAIT: 'true' });
const US = '0x00000000000000000000000000000000000000d4';
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const OWNER = '0x00000000000000000000000000000000000000e0';
const M = 29_000_169;
const T = (M + 1) * 60;
const NOW = T * 1000 + 2000;
const READ = Object.freeze({ blockNumber: 7_000_000, blockTime: T + 1, mid: 1, totalFee: 30000, buyFee: 30000, earlyBuyFeeUntil: 0 });
const PROBE = { probeQuote: 2.5, stale: false, depth: [{ mult: 0.25, buyImpactBps: 20, sellImpactBps: 20 }, { mult: 1, buyImpactBps: 100, sellImpactBps: 100 }, { mult: 4, buyImpactBps: 300, sellImpactBps: 300 }] };
const CALM = Object.freeze({ paused: false, antiSnipe: false, manipulated: false });
function pool(minutes, price = () => 1) {
  const out = [];
  for (let ago = minutes - 1; ago >= 0; ago -= 1) {
    const minute = M - ago;
    out.push({
      txHash: `0x${minute.toString(16)}`, blockNumber: minute, logIndex: 0, blockTime: minute * 60 + 30, trader: ago % 2 ? A : B, side: ago % 2 ? 'buy' : 'sell',
      quote: 1, ours: false, priceAfter: price(ago),
    });
  }
  return out;
}
function input(over = {}) {
  const { minutes = 8 * 1440, price, ...rest } = over;
  return {
    M, nowMs: NOW, read: READ, readAt: NOW, tapeComplete: true, probe: PROBE, capitalQuote: 40, removable: 0, swaps: pool(minutes, price), prevPrice: null,
    coveredFrom: (M - minutes + 1) * 60, flags: CALM, mode: 'paper', stored: restore(null), config: CONFIG, ourAddress: US, excluded: [OWNER], maxImpactBps: 100, ...rest,
  };
}
const pointsAndReasons = (h) => Object.fromEntries(Object.entries(h.metrics).map(([k, x]) => [k, [x.points, x.reason]]));
const FALL = Object.freeze({ price: (ago) => (ago === 0 ? 0.7 : 1), read: { ...READ, mid: 0.7 } });

test('a flat pool 8 days old: one scored row, Health 50 and Timeframe 90 with a reason for each 0, no candidate (V2.0 9.3, 9.4, 9.6)', () => {
  assert.equal(CLOSE_MINUTES, 10141);
  const { row, next } = assess(input());
  assert.deepEqual(Object.keys(row), [
    'at', 'minute', 't', 'mode', 'scoreVersion', 'outcome', 'reason', 'ageSec', 'young', 'mark', 'trigger', 'episode', 'change', 'health', 'timeframe',
    'cost', 'sizing', 'ownShare', 'blocks', 'vetoes', 'verdict', 'unchecked',
  ]);
  assert.deepEqual([row.at, row.minute, row.t, row.mode, row.scoreVersion, row.outcome, row.reason, row.ageSec, row.young, row.mark], [new Date(NOW), M, T, 'paper', 'a1.0', 'scored', null, 8 * 86400, false, 80]);
  assert.deepEqual(pointsAndReasons(row.health), {
    h1: [0, 'band'], h2: [10, null], h3: [10, null], h4: [0, 'band'], h5: [10, null], h6: [5, null], h7: [15, null], h8: [0, 'sample'],
    h9: [0, 'missing'], h10: [0, 'missing'], h11: [0, 'missing'],
  });
  assert.equal(row.health.total, 50);
  assert.deepEqual([row.health.metrics.h3.value, row.health.metrics.h4.value, row.health.metrics.h6.value], [1, 2, 1]);
  assert.deepEqual(Object.values(row.timeframe.segments).map((x) => x.points), [10, 20, 20, 25, 15, 0], 'the high is the last close: S6 holds it');
  assert.equal(row.timeframe.total, 90);
  assert.deepEqual([row.trigger.reasons, row.trigger.highMinute, row.verdict, row.episode, row.change, row.ownShare], [['drawdown_under_trigger'], M, 'none', null, null, null]);
  assert.deepEqual([row.cost.f, row.cost.iBuy, row.cost.iBuySource, row.cost.rtc.toFixed(4), row.cost.block, row.cost.qPlan], [0.03, 0.01, 'probe', '0.0700', READ.blockNumber, 2.5]);
  assert.deepEqual(row.sizing, { capitalQuote: 40, ceiling: 10, position: 10, n1: 2.5, n2: 2.5, W: 5, qPlan: 2.5 });
  assert.deepEqual([row.blocks, row.vetoes, row.unchecked], [[], [], []]);
  assert.deepEqual(next, restore(null));
});

test('our swaps and the owner\'s are never organic: adding them changes neither score (hard line; V2.0 7.3)', () => {
  const plain = assess(input()).row;
  const base = input();
  const extra = [];
  for (let ago = 0; ago < 400; ago += 3) {
    const minute = M - ago;
    extra.push({ txHash: `0xa${minute}`, blockNumber: minute, logIndex: 1, blockTime: minute * 60 + 40, trader: US, side: 'buy', quote: 50, ours: true, priceAfter: 1 });
    extra.push({ txHash: `0xb${minute}`, blockNumber: minute, logIndex: 2, blockTime: minute * 60 + 50, trader: OWNER, side: 'sell', quote: 30, ours: false, priceAfter: 1 });
  }
  const swaps = [...base.swaps, ...extra].sort((x, y) => x.blockNumber - y.blockNumber || x.logIndex - y.logIndex);
  const mixed = assess({ ...base, swaps }).row;
  assert.deepEqual(mixed.health, plain.health);
  assert.deepEqual(mixed.timeframe, plain.timeframe);
});

test('the owner\'s sells since the high are our own (V2.0 7.1, 9.2 rule 5): half of the sells blocks the trigger', () => {
  const base = input(FALL);
  const owner = { txHash: '0xowner', blockNumber: M, logIndex: 1, blockTime: M * 60 + 40, trader: OWNER, side: 'sell', quote: 1, ours: false, priceAfter: 0.7 };
  const { row, next } = assess({ ...base, swaps: [...base.swaps, owner] });
  assert.deepEqual([row.ownShare, row.trigger.reasons, row.trigger.opened, row.verdict, row.episode], [0.5, ['own_sells'], false, 'none', null]);
  assert.deepEqual(next, restore(null));
});

test('the data gates: a read 31 s old, a head 32 s behind or swaps behind give no score, and the clocks still run (V2.0 9.3, 9.6)', () => {
  const stale = assess(input({ readAt: NOW - 31_000 })).row;
  assert.deepEqual([stale.outcome, stale.reason, stale.health, stale.timeframe, stale.trigger, stale.verdict], ['no_score', 'stale_read', null, null, null, 'none']);
  assert.equal(assess(input({ readAt: NOW - 30_000 })).row.outcome, 'scored');
  assert.equal(assess(input({ read: { ...READ, blockTime: T - 30 } })).row.reason, 'stale_read');
  const behind = assess(input({ tapeComplete: false })).row;
  assert.deepEqual([behind.outcome, behind.reason], ['no_score', 'swaps_behind']);
  const episode = {
    id: 3, state: 'wait', triggerSec: T - 6 * 3600, triggerMinute: M - 360, high: 1.5, highMinute: M - 400, low: 1, d: 0.33, dmax: 0.33, severe: false, severeSec: null,
    approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  const { row, next } = assess(input({ tapeComplete: false, stored: { episodeCount: 3, episode, lastEnded: null } }));
  assert.deepEqual([row.outcome, row.verdict, row.change], ['no_score', 'expired', { from: 'wait', to: 'expired', reason: 'window_over' }]);
  assert.deepEqual(next, { episodeCount: 3, episode: null, lastEnded: { id: 3, endedSec: T, endMinute: M, low: 1, triggerMinute: M - 360, lowFinal: false } });
});

test('the first 10 minutes: every window short and marked, Timeframe 16.7 (S5\'s 15 of 90), too young to trigger (V2.0 9.7)', () => {
  const { row } = assess(input({ minutes: 10 }));
  assert.deepEqual(pointsAndReasons(row.health), {
    h1: [0, 'short'], h2: [10, null], h3: [0, 'short'], h4: [0, 'short'], h5: [0, 'short'], h6: [0, 'short'], h7: [0, 'short'], h8: [0, 'sample'],
    h9: [0, 'missing'], h10: [0, 'missing'], h11: [0, 'missing'],
  });
  assert.equal(row.timeframe.total, (15 * 100) / 90);
  assert.equal(row.timeframe.total.toFixed(1), '16.7');
  assert.deepEqual(Object.entries(row.timeframe.segments).filter(([, s]) => s.dropped).map(([k]) => k), ['s1']);
  assert.deepEqual(['s2', 's3', 's4'].map((k) => [row.timeframe.segments[k].points, row.timeframe.segments[k].reason]), [[0, 'short'], [0, 'short'], [0, 'short']]);
  assert.deepEqual([row.ageSec, row.young, row.mark, row.trigger.reasons], [600, true, 85, ['drawdown_under_trigger', 'too_young']]);
});

test('a 30% fall in the last minute opens a candidate that its first evaluation rejects for a floor miss; with A_FLOOR_MISS_WAIT it waits (V2.0 9.2, 9.6)', () => {
  const { row, next } = assess(input(FALL));
  assert.deepEqual([row.trigger.high, row.trigger.highMinute, row.trigger.close, row.trigger.opened], [1, M - 1, 0.7, true]);
  assert.deepEqual([row.health.total, row.health.metrics.h7.points, row.health.metrics.h8.reason, row.timeframe.total], [40, 5, 'sample', 90], 'one sell since the high is under METRIC_MIN_SWAPS');
  assert.deepEqual([row.verdict, row.change, row.episode.id, row.ownShare], ['rejected', { from: 'candidate', to: 'rejected', reason: 'floor_miss' }, 1, 0]);
  assert.deepEqual(next.lastEnded, { id: 1, endedSec: T, endMinute: M, low: 0.7, triggerMinute: M, lowFinal: true });
  const waiting = assess({ ...input(FALL), config: WAIT_CONFIG }).row;
  assert.deepEqual([waiting.verdict, waiting.blocks, waiting.unchecked], ['wait', ['s6_failed'], []]);
});

test('the cost is bounded per pass: 7 days at 20 swaps a minute is five passes, none near a second; past MAX_SWAPS no pass runs', () => {
  const swaps = [];
  for (let ago = CLOSE_MINUTES - 1; ago >= 0; ago -= 1) {
    const minute = M - ago;
    for (let k = 0; k < 20; k += 1) {
      swaps.push({
        txHash: `0x${minute.toString(16)}${k.toString(16).padStart(2, '0')}`, blockNumber: minute, logIndex: k, blockTime: minute * 60 + k, trader: k % 2 ? A : B,
        side: k % 2 ? 'buy' : 'sell', quote: 1, ours: false, priceAfter: 1 + (k % 3) / 100,
      });
    }
  }
  assert.equal(swaps.length, 202_820);
  const it = assessSteps(input({ swaps, coveredFrom: (M - CLOSE_MINUTES + 1) * 60 }));
  const passes = [];
  let longest = 0;
  for (;;) {
    const t0 = process.hrtime.bigint();
    const r = it.next();
    longest = Math.max(longest, Number(process.hrtime.bigint() - t0) / 1e6);
    if (r.done) {
      assert.equal(r.value.row.outcome, 'scored');
      break;
    }
    passes.push(r.value);
  }
  assert.deepEqual(passes, ['closes', 'p_out', 'baseline', 'flows', 'since_high']);
  assert.deepEqual(passes, [...PASSES]);
  assert.ok(longest < 1000, `the longest stretch between yields took ${longest} ms`);
  const tooMany = assess(input({ swaps: new Array(MAX_SWAPS + 1) }));
  assert.deepEqual([tooMany.row.outcome, tooMany.row.reason, tooMany.row.health, tooMany.row.verdict], ['unknown', 'too_many_swaps', null, 'none']);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleA.assess.test.js`

Expected: FAIL with `assess is not a function`.

- [ ] **Step 3: Write the implementation**

Replace in `src/engine/moduleA.js`, this:

```js
const { known } = require('./moduleBMetrics');
const { highOf, lowOf } = require('./moduleAMetrics');
const { EPS } = require('./moduleAScores');
```

with this:

```js
const { known, windowInputs, baselineOf, WINDOW_SEC } = require('./moduleBMetrics');
const {
  highOf, lowOf, sliceFrom, closesOf, maskBefore, ownLifts, pOutOf, flowOf, sellerSpread, greenFlowPerHour, rmsOf, sellsOf,
} = require('./moduleAMetrics');
const { EPS, SCORE_VERSION, healthScore, healthInputs, costFloor, plannedSizes, timeframeScore } = require('./moduleAScores');
```

Replace in `src/engine/moduleA.js`, this:

```js
module.exports = {
  STATES, ENDED, VERDICTS, TRIGGER_REASONS, BLOCKS, VETOES, END_REASONS, UNCHECKED, HIGH_WINDOW_MIN, restore, highRef, stepEpisode,
};
```

with this:

```js
// The per-minute row (Module A plan, Task 6; V2.0 9.6: "Every evaluation writes one decision
// record"). One evaluation of minute M, in five passes. Each pass is one linear walk over the swaps
// or the closes, and assessSteps yields after each, so the step (Task 8) hands the event loop back
// to the tick between them: the tick waits at most one pass. Above MAX_SWAPS no pass runs.
const STALE_MS = 30_000; // the data gate (V2.0 7.5): a read, or the head block, older than this
const CLOSE_MINUTES = 10080 + 61; // 7 days, and S1's close at t - 7 d up to 59 minutes before it
const MAX_SWAPS = 300_000; // about 30 swaps a minute for 7 days; the closes pass took 33 to 47 ms at this size
const PASSES = Object.freeze(['closes', 'p_out', 'baseline', 'flows', 'since_high']);
const OUTCOMES = Object.freeze(['scored', 'no_score', 'unknown']);
const REASONS = Object.freeze(['stale_read', 'swaps_behind', 'timeout', 'error', 'too_many_swaps']);
const NO_FLAGS = Object.freeze({ paused: false, antiSnipe: false, manipulated: false }); // unread with the gates failing

// The freshness and ingest gates (V2.0 7.5, 9.3): a reason, or null when they pass.
function gateOf({ nowMs, readAt, read, tapeComplete }) {
  if (!(known(readAt) && nowMs - readAt <= STALE_MS)) return 'stale_read';
  if (!(read && known(read.blockTime) && nowMs - read.blockTime * 1000 <= STALE_MS)) return 'stale_read';
  if (tapeComplete !== true) return 'swaps_behind';
  return null;
}

// A record, its keys always in this order. An ELIGIBLE verdict names what this build did not check.
function rowOf(f) {
  return {
    at: new Date(f.nowMs), minute: f.M, t: (f.M + 1) * 60, mode: f.mode ?? null, scoreVersion: SCORE_VERSION, outcome: f.outcome, reason: f.reason ?? null,
    ageSec: known(f.ageSec) ? f.ageSec : null, young: typeof f.young === 'boolean' ? f.young : null, mark: known(f.mark) ? f.mark : null,
    trigger: f.trigger ?? null, episode: f.episode ?? null, change: f.change ?? null, health: f.health ?? null, timeframe: f.timeframe ?? null,
    cost: f.cost ?? null, sizing: f.sizing ?? null, ownShare: known(f.ownShare) ? f.ownShare : null, blocks: f.blocks || [], vetoes: f.vetoes || [],
    verdict: f.verdict, unchecked: f.verdict === 'eligible' ? [...UNCHECKED] : [],
  };
}

// A minute with no score: a data gate failed (no_score), or the computation failed, ran out of time
// or had too many swaps (unknown). The state holds, but the 6 h and 120 min clocks run (V2.0 9.6).
function unscored({ M, nowMs, mode, outcome, reason, stored, coveredFrom, settings }) {
  const T = (M + 1) * 60;
  const ageSec = known(coveredFrom) ? T - coveredFrom : null;
  const r = stepEpisode({
    stored, T, M, closes: [], firstMinute: M, coverMinute: M + 1, gatesOk: false, scores: null, mid: null, ownShare: null, flags: NO_FLAGS, ageSec, settings,
  });
  return { row: rowOf({ M, nowMs, mode, outcome, reason, ageSec, young: r.young, mark: r.mark, episode: r.episode, change: r.change, verdict: r.verdict }), next: r.next };
}

// One closed minute M (V2.0 9.2-9.7), pass by pass: the closes (masked before coverage); t_H and
// p_out; the volume baseline; the last day's flows (I30, 6 h, 1 h, F); the flows since t_H. Then the
// sizes and the cost floor, both scores, our share of the sells since t_H, and the episode.
function* assessSteps(a) {
  const {
    M, nowMs, read, readAt, tapeComplete, probe, capitalQuote, removable, swaps, prevPrice, coveredFrom, flags, mode, stored, config, ourAddress, excluded, maxImpactBps,
  } = a;
  const s = config.moduleA;
  const T = (M + 1) * 60;
  const ageSec = known(coveredFrom) ? T - coveredFrom : null;
  const gate = gateOf({ nowMs, readAt, read, tapeComplete });
  if (gate) return unscored({ M, nowMs, mode, outcome: 'no_score', reason: gate, stored, coveredFrom, settings: s });
  if (Array.isArray(swaps) && swaps.length > MAX_SWAPS) return unscored({ M, nowMs, mode, outcome: 'unknown', reason: 'too_many_swaps', stored, coveredFrom, settings: s });
  const firstMinute = M - CLOSE_MINUTES + 1;
  const coverMinute = known(coveredFrom) ? Math.ceil(coveredFrom / 60) : M + 1;
  const raw = closesOf({ swaps, prevPrice, firstMinute, count: CLOSE_MINUTES });
  const closes = maskBefore(raw, firstMinute, coverMinute);
  yield 'closes';
  const ref = highRef({ episode: stored.episode, closes, firstMinute, coverMinute, M });
  const pOut = pOutOf({ closes, firstMinute, hMinute: ref ? ref.minute : null, lifts: ownLifts({ swaps, prevPrice, ourAddress }) });
  yield 'p_out';
  const baseline = baselineOf({ swaps, nowSec: T, coveredFrom, coveredTo: read.blockTime, launchSec: coveredFrom, ourAddress, excluded, settings: config.moduleB });
  yield 'baseline';
  const minSwapQuote = config.outsideSwapMinQuote;
  const day = sliceFrom(swaps, T - 86400);
  // I30 reads only the 30-minute window: its swaps, and the close of the minute before it as the
  // price it opens at, which is what windowInputs finds when it is given every swap.
  const before = raw[M - WINDOW_SEC / 60 - firstMinute];
  const wi = windowInputs({
    swaps: sliceFrom(day, T - WINDOW_SEC), points: known(before) ? [{ blockTime: T - WINDOW_SEC - 1, mid: before }] : [], nowSec: T, ourAddress, excluded,
    minSwapQuote, metricMinSwaps: config.moduleB.metricMinSwaps,
  });
  const flow6h = flowOf({ swaps: day, from: T - 21600, to: T, ourAddress, excluded, minSwapQuote });
  const flow1h = flowOf({ swaps: sliceFrom(day, T - 3600), from: T - 3600, to: T, ourAddress, excluded, minSwapQuote });
  const F = greenFlowPerHour({ swaps: day, closes, firstMinute, M, ourAddress, excluded });
  yield 'flows';
  const spreadFrom = ref ? (ref.minute + 1) * 60 : null;
  const sinceHigh = ref ? sliceFrom(swaps, spreadFrom) : null;
  const spread = ref ? sellerSpread(flowOf({ swaps: sinceHigh, from: spreadFrom, to: T, ourAddress, excluded, minSwapQuote }), T, config.moduleB.metricMinSwaps) : null;
  const sells = ref ? sellsOf({ swaps: sinceHigh, from: spreadFrom, to: T, ourAddress, excluded }) : null;
  yield 'since_high';
  const young = !(ageSec >= s.fullAgeDays * 86400);
  const sizing = plannedSizes({ capitalQuote, settings: s, minTradeQuote: Number(config.engine.minTradeQuote), severe: Boolean(stored.episode && stored.episode.severe) });
  const cost = costFloor({ totalFee: read.totalFee, blockNumber: read.blockNumber, probe, qPlan: sizing.qPlan, k: s.costFloorK, maxImpactBps });
  const health = healthScore(healthInputs({
    T, coveredFrom, W: sizing.W, F, exitSliceFlowPct: s.exitSliceFlowPct, removable, flow6h, flow1h, baseline, floorQuote: config.moduleB.baselineFloorQuote,
    i30: wi ? wi.i30 : null, sigma: rmsOf(closes.slice(-61)), spread, spreadFrom,
  }));
  const timeframe = timeframeScore({ pOut, firstMinute, M, hMinute: ref ? ref.minute : null, coverMinute, rtc: cost.rtc, k: s.costFloorK, young });
  const ownShare = sells && sells.all > 0 ? sells.own / sells.all : null;
  const r = stepEpisode({ stored, T, M, closes, firstMinute, coverMinute, gatesOk: true, scores: { health, timeframe }, mid: read.mid, ownShare, flags, ageSec, settings: s });
  return {
    row: rowOf({
      M, nowMs, mode, outcome: 'scored', ageSec, young: r.young, mark: r.mark, trigger: r.trigger, episode: r.episode, change: r.change, health, timeframe, cost, sizing,
      ownShare, blocks: r.blocks, vetoes: r.vetoes, verdict: r.verdict,
    }),
    next: r.next,
  };
}

// assessSteps run to its end at once (the pure tests; the step runs it pass by pass).
function assess(a) {
  const it = assessSteps(a);
  let r = it.next();
  while (!r.done) r = it.next();
  return r.value;
}

module.exports = {
  STATES, ENDED, VERDICTS, TRIGGER_REASONS, BLOCKS, VETOES, END_REASONS, UNCHECKED, HIGH_WINDOW_MIN, STALE_MS, CLOSE_MINUTES, MAX_SWAPS, PASSES, OUTCOMES, REASONS,
  restore, highRef, stepEpisode, gateOf, rowOf, unscored, assessSteps, assess,
};
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleA.assess.test.js src/engine/moduleA.test.js`

Expected: PASS, 7 + 13 tests.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 7 more tests than before this task.

```bash
git add src/engine/moduleA.js src/engine/moduleA.assess.test.js
git commit -F - <<'EOF'
feat(module-a): one row per closed minute, from pure inputs

- engine: assessSteps - five passes (closes, p_out, baseline, flows, since the high), a yield after each; then sizes, cost floor, both scores, own share, the episode step
- engine: rows with fixed keys; unscored keeps the clocks running for a gate, an error, a timeout or too many swaps

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 7: Storage — `module_scores`, the swap reads and the event type

**Files:**
- Create: `src/db/moduleA.js`
- Modify: `src/db/swaps.js` (its exports line), `src/db/index.js` (the end of `ensureIndexes`' list), `src/db/events.js` (`EVENT_TYPES`)
- Test: `src/db/moduleA.test.js`

**Interfaces:**
- Consumes:
  - `nextSeq(db, name)` from `src/db/counters`;
  - `plain`, `pageSize` and `cursorOf(before, what)` from `src/db/decisions`.
- Produces:
  - `insertScore(db, row)` → the stored row with its `id` (from 1) and without `_id`.
  - `scoresPage(db, { limit, before })` → a cursor's array, newest first. It throws `before: not a module A evaluation cursor` on a bad cursor.
  - `swapFlowsBetween(db, fromSec, untilSec)` → the swaps with `fromSec <= blockTime < untilSec`, in chain order. The fields are `txHash`, `blockNumber`, `logIndex`, `blockTime`, `trader`, `side`, `quote`, `ours` and `priceAfter`.
  - `priceBefore(db, sec)` → the `priceAfter` of the last swap before `sec`, or null.
  - `firstSwapTime(db)` → the oldest stored swap's `blockTime`, or null.
  - `EVENT_TYPES` gains `'module_a'`.
  - The `module_scores` indexes: `{ id: 1 }` unique and `{ minute: 1 }` unique.

- [ ] **Step 1: Write the failing test**

Create `src/db/moduleA.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { insertScore, scoresPage } = require('./moduleA');
const { insertSwaps, swapFlowsBetween, priceBefore, firstSwapTime } = require('./swaps');
const { emitEvent, eventsAfter, EVENT_TYPES } = require('./events');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

// Module A's storage (Module A plan, Task 7): one row a closed minute, its event, and the swap reads.
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });
const row = (minute, outcome = 'scored') => ({ at: new Date(minute * 60_000), minute, t: (minute + 1) * 60, outcome });

test('module_scores: ids from 1, newest first, a cursor, at most one row a minute', async () => {
  assert.deepEqual(await insertScore(db, row(10)), { id: 1, ...row(10) });
  assert.equal((await insertScore(db, row(11, 'no_score'))).id, 2);
  assert.deepEqual((await scoresPage(db, {})).map((r) => r.id), [2, 1]);
  assert.deepEqual((await scoresPage(db, { before: 2 })).map((r) => r.id), [1]);
  assert.deepEqual((await scoresPage(db, { limit: 1 })).map((r) => r.id), [2]);
  assert.ok(!('_id' in (await scoresPage(db, {}))[0]));
  await assert.rejects(insertScore(db, row(11)), (err) => err.code === 11000, 'a second row for minute 11');
  assert.throws(() => scoresPage(db, { before: 'x' }), /before: not a module A evaluation cursor/);
});

test('module_a is an event type, and its data is the row as stored', async () => {
  assert.ok(EVENT_TYPES.includes('module_a'));
  const saved = await insertScore(db, row(20));
  const seq = await emitEvent(db, 'module_a', saved);
  const [e] = await eventsAfter(db, seq - 1);
  assert.deepEqual([e.type, e.data], ['module_a', saved]);
});

test('the swap reads Module A needs: [from, until) in chain order with prices; the price before a second; the first swap', async () => {
  const sw = (blockNumber, logIndex, blockTime, priceAfter) => ({
    txHash: `0x${blockNumber.toString(16)}${logIndex}`, blockNumber, logIndex, blockTime, trader: '0x00000000000000000000000000000000000000a1', side: 'buy', quote: 1, ours: false, priceAfter,
    amountInRaw: '1',
  });
  assert.equal(await firstSwapTime(db), null);
  assert.equal(await priceBefore(db, 1000), null);
  await insertSwaps(db, [sw(12, 0, 160, 1.2), sw(10, 1, 100, 1.1), sw(10, 0, 100, 1.0), sw(13, 0, 220, 1.3)]);
  const got = await swapFlowsBetween(db, 100, 220);
  assert.deepEqual(got.map((s) => [s.blockNumber, s.logIndex, s.priceAfter]), [[10, 0, 1.0], [10, 1, 1.1], [12, 0, 1.2]]);
  assert.deepEqual(Object.keys(got[0]).sort(), ['blockNumber', 'blockTime', 'logIndex', 'ours', 'priceAfter', 'quote', 'side', 'trader', 'txHash']);
  assert.equal(await priceBefore(db, 160), 1.1, 'the later of two swaps in the same second');
  assert.equal(await priceBefore(db, 100), null);
  assert.equal(await firstSwapTime(db), 100);
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --import ./test/helpers/noNetwork.js src/db/moduleA.test.js`

Expected: FAIL with `Cannot find module './moduleA'`.

- [ ] **Step 3: Write the implementation**

Create `src/db/moduleA.js`:

```js
'use strict';
const { nextSeq } = require('./counters');
const { plain, pageSize, cursorOf } = require('./decisions');

// Module A's evaluations (Module A plan, Task 7; V2.0 9.6: "Every evaluation writes one decision
// record"): one row a closed chain minute, numbered from 1. A unique index on `minute` refuses a
// second row for a minute. Kept, like decisions (about 1,440 rows a day).
const COLLECTION = 'module_scores';
const NO_ID = { projection: { _id: 0 } };

// → the row as stored, with its id and without _id.
async function insertScore(db, row) {
  const doc = plain({ id: await nextSeq(db, COLLECTION), ...row });
  await db.collection(COLLECTION).insertOne(doc);
  const { _id, ...out } = doc;
  return out;
}

// Newest first; `before` is the id of the last row already shown.
function scoresPage(db, { limit = 50, before = null } = {}) {
  const b = cursorOf(before, 'module A evaluation');
  return db.collection(COLLECTION).find(b === null ? {} : { id: { $lt: b } }, NO_ID).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

module.exports = { insertScore, scoresPage, COLLECTION };
```

Replace in `src/db/swaps.js`, this:

```js
module.exports = { insertSwaps, fillSwapLiquidity, swapsSince, lastSwapUpTo, swapsBetween, swapsPage, lastSwapTimeOf, poolVolumeSince };
```

with this:

```js
// Module A (Module A plan, Task 7): the swaps with fromSec <= block time < untilSec, in chain order,
// with what its measurements read, the price after each one too.
async function swapFlowsBetween(db, fromSec, untilSec) {
  return db.collection('swaps').find(
    { blockTime: { $gte: fromSec, $lt: untilSec } },
    { projection: { _id: 0, txHash: 1, blockNumber: 1, logIndex: 1, blockTime: 1, trader: 1, side: 1, quote: 1, ours: 1, priceAfter: 1 } },
  ).sort({ blockNumber: 1, logIndex: 1 }).toArray();
}

// The pool's price before second `sec`: the priceAfter of the last stored swap before it (the latest
// block time, then the last in chain order within it), or null. Two reads on the blockTime index.
async function priceBefore(db, sec) {
  const at = await db.collection('swaps').find({ blockTime: { $lt: sec } }, { projection: { _id: 0, blockTime: 1 } }).sort({ blockTime: -1 }).limit(1).next();
  if (!at) return null;
  const last = await db.collection('swaps').find({ blockTime: at.blockTime }, NO_ID).sort({ blockNumber: -1, logIndex: -1 }).limit(1).next();
  return last && typeof last.priceAfter === 'number' && Number.isFinite(last.priceAfter) && last.priceAfter > 0 ? last.priceAfter : null;
}

// The block time of the oldest stored swap, or null.
async function firstSwapTime(db) {
  const first = await db.collection('swaps').find({}, { projection: { _id: 0, blockTime: 1 } }).sort({ blockTime: 1 }).limit(1).next();
  return first ? first.blockTime : null;
}

module.exports = {
  insertSwaps, fillSwapLiquidity, swapsSince, lastSwapUpTo, swapsBetween, swapsPage, lastSwapTimeOf, poolVolumeSince, swapFlowsBetween, priceBefore, firstSwapTime,
};
```

Replace in `src/db/index.js`, this:

```js
    c('corpus_swaps').createIndex({ blockTime: 1 }),
  ]);
```

with this:

```js
    c('corpus_swaps').createIndex({ blockTime: 1 }),
    // Module A's evaluations (Module A plan, Task 7): numbered, and one a minute.
    c('module_scores').createIndex({ id: 1 }, { unique: true }),
    c('module_scores').createIndex({ minute: 1 }, { unique: true }),
  ]);
```

Replace in `src/db/events.js`, this:

```js
const EVENT_TYPES = ['tick', 'decision', 'trade', 'intel', 'anomaly', 'funding', 'status', 'learning', 'support', 'burn_sent', 'burn_confirmed', 'burn_failed'];
```

with this:

```js
const EVENT_TYPES = ['tick', 'decision', 'trade', 'intel', 'anomaly', 'funding', 'status', 'learning', 'support', 'burn_sent', 'burn_confirmed', 'burn_failed', 'module_a'];
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/db/moduleA.test.js src/db/events.test.js src/db/swaps.test.js`

Expected: PASS. The events and swaps tests are unchanged.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 3 more tests than before this task.

```bash
git add src/db/moduleA.js src/db/moduleA.test.js src/db/swaps.js src/db/index.js src/db/events.js
git commit -F - <<'EOF'
feat(module-a): module_scores, the swap reads with prices, the module_a event type

- db: one row a minute (unique), paged newest first
- db: swaps in [from, until) with priceAfter; the price before a second; the first swap's time
- events: module_a

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 8: The step, a job once per closed minute, and the seed range in the read

**Files:**
- Create: `src/agent/moduleAStep.js`
- Modify: `src/market/pool.js` (`readPool`'s return), `test/helpers/pool.js` (the fake `poolView`'s seed fields, default 0)
- Test: `src/agent/moduleAStep.test.js`, `src/market/pool.test.js` (the whole-read test reads a seed range)

**Interfaces:**
- Consumes:
  - Task 6: `assessSteps`, `unscored`, `gateOf`, `restore`, `CLOSE_MINUTES`, `STALE_MS`.
  - Task 7: `insertScore`, `swapFlowsBetween`, `priceBefore`, `firstSwapTime`, the `module_a` event.
  - Task 2: `removableShare`.
  - Existing code:
    - `ownBackfill(db)` (`src/db/corpus`) → `{ token, from, until, cursor }` or null;
    - `patchState` and `activePauses` (`src/db/state`);
    - `emitEvent` (`src/db/events`);
    - `CHECKS.anti_snipe` (`src/risk/checks`);
    - `runtimeLimitsOf` (`src/risk/limits`) and `config.limits.maxImpactBps`.
- Produces:
  - `readPool(rpc, poolInfo)` also returns `seedLiquidity` (bigint), `seedTickLower` and `seedTickUpper` (numbers): the seed range `poolView` already returns at the read's block. Nothing else in the read changes.
  - `createModuleAStep({ db, config, log, now, tradingAddress, excluded, canWrite = () => true, budgetMs = 20000, recordBudgetMs = 20000, timers, yieldNow, monotonic })` → `{ maybeRun, settled, close }`.
    - `now()` is the agent's clock in ms. `canWrite()` is false once the agent has lost its lease.
    - `timers` is `{ setTimeout(fn, ms), clearTimeout(t) }` (default: the real ones, unref'd). `yieldNow()` hands the event loop back (default: one `setImmediate` turn). `monotonic()` is the job's elapsed-time clock in ms (default `performance.now`). Tests inject all three.
    - `maybeRun({ nowMs, m, state, mode, poolInfo })` is synchronous and never throws. It returns `{ job }`: the minute's promise, or null when nothing started. The promise always resolves.
    - `settled()` → a promise for the minute in flight, capped at `budgetMs + recordBudgetMs + 5000` ms (45 s by default).
    - `close()`: the step starts nothing more and writes nothing more.
  - `flagsOf(state, nowMs, m)` → `{ paused, antiSnipe, manipulated }` (exported for its test).
  - `state.moduleA` = `{ lastMinute, coveredFrom, episodeCount, episode, lastEnded, last: { id, t, outcome, reason, verdict, health, timeframe, mark, young } }`.
  - Log lines (enums and numbers only):
    - `module A: episode <id> <from> -> <to>[ (<reason>)]` (info);
    - `module A: minute <M> unknown (<reason>)` (warn): `timeout`, `error` or `too_many_swaps`;
    - `module A: minute <M> skipped (busy)` (warn): once for each minute that closed while a job held the slot;
    - `module A: minute <M> could not be recorded` (error);
    - `module A: minute <M> recording late (timeout)` (error).

How the job is bounded (the hard line "never stops or delays the trading tick"):
- One job at a time. Its slot stays busy until its computation and its record have both settled, even past a budget: a late job never overlaps the next one, and a minute that closes meanwhile is skipped and logged once.
- The computation's awaited reads race a `budgetMs` timer. `assessSteps` is driven pass by pass; after each pass the job awaits `yieldNow()`, so the tick waits at most one pass, then checks `monotonic()` against `budgetMs`. Over either, the minute is recorded as `unknown` (`timeout`) and the late computation stops at its next pass.
- The evaluation time (the gate's `nowMs`, and `row.at`) is `now()` at the kick plus the job's elapsed time, taken after the reads: a read that has aged past 30 s while the swaps were read gives `no_score` (`stale_read`).
- The record races its own `recordBudgetMs` timer. Over it, the job logs the late record and keeps the slot until it lands.
- A tick with no read starts nothing while the last read is at most `STALE_MS` old. After that, each tick starts the wall-clock minute (`floor(now() / 60000) − 1`) as `no_score` (`stale_read`), so the 6 h and 120 min clocks still end an episode while the reads are down.
- No RPC call: H2's seed range is in the tick's read (this task adds it to `readPool`).

- [ ] **Step 1: Write the failing tests**

Replace in `test/helpers/pool.js`, this:

```js
  cfg[ci('earlyBuyFeeUntil')] = BigInt(s.earlyBuyFeeUntil);
```

with this:

```js
  cfg[ci('earlyBuyFeeUntil')] = BigInt(s.earlyBuyFeeUntil);
  // The seed range (Module A plan, Task 8). Callers that build the view directly
  // (src/learn/cycle.test.js, test/helpers/launches.js) pass none: 0.
  cfg[ci('seedLiquidity')] = BigInt(s.seedLiquidity ?? 0);
  cfg[ci('seedTickLower')] = BigInt(s.seedTickLower ?? 0);
  cfg[ci('seedTickUpper')] = BigInt(s.seedTickUpper ?? 0);
```

Replace in `test/helpers/pool.js`, this:

```js
    earlyBuyFeeUntil: opts.earlyBuyFeeUntil ?? 0,
```

with this:

```js
    earlyBuyFeeUntil: opts.earlyBuyFeeUntil ?? 0,
    seedLiquidity: opts.seedLiquidity ?? 0n,
    seedTickLower: opts.seedTickLower ?? 0,
    seedTickUpper: opts.seedTickUpper ?? 0,
```

Replace in `test/helpers/pool.js`, this:

```js
//         earlyBuyFeeUntil, latest (block number), knownHook, balances ({ [token|quote]: { [owner]: bigint } }),
```

with this:

```js
//         earlyBuyFeeUntil, seedLiquidity, seedTickLower, seedTickUpper (0 unless set),
//         latest (block number), knownHook, balances ({ [token|quote]: { [owner]: bigint } }),
```

Replace in `src/market/pool.test.js`, this:

```js
  const w = poolWorld({ latest: BLOCK0 + 5, sqrtPriceX96: 2n * 2n ** 96n, tick: -1200, activeLiquidity: 123n, totalFee: 20_000, creatorFee: 15_000, buyFee: 40_000, earlyBuyFeeUntil: 1_800_000_300 });
```

with this:

```js
  const w = poolWorld({
    latest: BLOCK0 + 5, sqrtPriceX96: 2n * 2n ** 96n, tick: -1200, activeLiquidity: 123n, totalFee: 20_000, creatorFee: 15_000, buyFee: 40_000, earlyBuyFeeUntil: 1_800_000_300,
    seedLiquidity: 77n, seedTickLower: -1800, seedTickUpper: 600,
  });
```

Replace in `src/market/pool.test.js`, this:

```js
    mid: 0.25, // quote is currency0: 4 tokens per quote
```

with this:

```js
    seedLiquidity: 77n,
    seedTickLower: -1800,
    seedTickUpper: 600,
    mid: 0.25, // quote is currency0: 4 tokens per quote
```

Create `src/agent/moduleAStep.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createModuleAStep, flagsOf } = require('./moduleAStep');
const { getState, patchState } = require('../db/state');
const { insertSwaps } = require('../db/swaps');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');

// Module A's step (Module A plan, Task 8; hard lines: never delays the tick, fails to 'unknown'),
// on a real database. A tick at chain time `sec` carries a read of that second, taken then; the
// agent's clock reads `sec` at the kick. The read's seed range is in range: H2's o is 0.25.
const ENV = { A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
const T0 = 1_800_000_000; // a :00 minute start
const M0 = T0 / 60 - 1; // the minute that closed at T0
const US = '0x00000000000000000000000000000000000000d4';
const A = '0x00000000000000000000000000000000000000a1';
const CALM = Object.freeze({
  state: 'calm', source: 'rules', reasons: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: null,
});
const mAt = (sec, { complete = true, swaps = [], readAt = sec * 1000 } = {}) => ({
  read: {
    blockNumber: sec, blockTime: sec, mid: 0.001, totalFee: 30000, buyFee: 30000, earlyBuyFeeUntil: 0, tick: 5, activeLiquidity: 100n,
    seedLiquidity: 75n, seedTickLower: -100, seedTickUpper: 100,
  },
  readAt, tape: { points: [], swaps, complete }, val: { capitalQuote: 40 }, effective: CALM, probe: { depth: null, probeQuote: null, stale: true },
});
const swapAt = (sec, priceAfter) => ({ txHash: `0x${sec.toString(16)}`, blockNumber: sec, logIndex: 0, blockTime: sec, trader: A, side: 'buy', quote: 1, ours: false, priceAfter });

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// The test database seen through `wrap(name, collection)`: the step's own handle.
function viewOf(wrap) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') return (name, ...rest) => wrap(name, target.collection(name, ...rest));
      const v = target[prop];
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}
// A collection whose `method` waits for `held` before it runs.
const holding = (c, method, held) => new Proxy(c, {
  get: (t, p) => (p === method ? async (...args) => { await held; return t[method](...args); } : typeof t[p] === 'function' ? t[p].bind(t) : t[p]),
});
// Timers the test fires by hand: fire(ms) runs every pending timer set for `ms`.
function manualTimers() {
  const pending = new Map();
  let id = 0;
  return {
    setTimeout: (fn, ms) => { id += 1; pending.set(id, { fn, ms }); return id; },
    clearTimeout: (t) => { pending.delete(t); },
    has: (ms) => [...pending.values()].some((t) => t.ms === ms),
    fire: (ms) => { for (const [k, t] of [...pending]) if (t.ms === ms) { pending.delete(k); t.fn(); } },
  };
}
async function until(check) {
  for (let i = 0; i < 400; i += 1) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('until: the condition never held');
}
async function stepper({ env = ENV, dbh = db, poolInfo = null, ...opts } = {}) {
  const config = liveConfig(env);
  const log = quietLog();
  const clock = { ms: T0 * 1000 };
  const step = createModuleAStep({ db: dbh, config, log, now: () => clock.ms, tradingAddress: US, excluded: [], ...opts });
  const kick = async (sec, { noRead = false, ...mOpts } = {}) => {
    clock.ms = sec * 1000;
    return step.maybeRun({ nowMs: sec * 1000, m: noRead ? null : mAt(sec, mOpts), state: await getState(db, config), mode: 'paper', poolInfo });
  };
  const at = async (sec, mOpts = {}) => { const out = await kick(sec, mOpts); await step.settled(); return out; };
  return { config, log, step, kick, at };
}
const rows = () => db.collection('module_scores').find().sort({ id: 1 }).toArray();
const stored = async () => ((await db.collection('state').findOne({ _id: 'agent' })) || {}).moduleA;
const messages = (log) => log.lines.map((l) => [l.level, l.message]);

test('A_SCORES off: no job; nothing read, stored, sent or logged', async () => {
  const { at, log } = await stepper({ env: {} });
  assert.deepEqual(await at(T0), { job: null });
  assert.deepEqual([(await rows()).length, await stored(), await db.collection('events').countDocuments(), log.lines], [0, undefined, 0, []]);
});

test('one evaluation a closed chain minute: a second tick in the minute starts none; each row is stored, sent and summed up in state.moduleA; H2 from the read', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const { at, log } = await stepper();
  assert.ok((await at(T0)).job);
  assert.equal((await at(T0 + 5)).job, null);
  await at(T0 + 60);
  const got = await rows();
  assert.deepEqual(got.map((r) => [r.id, r.minute, r.outcome, r.verdict]), [[1, M0, 'scored', 'none'], [2, M0 + 1, 'scored', 'none']]);
  assert.equal(got[0].health.metrics.h2.value, 0.25, 'the seed is in range: a quarter of the active liquidity can leave');
  const events = await db.collection('events').find({ type: 'module_a' }).sort({ seq: 1 }).toArray();
  const { _id, ...second } = got[1];
  assert.deepEqual([events.length, events[1].data], [2, second]);
  const doc = await stored();
  assert.deepEqual(doc.last, { id: 2, t: T0 + 60, outcome: 'scored', reason: null, verdict: 'none', health: got[1].health.total, timeframe: got[1].timeframe.total, mark: 85, young: true });
  assert.deepEqual([doc.lastMinute, doc.coveredFrom, doc.episode, doc.episodeCount], [M0 + 1, T0 - 3590, null, 0]);
  assert.deepEqual(log.lines, []);
});

test('a first tick with no read starts nothing; a stale read or swaps behind give no_score, and no stored swap is read', async () => {
  const counted = { swaps: 0 };
  const dbh = viewOf((name, c) => { if (name === 'swaps') counted.swaps += 1; return c; });
  const { step, at, config } = await stepper({ dbh });
  assert.deepEqual(step.maybeRun({ nowMs: T0 * 1000, m: null, state: await getState(db, config), mode: 'paper', poolInfo: null }), { job: null });
  await at(T0, { readAt: T0 * 1000 - 31_000 });
  await at(T0 + 60, { complete: false });
  assert.deepEqual((await rows()).map((r) => [r.outcome, r.reason, r.health]), [['no_score', 'stale_read', null], ['no_score', 'swaps_behind', null]]);
  assert.equal(counted.swaps, 0);
});

test('bounded reads: the first minute reads the stored swaps once; later minutes read only the tape', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const counted = { swaps: 0 };
  const dbh = viewOf((name, c) => { if (name === 'swaps') counted.swaps += 1; return c; });
  const { at } = await stepper({ dbh });
  await at(T0);
  const seeded = counted.swaps;
  assert.ok(seeded > 0);
  await at(T0 + 60, { swaps: [swapAt(T0 + 30, 0.002)] });
  await at(T0 + 120, { swaps: [swapAt(T0 + 30, 0.002), swapAt(T0 + 90, 0.0015)] });
  assert.equal(counted.swaps, seeded, 'no stored swap read after the first minute');
  const got = await rows();
  assert.deepEqual(got.map((r) => r.trigger.close), [0.001, 0.002, 0.0015], 'each minute closes at the tape\'s last price');
  assert.deepEqual(got.map((r) => r.trigger.high), [0.001, 0.002, 0.002]);
});

test('the job yields after each of the five passes; passes that outrun the budget record the minute as unknown (timeout) (hard line)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const mono = { ms: 0 };
  let turns = 0;
  const counting = await stepper({ monotonic: () => mono.ms, yieldNow: async () => { turns += 1; await new Promise((r) => setImmediate(r)); } });
  await counting.at(T0);
  assert.deepEqual([turns, (await rows()).map((r) => r.outcome)], [5, ['scored']]);
  await clearDatabase(db);
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  turns = 0;
  const jumping = await stepper({ monotonic: () => mono.ms, yieldNow: async () => { turns += 1; mono.ms += 30_000; } });
  await jumping.at(T0);
  assert.deepEqual([turns, (await rows()).map((r) => [r.outcome, r.reason, r.health])], [1, [['unknown', 'timeout', null]]], '30 s after the first pass: over the 20 s budget');
  assert.deepEqual(messages(jumping.log), [['warn', `module A: minute ${M0} unknown (timeout)`]]);
});

test('the evaluation time is taken after the reads: swaps that take 31 s to read leave the read stale, no_score (V2.0 7.5)', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const mono = { ms: 0 };
  const dbh = viewOf((name, c) => { if (name === 'swaps') mono.ms += 31_000; return c; });
  const { at } = await stepper({ dbh, monotonic: () => mono.ms });
  await at(T0);
  const [r] = await rows();
  assert.deepEqual([r.outcome, r.reason, r.health], ['no_score', 'stale_read', null]);
  assert.ok(r.at.getTime() >= T0 * 1000 + 31_000, 'the row is stamped when it was evaluated');
});

test('an error records the minute as unknown (error) and logs it without the error\'s text', async () => {
  const dbh = viewOf((name, c) => (name === 'swaps' ? { find: () => { throw new Error('read failed at https://rpc.example/KEY123'); } } : c));
  const { at, log } = await stepper({ dbh });
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  await at(T0);
  const [r] = await rows();
  assert.deepEqual([r.outcome, r.reason, r.verdict, r.health, r.timeframe], ['unknown', 'error', 'none', null, null]);
  assert.deepEqual(messages(log), [['warn', `module A: minute ${M0} unknown (error)`]]);
  assert.ok(!JSON.stringify(log.lines).includes('KEY123'));
  assert.equal((await stored()).last.outcome, 'unknown');
});

test('a read over budget records the minute as unknown (timeout); the slot stays busy until the read settles, so the next minute is skipped and logged', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  let release;
  const held = new Promise((r) => { release = r; });
  const dbh = viewOf((name, c) => (name === 'corpus_launches' ? holding(c, 'findOne', held) : c));
  const timers = manualTimers();
  const { kick, step, log } = await stepper({ dbh, budgetMs: 50, timers });
  const first = await kick(T0);
  assert.ok(first.job);
  await until(() => timers.has(50));
  timers.fire(50);
  await until(async () => (await rows()).length === 1);
  assert.deepEqual(await kick(T0 + 60), { job: null }, 'busy: the late read has not settled');
  release();
  await first.job;
  await kick(T0 + 120);
  await step.settled();
  assert.deepEqual((await rows()).map((r) => [r.minute, r.outcome, r.reason]), [[M0, 'unknown', 'timeout'], [M0 + 2, 'scored', null]]);
  assert.deepEqual(messages(log), [['warn', `module A: minute ${M0} unknown (timeout)`], ['warn', `module A: minute ${M0 + 1} skipped (busy)`]]);
});

test('a record that fails is logged, nothing else is written, and the next minute runs', async () => {
  let inserts = 0;
  const dbh = viewOf((name, c) => (name === 'module_scores' ? { insertOne: async () => { inserts += 1; throw new Error('E11000 mongodb://user:SECRET@host'); } } : c));
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const { at, log } = await stepper({ dbh });
  await at(T0);
  assert.deepEqual(messages(log), [['error', `module A: minute ${M0} could not be recorded`]]);
  assert.deepEqual([await stored(), await db.collection('events').countDocuments({ type: 'module_a' })], [undefined, 0]);
  assert.ok((await at(T0 + 60)).job, 'the step is not stuck');
  assert.equal(inserts, 2);
  assert.ok(!JSON.stringify(log.lines).includes('SECRET'));
});

test('a record over its budget is logged as late; the slot stays busy until it lands, so no record overlaps it', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  let release;
  const held = new Promise((r) => { release = r; });
  const dbh = viewOf((name, c) => (name === 'module_scores' ? holding(c, 'insertOne', held) : c));
  const timers = manualTimers();
  const { kick, step, log } = await stepper({ dbh, recordBudgetMs: 70, timers });
  const first = await kick(T0);
  await until(() => timers.has(70));
  timers.fire(70);
  await until(() => log.lines.length === 1);
  assert.deepEqual(await kick(T0 + 60), { job: null }, 'busy: the record has not landed');
  release();
  await first.job;
  assert.equal((await stored()).lastMinute, M0, 'the late record lands');
  await kick(T0 + 120);
  await step.settled();
  assert.equal((await stored()).lastMinute, M0 + 2);
  assert.deepEqual((await rows()).map((r) => r.minute), [M0, M0 + 2]);
  assert.deepEqual(messages(log), [['error', `module A: minute ${M0} recording late (timeout)`], ['warn', `module A: minute ${M0 + 1} skipped (busy)`]]);
});

test('no read for over 30 s: each wall-clock minute is recorded as no_score, so a waiting episode still expires (V2.0 9.2, 9.6)', async () => {
  const triggerSec = T0 + 60 - 6 * 3600; // the minute M0 + 1 ends 6 h after it
  const episode = {
    id: 2, state: 'wait', triggerSec, triggerMinute: triggerSec / 60 - 1, high: 0.0015, highMinute: triggerSec / 60 - 30, low: 0.001, d: 0.33, dmax: 0.33,
    severe: false, severeSec: null, approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  const { config, kick, at } = await stepper({ env: { ...ENV, A_FLOOR_MISS_WAIT: 'true' } });
  await getState(db, config);
  await patchState(db, { moduleA: { lastMinute: M0 - 1, coveredFrom: T0 - 7 * 3600, episodeCount: 2, episode, lastEnded: null } });
  assert.deepEqual(await kick(T0, { noRead: true }), { job: null }, 'one tick with no read waits');
  assert.deepEqual(await kick(T0 + 30, { noRead: true }), { job: null }, 'the last read is 30 s old: still waiting');
  await at(T0 + 61, { noRead: true });
  const [r] = await rows();
  assert.deepEqual([r.minute, r.outcome, r.reason, r.verdict, r.change], [M0 + 1, 'no_score', 'stale_read', 'expired', { from: 'wait', to: 'expired', reason: 'window_over' }]);
  assert.deepEqual([(await stored()).episode, (await stored()).lastEnded.lowFinal], [null, false]);
});

test('with the lease lost it writes nothing; once closed it starts nothing', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  let lease = false;
  const { at, step, log } = await stepper({ canWrite: () => lease });
  assert.ok((await at(T0)).job);
  assert.deepEqual([(await rows()).length, await stored(), await db.collection('events').countDocuments({ type: 'module_a' })], [0, undefined, 0]);
  lease = true;
  step.close();
  assert.deepEqual(await at(T0 + 60), { job: null });
  assert.deepEqual([(await rows()).length, log.lines], [0, []]);
});

test('the flags: every pause but Claude\'s holds the episode, the kill too; only the rules\' manipulated vetoes (V2.0 9.6: AI never changes a state); the anti-snipe window blocks', () => {
  const NOW = T0 * 1000;
  const m = mAt(T0);
  const base = { pauses: {}, kill: null };
  assert.deepEqual(flagsOf(base, NOW, m), { paused: false, antiSnipe: false, manipulated: false });
  assert.equal(flagsOf({ ...base, pauses: { operator: { reason: 'op', until: null } } }, NOW, m).paused, true);
  assert.equal(flagsOf({ ...base, kill: { reason: 'kill' } }, NOW, m).paused, true);
  assert.equal(flagsOf({ ...base, pauses: { claude: { reason: 'ai', until: new Date(NOW + 60_000) } } }, NOW, m).paused, false, 'Claude\'s pause');
  assert.equal(flagsOf(base, NOW, { ...m, effective: { ...CALM, state: 'manipulated', source: 'rules' } }).manipulated, true);
  assert.equal(flagsOf(base, NOW, { ...m, effective: { ...CALM, state: 'manipulated', source: 'claude' } }).manipulated, false, 'Claude\'s view alone');
  assert.equal(flagsOf(base, NOW, { ...m, read: { ...m.read, earlyBuyFeeUntil: T0 + 60 } }).antiSnipe, true);
});

test('a restart: the stored minute is not evaluated twice; coverage and an open episode carry on', async () => {
  await insertSwaps(db, [swapAt(T0 - 3590, 0.001)]);
  const one = await stepper();
  await one.at(T0);
  const episode = {
    id: 4, state: 'wait', triggerSec: T0 - 600, triggerMinute: M0 - 10, high: 0.0015, highMinute: M0 - 30, low: 0.001, d: 0.33, dmax: 0.33, severe: false,
    severeSec: null, approved: false, eligibleSec: null, endedSec: null, endReason: null,
  };
  await patchState(db, { moduleA: { ...(await stored()), episode, episodeCount: 4 } });
  const two = await stepper();
  assert.equal((await two.at(T0 + 5)).job, null, 'minute M0 is already recorded');
  await two.at(T0 + 60);
  const last = (await rows()).at(-1);
  assert.deepEqual([last.minute, last.episode.id, (await stored()).coveredFrom], [M0 + 1, 4, T0 - 3590]);
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/moduleAStep.test.js src/market/pool.test.js`

Expected: FAIL. `moduleAStep.test.js` with `Cannot find module './moduleAStep'`; in `pool.test.js`, the whole-read test, because the read has no `seedLiquidity`.

- [ ] **Step 3: Write the implementation**

Replace in `src/market/pool.js`, this:

```js
    earlyBuyFeeUntil: Number(v.config.earlyBuyFeeUntil),
    mid: midFromSqrt(sqrtPriceX96, poolInfo),
```

with this:

```js
    earlyBuyFeeUntil: Number(v.config.earlyBuyFeeUntil),
    // The seed position's liquidity and range, as poolView returns them at this block: Module A's
    // H2 (V2.0 9.3) reads the share of active liquidity outside providers can pull from them.
    seedLiquidity: BigInt(v.config.seedLiquidity),
    seedTickLower: Number(v.config.seedTickLower),
    seedTickUpper: Number(v.config.seedTickUpper),
    mid: midFromSqrt(sqrtPriceX96, poolInfo),
```

Create `src/agent/moduleAStep.js`:

```js
'use strict';
const { swapFlowsBetween, priceBefore, firstSwapTime } = require('../db/swaps');
const { ownBackfill } = require('../db/corpus');
const { patchState, activePauses } = require('../db/state');
const { emitEvent } = require('../db/events');
const { insertScore } = require('../db/moduleA');
const { CHECKS } = require('../risk/checks');
const { runtimeLimitsOf } = require('../risk/limits');
const { known } = require('../engine/moduleBMetrics');
const { removableShare } = require('../engine/moduleAMetrics');
const { assessSteps, unscored, gateOf, restore, CLOSE_MINUTES, STALE_MS } = require('../engine/moduleA');

// Module A's step (Module A plan, Task 8; V2.0 9.2-9.7), watch-only. Its own interval: once per
// closed chain minute, the tick starts a job and never waits for it (hard line). One job at a time,
// and its slot stays busy until its computation and its record have both settled: a minute that
// closes meanwhile is skipped, logged once. The computation is five passes (assessSteps), and the
// job hands the event loop back after each, so the tick waits at most one pass; its reads and its
// passes have `budgetMs`, its record `recordBudgetMs`. It reads the stored swaps once (7 days),
// then extends them from each tick's tape, and makes no RPC call. It sends nothing, writes no
// decision and changes no state but state.moduleA. With A_SCORES off it does nothing.

const DAY_SEC = 86400; // the tape holds the last day of swaps (marketStep.js)
const SETTLE_SLACK_MS = 5000; // settled() waits the two budgets and this
const timeout = () => Object.assign(new Error('module A: over budget'), { code: 'module_a_timeout' });
const REAL_TIMERS = Object.freeze({
  setTimeout: (fn, ms) => {
    const t = setTimeout(fn, ms);
    if (t.unref) t.unref();
    return t;
  },
  clearTimeout: (t) => clearTimeout(t),
});
const nextTurn = () => new Promise((resolve) => { setImmediate(resolve); });

// A pause holds the episode (V2.0 9.2): any active pause but Claude's, the kill included. A
// manipulated market vetoes only when the rules say so: Claude's view alone never changes a state
// (V2.0 9.6, "AI never changes a state"). The rules' 'manipulated' always wins the merge, so its
// source is 'rules' (src/intel/merge.js). The anti-snipe fee blocks.
function flagsOf(state, nowMs, m) {
  return {
    paused: activePauses(state, nowMs).some((p) => p.by !== 'claude'),
    antiSnipe: !CHECKS.anti_snipe({ proposal: { action: 'buy' }, poolRead: m.read }).ok,
    manipulated: Boolean(m.effective && m.effective.state === 'manipulated' && m.effective.source === 'rules'),
  };
}

// H2's input (V2.0 9.3) from the tick's own read: the seed range poolView returned at its block.
function removableOf(read) {
  return removableShare({
    seedLiquidity: read.seedLiquidity, seedTickLower: read.seedTickLower, seedTickUpper: read.seedTickUpper, activeLiquidity: read.activeLiquidity, tick: read.tick,
  });
}

function createModuleAStep({
  db, config, log, now, tradingAddress, excluded: named, canWrite = () => true, budgetMs = 20_000, recordBudgetMs = 20_000,
  timers = REAL_TIMERS, yieldNow = nextTurn, monotonic = () => performance.now(),
}) {
  if (typeof now !== 'function') throw new TypeError('createModuleAStep: now is required (the agent\'s clock)');
  if (tradingAddress === undefined) throw new TypeError('createModuleAStep: tradingAddress is required (null with no trading wallet)');
  if (!Array.isArray(named)) throw new TypeError('createModuleAStep: excluded must list the wallets organic flow leaves out');
  // Organic flow never counts the owner's wallets or the fee wallet (hard line).
  const excluded = Object.freeze([...new Set([...config.excludedWallets, ...named])]);
  const s = config.moduleA;
  let loaded = false;
  let closed = false;
  let stored = restore(null); // { episodeCount, episode, lastEnded }
  let lastMinute = null;
  let lastReadMs = null; // now() at the last tick that had a read
  let coveredFrom = null;
  let job = null;
  let cache = null; // { swaps, prevPrice, fromSec, key: { blockNumber, logIndex }, toSec }
  const writable = () => !closed && canWrite();

  // `p` raced against a timer of `ms`: past it, onLate() runs and the race rejects with a timeout.
  // `p` itself runs on; the job waits for it before it frees the slot.
  function within(p, ms, onLate = () => {}) {
    let timer;
    const late = new Promise((_, reject) => {
      timer = timers.setTimeout(() => { onLate(); reject(timeout()); }, ms);
    });
    return Promise.race([p, late]).finally(() => timers.clearTimeout(timer));
  }

  // Where the stored swaps are whole from: the oldest stored swap, when the own token's backfill is
  // done or there is none for it (src/learn/corpus.js backfillOwn); else this read's next second.
  async function coverageStart(read, poolInfo) {
    const b = await ownBackfill(db);
    const mine = b && poolInfo && typeof b.token === 'string' && b.token === String(poolInfo.token || '').toLowerCase();
    const done = !mine || (known(Number(b.cursor)) && known(Number(b.until)) && Number(b.cursor) >= Number(b.until));
    const first = done ? await firstSwapTime(db) : null;
    return known(first) ? first : read.blockTime + 1;
  }

  const after = (x, k) => x.blockNumber > k.blockNumber || (x.blockNumber === k.blockNumber && x.logIndex > k.logIndex);
  const keyOf = (list, k) => (list.length ? { blockNumber: list[list.length - 1].blockNumber, logIndex: list[list.length - 1].logIndex } : k);

  // 7 days of swaps up to the read, in chain order, and the price before them. Read from the
  // database on the first minute and after a gap longer than the tape; else from the tape. One job
  // runs at a time, so only it writes the cache.
  async function swapsFor(read, tape, M) {
    const fromSec = (M - CLOSE_MINUTES + 1) * 60;
    let c = cache;
    if (!c || read.blockTime - c.toSec > DAY_SEC - 60) {
      const swaps = await swapFlowsBetween(db, fromSec, read.blockTime + 1);
      c = { swaps, prevPrice: await priceBefore(db, fromSec), fromSec, key: keyOf(swaps, { blockNumber: -1, logIndex: -1 }), toSec: read.blockTime };
    } else {
      const fresh = (Array.isArray(tape.swaps) ? tape.swaps : [])
        .filter((x) => x && Number.isInteger(x.blockNumber) && Number.isInteger(x.logIndex) && known(x.blockTime) && x.blockTime <= read.blockTime && after(x, c.key))
        .sort((x, y) => x.blockNumber - y.blockNumber || x.logIndex - y.logIndex);
      let prevPrice = c.prevPrice;
      const kept = [];
      for (const x of [...c.swaps, ...fresh]) {
        if (x.blockTime < fromSec) prevPrice = known(x.priceAfter) && x.priceAfter > 0 ? x.priceAfter : null;
        else kept.push(x);
      }
      c = { swaps: kept, prevPrice, fromSec, key: keyOf(fresh, c.key), toSec: read.blockTime };
    }
    cache = c;
    return c;
  }

  // The minute's computation. `clock()` is the evaluation time: the kick's now() plus the job's age,
  // taken after the reads (a read that aged past STALE_MS meanwhile is stale). Between passes it
  // yields, then stops when the job is over budget or has been timed out.
  async function compute(input, clock, overdue) {
    const { M, m, mode, state } = input;
    const read = m ? m.read : null;
    const readAt = m ? m.readAt : null;
    const tapeComplete = Boolean(m && m.tape && m.tape.complete === true);
    const early = gateOf({ nowMs: clock(), readAt, read, tapeComplete });
    if (early) return unscored({ M, nowMs: clock(), mode, outcome: 'no_score', reason: early, stored, coveredFrom, settings: s }); // no swap is read
    if (coveredFrom === null) coveredFrom = await coverageStart(read, input.poolInfo);
    const { swaps, prevPrice } = await swapsFor(read, m.tape, M);
    const limit = runtimeLimitsOf(state).maxImpactBps;
    const it = assessSteps({
      M, nowMs: clock(), read, readAt, tapeComplete, probe: m.probe, capitalQuote: m.val ? m.val.capitalQuote : null, removable: removableOf(read), swaps, prevPrice,
      coveredFrom, flags: flagsOf(state, input.nowMs, m), mode, stored, config, ourAddress: tradingAddress, excluded,
      maxImpactBps: known(limit) ? limit : config.limits.maxImpactBps,
    });
    let r = it.next();
    while (!r.done) {
      await yieldNow(); // the tick runs between passes (hard line: never delayed)
      if (overdue()) throw timeout();
      r = it.next();
    }
    return r.value;
  }

  async function record(row, next) {
    if (!writable()) return;
    const saved = await insertScore(db, row);
    if (next) stored = next;
    if (!writable()) return;
    await patchState(db, {
      moduleA: {
        lastMinute: row.minute, coveredFrom, episodeCount: stored.episodeCount, episode: stored.episode, lastEnded: stored.lastEnded,
        last: {
          id: saved.id, t: row.t, outcome: row.outcome, reason: row.reason, verdict: row.verdict, health: row.health ? row.health.total : null,
          timeframe: row.timeframe ? row.timeframe.total : null, mark: row.mark, young: row.young,
        },
      },
    });
    if (!writable()) return;
    await emitEvent(db, 'module_a', saved);
    if (row.change) log.info(`module A: episode ${row.episode.id} ${row.change.from || 'start'} -> ${row.change.to}${row.change.reason ? ` (${row.change.reason})` : ''}`);
  }

  async function run(input) {
    const started = monotonic();
    const clock = () => input.kickedAt + (monotonic() - started);
    let timedOut = false;
    const work = compute(input, clock, () => timedOut || monotonic() - started > budgetMs);
    let out;
    try {
      out = await within(work, budgetMs, () => { timedOut = true; });
    } catch (err) {
      timedOut = true; // a late computation stops at its next pass
      const reason = err && err.code === 'module_a_timeout' ? 'timeout' : 'error';
      out = unscored({ M: input.M, nowMs: clock(), mode: input.mode, outcome: 'unknown', reason, stored, coveredFrom, settings: s });
    }
    if (out.row.outcome === 'unknown') log.warn(`module A: minute ${input.M} unknown (${out.row.reason})`);
    const saving = record(out.row, out.next).catch(() => { log.error(`module A: minute ${input.M} could not be recorded`); });
    try {
      await within(saving, recordBudgetMs);
    } catch {
      log.error(`module A: minute ${input.M} recording late (timeout)`);
    }
    await Promise.allSettled([work, saving]); // the slot stays busy until both have settled
  }

  // Starts the evaluation of the minute that just closed, when it is new and the slot is free.
  // Never throws; never waits. A tick with no read starts the wall-clock minute once the last read
  // is over STALE_MS old: it is recorded as no_score, and the episode clocks run.
  function maybeRun({ nowMs, m, state, mode, poolInfo }) {
    if (!s.on || closed) return { job: null };
    try {
      const at = now();
      if (!loaded) {
        loaded = true;
        lastReadMs = at;
        const was = state && state.moduleA && typeof state.moduleA === 'object' ? state.moduleA : {};
        stored = restore(was);
        if (Number.isInteger(was.lastMinute)) lastMinute = was.lastMinute;
        if (known(was.coveredFrom)) coveredFrom = was.coveredFrom;
      }
      const hasRead = Boolean(m && m.read && known(m.read.blockTime));
      if (hasRead) lastReadMs = at;
      else if (at - lastReadMs <= STALE_MS) return { job: null };
      const M = hasRead ? Math.floor(m.read.blockTime / 60) - 1 : Math.floor(at / 60_000) - 1;
      if (lastMinute !== null && M <= lastMinute) return { job: null };
      lastMinute = M;
      if (job) {
        log.warn(`module A: minute ${M} skipped (busy)`);
        return { job: null };
      }
      const input = { M, nowMs, kickedAt: at, m: hasRead ? m : null, state, mode, poolInfo };
      job = Promise.resolve()
        .then(() => run(input))
        .catch(() => { log.error(`module A: minute ${M} could not be recorded`); })
        .finally(() => { job = null; });
      return { job };
    } catch {
      log.error('module A: the step failed');
      return { job: null };
    }
  }

  // The minute in flight, waited for at most both budgets and SETTLE_SLACK_MS: stop() releases the
  // lock after it.
  function settled() {
    if (!job) return Promise.resolve();
    let timer;
    const cap = new Promise((resolve) => { timer = timers.setTimeout(resolve, budgetMs + recordBudgetMs + SETTLE_SLACK_MS); });
    return Promise.race([job, cap]).finally(() => timers.clearTimeout(timer));
  }

  // The agent has stopped: nothing more starts, and nothing more is written.
  function close() {
    closed = true;
  }

  return { maybeRun, settled, close };
}

module.exports = { createModuleAStep, flagsOf };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/moduleAStep.test.js src/market/pool.test.js src/learn/cycle.test.js`

Expected: PASS, 14 tests in `moduleAStep.test.js`; `pool.test.js` passes with its count unchanged; `cycle.test.js`, which builds the fake `poolView` directly with no seed fields, passes unchanged (the helper defaults them to 0).

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 14 more tests than before this task. Nothing calls the step yet, and the three new read fields change no other test.

```bash
git add src/agent/moduleAStep.js src/agent/moduleAStep.test.js src/market/pool.js src/market/pool.test.js test/helpers/pool.js
git commit -F - <<'EOF'
feat(module-a): the per-minute job, one at a time, a pass at a time

- agent: coverage from the stored swaps; 7 days cached, then extended from the tape; no RPC call
- agent: five passes with a yield after each; the reads and passes under one budget, the record under another; the slot busy until both settle, a minute meanwhile skipped and logged
- agent: the evaluation time taken after the reads; a failure, a timeout or too many swaps records the minute as unknown, logged without error text
- agent: no read for over 30 s records the wall-clock minute as no_score, so the episode clocks run; nothing written without the lease or once closed
- agent: only the rules' manipulated vetoes; state.moduleA, a module_a event per row, a log line per episode change
- market: readPool returns the seed range poolView already gives (H2)

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 9: Wiring it into the tick, and the regression

**Files:**
- Modify: `src/agent/tick.js` (five anchors: the require, the construction, the end of `tick()`, `run()`'s `finally`, the returned object)
- Test: `src/agent/tick.moduleA.test.js`

**Interfaces:**
- Consumes: `createModuleAStep` and its `maybeRun`, `settled` and `close` (Task 8). The tick's `db`, `config`, `log`, `now`, `tradingAddress`, `excludedWallets`, `lockLost`, `stopping`, `nowMs`, `m`, `state`, `mode` and `poolInfo`.
- Produces: the agent gains `moduleASettled()`, which waits for the minute in flight. Tests use it, and `run()` uses it before releasing the lock. Nothing else in the agent changes.

The kick is the last line of `tick()`, after `lastTickAt` and the lease check, and only while the agent is not stopping. The job runs beside the next ticks: its awaited reads interleave with the tick's, and its passes run one at a time between the tick's awaits, so a tick waits at most one pass (about 30 ms at 200,000 swaps, Task 6). Module A makes no RPC call, so the tick's RPC calls are the same with it on. `run()` waits for the job before it releases the lock, at most `budgetMs + recordBudgetMs + 5 s` (45 s by default; PM2's `kill_timeout` for `elymm-agent` is 200 s), unless the lease is already lost. It then closes the step, so a stopped agent writes nothing after it lets go. The step's `canWrite` is `!lockLost`, so a job never writes after the lease is lost.

- [ ] **Step 1: Write the failing test**

Create `src/agent/tick.moduleA.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { traderA, traderB, agentFor, lock, setupDb, startOnce } = require('../../test/helpers/agentHarness');
const { clearDatabase } = require('../../test/helpers/mongo');
const { acquireLock } = require('../db/lock');

// Module A in the tick, end to end on the fake chain, on paper (Module A plan, Task 9; hard lines).
// The scenario is Module B's (src/agent/tick.moduleB.test.js): the candle strategy with the modes on,
// LOW buying at half size, a minute a tick from 12:00, a dip at 12:37:10 bought once its candle
// closes, then `after` ticks a minute apart. Every run with A_SCORES on is compared with the same
// ticks with it off.
let db;
setupDb((d) => { db = d; });

const CANDLE = { STRATEGY_MODE: 'candle', CANDLE_DELAY_MAX_SEC: '0', CANDLE_SIZE_JITTER_PCT: '0', DEPTH_EVERY_TICKS: '1' };
const MODES_LOW50 = { ...CANDLE, B_MODES: 'true', CANDLE_MIN_FLOW_QUOTE: '0.5', B_LOW_SHARE_SCALE_PCT: '50' };
const A_ON = { A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
// The 1% dip opens an episode: no minimum age, a 0.5% trigger, and its floor miss waits.
const A_EPISODE = { ...A_ON, A_MIN_AGE_H: '0', A_TRIGGER_MIN_PCT: '0.5', A_FLOOR_MISS_WAIT: 'true' };

// Ticks `stride` seconds apart until `sec` have passed. With `settle`, each tick waits for Module A's
// minute before the clock moves; without it, the minute runs beside the next ticks, as it does live.
async function run(a, sec, stride, settle) {
  for (let t = 0; t < sec; t += stride) {
    await a.agent.tick();
    if (settle) await a.agent.moduleASettled();
    a.clock.advance(stride * 1000);
  }
}
async function dipAt1237(env, { agentDb = null, settle = true, after = 0 } = {}) {
  const a = await agentFor({ env, ...(agentDb ? { agentDb } : {}) });
  await lock(a);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 20 });
  await run(a, 37 * 60, 60, settle);
  await run(a, 10, 5, settle);
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(0.00099);
  await run(a, 55, 5, settle);
  await run(a, after * 60, 60, settle);
  return a;
}
// What the agent did, Module A's own records left out: every decision, trade and portfolio row, the
// whole state document but state.moduleA, each event's type, the RPC methods it called, its sends.
async function outcome(a) {
  const strip = (rows, ...drop) => rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== '_id' && !drop.includes(k))));
  const { _id, moduleA, ...state } = (await db.collection('state').findOne({ _id: 'agent' })) || {};
  return {
    decisions: strip(await db.collection('decisions').find().sort({ id: 1 }).toArray()),
    trades: strip(await db.collection('trades').find().sort({ id: 1 }).toArray()),
    portfolio: strip(await db.collection('portfolio').find().sort({ _id: 1 }).toArray(), 'updatedAt'),
    state,
    events: (await db.collection('events').find().sort({ seq: 1 }).toArray()).map((e) => e.type).filter((t) => t !== 'module_a'),
    rpc: a.world.rpc.calls.map((c) => c.method),
    sends: a.sends.length,
  };
}
// The off run of a scenario, once per file; the database is cleared after it.
const offRuns = new Map();
async function offOutcome(env, after = 0) {
  const key = JSON.stringify({ env, after });
  if (!offRuns.has(key)) {
    const off = await dipAt1237(env, { after });
    assert.equal(((await db.collection('state').findOne({ _id: 'agent' })) || {}).moduleA, undefined);
    assert.equal(await db.collection('module_scores').countDocuments(), 0);
    offRuns.set(key, await outcome(off));
  }
  await clearDatabase(db);
  return offRuns.get(key);
}
// The test database with module_scores' insertOne replaced: the agent's own handle.
function withInsert(insertOne) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop !== 'collection') { const v = target[prop]; return typeof v === 'function' ? v.bind(target) : v; }
      return (name, ...rest) => {
        const c = target.collection(name, ...rest);
        if (name !== 'module_scores') return c;
        return new Proxy(c, { get: (t, p) => (p === 'insertOne' ? insertOne : typeof t[p] === 'function' ? t[p].bind(t) : t[p]) });
      };
    },
  });
}
const moduleALines = (a) => a.log.lines.filter((l) => l.message.startsWith('module A'));
const scoreRows = () => db.collection('module_scores').find().sort({ id: 1 }).toArray();

test('A_SCORES off and on, each minute run beside the next ticks: the same decisions, trades, portfolio, state, events, RPC calls and sends (hard line)', async () => {
  for (const env of [CANDLE, MODES_LOW50]) {
    const before = await offOutcome(env);
    const on = await dipAt1237({ ...env, ...A_ON }, { settle: false });
    await on.agent.moduleASettled();
    assert.deepEqual(await outcome(on), before, JSON.stringify(env));
    const rows = await scoreRows();
    assert.ok(rows.length >= 20, `${rows.length} rows of 39 minutes: a minute still busy is skipped`);
    for (let k = 1; k < rows.length; k += 1) assert.ok(rows[k].minute > rows[k - 1].minute);
    for (const r of rows) {
      assert.deepEqual([r.outcome, r.verdict, r.young], ['scored', 'none', true]);
      assert.ok(r.trigger.reasons.includes('too_young'));
      assert.equal(r.health.metrics.h2.value, 1, 'the fake pool\'s seed is out of range: all its liquidity is removable');
    }
    assert.equal((await db.collection('state').findOne({ _id: 'agent' })).moduleA.lastMinute, rows.at(-1).minute);
    assert.equal(await db.collection('events').countDocuments({ type: 'module_a' }), rows.length);
    for (const l of moduleALines(on)) assert.match(l.message, /^module A: minute \d+ skipped \(busy\)$/);
    await clearDatabase(db);
  }
  assert.equal((await offOutcome(MODES_LOW50)).trades.length, 1, 'Module B\'s scenario: one trade');
});

test('an episode opened and waiting changes nothing the agent does, whether each minute settles before the next tick or runs beside it (V2.0 9.2, 9.6; hard line)', async () => {
  const before = await offOutcome(MODES_LOW50, 3);
  for (const settle of [true, false]) {
    const on = await dipAt1237({ ...MODES_LOW50, ...A_EPISODE }, { settle, after: 3 });
    await on.agent.moduleASettled();
    assert.deepEqual(await outcome(on), before, `settle ${settle}`);
    if (settle) {
      const open = (await scoreRows()).filter((r) => r.episode !== null);
      assert.ok(open.length >= 2, `${open.length} rows with the episode`);
      assert.deepEqual(open.map((r) => r.verdict), open.map(() => 'wait'));
      assert.deepEqual(open[0].change, { from: 'candidate', to: 'wait', reason: null });
      assert.equal((await db.collection('state').findOne({ _id: 'agent' })).moduleA.episode.state, 'wait');
    }
    await clearDatabase(db);
  }
});

test('a Module A record that fails changes nothing the agent does: a log line each minute, no error text', async () => {
  const before = await offOutcome(MODES_LOW50);
  let inserts = 0;
  const a = await dipAt1237({ ...MODES_LOW50, ...A_ON }, { agentDb: withInsert(async () => { inserts += 1; throw new Error('E11000 at mongodb://user:SECRET@host'); }) });
  assert.deepEqual(await outcome(a), before);
  assert.ok(inserts >= 30, `${inserts} inserts`);
  const lines = moduleALines(a);
  assert.equal(lines.length, inserts);
  for (const l of lines) assert.match(l.message, /^module A: minute \d+ could not be recorded$/);
  assert.ok(!JSON.stringify(a.log.lines).includes('SECRET'));
  assert.equal(((await db.collection('state').findOne({ _id: 'agent' })) || {}).moduleA, undefined);
});

test('a Module A record that never lands delays no tick: the agent does the same, and every later minute is skipped and logged while the first holds the slot', async () => {
  const before = await offOutcome(MODES_LOW50);
  let inserts = 0;
  const a = await dipAt1237({ ...MODES_LOW50, ...A_ON }, { agentDb: withInsert(() => { inserts += 1; return new Promise(() => {}); }), settle: false });
  assert.deepEqual(await outcome(a), before);
  assert.equal(inserts, 1, 'the first minute hangs; no later one starts');
  assert.equal(await db.collection('module_scores').countDocuments(), 0);
  const lines = moduleALines(a);
  assert.ok(lines.length >= 30, `${lines.length} lines`);
  for (const l of lines) assert.match(l.message, /^module A: minute \d+ skipped \(busy\)$/);
});

test('start() and stop(): the run waits for the minute in flight, records it, then releases the lock', async () => {
  const a = await startOnce({ env: { ...CANDLE, ...A_ON } });
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 20 });
  await a.agent.start();
  assert.equal(await db.collection('module_scores').countDocuments(), 1);
  assert.equal(await acquireLock(db, 'someone-else', 60_000, { nowMs: a.clock.now() }), true, 'the lock is free');
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/tick.moduleA.test.js`

Expected: FAIL with `a.agent.moduleASettled is not a function`.

- [ ] **Step 3: Write the implementation**

Replace in `src/agent/tick.js`, this:

```js
const { createModuleBStep } = require('./moduleBStep');
```

with this:

```js
const { createModuleBStep } = require('./moduleBStep');
const { createModuleAStep } = require('./moduleAStep');
```

Replace in `src/agent/tick.js`, this:

```js
  const moduleBStep = createModuleBStep({ db, config, log, tradingAddress, excluded: excludedWallets });
```

with this:

```js
  const moduleBStep = createModuleBStep({ db, config, log, tradingAddress, excluded: excludedWallets });
  // Module A's scores, watch-only (moduleAStep.js; V2.0 9.2-9.7): a job once per closed chain minute
  // that the tick starts last and never waits for. It sends nothing, makes no RPC call and changes
  // no decision; without the lease it writes nothing. With A_SCORES off it does nothing.
  const moduleAStep = createModuleAStep({ db, config, log, now, tradingAddress, excluded: excludedWallets, canWrite: () => !lockLost });
```

Replace in `src/agent/tick.js`, this:

```js
    await lockOrStop();
    log.debug(`tick ${ticks} ${mode}${m ? ` mid ${m.read.mid}` : ' (no read)'}`);
  }
```

with this:

```js
    await lockOrStop();
    log.debug(`tick ${ticks} ${mode}${m ? ` mid ${m.read.mid}` : ' (no read)'}`);
    // 14. Module A (V2.0 9.2-9.7): starts the closed minute's evaluation and returns at once; its
    // work runs beside the next ticks. It never throws. Not once the agent is stopping.
    if (!stopping) moduleAStep.maybeRun({ nowMs, m, state, mode, poolInfo });
  }
```

Replace in `src/agent/tick.js`, this:

```js
    } finally {
      if (!lockLost) await releaseLock(db, owner).catch(() => {});
    }
  }
```

with this:

```js
    } finally {
      if (!lockLost) await moduleAStep.settled(); // the minute in flight, at most its budgets more
      moduleAStep.close(); // nothing more starts or is written
      if (!lockLost) await releaseLock(db, owner).catch(() => {});
    }
  }
```

Replace in `src/agent/tick.js`, this:

```js
  return { owner, start, stop, tick, strategyView };
```

with this:

```js
  return { owner, start, stop, tick, strategyView, moduleASettled: moduleAStep.settled };
```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/tick.moduleA.test.js src/agent/tick.moduleB.test.js src/agent/tick.candle.test.js`

Expected: PASS. The Module B and candle files are unchanged and pass.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 5 more tests than before this task. Every other test passes unchanged, because A_SCORES is off in all of them.

```bash
git add src/agent/tick.js src/agent/tick.moduleA.test.js
git commit -F - <<'EOF'
feat(module-a): the tick starts Module A's minute last and never waits for it

- tick: the step built beside Module B's, writing only with the lease; kicked after lastTickAt unless stopping; run() waits for the minute in flight, closes the step, then releases the lock
- test: A_SCORES on gives the same decisions, trades, portfolio, state, events, RPC calls and sends as off, with the minutes run beside the ticks, with an episode open and waiting, and with a failing or hung record

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 10: The API — the status field, the route, the event and the docs

**Files:**
- Modify: `src/api/serialize.js` (its requires; the Module A views after `decisionModuleB`; `statusView`; `eventView`; the exports)
- Modify: `src/api/public.js` (a require, the serialize destructure, the route)
- Modify: `docs/API.md` (the cursor table, the status example and its bullets, the route section, the stream table, the stream examples)
- Test: `src/api/moduleA.test.js`

**Interfaces:**
- Consumes:
  - Task 5 and Task 6: `STATES`, `END_REASONS`, `VERDICTS`, `TRIGGER_REASONS`, `BLOCKS`, `VETOES`, `UNCHECKED`, `OUTCOMES`, `REASONS` (`src/engine/moduleA`), and `rowOf` (the test only).
  - Tasks 3 and 4: `WHY`, `HEALTH`, `SEGMENTS` (`src/engine/moduleAScores`), and `healthScore` (the test only).
  - Task 7: `insertScore`, `scoresPage` (`src/db/moduleA`).
  - Task 8: `state.moduleA` = `{ lastMinute, coveredFrom, episodeCount, episode, lastEnded, last: { id, t, outcome, reason, verdict, health, timeframe, mark, young } }`, with `lastEnded` = `{ id, endedSec, endMinute, low, triggerMinute, lowFinal }` (Task 5) or null. The status shows `last` and `episode` only. The `module_a` event's data is the row as stored.
  - Task 3: a row's `cost` is `costFloor`'s `{ f, block, qPlan, iBuy, iBuySource, rtc, k, floor }`, `iBuySource` being `'probe'`, `'cap'` or null.
  - Existing code in `serialize.js`: `num`, `isoOf`, `secIso`, `plainObject`. In `public.js`: `get`, `wrap`, `pageArgs`, `page`.
- Produces:
  - `moduleAView(config, stored)`. Its keys are, in this order: `on, id, minute, outcome, reason, verdict, health, timeframe, mark, young, episode`.
  - `moduleAEvaluationView(row)`. Its keys are, in this order: `id, at, minute, mode, scoreVersion, outcome, reason, ageH, young, mark, trigger, episode, change, health, timeframe, cost, sizing, ownShare, blocks, vetoes, verdict, unchecked`.
  - `GET /api/status` → `moduleA`, and the same in the `status` event.
  - `GET /api/module-a/evaluations?limit=&before=` → `{ items, next }`, newest first, with the cursor `id`.
  - The `module_a` event's `data` is one item of that route.

Every time is ISO 8601. A chain minute j shows as the end of that minute, `(j + 1) × 60`, when its close is taken. Like Module B's view, this one shows only enum values it knows, finite numbers and times. Anything else is `null`, and an unknown list entry is left out.

- [ ] **Step 1: Write the failing test**

Create `src/api/moduleA.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');
const { eventView, statusView, moduleAEvaluationView } = require('./serialize');
const { patchState } = require('../db/state');
const { insertScore } = require('../db/moduleA');
const { rowOf } = require('../engine/moduleA');
const { healthScore } = require('../engine/moduleAScores');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

// Module A in GET /api/status, the status event, GET /api/module-a/evaluations and the module_a
// event (Module A plan, Task 10; V2.0 9.2-9.7). Watch-only: these are views, nothing more.
const FENCE = '`'.repeat(3);
const ON_ENV = { A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' };
const OFF = { on: false, id: null, minute: null, outcome: null, reason: null, verdict: null, health: null, timeframe: null, mark: null, young: null, episode: null };
const EMPTY_ON = { ...OFF, on: true };
const KEYS = [
  'id', 'at', 'minute', 'mode', 'scoreVersion', 'outcome', 'reason', 'ageH', 'young', 'mark', 'trigger', 'episode', 'change', 'health', 'timeframe', 'cost', 'sizing',
  'ownShare', 'blocks', 'vetoes', 'verdict', 'unchecked',
];
const EMPTY_ROW = Object.fromEntries(KEYS.map((k) => [k, ['blocks', 'vetoes', 'unchecked'].includes(k) ? [] : null]));
// Every key path of an object, the contents of arrays left out: the shape the docs must show.
const keysDeep = (x, at = '') => (x !== null && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).flatMap((k) => [`${at}${k}`, ...keysDeep(x[k], `${at}${k}.`)]) : []);

// Minute M is 11:59, scored at 12:00. The high was at 07:00; episode 2 ended with its low at 0.0008.
// At 11:59 the close of 0.00072 is 10% under that low, so re-entry opens episode 3, which waits:
// that close is a new low inside S6.
const M = Date.parse('2026-12-01T11:59:00Z') / 60_000;
const HIGH = { high: 0.0012, highMinute: M - 300 };
const TRIGGER = { ...HIGH, close: 0.00072, d: 0.4, dmax: 0.4, opened: true, reasons: [] };
const TRIGGER_VIEW = { high: 0.0012, highAt: '2026-12-01T07:00:00.000Z', close: 0.00072, d: 0.4, dmax: 0.4, opened: true, reasons: [] };
const TRIGGER1 = { ...HIGH, close: 0.00081, d: 0.325, dmax: 0.3333, opened: false, reasons: ['reentry_blocked'] };
const EPISODE = {
  id: 3, state: 'wait', triggerSec: (M + 1) * 60, triggerMinute: M, ...HIGH, low: 0.00072, d: 0.4, dmax: 0.4, severe: false, severeSec: null, approved: false,
  eligibleSec: null, endedSec: null, endReason: null,
};
const EPISODE_VIEW = {
  id: 3, state: 'wait', triggerAt: '2026-12-01T12:00:00.000Z', high: 0.0012, highAt: '2026-12-01T07:00:00.000Z', low: 0.00072, d: 0.4, dmax: 0.4, severe: false,
  severeAt: null, eligibleAt: null, endedAt: null, endReason: null,
};
const HEALTH = healthScore({
  h1: { value: 5.5 }, h2: { value: 0.2 }, h3: { value: 1.2 }, h4: { value: 16 }, h5: { value: 0.1 }, h6: { value: 0.4 }, h7: { value: 0.012 }, h8: { value: 0.25, silentMin: 75 },
});
const seg = (points, weight, low, ref, value, more = {}) => ({ points, weight, reason: points ? null : 'band', short: false, dropped: false, held: null, low, ref, value, ...more });
const TIMEFRAME = {
  total: 80, young: false, s5Held: true, s6Held: false,
  segments: {
    s1: seg(10, 10, 0.00094, 0.00101, -0.0495), s2: seg(20, 20, 0.00097, 0.00094, 0.00097), s3: seg(10, 20, 0.0008, null, 0.00085),
    s4: seg(25, 25, 0.00082, 0.0008, 0.00082), s5: seg(15, 15, 0.00081, 0.0008, 0.00081, { held: true }), s6: seg(0, 10, 0.00072, 0.0008, 0.00072, { held: false }),
  },
};
const COST = { f: 0.003, block: 4_100_000, qPlan: 2.5, iBuy: 0.004, iBuySource: 'probe', rtc: 0.01, k: 1, floor: 0.01 };
const SIZING = { capitalQuote: 100, ceiling: 10, position: 10, n1: 2.5, n2: 2.5, W: 5, qPlan: 2.5 };
const SCORED = { mode: 'paper', outcome: 'scored', young: false, mark: 80, health: HEALTH, timeframe: TIMEFRAME, cost: COST, sizing: SIZING, ownShare: 0.04, vetoes: [] };
const ROW1 = rowOf({ ...SCORED, M: M - 1, nowMs: NOW - 59_600, ageSec: 9 * 86400 - 60, trigger: TRIGGER1, episode: null, change: null, blocks: [], verdict: 'none' });
const ROW = rowOf({
  ...SCORED, M, nowMs: NOW + 400, ageSec: 9 * 86400, trigger: TRIGGER, episode: EPISODE, change: { from: 'candidate', to: 'wait', reason: null }, blocks: ['s6_failed'], verdict: 'wait',
});
const VIEW = {
  id: 2, at: '2026-12-01T12:00:00.400Z', minute: '2026-12-01T12:00:00.000Z', mode: 'paper', scoreVersion: 'a1.0', outcome: 'scored', reason: null, ageH: 216, young: false,
  mark: 80, trigger: TRIGGER_VIEW, episode: EPISODE_VIEW, change: { from: 'candidate', to: 'wait', reason: null }, health: HEALTH, timeframe: TIMEFRAME, cost: COST,
  sizing: SIZING, ownShare: 0.04, blocks: ['s6_failed'], vetoes: [], verdict: 'wait', unchecked: [],
};
const VIEW1 = {
  ...VIEW, id: 1, at: '2026-12-01T11:59:00.400Z', minute: '2026-12-01T11:59:00.000Z', ageH: (9 * 86400 - 60) / 3600,
  trigger: { ...TRIGGER_VIEW, close: 0.00081, d: 0.325, dmax: 0.3333, opened: false, reasons: ['reentry_blocked'] }, episode: null, change: null, blocks: [], verdict: 'none',
};
// What the agent stores after minute M (state.moduleA, Task 8), and what the status shows of it.
const STORED = {
  lastMinute: M, coveredFrom: (M - 12959) * 60, episodeCount: 3, episode: EPISODE, lastEnded: { id: 2, endedSec: (M - 89) * 60, endMinute: M - 90, low: 0.0008, triggerMinute: M - 200, lowFinal: true },
  last: { id: 2, t: (M + 1) * 60, outcome: 'scored', reason: null, verdict: 'wait', health: 91, timeframe: 80, mark: 80, young: false },
};
const STATUS = {
  on: true, id: 2, minute: '2026-12-01T12:00:00.000Z', outcome: 'scored', reason: null, verdict: 'wait', health: 91, timeframe: 80, mark: 80, young: false, episode: EPISODE_VIEW,
};

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn) {
  const config = liveConfig(env);
  await clearDatabase(db);
  await seedApi(db, config);
  const server = await listen(createApp({ db, config, now: () => NOW }));
  try { return await fn({ base: server.base, config }); } finally { await server.close(); }
}

test('statusView: off shows on false and every other field null, whatever the state holds; on, the last minute and the open episode; a value it does not know shows as null', () => {
  const off = liveConfig();
  assert.deepEqual(statusView({ config: off, state: null, nowMs: NOW }).moduleA, OFF);
  assert.deepEqual(statusView({ config: off, state: { moduleA: STORED }, nowMs: NOW }).moduleA, OFF);
  const on = liveConfig(ON_ENV);
  assert.deepEqual(statusView({ config: on, state: { moduleA: STORED }, nowMs: NOW }).moduleA, STATUS);
  for (const moduleA of [undefined, 'scored', [STORED]]) assert.deepEqual(statusView({ config: on, state: { moduleA }, nowMs: NOW }).moduleA, EMPTY_ON);
  assert.deepEqual(statusView({ config: on, state: null, nowMs: NOW }).moduleA, EMPTY_ON);
  const odd = {
    ...STORED,
    episode: { ...EPISODE, state: 'open', highMinute: 'x', d: NaN, endReason: 'boom', note: 'KEY123' },
    last: { ...STORED.last, t: 1e20, outcome: 'great', reason: 'mongodb://user:KEY123@host', verdict: 'buy', health: '91', young: 'no' },
  };
  const v = statusView({ config: on, state: { moduleA: odd }, nowMs: NOW }).moduleA;
  assert.deepEqual(v, { ...EMPTY_ON, id: 2, timeframe: 80, mark: 80, episode: { ...EPISODE_VIEW, state: null, highAt: null, d: null } });
  assert.ok(!JSON.stringify(v).includes('KEY123'));
  assert.equal(statusView({ config: on, state: { moduleA: { ...STORED, episode: { ...EPISODE, id: 0 } } }, nowMs: NOW }).moduleA.episode, null, 'not an episode');
});

test('GET /api/status -> moduleA: always there, off by default; on, what the agent stored; the status event carries the same', async () => {
  await withApp({}, async ({ base }) => {
    assert.deepEqual((await request(base, '/api/status')).body.moduleA, OFF);
    await patchState(db, { moduleA: STORED });
    assert.deepEqual((await request(base, '/api/status')).body.moduleA, OFF, 'off: a block left by an earlier run is not shown');
  });
  await withApp(ON_ENV, async ({ base, config }) => {
    assert.deepEqual((await request(base, '/api/status')).body.moduleA, EMPTY_ON);
    await patchState(db, { moduleA: STORED });
    const v = (await request(base, '/api/status')).body.moduleA;
    assert.deepEqual(v, STATUS);
    assert.deepEqual(Object.keys(v), Object.keys(OFF));
    const ev = eventView({ seq: 9, type: 'status', data: { state: { moduleA: STORED }, effectiveState: null, command: null, reason: 'started' } }, { config, pool: POOL, nowMs: NOW });
    assert.deepEqual(ev.data.moduleA, STATUS);
  });
});

test('GET /api/module-a/evaluations: newest first, paged by id, a bad cursor refused; each item is the module_a event\'s data', async () => {
  await withApp(ON_ENV, async ({ base, config }) => {
    const get = (q = '') => request(base, `/api/module-a/evaluations${q}`);
    assert.deepEqual((await get()).body, { items: [], next: null });
    await insertScore(db, ROW1);
    const saved = await insertScore(db, ROW);
    assert.deepEqual((await get()).body, { items: [VIEW, VIEW1], next: null });
    assert.deepEqual((await get('?limit=1')).body, { items: [VIEW], next: 2 });
    assert.deepEqual((await get('?limit=1&before=2')).body, { items: [VIEW1], next: 1 });
    assert.deepEqual((await get('?before=1')).body, { items: [], next: null });
    for (const q of ['?before=x', '?before=0', '?limit=0', '?limit=201']) assert.equal((await get(q)).status, 400, q);
    assert.deepEqual(Object.keys((await get()).body.items[0]), KEYS);
    assert.deepEqual(eventView({ seq: 5, type: 'module_a', data: saved }, { config, pool: POOL, nowMs: NOW }), { id: 5, type: 'module_a', data: VIEW });
  });
  await withApp({}, async ({ base }) => {
    await insertScore(db, ROW);
    assert.deepEqual((await request(base, '/api/module-a/evaluations')).body.items, [{ ...VIEW, id: 1 }], 'off, the rows an earlier run wrote are still served');
  });
});

test('moduleAEvaluationView: only its own fields, enum values it knows and finite numbers; anything else shows as null or is left out', () => {
  const v = moduleAEvaluationView({
    ...ROW, id: 2, _id: 'x', token: 'KEY123', mode: 'shadow', scoreVersion: 7, outcome: 'great', reason: 'mongodb://user:KEY123@host', ageSec: '3600', young: 1, mark: Infinity,
    trigger: { ...TRIGGER, highMinute: 1.5, opened: 'yes', reasons: ['too_young', 'because', 3, 'paused'] },
    episode: { ...EPISODE, id: 0 },
    change: { from: 'wait', to: 'open', reason: 'boom' },
    health: { total: '91', metrics: { h1: { value: 'a', points: 20, reason: 'band', note: 'KEY123' }, h12: { value: 1 } } },
    timeframe: { total: 80, young: 'no', segments: { s1: { points: 10, short: 'no', why: 'KEY123' }, s7: {} } },
    cost: { f: '0.003', rtc: NaN, block: 1.5, iBuySource: 'guess' }, sizing: [SIZING], ownShare: -Infinity,
    blocks: ['own_sells', 'nope', 'paused'], vetoes: 'manipulated', verdict: 'buy', unchecked: ['verification', 'x', 'mode'],
  });
  assert.deepEqual(Object.keys(v), KEYS);
  assert.ok(!JSON.stringify(v).includes('KEY123'));
  assert.deepEqual([v.mode, v.scoreVersion, v.outcome, v.reason, v.ageH, v.young, v.mark, v.episode, v.sizing, v.ownShare, v.verdict], Array(11).fill(null));
  assert.deepEqual(v.trigger, { ...TRIGGER_VIEW, highAt: null, opened: null, reasons: ['paused', 'too_young'] });
  assert.deepEqual(v.change, { from: 'wait', to: null, reason: null });
  assert.equal(v.health.total, null);
  assert.deepEqual(Object.keys(v.health.metrics), ['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'h7', 'h8', 'h9', 'h10', 'h11']);
  assert.deepEqual(v.health.metrics.h1, { value: null, points: 20, reason: 'band' });
  assert.deepEqual(v.health.metrics.h8, { value: null, points: null, reason: null, silentMin: null });
  assert.deepEqual(Object.keys(v.timeframe.segments), ['s1', 's2', 's3', 's4', 's5', 's6']);
  assert.deepEqual(v.timeframe.segments.s1, { points: 10, weight: null, reason: null, short: null, dropped: null, held: null, low: null, ref: null, value: null });
  assert.deepEqual([v.timeframe.total, v.timeframe.young, v.timeframe.s5Held], [80, null, null]);
  assert.deepEqual(v.cost, { f: null, block: null, qPlan: null, iBuy: null, iBuySource: null, rtc: null, k: null, floor: null });
  assert.deepEqual([v.blocks, v.vetoes, v.unchecked], [['paused', 'own_sells'], [], ['mode', 'verification']]);
  assert.deepEqual(moduleAEvaluationView(null), EMPTY_ROW);
  assert.deepEqual(moduleAEvaluationView('row'), EMPTY_ROW);
});

test('docs/API.md documents Module A: the status field and example, the route with an item of its whole shape, the cursor, the stream row and examples', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
  // The first json block at or after `at`.
  const block = (at) => {
    assert.ok(at >= 0);
    const from = doc.indexOf(`${FENCE}json\n`, at) + FENCE.length + 5;
    return JSON.parse(doc.slice(from, doc.indexOf(`\n${FENCE}`, from)));
  };
  const on = liveConfig(ON_ENV);
  const status = block(doc.indexOf('\n### `GET /api/status`\n'));
  assert.deepEqual(keysDeep(status.moduleA), keysDeep(statusView({ config: on, state: { moduleA: STORED }, nowMs: NOW }).moduleA));
  const route = block(doc.indexOf('\n### `GET /api/module-a/evaluations?limit=&before=`\n'));
  assert.deepEqual(Object.keys(route), ['items', 'next']);
  assert.deepEqual(keysDeep(route.items[0]), keysDeep(moduleAEvaluationView({ id: 2, ...ROW })), 'an item has every field, at every level, in order');
  const stream = doc.indexOf('\nExamples of `data`, one per type:\n');
  assert.deepEqual(block(doc.indexOf(`\n\`status\`\n\n${FENCE}json\n`, stream)).moduleA, OFF, 'the stream\'s status example: off');
  assert.deepEqual(Object.keys(block(doc.indexOf(`\n\`module_a\`\n\n${FENCE}json\n`, stream))), KEYS, 'the stream\'s module_a example');
  assert.match(doc, /\| `module_a` \|/, 'the stream table lists module_a');
  assert.match(doc, /\| [^|\n]*`\/api\/module-a\/evaluations`[^|\n]* \| the item's `id`/, 'the cursor table');
  assert.equal(doc.split('\n- `moduleA`: ').length - 1, 1, 'the status field is described');
  for (const s of ['A_SCORES', 'watch-only', '"too_young"', '"floor_miss"', '"s6_failed"', '"swaps_behind"', '"timeout"', '"too_many_swaps"', '"cap"', '`unchecked`']) {
    assert.ok(doc.includes(s), `docs/API.md says ${s}`);
  }
});
```

- [ ] **Step 2: Run the test to verify it fails**

Run: `node --test --import ./test/helpers/noNetwork.js src/api/moduleA.test.js`

Expected: FAIL. `statusView(...).moduleA` is `undefined`, `moduleAEvaluationView is not a function`, the route answers 404, and the docs have no `moduleA` example.

- [ ] **Step 3: Write the implementation**

Replace in `src/api/serialize.js`, this:

```js
const { MODES, CAUSES, RISK_GROUPS } = require('../engine/moduleB');
```

with this:

```js
const { MODES, CAUSES, RISK_GROUPS } = require('../engine/moduleB');
const MA = require('../engine/moduleA');
const MAS = require('../engine/moduleAScores');
```

Replace in `src/api/serialize.js`, this:

```js
const decisionModuleB = (b) => (plainObject(b) ? modeView(b) : null);
```

with this:

```js
const decisionModuleB = (b) => (plainObject(b) ? modeView(b) : null);

// Module A's scores (Module A plan, Task 10; V2.0 9.2-9.7), watch-only. In GET /api/status and the
// status event it is always there; with A_SCORES off every field but `on` is null, whatever the
// state holds. With it on, the last minute the agent recorded (state.moduleA.last) and the open
// episode. One evaluation (a module_scores row) is one GET /api/module-a/evaluations item and one
// module_a event. Only enum values this view knows, finite numbers and times are shown: anything
// else is null, and a list entry it does not know is left out. A chain minute j shows as the end of
// that minute, when its close is taken.
const MODULE_A_OFF = Object.freeze({ on: false, id: null, minute: null, outcome: null, reason: null, verdict: null, health: null, timeframe: null, mark: null, young: null, episode: null });
const bool = (x) => (typeof x === 'boolean' ? x : null);
const intOf = (x) => (Number.isInteger(x) ? x : null);
const oneOf = (list, x) => (list.includes(x) ? x : null);
const someOf = (list, xs) => (Array.isArray(xs) ? list.filter((x) => xs.includes(x)) : []);
const minuteEnd = (j) => (Number.isInteger(j) ? secIso((j + 1) * 60) : null);
function episodeView(e) {
  if (!(plainObject(e) && Number.isInteger(e.id) && e.id >= 1)) return null;
  return {
    id: e.id, state: oneOf(MA.STATES, e.state), triggerAt: secIso(e.triggerSec), high: num(e.high), highAt: minuteEnd(e.highMinute), low: num(e.low), d: num(e.d),
    dmax: num(e.dmax), severe: bool(e.severe), severeAt: secIso(e.severeSec), eligibleAt: secIso(e.eligibleSec), endedAt: secIso(e.endedSec),
    endReason: oneOf(MA.END_REASONS, e.endReason),
  };
}
function moduleAView(config, stored) {
  if (!(config && config.moduleA && config.moduleA.on === true)) return { ...MODULE_A_OFF };
  const s = plainObject(stored) ? stored : {};
  const l = plainObject(s.last) ? s.last : {};
  return {
    on: true, id: intOf(l.id), minute: secIso(l.t), outcome: oneOf(MA.OUTCOMES, l.outcome), reason: oneOf(MA.REASONS, l.reason), verdict: oneOf(MA.VERDICTS, l.verdict),
    health: num(l.health), timeframe: num(l.timeframe), mark: num(l.mark), young: bool(l.young), episode: episodeView(s.episode),
  };
}
const triggerView = (t) => (plainObject(t) ? {
  high: num(t.high), highAt: minuteEnd(t.highMinute), close: num(t.close), d: num(t.d), dmax: num(t.dmax), opened: bool(t.opened), reasons: someOf(MA.TRIGGER_REASONS, t.reasons),
} : null);
const changeView = (c) => (plainObject(c) ? { from: oneOf(MA.STATES, c.from), to: oneOf(MA.STATES, c.to), reason: oneOf(MA.END_REASONS, c.reason) } : null);
// Health: the eleven metrics of the score table, each { value, points, reason }; h8 adds silentMin.
function healthView(h) {
  if (!plainObject(h)) return null;
  const m = plainObject(h.metrics) ? h.metrics : {};
  const metric = (k) => {
    const x = plainObject(m[k]) ? m[k] : {};
    const out = { value: num(x.value), points: num(x.points), reason: oneOf(MAS.WHY, x.reason) };
    if (k === 'h8') out.silentMin = num(x.silentMin);
    return out;
  };
  return { total: num(h.total), metrics: Object.fromEntries(Object.keys(MAS.HEALTH).map((k) => [k, metric(k)])) };
}
// Timeframe: the six segments s1 to s6.
function timeframeView(t) {
  if (!plainObject(t)) return null;
  const segs = plainObject(t.segments) ? t.segments : {};
  const seg = (k) => {
    const x = plainObject(segs[k]) ? segs[k] : {};
    return {
      points: num(x.points), weight: num(x.weight), reason: oneOf(MAS.WHY, x.reason), short: bool(x.short), dropped: bool(x.dropped), held: bool(x.held),
      low: num(x.low), ref: num(x.ref), value: num(x.value),
    };
  };
  return { total: num(t.total), young: bool(t.young), s5Held: bool(t.s5Held), s6Held: bool(t.s6Held), segments: Object.fromEntries(MAS.SEGMENTS.map((s) => [s.key, seg(s.key)])) };
}
const costView = (c) => (plainObject(c) ? {
  f: num(c.f), block: intOf(c.block), qPlan: num(c.qPlan), iBuy: num(c.iBuy), iBuySource: oneOf(['probe', 'cap'], c.iBuySource), rtc: num(c.rtc), k: num(c.k), floor: num(c.floor),
} : null);
const sizingView = (z) => (plainObject(z) ? {
  capitalQuote: num(z.capitalQuote), ceiling: num(z.ceiling), position: num(z.position), n1: num(z.n1), n2: num(z.n2), W: num(z.W), qPlan: num(z.qPlan),
} : null);
function moduleAEvaluationView(row) {
  const r = plainObject(row) ? row : {};
  return {
    id: intOf(r.id), at: isoOf(r.at), minute: secIso(r.t), mode: oneOf(['paper', 'live'], r.mode),
    scoreVersion: typeof r.scoreVersion === 'string' && /^a\d+\.\d+$/.test(r.scoreVersion) ? r.scoreVersion : null,
    outcome: oneOf(MA.OUTCOMES, r.outcome), reason: oneOf(MA.REASONS, r.reason), ageH: num(r.ageSec) === null ? null : r.ageSec / 3600, young: bool(r.young), mark: num(r.mark),
    trigger: triggerView(r.trigger), episode: episodeView(r.episode), change: changeView(r.change), health: healthView(r.health), timeframe: timeframeView(r.timeframe),
    cost: costView(r.cost), sizing: sizingView(r.sizing), ownShare: num(r.ownShare), blocks: someOf(MA.BLOCKS, r.blocks), vetoes: someOf(MA.VETOES, r.vetoes),
    verdict: oneOf(MA.VERDICTS, r.verdict), unchecked: someOf(MA.UNCHECKED, r.unchecked),
  };
}
```

Replace in `src/api/serialize.js`, this:

```js
    moduleB: moduleBView(config, s.moduleB),
```

with this:

```js
    moduleB: moduleBView(config, s.moduleB),
    moduleA: moduleAView(config, s.moduleA),
```

Replace in `src/api/serialize.js`, this:

```js
    case 'burn_failed': data = burnView(d, pool); break;
```

with this:

```js
    case 'burn_failed': data = burnView(d, pool); break;
    case 'module_a': data = moduleAEvaluationView(d); break;
```

Replace in `src/api/serialize.js`, this:

```js
  supportView, burnView, burnsView, PAPER_BIAS, ALIVE_MS,
};
```

with this:

```js
  supportView, burnView, burnsView, moduleAView, moduleAEvaluationView, PAPER_BIAS, ALIVE_MS,
};
```

Replace in `src/api/public.js`, this:

```js
const { burnTotals, blockingBurn, burnsPage } = require('../db/burns');
```

with this:

```js
const { burnTotals, blockingBurn, burnsPage } = require('../db/burns');
const { scoresPage } = require('../db/moduleA');
```

Replace in `src/api/public.js`, this:

```js
  burnView, burnsView,
} = require('./serialize');
```

with this:

```js
  burnView, burnsView, moduleAEvaluationView,
} = require('./serialize');
```

Replace in `src/api/public.js`, this:

```js
  // Stage 2: /strategy, /strategy/versions, /learning, /performance, /intel/track-record (src/api/learning.js).
```

with this:

```js
  // Module A's evaluations (Module A plan, Task 10): one row a closed chain minute, newest first.
  // Watch-only. Rows written while A_SCORES was on stay readable after it is turned off.
  get('/module-a/evaluations', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const rows = await scoresPage(db, { limit, before });
    res.json(page(rows.map(moduleAEvaluationView), limit, (r) => r.id));
  }));

  // Stage 2: /strategy, /strategy/versions, /learning, /performance, /intel/track-record (src/api/learning.js).
```

Now `docs/API.md`. Replace this:

```markdown
| `/api/intel`, `/api/decisions`, `/api/trades`, `/api/funding`, `/api/operator/commands` | the item's `id`, a whole number from 1 |
```

with this:

```markdown
| `/api/intel`, `/api/decisions`, `/api/trades`, `/api/funding`, `/api/module-a/evaluations`, `/api/operator/commands` | the item's `id`, a whole number from 1 |
```

Replace in `docs/API.md`, this (the status example's `moduleB` line):

```markdown
  "moduleB": {"on": true, "mode": "warmup", "group": null, "causes": [], "since": "2026-12-01T11:36:00.000Z", "tradeFrom": "2026-12-01T11:36:00.000Z", "baseline": {"ready": false, "samples": 0, "median": null, "mad": null, "base": 1}, "inputs": {"at": "2026-12-01T11:59:00.000Z", "v30": 3.2, "ns30": 0.4, "i30": -0.125, "n30": 7, "sellers30": 2, "runs30": 1, "hi30": 0.00101, "p": 0.000985}},
```

with this:

```markdown
  "moduleB": {"on": true, "mode": "warmup", "group": null, "causes": [], "since": "2026-12-01T11:36:00.000Z", "tradeFrom": "2026-12-01T11:36:00.000Z", "baseline": {"ready": false, "samples": 0, "median": null, "mad": null, "base": 1}, "inputs": {"at": "2026-12-01T11:59:00.000Z", "v30": 3.2, "ns30": 0.4, "i30": -0.125, "n30": 7, "sellers30": 2, "runs30": 1, "hi30": 0.00101, "p": 0.000985}},
  "moduleA": {"on": true, "id": 1442, "minute": "2026-12-01T12:00:00.000Z", "outcome": "scored", "reason": null, "verdict": "wait", "health": 91, "timeframe": 80, "mark": 80, "young": false, "episode": {"id": 3, "state": "wait", "triggerAt": "2026-12-01T12:00:00.000Z", "high": 0.0012, "highAt": "2026-12-01T07:00:00.000Z", "low": 0.00072, "d": 0.4, "dmax": 0.4, "severe": false, "severeAt": null, "eligibleAt": null, "endedAt": null, "endReason": null}},
```

Replace in `docs/API.md`, this:

```markdown
- `token`, `pool`, `quoteSymbol`: the token and its Montra pool. `pool` is `null` until the agent has run once.
```

with this:

```markdown
- `moduleA`: Module A's scores (`A_SCORES`; README, "Module A scores"). They are watch-only: Module A buys nothing and changes no decision. The field is always there. With the setting off, `on` is `false` and every other field is `null`. With it on, it shows the last minute the agent scored, and each field is `null` until the agent has one:
  - `id`: that minute's item in [`GET /api/module-a/evaluations`](#get-apimodule-aevaluationslimitbefore), which has every input.
  - `minute`: the end of the closed chain minute it scored (design V2.0's `t`). A minute with no pool read is not scored.
  - `outcome`:
    - `"scored"`;
    - `"no_score"`: a data gate failed. `reason` is `"stale_read"` (no pool read for over 30 s, or the read or its block is more than 30 s old) or `"swaps_behind"` (the stored swaps are not whole);
    - `"unknown"`: the computation failed, took over 20 s, or had more than 300,000 stored swaps to read. `reason` is `"error"`, `"timeout"` or `"too_many_swaps"`.
    The episode's clocks run whatever the outcome.
  - `verdict`: `"none"` with no episode. Otherwise the episode's state that minute: `"candidate"`, `"wait"`, `"severe"`, `"eligible"`, `"rejected"` or `"expired"`. `"eligible"` means both scores reached `mark` and nothing blocked it. Nothing is bought.
  - `health` and `timeframe`: the two scores, 0 to 100. On a `young` pool the timeframe score is out of the 90 points S2 to S6 carry, scaled to 100.
  - `mark`: the pass mark. It is `A_SCORE_PASS` (80), or `A_YOUNG_PASS` (85) while `young`. `young` means the pool has less than `A_FULL_AGE_DAYS` (7) days of history.
  - `episode`: the open episode, or `null`. Its fields:
    - `id`, `state` and `triggerAt`;
    - `high` and `highAt`: the 24-hour high, frozen at the trigger;
    - `low`: the episode's lowest close;
    - `d` and `dmax`: the fall at the trigger and the deepest fall since the high, as fractions (`0.4` is 40%);
    - `severe` and `severeAt`;
    - `eligibleAt`: when it last became eligible;
    - `endedAt` and `endReason`: always `null` here. An ended episode shows in its evaluation.
- `token`, `pool`, `quoteSymbol`: the token and its Montra pool. `pool` is `null` until the agent has run once.
```

Replace in `docs/API.md`, this:

```markdown
### `GET /api/strategy`
```

with this (the new section, then the heading itself):

````markdown
### `GET /api/module-a/evaluations?limit=&before=`

Module A's evaluations (`A_SCORES`; README, "Module A scores"), newest first and paged by `id`: one for each closed chain minute the agent scored. They are watch-only. Nothing in them buys, sells or changes a decision. With the setting off the agent writes none, and rows an earlier run wrote stay. Each item is also the `data` of a `module_a` event. The example is the minute an episode opened.

```json
{
  "items": [
    {
      "id": 1442,
      "at": "2026-12-01T12:00:00.400Z",
      "minute": "2026-12-01T12:00:00.000Z",
      "mode": "paper",
      "scoreVersion": "a1.0",
      "outcome": "scored",
      "reason": null,
      "ageH": 216,
      "young": false,
      "mark": 80,
      "trigger": {"high": 0.0012, "highAt": "2026-12-01T07:00:00.000Z", "close": 0.00072, "d": 0.4, "dmax": 0.4, "opened": true, "reasons": []},
      "episode": {"id": 3, "state": "wait", "triggerAt": "2026-12-01T12:00:00.000Z", "high": 0.0012, "highAt": "2026-12-01T07:00:00.000Z", "low": 0.00072, "d": 0.4, "dmax": 0.4, "severe": false, "severeAt": null, "eligibleAt": null, "endedAt": null, "endReason": null},
      "change": {"from": "candidate", "to": "wait", "reason": null},
      "health": {
        "total": 91,
        "metrics": {
          "h1": {"value": 5.5, "points": 20, "reason": null},
          "h2": {"value": 0.2, "points": 10, "reason": null},
          "h3": {"value": 1.2, "points": 10, "reason": null},
          "h4": {"value": 16, "points": 10, "reason": null},
          "h5": {"value": 0.1, "points": 10, "reason": null},
          "h6": {"value": 0.4, "points": 10, "reason": null},
          "h7": {"value": 0.012, "points": 15, "reason": null},
          "h8": {"value": 0.25, "points": 6, "reason": null, "silentMin": 75},
          "h9": {"value": null, "points": 0, "reason": "missing"},
          "h10": {"value": null, "points": 0, "reason": "missing"},
          "h11": {"value": null, "points": 0, "reason": "missing"}
        }
      },
      "timeframe": {
        "total": 80,
        "young": false,
        "s5Held": true,
        "s6Held": false,
        "segments": {
          "s1": {"points": 10, "weight": 10, "reason": null, "short": false, "dropped": false, "held": null, "low": 0.00094, "ref": 0.00101, "value": -0.0495},
          "s2": {"points": 20, "weight": 20, "reason": null, "short": false, "dropped": false, "held": null, "low": 0.00097, "ref": 0.00094, "value": 0.00097},
          "s3": {"points": 10, "weight": 20, "reason": null, "short": false, "dropped": false, "held": null, "low": 0.0008, "ref": null, "value": 0.00085},
          "s4": {"points": 25, "weight": 25, "reason": null, "short": false, "dropped": false, "held": null, "low": 0.00082, "ref": 0.0008, "value": 0.00082},
          "s5": {"points": 15, "weight": 15, "reason": null, "short": false, "dropped": false, "held": true, "low": 0.00081, "ref": 0.0008, "value": 0.00081},
          "s6": {"points": 0, "weight": 10, "reason": "band", "short": false, "dropped": false, "held": false, "low": 0.00072, "ref": 0.0008, "value": 0.00072}
        }
      },
      "cost": {"f": 0.003, "block": 4100000, "qPlan": 2.5, "iBuy": 0.004, "iBuySource": "probe", "rtc": 0.01, "k": 1, "floor": 0.01},
      "sizing": {"capitalQuote": 100, "ceiling": 10, "position": 10, "n1": 2.5, "n2": 2.5, "W": 5, "qPlan": 2.5},
      "ownShare": 0.04,
      "blocks": ["s6_failed"],
      "vetoes": [],
      "verdict": "wait",
      "unchecked": []
    }
  ],
  "next": null
}
```

- `at`: when the agent computed it. `minute`: the end of the chain minute it scored (`t`). `mode`: the agent's mode then, `"paper"` or `"live"`.
- `scoreVersion`: the version of the score tables (`"a1.0"`). The bands are constants in code, not settings: changing one makes a new version.
- `outcome`, `reason`, `verdict`, `young` and `mark`: as in [`GET /api/status`](#get-apistatus) → `moduleA`. `ageH`: the hours since the coverage start, which is the oldest stored swap or, while the agent's own backfill is still running, its first read. A `"no_score"` or `"unknown"` minute has `null` scores, cost and sizes.
- `trigger`: the trigger check (V2.0 9.2). It is `null` when an episode was already open. It has:
  - `high` at `highAt`: the 24-hour high;
  - `close`: the last close;
  - `d` and `dmax`: the fall, and the deepest fall since the high;
  - `opened`: whether it opened an episode;
  - `reasons`: every condition that failed, in this order: `"paused"`, `"no_high"`, `"drawdown_under_trigger"` (under `A_TRIGGER_MIN_PCT`), `"too_young"` (under `A_MIN_AGE_H`), `"reentry_blocked"` and `"own_sells"` (above `A_OWN_SELL_MAX_PCT`).
- `episode`: the episode this minute, including one that ended this minute. `endReason` is `"window_over"` (`A_CANDIDATE_MAX_H`), `"severe_timeout"` (no approval within `A_SEVERE_APPROVAL_MIN`), `"manipulated"` or `"floor_miss"`.
- `change`: `{ from, to, reason }` when the episode's state changed this minute, else `null`. An episode's first minute shows `from` `"candidate"`.
- `health`: the Health Score's `total` and its eleven `metrics`, `h1` to `h11`, each `{ value, points, reason }`.
  - `reason` is `null` when the metric earned points. Otherwise it is `"band"` (the value is outside the bands), `"missing"`, `"sample"` (too few swaps: a share such as `h8` needs at least `METRIC_MIN_SWAPS`, 3, in its window) or `"short"` (the window starts before the coverage start).
  - `h8` also has `silentMin`: the minutes since its largest seller last sold.
  - `h9`, `h10` and `h11` need Montra-wide data this build does not read. They are always `"missing"` and score 0, so the best total here is 91.
- `timeframe`: `total`, `young`, `s5Held`, `s6Held`, and the six `segments` `s1` to `s6`. Each segment is `{ points, weight, reason, short, dropped, held, low, ref, value }`. A segment partly before the coverage start is scored on the minutes it has and marked `short`. On a young pool `s1` is `dropped`, a segment with no covered minute scores 0 with `reason` `"short"`, a young `s2` with no `s1` close takes the first known close as `ref` and is marked `short`, and the total is the other five segments' points × 100 / 90 (V2.0 9.7), not rounded.
- `cost`: the cost floor (V2.0 9.5). `f` is the pool fee, read at `block`. `iBuy` is the buy's impact, never above `MAX_IMPACT_BPS` (V2.0 9.8 sizes every buy down to that cap). It is the depth probe's impact for a buy of `qPlan` when that is under the cap (`iBuySource` `"probe"`); otherwise, and without a fresh probe at least `qPlan` in size, it is the cap itself (`"cap"`). `rtc` = 2 × `f` + `iBuy`. `k` is `A_COST_FLOOR_K`, and `floor` = `k` × `rtc`. `rtc` is `null` only without a fee or a cap, and then no bounce counts.
- `sizing`: the planned sizes the scores read, in quote units:
  - `capitalQuote`;
  - `ceiling`: `A_CEILING_PCT` of capital, at most `A_CEILING_MAX_QUOTE`;
  - `position`;
  - `n1` and `n2`: the first two tranches;
  - `W`: what an exit would sell (`n1` alone when severe);
  - `qPlan`.
  Nothing is bought at these sizes.
- `ownShare`: our own wallets' share of all sells since the high, or `null` when there have been no sells. Our own are the trading wallet, `EXCLUDED_WALLETS` (which always holds `OWNER_ADDRESS`) and the fee wallet. A sell with no trader counts in the total only.
- `blocks`: what kept the episode out of `"eligible"` this minute: `"paused"`, `"not_a_dip"`, `"own_sells"`, `"anti_snipe"`, `"s5_failed"` or `"s6_failed"`. `vetoes`: `"manipulated"`.
- `unchecked`: on an `"eligible"` verdict, the checks a buy would also need that this build does not run: `"mode"`, `"risk_checks"`, `"tranche"`, `"sell_route"` and `"verification"`. Otherwise it is `[]`.

### `GET /api/strategy`
````

Replace in `docs/API.md`, this:

```markdown
| `burn_failed` | a live burn fails, is refused or is dropped (`status` says which) | one `GET /api/burns` item |
```

with this:

```markdown
| `burn_failed` | a live burn fails, is refused or is dropped (`status` says which) | one `GET /api/burns` item |
| `module_a` | with `A_SCORES=true`, each closed chain minute the agent scored, or failed to score (`outcome` says which) | one `GET /api/module-a/evaluations` item |
```

Replace in `docs/API.md`, this:

```markdown
  "moduleB": {"on": false, "mode": null, "group": null, "causes": null, "since": null, "tradeFrom": null, "baseline": null, "inputs": null},
```

with this:

```markdown
  "moduleB": {"on": false, "mode": null, "group": null, "causes": null, "since": null, "tradeFrom": null, "baseline": null, "inputs": null},
  "moduleA": {"on": false, "id": null, "minute": null, "outcome": null, "reason": null, "verdict": null, "health": null, "timeframe": null, "mark": null, "young": null, "episode": null},
```

Replace in `docs/API.md`, this:

```markdown
`burn_sent` and `burn_failed` have the same shape: a sent burn has `burned` `null`, a failed one its `error`.
```

with this:

````markdown
`burn_sent` and `burn_failed` have the same shape: a sent burn has `burned` `null`, a failed one its `error`.

`module_a`

```json
{
  "id": 1443,
  "at": "2026-12-01T12:01:00.400Z",
  "minute": "2026-12-01T12:01:00.000Z",
  "mode": "paper",
  "scoreVersion": "a1.0",
  "outcome": "no_score",
  "reason": "swaps_behind",
  "ageH": 216.02,
  "young": false,
  "mark": 80,
  "trigger": null,
  "episode": {"id": 3, "state": "wait", "triggerAt": "2026-12-01T12:00:00.000Z", "high": 0.0012, "highAt": "2026-12-01T07:00:00.000Z", "low": 0.00072, "d": 0.4, "dmax": 0.4, "severe": false, "severeAt": null, "eligibleAt": null, "endedAt": null, "endReason": null},
  "change": null,
  "health": null,
  "timeframe": null,
  "cost": null,
  "sizing": null,
  "ownShare": null,
  "blocks": [],
  "vetoes": [],
  "verdict": "wait",
  "unchecked": []
}
```

This minute was not scored: its stored swaps were behind. The open episode keeps its state, and its clocks run. A scored minute has the shape of the [`GET /api/module-a/evaluations`](#get-apimodule-aevaluationslimitbefore) example.
````

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/api/moduleA.test.js src/api/moduleB.test.js src/api/learningDocs.test.js src/api/depthSizing.test.js src/api/burns.test.js src/api/public.test.js`

Expected: PASS. `learningDocs.test.js` compares the whole `GET /api/status` answer with the docs example, so it now checks `moduleA` too, and it passes unchanged.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 5 more tests than before this task.

```bash
git add src/api/serialize.js src/api/public.js docs/API.md src/api/moduleA.test.js
git commit -F - <<'EOF'
feat(module-a): the status, the evaluations route and the module_a event

- api: GET /api/status and the status event carry moduleA (off: on false, the rest null); GET /api/module-a/evaluations pages the rows newest first; a module_a event is one item
- api: only known enum values, finite numbers and times are shown
- docs: API.md's status example and bullets, the route with a whole item, the cursor, the stream row and examples

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

### Task 11: The README and the launch template

**Files:**
- Modify: `README.md` (a new section before `## Support mode`; Module B's "Not in this build" line)
- Modify: `deploy/launch-token.env.example` (a block after Module B's)
- Test: `test/envExample.test.js` (append), `test/launchTokenEnv.test.js` (one assertion and one test)

**Interfaces:**
- Consumes: `MODULE_A_NAMES` and `mentioned` (`test/envExample.test.js`, Task 1 and existing); `like`, `edited`, `loadConfig` (`test/launchTokenEnv.test.js`, existing); `config.moduleA` (Task 1).
- Produces: documentation and the launch template. No code changes.

- [ ] **Step 1: Write the failing tests**

Append to `test/envExample.test.js`:

```js
test('the README names every Module A setting, its route and its event, and says the scores are watch-only (Module A plan, Task 11)', () => {
  for (const name of MODULE_A_NAMES) assert.ok(mentioned(readme, name), `${name} is missing from the README`);
  for (const s of ['## Module A scores', 'watch-only', '/api/module-a/evaluations', '`module_a`']) assert.ok(readme.includes(s), `the README says ${s}`);
  assert.ok(!readme.includes('**Not in this build.** Module A. '), 'Module B\'s section no longer says Module A is missing');
});
```

Replace in `test/launchTokenEnv.test.js`, this:

```js
  like(c.moduleB, { on: false, lowShareScalePct: 0, highSells: false }, 'Module B\'s modes off, with the owner\'s two defaults');
```

with this:

```js
  like(c.moduleB, { on: false, lowShareScalePct: 0, highSells: false }, 'Module B\'s modes off, with the owner\'s two defaults');
  like(c.moduleA, { on: false, ceilingMaxQuote: 10, minAgeH: 24 }, 'Module A\'s scores off, with the pilot ceiling ready');
```

Replace in `test/launchTokenEnv.test.js`, this:

```js
  assert.equal(v2.candle.heavyTokenPct, 60, 'LOW sells at 60% of the wallet in token, V2.0\'s band edge');
});
```

with this:

```js
  assert.equal(v2.candle.heavyTokenPct, 60, 'LOW sells at 60% of the wallet in token, V2.0\'s band edge');
});

test('Module A\'s scores are in the template, off: one edit turns them on, with the pilot ceiling and V2.0\'s ages', () => {
  like(loadConfig(edited({ A_SCORES: 'true' })).moduleA, { on: true, ceilingMaxQuote: 10, minAgeH: 24, fullAgeDays: 7 }, 'on, watch-only');
});
```

- [ ] **Step 2: Run the tests to verify they fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/envExample.test.js test/launchTokenEnv.test.js`

Expected: FAIL. The README test fails with `A_SCORES is missing from the README`. The filled-in template test fails on `moduleA` (`ceilingMaxQuote` is `null`). The new test fails with `A_SCORES is in the template once, so the edit finds it`.

- [ ] **Step 3: Write the documentation and the template**

Replace in `README.md`, this:

```markdown
- **Not in this build.** Module A. The ledger
```

with this:

```markdown
- **Not in this build.** Module A's buying (its scores are watch-only: "Module A scores", below). The ledger
```

Replace in `README.md`, this:

```markdown
## Support mode
```

with this:

```markdown
## Module A scores

Off by default, and watch-only. With `A_SCORES=true` the agent scores each closed chain minute as design V2.0, section 9, says (`docs/superpowers/specs/2026-12-08-module-a-b-design.md`), and records the result. Module A sends nothing, makes no paper or live trade, and changes no candle or Module B decision. `A_SCORES=true` needs `A_CEILING_MAX_QUOTE` (design V2.0's `A_CEILING_MAX_HYPE`; the pilot value is 10).

- **When it runs.**
  - Once per closed chain minute, on its own. The tick starts it last and never waits for it.
  - It makes no RPC call. It reads the stored swaps and the pool read the tick already made.
  - The work is five short passes, and the job hands the event loop back after each one, so a tick waits at most one pass (about 30 ms on 200,000 swaps).
  - One minute runs at a time, with at most 20 seconds to compute and 20 to record. A minute that closes while one is still in flight, its record included, is skipped, with one log line.
  - A minute that fails, runs out of time or has more than 300,000 stored swaps to read is recorded as `unknown`, with the reason `error`, `timeout` or `too_many_swaps` and a log line. The tick goes on as before.
  - With no pool read for more than 30 seconds, each minute is still recorded, as `no_score` (`stale_read`), so an episode's clocks keep running.
  - Stopping the agent waits at most 45 seconds for the minute in flight. An agent that has lost its lease writes nothing more.
- **Its inputs.**
  - The stored swaps of the last 7 days, rebuilt into 1-minute closes.
  - Organic flow is Module B's: every swap except those of the trading wallet, `EXCLUDED_WALLETS`, `OWNER_ADDRESS` and the fee wallet.
  - The prices the Timeframe Score reads leave out the lift from the trading wallet's buys.
  - The history starts at the oldest stored swap. While the agent's own backfill is still running, it starts at the agent's first read. A Health window that reaches back before that is short: its metric scores 0, with the reason `short`. A Timeframe segment is scored on the minutes it has, and marked short.
- **The trigger** (V2.0 9.2). A candidate opens when all of these hold:
  - the last close is `A_TRIGGER_MIN_PCT` (30%) or more under the 24-hour high;
  - the token is at least `A_MIN_AGE_H` (24) hours old;
  - our own sells since the high are at most `A_OWN_SELL_MAX_PCT` (10%) of all sells. Our own are the trading wallet, `EXCLUDED_WALLETS` (which always holds `OWNER_ADDRESS`) and the fee wallet;
  - no pause is on (Claude's aside);
  - the last episode is far enough behind: a close `A_REENTRY_NEW_LOW_PCT` (10%) under its low, or `A_REENTRY_COOLDOWN_H` (6) hours since it ended.

  The candidate is severe when the deepest fall since the high is above `A_SEVERE_PCT` (50%).
- **The episode.** Each minute after the trigger, the episode becomes one of these:
  - REJECTED on a manipulation veto, or on a floor miss: Health under `A_HEALTH_WAIT_MIN` (60), or Timeframe under `A_TIMEFRAME_WAIT_MIN` (65). With `A_FLOOR_MISS_WAIT=true` a floor miss waits instead.
  - SEVERE until the owner approves it, which this build cannot do. So a severe episode is rejected `A_SEVERE_APPROVAL_MIN` (120) minutes after it is flagged.
  - ELIGIBLE when both scores reach the pass mark, S5 and S6 hold, the price is still a dip, and nothing blocks it. The pass mark is `A_SCORE_PASS` (80), or `A_YOUNG_PASS` (85) while the token is young.
  - WAIT otherwise.
  - EXPIRED `A_CANDIDATE_MAX_H` (6) hours after the trigger.

  A pause (except Claude's) holds the state, and the clocks keep running. ELIGIBLE buys nothing here: the record lists the checks a buy would also need (`unchecked`).
- **The scores.**
  - Health (V2.0 9.3) has 11 metrics and 100 points. Its bands are constants in code (score version `a1.0`), not settings.
  - A missing, stale or too-thin input scores 0. A share needs at least `METRIC_MIN_SWAPS` (3) swaps in its window.
  - H1's exit time assumes selling into `A_EXIT_SLICE_FLOW_PCT` (50%) of outside buying.
  - H9, H10 and H11 need Montra-wide data this build does not read, so they always score 0. The best Health here is 91.
  - Timeframe (V2.0 9.4) has six segments over 7 days, with version 1.0's weights.
  - A bounce counts only above the cost floor (V2.0 9.5): `A_COST_FLOOR_K` (1) times the round-trip cost. That cost is two pool fees plus a buy's impact. The impact is the depth probe's, and never above `MAX_IMPACT_BPS`, the most a buy may cost (V2.0 9.8).
  - Under `A_FULL_AGE_DAYS` (7) days the token is young. S1 drops out, and the other five segments' 90 points scale to 100. A segment with no data scores 0.
- **The planned sizes.** H1 and the cost floor read the sizes a buy would have:
  - the ceiling, `A_CEILING_PCT` (25%) of capital and at most `A_CEILING_MAX_QUOTE`;
  - the position, `A_POSITION_CEILING_PCT` (100%) of the ceiling;
  - the tranches, `A_TRANCHE1_PCT` and `A_TRANCHE2_PCT` (25% each).

  Nothing is bought at these sizes.
- **Volume is never a goal.** Flow is something Module A reads, never something it aims for.
- **What you see.**
  - `GET /api/status` → `moduleA`: the last minute and the open episode.
  - `GET /api/module-a/evaluations`: one row per minute, newest first, about 1,440 a day, kept.
  - A `module_a` event per row.
  - A log line on each episode change, such as `module A: episode 3 candidate -> wait`.

  docs/API.md has every field.
- **Not in this build.**
  - Buying, on paper or live: tranches, exits, Module B's gate on Module A, lots, the ledger and reservations, and the owner's approval of a severe episode.
  - Montra-wide data (H9 to H11), and alerts.
  - The launch time from the registries: the coverage start stands in.

## Support mode
```

Replace in `deploy/launch-token.env.example`, this:

```
B_HIGH_SELLS=false

```

with this:

```
B_HIGH_SELLS=false

# --- Module A scores (README, "Module A scores"): watch-only, off on launch day; the owner turns them on ---
# true: each closed chain minute is scored and recorded (GET /api/module-a/evaluations). It sends nothing and changes no trade. No candidate opens before the token is A_MIN_AGE_H (24) hours old.
A_SCORES=false
# Module A's ceiling in quote units, which caps the sizes its scores read (design V2.0's pilot value). Required with A_SCORES=true.
A_CEILING_MAX_QUOTE=10

```

- [ ] **Step 4: Run the tests to verify they pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/envExample.test.js test/launchTokenEnv.test.js src/api/depthSizing.test.js src/api/burns.test.js`

Expected: PASS. The other README and template tests pass unchanged.

- [ ] **Step 5: Run the suite and commit**

Run: `npm test`. Expected: PASS, 2 more tests than before this task.

```bash
git add README.md deploy/launch-token.env.example test/envExample.test.js test/launchTokenEnv.test.js
git commit -F - <<'EOF'
docs(module-a): the README section, and the scores off in the launch template

- README: when Module A runs, its inputs, the trigger, the episode, the scores, the planned sizes, what you see and what this build leaves out; Module B's section no longer says Module A is missing
- launch template: A_SCORES=false and A_CEILING_MAX_QUOTE=10, so launch day runs as before and one edit turns the scores on

Suite N/N.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

---

## Self-review

**Spec coverage.** Where each in-scope requirement is built and tested:

| Requirement | Task |
|---|---|
| The 6 h and 7 d windows; closes rebuilt from swaps; short windows marked | 2 (closes, masking), 3 (`short`), 6 (7 days of closes), 8 (the swap cache) |
| p_out with the bot wallet only | 2 (`ownLifts`, `pOutOf` on `isOurs`), 4 |
| The trigger and the episode lifecycle (9.2) | 5 |
| Health (9.3); H9 to H11 deferred | 3, 6 |
| Timeframe (9.4); RTC and k (9.5) | 3 (`costFloor`), 4 |
| Eligibility (9.6), the floors, `A_FLOOR_MISS_WAIT` | 5, 6 |
| Young tokens (9.7); `A_MIN_AGE_H` and `A_FULL_AGE_DAYS` settable | 1, 4, 5, 6 |
| The `A_*` settings: validated, off by default, in `.env.example`, the README and docs/API.md | 1, 10, 11 |
| A record for each evaluation | 7, 8 |
| `moduleA` in `/api/status`, the public route, the SSE event | 10 |
| A failure or a slow minute never stops or delays the tick; its cost is bounded | 6 (five passes, `MAX_SWAPS`, a 202,820-swap minute under 1 s), 8 (error, timeout between passes, a failed and a late record, the busy slot, injected timers, `canWrite` and `close`), 9 (a failed and a hung record, the stop wait) |
| No RPC call from Module A | 8 (H2's seed range from `readPool`), 9 (the RPC methods are the same off and on) |
| The clocks run while a gate fails or the reads are down (9.2) | 5 (the gates-failed step), 6 (`unscored`), 8 (the no-read wall-clock minute) |
| Our own sells: V2.0 7.1's registry stand-in | 2 (`sellsOf` with `excluded`), 6 (the owner's sells) |
| A minimum sample for a share (7.3) | 2 (`sellerSpread`'s `minSwaps`), 3, 6 |
| i_buy at most `MAX_IMPACT_BPS` (9.5, 9.8) | 3 (`costFloor`'s cap), 6 |
| A low missed while the gates failed still counts for re-entry | 5 (`lowFinal`), 8 |
| Bot and owner swaps are never organic | 2, 6 |
| No transaction, no trade, no change to candle or Module B decisions | 9 (the off/on regression) |
| A1 off is unchanged; A1 on adds only Module A's records, views and events | 9 (the decisions, trades, portfolio, state, events and sends are equal), 10 (the status shows `on: false`) |

**The V2.0 14.1 rows that touch Module A's scores:**
- Drawdowns of 29.9%, 30%, 50% and 50.1%: Task 5.
- Our sells at 11%: Task 5.
- Scores of 80 and 80, then Health 79, then Timeframe 64: Task 5.
- One input missing: Task 3.
- Another decline while an episode is open: Task 5.
- A new fall 2 h after an episode ended: Task 5.
- A 4% higher low against a 6.5% round trip: Task 4.
- A new low in S5: Task 4.
- One outside buy in a quiet hour gives H5 0: Task 3.
- Module B's lifts taken out of p_out: Tasks 2 and 4.
- Young tokens at 2 h, at 23 h 59 min and 24 h, at 3 days (76 of 90 is 84.4: WAIT), and at 7 days: Tasks 5 and 6.
- A severe episode rejected at 120 min, not at 119: Task 5.
- A read 31 s old, and swaps behind: Tasks 6 and 8.
- No secret in logs, events or views: Tasks 8, 9 and 10.
- A restart: Tasks 5 and 8.
- HYPE/USD falls 30% while the token price in HYPE is flat, so no candidate: Module A reads only the pool's own price. It has no USD input, and Task 5's flat pool is the case.

**The V2.0 section 16 scenarios:**
- 16.1, launch day. Module A cannot open a candidate before 24 h. From 24 h the mark is 85 and the Timeframe is scaled by 100/90; from day 7 the mark is 80: Tasks 5, 6 and 9. The scores are off in the launch template: Task 11.
- 16.2, a quiet pool. No candidate: Task 5.
- 16.3, one 13% dump. No candidate: Task 5.
- 16.4, the broad sell-off:
  - p_out's 93.7: Task 2.
  - Health 85: Task 3.
  - Timeframe 80: Task 4.
  - Candidate 1 rejected for its floor miss, no re-entry at 11:28, and candidate 2 ELIGIBLE at 17:10: Task 5.
  - The `A_FLOOR_MISS_WAIT` variant: Task 5.
- 16.5 and 16.6. Their Module A parts are an open position and its exits, which are deferred. 16.6's pause holds the state: Task 5.

**Placeholder scan.**
- Every step has its own code. No step leaves work for later or points to another task's code instead.
- `Suite N/N.` in each commit is the count `npm test` prints, as the Global Constraints say. This plan gives deltas, not totals.

**Type consistency.** The names that cross task boundaries were checked:
- the `assess` input;
- the row's key order (Task 6, then Task 10's view);
- `state.moduleA` (Task 8, then Task 10);
- `createModuleAStep` and `maybeRun` (Tasks 8 and 9);
- `insertScore` and `scoresPage` (Tasks 7, 8 and 10);
- the enum lists (Tasks 5 and 6, then Task 10);
- `MODULE_A_NAMES` (Tasks 1 and 11);
- `costFloor`'s `{ f, block, qPlan, iBuy, iBuySource, rtc, k, floor }` (Task 3, then Tasks 6 and 10);
- `lastEnded`'s `{ id, endedSec, endMinute, low, triggerMinute, lowFinal }` (Task 5, then Tasks 6, 8 and 10);
- `sellerSpread(flow, T, minSwaps)` and `sellsOf({ …, excluded })` (Task 2, then Task 6);
- `assessSteps`, `unscored`, `MAX_SWAPS`, `PASSES` and `STALE_MS` (Task 6, then Task 8);
- `readPool`'s `seedLiquidity`, `seedTickLower` and `seedTickUpper` (Task 8's pool change, then its step).

**Order.** The suite passes after each task:
- Task 1 adds every name to `.env.example` at once, so the existing check that each setting the config reads is listed keeps passing.
- Tasks 2 to 7 add code that nothing calls yet. Task 2's one-line export change in `moduleBMetrics.js` adds names and removes none.
- Task 8 adds three fields to `readPool`'s return. The one existing test that compares the whole read gains the three fields, so it checks more than before, and the fake `poolView` defaults the seed range to 0.
- Task 9 is the first to start Module A, and it is off by default.
- Task 10 changes the status and the docs together, so `learningDocs.test.js`, which compares the whole status answer with the docs example, still passes.

## Requirements not placed in a task

- **The 14.1 row "a price window with a 51% data gap".** It needs `WINDOW_MAX_GAP_PCT` and the Montra API ingest (V2.0 7.5), and both are deferred. A1's nearest gate is `swaps_behind`: no score while the stored swaps are not whole.
- **The 14.1 severe rows' approval at 119 min, and the late approval at 121 min.** There is no approval command in A1, so a severe episode always times out at 120 min (Task 5). Approval, refusal and the audit are deferred.
- **The 14.1 SELL-OFF row's "Module A scores, buys nothing".** It holds by construction, since Module A has no buy path, and Task 9 shows A1 changes nothing with Module B's modes on. There is no SELL-OFF fixture for it.
- **16.4's Health 85, end to end.** It is 76 here, because H9 to H11 (9 points) cannot be read. Task 3 tests the 85 by feeding H9 to H11 in by hand, at the `healthScore` level.
- **16.4's tranches, slices and exits, and 16.2's open position.** They are deferred with 9.8 and 9.9.
- **The input time of each metric.** V2.0 asks each decision record to store every input with its time. A1 stores the minute (`t`), the block of the cost read, and the values. Every input is read at `t`, but the stored swaps' own times are not copied into the record.
- **The task text's base of 1,836 tests at `e0c7ff5`.** That does not match the repo: `feat/launch-day` is at `806eb4c`, and Module B's branch is ahead of it. So this plan gives per-task deltas only, 82 tests in all. Applied to a copy of `4876bb4`, the suite went from 1,901 to 1,983.

## Deferred

Not in this slice. Each needs its own plan:
- **Sizing (9.8)** beyond C_A, P, N1, N2, W and Q_plan:
  - q_impact, q_exit and the volume cap;
  - `A_TRANCHE2_MIN_GAP_MIN`, `A_ADD_MIN_PRICE_PCT`, `A_MAX_EXIT_IMPACT_PCT`, `A_MAX_VOLUME_PCT` and `A_TRANCHE_WINDOW_MIN`.
- **Exits (9.9):** the ladder, the stop, invalidation and the slices.
- **The later states:** OPEN, INVALIDATED, EXITING, STOPPED and CLOSED; arming; IN_FLIGHT.
- **Buying, on paper or live,** and Module B's gate on Module A (9.10, the modes).
- **The money:**
  - lots, the ledger, reservations and the treasury;
  - SEVERE approval and its refusal;
  - the audit log.
- **The wider platform:**
  - alerts and dashboards;
  - the registries and the launch time (the coverage start stands in);
  - multi-token, verification, the approved or active token;
  - the sell-route vetoes.
- **Montra API market data:**
  - the backfill;
  - H9 (outside-LP exit), H10 (fee or route changes) and H11 (Montra-wide context);
  - `A_CONTEXT_POOLS`, `WINDOW_MAX_GAP_PCT` and `INGEST_MAX_LAG_SEC`.
- **Storage and calibration:**
  - V2.0 13.2's `episodes` collection (A1 keeps the open episode in `state.moduleA`);
  - replay calibration of the bands (a new `scoreVersion`);
  - a retention limit on `module_scores`;
  - `A_HIGH_WINDOW_H` and `A_MAX_OPEN_EPISODES` as settings (fixed here at 24 h and one).
- **The opening price (V2.0 9.4's L1 for a young token).** It needs tick-to-price math on the seed range. A1 uses the first known close and marks S2 `short` (spec point 8).
- **A finer bound on the closes pass.** It is one pass of about 30 ms at 200,000 swaps. If a pool ever nears `MAX_SWAPS`, split it into chunks with a yield between them.
- **A real wallet registry and `COLD_RESERVE`.** A1's "our own" is the set `organicFilter` refuses (spec point 24); a cold wallet goes in `EXCLUDED_WALLETS`.

## Owner choices (with the defaults this plan uses)

1. **Launch day.** Module A is off: the launch template sets `A_SCORES=false`. If it is turned on, with `A_MIN_AGE_H` at 24, the scores show from the first minute, but no candidate opens in the first day.
2. **`A_CEILING_MAX_QUOTE`.** It is required with `A_SCORES=true`. The template sets 10, the pilot value. It caps only the sizes the scores read.
3. **`A_FLOOR_MISS_WAIT`.** False: a floor miss rejects the episode, as in V2.0's table.
4. **`A_FULL_AGE_DAYS`.** 7, and it can be set from 1 to 7. V2.0 fixes it in code.
5. **`A_MIN_AGE_H`.** 24. Anything lower departs from V2.0's "Required".
6. **`module_scores` retention.** Kept forever, like decisions: about 1,440 rows a day.
7. **"Our own".** Two answers, by use:
   - p_out takes out the trading wallet's buys only. Only those lifts are ours to remove; the owner's buys are not organic, but they moved the price that every buyer met.
   - `ownShare` and the trigger's rule 5 count the trading wallet, `EXCLUDED_WALLETS` (which always holds `OWNER_ADDRESS`) and the fee wallet: V2.0 7.1's registry (hot wallet, cold reserve, owner), as near as ELYMM has it.
8. **Counter-traders.** They count as organic, as in Module B.
9. **Pauses.** Any pause except Claude's holds the episode (block `paused`, no state change), and the clocks run on. A Claude pause changes nothing (V2.0 9.6: AI never changes a state).
10. **The ceiling.** `A_CEILING_PCT` is 25 and the pilot ceiling is 10, so the ceiling is the smaller of the two.
11. **Time budgets.** 20 s to compute and 20 s to record a minute (`budgetMs`, `recordBudgetMs`, constructor defaults, not settings). Stopping waits at most 45 s for the minute in flight.
12. **`MAX_SWAPS`.** 300,000 stored swaps in the 7-day read. Above it the minute is `unknown` (`too_many_swaps`) and nothing is computed. 200,000 swaps measured about 30 ms for the longest pass.
13. **A busy minute.** Skipped and logged once, not queued. The next minute re-reads the closes, so the episode's low misses nothing, and a clock that ran out ends the episode on that next minute.
14. **The i_buy cap.** `MAX_IMPACT_BPS`: the runtime `maxImpactBps` limit, else `config.limits.maxImpactBps` (100, so 1%). With no fitting probe the cap stands in, which makes RTC the most a buy may cost.
15. **A young token's Timeframe.** Out of S2 to S6's 90 points, scaled to 100 (V2.0 9.7's formula). An uncovered segment keeps its weight and scores 0, so a token's first hours score low rather than pass on a few segments.
16. **The minimum sample.** Module A's shares use Module B's `METRIC_MIN_SWAPS` (3); there is no `A_` setting for it.
