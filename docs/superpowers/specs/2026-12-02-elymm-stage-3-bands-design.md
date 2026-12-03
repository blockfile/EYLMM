# ELYMM stage 3: liquidity bands

**Date:** 2026-12-02. Revised on 2026-12-03 after the review, after the re-review and Montra's change to its RPC, and after re-review 2 (R1 to R10). Then aligned with the Part A plan (`docs/superpowers/plans/2026-12-03-elymm-stage-3a-paper-bands.md`, its "Plan rulings").

**Status.** The owner answered the stage 3 questions on 2026-12-02 and approved design section 1 ("go write stage 3 also"). The answers:
- bands are for **both** resting quotes and LP fees;
- sends go **"through the HyperEVM inbox now, behind an interface so that a faster route can plug in later"**;
- ELYMM's own swaps **never cross** ELYMM's own bands;
- **at most 3 bands a side**;
- **at most 40% of capital in bands**, an operator cap under a hard ceiling;
- **fixed band settings first**, learned later.

Section 1's approach A puts bands inside the agent. The owner delegated the rest: the controller's decisions D1 to D14 in `.superpowers/stage3/spec-brief.md`.

**This revision applies:**
- the review and the re-review in `.superpowers/stage3/spec-review.md`;
- the controller's rulings on them;
- **a change to Montra's docs on 2026-12-03.**

The Montra RPC now hands any standard signed Elysium transaction straight to Elysium's sequencer. Montra's docs now advise against the HyperEVM inbox (docs3 2507, 2533). So the band route is **direct**, and everything that existed only because of the inbox is gone: the HyperEVM poster, the HyperEVM gas float and its withdraw-and-claim loop, the inbox tracker, and the bootstrap seed.

Each change is in the Decisions table with what it answers: "review C1", "re-review N4", or "docs change". Every choice the owner did not make is marked *default* and can be overruled.

**What this builds on:**
- the stage 1 spec, `docs/superpowers/specs/2026-12-01-elymm-design.md` ("stage 1 spec §N");
- the stage 2 spec, `…-stage-2-learning-design.md` ("stage 2 spec §N");
- the code on branch `feat/stage-2`.

**Citations:**
- `facts §N`: a section of `.superpowers/stage3/facts.md`, the fact brief of 2026-12-02. Its §4 (the inbox) and §5 (HyperEVM gas) no longer apply to stage 3.
- `docs NNNN`: a line of the 2026-12-02 docs snapshot, `D:\projects\montra\docs\montra\llms-full.txt`. Cited only where that text is unchanged: the hook, the pool, PoolView and the fees.
- `docs3 NNNN`: a line of the 2026-12-03 snapshot, `.superpowers/montra-docs-2026-12-03.txt`. It supersedes the older one wherever the two differ, and in particular on the Montra RPC (docs3 2493-2560).
- `R NNN`: a line of `D:\projects\montra\research\market-maker\findings.md`.

## Why

Montra has no order book (stage 1 spec, "Why"). Stage 1 trades only by swaps: it buys dips and sells rises, and every trade pays the pool's fee and moves the price.

Bands are the other half the concept PDF asks for: resting liquidity. A band is a Uniswap v4 range position a few tick spacings from the price. It holds one currency and converts into the other as others trade through it, at the band's own prices. It pays no hook fee (docs 906).

- **Before `LpActive`, bands are resting quotes only.** Until a pool reaches `LpActive` (stage 4), no liquidity earns an LP fee, the seed included (facts §2.4).
- **From `LpActive` on, bands also earn the LP fee,** at any price. They share it pro rata with the seed and with other LPs (facts §2.3, §2.6).
- **Placing a band is an ordinary Elysium send.** ELYMM signs the band wallet's PositionManager transaction and sends it with `eth_sendRawTransaction` through an Elysium RPC. It pays Elysium gas only. The RPC hands it straight to the sequencer, and it lands in seconds (docs3 2501, 2507, 136).

## Scope and the two parts

The spec is one design in two parts. Two plans follow.

**Part A, paper bands.** Everything that runs without sending:
- the band engine and the ladder maths, and the capital budget;
- the self-cross guard and its detection;
- the paper post, fill and fee model;
- the accounting: valuation, cost basis, limits and the learner's view;
- band state, the read routes and the events;
- the operator's `bands_on`, `bands_off`, `bands_remove_all` and `bandsMaxPct`;
- Part A's settings, and the paper acceptance check.

Part A builds and tests alone, with Part B's adapter stubbed (§A1.3). After Part A, bands are paper or off, and nothing new is sent.

**Part B, live bands.** Everything that signs or sends:
- the band wallet and its key, and the route interface with its one direct implementation;
- the use of stage 1's sender and send ledger, with the send answers of the new docs;
- the contexts, recovery and the allowlist;
- the live switch;
- PositionManager and Permit2 encoding;
- the band wallet's Elysium gas;
- live valuation;
- live swaps' deadline cap and their re-check before signing;
- the rollout.

Part B's live rollout (§B11) starts only after Part A's acceptance check passes.

**How it relates to stages 1 and 2.** Stage 1 left the `band_in_range` hook point and the band wallet's row (stage 1 spec §5.2, §6.1). Stage 3 fills both. Learning stays swaps-only (§A8.5), and the learner never edits band settings (D14).

**Not in stage 3:**
- learned band settings;
- **the HyperEVM inbox route.** It is a possible later fallback "for when no Elysium RPC can be reached" (docs3 2533), and the route interface leaves room for it;
- Relay, signed Permit2 permits in `multicall`, and partial resizing with `INCREASE` or `DECREASE`;
- more than one token;
- frontend work.

## Decisions

### Owner answers

| Question | Decision |
| --- | --- |
| What bands are for | **Both: resting quotes and LP fees** (owner). LP fees are booked only while the pool is `LpActive`, and the API shows the stage. |
| Send route | **Owner's answer:** "the HyperEVM inbox now, behind an interface so that a faster route can plug in later." **Changed by the controller on 2026-12-03 (docs change): direct.** Band transactions go through an Elysium RPC with `eth_sendRawTransaction`, the Montra RPC by default (`BAND_SEND_RPC_URL`). The faster route the owner anticipated now exists: the Montra RPC hands any signed Elysium transaction straight to the sequencer, "Nothing is run, judged or budgeted on the way" (docs3 2507). Montra's docs now advise keeping the inbox "for when no Elysium RPC can be reached", because a transaction there "waits in public on HyperEVM … where others can read it and trade ahead of it" (docs3 2533). The route interface stays, with one implementation (§B2.1). **The owner's acknowledgment is needed before the live rollout (§B11.2 step 1), not before planning or building** (re-review 2, R8; §Open questions). |
| Swaps and bands | **ELYMM's swaps never cross ELYMM's bands** (owner). Delivered as **guarded and detected** (review C1, ruling): the guard covers both sides of the swap; live swaps get a short deadline and a re-check before signing; every executed swap is checked, and a cross removes and holds the bands. It is not absolute, because LaunchRouter takes no price limit (§A5.1). The owner gets an FYI. |
| Shape | **At most 3 bands a side** (owner): `BAND_COUNT` is 1 to 3. |
| Capital | **At most 40% of total capital in bands, an operator cap under a hard ceiling** (owner). It is the runtime limit `bandsMaxPct` (40), ceiling `BANDS_MAX_PCT_CEILING` (60). A placement is sized to at most the cap, and price can carry the book to 1.1 × the cap before a resize (review M21, with an FYI). |
| Learning | **Fixed band settings first** (owner). The learner never edits them (D14). |
| Where bands run | **Inside the agent** (owner, design section 1, approach A). |

### The controller's decisions D1 to D14, as they stand

| Question | Decision |
| --- | --- |
| Wallets | *default* (D1): a separate band wallet with its own keystore. It never swaps. Moves between the wallets are plain transfers, booked as internal moves. The HyperEVM side of D1 is gone (docs change). |
| Self-cross guard | *default* (D2, extended by review C1). Guard bands **ahead** (`BAND_GUARD_SPACINGS`, 1) and **behind** (`BAND_BEHIND_GUARD_SPACINGS`, 1). Refuse while the price is inside a band. Shrink or skip. Fail closed on unknown state. §A5. |
| Ladder | *default* (D3): up to 3 bands a side, width 1 spacing, contiguous. **The gap is 2 spacings, not D3's 1** (review C1): with guards on both sides, a gap of 1 leaves one side 0 to 199 ticks of room; a gap of 2 leaves each side at least 200 (§A5.5). Bounds: `g < G`, `h ≤ G`, `R ≤ G + 1` (review M5). |
| Re-centre | *default* (D4): when the price has moved 2 spacings, a band has fully converted, the book is over the cap, or a side was switched. At most once per 300 s. One atomic transaction. |
| Removal | *default* (D5): on a `manipulated` or `unknown` state, a kill, a loss-limit pause, `limits_corrupt`, `bands_off`, a self-cross, or a book left unvaluable. An operator pause removes only with `removeBands: true`, which is persisted (review M19). A removal that cannot be sent raises an alert and is retried. |
| Sender and ledger | *default* (D6), **changed by the docs change**. Band-wallet transactions go through **stage 1's sender and `sends` ledger** (`runStep`). The old reason to keep them apart was that recovery would re-send band rows through the Montra RPC, and that is now the right path. The send answers follow the new docs (§B2.2). Recovery re-broadcasts only identical bytes, and only after checking the receipt and the nonce. The inbox tracker, nonce reuse, supersede and filler rules are gone (re-review N2 and N3 no longer apply). `band_posts` stays as the band-level record, and points at its `sends` row. |
| One in flight | *default* (D6): one band-wallet transaction is unresolved at a time. It uses one sender context, and so one nonce source (review M4). |
| HyperEVM gas | (D7) **superseded by the docs change.** There is no HyperEVM side. The band wallet's **Elysium** gas comes from the trading wallet by internal transfer, the gas top-up pattern (§B6). |
| Permit2 | *default* (D8): checked at the live start; `approve(Permit2)` and a bounded, expiring `Permit2.approve(…, PositionManager)` are sent **directly**, and sent again when short. |
| Paper bands | *default* (D9): fills and fees come from recorded swaps, with LP fees only when `lpFeePips > 0`. The latency is now **3 s** (direct inclusion, as `PAPER_LATENCY_SEC`), not the inbox's 15 s (docs change). A mint that the price has reached by landing reverts, with gas charged. The paper gas model is refit (review M16). |
| Accounting | *default* (D10), refined by review I8. One liquidation figure values every token: band positions' amounts come from liquidity maths at the current price, and their tokens are valued with all the others. `avgCost` is over the total inventory. `applyBandFill` changes only the cost basis and realized P&L. Band fills are separate from trades and outside the swap integrity limits. Total capital drives the loss limits. |
| Switches | *default* (D11). Paper bands are on by default. Live bands need `LIVE_BANDS_ALLOWED` and the runtime switch. **Changed:** while swaps are live, bands are live or off, never paper (kept after review I12). "Paper first" holds: the rollout runs paper swaps with paper bands before anything goes live. The owner's FYI is in §Open questions. |
| Allowlist | *default* (D12): exact canonical re-encode of every send (§B3.2). The inbox, Outbox and ArbSys rows are gone (docs change). |
| API and events | *default* (D13). D13's commands map as follows (review M8): `bands_on` and `bands_off` are `POST /api/operator/bands`; `bands_live` is the `live` command's `bands` key; `bands_max_pct` is `PUT /api/operator/limits {"bandsMaxPct"}`; `bands_remove_all` is its own route. Events: one SSE type per name, plus `band_self_cross`. `band_gas_low` now means the band wallet's **Elysium** gas. `band_withdraw_started` and `band_withdraw_claimed` are gone (docs change). |
| Learning and bands | *default* (D14): the learner never edits band settings, and the replay has no bands. Learning stays swaps-only (§A8.5). |

### Further defaults

