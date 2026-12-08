# ELYMM Module B Modes Implementation Plan (slice 1)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the candle strategy under Module B's seven modes (EMERGENCY, RISK, SELL-OFF, WARMUP, HIGH, LOW, NORMAL), worked out each minute from the last 30 minutes of organic flow and a volume baseline, behind one switch (`B_MODES`, off by default). Each mode only takes away or shrinks a trade the candle strategy would make.

**Architecture:**
- `src/engine/moduleBMetrics.js` and `src/engine/moduleB.js` are pure. The first reads the tape: the 30-minute inputs, V30's history and the baseline. The second turns those into a mode: the market's mode, the hold, the RISK groups, the trade-from time and the actions by mode.
- `src/agent/moduleBStep.js` runs on every tick, after the support step and before any decision. It keeps the coverage, the causes and the mode in memory, stores them in `state.moduleB` when they change, and hands the tick `{ mode, group, causes, buyFactor, sellFactor, tradeFromSec }`.
- `decideCandle` and the `state` risk check take that object as an optional `moduleB`. With `null` (modes off) they run today's code. With it, after every existing wait:
  - a side whose factor is 0 waits `buys_off` or `sells_off`;
  - a trade whose run began before `tradeFromSec` waits `missed_candles`;
  - a factor under 1 shrinks the size once, after every cap. The tick then checks the trade at its full size first, so a smaller trade never passes a check the full one fails.
- `GET /api/status`, the status event and each decision show the mode.

**Tech Stack:** Node.js ≥ 22, CommonJS, mongodb 6, express 4, `node --test`, mongodb-memory-server. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-08-module-a-b-design.md`, Version 2.0 ("spec §N"). It is 4,832 lines, so read only the sections a task cites.

## Global Constraints

**The hard lines (verbatim; every task holds them)**

> the bot never trades against the owner's wallets and never with itself; no trade in a quiet pool; no buy-back loop, QUIET_BUYS/UNWIND stay refused; AI may only shrink or pause, never raise or ease; volume is never a goal; bot and owner volume never count as organic; no existing check, cap or assertion is weakened or reordered to let more through. Modes only ever REMOVE or SHRINK trades the candle strategy would make.

What that means in code:
- A factor is never above 1. `actionsOf` clamps it, and `decideCandle` clamps it again.
- The new gate in `decideCandle` comes after every existing wait.
- The new check in the `state` risk check comes after the existing ones, and only adds a way to fail.
- `B_MODES=true` is refused with `QUIET_BUYS=true`, `UNWIND=true` or `SUPPORT_MODE_ALLOWED=true`, and unless `CANDLE_MIN_FLOW_QUOTE` (V2.0's `B_MIN_FLOW_HYPE`) is above 0, so every trade answers real flow. The tick also skips the quiet-buy and unwind paths while Module B is on.
- A trade a mode shrank is checked first at the size the candle strategy would trade with the modes off. A check that refuses that size refuses the trade.
- Organic flow leaves out the trading wallet, `EXCLUDED_WALLETS`, `OWNER_ADDRESS` and the fee wallet.

**Modes off changes nothing**
- `B_MODES` defaults to `false`. While it is off:
  - the step returns `moduleB: null`, writes nothing and emits nothing;
  - `decideCandle`, the checks and the decision signature run today's code.
- Task 6's golden test proves `decideCandle` answers byte for byte as it did at 965c7c2. It checks 400 fixed cases three ways: with `moduleB` left out, with `null`, and with a neutral one (NORMAL, both factors 1, no trade-from time).
- The existing suite (1822 tests at 965c7c2) passes after every task. No task changes or removes an existing assertion. Tasks only add tests, or add lines to an existing test.

**Spec values (verbatim)**

The modes, spec §8.2:

| Priority | Mode | Enters when | Leaves when |
|---|---|---|---|
| 1 | EMERGENCY | The token is in EMERGENCY (section 10.3) | The owner clears it |
| 2 | RISK | Any cause in the RISK table below | No cause for B_MODE_HOLD_MIN 5 min; owner causes need the owner |
| 3 | SELL-OFF | S1 or S2 | S1 and S2 false, and no new low for B_SELLOFF_EXIT_MIN 30 min |
| 4 | WARMUP | Age under B_WARMUP_AGE_H 6 h, or baseline not ready | Age 6 h or more and baseline ready |
| 5 | HIGH | H | H false |
| 6 | LOW | L1 or L2 | L1 and L2 false |
| 7 | NORMAL | No mode above matches | A mode above matches |

```
S1 = NS30 >= B_SELLOFF_NET_SELL_X x base              (3.0 x base)
     and sellers30 >= B_SELLOFF_MIN_SELLERS           (4 wallets)
     and runs30 >= B_SELLOFF_MIN_RED_RUNS             (3 runs)
S2 = p <= hi30 x (1 - B_SELLOFF_DROP_PCT/100)         (20% below the 30-min high)
     and I30 <= B_SELLOFF_IMBALANCE                   (-0.5)
H  = V30 >= B_HIGH_VOLUME_X x base                    (2.0 x base)
     and abs(I30) <= B_HIGH_MAX_IMBALANCE             (0.2)
L1 = V30 < B_LOW_VOLUME_X x base                      (0.8 x base)
     at every minute of the last B_LOW_HOLD_MIN       (30 min)
L2 = n30 < B_LOW_MIN_SWAPS                            (3 swaps)

episode low = lowest 1-minute close since SELL-OFF began
"no new low for 30 min" = the episode low is at least B_SELLOFF_EXIT_MIN old
```

- "A mode is held at least B_MODE_HOLD_MIN 5 min before a lower-priority mode may replace it. A higher-priority mode replaces it at once."
- "L1 must hold at every minute for B_LOW_HOLD_MIN 30 min."
- "SELL-OFF ends only after B_SELLOFF_EXIT_MIN 30 min with no new low."
- "A test that reads a NULL metric is not met. With n30 below 3, I30 is NULL, so H and S2 fail, and L2 makes the mode LOW. One large trade therefore never makes HIGH."
- "A NULL caused by missing data is a data-gate failure: RISK (section 7.5)."
- "Before the baseline is ready, base = BASELINE_FLOOR_HYPE 1 HYPE. S1 therefore still works during WARMUP."
- "When causes of both groups apply, Stop wins."
- Spec §8.9:
  - rule 1: "A mode is held at least B_MODE_HOLD_MIN 5 min unless a higher-priority mode replaces it. RISK ends only after 5 min with no cause, and SELL-OFF only after 30 min with no new low."
  - rule 3: "After EMERGENCY, RISK or SELL-OFF ends, a trade needs a trigger whose candles all closed after the mode ended. Missed candles are never traded late."
  - rule 5: "The mode, its start time, its causes, the SELL-OFF episode low and the current dump are stored and restored. Module B starts in RISK (cause: restart). It stays there until the gates pass and the 30-minute window is covered again."

The RISK causes this slice can see, from spec §8.2's RISK table:

| Cause | Group | Clears |
|---|---|---|
| A data gate at RISK | Stop | when the gate passes |
| Anti-snipe fee above the pool fee | Stop | when the buy fee is back to the pool fee |
| PAUSED for any cause | Stop | when the owner resumes |
| AI pause | Stop | when the pause ends (at most 120 min) |
| Market state manipulated or unknown | Stop | when it is neither |
| Restart | Stop | when gates pass and the 30-min window is covered |
| REDUCE_ONLY after the daily loss limit | Reduce-only | at 00:00 UTC |

Actions by mode, spec §8.3, with the owner's choice ("Owner choices" at the end):

| Mode | Buys | Sells | Size factor |
|---|---|---|---|
| EMERGENCY | No | No | - |
| RISK, Stop | No | No | - |
| RISK, Reduce-only | No | Yes, by the sell rule (section 8.5) | 1 |
| SELL-OFF | No | No | - (Module A evaluates) |
| WARMUP | Yes | Yes | B_WARMUP_SCALE_PCT 50% of shares and Module B caps |
| HIGH | No: no support needed | Yes | 1 |
| LOW | Yes, buy share × B_LOW_SHARE_SCALE_PCT 50% | Only at or above B_BAND_MAX_PCT 60% | Buys 0.5; sells 1 |
| NORMAL | Yes | Yes | 1 |

The owner's choice is built both ways:
- LOW buys are off by default (`B_LOW_SHARE_SCALE_PCT=0`); 50 is V2.0.
- HIGH makes no trade by default; `B_HIGH_SELLS=true` allows V2.0's sells.
- SELL-OFF has no buys and no sells either way.

The inputs, spec §7.3 and §8.2:
- "Imbalance I | (B - S) / (B + S) | ... | n ≥ METRIC_MIN_SWAPS 3 and B + S > 0; else NULL".
- "Swaps n | Count of qualifying swaps".
- "Net sellers | Traders with S_i > B_i and a qualifying sell".
- "Red runs | Maximal red sequences with organic NS > 0". "A red run cut by the window's start still counts."
- "hi30: highest 1-minute close"; "p: the last close".
- "A qualifying swap is an organic swap of at least METRIC_MIN_SWAP_HYPE 0.015 HYPE ... Counts of swaps, traders and sellers use qualifying swaps only. Volumes use every organic swap."

The baseline, spec §7.4:

```
bucket   30 min, starting at :00 or :30 UTC   (BASELINE_WINDOW_MIN 30 min, Required)
sample   organic volume V of one closed bucket, in HYPE (0 if no organic swap)
valid    the bucket is fully chain-covered
         and bucket start >= launch time + BASELINE_SKIP_H        (6 h)
         and bucket end   >  now - BASELINE_LOOKBACK_H            (72 h)
ready    number of valid samples >= BASELINE_MIN_SAMPLES          (24)
median   median of the valid samples
MAD      median of abs(sample - median)        (stored for display and calibration)
base     max(median, BASELINE_FLOOR_HYPE)      if ready           (floor 1 HYPE)
         BASELINE_FLOOR_HYPE                   if not ready
```

"A bucket that is not fully covered is skipped. It is never counted as 0."

The gates, spec §7.5:
- Read freshness: block at "Over STALE_MS 30,000 ms (Required)"; RISK at "Over STALE_RISK_SEC 300 s (Required)".
- Ingest health: block at "Over INGEST_MAX_LAG_SEC 30 s"; RISK at "Over STALE_RISK_SEC 300 s".
- Completeness: "A Module B mode input is NULL for lack of data".

The settings, spec §15. The middle column is this plan's env name.

| Setting (spec) | This plan's name | Default | Range |
|---|---|---|---|
| (new: the switch) | `B_MODES` | false | bool |
| B_WARMUP_AGE_H | same | 6 h | 6 h or more |
| B_WARMUP_SCALE_PCT | same | 50% | 0-100% |
| B_MODE_HOLD_MIN | same | 5 min | 1-30 min |
| B_SELLOFF_NET_SELL_X | same | 3.0x | above 1x |
| B_SELLOFF_MIN_SELLERS | same | 4 wallets | 2 or more |
| B_SELLOFF_MIN_RED_RUNS | same | 3 runs | 1 or more |
| B_SELLOFF_DROP_PCT | same | 20% | above 0 to 100% |
| B_SELLOFF_IMBALANCE | same | -0.5 | -1 to 0 |
| B_SELLOFF_EXIT_MIN | same | 30 min | 5 min or more |
| B_HIGH_VOLUME_X | same | 2.0x | above 1x |
| B_HIGH_MAX_IMBALANCE | same | 0.2 | 0 to 1 |
| (new: owner choice) | `B_HIGH_SELLS` | false | bool |
| B_LOW_VOLUME_X | same | 0.8x | 0 to 1x |
| B_LOW_HOLD_MIN | same | 30 min | 5 or more |
| B_LOW_MIN_SWAPS | same | 3 | 1 or more |
| B_LOW_SHARE_SCALE_PCT | same | 50% (owner default here: 0) | 0-100% |
| METRIC_MIN_SWAPS | same | 3 | 1 or more |
| BASELINE_WINDOW_MIN | fixed in code (1800 s) | 30 min | fixed |
| BASELINE_LOOKBACK_H | same | 72 h | 24-168 |
| BASELINE_SKIP_H | same | 6 h | 0 or more |
| BASELINE_MIN_SAMPLES | same | 24 | 12 or more |
| BASELINE_FLOOR_HYPE | `BASELINE_FLOOR_QUOTE` | 1 HYPE | above 0 |
| STALE_MS | the existing `stale_data` check (30 s) | 30,000 ms | fixed |
| STALE_RISK_SEC | same | 300 s | 60-300 |
| METRIC_MIN_SWAP_HYPE | the existing `OUTSIDE_SWAP_MIN_QUOTE` | 0.015 | 0 or more |
| B_MIN_FLOW_HYPE | the existing `CANDLE_MIN_FLOW_QUOTE` | 0.5 (config.js keeps 0, off; refused at 0 with `B_MODES=true`; the launch template sets 0.5) | above 0 with `B_MODES=true` |

**Runtime and libraries**
- Node.js ≥ 22 and CommonJS (`'use strict';` + `require`). No TypeScript, no build step, no new npm dependencies, and no change to `package.json`.
- Config comes only from `loadConfig(env)`, which is pure. Each new variable:
  - is parsed strictly: a bad value throws `ConfigError` `<NAME>: <why>`, naming the range;
  - is listed in `.env.example` with its default and a comment line, and in the README;
  - keeps `test/envExample.test.js` passing.
- Every repository function takes the MongoDB `Db` as its first argument.

**Safety**
- Nothing in this plan signs or sends a transaction, or loads a key.
- Tests never touch the network. `npm test` preloads `test/helpers/noNetwork.js`; a focused run is `node --test --import ./test/helpers/noNetwork.js <files>`. Never run `npm run check`: it calls real RPCs.
- Fail closed. Each of these counts against a trade:
  - an input that cannot be read is `null`, and a test that reads `null` is not met;
  - an unknown L1 reads as LOW;
  - in WARMUP, a mode under it that is not known turns both sides off;
  - inputs that cannot be read after the restart are RISK (`window_incomplete`);
  - a factor that is not a number is 0;
  - a trade a mode shrank must pass every check at its full size too;
  - a stored mode the API does not know shows as `null`.
- Log lines carry only enum values. Module B stores no free text.
- The agent alone writes `state.moduleB`. The server only reads it.

**Repo**
- Work in the worktree `.worktrees/feat-module-b-modes`, on branch `feat/module-b-modes`, made from `feat/launch-day` at 965c7c2.
- Commit after each task, in the repo's form: a `type(scope): plain sentence` subject, `- area: what changed` bullets, the line `Suite N/N.` with the count `npm test` just gave, then `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. Never push. Never commit `.env`, keystores or keys.
- Code comments cite the design as `V2.0 <section>`, for example `(V2.0 8.2)`.
- Every committed file has LF line endings: `git ls-files --eol <files>` must show `i/lf    w/lf` for each.
- The steps below are exact edits:
  - "Create `path`:" writes the block as the whole file.
  - "Append to `path`:" adds the block at the end of the file, after one blank line.
  - "Replace in `path`, this:" … "with this:" replaces a text that occurs exactly once in the file. If it does not match exactly once, stop and report it: the repo has moved.
- `npm test` ends with 0 failures after every task. Each task gives its expected test counts.

## Spec points this plan interprets

The spec leaves these open, or names things ELYMM does not have yet. Each is decided here, with the reason, and the tasks follow it.

1. **`B_MODES` is the master switch, default `false`.** The spec has no switch: Module B is part of V2.0. ELYMM runs today without it. Off, everything is today's code byte for byte (Task 6's golden test).
2. **The owner's choice is built both ways.** The defaults are V1.0: no LOW buys (`B_LOW_SHARE_SCALE_PCT=0`) and no HIGH trades (`B_HIGH_SELLS=false`). `50` and `true` give V2.0. SELL-OFF never trades in either.
3. **Organic flow is `organicFilter`'s:**
   - a swap whose trader is known;
   - not ours, by `ourAddress` or `ours: true`;
   - not in `excluded`: the owner's wallets, `OWNER_ADDRESS` and the fee wallet.

   Counter-traders stay in. The task defines organic that way, and they are real outside traders. V2.0's §7.1 would leave them out too; that waits for the registries (P1).
4. **n30 counts the transactions of qualifying swaps**, each swap at least `OUTSIDE_SWAP_MIN_QUOTE`. A transaction that swaps twice is one, as `outsideSwapsSince` already counts it. A swap with no transaction hash never counts. So one trade split in two never makes the imbalance known.
5. **LOW's sell edge is `CANDLE_HEAVY_TOKEN_PCT`.** V2.0 sells in LOW only at or above `B_BAND_MAX_PCT` of inventory. Module B's band (§8.6) is not built. The candle strategy's own heavy test stands in for it: the wallet's token share at or above `CANDLE_HEAVY_TOKEN_PCT`. Its default 100 never sells in LOW; the launch template sets 60, V2.0's value.
6. **One factor on the size.** The factor multiplies `min(maxTrade, flow)` once, after the limits and depth sizing. LOW's ×0.5 therefore also scales the cap, so a trade is never larger than V2.0's. C_B and Module B's caps (§8.7) are not built. The global limits stand in for them: `MAX_TRADE_PCT` of the capital, with the capital itself capped by `AI_MAX_CAPITAL_QUOTE` funding. A trade the factor shrank is checked at its full size first (point 24).
7. **The launch time and the token's age come from `coveredFrom`**: the first pool read with `B_MODES=true` (its block time plus one second), stored once. With the modes off the step stores nothing, so turning them on later starts the clock then. P1's `TokenLaunched` is not read yet, and the agent stores no start of its swap history (only the moving `ingestCursor`), so nothing older can stand in. Turning the modes on for a token that has traded for days therefore restarts WARMUP: about 18 h (`B_WARMUP_AGE_H` 6 h; the baseline skips `BASELINE_SKIP_H` 6 h and then needs 24 half-hour buckets), about 12 h with `BASELINE_SKIP_H=0`. A long WARMUP is not by itself conservative: WARMUP trades at half size where LOW or HIGH would not trade. Point 14 closes that: WARMUP never trades more than the mode under it.
8. **Renamed settings:**
   - `BASELINE_FLOOR_HYPE` is `BASELINE_FLOOR_QUOTE`: ELYMM names amounts in its quote unit.
   - `METRIC_MIN_SWAP_HYPE` is the existing `OUTSIDE_SWAP_MIN_QUOTE`, the same 0.015 with the same meaning.
   - `B_MIN_FLOW_HYPE` is the existing `CANDLE_MIN_FLOW_QUOTE`. Its config default stays 0 (off), so nothing changes with the modes off, but `B_MODES=true` is refused unless it is above 0 (point 18): V2.0 §8.1 defines "no trade in a quiet pool" by it. The launch template sets 0.5, V2.0's value. The wait it gives, `flow_too_small`, is V2.0's `below_min_flow` (§8.4 step 6, §14.1).
9. **Coverage is one interval, `[coveredFrom, coveredTo]`.** The ingest resumes from its stored cursor after a restart, so the stored swaps have no holes. `coveredTo` is the block time of the latest tick whose tape is complete. The 30-minute window `[m*60 − 1800, m*60)` is covered when this tick's tape is complete and `m*60 − 1800 ≥ coveredFrom`. Every swap of a covered window is stored, whether or not the agent was running then, so its candles are read from the swaps' prices, not only from the agent's own reads (point 23).
10. **The causes this slice raises.** All are Stop except `daily_loss`:
    - `restart`: from the process's start until the window is first covered;
    - `stale_data`: `nowMs` minus the last good read, or the age of the head block read, over `STALE_RISK_SEC`;
    - `swaps_behind`: the tape incomplete without a break for over `STALE_RISK_SEC`;
    - `window_incomplete`: the inputs could not be read after the restart cleared;
    - `anti_snipe`: the existing `anti_snipe` check fails for a buy;
    - `paused`: a pause by the operator, `barred`, `limits_corrupt` or the daily loss;
    - `daily_loss`: always beside `paused`, so in practice it is Stop;
    - `claude_pause`: `pauses.claude`, or Claude's `suggest.pause_minutes > 0`;
    - `state_manipulated` and `state_unknown`.

    EMERGENCY is `state.kill`. The ledger's REDUCE_ONLY (P2) is the only real Reduce-only cause, so the Reduce-only path is built and unit-tested but not reached in this slice.
11. **RISK ends `B_MODE_HOLD_MIN` after the first tick with no cause.** Module B starts in RISK on every process start, whatever mode it stopped in (§8.9 rule 5), and so goes through the same hold.
12. **The episode low's time is the start of its candle's minute.** That gives the spec's own example (§16.4): a low at 11:28 ends SELL-OFF at 11:58. Each mode is evaluated once a minute, for the minute that just closed, at the first covered tick of the next.
13. **"Candles all closed after the mode ended" becomes `tradeFromSec`.** It is the next minute start after the mode ended: `ceil(nowSec / 60) * 60`. A trade whose run (the candles that trigger it) began before it waits `missed_candles`. V2.0 names no wait for this, so the name is new. This is stricter than "closed after" by up to one minute.
14. **WARMUP outranks HIGH and LOW, but never trades more than they would.** WARMUP is the recorded mode, as the priority table says. `marketModeOf` also gives `below`, the mode the market would be in under WARMUP: `'high'` (H), `'low'` (L1 or L2) or `null` (NORMAL). In WARMUP each side's factor is the smaller of `B_WARMUP_SCALE_PCT` and that mode's factor (`actionsOf`). So under the owner's defaults WARMUP buys nothing while the pool reads LOW, and trades nothing while it reads HIGH, as after WARMUP. A `below` that is not one of the three is off. An unknown L1 (its 30 minutes of history not yet covered) reads as LOW, never NORMAL. A config refusal (`B_LOW_HOLD_MIN ≤ B_WARMUP_AGE_H × 60 − 30`) makes that unreachable once WARMUP ends. V2.0 lets WARMUP trade both sides at 50% whatever the market reads. That differs only where it is stricter, and the owner may ask for V2.0's way ("Owner choices", item 7).
15. **Funding, the gas top-up and the burn are not modes' business.** Modes only gate the candle strategy's trades.
16. **No durable mode history.** The current mode lives in `state.moduleB`. Its changes go to the `module_b` status events and the log, and each decision carries the mode it was made in. A `modes` collection is P6.
17. **The retired-name refusal (§15) is not adopted.** It would refuse the template's `CANDLE_*` names, which P3 renames.
18. **Config refusals:**
    - `B_MODES=true` beside `STRATEGY_MODE=band`, `QUIET_BUYS=true`, `UNWIND=true` or `SUPPORT_MODE_ALLOWED=true` (V2.0 §8.1 and §15 refuse the support overlay: Module B replaces it, and its fees would move the drawdown peak behind the kill);
    - `B_MODES=true` with `CANDLE_MIN_FLOW_QUOTE` at 0 (point 8);
    - `BASELINE_MIN_SAMPLES` over 2 × `BASELINE_LOOKBACK_H`, which could never be ready;
    - `B_LOW_HOLD_MIN` over `B_WARMUP_AGE_H × 60 − 30` (point 14).
19. **`decisionSig` appends the mode only when there is one.** A decision with modes off signs exactly as today, and a mode change writes a new decision.
20. **The `state` check checks the side's factor again.** This is defence in depth: a buy that somehow reached the checks in a mode with buys off still fails, naming the mode.
21. **Two clocks.** The inputs, the market's mode, the SELL-OFF exit and the trade-from time run on chain time (block times), as V2.0 §7 says. The causes and the hold run on the server clock (`nowMs`), as ELYMM's pauses and `stale_data` already do, so they move on a tick with no read too. A chain head more than `STALE_RISK_SEC` behind the server clock is itself a cause (`stale_data`), so outside RISK the two clocks agree within that.
22. **The gate comes after every existing wait.** `decideCandle` decides as today, `below_min_trade` on the full size included. Only then does it apply the factor and the trade-from time, and check the minimum again on the smaller size. So Module B never hides an existing wait: `owner_move`, `swaps_behind`, `own_move` and the rest are recorded as before. V2.0 puts the mode first. The trades blocked are the same; only the recorded reason differs.
23. **The modes read V2.0 §7.2's candles, not the candle strategy's.** `buildCandles` makes a minute with no price a gap (null), and the candle after a gap opens at its own first price. The agent's reads exist only for minutes it was running, and the ingest refills every swap of a downtime with its `priceAfter`. Read through that gap rule, the window just after a restart loses red candles and the 30-minute high, so S1 or S2 can miss a sell-off and let WARMUP or NORMAL buy. `windowInputs` builds its own 1-minute candles as §7.2 defines them:
    - the close is the last price in the minute, from a read's mid or a swap's `priceAfter`;
    - a minute with neither closes at the close before it, since only a swap moves a v4 pool's price and a covered minute has all its swaps;
    - the open is the close before it, and for the window's first minute the last price before the window.

    `decideCandle` keeps `buildCandles` and its gap waits unchanged.
24. **A trade Module B shrank is checked at its full size first.** §8.7 sizes with the factors, then checks the smaller trade. But `volume_share`, `price_impact`, `window_move`, `net_buy` and `balance` all refuse more as the size grows. So a check could refuse the candle strategy's full trade and pass its WARMUP half, and Module B would have added a trade. The hard line forbids that. `decideCandle` returns the size and reason it had before the factor (`full`). The tick quotes that full trade, and runs every check on it first. If any check refuses it, the decision is that block, at the full size, and nothing trades. Only then does it check the smaller trade, again with every check. Only a failing check carries an effect: the daily-loss pause or the drawdown kill, and neither depends on the size. So the tick applies the full check's effects when it blocks, and the second check's otherwise, as today.

## Shared shapes (every task uses these names exactly)

### `config.moduleB` (Task 1)

```js
moduleB: {
  on: false, warmupAgeH: 6, warmupScalePct: 50, holdMin: 5, selloffNetSellX: 3, selloffMinSellers: 4, selloffMinRedRuns: 3,
  selloffDropPct: 20, selloffImbalance: -0.5, selloffExitMin: 30, highVolumeX: 2, highMaxImbalance: 0.2, highSells: false,
  lowVolumeX: 0.8, lowHoldMin: 30, lowMinSwaps: 3, lowShareScalePct: 0, metricMinSwaps: 3, baselineLookbackH: 72,
  baselineSkipH: 6, baselineMinSamples: 24, baselineFloorQuote: 1, staleRiskSec: 300,
}
```

### The step's answer, `moduleB` (Task 7 makes it; Tasks 6, 8 read it)

```js
{ mode, group, causes, buyFactor, sellFactor, tradeFromSec }
// mode: one of MODES; group: 'stop' | 'reduce_only' in RISK, else null; causes: CAUSES, in that order
// buyFactor, sellFactor: 0 to 1; tradeFromSec: seconds (a minute start) or null. Frozen.
```

### `state.moduleB` (Task 7 writes it; Task 9 reads it)

```js
{
  coveredFrom,                 // the first read's block time + 1 (seconds) with B_MODES=true, stored once
  mode, since: Date, group, causes, tradeFromSec,
  market: { mode, minute, episode, below },   // the market's mode for minute `minute`; the SELL-OFF episode or null;
                                              // below: the mode under WARMUP, 'high', 'low' or null (NORMAL)
  baseline: { ready, samples, median, mad, base, bucketEnd },
  inputs: { at, v30, ns30, i30, n30, sellers30, runs30, hi30, p },   // `at`: the end of the minute read (seconds)
}
```

A SELL-OFF episode is `{ startSec, low, lowSec, lastMinute }`: when it began, its lowest close, the start of that close's minute, and the last minute it read.

### `src/engine/moduleBMetrics.js` (Tasks 2, 3)

- `windowInputs({ swaps, points, nowSec, ourAddress, excluded, minSwapQuote, metricMinSwaps })` → `{ minute, v30, b30, s30, ns30, n30, sellers30, i30, runs30, hi30, p, closes }` or `null`.
- `v30History({ swaps, nowSec, minutes, ourAddress, excluded })` → numbers, oldest first, or `null`.
- `baselineOf({ swaps, nowSec, coveredFrom, coveredTo, launchSec, ourAddress, excluded, settings })` → `{ ready, samples, median, mad, base, bucketEnd }`.
- `medianOf(values)`, `WINDOW_SEC` (1800), `BUCKET_SEC` (1800).

### `src/engine/moduleB.js` (Tasks 4, 5)

- `MODES`, `MARKET_MODES`, `STOP_MODES`, `CAUSES`, `REDUCE_ONLY`, `RISK_GROUPS`.
- `marketModeOf({ inputs, base, baselineReady, ageSec, l1, episode, settings })` → `{ mode, episode, below }`.
- `riskGroupOf(causes)` → `'stop' | 'reduce_only' | null`.
- `desiredMode({ killed, causes, prevMode, clearSinceMs, marketMode, nowMs, holdMs })` → a mode.
- `nextMode({ prev, desired, nowMs, holdMs })` → `{ mode, sinceMs }`.
- `tradeFromOf({ from, to, nowSec, tradeFromSec })` → seconds or `null`.
- `actionsOf({ mode, group, settings, heavyTokenPct, tokenValueShare, below })` → `{ buyFactor, sellFactor }`.

### Events and views (Task 9)

- `GET /api/status` → `moduleB`: `{ on, mode, group, causes, since, tradeFrom, baseline, inputs }`. The status event carries the same.
- Each decision → `moduleB`: `{ mode, group, causes }`, or `null`.
- A `status` event with `reason: 'module_b'` means the mode or the RISK group changed, or the agent started with `B_MODES=true`.

## File structure

| File | Responsibility | Task |
| --- | --- | --- |
| `src/config.js`, `.env.example` | the 23 settings, the refusals | 1 |
| `src/market/metrics.js` | `organicFilter`; `withOutsideFlow` built on it | 2 |
| `src/engine/moduleBMetrics.js` (new) | pure: the 30-minute inputs, V30's history, the baseline | 2, 3 |
| `src/engine/moduleB.js` (new) | pure: the market's mode, the hold, RISK's groups, the trade-from time, the actions | 4, 5 |
| `test/helpers/candleCorpus.js`, `test/fixtures/candleSignal.golden.json` (new) | 400 fixed `decideCandle` cases and their answers at 965c7c2 | 6 |
| `src/engine/candleSignal.js` | `decideCandle(..., moduleB)`: the gate, the factor, the trade-from time | 6 |
| `src/risk/checks.js`, `src/agent/checkContext.js` | the `state` check reads `moduleB`; `checkProposal(..., moduleB)`; `decisionSig` | 6, 8 |
| `src/agent/moduleBStep.js` (new) | coverage, causes, the mode on each tick, `state.moduleB`, the status event | 7 |
| `src/agent/tick.js` | wiring: the step, the decision field, `decideCandle` and the checks | 8 |
| `src/api/serialize.js`, `docs/API.md` | `moduleB` in the status, the status event and the decisions | 9 |
| `README.md`, `deploy/launch-token.env.example` | how it works; the launch template keeps it off | 10 |

## Task order

| Task | Title | Suite after |
| --- | --- | --- |
| 1 | Module B settings | 1826 |
| 2 | Organic flow and the 30-minute inputs | 1834 |
| 3 | The volume baseline | 1837 |
| 4 | The market's mode | 1845 |
| 5 | The hold, RISK's groups, the trade-from time and the actions | 1852 |
| 6 | `decideCandle` and the `state` check take the actions | 1861 |
| 7 | The Module B step | 1868 |
| 8 | Module B in the tick | 1874 |
| 9 | The status, the status event and the decisions show the mode | 1880 |
| 10 | The README and the launch template | 1882 |

Each task depends on the ones before it. The base suite is 1822 tests, all passing.

## Tasks

### Task 1: Module B settings

**Spec:** §8.2 (the tests' values), §7.4 (the baseline's), §7.5 (`STALE_RISK_SEC`), §15 (defaults and ranges).

**Files:**
- Modify: `src/config.js` (a `moduleB` block after `unwind`; the refusals after the UNWIND refusal)
- Modify: `.env.example` (a Module B block after `OUTSIDE_SWAP_MIN_QUOTE`)
- Test: `src/config.test.js` (append 3), `test/envExample.test.js` (append 1)

