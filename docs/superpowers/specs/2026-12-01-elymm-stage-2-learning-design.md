# ELYMM stage 2: learning from its own results

**Date:** 2026-12-01
**Status:** approved by the owner in conversation. The answers: goal "Profit within risk", applying "Approval, auto switch", scope "Strategy + regimes", history "Other tokens, then own", Claude's role "A: researches, replay judges", section 1 "yes build it". The owner did not see sections 3 to 14 before building began; every choice made there is listed in the Decisions table, marked *default*, and can be overruled.

Builds on the stage 1 spec, `docs/superpowers/specs/2026-12-01-elymm-design.md` ("stage 1 spec §N" below), and on stage 1's code as merged to `main` at 0d6fc51. `docs NNNN` means line NNNN of `D:\projects\montra\docs\montra\llms-full.txt`.

## Why

Stage 1 adapts to the market: every tick it classifies the market and trades by a fixed table. It never learns: the same market gives the same response forever, however that response has worked out.

The concept PDF's section 7 asks for learning that is "controlled and evidence-based":
- keep a dataset of market states, decisions, fills, fees, slippage, inventory and the price movement that followed;
- evaluate decisions on execution quality, realized P&L, inventory risk and adverse selection;
- train candidates offline and test them by simulation and historical replay, against a stable baseline, with stress scenarios for thin liquidity, sudden selling and abnormal activity;
- promote a new strategy only when it passes set performance and risk thresholds, and keep rollback;
- never modify its own code or bypass its safety constraints.

It also fixes the LLM's role: it "should interpret complex context, summarize market conditions, explain anomalies, and recommend strategy adjustments. It should not be the low-latency pricing calculator, direct transaction signer, or sole authority for risk decisions."

Stage 2 builds exactly that. Claude is the researcher: it reads the measured results, diagnoses what went wrong and proposes changes with its reasons. A deterministic replay of recorded markets is the judge. The operator, or a two-key auto switch, promotes.

The frontend (`D:\projects\professionalsht-1`) already shows a Learn panel with a fixed baseline, versions, markouts and "promoted only if they beat the baseline, with rollback". Stage 2's API serves those numbers for real (section 11).

## Decisions

| Question | Decision |
| --- | --- |
| What "better" means | **Profit within risk** (owner). Profit and loss marked to market, less penalties for drawdown and for inventory away from its target (section 7.4). |
| How a change is applied | **Approval, with an auto switch** (owner). By default the operator approves each proposal. An auto mode sits behind two keys, `LEARN_AUTO_ALLOWED` in the environment and the runtime `learning` switch, both off. Section 9. |
| What learning may change | **Strategy knobs and the regime table** (owner): the four strategy knobs, the per-state rows, and the three classifier thresholds. Never the risk limits, the integrity rules or the `HARD_*` ceilings. Section 3. |
| Where history comes from | **Other Montra tokens first, then its own** (owner). Section 5. |
| Claude's role | **Researcher; the replay judges** (owner, approach A), with a day of shadow paper trading before a proposal. Claude's market reads also get their own track record. |
| Where learning runs | *default:* a third process, `learner.js`, with no keys. The agent stays the only writer of `state`; the learner asks for changes through `commands`, as the server does. |
| How often | *default:* every 24 h (`LEARN_EVERY_HOURS`), and on an operator command. |
| How the replay prices a trade | *default:* Uniswap v4 math on the liquidity and price that the pool's last recorded `Swap` left, checked against the real quotes of paper fills (section 7.2). |
| What the replay classifies with | *default:* the rules alone. Claude's reads cannot be replayed (none exist for other tokens, and replaying them would cost a call per step). Claude can only add caution in production, so the replay measures the floor. |
| Shadow trial | *default:* 24 h on paper beside the active version (`LEARN_SHADOW_HOURS`). |
| After a promotion | *default:* 48 h probation in both modes, with the previous version as the shadow. If the previous version does clearly better, or a loss limit trips, the agent rolls back by itself. Rolling back to settings that were already approved is always allowed. |
| Auto mode's reach | *default:* each promotion moves each number at most 25 % of its current value (`LEARN_MAX_STEP_PCT`). Switching a side back on for a state (`allowBuys`/`allowSells` false → true) always needs the operator. |
| Claude model and budget | *default:* `claude-opus-5-5`, adaptive thinking, structured output, its own daily budget `LEARN_DAILY_BUDGET_USD` (5). |
| Frontend extras | *default:* out of scope. Market cap, holders, a swap SSE event and CORS `exposedHeaders` are separate work (section 15). |

## 1. Processes

| Process | Command | New in stage 2 | Holds keys |
| --- | --- | --- | --- |
| `agent.js` | `npm run agent` | Reads the active strategy version every tick; runs a shadow version on paper; applies strategy commands; rolls back on probation | yes |
| `server.js` | `npm start` | Learning routes, the `learning` SSE event, strategy operator routes | no |
| `learner.js` | `npm run learner` | Collects history, measures, searches, asks Claude, replays, gates, proposes | **no** |

- **One learner.** It holds a lease in `locks` (`_id: "learner"`), with the agent lock's mechanics (stage 1 spec §10, final review item 5).
- **No sends.** The learner has no wallet and builds no send context. Its RPC client is created with `allowSend: false` and wrapped by `guardSends({ dryRun: true })`, as `scripts/check.js` is.
- **One writer of `state`.** The learner never writes `state`. It writes its own collections (section 12) and queues commands (`commands`, `source: "learner"`), which the agent applies within a tick like the operator's.
- **The learner is optional.** Without it, the agent runs the active version (v1.0 baseline unless one was promoted) and behaves exactly as in stage 1.

## 2. Source layout

```
learner.js                    entry: config, Mongo, read RPC, lock, the cycle loop
src/strategy/
  params.js                   the parameter set: names, ranges, baseline v1.0, validation, clamping, step bounds
  versions.js                 strategies collection: create, get, list, the active/shadow/probation view
src/learn/
  corpus.js                   discovering other tokens (TokenLaunched), choosing them, backfilling their swaps
  measure.js                  markouts, execution cost, P&L by state, outcome counts
  trackRecord.js              scoring Claude's market reads against what followed
  replay/market.js            rebuilding a pool's market from recorded swaps
  replay/impact.js            v4 single-range pricing of a hypothetical trade; model error against paper fills
  replay/run.js               one version over one segment: engine, rules, risk checks, paper portfolio, score
  replay/stress.js            the stress transforms
  search.js                   numeric candidates around the active version
  researcher.js               Claude: diagnosis and proposals; the explanation of a winner
  gates.js                    splits, the pass rules, choosing a winner
  cycle.js                    one learning cycle, step by step, persisted
src/api/learning.js           public learning routes and operator strategy routes
```

Changed: `src/engine/signal.js` and `src/engine/states.js` (the state table is passed in), `src/intel/rules.js` (thresholds passed in, already so), `src/intel/summary.js` and `src/intel/claude.js` (the track record block), `src/market/ingest.js` (liquidity and tick kept), `src/agent/tick.js` and `src/agent/commands.js` (versions, shadow, probation), `src/api/*`, `src/config.js`, `docs/API.md`, `README.md`, `.env.example`.

## 3. Strategy versions (`src/strategy/`)

### 3.1 The parameter set

A version holds exactly these, and nothing else:

