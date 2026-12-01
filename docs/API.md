# ELYMM API

ELYMM is a market-making agent for one token on Montra (Elysium, chain 99901). This API is how a frontend shows what it does. You can read everything without a key. A few operator controls need one.

The API never trades and never signs anything. Two processes share one MongoDB:
- `agent.js` trades and writes the data;
- `server.js` serves this API.

An operator command is stored, and the agent applies it on its next tick, about 5 seconds later.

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

**Times** are ISO 8601 in UTC (`"2026-12-01T11:59:58.000Z"`), with one exception: `blockTime` is the chain's own unix time in seconds.

**Fees** are in pips, where 1,000,000 pips is 100%. Where a percent is handy, it is given too (`totalPct`).

**Traders** are never shown by address. Each appears as a short hash, `t_` plus 10 hex characters, which stays the same for the same wallet. The one exception is ELYMM's own trading wallet, which is public in `GET /api/status` → `tradingWallet`. Its swaps carry `ours: true`.

**Paper and live.** The agent trades on paper unless two switches are both on: one in its deployment environment and one at runtime. A paper fill is priced on the real pool but never sent.
- `GET /api/status` → `mode` says which mode is active now.
- Trades, P&L and daily rows are kept per mode: pass `?mode=paper` or `?mode=live`.
- Paper fills do not move the real pool, so paper results leave out our own price impact. `paper_bias` in the status says so.