**Interfaces:**
- Consumes: `reader` in `src/config.js` (`r.bool`, `r.num` with `{ gt, min, max }` and `INT(min, max)`), `PCT`, `fail`.
- Produces: `config.moduleB`, exactly the shape in "Shared shapes", deep-frozen with the rest of the config. `MODULE_B_NAMES` in `test/envExample.test.js` (Task 10 reads it).

**Modes off:** `on` defaults to `false`, and nothing reads `config.moduleB` yet. `.env.example` with its blanks filled still equals the defaults (`test/envExample.test.js`).

- [ ] **Step 1: Write the failing tests**

Append to `src/config.test.js`:

```js
// ---- Module B modes (Module B plan, Task 1; V2.0 8.2, 7.4, 7.5, 15) ----
const MODULE_B_DEFAULTS = {
  on: false, warmupAgeH: 6, warmupScalePct: 50, holdMin: 5, selloffNetSellX: 3, selloffMinSellers: 4, selloffMinRedRuns: 3,
  selloffDropPct: 20, selloffImbalance: -0.5, selloffExitMin: 30, highVolumeX: 2, highMaxImbalance: 0.2, highSells: false,
  lowVolumeX: 0.8, lowHoldMin: 30, lowMinSwaps: 3, lowShareScalePct: 0, metricMinSwaps: 3, baselineLookbackH: 72,
  baselineSkipH: 6, baselineMinSamples: 24, baselineFloorQuote: 1, staleRiskSec: 300,
};

test('Module B: off by default, with the design values and the owner\'s two defaults; each setting is read', () => {
  const c = load();
  assert.deepEqual({ ...c.moduleB }, MODULE_B_DEFAULTS);
  assert.ok(Object.isFrozen(c.moduleB));
  const on = load({
    B_MODES: 'true', B_WARMUP_AGE_H: '7', B_WARMUP_SCALE_PCT: '40', B_MODE_HOLD_MIN: '10', B_SELLOFF_NET_SELL_X: '2.5',
    B_SELLOFF_MIN_SELLERS: '5', B_SELLOFF_MIN_RED_RUNS: '2', B_SELLOFF_DROP_PCT: '15', B_SELLOFF_IMBALANCE: '-0.4', B_SELLOFF_EXIT_MIN: '20',
    B_HIGH_VOLUME_X: '3', B_HIGH_MAX_IMBALANCE: '0.1', B_HIGH_SELLS: 'true', B_LOW_VOLUME_X: '0.5', B_LOW_HOLD_MIN: '20', B_LOW_MIN_SWAPS: '4',
    B_LOW_SHARE_SCALE_PCT: '50', METRIC_MIN_SWAPS: '2', BASELINE_LOOKBACK_H: '48', BASELINE_SKIP_H: '0', BASELINE_MIN_SAMPLES: '12',
    BASELINE_FLOOR_QUOTE: '0.5', STALE_RISK_SEC: '120', CANDLE_MIN_FLOW_QUOTE: '0.5',
  });
  assert.deepEqual({ ...on.moduleB }, {
    on: true, warmupAgeH: 7, warmupScalePct: 40, holdMin: 10, selloffNetSellX: 2.5, selloffMinSellers: 5, selloffMinRedRuns: 2,
    selloffDropPct: 15, selloffImbalance: -0.4, selloffExitMin: 20, highVolumeX: 3, highMaxImbalance: 0.1, highSells: true,
    lowVolumeX: 0.5, lowHoldMin: 20, lowMinSwaps: 4, lowShareScalePct: 50, metricMinSwaps: 2, baselineLookbackH: 48,
    baselineSkipH: 0, baselineMinSamples: 12, baselineFloorQuote: 0.5, staleRiskSec: 120,
  });
});

test('Module B: a value out of its range stops the start, naming the setting and the range', () => {
  for (const [over, re] of [
    [{ B_MODES: 'yes please' }, /^ConfigError: B_MODES: must be true or false, got "yes please"$/],
    [{ B_WARMUP_AGE_H: '5' }, /^ConfigError: B_WARMUP_AGE_H: must be at least 6, got 5$/],
    [{ B_WARMUP_SCALE_PCT: '101' }, /^ConfigError: B_WARMUP_SCALE_PCT: must be between 0 and 100, got 101$/],
    [{ B_MODE_HOLD_MIN: '31' }, /^ConfigError: B_MODE_HOLD_MIN: must be between 1 and 30, got 31$/],
    [{ B_MODE_HOLD_MIN: '2.5' }, /^ConfigError: B_MODE_HOLD_MIN: must be a whole number, got 2.5$/],
    [{ B_SELLOFF_NET_SELL_X: '1' }, /^ConfigError: B_SELLOFF_NET_SELL_X: must be above 1, got 1$/],
    [{ B_SELLOFF_MIN_SELLERS: '1' }, /^ConfigError: B_SELLOFF_MIN_SELLERS: must be at least 2, got 1$/],
    [{ B_SELLOFF_MIN_RED_RUNS: '0' }, /^ConfigError: B_SELLOFF_MIN_RED_RUNS: must be at least 1, got 0$/],
    [{ B_SELLOFF_DROP_PCT: '0' }, /^ConfigError: B_SELLOFF_DROP_PCT: must be above 0 and at most 100, got 0$/],
    [{ B_SELLOFF_IMBALANCE: '0.1' }, /^ConfigError: B_SELLOFF_IMBALANCE: must be between -1 and 0, got 0.1$/],
    [{ B_SELLOFF_EXIT_MIN: '4' }, /^ConfigError: B_SELLOFF_EXIT_MIN: must be at least 5, got 4$/],
    [{ B_HIGH_VOLUME_X: '1' }, /^ConfigError: B_HIGH_VOLUME_X: must be above 1, got 1$/],
    [{ B_HIGH_MAX_IMBALANCE: '1.5' }, /^ConfigError: B_HIGH_MAX_IMBALANCE: must be between 0 and 1, got 1.5$/],
    [{ B_HIGH_SELLS: 'maybe' }, /^ConfigError: B_HIGH_SELLS: must be true or false, got "maybe"$/],
    [{ B_LOW_VOLUME_X: '1.2' }, /^ConfigError: B_LOW_VOLUME_X: must be between 0 and 1, got 1.2$/],
    [{ B_LOW_HOLD_MIN: '4' }, /^ConfigError: B_LOW_HOLD_MIN: must be at least 5, got 4$/],
    [{ B_LOW_MIN_SWAPS: '0' }, /^ConfigError: B_LOW_MIN_SWAPS: must be at least 1, got 0$/],
    [{ B_LOW_SHARE_SCALE_PCT: '-1' }, /^ConfigError: B_LOW_SHARE_SCALE_PCT: must be between 0 and 100, got -1$/],
    [{ METRIC_MIN_SWAPS: '0' }, /^ConfigError: METRIC_MIN_SWAPS: must be at least 1, got 0$/],
    [{ BASELINE_LOOKBACK_H: '23' }, /^ConfigError: BASELINE_LOOKBACK_H: must be between 24 and 168, got 23$/],
    [{ BASELINE_LOOKBACK_H: '169' }, /^ConfigError: BASELINE_LOOKBACK_H: must be between 24 and 168, got 169$/],
    [{ BASELINE_SKIP_H: '-1' }, /^ConfigError: BASELINE_SKIP_H: must be at least 0, got -1$/],
    [{ BASELINE_MIN_SAMPLES: '11' }, /^ConfigError: BASELINE_MIN_SAMPLES: must be at least 12, got 11$/],
    [{ BASELINE_FLOOR_QUOTE: '0' }, /^ConfigError: BASELINE_FLOOR_QUOTE: must be above 0, got 0$/],
    [{ STALE_RISK_SEC: '59' }, /^ConfigError: STALE_RISK_SEC: must be between 60 and 300, got 59$/],
    [{ STALE_RISK_SEC: '301' }, /^ConfigError: STALE_RISK_SEC: must be between 60 and 300, got 301$/],
  ]) throwsFor(over, re);
});

test('Module B: refused beside the band strategy, quiet buys, the unwind or the support overlay, or with no flow minimum; and with settings that cannot both hold', () => {
  throwsFor({ B_MODES: 'true', STRATEGY_MODE: 'band' }, /^ConfigError: B_MODES: needs STRATEGY_MODE=candle: the modes act on the candle strategy's trades$/);
  throwsFor({ B_MODES: 'true', QUIET_BUYS: 'true' }, /^ConfigError: B_MODES: cannot be true together with QUIET_BUYS=true: no trade in a quiet pool$/);
  throwsFor({ B_MODES: 'true', UNWIND: 'true' }, /^ConfigError: B_MODES: cannot be true together with UNWIND=true: no trade in a quiet pool$/);
  throwsFor({ B_MODES: 'true', SUPPORT_MODE_ALLOWED: 'true' }, /^ConfigError: B_MODES: cannot be true together with SUPPORT_MODE_ALLOWED=true: Module B replaces the support overlay$/);
  // V2.0 8.1: every trade needs organic flow of at least B_MIN_FLOW_HYPE 0.5. Its stand-in,
  // CANDLE_MIN_FLOW_QUOTE, defaults to 0 (off), so the modes refuse to start without it.
  throwsFor({ B_MODES: 'true' }, /^ConfigError: B_MODES: needs CANDLE_MIN_FLOW_QUOTE above 0 \(design B_MIN_FLOW_HYPE, 0\.5\): no trade in a quiet pool$/);
  assert.equal(load({ B_MODES: 'true', CANDLE_MIN_FLOW_QUOTE: '0.5' }).moduleB.on, true);
  // With the modes off, each still loads as before.
  assert.equal(load({ STRATEGY_MODE: 'band' }).moduleB.on, false);
  assert.equal(load({ QUIET_BUYS: 'true' }).quiet.enabled, true);
  assert.equal(load({ UNWIND: 'true' }).unwind.enabled, true);
  assert.equal(load({ SUPPORT_MODE_ALLOWED: 'true' }).support.allowed, true);
  assert.equal(load().candle.minFlowQuote, 0);
  throwsFor({ BASELINE_LOOKBACK_H: '24', BASELINE_MIN_SAMPLES: '49' }, /^ConfigError: BASELINE_MIN_SAMPLES: must be at most 2 x BASELINE_LOOKBACK_H \(48\): a lookback holds 2 samples an hour, got 49$/);
  assert.equal(load({ BASELINE_LOOKBACK_H: '24', BASELINE_MIN_SAMPLES: '48' }).moduleB.baselineMinSamples, 48);
  throwsFor({ B_WARMUP_AGE_H: '6', B_LOW_HOLD_MIN: '331' }, /^ConfigError: B_LOW_HOLD_MIN: must be at most B_WARMUP_AGE_H x 60 - 30 \(330\): LOW's history must be covered when WARMUP ends, got 331$/);
  assert.equal(load({ B_WARMUP_AGE_H: '7', B_LOW_HOLD_MIN: '331' }).moduleB.lowHoldMin, 331);
});
```

Append to `test/envExample.test.js`:

```js
// Module B (Module B plan, Task 1): the 23 settings it reads. Task 10 checks the README names each.
const MODULE_B_NAMES = [
  'B_MODES', 'B_WARMUP_AGE_H', 'B_WARMUP_SCALE_PCT', 'B_MODE_HOLD_MIN', 'B_SELLOFF_NET_SELL_X', 'B_SELLOFF_MIN_SELLERS',
  'B_SELLOFF_MIN_RED_RUNS', 'B_SELLOFF_DROP_PCT', 'B_SELLOFF_IMBALANCE', 'B_SELLOFF_EXIT_MIN', 'B_HIGH_VOLUME_X',
  'B_HIGH_MAX_IMBALANCE', 'B_HIGH_SELLS', 'B_LOW_VOLUME_X', 'B_LOW_HOLD_MIN', 'B_LOW_MIN_SWAPS', 'B_LOW_SHARE_SCALE_PCT',
  'METRIC_MIN_SWAPS', 'BASELINE_LOOKBACK_H', 'BASELINE_SKIP_H', 'BASELINE_MIN_SAMPLES', 'BASELINE_FLOOR_QUOTE', 'STALE_RISK_SEC',
];

test('.env.example lists the Module B settings, the modes off and the owner\'s two defaults, with a comment on each', () => {
  assert.equal(example.B_MODES, 'false');
  assert.equal(example.B_LOW_SHARE_SCALE_PCT, '0');
  assert.equal(example.B_HIGH_SELLS, 'false');
  const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const name of MODULE_B_NAMES) assert.match(text, new RegExp(`^# .*\\n${name}=`, 'm'), `${name} has a comment line above it`);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/config.test.js test/envExample.test.js`
Expected: FAIL. `ℹ tests 53`, `ℹ fail 4`. The defaults test fails its `deepEqual` (`c.moduleB` is undefined, so `{ ...c.moduleB }` is `{}`). The range and refusal tests fail with "Missing expected exception". The `.env.example` test fails on `example.B_MODES` (undefined).

- [ ] **Step 3: Write the settings**

Replace in `src/config.js`, this:

```js
      sliceMaxPct: r.num('UNWIND_SLICE_MAX_PCT', 5, PCT),
    },
    intel: {
```

with this:

```js
      sliceMaxPct: r.num('UNWIND_SLICE_MAX_PCT', 5, PCT),
    },
    // Module B's modes (Module B plan; V2.0 8.2, 7.4, 7.5, 15), candle mode only: off unless
    // B_MODES=true. Each mode only takes away or shrinks a trade the candle strategy would make.
    // B_LOW_SHARE_SCALE_PCT and B_HIGH_SELLS are the owner's choice: 0 and false (no LOW buys, no
    // HIGH trades, design V1.0) by default; 50 and true are design V2.0.
    moduleB: {
      on: r.bool('B_MODES', false),
      warmupAgeH: r.num('B_WARMUP_AGE_H', 6, { min: 6 }),
      warmupScalePct: r.num('B_WARMUP_SCALE_PCT', 50, { min: 0, max: 100 }),
      holdMin: r.num('B_MODE_HOLD_MIN', 5, INT(1, 30)),
      selloffNetSellX: r.num('B_SELLOFF_NET_SELL_X', 3, { gt: 1 }),
      selloffMinSellers: r.num('B_SELLOFF_MIN_SELLERS', 4, INT(2)),
      selloffMinRedRuns: r.num('B_SELLOFF_MIN_RED_RUNS', 3, INT(1)),
      selloffDropPct: r.num('B_SELLOFF_DROP_PCT', 20, PCT),
      selloffImbalance: r.num('B_SELLOFF_IMBALANCE', -0.5, { min: -1, max: 0 }),
      selloffExitMin: r.num('B_SELLOFF_EXIT_MIN', 30, INT(5)),
      highVolumeX: r.num('B_HIGH_VOLUME_X', 2, { gt: 1 }),
      highMaxImbalance: r.num('B_HIGH_MAX_IMBALANCE', 0.2, { min: 0, max: 1 }),
      highSells: r.bool('B_HIGH_SELLS', false),
      lowVolumeX: r.num('B_LOW_VOLUME_X', 0.8, { min: 0, max: 1 }),
      lowHoldMin: r.num('B_LOW_HOLD_MIN', 30, INT(5)),
      lowMinSwaps: r.num('B_LOW_MIN_SWAPS', 3, INT(1)),
      lowShareScalePct: r.num('B_LOW_SHARE_SCALE_PCT', 0, { min: 0, max: 100 }),
      metricMinSwaps: r.num('METRIC_MIN_SWAPS', 3, INT(1)),
      baselineLookbackH: r.num('BASELINE_LOOKBACK_H', 72, INT(24, 168)),
      baselineSkipH: r.num('BASELINE_SKIP_H', 6, { min: 0 }),
      baselineMinSamples: r.num('BASELINE_MIN_SAMPLES', 24, INT(12)),
      baselineFloorQuote: r.num('BASELINE_FLOOR_QUOTE', 1, { gt: 0 }),
      staleRiskSec: r.num('STALE_RISK_SEC', 300, INT(60, 300)),
    },
    intel: {
```

Replace in `src/config.js`, this:

```js
  if (config.quiet.enabled && config.unwind.enabled) fail('UNWIND', 'cannot be true together with QUIET_BUYS=true: switch one of them off');
```

with this:

```js
  if (config.quiet.enabled && config.unwind.enabled) fail('UNWIND', 'cannot be true together with QUIET_BUYS=true: switch one of them off');
  // Module B acts on the candle strategy's trades only, never beside a trade made in a quiet pool
  // or the support overlay it replaces (V2.0 8.1), and every trade answers organic flow of at
  // least CANDLE_MIN_FLOW_QUOTE (V2.0's B_MIN_FLOW_HYPE, above 0). Its baseline must be able to get
  // ready inside its lookback, and LOW's 30 minutes of history must be covered by the time WARMUP ends.
  const mb = config.moduleB;
  if (mb.on && config.strategyMode !== 'candle') fail('B_MODES', 'needs STRATEGY_MODE=candle: the modes act on the candle strategy\'s trades');
  if (mb.on && config.quiet.enabled) fail('B_MODES', 'cannot be true together with QUIET_BUYS=true: no trade in a quiet pool');
  if (mb.on && config.unwind.enabled) fail('B_MODES', 'cannot be true together with UNWIND=true: no trade in a quiet pool');
  if (mb.on && config.support.allowed) fail('B_MODES', 'cannot be true together with SUPPORT_MODE_ALLOWED=true: Module B replaces the support overlay');
  if (mb.on && !(config.candle.minFlowQuote > 0)) fail('B_MODES', 'needs CANDLE_MIN_FLOW_QUOTE above 0 (design B_MIN_FLOW_HYPE, 0.5): no trade in a quiet pool');
  if (mb.baselineMinSamples > 2 * mb.baselineLookbackH) {
    fail('BASELINE_MIN_SAMPLES', `must be at most 2 x BASELINE_LOOKBACK_H (${2 * mb.baselineLookbackH}): a lookback holds 2 samples an hour, got ${mb.baselineMinSamples}`);
  }
  if (mb.lowHoldMin > mb.warmupAgeH * 60 - 30) {
    fail('B_LOW_HOLD_MIN', `must be at most B_WARMUP_AGE_H x 60 - 30 (${mb.warmupAgeH * 60 - 30}): LOW's history must be covered when WARMUP ends, got ${mb.lowHoldMin}`);
  }
```

Replace in `.env.example`, this:

```
OUTSIDE_TRADES_BETWEEN=1
OUTSIDE_SWAP_MIN_QUOTE=0.015
```

with this:

```
OUTSIDE_TRADES_BETWEEN=1
OUTSIDE_SWAP_MIN_QUOTE=0.015

# --- Module B modes (candle mode): each mode only takes away or shrinks a trade. README, "Module B modes" ---
# true: each candle trade follows Module B's mode. Needs STRATEGY_MODE=candle and CANDLE_MIN_FLOW_QUOTE above 0 (0.5 is the design's); refused with QUIET_BUYS, UNWIND or SUPPORT_MODE_ALLOWED.
B_MODES=false
# WARMUP lasts at least this many hours from the first pool read with B_MODES=true (6 or more).
B_WARMUP_AGE_H=6
# In WARMUP, trades at this % of their size (0 to 100).
B_WARMUP_SCALE_PCT=50
# A mode is held this many minutes before a lower one replaces it; RISK ends this long after its last cause (1 to 30).
B_MODE_HOLD_MIN=5
# SELL-OFF test S1: organic net selling over 30 min of at least this many times the baseline (above 1),
B_SELLOFF_NET_SELL_X=3
# from at least this many net-selling wallets (2 or more),
B_SELLOFF_MIN_SELLERS=4
# in at least this many red-candle runs (1 or more).
B_SELLOFF_MIN_RED_RUNS=3
# SELL-OFF test S2: the last close this % or more under the 30-min high (above 0, at most 100),
B_SELLOFF_DROP_PCT=20
# with the 30-min imbalance at or under this (-1 to 0).
B_SELLOFF_IMBALANCE=-0.5
# SELL-OFF ends once S1 and S2 are false and its lowest close is this many minutes old (5 or more).
B_SELLOFF_EXIT_MIN=30
# HIGH: organic volume over 30 min of at least this many times the baseline (above 1),
B_HIGH_VOLUME_X=2
# with the imbalance within plus or minus this (0 to 1).
B_HIGH_MAX_IMBALANCE=0.2
# In HIGH: false, no trade (design V1.0, the owner's default); true, sells into the buying (design V2.0).
B_HIGH_SELLS=false
# LOW test L1: organic volume under this many times the baseline (0 to 1),
B_LOW_VOLUME_X=0.8
# at every minute for this many minutes (5 or more).
B_LOW_HOLD_MIN=30
# LOW test L2: fewer qualifying swaps than this in 30 min (1 or more).
B_LOW_MIN_SWAPS=3
# In LOW, buys at this % of their size: 0, none (design V1.0, the owner's default); 50, design V2.0.
B_LOW_SHARE_SCALE_PCT=0
# The 30-min imbalance needs this many qualifying swaps; with fewer it is unknown (1 or more).
METRIC_MIN_SWAPS=3
# The baseline: the median organic volume of the 30-min buckets of the last this many hours (24 to 168),
BASELINE_LOOKBACK_H=72
# skipping this many hours after the first pool read with B_MODES=true (0 or more),
BASELINE_SKIP_H=6
# ready with at least this many buckets (12 or more, at most 2 x BASELINE_LOOKBACK_H).
BASELINE_MIN_SAMPLES=24
# The baseline's floor, in quote units (above 0): the base until it is ready, and never under it after.
BASELINE_FLOOR_QUOTE=1
# RISK once the pool read, the head block it read, or the stored swaps stay this many seconds behind (60 to 300).
STALE_RISK_SEC=300
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/config.test.js test/envExample.test.js`
Expected: `ℹ tests 53`, `ℹ pass 53`, `ℹ fail 0`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1826`, `ℹ pass 1826`, `ℹ fail 0`. Every existing test passes unchanged, which shows the defaults change nothing.

- [ ] **Step 6: Commit**

```bash
git add src/config.js src/config.test.js .env.example test/envExample.test.js
git ls-files --eol src/config.js src/config.test.js .env.example test/envExample.test.js
git commit -F - <<'EOF'
feat(module-b): the settings, off by default

- config: config.moduleB reads B_MODES (default false) and the 22 mode and
  baseline settings with V2.0's ranges. The owner's defaults: no LOW buys,
  no HIGH trades.
- config: B_MODES is refused beside the band strategy, QUIET_BUYS, UNWIND
  or SUPPORT_MODE_ALLOWED, and with CANDLE_MIN_FLOW_QUOTE at 0; a baseline
  that could never be ready and a LOW hold longer than WARMUP are refused.
- .env.example: the 23 settings, each with a comment line.

Suite 1826/1826.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: each of the four lines starts `i/lf    w/lf`.

---

### Task 2: Organic flow and the 30-minute inputs

**Spec:** §7.1 (organic, qualifying swaps), §7.3 (V, B, S, NS, n, net sellers, I, red runs, the close and the high; the NULL rules), §8.2 (the inputs list).

**Files:**
- Modify: `src/market/metrics.js` (add `organicFilter`; `withOutsideFlow` uses it; export it)
- Create: `src/engine/moduleBMetrics.js`
- Test: `src/engine/moduleBMetrics.test.js` (new, 7 tests); `src/market/metrics.test.js` (append 1)

**Interfaces:**
- Consumes: `addressSet` (`src/market/outside.js`, through `metrics.js`); `MINUTE` (`src/engine/candles.js`). `windowInputs` builds its own V2.0 §7.2 candles ("Spec points" 23); `buildCandles` stays the candle strategy's, unchanged.
- Produces:
  - `organicFilter({ ourAddress, excluded })` → `(swap) => boolean`, or `null` when `excluded` is not a list of addresses.
  - `windowInputs({ swaps, points, nowSec, ourAddress, excluded, minSwapQuote, metricMinSwaps })` → `{ minute, v30, b30, s30, ns30, n30, sellers30, i30, runs30, hi30, p, closes }` or `null`. `closes` is `[{ minute, close }]`, 30 long, oldest first.
  - `v30History({ swaps, nowSec, minutes, ourAddress, excluded })` → `minutes` numbers, oldest first, or `null`.
  - `WINDOW_SEC`, `BUCKET_SEC` (both 1800).

**Modes off:** `withOutsideFlow` answers exactly as before: its 13 tests pass unchanged. The new module is required by nothing yet.

- [ ] **Step 1: Write the failing tests**

Append to `src/market/metrics.test.js`:

```js
test('organicFilter: a known trader who is neither us nor an excluded wallet; a bad list is unknown (Module B plan, Task 2)', () => {
  const { organicFilter } = require('./metrics');
  const OWNER = '0x00000000000000000000000000000000000000Dd';
  const organic = organicFilter({ ourAddress: US, excluded: [OWNER] });
  assert.equal(organic(swap(10, 'buy', 1, A)), true);
  assert.equal(organic(swap(10, 'sell', 1, `0x${B.slice(2).toUpperCase()}`)), true, 'in any case');
  assert.equal(organic(swap(10, 'buy', 1, US)), false, 'our address');
  assert.equal(organic(swap(10, 'buy', 1, B, { ours: true })), false, 'a swap marked ours');
  assert.equal(organic(swap(10, 'buy', 1, OWNER.toLowerCase())), false, 'an excluded wallet');
  assert.equal(organic(swap(10, 'buy', 1, null)), false, 'no trader');
  assert.equal(organic(swap(10, 'buy', 1, 7)), false, 'a trader that is not an address');
  assert.equal(organicFilter({ ourAddress: US, excluded: 'not a list' }), null);
  assert.equal(organicFilter({ excluded: [''] }), null);
  assert.equal(organicFilter()(swap(10, 'buy', 1, US)), true, 'no address of ours given: only `ours` marks a swap');
});
```

Create `src/engine/moduleBMetrics.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { windowInputs, v30History } = require('./moduleBMetrics');

// Module B's 30-minute inputs (Module B plan, Task 2; V2.0 7.3, 8.2).
const T = 1_800_000_000; // a minute start, and a :00 bucket start
const NOW = T + 30; // 30 s into minute T/60: the window is [T - 1800, T)
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const C = '0x00000000000000000000000000000000000000c3';
const E = '0x00000000000000000000000000000000000000f6';
const US = '0x00000000000000000000000000000000000000d4';
const OWNER = '0x00000000000000000000000000000000000000e5';
let n = 0;
// A swap 10 s into the minute `minAgo` minutes before minute T/60, in its own transaction.
const sw = (minAgo, side, quote, trader = A, extra = {}) => {
  n += 1;
  return { blockTime: T - minAgo * 60 + 10, blockNumber: n, logIndex: 0, txHash: `0x${n.toString(16).padStart(64, '0')}`, side, quote, trader, ours: false, ...extra };
};
const pt = (minAgo, mid) => ({ blockTime: T - minAgo * 60 + 30, mid });
const SET = { ourAddress: US, excluded: [OWNER], minSwapQuote: 0.015, metricMinSwaps: 3 };
const inputs = (swaps, points = []) => windowInputs({ swaps, points, nowSec: NOW, ...SET });

test('windowInputs: organic sums over the 30 closed minutes; ours, the owner\'s and unknown traders never count', () => {
  const swaps = [
    sw(31, 'buy', 64), // before the window
    sw(30, 'buy', 0.5, A), sw(20, 'sell', 2.5, B), sw(10, 'buy', 1.5, C), sw(5, 'sell', 2, A), sw(1, 'buy', 0.25, B),
    sw(1, 'sell', 0.0078125, E), // dust: volume, but not a qualifying swap, so E is no net seller
    sw(10, 'buy', 8, US), sw(9, 'sell', 8, B, { ours: true }), sw(8, 'sell', 16, OWNER), sw(7, 'buy', 4, null),
    sw(0, 'sell', 32, A), // in the minute still open
  ];
  const r = inputs(swaps);
  assert.deepEqual(
    [r.minute, r.v30, r.b30, r.s30, r.ns30, r.n30, r.sellers30],
    [T / 60 - 1, 6.7578125, 2.25, 4.5078125, 2.2578125, 5, 2],
  );
  assert.equal(r.i30, (2.25 - 4.5078125) / 6.7578125);
});

test('windowInputs: n30 counts transactions; under METRIC_MIN_SWAPS the imbalance is unknown, and no volume is 0', () => {
  const one = sw(4, 'sell', 1, A);
  const split = inputs([one, { ...one, logIndex: 1 }, sw(3, 'buy', 1, B)]);
  assert.deepEqual([split.n30, split.v30, split.i30], [2, 3, null], 'one trade split in two swaps is one');
  const empty = inputs([]);
  assert.deepEqual([empty.v30, empty.ns30, empty.n30, empty.sellers30, empty.runs30, empty.i30, empty.hi30, empty.p], [0, 0, 0, 0, 0, null, null, null]);
  assert.equal(empty.closes.length, 30);
  assert.ok(empty.closes.every((c) => c.close === null));
  const balanced = inputs([sw(9, 'buy', 1, A), sw(8, 'sell', 1, B), sw(7, 'buy', 1, C), sw(6, 'sell', 1, A)]);
  assert.deepEqual([balanced.n30, balanced.i30], [4, 0]);
  assert.equal(inputs([sw(9, 'buy', 1, A), sw(8, 'sell', 1, B), sw(7, 'buy', 1, C)]).i30, 1 / 3, 'three swaps are enough');
});

test('windowInputs: red runs with organic net selling, the 30-minute high and the last close', () => {
  const mids = { 31: 100, 20: 98, 19: 97, 18: 99, 10: 95, 9: 94, 8: 96, 5: 92, 4: 90 };
  const points = [];
  let mid = 100;
  for (let k = 31; k >= 1; k -= 1) {
    if (mids[k] !== undefined) mid = mids[k];
    points.push(pt(k, mid));
  }
  // Runs: minutes 20-19 (net selling 3: counts), 10-9 (net buying 1: does not), 5-4 (net selling 1: counts).
  const swaps = [sw(20, 'sell', 3, A), sw(10, 'sell', 1, B), sw(9, 'buy', 2, C), sw(4, 'sell', 1, A)];
  const r = inputs(swaps, points);
  assert.deepEqual([r.runs30, r.hi30, r.p], [2, 100, 90]);
  assert.equal(r.closes.length, 30);
  assert.deepEqual(r.closes[0], { minute: T / 60 - 30, close: 100 });
  assert.deepEqual(r.closes[29], { minute: T / 60 - 1, close: 90 });
  assert.deepEqual(r.closes.slice(10, 13).map((c) => c.close), [98, 97, 99]);
});

test('windowInputs: a red run cut by the window\'s start still counts; a minute with no price closes at the close before it (V2.0 7.2)', () => {
  const points = [pt(32, 100), pt(31, 99), pt(30, 98), pt(29, 97), pt(28, 97), pt(3, 95)];
  // Minutes 30-29 fall on a sell (a run the window's start cuts). Minute 3 falls from the 97 carried
  // through the 24 minutes with no price, on another sell: a red candle, not a gap.
  const r = inputs([sw(30, 'sell', 1, A), sw(3, 'sell', 1, B)], points);
  assert.deepEqual([r.runs30, r.p, r.hi30], [2, 95, 98]);
  assert.deepEqual(r.closes.slice(26, 30).map((c) => c.close), [97, 95, 95, 95]);
  // No price in the window's first five minutes: they close at the last price before it, 99, and
  // the 30-minute high reads it.
  const late = inputs([sw(25, 'sell', 1, A)], [pt(32, 100), pt(31, 99), pt(25, 90)]);
  assert.deepEqual([late.hi30, late.p, late.runs30], [99, 90, 1]);
  assert.deepEqual(late.closes.slice(0, 6).map((c) => c.close), [99, 99, 99, 99, 99, 90]);
});