| Group | Parameter | Stage 1 source | Baseline v1.0 | Range |
| --- | --- | --- | --- | --- |
| Strategy | `edgeBps` | `EDGE_BPS` | 50 | 10 – 300 |
| Strategy | `refHalflifeMin` | `REF_HALFLIFE_MIN` | 30 | 5 – 240 |
| Strategy | `targetTokenPct` | `TARGET_TOKEN_PCT` | 50 | 20 – 80 |
| Strategy | `sizeScale` | new (stage 1 is 1) | 1 | 0.1 – 1 |
| Classifier | `volHigh` | `VOL_HIGH` | 0.03 | 0.01 – 0.1 |
| Classifier | `thinImpactBps` | `THIN_IMPACT_BPS` | 100 | 30 – 300 |
| Classifier | `trendPct` | `TREND_PCT` | 10 | 3 – 30 |
| Regime rows | `states.<s>.thresholdMult` for `trending_up`, `trending_down`, `thin`, `volatile` | stage 1 spec §5.1 table | 1.25, 1.5, 1.5, 2 | 1 – 4 |
| Regime rows | `states.<s>.sizeMult` for `calm`, `trending_up`, `trending_down`, `thin`, `volatile` | same | 1, 0.75, 0.5, 0.5, 0.5 | 0 – 1 |
| Regime rows | `states.<s>.allowBuys`, `states.<s>.allowSells` for the same five | same | as stage 1 | boolean |

- **Fixed, not learnable:** `calm.thresholdMult` stays 1 (`edgeBps` scales the whole table). The `manipulated` and `unknown` rows stay "never trade". The inventory-skew factor (2) and the size ramp (`|d| / 2t`) stay as stage 1.
- **`sizeScale`** multiplies the stage 1 size formula: `capital × MAX_TRADE_PCT/100 × min(1, |d|/(2t)) × size_mult × sizeScale`. It can only shrink a trade. `MAX_TRADE_PCT` stays an operator limit, and the `trade_size` check still caps every trade.
- **Steps.** A number moves at most `LEARN_MAX_STEP_PCT` of its current value per promotion; a number whose current value is 0 moves at most that share of its range's width instead, so a zeroed `sizeMult` can come back.
- **Ranges** live in `params.js`, and the environment may only narrow them (`LEARN_RANGE_<PARAM>=min,max`, inside the built-in range, or config throws). Every value in a stored version is validated against them on read; a version that fails is refused and the agent stays on the version it has, with an `error` log and a `status` event.
- **Baseline v1.0** is built at first start from the environment's stage 1 values (`EDGE_BPS` and the rest), so an operator who tuned stage 1 by hand keeps those values as the baseline. Its `source` is `baseline`. A stage 1 value outside its built-in range widens that range to include it (logged once), so the baseline is always valid as it stands.

### 3.2 A version

`strategies` collection, one document per version, immutable once written except for `status` and its timestamps:

```
{ _id: "v1.3", seq: 4, label: "v1.3", parentId: "v1.2", source: "baseline" | "learned",
  params: { ... }, createdAt, cycleId,
  status: "candidate" | "shadow" | "proposed" | "active" | "retired" | "rejected" | "rolled_back",
  statusAt, activatedAt, retiredAt,
  evidence: { replay: {...}, stress: {...}, own: {...}, shadow: {...} },
  explanation: "plain-language text from Claude, at most 120 words",
  changes: [{ param, from, to }] }
```

- **Labels.** v1.0 is the baseline. Each version written (a cycle's winner, as a `candidate`) takes the next minor number (v1.1, v1.2 …), so a rejected candidate leaves a gap in the active line. A rollback activates an existing version again; it creates nothing.
- **Commands from the learner and the operator** use stage 1's command mechanism (`commands`, snake_case types), so the learner's `learning_run` is the one type the agent leaves pending for the learner.
- **Exactly one active version.** `state.strategy = { activeId, shadowId, shadowStartedAt, probation: { previousId, until } | null }`, written only by the agent.
- **The agent reads the active version every tick**, after commands and before the reference price. It passes `refHalflifeMin` to `updateRef`, the classifier thresholds to `classifyByRules`, and the strategy knobs and state table to `decideSignal`. Nothing else reads `config.engine` or the classifier thresholds once a version exists.

## 4. What the agent does with versions (`src/agent/`)

### 4.1 Commands

New command types, queued by the operator (through the server) or by the learner, applied by the agent within one tick (stage 1 spec §8 "Replies and validation"):

| Type | Queued by | Effect |
| --- | --- | --- |
| `strategy_shadow` `{ versionId }` | learner | Starts the shadow trial of a `candidate`: `status: "shadow"`, `state.strategy.shadowId`, a fresh shadow paper portfolio. Refused while a shadow trial or probation is running, or a version is `proposed`. |
| `strategy_propose` `{ versionId }` | learner | Marks a version that passed its shadow trial `proposed`, and emits `learning` (`reason: "proposed"`). |
| `strategy_activate` `{ versionId }` | operator (approve), learner (auto mode only) | Makes a `proposed` version active and starts probation (4.3). The learner's command is refused unless both auto keys are on (section 9) and the change switches no side back on. |
| `strategy_reject` `{ versionId, reason }` | operator; learner (a failed shadow trial, 8.4) | `proposed` or `shadow` → `rejected`; a version in its trial also clears `shadowId`. |
| `strategy_probation_pass` `{ versionId, note? }` | learner | Ends a probation that the comparison passed (4.3): the shadow stops, the previous version stays `retired`, and `learning` (`reason: "probation_passed"`, `detail: { previousId, note? }`) follows. `note` says how it was judged, e.g. `unjudged: no marks in the window` when no snapshot marked the probation's hours. |
| `strategy_rollback` `{ toId?, reason? }` | operator; agent itself (4.3); learner (4.3) | Activates `toId`, or the version active before the current one, ending any probation. Allowed in any mode, because it only returns to settings that were already active. |

Every one is recorded in `commands` with its result, and a `learning` SSE event follows.

### 4.2 Shadow trial

While `state.strategy.shadowId` is set, each tick runs a second decision with the shadow version's parameters, on the same market read, metrics, anomalies and effective state:
- **Paper only, always.** It has its own portfolio (`portfolio` row `mode: "shadow"`, seeded at the start of the trial with the balances of the row the agent trades on: the paper row's, or the live row's when the agent trades live, so the shadow starts where the row it is compared against stands; a shadow version with another `targetTokenPct` trades toward it at real cost), its own decisions (`decisions` with `mode: "shadow"`, `versionId`) and its own trades (`trades` with `mode: "shadow"`).
- **Every risk check runs**, on the shadow's own trade history and portfolio, with the same operator limits.
- **It never sends, never touches the live or paper rows,** and never counts toward their checks (volume share, net buy, gaps).
- **Its fills** use stage 1's paper fill (stage 1 spec §5.3): the same latency, the same quote.
- After `LEARN_SHADOW_HOURS` the learner reads the trial (section 8.4) and queues `strategy_propose` or marks the version `rejected`; the agent then clears `shadowId`.

### 4.3 Probation and automatic rollback

When a version is activated, the version it replaced is `retired` and runs as the shadow, with 4.2's machinery, for `LEARN_PROBATION_HOURS` (48): `state.strategy.shadowId = previousId` and `state.strategy.probation = { previousId, until }`. During probation:
- **The agent rolls back by itself** when the daily-loss pause or the drawdown kill trips. It queues nothing: it applies `strategy_rollback` to `previousId` on the spot, marks the new version `rolled_back`, and emits `learning` (`reason: "rolled_back"`, with the trigger).
- **The learner rolls back** when, at the end of probation, the previous version's shadow score beats the new version's paper score by more than `LEARN_ROLLBACK_MARGIN` (section 7.4 units), measured over the same probation hours.
- **The agent never ends a trial or a probation on its own clock.** The learner checks due trials every minute (also from a running cycle's heartbeat, at most once a minute) and queues `strategy_propose` or `strategy_reject` for a shadow trial, and `strategy_probation_pass` or `strategy_rollback` for a probation. Without a running learner, a trial or probation simply continues (the agent's own loss-limit rollback still applies).
- At the end of probation without a rollback, the shadow stops and the previous version stays `retired`. A rollback makes it `active` again and marks the version it replaces `rolled_back`.

Probation and rollback work the same in approval and auto mode.

## 5. History (`src/learn/corpus.js`, `src/market/ingest.js`)

### 5.1 Swap records keep liquidity and tick

`decodeSwap` keeps the PoolManager `Swap` event's `liquidity`, `tick` and `fee` (as `lpFeePips`) with `sqrtPriceX96`. Stage 1 swap documents lack them; the replay treats such a swap as carrying the last known liquidity, and the learner backfills the missing values for the own token once (5.3).

### 5.2 Other tokens (the corpus)

- **Discovery.** `TokenLaunched` logs from the Montra factory (docs 1885), read from the factory's deployment block, give each token's `token`, `poolId`, `quote` and `quoteIsCurrency0`. Decimals and symbols come from the same reads as `resolvePool`.
- **Choice.** Every `LEARN_CORPUS_REFRESH_DAYS` (7) the learner picks up to `LEARN_CORPUS_SIZE` (8) tokens, other than the own token, with at least `LEARN_CORPUS_MIN_SWAPS_DAY` (50) swaps a day on average over the last `LEARN_WINDOW_DAYS` (30), counted from the `Swap` logs themselves. Tokens with the own token's quote are taken first, then by swap count. `LEARN_CORPUS_TOKENS` (a comma list of addresses) replaces the choice entirely.
- **Backfill.** For each chosen token, the pool's `Swap` and `FeeAccrued` logs over the window, with traders, through stage 1's `ingestSwaps` and its pairing, into `corpus_swaps` (keyed by `poolId`, unique `txHash + logIndex`). A per-token cursor in `corpus_tokens` makes each later cycle read only new blocks. A token whose reads revert (its `tokenView`) is skipped by the automatic choice, not fatal to it; the call budget is soft (checked between ingests, so a token may overshoot by one ingest; the setup reads are counted, not budgeted).
- **The RPC's limits** (docs 2026-12-03 2518-2519): a query names the PoolManager and the indexed pool id, so up to 100,000 blocks a query; at most 5 `eth_getLogs` in a batch. The learner's client has its own rate, `LEARN_RPC_PER_SEC` (2), well under the agent's, and treats Montra's busy reply as stage 1's client does: it is retried for every read but `eth_getLogs`, whose range `scanLogs` halves (the fresh ranges after it are read at that size).
- **Pruning.** Corpus swaps older than the window plus 7 days are deleted at each cycle. A token dropped from the corpus keeps its rows until they age out.

### 5.3 The own token

The own token's swaps are already in `swaps`, kept forever. At its first cycle the learner reads the pool's logs back to its `TokenLaunched` block, fills any gap before the agent's first cursor, and fills in `liquidity`, `tick` and `lpFeePips` on stage 1 rows: a row the pool's logs do not hold, in a span read completely, is marked `fillTried` and skipped from then on, and a row with a liquidity but no LP fee is read again for it. Snapshots (7-day TTL) are not needed: the replay rebuilds the market from swaps alone.

### 5.4 How much each counts

- **Segments.** History is cut into 24 h segments per token (UTC days). A segment with fewer than 20 swaps is skipped.
- **Weights.** A corpus segment weighs 1. An own-token segment weighs `LEARN_OWN_WEIGHT` (3).
- **The own-token gate.** Once the own token has at least `LEARN_OWN_MIN_DAYS` (7) scored segments, a candidate must also pass on the own token's validation segments alone (section 8.2). Before that, the corpus decides, and the proposal says so.

## 6. Measuring results (`src/learn/measure.js`, `src/learn/trackRecord.js`)

Each cycle measures the agent's own trades and decisions, paper and live separately, over the window:

| Measure | How |
| --- | --- |
| **Markouts** | For each filled trade, the pool's mid at fill time + 1, 5 and 30 min (the last swap's price at or before that time), signed so that positive is good for us: `(mid_later − price) / price` for a buy, the negative for a sell, in bps. Stored on the trade (`markouts: { m1, m5, m30 }`) once all three are due. |
| **Execution cost** | Per fill: `(price − mid_at_decision) / mid_at_decision` for a buy, the negative for a sell, in bps. It includes the fee and price impact. Stored as `costBps`. |
| **Adverse selection** | The share of fills whose `m5` is negative, and the mean `m5`, overall and by state. |
| **P&L by state** | Each fill is booked to the effective state of its decision. Per state and side, the edge it captured against mid (the negative of its cost, in quote) and its m30 markout value (in quote) are summed. Realized P&L per fill is not stored, so these two stand for it. |
| **Outcome counts** | Decisions by outcome (`paper_filled`, `live_filled`, `blocked`, `wait`, `reverted`, `error`) and blocked decisions by failing check code. |
| **Claude's track record** | For each intel read, what followed over the next 30 min: the realized 15 min volatility and 1 h price change at +30 min (computed by stage 1's `computeMetrics`), and the states the rules gave on the ticks in between. A read is **confirmed** when the rules reached its state, or a more careful one by `STATE_ORDER`, on at least a third of those ticks. Per stated state: count, confirmed share, mean realized volatility, mean price change, and the P&L of fills made while it was in force. |

