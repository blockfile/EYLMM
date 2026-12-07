# ELYMM: self-learning market-making agent for a Montra token

**Date:** 2026-12-01
**Status:** approved by the owner in conversation ("Paper + live switch", "Swaps + live bands", "backend only … the frontend will be created by other dev", "Public + operator", "entirely new project not moontra, i want it automatically", "okay go approach 1 … start building it")

## Why

The ELYMM concept PDF ("Self-Learning Market-Making Agent", v1.0) describes an agent that watches a token's market, reads it with an LLM, trades within hard risk limits and learns from its results. This repo builds that agent for **one token on Montra** (montramarkets.xyz, Elysium, chain 99901).

Montra is not an order book. Each token trades in one Uniswap v4 pool, a swap fills in full or reverts, and nothing can be modified or cancelled once sent. So the agent trades in two ways:

- **Swaps.** It buys dips and sells rises around a reference price.
- **Range bands** (stage 3). These are resting liquidity positions.

The research behind every Montra fact here is in `D:\projects\montra\research\` (`market-maker/`, `fee-claim/`), checked read-only on 2026-11-27. `docs NNNN` means line NNNN of `D:\projects\montra\docs\montra\llms-full.txt`. `docs 2026-12-03 NNNN` means line NNNN of Montra's docs as downloaded on 2026-12-03 (`D:\projects\EYLMM\.superpowers\montra-docs-2026-12-03.txt`, outside git; the summary is beside it; the same file is filed as `D:\projects\montra\docs\montra\llms-full-2026-12-03.txt`). Citations into the rewritten "The Montra RPC" page use it.

ELYMM is its own project. It shares no runtime with `moontra`. It copies moontra's tested Montra transport (`D:\projects\moontra\src\{rpc,montra,send}`), with those modules' tests, and adapts them.

## Decisions

| Question | Decision |
| --- | --- |
| First build | **Paper trading, with a live switch that is off by default.** |
| Strategy | **Swaps through LaunchRouter** on the Montra RPC (stage 1), plus **Uniswap v4 range bands** posted through the HyperEVM inbox (stage 3; the route was decided again after Montra's docs of 2026-12-03, and bands are now sent directly: stage 3 spec, Status). |
| Frontend | **None.** Another developer builds it. ELYMM serves a JSON API, a live event stream (SSE) and `docs/API.md`. |
| API access | **Public read endpoints, no key. Operator controls behind an API key.** |
| Funding | **Automatic.** ELYMM claims the token's creator fees itself and funds its own trading wallet (section 6). |
| Wallets | **One trading wallet.** Stage 3 adds one band wallet that only holds liquidity. Never several wallets trading the same token. |
| Stack | Node.js ≥ 22 (the test script's quoted globs need ≥ 21; Node 20 is end-of-life since 2026-04-30), CommonJS, ethers 6, MongoDB, Express, `@anthropic-ai/sdk`, `node --test`. Same shape as moontra. |
| Tokens per instance | One. Run a second instance for a second token. |

## Build stages

| Stage | Contents | Plan |
| --- | --- | --- |
| **1** | Market data, anomaly flags, Claude's market read, the swap engine, risk checks, paper fills, the live swap sender (off), automatic funding (off), the API, SSE and `docs/API.md` | `docs/superpowers/plans/2026-12-01-elymm-stage-1.md` |
| **2** | Learning: replay recorded swaps, search engine settings against them, propose changes the operator approves | its own plan, later |
| **3** | Range bands: band engine, paper bands, the inbox sender (the route was decided again after Montra's docs of 2026-12-03, and bands are now sent directly: stage 3 spec, Status), the band wallet, a live band switch (off) | its own plan, later |

Everything below is stage 1 unless it says otherwise. Stages 2 and 3 are described only as far as stage 1 must leave room for them.

## 1. Processes

| Process | Does | Holds keys | Reachable |
| --- | --- | --- | --- |
| `agent.js` (`npm run agent`) | The tick loop, Claude's reads, trading, funding, applying operator commands | **yes** | Nothing listens. It only talks to the RPCs, Anthropic and MongoDB. |
| `server.js` (`npm start`) | The public and operator API and SSE | **no** | Behind nginx, for the frontend |

- **The agent is the only writer** of market data, decisions, trades, sends and funding.
- **The server writes only operator commands** (`commands`) and reads everything else.
- **Commands are acted on by the agent.** Operator actions become a `commands` row. The agent applies it on its next tick and writes the result back to the row. The server never changes trading state itself.
- **One agent per token.** A MongoDB lease lock (`locks` collection, renewed every tick, 60 s lease) keeps a second `agent.js` from running. moontra has the same pattern.

## 2. Source layout

```
agent.js                  entry: config → db → lock → recover → loop
server.js                 entry: config → db → express app
src/config.js             env parsing, fail-closed; hard ceilings
src/rpc/                  copied from moontra: client with read retries
src/montra/               copied from moontra: abi, call, errors, registry, trade, universal (+ abis.json)
src/send/                 copied from moontra: sender, scheduler, nonces, receipts, fees, dryrun; plus allowlist.js
src/db/                   connect, indexes, repository functions per collection, lock
src/market/               pool.js (resolve + reads), price.js, ingest.js (logs), metrics.js, anomalies.js, depth.js
src/intel/                rules.js (rule classifier), schema.js, claude.js, budget.js, merge.js
src/engine/               reference.js (EMA), signal.js (decide and size), propose.js (the proposal), states.js
src/risk/                 checks.js (one function per check), index.js (runs all)
src/exec/                 paper.js, live.js, portfolio.js (balances, cost basis, P&L)
src/funding/              claim.js (recipient + splitter modes), gas.js (top-up)
src/agent/                tick.js (one tick), commands.js, recover.js   (the SSE feed's events are src/db/events.js)
src/api/                  app.js, public.js, operator.js, sse.js, auth.js, ratelimit.js
docs/API.md               the frontend developer's reference
scripts/check.js          read-only smoke test against the real RPC
test/helpers/             fake RPC, fake chain, fake Anthropic client, clock
```

Each file has one job and is tested on its own (`*.test.js` beside it).

## 3. Market data (`src/market/`)

**Resolving the pool.** On start, `LaunchLens.tokenView(TOKEN)` returns the pool key, hook, pool ID and quote currency. The registry (`0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7`) supplies the contract addresses: lens, router, pool manager, quoter, universal router, permit2. Nothing else is hard-coded; moontra's `loadAddresses` does this.

**Every tick** (`TICK_MS`, default 5000):

1. **Latest block.** Its number and timestamp. The chain's clock is the only clock for deadlines and windows.
2. **Pool reads, batched:**
   - `LaunchLens.poolView(hook, poolId)` (docs 1509-1535). It gives `sqrtPriceX96`, `tick`, `activeLiquidity`, `totalFee`, `creatorFee`, `buyFee`, `buyEffectiveTotalFee` and `config.earlyBuyFeeUntil`.
   - The trading wallet's quote and token balances, and its HYPE.
   - In paper mode, the paper portfolio is used instead of the wallet.
3. **Mid price.** Quote per token, from `sqrtPriceX96` and the currency order, decimals-adjusted. Pure function, tested both ways round.
4. **Swap logs** from the last processed block to the latest:
   - The PoolManager's `Swap` filtered by `poolId` (topic 1).
   - The hook's `FeeAccrued` filtered by `poolId`, paired one-to-one with `Swap` (docs 1445).
   - A query names a contract and an indexed topic, so it may span 100,000 blocks (docs 2026-12-03 2519), and the node answers at most 10,000 logs: a range it refuses for holding more is split in two and asked again (`scanLogs`, `src/learn/rpc.js`). A range the node is too busy for (Montra's `-32005` busy answer, with no `data.montra`; not retried by the client for a log query) is halved too, and every range asked after it, fresh or still waiting (the other half included), is at most that size, so only the halving itself meets busy answers. A single block too busy to read is an error, and so is a fifth busy answer in one scan (at most 5 busy answers, so a node busy for every range cannot hold a tick past the agent's 60 s lease). So a scan finishes on a node busy above a sixteenth of its largest query (6,250 of 100,000 blocks). On a busier node either error fails the ingest and the cursor does not move; each tick tries again, and the ingest waits until the node is less busy. Callers such as the corpus window their calls at 10,000 blocks; the live agent passes the whole gap since its cursor, which `scanLogs` reads in 100,000-block queries (legal because every ingest query names a contract and the indexed `poolId` topic; docs 2026-12-03 2519).
   - Each swap is stored once (unique on `txHash + logIndex`) with:
     - block, time, side (buy = quote in: the same direction rule that pairs its `FeeAccrued`), quote and token amounts, price after;
     - `fee` and `protocolPart` from `FeeAccrued`;
     - the trader (the transaction's `from`, one `eth_getTransactionByHash` per new transaction not already stored, at most 50 per tick; the rest wait for the next tick. A transaction the node does not return, or answers with an item error, stops the cursor before its block, and the stuck-cursor warning says why);
     - `ours: true` when the trader is our trading wallet.
   - The cursor lives in `state.ingestCursor` and moves only after the swaps are written. It never passes the block before the pool read's (final review M12): reads come from nodes a block apart (docs 2026-12-03 2505), and a node that clamps a log range past its own head without an error would let it pass a block it never read. So each tick reads the logs to the pool read's block, and the next tick reads that block again: a swap a lagging node left out is ingested then, one already stored is stored once, and one already seen is not new again for the anomaly rules. This covers a log node one block behind the pool read's (Montra's nodes are "a block apart"). One two or more blocks behind that clamps without an error (final re-review N4) is caught by the price (review 2026-12-08, F1): only a swap moves a v4 pool's price, and its `Swap` log carries the price after it, so a pool read whose price is not the one the newest stored swap up to its block left shows swaps the log node left out. The cursor then goes back to that swap's block, and the next tick reads the swaps after it again. With no swap stored yet (a fresh database), the price of the run's first such read stands in for the newest swap's: a read whose price moved from it keeps the cursor where it is, and so does that first read. A pool read older than one this run already made (a read node behind) is not taken as whole either, and is not ingested to: it has no price check, so a log node behind it could let the cursor pass a block. Until the stored swaps are whole, the candle strategy does not trade (`swaps_behind`), and the log says why. What this cannot see is a gap whose swaps leave the price exactly where the newest stored one left it, or, before any swap is stored, swaps a log node still leaves out a tick later.
5. **Depth, every `DEPTH_EVERY_TICKS` (default 6).**
   - Ask the router (`quoteExactIn`, `eth_call`) what a buy and a sell would deliver, at probe sizes `P × [0.25, 1, 4]`. `P` is the current largest allowed trade: capital × `MAX_TRADE_PCT`/100, capped by `MAX_TRADE_QUOTE` when set. A sell probe's token amount is `P` converted at mid.
   - Store each probe's **price impact**, the shortfall beyond the fee: `impact_bps = 1e4 × (1 − out / (in × p × (1 − fee/1e6)))`, where `fee` is the pool's `totalFee` for a sell probe and `buyFee` (what a buy pays now, higher inside an anti-snipe window) for a buy probe. Here `p` is mid in the trade's direction: tokens per quote for a buy, quote per token for a sell.
   - These are reads only. The same impact formula is used for proposals (5.1) and the risk checks (5.2).

**Metrics** (pure functions over stored swaps and snapshots), for 5 min, 15 min, 1 h and 24 h windows:

- price change;
- realised volatility: the standard deviation of 1-minute log returns;
- trade count;
- buy and sell volume and their imbalance;
- unique traders, and the top trader's volume share;
- our volume share;
- depth from step 5.

**Anomalies** (`anomalies` collection). Each has a type, severity (`info` | `warn` | `critical`), evidence and an expiry:

| Type | Rule (defaults) |
| --- | --- |
| `round_trip` | The same trader buys and sells, in either order, within 3 blocks or 60 s. `buyTx`/`sellTx` in the evidence name each trade by its side, not its time. Our own swaps count here and in `concentration`; the 600 s gap between our opposite-side trades and the 20% volume cap keep us out of both |
| `sandwich` | Trader A buys, another trader swaps, A sells, all in one block |
| `price_jump` | Mid moves ≥ 8% within 1 min. Keyed by direction and the time of the move's later extreme point, so ticks on either side of a minute boundary raise one anomaly |
| `concentration` | One trader ≥ 50% of 1 h volume, with ≥ 5 trades in the hour |
| `liquidity_change` | `activeLiquidity` changes ≥ 25% between two ticks while the pool's `tick` is unchanged |
| `stale_data` | No successful pool read for 30 s |

A snapshot of every tick goes to `snapshots`, with a TTL of 7 days. These snapshots, and the permanent `swaps`, are what stage 2 replays.

## 4. Claude's market read (`src/intel/`)

**When:**
- every `INTEL_EVERY_MIN` (default 10);
- on any new `warn` or `critical` anomaly, but no sooner than `INTEL_MIN_GAP_SEC` (default 120) after the last read;
- on the operator's `POST /api/operator/intel/run`.

**Input.** A compact JSON summary:
- the metrics windows and the latest depth;
- live anomalies;
- the last 20 swaps;
- our inventory and P&L;
- the last 5 decisions;
- the current engine settings and the operator's limits.

It contains no keys and no addresses other than the pool's public ones. A trader appears as a short hash, never a full address. An address is hidden wherever it appears: in a value, as an object key, left-padded to 32 bytes (a log topic), or bare without `0x`. A 64-hex hash is left alone. A hex run longer than 64 digits (calldata, revert data, where an address has no hex boundary to be found by) is replaced whole by `[hex]` first, as the API's error cleaning does (final review M6).

Each message also carries `Confidence floor: <INTEL_MIN_CONFIDENCE>`; the fixed system prompt only says a read below "the confidence floor given in the message" is ignored.

**Call.**
- The official `@anthropic-ai/sdk`, model `INTEL_MODEL` (default `claude-opus-5-5`).
- Adaptive thinking.
- Structured output via `output_config.format` (JSON schema below). `tool_choice` is not used.
- The system prompt is fixed and marked for prompt caching.
- Timeout `INTEL_TIMEOUT_MS` (default 60000).
- The plan's implementer takes exact SDK calls from the `claude-api` skill's TypeScript reference, not from memory.

**Output schema:**

```json
{
  "state": "calm | trending_up | trending_down | volatile | thin | manipulated | unknown",
  "confidence": 0.0,
  "reasons": ["short sentence", "..."],
  "risk_flags": ["string", "..."],
  "suggest": {
    "threshold_mult": 1.0,
    "size_mult": 1.0,
    "allow_buys": true,
    "allow_sells": true,
    "pause_minutes": 0
  }
}
```

**Reply bounds.** A reply that passes the schema is stored with `reasons` cut to 5 and `risk_flags` to 10, each string to 300 characters (truncated, not rejected, so a careful read is kept). A refusal is stored as `refusal`, with its category and the first 200 characters of its explanation when the API gives them, e.g. `refusal (cyber): ...`.

**Rules that keep Claude advisory:**

1. **The rule classifier runs every tick** (`rules.js`), from the metrics and anomalies:
   - a `critical` anomaly → `manipulated`;
   - 15 min volatility ≥ `VOL_HIGH` → `volatile`;
   - the 1× depth probe's impact (the worse of buy and sell) ≥ `THIN_IMPACT_BPS` → `thin`;
   - 1 h change beyond ±`TREND_PCT` → `trending_*`;
   - otherwise `calm`.
   - Fail closed: a classifier threshold (`VOL_HIGH`, `THIN_IMPACT_BPS`, `TREND_PCT`) that is missing or not a finite number makes the answer `unknown`, never `calm`.
   - Thin or missing history is `unknown`, never `calm` (final review M5). The 15 min and 1 h windows each need at least 3 prices (`points`) and no stretch longer than half the window without one (`gapSec`, counted from the last price before the window when there is one): a fresh start waits for its first 3 prices, and for the 15 min window's volatility to be measurable: at least 2 one-minute returns between adjacent minutes (`returns`; final re-review N3: 3 prices in one minute read 0 volatility, calm), so about 3 minutes in a row with a price; a restart after a gap (whose hour holds only the minutes since, at a price that may have moved meanwhile) waits until the gap is under 7.5 min of the 15 min window and 30 min of the hour. The agent keeps the last price before its 24 h of history, even an older one, so a longer outage still counts as a gap. The 1× depth probe must be there and no older than three probe intervals (`3 × DEPTH_EVERY_TICKS × TICK_MS`, at least 5 min): a probe that fails a few times running does not stop trading, one that keeps failing does. The replay applies the same rules to its steps. A critical anomaly is `manipulated` even with no metrics yet (without one, no metrics is `unknown`); both block trading.
2. **The effective state is the more careful of the two.** Order, most careful first: manipulated > unknown > volatile > thin > trending_* > calm.
   - Claude's state is ignored when its confidence is not within [`INTEL_MIN_CONFIDENCE` (default 0.5), 1], when the read is older than `2 × INTEL_EVERY_MIN`, or when it is dated more than a minute ahead of now (clock skew allowed, no more).
3. **Claude's suggestions can only make the engine more careful:**
   - `threshold_mult` is clamped to [1, 3];
   - `size_mult` to [0, 1];
   - `allow_*` can only switch a side off;
   - `pause_minutes` to [0, 120].
4. **Failures fall back to the rules alone,** and every read is still recorded. That covers an API error, a timeout, a schema-invalid reply, or a spent budget.
5. **Daily budget.** Each call's cost is worked out from `usage` and the configured prices (`INTEL_PRICE_IN_PER_MTOK`, default 4; `INTEL_PRICE_OUT_PER_MTOK`, default 20; cache reads at 0.1× input). Once today's total (UTC) reaches `INTEL_DAILY_BUDGET_USD` (default 10), calls stop until midnight UTC. Check the configured prices against Anthropic's pricing page when deploying.

Every read goes to `intel`:
- the input summary;
- the raw output;
- the parsed result, or the error;
- the effective state after merging;
- tokens, cost and latency.

The public API shows `state`, `confidence`, `reasons` and `risk_flags`.

## 5. The swap engine and risk checks

### 5.1 Decision (`src/engine/`)

Once per tick, when not paused:

1. **Reference price.** An EMA of mid with half-life `REF_HALFLIFE_MIN` (default 30), seeded from the first snapshot, persisted in `state`.
2. **Deviation** `d = (mid − ref) / ref`.
3. **Cost floor** `c = 2 × poolView.totalFee / 1e6`: a round trip's fee.
4. **Threshold.** `t = (c + EDGE_BPS/1e4) × threshold_mult`. `EDGE_BPS` defaults to 50.
5. **Inventory skew.** `s = tokenValueShare − TARGET_TOKEN_PCT/100`. `TARGET_TOKEN_PCT` defaults to 50; `tokenValueShare` is the token's liquidation value divided by total capital.
   - Buy when `d < −t × (1 + max(0, s) × 2)`.
   - Sell when `d > t × (1 + max(0, −s) × 2)`.
   - Holding more than the target makes buying harder; holding less makes selling harder.
6. **Size** in quote units: `capital × MAX_TRADE_PCT/100 × min(1, |d| / (2t)) × size_mult`.
   - A sell's token amount is converted at mid.
   - Sizes below `MIN_TRADE_QUOTE` become `wait`.
7. **The effective state sets the multipliers:**

   | State | threshold × | size × | Buys | Sells |
   | --- | --- | --- | --- | --- |
   | calm | 1 | 1 | yes | yes |
   | trending_up | 1.25 | 0.75 | yes | yes |
   | trending_down | 1.5 | 0.5 | **no** | yes |
   | thin | 1.5 | 0.5 | yes | yes |
   | volatile | 2 | 0.5 | yes | yes |
   | manipulated, unknown | n/a | 0 | no | no |

   Claude's `suggest` values multiply in after these, within their clamps.

The result is a `proposal` with: side, amount in, expected out (from `quoteExactIn` at the latest block), price impact, d, t, state and reasons. It can also be `wait`, with its reason.

### 5.2 Risk checks (`src/risk/`)

Every proposal runs every check, and one failure blocks it. Each check returns `{ ok, code, detail }`, and all results are stored with the decision. Thresholds come from the operator's runtime limits (section 7), each capped by a hard ceiling from the environment.

| Code | Blocks when (defaults) |
| --- | --- |
| `paused` | Operator pause, kill, auto-pause or a Claude `pause_minutes` is in force; a non-finite `pause_minutes` in a suggest blocks |
| `stale_data` | The tick's successful pool read is more than 30 s old when the checks run, or the quote's block is not that read's block; a snapshot dated in the future counts as stale |
| `anti_snipe` | A buy while `poolView.buyFee > poolView.totalFee` (the pool's anti-snipe window) |
| `opposite_side_gap` | The other side traded less than `OPPOSITE_SIDE_GAP_SEC` (600) ago; a last-trade time before 1973 (a seconds value read as ms) is unknown and blocks |
| `min_trade_gap` | Any trade less than `MIN_TRADE_GAP_SEC` (60) ago |
| `trades_per_hour` | `MAX_TRADES_PER_HOUR` (20) reached |
| `trade_size` | Amount > `MAX_TRADE_PCT` (5) % of capital, or > `MAX_TRADE_QUOTE` when set; an undefined `MAX_TRADE_QUOTE` blocks (only null means no cap) |
| `price_impact` | Proposal's impact > `MAX_IMPACT_BPS` (100) |
| `window_move` | Our own trades' summed price impact over 60 min plus this one > `MAX_WINDOW_MOVE_BPS` (300) |
| `volume_share` | (our 60 min volume + this) / (pool 60 min volume + this) > `MAX_VOLUME_SHARE_PCT` (20) |
| `net_buy` | Net quote spent on buys over 24 h (buys − sells), plus this buy, > `MAX_NET_BUY_PCT_24H` (20) % of capital |
| `balance` | Not enough quote or token after keeping the gas reserve (`GAS_RESERVE_HYPE`, 0.05) |
| `daily_loss` | Today's P&L ≤ −`MAX_DAILY_LOSS_PCT` (5) % of capital → also auto-pauses until 00:00 UTC; an unknown capital or time blocks the trade and writes no pause (it could not date one) |
| `drawdown` | Capital ≤ peak × (1 − `MAX_DRAWDOWN_PCT`/100) (15) → also sets **kill**, cleared only by the operator |
| `state` | Effective state is manipulated or unknown, or the side is switched off |
| `band_in_range` | (Stage 3) one of our bands covers the current tick. Stage 1 always passes it and has a test that proves the hook point exists. |

**Integrity rules,** from the PDF's section 8 and research 4 (`market-maker/README.md`). These are enforced by the checks above, not by policy:
- never trade both sides within 10 min (`opposite_side_gap`);
- one wallet only;
- never buy inside an anti-snipe window;
- cap our share of pool volume;
- cap price moves per trade and per hour;
- cap net buying;
- never let the fee-recipient wallet trade (send allowlist, section 6.3).

Each one has a test that tries to break it.

### 5.3 Execution (`src/exec/`)

**Paper** (default):
- **Where the fill is priced.** Fill at the first block whose timestamp ≥ the decision block's time + `PAPER_LATENCY_SEC` (default 3). The tick waits for that block (`quoteExactIn` with `blockTag` = that block number).
- **Reverts.** If that quote is below `minOut = expectedOut × (1 − SLIPPAGE_BPS/1e4)` (`SLIPPAGE_BPS`, default 50), the paper trade is recorded as reverted. It pays only the revert's gas: 60,000 gas at the block's base fee.
- **Gas.** A filled paper trade pays the router's gas estimate for that swap at that block's base fee. Any RPC error answer to the estimate (a revert, an error reply, an HTTP 5xx: every `RpcError`) falls back to the swap gas cap, the conservative way; a transport failure (no answer) throws and the tick retries.
- **What a fill refuses.** `paperFill` throws, and books nothing, when the landing block is earlier than the decision time + latency, when the block has no base fee (a missing one is never read as 0), or when the proposal's `feePips` is not a whole number in [0, 1,000,000).
- **Balances never go negative.** A sell books at most the tokens held (its realized P&L is on those tokens; the quote received still adds in full), and a buy or native gas takes the quote to 0 at most. A day roll waits for a finite capital: `endCapitalQuote` is the capital at the first valuation after 00:00 UTC.
- **Balances.** The paper portfolio (`portfolio` row `mode: "paper"`) starts from `PAPER_START_QUOTE` (required in paper mode) and `PAPER_START_TOKEN` (default 0).
- **Known bias.** Paper fills don't move the real pool. The API says so (`paper_bias` in `/api/status`).

**Live** (only when both switches in section 7 are on):
- **Building the trade.** `LaunchRouter.swapExactIn` with `minOut` as above and `deadline = latestBlock.timestamp + DEADLINE_SEC` (default 60).
- **Approvals.** For an ERC-20 quote or a sell, the token is approved to LaunchRouter once, for exactly what this trade needs or `APPROVE_UNLIMITED=true`.
- **Sending.** Through moontra's `runStep` ledger and sender:
  - `maxPriorityFeePerGas: 0`;
  - ELYMM's own send pacing (`SEND_PER_MIN` 9, a 6.5 s gap, approvals 4 and plain transfers 9 a minute, one send at a time per account). Montra's per-account limits and lanes are gone (docs 2026-12-03 2520);
  - the two-phase drop rule;
  - `explainRefusal` reads Montra's 2026-11-27 refusal codes (old docs 2220-2239), the sequencer's own refusals passed on in its words (docs 2026-12-03 2507 says the RPC answers with what the sequencer says; the words are the sequencer's, go-ethereum's: a nonce too low or too high, a fee cap under the base fee, too little HYPE, too little gas, "already known"), an RPC that does not send (nothing sent; the message names `MONTRA_RPC_URL`) and a provider's rate limit (`-32017`, `-32007`), and anything else as maybe sent (2509);
  - a nonce refusal that names a next nonce above the one signed (`nonce too low … state: N`, and the legacy `nonce-blocked` of an RPC still sending `data.montra` codes: final review M3) may mean these very bytes were taken (an RPC that passed them on again after a timeout), so the sender reads the tried hashes' receipts, waiting up to 5 s, before it signs at that nonce; a receipt finishes the send. "already known" gets one bounded receipt wait and is then held as unconfirmed, settled by the next tick.
- **The fill** is read from the receipt's `Swap` and `FeeAccrued` logs, never from balance changes.
- **When the send RPC bars the account** (`-32005`, `data.montra: "barred"`; Montra's 2026-11-27 RPC did after 3 drops of its own doing, and its 2026-12-03 docs have no such answer), live trading auto-pauses for 1 h and an event is emitted.
- **Recovery comes first.** Before any new trade, unsettled sends are settled.

**Portfolio and P&L** (`portfolio.js`, one row per mode). Everything is in the quote asset, the single P&L currency:
- quote and token balances; average cost of the token held;
- realised P&L (average-cost method); unrealised P&L at **liquidation value**: `quoteExactIn` of selling the whole token balance at the latest block, never at mid;
- fees paid (`FeeAccrued.fee` on our trades); gas in HYPE (`gasWei`, `gasHype`); a quote conversion is not built (no HYPE/quote price is read);
- **self-rebate:** our share of the creator part of the fees our own trades paid, booked apart and never counted as profit;
- funding received;
- peak capital, for the drawdown check.

`pnl_daily` keeps one row per UTC day per mode.

## 6. Wallets and automatic funding (`src/funding/`)

### 6.1 Wallets

| Wallet | Key in ELYMM | Does |
| --- | --- | --- |
| **Trading wallet** (`TRADING_KEY`) | yes | Swaps on the token's pool. It is the only wallet that trades. |
| **Fee wallet** (`FEE_KEY`) | only in `recipient` mode | The pool's creator-fee recipient. It claims and forwards, and never trades. |
| **Owner wallet** (`OWNER_ADDRESS`) | **no**, an address only | Receives the owner's share and anything over the trading wallet's cap |
| **Band wallet** (stage 3) | yes | Only holds liquidity bands. Its own nonce path through the inbox (the route was decided again after Montra's docs of 2026-12-03, and bands are now sent directly: stage 3 spec, Status). |

**How keys load.** Keys are read from encrypted JSON keystores (`TRADING_KEYSTORE`, `FEE_KEYSTORE`) with `KEYSTORE_PASSPHRASE`, or from raw hex env vars when no keystore is set. In paper mode no key is needed and none is read. The server process never reads a key.

**Startup refuses to run** when:
- the fee wallet equals the trading wallet;
- in `recipient` mode, `LaunchHook.recipientOf(poolId)` is not the fee wallet;
- in `splitter` mode, the splitter's `recipients()` does not include the trading wallet;
- with a trading key and `LIVE_SWAPS_ALLOWED=true`, `LaunchHook.recipientOf(poolId)` is the trading wallet (section 5.2: never let the fee-recipient wallet trade);
- with a trading key and `LIVE_SWAPS_ALLOWED=true` on a quote that is not HYPE, `GAS_TOPUP_MAX_QUOTE` is blank. Left blank, a gas top-up may spend only 1% of the wallet's quote (section 6.2), which a small wallet's 1% may not cover, and the wallet would run out of gas.

While it runs, the agent reads `recipientOf(poolId)` again at least every 10 minutes. If it becomes the trading wallet, the agent sets **kill** itself (`by: "agent"`), with that reason, and emits a `status` event. A confirmed resume that clears a kill has it read again on that same tick, before any send (the 10-minute wait would leave a gap): still the trading wallet, the agent kills itself again. Until that read succeeds, nothing is sent (fail closed). The agent goes by the state, not by the command's answer: a kill in the last state a tick read that is gone from this one asks for the read, so a resume whose command failed after clearing the kill (its finish, its status event, a later command) still has it done on the next tick.

### 6.2 Funding modes (`FUNDING_MODE`)

| Mode | How fees reach the trading wallet |
| --- | --- |
| `off` (default) | They don't. Funding is manual. |
| `splitter` (recommended for a new launch) | The pool's fee recipient is a Montra FeeSplitter (docs 1456-1458) with fixed shares, one slot being the trading wallet. Each funding cycle the trading wallet calls `FeeSplitter.distribute()` (anyone may), then `collect(tradingWallet, owed)` for exactly its owed share (the docs do not say that an amount of 0 means all of it). Other slots (the owner, `HOLDERS`) are paid by the splitter, not by ELYMM. If `HOLDERS` is a slot, ELYMM also calls `token.distribute()` so holders' streams keep moving. A stolen trading key can take only the trading slot's future fees. |
| `recipient` | The fee wallet is the pool's sole recipient. Each cycle: `LaunchHook.claim(poolId, feeWallet)`, then split the claimed amount (read from `CreatorFeesClaimed`, never a balance change): `FUNDING_AI_PCT` (default 100) to the trading wallet and the rest to `OWNER_ADDRESS`. The fee wallet's key on a server can redirect the stream (`updateRecipient`) and lower and lock the fee. The send allowlist forbids ELYMM from ever making those calls, but a stolen key is not bound by it. Startup logs this risk. |

**The funding cycle:**
- **When.** Every `FUNDING_EVERY_MIN` (default 60), when `LaunchLens.creatorClaimable` (or the splitter's `owed`) ≥ `FUNDING_MIN_CLAIM` (default 0, meaning any non-zero amount).
- **The cap.** The trading wallet's capital may not exceed `AI_MAX_CAPITAL_QUOTE` (required when funding is on). Anything that would go over is sent to `OWNER_ADDRESS` instead.
  - **Recipient mode,** at the split: the trading wallet gets only the room under the cap.
  - **Splitter mode,** by a transfer after collecting. As built, the transfer is the trading wallet's **whole excess** over the cap: its capital, valued as section 5.3 values it, less the cap. It is not just what this cycle collected, so a cycle that failed earlier is made good by the next one.
  - **What the sweep keeps.** The transfer is capped by the wallet's quote less what the wallet keeps to go on trading. With a HYPE quote that is `GAS_RESERVE_HYPE` plus the transfer's own gas (its gas cap at the latest max fee). With an ERC-20 quote it is one gas top-up's worth: `GAS_TOPUP_MAX_QUOTE` when set, else 1% of its quote. When nothing is left to send, the transfer is skipped and the cycle's `error` says why.
  - **Recipient mode reads the room before the claim** (cleanup s1b-35). The claim pays the fee wallet, never the trading wallet, so the trading wallet's capital is the same either way. A read that fails then fails the cycle before anything is claimed, instead of leaving the claimed amount in the fee wallet.
- **Ledger.** Each step is a `runStep` with its own ledger key (`funding:<cycleId>:<step>`), so a crash mid-cycle resumes instead of repeating.
- **The record** (cleanup s1b-29, s1b-30, s1b-37). The cycle's document lists every step it tried, with its hash (the signed transaction's, a refused one's too; `null` only when nothing was signed, as with a refusal before signing) and a status: `mined`, `held` (it may still land), `reverted` or `failed`. A send mined and reverted fails the cycle at once (it moved nothing but its gas), rather than leave it running. `toTrading` is what reached the trading wallet: in splitter mode the collect. `toOwner` may exceed it there, since the sweep returns the wallet's excess, not only this cycle's collect.
- **Booking** (section 5.3; cleanup s1b-36, s1b-37). What reaches the trading wallet (the collect, `to-trading`) and what leaves it (splitter mode's `to-owner`) is booked on the live row as `fundingQuote`, and added to (or taken from) the day's starting capital and the peak, so it is never counted as profit or loss.
  - **Once per step.** The live row keeps the last 50 keys it booked (`fundingBooked`, `"<cycleId>:<step>"`), written in the same save as the booking.
  - **A step that lands late.** A send held when its cycle stopped, and mined later, is booked from what the cycle recorded before that send (`toTradingRaw`, `collectRaw`, `toOwnerRaw`) by the recovery that settles it, just before it abandons the cycle (section 10).
  - **A cycle that fails** (not one whose send may still land) first books each of its steps that mined but was not booked (a booking or a record that failed after the send, a collect whose receipt has no `Collected` log). Should that booking fail too, the cycle stays running, and recovery books it (cleanup Task 4 review M1).
  - **What a cycle that stops short moved** (final review I1, L35). When a cycle fails, or recovery abandons it, its record is rewritten from the send ledger: each step's status as its send settled (`mined`, `reverted`, `dropped`; a refused send `failed`), the steps the record missed added, and `toTradingRaw`/`toOwnerRaw` as what the transfers that landed moved (`"0"` for one that did not; in splitter mode a collect that landed late counts as `collectRaw`, the amount booked). So in recipient mode `claimedRaw − toTradingRaw − toOwnerRaw` is what stayed in the fee wallet, for the operator to move by hand. A claim held when the cycle stopped and mined later leaves `claimedRaw` null (final re-review N2: recovery has its row, not its `CreatorFeesClaimed` amount, and does not read the receipt for it); its step reads `mined`, and all of it is in the fee wallet.
  - **While a funding send is unsettled** (live), it may land before the tick reads the wallet, so the capital may hold money not yet booked, or lack money that has left. Until the tick that books it, each valuation keeps the live row's day, day start and peak as stored (no day roll, no re-baseline) and applies no loss limit. The unsettled send stops every new trade and send meanwhile (cleanup Task 4 review M2).
  - **A return larger than the day start or the peak** leaves it 0 (unset), never a negative. The next valuation sets it to the capital then, the more careful baseline: a later loss counts from there.
- **One cycle at a time.** No cycle starts while one is still running, or while the running cycles cannot be read (fail closed; cleanup s1b-39, s1b-45).

**Gas top-up** (`gas.js`):
- **When the quote is HYPE,** fees are already gas. Nothing to do.
- **Otherwise,** when the trading wallet's HYPE < `GAS_RESERVE_HYPE`, it swaps quote for `GAS_TOPUP_HYPE` (default 0.2) through the Universal Router route `GAS_ROUTE`. moontra's `universal.js` encodes this. For a MONTRA quote the default route is MONTRA → KNTQ → HYPE.
- **No route.** With `GAS_ROUTE` blank, a quote that is not itself a Montra token (the lens reverts for it) has no route, and a top-up is refused until `GAS_ROUTE` is set. Any other failure to read the route at start (a transport error) fails the start, which is retried, rather than leave the agent without a route for the process's life (cleanup s1b-27).
- **Cap.** At most once per hour, counted from the attempt, so a refusal also waits the hour. One top-up may spend at most `GAS_TOPUP_MAX_QUOTE` in quote units, or 1% of the trading wallet's quote balance when that is blank. A top-up that would cost more is refused and sends nothing.
- **Switch.** The top-up belongs to the live swaps switch. It runs only while swaps are live (both halves on, with a trading key), whatever the funding switch says. It never runs while the agent is paused or killed, or while a send is unsettled.

### 6.3 Send allowlist (`src/send/allowlist.js`)

Before anything is signed, the sender checks the wallet, the contract, the selector and the decoded arguments against a fixed allowlist built at startup from the registry and config; the calldata must be exactly their canonical ABI encoding (at every level of the Universal Router input), and the sender signs the frozen copy that was checked. Anything else throws `NotAllowedError` and is never signed.

| Wallet | Allowed |
| --- | --- |
| trading | LaunchRouter `swapExactIn`; quote/token `approve(LaunchRouter, …)`; Permit2 `approve` and Universal Router `execute` (gas route only); FeeSplitter `distribute`, `collect(tradingWallet, …)`; token `distribute()`; quote `transfer(OWNER_ADDRESS, …)` and native HYPE to `OWNER_ADDRESS` (over-cap return) |
| fee | LaunchHook `claim(poolId, feeWallet)`; quote `transfer` to the trading wallet or `OWNER_ADDRESS`; native HYPE to the same two |

Every refusal starts with the label of its call (`LaunchRouter.swapExactIn`, `token.approve`, `quote.approve`, `quote.transfer`, `UniversalRouter.execute`, …). A held send whose stored bytes the current list refuses is never re-sent, but a receipt or a confirmed drop still settles its row (reads only), so a changed allowlist does not leave a landed send unsettled.

No `updateRecipient`, fee lowering, `rotate`, or any other contract or call is ever on the list. The allowlist has its own tests, one per forbidden call.

## 7. Modes, switches and limits

**Two keys for every live action.** Each switch needs both:

| Switch | Environment (deploy-time) | Runtime (operator API) | Both default |
| --- | --- | --- | --- |
| Live swaps | `LIVE_SWAPS_ALLOWED=true` | `POST /api/operator/live {"swaps": true}` | off |
| Live funding | `LIVE_FUNDING_ALLOWED=true` | `POST /api/operator/live {"funding": true}` | off |

- **The environment caps the runtime.** The API answers 409 `not_allowed_by_env` when the environment forbids a switch.
- **Fail closed.** If either side is off, the action runs in paper, or not at all for funding.
- **Keys are checked at startup.** When `LIVE_*_ALLOWED=true`, `agent.js` refuses to start without the matching key.
- **The first live send** needs the owner's explicit go-ahead outside the software. The README says so, and nothing in this build turns live on by itself.

**Runtime limits** (`limits` in the `state` document) start from the environment defaults in section 5.2:
- the operator may change them with `PUT /api/operator/limits`;
- each is bounded by a `HARD_*` ceiling from the environment (`HARD_MAX_TRADE_PCT`, `HARD_MAX_IMPACT_BPS`, `HARD_MAX_VOLUME_SHARE_PCT`, `HARD_MAX_NET_BUY_PCT_24H`, `HARD_MAX_DAILY_LOSS_PCT`, `HARD_MAX_DRAWDOWN_PCT`);
- a value above its ceiling is rejected with 422, and the response names the ceiling;
- `OPPOSITE_SIDE_GAP_SEC` may only be raised, never lowered below 600;
- **the environment only seeds them,** on the first start with a new database. After that the stored limits are the ones in force;
- **the stored limits are re-clamped on every start.** Each is brought to the bound this environment gives it: down to its `HARD_*` ceiling (or the environment's own value where there is no ceiling), or up to its floor for the two gaps. A missing one is filled from the environment. The agent saves the result, logs each change and emits a `status` event (`reason: "limits_clamped"`); `GET /api/limits` shows the clamped values even before the agent restarts. So a redeploy that lowers a ceiling takes effect at once;
- **a corrupt stored limit fails closed.** One that is not a finite number of its kind (0 or more, whole where the limit is whole, `null` only for `maxTradeQuote`) is never replaced by the environment's value, which may be less careful than the operator's. Stored limits that are not an object (`null` included; only a missing `limits` means none stored yet) make every limit corrupt; while paused the agent still ticks (snapshot, `tick` event, `lastTickAt`), reading them as no limits at all, so every check that needs one fails closed (final review of stage 2.1, item 2: a tick read `null.maxTradePct` and failed on every pass). At start the agent leaves it as it is, logs an error, emits a `status` event (`reason: "limits_corrupt"`) and sets the `limits_corrupt` pause, which names the limits. A resume does not clear it; a `PUT /api/operator/limits` that leaves every limit valid does. That command's result never shows a stored corrupt value (it shows `null` and names the limit in `corrupt`), since its `status` event is public. `GET /api/limits` shows such a limit as `corrupt: true` with no value. Meanwhile the learner does not measure (stage 2 spec, section 16).

**Pause and kill:**
- **Pause** stops trading and funding until resumed.
- **Kill** stops them, and only `POST /api/operator/resume {"confirm":"resume-after-kill"}` clears it. Kill is set automatically by the drawdown check, and by the fee-recipient check (section 6.1).
- **Resume re-baselines.** A resume that clears a kill, or a daily-loss pause still in force, re-baselines that limit so it does not trip again at once on the same numbers. Each portfolio row's drawdown peak (after a kill) or day start (after a daily-loss pause) becomes its capital at its own next valuation. The command's result records each change (`rebaselined`, per mode, old and new value), and a `status` event follows (`reason: "rebaseline"`). Each confirmed resume after a kill therefore allows a further `MAX_DRAWDOWN_PCT`. The request (`state.rebaseline.<kind>`: `{ commandIds, at, modes }`) expires 24 hours after the latest resume that made or joined it: a row not valued by then keeps its old baseline, and the agent warns. A second resume that again clears the kill or the daily-loss pause merges into a request still there, and each command in `commandIds` is noted (one that clears nothing asks for nothing). The agent clears the request and sends the status only after the re-baselined row is saved. A command is applied after any lower id that may still be on its way, for up to 2 seconds.
- **Shutdown.** On SIGINT/SIGTERM the agent finishes the current tick, stops before starting a send, releases its lock and exits. A stop while it starts lets the step in hand finish (taking the lock, init, the queued commands, recovery) and runs nothing after it: the lock is given back, and is never released under a step still running.

## 8. API (`server.js`, `src/api/`)

**General:**
- JSON only. Amounts are decimal strings in token units (`"12.5"`) plus `*_raw` integer strings.
- Times are ISO 8601 UTC.
- Pagination is `?limit=` (default 50, max 200) and `?before=<id>`.
- CORS origins from `CORS_ORIGINS`.
- Public routes are rate-limited per IP (`PUBLIC_RATE_PER_MIN`, default 120).
- Errors: `{ "error": { "code": "...", "message": "..." } }`.

**Public (no key):**

| Route | Returns |
| --- | --- |
| `GET /api/health` | `{ ok, agentAlive, lastTickAt }` (alive = tick within 30 s) |
| `GET /api/status` | mode (paper or live per switch), paused/killed and why, token, pool, quote symbol, trading wallet address, effective state, `paper_bias`, version |
| `GET /api/market` | latest snapshot: mid, ref, d, fee, buy fee, anti-snipe window, depth, metrics windows |
| `GET /api/market/history?window=1h\|24h\|7d` | downsampled snapshots (≤ 500 points) |
| `GET /api/swaps` | the pool's swaps, paginated, ours flagged, traders as short hashes |
| `GET /api/anomalies` | live and recent anomalies |
| `GET /api/intel/latest` · `GET /api/intel` | Claude's reads: state, confidence, reasons, risk flags, effective state, model, at |
| `GET /api/decisions` | each decision: proposal or wait, every risk check result, outcome |
| `GET /api/trades?mode=paper\|live` | fills and reverts with tx hash (live), price, fee, gas, slippage against the decision |
| `GET /api/pnl?mode=` · `GET /api/pnl/daily?mode=` | portfolio summary (section 5.3) and daily rows |
| `GET /api/funding` | funding cycles and their steps |
| `GET /api/limits` | the runtime limits and their ceilings: published so anyone can see how the agent is bounded |
| `GET /api/stream` | SSE |

**SSE events:**
- Event types: `tick`, `decision`, `trade`, `intel`, `anomaly`, `funding`, `status`.
- Each event's `data` is the same JSON object the matching REST route returns for one item.
- The server tails the `events` collection by its increasing `seq`: a counter document, polled every 1 s. Events have a TTL of 1 day.
- `Last-Event-ID` resumes from a `seq`. Keep-alive comment every 15 s.
- Streams are capped, since each one polls: `SSE_MAX_PER_IP` (default 5) per client address and `SSE_MAX_STREAMS` (default 200) in all. One more is answered `429 too_many_streams`.

**Operator** (`x-api-key: <OPERATOR_API_KEY>`, timing-safe compare; missing or wrong → 401; unset in env → every operator route 503):

| Route | Body | Effect |
| --- | --- | --- |
| `POST /api/operator/pause` | `{ "reason": "..." }` | pause |
| `POST /api/operator/resume` | `{}` or `{ "confirm": "resume-after-kill" }` | resume |
| `POST /api/operator/kill` | `{ "reason": "..." }` | kill |
| `POST /api/operator/live` | `{ "swaps"?: bool, "funding"?: bool }` | runtime switches |
| `PUT /api/operator/limits` | partial limits | validated against ceilings |
| `POST /api/operator/intel/run` | `{}` | a Claude read on the next tick |
| `POST /api/operator/funding/run` | `{}` | a funding cycle on the next tick |
| `POST /api/operator/trades/:id/settle` | `{ "amountOutRaw": "...", "reason": "..." }` | settle a stuck live trade as filled (section 10) |
| `GET /api/operator/commands` | | command history: who (key fingerprint), what, when, result |

**Replies and validation:**
- Each POST/PUT answers `202 { "command": { "id", "status": "pending" } }`. The agent marks the command `applied` or `rejected` with a reason within one tick, and an SSE `status` event follows.
- Validation that needs no agent state (ceilings, body shape, env switches) happens in the server and answers 4xx immediately.

`docs/API.md` documents every route, request and response with real example JSON, the SSE event shapes, errors, auth and pagination. It is written for a frontend developer who will not read the code.

## 9. Data (MongoDB)

| Collection | Holds | Kept |
| --- | --- | --- |
| `state` | one doc: ingest cursor, EMA, switches, limits, pause/kill, last trade times | forever |
| `commands` | operator commands and results | forever |
| `snapshots` | one per tick | TTL 7 d |
| `swaps` | the pool's swaps (unique `txHash+logIndex`) | forever |
| `anomalies` | flags | forever |
| `intel` | Claude reads | forever |
| `decisions` | proposals or waits, checks, outcome | forever |
| `trades` | paper and live fills | forever |
| `sends` | the send ledger (moontra's shape) | forever |
| `funding` | funding cycles and steps | forever |
| `portfolio` · `pnl_daily` | per mode | forever |
| `events` | SSE feed, `seq` | TTL 1 d |
| `counters` · `locks` | sequences, the agent lease | n/a |

Indexes are created at startup.

## 10. Errors and recovery

- **Reads.**
  - moontra's RPC client retries rate limits with backoff, including Montra's per-item `-32005` busy reply (but not on a log query, whose range is halved at most 4 times a scan, nor on a `-32005` that names a log limit). A `-32005` in a provider's rate-limit words is a rate limit, backed off and retried for a log query too. A read waits a 429's `retry-after`, at most 60 s.
  - A tick whose reads fail writes no snapshot. Stale data follows section 3's rule: no successful pool read for 30 s emits the `stale_data` anomaly. The `stale_data` risk check (section 5.2) blocks a trade when more than 30 s have passed between the tick's successful pool read and the check itself, so a tick whose later steps were slow cannot trade on its old read.
  - An optional `READ_RPC_URL` (for example a dedicated Elysium endpoint) takes the read load; sends always go to `MONTRA_RPC_URL`, which may be any Elysium RPC (docs 2026-12-03 2527). `npm run check` refuses either RPC when it answers another chain id.
- **Claude.** Section 4, rule 4.
- **Sends.**
  - A refusal before broadcast is recorded and blocks only that trade.
  - A maybe-sent failure leaves the step unsettled. The next tick settles it before anything else, by receipt or the two-phase drop rule. A maybe-sent failure is what Montra calls "may have" (docs 2026-12-03 2509). Its 30 s hold after five such answers is waited out when it says when (a `limit` with `retryAfter`), and is otherwise settled like any maybe-sent send.
  - A held send the node returns in a block but with no receipt (final review M2) can never be dropped or replaced: the settle looks once more for its receipt, then holds it, never sending it again (a re-send would only meet "nonce too low" and a 60 s confirm wait on every tick), and counts the answer on its send row (`included`). After 10 (`STUCK_AFTER`), a trade's swap whose pool `Swap` log from that transaction is in that block succeeded: its row is recorded `mined`, so the trade becomes stuck and the operator settles it (`trade_settle`). Any other such send (a funding send, or a swap without that log) is logged as an error with one `status` event (`reason: "send_stuck"`): nothing is credited without its receipt, and it settles once the read RPC (`READ_RPC_URL`, else `MONTRA_RPC_URL`), which recovery reads receipts through, returns the receipt. A funding operator command that settles a send on the explorer's word is not built (owner decision: it would credit or debit funding without a receipt).
  - A send answered with a rate limit known by its code (HTTP 429, Montra's `limit`, a provider's `-32017` or `-32007`) waits and sends the same bytes again. A provider's limit known only by its words is not read as one: it is held as maybe-sent and settled like any maybe-sent send (the safe direction: the same bytes, never different ones).
  - The agent never builds a new trade while a send is unsettled.
- **Crash or restart.** `recover.js` runs before the first tick:
  - settle unsettled sends;
  - abandon unfinished funding cycles once their sends are settled (it never finishes one), first booking each of their steps that landed after the cycle stopped, then writing each step as its send settled and what the transfers moved (section 6.2, Booking);
  - re-read balances;
  - leave pause and kill as stored.
- **A pending live trade whose fill cannot be read** (a receipt without its `Swap` log, a receipt the node does not return for a swap its send ledger has mined, a node error) never stops the tick. It stays pending, so no trade is made behind it, and its attempts are counted on the trade. After 10 failed attempts it is marked `stuck: true` with an `error`, and a `status` event follows (`reason: "trade_stuck"`). A swap its send ledger has reverted, whose receipt is still not returned on the 10th read, is booked reverted from the ledger row instead, with gas 0, and the decision's note says so (cleanup hd-1).
  - **Each finished trade is booked onto its row once** (cleanup hd-15; final review C1 for step 12's own fills). `resolvePendingTrades`, a settle, and step 12 for the fill it made (paper or live, a fill read from its receipt at once) write it with its final fields, `booked: false` and the note its decision is to carry (`bookNote`, so a booking finished on a later tick writes the note too: final review L15); the agent books it (the decision, the fill on the row with its id in the row's `bookedTradeIds`, then `booked: true`, then its events), and saves the row at once. One whose booking did not finish (a crash, an error, a decision update that throws) is booked by step 2 on a later tick (paper trades too, whatever the mode), and the row's `bookedTradeIds` keeps it from being booked twice. Until then step 9 keeps the stored live row's balances, as it does for a pending trade, so the wallet's balances never take in a fill booked later. A failed event never stops the booking.
  - **The operator settles it** (`trade_settle`, `POST /api/operator/trades/:id/settle`; hardening, stage 2.1). They look up its `txHash` on the explorer and give what the wallet received (`amountOutRaw`) and a `reason`.
  - The server and the agent both check it. The trade must be live, pending and stuck (else `unknown_trade`, `not_stuck`, `already_settled`).
    - The amount must be at least its `minOutRaw` (the swap succeeded, so the router enforced it) and under 10 × `minOutRaw` (else `invalid_amount`). A true fill is at least `minOutRaw`, so one appended digit always lands at 10 × or more, and a dropped digit falls under `minOutRaw`. A stored `minOutRaw` that is missing, malformed or 0 is refused (fail closed).
    - Its swap's send-ledger row must be `mined` (else `swap_not_mined`). The sender marks a row mined only on a receipt that says the swap succeeded. A reverted, dropped or refused swap, or one with no row, is booked reverted by `resolvePendingTrades` itself. Settling it as filled would credit tokens that never arrived.
    - When the agent applies it, a receipt that can be read must also say the swap succeeded (else `swap_not_mined`).
  - The agent books it as filled through the same code as a fill read from its receipt: the recorded `amountInRaw`, the given `amountOutRaw`, the inventory, P&L, decision outcome (`live_filled`) and events. The gas is the receipt's when it can be read and parsed, else 0, and the decision's note says which. The fee is not known (`feeRaw: null`).
  - It is never booked without a time (final review of stage 2.1, item 1). A filled trade with `blockTime: null` fell out of every integrity window and gap: no range matches null, and the last-side lookup sorts null last. Right after such a settle the agent could trade the other side inside the 600 s gap, and buy past `MAX_NET_BUY_PCT_24H`. Now its time is its block's; when that can't be read, it is booked at the later of the latest block's time and the swap's deadline (its signed deadline, else its own `at` plus `DEADLINE_SEC`): never earlier than it can have been mined (cleanup hd-2, hd-4: a lagging node's latest block can come before the swap's, and `DEADLINE_SEC` may have changed since the swap was signed). Such a trade is marked `blockTimeFrom: "settle"`, the note says so, and the learner gives it no markouts. With no time at all, the settle is rejected `settle_failed` and nothing is booked.
  - As a defence in depth, `tradeStats` counts a filled trade whose `blockTime` is not a time (not a finite number over 0: a node's 0 is 1970) by its `at` (as landing now when `at` is not a time either), in the last-side lookups and in the windows; a reverted one counts there only as an attempt (trades per hour, the last trade). A fill read from its receipt is never booked without its block's time either: a block the node does not return leaves the trade pending, to be read again.
  - The trade gets `settledBy: "operator"` (shown by `GET /api/trades`) and `settleReason` (kept in the trade and the command). Only from pending: a trade settled in between is left as it is, and the command is rejected `already_settled`.
  - A throw while settling (`settleTrade`: the database, the node) never leaves `applyCommands`. It is logged, the command is rejected `settle_failed`, and the commands queued behind it (a kill) still apply. A throw while booking a trade already settled is not a rejection (a retry would only be `already_settled`): it is logged, the command's note says so, and step 2 books the trade on a later tick.
  - A database error while the command is planned (`settleContext` reads the trade and its ledger row, outside that catch, as strategy commands read their versions) does leave `applyCommands`: it fails that tick closed, before anything is read or traded. The command stays pending, and it and the commands behind it are applied on a later tick; at start, the agent stops and pm2 restarts it.
- **Lock lost.** If the lease can't be renewed, the agent stops trading at once and exits non-zero. pm2 restarts it.
- **Restart after a hard crash.** The dead agent's lease is still stored. On start, the agent waits until it has been over for 5 s, looking again every 5 s, and then takes the lock. If another agent keeps renewing it for two leases (120 s), it gives up with a clear error.
- **Logs.** One line per tick at debug level; decisions, trades, refusals and errors at info and above. No key material is ever logged. The line each process prints to stderr as it stops on an error (`ELYMM agent stopped: …`, and the same for the API and the learner) is redacted as a log line is: a URL keeps only its scheme and host, and a key-like hex is removed (final review of stage 2.1, item 6).

## 11. Testing

- **Framework.** `node --test` with `mongodb-memory-server`. Tests never touch a network. A fake RPC and a fake chain serve canned `eth_call`, `eth_getLogs`, blocks and receipts; a fake Anthropic client returns canned or failing replies.
- **Unit tests:**
  - the pure functions: price math, EMA, signal, sizing, metrics, anomaly rules, rules classifier, merge and clamp, budget, every risk check, paper fill pricing, P&L;
  - the allowlist, one test per forbidden call.
- **Integration tests:**
  - a whole tick on the fake chain, from swaps to decision to paper fill;
  - command handling;
  - recovery with an unsettled send;
  - the API routes with supertest-style requests against a real Express app on an in-memory DB;
  - SSE resume by `Last-Event-ID`.
- **Live-off tests:**
  - with `LIVE_SWAPS_ALLOWED` unset, a decision never reaches the sender;
  - `guardSends` refuses `eth_sendRawTransaction` in paper mode.
- **`npm run check`** (manual, read-only, real RPC): checks that the read RPC and the send RPC answer Elysium's chain id, resolves the token, reads the pool, quotes a buy and a sell, reads claimable. It never signs.

## 12. Out of scope for stage 1

- Learning (stage 2) and bands (stage 3).
- A frontend.
- USD figures.
- More than one token per instance, or more than one trading wallet (never).
- Any feature that disguises who is trading or splits activity across wallets.

## 13. Config reference (environment)

Required always: `MONGODB_URI`, `TOKEN`, `MONTRA_RPC_URL` (default `https://rpc.montramarkets.xyz`), `REGISTRY` (default `0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7`), `ANTHROPIC_API_KEY` (if missing, intel runs rules only and says so in status).

Paper: `PAPER_START_QUOTE` (required), `PAPER_START_TOKEN`, `PAPER_LATENCY_SEC`.

Live: `LIVE_SWAPS_ALLOWED`, `LIVE_FUNDING_ALLOWED`, `TRADING_KEYSTORE` or `TRADING_PRIVATE_KEY`, `FEE_KEYSTORE` or `FEE_PRIVATE_KEY`, `KEYSTORE_PASSPHRASE`, `OWNER_ADDRESS`, `FUNDING_MODE`, `FUNDING_AI_PCT`, `FUNDING_EVERY_MIN`, `FUNDING_MIN_CLAIM`, `AI_MAX_CAPITAL_QUOTE`, `SPLITTER` (splitter mode), `GAS_RESERVE_HYPE`, `GAS_TOPUP_HYPE`, `GAS_TOPUP_MAX_QUOTE`, `GAS_ROUTE`, `APPROVE_UNLIMITED`.

Engine and risk: every name in sections 5.1 and 5.2, with the defaults given there, plus `DEPTH_EVERY_TICKS` (6), `TICK_MS` (5000), `MIN_TRADE_QUOTE` (required, in quote units), `MAX_TRADE_QUOTE` (optional), `SLIPPAGE_BPS` (50), `DEADLINE_SEC` (60); `HARD_*` ceilings default to twice the default limit, except `HARD_MAX_DRAWDOWN_PCT` (25) and `HARD_MAX_DAILY_LOSS_PCT` (10).

Intel: `INTEL_MODEL`, `INTEL_EVERY_MIN`, `INTEL_MIN_GAP_SEC`, `INTEL_MIN_CONFIDENCE`, `INTEL_TIMEOUT_MS`, `INTEL_DAILY_BUDGET_USD`, `INTEL_PRICE_IN_PER_MTOK`, `INTEL_PRICE_OUT_PER_MTOK`, `VOL_HIGH` (0.03 per 1-min return stdev over 15 min), `THIN_IMPACT_BPS` (100), `TREND_PCT` (10).

API: `PORT` (3200), `CORS_ORIGINS`, `OPERATOR_API_KEY` (at least 24 characters when set), `PUBLIC_RATE_PER_MIN`, `SSE_MAX_PER_IP` (5), `SSE_MAX_STREAMS` (200).

Every number is parsed strictly. A malformed value stops startup with the variable's name, as moontra's config does. An RPC URL is echoed in such an error as its scheme and host only, never its path, query or userinfo.

One database per token: `MONGODB_DB` (default `elymm`) holds one token's data, and the agent refuses to start when `TOKEN` is not the token its database was used for.