| Question | Decision |
| --- | --- |
| Live swap deadline | *default* (review C1). While any live band is counted, a live swap's deadline is `BAND_SWAP_DEADLINE_SEC` (30 s, bounded 10 to 60, never above `DEADLINE_SEC`). The guard runs again on a fresh read just before signing (§B8). Direct inclusion takes seconds, so the 30 s cap only bounds an outlier; it is kept as the ruling asks. |
| Behind margin `h` | *default*: **1 spacing, not 2** (re-review N6, considered). With `h = 2` and `G = 2`, any drift of one tick toward a band blocks every swap moving away from it: the mean-reversion trades the engine makes after a dip. With direct inclusion, the swap's window is seconds, not up to 30 s. A 200-tick move against the swap inside it is far rarer than the 15 s figures of R 729, which were measured for the inbox era. Detection measures the real rate (§A13). |
| Detection | *default* (review C1). Every swap's real path is compared with the band ranges. A cross raises `band_self_cross`, removes and holds the bands. Paper paths use the seed's liquidity, erring toward alerting (re-review N9). Shadow fills are reported only, never a trigger (re-review N10). |
| Slippage against the guard | *default* (review I2): the config refuses `SLIPPAGE_BPS > BAND_GUARD_SPACINGS × 100`. |
| Post-trade estimate | *default*: the net input runs through the seed's liquidity alone. It is never short for the swap's own move from the read price (scope per review M17). |
| Holds for placement | *default* (review I1): no placement or re-centre while a live trade is pending or a trading-wallet send is unsettled. |
| Capital moves | *default* (reviews I10, M9; re-review 2, R3, R10). Moves in: `min(target − available, what the trading part holds above its reserve)`. On a HYPE quote, the band wallet's gas reserve and one removal's gas are taken out of *available* first, so sizing never spends them. Returns go back only after a re-centre lands, `bands_off`, live bands off, or `bandsMaxPct` set to 0. A risk removal keeps the capital. Under a kill, a held return is re-sent only to free the nonce for a waiting removal (§A4.1, §B2.3). |
| No swap after a move | *default* (review I11): a tick whose band step moved capital makes no swap. |
| The swap engine's capital | *default* (review I9): the swap engine, its sizing checks and the replay use the trading part. That means `decideSignal`, `trade_size` and `net_buy` in `tick.js`, the shadow, and `run.js` (re-review N1). |
| Learning stays swaps-only | *default* (review I9, re-review N4). A probation rollback is due only when the **trading part's own** measure trips. That measure values the trading wallet's tokens by their own liquidation, so band P&L never reaches it. **It and its baselines are maintained on every valuation of a row with a band book, not only during probation** (re-review 2, R1). A probation only reads them, so one that starts while 40% of capital is in bands sees no false drawdown. The baselines roll with the UTC day, track their own peak, re-baseline on resume, and are neutralised across moves and funding (§A8.5). The shadow gets the same guard and the same shrink-or-skip fit as the active version (re-review N11). |
| A book that cannot be valued | *default* (review I7, re-review N7). That row skips valuation and loss limits, and swaps and placements fail closed. The tick's snapshot is still written, with `valuation: null`. An alert follows after 60 s, and every band is removed after 600 s. **After 600 s the row values again, counting at 0 only what cannot be read**: unreadable fees, unreadable idle balances, and positions whose band records cannot be read. A live `unknown` band also counts at 0, because its funds may already be back in idle; a paper one's principal is still computed. A position's principal is never zeroed: it is computed from its stored liquidity and the pool price. Unreadable uncollected fees keep their last figure and then go to 0 with an equal baseline shift, so a StateView outage alone never trips a limit. With the pool price itself unreadable, the row is unvalued, as stage 1 (re-review 2, R2; §A8.6). |
| Sides | *default* (review M11): from **v1.0's** state table and Claude's suggestion, so the learner cannot steer bands. |
| Band mode under live swaps | *default*: live or off (D11, above). The paper book closes when swaps go live (review M10). |
| `OURS_ADDRESS` | *default* (re-review N8). A key-less paper instance (the rollout's precondition, §B11.2) may name the live trading wallet, so its swaps are marked `ours`. Their fees are left out of paper bands, and their crosses are reported only. |
| Band cap as a limit | *default*: `bandsMaxPct` is a runtime limit, re-clamped at start and fail-closed when corrupt. |
| Read routes | *default* (review I13): `GET /api/bands` and `GET /api/bands/posts`. History and fills routes are cut. |
| Contexts and the allowlist | *default* (review I6). The trading context is live when any of live swaps, funding or bands is allowed. `swapExactIn` and the router approval exist only with `LIVE_SWAPS_ALLOWED`. Band transfers exist only with `LIVE_BANDS_ALLOWED`. |
| Recovery | *default* (review I5; re-review 2, R4, R6, R10). `recover` runs whenever `LIVE_BANDS_ALLOWED`, and it is the only settler of band rows: step 2b only books. Band rows follow §B2.3's re-send rule. Gas moves have their own cycle, `bandgas:`, which re-sends under a kill. After a confirmed drop, the band context's nonce tracker is reset (`nonces.forget`). |
| Turning live bands off in the deployment | *default* (review I3): startup refuses while live bands are recorded and `LIVE_BANDS_ALLOWED` is not true, and names the way out. |
| Deadlines | *default*, re-derived for direct inclusion (docs change). 30 s for a placement or re-centre. 120 s for a removal, which has no price risk and should survive a short outage. Rows with no on-chain deadline (approvals, transfers) are tracked against their decision time + 30 s. |
| Removal gas | *default* (review M20): `(150,000 + 60,000 × burns) × 1.3` when the estimate fails without a revert. A revert stays final (`src/send/steps.js`, re-review 2, R5). |
| Insufficient funds | *default* (re-review 2, R7). A post whose value plus gas would leave less than one removal's gas is not sent: that is a sizing failure, decided again from fresh balances. A gas move follows only a shortfall of gas alone. |
| Re-centre order | *default* (review M16): mints, burns, `CLOSE` ×2, then `SWEEP` when value is sent. This is the shape proven with value. `npm run check` proves the value-0 shape before widening. |
| Live valuation | *default* (review M13). On a `LIVE_BANDS_ALLOWED` deployment the liquidation figure is `seedLiquidation`, for every row and for `capitalRaw`. A change of method re-baselines once. |
| Own liquidity in market data | *default* (review M18): `ownActiveLiquidity` is stored on the snapshot and left out of `liquidity_change`. The depth bias it causes is a stated limit. |
| `AI_MAX_CAPITAL_QUOTE`, gas top-up | *default*: the funding cap counts the live band book, and the gas top-up also runs while bands are live. |
| First live band | *default*: `BAND_SIDES` and `BAND_COUNT=1`. |
| Part A plan alignment | *default*: these settle details the Part A plan raised (its Plan rulings). Placement and the "sides" trigger count a side only when `planLadder` would actually place a band there (ruling 10). Returns after a re-centre take the book's holdings of a currency (idle plus positions) above 1.1 × its target out of idle (ruling 28). Operator removals post at once through a `bandRemoval` hook in `applyCommands` (ruling 12). The runtime has no `view`: the server builds `GET /api/bands` from the database, and the agent writes `state.bands.summary` each tick (ruling 13). A paper post lands at the base fee of the tick's read (ruling 8), and a paper re-centre that cannot pay its mints reverts `shortfall` (ruling 7). Paper band gas comes from the trading quote on a HYPE pool, never from band capital (ruling 6). The guard needs `seedLiquidity` only when a band is counted (ruling 4). The paper portfolio row is the paper book's ledger of record (ruling 5). |

# Part A: paper bands

## A1. Processes, layout and the Part B stubs

### A1.1 Processes

- **`agent.js`** gains the band runtime (`src/bands/runtime.js`). In Part A it reads no key and builds no context.
- **`server.js`** gains the band read routes and the band operator routes.
- **`learner.js`** gains nothing.

### A1.2 Source layout (Part A)

```
src/bands/
  settings.js    the fixed BAND_* settings, validated with the cross-key bounds; the pool checks
  ladder.js      the engine, pure: orientation, alignment, the ladder, the budget, the triggers (decideBands)
  selfCross.js   pure: counted bands, the post-trade tick, the guard (ahead, behind, inside), room and the fit, detection
  book.js        pure: holdings at a price, fills between prices, a swap's fee share, the book's value, applyBandFill
  paper.js       paper posts: landing and revert rules, the gas model, paper fills and fees from recorded swaps
  state.js       pure: band and post status transitions; bandsStateOf(state), defaults for older state documents
  runtime.js     createBandRuntime: what the tick calls; takes a `live` adapter (A1.3); the guard
  valueBook.js   step 9's paper valuation, landings, marks and fees, and the unvalued rule (A8.6)
  step.js        step 12a: removals, holds, moves, posts, returns, closing the paper book; removeNow; detection
src/agent/bandCommands.js  validation and planning of bands_on, bands_off, bands_remove_all (as strategy and settle commands)
src/db/bands.js  repositories: bands, band_posts, band_fills, band_moves
src/market/v4math.js  TickMath, SqrtPriceMath, LiquidityAmounts (impact.js imports it, with no change of behaviour)
src/api/bands.js GET /api/bands, GET /api/bands/posts, and the band operator routes
scripts/bandsCheck.js  the paper acceptance check (npm run bands:check)
```

**Changed in Part A:**
- `src/agent/tick.js`:
  - steps 9, 12a and 12b, and detection (§A6);
  - `trade()` passes the **trading part's** capital and token share to `decideSignal`, and runs the fit (§A5.6) (re-review N1).
- `src/agent/marketStep.js`: valuation with the band book, the unvalued case, `ownActiveLiquidity`, and `OURS_ADDRESS` passed to ingest when there is no trading key.
- `src/agent/checkContext.js`: `bandCross` replaces `bandInRange: false`, and `tradingCapitalQuote` is added.
- `src/agent/commands.js`, `src/agent/commandShared.js`: `bands_on`, `bands_off`, `bands_remove_all`, and `pause.removeBands`.
- `src/agent/limitEffects.js`: the trading part's probation measure and its baselines (§A8.5).
- `src/agent/shadow.js`: the same guard and the same fit as the active row; its fills are checked for reporting only.
- `src/risk/checks.js`: `band_in_range`; `trade_size` and `net_buy` read `tradingCapitalQuote`.
- `src/risk/limits.js`: `bandsMaxPct`, with its ceiling named `BANDS_MAX_PCT_CEILING`.
- `src/exec/portfolio.js`: valuation on total tokens, `avgCost` on the total, and `applyBandFill`.
- `src/exec/paper.js`: `startSqrtPriceX96` and `endSqrtPriceX96` on paper fills.
- `src/market/pool.js`: `readPool` returns the LP and seed fields, and the block's `baseFeePerGas` (§A7.2).
- `src/db/swaps.js`: swap cursors, for paper fees and detection.
- `src/engine/propose.js`: `requoteProposal`, for the fit.
- `src/db/commands.js`, `src/db/events.js`: the band commands and events.
- `src/market/anomalies.js`: own liquidity is left out.
- `src/learn/replay/run.js`: an empty known guard, and **`tradingCapitalQuote: val.capitalQuote`**. The replay has no bands, so its trading part is its whole row (re-review N1).
- `src/learn/replay/impact.js`: now on `v4math`.
- `src/config.js`, `src/db/state.js`, `src/db/index.js`.
- `src/api/`: `serialize.js`, `public.js`, `operator.js`, `app.js`.
- `docs/API.md`, `README.md`, `.env.example`, `package.json`.

### A1.3 The Part B stubs

`createBandRuntime({ config, db, readRpc, now, log, live })` takes a `live` adapter:

```
live.allowed             → false in Part A
live.init(poolInfo)      → { ok: true }
live.settle({ nowMs })   → { moved: false }      // book band posts whose sends rows settled (B2.3)
live.valueBook({ read }) → null                  // live holdings, fees and idle balances (B7)
live.submit(intent)      → throws 'live bands are not built'
live.housekeeping()      → no-op                 // the band wallet's Elysium gas (B6)
live.removalPossible()   → false
```

Part A ships `createLiveStub()`. Part B replaces it with `createLiveBands(…)` and changes nothing else in the runtime. The `bands` and `band_posts` schemas already hold the live fields (null in paper), so no migration is needed. Part A's band mode is `paper` or `off`.

### A1.4 Part A interfaces

Amounts are bigint raw units, ticks are integers, and times are chain seconds unless named `…Ms`.

| Unit | Function | In → out |
| --- | --- | --- |
| `v4math` | `sqrtAtTick(t)` · `tickAtSqrt(sqrtX96)` | TickMath, exact |
| | `liquidityForAmount0(sa, sb, x)` · `liquidityForAmount1(sa, sb, y)` | `LiquidityAmounts.getLiquidityForAmount0/1`, exactly (§A3.3) |
| | `holdingsAt(sqrtP, sa, sb, L)` · `mintOwed(sqrtP, sa, sb, L)` | rounded down; rounded up |
| `ladder` | `orientation(poolInfo)` → `{ up: 1 \| -1 }` | §A3.1 |
| | `planLadder({ tick, poolInfo, openingTick, settings, sides, budget })` → `{ centreTick, bands, dropped }` | §A3.2 |
| | `bandBudget({ capitalQuote, tokenValueShare, bandsMaxPct, rho, available, trading, reserves })` → `{ askTokenRaw, bidQuoteRaw, movesIn }` | §A4.1 |
| | `decideBands({ nowSec, read, settings, bandsState, counted, inFlight, effective, v1Table, holds, removal, book })` → `{ action, reason }` | §A4.3, §A9 |
| `selfCross` | `postTradeTick({ proposal, read, poolInfo })` → `{ tick, sqrtPriceX96 }` | §A5.3 |
| | `bandCross({ proposal, read, poolInfo, guard, settings })` → `{ known, inside, reaches, behind, postTick, bandId, edge, detail }` | §A5.4 |
| | `fitToBands({ proposal, read, poolInfo, guard, settings, requote })` → `{ proposal } \| { wait: 'band_room' }` | §A5.6, shared by `tick.js` and `shadow.js` |
| | `crossedBands({ startSqrtX96, endSqrtX96, bands })` → `[bandId]` | §A5.8 |
| `book` | `holdings`, `fillBetween`, `feeShare`, `bookValue`, `applyBandFill(portfolio, fill, { totalTokensBeforeRaw, poolInfo })` | §A7, §A8 |
| `paper` | `paperPost`, `landPaperPost`, `paperFees` | §A7 |
| `runtime` | `createBandRuntime(…)` → `{ init, settle, valueBook, bookUnvalued, ownActiveLiquidity, housekeeping, step, guardFor(swapMode), detectFill, detectSwaps, removeNow }` (`bookUnvalued`: step 9's liquidation quote failed on a row with a paper book, §A8.6). There is no `view`: the server has no runtime, so `GET /api/bands` is built from the database, and the band step writes `state.bands.summary` every tick for `GET /api/status` (plan ruling 13). | §A6 |

## A2. Band mode and switches

| Swaps | Live bands (Part B: both keys, band key loaded) | `switches.bands` on and no `hold` | Band mode | Band book on |
| --- | --- | --- | --- | --- |
| paper | off | yes | **paper** | the paper row |
| paper | on | yes | **live** (Part B) | the live row |
| live | on | yes | **live** (Part B) | the live row, with the swaps |
| live | off | yes | **off** (`why: "live_swaps"`) | — |
| any | any | no | **off** (`why: "bands_off"` or `"hold"`) | — |

- **Paper bands** are on by default; `bands_off` and `bands_on` switch them.
- **Unusable pools.** Bands are `off` with a `why` on a pool whose `tickSpacing` is not 200, whose `config.liquiditySealed` is true, or whose `config.liquidityPolicy` is not zero (facts §2.1).
- **When swaps go live with bands on paper,** the paper book is closed (review M10). Every paper band is removed in the book at the current price, its holdings and collected fees move into the paper row's trading part, and `band_removed` follows (`reason: "live_swaps"`). The same happens when bands go live.

`state` gains the following, written only by the agent. `bandsStateOf(state)` supplies the defaults.

```
switches: { swaps, funding, learning, bands: true },        // Part B adds bandsLive: false
limits: { ..., bandsMaxPct: 40 },
bands: {
  hold: null | { reason, at, by },              // bands_remove_all, a self-cross, repeated drops (B2.3): waits for bands_on
  removeDue: null | { reason, at, alertedAt },  // a removal decided and not yet sent
  ladder: null | { id, mode, centreTick, decidedAt, landedAt },
  lastPostAt: null | Date, removedAt: null | Date,  // chain times: the decision read's block time, the landing's (final review M7)
  unvaluedSince: null | Date,                   // §A8.6
  summary: null | { mode, why, count, pending, lpStage, lpStageName, at },   // written by the band step every tick
}
```

## A3. The ladder (D3)

### A3.1 Ticks and orientation

| Term | Means |
| --- | --- |
| `S` | 200, the key's `tickSpacing`, read and checked (facts §1.2) |
| `tc` | `read.tick` |
| `T0` | `floor(tc / S) × S`, rounded toward −∞ |
| `r` | `tc − T0`, from 0 to 199 |
| `up` | the tick direction in which the token's price rises (facts §1.3; R 828). It is −1 when the quote is `currency0`: HYPE is `0x0`, so every HYPE pool. It is +1 when the token is `currency0`. On an ERC-20 quote either occurs: on IMG the quote is `currency0`, and on MONTRA's own pool the token is. ELYMM reads `poolInfo.quoteIsCurrency0`. |
| `openingTick` | the price no sale can pass (`PastOpening`, docs 905): `config.seedTickUpper` when the quote is `currency0`, else `config.seedTickLower` (docs 1419) |
| `n`, `W`, `G` | `BAND_COUNT` (3), `BAND_WIDTH_SPACINGS` (1), `BAND_GAP_SPACINGS` (2) |

### A3.2 Placement

For `i = 0 … n−1`:

| `up` | Ask `i` (holds the token) | Bid `i` (holds the quote) |
| --- | --- | --- |
| −1 | `[T0 − S(G+(i+1)W), T0 − S(G+iW)]`, holds `currency1` | `[T0 + S(1+G+iW), T0 + S(1+G+(i+1)W)]`, holds `currency0` |
| +1 | `[T0 + S(1+G+iW), T0 + S(1+G+(i+1)W)]`, holds `currency0` | `[T0 − S(G+(i+1)W), T0 − S(G+iW)]`, holds `currency1` |

- **Single-sided.** A v4 position is active when `tickLower ≤ tick < tickUpper`. Every band lies wholly on one side of `tc`, so each needs exactly one currency.
- **Distances.** The near edge on the tick-up side is at `T0 + S(1+G)`, so `d_up = S(1+G) − r`. On the tick-down side it is at `T0 − S·G`, so `d_down = S·G + r`.
  - With `G = 2`: `d_up` is 401 to 600 ticks and `d_down` is 400 to 599. That is 4.1% to 6.2%.
  - The third band's far edge is 1,000 to 1,199 ticks away, or 10.5% to 12.7% (review M1).
- **Clamps.**
  - Every edge stays within ±887,200.
  - No bid goes past the opening. When `up = −1`, a bid's `tickUpper` is cut to `openingTick`. When `up = +1`, a bid's `tickLower` is raised to it.
  - A bid narrower than one spacing after the cut is dropped (`why: "past_opening"`), and its capital is not moved into the book: it stays in the trading wallet (facts §2.2; §A4.1).

### A3.3 Liquidity and amounts

For a band `[a, b]` with `sa = sqrtAtTick(a)` and `sb = sqrtAtTick(b)`, in Q96 (review M2):
- **Holding `currency0`:** `L = getLiquidityForAmount0(sa, sb, x) = mulDiv(x, mulDiv(sa, sb, Q96), sb − sa)`.
- **Holding `currency1`:** `L = getLiquidityForAmount1(sa, sb, y) = mulDiv(y, Q96, sb − sa)`.
- **The mint's maxima.** The held currency's maximum is `mintOwed` for that currency, rounded up and **not clamped**: the 2% sizing margin guarantees the funds. The other currency's maximum is **0**. A mint whose band the price has entered or passed then reverts `MaximumAmountExceeded` (facts §3.8).
- **Holdings at any price** are `holdingsAt`.

### A3.4 Sides

A side is placed only while `BAND_SIDES` allows it and the effective state allows it:
- asks need `allowSells`, and bids need `allowBuys`;
- both are read from **v1.0's** table row and Claude's `suggest`, which can only switch a side off (review M11).

v1.0 is seeded once and never rewritten (stage 2 spec §16), so a learned version never moves a band.

## A4. Capital and re-centring

### A4.1 The budget (the 40% cap)

At a placement or re-centre, with the row's valuation from step 9 (§A8.1):

**Inputs:**
- `C` is the row's total capital and `s` its token value share.
- `ρ` is the row's liquidation rate per token.

**The targets:**
- The budget is `B = C × bandsMaxPct / 100`.
- The ask target is `A* = B · s`, as tokens `A*/ρ`.
- The bid target is `D* = B · (1 − s)`, in quote.

**What the book can use:**
- **Available** is what the band book will hold once this post's burns land: idle holdings, plus the burned bands' holdings at the decision price, plus their uncollected fees. **On a HYPE quote, the band wallet's gas reserve (`BAND_GAS_RESERVE_HYPE`) and one removal's gas come off the quote first** (re-review 2, R3). Paper has no band wallet and keeps no gas reserve: paper band gas is taken from the trading quote (§A7.2), so on paper there is nothing to carve out.
- **Moves in** (review I10). A currency short of its target by more than 10% moves in `min(target − available, what the trading part holds above its gas reserve)`, and never more than the bands placed on its side need beyond what the book already holds: `max(0, ceil(mints × 100 / 98) − available)`, their mints with the 2% sizing margin. A full ladder moves the first term. A side with no placed band moves nothing in, and nor do burns that already pay a smaller ladder. On paper this is a book entry; live, a plain transfer.
- **Sizing.** Each side's amount is `min(target, available × 0.98)`, with `available` counting that move, split equally among its bands. A band worth under `BAND_MIN_QUOTE` is dropped, and its share is not moved into the book: it stays in the trading wallet. A band dropped at the opening or the range's edge (§A3.2) is the same.

**Returns (review M9).** For each currency, the book's holdings, idle plus positions at the read's price, above 1.1 × that currency's target go back to the trading part. They are taken from idle, at most all of it, once nothing holds the book (plan ruling 28). This keeps a re-centred book within the same 1.1 × bound the over-cap trigger uses. Read literally, "idle above 1.1 × target" would let a book hold positions at the target and idle at 1.1 × it besides. Returns happen only:
- after a **re-centre** lands;
- after `bands_off`, live bands switched off, or `bandsMaxPct` set to 0. These three return everything but the band wallet's gas reserve.

A **risk removal** (§A9) keeps the capital in the book.

**Pause and kill.** No capital moves under any pause or kill, with three exceptions:
- the returns that follow `bands_off` or live bands off. They go ahead under a pause, and wait for a kill to clear. In Part A they also wait while a removal ranked above `bands_off` in §A9's order is in force (the `daily_loss` or `limits_corrupt` pause, a `manipulated` or `unknown` state, a book unvalued for 600 s), and follow once it clears: more careful than going ahead;
- the band wallet's gas moves (§B6, cycle `bandgas:`), which a removal needs;
- **a return already signed before a kill, still held, and past its tracking deadline**, which is re-sent under the kill only when a removal is waiting for its nonce (§B2.3). Those bytes were decided before the kill, and re-sending them is what frees the nonce. This is the one way capital can move under a kill, and this is the rule that settles the contradiction the re-review found (re-review 2, R10).

### A4.2 What a move is

An internal move is a `band_moves` row: currency, amount, direction, and (live) its `sends` key. It moves quote or token between the row's trading part and its band part. It makes no P&L (§A8.1) and is never a trade.

### A4.3 When the ladder changes (D4)

`decideBands` runs once a tick, in order:
1. **Removal.** Any trigger in §A9 → `remove_all`, ahead of everything, even with no market read.
2. **Holds.** Any hold in §A9 → `none`.
3. **In flight.** A post in flight → `none`. A removal decided meanwhile waits in `state.bands.removeDue`.
4. **Place.** No counted bands, a fresh read, `BAND_MIN_RECENTER_SEC` (300) since both `lastPostAt` and `removedAt`, and at least one **placeable** side → `place`. A side is placeable when `planLadder`, at the sizes the post would place (each target within what the book can use, the budget's funded `askTokenRaw` and `bidQuoteRaw`), leaves at least one band on it (plan ruling 10, final review M1). With no placeable side the answer is `none` (`nothing_to_place`).
5. **Re-centre.** Counted bands, `BAND_MIN_RECENTER_SEC` since `lastPostAt`, and any of these:
   - **moved:** `|T0 − ladder.centreTick| ≥ R × S`, with `R = BAND_RECENTER_SPACINGS` (2);
   - **converted:** a band holds only the other currency;
   - **over the cap:** the book is worth more than 1.1 × `B`;
   - **sides:** a side the state turned off still has bands, or a placeable side has none. A side that cannot be placed (every bid past the opening, say, or every bid the book can fund under `BAND_MIN_QUOTE`) never triggers a re-centre, so the trigger cannot loop.

**Why `R ≤ G + 1`.** The price enters the nearest band only after `T0` has moved `G + 1` spacings toward it (review M5), so the move trigger fires first.

A re-centre burns every band and mints the whole new ladder in **one** atomic transaction. A mint that would revert takes the burns with it, and the old ladder stays (facts §3.10).

## A5. The self-cross guard and detection (D2, review C1)

### A5.1 What is promised

**What ELYMM does:**
- It never **sends** a swap that its guard says could reach one of its bands.
- It **detects** every executed swap that did reach one. It then removes the bands and holds them until the operator clears it.

**Why that is not absolute:**
- LaunchRouter's `swapExactIn` takes no price limit (docs 1500-1507).
- A live swap runs after it is signed. Through an Elysium RPC that is now seconds: it goes straight to the sequencer, which runs transactions in the order they arrive (docs3 2501, 2507, 138). Ordering is the sequencer's to set and may change (docs3 2104).
- Others' trades can land first and push the price toward a band **behind** the swap. That move improves the swap's output, so its minimum out does not stop it.
- A price limit through the Universal Router would bound where a swap ends, not where it starts.

**The residual.** A live swap crosses a band only if, between the re-check just before signing (§B8) and its execution, the price moves past the behind-margin toward the band behind. That gap is seconds, and the 30 s deadline bounds it. The margin is at least 200 ticks (2.02%), and 400 or more on a fresh ladder.
- **The research's rates are an upper bound here.** A 2.02% move within 15 s follows 16 to 48% of trades, and fills 6 to 11% of 15 s clock windows (R 729). Those are two-sided rates over windows several times longer than a direct send's.
- **Every cross is detected** (§A5.8), and `bands:check` reports the measured rate.
- **On paper,** the same holds over the 3 s paper latency.

### A5.2 Which bands count

For a swap in mode `Y`:
- every band of the `Y` row's book in `pending_mint`, `live`, `pending_burn` or `unknown`;
- every live-mode band in those statuses, whatever `Y` is (Part B), because a paper swap is quoted on the real pool.

**When a band counts.** A band counts from the moment its post is decided until its removal is confirmed. A reverted or dropped post takes its new bands out when it is resolved.

**Reading the guard.** `runtime.guardFor(swapMode)` reads the collections on **every call, never cached across step 12a** (review M12). It returns `{ known, why, bands }`. `known` is false, and every swap fails closed, when:
- the collections cannot be read;
- a counted band is `unknown`;
- the band runtime's database load has not finished;
- a band is counted and the read has no `seedLiquidity`. With no counted band there is nothing to reach (plan ruling 4).

A Part B outage never makes the guard unknown on its own (review M14): the guard needs only the database.

**The replay and the shadow:**
- The stage 2 replay passes `{ known: true, bands: [] }` (D14).
- The **shadow gets the same guard as the active row's mode, and the same fit** (§A5.6). It never sends, so the guard is harmless there (reviews I9, N11).
- The undefined-passes behaviour of stage 1's check is gone.

### A5.3 The post-trade tick

`postTradeTick` runs the replay's v4 single-range step (`quoteOut`):
- **from** `read.sqrtPriceX96`;
- **at liquidity** `read.seedLiquidity` (docs 1563);
- **with fees:**
  - the hook's part, `proposal.feePips − read.lpFee`, taken off a buy's input (a sell's hook fee comes off its output, docs 1432);
  - the LP fee `read.lpFee` (docs 1520);
- **direction:** a buy is `zeroForOne` exactly when the quote is `currency0`.

It returns `tickAtSqrt(sqrtPriceAfterX96)`.

**Why the seed's liquidity.** The seed spans from the opening to the end of the usable range, and nothing removes it (docs 203, 1419). No sale passes the opening (docs 905). So in-range liquidity is at least the seed's everywhere a swap can go.

**What that proves, and no more** (review M17). For the swap's own move from the read price at the read's fees, the estimate is never short. Where the swap starts is the job of §A5.4's behind-margin and §B8. The estimate is exact on a seed-only pool (facts §1.6), and overstates the move where outside LPs sit.

### A5.4 The rule

For each counted band `[a, b)`, with `g = BAND_GUARD_SPACINGS` (1), `h = BAND_BEHIND_GUARD_SPACINGS` (1), and `post` the post-trade tick:

| Case | Refused when |
| --- | --- |
| **Inside**: `a ≤ tc < b` | always |
| **Ahead**, the swap moves the tick up, band above (`a > tc`) | `post ≥ a − g·S` |
| **Ahead**, the swap moves the tick down, band below (`b ≤ tc`) | `post < b + g·S` |
| **Behind**, the swap moves the tick down, band above (`a > tc`) | `a − tc < h·S` |
| **Behind**, the swap moves the tick up, band below (`b ≤ tc`) | `tc − b < h·S` |

A buy moves the token's price up, toward the asks, and a sell moves it down, toward the bids. The rule is geometric, so it needs no side labels.

### A5.5 What the defaults leave room for

With `G = 2`, `g = 1`, `h = 1` and `r` from 0 to 199, just after a placement:
- **Toward the tick-up band:** `d_up − g·S − 1`, which is 200 to 399 ticks.
- **Toward the tick-down band:** `d_down − g·S`, which is 200 to 399 ticks.
- **In total:** 599 ticks, and each side always has at least 200 (2.02%).
- **Behind:** the check needs `d ≥ 200`. A fresh ladder has `d ≥ 400`, so the check only starts to bite after a drift of 200 ticks or more toward a band, near the re-centre trigger.

**In HYPE.** At the seed's liquidity on a HYPE pool, 1% is about 5.4 HYPE of buying at a $1.8M cap (LiquidV's tick, 105,004), and about 0.8 HYPE at a $42k cap (tick about 142,700). So at small caps, swaps over about 1.6 HYPE toward a fresh ladder shrink (review M21; FYI).

**Stage 1's impact limit.** Stage 1's `price_impact` limit of 100 bps is the shortfall of the *average* price (`src/market/price.js:63`). At constant liquidity that is an end move of about 200 ticks (re-review N5). So a swap that passes it can already use the whole 200-tick room. The guard does not rely on it.

**Cross-key bounds.** The config refuses settings outside these (review M5):
- `g ≤ G − 1`;
- `h ≤ G`;
- `R ≤ G + 1`.

### A5.6 The fit: shrink or skip

`fitToBands` runs between `buildProposal` and `checkProposal`, in `tick.js` and in `shadow.js` alike (re-review N11):
1. Call `bandCross`. If it is clear, keep the proposal unchanged.
2. Inside, behind, or no room ahead → `wait`, with reason `band_room`.
3. Otherwise, `bandRoom` gives the largest input that stops one tick short of the nearest guard edge `e` ahead, by the inverse of §A5.3 at the seed's liquidity:
   - `Δ1 = floor(L·(√Pe − √P)/Q96) − 1` with `currency1` in;
   - `Δ0 = floor(L·Q96·(√P − √Pe)/(√P·√Pe)) − 1` with `currency0` in.

   It is grossed up for the LP fee, and on a buy for the hook's part, then checked forward.
4. Re-quote that amount at the read's block and rebuild the proposal. Its `reason` gains `"; fit to own bands"`.
5. Under `MIN_TRADE_QUOTE` → `wait`, with reason `band_room`.
6. Every check then runs, with `band_in_range` calling `bandCross` again.

### A5.7 Slippage against the ahead margin

A start price that has moved `δ` toward a band ahead cuts the output by about `δ` bps. Past `SLIPPAGE_BPS`, the swap reverts on its minimum out. The config refuses `SLIPPAGE_BPS > BAND_GUARD_SPACINGS × 100` (review I2), and stage 1's default of 50 passes.

### A5.8 Detection

**How each swap's path is found:**
- **Live** (at step 4; Part B gives it live bands). For each new `ours` row in `swaps`:
  - start = the `sqrtPriceX96` after the pool's previous swap, by `blockNumber` and `logIndex`. Only swaps move the price (docs 906; facts §6.2), and the cursor leaves no gaps;
  - end = the row's own `sqrtPriceX96`.
- **Paper** (at step 12b):
  - start = `readPool` at the fill block, stored as `startSqrtPriceX96`;
  - end = that start moved by the fill's input through **the seed's liquidity** (`postTradeTick`'s maths), stored as `endSqrtPriceX96`.

  The seed's liquidity overstates the move, so this errs toward alerting (re-review N9).

**Timing.** Bands decided at this tick's 12a are not live yet, since they land later, so 12b's check of a paper fill cannot see them. The guard already counted them as pending (§A5.2), and `bands:check` re-checks every stored path against the final live intervals (plan ruling 17).

**What counts as a cross.** `crossedBands` compares the path with every band of the same mode that was live at the swap's time: `liveAt ≤ swap < removedAt`, by time on paper, and by `(block, logIndex)` live. A cross is any overlap with the band's range in `√P`. A path that only touches an edge is not one.

**What happens on a cross of the agent's own swap:**
- `band_self_cross` follows, with `{ mode, tradeId, txHash, startTick, endTick, bandIds }`;
- the trade gets `selfCross`;
- every band of that mode is removed (§A9);
- `state.bands.hold` is set to `{ reason: "self_cross", by: "agent" }`, so placement waits for `bands_on`;
- swaps go on, under the guard.

**Reported only, never a removal trigger:**
- the **shadow's** fills (re-review N10);
- swaps marked `ours` through `OURS_ADDRESS` (re-review N8).

### A5.9 In the checks

`band_in_range(ctx)` reads `ctx.bandCross`:

| Result | Check | Detail |
| --- | --- | --- |
| `known !== true` | fails | `"own band state unknown: <why>"` |
| `inside` | fails | `"the price is inside own band #<id>"` |
| `behind` | fails | `"own band #<id> is within <h> spacing(s) behind the price"` |
| `reaches` | fails | `"post-trade tick <t> reaches own band #<id>'s guard at <edge>"` |
| otherwise | passes | `"clear of <n> own bands"`, or `"no own bands"` |

`checkProposal` builds `bandCross` from `runtime.guardFor(mode)` and passes `tradingCapitalQuote` (§A8.2).

## A6. The tick

The order inside `tick()` (`src/agent/tick.js`). New steps are in **bold**; Part B's are marked.

0. Lock, `init()`, then **`bands.init(poolInfo)`**: the pool checks and loading band state. Part B adds its identity checks (§B9). Then `rollbackIfDue`.
1. `applyCommands`, the band commands included (§A10.4). Its `bandRemoval(reason)` hook is the runtime's `removeNow`, so an operator's removal posts at once.
2. Live work as stage 1. Part B: `recover` also runs whenever live bands are allowed, and settles band rows (§B2.3).
   - **2b.** **`bands.settle()`** (Part B: book band posts whose `sends` rows settled; a no-op in Part A).
3–8. `market()` as now:
   - `readPool` also returns `poolLpFee`, `lpFee`, `stage`, `lpLineTick`, `lpLineHeldSeconds`, `lpLineHoldSeconds`, `seedLiquidity`, `seedTickLower`, `seedTickUpper`, `liquiditySealed` and `liquidityPolicy` (docs 1509-1564);
   - `liquidity_change` leaves out `ownActiveLiquidity` at both snapshots;
   - **step 4 runs detection on new `ours` swaps** (§A5.8).
9. **`bands.valueBook()`**, then valuation:
   - paper posts due land (§A7.2);
   - compositions give `band_fill` rows (§A8.3);
   - fees accrue (§A7.4);
   - the book is valued (§A8.1);
   - the loss limits run on the total, and the trading part's probation measure runs (§A8.5).

   An unvaluable book follows §A8.6. When the band row is not the swap row (Part B), it is valued too.
10. Snapshot: `valuation` gains `bands`; the snapshot gains `ownActiveLiquidity`.
11. Funding as now. Then **`bands.housekeeping()`**: Part B's Elysium gas move for the band wallet, which also runs under pause and kill.
- **12a.** **`bands.step()`**:
  1. `lockOrStop()` (review M12);
  2. `decideBands`;
  3. any move in;
  4. at most one post. Paper: recorded to land 3 s later. Live (Part B): sent through `runStep`, waiting for its receipt.

  A removal runs even with no market read.
- **12b.** `trade()`: propose, **fit** (§A5.6), every check, execute.
  - The guard is read fresh, so `band_in_range` sees 12a's post.
  - **No swap on a tick whose 12a moved capital** (review I11).
  - **A paper fill is checked for a cross** (§A5.8).
13. Shadow, with the same guard and fit. Then `lastTickAt`.

**Why bands come before the swap.** A swap decided after the band step sees every band that exists or is on its way. The reverse case, a band placed after a swap that is still unsettled, is prevented by §A9's hold (review I1).

## A7. Paper bands (D9)

### A7.1 Posts

A paper post is a `band_posts` row with `mode: "paper"`, decided at step 12a.
- **It lands** at `decided.blockTime + BAND_PAPER_LATENCY_SEC`: 3 s, as `PAPER_LATENCY_SEC` for swaps. A direct send lands in seconds (docs3 136, 2501), and that replaces the inbox's 15 s (docs change). It lands on the first tick at or after that time.
- **One in flight.** Paper follows the one-in-flight rule.

### A7.2 Landing

- **The landing block** is the read of the first tick at or after `landsAt`. Its base fee is the read's new `baseFeePerGas` (a `readPool` field); a read without one defers the landing a tick (plan ruling 8).
- **The landing price** is the last recorded swap's `sqrtPriceX96` and tick at or before the landing time. Failing that, the decision's price (`decidedSqrtPriceX96`). Failing that, the landing read's.
- **Reverts.** If the landing tick has entered or passed any band the post mints, the whole post reverts `MaximumAmountExceeded`, and the old bands stay (facts §3.8).
- **Shortfall.** A re-centre whose burns plus idle cannot pay its mints at the landing price reverts `shortfall`, as the live post would (§B5.2). It is counted with the reverts (plan ruling 7).
- **A landed post.** Its burned bands are `removed`, and their holdings and fees go to idle. Its new bands are `live`.
- **Elysium gas,** landed or reverted, is refit to facts §3.9 (review M16): `130k + 130k per MINT + 90k per ask MINT + 90k per BURN`, at the landing read's base fee. It is added to `bands.gasWei`. When HYPE is the quote it is taken from the paper row's **trading** quote, floored at 0, as a paper swap's gas is, and never from band idle capital (plan ruling 6). That keeps the band book's currencies free of a gas term, which `bands:check` reconciles.

  | Post | Model | Measured |
  | --- | --- | --- |
  | 1 bid | 260k | 256k |
  | 3 bids | 520k | 516k |
  | 1 ask | 350k | 346k |
  | re-centre, 1 + 1 | 350k | 350–360k |
  | burn only | 220k | 176–191k: conservative |

  What a reverted mint really pays is UNVERIFIED, so the model charges the full figure.

### A7.3 Fills

Holdings depend on the price alone, so principal conversion is path-independent. At step 9, each live paper band's holdings at `read.sqrtPriceX96` are compared with its last booked ones, and the difference is one `band_fill`. The first tick a band holds only the other currency, `band_converted` follows.

### A7.4 Fees

For each swap that step 4 recorded since the last tick, in order (`prev` is the swap before it):
- **The band's part of the path.** It is the overlap of the band's range with the swap's path from `prev.sqrtPriceX96` to its own. It is measured in `√P` when `currency1` goes in, and in `1/√P` when `currency0` goes in.
- **The band's fee:** `input × part / path × lpFeePips / 1e6 × L_band / (L_swap + L_band)`.
  - `input` is the recorded gross input (facts §6.1).
  - `L_swap` is the recorded in-range `liquidity`.

  This is D9's formula.
- **Only while `LpActive`.** A fee is booked only when `lpFeePips > 0`, so no band earns before stage 4.
- **Displaced seed share.** Each fee also records the fee × `seedLiquidity / L_swap`: the seed's displaced share (facts §2.3).
- **Swaps left out.** A swap with missing fields books no fee. **Swaps marked `ours` book none either** (re-review N8): a key-less instance's `ours` are the live instance's swaps.

### A7.5 Known limits

`paper_bias` gains: "Paper bands are filled by the real pool's recorded trades but do not move it, so paper band fills and fees run high."
1. `L_swap` is the in-range liquidity at the end price, so the share is approximate where outside LPs sit.
2. Bands do not move the pool, so conversion and fees are overstated. A $1k band is 1.4 to 9 × the seed's liquidity (facts §2.6).
3. Competitors' adds, removes and just-in-time liquidity are not modelled.
4. The LP fee is approximated as input × rate.

## A8. Accounting (D10)

### A8.1 Valuation

Each `portfolio` row keeps stage 1's fields as **the trading part**: `quoteRaw` and `tokenRaw`, the trading wallet's holdings. It gains:

```
avgCost        // over the total inventory (A8.3)
bands: { quoteRaw, tokenRaw /* idle */, feesQuoteRaw, feesTokenRaw /* collected */, gasWei, revertedPosts, adjustQuote, fills, startedAt,
         marks /* per band: last booked holdings and uncollected fees */, booked /* last 50 posts booked */, feeCursor,
         displacedSeedQuoteRaw, displacedSeedTokenRaw, movedIn*/movedOut* /* per currency */, fillNet* /* per currency */ },
trading: { day, dayStartCapitalQuote, peakCapitalQuote },   // the trading part's own baselines (A8.5)
```

On paper, this row is the band book's **ledger of record** (plan ruling 5). Its `marks` hold each band's last booked holdings and fees, and band documents mirror them for display. A post already in `booked` is never booked twice after a crash, the same rule as stage 1's `bookedTradeIds`.

**One liquidation figure** (review I8):
- `totalTokens` is the trading part's tokens, plus band idle, plus band positions' tokens (`holdingsAt` at the current price, D10), plus uncollected token fees.
- `liq` is the liquidation figure for `totalTokens`: the router's `quoteExactIn`, or `seedLiquidation` on a `LIVE_BANDS_ALLOWED` deployment (§B7.1).
- `ρ = liq / totalTokens`.

**What follows from it:**
- **capital** = trading quote + band idle quote + positions' quote + uncollected quote fees + `liq`;
- **trading part** = trading quote + trading tokens × `ρ`, used for sizing;
- **band book** = capital − trading part;
- **`tokenValueShare`** = `liq / capital`;
- **unrealized** = `liq − totalTokens × avgCost`.

Moves are therefore value-neutral, and nothing is valued at mid.

### A8.2 The trading part and the swap engine

The swap engine runs on the trading part alone (review I9; re-review N1):
- `decideSignal` gets its capital and token share;
- `trade_size` and `net_buy` read `ctx.tradingCapitalQuote`, and fail closed without it;
- the replay passes its whole row's capital as `tradingCapitalQuote`;
- `daily_loss` and `drawdown` keep the **total**.

The band book is a separate sleeve, budgeted from the total (§A4.1).

### A8.3 Fills and the cost basis

A `band_fill` is one band's net conversion over one tick:

```
{ id, mode, bandId, ladderId, side: 'sell' /* token → quote */ | 'buy', tokenRaw, quoteRaw, price,
  sqrtBefore, sqrtAfter, blockNumber, blockTime, at, source: 'paper' | 'chain', oursMoved /* an ours swap moved the price this tick */ }
```

- **`applyBandFill`** changes only the cost basis and realized P&L. A buy sets `avgCost = (avgCost × totalTokensBefore + quote) / (totalTokensBefore + tokens)`. A sell adds `quote − tokens × avgCost` to realized P&L. It changes neither the trading part's balances nor its trade count. `today.bandFills` counts fills apart: it starts on the day's first band fill, and closed days in `pnl_daily` do not carry it (plan ruling 21).
- **No hook fee** (docs 906), and no gas.
- **Stage 1's `applyFill`** now weights by `totalTokensBefore` too.
- **Not trades.** Band fills are never in `trades`, so `tradeStats` and the swap integrity limits never see them. They appear in performance.

### A8.4 Fees, gas and moves

- **Quote fees** collected are realized income.
- **Token fees** join the inventory at **zero cost** when they accrue, uncollected: they count in `totalTokens` from then on, so `avgCost` is diluted at once, by the inventory before them over the inventory after them. Collecting them changes no cost basis. Their value shows through `liq`, and is realized when those tokens are sold.
- **Uncollected fees** count in capital.
- **Gas** is booked as stage 1 books it: in HYPE, and out of capital only when HYPE is the quote. Paper band gas comes from the trading quote (§A7.2).
- **Moves** are as in §A4.2.

### A8.5 Limits and learning (review I9, re-review N4)

- **Loss limits.** `daily_loss` and `drawdown` run on the total. They pause or kill as stage 1, and they remove the bands (§A9).
- **The trading part's measure.** It is the trading wallet's quote plus its tokens valued by **their own liquidation**, `liq(tradingTokens)`: the router's quote, or the seed figure on a live-bands deployment. It is not valued at `ρ`, because `ρ` moves when band fills change `totalTokens`.
- **When it is computed** (re-review 2, R1). The measure and its baselines are computed and stored **on every valuation of a row with a band book**, whether or not a probation runs; a probation only reads them.
  - With no band book the measure equals the total, and its baselines equal the row's own, so the behaviour is stage 2's.
  - When a band book first appears, the move that funds it scales the baselines (below), so the measure stays continuous.
  - **After a band book closes (Task 12 re-reviews).**
    - **During the probation that re-baselined the part.** While the part carries that probation's key, it keeps its own baselines: the close was a flow, already scaled. They are rolled on the measure, which then equals the total, and the probation's rollback is still judged on them. Band P&L from before the close never reaches the rollback.
    - **A reopen in the same probation** is not re-baselined again, so a loss is judged from the probation's start across a `bands_off` / `bands_on`.
    - **A probation that starts while the book is closed (final review I1).** The row keeps its `bands` once it has had a band book. On a row that has, the probation's first valuation re-baselines the part to its measure (then the total) and keys it, as it would with a book. That includes a row whose book the live close ended (§A2), which keeps `bands` but drops `trading`: the part is first rebuilt as the row's mirror, then keyed (final review round 2). So its rollback is judged on its own losses from its start, never on a day start or peak that band P&L from before the close moved. A key of another probation is replaced the same way.
    - **Otherwise** the part mirrors the row's own baselines: no probation, or a probation that is over (its key is dropped). A row that never had a band book keeps stage 2's rule exactly: no key, and the total judges the rollback.
  - The cost is one more liquidation figure per tick while a band book exists: a `quoteExactIn` on the router method, pure maths on the seed method.
- **Its baselines (`portfolio.trading`):**
  - **Day roll.** At the row's UTC day roll (`rollDay`), on the same valuation, `trading.day` and `dayStartCapitalQuote` become the day and the measure.
  - **Peak.** `peakCapitalQuote` is the running maximum of the measure, updated on every valuation.
  - **Resume.** When a resume re-baselines the row's day start or peak (stage 1 spec §7), the trading baselines are re-baselined to the measure on that same valuation, and that baseline's trip (below) is no longer in force. This is always possible, because the measure is computed on every valuation.
  - **Probation start.** On a probation's first valuation on a row that has had a band book (one now, or a closed one: the row has `bands`), the trading part's day start and peak are re-baselined to its measure, and its trips are cleared. The row records which probation that was (`trading.probation`), so it happens once, the book closing and reopening included. A probation is judged only on its own losses. The total's baselines are untouched, so its limits still pause and kill on every loss.
  - **Moves, funding and band gas (unitised).** Both limits are percentages of the baselines, so every flow into or out of the trading part scales both baselines by `measureAfter / measureBefore`, valued at the same price: every internal move, every funding receipt, and paper band gas taken from the trading quote. The part's return since each baseline is then exactly what it was, so a flow neither trips a limit nor hides a loss. An additive shift would keep the absolute gap but change the percentage. Paper band gas is scaled out on the next valuation, which knows the measure, or together with the next move or funding receipt if that comes first, in one exact step. It uses the quote actually taken, after the floor. An unset (0) baseline stays 0. A `measureBefore` that is finite and not above 0 leaves both unset, and the next valuation starts them at the measure. A flow without two finite measures is refused (an error), never read as unset. The total's own baselines are unchanged: they keep stage 1's rules, and `bookFunding` still shifts them (`src/funding/claim.js:236-237`).
- **The rollback rule.** During probation, `strategy.rollbackDue` is set when the trading part's measure, against its maintained baselines, newly crosses the daily-loss or drawdown limit on the row the swaps trade on. A trip on the total pauses or kills, but never sets `rollbackDue` by itself.
  - **Trips are edges (Task 12 review).** A trading-part trip is kept in force on the row (`trading.tripped`, per kind), as the total's pause and kill are kept in the state. A daily-loss trip ends at the day roll, and a drawdown trip ends when its peak is re-baselined (a resume, a probation start, or a baseline restarted from unset). Only a trip of a kind not already in force makes the rollback due.
  - **Why.** A standing breach would otherwise roll back a probation that started after it, on its first tick, for the previous version's loss. A lasting drawdown would roll back every later probation. A rollback that was refused and dropped would be set again on every tick.
  - **Crash order.** The state, with `rollbackDue`, is written before the trip is kept on the row. A crash between the two makes the trip new again on the next valuation; it is never lost.
  - **Failures.** If the row's trips in force cannot be read, none counts as in force that tick: the total's effects always go in. A trip that cannot be written is logged and found new again next time. Each new kind is written on its own (`trading.tripped.<kind>`), so an older copy of the row, or a failed read, never overwrites what is stored or a trip of the other kind. Clearing a trip (the day roll, a re-baseline) removes only its own kind.
  - **Known limit.** A drawdown trip stays in force after the measure makes a new peak, until its peak is re-baselined. So a second drawdown within one probation, from a later and higher peak, does not make the rollback due again. The first one already made it due.
- **How far band P&L can leak: none.** The measure holds only the trading wallet's holdings, at their own liquidation. Band fills, fees and the band book's value never enter it, and moves, funding and paper band gas are neutralised. The only thing it shares with the bands is the pool's price, which moves it with or without bands. A probation that starts while the book is closed is no exception: its first valuation re-baselines and keys the part (above), so the total's day start or peak, which can still hold band P&L from before the close, never judges its rollback.
- **Trials.** `markSeries` rebuilds the row from its trading part and its trades. Band fills and holdings are out of it, and moves are in every point alike. The shadow is seeded from the trading part, sized on its own capital, and given the same guard and fit. So trials compare swaps on a trading part under the same constraint.
- **Known limit.** The active trading part gains and loses inventory through moves; the shadow's does not.

### A8.6 A book that cannot be valued (review I7, re-review N7)

What a failed read means depends on what failed (re-review 2, R2):
- **Principal is always computed.** A position's holdings come from its stored liquidity and the pool price (`holdingsAt`), never from a read of the position. While the pool read works, no position's principal is unknown.
- **Uncollected fees that cannot be read** (Part B: StateView) keep their last good figure. After 600 s they count at 0.
  - Zeroing them, and restoring them when reads return, is a valuation change, not P&L: the row's day start and peak shift by the same amount, as a funding receipt shifts them (`bookFunding`). A move shifts neither of the row's baselines (it changes no capital, §A8.1); it only scales the trading part's (§A8.5). Zeroing fees leaves the trading part's baselines alone, since its measure holds no band value.
  - So a StateView outage alone never trips a limit, and never makes the book unvaluable.
- **What makes the book unvaluable:** an `unknown` band (an unproven position), the band collections unreadable, or (Part B) the band wallet's idle balances unreadable.
- **The pool read itself failing** is stage 1's case. The row is unvalued (`marketStep.js:203-208`), and no 600 s rule applies, since nothing can be valued without a price.
- **The tokens' liquidation quote failing** (selling every token the row holds can pass the opening as the bids convert) is stage 1's failed-quote path: `market()` returns `null`, with no snapshot. With a band book it also starts the book's unvalued episode (`bands.bookUnvalued`, final review M6): `state.bands.unvaluedSince`, the 60 s alert and the removal at 600 s below, so the book is never left in that state without bound. The removal is decided at 600 s with no read, but it lands only once a valuation goes through: a paper post lands in step 9, which saves the row only past the quote, so while the quote keeps failing the post stays pending (its bands `pending_burn`, still counted by the guard) and no figure is booked. The first valuation that goes through lands it and ends the episode. Part B's seed liquidation replaces the quote there.

When the book is unvaluable:

**For the first 600 s:**
- the row skips its valuation and loss limits, like stage 1's failed quote. Unlike that path, the tick's snapshot is still written for market data, with `valuation: null`. `market()` returns its read with `val: null` and `bandsUnvalued: true`, so the band step can still remove (plan ruling 16). Stage 1's own failed-quote path, which returns `null` and writes no snapshot, is unchanged;
- trading on that row and placements fail closed, and removals still go;
- `state.bands.unvaluedSince` is set;
- after 60 s, a `status` event (`band_book_unvalued`) and an error log follow.

**At 600 s:**
- every band of the row is removed (§A9). A removal burns every id it can prove.
- **From then on, the row values again.** Only what cannot be read counts at **0**: uncollected fees that cannot be read (with the shift above), idle balances that cannot be read, and the positions of a band collection that cannot be read.
  - **A position's principal is computed** from its recorded liquidity and the pool price.
  - **On paper that includes an `unknown` band's principal** (plan ruling 2). Its capital sits in the paper ledger's `marks`, never in idle, so nothing is counted twice. Its fees count 0.
  - **Live (Part B), an `unknown` band counts at 0.** Its funds may already be back in the band wallet's idle balance, which is read from the chain, so counting its recorded liquidity too could count them twice (§B7.2). This is the careful lower bound, taken with no baseline shift, since a real loss may hide there. The loss limits run again, and if they trip they stop the agent, which is the safe outcome.
- the alert repeats every 10 min, and placements stay held until the book values normally.

So the limits are never off for more than 600 s, unless the pool itself cannot be read, or the row's tokens cannot be quoted (stage 1's failed-quote path above). Either stops all trading on the row anyway (stage 1). With a book, the failed quote still decides the removal at 600 s, which lands once a valuation goes through.

## A9. Removal and holds (D5)

| Trigger | Removes | Capital | Placement resumes |
| --- | --- | --- | --- |
| Effective state `manipulated` or `unknown` | all | kept | once neither, 300 s after the removal landed |
| Kill (operator, drawdown, fee recipient) | all | kept | after `resume` with the confirm |
| `daily_loss` pause | all | kept | when it ends, or on resume |
| `limits_corrupt` pause | all | kept | when every limit is valid |
| A self-cross (§A5.8) | all of that mode | kept; `hold` set | `bands_on` |
| The book unvalued for 600 s (§A8.6) | all of that row | kept | when it values normally |
| `bands_off` | all | returned (waits under a kill) | `bands_on` |
| `bands_remove_all` | all | kept; `hold` set | `bands_on` |
| `bandsMaxPct` set to 0 | all | returned | when raised |
| `pause` with `removeBands: true` | all; `removeDue` set (review M19) | kept | on resume |
| Swaps go live while bands are on paper | the paper book | into the paper row | — |
| Part B: live bands switched off | live bands | returned | §B4 |

**Holds** keep the bands but stop placements and re-centres:
- an operator pause without `removeBands`;
- Claude's `pause_minutes`;
- `barred`;
- a due strategy rollback;
- no fresh read;
- a post in flight;
- an unvaluable book;
- a **live trade pending, or a trading-wallet `sends` row `signed` or `sent`** (review I1);
- Part B's `starting`;
- the band wallet short of gas for a removal (§B6).

**Removals:**
- A removal is the one band action allowed under a kill and every pause.
- One that cannot go now stays in `removeDue` and is retried every tick. `band_post_failed` follows (`removal_blocked`, `retrying: true`), and again every 5 min.
- Stale data is not a trigger.
- **A market that reads `unknown` removes every paper band** (the first row of the table). Since the cleanup's M5/N3 the market reads `unknown` on a cold start (about 3 minutes), after a restart gap, and on a stale depth probe. That is deliberate and fails safe: expect the bands to be removed, and placed again 300 s after the removal landed, whenever the agent restarts or its depth probe goes stale.

## A10. API and events (Part A)

`docs/API.md` documents all of it with example JSON. Amounts are decimal strings plus `*Raw`, and times are ISO, except `blockTime`.

### A10.1 `GET /api/bands`

A paper example, on a HYPE pool at tick 105,004:

```json
{
  "mode": "paper",
  "why": null,
  "switches": {"bands": true},
  "settings": {"count": 3, "sides": "both", "widthSpacings": 1, "gapSpacings": 2, "guardSpacings": 1,
               "behindGuardSpacings": 1, "recentreSpacings": 2, "minRecentreSec": 300, "paperLatencySec": 3,
               "maxPct": 40, "maxPctCeiling": 60},
  "pool": {"tick": 105004, "tickSpacing": 200, "lpStage": 4, "lpStageName": "LpActive", "lpFeeOn": true,
           "lpFeePips": 3000, "lpLineTick": 120200, "lpLineHeldSeconds": 600, "lpLineHoldSeconds": 600, "openingTick": 169800},
  "ladder": {"id": 12, "centreTick": 105000, "decidedAt": "2026-12-02T16:00:05.000Z", "landedAt": "2026-12-02T16:00:08.000Z",
             "nextRecentreAfter": "2026-12-02T16:05:05.000Z"},
  "bands": [
    {"id": 71, "side": "ask", "index": 0, "tickLower": 104400, "tickUpper": 104600,
     "priceLower": "0.00002868", "priceUpper": "0.00002926", "status": "live", "tokenId": null,
     "liquidity": "130290000000000000000000",
     "holdings": {"quote": "0", "quoteRaw": "0", "token": "242072.0", "tokenRaw": "242072000000000000000000"},
     "uncollectedFees": {"quote": "0.0021", "quoteRaw": "2100000000000000", "token": "61.5", "tokenRaw": "61500000000000000000"},
     "valueQuote": 6.468, "convertedPct": 0, "placedAt": "2026-12-02T16:00:08.000Z"},
    {"id": 74, "side": "bid", "index": 0, "tickLower": 105600, "tickUpper": 105800,
     "priceLower": "0.00002543", "priceUpper": "0.00002595", "status": "live", "tokenId": null,
     "liquidity": "131530000000000000000000",
     "holdings": {"quote": "6.6666", "quoteRaw": "6666600000000000000", "token": "0", "tokenRaw": "0"},
     "uncollectedFees": {"quote": "0", "quoteRaw": "0", "token": "0", "tokenRaw": "0"},
     "valueQuote": 6.6666, "convertedPct": 0, "placedAt": "2026-12-02T16:00:08.000Z"}
  ],
  "book": {"valueQuote": 39.85, "capitalQuote": 100.4, "sharePct": 39.69, "capPct": 40,
           "idle": {"quote": "0.0130", "quoteRaw": "13000000000000000", "token": "0", "tokenRaw": "0"},
           "fees": {"collectedQuote": "0.41", "collectedToken": "9020.0", "uncollectedValueQuote": 0.0037}},
  "pending": [],
  "removeDue": null,
  "hold": null,
  "unvaluedSince": null
}
```

- **`status`** is `pending_mint`, `live`, `pending_burn`, `unknown`, `removed` or `failed`. Only counted and open bands are listed.
- **`pool.lpStage`** is `config.stage`, 0 to 4 (docs 1480-1486). `lpFeeOn` is `poolLpFee > 0`.
- **`valueQuote`** values tokens at `ρ`.
- **How it is built.** The server builds this view from the database: the band documents, the posts, the paper row, and the latest snapshot. The snapshot carries `lp` (stage, LP fee and line) and `valuation.bands.capPct` (plan rulings 13, 31).
- **Part B adds** `switches.bandsLive`, `switches.liveAllowed`, `tokenId`, `bandWallet` and `gas` (§B10).

### A10.2 Other routes

- **`GET /api/bands/posts?mode=&limit=&before=`**: `band_posts`, newest first: purpose, status, revert, gas, bands in and out, times, and (live) the transaction hash and nonce. It never returns raw bytes.
- **`GET /api/status`** gains `bands: { mode, why, count, pending, lpStage, lpStageName, removeDue, hold, unvaluedSince }`, read from `state.bands.summary` and `state.bands`. `paper_bias` gains the band sentence.
- **`GET /api/pnl?mode=`** gains `tradingCapitalQuote`, `bands { valueQuote, sharePct, capPct, idle, fees, gasHype, adjustQuote, fills }` and `valuationMethod`.
- **`GET /api/performance?mode=`** gains:

  ```json
  "bands": {"fills": 31, "volumeQuote": 412.5, "buys": 14, "sells": 17,
            "fees": {"quote": "0.84", "token": "21000.5", "valueQuote": 1.42, "displacedSeedQuote": "0.31", "displacedSeedToken": "7800.0"},
            "posts": {"landed": 18, "reverted": 2, "dropped": 0}, "revertReasons": {"MaximumAmountExceeded": 2},
            "recentres": 12, "removals": 3, "selfCrosses": 0, "swapsShrunk": 9, "swapsSkipped": 4,
            "gasHype": "0.0041", "adjustQuote": 0}
  ```
- **`GET /api/limits`** gains `bandsMaxPct` (`ceilingEnv: "BANDS_MAX_PCT_CEILING"`), described as "the band book is placed at most at this % of capital, and resized once price carries it past 1.1 × that".
- **The risk-check reference** redefines `band_in_range` (§A5.4).
- **Decisions** may show `wait` with reason `band_room`, and a reason ending `"; fit to own bands"`.

### A10.3 Events

| Event | When | `data` |
| --- | --- | --- |
| `band_placed` | a place or re-centre lands | `{ mode, postId, purpose, ladderId, bands }` |
| `band_removed` | a burn lands, or a book is closed | `{ mode, postId, reason, bands }` |
| `band_converted` | a band first holds only the other currency | `{ mode, band }` |
| `band_post_failed` | a post failed, or a removal is blocked; also D5's operator alert | `{ mode, postId, purpose, reason, revert, retrying }` |
| `band_self_cross` | an executed swap crossed an ELYMM band | `{ mode, tradeId, txHash, startTick, endTick, bandIds }` |

**`band_post_failed` reasons** (review M8):
- paper and live: `reverted`, `removal_blocked`;
- Part B only: `dropped`, `refused`, `receipt_unresolved`, `repeated_drops`, `no_gas`.

Part B adds `band_gas_low` (§B10).

### A10.4 Operator routes

| Route | Body | Stored command and effect |
| --- | --- | --- |
| `POST /api/operator/bands` | `{ "on": true }` | `bands_on`: sets `switches.bands` to true and clears `hold` |
| | `{ "on": false, "reason": "…" }`, `reason` required (1–200 characters) | `bands_off`: sets it to false, removes all bands and returns the capital |
| `POST /api/operator/bands/remove-all` | `{ "reason": "…" }`, required | `bands_remove_all`: removes all, keeps the capital, sets `hold` |
| `PUT /api/operator/limits` | `{ "bandsMaxPct": 25 }` | `limits`; 422 `above_ceiling` past `BANDS_MAX_PCT_CEILING` |
| `POST /api/operator/pause` | `{ "reason": "…", "removeBands": true }`, new and optional | `pause`; with `removeBands`, also sets `removeDue` |

- **Results:**
  - `bands_off` and `bands_remove_all`: `{ "removal": "posted" | "due" | "nothing_to_remove" }`. `applyCommands` calls the tick's `bandRemoval(reason)` hook, the runtime's `removeNow`. It posts the removal at once when nothing is in flight (`posted`), leaves it in `removeDue` otherwise (`due`), and answers `nothing_to_remove` when nothing is counted. Without the hook the answer is `due` (plan ruling 12);
  - `bands_on`: `{ "cleared": [...] }`.
- **Under a kill.** Commands still apply under a kill.
- **Part B** adds `POST /api/operator/live {"bands": true|false}`.

## A11. Data (MongoDB)

| Collection | Holds | Kept |
| --- | --- | --- |
| `bands` | one per band, paper and live | forever |
| `band_posts` | one per band transaction: purpose, bands in and out, deadline, status; live rows point at their `sends` row | forever |
| `band_fills` | net conversions per band per tick | forever |
| `band_moves` | internal moves (live: with their `sends` key) | forever |
| `portfolio` | gains `bands` and `trading`; `avgCost` over the total; `today.bandFills`, not carried into `pnl_daily` | as stage 1 |
| `trades` | paper fills gain `startSqrtPriceX96`, `endSqrtPriceX96` and `selfCross` | as stage 1 |
| `snapshots` | `valuation.bands` (with `capPct`), `ownActiveLiquidity`, `lp` (stage, LP fee, line; plan ruling 31) | TTL 7 d |
| `state` | `switches.bands`, `limits.bandsMaxPct`, `bands` | as stage 1 |
| `counters` | `band`, `band_post`, `band_fill`, `band_ladder`, `band_move` | n/a |

**A band document:**

```
{ id, mode, ladderId, side: 'ask' | 'bid', index, tickLower, tickUpper, liquidity /* string */, holds: 'currency0' | 'currency1', amountRaw, amount0Max, amount1Max,
  status: 'pending_mint' | 'live' | 'pending_burn' | 'unknown' | 'removed' | 'failed',
  tokenId, mintPostId, burnPostId, decidedAt, liveAt, liveAtPos, removedAt, removedAtPos, convertedAt,
  last: { sqrtPriceX96, quoteRaw, tokenRaw }, feesQuoteRaw, feesTokenRaw, returned, reason }
```

- **`tokenId`** is a decimal string (live) or null (paper).
- **`returned`** is falsy (`false` or `null`) until the band is removed. Then it is `{ quoteRaw, tokenRaw, feesQuoteRaw, feesTokenRaw }`, what its burn returned to idle, kept for the record and for `bands:check`.
- **`side`** says what the band holds in the pool's terms: an ask holds the token, a bid the quote. `holds` names the currency (plan ruling 20).

**A band post:**

```
{ id, mode, purpose: 'place' | 'recentre' | 'remove' | 'erc20_approve' | 'permit2_approve' | 'return',
  ladderId, bandsIn, bandsOut, decidedAt, deadline, landsAt /* paper */, sendKey /* live: { cycleId: 'band:<id>', leg: 'band', step: purpose } */,
  status: 'pending' | 'landed' | 'reverted' | 'dropped' | 'refused' | 'unresolved', txHash, nonce, gasWei, revert, resolvedAt, error,
  reason, decidedSec, decidedSqrtPriceX96, budget, prevLadder }
```

The trailing fields are the plan's (Task 9). Paper reverts are `MaximumAmountExceeded` or `shortfall`.

**Indexes:**
- `bands`: `{id:-1}` (unique), `{mode:1, status:1}`, `{mode:1, liveAt:1}`, and `{tokenId:1}` (unique, partial on `mode: 'live'` with `tokenId` of type string);
- `band_posts`: `{id:-1}` (unique), `{mode:1, status:1}`;
- `band_fills`: `{mode:1, blockTime:-1}`, `{bandId:1}`;
- `band_moves`: `{id:-1}` (unique), `{status:1}`.

## A12. Config (Part A)

| Key | Default | Bounds |
| --- | --- | --- |
| `BANDS_MAX_PCT` | 40 | 0–100; seeds `bandsMaxPct`; at most the ceiling |
| `BANDS_MAX_PCT_CEILING` | 60 | 0–100 |
| `BAND_COUNT` | 3 | whole, 1–3 (owner) |
| `BAND_SIDES` | `both` | `both`, `asks` or `bids` |
| `BAND_WIDTH_SPACINGS` | 1 | whole, 1–10 |
| `BAND_GAP_SPACINGS` | 2 | whole, 2–10 |
| `BAND_GUARD_SPACINGS` | 1 | whole, 1 to `GAP − 1` |
| `BAND_BEHIND_GUARD_SPACINGS` | 1 | whole, 1 to `GAP` |
| `BAND_RECENTER_SPACINGS` | 2 | whole, 1 to `GAP + 1` |
| `BAND_MIN_RECENTER_SEC` | 300 | whole, 60–86,400 |
| `BAND_MIN_QUOTE` | `MIN_TRADE_QUOTE` | decimal above 0 |
| `BAND_PAPER_LATENCY_SEC` | 3 | 0–300 |
| `OURS_ADDRESS` | blank | an address, read only when there is no trading key; ingest marks its swaps `ours` (re-review N8) |

Cross-check: `SLIPPAGE_BPS ≤ BAND_GUARD_SPACINGS × 100`. Every key is parsed strictly, and listed in `.env.example` and the README.

## A13. Testing and the paper acceptance check

Everything runs on stage 1's fakes, with no network.

**Pure, unit-tested:**
- **`v4math`:** against v4's TickMath vectors and `LiquidityAmounts`.
- **Ladder:**
  - both orientations;
  - `r = 0` and `r = 199`, and negative ticks;
  - single-sidedness;
  - the opening clamp;
  - the span;
  - sides from v1.0's table, untouched by a learned version;
  - the budget, the move-in minimum, the margin and the dust drop;
  - the triggers and the interval;
  - the cross-key bounds.
- **Guard:**
  - each row of §A5.4, in both orientations, exactly at the edges;
  - §A5.5's room;
  - pending and `pending_burn` bands counted;
  - unknown state failing closed;
  - the fit and its forward check;
  - the slippage cross-check;
  - a seed-only fake pool, where the estimate is exact, and one with outside liquidity, where it is never short.
- **Detection:**
  - touching an edge is not a cross, and overlapping one is;
  - live intervals, by time and by `(block, logIndex)`;
  - the paper end moved through the seed's liquidity;
  - shadow fills and `OURS_ADDRESS` swaps reported, never acted on.
- **Book:**
  - holdings and path-independent fills;
  - the fee share against a hand-worked swap, zero before `LpActive`, and none from `ours` swaps;
  - `ρ`, and moves that change no capital;
  - `applyBandFill` and `applyFill` on the total, with the trading part's balances untouched.
- **Accounting:**
  - the trading measure at its own liquidation, unchanged by a band fill;
  - its day roll, peak and resume re-baseline;
  - moves and funding neutral to it;
  - a probation rollback on the trading measure, never on a band-only loss;
  - **a probation that starts while 40% of capital is in bands does not roll back, and a real trading-part drawdown during probation still does** (re-review 2, R1);
  - the measure and its baselines updated on every valuation, with no probation running;
  - a total trip that pauses without a rollback.

**With fakes:**
- **A whole paper tick:**
  - place; fills and conversion; fees from `LpActive` on;
  - re-centre; every removal trigger and hold;
  - a swap shrunk by the post just decided, and the shadow shrunk alike;
  - no swap after a move;
  - a placement held behind a pending live trade;
  - an unvaluable book: no loss check at first, then the alert, then the removal, then a valuation with the unknown band at 0 that trips the limits;
  - unreadable fees alone: the last figure kept, then 0 with an equal baseline shift, never a limit trip, and principal never zeroed (re-review 2, R2);
  - a paper cross: the event, the removal and the hold;
  - the book reconciling.
- **Stage 2 untouched:**
  - the replay passes `tradingCapitalQuote` and trades as before (re-review N1);
  - the same-code test passes with bands off;
  - `markSeries` is unchanged.
- **API:** every route, field and event, with the `docs/API.md` examples checked against the serializers.

**The paper acceptance check.** `npm run bands:check` is read-only over MongoDB. It reports:
1. **Executed paths, not estimates.** Every paper fill's stored path and every live `ours` swap's path, checked against each band's live interval. There must be zero unhandled crosses. Swaps marked `ours` by `OURS_ADDRESS` are reported apart.
2. **The cap.** The book was placed at most at the cap, and never stayed above 1.1 × it for longer than one re-centre interval.
3. **The book reconciles.**
4. **Removals.** Every removal trigger was followed by a removal or the alert path.
5. **The report:**
   - posts by outcome, and the mint revert share;
   - fills and fees, with the pool's LP stage alongside (fees are booked only at stage 4);
   - re-centres an hour;
   - swaps shrunk, skipped and blocked;
   - fills that coincided with `ours` swaps (`oursMoved`).

It must pass over at least 72 h of paper swaps with paper bands, with at least one placement, one re-centre, one full conversion and one removal. Those hours count only while the agent runs: the time a paper band is live is intersected with the time between heartbeats (valued snapshots, paper decisions) at most max(10 min, 2 × `TICK_MS`) apart, so a stopped agent adds nothing (final review). The cap's 72 h count the same way, between valued snapshots.

# Part B: live bands

## B1. The band wallet

| Wallet | Key | Does |
| --- | --- | --- |
| Trading | `TRADING_KEYSTORE` | swaps; funds the band wallet's capital and gas by plain transfers |
| Fee | `FEE_KEYSTORE` | as stage 1 |
| **Band** | `BAND_KEYSTORE` or `BAND_PRIVATE_KEY` (with `KEYSTORE_PASSPHRASE`) | owns every band NFT; holds band idle capital and its Elysium gas reserve; never swaps |

**Keys.** The band key and the trading key are read when `LIVE_BANDS_ALLOWED=true`.

**Startup refuses to run when:**
- the band wallet equals the trading or fee wallet;
- `LIVE_BANDS_ALLOWED=true` and there is no band key;
- **`LIVE_BANDS_ALLOWED` is not true while live bands are recorded** (review I3). The message names the way out: set it, send `bands/remove-all`, wait for `band_removed`, then turn it off;
- the band wallet has code on Elysium. An EIP-7702 delegation is allowed.

## B2. Sending

### B2.1 The route interface

```
route.send({ key, kind, cap, build })  → { hash, receipt, dryRun, resumed }   runStep's contract
route.settle(row, { mayResend })       → { hash, receipt } | { dropped: true } | null   called only by recover
```

**The one implementation now is `createDirectRoute({ ctx })`.**
- `send` is stage 1's `runStep` on the band wallet's send context.
- `settle` is stage 1's `settleSend` when re-sending is allowed, else `observeSend`.
- The context sends with `eth_sendRawTransaction` through `BAND_SEND_RPC_URL`: the Montra RPC by default, or Elysium's own public RPC. Either hands it straight to the sequencer (docs3 2497, 2507, 2533).

**A later inbox route** would implement the same two calls. That is out of scope (docs3 2533). The band runtime knows only this interface.

### B2.2 Send answers, from the new docs (shared with stage 1)

`explainRefusal` (`src/montra/errors.js`) is updated to the new Montra RPC. Stage 1's swaps need the same change, since its old codes (`barred`, `not-posted`, `nonce-blocked` and the lanes) are gone from the docs. If that lands separately as a stage 1 transport fix, Part B uses it.

| What comes back | Class | The sender |
| --- | --- | --- |
| a hash | **sent** | waits for the receipt |
| HTTP 429, `-32005`, `data.montra: "limit"`, `retryAfter` (docs3 2523) | not sent | waits `retryAfter`, then sends the same bytes |
| the RPC's "nothing was sent" answer, including the **30 s refusal** after five "may have" answers in a row (docs3 2509) | not sent | waits (30 s for the refusal), then sends the same bytes |
| the sequencer's "already known" | sent | waits for the receipt |
| the sequencer's nonce too low or too high | not sent | uses the account's count (stage 1's `use-next`), and only when no earlier bytes of this row may have been sent |
| the sequencer's fee cap under the base fee | not sent | raises the fee (`raise-fee`), under the same rule |
| insufficient funds | not sent | if the shortfall is gas alone (the post's value and one removal's gas are covered), a gas move (§B6), then the same bytes again. Otherwise it is a **sizing failure**: the post is refused, with no gas move, and decided again from the balances read next tick (re-review 2, R7). |
| the RPC's "may have been sent" answer, a timeout, a cut connection, HTTP 5xx, or **anything not recognised** | **may have been sent** | never signs different bytes. It reads the receipt, then the nonce (stage 1's two-phase drop rule), before sending the same bytes again (docs3 2509: "read its receipt, or your nonce, before you send again") |

The docs give the "nothing sent" and "may have been sent" answers in words, not codes. Until the first live sends show their shapes, anything not plainly recognised is treated as **may have been sent**. That is the fail-safe default, and the rollout records the shapes (§B11).

### B2.3 The ledger, recovery and one in flight

- **One sender for the band wallet.** Every band-wallet transaction is a `runStep` with cycle `band:<postId>`, leg `band`, step = the purpose, on the band wallet's own send context. That includes PositionManager posts, approvals and returns. The `band_posts` row points at its `sends` row.
- **One in flight.** One context means one sender queue and one nonce tracker (review M4). One band-wallet transaction is unresolved at a time: the runtime posts nothing while a band row is `signed` or `sent`.
- **Waiting.** A post normally lands in seconds, and `runStep` waits for its receipt inside step 12a.
- **Booking (`bands.settle`, step 2b).** It only books; it never sends or settles a send. A post whose `sends` row has settled is booked. A landed post's receipt is booked: tokenIds and burns (§B5.3). A reverted one is decoded, its new bands become `failed`, its old ones go back to `live`, and its gas is booked. A dropped row (stage 1's two-phase rule) is handled the same way, with `band_post_failed`. Three drops in a row set `hold` (`repeated_drops`).
- **Recovery (review I5; re-review 2, R6).** `recover` runs whenever swaps are live, funding is live, or `LIVE_BANDS_ALLOWED`. **It is the only settler of band rows:** at start and at step 2 it calls `route.settle` on every held band row.
  - **The rule.** A held band row is re-broadcast, as identical bytes and only after stage 1's receipt and nonce checks (`settleHeld`), when:
    - live bands are on and the agent is not killed; or
    - it is a removal; or
    - its deadline has passed **and** the agent is not killed or a removal is waiting for its nonce. A row with no on-chain deadline (an approval or a return) uses its decision time + `BAND_DEADLINE_SEC`.
  - **Otherwise** it is only observed.
  - **Why re-sending past the deadline is safe.** Identical bytes past their deadline can only revert (`DeadlinePassed`), or, for an approval or a return, do what was decided before any kill. Re-sending them is what frees the nonce for a removal. Under a kill, that is the one exception in §A4.1 (re-review 2, R10).
  - **Never different bytes.** A row that may have landed never gets different bytes (stage 1's sender).
  - **Trading-wallet rows.** `bandmove:` rows (capital) re-send while live bands are on and the agent is not killed. `bandgas:` rows (the band wallet's gas, §B6) re-send whenever `LIVE_BANDS_ALLOWED`, killed or not (re-review 2, R4).
  - **The swap gate.** Swaps wait only on the trading and fee wallets' rows.
- **Nonces** (re-review 2, R6). The band context's tracker seeds from `eth_getTransactionCount(band, "pending")` on first use, as stage 1's does (`src/send/nonces.js`), and follows stage 1's corrections. After `recover` confirms a band row dropped, it calls `nonces.forget(band)`, so the next send re-seeds the same way. A restart starts unseeded.

## B3. Contexts and the allowlist

### B3.1 Contexts (review I6)

In `agent.js`:
- **Trading and fee contexts** are live when any of `LIVE_SWAPS_ALLOWED`, live funding or `LIVE_BANDS_ALLOWED` is set.
- **The band context** is live only with `LIVE_BANDS_ALLOWED`. It sends through `BAND_SEND_RPC_URL`, with `guardSends({ dryRun: !LIVE_BANDS_ALLOWED })` and a `deferredAllowlist()`.
- **The swap fence.** The trading context sends through `MONTRA_RPC_URL`, as stage 1. The trading wallet's swap rows exist only with `LIVE_SWAPS_ALLOWED`, which keeps stage 1's second fence.

### B3.2 The allowlist (D12)

`buildAllowlist` gains `bandAddress`, `positionManager`, `liveSwapsAllowed`, `liveBandsAllowed` and `now`. Every rule needs exact canonical encoding at every level. The sender signs the frozen copy that was checked.

**Band wallet:**
- **`PositionManager.modifyLiquidities(unlockData, deadline)`.** The actions must be one of three shapes: place `02{1,6} 0d (14)?`, re-centre `02{0,6} 03{1,6} 12 12 (14)?`, or remove `03{1,6} 11`.
  - **Every `MINT`:** this pool's key; ticks that are multiples of 200 within ±887,200, with `tickLower < tickUpper`; `owner` = band wallet; empty `hookData`; exactly one of `amount0Max` and `amount1Max` zero.
  - **Every `BURN`:** empty `hookData`.
  - **Pair actions:** `SETTLE_PAIR`, `TAKE_PAIR` and `CLOSE_CURRENCY` name `currency0` then `currency1`. `TAKE_PAIR`'s recipient and `SWEEP`'s `to` are the band wallet. `SWEEP`'s currency is `0x0`.
  - **Value:** 0 unless a currency is native. Then it is at most the mints' native maxima, with `SWEEP` whenever `value > 0`.
  - **Deadline:** `deadline ≤ now + BAND_REMOVE_DEADLINE_SEC`.
- **`token.approve(Permit2, 2^256 − 1)`,** and the same for the ERC-20 quote.
- **`Permit2.approve(currency, PositionManager, amount, expiration)`,** with `amount < 2^160 − 1` and `expiration ≤ now + BAND_PERMIT2_TTL_DAYS + 1 day` (review M15).
- **To the trading wallet:** `token.transfer(tradingWallet, x)`, the ERC-20 quote's `transfer(tradingWallet, x)`, and plain HYPE.

**Trading wallet (changes):**
- `swapExactIn` and `approve(LaunchRouter)` **only with `LIVE_SWAPS_ALLOWED`**.
- **With `LIVE_BANDS_ALLOWED`:** token, ERC-20 quote and plain HYPE transfers to the band wallet.
- The gas route with live swaps or live bands.

**Never allowed:**
- any other PositionManager selector or action byte, `*_FROM_DELTAS` included;
- any owner, recipient or sweep target other than the band wallet;
- a `Permit2.approve` for another spender;
- ArbSys, the inbox or the Outbox;
- a transfer from the band wallet to anyone but the trading wallet.

Each forbidden case has a test.

## B4. The live switch

| Switch | Environment | Runtime | Default |
| --- | --- | --- | --- |
| Live bands | `LIVE_BANDS_ALLOWED=true` | `switches.bandsLive` (`POST /api/operator/live {"bands": true}`) | off, off |

- **The environment caps the switch.** `{"bands": true}` answers `409 not_allowed_by_env` without the environment key. The switch is independent of live swaps.
- **Going live:**
  - the paper book is closed (§A2);
  - the mode is **`starting`** until the Permit2 setup its sides need has landed (§B5.4) and the band wallet holds its gas reserve (§B6);
  - then it places.
- **Leaving live.** Either key off, or swaps live with the band key off, removes every live band (allowed whatever else is off). The capital is returned once the removal lands, and paper bands follow if swaps are on paper.
- **The first live band send** needs the owner's explicit go-ahead, outside the software (D11).

## B5. PositionManager encoding and Permit2 (D4, D8)

**The call** is `modifyLiquidities(bytes unlockData, uint256 deadline)` (`0xdd46508f`), on PositionManager `0x1d1C51b9d07fD27d36412A2b66CC23D19Eb3E518` (facts §3). `hookData` is always empty (docs 910).

### B5.1 Actions

| Action | Byte | Param |
| --- | --- | --- |
| `MINT_POSITION` | `0x02` | `(key, tickLower, tickUpper, liquidity, amount0Max, amount1Max, bandWallet, 0x)` |
| `BURN_POSITION` | `0x03` | `(tokenId, 0, 0, 0x)` |
| `SETTLE_PAIR` | `0x0d` | `(currency0, currency1)` |
| `TAKE_PAIR` | `0x11` | `(currency0, currency1, bandWallet)` |
| `CLOSE_CURRENCY` | `0x12` | `(currency)` |
| `SWEEP` | `0x14` | `(0x0, bandWallet)` |

- Burn minimums are 0 (facts §3.8).
- `*_FROM_DELTAS` and `multicall` are never used.

### B5.2 The three posts

| Post | Actions | `value` | Proven (facts §3.3) |
| --- | --- | --- | --- |
| **Place** `k` | `02`×k, `0d`, and `14` if `value > 0` | the mints' native maxima, else 0 | `02,0d,14`; `02,02,02,0d,14`; `02,0d` |
| **Re-centre** | `02`×k, `03`×m, `12`, `12`, and `14` if `value > 0` | `max(0, Σ native maxima − 0.98 × the native the burned bands hold)` | `02,03,12,12,14`; the value-0 form is proven by `eth_call` in `npm run check` before §B11 widens (review M16) |
| **Remove all** `m` | `03`×m, `11` | 0 | `03,11` |

- **Native HYPE.** Every post that sends value ends with `SWEEP(0x0, bandWallet)` (facts §3.6). ERC-20s are pulled through Permit2 (facts §3.7).
- **Re-centre netting.** `CLOSE_CURRENCY` nets per currency (facts §3.10). A shortfall at execution reverts the post, and the old bands stay.
- **Deadlines** run from the latest block's time (docs change):
  - `BAND_DEADLINE_SEC` (30) for a place or re-centre: a direct send lands in seconds, so 30 s bounds a stale landing;
  - `BAND_REMOVE_DEADLINE_SEC` (120) for a removal, which has no price risk.
- **The other side's maximum is 0** in every mint (§A3.3).
- **Gas:**
  - the gas limit is `eth_estimateGas` × 1.3. An estimate that reverts is not sent. A removal whose estimate fails without a revert uses `(150,000 + 60,000 × burns) × 1.3` (review M20). That needs `gasLimitFor` and `runStep` in `src/send/steps.js` to take a fallback limit, and today they throw on any failed estimate. A revert stays final (re-review 2, R5);
  - fees come from `feeFields` (tip 0);
  - for reference (facts §3.9): 1 bid 256k, 3 bids 516k, 1 ask 346k, burn 176–191k, re-centre 350–360k. That is about $0.012 a re-centre at 0.5 gwei. A full 3+3 re-centre, about 1.2M, is UNVERIFIED.

### B5.3 tokenIds from the receipt

1. Map the PositionManager's `Transfer(0x0, bandWallet, id)` logs, in log order, to the mints in action order (facts §3.4).
2. Confirm each by the PoolManager's `ModifyLiquidity(…, +L, bytes32(id))`.
3. Confirm each burn by `ModifyLiquidity(…, −L, …)` and the NFT's `Transfer(…, 0x0, id)`.

**On a mismatch:**
- the post is `unresolved`, and its bands `unknown`, so the guard fails closed;
- `band_post_failed` follows, with reason `receipt_unresolved`;
- the agent reads `ownerOf` and `getPoolAndPositionInfo` for the ids the logs name;
- a band that stays unknown follows §A8.6, counting at 0 after 600 s, and `bands_remove_all` burns every id the agent can prove.

### B5.4 Permit2

**Which currencies need it:**
- the token, when asks are placed;
- an ERC-20 quote, when bids are placed;
- a HYPE quote needs none.

**When it is checked:** at the live start, and before every post that pulls a currency:
- `currency.allowance(band, Permit2)` must be at least 2^255;
- `Permit2.allowance(band, currency, PositionManager)` must have `amount` of at least the pull, and `expiration` more than 3 days ahead.

**When short:** two direct sends:
1. `approve(Permit2, max)`;
2. `Permit2.approve(currency, PositionManager, amount, now + BAND_PERMIT2_TTL_DAYS)`, with `amount` bounded at 4 × the budget at the ceiling, at `ρ`.

The Montra RPC now carries both (docs3 2507).

### B5.5 Identity

At start:
- the PositionManager is the registry's `get("positionManager")` (facts §3.1), and must equal `POSITION_MANAGER` when that is set;
- its `permit2()` and `poolManager()` must be the registry's;
- StateView (`STATE_VIEW`) must answer `getSlot0` equal to `poolView`.

A mismatch refuses live bands; paper bands go on.

## B6. The band wallet's Elysium gas (D7, superseded)

There is no HyperEVM side. The band wallet needs only Elysium HYPE for its own sends.

**The reserve.** The band wallet keeps `BAND_GAS_RESERVE_HYPE` (0.02). That is about 110 re-centres at 360k gas and 0.5 gwei.

**Refills.** `housekeeping` (step 11) refills it **up to the full reserve** whenever it falls below half (re-review 2, R3). Each refill is an internal plain-HYPE transfer from the trading wallet, sent as a `runStep` with its own cycle, `bandgas:<id>`, which recovery re-sends under a kill (§B2.3; re-review 2, R4). The HYPE comes:
- from its quote, when the quote is HYPE. The band wallet's own quote is then HYPE too, and the reserve plus one removal's gas are carved out of it before sizing (§A4.1), so bids never spend them;
- otherwise from its HYPE above `GAS_RESERVE_HYPE`. Stage 1's gas top-up refills that, and it now also runs while bands are live (`src/funding/gas.js`).

Gas moves run under pause and kill, because a removal needs gas.

**The removal guarantee.** A placement or re-centre is not sent unless, after its value and its own gas, the band wallet still holds `gasLimit × maxFeePerGas` for one removal of every band it would then have. When the value is what does not fit, it is a sizing failure: the post is re-sized next tick, with no gas move (re-review 2, R7). When gas is what is short:
- placements hold;
- `band_gas_low` follows: `warn` when below the reserve with no refill possible now, `critical` when below one removal's gas;
- a removal that cannot pay is retried with `band_post_failed` (`no_gas`).

## B7. Live valuation

### B7.1 `seedLiquidation`

On a `LIVE_BANDS_ALLOWED` deployment, the one liquidation figure (§A8.1) is the single-range sale of `totalTokens` through `seedLiquidity` alone (`quoteOut`, with the hook and LP fees), with tokens past the opening valued at 0.

- **Why not the router's quote.** It sees ELYMM's live bids, so the sale would fill partly against our own bids.
- **How it compares.** It equals the router's quote on a seed-only pool, and is lower with outside LPs.
- **Where it applies.** Every row, and `capitalRaw` in `src/funding/claim.js`, which also adds the live band book (review M13). The trading part's own measure (§A8.5) uses the same method.
- **A change of method** re-baselines each row, and its trading baselines, once (`status`, `valuation_method`).

### B7.2 Holdings, fees, reconciliation and gas

- **Positions' amounts** come from `holdingsAt` at the current price.
- **Uncollected fees** come from StateView: `getPositionInfo` against `getFeeGrowthInside` (facts §1.6), batched every tick.
- **Idle balances** are read every tick. `ownActiveLiquidity` is the liquidity of live bands that contain the tick.
- **A live `unknown` band counts at 0** in valuation, unlike a paper one (§A8.6). Its mint or burn may have landed differently from the record, so its funds may already be in idle.
- **Reconciliation.** When a burn lands, `idle now − idle before − what the book says it returned` should be zero up to rounding. Any residual goes to `bands.adjustQuote` and is shown.
- **Gas** is each post's `gasUsed × effectiveGasPrice` from its receipt, reverted posts included.

## B8. Live swaps near live bands (review C1)

While any live band is counted:
- **A short deadline.** The swap's deadline is `latestBlock.timestamp + min(DEADLINE_SEC, BAND_SWAP_DEADLINE_SEC)` (30 s).
- **A re-check before signing.** `liveSwap` gains `preSign`. Inside the swap step's `build`, after any approval and just before signing, it takes a fresh `readPool` at the latest block and runs `bandCross` again with a fresh guard. A failure, or a failed read, refuses the swap and nothing is signed. The decision is booked `blocked`, with `band_in_range` detail `"re-check before signing: …"`.
- **Detection** (§A5.8) checks every landed live swap.

## B9. Errors and recovery

**At start** (review M14):
1. `init`: the pool checks, the identity checks (§B5.5), and loading band state. The guard needs only the database.
2. Commands.
3. `recover`, the band context included, and `bands.settle`.
4. **Then** reconciliation of recorded live bands with the chain: `ownerOf(tokenId)` must be the band wallet, and `getPositionLiquidity` must equal the recorded liquidity.
   - A burned band whose burn is not booked becomes `removed`, with a warning.
   - A mismatch makes the band `unknown`, with an alert.

**While running:**
- **Crash safety.** Every send is persisted before broadcast, and every move goes through `runStep`. A resume never signs different bytes for a row that may have landed.
- **Runtime failures** are logged, and never stop the tick. A guard that is then unknown fails closed.
- **A lost lock** is handled as in stage 1.
- **Logs** never include raw bytes or keys. URLs are redacted to scheme and host.

## B10. API, events and config (Part B)

**API:**
- `GET /api/bands` adds `switches.bandsLive`, `switches.liveAllowed`, `tokenId`, `bandWallet` (public, like `tradingWallet`) and `gas: { bandHype, reserveHype, removalGasHype, readAt }`.
- `pending` entries add `txHash` and `nonce`.
- `GET /api/status` adds `bandWallet`.
- `POST /api/operator/live` takes `"bands": true|false`.

**Events:**

| Event | When | `data` |
| --- | --- | --- |
| `band_gas_low` | the band wallet's Elysium HYPE falls below the reserve with no refill possible, or below one removal's gas | `{ severity: "warn" \| "critical", bandHype, reserveHype, removalGasHype }` |

**State:** `state.bands` gains `permit2` and `valuationMethod`, and `switches` gains `bandsLive`.

**Config:**

| Key | Default | Bounds |
| --- | --- | --- |
| `LIVE_BANDS_ALLOWED` | false | boolean |
| `BAND_KEYSTORE` / `BAND_PRIVATE_KEY` | blank | read with `LIVE_BANDS_ALLOWED`; a keystore wins |
| `BAND_SEND_RPC_URL` | `MONTRA_RPC_URL` | http(s); an Elysium RPC (docs3 2533); echoed as scheme and host only |
| `BAND_SWAP_DEADLINE_SEC` | 30 | whole, 10–60, at most `DEADLINE_SEC` |
| `BAND_DEADLINE_SEC` | 30 | whole, 10–120 |
| `BAND_REMOVE_DEADLINE_SEC` | 120 | whole, 30–600 |
| `BAND_PERMIT2_TTL_DAYS` | 30 | whole, 4–365 |
| `BAND_GAS_RESERVE_HYPE` | 0.02 | decimal HYPE above 0 |
| `POSITION_MANAGER` | blank: the registry's | must equal the registry's when both are set |
| `STATE_VIEW` | `0x27eD73aE0652fdCf71d6793412A7525f32bE9dfE` | checked against `poolView` |

**Changed in Part B:**
- `agent.js`: the band context and the trading context's live condition;
- `src/wallets.js`;
- `src/send/allowlist.js` and `src/send/context.js` (a send URL per context);
- `src/montra/errors.js` (§B2.2);
- `src/agent/recover.js` (the only settler of band rows, per-wallet unsettled counts, `nonces.forget` after a confirmed band drop);
- `src/agent/tick.js`: the `recover` condition, `mayResendFor` (`band:`, `bandmove:`, `bandgas:`), and **`installAllowlist` also setting the band context's deferred list** (re-review 2, R5);
- **`src/send/steps.js`**: `gasLimitFor` and `runStep` take a fallback gas limit for removals, used only when the estimate fails without a revert (re-review 2, R5);
- `src/exec/live.js` (deadline, `preSign`);
- `src/funding/claim.js` (`capitalRaw`) and `src/funding/gas.js`;
- `src/agent/commands.js` (`live.bands`) and `src/agent/shadow.js` (valuation method);
- `scripts/check.js`.

**New in Part B:** `src/bands/position.js`, `route.js` (the direct route) and `live.js` (`createLiveBands`).

## B11. Testing and rollout

### B11.1 Testing

All on the fake Elysium chain, with no network.

- **Position:**
  - golden calldata for the three posts;
  - the proven sequences;
  - the `value` and `SWEEP` rules;
  - `decodeModify` round trips;
  - tokenIds, and every unresolved case.
- **Send answers:**
  - a hash;
  - the 429 limit;
  - "nothing sent";
  - the 30 s refusal;
  - "already known";
  - nonce too low or too high;
  - fee too low;
  - funds: a gas-only shortfall refilled; a shortfall of the bids' value refused as a sizing failure, with no gas move (R7);
  - "may have been sent", a timeout, and an unknown answer, each settled by receipt or nonce before identical bytes are sent again, and never different bytes.
- **Recovery:**
  - a held placement re-sent only while live bands are on and the agent is not killed, or past its deadline when not killed or when a removal waits for its nonce;
  - a removal under a kill getting the nonce after a held placement settles;
  - a held return under a kill re-sent only when a removal waits for its nonce (R10);
  - a held `bandgas:` row re-sent under a kill (R4);
  - `recover` as the only settler, and `nonces.forget` after a confirmed drop, re-seeding from `pending` (R6);
  - `bandmove:` rows with swaps on paper and bands live;
  - startup refused with live bands recorded and the variable off.
- **Contexts:** the trading context live with only `LIVE_BANDS_ALLOWED`, and its allowlist refusing `swapExactIn`; the band context's deferred allowlist set by `installAllowlist` (R5).
- **Gas:**
  - refills from the trading wallet, up to the full reserve;
  - on a HYPE quote, sizing that leaves the reserve and one removal's gas untouched (R3);
  - the removal fallback gas limit after a failed estimate, and no fallback after a revert (R5);
  - placements held without a removal's gas;
  - `band_gas_low`.
- **Live swaps near bands:**
  - the 30 s deadline;
  - `preSign` refusing after a fresh read moved the price;
  - detection from a fake `Swap`.
- **Valuation:**
  - `seedLiquidation` equal to the router's quote on a seed-only pool within 1 bp;
  - the method re-baseline;
  - `capitalRaw`.
- **Live off:** with `LIVE_BANDS_ALLOWED` unset, no band transaction reaches a sender.

### B11.2 Rollout

**Precondition: Part A in production.** Paper swaps with paper bands, until `npm run bands:check` passes over 72 h. If live swaps already run, use a second, key-less instance on its own `MONGODB_DB` with `OURS_ADDRESS` set to the live trading wallet (re-review N8).

1. **The owner's acknowledgment and go-ahead.** The owner acknowledges the change of send route from the inbox to direct (§Open questions, item 2), and gives the explicit go-ahead for the first live band send (re-review 2, R8).
2. **Before live:**
   - create the band keystore, then record and publish its address;
   - `npm run check` is green: the PositionManager's identity and `permit2()`, the pool unsealed with no policy, StateView, no code at the band wallet, and the estimate of a one-band place.
3. **Deploy small:**
   - `LIVE_BANDS_ALLOWED=true`, `BAND_COUNT=1`, and `BAND_SIDES=bids` on a HYPE pool (no Permit2) or `asks`;
   - `PUT /api/operator/limits {"bandsMaxPct": 1}`.
4. **Turn on `{"bands": true}`.** The agent closes the paper book, moves the gas reserve and the capital in, runs any Permit2 setup, and sends **one tiny band**.
5. **Watch:**
   - it lands within seconds, and its `tokenId` and ticks match `GET /api/bands`;
   - the actual send answers are recorded: the first proof that the RPC carries PositionManager transactions;
   - `bands_remove_all` takes it out and the capital returns;
   - `bands_on` places it again;
   - `npm run check` proves the value-0 re-centre shape.
6. **Widen in steps:** both sides, then `BAND_COUNT` 2 and 3, then `bandsMaxPct` toward 40. Watch `band_self_cross` and the reconciliation.

# Risks and unknowns

**UNVERIFIED, and what the design does:**
1. **Whether the Montra RPC carries PositionManager transactions** is now answered by the docs: it hands any standard signed Elysium transaction to the sequencer, and "Nothing is run, judged or budgeted on the way" (docs3 2507). It stays unproven until the first live send, which rollout step 5 watches. `BAND_SEND_RPC_URL` can point at Elysium's own RPC instead.
2. **The shapes of the new RPC's answers:** "nothing was sent", "may have been sent", and the 30 s refusal are described only in words. Until they are seen, anything unrecognised is treated as may-have-been-sent (§B2.2).
3. **The gas a reverted mint pays.** Paper charges the full estimate; live books the receipt's.
4. **`permitBatch`, and whether the build is v4-periphery main.** Only verified actions are used, and the value-0 re-centre shape is proven before widening.
5. **The LP fee is "experimental"** (docs 241), and the owner's token is unknown. The stage is read live.
6. **Full-ladder gas.** It comes from estimates, and the rollout widens in steps.
7. **Direct inclusion latency** is not measured by ELYMM: the docs say "seconds" (docs3 136). Paper uses 3 s, and `/api/bands/posts` records live times.
8. **A nonce gap at the sequencer.** The one-in-flight rule never makes one.

**Risks:**
- **The guard is not absolute** (§A5.1). A live swap can cross a band behind it when the price moves past the behind-margin within the seconds before it runs. Every cross is detected, removes the bands and holds them.
- **The guard costs swaps.** It overstates moves where outside LPs sit (54% on LiquidV, facts §1.6). The acceptance check reports how often swaps shrink or skip.
- **Sequencer ordering** is Elysium's to set and may change (docs3 2104). A band transaction no longer waits in public on HyperEVM, and with it go the griefing and staleness of the inbox era (facts §4.8). But ordering at the sequencer is not promised.
- **Elysium is new.** Its operators "may still change, pause or reset it" (docs3 108). Bands on chain share that risk with everything else ELYMM holds there.
- **Stage 1's transport** classifies the old Montra RPC's refusal codes. The update in §B2.2 is shared, and stage 1's swaps need it too.
- **Fee displacement.** After `LpActive`, band fees come out of the seed's share (facts §2.3). It is circular income if the owner is the creator-fee recipient; `displacedSeed*` shows it.
- **Ask inventory earns no holder rewards** in the PoolManager (docs 1464).
- **A third key on the server.** A stolen band key reaches only the band book, bounded by `bandsMaxPct` and its ceiling.
- **Own liquidity in market data.** Live bands in range deepen the depth probe and the rules' `thin` reading. `liquidity_change` leaves them out (review M18); the depth reading does not.
- **Valuation.** On a live-bands deployment, the seed figure is lower than the router's quote where outside LPs add depth. The level changes once, at the re-baseline.
- **Paper overstates band results** (§A7.5), so the live rollout starts tiny.
- **Competition** from outside LPs, the 12-band contract on LiquidV, and Aether's ladders (facts §2.6).
- **DNS.** If `BAND_SEND_RPC_URL` points at an `rpc.elysium.kinetiq.xyz` host, the development network sinkholes it. Resolve it over DNS-over-HTTPS, and never disable TLS (`D:\projects\montra\CLAUDE.md`).

# Open questions for the owner

1. **Your token** (not blocking): its address, quote asset, fee tier and LP stage. Building needs none of it, since the design reads them from the chain. Before the first live band they tell:
   - whether bands earn LP fees yet (stage 4);
   - whether bids need Permit2 (an ERC-20 quote);
   - which side to start with.
2. **The send route changed: your acknowledgment is needed before the live rollout (§B11.2 step 1), not before planning or building** (re-review 2, R8). You asked for "the HyperEVM inbox now, behind an interface so that a faster route can plug in later". On 2026-12-03 Montra changed its RPC to hand any signed Elysium transaction straight to the sequencer, and now advises keeping the inbox only for when no Elysium RPC can be reached, because there a transaction waits in public where others can trade ahead of it (docs3 2507, 2533). So band transactions go direct, through the same interface. That removes the HyperEVM gas float, the day-long withdraw-and-claim loop, and the seed it would have needed from you.
3. **FYI, not blocking: paper bands and live swaps.** While swaps are live, bands are live or off. Paper bands beside live swaps would put simulated P&L into real loss limits. "Paper first" holds: Part A runs paper swaps with paper bands and its 72 h check before anything goes live. If live swaps already run, a second, key-less instance does the paper run. Say if you would rather have paper bands beside live swaps.
4. **FYI, not blocking: what "never cross" and "at most 40%" mean here.**
   - **"Never cross"** is **guarded and detected.** No swap is sent that could reach a band, and any executed swap that did is detected, and the bands are removed and held. A live swap can still cross if the price moves more than 2% the other way in the seconds before it runs.
   - **The guard costs swaps.** Each side always has at least 2.02% of room after a placement. At the seed's liquidity on a HYPE pool, that is about 10.8 HYPE of buying at a $1.8M cap, but about 1.6 HYPE at a $42k cap. Larger swaps toward the ladder shrink.
   - **"At most 40%"** means each placement is sized to at most 40%, and price can carry the book to 44% before it is resized.

# Out of scope for stage 3

- Learned band settings; the replay has no bands (D14).
- The HyperEVM inbox route: the route interface (§B2.1) is where a fallback would plug in.
- Relay, signed permits in `multicall`, and partial resizing with `INCREASE` or `DECREASE`.
- Band history and fills routes.
- Band markouts in the learner.
- More than one token, and frontend work.