- Markouts and costs are written onto `trades` by the learner (a field-level `$set` on documents the agent has finished with: `status` filled and settled). They are the only fields the learner writes outside its own collections.
- The measurement report of each cycle is stored in its `learning_cycles` document (section 12).
- **The track record goes back to Claude's market reads.** Stage 1's market-read input (stage 1 spec §4) gains a `trackRecord` block: the latest per-state table, numbers only. The system prompt gains one paragraph: the table is how its own earlier reads of this market turned out; use it to calibrate confidence. Its role is unchanged: its read can still only add caution.

## 7. The replay (`src/learn/replay/`)

### 7.1 Rebuilding a market

For one token and one segment, `market.js` turns the recorded swaps (own: `swaps`; corpus: `corpus_swaps`) into a step series. Every `LEARN_STEP_SEC` (15 s) from the segment's start, each step has:
- **mid**, from the last swap's `sqrtPriceX96` at or before the step;
- **liquidity**, the same swap's `liquidity`;
- **fee**, the rate of the last swap with a paired `FeeAccrued`: its fee over the swap's input amount, in pips (a segment that overlaps a token's anti-snipe window is skipped, so the rate is the pool's settled `totalFee`);
- **the swaps since the last step**, with traders, as stage 1's metrics and anomaly detectors take them;
- **a depth probe**, computed by `impact.js` for stage 1's three probe sizes.

The first 6 h before each segment are replayed as warm-up (the EMA, the metric windows, the anomaly TTLs) and not scored.

### 7.2 Pricing a hypothetical trade (`impact.js`)

- **Within one liquidity range,** a v4 swap of `amountIn` (after the fee, `amountIn × (1 − fee/1e6)`) moves the price by: token0 in, `1/√P' = 1/√P + Δx/L`; token1 in, `√P' = √P + Δy/L`. The amount out is the difference in the other reserve. Montra pools start as one seeded range (docs 1402), and stage 1's `price_impact` check caps a trade at `MAX_IMPACT_BPS` (100), so a trade the replay lets through moves the price by at most about 1 % and does not cross the range.
- **The price path is the recorded one.** Our hypothetical trade is filled at the modelled price, and the market continues as it really did: the replay assumes we are a price taker. To keep that honest:
  - the `volume_share` check (20 % of pool volume) runs in the replay as in production;
  - our own simulated price impact over the last 60 min is carried into the next fills of the same side, decaying linearly to zero over `LEARN_IMPACT_DECAY_MIN` (10), so that repeated buys into a dip pay for each other.
- **Model error.** For every own paper fill in the window, `impact.js` prices the same trade from the last swap at or before the fill's block (not the decision's, so the price moving during the paper latency is not counted as model error) and compares it with the fill's real quote. The cycle stores the median and the 90th percentile of the absolute error in bps. With at least 20 such fills and a median above `LEARN_MAX_MODEL_ERROR_BPS` (25), the cycle refuses to propose and says why.