test('windowInputs: with no read of the agent\'s own, the swaps\' prices make the candles, so a sell-off in a downtime shows (V2.0 7.2)', () => {
  // After a restart the ingest has refilled the swaps of the minutes the agent was down, with no
  // read of its own. Five wallets each sell 0.5 three times, a sale every other minute, each 1% lower.
  const F = '0x00000000000000000000000000000000000000f7';
  const wallets = [A, B, C, E, F];
  const sells = Array.from({ length: 15 }, (_, k) => sw(29 - 2 * k, 'sell', 0.5, wallets[k % 5], { priceAfter: 100 * 0.99 ** (k + 1) }));
  const r = inputs(sells);
  assert.deepEqual([r.ns30, r.n30, r.sellers30, r.i30], [7.5, 15, 5, -1]);
  assert.equal(r.runs30, 14, 'each sale after the first is a red candle after a flat one');
  assert.deepEqual([r.hi30, r.p], [sells[0].priceAfter, sells[14].priceAfter]);
  assert.equal(r.closes[0].close, null, 'no price before the first sale');
  const before = sw(31, 'buy', 0.5, A, { priceAfter: 100 });
  assert.equal(inputs([before, ...sells]).runs30, 15, 'with a price before the window, the first sale is red too');
});

test('windowInputs and v30History: unknown when the swaps or the owner\'s wallets are not a list', () => {
  assert.equal(windowInputs({ swaps: [], points: [], nowSec: NOW, ...SET, excluded: 'x' }), null);
  assert.equal(windowInputs({ swaps: null, points: [], nowSec: NOW, ...SET }), null);
  assert.equal(v30History({ swaps: [], nowSec: NOW, minutes: 3, ourAddress: US, excluded: [7] }), null);
  assert.equal(v30History({ swaps: 'x', nowSec: NOW, minutes: 3, ourAddress: US, excluded: [] }), null);
  assert.equal(v30History({ swaps: [], nowSec: NOW, minutes: 0, ourAddress: US, excluded: [] }), null);
});

test('v30History: V30 at each of the last minutes, oldest first; the last is windowInputs\' v30', () => {
  const swaps = [sw(32, 'buy', 2, A), sw(31, 'sell', 1, B), sw(15, 'buy', 3, C), sw(1, 'sell', 0.5, A), sw(3, 'buy', 9, US)];
  const h = v30History({ swaps, nowSec: NOW, minutes: 3, ourAddress: US, excluded: [OWNER] });
  assert.deepEqual(h, [6, 4, 3.5]);
  assert.equal(h[2], inputs(swaps).v30);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/market/metrics.test.js src/engine/moduleBMetrics.test.js`
Expected: FAIL. `moduleBMetrics.test.js` cannot load (`Cannot find module './moduleBMetrics'`), and the `organicFilter` test fails with `TypeError: organicFilter is not a function`.

- [ ] **Step 3: Write `organicFilter` and the inputs**

Replace in `src/market/metrics.js`, this:

```js
function withOutsideFlow(metrics, { swaps = [], nowSec, ourAddress = null, excluded = [] }) {
  const ex = addressSet(excluded);
  const out = {};
  for (const [name, w] of Object.entries(metrics)) {
    const fromSec = nowSec - WINDOWS[name];
    let outsideTrades = 0;
    let outsideBuyVolQuote = 0;
    let outsideSellVolQuote = 0;
    for (const s of ex ? swaps : []) {
      if (s.blockTime < fromSec || s.blockTime > nowSec) continue;
      const who = typeof s.trader === 'string' ? s.trader.toLowerCase() : '';
      if (!who || isOurs(s, ourAddress) || ex.has(who)) continue;
      outsideTrades += 1;
      const q = Math.abs(Number(s.quote) || 0);
      if (s.side === 'buy') outsideBuyVolQuote += q;
      else if (s.side === 'sell') outsideSellVolQuote += q;
    }
    out[name] = ex
      ? { ...w, outsideTrades, outsideBuyVolQuote, outsideSellVolQuote, outsideVolQuote: outsideBuyVolQuote + outsideSellVolQuote }
      : { ...w, outsideTrades: null, outsideBuyVolQuote: null, outsideSellVolQuote: null, outsideVolQuote: null };
  }
  return out;
}
```

with this:

```js
function withOutsideFlow(metrics, { swaps = [], nowSec, ourAddress = null, excluded = [] }) {
  const organic = organicFilter({ ourAddress, excluded });
  const out = {};
  for (const [name, w] of Object.entries(metrics)) {
    const fromSec = nowSec - WINDOWS[name];
    let outsideTrades = 0;
    let outsideBuyVolQuote = 0;
    let outsideSellVolQuote = 0;
    for (const s of organic ? swaps : []) {
      if (s.blockTime < fromSec || s.blockTime > nowSec) continue;
      if (!organic(s)) continue;
      outsideTrades += 1;
      const q = Math.abs(Number(s.quote) || 0);
      if (s.side === 'buy') outsideBuyVolQuote += q;
      else if (s.side === 'sell') outsideSellVolQuote += q;
    }
    out[name] = organic
      ? { ...w, outsideTrades, outsideBuyVolQuote, outsideSellVolQuote, outsideVolQuote: outsideBuyVolQuote + outsideSellVolQuote }
      : { ...w, outsideTrades: null, outsideBuyVolQuote: null, outsideSellVolQuote: null, outsideVolQuote: null };
  }
  return out;
}

// Organic flow (Module B, V2.0 7.1): a swap whose trader is known and is neither us (`ours`, or
// `ourAddress`) nor one of `excluded` (the owner's wallets and the fee wallet), who src/market/outside.js
// says is outside. → a predicate on a swap, or null when `excluded` is not a list of addresses: then
// nothing can be called organic (unknown), and the caller fails closed.
function organicFilter({ ourAddress = null, excluded = [] } = {}) {
  const ex = addressSet(excluded);
  if (!ex) return null;
  return (s) => {
    const who = typeof s.trader === 'string' ? s.trader.toLowerCase() : '';
    return Boolean(who) && !isOurs(s, ourAddress) && !ex.has(who);
  };
}
```

Replace in `src/market/metrics.js`, this:

```js
module.exports = { computeMetrics, withOutsideFlow, volatilityOf, keepSince, WINDOWS };
```

with this:

```js
module.exports = { computeMetrics, withOutsideFlow, organicFilter, volatilityOf, keepSince, WINDOWS };
```

Create `src/engine/moduleBMetrics.js`:

```js
'use strict';
const { MINUTE } = require('./candles');
const { organicFilter } = require('../market/metrics');

// Module B's market measurements (Module B plan; V2.0 7.2, 7.3, 7.4, 8.2). Pure: the tape in,
// numbers out. Nothing here reads a clock, a database or the chain. Organic flow is organicFilter's:
// never ours, never the owner's wallets or the fee wallet (`excluded`), never a swap with no trader.
// Counter-traders are organic here: they are real outside traders (the candles leave them out of
// the flow a trade answers, which is another question).

const WINDOW_SEC = 1800; // the 30-minute window the modes read (V2.0 8.2)
const BUCKET_SEC = 1800; // a baseline bucket, from :00 or :30 UTC (BASELINE_WINDOW_MIN, fixed)
const known = (x) => typeof x === 'number' && Number.isFinite(x);
const quoteOf = (s) => Math.abs(Number(s.quote) || 0);
const isSide = (s) => s.side === 'buy' || s.side === 'sell';
const inWindow = (s, from, to) => typeof s.blockTime === 'number' && s.blockTime >= from && s.blockTime < to;

// `count` 1-minute candles from `firstMinute` on, oldest first, as V2.0 7.2 defines them (Module B
// plan, "Spec points" 23): a minute closes at its last price, a read's mid or a swap's priceAfter,
// whoever traded; a minute with neither closes at the close before it, since only a swap moves a v4
// pool's price and a covered minute has every swap. Each opens at the close before it: the last
// price before the window for the first. buildCandles' gaps are the candle strategy's, not these.
// → [{ minute, open, close }]: open and close are null until a price is known.
function minuteCandles({ points, swaps, firstMinute, count }) {
  const prices = [];
  for (const p of Array.isArray(points) ? points : []) if (p && known(p.mid) && p.mid > 0 && known(p.blockTime)) prices.push({ t: p.blockTime, v: p.mid });
  for (const s of swaps) if (s && known(s.priceAfter) && s.priceAfter > 0 && known(s.blockTime)) prices.push({ t: s.blockTime, v: s.priceAfter });
  prices.sort((a, b) => a.t - b.t); // stable: at the same second a swap's price comes after a read's
  const from = firstMinute * MINUTE;
  const to = (firstMinute + count) * MINUTE;
  let prev = null; // the close before the minute being built
  const lastOf = new Map(); // minute -> its last price
  for (const p of prices) {
    if (p.t < from) prev = p.v;
    else if (p.t < to) lastOf.set(Math.floor(p.t / MINUTE), p.v);
  }
  const out = [];
  for (let minute = firstMinute; minute < firstMinute + count; minute += 1) {
    const close = lastOf.has(minute) ? lastOf.get(minute) : prev;
    out.push({ minute, open: prev, close });
    prev = close;
  }
  return out;
}

// The inputs for the 30 closed minutes before the minute `nowSec` is in: [m*60 - 1800, m*60).
//   minute      the last closed minute (m - 1); p is its close
//   v30, b30, s30, ns30   organic volume, buys, sells and net selling (s30 - b30): every organic swap
//   n30         qualifying swaps (organic, each at least minSwapQuote): one per transaction, and a
//               swap with no transaction hash never counts
//   sellers30   organic traders who sold more than they bought, with a qualifying sell
//   i30         (b30 - s30) / v30 with n30 >= metricMinSwaps and v30 > 0, else null (unknown)
//   runs30      maximal runs of red 1-minute candles (close under the close before) whose organic net
//               selling is above 0; a run cut by the window's start counts
//   hi30, p     the highest and the last 1-minute close (null with no price known at all)
//   closes      [{ minute, close }] for the 30 minutes, oldest first; a minute with no price closes
//               at the close before it, the last price before the window included (V2.0 7.2), and
//               is null only until a price is known
// → those, or null when the swaps are not a list or `excluded` is not a list of addresses.
function windowInputs({ swaps, points, nowSec, ourAddress = null, excluded = [], minSwapQuote, metricMinSwaps }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps)) return null;
  const m = Math.floor(nowSec / MINUTE);
  const to = m * MINUTE;
  const from = to - WINDOW_SEC;
  let b30 = 0;
  let s30 = 0;
  const txs = new Set();
  const traders = new Map(); // trader -> { b, s, sold }: `sold`, a qualifying sell
  const netSell = new Map(); // minute -> organic sells less buys
  for (const s of swaps) {
    if (!s || !inWindow(s, from, to) || !isSide(s) || !organic(s)) continue;
    const q = quoteOf(s);
    const who = s.trader.toLowerCase();
    const t = traders.get(who) || { b: 0, s: 0, sold: false };
    const qualifies = q > 0 && q >= minSwapQuote;
    const minute = Math.floor(s.blockTime / MINUTE);
    if (s.side === 'buy') {
      b30 += q;
      t.b += q;
      netSell.set(minute, (netSell.get(minute) || 0) - q);
    } else {
      s30 += q;
      t.s += q;
      if (qualifies) t.sold = true;
      netSell.set(minute, (netSell.get(minute) || 0) + q);
    }
    if (qualifies && typeof s.txHash === 'string' && s.txHash) txs.add(s.txHash.toLowerCase());
    traders.set(who, t);
  }
  const v30 = b30 + s30;
  const n30 = txs.size;
  let sellers30 = 0;
  for (const t of traders.values()) if (t.s > t.b && t.sold) sellers30 += 1;
  const i30 = n30 >= metricMinSwaps && v30 > 0 ? (b30 - s30) / v30 : null;

  // The pool's price, whoever traded (V2.0 7.2): the 30 minutes' candles from the reads and the
  // swaps' prices, the last price before the window included.
  const width = WINDOW_SEC / MINUTE;
  const candles = minuteCandles({ points, swaps, firstMinute: m - width, count: width });
  let runs30 = 0;
  let run = null; // the organic net selling of the red run in progress
  for (const c of [...candles, null]) {
    if (c && c.open !== null && c.close < c.open) {
      run = (run === null ? 0 : run) + (netSell.get(c.minute) || 0);
    } else {
      if (run !== null && run > 0) runs30 += 1;
      run = null;
    }
  }
  let hi30 = null;
  for (const c of candles) if (c.close !== null) hi30 = hi30 === null ? c.close : Math.max(hi30, c.close);
  const p = candles[candles.length - 1].close;
  const closes = candles.map((c) => ({ minute: c.minute, close: c.close }));
  return { minute: m - 1, v30, b30, s30, ns30: s30 - b30, n30, sellers30, i30, runs30, hi30, p, closes };
}

// V30 at each of the last `minutes` minutes, oldest first: entry j is the organic volume of the 30
// minutes before minute m - minutes + 1 + j, so the last is windowInputs' v30. LOW's L1 reads it
// (V2.0 8.2: V30 under B_LOW_VOLUME_X x base at every minute of B_LOW_HOLD_MIN). Null as windowInputs
// is, and for a count that is not a whole number of at least 1.
function v30History({ swaps, nowSec, minutes, ourAddress = null, excluded = [] }) {
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps) || !(Number.isInteger(minutes) && minutes >= 1)) return null;
  const width = WINDOW_SEC / MINUTE;
  const m = Math.floor(nowSec / MINUTE);
  const first = m - minutes + 1 - width; // the first minute of the oldest window
  const perMinute = new Array(minutes - 1 + width).fill(0);
  for (const s of swaps) {
    if (!s || typeof s.blockTime !== 'number' || !isSide(s) || !organic(s)) continue;
    const k = Math.floor(s.blockTime / MINUTE) - first;
    if (k >= 0 && k < perMinute.length) perMinute[k] += quoteOf(s);
  }
  const out = [];
  for (let j = 0; j < minutes; j += 1) {
    let v = 0;
    for (let k = j; k < j + width; k += 1) v += perMinute[k];
    out.push(v);
  }
  return out;
}

module.exports = { windowInputs, v30History, WINDOW_SEC, BUCKET_SEC };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/market/metrics.test.js src/engine/moduleBMetrics.test.js`
Expected: `ℹ tests 21`, `ℹ pass 21`, `ℹ fail 0`. The 13 tests `metrics.test.js` had before still pass: `withOutsideFlow` answers as it did.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1834`, `ℹ pass 1834`, `ℹ fail 0`.

- [ ] **Step 6: Commit**

```bash
git add src/market/metrics.js src/market/metrics.test.js src/engine/moduleBMetrics.js src/engine/moduleBMetrics.test.js
git ls-files --eol src/market/metrics.js src/market/metrics.test.js src/engine/moduleBMetrics.js src/engine/moduleBMetrics.test.js
git commit -F - <<'EOF'
feat(module-b): organic flow and the 30-minute inputs

- metrics: organicFilter is the one rule for organic flow: never ours, the
  owner's wallets or the fee wallet. withOutsideFlow uses it and answers as
  before.
- moduleBMetrics: windowInputs gives V30, B30, S30, NS30, n30 (one per
  transaction), net sellers, I30 (null under METRIC_MIN_SWAPS), red runs,
  the 30-minute high and the last close, on V2.0 7.2's candles: a minute
  with no price closes at the close before it, so the swaps refilled after
  a downtime show their red candles. v30History gives L1's history.

Suite 1834/1834.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: each of the four lines starts `i/lf    w/lf`.

---

### Task 3: The volume baseline

**Spec:** §7.4 (buckets, valid samples, ready, median, MAD, base, the floor; "A bucket that is not fully covered is skipped").

**Files:**
- Modify: `src/engine/moduleBMetrics.js` (add `baselineOf` and `medianOf`; export them)
- Test: `src/engine/moduleBMetrics.test.js` (append 3)

**Interfaces:**
- Consumes: `organicFilter` (Task 2, through `require('../market/metrics')`); `known`, `quoteOf`, `isSide` and `BUCKET_SEC` inside `moduleBMetrics.js` (Task 2).
- Produces:
  - `baselineOf({ swaps, nowSec, coveredFrom, coveredTo, launchSec, ourAddress, excluded, settings })` → `{ ready, samples, median, mad, base, bucketEnd }`. `settings` is `config.moduleB` (it reads `baselineLookbackH`, `baselineSkipH`, `baselineMinSamples`, `baselineFloorQuote`). `bucketEnd` is the end of the last closed bucket, in seconds.
  - `medianOf(values)` → a number, or `null` for an empty list.

**Modes off:** nothing calls `baselineOf` yet.

- [ ] **Step 1: Write the failing tests**

Append to `src/engine/moduleBMetrics.test.js`:

```js
// ---- The volume baseline (Module B plan, Task 3; V2.0 7.4) ----
const { baselineOf } = require('./moduleBMetrics');

const H = 3600;
const T0 = T; // a :00 bucket start
const BL = { baselineLookbackH: 72, baselineSkipH: 6, baselineMinSamples: 24, baselineFloorQuote: 1 };
// One organic buy in the middle of each of `count` buckets from T0 + fromH hours; bucket k's is v(k).
const bucketSwaps = (fromH, count, v, trader = A) => Array.from({ length: count }, (_, k) => sw(0, 'buy', v(k), trader, { blockTime: T0 + fromH * H + k * 1800 + 900 }));
// The token launched (and the agent first read the pool with B_MODES=true) at T0; it is now T0 + 18 h.
const baseline = (over = {}) => baselineOf({
  swaps: [], nowSec: T0 + 18 * H, coveredFrom: T0, coveredTo: T0 + 18 * H, launchSec: T0, ourAddress: US, excluded: [OWNER], settings: BL, ...over,
});

test('baselineOf: the median and MAD of the closed buckets after the skip, never under the floor; the owner never counts', () => {
  const swaps = bucketSwaps(6, 24, (k) => k + 1);
  assert.deepEqual(baseline({ swaps }), { ready: true, samples: 24, median: 12.5, mad: 6, base: 12.5, bucketEnd: T0 + 18 * H });
  const early = baseline({ swaps: [...swaps, ...bucketSwaps(0, 12, () => 100)] });
  assert.deepEqual([early.samples, early.median], [24, 12.5], 'the first BASELINE_SKIP_H hours never count');
  const quiet = baseline({ swaps: bucketSwaps(6, 24, () => 0.25) });
  assert.deepEqual([quiet.ready, quiet.median, quiet.base], [true, 0.25, 1], 'never under BASELINE_FLOOR_QUOTE');
  assert.equal(baseline({ swaps: [...swaps, ...bucketSwaps(6, 24, () => 1000, OWNER)] }).median, 12.5);
  assert.equal(baseline({ swaps: [...swaps, ...bucketSwaps(6, 24, () => 1000, US)] }).median, 12.5);
});

test('baselineOf: not ready under BASELINE_MIN_SAMPLES, with the floor as the base; unknown inputs give no sample', () => {
  assert.deepEqual(
    baseline({ nowSec: T0 + 17.5 * H, coveredTo: T0 + 17.5 * H }),
    { ready: false, samples: 23, median: 0, mad: 0, base: 1, bucketEnd: T0 + 17.5 * H },
  );
  assert.deepEqual(baseline(), { ready: true, samples: 24, median: 0, mad: 0, base: 1, bucketEnd: T0 + 18 * H }, 'a covered bucket with no organic swap is a 0');
  for (const over of [{ swaps: 'x' }, { excluded: 'x' }, { coveredFrom: null }, { coveredTo: NaN }, { launchSec: undefined }]) {
    assert.deepEqual(baseline(over), { ready: false, samples: 0, median: null, mad: null, base: 1, bucketEnd: T0 + 18 * H }, Object.keys(over)[0]);
  }
});

