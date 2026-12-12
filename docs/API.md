# ELYMM API

ELYMM is a market-making agent for one token on Montra (Elysium, chain 99901). This API is how a frontend shows what it does. You can read everything without a key. A few operator controls need one.

The API never trades and never signs anything. Three processes share one MongoDB:
- `agent.js` trades and writes the data;
- `server.js` serves this API;
- `learner.js` measures results, tries changes to the strategy on recorded markets and proposes a better version. It holds no key and never sends. This API shows what it does (`/api/strategy`, `/api/learning`, `/api/performance`) and takes the operator's decision on a proposal.

An operator command is stored, and the agent applies it on its next tick, about 5 seconds later. A command posted a moment after another waits up to 2 seconds for it when the earlier one is not visible yet, so commands are applied in the order they were made. The 2 seconds are measured from the command's `at`, stamped by the server's clock, against the agent's clock: the hold is 2 seconds plus however far the two clocks differ (keep both machines on NTP). A request for a learning cycle is the learner's: it starts within about a minute, or once a cycle the learner is already running ends.

- **Base URL.** Wherever `server.js` runs (default port `3200`), usually behind nginx. Every path below starts with `/api`.
- **Format.** JSON in and out (`content-type: application/json`), UTF-8.
- **Live updates.** `GET /api/stream` is a Server-Sent Events stream. Load a page with the REST routes, then keep it fresh from the stream.

## Conventions

**Amounts.** Every token amount comes twice:
- **A decimal string** in whole units, such as `"quote": "41.306111111111111111"`. Show this one.
- **The same amount in base units** as an integer string, under the same name plus `Raw`, such as `"quoteRaw": "41306111111111111111"`. Use this one for exact arithmetic (`BigInt(x.quoteRaw)`).

The pool's decimals are in `GET /api/status` → `pool`.

**Prices and P&L** are plain JSON numbers in the quote asset:
- `mid` and `ref` are quote per token;
- `realizedQuote`, `capitalQuote` and similar are quote units.

The quote asset is named by `quoteSymbol`; it is `HYPE` when the pool trades against native HYPE. There are no USD figures.

**Gas** is in HYPE: `gasWei` (an integer string) plus `gasHype` (a decimal string).

**Times** are ISO 8601 in UTC (`"2026-12-01T11:59:58.000Z"`), with one exception: `blockTime` is the chain's own unix time in seconds. Likewise, in a learning cycle's step results (`GET /api/learning` → `steps`), fields named `…Sec` (`nowSec`, `fromSec`, `antiSnipeUntilSec`, and the values of `antiSnipe`) are chain times in unix seconds.

**Fees** are in pips, where 1,000,000 pips is 100%. Where a percent is handy, it is given too (`totalPct`).

**Traders** are never shown by address. Each appears as a short hash, `t_` plus 10 hex characters, which stays the same for the same wallet. The one exception is ELYMM's own trading wallet, which is public in `GET /api/status` → `tradingWallet`. Its swaps carry `ours: true`.