- **The LP fee.** Past a pool's LP line (docs 223, 263-269, 1432), the pool also charges its LP fee on its own input, compounding with the hook's fee. Each swap record keeps the `Swap` event's `fee` as `lpFeePips` (docs 1150), the steps carry it, and `quoteOut` applies v4's `amountRemainingLessFee = floor(amount × (1e6 − lpFeePips) / 1e6)` to what the pool swaps. A row without `lpFeePips` (stage 1 rows not yet backfilled) takes the last known value, else 0.
- **Known limit of the model.** It does not model Montra's floor on sells at the opening price. The model-error gate above is what catches a pool where it matters.
- **Known limit: the own token's path includes our own live swaps.** The own token's recorded swaps are replayed as they are, the agent's own (`ours: true`) included, so once the agent has traded live, the recorded price path and pool volume carry the active version's own impact. A replayed version trades on a market partly shaped by the version it is compared with, and the `volume_share` check counts our live volume as the pool's. Paper fills never move the pool, and the corpus has none of our swaps. Taking our swaps out would not give the market as it would have been without them (others traded against our prices), so they are kept, and this is stated instead.

### 7.3 Running a version (`run.js`)

For one version and one segment, every step does what the agent does every tick, with the same code:
1. `updateRef` with the version's `refHalflifeMin`;
2. `computeMetrics` and `detectAnomalies` on the replayed swaps and steps;
3. `classifyByRules` with the version's thresholds (the effective state is the rules' state; section "Decisions");
4. `decideSignal` with the version's knobs and table;
5. the proposal priced by `impact.js`;
6. `runChecks` with every stage 1 check, using the operator's current runtime limits and the replayed portfolio and trade history. `stale_data`, `anti_snipe` and `band_in_range` pass by construction; `balance` keeps stage 1's gas reserve rule;
7. a paper fill `PAPER_LATENCY_SEC` later, priced from the step it lands on.

The daily-loss and drawdown checks act as in production: a tripped daily loss stops the segment's trading for the rest of the day, a tripped drawdown stops the segment.

