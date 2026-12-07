# Module A and Module B: Design Specification, Version 2.0 (8 December 2026)

Own-token edition: Module A, Scored Dip Entry; Module B, Flow Support. Replaces Version 1.0 (7 December 2026). Developer reference for the ELYMM build; no PDF is produced.

## Document Control

| Item | Description |
|---|---|
| Title | Module A and Module B: Complete Functional and Technical Design Specification (Smart Dip Management + Adaptive Market Management), own-token edition |
| Purpose | Specifies the system that supports the owner's own Montra token. Every rule has numbers, units and a test. |
| Scope | One token now: the owner's token on Montra (Elysium, chain 99901), quoted in HYPE. |
| Ready for more tokens | Every record, budget, limit, wallet and process is keyed per token (see sections 6 and 13.2). |
| Out of scope | TFG and any token whose fees the owner does not receive. Liquidity provision until its gate passes (see section 11.6). |
| Status | Proposed for owner approval |
| Version and date | Version 2.0, 8 December 2026 |
| Replaces | Version 1.0 of the same date. Appendix A maps every change. |
| Readers | The owner, and the developer who builds the system in ELYMM (Node.js and MongoDB) |
| Objective | Support the token with real money against real market flow, within fixed budgets (see section 1.1). |
| Owner decisions, fixed | Own token; one token now, ready for many; build on ELYMM; no self-trading; restore what Version 1.0 lost (see section 1.3). |
| Owner decisions, open | Tier, fee route, anti-snipe window, first buy, inventory, ceilings, caps, live switches, the Module A floor-miss rule: tagged **Owner decision** (see section 15). |
| Funding | Creator fees of the owner's token through a FeeSplitter (hot 8,000, cold 2,000), plus declared owner capital (see sections 3.3, 5.2). |
| Income reporting | Self-rebates and owner deposits are reported apart from fee income (see section 5.4). |
| Units | HYPE, the pool's quote asset, stored in wei. USD appears only as a labelled display value (see section 5.1). |
| Verified | Montra's docs (2026-12-03) and chain reads, API reads, simulations and measurements (2026-11-27). Each fact names its source in parentheses. |
| To be verified | Facts marked "unverified", each with a stated check (see sections 2.7 and 14.3). |
| Main open checks | Non-swap sends on the current send route; the API's volume sort and HYPE quote filter; how far back 1-minute candles go; RPC weights. |
| Implementation base | ELYMM. Version 1.0's suggested stack is not adopted. The plan takes about 10 to 11 weeks (see section 14.3). |
| Limitation: buyers | The system cannot create buyers, volume or a price. When nobody trades, it does nothing. |
| Limitation: front-running | Elysium and Montra offer no private send route. Controls reduce the risk; nothing guarantees protection (see section 11.1). |
| Limitation: depth | Thin pools set early trade sizes, not budgets: about 0.42 HYPE per trade at the opening (computed; see section 2.4). |
| Limitation: Module A | Module A trades live only on a token 7 days or older, after 7 days of paper (see section 14.4). |
| Limitation: calibration | Values tagged **Proposed** are starting values. Replay and paper trading calibrate them (see section 14.2). |

## Summary of Changes from Version 1.0

- **A new objective.** Version 1.0's "capital preservation first" is replaced by the owner's objective: support the token with real money against real market flow, funded by creator fees and declared owner capital, within fixed budgets. "No trade" stays a valid decision (see section 1.1).
- **Own token, one now, ready for many.** The system serves the owner's own token on Montra, quoted in HYPE. Every record, budget, limit and wallet is keyed per token, so a second token needs no redesign (see sections 6 and 13.2).
- **No self-trading.** Quiet-period buys and the unwind buy-back are excluded and fixed off in code. No module trades the opposite side without an outside trade in between, and nothing trades when nobody else trades (see sections 8.1, 8.8 and 10.2).
- **Restored: the front-running (MEV) section.** It states what Elysium and Montra offer, the controls this design uses and the Protection Center page. It claims no guaranteed protection (see sections 11.1, 11.2 and 12.2).
- **Restored: the risk-limit table.** Every limit has a default, a unit, a hard ceiling and an effect. Loss limits switch the token to REDUCE_ONLY instead of freezing sales (see section 10.1).
- **Restored: approved tokens only.** A token trades only after registration, a verification gate and the owner's approval (see section 6.1).
- **Restored: amounts in HYPE.** Every budget, limit, ledger entry and P&L figure is in HYPE, the asset fees arrive in. USD is a labelled display value only (see section 5.1).
- **Restored: the pool fee tier.** The tier is a launch choice with its economics (3% recommended). Every Module A price signal must clear the round-trip cost (see sections 2.3, 3.2 and 9.5).
- **Launch parameters added.** Fee tier, fee route, anti-snipe fee and first buy, with a 26-step launch-day checklist (see section 3).
- **An exact treasury.** A hot wallet and a cold reserve; ceilings of 25% and 15% of treasury value with HYPE caps; an append-only ledger; reservations; reconciliation on every tick (see section 5).
- **Module B defined.** Seven modes that cover every case, flow-matched buy and sell rules, an inventory band of 10% to 60%, and caps per trade, per dump and per 24 h (see section 8).
- **Module A defined.** A trigger measured from the 24 h high, two scores with bands, a cost floor, entry in two tranches and automatic exits (see section 9).
- **Shared measurement.** A wallet registry keeps our own trades out of organic volume. Prices come from stored swaps, with a volume baseline and data-quality gates (see section 7).
- **Owner control and alerts.** Only the owner clears a stop; the daily loss limit alone resets itself at 00:00 UTC. Telegram and webhook alerts, an append-only audit log and dashboard pages are added (see sections 10.3, 10.4 and 12).
- **A delivery plan on ELYMM.** Phases P0 to P7, about 10 to 11 weeks, with replay and paper trading before live, a capped pilot with stop conditions, and an interim option (see section 14).
- **Worked scenarios and appendices.** Six scenarios in HYPE, a map of every review finding, a glossary and a developer checklist (see section 16 and Appendices A to C).

## 1. Purpose, Scope and Owner Decisions

This document specifies two trading modules for the owner's own token on Montra: Module A: Scored Dip Entry and Module B: Flow Support. It also specifies the treasury, risk and execution services they share. Version 2.0 replaces Version 1.0 (7 December 2026). Version 1.0 named the right concerns but left most limits without values. Version 2.0 gives each rule a value, a unit and a way to test it.

The document has two readers. The owner decides every item marked **Owner decision**. The developer builds the design in ELYMM, the owner's existing trading agent (Node.js and MongoDB).

Version 1.0's starting point still holds. Creator fees depend on real outside trading. When trading slows or stops, fee income slows or stops too. The system must then stay safe: it waits, and it does not spend to look active.

### 1.1 Objective

This objective replaces Version 1.0's "capital preservation first". Verbatim:

"Support the owner's token with real money against real market flow:

- absorb part of real outside selling;
- supply part of real outside buying;
- make scored, staged entries after real, large declines;
- fund all of it from verified creator fees and declared owner capital, within fixed budgets."

"Real" and "outside" mean the same thing throughout this document: a swap from a wallet that is not in the wallet registry and is not a detected counter-trader (see section 7.1). The system's own wallets never count.

| Part of the objective | Who | How, in one line | See |
| --- | --- | --- | --- |
| Absorb outside selling | Module B | After a red run, buy a share of organic net selling | 8.4 |
| Supply outside buying | Module B | After a green candle, sell a share of organic net buying | 8.5 |
| Entries after large declines | Module A | 30% to 50% below the 24 h high; two scores; two tranches | 9 |
| Fund it within fixed budgets | Treasury service | Verified fees and booked owner capital; ceilings and reserve | 5 |

> **Why:** Version 1.0 put capital preservation first and paused Module B in every mode, so its budget could never be used. Version 2.0 says what the money is for. It protects capital with budgets, caps, cost checks and stops instead (principles 1, 4 and 6 in section 1.4).

### 1.2 Scope and Non-Goals

**In scope.**

- One token: the owner's own Montra token, quoted in HYPE (see section 3).
- Module A, Module B and the services they share: architecture (4), treasury and accounting (5), token universe (6), measurement (7), risk (10), execution and front-running protection (11), monitoring (12), data model (13), testing and delivery (14).
- The launch terms and the launch-day checklist (3). Montra fixes most terms for good in the launch transaction.
- Readiness for many tokens. Every record, budget, limit, wallet and process is keyed per token. One token runs now: `MAX_ACTIVE_TOKENS` 1 token (**Required**; see section 6.3).

**Out of scope.**

- TFG, and any token whose creator fees the owner does not receive.
- Tokens quoted in anything but HYPE.
- Liquidity provision. `LP_ENABLED` stays false until the gate in section 11.6 passes.
- Resting or limit orders. This design trades only by swaps through LaunchRouter, which fill whole or revert (see section 2.2).
- Version 1.0's suggested Python, FastAPI, PostgreSQL and Redis stack. ELYMM is the base.

**Non-goals.** The system does not:

- create volume or keep the chart moving when nobody trades;
- promise a price, buyers or listings;
- count its own trades as volume or as recovery.

Listing sites (CoinGecko/CMC) judge organic activity, and this system does not manufacture it.

Montra says the same of itself: "Montra does not set or support any token's price" (Montra docs, 2026-12-03). Its airdrop and builder programmes give no credit for trading a token you launched, and the airdrop removes bot activity (see section 2.7). Reports and dashboards never present the bot's trades as organic activity.

> **Note:** ELYMM's quiet buys, its unwind into a quiet pool and the 50% buy-back after each unwind sell made volume when nobody traded. Version 2.0 excludes all three (see section 8.1). The "volume-first" design the owner also received makes the bot's own volume the goal; Version 2.0 does not follow it. One engine cannot both create volume and count only outside flow.

### 1.3 Owner Decisions

The owner fixed these decisions on 7 December 2026. This document does not reopen them.

| # | Decision | What it means for the design | See |
| --- | --- | --- | --- |
| 1 | Own token; its creator fees fund the system | TFG is out of scope. Owner capital is its own ledger category. | 3, 5.4 |
| 2 | One token now, ready for many | Everything keyed per token; one agent process per token | 6 |
| 3 | Build on ELYMM | Behaviour and data contracts are specified; no rewrite | 4, 13 |
| 4 | No self-trading | No quiet buys or buy-back; an outside trade between our opposite trades | 8.1, 10.2 |
| 5a | Restore the front-running (MEV) section | Platform facts, controls and a Protection Center page | 2.6, 11.1, 11.2, 12.2 |
| 5b | Restore the risk-limit table | Every limit has a default, a unit and a hard ceiling | 10.1 |
| 5c | Restore "approved tokens only" | Only registered, verified, owner-approved tokens trade | 6.1 |
| 5d | Amounts in HYPE, not USD | Every amount in HYPE, stored as wei; USD for display | 5.1 |
| 5e | Restore the pool fee tier | The tier is a launch choice; signals must clear its cost | 3.2, 9.5 |

Decision 4 in full: no feature may buy after its own sell, or sell after its own buy, without an outside trade in between, and nothing trades when nobody else trades.

ELYMM today: the buy-back loop is reverted on the live branch feat/candle-strategy (commit 14d0430). The four reverted commits stay on branch keep/unwind-buyback, for reference only. The three conduct checks (`opposite_side_gap`, `volume_share`, `net_buy`) are still stubbed to pass since commit 8650f00; phase P0 restores them (see section 14).

### 1.4 Principles

1. **Budgets are the primary control.** Each module can lose at most its budget. Module A's ceiling is `A_CEILING_PCT` 25% and Module B's is `B_CEILING_PCT` 15% of the token's treasury value, never above `A_CEILING_MAX_HYPE` and `B_CEILING_MAX_HYPE` (all four **Owner decision**). At least `RESERVE_MIN_PCT` 60% (**Required**) stays in the cold reserve and is never deployed automatically (see section 5.2).
2. **"No trade" is a valid decision.** Neither module spends because budget is available. A missing input scores 0 and blocks the trade.
3. **Trade only against real outside flow.** Module B acts only after a closed 1-minute candle shows organic flow, and never in a quiet pool. Between our own opposite-side trades there must be at least `OPPOSITE_SIDE_GAP_SEC` 300 s (**Proposed**) and `OUTSIDE_TRADES_BETWEEN` 1 organic swap (**Required**). Both are hard checks (see section 10.2).
4. **Every signal must clear the cost.** Cost checks use the gross round-trip cost: 2 × pool fee + quoted impact. They give no credit for the fee that returns through our own fee slot (see section 3.2).
5. **Hard failures override every score and every model.** AI is optional and advisory. It may shrink a size or pause, but never raise a size or bypass a check (see sections 4 and 10.3).
6. **Loss limits reduce; they do not freeze.** `MAX_DAILY_LOSS_PCT` 5% and `MAX_DRAWDOWN_PCT` 15% (both **Proposed**) switch the token to REDUCE_ONLY: no new buys, and sells only into outside buying. Only an explicit, logged owner action resets a loss baseline (see sections 10.3 and 10.4).
7. **Our own trades are not the market.** Organic metrics exclude every wallet in the wallet registry and every detected counter-trader (see section 7.1). Our trades never count as volume, demand or recovery.
8. **Income is what arrived, by category.** Creator fees count once collected and verified from receipts. The part of our own trades' fee that returns through our slots is `self_rebate`, never income. Holder rewards (`holder_reward`) and owner capital (`owner_deposit`, including the launch first buy) are reported apart (see section 5.4).
9. **One unit: HYPE.** Every budget, limit, ledger entry and P&L figure is in HYPE and stored as wei (18 decimals). USD is display only, from `USD_DISPLAY_SOURCE` with its timestamp (see section 5.1).
10. **Every trade is explained and bounded.** Each intent records its reason, its maximum size, its reservation, each check result and the cost it used (see sections 12.3 and 13).
11. **Two separate scores.** Module A's Market Health Score and Timeframe Score share no metric, and each must pass on its own (see sections 9.3, 9.4 and 9.6).
12. **Fail closed.** Stale data, an incomplete window, a stuck swap ingest, a balance mismatch or an unresolved send blocks new orders (see sections 5.8, 7.5 and 11.5).
13. **Approved tokens only.** No module trades a token that is not in the token registry, verified and approved by the owner (see section 6.1).
14. **No promises.** Nothing in this design promises a price, buyers, listings or profit.

### 1.5 Module Responsibilities

Modules create intents. They never sign or send a transaction. The risk and execution services check each intent and act only when every check passes. This separation is kept from Version 1.0.

| Part | Responsibility | Must not |
| --- | --- | --- |
| Module A: Scored Dip Entry | Score large dips; enter at most two tranches; exit by ladder, trail or stop | Buy only because price fell; average down; ignore exit liquidity; sell Module B lots |
| Module B: Flow Support | Buy into organic selling, sell into organic buying; keep inventory in band | Trade a quiet pool; make volume; trade against itself; spend to stay active |
| Treasury service | Ledger, budgets, reservations; collect the hot slot; sweep to cold; reconcile | Book self-rebate as income; send anywhere but cold; deploy the reserve |
| Risk and execution | Check, simulate, sign within the allowlist, send, confirm, audit | Let a module pass a limit; sign off the allowlist; use the HyperEVM inbox |

Two more limits apply. Module A is off for a token under 24 h old (see section 7.6). Module B does not buy a fall its own sale made (see section 8.4).

How the parts interact:

- Lots belong to the module that bought them. Module B never sells Module A lots, and Module A never sells Module B lots. A global risk exit may sell any lot (see section 5.6).
- SELL-OFF mode hands over from Module B to Module A. Module B stops, and Module A's episode evaluation starts (see sections 8.2 and 9.10).
- Low-demand and risk modes also block Module A's new entries. Exits keep running where allowed (see section 9.10).
- Launch inventory belongs to the owner. The owner may assign part of it to Module B (see section 3.5).

| Part | ELYMM today (branch feat/candle-strategy) | Version 2.0 adds |
| --- | --- | --- |
| Module A | Nothing | Everything (phase P4) |
| Module B | Candle strategy, src/engine/candleSignal.js | Organic candles, caps, band, modes (P3) |
| Treasury service | Splitter funding from receipts, src/funding/claim.js | Ledger, budgets, reservations, reconciliation (P2) |
| Risk and execution | Check engine, send allowlist, kill switch | Three checks restored, failure limit, alerts (P0, P2) |

### 1.6 Conventions

| Term | Meaning in this document |
| --- | --- |
| Organic, outside | A swap from a wallet outside the wallet registry and not a counter-trader (7.1) |
| Wallet registry | Every bot- or owner-controlled address: hot, cold, owner, launch, funders, splitter (7.1) |
| Treasury value | Per token: hot wallet + cold sub-account + uncollected fees (5.2) |
| Creator side | The part of the pool fee paid to the pool's fee recipient (2.3) |
| Hot slot, cold slot | The hot and cold wallets' shares in the token's FeeSplitter (3.3) |
| Self-rebate | Creator-side fee our own trades paid, returned through our slots (5.4) |
| Gross round-trip cost | 2 × pool fee + quoted impact of the planned trade (3.2) |
| Pips, bps | 1,000,000 pips = 100%; 10,000 bps = 100% |
| Version 1.0 | The owner's "Module A and Module B" specification, dated 7 December 2026 |
| First design | The first blueprint the owner sent, "Montra Creator Fee-Funded Market Management Bot" |

- **Units.** Amounts are in HYPE. Montra fee percentages are of the trade amount. Time is in s, min, h or days.
- **Status tags.** **Required**: a safety invariant or a value this design fixes; changing it is a design change. **Proposed**: a starting value, calibrated by replay or the pilot. **Owner decision**: HYPE amounts, addresses, launch terms, budgets and go-live switches.
- **Sources.** "(Montra docs, 2026-12-03)" is the current snapshot of Montra's docs; "(Montra docs, 2026-11-27)" is the superseded one. "(measured 2026-11-27)" is research measured on chain. "(/api/config 2026-11-27)" is Montra's API on that date. "(computed)" is arithmetic on these. "Unverified" marks a claim not yet confirmed; section 2.7 says how to verify each. ELYMM file names refer to branch feat/candle-strategy at commit 14d0430.
- **Wording.** A sent swap on Montra cannot be cancelled. This document writes "reverted or expired at its deadline", never "cancelled".

## 2. Montra Facts This Design Depends On

Montra is a token launchpad on Elysium. Each token trades in one Uniswap v4 pool, against one quote asset, with a fee tier chosen at launch. This section lists the facts the design relies on, each with its source. Montra changes its rules: the send route changed between the 2026-11-27 and 2026-12-03 docs (see section 2.6). Re-read the docs, `/api/config` and the registry before launch (see section 3.6) and before each release.

Version 1.0 asked the developer to confirm Montra's details before building, and the first design listed the same checks. The answers:

| Item to confirm | Answer on Montra | See |
| --- | --- | --- |
| Chain id and RPC | 99901; any Elysium RPC reads and sends | 2.1, 2.6 |
| Fee claim and recipient behaviour | The recipient claims; a FeeSplitter divides | 2.5 |
| Fees routed to a treasury | Chosen at launch; split and holders routes are permanent | 2.5, 3.3 |
| Asset of fees and limits | The quote asset, HYPE; never the token | 2.3 |
| Fee tiers and LP threshold | Five tiers; LP line at 142.56× the opening | 2.3, 2.4 |
| Factory, hook, router, events | Read from the registry; one pool per token | 2.1, 2.2 |
| Liquidity provision | Allowed; earns nothing below the LP line | 2.4 |
| Private routing, MEV protection | None documented | 2.6 |
| Rate limits, SSE, WebSocket | Weighted budgets; SSE on the API; no Montra websockets | 2.6, 2.7 |
| Fee-on-transfer, sellability | No token tax; no sale refused for being a sale | 2.2 |

### 2.1 Chain and Addresses

| Fact | Value | Source |
| --- | --- | --- |
| Chain | Elysium, Kinetiq's rollup settling to HyperEVM; chain id 99901 | Montra docs, 2026-12-03 |
| Gas and native coin | HYPE, 18 decimals | Montra docs, 2026-12-03 |
| Chain risk | "Its operators may still change, pause or reset it." | Montra docs, 2026-12-03 |
| Bridge | In from HyperEVM in under a minute; out in about a day | Montra docs, 2026-12-03 |
| Blocks | About 6.4 a second; whole-second timestamps; visible about 1 s later | measured 2026-11-27 |
| Gas cost | Base fee about 0.5 gwei; a swap 0.00007 to 0.00014 HYPE | measured 2026-11-27 |
| Registry | 0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7 | Montra docs, 2026-12-03 |
| Montra RPC | https://rpc.montramarkets.xyz | Montra docs, 2026-12-03 |
| Montra API | https://api.montramarkets.xyz | Montra docs, 2026-12-03 |
| Elysium inbox (HyperEVM) | 0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff | Montra docs, 2026-12-03 |

- Read every other address (factory, hook, router, lens, token and splitter masters) from the registry. Never hard-code them.
- Several blocks share one timestamp. Time-based rules use block time in seconds, not block counts.
- `CHAIN_ID` 99901 and `REGISTRY` are **Required** settings. The agent checks the chain id against both RPCs at start (see section 6.1).

ELYMM today: it signs for chain 99901, and `npm run check` asks both RPCs for their chain id.

### 2.2 Pool, Router and Trade Rules

- **One pool per token, for life.** A Uniswap v4 pool with the dynamic-fee flag, tick spacing 200 and Montra's launch hook. At launch the whole supply goes into the pool as one locked position, the seed. Nothing can take the seed out. (Montra docs, 2026-12-03)
- **Quote.** `LaunchRouter.quoteExactIn(key, zeroForOne, amountIn)`, called by `eth_call`. It is exact at that block and includes the fee. A refusal reverts `UnexpectedRevert(bytes)` with the reason inside. (Montra docs, 2026-12-03)
- **Trade.** `LaunchRouter.swapExactIn` takes the pool key, the direction, `amountIn`, `minAmountOut`, `recipient` and `deadline`. It is payable when HYPE goes in. Refusals include `Expired`, `InvalidRecipient`, `IncorrectValue` and `TooLittleReceived`. The deadline is inclusive. (Montra docs, 2026-12-03; measured 2026-11-27)
- **Fills.** A swap fills its whole amount or reverts (`PartialFillRejected`). A sent swap cannot be cancelled or replaced: it lands, reverts, or expires at its deadline. (Montra docs, 2026-12-03)
- **No token tax.** The only trade cost is the pool fee, taken in the quote asset on buys and sells alike. (Montra docs, 2026-12-03)
- **The token.** Each token is a clone of Montra's token master: no owner, mint, tax, pause, blacklist or rebase. It has 18 decimals, and its supply only falls, by burn. A genuine token's code hash matches a clone of the master, and its pool's hook passes the registry's `isKnownHook`. (Montra docs, 2026-12-03)
- **Sales.** "Nothing refuses a sale because it is a sale or because of who sends it." A sale may take the price back to the opening price and no further (`PastOpening`); no ordinary sale reaches that limit. (Montra docs, 2026-12-03)

Version 1.0 carried generic checks from other chains. On Montra they become:

| Version 1.0 check | On Montra | Consequence |
| --- | --- | --- |
| Partial fills | Impossible: whole fill or revert | No partial-fill cases; reservations finalize or release (5.5) |
| "Cancelled" orders | A sent swap cannot be cancelled | "Reverted or expired at its deadline" (11.5) |
| Taxes, admin controls | The token has none | Verify the code hash instead (6.1) |
| Critical liquidity removal | The seed never leaves | The liquidity-drop gate watches outside liquidity only (7.5) |
| Pool reserves | v4 has liquidity and price, not reserves | Size by quoted impact and depth probes (11.2) |
| Price-source disagreement | One pool, read by the API and the RPC | Compare the RPC mid with the API price (7.5) |
| Sellability | No sale refused for being a sale | Quote a sale at launch (3.6, step 19) |

### 2.3 Fee Tiers and the Anti-Snipe Fee

Every trade pays one fee, the same on buys and sells, at the tier the creator picked. It is a percentage of the trade amount. The hook takes the creator side and Montra's protocol part in the quote asset, never in the token. Once the LP fee is on (see section 2.4), the pool also charges an LP fee on what the trader pays in. (Montra docs, 2026-12-03)

| Tier (total) | Floor | Protocol | LP fee, past the LP line | Creator side, below / past the line |
| --- | --- | --- | --- | --- |
| 1% (Montra's default) | 1.0% | 0.4% | 0.1% | 0.6% / 0.5% |
| 2% | 1.1% | 0.4% | 0.3% | 1.6% / 1.3% |
| 3% (recommended, 3.2) | 1.3% | 0.4% | 0.5% | 2.6% / 2.1% |
| 5% | 1.8% | 0.4% | 1.0% | 4.6% / 3.6% |
| 10% | 1.8% | 0.4% | 1.0% | 9.6% / 8.6% |

(Montra docs, 2026-12-03. In pips, 1,000,000 = 100%: totals 10,000 to 100,000; protocol 4,000.)

- **Below the LP line** there is no LP fee. Its slice goes to the creator side.
- **Past the LP line** (after the hold, see section 2.4), the LP fee goes to in-range liquidity. For the locked seed's share, the quote side goes to the creator side on buys, and the token side is burned on sells. The "past" creator figures are therefore a floor.
- **The fee only falls.** A single-address recipient may lower the fee to its tier's floor (`lowerTotalFee`) and lock it (`lockFee`). On a split or holders route, the fee is fixed from launch. Montra's hook owner may only lower the protocol part, and the difference goes to the creator side. At the floor, past the line, the creator side keeps 0.5% on the 1% tier and 0.4% on the others.
- **Read the live fee from the pool** (`feeBreakdown`, `poolView`), never from the token.
- **The LP fee is experimental.** Its rates and line may change for future launches. A launched pool keeps the LP fee and line it launched with.

**The anti-snipe fee** (Montra docs, 2026-12-03):

- It is an optional launch term, on buys only. In the launch second a buy pays the start rate, at most 99% (990,000 pips). The rate falls in a straight line, by whole seconds, to the pool's fee within at most 1,800 s.
- Published windows: none, or 99% over 5 s, 10 s, 30 s, 60 s, 300 s, 900 s or 1,800 s. The list may change.
- Every sale is exempt, and so is the creator's first buy inside the launch transaction. Any later buy by the creator pays the rate.
- What it takes above the pool fee goes to the creator side, that is, to the owner's fee route. Montra's part stays its usual share. On a route with holders, the holders' share of it goes to them.
- Read `currentBuyFeeRate(poolId)` at the latest block's time, and `earlyBuyFeeUntil` from `poolConfig(poolId)`. A quote taken in an earlier second overstates the fee, so a minimum output built from it is looser than its percentage.
- The window counts from the launch block. A launch posted through the HyperEVM inbox takes its posting time as its block time, so its first seconds may pass before anyone can trade.
- Montra's site shows the fee as how many times the pool's price a buy pays. It asks a buyer to accept a buy above 10%.
- Usage: 24 of 208 recent launches used one, mostly 5 s (measured 2026-11-27).

```
buy fee rate at time t, in pips:
  B(t) = S - floor( (S - T) x (t - t0) / W )    while t0 <= t < t0 + W
  B(t) = T                                       from t0 + W on
S = start rate (990,000)   T = pool fee   W = window in s   t0 = launch block time
```

Section 3.4 gives the schedule for the recommended terms.

### 2.4 Opening, Graduation and the LP Line

Rows open at a market cap set in the quote asset when Montra publishes them, "aimed at about $3.5k". The 2026-11-27 HYPE rows opened at 42.27 HYPE (42271571026374657220 wei; $2,793 at $66.07). The lines are fixed multiples of the opening price. A custom supply changes neither the lines nor the opening market cap (within about 1%). (Montra docs, 2026-12-03; /api/config 2026-11-27)

| Point | Price vs opening | Market cap | Net buying to reach it | Supply bought |
| --- | --- | --- | --- | --- |
| Opening | 1× | 42.27 HYPE | 0 HYPE | 0% |
| Half the supply | 4× | 169.1 HYPE | 42.27 HYPE | 50% |
| Graduation, 28,200 ticks | 16.77× (about 16.8×) | 709 HYPE | 130.9 HYPE | 75.6% |
| LP line, 49,600 ticks | 142.56× (about 142.6×) | 6,026 HYPE | 462.4 HYPE | 91.6% |

(computed for a 42.27 HYPE opening; buying before fees, against the seed alone)

- **Graduation** changes no fee. It is a milestone only.
- **The LP line hold.** The LP fee switches on with the first trade after the price has spent 10 minutes in total past the line. Time below the line pauses the clock; it never resets it. (Montra docs, 2026-12-03)
- **Seed arithmetic** for price multiple m and opening market cap MC0 (Montra docs, 2026-12-03; the last two lines computed):

```
share of supply bought      = 1 - 1/sqrt(m)
quote taken by the seed     = (sqrt(m) - 1) x MC0
price move of q HYPE at m   = (1 + q / (MC0 x sqrt(m)))^2 - 1
execution shortfall         = about half the price move
```

- **Early price impact is large** (computed, 42.27 HYPE opening). 0.21 HYPE moves the price +1%; 1.5 HYPE (about $100) +7%; 15 HYPE (about $990) +84%. A `MAX_IMPACT_BPS` cap of 100 bps (**Proposed**) allows a trade of about 0.42 HYPE at the opening, 1.7 HYPE at graduation and 5 HYPE at the LP line. Early trade sizes are set by depth, not by budgets (see section 11.2).
- **Measured $1,000 buys** (measured 2026-11-27): impact 19.8% on a $5.8k-cap token, 8.8% at $37k, 2.8% at $402k and 0.53% at $3.3M. The mid after a trade moved about twice the shortfall.
- **Outside liquidity.** Anyone may add or remove liquidity beside the seed. It earns nothing below the LP line. The narrowest range is one tick spacing: 200 ticks, 2.02%. Real outside liquidity was seen on few pools; one operator ran 24-band ladders on 21 pools. On $40k to $55k tokens, the price crossed a 2.02% band within 15 s in 30% to 47% of samples. (Montra docs, 2026-12-03; measured 2026-11-27)

### 2.5 Fee Routes, Claims and Holder Rewards

The creator chooses at launch where the creator side goes (Montra docs, 2026-12-03):

| Route | How it is set | Who can change it later | Fee levers |
| --- | --- | --- | --- |
| Single address | At launch, or `updateRecipient` | That address, with no accept step | Lower to the floor; lock |
| FeeSplitter, 2 to 4 slots | At launch, or a new splitter then `updateRecipient` | Nobody; each slot holder may `rotate` its own slot | None: fee fixed |
| Holders (HOLDERS = address(1)) | At launch, or `updateRecipient` to the token | Nobody, ever | None: fee locked |

**Claims.**

- `LaunchHook.claim(poolId, to)`: only the pool's current recipient may call it. It sweeps, harvests the seed's fees and pays the whole tab (`LaunchLens.creatorClaimable`) to `to`. (Montra docs, 2026-12-03)
- It pays native HYPE, with no Transfer log. If `to` cannot accept HYPE, it reverts `NativeTransferFailed`. Gas is 135k to 224k. (measured 2026-11-27)
- Do not use `claimTab`. It pays only the already-swept tab, and it returned 0 while 27.7 HYPE was claimable. (measured 2026-11-27)

**The FeeSplitter** (Montra docs, 2026-12-03; ABIs build 971ade7; measured 2026-11-27):

- It is ownerless. It has 2 to 4 slots whose shares sum to 10,000. The shares never change. It has no fee lever, and a pool launched with a splitter has `feeLocked` true from birth.
- `distribute()`, open to anyone, pulls the pool's claim into the splitter and divides it into owed amounts. `owed(addr)` reads a slot's owed amount.
- `collect(to, amount)` pays the caller's own owed amount to `to`.
- `rotate(to)` moves only the caller's own slot, and the slot's owed amount moves with it. It emits `Rotated(slot, oldRecipient, newRecipient)`. It refuses the hook, the factory, the vault, the quote asset, and other launches' tokens and splitters.
- A slot may rotate to HOLDERS, one-way, unless the token already holds a slot. A HOLDERS slot can never be redirected, and nothing is ever paid to address(1).
- Launch simulations: [HOLDERS 8,000, bot 2,000] was accepted. Shares summing to 9,999, duplicate recipients, 5 slots and the quote asset as a recipient were refused.
- Gas: `distribute` 250,633; `collect` 90,128; `rotate` 81,621.
- The splitter master's bytecode has not been independently checked (see section 2.7).

**Holder rewards** (Montra docs, 2026-12-03):

- They exist only on a holders route or with a HOLDERS slot. `LaunchToken.distribute()`, open to anyone, pulls the holders' share and streams it over 3,600 s. An amount under 1% of what is still streaming waits for more.
- A holder may call `claimRewards()` at any time. Anyone may call `pushRewards(holders)` for 25 bps of each payout. Pushes reach only accounts with no code or with an EIP-7702 delegation.
- Montra's keeper pushes "as a rule a token's holders about once a day"; how often "is Montra's setting, not a promise".
- Excluded from rewards: the PoolManager, the hook, the token, 0x…dEaD and address(1).
- Rewards on our own token holdings arrive as plain HYPE. The ledger books them as `holder_reward`, and reconciliation expects them (see sections 5.4 and 5.8).

**Fixed for good at launch:** the quote asset; the tier (it can only fall, and only on a single-address route); the anti-snipe terms; a split or holders route and its shares; the name, symbol, metadata and profile; the first buy. (Montra docs, 2026-12-03)

### 2.6 Send Route, RPC Limits and Ordering

**What changed.** The 2026-12-03 docs replace the send route of the 2026-11-27 docs. Version 1.0 and its review were written against the older route.

| Topic | 2026-11-27 docs (superseded) | 2026-12-03 docs (current) |
| --- | --- | --- |
| Montra RPC sends to | The HyperEVM inbox | Elysium's sequencer, as signed; never the inbox |
| What it carries | Montra transactions only; others refused ("scope") | Any standard signed transaction for 99901 |
| Other transactions | Self-posted through the inbox | Any Elysium RPC reads and sends |
| Send limits | Per account: 10 a minute, 1,500 a day (600 non-trade), 4 in flight | Across everyone: 96 in flight, 50 begun a second |
| Size and type | 8 KiB; contract senders refused | 32 KiB; no blobs; no set-code |
| Refusal states | Barred after 3 drops an hour; `montra_sendStatus` | "Maybe-sent"; 5 in a row lock sends for 30 s |
| Fees | "Only the base fee is charged" | Silent; tips measured as charged in full |

**Current rules** (Montra docs, 2026-12-03):

- Every attempt counts against the connection's and the network's limits, refused or not.
- **Maybe-sent.** When the sequencer may have taken a send (a timeout or a cut connection), the RPC says so. Read the receipt or the nonce before sending again. After 5 such answers in a row, sends are refused for 30 s.
- Self-posting into the HyperEVM inbox still works. But the signed transaction then waits in public on HyperEVM, where others can trade ahead of it. Inbox runs took 9 s median, 16 s at p90 and up to 125 s (measured 2026-11-27). This design never uses the inbox (see section 11.6).

| Montra RPC limit | Value (Montra docs, 2026-12-03) |
| --- | --- |
| Read budget | 6,000 weight a minute per IPv4 address or IPv6 /64; 12,000 per /48 |
| Weights | Plain read 1; call or estimate 2; block receipts 5; log query 10 |
| Network overload | Past 240,000 a minute overall, only callers under 25% of their minute are served |
| Batches | At most 50 calls, at most 5 of them `getLogs` or `getBlockReceipts` |
| `eth_getLogs` | 10,000 blocks (100,000 with a contract and an indexed topic); 10,000 logs |
| Over budget | HTTP 429 with retry-after (JSON-RPC -32005); a batch over 50 refused whole (-32600) |
| Not served | Filters, subscriptions, websockets, `eth_sendTransaction`, signing, admin, debug |

- Also not served (measured 2026-11-27): `eth_call` state overrides, `eth_simulateV1` and traces. `eth_createAccessList` is served. A 429 waited up to 45 s.
- 10,000 blocks is about 26 min of chain; 100,000 blocks is about 4.3 h (computed).
- Consequences: reads are polled, never subscribed. Agents on one server share one IP's read budget, so the portfolio supervisor divides it (see sections 6.3 and 11.6). Retries are paced, because every attempt counts.

**Ordering** (Montra docs, 2026-12-03; measured 2026-11-27):

- One sequencer sets the order, and how it does so may change. "Assume a competitor sees what you see."
- A trade runs in the order it arrives. No private mempool, private RPC or MEV protection is documented.
- Tips were charged in full (210 of 210). The higher tip came first in 79.5% of measured pairs (97 of 122). The docs do not explain tip ordering.
- At about 6.4 blocks a second, a "same block" test misses most sandwiches. Use time windows.
- Montra sees 170 to 240 swaps a minute. LaunchRouter carries only 19% to 29% of them; bots use their own contracts and the Universal Router. 0 of 180 sampled trades came through the inbox.
- "Nothing here promises you the same treatment as Montra's keeper."
- Controls: see sections 11.1 and 11.2.

ELYMM today: every send goes to `MONTRA_RPC_URL` (default https://rpc.montramarkets.xyz), and reads go to `READ_RPC_URL` (default: the same). It sends a 0 tip and a fee cap of 2 × the base fee (src/send/fees.js). `TIP_GWEI` 0 gwei (**Required**) makes this a named setting (see section 11.2). Its pacing (`SEND_PER_MIN` 9 per min and `SEND_GAP_MS` 6,500 ms, both **Proposed**) was sized for the old route and is kept (see section 11.6).

**Unverified: the operator's own non-swap sends.** FeeSplitter `distribute` and `collect`, plain HYPE transfers, `approve` and LaunchToken `distribute` have not been tested from the operator's wallets through the 2026-12-03 route. Third parties' PositionManager and contract transactions did land through the sequencer (69 of 69 outside-liquidity transactions in 320k blocks; measured 2026-11-27). Verify with one live send of each type, at most `MIN_TRADE_QUOTE` 0.05 HYPE (**Proposed**), before go-live (see section 3.6, step 24, and section 11.6).

**Unverified: Montra's RPC may stop sending.** Montra's site is prepared to announce that its RPC no longer sends transactions: its code knows notice stages for this. No source shows such a notice live, and the 2026-12-03 docs still describe the RPC as sending. If it happens, ELYMM refuses every send as "nothing was sent", naming `MONTRA_RPC_URL`. Point that setting at another Elysium RPC and restart. Elysium's public RPC (https://rpc.elysium.kinetiq.xyz) is shared and rate-limited; Kinetiq advises a provider's node for production (ELYMM README). See sections 10.5 and 11.6.

### 2.7 Market Data, Programmes and Open Checks

**The Montra API** (read-only, no key; `MONTRA_API_URL`; Montra docs, 2026-12-03):

- `/api/config`: chain, addresses, launch fee and rows. `/api/tokens`: sorts, quote and creator filters, up to 100 a page. `/api/tokens/{token}`: card, terms, stats and a live pool read.
- Per token, under `/api/tokens/{token}`: `/trades` (newest first, up to 200), `/candles`, `/holders`, `/liquidity` (hourly), `/events` (claims, sweeps, fee changes, graduation, LP fee on) and `/rewards`.
- Candles: 1m, 5m (the default), 15m, 1h, 4h or 1d; up to 2,000 a request, oldest first. Empty buckets are omitted. A candle's open is its first trade, not the previous close. Prices are in the quote asset per whole token. Volumes are pool-side and exclude the hook fee.
- SSE streams at `/api/stream` and `/api/tokens/{token}/stream`, with a ping every 15 s; 12 streams per IPv4 address or IPv6 /64. Montra's API and RPC offer no websockets.
- Over its limits: 429; under load, 503 with retry-after.

**Data lags** (measured 2026-11-27): SSE 4.6 to 11 s behind block time; CDN cache 3 s for trades and 5 s for candles; the indexer 3 to 52 blocks behind. The RPC is the source for trading decisions. The API serves backfill, context and a price cross-check (see sections 7.2 and 7.5). ELYMM today never calls the API.

**Prices move fast** (measured 2026-11-27). One-minute moves at p90 were 1.9% on LiquidV, about 4% on SARMY and about 10% on TOKOS; at p99, up to 28%. Activity comes in bursts.

**Programmes** (Montra docs, 2026-12-03):

- The builder programme never pays on volume. It also pays nothing on trades by a token's creator in its own token, buys inside an anti-snipe window, or anything judged wash trading or self-dealing.
- The airdrop counts nothing for trading a token you launched, buying and selling in one transaction, or moving liquidity. Bot activity is removed.
- So the owner's trading in his own token earns no programme credit (inference).

**Open checks.** These items are unverified or may change. Each is checked before go-live, or before the feature that depends on it.

| Item | Status | How to verify | Matters for |
| --- | --- | --- | --- |
| Operator's own non-swap sends | Untested on the 2026-12-03 route | One live send of each type, at most 0.05 HYPE | 3.6, 11.6 |
| Montra RPC stops sending | Site prepared to announce it; no live notice found | Watch site and docs; keep `MONTRA_RPC_URL` switchable | 11.6 |
| Websockets on Elysium or provider nodes | Unchecked | One subscription attempt per endpoint | 7.2 |
| `/api/tokens` volume sort; HYPE in the quote filter | Unverified | One API call each | 9.3 |
| Launch fee and HYPE rows | Verified for 2026-11-27 only | Read on chain on launch day | 3.6 |
| Splitter master bytecode | Not independently checked | Confirm the splitter clones the factory's master | 3.6, 6.1 |
| Why tips order trades | Measured, undocumented | Not needed while `TIP_GWEI` is 0 gwei | 11.2 |
| LP fee terms | Experimental | Re-read the docs at the LP gate | 11.6 |
| Keeper pushes on split tokens | "Not a promise" | Watch `/rewards` and `/events` | 5.4 |

## 3. Launch Parameters for the Owner's Token

Montra writes most launch terms into the pool for good, in one transaction. This section gives each choice, the recommendation and its cost, and ends with a checkable launch-day list. The terms are **Owner decision** settings in the Launch area of the settings register (see section 15). The chosen values go into the token registry (see section 6.1).

**Who launches.** The owner launches the token, not the bot. Launch from `OWNER_ADDRESS`, or from a dedicated launch wallet listed in the wallet registry, through Montra's site or a reviewed script. The wallet that calls `launch` is the creator, and it receives the first-buy tokens. The hot wallet never launches: its allowlist has no factory call (see section 11.4). Of the launch tokens, it holds only those the owner assigns to Module B (see section 3.5).

### 3.1 Irreversible Choices and the Quote Asset

| Choice | Options | Recommendation | Can it change later? |
| --- | --- | --- | --- |
| Quote asset, `LAUNCH_QUOTE` | HYPE, KNTQ, MONTRA, stock or leveraged tokens | HYPE | Never |
| Fee tier, `LAUNCH_FEE_TIER` | 1%, 2%, 3%, 5%, 10% | 3% (3.2) | Never up; down only on a single-address route |
| Fee route, `LAUNCH_FEE_ROUTE` | Splitter, single address, holders | FeeSplitter (3.3) | Splitter: never; slots can rotate |
| Split shares, `LAUNCH_SPLIT_SHARES` | 2 to 4 slots summing 10,000 | hot 8,000, cold 2,000 | Never |
| Anti-snipe, `LAUNCH_ANTI_SNIPE_WINDOW_SEC` | None, or 99% over 5 s to 1,800 s | 99% over 300 s (3.4) | Never |
| First buy, `LAUNCH_FIRST_BUY_HYPE` | 0 HYPE or more, fee included | Owner decision (3.5) | Only possible in the launch |
| Supply | 1e9 to 1e15 whole tokens | 1,000,000,000 (row default) | Only falls, by burn |
| Name, symbol, metadata, profile | Text, image, links | Final before launch | Never |

The row sets the rest: the opening market cap, the graduation and LP lines, and the LP fee (see section 2.4).

**Quote asset: HYPE.** `LAUNCH_QUOTE` HYPE (**Owner decision**).

- Gas is HYPE. Fees, budgets and gas are then one asset, and there is no issuer risk.
- Creator fees arrive in HYPE, and every limit in this document is in HYPE.
- MONTRA-quoted rows open deeper (near $11.5k, with about 4× the HYPE rows' depth). But a HYPE buy of a MONTRA-quoted token also crosses MONTRA's own pool and pays its fee. KNTQ rows opened near $1.8k. (/api/config 2026-11-27; Montra docs, 2026-12-03)
- Stock and leveraged quotes carry the quote token's own risks.

### 3.2 Fee Tier and Economics

`LAUNCH_FEE_TIER`: 3% recommended (**Owner decision**). With a splitter route the tier is fixed forever.

**Creator income per 100 HYPE of outside volume** (computed from section 2.3). The hot and cold columns use the recommended split of 8,000 and 2,000.

| Tier | All of the creator side, below / past the line | Hot slot (80%), below / past | Cold slot (20%), below / past |
| --- | --- | --- | --- |
| 1% | 0.60 / 0.50 HYPE | 0.48 / 0.40 HYPE | 0.12 / 0.10 HYPE |
| 2% | 1.60 / 1.30 HYPE | 1.28 / 1.04 HYPE | 0.32 / 0.26 HYPE |
| 3% | 2.60 / 2.10 HYPE | 2.08 / 1.68 HYPE | 0.52 / 0.42 HYPE |
| 5% | 4.60 / 3.60 HYPE | 3.68 / 2.88 HYPE | 0.92 / 0.72 HYPE |
| 10% | 9.60 / 8.60 HYPE | 7.68 / 6.88 HYPE | 1.92 / 1.72 HYPE |

Past the line, buys add the seed's quote-side LP share, so the "past" figures are a floor.

**Round trips: outside traders and the bot.** Each side of a round trip pays the tier. For an outside trader the fee-only loss is 1 − (1 − tier)², about 2 × tier. The price must also move enough to cover the entry and exit price impact. Our own trades pay the same fee, but later our slots get the creator side back through the splitter. Per side, the hot wallet nets the tier minus 0.8 × the creator side. Hot and cold together lose only the tier minus the creator side: below the line, the protocol's 0.4%.

| Tier | Outside trader, fees only | Hot wallet net, below / past | Hot and cold together, below / past |
| --- | --- | --- | --- |
| 1% | 1.99% | 1.04% / 1.20% | 0.80% / 1.00% |
| 2% | 3.96% | 1.44% / 1.92% | 0.80% / 1.40% |
| 3% | 5.91% | 1.84% / 2.64% | 0.80% / 1.80% |
| 5% | 9.75% | 2.64% / 4.24% | 0.80% / 2.80% |
| 10% | 19.0% | 4.64% / 6.24% | 0.80% / 2.80% |

(computed round trips, both sides; all figures before price impact. A round trip measured on a 5% pool cost 9.67%, close to the 9.75% above. The self-rebate was measured to the wei on a live token: 0.24 HYPE. Both measured 2026-11-27.)

- The rebate arrives later, through `distribute` and `collect`, never inside the trade. It is booked as `self_rebate`, never as income (see section 5.4).
- The first buy's creator-side fee returns the same way. It is booked as `self_rebate` on owner capital.

> **Rule:** Every cost check uses the gross round-trip cost: 2 × pool fee + quoted impact of the planned trade. No check credits the self-rebate. This covers Module B's no-sell-below-cost rule (see section 8.5) and Module A's cost floor (see section 9.5).

> **Why:** The rebate comes later, only if `distribute` and `collect` succeed, and 20% of it goes to the cold slot, which the bot cannot spend. Counting it would let the bot trade more because it trades. That is the self-funding loop that owner decision 4 excludes.

**Outside volume needed per 10 HYPE of creator income** (computed):

| Tier | Below the line | Past the line | Hot slot alone, below the line |
| --- | --- | --- | --- |
| 1% | 1,667 HYPE | 2,000 HYPE | 2,083 HYPE |
| 2% | 625 HYPE | 769 HYPE | 781 HYPE |
| 3% | 385 HYPE | 476 HYPE | 481 HYPE |
| 5% | 217 HYPE | 278 HYPE | 272 HYPE |
| 10% | 104 HYPE | 116 HYPE | 130 HYPE |

The figures scale linearly. 30 HYPE of creator fees needs about 1,154 HYPE of outside volume on 3% (1,442 HYPE for the hot slot alone), and 5,000 HYPE on 1%.

**Funding the pilot budgets.** Take the pilot suggestions `A_CEILING_MAX_HYPE` 10 HYPE and `B_CEILING_MAX_HYPE` 5 HYPE (both **Owner decision**). Both ceilings reach their caps at a treasury value of 40 HYPE: 25% and 15% of 40 HYPE are 10 HYPE and 6 HYPE, and Module B is capped at 5 HYPE. From fees alone on 3%, 40 HYPE takes about 1,538 HYPE of outside volume below the line, or 6,667 HYPE on 1%. 1,538 HYPE is about $101,600 at $66.07 per HYPE (/api/config 2026-11-27; display only). Until then the ceilings are smaller, or the owner adds capital, booked as `owner_deposit` (see sections 5.2 and 5.4).

**The trade-off.**

- A higher tier earns more per HYPE of outside volume. But every outside trader pays more, so short-term traders trade less, or not at all. Montra's default is 1%.
- On 3%, the creator side is 4.3 times the 1% tier's, and an outside round trip costs 5.91% in fees. On 5% and 10%, it costs 9.75% and 19.0%.
- The tier is also our own cost. Module B's sells and Module A's signals must clear the round trip (see sections 8.5 and 9.5).
- With a splitter the tier can never be lowered. It is chosen once.

**Recommendation: 3%.** The creator side earns 2.6% below the line and 2.1% past it. The floor, 1.3%, matters only on a single-address route.

> **Note:** Version 1.0 scored moves of +0.3% (5 min), +0.8% (15 min) and +1.2% (1 h) as stabilization. On every tier these are below the outside round trip (1.99% on 1%, 5.91% on 3%) and inside Montra's one-minute noise (see section 2.7). Version 2.0 counts the 1 h higher low only if it exceeds `A_COST_FLOOR_K` 1.0 (**Proposed**) × the round-trip cost (see section 9.5). The 15 min and 5 min tests become "no new low" tests, with no size. Module B's 50 bps candle thresholds (`CANDLE_DROP_BPS`, `CANDLE_RISE_BPS`, both **Proposed**) are flow triggers, not profit signals; its no-sell-below-cost rule protects it (see section 8.5).

**The LP line and liquidity provision.** The LP fee starts 10 minutes (in total) after the price passes the LP line: 142.56× the opening, about 6,026 HYPE of market cap, after about 462 HYPE of net buying. On 3% it then takes 0.5% of each trade for in-range liquidity, and the creator side falls from 2.6% to 2.1%. Below the line, outside liquidity earns nothing. A position that others' trades fill pays no hook fee on what it buys or sells; the traders who fill it pay theirs (Montra docs, 2026-12-03). Such a position could turn inventory over without the pool fee, but it fills only when others choose to trade against it (adverse selection). A position of ours would also sit in a range at least 2.02% wide, which fast pools cross in seconds, and the operator's PositionManager sends are untested (see sections 2.4 and 2.6). So liquidity provision has no income case before the line. `LP_ENABLED` stays false (**Required**) until the gate in section 11.6 passes. The economics and tests are in section 14.

### 3.3 Fee Recipient Route and Wallet Layout

`LAUNCH_FEE_ROUTE` FeeSplitter and `LAUNCH_SPLIT_SHARES` hot 8,000, cold 2,000 (both **Owner decision**, recommended). The bot then collects its slot with `FUNDING_MODE` splitter (**Owner decision**; ELYMM's default is off), every `FUNDING_EVERY_MIN` 60 min (**Proposed**). See section 5.2.

| Option | Shares (of 10,000) | Status | Fee levers later |
| --- | --- | --- | --- |
| A. Splitter, hot and cold | hot 8,000, cold 2,000 | Recommended | None; each slot can rotate |
| B. Splitter with HOLDERS | hot 6,000, cold 2,000, HOLDERS 2,000 | Allowed | None; the HOLDERS slot is permanent |
| C. Single cold recipient | cold 100% | Allowed | Lower, lock, hand on, convert |
| D. Single hot recipient | hot 100% | Not allowed | The server's key would control all |

**A. Splitter, hot 8,000 and cold 2,000 (recommended).**

- Pros: the bot funds itself with no human step. It calls `distribute`, then `collect` for its own slot, and books the amount from the receipt (see section 5.2). A stolen hot key never reaches the cold slot's 20%. It cannot redirect the pool, or lower or lock the fee: the splitter is the recipient for good.
- Cons: the tier is fixed forever. A stolen hot key can `rotate` the hot slot to an address the thief controls, with its owed amount; 80% of all future creator fees are then lost for good. The cold slot's share waits in the splitter until the owner collects it with the cold key.
- Later: each slot holder can rotate its own slot, for key rotation (see section 4.2). A slot can be rotated to HOLDERS, one-way. The shares and the tier never change.
- A smaller hot share (for example hot 5,000, cold 5,000) limits what a stolen hot key can take. It slows automatic funding by the same proportion.

**B. Splitter with HOLDERS: hot 6,000, cold 2,000, HOLDERS 2,000 (allowed).**

- Pros: token holders earn HYPE, streamed over 3,600 s. Nobody can ever take the HOLDERS slot.
- Cons: the treasury receives 20% less. Our own token holdings earn `holder_reward`, a second rebate the ledger must keep apart (see section 5.4). Pushes arrive unannounced, so reconciliation must expect them (see section 5.8). A large early buyer that holds earns back part of the anti-snipe fee it paid. Montra's keeper pushes are not promised.
- Later: as A. The HOLDERS slot itself can never move.

**C. Single cold recipient (allowed).**

- Pros: a stolen hot key controls nothing of the fee stream. The owner keeps every lever: lower the fee to the floor, lock it, hand it on, or later convert to a splitter or to holders.
- Cons: no automatic funding. The owner claims with the cold key (`LaunchHook.claim`) and tops up the hot wallet by hand, booked as `top_up_from_reserve`; `FUNDING_MODE` is off. The cold key signs every claim and top-up, and whoever holds it can redirect all future fees with no accept step.
- Later: `lowerTotalFee`, `lockFee`, or `updateRecipient` to another address, a new splitter or the holders. A move to a splitter or to the holders is one-way, and it fixes the tier from then on.

**D. Single hot recipient (not allowed).**

- The hot key is on the server. Whoever holds it could redirect 100% of the fees with no accept step, and lower and lock the fee. ELYMM's `FUNDING_MODE` recipient keeps such a recipient's key on the server and warns of this risk at start. Version 2.0 forbids it (see section 5.2).

A holders-only route sends every fee to holders. The treasury would then have no fee income and run on owner capital alone, so this design does not use it.

> **Rule:** The hot wallet is never the pool's sole recipient. In splitter mode the agent refuses to start unless the pool's recipient is `SPLITTER` and the splitter lists the hot wallet. With a single cold recipient (option C, `FUNDING_MODE` off), it refuses to start unless the pool's recipient is `COLD_RESERVE_ADDRESS` (see sections 5.2 and 6.1).

ELYMM today refuses to start if the splitter does not list the trading wallet, but only warns if the pool's recipient is not the splitter (src/funding/claim.js). Version 2.0 makes both a refusal.

**Wallet layout** (per token; all in the wallet registry, see section 7.1):

| Wallet | Key | Holds and does | Setting |
| --- | --- | --- | --- |
| Hot trading wallet | On the server; plain EOA | Trades; collects the hot slot; capped at A + B ceilings + gas reserve | Its keystore (4.2) |
| Cold reserve | Never on the server | Cold slot; receives every sweep; source of owner top-ups | `COLD_RESERVE_ADDRESS` |
| Owner wallet | Owner only | Launches; holds the owner's launch tokens; never a bot destination | `OWNER_ADDRESS` |
| FeeSplitter | None; ownerless contract | The pool's fee recipient, for good | `SPLITTER` |

- The hot wallet keeps `GAS_RESERVE_HYPE` 0.1 HYPE (**Proposed**) for gas. The cold reserve needs at least 0.01 HYPE to sign `collect`, top-ups and any rotation: about 100 collects at 1 gwei (computed; see section 5.2).
- ELYMM today sweeps the hot wallet's excess to `OWNER_ADDRESS`. Version 2.0 sweeps only to `COLD_RESERVE_ADDRESS` (see sections 5.2 and 11.4).

```
outside trade on a 3% pool (fee in HYPE)
   |-- 0.4% --> Montra protocol
   '-- 2.6% --> creator side, held by the LaunchHook
                      |
          distribute(): anyone; the bot every FUNDING_EVERY_MIN
                      v
                  FeeSplitter
          owed 80% /          \ owed 20%
                  v            v
  hot wallet <-- collect     collect (owner, cold key) --> cold reserve
  hot wallet ---- sweep of excess over the hot cap -----> cold reserve
  cold reserve -- top-up, owner only, booked -----------> hot wallet
```

**Rotating a slot.** Rotation moves a slot to a new key. Only the slot's holder can sign it, so rotating the hot slot needs the old hot key, used by hand outside the agent: ELYMM's allowlist never sends `rotate`. The slot's owed amount moves with it. The owner's key-rotation procedure is in section 4.2.

**Alerts.** The agent watches for `Rotated` on the token's splitter and for `RecipientUpdated`, `TotalFeeUpdated` or `FeeLocked` for its pool. A changed recipient or a moved hot slot sets EMERGENCY. A fee change stops new orders until the owner confirms the new terms in the token registry (see section 7.5). A moved cold slot raises a CRITICAL alert and stops sweeps (see sections 10.5 and 12.1). On a splitter route none of these happens in normal operation. Montra's `/events` route also lists fee changes; it does not name recipient changes (Montra docs, 2026-12-03).

### 3.4 Anti-Snipe Fee

`LAUNCH_ANTI_SNIPE_WINDOW_SEC`: 300 s from 99% (**Owner decision**, recommended).

| Time after launch | Buy fee rate | A buy pays, times the pool's price |
| --- | --- | --- |
| Launch second | 99.0% | 100× |
| 10 s | 95.8% | 23.8× |
| 30 s | 89.4% | 9.4× |
| 1 min | 79.8% | 4.95× |
| 2 min | 60.6% | 2.54× |
| 3 min | 41.4% | 1.71× |
| 4 min | 22.2% | 1.29× |
| 5 min | 3.0% (the pool fee) | 1.03× |

(computed for a 3% pool: the rate falls by 3,200 pips, 0.32 percentage points, a second)

| Window (from 99%) | Rate at 10 s | At 1 min | At 5 min |
| --- | --- | --- | --- |
| 5 s | 3.0% (ended) | 3.0% | 3.0% |
| 30 s | 67.0% | 3.0% | 3.0% |
| 60 s | 83.0% | 3.0% | 3.0% |
| 300 s (recommended) | 95.8% | 79.8% | 3.0% |
| 900 s | 97.9% | 92.6% | 67.0% |
| 1,800 s | 98.5% | 95.8% | 83.0% |

(computed for a 3% pool)

**Why 300 s.**

- Snipers buy in the first seconds. A 5 s window ends before most people can see the token: the API stream lags 4.6 to 11 s (see section 2.7).
- Over 300 s, real buyers see a falling price they can wait out, while a sniper pays up to 100 times the pool's price. What snipers pay above the pool fee goes to the owner's route and is booked as `fee_collected_outside`.
- 900 s and 1,800 s keep real buyers out longer for little extra protection.

**Effects on this design.**

- **No bot buys while the fee is above the pool fee.** ELYMM's `anti_snipe` check refuses a buy while the buy fee is above the total fee, while `earlyBuyFeeUntil` is after the block time, or when any of these readings is missing. Module B enters WARMUP only after the window ends (see sections 7.6 and 8.2).
- **Sales pass the check, but Module B does not sell in the window.** Section 7.6 holds it in RISK, with no buys and no sells, until the buy fee is back to the pool fee. It could hold tokens then only if the owner assigned launch tokens (see section 3.5).
- **The creator's first buy is exempt** (see section 3.5). Any later buy from the launch wallet pays the full rate.
- **Never launch through the HyperEVM inbox.** A launch posted there takes its posting time as its block time, and the window may pass before anyone can trade. Send the launch to an Elysium RPC (see section 3.6).
- **On a route with holders** (option B in section 3.3), the holders' share of the anti-snipe fee goes to them, so a sniper that holds earns part of it back.
- **Row ids are not fixed.** On 2026-11-27 the 3% HYPE row with 99% over 300 s was configId 27 (configId 2 had no window). Find the row by its terms on launch day, never by a stored id (see section 3.6).

### 3.5 First Buy and Launch Inventory

`LAUNCH_FIRST_BUY_HYPE`: none until the owner sets it (**Owner decision**); 0 HYPE or more, fee included.

What it is (Montra docs, 2026-12-03):

- The creator's own buy, inside the launch transaction. It is the only buy nobody can trade ahead of.
- It pays the pool fee and never the anti-snipe fee. Its creator-side part (2.6% on 3%) returns through the owner's route as `self_rebate` on owner capital.
- `firstBuyAmount` includes the fee. On a HYPE row the transaction's value must equal the launch fee plus `firstBuyAmount` exactly, or it reverts `IncorrectValue`.
- `firstBuyMinOut` is the fewest tokens accepted; below it the launch reverts `FirstBuySlippage`. The output is fixed by the row, so set it to 99% of the simulated output; it guards only against a row change. Montra's site does the same.
- The tokens go to the wallet that calls `launch`, the creator.

| First buy | Share of supply | Price after | Market cap after | Fee returned via the route |
| --- | --- | --- | --- | --- |
| 1 HYPE | 2.24% | 1.05× | 44.2 HYPE | 0.026 HYPE |
| 2 HYPE | 4.39% | 1.09× | 46.2 HYPE | 0.052 HYPE |
| 5 HYPE | 10.3% | 1.24× | 52.5 HYPE | 0.13 HYPE |
| 10 HYPE | 18.7% | 1.51× | 63.9 HYPE | 0.26 HYPE |
| 20 HYPE | 31.5% | 2.13× | 90.0 HYPE | 0.52 HYPE |

(computed for the 3% tier and a 42.27 HYPE opening: share = 0.97 × A / (42.27 + 0.97 × A) for a first buy of A HYPE, so 1 HYPE buys about 22.43 million tokens. Simulated first buys of 1 HYPE gave 22,432,117 tokens on the 3% row and 22,884,051 on the 1% row, as the formula gives with each tier's fee; simulated 2026-11-27.)

- A larger first buy gives the owner more of the supply at the lowest price, as inventory nobody front-ran.
- It also makes the owner the largest early holder, and it lifts the price that outside buyers first see. Selling it later moves the price as much as buying it did (see section 2.4).
- It is owner capital, never fee income (see section 5.4).

**Launch inventory.** The first-buy tokens belong to the owner. The system never trades them, except the share the owner assigns to Module B.

`B_START_INVENTORY_PCT`: 0% (**Owner decision**); 0% to 100% of the first-buy tokens.

1. The owner assigns by an operator command after launch, and moves the tokens from the launch wallet to the hot wallet. The ledger books an `owner_deposit` of tokens and a Module B lot (see sections 5.4 and 5.6).
2. The lot's cost per token is `firstBuyIn` ÷ `firstBuyOut` from `TokenLaunched`, fee included.
3. The lot's cost counts inside Module B's ceiling. An assignment larger than the ceiling's free room is refused.
4. The unassigned rest stays with the owner. The system never trades it.

Effects on Module B (see sections 8.5 and 8.6):

- Module B's band is its token value divided by its total value (HYPE plus tokens). Tokens with little Module B HYPE put it above `B_BAND_MAX_PCT` 60% (**Proposed**). Module B then makes no buys, and sells `B_HEAVY_SELL_SHARE_PCT` 50% (**Proposed**) of each green candle's organic net buying.
- To start inside the band (`B_BAND_MIN_PCT` 10% (**Proposed**) to `B_BAND_MAX_PCT` 60%), assign tokens that cost 10% to 60% of Module B's ceiling. At cost, the token share is the lot's cost divided by the ceiling. The band itself uses liquidation value, which differs from cost by the price move, the sell fee and impact (see section 8.6).
- Example: a Module B ceiling of 5 HYPE. Assign tokens that cost 2 HYPE; 3 HYPE of the ceiling stays free for buying. The token share starts near 40%, inside the band.

### 3.6 Verify at Launch: Launch-Day Checklist

Work through the steps in order. Each step has a pass condition; stop at the first failure. Values in the steps are the recommended terms; where the owner chose other terms, use those. The owner signs every launch transaction. The agent signs nothing before step 24. Each result goes into the audit log (see section 12.3).

**Before launch**

1. **Create the wallets.** A new hot wallet for this token (plain EOA, key on the server only), the cold reserve and the launch wallet (`OWNER_ADDRESS` or a dedicated one). Pass: no address has code; the cold key is not on the server.
2. **Register the wallets.** Add each to the wallet registry with its role: hot, cold_reserve, owner, and creator for the launch wallet. Pass: all are listed before the launch, so the first buy never counts as organic (see section 7.1).
3. **Fund the launch wallet** with the launch fee, `LAUNCH_FIRST_BUY_HYPE` and at least 0.01 HYPE for gas (a split launch with a first buy was simulated at about 1.44M gas on 2026-11-27: about 0.0015 HYPE at 1 gwei). Pass: the balance covers all three.
4. **Prepare the agent's configuration** from the settings register (see section 15), not from another agent's file. `LIVE_SWAPS_ALLOWED` and `LIVE_FUNDING_ALLOWED` are false; `FUNDING_MODE` is splitter; `COLD_RESERVE_ADDRESS`, `OWNER_ADDRESS` and an alert route are set; `TOKEN` and `SPLITTER` are filled in at step 18. Pass: every value is the register default or a recorded owner decision. The agent cannot start without `TOKEN` and `SPLITTER`, so its config hash is first logged at step 22 (see sections 10.4 and 12.3).

**Launch day, before signing**

5. **Re-read Montra's docs** for changes to fees, routes, the anti-snipe fee or the send route since 2026-12-03. Pass: no change, or each change handled.
6. **Check the chain and the registry.** Pass: `eth_chainId` is 99901 on the send and read RPCs; the factory, hook, router and lens are read from `REGISTRY`.
7. **Check the launch fee.** Read `launchFee()` and `launchEnabled()` on the factory. Pass: launches are enabled, and the fee is known and accepted (it was 0 on 2026-11-27).
8. **Find the row.** Read `getConfig(id)` for every id below `configCount()`. Pass: an enabled row has quote 0x0 (native HYPE), `totalFeePips` 30,000, `totalFeeMinPips` 13,000, `protocolFeePips` 4,000, `lpFeePips` 5,000, `earlyBuyFeeStartPips` 990,000, `earlyBuyFeeWindow` 300 s, `graduationTicks` 28,200 and `lpLineTicks` 49,600. Record its id. If no row matches, or several match and differ in other terms, stop.
9. **Record the opening.** Read the row's opening market cap from `/api/config` (42.27 HYPE on 2026-11-27). Pass: recorded; if it changed, the figures in sections 2.4, 3.2 and 3.5 are rescaled.
10. **Simulate the launch** by `eth_call` from the launch wallet, with the final parameters: the row id, the supply, the salt, fee recipients [hot wallet, cold reserve] with shares [8,000, 2,000], the first buy and `firstBuyMinOut`. Pass: no revert; the first-buy output matches section 3.5 within 1%; `firstBuyMinOut` is 99% of it.
11. **Predict the addresses** (scripted launch): the token from `predictTokenAddress(launchWallet, salt, id)`, then the pool id, then the splitter from `predictSplitterAddress(id, poolId)`. Pass: `eth_getCode` at the predicted token is empty. A launch from Montra's site reads these from `TokenLaunched` at step 15 instead.
12. **Upload the image and metadata** within the hour before launch. Pass: the API answered with a URI for each. Montra may clear uploads that no launch has named after about an hour.
13. **Check the recipients one last time** against the wallet registry. Pass: the hot wallet has 8,000 and the cold reserve 2,000; neither is the quote asset or a duplicate.

**The launch**

14. **Send the launch** from the launch wallet through an Elysium RPC, never through the HyperEVM inbox. Pass: a receipt with status 1. If the answer is "maybe-sent", read the launch wallet's nonce and `eth_getCode` at the predicted token before any retry. A salt works only once (`FailedDeployment`).
15. **Read `TokenLaunched`.** Pass: `feeRecipient` is the splitter, `feeLocked` is true, `configId` is the chosen row, `firstBuyIn` equals the first buy and `firstBuyOut` is at least `firstBuyMinOut`. Record the token, the pool id, the splitter and the launch block.

**After launch, before go-live**

16. **Verify the token** (see section 6.1). Pass: its code hash matches a clone of the token master the factory published; `isKnownHook` is true; the pool key (hook, dynamic-fee flag, tick spacing 200, native HYPE) matches; `recipientOf(poolId)` is the splitter.
17. **Verify the splitter and the fees.** Pass: `recipients()` and `shares()` are [hot 8,000, cold 2,000]; the splitter is a clone of the factory's splitter master; `feeBreakdown` shows a 3% total with 0.4% protocol; `buyFeeSchedule` shows 99% falling to 3% at the launch time plus 300 s.
18. **Register the token** in the token registry with its terms, its verification date and the owner's approval (see section 6.1). Set `TOKEN` and `SPLITTER`. Pass: the token shows as verified and approved.
19. **Run `npm run check`.** Pass: both RPCs answer 99901; the pool resolves; a buy and a sale quote; `creatorClaimable` reads; the anti-snipe state shows.
20. **Fund the wallets.** The hot wallet gets `GAS_RESERVE_HYPE` 0.1 HYPE (**Proposed**) plus the trading capital the owner chooses, up to the hot cap (see section 5.2); capital above the cap goes to the cold reserve. Each deposit is booked as `owner_deposit`. The cold reserve also gets at least 0.01 HYPE for gas (see section 3.3). Pass: the ledger and the chain agree (see section 5.8).
21. **Assign launch inventory** if `B_START_INVENTORY_PCT` is above 0%: move the tokens to the hot wallet and book the lot at first-buy cost (see section 3.5). Pass: the lot fits Module B's free ceiling.
22. **Start the agent reading from the launch block.** Pass: the stored swaps start at the launch block, the first of them is the first buy if there was one, and no block is missing up to the agent's cursor (see section 7.2). ELYMM today starts a new agent at the current block; only the learner's own-token backfill (`npm run learner`, src/learn/corpus.js) reads from the launch block.
23. **Confirm the anti-snipe block.** The 300 s window has usually ended by this step, so test it on a pool read from a block inside the window (a paper intent or a unit test). Pass: `anti_snipe` refuses a buy and passes a sale on that read; on the latest read the buy fee equals the pool fee.
24. **Prove the non-swap sends** on the current send host: one route proof per type, run by the owner through the operator API before any live switch is set (see sections 10.4 and 11.6). Prove one funding cycle (`distribute`, then `collect` of the hot slot), one sweep to cold of an excess over the hot cap and, with a HOLDERS slot, one `LaunchToken.distribute`. Where a call names an amount, use the smallest workable, at most `MIN_TRADE_QUOTE` 0.05 HYPE (**Proposed**). The `collect` needs an owed amount above 0; the first buy's fee or any outside trade provides it. The owner also makes the first `collect` of the cold slot with the cold key. Pass: each lands; each amount is booked from its receipt; each proof records the host, type, hash and send-to-block delay. Buy, approve and sell are proven the same way before the first live trade.
25. **Test the alert route** (`ALERT_WEBHOOK_URL` or `ALERT_TELEGRAM_CHAT_ID`). Pass: the owner receives a test alert.
26. **Set the live switches** as the pilot plan says (see section 14): `LIVE_SWAPS_ALLOWED` and `LIVE_FUNDING_ALLOWED`, both false by default (**Owner decision**). Pass: the change is logged as an owner action.

## 4. System Architecture

This section shows the parts of the system, who holds which key, how the processes run, and the life of one trade intent. The first release runs one token. Every part is keyed by token, so more tokens can be added later (see section 6).

### 4.1 Components and data flow

Two modules decide. One treasury pays. One execution path sends.

An **intent** is a module's request for one trade: the token, the module, the side (buy or sell), the most it may spend or sell, the reason, and a correlation id. The **correlation id** links every later record of that intent: reservation, checks, transaction, ledger entries and audit records.

```
 Montra RPC: pool, logs, quotes          Montra API: candles, context
          |                                         |
          +--------------------+--------------------+
                               v
 +--------------------------------------------------------------+
 | Market-data collector -> shared measurement (section 7)      |
 +--------------------------------------------------------------+
            |                                  |
            v                                  v
 +----------------------+           +----------------------+
 | Module A (section 9) |           | Module B (section 8) |
 | scored dip entry     |           | flow support         |
 +----------------------+           +----------------------+
            | intent: side, max amount, reason |
            +-----------------+----------------+
                              v
 +--------------------------------------------------------------+
 | Treasury: reserve the budget, atomically       section 5.5   |
 | Risk engine: hard checks and token state       section 10    |
 | Execution: simulate, sign, send, receipt       section 11    |
 | Treasury: book, reconcile, finalize, release   section 5     |
 | Audit log: results and changes, never deleted  section 12.3  |
 +--------------------------------------------------------------+
        |                       |                        |
        v                       v                        v
  Montra RPC (send)      Supervisor: caps and     Operator API and
                         alerts (section 4.3)     dashboard (12.2)
```

> **Rule:** Modules create intents. They never sign, send or move money. Only the execution path signs, and only after the reservation and every check have passed. This keeps Version 1.0's separation of authority (its section 2.2).

| Component | Does | ELYMM today |
|---|---|---|
| Market-data collector | Reads pool, swaps, fee and reward logs at one block; API candles | `src/market/pool.js`, `ingest.js`, `depth.js`; never calls the Montra API |
| Shared measurement (section 7) | Organic metrics, windows, baseline, data-quality gates | `src/market/metrics.js`; totals include the bot's own volume |
| Module B (section 8) | Trades part of real outside flow after a closed candle | `src/engine/candleSignal.js` |
| Module A (section 9) | Scored, staged entries after large declines | None |
| Treasury service (section 5) | Ledger, budgets, reservations, lots, valuation, reconciliation, collects, sweeps | Float totals on one portfolio row; `src/funding/claim.js` |
| Risk engine (section 10) | Hard checks, limits, token states | `src/risk/checks.js`; three checks stubbed to pass since 8650f00 |
| Execution (section 11) | Quote, simulate, sign, send, receipt, recovery | `src/exec/live.js`, `src/send/`, `src/agent/recover.js` |
| Signer and allowlist (section 11.4) | Signs only calls that match the approved intent | `src/send/allowlist.js`; checks the call, not the approved amount |
| Audit log (section 12.3) | Append-only record of every command, change and trade result | None; status events expire after 1 day |
| Alerts (section 12.1) | Telegram and webhook messages | None |
| Operator API and dashboard (section 12.2) | Owner commands and pages | `server.js`, `src/api`; one OPERATOR_API_KEY |
| AI advisor (optional) | Advice only: may shrink or pause, never raise a size or skip a check | `src/intel`; clamped in `src/intel/merge.js` |
| Portfolio supervisor (section 4.3) | Heartbeats, portfolio caps, alert delivery | None on this branch; feat/self-serve has one |
| Learner and replay (section 14) | Replay, paper trading, calibration | `elymm-learner`; replay runs only the retired band strategy |

Each agent runs this loop every TICK_MS (5,000 ms, Proposed). All chain reads of one tick use the same block number, the **pinned block**, so balances, logs and quotes agree.

1. Take owner commands queued through the operator API.
2. Settle open sends by receipt or nonce (section 11.5). While any send is unsettled, nothing new is sent.
3. Read at the pinned block: pool state, balances, the hot wallet's nonce, and new logs (swaps, `FeeAccrued`, `Distributed`, `Collected`, `Rotated`, `RewardsPushed`, token transfers).
4. Book receipts and logs into the ledger, then reconcile (section 5.8).
5. Update measurement, data-quality gates and modes (sections 7 and 8).
6. Revalue the lots (section 5.7).
7. Collect fees and sweep, when due (section 5.2). A tick that moved money makes no trade.
8. Let at most one intent go through its lifecycle (section 4.4).
9. Write status and the heartbeat.

ELYMM today: the tick already takes commands, settles sends, reads the market at one block, runs funding, then proposes and executes, and it makes no trade on a tick where funding moved money (`src/agent/tick.js`).

### 4.2 Wallets and keys

Each token has its own hot wallet. The cold reserve and the owner address may serve several tokens. All of them are listed in the wallet registry (section 7.1), so their trades never count as organic.

| Wallet | Key location | May send to | Holds |
|---|---|---|---|
| Hot wallet, one per token | Server keystore; loaded only by that token's agent | Only section 11.4 calls: own swaps, approve, collect, distribute, HYPE to cold | Gas reserve, module cash and lots; at most the hot cap |
| Cold reserve (COLD_RESERVE_ADDRESS) | Hardware wallet or offline key; never on the server | Nothing automatic; the owner sends by hand | The reserve, with one ledger sub-account per token |
| Owner address (OWNER_ADDRESS) | The owner's own wallet | Not used by the bot; the bot never sends to it | Owner capital; launch inventory not assigned |
| FeeSplitter (SPLITTER) | None: an ownerless contract | Pays each slot when its holder collects | Fees distributed but not yet collected |
| Other owner or funder wallets | The owner's | Not used by the bot | Listed only so their trades are not organic |

A FeeSplitter has 2 to 4 **slots**. Each slot is an address with a share of 10,000. `distribute()` moves the fees waiting in the hook into the slots; what a slot has received but not collected is its **owed** amount. Only a slot's holder can `collect` it or `rotate` it to a new address (Montra docs, 2026-12-03).

```
  Every trade in the pool pays the pool fee
                     |  creator side
                     v
  LaunchHook: creatorClaimable for the pool
                     |  FeeSplitter.distribute()  (anyone)
                     v
  FeeSplitter:  owed(hot) 80%             owed(cold) 20%
                     |                          |
                     | collect() by the agent   | collect() by owner
                     v                          v
            +-----------------+  sweep  +-----------------+
            | Hot wallet      | ------> | Cold reserve    |
            | key on server   |         | key off server  |
            | at most hot cap | <------ | the reserve     |
            +-----------------+  top-up +-----------------+
               |          ^      (owner)         |
         swaps |          | tokens, HYPE         | withdrawal
               v          |                      v (owner)
            LaunchRouter and the pool       Owner address
```

Rules:

- One hot key per token. A hot key is never reused for another token.
- The hot wallet is never the pool's sole fee recipient (see section 3.3). The sole recipient can redirect, lower and lock the fee stream with no accept step.
- Only the token's agent loads the hot key. The API server, the learner and the supervisor hold no key.
- The hot wallet sends plain HYPE only to COLD_RESERVE_ADDRESS. It never sends to OWNER_ADDRESS. Withdrawals to the owner leave from the cold reserve, by the owner's hand.
- Hot and cold are plain externally owned accounts (EOAs, wallets with no contract code). Holder rewards are pushed only to accounts with no code or an EIP-7702 delegation, and the send route takes no set-code transactions (Montra docs, 2026-12-03).
- FUNDING_MODE=recipient, which needs a second fee-wallet key (FEE_KEYSTORE), is forbidden (section 5.2).
- Launch the token from OWNER_ADDRESS or a dedicated launch wallet in the wallet registry, so the first-buy tokens land there and stay owner inventory (sections 3.5 and 5.6).

> **Note:** A stolen hot key loses the hot wallet: its HYPE (at most the hot cap) and its lots. The thief can also collect the hot slot's owed fees and rotate the hot slot to another address for good; rotate carries the slot's uncollected fees with it (research 2026-11-27). The agent detects this. Every tick it scans `Rotated` events and checks the hot wallet's nonce (sections 4.1 and 5.8). Every 10 min and at every fee collection it re-reads `recipientOf(poolId)`, `recipients()` and `shares()`. A moved hot slot, a new recipient or an unexpected nonce sets EMERGENCY and alerts (section 10.5). The hot share (8,000 of 10,000 in LAUNCH_SPLIT_SHARES, Owner decision) therefore decides how much future fee income one server key controls; section 3.3 weighs it.

Planned key rotation, an owner procedure (the agent never sends `rotate`):

1. Pause the token.
2. Create a new hot key and add the new address to the wallet registry.
3. With an owner tool outside the agent, call `FeeSplitter.rotate(new hot wallet)` from the old key. The slot's uncollected fees move with it.
4. With the same tool, move the old wallet's tokens to the new wallet and its HYPE to the cold reserve. Book both with owner-approved entries that keep each lot's id, module and cost.
5. Re-run the verification gate (section 6.1), approve the new record and resume.

ELYMM today: the key comes from TRADING_KEYSTORE with KEYSTORE_PASSPHRASE, or from TRADING_PRIVATE_KEY (`src/wallets.js`), and only `agent.js` loads keys. The allowlist sends plain HYPE only to OWNER_ADDRESS and never sends `rotate` or any other fee-lever call (`src/send/allowlist.js`). The agent stops if the pool's fee recipient becomes the trading wallet (`src/agent/tick.js`).

### 4.3 Process model

One agent process runs per token. A small portfolio supervisor watches all of them.

| Process | Count | Keys | Does |
|---|---|---|---|
| Agent (`agent.js` with TOKEN) | One per active token | Its own token's hot key only | Everything for its token (section 4.1) |
| API server (`server.js`) | One | None | Operator API and dashboard |
| Portfolio supervisor (new) | One | None | Heartbeats, portfolio caps, alert delivery, RPC budget |
| Learner | Optional, one | None | Replay and calibration (section 14) |

Data, locks and settings:

- All processes share one MongoDB database. Every collection and index carries the token key, tokenId (section 13.2).
- Each agent holds a lease named `agent:{tokenId}`. A second agent for the same token is refused; agents for different tokens run side by side.
- Per-token settings live in that agent's pm2 entry: TOKEN, TRADING_KEYSTORE, SPLITTER, COLD_RESERVE_ADDRESS and its limits. Global settings live in `.env`. A value pm2 sets is not overridden by `.env`.
- Each agent logs a hash of its global settings at start (section 12.3). If it differs from the supervisor's, the agent refuses to start and alerts (section 15).
- A **heartbeat** is a timestamp each process writes every cycle. AGENT_STALE_SEC (new, 120 s, Proposed) is the age at which a process counts as down.

The supervisor runs this loop every 60 s (fixed in code):

1. Read every agent's heartbeat. One older than AGENT_STALE_SEC raises an alert.
2. Deliver new alerts from the alerts collection to ALERT_WEBHOOK_URL and ALERT_TELEGRAM_CHAT_ID (both Owner decision), with retries (section 12.1).
3. Check the portfolio caps and set or lift the portfolio buy block (section 6.3).
4. Add up the agents' reported RPC use (section 6.3).
5. Write its own heartbeat.

> **Rule:** Fail closed. While the supervisor's heartbeat is older than AGENT_STALE_SEC, every agent makes no new buys and sends its own critical alerts directly. Sales, settlements and sweeps go on.

Failures:

- pm2 restarts a crashed process after 10 s. On start, an agent first settles every open send (section 11.5), releases reservations whose transaction was never signed, and reconciles (section 5.8). Only then may a new intent start.
- If MongoDB is unreachable, no agent trades. Each retries until it is back.
- A failure in one token's agent stops only that token (section 6.2).

Inside one agent, at most one intent is in flight at a time. When both modules want to act on the same tick, section 9.10 decides the order.

ELYMM today: three pm2 apps (`elymm-api`, `elymm-agent`, `elymm-learner`), fork mode, one instance each (`ecosystem.config.js`). The lease id is the constant `agent` (`src/db/lock.js`), so a second agent is refused whatever its token. The state and portfolio rows carry no token key (`src/db/state.js`, `src/db/portfolio.js`). There is no supervisor and no alerting.

### 4.4 Intent lifecycle

Each intent moves through these states. Every change of state is added to the intent's history with its time (section 13), under the intent's correlation id. The audit log keeps each trade's final result and every allowlist or intent-match refusal (section 12.3). The numbered execution sequence is in section 11.3; pending and maybe-sent transactions are in section 11.5.

| State | Entered when | Next |
|---|---|---|
| PROPOSED | A module creates the intent | RESERVED or REFUSED |
| REFUSED | The budget guard fails (section 5.5); nothing was reserved | End |
| RESERVED | The atomic guard reserved the maximum amount | CHECKED or RELEASED |
| CHECKED | Every risk check passed (section 10.2) | SIMULATED or RELEASED |
| SIMULATED | A latest-block quote and simulation passed; amount and minOut fixed | SIGNED or RELEASED |
| SIGNED | The signer matched the transaction to the intent | SENT, or RELEASED if the send was clearly refused |
| SENT | The send route accepted it, or its answer was unclear (maybe-sent) | MINED, REVERTED or DROPPED |
| MINED | The receipt has status 1 | RECONCILED |
| REVERTED | The receipt has status 0, including `Expired` past the deadline; gas is spent | RELEASED |
| DROPPED | A block past its deadline shows its nonce unused, or a confirmed drop: another transaction took its nonce (section 11.5). It can never fill | RELEASED |
| RECONCILED | Ledger entries booked from the receipt; the balance check ran (section 5.8) | FINALIZED |
| FINALIZED | The reservation became lot cost or sale proceeds | End |
| RELEASED | The reservation went back to the module | End |

- There is no CANCELLED state. A sent swap cannot be changed or cancelled (research 2026-11-27).
- There is no partial state. A swap fills its whole amount or reverts with `PartialFillRejected` (Montra docs, 2026-12-03).
- A DROPPED swap's nonce is still resolved before the next send (section 11.5). If it later mines, it reverts with `Expired`, and its gas is then booked as a realized loss of its module.
- On restart, intents not yet SIGNED are released. Intents at SIGNED or SENT are settled by receipt or nonce first.

ELYMM today: sends have the statuses signed, sent, mined, reverted, dropped and refused (`src/db/sends.js`), and unsettled sends are settled before the first tick and on every live tick (`src/agent/recover.js`). There are no intent records, reservations or finalize step.

## 5. Treasury and Accounting

The treasury service decides what money exists, what each module may spend, and what is reported as income. It is the only writer of the ledger, the budgets, the reservations and the lots. Everything in this section is per token.

### 5.1 Units

- **HYPE is the unit** of every budget, limit, ledger entry and P&L figure. HYPE is the pool's quote asset: creator fees arrive in it and gas is paid in it (Montra docs, 2026-12-03).
- **Raw integers.** Amounts are stored in wei (1 HYPE = 10^18 wei) and in the token's raw units. Ledger amounts are integer strings. Counters that change atomically (section 5.5) are MongoDB Decimal128 values that hold whole wei; Decimal128 is exact up to 34 digits.
- **No floating point.** A JavaScript number loses whole wei above 2^53 wei, about 0.009 HYPE. A 64-bit integer overflows near 9.22 HYPE. Neither is used for amounts.
- **Rounding** never favours spending. Amounts the bot may spend round down. Amounts it reserves or owes round up.
- **Prices** are in HYPE per whole token, computed from raw amounts with exact integer or decimal arithmetic.
- **USD is display only.** USD_DISPLAY_SOURCE (Proposed) is the Montra API's quote price (`/api/config`, field `usd` of the quote), shown with its timestamp (`usdAt`). USD is never stored in the ledger and never used in a decision or a limit.

> **Why:** Fees and gas are in HYPE. A ceiling in USD would grow or shrink with HYPE's price, and a fall in HYPE's dollar price is not a dip in the token. Version 1.0 wrote every amount in US dollars; Version 2.0 does not.

Example: the 40 HYPE treasury of section 5.9 is about $2,643 at $66.07 per HYPE (Montra API, 2026-11-27). That figure is for display only.

ELYMM today: the portfolio row keeps floating-point totals (`fundingQuote`, `selfRebateQuote`, `realizedQuote`, `avgCost`; `src/exec/portfolio.js`).

### 5.2 Treasury value, budgets and sweeps

Terms used below:

- **Treasury value (T):** what the token's treasury holds at one pinned block: the hot wallet, the token's cold sub-account and its fees not yet collected.
- **Ceiling:** the most a module may have committed at once, at cost: its open lots, its open reservations and today's realized losses.
- **Reserve:** the part of T that no module may use. It sits in the cold reserve, except the gas reserve, which sits in the hot wallet.
- **Gas reserve:** the HYPE kept in the hot wallet for gas (GAS_RESERVE_HYPE). It is never traded or swept.
- **Hot cap:** the most the hot wallet may hold, at cost.

#### Formulas

```
Treasury value (per token, one pinned block)
  H = hot HYPE + liquidation value of all hot lots  (one quote, 5.7)
  C = cold_sub x min(1, cold_balance / all_cold_subs)
  U = owed(hot) + owed(cold)
      + creatorClaimable x (share_hot + share_cold) / 10,000
  T = H + C + U

Ceilings (daily, at BUDGET_RECOMPUTE_UTC)
  A_ceiling = f x min(T x A_CEILING_PCT / 100, A_CEILING_MAX_HYPE)
  B_ceiling = f x min(T x B_CEILING_PCT / 100, B_CEILING_MAX_HYPE)
  reserve   = T - A_ceiling - B_ceiling
  hot_cap   = A_ceiling + B_ceiling + GAS_RESERVE_HYPE
  f         = portfolio scale: 1, unless section 6.3 lowers it

Module money (live; M is A or B)
  open_cost_M  = cost basis of M's open lots (HYPE paid + gas)
  loss_today_M = M's realized losses since the last recompute
  cash_M       = max(0, M_ceiling - open_cost_M - loss_today_M)
  available_M  = cash_M - reserved_M

Sweep and top-up (hot wallet)
  hot_required = GAS_RESERVE_HYPE + cash_A + cash_B
  excess       = hot HYPE - hot_required
  sweep        = excess - 21,000 x maxFeePerGas
                 (only when excess >= SWEEP_MIN_HYPE)
  shortfall    = hot_required - hot HYPE   (when above 0)
```

Where:

- cold_sub is this token's cold sub-account in the ledger, cold_balance is the cold reserve's HYPE on chain, and all_cold_subs is the sum of every token's cold sub-account. So C never counts money the cold wallet does not hold. C is 0 when all_cold_subs is 0.
- owed(x) is `FeeSplitter.owed(x)`. creatorClaimable is `LaunchLens.creatorClaimable(hook, poolId)`: fees accrued in the hook and not yet distributed. share_hot and share_cold are the slots' shares of 10,000. A HOLDERS slot's share belongs to the holders, not to the treasury.
- With a single cold recipient instead of a splitter (section 3.3), U = creatorClaimable and FUNDING_MODE is off.
- loss_today_M adds every realized loss of module M since the last recompute: sales below cost, and the gas of reverted sends (section 5.7). Gains are not subtracted; they become excess and are swept.
- 21,000 gas is a plain HYPE transfer. maxFeePerGas is the send's fee cap (section 11).

#### Settings

| Setting | Default | Status | Meaning |
|---|---|---|---|
| A_CEILING_PCT | 25% of T | Owner decision | Module A ceiling; range 0-40% |
| B_CEILING_PCT | 15% of T | Owner decision | Module B ceiling; range 0-40% |
| RESERVE_MIN_PCT | 60% of T | Required | Least share of T never given to the modules |
| A_CEILING_MAX_HYPE | none; pilot suggestion 10 HYPE | Owner decision | Absolute cap on the Module A ceiling |
| B_CEILING_MAX_HYPE | none; pilot suggestion 5 HYPE | Owner decision | Absolute cap on the Module B ceiling |
| GAS_RESERVE_HYPE | 0.1 HYPE | Proposed | HYPE kept in hot for gas; never traded or swept |
| SWEEP_MIN_HYPE | 0.1 HYPE | Proposed | Least excess worth a sweep to cold |
| BUDGET_RECOMPUTE_UTC | 00:00 UTC | Proposed | Daily time the ceilings are recomputed |
| COLD_RESERVE_ADDRESS | none; owner sets | Owner decision | The only allowed transfer destination |
| OWNER_ADDRESS | none; owner sets | Owner decision | Owner's wallet; never a transfer destination |

Rules:

- The agent refuses to start if A_CEILING_PCT + B_CEILING_PCT is above 100% minus RESERVE_MIN_PCT (40% with the defaults).
- The agent refuses to start live while A_CEILING_MAX_HYPE, B_CEILING_MAX_HYPE, COLD_RESERVE_ADDRESS or OWNER_ADDRESS is unset.
- The reserve is never deployed automatically. Only an owner top-up moves reserve money to the hot wallet.
- Uncollected fees (U) count in T but are never spent. The guard spends only reconciled hot HYPE (section 5.5).
- A ceiling is a limit, not a transfer. Unused budget stays in the treasury and never moves to the other module (Version 1.0, section 3.4, kept).
- When the owner changes a percentage, a lower value applies at once (on the last recompute's T) and a higher one at the next recompute.
- If a ceiling falls below the module's open cost, the module makes no new buys. It does not sell to get under the ceiling.
- Compounding is bounded: ceilings grow with T, but never above A_CEILING_MAX_HYPE and B_CEILING_MAX_HYPE.
- cash_M never exceeds module M's ceiling, so hot_required never exceeds hot_cap. Lots count at cost: a price rise does not trigger a sweep, but a realized gain does.

> **Why:** GAS_RESERVE_HYPE is 0.1 HYPE. A swap costs about 0.00007 to 0.00014 HYPE at the measured 0.5 gwei base fee (measured 2026-11-27), and the fee cap is 2 x the base fee. So 0.1 HYPE pays for roughly 700 to 1,400 swaps, collects or sweeps: about 1.5 days or more at MAX_TRADES_PER_HOUR 20 (Proposed) flat out, with room for a 10x base-fee spike. ELYMM's default of 0.05 HYPE halves that margin to save 0.05 HYPE.

#### Daily recompute

1. At BUDGET_RECOMPUTE_UTC (00:00 UTC, Proposed), wait until no send is unsettled and reconciliation passes. Until then, yesterday's ceilings stay.
2. Read H, C and U at one pinned block, and compute T.
3. Compute both ceilings and apply the portfolio scale f (section 6.3).
4. Reset loss_today_A and loss_today_B to 0.
5. Write a dated budget record (T, H, C, U, ceilings, f, settings hash) and an audit record.
6. Sweep any excess. If there is a shortfall, send a top-up suggestion with the amount. The owner decides.

The daily and drawdown loss limits are separate controls (section 10.1).

#### Fee collection

With FUNDING_MODE=splitter, the agent checks every FUNDING_EVERY_MIN what a collection cycle would bring: expected = owed(hot) + creatorClaimable x share_hot / 10,000. The cycle runs only when expected is at least FUNDING_MIN_CLAIM and above the cycle's gas cost: (250,000 gas if a distribute is needed, plus 90,000 for the collect) x maxFeePerGas (research 2026-11-27).

1. If creatorClaimable is above 0, call `FeeSplitter.distribute()`.
2. Read owed(hot) once the distribute has mined. If it is above 0, call `collect(hot, owed(hot))`.
3. Book the amount from the `Collected` log, never from an estimate or a balance change. Split it into outside fees and self-rebate (section 5.4).
4. If the split has a HOLDERS slot with owed above 0, call `LaunchToken.distribute()` so the holders are paid.
5. Re-read `recipientOf(poolId)`, `recipients()` and `shares()`, and scan for `Rotated` events. Any difference from the approved record voids the approval (section 6.1) and alerts. A new recipient or a moved hot slot also sets EMERGENCY (section 10.5).

The gas of these sends is booked with module none: it is an operating cost.

The reconciler also books collects of the cold slot, from `Collected` logs whose recipient is the cold reserve (section 5.8). If the owner collected the cold slot to another address, the same amount is also booked as an owner_withdrawal from the cold sub-account.

| Setting | Default | Status | Meaning |
|---|---|---|---|
| FUNDING_MODE | splitter | Owner decision | splitter or off; recipient is forbidden |
| SPLITTER | the token's FeeSplitter | Required | Must be the pool's fee recipient at start; unset with a single cold recipient |
| FUNDING_EVERY_MIN | 60 min | Proposed | Time between collection cycles |
| FUNDING_MIN_CLAIM | 0 HYPE | Proposed | Least owed amount worth a collect |
| FUNDING_AI_PCT | 100% | Required | Collected fees stay in hot; the excess is swept to cold |
| LIVE_FUNDING_ALLOWED | false | Owner decision | Real collects and sweeps only when true |

> **Note:** The 2026-12-03 send route has not yet carried the bot's own non-swap sends: distribute, collect, approve and plain transfers (unverified). Prove each with one small live send before LIVE_FUNDING_ALLOWED is set to true (section 11.6).

#### Sweeps and top-ups

- After reconciliation passes on a tick with no unsettled send, the agent computes the excess. When it is at least SWEEP_MIN_HYPE (0.1 HYPE, Proposed), the agent sends the sweep to COLD_RESERVE_ADDRESS.
- The sweep keeps back its own maximum gas, so it never cuts into the gas reserve. It never touches reserved amounts or module cash: both are inside hot_required.
- Top-ups go from cold to hot, by the owner only. The owner books each one with `book_topup` and its transaction hash (section 5.3). If reconciliation sees the top-up before it is booked, the token pauses until it is booked (section 5.8).
- A top-up larger than the shortfall is swept back as excess.
- No automatic transfer ever goes from cold to hot, or from hot to anywhere but cold.

Invariants kept from the first design:

- Never trade against fees not yet collected.
- Never treat unrealized gains as deposits or income.
- No compounding beyond the owner's caps.
- The only transfer destination is the cold reserve.
- A reconciliation failure pauses new orders (section 5.8).

ELYMM today: the splitter cycle distributes, collects its owed and books the amount from the `Collected` log. It then sweeps everything above AI_MAX_CAPITAL_QUOTE, valued at liquidation value (its HYPE plus a quoteExactIn sale of its tokens), to OWNER_ADDRESS, keeping GAS_RESERVE_HYPE (0.05 HYPE today) plus a gas allowance (`src/funding/claim.js`). Version 2.0 replaces AI_MAX_CAPITAL_QUOTE with hot_cap and sweeps only to COLD_RESERVE_ADDRESS. Until that code exists, set AI_MAX_CAPITAL_QUOTE equal to the hot cap (`src/config.js` still requires it with live funding), and for the interim option (section 14.5) point OWNER_ADDRESS at the cold reserve, so the sweeps land in cold.

### 5.3 Ledger

The ledger records every movement of the treasury's money. It is append-only.

Rules:

- Entries are never edited or deleted. A correction is a new `adjustment` entry, approved by the owner.
- Entries come from the receipts and logs of mined transactions, never from balance changes. The ledger has no pending entries: in-flight amounts live in reservations (section 5.5).
- A trade writes one entry per asset (HYPE and the token) with the same correlation id. Its gas is a third entry.
- The pool fee is inside the trade amounts. The trade's `FeeAccrued` values (fee and protocol part) are stored on the trade entry for the self-rebate (section 5.4).
- Gas = gasUsed x effectiveGasPrice, from the receipt. Elysium charges no separate L1 data fee (measured 2026-11-27).
- Every own send's gas is booked: swaps, approvals, distributes, collects and sweeps, reverted sends included.
- Each entry has a unique idempotency key: tokenId, tx hash, log index, type, wallet and asset, plus the matched trade for self_rebate parts. An entry with no transaction (a memo, an adjustment, a move between tokens) uses its intent's or owner command's id in place of the tx hash. A replayed receipt cannot book twice.
- Entries are booked once the sequencer includes the transaction. A chain reset by Elysium's operators ("its operators may still change, pause or reset it", Montra docs, 2026-12-03) would show as a reconciliation mismatch (section 5.8).

Each entry carries: tokenId, sequence number, time, type, module (A, B or none), wallet (hot or cold), asset (HYPE or the token), amount (signed raw integer), counterparty, tx hash, block, log index, correlation id, lot id (trades only) and actor (the agent, or the owner command's id).

| Type | When | Sign | Module |
|---|---|---|---|
| fee_collected_outside | A collect: the part from outside trades (section 5.4) | + HYPE, hot or cold | none |
| self_rebate | A collect: the part from the treasury's and owner's own trades | + HYPE, hot or cold | The trade's module; none for owner trades |
| holder_reward | A `RewardsPushed` log pays the hot wallet | + HYPE, hot | none |
| owner_deposit | The owner sends HYPE or tokens in and books it | + HYPE or token | none; B for assigned inventory |
| owner_withdrawal | The owner takes HYPE out of cold and books it | - HYPE, cold | none |
| sweep_to_reserve | The agent's sweep mines | - HYPE hot, + HYPE cold | none |
| top_up_from_reserve | The owner's transfer from cold to hot is booked | + HYPE hot, - HYPE cold | none |
| trade_buy | A buy mines | - HYPE, + token | A or B |
| trade_sell | A sale mines | - token, + HYPE | A or B |
| gas | Any own send mines or reverts | - HYPE, hot | The intent's module; none for collects and sweeps |
| reservation | An intent reserves budget | Memo; no balance effect | A or B |
| release | A reservation goes back, fully or in part | Memo; no balance effect | A or B |
| adjustment | An owner-approved correction | + or - | Any; owner only |

Owner booking commands (authentication in section 10.4, audit in section 12.3):

| Command | Books | The agent checks |
|---|---|---|
| `book_deposit` with tx hash | owner_deposit | Mined; from OWNER_ADDRESS or another owner wallet; to hot or cold |
| `book_withdrawal` with tx hash | owner_withdrawal | Mined; from the cold reserve; not to a hot wallet |
| `book_topup` with tx hash | top_up_from_reserve | Mined; plain transfer from the cold reserve to this hot wallet |
| `assign_inventory` with tx hash | owner_deposit, token, module B | Token transfer from the launch wallet; cost fits Module B (section 5.6) |
| `move_between_tokens` | owner_withdrawal and owner_deposit | Both tokens' cold sub-accounts; the total is unchanged |
| `book_adjustment` with reason | adjustment | The owner's statement only; always alerted and audited |

A booking command may also clear a reconciliation pause, when the booking brings the difference back within tolerance (section 5.8).

Where Version 1.0's balance categories went:

| Version 1.0 category | Version 2.0 figure | Section |
|---|---|---|
| Verified creator fees received | fee_collected_outside; self-rebates shown apart | 5.4 |
| Available trading reserve | available_A and available_B | 5.2 |
| Module A and B budget ceilings | A_ceiling and B_ceiling, recomputed daily | 5.2 |
| Committed or pending capital | Reserved amounts plus open cost, per module | 5.5 |
| Realized PnL | Per sale, after fees and gas | 5.7 |
| Unrealized PnL | Liquidation value minus open cost; never cash | 5.7 |
| Gas and operating costs | gas entries; collect and sweep gas has module none | 5.3 |
| New: owner capital | owner_deposit and owner_withdrawal | 5.4 |
| New: holder rewards | holder_reward | 5.4 |

ELYMM today: there is no ledger. Funding is one float that nets fee inflows against sweeps. Only swaps record block, gas and amounts; collect and transfer sends record neither block nor gas (`src/send/steps.js`).

### 5.4 Income classes

Money enters the treasury in four ways. Only one of them is fee income.

| Class | Ledger type | Comes from | Fee income? |
|---|---|---|---|
| Outside fees | fee_collected_outside | Creator side of trades by wallets outside the registry | Yes: the only fee-income line |
| Self-rebate | self_rebate | Creator side of the treasury's and the owner's own trades | No: own money returning |
| Holder rewards | holder_reward | HOLDERS-slot payouts pushed to the hot wallet | No: reported apart; partly self-generated |
| Owner capital | owner_deposit, owner_withdrawal | The owner's own money, including the launch first buy | No: reported apart |

**Self-rebate.** When the treasury trades its own token, it pays the full pool fee. The creator side of that fee comes back later through the splitter. That is the treasury's own money returning. It is never income.

```
Per own trade t (any registry wallet), from its receipt:
  creator(t) = fee(t) - protocolPart(t)            (FeeAccrued)
  seed(t)    = 0 below the LP line; past it, on buys only:
               lpFee(t) x seedLiquidity / activeLiquidity  (estimate)
  rebate(t)  = creator(t) + seed(t)
  rebate_s(t) = rebate(t) x share_s / 10,000     (slot s: hot, cold)

On a collect of X HYPE by slot s:
  due_s       = sum of rebate_s(t) over own trades t that come
                before the last Distributed event before the collect
  pending_s   = due_s - self_rebate already booked for slot s
  self_rebate = min(X, pending_s)
  outside     = X - self_rebate            (fee_collected_outside)

Rate form, for planning (rates per tier: section 3.2):
  rebate_s(t)  = quote leg x creator rate x share_s / 10,000
  creator rate = tier - protocol                (below the LP line)
               = tier - protocol - LP fee       (past the LP line)
```

- **Own trades** are trades by any wallet in the wallet registry (section 7.1): the hot wallet, the owner address (the launch first buy included) and any other owner wallet.
- "Come before" means an earlier block, or the same block with a lower log index.
- One collect's self_rebate is split across the matched trades, oldest first. Each part carries its trade's module; owner trades carry module none.
- The creator part is exact: `FeeAccrued`'s fee and protocol part matched the pool's rates to the wei on 861 swaps, and the claimable fees grew by exactly fee minus protocol part on the recipient's own buys (research 2026-11-27). The seed part past the LP line (section 2) is an estimate. The exact amount needs the seed's harvestable quote read before and after the trade.
- On the 3% tier below the LP line, own trades return 2.6% of their quote leg: 2.08% to the hot slot and 0.52% to the cold slot with the default shares. Only the protocol's 0.4% leaves the treasury (section 3.2).

**What is reported as fee income:** the sum of fee_collected_outside over the hot wallet and the cold sub-account. Fees accrued but not collected (U) are shown as pending, not as income. Montra's own fee figures include the bot's trades, so they are never used as income.

**Holder rewards.** They exist only with a HOLDERS slot (section 3.3). `LaunchToken.distribute()` streams the slot's payout to holders over 3,600 s. Holders are paid by claiming or by pushes. Montra's keeper pushes where the push fee covers the gas, as a rule about once a day; that is Montra's setting, not a promise (Montra docs, 2026-12-03). The agent books each `RewardsPushed` log whose holder is the hot wallet as holder_reward. The amount in the log is already net of the pusher's fee. The hot wallet never calls `claimRewards()`: it is not on the allowlist. Part of these rewards comes from the treasury's own trades, so they are reported on their own line and never as fee income.

**Owner capital.** Every deposit the owner makes, in HYPE or tokens, is owner_deposit. The launch first buy is owner capital too: its tokens stay with the owner (section 5.6), and its creator-side fee returns through the splitter as self_rebate with module none. Owner capital is reported apart from fee income. It goes back to the owner only from the cold reserve, by the owner's hand.

ELYMM today: it estimates the self-rebate per trade as the receipt's creator part times the trading slot's share, into one float (`src/agent/pendingTrades.js`, `src/exec/live.js`). It has no outside-fee line and no holder-reward or owner-capital category.

### 5.5 Reservations

A **reservation** holds budget for one intent, from before the risk checks until the trade is reconciled. It stops two intents from spending the same HYPE or selling the same tokens.

What is reserved:

- A buy reserves x = amountIn + 350,000 x maxFeePerGas: the HYPE in plus the most its gas can cost. 350,000 gas is the swap gas limit (Required, fixed in code). The signed swap stays inside x: its gas limit is the lower of estimate x 1.3 and 350,000, and its fee cap is at most the reserved maxFeePerGas. An estimate above 350,000 gas is refused and the reservation released (section 11.3). Measured swaps used 135,368 to 282,320 gas (research 2026-11-27).
- A sale reserves a token quantity from the module's own lots. Its gas is paid from hot HYPE and charged to the sale's P&L (section 5.7). The gas reserve means a sale can always pay its gas.

The guard is one conditional update on the token's live budget document in module_budgets. That document holds both modules' counters and the hot wallet's totals, so one atomic write checks them all. No multi-document transaction is needed.

```
buy by module M for x HYPE:
  update the token's module_budgets document only if
    reserved_M + open_cost_M + loss_today_M + x <= ceiling_M
    reserved_all + x <= hot_hype_reconciled - GAS_RESERVE_HYPE
    portfolio_buy_block is false                    (section 6.3)
  then  reserved_M += x;  reserved_all += x
        add {reservation id, intent id, M, x, time} to open list
  no match: the intent is REFUSED (no budget); nothing changes

sale by module M of q tokens:
  same document, only if open_qty_M - reserved_qty_M >= q
  then  reserved_qty_M += q;  add the reservation to open list
```

Counters are Decimal128 whole wei. hot_hype_reconciled is the lower of the chain and ledger HYPE at the last passed reconciliation.

| State | Entered when | Effect on the counters |
|---|---|---|
| reserved | The guard update succeeds | x (or q) is added to the reserved counters |
| finalized | The trade is reconciled (section 5.8) | x leaves reserved; the actual cost joins open cost; the rest is released |
| released | Refused by a check; reverted or expired at its deadline; dropped | x leaves reserved; gas already spent becomes a realized loss |

Rules:

- **Finalize a buy:** open_cost_M rises by amountIn + gas, and open_qty_M by the tokens received. A new lot opens (section 5.6). The unused part of x is released with a release entry.
- **Finalize a sale:** lots are consumed oldest first. open_cost_M falls by their cost. A loss is added to loss_today_M (section 5.7).
- **Release** when a check refuses the intent, the swap reverts (`Expired` past its deadline included), the send is dropped, or the intent was never signed before a restart.
- **No "cancelled".** A sent swap cannot be changed or cancelled (research 2026-11-27). It is mined, reverts, or expires at its deadline. Version 1.0's "release when the order is cancelled" becomes "release when it reverts or expires at its deadline".
- **No partial fills.** A swap fills its whole amount or reverts with `PartialFillRejected` (Montra docs, 2026-12-03). A partial fill cannot happen, so it is never booked.
- **The ceiling caps open exposure at cost,** not only orders in flight. A fill turns the reservation into lot cost, and that cost stays counted until the lot is sold. An exit returns the lot's cost basis to the module's cash, not its proceeds. A gain is swept; a loss lowers the module's cash until the next recompute.
- DEADLINE_SEC (60 s, Proposed) is shorter than RECEIPT_TIMEOUT_MS (180,000 ms, Required). Once a block whose time is past the swap's deadline shows its nonce unused, the swap can never fill, so its reservation is released then, without waiting for the timeout. Its nonce is still resolved before the next send (section 11.5).

ELYMM today: there are no reservations. Capital safety rests on one send at a time and on making no trade in a tick that moved money.

### 5.6 Lots and ownership

A **lot** is a quantity of the token bought or deposited in one transaction. Every lot has an owner: Module A, Module B, or the owner.

Each lot records: lot id, tokenId, module (A, B or owner), episode id (Module A only), source (trade_buy or owner_deposit), tx hash and block, time, quantity, remaining, reserved, cost basis in HYPE (HYPE paid plus buy gas) and cost per token.

| Seller | May sell | Cost and proceeds go to |
|---|---|---|
| Module A | Only its own lots, of its open episode | Module A |
| Module B | Only its own lots, assigned launch inventory included | Module B |
| Global risk exit: an owner command, or a section 10 rule that names it | Any module lot | Each lot's own module |
| Nobody, automatically | Owner lots | Not applicable |

Rules:

- Lots are sold oldest first within a module, and within an episode for Module A.
- Module A's average entry = the sum of the cost of its open lots / the sum of their remaining quantity (sections 9.8 and 9.9).
- A Module B sale never touches Module A's lots, so it never changes Module A's position or its exit plan.
- Which modes block which module's buys is set in section 9.10.

Launch inventory:

- The first-buy tokens go to the creator, the address that sent the launch (Montra docs, 2026-12-03). Launch from OWNER_ADDRESS or a dedicated launch wallet (section 3.5), so they are owner inventory from the start.
- The system never trades owner inventory.
- The owner may assign part of it to Module B as starting inventory: B_START_INVENTORY_PCT (0%, Owner decision) of the first-buy tokens. The owner transfers that part to the hot wallet and books it with `assign_inventory`.
- The assigned lot is booked as owner_deposit (token, module B) at first-buy cost: firstBuyIn x assigned quantity / firstBuyOut, from the `TokenLaunched` event. firstBuyIn includes the pool fee.
- The assigned cost counts inside Module B's ceiling. If it does not fit in available_B, the agent refuses the booking. So the owner first reads the most that fits, available_B x firstBuyOut / firstBuyIn tokens, on the treasury page (section 12.2), and transfers no more. The agent cannot send tokens back: its allowlist has no token transfer (section 11.4).

Invariant: the sum of remaining quantity over the open lots in the hot wallet equals the hot wallet's token balance in the ledger. Any difference from the chain is found by reconciliation (section 5.8).

ELYMM today: one average cost for the whole wallet, with no module and no lots (`src/exec/portfolio.js`).

### 5.7 Valuation and P&L

**Liquidation value** is what selling a quantity would pay now: an eth_call of `LaunchRouter.quoteExactIn` for selling the whole quantity at the latest block, after the pool fee and price impact. It is never the chart price or the mid price.

- T uses one quote for the whole hot token balance. Module figures quote each module's own quantity; they can add up to more than the whole, because each quote assumes it sells alone.
- If a quote reverts, the agent halves the amount until it quotes, values that part, and counts the rest at 0. A sale can take the price back to the pool's opening and no further (`PastOpening`, Montra docs, 2026-12-03).
- Values are refreshed every tick at the pinned block, and again before any decision that uses them.

```
cost basis (buy)  = HYPE paid + buy gas      (the pool fee is inside)
realized (sale)   = HYPE received - cost of the lots sold (FIFO)
                    - sale gas (approve + swap)
realized (revert) = - gas of the reverted send
unrealized        = liquidation value - open cost   (display only)
trading P&L       = realized + change in unrealized
capital           = hot HYPE + liquidation value of hot lots
```

- Realized P&L is after swap fees, gas and slippage: the amount received already reflects them.
- Trading P&L feeds the loss limits in section 10. It excludes every transfer (sweeps, top-ups, deposits, withdrawals), fee income, self-rebates and holder rewards. A sweep is never a loss and a deposit is never a gain.
- Capital is the base of the percentage limits in section 10.1, such as MAX_TRADE_PCT.
- Each module's report shows its gross trading P&L, its self-rebate on a separate line, and the net after rebate for display. Cost checks use the gross cost, with no credit for the rebate (sections 8.5 and 9.5).
- The gas of collects, distributes and sweeps is an operating cost with module none, shown on the treasury page (section 12.2).
- Unrealized P&L is never cash, never spendable and never income.

ELYMM today: realized P&L excludes gas and every figure is a float (`src/exec/portfolio.js`). The loss limits compare wallet value with the day start and the peak. Its own collects and sweeps are added to both (`src/funding/claim.js`), but a holder-reward push or a hand deposit still moves the figure.

### 5.8 Reconciliation

Reconciliation checks, every tick, that the hot wallet holds exactly what the ledger says.

1. **When.** Every tick, after open sends are settled, at the tick's pinned block. If a send is still unsettled, skip this tick and keep the last result.
2. **Book first.** Book every expected category found in the logs since the last reconciled block: the agent's own receipts; `RewardsPushed` with the hot wallet as holder (holder_reward); `Collected` with the cold reserve as recipient (cold sub-account, section 5.2). Expected categories are never mismatches.
3. **Expected.** Expected HYPE and expected tokens are the sums of every ledger entry for the hot wallet. Expected never resets. Only a new entry changes it, so a small difference cannot hide behind a moved baseline.
4. **Compare.** Difference = chain balance - expected, for HYPE and for the token. The token difference is valued with a liquidation quote.
5. **Tolerance.** Tolerance = max(RECON_TOLERANCE_HYPE, RECON_TOLERANCE_PCT x expected), with 0.001 HYPE and 0.1% (both Required). HYPE uses its expected balance; the token uses its expected value. At 15 HYPE expected, the tolerance is 0.015 HYPE.
6. **Nonce.** The hot wallet's nonce on chain must equal the next nonce the agent expects. A higher nonce means someone else sent with the hot key: EMERGENCY and an alert at once.
7. **Pass.** Both differences are within tolerance. Record the block and both differences, and set hot_hype_reconciled.
8. **Fail.** A difference is above tolerance:
   - the token goes PAUSED (section 10.3): no new intents, no collects and no sweeps; open sends still settle;
   - an incident record is written and an alert is sent, saying whether the balance rose or fell;
   - the owner finds the cause and books it (section 5.3). Once the difference is within tolerance, the owner resumes, in the same command if he chooses.
9. **Cold check,** information only. If the cold reserve's balance on chain is below the sum of all cold sub-accounts, alert. C is scaled down in T (section 5.2). This never pauses.

> **Note:** Anyone can send HYPE or tokens to the hot wallet. A gift above the tolerance pauses new orders until the owner books it as an adjustment. This is deliberate: the system fails closed, and the alert says the balance rose.

ELYMM today: there is no reconciliation. The live row's balances are overwritten from the wallet every tick (`src/agent/marketStep.js`), so a theft, a missed fill or a deposit simply changes capital.

### 5.9 Worked example

A 40 HYPE treasury, split by the register, makes one buy, collects its fees and sweeps the excess.

Assumptions:

- 3% tier, below the LP line: each trade pays 3% of its quote leg; 0.4% goes to the protocol and 2.6% to the creator side (Montra docs, 2026-12-03; section 3.2).
- Splitter slots: hot 8,000, cold 2,000.
- Register defaults, with the pilot caps A_CEILING_MAX_HYPE 10 HYPE and B_CEILING_MAX_HYPE 5 HYPE (Owner decision).
- Gas: base fee 0.5 gwei and tip 0, so a send pays 0.5 gwei per gas; maxFeePerGas is 1 gwei.
- The owner deposited 40 HYPE (15.1 HYPE to hot, 24.9 HYPE to cold), booked as owner_deposit.
- The token amount and the liquidation quote are illustrative.

All amounts are in HYPE.

| Step | What happens | Hot HYPE | Booked and counters |
|---|---|---|---|
| 1 | Recompute: H 15.1, C 24.9, U 0, so T = 40 | 15.1 | A_ceiling 10; B_ceiling 5; reserve 25 (62.5%); hot cap 15.1 |
| 2 | Module B proposes a buy of 0.4 | 15.1 | Reservation 0.40035; the guard passes |
| 3 | The buy mines: 200,000 gas; 9,000,000 tokens out | 14.6999 | trade_buy (B): -0.4 HYPE, +9,000,000 tokens; gas (B): -0.0001 |
| 4 | Reconcile | 14.6999 | Expected 14.6999, chain 14.6999: difference 0 |
| 5 | Finalize | 14.6999 | open_cost_B 0.4001; release 0.00025; cash_B 4.5999 |
| 6 | 40 HYPE of outside trades | 14.6999 | Nothing; creatorClaimable grows to 1.0504 |
| 7 | Collection cycle: distribute(), then collect(hot) | 15.54005 | fee_collected_outside 0.832; self_rebate (B) 0.00832; gas (none) -0.00017 |
| 8 | Sweep, since the excess 0.84015 is at least 0.1 | 14.6999105 | sweep_to_reserve 0.840129; gas (none) -0.0000105 |

```
Step 1  A = min(40 x 25%, 10) = 10      B = min(40 x 15%, 5) = 5
        reserve = 40 - 10 - 5 = 25   (62.5%, at least 60%)
        hot_cap = 10 + 5 + 0.1 = 15.1
Step 2  x = 0.4 + 350,000 x 1 gwei = 0.4 + 0.00035 = 0.40035
        0 + 0 + 0 + 0.40035 <= 5            (Module B ceiling)
        0 + 0.40035 <= 15.1 - 0.1 = 15.0     (hot wallet)
Step 3  gas = 200,000 x 0.5 gwei = 0.0001
        fee = 3% x 0.4 = 0.012; protocol 0.0016; creator 0.0104
Step 4  tolerance = max(0.001, 0.1% x 14.6999) = 0.0147
Step 5  open_cost_B = 0.4 + 0.0001 = 0.4001
        released = 0.40035 - 0.4001 = 0.00025
        cash_B = 5 - 0.4001 = 4.5999
Step 6  creator side = 2.6% x 40 = 1.04 outside + 0.0104 own
Step 7  owed(hot) = 1.0504 x 0.8 = 0.84032   owed(cold) = 0.21008
        due_hot = 0.0104 x 0.8 = 0.00832  ->  self_rebate 0.00832
        outside = 0.84032 - 0.00832 = 0.832
        gas = (250,000 + 90,000) x 0.5 gwei = 0.00017
        hot = 14.6999 + 0.84032 - 0.00017 = 15.54005
Step 8  hot_required = 0.1 + 10 + 4.5999 = 14.6999
        excess = 15.54005 - 14.6999 = 0.84015   (at least 0.1)
        sweep = 0.84015 - 21,000 x 1 gwei = 0.840129
        hot = 15.54005 - 0.840129 - 0.0000105 = 14.6999105
        cold = 24.9 + 0.840129 = 25.740129
```

The gas figures for distribute and collect (about 250,000 and 90,000 gas) are estimates from simulation (research 2026-11-27).

Results:

- **Fee income** reported so far: 0.832 HYPE, from the hot slot. The cold slot's 0.21008 HYPE is pending. When the owner collects it, 0.208 HYPE books as fee_collected_outside and 0.00208 HYPE as self_rebate.
- **Module B:** with an illustrative quote of 0.37 HYPE for its 9,000,000 tokens, its unrealized P&L is 0.37 - 0.4001 = -0.0301 HYPE. Its self-rebate, 0.0104 HYPE over both slots, is shown on a separate line and is not income.
- **Next recompute:** T = 14.6999105 + 0.37 + 25.740129 + 0.21008 = 41.0201195 HYPE. A = min(10.26, 10) = 10 and B = min(6.15, 5) = 5, so the caps still bind and the reserve grows to 26.02 HYPE (63.4%).

## 6. Token Universe and Multi-Token Readiness

The system trades only tokens the owner has registered, verified and approved. In the first release that is one token: the owner's own launch. Fees from one token never fund another without an explicit owner transfer.

### 6.1 Approved tokens only

> **Rule:** Approved tokens only, restored from the first design ("manually approved Montra tokens only"). An agent trades only its own token (TOKEN), and only while that token's registry record is verified and approved. Module A never buys an unregistered token. The Montra-wide context pools that Module A reads (section 9) are never traded.

The token registry holds one record per token (collection tokens, section 13.1):

| Field | Meaning | Source |
|---|---|---|
| tokenId, chain id | Token address; chain 99901 | Owner; eth_chainId |
| pool id and pool key | The token's one pool: currencies, fee flag, tick spacing, hook | TokenLaunched; tokenView |
| quote, decimals | Native HYPE; the token's decimals | tokenView; the token |
| factory, router, lens, hook | Montra contracts this token uses | REGISTRY; module set |
| config id, module set, masters | Launch row; its token and splitter masters | TokenLaunched; getConfig; getModuleSet |
| creator, launch block and time | Who launched it, and when | TokenLaunched |
| first buy in and out | The owner's launch buy: HYPE in, tokens out | TokenLaunched |
| fee terms | Tier, protocol and LP rates, LP line, stage | tokenView |
| anti-snipe end | earlyBuyFeeUntil: no bot buy before it | tokenView |
| fee route | Fee recipient; splitter slots and shares | LaunchHook; FeeSplitter |
| wallets | Hot wallet, cold reserve, owner address | Owner; wallet registry |
| verification | Result, block, time, record hash | The gate |
| approval | Approved record hash, by whom, when | `approve_token` |
| status | pending, active, paused or retired | Owner; the gate |
| budgets and limits | This token's ceilings, caps and limits | Settings (section 15) |

**Verification gate.** It runs at registration, at every agent start, and when the owner asks.

1. **Chain.** eth_chainId on the read RPC and on the send RPC equals CHAIN_ID (99901, Required).
2. **Registry.** REGISTRY (0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7, Required) gives non-zero factory, router and lens addresses.
3. **Launch.** The factory emitted exactly one `TokenLaunched` for the token. Its pool id, config id, creator, first buy and fee recipient go into the record.
4. **Module set.** `getConfig(configId)` and its `getModuleSet` exist. The pool's hook is the module set's hook, and the registry's `isKnownHook(hook)` is true.
5. **Code.** `eth_getCode(token)` is exactly the 45-byte EIP-1167 clone of the module set's tokenMaster, and the supply is above 0. "A clone with a supply is a launch" (Montra docs, 2026-12-03).
6. **Pool.** `tokenView(token)` gives hooks = that hook, fee = `0x800000` (the dynamic-fee flag), tick spacing 200, and a key whose hash is the pool id.
7. **Quote.** The quote is native HYPE (currency address 0).
8. **Terms.** The tier and the anti-snipe terms match the owner's launch choices (section 3).
9. **Fee route.** `recipientOf(poolId)` is SPLITTER. SPLITTER's code is the EIP-1167 clone of the module set's splitterMaster. Its `factory()` is the registry's factory, its `feeSource()` is the hook, and its pool id, token and quote match. Its `recipients()` and `shares()` equal the registry's slots: 2 to 4 slots, 10,000 in total. With a single cold recipient (section 3.3), `recipientOf(poolId)` is COLD_RESERVE_ADDRESS instead and FUNDING_MODE is off.
10. **Wallets.** With a splitter, the hot wallet holds a slot but is not the only recipient. Hot and cold have no code. Hot, cold and owner are three different addresses.
11. **Record.** Write the verified values, the block, the time and the record's hash. If any step fails, the agent refuses to start, records why and alerts.

**Approval.** The owner approves exactly the record the gate wrote, with `approve_token` naming the tokenId and the record hash (authentication in section 10.4). The status becomes active.

| Status | Meaning | Agent |
|---|---|---|
| pending | Registered; gate not passed or not approved | Does not start |
| active | Gate passed; the owner approved this record hash | Runs; the token state decides what it may do (section 10.3) |
| paused | Approval void: the record changed or the gate failed; or the owner paused it | Settles open sends; starts no intent |
| retired | The owner ended trading in the token | Does not start; funds and lots move by owner commands |

- The agent starts trading only when the status is active and the gate's record hash equals the approved one.
- A later difference (a moved slot, for example) voids the approval: the status becomes paused and an alert is sent. The owner reviews and approves the new record.
- The signer's allowlist is built from the approved record: pool key, router, token, splitter, hot wallet and cold reserve (section 11.4).
- The registry status says whether an agent may run at all. The token state (RUNNING, REDUCE_ONLY, PAUSED, EMERGENCY; section 10.3) says what a running agent may do.

ELYMM today: at start, `resolvePool` (`src/market/pool.js`) loads addresses from the registry, reads `tokenView` and checks `isKnownHook`. It compares no code, never asks the RPC for its chain id and records nothing, and `src/config.js` checks only that TOKEN is an address. Steps 4 and 9 match the setup checks of the feat/self-serve branch (section 6.4).

### 6.2 Per-token isolation

| Item | Per token | Shared across tokens |
|---|---|---|
| Hot wallet and key | One each; never reused | Nothing |
| Cold reserve | One ledger sub-account | The address may be shared |
| Ledger, budgets, reservations, lots | Keyed by tokenId | One database |
| Agent and lock | One agent; lease `agent:{tokenId}` | Nothing |
| Token state | RUNNING, REDUCE_ONLY, PAUSED or EMERGENCY | Portfolio buy block (section 6.3) |
| Settings | Settings with scope token, per agent | Scope global: identical in every agent |
| Funding | Its own fees and booked owner capital | Nothing without an owner transfer |
| Wallet registry | Entries carry tokenId and role | Every listed wallet is non-organic for every token |
| RPC use | Its share | One budget per server address (section 6.3) |
| Failures | Pause or stop that token only | A database outage stops all tokens |

Rules:

- No cross-token funding. Money moves between tokens only by an owner command, booked as an owner_withdrawal from one token's sub-account and an owner_deposit to the other (`move_between_tokens`, section 5.3).
- One token's loss, pause or emergency never changes another token's budgets, except through the portfolio caps (section 6.3).
- A wallet that trades for one token is a registry wallet for all tokens. Its trades are never organic anywhere (section 7.1).
- Each token's P&L and fee income are reported on their own. The portfolio view adds them up.

### 6.3 Portfolio limits

| Setting | Default | Status | Rule |
|---|---|---|---|
| MAX_ACTIVE_TOKENS | 1 token | Required | Most tokens with a running agent; more needs owner approval |
| PORTFOLIO_MAX_HOT_HYPE | none; pilot suggestion 20 HYPE | Owner decision | Most HYPE value in all hot wallets together |

**MAX_ACTIVE_TOKENS.** At start, each agent adds its tokenId to one shared portfolio document. The update is conditional: it succeeds if the tokenId is already listed (a restart), or while fewer than MAX_ACTIVE_TOKENS tokens are listed. If it fails, the agent refuses to start and alerts. Retiring a token frees its place.

**PORTFOLIO_MAX_HOT_HYPE.** It must be set before live trading. Two checks apply:

```
Daily, at the recompute (each agent):
  sum_caps = sum over active tokens of unscaled hot_cap
  if sum_caps > PORTFOLIO_MAX_HOT_HYPE:
    f = max(0, PORTFOLIO_MAX_HOT_HYPE - sum of GAS_RESERVE_HYPE)
        / sum of unscaled (A_ceiling + B_ceiling)
    every token's ceilings are multiplied by f      (section 5.2)

Live, every 60 s (supervisor):
  if sum over active tokens of (hot HYPE + liquidation value)
     > PORTFOLIO_MAX_HOT_HYPE:
    portfolio buy block on, in every token's budget document
    (section 5.5): no new buys in any token; alert
  the block lifts at the first check at or under the cap
```

- Sales, settlements and sweeps go on under the buy block.
- Each agent reads the other tokens' latest unscaled ceilings from the shared budget documents. Recomputes a few seconds apart can disagree for a moment; the live check is the backstop.
- With one token and the pilot values, the hot cap is 15.1 HYPE, under a 20 HYPE cap. So f = 1, and the live check leaves 4.9 HYPE of room for price gains before buys stop.

**RPC budget.** Montra's RPC allows 6,000 weight a minute per connection (an IPv4 address or an IPv6 /64). A plain read costs 1, a call 2 and a log query 10, and every send attempt counts too (Montra docs, 2026-12-03).

- An agent at TICK_MS 5,000 ms uses about 30 to 40 weight a tick, mostly log queries: about 360 to 480 a minute (estimate; measure in P1, section 14.3).
- Agents on one server share one connection budget. Each agent reports its weight use in its heartbeat. The supervisor keeps their total under a quarter of the budget, RPC_MAX_WEIGHT_PER_MIN 1,500 a minute (Proposed): once Montra's nodes are busy, only callers under a quarter of their own minute are served (section 11.6). The API server, the learner and retries have the rest. Past 1,500 it sends a WARNING alert, and the owner adds no agent until the total is back under (section 6.4).
- At 360 to 480 a minute each, one server address carries about 3 agents.

### 6.4 Adding a second token

1. **Owner decision.** The owner raises MAX_ACTIVE_TOKENS to 2 (Owner, .env, restart; logged in the audit log).
2. **Launch.** Launch the token as in section 3, with its own FeeSplitter (new hot wallet 8,000, cold 2,000) and a new hot key. Never reuse a hot key.
3. **Prove isolation once.** Before the first second token, run two paper agents on one database and confirm that data, leases, budgets and states stay apart (section 14).
4. **Register and approve.** Add the token and its wallets to the registries, run the gate (section 6.1) and approve the record hash.
5. **Process.** Add a pm2 entry for its agent with TOKEN, TRADING_KEYSTORE, SPLITTER, COLD_RESERVE_ADDRESS and its limits. Its global settings hash must equal the first agent's.
6. **Funding.** It is funded by its own fees and booked owner capital only. Nothing moves from the first token except by `move_between_tokens`.
7. **Portfolio cap.** Check the sum of hot caps against PORTFOLIO_MAX_HOT_HYPE. Raise the cap (Owner decision) or accept the scaling (section 6.3).
8. **RPC budget.** Run both agents and check the reported weight use (section 6.3).
9. **Paper, then live.** Start with LIVE_SWAPS_ALLOWED and LIVE_FUNDING_ALLOWED false (both Owner decision). Go live with small caps after the paper period (section 14.4).
10. **Dashboard.** Add the token's pages and the portfolio overview (section 12.2).

> **Note:** ELYMM's unmerged branch feat/self-serve (HEAD 18fe50c, 2026-12-04) is the candidate base for many tokens. It already has an encrypted key vault (one HD wallet, with keys handed to agents over IPC); a supervisor that forks one agent per token, with crash-loop protection; a gateway with per-token routes and an admin "Needs attention" list; enrolment with wallet roles and setup checks on the hook, the splitter and its slots; and an isolated treasury with its own key. It keeps one database per token, while Version 2.0 uses one shared database with tokenId keys (section 13.2). Either meets section 6.2, as long as the portfolio records stay in one shared place. Its own product decisions are not adopted: tokens run without owner approval, go live with no paper period, and send no push alerts. Version 2.0 keeps owner approval (section 6.1), paper first (section 14) and alerts (section 12.1).

## 7. Shared Market Measurement

Both modules read one shared measurement layer. It decides who traded and which swaps are organic. It builds the price series, the windows, the metrics and the volume baseline. It also runs the data-quality gates and the token age ladder. Module B (section 8) and Module A (section 9) use these definitions and never build their own.

- **Amounts** are in HYPE, the pool's quote asset, stored in wei (section 5.1). A swap's amount q is the pool side: the quote amount in the Swap event, which leaves out the hook's fee. Montra's API volumes use the same basis (Montra docs, 2026-12-03).
- **Prices** are in HYPE per whole token, read from the pool. USD is never used for measurement.
- **Time** is chain time: block timestamps, in whole seconds. The server clock (kept by NTP) is used only to judge freshness (section 7.5).
- **Status.** Every default in this section is **Proposed** unless marked **Required** or **Owner decision**. The settings register (section 15) is authoritative.

### 7.1 Wallet registry, attribution and counter-traders

**Wallet registry.** The registry lists every address that the owner or the system controls. Swaps by these addresses are never organic.

| Field | Meaning |
|---|---|
| address | The address, lowercase |
| token | One token, or all tokens |
| role | hot, cold_reserve, owner, funder, splitter, creator or other |
| bot_controlled | True when the server holds the key |
| approved_use | What it may do, e.g. "Module A and B trading" |
| effective_from, effective_to | Block times; effective_to is empty while active |
| added_by, added_at, reason | Who added or ended the entry, when and why |

- At start, the agent registers its hot wallet (bot_controlled true), COLD_RESERVE_ADDRESS and OWNER_ADDRESS (both Owner decision; section 5.2).
- The token's splitter comes from the token registry (section 6.1). The launch wallet is registered as creator.
- The owner adds funders and any other wallet he uses by command. effective_from may lie in the past for a wallet he has already used.
- Apart from these automatic entries, only the owner adds or ends entries, through the operator API. Each change goes to the audit log (section 12.3). Entries are never deleted; ending one sets effective_to.
- There is one registry per server.

> **Rule:** The owner registers every wallet he controls that may trade the token. The system cannot detect an unregistered owner wallet, so its swaps would count as organic.

**Trader attribution.** Each stored swap names its trader by Montra's rule (Montra docs, 2026-12-03):

| Swap path | Trader |
|---|---|
| Through LaunchRouter | Swapped.sender, the router's caller |
| The launch's first buy | The creator |
| Through any other router | The wallet the token moved to (buy) or from (sale) |
| A router holds the tokens or nets two swaps | That router, as the transfer shows |

- The Swap event's sender is a router, never the trader. It is not used (Montra docs, 2026-12-03).
- The Montra API's trade `sender` follows the same rule, so our trader and Montra's agree.
- Read each new swap transaction's receipt once. It gives the transaction's sender (txFrom), the Swapped and FeeAccrued logs and the token's Transfer logs. Use the Transfer to or from the PoolManager whose amount equals the swap's token amount.
- If no transfer matches, the trader is txFrom and the swap is flagged attribution=tx_from.
- Store with each swap: trader, txFrom, the Swapped recipient (when present), the hook's fee (FeeAccrued.fee, so a trader's paid price can be rebuilt) and the attribution path.

**Counter-traders.** A counter-trader is an outside wallet that keeps taking the other side right after the bot trades. Its flow is not organic.

- A hit: the wallet trades the opposite side within CANDLE_COUNTER_REACT_SEC 120 s after a hot-wallet trade (either module; in paper mode, a paper trade). One hit per bot trade per wallet.
- A wallet with at least CANDLE_COUNTER_MIN_HITS 3 hits in the last CANDLE_COUNTER_LOOKBACK_MIN 360 min is a counter-trader. The mark lapses as its hits age out.
- A wallet that section 11.2 finds sandwiching a bot trade is a counter-trader for CANDLE_COUNTER_LOOKBACK_MIN 360 min.
- A registry wallet is never a counter-trader.

**Swap classes.** A candle or metric puts every swap it reads into exactly one class. It uses the registry and the counter-trader set of that moment.

| Class | Rule | Counts in |
|---|---|---|
| registry | Trader, txFrom or Swapped recipient is a registry wallet active at the swap's time | Registry flows and guards; never organic |
| counter | Not registry; the trader is a counter-trader | Counter flows; never organic |
| organic | Every other swap | Organic candles and metrics |

- A **qualifying swap** is an organic swap of at least METRIC_MIN_SWAP_HYPE 0.015 HYPE (about $1 at $66.07; new setting). Counts of swaps, traders and sellers use qualifying swaps only. Volumes use every organic swap.
- A wallet that buys and sells within seconds (a round trip) stays organic in Version 2.0. Replay measures how much volume such trips add (section 14).

> **Why:** A dust swap costs almost nothing. Without a size floor, a few of them could fake activity counts or unlock the outside-trade rule (section 8.8). Montra's own recent-trades list also starts at $1 (Montra docs, 2026-12-03).

> **Note:** Wallet exclusion is only a minimum safeguard: it cannot prove that every remaining trade is independent or unrelated. (Kept from Version 1.0.)

**ELYMM today.** The trader is the transaction's sender, read by batched eth_getTransactionByHash (src/market/ingest.js). Only the hot wallet counts as ours. Counter-traders are dropped from candles only (src/engine/candles.js), and the metrics include our own swaps (src/market/metrics.js).

### 7.2 Price series, candles, windows, retention and backfill

**Sources.**

| Source | Gives | Used for | Cadence |
|---|---|---|---|
| Pool read (LaunchLens PoolView) | Price, activeLiquidity, buyFee, pool config | Live price, gates, valuation | Every TICK_MS 5,000 ms |
| Swap logs (PoolManager, by pool id) | q, token amount, price after the swap | Candles and metrics | Every tick, from the cursor |
| Receipts of new swap transactions | txFrom; Swapped, FeeAccrued and Transfer logs | Attribution and hook fee (section 7.1) | Once per transaction |
| ModifyLiquidity logs | Liquidity added and removed | Liquidity gate (section 7.5) | When a fall is suspected |
| Montra API candles | 1-minute price candles | Price backfill only | For gaps |
| Montra API token card | price, launchedAt | Price-agreement gate | Every PRICE_CHECK_EVERY_SEC 30 s |

- Reads go to READ_RPC_URL (default: MONTRA_RPC_URL). The API is MONTRA_API_URL, https://api.montramarkets.xyz (Required).
- The live feed is the RPC swap ingest. Montra's SSE stream ran 4.6 to 11 s behind block time (measured 2026-11-27), so decisions never use it.
- A single receipt is probably a plain read (weight 1). The docs give weight classes only, so this is unverified; measure it in P1.

**Read budget.** Montra's RPC serves 6,000 weight a minute per connection (an IPv4 address or an IPv6 /64). A plain read costs 1, a call 2, a block's receipts 5 and a log query 10. A log query spans at most 10,000 blocks, or 100,000 with a contract and an indexed topic, and returns at most 10,000 logs (Montra docs, 2026-12-03). At about 6.4 blocks a second, 100,000 blocks is about 4.3 h (computed).

- One agent at TICK_MS 5,000 ms makes, each tick, its log queries, the pool read, balance reads and a valuation quote. It adds depth probes every DEPTH_EVERY_TICKS 6 ticks (30 s) and one receipt per new swap transaction.
- That is about 360 to 480 weight a minute (estimate; measure it in P1). Agents that share an address keep their total under RPC_MAX_WEIGHT_PER_MIN, 1,500 a minute (section 11.6), so one address carries about 3 agents.
- The portfolio supervisor divides the budget among agents that share an address (section 6.3).

**Price.** The mid comes from the pool's sqrtPriceX96, converted to HYPE per whole token (both sides have 18 decimals). In a Uniswap v4 pool only a swap moves the price; adding or removing liquidity does not. So the price after each stored swap rebuilds every 1-minute close exactly.

**Candles.** Module B and the price metrics use 1-minute candles built from ingested swaps.

| Field | Definition |
|---|---|
| open | The previous minute's close |
| close | Price after the minute's last swap; the open if no swap |
| high, low | Highest and lowest of the open and every swap price in the minute |
| organic buy, organic sell | Sum of q over organic buys, sells (HYPE) |
| counter buy, counter sell | Sum of q over counter-trader buys, sells |
| registry buy, registry sell | Sum of q over registry buys, sells |

- A candle is red when close < open, green when close > open, and flat otherwise.
- A minute is covered once the ingest cursor has passed its last block. An uncovered minute is a gap (null).
- A trigger (sections 8.4 and 8.5) may not use a gap, or the candle right after one.
- Candle prices come only from ingested swaps. Montra's API candles differ: their open is the bucket's first trade, and buckets with no trades are left out (Montra docs, 2026-12-03).

**Windows.** METRIC_WINDOWS (Required, fixed in code): 5m, 15m, 30m, 1h, 6h, 24h and 7d.

- Window W at minute m covers the closed minutes from m - W up to m: the swaps whose block time falls in that span.
- Before the token is W old, the window starts at launch and is marked short. Module B's mode tests accept short windows. Section 9 says how Module A treats them.
- Section 9.4's disjoint segments use the same functions over their own start and end.
- Risk checks in section 10 may use rolling windows in seconds. They read the same stored swaps.

| Window | Main users |
|---|---|
| 5m, 15m, 1h | Module A segments (section 9.4) |
| 30m | Module B modes; the volume baseline (section 7.4) |
| 6h | Module A volume cap and segments (sections 9.4, 9.8) |
| 24h | Module A trigger high; 24 h limits |
| 7d | Module A 7D-ex-24h segment |

**Retention.**

| Data | Kept | Setting |
|---|---|---|
| Swaps, with trader, txFrom, recipient and attribution | Forever | SWAP_RETENTION_DAYS forever (Required) |
| Pool snapshots | 7 days | SNAPSHOT_TTL_DAYS 7 days (Required) |
| API candles used for backfill | Forever, marked source=api | None |
| Baseline samples, mode history, liquidity events | Forever | None (section 13) |

7-day metrics come from stored swaps or candles, never from snapshots.

**Backfill.**

1. First start: ingest swaps from the launch block, the block of the token's TokenLaunched log. Do not start at the current block. For the owner's token, start the agent at launch.
2. Restart: resume from the stored cursor. Trading waits until the ingest-health gate passes (section 7.5).
3. If chain logs cannot be read for a stretch, fill its prices from Montra API candles: `GET /api/tokens/{token}/candles` with interval=1m, from and to (in milliseconds) and limit=2000. One request covers about 33 h, so 7 days takes 6 requests. Always pass interval=1m: the default is 5m (Montra docs, 2026-12-03).
4. Convert each API candle: open = our previous close; close = API close; high = max(open, API high); low = min(open, API low).
5. A missing API bucket had no trades. It becomes a flat candle at the previous close.
6. API candles fill prices only. They never feed organic metrics, and they are never trigger candles.

> **Note:** How far back Montra serves 1-minute candles is unverified. Check it with one call for a token at least 7 days old. If the history is shorter, use 1h candles (168 for 7 days) for 7-day price metrics only.

**ELYMM today.** The agent's first start begins at the current block (src/agent/marketStep.js). Only the learner's own-token backfill (backfillOwn, src/learn/corpus.js) writes older swaps, and only when a learning cycle runs. Window prices come from snapshots, which expire after 7 days. Candles mix tick mids with swap prices (src/engine/candles.js). ELYMM never calls the Montra API.

### 7.3 Organic metrics

Each metric below is computed for every window in METRIC_WINDOWS and for section 9.4's segments. For trader i, B_i and S_i are that trader's organic buy and sell volume in the window.

**Organic metrics** (organic swaps only, section 7.1):

| Metric | Formula | Unit | Window | Minimum sample |
|---|---|---|---|---|
| Volume V | B + S | HYPE | All | None: 0 is a value |
| Buy volume B | Sum of q over organic buys | HYPE | All | None |
| Sell volume S | Sum of q over organic sells | HYPE | All | None |
| Net selling NS | S - B | HYPE | All; candle runs | None |
| Swaps n | Count of qualifying swaps | swaps | All | None |
| Traders u | Distinct traders of qualifying swaps | wallets | All | None |
| Net sellers | Traders with S_i > B_i and a qualifying sell | wallets | All | None |
| Imbalance I | (B - S) / (B + S) | ratio, -1 to 1 | All | n ≥ METRIC_MIN_SWAPS 3 and B + S > 0; else NULL |
| Top-trader share | Largest B_i + S_i, divided by V | % | All | n ≥ 3; else NULL |
| Largest seller share | Largest S_i, divided by S | % | All | n ≥ 3 and S > 0; else NULL |

- Imbalance is NULL, not 0, when volume is zero.
- For display, imbalance_pct = I × 100. A positive value means buying dominates (as in Version 1.0).

**Price metrics** (the pool's price, whoever traded):

| Metric | Formula | Unit | Window | Minimum sample |
|---|---|---|---|---|
| Close p | Close of the last closed minute | HYPE per token | Latest | A covered minute |
| Change | Last close / first open - 1 | % | All | Complete window |
| High, low | Highest, lowest 1-minute close | HYPE per token | All | Complete window |
| Drawdown | 1 - p / high | % | All | Complete window |
| Volatility | Sample standard deviation of 1-minute log returns | per minute | All | 2 returns |
| Red, green candles | Count of red, green candles | candles | All | Chain-covered window |
| Red runs | Maximal red sequences with organic NS > 0 | runs | All | Chain-covered window |

A red run cut by the window's start still counts.

**Other metrics** (not organic; for the checks in section 10.2): our volume (the hot wallet), pool volume P = our volume + organic volume, and our share = our volume / P. Counter-trader and other registry volume is not in P, so it never makes room for our trades.

**NULL rules.**

- Sums and counts of a complete window are never NULL. 0 is a valid value.
- Every metric of an incomplete window is NULL (section 7.5).
- A NULL never passes a threshold. Module B treats a mode test that reads NULL as not met (section 8.2). Missing data puts Module B in RISK (section 7.5). Section 9 scores a NULL sub-metric 0.

**Version 1.0's five measurements** map as follows:

- organic volume: V;
- transaction frequency: n;
- buy/sell imbalance: I;
- liquidity depth: the depth probe (section 11.2) and outside liquidity (section 7.5);
- activity consistency: the hold times of section 8.2.

**ELYMM today.** src/market/metrics.js has the 5m, 15m, 1h and 24h windows only. Imbalance is 0 at zero volume. Volumes, uniqueTraders and topTraderShare include every swap, ours too.

### 7.4 Volume baseline

The baseline is the token's normal organic volume per 30 minutes. Module B's modes compare the last 30 minutes with it.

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

- A bucket that is not fully covered is skipped. It is never counted as 0.
- Refresh at each bucket close, once the bucket is covered. Refresh at once when the wallet registry changes: samples are stored per bucket, and a registry change recomputes those inside the lookback.
- With the defaults, the baseline is first ready about 18 to 18.5 h after launch: 6 h are skipped, then 24 samples of 30 min are needed. The lookback is full 78 h after launch (144 samples).
- Until the baseline is ready, Module B stays in WARMUP (section 8.2).

> **Why:** The median ignores one large trade, which is what Version 1.0 asked of "robust statistics and outlier filtering". Skipping the first 6 h keeps the launch frenzy out; otherwise every later hour would read as LOW. The floor stops a fading pool's baseline from shrinking until one small trade reads as HIGH or SELL-OFF; such a pool falls into LOW instead. There is no time-of-day profile: 72 h gives only 3 samples per half-hour slot.

### 7.5 Data-quality gates

Every tick checks these gates. A short failure blocks new orders. A lasting failure puts the token in RISK (section 8.2) and sends an alert (section 12.1).

| Gate | Measured as | No new order when | RISK and alert when |
|---|---|---|---|
| Read freshness | Age of the last good pool read and of the head block | Over STALE_MS 30,000 ms (Required) | Over STALE_RISK_SEC 300 s (Required) |
| Ingest health | Head block time minus the last fully ingested block's time | Over INGEST_MAX_LAG_SEC 30 s | Over STALE_RISK_SEC 300 s |
| Completeness | Uncovered part of a window | The order's rule reads an incomplete window | A Module B mode input is NULL for lack of data |
| Price agreement | abs(RPC mid / API price - 1) | - | Over PRICE_DISAGREE_PCT 3% for over PRICE_DISAGREE_SEC 120 s |
| API reachable | Time since the last good API answer | - | Over STALE_RISK_SEC 300 s |
| Outside liquidity | Fall of outside-LP liquidity (below) | - | All three conditions below hold |
| Pool terms | totalFee, quote, hook and recipient against the token registry | - | Any difference |

**What each gate does.**

- **No new order.** For freshness and ingest health, this stops every order of the token: both modules, sells included. For completeness, it stops each order whose rule reads an incomplete window. No trade runs on data the system cannot trust.
- **RISK** from the outside-liquidity gate is reduce-only: no buys, while sells into outside buying continue. Every other gate's RISK stops all new orders of both modules, Module A's exits included (section 8.2).
- **Clearing.** A gate's RISK cause clears when the gate passes. RISK then ends after B_MODE_HOLD_MIN 5 min with no cause (section 8.2). A pool-terms change needs the owner.

**Gate details.**

- **Read freshness.** The head block's time is compared with the server clock, so a stalled sequencer shows here.
- **Ingest health.** A swap whose trader cannot be found stops the cursor, as in ELYMM today. The lag then grows until the gate blocks trading. A stuck ingest blocks trading; it is never just logged.
- **Completeness.**
  - Organic metrics need every block of their window ingested.
  - Price metrics may use API-filled minutes. Their window is incomplete when minutes with neither chain nor API data exceed WINDOW_MAX_GAP_PCT 50% of it.
  - Trigger candles must be chain-covered (section 7.2).
- **Price agreement.**
  - The API price is the token card's price, read every PRICE_CHECK_EVERY_SEC 30 s (new setting).
  - The API's indexer ran 3 to 52 blocks behind the chain. The token card was cached for 3 s, and stale copies could be served for up to 60 s (measured 2026-11-27). So only a gap lasting PRICE_DISAGREE_SEC 120 s counts.
  - Replay measures false alarms on fast tokens.
- **API reachable.** A 429 or 503 answer counts as no answer. A 503 carries a retry-after time: wait it before asking again. After a 429, wait for the next scheduled check (Montra docs, 2026-12-03). This gate fails closed: without a second source, the price check cannot run.
- **Outside liquidity.** The seed is locked and never counts as outside liquidity (Montra docs, 2026-12-03). Montra's /liquidity route is hourly, too slow for a 15-minute rule, so the gate reads the pool:

```
L_out  = activeLiquidity - seedLiquidity    while the tick is inside the seed's range
       = activeLiquidity                     otherwise
L_high = highest L_out read in the last LIQ_DROP_WINDOW_MIN          (15 min)
fall   = L_high - L_out now
RISK when  fall >= LIQ_DROP_PCT/100 x L_high                          (25%)
      and  fall >= LIQ_DROP_MIN_DEPTH_PCT/100 x activeLiquidity at L_high   (5%, new)
      and  a ModifyLiquidity log removed liquidity from the pool in the window
```

- Query the ModifyLiquidity logs only when the first two conditions hold: one log query.
- The cause ends when the three conditions no longer hold.

> **Why:** A price move out of an LP's range also lowers activeLiquidity. Only a removal log shows that someone withdrew. The 5% depth condition keeps a small ladder bot's band changes from stopping buys.

- **Pool terms.** They are read from PoolView's config on every pool read. Some changes are expected and do not count: stage moves (graduation, the LP line) and the LP fee switching on. For any other change, the owner confirms the new terms in the token registry (section 6.1).

**ELYMM today.**

- STALE_MS skips one trade at a time (src/risk/checks.js).
- A stuck ingest only logs a warning (src/agent/marketStep.js).
- A 25% liquidity change between snapshots only warns (src/market/anomalies.js).
- There is no second price source.

### 7.6 Token age ladder

Token age = the latest block time minus the launch time. The launch time is the block time of the token's TokenLaunched log; the API's launchedAt agrees. Do not use LaunchToken.launchBlock(): it is the parent chain's block number (Montra docs, 2026-12-03).

| Token age | Module B | Module A |
|---|---|---|
| Anti-snipe fee above the pool fee (LAUNCH_ANTI_SNIPE_WINDOW_SEC 300 s, Owner decision) | RISK: no buys, no sells | Off |
| Window over, under B_WARMUP_AGE_H 6 h | WARMUP at B_WARMUP_SCALE_PCT 50% | Off |
| 6 h to A_MIN_AGE_H 24 h (Required) | WARMUP until the baseline is ready (about 18 h), then normal modes | Off |
| 24 h to A_FULL_AGE_DAYS 7 days (Required) | Normal modes | Re-normalized Timeframe Score; pass mark A_YOUNG_PASS 85 (section 9.6) |
| 7 days or older | Normal modes | Full weights; pass mark A_SCORE_PASS 80 |

- "Anti-snipe fee above the pool fee" is read on chain: PoolView's buyFee above totalFee, or earlyBuyFeeUntil after the latest block time. This is the same test as ELYMM's anti_snipe check.
- Sales never pay the anti-snipe fee (Montra docs, 2026-12-03). Module B still does not sell in the window: flow is distorted then, and Module B holds tokens only if B_START_INVENTORY_PCT is above 0%.
- "Normal modes" means SELL-OFF, HIGH, LOW or NORMAL as they apply. Module B stays in WARMUP at any age while the baseline is not ready (section 8.2). RISK and EMERGENCY can occur at any age.

## 8. Module B: Flow Support

**Status.** Every default in this section is **Proposed** unless marked **Required** or **Owner decision**. The settings register (section 15) is authoritative.

### 8.1 Role and limits

Module B is a small, always-on liquidity responder: ELYMM's candle strategy, bounded, with its rules written down. It acts after a closed 1-minute candle shows organic flow. It absorbs part of real outside selling and supplies part of real outside buying.

- **Budget.** Module B's ceiling C_B is set daily by section 5.2: B_CEILING_PCT 15% of treasury value, at most B_CEILING_MAX_HYPE (Owner decision). Module B can lose at most C_B between two daily recomputes.
- **Lots.**
  - Module B sells only its own lots (section 5.6).
  - These include any starting inventory the owner assigns from the first buy: B_START_INVENTORY_PCT, default 0% (Owner decision). It is booked at first-buy cost inside C_B.
  - Module B never sells Module A or owner lots.
- **Flow only.** Every trade needs organic flow of at least B_MIN_FLOW_HYPE 0.5 HYPE in closed candles (sections 8.4 and 8.5). Module B never trades in a quiet pool.
- **Its trades are registry trades.** They never count as organic volume or as recovery.
- **AI is advisory.** ELYMM's model may shrink a size (size_mult 0 to 1) or pause trading for at most 120 min. It may never raise a size, ease a threshold or bypass a check. src/intel/merge.js already clamps it this way.

**Excluded from Version 2.0.** These values are **Required** and fixed in code. config.js refuses to start with any other value.

| Setting | Value | Why |
|---|---|---|
| QUIET_BUYS | off | Buys when nobody trades: simulated demand |
| UNWIND | off | Sells into a quiet pool; its buy-back made a self-trading loop |
| SUPPORT_MODE_ALLOWED | false | The old support overlay; Module B replaces it |
| STRATEGY_MODE | candle | The band strategy is retired |
| LP_ENABLED | false | Liquidity provision stays gated (section 11.6) |

> **Note:** QUIET_BUYS and UNWIND are not part of Version 2.0. The unwind's 50% buy-back was reverted on 7 December 2026 (ELYMM commit 14d0430). It is kept for reference only, on branch keep/unwind-buyback.

**What Module B cannot do** (kept from Version 1.0). It cannot create independent buyers. It cannot guarantee organic volume or depth, or make creator fees continue. When nobody trades, it does nothing.

> **Note:** Version 1.0 said "Normal: monitor only" and "pause when healthy", and it stopped purchases in low demand. That left Module B no state in which it could act. Version 2.0 treats flow-matched trades as liquidity responses, not discretionary purchases, and gives each mode an action (section 8.3). Appendix A records the change.

### 8.2 Modes

Module B is always in exactly one of seven modes. At every covered minute (section 7.2), the modes are tested in priority order, and the first that matches wins. NORMAL takes whatever is left, so the modes form a complete partition. RISK and EMERGENCY causes also act at any tick, without waiting for the minute.

**Inputs** (the 30-minute window, section 7.3):

- V30: organic volume;
- NS30: organic net selling;
- I30: imbalance;
- n30: qualifying swaps;
- sellers30: net sellers;
- runs30: red runs with organic net selling;
- hi30: highest 1-minute close;
- p: the last close;
- base: the baseline (section 7.4).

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

**RISK causes.** RISK has two groups. When causes of both groups apply, Stop wins.

| Cause | Group | Clears when |
|---|---|---|
| A data gate at RISK (section 7.5) | Stop | The gate passes |
| Pool terms changed (section 7.5) | Stop | The owner confirms the terms |
| Anti-snipe fee above the pool fee (section 7.6) | Stop | The buy fee is back to the pool fee |
| PAUSED for any cause, e.g. owner, failure limit, reconciliation (sections 5.8, 10.3, 10.4) | Stop | The owner resumes |
| AI pause | Stop | The pause ends (at most 120 min) |
| Market state manipulated or unknown, e.g. a sandwich (section 11.2) | Stop | The state clears |
| Restart (section 8.9) | Stop | Gates pass and the 30-min window is covered |
| REDUCE_ONLY after the daily loss limit (section 10.1) | Reduce-only | 00:00 UTC |
| REDUCE_ONLY after the drawdown limit (section 10.1) | Reduce-only | The owner clears it |
| Outside-LP liquidity drop (section 7.5) | Reduce-only | The drop conditions end |

The failure limit is FAILED_TX_LIMIT 3 failures within FAILED_TX_WINDOW_MIN 30 min (both Required).

**Hysteresis.**

- A mode is held at least B_MODE_HOLD_MIN 5 min before a lower-priority mode may replace it. A higher-priority mode replaces it at once.
- L1 must hold at every minute for B_LOW_HOLD_MIN 30 min. V30 is itself a 30-minute sum, so LOW by volume needs about an hour of thin trading. This covers Version 1.0's "activity consistency" and its 30-minute confirmation.
- SELL-OFF ends only after B_SELLOFF_EXIT_MIN 30 min with no new low.

**NULL and early cases.**

- A test that reads a NULL metric is not met. With n30 below 3, I30 is NULL, so H and S2 fail, and L2 makes the mode LOW. One large trade therefore never makes HIGH.
- A NULL caused by missing data is a data-gate failure: RISK (section 7.5).
- Before the baseline is ready, base = BASELINE_FLOOR_HYPE 1 HYPE. S1 therefore still works during WARMUP.
- HIGH and LOW never both match. H needs I30, which needs at least 3 swaps, and volume of at least 2.0 × base.

**Example** (base 2 HYPE).

- S1 needs at least 6 HYPE of organic net selling in 30 min, from 4 or more net sellers, over 3 or more red runs.
- H needs at least 4 HYPE of organic volume, with imbalance between -0.2 and 0.2.
- LOW starts after volume stays under 1.6 HYPE for 30 min, or at once with fewer than 3 qualifying swaps.

**Hand-off.** SELL-OFF starts Module A's episode evaluation (section 9.10). Module B neither buys nor sells then.

### 8.3 Actions by mode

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

- "Shares" are B_BUY_SHARE_PCT, B_SELL_SHARE_PCT and B_HEAVY_SELL_SHARE_PCT. "Module B caps" are B_MAX_TRADE_PCT, B_MAX_RUN_BUY_PCT and B_MAX_NET_BUY_PCT_24H. Global limits (section 10.1) are never scaled up.
- Reduce-only allows sells; it does not force them. The sell rule runs unchanged, cost floor included.
- Module A reads Module B's mode. LOW and RISK block Module A's new entries, and its exits run where section 9.9 allows (section 9.10).

### 8.4 Buy rule

The rule is checked on every tick (TICK_MS 5,000 ms) during minute m, against the closed candles up to minute m - 1. It runs when the last closed candle is red. The sell rule (section 8.5) runs when it is green, and any other last candle gives `no_move`. Each step must pass. The first step that fails gives the stored wait reason.

1. The mode allows buys (section 8.3), and the hot wallet has made no trade in minute m. Otherwise wait `buys_off` (mode) or `traded_this_candle`.
2. This minute's delay, 0 to CANDLE_DELAY_MAX_SEC 20 s, has passed. Otherwise wait `jitter_delay`.
3. Run R is the last closed candles that are red and chain-covered, at most CANDLE_DROP_CANDLES 3. R stops at any candle that an earlier sent Module B buy was sized on, so each candle's selling is answered once. The candle before R is chain-covered too. If R is empty, wait `no_move`.
4. The drop of R, (open of R's first candle - close of R's last) / open of R's first, is at least CANDLE_DROP_BPS 50 bps. Otherwise wait `no_move`.
5. Own move: if registry sells over R are at least the organic sells over R, and above 0, wait `own_move`. A fall that a registry wallet's sale made is never bought.
6. Flow: NS_R, the organic sells minus organic buys over R, is at least B_MIN_FLOW_HYPE 0.5 HYPE. If NS_R is 0 or less, wait `counter_traders_only` when counter-traders sold, else `no_outside_selling`. If NS_R is above 0 but under the minimum, wait `below_min_flow`.
7. Not recovered: the current mid is at or below the open of R's first candle. Otherwise wait `recovered`.
8. Band: Module B's token share s_B is below B_BAND_MAX_PCT 60% (section 8.6). Otherwise wait `inventory_full`.
9. Above last sell: VS is the VWAP of registry sells over the last CANDLE_MEMORY_MIN 60 min. If VS exists and the mid is above it, wait `above_last_sell`.
   - CANDLE_BUY_ABOVE_SELL is false by default, so this wait always applies.
   - When it is true, a buy above VS may go ahead only if R's drop is at least the round-trip cost: 2 × pool fee + this buy's quoted impact.
10. Size (section 8.7) is at least MIN_TRADE_QUOTE 0.05 HYPE. Otherwise wait `below_min_trade`.
11. Hand-off: the intent goes to reservation (section 5.5), the risk checks (section 10) and execution (section 11).

**Example.**

- A run of 2 red candles falls 1.2%. Organic sells are 3.4 HYPE and organic buys 0.4 HYPE, so NS_R = 3.0 HYPE.
- There are no registry sells, the mid is below the run's open, s_B is 30%, and there was no registry sell in 60 min.
- The raw size is 25% × 3.0 = 0.75 HYPE.
- At the opening's depth, a 100 bps impact allows about 0.42 HYPE, so the depth cap (70% of that impact) is about 0.3 HYPE (computed). The other caps are larger here.
- In a calm market state, after jitter, the buy is about 0.22 to 0.3 HYPE.

> **Note:** CANDLE_DROP_BPS and CANDLE_RISE_BPS are flow filters, not profit signals. A 50 bps move is far below the round-trip cost on any tier (5.91% on 3%; computed). Module B is protected by its sell cost floor (section 8.5), its band and its budget, not by these thresholds.

### 8.5 Sell rule

1. The mode allows sells (section 8.3), and the hot wallet has made no trade in minute m. Otherwise wait `sells_off` (mode) or `traded_this_candle`.
2. This minute's delay has passed. Otherwise wait `jitter_delay`.
3. The last CANDLE_UP_CANDLES 1 closed candle is green and chain-covered. The candle before it is chain-covered too. With a larger setting, the last that many candles must all be green. Call this run G. Otherwise wait `no_move`.
4. The rise of G, (close of G's last candle - open of G's first) / open of G's first, is at least CANDLE_RISE_BPS 50 bps. Otherwise wait `no_move`.
5. Own move: if registry buys over G are at least the organic buys over G, and above 0, wait `own_move`.
6. Flow: NB, the organic buys minus organic sells in G's last candle, is at least B_MIN_FLOW_HYPE 0.5 HYPE. Otherwise wait `counter_traders_only`, `no_outside_buying` or `below_min_flow`, as in section 8.4.
7. Not reversing: the current mid is at or above the open of G's last candle. Otherwise wait `reversing`.
8. Band: Module B holds tokens, and s_B is above B_BAND_MIN_PCT 10%. Otherwise wait `no_tokens` or `band_min`.
9. Size (section 8.7):
   - NB × B_SELL_SHARE_PCT 25%;
   - or NB × B_HEAVY_SELL_SHARE_PCT 50% when s_B is at or above B_BAND_MAX_PCT 60%.

   The size must be at least MIN_TRADE_QUOTE 0.05 HYPE. Otherwise wait `below_min_trade`.
10. Cost floor (below_last_buy):
    - VB is the VWAP of registry buys over CANDLE_MEMORY_MIN 60 min, as HYPE paid per token, fees included.
    - Quote the planned sale with quoteExactIn at the latest block.
    - Its executable price (HYPE out per token, after fee and impact) must be at least VB. Otherwise wait `below_last_buy`.
    - The floor is waived when s_B is at or above B_BAND_MAX_PCT 60%. CANDLE_SELL_BELOW_BUY stays false (Required, fixed in code).
11. Hand-off, as in section 8.4.

- Both prices in step 10 carry one fee and one impact each. The test is therefore "buy VWAP plus round-trip cost", with nothing counted twice. The self-rebate is not credited (section 5.4).
- With no registry buy in the window, step 10 does not apply. The band and the budget still bound the trade.

> **Note:** CANDLE_UP_CANDLES is 1 here, against 2 in ELYMM today. Version 2.0 sells after one closed green candle, so sells become more frequent. The owner can keep 2.

### 8.6 Inventory band

The band keeps Module B holding both HYPE and tokens, so it can respond to selling and to buying. It defines Version 1.0's undefined "exposure" and "approved range".

```
TV_B = liquidation value of Module B's lots: quoteExactIn for selling them all (section 5.7)
H_B  = Module B's available HYPE
     = C_B - cost basis of open B lots - open B reservations
           - B's realized losses since the daily recompute (sections 5.2, 5.7)
s_B  = TV_B / (TV_B + H_B)
       s_B = 0 with no lots; s_B = 100% when H_B <= 0 and lots exist
```

| Share s_B | Buys | Sells |
|---|---|---|
| At or below B_BAND_MIN_PCT 10% | Allowed | None |
| Above 10%, below 60% | Allowed | B_SELL_SHARE_PCT; cost floor on |
| At or above B_BAND_MAX_PCT 60% | None | B_HEAVY_SELL_SHARE_PCT 50%; cost floor waived |

- A trade is cut so it does not carry s_B past an edge. A buy may take the share up to 60% at most; a sale may take it down to 10% at the least (section 8.7).
- The band uses Module B's own sub-ledger, not the hot wallet's balance. Module A's lots and the gas reserve are outside it.

### 8.7 Sizing and caps

```
k_share, k_cap = mode factors (section 8.3)
                 1 and 1 normally; WARMUP 0.5 and 0.5; LOW buys 0.5 and 1

flow_buy  = NS_R x B_BUY_SHARE_PCT/100 x k_share
flow_sell = NB x share/100 x k_share
            share = B_HEAVY_SELL_SHARE_PCT if s_B >= B_BAND_MAX_PCT, else B_SELL_SHARE_PCT

cap  = min( k_cap x B_MAX_TRADE_PCT/100 x C_B,
            MAX_TRADE_QUOTE,
            MAX_TRADE_PCT/100 x capital,
            depth cap )
buy:   cap = min( cap,
                  k_cap x B_MAX_RUN_BUY_PCT/100 x C_B - B buys in this dump,
                  k_cap x B_MAX_NET_BUY_PCT_24H/100 x C_B - B net buys in the last 24 h,
                  B_BAND_MAX_PCT/100 x (TV_B + H_B) - TV_B,
                  H_B )
sell:  cap = min( cap,
                  TV_B - B_BAND_MIN_PCT/100 x (TV_B + H_B),
                  TV_B )

size = min(flow, cap) x state_mult x size_mult x version_scale x jitter_size
trade only if size >= MIN_TRADE_QUOTE
```

- **capital** is as section 10 defines it.
- **depth cap.** With SIZE_TO_DEPTH true, it is the size that the last depth probe says gives DEPTH_TARGET_PCT 70% of the impact limit (section 11.2).
- **state_mult** is the market-state row (src/engine/states.js): calm 1, trending_up 0.75, trending_down 0.5, thin 0.5, volatile 0.5. The manipulated and unknown states mean RISK (section 8.2). With CANDLE_BUY_FULL_SIZE false, the row also shrinks buys.
- **size_mult** is the AI's suggestion, 0 to 1.
- **version_scale** is ELYMM's strategy-version sizeScale, 0.1 to 1. It only shrinks.
- **jitter_size** is this minute's factor, between 1 - CANDLE_SIZE_JITTER_PCT/100 (0.75) and 1.
  - It comes, with the delay, from a keyed hash of the minute, using a secret drawn at start. Nobody can predict it from the chain.
  - It never grows a trade.
- **A dump** starts with Module B's first buy into a red run. It ends when a closed candle closes at or above the open of that run's first candle, or 24 h after it began (fixed).
- **B net buys** are Module B's buys minus its sells, in HYPE.

| Cap | Default | Applies to | Section |
|---|---|---|---|
| Module B per trade | B_MAX_TRADE_PCT 20% of C_B | Both sides | 8.7 |
| Global per trade | MAX_TRADE_QUOTE (Owner decision; pilot 1 HYPE); MAX_TRADE_PCT 5% of capital | Both sides | 10.1 |
| Quoted impact | MAX_IMPACT_BPS 100 bps; depth cap at DEPTH_TARGET_PCT 70% | Both sides | 10.1, 11.2 |
| One dump | B_MAX_RUN_BUY_PCT 30% of C_B | Buys | 8.7 |
| 24 h, Module B | B_MAX_NET_BUY_PCT_24H 50% of C_B, net | Buys | 8.7 |
| 24 h, all modules | MAX_NET_BUY_PCT_24H 20% of capital | Buys | 10.1 |
| Band and headroom | s_B 10% to 60%; H_B | Both sides | 8.6 |
| Smallest trade | MIN_TRADE_QUOTE 0.05 HYPE | Both sides | 10.1 |

**Example.** With the pilot ceiling B_CEILING_MAX_HYPE 5 HYPE (Owner decision), Module B trades at most 1 HYPE at a time. It buys at most 1.5 HYPE into one dump and 2.5 HYPE net in 24 h. In WARMUP, each of these is halved.

The global checks of section 10 still run on every intent. They include min_trade_gap, trades_per_hour, price_impact, window_move, volume_share, net_buy and opposite_side_gap. They refuse a trade; they never resize it.

### 8.8 Conduct guards

These guards keep Module B from trading against itself or into an empty pool. Each one is testable on replay. "Our" means the hot wallet, both modules.

| Guard | Rule | Section |
|---|---|---|
| Outside trade in between | Before trading the opposite side: OPPOSITE_SIDE_GAP_SEC 300 s and OUTSIDE_TRADES_BETWEEN 1 qualifying organic swap (Required) | 10.2 |
| Own move | Never buy a fall, or sell a rise, that registry wallets made | 8.4, 8.5 |
| above_last_sell | No buy above the VWAP of registry sells of the last 60 min | 8.4 |
| below_last_buy | No sale below the fee-inclusive VWAP of registry buys, except at the band maximum | 8.5 |
| No trade in a quiet pool | Every trade needs organic flow of at least B_MIN_FLOW_HYPE 0.5 HYPE; no timer-driven trades | 8.1, 8.4, 8.5 |
| Volume share | Our 60-min volume at most MAX_VOLUME_SHARE_PCT 20% of pool volume | 10.2 |
| One trade a minute | At most one hot-wallet trade per minute, at a jittered delay | 8.4, 8.5 |
| Counter-traders | Their flow never triggers or sizes a trade | 7.1 |
| Own lots only | Module B never sells Module A or owner lots | 5.6 |

- The outside-trade guard counts qualifying organic swaps made after our last opposite-side trade.
- The trigger usually supplies that outside trade: a sale needs organic net buying in its green candle. The 300 s gap is then the binding guard. After a buy, the earliest sale is 5 min later.
- In a pool where nobody else trades, the volume-share check fails every trade, because our share would be 100%.

> **Rule:** Replay test. No Module B buy follows a hot-wallet sale, and no sale follows a buy, without at least OUTSIDE_TRADES_BETWEEN qualifying organic swaps in between. A trigger run with no organic swap never yields a Module B trade, so a replay with only registry and counter-trader swaps has none.

### 8.9 Stop and resume rules

**Version 1.0's stopping rules** map as follows:

| Version 1.0 rule | Version 2.0 |
|---|---|
| 1. Pause when activity is healthy for the confirmation period | HIGH pauses buys only; sells into buying continue (8.3) |
| 2. Stop inventory adjustments when flow is balanced and exposure in range | Trades need one-sided organic flow; the band bounds exposure (8.6) |
| 3. Stop buying when selling is unusually high or liquidity unsafe | SELL-OFF stops Module B; a liquidity drop gives reduce-only RISK |
| 4. Stop new orders at the budget, loss, exposure or failure limit | Headroom and caps (8.6, 8.7); loss limits reduce-only; failure limit stops |
| 5. Emergency pause on stale data, contract warnings, balance changes or failed simulation | Data and pool-terms gates (7.5); reconciliation (5.8); failures (10.3) |

**Resume rules.**

1. A mode is held at least B_MODE_HOLD_MIN 5 min unless a higher-priority mode replaces it. RISK ends only after 5 min with no cause, and SELL-OFF only after 30 min with no new low (section 8.2).
2. Some causes need an owner action to clear: EMERGENCY, the drawdown limit, PAUSED and changed pool terms. Each clearing is logged. Loss baselines are never reset silently (section 10.4).
3. After EMERGENCY, RISK or SELL-OFF ends, a trade needs a trigger whose candles all closed after the mode ended. Missed candles are never traded late.
4. Resuming means waiting for real flow, not trading. The default may still be no trade.
5. Restart:
   - The mode, its start time, its causes, the SELL-OFF episode low and the current dump are stored and restored.
   - Module B starts in RISK (cause: restart). It stays there until the gates pass and the 30-minute window is covered again.
6. Every mode change and every wait reason is stored with its time, cause and metric values (section 13), and shown on the Module B page (section 12.2).

### 8.10 ELYMM today

Module B is a port of src/engine/candleSignal.js (the decision) and src/engine/candles.js (candles, counter-traders, VWAPs, jitter), on branch feat/candle-strategy at 14d0430.

| Item | ELYMM today | Version 2.0 |
|---|---|---|
| Trader | Transaction sender | Montra's rule; txFrom kept (7.1) |
| Organic flow | Everyone but the hot wallet and counter-traders | Everyone but registry wallets and counter-traders (7.1) |
| Candles | Tick mids and swap prices; open = previous close | Ingested swaps only; uncovered minute = gap (7.2) |
| Buy trigger | Red run of 1 to CANDLE_DROP_CANDLES 3; drop ≥ CANDLE_DROP_BPS 50 bps; net selling > 0 | Same, and net selling ≥ B_MIN_FLOW_HYPE 0.5 HYPE; each candle used once |
| Buy share | CANDLE_BUY_SHARE_PCT 50% | B_BUY_SHARE_PCT 25%, ceiling 50% |
| Sell trigger | Last CANDLE_UP_CANDLES 2 candles green; rise ≥ CANDLE_RISE_BPS 50 bps | CANDLE_UP_CANDLES 1; net buying ≥ 0.5 HYPE |
| Sell share | CANDLE_SELL_SHARE_PCT 25% | B_SELL_SHARE_PCT 25% |
| Heavy sells | CANDLE_HEAVY_TOKEN_PCT 100 (off); CANDLE_HEAVY_SELL_SHARE_PCT 25% | B_HEAVY_SELL_SHARE_PCT 50% at B_BAND_MAX_PCT 60% |
| Inventory | CANDLE_MAX_TOKEN_PCT 80% of the whole wallet | Band 10% to 60% of Module B's own value (8.6) |
| own_move | Hot wallet only | All registry wallets |
| Last-sell and last-buy waits | Mid against own VWAP over CANDLE_MEMORY_MIN 60 min | Registry VWAP; a sale is tested on its quote |
| Size | min(capital share, MAX_TRADE_QUOTE, depth cap, flow) × row × size_mult × sizeScale × jitter | Adds Module B, dump, 24 h and band caps (8.7) |
| Jitter | Keyed hash per minute; delay 0 to 20 s; shrink up to 25% | Unchanged |
| Modes | None; market-state rows only | Seven modes (8.2) |
| Quiet buys, unwind | Exist, off by default; run on a no_move wait; config does not refuse them | Excluded; config.js refuses true |
| Opposite-side gap | Candle floor and default 10 s; the check is stubbed to pass | 300 s, floor 120 s, plus an outside trade (10.2) |

- config.js must refuse to start while a replaced name is still set: CANDLE_BUY_SHARE_PCT, CANDLE_SELL_SHARE_PCT, CANDLE_HEAVY_SELL_SHARE_PCT, CANDLE_MAX_TOKEN_PCT or CANDLE_HEAVY_TOKEN_PCT. An old .env then cannot apply silently.
- These names stay as they are: CANDLE_DROP_BPS, CANDLE_RISE_BPS, CANDLE_DROP_CANDLES, CANDLE_MEMORY_MIN, CANDLE_COUNTER_REACT_SEC, CANDLE_COUNTER_MIN_HITS, CANDLE_COUNTER_LOOKBACK_MIN, CANDLE_DELAY_MAX_SEC, CANDLE_SIZE_JITTER_PCT, CANDLE_BUY_FULL_SIZE and CANDLE_BUY_ABOVE_SELL.
- CANDLE_UP_CANDLES keeps its name, with default 1. CANDLE_SELL_BELOW_BUY is fixed false.

## 9. Module A: Scored Dip Entry

Module A buys a large decline in the owner's token only after the decline has stopped. It buys in two small tranches and sells them back into outside buying. All values in this section are **Proposed** (starting values, calibrated by replay before go-live, see section 14) unless tagged otherwise. Setting names and defaults are the register's (section 15). Amounts are in HYPE, the pool's quote asset, stored in wei (section 5).

### 9.1 Role

- **Scope: approved tokens only.** Module A acts only on a token in the token registry that is verified, owner-approved and active (section 6). It never buys an unregistered token. One token now; every record, setting and episode is keyed by token, so more tokens need no redesign. Every Module A setting is per token except A_CONTEXT_POOLS (global).
- **Episode.** One decline, handled from its trigger to its last sale. At most A_MAX_OPEN_EPISODES (1 episode, **Required**, fixed in code) is open per token.
- **No trade is the default.** A decline only opens a candidate. A buy needs both scores to pass (9.3, 9.4), every check (9.6, section 10) and budget headroom (section 5).
- **Own lots.** Each Module A buy creates a lot tagged with module A and the episode id. Only Module A sells it, and Module A never sells Module B's lots (section 5).
- **Not Module B's dip-buy.** Module B buys a share of outside selling, candle by candle, inside its inventory band (section 8). Module A is the only module that buys a large decline.

| Term | Meaning | Default |
|---|---|---|
| T | The token's treasury value (section 5) | — |
| C_A | Module A ceiling: A_CEILING_PCT × T, at most A_CEILING_MAX_HYPE (section 5) | 25%; pilot 10 HYPE (both **Owner decision**) |
| P | Position ceiling per episode: A_POSITION_CEILING_PCT × C_A | 100% |
| N1, N2 | Tranche amounts: A_TRANCHE1_PCT × P and A_TRANCHE2_PCT × P | 25% each |
| Unspent | P − N1 − N2: never spent in the episode | 50% |

> **Rule:** P can never exceed C_A. A_POSITION_CEILING_PCT is at most 100%.

**Version 1.0's contradiction, fixed.** Version 1.0 capped Module A at $500 (§3.4), showed a staged entry for a $1,000 position (§7.2), and spent $500 as the first buy (§10.1). In Version 2.0 the position ceiling is a share of the module ceiling, the first tranche is 25% of that, and impact cuts it further (9.8). With C_A = 10 HYPE: P = 10 HYPE, two tranches of at most 2.5 HYPE each, and 5 HYPE never spent. In a thin pool each tranche comes out well under 1 HYPE (worked example in 9.8).

ELYMM today: no Module A code exists. The live dip-buy is the candle rule (src/engine/candleSignal.js). It buys red candle after red candle, so it can average down. It moves to Module B, inside Module B's bounds (section 8).

### 9.2 Trigger and episode lifecycle

#### Price series

- **1-min close.** The pool price after the minute's last swap, in HYPE per whole token (the stored swap's priceAfter). A minute with no swap carries the last close forward.
- **Backfill.** Before the agent's own history: Montra API 1-min candles, up to 2,000 per request. Empty minutes are omitted, so carry the close forward (Montra docs, 2026-12-03).
- **Measured in HYPE.** A HYPE/USD fall is not a token dip. A Montra-wide fall is not filtered out; it lowers the decline-cause score (H11 in 9.3).

#### Trigger

Checked on every closed 1-min candle while the token has no open episode.

```
H24  = highest 1-min close in the last A_HIGH_WINDOW_H (24 h); t_H = its minute
D    = 1 − C_now ÷ H24                         drawdown now
Dmax = 1 − (lowest close since t_H) ÷ H24      deepest fall since the high
```

A candidate opens when all of these hold:

1. D ≥ A_TRIGGER_MIN_PCT (30%).
2. Token age ≥ A_MIN_AGE_H (24 h, **Required**), counted from the launch time (sections 7.6 and 9.7).
3. The token is approved and active (section 6), and Module A is armed for it. Module A starts armed; a stop disarms it (9.9).
4. The re-entry rule below allows a new episode.
5. Our own sells since t_H are at most A_OWN_SELL_MAX_PCT (10%, new setting) of all sell volume since t_H. "Our own" means every registry wallet (section 7).
6. The data-quality gates pass (section 7.5).

The candidate is **severe** when Dmax > A_SEVERE_PCT (50%). At the trigger the episode freezes H = H24 and t_H; from then on D and Dmax use the frozen H. So the 24 h window rolling forward cannot shrink the dip.

> **Why:** rule 5 stops a circular trade. If Module B's sales, or an earlier episode's, made the fall, Module A would be buying back the treasury's own tokens. ELYMM's candle rule already refuses to buy back a fall its own sale made (src/engine/candleSignal.js).

> **Note:** Version 1.0 compared the price with the price 24 h earlier. A token that tripled and then fell 60% could show a positive 24 h change and never trigger. Version 2.0 measures from the 24 h high. Dmax also catches a token that fell 70% and bounced to −40%: it goes the severe route.

#### Episode states

Terms used in the table:
- **Open episode:** any episode that has not ended (REJECTED, EXPIRED or CLOSED).
- **L_ep, the post-trigger low:** the lowest 1-min close from the trigger to the first fill. It is frozen at the first fill and used by tranche 2 (9.8) and invalidation (9.9).
- **Episode low:** the lowest 1-min close from the trigger to the episode's end. The re-entry rule uses it.
- **Floor miss:** Health under A_HEALTH_WAIT_MIN (60 points) or Timeframe under A_TIMEFRAME_WAIT_MIN (65 points) (9.6). Before the first fill it rejects the episode, as the table shows, unless A_FLOOR_MISS_WAIT is true; the episode then waits instead (9.10).
- **Dust:** a remainder worth less than MIN_TRADE_QUOTE (0.05 HYPE) at the sell quote. The episode closes. The lot keeps its tag and is shown on the dashboard; the owner may sell it by command (section 10).
- **Clocks:** while a data gate fails or the token is paused, the state holds, but the 6 h and 120 min clocks keep running.
- **In flight:** a sent slice not yet filled, reverted or expired at its deadline. While one is in flight, the episode takes no new state; it is evaluated again once the slice is resolved (9.6). So no lot is ever left in an ended episode.

| State | Enters when | Leaves when | Allowed actions |
|---|---|---|---|
| CANDIDATE | The trigger passes | The same minute, after the first evaluation (9.6) | Score only |
| WAIT | Scores in the wait bands, or a block holds | Pass, veto, floor miss, severe, or 6 h | Score each minute; no buy |
| SEVERE | Dmax > 50% before the first fill | Approval: WAIT or ELIGIBLE. Decline, 120 min, veto, floor miss: REJECTED. 6 h: EXPIRED | Score; alert; no buy |
| ELIGIBLE | The evaluation passes (9.6) | First fill: OPEN. A fail: WAIT. Severe: SEVERE. Veto, floor miss: REJECTED. 6 h: EXPIRED | Send tranche 1 slices |
| OPEN | The first fill | First sale: EXITING. Stop: STOPPED. Invalidation: INVALIDATED | Rest of tranche 1; tranche 2 (9.8); exits |
| INVALIDATED | A close more than 15% under L_ep | First sale: EXITING. Stop: STOPPED | Exits only; no adds |
| EXITING | The episode's first Module A sale | Stop: STOPPED. Position under MIN_TRADE_QUOTE: CLOSED | Sells only |
| STOPPED | Liquidation value ≤ 60% of remaining cost | Position under MIN_TRADE_QUOTE: CLOSED | Sells only; Module A disarmed |
| REJECTED | Veto, floor miss, or no severe approval | Final | None |
| EXPIRED | A_CANDIDATE_MAX_H (6 h) after the trigger with no fill | Final | None |
| CLOSED | Position sold, or only dust left | Final | None |

#### Severe route

- Dmax above A_SEVERE_PCT (50%) at any minute before the first fill makes the episode severe. It stays severe.
- The dashboard flags it and the owner is alerted (section 12), even if a veto or a floor miss then rejects it. Nothing is bought automatically.
- The owner may approve one tranche within A_SEVERE_APPROVAL_MIN (120 min) of the flag. The approval is a logged owner command tied to the episode id (section 10).
- No answer within 120 min, or a decline, gives REJECTED.
- After approval the episode goes back to WAIT or ELIGIBLE. Tranche 1 still needs both scores to pass and every check (9.6), within the 6 h episode window. A severe episode never buys tranche 2.

> **Why:** a fall of more than half in a day is more often a failing token than a dip. A person looks before any money goes in, and the approval never overrides a failed check.

#### Re-entry

After an episode ends (REJECTED, EXPIRED or CLOSED), a new candidate needs either:
- a 1-min close at least A_REENTRY_NEW_LOW_PCT (10%) under the ended episode's low, or
- A_REENTRY_COOLDOWN_H (6 h) since the episode ended.

After a STOPPED episode, Module A stays disarmed for the token until the owner re-arms it (a logged owner command, section 10). The re-entry rule then still applies.

ELYMM today: windows are 5m/15m/1h/24h, and their prices come from snapshots that expire after 7 days (src/market/metrics.js, src/db/index.js). Stored swaps never expire and carry priceAfter (src/market/ingest.js). Module A's series come from swaps, with API candles as backfill (section 7).

### 9.3 Market Health Score

The Market Health Score (0 to 100 points) measures flow and liquidity only. Price structure belongs to the Timeframe Score (9.4).

> **Rule:** each measurement earns points once, in one score and one window. Caps and exits (9.8, 9.9) may read the same data, but they never add points.

- **Organic.** Metrics use organic flow: swaps by wallets outside the registry, with counter-traders also left out, unless a row says otherwise (section 7). Windows end at the evaluation minute.
- **Bands.** The bands are chosen for thin pools. Rows open at about $3.5k market cap (Montra docs, 2026-12-03). At about $2.8k, $100 of net buying lifted the price about 7% (measured 2026-11-27). Replay calibrates every band (section 14).
- **Versioned.** Bands are constants of a versioned scoring table, not .env settings. A change needs a new score version and a replay. Every decision record stores the version.

#### Liquidity health (30 points)

| Metric | Formula and window | Bands to points | Source; if missing |
|---|---|---|---|
| H1 Exit time | T_exit = W ÷ (A_EXIT_SLICE_FLOW_PCT × F), in h | ≤ 6 h: 20; ≤ 24 h: 12; ≤ 72 h: 5; more, or F = 0: 0 | Organic candles; 0 |
| H2 Removable depth | o = 1 − seedLiquidity ÷ activeLiquidity, now | ≤ 25%: 10; ≤ 50%: 5; more: 0 | LaunchLens.poolView; 0 |

- W = the cost of the episode's lots held, plus the planned sizes of the tranches still allowed (9.8), in HYPE.
- F = organic net buying summed over the green 1-min candles (section 7.2) of the last 24 h, ÷ 24, in HYPE per hour. A green candle whose organic net buying is not above 0 adds 0.
- o = the share of in-range liquidity that outside providers can pull. The seed is never taken out; outside liquidity can be removed at any time (Montra docs, 2026-12-03). No outside liquidity gives o = 0 and 10 points.
- Direction: lower is better for both.

> **Why:** Module A sells only into outside buying (9.9), so H1 asks how long the planned position takes to sell that way. An exit within 6 h means the position is small next to a day's outside buying; one that needs more than 3 days is not a liquid position. H2 rewards depth that cannot leave.

#### Trading volume (20 points)

| Metric | Formula and window | Bands to points | Source; if missing |
|---|---|---|---|
| H3 Volume vs baseline | v6 = V_org(6 h) ÷ (12 × max(B, BASELINE_FLOOR_HYPE)) | ≥ 1.0: 10; ≥ 0.5: 5; less: 0 | Swaps and baseline (section 7); 0 if not ready |
| H4 Outside traders | Distinct outside wallets that swapped in the last 6 h | ≥ 15: 10; 8 to 14: 5; fewer: 0 | Swaps; 0 |

- B = the median 30-min organic volume of the baseline (section 7.4). 12 is the number of 30-min periods in 6 h. BASELINE_FLOOR_HYPE is 1 HYPE per 30 min.
- A wallet is the swap's trader as section 7.1 attributes it, and only qualifying swaps count. Registry wallets and counter-traders do not count.
- Direction: higher is better for both.

> **Why:** a pool with nobody in it has nobody to sell to later. Half the usual volume is the least that scores. Fifteen wallets in 6 h is a small but real crowd for a pool this thin.

#### Selling pressure (20 points)

| Metric | Formula and window | Bands to points | Source; if missing |
|---|---|---|---|
| H5 Imbalance | I30 = (buy − sell) ÷ (buy + sell), organic HYPE, last 30 min | ≥ 0: 10; ≥ −0.3: 5; less, or NULL: 0 | Swaps; 0 |
| H6 Selling slowdown | r = S(1 h) ÷ max(S(6 h ex 1 h) ÷ 5, 2 × BASELINE_FLOOR_HYPE) | ≤ 0.5: 10; ≤ 1.0: 5; more: 0 | Swaps; 0 |

- I30 is NULL when the window has fewer than METRIC_MIN_SWAPS (3) qualifying organic swaps (section 7.3).
- S(1 h) = organic sell volume in the last hour, in HYPE. S(6 h ex 1 h) ÷ 5 = the hourly sell rate over the 5 hours before. The floor, 2 HYPE per hour, keeps a quiet pool's small numbers from reading as a surge.
- Direction: H5 higher is better; H6 lower is better.

> **Why:** outside buying that matches outside selling over 30 min, and selling at half its earlier rate, are the flow signs that a fall is ending.

#### Volatility (15 points)

| Metric | Formula and window | Bands to points | Source; if missing |
|---|---|---|---|
| H7 Volatility | σ = RMS of the 60 one-minute log returns, last 60 min | ≤ 1.5%: 15; ≤ 3%: 10; ≤ 5%: 5; more: 0 | 1-min closes (9.2); 0 if the hour is incomplete |

```
σ = sqrt( (1/60) × Σ ln(c_j ÷ c_(j−1))² )        j = 1 … 60
```

- Raw closes, carried forward, so a quiet minute is a zero return. Our own trades stay in; they can raise or lower σ a little.
- Direction: lower is better.

> **Why:** one-minute moves at the 90th percentile were 1.9%, about 4% and about 10% on three Montra pools (measured 2026-11-27). σ ≤ 1.5% is the calm end. Above 5%, a slice can fill far from its quote.

#### Decline cause (15 points)

| Metric | Formula and window | Bands to points | Source; if missing |
|---|---|---|---|
| H8 Seller spread | s_max = the largest seller's share of sell volume since t_H | ≤ 30%: 6; higher, but silent ≥ 60 min: 4; else 0 | Swaps; 0 |
| H9 Outside-LP exit | u = net outside liquidity removed since t_H ÷ outside liquidity at t_H | ≤ 10%, or none at t_H: 3; more: 0 | ModifyLiquidity events; 0 |
| H10 Fee or route change | Fee, lock, recipient or slot event in 24 h, not matched to an owner command | None: 3; any: 0, plus an alert | Hook and splitter events; 0 |
| H11 Montra-wide context | m = median change24hPct of the top A_CONTEXT_POOLS HYPE tokens by 24 h volume | ≥ −10%: 3; ≥ −25%: 1; less: 0 | Montra API; 0 |

- **H8** counts every non-registry seller, counter-traders included: a bot that dumps is still a seller. "Silent" means that wallet has not sold for 60 min.
- **H9** is in liquidity units, from the PoolManager's ModifyLiquidity events on positions other than the seed. Net means removals less adds, never below 0, so a ladder bot moving its bands is not an exit. The API's hourly liquidity route lists the positions outside the seed and serves as backfill (Montra docs, 2026-12-03); its field shape is unverified, so check it with one call.
- **H10** events: TotalFeeUpdated, FeeLocked and RecipientUpdated (hook), and Rotated (splitter). "Matched" means the audit log holds the owner's command for that change in the 60 min before it. ProtocolFeeUpdated is shown and scores nothing.
- **H11** is one /api/tokens request every 15 min: sort=volume, the HYPE quote filter, limit = A_CONTEXT_POOLS (50 pools, global). Leave out tokens in our own token registry (section 6) and null values. change24hPct is measured in the quote, so in HYPE (Montra docs, 2026-12-03). Fewer than 20 values, or data older than 60 min, scores 0.
- **Direction.** A spread-out or finished seller, no outside-LP exit, no unexplained fee or route change, and a calm Montra all score higher. A Montra-wide fall scores lower: outside buyers are scarce everywhere then, so a recovery is less likely and the exit is slower.

> **Why:** decline cause rewards a fall that is absorbable and finished. Many sellers, or one seller who has stopped, can be absorbed. Outside providers leaving, or an unexplained change to the fee or its recipient, suggests someone knows more. Small weights keep any one data feed from deciding the score.

> **Note:** two API points are unverified. (1) That sort=volume orders by 24 h volume: check that volume24h never rises down the list. (2) How native HYPE is written in the quote filter: cards show it as the zero address, and the filter takes lowercase addresses (Montra docs, 2026-12-03). Check that every card returned has quote.native set to true.

#### Missing data

- A metric whose input is missing, stale or below its minimum sample scores 0. The score fails closed.
- Zero activity is a measurement, not missing data, where a row says so: F = 0 scores 0 in H1, and no outside liquidity scores full points in H2 and H9.
- When the freshness or ingest gate fails (section 7.5), Module A computes no score that minute. The state holds, nothing is sent, and the clocks keep running. After STALE_RISK_SEC (300 s, **Required**) of stale data the mode becomes RISK, with an alert (section 7.5).
- An incomplete window does not stop scoring: the metrics that read it score 0. The completeness gate still blocks every slice while a window its rule reads is incomplete (section 7.5).
- Each decision record stores, per metric, the value, the points, the input times and a reason code for any 0: band, missing or sample (section 13).

ELYMM today: imbalance is 0 at zero volume, and window totals include our own swaps (src/market/metrics.js). Module A needs NULL and organic-only values (section 7). ELYMM's volatility is a sample standard deviation; H7 uses RMS.

#### Where Version 1.0's items went

| Version 1.0 item (§5) | Version 2.0 |
|---|---|
| Depth; buy and sell impact | Sizing caps (9.8); not scored |
| Liquidity withdrawals (listed twice) | H2 (now) and H9 (since the high) |
| Exit capacity | H1 |
| Supported sell route | Veto: the planned exit must quote (9.6) |
| Independent participation; few trades dominate | H4 |
| Imbalance, sell frequency, easing | H5, H6 |
| Large-seller activity | H8 |
| Size and speed of moves | H7 |
| Market-wide correction | H11 |
| Exploit or contract concern | H10; token verification (section 6) |

### 9.4 Timeframe Score

The Timeframe Score (0 to 100 points) tests price structure only, on six disjoint segments. Each segment scores only its own minutes, so no segment re-scores another segment's move. Version 1.0's per-window imbalance, volume, volatility and impact moved to the Health Score or to the caps.

#### Series

Tests use p_out: the close with our own buys' lifts taken out, from the episode high on.

```
p_out(τ) = p(τ) × exp( − Σ ln(p_after_s ÷ p_before_s) )
           summed over our own buy swaps s with t_H < time(s) ≤ τ
p_out(τ) = p(τ)   for τ before t_H
```

- p_before_s is the price after the swap before ours; p_after_s is the price after ours (stored swaps).
- "Our own" is every registry wallet, Module B included.
- Our sells are not added back. They stay in the series, which can only make a test harder.
- S1 and S2 use 1-hour closes of p_out. S3 to S6 use 1-min closes.
- E(τ) = the lowest 1-min p_out close from t_H up to minute τ: the low since the high, before τ (not the episode low of 9.2).

> **Why:** Module B's buys during a fall, and Module A's own tranche 1, lift the price. Without p_out, the treasury's own buying would show up as a "higher low" and justify more buying.

#### Segments and tests

t = the evaluation minute; s_k = segment k's start; L_k = its lowest close. RTC and k come from 9.5.

| Segment | Weight | Test | Bands to points |
|---|---|---|---|
| S1: t−7 d to t−24 h | 10 | Prior trend: r1 = close at t−24 h ÷ close at t−7 d − 1 | ≥ −20%: 10; ≥ −40%: 5; less: 0 |
| S2: t−24 h to t−6 h | 20 | Week support: L2 against L1, the lowest close in S1 | L2 ≥ L1: 20; L2 ≥ 0.9 × L1: 10; less: 0 |
| S3: t−6 h to t−1 h | 20 | New low: L3 against E(s3) | None: 20; new low, last close ≥ L3 × (1 + k × RTC): 10; else 0 |
| S4: t−1 h to t−15 min | 25 | Higher low: L4 against E(s4) | ≥ E × (1 + k × RTC): 25; ≥ E: 15; less: 0 |
| S5: t−15 min to t−5 min | 15 | No new low: L5 ≥ E(s5). Must pass | Held: 15; else 0 |
| S6: t−5 min to t | 10 | No new low: L6 ≥ E(s6). Must pass | Held: 10; else 0 |

Rules for S3 to S6:
- A segment that contains t_H counts as making a new low: its fall is the dump itself.
- A segment that ends at or before t_H holds no data after the high. It scores its full points; only the segments after the high can show stabilization.
- Must pass: if S5 or S6 fails, there is no buy that minute, whatever the total (9.6). This answers Version 1.0's 5-minute question, "is immediate execution timing unusually risky?"

For a token under 7 days old, L1 is the lowest close from launch to t−24 h, or the opening price if there is none. The price can never go below the opening (Montra docs, 2026-12-03).

> **Why:** a fall is never rewarded for being a fall. S1 marks down a token already in a long slide (Version 1.0's "prolonged decline"). S2 asks whether the dip broke the week's range. S3 to S6 ask whether lows have stopped falling, in finer detail closer to now. Version 1.0's weights (10/20/20/25/15/10) are kept.

#### Scenarios (test vectors)

Each row assumes S1 = 10 points, S2 = 20 points, RTC = 7%, Health passing, and a token 7 days or older.

| Where the high is, and what followed | S3, S4, S5, S6 (points) | Total (points) | Result |
|---|---|---|---|
| Under 5 min ago; falling | 20, 25, 15, 0 | 90 | WAIT: S6 fails |
| 5 to 15 min ago; held since | 20, 25, 0, 10 | 85 | WAIT: S5 fails |
| 15 to 60 min ago; held since | 20, 0, 15, 10 | 75 | WAIT |
| 15 to 60 min ago; new lows since | 20, 0, 0, 0 | 50 | REJECT |
| 1 to 6 h ago; low at S3's end; 1 h low 7% over it | 0, 25, 15, 10 | 80 | PASS |
| 1 to 6 h ago; low at S3's end; lows only held | 0, 15, 15, 10 | 70 | WAIT |
| 6 to 24 h ago; all lows held, none 7% higher | 20, 15, 15, 10 | 90 | PASS |
| New lows in every segment, S3 to S6; no bounce | 0, 0, 0, 0 | 30 | REJECT |

#### Version 1.0's example, re-scored

Version 1.0 (§6.4) scored a token at 82 from overlapping returns. Cut into disjoint segments, the same prices give:

| Segment | Return in segment | Version 1.0 | Version 2.0 test | Points |
|---|---|---|---|---|
| S1 | −15.4% | 8 | r1 ≥ −20% | 10 |
| S2 | −29.3% | 18 | L2 about 29% under L1 | 0 |
| S3 | −9.1% | 16 | New low, no bounce | 0 |
| S4 | +0.4% | 22 | Held; no 7% higher low | 15 |
| S5 | +0.5% | 11 | Held | 15 |
| S6 | +0.3% | 7 | Held | 10 |
| Total | — | 82 | — | 50: REJECT |

This assumes each segment's low is at its start or end, the 24 h high at t−24 h (a 35% drawdown), and the 3% tier. Moves of +0.3% to +0.5% are at most a fourteenth of the round-trip cost, so they earn nothing as recovery. They count only as lows that held.

### 9.5 Cost floor

A price signal counts only if its move is at least A_COST_FLOOR_K times what a round trip costs.

```
f      = LaunchLens.feeBreakdown(hook, poolId).total ÷ 1,000,000      latest block
Q_plan = the next tranche's size from 9.8, at least MIN_TRADE_QUOTE
i_buy  = quoted shortfall of Q_plan as one buy, beyond the fee, against mid
RTC    = 2 × f + i_buy                          round-trip cost
floor  = A_COST_FLOOR_K × RTC                   A_COST_FLOOR_K = 1.0
```

- **f** is read at the latest block, not from slot0 alone (Montra docs, 2026-12-03). A fee can only fall, so a stored value errs high. 2 × f slightly overstates the compounded fees (5.91% on the 3% tier), which errs safe.
- **i_buy** uses ELYMM's shortfall definition (src/market/price.js). The price itself moves about twice as far.
- **Gross cost.** No credit for the fee share the treasury earns back (section 5). Counting it would let Module A act on smaller moves.
- **Anti-snipe.** Never in force for Module A: it ends at most 30 min after launch (Montra docs, 2026-12-03), and Module A starts at 24 h.
- **Where it applies.** The S3 bounce and the S4 higher low (9.4). The other tests reward no move; they only check that a low held.
- **Record.** The decision record stores f, the block, Q_plan, i_buy, RTC, k and the floor.

| Pool fee tier | 2 × f | RTC with i_buy at 100 bps | Effect |
|---|---|---|---|
| 1% | 2% | 3% | A 3% higher low counts |
| 2% | 4% | 5% | A 5% higher low counts |
| 3% (recommended, section 3) | 6% | 7% | A 7% higher low counts |
| 5% | 10% | 11% | Few recoveries qualify |
| 10% | 20% | 21% | Module A rarely qualifies; intended |

> **Why:** Version 1.0 scored moves of +0.3% to +1.2% as stabilization. On the 3% tier a round trip costs about 7%, and one-minute noise on Montra pools is 2% to 10% (9.3). A move smaller than its cost is noise.

### 9.6 Eligibility rule

Module A evaluates the open episode on every closed 1-min candle until the episode's first sale. Exits are checked separately (9.9).

```
evaluate(e):                                       # e = the token's open episode
  if a slice of e is in flight:                    # resolve it first (9.2)
      record IN_FLIGHT; return
  if e has no fill:                                # clocks run even without data
      if now ≥ e.t0 + A_CANDIDATE_MAX_H:           e.state = EXPIRED;  return
      if e.severe and not e.approved and
         (e.declined or now ≥ e.severe_at + A_SEVERE_APPROVAL_MIN):
                                                   e.state = REJECTED; return
  if not data_gates_pass():                        # freshness and ingest, 7.5
      record NO_SCORE; return                      # state holds
  hs   = health_score()                            # 9.3
  ts   = timeframe_score()                         # 9.4; × 100/90 if young (9.7)
  mark = A_YOUNG_PASS if young else A_SCORE_PASS   # 85 or 80

  if e has no fill:
      if Dmax > A_SEVERE_PCT and not e.severe:     # sticky from here on
          e.severe = true; e.severe_at = now; flag and alert the owner
      floor_miss = hs < A_HEALTH_WAIT_MIN or ts < A_TIMEFRAME_WAIT_MIN
      if veto(e) or (floor_miss and not A_FLOOR_MISS_WAIT):    # 9.10
                                                   e.state = REJECTED; return
      if e.severe and not e.approved:              e.state = SEVERE;   return

  passed = hs ≥ mark and ts ≥ mark and S5 held and S6 held
  if e has no fill:
      e.state = ELIGIBLE if passed and not blocked(e) else WAIT
  if passed and not blocked(e) and tranche_open(e):   # tranche rules, 9.8
      send one slice                                  # sections 10 and 11 check it again
```

**veto(e)**, before the first fill. Any one of these ends the episode as REJECTED:
- The sell route fails: a latest-block quote to sell the tokens of the planned position reverts or returns nothing.
- Token verification fails, or the owner withdraws approval (section 6).
- The market state is manipulated, as section 11.2 defines it.

After the first fill, the same conditions block every add and raise an alert instead; the exits keep running.

**blocked(e)**: no buy this minute; the state holds.
- The mode is not NORMAL or HIGH (9.10), or the token state is not RUNNING (section 10).
- A global or per-trade check fails (section 10): loss limits, net buy, volume share, opposite side, trade gap, window move, balance, portfolio caps.
- Not a dip any more: the mid is above (1 − A_TRIGGER_MIN_PCT) × H.
- Our own sells since t_H are above A_OWN_SELL_MAX_PCT.
- Severe and not approved, or a severe episode asking for tranche 2.
- S5 or S6 failed (must pass).
- The tranche rules are not met, or the slice is under MIN_TRADE_QUOTE (9.8).
- The anti-snipe fee is above the pool fee. That cannot happen at 24 h; the guard stays anyway.
- A veto condition holds after the first fill.

Passing both marks with no block is Version 1.0's BUY_ELIGIBLE. Its other conditions remain as the gates, vetoes and blocks above, and as the per-order checks of sections 10 and 11. Version 1.0's contract checks (trading restrictions, taxes, admin changes) cannot occur on a Montra token: it has no owner, no tax, no pause and no blacklist (Montra docs, 2026-12-03). Token verification (section 6) and H10 cover what can change. Every evaluation writes one decision record: both scores with per-metric detail, the state change, the vetoes and blocks hit, the sizing terms and the cost record (section 13).

> **Rule:** AI is advisory. It may shrink a slice (a size multiplier from 0 to 1) or pause Module A's buys for at most 120 min. It never changes a score, a pass mark, a state or a check. The scores are fixed code; the risk checks (section 10) authorize each order.

ELYMM today: src/intel/merge.js already holds AI to a size multiplier of 0 to 1 and pauses of at most 120 min. Module A ignores its threshold multiplier.

| Version 1.0 §7.5: stop adding when | Version 2.0 |
|---|---|
| Price keeps falling; the thesis fails | 97% add rule, above L_ep, INVALIDATED (9.8, 9.9) |
| Liquidity under the exit minimum | q_exit cap; liquidity exit (9.8, 9.9) |
| Sell simulation fails, or impact over the limit | Sell-route veto; MAX_IMPACT_BPS (9.6, 9.8) |
| An exposure, loss or daily limit is reached | Headroom (section 5); limits (section 10) |
| Data stale, incomplete or inconsistent | Data gates (section 7.5) |
| A contract, integrity or operations warning | Manipulated state; H10 alert; verification |

### 9.7 Young tokens

| Token age (section 7.6) | Module A | Pass mark, both scores |
|---|---|---|
| Under A_MIN_AGE_H (24 h, **Required**) | Off: no trigger | — |
| 24 h to under A_FULL_AGE_DAYS (7 days, **Required**, fixed in code) | On; Timeframe re-normalized | A_YOUNG_PASS: 85 points |
| 7 days or more | Full | A_SCORE_PASS: 80 points |

```
TF_young = (S2 + S3 + S4 + S5 + S6) × 100 ÷ 90
```

- Compare unrounded values; show one decimal.
- The wait floors stay at A_HEALTH_WAIT_MIN (60 points) and A_TIMEFRAME_WAIT_MIN (65 points).
- From 7 days on, a missing S1 scores 0. There is no re-normalization then.
- The Health Score needs none: its longest window is 24 h. A baseline that is not ready scores H3 at 0 (section 7.4).
- Example: a 3-day-old token whose high was 1 to 6 h ago, whose low ended S3, and with a 7% higher low in S4 (9.4), has S2 to S6 = 70 points, so 77.8 points: WAIT. If its lows have held for 6 to 24 h: 80 points, so 88.9 points. It passes if Health is also at least 85 points.

> **Why:** a young token has no week of history, so it gets no credit for one, and it must clear a higher mark instead. In the first 24 h, launch trading dominates, and for about the first 18 h the baseline is not ready (sections 7.4 and 7.6).

### 9.8 Staged entry and sizing

```
P     = A_POSITION_CEILING_PCT × C_A       fixed when tranche 1 starts
N_k   = A_TRANCHEk_PCT × P                 k = 1, 2
R_A   = Module A headroom: C_A less committed and reserved (section 5)

Q_k   = min( R_A,
             N_k,
             q_impact,   # one buy of this size quotes impact ≤ MAX_IMPACT_BPS
             q_exit,     # selling all episode tokens, these too, quotes ≤ A_MAX_EXIT_IMPACT_PCT
             A_MAX_VOLUME_PCT × V_org(6 h) )

slice = min( Q_k not yet sent, MAX_TRADE_QUOTE, MAX_TRADE_PCT × capital, depth cap )
```

- **Fixed per tranche.** Q_k is set when the tranche starts; its slices draw it down. q_impact and q_exit come from latest-block quotes, found by bisection on quoteExactIn. q_exit quotes selling the episode's tokens plus those q would buy, on the pool as it is now. After the buy the pool holds fewer tokens, so this reads the exit impact a little low. Each slice therefore checks the exit quote again, with the earlier slices filled, and is cut to fit before it is sent.
- **Whole-tranche impact.** q_impact limits the whole tranche, not each slice: a tranche moves the price no more than one 100 bps buy would, about +2%.
- **Slices.** Each slice is one intent with its own reservation (section 5). It needs that minute's evaluation to pass (9.6), then the per-order checks, a simulation, minOut and a deadline (sections 10 and 11). Slices are at least MIN_TRADE_GAP_SEC (60 s) apart and jittered as Module B's are: a random delay up to CANDLE_DELAY_MAX_SEC (20 s), and a size cut by up to CANDLE_SIZE_JITTER_PCT (25%), never raised. No slice under MIN_TRADE_QUOTE (0.05 HYPE) is sent.
- **Tranche window.** A tranche's slices all go out within A_TRANCHE_WINDOW_MIN (60 min, new setting) of its first slice. The rest lapses and is never caught up.
- **Terms.** capital = the hot wallet's value (section 10). Depth cap = the size that quotes DEPTH_TARGET_PCT (70%) of the impact limit, when SIZE_TO_DEPTH is on (its Version 2.0 default; section 11.2).

Tranche 1 (N1 = A_TRANCHE1_PCT × P) starts when the episode is ELIGIBLE.

Tranche 2 (N2 = A_TRANCHE2_PCT × P) needs all of:
- a fresh pass of both scores, from an evaluation after tranche 1's last fill;
- at least A_TRANCHE2_MIN_GAP_MIN (30 min) since tranche 1's last fill;
- the next slice's executable buy price at least A_ADD_MIN_PRICE_PCT (97%, **Required**) of the average entry;
- the mid above L_ep, the post-trigger low;
- still a dip (9.6), and the episode not severe;
- the episode still OPEN: no sale yet, not INVALIDATED or STOPPED, and under A_TIME_REVIEW_DAYS (7 days) since the first fill.

The rest of P (50% by default, never less) is never spent in the episode.

- **Average entry** e_avg = HYPE spent on the episode's buys, fees included, ÷ tokens received.
- **Executable buy price** = the slice's HYPE ÷ the tokens a latest-block quote gives for it.

> **Rule:** no averaging down. There is no third tranche, no add under 97% of the average entry, and no add after invalidation, a stop or any sale.

> **Note:** the net-buy cap. MAX_NET_BUY_PCT_24H (20% of capital) counts both modules' net buying. If the hot wallet holds about 40% of T (section 5), the cap is about 8% of T, while two full tranches would be 12.5% of T. So a full-size tranche 2 often waits for the 24 h window. The owner can raise the cap to its 40% ceiling (section 10). In thin pools q_impact binds far below both.

ELYMM today: src/engine/depthSize.js probes at 0.25×, 1× and 4× its probe amount and never sizes above 4×. Module A's probe amount must be at least N_k ÷ 4.

#### Worked example

Thin-pool arithmetic for a pool whose only liquidity is the seed (section 2):

```
x_v   = MC0 × √m           the HYPE depth the seed acts as, at price multiple m
r     = q × (1 − f) ÷ x_v
move  = (1 + r)² − 1       price change from a buy of q HYPE
short = r ÷ (1 + r)        shortfall against mid, beyond the fee
```

MC0 is the opening market cap, about 42.27 HYPE on a HYPE-quoted row (Montra API, measured 2026-11-27). m = price ÷ opening price. The seed alone takes (√m − 1) × MC0 of quote to reach m (Montra docs, 2026-12-03).

| Step | Value | Working |
|---|---|---|
| Treasury T | 40 HYPE | Example |
| C_A | 10 HYPE | min(25% × 40, A_CEILING_MAX_HYPE of 10) |
| P; N1 and N2 | 10 HYPE; 2.5 HYPE each | 100% of C_A; 25% of P |
| Pool | 100 HYPE market cap, 3% tier, seed only | m = 2.37; x_v = 65.0 HYPE |
| q_impact | 0.68 HYPE | Shortfall 1.0%; price +2.0% |
| Volume term | 2.0 HYPE | 25% of 8 HYPE organic volume in 6 h |
| q_exit | about 14 HYPE | Selling all bought tokens: 15% shortfall on the pre-buy quote, about 18% after the buy |
| Q1 | 0.68 HYPE | q_impact binds |
| Slices | 0.47 + 0.21 HYPE | The depth cap at 70 bps binds; 60 s apart |
| RTC | 7.0% | 2 × 3% + 1.0% |
| Tranche 2 | about 0.68 HYPE | Same terms, at least 30 min later |
| Both tranches | about 1.35 HYPE | 13.5% of P; 3.4% of T |

What it shows:
- Version 1.0's $500 (about 7.6 HYPE at $66.07 per HYPE, 2026-11-27), as one buy, would lift this pool's price about 24%; $1,000 about 50%.
- Selling both tranches at once would net about 95% of their mid value: the 3% fee and about 2% impact.
- If tranche 1 fills 7% above L_ep, invalidation comes about 21% under the entry mid, and the stop about 35% under it.
- The 1.5× ladder step needs the mid at about 1.55× the average entry, because the sale pays the fee and some impact.
- The volume-share check (MAX_VOLUME_SHARE_PCT, 20% of 60-min pool volume, section 10.2) applies to each slice. The 0.47 HYPE slice needs about 1.9 HYPE of organic volume in the last 60 min, and both slices about 2.7 HYPE. At an even 8 HYPE per 6 h (about 1.3 HYPE an hour) the slices wait for more outside volume. After the first slice, an unsent rest lapses at A_TRANCHE_WINDOW_MIN (60 min).

### 9.9 Exits

Exits are automatic. Every Module A sale is reduce-only: it sells only into outside buying.

**Execution rule.** Every Module A sale meets all of these:
1. It follows a closed green 1-min candle (section 7.2) whose organic net buying is above 0.
2. Its value at the sell quote is at most A_EXIT_SLICE_FLOW_PCT (50%) of that candle's organic net buying, and its quoted impact is at most MAX_IMPACT_BPS (100 bps).
3. Never into a quiet pool: at least METRIC_MIN_SWAPS (3) qualifying organic swaps (section 7.1) in the last 30 min.
4. One trade per candle for the wallet. The wallet-wide guards of section 10 apply, including OPPOSITE_SIDE_GAP_SEC (300 s) and at least OUTSIDE_TRADES_BETWEEN (1 organic swap, **Required**) since our last buy.
5. Only this episode's lots, oldest first (section 5).
6. At least MIN_TRADE_QUOTE (0.05 HYPE); otherwise it waits for a larger candle.
7. Jitter as in 9.8; minOut from a latest-block quote less SLIPPAGE_BPS (50 bps); deadline DEADLINE_SEC (60 s) (section 11).

Terms:
- **x**, the executable sell price: HYPE out per token, from a latest-block quote of the next slice.
- **e_avg**, the average entry (9.8).
- **Q0**: the episode's peak token quantity, after its last buy.
- **HW**: the highest raw 1-min close since the first fill.
- **LV**, the liquidation value: a latest-block quote to sell all of the episode's tokens at once.
- **Remaining cost**: the cost of the episode's lots still held (section 5).

| Exit | Trigger | Action | Execution |
|---|---|---|---|
| Ladder | x ≥ 1.5, 2.0 and 3.0 × e_avg (A_LADDER_LEVELS) | Sell A_LADDER_SHARE_PCT (25%) of Q0 per level reached | Execution rule; waits while x is under the level |
| 2× alert | x first reaches 2.0 × e_avg | Owner alert | No extra sale |
| Trail | Armed at x ≥ A_TRAIL_ARM_X (2.0×) × e_avg; then mid ≥ A_TRAIL_PCT (30%) under HW | Sell all that remains | Execution rule |
| Stop | LV ≤ A_STOP_VALUE_PCT (60%) of remaining cost | STOPPED: sell all; alert; Module A disarmed | Execution rule |
| Invalidation | A 1-min close more than A_INVALIDATION_PCT (15%) under L_ep | INVALIDATED: no adds; alert | No sale by itself |
| Liquidity exit | The LV quote's impact is above A_LIQ_EXIT_IMPACT_PCT (25%) | No adds; sell until it is ≤ A_MAX_EXIT_IMPACT_PCT (15%) | Execution rule |
| Time review | A_TIME_REVIEW_DAYS (7 days) after the first fill, with no ladder step and no stop | Owner review flag, raised again every 7 days | No sale |
| Owner exit | Owner command (section 10) | Sell all that remains | Execution rule |

- **Ladder.** The target is 25% of Q0 for each level that x is at or above now. A jump from 1.4× to 2.1× sets a 50% target. Version 1.0's "2× review" becomes this automatic step plus an alert.
- **Real multiples.** x and e_avg both include fees and impact, so 1.5× means 1.5 times the HYPE spent per token. A 2× chart price is not a 2× return; this ladder pays only on the real one.
- **Trail.** It sells everything still held: the last 25% after the 3× step, or 50% if 3× was never reached.
- **Several at once.** The largest target wins: sell all, then sell down to 15% impact, then the ladder. The state shows STOPPED over EXITING.
- **Where exits run.** In the modes and states of 9.10.

**Position record.** Each episode tracks (data model in section 13):
- identity: token, episode id, state history, H, t_H, trigger time, L_ep, episode low, and flags (severe, approved, invalidated, trail armed, review);
- lots: HYPE spent, tokens, transaction and block;
- value: e_avg, Q0, tokens held, remaining cost, x, LV and its impact, HW, ladder progress;
- results: realized P&L net of fees, gas and slippage, and every decision record.

This covers Version 1.0's monitoring list (§7.3). Concentration across tokens is a portfolio cap (section 6).

ELYMM today: candle building already leaves out our swaps and counter-traders (src/engine/candles.js). Module A's green-candle test reuses it.

### 9.10 Interaction with Module B and the modes

**Hand-over.** In SELL-OFF, Module B stops buying into the fall (section 8). The fall becomes Module A's case, but Module A buys only a fall that has stopped. If the trigger of 9.2 holds, Module A opens a candidate and scores it each minute, and it never buys before SELL-OFF ends. A fall still in progress makes new lows in S3 to S6, so the Timeframe Score is far under its 65-point floor and the candidate is usually REJECTED at its first evaluation. Module A then buys through a later candidate: after a close 10% under the episode low, or 6 h after the rejection (9.2). Section 16.4 shows this case.

> **Note:** Owner decision: A_FLOOR_MISS_WAIT, default false. If true, a floor miss before the first fill does not end the episode. The candidate stays in WAIT and is scored each minute until it passes or its 6 h window ends (A_CANDIDATE_MAX_H). Module A can then buy a recovery as soon as both scores pass, instead of waiting for a new candidate. The cost: if the scores pass only after the window ends, the candidate expires and the next one needs 6 more hours (9.2). Every pass mark, the S5 and S6 tests, the vetoes and the checks of section 10 apply either way. Replay runs both values on recorded sell-offs (section 14.2). Keep false for the pilot unless replay shows earlier entries without larger losses.

| Mode or token state | Module A entries | Module A exits |
|---|---|---|
| NORMAL, HIGH | Allowed | Allowed |
| SELL-OFF | Trigger and scores run; no buy until it ends | Allowed |
| LOW | No | Allowed; the quiet-pool rule stops most |
| WARMUP | No | Allowed |
| RISK, reduce-only cause: REDUCE_ONLY or an outside-LP drop (section 8.2) | No | Allowed |
| RISK, any other cause (section 8.2) | No | No; after an AI pause alone, allowed |
| PAUSED, EMERGENCY | No | No |

> **Why:** SELL-OFF means outside selling is still heavy, and Module A buys only falls that have stopped. A RISK caused by data quality or manipulation stops exits too: quotes and candles cannot be trusted then.

- **Separate lots.** Module B never sells Module A's lots, and Module A never sells Module B's (section 5).
- **Separate budgets.** Module B's inventory band counts only Module B's lots, so Module A's position never pushes Module B into selling. Module B's own caps do not apply to Module A.
- **Shared wallet guards.** Both modules' trades count toward MIN_TRADE_GAP_SEC, MAX_TRADES_PER_HOUR, OPPOSITE_SIDE_GAP_SEC with its outside trade, MAX_NET_BUY_PCT_24H, MAX_WINDOW_MOVE_BPS and MAX_VOLUME_SHARE_PCT (section 10).
- **Same minute.** The wallet makes at most one trade a minute. Module A's stop, trail, liquidity exit and owner exit go first. Otherwise Module B goes first, because its trade answers the candle that just closed. Module A's entries and ladder sales take the next free minute.
- **Shared buying.** Both modules sell into the same green candles and take turns, so Module A's real exit time can be longer than H1 assumes. Replay measures it (section 14).
- **Organic metrics.** Module A's trades are registry trades. They are left out of every organic metric and of Module B's candles, and Module B treats them as our own: it does not buy back a fall that a Module A sale made.

> **Rule:** no module buys after the wallet's own sell, or sells after its own buy, without an outside trade between (section 10). This holds across modules: Module B selling and then Module A buying is the same wallet trading with itself.

ELYMM today: opposite_side_gap, volume_share and net_buy always pass since commit 8650f00 (src/risk/checks.js). Section 10 restores them. Module A must not go live without them.

## 10. Risk Limits and Controls

This section gives every risk limit a value. It also sets the order of the pre-trade checks, the four token states, who may change what, and the response to each failure. Every limit is per token unless it says global or portfolio. Amounts are in HYPE, the pool's quote asset (see section 5.1).

Terms used in sections 10 to 12:

- **Capital.** The hot wallet's value in HYPE at the latest block: its HYPE plus the quoteExactIn sale value of all its tokens (see section 5.7). MAX_TRADE_PCT, MAX_NET_BUY_PCT_24H, MAX_DAILY_LOSS_PCT and MAX_DRAWDOWN_PCT are shares of it. ELYMM already values capital this way (src/agent/marketStep.js).
- **Loss.** Day-start capital (at 00:00 UTC) or peak capital, minus capital now. Every booked transfer moves both baselines by its amount: collect, sweep, top-up, holder reward, owner deposit or withdrawal. So only trades, fees and gas make a loss. ELYMM already does this for the funding sends it books (src/funding/claim.js), but not for owner top-ups or holder-reward pushes, which it does not book.
- **Round-trip cost.** 2 × pool fee + quoted impact of the trade (see section 9.5). On the 3% tier that is 6% plus impact.
- **Organic swap.** A swap by a wallet outside the wallet registry that is not a detected counter-trader (see section 7.1).
- **Failure.** A mined revert, a send refusal, a maybe-sent send, a confirmed drop, or a simulation revert (section 11.3, step 4). One send counts once, however many of these it meets. A rate-limit answer (HTTP 429) is not a failure: the send waits its retry-after time and is tried again.

> **Note:** When the percentage ceilings bind, the hot wallet holds about 40% of treasury value T: the Module A and Module B ceilings (see section 5.2). So MAX_NET_BUY_PCT_24H 20% is about 8% of T, and MAX_TRADE_PCT 5% is about 2% of T. Module A's two tranches are 12.5% of T, and Module B's own 24 h cap is 7.5% of T. With the defaults, Module A's tranche 2 usually waits until the 24 h window frees room, and each tranche goes out in at least 4 trades. The owner's lever is MAX_NET_BUY_PCT_24H, up to its 40% ceiling (about 16% of T).

### 10.1 Risk-limit table

The first design's global risk controls return here, with values: per-order size, module budget, daily spend, daily loss, per-token exposure, concurrent positions, pending-transaction lock, data staleness, emergency stop and owner approval. Daily spend is net buying over 24 h (MAX_NET_BUY_PCT_24H, plus each module's own cap).

How to read the tables:

- **Hard ceiling** is the bound the operator API cannot pass. It lives in .env (server access only).
- Where no HARD_ setting exists, the .env value itself is the bound. The API may make the limit stricter, never looser.
- **(API)** marks the 11 runtime limits ELYMM already serves through PUT /api/operator/limits, and the two budget percentages, set through a new operator route. Everything else changes only in .env, with a restart (see section 10.4).
- Module caps (sections 8.7 and 9.8) apply on top of these limits.

**Trade size and price**

| Limit | Default | Hard ceiling | When hit | Status |
|---|---|---|---|---|
| MAX_TRADE_PCT (API) | 5% of capital | 10% (HARD_MAX_TRADE_PCT) | Trade refused (trade_size) | Proposed |
| MAX_TRADE_QUOTE (API) | None; pilot 1 HYPE; must be set for live | The .env value | Trade refused; larger amounts are sliced | Owner decision |
| MIN_TRADE_QUOTE | 0.05 HYPE | None | A smaller size becomes "no trade" | Proposed |
| MAX_IMPACT_BPS (API) | 100 bps of quoted impact | 200 bps (HARD_MAX_IMPACT_BPS) | Trade refused (price_impact) | Proposed |
| SLIPPAGE_BPS | 50 bps below the latest quote | 9,999 bps (code range) | Swap reverts TooLittleReceived: a failure | Proposed |
| DEADLINE_SEC | 60 s after the latest block time | None | Swap reverts Expired: a failure | Proposed |
| MAX_GAS_COST_BPS (new) | 100 bps of the trade amount | None | Trade refused at simulation (section 11.3) | Proposed |

**Conduct: no self-trading, no trading in a quiet pool**

| Limit | Default | Hard ceiling | When hit | Status |
|---|---|---|---|---|
| MAX_WINDOW_MOVE_BPS (API) | 300 bps of our own impact per 60 min | The .env value | Trade refused (window_move) | Proposed |
| MAX_VOLUME_SHARE_PCT (API) | 20% of 60-min volume, ours plus organic | 40% (HARD_MAX_VOLUME_SHARE_PCT) | Trade refused (volume_share, restored) | Proposed |
| MAX_NET_BUY_PCT_24H (API) | 20% of capital, all modules | 40% (HARD_MAX_NET_BUY_PCT_24H) | Buy refused (net_buy, restored) | Proposed |
| OPPOSITE_SIDE_GAP_SEC (API) | 300 s | Floor 120 s in code; API never below .env | Trade refused (opposite_side_gap, restored) | Proposed |
| OUTSIDE_TRADES_BETWEEN | 1 qualifying organic swap (at least METRIC_MIN_SWAP_HYPE 0.015 HYPE) | Floor 1 swap in code | Trade refused (outside_trades_between, new) | Required |
| MIN_TRADE_GAP_SEC (API) | 60 s between any two of our trades | API never below .env | Trade refused (min_trade_gap) | Proposed |
| MAX_TRADES_PER_HOUR (API) | 20 trades per rolling hour | The .env value | Trade refused (trades_per_hour) | Proposed |

**Loss and failure**

| Limit | Default | Hard ceiling | When hit | Status |
|---|---|---|---|---|
| MAX_DAILY_LOSS_PCT (API) | 5% of day-start capital | 10% (HARD_MAX_DAILY_LOSS_PCT) | REDUCE_ONLY until 00:00 UTC | Proposed |
| MAX_DRAWDOWN_PCT (API) | 15% below peak capital | 25% (HARD_MAX_DRAWDOWN_PCT) | REDUCE_ONLY until the owner clears it | Proposed |
| FAILED_TX_LIMIT in FAILED_TX_WINDOW_MIN | 3 failures in 30 min | At most 3 failures; window at least 30 min | PAUSED and CRITICAL alert until the owner resumes | Required |
| RECON_TOLERANCE_HYPE, RECON_TOLERANCE_PCT | The larger of 0.001 HYPE and 0.1% | Raising either is a design change | PAUSED, incident, CRITICAL alert (section 5.8) | Required |

**Data**

| Limit | Default | Hard ceiling | When hit | Status |
|---|---|---|---|---|
| STALE_MS | 30 s (30,000 ms) | Fixed in code | Trade skipped (stale_data) | Required |
| STALE_RISK_SEC | 300 s | 60 to 300 s | RISK mode and WARNING alert | Required |
| INGEST_MAX_LAG_SEC | 30 s behind the read block | None | All trades blocked (data_quality) | Proposed |
| PRICE_DISAGREE_PCT for PRICE_DISAGREE_SEC | 3% for more than 120 s | None | All trades blocked; RISK; WARNING | Proposed |
| LIQ_DROP_PCT in LIQ_DROP_WINDOW_MIN | 25% of outside-LP liquidity in 15 min, at least LIQ_DROP_MIN_DEPTH_PCT 5% of active liquidity, with a removal log (section 7.5) | None | Buys blocked; RISK; WARNING | Proposed |

**Exposure and portfolio**

| Limit | Default | Hard ceiling | When hit | Status |
|---|---|---|---|---|
| A_CEILING_PCT, B_CEILING_PCT (API) | 25% and 15% of treasury value | A + B at most 100% minus RESERVE_MIN_PCT; A_CEILING_MAX_HYPE, B_CEILING_MAX_HYPE | Intent refused at reservation (section 5.5) | Owner decision |
| Hot-wallet cap | A ceiling + B ceiling + GAS_RESERVE_HYPE | None | Excess swept to cold (section 5.2) | Required |
| GAS_RESERVE_HYPE | 0.1 HYPE, kept for gas | At least 0.05 HYPE | Buy refused (balance) | Proposed |
| PORTFOLIO_MAX_HOT_HYPE | None; pilot 20 HYPE | None | Supervisor acts (section 6.3) | Owner decision |
| MAX_ACTIVE_TOKENS | 1 token | More needs owner approval | Supervisor starts no further agent | Required |
| A_MAX_OPEN_EPISODES | 1 episode | 1 episode only | No new Module A episode (section 9.1) | Required |
| Pending-transaction lock | 1 send in flight per wallet | Fixed in code | No new intent until it settles (section 11.5) | Required |

Rules for these limits:

- **MAX_TRADE_QUOTE is required for live.** config.js refuses LIVE_SWAPS_ALLOWED=true while MAX_TRADE_QUOTE is blank. ELYMM today accepts "no cap". At a 42.27 HYPE opening, MAX_IMPACT_BPS alone limits a trade to about 0.42 HYPE (computed), so early sizes come from pool depth.
- **A loose hard ceiling is loud.** A HARD_ value above this table's hard ceiling raises a CRITICAL alert at every start (section 12.3), and the Risk Center shows it in red (section 12.2). A loss limit at 100% trips only at zero capital (src/risk/checks.js), which turns it off.
- **OPPOSITE_SIDE_GAP_SEC is 300 s.** It is above this design's 120 s minimum and restores the candle design's value. Module B can still sell after a red run and a green candle (2 to 4 min of candles plus the delay). The code floor rises from 10 s (ELYMM MIN_OPPOSITE_GAP_SEC for the candle strategy, commit bd00280) to 120 s, and the candle default from 10 s to 300 s.

> **Why:** A 10 s candle gap and a disabled volume_share check let the unwind buy-back loop trade with itself (ELYMM commit 8650f00). A 300 s gap plus one real outside trade between our opposite-side trades makes a bot-only loop impossible. In a quiet pool, outside_trades_between and volume_share both fail.

### 10.2 Pre-trade checks

Every intent that holds a reservation (section 11.3, step 2) runs every check below, in this order. One failure blocks it. A check fails closed: a missing or malformed input blocks, and a check that throws fails (as in ELYMM src/risk/index.js). The decision record stores every result.

| # | Check | Fails when | Side | Origin |
|---|---|---|---|---|
| 1 | paused | Token PAUSED or EMERGENCY, or a model pause in force | Both | ELYMM; reads token state |
| 2 | token_approved | Not registered and verified, or pool key differs; buys also need approved and active | Both | New |
| 3 | reduce_only | REDUCE_ONLY: every buy, and a sell without outside buying | Both | New |
| 4 | stale_data | Snapshot or block older than STALE_MS (30 s); quote not from the latest read block | Both | ELYMM, changed |
| 5 | data_quality | Ingest lag or price disagreement in force; buys also on a liquidity drop | Both | New |
| 6 | anti_snipe | Buy fee above the pool fee, or window still open at block time | Buys | ELYMM |
| 7 | opposite_side_gap | Our last opposite-side trade too recent | Both | Restored |
| 8 | outside_trades_between | Too few organic swaps since our last opposite-side trade | Both | New |
| 9 | min_trade_gap | Our last trade less than MIN_TRADE_GAP_SEC ago | Both | ELYMM |
| 10 | trades_per_hour | MAX_TRADES_PER_HOUR already reached in the rolling hour | Both | ELYMM |
| 11 | trade_size | Above MAX_TRADE_PCT of capital, or above MAX_TRADE_QUOTE | Both | ELYMM |
| 12 | price_impact | Quoted impact above MAX_IMPACT_BPS | Both | ELYMM |
| 13 | window_move | Our 60-min impact plus this one above MAX_WINDOW_MOVE_BPS | Both | ELYMM |
| 14 | volume_share | Our share of 60-min volume would pass MAX_VOLUME_SHARE_PCT | Both | Restored |
| 15 | net_buy | Net buying over 24 h would pass MAX_NET_BUY_PCT_24H of capital | Buys | Restored |
| 16 | balance | Buys: HYPE above GAS_RESERVE_HYPE short. Sells: tokens short, or HYPE short of gas | Both | ELYMM, changed |
| 17 | daily_loss | Projected loss today reaches MAX_DAILY_LOSS_PCT | Buys | ELYMM, changed |
| 18 | drawdown | Projected capital at or below peak less MAX_DRAWDOWN_PCT | Buys | ELYMM, changed |
| 19 | state | Market state manipulated or unknown, or the module's mode forbids the side | Both | ELYMM |
| 20 | band_in_range | One of our liquidity bands covers the current tick | Both | ELYMM; inert while LP_ENABLED is false |

Pass conditions of the restored and changed checks. x is this trade's amount in HYPE. Times are chain time, from the latest read block.

```
opposite_side_gap       now - lastOppositeTradeAt >= max(120 s, OPPOSITE_SIDE_GAP_SEC)
outside_trades_between  count(organic swaps after our last opposite-side trade,
                              each >= METRIC_MIN_SWAP_HYPE) >= OUTSIDE_TRADES_BETWEEN
volume_share            (ours60 + x) * 100 <= MAX_VOLUME_SHARE_PCT * (ours60 + organic60 + x)
net_buy (buys)          (netBuy24h + x) * 100 <= capital * MAX_NET_BUY_PCT_24H
daily_loss (buys)       (dayStart - capital) + x * roundTrip < dayStart * MAX_DAILY_LOSS_PCT / 100
drawdown (buys)         capital - x * roundTrip > peak * (1 - MAX_DRAWDOWN_PCT / 100)
```

- **Our trades** are every trade of this token by a registry wallet, in any module. With one hot wallet per token, that is the hot wallet's swaps. A Module A buy and a Module B sell are opposite sides.
- **With no earlier opposite-side trade**, both gap checks pass.
- **outside_trades_between** counts organic swaps of either side after our last opposite-side trade, by block and log index. Only qualifying swaps count, each at least METRIC_MIN_SWAP_HYPE 0.015 HYPE (section 7.1), so a dust trade cannot unlock it.
- **volume_share** uses ours60, our volume over 60 min, and organic60, organic volume over 60 min. So a counter-trader's volume makes no room for ours. At 20%, our volume is at most 25% of organic volume, and in a quiet pool every trade fails. It returns without ELYMM's old quiet-buy exemption. Before 8650f00, ELYMM used the whole pool's volume.
- **net_buy** is our buys minus our sells over 24 h, in HYPE, all modules. A sell always passes.
- **daily_loss and drawdown** add the buy's round-trip cost first, so a buy cannot itself cross a limit. The tick sets REDUCE_ONLY when the loss itself reaches a limit, as ELYMM's tick already applies loss effects (src/agent/limitEffects.js). Sells pass here; check 3 holds REDUCE_ONLY's sell rule. ELYMM today blocks both sides, pauses until 00:00 UTC on the daily loss, and kills on the drawdown.
- **reduce_only** lets a sell through only when the latest closed 1-min candle shows organic net buying, and only within the module's sell share of it (sections 8.5 and 9.9).
- **token_approved** lets a retired token's lots be sold down: sells need it registered and verified, not active.
- **balance** lets a sell run while HYPE is below GAS_RESERVE_HYPE, as long as HYPE covers the sell's gas (gas limit × fee cap). A sale refills HYPE, and the reserve exists to pay for exits. ELYMM today refuses both sides below the reserve, which can strand a wallet whose last buy's gas took it under.
- **stale_data** also fails when the latest block's time is more than STALE_MS old, so a halted chain counts as stale data. ELYMM today checks only the snapshot's own age.
- **frontrun_guard**, ELYMM's support-mode check, never runs: SUPPORT_MODE_ALLOWED is false.

Version 1.0's pre-trade list maps onto these checks:

| Version 1.0 check | Version 2.0 |
|---|---|
| Chain, token, pool, quote, router, hook verified | Start gate (section 6.1) and token_approved |
| Data fresh, consistent, sufficient | stale_data, data_quality, module data rules (section 7.5) |
| Balances reconcile with the ledger | PAUSED on a mismatch, enforced by paused |
| No double reservation of capital | Step 2 reservation; one send in flight |
| Size within module, token, portfolio, liquidity limits | Reservation, trade_size, price_impact, volume_share, net_buy |
| Slippage, impact, gas, deadline within limits | price_impact; section 11.3, steps 4 and 5 |
| Exit simulation | Step 4 simulation; Module A exit impact (section 9.8) |
| No loss, failure or emergency stop active | paused, reduce_only, daily_loss, drawdown |

ELYMM today: ORDER in src/risk/checks.js has 13 checks. Commit 8650f00 took opposite_side_gap, volume_share and net_buy out of ORDER and made them pass. Their tests fail today; restoring them is P0 (section 14).

### 10.3 Token states

Each token has one state. It binds both modules; a module's mode (sections 8.2 and 9.10) can only be stricter. Every change writes an audit entry (section 12.3) and sends an alert (section 12.1).

| State | Trigger | Allowed | Cleared by |
|---|---|---|---|
| RUNNING | No other state in force | All module rules, within the checks | Not applicable |
| REDUCE_ONLY | Loss reaches MAX_DAILY_LOSS_PCT or MAX_DRAWDOWN_PCT | No buys; sells into outside buying; collects and sweeps | Daily: 00:00 UTC, by itself. Drawdown: the owner, with a baseline choice |
| PAUSED | Owner pause; FAILED_TX_LIMIT; reconciliation mismatch; our trade sandwiched; corrupt stored limits; a pilot stop condition (section 14.4) | No new send of any kind; held sends still settle | Owner resume, once the cause is cleared |
| EMERGENCY | Owner kill; fee route changed; foreign transaction; signer refusal; chain or registry mismatch; chain reset; a pilot invariant breach (section 14.4) | Nothing new signed; held bytes only watched, never re-sent | Owner resume with the confirm phrase, after the start checks pass |

Rules:

- **The strictest state wins:** EMERGENCY, then PAUSED, then REDUCE_ONLY, then RUNNING. Triggers stack; clearing one leaves the others in force.
- **Corrupt stored limits** clear when the owner sets valid ones (ELYMM limits_corrupt).
- **Nothing is cancelled.** No state cancels a sent swap: it lands or reverts by its deadline (section 11.5). An emergency resolves pending sends from their own bytes and never abandons them, as Version 1.0 required.
- **No silent re-baseline.** To clear a drawdown stop, the owner chooses per baseline: keep the peak (allowed only once capital is above the limit again), or reset it to capital now. An early daily clear works the same way with the day-start. The audit log keeps the old and new values. Budgets (section 5.2) still cap the total loss, whatever the resets.
- **An EMERGENCY clear re-runs the start checks:** chain id, registry, fee recipient and splitter slots, nonce against the ledger, and reconciliation. If any fails, the token stays in EMERGENCY.
- **Nobody else clears a stop.** Apart from the daily limit's reset at 00:00 UTC, the agent never clears a state itself. The AI (ELYMM intel) may only make trading stricter: a pause of at most 120 min, a smaller size, a higher threshold or a side switched off (src/intel/merge.js).

ELYMM today: five pauses (operator, daily_loss, barred, claude, limits_corrupt) and one kill. The daily-loss pause stops both sides until 00:00 UTC, and the drawdown kills. A resume re-baselines peak and day-start by itself, and records it on the command.

### 10.4 Owner control

Only the owner may take the actions below. Today the owner is whoever holds OPERATOR_API_KEY: one shared key of at least 24 characters, recorded in the audit log by its fingerprint. Per-person keys with roles come later. Settings that could redirect funds or loosen caps live in .env, so a stolen API key cannot change them.

| Action | Who | How | Logged |
|---|---|---|---|
| Pause; resume | Owner | POST /api/operator/pause, /resume | Audit entry with reason |
| Kill (EMERGENCY); clear it | Owner | POST /api/operator/kill; /resume with {"confirm":"resume-after-kill"} | Audit entry; CRITICAL alert |
| Clear a drawdown stop or an early daily stop | Owner | /resume naming keep or reset per baseline | Old and new baseline |
| Change a runtime limit within its bound | Owner | PUT /api/operator/limits | Old and new value |
| Change HARD_ ceilings, thresholds, addresses, endpoints | Owner with server access | Edit .env; restart | Config hash and diff at start |
| Set A_CEILING_PCT or B_CEILING_PCT | Owner | Operator API (new) | Old and new value |
| Approve a token after its verification gate | Owner | Operator API (new; section 6.1) | Audit entry |
| Approve one SEVERE tranche | Owner | Operator API (new), within A_SEVERE_APPROVAL_MIN (120 min) | Audit entry with episode id |
| Book a deposit, withdrawal or adjustment | Owner | Operator API (new; section 5.3) | Ledger entry and audit entry |
| Assign launch inventory to Module B | Owner | Operator API (new; B_START_INVENTORY_PCT) | Ledger entry and audit entry |
| Top up hot from cold | Owner | Send from the cold wallet; book it | Ledger entry top_up_from_reserve |
| Order a global risk exit | Owner | Operator API (new; section 5.6) | Audit entry |
| Turn live swaps or funding on | Owner with server access | LIVE_SWAPS_ALLOWED or LIVE_FUNDING_ALLOWED in .env; POST /api/operator/live | Audit entry |
| Settle a stuck trade | Owner | POST /api/operator/trades/:id/settle | Audit entry with amounts |
| Run a route proof; send a test alert | Owner | Operator API (new; sections 11.6 and 12.1) | Audit entry |
| Rotate the hot wallet's splitter slot | Owner | By hand with the old hot key, off the server | Audit entry, booked afterwards |

Rules:

- Each new endpoint takes the operator key and writes an audit entry, like the existing ones.
- The API refuses a limit past its bound (ELYMM src/risk/limits.js). At start, stored limits are re-clamped to the current .env bounds; a corrupt one pauses the token until the owner sets it.
- Every refused operator request, including a wrong key (HTTP 401), writes an audit entry with its source address and raises a WARNING. ELYMM today does not log a 401.
- The operator routes get a per-address rate limit, like the public routes' (src/api/ratelimit.js): at most 30 requests a minute. After 5 wrong keys from one address within 10 min, that address is refused for 15 min. Both are Proposed and fixed in code. ELYMM today exempts the operator routes from any rate limit.
- A global risk exit sells any lot, under REDUCE_ONLY's rule: only into outside buying.
- LEARN_AUTO_ALLOWED stays false. The learner may propose strategy changes; only the owner activates them.

### 10.5 Failure handling

This table restores the first design's failure table and covers Version 1.0's failure-recovery tests. Each row is a test case (section 14).

| Failure | Detection | Response | Recovery |
|---|---|---|---|
| RPC outage | Pool read or quote fails; no fresh snapshot | Trades skipped after STALE_MS (30 s); RISK and WARNING at STALE_RISK_SEC (300 s) | Automatic once reads succeed; owner may change READ_RPC_URL |
| Stuck swap ingest | Ingest cursor over INGEST_MAX_LAG_SEC (30 s) behind the read block | All trades blocked; RISK and WARNING at STALE_RISK_SEC (300 s) | Automatic once the cursor catches up |
| Maybe-sent transaction | RPC says it may have been sent; timeout; no receipt in RECEIPT_TIMEOUT_MS (180 s) | Same bytes only; no new send; one failure counted | Receipt or nonce settles it (section 11.5) |
| Revert or refusal streak | FAILED_TX_LIMIT (3) failures within FAILED_TX_WINDOW_MIN (30 min) | PAUSED; incident; CRITICAL | Owner reads the incident, then resumes |
| Reconciliation mismatch | Each tick, chain balance differs from expected beyond tolerance | PAUSED; incident; CRITICAL | Owner books the cause; agent re-checks; owner resumes |
| Price-source disagreement | RPC mid vs Montra API price over 3% for over 120 s | All trades blocked; RISK; WARNING | Automatic once back within 3% |
| Liquidity removal | Outside-LP liquidity down 25% or more within 15 min, by at least 5% of active liquidity, with a removal log (section 7.5) | Buys blocked; RISK; WARNING | Automatic once the three conditions no longer hold |
| Anti-snipe window | currentBuyFeeRate above the pool fee at the latest block time | Every buy refused (anti_snipe); Module B in RISK, so it sells nothing either (section 7.6); no alert | Automatic: the check passes at the window's end; Module B's RISK ends 5 min later (section 8.2) |
| Restart with a pending transaction | recover() finds a signed or sent row not settled | No new intent; same bytes re-sent only if allowed (section 11.5) | Settled by receipt or confirmed drop, then reconciled |
| Database mismatch | Chain nonce ahead of the sends ledger; balances off; database unreachable | Nonce: EMERGENCY. Balances: PAUSED. Unreachable: agent sends nothing | Owner re-books from the chain, then resumes |
| Montra RPC stops sending | Sends refused; error names unverified ('read-only', 'public-rpc' in the site's code) | Failures counted; PAUSED at the limit; CRITICAL | Owner sets another sequencer RPC; route proofs (section 11.6) |
| Fee route changed | Recipient and splitter recipients() read every 10 min and after a kill clears | Recipient differs or hot slot moved: EMERGENCY. Cold slot moved: CRITICAL, sweeps stop | Owner investigates, updates .env and registry, resumes |
| Stuck trade or send | Fill unreadable after 10 reads; in a block without receipt 10 times | No new trade until settled; CRITICAL | Owner settles it, or points READ_RPC_URL at a node with receipts |
| Simulation revert | Exact-call estimate reverts; sell short of tokens | Intent refused and released; one failure counted | Automatic; the next intent starts fresh |
| Fee collect fails | distribute or collect reverts or is maybe-sent | Nothing booked; one failure counted | Tried again after FUNDING_EVERY_MIN (60 min) |
| Loss limit reached | The tick's valuation reaches MAX_DAILY_LOSS_PCT or MAX_DRAWDOWN_PCT | REDUCE_ONLY; WARNING (daily) or CRITICAL (drawdown) | 00:00 UTC (daily); owner (drawdown) |
| Gas reserve short | HYPE below GAS_RESERVE_HYPE | Buys refused (balance); sells still run; WARNING | Next collect, a sale, or an owner top-up |
| Pool terms changed | Fee reads each tick; Montra API /events | Fee lowered or locked: RISK (no new orders), WARNING, costs recomputed. Stage moves and LP fee on: INFO | Owner confirms the new terms in the token registry (section 7.5) |
| Elysium halted or reset | Latest block over 30 s old; height or block hash goes back; chain id differs | Halt: stale data (trades skipped; RISK at 300 s). Reset or chain id: EMERGENCY, CRITICAL | Owner re-runs the start gate and reconciles |
| Agent down | Supervisor sees no tick for AGENT_STALE_SEC (120 s) | CRITICAL; a stopped agent sends nothing | pm2 restart; recovery at start |
| Our trade sandwiched | One outside trader swaps our side before ours, then back after, within SANDWICH_WINDOW_SEC (5 s) | PAUSED; CRITICAL; market state manipulated for 60 min | Owner checks the Protection Center, then resumes |

The first design's other rows map here as follows. An unexpected deposit is a reconciliation mismatch; a foreign token is ignored and never traded. "MEV protection route unavailable" cannot happen: none exists, and none is claimed (section 11.1). The emergency stop is EMERGENCY (section 10.3).

ELYMM today: recover() settles held sends at start and on every tick, and a stuck trade blocks new ones. There is no reconciliation, no failure limit and no alert. A stuck ingest or a liquidity drop only logs a warning.

## 11. Execution and Front-Running Protection

Version 1.0 dropped the first design's front-running section. This section restores it for Elysium and fixes every step from intent to audit.

### 11.1 What Elysium and Montra offer, and what they do not

| Topic | Fact | Source | So the bot |
|---|---|---|---|
| Ordering | One sequencer orders transactions, and may change how. Trades run as they arrive | Montra docs, 2026-12-03 | Expects no ordering guarantee |
| Privacy | No promise that pending transactions stay unseen: "assume a competitor sees what you see" | Montra docs, 2026-12-03 | Treats every send as public |
| Protected route | No private mempool, private RPC or MEV protection is documented | Montra docs, 2026-12-03 | Uses none and claims none |
| Tips | Charged in full. Higher tip first in 79.5% of 122 pairs; mechanism undocumented | measured 2026-11-27 | Sends a 0 tip (TIP_GWEI) |
| Block rate | About 6.4 blocks a second; timestamps in whole seconds | measured 2026-11-27 | Uses time windows, not "same block" |
| Who trades | LaunchRouter carries 19% to 29% of swaps; the rest is mostly bots' own contracts | measured 2026-11-27 | Expects fast bots on its pool |
| Ladder bots | Aether runs 24-band liquidity ladders on 21 pools | measured 2026-11-27 | Sizes from a latest-block quote, not earlier depth |
| Inbox | Self-posting through the HyperEVM inbox is public before it runs; about 9 s median | Montra docs, 2026-12-03; measured 2026-11-27 | Never self-posts |
| Fill rules | Fills whole or reverts; no cancel or replace; reverts Expired after its deadline | Montra docs, 2026-12-03 | Relies on minOut and the deadline |
| Anti-snipe | A quote from an earlier second overstates the fee, so its minOut is looser | Montra docs, 2026-12-03 | Never buys in the window |
| Simulation | The Montra RPC serves eth_call and eth_estimateGas, not state overrides, eth_simulateV1 or traces | Montra docs, 2026-12-03; measured 2026-11-27 | Simulates the exact call at the latest block |
| Keeper | "Nothing here promises you the same treatment as Montra's keeper" | Montra docs, 2026-12-03 | Assumes Montra's own sends may go first |

> **Rule:** There is no guaranteed protection against front-running. The controls in section 11.2 reduce some execution risks. They cannot stop front-running, sandwiching or other MEV, and no page, alert or report may say they do. (Restored from the first design.)

> **Why:** On the 3% tier, sandwiching our trades loses money. An attacker gains at most about our trade's own mid move and pays the pool fee twice, about 5.9%. Our largest trade has at most 100 bps of quoted impact (MAX_IMPACT_BPS), and the mid moves about twice the shortfall (median 1.99 times, measured 2026-11-27): about 2%. On the 1% tier (1.99% round trip) the attack is about breakeven (computed, rough). This holds only while the size caps hold.

### 11.2 Front-running controls

| Threat | Control | Setting (default) | Status |
|---|---|---|---|
| Price moves before our swap lands | minOut = latest-block quoteExactIn less the slippage | SLIPPAGE_BPS (50 bps) | Proposed |
| Swap held back and run late | Short deadline from the latest block time; a late swap reverts Expired | DEADLINE_SEC (60 s) | Proposed |
| Tip auction | An explicit tip on every send, never a library default | TIP_GWEI (0 gwei) | Required |
| A trade large enough to attack | Size capped by quoted impact | MAX_IMPACT_BPS (100 bps) | Proposed |
| Same | Size capped by the last depth probe | SIZE_TO_DEPTH (true); DEPTH_TARGET_PCT (70%); DEPTH_EVERY_TICKS (6 ticks, 30 s) | Proposed |
| Predictable timing and size | Random delay after a candle closes; random size shrink | CANDLE_DELAY_MAX_SEC (20 s); CANDLE_SIZE_JITTER_PCT (25%) | Proposed |
| Buying into the launch window | No buys while the anti-snipe fee is above the pool fee | anti_snipe check (fixed in code) | Required |
| Sandwiches in our pool | Time-window detection, both directions; manipulated state for 60 min | SANDWICH_WINDOW_SEC (5 s) | Proposed |
| Counter-trading bots | Detected wallets leave organic metrics; their flow alone never triggers a trade | CANDLE_COUNTER_REACT_SEC (120 s); CANDLE_COUNTER_MIN_HITS (3); CANDLE_COUNTER_LOOKBACK_MIN (360 min) | Proposed |
| A public pending transaction | Send only to an RPC that hands sends to the sequencer; never the inbox | MONTRA_RPC_URL | Proposed |
| Systematic adverse fills | Compare each fill with its signing quote; alert on the median shortfall | FILL_SHORTFALL_ALERT_BPS (25 bps); FILL_SHORTFALL_SAMPLE (10 trades) | Proposed |
| Our own trades steering the price | Cap our own impact per hour; conduct checks (section 10.2) | MAX_WINDOW_MOVE_BPS (300 bps per 60 min) | Proposed |

- **Sandwich detection.** A sandwich is one trader's swap, then another trader's swap on the same side, then the first trader's swap on the other side, all within SANDWICH_WINDOW_SEC (5 s, about 32 blocks). Each leg of the attacker is at least MIN_TRADE_QUOTE. It is a critical anomaly: the market state is manipulated for 60 min, and the state check refuses every trade. If the middle swap is ours, the token also goes PAUSED, with a CRITICAL alert. ELYMM today tests only buy-then-sell inside one block, which misses most sandwiches at 6.4 blocks a second.
- **Counter-traders** (section 7.1) are left out of organic metrics, candles and the volume_share pool volume. A flow made only by counter-traders never triggers a trade (ELYMM's counter_traders_only wait). Unlike a sandwich, a detection does not stop trading: leaving their flow out already keeps it from our signals, and fast bots make most swaps (section 11.1), so such a stop would rarely lift.
- **Shortfall** = (quoted out - received) / quoted out, in bps, with the quote taken at signing. When the median of the last FILL_SHORTFALL_SAMPLE trades is above FILL_SHORTFALL_ALERT_BPS, a WARNING goes out. The owner may then lower SLIPPAGE_BPS or MAX_IMPACT_BPS, or pause.
- **Tip.** TIP_GWEI stays 0 gwei and the fee cap stays 2 × base fee (ELYMM src/send/fees.js). ethers falls back to a 1 gwei tip when eth_maxPriorityFeePerGas fails, so the bot always sets the field itself. Going first is worth little to a support bot, and a tip war has no ceiling.
- **Quotes in the anti-snipe window.** A buy's quote must come from the latest read block (stale_data), so an older second's fee never loosens minOut.
- **frontrun_guard**, ELYMM's support-mode check, stays off with support mode. Its limit was 80% of a round trip's fees on our same-side price move per 60 min. MAX_WINDOW_MOVE_BPS sums our impact, not the price move: 300 bps of impact moves the price about 600 bps, close to a 3% pool's round trip (5.91%). So an hour of our same-side trades can be worth running ahead of. A same-side cap like frontrun_guard's is an option to test in replay (section 14).

### 11.3 Execution sequence

Every trade follows these ten steps. Version 1.0's nine steps become ten: the audit is its own step.

1. **Intent.** The module records an intent: token, module, lot, side, amount in raw units, reason, the candle that triggered it, and a quoteExactIn at the latest read block. The intent gets a correlation id, which every later record carries.
2. **Reservation.** One conditional findOneAndUpdate reserves the intent's largest amount against its module's headroom (section 5.5). With no headroom, the intent is refused and nothing else runs.
3. **Checks.** All checks of section 10.2, in order. A failure releases the reservation.
4. **Simulation.**
   - Quote again at the latest block. If the new quote is more than SLIPPAGE_BPS worse than the intent's, refuse: the price moved. The trade must still pass price_impact.
   - minOut = new quote × (10,000 - SLIPPAGE_BPS) / 10,000.
   - For a sell, read the token balance and the LaunchRouter allowance. If the allowance is short, first approve exactly this sale's amount, as its own send (steps 5 to 7), then start step 4 again with a fresh quote.
   - Run eth_estimateGas on the exact swap from the hot wallet. A revert refuses the intent and counts as a failure.
   - gasLimit = the lower of estimate × 1.3 and 350,000 gas (Required, fixed in code). An estimate above 350,000 gas refuses the intent and releases its reservation (section 5.5). If estimate × (base fee + TIP_GWEI) is above MAX_GAS_COST_BPS of the trade's HYPE amount (amountIn on a buy, the quoted HYPE out on a sell), refuse.
5. **Sign.** The signer builds the transaction from the stored intent: deadline = latest block time + DEADLINE_SEC, fee cap 2 × base fee, tip TIP_GWEI, chain id 99901. It checks the allowlist and the intent match (section 11.4), then stores the signed bytes.
6. **Send.** eth_sendRawTransaction to MONTRA_RPC_URL, one send in flight per wallet, paced by SEND_PER_MIN (9 per min), SEND_GAP_MS (6,500 ms), APPROVALS_PER_MIN (4 per min) and TRANSFERS_PER_MIN (9 per min).
7. **Receipt.** Poll every RECEIPT_POLL_MS (750 ms), up to RECEIPT_TIMEOUT_MS (180 s). After that the send is maybe-sent (section 11.5).
8. **Reconcile.** Read the fill from the PoolManager's Swap log and the fee from the hook's FeeAccrued log, as ELYMM's parseFill does. The Swap log alone leaves the hook's fee out (Montra docs, 2026-12-03). Book trade_buy or trade_sell, and gas. Compare the wallet with the expected balance (section 5.8).
9. **Finalize or release.** A fill turns the reservation into the lot's cost basis. A revert, an expiry at the deadline, a refusal or a confirmed drop releases it. Gas is booked for every mined transaction, reverted ones included.
10. **Audit.** Write the trade's audit entry (section 12.3): correlation id, intent hash, check results, transaction hash, fill, shortfall and ledger entry ids.

- Collects, distributes and sweeps skip steps 2 and 3, and their step 4 is the gas estimate only. Steps 5 to 10 apply to them. They run only while the token state allows them (section 10.3).
- Steps 5 to 7 run live only when LIVE_SWAPS_ALLOWED (trades) or LIVE_FUNDING_ALLOWED (collects, sweeps) is true in .env and the runtime switch is on. Both default to false (Owner decision). Otherwise the intent is filled on paper (section 14).
- ELYMM today: steps 1, 3, 4 (estimate × 1.3), 5 (allowlist only), 6 and 7 exist (src/exec/live.js, src/send/). Step 8 is partial: ELYMM reads fills and swap gas from receipts, but overwrites stored balances with the wallet's and never compares them. Steps 2, 9 and 10 are new: ELYMM has no reservations and no append-only audit log (it keeps operator commands, and events for 1 day).

### 11.4 Signer, allowlist and keys

**Per token.** Each token has its own hot wallet and its own allowlist. The allowlist is built at start from the token registry and the Montra registry: pool key, router, token, splitter, cold reserve. Nothing is signed before it exists, and it is never swapped while running (ELYMM's deferred allowlist). A second token never shares a hot wallet (section 6.2).

| Call | Allowed only when | Amount |
|---|---|---|
| LaunchRouter.swapExactIn | This token's pool; recipient the hot wallet; value amountIn on a buy, else 0 | Equal to the approved intent |
| token.approve | Spender is LaunchRouter | This sale's amountIn exactly (APPROVE_UNLIMITED false) |
| FeeSplitter.distribute() | The token's SPLITTER; no value | None |
| FeeSplitter.collect(to, amount) | to is the hot wallet | At most owed(hot wallet) |
| LaunchToken.distribute() | Only with a HOLDERS slot; no value | None |
| Plain HYPE transfer | To COLD_RESERVE_ADDRESS only | At most the sweep of section 5.2: hot HYPE above hot_required, less the transfer's gas |
| PositionManager calls | Refused while LP_ENABLED is false | Not applicable |

Never signed: updateRecipient, lowerTotalFee, lockFee, lowerProtocolFee, rotate, LaunchHook.claim, token transfers, HYPE to any other address (OWNER_ADDRESS included), contract creation, and any other contract or selector.

ELYMM today checks every transaction against such a list before signing, including re-sends of stored bytes (src/send/allowlist.js). Two changes: plain HYPE goes to COLD_RESERVE_ADDRESS instead of OWNER_ADDRESS, and the fee-wallet rules go, because FUNDING_MODE=recipient is excluded. The quote-token and gas-route rules stay unused with a HYPE quote.

**Intent match.** Before signing, the signer loads the approved intent by its id and compares field by field. Any difference refuses the transaction, sets EMERGENCY and sends a CRITICAL alert. The fields:

- side and pool key;
- amountIn equal to the intent's amount;
- minAmountOut at least the floor from step 4;
- recipient equal to the hot wallet;
- deadline at most latest block time + DEADLINE_SEC;
- value, chain id 99901 and tip TIP_GWEI;
- the intent is approved, holds a reservation, and was never signed before (one signature per intent, which blocks duplicate intents).

ELYMM's allowlist checks the call's shape (pool, recipient, value) but not the amount, minOut or deadline. The signer is a module inside the agent process. A separate signing process or a key-management service is an option for the security review (P7, section 14).

**Keys.**

- The hot key lives in an encrypted keystore (TRADING_KEYSTORE, KEYSTORE_PASSPHRASE). With any live switch on, config.js refuses a raw TRADING_PRIVATE_KEY. ELYMM today accepts either; a keystore wins.
- Only the agent process decrypts the key. The API process (server.js) never loads a key, which is true today. It must not be able to read the passphrase either: keep KEYSTORE_PASSPHRASE out of the .env that server.js loads, or run the API as another OS user. Today both processes load the same .env.
- No key, passphrase, seed or full RPC URL appears in code, the browser, logs, alerts or the audit log: fingerprints only (the first 8 hex characters of a SHA-256).
- The cold reserve's key is never on the server. A hardware wallet is recommended.
- For many tokens, the candidate is the key vault on ELYMM branch feat/self-serve: one BIP-39 seed in an encrypted keystore, one derived wallet per token (m/44'/60'/0'/0/n), opened only by the supervisor (section 6.4).

**Never the fee lever on the server.**

- The fee levers are updateRecipient, lowerTotalFee and lockFee on a single-address route, and rotate on a splitter slot.
- FEE_KEYSTORE and FEE_PRIVATE_KEY stay blank: config.js refuses FUNDING_MODE=recipient. The key of a single-address recipient, or of the cold slot, is never on the server.
- One lever cannot be taken away: the hot key holds the hot slot, and a slot holder can always rotate its own slot. The signer never signs rotate. But a stolen hot key can move the hot slot (8,000 of 10,000 by default) to another address for good, and the owner cannot move it back. A Rotated event for the hot slot sets EMERGENCY.
- The owner can shrink this risk with a smaller hot share or the single cold-address route (section 3.3).
- The splitter's slot holders must be exactly the hot wallet, COLD_RESERVE_ADDRESS and, if chosen, HOLDERS. The start gate checks this (section 6.1).
- To rotate the hot key, the owner calls rotate by hand with the old hot key, off the server. The new key and address then go into .env and the wallet registry, with an audit entry.

### 11.5 Pending and maybe-sent transactions

A sent swap cannot be cancelled or replaced: it lands, or it reverts by its deadline (Montra docs, 2026-12-03). So the bot never sends a cancel or a speed-up. Reports say "reverted" or "expired at its deadline", never "cancelled". Partial fills do not exist on Montra.

1. **One at a time.** Each wallet has at most one send in flight. The next one waits for the previous receipt.
2. **Bytes first.** The signed bytes are stored before the broadcast. A restart re-sends those same bytes. The bot never signs different bytes for a nonce that may have been sent.
3. **Maybe-sent.** A send is maybe-sent when the RPC says it may have been taken (a timeout, a cut connection), answers "already known", or no receipt comes within RECEIPT_TIMEOUT_MS (180 s). It counts once toward FAILED_TX_LIMIT. No new intent runs until it is resolved.
4. **Resolve by receipt, then nonce.** Look for a receipt for every hash tried at that nonce. Without one, read the wallet's mined count at a pinned block:
   - count at or below the nonce: it may still land. Re-send the same bytes, only if its switch is on and the token is not in EMERGENCY, and wait;
   - count above the nonce, with neither a receipt nor the transaction found: a drop suspect. It is dropped only if the same reads agree at least 60 s later (ELYMM DROP_CONFIRM_MS, fixed in code). A confirmed drop means a transaction we did not sign took the nonce: EMERGENCY and a CRITICAL alert, as in rule 6;
   - in a block but with no receipt, 10 times: send_stuck. It is never re-sent, and the pool's Swap log can prove a fill (ELYMM STUCK_AFTER 10, fixed in code).
5. **Release at the deadline.** Once a block whose time is past the swap's deadline shows a mined count at or below its nonce (both read at that block), the swap can never fill: a late swap reverts Expired. Its reservation is released then. The nonce is still resolved before the next send, and gas is booked when it is.
6. **Nonces from the ledger.** Nonces come from the sends ledger, seeded with the wallet's count when the wallet is registered. If the chain's mined count is ever ahead of the ledger, someone else used the hot key: EMERGENCY and a CRITICAL alert.
7. **Every tick.** Recovery runs at start and on every tick (ELYMM src/agent/recover.js).

After five maybe-sent answers in a row, the Montra RPC refuses new sends for 30 s, and nothing is sent (Montra docs, 2026-12-03). FAILED_TX_LIMIT (3 failures) trips first.

ELYMM today: rules 1 to 4 and 7 exist (src/send/sender.js, src/send/steps.js). On a confirmed drop, ELYMM rebuilds the step at a new nonce; the EMERGENCY is new. Rule 5 is new, since there are no reservations. Rule 6 is new: ELYMM seeds its nonce once from the node's pending count, then follows the RPC's refusals and receipts (src/send/nonces.js). It never compares the nonce with its own records.

### 11.6 Send route, RPC changes and the liquidity gate

**Send route.**

- MONTRA_RPC_URL is the send endpoint, and READ_RPC_URL the read endpoint (by default the same URL). The default, https://rpc.montramarkets.xyz, hands each signed send straight to Elysium's sequencer and never posts it into the inbox (Montra docs, 2026-12-03).
- Any Elysium RPC can read and send (Montra docs, 2026-12-03), so an Elysium public node or a provider's node can replace it. Its URL and its route to the sequencer are unverified here: a route proof checks them.
- The bot never uses the HyperEVM inbox. If no Elysium RPC can send, nothing is sent, and positions wait.
- No shutdown of the Montra RPC is announced in the docs (unverified either way). Section 10.5 has the response if it stops sending.

**Changing the route.**

1. The owner edits MONTRA_RPC_URL or READ_RPC_URL in .env and restarts. The config diff raises a CRITICAL alert (section 12.3).
2. The start gate calls eth_chainId on both endpoints. Any answer but 99901 is EMERGENCY.
3. Each transaction type gets one tiny live send through the new send host, with the owner's OK: buy, approve, sell, FeeSplitter.distribute, collect, LaunchToken.distribute (with a HOLDERS slot), and a sweep to cold. A buy or sell proof trades exactly MIN_TRADE_QUOTE (0.05 HYPE) and passes every check of section 10.2, so the two are never back to back. The other proofs use the smallest workable amount.
4. Each proof records the host, type, transaction hash, send-to-block delay and date. A delay of 5 s or more (Proposed, fixed in code) suggests the host posts into the inbox (about 9 s median there, measured 2026-11-27), and the host is not used.
5. Until a type is proven on the current host, the signer refuses that type there.

> **Why:** The operator's own non-swap sends were never tested on the 2026-12-03 route. Only third parties' were seen landing: all 69 outside-liquidity transactions in 320,000 blocks ran in sequencer blocks, none through the inbox (measured 2026-11-27).

**RPC limits** (Montra docs, 2026-12-03):

| Limit | Value | Our rule |
|---|---|---|
| Read budget | 6,000 weight a minute per IPv4 or IPv6 /64; 12,000 per /48 | Agents on one server share it; the supervisor keeps their sum under a quarter |
| Weights | Read 1; call or estimate 2; block receipts 5; log query 10 | Receipts polled in batches (ELYMM: up to 50 hashes) |
| Sends | 96 in flight and 50 begun a second, across everyone; every attempt costs read budget | One send in flight per wallet; paced as in section 11.3, step 6 |
| Size and type | Standard signed transaction for chain 99901; at most 32 KiB; no blobs, no set-code | All our sends qualify |
| Not served | Filters, subscriptions, websockets, signing, admin and debug. State overrides, eth_simulateV1, traces failed (measured 2026-11-27) | Poll; simulate with eth_estimateGas only |
| Over budget | HTTP 429 with retry-after; JSON-RPC -32005 | Back off; not a failure |

- Once 240,000 weight a minute reaches Montra's nodes from everyone, only callers under a quarter of their own budget are served (Montra docs, 2026-12-03). So the agents of one server keep their Montra RPC reads under RPC_MAX_WEIGHT_PER_MIN, 1,500 weight a minute in total (Proposed), and reads still work when the market is busy.
- Each agent's read weight per minute is measured in P1 (section 14).
- SEND_PER_MIN, SEND_GAP_MS, APPROVALS_PER_MIN and TRANSFERS_PER_MIN were sized for the 2026-11-27 inbox route. They stay as ELYMM's own brakes; MAX_TRADES_PER_HOUR (20 trades) binds first. ELYMM's send scheduler is per process, so its gap covers all sends of one agent.

**Liquidity-provision gate.** LP_ENABLED is false and fixed in code (Required). PositionManager calls stay off the allowlist until both of these hold:

1. The pool is past the LP line (142.56 times the opening price; about 6,026 HYPE of market cap on the 2026-11-27 rows), and the LP fee is on. It switches on with the first trade after 10 min in total past the line (Montra docs, 2026-12-03).
2. One PositionManager mint and burn of at most MIN_TRADE_QUOTE (0.05 HYPE) has been proven live through the current send host, with the owner's OK. The owner sends it by hand, since the signer refuses PositionManager calls until then.

Liquidity provision then needs its own specification and budget. Facts it must respect:

- a range is at least one tick spacing wide: 200 ticks, 2.02% (Montra docs, 2026-12-03);
- liquidity earns nothing below the LP line, and the LP fee is "experimental" (Montra docs, 2026-12-03);
- on tokens of $40k to $55k, the price crossed a 2.02% band within 15 s in 30% to 47% of samples (measured 2026-11-27).

## 12. Monitoring, Alerts and Dashboard

### 12.1 Alerts

ELYMM sends no alerts today. Incidents reach the operator only through SSE and the dashboard, and the events behind them expire after 1 day. On branch feat/self-serve, the "Needs attention" list is read on a page; it sends nothing either. Version 2.0 adds two alert routes:

- **Telegram bot.** It posts to ALERT_TELEGRAM_CHAT_ID (Owner decision). Its bot token is a secret kept in .env as ALERT_TELEGRAM_BOT_TOKEN; it is not a setting.
- **Webhook.** An HTTPS POST of JSON to ALERT_WEBHOOK_URL (Owner decision).

Rules:

- At least one route is required for live. A live switch refuses to turn on until a test alert has reached every configured route since the last start.
- Agents write alerts to a token-keyed alert store. The portfolio supervisor delivers them, so a crashed agent is still reported. The supervisor also raises its own: an agent with no tick for AGENT_STALE_SEC (120 s, Proposed), or a database it cannot reach.
- A route that fails is tried again every 60 s (Proposed, fixed in code) until it succeeds or ALERT_REPEAT_MIN passes. If every route fails, the dashboard shows "alerts not delivered".
- A message carries the token, event, severity, state, key numbers in HYPE, what to do, the correlation id and a dashboard link. It never carries a key, passphrase, seed or full RPC URL (ELYMM src/redact.js).
- The daily summary goes out at BUDGET_RECOMPUTE_UTC (00:00 UTC). Per token it gives the state, capital, today's P&L, budgets used, fees in by category, trades, failures, open incidents, and each audit chain's head hash (section 12.3).

| Severity | Telegram | Webhook | Dashboard | Repeats |
|---|---|---|---|---|
| CRITICAL | Yes | Yes | Banner until cleared | Every ALERT_REPEAT_MIN (60 min, Proposed) while in force |
| WARNING | Yes | Yes | Yes | Once per ALERT_REPEAT_MIN per event and token |
| INFO | Daily summary only | Yes | Yes | No |

"All routes" below means Telegram, webhook and dashboard.

| Event | Severity | Channel | Owner action |
|---|---|---|---|
| EMERGENCY set (any trigger in section 10.3) | CRITICAL | All routes | Find the cause; resume with the confirm phrase |
| PAUSED by FAILED_TX_LIMIT, a reconciliation mismatch, corrupt stored limits or a pilot stop condition (section 14.4) | CRITICAL | All routes | Read the incident; book, set limits or review; resume |
| Agent refused to start, or token approval voided (sections 6.1 and 6.3) | CRITICAL | All routes | Fix the cause; approve the new record; restart |
| Our trade sandwiched (PAUSED) | CRITICAL | All routes | Check the Protection Center; resume |
| Drawdown limit: REDUCE_ONLY | CRITICAL | All routes | Clear with keep or reset |
| Stuck trade or send | CRITICAL | All routes | Settle the trade, or fix READ_RPC_URL |
| Agent silent for AGENT_STALE_SEC, or database unreachable | CRITICAL | All routes | Restart; read the logs |
| Cold slot moved; sweeps stopped | CRITICAL | All routes | Check the cold wallet; update .env |
| At start: HARD_ value above its ceiling, or changed address, endpoint or live switch | CRITICAL | All routes | Confirm the change was yours |
| Daily loss limit: REDUCE_ONLY | WARNING | All routes | None; it clears at 00:00 UTC |
| Data stale or the Montra API unanswered for STALE_RISK_SEC, ingest lag, or price disagreement | WARNING | All routes | Check the RPC and the API |
| Liquidity drop: buys off | WARNING | All routes | None |
| Sandwich in the pool, not on our trade | WARNING | All routes | None; trading resumes after 60 min |
| Fill shortfall median above FILL_SHORTFALL_ALERT_BPS | WARNING | All routes | Lower SLIPPAGE_BPS, or pause |
| Gas reserve short | WARNING | All routes | Top up, or wait for a collect |
| Portfolio buy block: hot wallets above PORTFOLIO_MAX_HOT_HYPE (section 6.3) | WARNING | All routes | None; buys resume under the cap, or raise it |
| Agents' RPC weight above RPC_MAX_WEIGHT_PER_MIN, 1,500 a minute (section 6.3) | WARNING | All routes | Add no agent until it is back under |
| Pool fee lowered or locked: no new orders | WARNING | All routes | Check who signed it; confirm the new terms |
| Module A: SEVERE candidate, STOPPED, INVALIDATED, 2× step, time review | WARNING | All routes | Approve, reject or review (section 9) |
| Refused operator request (HTTP 401) | WARNING | All routes | Check who holds the key |
| One alert route failing | WARNING | The other route | Fix the route |
| Start, or a config change with no critical item | INFO | Webhook, dashboard | None |
| Owner pause or resume; daily-limit clear; LP fee switched on | INFO | Webhook, dashboard | None |
| Daily summary | INFO | Telegram, webhook | Read it; no summary means the supervisor is down |

### 12.2 Dashboard pages

ELYMM's dashboard predates the candle strategy, and operator actions need curl today. Version 2.0 has the pages below, per token, with a token switcher. All amounts are in HYPE; USD appears only as a labelled display value (section 5.1). An action calls the operator API: the page asks for the operator key each session and never stores it. Every action is an audited operator command (section 12.3).

| Page | Shows | Actions (owner) |
|---|---|---|
| Overview | State, modes, treasury value, hot/cold split, budgets used, today's P&L, alerts, last tick | Pause, kill, resume |
| Module A | Candidates and episodes, drawdown trigger, both scores and sub-metrics, decision records, tranches, exits | Approve or reject a SEVERE tranche |
| Module B | Organic volume against baseline, imbalance, mode and reason, band position, caps used, trades | None |
| Treasury | Ledger, fees by category, owner capital, reservations, pending sends, budgets, reconciliation, sweeps | Book entries, set budgets, assign launch inventory |
| Risk Center | Limits with values and bounds, check failures, state history, incidents, failure count, data gates | Change limits, clear stops with a baseline choice, order a global exit |
| Protection Center | Per trade: quote against fill, minOut, deadline, send-to-block delay, tip; sandwiches; shortfall median | Run a route proof, pause |
| History | Signals, checks, intents, sends, fills and ledger entries by correlation id; the audit log | Export CSV |
| Tokens and Settings | Token and wallet registries, approvals, config hash and diff, alert routes, live switches | Approve a token, send a test alert, set live switches |

- The Protection Center states at the top that there is no guaranteed protection against front-running (section 11.1). It also lists counter-traders, the send route and its proofs, maybe-sent sends and confirmed drops.
- The History page re-checks the audit chains (section 12.3) and shows the result.
- With more than one token, the Overview opens on an all-tokens table: each token's state, open exposure, budgets used and open alerts.
- Restored from the first design: the Protection Center and the settings page. Kept from Version 1.0: Overview, Module A, Module B, Treasury, Risk Center and History.

### 12.3 Audit trail

ELYMM today: the events collection expires after 1 day; the limits command stores only the new values; .env changes leave no trace; a refused (401) request is not logged; and the actor is a fingerprint of the one shared key.

Version 2.0 rules:

- **Append-only.** A new audit_logs collection. Code only inserts: no update or delete path exists. The database users of the agent, supervisor and API get insert and read rights only on it.
- **Never expires.** No TTL: AUDIT_RETENTION_DAYS is forever (Required, fixed in code).
- **Tamper-evident.** Each entry carries a sequence number and its own hash = SHA-256(the previous entry's hash + the entry's canonical JSON). The daily summary sends each chain's head hash to the alert routes, so a later rewrite no longer matches the hashes already sent. The History page re-checks the chains.
- **One chain per writer.** Each agent, the supervisor and the API write their own chain (section 13). A unique index on chain and seq makes a writer that lost a race re-read the head and try again, so no chain forks.
- **Fields:** the audit_logs record of section 13: chain, seq, at, token, actor (key fingerprint, agent, supervisor or deploy), action, old and new values, reason, correlation id and hash.
- **Incidents** are a pair of entries: opened (trigger and evidence) and closed (by whom, and how).
- **What is written:**
  - every operator command, accepted or refused, including each 401;
  - every token state change with its trigger;
  - every limit, budget and registry change, with old and new values;
  - every baseline reset (peak or day-start), with old and new values;
  - every approval: token, SEVERE tranche, route proof, live switch;
  - every owner booking: deposit, withdrawal, adjustment, launch inventory;
  - every allowlist or intent-match refusal;
  - every alert sent, with its delivery result;
  - step 10 of every trade (section 11.3).
- **Config hash at every start.** The agent and the supervisor build a canonical JSON of every setting they use, plus the code's git commit. Secrets appear only as fingerprints. Its SHA-256 and the differences from the previous start (name, old value, new value) go into the audit log. A HARD_ value above its section 10.1 ceiling, a changed address or endpoint, or a changed live switch raises a CRITICAL alert; any other difference is INFO.
- **Events stay short-lived.** The events collection keeps its 1-day TTL for the live stream only. Nothing that must be kept lives only there.
- **Reading it.** The History page, and a new GET /api/audit route that takes the operator key.

## 13. Data Model

This section defines what Version 2.0 stores. Every rule in sections 4 to 12 must leave records that let it be checked, replayed and audited.

Version 1.0 suggested Python, FastAPI, PostgreSQL, Redis and React. Version 2.0 builds on ELYMM instead (see section 1.3, decision 3): Node.js, MongoDB and ELYMM's dashboard. A MongoDB lease (a lock that expires unless it is renewed) replaces Redis locks. What matters below is the record contract: which collections exist, what each holds, who writes it and how long it is kept.

**Conventions.**
- One shared MongoDB database (MONGODB_DB) for all tokens (see section 4.3).
- `tokenId` is the token's address in lowercase. Every document carries it. A document that belongs to no single token uses the tokenId `portfolio`: portfolio caps, Montra-wide context, and wallets that serve every token.
- `run` is `live`, `paper` or `shadow:{versionId}`. Every decision and every document on the money path carries it. ELYMM calls this field `mode`; Version 2.0 renames it so nobody confuses it with Module B's modes.
- Amounts are whole numbers in the asset's smallest unit (wei for HYPE, 18 decimals). They are stored as integer strings and summed with BigInt in code. Counters that the database itself compares and changes are Decimal128 (MongoDB's exact decimal type) holding whole units: the counters of `module_budgets` (see section 5.1).
- Prices, scores and ratios are ordinary numbers. They never decide a balance.
- `at` is the server's UTC time. `block` and `blockTime` (s) come from the chain. Rules run on the chain clock (see section 7).
- Ids are strings, unique across tokens, for example `{tokenId}:{seq}` from `counters`.

> **Why:** wei passes the 64-bit integer limit above about 9.22 HYPE, and decimal strings compare as text ("9" sorts after "10"). The budget guard compares amounts inside the database (see section 5.5), so its counters must be Decimal128.

**Write rules.**
- No multi-document transactions. Correctness rests on four things instead:
  1. one writer per token: the agent that holds the token's lease (see section 13.2);
  2. unique keys, so a repeated write fails instead of counting twice;
  3. one conditional update on one document for every reservation (see section 5.5);
  4. recovery at start: every unsettled send is settled by receipt or nonce, then derived state is rebuilt from the append-only records (see section 4.3).
- These collections are append-only, never updated or deleted: `swaps`, `pool_events`, `counter_hits`, `module_scores`, `modes`, `treasury_ledger`, `budget_records`, `audit_logs` and `config_snapshots`. A correction is a new entry, for example an owner-approved `adjustment` in the ledger.
- Every write that follows a chain event is keyed by that event. Processing the same receipt twice changes nothing.

> **Note:** Version 1.0's records could not tie data to a token or fills to a module. Snapshots and positions had no token field, positions had no cost basis or module, and transactions had no link to intents. Version 2.0 adds `tokenId` to every document, a `module` field to every money record, a cost basis to every lot, and the intent's id to every transaction and ledger entry.

ELYMM today: one token per database (TOKEN); no collection carries a token key; no multi-document transactions (DEPLOY.md: any MONGODB_URI works).

### 13.1 Collections

"Forever" means no TTL index. SNAPSHOT_TTL_DAYS (7 days, Required) applies to `market_snapshots` and `metric_windows`. Both can be rebuilt from stored swaps.

**Registry and market data**

| Collection | Key fields | Written by | Retention |
|---|---|---|---|
| `tokens` | tokenId, chainId, pool id and key, contracts, launch, fee terms and route, verification, approval, status | Verification gate; owner commands | Forever |
| `wallets` | address, tokenId, role, botControlled, approvedUse, effectiveFrom, effectiveTo, addedBy, reason | Agent at start; owner commands | Forever |
| `swaps` | txHash, logIndex, tokenId, block, blockTime, trader, txFrom, recipient, attribution, side, amounts, hook fee, priceAfter | Ingest | Forever (SWAP_RETENTION_DAYS) |
| `pool_events` | txHash, logIndex, tokenId, kind, block, values | Ingest | Forever |
| `counter_hits` | tokenId, run, wallet, our txHash, their swap, kind, at | Counter-trader detector | Forever |
| `candles` | tokenId, run, minute, open, high, low, close, flows by class, source | Candle builder, each closed minute | Forever |
| `market_snapshots` | tokenId, at, block, mid, tick, liquidity, fee reads, stage, depth probe | Agent tick | 7 days |
| `metric_windows` | tokenId, run, minute; per window: organic and price metrics, complete | Metrics job, each minute | 7 days |
| `baselines` | tokenId, run, bucket, sample, valid; at refresh: median, MAD, base, ready | Metrics job, each 30 min | Forever |
| `market_context` | tokenId `portfolio`, at, tokens sampled, median 24 h change in HYPE | Supervisor (the agent before P2), every 15 min | Forever |
| `anomalies` (kept) | key, tokenId, type, severity, evidence, at, expiresAt (a filter, not a TTL) | Detectors | Forever |

- `tokens` is the token registry of section 6.1: the verified record, its hash, the owner's approval of that hash, and the status (pending, active, paused or retired). It also holds the token's budget shares and runtime limits. They sit outside the approved hash, so changing a limit does not void the approval.
- `wallets` is the wallet registry of section 7.1. Only owner commands add or end entries; at start the agent registers the addresses its configuration names. Entries are never deleted: ending one sets `effectiveTo`. A wallet that serves every token has the tokenId `portfolio`, and every registry wallet is non-organic for every token (see section 6.2). The hot wallet's row also keeps the nonce its sends started from (see section 11.5).
- `swaps` names each trader by Montra's rule and keeps the sender (`txFrom`), the Swapped recipient and the attribution path (see section 7.1). It does not store whether a swap is organic. That is decided at read time from `wallets` and `counter_hits`, so a late registry entry corrects the history: an entry with a past `effectiveFrom` rebuilds `candles`, `metric_windows` and `baselines` from that minute. Decisions already taken keep the inputs they stored.
- Swap and candle volumes are the pool-side quote amount, without the hook fee, as the Montra API reports them (Montra docs, 2026-12-03).
- `pool_events` keeps the pool's ModifyLiquidity logs and the hook and splitter events the agent reads: TotalFeeUpdated, FeeLocked, RecipientUpdated, ProtocolFeeUpdated and Rotated. The liquidity gate and Module A's decline-cause score use them (see sections 7.5 and 9.3).
- `counter_hits` keeps each counter-trader hit and each sandwich mark (see sections 7.1 and 11.2). The counter-trader set of any moment is derived from it, so a replay sees the set the agent saw.
- `candles`, `metric_windows` and `baselines` carry `run`, because counter-traders are detected against that run's own trades: paper trades in paper (see section 7.1). A shadow run reads the rows of the run it shadows. API candles used for backfill are stored with source `api` and never feed organic metrics (see section 7.2).
- `baselines` keeps every 30-min sample, valid or not, and each refresh's median, MAD and base (see section 7.4).
- `market_context` is new. The Montra API lists tokens only as they are now (`/api/tokens` has no time parameter). Module A's Montra-wide context (H11, see section 9.3) must therefore be recorded live from P1 on, or no replay can score it.
- `anomalies` keeps ELYMM's detector hits, such as a sandwich (see section 11.2). Its unique key gains `tokenId`. `expiresAt` ends the hit's effect on trading; the row itself stays.

**Decisions**

| Collection | Key fields | Written by | Retention |
|---|---|---|---|
| `decisions` | id, tokenId, run, module, at, outcome (wait reason or intentId), inputs, repeats | Modules, each tick | Forever |
| `module_scores` | tokenId, run, episodeId, minute, score version, scores, metrics, state change, vetoes, blocks, sizing, cost | Module A, each evaluation | Forever |
| `episodes` | episodeId, tokenId, run, state and history, H, t_H, trigger time, lows, flags, approval, tranches, value, exits, results, active | Module A; owner commands | Forever |
| `modes` | tokenId, run, kind, seq, from, to, causes, inputs, at | Module B mode check; risk engine; owner commands | Forever |

- `decisions` keeps every "no trade" result with its wait reason (see sections 8.4 and 8.5). A repeat of the same wait within 5 min increments `repeats` on the last row instead of adding a row. ELYMM drops such repeats today; Version 2.0 counts them. A trade signal always becomes an intent and is never dropped.
- `module_scores` is Module A's decision record, one row per evaluation (see section 9.6). Per metric it stores the value, the points, the input times and a reason code for any 0: band, missing or sample (see section 9.3). It also stores the cost record of section 9.5 (f, its block, Q_plan, i_buy, RTC, k and the floor) and the score version.
- `episodes` is the position record of section 9.9. `active` is true from CANDIDATE until the episode is CLOSED, REJECTED or EXPIRED. An ended episode's low and end time feed the re-entry rule (see section 9.2).
- `modes.kind` is `b_mode` (Module B's mode and its causes, see section 8.2) or `token_state` (RUNNING, REDUCE_ONLY, PAUSED or EMERGENCY and its triggers, see section 10.3). There is one row per change, with the metric values behind it. The token's `state` document holds the current values.

**Money path**

| Collection | Key fields | Written by | Retention |
|---|---|---|---|
| `intents` | intentId, tokenId, run, module, kind, side, signalKey, amount, quote, reason, checks, state, history | Modules or treasury create; executor advances | Forever |
| `module_budgets` | tokenId, run; per module: ceiling, costs, reserves, quantities; totals; open list | Treasury service | Live; rebuilt at start |
| `reservations` | reservationId, intentId, tokenId, run, module, amount or quantity, state, final amount, reason | Treasury service | Forever |
| `transactions` | intentId, kind, tokenId, run, from, nonce, bytes, txHash, attempts, status, block, gas, amounts | Executor; receipt poller | Forever |
| `treasury_ledger` | tokenId, run, seq, idempotency key, type, module, wallet, asset, amount, txHash, correlationId, lotId | Treasury service | Forever |
| `lots` | lotId, tokenId, run, module, episodeId, wallet, source, txHash, quantity, remaining, reserved, cost basis | Treasury service | Forever |
| `balances` | tokenId, run, block, expected and chain balances, differences, tolerance, nonce, ok | Reconciler, each tick | Last result |
| `budget_records` | tokenId, run, day, T, H, C, U, ceilings, f, settings hash | Daily recompute | Forever |

- **Intents.** Modules create trade intents. The treasury service creates collects and sweeps, with module none; they skip the reservation and the checks (see section 11.3). The core fields never change after creation: token, module, lot, side, amount, reason, the trigger candle and the latest-block quote. `state` is one of the 13 states of section 4.4, and `history` gains one item, with its time, at each change of state. Each change also writes an audit entry with the intent's correlation id (see section 4.4). The check names and results are stored on the intent.
- **signalKey** turns one signal into exactly one intent, for example `B:{minute}:{side}` for Module B, `A:{episodeId}:{tranche}:{slice}` for a Module A entry and `A:{episodeId}:sell:{minute}` for its sales. A restart that sees the same signal again hits the unique index. The signer also signs each intent once only (see section 11.4).

**module_budgets** is one live document per token and run, so the guard of section 5.5 checks every limit in one atomic update:

```
module_budgets { tokenId, run,
  A: { ceiling, openCost, lossToday, reserved, openQty, reservedQty },
  B: { ceiling, openCost, lossToday, reserved, openQty, reservedQty },
  reservedAll, hotHypeReconciled, portfolioBuyBlock,
  open: [ { reservationId, intentId, module, amount or qty, at } ] }
```

- The counters are Decimal128: whole wei, or raw token units for quantities.
- `hotHypeReconciled` comes from the last passed reconciliation (see section 5.8).
- `portfolioBuyBlock` is copied each tick from the shared `portfolio` document, and set while the supervisor's heartbeat is stale (see sections 4.3 and 6.3). The copy keeps one writer per document.
- The `open` list decides what is held. At start the counters are recomputed from the open lots, today's ledger and this list, so a crash between two writes loses nothing.
- **Reservations.** `reservations` records each hold from reserved to finalized or released, with the final amount and the reason, for the Treasury page and for replay. The ledger also books each hold and release as memo entries (see section 5.3). A Montra swap fills whole or reverts PartialFillRejected (Montra docs, 2026-12-03), so there is no partial-fill state.
- **Transactions.** One row per signed transaction, or per simulated fill in paper. This is the sends ledger that nonces come from (see section 11.5).
  - `kind`: swap, approve, distribute, collect, token_distribute or sweep.
  - `status`: signed, sent, mined, reverted, dropped or refused, as in ELYMM today. Paper rows are paper_filled or paper_reverted. Flags mark a maybe-sent send and a stuck one (see section 11.5).
  - The signed bytes are stored before the broadcast. A re-send of the same bytes adds to `attempts`; it never creates a row.
  - Every row records the block, gas used, effective gas price and gas cost once known, plus the signing quote, minOut, deadline, amounts in and out, and any revert reason. Approvals, collects and sweeps get the same fields as swaps.
- **Ledger entries.** One entry per asset movement, plus memo entries for holds and releases (see section 5.3).
  - `type` is one of the 13 types of section 5.3. `module` is A, B or none. `wallet` is hot or cold.
  - `amount` is a signed integer string in raw units. Memo entries change a budget, not a balance.
  - Trade entries also carry the trade's FeeAccrued fee and protocol part, for the self-rebate (see section 5.4).
  - The idempotency key is tokenId, txHash, logIndex, type, wallet and asset, plus the matched trade for a self_rebate part. An entry with no transaction (a memo, an adjustment, a move between tokens) uses its intent's or owner command's id in place of the txHash, and so does a paper entry. A receipt booked twice fails on the unique index.
  - A sale books one token entry and lists the lots it consumed.
  - `counterparty` is the other address. `actor` is the agent or the owner command's id.
- **correlationId** is the intentId for trades, collects and sweeps; `push:{txHash}:{logIndex}` for a holder-reward push; and the command id for an owner booking.
- **Lots.** A buy, or an owner deposit of tokens, opens one lot (see section 5.6). Its cost basis is the HYPE paid plus the buy's gas; the pool fee is inside the HYPE paid. At finalize a sale consumes the module's lots oldest first, within the episode for Module A. Module `owner` marks owner inventory, which nothing sells automatically; a global risk exit may sell any module lot. `wallet` says where the lot sits: the open lots in the hot wallet must add up to its token balance in the ledger. A lot with no transaction (a paper buy, an opening adjustment) uses its intent's or owner command's id in place of the txHash, as ledger entries do.
- **Balances.** The last reconciliation result per token and run (see section 5.8): the block, expected and chain balances of HYPE and the token, both differences, the tolerance and the nonce check. Expected is the sum of every ledger entry for the hot wallet, and a chain reading never overwrites it. A failure opens an incident.
- **Paper and real sends.** A paper run keeps its own ledger, budgets and lots under `run` paper, starting from PAPER_START_QUOTE (see section 14.2). Real collects and sweeps are booked under `live` even while swaps are on paper, so reconciliation always compares the real wallet with the live ledger.
- **budget_records** keeps one row per token, run and day: T, H, C and U at the pinned block, both ceilings, f and the settings hash (see section 5.2).

The flow below shows how one trade links its records. Every record carries `tokenId`, `run` and the intent's id.

```
module signal --> intents (signalKey; PROPOSED)
  --> module_budgets guard (open list) --> reservations
  --> checks and simulation (results on the intent)
  --> transactions (signed bytes, nonce, txHash, attempts)
  --> receipt --> treasury_ledger (idempotency key) --> lots
  --> module_budgets: finalize or release --> balances (reconcile)
each intent state change, owner command and config change --> audit_logs
```

**Control and audit**

| Collection | Key fields | Written by | Retention |
|---|---|---|---|
| `incidents` | incidentId, tokenId, kind, severity, effect, evidence, openedAt, closedAt, closedBy | Risk engine; reconciler; detectors; supervisor | Forever |
| `alerts` | alertId, tokenId, event, severity, correlationId, dedupeKey, attempts per route, deliveredAt, open | Agents insert; supervisor delivers | Forever |
| `audit_logs` | chain, seq, at, tokenId, actor, action, old, new, reason, correlationId, hash | Every process; insert only | Forever (AUDIT_RETENTION_DAYS) |
| `config_snapshots` | process, tokenId, startedAt, configHash, settings, gitCommit, diff | Each process at start | Forever |
| `route_proofs` | tokenId `portfolio`, host, kind, txHash, delay, date, commandId | Agent, on an owner command | Forever |
| `intel` (kept) | id, tokenId, at, the AI note and its spend; advisory only | AI notes job | Forever |
| `commands` (kept) | id, tokenId, type, args, actor, status, result | API writes; agent applies | Forever |
| `events` (kept) | seq, tokenId, at, type, text | Agent | 1 day; display feed only |
| `state`, `locks`, `counters` (kept) | `_id` names the token, for example `agent:{tokenId}` | Agent; supervisor | Current rows |

- `incidents.effect` is what the incident set: a token state (PAUSED, REDUCE_ONLY or EMERGENCY) or a Module B RISK cause. `closedBy` names the owner command where section 10.4 requires one. Opening and closing each also write an audit entry (see section 12.3).
- `alerts`: an agent inserts the alert; the supervisor delivers it and records each route's attempts (see section 12.1). While the supervisor's heartbeat is stale, the agent delivers its own critical alerts (see section 4.3). Repeats go by `dedupeKey`. Each delivery result is also audited.
- `audit_logs` follows section 12.3: insert only, no TTL, hash-chained, and the database users may only insert into it and read it. Each writer process keeps its own chain (`agent:{tokenId}`, `supervisor`, `api`), numbered by `seq`. The unique index on chain and seq stops a fork: a writer that loses a race re-reads the head and tries again. The daily summary carries each chain's head hash. `old` and `new` hold full values. `actor` is a key fingerprint, `agent`, `supervisor`, or `deploy` for settings changed between two starts.
- `config_snapshots` holds each process start's canonical settings, with secrets as fingerprints only, the git commit, the hash and the diff from that process's previous start. Each start also writes an audit entry with the hash and the diff (see section 12.3).
- `route_proofs` holds one row per send kind proven on a host (see section 11.6). The signer refuses a kind with no proof on the current host.
- `events` is a display feed. No rule reads it, and it is never evidence.
- `state`, `_id` `agent:{tokenId}`: the token state and its triggers; Module B's mode with its start, causes, SELL-OFF low and current dump (see section 8.9); Module A's armed flag; each run's loss baselines (day-start and peak capital, see section 10); the live switches; the ingest cursor; the last reconciled block; and the heartbeat with the RPC weight used (see section 6.3).
- `state`, `_id` `portfolio`: the active token list and the portfolio buy block (see section 6.3). `state`, `_id` `supervisor`: the supervisor's heartbeat.

**Version 1.0's records in Version 2.0.**

| Version 1.0 record | Version 2.0 |
|---|---|
| tokens_pools | `tokens`: fee terms, route, verification and approval of the record hash |
| market_snapshots | `market_snapshots`, `candles` and `metric_windows`, with organic fields |
| module_scores | `module_scores`: per-metric detail, score version and cost record |
| treasury_ledger | `treasury_ledger`: 13 types, signed amounts, idempotency key |
| module_budgets | `module_budgets` (live guard) and `budget_records` (daily) |
| trade_intents | `intents` and `reservations` |
| transactions | `transactions`: intent link, nonce, block and gas for every send |
| positions_inventory | `lots` and `balances`; LP positions wait for the gate (see section 11.6) |
| wallet_registry | `wallets`, plus `counter_hits` for detected counter-traders |
| audit_logs | `audit_logs` and `config_snapshots` |

### 13.2 Token keys and multi-token readiness

The first release runs one token (MAX_ACTIVE_TOKENS 1 token, Required). The data model is keyed per token already, so adding a token needs no schema change and no data migration.

**Rules.**
- Every document carries `tokenId`. Chain identities stay unique across all tokens (`swaps` and `pool_events` by txHash and logIndex, `transactions` by txHash), because a chain event belongs to one pool. Every other unique key starts with `tokenId`.
- Every repository function takes `tokenId` and `run` as required arguments and throws without them. A two-token test checks this (see section 14.1).
- One agent process per token (see section 4.3). Within a token, only the agent that holds the lease `agent:{tokenId}` writes the money path: intents, budgets, reservations, transactions, ledger, lots and balances.
- The operator API writes `commands` and the registries (`tokens`, `wallets`). The agent writes only the gate's results to `tokens` and, at start, its configured addresses to `wallets` (see section 13.1). It applies commands to everything else.
- The supervisor writes alert deliveries, its own incidents, `market_context` and the portfolio buy block. It acts on a token only through commands. An agent adds or removes its own token in the `portfolio` document; each such write is one atomic update.
- Each token has its own hot wallet, so nonces never mix. A wallet has at most one send in flight (see section 11.5).
- The cold reserve may be shared. A token's cold sub-account is the sum of that token's ledger entries for the cold wallet (see section 5.2).

**Unique and query indexes.**

| Collection | Unique keys | Main query index |
|---|---|---|
| `tokens` | `_id` = tokenId; poolId | status |
| `wallets` | address, tokenId, role, effectiveFrom | address, effectiveTo |
| `swaps`, `pool_events` | txHash, logIndex | tokenId, blockTime |
| `counter_hits` | tokenId, run, wallet, our txHash, kind | tokenId, run, at |
| `candles`, `metric_windows` | tokenId, run, minute | TTL on at (metric_windows only) |
| `market_snapshots` | none | tokenId, at; TTL on at |
| `baselines` | tokenId, run, bucket | none |
| `market_context` | tokenId, at | none |
| `anomalies` | tokenId, key | tokenId, expiresAt |
| `decisions` | id | tokenId, run, module, at |
| `module_scores` | tokenId, run, episodeId, minute | none |
| `episodes` | episodeId; tokenId and run where active is true | tokenId, run, state |
| `modes` | tokenId, run, kind, seq | tokenId, run, kind, at |
| `intents` | intentId; tokenId, run, signalKey where present | tokenId, run, state |
| `module_budgets` | tokenId, run | none |
| `reservations` | reservationId | tokenId, run, state |
| `transactions` | intentId, kind; txHash where present | tokenId, run, status; from, nonce |
| `treasury_ledger` | idempotency key; tokenId, run, seq | tokenId, run, at; correlationId |
| `lots` | lotId; tokenId, run, source txHash, module | tokenId, run, module, open |
| `balances` | tokenId, run | none |
| `budget_records` | tokenId, run, day | none |
| `incidents` | incidentId | tokenId, open |
| `alerts` | alertId; tokenId, dedupeKey where open is true | tokenId, at |
| `audit_logs` | chain, seq | tokenId, at; correlationId |
| `config_snapshots` | process, tokenId, startedAt | none |
| `route_proofs` | host, kind | none |
| `commands` | id | tokenId, status, id |

> **Rule:** The partial unique index on `episodes` (one row per token and run with `active` true) enforces A_MAX_OPEN_EPISODES (1 episode, Required) in the database, not only in code.

**Locks per token.**
- `locks`, `_id` `agent:{tokenId}`: owner and expiresAt, a 60 s lease renewed every tick. A second agent for the same token refuses to start while the lease is live. The supervisor holds `supervisor`; ELYMM's learner keeps `learner`.
- `counters` names include the token and run, for example `ledger:{tokenId}:{run}`.

**Adding a token later.** The steps are in section 6.4. In the data model they mean:
- a `tokens` row (status pending) and its `wallets` rows, written before its agent first starts;
- a new lease, `state` document, budget document and counters, all named by the new tokenId;
- nothing copied from another token: its swaps are backfilled from its own launch block (see section 7.2).

The unmerged ELYMM branch feat/self-serve (HEAD 18fe50c) gives each token its own database plus a control database. This model fits that layout too. Every document carries `tokenId`, so moving a token into its own database is a copy, not a redesign, as long as the portfolio documents stay in one shared place (see section 6.2).

ELYMM today: the lease id is the constant `agent`, so a second agent is refused whatever its token (src/db/lock.js). On feat/self-serve, the control database `inteliq_control` holds enrolments, deposits keyed by tx hash and treasury income; each token's rows live in `inteliq_t_{token}`.

### 13.3 ELYMM today and migration

ELYMM today: src/db/index.js. Snapshots expire after 7 days and events after 1 day (TTL indexes). Swaps are unique by txHash and logIndex and never expire. No collection has a token key.

| ELYMM collection | What it holds today | Version 2.0 | Change |
|---|---|---|---|
| swaps | Pool swaps; trader is the tx sender; no TTL | `swaps` | Add tokenId, txFrom, recipient, attribution |
| snapshots | Pool state each tick; 7-day TTL | `market_snapshots`, `metric_windows` | Add tokenId; 7 windows; organic fields |
| anomalies | Detector hits; expiresAt is a filter, not a TTL | `anomalies` (kept) | Add tokenId; a critical hit opens an incident |
| decisions | Waits and trades; repeats dropped within 5 min | `decisions`, `intents` | Add tokenId and module; count repeats |
| trades | One row per decision: block, gas, amounts | `transactions`, `treasury_ledger`, `lots` | Split; link by intentId |
| portfolio | One row per mode; text amounts and floats | `lots`, `module_budgets`, `balances`, ledger | Exact amounts; chain never overwrites |
| pnl_daily | Daily P&L per mode | Derived from the ledger | Recomputable view |
| funding | Funding cycles; running totals | `intents`, `transactions`, ledger | Book each step with block and gas |
| sends | Send steps per cycle | `transactions` | One row per signed transaction |
| commands | Operator commands | `commands` and `audit_logs` | Old and new values |
| events | Feed; 1-day TTL | `events` (kept) | Display only |
| state, locks | One agent document each | One per token | Split by tokenId |
| counters | Global sequences | `counters` (kept) | Token and run in the name |
| intel | AI notes | `intel` (kept) | Add tokenId; advisory only |
| strategies, learning_cycles | Band-strategy versions; learner | Kept for history | Not used by Modules A and B |
| corpus_swaps, corpus_tokens, corpus_launches | Research corpus | Kept | Shared calibration data (see section 14.2) |

**Gaps this closes** (ELYMM today):
- In live mode the wallet's balances overwrite the stored ones each tick, so a mismatch is absorbed. Version 2.0 compares and pauses (`balances`).
- Collect and transfer sends record no block and no gas. Version 2.0 records both for every send.
- The limits command stores only the new values, .env changes leave no trace, and a refused request is not logged. Version 2.0 stores old and new values, snapshots the configuration at each start and audits every refusal.
- Repeated waits are dropped, and events and snapshots expire, so history is lost. Version 2.0 counts repeats and keeps incidents, alerts and audit entries forever.
- P&L is kept in floating-point numbers. Version 2.0 derives it from raw ledger entries.

**Migration.**
1. Give Version 2.0 a new database. Never point it at a database that today's code writes to: those rows have no `tokenId`.
2. Create every index of section 13.2 at start. Creating them must be safe to repeat, as ELYMM's start-up is today.
3. Optional, for calibration: copy TFG's swaps and the corpus into the new database under their own tokenIds. Give TFG a `tokens` row with status `retired` and no approval, so no agent can trade it.
4. Nothing else carries over. The owner's token starts empty, and its swaps are backfilled from the launch block.
5. Coming from the interim option (see section 14.5): at the first start the owner books the hot wallet's holdings as opening balances. They are `adjustment` entries naming the interim, because the split between fees and capital is unknown. The tokens become a Module B lot at the interim's recorded average cost, up to Module B's ceiling; the rest becomes an owner lot. Reconciliation must pass before trading starts.

## 14. Testing, Replay and Delivery Plan

This section says how Version 2.0 is proven before and while it trades real HYPE: the tests (14.1), replay and paper trading (14.2), the build order (14.3), the rollout and the pilot (14.4), and what to run if the owner launches before Version 2.0 is built (14.5).

| Level | What it proves | Runs on | Gate |
|---|---|---|---|
| Unit | Each rule: fee math, windows, scores, modes, sizing, ledger math | Node test runner; fake chain, RPC and clock; in-memory MongoDB | Every commit |
| Integration | Whole ticks: signal to ledger, restart and recovery | ELYMM's agent harness and database spy | Every commit |
| On-chain | Each send kind works on Elysium | One live send per kind, at most 0.05 HYPE, with the owner's OK | P1, and after any route change |
| Replay | Rules over recorded markets and stress cases | Recorded swaps (see section 14.2) | P5 |
| Paper | Rules on live data with simulated fills | The live pool; no real swaps | P5, before live |
| Pilot | Real money under small caps and stop conditions | The owner's token | P7 |

ELYMM today: `npm test` runs Node's test runner (Node 22 or later) with network access blocked, against mongodb-memory-server. test/helpers has a fake chain, a fake RPC, a fake clock and a database spy. After the loop revert, 47 of 1,611 tests fail.

> **Rule:** Do not skip paper trading (Version 1.0, section 13.2). No module trades real HYPE until it has passed the replay gate and the paper gate (see section 14.2). This overrides the "live straight away" choice in ELYMM's unmerged feat/self-serve design.

> **Rule:** No automatic model adaptation in the live system (Version 1.0, section 13.2). Calibration changes settings only through owner-approved, audited changes. ELYMM's learner may report, but its automatic activation stays off (LEARN_AUTO_ALLOWED false; see section 10.4).

> **Note:** Replay and paper trading reveal weaknesses. They cannot promise future results. A module can lose some or all of its budget.

### 14.1 Test matrix

Each row is at least one automated test with the numbers shown. The examples assume a 3% pool, the register defaults and the pilot caps of section 14.4.

Boundary rule: every threshold in sections 5 to 12 also gets a pair of unit tests, one at the limit and one just past it. Every failure row of section 10.5 is a test case too. The matrix does not repeat them: it lists the Montra-specific cases first, then the cases that cross modules or that Version 1.0 named.

Version 1.0 also listed partial fills, order cancellation and liquidity removal. On Montra (Montra docs, 2026-12-03):
- a swap fills whole or reverts PartialFillRejected;
- a sent swap cannot be cancelled; after its deadline it reverts Expired;
- there is no transfer tax;
- the launch liquidity is locked, so only outside LPs can leave.

The matrix tests these cases as they really occur.

| Area | Case | Expected | See |
|---|---|---|---|
| Montra: anti-snipe | Buy signal 240 s after launch; buy fee 22.2% (99% falling over 300 s) | Buy refused (anti_snipe); Module B in RISK: no trades | 2.3, 7.6, 10.2 |
| Montra: anti-snipe | Buy fee back to 3% at 300 s | anti_snipe passes; RISK ends 5 min later; then WARMUP at 50% | 7.6, 8.2 |
| Montra: tier read | At start: record says 3%; feeBreakdown total reads 2% | Gate fails: agent does not start; alert | 6.1 |
| Montra: tier read | Hook owner lowers the protocol fee | Self-rebate follows each receipt's FeeAccrued; cost floor unchanged | 5.4, 9.5 |
| Montra: LP stage | Pool below the LP line | Creator part 2.6% of each own trade; PositionManager calls refused | 2.4, 5.4, 11.4 |
| Montra: LP stage | LP fee on: first trade 10 min in total past the line | Creator part 2.1% plus seed share; INFO alert; no RISK | 2.4, 5.4, 7.5 |
| Montra: self-rebate | Collect 0.5 HYPE after 10 HYPE of own trades below the line; hot slot 8,000 | self_rebate 0.208 HYPE; fee_collected_outside 0.292 HYPE; income 0.292 HYPE | 5.4 |
| Montra: self-rebate | Launch first buy of 10 HYPE | Its 0.26 HYPE creator part is self_rebate, module none; tokens never traded | 3.5, 5.4 |
| Montra: holder reward | RewardsPushed pays the hot wallet 0.03 HYPE | holder_reward entry; reconciliation passes; not income | 5.4, 5.8 |
| Montra: holder reward | A claimRewards() call from the hot wallet | Signer refuses; EMERGENCY; CRITICAL alert | 5.4, 11.4 |
| Montra: owner deposit | Owner assigns launch tokens costing 2 HYPE to Module B; ceiling 5 HYPE | owner_deposit (token, module B); Module B lot at 2 HYPE cost | 3.5, 5.6 |
| Montra: owner deposit | Same, but the cost exceeds available_B | Booking refused; the tokens stay unbooked: PAUSED as in the next row | 3.5, 5.6, 5.8 |
| Montra: owner deposit | 2 HYPE arrives in the hot wallet unbooked | PAUSED; incident; alert; resumes once the owner's booking is verified | 5.3, 5.8 |
| Montra: reconciliation | Expected 5 HYPE (tolerance 0.005 HYPE); chain 4.995, then 4.994 HYPE | Passes; then PAUSED, incident, CRITICAL alert | 5.8, 10.1 |
| Montra: reconciliation | Chain nonce one above the expected nonce | EMERGENCY; CRITICAL alert | 5.8, 11.5 |
| Montra: failed-tx limit | 3 failures (revert, refusal, maybe-sent) within 30 min | PAUSED; CRITICAL alert until the owner resumes | 10.1, 10.5 |
| Montra: failed-tx limit | 2 failures; or failures at 0, 16 and 31 min | No pause | 10.1 |
| Montra: failed-tx limit | HTTP 429 answers; one maybe-sent send re-sent 3 times | No failure; then one failure only | 10.1, 11.5 |
| Montra: outside trade | Our sell at t; buy signal at t + 299 s | Refused (opposite_side_gap, 300 s) | 8.8, 10.2 |
| Montra: outside trade | Buy at t + 301 s; in between only registry, counter-trader or 0.01 HYPE swaps | Refused (outside_trades_between) | 7.1, 10.2 |
| Montra: outside trade | Buy at t + 301 s after one 0.05 HYPE organic swap | Allowed, if all else passes | 10.2 |
| Montra: outside trade | Module B sells at t; Module A buys 301 s later; no outside swap | Refused: the rule spans modules | 9.10, 10.2 |
| Montra: SELL-OFF | Baseline 2 HYPE; 30-min organic net selling 6 HYPE; 4 net sellers; 3 red runs | SELL-OFF: Module B neither buys nor sells; Module A scores, buys nothing | 8.2, 8.3, 9.10 |
| Montra: SELL-OFF | Same flow from 3 net sellers; price 10% under the 30-min high | Not SELL-OFF | 8.2 |
| Montra: SELL-OFF | Price 20% under the 30-min high; imbalance −0.5 | SELL-OFF; ends once S1 and S2 fail and 30 min pass with no new low | 8.2 |
| Montra: young token | Age 2 h | Module B in WARMUP at 50%; Module A off | 7.6, 8.3 |
| Montra: young token | Age 12 h: 12 valid baseline samples | Baseline not ready: WARMUP; ready near 18 h | 7.4, 7.6 |
| Montra: young token | Age 23 h 59 min, then 24 h | Module A off; then on, pass mark 85, Timeframe × 100/90 | 9.7 |
| Montra: young token | Age 3 days; Timeframe 76 of 90 points | 84.4 points: WAIT, not ELIGIBLE | 9.7 |
| Montra: young token | Age 7 days | Full weights; pass mark 80 | 9.7 |
| Montra: severe | Dmax 50.1%; owner approves at 119 min | Tranche 1 only, once scores and checks pass; never tranche 2 | 9.2, 9.6 |
| Montra: severe | No answer by 120 min; approval sent at 121 min | REJECTED at 120 min; late approval refused and audited | 9.2, 10.4 |
| Montra: averaging down | Tranche 2 at 96.9%, then 97.0%, of the average entry | Refused; then allowed if all else passes | 9.8 |
| Montra: averaging down | Tranche 2 29 min after tranche 1's last fill | Refused (30 min minimum) | 9.8 |
| Montra: averaging down | Tranche 2 after a sale, invalidation or stop; any third tranche | Refused | 9.8 |
| Montra: exits | Sell quote reaches 1.5× the average entry; no organic buying | No sale until a green organic candle | 9.9 |
| Montra: exits | Green candle with 0.4 HYPE organic net buying | Slice at most 0.2 HYPE and 100 bps impact | 9.9 |
| Montra: exits | REDUCE_ONLY; 2 organic swaps in the last 30 min | No sale until outside buying returns | 9.9, 10.2 |
| Montra: quiet pool | No organic swap for 60 min | No intent from either module; volume_share would refuse one | 8.8, 10.2 |
| Montra: quiet pool | QUIET_BUYS or UNWIND set to true | Agent refuses to start | 8.1 |
| Market data | Pool read 31 s old | No new order on either side (stale_data) | 7.5, 10.2 |
| Market data | No good read for 301 s | RISK; WARNING alert | 7.5, 10.5 |
| Market data | Swap ingest 31 s behind the read block | All trades blocked, not only logged | 7.5 |
| Market data | Same swap log ingested twice | One row | 13.2 |
| Market data | Swap through another router | Trader is the wallet the token moved to; txFrom kept | 7.1 |
| Market data | Ingest misses a block range | Backfilled; affected windows incomplete until then | 7.2, 7.5 |
| Market data | RPC mid and API price 3.1% apart for 119 s, then 121 s | Nothing; then RISK and WARNING | 7.5 |
| Market data | Funder wallet registered with a past start | Candles, windows and baselines rebuilt from that minute | 7.4, 13.1 |
| Module A | Drawdown from the 24 h high: 29.9%, 30.0%, 50.0%, 50.1% | None; candidate; candidate; candidate flagged severe | 9.2 |
| Module A | HYPE/USD falls 30%; token price in HYPE flat | No candidate | 9.2 |
| Module A | Our sells are 11% of all sells since the high | No candidate (A_OWN_SELL_MAX_PCT 10%) | 9.2 |
| Module A | Both scores 80, S5 and S6 held; Health 79; Timeframe 64 | ELIGIBLE; WAIT; REJECTED | 9.6 |
| Module A | One metric's input missing | That metric scores 0, reason missing | 9.3 |
| Module A | Another decline while an episode is open | No second episode (unique index) | 9.1, 13.2 |
| Module A | Episode ended; new 30% fall 2 h later, no lower low | No candidate until 6 h after the end | 9.2 |
| Timeframes | 1 h higher low of 4% against a 6.5% round trip | S4 scores 15 (held), not 25 | 9.4, 9.5 |
| Timeframes | Higher low in S4, then a new low in S5 | S5 fails: no buy that minute, whatever the total | 9.4 |
| Timeframes | A price window with a 51% data gap | Window incomplete: NULL; no order reads it | 7.5 |
| Timeframes | One outside 5 HYPE buy in a quiet hour | Imbalance NULL: no HIGH; H5 scores 0 | 7.3, 8.2, 9.3 |
| Timeframes | Module B bought during the fall | Its lifts removed from p_out: no false higher low | 9.4 |
| Module B | Outside selling, no outside buying | Buys by rule; no sells | 8.4, 8.5 |
| Module B | Organic volume 2.0× baseline; absolute imbalance 0.2 | HIGH: no buys; sells into buying | 8.2, 8.3 |
| Module B | 2 qualifying swaps in 30 min | LOW: buys at half share; sells only at s_B ≥ 60% | 8.2, 8.3 |
| Module B | Only registry wallets traded for 30 min | No organic flow: LOW; no trades | 7.3, 8.2 |
| Module B | Balanced organic flow near the baseline | NORMAL: both sides by rule | 8.2 |
| Module B | Inputs say NORMAL 2 min after entering LOW | Stays LOW until 5 min; RISK would apply at once | 8.2 |
| Module B | Red run with 0.4 HYPE organic net selling | No trade (below_min_flow) | 8.4 |
| Module B | Red run made by our own sale | No buy (own_move) | 8.4 |
| Module B | Sale quote under the registry buy VWAP; s_B 40%, then 60% | Wait below_last_buy; then the floor is waived | 8.5 |
| Module B | Module B ceiling 5 HYPE | Per trade 1 HYPE; per dump 1.5 HYPE; 2.5 HYPE net in 24 h | 8.7 |
| Liquidity | Outside-LP liquidity falls 25% in 15 min, with a removal log | Reduce-only RISK: no buys; sells into buying | 7.5 |
| Liquidity | Same fall from a price move, no removal log | No RISK | 7.5 |
| Execution | Quoted impact 101 bps | Refused (price_impact); checks never resize | 10.2 |
| Execution | Sale's gas estimate reverts | Intent refused and released; one failure | 10.5, 11.3 |
| Execution | Sale with a short allowance | Exact-amount approve first, as its own send | 11.3 |
| Execution | Swap mined after its deadline | Reverts Expired; gas is the module's loss; one failure; released | 4.4, 5.5 |
| Execution | RPC answers maybe-sent | Same bytes only; no new send until receipt or nonce settles it | 11.5 |
| Execution | One outside wallet buys before and sells after our buy, within 5 s; each leg 0.05 HYPE | Sandwich: PAUSED; CRITICAL; state manipulated for 60 min; wallet a counter-trader for 360 min | 7.1, 10.5, 11.2 |
| Execution | Median shortfall 30 bps over the last 10 trades | WARNING (FILL_SHORTFALL_ALERT_BPS 25 bps) | 11.2 |
| Execution | The tip lookup fails | Tip stays TIP_GWEI 0, never a library default | 11.2 |
| Execution | New send host; proof send lands about 9 s after sending | Inbox-like delay: host not used | 11.6 |
| Execution | Send kind not yet proven on the current host | Signer refuses that kind there | 11.6 |
| Execution | Signed transaction differs from its intent | Signer refuses; EMERGENCY; CRITICAL alert | 11.4 |
| Treasury | Two intents race for the last 1 HYPE of budget | One reserves; the other is REFUSED | 5.5 |
| Treasury | Collect receipt processed twice | One set of entries | 5.3 |
| Treasury | Restart with a sent, unsettled swap; and with an unsigned intent | Held until settled; released | 4.3, 4.4 |
| Treasury | Treasury value 40 HYPE at 00:00 UTC | A ceiling 10 HYPE; B 5 HYPE (6, capped); hot cap 15.1 HYPE | 5.2, 5.9 |
| Treasury | Recompute due while a send is unsettled | Waits; yesterday's ceilings stay | 5.2 |
| Treasury | Hot HYPE 0.15 HYPE above hot_required; then 0.05 HYPE above | Sweep to cold, less its own gas; then no sweep | 5.2 |
| Treasury | A buy would leave under 0.1 HYPE for gas | Refused at reservation | 5.5 |
| Treasury | Ceiling falls below the module's open cost | No new buys; no forced sale | 5.2 |
| Treasury | Sweep, top-up, collect or holder push | Trading P&L unchanged; both loss baselines move by the amount | 5.7, 10 |
| Treasury | HYPE/USD moves 20% | No decision, limit or budget changes | 5.1 |
| Security | API call without a valid key | HTTP 401; audit entry with source address; WARNING | 10.4, 12.3 |
| Security | API sets MAX_IMPACT_BPS to 250 | Refused (ceiling 200 bps); audit entry | 10.1, 10.4 |
| Security | HARD_MAX_IMPACT_BPS set to 300 bps in .env | CRITICAL alert at every start; shown in red | 10.1 |
| Security | Transfer to any address but the cold reserve | Signer refuses; EMERGENCY; CRITICAL alert | 10.3, 11.4 |
| Security | Same signal handled twice after a restart | One intent; one signature | 11.4, 13.1 |
| Security | Update or delete on audit_logs; or one entry edited | Refused; the History page shows the broken chain | 12.3 |
| Security | A retired name (CANDLE_BUY_SHARE_PCT) or an out-of-range value | Agent refuses to start | 8.10, 15 |
| Security | Raw TRADING_PRIVATE_KEY with a live switch on | Agent refuses to start | 11.4 |
| Security | API process started | Loads no key; cannot read the keystore passphrase | 11.4 |
| Security | Logs, alerts, events and config snapshots | No secret value; fingerprints only | 11.4, 12.3 |
| Recovery | RPC unreachable | Trades skipped after 30 s; RISK and WARNING at 300 s | 10.5 |
| Recovery | Process restart | Open sends settled, unsigned intents released, reconciled; then new intents | 4.3 |
| Recovery | Restart during SELL-OFF | Mode, episode low and dump restored; RISK until the 30-min window is covered | 8.9 |
| Recovery | Ledger and chain balance differ at start | PAUSED until booked and resumed | 5.8 |
| Multi-token | Two tokens in one database, database spy on | Every query names tokenId; no cross-token access except the portfolio reads of section 6.3 | 6.2, 6.3, 13.2 |
| Multi-token | Second agent for the same token | Refused while the 60 s lease is live | 4.3, 13.2 |
| Multi-token | A second token while MAX_ACTIVE_TOKENS is 1 | Agent refuses to start; alert | 6.3 |
| Multi-token | Token not verified, or its record hash differs from the approved one | No start; or status paused and alert | 6.1 |
| Multi-token | RPC answers a chain id other than 99901 | Refuses to start; EMERGENCY; CRITICAL alert | 6.1, 11.6 |
| Multi-token | All hot wallets together above PORTFOLIO_MAX_HOT_HYPE | Buy block in every token; sales go on | 6.3 |
| Multi-token | Supervisor heartbeat older than AGENT_STALE_SEC | No new buys in any agent; sales go on | 4.3 |
| Multi-token | An agent's global settings hash differs from the supervisor's | Agent refuses to start; alert | 4.3 |

ELYMM today: `npm run check` compares both RPC endpoints' chain ids with 99901, but the agent does not check at start.

### 14.2 Replay and paper trading

**Terms.**
- Replay runs the rules over recorded swaps, faster than real time, with a model of our own trades' price impact.
- Paper runs the rules on the live market. It prices each simulated fill from the real pool but sends nothing.
- Shadow runs a second set of settings on paper beside the live or paper run, in rows of its own (`run` is `shadow:{versionId}`).

ELYMM today: replay (src/learn/replay), its stress cases (thin, selloff, abnormal), shadow (src/agent/shadow.js) and paper fills (src/exec/paper.js) exist. But replay and shadow decide with the retired band strategy, not the candle strategy that runs live. The same-code test fails after the revert. Since commit 8650f00 the volume_share, net_buy and opposite_side_gap checks pass everywhere, the replay included. A replay pays no gas.

**What to build (P5).**

| Need | Requirement | Status |
|---|---|---|
| Same code | Replay, shadow and paper call the live tick's Module A and B functions | Required |
| Same-code test | Per module: the live tick and a replay of one recorded market decide identically | Required |
| All checks | Every check of section 10.2 runs in replay, the three restored ones included | Required |
| Gas | Replayed sends pay gas at the recorded base fee | Required |
| Organic flow | Registry entries and counter-trader hits applied by their times | Required |
| Missing inputs | An input replay cannot rebuild scores 0 and is named in the report | Required |
| Own impact | Our impact stays in the pool and decays over 10 min, as today | Proposed |
| Stress | The new stress kinds below, beside thin, selloff and abnormal | Proposed |
| Option to test | A same-side cap like frontrun_guard's (see section 11.2) | Proposed |

A swap costs about 0.00007 to 0.00014 HYPE in gas (measured 2026-11-27).

Replay also measures what other sections leave to it: the volume that fast round trips add (see section 7.1), false price-agreement alarms on fast tokens (see section 7.5), and Module A's real exit time when both modules sell into the same candles (see section 9.10).

**New stress kinds** (Proposed).

| Kind | What the replay injects | What it tests |
|---|---|---|
| severe | A 60% fall from the 24 h high within 2 h | SEVERE goes to the owner; no automatic entry |
| bleed | A 2% fall every hour for 24 h, few sellers | No averaging down; invalidation; cost floor |
| broad_selloff | 10 or more sellers dumping over 30 min | SELL-OFF stops Module B; Module A buys only after it |
| quiet | No outside swap for 6 h | No trade by any module |
| launch | The first 24 h after launch, anti-snipe window included | Age ladder; RISK in the window; WARMUP; baseline |
| lp_exit | Outside liquidity removed: 30% within 10 min | Reduce-only RISK: no buys |

**Limits of replay and paper.**
- Replay keeps outside trades as they happened. It cannot show how others, such as counter-traders, would have reacted to our trades. The pilot measures that.
- Paper fills do not move the pool, so a run of paper trades looks cheaper than real trades. The replay's impact model corrects for this, and the paper gate checks that model against paper fills.
- Montra-wide context cannot be rebuilt for the past (see section 13.1). Replays of periods before P1 score it 0, so Module A passes less often there than it will live.

**Calibration data.**

| Source | Content | Use | Limit |
|---|---|---|---|
| TFG swaps (ELYMM) | Every TFG swap since ELYMM started, ours marked | Module B rules; counter-traders; impact model | One token; Version 2.0 never trades it |
| ELYMM corpus | 8 tokens with 50 or more swaps a day, over a 30-day window | Both modules across tokens | Active tokens only |
| Launch set | Swaps from the first block of 10 or more launches | Age ladder; WARMUP; baseline readiness | Needs a backfill job |
| Montra API | Candles 1m to 1d (up to 2,000 a request), trades, pool events | Backfill; the 7-day segment; fee and recipient events | Token lists only as of now |
| `market_context` | Montra-wide context, recorded from P1 | Decline-cause score | Empty before P1 |
| The owner's token | Its own swaps from launch | Final calibration; paper | Short history at first |
| Research measurements | Block rate, gas, API lag, tip ordering | Model inputs | One point in time (2026-11-27) |

**Calibration method.**
1. Split each token's history by time. The newest 30% is validation and the rest is training, as in ELYMM's learner.
2. Tune only Proposed values. Required values are fixed, and Owner decisions stay the owner's.
3. Module A's score bands are versioned constants, not settings. A band change is a new score version and must pass the replay gate like any value (see section 9.3).
4. Keep a value only if it passes the replay gate on both training and validation. When two values tie, keep the more cautious one.
5. The owner approves each change. It is applied through .env or the operator API and audited (see section 15). After any change, run the replay gate again.

**Replay gate** (each module, over the calibration data).

| Measure | Threshold | Status |
|---|---|---|
| Same decisions as the live code (same-code test) | 100% | Required |
| Breaches: self-trade, quiet-pool trade, anti-snipe buy, wrong-lot sale, cap exceeded | 0 | Required |
| SEVERE episodes routed to the owner | 100% | Required |
| Every stress kind | 0 breaches; losses within the module ceiling | Required |
| Coverage | 30 days or more, 8 tokens or more, 10 launches from their first swap | Proposed |
| Module A sample | 20 or more declines of 30% or more | Proposed |
| Module B cost (fees, gas, loss at liquidation value) | Median 7-day cost at most 20% of its ceiling | Proposed |
| Module B absorption | Buys 10% to 30% of qualifying outside selling | Proposed |
| Drawdown stops | At most 1 in 30 days | Proposed |
| Module B mode changes | At most 4 an hour, in 95% of hours | Proposed |
| Module A outcomes | At most 40% of opened episodes STOPPED or INVALIDATED; median episode −10% or better | Proposed |

**Paper gate** (before any live swap).

| Measure | Threshold | Status |
|---|---|---|
| Duration | Module B 72 h or more; Module A 7 days or more | Proposed |
| Breaches | 0 | Required |
| Records complete: each intent with its reservation, transaction, ledger and audit entries | 100% | Required |
| Alerts: a test alert and every incident's alert delivered | 100% | Required |
| Unexplained reconciliation mismatches | 0 | Required |
| Data-gate RISK events | At most 2 a day on average | Proposed |
| Replay pricing error against paper fills (median of 20 or more fills) | At most 25 bps | Proposed |

The pricing-error test exists in ELYMM today (LEARN_MAX_MODEL_ERROR_BPS, 25 bps, on at least 20 paper fills).

**Paper settings.** A paper run keeps its own ledger, budgets and lots (see section 13.1).

| Setting | Value | Status |
|---|---|---|
| PAPER_START_QUOTE | The live hot cap, for example 15.1 HYPE | Owner decision |
| PAPER_START_TOKEN | Module B's assigned launch tokens, else 0 | Owner decision |
| PAPER_LATENCY_SEC | 3 s: fills priced at the first block 3 s or more after the decision | Proposed |
| LIVE_SWAPS_ALLOWED | false | Owner decision |
| LIVE_FUNDING_ALLOWED | May be true: collects and sweeps then run on chain, booked under `live` | Owner decision |

ELYMM today: PAPER_START_QUOTE is required with no default; PAPER_START_TOKEN defaults to 0; PAPER_LATENCY_SEC defaults to 3 s.

### 14.3 Delivery phases

| Phase | Content | Effort | ELYMM today | Done when |
|---|---|---|---|---|
| P0 | Restore opposite_side_gap (120 s floor), volume_share, net_buy; green the suite; fix doc drift | 2–3 days | Loop reverted (14d0430); 47 of 1,611 tests fail | Suite green; all three checks in ORDER |
| P1 | Registries; organic metrics; 7 windows with backfill; data gates; `market_context`; launch prep; send proofs | ~1.5 weeks | One token; no registry; 4 windows; no Montra API use | Metrics match a hand-checked sample; each send kind proven |
| P2 | Ledger, budgets, reservations, reconciliation, alerts (Telegram, webhook), audit log, config snapshots, supervisor | ~2 weeks | Running totals; balances overwritten; no alerts | Receipts reconcile to the wei; a forced mismatch pauses and alerts |
| P3 | Module B: the candle strategy, bounded, with modes, band, caps and minimum flow | ~2 weeks | Candle strategy without modes or module caps | Module B rows of section 14.1 and its same-code test pass |
| P4 | Module A: windows, scores, episodes, staged entry, exits, SEVERE approval | ~3 weeks | Nothing | Module A rows of section 14.1 and its same-code test pass |
| P5 | Replay and paper for both modules; calibration on recorded swaps | ~1.5 weeks | Replay and shadow run the band strategy | Replay and paper gates pass |
| P6 | Dashboard pages: Overview, Module A, Module B, Treasury, Risk Center, Protection Center, History | ~1 week, can overlap | Dashboard predates the candle strategy | Each page reads the section 13 records |
| P7 | Independent security review, signer separation included; capped pilot on the owner's token | — | Live TFG run is not a capped pilot (reported) | No open critical or high finding; pilot exit met |
| Later | Liquidity provision, after the gate of section 11.6 | Not scheduled | feat/stage-3 has paper LP bands | Gate passed; its own specification |
| Later | More tokens: supervisor at scale, per-token routes | Not scheduled | feat/self-serve (18fe50c) | Two paper agents on one database stay apart (see section 6.4) |

- **Total.** About 10–11 weeks, so 2–3 months.
- **Minimum to launch with Version 2.0 behaviour.** P0 + P1 + P2 core + P3, about 5–6 weeks. P2 core is the ledger, reservations, reconciliation, alerts and the audit log; the USD display and reports can follow.
- **P0 drift.** .env.example, the README and the API docs still give limit values that differ from the code. P0 makes them match.
- **P1 checks.** Each is one call or one measurement:
  - whether `sort=volume` ranks tokens by 24 h volume, and how the HYPE quote is written in the quote filter (see section 9.3);
  - how far back the Montra API serves 1-minute candles (see section 7.2);
  - each agent's RPC weight a minute, and the weight of one receipt read (see sections 6.3 and 7.2);
  - one small live send of each kind on the allowlist, with the owner's OK, because the operator's own non-swap sends on the 2026-12-03 route are untested (research 2026-11-27; see section 11.6).
- **Order.** P1 comes before P2, because the ledger needs the registries. P3 needs P1 and P2 core. P4 needs the P1 windows. Each module's replay port starts with the module, so its same-code test exists from day one; P5 adds calibration. P6 runs beside P3 to P5.
- **Module A timing.** At this pace Module A is ready about 4 to 5 weeks after a launch at the minimum. The owner's token is then older than 7 days, so the full pass mark (80 points) applies from Module A's first day. The young-token rules matter for later tokens.

**Liquidity provision (the first Later row).** Section 3.2 gives the fee economics and section 11.6 the gate. Before liquidity provision gets its own specification, Version 2.0 must show:
- Income: none below the LP line. Past it, on 3%, the LP fee is 0.5% of each trade, shared by in-range liquidity (see section 2.4).
- Risk: a range is at least 2.02% wide, and on the tokens measured the price crossed such a band within 15 s in 30% to 47% of samples (measured 2026-11-27; see section 11.6). Out of range, a position earns nothing and holds the side the price left behind.
- Replay first: past-the-line pools with a modelled band, comparing fee income with that inventory loss and with gas.
- Tests then: every PositionManager call refused while LP_ENABLED is false; one mint and burn proven live with the owner's OK; LP fees booked as a ledger type of their own, never as creator-fee income.

### 14.4 Rollout by token age and pilot stop conditions

**Rollout.** Live trading follows the token's age (see section 7.6) and the gates of section 14.2.

| Stage | Module B | Module A | Caps |
|---|---|---|---|
| Before launch | Option 1: paper on another HYPE-quoted pool, 72 h or more | Replay only | — |
| Anti-snipe window (LAUNCH_ANTI_SNIPE_WINDOW_SEC 300 s, Owner decision) | RISK: no trades | Off | — |
| Window over; baseline not ready (about 18 h) | WARMUP: 50% of shares and caps | Off | Pilot |
| Baseline ready, up to 24 h | Modes of section 8.2 | Off | Pilot |
| 24 h to 7 days | Modes | Paper only; pass mark 85 | Pilot |
| 7 days or older | Modes | Live after 7 days of paper | Pilot, then raised in steps |

When Module B's paper run happens is an Owner decision:
- Option 1: paper Module B for 72 h on another active HYPE-quoted pool before launch, and go live when the anti-snipe window ends. The bot can then answer the first hours' selling.
- Option 2: launch, paper on the owner's token for 72 h, then go live. The evidence is about this token, but the first 3 days get no support.

> **Rule:** Option 1's paper agent runs on a token that is registered but never approved. Both live switches stay false, the signer has no allowlist for it, and steps 9 and 10 of the verification gate (fee route and wallets) are skipped (see section 6.1). Its records serve calibration only.

**Pilot caps** (Owner decision; the register's pilot suggestions): MAX_TRADE_QUOTE 1 HYPE; A_CEILING_MAX_HYPE 10 HYPE; B_CEILING_MAX_HYPE 5 HYPE; PORTFOLIO_MAX_HOT_HYPE 20 HYPE. At the opening, a 100 bps impact cap already limits a trade to about 0.42 HYPE (computed), so early trade sizes are set by pool depth.

**Pilot stop conditions.** The invariants are: no self-trade without an outside trade in between, no trade in a quiet pool, no buy during anti-snipe, no sale of another module's lot, no ceiling or cap exceeded, and no transfer except to the cold reserve. The agent tests each finalized intent's records against them with the replay gate's breach test (see section 14.2). The conditions below apply from the first live swap until the owner signs the pilot exit; section 10's rules apply throughout. The agent takes each action automatically and alerts, except where a row names the owner. After any stop below, trading resumes only after an owner review. The review and the resume are audited.

| Condition | Action | Status |
|---|---|---|
| Any invariant breach in live trading | EMERGENCY | Required |
| Reconciliation mismatch above tolerance | PAUSED until booked and resumed | Required |
| FAILED_TX_LIMIT reached (3 failures in 30 min) | PAUSED; CRITICAL alert | Required |
| MAX_DRAWDOWN_PCT reached | REDUCE_ONLY; pilot review before clearing | Required |
| MAX_DAILY_LOSS_PCT reached twice in 7 days | PAUSED; pilot review | Proposed |
| Our trade sandwiched | PAUSED; pilot review | Required |
| A counter-trader marked against our trades | Pilot review; trading continues | Proposed |
| Fill shortfall alert twice in 24 h | PAUSED; pilot review | Proposed |
| No alert route delivers the daily summary or an alert, after the retries of section 12.1 | PAUSED until a route works | Proposed |
| Verification gate fails; the pool's fee is lowered or locked; or the owner finds that Montra's docs changed the send route or its rules (see section 3.6) | PAUSED; re-verify | Required |
| Data-gate RISK more than twice a day | Review the gates; no pause | Proposed |

**Pilot exit and scale-up** (Proposed).
- The pilot lasts at least 14 days and at least 30 live trades.
- Exit needs no open stop condition, no invariant breach, no unexplained mismatch, every alert delivered, and the owner's sign-off in the audit log.
- Caps then rise in steps: each step at most 2× the previous cap, at most one step per 7 days, each one an audited owner change.

### 14.5 Interim option

If the owner launches before Version 2.0 is built, run today's ELYMM candle strategy on the new token with the settings below. It needs P0's code work (the three checks restored, with a 120 s floor for OPPOSITE_SIDE_GAP_SEC). The rest is configuration: days of work, not weeks.

The interim agent runs today's code, so it uses today's names. Where the register renames a setting, the Version 2.0 name is in brackets.

| Setting (today's name) | Interim value | Why |
|---|---|---|
| MONGODB_DB | A new database, not TFG's | Today's rows carry no token key |
| STRATEGY_MODE | candle | The strategy Module B is built from |
| QUIET_BUYS, UNWIND | false | No trading in a quiet pool; no buy-back loop |
| SUPPORT_MODE_ALLOWED, CANDLE_BUY_FULL_SIZE | false | No overlay; market state may shrink dip buys |
| OPPOSITE_SIDE_GAP_SEC | 300 s | Restored check; 120 s floor in code |
| MAX_TRADE_PCT, MAX_IMPACT_BPS, MAX_WINDOW_MOVE_BPS | 5%, 100 bps, 300 bps | Register defaults |
| MAX_VOLUME_SHARE_PCT, MAX_NET_BUY_PCT_24H | 20%, 20% | Restored checks |
| MIN_TRADE_GAP_SEC, MAX_TRADES_PER_HOUR | 60 s, 20 trades | Register defaults |
| MAX_DAILY_LOSS_PCT, MAX_DRAWDOWN_PCT | 5%, 15% | Finite loss limits |
| MAX_TRADE_QUOTE | 1 HYPE | Small caps |
| CANDLE_BUY_SHARE_PCT [B_BUY_SHARE_PCT] | 25% | Register value |
| CANDLE_SELL_SHARE_PCT, CANDLE_HEAVY_SELL_SHARE_PCT [B_SELL_SHARE_PCT, B_HEAVY_SELL_SHARE_PCT] | 25%, 50% | Register values |
| CANDLE_MAX_TOKEN_PCT, CANDLE_HEAVY_TOKEN_PCT [B_BAND_MAX_PCT] | 60%, 60% | Buys stop and heavy sells start at 60% |
| FUNDING_MODE, SPLITTER, FUNDING_AI_PCT | splitter; the token's splitter; 100% | Collect the hot wallet's slot |
| LIVE_FUNDING_ALLOWED | true | Fees reach the hot wallet |
| AI_MAX_CAPITAL_QUOTE | B ceiling plus gas reserve (no Module A), for example 5.1 HYPE | Capital above it is swept |
| OWNER_ADDRESS | The cold reserve's address | Today's sweep destination, so the excess goes to cold |
| GAS_RESERVE_HYPE, MIN_TRADE_QUOTE, SIZE_TO_DEPTH | 0.1 HYPE, 0.05 HYPE, true | Register values |
| LIVE_SWAPS_ALLOWED | false for 72 h of paper, then true | Paper first |
| Every other name that exists today | Its register value (see section 15) | Start from the register |

> **Rule:** Build the interim .env from this table and the register. Never copy another agent's .env: the live TFG agent reportedly runs much looser values (unverified).

**What the interim lacks.**
- A ledger. P&L comes from wallet value in floating-point numbers. ELYMM books its own collects and sweeps, and they move both loss baselines. Manual top-ups, owner withdrawals and holder-reward pushes are not booked, so they count as trading gains or losses: a withdrawal can trip a loss limit, and a top-up can hide a loss.
- Module budgets and reservations. The cap counts the whole wallet, tokens included, so a token rally can sweep out the HYPE needed for the next dip.
- Reconciliation and alerts. Nothing pauses on a balance mismatch, and nobody is told. The owner must watch the dashboard.
- Registry-based organic metrics. Only the bot's own swaps and detected counter-traders are excluded. Trades by the owner or a funder count as outside flow and make the bot react, so the owner must not trade the token by hand.
- Modes (SELL-OFF, LOW, HIGH, WARMUP), the band minimum, the per-dump and 24 h module caps, and the minimum flow.
- The outside-trade rule (OUTSIDE_TRADES_BETWEEN). The 300 s gap and the candle strategy's need for outside flow only approximate it.
- Sandwich detection over a time window (today: same block only), the shortfall alert, the failed-tx limit, the price-source check, and an ingest stall that blocks trading (today: a log line).
- Loss limits as REDUCE_ONLY. Today the daily limit pauses everything until 00:00 UTC, and the drawdown limit stops everything until the owner clears it.
- Module A, and replay or shadow of the candle strategy.

Moving from the interim to Version 2.0: see section 13.3, migration step 5.

## 15. Settings Register

The register lists every setting Version 2.0 uses, in one table per area: Launch, Treasury, Module B, Module A, Risk, Execution, Data and Multi-token. Each row gives the setting's exact name, what it does, its default, its range or ceiling, its status tag and who may change it. The rule behind each setting is written in its section; read it there.

**How to read a row.**
- Setting: the exact environment name. Where ELYMM already has the concept, the name is ELYMM's. New module settings start with A_ or B_.
- Default: the value used when the name is not set. "None (owner sets)" means there is no default; where a rule needs the value, the agent refuses to start without it. A "pilot suggestion" is the starting value for the pilot of section 14.4.
- Range or ceiling: the agent refuses to start with a value outside it. A HARD_ name in this column is the hard ceiling: the operator API can never pass it, and only .env sets it. A HARD_ value above the register's ceiling raises a CRITICAL alert at every start and shows red in the Risk Center (see section 10.1).
- Status: the status tag, then who may change the setting (both below).
- Units: HYPE amounts are read as decimals and kept as wei (18 decimals); 1 bps is 0.01%; a percentage is of the base its meaning names.
- Some values are derived, not set: the daily ceilings and the hot cap (A ceiling + B ceiling + GAS_RESERVE_HYPE; see section 5.2).

**Where values live.** Most settings are per token: each agent may hold its own value, from .env or from its pm2 entry, which .env does not override (see section 4.3). Server-wide settings, such as CHAIN_ID, REGISTRY, MONTRA_RPC_URL, READ_RPC_URL, TIP_GWEI and the alert routes, must be identical in every agent. Each agent logs a hash of its global settings at start; if it differs from the supervisor's, the agent refuses to start and alerts (see section 4.3). MAX_ACTIVE_TOKENS and PORTFOLIO_MAX_HOT_HYPE apply to all tokens together.

**Status tags.**
- **Required:** a safety invariant or a value this design fixes. Changing it is a design change: a new version of this document, owner approval and a code review.
- **Proposed:** a starting value. Calibrate it by replay and paper (see section 14.2), then confirm it in the pilot. A change needs owner approval and is audited.
- **Owner decision:** HYPE amounts, addresses, launch terms, budgets and go-live switches. The owner sets them; this document only suggests.

**Who may change what.**
- **Owner (operator API):** the 11 runtime limits that ELYMM already serves through its operator API (MAX_TRADE_PCT, MAX_TRADE_QUOTE, MAX_IMPACT_BPS, MAX_WINDOW_MOVE_BPS, MAX_VOLUME_SHARE_PCT, MAX_NET_BUY_PCT_24H, OPPOSITE_SIDE_GAP_SEC, MIN_TRADE_GAP_SEC, MAX_TRADES_PER_HOUR, MAX_DAILY_LOSS_PCT, MAX_DRAWDOWN_PCT), the budget shares A_CEILING_PCT and B_CEILING_PCT, the LAUNCH_ terms and B_START_INVENTORY_PCT. The API may tighten a limit at any time. It may loosen a limit only up to its HARD_ ceiling or, where there is none, back to the .env value.
- **Owner (.env, restart):** module thresholds, addresses, absolute HYPE caps and endpoints. They need server access, so a stolen API key cannot redirect funds or raise a cap.
- **Fixed in code:** removed or fixed behaviour, for example QUIET_BUYS, UNWIND and LP_ENABLED. Only a reviewed code release can change it.

**Every change is audited.**
- A change through the API writes an `audit_logs` entry with the actor, the old and new values and the reason (see section 12.3).
- A change in .env shows at the next start. The `config_snapshots` row records the configuration hash and the differences from the last start, and an audit entry repeats them. A changed address, endpoint or live switch, or a HARD_ value above its ceiling, also raises a CRITICAL alert; any other difference is INFO (see section 12.3).
- A code change is a commit. The config snapshot records the git commit, so a release shows in the next start's diff.
- A loss baseline is reset only by an explicit, logged owner choice, never as a side effect of a resume (see section 10.3).

**Refused at start.** config.js refuses to start with a value outside its range, with an excluded behaviour switched on (QUIET_BUYS, UNWIND, SUPPORT_MODE_ALLOWED, LP_ENABLED, or a STRATEGY_MODE other than candle; see section 8.1), or with a retired ELYMM name that a register name replaces: CANDLE_BUY_SHARE_PCT, CANDLE_SELL_SHARE_PCT, CANDLE_HEAVY_SELL_SHARE_PCT, CANDLE_MAX_TOKEN_PCT and CANDLE_HEAVY_TOKEN_PCT (see section 8.10). An old .env therefore cannot apply silently. Sections 5.2, 10.1, 11.4, 11.6 and 12.1 add the checks for going live.

**Not in the register.**
- Secrets: OPERATOR_API_KEY (at least 24 characters), the signer keys and the keystore passphrase, ANTHROPIC_API_KEY and the Telegram bot token. They stay in .env and appear only as fingerprints in logs and snapshots (see section 11.4). The hot key's keystore file, TRADING_KEYSTORE, is named per token in pm2 (see section 4.3); with a live switch on, a raw TRADING_PRIVATE_KEY is refused.
- ELYMM settings this design does not change: INTEL_* and AGENT_NAME (the AI notes and their prompts), LEARN_* (LEARN_AUTO_ALLOWED stays false), VOL_HIGH, THIN_IMPACT_BPS and TREND_PCT. ELYMM's API and dashboard settings (PORT, CORS_ORIGINS, API_TRUST_PROXY, PUBLIC_RATE_PER_MIN, SSE_MAX_PER_IP and SSE_MAX_STREAMS) keep their ELYMM defaults; none touches trading or funds.
- Settings of excluded features, which have no effect: the band strategy's REF_HALFLIFE_MIN, EDGE_BPS and TARGET_TOKEN_PCT; the other QUIET_ and UNWIND_ values of the quiet buys and the unwind; and the other SUPPORT_ values of the support overlay, such as SUPPORT_FRONTRUN_PCT.
- Settings of excluded routes: FEE_KEYSTORE and FEE_PRIVATE_KEY serve only FUNDING_MODE recipient, which is forbidden, so they stay blank. GAS_TOPUP_HYPE, GAS_TOPUP_MAX_QUOTE and GAS_ROUTE serve only token-quoted pools and are unused with a HYPE quote.
- AI_MAX_CAPITAL_QUOTE, which the hot cap replaces; only the interim option uses it (see section 14.5).
- MONGODB_URI and MONGODB_DB: one shared database for all tokens (see section 4.3).

### 15.1 Launch

| Setting | Meaning | Default | Range or ceiling | Status |
| --- | --- | --- | --- | --- |
| `LAUNCH_QUOTE` | Pool's quote asset; fixed for life at launch. | HYPE | HYPE (other quotes listed but not used) | Owner decision; Owner (operator API) |
| `LAUNCH_FEE_TIER` | Pool fee tier; fixed forever with a splitter route. | 3% (recommended) | 1%, 2%, 3%, 5% or 10% | Owner decision; Owner (operator API) |
| `LAUNCH_FEE_ROUTE` | Who receives creator fees; splitter and holders routes are permanent. | FeeSplitter | FeeSplitter, single cold address, or holders; never hot wallet alone | Owner decision; Owner (operator API) |
| `LAUNCH_SPLIT_SHARES` | Splitter slots and shares; fixed at launch, slots rotatable. | hot 8,000, cold 2,000 | 2 to 4 slots summing 10,000; option hot 6,000, cold 2,000, HOLDERS 2,000 | Owner decision; Owner (operator API) |
| `LAUNCH_ANTI_SNIPE_WINDOW_SEC` | Anti-snipe fee window on buys; bot buys blocked until it ends. | 300 s (from 99%) | none, or 99% over 5, 10, 30, 60, 300, 900 or 1,800 s | Owner decision; Owner (operator API) |
| `LAUNCH_FIRST_BUY_HYPE` | Creator's first buy inside the launch; nobody can trade ahead. | none (owner sets) | 0 HYPE or more, fee included; owner capital | Owner decision; Owner (operator API) |
| `B_START_INVENTORY_PCT` | Share of launch tokens assigned to Module B as starting inventory. | 0% | 0-100%, booked at first-buy cost inside the Module B ceiling | Owner decision; Owner (operator API) |

### 15.2 Treasury

| Setting | Meaning | Default | Range or ceiling | Status |
| --- | --- | --- | --- | --- |
| `USD_DISPLAY_SOURCE` | Where USD display values come from; never used for decisions. | Montra API quote USD price (/api/config), with timestamp | display only | Proposed; Owner (.env, restart) |
| `COLD_RESERVE_ADDRESS` | Cold reserve; the only allowed transfer destination. | none (owner sets) | EOA or hardware wallet, key never on server; may be shared across tokens | Owner decision; Owner (.env, restart) |
| `OWNER_ADDRESS` | Owner's wallet; registry member; the bot never sends to it. | none (owner sets) | any address; listed in the wallet registry | Owner decision; Owner (.env, restart) |
| `FUNDING_MODE` | How fees reach hot: collect splitter slot, or off (cold route). | splitter | splitter or off; recipient forbidden | Owner decision; Owner (.env, restart) |
| `SPLITTER` | The token's FeeSplitter; the hot wallet holds one slot. | the token's FeeSplitter from launch | must be the pool's current recipient (checked at start) | Required; Owner (.env, restart) |
| `FUNDING_EVERY_MIN` | How often the bot distributes and collects its slot. | 60 min | above 0 min | Proposed; Owner (.env, restart) |
| `FUNDING_MIN_CLAIM` | Least owed amount worth a collect transaction. | 0 HYPE | 0 HYPE or more | Proposed; Owner (.env, restart) |
| `FUNDING_AI_PCT` | Collected fees stay in hot; any excess is swept to cold. | 100% | 100% only | Required; Fixed in code |
| `A_CEILING_PCT` | Module A budget ceiling, recomputed daily. | 25% | 0-40%; A + B at most 100% minus RESERVE_MIN_PCT | Owner decision; Owner (operator API) |
| `B_CEILING_PCT` | Module B budget ceiling, recomputed daily. | 15% | 0-40%; A + B at most 100% minus RESERVE_MIN_PCT | Owner decision; Owner (operator API) |
| `RESERVE_MIN_PCT` | Least treasury share kept in cold; never deployed automatically. | 60% | 60-100% | Required; Owner (.env, restart) |
| `A_CEILING_MAX_HYPE` | Absolute cap on Module A ceiling, whatever the percentage gives. | none (owner sets; pilot suggestion 10 HYPE) | above 0 HYPE | Owner decision; Owner (.env, restart) |
| `B_CEILING_MAX_HYPE` | Absolute cap on Module B ceiling, whatever the percentage gives. | none (owner sets; pilot suggestion 5 HYPE) | above 0 HYPE | Owner decision; Owner (.env, restart) |
| `BUDGET_RECOMPUTE_UTC` | Daily time ceilings are recomputed from verified treasury value. | 00:00 UTC | 00:00-23:59 UTC | Proposed; Owner (.env, restart) |
| `GAS_RESERVE_HYPE` | HYPE kept in hot for gas; never traded or swept. | 0.1 HYPE | 0.05 HYPE or more | Proposed; Owner (.env, restart) |
| `SWEEP_MIN_HYPE` | Least hot HYPE above hot_required (gas reserve plus both modules' cash) that triggers a sweep to cold. | 0.1 HYPE | above 0 HYPE | Proposed; Owner (.env, restart) |
| `RECON_TOLERANCE_HYPE` | Absolute balance mismatch that pauses new orders. | 0.001 HYPE | 0.001 HYPE; raising it is a design change | Required; Owner (.env, restart) |
| `RECON_TOLERANCE_PCT` | Relative balance mismatch; tolerance is the larger of both. | 0.1% | 0.1%; raising it is a design change | Required; Owner (.env, restart) |

### 15.3 Module B

| Setting | Meaning | Default | Range or ceiling | Status |
| --- | --- | --- | --- | --- |
| `B_WARMUP_AGE_H` | Below this age Module B runs only in WARMUP. | 6 h | 6 h or more | Proposed; Owner (.env, restart) |
| `STRATEGY_MODE` | Module B is the bounded candle strategy. | candle | candle only (band retired) | Required; Fixed in code |
| `QUIET_BUYS` | Quiet-period buys are excluded: no trading when nobody trades. | off | off only | Required; Fixed in code |
| `UNWIND` | Unwind into a quiet pool and its buy-back are excluded. | off | off only | Required; Fixed in code |
| `SUPPORT_MODE_ALLOWED` | Old support overlay stays off; Module B replaces it. | false | false only | Required; Fixed in code |
| `CANDLE_DROP_BPS` | Least fall of the red run, first open to last close. | 50 bps | above 0 to 5,000 bps | Proposed; Owner (.env, restart) |
| `CANDLE_DROP_CANDLES` | Longest trailing red run counted; a buy needs 1 to this. | 3 candles | 1-10 candles | Proposed; Owner (.env, restart) |
| `B_MIN_FLOW_HYPE` | Least organic net flow in the run before Module B trades. | 0.5 HYPE | above 0 HYPE | Proposed; Owner (.env, restart) |
| `B_BUY_SHARE_PCT` | Share of the run's organic net selling Module B buys. | 25% | above 0 to 50% | Proposed; Owner (.env, restart) |
| `CANDLE_BUY_ABOVE_SELL` | False: no buy above the VWAP of our recent sells. | false (wait on) | true or false | Proposed; Owner (.env, restart) |
| `CANDLE_MEMORY_MIN` | Window for our recent buy and sell VWAPs. | 60 min | 1-1,440 min | Proposed; Owner (.env, restart) |
| `CANDLE_RISE_BPS` | Least rise of the green candle before a sell. | 50 bps | above 0 to 5,000 bps | Proposed; Owner (.env, restart) |
| `CANDLE_UP_CANDLES` | Green candles needed in a row before a sell. | 1 candle | 1-10 candles | Proposed; Owner (.env, restart) |
| `B_SELL_SHARE_PCT` | Share of the green candle's organic net buying Module B sells. | 25% | above 0 to 100% | Proposed; Owner (.env, restart) |
| `B_HEAVY_SELL_SHARE_PCT` | Sell share when Module B's token share is at or above B_BAND_MAX_PCT. | 50% | B_SELL_SHARE_PCT to 100% | Proposed; Owner (.env, restart) |
| `CANDLE_SELL_BELOW_BUY` | No sell below the recent buy VWAP plus round-trip cost, except at or above B_BAND_MAX_PCT. | false (wait on) | false only | Required; Fixed in code |
| `B_BAND_MIN_PCT` | At or below this token share, Module B does not sell. | 10% | 0% to B_BAND_MAX_PCT | Proposed; Owner (.env, restart) |
| `B_BAND_MAX_PCT` | At or above this token share: no buys; heavy sells, cost floor waived. | 60% | B_BAND_MIN_PCT to 100% | Proposed; Owner (.env, restart) |
| `B_MAX_TRADE_PCT` | Largest single Module B trade, as share of its ceiling. | 20% | above 0 to 20% | Proposed; Owner (.env, restart) |
| `B_MAX_RUN_BUY_PCT` | Most Module B may buy into one dump (section 8.7), which can span several red runs. | 30% | above 0 to 30% | Proposed; Owner (.env, restart) |
| `B_MAX_NET_BUY_PCT_24H` | Module B's net buying cap over 24 h; separate from global. | 50% | above 0 to 50% | Proposed; Owner (.env, restart) |
| `CANDLE_DELAY_MAX_SEC` | Random delay after the candle closes, 0 to this. | 20 s | 0-50 s | Proposed; Owner (.env, restart) |
| `CANDLE_SIZE_JITTER_PCT` | Random size shrink, up to this share; never grows. | 25% | 0-90% | Proposed; Owner (.env, restart) |
| `CANDLE_BUY_FULL_SIZE` | False: market-state rows may shrink dip buys too. | false | true or false | Proposed; Owner (.env, restart) |
| `B_MODE_HOLD_MIN` | Least time in a mode before a lower-priority mode replaces it. | 5 min | 1-30 min | Proposed; Owner (.env, restart) |
| `B_SELLOFF_NET_SELL_X` | SELL-OFF: 30-min organic net selling at least this x baseline. | 3.0x | above 1x | Proposed; Owner (.env, restart) |
| `B_SELLOFF_MIN_SELLERS` | SELL-OFF: net sellers (organic wallets selling more than they buy) needed in 30 min. | 4 wallets | 2 wallets or more | Proposed; Owner (.env, restart) |
| `B_SELLOFF_MIN_RED_RUNS` | SELL-OFF: red runs needed in 30 min. | 3 runs | 1 run or more | Proposed; Owner (.env, restart) |
| `B_SELLOFF_DROP_PCT` | SELL-OFF alternative: price this far below the 30-min high. | 20% | above 0 to 100% | Proposed; Owner (.env, restart) |
| `B_SELLOFF_IMBALANCE` | With the drop: 30-min imbalance at or below this. | -0.5 | -1 to 0 | Proposed; Owner (.env, restart) |
| `B_SELLOFF_EXIT_MIN` | SELL-OFF ends once S1 and S2 are false and the episode low is at least this old. | 30 min | 5 min or more | Proposed; Owner (.env, restart) |
| `B_WARMUP_SCALE_PCT` | WARMUP: Module B shares and caps scaled to this. | 50% | 0-100% | Proposed; Owner (.env, restart) |
| `B_HIGH_VOLUME_X` | HIGH: organic 30-min volume at least this x baseline. | 2.0x | above 1x | Proposed; Owner (.env, restart) |
| `B_HIGH_MAX_IMBALANCE` | HIGH also needs absolute 30-min imbalance at most this. | 0.2 | 0 to 1 | Proposed; Owner (.env, restart) |
| `B_LOW_VOLUME_X` | LOW: organic 30-min volume below this x baseline. | 0.8x | 0 to 1x | Proposed; Owner (.env, restart) |
| `B_LOW_HOLD_MIN` | LOW needs the low volume to last this long. | 30 min | 5 min or more | Proposed; Owner (.env, restart) |
| `B_LOW_MIN_SWAPS` | Fewer organic swaps than this in 30 min means LOW. | 3 swaps | 1 swap or more | Proposed; Owner (.env, restart) |
| `B_LOW_SHARE_SCALE_PCT` | LOW: flow-matched buys at this share of normal. | 50% | 0-100% | Proposed; Owner (.env, restart) |

### 15.4 Module A

| Setting | Meaning | Default | Range or ceiling | Status |
| --- | --- | --- | --- | --- |
| `A_MIN_AGE_H` | Module A is off for tokens younger than this. | 24 h | 24 h or more | Required; Owner (.env, restart) |
| `A_FULL_AGE_DAYS` | From this age, full weights and pass mark 80. | 7 days | 7 days | Required; Fixed in code |
| `A_HIGH_WINDOW_H` | Drawdown is measured from the rolling high over this window. | 24 h | 24 h | Proposed; Owner (.env, restart) |
| `A_TRIGGER_MIN_PCT` | Drawdown from the 24 h high that makes a candidate. | 30% | above 0% to A_SEVERE_PCT | Proposed; Owner (.env, restart) |
| `A_SEVERE_PCT` | Above this drawdown: SEVERE, no automatic entry. | 50% | above A_TRIGGER_MIN_PCT | Proposed; Owner (.env, restart) |
| `A_SEVERE_APPROVAL_MIN` | Owner window to approve one SEVERE tranche; else rejected. | 120 min | 1-120 min | Proposed; Owner (.env, restart) |
| `A_CANDIDATE_MAX_H` | Longest a candidate may WAIT before EXPIRED. | 6 h | above 0 to 6 h | Proposed; Owner (.env, restart) |
| `A_REENTRY_NEW_LOW_PCT` | After REJECTED or EXPIRED, a new low this far under re-arms. | 10% | above 0% | Proposed; Owner (.env, restart) |
| `A_REENTRY_COOLDOWN_H` | Or, after this long, a new candidate is allowed. | 6 h | 1 h or more | Proposed; Owner (.env, restart) |
| `A_MAX_OPEN_EPISODES` | At most one open Module A episode per token. | 1 episode | 1 only | Required; Fixed in code |
| `A_CONTEXT_POOLS` | Top HYPE-quoted pools by 24 h volume for Montra-wide context. | 50 pools | 10-100 pools (API page limit 100) | Proposed; Owner (.env, restart) |
| `A_SCORE_PASS` | Both scores must reach this for tokens 7 days or older. | 80 points | 80-100 points | Proposed; Owner (.env, restart) |
| `A_YOUNG_PASS` | Pass mark for both scores when 24 h to 7 days old. | 85 points | 85-100 points | Proposed; Owner (.env, restart) |
| `A_HEALTH_WAIT_MIN` | Health from this to the pass mark gives WAIT; below, REJECT unless A_FLOOR_MISS_WAIT. | 60 points | below A_SCORE_PASS | Proposed; Owner (.env, restart) |
| `A_TIMEFRAME_WAIT_MIN` | Timeframe from this to the pass mark gives WAIT; below, REJECT unless A_FLOOR_MISS_WAIT. | 65 points | below A_SCORE_PASS | Proposed; Owner (.env, restart) |
| `A_FLOOR_MISS_WAIT` | True: a floor miss before the first fill keeps the episode in WAIT instead of REJECTED. | false | false or true | Owner decision; Owner (.env, restart) |
| `A_COST_FLOOR_K` | The S3 bounce and the S4 higher low count only if at least this x round-trip cost. | 1.0x | 1.0x or more | Proposed; Owner (.env, restart) |
| `A_POSITION_CEILING_PCT` | Most one episode may hold, at cost basis. | 100% | 0-100% | Proposed; Owner (.env, restart) |
| `A_TRANCHE1_PCT` | First tranche, as share of the episode position ceiling. | 25% | above 0 to 25% | Proposed; Owner (.env, restart) |
| `A_TRANCHE2_PCT` | Second tranche, only after a fresh pass of both scores. | 25% | 0-25% | Proposed; Owner (.env, restart) |
| `A_TRANCHE2_MIN_GAP_MIN` | Least time between tranche 1 and tranche 2. | 30 min | 30 min or more | Proposed; Owner (.env, restart) |
| `A_ADD_MIN_PRICE_PCT` | Tranche 2 only at or above this share of average entry. | 97% | 97-100% | Required; Owner (.env, restart) |
| `A_MAX_EXIT_IMPACT_PCT` | Keep full-exit impact of the episode position at or below this. | 15% | above 0 to 15% | Proposed; Owner (.env, restart) |
| `A_MAX_VOLUME_PCT` | Tranche at most this share of last 6 h organic volume. | 25% | above 0 to 25% | Proposed; Owner (.env, restart) |
| `A_EXIT_SLICE_FLOW_PCT` | Exit slice at most this share of a green candle's buying. | 50% | above 0 to 50% | Proposed; Owner (.env, restart) |
| `A_LADDER_LEVELS` | Executable sell price multiples that each trigger a ladder sale. | 1.5x, 2.0x, 3.0x | ascending, each above 1x | Proposed; Owner (.env, restart) |
| `A_LADDER_SHARE_PCT` | Share of the position sold at each ladder level. | 25% | above 0 to 33% | Proposed; Owner (.env, restart) |
| `A_TRAIL_ARM_X` | The trailing exit arms at this multiple of average entry, then sells all that remains. | 2.0x | 1.5x or more | Proposed; Owner (.env, restart) |
| `A_TRAIL_PCT` | Armed trail exits after this fall from the post-entry high. | 30% | above 0 to 100% | Proposed; Owner (.env, restart) |
| `A_STOP_VALUE_PCT` | STOPPED when liquidation value falls to this share of cost. | 60% | above 0 to 100% | Proposed; Owner (.env, restart) |
| `A_INVALIDATION_PCT` | A 1-min close more than this far under the post-trigger low gives INVALIDATED. | 15% | above 0% | Proposed; Owner (.env, restart) |
| `A_TIME_REVIEW_DAYS` | No ladder step or stop by then raises an owner review. | 7 days | 1 day or more | Proposed; Owner (.env, restart) |
| `A_LIQ_EXIT_IMPACT_PCT` | Above this: no adds, reduce-only until back at the max exit impact. | 25% | above A_MAX_EXIT_IMPACT_PCT | Proposed; Owner (.env, restart) |
| `A_OWN_SELL_MAX_PCT` | Our own sells (all registry wallets) above this share of sells since the 24 h high: no new candidate and no Module A buy. | 10% | 0–25% | Proposed; Owner (.env, restart) |
| `A_TRANCHE_WINDOW_MIN` | All slices of a tranche must be sent within this time of its first slice; the unsent rest lapses. | 60 min | 15–120 min | Proposed; Owner (.env, restart) |

### 15.5 Risk

| Setting | Meaning | Default | Range or ceiling | Status |
| --- | --- | --- | --- | --- |
| `MAX_TRADE_PCT` | Largest single trade as a share of hot-wallet capital. | 5% | above 0 to 10% (HARD_MAX_TRADE_PCT 10%) | Proposed; Owner (operator API) |
| `MAX_TRADE_QUOTE` | Largest single trade in HYPE; tranches are sliced to it. | none (owner sets; pilot suggestion 1 HYPE) | above 0 HYPE; API may raise only to the .env value | Owner decision; Owner (operator API) |
| `MAX_IMPACT_BPS` | Largest quoted price impact of one trade. | 100 bps | above 0 to 200 bps (HARD_MAX_IMPACT_BPS 200 bps) | Proposed; Owner (operator API) |
| `MAX_WINDOW_MOVE_BPS` | Sum of our own trades' impact over 60 min. | 300 bps | above 0 to 10,000 bps; API may raise only to the .env value | Proposed; Owner (operator API) |
| `MAX_VOLUME_SHARE_PCT` | Our share of 60-min pool volume; restored hard check. | 20% | above 0 to 40% (HARD_MAX_VOLUME_SHARE_PCT 40%) | Proposed; Owner (operator API) |
| `MAX_NET_BUY_PCT_24H` | Net buying over 24 h, all modules; restored hard check. | 20% | above 0 to 40% (HARD_MAX_NET_BUY_PCT_24H 40%) | Proposed; Owner (operator API) |
| `OPPOSITE_SIDE_GAP_SEC` | Least time between our trades on opposite sides; restored hard check. | 300 s | 120 s or more (floor fixed in code); API may lower only to the .env value | Proposed; Owner (operator API) |
| `MIN_TRADE_GAP_SEC` | Least time between any two of our trades. | 60 s | 0 s or more; API may lower only to the .env value | Proposed; Owner (operator API) |
| `MAX_TRADES_PER_HOUR` | Most trades per token per rolling hour. | 20 trades | 1 or more; API may raise only to the .env value | Proposed; Owner (operator API) |
| `MAX_DAILY_LOSS_PCT` | Day's loss limit; hit means REDUCE_ONLY until 00:00 UTC. | 5% | above 0 to 10% (HARD_MAX_DAILY_LOSS_PCT 10%) | Proposed; Owner (operator API) |
| `MAX_DRAWDOWN_PCT` | Drawdown limit; hit means REDUCE_ONLY until the owner clears it. | 15% | above 0 to 25% (HARD_MAX_DRAWDOWN_PCT 25%) | Proposed; Owner (operator API) |
| `OUTSIDE_TRADES_BETWEEN` | Qualifying organic swaps (each at least METRIC_MIN_SWAP_HYPE) needed between our opposite-side trades. | 1 swap | 1 or more (floor fixed in code) | Required; Owner (.env, restart) |
| `FAILED_TX_LIMIT` | Failures (revert, send refusal, maybe-sent, confirmed drop or simulation revert; one per send) that pause the token and alert. | 3 failures | 1-3 failures | Required; Owner (.env, restart) |
| `FAILED_TX_WINDOW_MIN` | Window in which FAILED_TX_LIMIT failures are counted. | 30 min | 30 min or more | Required; Owner (.env, restart) |
| `AUDIT_RETENTION_DAYS` | Audit log is append-only and never expires. | forever (no TTL) | forever only | Required; Fixed in code |
| `ALERT_WEBHOOK_URL` | Where alerts are posted; at least one alert route required. | none (owner sets) | HTTPS URL | Owner decision; Owner (.env, restart) |
| `ALERT_TELEGRAM_CHAT_ID` | Telegram chat for alerts; bot token kept as a secret. | none (owner sets) | Telegram chat id | Owner decision; Owner (.env, restart) |
| `ALERT_REPEAT_MIN` | The same WARNING is not re-sent within this time per event and token. A CRITICAL alert repeats this often while it is in force. | 60 min | 15-240 min | Proposed; Owner (.env, restart) |
| `AGENT_STALE_SEC` | Heartbeat age at which a process counts as down: a silent agent raises a CRITICAL alert; a stale supervisor stops new buys in every agent. | 120 s | 60-300 s | Proposed; Owner (.env, restart) |

### 15.6 Execution

| Setting | Meaning | Default | Range or ceiling | Status |
| --- | --- | --- | --- | --- |
| `MIN_TRADE_QUOTE` | Smallest trade worth sending; smaller sizes become no trade. | 0.05 HYPE | above 0 HYPE | Proposed; Owner (.env, restart) |
| `RECEIPT_POLL_MS` | How often a sent transaction's receipt is polled. | 750 ms | 1 ms or more | Proposed; Owner (.env, restart) |
| `RECEIPT_TIMEOUT_MS` | After this, the send is maybe-sent until nonce resolves. | 180,000 ms (180 s) | 1,000 ms or more | Required; Owner (.env, restart) |
| `LIVE_SWAPS_ALLOWED` | Real swaps only when true; otherwise paper. | false | true or false | Owner decision; Owner (.env, restart) |
| `LIVE_FUNDING_ALLOWED` | Real collects and sweeps only when true. | false | true or false | Owner decision; Owner (.env, restart) |
| `MONTRA_RPC_URL` | Send endpoint; switchable to Elysium public or provider node. | https://rpc.montramarkets.xyz | any Elysium RPC that sends to the sequencer; never the inbox | Proposed; Owner (.env, restart) |
| `SEND_PER_MIN` | Send pacing cap per agent process and hot wallet; ELYMM's own brake, kept from the old route. | 9 per min | 1 or more | Proposed; Owner (.env, restart) |
| `SEND_GAP_MS` | Least gap between two sends from one wallet. | 6,500 ms | 0 ms or more | Proposed; Owner (.env, restart) |
| `APPROVALS_PER_MIN` | Approve transactions allowed per minute. | 4 per min | 1 or more | Proposed; Owner (.env, restart) |
| `TRANSFERS_PER_MIN` | Plain HYPE transfers (sweeps) allowed per minute. | 9 per min | 1 or more | Proposed; Owner (.env, restart) |
| `APPROVE_UNLIMITED` | Approve LaunchRouter for each sale's amount, never unlimited. | false | false only | Required; Fixed in code |
| `SLIPPAGE_BPS` | minOut is the latest quote less this. | 50 bps | 0-9,999 bps | Proposed; Owner (.env, restart) |
| `DEADLINE_SEC` | A swap not mined by then reverts; it cannot fill late. | 60 s | 1 s or more | Proposed; Owner (.env, restart) |
| `TIP_GWEI` | Priority tip on every send; explicit, never a library default. | 0 gwei | 0-1 gwei (owner only) | Required; Owner (.env, restart) |
| `SIZE_TO_DEPTH` | Cap each trade by the last depth probe's size at target impact. | true | true or false | Proposed; Owner (.env, restart) |
| `DEPTH_TARGET_PCT` | Depth cap targets this share of the impact limit. | 70% | above 0 to 90% | Proposed; Owner (.env, restart) |
| `DEPTH_EVERY_TICKS` | Depth probe interval in agent ticks. | 6 ticks (30 s) | 1 or more | Proposed; Owner (.env, restart) |
| `SANDWICH_WINDOW_SEC` | Sandwich detection window around our trade, replacing same-block. | 5 s | 1-60 s | Proposed; Owner (.env, restart) |
| `FILL_SHORTFALL_ALERT_BPS` | Alert when median realized-vs-quoted shortfall exceeds this. | 25 bps | 1 bps to SLIPPAGE_BPS | Proposed; Owner (.env, restart) |
| `FILL_SHORTFALL_SAMPLE` | Number of recent trades in the shortfall median. | 10 trades | 3 or more | Proposed; Owner (.env, restart) |
| `LP_ENABLED` | Liquidity provision calls stay disabled until gated on. | false | false until the LP gate passes | Required; Fixed in code |
| `MAX_GAS_COST_BPS` | A trade is refused at simulation when gas estimate × (base fee + TIP_GWEI) is above this share of its amount. | 100 bps | 10-500 bps | Proposed; Owner (.env, restart) |
| `PAPER_START_QUOTE` | Paper run's starting HYPE; set it equal to the live hot cap. | none (owner sets; equal to the live hot cap) | above 0 HYPE | Owner decision; Owner (.env, restart) |
| `PAPER_START_TOKEN` | Paper run's starting tokens: Module B's assigned launch inventory, else 0. | 0 tokens | 0 tokens or more | Owner decision; Owner (.env, restart) |
| `PAPER_LATENCY_SEC` | Paper fill priced at the first block this long after the decision. | 3 s | 0 s or more | Proposed; Owner (.env, restart) |

### 15.7 Data

| Setting | Meaning | Default | Range or ceiling | Status |
| --- | --- | --- | --- | --- |
| `CANDLE_COUNTER_REACT_SEC` | A counter-trade is an opposite trade within this after ours. | 120 s | 1-3,600 s | Proposed; Owner (.env, restart) |
| `CANDLE_COUNTER_MIN_HITS` | Counter-trades that mark a wallet a counter-trader. | 3 counter-trades | 1-100 | Proposed; Owner (.env, restart) |
| `CANDLE_COUNTER_LOOKBACK_MIN` | Window in which counter-trades are counted. | 360 min | 1-1,440 min | Proposed; Owner (.env, restart) |
| `METRIC_WINDOWS` | Shared metric windows for both modules. | 5m, 15m, 30m, 1h, 6h, 24h, 7d | fixed | Required; Fixed in code |
| `MONTRA_API_URL` | Montra public API for backfill, price check and context. | https://api.montramarkets.xyz | HTTPS URL | Required; Owner (.env, restart) |
| `READ_RPC_URL` | Read endpoint for pool reads, quotes and logs. | same as MONTRA_RPC_URL | any Elysium RPC | Proposed; Owner (.env, restart) |
| `TICK_MS` | Agent tick: pool read and checks interval. | 5,000 ms | 1,000 ms or more | Proposed; Owner (.env, restart) |
| `SNAPSHOT_TTL_DAYS` | Pool snapshots expire after this; 7d metrics use swaps. | 7 days | fixed | Required; Fixed in code |
| `SWAP_RETENTION_DAYS` | Stored swaps are kept indefinitely for windows and replay. | forever (no TTL) | forever only | Required; Fixed in code |
| `METRIC_MIN_SWAPS` | Fewest qualifying organic swaps for the imbalance and share metrics (else NULL) and for a Module A sale. | 3 swaps | 1 or more | Proposed; Owner (.env, restart) |
| `BASELINE_WINDOW_MIN` | Sample length of the volume baseline and mode windows. | 30 min | fixed | Required; Fixed in code |
| `BASELINE_LOOKBACK_H` | Baseline uses 30-min samples from this many hours back. | 72 h | 24-168 h | Proposed; Owner (.env, restart) |
| `BASELINE_SKIP_H` | First hours after launch excluded from the baseline. | 6 h | 0 h or more | Proposed; Owner (.env, restart) |
| `BASELINE_MIN_SAMPLES` | Fewer samples: baseline not ready, Module B in WARMUP. | 24 samples | 12 or more | Proposed; Owner (.env, restart) |
| `BASELINE_FLOOR_HYPE` | Absolute floor: baseline used is the larger of median and this. | 1 HYPE | above 0 HYPE | Proposed; Owner (.env, restart) |
| `STALE_MS` | Market data older than this: skip the trade. | 30,000 ms (30 s) | fixed | Required; Fixed in code |
| `STALE_RISK_SEC` | Data stale longer than this: RISK mode and an alert. | 300 s | 60-300 s | Required; Owner (.env, restart) |
| `INGEST_MAX_LAG_SEC` | Swap ingest more than this far behind the chain head blocks trading. | 30 s | 5 s or more | Proposed; Owner (.env, restart) |
| `WINDOW_MAX_GAP_PCT` | Price metrics only: minutes with no chain or API data above this share make a window incomplete. | 50% | above 0 to 100% | Proposed; Owner (.env, restart) |
| `PRICE_DISAGREE_PCT` | RPC mid vs Montra API price gap that starts the clock. | 3% | above 0% | Proposed; Owner (.env, restart) |
| `PRICE_DISAGREE_SEC` | Disagreement lasting longer than this: RISK mode. | 120 s | 30 s or more | Proposed; Owner (.env, restart) |
| `LIQ_DROP_PCT` | Outside-LP liquidity fall that sets RISK, buys off. | 25% | above 0 to 100% | Proposed; Owner (.env, restart) |
| `LIQ_DROP_WINDOW_MIN` | Window over which the liquidity fall is measured. | 15 min | 1 min or more | Proposed; Owner (.env, restart) |
| `METRIC_MIN_SWAP_HYPE` | Smallest organic swap that counts as qualifying: used in swap, trader and seller counts and the outside-trade rule. Smaller swaps add volume only. | 0.015 HYPE (about $1 at $66.07) | 0 HYPE or more | Proposed; Owner (.env, restart) |
| `PRICE_CHECK_EVERY_SEC` | How often the Montra API token price is read for the price-agreement gate. | 30 s | 10-60 s | Proposed; Owner (.env, restart) |
| `LIQ_DROP_MIN_DEPTH_PCT` | An outside-LP liquidity fall sets RISK only if it is at least this share of active liquidity. This refines LIQ_DROP_PCT and needs owner approval. | 5% | 0-100% (0 turns the filter off) | Proposed; Owner (.env, restart) |

### 15.8 Multi-token

| Setting | Meaning | Default | Range or ceiling | Status |
| --- | --- | --- | --- | --- |
| `CHAIN_ID` | Elysium chain id; checked against the RPC at start. | 99901 | 99901 only | Required; Fixed in code |
| `REGISTRY` | Montra registry used to verify hook, factory and router. | 0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7 | Montra registry on Elysium | Required; Owner (.env, restart) |
| `TOKEN` | The one token this agent manages; approved tokens only. | none (required) | a registered, verified, owner-approved token | Required; Owner (.env, restart) |
| `MAX_ACTIVE_TOKENS` | Most tokens with a running agent at once. | 1 token | 1 now; more needs owner approval | Required; Owner (.env, restart) |
| `PORTFOLIO_MAX_HOT_HYPE` | Most HYPE value in all hot wallets together. | none (owner sets; pilot suggestion 20 HYPE) | above 0 HYPE | Owner decision; Owner (.env, restart) |
| `RPC_MAX_WEIGHT_PER_MIN` | Most Montra RPC read weight a minute all agents on one server address use together. | 1,500 (a quarter of the address budget) | 1,500 or less; measure per-agent weight in P1 | Proposed; Owner (.env, restart) |


## 16. Worked Scenarios

The six scenarios below apply the rules of sections 3 to 12 to the owner's token, with concrete numbers in HYPE. They are examples, not forecasts. Each gives a setup, the steps, the outcome and the sections it uses.

**Common assumptions.** They hold in every scenario unless its setup says otherwise.

| Item | Value | Working or source |
|---|---|---|
| Treasury value T | 40 HYPE | Example; split as in section 5.9 |
| Module A ceiling C_A | 10 HYPE | min(25% × 40, A_CEILING_MAX_HYPE 10) |
| Module B ceiling C_B | 5 HYPE | min(15% × 40 = 6, B_CEILING_MAX_HYPE 5) |
| Reserve | 25 HYPE (62.5% of T) | 24.9 HYPE in cold; 0.1 HYPE gas reserve in hot |
| Hot cap and capital | 15.1 HYPE | 10 + 5 + 0.1; capital is about the hot cap |
| Largest trade | 0.755 HYPE | MAX_TRADE_PCT 5% × 15.1; MAX_TRADE_QUOTE 1 HYPE (pilot) |
| Net buying, both modules | 3.02 HYPE per 24 h | MAX_NET_BUY_PCT_24H 20% × 15.1 |
| Module B caps | 1 HYPE a trade; 1.5 HYPE a dump; 2.5 HYPE net a day | 20%, 30% and 50% of C_B; halved in WARMUP |
| Module A sizes | P 10 HYPE; tranches up to 2.5 HYPE each | 100% of C_A; 25% of P each; 5 HYPE never spent |
| Pool | 3% tier, below the LP line, seed liquidity only | Sections 2.3 and 2.4 |
| Fee route | FeeSplitter: hot 8,000, cold 2,000 | Section 3.3 |
| Multipliers | Market state calm (1); AI size_mult 1; version_scale 1 | Assumed (section 8.7) |

**Prices.** Every price in this section is a market cap (MC) in HYPE: the price per token × 1,000,000,000 tokens of supply. MC 100 means 0.0000001 HYPE per token. Executable prices (x), average entries (e_avg) and the VWAPs VB and VS use the same scale. Pool arithmetic follows section 9.8 (computed).

### 16.1 Launch day

**Setup.**
- The owner launches at 12:00:00 UTC on day 1 on the 3% HYPE row, with the 300 s anti-snipe window (sections 3.2 and 3.4).
- LAUNCH_FIRST_BUY_HYPE is 5 HYPE and B_START_INVENTORY_PCT is 40% (both **Owner decision**; example values).
- All wallets were registered before launch (checklist step 2). Module B ran 72 h of paper trading on another HYPE-quoted pool before launch: Option 1 of section 14.4.
- All of Version 2.0 is built. With only the minimum build of section 14.3, Module A arrives 4 to 5 weeks after launch.

| Time | Event | Rule | Action | Amounts |
|---|---|---|---|---|
| 12:00:00 | Launch with the first buy (steps 14 and 15) | 3.5: pool fee only, no anti-snipe fee | 102.9M tokens (10.3% of supply) to the launch wallet: owner lots | 5 HYPE in; MC 42.3 to 52.5 |
| 12:00:00 | Fee on the first buy | 3.5, 5.4: owner capital | Creator part booked as self_rebate, module none, when collected | Fee 0.15; creator part 0.13 (hot 0.104, cold 0.026) |
| 12:01:00 | An outside sniper buys | 3.4: buy fee 79.8% at 1 min | Pays about 5× the pool's price; the fee above 3% goes to the owner's route | 1 HYPE in; 0.794 HYPE to the route; MC 53.0 |
| 12:00 to 12:05 | Anti-snipe window | 7.6; 10.2 check 6 | No bot trade. Module B would be in RISK; Module A is off | 0 |
| 12:05:00 | Buy fee back to 3% | 3.4 | Window over | None |
| 12:10 to 12:30 | Checklist steps 16 to 20 | 3.6, 6.1 | Token verified, registered and approved; wallets funded, booked as owner_deposit | Hot 13.1 HYPE; cold 24.9 HYPE |
| 12:30 | Step 21: inventory assigned | 3.5, 5.6 | Module B lot at first-buy cost; the rest stays owner lots | 41.2M tokens; cost 2.0 HYPE; LV about 2.0 HYPE |
| 12:35 | Step 22: agent starts from the launch block | 8.9: restart | Module B in RISK until gates pass and the 30-min window is covered | None |
| 12:41 | No RISK cause for 5 min | 8.2: B_MODE_HOLD_MIN | WARMUP: shares and Module B caps at 50% | None |
| 12:45 to 13:00 | Steps 23 to 26 | 3.6, 11.6, 14.4 | Anti-snipe test, route proofs, test alert; owner sets live switches | A few proof sends |
| 13:12 | Candles 13:10 and 13:11 red: −2.4%; NS_R 1.6 HYPE | 8.4, 8.7 in WARMUP | Module B buys 12.5% of 1.6, then jitter | 0.15 to 0.20 HYPE |
| 18:00 | Age 6 h; baseline not ready | 7.4, 8.2 | Still WARMUP | None |
| About 06:00, day 2 | Baseline ready: 6 h skipped, then 24 samples | 7.4 | Normal modes; full shares; pilot caps | None |
| 12:00, day 2 | Age 24 h | 7.6, 9.7, 14.4 | Module A starts on paper: pass mark 85; Timeframe × 100/90 | 0 HYPE live |
| 12:00, day 9 | Age 8 days; 7 days of Module A paper done | 9.7, 14.4 | Module A may go live; pass mark 80 | Tranches up to 2.5 HYPE, depth-limited |

**Budgets at 12:30** (section 5.2; computed):

```
U      = 0.13 (first buy) + 0.794 (sniper) = 0.92 HYPE, plus fees of other early trades
T      = hot 13.1 + B lot 2.0 + cold 24.9 + U 0.92 = 40.9 HYPE
C_A    = min(25% x 40.9, 10) = 10 HYPE        C_B = min(15% x 40.9, 5) = 5 HYPE
cash_B = 5 - 2.0 = 3.0 HYPE
hot_required = 0.1 + 10 + 3.0 = 13.1 HYPE = hot HYPE: no sweep, no top-up
s_B    = 2.0 / (2.0 + 3.0) = 40%: inside the band
```

**The 13:12 buy** (sections 8.4 and 8.7; computed):

```
flow = NS_R 1.6 x B_BUY_SHARE_PCT 25% x WARMUP 0.5 = 0.20 HYPE
caps = 0.5   Module B per trade (20% of C_B, halved)
       0.755 MAX_TRADE_PCT 5% of capital 15.1;  1 MAX_TRADE_QUOTE
       0.35  depth cap at MC 55 (70 bps of shortfall)
       0.75  this dump (halved);  1.25  Module B 24 h (halved)
       1.0   band room: 60% x (2.0 + 3.0) - 2.0;  3.0  H_B
size = min(0.20, 0.35) x jitter 0.75 to 1 = 0.15 to 0.20 HYPE
```

The buy also needs at least 0.8 HYPE of organic volume in the last 60 min (volume_share, section 10.2).

**Outcome.**
- No bot trade happens in the anti-snipe window. The sniper's extra fee reaches the owner's route and counts as fee_collected_outside when collected.
- The owner keeps 61.8M tokens (6.2% of supply) that the system never trades. Module B starts at s_B 40%, inside its band.
- Module B's first trades are small, 0.15 to 0.20 HYPE in WARMUP, set by flow and depth.
- Module A trades nothing live before age 8 days.

**Sections used:** 3.3 to 3.6, 5.2, 5.4, 5.6, 7.4, 7.6, 8.2, 8.4, 8.7, 8.9, 9.7, 10.2, 14.4.

### 16.2 Nobody trades for six hours

**Setup.**
- Token age 10 days; base 2.0 HYPE per 30 min; MC 120.
- Module B is in NORMAL with s_B 35%. Module A holds an OPEN episode at x = 1.3 × e_avg: no ladder level reached.
- The last organic swaps were at 01:50, 01:55 and 01:58. Nobody trades from 01:58 to 08:00.

| Time | Event | Rule | Action | Amounts |
|---|---|---|---|---|
| 02:00 | Hourly collection cycle | 5.2: fees from trades before 01:58 | distribute, then collect; booked from the Collected log | Small fee in; gas about 0.00017 HYPE |
| 02:00 to 02:19 | Flat candles | 8.4, 8.5: last candle neither red nor green | Module B waits `no_move` | 0 |
| 02:20 | The 01:50 swap leaves the window: 2 swaps in 30 min | 8.2: L2, fewer than 3 swaps | LOW at once; I30 is NULL | 0 |
| 02:20 to 08:00 | No swap at all | 8.3, 8.4: a buy needs 0.5 HYPE of organic selling | Module B: no buy, no sell | 0 |
| 02:20 to 08:00 | Quiet pool | 8.1: QUIET_BUYS and UNWIND fixed off | No timer-driven trade | 0 |
| 02:20 to 08:00 | Module A position | 9.10: LOW blocks entries; 9.9: no green candle | No add, no sale; stop and invalidation still watched | 0 |
| 03:00 to 08:00 | Hourly collection checks | 5.2: nothing owed, below the gas cost | No collection sent | 0 gas |
| 08:00 | One outside buy of 0.3 HYPE: a green candle | 8.5 step 6: NB under 0.5 HYPE | Module B waits `below_min_flow` | 0 |
| 08:00 | The same candle | 9.9: x 1.3× is under the 1.5× level; pool still quiet | Module A: no sale | 0 |
| After 08:00 | Trading returns | 8.2: 3 swaps in 30 min; V30 reaches 1.6 HYPE; 5-min hold | LOW ends: NORMAL | None |

> **Note:** Even if a rule fired, volume_share would refuse the trade. With no organic volume, our share of the 60-min volume would be 100% (section 10.2).

**Outcome.** Zero trades, 0 HYPE spent and 0 gas after the 02:00 collection. No alert is sent: LOW is a normal mode. The budgets are unchanged and the reserve is untouched.

**Compared with Version 1.0.** Version 1.0's own no-buyer scenario (its section 10) used a $2,000 treasury.

| Item | Version 1.0 | Version 2.0 |
|---|---|---|
| Module A's buy | $500 in one buy: the whole Module A cap | Two tranches of at most 2.5 HYPE, sized to depth: about 0.68 HYPE each at MC 100 (section 9.8) |
| Module B in low demand | "Stops discretionary purchases"; when it may act is undefined | LOW mode: buys only by the buy rule; in a silent pool no rule fires |
| The open position | "Position-protection rules", not defined | Stop, invalidation, liquidity exit and time review (section 9.9) |
| Self-trading | Banned when "solely" for volume; no check | Outside trade between opposite sides; volume_share; minimum flow |
| Units | USD | HYPE; USD only as a display value |
| Result | "Conserve capital" | Nothing happens: 0 trades, 0 HYPE, 0 gas |

**Sections used:** 5.2, 7.3, 8.1 to 8.5, 9.9, 9.10, 10.2.

### 16.3 A single outside dump

**Setup.**
- Token age 12 days; Module B in NORMAL; base 3.0 HYPE per 30 min; MC 150 at 10:00.
- Module B: lots cost 1.0 HYPE (LV 0.95 HYPE); H_B 4.0 HYPE; s_B 19%. Its net buys in the last 24 h: 0.3 HYPE.
- No registry trade in the last 60 min. Organic volume from 09:06 to 09:59: 5.0 HYPE.
- One outside wallet, W, sells 1.1 HYPE of tokens each minute from 10:00 to 10:05: 6.6 HYPE in all. Nobody else trades until 10:20.

| Time | Event | Rule | Action | Amounts |
|---|---|---|---|---|
| 10:00 | W sells: candle 10:00 is red | 7.2, 8.4 | Run R is candle 10:00; NS_R 1.1 HYPE | MC 150 to 145.9 |
| 10:01 to 10:05 | A red candle each minute, each answered once | 8.4 step 3; 8.7 | Buy 25% × 1.1 = 0.275 × jitter; one buy a minute, 60 s apart | 0.25, 0.27, 0.26, 0.24, 0.26 HYPE |
| 10:06 | Candle 10:05 red; 0.22 HYPE left of the 1.5 HYPE dump cap | 8.7: B_MAX_RUN_BUY_PCT 30% | Buy min(0.275, 0.22) × jitter 0.9 | 0.20 HYPE; total 1.48 HYPE |
| 10:06 | Checks on the last buy | 10.2 | window_move 187 of 300 bps; volume_share 1.48 ≤ 20% of (1.48 + 11.6); net_buy 1.78 ≤ 3.02 | All pass |
| 10:00 to 10:20 | Mode tests | 8.2 | Not SELL-OFF: one seller; NS30 6.6 under 9.0; fall 13%, not 20%. Not HIGH: I30 −0.94 | NORMAL |
| 10:00 to 10:20 | Module A trigger | 9.2 | D about 13%, under 30%: no candidate | 0 |
| 10:20 | Another wallet sells 0.8 HYPE; price still under the 10:00 open | 8.7: the same dump | Flow 0.2, but only 0.02 HYPE of the dump cap is left | Wait `below_min_trade` |

The per-trade caps were larger than the flow: 1 HYPE (Module B), 0.755 HYPE (MAX_TRADE_PCT) and about 0.57 HYPE (depth cap at MC 146).

**Outcome.**
- Module B bought 1.48 HYPE, 22% of W's 6.6 HYPE of selling.
- The price fell 12.6%, to MC 131.2. Without Module B it would have fallen 15.9%, to MC 126.2 (computed).
- s_B rose from 19% to 45%, inside the band; H_B is now 2.52 HYPE.
- Module B sells these tokens later only into outside buying, above its buy VWAP while that is in the 60-min window (section 8.5).

**Sections used:** 7.2, 7.3, 8.2, 8.4 to 8.7, 9.2, 10.2.

### 16.4 A broad sell-off and a Module A episode

**Setup.**
- Token age 20 days; base 2.0 HYPE per 30 min. The 24 h high is MC 150 at 09:00 (t_H). The lowest 1-hour close of the past week (L1) is MC 70.
- Module A is armed and has no open episode. Module B is in NORMAL.
- To keep the example short, Module B makes no trade after 10:49.

| Time | Event | Rule | Action | Amounts |
|---|---|---|---|---|
| 10:31 to 10:49 | Red runs with organic selling | 8.4 | Module B buys into the first runs | 0.9 HYPE in 4 buys |
| 10:50 | NS30 7.2 HYPE (at least 3.0 × 2.0); 7 sellers; 4 red runs | 8.2: S1 | SELL-OFF: Module B neither buys nor sells | 0 |
| 11:10 | Close 105: D = 30% | 9.2: trigger | Candidate 1; H frozen at 150 | None |
| 11:10 | Health 70; Timeframe 30: S3 to S6 score 0 | 9.6: Timeframe under 65 | REJECTED: floor miss | 0 |
| 11:28 | Lowest close 96: Dmax 36% | 9.2: re-entry | No new candidate: 96 is not 10% under 105 (94.5) | 0 |
| 11:58 | 30 min with no new low; S1 and S2 false | 8.2 | SELL-OFF ends: NORMAL | None |
| 17:10 | 6 h since candidate 1 ended; close 100, D = 33.3% | 9.2 | Candidate 2; not severe (Dmax 36%) | None |
| 17:10 | Health 85; Timeframe 80; S5 and S6 held | 9.6 | ELIGIBLE: tranche 1, Q1 0.68 HYPE | None |
| 17:10 | Slice 1: depth cap 0.47 × jitter 0.96 | 9.8 | Buy at 103.8; OPEN; L_ep = 100 | 0.45 HYPE; mid to 101.3 |
| 17:11 | Slice 2: 0.23 left × jitter 0.93 | 9.8 | Buy at 104.8; the last 0.02 HYPE lapses (under 0.05) | 0.21 HYPE; e_avg 104.1 |
| 17:42 | Tranche 2 conditions hold (table below) | 9.8 | Q2 0.68 HYPE: slices at 17:42 and 17:43 | 0.46 + 0.22 HYPE |
| 17:43 | Position complete | 9.8 | No third tranche | 1.34 HYPE; 12.8M tokens; e_avg 104.6 |

**Why candidate 1 failed.** A fall still in progress makes new lows in S5 and S6, so the Timeframe Score falls far under its 65-point floor and the episode is REJECTED at its first evaluation (section 9.6). A new candidate then needed a close 10% under 105, or 6 h. With A_FLOOR_MISS_WAIT true, candidate 1 would instead have stayed in WAIT, scored each minute until it passed or its window ended at 17:10 (section 9.10).

**Health Score at 17:10** (example values; section 9.3):

| Metric | Value | Points |
|---|---|---|
| H1 Exit time | W 1.36 HYPE; F 0.8 HYPE an hour: 3.4 h | 20 |
| H2 Removable depth | No outside liquidity: o = 0 | 10 |
| H3 Volume vs baseline | 21 ÷ (12 × 2.0) = 0.875 | 5 |
| H4 Outside traders | 19 wallets in 6 h | 10 |
| H5 Imbalance | I30 = +0.15 | 10 |
| H6 Selling slowdown | 1.5 ÷ max(1.8, 2.0) = 0.75 | 5 |
| H7 Volatility | σ = 2.2% | 10 |
| H8 Seller spread | Largest seller 18% of sells since t_H | 6 |
| H9, H10, H11 | No LP exit; no fee change; Montra median −4% | 3 + 3 + 3 |
| Total | Pass mark 80 | 85 |

**Timeframe Score at 17:10** (section 9.4). p_out takes out the lifts of Module B's 0.9 HYPE of buys, about 2.4%, so the raw low of 96 is 93.7 in p_out (computed). RTC = 2 × 3% + i_buy 1.0% = 7.0%, and k = 1.0.

| Segment | Test | Points |
|---|---|---|
| S1: 7 days to 24 h ago | r1 = −8%, at least −20% | 10 |
| S2: 24 h to 6 h ago | L2 104 is at least L1 70 | 20 |
| S3: 6 h to 1 h ago | New low 93.7 under E 102.5; last close 101.6 ≥ 93.7 × 1.07 = 100.3 | 10 |
| S4: 60 to 15 min ago | L4 98.7 ≥ E 93.7, but under 100.3 | 15 |
| S5: 15 to 5 min ago | No new low | 15 |
| S6: last 5 min | No new low | 10 |
| Total | Pass mark 80 | 80 |

**Tranche 1 size** (section 9.8): Q1 = min(R_A 10, N1 2.5, q_impact 0.68, q_exit about 14, 25% × 21 HYPE of 6 h organic volume = 5.25) = 0.68 HYPE. Its slices need 1.8 HYPE and then 2.64 HYPE of organic volume in the last 60 min (volume_share); there were 3.5 HYPE.

**Tranche 2 at 17:42.**

| Condition | Value | Met |
|---|---|---|
| A fresh pass after 17:11 | Health 84; Timeframe 80, tranche 1's lifts taken out | Yes |
| 30 min since tranche 1's last fill | 31 min | Yes |
| Executable price ≥ 97% of e_avg | 104.8 ≥ 101.0 | Yes |
| Mid above L_ep | 101 above 100 | Yes |
| Still a dip; not severe | 101 ≤ 105 (70% of H); Dmax 36% | Yes |
| OPEN: no sale, no invalidation | True | Yes |
| net_buy, both modules, 24 h | 0.9 + 0.66 + 0.68 = 2.24 ≤ 3.02 HYPE | Yes |
| volume_share at 17:43 | Ours 1.34 ≤ 25% of organic 6.0 HYPE | Yes |

**Exit levels for this position** (section 9.9; computed for selling 3.2M tokens, 25% of Q0):

| Exit | Trigger here | Action |
|---|---|---|
| Ladder 1.5× | x ≥ 157.0: mid about 163 | Sell 3.2M tokens: about 0.50 HYPE |
| Ladder 2.0× and alert | x ≥ 209.3: mid about 217 | Sell 3.2M tokens: about 0.67 HYPE; owner alert; trail armed |
| Ladder 3.0× | x ≥ 313.9: mid about 327 | Sell 3.2M tokens: about 1.0 HYPE |
| Trail | Once armed: mid 30% under the high water mark | Sell all that remains |
| Stop | LV ≤ 0.80 HYPE (60% of 1.34): mid about 66 | Sell all; STOPPED; Module A disarmed |
| Invalidation | A close under 85 (15% under L_ep) | No adds; alert |
| Liquidity exit | LV quote impact above 25% (1.9% now) | No adds; sell down to 15% |
| Time review | 7 days after 17:10, with no ladder step | Owner review flag |

**A later ladder step** (example). On day 3 a green candle with 1.2 HYPE of organic net buying closes at MC 163. A quote for 3.2M tokens gives x = 157.1, which is 1.50 × e_avg. Module A sells them for 0.50 HYPE: within 50% of 1.2 HYPE, at 0.63% impact. The tokens came from the oldest lot and cost 0.33 HYPE, so about 0.17 HYPE is realized before gas. The episode becomes EXITING: no more adds.

**Outcome.**
- Module B absorbed 0.9 HYPE of early selling, then stopped while the selling was heavy.
- Module A rejected the candidate that opened during the fall. It bought only after the lows held: 1.34 HYPE in two tranches, 13.4% of P and 3.4% of T.
- Depth, not the budget, set the size: q_impact bound each tranche. The other 8.66 HYPE of P was never used.

**Sections used:** 7.2 to 7.4, 8.2, 8.4, 9.2 to 9.6, 9.8 to 9.10, 10.2.

### 16.5 A rally

**Setup.**
- Token age 30 days; Module B in NORMAL; MC 118 at 12:59. Organic volume over the last 60 min: 7.5 HYPE.
- Module B: lots cost 2.2 HYPE (21.4M tokens; LV 2.36 HYPE); H_B 2.8 HYPE; s_B 46%. Its last buy, at 12:40, paid 121.0 per token, so VB = 121.0 until 13:40.
- Module A: an OPEN episode with e_avg 78.0 and Q0 15.0M tokens (cost 1.17 HYPE), no sale yet.

| Time | Event | Rule | Action | Amounts |
|---|---|---|---|---|
| 13:01 | Candle 13:00 green: NB 0.8 HYPE; mid 120.6 | 8.5 step 10 | Module B plans 0.20 HYPE: x 116.7 under VB 121.0. Wait `below_last_buy` | 0 |
| 13:01 | The minute is free | 9.9: ladder | Module A: x 116.3 is 1.49 × e_avg, under the 1.5× level | 0 |
| 13:02 | Candle 13:01 green: NB 1.0 HYPE; mid 123.9 | 8.5 step 10 | Module B plans 0.25 HYPE: x 119.8 under 121.0. Wait | 0 |
| 13:02 | The minute is free | 9.9, 9.10 | Module A ladder step 1: x 119.4 is 1.53 × e_avg. Sells 25% of Q0 | 3.75M tokens for 0.45 HYPE |
| 13:03 | Candle 13:02 green: NB 1.2 HYPE; mid 126.3 | 8.5, 8.7 | Module B: x 122.0 ≥ 121.0. Sells 0.30 × jitter 0.95 | 0.28 HYPE |
| 13:04 | Candle 13:03 green: NB 0.9 HYPE; mid 128.4 | 8.5, 8.7 | Module B sells 0.225 × jitter 0.93 at x 124.1 | 0.21 HYPE |
| 13:05 | Candle 13:04 red: NS 0.6 HYPE; mid 125.5 | 8.4 step 9; 10.2 | Mid above VS 121.2: wait `above_last_sell`. The 300 s gap also binds | 0 |

Module A's 13:02 sale met every execution rule of section 9.9: 0.45 HYPE is within 50% of the candle's 1.0 HYPE; its impact was 64 bps; our last buy was 22 min earlier, with outside trades since; this minute's jitter factor was 1.0 (it is never above 1).

> **Rule:** In one minute Module B goes first, because its trade answers the candle that just closed. Module A's ladder sale takes the next free minute (section 9.10).

**Outcome.**
- The bot sold 0.94 HYPE into 3.9 HYPE of organic net buying: 24% of it.
- Module A realized about +0.16 HYPE: 0.45 HYPE for tokens that cost 0.29 HYPE. Module B sold above its average cost of 103.0, about +0.08 HYPE.
- These gains raise hot HYPE above what is required, so the next sweep sends about 0.23 HYPE to cold (section 5.2).
- s_B fell from 46% to 39%, inside the band. The mode stayed NORMAL: I30 was far above 0.2, so not HIGH.

**Sections used:** 5.2, 5.6, 8.2, 8.4 to 8.7, 9.9, 9.10, 10.2.

### 16.6 A failure, a pause and the owner's resume

**Setup.** Token age 15 days; state RUNNING; Module B in NORMAL; hot HYPE 12.7 HYPE. Prices move fast, and SLIPPAGE_BPS is 50 bps.

**Path 1: the failed-transaction limit.**

| Time | Event | Rule | Action | Amounts |
|---|---|---|---|---|
| 14:02 | Module B buy sent | 11.3 steps 5 to 7 | Receipt polled for up to 180 s | 0.25 HYPE |
| 14:05 | No receipt after 180 s | 11.5: maybe-sent | Same bytes only; no new send; failure 1 | None |
| 14:06 | Receipt found: the buy mined | 11.5; 11.3 step 8 | Booked from the receipt | 0.25 HYPE; gas about 0.0001 HYPE |
| 14:11 | Module B sale: the gas estimate reverts | 11.3 step 4 | Intent refused and released; failure 2 | 0 |
| 14:19 | Module B buy reverts TooLittleReceived | 10.1: SLIPPAGE_BPS | Failure 3 in 30 min: FAILED_TX_LIMIT reached | Gas about 0.0001 HYPE, Module B's loss; 0.30035 HYPE released |
| 14:19 | Token PAUSED | 10.3, 10.5 | Incident opened; CRITICAL alert; Module B in RISK (Stop) | None |
| 14:19 to 15:25 | The pause holds | 9.10, 10.3 | No new send: no trades, no Module A exits, no collects or sweeps | 0 |
| 15:19 | Alert repeats | 12.1: ALERT_REPEAT_MIN 60 min | Second CRITICAL alert | None |
| 15:25 | Owner reads the incident on the Risk Center | 10.4 | Resumes with a reason (POST /api/operator/resume); audited | None |
| 15:30 | No RISK cause for 5 min | 8.2 | Module B back to NORMAL | None |
| 15:31 or later | First possible trade | 8.9 rule 3 | Only on candles that closed after 15:30 | None |

By 15:25 all three failures are more than 30 min old, so the failure window is empty. The resume moves no loss baseline (section 10.3).

**Path 2: a reconciliation mismatch.** Yesterday Module B realized 0.3 HYPE of losses. The 00:00 UTC recompute reset loss_today_B, so hot_required rose by 0.3 HYPE: a shortfall.

| Time | Event | Rule | Action | Amounts |
|---|---|---|---|---|
| 00:00 | Daily recompute finds a shortfall | 5.2: daily recompute, step 6 | Top-up suggestion to the owner | 0.3 HYPE |
| 09:00 | Owner sends HYPE from cold to hot, not yet booked | 5.2: top-ups | None | 0.3 HYPE |
| 09:00 | Next tick: chain 0.3 HYPE above expected | 5.8: tolerance max(0.001, 0.1% × 12.7) = 0.0127 HYPE | PAUSED; incident; CRITICAL alert: "balance rose" | None |
| 09:20 | Owner runs `book_topup` with the tx hash, plus resume | 5.3, 5.8 | Agent checks: mined; plain transfer from cold to this hot wallet | top_up_from_reserve 0.3 HYPE |
| 09:20 | Difference 0 | 5.8 | RUNNING; Module B in RISK until 09:25 | None |

**Outcome.**
- Both paths pause the token and alert the owner at once.
- While PAUSED nothing new is sent; sends already signed still settle.
- Only the owner resumes, and each resume is audited. Trading restarts on fresh candles, never on the ones it missed.

**Sections used:** 5.2, 5.3, 5.8, 8.2, 8.9, 9.10, 10.1, 10.3 to 10.5, 11.3, 11.5, 12.1, 12.3.

## Appendix A. Changes from Version 1.0

This appendix maps each finding of the review of Version 1.0 to the place where Version 2.0 resolves it.

- **C1 to C36** are the review's 36 issues, in its order. Its own check refuted three of them (C31, C35 and C36) and left one uncertain (C17). They are answered anyway.
- **M1 to M8** are the eight items the review found later.
- **R1 to R5** are the five items Version 1.0 lost against the first design. The owner asked for them back.
- Version 1.0 section numbers are its body's numbers. Its contents list was off by one (C34; see A.10).

### A.1 Objective, scope and conduct

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **C9** "Capital preservation first; no trade is valid" against the owner's wish for a moving chart | New objective: real money against real flow. "No trade" stays valid; a moving chart is a non-goal | 1.1, 1.2 |
| **C30** Clash with the volume-first design | Volume-first rejected; volume is never an objective | 1.1, 1.2 |
| **C24** The ban on trading "solely" for volume is an intent, with no check | Testable rules: outside trade between sides, 300 s gap, volume share, minimum flow | 8.8, 10.2, 14.4 |
| **C11** "No random or artificial trades" against ELYMM's quiet buys | QUIET_BUYS fixed off; the agent refuses to start otherwise | 8.1 |
| **C12** "Avoid self-trading" against the unwind buy-back loop | Loop reverted; UNWIND fixed off; no opposite trade without an outside trade | 1.3, 8.1, 10.2 |
| **C35** The AI's role is unclear (refuted by the review) | AI is advisory: it may only make trading stricter, such as a smaller size or a pause up to 120 min | 1.4, 9.6, 10.3 |
| **C36** Suggested Python stack differs from ELYMM (refuted by the review) | Not adopted; ELYMM is the base | 1.3, 4.1 |
| **C34** Contents list off by one from section 5 | Contents built from the headings; numbering map in A.10 | Appendix A |

### A.2 Module B

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **C1** Module B has no state in which it acts: "Normal: monitor only" | Seven modes cover every case, each with an action; "monitor only" removed | 8.2, 8.3 |
| **C5** "Exposure outside the approved range" is undefined | Inventory band: token share 10% to 60%, at liquidation value | 8.6 |
| **C18** "Healthy" is both a range and "about 2×" | HIGH: 2.0× baseline and imbalance within 0.2. LOW: under 0.8× | 8.2 |
| **C19** The baseline is undefined | Median 30-min organic volume; 72 h lookback; 24 samples; floor 1 HYPE | 7.4 |
| **C29** "Pause when healthy" against ELYMM selling into buying | HIGH pauses buys only; sales into buying continue | 8.3, 8.9 |
| **C13** "Stop buying when selling is unusually high" against ELYMM buying after red candles | SELL-OFF stops Module B; Module A buys only after lows hold | 8.2, 8.4, 9.4, 9.10 |

### A.3 Module A

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **C2** Both 100-point scores are undefined | Health: 11 metrics with bands. Timeframe: 6 disjoint segments. Missing data scores 0 | 9.3, 9.4 |
| **C17** The scores may count one event twice (uncertain) | Each measurement earns points once, in one score and one window | 9.3, 9.4 |
| **C8** The trigger needs the price 24 h ago; 7-day windows | 1-min series from stored swaps, with API backfill; fall measured from the 24 h high | 7.2, 9.2 |
| **C25** Moves of +0.3% to +1.2% scored as stabilization, below round-trip cost | Cost floor: a signal must clear 2 × fee + impact, 7% on 3% | 9.5 |
| **C23** Our own trades can cause the trigger | Own sells capped at 10% of sells; p_out removes our buys' lifts | 9.2, 9.4 |
| **C20** The severe-decline review is undefined | Owner approves one tranche within 120 min; otherwise REJECTED | 9.2 |
| **C15** $1,000 example against a $500 module cap | Position ceiling P from C_A; tranches of 25% of P; all in HYPE | 9.8 |
| **C21** No sizing formula | Q_k = min(headroom, tranche, impact, exit impact, volume share) | 9.8 |
| **C3** The exit plan is undefined | Ladder at 1.5×, 2×, 3×; trail; stop at 60%; invalidation; liquidity exit; time review | 9.9 |
| **M7** Adds are undefined against the rolling 24 h trigger | H frozen at the trigger; tranche 2: fresh pass, 30 min, 97% of entry | 9.2, 9.8 |
| **M8** The trigger's price unit is unstated; no market-wide input | Measured in HYPE; H11 scores the Montra-wide context | 9.2, 9.3 |

### A.4 Treasury and accounting

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **C22** Every amount in USD, but fees arrive in HYPE | All amounts in HYPE, stored in wei; USD only for display | 5.1 |
| **C14** "Fees credited to the trading reserve" against ELYMM's funding | Splitter slot collected to hot; excess swept to cold; each class booked | 3.3, 5.2 |
| **C26** Self-rebate could count as income | Booked as self_rebate, apart from fee income | 5.4 |
| **C16** When a reservation is released is unclear | Reserved at intent; finalized on fill; released on refusal, revert, expiry or drop | 5.5 |
| **C6** "Module B acts after Module A" leaves ownership unclear | Lots tagged by module; each module sells only its own; separate budgets | 5.6, 9.10 |
| **M2** Mark-to-market against liquidation value | Liquidation value from one quoteExactIn; P&L after fees, gas and slippage | 5.7 |
| **M3** Holder rewards would trip reconciliation | holder_reward is an expected ledger type | 5.3, 5.4, 5.8 |
| **M4** No gas reserve | GAS_RESERVE_HYPE 0.1 HYPE kept in hot; sales allowed below it | 5.2, 10.2 |

### A.5 Risk limits and owner control

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **C4** Hard limits and emergency stop without values | Risk-limit table: defaults, hard ceilings and effects | 10.1 |
| **C10** Loss limits, while the live bot had removed them | Finite limits restored; they switch the token to REDUCE_ONLY | 10.1, 10.3 |
| **M6** Owner control is gone; a resume could be automatic | Owner actions table; only the owner clears a stop, except the daily reset | 10.3, 10.4, 12.3 |

### A.6 Execution and signing

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **C31** A restricted signer is infeasible on an EOA (refuted by the review) | Hot and cold wallets; signer allowlist and intent match | 4.2, 11.4 |
| **C32** Generic checks that do not apply on Montra | Real cases only: no partial fills, no cancels; maybe-sent handling | 2.2, 5.5, 11.5 |
| **M5** Montra's RPC limits are never checked | Weights and send route stated; RPC budget; failure limit 3 in 30 min | 2.6, 6.3, 10.5, 11.6 |

### A.7 Data and data model

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **C33** ELYMM gives imbalance 0 at zero volume | NULL under 3 qualifying swaps; a test on NULL is not met | 7.3, 8.2 |
| **M1** Records lack token, module, cost basis and intent links | Every record keyed by tokenId; lots carry module and cost; sends carry the intent id | 13.1, 13.2 |

### A.8 Token universe, launch and liquidity

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **C7** Module A reads like a multi-token scanner | One token now; per-token keys; MAX_ACTIVE_TOKENS 1; portfolio caps | 6.2, 6.3, 6.4 |
| **C28** Launch choices and the fee route are not specified | Tier, route, anti-snipe window, first buy; 26-step checklist | 3.1 to 3.6 |
| **C27** Liquidity provision is infeasible as written | LP_ENABLED false; economics and a gate; a later phase | 2.4, 3.2, 11.6, 14.3 |

### A.9 Items restored from the first design

| Version 1.0 issue | Version 2.0 resolution | Section |
|---|---|---|
| **R1** The front-running (MEV) section is gone | Platform facts, controls and a Protection Center page; no guarantee claimed | 2.6, 11.1, 11.2, 12.2 |
| **R2** The risk-limit table is gone | Every limit has a default, a unit, a hard ceiling, an effect and a status | 10.1 |
| **R3** "Approved tokens only" is gone | Registry, verification gate and owner approval; the token_approved check | 6.1, 6.2, 10.2 |
| **R4** Every amount is in USD, but fees arrive in HYPE | HYPE in wei everywhere; USD only as a labelled display value | 5.1, 12.2 |
| **R5** The pool's fee tier is never mentioned | Launch choice and its economics; cost floor on every signal | 2.3, 3.2, 9.5 |

### A.10 Version 1.0 numbering

Version 1.0's contents list has 14 entries; its body has 15 sections. The contents leave out body section 5, "Module A: Market Health Scoring", so from there on each contents number is one lower than the body's. Version 2.0 builds its contents from its own headings.

| Version 1.0 body section | Number in Version 1.0's contents | Version 2.0 section |
|---|---|---|
| 1 Project Overview and Design Principles | 1 | 1 |
| 2 Shared System Architecture | 2 | 4 |
| 3 Treasury and Accounting Model | 3 | 5 |
| 4 Module A: Smart Dip Management | 4 | 9.1, 9.2 |
| 5 Module A: Market Health Scoring | Missing | 9.3 |
| 6 Module A: Multi-Timeframe Measurement and Scoring | 5 | 9.4, 9.5 |
| 7 Module A: Purchase, Position and Exit Rules | 6 | 9.6 to 9.9 |
| 8 Module B: Adaptive Market Management | 7 | 8.1 to 8.8 |
| 9 Module B: Measurements, Stopping and Resume Rules | 8 | 7, 8.2, 8.9 |
| 10 Worked Scenario: $2,000 Treasury and No Buyers | 9 | 16.2 |
| 11 Shared Risk, Execution and Emergency Controls | 10 | 10, 11 |
| 12 Data Model and Technical Components | 11 | 4.1, 13 |
| 13 Testing and Deployment Roadmap | 12 | 14 |
| 14 Proposed Settings Register | 13 | 15 |
| 15 Glossary and Developer Handoff Checklist | 14 | Appendices B and C |

New in Version 2.0, with no Version 1.0 counterpart: section 2 (Montra facts), section 3 (launch parameters), section 6 (token universe), section 12 (monitoring, alerts and dashboard) and the worked scenarios of section 16 other than 16.2.

## Appendix B. Glossary

Terms as this document uses them. Settings names are in section 15.

| Term | Meaning |
|---|---|
| Anti-snipe fee | A launch buy fee that falls from 99% to the pool fee, over 300 s here. Sales never pay it (section 3.4). |
| Approved token | A registered token that passed the verification gate and was approved by the owner. Only approved tokens trade (section 6.1). |
| Audit log | Append-only, hash-chained record of owner commands, state changes, approvals and trades. It never expires (section 12.3). |
| Average entry (e_avg) | HYPE spent on an episode's buys, fees included, divided by the tokens received (section 9.8). |
| Band (inventory band) | Module B's token share s_B is kept between 10% and 60% (section 8.6). |
| Baseline (base) | The median organic volume per 30 min over the last 72 h; at least 1 HYPE (section 7.4). |
| bps | Basis point: 100 bps = 1%. |
| Candidate | A new Module A episode, opened when the trigger holds (section 9.2). |
| Candle | A 1-minute price bar built from stored swaps. Red closes below its open, green above it, flat otherwise (section 7.2). |
| Capital | The hot wallet's value: its HYPE plus the quoted sale value of its tokens (section 10). |
| Ceiling (C_A, C_B) | The most a module may have committed at cost: open lots, reservations and today's realized losses (section 5.2). |
| Chain-covered | A minute whose blocks the swap ingest has fully read. An uncovered minute is a gap (section 7.2). |
| Cold reserve | Holds the reserve; its key is never on the server. The only transfer destination (section 4.2). |
| Collection cycle | distribute() on the FeeSplitter, then collect() of the hot slot, booked from the Collected log (section 5.2). |
| Correlation id | The id that links one intent's records: checks, send, fill, ledger entries and audit (section 11.3). |
| Cost floor | A_COST_FLOOR_K × RTC. A Module A price signal counts only above it (section 9.5). |
| Counter-trader | An outside wallet that keeps taking the other side right after our trades. Its flow is not organic (section 7.1). |
| Creator side | The fee route's share of each trade: 2.6% on the 3% tier, below the LP line (section 2.3). |
| D, Dmax | Module A's fall from the 24 h high: now (D), and at its deepest since the high (Dmax) (section 9.2). |
| Decision record | The stored inputs, scores, checks and result of one evaluation (section 13). |
| Depth cap | The trade size whose quote uses 70% of the impact limit (DEPTH_TARGET_PCT; section 8.7). |
| Drawdown limit | MAX_DRAWDOWN_PCT: capital this far under its peak switches the token to REDUCE_ONLY (section 10.1). |
| Dump | Module B: from its first buy into a red run until a close regains the run's open, or 24 h (section 8.7). |
| Dust | A remainder worth less than MIN_TRADE_QUOTE, 0.05 HYPE (section 9.2). |
| E | The lowest p_out close from the 24 h high up to a given minute (section 9.4). |
| ELYMM | The owner's Node.js and MongoDB trading agent; the base this design builds on. |
| EMERGENCY | Token state: nothing new is signed. Only the owner clears it, with a confirm phrase (section 10.3). |
| Episode | One Module A dip case, from its trigger to REJECTED, EXPIRED or CLOSED (section 9.2). |
| Episode low | The lowest 1-minute close from the trigger to the episode's end. The re-entry rule uses it (section 9.2). |
| Executable price (x) | HYPE per token from a latest-block quote, after the fee and impact (sections 8.5 and 9.9). |
| Fee tier | The pool's total fee per trade, as a share of its HYPE side: 1%, 2%, 3%, 5% or 10% (section 2.3). |
| FeeSplitter (splitter) | Montra's contract that splits the creator side among fixed slots; here hot 8,000 and cold 2,000 of 10,000 (section 3.3). |
| First buy | The creator's buy inside the launch transaction. Nobody can trade ahead of it; no anti-snipe fee (section 3.5). |
| Floor miss | Health under 60 points or Timeframe under 65 points before the first fill: the episode is REJECTED (section 9.6). |
| Gas reserve | GAS_RESERVE_HYPE, 0.1 HYPE kept in the hot wallet for gas; never traded or swept (section 5.2). |
| Graduation | The point at 28,200 ticks, about 16.8× the opening price. It changes no fee (section 2.4). |
| H_B | Module B's available HYPE: C_B less its open cost, reservations and today's realized losses (section 8.6). |
| Headroom | What a module may still commit: its ceiling less what is committed and reserved (section 5.2). |
| Health Score | Module A's 0 to 100 point score of flow and liquidity (section 9.3). |
| HIGH | Module B mode: busy, balanced organic flow. Buys pause; sales into buying continue (section 8.2). |
| High water mark (HW) | The highest raw 1-minute close since an episode's first fill (section 9.9). |
| Hot cap | The most the hot wallet may hold at cost: both ceilings plus the gas reserve (section 5.2). |
| Hot wallet | The per-token trading wallet whose key is on the server (section 4.2). |
| I30 (imbalance) | (Organic buys − organic sells) ÷ (buys + sells) over 30 min; NULL with fewer than 3 qualifying swaps (section 7.3). |
| Impact | A quote's shortfall against the mid, beyond the fee. The price itself moves about twice as far (section 9.5). |
| Intent | A module's proposed trade, recorded before its reservation, checks and send (section 4.4). |
| Invalidation | A 1-minute close more than 15% under L_ep: no more adds; exits continue (section 9.9). |
| L_ep (post-trigger low) | The lowest 1-minute close from the trigger to the first fill (section 9.2). |
| Ladder | Module A's sales of 25% of Q0 at 1.5×, 2.0× and 3.0× the average entry (section 9.9). |
| Launch wallet | The wallet that sends the launch; registered as creator before launch (section 3.6). |
| Ledger | The append-only record of every HYPE and token movement, in wei (section 5.3). |
| Liquidation value (LV) | The HYPE received for selling a whole holding at once, from one quoteExactIn call (section 5.7). |
| Lot | A token holding tagged with its module, its episode for Module A, and its cost basis (section 5.6). |
| LOW | Module B mode: thin trading. Buys at half share; sales only at the band maximum (section 8.2). |
| LP line | 49,600 ticks, about 142.6× the opening price. After 10 min in total beyond it, the LP fee starts (section 2.4). |
| Market cap (MC) | Price × total supply. Section 16 shows prices as market caps in HYPE. |
| Maybe-sent | A send whose fate is unknown. Only the same signed bytes may be re-sent (section 11.5). |
| Mid | The pool's current price, before fee and impact. |
| minOut | The least output a swap accepts: the latest quote less SLIPPAGE_BPS (section 11.3). |
| Mode | Module B's state: EMERGENCY, RISK, SELL-OFF, WARMUP, HIGH, LOW or NORMAL (section 8.2). |
| Module A | Scored Dip Entry: staged buys after large, scored falls, with automatic exits (section 9). |
| Module B | Flow Support: buys part of real outside selling and sells part of real outside buying (section 8). |
| NB, NS | Organic net buying and organic net selling, in HYPE, over a candle or run (sections 8.4 and 8.5). |
| NORMAL | Module B mode when no other mode applies; both sides trade by rule (section 8.2). |
| Opening market cap (MC0) | A row's market cap at launch: 42.27 HYPE on the HYPE rows (/api/config 2026-11-27). |
| Organic | Swaps by wallets outside the registry, counter-traders excluded (section 7.1). |
| Owner capital | HYPE or tokens the owner puts in, the first buy included. Never fee income (section 5.4). |
| Owner lots | First-buy tokens not assigned to Module B. The system never trades them (section 3.5). |
| p_out | The price series with the lifts of our own buys taken out, from the 24 h high on (section 9.4). |
| Paper trading | The full decision path with fills simulated and nothing sent (section 14.2). |
| PAUSED | Token state: no new send of any kind; sends already signed still settle. The owner resumes (section 10.3). |
| Pilot | The first capped live period: at least 14 days and 30 live trades (section 14.4). |
| Position ceiling (P) | The most one Module A episode may hold at cost: A_POSITION_CEILING_PCT of C_A (section 9.8). |
| q_exit | The largest buy after which selling all the episode's tokens still quotes at most 15% impact (section 9.8). |
| q_impact | The largest buy that quotes at most MAX_IMPACT_BPS, 100 bps (section 9.8). |
| Qualifying swap | An organic swap of at least 0.015 HYPE (METRIC_MIN_SWAP_HYPE). Counts of swaps and traders use only these (section 7.1). |
| Quote asset | The asset a pool prices in. Here it is HYPE. |
| quoteExactIn | The router's quote for an exact input. It prices every trade and valuation. |
| Re-entry | After an episode ends, a new candidate needs a close 10% under its low, or 6 h (section 9.2). |
| Reconciliation | The per-tick check that the hot wallet holds what the ledger says (section 5.8). |
| REDUCE_ONLY | Token state after a loss limit: no buys; sales only into outside buying (section 10.3). |
| Registry | The token registry (approved tokens) and the wallet registry (our own wallets, with roles) (sections 6.1 and 7.1). |
| Replay | Running the live code on recorded swaps (section 14.2). |
| Reservation | An amount held against a module's budget from intent until fill or release (section 5.5). |
| Reserve | The part of treasury value no module may use: at least 60% (section 5.2). |
| RISK | Module B mode: no trades (Stop), or sales only (Reduce-only) (section 8.2). |
| Round-trip cost (RTC) | 2 × the pool fee + the planned buy's impact: about 7% on the 3% tier (section 9.5). |
| Route proof | One small live send of each non-swap kind, run by the owner before live (section 11.6). |
| RUNNING | Token state with no stop in force (section 10.3). |
| s_B | Module B's token share: TV_B ÷ (TV_B + H_B) (section 8.6). |
| Sandwich | An outside trader swaps our side just before our trade and back just after, within 5 s (section 11.2). |
| Seed | The pool's launch liquidity: the whole supply, in one locked position (section 2.2). |
| Self-rebate | The part of the fees on our own trades that returns through our fee slot. Never income (section 5.4). |
| SELL-OFF | Module B mode for heavy, broad selling. Module B stops; Module A may evaluate (section 8.2). |
| Severe | A Module A candidate whose fall passed 50%. It needs the owner's approval (section 9.2). |
| Slice | One send of a tranche, with its own reservation (section 9.8). |
| Stop (Module A) | Liquidation value at or under 60% of remaining cost: sell all; Module A disarmed (section 9.9). |
| Sweep | The agent's transfer of hot HYPE above what is required to the cold reserve (section 5.2). |
| T (treasury value) | The hot wallet's value + the token's cold sub-account + fees not yet collected (section 5.2). |
| Tick | One agent cycle: every TICK_MS, 5,000 ms. |
| Timeframe Score | Module A's 0 to 100 point score of price structure over six disjoint segments (section 9.4). |
| Token age | The latest block time minus the launch time (section 7.6). |
| Top-up | The owner's transfer from cold to hot, booked with its transaction hash (section 5.2). |
| Trail | After 2.0×, sell all once the mid falls 30% under the high water mark (section 9.9). |
| Tranche | One of Module A's two staged buys, each at most 25% of P (section 9.8). |
| TV_B | The liquidation value of Module B's lots (section 8.6). |
| U | Fees owed to our slots but not yet collected. Counted in T, never spent (section 5.2). |
| VB, VS | VWAP of registry buys (VB) or registry sells (VS) over the last 60 min (sections 8.4 and 8.5). |
| Verification gate | The checks a token passes before the owner may approve it (section 6.1). |
| VWAP | Volume-weighted average price. |
| WARMUP | Module B mode for a new token, at half shares and caps, until the baseline is ready (section 8.2). |
| wei | The smallest unit of HYPE: 1 HYPE = 1,000,000,000,000,000,000 wei. |
| x_v | The HYPE depth the seed acts as at the current price (section 9.8). |

## Appendix C. Developer Handoff Checklist

This checklist is for the developer. For each delivery phase of section 14.3 it lists the work, the ELYMM files it touches and the checks that close it. Then come the prerequisites for go-live, and which settings are new.

It is an "ELYMM today" list: paths are in ELYMM on branch feat/candle-strategy (commit 14d0430). "14.1 rows" means the test matrix of section 14.1. Each phase ends with the "Done when" of section 14.3.

### C.1 Work by phase

**P0. Clean-up (2 to 3 days).** Done when the suite is green and all three checks are in ORDER.

| Work | ELYMM today: files | Acceptance check |
|---|---|---|
| Put opposite_side_gap, volume_share and net_buy back in ORDER | src/risk/checks.js, src/risk/index.js | Each refuses at its limit and passes just under it |
| Raise the candle-mode opposite-side floor from 10 s to 120 s; default 300 s | src/config.js (MIN_OPPOSITE_GAP_SEC) | 119 s refused at start; 120 s accepted |
| Fix the red suite: 47 of 1,611 tests fail | The failing tests and the code they cover | npm test passes with the network blocked |
| Fix doc drift in limit values | .env.example, README.md, docs/API.md | Documented values match the code |

**P1. Registries, measurement and launch prep (about 1.5 weeks).** Done when metrics match a hand-checked sample and each send kind is proven.

| Work | ELYMM today: files | Acceptance check |
|---|---|---|
| Token and wallet registries; verification gate; start gate | New collections; src/montra/registry.js, src/market/pool.js | A 2% tier read against a 3% record stops the start |
| tokenId on every record; one lease per token | src/db/index.js and the other src/db/ files; src/db/lock.js | Every query names tokenId; a second agent for a token is refused |
| Trader attribution by Montra's rule | src/market/ingest.js | A swap through another router names the receiving wallet |
| Organic metrics; 7 windows; NULL imbalance; qualifying swaps | src/market/metrics.js | Metrics match a hand-checked sample |
| Candles with organic, counter and registry flows; volume baseline | src/engine/candles.js, src/agent/marketStep.js | Baseline ready about 18 h after a replayed launch |
| Backfill from the launch block; API candles for gaps only | src/market/ingest.js; a new Montra API client in src/montra/ | No block missing from launch to the cursor |
| Data gates: freshness, ingest lag, price check, liquidity drop, completeness | src/market/anomalies.js, src/market/price.js | A stuck ingest blocks every trade, not only logs |
| Montra-wide context for H11 | New, beside the API client | Under 20 values, or data over 60 min old, scores 0 |
| Launch-day checks | scripts/check.js (npm run check) | Checklist step 19 passes |
| Route proofs for each send kind | src/api/operator.js, src/send/allowlist.js | Each kind proven once on the current host |

**P2. Treasury, alerts and audit (about 2 weeks).** Done when receipts reconcile to the wei and a forced mismatch pauses and alerts.

| Work | ELYMM today: files | Acceptance check |
|---|---|---|
| Ledger, lots, module budgets, reservations, balances | New collections; replace src/exec/portfolio.js and src/db/portfolio.js | Two intents race for the last 1 HYPE: one reserves |
| Treasury value, daily recompute, sweeps to cold only | src/funding/claim.js, src/funding/gas.js | T 40 HYPE gives ceilings 10 and 5 HYPE and a hot cap of 15.1 HYPE |
| Book every send with its block and gas | src/send/steps.js, src/send/receipts.js, src/db/sends.js | Receipts reconcile to the wei |
| Self-rebate split from the Collected log, not per fill | src/funding/claim.js, src/agent/pendingTrades.js | The self-rebate rows of 14.1 pass |
| Reconciliation every tick; balances never overwritten | src/agent/marketStep.js; a new reconciler | A forced mismatch pauses and alerts |
| Transfers only to the cold reserve | src/send/allowlist.js | Any other destination: refused; EMERGENCY |
| Loss limits from the ledger, as REDUCE_ONLY | src/agent/limitEffects.js, src/risk/checks.js | Daily limit: no buys, sales into buying; clears at 00:00 UTC |
| FAILED_TX_LIMIT: 3 failures in 30 min | src/send/sender.js, src/agent/recover.js | Failures at 0, 16 and 31 min: no pause; 3 in 30 min: PAUSED |
| Alerts (Telegram, webhook) and the supervisor | New; ecosystem.config.js; src/redact.js | A test alert on every route; a silent agent raises CRITICAL |
| Audit chains; configuration hash at start | A new audit_logs collection; src/db/commands.js | Editing one entry breaks its chain |
| Owner commands: bookings, inventory, budgets, approvals | src/api/operator.js, src/agent/commands.js, src/api/auth.js, src/api/ratelimit.js | Each is audited; a 401 is logged with its source |

**P3. Module B (about 2 weeks).** Done when the Module B rows of 14.1 and its same-code test pass.

| Work | ELYMM today: files | Acceptance check |
|---|---|---|
| Buy and sell rules from the candle strategy | src/engine/candleSignal.js, src/engine/candles.js | The Module B rows of 14.1 pass |
| Seven modes with hysteresis; band; caps; minimum flow | New, beside src/engine/candleSignal.js; src/agent/tick.js | The SELL-OFF, LOW, HIGH and WARMUP rows pass |
| Take quiet buys and the unwind out of the tick | src/agent/tick.js, src/engine/quietBuy.js, src/engine/unwind.js | QUIET_BUYS or UNWIND true: the agent refuses to start |
| Renamed settings; old names refused | src/config.js | CANDLE_BUY_SHARE_PCT set: the agent refuses to start |
| outside_trades_between; 5 s sandwich window; shortfall alert; gas-cost cap; TIP_GWEI | src/risk/checks.js, src/send/fees.js, src/exec/live.js | The outside-trade and execution rows of 14.1 pass |
| Replay port for Module B | src/learn/replay/ | The same-code test passes |

**P4. Module A (about 3 weeks).** Done when the Module A rows of 14.1 and its same-code test pass.

| Work | ELYMM today: files | Acceptance check |
|---|---|---|
| Trigger, episodes, re-entry, SEVERE approval | A new Module A engine; src/agent/tick.js; src/api/operator.js | Falls of 29.9%, 30.0%, 50.0% and 50.1% give the 14.1 results |
| Health and Timeframe scores; p_out; versioned bands | New; reads src/market/metrics.js | The test vectors of section 9.4 give their totals |
| Cost floor from feeBreakdown at the latest block | src/montra/ | RTC 7.0% on 3% with a 100 bps buy |
| Staged entry: q_impact and q_exit by bisection; slices | src/engine/depthSize.js, probing at least N_k ÷ 4 | The worked example of section 9.8 is reproduced |
| Exits: ladder, trail, stop, invalidation, liquidity exit, review | New | The exit and averaging-down rows of 14.1 pass |
| Replay port for Module A | src/learn/replay/ | The same-code test passes |

**P5. Replay and paper (about 1.5 weeks).** Done when the replay and paper gates pass.

| Work | ELYMM today: files | Acceptance check |
|---|---|---|
| Replay and paper for both modules | src/learn/replay/, src/exec/paper.js, src/agent/shadow.js | The gates of section 14.2 pass |
| Calibration on recorded swaps | src/learn/corpus.js, src/db/corpus.js | Bands set from TFG history and the corpus; each change is a new score version |

**P6. Dashboard (about 1 week; may overlap P3 to P5).** Done when each page reads the section 13 records.

| Work | ELYMM today: files | Acceptance check |
|---|---|---|
| The pages of section 12.2 | src/api/public.js, src/api/operator.js, src/api/sse.js | Each page reads the section 13 records |
| GET /api/audit with the operator key | src/api/operator.js, src/api/auth.js | No key: HTTP 401, audited |

**P7. Review and pilot.** Done when no critical or high finding is open and the pilot exit is met.

| Work | ELYMM today: files | Acceptance check |
|---|---|---|
| Independent security review, signer separation included | The whole repository | No open critical or high finding |
| Capped pilot on the owner's token | Live switches; pilot caps (section 14.4) | Pilot exit: 14 days, 30 live trades, the owner's sign-off |

### C.2 Before go-live

1. **Build.** At least P0, P1, P2 core and P3 (section 14.3). P2 core is the ledger, reservations, reconciliation, alerts and the audit log.
2. **Database.** A new one, never TFG's. The indexes of section 13.2 are built at start (section 13.3).
3. **Configuration.** Built from the register (section 15), never copied from another agent's .env. A_CEILING_MAX_HYPE, B_CEILING_MAX_HYPE, MAX_TRADE_QUOTE, COLD_RESERVE_ADDRESS and OWNER_ADDRESS are set; otherwise the agent refuses to start live.
4. **Owner decisions recorded.** Tier, fee route and shares, anti-snipe window, first buy, inventory share, ceilings, pilot caps and A_FLOOR_MISS_WAIT (sections 1.3, 9.10 and 15).
5. **Wallets.** A new hot wallet for the token, the cold key off the server, and every owner wallet registered before launch (sections 4.2 and 7.1).
6. **Launch-day checklist.** Steps 1 to 26 passed and logged (section 3.6).
7. **Open checks answered.** The volume sort and the HYPE quote filter, one API call each; how far back 1-minute candles go; RPC weights (sections 2.7 and 14.3).
8. **Route proofs.** One per send kind on the current host (section 11.6).
9. **Alerts.** A test alert received on every configured route since the last start (section 12.1).
10. **Paper.** Module B ran 72 h on paper, by Option 1 or Option 2 (section 14.4).
11. **Live switches.** Reconciliation passes; then the owner sets the switches, and the change is audited (section 10.4).
12. **Module A.** Live only at age 7 days or more, after 7 days of paper, with the replay and paper gates passed (sections 14.2 and 14.4).
13. **Pilot stop conditions.** In force from the first live swap until the owner signs the pilot exit (section 14.4).

### C.3 Settings: reused and new

The register in section 15 is authoritative. This section tells the developer which names ELYMM already reads.

**Renamed.** The old name makes the agent refuse to start (section 14.1).

| ELYMM name today | Version 2.0 name | Default: today, then Version 2.0 |
|---|---|---|
| CANDLE_BUY_SHARE_PCT | B_BUY_SHARE_PCT | 50%, then 25% |
| CANDLE_SELL_SHARE_PCT | B_SELL_SHARE_PCT | 25%, then 25% |
| CANDLE_HEAVY_SELL_SHARE_PCT | B_HEAVY_SELL_SHARE_PCT | 25%, then 50% |
| CANDLE_MAX_TOKEN_PCT and CANDLE_HEAVY_TOKEN_PCT | B_BAND_MAX_PCT | 80% and 100%, then 60% |

**Existing names with a new default or a new rule.**

| Name | Default today | Version 2.0 |
|---|---|---|
| OPPOSITE_SIDE_GAP_SEC | 10 s | 300 s; code floor 120 s |
| CANDLE_UP_CANDLES | 2 candles | 1 candle |
| FUNDING_MODE | off | splitter |
| GAS_RESERVE_HYPE | 0.05 HYPE | 0.1 HYPE |
| SIZE_TO_DEPTH | false | true |
| MIN_TRADE_QUOTE | none | 0.05 HYPE |
| MAX_TRADE_QUOTE | none | Required for live; pilot 1 HYPE |
| QUIET_BUYS, UNWIND, SUPPORT_MODE_ALLOWED | false | Fixed false; any other value refused |
| STRATEGY_MODE | candle | Fixed candle; any other value refused |
| CANDLE_SELL_BELOW_BUY | false | Fixed false in code |

**Existing names kept with today's default.**
- Risk limits: MAX_TRADE_PCT, MAX_IMPACT_BPS, MAX_WINDOW_MOVE_BPS, MAX_VOLUME_SHARE_PCT, MAX_NET_BUY_PCT_24H, MIN_TRADE_GAP_SEC, MAX_TRADES_PER_HOUR, MAX_DAILY_LOSS_PCT and MAX_DRAWDOWN_PCT. Their HARD_ ceilings are existing .env bounds, not register rows (section 10.1).
- Candle strategy: CANDLE_DROP_BPS, CANDLE_DROP_CANDLES, CANDLE_RISE_BPS, CANDLE_MEMORY_MIN, CANDLE_BUY_ABOVE_SELL, CANDLE_DELAY_MAX_SEC, CANDLE_SIZE_JITTER_PCT, CANDLE_BUY_FULL_SIZE, CANDLE_COUNTER_REACT_SEC, CANDLE_COUNTER_MIN_HITS and CANDLE_COUNTER_LOOKBACK_MIN.
- Funding: FUNDING_EVERY_MIN, FUNDING_MIN_CLAIM, FUNDING_AI_PCT, SPLITTER, OWNER_ADDRESS and LIVE_FUNDING_ALLOWED.
- Execution: SLIPPAGE_BPS, DEADLINE_SEC, RECEIPT_POLL_MS, RECEIPT_TIMEOUT_MS, LIVE_SWAPS_ALLOWED, MONTRA_RPC_URL, READ_RPC_URL, SEND_PER_MIN, SEND_GAP_MS, APPROVALS_PER_MIN, TRANSFERS_PER_MIN, APPROVE_UNLIMITED, DEPTH_TARGET_PCT and DEPTH_EVERY_TICKS.
- Data and identity: TICK_MS, STALE_MS, TOKEN, REGISTRY, and CHAIN_ID (99901; chainId in code today).
- Paper trading: PAPER_START_QUOTE, PAPER_START_TOKEN and PAPER_LATENCY_SEC.

**New names in the register.**
- Launch: LAUNCH_QUOTE, LAUNCH_FEE_TIER, LAUNCH_FEE_ROUTE, LAUNCH_SPLIT_SHARES, LAUNCH_ANTI_SNIPE_WINDOW_SEC, LAUNCH_FIRST_BUY_HYPE and B_START_INVENTORY_PCT.
- Treasury: USD_DISPLAY_SOURCE, COLD_RESERVE_ADDRESS, A_CEILING_PCT, B_CEILING_PCT, RESERVE_MIN_PCT, A_CEILING_MAX_HYPE, B_CEILING_MAX_HYPE, BUDGET_RECOMPUTE_UTC, SWEEP_MIN_HYPE, RECON_TOLERANCE_HYPE and RECON_TOLERANCE_PCT.
- Module B: B_WARMUP_AGE_H, B_MIN_FLOW_HYPE, B_BAND_MIN_PCT, B_MAX_TRADE_PCT, B_MAX_RUN_BUY_PCT, B_MAX_NET_BUY_PCT_24H, B_MODE_HOLD_MIN, the six B_SELLOFF_ names, B_WARMUP_SCALE_PCT, B_HIGH_VOLUME_X, B_HIGH_MAX_IMBALANCE, B_LOW_VOLUME_X, B_LOW_HOLD_MIN, B_LOW_MIN_SWAPS and B_LOW_SHARE_SCALE_PCT.
- Module A: the 35 Module A names, A_MIN_AGE_H to A_LIQ_EXIT_IMPACT_PCT plus A_OWN_SELL_MAX_PCT, A_TRANCHE_WINDOW_MIN and A_FLOOR_MISS_WAIT.
- Risk and alerts: OUTSIDE_TRADES_BETWEEN, FAILED_TX_LIMIT, FAILED_TX_WINDOW_MIN, AUDIT_RETENTION_DAYS, ALERT_WEBHOOK_URL, ALERT_TELEGRAM_CHAT_ID, ALERT_REPEAT_MIN and AGENT_STALE_SEC.
- Execution: TIP_GWEI, SANDWICH_WINDOW_SEC, FILL_SHORTFALL_ALERT_BPS, FILL_SHORTFALL_SAMPLE, MAX_GAS_COST_BPS and LP_ENABLED.
- Data: METRIC_WINDOWS, MONTRA_API_URL, SNAPSHOT_TTL_DAYS, SWAP_RETENTION_DAYS, METRIC_MIN_SWAPS, METRIC_MIN_SWAP_HYPE, the five BASELINE_ names, STALE_RISK_SEC, INGEST_MAX_LAG_SEC, WINDOW_MAX_GAP_PCT, PRICE_DISAGREE_PCT, PRICE_DISAGREE_SEC, PRICE_CHECK_EVERY_SEC, LIQ_DROP_PCT, LIQ_DROP_WINDOW_MIN and LIQ_DROP_MIN_DEPTH_PCT.
- Portfolio: MAX_ACTIVE_TOKENS, PORTFOLIO_MAX_HOT_HYPE and RPC_MAX_WEIGHT_PER_MIN.

ALERT_TELEGRAM_BOT_TOKEN is a secret kept in .env, not a setting (section 12.1).