**Free text is cleaned.** The error and detail fields hold text that came from an exception, and the market state's reasons hold Claude's free text, so the API cleans it before it leaves: `decision.error`, a check's `detail`, `funding.error`, `intel.error`, `trade.error`, an operator command's `body` and `result`, and every `reasons` list (the market's and a decision's `effective.reasons`, and an intel read's `reasons` and `risk_flags`). In those fields:
- a URL becomes `[url]`;
- a run of more than 64 hex characters (such as signed transaction bytes) becomes `[hex]`;
- an address becomes a short hash (`t_` plus 10 hex characters);
- the text is cut at 300 characters, with `...` added.

A transaction hash (64 hex characters) is left as it is.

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
| 401 | `unauthorized` | An operator route with a missing or wrong `x-api-key`. |
| 404 | `not_found` | No such route. |
| 409 | `not_allowed_by_env` | An operator command the deployment forbids, such as live swaps when `LIVE_SWAPS_ALLOWED` is not true. |
| 413 | `too_large` | A body over 16 kB. |
| 422 | `above_ceiling` | A limit above its hard ceiling (`PUT /api/operator/limits`). |
| 422 | `below_floor` | A gap limit below its floor (`PUT /api/operator/limits`). |
| 429 | `rate_limited` | Too many public requests from one address in a minute. Wait for the `retry-after` header (seconds). |
| 429 | `too_many_streams` | `GET /api/stream` only: this address already has `SSE_MAX_PER_IP` streams open (default 5), or the server has `SSE_MAX_STREAMS` (default 200). Close a stream, or wait for the `retry-after` header (seconds). |
| 500 | `internal` | Something went wrong on the server. The message never says what. |
| 503 | `no_data` | Nothing to show yet, for example before the agent's first tick. |
| 503 | `operator_disabled` | Operator routes are off: the server has no `OPERATOR_API_KEY`. |

## Pagination

List routes take two query parameters:
- `?limit=` is 1 to 200, default 50.
- `?before=` is a cursor.

They answer `{ "items": [...], "next": <cursor or null> }`, newest first. To get the next (older) page, pass `next` back as `before`. `next` is `null` on the last page. A full page always carries a `next`, so when the items run out exactly at a page's end, the request that follows answers an empty `items`.

A `before` that is not a cursor of the route's kind (the exact patterns below) answers `400 bad_request`. `limit` outside 1 to 200 does too.

The cursor depends on the route:

| Route | Cursor (`before`, `next`) |
| --- | --- |
| `/api/swaps` | `"<blockNumber>:<logIndex>"`, two whole numbers joined by a colon: the swap's `cursor` field |
| `/api/anomalies` | the anomaly's `id`, exactly 24 hex characters |
| `/api/intel`, `/api/decisions`, `/api/trades`, `/api/funding`, `/api/operator/commands` | the item's `id`, a whole number |
| `/api/pnl/daily` | the row's `day`, a real date `"YYYY-MM-DD"` |

## Limits on callers

- **Rate limit.** Each client address may make `PUBLIC_RATE_PER_MIN` public requests a minute (default 120). Past that, it gets `429` with `retry-after`. Opening the stream counts as one request. Operator routes are not rate-limited.
- **Stream caps.** One client address may hold `SSE_MAX_PER_IP` open streams (default 5), and the server `SSE_MAX_STREAMS` in all (default 200). One more is answered `429 too_many_streams` with `retry-after`, before anything is streamed. A closed stream frees its place at once. Open one stream per page, not one per component.
- **Market history** answers are kept for 5 seconds per `window`: a repeat within that time gets the same answer.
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

What the agent is doing and why.

```json
{
  "version": "0.1.0",
  "mode": "paper",
  "switches": {
    "swaps": {"env": false, "runtime": false, "live": false},
    "funding": {"env": false, "runtime": false, "live": false, "mode": "off"}
  },
  "paused": false,
  "pauses": [],
  "killed": false,
  "kill": null,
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
- `paused` and `pauses`: what stops trading now. `by` is one of:
  - `"operator"`, until it is resumed;
  - `"daily_loss"`, until 00:00 UTC;
  - `"barred"`, for an hour, when Montra holds the account's sends after repeated drops;
  - `"claude"`, Claude's suggested pause, until `until`.

  `until` is `null` when only a command can clear the pause.
- `killed` and `kill`: a stop that only an operator's `resume` with `{"confirm":"resume-after-kill"}` clears. `kill.by` is `"operator"`, or `"agent"` when the agent set it: the drawdown limit, or the pool's fee recipient becoming the trading wallet (`kill.reason` says which).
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
- `depth`: price impact, in basis points beyond the fee, of a buy and a sell of `mult` × the largest trade the limits allow.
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

The pool's swaps, everyone's, newest first. ELYMM's own are flagged with `ours: true`. Paged by `cursor`.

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

What the agent decided, newest first, paged by `id`. `mode` (`paper` or `live`) is optional and filters by mode.

```json
{
  "items": [
    {
      "id": 2,
      "at": "2026-12-01T11:59:55.000Z",
      "mode": "paper",
      "blockNumber": 11599997,
      "mid": 0.000985,
      "ref": 0.0009999,
      "outcome": "paper_filled",
      "error": null,
      "tradeId": 1,
      "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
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
      "blockNumber": 11599975,
      "mid": 0.001,
      "ref": 0.001,
      "outcome": "wait",
      "error": null,
      "tradeId": null,
      "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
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
  - `"live_pending"`: sent, with the result not seen yet; it becomes filled or reverted on a later tick;
  - `"error"`: see `error`.
- `proposal`:
  - `action` is `"buy"`, `"sell"` or `"wait"`;
  - `amountIn` is in the quote for a buy and in the token for a sell, and `expectedOut` the other way;
  - `minOut` is the least the trade may receive: below it, the trade reverts;
  - `impactBps` is the price impact beyond the fee;
  - `d` and `t` are the deviation and the threshold it crossed;
  - `reason`: for a buy or a sell, a sentence such as `"d -1.49% beyond t 0.90%, skew -0.50"`. For a wait, one of `inside_band`, `no_price`, `no_capital`, `buys_off`, `sells_off`, `below_min_trade`, `no_tokens`, `state_manipulated` or `state_unknown`.
- `checks`: every risk check, in order, with `ok` and a `detail`. See [Risk checks](#risk-checks).
- `tradeId`: the trade this decision made, if any.

A wait or a block that repeats unchanged is written again at most every 5 minutes.

### `GET /api/trades?mode=&limit=&before=`

Fills and reverts, newest first, paged by `id`. `mode` defaults to the current mode, and the answer says which mode it is.

```json
{
  "mode": "paper",
  "items": [
    {
      "id": 1,
      "mode": "paper",
      "decisionId": 2,
      "side": "buy",
      "status": "filled",
      "at": "2026-12-01T11:59:58.000Z",
      "blockNumber": 11600000,
      "blockTime": 1796126400,
      "txHash": null,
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
      "fee": "0.082777777777777777",
      "feeRaw": "82777777777777777",
      "gasWei": "30000000000000",
      "gasHype": "0.00003",
      "stuck": false,
      "error": null
    }
  ],
  "next": null
}
```

- `status`: `"filled"`, `"reverted"`, or `"pending"` (live: sent, with no receipt seen yet).
- `stuck` and `error`: a live trade still `"pending"` whose fill could not be read after 10 tries (for example a receipt without its `Swap` log) is marked `stuck: true`, and `error` says why. It stays pending, and no new trade is made until it settles: look up its `txHash`. A `status` event with `reason` `"trade_stuck"` comes with it. Every other trade has `stuck: false` and `error: null`.
- `amountIn` and `amountOut`: what was paid and received. `quote` and `token` are the same two amounts by asset.
- `price`: quote per token, fee included.
- `expectedOut` and `slippageBps`: what the decision expected, and how far short the fill fell (negative is better).
- `fee`: Montra's fee, in the quote.
- `gasWei` and `gasHype`: the gas paid. A paper trade books what the same swap would cost.
- `txHash`: the Elysium transaction of a live trade. It is `null` on paper.

### `GET /api/pnl?mode=`

One mode's portfolio, valued at the latest tick. `mode` defaults to the current mode. It answers `503 no_data` when that mode has no portfolio yet.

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
- `realizedQuote`: realized P&L.
- `unrealizedQuote`: what selling every token now would bring, less its cost.
- `capitalQuote`: the quote balance plus that liquidation value.
- `tokenValueShare`: the tokens' share of capital.

  These last three are `null` when the latest tick valued the other mode.
- `feesQuote`, `gasWei` / `gasHype`: what trading cost.
- `selfRebateQuote`: our share of the creator fees our own live trades paid. It is kept apart and never counted as profit.
- `fundingQuote`: creator fees that funding moved into the trading wallet (live only).
- `peakCapitalQuote`: the highest capital, for the drawdown limit.
- `dayStartCapitalQuote`: capital at 00:00 UTC, for the daily-loss limit.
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
  - `"failed"`: see `error`.
- `claimed`: what came in.
- `toTrading`: what reached the trading wallet.
- `toOwner`: what went to the owner, as the owner's share or because it was over the trading wallet's cap. In splitter mode the trading wallet keeps back what it needs to go on trading (its gas reserve when the quote is HYPE, one gas top-up's worth otherwise); when that leaves nothing to return, `toOwner` is `"0"` and `error` says why, on a cycle that is otherwise `"done"`.
- `steps`: each send, in order, with its Elysium transaction hash. The step names are:
  - `distribute`, `collect` and `holders` in splitter mode;
  - `claim` and `to-trading` in recipient mode;
  - `to-owner` in either mode.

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

| Limit | Blocks a trade when |
| --- | --- |
| `maxTradePct` | the trade is above this % of capital |
| `maxTradeQuote` | the trade is above this many quote units (`null`: no cap) |
| `maxImpactBps` | the trade's own price impact is above this |
| `maxWindowMoveBps` | our trades' summed impact over 60 min, plus this one, is above this |
| `maxVolumeSharePct` | our share of the pool's 60 min volume, with this trade, is above this |
| `maxNetBuyPct24h` | net buying over 24 h, plus this buy, is above this % of capital |
| `oppositeSideGapSec` | the other side traded less than this many seconds ago (never under 600) |
| `minTradeGapSec` | any trade happened less than this many seconds ago |
| `maxTradesPerHour` | this many trades have happened in the last hour |
| `maxDailyLossPct` | today's loss reaches this % of capital. It also pauses trading until 00:00 UTC. |
| `maxDrawdownPct` | capital falls this % below its peak. It also sets the kill. |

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

**Resuming.** A client that reconnects with the `Last-Event-ID` header gets every event after that `id`. The browser's `EventSource` sends that header by itself. A client that cannot send headers may pass `?lastEventId=` instead.

Events are kept for a day. If an event with a lower `id` is not in the database yet when a later one is, the stream holds for it, up to 5 seconds, so that `id`s arrive in order; it then moves on and the missing one is skipped. Without either, a client starts at the newest event and gets only what happens after it connects.

```js
const es = new EventSource('https://elymm.example/api/stream');
es.addEventListener('tick', (e) => showMarket(JSON.parse(e.data)));
es.addEventListener('trade', (e) => addTrade(JSON.parse(e.data)));
es.addEventListener('status', (e) => showStatus(JSON.parse(e.data)));
```

| `event` | When | `data` is |
| --- | --- | --- |
| `tick` | every tick (about every 5 s) | a `GET /api/market` object |
| `decision` | a decision is written or settled | one `GET /api/decisions` item |
| `trade` | a trade is written or settled | one `GET /api/trades` item |
| `anomaly` | a new anomaly | one `GET /api/anomalies` item |
| `intel` | every Claude read, including failed ones | one `GET /api/intel` item |
| `funding` | a funding cycle ends, fails, is left waiting on a send, or is abandoned | one `GET /api/funding` item |
| `status` | at agent start, on each operator command, when the agent pauses, kills or is barred by itself, when a resume re-baselines a limit, when the stored limits are re-clamped at start, and when a pending live trade becomes stuck | a `GET /api/status` object plus `command` and `reason` |

In a `tick` event, `depth` is that tick's probe, or `null` on a tick that did not probe. `GET /api/market` always shows the latest probe.

In a `status` event:
- `command` is the operator command that caused it, `{ id, type, status, result }`, or `null`;
- `reason` is set when the agent caused it:
  - `"started"`: the agent started;
  - `"risk"`: the daily-loss limit paused it, or the drawdown limit killed it;
  - `"barred"`: Montra barred the account, a pause for an hour;
  - `"claude_pause"`: Claude suggested a pause;
  - `"rebaseline"`: a resume re-baselined a limit. `command.result` carries `rebaselined` (see [`POST /api/operator/resume`](#post-apioperatorresume));
  - `"limits_clamped"`: at start, stored limits were brought within this deployment's ceilings and floors, or a missing one was filled (`GET /api/limits` shows the values);
  - `"recipient_is_trading"`: the pool's fee recipient became the trading wallet, and the agent killed itself;
  - `"trade_stuck"`: a pending live trade's fill could not be read after 10 tries (the matching `trade` event has `stuck: true`).

Examples of `data`, one per type:

`status`

```json
{
  "version": "0.1.0",
  "mode": "paper",
  "switches": {
    "swaps": {"env": false, "runtime": false, "live": false},
    "funding": {"env": false, "runtime": false, "live": false, "mode": "off"}
  },
  "paused": true,
  "pauses": [{"by": "operator", "reason": "maintenance", "until": null}],
  "killed": false,
  "kill": null,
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
  "blockNumber": 11599997,
  "mid": 0.000985,
  "ref": 0.0009999,
  "outcome": "paper_filled",
  "error": null,
  "tradeId": 1,
  "effective": {"state": "calm", "source": "rules", "reasons": ["no rule fired"]},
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
  "side": "buy",
  "status": "filled",
  "at": "2026-12-01T11:59:58.000Z",
  "blockNumber": 11600000,
  "blockTime": 1796126400,
  "txHash": null,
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
  "fee": "0.082777777777777777",
  "feeRaw": "82777777777777777",
  "gasWei": "30000000000000",
  "gasHype": "0.00003",
  "stuck": false,
  "error": null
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

---

## Operator routes

These routes need `x-api-key: <OPERATOR_API_KEY>`.
- When the deployment has no key, every one of them answers `503 operator_disabled`.
- A missing or wrong key gets `401 unauthorized`.
- The deployment's key is at least 24 characters: a shorter one stops the server and the agent at start.

**How a command works:**
1. The server checks the request at once: body shape, ceilings, and what the deployment allows. A bad request gets a 4xx and is not stored.
2. A good one is stored and answers `202`:

   ```json
   {"command": {"id": 1, "status": "pending"}}
   ```

3. On its next tick (about 5 s), the agent applies the command or rejects it. Then it sends a `status` event on the stream whose `command` names it.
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
- It does not clear a pause Claude suggested.
- **It re-baselines the limit it cleared.** A cleared kill or daily-loss pause would otherwise trip again at once on the same numbers. So at the agent's next valuation of each portfolio (paper and live):
  - after a cleared kill, `peakCapitalQuote` becomes the current capital, so the drawdown limit starts afresh;
  - after a cleared daily-loss pause, `dayStartCapitalQuote` becomes the current capital, so today's loss starts at zero;
  - nothing is re-baselined for a pause that was not in force.

  Each confirmed resume after a kill therefore allows a further `maxDrawdownPct` of loss.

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

Body `{ "reason": "…" }`. It stops trading and funding until a `resume` with the confirm.

### `POST /api/operator/live`

Body `{ "swaps": true|false, "funding": true|false }`. At least one field is needed. These are the runtime halves of the live switches.

Turning one on answers `409 not_allowed_by_env` when the deployment forbids it:

```json
{
  "error": {"code": "not_allowed_by_env", "message": "LIVE_SWAPS_ALLOWED is not true on this deployment"}
}
```

Turning off is always allowed. Live trading also needs a trading key, so `GET /api/status` → `mode` is the final word.

### `PUT /api/operator/limits`

Body: any subset of the limits in `GET /api/limits`, as numbers, such as `{ "maxTradePct": 2, "oppositeSideGapSec": 900 }`.
- A name that is not one of the limits in `GET /api/limits` answers `400 bad_request`, whatever it is (`constructor` and `__proto__` included).
- `maxTradeQuote` also accepts `null` (no cap) when its ceiling is `null`.
- Whole numbers are required for `oppositeSideGapSec`, `minTradeGapSec` and `maxTradesPerHour`.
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

### `GET /api/operator/commands?limit=&before=`

The command history, newest first, paged by `id`:
- `status` is `"pending"`, `"applied"` or `"rejected"`;
- `result` is what the agent did, or why it rejected the command (`{ code, message }`);
- `appliedAt` is when.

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
| `trending_down` | does not buy, and sells only on bigger moves. |
| `trending_up` | trades a little smaller, and only on bigger moves. |
| `calm` | trades normally. |

### Risk checks

Every buy or sell runs all 16 checks, in this order, and any failure blocks it:
`paused`, `stale_data`, `anti_snipe`, `opposite_side_gap`, `min_trade_gap`, `trades_per_hour`, `trade_size`, `price_impact`, `window_move`, `volume_share`, `net_buy`, `balance`, `daily_loss`, `drawdown`, `state`, `band_in_range`.

The limits behind them are in `GET /api/limits`.