Each segment starts every version from the same position: the same capital, `LEARN_REPLAY_CAPITAL_QUOTE` (default: the paper portfolio's starting quote), split at the baseline's (the cycle's active version's) `targetTokenPct` at the segment's first scored mid. A version with another target trades toward it through the engine, at the replay's real cost (the inventory skew pushes it there); it is never handed its own split for free. Its `inventoryDevPct` (7.4) is still measured against its own target.

### 7.4 The score

Per segment, in percent of starting capital:
- `returnPct`: end capital minus start capital, both marked at mid, over start capital;
- `maxDrawdownPct`: the worst fall of marked capital from its running peak;
- `inventoryDevPct`: the time-weighted mean of `|tokenValueShare − targetTokenPct/100| × 100`.

`score = returnPct − LEARN_DD_WEIGHT (1.0) × maxDrawdownPct − LEARN_INV_WEIGHT (0.02) × inventoryDevPct`.

A segment where the drawdown check would have killed scores its value at the kill and counts as **breached**.

### 7.5 Stress scenarios (`stress.js`)

Each validation segment is also replayed under three transforms of its recorded market, for both the candidate and the baseline:

| Scenario | Transform |
| --- | --- |
| `thin` | Every recorded `liquidity` divided by 2 (prices unchanged): impact doubles. |
| `selloff` | At a random point in the segment (seeded by the segment id), the mid falls 30 % over 5 min and recovers half of that, linearly, over the next 6 h; liquidity is unchanged. |
| `abnormal` | In a random 2 h window (seeded), every swap is duplicated as a round trip by one trader, and sandwich triples (a buy before and a sell after a recorded swap, by one trader, in its block) are inserted, so stage 1's `round_trip`, `concentration` and `sandwich` detectors fire. The sandwiches are critical, so the rules classify the window `manipulated`. |

## 8. Search, Claude and the gates

### 8.1 Splits

Within `LEARN_WINDOW_DAYS`, per token, the most recent 30 % of segments are **validation**; the rest are **training**. The baseline in every comparison is the version active when the cycle started.

### 8.2 Candidates and the pass rule

1. **Numeric search** (`search.js`). `LEARN_SEARCH_SIZE` (24) candidates, each moving 1 to 3 numeric parameters of the active version, chosen at random (seeded by the cycle id) within the parameter's range and within `LEARN_MAX_STEP_PCT` of its current value. Booleans are not searched. All are replayed on the training segments; the best 3 by weighted mean score go on.
2. **Claude's candidates** (8.3): up to 3, clamped to the ranges and step bound.
3. **Validation.** Every remaining candidate and the baseline are replayed on the validation segments and under the stress scenarios.

A candidate **passes** when all of these hold:
- its weighted mean validation score beats the baseline's by at least `LEARN_MIN_GAIN` (0.10);
- it beats the baseline on at least `LEARN_MIN_WIN_PCT` (55) % of validation segments;
- in each stress scenario, its mean score is at least the baseline's minus `LEARN_STRESS_TOLERANCE` (0.25), and it breaches no more segments than the baseline;
- with the own-token gate open (5.4), its mean own-token validation score is at least the baseline's;
- the model error check (7.2) did not refuse the cycle.

The passing candidate with the best weighted mean validation score is the **winner**. No winner, no proposal; the cycle still records everything.

### 8.3 Claude as researcher (`researcher.js`)

Two calls per cycle, through the Anthropic SDK as stage 1's intel client makes them (`maxRetries: 0`, abort on timeout, structured output, a cached system prompt), with `LEARN_MODEL` (`claude-opus-5-5`), adaptive thinking, and its own budget `LEARN_DAILY_BUDGET_USD` (5), tracked like `INTEL_DAILY_BUDGET_USD`.

- **Research call,** after measuring and the numeric search's training results. Input, numbers and short labels only (no addresses, no keys; traders never appear):
  - the measurement report (section 6) and Claude's track record;
  - the active version, the ranges and the step bound;
  - the numeric search's top results on training data;
  - **its notebook**: the last `LEARN_NOTEBOOK_CYCLES` (10) cycles' diagnoses, candidates, what each scored in validation and stress, and whether it passed, shadowed, was promoted or rolled back.
  Output (schema-checked): `{ diagnosis: string[] (≤ 5), candidates: [{ changes: { <param>: value }, hypothesis: string, expected: string }] (≤ 3), note_for_next_cycle: string }`. Unknown or fixed parameters are dropped, and out-of-range values and steps over the bound are clamped to the range and the step bound, each with a recorded reason.
- **Explanation call,** only when there is a winner: given the winner's changes and evidence, a plain-language explanation of at most 120 words for the operator and the public page. It must say what changed, why, and what the evidence was, with no promise of returns.
- **Failure** of either call (timeout, error, budget, schema) is recorded on the cycle and never stops it: without the research call the numeric candidates go on alone; without the explanation a fixed template lists the changes and the evidence.

### 8.4 Shadow and proposal

The winner is written as a version with `status: "candidate"` and the learner queues `strategy_shadow`. After `LEARN_SHADOW_HOURS` (24) the learner scores the shadow's paper portfolio and the row the agent traded on (the live row when it traded live in the trial, else the paper row) over the same hours, with section 7.4's formula. The trial passes when the shadow's score is at least the paper row's minus `LEARN_SHADOW_TOLERANCE` (0.25) and the shadow breached no loss limit. It then queues `strategy_propose`; otherwise it marks the version `rejected` with the reason. A shadow trial with no trades by either side passes on the replay evidence alone, and the proposal says so.

One version at a time is in shadow, proposed or on probation. A cycle that finds a winner while one is pending records it and stops there.

## 9. Applying a proposal

| Mode | What happens to a `proposed` version |
| --- | --- |
| **Approval** (default) | Nothing, until the operator calls `POST /api/operator/strategy/approve`. `.../reject` rejects it. It waits indefinitely; a later cycle's winner is recorded but not shadowed while it waits. |
| **Auto** | The learner queues `strategy_activate` at once. |

- **Auto needs both keys:** `LEARN_AUTO_ALLOWED=true` in the environment and the runtime `learning` switch on (`POST /api/operator/live { "learning": true }`, refused with 409 `not_allowed_by_env` when the environment forbids it). Both are off by default, as with live swaps and funding.
- **Even in auto mode,** a version that switches a side back on for a state (`allowBuys` or `allowSells` from false to true) is left `proposed` for the operator.
- **Live trading uses the active version too.** There is one active version for paper and live. The live switch is unaffected: activating a version never turns live trading on.

## 10. Errors and recovery

- **A cycle is a sequence of persisted steps** (`collect`, `measure`, `search`, `research`, `validate`, `explain`, `shadow`), each recorded on its `learning_cycles` document with its result or error. A crashed learner resumes an unfinished cycle at its first unfinished step, unless the cycle is older than `LEARN_EVERY_HOURS`, in which case it is closed as `abandoned` and a new one starts.
- **A failed step** is recorded and ends the cycle as `failed`, except `research` and `explain`, which degrade (8.3). The next cycle starts on schedule.
- **The RPC** fails as in stage 1: retried with backoff, and a collect step that cannot finish uses what it has, recording the gap.
- **The agent never waits on the learner.** No learner, a crashed learner or a stuck cycle leaves the agent on its active version.
- **A version the agent cannot validate** (3.1) is refused; the agent stays on the version it has.

## 11. API (`src/api/learning.js`)

Public (no key, rate-limited like stage 1's routes):

| Route | Returns |
| --- | --- |
| `GET /api/strategy` | The active version (label, params, source, activatedAt, explanation, changes from its parent), the baseline's label, the shadow (if any, with its start and the hours left), probation (if any), and the auto mode's two keys |
| `GET /api/strategy/versions` | Every version, newest first, paginated as stage 1 (`?limit=`, `?before=`) |
| `GET /api/learning` · `GET /api/learning/latest` | Cycles: when, steps and their results, the measurement summary, candidates (source, changes, training, validation and stress scores, pass or why not), the winner, Claude's diagnosis, the model error, the outcome |
| `GET /api/performance?mode=paper\|live\|shadow` | Markout means (m1, m5, m30), the adverse-selection share, mean execution cost, outcome counts, blocked counts by check, P&L by state |
| `GET /api/intel/track-record` | Claude's per-state track record |

- `GET /api/status` gains `strategy: { active, shadow, probation }` (labels).
- `GET /api/trades` items gain `markouts` and `costBps` once measured.
- **SSE:** one new event type, `learning`, with `reason` `cycle_finished`, `shadow_started`, `proposed`, `activated`, `rejected`, `rolled_back` or `probation_passed`, and the version or cycle.

Operator (`x-api-key`, stage 1's rules; each answers `202` with a command):

| Route | Body | Command |
| --- | --- | --- |
| `POST /api/operator/strategy/approve` | `{ "versionId" }` | `strategy_activate` |
| `POST /api/operator/strategy/reject` | `{ "versionId", "reason" }` | `strategy_reject` |
| `POST /api/operator/strategy/rollback` | `{ "toId"? }` | `strategy_rollback` |
| `POST /api/operator/learning/run` | `{}` | a cycle on the learner's next check (the learner polls `commands` for `learning_run` every minute) |
| `POST /api/operator/live` | `{ "learning"?: bool }` added | the auto switch |

`docs/API.md` documents all of it with example JSON, as stage 1's routes are.

## 12. Data (MongoDB)

| Collection | Holds | Kept |
| --- | --- | --- |
| `strategies` | versions (3.2) | forever |
| `learning_cycles` | one per cycle: steps, measurement report, candidates and scores, Claude's input digest and output, model error, winner, outcome | forever |
| `corpus_launches` | every `TokenLaunched` seen (token, pool id, quote, side, block), with the scan cursor | forever |
| `corpus_tokens` | chosen tokens: pool, quote, decimals, chosen at, cursor | forever |
| `corpus_swaps` | other tokens' swaps (unique `poolId + txHash + logIndex`) | window + 7 d |
| `portfolio` · `decisions` · `trades` | gain `mode: "shadow"` rows and a `versionId` on each decision and trade | as stage 1 |
| `state` | gains `strategy` (3.2) and `switches.learning` | as stage 1 |

Indexes: `strategies {seq:-1}`, `strategies {status:1}`, `learning_cycles {startedAt:-1}`, `corpus_swaps {poolId:1, blockTime:1}` and the unique key, `trades {mode:1, markouts:1}`, `decisions {mode:1, versionId:1, at:-1}`.

## 13. Testing

Everything runs on stage 1's fakes (fake chain, in-memory MongoDB, fake Anthropic client); nothing touches the network.

- **Parameters:** every range and the step bound are enforced; a version with an unknown, out-of-range or forbidden parameter (a risk limit, a `manipulated` row) is refused by validation, by the researcher's clamp, and by the agent.
- **Same code in replay and production:** a test drives the agent's tick and the replay's step over the same recorded market and asserts the same decisions.
- **Pricing:** `impact.js` against the fake chain's quoter on single-range pools, both quote sides, both directions, within 1 bp.
- **A replay with a known answer:** a synthetic market that mean-reverts around a fixed price, where a wider `edgeBps` must score better than a narrower one, and a trending market where `trending_down.allowBuys = false` must beat `true`.
- **Gates:** a candidate that wins on training but loses on validation fails; one that wins validation but breaks a stress tolerance fails; the own-token gate opens at 7 segments.
- **Claude:** malformed output, out-of-range or forbidden changes, timeout and budget all degrade as in 8.3; the input contains no address.
- **Commands and modes:** approval mode never activates without the operator; auto mode needs both keys and still holds a side switched back on; a rollback always works; probation rolls back on a loss-limit trip and on a losing comparison.
- **Shadow:** it never sends, never touches the paper or live rows, and runs every risk check on its own history.
- **Recovery:** a learner killed mid-cycle resumes at the right step; an old unfinished cycle is abandoned.
- **API:** every new route and event, with the examples in `docs/API.md` checked against the serializers.

## 14. Config reference (environment)

`LEARN_EVERY_HOURS` (24), `LEARN_WINDOW_DAYS` (30), `LEARN_STEP_SEC` (15), `LEARN_REPLAY_CAPITAL_QUOTE` (paper start), `LEARN_SEARCH_SIZE` (24), `LEARN_MAX_STEP_PCT` (25), `LEARN_MIN_GAIN` (0.10), `LEARN_MIN_WIN_PCT` (55), `LEARN_STRESS_TOLERANCE` (0.25), `LEARN_SHADOW_TOLERANCE` (0.25), `LEARN_ROLLBACK_MARGIN` (0.25), `LEARN_DD_WEIGHT` (1.0), `LEARN_INV_WEIGHT` (0.02), `LEARN_IMPACT_DECAY_MIN` (10), `LEARN_MAX_MODEL_ERROR_BPS` (25), `LEARN_SHADOW_HOURS` (24), `LEARN_PROBATION_HOURS` (48), `LEARN_OWN_WEIGHT` (3), `LEARN_OWN_MIN_DAYS` (7), `LEARN_CORPUS_SIZE` (8), `LEARN_CORPUS_MIN_SWAPS_DAY` (50), `LEARN_CORPUS_REFRESH_DAYS` (7), `LEARN_CORPUS_TOKENS` (blank), `LEARN_RPC_PER_SEC` (2), `LEARN_MODEL` (`claude-opus-5-5`), `LEARN_TIMEOUT_MS` (120000), `LEARN_DAILY_BUDGET_USD` (5), `LEARN_NOTEBOOK_CYCLES` (10), `LEARN_AUTO_ALLOWED` (false), `LEARN_RANGE_<PARAM>` (blank: the built-in range).

Every one is parsed strictly by `src/config.js`, listed in `.env.example`, and documented in the README.

## 15. Out of scope for stage 2

- Range bands (stage 3).
- Learning the risk limits, the integrity rules or the `HARD_*` ceilings.
- Trading any token but the own one. The corpus is read, never traded.
- Machine-learned models beyond the parameter search (the PDF's "supervised models … reinforcement learning in simulation"): the parameter set is small enough to search directly, and a model would need far more history than a launch has.
- The frontend's other gaps (`D:\projects\professionalsht-1`): a market cap and holder count, a USD price, a swap SSE event, and CORS `exposedHeaders` for `retry-after`. They are separate work; the frontend-sync reports list them.

## 16. Build notes (2026-12-01)

Where the build differs from the sections above. The sections stay as designed; these notes say what shipped.

- **Commands carry `by`, not `source`.** The learner's commands are recorded with `by: "learner"`, as stage 1's operator commands carry `by`. Section 1 says `source`.
- **`strategy_reject` also rejects a version in its shadow trial.** Section 4.1 listed it as `proposed` → `rejected`, queued by the operator. The learner queues it too, when a shadow trial fails (section 8.4), so the agent accepts a `shadow` version as well and clears `shadowId`.
- **`strategy_rollback` takes an optional `reason`** besides `toId`, which the probation rollbacks record (`loss_limit` for the agent's own). The learner always sends `toId`, so its rollback cannot land on top of the agent's own and roll back twice.
- **`strategy_probation_pass` takes an optional `note`,** and `probation_passed`'s detail is `{ previousId, note? }`. A probation no snapshot marked (they live 7 days) is passed as unjudged, with the note `unjudged: no marks in the window`; a shadow trial no snapshot marked is rejected instead.
- **The agent's automatic rollback is persisted until applied.** A loss-limit trip during probation sets `state.strategy.rollbackDue` (`{ reason, at }`); the agent applies it on its next pass and clears it, so a crash in between loses nothing. While it is due, the learner queues no probation command.
- **The stored v1.0 is the baseline for every range.** It is seeded once from the stage 1 environment (section 3.1), and the validation ranges, the learner's search and its clamping are built around the stored v1.0, not the current environment. On start the agent warns for each stage 1 value that differs from the stored v1.0 and says v1.0's value is in force.
- **A strategy command's plan is saved before it is applied.** A command interrupted by a crash is finished from its saved plan as decided, even if the environment changed in between.
- **A failed cycle is retried after one hour,** not after `LEARN_EVERY_HOURS`. Each retry is a new cycle, so Claude's research call can repeat up to 24 times a day, bounded by `LEARN_DAILY_BUDGET_USD`.
- **`LEARN_RPC_PER_SEC` defaults to 2, not 5.** An `eth_getLogs` weighs 10 on Montra's RPC, the learner shares the per-connection allowance (6,000 a minute) with the agent's reads and sends, and the first backfill is heavy. The README recommends a separate `READ_RPC_URL` for the learner. Sections 5.2 and 14 are changed to match.
- **The learner's lease is renewed by a heartbeat** between steps, between replays and between chain reads (at most every 20 s), since the first collect can take hours.
- **Shadow rows stay out of lists.** Decision and trade pages with no `mode` leave shadow rows out; `?mode=shadow` lists them.

Final-review fixes (2026-12-02):

- **A rollback leaves no proposal standing.** `strategy_rollback` also moves every `proposed` version to `rejected`, with the reason `superseded by rollback to <toId>`: each was measured against a version that is no longer active, and approving one later would silently undo the rollback (and could move a number twice the step bound away from the active version). The agent also refuses `strategy_shadow` and every `strategy_activate`, the operator's approval included, with `stale_parent` when the version's `parentId` is not the active version: it was never compared with what it would replace.
- **Nothing overtakes a due rollback.** While `state.strategy.rollbackDue` is set, the agent refuses `strategy_probation_pass` and `strategy_activate` (`rollback_due`), does not trade (its `canTrade` requires no due rollback, so the breaching version cannot trade again once its daily-loss pause ends at 00:00 UTC), and pauses the shadow's decisions. Every whole-object `state.strategy` write keeps the marker, except the rollback's, which is what clears it. A saved plan is replayed only on the `state.strategy` it was planned from, or on the one it leaves (its state write landed, its version writes did not); any other state means another write came first, such as the agent's own rollback at start, and the plan is refused (`stale_plan`) rather than written over it. A saved pass or activation is also refused while a rollback is due.
- **Every version starts a replay or a trial from the same position** (sections 4.2 and 7.3 are changed). As first built, each replayed version started at its own `targetTokenPct`, bought for free at mid, and so did the shadow. Scores then followed price direction: with identical fills, a lower target won every falling market (+2.18 over the baseline in the final review's probe, a day falling 8 %) and lost every rising one, so the search would have promoted targets on the trend of the days it was shown, not on trading. Now every version of a segment starts from the baseline's split, and the shadow from the balances of the row it is compared against; a different target is reached only by trading, at real cost. The owner delegated this default; the controller ruled it in the final review.
- **The trials are checked from a running cycle too.** `checkTrials` ran only at the start of a learner pass, so a cycle that ran for hours held up every trial and probation that came due meanwhile. The learner's heartbeat (between steps, replays and chain reads, and every 10 s while a Claude call is out) now also checks them, at most once a minute and one check at a time; a failed check is logged and never fails the cycle.
- **A timed-out Claude call counts against `LEARN_DAILY_BUDGET_USD`** (section 8.3). Aborting stops the learner's wait, not the API's work, and a failed cycle retries hourly, so a timeout booked at 0 could repeat a full-price call 24 times a day unseen. It is booked at an upper bound: one input token per UTF-8 byte of the system prompt, the message and the output schema, at the input price, plus the call's `max_tokens` at the output price. Other failures (an API error, a refused connection) still book 0.
- **A version the agent would refuse to run is refused when it is planned** (section 10). `strategy_shadow`, `strategy_activate` and a `strategy_rollback`'s target are validated against the agent's ranges (`baselineRanges`, around the stored v1.0) and refused with `invalid_params`; before, a version whose ranges differed between processes or were narrowed later was accepted, and the agent then refused to run it while `state.strategy` named it. The rollback target is checked too, because the same mismatch would otherwise follow a rollback (v1.0 always passes: the ranges are built around it). The learner's auto mode does not queue an activation the agent would refuse (`invalid_params` or `stale_parent`), so a refused one is not queued again every minute; it waits for the operator.
- **The server resolves an operator rollback's target** (section 11). `POST /api/operator/strategy/rollback` with no `toId` used to queue `{}`, and the agent picked the target when it applied it, which could differ from what the operator saw (a version retired in between). The server now resolves it as it takes the command, the probation's previous version or else the version retired last (the agent's own rule, `rollbackTargetOf`), from the state, and stores it as `toId`; it answers `409 no_rollback_target` when there is none. The learner already always sends `toId`, and the agent's own rollback, which has no command, still resolves its target as it applies it.
- **The version statuses are reconciled at start** (section 10). A strategy write is the state first, then each version, with no transaction, and the agent's own rollback (`applyRollback`) has no saved plan to finish: one cut short can leave two `active` documents, or none. In `init()` the agent makes the document of `state.strategy.activeId` the only `active` one: any other `active` becomes `retired` (with the reason `reconciled at start: <id> is the active version`), and the active id's becomes `active` if it is not. Each change is a warning in the log. The state decides, because it is what the agent trades by.
- **One drawdown formula** (section 7.4). The replay divided the fall from the running peak by the segment's starting capital, as section 7.4 says; the trial scoring (`seriesMeasures`) and the agent's own running trial measure (`trialAfter`) divided by the peak, so a shadow and a replay scored the same path differently. Both now divide by the starting capital. A trial's `breached` still uses the drawdown limit's own measure, the fall over the peak, as the agent's drawdown check does.
- **A known limit is stated** (section 7.2): the own token's recorded price path, which the replay uses as it is, includes the agent's own live swaps.
- **Markouts that can never be computed are given up on** (section 6). A trade with no swap at or before one of its horizons kept no `markouts` and was tried again every cycle, so each cycle's swap query reached back to the oldest such trade, without bound. Once a trade is older than `LEARN_WINDOW_DAYS` plus one day with its markouts still missing, they are stored as `null` and never tried again; the measurement reads only the window, so nothing it uses is lost, and the swap query reaches back at most the window plus two days.

Hardening (stage 2.1, 2026-12-02), closing the items the final review parked. These change the final-review notes above where they differ.

- **The agent's own rollback falls back to v1.0** (section 4.3). If a `LEARN_RANGE_*` was narrowed during a probation so that `probation.previousId` fails the agent's ranges, the rollback to it is refused `invalid_params`; the marker used to be cleared and the breaching version kept trading (only the kill or pause that tripped still held). `rollbackIfDue` now rolls back to `v1.0` instead, through `applyRollback`'s new `toId`, with an error log naming both versions and the refusal, unless `v1.0` is the active version. `v1.0` always passes, since the ranges are built around it. Only a refused fallback, or any other refusal, clears the marker with an error log, as before.
- **The learner judges by the agent's ranges** (sections 4.3, 9). At every start the agent writes the ranges it validates against (`baselineRanges`) to `state.learnRanges`, as plain JSON-safe data (an infinite bound is stored as `null`). The learner reads them with `agentRanges(db, config, state)`, falling back to its own `baselineRanges` when they are absent or malformed, wherever it predicts a refusal: auto mode's skip, and the probation-end rollback. Before, it used its own `LEARN_RANGE_*`, which equal the agent's only when both processes share one `.env`.
- **The learner's probation-end rollback names a version the agent accepts** (section 4.3). When the previous version fails the agent's ranges, the rollback goes to `v1.0` (unless it is active), and the reason says so. When no version qualifies, nothing is queued: the comparison is kept as `evidence.probation` with `noTarget: true` and a `note`, and a warning is logged once per probation. A rollback the agent would refuse is never queued, since it would be queued again on every check.
- **Reconciling at start keeps the breaching version out of reach** (section 10). An extra `active` document activated after the active id's own document is the version a cut-short rollback was taking out: it becomes `rolled_back`, with the reason `reconciled at start: a rollback to <activeId> was cut short`. Any other extra `active` (an activation cut short, whose saved plan finishes it) becomes `retired` with no reason. Before, the demoted version became `retired` with the newest `retiredAt`, so a later rollback with no `toId` (the version retired last) resolved to the very version that breached.
- **A version's `reason` follows the API contract.** `setVersionStatus` clears `reason` on a move to any status other than `rejected` or `rolled_back`, and refuses a reason given with one, so the reconcile reason no longer lingers after a replayed plan moves a version on.
- **No learning on corrupt limits** (sections 7.4, 8, 8.4). The agent no longer fills a corrupt stored runtime limit from the environment; it pauses trading (`limits_corrupt`) until the operator sets it (stage 1 spec, section 7). The learner merged `state.limits` over the environment's, so it would have scored replays and trials with the corrupt value (a string even spread into character keys). Now, while any stored limit is corrupt by the agent's rule (`corruptLimitKeys`: a finite number 0 or more, whole where the limit is whole, `null` only for `maxTradeQuote`; stored limits that are not an object, `null` included, are all corrupt), the learner does not measure:
  - a cycle stops before its next step (the first, `collect`, for a new cycle). That step is recorded as failed with an error starting `limits_corrupt:` that names the limits, the error is logged, and the cycle ends `failed` with the outcome `limits_corrupt`, so it is tried again an hour later;
  - `checkTrials` skips its comparisons (a shadow trial and a probation past their end), keeping no evidence and queuing nothing. They are judged over their own hours once the limits are valid. Auto mode's activation of a proposed version, which compares nothing, went on at first; it now waits too (see the final review of stage 2.1 below).

Final review of stage 2.1 (2026-12-02):

- **No markouts from a settle's estimated time** (section 6). An operator settle whose swap's block time cannot be read books the trade at the latest time it can have been mined (the latest block's time, or its own time plus `DEADLINE_SEC`), marked `blockTimeFrom: "settle"`, so the agent's integrity checks count it (stage 1 spec, section 10). Markouts from that moment would measure the wrong prices: `writeTradeMeasures` stores `markouts: null` for such a trade at once and never reads swaps for it. Its `costBps` (against the decision's mid) is still written.
- **The learner loads no agent command code** (section 1). It took `corruptLimitKeys` from the agent's command module, which loaded four agent modules with it. The runtime limits' pure rules (`limitBounds`, `limitKindError`, `clampLimits`, `corruptLimitKeys`) now live in `src/risk/limits.js`, which the agent, the API and the learner share. A test loads the learner and every learn module and pins what they load from `src/agent/`, `src/exec/` and `src/send/` to four pure modules: the agent's check context and the paper accounting and fills, which the replay runs as the agent does, and the guard that refuses every send. No wallet, sender, funding, command or tick code is loaded.
- **Auto mode waits for valid limits** (section 9). While a stored runtime limit is corrupt, `checkTrials` queues no `strategy_activate`, as it judges no trial or probation. The agent is paused (`limits_corrupt`), so a version activated then would run its probation with both rows paused, and pass unjudged later, which skipped the safety net.
- **A probation with no rollback target is compared once** (section 4.3). Its comparison, kept as `evidence.probation` with `noTarget: true`, was run again and the evidence rewritten on every check (once a minute); once the snapshots expired (7 days) a fresh comparison would have passed the probation unjudged. Now a kept no-target comparison over the same window (`from` the shadow's start, `to` the probation's `until`) stands: later checks only look for a target again, since the agent's ranges may have changed, and once the agent accepts one, the rollback the comparison called for is queued with its evidence.

Cleanup Task 9 (2026-12-03):

- **A step's result is fenced by a heartbeat** (section 8). `runSteps` beats the heartbeat after a step and before it writes the result (or the failure), so a learner that lost its lease while the step ran throws `LeaseLostError` and the new owner's cycle is not overwritten. The window left is the renewal and that write, two database round trips (the collect's chain reads are fenced on both sides: final review M4); only a transaction across `locks` and `learning_cycles` would close it. A resumed cycle whose recorded failed step began `limits_corrupt:` ends with outcome `limits_corrupt`.
- **The search and the research use the overlap of both ranges** (section 8.2). `learnerRanges(db, config, state)` is, per number param, the overlap of this process's `LEARN_RANGE_*` ranges and the agent's (`state.learnRanges`), so a winner is never one the agent refuses at `strategy_shadow`. Stored limits are read through `runtimeLimitsOf`: only a plain object counts.
- **A zeroed param can be searched.** From 0, the search's window is `applyChanges`' own: up to the range's width times `LEARN_MAX_STEP_PCT`. Candidate values keep four decimals from 1 up and four significant digits below, so a tiny param is not rounded to 0.
- **Claude's candidates get no training run** (section 8.2). Only the search's candidates are ranked on training; Claude's go straight to validation and stress, with `training: null` (nothing used their training score). `TOP_TRAINING` lives in `gates.js`.

Cleanup Task 11 (2026-12-03):

- **`insertCandidate` needs a stored v1.0, and a narrowed range that excludes v1.0 is warned about** (cleanup 11.2, 11.6). `insertCandidate` throws `no stored v1.0 (ensureBaseline first)` before it takes a number, so a candidate is never labelled `v1.0`; it also refuses an unknown evidence field, and `setVersionStatus` an `at` that is not a valid Date. The one widening rule is `widenings(config, baseline)`. At start the agent warns once per param whose `LEARN_RANGE_*` (or built-in range) excludes the stored v1.0 value (`strategy baseline v1.0: <name> <v> is outside LEARN_RANGE_<KEY> <lo>,<hi>; the range is widened to include it`). `learnRangesOf` stores only `-Infinity` (low) and `+Infinity` (high) as unbounded; any other non-finite bound throws.

Cleanup Task 12 (2026-12-03):

- **A rollback names the versions it rejected, and clears a stale reason** (section 4.3, 10). The `rolled_back` learning event's `detail` gains `rejected`: the candidate in its shadow trial, if one is rejected, then every proposed version, oldest first (`[]` when none), so an operator watching the stream sees which candidate a rollback ended. The version rolled back always gets `reason` (`null` when the command gave none), so a reason left by an earlier rollback does not linger.
- **One rule for a rollback target the agent accepts** (section 4.3). `rollbackRefusal(target, activeId, ranges, id = null)` in `versions.js` (`id` only names a missing target in the message) is `null` or `{ code, message }` with `unknown_version`, `already_active`, `never_active` or `invalid_params`; `planRollback` refuses with it and the probation-end check (`rollbackTarget` in `trials.js`) accepts only a target it clears.
- **A strategy command's context stays small** (section 9). `strategyContext` loads the versions a command names, the active, shadow and previous ones, v1.0 and every proposed version, and the version retired last (`latestRetired`: the latest `retiredAt`, then `seq`) only for a `strategy_rollback` with no `toId`; it no longer loads every retired version, whole.

Cleanup Task 13 (2026-12-03):

- **A fill is credited to the latest read, evaluated or not** (section 6, Claude's track record). A fill after a read that got no verdict (no tick after it, or under 30 minutes of them) books no P&L to any state; before, it was credited to the read before it.
- **Shadow trials keep no daily rows** (sections 4.2 and 12). A shadow row rolled across 00:00 UTC no longer writes `pnl_daily`: the `{ mode, day }` index would make two trials on one UTC day share a row, and a trial replaced mid-day never closed its partial day. A trial's evidence is its portfolio row's `trial` and `GET /api/performance?mode=shadow`.
- **The measurement writes each field only where absent** (section 6). `markouts` and `costBps` are set with `$exists: false` filters, and a malformed `quoteRaw` adds no volume instead of aborting `measureMode`. `decisions` gains a `{ mode, at }` index for the public performance count.
- **The replay's fee model** (section 7.1, 7.2). A swap whose input is under 1,000,000 raw units gives no fee rate (one pip is not resolvable), so a step keeps the last resolvable fee; a swap past the LP line with no paired fee moves the carried hook rate by the LP fee's change, so the step's total stays the tier's; zero liquidity is a refusal (`REFUSED_BPS` in a depth probe, a skipped fill in the model error), not an error.
- **The replay's loss trips are the agent's** (section 7.4). `replayVersion` counts a daily-loss pause or a kill through `lossTrips` from `checkContext.js`, as the agent does.

Cleanup Task 14 (2026-12-03):

- **Corpus collection.** `fillOwnLiquidity` selects `{ fillTried: { $ne: true }, $or: [no liquidity, no lpFeePips] }` and marks the wanted rows a completely read span did not hold `fillTried: true`; `fillSwapLiquidity` names the pool on a corpus row and takes the same `$or`, so a row that has both is left alone. `lpFeePips` is a whole number from 0 to 999,999 (v4 refuses 1,000,000). `describeLaunches` takes `{ skipErrors }`: the automatic choice retries a batch whose reads revert one launch at a time and skips (and logs) a launch whose own reads revert; any other error (a timeout, a rate limit) still throws and fails the collect step, and a listed corpus throws on a revert too. `backfillOwn` returns `stuck: { fromBlock }` when it cannot go on, and the collect step's result carries it as `ownStuck`. The `corpus_swaps` `{ txHash, logIndex }` index is no longer created (every read names its pool); an existing database keeps it.

Cleanup Task 17 (2026-12-03):

- **A log range the node is too busy for is halved** (section 5.2). Montra's busy answer (`-32005` with no `data.montra`) to an `eth_getLogs` is not retried by the client; `scanLogs` splits the range in two and reads every range after it, fresh or still waiting on its stack (the other half included), at most half that size (the window never grows within a call), so only the halving itself meets busy answers: a scan finishes on a node busy above a sixteenth of its first query (`maxBlocks`, or the whole span when that is shorter). A single block too busy to read, a fifth busy answer in one call (`maxBusy` 4), and a `-32005` naming `data.montra` (a rate limit), still throw (never `complete: false`, which `ingestSwaps` does not read), and `complete` stays true only when every block was read, so a corpus fill marks no unread row `fillTried`. A `-32005` whose message names a log limit (`LOG_LIMIT` in `src/rpc/client.js`) is not retried for any read; one in a provider's rate-limit words is not a busy answer (`isBusyAnswer`), and is backed off and retried. A revert (code 3, or "execution reverted") is never a rate limit, whatever its reason says.

Final-review fix wave (2026-12-03):

- **The replay reads thin history as the agent does** (section 7.1; stage 1 spec section 4, rule 1). Each step's metrics carry `points` and `gapSec` for the 15 min and 1 h windows, and the 15 min window's `returns` (under 2 one-minute returns, its volatility is unknown: final re-review N3) (the last price before the hour is kept, so a run of unreadable steps counts as a gap), and the 1× depth probe is too old after three probe intervals of steps (at least 5 min). A segment's 6 h warm-up covers the first prices, so scored steps change only after a long unreadable stretch.
- **The collect's reads are fenced on both sides** (section 8). The heartbeat beats before and after each chain read, so a lease lost during one long read (429 retries) stops the collect before it writes what that read returned (a launch, a cursor, a `fillTried` mark).
- **What the learner writes outside its own collections** (sections 1, 6 and 12; the README lists it). Besides `markouts` and `costBps` on `trades` (each set once), it writes `swaps` (the own token's backfill, each row's liquidity fill and `fillTried`), new `strategies` documents and their `evidence` (never a status), `commands` with `by: "learner"`, its `learning` events, `counters` and its own lock.
- **The learner drops the wallet variables at start** (section 1). `learnerConfig` deletes `TRADING_KEYSTORE`, `TRADING_PRIVATE_KEY`, `FEE_KEYSTORE`, `FEE_PRIVATE_KEY` and `KEYSTORE_PASSPHRASE` from its environment before `loadConfig`, so a shared `.env` leaves no key material in the learner's process.
- **A refused activation is not queued again while the same agent runs** (section 9). `checkTrials` skips a proposed version whose last learner `strategy_activate` the agent rejected after its last start (`state.startedAt`): with `LEARN_AUTO_ALLOWED` on in the learner and off in the agent, it queued one every minute, refused each time (`not_allowed_by_env`). After the agent restarts (its environment may have changed) the version is tried once more.
- **A probation with no shadow row is warned about** (section 4.3). When the previous version could not load as the shadow, `compareRows` has nothing to compare and nothing is queued; the learner now logs a warning once per probation (per learner process) when its `until` passes, and the operator passes or rolls back.
- **A shadow fill is booked onto the shadow row exactly once** (section 4.2; final review C1's twin). It was inserted, applied in memory and saved with the row at the end of the shadow's step, so a throw in between (its decision's update, say) lost it from the row for good. Now it is written `booked: false` with its trial (`versionId`, `trialStartedAt`), its decision names it, it is booked onto the shadow row with its id in the row's `bookedTradeIds`, the row is saved at once, and the trade is marked booked. The next shadow step books what a throw or a crash left, only for its own trial (an earlier trial's trade is left as it is). It reads and writes only the shadow row: the paper and live rows and their checks never see it.