**Paper and live.** The agent trades on paper unless two switches are both on: one in its deployment environment and one at runtime. A paper fill is priced on the real pool but never sent.
- `GET /api/status` → `mode` says which mode is active now.
- Trades, P&L and daily rows are kept per mode: pass `?mode=paper` or `?mode=live`.
- A shadow trial (see [`GET /api/strategy`](#get-apistrategy)) trades on paper beside them, with its own rows. Decisions, trades and `GET /api/performance` take `?mode=shadow` for them; a decision or trade list without `mode` leaves them out. The P&L routes (`GET /api/pnl`, `GET /api/pnl/daily`) take only `paper` or `live` and answer `400 bad_request` to `shadow`: the shadow's results are in `GET /api/performance?mode=shadow` and in `GET /api/strategy`'s shadow trial.
- Paper fills do not move the real pool, so paper results leave out our own price impact. `paper_bias` in the status says so.

**Free text is cleaned.** The error and detail fields hold text that came from an exception, and the market state's reasons hold Claude's free text, so the API cleans it before it leaves: `decision.error`, a check's `detail`, `funding.error`, `intel.error`, `trade.error`, an operator command's `body` and `result`, and every `reasons` list (the market's and a decision's `effective.reasons`, and an intel read's `reasons` and `risk_flags`). In those fields:
- a URL becomes `[url]`;
- a run of more than 64 hex characters (such as signed transaction bytes) becomes `[hex]`;
- a host named by a connection error becomes `[host]`: after `ENOTFOUND` or `EAI_AGAIN`, after `ECONNREFUSED`, `ECONNRESET`, `ETIMEDOUT`, `EHOSTUNREACH` or `ENETUNREACH` when it looks like `host:port` or a dotted name, in `hostname=…` and `host: …`, and in undici's `(attempted address: …)` and `(attempted addresses: …)`;
- an address becomes a short hash (`t_` plus 10 hex characters);
- the text is cut at 300 characters, with `...` added.

A transaction hash (64 hex characters) is left as it is.

The learning routes clean their text the same way: a version's `explanation`, `reason` and `evidence`; a due rollback's `reason`; a cycle's `outcome`, `explanation`, `measurement`, `research` and each step's `result` and `error`; a candidate's `changes`, `dropped`, `hypothesis`, `expected` and `reasons`; and a `learning` event's `detail`. Claude's own prose (an `explanation`, `research.diagnosis`, `research.hypotheses`, `research.note`, and a candidate's `hypothesis` and `expected`) is cut at 1000 characters instead of 300, since an explanation may run to 120 words.

**Nullable fields.** A field that is not known yet is `null`, never missing.

## Errors

Every error has the same shape:

```json
{"error": {"code": "bad_request", "message": "reason: a non-empty string is required"}}
```

Some errors add fields. `above_ceiling` adds `limit` and `ceiling`, and `below_floor` adds `limit` and `floor`.

| HTTP | `code` | When |
| --- | --- | --- |
| 400 | `bad_request` | A query parameter or body is malformed, `window` is not one of its listed values, a `before` cursor is not in the exact form this route gives, or a limit name is unknown. `message` says which. |
| 400 | `bad_json` | The body is not valid JSON. |
| 400 | `invalid_amount` | A settle's `amountOutRaw` is not a whole number over 0 written as a decimal string (`POST /api/operator/trades/:id/settle`). |
| 401 | `unauthorized` | An operator route with a missing or wrong `x-api-key`. |
| 404 | `not_found` | No such route, or no such strategy version (`GET /api/strategy/versions/:id`, or an operator strategy route naming a version that does not exist). |
| 404 | `unknown_trade` | A settle names no trade. |
| 409 | `not_allowed_by_env` | An operator command the deployment forbids, such as live swaps when `LIVE_SWAPS_ALLOWED` is not true. |
| 409 | `no_rollback_target` | A rollback with no `toId` when no other version was active before. |
| 409 | `not_stuck` | A settle names a trade that is not live, or is pending but not stuck. |
| 409 | `already_settled` | A settle names a trade that is no longer pending. |
| 409 | `swap_not_mined` | A settle names a trade whose swap is not mined in the send ledger (reverted, dropped, refused, still on its way, or never sent). |
| 413 | `too_large` | A body over 16 kB. |
| 415 | `bad_request` | The body uses a charset or a content encoding the server cannot read. Any other 4xx the body parser raises (a body shorter or longer than its `content-length`, say) answers with the parser's own status, 400 for that one, and the same code and message, `the request body could not be read`. |
| 422 | `above_ceiling` | A limit above its hard ceiling (`PUT /api/operator/limits`). |
| 422 | `below_floor` | A gap limit below its floor (`PUT /api/operator/limits`). |
| 422 | `invalid_amount` | A settle's `amountOutRaw` is under the trade's `minOutRaw`, or 10 times its `minOutRaw` or more; or the trade has no `minOutRaw` over 0 to check it against. |
| 429 | `rate_limited` | Too many public requests from one address in a minute. Wait for the `retry-after` header (seconds). |
| 429 | `too_many_streams` | `GET /api/stream` only: this address already has `SSE_MAX_PER_IP` streams open (default 5), or the server has `SSE_MAX_STREAMS` (default 200). Close a stream, or wait for the `retry-after` header (seconds). |
| 500 | `internal` | Something went wrong on the server. The message never says what. |
| 503 | `no_data` | Nothing to show yet, for example before the agent's first tick, or `GET /api/strategy` before the agent has started with strategy versions. |
| 503 | `operator_disabled` | Operator routes are off: the server has no `OPERATOR_API_KEY`. |

## Pagination

List routes take two query parameters:
- `?limit=` is 1 to 200, default 50.
- `?before=` is a cursor.

They answer `{ "items": [...], "next": <cursor or null> }`, newest first. To get the next (older) page, pass `next` back as `before`. `next` is `null` on the last page. A full page always carries a `next`, so when the items run out exactly at a page's end, the request that follows answers an empty `items`.

A `before` that is not a cursor of the route's kind (the exact patterns below) answers `400 bad_request`; a whole-number cursor starts at 1, so `before=0` is refused. `limit` outside 1 to 200 does too, and so does a `limit` that is not written as 1 to 3 plain digits (`1e2`, `0x10` and ` 5` are refused).

The cursor depends on the route:

| Route | Cursor (`before`, `next`) |
| --- | --- |
| `/api/swaps` | `"<blockNumber>:<logIndex>"`, two whole numbers joined by a colon: the swap's `cursor` field |
| `/api/strategy/versions`, `/api/learning` | the item's `seq`, a whole number from 1 |
| `/api/anomalies` | the anomaly's `id`, exactly 24 hex characters |
| `/api/intel`, `/api/decisions`, `/api/trades`, `/api/funding`, `/api/module-a/evaluations`, `/api/operator/commands` | the item's `id`, a whole number from 1 |
| `/api/pnl/daily` | the row's `day`, a real date `"YYYY-MM-DD"` |

## Limits on callers

- **Rate limit.** Each client address may make `PUBLIC_RATE_PER_MIN` public requests a minute (default 120). Past that, it gets `429` with `retry-after`. Opening the stream counts as one request. Operator routes are not rate-limited.
- **Stream caps.** One client address may hold `SSE_MAX_PER_IP` open streams (default 5), and the server `SSE_MAX_STREAMS` in all (default 200). One more is answered `429 too_many_streams` with `retry-after`, before anything is streamed. A closed stream frees its place at once. Open one stream per page, not one per component.
- **Market history** answers are kept for 5 seconds per `window`: a repeat within that time gets the same answer.
- **Performance** answers (`GET /api/performance`) are kept for 60 seconds per `mode`, the same way.
- **CORS.** Only the origins in the deployment's `CORS_ORIGINS` get `access-control-allow-origin`. Allowed request headers are `content-type`, `x-api-key` and `last-event-id`.

---

## Public routes

No key is needed.

### `GET /api/health`

Whether the server and the agent are up.
- `agentAlive` is true when the agent finished a tick in the last 30 seconds.
- `lastTickAt` is the time of that tick, or `null` if the agent never ran.

```json
{"ok": true, "agentAlive": true, "lastTickAt": "2026-12-01T11:59:58.000Z"}
```

### `GET /api/status`

Managed trading adds a `managed` object to the status and to each managed decision. It reports the profile, evaluated block, rolling high and drawdown, recovery checks, available fee quote, average entry, candidate or wait reason, Claude review ID, and passive liquidity status. Watch-only decisions use `proposal.reason = "managed_observe"` and put the evaluated outcome in `managed.candidate` and `managed.candidateReason`.

Timed quiet swaps are identified by `proposal.reason` values `managed_quiet_buy` and `managed_quiet_sell`. They use the usual decision and settlement records.

What the agent is doing and why.

```json
{
  "version": "0.1.0",
  "mode": "paper",
  "switches": {
    "swaps": {"env": false, "runtime": false, "live": false},
    "funding": {"env": false, "runtime": false, "live": false, "mode": "off"},
    "learning": {"env": false, "runtime": false, "live": false}
  },
  "strategy": {"active": "v1.2", "shadow": "v1.1", "probation": {"previousId": "v1.1", "until": "2026-12-03T06:00:00.000Z"}},
  "paused": false,
  "pauses": [],
  "killed": false,
  "kill": null,
  "support": {"on": true, "since": "2026-12-01T09:00:00.000Z", "budgetPct": 10, "startQuote": 1000, "floorQuote": 875, "budgetLeftQuote": 75, "feesInQuote": 40, "offAt": null, "offReason": null},
  "depthSizing": {"on": true, "targetBps": 70, "probeQuote": 7, "buyCapQuote": 7, "sellCapQuote": 6.5},
  "moduleB": {"on": true, "mode": "warmup", "group": null, "causes": [], "since": "2026-12-01T11:36:00.000Z", "tradeFrom": "2026-12-01T11:36:00.000Z", "baseline": {"ready": false, "samples": 0, "median": null, "mad": null, "base": 1}, "inputs": {"at": "2026-12-01T11:59:00.000Z", "v30": 3.2, "ns30": 0.4, "i30": -0.125, "n30": 7, "sellers30": 2, "runs30": 1, "hi30": 0.00101, "p": 0.000985}},
  "moduleA": {"on": true, "id": 1442, "minute": "2026-12-01T12:00:00.000Z", "outcome": "scored", "reason": null, "verdict": "wait", "health": 91, "timeframe": 80, "mark": 80, "young": false, "episode": {"id": 3, "state": "wait", "triggerAt": "2026-12-01T12:00:00.000Z", "high": 0.0012, "highAt": "2026-12-01T07:00:00.000Z", "low": 0.00072, "d": 0.4, "dmax": 0.4, "severe": false, "severeAt": null, "eligibleAt": null, "endedAt": null, "endReason": null}},
  "token": "0x7e57000000000000000000000000000000007e57",
  "pool": {
    "poolId": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091",
    "hook": "0x1000000000000000000000000000000000000f08",
    "quote": "0x0000000000000000000000000000000000000000",
    "quoteIsNative": true,
    "quoteSymbol": "HYPE",
    "tokenSymbol": "TKN",
    "quoteDecimals": 18,
    "tokenDecimals": 18
  },
  "quoteSymbol": "HYPE",
  "tradingWallet": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "effectiveState": "calm",
  "intel": {"enabled": true, "model": "claude-opus-5-5"},
  "paper_bias": "Paper fills are priced on the real pool a few seconds after each decision, but they do not move it: paper results leave out our own price impact on later trades.",
  "agent": {"alive": true, "lastTickAt": "2026-12-01T11:59:58.000Z", "startedAt": "2026-12-01T11:00:00.000Z"}
}
```

- `version`: the agent's version. It is `null` until the agent has run once.
- `mode`: `"paper"` or `"live"`. Live needs both halves of the swaps switch and a trading key.
- `switches.swaps`:
  - `env`: whether the deployment allows live swaps;
  - `runtime`: the operator's switch;
  - `live`: both are on.
- `switches.funding`: the same three fields for automatic funding, plus `mode`, which is `"off"`, `"splitter"` or `"recipient"`.
  - `env` is true only when the deployment allows live funding **and** sets a funding mode: it is `false` whenever `mode` is `"off"`, even with `LIVE_FUNDING_ALLOWED=true`.
  - `live` also needs a trading key.
- `switches.learning`: auto mode's two keys. `env` is whether the deployment allows it (`LEARN_AUTO_ALLOWED`), `runtime` is the operator's switch, `live` is both. It only decides whether a proposed strategy version may be activated without the operator; it never turns live trading on and never changes `mode`.
- `strategy`: the labels of the active version, of the version running as a shadow (`null` when none), and the probation (`previousId`, `until`; `null` when none). See [`GET /api/strategy`](#get-apistrategy).
- `paused` and `pauses`: what stops trading now. `by` is one of:
  - `"operator"`, until it is resumed;
  - `"daily_loss"`, until 00:00 UTC;
  - `"barred"`, for an hour, when the send RPC holds the account's sends (Montra's no longer does);
  - `"claude"`, Claude's suggested pause, until `until`;
  - `"limits_corrupt"`, set by the agent at start when a stored runtime limit is not a valid number (`reason` names it, and [`GET /api/limits`](#get-apilimits) shows it as `corrupt`). It is never replaced by the deployment's value, which may be less careful than yours. A `resume` does not clear this pause: only a [`PUT /api/operator/limits`](#put-apioperatorlimits) that leaves every limit valid does. Meanwhile the learner does not measure either.

  `until` is `null` when only a command can clear the pause.
- `killed` and `kill`: a stop that only an operator's `resume` with `{"confirm":"resume-after-kill"}` clears. `kill.by` is `"operator"`, or `"agent"` when the agent set it: the drawdown limit, or the pool's fee recipient becoming the trading wallet (`kill.reason` says which).
- `support`: support mode (see [`POST /api/operator/support`](#post-apioperatorsupport)). It is always there. Before it was ever on, `on` is `false` and every other field is `null`. The public view has no `by` and no funding keys.
  - `on`: whether it is on now.
  - `since`: when its start was fixed, in chain time. It is `null` until the agent's first settled valuation after it was turned on.
  - `budgetPct` and `startQuote`: the budget, and the capital it counts from (the paper row's capital on paper, the live row's live). `startQuote` is `null` until the start is fixed.
  - `floorQuote`: `startQuote × (1 − budgetPct / 100) − max(0, swept − feesInQuote)`, where `swept` is what the funding cycle sent from the trading wallet to the owner while it was on. A sweep counts against the fees first, so a fee that passes straight through to the owner changes nothing, and only a sweep beyond the fees lowers the floor. Only a live start has sweeps. When the capital falls to the floor, support mode turns itself off.
  - `budgetLeftQuote`: the capital at the agent's last valuation less `floorQuote`, never below 0.
  - `feesInQuote`: the creator fees the funding cycle moved into the trading wallet while it was on. Fee claims are booked on the live row only, so on paper they show here but do not raise the paper capital or the budget.
  - `offAt` and `offReason`: when and why it turned off. Both are `null` while it is on. `offReason` is one of:
    - `"operator"`: an operator turned it off;
    - `"budget_spent"`: the capital fell to the floor;
    - `"kill"`: the agent was killed (by an operator or by the agent itself);
    - `"mode_changed"`: the agent switched between paper and live, and the start was the other row's capital;
    - `"not_allowed"`: the deployment no longer sets `SUPPORT_MODE_ALLOWED=true`.
- `depthSizing`: trade sizes that fit the pool (`SIZE_TO_DEPTH`; README, "A small pool (depth sizing)"). It is always there. With the setting off, `on` is `false` and every other field is `null`. With it on, the values are the agent's at its last tick, and each is `null` until the agent has one:
  - `on`: whether the deployment sets `SIZE_TO_DEPTH=true` (this server's `.env`, which must be the agent's).
  - `targetBps`: the target impact: `DEPTH_TARGET_PCT` percent of the smaller of the effective `maxImpactBps` limit and the active version's `thinImpactBps`.
  - `probeQuote`: the 1x amount, in quote units, of the depth probe the caps come from. Once the probes are fitted it is about the smaller cap, never under `MIN_TRADE_QUOTE`.
  - `buyCapQuote` and `sellCapQuote`: the largest buy and sell, in quote units, that the probe says the pool takes at `targetBps`. A trade is never larger; the capital's own limits (`maxTradePct`, `maxTradeQuote`) can make it smaller. `null` when the probe is missing, older than three probe intervals (at least 5 minutes), or could not read that side: a trade on that side then waits `no_depth`.
- `moduleB`: Module B's modes (`B_MODES`, candle strategy only; README, "Module B modes"). It is always there. With the setting off, `on` is `false` and every other field is `null`. With it on, the values are the agent's at its last change, and each is `null` until the agent has one:
  - `mode`: one of `"emergency"`, `"risk"`, `"sell_off"`, `"warmup"`, `"high"`, `"low"`, `"normal"`. The README says what each one trades.
  - `since`: when this mode began.
  - `group`: in `"risk"` only, `"stop"` (no trade) or `"reduce_only"` (sells only); else `null`.
  - `causes`: the RISK causes at the agent's last change, in this order: `"restart"`, `"stale_data"`, `"swaps_behind"`, `"window_incomplete"`, `"anti_snipe"`, `"paused"`, `"daily_loss"`, `"claude_pause"`, `"state_manipulated"`, `"state_unknown"`. While RISK holds for `B_MODE_HOLD_MIN` after the last cause cleared, it is `[]`.
  - `tradeFrom`: after EMERGENCY, RISK or SELL-OFF ends, a trade needs candles that began at or after this time. `null` until one of them has ended.
  - `baseline`: the organic volume of a usual 30 minutes: whether it is `ready`, its valid `samples`, their `median` and `mad`, and the `base` the modes compare with (`BASELINE_FLOOR_QUOTE` until it is ready).
  - `inputs`: the last minute read, in quote units, from organic swaps only: `at` (the minute's end), `v30` (volume over the last 30 minutes), `ns30` (net selling), `i30` (imbalance, `null` under `METRIC_MIN_SWAPS` transactions), `n30` (transactions of at least `OUTSIDE_SWAP_MIN_QUOTE`), `sellers30` (net sellers), `runs30` (red runs), `hi30` (the highest 1-minute close) and `p` (the last close).
- `moduleA`: Module A's scores (`A_SCORES`; README, "Module A scores"). They are watch-only: Module A buys nothing and changes no decision. The field is always there. With the setting off, `on` is `false` and every other field is `null`. With it on, it shows the last minute the agent scored, and each field is `null` until the agent has one:
  - `id`: that minute's item in [`GET /api/module-a/evaluations`](#get-apimodule-aevaluationslimitbefore), which has every input.
  - `minute`: the end of the closed chain minute it scored (design V2.0's `t`): the minute before the pool read's block, while that block is at most 30 s behind the clock. Once the newest such block is over 30 s old (no read since, or a node stuck on an old head or over 30 s behind), it is the minute before the clock's, and it is not scored (`"no_score"`, `"stale_read"`). The 30 s count from that block's own time, not from when it was read, and an older block read since (another node behind the same RPC URL) does not move them back: a head that stops at 12:00:55 has the minute ending at 12:01 recorded by the first tick after 12:01:25, as when the node stops answering then. With no such read since the agent started, the 30 s count from the first tick that reaches Module A. Each minute is recorded once and in order, so one recorded this way is not scored later when a fresher read comes.
  - `outcome`:
    - `"scored"`;
    - `"no_score"`: a data gate failed. `reason` is `"stale_read"` (no pool read for over 30 s, or the read or its block is more than 30 s old), `"swaps_behind"` (the stored swaps are not whole) or `"backfill_running"` (the agent's own backfill of the token's older swaps is still running, so where the history starts, and so the token's age, is not known yet). That backfill is the learner's, and moves only in its cycles: one every `LEARN_EVERY_HOURS` (24), one an hour after the start of a cycle that failed (at the learner's next pass if that cycle ran longer), or one on [`POST /api/operator/learning/run`](#post-apioperatorlearningrun), each making at most about 20,000 RPC calls for it, and a cycle stuck on a transaction the node does not return is followed by one that starts again from the same block. So no minute is scored, for days on a long history, and for good while no learner runs (with `STRATEGY_MODE=candle` it is idle) or a transaction stays missing. Each is `"backfill_running"`, unless the early gate fails (`"stale_read"` or `"swaps_behind"`) or reading the backfill's progress fails or takes over 20 s (`"unknown"`, with `"error"` or `"timeout"`), and the reason is the same whether the backfill moves or not. The clocks still run and nothing is bought. For a new token it is short. Its progress: [`GET /api/learning`](#get-apilearninglimitbefore) → each cycle's `steps.collect.result.ownSwaps` and `ownStuck` (`{ fromBlock }` where it stopped), and the job document (README, "Module A scores", "Waiting on the learner's backfill");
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
- `tradingWallet`: ELYMM's own trading wallet. It is `null` when no trading key is loaded (paper only).
- `effectiveState`: the market state the agent is acting on. See [Market states](#market-states).
- `intel`: whether Claude reads the market (`enabled`), and with which `model`. When it is off, rules alone decide the state.
- `agent`: `alive`, `lastTickAt` and `startedAt` of the agent process.

### `GET /api/market`

The latest tick's view of the pool. It answers `503 no_data` before the first tick.

```json
{
  "at": "2026-12-01T11:59:58.000Z",
  "blockNumber": 11599998,
  "blockTime": 1796126398,
  "mid": 0.000985,
  "ref": 0.0009999,
  "d": -0.014901490149014885,
  "fee": {"totalPips": 2000, "buyPips": 2000, "totalPct": 0.2, "buyPct": 0.2},
  "antiSnipe": {"active": false, "until": null},
  "tick": -69078,
  "activeLiquidity": "1000000000000000000000000",
  "depth": [
    {"mult": 0.25, "buyImpactBps": 0.1, "sellImpactBps": 0.1},
    {"mult": 1, "buyImpactBps": 0.5, "sellImpactBps": 0.5},
    {"mult": 4, "buyImpactBps": 2, "sellImpactBps": 2}
  ],
  "depthAt": "2026-12-01T11:59:30.000Z",
  "metrics": {
    "w5m": {
      "priceChangePct": -1.5,
      "volatility": 0.004,
      "trades": 2,
      "buyVolQuote": 149.7,
      "sellVolQuote": 150.3,
      "imbalance": -0.002,
      "uniqueTraders": 2,
      "topTraderShare": 0.501,
      "ourShare": 0,
      "poolVolQuote": 300,
      "ourVolQuote": 0
    },
    "w15m": {
      "priceChangePct": -1.5,
      "volatility": 0.004,
      "trades": 2,
      "buyVolQuote": 149.7,
      "sellVolQuote": 150.3,
      "imbalance": -0.002,
      "uniqueTraders": 2,
      "topTraderShare": 0.501,
      "ourShare": 0,
      "poolVolQuote": 300,
      "ourVolQuote": 0
    },
    "w1h": {
      "priceChangePct": -1.5,
      "volatility": 0.004,
      "trades": 2,
      "buyVolQuote": 149.7,
      "sellVolQuote": 150.3,
      "imbalance": -0.002,
      "uniqueTraders": 2,
      "topTraderShare": 0.501,
      "ourShare": 0,
      "poolVolQuote": 300,
      "ourVolQuote": 0
    },
    "w24h": {
      "priceChangePct": 2.1,
      "volatility": 0.004,
      "trades": 2,
      "buyVolQuote": 149.7,
      "sellVolQuote": 150.3,
      "imbalance": -0.002,
      "uniqueTraders": 2,
      "topTraderShare": 0.501,
      "ourShare": 0,
      "poolVolQuote": 300,
      "ourVolQuote": 0
    }
  },
  "state": {"rules": "calm", "effective": "calm", "source": "rules", "reasons": ["no rule fired"]},
  "valuation": {"mode": "paper", "capitalQuote": 999.98, "tokenValueShare": 0.0414, "unrealizedQuote": -0.08}
}
```

- `mid`: the pool price (quote per token).
- `ref`: the agent's reference price, a moving average.
- `d`: `(mid − ref) / ref`.
- `fee`: what a sale pays (`totalPips`) and what a buy pays now (`buyPips`).
- `antiSnipe.active`: a launch's anti-snipe window, when buys pay more. The agent never buys inside one. `until` is when it ends, if the pool has a fixed end.
- `depth`: price impact, in basis points beyond the fee, of a buy and a sell of `mult` × the probe's amount.
  - The probe's amount is the largest trade the limits allow. With `SIZE_TO_DEPTH=true`, once there is a cap to size from, it is instead the amount fitted to the pool (`depthSizing.probeQuote` in [`GET /api/status`](#get-apistatus)): within the largest trade the limits allow, and never under `MIN_TRADE_QUOTE`.
  - It is probed every few ticks; `depthAt` is when.
  - 10000 means the pool refused the trade.
- `metrics`: for 5 minutes, 15 minutes, 1 hour and 24 hours (`w5m`, `w15m`, `w1h`, `w24h`). Volumes are in quote units.
  - `priceChangePct`: the price change over the window, in percent.
  - `volatility`: the standard deviation of 1-minute log returns.
  - `trades`, `buyVolQuote`, `sellVolQuote`: the number of swaps and the volume each way.
  - `imbalance`: `(buy − sell) / total`.
  - `uniqueTraders`, `topTraderShare`: how many wallets traded, and the largest one's share of the volume.
  - `ourShare`, `ourVolQuote`: ELYMM's own volume and its share.
  - `poolVolQuote`: the total volume.
  - `outsideTrades`, `outsideBuyVolQuote`, `outsideSellVolQuote`, `outsideVolQuote`: the same figures for outside swaps only, those whose trader is known and is neither ELYMM's trading wallet nor one of the owner's wallets (`EXCLUDED_WALLETS`, `OWNER_ADDRESS` among them, and the fee wallet). They are `null`, never a count with the owner's swaps in it, if the agent's list of the owner's wallets is not a valid list. A snapshot stored before they existed has none. The rules and Claude do not read them.
  - `points` and `gapSec`: how many prices the window holds, and its longest stretch, in seconds, without one (counted from the last price before the window when there is one). The rules read a 15-minute or 1-hour window with fewer than 3 prices, or a stretch over half the window, as `unknown` (as they do a 1× depth probe missing or older than three probe intervals, at least 5 minutes).
  - `returns`: how many one-minute returns between adjacent minutes `volatility` is measured on. The rules read a 15-minute window with fewer than 2 as `unknown`: its volatility is not measurable (a fresh start, for its first 2 or 3 minutes).
- `state`: the rules' state (`rules`), the state acted on (`effective`), whether Claude made it more careful (`source` is `"claude"` or `"rules"`), and why (`reasons`).
- `valuation`: the active mode's capital at liquidation value (what selling every token would bring now), its token share, and its unrealized P&L.

### `GET /api/market/history?window=`

`window` is `1h` (the default), `24h` or `7d`. Anything else answers `400 bad_request`. The answer has at most 500 points, oldest first. Each point is the last snapshot in its slice of the window.

```json
{
  "window": "1h",
  "from": "2026-12-01T11:00:00.000Z",
  "to": "2026-12-01T12:00:00.000Z",
  "points": [
    {
      "at": "2026-12-01T11:59:30.000Z",
      "mid": 0.001,
      "ref": 0.0009999,
      "d": 0.00010001000100015666,
      "state": "calm"
    },
    {
      "at": "2026-12-01T11:59:35.000Z",
      "mid": 0.001,
      "ref": 0.0009999,
      "d": 0.00010001000100015666,
      "state": "calm"
    },
    {
      "at": "2026-12-01T11:59:58.000Z",
      "mid": 0.000985,
      "ref": 0.0009999,
      "d": -0.014901490149014885,
      "state": "calm"
    }
  ]
}
```

`state` is the effective market state at that point.

### `GET /api/swaps?limit=&before=`

The pool's swaps, everyone's, newest first. ELYMM's own are flagged with `ours: true`, and the owner's with `owner: true`. Paged by `cursor`.

```json
{
  "items": [
    {
      "cursor": "11599998:7",
      "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa2",
      "logIndex": 7,
      "blockNumber": 11599998,
      "blockTime": 1796126398,
      "at": "2026-12-01T11:59:58.000Z",
      "side": "buy",
      "trader": "t_5c965f2198",
      "ours": true,
      "owner": false,
      "quote": "41.306111111111111111",
      "quoteRaw": "41306111111111111111",
      "token": "41936.425014203082236311",
      "tokenRaw": "41936425014203082236311",
      "priceAfter": 0.000985,
      "fee": "0.082777777777777777",
      "feeRaw": "82777777777777777"
    },
    {
      "cursor": "11599980:4",
      "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa1",
      "logIndex": 4,
      "blockNumber": 11599980,
      "blockTime": 1796126380,
      "at": "2026-12-01T11:59:40.000Z",
      "side": "buy",
      "trader": "t_ab3b6b9455",
      "ours": false,
      "owner": false,
      "quote": "149.7",
      "quoteRaw": "149700000000000000000",
      "token": "149700.0",
      "tokenRaw": "149700000000000000000000",
      "priceAfter": 0.001,
      "fee": "0.3",
      "feeRaw": "300000000000000000"
    }
  ],
  "next": null
}
```

- `side`: `"buy"` spends the quote for the token, and `"sell"` the opposite.
- `owner`: the swap's trader is one of the owner's wallets: `EXCLUDED_WALLETS` (`OWNER_ADDRESS` among them), or the fee wallet the agent named at its last start (it names one only when it loads the fee key: `FUNDING_MODE=recipient` with `LIVE_FUNDING_ALLOWED=true`). Like `ours`, it says whose a swap is without giving the address.
- `quote` and `token`: what the pool itself swapped. Montra's hook fee (`fee`, in the quote) is outside them: a buyer paid `quote + fee`, and a seller received `quote − fee`.
- `priceAfter`: the pool price after the swap.
- `fee`: `null` when it could not be paired with the swap.

### `GET /api/anomalies?limit=&before=`

Unusual trading the agent flagged:
- `live`: the flags still in force, all of them;
- `items` and `next`: every flag, newest first, paged by `id`.

```json
{
  "live": [
    {
      "id": "6b0e376d3ec922e92ef0394e",
      "type": "round_trip",
      "severity": "warn",
      "key": "round_trip:t_ab3b6b9455:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa9",
      "evidence": {
        "trader": "t_ab3b6b9455",
        "buyTx": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa8",
        "sellTx": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa9",
        "blocks": 2,
        "seconds": 3,
        "buyQuote": 10,
        "sellQuote": 10.1
      },
      "at": "2026-12-01T11:59:00.000Z",
      "expiresAt": "2026-12-01T12:59:00.000Z",
      "live": true
    }
  ],
  "items": [
    {
      "id": "6b0e376d3ec922e92ef0394e",
      "type": "round_trip",
      "severity": "warn",
      "key": "round_trip:t_ab3b6b9455:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa9",
      "evidence": {
        "trader": "t_ab3b6b9455",
        "buyTx": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa8",
        "sellTx": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa9",
        "blocks": 2,
        "seconds": 3,
        "buyQuote": 10,
        "sellQuote": 10.1
      },
      "at": "2026-12-01T11:59:00.000Z",
      "expiresAt": "2026-12-01T12:59:00.000Z",
      "live": true
    }
  ],
  "next": null
}
```

`type` is one of:

| `type` | `severity` | Means |
| --- | --- | --- |
| `round_trip` | warn | The same trader bought and sold within 3 blocks or 60 s. |
| `sandwich` | critical | A trader bought, someone else swapped, and the first trader sold, all in one block. |
| `price_jump` | warn | The price moved 8% or more within a minute. |
| `concentration` | warn | One trader made 50% or more of the hour's volume, in 5 or more trades. |
| `liquidity_change` | warn | Active liquidity changed by 25% or more while the price tick stayed put. |
| `stale_data` | warn | The agent could not read the pool for 30 s or more. |

`live` is false once `expiresAt` has passed. A critical flag makes the state `manipulated`, and the agent stops trading until it expires. Wallets inside `key` and `evidence` are short hashes.

### `GET /api/intel/latest`

Claude's latest market read, and the state the agent acts on now. `intel` is `null` before the first read.

```json
{
  "intel": {
    "id": 1,
    "at": "2026-12-01T11:58:00.000Z",
    "model": "claude-opus-5-5",
    "trigger": "schedule",
    "state": "calm",
    "confidence": 0.8,
    "reasons": ["two-way flow, no anomalies"],
    "risk_flags": [],
    "suggest": {"threshold_mult": 1, "size_mult": 1, "allow_buys": true, "allow_sells": true, "pause_minutes": 0},
    "error": null,
    "costUsd": 0.0148,
    "latencyMs": 8400
  },
  "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"], "at": "2026-12-01T11:59:58.000Z"}
}
```

- `state` and `confidence`: Claude's verdict. A read counts only at `confidence` of at least `INTEL_MIN_CONFIDENCE` (default 0.5), and for twice `INTEL_EVERY_MIN` (default 20 minutes).
- `suggest`: Claude's suggestions. They can only make the agent more careful:
  - `threshold_mult` is at least 1;
  - `size_mult` is at most 1;
  - `allow_buys` and `allow_sells` can only switch a side off;
  - `pause_minutes` runs from 0 to 120.
- `error`: why a read failed (for example `"timeout"`, or `"budget_spent: …"`). `state` is then `null`, and the agent uses the rules alone.
- `costUsd` and `latencyMs`: what the read cost and how long it took.
- `effective`: the state the agent acts on now. `source` is `"claude"` when Claude's read made it more careful than the rules.

### `GET /api/intel?limit=&before=`

Every read, newest first, paged by `id`. Each item has the shape of `intel` above.

```json
{
  "items": [
    {
      "id": 1,
      "at": "2026-12-01T11:58:00.000Z",
      "model": "claude-opus-5-5",
      "trigger": "schedule",
      "state": "calm",
      "confidence": 0.8,
      "reasons": ["two-way flow, no anomalies"],
      "risk_flags": [],
      "suggest": {"threshold_mult": 1, "size_mult": 1, "allow_buys": true, "allow_sells": true, "pause_minutes": 0},
      "error": null,
      "costUsd": 0.0148,
      "latencyMs": 8400
    }
  ],
  "next": null
}
```

### `GET /api/decisions?mode=&limit=&before=`

What the agent decided, newest first, paged by `id`. `mode` (`paper`, `live` or `shadow`) is optional and filters by mode. Without it, the paper and live decisions are listed and the shadow trial's are left out.

```json
{
  "items": [
    {
      "id": 2,
      "at": "2026-12-01T11:59:55.000Z",
      "mode": "paper",
      "versionId": "v1.1",
      "blockNumber": 11599997,
      "mid": 0.000985,
      "ref": 0.0009999,
      "outcome": "paper_filled",
      "error": null,
      "tradeId": 1,
      "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
      "moduleB": null,
      "proposal": {
        "action": "buy",
        "reason": "d -1.49% beyond t 0.90%, skew -0.50",
        "state": "calm",
        "d": -0.0149,
        "t": 0.009,
        "amountIn": "41.388888888888888888",
        "amountInRaw": "41388888888888888888",
        "amountInQuote": 41.388888888888886,
        "expectedOut": "41936.425014203082236311",
        "expectedOutRaw": "41936425014203082236311",
        "minOut": "41726.742889132066825129",
        "minOutRaw": "41726742889132066825129",
        "impactBps": 0.41,
        "feePips": 2000,
        "blockNumber": 11599997,
        "blockTime": 1796126397
      },
      "checks": [
        {"ok": true, "code": "paused", "detail": "ok"},
        {"ok": true, "code": "stale_data", "detail": "ok"},
        {"ok": true, "code": "anti_snipe", "detail": "ok"},
        {"ok": true, "code": "opposite_side_gap", "detail": "ok"},
        {"ok": true, "code": "min_trade_gap", "detail": "ok"},
        {"ok": true, "code": "trades_per_hour", "detail": "ok"},
        {"ok": true, "code": "trade_size", "detail": "ok"},
        {"ok": true, "code": "price_impact", "detail": "ok"},
        {"ok": true, "code": "window_move", "detail": "ok"},
        {"ok": true, "code": "volume_share", "detail": "ok"},
        {"ok": true, "code": "net_buy", "detail": "ok"},
        {"ok": true, "code": "balance", "detail": "ok"},
        {"ok": true, "code": "daily_loss", "detail": "ok"},
        {"ok": true, "code": "drawdown", "detail": "ok"},
        {"ok": true, "code": "state", "detail": "ok"},
        {"ok": true, "code": "band_in_range", "detail": "ok"}
      ]
    },
    {
      "id": 1,
      "at": "2026-12-01T11:59:35.000Z",
      "mode": "paper",
      "versionId": "v1.1",
      "blockNumber": 11599975,
      "mid": 0.001,
      "ref": 0.001,
      "outcome": "wait",
      "error": null,
      "tradeId": null,
      "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
      "moduleB": null,
      "proposal": {
        "action": "wait",
        "reason": "inside_band",
        "state": "calm",
        "d": 0,
        "t": 0.009,
        "amountIn": "0.0",
        "amountInRaw": "0",
        "amountInQuote": 0,
        "expectedOut": "0.0",
        "expectedOutRaw": "0",
        "minOut": "0.0",
        "minOutRaw": "0",
        "impactBps": 0,
        "feePips": 2000,
        "blockNumber": 11599997,
        "blockTime": 1796126397
      },
      "checks": []
    }
  ],
  "next": null
}
```

- `outcome` is one of:
  - `"wait"`: no trade, and `proposal.reason` says why;
  - `"blocked"`: a risk check said no, and `checks` shows which;
  - `"paper_filled"`, `"paper_reverted"`;
  - `"live_filled"`, `"live_reverted"`;
  - `"live_pending"`: sent, with the result not seen yet; it becomes filled or reverted on a later tick. A stuck trade the operator settles ([`POST /api/operator/trades/:id/settle`](#post-apioperatortradesidsettle)) becomes `"live_filled"`, and `error` then says so: `"settled by the operator; gas from its receipt"`, or `"settled by the operator; its receipt could not be read, so gas is booked as 0"`, followed by the time it was booked at when its block's time could not be read. A swap that reverted, but whose receipt the node did not return in 10 reads, becomes `"live_reverted"` with gas 0, and `error` says so;
  - `"shadow_filled"`, `"shadow_reverted"`: the shadow trial's paper fills (`mode` `"shadow"` only);
  - `"error"`: see `error`.
- `proposal`:
  - `action` is `"buy"`, `"sell"` or `"wait"`;
  - `amountIn` is in the quote for a buy and in the token for a sell, and `expectedOut` the other way;
  - `amountInQuote` is the trade's size as a number **in the quote asset**, for a buy and a sell alike. For a sell it is the token amount sold times the mid price (its quote value), not a quote amount received. It is `0` on a wait. It is a float for display; use `amountInRaw` for exact amounts;
  - `minOut` is the least the trade may receive: below it, the trade reverts;
  - `impactBps` is the price impact beyond the fee;
  - `d` and `t` are the deviation and the threshold it crossed;
  - `reason`: for a buy or a sell, a sentence such as `"d -1.49% beyond t 0.90%, skew -0.50"`. In support mode a buy or a sell carries the suffix `, support mode`. With `B_MODES=true` (the candle strategy, whose own waits the README lists), a buy or a sell that Module B's mode makes smaller carries the suffix ` (<mode>: <n>% size)`, such as ` (warmup: 50% size)`. Such a trade is first checked at its full size: a check that refuses that size is the decision, `blocked` at the full size and without the suffix, and nothing trades. A side the mode does not trade waits `buys_off` or `sells_off`, the waits the state table or Claude's `allow_buys`/`allow_sells` also give: the decision's `moduleB` shows the mode, and `effective` the state and Claude's suggestion. A trade whose candles began before EMERGENCY, RISK or SELL-OFF last ended waits `missed_candles`. For a wait, one of `inside_band`, `no_price`, `no_capital`, `buys_off`, `sells_off`, `below_min_trade`, `no_tokens`, `state_manipulated`, `state_unknown`, `pool_too_thin` or `no_depth`. The last two come only with `SIZE_TO_DEPTH=true`: `pool_too_thin` when the pool's depth cap for the trade's side is itself under `MIN_TRADE_QUOTE` (a capital or `MAX_TRADE_QUOTE` that puts the trade under the minimum is `below_min_trade`, as with the setting off), and `no_depth` when there is no usable depth cap for the trade's side (see [`GET /api/status`](#get-apistatus), `depthSizing`).
- `checks`: every risk check, in order, with `ok` and a `detail`. See [Risk checks](#risk-checks).
- `tradeId`: the trade this decision made, if any.
- `depthCapQuote`: with `SIZE_TO_DEPTH=true`, every decision sized under a depth cap, the agent's or the shadow's, keeps the cap it used for its side in its stored document, in quote units: a buy, a sell, a block, and a wait at or after the sizing (`pool_too_thin` included). A wait decided before the size (`inside_band`, `state_unknown`, `no_depth` and the like) has none. This answer does not show it, so a decision's shape is the same with the setting on or off; read it from the database's `decisions` collection, and the current caps from `GET /api/status` → `depthSizing`.
- `versionId`: the strategy version that made the decision (for a shadow decision, the version on trial). `null` on a decision from before versions existed.
- `moduleB`: with `B_MODES=true`, the Module B mode the decision was made in, such as `{"mode": "warmup", "group": null, "causes": []}`: the fields of [`GET /api/status`](#get-apistatus) → `moduleB` that have the same names. `null` on a decision made with it off.

A wait or a block that repeats unchanged is written again at most every 5 minutes.

### `GET /api/trades?mode=&limit=&before=`

Fills and reverts, newest first, paged by `id`. `mode` (`paper`, `live` or `shadow`) defaults to the current mode, and the answer says which mode it is.

```json
{
  "mode": "paper",
  "items": [
    {
      "id": 1,
      "mode": "paper",
      "decisionId": 2,
      "versionId": "v1.1",
      "side": "buy",
      "status": "filled",
      "at": "2026-12-01T11:59:58.000Z",
      "blockNumber": 11600000,
      "blockTime": 1796126400,
      "txHash": null,
      "notSent": false,
      "amountIn": "41.388888888888888888",
      "amountInRaw": "41388888888888888888",
      "amountOut": "41936.425014203082236311",
      "amountOutRaw": "41936425014203082236311",
      "quote": "41.388888888888888888",
      "quoteRaw": "41388888888888888888",
      "token": "41936.425014203082236311",
      "tokenRaw": "41936425014203082236311",
      "price": 0.000986969,
      "expectedOut": "41936.425014203082236311",
      "expectedOutRaw": "41936425014203082236311",
      "minOut": "41726.742889132066825129",
      "minOutRaw": "41726742889132066825129",
      "slippageBps": 0,
      "impactBps": 0.41,
      "markouts": {"m1": 1.2, "m5": -0.4, "m30": 2.5},
      "costBps": 3.1,
      "fee": "0.082777777777777777",
      "feeRaw": "82777777777777777",
      "gasWei": "30000000000000",
      "gasHype": "0.00003",
      "stuck": false,
      "error": null,
      "settledBy": null
    }
  ],
  "next": null
}
```

- `status`: `"filled"`, `"reverted"`, or `"pending"` (live: sent, with no receipt seen yet).
- `stuck` and `error`: a live trade still `"pending"` whose fill could not be read after 10 tries (for example a receipt without its `Swap` log) is marked `stuck: true`, and `error` says why. A mined swap whose receipt the node does not return also counts as a failed read and becomes stuck. So does a swap held unconfirmed whose transaction the node returns in a block, 10 times, but never its receipt: the agent never sends it again, and once the pool's `Swap` log from that transaction proves it succeeded, its send-ledger row is recorded mined and the trade then counts its reads (final review M2). A reverted swap with no receipt after 10 reads is booked `"reverted"` with gas 0 instead, and its decision says so. A stuck trade stays pending, and no new trade is made until it settles. A `status` event with `reason` `"trade_stuck"` comes with it. Look up its `txHash` on the explorer: when the swap succeeded, settle the trade with what the wallet received ([`POST /api/operator/trades/:id/settle`](#post-apioperatortradesidsettle)), and it is `"filled"` after the agent's next tick. Every other trade has `stuck: false` and `error: null`.
- `settledBy`: `"operator"` on a stuck trade the operator settled, `null` on every other trade. The reason the operator gave is in the command (`GET /api/operator/commands`), not here.
- `amountIn` and `amountOut`: what was paid and received. `quote` and `token` are the same two amounts by asset.
- `price`: quote per token, fee included.
- `expectedOut` and `slippageBps`: what the decision expected, and how far short the fill fell (negative is better).
- `fee`: Montra's fee, in the quote. It is `null` on a trade the operator settled: the operator gives only what the wallet received.
- `gasWei` and `gasHype`: the gas paid. A paper trade books what the same swap would cost. A trade the operator settled books its receipt's gas, or `"0"` when the receipt could not be read (its `blockNumber` is then `null`).
- `blockTime` and `at`: when the fill landed, its block's time (`at` is the same time; a `"pending"` trade's `at` is when it was sent). A filled trade always has a `blockTime`. One the operator settled whose block's time could not be read is booked at the later of the latest block's time and the swap's deadline (its signed deadline, else its own time plus `DEADLINE_SEC`): never earlier than it can have been mined, so the risk checks count it as a recent trade. The decision's `error` says so. A `blockTime` of 0 or less is no time: the trade counts by its `at`.
- `txHash`: the Elysium transaction of a live trade. It is `null` on paper, and on a trade with `notSent: true`.
- `notSent`: `true` on a live `"reverted"` trade whose swap never went out: it had no send-ledger row, or its send was refused, dropped, or expired unsent. It never ran and cost nothing, and its `txHash` is `null`: the transaction was signed but never broadcast, so no explorer has it. `false` on every other trade, including a `"reverted"` one whose swap did run (mined and reverted, or reverted with no receipt in 10 reads), and on a trade stored before this field existed, which keeps its hash.
- `versionId`: the strategy version that made the decision. `null` on a trade from before versions existed.
- `markouts`: how the pool's price moved after the fill, in bps, positive when good for us: `m1`, `m5` and `m30` are 1, 5 and 30 minutes later. The learner writes them in its next cycle (every `LEARN_EVERY_HOURS`, default 24) once all three are due; `null` until then. They stay `null` for good when they could not be computed by the time the trade is older than `LEARN_WINDOW_DAYS` plus a day (no swap recorded at or before one of the three times), and on a settled trade booked at the latest time it can have been mined (see `blockTime`): its real time is not known.
- `costBps`: what the fill cost against the pool's mid at the decision, in bps, fee and impact included (negative when it did better than the mid). Written by the learner's next cycle; `null` until then, and when it cannot be measured.

### `GET /api/pnl?mode=`

One mode's portfolio, valued at the latest tick. `mode` (`paper` or `live`) defaults to the current mode. It answers `503 no_data` when that mode has no portfolio yet.

```json
{
  "mode": "paper",
  "quoteSymbol": "HYPE",
  "tokenSymbol": "TKN",
  "quote": "958.611081111111111112",
  "quoteRaw": "958611081111111111112",
  "token": "41936.425014203082236311",
  "tokenRaw": "41936425014203082236311",
  "avgCost": 0.000986969,
  "realizedQuote": 0,
  "unrealizedQuote": -0.08,
  "capitalQuote": 999.98,
  "tokenValueShare": 0.0414,
  "valuedAt": "2026-12-01T11:59:58.000Z",
  "feesQuote": 0.0828,
  "gasWei": "30000000000000",
  "gasHype": "0.00003",
  "selfRebateQuote": 0,
  "fundingQuote": 0,
  "peakCapitalQuote": 1000,
  "dayStartCapitalQuote": 1000,
  "day": "2026-12-01",
  "today": {"realizedQuote": 0, "feesQuote": 0.0828, "gasWei": "30000000000000", "trades": 1},
  "updatedAt": "2026-12-01T11:59:58.000Z"
}
```

- `quote` and `token`: the balances.
- `avgCost`: the average cost of the tokens held, in quote per token.
- `realizedQuote`: realized P&L. A burn's tokens count here as a sale for nothing, at `avgCost` (see [`GET /api/burns`](#get-apiburnsmodelimitbefore)).
- `unrealizedQuote`: what selling every token now would bring, less its cost.
- `capitalQuote`: the quote balance plus that liquidation value.
- `tokenValueShare`: the tokens' share of capital.

  These last three are `null` when the latest tick valued the other mode.
- `feesQuote`, `gasWei` / `gasHype`: what trading cost.
- `selfRebateQuote`: our share of the creator fees our own live trades paid. It is kept apart and never counted as profit.
- `fundingQuote`: creator fees that funding moved into the trading wallet, less what it returned to `OWNER_ADDRESS` (live only). Each funding step is counted once. One that lands after its cycle stopped (its send was held) is counted when a later tick settles it (see [`GET /api/funding`](#get-apifundinglimitbefore)).
- `peakCapitalQuote`: the highest capital, for the drawdown limit.
- `dayStartCapitalQuote`: capital at 00:00 UTC, for the daily-loss limit.

  Funding is added to both when it is booked, and a return is taken from both, so neither counts as profit or loss. A return larger than either leaves it `0` (unset), and the next valuation sets it to the capital then. While a live funding send may still land, both stay as they are (the wallet may already show money that is not booked yet), and the loss limits wait for the tick that books it.
- `today`: today's running totals.

### `GET /api/pnl/daily?mode=&limit=&before=`

One row per UTC day, newest first, paged by `day`. Today is not a row until it ends.

```json
{
  "mode": "paper",
  "items": [
    {
      "day": "2026-11-30",
      "startCapitalQuote": 1000,
      "endCapitalQuote": 1000,
      "pnlQuote": 0,
      "realizedQuote": 0,
      "feesQuote": 0,
      "gasWei": "0",
      "gasHype": "0.0",
      "trades": 0
    },
    {
      "day": "2026-11-29",
      "startCapitalQuote": 1000,
      "endCapitalQuote": 1000,
      "pnlQuote": 0,
      "realizedQuote": 0,
      "feesQuote": 0,
      "gasWei": "0",
      "gasHype": "0.0",
      "trades": 0
    }
  ],
  "next": null
}
```

`pnlQuote` is `endCapitalQuote − startCapitalQuote`.

### `GET /api/funding?limit=&before=`

Automatic funding cycles, newest first, paged by `id`. A cycle claims the token's creator fees and moves them to the trading wallet.

```json
{
  "items": [
    {
      "id": 1,
      "mode": "splitter",
      "at": "2026-12-01T11:30:00.000Z",
      "status": "done",
      "claimed": "2.0",
      "claimedRaw": "2000000000000000000",
      "toTrading": "2.0",
      "toTradingRaw": "2000000000000000000",
      "toOwner": "0.0",
      "toOwnerRaw": "0",
      "steps": [
        {
          "name": "distribute",
          "hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa11",
          "status": "mined"
        },
        {
          "name": "collect",
          "hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa12",
          "status": "mined"
        },
        {
          "name": "holders",
          "hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa13",
          "status": "mined"
        }
      ],
      "error": null
    }
  ],
  "next": null
}
```

- `mode`: `"splitter"` or `"recipient"`.
- `status` is one of:
  - `"running"`: in progress, or a send may still land;
  - `"done"`;
  - `"empty"`: nothing came in;
  - `"failed"`: see `error`. This includes a send that was mined and reverted (it moved nothing but its gas), and a cycle abandoned once its sends were settled.
- `claimed`: what came in.
- `toTrading`: what reached the trading wallet. In splitter mode, that is the collect. On a `"failed"` cycle, `toTrading` and `toOwner` are what the transfers that landed moved, `"0"` for one that did not (final review I1): in recipient mode, `claimed − toTrading − toOwner` is what stayed in the fee wallet, to move by hand. Move it only with fee claims off, as `docs/launch-token-runbook.md`, "The owner wallet by hand", says (fee claims off and the command read back, the send by hand, fee claims on); ELYMM reads the fee wallet's nonce from the chain again at the start of each cycle, so the send by hand does not hold up the next cycle. When `error` says the RPC refused a nonce, look the failed step's `hash` up on the explorer first: its bytes were looked for on the chain for only 5 s, and an RPC that passed them on twice can still land them. With `OWNER_ADDRESS` the fee wallet there is no `to-owner` transfer: `toOwner` is then the owner's share once the claim landed (it never leaves the fee wallet), on a stopped cycle as on a `"done"` one. A claim held when its cycle stopped and mined later leaves `claimed` `null` (recovery does not read the amount): its `claim` step reads `"mined"`, the whole claim is in the fee wallet, and its `CreatorFeesClaimed` event on the explorer (the step's `hash`) gives the amount.
- `toOwner`: what went to the owner, as the owner's share or because it was over the trading wallet's cap. In splitter mode it may exceed `claimed`: the sweep returns the trading wallet's whole excess over the cap, not only this cycle's collect. The trading wallet keeps back what it needs to go on trading (its gas reserve when the quote is HYPE, one gas top-up's worth otherwise); when that leaves nothing to return, `toOwner` is `"0"` and `error` says why, on a cycle that is otherwise `"done"`.
- `steps`: each send, in order, with its Elysium transaction hash. The step names are:
  - `distribute`, `collect` and `holders` in splitter mode;
  - `claim` and `to-trading` in recipient mode;
  - `to-owner` in either mode.
- `steps[].status`: `"mined"`, `"held"` (it may still land), `"reverted"` (mined and reverted), `"dropped"` (it can never land: it moved nothing) or `"failed"`. When a cycle stops short, its steps are written as their sends settled: a step held when the cycle stopped, and settled later, reads `"mined"` or `"dropped"` once recovery abandons the cycle, and a step the record missed (a crash right after its send) is added from the send ledger. `hash` is the signed transaction's hash, a refused send's too (it never ran); it is `null` only when nothing was signed (a refusal before signing, such as the send allowlist's).
- **What is booked.** What reaches the trading wallet (`collect`, `to-trading`) and what leaves it (`to-owner` in splitter mode) is booked on the live P&L row as `fundingQuote`, once per step. A step held when its cycle stopped, and mined later, is booked by a later tick when it settles the send: the cycle then shows `"failed"` (abandoned), and its step is booked all the same.

### `GET /api/limits`

The runtime risk limits and how far an operator may move each one. They are published so anyone can see how the agent is bounded.

```json
{
  "limits": {
    "maxTradePct": {"value": 5, "moreCareful": "lower", "ceiling": 10, "ceilingEnv": "HARD_MAX_TRADE_PCT"},
    "maxTradeQuote": {"value": null, "moreCareful": "lower", "ceiling": null, "ceilingEnv": "MAX_TRADE_QUOTE"},
    "maxImpactBps": {"value": 100, "moreCareful": "lower", "ceiling": 200, "ceilingEnv": "HARD_MAX_IMPACT_BPS"},
    "maxWindowMoveBps": {"value": 300, "moreCareful": "lower", "ceiling": 300, "ceilingEnv": "MAX_WINDOW_MOVE_BPS"},
    "maxVolumeSharePct": {"value": 20, "moreCareful": "lower", "ceiling": 40, "ceilingEnv": "HARD_MAX_VOLUME_SHARE_PCT"},
    "maxNetBuyPct24h": {"value": 20, "moreCareful": "lower", "ceiling": 40, "ceilingEnv": "HARD_MAX_NET_BUY_PCT_24H"},
    "oppositeSideGapSec": {"value": 600, "moreCareful": "higher", "floor": 600, "floorEnv": "OPPOSITE_SIDE_GAP_SEC"},
    "minTradeGapSec": {"value": 60, "moreCareful": "higher", "floor": 60, "floorEnv": "MIN_TRADE_GAP_SEC"},
    "maxTradesPerHour": {"value": 20, "moreCareful": "lower", "ceiling": 20, "ceilingEnv": "MAX_TRADES_PER_HOUR"},
    "maxDailyLossPct": {"value": 5, "moreCareful": "lower", "ceiling": 10, "ceilingEnv": "HARD_MAX_DAILY_LOSS_PCT"},
    "maxDrawdownPct": {"value": 15, "moreCareful": "lower", "ceiling": 25, "ceilingEnv": "HARD_MAX_DRAWDOWN_PCT"}
  }
}
```

- `moreCareful: "lower"`: the operator may lower the limit freely, and raise it up to `ceiling`. `ceiling` is set in the deployment (`ceilingEnv`), and `null` means no cap.
- `moreCareful: "higher"` (the two gaps): the operator may raise it freely, and lower it down to `floor`.
- `value` is the limit in force. The deployment's values only seed the limits when the agent first starts with a new database; after that the operator's values stand. But a `value` is never past its `ceiling` (or under its `floor`): the agent re-clamps the stored limits on every start, and this route shows them clamped to the current deployment even before the agent has restarted.
- `corrupt: true`, with `value: null`, marks a stored limit that is not a valid number (not a finite number 0 or more, a fraction where a whole number is required, or `null` where no cap is not allowed). It is present only then. Stored limits that are not an object at all (`null` included) mark every limit. Neither the stored value nor the deployment's is in force: at start the agent pauses trading (`pauses` → `"limits_corrupt"`) until a `PUT /api/operator/limits` sets it, and meanwhile the learner does not measure (a cycle ends `"limits_corrupt"`, and no shadow trial or probation is judged).

| Limit | Blocks a trade when |
| --- | --- |
| `maxTradePct` | the trade is above this % of capital |
| `maxTradeQuote` | the trade is above this many quote units (`null`: no cap) |
| `maxImpactBps` | the trade's own price impact is above this |
| `maxWindowMoveBps` | our trades' summed impact over 60 min, plus this one, is above this |
| `maxVolumeSharePct` | our share of the pool's 60 min volume, with this trade, is above this |
| `maxNetBuyPct24h` | net buying over 24 h, plus this buy, is above this % of capital |
| `oppositeSideGapSec` | the other side traded less than this many seconds ago (never under the strategy's floor: 180 with `STRATEGY_MODE=candle`, 600 with `band`) |
| `minTradeGapSec` | any trade happened less than this many seconds ago |
| `maxTradesPerHour` | this many trades have happened in the last hour |
| `maxDailyLossPct` | today's loss reaches this % of capital. It also pauses trading until 00:00 UTC. |
| `maxDrawdownPct` | capital falls this % below its peak. It also sets the kill. |

### `GET /api/burns?mode=&limit=&before=`

The burn: `BURN_PCT` of the tokens of every filled trade goes to the token's `burn()`. One mode's totals, `paper` or `live` (`?mode=`; without it the mode active now, as `GET /api/status` → `mode`), with that mode's burns newest first, paged by `id`. It is off by default: with `BURN_PCT` unset, `bps` is 0 and nothing is owed or burned.

```json
{
  "mode": "live",
  "bps": 100,
  "pct": 1,
  "liveAllowed": true,
  "everySec": 60,
  "owed": "15.0",
  "owedRaw": "15000000000000000000",
  "burned": "10.0",
  "burnedRaw": "10000000000000000000",
  "inFlight": "3.0",
  "inFlightRaw": "3000000000000000000",
  "outstanding": "2.0",
  "outstandingRaw": "2000000000000000000",
  "count": 1,
  "trades": 2,
  "waitingOn": {"id": 2, "status": "sent"},
  "items": [
    {
      "id": 2,
      "mode": "live",
      "status": "sent",
      "at": "2026-12-01T11:58:20.000Z",
      "settledAt": null,
      "amount": "3.0",
      "amountRaw": "3000000000000000000",
      "burned": null,
      "burnedRaw": null,
      "tradeId": null,
      "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa22",
      "error": null,
      "reviewedAt": null
    },
    {
      "id": 1,
      "mode": "live",
      "status": "confirmed",
      "at": "2026-12-01T11:51:40.000Z",
      "settledAt": "2026-12-01T11:51:41.000Z",
      "amount": "10.0",
      "amountRaw": "10000000000000000000",
      "burned": "10.0",
      "burnedRaw": "10000000000000000000",
      "tradeId": null,
      "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa21",
      "error": null,
      "reviewedAt": null
    }
  ],
  "next": null
}
```

- `bps`: `BURN_PCT` in basis points (100 is 1%); `pct` is the same in percent.
- **What a trade owes.** `floor(tokens traded × bps / 10000)`: on a buy, the tokens it received; on a sell, the tokens it sold (burned from what the wallet still holds). It is written on the trade once, when the trade is booked, at the `BURN_PCT` of that moment. A trade that did not fill owes nothing. `trades` counts the trades that owe.
- `owed`, `burned` and `inFlight` are the mode's totals. `burned` is what the receipts show (the token's `Transfer` from the trading wallet to the zero address), a failed burn's included. `inFlight` is what burns still on their way were sent for.
- `outstanding`: `owed − burned − inFlight`, what the next burn takes (never more than the wallet holds; the rest waits for the burn after). It is `null` when the counts do not add up (more burned and in flight than owed): then no live burn is sent until someone has looked.
- `count`: the confirmed burns.
- `liveAllowed` (`LIVE_BURNS_ALLOWED`) and `everySec` (`BURN_EVERY_SEC`). A live burn needs `liveAllowed` and live mode (the swaps switch: `GET /api/status` → `mode`), and goes at most once every `everySec` seconds, on a tick that neither traded nor moved money, with nothing unsettled, no pause or kill, and the trading wallet's HYPE above `GAS_RESERVE_HYPE`. Until then the owed adds up, and the next burn takes all of it.
- `waitingOn`: the live burn that stops the next one, `"sent"` (it may still land) or `"failed"` and not yet reviewed (`reviewedAt` is `null`); else `null`, as it always is on paper.
- **A paper burn** comes off the paper row's tokens at its fill, in the same write as the fill: `status` `"confirmed"`, `tradeId` its trade, `txHash` `null`.
- **Its cost.** What a burn burned leaves its row at the row's `avgCost`: `realizedQuote` (and `today.realizedQuote`) in [`GET /api/pnl`](#get-apipnlmode) falls by `burned × avgCost`, once per burn: a paper burn at its fill, a live one once it is confirmed (a failed one once it is reviewed).
- **A live burn** is one `burn(amount)` call on the token, from the trading wallet only, never from the dev wallet (the token's `creator()`), with no value. `status` is one of:
  - `"sent"`: on its way; its outcome is not known yet;
  - `"confirmed"`: mined, and its receipt burned exactly `amount`;
  - `"failed"`: mined and reverted (`burned` `"0.0"`), or its receipt has no `Transfer` to the zero address, or one of another amount (`burned` is what it shows). No live burn is sent after it until an operator has reviewed it (`reviewedAt`; DEPLOY.md, "The burn");
  - `"refused"`: refused before it ran (by the node, the send allowlist or a bar), or never signed: nothing burned. A refused burn whose signed bytes the send ledger still holds stays `"sent"` until the ledger settles them;
  - `"dropped"`: it can never land: nothing burned.
- `error` says why a burn failed, was refused or dropped. It is cleaned as the other free text is (see [Conventions](#conventions)).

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
- `outcome`, `reason`, `verdict`, `young` and `mark`: as in [`GET /api/status`](#get-apistatus) → `moduleA`. `ageH`: the hours since the coverage start, the oldest stored swap. The learner backfills the token's older swaps once its launch scan has found the launch, which can be after the agent's first minutes, and the agent reads how far that backfill has got on each minute that passes the early gate (a fresh read and whole stored swaps, checked before anything is read; a minute that fails it reads nothing). While no backfill runs, such a minute then reads the stored swaps, and the late gate after those reads can still record it as `"stale_read"`, if the read or its block is by then over 30 s old. Before the backfill starts (or with no learner) the start is the oldest swap the agent stored, so the token can read younger than it is. While it runs, the start is a stand-in: the start the agent had, or with none yet the second after the block of that minute's pool read, kept across restarts. No minute is scored on it: each that passes the early gate is `"no_score"` with `"backfill_running"` (or `"unknown"` when reading the backfill's progress fails or takes over 20 s), for as long as the backfill is unfinished (see that reason in [`GET /api/status`](#get-apistatus) → `moduleA`: it can be days, or for good). Once the backfill is done (also when it started and finished between two minutes, or while the agent was stopped), the start and the last 7 days of swaps are read again from the database, and scoring resumes. A `"no_score"` or `"unknown"` minute has `null` scores, cost and sizes.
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
  - `h1` is the hours an exit of `sizing.W` would take. With no outside buying on rising minutes, or a `W` of 0 (no capital, or `A_CEILING_PCT` or `A_POSITION_CEILING_PCT` at 0), it has no value and scores 0 with `"band"`.
  - `h8` also has `silentMin`: the minutes since its largest seller last sold.
  - `h9`, `h10` and `h11` need Montra-wide data this build does not read. They are always `"missing"` and score 0, so the best total here is 91.
- `timeframe`: `total`, `young`, `s5Held`, `s6Held`, and the six `segments` `s1` to `s6`. Each segment is `{ points, weight, reason, short, dropped, held, low, ref, value }`. A segment partly before the coverage start is scored on the minutes it has and marked `short`. On a young pool `s1` is `dropped`, a segment with no covered minute scores 0 with `reason` `"short"`, a young `s2` with no `s1` close takes the first known close as `ref` and is marked `short`, and the total is the other five segments' points × 100 / 90 (V2.0 9.7), not rounded.
- `cost`: the cost floor (V2.0 9.5). `f` is the pool fee, read at `block`. `iBuy` is the buy's impact, never above `MAX_IMPACT_BPS` (V2.0 9.8 sizes every buy down to that cap). It is the depth probe's impact for a buy of `qPlan` when that is under the cap (`iBuySource` `"probe"`); otherwise, and without a fresh probe at least `qPlan` in size, it is the cap itself (`"cap"`). `rtc` = 2 × `f` + `iBuy`. `k` is `A_COST_FLOOR_K`, and `floor` = `k` × `rtc`. `rtc` is `null` only without a fee or a cap, and then no bounce counts.
- `sizing`: the planned sizes the scores read, in quote units:
  - `capitalQuote`;
  - `ceiling`: `A_CEILING_PCT` of capital, at most `A_CEILING_MAX_QUOTE`;
  - `position`;
  - `n1` and `n2`: the first two tranches;
  - `W`: what an exit would sell (`n1` alone when the episode is severe, from the minute it turns severe, its trigger's included);
  - `qPlan`.
  Nothing is bought at these sizes.
- `ownShare`: our own wallets' share of all sells since the high, or `null` when there have been no sells. Our own are the trading wallet, `EXCLUDED_WALLETS` (which always holds `OWNER_ADDRESS`) and the fee wallet. A sell with no trader counts in the total only.
- `blocks`: what kept the episode out of `"eligible"` this minute: `"paused"`, `"not_a_dip"`, `"own_sells"`, `"anti_snipe"`, `"s5_failed"` or `"s6_failed"`. `vetoes`: `"manipulated"`.
- `unchecked`: on an `"eligible"` verdict, the checks a buy would also need that this build does not run: `"mode"`, `"risk_checks"`, `"tranche"`, `"sell_route"` and `"verification"`. Otherwise it is `[]`.

### `GET /api/strategy`

The strategy the agent trades now, and what is being tried. A strategy is a set of parameters, and each set the learner writes is a numbered version. The learner proposes new versions; the operator approves them (or, in auto mode, the learner activates them).

```json
{
  "baseline": "v1.0",
  "active": {
    "id": "v1.2",
    "label": "v1.2",
    "seq": 3,
    "parentId": "v1.1",
    "source": "learned",
    "status": "active",
    "statusAt": "2026-12-01T06:00:00.000Z",
    "createdAt": "2026-11-29T15:35:00.000Z",
    "activatedAt": "2026-12-01T06:00:00.000Z",
    "retiredAt": null,
    "cycleId": "c4",
    "params": {
      "edgeBps": 80,
      "refHalflifeMin": 30,
      "targetTokenPct": 50,
      "sizeScale": 1,
      "volHigh": 0.03,
      "thinImpactBps": 100,
      "trendPct": 10,
      "states": {
        "calm": {"thresholdMult": 1, "sizeMult": 1, "allowBuys": true, "allowSells": true},
        "trending_up": {"thresholdMult": 1.25, "sizeMult": 0.75, "allowBuys": true, "allowSells": true},
        "trending_down": {"thresholdMult": 1.5, "sizeMult": 0.5, "allowBuys": false, "allowSells": true},
        "thin": {"thresholdMult": 1.5, "sizeMult": 0.5, "allowBuys": false, "allowSells": true},
        "volatile": {"thresholdMult": 2, "sizeMult": 0.3, "allowBuys": true, "allowSells": true}
      }
    },
    "changes": [
      {"param": "states.volatile.sizeMult", "from": 0.5, "to": 0.3},
      {"param": "states.thin.allowBuys", "from": true, "to": false}
    ],
    "explanation": "Smaller trades in volatile markets, and no buys in thin ones: fills there lost money within five minutes.",
    "reason": null,
    "evidence": {
      "replay": {
        "training": {"n": 120, "score": 0.42, "breached": 0},
        "validation": {
          "n": 30, "score": 0.35, "breached": 0, "winPct": 62,
          "segments": [
            {"id": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091:2026-11-20", "poolId": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091", "weight": 3, "score": 0.4, "breached": false}
          ]
        },
        "baseline": {
          "n": 30, "score": 0.12, "breached": 0,
          "segments": [
            {"id": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091:2026-11-20", "poolId": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091", "weight": 3, "score": 0.1, "breached": false}
          ]
        },
        "ownGateOpen": false
      },
      "stress": {
        "candidate": {"thin": {"n": 30, "score": 0.21, "breached": 0}, "selloff": {"n": 30, "score": 0.14, "breached": 0}, "abnormal": {"n": 30, "score": 0.19, "breached": 0}},
        "baseline": {"thin": {"n": 30, "score": 0.05, "breached": 0}, "selloff": {"n": 30, "score": 0.02, "breached": 0}, "abnormal": {"n": 30, "score": 0.04, "breached": 0}}
      },
      "own": null,
      "shadow": {
        "mode": "paper",
        "from": "2026-11-29T15:36:00.000Z",
        "to": "2026-11-30T15:36:00.000Z",
        "points": 17280,
        "shadow": {"returnPct": 0.4, "maxDrawdownPct": 0.8, "inventoryDevPct": 3.1, "breached": false, "score": 0.9, "fills": 14},
        "main": {"returnPct": 0.3, "maxDrawdownPct": 0.9, "inventoryDevPct": 2.2, "breached": false, "score": 0.8, "fills": 12},
        "agentTrial": {"returnPct": 0.41, "maxDrawdownPct": 0.8, "inventoryDevPct": 3.1, "breaches": []},
        "noTrades": false,
        "pass": true
      }
    }
  },
  "shadow": {
    "kind": "probation",
    "version": {
      "id": "v1.1",
      "label": "v1.1",
      "status": "retired",
      "statusAt": "2026-12-01T06:00:00.000Z",
      "changes": [{"param": "edgeBps", "from": 50, "to": 80}],
      "explanation": "The edge was too tight: fills right after a buy lost money."
    },
    "startedAt": "2026-12-01T06:00:00.000Z",
    "endsAt": "2026-12-03T06:00:00.000Z",
    "hoursLeft": 42
  },
  "probation": {"previousId": "v1.1", "until": "2026-12-03T06:00:00.000Z", "hoursLeft": 42},
  "rollbackDue": null,
  "proposed": null,
  "auto": {"env": false, "runtime": false, "live": false}
}
```

- `baseline`: the label of the first version, `v1.0`. The agent builds it from the deployment's settings the first time it starts with versions, and never changes it.
- `active`: the version in force, for paper and live alike.
  - `params`: the full parameter set.
    - `edgeBps`: the base threshold, in bps, that the price's gap from the reference must pass before the agent trades.
    - `refHalflifeMin`: the reference price's half-life.
    - `targetTokenPct`: the token's share of capital the agent steers toward.
    - `sizeScale`: multiplies every trade's size. It can only shrink a trade: the `maxTradePct` limit still caps it.
    - `volHigh`, `thinImpactBps`, `trendPct`: the rules' thresholds for the `volatile`, `thin` and trending states.
    - `states`: for each tradable state, a threshold multiplier, a size multiplier, and whether it may buy or sell. `calm.thresholdMult` is always 1. `manipulated` and `unknown` never trade and are not parameters.
  - `changes`: what differs from the parent version (`parentId`), as `{ param, from, to }`, with dotted names such as `states.thin.allowBuys`. `[]` on the baseline.
  - `status` is one of:
    - `candidate`: a cycle's winner, waiting for its shadow trial;
    - `shadow`: in its shadow trial;
    - `proposed`: passed its trial, and waits for the operator;
    - `active`;
    - `retired`: replaced by a newer version;
    - `rejected`: failed its trial, was rejected by the operator, or was in its trial or proposed when the active version was rolled back;
    - `rolled_back`: it was active, and an earlier version replaced it.
  - `explanation`: Claude's plain-language reason, at most about 120 words. It is a fixed template listing the changes when Claude was not available, and `null` on the baseline.
  - `reason`: why a version was rejected or rolled back, `null` otherwise: a version that moves to any other status loses it. A version the agent found still `active` at start, after a rollback to the active version was cut short, is `rolled_back` with `"reconciled at start: a rollback to <id> was cut short"`.
  - `evidence`: what the learner measured. Its fields vary, and any can be `null` (all are on the baseline). The scores are in percent of capital over one recorded day: return, less the worst drawdown, less a small penalty for straying from `targetTokenPct`. Every version starts each day from the same position (the capital split at the active version's `targetTokenPct`), and a shadow trial from the balances of the row it is compared against, so a different target is reached only by trading.
    - `replay`: the version's mean scores on recorded markets. The replay sizes trades without the depth cap, even with `SIZE_TO_DEPTH=true`, and keeps its own impact model: on a small pool its trades are larger than the live agent's. There the replay does not fit its sizes, reads the market `thin` and has most proposals refused by `price_impact`, so its evidence is unrepresentative: keep `LEARN_AUTO_ALLOWED=false` on such a pool.
      - `training` covers the days it was searched on. `validation` covers held-out days: `winPct` is the share of those days on which it beat the version it was measured against. `baseline` is that version, on the same days.
      - Each has `n` days and `breached`, the number of days on which the drawdown limit would have killed it.
      - `segments` lists each day's score. It appears only here and in [`GET /api/strategy/versions/:id`](#get-apistrategyversionsid); a list of versions leaves it out.
      - `ownGateOpen`: whether this token had enough recorded days (`LEARN_OWN_MIN_DAYS`) for its own days to be a test of their own.
    - `stress`: the same scores under three stress scenarios: `thin` (half the liquidity), `selloff` (a 30% drop) and `abnormal` (wash trading and sandwiches). They are given for this version (`candidate`) and for the one it was measured against (`baseline`).
    - `own`: the score on this token's own days, when there were enough.
    - `shadow`: the shadow trial. It compares the shadow's paper portfolio with the agent's row (`main`, traded in `mode`) over the trial's hours.
      - Each side has `returnPct`, `maxDrawdownPct`, `inventoryDevPct`, `score`, `fills`, and whether it `breached` a loss limit. `maxDrawdownPct` is the worst fall from the running peak in percent of the starting capital, as in the replay's scores; `breached` uses the drawdown limit's own measure, the fall in percent of the peak.
      - `points` is how many snapshot marks valued them, and `agentTrial` is the agent's own running measure of the shadow.
      - `pass` says how it ended, with a `reason` when it failed, or a `note` (for example, a trial with no trades on either side passes on the replay evidence alone).
    - `probation`: set once a probation is judged, in the same shape. Here `shadow` is the previous version and `main` this one. When no snapshot marked its hours, it passes with `unjudged: true` and a `note`. When it calls for a rollback that the agent would refuse for every version it could name (see `probation` below), it has `noTarget: true` and a `note` saying why, and no rollback is queued. That comparison stands for the probation: it is not run or written again, and once the agent accepts a version (its ranges were widened), the rollback it called for is queued.
- `shadow`: the version running beside the active one, on paper with its own portfolio, or `null`.
  - `kind` is `"trial"` or `"probation"`. A `"trial"` is a candidate being tested for `LEARN_SHADOW_HOURS`. A `"probation"` is the version that was just replaced, kept running for `LEARN_PROBATION_HOURS` after an activation.
  - `version` is `null` if that version's document is missing.
  - `endsAt` and `hoursLeft` say when the trial or probation is due to be judged. The learner judges it on its next check after that. Without a running learner, a trial or probation simply continues.
- `probation`: set for the hours after an activation, and `null` otherwise.
  - The agent rolls back by itself when the daily-loss pause or the drawdown kill trips during it. It goes back to `previousId`, or to `v1.0` when `previousId` fails the agent's ranges (a `LEARN_RANGE_*` narrowed during the probation; `v1.0` always passes them).
  - The learner rolls back at its end when the previous version did better by more than `LEARN_ROLLBACK_MARGIN`. It names a version the agent accepts, judged by the agent's own ranges: `previousId`, else `v1.0`. When the agent would accept neither, it queues nothing (see `evidence.probation.noTarget`) and the probation goes on until the operator acts.
- `rollbackDue`: set when a loss limit tripped during probation and the agent's own rollback has not been applied yet, for example `{"reason": "loss_limit: daily_loss on the paper row", "at": "2026-12-01T11:59:55.000Z"}`. The agent applies it on its next tick, and tries again on each later tick if that fails. Until then the agent does not trade, the shadow does not decide, and a probation pass or an approval is rejected (`"rollback_due"`). If the rollback is refused (and, when `previousId` failed the agent's ranges, the one to `v1.0` too), the agent drops it with an error in its log; the pause or kill that made it due still holds. `null` otherwise.
- `proposed`: a version that passed its trial and waits for the operator (`POST /api/operator/strategy/approve`), or `null`. In auto mode the learner activates it without waiting, unless it switches a side back on for a state, or a stored runtime limit is corrupt (the agent's `limits_corrupt` pause: it waits until the limits are valid).
- `auto`: auto mode's two keys, as in `GET /api/status` → `switches.learning`.
  - A version is activated without the operator only when both are on (`live`).
  - Even then, a version that switches buying or selling back on for a state waits for the operator.
  - A version never turns live trading on.

Answers `503 no_data` until the agent has started once with versions.

### `GET /api/strategy/versions?limit=&before=`

Every version, newest first, paged by `seq`. Each item is a version as in `active` above, except that `evidence` leaves out the per-day `segments` lists.

```json
{
  "items": [
    {
      "id": "v1.3",
      "label": "v1.3",
      "seq": 4,
      "parentId": "v1.2",
      "source": "learned",
      "status": "rejected",
      "statusAt": "2026-12-04T09:01:00.000Z",
      "createdAt": "2026-12-03T08:35:00.000Z",
      "activatedAt": null,
      "retiredAt": null,
      "cycleId": "c9",
      "params": {
        "edgeBps": 80,
        "refHalflifeMin": 20,
        "targetTokenPct": 50,
        "sizeScale": 1,
        "volHigh": 0.03,
        "thinImpactBps": 100,
        "trendPct": 10,
        "states": {
          "calm": {"thresholdMult": 1, "sizeMult": 1, "allowBuys": true, "allowSells": true},
          "trending_up": {"thresholdMult": 1.25, "sizeMult": 0.75, "allowBuys": true, "allowSells": true},
          "trending_down": {"thresholdMult": 1.5, "sizeMult": 0.5, "allowBuys": false, "allowSells": true},
          "thin": {"thresholdMult": 1.5, "sizeMult": 0.5, "allowBuys": false, "allowSells": true},
          "volatile": {"thresholdMult": 2, "sizeMult": 0.3, "allowBuys": true, "allowSells": true}
        }
      },
      "changes": [{"param": "refHalflifeMin", "from": 30, "to": 20}],
      "explanation": "A shorter half-life lets the reference price follow the market sooner, so fewer trades lean against a move.",
      "reason": "shadow scored -0.62 against paper 0.80 (tolerance 0.25)",
      "evidence": {
        "replay": {
          "training": {"n": 120, "score": 0.31, "breached": 0},
          "validation": {"n": 30, "score": 0.24, "breached": 0, "winPct": 57},
          "baseline": {"n": 30, "score": 0.12, "breached": 0},
          "ownGateOpen": false
        },
        "stress": {
          "candidate": {"thin": {"n": 30, "score": 0.1, "breached": 0}, "selloff": {"n": 30, "score": 0.03, "breached": 0}, "abnormal": {"n": 30, "score": 0.05, "breached": 0}},
          "baseline": {"thin": {"n": 30, "score": 0.05, "breached": 0}, "selloff": {"n": 30, "score": 0.02, "breached": 0}, "abnormal": {"n": 30, "score": 0.04, "breached": 0}}
        },
        "own": null,
        "shadow": {
          "mode": "paper",
          "from": "2026-12-03T09:00:00.000Z",
          "to": "2026-12-04T09:00:00.000Z",
          "points": 17280,
          "shadow": {"returnPct": -0.4, "maxDrawdownPct": 0.2, "inventoryDevPct": 1.1, "breached": false, "score": -0.62, "fills": 9},
          "main": {"returnPct": 1.7, "maxDrawdownPct": 0.86, "inventoryDevPct": 2, "breached": false, "score": 0.8, "fills": 11},
          "agentTrial": {"returnPct": -0.38, "maxDrawdownPct": 0.2, "inventoryDevPct": 1.1, "breaches": []},
          "noTrades": false,
          "pass": false,
          "reason": "shadow scored -0.62 against paper 0.80 (tolerance 0.25)"
        }
      }
    }
  ],
  "next": 4
}
```

- **Labels.** `v1.0` is the baseline. Each version the learner writes takes the next number, so a rejected candidate leaves a gap among the versions that were active. A rollback activates an existing version again and creates nothing.
- `reason` says why a version was rejected or rolled back (`null` otherwise, and cleared when a version moves to any other status). It is cleaned like any stored text.

### `GET /api/strategy/versions/:id`

One version, as an item above, with its whole `evidence`, per-day `segments` included. It answers `404 not_found` when there is no such version, or when `:id` is not of the form `v1.<number>`.

```json
{
  "id": "v1.1",
  "label": "v1.1",
  "seq": 2,
  "parentId": "v1.0",
  "source": "learned",
  "status": "retired",
  "statusAt": "2026-12-01T06:00:00.000Z",
  "createdAt": "2026-11-26T12:35:00.000Z",
  "activatedAt": "2026-11-27T14:00:00.000Z",
  "retiredAt": "2026-12-01T06:00:00.000Z",
  "cycleId": "c2",
  "params": {
    "edgeBps": 80,
    "refHalflifeMin": 30,
    "targetTokenPct": 50,
    "sizeScale": 1,
    "volHigh": 0.03,
    "thinImpactBps": 100,
    "trendPct": 10,
    "states": {
      "calm": {"thresholdMult": 1, "sizeMult": 1, "allowBuys": true, "allowSells": true},
      "trending_up": {"thresholdMult": 1.25, "sizeMult": 0.75, "allowBuys": true, "allowSells": true},
      "trending_down": {"thresholdMult": 1.5, "sizeMult": 0.5, "allowBuys": false, "allowSells": true},
      "thin": {"thresholdMult": 1.5, "sizeMult": 0.5, "allowBuys": true, "allowSells": true},
      "volatile": {"thresholdMult": 2, "sizeMult": 0.5, "allowBuys": true, "allowSells": true}
    }
  },
  "changes": [{"param": "edgeBps", "from": 50, "to": 80}],
  "explanation": "The edge was too tight: fills right after a buy lost money. A wider edge waits for a bigger gap.",
  "reason": null,
  "evidence": {
    "replay": {
      "training": {"n": 120, "score": 0.42, "breached": 0},
      "validation": {
        "n": 30, "score": 0.35, "breached": 0, "winPct": 62,
        "segments": [
          {"id": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091:2026-11-20", "poolId": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091", "weight": 3, "score": 0.4, "breached": false}
        ]
      },
      "baseline": {
        "n": 30, "score": 0.12, "breached": 0,
        "segments": [
          {"id": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091:2026-11-20", "poolId": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091", "weight": 3, "score": 0.1, "breached": false}
        ]
      },
      "ownGateOpen": false
    },
    "stress": {
      "candidate": {"thin": {"n": 30, "score": 0.21, "breached": 0}, "selloff": {"n": 30, "score": 0.14, "breached": 0}, "abnormal": {"n": 30, "score": 0.19, "breached": 0}},
      "baseline": {"thin": {"n": 30, "score": 0.05, "breached": 0}, "selloff": {"n": 30, "score": 0.02, "breached": 0}, "abnormal": {"n": 30, "score": 0.04, "breached": 0}}
    },
    "own": null,
    "shadow": {
      "mode": "paper",
      "from": "2026-11-26T12:36:00.000Z",
      "to": "2026-11-27T12:36:00.000Z",
      "points": 17280,
      "shadow": {"returnPct": 0.4, "maxDrawdownPct": 0.8, "inventoryDevPct": 3.1, "breached": false, "score": 0.9, "fills": 14},
      "main": {"returnPct": 0.3, "maxDrawdownPct": 0.9, "inventoryDevPct": 2.2, "breached": false, "score": 0.8, "fills": 12},
      "agentTrial": {"returnPct": 0.41, "maxDrawdownPct": 0.8, "inventoryDevPct": 3.1, "breaches": []},
      "noTrades": false,
      "pass": true
    },
    "probation": {
      "mode": "paper",
      "from": "2026-11-27T14:00:00.000Z",
      "to": "2026-11-29T14:00:00.000Z",
      "points": 34560,
      "shadow": {"returnPct": 0.2, "maxDrawdownPct": 0.7, "inventoryDevPct": 2.9, "breached": false, "score": 0.44, "fills": 21},
      "main": {"returnPct": 0.6, "maxDrawdownPct": 0.5, "inventoryDevPct": 3, "breached": false, "score": 0.98, "fills": 19},
      "agentTrial": {"returnPct": 0.2, "maxDrawdownPct": 0.7, "inventoryDevPct": 2.9, "breaches": []},
      "noTrades": false,
      "pass": true
    }
  }
}
```

### `GET /api/learning?limit=&before=`

The learner's cycles, newest first, paged by `seq`. A cycle collects history, measures the agent's results, searches for changes, asks Claude, replays every candidate on recorded markets (with stress scenarios), and starts a shadow trial for the winner.

```json
{
  "items": [
    {
      "id": "c2",
      "seq": 2,
      "trigger": "operator",
      "status": "finished",
      "startedAt": "2026-11-26T12:00:00.000Z",
      "finishedAt": "2026-11-26T12:35:00.000Z",
      "baselineId": "v1.0",
      "outcome": "shadow_queued",
      "steps": {
        "collect": {
          "status": "done",
          "at": "2026-11-26T12:09:00.000Z",
          "result": {
            "toBlock": 11168720, "nowSec": 1795694400, "fromSec": 1793102400, "antiSnipeUntilSec": 1793001200,
            "antiSnipe": {"0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091": 1793001200},
            "launches": {"added": 3, "cursor": 11168720}, "corpus": 8, "corpusTokens": 8, "corpusSwaps": 120000, "corpusGaps": [],
            "ownSwaps": 40, "ownFilled": 40, "pruned": 0, "gaps": []
          },
          "error": null
        },
        "measure": {"status": "done", "at": "2026-11-26T12:10:00.000Z", "result": {"fills": {"paper": 14, "live": 0, "shadow": 0}}, "error": null},
        "search": {
          "status": "done",
          "at": "2026-11-26T12:24:00.000Z",
          "result": {
            "segments": {"tokens": 8, "own": 2, "training": 120, "validation": 30, "skipped": [], "dropped": []},
            "baseline": {"n": 120, "score": 0.12, "breached": 0},
            "top": ["s7", "s3", "s12"]
          },
          "error": null
        },
        "research": {"status": "done", "at": "2026-11-26T12:25:00.000Z", "result": {"candidates": 1, "dropped": 1}, "error": null},
        "validate": {
          "status": "done",
          "at": "2026-11-26T12:33:00.000Z",
          "result": {
            "evaluated": 4, "ownGateOpen": false, "modelErrorRefused": false, "winner": "s7",
            "baseline": {"validation": {"n": 30, "score": 0.12, "breached": 0}, "stress": {"thin": {"n": 30, "score": 0.05, "breached": 0}, "selloff": {"n": 30, "score": 0.02, "breached": 0}, "abnormal": {"n": 30, "score": 0.04, "breached": 0}}, "own": null}
          },
          "error": null
        },
        "explain": {"status": "done", "at": "2026-11-26T12:34:00.000Z", "result": {"source": "claude"}, "error": null},
        "shadow": {"status": "done", "at": "2026-11-26T12:35:00.000Z", "result": {"versionId": "v1.1", "commandId": 7, "queued": true}, "error": null}
      },
      "measurement": {
        "paper": {
          "fills": 14,
          "markouts": {"m1": 1.2, "m5": 0.4, "m30": -0.3},
          "adverse": {"share": 0.43, "meanM5": 0.4, "byState": {"calm": {"n": 9, "share": 0.4, "meanM5": 0.5}}},
          "costBps": 4.1,
          "pnlByState": {"calm": {"buy": {"n": 8, "volumeQuote": 331.1, "edgeQuote": -0.14, "m30Quote": -0.02}}},
          "outcomes": {"paper_filled": 14, "wait": 4210, "blocked": 36},
          "blockedBy": {"price_impact": 20, "min_trade_gap": 16}
        },
        "live": {"fills": 0, "markouts": {"m1": null, "m5": null, "m30": null}, "adverse": {"share": null, "meanM5": null, "byState": {}}, "costBps": null, "pnlByState": {}, "outcomes": {}, "blockedBy": {}},
        "shadow": {"fills": 0, "markouts": {"m1": null, "m5": null, "m30": null}, "adverse": {"share": null, "meanM5": null, "byState": {}}, "costBps": null, "pnlByState": {}, "outcomes": {}, "blockedBy": {}}
      },
      "trackRecord": {
        "byState": {"calm": {"n": 31, "confirmedPct": 80.6, "meanVol": 0.0041, "meanChangePct": -0.12, "pnlQuote": 0.31}},
        "from": "2026-11-19T12:00:00.000Z",
        "to": "2026-11-26T12:00:00.000Z"
      },
      "modelError": {"n": 20, "medianBps": 3.1, "p90Bps": 9.8, "refused": false},
      "candidates": [
        {
          "id": "s7",
          "source": "search",
          "changes": [{"param": "edgeBps", "from": 50, "to": 62.5}],
          "dropped": [],
          "hypothesis": null,
          "expected": null,
          "training": {"n": 120, "score": 0.42, "breached": 0},
          "validation": {"n": 30, "score": 0.35, "breached": 0, "winPct": 62},
          "stress": {"thin": {"n": 30, "score": 0.21, "breached": 0}, "selloff": {"n": 30, "score": 0.14, "breached": 0}, "abnormal": {"n": 30, "score": 0.19, "breached": 0}},
          "own": null,
          "pass": true,
          "reasons": []
        },
        {
          "id": "claude-1",
          "source": "claude",
          "changes": [{"param": "states.thin.allowBuys", "from": true, "to": false}],
          "dropped": [{"param": "edgeBps", "value": 900, "reason": "duplicate_param"}],
          "hypothesis": "Buys in thin books lose to adverse flow.",
          "expected": "a lower cost",
          "training": null,
          "validation": {"n": 30, "score": 0.2, "breached": 0, "winPct": 40},
          "stress": {"thin": {"n": 30, "score": -0.3, "breached": 0}, "selloff": {"n": 30, "score": 0.14, "breached": 0}, "abnormal": {"n": 30, "score": 0.19, "breached": 0}},
          "own": null,
          "pass": false,
          "reasons": ["min_gain", "win_share", "stress_thin_score"]
        }
      ],
      "research": {
        "diagnosis": ["Fills right after a buy lose within five minutes: the 5-minute markout is negative on 43% of fills.", "The calm state made 0.31 over 31 reads."],
        "hypotheses": [
          {
            "id": "claude-1",
            "hypothesis": "Buys in thin books lose to adverse flow.",
            "expected": "a lower cost",
            "applied": [{"param": "states.thin.allowBuys", "from": true, "to": false}],
            "dropped": [{"param": "edgeBps", "value": 900, "reason": "duplicate_param"}]
          }
        ],
        "note": "Watch the thin state next time.",
        "error": null,
        "costUsd": 0.21
      },
      "winner": {"versionId": "v1.1", "candidateId": "s7"},
      "explanation": "The edge was too tight. A wider one waits for a bigger gap.",
      "costUsd": 0.21
    }
  ],
  "next": 2
}
```

- `status`: `"running"`, `"finished"`, `"failed"` or `"abandoned"`. A learner that stops mid-cycle resumes it at its first unfinished step, unless the cycle is older than `LEARN_EVERY_HOURS`; then it is abandoned and a new one starts.
- `trigger`: `"schedule"`, or `"operator"` ([`POST /api/operator/learning/run`](#post-apioperatorlearningrun)).
- `baselineId`: the version the cycle measured candidates against (the one active when it started).
- `outcome` is one of:
  - `"shadow_queued"`: the winner was written as a version and its shadow trial asked for;
  - `"winner_pending"`: there was a winner, but another version was in its trial, proposed or on probation, so it was only recorded;
  - `"no_winner"`;
  - `"model_error"`: the replay's price model was too far from the agent's own paper fills, so nothing was proposed;
  - `"limits_corrupt"`: a stored runtime limit was not a valid number (the agent's `limits_corrupt` pause), so the cycle stopped before its next step, which is marked failed with the limits in its `error`. The `status` is `"failed"`, and the learner tries again an hour later;
  - `"failed"`;
  - `"abandoned"`.

  It is `null` while the cycle runs.
- `steps`: one entry per step, in order, or `null` for a step not reached yet. Each has a `status` (`"done"`, `"failed"` or `"skipped"`), the step's `result` and its `error`.
  - `research` and `explain` degrade instead of failing the cycle: without the research the numeric candidates go on alone, and without the explanation a fixed template lists the changes.
  - `collect.result.gaps` lists what could not be read this time; the cycle goes on with what is stored.
  - The validate step's per-day scores are not served here; the winner's version has its own (see `evidence`).
- `measurement`: the agent's own results for `paper`, `live` and `shadow`, as [`GET /api/performance`](#get-apiperformancemode) shows them, over the cycle's window.
- `trackRecord`: how Claude's earlier market reads turned out, per state, over `from` to `to` (see [`GET /api/intel/track-record`](#get-apiinteltrack-record)).
- `modelError`: how far the replay's price model was from the agent's own paper fills: the median and 90th-percentile gap in bps over `n` fills. `refused` is true when the median was over `LEARN_MAX_MODEL_ERROR_BPS` with at least 20 fills.
- `candidates`: every candidate tried.
  - `source` is `"search"` (the numeric search) or `"claude"` (Claude's proposals; `hypothesis` and `expected` are Claude's words, `null` for the search's).
  - `changes`: the parameters it moves, as `{ param, from, to }`. A change Claude asked for beyond the step limit or the range carries `clamped: true` and `clampedFrom`.
  - `dropped`: changes Claude asked for that were refused, each with its reason.
  - `training`, `validation` and `stress` are mean replay scores as in a version's `evidence` (`null` when not reached; a Claude candidate's `training` is always `null`: only the search's candidates are ranked on the training days), and `own` is the score on this token's own days.
  - `pass` is `null` while undecided. `reasons` lists the rules a candidate failed: `training_rank` (not in the search's best 3), `min_gain`, `win_share`, `stress_<kind>_score`, `stress_<kind>_breaches`, `own_token`, `model_error`, `no_validation` or `no_validation_segments`.
- `research`: Claude's diagnosis sentences, its proposals as made (`applied` are the changes that survived the clamp), a `note` it left for the next cycle, an `error` when the call failed, and its cost. `null` when there was no call.
- `winner`: the candidate that won and the version it became (`versionId` is `null` when it was only recorded), or `null`.
- `explanation`: Claude's text for the winner, or the template.
- `costUsd`: what the cycle's Claude calls cost. A call that timed out is counted at an upper bound (its whole input at the input price, plus its whole output allowance), since it may still have been billed in full.
- Claude's text and the error texts are cleaned like any stored text (see Conventions). Claude's `explanation`, `hypothesis`, `expected` and `research` text keep up to 1000 characters.

### `GET /api/learning/latest`

The latest finished cycle, and the cycle running now.

```json
{
  "cycle": {
    "id": "c2",
    "seq": 2,
    "trigger": "operator",
    "status": "finished",
    "startedAt": "2026-11-26T12:00:00.000Z",
    "finishedAt": "2026-11-26T12:35:00.000Z",
    "baselineId": "v1.0",
    "outcome": "shadow_queued",
    "steps": {
      "collect": {"status": "done", "at": "2026-11-26T12:09:00.000Z", "result": {"corpusTokens": 8, "corpusSwaps": 120000, "gaps": []}, "error": null},
      "measure": {"status": "done", "at": "2026-11-26T12:10:00.000Z", "result": {"fills": {"paper": 14, "live": 0, "shadow": 0}}, "error": null},
      "search": {"status": "done", "at": "2026-11-26T12:24:00.000Z", "result": {"top": ["s7", "s3", "s12"]}, "error": null},
      "research": {"status": "done", "at": "2026-11-26T12:25:00.000Z", "result": {"candidates": 1, "dropped": 1}, "error": null},
      "validate": {"status": "done", "at": "2026-11-26T12:33:00.000Z", "result": {"evaluated": 4, "winner": "s7"}, "error": null},
      "explain": {"status": "done", "at": "2026-11-26T12:34:00.000Z", "result": {"source": "claude"}, "error": null},
      "shadow": {"status": "done", "at": "2026-11-26T12:35:00.000Z", "result": {"versionId": "v1.1", "commandId": 7, "queued": true}, "error": null}
    },
    "measurement": {"paper": {"fills": 14, "costBps": 4.1}, "live": {"fills": 0, "costBps": null}, "shadow": {"fills": 0, "costBps": null}},
    "trackRecord": {"byState": {"calm": {"n": 31, "confirmedPct": 80.6, "meanVol": 0.0041, "meanChangePct": -0.12, "pnlQuote": 0.31}}, "from": "2026-11-19T12:00:00.000Z", "to": "2026-11-26T12:00:00.000Z"},
    "modelError": {"n": 20, "medianBps": 3.1, "p90Bps": 9.8, "refused": false},
    "candidates": [],
    "research": {"diagnosis": ["Fills right after a buy lose within five minutes."], "hypotheses": [], "note": null, "error": null, "costUsd": 0.21},
    "winner": {"versionId": "v1.1", "candidateId": "s7"},
    "explanation": "The edge was too tight. A wider one waits for a bigger gap.",
    "costUsd": 0.21
  },
  "running": null
}
```

- `cycle` and `running` are cycles as in the list above. `running` is `null` when no cycle is running, and before the first cycle both are `null`. A failed or abandoned cycle is not `cycle`: see the list.
- The example shortens the step results and the measurement, and omits the candidates; a real answer has them in full.

### `GET /api/performance?mode=`

How the agent's own fills and decisions did over the last `LEARN_WINDOW_DAYS` days (`windowDays`). `mode` is `paper`, `live` or `shadow`, and defaults to the current mode. With nothing measured it answers `0` fills and `null` means, never a 503. Each mode's answer is kept for 60 seconds: a repeat within that time gets the same answer, including the `from` and `to` it was measured with.

```json
{
  "mode": "paper",
  "windowDays": 30,
  "from": "2026-11-01T12:00:00.000Z",
  "to": "2026-12-01T12:00:00.000Z",
  "fills": 14,
  "markouts": {"m1": 1.2, "m5": 0.4, "m30": -0.3},
  "adverse": {"share": 0.43, "meanM5": 0.4, "byState": {"calm": {"n": 9, "share": 0.4, "meanM5": 0.5}}},
  "costBps": 4.1,
  "pnlByState": {
    "calm": {
      "buy": {"n": 8, "volumeQuote": 331.1, "edgeQuote": -0.14, "m30Quote": -0.02},
      "sell": {"n": 6, "volumeQuote": 240.2, "edgeQuote": -0.09, "m30Quote": 0.05}
    }
  },
  "outcomes": {"paper_filled": 14, "wait": 4210, "blocked": 36},
  "blockedBy": {"price_impact": 20, "min_trade_gap": 16}
}
```

- `fills`: filled trades in the window (by their `blockTime`).
- `markouts`: the mean move of the pool's price 1, 5 and 30 minutes after a fill, in bps, positive when good for us. Only fills whose markouts the learner has written count (see `GET /api/trades` → `markouts`).
- `adverse`: the share of those fills whose 5-minute markout is negative (0 to 1), and the mean 5-minute markout, overall and per market state.
- `costBps`: the mean execution cost against the decision's mid, fee and impact included.
- `pnlByState`: per market state of the decision, and per side, the fills (`n`), their volume in the quote asset, the edge they captured against the mid (`edgeQuote`, the negative of their cost, in quote), and the value of their 30-minute markouts (`m30Quote`, in quote). Realized P&L per fill is not stored, so these two stand for it.
- `outcomes`: decisions in the window by outcome. `blockedBy`: blocked decisions by the check that stopped them (see [Risk checks](#risk-checks)).
- `shadow` covers every shadow trial in the window: each trial's decisions and trades carry its `versionId` (`GET /api/trades?mode=shadow`).
- Paper results leave out our own price impact on later trades (see `paper_bias` in `GET /api/status`).

### `GET /api/intel/track-record`

How Claude's market reads turned out, per state, as the latest finished learning cycle measured them. This is the same table Claude is shown, to calibrate its confidence.

```json
{
  "cycleId": "c2",
  "at": "2026-11-26T12:35:00.000Z",
  "from": "2026-11-19T12:00:00.000Z",
  "to": "2026-11-26T12:00:00.000Z",
  "byState": {
    "calm": {"n": 31, "confirmedPct": 80.6, "meanVol": 0.0041, "meanChangePct": -0.12, "pnlQuote": 0.31},
    "volatile": {"n": 4, "confirmedPct": 50, "meanVol": 0.021, "meanChangePct": -1.4, "pnlQuote": -0.05}
  }
}
```

- `at` is when that cycle finished; `from` and `to` are the window it measured (at most 7 days).
- For each state Claude stated, `n` is the number of reads. `confirmedPct` is the share of those confirmed: the rules reached Claude's state, or a more careful one, on at least a third of the next 30 minutes' ticks.
- `meanVol` and `meanChangePct` are the mean 15-minute volatility and 1-hour price change, 30 minutes after a read.
- `pnlQuote` is the realized P&L of the paper and live sells made while that state was in force.
- Before the first cycle, `cycleId`, `at`, `from` and `to` are `null`, and `byState` is `{}`.

---

## Live updates: `GET /api/stream`

A [Server-Sent Events](https://html.spec.whatwg.org/multipage/server-sent-events.html) stream (`content-type: text/event-stream`). Each event is one frame:

```
id: 1042
event: trade
data: {"id":1,"mode":"paper","side":"buy",…}

```

- `id` is the event's sequence number. It always increases.
- `event` is the type.
- `data` is one line of JSON: **the same object the matching REST route returns for one item.**

The stream also sends:
- a `retry: 3000` line first;
- a comment line (`: keep-alive`) every 15 seconds.

**Caps.** Each open stream costs the server a database read a second, so streams are capped: `SSE_MAX_PER_IP` per client address (default 5) and `SSE_MAX_STREAMS` in all (default 200). One more is answered at once with `429`, a JSON error `{"error": {"code": "too_many_streams", "message": "…"}}` and a `retry-after` header, never an event stream. The browser's `EventSource` does not retry after a `429`: its `onerror` fires with `readyState` `CLOSED`, so reconnect yourself after `retry-after` seconds. Share one `EventSource` per page.

**Resuming.** A client that reconnects with the `Last-Event-ID` header gets every event after that `id`. The browser's `EventSource` sends that header by itself. A client that cannot send headers may pass `?lastEventId=` instead. Events are kept for a day: when none is kept any more, every `Last-Event-ID` reads as 0, and the stream starts with the next event written.

Events are kept for a day. If an event with a lower `id` is not in the database yet when a later one is, the stream holds for it, up to 5 seconds, so that `id`s arrive in order; it then moves on and the missing one is skipped. Without either, a client starts at the newest event and gets only what happens after it connects.

A `Last-Event-ID` newer than the newest event (the counter was reset, or the id is wrong) is treated as the newest event: the stream carries on from there and does not stay silent. A new client that starts at the newest event also watches the 20 `id`s below it for 5 seconds, and sends one that appears late, so a lower `id` is not lost to a client that connected just before it was written.

**Slow clients.** If the connection stops taking data (the server's write buffer is full), the stream writes nothing more to it, keep-alives included, until it drains; nothing is lost, it resumes from the same `id`. A client that stays undrained for 30 seconds is disconnected, and can reconnect with `Last-Event-ID`.

```js
const es = new EventSource('https://elymm.example/api/stream');
es.addEventListener('tick', (e) => showMarket(JSON.parse(e.data)));
es.addEventListener('trade', (e) => addTrade(JSON.parse(e.data)));
es.addEventListener('status', (e) => showStatus(JSON.parse(e.data)));
es.addEventListener('learning', () => reloadStrategy()); // then GET /api/strategy
```

| `event` | When | `data` is |
| --- | --- | --- |
| `tick` | every tick (about every 5 s) | a `GET /api/market` object |
| `decision` | a decision is written or settled | one `GET /api/decisions` item |
| `trade` | a trade is written or settled | one `GET /api/trades` item |
| `anomaly` | a new anomaly | one `GET /api/anomalies` item |
| `intel` | every Claude read, including failed ones | one `GET /api/intel` item |
| `funding` | a funding cycle ends, fails, is left waiting on a send, or is abandoned | one `GET /api/funding` item |
| `status` | at agent start, on each operator command, when the agent pauses, kills or is barred by itself, when a resume re-baselines a limit, when the stored limits are re-clamped at start or one is found corrupt, when a pending live trade becomes stuck, and when a held send stays in a block with no receipt (`send_stuck`) | a `GET /api/status` object plus `command` and `reason` |
| `support` | support mode's start is fixed, or it turns off (by an operator, by itself, or with a kill) | a `GET /api/status` → `support` object |
| `learning` | a learning cycle finishes, a shadow trial starts, a version is proposed, activated, rejected or rolled back, or a probation passes | `{ reason, versionId, cycleId, detail }` (below) |
| `burn_sent` | a live burn is sent | one `GET /api/burns` item |
| `burn_confirmed` | a live burn is confirmed from its receipt, or a paper burn is taken at its fill | one `GET /api/burns` item |
| `burn_failed` | a live burn fails, is refused or is dropped (`status` says which) | one `GET /api/burns` item |
| `module_a` | with `A_SCORES=true`, each closed chain minute the agent scored, or failed to score (`outcome` says which) | one `GET /api/module-a/evaluations` item |

In a `tick` event, `depth` is that tick's probe, or `null` on a tick that did not probe. `GET /api/market` always shows the latest probe.

In a `status` event:
- `command` is the operator command that caused it, `{ id, type, status, result }`, or `null`;
- `reason` is set when the agent caused it:
  - `"started"`: the agent started;
  - `"risk"`: the daily-loss limit paused it, or the drawdown limit killed it;
  - `"barred"`: the send RPC barred the account (Montra's no longer does), a pause for an hour;
  - `"claude_pause"`: Claude suggested a pause;
  - `"rebaseline"`: a resume re-baselined a limit. `command.result` carries `rebaselined` (see [`POST /api/operator/resume`](#post-apioperatorresume));
  - `"limits_clamped"`: at start, stored limits were brought within this deployment's ceilings and floors, or a missing one was filled (`GET /api/limits` shows the values);
  - `"limits_corrupt"`: at start, a stored limit was not a valid number. It is left as it is, and the agent pauses trading (`pauses` → `"limits_corrupt"`) until a `PUT /api/operator/limits` sets it;
  - `"recipient_is_trading"`: the pool's fee recipient became the trading wallet, and the agent killed itself;
  - `"support"`: support mode's start was fixed at a valuation, or it turned itself off (`support.offReason` says why). The agent sends the `support` event just before this status. An operator's `on: false` or `kill` shows as the command instead, with no `reason`;
  - `"module_b"`: Module B's mode or its RISK group changed, the agent's first one after a start included (`moduleB` shows the new one);
  - `"trade_stuck"`: a pending live trade's fill could not be read after 10 tries (the matching `trade` event has `stuck: true`);
  - `"send_stuck"`: a send the node returns in a block, 10 times, but never with its receipt, that the agent cannot settle by itself (a funding send, or a swap whose `Swap` log is not there either). Nothing new is sent until it settles; it settles by its receipt once the read RPC (`READ_RPC_URL`, or `MONTRA_RPC_URL` when that is blank: the agent's log names it) points at a node that returns it. Sent once per send.

In a `learning` event, `reason` is one of:
- `"cycle_finished"`: a cycle ended. `cycleId` names it and `detail` is its `outcome`, a string such as `"no_winner"`; `versionId` is the version it wrote, when it wrote one;
- `"shadow_started"`: a candidate began its shadow trial (`versionId`);
- `"proposed"`: a version passed its trial and waits for approval (`versionId`);
- `"activated"`: a version became active and its probation began (`versionId`; `detail` is `{ previousId, probationUntil, by }`);
- `"rejected"`: a version was rejected (`versionId`; `detail` is `{ reason }`);
- `"rolled_back"`: an earlier version is active again (`versionId` is the one now active; `detail` is `{ fromId, reason, by, rejected }`; `rejected` lists the versions the rollback rejected: the candidate in its shadow trial, if any, then every proposed version, oldest first, `[]` when none). The agent's own rollback has a `reason` that names the trip, such as `"loss_limit: daily_loss on the paper row"`;
- `"probation_passed"`: a probation ended without a rollback (`versionId`; `detail` is `{ previousId }`, plus a `note` such as `"unjudged: no marks in the window"` when there was nothing to judge it on).

`by` says who acted: `"operator"`, `"learner"`, `"agent"` (its own rollback) or `"unknown"`; never a key's fingerprint. `versionId`, `cycleId` and `detail` are `null` when they do not apply. Re-read `GET /api/strategy` when one arrives.

Examples of `data`, one per type:

`status`

```json
{
  "version": "0.1.0",
  "mode": "paper",
  "switches": {
    "swaps": {"env": false, "runtime": false, "live": false},
    "funding": {"env": false, "runtime": false, "live": false, "mode": "off"},
    "learning": {"env": false, "runtime": false, "live": false}
  },
  "strategy": {"active": "v1.2", "shadow": null, "probation": null},
  "paused": true,
  "pauses": [{"by": "operator", "reason": "maintenance", "until": null}],
  "killed": false,
  "kill": null,
  "depthSizing": {"on": false, "targetBps": null, "probeQuote": null, "buyCapQuote": null, "sellCapQuote": null},
  "moduleB": {"on": false, "mode": null, "group": null, "causes": null, "since": null, "tradeFrom": null, "baseline": null, "inputs": null},
  "moduleA": {"on": false, "id": null, "minute": null, "outcome": null, "reason": null, "verdict": null, "health": null, "timeframe": null, "mark": null, "young": null, "episode": null},
  "token": "0x7e57000000000000000000000000000000007e57",
  "pool": {
    "poolId": "0x6f1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d5e6f708192a3b4c5d6e7f8091",
    "hook": "0x1000000000000000000000000000000000000f08",
    "quote": "0x0000000000000000000000000000000000000000",
    "quoteIsNative": true,
    "quoteSymbol": "HYPE",
    "tokenSymbol": "TKN",
    "quoteDecimals": 18,
    "tokenDecimals": 18
  },
  "quoteSymbol": "HYPE",
  "tradingWallet": "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  "effectiveState": "calm",
  "intel": {"enabled": true, "model": "claude-opus-5-5"},
  "paper_bias": "Paper fills are priced on the real pool a few seconds after each decision, but they do not move it: paper results leave out our own price impact on later trades.",
  "agent": {"alive": true, "lastTickAt": "2026-12-01T11:59:58.000Z", "startedAt": "2026-12-01T11:00:00.000Z"},
  "command": {"id": 1, "type": "pause", "status": "applied", "result": {"paused": true}},
  "reason": null
}
```

`support`

```json
{"on": false, "since": "2026-12-01T09:00:00.000Z", "budgetPct": 10, "startQuote": 1000, "floorQuote": 900, "budgetLeftQuote": 0, "feesInQuote": 0, "offAt": "2026-12-01T11:40:00.000Z", "offReason": "budget_spent"}
```

`tick`

```json
{
  "at": "2026-12-01T12:00:00.000Z",
  "blockNumber": 11600000,
  "blockTime": 1796126400,
  "mid": 0.000985,
  "ref": 0.0009999,
  "d": -0.014901490149014885,
  "fee": {"totalPips": 2000, "buyPips": 2000, "totalPct": 0.2, "buyPct": 0.2},
  "antiSnipe": {"active": false, "until": null},
  "tick": -69078,
  "activeLiquidity": "1000000000000000000000000",
  "depth": null,
  "depthAt": null,
  "metrics": {
    "w5m": {
      "priceChangePct": -1.5,
      "volatility": 0.004,
      "trades": 2,
      "buyVolQuote": 149.7,
      "sellVolQuote": 150.3,
      "imbalance": -0.002,
      "uniqueTraders": 2,
      "topTraderShare": 0.501,
      "ourShare": 0,
      "poolVolQuote": 300,
      "ourVolQuote": 0
    },
    "w15m": {
      "priceChangePct": -1.5,
      "volatility": 0.004,
      "trades": 2,
      "buyVolQuote": 149.7,
      "sellVolQuote": 150.3,
      "imbalance": -0.002,
      "uniqueTraders": 2,
      "topTraderShare": 0.501,
      "ourShare": 0,
      "poolVolQuote": 300,
      "ourVolQuote": 0
    },
    "w1h": {
      "priceChangePct": -1.5,
      "volatility": 0.004,
      "trades": 2,
      "buyVolQuote": 149.7,
      "sellVolQuote": 150.3,
      "imbalance": -0.002,
      "uniqueTraders": 2,
      "topTraderShare": 0.501,
      "ourShare": 0,
      "poolVolQuote": 300,
      "ourVolQuote": 0
    },
    "w24h": {
      "priceChangePct": 2.1,
      "volatility": 0.004,
      "trades": 2,
      "buyVolQuote": 149.7,
      "sellVolQuote": 150.3,
      "imbalance": -0.002,
      "uniqueTraders": 2,
      "topTraderShare": 0.501,
      "ourShare": 0,
      "poolVolQuote": 300,
      "ourVolQuote": 0
    }
  },
  "state": {"rules": "calm", "effective": "calm", "source": "rules", "reasons": ["no rule fired"]},
  "valuation": {"mode": "paper", "capitalQuote": 999.98, "tokenValueShare": 0.0414, "unrealizedQuote": -0.08}
}
```

`decision` (one `GET /api/decisions` item, here with all 16 checks)

```json
{
  "id": 2,
  "at": "2026-12-01T11:59:55.000Z",
  "mode": "paper",
  "versionId": "v1.1",
  "blockNumber": 11599997,
  "mid": 0.000985,
  "ref": 0.0009999,
  "outcome": "paper_filled",
  "error": null,
  "tradeId": 1,
  "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
  "moduleB": null,
  "proposal": {
    "action": "buy",
    "reason": "d -1.49% beyond t 0.90%, skew -0.50",
    "state": "calm",
    "d": -0.0149,
    "t": 0.009,
    "amountIn": "41.388888888888888888",
    "amountInRaw": "41388888888888888888",
    "amountInQuote": 41.388888888888886,
    "expectedOut": "41936.425014203082236311",
    "expectedOutRaw": "41936425014203082236311",
    "minOut": "41726.742889132066825129",
    "minOutRaw": "41726742889132066825129",
    "impactBps": 0.41,
    "feePips": 2000,
    "blockNumber": 11599997,
    "blockTime": 1796126397
  },
  "checks": [
    {"ok": true, "code": "paused", "detail": "ok"},
    {"ok": true, "code": "stale_data", "detail": "ok"},
    {"ok": true, "code": "anti_snipe", "detail": "ok"},
    {"ok": true, "code": "opposite_side_gap", "detail": "ok"},
    {"ok": true, "code": "min_trade_gap", "detail": "ok"},
    {"ok": true, "code": "trades_per_hour", "detail": "ok"},
    {"ok": true, "code": "trade_size", "detail": "ok"},
    {"ok": true, "code": "price_impact", "detail": "ok"},
    {"ok": true, "code": "window_move", "detail": "ok"},
    {"ok": true, "code": "volume_share", "detail": "ok"},
    {"ok": true, "code": "net_buy", "detail": "ok"},
    {"ok": true, "code": "balance", "detail": "ok"},
    {"ok": true, "code": "daily_loss", "detail": "ok"},
    {"ok": true, "code": "drawdown", "detail": "ok"},
    {"ok": true, "code": "state", "detail": "ok"},
    {"ok": true, "code": "band_in_range", "detail": "ok"}
  ]
}
```

`trade`

```json
{
  "id": 1,
  "mode": "paper",
  "decisionId": 2,
  "versionId": "v1.1",
  "side": "buy",
  "status": "filled",
  "at": "2026-12-01T11:59:58.000Z",
  "blockNumber": 11600000,
  "blockTime": 1796126400,
  "txHash": null,
  "notSent": false,
  "amountIn": "41.388888888888888888",
  "amountInRaw": "41388888888888888888",
  "amountOut": "41936.425014203082236311",
  "amountOutRaw": "41936425014203082236311",
  "quote": "41.388888888888888888",
  "quoteRaw": "41388888888888888888",
  "token": "41936.425014203082236311",
  "tokenRaw": "41936425014203082236311",
  "price": 0.000986969,
  "expectedOut": "41936.425014203082236311",
  "expectedOutRaw": "41936425014203082236311",
  "minOut": "41726.742889132066825129",
  "minOutRaw": "41726742889132066825129",
  "slippageBps": 0,
  "impactBps": 0.41,
  "markouts": {"m1": 1.2, "m5": -0.4, "m30": 2.5},
  "costBps": 3.1,
  "fee": "0.082777777777777777",
  "feeRaw": "82777777777777777",
  "gasWei": "30000000000000",
  "gasHype": "0.00003",
  "stuck": false,
  "error": null,
  "settledBy": null
}
```

`anomaly`

```json
{
  "id": "6b0e376d3ec922e92ef0394e",
  "type": "round_trip",
  "severity": "warn",
  "key": "round_trip:t_ab3b6b9455:0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa9",
  "evidence": {
    "trader": "t_ab3b6b9455",
    "buyTx": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa8",
    "sellTx": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa9",
    "blocks": 2,
    "seconds": 3,
    "buyQuote": 10,
    "sellQuote": 10.1
  },
  "at": "2026-12-01T11:59:00.000Z",
  "expiresAt": "2026-12-01T12:59:00.000Z",
  "live": true
}
```

`funding`

```json
{
  "id": 1,
  "mode": "splitter",
  "at": "2026-12-01T11:30:00.000Z",
  "status": "done",
  "claimed": "2.0",
  "claimedRaw": "2000000000000000000",
  "toTrading": "2.0",
  "toTradingRaw": "2000000000000000000",
  "toOwner": "0.0",
  "toOwnerRaw": "0",
  "steps": [
    {
      "name": "distribute",
      "hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa11",
      "status": "mined"
    },
    {
      "name": "collect",
      "hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa12",
      "status": "mined"
    },
    {
      "name": "holders",
      "hash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa13",
      "status": "mined"
    }
  ],
  "error": null
}
```

`intel`

```json
{
  "id": 2,
  "at": "2026-12-01T12:00:00.000Z",
  "model": "claude-opus-5-5",
  "trigger": "anomaly",
  "state": "volatile",
  "confidence": 0.72,
  "reasons": ["two large sells in a minute"],
  "risk_flags": ["thin_book"],
  "suggest": {"threshold_mult": 1.5, "size_mult": 0.5, "allow_buys": true, "allow_sells": true, "pause_minutes": 0},
  "error": null,
  "costUsd": 0.0211,
  "latencyMs": 9120
}
```

`learning`

```json
{"reason": "activated", "versionId": "v1.2", "cycleId": null, "detail": {"previousId": "v1.1", "probationUntil": "2026-12-03T06:00:00.000Z", "by": "operator"}}
```

`burn_confirmed`

```json
{
  "id": 1,
  "mode": "live",
  "status": "confirmed",
  "at": "2026-12-01T11:51:40.000Z",
  "settledAt": "2026-12-01T11:51:41.000Z",
  "amount": "10.0",
  "amountRaw": "10000000000000000000",
  "burned": "10.0",
  "burnedRaw": "10000000000000000000",
  "tradeId": null,
  "txHash": "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa21",
  "error": null,
  "reviewedAt": null
}
```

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

---

## Operator routes

These routes need `x-api-key: <OPERATOR_API_KEY>`.
- When the deployment has no key, every one of them answers `503 operator_disabled`.
- A missing or wrong key gets `401 unauthorized`.
- The deployment's key is at least 24 characters: a shorter one stops the server and the agent at start.

**How a command works:**
1. The server checks the request at once: body shape, ceilings, what the deployment allows, and the version or trade it names. A bad request gets a 4xx and is not stored.
2. A good one is stored and answers `202`:

   ```json
   {"command": {"id": 1, "status": "pending"}}
   ```

3. On its next tick (about 5 s), the agent applies the command or rejects it. Then it sends a `status` event on the stream whose `command` names it. A strategy command also sends a `learning` event. `POST /api/operator/learning/run` is the exception: the learner takes it, not the agent.
4. `GET /api/operator/commands` shows the result too.

The agent can still reject a command the server accepted. For example, it rejects a `resume` without the confirm while the agent is killed.

Each command records `by`, the first 8 hex characters of the key's SHA-256, never the key.

### `POST /api/operator/pause`

Body `{ "reason": "maintenance" }`. `reason` is 1 to 200 characters. It stops new trades, funding cycles and gas top-ups until a `resume`. It does not stop the agent settling sends already out: their receipts are still read and what landed is booked, and already-signed bytes are re-broadcast while that send's own switch is on. Nothing new is signed. Turn the switch off, or kill, to make that observe-only.

### `POST /api/operator/resume`

Body `{}`, or `{ "confirm": "resume-after-kill" }`.
- It clears the operator pause, the daily-loss pause and the barred pause.
  - Only a pause still in force counts as cleared. One whose time is already up is dropped without being listed.
- While the agent is killed, it is rejected unless `confirm` is exactly `"resume-after-kill"`, which also clears the kill.
  - With live swaps allowed, the agent then reads the pool's fee recipient on that same tick, before it sends anything. If the recipient is still the trading wallet, it kills itself again. Until that read succeeds, nothing is sent. The agent goes by the state: a kill it saw that is gone has the read done even if the resume's command failed after clearing it.
- It does not clear a pause Claude suggested, nor the `limits_corrupt` pause (see [`PUT /api/operator/limits`](#put-apioperatorlimits)).
- **It re-baselines the limit it cleared.** A cleared kill or daily-loss pause would otherwise trip again at once on the same numbers. So at the agent's next valuation of each portfolio (paper and live):
  - after a cleared kill, `peakCapitalQuote` becomes the current capital, so the drawdown limit starts afresh;
  - after a cleared daily-loss pause, `dayStartCapitalQuote` becomes the current capital, so today's loss starts at zero;
  - nothing is re-baselined for a pause that was not in force.

  Each confirmed resume after a kill therefore allows a further `maxDrawdownPct` of loss.

  A row not valued within 24 hours of the resume keeps its old baseline: the request is dropped, with a warning in the agent's log. A second resume before the first is done joins the first's request only when it again clears the kill or the daily-loss pause (one that clears nothing asks for nothing); both commands are then noted, and the 24 hours count from the later resume. The agent sends the `status` event, and clears the request, only after it has stored the re-baselined row.

The command's `result` lists what was cleared (`cleared`) and which baselines were asked for (`rebaseline`: `"drawdown"` and/or `"daily"`). When the agent has done it, it adds `rebaselined`, per mode, with the field's old and new value, and sends a `status` event with `reason` `"rebaseline"`. Here is the command as `GET /api/operator/commands` shows it:

```json
{
  "id": 4,
  "type": "resume",
  "body": {
    "confirm": "resume-after-kill"
  },
  "by": "e6392abc",
  "at": "2026-12-01T12:00:02.000Z",
  "status": "applied",
  "result": {
    "cleared": [
      "operator",
      "kill"
    ],
    "rebaseline": [
      "drawdown"
    ],
    "rebaselined": {
      "paper": {
        "drawdown": {
          "field": "peakCapitalQuote",
          "from": 1000,
          "to": 999.98,
          "at": "2026-12-01T12:00:00.000Z"
        }
      }
    }
  },
  "appliedAt": "2026-12-01T12:00:05.000Z"
}
```

### `POST /api/operator/kill`

Body `{ "reason": "…" }`. It stops trading and funding until a `resume` with the confirm. It also turns support mode off, in the same write (`offReason` `"kill"`). So does a kill by the agent (the drawdown limit, or the fee recipient becoming the trading wallet).

### `POST /api/operator/live`

Body `{ "swaps": true|false, "funding": true|false, "learning": true|false }`. At least one field is needed. These are the runtime halves of the live switches; `learning` is the runtime key of auto mode (see [`GET /api/strategy`](#get-apistrategy) → `auto`).

Turning one on answers `409 not_allowed_by_env` when the deployment forbids it:

```json
{
  "error": {"code": "not_allowed_by_env", "message": "LIVE_SWAPS_ALLOWED is not true on this deployment"}
}
```

Turning off is always allowed. Live trading also needs a trading key, so `GET /api/status` → `mode` is the final word.

`learning: true` answers `409 not_allowed_by_env` unless the deployment sets `LEARN_AUTO_ALLOWED=true`. Turning it on only lets the learner activate a proposed version without you; it does not turn live trading on.

### `POST /api/operator/support`

Body `{ "on": true|false }`. This is the runtime switch of support mode, an overlay on the active strategy. While it is on, the agent:
- trades on smaller moves;
- leans towards buying dips;
- blocks trades whose price move a front-runner could profit from (`frontrun_guard`, see [Risk checks](#risk-checks));
- spends a budget plus the creator fees it claims, then turns itself off.

**What it does not change.** Support mode changes none of the integrity limits (see below). It makes no scheduled, patterned or self-matching trades: every trade still answers a move of the price away from the reference, and has to pass every check.

It needs two keys. `on: true` answers `422 support_not_allowed` unless the deployment sets `SUPPORT_MODE_ALLOWED=true` (the default is off, and nothing changes without it):

```json
{
  "error": {"code": "support_not_allowed", "message": "SUPPORT_MODE_ALLOWED is not true on this deployment"}
}
```

`on: false` is always accepted. A body with anything but a boolean `on` answers `400 bad_request`.

The agent applies the command on its next tick:
- **On**, from off, stores support mode with no start yet. The result is `{"on": true, "budgetPct": 10}`.
  - The start is fixed at the agent's first settled valuation after that: `since` (chain time), `startQuote` (the capital of the row it trades on) and the row's mode (paper or live). Until then `since` and `startQuote` are `null`, and the overlay does not apply. The budget is `SUPPORT_BUDGET_PCT` of that capital.
  - While the agent is killed, the command is rejected `killed`.
- **On while on**, and **off while off**, change nothing (`"unchanged": true`). The budget is never refreshed.
- **Off** turns it off at once (`offReason` `"operator"`).

It turns itself off, and a `support` event follows:
- when the capital falls to `floorQuote` (`"budget_spent"`);
- on any kill (`"kill"`);
- when the agent switches between paper and live (`"mode_changed"`): the start was the other row's capital, and this check runs before any decision;
- when the deployment no longer allows it (`"not_allowed"`).

A pause does not turn it off. Afterwards the next decision uses the strategy as it is without support mode. Turn it on again for a fresh budget from the capital at that moment.

While it is on and started:
- The band's base is `SUPPORT_BAND_FEE_MULT` pool fees (never under one) plus `SUPPORT_EDGE_BPS`, instead of two fees plus `EDGE_BPS`. On a 1% pool that is 1.1% with the defaults, against 2.5% with `EDGE_BPS` at its default of 50. The market state's and Claude's multipliers apply as before.
- A sale needs `SUPPORT_SELL_MULT` times the band. The inventory target is `SUPPORT_TARGET_TOKEN_PCT`.
- In `trending_down` it buys too, on 1.5 times the band and at half size. `manipulated` and `unknown` still never trade.
- A decision's `reason` ends in `support mode`, and its checks include `frontrun_guard`.
- The creator fees the funding cycle claims are spendable on top of the budget (only on the live row):
  - They raise the day's starting capital, so the daily-loss pause still paces the spending.
  - The drawdown peak's basis is `capital − max(0, feesInQuote − swept)`, so spending the fees never trips the drawdown kill.
  - They do not raise the floor.

The integrity limits behind every other check do not change: the trade gaps, trades per hour, volume share, net buying, impact, window move, the loss limits and the state machine.

While it is on, the learner's auto mode activates no version (it logs that it skipped). An operator's approval still applies, and support mode runs over the new version.

### `PUT /api/operator/limits`

Body: any subset of the limits in `GET /api/limits`, as numbers, such as `{ "maxTradePct": 2, "oppositeSideGapSec": 900 }`.
- A name that is not one of the limits in `GET /api/limits` answers `400 bad_request`, whatever it is (`constructor` and `__proto__` included).
- `maxTradeQuote` also accepts `null` (no cap) when its ceiling is `null`.
- Whole numbers are required for `oppositeSideGapSec`, `minTradeGapSec` and `maxTradesPerHour`.
- The command's `result` is `{ "limits": { … } }`, the limits as stored after it (the limits in `GET /api/limits` only). A stored limit that is still not a valid number is shown there as `null`, never as what is stored, and `"corrupt": [...]` names every such limit. If the stored limits were not an object at all, the command replaces them with what it sets, and every limit it leaves out is listed in `corrupt` too.
- While the `limits_corrupt` pause is in force, the pause holds as long as `corrupt` lists anything (its `reason` names what is left). Once every limit is valid, the pause is lifted, and the result says `"cleared": ["limits_corrupt"]`.
- A value past its bound answers `422`:

```json
{
  "error": {
    "code": "above_ceiling",
    "message": "maxTradePct 12 is above its ceiling 10 (HARD_MAX_TRADE_PCT)",
    "limit": "maxTradePct",
    "ceiling": 10
  }
}
```

```json
{
  "error": {
    "code": "below_floor",
    "message": "oppositeSideGapSec 300 is below its floor 600 (OPPOSITE_SIDE_GAP_SEC)",
    "limit": "oppositeSideGapSec",
    "floor": 600
  }
}
```

### `POST /api/operator/intel/run`

Body `{}`. It asks for a Claude read on the next tick. It answers `409` when the deployment has no Anthropic key.

### `POST /api/operator/funding/run`

Body `{}`. It asks for a funding cycle on the next tick, if anything can be claimed.
- It answers `409` when the deployment does not allow live funding.
- The agent rejects it while the runtime funding switch is off.

### `POST /api/operator/strategy/approve`

Body `{ "versionId": "v1.2" }`. It makes a `proposed` version the active one and starts its probation. The version it replaces keeps running on paper as a shadow for `LEARN_PROBATION_HOURS`, and the agent rolls back by itself if the daily-loss pause or the drawdown kill trips meanwhile. It answers `202` with a command (see above).
- `400 bad_request` when `versionId` is not of the form `v1.<number>`, or the body has another field. `404 not_found` when there is no such version.
- The agent rejects the command when the version is not `proposed` (its `result.code` is `"wrong_status"` in `GET /api/operator/commands`).
- It also rejects it with `"stale_parent"` when the version was measured against another version than the active one (its `parentId` is not the active version): it was never compared with the version it would replace. And with `"rollback_due"` while the agent's own rollback is due (`GET /api/strategy` → `rollbackDue`), or `"invalid_params"` when the version's parameters fail the ranges the agent validates against (a `LEARN_RANGE_*` narrowed since it was written, say): the agent would refuse to run it.
- Approving never turns live trading on or off.

### `POST /api/operator/strategy/reject`

Body `{ "versionId": "v1.2", "reason": "…" }`. `reason` is 1 to 200 characters. It rejects a `proposed` version, or one in its shadow trial (which ends the trial). The answers are the same as for approve.

### `POST /api/operator/strategy/rollback`

Body `{ "toId": "v1.1", "reason": "…" }`. Both fields are optional. It makes an earlier version active again: `toId` if given; otherwise, during a probation, the version it replaced; otherwise the version retired last.
- Without `toId`, the server resolves the target when it takes the command, from the state as `GET /api/strategy` shows it, and stores it as the command's `toId` (`GET /api/operator/commands` shows it). The agent then applies exactly that version, even if another one is retired before its next tick.
- `409 no_rollback_target` when there is no target to resolve (no other version was active before); nothing is stored.
- The target must have been active before. The agent rejects the command otherwise (`never_active`), when the target is already active (`already_active`), and when its parameters fail the agent's ranges (`invalid_params`): it would not run it.
- The current version is marked `rolled_back`, with `reason` (`null` when the command gave none: an earlier reason does not linger). Any probation ends, and so does a candidate's shadow trial: that candidate is rejected, because it was measured against the version rolled back.
- Every `proposed` version is rejected too, with the reason `"superseded by rollback to <toId>"`: it was measured against a version that is no longer active, and approving it later would undo the rollback. The command's `result.versions` lists each change.
- `404 not_found` when `toId` names no version.
- It is allowed in every mode, because it only returns to settings that were active before.

### `POST /api/operator/learning/run`

Body `{}`. It asks the learner for a cycle. The learner checks every minute and starts it then, or once a cycle it is already running ends. It then marks the command `applied`, with the new cycle's id in `result.cycleId`. Without a running learner the command stays `pending`: the agent never applies it. It answers `202` with a command like the others.

### `POST /api/operator/trades/:id/settle`

Body `{ "amountOutRaw": "41936425014203082236311", "reason": "…" }`. It settles a stuck live trade (`GET /api/trades?mode=live` → `stuck: true`), which otherwise blocks trading for good. `:id` is the trade's `id`.
- **First look it up.** Find the trade's `txHash` on the explorer, check that the swap succeeded, and read what the trading wallet received: the token for a buy, the quote for a sell.
- `amountOutRaw` is that amount in the asset's smallest unit (as the trade's `amountOutRaw` is shown), written as a decimal string.
- `reason` is 1 to 200 characters, as for kill.
- It answers `202` with a command. Then the agent books the trade as filled on its next tick, in any mode, exactly as it books a fill read from a receipt (an agent started without its trading key leaves the command `pending` until it has one):
  - the trade pays its recorded `amountIn` and receives `amountOutRaw`;
  - the live portfolio, the decision (`outcome` `"live_filled"`), and a `decision` and a `trade` event;
  - the gas comes from the receipt when it can be read. When it can't, the gas is booked as 0 and the decision's `error` says so;
  - the time is its block's. When that can't be read, the trade is booked at the later of the latest block's time and the swap's deadline (its signed deadline, else its own time plus `DEADLINE_SEC`): never earlier than it can have been mined, so the risk checks (the gaps, trades per hour, net buying) count it as a recent trade. The decision's `error` says so, and the learner takes no `markouts` from it;
  - the fee is not known, so the trade's `fee` is `null` and the portfolio's `feesQuote` does not count it.
- The command's `result` is `{ "tradeId", "status": "filled", "amountOutRaw", "gasWei", "note" }`, where `note` is what the decision's `error` says. The trade then shows `settledBy: "operator"`.
- It answers at once, and stores nothing, when it can't settle:
  - `404 unknown_trade`: there is no such trade;
  - `409 not_stuck`: the trade is not live, or it is pending but not yet stuck (the agent is still reading its fill);
  - `409 already_settled`: the trade is no longer pending;
  - `400 invalid_amount`: `amountOutRaw` is not a whole number over 0 written as a decimal string;
  - `422 invalid_amount`: `amountOutRaw` is under the trade's `minOut` (the swap succeeded, so the router held it to at least that), or 10 times its `minOut` or more. A true fill is at least `minOut`, so a digit appended to it always lands there, and a dropped digit falls under `minOut`. A trade with no `minOut` over 0 is refused too;
  - `409 swap_not_mined`: the trade's swap is not mined in the agent's send ledger. A reverted, dropped or refused swap, or one never sent, received nothing, and the agent books it as reverted by itself. One still on its way is settled first;
  - `400 bad_request`: no `reason`, another field, or a `tradeId` in the body (the path names the trade).
- The agent checks it all again when it applies the command, and also refuses `swap_not_mined` when the swap's receipt can be read and says it did not succeed. A trade that settled in between (its receipt read after all, or another settle) is rejected `already_settled`, and nothing is booked twice.
- When no time can be read to book the trade at (neither its block, nor the latest block, nor its signed deadline or its own time with `DEADLINE_SEC`), the agent rejects the command `settle_failed` and books nothing: a trade with no time would count in no risk check. Send it again once the node answers.
- If settling fails on the agent's side (a database or node error, say), the command is rejected `settle_failed` with the error, the agent logs it, and the commands queued after it still apply. Send it again once the cause is gone. If the trade reads `"filled"` by then, it was settled before the error, a new settle is `already_settled`, and the agent books it on a later tick.
- If only booking the settled trade fails (the live portfolio or the decision), the command is still applied: the trade is settled, the result's `note` ends with `"its booking failed (…) and step 2 books it on a later tick"`, and the agent books it onto the live portfolio once, on a later tick.
- A database error a step earlier, while the agent reads the trade and its send-ledger row to check the command, is not caught that way: it fails that tick closed (nothing is read or traded after it). The command stays `pending`, and it and the commands queued after it are applied on a later tick. At start, the agent stops instead, and pm2 restarts it.

### `GET /api/operator/commands?limit=&before=`

The command history, newest first, paged by `id`:
- `status` is `"pending"`, `"applied"` or `"rejected"`;
- `result` is what the agent did, or why it rejected the command (`{ code, message }`);
- `appliedAt` is when.
- The history also has the learner's own commands, with `by` `"learner"`: `strategy_shadow` (start a trial), `strategy_propose`, `strategy_reject` (a failed trial), `strategy_activate` (auto mode only), `strategy_probation_pass` and `strategy_rollback` (the end of a probation).

```json
{
  "items": [
    {
      "id": 1,
      "type": "pause",
      "body": {"reason": "maintenance"},
      "by": "e6392abc",
      "at": "2026-12-01T12:00:01.000Z",
      "status": "applied",
      "result": {"paused": true},
      "appliedAt": "2026-12-01T12:00:05.000Z"
    }
  ],
  "next": null
}
```

Validation errors look like this:

```json
{"error": {"code": "bad_request", "message": "reason: a non-empty string is required"}}
```

```json
{"error": {"code": "unauthorized", "message": "missing or wrong x-api-key"}}
```

---

## Reference

### Market states

From most to least careful:

| State | The agent |
| --- | --- |
| `manipulated` | does not trade. A critical anomaly, or Claude, says so. |
| `unknown` | does not trade. |
| `volatile` | trades smaller, and only on bigger moves. |
| `thin` | trades smaller, and only on bigger moves. |
| `trending_down` | does not buy, and sells only on bigger moves. While support mode is on, it also buys, on 1.5 times the band and at half size. |
| `trending_up` | trades a little smaller, and only on bigger moves. |
| `calm` | trades normally. |

These seven are a closed set: every `state`, `effectiveState` and `rules`/`effective` value in the API is one of them, spelled as above (a market read that failed has `state: null`). A new state would be a breaking change and would be announced here first.

### Risk checks

Every buy or sell runs all 16 checks, in this order, and any failure blocks it:
`paused`, `stale_data`, `anti_snipe`, `opposite_side_gap`, `min_trade_gap`, `trades_per_hour`, `trade_size`, `price_impact`, `window_move`, `volume_share`, `net_buy`, `balance`, `daily_loss`, `drawdown`, `state`, `band_in_range`.

While support mode is on and started, a 17th check, `frontrun_guard`, runs right after `window_move`. It bounds the price move of our own trades, not their slippage (the mid moves about twice a fill's slippage). For each trade the price move is `((1 + impactBps / 10000)² − 1) × 10000` bps (an impact below 0 counts as 0). The sum over our trades on the same side in the last 60 minutes, plus this trade's, must not exceed `SUPPORT_FRONTRUN_PCT` % (80 by default) of `2 × totalFee`, a round trip's fees: 160 bps on a 1% pool. The sum is exact only inside one liquidity range. An unknown pool fee, setting, impact or same-side history blocks too, and the block reason says which.

The limits behind them are in `GET /api/limits`.