test('baselineOf: only fully covered buckets inside the lookback; a bucket not fully covered is skipped, never a 0', () => {
  const swaps = [];
  for (let k = 0; k < 200; k += 1) {
    swaps.push(sw(0, 'buy', 1, A, { blockTime: T0 + k * 1800 + 60 }), sw(0, 'sell', 1, B, { blockTime: T0 + k * 1800 + 120 }));
  }
  const at = (over) => baseline({ swaps, nowSec: T0 + 100 * H, coveredTo: T0 + 100 * H, ...over });
  const all = at();
  assert.deepEqual([all.samples, all.median, all.base], [144, 2, 2], 'the buckets ending in the last 72 h');
  assert.equal(at({ coveredFrom: T0 + 99 * H }).samples, 2);
  assert.equal(at({ coveredFrom: T0 + 99 * H + 1 }).samples, 1, 'covered from its second second on: not covered');
  assert.equal(at({ coveredTo: T0 + 99 * H + 50 * 60 }).samples, 143, 'covered to 10 minutes before its end: not covered');
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleBMetrics.test.js`
Expected: FAIL. `ℹ tests 10`, `ℹ pass 7`, `ℹ fail 3`, each new test with `TypeError: baselineOf is not a function`.

- [ ] **Step 3: Write the baseline**

Replace in `src/engine/moduleBMetrics.js`, this:

```js
module.exports = { windowInputs, v30History, WINDOW_SEC, BUCKET_SEC };
```

with this:

```js
// The volume baseline (V2.0 7.4). A sample is the organic volume of one closed 30-minute bucket
// (from :00 or :30 UTC) that is fully covered (coveredFrom <= start and end <= coveredTo), starts
// at least BASELINE_SKIP_H after `launchSec` and ends inside the last BASELINE_LOOKBACK_H. A
// covered bucket with no organic swap is a 0; a bucket not fully covered is skipped, never a 0.
// → { ready, samples, median, mad, base, bucketEnd }: ready with BASELINE_MIN_SAMPLES samples;
// base = max(median, BASELINE_FLOOR_QUOTE) when ready, else the floor; bucketEnd is the end of the
// last closed bucket (the baseline only changes when it does). Unknown inputs give no sample.
function baselineOf({ swaps, nowSec, coveredFrom, coveredTo, launchSec, ourAddress = null, excluded = [], settings }) {
  const floor = settings.baselineFloorQuote;
  const bucketEnd = Math.floor(nowSec / BUCKET_SEC) * BUCKET_SEC;
  const organic = organicFilter({ ourAddress, excluded });
  if (!organic || !Array.isArray(swaps) || !known(coveredFrom) || !known(coveredTo) || !known(launchSec)) {
    return { ready: false, samples: 0, median: null, mad: null, base: floor, bucketEnd };
  }
  const volumes = new Map(); // bucket start -> organic volume
  for (const s of swaps) {
    if (!s || typeof s.blockTime !== 'number' || !isSide(s) || !organic(s)) continue;
    const start = Math.floor(s.blockTime / BUCKET_SEC) * BUCKET_SEC;
    volumes.set(start, (volumes.get(start) || 0) + quoteOf(s));
  }
  const oldestEnd = nowSec - settings.baselineLookbackH * 3600;
  const firstStart = launchSec + settings.baselineSkipH * 3600;
  const samples = [];
  for (let start = bucketEnd - BUCKET_SEC; start + BUCKET_SEC > oldestEnd && start >= firstStart && start >= coveredFrom; start -= BUCKET_SEC) {
    if (start + BUCKET_SEC <= coveredTo) samples.push(volumes.get(start) || 0);
  }
  const median = medianOf(samples);
  const mad = median === null ? null : medianOf(samples.map((v) => Math.abs(v - median)));
  const ready = samples.length >= settings.baselineMinSamples;
  return { ready, samples: samples.length, median, mad, base: ready ? Math.max(median, floor) : floor, bucketEnd };
}

// The median of a list of numbers; null for an empty list.
function medianOf(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

module.exports = { windowInputs, v30History, baselineOf, medianOf, WINDOW_SEC, BUCKET_SEC };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleBMetrics.test.js`
Expected: `ℹ tests 10`, `ℹ pass 10`, `ℹ fail 0`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1837`, `ℹ pass 1837`, `ℹ fail 0`.

- [ ] **Step 6: Commit**

```bash
git add src/engine/moduleBMetrics.js src/engine/moduleBMetrics.test.js
git ls-files --eol src/engine/moduleBMetrics.js src/engine/moduleBMetrics.test.js
git commit -F - <<'EOF'
feat(module-b): the volume baseline

- moduleBMetrics: baselineOf is the median organic volume of the closed
  30-minute buckets that are fully covered, start BASELINE_SKIP_H after the
  launch and end inside BASELINE_LOOKBACK_H; with its MAD, and
  BASELINE_FLOOR_QUOTE under it. A bucket not fully covered is skipped,
  never a 0. Ready at BASELINE_MIN_SAMPLES.

Suite 1837/1837.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: both lines start `i/lf    w/lf`.

---

### Task 4: The market's mode

**Spec:** §8.2 (the modes and their priority; S1, S2, H, L1, L2; the NULL rule; SELL-OFF's exit with no new low; WARMUP), §14.1 (the SELL-OFF, young-token, timeframe and Module B rows), §16.2 to §16.4.

**Files:**
- Create: `src/engine/moduleB.js`
- Test: `src/engine/moduleB.test.js` (new, 8 tests)

**Interfaces:**
- Consumes: the inputs `windowInputs` gives (Task 2): `{ minute, v30, ns30, n30, sellers30, i30, runs30, hi30, p, closes }`; `config.moduleB` (Task 1) as `settings`.
- Produces:
  - `MODES` = `['emergency', 'risk', 'sell_off', 'warmup', 'high', 'low', 'normal']`, the priority order; `MARKET_MODES` = `['sell_off', 'warmup', 'high', 'low', 'normal']`; `STOP_MODES` = `['emergency', 'risk', 'sell_off']`. All frozen.
  - `marketModeOf({ inputs, base, baselineReady, ageSec, l1, episode, settings })` → `{ mode, episode, below }`. `mode` is one of `MARKET_MODES`. `episode` is the SELL-OFF episode `{ startSec, low, lowSec, lastMinute }` while the mode is `sell_off`, else `null`. `below` is the mode the market would be in under WARMUP, on every answer: `'high'` (H), `'low'` (L1 or L2, an unknown L1 included) or `null` (NORMAL). `l1` is `true`, `false`, or `null` while its history is not covered.

**Modes off:** nothing requires the module yet.

- [ ] **Step 1: Write the failing tests**

Create `src/engine/moduleB.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { MODES, MARKET_MODES, STOP_MODES, marketModeOf } = require('./moduleB');

// Module B's modes (Module B plan, Tasks 4 and 5; V2.0 8.2, 8.3, 8.9, 14.1, 16).
// The design's values, with the owner's two defaults (no LOW buys, no HIGH trades).
const SB = Object.freeze({
  on: true, warmupAgeH: 6, warmupScalePct: 50, holdMin: 5, selloffNetSellX: 3, selloffMinSellers: 4, selloffMinRedRuns: 3,
  selloffDropPct: 20, selloffImbalance: -0.5, selloffExitMin: 30, highVolumeX: 2, highMaxImbalance: 0.2, highSells: false,
  lowVolumeX: 0.8, lowHoldMin: 30, lowMinSwaps: 3, lowShareScalePct: 0, metricMinSwaps: 3, baselineLookbackH: 72,
  baselineSkipH: 6, baselineMinSamples: 24, baselineFloorQuote: 1, staleRiskSec: 300,
});
const DAY = 29_160_000; // 2025-06-11 00:00 UTC, in minutes
const at = (hhmm) => DAY + Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5)); // a minute of that day
// The inputs of the minute at('10:00') in a calm pool trading near its base of 2.
const inp = (over = {}) => ({
  minute: at('10:00'), v30: 3, b30: 1.5, s30: 1.5, ns30: 0, n30: 10, sellers30: 1, i30: 0, runs30: 0, hi30: 100, p: 100, closes: [], ...over,
});
// A token 10 days old, its baseline ready at 2, and L1 false.
const CTX = { base: 2, baselineReady: true, ageSec: 10 * 86400, l1: false, episode: null, settings: SB };
const mode = (over = {}, ctx = {}) => marketModeOf({ ...CTX, inputs: inp(over), ...ctx }).mode;
const S1 = Object.freeze({ ns30: 6, v30: 8, b30: 1, s30: 7, i30: -0.75, sellers30: 4, runs30: 3 });

test('the modes, in priority order; the market\'s own; the ones a trade must start after', () => {
  assert.deepEqual([...MODES], ['emergency', 'risk', 'sell_off', 'warmup', 'high', 'low', 'normal']);
  assert.deepEqual([...MARKET_MODES], ['sell_off', 'warmup', 'high', 'low', 'normal']);
  assert.deepEqual([...STOP_MODES], ['emergency', 'risk', 'sell_off']);
  assert.ok([MODES, MARKET_MODES, STOP_MODES].every((l) => Object.isFrozen(l)));
});

test('SELL-OFF by S1: net selling of 3 x base from 4 sellers in 3 red runs, each at its edge (14.1)', () => {
  assert.equal(mode(S1), 'sell_off');
  assert.equal(mode({ ...S1, ns30: 5.99 }), 'normal');
  assert.equal(mode({ ...S1, sellers30: 3, p: 90 }), 'normal', '3 net sellers, the close 10% under the high');
  assert.equal(mode({ ...S1, runs30: 2 }), 'normal');
  assert.equal(mode({ ...S1, ns30: null }), 'normal', 'an unknown input is not met');
  assert.equal(mode(S1, { base: 1, baselineReady: false, ageSec: 3600 }), 'sell_off', 'before the baseline is ready, S1 reads the floor');
});

test('SELL-OFF by S2: the close 20% under the 30-minute high with the imbalance at -0.5; unknown is not met (14.1)', () => {
  const S2 = { p: 80, hi30: 100, v30: 4, b30: 1, s30: 3, ns30: 2, i30: -0.5, sellers30: 1, runs30: 1 };
  assert.equal(mode(S2), 'sell_off');
  assert.equal(mode({ ...S2, p: 80.01 }), 'normal');
  assert.equal(mode({ ...S2, i30: -0.49 }), 'normal');
  assert.equal(mode({ ...S2, i30: null, n30: 2 }), 'low', 'I30 unknown under 3 swaps: not S2, and L2 makes it LOW');
  assert.equal(mode({ ...S2, p: null }), 'normal');
  assert.equal(mode({ ...S2, hi30: null }), 'normal');
});

test('HIGH: organic volume of 2 x base with the imbalance within 0.2; one large trade never makes HIGH (14.1)', () => {
  assert.equal(mode({ v30: 4, i30: 0.2 }), 'high');
  assert.equal(mode({ v30: 4, i30: -0.2 }), 'high');
  assert.equal(mode({ v30: 3.99, i30: 0 }), 'normal');
  assert.equal(mode({ v30: 4, i30: 0.21 }), 'normal');
  assert.equal(mode({ v30: 4, i30: 0 }, { base: null }), 'normal', 'an unknown base is not met');
  assert.equal(mode({ v30: 50, b30: 50, s30: 0, ns30: -50, n30: 1, i30: null }), 'low', 'one buy of 50: I30 unknown, and L2');
});

test('LOW: L1 held over B_LOW_HOLD_MIN, under 3 qualifying swaps, no organic flow, or an L1 not yet known (14.1, 16.2)', () => {
  assert.equal(mode({}, { l1: true }), 'low');
  assert.equal(mode({ n30: 2, i30: null }), 'low', '16.2: two swaps in 30 minutes');
  assert.equal(mode({ v30: 0, b30: 0, s30: 0, n30: 0, i30: null, sellers30: 0 }), 'low', 'only the owner\'s or our own swaps: no organic flow');
  assert.equal(mode({ n30: null }), 'low', 'an unknown count is not 3 swaps');
  assert.equal(mode({}, { l1: null }), 'low', 'an L1 not yet known reads as LOW, never NORMAL');
  assert.equal(mode({ n30: 3, v30: 1.6 }), 'normal', '16.2: trading returns');
});

test('WARMUP: under B_WARMUP_AGE_H or before the baseline is ready; it outranks HIGH and LOW and carries them as `below`; SELL-OFF outranks it (14.1)', () => {
  assert.equal(mode({}, { ageSec: 2 * 3600 }), 'warmup');
  assert.equal(mode({}, { ageSec: 6 * 3600 - 1 }), 'warmup');
  assert.equal(mode({}, { ageSec: 6 * 3600 }), 'normal');
  assert.equal(mode({}, { ageSec: 12 * 3600, baselineReady: false }), 'warmup', '12 h with 12 samples: not ready');
  assert.equal(mode({}, { ageSec: NaN }), 'warmup');
  // `below`: the mode under WARMUP, which WARMUP never trades more than (Module B plan, "Spec points" 14).
  const under = (over, ctx) => {
    const r = marketModeOf({ ...CTX, inputs: inp(over), ...ctx });
    return [r.mode, r.below];
  };
  assert.deepEqual(under({ v30: 4 }, { ageSec: 3600 }), ['warmup', 'high'], 'HIGH under it');
  assert.deepEqual(under({ n30: 2, i30: null }, { baselineReady: false }), ['warmup', 'low'], 'L2 under it');
  assert.deepEqual(under({}, { ageSec: 3600, l1: null }), ['warmup', 'low'], 'an L1 not yet known reads as LOW under it too');
  assert.deepEqual(under({}, { ageSec: 3600 }), ['warmup', null], 'NORMAL under it');
  assert.deepEqual(under({ v30: 4 }, {}), ['high', 'high']);
  assert.deepEqual(under({}, { l1: true }), ['low', 'low']);
  assert.deepEqual(under({}, {}), ['normal', null]);
  assert.equal(mode(S1, { base: 1, baselineReady: false }), 'sell_off');
});

test('16.3: one wallet dumping is not a sell-off; 16.4: a broad sell-off ends 30 minutes after its lowest close', () => {
  assert.equal(mode({ ns30: 6.6, v30: 7, b30: 0.2, s30: 6.8, i30: -0.94, n30: 4, sellers30: 1, runs30: 1, p: 87, hi30: 100 }, { base: 3 }), 'normal');

  // 16.4: base 2. Broad selling from 10:50 to 11:30; the close falls from 120 to its low, 96, at 11:28, then holds at 98.
  const closeAt = (k) => {
    if (k < at('10:50')) return 120;
    return k <= at('11:28') ? 120 - ((k - at('10:50')) * 24) / 38 : 98;
  };
  const selling = { ns30: 7.2, v30: 9, b30: 0.9, s30: 8.1, i30: -0.8, n30: 12, sellers30: 7, runs30: 4 };
  const calm = { ns30: 0, v30: 3, b30: 1.5, s30: 1.5, i30: 0, n30: 10, sellers30: 1, runs30: 0 };
  let episode = null;
  const modes = new Map();
  for (let k = at('10:49'); k <= at('12:00'); k += 1) {
    const hi30 = Math.max(...Array.from({ length: 30 }, (_, j) => closeAt(k - j)));
    const flow = k >= at('10:50') && k <= at('11:30') ? selling : calm;
    const inputs = inp({ ...flow, minute: k, p: closeAt(k), hi30, closes: [{ minute: k, close: closeAt(k) }] });
    const r = marketModeOf({ ...CTX, ageSec: 20 * 86400, inputs, episode });
    episode = r.episode;
    modes.set(k, r.mode);
  }
  assert.equal(modes.get(at('10:49')), 'normal');
  for (let k = at('10:50'); k <= at('11:56'); k += 1) assert.equal(modes.get(k), 'sell_off', `minute ${k - DAY}`);
  assert.equal(modes.get(at('11:57')), 'normal', 'the minute read at 11:58, 30 minutes after the 11:28 low');
  assert.equal(episode, null);
});

test('a SELL-OFF episode starts at the minute S1 or S2 first holds; each new low restarts its 30 minutes', () => {
  const k0 = at('09:00');
  const first = marketModeOf({ ...CTX, inputs: inp({ ...S1, minute: k0 }) });
  assert.deepEqual(first, { mode: 'sell_off', episode: { startSec: k0 * 60, low: 100, lowSec: k0 * 60, lastMinute: k0 }, below: null });
  // Calm minutes after it, closing at 101, but at k0 + lowAt, closing at lowClose. → minutes from k0 to the first that is not SELL-OFF.
  const after = (lowAt, lowClose) => {
    let episode = first.episode;
    for (let k = k0 + 1; k <= k0 + 120; k += 1) {
      const close = k === k0 + lowAt ? lowClose : 101;
      const r = marketModeOf({ ...CTX, inputs: inp({ minute: k, p: close, hi30: 101, closes: [{ minute: k, close }] }), episode });
      if (r.mode !== 'sell_off') return k - k0;
      episode = r.episode;
    }
    return null;
  };
  assert.equal(after(0, 101), 29, 'no new low: read at 09:30, the 09:00 low is 30 minutes old');
  assert.equal(after(20, 95), 49, 'a low of 95 at 09:20');
  assert.equal(after(20, 100), 29, 'a close equal to the low is not a new low');
  const late = marketModeOf({ ...CTX, inputs: inp({ minute: k0 + 10, closes: [{ minute: k0 + 5, close: 50 }] }), episode: first.episode });
  assert.equal(late.episode.low, 50, 'every close after the last one read counts, the minutes a failed read skipped too');
  assert.equal(late.episode.lastMinute, k0 + 5);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleB.test.js`
Expected: FAIL. `ℹ tests 1`, `ℹ fail 1`: the file cannot load (`Cannot find module './moduleB'`).

- [ ] **Step 3: Write the market's mode**

Create `src/engine/moduleB.js`:

```js
'use strict';

// Module B's modes (Module B plan; V2.0 8.2, 8.3, 8.9). Pure: inputs in, a mode out. Nothing here
// reads a clock, a database or the chain. A test that reads an unknown (null) input is not met
// (V2.0 8.2), and every unknown counts against a trade.

// The modes in priority order (V2.0 8.2): one earlier in the list replaces a later one at once.
const MODES = Object.freeze(['emergency', 'risk', 'sell_off', 'warmup', 'high', 'low', 'normal']);
// The modes the market's last 30 minutes give; EMERGENCY and RISK come from the causes.
const MARKET_MODES = Object.freeze(['sell_off', 'warmup', 'high', 'low', 'normal']);
// After one of these ends, a trade needs candles that all closed after it ended (V2.0 8.9 rule 3).
const STOP_MODES = Object.freeze(['emergency', 'risk', 'sell_off']);

const known = (x) => typeof x === 'number' && Number.isFinite(x);

// A SELL-OFF episode (V2.0 8.2): when it began, its lowest 1-minute close, the start of that close's
// minute, and the last minute it has read. It begins at the minute S1 or S2 first holds.
function startEpisode(inputs) {
  const sec = inputs.minute * 60;
  return { startSec: sec, low: known(inputs.p) ? inputs.p : null, lowSec: sec, lastMinute: inputs.minute };
}

// The episode with the closes it has not read yet: a close under its low is the new low.
function trackLow(episode, closes) {
  let { low, lowSec, lastMinute } = episode;
  for (const c of Array.isArray(closes) ? closes : []) {
    if (!c || !Number.isInteger(c.minute) || c.minute <= episode.lastMinute) continue;
    if (known(c.close) && (low === null || c.close < low)) {
      low = c.close;
      lowSec = c.minute * 60;
    }
    lastMinute = Math.max(lastMinute, c.minute);
  }
  return { ...episode, low, lowSec, lastMinute };
}

// The market's mode for the minute that just closed (V2.0 8.2):
//   inputs         windowInputs' answer for that minute (src/engine/moduleBMetrics.js)
//   base           the baseline's base (V2.0 7.4: BASELINE_FLOOR_QUOTE until it is ready)
//   baselineReady  whether the baseline is ready
//   ageSec         the token's age (Module B plan: from the first pool read with B_MODES=true)
//   l1             L1 over B_LOW_HOLD_MIN: true, false, or null while its history is not covered
//   episode        the SELL-OFF episode in progress, or null
// → { mode, episode, below }: mode is one of MARKET_MODES; episode is null once SELL-OFF has ended.
// SELL-OFF ends once S1 and S2 are false and its lowest close is at least B_SELLOFF_EXIT_MIN old.
// below, on every answer, is the mode the market would be in under WARMUP: 'high' (H), 'low' (L1 or
// L2, an unknown L1 included) or null (NORMAL). WARMUP never trades more than it (actionsOf).
function marketModeOf({ inputs, base, baselineReady, ageSec, l1, episode = null, settings: s }) {
  const i = inputs;
  const evalSec = (i.minute + 1) * 60; // the end of the minute read
  const s1 = known(i.ns30) && known(base) && i.ns30 >= s.selloffNetSellX * base
    && known(i.sellers30) && i.sellers30 >= s.selloffMinSellers
    && known(i.runs30) && i.runs30 >= s.selloffMinRedRuns;
  const s2 = known(i.p) && known(i.hi30) && i.p <= i.hi30 * (1 - s.selloffDropPct / 100)
    && known(i.i30) && i.i30 <= s.selloffImbalance;
  const h = known(i.v30) && known(base) && i.v30 >= s.highVolumeX * base
    && known(i.i30) && Math.abs(i.i30) <= s.highMaxImbalance;
  const l2 = !(known(i.n30) && i.n30 >= s.lowMinSwaps);
  const below = h ? 'high' : l1 !== false || l2 ? 'low' : null;
  const ep = episode ? trackLow(episode, i.closes) : null;
  if (s1 || s2) return { mode: 'sell_off', episode: ep || startEpisode(i), below };
  if (ep && !(evalSec - ep.lowSec >= s.selloffExitMin * 60)) return { mode: 'sell_off', episode: ep, below };
  if (!(known(ageSec) && ageSec >= s.warmupAgeH * 3600) || baselineReady !== true) return { mode: 'warmup', episode: null, below };
  if (h) return { mode: 'high', episode: null, below };
  if (l1 !== false || l2) return { mode: 'low', episode: null, below };
  return { mode: 'normal', episode: null, below };
}

module.exports = { MODES, MARKET_MODES, STOP_MODES, marketModeOf };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleB.test.js`
Expected: `ℹ tests 8`, `ℹ pass 8`, `ℹ fail 0`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1845`, `ℹ pass 1845`, `ℹ fail 0`.

- [ ] **Step 6: Commit**

```bash
git add src/engine/moduleB.js src/engine/moduleB.test.js
git ls-files --eol src/engine/moduleB.js src/engine/moduleB.test.js
git commit -F - <<'EOF'
feat(module-b): the market's mode

- moduleB: the seven modes in priority order. marketModeOf gives SELL-OFF
  (S1 or S2), WARMUP, HIGH, LOW (L1, L2, or an L1 not yet known) or NORMAL
  for the minute that just closed, and the mode under WARMUP (below). An
  unknown input is not met. SELL-OFF ends 30 minutes after its lowest
  close, as in V2.0 16.4.

Suite 1845/1845.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: both lines start `i/lf    w/lf`.

---

### Task 5: The hold, RISK's groups, the trade-from time and the actions

**Spec:** §8.2 (the hold; RISK's table, Stop and Reduce-only, "Stop wins"), §8.3 (actions by mode), §8.9 rules 1 and 3, §14.1 (the hysteresis row), §16.6.

**Files:**
- Modify: `src/engine/moduleB.js` (add the causes, the groups, `riskGroupOf`, `desiredMode`, `nextMode`, `tradeFromOf`, `actionsOf`; export them)
- Test: `src/engine/moduleB.test.js` (append 7)

**Interfaces:**
- Consumes: `MODES`, `MARKET_MODES`, `STOP_MODES` (Task 4).
- Produces:
  - `CAUSES` = `['restart', 'stale_data', 'swaps_behind', 'window_incomplete', 'anti_snipe', 'paused', 'daily_loss', 'claude_pause', 'state_manipulated', 'state_unknown']` (the order they are shown in); `REDUCE_ONLY` = `['daily_loss']`; `RISK_GROUPS` = `['stop', 'reduce_only']`.
  - `riskGroupOf(causes)` → `'stop' | 'reduce_only' | null`.
  - `desiredMode({ killed, causes, prevMode, clearSinceMs, marketMode, nowMs, holdMs })` → a mode.
  - `nextMode({ prev, desired, nowMs, holdMs })` → `{ mode, sinceMs }`; `prev` is the same shape or `null`.
  - `tradeFromOf({ from, to, nowSec, tradeFromSec })` → seconds (a minute start) or `null`.
  - `actionsOf({ mode, group, settings, heavyTokenPct, tokenValueShare, below })` → `{ buyFactor, sellFactor }`, each from 0 to 1. `below` is `marketModeOf`'s (Task 4); only WARMUP reads it, and there anything but `'high'`, `'low'` or `null` is off.

**Modes off:** nothing requires the module yet.

- [ ] **Step 1: Write the failing tests**

Append to `src/engine/moduleB.test.js`:

```js
// ---- The hold, RISK, the trade-from time and the actions (Module B plan, Task 5) ----
const { CAUSES, riskGroupOf, desiredMode, nextMode, tradeFromOf, actionsOf } = require('./moduleB');

test('RISK\'s group: Stop for any Stop cause, Reduce-only only when every cause is one; none without a cause (V2.0 8.2)', () => {
  assert.equal(CAUSES.length, 10);
  assert.ok(Object.isFrozen(CAUSES));
  assert.equal(riskGroupOf([]), null);
  assert.equal(riskGroupOf(null), null);
  assert.equal(riskGroupOf(['daily_loss']), 'reduce_only');
  assert.equal(riskGroupOf(['paused', 'daily_loss']), 'stop', 'Stop wins');
  for (const c of CAUSES.filter((x) => x !== 'daily_loss')) assert.equal(riskGroupOf([c]), 'stop', c);
  assert.equal(riskGroupOf(['something new']), 'stop', 'an unknown cause stops');
});

test('desiredMode: EMERGENCY while killed; RISK while a cause holds and B_MODE_HOLD_MIN after the last; else the market\'s', () => {
  const D = { killed: false, causes: [], prevMode: 'normal', clearSinceMs: null, marketMode: 'normal', nowMs: 1_000_000, holdMs: 300_000 };
  const want = (over) => desiredMode({ ...D, ...over });
  assert.equal(want({ killed: true, causes: ['paused'] }), 'emergency');
  assert.equal(want({ causes: ['anti_snipe'] }), 'risk');
  assert.equal(want({ prevMode: 'risk', clearSinceMs: 1_000_000 - 299_999 }), 'risk');
  assert.equal(want({ prevMode: 'risk', clearSinceMs: 1_000_000 - 300_000 }), 'normal');
  assert.equal(want({ prevMode: 'risk', clearSinceMs: null }), 'risk', 'no clear time known');
  assert.equal(want({ marketMode: 'low' }), 'low');
  assert.equal(want({ marketMode: null }), 'risk', 'no market mode yet');
  assert.equal(want({ marketMode: 'risk' }), 'risk', 'not a market mode');
});

test('nextMode: a higher mode replaces at once, a lower one waits B_MODE_HOLD_MIN (14.1: NORMAL 2 minutes into LOW)', () => {
  const holdMs = 300_000;
  const low = { mode: 'low', sinceMs: 1_000_000 };
  assert.deepEqual(nextMode({ prev: low, desired: 'normal', nowMs: 1_120_000, holdMs }), low, 'still LOW after 2 minutes');
  assert.deepEqual(nextMode({ prev: low, desired: 'normal', nowMs: 1_300_000, holdMs }), { mode: 'normal', sinceMs: 1_300_000 });
  assert.deepEqual(nextMode({ prev: low, desired: 'risk', nowMs: 1_000_001, holdMs }), { mode: 'risk', sinceMs: 1_000_001 }, 'RISK at once');
  assert.deepEqual(nextMode({ prev: low, desired: 'low', nowMs: 2_000_000, holdMs }), low, 'the same mode keeps its start');
  assert.deepEqual(nextMode({ prev: null, desired: 'risk', nowMs: 5, holdMs }), { mode: 'risk', sinceMs: 5 });
  assert.deepEqual(nextMode({ prev: { mode: 'bogus', sinceMs: 1 }, desired: 'warmup', nowMs: 5, holdMs }), { mode: 'warmup', sinceMs: 5 });
  assert.deepEqual(nextMode({ prev: low, desired: 'bogus', nowMs: 1_000_001, holdMs }), { mode: 'risk', sinceMs: 1_000_001 }, 'an unknown mode is RISK');
});

test('tradeFromOf: the next minute start after EMERGENCY, RISK or SELL-OFF ends; it never moves back (V2.0 8.9 rule 3)', () => {
  const t = 1_800_000_000; // a minute start
  assert.equal(tradeFromOf({ from: 'risk', to: 'warmup', nowSec: t, tradeFromSec: null }), t);
  assert.equal(tradeFromOf({ from: 'sell_off', to: 'normal', nowSec: t + 5, tradeFromSec: null }), t + 60);
  assert.equal(tradeFromOf({ from: 'emergency', to: 'low', nowSec: t + 59, tradeFromSec: t - 600 }), t + 60);
  assert.equal(tradeFromOf({ from: 'risk', to: 'normal', nowSec: t + 5, tradeFromSec: t + 120 }), t + 120);
  assert.equal(tradeFromOf({ from: 'risk', to: 'sell_off', nowSec: t, tradeFromSec: null }), null, 'into another stop mode');
  assert.equal(tradeFromOf({ from: 'normal', to: 'low', nowSec: t, tradeFromSec: t - 60 }), t - 60);
  assert.equal(tradeFromOf({ from: null, to: 'risk', nowSec: t, tradeFromSec: null }), null);
});

test('16.6: paused at 14:19 and resumed at 15:25: RISK until 15:30, then NORMAL, on candles from 15:30 only', () => {
  // A tick at each minute's start; the market says NORMAL throughout.
  const holdMs = 5 * 60_000;
  let cur = { mode: 'normal', sinceMs: at('14:00') * 60_000 };
  let clearSinceMs = at('14:00') * 60_000;
  let tradeFromSec = null;
  const seen = new Map();
  for (let k = at('14:18'); k <= at('15:31'); k += 1) {
    const nowMs = k * 60_000;
    const causes = k >= at('14:19') && k < at('15:25') ? ['paused'] : [];
    clearSinceMs = causes.length ? null : clearSinceMs ?? nowMs;
    const desired = desiredMode({ killed: false, causes, prevMode: cur.mode, clearSinceMs, marketMode: 'normal', nowMs, holdMs });
    const next = nextMode({ prev: cur, desired, nowMs, holdMs });
    tradeFromSec = tradeFromOf({ from: cur.mode, to: next.mode, nowSec: nowMs / 1000, tradeFromSec });
    cur = next;
    seen.set(k, cur.mode);
  }
  assert.deepEqual(['14:18', '14:19', '15:29', '15:30'].map((x) => seen.get(at(x))), ['normal', 'risk', 'risk', 'normal']);
  assert.equal(tradeFromSec, at('15:30') * 60, 'a trade needs candles from 15:30 on: the first at 15:31 or later');
});

test('actionsOf, the owner\'s defaults: no LOW buys, no HIGH trades, nothing in SELL-OFF, RISK Stop or EMERGENCY (V2.0 8.3)', () => {
  const act = (mode, group = null, extra = {}) => actionsOf({ mode, group, settings: SB, ...extra });
  assert.deepEqual(act('normal'), { buyFactor: 1, sellFactor: 1 });
  assert.deepEqual(act('warmup', null, { below: null }), { buyFactor: 0.5, sellFactor: 0.5 });
  // WARMUP never trades more than the mode under it (Module B plan, "Spec points" 14).
  assert.deepEqual(act('warmup', null, { below: 'low' }), { buyFactor: 0, sellFactor: 0 }, 'LOW under it: no buys, and no sells under the heavy edge');
  assert.deepEqual(act('warmup', null, { below: 'low', heavyTokenPct: 60, tokenValueShare: 0.7 }), { buyFactor: 0, sellFactor: 0.5 }, 'at the heavy edge: sells at half size');
  assert.deepEqual(act('warmup', null, { below: 'high' }), { buyFactor: 0, sellFactor: 0 }, 'HIGH under it: no trade');
  assert.deepEqual(act('warmup'), { buyFactor: 0, sellFactor: 0 }, 'nothing known under it: off');
  assert.deepEqual(act('warmup', null, { below: 'normal' }), { buyFactor: 0, sellFactor: 0 }, 'not one of the three: off');
  assert.deepEqual(act('high'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('low'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('low', null, { heavyTokenPct: 60, tokenValueShare: 0.7 }), { buyFactor: 0, sellFactor: 1 }, 'LOW sells at the heavy edge');
  assert.deepEqual(act('sell_off'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('risk', 'stop'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('risk', 'reduce_only'), { buyFactor: 0, sellFactor: 1 });
  assert.deepEqual(act('risk'), { buyFactor: 0, sellFactor: 0 }, 'RISK with no group known stops');
  assert.deepEqual(act('emergency'), { buyFactor: 0, sellFactor: 0 });
  assert.deepEqual(act('nonsense'), { buyFactor: 0, sellFactor: 0 });
});

test('actionsOf, V2.0\'s values: LOW buys at B_LOW_SHARE_SCALE_PCT and sells only at the heavy edge; HIGH sells with B_HIGH_SELLS', () => {
  const V2 = { ...SB, lowShareScalePct: 50, highSells: true };
  const low = (heavyTokenPct, tokenValueShare) => actionsOf({ mode: 'low', settings: V2, heavyTokenPct, tokenValueShare });
  assert.deepEqual(low(60, 0.59), { buyFactor: 0.5, sellFactor: 0 });
  assert.deepEqual(low(60, 0.6), { buyFactor: 0.5, sellFactor: 1 });
  assert.deepEqual(low(100, 1), { buyFactor: 0.5, sellFactor: 0 }, 'CANDLE_HEAVY_TOKEN_PCT 100: never');
  assert.deepEqual(low(60, NaN), { buyFactor: 0.5, sellFactor: 0 });
  assert.deepEqual(low(60, null), { buyFactor: 0.5, sellFactor: 0 });
  assert.deepEqual(actionsOf({ mode: 'high', settings: V2 }), { buyFactor: 0, sellFactor: 1 });
  assert.deepEqual(actionsOf({ mode: 'sell_off', settings: V2 }), { buyFactor: 0, sellFactor: 0 }, 'SELL-OFF never trades');
  const warm = (below, extra = {}) => actionsOf({ mode: 'warmup', settings: V2, below, ...extra });
  assert.deepEqual(warm(null), { buyFactor: 0.5, sellFactor: 0.5 });
  assert.deepEqual(warm('low'), { buyFactor: 0.5, sellFactor: 0 }, 'LOW under it: buys at 50%, sells only at the heavy edge');
  assert.deepEqual(warm('low', { heavyTokenPct: 60, tokenValueShare: 0.6 }), { buyFactor: 0.5, sellFactor: 0.5 });
  assert.deepEqual(warm('high'), { buyFactor: 0, sellFactor: 0.5 }, 'HIGH under it: sells at half size, never buys');
  assert.deepEqual(actionsOf({ mode: 'warmup', settings: { ...V2, lowShareScalePct: 20 }, below: 'low' }), { buyFactor: 0.2, sellFactor: 0 });
  assert.deepEqual(actionsOf({ mode: 'warmup', settings: { ...SB, warmupScalePct: 250 }, below: null }), { buyFactor: 1, sellFactor: 1 }, 'never above 1');
  assert.deepEqual(actionsOf({ mode: 'warmup', settings: { ...SB, warmupScalePct: 'x' }, below: null }), { buyFactor: 0, sellFactor: 0 });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleB.test.js`
Expected: FAIL. `ℹ tests 15`, `ℹ pass 8`, `ℹ fail 7`: each new test with a `TypeError` (`CAUSES` is undefined; `riskGroupOf is not a function`, and so on).

- [ ] **Step 3: Write the hold, the groups, the trade-from time and the actions**

Replace in `src/engine/moduleB.js`, this:

```js
module.exports = { MODES, MARKET_MODES, STOP_MODES, marketModeOf };
```

with this:

```js
// The RISK causes this slice sees (V2.0 8.2's RISK table; Module B plan, "Spec points" 10), in the
// order they are shown. daily_loss is the only Reduce-only one; every other cause is Stop.
const CAUSES = Object.freeze([
  'restart', 'stale_data', 'swaps_behind', 'window_incomplete', 'anti_snipe', 'paused', 'daily_loss', 'claude_pause',
  'state_manipulated', 'state_unknown',
]);
const REDUCE_ONLY = Object.freeze(['daily_loss']);
const RISK_GROUPS = Object.freeze(['stop', 'reduce_only']);

// RISK's group (V2.0 8.2): Reduce-only when every cause is a Reduce-only one; Stop when any is not
// ("When causes of both groups apply, Stop wins"); null with no cause.
function riskGroupOf(causes) {
  if (!Array.isArray(causes) || causes.length === 0) return null;
  return causes.every((c) => REDUCE_ONLY.includes(c)) ? 'reduce_only' : 'stop';
}

// The mode the causes and the market ask for (V2.0 8.2, 8.9 rule 1): EMERGENCY while killed; RISK
// while any cause holds, and until B_MODE_HOLD_MIN after the causes last cleared (clearSinceMs);
// else the market's mode. No market mode, or one that is not a market mode, is RISK.
function desiredMode({ killed, causes, prevMode, clearSinceMs, marketMode, nowMs, holdMs }) {
  if (killed) return 'emergency';
  if (causes.length) return 'risk';
  if (prevMode === 'risk' && !(Number.isFinite(clearSinceMs) && nowMs - clearSinceMs >= holdMs)) return 'risk';
  return MARKET_MODES.includes(marketMode) ? marketMode : 'risk';
}

// The hold (V2.0 8.2): a mode is held at least B_MODE_HOLD_MIN before a lower-priority mode replaces
// it; a higher-priority mode replaces it at once. A desired mode that is not a mode is RISK.
function nextMode({ prev, desired, nowMs, holdMs }) {
  const want = MODES.includes(desired) ? desired : 'risk';
  if (!prev || !MODES.includes(prev.mode) || !Number.isFinite(prev.sinceMs)) return { mode: want, sinceMs: nowMs };
  if (want === prev.mode) return prev;
  if (MODES.indexOf(want) < MODES.indexOf(prev.mode)) return { mode: want, sinceMs: nowMs };
  return nowMs - prev.sinceMs >= holdMs ? { mode: want, sinceMs: nowMs } : prev;
}

// V2.0 8.9 rule 3: when EMERGENCY, RISK or SELL-OFF ends, a trade needs a run of candles that all
// started at or after the next minute start, ceil(nowSec / 60) * 60, so all closed after the mode
// ended. It never moves back. → seconds, or tradeFromSec as it was.
function tradeFromOf({ from, to, nowSec, tradeFromSec = null }) {
  if (from === to || !STOP_MODES.includes(from) || STOP_MODES.includes(to)) return tradeFromSec;
  const end = Math.ceil(nowSec / 60) * 60;
  return Number.isFinite(tradeFromSec) ? Math.max(tradeFromSec, end) : end;
}

// A percentage as a factor from 0 to 1; anything that is not a number is 0 (off).
const pctOf = (x) => (known(x) ? Math.min(1, Math.max(0, x / 100)) : 0);

// The actions by mode (V2.0 8.3, with the owner's choice): the factor on each side's size, from 0
// (off) to 1. LOW sells only with the wallet's token share at or above CANDLE_HEAVY_TOKEN_PCT, which
// stands in for V2.0's B_BAND_MAX_PCT (its 100 never sells in LOW). WARMUP trades at
// B_WARMUP_SCALE_PCT, and never more on a side than the mode under it (`below`, marketModeOf's)
// allows, so the owner's stops hold in WARMUP too (Module B plan, "Spec points" 14). A `below` that
// is not 'high', 'low' or null is off. An unknown mode is off.
function actionsOf({ mode, group = null, settings: s, heavyTokenPct = 100, tokenValueShare = null, below }) {
  switch (mode) {
    case 'normal': return { buyFactor: 1, sellFactor: 1 };
    case 'warmup': {
      const w = pctOf(s.warmupScalePct);
      if (below === null) return { buyFactor: w, sellFactor: w };
      if (below !== 'high' && below !== 'low') return { buyFactor: 0, sellFactor: 0 };
      const under = actionsOf({ mode: below, group, settings: s, heavyTokenPct, tokenValueShare });
      return { buyFactor: Math.min(w, under.buyFactor), sellFactor: Math.min(w, under.sellFactor) };
    }
    case 'high': return { buyFactor: 0, sellFactor: s.highSells === true ? 1 : 0 };
    case 'low': {
      const heavy = known(heavyTokenPct) && heavyTokenPct < 100 && known(tokenValueShare) && tokenValueShare >= heavyTokenPct / 100;
      return { buyFactor: pctOf(s.lowShareScalePct), sellFactor: heavy ? 1 : 0 };
    }
    case 'risk': return group === 'reduce_only' ? { buyFactor: 0, sellFactor: 1 } : { buyFactor: 0, sellFactor: 0 };
    default: return { buyFactor: 0, sellFactor: 0 };
  }
}

module.exports = {
  MODES, MARKET_MODES, STOP_MODES, CAUSES, REDUCE_ONLY, RISK_GROUPS, marketModeOf, riskGroupOf, desiredMode, nextMode, tradeFromOf, actionsOf,
};
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/moduleB.test.js`
Expected: `ℹ tests 15`, `ℹ pass 15`, `ℹ fail 0`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1852`, `ℹ pass 1852`, `ℹ fail 0`.

- [ ] **Step 6: Commit**

```bash
git add src/engine/moduleB.js src/engine/moduleB.test.js
git ls-files --eol src/engine/moduleB.js src/engine/moduleB.test.js
git commit -F - <<'EOF'
feat(module-b): the hold, RISK's groups, the trade-from time and the actions

- moduleB: the RISK causes and their groups (Stop wins; daily_loss alone
  is Reduce-only). desiredMode and nextMode: RISK at once, out only after
  B_MODE_HOLD_MIN with no cause; a lower mode waits B_MODE_HOLD_MIN.
  tradeFromOf: after EMERGENCY, RISK or SELL-OFF, candles from the next
  minute on (V2.0 16.6).
- moduleB: actionsOf by mode, with the owner's defaults (no LOW buys, no
  HIGH trades) and V2.0's values behind B_LOW_SHARE_SCALE_PCT and
  B_HIGH_SELLS. WARMUP never trades more than the mode under it. A factor
  is never above 1; anything unknown is 0.

Suite 1852/1852.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: both lines start `i/lf    w/lf`.

---

### Task 6: `decideCandle` and the `state` check take the actions

**Spec:** §8.3 (actions by mode), §8.9 rule 3 (no trade on missed candles), §14.1 (the Module B rows), the hard lines.

**Files:**
- Create: `test/helpers/candleCorpus.js` (400 fixed cases), `test/fixtures/candleSignal.golden.json` (their answers before Module B)
- Modify: `src/engine/candleSignal.js` (an optional `moduleB`: the gate, the trade-from time, the factor, the reason's suffix)
- Modify: `src/risk/checks.js` (the `state` check reads `ctx.moduleB`)
- Modify: `src/agent/checkContext.js` (`checkProposal` takes `moduleB` and hands it to the checks)
- Test: `src/engine/candleSignal.modesOff.test.js` (new, 3 tests); `src/engine/candleSignal.test.js` (append 4); `src/risk/checks.test.js` (append 1); `src/agent/checkContext.test.js` (append 1)

**Interfaces:**
- Consumes: the step's answer shape `{ mode, group, causes, buyFactor, sellFactor, tradeFromSec }` ("Shared shapes"; Task 7 makes it); `MODES` (Task 4).
- Produces:
  - `decideCandle({ ..., depthCap = null, moduleB = null })`. With `moduleB` it adds three waits after every existing one: `buys_off` or `sells_off` (the side's factor is not above 0), `missed_candles` (the run started before `tradeFromSec`), and `below_min_trade` after the factor. A trade it shrank ends its reason with ` (<mode>: <n>% size)` and carries `full: { sizeQuote, reason }`, the size and reason it had before the factor, which Task 8's tick checks first ("Spec points" 24). A trade it did not shrink has no `full`.
  - `checkProposal({ ..., moduleB = null })`; runChecks' context gets `moduleB` only when it is not null.
  - The `state` check fails `buys are off (module B <mode>)` or `sells are off (module B <mode>)` when the proposal's side has a factor that is not above 0. An unknown mode reads `unknown`.
  - `candleCases(count = 400)` and `encode(value)` in `test/helpers/candleCorpus.js`.

**Modes off:** this task's golden test proves it. `decideCandle` answers the 400 fixed cases exactly as at 965c7c2, with `moduleB` left out, `null`, or neutral. The new code runs only when `moduleB` is given: the `state` check skips it when `ctx.moduleB` is `undefined` or `null`, and `checkProposal` adds it to the context only when it is set. Nothing passes a `moduleB` yet.

- [ ] **Step 1: Write the fixed cases**

Create `test/helpers/candleCorpus.js`:

```js
'use strict';
// 400 fixed decideCandle inputs (Module B plan, Task 6). test/fixtures/candleSignal.golden.json holds
// decideCandle's answers to them as written at 965c7c2, before Module B, and
// src/engine/candleSignal.modesOff.test.js checks that they never change with the modes off.
// Deterministic: a seeded generator, no clock.
const { STATE_TABLE } = require('../../src/engine/states');

// mulberry32: a small seeded generator, so every run draws the same cases.
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NOW = 6000 + 30; // 30 s into minute 100
const SETTINGS = Object.freeze({
  dropBps: 50, riseBps: 50, dropCandles: 3, upCandles: 2, buySharePct: 50, sellSharePct: 25, maxTokenPct: 80, memoryMin: 60,
  counterReactSec: 120, counterMinHits: 3, counterLookbackMin: 360, delayMaxSec: 20, sizeJitterPct: 25, minFlowQuote: 0,
  sellBelowBuy: false, heavyTokenPct: 100, heavySellSharePct: 25, buyFullSize: false, buyAboveSell: false,
});
const c = (minute, open, close, v = {}) => ({
  minute, open, close, high: Math.max(open, close), low: Math.min(open, close),
  outBuy: 0, outSell: 0, counterBuy: 0, counterSell: 0, ourBuy: 0, ourSell: 0, ...v,
});
// The closed candles before minute 100.
const RUNS = [
  [c(97, 100, 100), c(98, 100, 99, { outSell: 120, outBuy: 40 }), c(99, 99, 98, { outSell: 80 })], // a fall others sold
  [c(97, 100, 100), c(98, 100, 101, { outBuy: 60 }), c(99, 101, 102, { outBuy: 80 })], // a rise others bought
  [c(98, 100, 99.8, { outSell: 30 }), c(99, 99.8, 99.7, { outSell: 20 })], // a fall under the threshold
  [c(98, 100, 100), c(99, 100, 98, { ourSell: 90, outSell: 30 })], // our own sale
  [c(97, 100, 99, { outSell: 50 }), c(98, 99, 98, { outSell: 50 }), null], // a gap last
  [c(98, 100, 100), c(99, 100, 98, { counterSell: 500 })], // only counter-traders sold
  [c(98, 100, 100), c(99, 100, 102, { ourBuy: 90, outBuy: 30 })], // our own buy
  [c(98, 100, 101), c(99, 101, 102)], // a rise nobody bought
  [c(97, 100, 97, { outSell: 5000 }), c(98, 97, 95, { outSell: 3000, outBuy: 100 }), c(99, 95, 94, { outSell: 2000 })], // a dump
  [c(98, 100, 100.3, { outBuy: 5 }), c(99, 100.3, 100.6, { outBuy: 0.4 })], // a small rise
  [],
];
// Our own trades (ownTradesOf's rows) and the owner's (excludedTradesOf's; null: not all known).
const OWN = [
  [],
  [{ side: 'sell', time: NOW - 600, quote: 50, price: 97 }],
  [{ side: 'buy', time: NOW - 600, quote: 50, price: 103 }],
  [{ side: 'buy', time: NOW - 10, quote: 20, price: 98 }],
  [{ side: 'sell', time: NOW - 4000, quote: 50, price: 90 }],
];
const OWNER = [null, [], [{ side: 'sell', time: 5950 }], [{ side: 'buy', time: 5950 }], [{ side: 'sell', time: 5000 }]];
const JITTER = [{ delaySec: 0, size: 1 }, { delaySec: 45, size: 1 }, { delaySec: 0, size: 0.8 }, { delaySec: 10, size: 0.75 }];
const SETTING_VARIANTS = [
  {}, { minFlowQuote: 100 }, { heavyTokenPct: 60, heavySellSharePct: 50 }, { buyFullSize: true }, { buyAboveSell: true },
  { sellBelowBuy: true }, { dropCandles: 1, upCandles: 1 }, { dropBps: 300, riseBps: 300 },
];
const CAPITAL = [10000, 500, 30, 0];
const SHARE = [0, 0.5, 0.65, 0.85];
const SUGGEST = { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 };
const EFFECTIVE = [
  { state: 'calm' }, { state: 'volatile' }, { state: 'thin' }, { state: 'trending_down' }, { state: 'trending_up' },
  { state: 'manipulated' }, { state: 'unknown' }, null,
  { state: 'calm', suggest: { ...SUGGEST, size_mult: 0.5 } },
  { state: 'calm', suggest: { ...SUGGEST, allow_buys: false, allow_sells: false } },
];
const LIMITS = [{ maxTradePct: 5, maxTradeQuote: null }, { maxTradePct: 5, maxTradeQuote: '30' }, { maxTradePct: 20, maxTradeQuote: 1 }];
const STRATEGY = [{ sizeScale: 1, table: STATE_TABLE }, { sizeScale: 0.5, table: STATE_TABLE }, null];
const DEPTH = [null, { buy: 40, sell: 30 }, { buy: 0.5, sell: 0.5 }, { buy: null, sell: 30 }, 'x'];
const MIDS = [1, 0.99, 1.01, 1.03];
const ENGINE = Object.freeze({ minTradeQuote: '1' });

// `count` cases. An odd one draws every input. An even one keeps plain the inputs that most often
// stop a trade (a fall, a rise or a dump others made, the mid at the last close, no trades of ours
// or the owner's, no delay, capital 10000, a calm, volatile or trending_down state), so that more
// cases reach the size and the trade.
function candleCases(count = 400) {
  const rand = mulberry32(20261208);
  const pick = (list) => list[Math.floor(rand() * list.length)];
  const cases = [];
  for (let i = 0; i < count; i += 1) {
    const wide = i % 2 === 1;
    const candles = wide ? pick(RUNS) : pick([RUNS[0], RUNS[1], RUNS[8], RUNS[9]]);
    const last = candles.length ? candles[candles.length - 1] : null;
    cases.push({
      candles,
      mid: (last ? last.close : 100) * (wide ? pick(MIDS) : 1),
      nowSec: NOW,
      ownTrades: wide ? pick(OWN) : [],
      ownerTrades: wide ? pick(OWNER) : [],
      jitter: wide ? pick(JITTER) : { delaySec: 0, size: pick([1, 0.8]) },
      settings: { ...SETTINGS, ...pick(SETTING_VARIANTS) },
      capitalQuote: wide ? pick(CAPITAL) : 10000,
      tokenValueShare: wide ? pick(SHARE) : pick([0.5, 0.65]),
      effective: wide ? pick(EFFECTIVE) : pick([EFFECTIVE[0], EFFECTIVE[1], EFFECTIVE[3]]),
      engine: ENGINE,
      limits: pick(LIMITS),
      strategy: pick(STRATEGY),
      depthCap: wide ? pick(DEPTH) : pick([null, DEPTH[1]]),
    });
  }
  return cases;
}

// JSON that keeps what JSON.stringify loses: -0, NaN, the infinities and undefined.
function encode(value) {
  return JSON.stringify(value, (key, x) => {
    if (x === undefined) return '<undefined>';
    if (typeof x !== 'number') return x;
    if (Object.is(x, -0)) return '<-0>';
    if (Number.isNaN(x)) return '<NaN>';
    if (x === Infinity) return '<Infinity>';
    if (x === -Infinity) return '<-Infinity>';
    return x;
  });
}

module.exports = { candleCases, encode, NOW, SETTINGS };
```

- [ ] **Step 2: Write the golden file from today's `decideCandle`**

Run this before any change to `src/engine/candleSignal.js`. The first line proves the file is as it was at 965c7c2; stop if it prints nothing.

```bash
git diff --quiet 965c7c2 -- src/engine/candleSignal.js && echo "candleSignal.js is as at 965c7c2"
node -e "const fs = require('fs'); const { candleCases, encode } = require('./test/helpers/candleCorpus'); const { decideCandle } = require('./src/engine/candleSignal'); fs.mkdirSync('test/fixtures', { recursive: true }); fs.writeFileSync('test/fixtures/candleSignal.golden.json', '[\n' + candleCases().map((c) => encode(decideCandle(c))).join(',\n') + '\n]\n');"
node -e "const g = require('./test/fixtures/candleSignal.golden.json'); console.log(g.length, g.filter((r) => r.action === 'buy').length, g.filter((r) => r.action === 'sell').length)"
```

Expected: `candleSignal.js is as at 965c7c2`, then `400 75 24`: 400 answers, 75 of them buys and 24 sells. Never write this file again: it is the record of the strategy before Module B.

- [ ] **Step 3: Write the failing tests**

Create `src/engine/candleSignal.modesOff.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { decideCandle } = require('./candleSignal');
const { candleCases, encode } = require('../../test/helpers/candleCorpus');
const GOLDEN = require('../../test/fixtures/candleSignal.golden.json');

// Modes off changes nothing (Module B plan, Task 6). test/fixtures/candleSignal.golden.json holds
// decideCandle's answers to the 400 fixed cases of test/helpers/candleCorpus.js as written at
// 965c7c2, before Module B. They must stay byte for byte, with moduleB left out, null, or neutral
// (NORMAL, both factors 1, no trade-from time).
const NEUTRAL = Object.freeze({ mode: 'normal', group: null, causes: Object.freeze([]), buyFactor: 1, sellFactor: 1, tradeFromSec: null });

test('modes off or neutral: decideCandle answers the 400 fixed cases byte for byte as before Module B', () => {
  const cases = candleCases();
  assert.equal(cases.length, 400);
  assert.equal(GOLDEN.length, 400);
  cases.forEach((c, i) => {
    const want = JSON.stringify(GOLDEN[i]);
    assert.equal(encode(decideCandle(c)), want, `case ${i}, moduleB left out`);
    assert.equal(encode(decideCandle({ ...c, moduleB: null })), want, `case ${i}, moduleB null`);
    assert.equal(encode(decideCandle({ ...c, moduleB: NEUTRAL })), want, `case ${i}, moduleB neutral`);
  });
});

test('the fixed cases reach buys, sells, 20 kinds of wait and the depth cap', () => {
  assert.deepEqual([...new Set(GOLDEN.map((r) => r.action))].sort(), ['buy', 'sell', 'wait']);
  const waits = new Set(GOLDEN.filter((r) => r.action === 'wait').map((r) => r.reason));
  assert.ok(waits.size >= 20, [...waits].join(', '));
  assert.ok(GOLDEN.some((r) => r.depthCapQuote !== undefined));
});

test('in every mode, with any factor or trade-from time, Module B never adds a trade nor grows one', () => {
  const variants = [];
  for (const mode of ['emergency', 'risk', 'sell_off', 'warmup', 'high', 'low', 'normal']) {
    for (const [buyFactor, sellFactor] of [[0, 0], [0, 1], [1, 0], [0.5, 0.5], [1, 1], [2, 2], [NaN, -1]]) {
      for (const tradeFromSec of [null, 97 * 60, 99 * 60, 100 * 60]) variants.push({ mode, group: null, causes: [], buyFactor, sellFactor, tradeFromSec });
    }
  }
  candleCases().forEach((c, i) => {
    const off = decideCandle(c);
    for (const b of variants) {
      const on = decideCandle({ ...c, moduleB: b });
      if (on.action === 'wait') continue;
      assert.equal(on.action, off.action, `case ${i}: ${JSON.stringify(b)}`);
      assert.ok(on.sizeQuote <= off.sizeQuote, `case ${i}: ${on.sizeQuote} > ${off.sizeQuote} with ${JSON.stringify(b)}`);
      // A shrunk trade carries the trade it shrank, which the tick checks first (Task 8).
      if (on.sizeQuote < off.sizeQuote) assert.deepEqual(on.full, { sizeQuote: off.sizeQuote, reason: off.reason }, `case ${i}: ${JSON.stringify(b)}`);
      else assert.equal(on.full, undefined, `case ${i}: ${JSON.stringify(b)}`);
    }
  });
});
```

Append to `src/engine/candleSignal.test.js`:

```js
// ---- Module B's actions (Module B plan, Task 6; V2.0 8.3, 8.9 rule 3) ----
const B = (over = {}) => ({ mode: 'normal', group: null, causes: [], buyFactor: 1, sellFactor: 1, tradeFromSec: null, ...over });

test('Module B: a side its mode has off waits buys_off or sells_off, after every other wait', () => {
  waits(decide({ moduleB: B({ mode: 'low', buyFactor: 0, sellFactor: 0 }) }), 'buys_off');
  waits(decide({ candles: RISE, mid: 102, moduleB: B({ mode: 'high', buyFactor: 0, sellFactor: 0 }) }), 'sells_off');
  assert.equal(decide({ candles: RISE, mid: 102, moduleB: B({ mode: 'high', buyFactor: 0, sellFactor: 1 }) }).action, 'sell', 'HIGH with B_HIGH_SELLS');
  waits(decide({ moduleB: B({ mode: 'risk', group: 'stop', causes: ['paused'], buyFactor: 0, sellFactor: 0 }) }), 'buys_off');
  waits(decide({ moduleB: B({ buyFactor: NaN }) }), 'buys_off');
  // A wait the strategy makes without the modes comes first.
  const off = B({ mode: 'low', buyFactor: 0 });
  waits(decide({ candles: [candle(100, 99.7, { outSell: 50 })], mid: 99.7, moduleB: off }), 'no_move');
  waits(decide({ ownTrades: [{ side: 'buy', time: NOW - 5, quote: 1, price: 98 }], moduleB: off }), 'traded_this_candle');
  waits(decide({ capitalQuote: 30, limits: { maxTradePct: 1, maxTradeQuote: null }, moduleB: off }), 'below_min_trade');
});

test('Module B: a factor under 1 shrinks the size once, after every cap, and the reason says so; 1 changes nothing', () => {
  const warm = B({ mode: 'warmup', buyFactor: 0.5, sellFactor: 0.5 });
  const bought = decide({ moduleB: warm });
  assert.deepEqual([bought.action, bought.sizeQuote], ['buy', 40], 'half of the 80 it buys without the modes');
  assert.match(bought.reason, /^2 red candles fell 2\.00% on outside selling: buying 50% of it \(warmup: 50% size\)$/);
  assert.deepEqual(bought.full, { sizeQuote: 80, reason: '2 red candles fell 2.00% on outside selling: buying 50% of it' }, 'the trade it shrank, for the tick to check first');
  const sold = decide({ candles: RISE, mid: 102, moduleB: warm });
  assert.deepEqual([sold.action, sold.sizeQuote], ['sell', 10], 'half of the 20 it sells without the modes');
  assert.match(sold.reason, /: selling 25% of the last candle's \(warmup: 50% size\)$/);
  assert.deepEqual(decide({ moduleB: B() }), decide(), 'NORMAL: exactly as without the modes');
  assert.deepEqual(decide({ moduleB: B({ buyFactor: 7 }) }), decide(), 'never above 1');
  assert.equal(decide({ moduleB: B({ mode: 'low', buyFactor: 0.5 }) }).sizeQuote, 40);
  assert.equal(decide({ capitalQuote: 30 }).sizeQuote, 1.5, 'without the modes: 5% of 30');
  waits(decide({ capitalQuote: 30, moduleB: warm }), 'below_min_trade');
});

test('Module B: after EMERGENCY, RISK or SELL-OFF, a run that started before tradeFromSec waits missed_candles (V2.0 8.9 rule 3)', () => {
  // FALL_AT: candle 97 flat, 98 and 99 red. RISE_AT: 98 and 99 green.
  assert.deepEqual(decide({ candles: FALL_AT, moduleB: B({ tradeFromSec: 98 * 60 }) }), decide({ candles: FALL_AT }), 'the run starts at 98');
  waits(decide({ candles: FALL_AT, moduleB: B({ tradeFromSec: 98 * 60 + 1 }) }), 'missed_candles');
  waits(decide({ candles: RISE_AT, mid: 102, moduleB: B({ tradeFromSec: 99 * 60 }) }), 'missed_candles');
  const fresh = minutesFrom([candle(100, 100), candle(100, 98, { outSell: 100 })], 98);
  const r = decide({ candles: fresh, moduleB: B({ tradeFromSec: 99 * 60 }) });
  assert.deepEqual([r.action, r.sizeQuote], ['buy', 50], 'a run of candle 99 alone');
  waits(decide({ candles: FALL_AT, moduleB: B({ tradeFromSec: undefined }) }), 'missed_candles');
  waits(decide({ candles: [{ ...candle(100, 99, { outSell: 100 }), minute: undefined }], moduleB: B({ tradeFromSec: 0 }) }), 'missed_candles');
});

test('Module B, the 14.1 row: a red run with 0.4 of organic net selling waits flow_too_small (V2.0\'s below_min_flow); 0.5 trades', () => {
  // B_MODES=true needs CANDLE_MIN_FLOW_QUOTE above 0 (Task 1); 0.5 is V2.0's B_MIN_FLOW_HYPE.
  const settings = { ...SETTINGS, minFlowQuote: 0.5 };
  const run = (outSell) => [candle(100, 100), candle(100, 98, { outSell })];
  const engine = { minTradeQuote: '0.05' };
  for (const b of [B(), B({ mode: 'warmup', buyFactor: 0.5, sellFactor: 0.5 })]) {
    waits(decide({ candles: run(0.4), settings, engine, moduleB: b }), 'flow_too_small');
    assert.equal(decide({ candles: run(0.5), settings, engine, moduleB: b }).action, 'buy', b.mode);
  }
});
```

Append to `src/risk/checks.test.js`:

```js
// state, with Module B (Module B plan, Task 6; V2.0 8.3)
test('state: a side Module B\'s mode has off blocks, naming the mode; without moduleB nothing changes', () => {
  const B = (mode, buyFactor, sellFactor) => ({ mode, group: null, causes: [], buyFactor, sellFactor, tradeFromSec: null });
  const low = C.state(riskCtx({ moduleB: B('low', 0, 0) }));
  blocked(low, 'state');
  assert.equal(low.detail, 'buys are off (module B low)');
  ok(C.state(riskCtx({ moduleB: B('warmup', 0.5, 0.5) })), 'state');
  ok(C.state(riskCtx({ proposal: sell(), moduleB: B('high', 0, 1) })), 'state');
  const high = C.state(riskCtx({ proposal: sell(), moduleB: B('high', 0, 0) }));
  assert.equal(high.detail, 'sells are off (module B high)');
  for (const f of [NaN, '1', null, undefined, -1, 0]) blocked(C.state(riskCtx({ moduleB: B('normal', f, 1) })), 'state');
  assert.equal(C.state(riskCtx({ moduleB: B('nonsense', 0, 0) })).detail, 'buys are off (module B unknown)');
  assert.equal(C.state(riskCtx({ moduleB: 'x' })).detail, 'buys are off (module B unknown)');
  assert.deepEqual(C.state(riskCtx({ moduleB: null })), C.state(riskCtx()));
  assert.deepEqual(C.state(riskCtx({ moduleB: undefined })), C.state(riskCtx()));
  assert.equal(C.state(riskCtx({ moduleB: B('normal', 1, 1), effective: { state: 'manipulated' } })).detail, 'state manipulated', 'the existing tests come first');
});
```

Append to `src/agent/checkContext.test.js`:

```js
test('checkProposal hands Module B\'s actions to the state check; without them it checks as before (Module B plan, Task 6)', async () => {
  const c = riskCtx({ proposal: { action: 'buy' } });
  const stateCheck = async (extra) => (await checkProposal({
    db, config: GUARDS, poolInfo: { quoteDecimals: 18, quoteIsNative: true }, mode: 'paper', read: c.poolRead, readAt: NOW_MS, now: () => NOW_MS,
    proposal: c.proposal, limits: c.limits, state: c.state, effective: c.effective, capitalQuote: c.capitalQuote,
    portfolio: { peakCapitalQuote: 100, dayStartCapitalQuote: 100 }, balances: c.balances, stateTable: undefined, ourAddress: US, ...extra,
  })).results.find((r) => r.code === 'state');
  const low = await stateCheck({ moduleB: { mode: 'low', group: null, causes: [], buyFactor: 0, sellFactor: 0, tradeFromSec: null } });
  assert.deepEqual([low.ok, low.detail], [false, 'buys are off (module B low)']);
  const off = await stateCheck({});
  assert.deepEqual([off.ok, off.detail], [true, 'calm']);
  assert.deepEqual(await stateCheck({ moduleB: null }), off);
});
```

- [ ] **Step 4: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/candleSignal.modesOff.test.js src/engine/candleSignal.test.js src/risk/checks.test.js src/agent/checkContext.test.js`
Expected: FAIL. `ℹ tests 112`, `ℹ pass 107`, `ℹ fail 5`. The three golden tests pass already: today's `decideCandle` ignores a `moduleB` it does not know, so nothing is shrunk and no `full` is expected. So does the 14.1 test: the flow minimum is today's. The other three new `candleSignal.test.js` tests fail (a buy where a wait was expected), and so do the new `state` test and the new `checkProposal` test (the check passes).

- [ ] **Step 5: Give `decideCandle` the actions**

Replace in `src/engine/candleSignal.js`, this:

```js
//   strategy     the active version's view: targetTokenPct is not used here, sizeScale and table are
```

with this:

```js
//   strategy     the active version's view: targetTokenPct is not used here, sizeScale and table are
//   moduleB      Module B's actions for this tick (src/agent/moduleBStep.js; V2.0 8.3, 8.9 rule 3), or
//                null with B_MODES off, and then nothing below changes. After every other wait, a side
//                it has off waits buys_off or sells_off, a run that started before its tradeFromSec
//                waits missed_candles, and a factor under 1 shrinks the size once, after every cap
//                (the answer's `full` is then the trade before it: { sizeQuote, reason })
```

Replace in `src/engine/candleSignal.js`, this:

```js
const pct = (x) => `${(x * 100).toFixed(2)}%`;
```

with this:

```js
const pct = (x) => `${(x * 100).toFixed(2)}%`;
// Module B's factor on a side (V2.0 8.3): never above 1; anything that is not a number is 0 (off).
const sideFactor = (b, action) => {
  const f = action === 'buy' ? b.buyFactor : b.sellFactor;
  return typeof f === 'number' && Number.isFinite(f) ? Math.min(1, Math.max(0, f)) : 0;
};
```

Replace in `src/engine/candleSignal.js`, this:

```js
function decideCandle({ candles, mid, nowSec, ownTrades = [], ownerTrades, jitter, settings, capitalQuote, tokenValueShare, effective, engine, limits, strategy, depthCap = null }) {
```

with this:

```js
function decideCandle({ candles, mid, nowSec, ownTrades = [], ownerTrades, jitter, settings, capitalQuote, tokenValueShare, effective, engine, limits, strategy, depthCap = null, moduleB = null }) {
```

Replace in `src/engine/candleSignal.js`, this:

```js
  const sizeQuote = Math.min(maxTrade, flow) * stateMult * suggest.size_mult * sizeScale * shrink;
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return withCap(no('below_min_trade'));
```

with this:

```js
  const fullQuote = Math.min(maxTrade, flow) * stateMult * suggest.size_mult * sizeScale * shrink;
  if (!(fullQuote >= Number(engine.minTradeQuote))) return withCap(no('below_min_trade'));
  // Module B (V2.0 8.3, 8.9 rule 3), after every wait above, so it only ever takes a trade away or
  // shrinks it. A side its mode has off waits buys_off or sells_off, as the state table's does. A run
  // that started before tradeFromSec (when EMERGENCY, RISK or SELL-OFF ended) waits missed_candles:
  // a missed candle is never traded late. A factor under 1 shrinks the size once, after every cap.
  // With moduleB null, bFactor is 1 and the size is fullQuote.
  const bFactor = moduleB ? sideFactor(moduleB, action) : 1;
  if (!(bFactor > 0)) return withCap(no(action === 'buy' ? 'buys_off' : 'sells_off'));
  const trigger = action === 'buy' ? reds : greens; // the run the trade answers
  if (moduleB && moduleB.tradeFromSec !== null && !(trigger[0].minute * MINUTE >= moduleB.tradeFromSec)) return withCap(no('missed_candles'));
  const sizeQuote = fullQuote * bFactor;
  if (!(sizeQuote >= Number(engine.minTradeQuote))) return withCap(no('below_min_trade'));
```

Replace in `src/engine/candleSignal.js`, this:

```js
  return withCap({ action, reason, d, t, sizeQuote, state });
```

with this:

```js
  // A trade Module B shrank says so, " (warmup: 50% size)", and carries the size and reason it had
  // before the factor: the tick checks that full trade first, so a check that refuses it refuses
  // the smaller one too (Module B plan, "Spec points" 24).
  if (bFactor < 1) {
    const scaled = `${reason} (${moduleB.mode}: ${Math.round(bFactor * 100)}% size)`;
    return withCap({ action, reason: scaled, d, t, sizeQuote, state, full: { sizeQuote: fullQuote, reason } });
  }
  return withCap({ action, reason, d, t, sizeQuote, state });
```

- [ ] **Step 6: Give the `state` check and `checkProposal` the mode**

Replace in `src/risk/checks.js`, this:

```js
const { priceMoveBps } = require('../market/price');
```

with this:

```js
const { priceMoveBps } = require('../market/price');
const { MODES } = require('../engine/moduleB');
```

Replace in `src/risk/checks.js`, this:

```js
  if (ctx.proposal.action === 'sell' && !(row.allowSells && suggest.allow_sells !== false)) return fail(code, `sells are off (${s})`);
  return pass(code, s);
```

with this:

```js
  if (ctx.proposal.action === 'sell' && !(row.allowSells && suggest.allow_sells !== false)) return fail(code, `sells are off (${s})`);
  // Module B (V2.0 8.3): the side must be on in the mode the decision was made in. decideCandle has
  // already waited buys_off or sells_off; this only adds a way to fail. Absent with the modes off.
  const b = ctx.moduleB;
  if (b !== undefined && b !== null) {
    const isBuy = ctx.proposal.action === 'buy';
    const f = isBuy ? b.buyFactor : b.sellFactor;
    const named = MODES.includes(b.mode) ? b.mode : 'unknown';
    if (!(typeof f === 'number' && f > 0)) return fail(code, `${isBuy ? 'buys' : 'sells'} are off (module B ${named})`);
  }
  return pass(code, s);
```

Replace in `src/agent/checkContext.js`, this:

```js
// from the trading wallet's own last swap of the other side too (lastOfSide). → runChecks' result.
```

with this:

```js
// from the trading wallet's own last swap of the other side too (lastOfSide). `moduleB` is Module B's
// actions for this tick (null with B_MODES off): the `state` check reads it. → runChecks' result.
```

Replace in `src/agent/checkContext.js`, this:

```js
  ourAddress = null, counters = null, excluded = config.excludedWallets,
}) {
```

with this:

```js
  ourAddress = null, counters = null, excluded = config.excludedWallets, moduleB = null,
}) {
```

Replace in `src/agent/checkContext.js`, this:

```js
    ...(support ? { support, sideMove60mBps: stats.sideMove60mBps } : {}),
  });
```

with this:

```js
    ...(support ? { support, sideMove60mBps: stats.sideMove60mBps } : {}),
    ...(moduleB ? { moduleB } : {}),
  });
```

- [ ] **Step 7: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/engine/candleSignal.modesOff.test.js src/engine/candleSignal.test.js src/risk/checks.test.js src/agent/checkContext.test.js`
Expected: `ℹ tests 112`, `ℹ pass 112`, `ℹ fail 0`. The golden tests still pass after the change: that is the proof that modes off changes nothing.

- [ ] **Step 8: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1861`, `ℹ pass 1861`, `ℹ fail 0`.

- [ ] **Step 9: Commit**

```bash
git add test/helpers/candleCorpus.js test/fixtures/candleSignal.golden.json src/engine/candleSignal.js src/engine/candleSignal.modesOff.test.js src/engine/candleSignal.test.js src/risk/checks.js src/risk/checks.test.js src/agent/checkContext.js src/agent/checkContext.test.js
git ls-files --eol test/helpers/candleCorpus.js test/fixtures/candleSignal.golden.json src/engine/candleSignal.js src/engine/candleSignal.modesOff.test.js src/engine/candleSignal.test.js src/risk/checks.js src/risk/checks.test.js src/agent/checkContext.js src/agent/checkContext.test.js
git commit -F - <<'EOF'
feat(module-b): decideCandle and the state check take Module B's actions

- candleSignal: an optional moduleB. After every existing wait, a side the
  mode has off waits buys_off or sells_off, a run that started before
  tradeFromSec waits missed_candles (V2.0 8.9 rule 3), and a factor under 1
  shrinks the size once, after every cap, with " (<mode>: <n>% size)" on
  the reason and the unshrunk trade in `full`. A factor is never above 1;
  anything unknown is 0.
- checks: the state check fails a side the mode has off; checkProposal
  hands it moduleB. Without moduleB both run as before.
- tests: a golden file of decideCandle's answers to 400 fixed cases,
  written before the change, holds byte for byte with moduleB left out,
  null or neutral; no mode, factor or trade-from time adds or grows a
  trade; V2.0 14.1's 0.4 of net selling waits flow_too_small.

Suite 1861/1861.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: each of the nine lines starts `i/lf    w/lf`.

---

### Task 7: The Module B step

**Spec:** §7.5 (the gates: freshness, ingest, completeness), §8.2 (RISK's causes, the hold), §8.9 rules 1, 3 and 5 (restart, restore, the trade-from time), §14.1 (anti-snipe, market data, restart during SELL-OFF), §16.6.

**Files:**
- Create: `src/agent/moduleBStep.js`
- Test: `src/agent/moduleBStep.test.js` (new, 7 tests)

**Interfaces:**
- Consumes:
  - `windowInputs`, `v30History`, `baselineOf`, `WINDOW_SEC`, `BUCKET_SEC` (Tasks 2, 3);
  - `MODES`, `CAUSES`, `marketModeOf`, `riskGroupOf`, `desiredMode`, `nextMode`, `tradeFromOf`, `actionsOf` (Tasks 4, 5);
  - `swapsSince(db, sinceBlockTime)` (`src/db/swaps.js`); `patchState`, `activePauses` (`src/db/state.js`); `CHECKS.anti_snipe` (`src/risk/checks.js`); `emitStatus(db, config, { reason })` (`src/agent/commands.js`);
  - the market step's answer `m` (`src/agent/marketStep.js`): `m.read` (`blockTime`, `buyFee`, `totalFee`, `earlyBuyFeeUntil`), `m.tape` (`points`, `swaps`: the last day's, `complete`), `m.val.tokenValueShare`, `m.effective` (`state`, `suggest.pause_minutes`); `m` is `null` when the read failed.
- Produces: `createModuleBStep({ db, config, log, tradingAddress, excluded })` → `async ({ state, nowMs, m }) => ({ state, moduleB })`. `moduleB` is the frozen answer in "Shared shapes", or `null` with `B_MODES` off. It writes `state.moduleB` (the shape in "Shared shapes") when it changes. On a change of mode or RISK group it logs `module B: <from> -> <mode>[ (<group>: <causes|holding>)]` and sends a `status` event with reason `module_b`.

**Modes off:** the step answers `{ state, moduleB: null }` with the same `state`, and reads, writes, logs and sends nothing (test 1). Nothing calls it until Task 8.

- [ ] **Step 1: Write the failing tests**

Create `src/agent/moduleBStep.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createModuleBStep } = require('./moduleBStep');
const { getState, patchState } = require('../db/state');
const { insertSwaps } = require('../db/swaps');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');

// Module B's step (Module B plan, Task 7; V2.0 7.5, 8.2, 8.9, 14.1, 16.6), on a real database.
const ENV = { STRATEGY_MODE: 'candle', B_MODES: 'true', B_MODE_HOLD_MIN: '1', CANDLE_MIN_FLOW_QUOTE: '0.5' };
const T0 = 1_800_000_000; // a :00 bucket start: the agent's first read with B_MODES=true
const US = '0x00000000000000000000000000000000000000d4';
const A = '0x00000000000000000000000000000000000000a1';
const B = '0x00000000000000000000000000000000000000b2';
const CALM = Object.freeze({
  state: 'calm', source: 'rules', reasons: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: null,
});
// The market step's answer at chain time `sec`: a read, a tape of 31 one-minute points at `mid` (or
// the `points` given) with the given swaps, and a valuation.
const mAt = (sec, { complete = true, swaps = [], mid = 0.001, buyFee = 2000, effective = CALM, tokenValueShare = 0.5, points = null } = {}) => ({
  read: { blockNumber: sec, blockTime: sec, mid, totalFee: 2000, buyFee, earlyBuyFeeUntil: 0 },
  tape: { points: points || Array.from({ length: 31 }, (_, k) => ({ blockTime: sec - (30 - k) * 60, mid })), swaps, complete },
  val: { capitalQuote: 1000, tokenValueShare },
  effective,
});

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// The step as one agent process builds it. at(sec): a tick at chain time `sec`, the server clock
// with it; none(nowMs): a tick whose read failed.
async function stepper(env = ENV) {
  const config = liveConfig(env);
  const log = quietLog();
  const step = createModuleBStep({ db, config, log, tradingAddress: US, excluded: [] });
  const at = async (sec, opts = {}) => step({ state: await getState(db, config), nowMs: sec * 1000, m: mAt(sec, opts) });
  const none = async (nowMs) => step({ state: await getState(db, config), nowMs, m: null });
  return { config, log, step, at, none };
}
const statuses = async () => (await db.collection('events').find({ type: 'status' }).sort({ seq: 1 }).toArray()).map((e) => e.data.reason);
const stored = async () => (await db.collection('state').findOne({ _id: 'agent' })).moduleB;
const plain = (b) => ({ ...b, causes: [...b.causes] });

test('B_MODES off: no moduleB; nothing stored, logged or sent', async () => {
  const { config, log, step } = await stepper({ STRATEGY_MODE: 'candle' });
  const state = await getState(db, config);
  const out = await step({ state, nowMs: T0 * 1000, m: mAt(T0) });
  assert.equal(out.moduleB, null);
  assert.equal(out.state, state);
  assert.equal(await stored(), undefined);
  assert.deepEqual([await statuses(), log.lines], [[], []]);
});

test('a fresh start: RISK (restart) until the 30-minute window is covered, B_MODE_HOLD_MIN more, then WARMUP; a pool with no swap reads LOW under it, so no trade', async () => {
  const { at, log } = await stepper();
  const first = (await at(T0)).moduleB;
  assert.deepEqual(plain(first), { mode: 'risk', group: 'stop', causes: ['restart'], buyFactor: 0, sellFactor: 0, tradeFromSec: null });
  assert.ok(Object.isFrozen(first) && Object.isFrozen(first.causes));
  assert.deepEqual((await at(T0 + 30 * 60)).moduleB.causes, ['restart'], 'the window [T0, T0 + 30 min) starts before the first read');
  assert.deepEqual(plain((await at(T0 + 31 * 60)).moduleB), { mode: 'risk', group: 'stop', causes: [], buyFactor: 0, sellFactor: 0, tradeFromSec: null }, 'covered: the hold');
  const warm = (await at(T0 + 32 * 60)).moduleB;
  assert.deepEqual(plain(warm), { mode: 'warmup', group: null, causes: [], buyFactor: 0, sellFactor: 0, tradeFromSec: T0 + 32 * 60 }, 'LOW under WARMUP: no buys by the owner\'s default, no sells under the heavy edge');
  const doc = await stored();
  assert.deepEqual([doc.coveredFrom, doc.mode, doc.since, doc.tradeFromSec], [T0 + 1, 'warmup', new Date((T0 + 32 * 60) * 1000), T0 + 32 * 60]);
  assert.deepEqual(doc.market, { mode: 'warmup', minute: T0 / 60 + 31, episode: null, below: 'low' });
  assert.deepEqual(doc.baseline, { ready: false, samples: 0, median: null, mad: null, base: 1, bucketEnd: T0 + 1800 });
  assert.deepEqual(doc.inputs, { at: T0 + 32 * 60, v30: 0, ns30: 0, i30: null, n30: 0, sellers30: 0, runs30: 0, hi30: 0.001, p: 0.001 });
  assert.deepEqual(await statuses(), ['module_b', 'module_b']);
  assert.deepEqual(log.lines.map((l) => l.message), ['module B: start -> risk (stop: restart)', 'module B: risk -> warmup']);
});

test('a restart is RISK (restart) again until the window is covered from the stored first read; then the hold (V2.0 8.9 rule 5)', async () => {
  const one = await stepper();
  for (const k of [0, 31, 32]) await one.at(T0 + k * 60);
  const two = await stepper(); // a new process on the same database
  assert.deepEqual((await two.at(T0 + 40 * 60, { complete: false })).moduleB.causes, ['restart']);
  const held = (await two.at(T0 + 40 * 60 + 5)).moduleB;
  assert.deepEqual([held.mode, held.causes], ['risk', []]);
  assert.equal((await stored()).coveredFrom, T0 + 1);
  const back = (await two.at(T0 + 41 * 60 + 5)).moduleB;
  assert.deepEqual([back.mode, back.tradeFromSec], ['warmup', T0 + 42 * 60]);
  assert.equal(two.log.lines[0].message, 'module B: start (stopped in warmup) -> risk (stop: restart)');
});

test('a restart after a downtime with no reads of its own: the refilled swaps\' prices make the candles, so a sell-off in it is SELL-OFF after the hold (V2.0 7.2, 8.9 rule 5)', async () => {
  const one = await stepper();
  for (const k of [0, 31, 32]) await one.at(T0 + k * 60);
  // Down from T0 + 32 min. The ingest refills six sells of 1 from four wallets, every other minute
  // from T0 + 41 min, each 1% lower. The agent's own reads stop at T0 + 32 min.
  const C3 = '0x00000000000000000000000000000000000000c3';
  const C4 = '0x00000000000000000000000000000000000000c4';
  const sellers = [A, B, C3, C4];
  const swaps = Array.from({ length: 6 }, (_, j) => {
    const blockTime = T0 + (41 + 2 * j) * 60 + 10;
    return {
      txHash: `0x${(j + 1).toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber: blockTime, blockTime, trader: sellers[j % 4], side: 'sell', quote: 1, ours: false,
      priceAfter: 0.001 * 0.99 ** (j + 1),
    };
  });
  const mid = swaps[5].priceAfter;
  const old = Array.from({ length: 33 }, (_, k) => ({ blockTime: T0 + k * 60, mid: 0.001 }));
  const two = await stepper(); // a new process on the same database
  const tick = (sec) => two.at(sec, { swaps, mid, points: [...old, { blockTime: sec, mid }] });
  assert.deepEqual((await tick(T0 + 70 * 60)).moduleB.causes, ['restart']);
  const held = (await tick(T0 + 70 * 60 + 5)).moduleB;
  assert.deepEqual([held.mode, held.causes], ['risk', []]);
  const doc = await stored();
  assert.deepEqual([doc.inputs.runs30, doc.inputs.sellers30, doc.inputs.ns30], [6, 4, 6], 'S1: 6 x base 1 from 4 sellers in 6 red runs');
  assert.equal(doc.market.mode, 'sell_off');
  const after = (await tick(T0 + 71 * 60 + 5)).moduleB;
  assert.deepEqual([after.mode, after.buyFactor, after.sellFactor], ['sell_off', 0, 0]);
});

test('a restart during SELL-OFF keeps its episode low: SELL-OFF until that low is 30 minutes old (14.1)', async () => {
  const { config } = await stepper();
  await getState(db, config);
  await patchState(db, {
    moduleB: {
      coveredFrom: T0 + 1, mode: 'sell_off', since: new Date((T0 + 90 * 60) * 1000), group: null, causes: [], tradeFromSec: null,
      market: { mode: 'sell_off', minute: T0 / 60 + 104, episode: { startSec: T0 + 90 * 60, low: 0.0009, lowSec: T0 + 100 * 60, lastMinute: T0 / 60 + 104 } },
      baseline: null, inputs: null,
    },
  });
  const { at } = await stepper();
  const seen = new Map();
  for (let k = 106; k <= 131; k += 1) seen.set(k, (await at(T0 + k * 60, { mid: 0.00095 })).moduleB.mode);
  assert.deepEqual([seen.get(106), seen.get(107)], ['risk', 'risk'], 'the restart, then the hold');
  for (let k = 108; k <= 129; k += 1) assert.equal(seen.get(k), 'sell_off', `minute ${k}`);
  assert.equal(seen.get(130), 'warmup', 'read at T0 + 130 min: the low of T0 + 100 min is 30 minutes old');
  assert.equal((await stored()).tradeFromSec, T0 + 130 * 60);
});

test('the causes: anti-snipe, the market state, Claude\'s pause, a pause, the daily loss, swaps or reads behind; a kill is EMERGENCY', async () => {
  const { at, none } = await stepper();
  for (const k of [0, 31, 32, 33]) await at(T0 + k * 60);
  const t = T0 + 33 * 60;
  const causesAt = async (sec, opts) => [...(await at(sec, opts)).moduleB.causes];
  assert.deepEqual(await causesAt(t + 5, { buyFee: 50000 }), ['anti_snipe'], 'the buy fee above the pool fee');
  assert.deepEqual(await causesAt(t + 10, { effective: { ...CALM, state: 'unknown' } }), ['state_unknown']);
  assert.deepEqual(await causesAt(t + 15, { effective: { ...CALM, state: 'manipulated' } }), ['state_manipulated']);
  assert.deepEqual(await causesAt(t + 20, { effective: { ...CALM, suggest: { ...CALM.suggest, pause_minutes: 10 } } }), ['claude_pause']);
  await patchState(db, { 'pauses.claude': { reason: 'claude', at: new Date(t * 1000), until: new Date((t + 600) * 1000) } });
  assert.deepEqual(await causesAt(t + 25), ['claude_pause']);
  await patchState(db, { 'pauses.claude': null, 'pauses.operator': { reason: 'test', at: new Date(t * 1000), until: null } });
  assert.deepEqual(await causesAt(t + 30), ['paused']);
  await patchState(db, { 'pauses.operator': null, 'pauses.daily_loss': { reason: 'loss', at: new Date(t * 1000), until: new Date((t + 86400) * 1000) } });
  const daily = (await at(t + 35)).moduleB;
  assert.deepEqual([daily.mode, daily.group, daily.causes, daily.sellFactor], ['risk', 'stop', ['paused', 'daily_loss'], 0], 'Stop wins');
  await patchState(db, { 'pauses.daily_loss': null });
  // V2.0 7.5: RISK once the stored swaps or the reads are more than STALE_RISK_SEC behind.
  const u0 = t + 60;
  for (let u = u0; u <= u0 + 300; u += 30) assert.deepEqual(await causesAt(u, { complete: false }), [], `${u - u0} s behind`);
  assert.deepEqual(await causesAt(u0 + 301, { complete: false }), ['swaps_behind']);
  await patchState(db, { lastGoodReadAt: new Date((u0 + 301) * 1000) });
  assert.deepEqual((await none((u0 + 601) * 1000)).moduleB.causes, ['swaps_behind'], 'no read: the last good one is 300 s old');
  assert.deepEqual((await none((u0 + 602) * 1000)).moduleB.causes, ['stale_data', 'swaps_behind']);
  assert.deepEqual(await causesAt(u0 + 603), [], 'whole again');
  await patchState(db, { kill: { reason: 'test', at: new Date(t * 1000), by: 'operator' } });
  const killed = (await at(u0 + 610)).moduleB;
  assert.deepEqual([killed.mode, killed.group, killed.buyFactor, killed.sellFactor], ['emergency', null, 0, 0]);
});

test('the baseline gets ready from covered buckets: WARMUP until then, NORMAL near the base, LOW after 30 minutes under 0.8 x base', async () => {
  const { at } = await stepper({ ...ENV, BASELINE_SKIP_H: '0', BASELINE_MIN_SAMPLES: '12', BASELINE_LOOKBACK_H: '24' });
  // A buy and a sell of 1 every 5 minutes: 12 a bucket. From minute 390 (T0 + 6.5 h) buys only.
  const swaps = [];
  const sw = (blockTime, side, trader) => ({
    txHash: `0x${(swaps.length + 1).toString(16).padStart(64, '0')}`, logIndex: 0, blockNumber: blockTime, blockTime, trader, side, quote: 1, ours: false,
  });
  for (let j = 0; j < 96; j += 1) {
    swaps.push(sw(T0 + j * 300 + 10, 'buy', A));
    if (j < 78) swaps.push(sw(T0 + j * 300 + 20, 'sell', B));
  }
  await insertSwaps(db, swaps);
  const modes = new Map();
  for (let k = 0; k <= 450; k += 1) {
    const sec = T0 + k * 60;
    modes.set(k, (await at(sec, { swaps: swaps.filter((x) => x.blockTime <= sec) })).moduleB.mode);
  }
  assert.deepEqual([389, 390, 429, 430].map((k) => modes.get(k)), ['warmup', 'normal', 'normal', 'low']);
  const doc = await stored();
  assert.deepEqual([doc.baseline.ready, doc.baseline.samples, doc.baseline.base], [true, 14, 12]);
  assert.deepEqual([doc.inputs.v30, doc.inputs.n30, doc.inputs.i30], [6, 6, 1]);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/moduleBStep.test.js`
Expected: FAIL. `ℹ tests 1`, `ℹ fail 1`: the file cannot load (`Cannot find module './moduleBStep'`).

- [ ] **Step 3: Write the step**

Create `src/agent/moduleBStep.js`:

```js
'use strict';
const { swapsSince } = require('../db/swaps');
const { patchState, activePauses } = require('../db/state');
const { CHECKS } = require('../risk/checks');
const { emitStatus } = require('./commands');
const { windowInputs, v30History, baselineOf, WINDOW_SEC, BUCKET_SEC } = require('../engine/moduleBMetrics');
const { MODES, CAUSES, marketModeOf, riskGroupOf, desiredMode, nextMode, tradeFromOf, actionsOf } = require('../engine/moduleB');

// Module B's step (Module B plan; V2.0 7.5, 8.2, 8.3, 8.9). It runs on every tick, after the support
// step and before any decision, whatever else the tick does (a pause or a failed read included). It
// keeps the chain coverage, the RISK causes, the market's mode (read once a minute, for the minute
// that just closed, at the first covered tick of the next) and the mode with its hold. They live in
// memory and are stored in state.moduleB when they change; the first read, the trade-from time and
// a SELL-OFF episode are restored at start. Module B starts in RISK (cause: restart) on every start,
// until the 30-minute window is covered again (V2.0 8.9 rule 5).
// → { state, moduleB }: moduleB is a frozen { mode, group, causes, buyFactor, sellFactor,
// tradeFromSec }. With B_MODES off it is null, and nothing is read, written, logged or emitted.

const MINUTE = 60;
const DAY_SEC = 86400; // the tape holds the last day of swaps (marketStep.js)
const known = (x) => typeof x === 'number' && Number.isFinite(x);
const msOf = (d) => (d === null || d === undefined ? NaN : new Date(d).getTime());

// A stored SELL-OFF episode as it was, or null when it is not one.
function episodeOf(e) {
  if (!e || typeof e !== 'object') return null;
  const ok = Number.isInteger(e.startSec) && Number.isInteger(e.lowSec) && Number.isInteger(e.lastMinute) && (e.low === null || known(e.low));
  return ok ? { startSec: e.startSec, low: e.low, lowSec: e.lowSec, lastMinute: e.lastMinute } : null;
}

// The stored market's mode, kept only while it is SELL-OFF (V2.0 8.9 rule 5: its episode low
// survives a restart). An episode that cannot be read starts again now: SELL-OFF then lasts at least
// B_SELLOFF_EXIT_MIN more (fail closed).
function restoreMarket(stored, nowSec) {
  if (!stored || typeof stored !== 'object' || stored.mode !== 'sell_off') return null;
  const lastMinute = Math.floor(nowSec / MINUTE) - 1;
  const sec = (lastMinute + 1) * MINUTE;
  const episode = episodeOf(stored.episode) || { startSec: sec, low: null, lowSec: sec, lastMinute };
  return { mode: 'sell_off', minute: Number.isInteger(stored.minute) ? stored.minute : lastMinute, episode, below: null, failed: false };
}

function createModuleBStep({ db, config, log, tradingAddress = null, excluded = [] }) {
  const s = config.moduleB;
  const holdMs = s.holdMin * 60_000;
  const staleMs = s.staleRiskSec * 1000;
  let loaded = false;
  let restart = true; // V2.0 8.9 rule 5: from the start until the window is covered again
  let stoppedIn = null; // the mode stored before this start, for the first log line
  let coveredFrom = null; // the first pool read's block time + 1 (seconds) with B_MODES=true, stored once
  let coveredTo = null; // the block time of the latest tick whose tape was complete
  let incompleteSinceMs = null; // since when the tape has been incomplete, without a break
  let clearSinceMs = null; // since when no cause has held
  let cur = null; // { mode, sinceMs }
  let group = null;
  let market = null; // { mode, minute, episode, below, failed }: the market's mode for `minute`
  let inputs = null; // windowInputs' answer for that minute
  let baseline = null;
  let tradeFromSec = null;
  let readCauses = []; // the causes the last read showed: kept while there is no read
  let written = null; // the JSON of the last state.moduleB written

  // The market's mode for `minute`, the minute that just closed (V2.0 8.2). The baseline is read
  // again from the stored swaps when its last closed bucket changes. L1 is unknown until the V30 of
  // each of its B_LOW_HOLD_MIN minutes is covered.
  async function evaluate(m, minute, nowSec) {
    if (!baseline || baseline.bucketEnd !== Math.floor(nowSec / BUCKET_SEC) * BUCKET_SEC) {
      const swaps = await swapsSince(db, nowSec - s.baselineLookbackH * 3600 - BUCKET_SEC);
      baseline = baselineOf({ swaps, nowSec, coveredFrom, coveredTo, launchSec: coveredFrom, ourAddress: tradingAddress, excluded, settings: s });
    }
    const got = windowInputs({
      swaps: m.tape.swaps, points: m.tape.points, nowSec, ourAddress: tradingAddress, excluded, minSwapQuote: config.outsideSwapMinQuote, metricMinSwaps: s.metricMinSwaps,
    });
    if (!got) {
      market = { mode: market ? market.mode : null, minute, episode: market ? market.episode : null, below: market ? market.below : null, failed: true };
      return;
    }
    const historyFrom = (minute + 2 - s.lowHoldMin) * MINUTE - WINDOW_SEC; // the oldest window L1 reads starts here
    let l1 = null;
    if (historyFrom >= coveredFrom) {
      const swaps = historyFrom >= nowSec - DAY_SEC ? m.tape.swaps : await swapsSince(db, historyFrom);
      const history = v30History({ swaps, nowSec, minutes: s.lowHoldMin, ourAddress: tradingAddress, excluded });
      l1 = history ? history.every((v) => v < s.lowVolumeX * baseline.base) : null;
    }
    const r = marketModeOf({
      inputs: got, base: baseline.base, baselineReady: baseline.ready, ageSec: nowSec - coveredFrom, l1, episode: market ? market.episode : null, settings: s,
    });
    market = { mode: r.mode, minute, episode: r.episode, below: r.below, failed: false };
    inputs = got;
  }

  // The RISK causes on this tick (Module B plan, "Spec points" 10), in CAUSES' order. A kill is not
  // one: it is EMERGENCY.
  function causesOf({ state, nowMs, m }) {
    const on = new Set();
    if (restart) on.add('restart');
    if (!(nowMs - (m ? nowMs : msOf(state.lastGoodReadAt)) <= staleMs)) on.add('stale_data');
    if (m && !(nowMs - m.read.blockTime * 1000 <= staleMs)) on.add('stale_data'); // the chain's head stands still
    if (incompleteSinceMs !== null && !(nowMs - incompleteSinceMs <= staleMs)) on.add('swaps_behind');
    if (!restart && (!market || market.failed)) on.add('window_incomplete');
    for (const p of activePauses(state, nowMs)) {
      if (p.by === 'kill') continue;
      on.add(p.by === 'claude' ? 'claude_pause' : 'paused');
      if (p.by === 'daily_loss') on.add('daily_loss');
    }
    if (m) {
      const eff = m.effective || {};
      readCauses = [];
      if (!CHECKS.anti_snipe({ proposal: { action: 'buy' }, poolRead: m.read }).ok) readCauses.push('anti_snipe');
      if (eff.suggest && eff.suggest.pause_minutes > 0) readCauses.push('claude_pause');
      if (eff.state === 'manipulated') readCauses.push('state_manipulated');
      if (eff.state === 'unknown' || !eff.state) readCauses.push('state_unknown');
    }
    for (const c of readCauses) on.add(c);
    return CAUSES.filter((c) => on.has(c));
  }

  return async function moduleBStep({ state, nowMs, m }) {
    if (!s.on) return { state, moduleB: null };
    const read = m ? m.read : null;
    const nowSec = read && known(read.blockTime) ? read.blockTime : Math.floor(nowMs / 1000);
    if (!loaded) {
      loaded = true;
      const was = state.moduleB && typeof state.moduleB === 'object' ? state.moduleB : {};
      if (Number.isInteger(was.coveredFrom)) coveredFrom = was.coveredFrom;
      if (known(was.tradeFromSec)) tradeFromSec = was.tradeFromSec;
      market = restoreMarket(was.market, nowSec);
      stoppedIn = MODES.includes(was.mode) ? was.mode : null;
    }
    const first = cur === null;

    // Coverage (Module B plan, "Spec points" 9): the window [m*60 - 1800, m*60) is covered when this
    // tick's tape is complete and the window starts at or after the first read with B_MODES=true.
    const complete = Boolean(m && m.tape && m.tape.complete === true && read && known(read.blockTime));
    if (coveredFrom === null && read && known(read.blockTime)) coveredFrom = read.blockTime + 1;
    if (complete) {
      coveredTo = read.blockTime;
      incompleteSinceMs = null;
    } else if (incompleteSinceMs === null) incompleteSinceMs = nowMs;
    const minuteNow = Math.floor(nowSec / MINUTE);
    const covered = complete && coveredFrom !== null && minuteNow * MINUTE - WINDOW_SEC >= coveredFrom;
    if (covered && !first) restart = false;
    if (covered && !restart && (!market || market.failed || market.minute !== minuteNow - 1)) await evaluate(m, minuteNow - 1, nowSec);

    // The mode (V2.0 8.2, 8.9): the causes, the hold, the trade-from time, RISK's group, the actions.
    const causes = causesOf({ state, nowMs, m });
    clearSinceMs = causes.length ? null : clearSinceMs ?? nowMs;
    const prev = cur;
    const prevGroup = group;
    const desired = desiredMode({
      killed: Boolean(state.kill), causes, prevMode: prev ? prev.mode : null, clearSinceMs, marketMode: market ? market.mode : null, nowMs, holdMs,
    });
    cur = nextMode({ prev, desired, nowMs, holdMs });
    tradeFromSec = tradeFromOf({ from: prev ? prev.mode : null, to: cur.mode, nowSec, tradeFromSec });
    group = cur.mode === 'risk' ? riskGroupOf(causes) || group || 'stop' : null;
    // In WARMUP the mode under it caps each side ("Spec points" 14); with no market read yet, off.
    const acts = actionsOf({
      mode: cur.mode, group, settings: s, heavyTokenPct: config.candle.heavyTokenPct, tokenValueShare: m && m.val ? m.val.tokenValueShare : null,
      below: market ? market.below : undefined,
    });
    const moduleB = Object.freeze({ mode: cur.mode, group, causes: Object.freeze([...causes]), buyFactor: acts.buyFactor, sellFactor: acts.sellFactor, tradeFromSec });

    // Stored when it changed; a change of mode or group is logged and sent as a status event.
    const doc = {
      coveredFrom, mode: cur.mode, since: new Date(cur.sinceMs), group, causes: [...causes], tradeFromSec,
      market: market ? { mode: market.mode, minute: market.minute, episode: market.episode, below: market.below } : null,
      baseline: baseline ? { ready: baseline.ready, samples: baseline.samples, median: baseline.median, mad: baseline.mad, base: baseline.base, bucketEnd: baseline.bucketEnd } : null,
      inputs: inputs ? {
        at: (inputs.minute + 1) * MINUTE, v30: inputs.v30, ns30: inputs.ns30, i30: inputs.i30, n30: inputs.n30, sellers30: inputs.sellers30, runs30: inputs.runs30, hi30: inputs.hi30, p: inputs.p,
      } : null,
    };
    const json = JSON.stringify(doc);
    if (json !== written) {
      await patchState(db, { moduleB: doc });
      written = json;
    }
    if (!prev || prev.mode !== cur.mode || prevGroup !== group) {
      const from = prev ? prev.mode : `start${stoppedIn ? ` (stopped in ${stoppedIn})` : ''}`;
      const why = cur.mode === 'risk' ? ` (${group}: ${causes.length ? causes.join(', ') : 'holding'})` : '';
      log.info(`module B: ${from} -> ${cur.mode}${why}`);
      await emitStatus(db, config, { reason: 'module_b' });
    }
    return { state: { ...state, moduleB: doc }, moduleB };
  };
}

module.exports = { createModuleBStep };
```

- [ ] **Step 4: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/moduleBStep.test.js`
Expected: `ℹ tests 7`, `ℹ pass 7`, `ℹ fail 0`.

- [ ] **Step 5: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1868`, `ℹ pass 1868`, `ℹ fail 0`.

- [ ] **Step 6: Commit**

```bash
git add src/agent/moduleBStep.js src/agent/moduleBStep.test.js
git ls-files --eol src/agent/moduleBStep.js src/agent/moduleBStep.test.js
git commit -F - <<'EOF'
feat(module-b): the step that keeps the mode

- moduleBStep: on every tick, the chain coverage from the first pool read
  with B_MODES=true, the RISK causes (restart, stale reads, swaps behind,
  an unreadable window, anti-snipe, a pause, the daily loss, Claude's
  pause, a manipulated or unknown state), the market's mode once a minute,
  the hold, the trade-from time and the actions; in WARMUP the mode under
  it caps them. EMERGENCY is a kill.
- It starts in RISK (restart) until the 30-minute window is covered again,
  keeping a SELL-OFF episode's low across the restart (V2.0 8.9 rule 5).
  A sell-off in a downtime shows from the refilled swaps' prices.
- state.moduleB is written when it changes; a change of mode or group is
  logged and sent as a module_b status. Off, it does nothing.

Suite 1868/1868.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: both lines start `i/lf    w/lf`.

---

### Task 8: Module B in the tick

**Spec:** §8.2 (the mode on every tick), §8.3 (actions by mode), §8.9 rules 3 and 5 (fresh candles only; the restart), §16.6 (a pause and the owner's resume).

**Files:**
- Modify: `src/agent/tick.js` (the require; the step built beside the support step; the step called after it; `trade()`, `candleSignal()` and `checkProposal` get `moduleB`; a trade Module B shrank is checked at its full size first)
- Modify: `src/agent/checkContext.js` (`decisionSig`)
- Test: `src/agent/tick.moduleB.test.js` (new, 5 tests), `src/agent/checkContext.test.js` (+1 test)

**Interfaces:**
- Consumes: `createModuleBStep({ db, config, log, tradingAddress, excluded })` (Task 7); `decideCandle({ ..., moduleB })` with its answer's `full` and `checkProposal({ ..., moduleB })` (Task 6).
- Produces:
  - every decision `trade()` writes carries `moduleB: { mode, group, causes }` while `B_MODES` is on, and no `moduleB` field while it is off (Task 9 shows it);
  - a trade Module B shrank is quoted and checked at its full size first; a check that refuses it writes that `blocked` decision at the full size, and nothing trades ("Spec points" 24);
  - `decisionSig(fields)` ends with `:<mode>` when `fields.moduleB` is set, and is unchanged without it.

**Modes off:** the step answers `null`, so `trade()` adds no field, `decideCandle` and `checkProposal` get `moduleB: null` (today's code, by Task 6's golden test), no signal has a `full`, so the full-size check never runs, and `decisionSig` signs as today. Test 2 runs the same dip with the switch off and gets today's full-size buy, with no Module B field, state or event.

- [ ] **Step 1: Write the failing tests**

Create `src/agent/tick.moduleB.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { traderA, traderB, agentFor, lock, setupDb, statusCount } = require('../../test/helpers/agentHarness');
const { insertCommand } = require('../db/commands');

// Module B's modes in the tick, end to end on the fake chain, on paper (Module B plan, Task 8;
// V2.0 8.2, 8.3, 8.9 rules 3 and 5, 16.6). The clock starts at 12:00:00 UTC.
let db;
setupDb((d) => { db = d; });

// The candle strategy as tick.candle.test.js runs it, then the same with Module B on. Ticks a
// minute apart probe the depth on every tick: an older probe is stale, the market state is then
// unknown, and that is a RISK cause.
const CANDLE = { STRATEGY_MODE: 'candle', CANDLE_DELAY_MAX_SEC: '0', CANDLE_SIZE_JITTER_PCT: '0', DEPTH_EVERY_TICKS: '1' };
// B_MODES=true needs a flow minimum (Task 1): 0.5, V2.0's B_MIN_FLOW_HYPE.
const MODES = { ...CANDLE, B_MODES: 'true', CANDLE_MIN_FLOW_QUOTE: '0.5' };
// A young pool reads LOW under WARMUP (an L1 not yet known, or under 3 swaps in 30 minutes), so with
// the owner's default (B_LOW_SHARE_SCALE_PCT=0) WARMUP buys nothing. V2.0's 50 lets it buy at half size.
const MODES_LOW50 = { ...MODES, B_LOW_SHARE_SCALE_PCT: '50' };
const OPERATOR = 'ab12cd34';
// Ticks `stride` seconds apart until `sec` seconds have passed.
async function run(a, sec, stride = 5) {
  for (let t = 0; t < sec; t += stride) {
    await a.agent.tick();
    a.clock.advance(stride * 1000);
  }
}
const at = (hhmm) => Date.parse(`2026-12-01T${hhmm}:00Z`) / 1000;
const trades = () => db.collection('trades').find().sort({ id: 1 }).toArray();
const lastDecision = () => db.collection('decisions').find().sort({ id: -1 }).limit(1).next();
const stored = async () => ((await db.collection('state').findOne({ _id: 'agent' })) || {}).moduleB;
const moduleBLines = (a) => a.log.lines.map((l) => l.message).filter((x) => x.startsWith('module B'));
// Others sell 400 in this block, and the price falls to `mid`.
function dip(a, mid) {
  a.world.externalSwap({ trader: traderA, side: 'sell', quote: 300 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 100 });
  a.world.setMid(mid);
}
// The agent from 12:00 to `untilMin` minutes later, a tick a minute. One small outside buy first:
// with a swap stored, the tape is whole from the first tick.
async function startedFor(env, untilMin) {
  const a = await agentFor({ env });
  await lock(a);
  a.world.externalSwap({ trader: traderB, side: 'buy', quote: 20 });
  await run(a, untilMin * 60, 60);
  return a;
}
// 12:00 to 12:36, then a dip at 12:37:10, bought once its candle has closed (12:38:00).
async function dipAt1237(env) {
  const a = await startedFor(env, 37);
  await run(a, 10);
  dip(a, 0.00099);
  await run(a, 55);
  return a;
}

test('B_MODES on, B_LOW_SHARE_SCALE_PCT 50: RISK (restart) until the 30-minute window is covered, 5 minutes more, then WARMUP buys a dip at half size', async () => {
  const a = await dipAt1237(MODES_LOW50);
  const doc = await stored();
  assert.deepEqual([doc.mode, doc.since, doc.tradeFromSec], ['warmup', new Date(at('12:36') * 1000), at('12:36')], 'covered from 12:31, held to 12:36');
  const rows = await trades();
  assert.equal(rows.length, 1);
  const bought = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(bought.proposal.reason, /^1 red candle fell 1\.00% on outside selling: buying 50% of it \(warmup: 50% size\)$/);
  assert.equal(bought.proposal.amountInQuote, 25, 'B_WARMUP_SCALE_PCT 50 of the 50 bought with B_MODES off (test 2)');
  assert.ok(bought.checks.every((c) => c.ok));
  assert.deepEqual(bought.moduleB, { mode: 'warmup', group: null, causes: [] });
  const before = await db.collection('decisions').find({ at: { $lt: new Date(at('12:36') * 1000) } }).toArray();
  assert.ok(before.length > 0);
  for (const d of before) assert.deepEqual([d.outcome, d.moduleB.mode, d.moduleB.group], ['wait', 'risk', 'stop']);
  assert.equal(await statusCount('module_b'), 2);
  assert.deepEqual(moduleBLines(a), ['module B: start -> risk (stop: restart)', 'module B: risk -> warmup']);
});

test('B_MODES off: the same dip is bought in full, and nothing of Module B is stored, written or sent', async () => {
  const a = await dipAt1237(CANDLE);
  const rows = await trades();
  assert.equal(rows.length, 1);
  const bought = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(bought.proposal.reason, /^1 red candle fell 1\.00% on outside selling: buying 50% of it$/);
  assert.equal(bought.proposal.amountInQuote, 50);
  assert.equal(await db.collection('decisions').countDocuments({ moduleB: { $exists: true } }), 0);
  assert.equal(await stored(), undefined);
  assert.equal(await statusCount('module_b'), 0);
  assert.deepEqual(moduleBLines(a), []);
});

test('B_MODES on with the owner\'s defaults: the pool under WARMUP reads LOW, so the same dip is not bought (Module B plan, "Spec points" 14)', async () => {
  await dipAt1237(MODES);
  assert.equal((await trades()).length, 0);
  const last = await lastDecision();
  assert.deepEqual([last.outcome, last.proposal.reason, last.moduleB.mode], ['wait', 'buys_off', 'warmup']);
  const doc = await stored();
  assert.deepEqual([doc.mode, doc.market.below], ['warmup', 'low']);
});

test('a trade Module B shrank is checked at its full size first: volume_share refuses the full 50, so its half is not traded either ("Spec points" 24)', async () => {
  // Others traded 420 in the hour (20 + 300 + 100). At MAX_VOLUME_SHARE_PCT 8 a buy of 50 would be
  // 50 / 470 = 10.6% of it: refused. Its WARMUP half, 25 / 445 = 5.6%, would pass on its own.
  await dipAt1237({ ...MODES_LOW50, MAX_VOLUME_SHARE_PCT: '8' });
  assert.equal((await trades()).length, 0);
  const last = await lastDecision();
  assert.equal(last.outcome, 'blocked');
  assert.equal(last.proposal.amountInQuote, 50);
  assert.match(last.proposal.reason, /^1 red candle fell 1\.00% on outside selling: buying 50% of it$/);
  assert.equal(last.moduleB.mode, 'warmup');
  assert.deepEqual(last.checks.filter((c) => !c.ok).map((c) => c.code), ['volume_share']);
});

test('16.6: a pause is RISK (Stop); after the resume, 5 minutes with no cause; a candle from before then is never traded (V2.0 8.9 rule 3)', async () => {
  const a = await startedFor(MODES_LOW50, 40); // WARMUP from 12:36
  await insertCommand(db, { type: 'pause', body: { reason: 'failed transactions' }, by: OPERATOR });
  await run(a, 10 * 60, 60); // 12:40 to 12:49
  const paused = await stored();
  assert.deepEqual([paused.mode, paused.group, paused.causes], ['risk', 'stop', ['paused']]);
  assert.equal(await db.collection('decisions').countDocuments({ at: { $gte: new Date(at('12:40') * 1000) } }), 0, 'paused: no decision, no trade');
  await insertCommand(db, { type: 'resume', body: {}, by: OPERATOR });
  await run(a, 4 * 60, 60); // 12:50 to 12:53: no cause since 12:50, held
  await run(a, 10);
  dip(a, 0.00099); // 12:54:10, still in the hold
  await run(a, 50);
  assert.equal((await stored()).mode, 'risk');
  await run(a, 5); // 12:55:00: the hold is over, and the 12:54 candle has just closed
  const back = await stored();
  assert.deepEqual([back.mode, back.causes, back.tradeFromSec], ['warmup', [], at('12:55')]);
  const missed = await lastDecision();
  assert.deepEqual([missed.outcome, missed.proposal.reason, missed.moduleB.mode], ['wait', 'missed_candles', 'warmup']);
  await run(a, 65); // to 12:56:05: the 12:55 candle is flat
  assert.equal((await lastDecision()).proposal.reason, 'no_move');
  dip(a, 0.00098); // 12:56:10: a fresh candle
  await run(a, 55);
  const rows = await trades();
  assert.equal(rows.length, 1, 'the fresh dip only');
  const bought = await db.collection('decisions').findOne({ id: rows[0].decisionId });
  assert.match(bought.proposal.reason, /^1 red candle fell 1\.01% on outside selling: buying 50% of it \(warmup: 50% size\)$/);
  assert.equal(bought.proposal.amountInQuote, 25);
  assert.equal(bought.at.getTime(), at('12:57') * 1000);
  assert.deepEqual(moduleBLines(a), [
    'module B: start -> risk (stop: restart)', 'module B: risk -> warmup', 'module B: warmup -> risk (stop: paused)', 'module B: risk -> warmup',
  ]);
  assert.equal(await statusCount('module_b'), 4);
});
```

Append to `src/agent/checkContext.test.js`:

```js
test('decisionSig adds Module B\'s mode only when the decision has one: a new mode writes a new decision (Module B plan, Task 8)', () => {
  const { decisionSig } = require('./checkContext');
  const wait = { versionId: 'v1.0', outcome: 'wait', proposal: { action: 'wait', reason: 'no_move' } };
  assert.equal(decisionSig(wait), 'v1.0:wait:wait:no_move::');
  assert.equal(decisionSig({ ...wait, moduleB: null }), 'v1.0:wait:wait:no_move::');
  assert.equal(decisionSig({ ...wait, moduleB: { mode: 'warmup', group: null, causes: [] } }), 'v1.0:wait:wait:no_move:::warmup');
  assert.notEqual(decisionSig({ ...wait, moduleB: { mode: 'risk', group: 'stop', causes: ['restart'] } }), decisionSig({ ...wait, moduleB: { mode: 'warmup', group: null, causes: [] } }));
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/tick.moduleB.test.js src/agent/checkContext.test.js`
Expected: FAIL. `ℹ tests 15`, `ℹ pass 10`, `ℹ fail 5`. Test 2 (modes off) passes already: it holds today's behaviour. The other four `tick.moduleB.test.js` tests fail. The half-size test and the 16.6 test fail with `TypeError: Cannot read properties of undefined (reading 'mode')`, as nothing stores `state.moduleB` yet. The owner's-defaults test fails on the one trade where none was expected. The full-size test is blocked at 50 as expected, then fails reading the `moduleB` the decision does not have yet. The `decisionSig` test fails: `'v1.0:wait:wait:no_move::'` where `'v1.0:wait:wait:no_move:::warmup'` was expected.

- [ ] **Step 3: Wire the step into the tick**

Replace in `src/agent/tick.js`, this:

```js
const { createSupportStep } = require('./supportStep');
```

with this:

```js
const { createSupportStep } = require('./supportStep');
const { createModuleBStep } = require('./moduleBStep');
```

Replace in `src/agent/tick.js`, this:

```js
  // Support mode (supportStep.js): its start and its end, on each tick's valuation.
  const supportStep = createSupportStep({ db, config, log });
```

with this:

```js
  // Support mode (supportStep.js): its start and its end, on each tick's valuation.
  const supportStep = createSupportStep({ db, config, log });
  // Module B's modes (moduleBStep.js; V2.0 8.2): the mode on each tick, before any decision. With
  // B_MODES off it answers null, and every decision is today's.
  const moduleBStep = createModuleBStep({ db, config, log, tradingAddress, excluded: excludedWallets });
```

Replace in `src/agent/tick.js`, this:

```js
  // OUTSIDE_TRADES_BETWEEN leaves them out too.
  async function candleSignal({ state, mode, m, strategy, depthCap }) {
```

with this:

```js
  // OUTSIDE_TRADES_BETWEEN leaves them out too. `moduleB` is Module B's actions for this tick (null
  // with B_MODES off): with them decideCandle only takes a trade away or makes it smaller (V2.0 8.3),
  // and neither quiet buys nor the unwind run.
  async function candleSignal({ state, mode, m, strategy, depthCap, moduleB = null }) {
```

Replace in `src/agent/tick.js`, this:

```js
      limits: runtimeLimitsOf(state), strategy: strategy.view, depthCap,
    });
    // Quiet-period buys (quietBuy.js) and the inventory unwind (unwind.js), at most one of them on:
```

with this:

```js
      limits: runtimeLimitsOf(state), strategy: strategy.view, depthCap, moduleB,
    });
    // Quiet-period buys (quietBuy.js) and the inventory unwind (unwind.js), at most one of them on:
```

Replace in `src/agent/tick.js`, this:

```js
    if (signal.action !== 'wait' || signal.reason !== 'no_move') return out(signal);
```

with this:

```js
    if (signal.action !== 'wait' || signal.reason !== 'no_move') return out(signal);
    if (moduleB) return out(signal); // B_MODES refuses QUIET_BUYS and UNWIND (config.js): held here too
```

Replace in `src/agent/tick.js`, this:

```js
  // → true once it executed (a swap or a paper fill was tried, whatever came of it).
  async function trade({ state, mode, nowMs, m, strategy, depthCap = null }) {
    const { read, balances, val, effective, ref, portfolio } = m;
    let base = { mode, versionId: strategy.id, blockNumber: read.blockNumber, mid: read.mid, ref: ref ? ref.value : null, effective };
```

with this:

```js
  // `moduleB` is Module B's actions for this tick (null with B_MODES off): the candle strategy and the
  // `state` check read them, and each decision carries the mode it was made in (V2.0 8.2).
  // → true once it executed (a swap or a paper fill was tried, whatever came of it).
  async function trade({ state, mode, nowMs, m, strategy, depthCap = null, moduleB = null }) {
    const { read, balances, val, effective, ref, portfolio } = m;
    let base = { mode, versionId: strategy.id, blockNumber: read.blockNumber, mid: read.mid, ref: ref ? ref.value : null, effective };
    if (moduleB) base = { ...base, moduleB: { mode: moduleB.mode, group: moduleB.group, causes: [...moduleB.causes] } };
```

Replace in `src/agent/tick.js`, this:

```js
    let proposal;
    let counters = null; // the candle strategy's counter-traders; none are known to the band one
    try {
      let signal;
      if (candleMode) ({ signal, counters } = await candleSignal({ state, mode, m, strategy, depthCap }));
      else signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits: runtimeLimitsOf(state), strategy: strategy.view, support, depthCap });
      if (signal.depthCapQuote !== undefined) base = { ...base, depthCapQuote: signal.depthCapQuote };
      proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
    } catch (err) {
      await writeDecision({ ...base, proposal: null, outcome: 'error', error: err.message }, nowMs);
      return;
    }
    if (proposal.action === 'wait') {
      await writeDecision({ ...base, proposal, outcome: 'wait' }, nowMs);
      return;
    }
    // Every check (spec 5.2) on this mode's whole history (every version's trades), the agent's
    // pauses, this row, and the active version's state table. Our own swaps, the excluded wallets'
    // and the counter-traders' are not the outside trades opposite_side_gap waits for.
    const checks = await checkProposal({
      db, config, poolInfo, mode, read, readAt: m.readAt, now, proposal, limits: runtimeLimitsOf(state), state, effective,
      capitalQuote: val.capitalQuote, portfolio, balances, stateTable, support, ourAddress: tradingAddress, counters, excluded: excludedWallets,
    });
```

with this:

```js
    let proposal;
    let fullProposal = null; // a trade Module B shrank, at the size the candle strategy chose
    let counters = null; // the candle strategy's counter-traders; none are known to the band one
    try {
      let signal;
      if (candleMode) ({ signal, counters } = await candleSignal({ state, mode, m, strategy, depthCap, moduleB }));
      else signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, effective, engine: config.engine, limits: runtimeLimitsOf(state), strategy: strategy.view, support, depthCap });
      if (signal.depthCapQuote !== undefined) base = { ...base, depthCapQuote: signal.depthCapQuote };
      proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
      if (signal.full && proposal.action !== 'wait') {
        fullProposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal: { ...signal, ...signal.full }, balances, engine: config.engine });
      }
    } catch (err) {
      await writeDecision({ ...base, proposal: null, outcome: 'error', error: err.message }, nowMs);
      return;
    }
    if (proposal.action === 'wait') {
      await writeDecision({ ...base, proposal, outcome: 'wait' }, nowMs);
      return;
    }
    // Every check (spec 5.2) on this mode's whole history (every version's trades), the agent's
    // pauses, this row, and the active version's state table. Our own swaps, the excluded wallets'
    // and the counter-traders' are not the outside trades opposite_side_gap waits for.
    const checkArgs = {
      db, config, poolInfo, mode, read, readAt: m.readAt, now, limits: runtimeLimitsOf(state), state, effective,
      capitalQuote: val.capitalQuote, portfolio, balances, stateTable, support, ourAddress: tradingAddress, counters, excluded: excludedWallets, moduleB,
    };
    // Module B only ever takes a trade away or shrinks it (V2.0 8.3; Module B plan, "Spec points" 24).
    // A trade it shrank must first pass every check at its full size: the size checks refuse more as
    // a trade grows, so a smaller one could pass a check the full one fails. A refusal at the full
    // size is the decision, and nothing trades. Only a failing check carries an effect.
    if (fullProposal) {
      if (fullProposal.action === 'wait') {
        await writeDecision({ ...base, proposal: fullProposal, outcome: 'wait' }, nowMs);
        return;
      }
      const full = await checkProposal({ ...checkArgs, proposal: fullProposal });
      if (!full.ok) {
        await applyEffects(full.effects || [], { mode, nowMs });
        await writeDecision({ ...base, proposal: fullProposal, checks: full.results, outcome: 'blocked' }, nowMs);
        return;
      }
    }
    const checks = await checkProposal({ ...checkArgs, proposal });
```

Replace in `src/agent/tick.js`, this:

```js
    state = await supportStep({ state, mode, nowMs, m, settled: !sendsBlocked && !settleFailed });
```

with this:

```js
    state = await supportStep({ state, mode, nowMs, m, settled: !sendsBlocked && !settleFailed });
    // Module B's mode (V2.0 8.2, 8.9) on every tick, a paused one and one whose read failed too: its
    // causes and its hold run on. null with B_MODES off.
    let moduleB = null;
    ({ state, moduleB } = await moduleBStep({ state, nowMs, m }));
```

Replace in `src/agent/tick.js`, this:

```js
    const traded = canTrade ? await trade({ state, mode, nowMs, m, strategy, depthCap }) : false;
```

with this:

```js
    const traded = canTrade ? await trade({ state, mode, nowMs, m, strategy, depthCap, moduleB }) : false;
```

- [ ] **Step 4: Sign the mode into each decision**

Replace in `src/agent/checkContext.js`, this:

```js
// A wait, block or error decision is written when it differs from the last one written, or every
// REPEAT_MS. Its signature: the version, the outcome, the proposal and the checks that failed.
function decisionSig(fields) {
  const failing = (fields.checks || []).filter((c) => !c.ok).map((c) => c.code).join(',');
  return `${fields.versionId}:${fields.outcome}:${fields.proposal ? `${fields.proposal.action}:${fields.proposal.reason}` : ''}:${failing}:${fields.error || ''}`;
}
```

with this:

```js
// A wait, block or error decision is written when it differs from the last one written, or every
// REPEAT_MS. Its signature: the version, the outcome, the proposal and the checks that failed, then
// Module B's mode when the decision has one (V2.0 8.2: a new mode writes a new decision). Without
// one it signs as before.
function decisionSig(fields) {
  const failing = (fields.checks || []).filter((c) => !c.ok).map((c) => c.code).join(',');
  const mode = fields.moduleB ? `:${fields.moduleB.mode}` : '';
  return `${fields.versionId}:${fields.outcome}:${fields.proposal ? `${fields.proposal.action}:${fields.proposal.reason}` : ''}:${failing}:${fields.error || ''}${mode}`;
}
```

- [ ] **Step 5: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/agent/tick.moduleB.test.js src/agent/checkContext.test.js`
Expected: `ℹ tests 15`, `ℹ pass 15`, `ℹ fail 0`.

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1874`, `ℹ pass 1874`, `ℹ fail 0`.

- [ ] **Step 7: Commit**

```bash
git add src/agent/tick.js src/agent/checkContext.js src/agent/tick.moduleB.test.js src/agent/checkContext.test.js
git ls-files --eol src/agent/tick.js src/agent/checkContext.js src/agent/tick.moduleB.test.js src/agent/checkContext.test.js
git commit -F - <<'EOF'
feat(module-b): the tick runs the modes

- tick: the Module B step runs on every tick after the support step, a
  paused tick included; the candle strategy and the state check get its
  actions; quiet buys and the unwind never run beside it. A trade a mode
  shrank is checked at its full size first, and a refusal there stands.
- decisions: each one carries the mode it was made in; decisionSig adds
  the mode only when there is one, so with B_MODES off it signs as before.
- tests: a fresh start is RISK, then WARMUP buys a dip at half size with
  B_LOW_SHARE_SCALE_PCT 50 and not at all by the owner's default; off, the
  same dip is bought in full; volume_share refusing the full size refuses
  the half; 16.6's pause and resume trades only a candle after the hold.

Suite 1874/1874.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: each of the four lines starts `i/lf    w/lf`.

---

### Task 9: The status, the status event and the decisions show the mode

**Spec:** §8.2 (the mode, its causes and its start), §7.3 and §7.4 (the inputs and the baseline shown), §8.9 rule 5 (what is stored).

**Files:**
- Modify: `src/api/serialize.js` (`moduleBView`, `decisionModuleB`; `statusView` and `decisionView` get `moduleB`)
- Modify: `docs/API.md` (both status examples, the decision examples, the field bullets, the reason suffix and waits, the `module_b` status reason)
- Test: `src/api/moduleB.test.js` (new, 6 tests)

**Interfaces:**
- Consumes: `MODES`, `CAUSES`, `RISK_GROUPS` (Tasks 4, 5); `state.moduleB` as Task 7 stores it; a decision's `moduleB: { mode, group, causes }` (Task 8).
- Produces:
  - `GET /api/status` and the status event → `moduleB: { on, mode, group, causes, since, tradeFrom, baseline: { ready, samples, median, mad, base }, inputs: { at, v30, ns30, i30, n30, sellers30, runs30, hi30, p } }`. With `B_MODES` off: `on: false` and every other field `null`.
  - Each decision in `GET /api/decisions` and the decision event → `moduleB: { mode, group, causes }`, or `null`.

**Modes off:** the status shows `moduleB` with `on: false` and the rest `null`, even when an earlier run left `state.moduleB`. Every decision shows `moduleB: null`. Nothing else in either answer changes, and `src/api/learningDocs.test.js` still finds the examples' keys equal to the answers'.

- [ ] **Step 1: Write the failing tests**

Create `src/api/moduleB.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createApp } = require('./app');
const { eventView, statusView, decisionView } = require('./serialize');
const { patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW, POOL } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

// Module B in GET /api/status, the status event and each decision (Module B plan, Task 9; V2.0 8.2).
// Always there in the status; with B_MODES off every field but `on` is null, whatever the state holds.
const OFF = { on: false, mode: null, group: null, causes: null, since: null, tradeFrom: null, baseline: null, inputs: null };
const ON_ENV = { STRATEGY_MODE: 'candle', B_MODES: 'true', CANDLE_MIN_FLOW_QUOTE: '0.5' };
const sec = (text) => Date.parse(text) / 1000;
// What the agent stores (state.moduleB, Task 7), and what the API shows of it: an agent started at
// 11:00, covered from 11:31, WARMUP from 11:36.
const STORED = {
  coveredFrom: sec('2026-12-01T11:00:01Z'), mode: 'warmup', since: new Date('2026-12-01T11:36:00Z'), group: null, causes: [], tradeFromSec: sec('2026-12-01T11:36:00Z'),
  market: { mode: 'warmup', minute: sec('2026-12-01T11:58:00Z') / 60, episode: null, below: 'high' },
  baseline: { ready: false, samples: 0, median: null, mad: null, base: 1, bucketEnd: sec('2026-12-01T11:30:00Z') },
  inputs: { at: sec('2026-12-01T11:59:00Z'), v30: 3.2, ns30: 0.4, i30: -0.125, n30: 7, sellers30: 2, runs30: 1, hi30: 0.00101, p: 0.000985 },
};
const VIEW = {
  on: true, mode: 'warmup', group: null, causes: [], since: '2026-12-01T11:36:00.000Z', tradeFrom: '2026-12-01T11:36:00.000Z',
  baseline: { ready: false, samples: 0, median: null, mad: null, base: 1 },
  inputs: { at: '2026-12-01T11:59:00.000Z', v30: 3.2, ns30: 0.4, i30: -0.125, n30: 7, sellers30: 2, runs30: 1, hi30: 0.00101, p: 0.000985 },
};
const EMPTY_ON = { ...OFF, on: true, causes: [] };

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

test('statusView: off shows on false and every other field null, even with a stored block', () => {
  const config = liveConfig();
  assert.deepEqual(statusView({ config, state: null, nowMs: NOW }).moduleB, OFF);
  assert.deepEqual(statusView({ config, state: { moduleB: STORED }, nowMs: NOW }).moduleB, OFF);
});

test('statusView: on shows the stored mode, the trade-from time, the baseline and the last inputs; RISK shows its group and causes in order', () => {
  const config = liveConfig(ON_ENV);
  assert.deepEqual(statusView({ config, state: { moduleB: STORED }, nowMs: NOW }).moduleB, VIEW);
  assert.deepEqual(statusView({ config, state: {}, nowMs: NOW }).moduleB, EMPTY_ON);
  assert.deepEqual(statusView({ config, state: null, nowMs: NOW }).moduleB, EMPTY_ON);
  const risk = statusView({ config, state: { moduleB: { ...STORED, mode: 'risk', group: 'stop', causes: ['paused', 'restart'], tradeFromSec: null } }, nowMs: NOW }).moduleB;
  assert.deepEqual([risk.mode, risk.group, risk.causes, risk.tradeFrom], ['risk', 'stop', ['restart', 'paused'], null]);
});

test('statusView: a value it does not know shows as null, a cause it does not know is left out, and nothing beyond its fields is shown', () => {
  const config = liveConfig(ON_ENV);
  const odd = {
    ...STORED, mode: 'turbo', group: 'stop', causes: ['restart', 'because', 7], since: 'never', tradeFromSec: 1e20, by: 'ab12cd34',
    baseline: { ready: 'yes', samples: '24', median: NaN, mad: Infinity, base: null, bucketEnd: 1 },
    inputs: { at: 'x', v30: NaN, ns30: '0.4', i30: null, n30: 7, sellers30: 2, runs30: 1, hi30: 0.00101, p: 0.000985, swaps: [1] },
  };
  const v = statusView({ config, state: { moduleB: odd }, nowMs: NOW }).moduleB;
  assert.deepEqual(v, {
    on: true, mode: null, group: null, causes: ['restart'], since: null, tradeFrom: null,
    baseline: { ready: false, samples: null, median: null, mad: null, base: null },
    inputs: { at: null, v30: null, ns30: null, i30: null, n30: 7, sellers30: 2, runs30: 1, hi30: 0.00101, p: 0.000985 },
  });
  assert.equal(statusView({ config, state: { moduleB: { ...STORED, mode: 'warmup', group: 'stop' } }, nowMs: NOW }).moduleB.group, null, 'a group only in RISK');
  assert.equal(statusView({ config, state: { moduleB: { ...STORED, mode: 'risk', group: 'half' } }, nowMs: NOW }).moduleB.group, null);
  assert.deepEqual(statusView({ config, state: { moduleB: { ...STORED, causes: 'restart' } }, nowMs: NOW }).moduleB.causes, []);
  assert.deepEqual(statusView({ config, state: { moduleB: 'risk' }, nowMs: NOW }).moduleB, EMPTY_ON);
  assert.deepEqual(statusView({ config, state: { moduleB: [STORED] }, nowMs: NOW }).moduleB, EMPTY_ON);
});

test('GET /api/status -> moduleB: always there, off by default; on, what the agent stored; the status event carries the same', async () => {
  await withApp({}, async ({ base }) => {
    assert.deepEqual((await request(base, '/api/status')).body.moduleB, OFF);
    await patchState(db, { moduleB: STORED });
    assert.deepEqual((await request(base, '/api/status')).body.moduleB, OFF, 'off: a block left by an earlier run is not shown');
  });
  await withApp(ON_ENV, async ({ base, config }) => {
    assert.deepEqual((await request(base, '/api/status')).body.moduleB, EMPTY_ON);
    await patchState(db, { moduleB: STORED });
    const v = (await request(base, '/api/status')).body.moduleB;
    assert.deepEqual(v, VIEW);
    assert.deepEqual(Object.keys(v), ['on', 'mode', 'group', 'causes', 'since', 'tradeFrom', 'baseline', 'inputs']);
    const ev = eventView({ seq: 9, type: 'status', data: { state: { moduleB: STORED }, effectiveState: null, command: null, reason: 'module_b' } }, { config, pool: POOL, nowMs: NOW });
    assert.deepEqual([ev.data.moduleB, ev.data.reason], [VIEW, 'module_b']);
  });
});

test('decisionView: a decision made with B_MODES on shows its mode, group and causes; one made with it off shows null', () => {
  const at = new Date(NOW);
  const made = (moduleB) => decisionView({ id: 1, at, mode: 'paper', outcome: 'wait', checks: [], ...(moduleB === undefined ? {} : { moduleB }) }, POOL).moduleB;
  assert.deepEqual(made({ mode: 'risk', group: 'stop', causes: ['restart'] }), { mode: 'risk', group: 'stop', causes: ['restart'] });
  assert.deepEqual(made({ mode: 'warmup', group: null, causes: [] }), { mode: 'warmup', group: null, causes: [] });
  assert.equal(made(undefined), null);
  assert.equal(made(null), null);
  assert.deepEqual(made({ mode: 'turbo', group: 'stop', causes: ['nope'] }), { mode: null, group: null, causes: [] });
  const ev = eventView({ seq: 3, type: 'decision', data: { id: 1, at, mode: 'paper', outcome: 'wait', checks: [], moduleB: { mode: 'low', group: null, causes: [] } } }, { config: liveConfig(ON_ENV), pool: POOL, nowMs: NOW });
  assert.deepEqual(ev.data.moduleB, { mode: 'low', group: null, causes: [] });
});

test('docs/API.md documents moduleB: the status example has the view\'s keys, the stream shows it off, the decisions carry it, the module_b reason and the waits', () => {
  const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
  // The first json block at or after `at`.
  const block = (at) => {
    assert.ok(at >= 0);
    const from = doc.indexOf('```json\n', at) + 8;
    return JSON.parse(doc.slice(from, doc.indexOf('\n```', from)));
  };
  const stream = doc.indexOf('\nExamples of `data`, one per type:\n');
  const status = block(doc.indexOf('\n### `GET /api/status`\n'));
  assert.deepEqual(Object.keys(status.moduleB), Object.keys(VIEW));
  assert.deepEqual(Object.keys(status.moduleB.baseline), Object.keys(VIEW.baseline));
  assert.deepEqual(Object.keys(status.moduleB.inputs), Object.keys(VIEW.inputs));
  for (const d of block(doc.indexOf('\n### `GET /api/decisions?mode=&limit=&before=`\n')).items) assert.ok(Object.hasOwn(d, 'moduleB'), `decision ${d.id} has moduleB`);
  assert.deepEqual(block(doc.indexOf('\n`status`\n\n```json\n', stream)).moduleB, OFF, 'the stream\'s status example: off');
  assert.ok(Object.hasOwn(block(doc.indexOf('\n`decision` (one `GET /api/decisions` item', stream)), 'moduleB'), 'the stream\'s decision example');
  assert.equal(doc.split('\n- `moduleB`: ').length - 1, 2, 'a bullet for the status field and one for the decision field');
  assert.ok(doc.includes('`"module_b"`'), 'the status reason');
  for (const s of ['(warmup: 50% size)', '`missed_candles`', 'B_MODES']) assert.ok(doc.includes(s), `docs/API.md says ${s}`);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js src/api/moduleB.test.js`
Expected: FAIL. `ℹ tests 6`, `ℹ pass 0`, `ℹ fail 6`. The views have no `moduleB` yet (`undefined` where a view was expected), and docs/API.md has none either (`TypeError: Cannot convert undefined or null to object`).

- [ ] **Step 3: Show the mode**

Replace in `src/api/serialize.js`, this:

```js
const { outstandingRaw, BurnInvariantError } = require('../burn/math');
```

with this:

```js
const { outstandingRaw, BurnInvariantError } = require('../burn/math');
const { MODES, CAUSES, RISK_GROUPS } = require('../engine/moduleB');
```

Replace in `src/api/serialize.js`, this:

```js
  return { on: true, targetBps: num(s.targetBps), probeQuote: num(s.probeQuote), buyCapQuote: num(s.buyCapQuote), sellCapQuote: num(s.sellCapQuote) };
}
```

with this:

```js
  return { on: true, targetBps: num(s.targetBps), probeQuote: num(s.probeQuote), buyCapQuote: num(s.buyCapQuote), sellCapQuote: num(s.sellCapQuote) };
}

// Module B's modes (Module B plan; V2.0 8.2), in GET /api/status, the status event and each decision.
// Always there in the status. `on` is this deployment's B_MODES (this server's .env, which must be
// the agent's); while it is off every other field is null, whatever a run with it on left in the
// state. While it is on, what the agent stored at its last change (state.moduleB). A value this view
// does not know shows as null, and a cause it does not know is left out: only enum values and
// numbers are shown.
const MODULE_B_OFF = Object.freeze({ on: false, mode: null, group: null, causes: null, since: null, tradeFrom: null, baseline: null, inputs: null });
const plainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
// A time as ISO 8601, or null when it is not one (iso() throws on an invalid date).
function isoOf(d) {
  if (d === null || d === undefined) return null;
  const t = new Date(d).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
const secIso = (sec) => (typeof sec === 'number' && Number.isFinite(sec) ? isoOf(sec * 1000) : null);
const causesView = (c) => (Array.isArray(c) ? CAUSES.filter((x) => c.includes(x)) : []);
// The mode, and in RISK its group; the causes in CAUSES' order.
function modeView(b) {
  const mode = MODES.includes(b.mode) ? b.mode : null;
  return { mode, group: mode === 'risk' && RISK_GROUPS.includes(b.group) ? b.group : null, causes: causesView(b.causes) };
}
function moduleBView(config, stored) {
  if (!(config && config.moduleB && config.moduleB.on === true)) return { ...MODULE_B_OFF };
  const s = plainObject(stored) ? stored : {};
  const b = plainObject(s.baseline) ? s.baseline : null;
  const i = plainObject(s.inputs) ? s.inputs : null;
  return {
    on: true,
    ...modeView(s),
    since: isoOf(s.since),
    tradeFrom: secIso(s.tradeFromSec),
    baseline: b ? { ready: b.ready === true, samples: num(b.samples), median: num(b.median), mad: num(b.mad), base: num(b.base) } : null,
    inputs: i ? {
      at: secIso(i.at), v30: num(i.v30), ns30: num(i.ns30), i30: num(i.i30), n30: num(i.n30), sellers30: num(i.sellers30), runs30: num(i.runs30), hi30: num(i.hi30), p: num(i.p),
    } : null,
  };
}
// A decision's mode, or null on one made with B_MODES off (it has no such field).
const decisionModuleB = (b) => (plainObject(b) ? modeView(b) : null);
```

Replace in `src/api/serialize.js`, this:

```js
    depthSizing: depthSizingView(config, s.depthSizing),
```

with this:

```js
    depthSizing: depthSizingView(config, s.depthSizing),
    moduleB: moduleBView(config, s.moduleB),
```

Replace in `src/api/serialize.js`, this:

```js
    effective: d.effective ? { state: d.effective.state, source: d.effective.source, reasons: reasonsView(d.effective.reasons) } : null,
```

with this:

```js
    effective: d.effective ? { state: d.effective.state, source: d.effective.source, reasons: reasonsView(d.effective.reasons) } : null,
    moduleB: decisionModuleB(d.moduleB),
```

- [ ] **Step 4: Document it**

Replace in `docs/API.md`, this:

```
  "depthSizing": {"on": true, "targetBps": 70, "probeQuote": 7, "buyCapQuote": 7, "sellCapQuote": 6.5},
```

with this:

```
  "depthSizing": {"on": true, "targetBps": 70, "probeQuote": 7, "buyCapQuote": 7, "sellCapQuote": 6.5},
  "moduleB": {"on": true, "mode": "warmup", "group": null, "causes": [], "since": "2026-12-01T11:36:00.000Z", "tradeFrom": "2026-12-01T11:36:00.000Z", "baseline": {"ready": false, "samples": 0, "median": null, "mad": null, "base": 1}, "inputs": {"at": "2026-12-01T11:59:00.000Z", "v30": 3.2, "ns30": 0.4, "i30": -0.125, "n30": 7, "sellers30": 2, "runs30": 1, "hi30": 0.00101, "p": 0.000985}},
```

Replace in `docs/API.md`, this:

```
- `token`, `pool`, `quoteSymbol`: the token and its Montra pool. `pool` is `null` until the agent has run once.
```

with this:

```
- `moduleB`: Module B's modes (`B_MODES`, candle strategy only; README, "Module B modes"). It is always there. With the setting off, `on` is `false` and every other field is `null`. With it on, the values are the agent's at its last change, and each is `null` until the agent has one:
  - `mode`: one of `"emergency"`, `"risk"`, `"sell_off"`, `"warmup"`, `"high"`, `"low"`, `"normal"`. The README says what each one trades.
  - `since`: when this mode began.
  - `group`: in `"risk"` only, `"stop"` (no trade) or `"reduce_only"` (sells only); else `null`.
  - `causes`: the RISK causes at the agent's last change, in this order: `"restart"`, `"stale_data"`, `"swaps_behind"`, `"window_incomplete"`, `"anti_snipe"`, `"paused"`, `"daily_loss"`, `"claude_pause"`, `"state_manipulated"`, `"state_unknown"`. While RISK holds for `B_MODE_HOLD_MIN` after the last cause cleared, it is `[]`.
  - `tradeFrom`: after EMERGENCY, RISK or SELL-OFF ends, a trade needs candles that began at or after this time. `null` until one of them has ended.
  - `baseline`: the organic volume of a usual 30 minutes: whether it is `ready`, its valid `samples`, their `median` and `mad`, and the `base` the modes compare with (`BASELINE_FLOOR_QUOTE` until it is ready).
  - `inputs`: the last minute read, in quote units, from organic swaps only: `at` (the minute's end), `v30` (volume over the last 30 minutes), `ns30` (net selling), `i30` (imbalance, `null` under `METRIC_MIN_SWAPS` transactions), `n30` (transactions of at least `OUTSIDE_SWAP_MIN_QUOTE`), `sellers30` (net sellers), `runs30` (red runs), `hi30` (the highest 1-minute close) and `p` (the last close).
- `token`, `pool`, `quoteSymbol`: the token and its Montra pool. `pool` is `null` until the agent has run once.
```

Replace in `docs/API.md`, this:

```
      "tradeId": 1,
      "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
```

with this:

```
      "tradeId": 1,
      "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
      "moduleB": null,
```

Replace in `docs/API.md`, this:

```
      "tradeId": null,
      "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
```

with this:

```
      "tradeId": null,
      "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
      "moduleB": null,
```

Replace in `docs/API.md`, this:

```
In support mode a buy or a sell carries the suffix `, support mode`.
```

with this:

```
In support mode a buy or a sell carries the suffix `, support mode`. With `B_MODES=true` (the candle strategy, whose own waits the README lists), a buy or a sell that Module B's mode makes smaller carries the suffix ` (<mode>: <n>% size)`, such as ` (warmup: 50% size)`. Such a trade is first checked at its full size: a check that refuses that size is the decision, `blocked` at the full size and without the suffix, and nothing trades. A side the mode does not trade waits `buys_off` or `sells_off`, the waits the state table or Claude's `allow_buys`/`allow_sells` also give: the decision's `moduleB` shows the mode, and `effective` the state and Claude's suggestion. A trade whose candles began before EMERGENCY, RISK or SELL-OFF last ended waits `missed_candles`.
```

Replace in `docs/API.md`, this:

```
- `versionId`: the strategy version that made the decision (for a shadow decision, the version on trial). `null` on a decision from before versions existed.
```

with this:

```
- `versionId`: the strategy version that made the decision (for a shadow decision, the version on trial). `null` on a decision from before versions existed.
- `moduleB`: with `B_MODES=true`, the Module B mode the decision was made in, such as `{"mode": "warmup", "group": null, "causes": []}`: the fields of [`GET /api/status`](#get-apistatus) → `moduleB` that have the same names. `null` on a decision made with it off.
```

Replace in `docs/API.md`, this:

```
  - `"trade_stuck"`: a pending live trade's fill could not be read after 10 tries (the matching `trade` event has `stuck: true`);
```

with this:

```
  - `"module_b"`: Module B's mode or its RISK group changed, the agent's first one after a start included (`moduleB` shows the new one);
  - `"trade_stuck"`: a pending live trade's fill could not be read after 10 tries (the matching `trade` event has `stuck: true`);
```

Replace in `docs/API.md`, this:

```
  "depthSizing": {"on": false, "targetBps": null, "probeQuote": null, "buyCapQuote": null, "sellCapQuote": null},
```

with this:

```
  "depthSizing": {"on": false, "targetBps": null, "probeQuote": null, "buyCapQuote": null, "sellCapQuote": null},
  "moduleB": {"on": false, "mode": null, "group": null, "causes": null, "since": null, "tradeFrom": null, "baseline": null, "inputs": null},
```

Replace in `docs/API.md`, this:

```
  "tradeId": 1,
  "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
```

with this:

```
  "tradeId": 1,
  "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
  "moduleB": null,
```

- [ ] **Step 5: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js src/api/moduleB.test.js src/api/learningDocs.test.js src/api/depthSizing.test.js`
Expected: `ℹ tests 18`, `ℹ pass 18`, `ℹ fail 0`. `learningDocs.test.js` compares the whole status and decision answers with the examples, keys both ways: it passes because the examples gained `moduleB` with the views.

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1880`, `ℹ pass 1880`, `ℹ fail 0`.

- [ ] **Step 7: Commit**

```bash
git add src/api/serialize.js src/api/moduleB.test.js docs/API.md
git ls-files --eol src/api/serialize.js src/api/moduleB.test.js docs/API.md
git commit -F - <<'EOF'
feat(module-b): the status and each decision show the mode

- api: GET /api/status and the status event carry moduleB (the mode, its
  group and causes, since, the trade-from time, the baseline and the last
  inputs); off, on is false and the rest null. Each decision carries its
  mode, or null. Unknown values show as null.
- docs: API.md's examples and bullets, the module_b status reason, the
  size suffix, the full-size check first, and the waits buys_off,
  sells_off and missed_candles.

Suite 1880/1880.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: each of the three lines starts `i/lf    w/lf`.

---

### Task 10: The README and the launch template

**Spec:** §8.2 and §8.3 (the modes and their actions, for the README), §15 (the settings); the owner's choice ("Owner choices" below).

**Files:**
- Modify: `README.md` (a `## Module B modes` section before `## Support mode`; the candle strategy's waits, with the `buys_off` and `sells_off` it already gives)
- Modify: `deploy/launch-token.env.example` (the modes, off, with the owner's two choices)
- Test: `test/launchTokenEnv.test.js` (+1 line in the launch settings test, +1 test), `test/envExample.test.js` (+1 test)

**Interfaces:**
- Consumes: the 23 settings and `config.moduleB` (Task 1); `MODULE_B_NAMES` in `test/envExample.test.js` (Task 1); the wait names `buys_off`, `sells_off`, `missed_candles` (Task 6); the status field and the `module_b` reason (Task 9).
- Produces: documentation and the launch template's three lines. No code.

**Modes off:** the launch template sets `B_MODES=false`, so the owner's instance loads exactly as before (the existing launch settings test, plus one line that checks the modes are off). Turning them on is one edit, which the new test loads.

- [ ] **Step 1: Write the failing tests**

Replace in `test/launchTokenEnv.test.js`, this:

```js
  like(c.intel, { canHalt: true, canShrink: true });
});
```

with this:

```js
  like(c.intel, { canHalt: true, canShrink: true });
  like(c.moduleB, { on: false, lowShareScalePct: 0, highSells: false }, 'Module B\'s modes off, with the owner\'s two defaults');
});

test('Module B\'s modes are in the template, off: one edit turns them on, and the owner\'s two choices can be set to design V2.0\'s', () => {
  like(loadConfig(edited({ B_MODES: 'true' })).moduleB, { on: true, lowShareScalePct: 0, highSells: false }, 'on, with the owner\'s defaults');
  const v2 = loadConfig(edited({ B_MODES: 'true', B_LOW_SHARE_SCALE_PCT: '50', B_HIGH_SELLS: 'true' }));
  like(v2.moduleB, { on: true, lowShareScalePct: 50, highSells: true }, 'design V2.0');
  assert.equal(v2.candle.heavyTokenPct, 60, 'LOW sells at 60% of the wallet in token, V2.0\'s band edge');
});
```

Append to `test/envExample.test.js`:

```js
test('the README names every Module B setting and the waits a mode gives (Module B plan, Task 10)', () => {
  for (const name of MODULE_B_NAMES) assert.ok(mentioned(readme, name), `${name} is missing from the README`);
  for (const wait of ['buys_off', 'sells_off', 'missed_candles']) assert.ok(readme.includes(`\`${wait}\``), `the wait ${wait} is missing from the README`);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test --import ./test/helpers/noNetwork.js test/launchTokenEnv.test.js test/envExample.test.js`
Expected: FAIL. `ℹ tests 23`, `ℹ pass 21`, `ℹ fail 2`: `B_MODES is missing from the README`, and `B_MODES is in the template once, so the edit finds it` (`0 !== 1`). The line added to the launch settings test passes already: those are the defaults.

- [ ] **Step 3: Write the README section and the waits**

Replace in `README.md`, this:

```
`traded_this_candle`, `jitter_delay`.
```

with this:

```
`traded_this_candle`, `jitter_delay`, `buys_off` and `sells_off` (the state table's row or Claude's `allow_buys`/`allow_sells`). With `B_MODES=true` there is one more, `missed_candles`, and `buys_off` and `sells_off` can then also come from the mode: the decision's `moduleB` shows the mode, and `effective` the state and Claude's suggestion (see "Module B modes").
```

Replace in `README.md`, this:

```
## Support mode

An opt-in overlay on the strategy, for our own single-token deployment
```

with this:

```
## Module B modes

Off by default. With `B_MODES=true` (candle strategy only), the agent reads the last 30 minutes of organic flow each minute and puts the token in one of seven modes (design V2.0, section 8: `docs/superpowers/specs/2026-12-08-module-a-b-design.md`). A mode only takes away or shrinks a trade the candle strategy would make. It never adds a trade, makes one larger or skips a check: a trade it shrinks is first checked at its full size, and a check that refuses that size refuses the trade. The agent refuses `B_MODES=true` with `STRATEGY_MODE=band`, `QUIET_BUYS=true`, `UNWIND=true` or `SUPPORT_MODE_ALLOWED=true` (Module B replaces the support overlay). It also refuses it unless `CANDLE_MIN_FLOW_QUOTE` is above 0: that is design V2.0's `B_MIN_FLOW_HYPE` (0.5, the launch template's value), the least organic flow every trade answers, so none is made in a quiet pool.

| Mode | When | Buys | Sells |
| --- | --- | --- | --- |
| EMERGENCY | the agent is killed | no | no |
| RISK | a RISK cause (below); it ends `B_MODE_HOLD_MIN` (5) minutes after the last one cleared | no | no |
| SELL-OFF | S1 or S2 (below); it ends when neither holds and the episode's lowest close is `B_SELLOFF_EXIT_MIN` (30) minutes old | no | no |
| WARMUP | under `B_WARMUP_AGE_H` (6) hours since the agent's first read with `B_MODES=true`, or the baseline not ready | at `B_WARMUP_SCALE_PCT` (50%) of their size, never more than HIGH or LOW (below) | at `B_WARMUP_SCALE_PCT` (50%) of their size, never more than HIGH or LOW (below) |
| HIGH | volume at least `B_HIGH_VOLUME_X` (2) times the baseline, with the imbalance within `B_HIGH_MAX_IMBALANCE` (0.2) | no | only with `B_HIGH_SELLS=true` |
| LOW | volume under `B_LOW_VOLUME_X` (0.8) times the baseline at every minute for `B_LOW_HOLD_MIN` (30) minutes, or fewer than `B_LOW_MIN_SWAPS` (3) transactions | at `B_LOW_SHARE_SCALE_PCT` (0: none) of their size | only while the token is at least `CANDLE_HEAVY_TOKEN_PCT` of the wallet |
| NORMAL | none of the above | yes | yes |

When several match, the one highest in the table wins. S1 is broad selling: net selling at least `B_SELLOFF_NET_SELL_X` (3) times the baseline, by at least `B_SELLOFF_MIN_SELLERS` (4) net sellers, in at least `B_SELLOFF_MIN_RED_RUNS` (3) red runs. S2 is a deep fall on selling: the last close `B_SELLOFF_DROP_PCT` (20%) or more under the 30-minute high, with the imbalance at or below `B_SELLOFF_IMBALANCE` (-0.5).

- **Organic flow.** Every swap except the trading wallet's, those of `EXCLUDED_WALLETS`, `OWNER_ADDRESS` and the fee wallet. Volumes, net selling and the imbalance count every organic swap. The counts (transactions and net sellers) count only swaps of at least `OUTSIDE_SWAP_MIN_QUOTE`. The imbalance needs `METRIC_MIN_SWAPS` (3) such transactions. With fewer it is unknown, and an unknown input never meets a test, so one large trade never makes HIGH.
- **WARMUP under HIGH or LOW.** WARMUP outranks HIGH and LOW but never trades more than they would. While the market under it reads HIGH or LOW (an unknown L1 reads LOW), each side trades at the smaller of `B_WARMUP_SCALE_PCT` and that mode's size. With the owner's defaults WARMUP then buys nothing, and while it reads HIGH it sells nothing either. A young pool with few swaps reads LOW.
- **The baseline.** The median organic volume of the closed 30-minute buckets (from :00 and :30 UTC) of the last `BASELINE_LOOKBACK_H` (72) hours. Only buckets the stored swaps fully cover count, from `BASELINE_SKIP_H` (6) hours after the agent's first read with `B_MODES=true`. It is ready at `BASELINE_MIN_SAMPLES` (24) buckets. The base the modes compare with is never under `BASELINE_FLOOR_QUOTE` (1), and is that floor until the baseline is ready. So WARMUP lasts about 18 hours after the modes are first turned on, however old the token, or about 12 with `BASELINE_SKIP_H=0`.
- **The hold.** A mode is held `B_MODE_HOLD_MIN` (5) minutes before a lower one in the table replaces it. A higher one replaces it at once.
- **RISK's causes.** A restart, until the stored swaps are whole again and cover the last 30 minutes (the first time the modes run, about 31 minutes). Reads or stored swaps more than `STALE_RISK_SEC` (300) seconds behind. Inputs that cannot be read. The anti-snipe fee. Any pause, the daily loss's included. Claude's pause. A `manipulated` or `unknown` market state.
- **Fresh candles only.** After EMERGENCY, RISK or SELL-OFF ends, a trade needs candles that began at or after the next minute. A run that began earlier waits `missed_candles`: a missed candle is never traded late. A side the mode does not trade waits `buys_off` or `sells_off`, as when the state table or Claude turns it off; the decision's `moduleB` shows the mode. A trade a mode shrinks ends its reason with ` (<mode>: <n>% size)`, such as ` (warmup: 50% size)`. If a check refuses it at its full size, the decision is that block, at the full size, and nothing trades.
- **The candles the modes read.** Each minute closes at its last price, from the agent's reads or the stored swaps, and a minute with neither closes at the close before it. So after a restart the swaps refilled for the downtime show its red candles and its high, though the agent made no read then.
- **The owner's two choices.** Design V2.0 buys in LOW at half size and sells into HIGH. The defaults here do neither: `B_LOW_SHARE_SCALE_PCT=0` and `B_HIGH_SELLS=false`, in WARMUP too while the market under it reads LOW or HIGH. Set `50` and `true` for V2.0. SELL-OFF trades nothing either way.
- **What you see.** `GET /api/status` → `moduleB` (the mode, its causes, since when, the trade-from time, the baseline and the last inputs). A `status` event with `reason` `"module_b"` on each change. Each decision's `moduleB`. A log line on each change, such as `module B: risk -> warmup`.
- **Not in this build.** Module A. The ledger and Module B's own capital, band and caps: the global limits and `AI_MAX_CAPITAL_QUOTE` stand in. Alerts. The launch time from the registries: the agent's first read with `B_MODES=true` stands in. That makes WARMUP longer, and WARMUP never trades more than HIGH or LOW would.

## Support mode

An opt-in overlay on the strategy, for our own single-token deployment
```

- [ ] **Step 4: Add the modes to the launch template, off**

Replace in `deploy/launch-token.env.example`, this:

```
# --- Claude's market read ---
```

with this:

```
# --- Module B modes (README, "Module B modes"): off on launch day; the owner turns them on ---
# true: each candle trade follows Module B's mode, which only takes a trade away or shrinks it. Needs CANDLE_MIN_FLOW_QUOTE above 0 (0.5 above).
B_MODES=false
# LOW buys at this % of their size: 0 buys nothing (the owner's default); 50 is design V2.0.
B_LOW_SHARE_SCALE_PCT=0
# true: HIGH sells into outside buying (design V2.0); false, the owner's default, trades nothing in HIGH.
B_HIGH_SELLS=false

# --- Claude's market read ---
```

- [ ] **Step 5: Run them to see them pass**

Run: `node --test --import ./test/helpers/noNetwork.js test/launchTokenEnv.test.js test/envExample.test.js`
Expected: `ℹ tests 23`, `ℹ pass 23`, `ℹ fail 0`.

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: `ℹ tests 1882`, `ℹ pass 1882`, `ℹ fail 0`.

- [ ] **Step 7: Commit**

```bash
git add README.md deploy/launch-token.env.example test/launchTokenEnv.test.js test/envExample.test.js
git ls-files --eol README.md deploy/launch-token.env.example test/launchTokenEnv.test.js test/envExample.test.js
git commit -F - <<'EOF'
docs(module-b): the README section, and the modes off in the launch template

- README: what each mode trades, the refusals, organic flow, WARMUP under
  HIGH or LOW, the baseline, the hold, RISK's causes, fresh candles only,
  the full-size check, the candles the modes read, the owner's two
  choices, what the status shows, and what this build leaves out. The
  candle waits list buys_off and sells_off, and missed_candles with the
  modes on.
- launch template: B_MODES=false, B_LOW_SHARE_SCALE_PCT=0 and
  B_HIGH_SELLS=false, so launch day runs as before and one edit turns
  the modes on.

Suite 1882/1882.

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>
EOF
```

Expected from `git ls-files --eol`: each of the four lines starts `i/lf    w/lf`.

---

## Self-review

**Spec coverage.** Each requirement of slice 1, and the task that builds it:

| Requirement | Task |
| --- | --- |
| Organic flow: not the trading wallet's, `EXCLUDED_WALLETS`', `OWNER_ADDRESS`' or the fee wallet's; `withOutsideFlow` built on the same filter | 2 |
| The 30-minute inputs V30, NS30, I30, n30, sellers30, runs30, hi30, p (§7.3), with the NULL rule, on §7.2's candles (a minute with no price closes at the close before it), so a sell-off in a downtime shows after a restart | 2, 7 |
| The baseline (§7.4): covered buckets only, skip, lookback, minimum samples, median and MAD, `BASELINE_FLOOR_QUOTE` before it is ready | 3 |
| The data gates as RISK causes (§7.5): reads and the head behind, swaps behind, inputs unreadable | 7 |
| The token's age (§7.6), from the first pool read with `B_MODES=true` | 4, 7 |
| The mode machine (§8.2): priority, S1, S2, H, L1 with its hold, L2, SELL-OFF's exit with no new low, the NULL rules | 4 |
| The hold, RISK's Stop and Reduce-only groups ("Stop wins"), EMERGENCY | 5, 7 |
| The restart, the store and the restore (§8.9 rule 5) | 7 |
| Fresh candles only after EMERGENCY, RISK or SELL-OFF (§8.9 rule 3) | 5, 6, 8 |
| Actions by mode (§8.3), with the owner's choice built both ways; WARMUP never trades more than the HIGH or LOW under it | 4, 5, 6, 7, 8 |
| No trade in a quiet pool: `B_MODES=true` needs `CANDLE_MIN_FLOW_QUOTE` (`B_MIN_FLOW_HYPE`) above 0; §14.1's 0.4 HYPE row | 1, 6 |
| Every existing guard kept; modes off byte for byte; never more trades or bigger ones, a shrunk trade checked at its full size first | 6 (golden and permissiveness tests), 8 (modes off in the tick; the full-size check) |
| The settings (§15), validated, with the refusals (the support overlay and a zero flow minimum included) | 1 |
| The mode in each decision, in `/api/status` and in the status event | 8, 9 |
| §14.1's Module B rows: the boundary pairs, anti-snipe, freshness, ingest, the hysteresis row, restart during SELL-OFF, one large trade, the flow minimum, out-of-range values | 1 to 7 |
| §16 scenarios: 16.1 (the start's RISK, then WARMUP: half size with `B_LOW_SHARE_SCALE_PCT=50`, no buy by the owner's default while the pool reads LOW), 16.2, 16.3 and 16.4 (Task 4), 16.5 (Task 4's HIGH edge: an imbalance of 0.21 is not HIGH), 16.6 (Tasks 5 and 8) | 4, 5, 7, 8 |
| The README, `.env.example` and the launch template | 1, 10 |

**Placeholder scan.** No step says TBD, TODO, "implement later", "similar to Task N" or "add error handling". Every code step has its code, every run its command and its expected output, and every commit its message.

**Name consistency.** The names in "Shared shapes" are the ones every task uses: `config.moduleB` and its 23 fields (Task 1); `windowInputs`, `v30History`, `baselineOf` (Tasks 2, 3); `marketModeOf` and its `below`, `riskGroupOf`, `desiredMode`, `nextMode`, `tradeFromOf`, `actionsOf` with `below` (Tasks 4, 5, read in Task 7); the step's `{ mode, group, causes, buyFactor, sellFactor, tradeFromSec }` (Task 7), read by `decideCandle`, the `state` check and the tick (Tasks 6, 8); `decideCandle`'s `full: { sizeQuote, reason }` (Task 6), read by the tick (Task 8); `state.moduleB` with `market.below` (Task 7), shown by `moduleBView` (Task 9). The wait names `buys_off`, `sells_off` and `missed_candles` are the same in the code (Task 6), the API (Task 9) and the README (Task 10).

## Requirements not placed in a task

Each one is left out on purpose. The reason is given.

- **The retired-name refusal (§8.10, §15, the §14.1 security row).** The launch template sets `CANDLE_BUY_SHARE_PCT`, `CANDLE_HEAVY_TOKEN_PCT` and `CANDLE_HEAVY_SELL_SHARE_PCT`, which the refusal would reject. P3 renames them first.
- **Refusing `QUIET_BUYS`, `UNWIND` or `SUPPORT_MODE_ALLOWED` at every start (§8.1, §15, a §14.1 row).** Each is refused only beside `B_MODES=true` (Task 1), and the tick skips quiet buys and the unwind while the modes are on. With the modes off they load as today: refusing them outright would change today's behaviour and `config.test.js`'s assertions. The launch template keeps quiet buys and the unwind `false` and leaves the support overlay at its default, `false`. `LP_ENABLED` does not exist in ELYMM.
- **`INGEST_MAX_LAG_SEC` (30 s).** ELYMM already blocks every candle trade while the stored swaps are behind the read (`swaps_behind`), which is stricter. The RISK half, over `STALE_RISK_SEC`, is built (Task 7).
- **Module B's own caps, band and capital (§8.6, §8.7), and the "Module B ceiling" row of §14.1.** They need the ledger and the treasury value. The global limits, with the capital capped by `AI_MAX_CAPITAL_QUOTE`, stand in for C_B, and WARMUP's and LOW's factors scale the whole size (spec point 6). The "current dump" that §8.9 rule 5 restores belongs to these caps.
- **The Reduce-only path in use.** It is built and unit-tested (Task 5) but not reached: ELYMM's daily loss is a pause (Stop) and its drawdown a kill (EMERGENCY), both stricter than V2.0's reduce-only. The ledger's REDUCE_ONLY is P2.
- **Counter-traders out of organic flow (§7.1).** The task defines organic flow without them, so they stay in (spec point 3). Leaving them out waits for the registries (P1).
- **The price-agreement, API-reachable, pool-terms and outside-LP gates (§7.5).** They need Montra's API data and the registries (P1).
- **16.1's exact times (WARMUP at 12:41).** They assume a backfill from the launch block (P1). Here WARMUP starts about 36 minutes after the agent's first start with `B_MODES=true`: 31 to cover the window, then the 5-minute hold (Task 8, test 1). Its 13:12 WARMUP buy needs `B_LOW_SHARE_SCALE_PCT=50` here. Until L1's history is covered, about an hour after that first start, the pool reads LOW under WARMUP, and the owner's default buys nothing in LOW (Task 8, tests 1 and 3; "Owner choices", item 7).
- **Alerts:** the WARNING on data RISK and the CRITICAL alert on a pause (P2). The mode changes go to the log and the `module_b` status event.
- **A durable history of modes (a `modes` collection).** P6. The mode is kept in `state.moduleB`, each change in the log and the status event, and each decision carries its mode.
- **§14.1 rows the existing code already meets, unchanged:** a pool read 31 s old (`stale_data`), swaps behind (`swaps_behind`), no outside swap for an hour (`volume_share`), our own move (`own_move`), and the outside-trade rows. Task 6's golden test proves `decideCandle` still answers them as before. The flow row (0.4 HYPE of net selling) needs the minimum above 0, which `B_MODES=true` now requires (Task 1); Task 6 tests it with the modes on.
- **"A funder registered with a past start" (§14.1).** The registry is P1. Its analogue holds: after an `EXCLUDED_WALLETS` change and a restart, the baseline and the windows are read again from the stored swaps with the new list.
- **`docs/launch-token-runbook.md`.** Not edited: launch day runs with the modes off, as the template sets them, and the README says how to turn them on.

## Deferred

Not planned here, as the task says:

- **P2:** the ledger, lots, reservations and reconciliation; REDUCE_ONLY from the ledger, with the drawdown as reduce-only; `FAILED_TX_LIMIT`; alerts (Telegram, webhook, the WARNING on data RISK, the CRITICAL alert on a pause).
- **P1:** the registries and the token id; several tokens; Montra's attribution (txFrom, the swap's recipient); the backfill from the launch block and the `TokenLaunched` launch time (the first pool read with `B_MODES=true` stands in); Montra API candles with the price-agreement, API-reachable and pool-terms gates; the baseline rebuilt on a registry change; the 6 h and 7 d metric windows; counter-traders out of organic flow.
- **Treasury:** C_B from the treasury value (`AI_MAX_CAPITAL_QUOTE` and the capital stand in); `B_CEILING_PCT`, `B_CEILING_MAX_HYPE`, `B_START_INVENTORY_PCT`.
- **Module B's band and caps (§8.6, §8.7):** the `B_BAND_*` settings, `B_MAX_TRADE_PCT`, `B_MAX_RUN_BUY_PCT`, `B_MAX_NET_BUY_PCT_24H`, s_B on Module B's sub-ledger, the per-dump state and its restore, each candle answered once, the registry-wide VWAP, and the quote-based cost floor (never with the band-max waiver).
- **P3:** the register's names for the existing settings and the retired-name refusal; `CANDLE_SELL_BELOW_BUY` fixed; `CANDLE_UP_CANDLES` 1; the rule changes of §8.4 and §8.5.
- **P4:** Module A, and SELL-OFF's hand-off to it.
- **P6:** the dashboard pages and a durable `modes` collection.
- **P7:** the pilot's stop conditions.
- **Other:** the sandwich and manipulation detector; the outside-LP drop; `INGEST_MAX_LAG_SEC`; `WINDOW_MAX_GAP_PCT`; the start checks run again on leaving EMERGENCY; `coveredFrom` taken from the start of the stored swap history, so turning the modes on for an old token does not restart WARMUP (the agent stores only its moving `ingestCursor`, not where its history began, so that start would first have to be recorded).

## Owner choices (with defaults)

Items 1 to 3, 5, 6, 8 and 9 are settings, so the owner can change them without a code change. Items 4 and 7 are rules in the code.

1. **The modes are off: `B_MODES=false`.** Launch day runs as today, and the launch template keeps it so. One edit turns them on. Turning them on needs `CANDLE_MIN_FLOW_QUOTE` above 0, which the template already sets to 0.5.
2. **LOW buys nothing: `B_LOW_SHARE_SCALE_PCT=0`.** This is V1.0's "low demand: stop buying". It holds in WARMUP too while the pool reads LOW, which includes about the first hour after the modes start, while L1 is not yet known. `50` gives V2.0's buys at half size, in LOW and in WARMUP alike.
3. **HIGH trades nothing: `B_HIGH_SELLS=false`.** This is V1.0's "healthy market: pause", in WARMUP too while the pool reads HIGH. `true` gives V2.0's sells into outside buying. HIGH never buys either way.
4. **SELL-OFF trades nothing, buys or sells, either way.** V1.0 stops buying; V2.0 stops both sides, and the stricter rule is kept.
5. **LOW sells only while the token is at least `CANDLE_HEAVY_TOKEN_PCT` of the wallet,** in WARMUP too while the pool reads LOW. The default 100 never sells in LOW. The launch template's 60 is V2.0's band edge.
6. **`BASELINE_SKIP_H=6`.** WARMUP lasts about 18 h after the first pool read with `B_MODES=true`, however old the token. Set `0` when the modes are first turned on for a token that has already traded a while: about 12 h then.
7. **WARMUP never trades more than the HIGH or LOW under it (not a setting; "Spec points" 14).** V2.0 lets WARMUP trade both sides at 50% whatever the market reads. This plan is stricter, so the owner's stops also hold in WARMUP. Open question for the owner: keep this default, or follow V2.0 there? In particular, should WARMUP buy at half size before L1 is known, in about the first hour? Today that comes only with `B_LOW_SHARE_SCALE_PCT=50`, which also turns on LOW buys after WARMUP.
8. **The flow minimum: `CANDLE_MIN_FLOW_QUOTE` (V2.0's `B_MIN_FLOW_HYPE`).** The launch template sets 0.5, V2.0's value. With the modes on, any value above 0 is allowed and 0 is refused. With them off it stays the strategy's own setting, 0 (off) by default.
9. **The rest are V2.0's proposed values,** such as `B_WARMUP_SCALE_PCT=50` and `B_MODE_HOLD_MIN=5`. The full list is in "The settings" under Global Constraints.

Not a choice: a trade a mode shrank is checked at its full size first ("Spec points" 24). V2.0 §8.7 checks only the smaller trade, which could let a mode add a trade the candle strategy's checks refused. The hard line rules that out.
