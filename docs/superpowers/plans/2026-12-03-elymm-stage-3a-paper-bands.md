# ELYMM Stage 3 Part A (Paper Bands) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build stage 3 Part A: paper liquidity bands inside the agent (the ladder, the 40% budget, the self-cross guard and its detection, paper posts, fills and LP fees from recorded swaps, accounting on the whole book with a trading-part measure for learning, the operator's band commands, the read routes and events, and the `npm run bands:check` acceptance report), with Part B's live adapter stubbed so it can later plug in with no runtime change and no migration.

**Architecture:**
- The band engine lives in `src/bands/`. Its pure parts (ladder maths, the guard, the book maths, the paper post model, status rules) have no database and no RPC. `createBandRuntime` (runtime, valuation, step) is what the tick calls, with a `live` adapter that Part A fills with `createLiveStub()`.
- The tick gains steps from spec §A6: `bands.init` in `init()`, `bands.settle()` at 2b, detection at step 4, the band book valued at step 9 (posts land, fills, fees, valuation on the whole book, the trading-part measure), `bands.housekeeping()` after step 11, the band step at 12a, and the fit plus fill detection at 12b. The shadow gets the same guard and fit.
- The paper portfolio row is the ledger of record for the band book (idle capital, per-band marks and uncollected fees, booked posts, the fee cursor), saved in one write at step 9 or 12a. The `bands`, `band_posts`, `band_fills` and `band_moves` collections mirror it and carry the history. Nothing in Part A signs or sends.

**Tech Stack:** Node.js ≥ 22, CommonJS, ethers 6, mongodb 6, express 4, `node --test`, mongodb-memory-server. No new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-02-elymm-stage-3-bands-design.md` ("spec §A…"), Part A only. Facts: `.superpowers/stage3/facts.md` ("facts §N"). Montra docs: `D:\projects\montra\docs\montra\llms-full.txt` ("docs NNNN"). Read the sections a task cites before starting it.

## Global Constraints

**Runtime and libraries**
- Node.js ≥ 22, CommonJS (`'use strict';` + `require`), no TypeScript, no build step, no new npm dependencies. `package.json` changes only to add the `bands:check` script (Task 16).
- ethers v6 only. On-chain amounts, ticks' square roots and liquidity are `bigint` in code and decimal **strings** in MongoDB and JSON. Prices, P&L, capital and percentages are JS numbers. Ticks are integers. Times are chain seconds unless a name ends in `Ms` or the value is a `Date`.
- Every repository function takes the MongoDB `Db` as its first argument. No module-level DB singleton.
- Config comes from `loadConfig(env)`, pure. No module reads `process.env` except `src/config.js` and the entry files. Every new env var is parsed strictly (a malformed value throws `ConfigError` `<ENV_NAME>: <why>`), listed in `.env.example` and the README, and `test/envExample.test.js` keeps passing.

**Safety**
- **Part A never sends a transaction and never loads a band-wallet key.** No new key is read, no send context is built for bands, and nothing in `src/bands/` requires `src/send/`, `src/wallets.js` or a sender. The band runtime gets the read RPC only. The server never gets a runtime.
- **Band mode is `paper` or `off`** (spec §A2). `live` is Part B's; the adapter is `createLiveStub()` with exactly the answers of spec §A1.3.
- **Tests never touch the network.** Use `test/helpers/mongo.js` (`startMongo`, `clearDatabase`), `test/helpers/liveWorld.js` (`liveWorld`, `liveConfig`, `quietLog`), `test/helpers/poolFixture.js` (`poolInfoFixture`, `routerRpc`), `test/helpers/riskCtx.js`, `test/helpers/clock.js`.
- **Fail closed.** A guard that is not `known` blocks every swap (`band_in_range`). A band step that throws makes the tick skip its swap (capital may have moved). A book that cannot be valued blocks trading on that row and every placement.
- **Write ownership.** The agent is the only writer of `state` and of `bands`, `band_posts`, `band_fills`, `band_moves`. The server writes only `commands`. The learner gains nothing and never reads band code; the replay has no bands (D14).
- **Learning never edits band settings.** Sides come from v1.0's state table and Claude's `suggest` only (spec §A3.4).
- **No secrets to Claude or the public API.** Bands add nothing to Claude's input. Events and routes never carry raw bytes or keys.

**Numbers copied verbatim from the spec (every task uses these)**
- `S` = 200 (the key's `tickSpacing`, read and checked); edges within ±887,200.
- Defaults: `BANDS_MAX_PCT` 40 (0–100), `BANDS_MAX_PCT_CEILING` 60 (0–100), `BAND_COUNT` 3 (1–3), `BAND_SIDES` `both`, `BAND_WIDTH_SPACINGS` 1 (1–10), `BAND_GAP_SPACINGS` 2 (2–10), `BAND_GUARD_SPACINGS` 1 (1 to GAP − 1), `BAND_BEHIND_GUARD_SPACINGS` 1 (1 to GAP), `BAND_RECENTER_SPACINGS` 2 (1 to GAP + 1), `BAND_MIN_RECENTER_SEC` 300 (60–86,400), `BAND_MIN_QUOTE` = `MIN_TRADE_QUOTE`, `BAND_PAPER_LATENCY_SEC` 3 (0–300), `OURS_ADDRESS` blank. Cross-check: `SLIPPAGE_BPS ≤ BAND_GUARD_SPACINGS × 100`.
- Budget: `B = C × bandsMaxPct / 100`; asks `B·s` (as tokens `/ρ`), bids `B·(1 − s)`; a currency more than 10% short moves in `min(target − available, trading above its reserve)`; each side `min(target, available × 0.98)`; re-centre and return threshold 1.1 × target.
- Paper gas: `130k + 130k per MINT + 90k per ask MINT + 90k per BURN`, at the landing block's base fee.
- Unvalued book: alert after 60 s, remove after 600 s, alert again every 10 min. A blocked removal: `band_post_failed` (`removal_blocked`, `retrying: true`) at once and every 5 min.

**Repo**
- Work on the branch the controller names (today `feat/stage-2`, where the cleanup plan `docs/superpowers/plans/2026-12-02-elymm-cleanup.md` is being executed and will finish first). Commit after each task (or per step group inside a task). Each commit message ends with `Co-Authored-By: Claude <your model> <noreply@anthropic.com>`, naming the model that wrote it (`Claude Opus 5.5` when none is given), as `git log -5 --format=%B` shows. Never push. Never commit `.env`, keystores or keys.
- **The repo wins over this plan's description of existing code.** The cleanup plan changes some files this plan touches (booking helpers, risk checks failing closed, funding booking, redaction, operator commands, `rebaseline` returning `{ portfolio, commit }`, `strip` moving to `src/agent/strip.js`, `rollbackDueOf` moving to `src/agent/commandShared.js`). Functions are cited by name, never by line. Where the repo differs, adapt the change to the repo's shape, keep this plan's behaviour, and say so in the task report.
- `npm test` ends with 0 failures and pristine output (no stray log lines, no warnings) after every task. Each task ends with at least as many tests as it started with. An existing test's name stays; where a task says an existing assertion changes (a new default switch, a new limit, a new readPool field), change that assertion and nothing else.
- **Don't regrow the split files.** `tick.js`, `commands.js` and the modules split from them each own their area. Band logic goes in `src/bands/` (and band command planning in `src/agent/bandCommands.js`); `tick.js` only wires the steps.
- **Docs change with behaviour:** README, `docs/API.md` and `.env.example` in the task that changes the behaviour. The stage 3 spec has no "Build notes" section and is under re-review: do not edit it.

## Plan rulings

Spec ambiguities resolved here, with the reason. They override any task text that disagrees.

1. **(Controller R1) The trading-part measure and its baselines are kept on every valuation of a row with a band book**, not only during a probation: the day roll, day start, peak, the resume re-baseline, and exact shifts on internal moves and funding. A probation reads the already-kept measure. With no band book the measure equals the total and `portfolio.trading` mirrors the row's own baselines. *Why:* baselines started only at a probation's start would compare a trading-only figure against total-capital baselines and trip at once with 40% in bands.
2. **(Controller R2) After the 600 s unvalued rule, only what cannot be read counts at 0.** Principal is always computed from the band's recorded liquidity and the read's price, including an `unknown` band's; its uncollected fees (unreadable) count 0. A failed read of the `bands` collection leaves the positions unknown, so they count 0. A pool price that cannot be read leaves the row unvalued as stage 1 does (`market()` returns `null`). A fee-read outage alone never trips a kill.
3. **Stage 1/2 agent tests keep their numbers:** `liveConfig()` in `test/helpers/liveWorld.js` defaults `BANDS_MAX_PCT: '0'`. The band runtime still runs every tick in those tests (guard, valuation of an empty book), proving an empty book changes nothing. Band tests pass `BANDS_MAX_PCT: '40'`. *Why:* paper bands are on by default (spec §A2) and would move 40% of capital in every existing test.
4. **The guard needs seed liquidity only when a band is counted.** `bandCross` returns `known: false` ("the pool read has no seed liquidity") when a band is counted and `read.seedLiquidity` is not above 0. With no counted band there is nothing to reach. *Why:* spec §A5.2 lists the condition because `postTradeTick` needs it.
5. **The paper portfolio row is the ledger of record** for the paper book: idle capital, `marks` (each band's last booked holdings and uncollected fees), `booked` (the last 50 posts booked, with their outcome), and `feeCursor`. Band documents mirror marks for display. A post already in `booked` is never booked twice after a crash; its documents are written again. *Why:* the same crash rule as stage 1's `bookedTradeIds`.
6. **Paper band gas** is added to `bands.gasWei` and, when HYPE is the quote, taken from the paper row's trading quote (floored at 0), as a paper swap's gas is. It never comes out of band idle capital. *Why:* keeps the band book's currency identity free of a gas term, which `bands:check` reconciles.
7. **A paper re-centre whose burns plus idle cannot pay its mints at the landing price reverts `shortfall`** (the live post would revert when it settles, spec §B5.2). It is counted with the reverts.
8. **The landing block is the read of the first tick at or after `landsAt`;** its base fee is the new `read.baseFeePerGas`. A read without a base fee defers the landing one tick. When no swap is recorded at or before `landsAt`, the landing price is the decision's price, else the read's.
9. **A side's amount is split equally among the bands that survive the ladder's clamps.** Equal bands are all kept or all dropped against `BAND_MIN_QUOTE`.
10. **"Place" and the "sides" re-centre trigger use placeable sides:** a side counts as wanted only when `planLadder` at the budget targets leaves at least one band. *Why:* a side whose every bid is past the opening would otherwise re-centre every 300 s for nothing.
11. **A removal with nothing counted** clears `removeDue`. The returns after `bands_off` or `bandsMaxPct` 0 happen in the band step once nothing is counted, under a pause, never under a kill.
12. **Operator removals post at once:** `applyCommands` takes a `bandRemoval(reason)` hook (the tick's `bands.removeNow`), which answers `posted`, `due` or `nothing_to_remove`. Without the hook the answer is `due`. Band command validation and planning live in a new `src/agent/bandCommands.js`, as strategy and settle commands do.
13. **`view` is not on the runtime.** The server has no runtime: `GET /api/bands` builds its view from the database (`src/api/bands.js`). The band step writes `state.bands.summary` (`{ mode, why, count, pending, lpStage, lpStageName, at }`) every tick, so `GET /api/status` and the `status` event can show it without a query.
14. **`GET /api/performance`'s band fees** are the row's running totals since its book started; posts, fills, re-centres, removals, crosses and shrunk or skipped swaps are counted in the window.
15. **Part A's valuation method is always `router_quote`** (`pnl.valuationMethod`). `seedLiquidation` is Part B's.
16. **An unvaluable book within its 600 s** still writes the tick's snapshot, with `valuation: null`, and `market()` returns its read with `val: null` and `bandsUnvalued: true`, so the band step can still remove. Stage 1's failed-quote path (`return null`) is unchanged.
17. **Paper fill detection at 12b** checks the fill's stored path against paper bands live at the fill's time. Bands decided at this tick's 12a are not live yet (they land later); `bands:check` re-checks every stored path against the final live intervals.
18. **`OURS_ADDRESS`** marks swaps `ours` at ingest only, and only when there is no trading key. Metrics, pool volume and trade stats keep using the trading address.
19. **`bandsMaxPct` is a runtime limit, lower is more careful, not whole, ceiling env `BANDS_MAX_PCT_CEILING`** (a `CEILING_ENV` map in `src/config.js` and `src/risk/limits.js`). Its description ("the band book is placed at most at this % of capital, and resized once price carries it past 1.1 × that") is in `docs/API.md`, not in the JSON.
20. **`band.holds` is `'currency0'` or `'currency1'`;** `side` is `'ask'` (holds the token) or `'bid'` (holds the quote).
21. **`today.bandFills`** is added on the first band fill of a day, not to `emptyDay()`; closed days in `pnl_daily` do not carry it.
22. **`applyFill` gains an optional `totalTokensBeforeRaw`** (spec §A8.3); the paper trade passes the whole inventory. Live booking (`bookLive`) passes nothing in Part A, since a live row has no band book until Part B.
23. **An `unknown` paper band** (only Part B or a corrupted document makes one) is never burned by a paper removal: it cannot be proven. It keeps the guard closed until an operator repairs the document.
24. **`fitToBands` takes `minTradeQuote`.** After the closed-form room, it shrinks by 0.1% (at least 1 raw unit) up to 20 times while the forward check still reaches; then `wait: 'band_room'`.
25. **`runShadow` defaults its guard to known-empty** when none is passed (the shadow never sends); the tick always passes the active mode's guard.
26. **When swaps go live, the paper book closes at the current read without accruing fees** for swaps since the paper row's last valuation (the paper row is not valued while swaps are live). `portfolio.trading` is dropped, so the next valuation mirrors the total.
27. **The fake worlds model the seed.** `liveWorld` gains `seedLiquidity` (default: the single range at its `depthQuote`, or `seedDepthQuote`), `seedTicks`, `stage`, `lpFee`, `poolLpFee`, `lpLineTick` and `liquiditySealed`/`liquidityPolicy` options and a `setLp` mutator, writes `lpFee` into its Swap logs, and its tick is now `tickAtSqrt` of its own price (it was a fixed −69,000 that did not match its `sqrtPriceX96`; no test read it). `poolWorld` in `test/helpers/pool.js` gains the same seed and LP fields.
28. **Returns after a re-centre** (spec §A4.1's "idle above 1.1 × its target"): per currency, the book's holdings (idle plus positions at the read's price) above 1.1 × that currency's target go back to the trading part, taken from idle (at most all of it), once nothing holds the book. *Why:* it keeps a re-centred book within the same 1.1 × bound the over-cap trigger uses; read literally (idle alone against the target) a book could hold positions at the target plus idle at 1.1 × it.
29. **A blocked removal** (spec §A9) is one waiting for a post in flight that is not itself a removal; a removal waiting for its own removal post raises no alert. `band_post_failed` (`removal_blocked`) goes out at once and every 5 min after, from `state.bands.removeDue.alertedAt`.
30. **A trading-wallet send "signed or sent"** (the review I1 hold) is read as any unsettled send in the ledger (Part A has only the trading and fee wallets' rows), plus step 2's `sendsBlocked` and `settleFailed`. Part B narrows it when band-wallet rows exist.
31. **The snapshot carries `lp` and `valuation.bands.capPct`**, so the server (which has no RPC) can show the pool's LP stage and line in `GET /api/bands`, and `bands:check` can test the cap that was in force at each snapshot.

## Shared shapes (every task uses these names exactly)

### `config.bands` (Task 2)

```js
bands: {
  count: 3, sides: 'both' /* 'both' | 'asks' | 'bids' */, widthSpacings: 1, gapSpacings: 2, guardSpacings: 1,
  behindGuardSpacings: 1, recentreSpacings: 2, minRecentreSec: 300, minQuote: '<MIN_TRADE_QUOTE>' /* decimal string */,
  paperLatencySec: 3, oursAddress: null /* lowercase address */,
}
```
`config.limits.bandsMaxPct` (40) and `config.ceilings.bandsMaxPct` (60).

### `state` additions (Task 9; written only by the agent)

```js
switches: { swaps, funding, learning, bands: true },
limits: { ..., bandsMaxPct: 40 },
bands: {
  hold: null,        // { reason: 'self_cross' | 'bands_remove_all', at: Date, by: 'agent' | 'operator' }
  removeDue: null,   // { reason, at: Date, alertedAt: Date | null, returnCapital: boolean }
  ladder: null,      // { id, mode: 'paper', centreTick, decidedAt: Date, landedAt: Date | null, returnPending: boolean }
  lastPostAt: null, removedAt: null, unvaluedSince: null, // Dates
  summary: null,     // { mode, why, count, pending, lpStage, lpStageName, at: Date }
}
```
Readers use `bandsStateOf(state)` (Task 9). A missing `switches.bands` reads as on.

### A band (collection `bands`, Task 9)

```js
{ id, mode: 'paper', ladderId, side: 'ask' | 'bid', index, tickLower, tickUpper, liquidity /* string */, holds: 'currency0' | 'currency1',
  amountRaw, amount0Max, amount1Max /* strings */, status: 'pending_mint' | 'live' | 'pending_burn' | 'unknown' | 'removed' | 'failed',
  tokenId: null, mintPostId, burnPostId: null, decidedAt, liveAt: null, liveAtPos: null, removedAt: null, removedAtPos: null, convertedAt: null,
  last: null /* { sqrtPriceX96, quoteRaw, tokenRaw } */, feesQuoteRaw: '0', feesTokenRaw: '0', returned: false, reason: null }
```
`COUNTED = ['pending_mint', 'live', 'pending_burn', 'unknown']`; `IN_POOL = ['live', 'pending_burn']` (positions that hold principal in paper).

### A band post (collection `band_posts`, Task 9)

```js
{ id, mode: 'paper', purpose: 'place' | 'recentre' | 'remove', ladderId, bandsIn: [ids], bandsOut: [ids], reason,
  decidedAt: Date, decidedSec, decidedSqrtPriceX96 /* string | null */, deadline: null, landsAt /* chain seconds */, sendKey: null,
  status: 'pending' | 'landed' | 'reverted' | 'dropped', txHash: null, nonce: null, gasWei: null, revert: null, resolvedAt: null, error: null,
  budget: null | { capitalQuote, bandsMaxPct, placedQuote }, prevLadder: null | ladder }
```

### A band fill and a band move (Task 9)

```js
// band_fills
{ id, mode, bandId, ladderId, side: 'sell' | 'buy', tokenRaw, quoteRaw, price, sqrtBefore, sqrtAfter, blockNumber, blockTime, at, source: 'paper', oursMoved, lpStage }
// band_moves
{ id, mode, currency: 'quote' | 'token', amountRaw, direction: 'in' | 'out', reason, at, sendKey: null, status: 'booked' }
```

### The portfolio row (Tasks 7, 12)

`bands` and `trading` are added lazily; readers use `bandsOf(p)` and `tradingOf(p)` (`src/exec/portfolio.js`):

```js
bands: {
  quoteRaw: '0', tokenRaw: '0',                // idle
  feesQuoteRaw: '0', feesTokenRaw: '0',        // collected, all time
  gasWei: '0', revertedPosts: 0, adjustQuote: 0, fills: 0, startedAt: null,
  marks: {},                                   // { '<bandId>': { sqrtPriceX96, quoteRaw, tokenRaw, feesQuoteRaw, feesTokenRaw } }
  booked: [],                                  // last 50 { id, status, revert }
  feeCursor: null,                             // { blockNumber, logIndex } of the last swap whose fees are booked
  displacedSeedQuoteRaw: '0', displacedSeedTokenRaw: '0',
  movedInQuoteRaw: '0', movedInTokenRaw: '0', movedOutQuoteRaw: '0', movedOutTokenRaw: '0',
  fillNetQuoteRaw: '0', fillNetTokenRaw: '0',  // signed: Σ of fills' changes to the positions
},
trading: { day, dayStartCapitalQuote, peakCapitalQuote },
```

### The guard and a cross (Task 5)

```js
guard = { known: boolean, why: string | null, bands: [{ id, mode, status, tickLower, tickUpper }] }
cross = { known, why, inside, reaches, behind, postTick, bandId, edge, h, count }   // CLEAR_CROSS: known, nothing set, count 0
```

### A valuation (Task 7) and the market step's answer (Task 12)

```js
valuation(...) → { capitalQuote, tokenValueShare, unrealizedQuote, tradingCapitalQuote, tradingTokenValueShare, bandBookQuote, rho, tradingMeasureQuote }
market(...) → { read, readAt, balances, portfolio, val /* null when bandsUnvalued */, effective, ref, snapshot,
                book, hasBook, tradingLiquidationQuoteRaw, rollbackEffects /* null without a book */, bandsUnvalued }
```

### The runtime (Tasks 10, 11)

```js
createBandRuntime({ config, db, readRpc, now, log, live = createLiveStub() }) → {
  init(poolInfo, { v1Table }),                                  // → Promise<void>
  settle({ nowMs }),                                            // → Promise<{ moved: false }>
  valueBook({ mode, read, portfolio, state, nowMs }),           // → { ok: true, portfolio, book, hasBook, degraded, commit } | { ok: false, why, since }
  ownActiveLiquidity(read),                                     // → Promise<bigint> (0n in Part A)
  housekeeping(),                                               // → Promise<void>
  step({ state, swapMode, m, nowMs, blocked, lockOrStop }),     // → Promise<{ moved, action, reason }>
  guardFor(swapMode),                                           // → Promise<guard>
  detectFill({ mode, trade, nowMs }),                           // → Promise<{ crossed: [bandId] }>
  detectSwaps({ swaps, tradingKey, nowMs }),                    // → Promise<[{ txHash, logIndex, bandIds, acted }]>
  removeNow({ reason, nowMs }),                                 // → Promise<'posted' | 'due' | 'nothing_to_remove'>
}
createLiveStub() → { allowed: false, init: async () => ({ ok: true }), settle: async () => ({ moved: false }), valueBook: async () => null,
                     submit: async () => { throw new Error('live bands are not built') }, housekeeping: async () => {}, removalPossible: () => false }
```

### Events (Task 15)

| Type | `data` |
| --- | --- |
| `band_placed` | `{ mode, postId, purpose, ladderId, bands: [brief] }` |
| `band_removed` | `{ mode, postId, reason, bands: [brief] }` |
| `band_converted` | `{ mode, band: brief }` |
| `band_post_failed` | `{ mode, postId, purpose, reason, revert, retrying }` |
| `band_self_cross` | `{ mode, tradeId, txHash, startTick, endTick, bandIds }` |

`brief = { id, side, index, tickLower, tickUpper, status }`.

## File structure

| File | Task | Responsibility |
| --- | --- | --- |
| `src/market/v4math.js` (new), `src/learn/replay/impact.js` | 1 | TickMath, SqrtPriceMath, LiquidityAmounts, exact; impact.js imports them |
| `src/config.js`, `src/risk/limits.js`, `src/bands/settings.js` (new), `.env.example`, README, `test/envExample.test.js`, `test/helpers/liveWorld.js` (`liveConfig`) | 2 | `BAND_*`, `BANDS_MAX_PCT*`, `OURS_ADDRESS`; `bandsMaxPct` as a runtime limit; pool checks |
| `src/bands/ladder.js` (new) | 3, 4 | orientation, the ladder, sides, the budget; `decideBands` |
| `src/bands/selfCross.js` (new) | 5 | post-trade tick, the guard rule, the fit, detection's overlap |
| `src/risk/checks.js`, `src/agent/checkContext.js`, `src/learn/replay/run.js`, `src/engine/propose.js`, `test/helpers/riskCtx.js` | 6 | `band_in_range`, `tradingCapitalQuote`, the replay's empty guard (N1), `requoteProposal` |
| `src/bands/book.js` (new), `src/exec/portfolio.js` | 7 | holdings, fills, fee share, book value, marks, moves; valuation on the whole book; `avgCost` on the total; trading baselines |
| `src/bands/paper.js` (new), `src/exec/paper.js` | 8 | paper posts, landing and reverts, gas, per-swap fees; paper fills' stored path |
| `src/bands/state.js` (new), `src/db/bands.js` (new), `src/db/state.js`, `src/db/index.js`, `src/db/swaps.js` | 9 | statuses, band mode, removal triggers and holds; repositories; defaults; indexes; swap cursors |
| `src/bands/runtime.js` (new), `src/bands/valueBook.js` (new) | 10 | the runtime, the live stub, the guard, step 9's paper valuation with the unvalued rule |
| `src/bands/step.js` (new), `src/bands/runtime.js` | 11 | step 12a (removals, holds, moves, posts, returns, closing the paper book), `removeNow`, detection |
| `src/market/pool.js`, `src/market/anomalies.js`, `src/agent/marketStep.js`, `src/agent/limitEffects.js`, `src/funding/claim.js`, `test/helpers/liveWorld.js`, `test/helpers/pool.js` | 12 | readPool's LP and seed fields; step 9 with the book; the trading measure and its limits; own liquidity; `OURS_ADDRESS` ingest |
| `src/agent/tick.js`, `src/agent/shadow.js` | 13 | the tick order of spec §A6; the trading part to the engine (N1); the fit; detection; the shadow's guard and fit |
| `src/agent/bandCommands.js` (new), `src/agent/commands.js`, `src/db/commands.js`, `src/api/operator.js`, `src/api/bands.js` (new) | 14 | `bands_on`, `bands_off`, `bands_remove_all`, `pause.removeBands`; the operator routes |
| `src/api/bands.js`, `src/api/public.js`, `src/api/serialize.js`, `src/api/learning.js`, `src/db/events.js`, `docs/API.md` | 15 | `GET /api/bands`, `/bands/posts`; status, pnl, performance and limits additions; events |
| `scripts/bandsCheck.js` (new), `package.json`, README | 16 | `npm run bands:check` |

## Task order

| # | Task | Main files |
| --- | --- | --- |
| 1 | v4 maths | `src/market/v4math.js`, `src/learn/replay/impact.js` |
| 2 | Band settings, config and the `bandsMaxPct` limit | `src/config.js`, `src/risk/limits.js`, `src/bands/settings.js` |
| 3 | The ladder: orientation, placement, sides, budget | `src/bands/ladder.js` |
| 4 | When the ladder changes: `decideBands` | `src/bands/ladder.js` |
| 5 | The self-cross guard, the fit and detection's overlap | `src/bands/selfCross.js` |
| 6 | `band_in_range`, the trading capital in the checks, and the replay (N1) | `src/risk/checks.js`, `src/agent/checkContext.js`, `src/learn/replay/run.js` |
| 7 | Book maths and valuation on the whole book | `src/bands/book.js`, `src/exec/portfolio.js` |
| 8 | The paper post model and paper fills' path | `src/bands/paper.js`, `src/exec/paper.js` |
| 9 | Band state, repositories and indexes | `src/bands/state.js`, `src/db/bands.js`, `src/db/state.js`, `src/db/index.js` |
| 10 | The runtime: stub, guard, and step 9's paper valuation | `src/bands/runtime.js`, `src/bands/valueBook.js` |
| 11 | The band step, removals, moves, closing the paper book, detection | `src/bands/step.js`, `src/bands/runtime.js` |
| 12 | Step 9 in the agent: pool fields, the book, the trading measure and limits | `src/agent/marketStep.js`, `src/agent/limitEffects.js`, `src/market/pool.js` |
| 13 | The tick and the shadow | `src/agent/tick.js`, `src/agent/shadow.js` |
| 14 | Operator commands and routes | `src/agent/bandCommands.js`, `src/agent/commands.js`, `src/api/operator.js` |
| 15 | Read routes, status, P&L, performance, limits, events | `src/api/bands.js`, `src/api/serialize.js`, `docs/API.md` |
| 16 | `npm run bands:check` and the README | `scripts/bandsCheck.js`, README |

---

## Tasks

### Task 1: v4 maths

**Spec:** §A1.2 (`v4math`), §A1.4, §A3.3, §A13 ("against v4's TickMath vectors and LiquidityAmounts"). Facts §1.6 (LiquidV's price and tick).

**Files:**
- Create: `src/market/v4math.js`
- Create: `src/market/v4math.test.js`
- Modify: `src/learn/replay/impact.js` (its local `Q96`, `U256`, `MIN_SQRT_PRICE`, `MAX_SQRT_PRICE`, `divUp`, `nextFromAmount0`, `nextFromAmount1`, `amount0Delta`, `amount1Delta` are replaced by imports; no change of behaviour)
- Test: `src/learn/replay/impact.test.js` (unchanged; it proves no change of behaviour)

**Interfaces:**
- Consumes: nothing.
- Produces: `src/market/v4math.js` exports `Q96`, `MIN_TICK` (−887272), `MAX_TICK` (887272), `MIN_SQRT_PRICE`, `MAX_SQRT_PRICE`, `mulDiv(a, b, d)`, `mulDivUp(a, b, d)`, `sqrtAtTick(tick: int) → bigint`, `tickAtSqrt(sqrtPriceX96: bigint) → int`, `amount0Delta(sa, sb, L, roundUp = false) → bigint`, `amount1Delta(sa, sb, L, roundUp = false) → bigint` (either argument order), `nextSqrtFromAmount0(sqrtP, L, amount) → bigint` (rounding up, add), `nextSqrtFromAmount1(sqrtP, L, amount) → bigint` (rounding down, add), `liquidityForAmount0(sa, sb, amount0) → bigint`, `liquidityForAmount1(sa, sb, amount1) → bigint`, `holdingsAt(sqrtP, sa, sb, L) → { amount0, amount1 }` (rounded down), `mintOwed(sqrtP, sa, sb, L) → { amount0, amount1 }` (rounded up). `impact.js` keeps exporting `MIN_SQRT_PRICE` and `MAX_SQRT_PRICE` (re-exported).

- [ ] **Step 1: Write the failing tests**

Create `src/market/v4math.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const v = require('./v4math');

const E18 = 10n ** 18n;

test('sqrtAtTick is v4 TickMath: its ends, tick 0, and the published vectors', () => {
  assert.equal(v.sqrtAtTick(0), 1n << 96n);
  assert.equal(v.sqrtAtTick(v.MIN_TICK), v.MIN_SQRT_PRICE);
  assert.equal(v.sqrtAtTick(v.MAX_TICK), v.MAX_SQRT_PRICE);
  const vectors = {
    50: 79426470787362580746886972461n,
    100: 79625275426524748796330556128n,
    150000: 143194173941309278083010301478497n,
    500000: 5697689776495288729098254600827762987878n,
    738203: 847134979253254120489401328389043031315994541n,
  };
  for (const [t, s] of Object.entries(vectors)) assert.equal(v.sqrtAtTick(Number(t)), s, `tick ${t}`);
  // 1024 and 4096 use the 0x400 and 0x1000 factors, which no vector above does.
  assert.equal(v.sqrtAtTick(1024), 83390072131320151908154831282n);
  assert.equal(v.sqrtAtTick(4096), 97234110755111693312479820774n);
  assert.equal(v.sqrtAtTick(-1024), 75273969370139069689486932538n);
  assert.throws(() => v.sqrtAtTick(887273), /outside/);
  assert.throws(() => v.sqrtAtTick(1.5), /outside/);
});

test('tickAtSqrt is the greatest tick whose price is at most the input', () => {
  for (const t of [0, 1, -1, 105004, -69078, 887271, -887272]) assert.equal(v.tickAtSqrt(v.sqrtAtTick(t)), t, `tick ${t}`);
  assert.equal(v.tickAtSqrt(v.sqrtAtTick(105000) - 1n), 104999);
  assert.equal(v.tickAtSqrt(15097897422453478032527489257885n), 105004); // LiquidV, facts §1.6
  assert.throws(() => v.tickAtSqrt(v.MAX_SQRT_PRICE), /outside/);
  assert.throws(() => v.tickAtSqrt(v.MIN_SQRT_PRICE - 1n), /outside/);
});

test('LiquidityAmounts and a band\'s amounts match the spec §A10.1 example', () => {
  const sa = v.sqrtAtTick(105600);
  const sb = v.sqrtAtTick(105800);
  const L = v.liquidityForAmount0(sa, sb, 6666600000000000000n);
  assert.equal(L, 131539408499387493098646n);
  const at = v.sqrtAtTick(105004);
  assert.deepEqual(v.mintOwed(at, sa, sb, L), { amount0: 6666600000000000000n, amount1: 0n });
  assert.deepEqual(v.holdingsAt(at, sa, sb, L), { amount0: 6666599999999999999n, amount1: 0n });
  assert.deepEqual(v.holdingsAt(v.sqrtAtTick(105700), sa, sb, L), { amount0: 3324967183993014854n, amount1: 129434642268494672894445n });
  assert.deepEqual(v.holdingsAt(sb, sa, sb, L), { amount0: 0n, amount1: 259518045862602220954572n });
  const asa = v.sqrtAtTick(104400);
  const asb = v.sqrtAtTick(104600);
  const La = v.liquidityForAmount1(asa, asb, 242072n * E18);
  assert.equal(La, 130283448870217649883609n);
  assert.equal(v.mintOwed(at, asa, asb, La).amount1, 242072n * E18);
});

test('the amount deltas round as SqrtPriceMath does, in either argument order', () => {
  const a = v.sqrtAtTick(0);
  const b = v.sqrtAtTick(200);
  const L0 = v.liquidityForAmount0(a, b, E18);
  assert.equal(L0, 100505833206951600031n);
  assert.equal(v.amount0Delta(a, b, L0, true), E18);
  assert.equal(v.amount0Delta(b, a, L0, false), E18 - 1n);
  const L1 = v.liquidityForAmount1(a, b, E18);
  assert.equal(L1, 99505833206951600031n);
  assert.equal(v.amount1Delta(b, a, L1, true), E18);
  assert.equal(v.amount1Delta(a, b, L1), E18 - 1n);
  assert.deepEqual(v.holdingsAt(v.sqrtAtTick(100), a, b, L0), { amount0: 498750065099603224n, amount1: 503762334722654427n });
});

test('the next price from an exact input moves the way v4 moves it', () => {
  const p = v.sqrtAtTick(0);
  const L = 10n ** 24n;
  assert.equal(v.nextSqrtFromAmount1(p, L, 0n), p);
  assert.equal(v.nextSqrtFromAmount1(p, L, E18), p + (E18 * v.Q96) / L);
  assert.ok(v.nextSqrtFromAmount0(p, L, E18) < p);
  assert.equal(v.nextSqrtFromAmount0(p, L, 0n), p);
});
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `node --test src/market/v4math.test.js`
Expected: FAIL, `Cannot find module './v4math'`.

- [ ] **Step 3: Write `src/market/v4math.js`**

```js
'use strict';

// Uniswap v4's integer maths, exact, in bigint (spec §A1.4): TickMath (getSqrtPriceAtTick, and
// getTickAtSqrtPrice by bisection over it, which gives the same greatest-tick answer),
// SqrtPriceMath (the amount deltas and the next price from an exact input) and LiquidityAmounts.
// The replay (src/learn/replay/impact.js) and the bands (src/bands/) share this one copy.

const Q96 = 1n << 96n;
const U256 = 1n << 256n;
const MAX_U256 = U256 - 1n;
const MIN_TICK = -887272;
const MAX_TICK = 887272;
const MIN_SQRT_PRICE = 4295128739n; // TickMath.MIN_SQRT_PRICE
const MAX_SQRT_PRICE = 1461446703485210103287273052203988822378723970342n; // TickMath.MAX_SQRT_PRICE

const mulDiv = (a, b, d) => (a * b) / d;
const mulDivUp = (a, b, d) => {
  const p = a * b;
  return p / d + (p % d === 0n ? 0n : 1n);
};
const divUp = (a, b) => a / b + (a % b === 0n ? 0n : 1n);
const ordered = (a, b) => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? [x, y] : [y, x];
};

// TickMath.getSqrtPriceAtTick's factors: bit k of |tick| multiplies by 2^128 / sqrt(1.0001^(2^k)).
const FACTORS = [
  [0x2n, 0xfff97272373d413259a46990580e213an], [0x4n, 0xfff2e50f5f656932ef12357cf3c7fdccn],
  [0x8n, 0xffe5caca7e10e4e61c3624eaa0941cd0n], [0x10n, 0xffcb9843d60f6159c9db58835c926644n],
  [0x20n, 0xff973b41fa98c081472e6896dfb254c0n], [0x40n, 0xff2ea16466c96a3843ec78b326b52861n],
  [0x80n, 0xfe5dee046a99a2a811c461f1969c3053n], [0x100n, 0xfcbe86c7900a88aedcffc83b479aa3a4n],
  [0x200n, 0xf987a7253ac413176f2b074cf7815e54n], [0x400n, 0xf3392b0822b70005940c7a398e4b70f3n],
  [0x800n, 0xe7159475a2c29b7443b29c7fa6e889d9n], [0x1000n, 0xd097f3bdfd2022b8845ad8f792aa5825n],
  [0x2000n, 0xa9f746462d870fdf8a65dc1f90e061e5n], [0x4000n, 0x70d869a156d2a1b890bb3df62baf32f7n],
  [0x8000n, 0x31be135f97d08fd981231505542fcfa6n], [0x10000n, 0x9aa508b5b7a84e1c677de54f3e99bc9n],
  [0x20000n, 0x5d6af8dedb81196699c329225ee604n], [0x40000n, 0x2216e584f5fa1ea926041bedfe98n],
  [0x80000n, 0x48a170391f7dc42444e8fa2n],
];

function sqrtAtTick(tick) {
  if (!Number.isInteger(tick) || tick < MIN_TICK || tick > MAX_TICK) throw new Error(`sqrtAtTick: tick ${tick} is outside ${MIN_TICK}..${MAX_TICK}`);
  const abs = BigInt(Math.abs(tick));
  let ratio = (abs & 0x1n) !== 0n ? 0xfffcb933bd6fad37aa2d162d1a594001n : 0x100000000000000000000000000000000n;
  for (const [bit, factor] of FACTORS) if ((abs & bit) !== 0n) ratio = (ratio * factor) >> 128n;
  if (tick > 0) ratio = MAX_U256 / ratio;
  return (ratio >> 32n) + (ratio % (1n << 32n) === 0n ? 0n : 1n);
}

// The greatest tick whose sqrtAtTick is at most `sqrtPriceX96` (TickMath.getTickAtSqrtPrice).
function tickAtSqrt(sqrtPriceX96) {
  const s = BigInt(sqrtPriceX96);
  if (s < MIN_SQRT_PRICE || s >= MAX_SQRT_PRICE) throw new Error(`tickAtSqrt: ${s} is outside v4's price range`);
  let lo = MIN_TICK;
  let hi = MAX_TICK;
  while (lo < hi) {
    const mid = Math.floor((lo + hi + 1) / 2);
    if (sqrtAtTick(mid) <= s) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

// SqrtPriceMath.getAmount0Delta / getAmount1Delta.
function amount0Delta(a, b, L, roundUp = false) {
  const [lo, hi] = ordered(a, b);
  const n1 = BigInt(L) << 96n;
  const n2 = hi - lo;
  return roundUp ? divUp(mulDivUp(n1, n2, hi), lo) : mulDiv(n1, n2, hi) / lo;
}
function amount1Delta(a, b, L, roundUp = false) {
  const [lo, hi] = ordered(a, b);
  return roundUp ? mulDivUp(BigInt(L), hi - lo, Q96) : mulDiv(BigInt(L), hi - lo, Q96);
}

// SqrtPriceMath.getNextSqrtPriceFromAmount0RoundingUp(sqrtP, L, amount, add = true).
function nextSqrtFromAmount0(sqrtP, L, amount) {
  if (amount === 0n) return sqrtP;
  const numerator1 = L << 96n;
  const product = amount * sqrtP;
  if (product < U256 && numerator1 + product < U256) return divUp(numerator1 * sqrtP, numerator1 + product);
  return divUp(numerator1, numerator1 / sqrtP + amount);
}
// SqrtPriceMath.getNextSqrtPriceFromAmount1RoundingDown(sqrtP, L, amount, add = true).
const nextSqrtFromAmount1 = (sqrtP, L, amount) => sqrtP + (amount * Q96) / L;

// LiquidityAmounts.getLiquidityForAmount0 / getLiquidityForAmount1 (spec §A3.3).
function liquidityForAmount0(sa, sb, amount0) {
  const [lo, hi] = ordered(sa, sb);
  return mulDiv(BigInt(amount0), mulDiv(lo, hi, Q96), hi - lo);
}
function liquidityForAmount1(sa, sb, amount1) {
  const [lo, hi] = ordered(sa, sb);
  return mulDiv(BigInt(amount1), Q96, hi - lo);
}

// A position's two amounts at a price: below its range all currency0, above it all currency1.
function amountsAt(sqrtP, sa, sb, L, roundUp) {
  const p = BigInt(sqrtP);
  const [lo, hi] = ordered(sa, sb);
  if (p <= lo) return { amount0: amount0Delta(lo, hi, L, roundUp), amount1: 0n };
  if (p < hi) return { amount0: amount0Delta(p, hi, L, roundUp), amount1: amount1Delta(lo, p, L, roundUp) };
  return { amount0: 0n, amount1: amount1Delta(lo, hi, L, roundUp) };
}
// What a position holds (rounded down, as a burn pays out) and what a mint owes (rounded up).
const holdingsAt = (sqrtP, sa, sb, L) => amountsAt(sqrtP, sa, sb, L, false);
const mintOwed = (sqrtP, sa, sb, L) => amountsAt(sqrtP, sa, sb, L, true);

module.exports = {
  Q96, MIN_TICK, MAX_TICK, MIN_SQRT_PRICE, MAX_SQRT_PRICE, mulDiv, mulDivUp,
  sqrtAtTick, tickAtSqrt, amount0Delta, amount1Delta, nextSqrtFromAmount0, nextSqrtFromAmount1,
  liquidityForAmount0, liquidityForAmount1, holdingsAt, mintOwed,
};
```

- [ ] **Step 4: Run the new tests**

Run: `node --test src/market/v4math.test.js`
Expected: PASS (5 tests).

- [ ] **Step 5: Make `impact.js` import the maths**

In `src/learn/replay/impact.js`, delete the local constants `Q96`, `U256`, `MIN_SQRT_PRICE`, `MAX_SQRT_PRICE`, the helper `divUp`, and the functions `nextFromAmount0`, `nextFromAmount1`, `amount0Delta`, `amount1Delta`. Add at the top:

```js
const {
  MIN_SQRT_PRICE, MAX_SQRT_PRICE, amount0Delta, amount1Delta, nextSqrtFromAmount0, nextSqrtFromAmount1,
} = require('../../market/v4math');
```

In `swapExactIn`, replace `nextFromAmount0(` with `nextSqrtFromAmount0(` and `nextFromAmount1(` with `nextSqrtFromAmount1(`. Keep `const PIPS = 1_000_000n;`, every comment, and `module.exports = { quoteOut, depthAt, modelError, MIN_SQRT_PRICE, MAX_SQRT_PRICE };`. The local `amount0Delta(a, b, liquidity)` computed `((liquidity << 96n) * (hi − lo)) / hi / lo`, which is `amount0Delta(a, b, L, false)`; `amount1Delta` likewise.

- [ ] **Step 6: Run the replay's tests and the suite**

Run: `node --test src/learn/replay/impact.test.js src/learn/replay/run.test.js src/learn/replay/sameCode.test.js && npm test`
Expected: PASS, same counts as before plus 5.

- [ ] **Step 7: Commit**

```bash
git add src/market/v4math.js src/market/v4math.test.js src/learn/replay/impact.js
git commit -m "Stage 3A: v4 maths in one place" -m "src/market/v4math.js: TickMath (getSqrtPriceAtTick and getTickAtSqrtPrice), SqrtPriceMath's deltas and next price, and LiquidityAmounts, exact in bigint and checked against v4's vectors and the spec's band example. The replay's impact.js now imports them with no change of behaviour." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Band settings, config and the `bandsMaxPct` limit

**Spec:** §A2 (unusable pools), §A5.5 (cross-key bounds), §A5.7, §A12, Decisions ("Band cap as a limit"), §A10.2 (`GET /api/limits`). Facts §1.2, §2.1.

**Files:**
- Create: `src/bands/settings.js`, `src/bands/settings.test.js`
- Modify: `src/config.js` (`LIMIT_ENV`, a `CEILING_ENV` map, `bandConfig`, `engine` hoisted to a const, `limits.bandsMaxPct`, `ceilings.bandsMaxPct`, `bands`)
- Modify: `src/risk/limits.js` (`limitBounds` names `BANDS_MAX_PCT_CEILING`)
- Modify: `.env.example` (a `# --- Bands (paper; stage 3 Part A) ---` block, and `BANDS_MAX_PCT` / `BANDS_MAX_PCT_CEILING` beside the other limits and ceilings)
- Modify: `README.md` (the configuration table: every new key with its default and bounds)
- Modify: `test/helpers/liveWorld.js` (`liveConfig` defaults `BANDS_MAX_PCT: '0'`, Plan ruling 3)
- Test: `src/config.test.js`, `test/envExample.test.js`, and the existing tests that pin the full list of runtime limits (search `maxDrawdownPct` in `*.test.js` and `test/helpers/*.js`; add `bandsMaxPct` where a test lists every limit, e.g. `LIMITS` in `test/helpers/riskCtx.js` gets `bandsMaxPct: 40`)

**Interfaces:**
- Consumes: `reader` helpers in `src/config.js` (`r.num`, `r.decimal`, `r.oneOf`, `r.address`, `fail`, `INT`), `limitBounds` in `src/risk/limits.js`.
- Produces: `config.bands` exactly as in "Shared shapes"; `config.limits.bandsMaxPct`, `config.ceilings.bandsMaxPct`; `limitBounds(config).bandsMaxPct = { moreCareful: 'lower', ceiling, env: 'BANDS_MAX_PCT_CEILING', whole: false }`. `src/bands/settings.js` exports `TICK_SPACING` (200), `EDGE_TICK` (887200), `LP_STAGES` (`['Below', 'Crossed', 'Graduated', 'LpCrossed', 'LpActive']`), `lpStageName(n) → string | null`, `poolCheck(read | null, poolInfo) → { ok, why }` (`why` ∈ `pool_tick_spacing`, `pool_sealed`, `pool_policy`), `settingsView(config, limits) → { count, sides, widthSpacings, gapSpacings, guardSpacings, behindGuardSpacings, recentreSpacings, minRecentreSec, paperLatencySec, maxPct, maxPctCeiling }`.

- [ ] **Step 1: Write the failing config tests**

Append to `src/config.test.js` (it already has a `loadConfig` import and a base env; if its base env constant has another name, use it):

```js
const BAND_BASE = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5' };
const bandCfg = (over = {}) => loadConfig({ ...BAND_BASE, ...over });

test('config.bands: the spec §A12 defaults, BAND_MIN_QUOTE defaulting to MIN_TRADE_QUOTE', () => {
  const c = bandCfg();
  assert.deepEqual({ ...c.bands }, {
    count: 3, sides: 'both', widthSpacings: 1, gapSpacings: 2, guardSpacings: 1, behindGuardSpacings: 1,
    recentreSpacings: 2, minRecentreSec: 300, minQuote: '5', paperLatencySec: 3, oursAddress: null,
  });
  assert.equal(c.limits.bandsMaxPct, 40);
  assert.equal(c.ceilings.bandsMaxPct, 60);
});

test('config.bands: each key is parsed strictly within its bounds', () => {
  assert.throws(() => bandCfg({ BAND_COUNT: '4' }), /BAND_COUNT/);
  assert.throws(() => bandCfg({ BAND_COUNT: '1.5' }), /BAND_COUNT/);
  assert.throws(() => bandCfg({ BAND_SIDES: 'middle' }), /BAND_SIDES/);
  assert.throws(() => bandCfg({ BAND_WIDTH_SPACINGS: '11' }), /BAND_WIDTH_SPACINGS/);
  assert.throws(() => bandCfg({ BAND_GAP_SPACINGS: '1' }), /BAND_GAP_SPACINGS/);
  assert.throws(() => bandCfg({ BAND_MIN_RECENTER_SEC: '59' }), /BAND_MIN_RECENTER_SEC/);
  assert.throws(() => bandCfg({ BAND_MIN_QUOTE: '0' }), /BAND_MIN_QUOTE/);
  assert.throws(() => bandCfg({ BAND_PAPER_LATENCY_SEC: '301' }), /BAND_PAPER_LATENCY_SEC/);
  assert.throws(() => bandCfg({ OURS_ADDRESS: '0x123' }), /OURS_ADDRESS/);
  assert.throws(() => bandCfg({ BANDS_MAX_PCT: '101' }), /BANDS_MAX_PCT/);
  assert.equal(bandCfg({ BAND_SIDES: 'BIDS' }).bands.sides, 'bids');
  assert.equal(bandCfg({ OURS_ADDRESS: '0xA11CE00000000000000000000000000000000A11' }).bands.oursAddress, '0xa11ce00000000000000000000000000000000a11');
});

test('config.bands: the cross-key bounds of spec §A5.5 (g ≤ G − 1, h ≤ G, R ≤ G + 1)', () => {
  assert.throws(() => bandCfg({ BAND_GUARD_SPACINGS: '2' }), /BAND_GUARD_SPACINGS: must be at most 1 with BAND_GAP_SPACINGS=2/);
  assert.equal(bandCfg({ BAND_GAP_SPACINGS: '3', BAND_GUARD_SPACINGS: '2' }).bands.guardSpacings, 2);
  assert.throws(() => bandCfg({ BAND_BEHIND_GUARD_SPACINGS: '3' }), /BAND_BEHIND_GUARD_SPACINGS/);
  assert.equal(bandCfg({ BAND_BEHIND_GUARD_SPACINGS: '2' }).bands.behindGuardSpacings, 2);
  assert.throws(() => bandCfg({ BAND_RECENTER_SPACINGS: '4' }), /BAND_RECENTER_SPACINGS/);
  assert.equal(bandCfg({ BAND_RECENTER_SPACINGS: '3' }).bands.recentreSpacings, 3);
});

test('config: SLIPPAGE_BPS above BAND_GUARD_SPACINGS × 100 is refused (spec §A5.7); stage 1\'s 50 passes', () => {
  assert.equal(bandCfg().engine.slippageBps, 50);
  assert.equal(bandCfg({ SLIPPAGE_BPS: '100' }).engine.slippageBps, 100);
  assert.throws(() => bandCfg({ SLIPPAGE_BPS: '101' }), /SLIPPAGE_BPS: 101 is above BAND_GUARD_SPACINGS × 100 = 100/);
});

test('config: BANDS_MAX_PCT above BANDS_MAX_PCT_CEILING is refused, naming the ceiling', () => {
  assert.throws(() => bandCfg({ BANDS_MAX_PCT: '61' }), /BANDS_MAX_PCT: 61 is above its ceiling BANDS_MAX_PCT_CEILING=60/);
  assert.equal(bandCfg({ BANDS_MAX_PCT: '70', BANDS_MAX_PCT_CEILING: '80' }).limits.bandsMaxPct, 70);
});
```

Append to `test/envExample.test.js`:

```js
test('every BAND_*, BANDS_* and OURS_ADDRESS setting config.js reads is in .env.example and the README', () => {
  const config = fs.readFileSync(path.join(root, 'src/config.js'), 'utf8');
  const found = new Set(config.match(/\b(?:BANDS?_[A-Z0-9_]*[A-Z0-9]|OURS_ADDRESS)\b/g) ?? []);
  for (const name of ['BANDS_MAX_PCT', 'BANDS_MAX_PCT_CEILING', 'BAND_COUNT', 'BAND_SIDES', 'BAND_WIDTH_SPACINGS', 'BAND_GAP_SPACINGS',
    'BAND_GUARD_SPACINGS', 'BAND_BEHIND_GUARD_SPACINGS', 'BAND_RECENTER_SPACINGS', 'BAND_MIN_RECENTER_SEC', 'BAND_MIN_QUOTE',
    'BAND_PAPER_LATENCY_SEC', 'OURS_ADDRESS']) assert.ok(found.has(name), `${name} is not read by src/config.js`);
  for (const name of found) {
    assert.ok(Object.hasOwn(example, name), `${name} is missing from .env.example`);
    assert.ok(mentioned(readme, name), `${name} is missing from the README`);
  }
});
```

- [ ] **Step 2: Write the failing settings and limits tests**

Create `src/bands/settings.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { TICK_SPACING, EDGE_TICK, LP_STAGES, lpStageName, poolCheck, settingsView } = require('./settings');
const { limitBounds } = require('../risk/limits');
const { liveConfig } = require('../../test/helpers/liveWorld');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');

const ZERO = '0x0000000000000000000000000000000000000000';

test('the constants of spec §A3.1 and the LP stages (docs 1480-1486)', () => {
  assert.equal(TICK_SPACING, 200);
  assert.equal(EDGE_TICK, 887200);
  assert.deepEqual(LP_STAGES, ['Below', 'Crossed', 'Graduated', 'LpCrossed', 'LpActive']);
  assert.equal(lpStageName(4), 'LpActive');
  assert.equal(lpStageName(9), null);
});

test('poolCheck: bands are off on a pool whose spacing is not 200, that is sealed, or that names a policy (spec §A2)', () => {
  const pool = poolInfoFixture();
  const read = { liquiditySealed: false, liquidityPolicy: ZERO };
  assert.deepEqual(poolCheck(read, pool), { ok: true, why: null });
  assert.deepEqual(poolCheck(null, pool), { ok: true, why: null });
  assert.deepEqual(poolCheck(read, poolInfoFixture({ key: { ...pool.key, tickSpacing: 60 } })), { ok: false, why: 'pool_tick_spacing' });
  assert.deepEqual(poolCheck({ ...read, liquiditySealed: true }, pool), { ok: false, why: 'pool_sealed' });
  assert.deepEqual(poolCheck({ ...read, liquidityPolicy: '0x00000000000000000000000000000000000000aa' }, pool), { ok: false, why: 'pool_policy' });
});

test('settingsView is the API\'s settings object (spec §A10.1)', () => {
  const c = liveConfig({ BANDS_MAX_PCT: '40' });
  assert.deepEqual(settingsView(c, { bandsMaxPct: 25 }), {
    count: 3, sides: 'both', widthSpacings: 1, gapSpacings: 2, guardSpacings: 1, behindGuardSpacings: 1,
    recentreSpacings: 2, minRecentreSec: 300, paperLatencySec: 3, maxPct: 25, maxPctCeiling: 60,
  });
});

test('bandsMaxPct is a runtime limit: lower is more careful, its ceiling is BANDS_MAX_PCT_CEILING', () => {
  const b = limitBounds(liveConfig({ BANDS_MAX_PCT: '40' })).bandsMaxPct;
  assert.deepEqual(b, { moreCareful: 'lower', ceiling: 60, env: 'BANDS_MAX_PCT_CEILING', whole: false });
});

test('liveConfig keeps the stage 1/2 agent tests free of bands unless a test opts in (Plan ruling 3)', () => {
  assert.equal(liveConfig().limits.bandsMaxPct, 0);
  assert.equal(liveConfig({ BANDS_MAX_PCT: '40' }).limits.bandsMaxPct, 40);
});
```

- [ ] **Step 3: Run them to see them fail**

Run: `node --test src/config.test.js src/bands/settings.test.js test/envExample.test.js`
Expected: FAIL (`config.bands` undefined; `Cannot find module './settings'`).

- [ ] **Step 4: Implement the config**

In `src/config.js`:

1. Add `bandsMaxPct: 'BANDS_MAX_PCT'` to `LIMIT_ENV`, and below it:

```js
// A ceiling's env name: HARD_<limit> for stage 1's, BANDS_MAX_PCT_CEILING for the band cap (spec §A12).
const CEILING_ENV = { bandsMaxPct: 'BANDS_MAX_PCT_CEILING' };
const ceilingEnvOf = (key) => CEILING_ENV[key] || `HARD_${LIMIT_ENV[key]}`;
```

2. Add the band settings reader above `deepFreeze`:

```js
// Stage 3 Part A (spec §A12). The guard, behind-guard and re-centre spacings are bounded by the gap
// (spec §A5.5: g ≤ G − 1, h ≤ G, R ≤ G + 1), and SLIPPAGE_BPS by the guard (spec §A5.7).
function bandConfig(r, { minTradeQuote, slippageBps }) {
  const gap = r.num('BAND_GAP_SPACINGS', 2, INT(2, 10));
  const bounded = (name, d, max) => {
    const v = r.num(name, d, INT(1));
    if (v > max) fail(name, `must be at most ${max} with BAND_GAP_SPACINGS=${gap}, got ${v}`);
    return v;
  };
  const minQuote = r.decimal('BAND_MIN_QUOTE', minTradeQuote);
  if (!(Number(minQuote) > 0)) fail('BAND_MIN_QUOTE', `must be above 0, got ${minQuote}`);
  const bands = {
    count: r.num('BAND_COUNT', 3, INT(1, 3)),
    sides: r.oneOf('BAND_SIDES', 'both', ['both', 'asks', 'bids']),
    widthSpacings: r.num('BAND_WIDTH_SPACINGS', 1, INT(1, 10)),
    gapSpacings: gap,
    guardSpacings: bounded('BAND_GUARD_SPACINGS', 1, gap - 1),
    behindGuardSpacings: bounded('BAND_BEHIND_GUARD_SPACINGS', 1, gap),
    recentreSpacings: bounded('BAND_RECENTER_SPACINGS', 2, gap + 1),
    minRecentreSec: r.num('BAND_MIN_RECENTER_SEC', 300, INT(60, 86_400)),
    minQuote,
    paperLatencySec: r.num('BAND_PAPER_LATENCY_SEC', 3, { min: 0, max: 300 }),
    oursAddress: r.address('OURS_ADDRESS'),
  };
  if (slippageBps > bands.guardSpacings * 100) {
    fail('SLIPPAGE_BPS', `${slippageBps} is above BAND_GUARD_SPACINGS × 100 = ${bands.guardSpacings * 100}: a start price moved that far toward a band ahead would still fill`);
  }
  return bands;
}
```

3. In `loadConfig`: add `bandsMaxPct: r.num('BANDS_MAX_PCT', 40, { min: 0, max: 100 }),` as the last key of `limits`, and `bandsMaxPct: r.num('BANDS_MAX_PCT_CEILING', 60, { min: 0, max: 100 }),` as the last key of `ceilings`. Change the ceiling loop's message to name the right variable:

```js
  for (const [k, ceiling] of Object.entries(ceilings)) {
    if (limits[k] > ceiling) fail(LIMIT_ENV[k], `${limits[k]} is above its ceiling ${ceilingEnvOf(k)}=${ceiling}`);
  }
```

4. Hoist the engine block out of the config literal so the band reader can see `slippageBps`: just before `const config = {`, add

```js
  const engine = {
    refHalflifeMin: r.num('REF_HALFLIFE_MIN', 30, { gt: 0 }),
    edgeBps: r.num('EDGE_BPS', 50, { min: 0, max: 10_000 }),
    targetTokenPct: r.num('TARGET_TOKEN_PCT', 50, { min: 0, max: 100 }),
    minTradeQuote,
    slippageBps: r.num('SLIPPAGE_BPS', 50, INT(0, 9_999)),
    deadlineSec: r.num('DEADLINE_SEC', 60, INT(1)),
  };
```

and in the literal replace the `engine: { … },` block with `engine,` and add `bands: bandConfig(r, { minTradeQuote, slippageBps: engine.slippageBps }),` after `learn: learnConfig(r, env),`.

5. Export `CEILING_ENV` beside `LIMIT_ENV`.

In `src/risk/limits.js`, give `limitBounds` the band cap's ceiling name (keep the module free of a config import):

```js
// A ceiling's env name: HARD_<limit>, except the band cap's (stage 3 spec §A12).
const CEILING_ENV = { bandsMaxPct: 'BANDS_MAX_PCT_CEILING' };
```

and in `limitBounds`, the ceiling branch becomes

```js
    } else if (Object.hasOwn(config.ceilings, key)) {
      out[key] = { moreCareful: 'lower', ceiling: config.ceilings[key], env: CEILING_ENV[key] || `HARD_${envName(key)}`, whole: false };
```

In `test/helpers/liveWorld.js`, `liveConfig` gains `BANDS_MAX_PCT: '0',` in its default env object, before `...env`, with the comment `// Plan ruling 3: stage 1/2 agent tests run with an empty band book; band tests pass '40'.`

- [ ] **Step 5: Write `src/bands/settings.js`**

```js
'use strict';

// The fixed band settings' constants and the checks on the pool (stage 3 spec §A2, §A3.1). The
// BAND_* values themselves are config.bands, validated in src/config.js with their cross-key bounds.

const TICK_SPACING = 200; // the key's tickSpacing on every Montra pool (facts §1.2): read and checked
const EDGE_TICK = 887200; // the usable range's edge at spacing 200
const LP_STAGES = Object.freeze(['Below', 'Crossed', 'Graduated', 'LpCrossed', 'LpActive']); // docs 1480-1486
const ZERO_POLICY = /^0x0{40}$/i;

const lpStageName = (n) => (Number.isInteger(n) && n >= 0 && n < LP_STAGES.length ? LP_STAGES[n] : null);

// Whether bands may sit in this pool: its spacing is 200, it is not sealed, and no liquidity policy
// is named (spec §A2; facts §2.1). Without a read only the spacing is checked. → { ok, why }.
function poolCheck(read, poolInfo) {
  const spacing = Number(poolInfo && poolInfo.key && poolInfo.key.tickSpacing);
  if (spacing !== TICK_SPACING) return { ok: false, why: 'pool_tick_spacing' };
  if (!read) return { ok: true, why: null };
  if (read.liquiditySealed === true) return { ok: false, why: 'pool_sealed' };
  if (read.liquidityPolicy !== undefined && read.liquidityPolicy !== null && !ZERO_POLICY.test(String(read.liquidityPolicy))) return { ok: false, why: 'pool_policy' };
  return { ok: true, why: null };
}

// GET /api/bands' `settings` (spec §A10.1): the fixed settings, the cap in force and its ceiling.
function settingsView(config, limits) {
  const b = config.bands;
  return {
    count: b.count, sides: b.sides, widthSpacings: b.widthSpacings, gapSpacings: b.gapSpacings, guardSpacings: b.guardSpacings,
    behindGuardSpacings: b.behindGuardSpacings, recentreSpacings: b.recentreSpacings, minRecentreSec: b.minRecentreSec,
    paperLatencySec: b.paperLatencySec, maxPct: limits && Number.isFinite(limits.bandsMaxPct) ? limits.bandsMaxPct : null,
    maxPctCeiling: config.ceilings.bandsMaxPct,
  };
}

module.exports = { TICK_SPACING, EDGE_TICK, LP_STAGES, lpStageName, poolCheck, settingsView };
```

- [ ] **Step 6: `.env.example` and the README**

In `.env.example`, add `BANDS_MAX_PCT=40` at the end of the risk-limits block with the comment `# The band book is placed at most at this % of capital (0 removes every band and returns the capital).`, and `BANDS_MAX_PCT_CEILING=60` at the end of the hard-ceilings block. Then add, after the engine block:

```
# --- Bands (stage 3 Part A: paper only; nothing is ever sent) ---
# Bands a side, 1 to 3; which sides; each band's width and the gap before the first, in 200-tick spacings.
BAND_COUNT=3
# both | asks | bids
BAND_SIDES=both
BAND_WIDTH_SPACINGS=1
BAND_GAP_SPACINGS=2
# The guard ahead of a swap (at most GAP - 1) and behind it (at most GAP), in spacings. SLIPPAGE_BPS must not exceed BAND_GUARD_SPACINGS x 100.
BAND_GUARD_SPACINGS=1
BAND_BEHIND_GUARD_SPACINGS=1
# Re-centre when the price has moved this many spacings (at most GAP + 1), at most once per BAND_MIN_RECENTER_SEC.
BAND_RECENTER_SPACINGS=2
BAND_MIN_RECENTER_SEC=300
# The smallest band, in quote units. Blank: MIN_TRADE_QUOTE.
BAND_MIN_QUOTE=
# A paper band post lands this many seconds after it is decided.
BAND_PAPER_LATENCY_SEC=3
# Only for a key-less paper instance beside a live one: the live trading wallet, so its swaps are marked ours.
OURS_ADDRESS=
```

In `README.md`'s configuration section, add one table row (or line, in the README's existing style) per new key with the same default and bounds as `.env.example`.

- [ ] **Step 7: Run the tests and the suite**

Run: `node --test src/config.test.js src/bands/settings.test.js test/envExample.test.js && npm test`
Expected: PASS. Where an existing test pins the full list of runtime limits or the limits command's result (for example a `limitsView` or `GET /api/limits` test, `test/helpers/riskCtx.js`'s `LIMITS`), add `bandsMaxPct` to that list and nothing else.

- [ ] **Step 8: Commit**

```bash
git add src/config.js src/config.test.js src/risk/limits.js src/bands/settings.js src/bands/settings.test.js .env.example README.md test/envExample.test.js test/helpers/liveWorld.js test/helpers/riskCtx.js
git commit -m "Stage 3A: band settings and the bandsMaxPct limit" -m "config.bands parses BAND_* strictly with the cross-key bounds of spec §A5.5 and refuses SLIPPAGE_BPS above the guard; bandsMaxPct is a runtime limit with its ceiling BANDS_MAX_PCT_CEILING; src/bands/settings.js holds the spacing, the LP stages and the pool checks. liveConfig defaults BANDS_MAX_PCT to 0 so stage 1/2 agent tests keep their numbers." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 3: The ladder: orientation, placement, sides, budget

**Spec:** §A3 (all), §A4.1, §A4.2. Facts §1.3, §1.7, §2.2.

**Files:**
- Create: `src/bands/ladder.js`
- Create: `src/bands/ladder.test.js`

**Interfaces:**
- Consumes: `sqrtAtTick`, `liquidityForAmount0`, `liquidityForAmount1`, `mintOwed` (Task 1); `TICK_SPACING`, `EDGE_TICK`, `config.bands` (Task 2); `toNum`, `toRaw` (`src/market/price.js`); `rowFor`, `STATE_TABLE` (`src/engine/states.js`); `clampSuggest` (`src/intel/merge.js`).
- Produces (`src/bands/ladder.js`):
  - `orientation(poolInfo) → { up: -1 | 1 }`
  - `openingTickOf(read, poolInfo) → int` (`seedTickUpper` when the quote is `currency0`, else `seedTickLower`)
  - `tokenCurrency(poolInfo)`, `quoteCurrency(poolInfo) → 'currency0' | 'currency1'`
  - `planLadder({ tick, poolInfo, openingTick, settings, sides: { asks, bids }, budget: { askTokenRaw, bidQuoteRaw, rho, minQuote } }) → { centreTick, bands: [{ side, index, tickLower, tickUpper, holds, liquidity, amountRaw, amount0Max, amount1Max }], dropped: [{ side, index, why: 'past_opening' | 'range_limit' | 'below_min' }] }` (`liquidity` and amounts bigint; `rho` quote per token in whole units; `minQuote` a number)
  - `bandSides({ settings, effective, v1Table }) → { asks: boolean, bids: boolean }`
  - `bandBudget({ capitalQuote, tokenValueShare, bandsMaxPct, rho, available: { quoteRaw, tokenRaw }, trading: { quoteRaw, tokenRaw }, reserves: { quoteRaw, tokenRaw }, poolInfo }) → { budgetQuote, targets: { askQuote, bidQuote, askTokenRaw, bidQuoteRaw }, movesIn: { quoteRaw, tokenRaw }, askTokenRaw, bidQuoteRaw }` (every `*Raw` bigint)
  - constants `OVER_CAP` (1.1), `SIZE_MARGIN_PCT` (98n)

- [ ] **Step 1: Write the failing tests**

Create `src/bands/ladder.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { orientation, openingTickOf, planLadder, bandSides, bandBudget } = require('./ladder');
const { STATE_TABLE } = require('../engine/states');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig } = require('../../test/helpers/liveWorld');

const E18 = 10n ** 18n;
const hype = poolInfoFixture(); // HYPE is currency0: the token's price rises as the tick falls (up = -1)
const tokenFirst = poolInfoFixture({ quoteIsCurrency0: false, quoteIsNative: false }); // the token is currency0 (up = +1)
const settings = liveConfig({ BANDS_MAX_PCT: '40' }).bands;
const both = { asks: true, bids: true };
const RHO = 6.6666 / 242072; // quote per token at the spec §A10.1 ask
const budget = { askTokenRaw: 3n * 242072n * E18, bidQuoteRaw: 3n * 6666600000000000000n, rho: RHO, minQuote: 1 };
const ranges = (plan, side) => plan.bands.filter((b) => b.side === side).map((b) => [b.tickLower, b.tickUpper]);
const first = (plan, side) => plan.bands.find((b) => b.side === side && b.index === 0);

test('orientation and the opening (spec §A3.1): up is -1 with the quote as currency0, +1 with the token', () => {
  assert.deepEqual(orientation(hype), { up: -1 });
  assert.deepEqual(orientation(tokenFirst), { up: 1 });
  assert.equal(openingTickOf({ seedTickLower: -887200, seedTickUpper: 169800 }, hype), 169800);
  assert.equal(openingTickOf({ seedTickLower: -169800, seedTickUpper: 887200 }, tokenFirst), -169800);
});

test('the spec §A10.1 ladder at tick 105,004 on a HYPE pool: asks below, bids above, each single-sided', () => {
  const plan = planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings, sides: both, budget });
  assert.equal(plan.centreTick, 105000);
  assert.deepEqual(ranges(plan, 'ask'), [[104400, 104600], [104200, 104400], [104000, 104200]]);
  assert.deepEqual(ranges(plan, 'bid'), [[105600, 105800], [105800, 106000], [106000, 106200]]);
  const ask0 = first(plan, 'ask');
  assert.equal(ask0.holds, 'currency1');
  assert.equal(ask0.liquidity, 130283448870217649883609n);
  assert.deepEqual([ask0.amountRaw, ask0.amount0Max, ask0.amount1Max], [242072n * E18, 0n, 242072n * E18]);
  const bid0 = first(plan, 'bid');
  assert.equal(bid0.holds, 'currency0');
  assert.equal(bid0.liquidity, 131539408499387493098646n);
  assert.deepEqual([bid0.amountRaw, bid0.amount0Max, bid0.amount1Max], [6666600000000000000n, 6666600000000000000n, 0n]);
  assert.deepEqual(plan.dropped, []);
  for (const b of plan.bands) assert.ok(b.tickUpper <= 105004 || b.tickLower > 105004, `band ${b.side}${b.index} is one-sided`);
});

test('r = 0 and r = 199: the near edges are 600 and 401 ticks up, 400 and 599 down (spec §A3.2)', () => {
  for (const [tick, up, down] of [[105000, 600, 400], [105199, 401, 599]]) {
    const plan = planLadder({ tick, poolInfo: hype, openingTick: 169800, settings, sides: both, budget });
    assert.equal(first(plan, 'bid').tickLower - tick, up, `tick ${tick}, up`);
    assert.equal(tick - first(plan, 'ask').tickUpper, down, `tick ${tick}, down`);
  }
});

test('mirrored: the token as currency0 at a negative tick puts asks above and bids below', () => {
  const plan = planLadder({ tick: -105004, poolInfo: tokenFirst, openingTick: -169800, settings, sides: both, budget });
  assert.equal(plan.centreTick, -105200, 'T0 is rounded toward -infinity');
  assert.deepEqual(ranges(plan, 'ask'), [[-104600, -104400], [-104400, -104200], [-104200, -104000]]);
  assert.deepEqual(ranges(plan, 'bid'), [[-105800, -105600], [-106000, -105800], [-106200, -106000]]);
  assert.ok(plan.bands.filter((b) => b.side === 'ask').every((b) => b.holds === 'currency0'));
  assert.ok(plan.bands.filter((b) => b.side === 'bid').every((b) => b.holds === 'currency1'));
});

test('no bid goes past the opening: cut to it, dropped when narrower than one spacing, its share split among the rest', () => {
  const plan = planLadder({ tick: 105004, poolInfo: hype, openingTick: 106000, settings, sides: both, budget });
  assert.deepEqual(ranges(plan, 'bid'), [[105600, 105800], [105800, 106000]]);
  assert.deepEqual(plan.dropped, [{ side: 'bid', index: 2, why: 'past_opening' }]);
  assert.equal(first(plan, 'bid').amountRaw, 9999900000000000000n);
  const mirrored = planLadder({ tick: -105004, poolInfo: tokenFirst, openingTick: -105800, settings, sides: both, budget });
  assert.deepEqual(ranges(mirrored, 'bid'), [[-105800, -105600]]);
});

test('every edge stays within ±887,200', () => {
  const plan = planLadder({ tick: -887000, poolInfo: tokenFirst, openingTick: null, settings, sides: both, budget });
  assert.deepEqual(ranges(plan, 'bid'), []);
  assert.deepEqual(plan.dropped.filter((d) => d.side === 'bid').map((d) => d.why), ['range_limit', 'range_limit', 'range_limit']);
  for (const b of plan.bands) assert.ok(b.tickLower >= -887200 && b.tickUpper <= 887200);
});

test('a side that is off places nothing; a band worth under BAND_MIN_QUOTE is dropped and its share stays idle', () => {
  assert.deepEqual(ranges(planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings, sides: { asks: true, bids: false }, budget }), 'bid'), []);
  const dust = planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings, sides: both, budget: { ...budget, bidQuoteRaw: 2n * E18 } });
  assert.deepEqual(ranges(dust, 'bid'), []);
  assert.deepEqual(dust.dropped.map((d) => d.why), ['below_min', 'below_min', 'below_min']);
  const one = planLadder({ tick: 105004, poolInfo: hype, openingTick: 169800, settings: { ...settings, count: 1 }, sides: both, budget });
  assert.deepEqual(ranges(one, 'bid'), [[105600, 105800]]);
  assert.equal(first(one, 'bid').amountRaw, 3n * 6666600000000000000n);
});

test('sides come from v1.0\'s table and Claude\'s suggest, which can only switch a side off (spec §A3.4)', () => {
  const eff = (state, suggest = {}) => ({ state, suggest: { allow_buys: true, allow_sells: true, ...suggest } });
  assert.deepEqual(bandSides({ settings, effective: eff('calm'), v1Table: STATE_TABLE }), both);
  assert.deepEqual(bandSides({ settings, effective: eff('trending_down'), v1Table: STATE_TABLE }), { asks: true, bids: false });
  assert.deepEqual(bandSides({ settings, effective: eff('calm', { allow_sells: false }), v1Table: STATE_TABLE }), { asks: false, bids: true });
  assert.deepEqual(bandSides({ settings, effective: eff('manipulated'), v1Table: STATE_TABLE }), { asks: false, bids: false });
  assert.deepEqual(bandSides({ settings, effective: null, v1Table: STATE_TABLE }), { asks: false, bids: false });
  assert.deepEqual(bandSides({ settings: { ...settings, sides: 'bids' }, effective: eff('calm'), v1Table: STATE_TABLE }), { asks: false, bids: true });
  // Only the table it is handed counts: the runtime hands it v1.0's (Task 10), never the active version's.
  const learned = { ...STATE_TABLE, trending_down: { ...STATE_TABLE.trending_down, allowBuys: true } };
  assert.equal(bandSides({ settings, effective: eff('trending_down'), v1Table: learned }).bids, true);
});

const budgetOf = (o) => bandBudget({
  capitalQuote: 100, tokenValueShare: 0.5, bandsMaxPct: 40, rho: 0.25, available: { quoteRaw: 0n, tokenRaw: 0n },
  trading: { quoteRaw: 50n * E18, tokenRaw: 200n * E18 }, reserves: { quoteRaw: 5n * 10n ** 16n, tokenRaw: 0n }, poolInfo: hype, ...o,
});

test('the budget (spec §A4.1): B = C × pct; asks B·s as tokens at ρ, bids B·(1 − s); each side at most 98% of what the book can use', () => {
  const b = budgetOf();
  assert.equal(b.budgetQuote, 40);
  assert.equal(b.targets.askQuote, 20);
  assert.equal(b.targets.bidQuote, 20);
  assert.equal(b.targets.askTokenRaw, 80n * E18);
  assert.equal(b.targets.bidQuoteRaw, 20n * E18);
  assert.deepEqual(b.movesIn, { quoteRaw: 20n * E18, tokenRaw: 80n * E18 });
  assert.equal(b.bidQuoteRaw, (20n * E18 * 98n) / 100n);
  assert.equal(b.askTokenRaw, (80n * E18 * 98n) / 100n);
});

test('moves in only what is short, at most what the trading part holds above its reserve; within 10% nothing moves', () => {
  const nearly = budgetOf({ available: { quoteRaw: 18n * E18, tokenRaw: 72n * E18 } });
  assert.deepEqual(nearly.movesIn, { quoteRaw: 0n, tokenRaw: 0n }, 'exactly 10% short moves nothing');
  assert.equal(nearly.bidQuoteRaw, (18n * E18 * 98n) / 100n);
  const short = budgetOf({ available: { quoteRaw: 5n * E18, tokenRaw: 0n }, trading: { quoteRaw: 10n * E18, tokenRaw: 30n * E18 } });
  assert.equal(short.movesIn.quoteRaw, 10n * E18 - 5n * 10n ** 16n, 'the trading part keeps its gas reserve');
  assert.equal(short.movesIn.tokenRaw, 30n * E18);
  assert.equal(short.bidQuoteRaw, ((5n * E18 + short.movesIn.quoteRaw) * 98n) / 100n);
  assert.equal(short.askTokenRaw, (30n * E18 * 98n) / 100n);
});

test('a cap of 0, a corrupt cap or no capital budgets nothing and moves nothing', () => {
  for (const o of [{ bandsMaxPct: 0 }, { bandsMaxPct: NaN }, { bandsMaxPct: undefined }, { capitalQuote: 0 }, { capitalQuote: NaN }]) {
    const b = budgetOf(o);
    assert.equal(b.budgetQuote, 0);
    assert.deepEqual(b.movesIn, { quoteRaw: 0n, tokenRaw: 0n });
    assert.equal(b.askTokenRaw + b.bidQuoteRaw, 0n);
  }
  assert.equal(budgetOf({ rho: 0 }).targets.askTokenRaw, 0n, 'no rate for the token: no asks');
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/bands/ladder.test.js`
Expected: FAIL, `Cannot find module './ladder'`.

- [ ] **Step 3: Write `src/bands/ladder.js`**

```js
'use strict';
const { sqrtAtTick, liquidityForAmount0, liquidityForAmount1, mintOwed } = require('../market/v4math');
const { toNum, toRaw } = require('../market/price');
const { rowFor } = require('../engine/states');
const { clampSuggest } = require('../intel/merge');
const { TICK_SPACING: S, EDGE_TICK } = require('./settings');

// The band ladder (stage 3 spec §A3) and its budget (§A4.1), pure: no database, no RPC. Ticks are
// integers, amounts bigint raw units, capital and rates numbers in whole quote units.

const OVER_CAP = 1.1; // the re-centre trigger, and the threshold above which idle capital returns
const SIZE_MARGIN_PCT = 98n; // each side is placed at most at 98% of what the book can use
const SHORT_NUM = 9n; // a currency moves in when what the book has is under 9/10 of its target
const SHORT_DEN = 10n;

const orientation = (poolInfo) => ({ up: poolInfo.quoteIsCurrency0 ? -1 : 1 });
// The price no sale can pass (PastOpening, docs 905): the seed's upper tick when the quote is
// currency0, else its lower tick (docs 1419).
const openingTickOf = (read, poolInfo) => (poolInfo.quoteIsCurrency0 ? read.seedTickUpper : read.seedTickLower);
const tokenCurrency = (poolInfo) => (poolInfo.quoteIsCurrency0 ? 'currency1' : 'currency0');
const quoteCurrency = (poolInfo) => (poolInfo.quoteIsCurrency0 ? 'currency0' : 'currency1');
const floorTo = (t) => Math.floor(t / S) * S;
const ceilTo = (t) => Math.ceil(t / S) * S;
const min = (a, b) => (a < b ? a : b);

// A side's bands before any clamp: `below` the price or `above` it (spec §A3.2's table).
function rawRanges({ T0, n, G, W, where }) {
  const out = [];
  for (let i = 0; i < n; i += 1) {
    out.push(where === 'below'
      ? { index: i, tickLower: T0 - S * (G + (i + 1) * W), tickUpper: T0 - S * (G + i * W) }
      : { index: i, tickLower: T0 + S * (1 + G + i * W), tickUpper: T0 + S * (1 + G + (i + 1) * W) });
  }
  return out;
}

// The ladder for this tick (spec §A3.2, §A3.3). Asks hold the token and sit where its price is
// higher (below the price when up = -1); bids hold the quote and sit on the other side. Every edge
// stays within ±887,200; no bid passes the opening; a band narrower than one spacing after a clamp
// is dropped. A side's amount is split equally among the bands left (Plan ruling 9), and a side
// whose bands are each worth under minQuote is dropped whole (its capital stays idle). Each band's
// liquidity holds its share, and its held currency's maximum is mintOwed rounded up; the other
// currency's maximum is 0, so a mint the price has reached reverts (facts §3.8).
function planLadder({ tick, poolInfo, openingTick, settings, sides, budget }) {
  const { up } = orientation(poolInfo);
  const T0 = floorTo(tick);
  const bands = [];
  const dropped = [];
  const plan = [
    ['ask', sides.asks, BigInt(budget.askTokenRaw || 0n), tokenCurrency(poolInfo)],
    ['bid', sides.bids, BigInt(budget.bidQuoteRaw || 0n), quoteCurrency(poolInfo)],
  ];
  for (const [side, on, amount, holds] of plan) {
    if (!on || amount <= 0n) continue;
    const where = (side === 'ask') === (up < 0) ? 'below' : 'above';
    const kept = [];
    for (const r of rawRanges({ T0, n: settings.count, G: settings.gapSpacings, W: settings.widthSpacings, where })) {
      let { tickLower, tickUpper } = r;
      let why = null;
      if (side === 'bid' && Number.isInteger(openingTick)) {
        if (up < 0 && tickUpper > openingTick) { tickUpper = floorTo(openingTick); why = 'past_opening'; }
        if (up > 0 && tickLower < openingTick) { tickLower = ceilTo(openingTick); why = 'past_opening'; }
      }
      if (tickLower < -EDGE_TICK) { tickLower = -EDGE_TICK; why = why || 'range_limit'; }
      if (tickUpper > EDGE_TICK) { tickUpper = EDGE_TICK; why = why || 'range_limit'; }
      if (tickUpper - tickLower < S) {
        dropped.push({ side, index: r.index, why: why || 'range_limit' });
        continue;
      }
      kept.push({ index: r.index, tickLower, tickUpper });
    }
    if (!kept.length) continue;
    const per = amount / BigInt(kept.length);
    const worth = side === 'bid' ? toNum(per, poolInfo.quoteDecimals) : toNum(per, poolInfo.tokenDecimals) * budget.rho;
    if (!(worth >= budget.minQuote)) {
      for (const r of kept) dropped.push({ side, index: r.index, why: 'below_min' });
      continue;
    }
    for (const r of kept) {
      const sa = sqrtAtTick(r.tickLower);
      const sb = sqrtAtTick(r.tickUpper);
      const liquidity = holds === 'currency0' ? liquidityForAmount0(sa, sb, per) : liquidityForAmount1(sa, sb, per);
      if (liquidity <= 0n) {
        dropped.push({ side, index: r.index, why: 'below_min' });
        continue;
      }
      const owed = mintOwed(holds === 'currency0' ? sa : sb, sa, sb, liquidity);
      const amountRaw = holds === 'currency0' ? owed.amount0 : owed.amount1;
      bands.push({
        side, index: r.index, tickLower: r.tickLower, tickUpper: r.tickUpper, holds, liquidity, amountRaw,
        amount0Max: holds === 'currency0' ? amountRaw : 0n, amount1Max: holds === 'currency1' ? amountRaw : 0n,
      });
    }
  }
  return { centreTick: T0, bands, dropped };
}

// Which sides may hold bands (spec §A3.4): BAND_SIDES, then v1.0's state table and Claude's
// suggest, which can only switch a side off. Asks need sells allowed, bids need buys. v1.0 is never
// rewritten, so no learned version moves a band.
function bandSides({ settings, effective, v1Table }) {
  const state = effective && effective.state;
  if (!state || state === 'manipulated' || state === 'unknown') return { asks: false, bids: false };
  const row = rowFor(state, v1Table);
  const suggest = clampSuggest(effective.suggest);
  return {
    asks: settings.sides !== 'bids' && Boolean(row.allowSells) && suggest.allow_sells,
    bids: settings.sides !== 'asks' && Boolean(row.allowBuys) && suggest.allow_buys,
  };
}

// The budget at a placement or re-centre (spec §A4.1). C is the row's whole capital, s its token
// value share and rho its liquidation rate per token, all from step 9's valuation. `available` is
// what the book will hold once this post's burns land; `trading` the trading part's holdings and
// `reserves` what it keeps (the gas reserve, when HYPE is the quote). A currency more than 10% short
// of its target moves in min(target − available, trading above its reserve); each side is then
// min(target, (available + moved in) × 0.98).
function bandBudget({ capitalQuote, tokenValueShare, bandsMaxPct, rho, available, trading, reserves, poolInfo }) {
  const pct = Number.isFinite(bandsMaxPct) && bandsMaxPct > 0 ? bandsMaxPct : 0;
  const C = Number.isFinite(capitalQuote) && capitalQuote > 0 ? capitalQuote : 0;
  const s = Number.isFinite(tokenValueShare) ? Math.min(1, Math.max(0, tokenValueShare)) : 0;
  const budgetQuote = (C * pct) / 100;
  const askQuote = budgetQuote * s;
  const bidQuote = budgetQuote * (1 - s);
  const askTokenRaw = Number.isFinite(rho) && rho > 0 ? toRaw(askQuote / rho, poolInfo.tokenDecimals) : 0n;
  const bidQuoteRaw = toRaw(bidQuote, poolInfo.quoteDecimals);
  const moveIn = (target, have, holding, keep) => {
    if (target <= 0n || have * SHORT_DEN >= target * SHORT_NUM) return 0n;
    const spare = holding > keep ? holding - keep : 0n;
    return min(target - have, spare);
  };
  const movesIn = {
    quoteRaw: moveIn(bidQuoteRaw, available.quoteRaw, trading.quoteRaw, reserves.quoteRaw),
    tokenRaw: moveIn(askTokenRaw, available.tokenRaw, trading.tokenRaw, reserves.tokenRaw),
  };
  const usable = (have, moved) => ((have + moved) * SIZE_MARGIN_PCT) / 100n;
  return {
    budgetQuote,
    targets: { askQuote, bidQuote, askTokenRaw, bidQuoteRaw },
    movesIn,
    askTokenRaw: min(askTokenRaw, usable(available.tokenRaw, movesIn.tokenRaw)),
    bidQuoteRaw: min(bidQuoteRaw, usable(available.quoteRaw, movesIn.quoteRaw)),
  };
}

module.exports = {
  OVER_CAP, SIZE_MARGIN_PCT, orientation, openingTickOf, tokenCurrency, quoteCurrency, planLadder, bandSides, bandBudget,
};
```

- [ ] **Step 4: Run the tests**

Run: `node --test src/bands/ladder.test.js`
Expected: PASS (10 tests).

- [ ] **Step 5: Commit**

```bash
git add src/bands/ladder.js src/bands/ladder.test.js
git commit -m "Stage 3A: the band ladder and its budget" -m "planLadder places up to three bands a side, a gap of two spacings from the price, single-sided, clamped to the usable range and the opening, sized by v4's LiquidityAmounts with the held currency's maximum rounded up; bandSides reads v1.0's table and Claude's suggest; bandBudget sizes the 40% cap from the whole capital with the move-in minimum and the 98% margin." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: When the ladder changes: `decideBands`

**Spec:** §A4.3 (all), §A9 (removals ahead of everything; holds), §A5.5 (`R ≤ G + 1`).

**Files:**
- Modify: `src/bands/ladder.js` (add `isConverted`, `decideBands`)
- Modify: `src/bands/ladder.test.js`

**Interfaces:**
- Consumes: `holdingsAt`, `sqrtAtTick` (Task 1); `bandSides`, `OVER_CAP` (Task 3).
- Produces:
  - `isConverted(band, sqrtPriceX96) → boolean` (the band holds none of its own currency at that price)
  - `decideBands({ nowSec, read, settings, bandsState, counted, inFlight, effective, v1Table, holds, removal, book }) → { action: 'remove_all' | 'place' | 'recentre' | 'none', reason }`. `bandsState` is Task 9's `bandsStateOf(state)` (`{ ladder, lastPostAt, removedAt, … }`); `counted` the row's counted band documents; `inFlight` a boolean; `holds` Task 9's `bandHolds(...)` (array of names); `removal` Task 9's `removalTrigger(...)` (`null | { reason, returnCapital }`); `book = { valueQuote, budgetQuote, placeable: { asks, bids } }`.
  - Reasons: `remove_all` → the removal's reason; `none` → `nothing_to_remove`, `removal_waits_for_post`, `hold:<name>`, `in_flight`, `interval`, `nothing_to_place`, `steady`; `place` → `no_bands`; `recentre` → `moved`, `converted`, `over_cap`, `sides`.

- [ ] **Step 1: Write the failing tests**

Append to `src/bands/ladder.test.js`:

```js
const { decideBands, isConverted } = require('./ladder');
const { sqrtAtTick } = require('../market/v4math');

const NOW = 1_800_000_000;
const ago = (sec) => new Date((NOW - sec) * 1000);
const readAt = (tick) => ({ tick, sqrtPriceX96: sqrtAtTick(tick), blockTime: NOW });
const calm = { state: 'calm', suggest: { allow_buys: true, allow_sells: true } };
const bidBand = (o = {}) => ({ id: 74, side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, holds: 'currency0', liquidity: '131539408499387493098646', status: 'live', ...o });
const askBand = (o = {}) => ({ id: 71, side: 'ask', index: 0, tickLower: 104400, tickUpper: 104600, holds: 'currency1', liquidity: '130283448870217649883609', status: 'live', ...o });
const steady = { ladder: { id: 12, mode: 'paper', centreTick: 105000 }, lastPostAt: ago(400), removedAt: null };
const fullBook = { valueQuote: 40, budgetQuote: 40, placeable: { asks: true, bids: true } };
const decide = (o = {}) => decideBands({
  nowSec: NOW, read: readAt(105004), settings, bandsState: steady, counted: [bidBand(), askBand()], inFlight: false,
  effective: calm, v1Table: STATE_TABLE, holds: [], removal: null, book: fullBook, ...o,
});

test('isConverted: a band holds none of its own currency once the price has crossed it', () => {
  assert.equal(isConverted(bidBand(), sqrtAtTick(105004)), false);
  assert.equal(isConverted(bidBand(), sqrtAtTick(105700)), false, 'half converted');
  assert.equal(isConverted(bidBand(), sqrtAtTick(105850)), true);
  assert.equal(isConverted(askBand(), sqrtAtTick(104300)), true);
});

test('a removal comes ahead of everything, even with no read and under every hold (spec §A4.3 step 1)', () => {
  assert.deepEqual(decide({ removal: { reason: 'kill', returnCapital: false }, read: null, holds: ['no_read', 'pause_operator'] }), { action: 'remove_all', reason: 'kill' });
  assert.deepEqual(decide({ removal: { reason: 'kill' }, inFlight: true }), { action: 'none', reason: 'removal_waits_for_post' });
  assert.deepEqual(decide({ removal: { reason: 'bands_off', returnCapital: true }, counted: [] }), { action: 'none', reason: 'nothing_to_remove' });
});

test('holds, then a post in flight, keep the bands and decide nothing (steps 2 and 3)', () => {
  assert.deepEqual(decide({ holds: ['trade_pending'], read: readAt(105404) }), { action: 'none', reason: 'hold:trade_pending' });
  assert.deepEqual(decide({ inFlight: true, read: readAt(105404) }), { action: 'none', reason: 'in_flight' });
  assert.deepEqual(decide({ read: null }), { action: 'none', reason: 'hold:no_read' });
});

test('place: no bands, a fresh read, and BAND_MIN_RECENTER_SEC since the last post and the last removal (step 4)', () => {
  assert.deepEqual(decide({ counted: [], bandsState: { ...steady, lastPostAt: ago(300) } }), { action: 'place', reason: 'no_bands' });
  assert.deepEqual(decide({ counted: [], bandsState: { ...steady, lastPostAt: ago(299) } }), { action: 'none', reason: 'interval' });
  assert.deepEqual(decide({ counted: [], bandsState: { ...steady, removedAt: ago(100) } }), { action: 'none', reason: 'interval' });
  assert.deepEqual(decide({ counted: [], bandsState: { ladder: null, lastPostAt: null, removedAt: null } }), { action: 'place', reason: 'no_bands' });
  assert.deepEqual(decide({ counted: [], book: { ...fullBook, placeable: { asks: false, bids: false } } }), { action: 'none', reason: 'nothing_to_place' });
});

test('re-centre when T0 has moved R spacings; R ≤ G + 1 makes it fire before the price reaches a band (step 5, §A5.5)', () => {
  assert.deepEqual(decide({ read: readAt(105404) }), { action: 'recentre', reason: 'moved' });
  assert.deepEqual(decide({ read: readAt(105399) }), { action: 'none', reason: 'steady' });
  assert.deepEqual(decide({ read: readAt(104600) }), { action: 'recentre', reason: 'moved' });
  assert.ok(settings.recentreSpacings <= settings.gapSpacings + 1, 'the nearest bid starts G + 1 spacings above T0');
  assert.deepEqual(decide({ read: readAt(105404), bandsState: { ...steady, lastPostAt: ago(200) } }), { action: 'none', reason: 'interval' });
});

test('re-centre on a converted band, a book over 1.1 × the cap, or a side the state turned off or on (step 5)', () => {
  const near = { ...steady, ladder: { ...steady.ladder, centreTick: 105600 } };
  assert.deepEqual(decide({ read: readAt(105850), bandsState: near }), { action: 'recentre', reason: 'converted' });
  assert.deepEqual(decide({ book: { ...fullBook, valueQuote: 44.01 } }), { action: 'recentre', reason: 'over_cap' });
  assert.deepEqual(decide({ book: { ...fullBook, valueQuote: 44 } }), { action: 'none', reason: 'steady' });
  const trendingDown = { state: 'trending_down', suggest: { allow_buys: true, allow_sells: true } };
  assert.deepEqual(decide({ effective: trendingDown }), { action: 'recentre', reason: 'sides' });
  assert.deepEqual(decide({ counted: [bidBand()] }), { action: 'recentre', reason: 'sides' }, 'asks are placeable but none is placed');
  assert.deepEqual(decide({ counted: [bidBand()], book: { ...fullBook, placeable: { asks: false, bids: true } } }), { action: 'none', reason: 'steady' });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/bands/ladder.test.js`
Expected: FAIL, `decideBands is not a function`.

- [ ] **Step 3: Add `isConverted` and `decideBands` to `src/bands/ladder.js`**

Add `holdingsAt` to the `v4math` import, then before `module.exports`:

```js
// Whether a band holds none of the currency it was placed with: the price has crossed it whole.
function isConverted(band, sqrtPriceX96) {
  const sa = sqrtAtTick(band.tickLower);
  const sb = sqrtAtTick(band.tickUpper);
  const h = holdingsAt(BigInt(sqrtPriceX96), sa, sb, BigInt(band.liquidity));
  return (band.holds === 'currency0' ? h.amount0 : h.amount1) === 0n;
}

// Seconds from a stored Date to nowSec; Infinity when there is none.
const since = (nowSec, d) => (d === null || d === undefined ? Infinity : nowSec - Math.floor(new Date(d).getTime() / 1000));

// What the band step does this tick (spec §A4.3), in order: a removal ahead of everything (it waits
// only for a post in flight); then holds; then a post in flight; then place or re-centre, at most
// once per BAND_MIN_RECENTER_SEC. `book.placeable` names the sides planLadder would place a band on
// at the budget's targets now (Plan ruling 10).
function decideBands({ nowSec, read, settings, bandsState, counted, inFlight, effective, v1Table, holds, removal, book }) {
  if (removal) {
    if (!counted.length) return { action: 'none', reason: 'nothing_to_remove' };
    if (inFlight) return { action: 'none', reason: 'removal_waits_for_post' };
    return { action: 'remove_all', reason: removal.reason };
  }
  if (holds.length) return { action: 'none', reason: `hold:${holds[0]}` };
  if (inFlight) return { action: 'none', reason: 'in_flight' };
  if (!read) return { action: 'none', reason: 'hold:no_read' };
  const wait = settings.minRecentreSec;
  const placeable = (book && book.placeable) || { asks: false, bids: false };
  if (!counted.length) {
    if (since(nowSec, bandsState.lastPostAt) < wait || since(nowSec, bandsState.removedAt) < wait) return { action: 'none', reason: 'interval' };
    return placeable.asks || placeable.bids ? { action: 'place', reason: 'no_bands' } : { action: 'none', reason: 'nothing_to_place' };
  }
  if (since(nowSec, bandsState.lastPostAt) < wait) return { action: 'none', reason: 'interval' };
  const ladder = bandsState.ladder;
  const T0 = floorTo(read.tick);
  if (ladder && Number.isInteger(ladder.centreTick) && Math.abs(T0 - ladder.centreTick) >= settings.recentreSpacings * S) return { action: 'recentre', reason: 'moved' };
  if (counted.some((b) => b.status === 'live' && isConverted(b, read.sqrtPriceX96))) return { action: 'recentre', reason: 'converted' };
  if (book && Number.isFinite(book.valueQuote) && Number.isFinite(book.budgetQuote) && book.valueQuote > OVER_CAP * book.budgetQuote) {
    return { action: 'recentre', reason: 'over_cap' };
  }
  const sides = bandSides({ settings, effective, v1Table });
  const has = { asks: counted.some((b) => b.side === 'ask'), bids: counted.some((b) => b.side === 'bid') };
  if ((has.asks && !sides.asks) || (has.bids && !sides.bids)) return { action: 'recentre', reason: 'sides' };
  if ((placeable.asks && !has.asks) || (placeable.bids && !has.bids)) return { action: 'recentre', reason: 'sides' };
  return { action: 'none', reason: 'steady' };
}
```

Add `isConverted` and `decideBands` to `module.exports`.

- [ ] **Step 4: Run the tests**

Run: `node --test src/bands/ladder.test.js`
Expected: PASS (16 tests).

- [ ] **Step 5: Commit**

```bash
git add src/bands/ladder.js src/bands/ladder.test.js
git commit -m "Stage 3A: decideBands" -m "A removal ahead of everything, then holds, a post in flight, place, and re-centre on a move of R spacings, a converted band, a book over 1.1 × the cap, or a side the state switched, at most once per BAND_MIN_RECENTER_SEC (spec §A4.3)." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: The self-cross guard, the fit and detection's overlap

**Spec:** §A5.1 to §A5.8, §A1.4 (`selfCross` row). Facts §1.6, §1.7, §3.8.

**Files:**
- Create: `src/bands/selfCross.js`
- Create: `src/bands/selfCross.test.js`

**Interfaces:**
- Consumes: `sqrtAtTick`, `tickAtSqrt`, `Q96`, `MIN_TICK`, `MAX_TICK` (Task 1); `quoteOut` (`src/learn/replay/impact.js`; it throws an error with `refused: true` past v4's price limits); `orientation` (Task 3); `TICK_SPACING` (Task 2).
- Produces (`src/bands/selfCross.js`):
  - `CLEAR_CROSS` (frozen `{ known: true, why: null, inside: false, reaches: false, behind: false, postTick: null, bandId: null, edge: null, h: null, count: 0 }`)
  - `directionOf(proposal, poolInfo) → 1 | -1` (the way the swap moves the tick)
  - `postTradeTick({ proposal, read, poolInfo }) → { tick, sqrtPriceX96 }` (`proposal` needs `action`, `amountInRaw`, `feePips`; `read` needs `sqrtPriceX96`, `seedLiquidity`, `lpFee`)
  - `bandCross({ proposal, read, poolInfo, guard, settings }) → cross` (shape in "Shared shapes"; `h` is in spacings)
  - `bandRoom({ proposal, read, poolInfo, edge }) → bigint`
  - `fitToBands({ proposal, read, poolInfo, guard, settings, requote, minTradeQuote }) → Promise<{ proposal, cross, shrunk?: true } | { wait: 'band_room', cross }>`; `requote(amountInRaw: bigint) → Promise<proposal>`
  - `crossedBands({ startSqrtX96, endSqrtX96, bands }) → [bandId]`

- [ ] **Step 1: Write the failing tests**

Create `src/bands/selfCross.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { CLEAR_CROSS, postTradeTick, bandCross, bandRoom, fitToBands, crossedBands } = require('./selfCross');
const { sqrtAtTick, tickAtSqrt } = require('../market/v4math');
const { quoteOut } = require('../learn/replay/impact');
const { planLadder } = require('./ladder');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig } = require('../../test/helpers/liveWorld');

const E18 = 10n ** 18n;
const SEED = 205600513195795932137885n; // the seed's liquidity on a 1e9-supply HYPE row (facts §1.7)
const settings = liveConfig({ BANDS_MAX_PCT: '40' }).bands;
const hype = poolInfoFixture();
const tokenFirst = poolInfoFixture({ quoteIsCurrency0: false, quoteIsNative: false });
const at = (tick, o = {}) => ({ blockNumber: 1, tick, sqrtPriceX96: sqrtAtTick(tick), seedLiquidity: SEED, lpFee: 0, ...o });
// LiquidV's own price at block 15,493,018 (facts §1.6): tick 105,004.
const READ = { blockNumber: 1, tick: 105004, sqrtPriceX96: 15097897422453478032527489257885n, seedLiquidity: SEED, lpFee: 0 };
const ASK = { id: 71, mode: 'paper', status: 'live', tickLower: 104400, tickUpper: 104600 };
const BID = { id: 74, mode: 'paper', status: 'live', tickLower: 105600, tickUpper: 105800 };
const GUARD = { known: true, why: null, bands: [ASK, BID] };
const buy = (quote) => ({ action: 'buy', amountInRaw: quote, amountInQuote: Number(quote) / 1e18, feePips: 10000, reason: 'd -2.00%' });
const sell = (tokens) => ({ action: 'sell', amountInRaw: tokens, amountInQuote: 1, feePips: 10000, reason: 'd +2.00%' });
const cross = (proposal, o = {}) => bandCross({ proposal, read: READ, poolInfo: hype, guard: GUARD, settings, ...o });
const BUY_ROOM = 11218044625679366700n; // the largest buy whose end stays at tick 104,800 or above
const SELL_ROOM = 781793393834553249508629n; // the largest sale whose end stays at tick 105,399 or below

test('postTradeTick runs the replay\'s single-range step at the seed\'s liquidity, the hook fee off a buy\'s input', () => {
  assert.equal(postTradeTick({ proposal: buy(5n * E18), read: READ, poolInfo: hype }).tick, 104913);
  assert.equal(postTradeTick({ proposal: buy(12n * E18), read: READ, poolInfo: hype }).tick, 104785);
  assert.equal(postTradeTick({ proposal: sell(300000n * E18), read: READ, poolInfo: hype }).tick, 105157);
  assert.equal(postTradeTick({ proposal: buy(5n * E18), read: at(-105004), poolInfo: tokenFirst }).tick, -104913, 'mirrored: a buy moves the tick up');
});

test('the estimate is exact on a seed-only pool and never short where outside LPs sit (spec §A5.3)', () => {
  const est = postTradeTick({ proposal: buy(12n * E18), read: READ, poolInfo: hype });
  const exact = quoteOut({ sqrtPriceX96: READ.sqrtPriceX96, liquidity: SEED, feePips: 10000, lpFeePips: 0, side: 'buy', amountInRaw: 12n * E18, poolMeta: hype });
  assert.equal(est.sqrtPriceX96, exact.sqrtPriceAfterX96);
  const withOutside = quoteOut({ sqrtPriceX96: READ.sqrtPriceX96, liquidity: 2n * SEED, feePips: 10000, lpFeePips: 0, side: 'buy', amountInRaw: 12n * E18, poolMeta: hype });
  assert.equal(tickAtSqrt(withOutside.sqrtPriceAfterX96), 104895);
  assert.ok(est.tick <= 104895, 'the estimate moves at least as far as the real swap');
});

test('the rule, ahead, at the exact edges (spec §A5.4): a buy toward the asks below, a sale toward the bids above', () => {
  assert.deepEqual(cross(buy(5n * E18)), { ...CLEAR_CROSS, postTick: 104913, count: 2, h: 1 });
  assert.equal(cross(buy(BUY_ROOM)).reaches, false, 'post 104,800 = b + g·S is allowed');
  const over = cross(buy(BUY_ROOM + 10n ** 15n));
  assert.deepEqual([over.reaches, over.bandId, over.edge, over.postTick], [true, 71, 104800, 104799]);
  assert.equal(cross(sell(SELL_ROOM)).reaches, false, 'post 105,399 is allowed');
  const up = cross(sell(SELL_ROOM + E18));
  assert.deepEqual([up.reaches, up.bandId, up.edge, up.postTick], [true, 74, 105400, 105400]);
});

test('the rule, mirrored: with the token as currency0 a buy moves up toward the asks above', () => {
  const guard = { known: true, bands: [{ id: 81, tickLower: -104600, tickUpper: -104400 }, { id: 84, tickLower: -105800, tickUpper: -105600 }] };
  const m = (proposal, tick = -105004) => bandCross({ proposal, read: at(tick), poolInfo: tokenFirst, guard, settings });
  assert.equal(m(buy(5n * E18)).reaches, false);
  const big = m(buy(12n * E18));
  assert.deepEqual([big.reaches, big.bandId, big.edge], [true, 81, -104800]);
  const behind = m(sell(1000n * E18), -104799);
  assert.deepEqual([behind.behind, behind.bandId], [true, 81], 'a sale moves down, away from the ask 199 ticks above');
  assert.equal(m(sell(1000n * E18), -104801).behind, false);
});

test('inside a band, and within h spacings behind, refuse whatever the size', () => {
  const inside = bandCross({ proposal: buy(E18), read: at(104500), poolInfo: hype, guard: GUARD, settings });
  assert.deepEqual([inside.inside, inside.bandId], [true, 71]);
  const behindBuy = bandCross({ proposal: buy(E18), read: at(105401), poolInfo: hype, guard: GUARD, settings });
  assert.deepEqual([behindBuy.behind, behindBuy.bandId, behindBuy.edge, behindBuy.h], [true, 74, 105600, 1]);
  assert.equal(bandCross({ proposal: buy(E18), read: at(105400), poolInfo: hype, guard: GUARD, settings }).behind, false);
  assert.equal(bandCross({ proposal: sell(1000n * E18), read: at(104799), poolInfo: hype, guard: GUARD, settings }).behind, true);
  assert.equal(bandCross({ proposal: sell(1000n * E18), read: at(104800), poolInfo: hype, guard: GUARD, settings }).behind, false);
});

test('the room the defaults leave (spec §A5.5): 200 to 399 ticks each way, just after a placement', () => {
  for (const tick of [105000, 105100, 105199]) {
    const plan = planLadder({ tick, poolInfo: hype, openingTick: 169800, settings, sides: { asks: true, bids: true }, budget: { askTokenRaw: 3n * E18, bidQuoteRaw: 3n * E18, rho: 10, minQuote: 0.0001 } });
    const guard = { known: true, bands: plan.bands.map((b, i) => ({ id: i + 1, tickLower: b.tickLower, tickUpper: b.tickUpper })) };
    const upEdge = bandCross({ proposal: sell(10n ** 30n), read: at(tick), poolInfo: hype, guard, settings }).edge;
    const downEdge = bandCross({ proposal: buy(10n ** 25n), read: at(tick), poolInfo: hype, guard, settings }).edge;
    const upRoom = upEdge - 1 - tick;
    const downRoom = tick - downEdge;
    assert.ok(upRoom >= 200 && upRoom <= 399, `tick ${tick}: ${upRoom} up`);
    assert.ok(downRoom >= 200 && downRoom <= 399, `tick ${tick}: ${downRoom} down`);
    assert.equal(bandCross({ proposal: buy(E18), read: at(tick), poolInfo: hype, guard, settings }).behind, false, 'a fresh ladder never blocks behind');
  }
});

test('pending bands count like live ones; an unknown guard, or a counted band with no seed liquidity, fails closed', () => {
  const pending = { known: true, bands: [{ ...ASK, status: 'pending_mint' }, { ...BID, status: 'pending_burn' }] };
  assert.equal(cross(buy(12n * E18), { guard: pending }).reaches, true);
  assert.deepEqual(cross(buy(E18), { guard: { known: false, why: 'own band #9 is unknown', bands: [] } }), { known: false, why: 'own band #9 is unknown', count: 0 });
  assert.equal(cross(buy(E18), { guard: undefined }).known, false);
  const noSeed = cross(buy(E18), { read: { ...READ, seedLiquidity: 0n } });
  assert.deepEqual([noSeed.known, noSeed.why], [false, 'the pool read has no seed liquidity']);
  assert.deepEqual(cross(buy(E18), { read: { ...READ, seedLiquidity: undefined }, guard: { known: true, bands: [] } }), CLEAR_CROSS, 'nothing counted: nothing to reach (Plan ruling 4)');
});

test('bandRoom is the closed-form room, grossed up for the LP fee and, on a buy, the hook\'s part', () => {
  assert.equal(bandRoom({ proposal: buy(1n), read: READ, poolInfo: hype, edge: 104800 }), BUY_ROOM);
  assert.equal(bandRoom({ proposal: sell(1n), read: READ, poolInfo: hype, edge: 105400 }), SELL_ROOM);
  const lpRead = { ...READ, lpFee: 3000 };
  const withLp = bandRoom({ proposal: buy(1n), read: lpRead, poolInfo: hype, edge: 104800 });
  assert.equal(withLp, 11217806672204501755n);
  assert.equal(postTradeTick({ proposal: buy(withLp), read: lpRead, poolInfo: hype }).tick, 104800);
  assert.equal(bandRoom({ proposal: buy(1n), read: READ, poolInfo: hype, edge: 105100 }), 0n, 'an edge behind the swap leaves no room');
});

test('fitToBands: clear keeps the proposal; reaching shrinks it to the room and re-quotes; inside, behind or under the minimum waits', async () => {
  const asked = [];
  const requote = async (amountInRaw) => {
    asked.push(amountInRaw);
    return { ...buy(amountInRaw), reason: 'd -2.00%; fit to own bands' };
  };
  const fit = (proposal, o = {}) => fitToBands({ proposal, read: READ, poolInfo: hype, guard: GUARD, settings, requote, minTradeQuote: '1', ...o });
  const small = buy(5n * E18);
  assert.equal((await fit(small)).proposal, small);
  const shrunk = await fit(buy(12n * E18));
  assert.deepEqual(asked, [BUY_ROOM]);
  assert.equal(shrunk.shrunk, true);
  assert.equal(shrunk.proposal.amountInRaw, BUY_ROOM);
  assert.ok(shrunk.proposal.reason.endsWith('; fit to own bands'));
  assert.equal(shrunk.cross.reaches, false, 'the fitted swap is checked forward');
  assert.equal((await fit(buy(12n * E18), { minTradeQuote: '12' })).wait, 'band_room');
  assert.equal((await fit(buy(E18), { read: at(104500) })).wait, 'band_room', 'inside');
  assert.equal((await fit(buy(E18), { read: at(105401) })).wait, 'band_room', 'behind');
  const unknown = await fit(small, { guard: { known: false, why: 'x', bands: [] } });
  assert.equal(unknown.proposal, small, 'unknown is left to band_in_range, which blocks it and says why');
});

test('crossedBands: overlapping a band\'s range is a cross; touching an edge is not (spec §A5.8)', () => {
  const bands = [ASK, BID];
  assert.deepEqual(crossedBands({ startSqrtX96: sqrtAtTick(105000), endSqrtX96: sqrtAtTick(104600), bands }), []);
  assert.deepEqual(crossedBands({ startSqrtX96: sqrtAtTick(105000), endSqrtX96: sqrtAtTick(104599), bands }), [71]);
  assert.deepEqual(crossedBands({ startSqrtX96: sqrtAtTick(104300), endSqrtX96: sqrtAtTick(105700), bands }), [71, 74], 'either direction, both bands');
  assert.deepEqual(crossedBands({ startSqrtX96: sqrtAtTick(105600), endSqrtX96: sqrtAtTick(105000), bands }), []);
  assert.deepEqual(crossedBands({ startSqrtX96: null, endSqrtX96: sqrtAtTick(105000), bands }), []);
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/bands/selfCross.test.js`
Expected: FAIL, `Cannot find module './selfCross'`.

- [ ] **Step 3: Write `src/bands/selfCross.js`**

```js
'use strict';
const { sqrtAtTick, tickAtSqrt, Q96, MIN_TICK, MAX_TICK } = require('../market/v4math');
const { quoteOut } = require('../learn/replay/impact');
const { TICK_SPACING: S } = require('./settings');
const { orientation } = require('./ladder');

// The self-cross guard (stage 3 spec §A5): no swap is sent that its guard says could reach one of
// ELYMM's bands, and every executed swap's path is checked against them. Pure. A buy moves the
// token's price up, toward the asks; a sale moves it down, toward the bids; the rule is geometric.

const PIPS = 1_000_000n;
const FIT_TRIES = 20; // Plan ruling 24
const CLEAR_CROSS = Object.freeze({ known: true, why: null, inside: false, reaches: false, behind: false, postTick: null, bandId: null, edge: null, h: null, count: 0 });

// The way a swap moves the tick: a buy moves it `up`, a sale the other way.
const directionOf = (proposal, poolInfo) => (proposal.action === 'buy' ? 1 : -1) * orientation(poolInfo).up;
// The hook's part of the proposal's fee: the pool's LP fee is charged by v4 itself (docs 1432).
const hookPipsOf = (proposal, read) => Math.max(0, Number(proposal.feePips) - (Number(read.lpFee) || 0));

// Where the swap's own move ends (spec §A5.3): the replay's v4 single-range step from the read's
// price at the seed's liquidity, the hook's part off a buy's input and the LP fee on what the pool
// swaps. At least the seed is in range everywhere a swap can go, so the move is never short.
function postTradeTick({ proposal, read, poolInfo }) {
  const out = quoteOut({
    sqrtPriceX96: read.sqrtPriceX96, liquidity: read.seedLiquidity, feePips: hookPipsOf(proposal, read), lpFeePips: Number(read.lpFee) || 0,
    side: proposal.action, amountInRaw: BigInt(proposal.amountInRaw), poolMeta: poolInfo,
  });
  return { tick: tickAtSqrt(out.sqrtPriceAfterX96), sqrtPriceX96: out.sqrtPriceAfterX96 };
}

// The rule of spec §A5.4 against every counted band of `guard`. Inside any band, or a band within h
// spacings behind the swap, refuses whatever its size; otherwise the post-trade tick must stay short
// of the nearest band ahead by g spacings. Not known when the guard is not, or when a band is
// counted and the read has no seed liquidity (Plan ruling 4). → cross.
function bandCross({ proposal, read, poolInfo, guard, settings }) {
  if (!guard || guard.known !== true) return { known: false, why: (guard && guard.why) || 'no guard was read', count: 0 };
  const bands = guard.bands || [];
  if (!bands.length) return CLEAR_CROSS;
  if (!(typeof read.seedLiquidity === 'bigint' && read.seedLiquidity > 0n)) return { known: false, why: 'the pool read has no seed liquidity', count: bands.length };
  const base = { ...CLEAR_CROSS, count: bands.length, h: settings.behindGuardSpacings };
  const tc = read.tick;
  const g = settings.guardSpacings * S;
  const h = settings.behindGuardSpacings * S;
  const dir = directionOf(proposal, poolInfo);
  const inside = bands.find((b) => b.tickLower <= tc && tc < b.tickUpper);
  if (inside) return { ...base, inside: true, bandId: inside.id };
  for (const b of bands) {
    if (dir < 0 && b.tickLower > tc && b.tickLower - tc < h) return { ...base, behind: true, bandId: b.id, edge: b.tickLower };
    if (dir > 0 && b.tickUpper <= tc && tc - b.tickUpper < h) return { ...base, behind: true, bandId: b.id, edge: b.tickUpper };
  }
  // The nearest band ahead and its guard edge e: going up, post ≥ e is refused; going down, post < e.
  let ahead = null;
  for (const b of bands) {
    if (dir > 0 && b.tickLower > tc && (!ahead || b.tickLower - g < ahead.edge)) ahead = { id: b.id, edge: b.tickLower - g };
    if (dir < 0 && b.tickUpper <= tc && (!ahead || b.tickUpper + g > ahead.edge)) ahead = { id: b.id, edge: b.tickUpper + g };
  }
  let postTick;
  try {
    postTick = postTradeTick({ proposal, read, poolInfo }).tick;
  } catch (err) {
    if (!err.refused) throw err;
    postTick = dir > 0 ? MAX_TICK : MIN_TICK; // past v4's own limit: it reaches everything ahead
  }
  if (!ahead) return { ...base, postTick };
  const reaches = dir > 0 ? postTick >= ahead.edge : postTick < ahead.edge;
  return reaches ? { ...base, postTick, reaches: true, bandId: ahead.id, edge: ahead.edge } : { ...base, postTick };
}

// The largest gross input whose end price stays short of the guard edge `edge` ahead (spec §A5.6
// step 3), by the inverse of postTradeTick at the seed's liquidity: currency1 in moves the price
// up, currency0 in moves it down. Grossed up for the LP fee and, on a buy, the hook's part.
function bandRoom({ proposal, read, poolInfo, edge }) {
  const L = BigInt(read.seedLiquidity);
  const P = BigInt(read.sqrtPriceX96);
  const Pe = sqrtAtTick(edge);
  let net;
  if (directionOf(proposal, poolInfo) > 0) {
    if (Pe <= P) return 0n;
    net = (L * (Pe - P)) / Q96 - 1n;
  } else {
    if (Pe >= P) return 0n;
    net = (L * Q96 * (P - Pe)) / (P * Pe) - 1n;
  }
  if (net <= 0n) return 0n;
  let gross = (net * PIPS) / (PIPS - BigInt(Number(read.lpFee) || 0));
  if (proposal.action === 'buy') gross = (gross * PIPS) / (PIPS - BigInt(hookPipsOf(proposal, read)));
  return gross;
}

const isClear = (c) => c.known === true && !c.inside && !c.behind && !c.reaches;

// Shrink or skip (spec §A5.6), between buildProposal and checkProposal, in tick.js and shadow.js
// alike. Clear, or not known (band_in_range blocks it and says why): the proposal as it is. Inside,
// behind, or no room ahead: wait band_room. Otherwise the room, checked forward and shrunk by 0.1%
// at a time while it still reaches (Plan ruling 24), re-quoted at the read's block by `requote`
// (whose reason ends "; fit to own bands"), and a wait when that is under MIN_TRADE_QUOTE.
async function fitToBands({ proposal, read, poolInfo, guard, settings, requote, minTradeQuote }) {
  const cross = bandCross({ proposal, read, poolInfo, guard, settings });
  if (cross.known !== true || isClear(cross)) return { proposal, cross };
  if (cross.inside || cross.behind) return { wait: 'band_room', cross };
  const check = (amountInRaw) => bandCross({ proposal: { ...proposal, amountInRaw }, read, poolInfo, guard, settings });
  let amount = bandRoom({ proposal, read, poolInfo, edge: cross.edge });
  for (let i = 0; amount > 0n && !isClear(check(amount)); i += 1) {
    if (i >= FIT_TRIES) return { wait: 'band_room', cross };
    const step = amount / 1000n;
    amount -= step > 0n ? step : 1n;
  }
  if (amount <= 0n) return { wait: 'band_room', cross };
  const fitted = await requote(amount);
  if (!(Number(fitted.amountInQuote) >= Number(minTradeQuote) * (1 - 1e-9))) return { wait: 'band_room', cross };
  return { proposal: fitted, cross: bandCross({ proposal: fitted, read, poolInfo, guard, settings }), shrunk: true };
}

// Detection (spec §A5.8): the bands whose range a price path overlaps in √P. A path that only
// touches an edge is not a cross. → band ids.
function crossedBands({ startSqrtX96, endSqrtX96, bands }) {
  if (startSqrtX96 === null || startSqrtX96 === undefined || endSqrtX96 === null || endSqrtX96 === undefined) return [];
  const a = BigInt(startSqrtX96);
  const b = BigInt(endSqrtX96);
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  return bands.filter((band) => {
    const sa = sqrtAtTick(band.tickLower);
    const sb = sqrtAtTick(band.tickUpper);
    return (hi < sb ? hi : sb) > (lo > sa ? lo : sa);
  }).map((band) => band.id);
}

module.exports = { CLEAR_CROSS, directionOf, postTradeTick, bandCross, bandRoom, fitToBands, crossedBands };
```

- [ ] **Step 4: Run the tests**

Run: `node --test src/bands/selfCross.test.js`
Expected: PASS (11 tests).

- [ ] **Step 5: Commit**

```bash
git add src/bands/selfCross.js src/bands/selfCross.test.js
git commit -m "Stage 3A: the self-cross guard, the fit and detection's overlap" -m "postTradeTick runs the replay's v4 step at the seed's liquidity; bandCross refuses inside a band, within h spacings behind, or reaching g spacings of the nearest band ahead, and fails closed when the guard or the seed liquidity is unknown; fitToBands shrinks to the closed-form room with a forward check, or waits band_room; crossedBands finds paths that overlap a band." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: `band_in_range`, the trading capital in the checks, and the replay (N1)

**Spec:** §A5.9, §A8.2, §A1.2 ("Changed in Part A": `checks.js`, `checkContext.js`, `run.js`), re-review N1. Stage 2 spec §7.3 (the replay's checks).

**Files:**
- Modify: `src/risk/checks.js` (`trade_size`, `net_buy`, `band_in_range`)
- Modify: `src/agent/checkContext.js` (`checkProposal` takes `guard` and `tradingCapitalQuote`, builds `bandCross`)
- Modify: `src/learn/replay/run.js` (`runChecks` gets `tradingCapitalQuote: val.capitalQuote` and `bandCross: CLEAR_CROSS`)
- Modify: `src/engine/propose.js` (new `requoteProposal`)
- Modify: `test/helpers/riskCtx.js` (`tradingCapitalQuote: 100`, `bandCross: CLEAR_CROSS`; drop `bandInRange`)
- Modify: `test/helpers/apiSeed.js` only if its check list must change (it lists codes, which do not change)
- Test: `src/risk/checks.test.js`, new `src/agent/checkContext.test.js`, `src/learn/replay/run.test.js`, `src/engine/propose.test.js`

**Interfaces:**
- Consumes: `bandCross`, `CLEAR_CROSS` (Task 5); `tradeProposal` (`src/engine/propose.js`); `quoteExactInAt` (`src/market/pool.js`).
- Produces:
  - `band_in_range(ctx)` reads `ctx.bandCross` (a cross); the details are exactly: `"own band state unknown: <why>"` (`<why>` is `"not given"` when there is no cross), `"the price is inside own band #<id>"`, `"own band #<id> is within <h> spacing(s) behind the price"`, `"post-trade tick <t> reaches own band #<id>'s guard at <edge>"`, `"clear of <n> own bands"`, `"no own bands"`.
  - `trade_size(ctx)` and `net_buy(ctx)` read `ctx.tradingCapitalQuote` (never `ctx.capitalQuote`) and fail closed without it; `daily_loss` and `drawdown` keep `ctx.capitalQuote` (the total).
  - `checkProposal({ db, config, poolInfo, mode, versionId, read, readAt, now, proposal, limits, state, effective, capitalQuote, tradingCapitalQuote, portfolio, balances, stateTable, guard })` (`guard` from Task 10's `guardFor`; left out, `band_in_range` fails "own band state unknown: no guard was read").
  - `requoteProposal({ rpc, poolInfo, poolRead, proposal, amountInRaw, engine }) → Promise<proposal>`: the same proposal at a new amount, quoted at `poolRead.blockNumber`, its reason ending `"; fit to own bands"`.

- [ ] **Step 1: Write the failing check tests**

In `src/risk/checks.test.js`, replace the stage 1 `band_in_range` test (`'band_in_range: stage 1 passes; the hook point blocks when a band covers the tick'`) with the tests below, and in every existing `trade_size` and `net_buy` test change the `capitalQuote:` override to `tradingCapitalQuote:` (same value). Add `const { CLEAR_CROSS } = require('../bands/selfCross');` to the imports.

```js
test('band_in_range reads ctx.bandCross: unknown, inside, behind and reaching block, naming the band (spec §A5.9)', () => {
  const r = (bandCross) => C.band_in_range(riskCtx({ bandCross }));
  ok(r(CLEAR_CROSS), 'band_in_range');
  assert.equal(r(CLEAR_CROSS).detail, 'no own bands');
  assert.equal(r({ ...CLEAR_CROSS, count: 3, h: 1 }).detail, 'clear of 3 own bands');
  const unknown = r({ known: false, why: 'own band #9 is unknown', count: 0 });
  blocked(unknown, 'band_in_range');
  assert.equal(unknown.detail, 'own band state unknown: own band #9 is unknown');
  const missing = C.band_in_range({ ...riskCtx(), bandCross: undefined });
  blocked(missing, 'band_in_range');
  assert.equal(missing.detail, 'own band state unknown: not given', 'the undefined-passes behaviour of stage 1 is gone');
  assert.equal(r({ ...CLEAR_CROSS, count: 2, h: 1, inside: true, bandId: 71 }).detail, 'the price is inside own band #71');
  assert.equal(r({ ...CLEAR_CROSS, count: 2, h: 1, behind: true, bandId: 74, edge: 105600 }).detail, 'own band #74 is within 1 spacing(s) behind the price');
  assert.equal(r({ ...CLEAR_CROSS, count: 2, h: 1, reaches: true, bandId: 71, edge: 104800, postTick: 104785 }).detail, 'post-trade tick 104785 reaches own band #71\'s guard at 104800');
  for (const c of [{ inside: true }, { behind: true }, { reaches: true }]) blocked(r({ ...CLEAR_CROSS, count: 1, h: 1, bandId: 1, ...c }), 'band_in_range');
});

test('trade_size and net_buy size against the trading part, and fail closed without it (spec §A8.2)', () => {
  ok(C.trade_size(riskCtx({ capitalQuote: 1000, tradingCapitalQuote: 100, proposal: { amountInQuote: 5 } })), 'trade_size');
  blocked(C.trade_size(riskCtx({ capitalQuote: 1000, tradingCapitalQuote: 100, proposal: { amountInQuote: 5.0001 } })), 'trade_size');
  blocked(C.trade_size(riskCtx({ tradingCapitalQuote: undefined })), 'trade_size');
  ok(C.net_buy(riskCtx({ capitalQuote: 100, tradingCapitalQuote: 1000, netBuy24hQuote: 150, proposal: { amountInQuote: 50 } })), 'net_buy');
  blocked(C.net_buy(riskCtx({ tradingCapitalQuote: undefined })), 'net_buy');
  // The loss limits keep the total.
  blocked(C.daily_loss(riskCtx({ capitalQuote: 94, tradingCapitalQuote: 1000, dayStartCapitalQuote: 100 })), 'daily_loss');
  blocked(C.drawdown(riskCtx({ capitalQuote: 85, tradingCapitalQuote: 1000, peakCapitalQuote: 100 })), 'drawdown');
});
```

In `test/helpers/riskCtx.js`, add `const { CLEAR_CROSS } = require('../../src/bands/selfCross');` and replace `bandInRange: false,` with `tradingCapitalQuote: 100,` and `bandCross: CLEAR_CROSS,`. Add `bandsMaxPct: 40` to `LIMITS` if Task 2 did not.

- [ ] **Step 2: Write the failing checkContext, replay and requote tests**

Create `src/agent/checkContext.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkProposal } = require('./checkContext');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig } = require('../../test/helpers/liveWorld');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const E18 = 10n ** 18n;
const NOW = Date.UTC(2026, 11, 3, 12);
const config = liveConfig({ BANDS_MAX_PCT: '40' });
const poolInfo = poolInfoFixture();
const read = {
  blockNumber: 7, blockTime: NOW / 1000, tick: 105004, sqrtPriceX96: 15097897422453478032527489257885n, seedLiquidity: 205600513195795932137885n,
  lpFee: 0, activeLiquidity: 1n, totalFee: 10000, creatorFee: 6000, buyFee: 10000, earlyBuyFeeUntil: 0, mid: 0.0000275,
};
const proposal = { action: 'buy', reason: 't', d: -0.03, t: 0.01, amountInRaw: 12n * E18, amountInQuote: 12, expectedOutRaw: E18, minOutRaw: E18, impactBps: 10, blockNumber: 7, blockTime: NOW / 1000, state: 'calm', feePips: 10000 };
const effective = { state: 'calm', source: 'rules', reasons: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: null };
const GUARD = { known: true, why: null, bands: [{ id: 71, tickLower: 104400, tickUpper: 104600 }, { id: 74, tickLower: 105600, tickUpper: 105800 }] };
const run = (o = {}) => checkProposal({
  db, config, poolInfo, mode: 'paper', read, readAt: NOW, now: () => NOW, proposal, limits: config.limits, state: { pauses: {}, kill: null }, effective,
  capitalQuote: 1000, tradingCapitalQuote: 600, portfolio: { peakCapitalQuote: 1000, dayStartCapitalQuote: 1000 },
  balances: { quoteRaw: 500n * E18, tokenRaw: 0n, hypeRaw: 500n * E18 }, guard: GUARD, ...o,
});
const result = (r, code) => r.results.find((c) => c.code === code);

test('checkProposal builds band_in_range from the guard it is given (spec §A5.9)', async () => {
  const reaching = await run();
  assert.equal(result(reaching, 'band_in_range').ok, false);
  assert.equal(result(reaching, 'band_in_range').detail, 'post-trade tick 104785 reaches own band #71\'s guard at 104800');
  const clear = await run({ proposal: { ...proposal, amountInRaw: 5n * E18, amountInQuote: 5 } });
  assert.equal(result(clear, 'band_in_range').detail, 'clear of 2 own bands');
  assert.equal(result(await run({ guard: { known: true, bands: [] } }), 'band_in_range').detail, 'no own bands');
});

test('checkProposal without a guard fails closed', async () => {
  const r = await run({ guard: undefined });
  assert.equal(result(r, 'band_in_range').ok, false);
  assert.equal(result(r, 'band_in_range').detail, 'own band state unknown: no guard was read');
});

test('checkProposal sizes trade_size on the trading part it is given, not the total', async () => {
  assert.equal(result(await run(), 'trade_size').detail, '12 of max 30');
});
```

Append to `src/learn/replay/run.test.js`:

```js
test('the replay sizes on its whole row as the trading part and passes an empty, known band guard (stage 3 re-review N1)', () => {
  const r = replay(stepsFrom(stepMids(2 * H, H, 0.97)));
  assert.ok(fillsOf(r).length > 0, 'it trades as before');
  // Without tradingCapitalQuote every replayed proposal would fail trade_size ("capital or size
  // unknown"), and without a cross band_in_range would fail: neither ever does.
  const failing = r.trace.flatMap((e) => e.failing || []);
  for (const code of ['trade_size', 'band_in_range']) assert.ok(!failing.includes(code), `${code} failed in the replay`);
});
```

Append to `src/engine/propose.test.js` (a block keeps its names apart from the file's):

```js
{
  const { requoteProposal } = require('./propose');
  const { poolInfoFixture: fixture, routerRpc: router } = require('../../test/helpers/poolFixture');
  const RQ_E18 = 10n ** 18n;
  test('requoteProposal re-quotes a smaller amount at the read\'s block and says it was fit to own bands', async () => {
    const { rpc, quotes } = router({ quote: (side, amountIn) => amountIn * 990n });
    const read = { blockNumber: 4242, blockTime: 1_800_000_000, mid: 0.001, totalFee: 10000, buyFee: 10000 };
    const p = { action: 'buy', reason: 'd -2.00% beyond t 1.00%, skew 0.00', d: -0.02, t: 0.01, amountInRaw: 12n * RQ_E18, amountInQuote: 12, expectedOutRaw: 11880n * RQ_E18, minOutRaw: 0n, impactBps: 0, blockNumber: 4242, blockTime: 1_800_000_000, state: 'calm', feePips: 10000 };
    const out = await requoteProposal({ rpc, poolInfo: fixture(), poolRead: read, proposal: p, amountInRaw: 5n * RQ_E18, engine: { slippageBps: 50 } });
    assert.equal(BigInt(quotes[0].blockTag), 4242n);
    assert.equal(out.action, 'buy');
    assert.equal(out.amountInRaw, 5n * RQ_E18);
    assert.equal(out.amountInQuote, 5);
    assert.equal(out.expectedOutRaw, 4950n * RQ_E18);
    assert.equal(out.minOutRaw, (4950n * RQ_E18 * 9950n) / 10000n);
    assert.equal(out.reason, 'd -2.00% beyond t 1.00%, skew 0.00; fit to own bands');
    assert.equal(out.feePips, 10000);
  });
}
```

- [ ] **Step 3: Run them to see them fail**

Run: `node --test src/risk/checks.test.js src/agent/checkContext.test.js src/learn/replay/run.test.js src/engine/propose.test.js`
Expected: FAIL (band_in_range still reads `bandInRange`; `requoteProposal` is not a function; checkProposal passes `bandInRange: false`).

- [ ] **Step 4: Implement the checks**

In `src/risk/checks.js`, `trade_size` and `net_buy` read the trading part:

```js
function trade_size(ctx) {
  const code = 'trade_size';
  const capital = num(ctx.tradingCapitalQuote); // the trading part (stage 3 spec §A8.2)
```

```js
function net_buy(ctx) {
  const code = 'net_buy';
  if (ctx.proposal.action !== 'buy') return pass(code, 'a sale reduces net buying');
  const capital = num(ctx.tradingCapitalQuote); // the trading part (stage 3 spec §A8.2)
```

(the rest of both functions is unchanged), and `band_in_range` becomes:

```js
// Stage 3 spec §A5.9: ctx.bandCross is bandCross's answer for this proposal against every counted
// own band (src/bands/selfCross.js). Not known, or not given, fails closed.
function band_in_range(ctx) {
  const code = 'band_in_range';
  const c = ctx.bandCross;
  if (!c || c.known !== true) return fail(code, `own band state unknown: ${(c && c.why) || 'not given'}`);
  if (c.inside) return fail(code, `the price is inside own band #${c.bandId}`);
  if (c.behind) return fail(code, `own band #${c.bandId} is within ${c.h} spacing(s) behind the price`);
  if (c.reaches) return fail(code, `post-trade tick ${c.postTick} reaches own band #${c.bandId}'s guard at ${c.edge}`);
  return pass(code, c.count ? `clear of ${c.count} own bands` : 'no own bands');
}
```

In `src/agent/checkContext.js`, require `bandCross` from `../bands/selfCross`, add `tradingCapitalQuote` and `guard = null` to `checkProposal`'s parameters, and in the `runChecks` call replace `bandInRange: false,` with:

```js
    tradingCapitalQuote, bandCross: bandCross({ proposal, read, poolInfo, guard, settings: config.bands }),
```

Update its header comment: "`guard` is the band runtime's `guardFor(mode)`, read after step 12a (stage 3 spec §A5.2); `tradingCapitalQuote` sizes trade_size and net_buy, `capitalQuote` (the total) the loss limits."

In `src/learn/replay/run.js`, require `CLEAR_CROSS` from `../../bands/selfCross`, and in the `runChecks` call replace `bandInRange: false,` with:

```js
      // Stage 3 (re-review N1): the replay has no bands (D14), so its whole row is the trading part
      // and its guard is known and empty.
      tradingCapitalQuote: val.capitalQuote,
      bandCross: CLEAR_CROSS,
```

and in the comment above `poolRead` change "band_in_range pass by construction" to "band_in_range passes: the replay has no bands".

In `src/engine/propose.js`, add (and export):

```js
// Stage 3 spec §A5.6 step 4: the proposal again at a smaller amount, quoted at the read's block, its
// reason marked "; fit to own bands". `proposal` stands in for the signal (action, reason, d, t,
// state). → the new proposal.
async function requoteProposal({ rpc, poolInfo, poolRead, proposal, amountInRaw, engine }) {
  const side = proposal.action;
  const amountInQuote = side === 'buy' ? toNum(amountInRaw, poolInfo.quoteDecimals) : toNum(amountInRaw, poolInfo.tokenDecimals) * poolRead.mid;
  const expectedOutRaw = await quoteExactInAt(rpc, poolInfo, { side, amountInRaw, blockTag: poolRead.blockNumber });
  const out = tradeProposal({ signal: proposal, poolRead, poolInfo, order: { amountInRaw, amountInQuote }, expectedOutRaw, engine });
  return { ...out, reason: `${proposal.reason}; fit to own bands` };
}
```

- [ ] **Step 5: Run the tests and the suite**

Run: `node --test src/risk/checks.test.js src/agent/checkContext.test.js src/learn/replay/run.test.js src/learn/replay/sameCode.test.js src/engine/propose.test.js src/risk/index.test.js && npm test`
Expected: the new tests PASS. In `npm test`, the agent's tick tests now fail at `band_in_range` ("own band state unknown: no guard was read") because `tick.js` and `shadow.js` do not pass a guard yet. Fix that here with the smallest bridge, which Task 13 replaces: in `tick.js`'s `trade()` and in `shadow.js`'s `decide()`, pass `guard: { known: true, why: null, bands: [] }, tradingCapitalQuote: val.capitalQuote` to `checkProposal` (tick: `tradingCapitalQuote: val.capitalQuote`; shadow: the same). Run `npm test` again: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/risk/checks.js src/risk/checks.test.js src/agent/checkContext.js src/agent/checkContext.test.js src/learn/replay/run.js src/learn/replay/run.test.js src/engine/propose.js src/engine/propose.test.js test/helpers/riskCtx.js src/agent/tick.js src/agent/shadow.js
git commit -m "Stage 3A: band_in_range from the guard, and the trading part in the checks" -m "band_in_range reads bandCross and fails closed when it is unknown or missing; trade_size and net_buy size on tradingCapitalQuote while the loss limits keep the total; checkProposal builds the cross from the band guard; the replay passes its whole row as the trading part and a known, empty guard (re-review N1); requoteProposal re-quotes a fitted amount." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 7: Book maths and valuation on the whole book

**Spec:** §A7.3, §A7.4, §A8.1, §A8.3, §A8.4, §A8.5 (baselines), §A4.2. Facts §2.3, §6.1. Plan rulings 1, 5, 6, 21, 22.

**Files:**
- Create: `src/bands/book.js`, `src/bands/book.test.js`
- Modify: `src/exec/portfolio.js` (`bandsOf`, `tradingOf`, `rollTrading`, `shiftTrading`; `valuation` on the whole book; `applyFill`'s `totalTokensBeforeRaw`)
- Test: `src/exec/portfolio.test.js`

**Interfaces:**
- Consumes: `sqrtAtTick`, `holdingsAt` (Task 1); `toNum` (`src/market/price.js`).
- Produces (`src/exec/portfolio.js`):
  - `bandsOf(p) → bands` (every default of "Shared shapes"; never mutates `p`)
  - `tradingOf(p) → { day, dayStartCapitalQuote, peakCapitalQuote }` (the stored `trading`, else the row's own baselines)
  - `rollTrading(p, { day, measureQuote, hasBook }) → p`; `shiftTrading(p, deltaQuote) → p`
  - `valuation(p, { liquidationQuoteRaw, poolInfo, book = null, tradingLiquidationQuoteRaw = null })` → the shape in "Shared shapes" (`liquidationQuoteRaw` is the sale of `p.tokenRaw + book.tokenRaw`; with no book every new field equals stage 1's figure)
  - `applyFill(p, trade, { poolInfo, totalTokensBeforeRaw = null })`
- Produces (`src/bands/book.js`): `EMPTY_BOOK`, `heldIsToken(band, poolInfo)`, `holdings(band, sqrtPriceX96, poolInfo) → { quoteRaw, tokenRaw }`, `fillBetween({ band, mark, sqrtPriceX96, poolInfo }) → null | { side, tokenRaw, quoteRaw, deltaTokenRaw, deltaQuoteRaw, now }`, `feeShare({ band, swap, prev, seedLiquidity, poolInfo }) → null | { currency: 'quote' | 'token', feeRaw, displacedSeedRaw }`, `totalTokensOf(p) → bigint`, `applyBandFill(p, fill, { totalTokensBeforeRaw, poolInfo }) → p`, `collectFees(p, { quoteRaw, tokenRaw, totalTokensBeforeRaw, poolInfo }) → p`, `markBand(p, { band, sqrtPriceX96, poolInfo, meta }) → { portfolio, fill }`, `mintBand(p, { band, sqrtPriceX96, poolInfo }) → p`, `burnBand(p, { band, poolInfo }) → { portfolio, collected: { quoteRaw, tokenRaw } }`, `accrueFee(p, { bandId, currency, feeRaw, displacedSeedRaw }) → p`, `moveCapital(p, { direction: 'in' | 'out', quoteRaw, tokenRaw, at }) → p`, `chargeBandGas(p, { gasWei, poolInfo }) → p`, `recordBooked(p, { id, status, revert }) → p`, `bookedOf(p, postId) → entry | null`, `bookValue({ bands, portfolio, sqrtPriceX96, poolInfo, zeroFees }) → { quoteRaw, tokenRaw, idle, positions, uncollected, perBand }` (all bigint). A fill object from `markBand` is a band fill document without `id` and `at`.

- [ ] **Step 1: Write the failing portfolio tests**

Append to `src/exec/portfolio.test.js` (in a block, so its names stay apart):

```js
{
  const { bandsOf, tradingOf, rollTrading, shiftTrading } = require('./portfolio');
  const P_E18 = 10n ** 18n;
  const pool = poolInfoFixture();
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-9, `${a} is not ${b}`);
  const row = { ...newPortfolio({ startQuoteRaw: 60n * P_E18, startTokenRaw: 10000n * P_E18, day: '2026-12-03', avgCost: 0.001 }), peakCapitalQuote: 110, dayStartCapitalQuote: 110 };

  test('valuation with a band book: one liquidation figure for every token, ρ, the trading part and the book (spec §A8.1)', () => {
    const v = valuation(row, { liquidationQuoteRaw: 30n * P_E18, poolInfo: pool, book: { quoteRaw: 20n * P_E18, tokenRaw: 10000n * P_E18 }, tradingLiquidationQuoteRaw: 16n * P_E18 });
    near(v.capitalQuote, 110);
    near(v.rho, 0.0015);
    near(v.tradingCapitalQuote, 75);
    near(v.bandBookQuote, 35);
    near(v.tokenValueShare, 30 / 110);
    near(v.tradingTokenValueShare, 0.2);
    near(v.unrealizedQuote, 30 - 20000 * 0.001);
    near(v.tradingMeasureQuote, 76); // its quote and its tokens' own liquidation (§A8.5)
  });

  test('moves between the trading part and the book change no capital (spec §A8.1)', () => {
    const before = valuation(row, { liquidationQuoteRaw: 30n * P_E18, poolInfo: pool, book: { quoteRaw: 20n * P_E18, tokenRaw: 10000n * P_E18 } });
    const moved = { ...row, quoteRaw: (50n * P_E18).toString(), tokenRaw: (5000n * P_E18).toString() };
    const after = valuation(moved, { liquidationQuoteRaw: 30n * P_E18, poolInfo: pool, book: { quoteRaw: 30n * P_E18, tokenRaw: 15000n * P_E18 } });
    near(after.capitalQuote, before.capitalQuote);
    near(after.tradingCapitalQuote, 57.5);
    near(after.bandBookQuote, 52.5);
  });

  test('without a book, every new figure is stage 1\'s', () => {
    const v = valuation(row, { liquidationQuoteRaw: 50n * P_E18, poolInfo: pool });
    assert.equal(v.tradingCapitalQuote, v.capitalQuote);
    assert.equal(v.tradingTokenValueShare, v.tokenValueShare);
    assert.equal(v.tradingMeasureQuote, v.capitalQuote);
    assert.equal(v.bandBookQuote, 0);
  });

  test('applyFill weights avgCost by the whole inventory when given it (spec §A8.3); left out, by the row\'s own tokens', () => {
    const p = { ...newPortfolio({ startQuoteRaw: 100n * P_E18, day: '2026-12-03', avgCost: 0.002 }) };
    const f = fill({ quoteRaw: (10n * P_E18).toString(), tokenRaw: (10000n * P_E18).toString() });
    near(applyFill(p, f, { poolInfo: pool, totalTokensBeforeRaw: 10000n * P_E18 }).avgCost, 0.0015);
    near(applyFill(p, f, { poolInfo: pool }).avgCost, 0.001);
  });

  test('bandsOf and tradingOf supply the defaults and never change the row', () => {
    const b = bandsOf(row);
    assert.equal(b.quoteRaw, '0');
    assert.deepEqual(b.marks, {});
    assert.deepEqual(b.booked, []);
    assert.equal(b.feeCursor, null);
    assert.equal(row.bands, undefined);
    assert.deepEqual(tradingOf(row), { day: '2026-12-03', dayStartCapitalQuote: 110, peakCapitalQuote: 110 });
  });

  test('rollTrading: no book mirrors the row (or leaves it alone); a book keeps its own day start and peak (Plan ruling 1)', () => {
    assert.equal(rollTrading(row, { day: '2026-12-03', measureQuote: 66, hasBook: false }), row, 'no book and no baselines yet: untouched');
    const mirrored = rollTrading({ ...row, trading: { day: '2026-12-02', dayStartCapitalQuote: 1, peakCapitalQuote: 1 } }, { day: '2026-12-03', measureQuote: 66, hasBook: false });
    assert.deepEqual(mirrored.trading, { day: '2026-12-03', dayStartCapitalQuote: 110, peakCapitalQuote: 110 });
    const fresh = rollTrading(row, { day: '2026-12-03', measureQuote: 66, hasBook: true });
    assert.deepEqual(fresh.trading, { day: '2026-12-03', dayStartCapitalQuote: 66, peakCapitalQuote: 66 }, 'a book with no baselines starts them at the measure, never at the total');
    const sameDay = rollTrading({ ...row, trading: { day: '2026-12-03', dayStartCapitalQuote: 66, peakCapitalQuote: 70 } }, { day: '2026-12-03', measureQuote: 72, hasBook: true });
    assert.deepEqual(sameDay.trading, { day: '2026-12-03', dayStartCapitalQuote: 66, peakCapitalQuote: 72 });
    const nextDay = rollTrading(sameDay, { day: '2026-12-04', measureQuote: 60, hasBook: true });
    assert.deepEqual(nextDay.trading, { day: '2026-12-04', dayStartCapitalQuote: 60, peakCapitalQuote: 72 });
    assert.equal(rollTrading(sameDay, { day: '2026-12-04', measureQuote: NaN, hasBook: true }), sameDay);
  });

  test('shiftTrading moves both baselines by a move\'s change to the measure; an unset 0 stays 0', () => {
    const shifted = shiftTrading({ ...row, trading: { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 70 } }, -10);
    assert.deepEqual(shifted.trading, { day: '2026-12-03', dayStartCapitalQuote: 50, peakCapitalQuote: 60 });
    assert.deepEqual(shiftTrading(row, -40).trading, { day: '2026-12-03', dayStartCapitalQuote: 70, peakCapitalQuote: 70 }, 'from the mirrored baselines');
    assert.deepEqual(shiftTrading({ ...row, trading: { day: 'x', dayStartCapitalQuote: 0, peakCapitalQuote: 5 } }, -10).trading, { day: 'x', dayStartCapitalQuote: 0, peakCapitalQuote: 0 });
    assert.equal(shiftTrading(row, 0), row);
  });
}
```

Update the existing `valuation` test(s) in `src/exec/portfolio.test.js` only where they `deepEqual` the whole answer: add the new fields as stage 1 values (`tradingCapitalQuote` = `capitalQuote`, `tradingTokenValueShare` = `tokenValueShare`, `bandBookQuote` 0, `rho`, `tradingMeasureQuote` = `capitalQuote`).

- [ ] **Step 2: Write the failing book tests**

Create `src/bands/book.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const book = require('./book');
const { sqrtAtTick } = require('../market/v4math');
const { newPortfolio, bandsOf } = require('../exec/portfolio');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');

const E18 = 10n ** 18n;
const SEED = 205600513195795932137885n;
const pool = poolInfoFixture(); // HYPE as currency0
const s = (tick) => sqrtAtTick(tick);
const near = (a, b) => assert.ok(Math.abs(a - b) <= 1e-12 * Math.max(1, Math.abs(b)), `${a} is not ${b}`);
const BID = { id: 74, mode: 'paper', ladderId: 12, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000' };
const ASK = { id: 71, mode: 'paper', ladderId: 12, side: 'ask', index: 0, holds: 'currency1', tickLower: 104400, tickUpper: 104600, liquidity: '130283448870217649883609', amountRaw: (242072n * E18).toString() };
// A paper row: 100 HYPE and 1,000,000 tokens trading, 20 HYPE and 500,000 tokens idle in the book.
const row = () => ({
  ...newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: 1000000n * E18, day: '2026-12-03', avgCost: 0.00003 }),
  bands: { ...bandsOf({}), quoteRaw: (20n * E18).toString(), tokenRaw: (500000n * E18).toString() },
});
const minted = () => book.mintBand(row(), { band: BID, sqrtPriceX96: s(105004), poolInfo: pool });

test('holdings at a price: a bid holds the quote below its range, both inside it, the token above it', () => {
  assert.deepEqual(book.holdings(BID, s(105004), pool), { quoteRaw: 6666599999999999999n, tokenRaw: 0n });
  assert.deepEqual(book.holdings(BID, s(105700), pool), { quoteRaw: 3324967183993014854n, tokenRaw: 129434642268494672894445n });
  assert.deepEqual(book.holdings(BID, s(105800), pool), { quoteRaw: 0n, tokenRaw: 259518045862602220954572n });
  assert.equal(book.heldIsToken(ASK, pool), true);
  assert.equal(book.heldIsToken(BID, pool), false);
});

test('mintBand pays the band from idle and marks it at the landing price', () => {
  const b = bandsOf(minted());
  assert.equal(b.quoteRaw, (20n * E18 - 6666600000000000000n).toString());
  assert.deepEqual(b.marks['74'], { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' });
  assert.throws(() => book.mintBand({ ...row(), bands: bandsOf({}) }, { band: BID, sqrtPriceX96: s(105004), poolInfo: pool }), /idle/);
});

test('markBand books the conversion since the last mark as one band fill: cost basis only, never the trading balances', () => {
  const start = minted();
  const { portfolio: p, fill } = book.markBand(start, { band: BID, sqrtPriceX96: s(105700), poolInfo: pool, meta: { blockNumber: 9, blockTime: 1800, oursMoved: false, lpStage: 4 } });
  assert.deepEqual({ ...fill, price: null }, {
    mode: 'paper', bandId: 74, ladderId: 12, side: 'buy', tokenRaw: '129434642268494672894445', quoteRaw: '3341632816006985145', price: null,
    sqrtBefore: s(105004).toString(), sqrtAfter: s(105700).toString(), source: 'paper', blockNumber: 9, blockTime: 1800, oursMoved: false, lpStage: 4,
  });
  near(fill.price, 3.341632816006985145 / 129434.642268494672894445);
  const before = 1000000 + 500000; // trading + idle tokens; the bid held none
  near(p.avgCost, (0.00003 * before + 3.341632816006985145) / (before + 129434.642268494672894445));
  assert.equal(p.quoteRaw, start.quoteRaw);
  assert.equal(p.tokenRaw, start.tokenRaw);
  assert.equal(p.today.trades, 0);
  assert.equal(p.today.bandFills, 1);
  assert.equal(bandsOf(p).fills, 1);
  assert.equal(book.markBand(p, { band: BID, sqrtPriceX96: s(105700), poolInfo: pool }).fill, null, 'no move, no fill');
});

test('fills are path-independent: two steps end where one step does', () => {
  const start = minted();
  const via = book.markBand(book.markBand(start, { band: BID, sqrtPriceX96: s(105750), poolInfo: pool }).portfolio, { band: BID, sqrtPriceX96: s(105650), poolInfo: pool }).portfolio;
  const direct = book.markBand(start, { band: BID, sqrtPriceX96: s(105650), poolInfo: pool }).portfolio;
  const pick = (p) => { const b = bandsOf(p); return [b.marks['74'].quoteRaw, b.marks['74'].tokenRaw, b.fillNetQuoteRaw, b.fillNetTokenRaw]; };
  assert.deepEqual(pick(via), pick(direct));
});

test('a sell fill realizes quote − tokens × avgCost (spec §A8.3)', () => {
  const p = book.applyBandFill({ ...row(), avgCost: 0.00002 }, { side: 'sell', tokenRaw: (100000n * E18).toString(), quoteRaw: (3n * E18).toString() }, { totalTokensBeforeRaw: 1500000n * E18, poolInfo: pool });
  near(p.realizedQuote, 3 - 100000 * 0.00002);
  near(p.today.realizedQuote, 1);
  assert.equal(p.avgCost, 0.00002);
});

test('the fee share of a hand-worked swap (spec §A7.4): its part of the path × rate × L_band / (L_swap + L_band)', () => {
  const swap = (o) => ({ side: 'sell', quoteRaw: '1', tokenRaw: (1000000n * E18).toString(), sqrtPriceX96: s(105700).toString(), liquidity: SEED.toString(), lpFeePips: 3000, ours: false, ...o });
  const prev = { sqrtPriceX96: s(105500).toString() };
  assert.deepEqual(book.feeShare({ band: BID, swap: swap(), prev, seedLiquidity: SEED, poolInfo: pool }), { currency: 'token', feeRaw: 586707023146022033356n, displacedSeedRaw: 586707023146022033356n });
  assert.deepEqual(book.feeShare({ band: BID, swap: swap({ liquidity: (2n * SEED).toString() }), prev, seedLiquidity: SEED, poolInfo: pool }),
    { currency: 'token', feeRaw: 364451120877324596526n, displacedSeedRaw: 182225560438662298263n }, 'outside LPs take their part; the seed\'s displaced share is recorded');
  const buy = swap({ side: 'buy', quoteRaw: (10n * E18).toString(), tokenRaw: '1', sqrtPriceX96: s(105500).toString() });
  assert.deepEqual(book.feeShare({ band: BID, swap: buy, prev: { sqrtPriceX96: s(105700).toString() }, seedLiquidity: SEED, poolInfo: pool }), { currency: 'quote', feeRaw: 5837809555957735n, displacedSeedRaw: 5837809555957735n });
});

test('no fee before LpActive, from an ours swap, from a swap with missing fields, or off the band\'s range', () => {
  const swap = { side: 'sell', quoteRaw: '1', tokenRaw: (1000000n * E18).toString(), sqrtPriceX96: s(105700).toString(), liquidity: SEED.toString(), lpFeePips: 3000, ours: false };
  const prev = { sqrtPriceX96: s(105500).toString() };
  const share = (o, p = prev) => book.feeShare({ band: BID, swap: { ...swap, ...o }, prev: p, seedLiquidity: SEED, poolInfo: pool });
  assert.equal(share({ lpFeePips: 0 }), null);
  assert.equal(share({ ours: true }), null);
  assert.equal(share({ liquidity: null }), null);
  assert.equal(share({ lpFeePips: null }), null);
  assert.equal(share({}, null), null);
  assert.equal(share({ sqrtPriceX96: s(105550).toString() }), null, 'the path stops short of the band');
});

test('fees accrue on the mark, and a burn takes holdings and fees to idle: quote fees realized, token fees at zero cost', () => {
  let p = book.accrueFee(minted(), { bandId: 74, currency: 'quote', feeRaw: E18, displacedSeedRaw: E18 / 2n });
  p = book.accrueFee(p, { bandId: 74, currency: 'token', feeRaw: 1000n * E18, displacedSeedRaw: 0n });
  assert.equal(bandsOf(p).marks['74'].feesQuoteRaw, E18.toString());
  assert.equal(bandsOf(p).displacedSeedQuoteRaw, (E18 / 2n).toString());
  const { portfolio: out, collected } = book.burnBand(p, { band: BID, poolInfo: pool });
  const b = bandsOf(out);
  assert.deepEqual(collected, { quoteRaw: E18, tokenRaw: 1000n * E18 });
  assert.equal(b.marks['74'], undefined);
  assert.equal(b.quoteRaw, (20n * E18 - 6666600000000000000n + 6666599999999999999n + E18).toString());
  assert.equal(b.tokenRaw, (500000n * E18 + 1000n * E18).toString());
  assert.equal(b.feesQuoteRaw, E18.toString());
  near(out.realizedQuote, 1);
  near(out.avgCost, (0.00003 * 1500000) / 1501000);
});

test('moveCapital moves between the trading part and idle, counting each way; it never overdraws', () => {
  const p = book.moveCapital(row(), { direction: 'in', quoteRaw: 10n * E18, tokenRaw: 0n, at: new Date(0) });
  assert.equal(p.quoteRaw, (90n * E18).toString());
  assert.equal(bandsOf(p).quoteRaw, (30n * E18).toString());
  assert.equal(bandsOf(p).movedInQuoteRaw, (10n * E18).toString());
  const back = book.moveCapital(p, { direction: 'out', quoteRaw: 30n * E18, tokenRaw: 500000n * E18 });
  assert.equal(back.quoteRaw, (120n * E18).toString());
  assert.equal(bandsOf(back).tokenRaw, '0');
  assert.equal(bandsOf(back).movedOutTokenRaw, (500000n * E18).toString());
  assert.throws(() => book.moveCapital(row(), { direction: 'in', quoteRaw: 101n * E18, tokenRaw: 0n }), /trading part/);
  assert.throws(() => book.moveCapital(row(), { direction: 'out', quoteRaw: 21n * E18, tokenRaw: 0n }), /idle/);
});

test('band gas is added to bands.gasWei and, with HYPE as the quote, taken from the trading quote (Plan ruling 6)', () => {
  const p = book.chargeBandGas(row(), { gasWei: 10n ** 15n, poolInfo: pool });
  assert.equal(bandsOf(p).gasWei, (10n ** 15n).toString());
  assert.equal(p.quoteRaw, (100n * E18 - 10n ** 15n).toString());
  assert.equal(bandsOf(p).quoteRaw, (20n * E18).toString(), 'never from idle');
  const erc = book.chargeBandGas(row(), { gasWei: 10n ** 15n, poolInfo: poolInfoFixture({ quoteIsNative: false }) });
  assert.equal(erc.quoteRaw, (100n * E18).toString());
});

test('the book\'s value: positions at the price, uncollected fees, idle; unreadable fees count 0 (Plan ruling 2)', () => {
  const p = book.accrueFee(minted(), { bandId: 74, currency: 'quote', feeRaw: E18, displacedSeedRaw: 0n });
  const v = book.bookValue({ bands: [BID], portfolio: p, sqrtPriceX96: s(105700), poolInfo: pool });
  assert.deepEqual(v.positions, { quoteRaw: 3324967183993014854n, tokenRaw: 129434642268494672894445n });
  assert.deepEqual(v.uncollected, { quoteRaw: E18, tokenRaw: 0n });
  assert.deepEqual(v.idle, { quoteRaw: 20n * E18 - 6666600000000000000n, tokenRaw: 500000n * E18 });
  assert.equal(v.quoteRaw, v.idle.quoteRaw + v.positions.quoteRaw + E18);
  assert.equal(v.tokenRaw, 500000n * E18 + 129434642268494672894445n);
  const zero = book.bookValue({ bands: [BID], portfolio: p, sqrtPriceX96: s(105700), poolInfo: pool, zeroFees: new Set([74]) });
  assert.deepEqual(zero.uncollected, { quoteRaw: 0n, tokenRaw: 0n });
  assert.deepEqual(zero.positions, v.positions, 'principal is always computed from liquidity and the price');
  assert.equal(book.totalTokensOf(p), 1000000n * E18 + 500000n * E18);
});

test('recordBooked keeps the last 50 posts booked, with their outcome', () => {
  let p = row();
  for (let id = 1; id <= 55; id += 1) p = book.recordBooked(p, { id, status: 'landed', revert: null });
  assert.equal(bandsOf(p).booked.length, 50);
  assert.deepEqual(book.bookedOf(p, 55), { id: 55, status: 'landed', revert: null });
  assert.equal(book.bookedOf(p, 3), null);
});
```

- [ ] **Step 3: Run them to see them fail**

Run: `node --test src/exec/portfolio.test.js src/bands/book.test.js`
Expected: FAIL (`bandsOf is not a function`, `Cannot find module './book'`).

- [ ] **Step 4: Extend `src/exec/portfolio.js`**

Add after `copy`:

```js
// Stage 3 (spec §A8.1): a row's band book, with every default, and the trading part's own baselines
// (spec §A8.5). Both are added to a row lazily, by the band runtime; readers use these.
const EMPTY_BANDS = Object.freeze({
  quoteRaw: '0', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0', gasWei: '0', revertedPosts: 0, adjustQuote: 0, fills: 0, startedAt: null,
  marks: Object.freeze({}), booked: Object.freeze([]), feeCursor: null, displacedSeedQuoteRaw: '0', displacedSeedTokenRaw: '0',
  movedInQuoteRaw: '0', movedInTokenRaw: '0', movedOutQuoteRaw: '0', movedOutTokenRaw: '0', fillNetQuoteRaw: '0', fillNetTokenRaw: '0',
});
const bandsOf = (p) => ({ ...EMPTY_BANDS, ...((p && p.bands) || {}) });
const tradingOf = (p) => (p && p.trading) || { day: p.day, dayStartCapitalQuote: p.dayStartCapitalQuote, peakCapitalQuote: p.peakCapitalQuote };

// The trading part's baselines at a valuation (spec §A8.5, Plan ruling 1). With no band book the
// measure is the total, and `trading` (when the row has one) mirrors the row's own baselines. With a
// book they are the measure's own: the day start rolls with the UTC day, the peak is its running
// maximum, and a row whose book has no baselines yet starts them at the measure.
function rollTrading(p, { day, measureQuote, hasBook }) {
  if (!hasBook) {
    if (!p.trading) return p;
    return { ...p, trading: { day: p.day, dayStartCapitalQuote: p.dayStartCapitalQuote, peakCapitalQuote: p.peakCapitalQuote } };
  }
  if (!Number.isFinite(measureQuote)) return p;
  if (!p.trading) return { ...p, trading: { day, dayStartCapitalQuote: measureQuote, peakCapitalQuote: measureQuote } };
  const t = p.trading;
  return {
    ...p,
    trading: {
      day,
      dayStartCapitalQuote: t.day !== day || !(t.dayStartCapitalQuote > 0) ? measureQuote : t.dayStartCapitalQuote,
      peakCapitalQuote: Math.max(t.peakCapitalQuote || 0, measureQuote),
    },
  };
}

// An internal move or a funding receipt shifts both baselines by the change it makes to the
// measure, computed before and after it at one price (spec §A8.5). An unset (0) baseline stays 0;
// none goes below 0.
function shiftTrading(p, deltaQuote) {
  if (!Number.isFinite(deltaQuote) || deltaQuote === 0) return p;
  const t = tradingOf(p);
  const shift = (x) => (x > 0 ? Math.max(0, x + deltaQuote) : x);
  return { ...p, trading: { ...t, dayStartCapitalQuote: shift(t.dayStartCapitalQuote), peakCapitalQuote: shift(t.peakCapitalQuote) } };
}
```

Change `applyFill`'s signature to `function applyFill(portfolio, trade, { poolInfo, totalTokensBeforeRaw = null })` and its `tokensBefore` line to:

```js
    // Stage 3 (spec §A8.3): avgCost is over the whole inventory, the band book's tokens too.
    const tokensBefore = totalTokensBeforeRaw === null ? toNum(token, td) : toNum(big(totalTokensBeforeRaw), td);
```

Replace `valuation` with:

```js
// Unrealized P&L is at liquidation value: quoteExactIn of selling every token the row holds (spec
// §A8.1): the trading part's and, with a band book (`book`: { quoteRaw, tokenRaw }, idle and positions
// and uncollected fees), the book's. One liquidation figure values them all: rho is its rate per
// token, so moves between the parts change no capital and nothing is valued at mid. The trading
// part is its quote plus its tokens at rho; the trading measure (spec §A8.5) is its quote plus its
// tokens' own liquidation (`tradingLiquidationQuoteRaw`). With no book, each equals stage 1's figure.
function valuation(portfolio, { liquidationQuoteRaw, poolInfo, book = null, tradingLiquidationQuoteRaw = null }) {
  const qd = poolInfo.quoteDecimals;
  const td = poolInfo.tokenDecimals;
  const quote = toNum(big(portfolio.quoteRaw), qd);
  const tradingTokens = toNum(big(portfolio.tokenRaw), td);
  const bookQuote = book ? toNum(big(book.quoteRaw), qd) : 0;
  const totalTokens = tradingTokens + (book ? toNum(big(book.tokenRaw), td) : 0);
  const liq = toNum(big(liquidationQuoteRaw), qd);
  const capitalQuote = quote + bookQuote + liq;
  const tokenValueShare = capitalQuote > 0 ? liq / capitalQuote : 0;
  const rho = totalTokens > 0 ? liq / totalTokens : 0;
  if (!book) {
    return {
      capitalQuote, tokenValueShare, unrealizedQuote: liq - totalTokens * portfolio.avgCost,
      tradingCapitalQuote: capitalQuote, tradingTokenValueShare: tokenValueShare, bandBookQuote: 0, rho, tradingMeasureQuote: capitalQuote,
    };
  }
  const tradingCapitalQuote = quote + tradingTokens * rho;
  const tradingLiq = tradingLiquidationQuoteRaw === null ? tradingTokens * rho : toNum(big(tradingLiquidationQuoteRaw), qd);
  return {
    capitalQuote,
    tokenValueShare,
    unrealizedQuote: liq - totalTokens * portfolio.avgCost,
    tradingCapitalQuote,
    tradingTokenValueShare: tradingCapitalQuote > 0 ? (tradingTokens * rho) / tradingCapitalQuote : 0,
    bandBookQuote: capitalQuote - tradingCapitalQuote,
    rho,
    tradingMeasureQuote: quote + tradingLiq,
  };
}
```

Export `bandsOf`, `tradingOf`, `rollTrading`, `shiftTrading` beside the rest.

- [ ] **Step 5: Write `src/bands/book.js`**

```js
'use strict';
const { sqrtAtTick, holdingsAt } = require('../market/v4math');
const { toNum } = require('../market/price');
const { bandsOf } = require('../exec/portfolio');

// The band book's maths (stage 3 spec §A7, §A8), pure: what a band holds at a price, the fill
// between two prices, a swap's LP fee share, the book's value, and the row's book entries (marks,
// mints, burns, fees, moves, gas). The paper row is the ledger of record (Plan ruling 5): `marks`
// holds each band's last booked holdings and its uncollected fees.

const PIPS = 1_000_000n;
const BOOKED_KEEP = 50;
const big = (x) => BigInt(x ?? 0);
const str = (x) => BigInt(x).toString();
const key = (id) => String(id);
const DIGITS = /^\d+$/;
const ZERO = Object.freeze({ quoteRaw: 0n, tokenRaw: 0n });
const EMPTY_BOOK = Object.freeze({ quoteRaw: 0n, tokenRaw: 0n, idle: ZERO, positions: ZERO, uncollected: ZERO, perBand: Object.freeze([]) });

const withBook = (p, b) => ({ ...p, bands: b });
const heldIsToken = (band, poolInfo) => band.holds === (poolInfo.quoteIsCurrency0 ? 'currency1' : 'currency0');

// What a band holds at a price, rounded down (a burn's payout), as quote and token.
function holdings(band, sqrtPriceX96, poolInfo) {
  const h = holdingsAt(BigInt(sqrtPriceX96), sqrtAtTick(band.tickLower), sqrtAtTick(band.tickUpper), BigInt(band.liquidity));
  return poolInfo.quoteIsCurrency0 ? { quoteRaw: h.amount0, tokenRaw: h.amount1 } : { quoteRaw: h.amount1, tokenRaw: h.amount0 };
}

// One band's net conversion from its mark to a price (spec §A7.3): holdings depend on the price
// alone, so this is path-independent. 'sell' is token → quote. null when nothing changed.
function fillBetween({ band, mark, sqrtPriceX96, poolInfo }) {
  const now = holdings(band, sqrtPriceX96, poolInfo);
  const dT = now.tokenRaw - big(mark.tokenRaw);
  const dQ = now.quoteRaw - big(mark.quoteRaw);
  if (dT === 0n && dQ === 0n) return null;
  const sold = dT < 0n || (dT === 0n && dQ > 0n);
  return { side: sold ? 'sell' : 'buy', tokenRaw: dT < 0n ? -dT : dT, quoteRaw: dQ < 0n ? -dQ : dQ, deltaTokenRaw: dT, deltaQuoteRaw: dQ, now };
}

// A band's LP fee from one recorded swap (spec §A7.4, D9): input × its part of the path ÷ the path ×
// lpFeePips / 1e6 × L_band / (L_swap + L_band), the part measured in √P when currency1 goes in and in
// 1/√P when currency0 goes in. The seed's displaced share is the fee × seedLiquidity / L_swap. None
// before LpActive (lpFeePips 0), from an `ours` swap, or from a swap with a missing field.
function feeShare({ band, swap, prev, seedLiquidity, poolInfo }) {
  if (!swap || swap.ours || !prev) return null;
  const lp = swap.lpFeePips;
  if (!Number.isInteger(lp) || lp <= 0) return null;
  if (![swap.sqrtPriceX96, prev.sqrtPriceX96, swap.liquidity].every((x) => DIGITS.test(String(x ?? '')))) return null;
  const quoteIn = swap.side === 'buy';
  const input = quoteIn ? swap.quoteRaw : swap.tokenRaw;
  if (!DIGITS.test(String(input ?? ''))) return null;
  const amount = BigInt(input);
  const Ls = BigInt(swap.liquidity);
  const Lb = BigInt(band.liquidity);
  const a = BigInt(prev.sqrtPriceX96);
  const b = BigInt(swap.sqrtPriceX96);
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  if (amount <= 0n || hi === lo || Ls + Lb <= 0n) return null;
  const x1 = lo > sqrtAtTick(band.tickLower) ? lo : sqrtAtTick(band.tickLower);
  const x2 = hi < sqrtAtTick(band.tickUpper) ? hi : sqrtAtTick(band.tickUpper);
  if (x2 <= x1) return null;
  const currency1In = quoteIn !== poolInfo.quoteIsCurrency0; // the quote in is currency1 when it is not currency0
  const rate = BigInt(lp) * Lb;
  const fee = currency1In
    ? (amount * (x2 - x1) * rate) / ((hi - lo) * PIPS * (Ls + Lb))
    : (amount * (x2 - x1) * lo * hi * rate) / (x1 * x2 * (hi - lo) * PIPS * (Ls + Lb));
  if (fee <= 0n) return null;
  return { currency: quoteIn ? 'quote' : 'token', feeRaw: fee, displacedSeedRaw: Ls > 0n ? (fee * big(seedLiquidity)) / Ls : 0n };
}

// Every token the row holds: the trading part, idle, each mark's tokens and uncollected token fees.
function totalTokensOf(p) {
  const b = bandsOf(p);
  let t = big(p.tokenRaw) + big(b.tokenRaw);
  for (const m of Object.values(b.marks)) t += big(m.tokenRaw) + big(m.feesTokenRaw);
  return t;
}

// A band fill on the row (spec §A8.3): only the cost basis and realized P&L change. A buy averages its
// quote into avgCost over the whole inventory; a sale realizes quote − tokens × avgCost. Neither
// touches the trading part's balances nor its trade count; today.bandFills counts fills apart.
function applyBandFill(portfolio, fill, { totalTokensBeforeRaw, poolInfo }) {
  const p = { ...portfolio, today: { ...(portfolio.today || {}) } };
  const before = toNum(big(totalTokensBeforeRaw), poolInfo.tokenDecimals);
  const tokens = toNum(big(fill.tokenRaw), poolInfo.tokenDecimals);
  const quote = toNum(big(fill.quoteRaw), poolInfo.quoteDecimals);
  const avg = Number(p.avgCost) || 0;
  if (fill.side === 'buy') {
    p.avgCost = before + tokens > 0 ? (avg * before + quote) / (before + tokens) : 0;
  } else {
    const realized = quote - tokens * avg;
    p.realizedQuote = (Number(p.realizedQuote) || 0) + realized;
    p.today.realizedQuote = (Number(p.today.realizedQuote) || 0) + realized;
  }
  p.today.bandFills = (Number(p.today.bandFills) || 0) + 1;
  return p;
}

// Collected fees (spec §A8.4): quote fees are realized income; token fees join the inventory at zero
// cost (avgCost is diluted over `totalTokensBeforeRaw`, the inventory without them).
function collectFees(portfolio, { quoteRaw, tokenRaw, totalTokensBeforeRaw, poolInfo }) {
  const p = { ...portfolio, today: { ...(portfolio.today || {}) } };
  const q = toNum(big(quoteRaw), poolInfo.quoteDecimals);
  if (q > 0) {
    p.realizedQuote = (Number(p.realizedQuote) || 0) + q;
    p.today.realizedQuote = (Number(p.today.realizedQuote) || 0) + q;
  }
  const t = toNum(big(tokenRaw), poolInfo.tokenDecimals);
  const before = toNum(big(totalTokensBeforeRaw), poolInfo.tokenDecimals);
  if (t > 0 && before + t > 0) p.avgCost = ((Number(p.avgCost) || 0) * before) / (before + t);
  return p;
}

// A band's conversion since its mark, booked as one fill, and its mark moved to this price.
// → { portfolio, fill } (fill null when nothing changed; `meta` adds the fill document's block fields).
function markBand(portfolio, { band, sqrtPriceX96, poolInfo, meta = {} }) {
  const b = bandsOf(portfolio);
  const mark = b.marks[key(band.id)];
  if (!mark) return { portfolio, fill: null };
  const f = fillBetween({ band, mark, sqrtPriceX96, poolInfo });
  if (!f) return { portfolio, fill: null };
  const booked = applyBandFill(portfolio, f, { totalTokensBeforeRaw: totalTokensOf(portfolio), poolInfo });
  const marks = { ...b.marks, [key(band.id)]: { ...mark, sqrtPriceX96: str(sqrtPriceX96), quoteRaw: str(f.now.quoteRaw), tokenRaw: str(f.now.tokenRaw) } };
  const out = withBook(booked, {
    ...b, marks, fills: b.fills + 1,
    fillNetQuoteRaw: (big(b.fillNetQuoteRaw) + f.deltaQuoteRaw).toString(), fillNetTokenRaw: (big(b.fillNetTokenRaw) + f.deltaTokenRaw).toString(),
  });
  const tokens = toNum(f.tokenRaw, poolInfo.tokenDecimals);
  return {
    portfolio: out,
    fill: {
      mode: band.mode, bandId: band.id, ladderId: band.ladderId ?? null, side: f.side, tokenRaw: str(f.tokenRaw), quoteRaw: str(f.quoteRaw),
      price: tokens > 0 ? toNum(f.quoteRaw, poolInfo.quoteDecimals) / tokens : null, sqrtBefore: String(mark.sqrtPriceX96), sqrtAfter: str(sqrtPriceX96),
      source: 'paper', ...meta,
    },
  };
}

// A landed mint: idle pays the band's held currency (its amountRaw, the mint's maximum), and the band
// is marked at the landing price with no fees.
function mintBand(portfolio, { band, sqrtPriceX96, poolInfo }) {
  const b = bandsOf(portfolio);
  const owed = big(band.amountRaw);
  const token = heldIsToken(band, poolInfo);
  const idleQuote = big(b.quoteRaw) - (token ? 0n : owed);
  const idleToken = big(b.tokenRaw) - (token ? owed : 0n);
  if (idleQuote < 0n || idleToken < 0n) throw new Error(`mintBand: band #${band.id} needs ${owed} more than the idle capital holds`);
  const h = holdings(band, sqrtPriceX96, poolInfo);
  return withBook(portfolio, {
    ...b, quoteRaw: idleQuote.toString(), tokenRaw: idleToken.toString(),
    marks: { ...b.marks, [key(band.id)]: { sqrtPriceX96: str(sqrtPriceX96), quoteRaw: str(h.quoteRaw), tokenRaw: str(h.tokenRaw), feesQuoteRaw: '0', feesTokenRaw: '0' } },
  });
}

// A landed burn (its mark already moved to the landing price by markBand): its holdings and fees go
// to idle, the fees are collected (spec §A8.4), and the mark is dropped. → { portfolio, collected }.
function burnBand(portfolio, { band, poolInfo }) {
  const b = bandsOf(portfolio);
  const mark = b.marks[key(band.id)];
  if (!mark) return { portfolio, collected: { quoteRaw: 0n, tokenRaw: 0n } };
  const fq = big(mark.feesQuoteRaw);
  const ft = big(mark.feesTokenRaw);
  const before = totalTokensOf(portfolio) - ft;
  const { [key(band.id)]: gone, ...marks } = b.marks;
  const out = withBook(portfolio, {
    ...b, marks,
    quoteRaw: (big(b.quoteRaw) + big(mark.quoteRaw) + fq).toString(), tokenRaw: (big(b.tokenRaw) + big(mark.tokenRaw) + ft).toString(),
    feesQuoteRaw: (big(b.feesQuoteRaw) + fq).toString(), feesTokenRaw: (big(b.feesTokenRaw) + ft).toString(),
  });
  return { portfolio: collectFees(out, { quoteRaw: fq, tokenRaw: ft, totalTokensBeforeRaw: before, poolInfo }), collected: { quoteRaw: fq, tokenRaw: ft } };
}

// A swap's fee on a band's mark (uncollected), and the seed's displaced share on the book.
function accrueFee(portfolio, { bandId, currency, feeRaw, displacedSeedRaw }) {
  const b = bandsOf(portfolio);
  const m = b.marks[key(bandId)];
  if (!m) return portfolio;
  const quote = currency === 'quote';
  const mark = quote ? { ...m, feesQuoteRaw: (big(m.feesQuoteRaw) + big(feeRaw)).toString() } : { ...m, feesTokenRaw: (big(m.feesTokenRaw) + big(feeRaw)).toString() };
  const displaced = quote
    ? { displacedSeedQuoteRaw: (big(b.displacedSeedQuoteRaw) + big(displacedSeedRaw)).toString() }
    : { displacedSeedTokenRaw: (big(b.displacedSeedTokenRaw) + big(displacedSeedRaw)).toString() };
  return withBook(portfolio, { ...b, ...displaced, marks: { ...b.marks, [key(bandId)]: mark } });
}

// An internal move (spec §A4.2): 'in' from the trading part to idle, 'out' back. No P&L; it never
// overdraws either side.
function moveCapital(portfolio, { direction, quoteRaw = 0n, tokenRaw = 0n, at = null }) {
  const b = bandsOf(portfolio);
  const q = big(quoteRaw);
  const t = big(tokenRaw);
  if (direction === 'in') {
    if (q > big(portfolio.quoteRaw) || t > big(portfolio.tokenRaw)) throw new Error('moveCapital: the trading part does not hold that much');
    return {
      ...portfolio, quoteRaw: (big(portfolio.quoteRaw) - q).toString(), tokenRaw: (big(portfolio.tokenRaw) - t).toString(),
      bands: {
        ...b, quoteRaw: (big(b.quoteRaw) + q).toString(), tokenRaw: (big(b.tokenRaw) + t).toString(), startedAt: b.startedAt || at,
        movedInQuoteRaw: (big(b.movedInQuoteRaw) + q).toString(), movedInTokenRaw: (big(b.movedInTokenRaw) + t).toString(),
      },
    };
  }
  if (direction === 'out') {
    if (q > big(b.quoteRaw) || t > big(b.tokenRaw)) throw new Error('moveCapital: the idle capital does not hold that much');
    return {
      ...portfolio, quoteRaw: (big(portfolio.quoteRaw) + q).toString(), tokenRaw: (big(portfolio.tokenRaw) + t).toString(),
      bands: {
        ...b, quoteRaw: (big(b.quoteRaw) - q).toString(), tokenRaw: (big(b.tokenRaw) - t).toString(),
        movedOutQuoteRaw: (big(b.movedOutQuoteRaw) + q).toString(), movedOutTokenRaw: (big(b.movedOutTokenRaw) + t).toString(),
      },
    };
  }
  throw new Error(`moveCapital: direction must be in or out, got ${direction}`);
}

// A paper post's gas (Plan ruling 6): on bands.gasWei and, with HYPE as the quote, off the trading
// quote, floored at 0, as a paper swap's gas is.
function chargeBandGas(portfolio, { gasWei, poolInfo }) {
  const b = bandsOf(portfolio);
  const g = big(gasWei);
  const out = withBook(portfolio, { ...b, gasWei: (big(b.gasWei) + g).toString() });
  if (poolInfo.quoteIsNative) {
    const q = big(out.quoteRaw) - g;
    out.quoteRaw = (q < 0n ? 0n : q).toString();
  }
  return out;
}

// The posts booked on the row, with their outcome: a post found here is never booked again.
function recordBooked(portfolio, { id, status, revert }) {
  const b = bandsOf(portfolio);
  return withBook(portfolio, { ...b, booked: [...b.booked.filter((x) => x.id !== id), { id, status, revert }].slice(-BOOKED_KEEP) });
}
const bookedOf = (portfolio, postId) => bandsOf(portfolio).booked.find((x) => x.id === postId) || null;

// The book's value parts at a price (spec §A8.1): each band's holdings from its liquidity, its
// uncollected fees from its mark (0 for an id in `zeroFees`: fees that cannot be read, Plan ruling
// 2), and idle. → bigints.
function bookValue({ bands, portfolio, sqrtPriceX96, poolInfo, zeroFees = new Set() }) {
  const b = bandsOf(portfolio);
  const idle = { quoteRaw: big(b.quoteRaw), tokenRaw: big(b.tokenRaw) };
  const positions = { quoteRaw: 0n, tokenRaw: 0n };
  const uncollected = { quoteRaw: 0n, tokenRaw: 0n };
  const perBand = [];
  for (const band of bands) {
    const h = holdings(band, sqrtPriceX96, poolInfo);
    const m = b.marks[key(band.id)];
    const fees = m && !zeroFees.has(band.id) ? { quoteRaw: big(m.feesQuoteRaw), tokenRaw: big(m.feesTokenRaw) } : { quoteRaw: 0n, tokenRaw: 0n };
    positions.quoteRaw += h.quoteRaw;
    positions.tokenRaw += h.tokenRaw;
    uncollected.quoteRaw += fees.quoteRaw;
    uncollected.tokenRaw += fees.tokenRaw;
    perBand.push({ id: band.id, quoteRaw: h.quoteRaw, tokenRaw: h.tokenRaw, feesQuoteRaw: fees.quoteRaw, feesTokenRaw: fees.tokenRaw });
  }
  return {
    quoteRaw: idle.quoteRaw + positions.quoteRaw + uncollected.quoteRaw,
    tokenRaw: idle.tokenRaw + positions.tokenRaw + uncollected.tokenRaw,
    idle, positions, uncollected, perBand,
  };
}

module.exports = {
  EMPTY_BOOK, heldIsToken, holdings, fillBetween, feeShare, totalTokensOf, applyBandFill, collectFees, markBand, mintBand, burnBand,
  accrueFee, moveCapital, chargeBandGas, recordBooked, bookedOf, bookValue,
};
```

- [ ] **Step 6: Run the tests and the suite**

Run: `node --test src/exec/portfolio.test.js src/bands/book.test.js && npm test`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/exec/portfolio.js src/exec/portfolio.test.js src/bands/book.js src/bands/book.test.js
git commit -m "Stage 3A: the band book's maths and valuation on the whole book" -m "valuation takes the band book: one liquidation figure for every token, rho, the trading part for sizing and the trading measure for learning; applyFill weights avgCost by the whole inventory when given it; trading baselines roll and shift; src/bands/book.js holds holdings, path-independent fills that change only the cost basis, the LP fee share with the seed's displaced part, marks, mints, burns, moves and gas." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: The paper post model and paper fills' path

**Spec:** §A7.1, §A7.2, §A7.4 (per-swap), §A5.8 (paper path), §A1.2 (`paper.js`, `src/exec/paper.js`). Facts §3.8, §3.9. Plan rulings 6, 7, 8.

**Files:**
- Create: `src/bands/paper.js`, `src/bands/paper.test.js`
- Modify: `src/exec/paper.js` (`paperFill` takes `readPathAt`; a filled paper swap stores `startSqrtPriceX96` and `endSqrtPriceX96`)
- Test: `src/exec/paper.test.js`

**Interfaces:**
- Consumes: Task 7's `book.js` (`heldIsToken`, `markBand`, `mintBand`, `burnBand`, `chargeBandGas`, `recordBooked`, `feeShare`), `bandsOf`; `sqrtAtTick` (Task 1); `postTradeTick` (Task 5).
- Produces (`src/bands/paper.js`):
  - `PAPER_GAS` (`{ base: 130000n, mint: 130000n, askMint: 90000n, burn: 90000n }`), `paperPostGas({ mints, askMints, burns }) → bigint`
  - `revertedMints(minting, landingSqrtX96) → [bandId]`
  - `paperPost({ postId, purpose, ladderId, planned, burnIds, bandIds, reason, decidedAt, decidedSec, decidedSqrtPriceX96, settings, budget, prevLadder, mode = 'paper' }) → { post, bands }` (documents of "Shared shapes"; `planned` is `planLadder`'s `bands`)
  - `landingPrice({ lastSwap, post, read }) → { sqrtPriceX96: bigint, from: 'swap' | 'decision' | 'read' }`
  - `landPaperPost(portfolio, { post, minting, burning, landing: { sqrtPriceX96 }, baseFeePerGas, poolInfo, meta }) → { portfolio, status: 'landed' | 'reverted', revert: null | 'MaximumAmountExceeded' | 'shortfall', reached: [bandId], gasWei: bigint, fills: [fill] }`
  - `swapFees({ swap, prev, bands, seedLiquidity, poolInfo }) → [{ bandId, currency, feeRaw, displacedSeedRaw }]`
- Produces (`src/exec/paper.js`): `paperFill({ rpc, poolInfo, proposal, latencySec, waitForBlock, from, readPathAt = null })`; with `readPathAt(blockNumber) → read`, a filled trade gains `startSqrtPriceX96` (the read's price at the landing block) and `endSqrtPriceX96` (moved by the input through the seed's liquidity), decimal strings, both `null` when the read fails or has no seed liquidity.

- [ ] **Step 1: Write the failing tests**

Create `src/bands/paper.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const paper = require('./paper');
const { sqrtAtTick } = require('../market/v4math');
const { newPortfolio, bandsOf } = require('../exec/portfolio');
const { mintBand } = require('./book');
const { planLadder } = require('./ladder');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { liveConfig } = require('../../test/helpers/liveWorld');

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const pool = poolInfoFixture();
const settings = liveConfig({ BANDS_MAX_PCT: '40' }).bands;
const s = (tick) => sqrtAtTick(tick);
const BID = { id: 74, mode: 'paper', ladderId: 12, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000' };
const ASK = { id: 71, mode: 'paper', ladderId: 12, side: 'ask', index: 0, holds: 'currency1', tickLower: 104400, tickUpper: 104600, liquidity: '130283448870217649883609', amountRaw: (242072n * E18).toString() };
const row = (idleQuote = 20n * E18, idleToken = 0n) => ({
  ...newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: 0n, day: '2026-12-03', avgCost: 0.00003 }),
  bands: { ...bandsOf({}), quoteRaw: idleQuote.toString(), tokenRaw: idleToken.toString() },
});
const POST = { id: 5, purpose: 'place', bandsIn: [74], bandsOut: [] };

test('the paper gas model is refit to facts §3.9 (spec §A7.2)', () => {
  const k = (x) => Number(x / 1000n);
  assert.equal(k(paper.paperPostGas({ mints: 1, askMints: 0, burns: 0 })), 260);
  assert.equal(k(paper.paperPostGas({ mints: 3, askMints: 0, burns: 0 })), 520);
  assert.equal(k(paper.paperPostGas({ mints: 1, askMints: 1, burns: 0 })), 350);
  assert.equal(k(paper.paperPostGas({ mints: 1, askMints: 0, burns: 1 })), 350);
  assert.equal(k(paper.paperPostGas({ mints: 0, askMints: 0, burns: 1 })), 220);
});

test('a mint reverts once the landing price has entered or passed its band; an edge is not entered (facts §3.8)', () => {
  assert.deepEqual(paper.revertedMints([BID, ASK], s(105004)), []);
  assert.deepEqual(paper.revertedMints([BID], s(105600)), []);
  assert.deepEqual(paper.revertedMints([BID], s(105600) + 1n), [74]);
  assert.deepEqual(paper.revertedMints([ASK], s(104600)), []);
  assert.deepEqual(paper.revertedMints([ASK], s(104599)), [71]);
  assert.deepEqual(paper.revertedMints([BID, ASK], s(104000)), [71]);
});

test('paperPost makes the post and its pending bands; it lands BAND_PAPER_LATENCY_SEC after the decision', () => {
  const plan = planLadder({ tick: 105004, poolInfo: pool, openingTick: 169800, settings: { ...settings, count: 1 }, sides: { asks: false, bids: true }, budget: { askTokenRaw: 0n, bidQuoteRaw: 6666600000000000000n, rho: 1, minQuote: 1 } });
  const at = new Date(1_800_000_000_000);
  const { post, bands } = paper.paperPost({
    postId: 5, purpose: 'place', ladderId: 12, planned: plan.bands, burnIds: [], bandIds: [74], reason: 'no_bands',
    decidedAt: at, decidedSec: 1_800_000_000, decidedSqrtPriceX96: s(105004), settings, budget: { capitalQuote: 100, bandsMaxPct: 40, placedQuote: 6.6666 }, prevLadder: null,
  });
  assert.equal(post.landsAt, 1_800_000_003);
  assert.deepEqual([post.status, post.mode, post.bandsIn, post.bandsOut, post.decidedSqrtPriceX96], ['pending', 'paper', [74], [], s(105004).toString()]);
  assert.deepEqual(bands.map((b) => [b.id, b.status, b.side, b.tickLower, b.tickUpper, b.liquidity, b.amountRaw, b.mintPostId]),
    [[74, 'pending_mint', 'bid', 105600, 105800, '131539408499387493098646', '6666600000000000000', 5]]);
});

test('landingPrice: the last recorded swap at or before the landing time, else the decision\'s price, else the read\'s', () => {
  const post = { decidedSqrtPriceX96: s(105004).toString() };
  assert.equal(paper.landingPrice({ lastSwap: { sqrtPriceX96: s(105100).toString() }, post, read: { sqrtPriceX96: s(1) } }).sqrtPriceX96, s(105100));
  assert.equal(paper.landingPrice({ lastSwap: null, post, read: { sqrtPriceX96: s(1) } }).from, 'decision');
  assert.equal(paper.landingPrice({ lastSwap: null, post: { decidedSqrtPriceX96: null }, read: { sqrtPriceX96: s(1) } }).from, 'read');
});

test('a landed place: idle pays the mint, the band is marked, gas is charged, the post is booked', () => {
  const out = paper.landPaperPost(row(), { post: POST, minting: [BID], burning: [], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.equal(out.status, 'landed');
  assert.equal(out.gasWei, 260000n * GWEI);
  const b = bandsOf(out.portfolio);
  assert.equal(b.quoteRaw, (20n * E18 - 6666600000000000000n).toString());
  assert.ok(b.marks['74']);
  assert.equal(b.gasWei, (260000n * GWEI).toString());
  assert.equal(out.portfolio.quoteRaw, (100n * E18 - 260000n * GWEI).toString(), 'HYPE gas from the trading quote');
  assert.deepEqual(b.booked, [{ id: 5, status: 'landed', revert: null }]);
});

test('a mint the price reached reverts MaximumAmountExceeded: the old book stays, gas is still charged', () => {
  const out = paper.landPaperPost(row(), { post: POST, minting: [BID], burning: [], landing: { sqrtPriceX96: s(105700) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.deepEqual([out.status, out.revert, out.reached], ['reverted', 'MaximumAmountExceeded', [74]]);
  const b = bandsOf(out.portfolio);
  assert.equal(b.quoteRaw, (20n * E18).toString());
  assert.deepEqual(b.marks, {});
  assert.equal(b.revertedPosts, 1);
  assert.equal(b.gasWei, (260000n * GWEI).toString());
  assert.deepEqual(b.booked, [{ id: 5, status: 'reverted', revert: 'MaximumAmountExceeded' }]);
});

test('a re-centre burns first (its conversion booked as a fill at the landing price) and then mints from the proceeds', () => {
  const live = mintBand(row(6666600000000000000n), { band: BID, sqrtPriceX96: s(105004), poolInfo: pool });
  const NEXT = { ...BID, id: 75, tickLower: 105800, tickUpper: 106000, liquidity: '1', amountRaw: '6000000000000000000' };
  const post = { id: 6, purpose: 'recentre', bandsIn: [75], bandsOut: [74] };
  const out = paper.landPaperPost(live, { post, minting: [NEXT], burning: [BID], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas: GWEI, poolInfo: pool, meta: { blockNumber: 3 } });
  assert.equal(out.status, 'landed');
  assert.deepEqual(out.fills, [], 'the price did not move: no conversion');
  assert.equal(out.gasWei, 350000n * GWEI);
  const b = bandsOf(out.portfolio);
  assert.equal(b.marks['74'], undefined);
  assert.ok(b.marks['75']);
  assert.equal(b.quoteRaw, (6666599999999999999n - 6000000000000000000n).toString());
  const entered = paper.landPaperPost(live, { post, minting: [NEXT], burning: [BID], landing: { sqrtPriceX96: s(105900) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.equal(entered.status, 'reverted', 'the price has entered the new band: the whole post reverts');
});

test('a re-centre whose burns and idle cannot pay its mints reverts shortfall (Plan ruling 7)', () => {
  const out = paper.landPaperPost(row(0n), { post: POST, minting: [BID], burning: [], landing: { sqrtPriceX96: s(105004) }, baseFeePerGas: GWEI, poolInfo: pool });
  assert.deepEqual([out.status, out.revert], ['reverted', 'shortfall']);
  assert.equal(bandsOf(out.portfolio).quoteRaw, '0');
});

test('swapFees: one recorded swap\'s fee to every band it passed (spec §A7.4)', () => {
  const swap = { side: 'sell', quoteRaw: '1', tokenRaw: (1000000n * E18).toString(), sqrtPriceX96: s(105700).toString(), liquidity: '205600513195795932137885', lpFeePips: 3000, ours: false };
  const fees = paper.swapFees({ swap, prev: { sqrtPriceX96: s(105500).toString() }, bands: [BID, ASK], seedLiquidity: 205600513195795932137885n, poolInfo: pool });
  assert.deepEqual(fees, [{ bandId: 74, currency: 'token', feeRaw: 586707023146022033356n, displacedSeedRaw: 586707023146022033356n }]);
});
```

Append to `src/exec/paper.test.js`:

```js
{
  const { sqrtAtTick, tickAtSqrt } = require('../market/v4math');
  const PATH_SEED = 205600513195795932137885n;
  test('a filled paper swap stores its path: the pool\'s price at the landing block, moved through the seed\'s liquidity (spec §A5.8)', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    const asked = [];
    const readPathAt = async (n) => { asked.push(n); return { sqrtPriceX96: sqrtAtTick(105004), seedLiquidity: PATH_SEED, lpFee: 0 }; };
    const t = await fillWith(rpc, { readPathAt, proposal: buy({ amountInRaw: 5n * E18 }) });
    assert.deepEqual(asked, [101]);
    assert.equal(t.startSqrtPriceX96, sqrtAtTick(105004).toString());
    assert.equal(t.endSqrtPriceX96, '15028325566912989927209486491620');
    assert.equal(tickAtSqrt(BigInt(t.endSqrtPriceX96)), 104912);
  });

  test('a paper fill without readPathAt has no path; a failed path read stores nulls; a revert has none', async () => {
    const { rpc } = routerRpc({ quote: () => 996n * E18, estimateGas: () => '0x30d40' });
    const plain = await fillWith(rpc);
    assert.equal('startSqrtPriceX96' in plain, false);
    const failed = await fillWith(rpc, { readPathAt: async () => { throw new Error('node down'); } });
    assert.deepEqual([failed.startSqrtPriceX96, failed.endSqrtPriceX96], [null, null]);
    const { rpc: low } = routerRpc({ quote: () => 1n, estimateGas: () => '0x30d40' });
    const reverted = await fillWith(low, { readPathAt: async () => ({ sqrtPriceX96: sqrtAtTick(105004), seedLiquidity: PATH_SEED, lpFee: 0 }) });
    assert.equal(reverted.status, 'reverted');
    assert.equal('startSqrtPriceX96' in reverted, false);
  });
}
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/bands/paper.test.js src/exec/paper.test.js`
Expected: FAIL (`Cannot find module './paper'`; the path tests see no `startSqrtPriceX96`).

- [ ] **Step 3: Write `src/bands/paper.js`**

```js
'use strict';
const { sqrtAtTick } = require('../market/v4math');
const { bandsOf } = require('../exec/portfolio');
const { heldIsToken, markBand, mintBand, burnBand, chargeBandGas, recordBooked, feeShare } = require('./book');

// Paper band posts (stage 3 spec §A7): a post is decided at step 12a and lands BAND_PAPER_LATENCY_SEC
// later, on the first tick at or after that time (Plan ruling 8). A mint whose band the landing price
// has entered or passed reverts the whole post (facts §3.8), and a re-centre whose burns and idle
// cannot pay its mints reverts too (Plan ruling 7); either way the old bands stay and the gas is
// charged. Pure: the runtime (src/bands/valueBook.js) reads and writes the documents.

const PAPER_GAS = Object.freeze({ base: 130_000n, mint: 130_000n, askMint: 90_000n, burn: 90_000n }); // refit to facts §3.9

function paperPostGas({ mints, askMints, burns }) {
  return PAPER_GAS.base + PAPER_GAS.mint * BigInt(mints) + PAPER_GAS.askMint * BigInt(askMints) + PAPER_GAS.burn * BigInt(burns);
}

// The mints a landing price reverts: a currency0 band (above the price) once the price is past its
// lower edge, a currency1 band (below) once it is under its upper edge. An edge itself is not entered.
function revertedMints(minting, landingSqrtX96) {
  const p = BigInt(landingSqrtX96);
  return minting.filter((b) => (b.holds === 'currency0' ? p > sqrtAtTick(b.tickLower) : p < sqrtAtTick(b.tickUpper))).map((b) => b.id);
}

// A post and its new bands, as documents (pending; the bands pending_mint).
function paperPost({ postId, purpose, ladderId, planned, burnIds, bandIds, reason, decidedAt, decidedSec, decidedSqrtPriceX96, settings, budget = null, prevLadder = null, mode = 'paper' }) {
  const bands = planned.map((b, i) => ({
    id: bandIds[i], mode, ladderId, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper, liquidity: String(b.liquidity), holds: b.holds,
    amountRaw: String(b.amountRaw), amount0Max: String(b.amount0Max), amount1Max: String(b.amount1Max), status: 'pending_mint', tokenId: null,
    mintPostId: postId, burnPostId: null, decidedAt, liveAt: null, liveAtPos: null, removedAt: null, removedAtPos: null, convertedAt: null,
    last: null, feesQuoteRaw: '0', feesTokenRaw: '0', returned: false, reason: null,
  }));
  const post = {
    id: postId, mode, purpose, ladderId, bandsIn: bands.map((b) => b.id), bandsOut: [...burnIds], reason, decidedAt, decidedSec,
    decidedSqrtPriceX96: decidedSqrtPriceX96 === null || decidedSqrtPriceX96 === undefined ? null : String(decidedSqrtPriceX96),
    deadline: null, landsAt: decidedSec + settings.paperLatencySec, sendKey: null, status: 'pending', txHash: null, nonce: null,
    gasWei: null, revert: null, resolvedAt: null, error: null, budget, prevLadder,
  };
  return { post, bands };
}

// The landing price (spec §A7.2): the last recorded swap at or before the landing time, else the
// decision's price, else (a removal decided with no read) the read's.
function landingPrice({ lastSwap, post, read }) {
  if (lastSwap && /^\d+$/.test(String(lastSwap.sqrtPriceX96 ?? ''))) return { sqrtPriceX96: BigInt(lastSwap.sqrtPriceX96), from: 'swap' };
  if (post.decidedSqrtPriceX96) return { sqrtPriceX96: BigInt(post.decidedSqrtPriceX96), from: 'decision' };
  return { sqrtPriceX96: BigInt(read.sqrtPriceX96), from: 'read' };
}

// One post landing on the row: reverted (the input row plus its gas and a revert count), or landed
// (burns marked to the landing price and taken to idle, then mints paid from idle, then gas). Either
// way the post goes on the row's booked list. → { portfolio, status, revert, reached, gasWei, fills }.
function landPaperPost(portfolio, { post, minting, burning, landing, baseFeePerGas, poolInfo, meta = {} }) {
  const askMints = minting.filter((b) => heldIsToken(b, poolInfo)).length;
  const gasWei = paperPostGas({ mints: minting.length, askMints, burns: burning.length }) * BigInt(baseFeePerGas);
  const reverted = (revert, reached = []) => {
    const charged = chargeBandGas(portfolio, { gasWei, poolInfo });
    const b = bandsOf(charged);
    const p = recordBooked({ ...charged, bands: { ...b, revertedPosts: b.revertedPosts + 1 } }, { id: post.id, status: 'reverted', revert });
    return { portfolio: p, status: 'reverted', revert, reached, gasWei, fills: [] };
  };
  const reached = revertedMints(minting, landing.sqrtPriceX96);
  if (reached.length) return reverted('MaximumAmountExceeded', reached);
  let p = portfolio;
  const fills = [];
  for (const band of burning) {
    const marked = markBand(p, { band, sqrtPriceX96: landing.sqrtPriceX96, poolInfo, meta });
    if (marked.fill) fills.push(marked.fill);
    p = burnBand(marked.portfolio, { band, poolInfo }).portfolio;
  }
  const idle = bandsOf(p);
  const need = { quoteRaw: 0n, tokenRaw: 0n };
  for (const band of minting) need[heldIsToken(band, poolInfo) ? 'tokenRaw' : 'quoteRaw'] += BigInt(band.amountRaw);
  if (BigInt(idle.quoteRaw) < need.quoteRaw || BigInt(idle.tokenRaw) < need.tokenRaw) return reverted('shortfall');
  for (const band of minting) p = mintBand(p, { band, sqrtPriceX96: landing.sqrtPriceX96, poolInfo });
  p = recordBooked(chargeBandGas(p, { gasWei, poolInfo }), { id: post.id, status: 'landed', revert: null });
  return { portfolio: p, status: 'landed', revert: null, reached: [], gasWei, fills };
}

// One recorded swap's LP fee to each band it passed (feeShare's rule).
function swapFees({ swap, prev, bands, seedLiquidity, poolInfo }) {
  const out = [];
  for (const band of bands) {
    const f = feeShare({ band, swap, prev, seedLiquidity, poolInfo });
    if (f) out.push({ bandId: band.id, ...f });
  }
  return out;
}

module.exports = { PAPER_GAS, paperPostGas, revertedMints, paperPost, landingPrice, landPaperPost, swapFees };
```

- [ ] **Step 4: Give paper fills their path**

In `src/exec/paper.js`, require `postTradeTick` from `../bands/selfCross`, add `readPathAt = null` to `paperFill`'s parameters, and add above `paperFill`:

```js
// A paper fill's executed path, for detection (stage 3 spec §A5.8): the pool's price at the landing
// block, and that price moved by the fill's input through the seed's liquidity (an overstatement,
// which errs toward alerting). null fields when the read fails or has no seed liquidity.
async function pathAt(readPathAt, blockNumber, proposal, poolInfo) {
  try {
    const at = await readPathAt(blockNumber);
    const start = BigInt(at.sqrtPriceX96);
    const end = typeof at.seedLiquidity === 'bigint' && at.seedLiquidity > 0n ? postTradeTick({ proposal, read: at, poolInfo }).sqrtPriceX96 : null;
    return { startSqrtPriceX96: start.toString(), endSqrtPriceX96: end === null ? null : end.toString() };
  } catch {
    return { startSqrtPriceX96: null, endSqrtPriceX96: null };
  }
}
```

In `paperFill`, after the revert return and the gas estimate, compute `const path = readPathAt ? await pathAt(readPathAt, block.number, proposal, poolInfo) : null;` and spread `...(path || {})` as the last entry of the filled trade object.

- [ ] **Step 5: Run the tests and the suite**

Run: `node --test src/bands/paper.test.js src/exec/paper.test.js && npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/bands/paper.js src/bands/paper.test.js src/exec/paper.js src/exec/paper.test.js
git commit -m "Stage 3A: paper band posts and paper fills' paths" -m "A paper post lands BAND_PAPER_LATENCY_SEC after its decision at the last recorded price; a mint the price has reached reverts MaximumAmountExceeded and a short re-centre reverts shortfall, keeping the old bands and charging the refit gas model; landed burns book their conversion and take holdings and fees to idle; swapFees gives each band its share of a recorded swap's LP fee. Paper swaps store their executed path for detection." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 9: Band state, repositories and indexes

**Spec:** §A2 (state), §A9 (triggers, holds), §A8.6 (timings), §A11 (collections, documents, indexes, counters). Plan rulings 11, 13.

**Files:**
- Create: `src/bands/state.js`, `src/bands/state.test.js`
- Create: `src/db/bands.js`, `src/db/bands.test.js`
- Modify: `src/db/state.js` (`defaultState`: `switches.bands: true`, `bands: { … }`)
- Modify: `src/db/index.js` (the band indexes)
- Modify: `src/db/swaps.js` (`swapsAfter`, `swapAtOrBefore`)
- Modify: `src/db/trades.js` (`markSelfCross`)
- Test: `src/db/state.test.js` (the default switches now include `bands: true`, and the default state has `bands`), `src/db/index.test.js`, and any test that pins the `live` command's `result.switches` (`src/agent/commands.test.js`: the default switches gain `bands: true`)

**Interfaces:**
- Consumes: `pageSize` (`src/db/decisions.js`).
- Produces (`src/bands/state.js`):
  - `BAND_STATUSES`, `COUNTED`, `IN_POOL`, `POST_STATUSES`, `BANDS_DEFAULT`, `UNVALUED_ALERT_MS` (60,000), `UNVALUED_REMOVE_MS` (600,000), `UNVALUED_REPEAT_MS` (600,000), `REMOVAL_ALERT_MS` (300,000)
  - `canMoveBand(from, to) → boolean`
  - `bandsStateOf(state) → { on, hold, removeDue, ladder, lastPostAt, removedAt, unvaluedSince, summary }`
  - `bandModeOf({ state, swapMode, poolCheck }) → { mode: 'paper' | 'off', why: null | 'bands_off' | 'hold' | 'live_swaps' | 'pool_tick_spacing' | 'pool_sealed' | 'pool_policy' }`
  - `removalTrigger({ state, band, limits, effective, nowMs }) → null | { reason, returnCapital }` (`band` is `bandModeOf`'s answer)
  - `bandHolds({ state, nowMs, effective, hasValuation, unvalued, tradePending }) → [name]` (`pause_operator`, `pause_barred`, `pause_claude`, `claude_pause`, `rollback_due`, `no_read`, `book_unvalued`, `trade_pending`)
- Produces (`src/db/bands.js`): `insertBands(db, docs)`, `getBand(db, id)`, `bandsOfMode(db, mode, statuses)`, `countedBands(db, { modes })`, `bandsByIds(db, ids)`, `setBandStatus(db, id, { from, to, set }) → boolean` (throws on a move `canMoveBand` refuses), `updateBand(db, id, set)`, `bandsLiveAt(db, { mode, atSec })`, `liveBandsAtTick(db, tick)`, `insertPost(db, post)`, `getPost(db, id)`, `pendingPost(db, mode)`, `setPostStatus(db, id, { from = ['pending'], set }) → boolean`, `postsPage(db, { mode, limit, before })`, `insertBandFills(db, fills)`, `insertMove(db, move)`. Every read leaves out `_id`.
- Produces (`src/db/swaps.js`): `swapsAfter(db, pos, toBlock)` (oldest first), `swapAtOrBefore(db, pos) → swap | null`, where `pos = { blockNumber, logIndex }`.
- Produces (`src/db/trades.js`): `markSelfCross(db, id, selfCross)` (sets `trades.selfCross = { bandIds, at }`).
- Counters (through `nextSeq`): `band`, `band_post`, `band_fill`, `band_ladder`, `band_move`.

- [ ] **Step 1: Write the failing tests**

Create `src/bands/state.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('./state');

const NOW = Date.UTC(2026, 11, 3, 12);
const later = (ms) => new Date(NOW + ms);

test('statuses and the moves between them', () => {
  assert.deepEqual([...S.COUNTED], ['pending_mint', 'live', 'pending_burn', 'unknown']);
  assert.deepEqual([...S.IN_POOL], ['live', 'pending_burn']);
  assert.equal(S.canMoveBand('pending_mint', 'live'), true);
  assert.equal(S.canMoveBand('live', 'pending_burn'), true);
  assert.equal(S.canMoveBand('pending_burn', 'live'), true, 'a reverted burn');
  assert.equal(S.canMoveBand('removed', 'live'), false);
  assert.equal(S.canMoveBand('failed', 'live'), false);
});

test('bandsStateOf supplies the defaults for a stage 2 state document; bands are on unless switched off', () => {
  assert.deepEqual(S.bandsStateOf({ switches: { swaps: false } }), { on: true, hold: null, removeDue: null, ladder: null, lastPostAt: null, removedAt: null, unvaluedSince: null, summary: null });
  assert.equal(S.bandsStateOf({ switches: { bands: false } }).on, false);
  assert.equal(S.bandsStateOf(null).on, true);
  assert.deepEqual(S.bandsStateOf({ bands: { hold: { reason: 'self_cross' } } }).hold, { reason: 'self_cross' });
});

test('band mode (spec §A2): paper, or off with a why', () => {
  const ok = { ok: true, why: null };
  assert.deepEqual(S.bandModeOf({ state: {}, swapMode: 'paper', poolCheck: ok }), { mode: 'paper', why: null });
  assert.deepEqual(S.bandModeOf({ state: {}, swapMode: 'live', poolCheck: ok }), { mode: 'off', why: 'live_swaps' });
  assert.deepEqual(S.bandModeOf({ state: { switches: { bands: false } }, swapMode: 'paper', poolCheck: ok }), { mode: 'off', why: 'bands_off' });
  assert.deepEqual(S.bandModeOf({ state: { bands: { hold: { reason: 'self_cross' } } }, swapMode: 'paper', poolCheck: ok }), { mode: 'off', why: 'hold' });
  assert.deepEqual(S.bandModeOf({ state: {}, swapMode: 'paper', poolCheck: { ok: false, why: 'pool_sealed' } }), { mode: 'off', why: 'pool_sealed' });
});

test('removal triggers (spec §A9), in order; stale data is not one', () => {
  const paper = { mode: 'paper', why: null };
  const t = (state, o = {}) => S.removalTrigger({ state, band: paper, limits: { bandsMaxPct: 40 }, effective: { state: 'calm' }, nowMs: NOW, ...o });
  assert.equal(t({}), null);
  assert.equal(t({}, { effective: null }), null, 'no read: a hold, never a removal');
  assert.deepEqual(t({ bands: { removeDue: { reason: 'operator_pause', returnCapital: false } } }), { reason: 'operator_pause', returnCapital: false });
  assert.deepEqual(t({ kill: { reason: 'x' } }), { reason: 'kill', returnCapital: false });
  assert.deepEqual(t({ pauses: { daily_loss: { until: later(1000) } } }), { reason: 'daily_loss', returnCapital: false });
  assert.equal(t({ pauses: { daily_loss: { until: later(-1000) } } }), null, 'a pause that has ended');
  assert.deepEqual(t({ pauses: { limits_corrupt: { until: null } } }), { reason: 'limits_corrupt', returnCapital: false });
  assert.deepEqual(t({}, { effective: { state: 'manipulated' } }), { reason: 'state_manipulated', returnCapital: false });
  assert.deepEqual(t({}, { effective: { state: 'unknown' } }), { reason: 'state_unknown', returnCapital: false });
  assert.equal(t({ bands: { unvaluedSince: new Date(NOW - 599_999) } }), null);
  assert.deepEqual(t({ bands: { unvaluedSince: new Date(NOW - 600_000) } }), { reason: 'book_unvalued', returnCapital: false });
  assert.deepEqual(t({}, { band: { mode: 'off', why: 'bands_off' } }), { reason: 'bands_off', returnCapital: true });
  assert.deepEqual(t({ bands: { hold: { reason: 'bands_remove_all' } } }, { band: { mode: 'off', why: 'hold' } }), { reason: 'bands_remove_all', returnCapital: false });
  assert.deepEqual(t({}, { band: { mode: 'off', why: 'pool_policy' } }), { reason: 'pool_policy', returnCapital: false });
  assert.deepEqual(t({}, { limits: { bandsMaxPct: 0 } }), { reason: 'max_pct_zero', returnCapital: true });
});

test('holds (spec §A9) keep the bands and stop placements', () => {
  const h = (state, o = {}) => S.bandHolds({ state, nowMs: NOW, effective: { state: 'calm', suggest: { pause_minutes: 0 } }, hasValuation: true, unvalued: false, tradePending: false, ...o });
  assert.deepEqual(h({}), []);
  assert.deepEqual(h({ pauses: { operator: { until: null } } }), ['pause_operator']);
  assert.deepEqual(h({ pauses: { barred: { until: later(1) } } }), ['pause_barred']);
  assert.deepEqual(h({}, { effective: { state: 'calm', suggest: { pause_minutes: 5 } } }), ['claude_pause']);
  assert.deepEqual(h({ strategy: { rollbackDue: { reason: 'x' } } }), ['rollback_due']);
  assert.deepEqual(h({}, { hasValuation: false }), ['no_read']);
  assert.deepEqual(h({}, { unvalued: true }), ['book_unvalued']);
  assert.deepEqual(h({}, { tradePending: true }), ['trade_pending']);
});
```

Create `src/db/bands.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const repo = require('./bands');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const band = (id, o = {}) => ({ id, mode: 'paper', status: 'live', tickLower: 100, tickUpper: 300, liquidity: '1', liveAt: null, removedAt: null, ...o });

test('counted bands are pending_mint, live, pending_burn and unknown, of the modes asked for', async () => {
  await repo.insertBands(db, [band(1, { status: 'pending_mint' }), band(2), band(3, { status: 'pending_burn' }), band(4, { status: 'unknown' }),
    band(5, { status: 'removed' }), band(6, { status: 'failed' }), band(7, { mode: 'live' })]);
  assert.deepEqual((await repo.countedBands(db, { modes: ['paper'] })).map((b) => b.id), [1, 2, 3, 4]);
  assert.deepEqual((await repo.countedBands(db, { modes: ['paper', 'live'] })).map((b) => b.id), [1, 2, 3, 4, 7]);
  assert.deepEqual((await repo.bandsOfMode(db, 'paper', ['live', 'pending_burn'])).map((b) => b.id), [2, 3]);
  assert.equal((await repo.getBand(db, 2))._id, undefined);
  assert.deepEqual((await repo.bandsByIds(db, [3, 1])).map((b) => b.id), [1, 3]);
});

test('setBandStatus moves a band only from the statuses named and only along an allowed move', async () => {
  await repo.insertBands(db, [band(1, { status: 'pending_mint' })]);
  assert.equal(await repo.setBandStatus(db, 1, { from: ['pending_mint'], to: 'live', set: { liveAt: new Date(5000) } }), true);
  assert.equal(await repo.setBandStatus(db, 1, { from: ['pending_mint'], to: 'live' }), false, 'no longer pending');
  await assert.rejects(repo.setBandStatus(db, 1, { from: ['removed'], to: 'live' }), /cannot move from removed to live/);
  assert.equal((await repo.getBand(db, 1)).liveAt.getTime(), 5000);
});

test('bandsLiveAt: liveAt ≤ t < removedAt, by time (paper detection, spec §A5.8)', async () => {
  await repo.insertBands(db, [band(1, { liveAt: new Date(100_000) }), band(2, { liveAt: new Date(100_000), removedAt: new Date(200_000), status: 'removed' }), band(3, { status: 'pending_mint' })]);
  assert.deepEqual((await repo.bandsLiveAt(db, { mode: 'paper', atSec: 99 })).map((b) => b.id), []);
  assert.deepEqual((await repo.bandsLiveAt(db, { mode: 'paper', atSec: 100 })).map((b) => b.id), [1, 2]);
  assert.deepEqual((await repo.bandsLiveAt(db, { mode: 'paper', atSec: 200 })).map((b) => b.id), [1]);
});

test('posts: the one pending, a guarded status change, and pages newest first', async () => {
  for (const id of [1, 2, 3]) await repo.insertPost(db, { id, mode: 'paper', purpose: 'place', status: id === 3 ? 'pending' : 'landed' });
  assert.equal((await repo.pendingPost(db, 'paper')).id, 3);
  assert.equal(await repo.setPostStatus(db, 3, { set: { status: 'landed' } }), true);
  assert.equal(await repo.setPostStatus(db, 3, { set: { status: 'reverted' } }), false);
  assert.equal(await repo.pendingPost(db, 'paper'), null);
  assert.deepEqual((await repo.postsPage(db, { mode: 'paper', limit: 2 })).map((p) => p.id), [3, 2]);
  assert.deepEqual((await repo.postsPage(db, { before: 2 })).map((p) => p.id), [1]);
});

test('liveBandsAtTick: live-mode bands in the pool that contain the tick', async () => {
  await repo.insertBands(db, [band(1, { mode: 'live', liquidity: '5' }), band(2, { mode: 'live', tickLower: 300, tickUpper: 500 }), band(3)]);
  assert.deepEqual((await repo.liveBandsAtTick(db, 200)).map((b) => b.id), [1]);
  assert.deepEqual((await repo.liveBandsAtTick(db, 300)).map((b) => b.id), [2]);
});
```

Append to `src/db/bands.test.js` (the swap cursors and `markSelfCross` serve the band runtime; their tests live here, with this file's own database):

```js
{
  const { insertSwaps, swapsAfter, swapAtOrBefore } = require('./swaps');
  const { insertTrade, getTrade, markSelfCross } = require('./trades');
  const at = (blockNumber, logIndex) => ({ txHash: `0x${String(blockNumber * 100 + logIndex).padStart(64, '0')}`, logIndex, blockNumber, blockTime: blockNumber, side: 'buy', quote: 1, ours: false });

  test('swapsAfter and swapAtOrBefore walk the swaps by (blockNumber, logIndex): the band book\'s fee cursor', async () => {
    await insertSwaps(db, [at(10, 0), at(10, 2), at(11, 1), at(12, 0)]);
    assert.deepEqual((await swapsAfter(db, { blockNumber: 10, logIndex: 0 }, 11)).map((s) => [s.blockNumber, s.logIndex]), [[10, 2], [11, 1]]);
    const prev = await swapAtOrBefore(db, { blockNumber: 11, logIndex: 0 });
    assert.deepEqual([prev.blockNumber, prev.logIndex], [10, 2]);
    assert.equal(await swapAtOrBefore(db, { blockNumber: 9, logIndex: 99 }), null);
  });

  test('markSelfCross records the bands a trade crossed', async () => {
    const t = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'buy', blockTime: 1 });
    await markSelfCross(db, t.id, { bandIds: [71], at: new Date(0) });
    assert.deepEqual((await getTrade(db, t.id)).selfCross, { bandIds: [71], at: new Date(0) });
  });
}
```

Append to `src/db/index.test.js`:

```js
test('the band collections have the indexes of stage 3 spec §A11', async () => {
  const db = mongo.db;
  await ensureIndexes(db);
  assert.equal(find(await indexes(db, 'bands'), { id: -1 }).unique, true);
  assert.ok(find(await indexes(db, 'bands'), { mode: 1, status: 1 }));
  assert.ok(find(await indexes(db, 'bands'), { mode: 1, liveAt: 1 }));
  const tokenId = find(await indexes(db, 'bands'), { tokenId: 1 });
  assert.equal(tokenId.unique, true);
  assert.deepEqual(tokenId.partialFilterExpression, { mode: 'live', tokenId: { $type: 'string' } });
  assert.equal(find(await indexes(db, 'band_posts'), { id: -1 }).unique, true);
  assert.ok(find(await indexes(db, 'band_posts'), { mode: 1, status: 1 }));
  assert.ok(find(await indexes(db, 'band_fills'), { mode: 1, blockTime: -1 }));
  assert.ok(find(await indexes(db, 'band_fills'), { bandId: 1 }));
  assert.equal(find(await indexes(db, 'band_moves'), { id: -1 }).unique, true);
  assert.ok(find(await indexes(db, 'band_moves'), { status: 1 }));
});
```

(If `src/db/index.test.js` names its database handle, its `find` helper, its `indexes` helper or its `ensureIndexes` import differently, use its names.)

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/bands/state.test.js src/db/bands.test.js src/db/index.test.js`
Expected: FAIL (missing modules and functions).

- [ ] **Step 3: Write `src/bands/state.js`**

```js
'use strict';

// Band and post statuses, the band mode, and what removes or holds the bands (stage 3 spec §A2,
// §A9), pure. bandsStateOf supplies the defaults for state documents older than stage 3.

const BAND_STATUSES = Object.freeze(['pending_mint', 'live', 'pending_burn', 'unknown', 'removed', 'failed']);
const COUNTED = Object.freeze(['pending_mint', 'live', 'pending_burn', 'unknown']); // the guard counts these (§A5.2)
const IN_POOL = Object.freeze(['live', 'pending_burn']); // positions that hold principal
const POST_STATUSES = Object.freeze(['pending', 'landed', 'reverted', 'dropped', 'refused', 'unresolved']);
const MOVES = Object.freeze({
  pending_mint: ['live', 'failed', 'unknown'],
  live: ['pending_burn', 'removed', 'unknown'],
  pending_burn: ['removed', 'live', 'unknown'],
  unknown: ['live', 'removed', 'failed'],
  removed: [],
  failed: [],
});
const UNVALUED_ALERT_MS = 60_000; // §A8.6: the first alert
const UNVALUED_REMOVE_MS = 600_000; // §A8.6: every band removed, and the row values again
const UNVALUED_REPEAT_MS = 600_000; // §A8.6: the alert repeats every 10 min
const REMOVAL_ALERT_MS = 300_000; // §A9: a blocked removal's alert repeats every 5 min
const BANDS_DEFAULT = Object.freeze({ hold: null, removeDue: null, ladder: null, lastPostAt: null, removedAt: null, unvaluedSince: null, summary: null });

const canMoveBand = (from, to) => Boolean(MOVES[from] && MOVES[from].includes(to));
const inForce = (p, nowMs) => Boolean(p) && (!p.until || new Date(p.until).getTime() > nowMs);

function bandsStateOf(state) {
  const s = state || {};
  return { on: !(s.switches && s.switches.bands === false), ...BANDS_DEFAULT, ...(s.bands || {}) };
}

// The band mode (spec §A2's table). Part A has paper or off; live is Part B's.
function bandModeOf({ state, swapMode, poolCheck }) {
  const bs = bandsStateOf(state);
  if (poolCheck && !poolCheck.ok) return { mode: 'off', why: poolCheck.why };
  if (!bs.on) return { mode: 'off', why: 'bands_off' };
  if (bs.hold) return { mode: 'off', why: 'hold' };
  if (swapMode === 'live') return { mode: 'off', why: 'live_swaps' };
  return { mode: 'paper', why: null };
}

// What removes every band (spec §A9), first match: a removal already due, a kill, the daily-loss or
// limits_corrupt pause, a manipulated or unknown state, a book unvalued for 600 s, bands_off, a hold,
// an unusable pool, or a cap of 0. `effective` is null with no read: stale data is not a trigger.
// returnCapital: the capital goes back once nothing is counted (bands_off, a cap of 0).
function removalTrigger({ state, band, limits, effective, nowMs }) {
  const s = state || {};
  const bs = bandsStateOf(s);
  const pauses = s.pauses || {};
  if (bs.removeDue) return { reason: bs.removeDue.reason, returnCapital: Boolean(bs.removeDue.returnCapital) };
  if (s.kill) return { reason: 'kill', returnCapital: false };
  if (inForce(pauses.daily_loss, nowMs)) return { reason: 'daily_loss', returnCapital: false };
  if (inForce(pauses.limits_corrupt, nowMs)) return { reason: 'limits_corrupt', returnCapital: false };
  if (effective && (effective.state === 'manipulated' || effective.state === 'unknown')) return { reason: `state_${effective.state}`, returnCapital: false };
  if (bs.unvaluedSince && nowMs - new Date(bs.unvaluedSince).getTime() >= UNVALUED_REMOVE_MS) return { reason: 'book_unvalued', returnCapital: false };
  if (band.why === 'bands_off') return { reason: 'bands_off', returnCapital: true };
  if (band.why === 'hold') return { reason: bs.hold.reason, returnCapital: false };
  if (band.why && band.why.startsWith('pool_')) return { reason: band.why, returnCapital: false };
  if (limits && limits.bandsMaxPct === 0) return { reason: 'max_pct_zero', returnCapital: true };
  return null;
}

// What holds the bands as they are, with no placement or re-centre (spec §A9): an operator, barred or
// Claude pause, Claude's pause_minutes, a due rollback, no valued read, an unvaluable book, or a live
// trade or trading-wallet send not yet settled (review I1).
function bandHolds({ state, nowMs, effective, hasValuation, unvalued, tradePending }) {
  const s = state || {};
  const pauses = s.pauses || {};
  const out = [];
  for (const k of ['operator', 'barred', 'claude']) if (inForce(pauses[k], nowMs)) out.push(`pause_${k}`);
  if (effective && effective.suggest && Number(effective.suggest.pause_minutes) > 0) out.push('claude_pause');
  if (s.strategy && s.strategy.rollbackDue) out.push('rollback_due');
  if (!hasValuation) out.push('no_read');
  if (unvalued) out.push('book_unvalued');
  if (tradePending) out.push('trade_pending');
  return out;
}

module.exports = {
  BAND_STATUSES, COUNTED, IN_POOL, POST_STATUSES, BANDS_DEFAULT, UNVALUED_ALERT_MS, UNVALUED_REMOVE_MS, UNVALUED_REPEAT_MS, REMOVAL_ALERT_MS,
  canMoveBand, bandsStateOf, bandModeOf, removalTrigger, bandHolds,
};
```

- [ ] **Step 4: Write `src/db/bands.js`**

```js
'use strict';
const { canMoveBand, COUNTED, IN_POOL } = require('../bands/state');
const { pageSize } = require('./decisions');

// The band collections (stage 3 spec §A11): `bands` (one per band), `band_posts` (one per band
// transaction), `band_fills` (net conversions per band per tick) and `band_moves` (internal moves).
// The agent is their only writer. Kept forever.
const NO_ID = { projection: { _id: 0 } };
const bands = (db) => db.collection('bands');
const posts = (db) => db.collection('band_posts');

async function insertBands(db, docs) {
  if (docs.length) await bands(db).insertMany(docs.map((d) => ({ ...d })));
}
const getBand = (db, id) => bands(db).findOne({ id }, NO_ID);
const bandsOfMode = (db, mode, statuses) => bands(db).find({ mode, status: { $in: [...statuses] } }, NO_ID).sort({ id: 1 }).toArray();
const countedBands = (db, { modes }) => bands(db).find({ mode: { $in: [...modes] }, status: { $in: [...COUNTED] } }, NO_ID).sort({ id: 1 }).toArray();
const bandsByIds = (db, ids) => bands(db).find({ id: { $in: [...ids] } }, NO_ID).sort({ id: 1 }).toArray();

// A status change, only from one of `from`, only along a move canMoveBand allows, with `set` beside
// it. → true when it was written.
async function setBandStatus(db, id, { from, to, set = {} }) {
  for (const f of from) if (!canMoveBand(f, to)) throw new Error(`setBandStatus: band #${id} cannot move from ${f} to ${to}`);
  const r = await bands(db).updateOne({ id, status: { $in: [...from] } }, { $set: { ...set, status: to } });
  return r.modifiedCount === 1;
}
// Fields beside the status: the mark mirrored from the paper row, convertedAt.
async function updateBand(db, id, set) {
  await bands(db).updateOne({ id }, { $set: set });
}

// The bands of `mode` live at a chain time (paper detection, spec §A5.8): liveAt ≤ t < removedAt.
function bandsLiveAt(db, { mode, atSec }) {
  const at = new Date(atSec * 1000);
  return bands(db).find({ mode, liveAt: { $ne: null, $lte: at }, $or: [{ removedAt: null }, { removedAt: { $gt: at } }] }, NO_ID).sort({ id: 1 }).toArray();
}
// Live-mode bands in the pool that contain `tick` (own active liquidity; none in Part A).
function liveBandsAtTick(db, tick) {
  return bands(db).find({ mode: 'live', status: { $in: [...IN_POOL] }, tickLower: { $lte: tick }, tickUpper: { $gt: tick } }, NO_ID).sort({ id: 1 }).toArray();
}

async function insertPost(db, post) {
  await posts(db).insertOne({ ...post });
}
const getPost = (db, id) => posts(db).findOne({ id }, NO_ID);
const pendingPost = (db, mode) => posts(db).findOne({ mode, status: 'pending' }, NO_ID);
// A post's resolution, only from one of `from`. → true when it was written.
async function setPostStatus(db, id, { from = ['pending'], set }) {
  const r = await posts(db).updateOne({ id, status: { $in: [...from] } }, { $set: set });
  return r.modifiedCount === 1;
}
// Newest first; `before` is the id of the last post already shown.
function postsPage(db, { mode = null, limit = 50, before = null } = {}) {
  const filter = {};
  if (mode) filter.mode = mode;
  if (before !== null && before !== undefined) filter.id = { $lt: Number(before) };
  return posts(db).find(filter, NO_ID).sort({ id: -1 }).limit(pageSize(limit)).toArray();
}

async function insertBandFills(db, fills) {
  if (fills.length) await db.collection('band_fills').insertMany(fills.map((f) => ({ ...f })));
}
async function insertMove(db, move) {
  await db.collection('band_moves').insertOne({ ...move });
}

module.exports = {
  insertBands, getBand, bandsOfMode, countedBands, bandsByIds, setBandStatus, updateBand, bandsLiveAt, liveBandsAtTick,
  insertPost, getPost, pendingPost, setPostStatus, postsPage, insertBandFills, insertMove,
};
```

- [ ] **Step 5: Defaults, indexes, swap cursors and `markSelfCross`**

In `src/db/state.js`, require `BANDS_DEFAULT` from `../bands/state`, set `switches: { swaps: false, funding: false, learning: false, bands: true }`, and add `bands: { ...BANDS_DEFAULT },` after `strategy`. In `src/db/state.test.js`, the test that pins the whole default document gains `switches.bands: true` and `bands: { hold: null, removeDue: null, ladder: null, lastPostAt: null, removedAt: null, unvaluedSince: null, summary: null }`; in `src/agent/commands.test.js`, the `live` command results that pin the default switches gain `bands: true`.

In `src/db/index.js`, add to the `Promise.all` list:

```js
    // Stage 3 spec §A11: the band collections. tokenIds are decimal strings (Part B).
    c('bands').createIndex({ id: -1 }, { unique: true }),
    c('bands').createIndex({ mode: 1, status: 1 }),
    c('bands').createIndex({ mode: 1, liveAt: 1 }),
    c('bands').createIndex({ tokenId: 1 }, { unique: true, partialFilterExpression: { mode: 'live', tokenId: { $type: 'string' } } }),
    c('band_posts').createIndex({ id: -1 }, { unique: true }),
    c('band_posts').createIndex({ mode: 1, status: 1 }),
    c('band_fills').createIndex({ mode: 1, blockTime: -1 }),
    c('band_fills').createIndex({ bandId: 1 }),
    c('band_moves').createIndex({ id: -1 }, { unique: true }),
    c('band_moves').createIndex({ status: 1 }),
```

In `src/db/swaps.js`, add (and export):

```js
// The swaps after a position `pos` ({ blockNumber, logIndex }) up to `toBlock`, oldest first: the
// band book's fee cursor walks them (stage 3 spec §A7.4).
function swapsAfter(db, pos, toBlock) {
  return db.collection('swaps').find({
    $or: [{ blockNumber: { $gt: pos.blockNumber, $lte: toBlock } }, { blockNumber: pos.blockNumber, logIndex: { $gt: pos.logIndex } }],
  }, NO_ID).sort({ blockNumber: 1, logIndex: 1 }).toArray();
}

// The last swap at or before a position, or null: a swap's predecessor, and a landing price.
function swapAtOrBefore(db, pos) {
  return db.collection('swaps').find({
    $or: [{ blockNumber: { $lt: pos.blockNumber } }, { blockNumber: pos.blockNumber, logIndex: { $lte: pos.logIndex } }],
  }, NO_ID).sort({ blockNumber: -1, logIndex: -1 }).limit(1).next();
}
```

In `src/db/trades.js`, add (and export):

```js
// A trade whose executed path crossed own bands (stage 3 spec §A5.8): { bandIds, at }.
async function markSelfCross(db, id, selfCross) {
  await db.collection('trades').updateOne({ id }, { $set: { selfCross } });
}
```

- [ ] **Step 6: Run the tests and the suite**

Run: `node --test src/bands/state.test.js src/db/bands.test.js src/db/index.test.js src/db/state.test.js && npm test`
Expected: PASS once the default-switches assertions are updated.

- [ ] **Step 7: Commit**

```bash
git add src/bands/state.js src/bands/state.test.js src/db/bands.js src/db/bands.test.js src/db/state.js src/db/state.test.js src/db/index.js src/db/index.test.js src/db/swaps.js src/db/trades.js src/agent/commands.test.js
git commit -m "Stage 3A: band state, repositories and indexes" -m "src/bands/state.js: statuses and their moves, bandsStateOf's defaults, the band mode, the removal triggers and holds of spec §A9. src/db/bands.js: bands, band_posts, band_fills and band_moves. Paper bands on by default; the band indexes; swap cursors for the fee walk; trades.selfCross." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 10: The runtime: stub, guard, and step 9's paper valuation

**Spec:** §A1.3, §A5.2, §A6 (steps 0, 2b, 9, 11), §A7.1 to §A7.4, §A8.6, §A10.3 (`band_placed`, `band_removed`, `band_converted`, `band_post_failed`). Plan rulings 2, 5, 8, 16.

**Files:**
- Create: `src/bands/runtime.js`, `src/bands/runtime.test.js`
- Create: `src/bands/valueBook.js`, `src/bands/valueBook.test.js`
- Modify: `src/db/events.js` (`EVENT_TYPES` gains the five band events; their public views are Task 15's)

**Interfaces:**
- Consumes: Tasks 7 to 9 (`book.js`, `paper.js`, `state.js`, `db/bands.js`, `swapsAfter`, `swapAtOrBefore`); `isConverted` (Task 4); `emitStatus` (`src/agent/commands.js`); `emitEvent` (`src/db/events.js`); `patchState` (`src/db/state.js`); `nextSeq`.
- Produces (`src/bands/runtime.js`): `createLiveStub()` (exactly the shape in "Shared shapes") and `createBandRuntime({ config, db, readRpc, now, log, live })` with, in this task, `init(poolInfo, { v1Table })`, `loaded() → boolean`, `settle({ nowMs })`, `housekeeping()`, `guardFor(swapMode)`, `ownActiveLiquidity(read)`, `valueBook({ mode, read, portfolio, state, nowMs })`. Task 11 adds `step`, `removeNow`, `detectFill`, `detectSwaps`.
- Produces (`src/bands/valueBook.js`): `createBookValuer({ config, db, now, log, live }) → { setPool(poolInfo), valueBook }`. `valueBook` answers `{ ok: true, portfolio, book, hasBook, degraded, commit }` or `{ ok: false, why, since }`:
  - the paper row's own entries (posts landed, fills, fees, the fee cursor) are in `portfolio`, which the caller saves; `commit()` then writes the documents, state and events. A post already in `bands.booked` is not booked again (Plan ruling 5).
  - a row with no book, no counted band and no pending post comes back unchanged (`hasBook: false`, the same object).
- Reads `read.baseFeePerGas`, `read.seedLiquidity`, `read.stage`, `read.blockTime`, `read.blockNumber`, `read.sqrtPriceX96`, `read.tick` (Task 12 adds the new ones to `readPool`; these tests build reads by hand).
- Band posts carry `decidedBlock` (the decision's block number) and `centreTick` besides "Shared shapes" fields (Task 11 sets them); the fee cursor starts at the last swap at or before the first post's `decidedBlock`.

- [ ] **Step 1: Write the failing runtime tests**

Create `src/bands/runtime.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBandRuntime, createLiveStub } = require('./runtime');
const { insertBands } = require('../db/bands');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');
const { STATE_TABLE } = require('../engine/states');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const config = liveConfig({ BANDS_MAX_PCT: '40' });
const make = (o = {}) => createBandRuntime({ config, db, readRpc: null, now: () => 0, log: quietLog(), ...o });
const band = (id, o = {}) => ({ id, mode: 'paper', status: 'live', tickLower: 104400, tickUpper: 104600, liquidity: '1', ...o });

test('the live stub answers as spec §A1.3 says, and Part A never sends', async () => {
  const live = createLiveStub();
  assert.equal(live.allowed, false);
  assert.deepEqual(await live.init({}), { ok: true });
  assert.deepEqual(await live.settle({ nowMs: 0 }), { moved: false });
  assert.equal(await live.valueBook({ read: {} }), null);
  await assert.rejects(live.submit({}), /live bands are not built/);
  assert.equal(await live.housekeeping(), undefined);
  assert.equal(live.removalPossible(), false);
});

test('the guard is unknown until init has loaded the band state, then reads the collections on every call', async () => {
  const rt = make();
  assert.deepEqual(await rt.guardFor('paper'), { known: false, why: 'the band runtime has not loaded its state yet', bands: [] });
  await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
  assert.deepEqual(await rt.guardFor('paper'), { known: true, why: null, bands: [] });
  await insertBands(db, [band(1, { status: 'pending_mint' }), band(2, { status: 'pending_burn' }), band(3, { status: 'removed' }), band(4, { mode: 'live' })]);
  const g = await rt.guardFor('paper');
  assert.deepEqual(g.bands.map((b) => [b.id, b.mode, b.status]), [[1, 'paper', 'pending_mint'], [2, 'paper', 'pending_burn'], [4, 'live', 'live']], 'the row\'s counted bands and every live-mode band (§A5.2)');
});

test('an unknown counted band or an unreadable collection makes the guard unknown (fail closed)', async () => {
  const rt = make();
  await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
  await insertBands(db, [band(9, { status: 'unknown' })]);
  const g = await rt.guardFor('paper');
  assert.equal(g.known, false);
  assert.equal(g.why, 'own band #9 is unknown');
  const broken = new Proxy(db, { get(t, prop) {
    if (prop === 'collection') return (name) => { if (name === 'bands') throw new Error('database down'); return t.collection(name); };
    const v = Reflect.get(t, prop, t);
    return typeof v === 'function' ? v.bind(t) : v;
  } });
  const rt2 = createBandRuntime({ config, db: broken, readRpc: null, now: () => 0, log: quietLog() });
  await assert.rejects(rt2.init(poolInfoFixture(), { v1Table: STATE_TABLE }), /database down/);
  assert.equal((await rt2.guardFor('paper')).known, false, 'a failed load leaves the guard unknown');
});

test('settle and housekeeping are Part B\'s and move nothing in Part A; own active liquidity is 0 without live bands', async () => {
  const rt = make();
  await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
  assert.deepEqual(await rt.settle({ nowMs: 0 }), { moved: false });
  assert.equal(await rt.housekeeping(), undefined);
  await insertBands(db, [band(1, { tickLower: 104800, tickUpper: 105200, liquidity: '7' })]);
  assert.equal(await rt.ownActiveLiquidity({ tick: 105004 }), 0n, 'paper bands are not in the pool');
});
```

- [ ] **Step 2: Write the failing valuation tests**

Create `src/bands/valueBook.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBookValuer } = require('./valueBook');
const { createLiveStub } = require('./runtime');
const repo = require('../db/bands');
const { insertSwaps } = require('../db/swaps');
const { getState, patchState } = require('../db/state');
const { savePortfolio } = require('../db/portfolio');
const { sqrtAtTick } = require('../market/v4math');
const { newPortfolio, bandsOf } = require('../exec/portfolio');
const { feeShare } = require('./book');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { poolInfoFixture } = require('../../test/helpers/poolFixture');

const E18 = 10n ** 18n;
const GWEI = 10n ** 9n;
const SEED = 205600513195795932137885n;
const T = 1_800_000_000; // chain seconds
const NOW = T * 1000;
const config = liveConfig({ BANDS_MAX_PCT: '40' });

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); await getState(db, config); });
test.after(async () => { await mongo.stop(); });
const pool = poolInfoFixture();
const s = (tick) => sqrtAtTick(tick);
const read = (o = {}) => ({ blockNumber: 105, blockTime: T + 5, tick: 105004, sqrtPriceX96: s(105004), seedLiquidity: SEED, lpFee: 0, stage: 0, baseFeePerGas: GWEI, ...o });
const BID = { id: 74, mode: 'paper', ladderId: 12, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000', status: 'pending_mint', liveAt: null, removedAt: null, convertedAt: null };
const swap = (blockNumber, logIndex, o = {}) => ({
  txHash: `0x${String(blockNumber * 1000 + logIndex).padStart(64, '0')}`, logIndex, blockNumber, blockTime: T + (blockNumber - 100), trader: '0xabc', side: 'sell',
  quoteRaw: '1', tokenRaw: (1000000n * E18).toString(), quote: 1, token: 1, sqrtPriceX96: s(105004).toString(), liquidity: SEED.toString(), tick: 105004, lpFeePips: 0, ours: false, ...o,
});
const row = (o = {}) => ({
  ...newPortfolio({ startQuoteRaw: 100n * E18, startTokenRaw: 0n, day: '2026-12-03', avgCost: 0.00003 }),
  bands: { ...bandsOf({}), quoteRaw: (20n * E18).toString(), feeCursor: { blockNumber: 100, logIndex: 0 } }, ...o,
});
const post = (o = {}) => ({
  id: 5, mode: 'paper', purpose: 'place', ladderId: 12, bandsIn: [74], bandsOut: [], reason: 'no_bands', decidedAt: new Date(NOW), decidedSec: T, decidedBlock: 100,
  decidedSqrtPriceX96: s(105004).toString(), landsAt: T + 3, status: 'pending', centreTick: 105000, prevLadder: null, gasWei: null, revert: null, ...o,
});
const valuer = () => {
  const v = createBookValuer({ config, db, now: () => NOW, log: quietLog(), live: createLiveStub() });
  v.setPool(pool);
  return v;
};
// One step 9: value, save the row, commit.
async function value(o = {}) {
  const state = await getState(db, config);
  const out = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: o.portfolio || row(), state, nowMs: NOW, ...o });
  if (out.ok) {
    await savePortfolio(db, 'paper', out.portfolio);
    await out.commit();
  }
  return out;
}
const events = async (type) => (await db.collection('events').find({ type }).toArray()).map((e) => e.data);

test('a row with no book, no band and no post comes back unchanged and writes nothing', async () => {
  const p = newPortfolio({ startQuoteRaw: 100n * E18, day: '2026-12-03' });
  const out = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: p, state: await getState(db, config), nowMs: NOW });
  assert.equal(out.ok, true);
  assert.equal(out.hasBook, false);
  assert.equal(out.portfolio, p);
  assert.equal(await db.collection('band_fills').countDocuments(), 0);
});

test('a post due lands at the last recorded price: the band goes live, idle pays it, gas is charged, band_placed follows', async () => {
  await patchState(db, { 'bands.ladder': { id: 12, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW), landedAt: null, returnPending: false } });
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  await insertSwaps(db, [swap(100, 0), swap(102, 0)]);
  const out = await value();
  assert.equal(out.hasBook, true);
  const b = bandsOf(out.portfolio);
  assert.equal(b.quoteRaw, (20n * E18 - 6666600000000000000n).toString());
  assert.ok(b.marks['74']);
  assert.deepEqual(b.booked, [{ id: 5, status: 'landed', revert: null }]);
  assert.deepEqual(b.feeCursor, { blockNumber: 102, logIndex: 0 });
  const landed = await repo.getPost(db, 5);
  assert.deepEqual([landed.status, landed.gasWei], ['landed', (260000n * GWEI).toString()]);
  const live = await repo.getBand(db, 74);
  assert.equal(live.status, 'live');
  assert.equal(live.liveAt.getTime(), (T + 3) * 1000);
  assert.equal((await getState(db, config)).bands.ladder.landedAt.getTime(), (T + 3) * 1000);
  assert.deepEqual((await events('band_placed')).map((e) => [e.postId, e.purpose, e.bands.map((x) => x.id)]), [[5, 'place', [74]]]);
  assert.deepEqual(out.book.idle, { quoteRaw: 20n * E18 - 6666600000000000000n, tokenRaw: 0n });
});

test('a mint the price reached before landing reverts: the band fails, the ladder is restored, band_post_failed follows', async () => {
  const prev = { id: 11, mode: 'paper', centreTick: 104000, decidedAt: new Date(0), landedAt: new Date(0), returnPending: false };
  await patchState(db, { 'bands.ladder': { id: 12, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW), landedAt: null, returnPending: false } });
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post({ prevLadder: prev }));
  await insertSwaps(db, [swap(102, 0, { sqrtPriceX96: s(105700).toString() })]);
  const out = await value();
  assert.deepEqual(bandsOf(out.portfolio).booked, [{ id: 5, status: 'reverted', revert: 'MaximumAmountExceeded' }]);
  assert.equal(bandsOf(out.portfolio).quoteRaw, (20n * E18).toString());
  assert.equal((await repo.getBand(db, 74)).status, 'failed');
  assert.equal((await repo.getPost(db, 5)).revert, 'MaximumAmountExceeded');
  assert.equal((await getState(db, config)).bands.ladder.id, 11);
  assert.deepEqual(await events('band_post_failed'), [{ mode: 'paper', postId: 5, purpose: 'place', reason: 'reverted', revert: 'MaximumAmountExceeded', retrying: false }]);
});

test('a live band\'s conversion is one band fill at the read\'s price, and band_converted follows the first full conversion', async () => {
  await repo.insertBands(db, [{ ...BID, status: 'live', liveAt: new Date(NOW) }]);
  const minted = { ...row(), bands: { ...row().bands, marks: { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' } } } };
  const out = await value({ portfolio: minted, read: read({ tick: 105850, sqrtPriceX96: s(105850) }) });
  const fills = await db.collection('band_fills').find().toArray();
  assert.equal(fills.length, 1);
  assert.deepEqual([fills[0].bandId, fills[0].side, fills[0].quoteRaw, fills[0].source], [74, 'buy', '6666599999999999999', 'paper']);
  assert.equal(out.portfolio.today.bandFills, 1);
  assert.ok((await repo.getBand(db, 74)).convertedAt);
  assert.equal((await events('band_converted')).length, 1);
  await value({ portfolio: out.portfolio, read: read({ tick: 105850, sqrtPriceX96: s(105850) }) });
  assert.equal((await events('band_converted')).length, 1, 'only the first time');
});

test('LP fees accrue per recorded swap from LpActive on, never before, never from ours swaps (spec §A7.4)', async () => {
  await repo.insertBands(db, [{ ...BID, status: 'live', liveAt: new Date((T - 100) * 1000) }]);
  const mark = { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' } };
  const start = { ...row(), bands: { ...row().bands, marks: mark } };
  await insertSwaps(db, [
    swap(100, 0, { sqrtPriceX96: s(105500).toString() }),
    swap(101, 0, { sqrtPriceX96: s(105700).toString(), lpFeePips: 3000 }),
    swap(102, 0, { sqrtPriceX96: s(105500).toString(), side: 'buy', quoteRaw: (10n * E18).toString(), lpFeePips: 3000, ours: true }),
    swap(103, 0, { sqrtPriceX96: s(105700).toString(), lpFeePips: 0 }),
  ]);
  const out = await value({ portfolio: start, read: read({ tick: 105700, sqrtPriceX96: s(105700) }) });
  const expected = feeShare({ band: BID, swap: { side: 'sell', tokenRaw: (1000000n * E18).toString(), sqrtPriceX96: s(105700).toString(), liquidity: SEED.toString(), lpFeePips: 3000 }, prev: { sqrtPriceX96: s(105500).toString() }, seedLiquidity: SEED, poolInfo: pool });
  const b = bandsOf(out.portfolio);
  assert.equal(b.marks['74'].feesTokenRaw, expected.feeRaw.toString());
  assert.equal(b.marks['74'].feesQuoteRaw, '0', 'the ours buy earns nothing');
  assert.equal(b.displacedSeedTokenRaw, expected.displacedSeedRaw.toString());
  assert.deepEqual(b.feeCursor, { blockNumber: 103, logIndex: 0 });
  assert.equal(out.book.uncollected.tokenRaw, expected.feeRaw);
});

test('a post already booked before a crash is not booked twice: its documents are written again', async () => {
  await repo.insertBands(db, [BID]);
  await repo.insertPost(db, post());
  const first = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: row(), state: await getState(db, config), nowMs: NOW });
  // the row was saved, then the process stopped before commit()
  const again = await valuer().valueBook({ mode: 'paper', read: read(), portfolio: first.portfolio, state: await getState(db, config), nowMs: NOW });
  assert.equal(bandsOf(again.portfolio).quoteRaw, bandsOf(first.portfolio).quoteRaw);
  assert.equal(bandsOf(again.portfolio).gasWei, bandsOf(first.portfolio).gasWei);
  await again.commit();
  assert.equal((await repo.getBand(db, 74)).status, 'live');
  assert.equal((await repo.getPost(db, 5)).status, 'landed');
});

test('a book that cannot be valued (spec §A8.6, Plan ruling 2): no valuation at first, the alert at 60 s, then principal counted and unreadable fees at 0', async () => {
  await repo.insertBands(db, [{ ...BID, status: 'unknown', liveAt: new Date(NOW) }]);
  const marked = { ...row(), bands: { ...row().bands, marks: { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: E18.toString(), feesTokenRaw: '0' } } } };
  const v = valuer();
  const first = await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW });
  assert.deepEqual([first.ok, first.why], [false, 'own band #74 unknown']);
  assert.equal((await getState(db, config)).bands.unvaluedSince.getTime(), NOW);
  assert.equal((await events('status')).length, 0, 'no alert before 60 s');
  await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW + 60_000 });
  assert.deepEqual((await events('status')).map((e) => e.reason), ['band_book_unvalued']);
  await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW + 120_000 });
  assert.equal((await events('status')).length, 1, 'the alert repeats only every 10 min');
  const late = await v.valueBook({ mode: 'paper', read: read(), portfolio: marked, state: await getState(db, config), nowMs: NOW + 600_000 });
  assert.deepEqual([late.ok, late.degraded], [true, true]);
  assert.deepEqual(late.book.positions, { quoteRaw: 6666599999999999999n, tokenRaw: 0n }, 'principal from the band\'s liquidity and the price');
  assert.deepEqual(late.book.uncollected, { quoteRaw: 0n, tokenRaw: 0n }, 'its fees cannot be read: 0');
});

test('once the book values normally again, unvaluedSince clears', async () => {
  await patchState(db, { 'bands.unvaluedSince': new Date(NOW - 1000) });
  await repo.insertBands(db, [{ ...BID, status: 'live', liveAt: new Date(NOW) }]);
  const marked = { ...row(), bands: { ...row().bands, marks: { 74: { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' } } } };
  const out = await value({ portfolio: marked });
  assert.equal(out.degraded, false);
  assert.equal((await getState(db, config)).bands.unvaluedSince, null);
});
```

- [ ] **Step 3: Run them to see them fail**

Run: `node --test src/bands/runtime.test.js src/bands/valueBook.test.js`
Expected: FAIL (`Cannot find module './runtime'`).

- [ ] **Step 4: Add the band events to `src/db/events.js`**

```js
// Stage 3 (spec §A10.3): the band events; their public views are serialize.js's bandEventView.
const EVENT_TYPES = ['tick', 'decision', 'trade', 'intel', 'anomaly', 'funding', 'status', 'learning',
  'band_placed', 'band_removed', 'band_converted', 'band_post_failed', 'band_self_cross'];
```

Until Task 15 gives them views, `eventView` sends `{}` for them (its default branch), which leaks nothing.

- [ ] **Step 5: Write `src/bands/valueBook.js`**

```js
'use strict';
const { patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { nextSeq } = require('../db/counters');
const { swapsAfter, swapAtOrBefore } = require('../db/swaps');
const repo = require('../db/bands');
const { emitStatus } = require('../agent/commands');
const { bandsOf } = require('../exec/portfolio');
const { EMPTY_BOOK, markBand, accrueFee, bookValue, bookedOf } = require('./book');
const { landPaperPost, landingPrice, swapFees } = require('./paper');
const { isConverted } = require('./ladder');
const { bandsStateOf, COUNTED, IN_POOL, UNVALUED_ALERT_MS, UNVALUED_REMOVE_MS, UNVALUED_REPEAT_MS } = require('./state');

// Step 9's band book (stage 3 spec §A6 step 9, §A7, §A8.6): the recorded swaps since the fee cursor
// and the post due, in time order (fees to the bands live at each swap; the post landing at the last
// recorded price), then each band's conversion to the read's price as one fill, then the book's value.
// The row's entries are made in memory on the paper row, which the caller saves; commit() then writes
// the documents, the state and the events (Plan ruling 5).

const END_OF_BLOCK = Number.MAX_SAFE_INTEGER;
const posOf = (s) => ({ blockNumber: s.blockNumber, logIndex: s.logIndex });
const secOf = (d) => (d ? Math.floor(new Date(d).getTime() / 1000) : null);
const brief = (b, status = b.status) => ({ id: b.id, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper, status });
const emptyBook = (b) => BigInt(b.quoteRaw) === 0n && BigInt(b.tokenRaw) === 0n && Object.keys(b.marks).length === 0;

function createBookValuer({ config, db, now, log, live }) {
  let poolInfo = null;
  let lastAlertMs = null;
  const setPool = (info) => { poolInfo = info; };

  // Spec §A8.6: an error log and a status event (band_book_unvalued) after 60 s, then every 10 min.
  async function alertUnvalued({ why, sinceMs, nowMs }) {
    if (nowMs - sinceMs < UNVALUED_ALERT_MS) return;
    if (lastAlertMs !== null && nowMs - lastAlertMs < UNVALUED_REPEAT_MS) return;
    lastAlertMs = nowMs;
    log.error(`the band book cannot be valued since ${new Date(sinceMs).toISOString()}: ${why}`);
    await emitStatus(db, config, { reason: 'band_book_unvalued' });
  }

  async function cursorAt(blockNumber) {
    const s = await swapAtOrBefore(db, { blockNumber, logIndex: END_OF_BLOCK });
    return s ? posOf(s) : { blockNumber, logIndex: END_OF_BLOCK };
  }

  async function valueBook({ mode, read, portfolio, state, nowMs }) {
    const none = { ok: true, portfolio, book: EMPTY_BOOK, hasBook: false, degraded: false, commit: async () => {} };
    if (mode !== 'paper') {
      await live.valueBook({ read }); // Part B values the live book; the stub has none
      return none;
    }
    const bs = bandsStateOf(state);
    let counted = null;
    let why = null;
    try {
      counted = await repo.bandsOfMode(db, 'paper', COUNTED);
    } catch (err) {
      why = `own bands could not be read: ${err.message}`;
    }
    const unknown = (counted || []).filter((b) => b.status === 'unknown');
    if (!why && unknown.length) why = `own band #${unknown.map((b) => b.id).join(', #')} unknown`;
    const pending = counted ? await repo.pendingPost(db, 'paper') : null;
    const b0 = bandsOf(portfolio);
    if (!why && !counted.length && !pending && emptyBook(b0)) {
      if (bs.unvaluedSince) await patchState(db, { 'bands.unvaluedSince': null });
      return none;
    }
    let degraded = false;
    if (why) {
      const sinceMs = bs.unvaluedSince ? new Date(bs.unvaluedSince).getTime() : nowMs;
      if (!bs.unvaluedSince) await patchState(db, { 'bands.unvaluedSince': new Date(nowMs) });
      await alertUnvalued({ why, sinceMs, nowMs });
      if (nowMs - sinceMs < UNVALUED_REMOVE_MS) return { ok: false, why, since: new Date(sinceMs) };
      degraded = true; // Plan ruling 2: from here on, what cannot be read counts at 0
    }

    let p = portfolio;
    const cursor = b0.feeCursor || (await cursorAt(pending && Number.isInteger(pending.decidedBlock) ? pending.decidedBlock : read.blockNumber));
    const swaps = await swapsAfter(db, cursor, read.blockNumber);
    let prev = await swapAtOrBefore(db, cursor);
    const oursMoved = swaps.some((x) => x.ours);
    const meta = () => ({ blockNumber: read.blockNumber, blockTime: read.blockTime, oursMoved, lpStage: Number.isInteger(read.stage) ? read.stage : null });
    const byId = new Map((counted || []).map((b) => [b.id, b]));
    const inPool = new Map((counted || []).filter((b) => IN_POOL.includes(b.status)).map((b) => [b.id, { ...b, liveSec: secOf(b.liveAt) }]));
    let due = pending && pending.landsAt <= read.blockTime ? pending : null;
    if (due && typeof read.baseFeePerGas !== 'bigint') {
      log.warn(`band post #${due.id} is due, but the read has no base fee: it lands on a later tick (Plan ruling 8)`);
      due = null;
    }

    // Swaps and the landing in time order; a swap at the landing second comes first.
    const steps = swaps.map((x) => ({ t: x.blockTime, swap: x }));
    if (due) steps.push({ t: due.landsAt, post: due });
    steps.sort((a, b) => a.t - b.t || (a.swap ? 0 : 1) - (b.swap ? 0 : 1));
    const fills = [];
    let landed = null;
    for (const st of steps) {
      if (st.swap) {
        const liveNow = [...inPool.values()].filter((b) => b.liveSec !== null && b.liveSec <= st.swap.blockTime);
        for (const f of swapFees({ swap: st.swap, prev, bands: liveNow, seedLiquidity: read.seedLiquidity, poolInfo })) p = accrueFee(p, f);
        prev = st.swap;
        continue;
      }
      const post = st.post;
      const minting = post.bandsIn.map((id) => byId.get(id)).filter(Boolean);
      const burning = post.bandsOut.map((id) => inPool.get(id)).filter(Boolean);
      const landing = landingPrice({ lastSwap: prev, post, read });
      const booked = bookedOf(p, post.id);
      let outcome;
      if (booked) {
        outcome = { status: booked.status, revert: booked.revert, gasWei: null };
      } else {
        outcome = landPaperPost(p, { post, minting, burning, landing, baseFeePerGas: read.baseFeePerGas, poolInfo, meta: meta() });
        p = outcome.portfolio;
        fills.push(...outcome.fills);
      }
      if (outcome.status === 'landed') {
        for (const band of burning) inPool.delete(band.id);
        for (const band of minting) inPool.set(band.id, { ...band, status: 'live', liveSec: post.landsAt });
      }
      landed = { post, outcome, minting, burning };
    }

    // Each band's conversion to the read's price (spec §A7.3).
    for (const band of inPool.values()) {
      const r = markBand(p, { band, sqrtPriceX96: read.sqrtPriceX96, poolInfo, meta: meta() });
      p = r.portfolio;
      if (r.fill) fills.push(r.fill);
    }
    const converted = [...inPool.values()].filter((b) => !b.convertedAt && isConverted(b, read.sqrtPriceX96));
    p = { ...p, bands: { ...bandsOf(p), feeCursor: swaps.length ? posOf(swaps[swaps.length - 1]) : cursor } };

    // The value: positions from liquidity at the price (an unknown band's too), fees from the marks
    // (0 for an unknown band's, which cannot be read), and idle (spec §A8.1, Plan ruling 2).
    const valued = [...inPool.values(), ...unknown];
    const book = bookValue({ bands: valued, portfolio: p, sqrtPriceX96: read.sqrtPriceX96, poolInfo, zeroFees: new Set(unknown.map((b) => b.id)) });

    const commit = async () => {
      if (landed) await commitLanding(landed, bs, nowMs);
      if (fills.length) {
        const docs = [];
        for (const f of fills) docs.push({ id: await nextSeq(db, 'band_fill'), at: new Date(nowMs), ...f });
        await repo.insertBandFills(db, docs);
      }
      const marks = bandsOf(p).marks;
      for (const band of inPool.values()) {
        const m = marks[String(band.id)];
        if (m) await repo.updateBand(db, band.id, { last: { sqrtPriceX96: m.sqrtPriceX96, quoteRaw: m.quoteRaw, tokenRaw: m.tokenRaw }, feesQuoteRaw: m.feesQuoteRaw, feesTokenRaw: m.feesTokenRaw });
      }
      for (const band of converted) {
        await repo.updateBand(db, band.id, { convertedAt: new Date(nowMs) });
        await emitEvent(db, 'band_converted', { mode: 'paper', band: brief(band, 'live') });
      }
      if (!degraded && bs.unvaluedSince) await patchState(db, { 'bands.unvaluedSince': null });
    };
    return { ok: true, portfolio: p, book, hasBook: true, degraded, commit };
  }

  // A landed or reverted post's documents, state and events.
  async function commitLanding({ post, outcome, minting, burning }, bs, nowMs) {
    const at = new Date(post.landsAt * 1000);
    const set = { status: outcome.status, revert: outcome.revert, resolvedAt: new Date(nowMs) };
    if (outcome.gasWei !== null) set.gasWei = outcome.gasWei.toString();
    await repo.setPostStatus(db, post.id, { set });
    if (outcome.status === 'landed') {
      for (const band of minting) await repo.setBandStatus(db, band.id, { from: ['pending_mint'], to: 'live', set: { liveAt: at } });
      for (const band of burning) await repo.setBandStatus(db, band.id, { from: ['pending_burn'], to: 'removed', set: { removedAt: at, reason: post.reason } });
      if (post.purpose === 'remove') {
        await patchState(db, { 'bands.removedAt': at, 'bands.ladder': null });
      } else {
        const ladder = bs.ladder && bs.ladder.id === post.ladderId ? bs.ladder : { id: post.ladderId, mode: 'paper', centreTick: post.centreTick, decidedAt: post.decidedAt };
        await patchState(db, { 'bands.ladder': { ...ladder, landedAt: at, returnPending: post.purpose === 'recentre' } });
        await emitEvent(db, 'band_placed', { mode: 'paper', postId: post.id, purpose: post.purpose, ladderId: post.ladderId, bands: minting.map((b) => brief(b, 'live')) });
      }
      if (burning.length) await emitEvent(db, 'band_removed', { mode: 'paper', postId: post.id, reason: post.reason, bands: burning.map((b) => brief(b, 'removed')) });
      return;
    }
    for (const band of minting) await repo.setBandStatus(db, band.id, { from: ['pending_mint'], to: 'failed', set: { reason: outcome.revert } });
    for (const band of burning) await repo.setBandStatus(db, band.id, { from: ['pending_burn'], to: 'live', set: { burnPostId: null } });
    if (post.purpose !== 'remove') await patchState(db, { 'bands.ladder': post.prevLadder ?? null });
    await emitEvent(db, 'band_post_failed', { mode: 'paper', postId: post.id, purpose: post.purpose, reason: 'reverted', revert: outcome.revert, retrying: false });
    log.warn(`band post #${post.id} (${post.purpose}) reverted: ${outcome.revert}`);
  }

  return { setPool, valueBook };
}

module.exports = { createBookValuer };
```

- [ ] **Step 6: Write `src/bands/runtime.js`**

```js
'use strict';
const repo = require('../db/bands');
const { createBookValuer } = require('./valueBook');

// The band runtime (stage 3 spec §A1.3, §A6): what the tick calls. It reads no key and builds no
// send context. Part B's live work goes through `live`; Part A's is createLiveStub().

function createLiveStub() {
  return {
    allowed: false,
    init: async () => ({ ok: true }),
    settle: async () => ({ moved: false }), // Part B: book band posts whose sends rows settled
    valueBook: async () => null, // Part B: live holdings, fees and idle balances
    submit: async () => { throw new Error('live bands are not built'); },
    housekeeping: async () => {}, // Part B: the band wallet's Elysium gas
    removalPossible: () => false,
  };
}

const pick = (b) => ({ id: b.id, mode: b.mode, status: b.status, tickLower: b.tickLower, tickUpper: b.tickUpper });

function createBandRuntime({ config, db, readRpc, now, log, live = createLiveStub() }) {
  let poolInfo = null;
  let v1Table = null;
  let loaded = false;
  const valuer = createBookValuer({ config, db, now, log, live });

  // Step 0 (spec §A6): the band state can be read, then Part B's checks. The guard stays unknown
  // until this has run (spec §A5.2).
  async function init(info, { v1Table: table }) {
    if (!info) throw new Error('bands.init needs the pool');
    await repo.countedBands(db, { modes: ['paper', 'live'] });
    await live.init(info);
    poolInfo = info;
    v1Table = table;
    valuer.setPool(info);
    loaded = true;
  }

  // The guard for a swap in `swapMode` (spec §A5.2): every counted band of that row and every
  // live-mode band, read on every call (never cached across step 12a). Unknown when the runtime has
  // not loaded, the collection cannot be read, or a counted band is unknown.
  async function guardFor(swapMode) {
    if (!loaded) return { known: false, why: 'the band runtime has not loaded its state yet', bands: [] };
    let rows;
    try {
      rows = await repo.countedBands(db, { modes: [...new Set([swapMode, 'live'])] });
    } catch (err) {
      return { known: false, why: `own bands could not be read: ${err.message}`, bands: [] };
    }
    const unknown = rows.find((b) => b.status === 'unknown');
    if (unknown) return { known: false, why: `own band #${unknown.id} is unknown`, bands: rows.map(pick) };
    return { known: true, why: null, bands: rows.map(pick) };
  }

  // Live bands that contain the tick (spec §A6 step 10): left out of liquidity_change. Paper bands are
  // not in the pool, so this is 0 in Part A.
  async function ownActiveLiquidity(read) {
    let sum = 0n;
    for (const b of await repo.liveBandsAtTick(db, read.tick)) sum += BigInt(b.liquidity);
    return sum;
  }

  return {
    init,
    loaded: () => loaded,
    settle: ({ nowMs }) => live.settle({ nowMs }),
    housekeeping: () => live.housekeeping(),
    guardFor,
    ownActiveLiquidity,
    valueBook: (args) => valuer.valueBook(args),
    poolInfo: () => poolInfo,
    v1Table: () => v1Table,
  };
}

module.exports = { createBandRuntime, createLiveStub };
```

- [ ] **Step 7: Run the tests and the suite**

Run: `node --test src/bands/runtime.test.js src/bands/valueBook.test.js && npm test`
Expected: PASS.

- [ ] **Step 8: Commit**

```bash
git add src/bands/runtime.js src/bands/runtime.test.js src/bands/valueBook.js src/bands/valueBook.test.js src/db/events.js
git commit -m "Stage 3A: the band runtime, its guard, and step 9's paper book" -m "createBandRuntime with Part B's live adapter stubbed; the guard reads the counted bands on every call and fails closed until loaded, on a read failure or on an unknown band; valueBook walks the recorded swaps and the post due in time order (fees from LpActive swaps, landings at the last recorded price with reverts and gas), books each band's conversion as one fill, values the book, and applies the 600 s unvalued rule with principal always from liquidity." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 11: The band step, removals, moves, closing the paper book, detection

**Spec:** §A2 (closing the paper book), §A4.1 (budget, moves, returns), §A4.2, §A4.3, §A5.8 (detection and its consequences), §A6 step 12a, §A9 (removals, holds, the blocked-removal alert), §A10.4 (`removal` results). Plan rulings 10, 11, 12, 13, 17, 23, 26, 28.

**Files:**
- Create: `src/bands/step.js`, `src/bands/step.test.js`
- Modify: `src/bands/runtime.js` (wire `step`, `removeNow`, `detectFill`, `detectSwaps`)
- Test: `src/bands/runtime.test.js` (detection)

**Interfaces:**
- Consumes: Tasks 3 to 10; `quoteExactInAt` (`src/market/pool.js`); `hasPendingTrade`, `hasUnbookedTrade`, `markSelfCross` (`src/db/trades.js`); `createSendsRepo` (`src/db/sends.js`); `getPortfolio`, `savePortfolio`; `runtimeLimitsOf`; `tickAtSqrt`.
- Consumes from the market step (Task 12) through `m`: `m.read`, `m.val` (`capitalQuote`, `tokenValueShare`, `rho`, `bandBookQuote`), `m.portfolio` (the paper row as step 9 saved it), `m.effective`, `m.tradingLiquidationQuoteRaw` (bigint: the sale of the trading part's tokens at the read's block).
- Produces (`src/bands/step.js`): `createBandStep({ config, db, readRpc, now, log }) → { setPool(poolInfo, v1Table), step, removeNow, closePaperBook }`:
  - `step({ state, swapMode, m, nowMs, blocked, lockOrStop }) → { moved: boolean, action, reason, postId? }`; `moved` is true when capital moved between the trading part and the book (then the tick makes no swap).
  - `removeNow({ reason, nowMs }) → 'posted' | 'due' | 'nothing_to_remove'`
  - `closePaperBook({ read, nowMs, reason }) → boolean`
- Produces (`src/bands/runtime.js`): `step`, `removeNow`, `detectFill({ mode, trade, nowMs }) → { crossed }`, `detectSwaps({ swaps, tradingKey, nowMs }) → [{ txHash, logIndex, bandIds, acted }]`.

Read Plan rulings 28 (returns after a re-centre), 29 (a blocked removal) and 30 (the I1 hold) before starting: this task implements them.

- [ ] **Step 1: Write the failing tests**

Create `src/bands/step.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createBandStep } = require('./step');
const repo = require('../db/bands');
const { insertSwaps } = require('../db/swaps');
const { insertTrade } = require('../db/trades');
const { getState, patchState } = require('../db/state');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { sqrtAtTick } = require('../market/v4math');
const { newPortfolio, bandsOf, tradingOf } = require('../exec/portfolio');
const { STATE_TABLE } = require('../engine/states');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');
const { poolInfoFixture, routerRpc } = require('../../test/helpers/poolFixture');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const E18 = 10n ** 18n;
const SEED = 205600513195795932137885n;
const T = 1_800_000_000;
const NOW = T * 1000;
const config = liveConfig({ BANDS_MAX_PCT: '40' });
const pool = poolInfoFixture();
const s = (tick) => sqrtAtTick(tick);
// The fake router sells tokens at 32,768 a HYPE: rho is 2^-15, exact.
const RATE = 32768n;
const { rpc } = routerRpc({ quote: (side, amountIn) => (side === 'sell' ? amountIn / RATE : amountIn * RATE) });
const RHO = 1 / 32768;
const read = (o = {}) => ({ blockNumber: 100, blockTime: T, tick: 105004, sqrtPriceX96: s(105004), seedLiquidity: SEED, lpFee: 0, stage: 0, seedTickLower: -887200, seedTickUpper: 169800, liquiditySealed: false, liquidityPolicy: '0x0000000000000000000000000000000000000000', ...o });
const calm = { state: 'calm', source: 'rules', reasons: [], suggest: { threshold_mult: 1, size_mult: 1, allow_buys: true, allow_sells: true, pause_minutes: 0 }, intelId: null };
// A paper row of 60 HYPE and 1,310,720 tokens (40 HYPE at rho): capital 100, token share 0.4.
const paperRow = () => ({ ...newPortfolio({ startQuoteRaw: 60n * E18, startTokenRaw: 1310720n * E18, day: '2026-12-03', avgCost: RHO }), dayStartCapitalQuote: 100, peakCapitalQuote: 100 });
const m = (o = {}) => ({
  read: read(), effective: calm, portfolio: paperRow(), tradingLiquidationQuoteRaw: 40n * E18,
  val: { capitalQuote: 100, tokenValueShare: 0.4, rho: RHO, bandBookQuote: 0, tradingCapitalQuote: 100 }, ...o,
});
const stepper = () => {
  const st = createBandStep({ config, db, readRpc: rpc, now: () => NOW, log: quietLog() });
  st.setPool(pool, STATE_TABLE);
  return st;
};
const lockOrStop = async () => {};
const run = async (o = {}) => stepper().step({ state: await getState(db, config), swapMode: 'paper', m: m(), nowMs: NOW, blocked: false, lockOrStop, ...o });
const live = (id, o = {}) => ({ id, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000', status: 'live', liveAt: new Date(NOW - 1000), removedAt: null, ...o });
const events = async (type) => (await db.collection('events').find({ type }).toArray()).map((e) => e.data);

test('place: 40% of capital moves in, six bands are decided pending_mint in one post, and the trading baselines shift by the move', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  const out = await run();
  assert.deepEqual([out.moved, out.action, out.reason], [true, 'place', 'no_bands']);
  const p = await getPortfolio(db, 'paper');
  const b = bandsOf(p);
  assert.equal(b.movedInQuoteRaw, (24n * E18).toString(), 'bids: 40 × 0.6');
  assert.equal(b.movedInTokenRaw, (16n * 32768n * E18).toString(), 'asks: 40 × 0.4 at rho');
  assert.equal(p.quoteRaw, (36n * E18).toString());
  // The measure fell by the quote moved and by the trading tokens' liquidation change: 24 + (40 − 24).
  assert.deepEqual(tradingOf(p), { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 60 });
  const pending = await repo.pendingPost(db, 'paper');
  assert.deepEqual([pending.purpose, pending.bandsIn.length, pending.landsAt, pending.decidedBlock, pending.centreTick], ['place', 6, T + 3, 100, 105000]);
  const bands = await repo.bandsOfMode(db, 'paper', ['pending_mint']);
  assert.equal(bands.length, 6);
  const st = await getState(db, config);
  assert.equal(st.bands.ladder.centreTick, 105000);
  assert.equal(st.bands.lastPostAt.getTime(), NOW);
  assert.equal(await db.collection('band_moves').countDocuments(), 2);
  assert.deepEqual(st.bands.summary.count, 0, 'the summary is written before this tick\'s post');
  const again = await run({ m: m({ portfolio: await getPortfolio(db, 'paper') }) });
  assert.deepEqual([again.moved, again.action, again.reason], [false, 'none', 'in_flight']);
});

test('a hold keeps the bands and moves nothing: a live trade pending (review I1)', async () => {
  await getState(db, config);
  await savePortfolio(db, 'paper', paperRow());
  await insertTrade(db, { mode: 'live', status: 'pending', side: 'buy', decisionId: 1 });
  const out = await run();
  assert.deepEqual([out.moved, out.action, out.reason], [false, 'none', 'hold:trade_pending']);
  assert.equal(await repo.pendingPost(db, 'paper'), null);
});

test('a removal posts at once, even with no read, burning every live band', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1), live(2, { side: 'ask', holds: 'currency1', tickLower: 104400, tickUpper: 104600 })]);
  await patchState(db, { kill: { reason: 'drawdown', at: new Date(NOW), by: 'agent' } });
  const out = await run({ m: null });
  assert.deepEqual([out.action, out.reason], ['remove_all', 'kill']);
  const post = await repo.pendingPost(db, 'paper');
  assert.deepEqual([post.purpose, post.bandsOut, post.decidedSqrtPriceX96], ['remove', [1, 2], null]);
  assert.deepEqual((await repo.bandsOfMode(db, 'paper', ['pending_burn'])).map((b) => b.id), [1, 2]);
});

test('a removal behind a post in flight waits in removeDue, with band_post_failed at once and again after 5 min', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1)]);
  await repo.insertPost(db, { id: 9, mode: 'paper', purpose: 'place', status: 'pending', bandsIn: [], bandsOut: [], landsAt: T + 3 });
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  await run({ m: null });
  await stepper().step({ state: await getState(db, config), swapMode: 'paper', m: null, nowMs: NOW + 60_000, lockOrStop });
  await stepper().step({ state: await getState(db, config), swapMode: 'paper', m: null, nowMs: NOW + 300_000, lockOrStop });
  const due = (await getState(db, config)).bands.removeDue;
  assert.equal(due.reason, 'kill');
  const failed = await events('band_post_failed');
  assert.equal(failed.length, 2);
  assert.deepEqual(failed[0], { mode: 'paper', postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true });
});

test('a removal already in flight is not alerted on', async () => {
  await getState(db, config);
  await repo.insertBands(db, [live(1, { status: 'pending_burn' })]);
  await repo.insertPost(db, { id: 9, mode: 'paper', purpose: 'remove', status: 'pending', bandsIn: [], bandsOut: [1], landsAt: T + 3 });
  await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  const out = await run({ m: null });
  assert.deepEqual([out.action, out.reason], ['none', 'removal_in_flight']);
  assert.equal((await events('band_post_failed')).length, 0);
});

test('bands_off with nothing left counted returns every idle unit; under a kill it waits', async () => {
  await getState(db, config);
  const withIdle = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (10n * E18).toString(), tokenRaw: (32768n * E18).toString() } };
  await savePortfolio(db, 'paper', withIdle);
  await patchState(db, { 'switches.bands': false, kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
  const held = await run({ m: m({ portfolio: withIdle }) });
  assert.equal(held.moved, false);
  await patchState(db, { kill: null });
  const out = await run({ m: m({ portfolio: withIdle }) });
  assert.deepEqual([out.moved, out.reason], [true, 'nothing_to_remove']);
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual([bandsOf(p).quoteRaw, bandsOf(p).tokenRaw], ['0', '0']);
  assert.equal(p.quoteRaw, (70n * E18).toString());
});

test('removeNow answers posted, due or nothing_to_remove (spec §A10.4)', async () => {
  await getState(db, config);
  assert.equal(await stepper().removeNow({ reason: 'bands_remove_all', nowMs: NOW }), 'nothing_to_remove');
  await repo.insertBands(db, [live(1)]);
  assert.equal(await stepper().removeNow({ reason: 'bands_remove_all', nowMs: NOW }), 'posted');
  await repo.insertBands(db, [live(2)]);
  assert.equal(await stepper().removeNow({ reason: 'bands_remove_all', nowMs: NOW }), 'due', 'the first removal is in flight');
});

test('when swaps go live the paper book closes at the read: bands removed, capital into the paper row\'s trading part', async () => {
  await getState(db, config);
  const mark = { sqrtPriceX96: s(105004).toString(), quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: E18.toString(), feesTokenRaw: '0' };
  const withBook = { ...paperRow(), bands: { ...bandsOf({}), quoteRaw: (2n * E18).toString(), marks: { 1: mark } }, trading: { day: '2026-12-03', dayStartCapitalQuote: 50, peakCapitalQuote: 50 } };
  await savePortfolio(db, 'paper', withBook);
  await repo.insertBands(db, [live(1), live(2, { status: 'pending_mint' })]);
  await repo.insertPost(db, { id: 9, mode: 'paper', purpose: 'place', status: 'pending', bandsIn: [2], bandsOut: [], landsAt: T + 3 });
  const out = await stepper().step({ state: await getState(db, config), swapMode: 'live', m: m(), nowMs: NOW, lockOrStop });
  assert.deepEqual([out.moved, out.action], [false, 'closed']);
  const p = await getPortfolio(db, 'paper');
  assert.deepEqual([bandsOf(p).quoteRaw, bandsOf(p).tokenRaw, Object.keys(bandsOf(p).marks).length], ['0', '0', 0]);
  assert.equal(p.quoteRaw, (60n * E18 + 2n * E18 + 6666599999999999999n + E18).toString());
  assert.equal(p.trading, undefined, 'Plan ruling 26');
  assert.equal((await repo.getBand(db, 1)).status, 'removed');
  assert.equal((await repo.getBand(db, 2)).status, 'failed');
  assert.equal((await repo.getPost(db, 9)).status, 'dropped');
  assert.deepEqual((await events('band_removed')).map((e) => e.reason), ['live_swaps']);
});
```

Append to `src/bands/runtime.test.js`:

```js
{
  const { sqrtAtTick } = require('../market/v4math');
  const { insertTrade } = require('../db/trades');
  const { insertSwaps } = require('../db/swaps');
  const { getState } = require('../db/state');
  const D = 1_800_000_000;
  const bid = { id: 74, mode: 'paper', status: 'live', side: 'bid', tickLower: 105600, tickUpper: 105800, liquidity: '1', liveAt: new Date((D - 10) * 1000), removedAt: null };

  test('a paper fill whose stored path crossed a live band raises band_self_cross, removes and holds every band (spec §A5.8)', async () => {
    const rt = make();
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const crossing = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, txHash: null, startSqrtPriceX96: sqrtAtTick(105500).toString(), endSqrtPriceX96: sqrtAtTick(105700).toString() });
    const touching = await insertTrade(db, { mode: 'paper', status: 'filled', side: 'sell', blockTime: D, startSqrtPriceX96: sqrtAtTick(105500).toString(), endSqrtPriceX96: sqrtAtTick(105600).toString() });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: touching, nowMs: D * 1000 }), { crossed: [] });
    assert.deepEqual(await rt.detectFill({ mode: 'paper', trade: crossing, nowMs: D * 1000 }), { crossed: [74] });
    const st = await getState(db, config);
    assert.deepEqual([st.bands.hold.reason, st.bands.hold.by, st.bands.removeDue.reason], ['self_cross', 'agent', 'self_cross']);
    assert.deepEqual((await db.collection('trades').findOne({ id: crossing.id })).selfCross.bandIds, [74]);
    const [ev] = (await db.collection('events').find({ type: 'band_self_cross' }).toArray()).map((e) => e.data);
    assert.deepEqual(ev, { mode: 'paper', tradeId: crossing.id, txHash: null, startTick: 105500, endTick: 105700, bandIds: [74] });
  });

  test('an OURS_ADDRESS swap that crossed a paper band is reported only: no hold, no removal (re-review N8)', async () => {
    const rt = make();
    await rt.init(poolInfoFixture(), { v1Table: STATE_TABLE });
    await getState(db, config);
    await insertBands(db, [bid]);
    const sw = (logIndex, tick, o = {}) => ({ txHash: `0x${String(logIndex).padStart(64, '0')}`, logIndex, blockNumber: 50, blockTime: D, side: 'sell', quote: 1, sqrtPriceX96: sqrtAtTick(tick).toString(), ours: false, ...o });
    await insertSwaps(db, [sw(0, 105500), sw(1, 105700, { ours: true })]);
    const out = await rt.detectSwaps({ swaps: [sw(1, 105700, { ours: true })], tradingKey: false, nowMs: D * 1000 });
    assert.deepEqual(out.map((x) => [x.bandIds, x.acted]), [[[74], false]]);
    const st = await getState(db, config);
    assert.equal(st.bands.hold, null);
    assert.equal(st.bands.removeDue, null);
  });
}
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/bands/step.test.js src/bands/runtime.test.js`
Expected: FAIL (`Cannot find module './step'`; `rt.detectFill is not a function`).

- [ ] **Step 3: Write `src/bands/step.js`**

```js
'use strict';
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { getState, patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { nextSeq } = require('../db/counters');
const { hasPendingTrade, hasUnbookedTrade } = require('../db/trades');
const { createSendsRepo } = require('../db/sends');
const repo = require('../db/bands');
const { quoteExactInAt } = require('../market/pool');
const { toNum } = require('../market/price');
const { runtimeLimitsOf } = require('../risk/limits');
const { bandsOf, shiftTrading } = require('../exec/portfolio');
const { holdings, markBand, burnBand, moveCapital } = require('./book');
const { openingTickOf, planLadder, bandBudget, bandSides, decideBands, OVER_CAP } = require('./ladder');
const { paperPost } = require('./paper');
const { poolCheck, lpStageName } = require('./settings');
const { bandsStateOf, bandModeOf, removalTrigger, bandHolds, COUNTED, IN_POOL, REMOVAL_ALERT_MS } = require('./state');

// Step 12a (stage 3 spec §A6): the band step. In order: a removal (even with no read), holds, a post
// in flight, then place or re-centre with any move in first; at most one post a tick. While swaps
// are live the paper book closes instead (spec §A2). Part A posts on paper only.

const MODE = 'paper';
const big = (x) => BigInt(x ?? 0);
const strip = (doc) => {
  if (!doc) return doc;
  const { _id, ...rest } = doc;
  return rest;
};
const brief = (b, status = b.status) => ({ id: b.id, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper, status });

function createBandStep({ config, db, readRpc, now, log }) {
  const settings = config.bands;
  const sends = createSendsRepo(db);
  let poolInfo = null;
  let v1Table = null;
  const setPool = (info, table) => { poolInfo = info; v1Table = table; };
  const reserves = () => ({ quoteRaw: poolInfo.quoteIsNative ? config.gas.reserveHype : 0n, tokenRaw: 0n });

  async function writeSummary({ band, read, counted, inFlight, nowMs }) {
    const stage = read && Number.isInteger(read.stage) ? read.stage : null;
    await patchState(db, { 'bands.summary': { mode: band.mode, why: band.why, count: counted.length, pending: inFlight ? 1 : 0, lpStage: stage, lpStageName: lpStageName(stage), at: new Date(nowMs) } });
  }

  // A live trade pending or unbooked, or a send signed or sent and not settled (spec §A9, review I1).
  async function tradePending(blocked) {
    if (blocked) return true;
    if ((await hasPendingTrade(db, 'live')) || (await hasUnbookedTrade(db, 'live'))) return true;
    return (await sends.getUnsettledSends()).length > 0;
  }

  // An internal move on the paper row (spec §A4.2): the row and its band_moves rows, and the trading
  // measure's baselines shifted by the move's change to it at this read's price (spec §A8.5). → the row.
  async function bookMove({ m, portfolio, direction, quoteRaw, tokenRaw, reason, nowMs }) {
    let p = moveCapital(portfolio, { direction, quoteRaw, tokenRaw, at: new Date(nowMs) });
    const qd = poolInfo.quoteDecimals;
    const liqBefore = big(m.tradingLiquidationQuoteRaw);
    const tokensAfter = big(p.tokenRaw);
    const liqAfter = tokensAfter === big(portfolio.tokenRaw) ? liqBefore
      : tokensAfter > 0n ? await quoteExactInAt(readRpc, poolInfo, { side: 'sell', amountInRaw: tokensAfter, blockTag: m.read.blockNumber }) : 0n;
    const delta = toNum(big(p.quoteRaw), qd) - toNum(big(portfolio.quoteRaw), qd) + toNum(liqAfter, qd) - toNum(liqBefore, qd);
    p = shiftTrading(p, delta);
    await savePortfolio(db, MODE, p);
    for (const [currency, amount] of [['quote', big(quoteRaw)], ['token', big(tokenRaw)]]) {
      if (amount <= 0n) continue;
      await repo.insertMove(db, { id: await nextSeq(db, 'band_move'), mode: MODE, currency, amountRaw: amount.toString(), direction, reason, at: new Date(nowMs), sendKey: null, status: 'booked' });
    }
    return p;
  }

  // The budget with what the book can use: idle, and for a re-centre the burned bands' holdings at
  // the read's price and their uncollected fees (spec §A4.1).
  function budgetFor({ m, portfolio, burning, limits }) {
    const b = bandsOf(portfolio);
    const available = { quoteRaw: big(b.quoteRaw), tokenRaw: big(b.tokenRaw) };
    for (const band of burning) {
      const h = holdings(band, m.read.sqrtPriceX96, poolInfo);
      const mk = b.marks[String(band.id)] || {};
      available.quoteRaw += h.quoteRaw + big(mk.feesQuoteRaw);
      available.tokenRaw += h.tokenRaw + big(mk.feesTokenRaw);
    }
    return bandBudget({
      capitalQuote: m.val.capitalQuote, tokenValueShare: m.val.tokenValueShare, bandsMaxPct: limits.bandsMaxPct, rho: m.val.rho, available,
      trading: { quoteRaw: big(portfolio.quoteRaw), tokenRaw: big(portfolio.tokenRaw) }, reserves: reserves(), poolInfo,
    });
  }

  const ladderFor = (read, sides, budget) => planLadder({
    tick: read.tick, poolInfo, openingTick: openingTickOf(read, poolInfo), settings, sides,
    budget: { askTokenRaw: budget.askTokenRaw, bidQuoteRaw: budget.bidQuoteRaw, rho: budget.rho, minQuote: Number(settings.minQuote) },
  });

  // Plan ruling 10: the sides planLadder would place a band on at the budget's targets now.
  function placeableSides({ read, sides, targets, rho }) {
    const plan = ladderFor(read, sides, { askTokenRaw: targets.askTokenRaw, bidQuoteRaw: targets.bidQuoteRaw, rho });
    return { asks: plan.bands.some((b) => b.side === 'ask'), bids: plan.bands.some((b) => b.side === 'bid') };
  }

  // Returns from idle to the trading part (spec §A4.1): everything (`all`), or per currency the book's
  // holdings above 1.1 × the target (Plan ruling 28). → true when something moved.
  async function returnIdle({ m, portfolio, counted, limits, reason, all, nowMs }) {
    const b = bandsOf(portfolio);
    let q = big(b.quoteRaw);
    let t = big(b.tokenRaw);
    if (!all) {
      const inPool = counted.filter((x) => IN_POOL.includes(x.status));
      const held = { quoteRaw: q, tokenRaw: t };
      for (const band of inPool) {
        const h = holdings(band, m.read.sqrtPriceX96, poolInfo);
        held.quoteRaw += h.quoteRaw;
        held.tokenRaw += h.tokenRaw;
      }
      const { targets } = budgetFor({ m, portfolio, burning: [], limits });
      const excess = (have, target) => {
        const keep = (target * 11n) / 10n;
        return have > keep ? have - keep : 0n;
      };
      const min = (a, c) => (a < c ? a : c);
      q = min(excess(held.quoteRaw, targets.bidQuoteRaw), q);
      t = min(excess(held.tokenRaw, targets.askTokenRaw), t);
    }
    if (q === 0n && t === 0n) return false;
    await bookMove({ m, portfolio, direction: 'out', quoteRaw: q, tokenRaw: t, reason, nowMs });
    return true;
  }

  // A removal that cannot go now (spec §A9): kept in removeDue and retried every tick, with
  // band_post_failed (removal_blocked) at once and every 5 min.
  async function keepRemovalDue({ bs, removal, nowMs }) {
    const due = bs.removeDue ? { ...bs.removeDue } : { reason: removal.reason, at: new Date(nowMs), alertedAt: null, returnCapital: Boolean(removal.returnCapital) };
    const last = due.alertedAt ? new Date(due.alertedAt).getTime() : null;
    if (last === null || nowMs - last >= REMOVAL_ALERT_MS) {
      await emitEvent(db, 'band_post_failed', { mode: MODE, postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true });
      log.warn(`removing the bands (${due.reason}) waits for the post in flight; tried again every tick`);
      due.alertedAt = new Date(nowMs);
    }
    await patchState(db, { 'bands.removeDue': due });
  }

  // A removal post burning every in-pool band. An unknown band cannot be proven, so it is not burned
  // (Plan ruling 23). → the step's answer.
  async function postRemoval({ counted, reason, read, nowMs, bs }) {
    const burning = counted.filter((b) => IN_POOL.includes(b.status));
    if (!burning.length) return { moved: false, action: 'none', reason: 'nothing_provable' };
    const postId = await nextSeq(db, 'band_post');
    const { post } = paperPost({
      postId, purpose: 'remove', ladderId: bs.ladder ? bs.ladder.id : null, planned: [], burnIds: burning.map((b) => b.id), bandIds: [], reason,
      decidedAt: new Date(nowMs), decidedSec: read ? read.blockTime : Math.floor(nowMs / 1000), decidedSqrtPriceX96: read ? read.sqrtPriceX96 : null,
      settings, prevLadder: bs.ladder,
    });
    await repo.insertPost(db, { ...post, decidedBlock: read ? read.blockNumber : null, centreTick: null });
    for (const band of burning) await repo.setBandStatus(db, band.id, { from: ['live'], to: 'pending_burn', set: { burnPostId: postId } });
    await patchState(db, { 'bands.removeDue': null });
    log.info(`band removal #${postId} (${reason}): ${burning.length} band(s)`);
    return { moved: false, action: 'remove_all', reason, postId };
  }

  // A place or re-centre (spec §A4.1, §A4.3): any move in first, then one post minting the new ladder
  // and, for a re-centre, burning every band in the pool. The post is inserted before its bands, so a
  // crash between them leaves a post that lands with fewer mints, never a band no post will land.
  async function executePost({ action, reason, m, portfolio, counted, sides, limits, nowMs, bs }) {
    const read = m.read;
    const burning = action === 'recentre' ? counted.filter((b) => IN_POOL.includes(b.status)) : [];
    const budget = budgetFor({ m, portfolio, burning, limits });
    let moved = false;
    if (budget.movesIn.quoteRaw > 0n || budget.movesIn.tokenRaw > 0n) {
      await bookMove({ m, portfolio, direction: 'in', quoteRaw: budget.movesIn.quoteRaw, tokenRaw: budget.movesIn.tokenRaw, reason: action, nowMs });
      moved = true;
    }
    const plan = ladderFor(read, sides, { askTokenRaw: budget.askTokenRaw, bidQuoteRaw: budget.bidQuoteRaw, rho: m.val.rho });
    if (!plan.bands.length && !burning.length) return { moved, action: 'none', reason: 'nothing_to_place' };
    const postId = await nextSeq(db, 'band_post');
    const ladderId = await nextSeq(db, 'band_ladder');
    const bandIds = [];
    for (let i = 0; i < plan.bands.length; i += 1) bandIds.push(await nextSeq(db, 'band'));
    const placedQuote = plan.bands.reduce((sum, b) => sum + (b.side === 'bid' ? toNum(b.amountRaw, poolInfo.quoteDecimals) : toNum(b.amountRaw, poolInfo.tokenDecimals) * m.val.rho), 0);
    const { post, bands } = paperPost({
      postId, purpose: action, ladderId, planned: plan.bands, burnIds: burning.map((b) => b.id), bandIds, reason, decidedAt: new Date(nowMs),
      decidedSec: read.blockTime, decidedSqrtPriceX96: read.sqrtPriceX96, settings,
      budget: { capitalQuote: m.val.capitalQuote, bandsMaxPct: limits.bandsMaxPct, placedQuote }, prevLadder: bs.ladder,
    });
    await repo.insertPost(db, { ...post, decidedBlock: read.blockNumber, centreTick: plan.centreTick });
    await repo.insertBands(db, bands);
    for (const band of burning) await repo.setBandStatus(db, band.id, { from: ['live'], to: 'pending_burn', set: { burnPostId: postId } });
    await patchState(db, {
      'bands.ladder': { id: ladderId, mode: MODE, centreTick: plan.centreTick, decidedAt: new Date(nowMs), landedAt: null, returnPending: false },
      'bands.lastPostAt': new Date(nowMs),
    });
    log.info(`band ${action} #${postId} (${reason}): ${bands.length} band(s) at T0 ${plan.centreTick}${burning.length ? `, ${burning.length} burned` : ''}`);
    return { moved, action, reason, postId };
  }

  // Swaps went live (spec §A2, review M10): every paper band is removed in the book at the read's
  // price (its conversion booked first), its holdings and fees and all idle move into the paper row's
  // trading part, a post in flight is dropped, and band_removed follows. → true when there was a book.
  async function closePaperBook({ read, nowMs, reason }) {
    const stored = strip(await getPortfolio(db, MODE));
    const counted = await repo.bandsOfMode(db, MODE, COUNTED);
    const b0 = stored ? bandsOf(stored) : null;
    if (!stored || (!counted.length && big(b0.quoteRaw) === 0n && big(b0.tokenRaw) === 0n && !Object.keys(b0.marks).length)) return false;
    let p = stored;
    const fills = [];
    const removed = counted.filter((b) => IN_POOL.includes(b.status));
    for (const band of removed) {
      const r = markBand(p, { band, sqrtPriceX96: read.sqrtPriceX96, poolInfo, meta: { blockNumber: read.blockNumber, blockTime: read.blockTime, oursMoved: false, lpStage: read.stage ?? null } });
      if (r.fill) fills.push(r.fill);
      p = burnBand(r.portfolio, { band, poolInfo }).portfolio;
    }
    const idle = bandsOf(p);
    const out = big(idle.quoteRaw);
    const outTokens = big(idle.tokenRaw);
    p = moveCapital(p, { direction: 'out', quoteRaw: out, tokenRaw: outTokens });
    const { trading, ...rest } = p; // Plan ruling 26: no book is left, so the measure is the total again
    await savePortfolio(db, MODE, rest);
    const at = new Date(read.blockTime * 1000);
    for (const band of counted) {
      if (band.status === 'pending_mint') await repo.setBandStatus(db, band.id, { from: ['pending_mint'], to: 'failed', set: { reason } });
      else if (IN_POOL.includes(band.status)) await repo.setBandStatus(db, band.id, { from: [...IN_POOL], to: 'removed', set: { removedAt: at, reason } });
    }
    const pending = await repo.pendingPost(db, MODE);
    if (pending) await repo.setPostStatus(db, pending.id, { set: { status: 'dropped', error: reason, resolvedAt: new Date(nowMs) } });
    if (fills.length) {
      const docs = [];
      for (const f of fills) docs.push({ id: await nextSeq(db, 'band_fill'), at: new Date(nowMs), ...f });
      await repo.insertBandFills(db, docs);
    }
    for (const [currency, amount] of [['quote', out], ['token', outTokens]]) {
      if (amount > 0n) await repo.insertMove(db, { id: await nextSeq(db, 'band_move'), mode: MODE, currency, amountRaw: amount.toString(), direction: 'out', reason, at: new Date(nowMs), sendKey: null, status: 'booked' });
    }
    await patchState(db, { 'bands.ladder': null, 'bands.removedAt': at, 'bands.removeDue': null });
    await emitEvent(db, 'band_removed', { mode: MODE, postId: null, reason, bands: removed.map((b) => brief(b, 'removed')) });
    log.info(`the paper band book is closed (${reason}): ${removed.length} band(s) removed, its capital back in the paper row`);
    return true;
  }

  async function step({ state, swapMode, m, nowMs, blocked = false, lockOrStop }) {
    await lockOrStop();
    const read = m ? m.read : null;
    const band = bandModeOf({ state, swapMode, poolCheck: poolCheck(read, poolInfo) });
    if (swapMode === 'live') {
      const closed = read ? await closePaperBook({ read, nowMs, reason: 'live_swaps' }) : false;
      await writeSummary({ band, read, counted: [], inFlight: null, nowMs });
      return { moved: false, action: closed ? 'closed' : 'none', reason: 'live_swaps' };
    }
    const bs = bandsStateOf(state);
    const limits = runtimeLimitsOf(state);
    const counted = await repo.bandsOfMode(db, MODE, COUNTED);
    const inFlight = await repo.pendingPost(db, MODE);
    const effective = m ? m.effective : null;
    const removal = removalTrigger({ state, band, limits, effective, nowMs });
    const holds = bandHolds({ state, nowMs, effective, hasValuation: Boolean(m && m.val), unvalued: Boolean(bs.unvaluedSince), tradePending: await tradePending(blocked) });
    await writeSummary({ band, read, counted, inFlight, nowMs });
    const killed = Boolean(state.kill);
    const portfolio = m && m.portfolio ? m.portfolio : strip(await getPortfolio(db, MODE));

    if (removal && inFlight && inFlight.purpose === 'remove') return { moved: false, action: 'none', reason: 'removal_in_flight' };
    // After a re-centre landed: the returns, when nothing holds the book (spec §A4.1, Plan ruling 28).
    if (!removal && !holds.length && !killed && !inFlight && bs.ladder && bs.ladder.returnPending && m && m.val && portfolio) {
      const moved = await returnIdle({ m, portfolio, counted, limits, reason: 'recentre', all: false, nowMs });
      await patchState(db, { 'bands.ladder.returnPending': false });
      if (moved) return { moved: true, action: 'return', reason: 'recentre' };
    }
    const sides = bandSides({ settings, effective, v1Table });
    let book = null;
    if (m && m.val && read && portfolio) {
      const budget = budgetFor({ m, portfolio, burning: counted.filter((b) => IN_POOL.includes(b.status)), limits });
      book = { valueQuote: m.val.bandBookQuote, budgetQuote: budget.budgetQuote, placeable: placeableSides({ read, sides, targets: budget.targets, rho: m.val.rho }) };
    }
    const decision = decideBands({
      nowSec: read ? read.blockTime : Math.floor(nowMs / 1000), read, settings, bandsState: bs, counted, inFlight: Boolean(inFlight),
      effective, v1Table, holds, removal, book,
    });
    if (decision.action === 'remove_all') return postRemoval({ counted, reason: decision.reason, read, nowMs, bs });
    if (decision.reason === 'nothing_to_remove') {
      if (bs.removeDue) await patchState(db, { 'bands.removeDue': null });
      const back = removal.returnCapital && !killed && m && m.val && portfolio ? await returnIdle({ m, portfolio, counted, limits, reason: removal.reason, all: true, nowMs }) : false;
      return { moved: back, ...decision };
    }
    if (decision.reason === 'removal_waits_for_post') {
      await keepRemovalDue({ bs, removal, nowMs });
      return { moved: false, ...decision };
    }
    if (decision.action === 'place' || decision.action === 'recentre') return executePost({ ...decision, m, portfolio, counted, sides, limits, nowMs, bs });
    return { moved: false, ...decision };
  }

  // An operator removal (bands_off, bands_remove_all, pause with removeBands): posted at once when it
  // can be (Plan ruling 12). → 'posted', 'due' or 'nothing_to_remove'.
  async function removeNow({ reason, nowMs }) {
    const counted = await repo.bandsOfMode(db, MODE, COUNTED);
    if (!counted.length) {
      await patchState(db, { 'bands.removeDue': null });
      return 'nothing_to_remove';
    }
    if (await repo.pendingPost(db, MODE)) return 'due';
    const out = await postRemoval({ counted, reason, read: null, nowMs, bs: bandsStateOf(await getState(db, config)) });
    return out.action === 'remove_all' ? 'posted' : 'due';
  }

  return { setPool, step, removeNow, closePaperBook, OVER_CAP };
}

module.exports = { createBandStep };
```

- [ ] **Step 4: Wire the step and detection into `src/bands/runtime.js`**

Add the requires:

```js
const { patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { swapAtOrBefore } = require('../db/swaps');
const { markSelfCross } = require('../db/trades');
const { tickAtSqrt } = require('../market/v4math');
const { crossedBands } = require('./selfCross');
const { createBandStep } = require('./step');
```

In `createBandRuntime`, create `const stepper = createBandStep({ config, db, readRpc, now, log });`, call `stepper.setPool(info, table);` in `init` beside `valuer.setPool(info);`, and add:

```js
  // A self-cross (spec §A5.8): the event, the trade marked, every band of the mode removed (removeDue)
  // and held until bands_on.
  async function selfCross({ mode, tradeId, txHash, start, end, bandIds, nowMs }) {
    const at = new Date(nowMs);
    if (tradeId !== null) await markSelfCross(db, tradeId, { bandIds, at });
    await patchState(db, {
      'bands.hold': { reason: 'self_cross', at, by: 'agent' },
      'bands.removeDue': { reason: 'self_cross', at, alertedAt: null, returnCapital: false },
    });
    await emitEvent(db, 'band_self_cross', { mode, tradeId, txHash: txHash ?? null, startTick: tickAtSqrt(BigInt(start)), endTick: tickAtSqrt(BigInt(end)), bandIds });
    log.error(`self-cross: a ${mode} swap crossed own band(s) #${bandIds.join(', #')}; every band is removed and held until bands_on`);
  }

  // Step 12b (spec §A5.8): a paper fill's stored path against the bands of its mode live at its time.
  async function detectFill({ mode, trade, nowMs }) {
    if (!trade || trade.status !== 'filled' || !trade.startSqrtPriceX96 || !trade.endSqrtPriceX96) return { crossed: [] };
    const bands = await repo.bandsLiveAt(db, { mode, atSec: trade.blockTime });
    const crossed = crossedBands({ startSqrtX96: trade.startSqrtPriceX96, endSqrtX96: trade.endSqrtPriceX96, bands });
    if (crossed.length) await selfCross({ mode, tradeId: trade.id, txHash: trade.txHash, start: trade.startSqrtPriceX96, end: trade.endSqrtPriceX96, bandIds: crossed, nowMs });
    return { crossed };
  }

  // Step 4 (spec §A5.8): each new `ours` swap's path, from the swap before it to its own price. With a
  // trading key it is checked against live bands (Part B gives it some) and acted on; marked ours
  // through OURS_ADDRESS (no key) it is checked against the paper bands and reported only (N8).
  async function detectSwaps({ swaps, tradingKey, nowMs }) {
    const out = [];
    for (const s of swaps.filter((x) => x.ours)) {
      const prev = await swapAtOrBefore(db, { blockNumber: s.blockNumber, logIndex: s.logIndex - 1 });
      if (!prev) continue;
      const mode = tradingKey ? 'live' : 'paper';
      const bandIds = crossedBands({ startSqrtX96: prev.sqrtPriceX96, endSqrtX96: s.sqrtPriceX96, bands: await repo.bandsLiveAt(db, { mode, atSec: s.blockTime }) });
      if (!bandIds.length) continue;
      if (tradingKey) await selfCross({ mode, tradeId: null, txHash: s.txHash, start: prev.sqrtPriceX96, end: s.sqrtPriceX96, bandIds, nowMs });
      else log.warn(`an OURS_ADDRESS swap (${s.txHash}) crossed paper band(s) #${bandIds.join(', #')}: reported only`);
      out.push({ txHash: s.txHash, logIndex: s.logIndex, bandIds, acted: Boolean(tradingKey) });
    }
    return out;
  }
```

and add `step: (args) => stepper.step(args)`, `removeNow: (args) => stepper.removeNow(args)`, `detectFill`, `detectSwaps` to the returned object.

- [ ] **Step 5: Run the tests and the suite**

Run: `node --test src/bands/step.test.js src/bands/runtime.test.js && npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add src/bands/step.js src/bands/step.test.js src/bands/runtime.js src/bands/runtime.test.js
git commit -m "Stage 3A: the band step, removals, moves and detection" -m "Step 12a: removals first (even with no read, waiting in removeDue with band_post_failed behind a post in flight), then holds, then place or re-centre with the move in booked as an internal move that shifts the trading baselines, at most one paper post a tick; returns after a re-centre or bands_off; closing the paper book when swaps go live; removeNow for operator commands; detection of paper fills and ours swaps, acting only on the agent's own." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 12: Step 9 in the agent: pool fields, the book, the trading measure and limits

**Spec:** §A6 steps 3 to 10, §A8.1, §A8.5, §A8.6, Decisions ("Own liquidity in market data", "`OURS_ADDRESS`"). Controller rulings R1 and R2 (Plan rulings 1, 2), Plan rulings 16, 18, 27.

**Files:**
- Modify: `src/market/pool.js` (`readPool` returns the LP, seed and pool-check fields and the block's base fee)
- Modify: `src/market/anomalies.js` (`liquidityChange` leaves out `ownActiveLiquidity`)
- Modify: `src/agent/marketStep.js` (`createMarketStep` takes `bands`; steps 4, 6, 9 and 10)
- Modify: `src/agent/limitEffects.js` (`applyEffects`' `rollbackEffects`, `lossLimits` with the trading measure, `rebaseline` of the trading baselines)
- Modify: `src/funding/claim.js` (`bookFunding` shifts the trading baselines too)
- Modify: `test/helpers/pool.js` (`poolWorld` seed fields), `test/helpers/liveWorld.js` (Plan ruling 27)
- Test: `src/market/pool.test.js`, `src/market/anomalies.test.js`, new `src/agent/limitEffects.test.js`, `src/funding/claim.test.js`

**Interfaces:**
- Consumes: Task 7's `valuation`, `rollTrading`, `tradingOf`, `shiftTrading`; Task 10's `bands.valueBook`, `bands.ownActiveLiquidity`; Task 11's `bands.detectSwaps`; Task 3's `openingTickOf`; `lossEffects` (`src/agent/checkContext.js`).
- Produces:
  - `readPool(...)` additionally returns `tickSpacing`, `poolLpFee`, `lpFee`, `stage`, `lpLineTick`, `lpLineHeldSeconds`, `lpLineHoldSeconds` (numbers), `seedLiquidity` (bigint), `seedTickLower`, `seedTickUpper` (numbers), `liquiditySealed` (boolean), `liquidityPolicy` (lowercase address) and `baseFeePerGas` (bigint or null).
  - `createMarketStep({ …, bands })`; `market()` returns the shape in "Shared shapes" (`val` null and `bandsUnvalued: true` while the book cannot be valued; the snapshot is still written).
  - Snapshots gain `ownActiveLiquidity` (string), `lp: { stage, poolLpFee, lpFee, lpLineTick, lpLineHeldSeconds, lpLineHoldSeconds, openingTick, seedLiquidity }`, and `valuation.bands` (`null`, or `{ valueQuote, capPct, rho, idleQuoteRaw, idleTokenRaw, positionsQuoteRaw, positionsTokenRaw, uncollectedQuoteRaw, uncollectedTokenRaw, degraded }`).
  - `createLimitEffects(...)`: `applyEffects(effects, { mode, nowMs, rollbackEffects = null })`; `lossLimits({ state, mode, portfolio, val, nowMs, hasBook = false }) → rollbackEffects | null`.
  - `liveWorld(opts)` gains `stage`, `lpFee`, `poolLpFee`, `lpLineTick`, `seedLiquidity`, `seedDepthQuote`, `seedTicks`, `liquiditySealed`, `liquidityPolicy`, `tick` options and a `setLp({ stage, lpFee, poolLpFee })` mutator; `poolWorld(opts)` gains the same seed and LP options.

- [ ] **Step 1: Write the failing tests**

Append to `src/market/pool.test.js`:

```js
test('readPool also returns the LP stage and fees, the LP line, the seed, the pool checks and the block\'s base fee (stage 3 spec §A6 step 3)', async () => {
  const w = poolWorld({
    latest: BLOCK0 + 5, stage: 4, lpFee: 3000, poolLpFee: 3000, lpLineTick: 120200, lpLineHeldSeconds: 600, lpLineHoldSeconds: 600,
    seedLiquidity: 205600513195795932137885n, seedTickLower: -887200, seedTickUpper: 169800, liquiditySealed: false,
  });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  const r = await readPool(w.rpc, pool);
  assert.deepEqual(
    [r.tickSpacing, r.stage, r.lpFee, r.poolLpFee, r.lpLineTick, r.lpLineHeldSeconds, r.lpLineHoldSeconds, r.seedLiquidity, r.seedTickLower, r.seedTickUpper, r.liquiditySealed, r.liquidityPolicy, r.baseFeePerGas],
    [200, 4, 3000, 3000, 120200, 600, 600, 205600513195795932137885n, -887200, 169800, false, '0x0000000000000000000000000000000000000000', 500000000n],
  );
});
```

In the existing test `'readPool reads the latest block, then poolView pinned to that block number'`, add the new fields at `poolWorld`'s defaults to the expected object: `tickSpacing: 200, poolLpFee: 0, lpFee: 0, stage: 0, lpLineTick: 0, lpLineHeldSeconds: 0, lpLineHoldSeconds: 0, seedLiquidity: 0n, seedTickLower: 0, seedTickUpper: 0, liquiditySealed: false, liquidityPolicy: '0x0000000000000000000000000000000000000000', baseFeePerGas: 500000000n`.

Append to `src/market/anomalies.test.js`:

```js
test('liquidity_change leaves out own active liquidity at both snapshots (stage 3 spec §A6, review M18)', () => {
  const prev = snap({ blockNumber: 399, blockTime: T0 + 995, activeLiquidity: '1000', ownActiveLiquidity: '400' });
  assert.equal(ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '600', ownActiveLiquidity: '0' }) }), 'liquidity_change').length, 0, 'only our own band left');
  const [l] = ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '800', ownActiveLiquidity: '400' }) }), 'liquidity_change');
  assert.deepEqual([l.evidence.from, l.evidence.to], ['600', '400'], 'others\' liquidity fell by a third');
});
```

Create `src/agent/limitEffects.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createLimitEffects } = require('./limitEffects');
const { getState, patchState } = require('../db/state');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const config = liveConfig({ BANDS_MAX_PCT: '40' });
const NOW = Date.UTC(2026, 11, 3, 12);
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => {
  await clearDatabase(db);
  await getState(db, config);
  await patchState(db, { strategy: { activeId: 'v1.3', shadowId: 'v1.2', shadowStartedAt: new Date(NOW), probation: { previousId: 'v1.2', until: new Date(NOW + 86_400_000) } } });
});
test.after(async () => { await mongo.stop(); });

const effects = () => createLimitEffects({ db, config, log: quietLog(), now: () => NOW });
// A paper row of capital 100 (day start and peak), 40 of it in bands: the trading measure's baselines are 60.
const row = (trading = { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 60 }) => ({ day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 100, trading });
const limits = (o = {}) => ({ state: { ...(o.state || {}), limits: config.limits }, mode: 'paper', nowMs: NOW, ...o });
const stateNow = () => getState(db, config);

test('R1: a probation starting while 40% is in bands does not trip: the measure is the trading part\'s, against its own baselines', async () => {
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 100, tradingMeasureQuote: 60 }, hasBook: true }));
  assert.deepEqual(out, []);
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue, undefined);
  assert.equal(s.pauses.daily_loss, null);
});

test('R1: a real trading-part loss during probation makes the rollback due, with no pause when the total holds', async () => {
  const out = await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 97, tradingMeasureQuote: 56.9 }, hasBook: true }));
  assert.equal(out.length, 1);
  const s = await stateNow();
  assert.equal(s.strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row\'s trading part');
  assert.equal(s.pauses.daily_loss, null, 'the total did not trip');
});

test('a band-only loss pauses on the total but never makes the rollback due (spec §A8.5)', async () => {
  await effects().lossLimits(limits({ portfolio: row(), val: { capitalQuote: 94, tradingMeasureQuote: 60 }, hasBook: true }));
  const s = await stateNow();
  assert.ok(s.pauses.daily_loss);
  assert.equal(s.strategy.rollbackDue, undefined);
});

test('with no band book, a trip during probation makes the rollback due as in stage 2', async () => {
  await effects().lossLimits(limits({ portfolio: row(null), val: { capitalQuote: 94, tradingMeasureQuote: 94 }, hasBook: false }));
  const s = await stateNow();
  assert.ok(s.pauses.daily_loss);
  assert.equal(s.strategy.rollbackDue.reason, 'loss_limit: daily_loss on the paper row');
});

test('a resume re-baselines the trading baselines with the row\'s, at the same valuation (spec §A8.5)', async () => {
  await patchState(db, { 'rebaseline.daily': { commandId: 7, at: new Date(NOW), modes: ['paper'] } });
  const out = await effects().rebaseline({ state: await stateNow(), mode: 'paper', portfolio: row(), val: { capitalQuote: 90, tradingMeasureQuote: 55 }, nowMs: NOW });
  const p = out.portfolio || out; // the cleanup plan's rebaseline answers { portfolio, commit }
  assert.equal(p.dayStartCapitalQuote, 90);
  assert.equal(p.trading.dayStartCapitalQuote, 55);
  assert.equal(p.trading.peakCapitalQuote, 60, 'only the kind the resume asked for');
});
```

Append to `src/funding/claim.test.js`:

```js
test('bookFunding shifts the trading part\'s baselines by the receipt, as it shifts the row\'s (stage 3 spec §A8.5)', async () => {
  const { savePortfolio: save, getPortfolio: load } = require('../db/portfolio');
  const { bookFunding: book } = require('./claim');
  const pool = { quoteDecimals: 18 };
  await save(db, 'live', { quoteRaw: '0', tokenRaw: '0', avgCost: 0, day: '2026-12-03', dayStartCapitalQuote: 100, peakCapitalQuote: 120, fundingQuote: 0, trading: { day: '2026-12-03', dayStartCapitalQuote: 60, peakCapitalQuote: 70 } });
  await book(db, pool, 5n * 10n ** 18n, Date.UTC(2026, 11, 3), '9:collect');
  const p = await load(db, 'live');
  assert.deepEqual([p.dayStartCapitalQuote, p.peakCapitalQuote, p.trading.dayStartCapitalQuote, p.trading.peakCapitalQuote], [105, 125, 65, 75]);
});
```

(If `src/funding/claim.test.js` names its database handle other than `db`, use its name.)

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/market/pool.test.js src/market/anomalies.test.js src/agent/limitEffects.test.js src/funding/claim.test.js`
Expected: FAIL (no new readPool fields; own liquidity counted; `lossLimits` returns nothing; trading baselines not shifted).

- [ ] **Step 3: `readPool`, the fake pools, and own liquidity in anomalies**

In `src/market/pool.js`, `readPool`'s answer gains, after `mid`:

```js
    // Stage 3 (spec §A6 step 3; docs 1509-1564): the LP fee and stage, the LP line, the seed, what
    // makes a pool unusable for bands, and the block's base fee (a paper band post's gas).
    tickSpacing: Number(v.key.tickSpacing),
    poolLpFee: Number(v.poolLpFee),
    lpFee: Number(v.lpFee),
    stage: Number(v.config.stage),
    lpLineTick: Number(v.config.lpLineTick),
    lpLineHeldSeconds: Number(v.lpLineHeldSeconds),
    lpLineHoldSeconds: Number(v.lpLineHoldSeconds),
    seedLiquidity: BigInt(v.config.seedLiquidity),
    seedTickLower: Number(v.config.seedTickLower),
    seedTickUpper: Number(v.config.seedTickUpper),
    liquiditySealed: Boolean(v.config.liquiditySealed),
    liquidityPolicy: String(v.config.liquidityPolicy).toLowerCase(),
    baseFeePerGas: block.baseFeePerGas === undefined || block.baseFeePerGas === null ? null : BigInt(block.baseFeePerGas),
```

In `test/helpers/pool.js`, `poolWorld`'s `state` gains `stage: opts.stage ?? 0, lpFee: opts.lpFee ?? 0, poolLpFee: opts.poolLpFee ?? 0, lpLineTick: opts.lpLineTick ?? 0, lpLineHeldSeconds: opts.lpLineHeldSeconds ?? 0, lpLineHoldSeconds: opts.lpLineHoldSeconds ?? 0, seedLiquidity: opts.seedLiquidity ?? 0n, seedTickLower: opts.seedTickLower ?? 0, seedTickUpper: opts.seedTickUpper ?? 0, liquiditySealed: Boolean(opts.liquiditySealed), liquidityPolicy: opts.liquidityPolicy ?? ZeroAddress`, and `poolViewOf(s)` writes them:

```js
  cfg[ci('stage')] = BigInt(s.stage ?? 0);
  cfg[ci('lpLineTick')] = BigInt(s.lpLineTick ?? 0);
  cfg[ci('lpFeePips')] = BigInt(s.lpFee ?? 0);
  cfg[ci('seedLiquidity')] = s.seedLiquidity ?? 0n;
  cfg[ci('seedTickLower')] = BigInt(s.seedTickLower ?? 0);
  cfg[ci('seedTickUpper')] = BigInt(s.seedTickUpper ?? 0);
  cfg[ci('liquiditySealed')] = Boolean(s.liquiditySealed);
  cfg[ci('liquidityPolicy')] = s.liquidityPolicy ?? ZeroAddress;
```

with, after the existing `v[at('buyFee')] = …` line:

```js
  v[at('poolLpFee')] = BigInt(s.poolLpFee ?? 0);
  v[at('lpFee')] = BigInt(s.lpFee ?? 0);
  v[at('lpLineHeldSeconds')] = BigInt(s.lpLineHeldSeconds ?? 0);
  v[at('lpLineHoldSeconds')] = BigInt(s.lpLineHoldSeconds ?? 0);
```

In `test/helpers/liveWorld.js` (Plan ruling 27): require `tickAtSqrt` from `../../src/market/v4math` and `liquidityForDepth` from `./v4`; in `s`, replace `tick: -69000,` with

```js
    tick: opts.tick ?? null, // null: the tick of the world's own price (it used to be a fixed -69,000 that did not match it)
    stage: opts.stage ?? 0,
    lpFee: opts.lpFee ?? 0,
    poolLpFee: opts.poolLpFee ?? opts.lpFee ?? 0,
    lpLineTick: opts.lpLineTick ?? 0,
    liquiditySealed: Boolean(opts.liquiditySealed),
    liquidityPolicy: opts.liquidityPolicy ?? ZeroAddress,
    seedLiquidity: null, // set once the pool's price is known, below
    seedTicks: null,
```

and after `sqrtOf` is defined:

```js
  const tickNow = () => (s.tick === null ? tickAtSqrt(sqrtOf(pool)) : s.tick);
  // The seed (facts §1.7): by default the single range whose virtual quote reserve is the world's
  // depth (seedDepthQuote, else depthQuote) at its starting price; HYPE-row ticks by orientation.
  s.seedLiquidity = opts.seedLiquidity ?? liquidityForDepth({ sqrtPriceX96: sqrtOf(pool), depthQuote: opts.seedDepthQuote ?? s.depthQuote, quoteDecimals: dq, quoteIsCurrency0: pool.quoteIsCurrency0 });
  s.seedTicks = opts.seedTicks ?? (pool.quoteIsCurrency0 ? [-887200, 169800] : [-169800, 887200]);
```

In `viewOf`, add:

```js
    set(cfgType, cfg, 'stage', BigInt(s.stage));
    set(cfgType, cfg, 'lpLineTick', BigInt(s.lpLineTick));
    set(cfgType, cfg, 'lpFeePips', BigInt(s.lpFee));
    set(cfgType, cfg, 'seedLiquidity', s.seedLiquidity);
    set(cfgType, cfg, 'seedTickLower', BigInt(s.seedTicks[0]));
    set(cfgType, cfg, 'seedTickUpper', BigInt(s.seedTicks[1]));
    set(cfgType, cfg, 'liquiditySealed', s.liquiditySealed);
    set(cfgType, cfg, 'liquidityPolicy', s.liquidityPolicy);
    set(out, v, 'poolLpFee', BigInt(s.poolLpFee));
    set(out, v, 'lpFee', BigInt(s.lpFee));
    set(out, v, 'lpLineHoldSeconds', 600n);
```

and replace `BigInt(s.tick)` with `BigInt(tickNow())` there. In `swapLogs`, the Swap log becomes `logOf(W.poolManager, POOL_MANAGER, 'Swap', [pool.poolId, W.router, a0, a1, sqrtOf(pool), s.activeLiquidity, tickNow(), s.lpFee])`. Add to the returned object: `setLp: ({ stage, lpFee, poolLpFee }) => { if (stage !== undefined) s.stage = stage; if (lpFee !== undefined) { s.lpFee = lpFee; s.poolLpFee = poolLpFee ?? lpFee; } }`.

In `src/market/anomalies.js`, `liquidityChange` leaves out own liquidity:

```js
function liquidityChange(prevSnapshot, snapshot, nowMs) {
  if (!prevSnapshot || prevSnapshot.tick !== snapshot.tick) return [];
  // Own live bands in range are left out at both snapshots (stage 3 spec §A6, review M18).
  const others = (s) => {
    const x = BigInt(String(s.activeLiquidity ?? 0)) - BigInt(String(s.ownActiveLiquidity ?? 0));
    return x > 0n ? x : 0n;
  };
  const before = others(prevSnapshot);
  const after = others(snapshot);
```

(the rest of the function unchanged).

- [ ] **Step 4: The limits on the trading measure**

In `src/agent/limitEffects.js`, require `tradingOf` from `../exec/portfolio`, and replace `applyEffects` and `lossLimits`:

```js
  // The risk checks' effects on the `mode` row (spec 5.2), written as lossTrips says: the daily
  // loss pauses until 00:00 UTC, the drawdown kills, and a pause already in force to that time or a
  // kill already stored is left as it is. During probation (stage 2 spec 4.3) a rollback is due when
  // the measure of the row the swaps trade on trips (stage 3 spec §A8.5): with no band book
  // (`rollbackEffects` null) that is the total, and only a new pause or kill makes it due, as in
  // stage 2; with a book it is the trading part's own measure (`rollbackEffects`), and a trip on the
  // total alone never makes it due. The rollback goes in the same patch as the trip.
  async function applyEffects(effects, { mode, nowMs, rollbackEffects = null }) {
    const tradingTrip = Array.isArray(rollbackEffects) && rollbackEffects.length > 0;
    if (!effects.length && !tradingTrip) return;
    const s = await getState(db, config);
    const trips = lossTrips({ pause: s.pauses && s.pauses.daily_loss, kill: s.kill }, effects, nowMs);
    const patch = {};
    if (trips.pause) patch['pauses.daily_loss'] = trips.pause;
    if (trips.kill) patch.kill = { ...trips.kill, by: 'agent' };
    const rollbackTrip = rollbackEffects === null ? Boolean(trips.pause || trips.kill) : tradingTrip;
    if (rollbackTrip && strategyStateOf(s).probation && !rollbackDueOf(s)) {
      const fx = rollbackEffects === null ? [trips.pause && { pause: true }, trips.kill && { kill: true }].filter(Boolean) : rollbackEffects;
      const limits = [fx.some((e) => e.pause) && 'daily_loss', fx.some((e) => e.kill) && 'drawdown'].filter(Boolean).join(' and ');
      patch['strategy.rollbackDue'] = { reason: `loss_limit: ${limits} on the ${mode} row${rollbackEffects === null ? '' : '\'s trading part'}`, at: new Date(nowMs) };
    }
    if (!Object.keys(patch).length) return;
    await patchState(db, patch);
    await emitStatus(db, config, { reason: 'risk' });
    log.warn([trips.pause && trips.pause.reason, trips.kill && trips.kill.reason, patch['strategy.rollbackDue'] && patch['strategy.rollbackDue'].reason].filter(Boolean).join('; '));
  }

  // The loss limits on every tick that has a valuation (spec 5.2), on the total capital. With a band
  // book the trading part's measure runs too, on its own baselines (stage 3 spec §A8.5, Plan ruling
  // 1): only it can make a probation's rollback due. → its effects, or null without a book.
  async function lossLimits({ state, mode, portfolio, val, nowMs, hasBook = false }) {
    const limits = runtimeLimitsOf(state);
    const total = lossEffects({ capitalQuote: val.capitalQuote, portfolio, limits, nowMs });
    const rollbackEffects = hasBook ? lossEffects({ capitalQuote: val.tradingMeasureQuote, portfolio: tradingOf(portfolio), limits, nowMs }) : null;
    await applyEffects(total, { mode, nowMs, rollbackEffects });
    return rollbackEffects;
  }
```

In `rebaseline`, inside the `for (const k of kinds)` loop after `out[field] = val.capitalQuote;`:

```js
      // Stage 3 spec §A8.5: the trading part's baselines are re-baselined by the same command, at
      // the same valuation, to its own measure.
      if (out.trading) out.trading = { ...out.trading, [field]: val.tradingMeasureQuote };
```

(If the cleanup plan has made `rebaseline` answer `{ portfolio, commit }`, make this change on the portfolio it builds.)

In `src/funding/claim.js`, require `shiftTrading` from `../exec/portfolio`, and in `bookFunding`, just before `await savePortfolio(db, 'live', out);`:

```js
  // Stage 3 spec §A8.5: funding is neutral to the trading part's measure too.
  const shifted = p.trading ? shiftTrading(out, amount) : out;
```

and save `shifted` instead of `out`. (`shiftTrading` floors at 0 and leaves an unset 0 alone, as the lines above it do.)

- [ ] **Step 5: The market step**

In `src/agent/marketStep.js`:

1. Requires: add `rollTrading` to the `../exec/portfolio` import, and `const { openingTickOf } = require('../bands/ladder');`. `createMarketStep` takes `bands` beside its other parameters.

2. Step 4: mark `OURS_ADDRESS` swaps `ours` when there is no trading key (Plan ruling 18), and run detection on the new `ours` swaps:

```js
    // Stage 3 (re-review N8): a key-less paper instance may name the live trading wallet, so its swaps
    // are marked ours (their fees are left out of paper bands, their crosses reported only).
    const ourAddress = tradingAddress || config.bands.oursAddress;
```

pass `ourAddress` to `ingestSwaps`, and after the ingest `try` block:

```js
    // Step 4's detection (spec §A5.8): every new ours swap's path against own bands.
    if (newSwaps.some((x) => x.ours)) {
      try {
        await bands.detectSwaps({ swaps: newSwaps, tradingKey: Boolean(tradingAddress), nowMs });
      } catch (err) {
        log.warn(`band detection of the new swaps failed: ${err.message}`);
      }
    }
```

3. Step 6: before `const current = …`, read own liquidity, and give `current` the field:

```js
    // Own live bands in range (none in Part A) are left out of liquidity_change (spec §A6, review M18).
    let ownActiveLiquidity = 0n;
    try {
      ownActiveLiquidity = await bands.ownActiveLiquidity(read);
    } catch (err) {
      log.warn(`own active liquidity could not be read: ${err.message}`);
    }
```

and add `ownActiveLiquidity: String(ownActiveLiquidity)` to `current`.

4. Replace step 9, from the comment `// 9. Valuation at liquidation value (never at mid), and the UTC day.` through `if (!holdBaselines) await lossLimits({ state, mode, portfolio, val, nowMs });`, with:

```js
    // 9. The band book first (stage 3 spec §A6 step 9: posts due land, fills, fees), then the
    // valuation at liquidation value (never at mid) of every token the row holds, its trading
    // measure, and the UTC day. A book that cannot be valued leaves the row unvalued for up to 600 s:
    // no loss limits, and the snapshot's valuation null (spec §A8.6, Plan ruling 16).
    const found = await portfolioFor(mode, balances, nowMs);
    let portfolio = found.portfolio;
    const valued = await bands.valueBook({ mode, read, portfolio, state, nowMs });
    let val = null;
    let liquidationQuoteRaw = null;
    let tradingLiquidationQuoteRaw = null;
    let rollbackEffects = null;
    if (valued.ok) {
      portfolio = valued.portfolio;
      const tradingTokens = BigInt(portfolio.tokenRaw);
      const sell = async (amountInRaw) => (amountInRaw > 0n ? quoteExactInAt(readRpc, poolInfo, { side: 'sell', amountInRaw, blockTag: read.blockNumber }) : 0n);
      try {
        liquidationQuoteRaw = await sell(tradingTokens + valued.book.tokenRaw);
        tradingLiquidationQuoteRaw = valued.hasBook ? await sell(tradingTokens) : liquidationQuoteRaw;
      } catch (err) {
        log.warn(`valuation quote failed: ${err.message}`);
        return null;
      }
      val = valuation(portfolio, { liquidationQuoteRaw, poolInfo, book: valued.hasBook ? valued.book : null, tradingLiquidationQuoteRaw });
      // A funding send step 2 left unsettled may have landed before step 3 read the wallet: the
      // capital can then hold money funding has not booked yet (a collect, a to-trading) or lack money
      // that has left (a to-owner). Until a later tick's recovery books it, the live row's day, day
      // start and peak stay as stored (no roll, no re-baseline), and its loss limits wait: the
      // unsettled send stops every trade and send meanwhile.
      const holdBaselines = mode === 'live' && (await fundingSendUnsettled());
      let rb = null;
      if (!holdBaselines) {
        const rolled = rollDay(portfolio, { day: utcDay(nowMs), capitalQuote: val.capitalQuote });
        portfolio = rolled.portfolio;
        if (rolled.closedDay) await upsertDaily(db, mode, rolled.closedDay);
        portfolio = rollTrading(portfolio, { day: utcDay(nowMs), measureQuote: val.tradingMeasureQuote, hasBook: valued.hasBook });
        rb = await rebaseline({ state, mode, portfolio, val, nowMs });
        portfolio = rb.portfolio;
      }
      // While a live trade is pending, the wallet already shows what its fill will book when it
      // settles: the stored row keeps its own balances, and only rollDay's fields (and a re-baseline)
      // are saved, so the fill is counted once. This is also the row step 12 books onto. The same
      // while a finished trade is not yet booked (its booking failed, or step 2 could not run): step 2
      // books it onto this row on a later tick.
      if (mode === 'live' && found.stored && ((await hasPendingTrade(db, 'live')) || (await hasUnbookedTrade(db, 'live')))) {
        portfolio = {
          ...found.stored, day: portfolio.day, dayStartCapitalQuote: portfolio.dayStartCapitalQuote, peakCapitalQuote: portfolio.peakCapitalQuote, today: portfolio.today,
          ...(portfolio.trading ? { trading: portfolio.trading } : {}),
        };
      }
      lastCapital = val.capitalQuote;
      lastView = { mode, capitalQuote: val.capitalQuote, tokenValueShare: val.tokenValueShare, unrealizedQuote: val.unrealizedQuote, realizedQuote: Number(portfolio.realizedQuote) || 0 };
      // Saved before step 11: runFunding books into the stored live row, and must find this one. The
      // re-baseline's flag clears, and the band documents are written, only once the row is stored
      // (Plan ruling 5).
      await savePortfolio(db, mode, portfolio);
      if (rb) await rb.commit();
      await valued.commit();
      if (!holdBaselines) rollbackEffects = await lossLimits({ state, mode, portfolio, val, nowMs, hasBook: valued.hasBook });
    }
```

(The repo's step 9 already has `rebaseline` answering `{ portfolio, commit }` and the `rb.commit()` after the save; only the band book, `rollTrading`, the second liquidation and `rollbackEffects` are new. Keep any comment the cleanup plan added there.)

5. Step 10: the snapshot's `valuation` becomes

```js
      valuation: val ? { mode, ...val, liquidationQuoteRaw: String(liquidationQuoteRaw), bands: valued.hasBook ? bandsSnapshot(valued, val, limits.bandsMaxPct) : null } : null,
      ownActiveLiquidity: String(ownActiveLiquidity),
      lp: lpOf(read),
```

with these helpers above `createMarketStep`:

```js
// The band book on the snapshot (stage 3 spec §A6 step 10), strings for amounts.
const bandsSnapshot = (valued, val, capPct) => ({
  valueQuote: val.bandBookQuote, capPct: Number.isFinite(capPct) ? capPct : null, rho: val.rho,
  idleQuoteRaw: String(valued.book.idle.quoteRaw), idleTokenRaw: String(valued.book.idle.tokenRaw),
  positionsQuoteRaw: String(valued.book.positions.quoteRaw), positionsTokenRaw: String(valued.book.positions.tokenRaw),
  uncollectedQuoteRaw: String(valued.book.uncollected.quoteRaw), uncollectedTokenRaw: String(valued.book.uncollected.tokenRaw),
  degraded: Boolean(valued.degraded),
});
```

and, inside `createMarketStep` (it needs `poolInfo`):

```js
  // The pool's LP stage and line and the opening, for GET /api/bands (the server has no RPC).
  const lpOf = (read) => ({
    stage: read.stage ?? null, poolLpFee: read.poolLpFee ?? null, lpFee: read.lpFee ?? null, lpLineTick: read.lpLineTick ?? null,
    lpLineHeldSeconds: read.lpLineHeldSeconds ?? null, lpLineHoldSeconds: read.lpLineHoldSeconds ?? null,
    openingTick: Number.isInteger(read.seedTickUpper) ? openingTickOf(read, poolInfo) : null,
    seedLiquidity: read.seedLiquidity === undefined || read.seedLiquidity === null ? null : String(read.seedLiquidity),
  });
```

The return becomes:

```js
    return {
      read, readAt, balances, portfolio, val, effective, ref, snapshot,
      book: valued.ok ? valued.book : null, hasBook: Boolean(valued.ok && valued.hasBook), tradingLiquidationQuoteRaw, rollbackEffects, bandsUnvalued: !valued.ok,
    };
```

In `src/agent/tick.js`, pass `bands` to `createMarketStep` (Task 13 creates it; until then, create it here: `const bands = createBandRuntime({ config, db, readRpc, now, log });` beside the other parts, and call `await bands.init(info, { v1Table: strategyOf(v1.params).table });` in `init()` just before `poolInfo = info;`), and make step 12's condition `canTrade` require `m.val` (`m && m.val && !sendsBlocked && …`).

- [ ] **Step 6: Run the tests and the suite**

Run: `node --test src/market/pool.test.js src/market/anomalies.test.js src/agent/limitEffects.test.js src/funding/claim.test.js src/agent/tick.test.js src/agent/tick.strategy.test.js src/agent/tick.shadow.test.js && npm test`
Expected: PASS. The stage 1/2 agent tests run with `BANDS_MAX_PCT=0`: an empty book values exactly as before, and their rows gain no `bands` or `trading` field.

- [ ] **Step 7: Commit**

```bash
git add src/market/pool.js src/market/pool.test.js src/market/anomalies.js src/market/anomalies.test.js src/agent/marketStep.js src/agent/limitEffects.js src/agent/limitEffects.test.js src/funding/claim.js src/funding/claim.test.js src/agent/tick.js test/helpers/pool.js test/helpers/liveWorld.js
git commit -m "Stage 3A: step 9 values the band book; the trading measure keeps learning swaps-only" -m "readPool returns the LP stage and fees, the LP line, the seed and the pool checks; step 9 lands paper posts, books fills and fees, values every token with one liquidation figure, keeps the trading part's measure and baselines on every valuation with a book (R1), and leaves an unvaluable book unvalued for up to 600 s (R2); only the trading measure makes a probation's rollback due; own live liquidity is left out of liquidity_change; OURS_ADDRESS marks a live instance's swaps ours." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 13: The tick and the shadow

**Spec:** §A6 (the whole order), §A5.6 (the fit in `tick.js` and `shadow.js`), §A8.2 (re-review N1), §A5.8 (12b detection), §A9 ("No swap on a tick whose 12a moved capital", review I11). Re-review N10, N11. Plan rulings 3, 17, 25.

**Files:**
- Modify: `src/agent/tick.js` (the band runtime; steps 0, 2b, 11, 12a, 12b; `trade()`; `shadowStep`)
- Modify: `src/agent/shadow.js` (`runShadow` takes `guard`; `decide` fits and checks with it; paper fills store their path)
- Create: `src/agent/tick.bands.test.js`
- Test: `src/agent/shadow.test.js`
- Docs: README ("How it works": the band step in the tick; "Operating": paper bands on by default, `BANDS_MAX_PCT`), stage 1 terms only where the README describes the tick order

**Interfaces:**
- Consumes: everything above. `waitProposal(signal, poolRead, reason)` and `requoteProposal` (`src/engine/propose.js`); `fitToBands` (Task 5); `readPool` (Task 12).
- Produces: `runShadow({ …, guard = { known: true, why: null, bands: [] } })` (Plan ruling 25). No new exports from `tick.js`.

- [ ] **Step 1: Write the failing tests**

Create `src/agent/tick.bands.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet } = require('ethers');
const { deferredAllowlist } = require('../send/allowlist');
const { createSendContext } = require('../send/context');
const { createSendsRepo } = require('../db/sends');
const { acquireLock } = require('../db/lock');
const { getState, patchState } = require('../db/state');
const { getPortfolio } = require('../db/portfolio');
const { insertBands } = require('../db/bands');
const { bandsOf } = require('../exec/portfolio');
const { createAgent } = require('./tick');
const { startMongo, clearDatabase } = require('../../test/helpers/mongo');
const { fakeClock } = require('../../test/helpers/clock');
const { TRADING_KEY, liveWorld, liveConfig, quietLog } = require('../../test/helpers/liveWorld');

const trading = new Wallet(TRADING_KEY);
const OWNER = 'band-agent';
const traderA = '0xa11ce00000000000000000000000000000000a11';
const traderB = '0xb0b0000000000000000000000000000000000b0b';
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

// A paper agent with bands at 40% on the fake chain (mid 0.001, HYPE quote), with 1,000 HYPE and
// 400,000 tokens; its context is dry. `tick()` runs one tick, then moves the clock 5 s.
async function bandAgent({ env = {}, world = {} } = {}) {
  const clock = fakeClock(Date.parse('2026-12-03T12:00:00Z'));
  const w = liveWorld({ now: clock.now, ...world });
  const config = liveConfig({ BANDS_MAX_PCT: '40', PAPER_START_TOKEN: '400000', ...env });
  const ctx = createSendContext({ config, wallet: trading, repo: createSendsRepo(db), dryRun: true, allowlist: deferredAllowlist(), read: w.rpc, sendRpc: w.rpc, now: clock.now, sleep: clock.sleep });
  const agent = createAgent({ config, db, readRpc: w.rpc, sendCtxs: { trading: ctx, fee: null }, wallets: { trading, fee: null }, now: clock.now, sleep: clock.sleep, log: quietLog(), owner: OWNER });
  await getState(db, config);
  await acquireLock(db, OWNER, 60_000, { nowMs: clock.now() });
  const tick = async () => {
    await acquireLock(db, OWNER, 60_000, { nowMs: clock.now() });
    await agent.tick();
    clock.advance(5000);
  };
  return { clock, world: w, config, agent, tick };
}
const latestSnapshot = () => db.collection('snapshots').find().sort({ at: -1 }).limit(1).next();

test('the first tick places the ladder at 40% of capital and makes no swap; the next tick lands it; a probation then stays clear (R1)', async () => {
  const a = await bandAgent();
  await a.tick();
  const b1 = bandsOf(await getPortfolio(db, 'paper'));
  assert.ok(BigInt(b1.movedInQuoteRaw) > 0n && BigInt(b1.movedInTokenRaw) > 0n, 'both currencies moved in');
  const post = await db.collection('band_posts').findOne({ status: 'pending' });
  assert.equal(post.purpose, 'place');
  assert.equal(await db.collection('bands').countDocuments({ status: 'pending_mint' }), 6);
  assert.equal(await db.collection('decisions').countDocuments(), 0, 'no swap on a tick whose band step moved capital (review I11)');
  await a.tick();
  assert.equal(await db.collection('bands').countDocuments({ status: 'live' }), 6);
  assert.equal((await db.collection('band_posts').findOne({ id: post.id })).status, 'landed');
  const snap = await latestSnapshot();
  assert.ok(snap.valuation.bands, 'the snapshot values the book');
  const share = snap.valuation.bandBookQuote / snap.valuation.capitalQuote;
  assert.ok(share > 0.38 && share < 0.41, `the book is ${share} of capital`); // 40% placed; gas since came off the trading part
  const p = await getPortfolio(db, 'paper');
  assert.ok(Math.abs(p.trading.dayStartCapitalQuote - snap.valuation.tradingMeasureQuote) / snap.valuation.tradingMeasureQuote < 0.01, 'the trading baselines are the trading measure\'s');
  await patchState(db, { 'strategy.probation': { previousId: 'v1.0', until: new Date(a.clock.now() + 86_400_000) } });
  await a.tick();
  assert.equal((await getState(db, a.config)).strategy.rollbackDue ?? null, null, 'a probation with 40% in bands does not trip');
});

test('a buy that would reach an ask is shrunk to the room and fills; its stored path is clear of every band (spec §A5.6, §A5.8)', async () => {
  const a = await bandAgent({ world: { seedDepthQuote: 300 } });
  await patchState(db, { 'switches.bands': false });
  await a.tick();
  a.world.externalSwap({ trader: traderA, side: 'buy', quote: 150 });
  a.world.externalSwap({ trader: traderB, side: 'sell', quote: 150 });
  await a.tick();
  await a.tick();
  await patchState(db, { 'switches.bands': true });
  await a.tick(); // places: capital moves, no swap
  await a.tick(); // lands
  a.world.setMid(0.000985);
  await a.tick();
  const trade = await db.collection('trades').findOne({ mode: 'paper' });
  assert.ok(trade, 'the dip bought');
  const decision = await db.collection('decisions').findOne({ id: trade.decisionId });
  assert.ok(decision.proposal.reason.endsWith('; fit to own bands'), decision.proposal.reason);
  const check = decision.checks.find((c) => c.code === 'band_in_range');
  assert.deepEqual([check.ok, check.detail], [true, 'clear of 6 own bands']);
  assert.ok(trade.startSqrtPriceX96 && trade.endSqrtPriceX96, 'the fill stores its path');
  assert.equal(trade.selfCross, undefined);
  assert.equal((await getState(db, a.config)).bands.hold, null);
});

test('a book that cannot be valued: no valuation and no swap at first, the row values again after 600 s (spec §A8.6, R2)', async () => {
  const a = await bandAgent();
  await insertBands(db, [{ id: 99, mode: 'paper', status: 'unknown', side: 'bid', index: 0, holds: 'currency0', tickLower: 0, tickUpper: 200, liquidity: '1000', liveAt: null, removedAt: null }]);
  await a.tick();
  assert.equal((await latestSnapshot()).valuation, null);
  assert.ok((await getState(db, a.config)).bands.unvaluedSince);
  assert.equal(await db.collection('band_posts').countDocuments(), 0, 'placements are held');
  a.clock.advance(600_000);
  await a.tick();
  const snap = await latestSnapshot();
  assert.ok(snap.valuation, 'valued again, the unknown band\'s principal from its liquidity');
  assert.equal(snap.valuation.bands.degraded, true);
});
```

Append to `src/agent/shadow.test.js`:

```js
{
  test('the shadow gets the active row\'s guard and the same fit: a buy toward an ask is shrunk, not blocked (re-review N11)', async () => {
    const clock = fakeClock(START);
    const world = liveWorld({ now: clock.now, seedDepthQuote: 300 });
    const config = liveConfig({ BANDS_MAX_PCT: '40' });
    const poolInfo = world.poolInfo();
    const waitForBlock = async (minTime) => {
      if (clock.now() < minTime * 1000) clock.advance(minTime * 1000 - clock.now());
      return latestBlock(world.rpc);
    };
    const strategy = strategyWith(config);
    const first = await readPool(world.rpc, poolInfo);
    const T0 = Math.floor(first.tick / 200) * 200;
    const guard = { known: true, why: null, bands: [{ id: 1, mode: 'paper', status: 'live', tickLower: T0 - 600, tickUpper: T0 - 400 }] };
    const run = (read) => runShadow({
      db, config, poolInfo, read, readAt: clock.now(), effective: CALM, shadowStrategy: strategy, versionId: 'v1.1', startedAt: new Date(START),
      limits: { ...config.limits }, paused: false, seedBalances: null, nowMs: clock.now(), now: clock.now, readRpc: world.rpc, waitForBlock, from: null, guard,
    });
    await run(first);
    clock.advance(60_000);
    // The pool's own volume in the hour, so volume_share passes: one large swap by someone else.
    await db.collection('swaps').insertOne({ txHash: `0x${'01'.repeat(32)}`, logIndex: 0, blockNumber: 1, blockTime: Math.floor(clock.now() / 1000), side: 'buy', quote: 10000, ours: false });
    world.setMid(0.000985);
    const decision = await run(await readPool(world.rpc, poolInfo));
    assert.equal(decision.outcome, 'shadow_filled');
    assert.ok(decision.proposal.reason.endsWith('; fit to own bands'), decision.proposal.reason);
    assert.equal(decision.checks.find((c) => c.code === 'band_in_range').detail, 'clear of 1 own bands');
  });
}
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/agent/tick.bands.test.js src/agent/shadow.test.js`
Expected: FAIL (the agent does not run the band step: no post after the first tick; the shadow is not fitted).

- [ ] **Step 3: Wire the band runtime into `src/agent/tick.js`**

1. Requires: `const { createBandRuntime } = require('../bands/runtime');`, `const { fitToBands } = require('../bands/selfCross');`, `readPool` beside `resolvePool` from `../market/pool`, `requoteProposal` and `waitProposal` beside `buildProposal` from `../engine/propose`, and `strategyOf` beside `validateParams` from `../strategy/params`.

2. In `createAgent`, beside the other parts: `const bands = createBandRuntime({ config, db, readRpc, now, log });` and pass `bands` to `createMarketStep` (Task 12 may already have done both).

3. In `init()`, just before `poolInfo = info;`: `await bands.init(info, { v1Table: strategyOf(v1.params).table });` (step 0; sides read v1.0's table only, spec §A3.4).

4. In `tick()`, after the step 2 block (after `if (!recipientKnown) sendsBlocked = true;`):

```js
    // 2b. Part B books band posts whose sends settled here; a no-op in Part A.
    await bands.settle({ nowMs });
```

5. Step 11: after `const moved = await funding({ state, mode, nowMs, m, sendsBlocked });`:

```js
    // Part B's Elysium gas for the band wallet, also under pause and kill; a no-op in Part A.
    await bands.housekeeping();

    // 12a. The band step (stage 3 spec §A6): removals even with no read, at most one post. A failure is
    // logged and never stops the tick, but no swap follows it: capital may have moved.
    let bandOut = { moved: false };
    if (!stopping) {
      try {
        bandOut = await bands.step({ state, swapMode: mode, m, nowMs, blocked: sendsBlocked || settleFailed, lockOrStop });
      } catch (err) {
        if (err instanceof LockLostError) throw err;
        bandOut = { moved: true };
        log.error(`band step failed: ${err.message}; no swap this tick`);
      }
    }
```

and step 12's condition gains `!bandOut.moved` and `m.val` (review I11, Plan ruling 16):

```js
    const canTrade = m && m.val && !bandOut.moved && !sendsBlocked && !settleFailed && !paused && !rollbackDueOf(state) && !stopping && !(moved && mode === 'live') && (mode === 'paper' || ctxs.trading);
```

Update the step 12 comment: "12b. Not while paused, …, nor on a tick whose band step moved capital (the row step 12a saved would be overwritten), nor while the band book cannot be valued."

6. `trade()`: the signal is sized on the trading part (re-review N1), the proposal is fitted to own bands on a guard read now (after 12a), the checks get the guard and the trading capital, a paper fill stores its path, `applyFill` weights by the whole inventory, and a paper fill is checked for a cross. The changed parts:

```js
    let proposal;
    try {
      // The swap engine runs on the trading part (stage 3 spec §A8.2, re-review N1).
      const signal = decideSignal({ mid: read.mid, ref, totalFee: read.totalFee, capitalQuote: val.tradingCapitalQuote, tokenValueShare: val.tradingTokenValueShare, effective, engine: config.engine, limits: runtimeLimitsOf(state), strategy: strategy.view });
      proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
      if (proposal.action !== 'wait') {
        // Shrink or skip against own bands (spec §A5.6), on a guard read now: after step 12a.
        const fit = await fitToBands({
          proposal, read, poolInfo, guard: await bands.guardFor(mode), settings: config.bands, minTradeQuote: config.engine.minTradeQuote,
          requote: (amountInRaw) => requoteProposal({ rpc: readRpc, poolInfo, poolRead: read, proposal, amountInRaw, engine: config.engine }),
        });
        proposal = fit.wait ? waitProposal(proposal, read, fit.wait) : fit.proposal;
      }
    } catch (err) {
```

```js
    const checks = await checkProposal({
      db, config, poolInfo, mode, read, readAt: m.readAt, now, proposal, limits: runtimeLimitsOf(state), state, effective,
      capitalQuote: val.capitalQuote, tradingCapitalQuote: val.tradingCapitalQuote, portfolio, balances, stateTable: strategy.view.table,
      guard: await bands.guardFor(mode),
    });
    await applyEffects(checks.effects || [], { mode, nowMs, rollbackEffects: m.rollbackEffects });
```

```js
        : await paperFill({ rpc: readRpc, poolInfo, proposal, latencySec: config.paper.latencySec, waitForBlock, from: tradingAddress, readPathAt: (n) => readPool(readRpc, poolInfo, { blockTag: n }) });
```

```js
      if (once.changed && saved.status !== 'pending') {
        portfolio = mode === 'live' ? bookLive(portfolio, fill)
          : applyFill(portfolio, fill, { poolInfo, totalTokensBeforeRaw: BigInt(portfolio.tokenRaw) + (m.book ? m.book.tokenRaw : 0n) });
      }
```

and after the trade event is emitted:

```js
    // Step 12b's detection (spec §A5.8): a paper fill's stored path against own bands.
    if (saved && mode === 'paper') {
      try {
        await bands.detectFill({ mode, trade: saved, nowMs });
      } catch (err) {
        log.warn(`checking trade #${saved.id} for a self-cross failed: ${err.message}`);
      }
    }
```

This replaces Task 6's bridge (`guard: { known: true, why: null, bands: [] }`, `tradingCapitalQuote: val.capitalQuote`).

7. `shadowStep`: pass `guard: await bands.guardFor(mode)` to `runShadow` (the active row's mode's guard, spec §A5.2).

- [ ] **Step 4: The shadow's guard and fit (`src/agent/shadow.js`)**

Requires: `readPool` beside `quoteExactInAt` from `../market/pool`; `requoteProposal` and `waitProposal` beside `buildProposal`; `fitToBands` from `../bands/selfCross`. Add `const NO_BANDS = Object.freeze({ known: true, why: null, bands: Object.freeze([]) });` with the comment "Plan ruling 25: the shadow never sends; the tick always passes the active row's guard."

`decide` takes `guard`, and its proposal and checks become:

```js
    proposal = await buildProposal({ rpc: readRpc, poolInfo, poolRead: read, signal, balances, engine: config.engine });
    if (proposal.action !== 'wait') {
      // The same fit as the active version's (stage 3 spec §A5.6, re-review N11).
      const fit = await fitToBands({
        proposal, read, poolInfo, guard, settings: config.bands, minTradeQuote: config.engine.minTradeQuote,
        requote: (amountInRaw) => requoteProposal({ rpc: readRpc, poolInfo, poolRead: read, proposal, amountInRaw, engine: config.engine }),
      });
      proposal = fit.wait ? waitProposal(proposal, read, fit.wait) : fit.proposal;
    }
```

```js
  const checks = await checkProposal({
    db, config, poolInfo, mode: SHADOW, versionId, read, readAt, now, proposal, limits, state: shadowStateOf(row), effective,
    capitalQuote: val.capitalQuote, tradingCapitalQuote: val.capitalQuote, portfolio: row, balances, stateTable: strategy.table, guard,
  });
```

(the shadow's row has no band book, so its trading part is its whole capital), and its paper fill passes `readPathAt: (n) => readPool(readRpc, poolInfo, { blockTag: n })` (shadow fills are reported only, re-review N10: `bands:check` reads their paths). `runShadow` takes `guard = NO_BANDS` and passes it to `decide`.

- [ ] **Step 5: Docs**

README: in "How it works", add the band step to the tick's steps (12a before the swap; "a swap is fitted to the room the bands leave, or waits `band_room`"), and in "Operating", a paragraph: "Paper bands are on by default at `BANDS_MAX_PCT` (40%) of capital; `POST /api/operator/bands` switches them, `GET /api/bands` shows them; nothing is ever sent for a band in this build."

- [ ] **Step 6: Run the tests and the suite**

Run: `node --test src/agent/tick.bands.test.js src/agent/shadow.test.js src/agent/tick.test.js src/agent/tick.shadow.test.js src/agent/tick.strategy.test.js src/learn/replay/sameCode.test.js && npm test`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/agent/tick.js src/agent/tick.bands.test.js src/agent/shadow.js src/agent/shadow.test.js README.md
git commit -m "Stage 3A: the tick runs the band step and fits swaps to own bands" -m "init loads the band runtime with v1.0's table; step 12a places, re-centres and removes paper bands before the swap, and a tick whose band step moved capital makes no swap; the engine sizes on the trading part (re-review N1); a swap is fitted to the room its guard leaves, read after 12a, and a paper fill stores its path and is checked for a self-cross; the shadow gets the same guard and fit (N11)." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 14: Operator commands and routes

**Spec:** §A10.4, §A9 (`bands_off`, `bands_remove_all`, `pause` with `removeBands`, review M19), Decisions (D13's mapping, review M8). Plan ruling 12.

**Files:**
- Create: `src/agent/bandCommands.js`
- Create: `src/api/bands.js` (the band operator routes; Task 15 adds the read routes)
- Modify: `src/agent/commandShared.js` (`REASON_MAX`, `reasonError` move here from `commands.js`)
- Modify: `src/agent/commands.js` (`validateCommand`, `planCommand`, `applyCommands`' `bandRemoval` hook)
- Modify: `src/db/commands.js` (`COMMAND_TYPES`)
- Modify: `src/api/operator.js` (mounts the band routes)
- Modify: `src/agent/tick.js` (passes `bandRemoval` to both `applyCommands` calls)
- Test: `src/agent/commands.test.js`, new `src/api/bands.test.js`
- Docs: `docs/API.md` ("Operator routes": `POST /api/operator/bands`, `POST /api/operator/bands/remove-all`, `pause`'s `removeBands`, `PUT /api/operator/limits`' `bandsMaxPct`)

**Interfaces:**
- Consumes: `bandsStateOf` (Task 9); `bands.removeNow` (Task 11).
- Produces:
  - `src/agent/commandShared.js`: `REASON_MAX` (200), `reasonError(r) → string | null`.
  - `src/agent/bandCommands.js`: `BAND_TYPES` (`['bands_on', 'bands_off', 'bands_remove_all']`), `validateBandCommand(type, body) → { ok, body } | { ok: false, status: 400, code: 'bad_request', message }`, `planBandCommand(type, body, { state, at, by }) → { patch, result, bandRemoval? }`, `removalDue(reason, at, returnCapital)`.
  - `applyCommands({ db, config, nowMs, settleTrade, log, bandRemoval = null })`: an applied command whose plan has `bandRemoval` gets `result.removal` = the hook's answer (`'posted' | 'due' | 'nothing_to_remove'`), or `'due'` without a hook or when it throws.
  - Stored bodies: `bands_on` `{}`; `bands_off` `{ reason }`; `bands_remove_all` `{ reason }`; `pause` `{ reason, removeBands?: true }`.
  - `src/api/bands.js`: `mountBandOperator({ r, submit, HttpError })`.

- [ ] **Step 1: Write the failing tests**

Append to `src/agent/commands.test.js`:

```js
{
  const bandConfig = liveConfig({ BANDS_MAX_PCT: '40' });

  test('the band commands validate their bodies (spec §A10.4)', () => {
    assert.deepEqual(validateCommand('bands_on', { on: true }, bandConfig), { ok: true, body: {} });
    assert.deepEqual(validateCommand('bands_on', {}, bandConfig), { ok: true, body: {} });
    assert.equal(validateCommand('bands_on', { on: false }, bandConfig).ok, false);
    assert.deepEqual(validateCommand('bands_off', { on: false, reason: ' too thin ' }, bandConfig), { ok: true, body: { reason: 'too thin' } });
    assert.equal(validateCommand('bands_off', { on: false }, bandConfig).code, 'bad_request');
    assert.equal(validateCommand('bands_remove_all', { reason: 'x'.repeat(201) }, bandConfig).ok, false);
    assert.equal(validateCommand('bands_remove_all', { reason: 'x', more: 1 }, bandConfig).message, 'unknown field "more"');
    assert.deepEqual(validateCommand('pause', { reason: 'm', removeBands: true }, bandConfig), { ok: true, body: { reason: 'm', removeBands: true } });
    assert.deepEqual(validateCommand('pause', { reason: 'm', removeBands: false }, bandConfig), { ok: true, body: { reason: 'm' } });
    assert.equal(validateCommand('pause', { reason: 'm', removeBands: 'yes' }, bandConfig).ok, false);
    assert.equal(validateCommand('kill', { reason: 'm', removeBands: true }, bandConfig).ok, false, 'a kill removes the bands anyway');
  });

  test('bands_remove_all and bands_off apply under a kill, persist the removal, and post it through the tick\'s hook', async () => {
    await getState(db, bandConfig);
    await patchState(db, { kill: { reason: 'x', at: new Date(NOW), by: 'operator' } });
    await insertCommand(db, { type: 'bands_remove_all', body: { reason: 'checking' }, by: 'ab12cd34' });
    const asked = [];
    const [done] = await applyCommands({ db, config: bandConfig, nowMs: NOW, bandRemoval: async (reason) => { asked.push(reason); return 'posted'; } });
    assert.deepEqual([done.status, done.result], ['applied', { removal: 'posted' }]);
    assert.deepEqual(asked, ['bands_remove_all']);
    const s = await getState(db, bandConfig);
    assert.deepEqual([s.bands.hold.reason, s.bands.hold.by, s.bands.removeDue.reason], ['bands_remove_all', 'operator', 'bands_remove_all']);
    await insertCommand(db, { type: 'bands_off', body: { reason: 'off' }, by: 'ab12cd34' });
    const [off] = await applyCommands({ db, config: bandConfig, nowMs: NOW });
    assert.deepEqual(off.result, { removal: 'due' }, 'without the hook the removal stays due');
    const s2 = await getState(db, bandConfig);
    assert.deepEqual([s2.switches.bands, s2.bands.removeDue.reason, s2.bands.removeDue.returnCapital], [false, 'bands_off', true]);
  });

  test('bands_on switches paper bands on and clears the hold, naming what it cleared', async () => {
    await getState(db, bandConfig);
    await patchState(db, { 'switches.bands': false, 'bands.hold': { reason: 'self_cross', at: new Date(NOW), by: 'agent' } });
    await insertCommand(db, { type: 'bands_on', body: {}, by: 'ab12cd34' });
    const [on] = await applyCommands({ db, config: bandConfig, nowMs: NOW });
    assert.deepEqual(on.result, { cleared: ['bands_off', 'self_cross'] });
    const s = await getState(db, bandConfig);
    assert.deepEqual([s.switches.bands, s.bands.hold], [true, null]);
  });

  test('a pause with removeBands persists the removal (review M19); a hook that throws leaves it due', async () => {
    await getState(db, bandConfig);
    await insertCommand(db, { type: 'pause', body: { reason: 'm', removeBands: true }, by: 'ab12cd34' });
    const [p] = await applyCommands({ db, config: bandConfig, nowMs: NOW, log: quietLog(), bandRemoval: async () => { throw new Error('db down'); } });
    assert.deepEqual(p.result, { paused: true, removal: 'due' });
    assert.equal((await getState(db, bandConfig)).bands.removeDue.reason, 'operator_pause');
  });

  test('the learner cannot send a band command', async () => {
    await getState(db, bandConfig);
    await insertCommand(db, { type: 'bands_off', body: { reason: 'x' }, by: 'learner' });
    const [r] = await applyCommands({ db, config: bandConfig, nowMs: NOW });
    assert.deepEqual([r.status, r.result.code], ['rejected', 'operator_only']);
  });
}
```

Create `src/api/bands.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('./app');
const { ensureIndexes } = require('../db/index');
const { listCommands } = require('../db/commands');
const { startMongo } = require('../../test/helpers/mongo');
const { listen, request } = require('../../test/helpers/http');
const { seedApi, NOW } = require('../../test/helpers/apiSeed');
const { liveConfig } = require('../../test/helpers/liveWorld');

const KEY = 'operator-test-key-0123456789';
let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.after(async () => { await mongo.stop(); });

async function withApp(env, fn, seed = async () => {}) {
  const config = liveConfig({ OPERATOR_API_KEY: KEY, BANDS_MAX_PCT: '40', ...env });
  await db.dropDatabase();
  await ensureIndexes(db);
  await seedApi(db, config);
  await seed(config);
  const server = await listen(createApp({ db, config, now: () => NOW }));
  const op = (method, p, body) => request(server.base, `/api/operator${p}`, { method, body, headers: { 'x-api-key': KEY } });
  const get = (p) => request(server.base, `/api${p}`);
  try { return await fn({ op, get, config }); } finally { await server.close(); }
}

test('POST /api/operator/bands stores bands_on or bands_off; remove-all stores bands_remove_all; bandsMaxPct is a limit (spec §A10.4)', async () => {
  await withApp({}, async ({ op }) => {
    assert.equal((await op('POST', '/bands', { on: true })).status, 202);
    assert.equal((await op('POST', '/bands', { on: false, reason: 'thin pool' })).status, 202);
    assert.equal((await op('POST', '/bands/remove-all', { reason: 'checking' })).status, 202);
    assert.equal((await op('PUT', '/limits', { bandsMaxPct: 25 })).status, 202);
    assert.equal((await op('POST', '/pause', { reason: 'm', removeBands: true })).status, 202);
    const rows = (await listCommands(db, { limit: 10 })).sort((a, b) => a.id - b.id);
    assert.deepEqual(rows.map((c) => [c.type, c.body]), [
      ['bands_on', {}], ['bands_off', { reason: 'thin pool' }], ['bands_remove_all', { reason: 'checking' }], ['limits', { bandsMaxPct: 25 }], ['pause', { reason: 'm', removeBands: true }],
    ]);
    const bad = await op('POST', '/bands', { reason: 'x' });
    assert.deepEqual([bad.status, bad.body.error.message], [400, 'on: true or false']);
    assert.equal((await op('POST', '/bands', { on: false })).status, 400, 'bands_off needs a reason');
    assert.equal((await op('POST', '/bands/remove-all', {})).status, 400);
    const over = await op('PUT', '/limits', { bandsMaxPct: 61 });
    assert.deepEqual([over.status, over.body.error.code, over.body.error.ceiling], [422, 'above_ceiling', 60]);
  });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/agent/commands.test.js src/api/bands.test.js`
Expected: FAIL (`unknown command "bands_on"`; the routes are 404).

- [ ] **Step 3: Write the band commands**

Move `REASON_MAX` and `reasonError` from `src/agent/commands.js` to `src/agent/commandShared.js` exactly as they are (with their comment), export them there, and import them in `commands.js`: `bandCommands.js` needs the same rule, and cannot require `commands.js` (which requires it).

Create `src/agent/bandCommands.js`:

```js
'use strict';
const { reasonError } = require('./commandShared');
const { bandsStateOf } = require('../bands/state');

// The band commands (stage 3 spec §A10.4), validated and planned for commands.js: bands_on and
// bands_off (POST /api/operator/bands), bands_remove_all (POST /api/operator/bands/remove-all). They
// apply under a kill. A plan that removes the bands names the removal in `bandRemoval`, and
// applyCommands asks the tick to post it at once (Plan ruling 12); the removal is persisted in
// state.bands.removeDue first, so it is done whatever happens next.

const BAND_TYPES = Object.freeze(['bands_on', 'bands_off', 'bands_remove_all']);
const bad = (message) => ({ ok: false, status: 400, code: 'bad_request', message });
const extraKey = (b, keys) => Object.keys(b).find((k) => !keys.includes(k));

function validateBandCommand(type, b) {
  if (type === 'bands_on') {
    const extra = extraKey(b, ['on']);
    if (extra) return bad(`unknown field "${extra}"`);
    if (b.on !== undefined && b.on !== true) return bad('on: true turns paper bands on');
    return { ok: true, body: {} };
  }
  const extra = extraKey(b, type === 'bands_off' ? ['on', 'reason'] : ['reason']);
  if (extra) return bad(`unknown field "${extra}"`);
  if (type === 'bands_off' && b.on !== undefined && b.on !== false) return bad('on: false turns paper bands off');
  const why = reasonError(b.reason);
  if (why) return bad(why);
  return { ok: true, body: { reason: b.reason.trim() } };
}

// A removal due (spec §A9): why, when, and whether the capital goes back once nothing is counted.
const removalDue = (reason, at, returnCapital) => ({ reason, at, alertedAt: null, returnCapital });

// What a band command does to the state. bands_on clears the switch and any hold (listed in
// `cleared`); bands_off switches bands off and removes them, returning the capital; bands_remove_all
// removes them, keeps the capital, and holds placements until bands_on.
function planBandCommand(type, body, { state, at, by }) {
  const bs = bandsStateOf(state);
  if (type === 'bands_on') {
    const cleared = [];
    if (!bs.on) cleared.push('bands_off');
    if (bs.hold) cleared.push(bs.hold.reason);
    return { patch: { 'switches.bands': true, 'bands.hold': null }, result: { cleared } };
  }
  if (type === 'bands_off') {
    return { patch: { 'switches.bands': false, 'bands.removeDue': removalDue('bands_off', at, true) }, result: {}, bandRemoval: 'bands_off' };
  }
  return {
    patch: { 'bands.hold': { reason: 'bands_remove_all', at, by }, 'bands.removeDue': removalDue('bands_remove_all', at, false) },
    result: {}, bandRemoval: 'bands_remove_all',
  };
}

module.exports = { BAND_TYPES, validateBandCommand, planBandCommand, removalDue };
```

In `src/agent/commands.js`:

1. Require `{ BAND_TYPES, validateBandCommand, planBandCommand, removalDue }` from `./bandCommands`, and `REASON_MAX`, `reasonError` from `./commandShared`.

2. In `validateCommand`, before the `switch`: `if (BAND_TYPES.includes(type)) return validateBandCommand(type, b);`, and the `pause`/`kill` case becomes:

```js
    case 'pause':
    case 'kill': {
      // Stage 3 spec §A10.4: a pause may also remove the bands; a kill removes them anyway.
      const extra = onlyKeys(b, type === 'pause' ? ['reason', 'removeBands'] : ['reason']);
      if (extra) return bad(`unknown field "${extra}"`);
      const why = reasonError(b.reason);
      if (why) return bad(why);
      if (b.removeBands !== undefined && typeof b.removeBands !== 'boolean') return bad('removeBands: true or false');
      return { ok: true, body: { reason: b.reason.trim(), ...(b.removeBands === true ? { removeBands: true } : {}) } };
    }
```

3. In `planCommand`, right after `const at = new Date(nowMs);`: `if (BAND_TYPES.includes(cmd.type)) return planBandCommand(cmd.type, v.body, { state, at, by: actor(cmd.by) });`, and the `pause` case becomes:

```js
    case 'pause': {
      const patch = { 'pauses.operator': { reason: v.body.reason, at, until: null } };
      if (!v.body.removeBands) return { patch, result: { paused: true } };
      // Review M19: the removal is persisted with the pause.
      return { patch: { ...patch, 'bands.removeDue': removalDue('operator_pause', at, false) }, result: { paused: true }, bandRemoval: 'operator_pause' };
    }
```

4. `applyCommands` takes `bandRemoval = null`, and where it writes an applied plan:

```js
    if (!out.reject) {
      await writePlan(db, keepRollbackDue(out, cmd.type, state));
      status = 'applied';
      result = out.result;
      // Plan ruling 12: a removal the command asks for is posted at once when the tick can.
      if (out.bandRemoval) result = { ...result, removal: await removalOf(out.bandRemoval) };
    }
```

with, at the top of `applyCommands`:

```js
  const removalOf = async (reason) => {
    if (!bandRemoval) return 'due';
    try {
      return await bandRemoval(reason);
    } catch (err) {
      if (log) log.warn(`posting the band removal (${reason}) failed: ${err.message}; it stays due`);
      return 'due';
    }
  };
```

In `src/db/commands.js`, add `'bands_on', 'bands_off', 'bands_remove_all',` to `COMMAND_TYPES` (with a comment naming stage 3 spec §A10.4).

In `src/agent/tick.js`, both `applyCommands` calls (step 1 in `tick()` and in `startUp()`) gain `bandRemoval: (reason) => bands.removeNow({ reason, nowMs: now() })`.

- [ ] **Step 4: The operator routes**

Create `src/api/bands.js`:

```js
'use strict';

// The band routes (stage 3 spec §A10): the operator's here; GET /api/bands and /api/bands/posts are
// added by mountBands (Task 15). This file does not require public.js (which mounts it): its
// helpers come in.

// POST /api/operator/bands: { "on": true } is bands_on, { "on": false, "reason": "…" } is bands_off.
// POST /api/operator/bands/remove-all: bands_remove_all.
function mountBandOperator({ r, submit, HttpError }) {
  r.post('/bands', (req, res, next) => {
    const b = req.body;
    const on = b !== null && typeof b === 'object' && !Array.isArray(b) ? b.on : undefined;
    if (on !== true && on !== false) return next(new HttpError(400, 'bad_request', 'on: true or false'));
    return submit(on ? 'bands_on' : 'bands_off')(req, res, next);
  });
  r.post('/bands/remove-all', submit('bands_remove_all'));
}

module.exports = { mountBandOperator };
```

In `src/api/operator.js`, require it and call `mountBandOperator({ r, submit, HttpError });` after the trade-settle route.

- [ ] **Step 5: Docs**

In `docs/API.md` "Operator routes", add `### POST /api/operator/bands` (body `{ "on": true }`, or `{ "on": false, "reason": "…" }` with the reason required, 1 to 200 characters; the command's result is `{ "cleared": [...] }` for bands_on, `{ "removal": "posted" | "due" | "nothing_to_remove" }` for bands_off; bands_off removes every band and returns the capital, which waits under a kill) and `### POST /api/operator/bands/remove-all` (body `{ "reason": "…" }`; removes every band, keeps the capital, and holds placements until bands_on). Under `pause`, document `removeBands` (optional boolean: also removes every band, persisted). Under `PUT /api/operator/limits`, add `bandsMaxPct` with its 422 `above_ceiling` past `BANDS_MAX_PCT_CEILING`. Note that commands apply under a kill.

- [ ] **Step 6: Run the tests and the suite**

Run: `node --test src/agent/commands.test.js src/api/bands.test.js src/api/operator.test.js && npm test`
Expected: PASS.

- [ ] **Step 7: Commit**

```bash
git add src/agent/bandCommands.js src/agent/commandShared.js src/agent/commands.js src/agent/commands.test.js src/db/commands.js src/api/bands.js src/api/bands.test.js src/api/operator.js src/agent/tick.js docs/API.md
git commit -m "Stage 3A: the operator's band commands" -m "bands_on, bands_off and bands_remove_all (POST /api/operator/bands and /bands/remove-all), and pause with removeBands: each removal is persisted in state.bands.removeDue and posted at once through the tick's hook, answering posted, due or nothing_to_remove; bands_on clears the switch and any hold; they apply under a kill and are the operator's alone." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 15: Read routes, status, P&L, performance, limits, events

**Spec:** §A10.1, §A10.2, §A10.3, §A7.5 (`paper_bias`). Plan rulings 13, 14, 15.

**Files:**
- Modify: `src/api/bands.js` (`bandsView`, `postView`, `bandsPerformance`, `mountBands`)
- Modify: `src/api/public.js` (mounts the read routes; `/pnl` passes the cap)
- Modify: `src/api/serialize.js` (`statusView`'s `bands`, `PAPER_BIAS`, `pnlView`'s `tradingCapitalQuote`, `bands`, `valuationMethod`, `performanceView`'s `bands`, `eventView`'s band events)
- Modify: `src/api/learning.js` (`/performance` adds the band block)
- Test: `src/api/bands.test.js`, and the existing tests that pin `statusView`, `pnlView`, `paper_bias` or `performanceView` whole (add the new fields)
- Docs: `docs/API.md`

**Interfaces:**
- Consumes: Tasks 7, 9, 12 (snapshot fields `lp`, `valuation.bands`, `valuation.tradingCapitalQuote`, `state.bands.summary`).
- Produces (`src/api/bands.js`): `bandsView({ config, state, snapshot, portfolio, bands, pending, pool, swapMode })`, `postView(post)`, `bandsPerformance(db, { mode, fromSec, toSec, pool })`, `mountBands({ get, db, config, kit })`.
- Produces (`src/api/serialize.js`): `bandsStatus(state)`, `bandEventView(type, data)`, `pnlView(p, { mode, pool, snapshot, bandsMaxPct = null })`, `performanceView({ …, bands = null })`.

- [ ] **Step 1: Write the failing tests**

Append to `src/api/bands.test.js`:

```js
{
  const fs = require('node:fs');
  const path = require('node:path');
  const { patchState } = require('../db/state');
  const { insertSnapshot } = require('../db/market');
  const { savePortfolio } = require('../db/portfolio');
  const { insertBands, insertPost, insertBandFills } = require('../db/bands');
  const { newPortfolio, bandsOf } = require('../exec/portfolio');
  const { eventView } = require('./serialize');
  const { POOL } = require('../../test/helpers/apiSeed');

  const E18 = 10n ** 18n;
  const T = Math.floor(NOW / 1000);
  const mark = { sqrtPriceX96: '1', quoteRaw: '6666599999999999999', tokenRaw: '0', feesQuoteRaw: '2100000000000000', feesTokenRaw: '0' };
  async function seedBands() {
    await patchState(db, {
      'bands.summary': { mode: 'paper', why: null, count: 2, pending: 1, lpStage: 4, lpStageName: 'LpActive', at: new Date(NOW) },
      'bands.ladder': { id: 12, mode: 'paper', centreTick: 105000, decidedAt: new Date(NOW - 10_000), landedAt: new Date(NOW - 7000), returnPending: false },
      'bands.lastPostAt': new Date(NOW - 10_000),
    });
    await insertSnapshot(db, {
      at: new Date(NOW), blockNumber: 1, blockTime: T, mid: 0.0000275, tick: 105004, activeLiquidity: '1', ownActiveLiquidity: '0',
      lp: { stage: 4, poolLpFee: 3000, lpFee: 3000, lpLineTick: 120200, lpLineHeldSeconds: 600, lpLineHoldSeconds: 600, openingTick: 169800, seedLiquidity: '205600513195795932137885' },
      valuation: {
        mode: 'paper', capitalQuote: 100.4, tokenValueShare: 0.3, unrealizedQuote: 0, tradingCapitalQuote: 60.55, tradingTokenValueShare: 0.2, bandBookQuote: 39.85, rho: 0.0000267, tradingMeasureQuote: 60.5,
        liquidationQuoteRaw: '1', bands: { valueQuote: 39.85, capPct: 40, rho: 0.0000267, idleQuoteRaw: '13000000000000000', idleTokenRaw: '0', positionsQuoteRaw: '1', positionsTokenRaw: '1', uncollectedQuoteRaw: '2100000000000000', uncollectedTokenRaw: '0', degraded: false },
      },
    });
    const row = newPortfolio({ startQuoteRaw: 60n * E18, day: '2026-12-01' });
    await savePortfolio(db, 'paper', { ...row, bands: { ...bandsOf({}), quoteRaw: '13000000000000000', feesQuoteRaw: (41n * 10n ** 16n).toString(), gasWei: '4100000000000000', fills: 31, marks: { 74: mark } } });
    await insertBands(db, [
      { id: 71, mode: 'paper', ladderId: 12, side: 'ask', index: 0, tickLower: 104400, tickUpper: 104600, liquidity: '130290000000000000000000', holds: 'currency1', amountRaw: (242072n * E18).toString(), status: 'pending_mint', liveAt: null, removedAt: null },
      { id: 74, mode: 'paper', ladderId: 12, side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, liquidity: '131530000000000000000000', holds: 'currency0', amountRaw: '6666600000000000000', status: 'live', liveAt: new Date(NOW - 7000), removedAt: null },
      { id: 60, mode: 'paper', ladderId: 11, side: 'bid', index: 0, tickLower: 105400, tickUpper: 105600, liquidity: '1', holds: 'currency0', amountRaw: '1', status: 'removed', liveAt: new Date(NOW - 90_000), removedAt: new Date(NOW - 7000) },
    ]);
    await insertPost(db, { id: 5, mode: 'paper', purpose: 'place', status: 'landed', reason: 'no_bands', bandsIn: [74], bandsOut: [], ladderId: 12, decidedAt: new Date(NOW - 10_000), landsAt: T - 7, gasWei: '260000000000000', resolvedAt: new Date(NOW - 5000), raw: '0xdeadbeef', budget: { capitalQuote: 100, bandsMaxPct: 40, placedQuote: 39.9 } });
    await insertPost(db, { id: 6, mode: 'paper', purpose: 'place', status: 'pending', reason: 'sides', bandsIn: [71], bandsOut: [], ladderId: 12, decidedAt: new Date(NOW - 1000), landsAt: T + 2 });
    await insertBandFills(db, [{ id: 1, mode: 'paper', bandId: 74, side: 'buy', tokenRaw: '1', quoteRaw: (2n * E18).toString(), blockTime: T - 3, at: new Date(NOW) }]);
  }

  test('GET /api/bands: the mode, settings, pool, ladder, counted bands with holdings at the last valuation, the book, pending posts (spec §A10.1)', async () => {
    await withApp({}, async ({ get }) => {
      const r = await get('/bands');
      assert.equal(r.status, 200);
      const v = r.body;
      assert.deepEqual([v.mode, v.why, v.switches.bands], ['paper', null, true]);
      assert.deepEqual([v.settings.count, v.settings.maxPct, v.settings.maxPctCeiling], [3, 40, 60]);
      assert.deepEqual([v.pool.tick, v.pool.tickSpacing, v.pool.lpStage, v.pool.lpStageName, v.pool.lpFeeOn, v.pool.lpFeePips, v.pool.openingTick], [105004, 200, 4, 'LpActive', true, 3000, 169800]);
      assert.deepEqual([v.ladder.id, v.ladder.centreTick, v.ladder.nextRecentreAfter], [12, 105000, new Date(NOW - 10_000 + 300_000).toISOString()]);
      assert.deepEqual(v.bands.map((b) => [b.id, b.status]), [[71, 'pending_mint'], [74, 'live']], 'only counted bands');
      const bid = v.bands.find((b) => b.id === 74);
      assert.deepEqual(bid.holdings, { quote: '6.666599999999999999', quoteRaw: '6666599999999999999', token: '0.0', tokenRaw: '0' });
      assert.equal(bid.uncollectedFees.quoteRaw, '2100000000000000');
      assert.ok(Number(bid.priceLower) < Number(bid.priceUpper));
      assert.equal(bid.convertedPct, 0);
      assert.equal(bid.placedAt, new Date(NOW - 7000).toISOString());
      assert.deepEqual([v.book.valueQuote, v.book.capitalQuote, v.book.sharePct, v.book.capPct], [39.85, 100.4, 39.69, 40]);
      assert.equal(v.book.idle.quoteRaw, '13000000000000000');
      assert.equal(v.book.fees.collectedQuote, '0.41');
      assert.deepEqual(v.pending.map((p) => [p.id, p.purpose, p.status]), [[6, 'place', 'pending']]);
      assert.deepEqual([v.removeDue, v.hold, v.unvaluedSince], [null, null, null]);
    }, seedBands);
  });

  test('GET /api/bands/posts pages the posts newest first, by mode, never with raw bytes', async () => {
    await withApp({}, async ({ get }) => {
      const r = await get('/bands/posts?mode=paper&limit=1');
      assert.equal(r.status, 200);
      assert.deepEqual([r.body.items.map((p) => p.id), r.body.next], [[6], 6]);
      const older = await get('/bands/posts?before=6');
      const p5 = older.body.items[0];
      assert.deepEqual([p5.id, p5.status, p5.gasHype, p5.landsAt], [5, 'landed', '0.00026', new Date((T - 7) * 1000).toISOString()]);
      assert.equal(JSON.stringify(older.body).includes('deadbeef'), false);
      assert.equal((await get('/bands/posts?mode=shadow')).status, 400);
    }, seedBands);
  });

  test('status, P&L, performance and limits show the bands (spec §A10.2)', async () => {
    await withApp({}, async ({ get }) => {
      const s = (await get('/status')).body;
      assert.deepEqual(s.bands, { mode: 'paper', why: null, count: 2, pending: 1, lpStage: 4, lpStageName: 'LpActive', removeDue: null, hold: null, unvaluedSince: null });
      assert.ok(s.paper_bias.includes('Paper bands are filled by the real pool\'s recorded trades but do not move it'));
      const p = (await get('/pnl?mode=paper')).body;
      assert.equal(p.tradingCapitalQuote, 60.55);
      assert.equal(p.valuationMethod, 'router_quote');
      assert.deepEqual([p.bands.valueQuote, p.bands.sharePct, p.bands.capPct, p.bands.fills, p.bands.gasHype], [39.85, 39.69, 40, 31, '0.0041']);
      const perf = (await get('/performance?mode=paper')).body;
      assert.deepEqual([perf.bands.fills, perf.bands.buys, perf.bands.sells, perf.bands.volumeQuote], [1, 1, 0, 2]);
      assert.deepEqual(perf.bands.posts, { landed: 1, reverted: 0, dropped: 0 });
      assert.equal(perf.bands.fees.quote, '0.41');
      const lim = (await get('/limits')).body.limits.bandsMaxPct;
      assert.deepEqual([lim.value, lim.ceiling, lim.ceilingEnv], [40, 60, 'BANDS_MAX_PCT_CEILING']);
    }, seedBands);
  });

  test('the band events have public views; nothing else of their data is sent (spec §A10.3)', () => {
    const brief = { id: 74, side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, status: 'live', secret: 'x' };
    const view = (type, data) => eventView({ seq: 1, type, data }, { config: liveConfig(), pool: POOL, nowMs: NOW }).data;
    assert.deepEqual(view('band_placed', { mode: 'paper', postId: 5, purpose: 'place', ladderId: 12, bands: [brief] }),
      { mode: 'paper', postId: 5, purpose: 'place', ladderId: 12, bands: [{ id: 74, side: 'bid', index: 0, tickLower: 105600, tickUpper: 105800, status: 'live' }] });
    assert.deepEqual(view('band_removed', { mode: 'paper', postId: null, reason: 'live_swaps', bands: [] }), { mode: 'paper', postId: null, reason: 'live_swaps', bands: [] });
    assert.deepEqual(view('band_converted', { mode: 'paper', band: brief }).band.id, 74);
    assert.deepEqual(view('band_post_failed', { mode: 'paper', postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true }),
      { mode: 'paper', postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true });
    assert.deepEqual(view('band_self_cross', { mode: 'paper', tradeId: 9, txHash: null, startTick: 105500, endTick: 105700, bandIds: [74] }),
      { mode: 'paper', tradeId: 9, txHash: null, startTick: 105500, endTick: 105700, bandIds: [74] });
  });

  test('docs/API.md\'s GET /api/bands example has the shape the route serves', async () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', '..', 'docs', 'API.md'), 'utf8').replace(/\r\n/g, '\n');
    const at = doc.indexOf('\n### `GET /api/bands`\n');
    assert.ok(at >= 0, 'docs/API.md has a "### `GET /api/bands`" section');
    const example = JSON.parse(doc.slice(at).match(/```json\n([\s\S]*?)\n```/)[1]);
    const keys = (x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.keys(x).sort() : null);
    await withApp({}, async ({ get }) => {
      const real = (await get('/bands')).body;
      assert.deepEqual(keys(real), keys(example));
      for (const k of ['settings', 'pool', 'ladder', 'book']) assert.deepEqual(keys(real[k]), keys(example[k]), k);
      assert.deepEqual(keys(real.bands[1]), keys(example.bands[0]), 'a band');
      assert.deepEqual(keys(real.book.idle), keys(example.book.idle));
      assert.deepEqual(keys(real.book.fees), keys(example.book.fees));
    }, seedBands);
  });
}
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test src/api/bands.test.js`
Expected: FAIL (`GET /api/bands` is 404; no `bands` on status).

- [ ] **Step 3: The views and routes in `src/api/bands.js`**

Add to `src/api/bands.js`:

```js
const { formatUnits } = require('ethers');
const { sqrtAtTick } = require('../market/v4math');
const { midFromSqrt } = require('../market/price');
const { bandsOf } = require('../exec/portfolio');
const { bandsStateOf, bandModeOf } = require('../bands/state');
const { settingsView, lpStageName, TICK_SPACING } = require('../bands/settings');
const { getPortfolio } = require('../db/portfolio');
const { latestSnapshot } = require('../db/market');
const { countedBands, pendingPost, postsPage } = require('../db/bands');
const { safeError } = require('./serialize');

const iso = (d) => (d === null || d === undefined ? null : new Date(d).toISOString());
const human = (raw, decimals) => (raw === null || raw === undefined || !Number.isInteger(decimals) ? null : formatUnits(BigInt(raw), decimals));
const whole = (raw, decimals) => Number(formatUnits(BigInt(raw ?? 0), decimals));
const amounts = (quoteRaw, tokenRaw, pool) => ({
  quote: human(quoteRaw ?? '0', pool && pool.quoteDecimals), quoteRaw: String(quoteRaw ?? '0'),
  token: human(tokenRaw ?? '0', pool && pool.tokenDecimals), tokenRaw: String(tokenRaw ?? '0'),
});
// A price as the API shows a band's edges: 4 significant digits, never in exponent form.
function priceText(x) {
  if (!Number.isFinite(x)) return null;
  const s = x.toPrecision(4);
  return /e/.test(s) ? x.toFixed(20).replace(/0+$/, '') : s;
}

// One counted band: its edges as prices, its holdings and uncollected fees as of the row's last
// valuation (the mark; a band not yet live holds its amount), its value with tokens at rho, and how
// much of its own currency has converted.
function bandView(b, { mark, rho, pool }) {
  const qd = pool ? pool.quoteDecimals : 18;
  const td = pool ? pool.tokenDecimals : 18;
  const tokenHeld = pool ? b.holds === (pool.quoteIsCurrency0 ? 'currency1' : 'currency0') : b.side === 'ask';
  const held = mark ? { quoteRaw: mark.quoteRaw, tokenRaw: mark.tokenRaw } : tokenHeld ? { quoteRaw: '0', tokenRaw: b.amountRaw } : { quoteRaw: b.amountRaw, tokenRaw: '0' };
  const fees = mark ? { quoteRaw: mark.feesQuoteRaw, tokenRaw: mark.feesTokenRaw } : { quoteRaw: '0', tokenRaw: '0' };
  const edges = pool ? [midFromSqrt(sqrtAtTick(b.tickLower), pool), midFromSqrt(sqrtAtTick(b.tickUpper), pool)] : [NaN, NaN];
  const placed = BigInt(b.amountRaw || '0');
  const left = BigInt((tokenHeld ? held.tokenRaw : held.quoteRaw) || '0');
  const convertedPct = placed > 0n && left < placed ? Math.min(100, Number(((placed - left) * 10000n) / placed) / 100) : 0;
  return {
    id: b.id, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper,
    priceLower: priceText(Math.min(...edges)), priceUpper: priceText(Math.max(...edges)), status: b.status, tokenId: b.tokenId ?? null,
    liquidity: String(b.liquidity), holdings: amounts(held.quoteRaw, held.tokenRaw, pool), uncollectedFees: amounts(fees.quoteRaw, fees.tokenRaw, pool),
    valueQuote: whole(held.quoteRaw, qd) + whole(held.tokenRaw, td) * (Number(rho) || 0), convertedPct: Math.round(convertedPct * 100) / 100, placedAt: iso(b.liveAt),
  };
}

// A band post as GET /api/bands/posts shows it: never its raw bytes.
const postView = (p) => ({
  id: p.id, mode: p.mode, purpose: p.purpose, status: p.status, reason: safeError(p.reason ?? null), revert: safeError(p.revert ?? null),
  ladderId: p.ladderId ?? null, bandsIn: p.bandsIn || [], bandsOut: p.bandsOut || [], decidedAt: iso(p.decidedAt),
  landsAt: Number.isFinite(p.landsAt) ? iso(p.landsAt * 1000) : null, resolvedAt: iso(p.resolvedAt),
  gasWei: p.gasWei ?? null, gasHype: p.gasWei ? formatUnits(BigInt(p.gasWei), 18) : null, txHash: p.txHash ?? null, nonce: p.nonce ?? null,
  error: safeError(p.error ?? null),
});

// GET /api/bands (spec §A10.1), from the database: the server has no runtime (Plan ruling 13).
function bandsView({ config, state, snapshot, portfolio, bands, pending, pool, swapMode }) {
  const s = state || {};
  const bs = bandsStateOf(s);
  const band = bs.summary ? { mode: bs.summary.mode, why: bs.summary.why } : bandModeOf({ state: s, swapMode, poolCheck: null });
  const lp = (snapshot && snapshot.lp) || {};
  const v = snapshot && snapshot.valuation && snapshot.valuation.mode === 'paper' ? snapshot.valuation : null;
  const vb = v && v.bands ? v.bands : null;
  const rho = vb ? vb.rho : null;
  const b = portfolio ? bandsOf(portfolio) : bandsOf({});
  const limits = s.limits || {};
  const stage = Number.isInteger(lp.stage) ? lp.stage : null;
  const qd = pool ? pool.quoteDecimals : 18;
  const td = pool ? pool.tokenDecimals : 18;
  const ladder = bs.ladder;
  return {
    mode: band.mode,
    why: band.why,
    switches: { bands: bs.on },
    settings: settingsView(config, limits),
    pool: {
      tick: snapshot ? snapshot.tick : null, tickSpacing: TICK_SPACING, lpStage: stage, lpStageName: lpStageName(stage), lpFeeOn: Number(lp.poolLpFee) > 0,
      lpFeePips: lp.lpFee ?? null, lpLineTick: lp.lpLineTick ?? null, lpLineHeldSeconds: lp.lpLineHeldSeconds ?? null, lpLineHoldSeconds: lp.lpLineHoldSeconds ?? null,
      openingTick: lp.openingTick ?? null,
    },
    ladder: ladder ? {
      id: ladder.id, centreTick: ladder.centreTick, decidedAt: iso(ladder.decidedAt), landedAt: iso(ladder.landedAt),
      nextRecentreAfter: bs.lastPostAt ? iso(new Date(bs.lastPostAt).getTime() + config.bands.minRecentreSec * 1000) : null,
    } : null,
    bands: bands.map((x) => bandView(x, { mark: b.marks[String(x.id)] || null, rho, pool })),
    book: {
      valueQuote: vb ? vb.valueQuote : null,
      capitalQuote: v ? v.capitalQuote : null,
      sharePct: vb && v.capitalQuote > 0 ? Math.round((vb.valueQuote / v.capitalQuote) * 10000) / 100 : null,
      capPct: Number.isFinite(limits.bandsMaxPct) ? limits.bandsMaxPct : null,
      idle: amounts(b.quoteRaw, b.tokenRaw, pool),
      fees: {
        collectedQuote: human(b.feesQuoteRaw, qd), collectedToken: human(b.feesTokenRaw, td),
        uncollectedValueQuote: vb ? whole(vb.uncollectedQuoteRaw, qd) + whole(vb.uncollectedTokenRaw, td) * (Number(rho) || 0) : null,
      },
    },
    pending: pending ? [postView(pending)] : [],
    removeDue: bs.removeDue ? { reason: safeError(bs.removeDue.reason), at: iso(bs.removeDue.at) } : null,
    hold: bs.hold ? { reason: safeError(bs.hold.reason), at: iso(bs.hold.at), by: bs.hold.by === 'agent' ? 'agent' : 'operator' } : null,
    unvaluedSince: iso(bs.unvaluedSince),
  };
}

// GET /api/performance's `bands` (spec §A10.2, Plan ruling 14): fills, posts, re-centres, removals,
// crosses and fitted or skipped swaps in the window; fees as the row's totals since its book started.
async function bandsPerformance(db, { mode, fromSec, toSec, pool }) {
  const qd = pool ? pool.quoteDecimals : 18;
  const td = pool ? pool.tokenDecimals : 18;
  const from = new Date(fromSec * 1000);
  const to = new Date(toSec * 1000);
  const NO_ID = { _id: 0 };
  const [fills, posts, crosses, decisions, portfolio, snapshot] = await Promise.all([
    db.collection('band_fills').find({ mode, blockTime: { $gte: fromSec, $lte: toSec } }, { projection: { ...NO_ID, side: 1, quoteRaw: 1 } }).toArray(),
    db.collection('band_posts').find({ mode, decidedAt: { $gte: from, $lte: to } }, { projection: { ...NO_ID, purpose: 1, status: 1, revert: 1, gasWei: 1 } }).toArray(),
    db.collection('trades').countDocuments({ mode, selfCross: { $exists: true }, blockTime: { $gte: fromSec, $lte: toSec } }),
    db.collection('decisions').find({ mode, at: { $gte: from, $lte: to } }, { projection: { ...NO_ID, outcome: 1, 'proposal.reason': 1 } }).toArray(),
    getPortfolio(db, mode),
    latestSnapshot(db),
  ]);
  const b = bandsOf(portfolio || {});
  const rho = snapshot && snapshot.valuation && snapshot.valuation.bands ? Number(snapshot.valuation.bands.rho) || 0 : 0;
  const count = (status) => posts.filter((p) => p.status === status).length;
  const landed = (purpose) => posts.filter((p) => p.status === 'landed' && p.purpose === purpose).length;
  const revertReasons = {};
  for (const p of posts) if (p.status === 'reverted' && p.revert) revertReasons[p.revert] = (revertReasons[p.revert] || 0) + 1;
  const reason = (d) => (d.proposal && typeof d.proposal.reason === 'string' ? d.proposal.reason : '');
  return {
    fills: fills.length,
    volumeQuote: fills.reduce((sum, f) => sum + whole(f.quoteRaw, qd), 0),
    buys: fills.filter((f) => f.side === 'buy').length,
    sells: fills.filter((f) => f.side === 'sell').length,
    fees: {
      quote: human(b.feesQuoteRaw, qd), token: human(b.feesTokenRaw, td), valueQuote: whole(b.feesQuoteRaw, qd) + whole(b.feesTokenRaw, td) * rho,
      displacedSeedQuote: human(b.displacedSeedQuoteRaw, qd), displacedSeedToken: human(b.displacedSeedTokenRaw, td),
    },
    posts: { landed: count('landed'), reverted: count('reverted'), dropped: count('dropped') },
    revertReasons,
    recentres: landed('recentre'),
    removals: landed('remove'),
    selfCrosses: crosses,
    swapsShrunk: decisions.filter((d) => d.outcome === `${mode}_filled` && reason(d).endsWith('; fit to own bands')).length,
    swapsSkipped: decisions.filter((d) => d.outcome === 'wait' && reason(d) === 'band_room').length,
    gasHype: formatUnits(posts.reduce((sum, p) => sum + BigInt(p.gasWei || '0'), 0n), 18),
    adjustQuote: Number(b.adjustQuote) || 0,
  };
}

// GET /api/bands and GET /api/bands/posts, mounted by publicRouter with its rate-limited `get`.
function mountBands({ get, db, config, kit }) {
  const { pageArgs, page, wrap, readState, currentMode, modeArg } = kit;
  get('/bands', wrap(async (req, res) => {
    const state = await readState(db);
    const pool = state && state.info ? state.info.pool : null;
    const [snapshot, portfolio, bands, pending] = await Promise.all([latestSnapshot(db), getPortfolio(db, 'paper'), countedBands(db, { modes: ['paper', 'live'] }), pendingPost(db, 'paper')]);
    res.json(bandsView({ config, state, snapshot, portfolio, bands, pending, pool, swapMode: currentMode(state) }));
  }));
  get('/bands/posts', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const mode = modeArg(req.query, null, ['paper', 'live']);
    const rows = await postsPage(db, { mode, limit, before });
    res.json({ mode, ...page(rows.map(postView), limit, (p) => p.id) });
  }));
}
```

and export `bandsView`, `postView`, `bandsPerformance`, `mountBands` beside `mountBandOperator`.

- [ ] **Step 4: Status, P&L, performance and events**

In `src/api/serialize.js`:

1. Require `bandsStateOf` from `../bands/state`. Append to `PAPER_BIAS`: `' Paper bands are filled by the real pool\'s recorded trades but do not move it, so paper band fills and fees run high.'`

2. Add, and use in `statusView` as `bands: bandsStatus(s),` after `strategy`:

```js
// GET /api/status's `bands` (stage 3 spec §A10.2): the band step's summary of its last tick, and
// what is due or held. Every reason is scrubbed like an error.
function bandsStatus(s) {
  const bs = bandsStateOf(s);
  const sm = bs.summary || {};
  return {
    mode: sm.mode ?? null, why: sm.why ?? null, count: sm.count ?? 0, pending: sm.pending ?? 0, lpStage: sm.lpStage ?? null, lpStageName: sm.lpStageName ?? null,
    removeDue: bs.removeDue ? { reason: safeError(bs.removeDue.reason), at: iso(bs.removeDue.at) } : null,
    hold: bs.hold ? { reason: safeError(bs.hold.reason), at: iso(bs.hold.at), by: bs.hold.by === 'agent' ? 'agent' : 'operator' } : null,
    unvaluedSince: iso(bs.unvaluedSince),
  };
}
```

3. `pnlView(p, { mode, pool, snapshot = null, bandsMaxPct = null })` gains, after `tokenValueShare`:

```js
    tradingCapitalQuote: v ? num(v.tradingCapitalQuote ?? v.capitalQuote) : null,
```

and before `updatedAt`:

```js
    bands: p.bands ? bandsPnl(p.bands, v, pool, bandsMaxPct) : null,
    valuationMethod: 'router_quote', // Plan ruling 15; Part B adds seed_liquidation
```

with

```js
function bandsPnl(b, v, pool, capPct) {
  const qd = dec(pool, 'quoteDecimals');
  const td = dec(pool, 'tokenDecimals');
  const vb = v && v.bands ? v.bands : null;
  return {
    valueQuote: vb ? num(vb.valueQuote) : null,
    sharePct: vb && v.capitalQuote > 0 ? Math.round((vb.valueQuote / v.capitalQuote) * 10000) / 100 : null,
    capPct: num(capPct),
    idle: { quote: human(b.quoteRaw ?? '0', qd), quoteRaw: str(b.quoteRaw ?? '0'), token: human(b.tokenRaw ?? '0', td), tokenRaw: str(b.tokenRaw ?? '0') },
    fees: { collectedQuote: human(b.feesQuoteRaw ?? '0', qd), collectedToken: human(b.feesTokenRaw ?? '0', td) },
    gasHype: human(b.gasWei ?? '0', 18),
    adjustQuote: num(b.adjustQuote) ?? 0,
    fills: Number.isInteger(b.fills) ? b.fills : 0,
  };
}
```

In `src/api/public.js`'s `/pnl` route, pass `bandsMaxPct: state && state.limits ? state.limits.bandsMaxPct : null`.

4. `performanceView({ mode, windowDays, fromSec, toSec, m, bands = null })` adds `bands` as its last field. In `src/api/learning.js`, the `/performance` route computes `const bands = mode === 'shadow' ? null : await bandsPerformance(db, { mode, fromSec, toSec, pool });` (require it from `./bands`) and passes it.

5. The band events:

```js
const bandBrief = (b) => ({ id: b.id ?? null, side: b.side ?? null, index: b.index ?? null, tickLower: b.tickLower ?? null, tickUpper: b.tickUpper ?? null, status: b.status ?? null });
const ints = (xs) => (Array.isArray(xs) ? xs.filter(Number.isInteger) : []);
// The band events' data (stage 3 spec §A10.3): only these fields go out.
function bandEventView(type, d) {
  const mode = d.mode ?? null;
  switch (type) {
    case 'band_placed': return { mode, postId: d.postId ?? null, purpose: d.purpose ?? null, ladderId: d.ladderId ?? null, bands: (d.bands || []).map(bandBrief) };
    case 'band_removed': return { mode, postId: d.postId ?? null, reason: safeError(d.reason ?? null), bands: (d.bands || []).map(bandBrief) };
    case 'band_converted': return { mode, band: d.band ? bandBrief(d.band) : null };
    case 'band_post_failed': return { mode, postId: d.postId ?? null, purpose: d.purpose ?? null, reason: safeError(d.reason ?? null), revert: safeError(d.revert ?? null), retrying: Boolean(d.retrying) };
    case 'band_self_cross': return { mode, tradeId: d.tradeId ?? null, txHash: d.txHash ?? null, startTick: d.startTick ?? null, endTick: d.endTick ?? null, bandIds: ints(d.bandIds) };
    default: return {};
  }
}
```

and in `eventView`'s switch: `case 'band_placed': case 'band_removed': case 'band_converted': case 'band_post_failed': case 'band_self_cross': data = bandEventView(ev.type, d); break;`. Export `bandsStatus` and `bandEventView`.

In `src/api/public.js`, require `mountBands` from `./bands` and call `mountBands({ get, db, config, kit: { HttpError, pageArgs, page, wrap, readState, currentMode, modeArg } });` before `/stream`.

- [ ] **Step 5: `docs/API.md`**

Add, under "Public routes":
- `### \`GET /api/bands\`` with spec §A10.1's paragraph and its JSON example verbatim (the test reads its first ```json block), and the bullet notes on `status`, `pool.lpStage`, `lpFeeOn`, `valueQuote` ("tokens at the row's liquidation rate ρ"), `holdings` ("as of the last valuation"), and "Part B adds …".
- `### \`GET /api/bands/posts?mode=&limit=&before=\`` with a one-post example (`id`, `mode`, `purpose`, `status`, `reason`, `revert`, `ladderId`, `bandsIn`, `bandsOut`, `decidedAt`, `landsAt`, `resolvedAt`, `gasWei`, `gasHype`, `txHash`, `nonce`, `error`) and "never raw bytes".
- In `GET /api/status`, the `bands` block; in `paper_bias`, the band sentence.
- In `GET /api/pnl`, `tradingCapitalQuote`, `bands` and `valuationMethod`.
- In `GET /api/performance`, spec §A10.2's `bands` example, noting that fees are totals since the book started and the rest is the window.
- In `GET /api/limits`, `bandsMaxPct`: "the band book is placed at most at this % of capital, and resized once price carries it past 1.1 × that", ceiling `BANDS_MAX_PCT_CEILING`.
- In "Live updates", the five band event types with one `data` example each (spec §A10.3's table), and `band_post_failed`'s reasons (paper and live: `reverted`, `removal_blocked`; Part B only: `dropped`, `refused`, `receipt_unresolved`, `repeated_drops`, `no_gas`).
- In "Reference → Risk checks", `band_in_range` redefined (spec §A5.4, §A5.9: inside, behind, reaching; fails closed when own band state is unknown), and under decisions: a `wait` with reason `band_room`, and a reason ending `"; fit to own bands"`.

If the stream's "Examples of `data`, one per type" list is checked by `src/api/learningDocs.test.js`, give each band type its example there in the same format.

- [ ] **Step 6: Run the tests and the suite**

Run: `node --test src/api/bands.test.js src/api/serialize.test.js src/api/public.test.js src/api/learningDocs.test.js src/api/learningViews.test.js && npm test`
Expected: PASS once the tests that pin `statusView`, `pnlView`, `paper_bias` or `performanceView` whole include the new fields: at least `src/api/learning.test.js`' list of `GET /api/performance` keys and `src/api/serialize.test.js`' `performanceView` test gain `bands`, and `src/api/learningDocs.test.js` passes once Step 5 has put `bands` in `docs/API.md`'s `GET /api/status` and `GET /api/performance` examples.

- [ ] **Step 7: Commit**

```bash
git add src/api/bands.js src/api/bands.test.js src/api/public.js src/api/serialize.js src/api/learning.js docs/API.md
git commit -m "Stage 3A: the band read routes, status, P&L, performance and events" -m "GET /api/bands (mode, settings, pool stage, ladder, counted bands with holdings and fees, the book against its cap, pending posts, removals due and holds) and GET /api/bands/posts; status gains the band summary, P&L the trading capital, the band book and the valuation method, performance the band block, limits bandsMaxPct; the five band events have public views; docs/API.md documents all of it." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 16: `npm run bands:check` and the README

**Spec:** §A13 ("The paper acceptance check"), §B11.2 step 1 (72 h before anything goes live). Plan rulings 5, 17.

**Files:**
- Create: `scripts/bandsCheck.js`, `scripts/bandsCheck.test.js`
- Modify: `package.json` (`"bands:check": "node scripts/bandsCheck.js"`)
- Modify: `README.md` (a "Paper bands and `npm run bands:check`" section; the layout table lists `src/bands/` and `scripts/bandsCheck.js`)

**Interfaces:**
- Consumes: `crossedBands` (Task 5), `bandsOf` (Task 7), `connect` (`src/db/index.js`), `loadConfig`.
- Produces: `runBandsCheck({ db, nowMs, print }) → { ok, failures: [string], report }`; the script exits 0 when `ok`, 1 otherwise. It only reads (`find`, `countDocuments`).

Its checks, from spec §A13:
1. **Executed paths.** Every paper fill's stored path against each paper band's live interval: a crossing that is not `handled` (the trade has `selfCross`, and every band it crossed was removed after it) is a failure `unhandled_cross`. Paper fills with no stored path are counted `unchecked`. Shadow fills and swaps marked `ours` (by a trading key or `OURS_ADDRESS`) are checked the same way and reported apart, never failing.
2. **The cap.** Every landed place or re-centre post placed at most `budget.capitalQuote × budget.bandsMaxPct / 100` (`over_cap_placed`); no run of snapshots kept `valuation.bands.valueQuote` above 1.1 × `capPct` of capital for longer than `BAND_MIN_RECENTER_SEC` (`over_cap_held`).
3. **The book reconciles** (paper row): per currency, moved in − moved out + the fills' net + collected fees = idle + the marks' holdings, within 2 raw units per landed mint (`reconcile`); and the row's moved totals equal the `band_moves` rows' (`moves_ledger`).
4. **Removals.** No removal post stayed pending past `landsAt` + 60 s (`removal_stuck`), and a `removeDue` older than 5 min has its alert (`removal_unalerted`).
5. **The report:** posts by outcome and the mint revert share; fills by LP stage; fees (booked only at `LpActive`); re-centres an hour; swaps shrunk, skipped and blocked by `band_in_range`; fills with `oursMoved`.

It passes only over at least 72 h of paper swaps with paper bands (from the first landed post to the last paper trade, `too_short`), with at least one placement, one re-centre, one full conversion and one removal landed (`no_place`, `no_recentre`, `no_conversion`, `no_removal`).

- [ ] **Step 1: Write the failing tests**

Create `scripts/bandsCheck.test.js`:

```js
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { runBandsCheck } = require('./bandsCheck');
const { sqrtAtTick } = require('../src/market/v4math');
const { newPortfolio } = require('../src/exec/portfolio');
const book = require('../src/bands/book');
const { startMongo, clearDatabase } = require('../test/helpers/mongo');
const { poolInfoFixture } = require('../test/helpers/poolFixture');

let mongo;
let db;
test.before(async () => { mongo = await startMongo(); db = mongo.db; });
test.beforeEach(async () => { await clearDatabase(db); });
test.after(async () => { await mongo.stop(); });

const E18 = 10n ** 18n;
const HOUR = 3600;
const T0 = 1_800_000_000;
const NOW = (T0 + 80 * HOUR) * 1000;
const pool = poolInfoFixture();
const s = (tick) => sqrtAtTick(tick).toString();
const at = (sec) => new Date(sec * 1000);
const BID = { id: 74, mode: 'paper', ladderId: 1, side: 'bid', index: 0, holds: 'currency0', tickLower: 105600, tickUpper: 105800, liquidity: '131539408499387493098646', amountRaw: '6666600000000000000' };

// 80 h of a paper book: placed at T0, re-centred at +10 h, fully converted, removed at +79 h. The row
// is built with the book's own functions, so it reconciles.
async function seed({ crossing = false, hours = 80, breakRow = false } = {}) {
  let p = { ...newPortfolio({ startQuoteRaw: 100n * E18, day: '2026-12-03' }) };
  p = book.moveCapital(p, { direction: 'in', quoteRaw: 20n * E18, tokenRaw: 0n, at: at(T0) });
  p = book.mintBand(p, { band: BID, sqrtPriceX96: s(105004), poolInfo: pool });
  p = book.markBand(p, { band: BID, sqrtPriceX96: s(105850), poolInfo: pool }).portfolio;
  if (breakRow) p = { ...p, bands: { ...p.bands, quoteRaw: (BigInt(p.bands.quoteRaw) + 1000n).toString() } };
  await db.collection('state').insertOne({ _id: 'agent', info: { pool }, limits: { bandsMaxPct: 40 }, bands: { removeDue: null } });
  await db.collection('portfolio').insertOne({ _id: 'paper', ...p });
  await db.collection('band_moves').insertOne({ id: 1, mode: 'paper', currency: 'quote', amountRaw: (20n * E18).toString(), direction: 'in', reason: 'place', at: at(T0), status: 'booked' });
  await db.collection('bands').insertMany([
    { ...BID, status: 'live', liveAt: at(T0 + 3), removedAt: null, convertedAt: at(T0 + 3600) },
    { id: 70, mode: 'paper', ladderId: 1, side: 'ask', index: 0, holds: 'currency1', tickLower: 104400, tickUpper: 104600, liquidity: '1', amountRaw: '1', status: 'removed', liveAt: at(T0 + 3), removedAt: at(T0 + 10 * HOUR) },
    { id: 69, mode: 'paper', ladderId: 0, side: 'bid', index: 0, holds: 'currency0', tickLower: 106000, tickUpper: 106200, liquidity: '1', amountRaw: '1', status: 'removed', liveAt: at(T0 - 100), removedAt: at(T0 + (hours - 1) * HOUR) },
  ]);
  const post = (id, purpose, sec, o = {}) => ({ id, mode: 'paper', purpose, status: 'landed', decidedAt: at(sec), landsAt: sec + 3, bandsIn: [], bandsOut: [], gasWei: '1', ...o });
  await db.collection('band_posts').insertMany([
    post(1, 'place', T0, { bandsIn: [74, 70], budget: { capitalQuote: 100, bandsMaxPct: 40, placedQuote: 20 } }),
    post(2, 'recentre', T0 + 10 * HOUR, { bandsOut: [70], budget: { capitalQuote: 100, bandsMaxPct: 40, placedQuote: 30 } }),
    post(3, 'remove', T0 + (hours - 1) * HOUR, { bandsOut: [69] }),
    post(4, 'place', T0 + 20 * HOUR, { status: 'reverted', revert: 'MaximumAmountExceeded' }),
  ]);
  const trade = (id, sec, start, end, o = {}) => ({ id, mode: 'paper', status: 'filled', side: 'sell', blockTime: sec, startSqrtPriceX96: s(start), endSqrtPriceX96: s(end), ...o });
  await db.collection('trades').insertMany([
    trade(1, T0 + 3600, 105004, 105200),
    trade(2, T0 + hours * HOUR - 60, 105004, 105300),
    ...(crossing ? [trade(3, T0 + 7200, 105500, 105700)] : []),
    { id: 4, mode: 'shadow', status: 'filled', side: 'sell', blockTime: T0 + 7200, startSqrtPriceX96: s(105500), endSqrtPriceX96: s(105700) },
  ]);
  await db.collection('band_fills').insertMany([{ id: 1, mode: 'paper', bandId: 74, side: 'buy', tokenRaw: '1', quoteRaw: '1', blockTime: T0 + 3600, lpStage: 4, oursMoved: false }]);
  await db.collection('decisions').insertMany([
    { id: 1, mode: 'paper', at: at(T0 + 3600), outcome: 'paper_filled', proposal: { reason: 'd -2%; fit to own bands' } },
    { id: 2, mode: 'paper', at: at(T0 + 3700), outcome: 'wait', proposal: { reason: 'band_room' } },
    { id: 3, mode: 'paper', at: at(T0 + 3800), outcome: 'blocked', proposal: { reason: 'x' }, checks: [{ code: 'band_in_range', ok: false }] },
  ]);
}
const run = () => runBandsCheck({ db, nowMs: NOW, print: () => {} });

test('a clean 80 h paper run passes and reports what spec §A13 asks for', async () => {
  await seed();
  const out = await run();
  assert.deepEqual(out.failures, []);
  assert.equal(out.ok, true);
  const r = out.report;
  assert.deepEqual(r.posts, { landed: 3, reverted: 1, dropped: 0, pending: 0 });
  assert.equal(r.mintRevertShare, 1 / 3);
  assert.deepEqual(r.fillsByLpStage, { 4: 1 });
  assert.deepEqual(r.swaps, { shrunk: 1, skipped: 1, blocked: 1 });
  assert.deepEqual(r.crosses.paper, []);
  assert.deepEqual(r.crosses.shadow.map((c) => c.bandIds), [[74]], 'shadow fills are reported apart, never failing');
  assert.ok(r.hours >= 72);
});

test('an unhandled paper cross fails; one the agent marked and removed after is handled', async () => {
  await seed({ crossing: true });
  const out = await run();
  assert.equal(out.ok, false);
  assert.ok(out.failures.includes('unhandled_cross'));
  await db.collection('trades').updateOne({ id: 3 }, { $set: { selfCross: { bandIds: [74], at: at(T0 + 7201) } } });
  await db.collection('bands').updateOne({ id: 74 }, { $set: { status: 'removed', removedAt: at(T0 + 7300) } });
  assert.equal((await run()).failures.includes('unhandled_cross'), false);
});

test('under 72 h, or a book that does not reconcile, fails', async () => {
  await seed({ hours: 40 });
  assert.ok((await run()).failures.includes('too_short'));
  await clearDatabase(db);
  await seed({ breakRow: true });
  assert.ok((await run()).failures.includes('reconcile'));
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `node --test scripts/bandsCheck.test.js`
Expected: FAIL, `Cannot find module './bandsCheck'`.

- [ ] **Step 3: Write `scripts/bandsCheck.js`**

```js
'use strict';
// npm run bands:check (stage 3 spec §A13): the paper acceptance check. It only reads MongoDB (find and
// countDocuments): executed paths against own bands, the cap, the book's reconciliation, removals,
// and a report. Part B's live rollout starts only after it passes over 72 h (spec §B11.2 step 1).
const { connect } = require('../src/db/index');
const { loadConfig } = require('../src/config');
const { crossedBands } = require('../src/bands/selfCross');
const { bandsOf } = require('../src/exec/portfolio');

const HOUR = 3600;
const MIN_HOURS = 72;
const NO_ID = { projection: { _id: 0 } };
const big = (x) => BigInt(x ?? 0);
const sec = (d) => (d ? new Date(d).getTime() / 1000 : null);
const liveAt = (b, t) => b.liveAt && sec(b.liveAt) <= t && (!b.removedAt || sec(b.removedAt) > t);

async function runBandsCheck({ db, nowMs, print = (line) => process.stdout.write(`${line}\n`) }) {
  const state = (await db.collection('state').findOne({ _id: 'agent' })) || {};
  const minRecentreSec = 300;
  const [bands, posts, trades, fills, moves, decisions, snapshots, oursSwaps, paper] = await Promise.all([
    db.collection('bands').find({}, NO_ID).toArray(),
    db.collection('band_posts').find({}, NO_ID).sort({ id: 1 }).toArray(),
    db.collection('trades').find({ status: 'filled', mode: { $in: ['paper', 'shadow'] } }, NO_ID).sort({ blockTime: 1 }).toArray(),
    db.collection('band_fills').find({}, NO_ID).toArray(),
    db.collection('band_moves').find({ mode: 'paper' }, NO_ID).toArray(),
    db.collection('decisions').find({ mode: 'paper' }, { projection: { _id: 0, outcome: 1, 'proposal.reason': 1, checks: 1 } }).toArray(),
    db.collection('snapshots').find({ 'valuation.bands': { $ne: null } }, { projection: { _id: 0, at: 1, blockTime: 1, 'valuation.capitalQuote': 1, 'valuation.bands': 1 } }).sort({ at: 1 }).toArray(),
    db.collection('swaps').find({ ours: true }, NO_ID).sort({ blockNumber: 1, logIndex: 1 }).toArray(),
    db.collection('portfolio').findOne({ _id: 'paper' }),
  ]);
  const failures = [];
  const fail = (code) => { if (!failures.includes(code)) failures.push(code); };
  const paperBands = bands.filter((b) => b.mode === 'paper');
  const byId = new Map(bands.map((b) => [b.id, b]));

  // 1. Executed paths, not estimates.
  const crosses = { paper: [], shadow: [], ours: [], unchecked: 0 };
  for (const t of trades) {
    if (!t.startSqrtPriceX96 || !t.endSqrtPriceX96) {
      if (t.mode === 'paper') crosses.unchecked += 1;
      continue;
    }
    const bandIds = crossedBands({ startSqrtX96: t.startSqrtPriceX96, endSqrtX96: t.endSqrtPriceX96, bands: paperBands.filter((b) => liveAt(b, t.blockTime)) });
    if (!bandIds.length) continue;
    const handled = Boolean(t.selfCross) && bandIds.every((id) => { const b = byId.get(id); return b && b.removedAt && sec(b.removedAt) >= t.blockTime; });
    crosses[t.mode].push({ tradeId: t.id, bandIds, handled });
    if (t.mode === 'paper' && !handled) fail('unhandled_cross');
  }
  for (const sw of oursSwaps) {
    const prev = await db.collection('swaps').find({ $or: [{ blockNumber: { $lt: sw.blockNumber } }, { blockNumber: sw.blockNumber, logIndex: { $lt: sw.logIndex } }] }, NO_ID).sort({ blockNumber: -1, logIndex: -1 }).limit(1).next();
    if (!prev) continue;
    const bandIds = crossedBands({ startSqrtX96: prev.sqrtPriceX96, endSqrtX96: sw.sqrtPriceX96, bands: bands.filter((b) => liveAt(b, sw.blockTime)) });
    if (bandIds.length) crosses.ours.push({ txHash: sw.txHash, bandIds }); // reported apart (re-review N8)
  }

  // 2. The cap: placed at most at it; never above 1.1 × it for longer than one re-centre interval.
  for (const p of posts) {
    if (p.status !== 'landed' || !['place', 'recentre'].includes(p.purpose) || !p.budget) continue;
    if (p.budget.placedQuote > (p.budget.capitalQuote * p.budget.bandsMaxPct) / 100 + 1e-9) fail('over_cap_placed');
  }
  let overSince = null;
  for (const snap of snapshots) {
    const vb = snap.valuation.bands;
    const over = Number.isFinite(vb.capPct) && vb.valueQuote > 1.1 * (snap.valuation.capitalQuote * vb.capPct) / 100;
    if (!over) { overSince = null; continue; }
    if (overSince === null) overSince = snap.blockTime;
    else if (snap.blockTime - overSince > minRecentreSec) fail('over_cap_held');
  }

  // 3. The book reconciles (Plan ruling 5): per currency, in − out + fills + collected fees = idle + marks.
  const landedMints = posts.filter((p) => p.status === 'landed').reduce((n, p) => n + (p.bandsIn || []).length, 0);
  if (paper) {
    const b = bandsOf(paper);
    const marks = Object.values(b.marks);
    for (const [cur, In, Out, net, fee, idle] of [
      ['quote', b.movedInQuoteRaw, b.movedOutQuoteRaw, b.fillNetQuoteRaw, b.feesQuoteRaw, b.quoteRaw],
      ['token', b.movedInTokenRaw, b.movedOutTokenRaw, b.fillNetTokenRaw, b.feesTokenRaw, b.tokenRaw],
    ]) {
      const held = marks.reduce((sum, m) => sum + big(cur === 'quote' ? m.quoteRaw : m.tokenRaw), 0n);
      const diff = big(In) - big(Out) + big(net) + big(fee) - big(idle) - held;
      if ((diff < 0n ? -diff : diff) > 2n * BigInt(Math.max(1, landedMints))) fail('reconcile');
      const ledger = moves.filter((m) => m.currency === cur).reduce((sum, m) => sum + (m.direction === 'in' ? big(m.amountRaw) : -big(m.amountRaw)), 0n);
      if (ledger !== big(In) - big(Out)) fail('moves_ledger');
    }
  }

  // 4. Removals: none stuck, and a removal due has its alert.
  const nowSec = nowMs / 1000;
  if (posts.some((p) => p.purpose === 'remove' && p.status === 'pending' && nowSec > p.landsAt + 60)) fail('removal_stuck');
  const due = state.bands && state.bands.removeDue;
  if (due && nowSec - sec(due.at) > 300 && !due.alertedAt) fail('removal_unalerted');

  // The run: 72 h of paper swaps with paper bands, a placement, a re-centre, a full conversion, a removal.
  const landed = posts.filter((p) => p.status === 'landed');
  const first = landed.length ? Math.min(...landed.map((p) => p.landsAt)) : null;
  const paperTrades = trades.filter((t) => t.mode === 'paper');
  const last = paperTrades.length ? paperTrades[paperTrades.length - 1].blockTime : null;
  const hours = first !== null && last !== null ? (last - first) / HOUR : 0;
  if (hours < MIN_HOURS) fail('too_short');
  if (!landed.some((p) => p.purpose === 'place')) fail('no_place');
  if (!landed.some((p) => p.purpose === 'recentre')) fail('no_recentre');
  if (!paperBands.some((b) => b.convertedAt)) fail('no_conversion');
  if (!landed.some((p) => p.purpose === 'remove')) fail('no_removal');

  // 5. The report.
  const outcome = (st) => posts.filter((p) => p.status === st).length;
  const mints = posts.filter((p) => ['place', 'recentre'].includes(p.purpose) && ['landed', 'reverted'].includes(p.status));
  const fillsByLpStage = {};
  for (const f of fills) fillsByLpStage[f.lpStage ?? 'unknown'] = (fillsByLpStage[f.lpStage ?? 'unknown'] || 0) + 1;
  const reason = (d) => (d.proposal && typeof d.proposal.reason === 'string' ? d.proposal.reason : '');
  const b = bandsOf(paper || {});
  const report = {
    hours,
    posts: { landed: outcome('landed'), reverted: outcome('reverted'), dropped: outcome('dropped'), pending: outcome('pending') },
    mintRevertShare: mints.length ? mints.filter((p) => p.status === 'reverted').length / mints.length : 0,
    fills: fills.length,
    fillsByLpStage,
    fees: { quoteRaw: b.feesQuoteRaw, tokenRaw: b.feesTokenRaw, note: 'fees are booked only while the pool is LpActive (lpFeePips > 0)' },
    recentresPerHour: hours > 0 ? landed.filter((p) => p.purpose === 'recentre').length / hours : 0,
    swaps: {
      shrunk: decisions.filter((d) => d.outcome === 'paper_filled' && reason(d).endsWith('; fit to own bands')).length,
      skipped: decisions.filter((d) => d.outcome === 'wait' && reason(d) === 'band_room').length,
      blocked: decisions.filter((d) => d.outcome === 'blocked' && (d.checks || []).some((c) => c.code === 'band_in_range' && !c.ok)).length,
    },
    fillsWithOursMoved: fills.filter((f) => f.oursMoved).length,
    crosses,
  };
  print(`bands:check ${failures.length ? 'FAIL' : 'PASS'} over ${hours.toFixed(1)} h`);
  print(`posts      ${JSON.stringify(report.posts)}  mint revert share ${(report.mintRevertShare * 100).toFixed(1)}%`);
  print(`fills      ${report.fills} ${JSON.stringify(fillsByLpStage)}  with ours moving the price ${report.fillsWithOursMoved}`);
  print(`swaps      shrunk ${report.swaps.shrunk}, skipped ${report.swaps.skipped}, blocked ${report.swaps.blocked}`);
  print(`crosses    paper ${crosses.paper.length} (unhandled ${crosses.paper.filter((c) => !c.handled).length}), shadow ${crosses.shadow.length}, ours ${crosses.ours.length}, unchecked ${crosses.unchecked}`);
  print(`re-centres ${report.recentresPerHour.toFixed(2)} an hour`);
  if (failures.length) print(`failures   ${failures.join(', ')}`);
  return { ok: failures.length === 0, failures, report };
}

// Required settings the check does not use; it needs only MONGODB_URI and MONGODB_DB.
const PLACEHOLDERS = { TOKEN: '0x0000000000000000000000000000000000000001', PAPER_START_QUOTE: '1', MIN_TRADE_QUOTE: '1' };

async function main() {
  const config = loadConfig({ ...PLACEHOLDERS, ...process.env });
  const { client, db } = await connect(config.mongoUri, config.mongoDb);
  try {
    const out = await runBandsCheck({ db, nowMs: Date.now() });
    process.exitCode = out.ok ? 0 : 1;
  } finally {
    await client.close();
  }
}

if (require.main === module) {
  require('dotenv').config();
  main().catch((err) => {
    process.stderr.write(`bands:check failed: ${err && err.message}\n`);
    process.exit(1);
  });
}

module.exports = { runBandsCheck, PLACEHOLDERS };
```

(If `scripts/check.js` redacts its failure line with `redactText`, do the same here.)

- [ ] **Step 4: `package.json` and the README**

Add `"bands:check": "node scripts/bandsCheck.js"` to `scripts`. In the README, add a "Paper bands and `npm run bands:check`" section: what paper bands are (resting liquidity a gap of 2 spacings from the price, up to 3 a side, at most `bandsMaxPct` of capital), that nothing is sent for them in this build, how swaps are fitted to them, how to switch them (`POST /api/operator/bands`, `bands/remove-all`, `PUT /api/operator/limits {"bandsMaxPct": …}`), what `bands:check` checks and that it must pass over at least 72 h of paper swaps with paper bands, with a placement, a re-centre, a full conversion and a removal, before any live band (spec §B11.2). Add `src/bands/` and `scripts/bandsCheck.js` to the layout table.

- [ ] **Step 5: Run the tests and the suite**

Run: `node --test scripts/bandsCheck.test.js test/envExample.test.js && npm test`
Expected: PASS.

- [ ] **Step 6: Commit**

```bash
git add scripts/bandsCheck.js scripts/bandsCheck.test.js package.json README.md
git commit -m "Stage 3A: npm run bands:check, the paper acceptance check" -m "Read-only over MongoDB: every stored paper path against the bands' live intervals (unhandled crosses fail; shadow and ours crosses reported apart), the cap when placed and held, the band book's reconciliation and its moves ledger, stuck or unalerted removals, and a report of posts, revert share, fills by LP stage, fees, re-centres an hour and fitted, skipped or blocked swaps; it passes only over 72 h with a placement, a re-centre, a full conversion and a removal." -m "Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Self-review

**1. Spec coverage (Part A):**

| Spec | Task |
| --- | --- |
| §A1.1 processes (agent gains the runtime; server the routes; learner nothing) | 10, 13, 14, 15 |
| §A1.2 layout; `v4math`; impact.js on v4math | 1 to 11 (plus `valueBook.js`, `step.js`, `bandCommands.js` as split files) |
| §A1.3 the live stub, `createLiveStub` | 10 |
| §A1.4 interfaces | 1, 3, 4, 5, 7, 8, 10, 11 (`view` is not on the runtime: Plan ruling 13) |
| §A2 band mode, switches, unusable pools, closing the paper book, state | 2 (`poolCheck`), 9, 11 |
| §A3 ladder: orientation, placement, clamps, liquidity and maxima, sides | 1, 3 |
| §A4.1 budget, moves, sizing, returns, pause and kill | 3, 11 |
| §A4.2 moves | 7, 11 |
| §A4.3 triggers and order | 4 |
| §A5.1 to §A5.8 guard, post-trade tick, rule, room, fit, slippage, detection | 2 (slippage), 5, 6, 8 (paper path), 11 (detection), 12 (step 4), 13 (12b) |
| §A5.9 `band_in_range` | 6 |
| §A6 tick order | 12, 13 |
| §A7 paper posts, landing, reverts, gas, fills, fees, known limits | 8, 10, 15 (`paper_bias`) |
| §A8.1 valuation; §A8.2 trading part; §A8.3 fills and `avgCost`; §A8.4 fees, gas, moves | 7, 10, 12, 13 |
| §A8.5 limits and learning (R1) | 7, 12 |
| §A8.6 unvalued book (R2) | 10, 12 |
| §A9 removals and holds | 9, 11, 14 |
| §A10 API and events | 14, 15 |
| §A11 data | 9 |
| §A12 config | 2 |
| §A13 tests and `bands:check` | every task; 16 |
| Decisions: "No swap after a move" (I11), "The swap engine's capital" (I9, N1), "Holds for placement" (I1), `OURS_ADDRESS` (N8), shadow (N10, N11) | 6, 11, 12, 13 |

No Part A requirement is left without a task. Part B items (keys, sends, Permit2, live valuation, recovery) are only stubbed (§A1.3), as the spec asks.

**2. Placeholder scan:** every code step has its code; every test step has its test code and command. "Repo wins" notes name the function to adapt and the behaviour to keep.

**3. Type consistency (checked across tasks):** `bandCross` and `CLEAR_CROSS` (5, 6), `guard` shape (5, 10, 13), `valuation` fields `tradingCapitalQuote`, `tradingTokenValueShare`, `tradingMeasureQuote`, `rho`, `bandBookQuote` (7, 11, 12, 13, 15), `bandsOf` defaults and `marks` (7, 8, 10, 11, 15, 16), `m.tradingLiquidationQuoteRaw`, `m.book`, `m.rollbackEffects`, `m.val` (11, 12, 13), post fields `decidedBlock`, `centreTick`, `landsAt`, `budget`, `prevLadder` (8, 10, 11, 16), `state.bands.summary` (11, 15), `removeNow` answers (11, 14), `applyEffects({ rollbackEffects })` and `lossLimits({ hasBook })` (12, 13), snapshot `lp` and `valuation.bands.capPct` (12, 15, 16).

**4. Dry run.** Every task's code and tests were applied, in order, to a copy of the repo on 2026-12-03 (the cleanup plan part-way through) and run there; nothing was written to the repo. Each task's new tests passed. The whole suite then ran 1,470 tests and failed only on assertions the tasks tell the implementer to update: the default switches in two `live` command tests (Task 9), the pinned list of limits in two config tests (Task 2), `.env.example` and README (Task 2's docs step), and the whole-answer `GET /api/performance` keys and their `docs/API.md` examples (Task 15). The stage 1 and stage 2 agent, shadow, strategy and replay tests passed unchanged with `BANDS_MAX_PCT=0` (Plan ruling 3).
