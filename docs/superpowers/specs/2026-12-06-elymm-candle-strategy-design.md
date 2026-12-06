# ELYMM candle strategy

Date: 2026-12-06. Branch: `feat/candle-strategy` (off `feat/stage-2`, which keeps the strategy before it).

## 1. Why

The band strategy trades a price that has moved away from a slow reference (a 30-minute average), with
10 minutes between a buy and a sell. On a small pool that is rare, and it is predictable: a trader who
watches the agent can sell into its buy and buy back under its sell. A loss cannot be ruled out. The
goal is that the agent's trades are not what such a trader earns from.

The candle strategy:

- reads the closed 1-minute candles, so it acts within a minute or two of a move;
- buys a fall that other traders' selling made (it supports the chart);
- sells only into a rise that other traders' buying made, and only a share of that buying, so
  inventory is left for the next round;
- gives nothing to a trader who trades the other way round it (section 3.3).

## 2. The switch

`STRATEGY_MODE=candle | band`, `candle` by default on this branch. `band` is the strategy before it,
unchanged. Each mode has its own floor under `OPPOSITE_SIDE_GAP_SEC`:

| Mode | Floor | Default |
| --- | --- | --- |
| `candle` | 180 s | 300 s |
| `band` | 600 s | 600 s |

The floor is `config.minOppositeGapSec`. The runtime limit (`limitBounds`) and the risk check
(`opposite_side_gap`) both read it. A context without it keeps the 600 s.

A database that already ran stores its limits: its `oppositeSideGapSec` stays at the stored value
(600) until the operator lowers it (`PUT /api/operator/limits`), which the new floor now allows.

## 3. The decision

On every tick, in place of the band's `decideSignal`. It returns the same shape, so the proposal, all
16 risk checks, the fills and the bookkeeping are untouched.

### 3.1 The candles (`src/engine/candles.js`)

The last `max(CANDLE_DROP_CANDLES, CANDLE_UP_CANDLES)` closed minutes before the current one. Prices
are the tick's own mids (one every 5 s) and each swap's price after it. A candle opens at the close
before it. A minute with no price is a gap, and a gap in the last minute waits (`no_candle`).

Each candle carries three volumes, in quote units, each split into buys and sells:

- `out`: every trader but us and the counter-traders;
- `counter`: the counter-traders (3.3);
- `our`: our own filled trades, read from the `trades` rows of the mode the agent trades in (a paper
  trade is not on the chain).

### 3.2 Buy and sell (`src/engine/candleSignal.js`)

**Buy.** The last 1 to `CANDLE_DROP_CANDLES` candles are red in a row and fell `CANDLE_DROP_BPS` or
more from the first open to the last close. Then, in order, each of these waits:

| Wait | When |
| --- | --- |
| `own_move` | our own sells in the run are at least what others sold |
| `no_outside_selling`, `counter_traders_only` | others did not net sell in the run |
| `recovered` | the price is back above the run's first open |
| `inventory_full` | the token is `CANDLE_MAX_TOKEN_PCT` of the capital or more |
| `above_last_sell` | the price is above the average price of our sells of the last `CANDLE_MEMORY_MIN` |

Size: `CANDLE_BUY_SHARE_PCT` of what others net sold in the run.

**Sell.** The last `CANDLE_UP_CANDLES` candles are all green and rose `CANDLE_RISE_BPS` or more.

| Wait | When |
| --- | --- |
| `own_move` | our own buys in the run are at least what others bought |
| `no_outside_buying`, `counter_traders_only` | others did not net buy in the last candle |
| `reversing` | the price is under the last candle's open |
| `no_tokens` | nothing to sell |
| `below_last_buy` | the price is under the average price of our buys of the last `CANDLE_MEMORY_MIN` |

Size: `CANDLE_SELL_SHARE_PCT` of what others net bought in the last candle. No outside buying, no sell.

**Both.** One trade a candle (`traded_this_candle`). The size is capped by `MAX_TRADE_PCT`,
`MAX_TRADE_QUOTE` and depth sizing, then multiplied by the state row, Claude's `size_mult`, the
version's size scale and the jitter. None of these can grow it. Under `MIN_TRADE_QUOTE` it waits.

The state table is read with support mode's `trending_down` row: buys allowed, at half size. Holding a
falling chart is what the strategy is for. `manipulated` and `unknown` still never trade, and Claude's
`allow_buys`, `allow_sells` and pause are honoured.

The average prices are fill prices, so each already includes the pool fee on its side.

### 3.3 Against counter-traders

1. **Moves we caused are ignored** (`own_move`): the agent does not answer its own trade.
2. **Counter-traders are marked.** A trader who took the other side within `CANDLE_COUNTER_REACT_SEC`
   after a trade of ours, `CANDLE_COUNTER_MIN_HITS` times within `CANDLE_COUNTER_LOOKBACK_MIN`, is a
   counter-trader. Their volume neither triggers nor sizes a trade. The mark lapses when the hits age out.
3. **Never buy above our last sells, never sell under our last buys**, for `CANDLE_MEMORY_MIN`.
4. **Random delay and size.** Each minute the agent draws a delay of 0 to `CANDLE_DELAY_MAX_SEC`
   seconds and a size factor between `1 − CANDLE_SIZE_JITTER_PCT/100` and 1, from a secret the process
   draws at start. The secret is never stored or logged.

## 4. Settings

| Variable | Default | Range |
| --- | --- | --- |
| `STRATEGY_MODE` | `candle` | `candle`, `band` |
| `CANDLE_DROP_BPS` | 50 | above 0, at most 5000 |
| `CANDLE_DROP_CANDLES` | 3 | 1 to 10 |
| `CANDLE_RISE_BPS` | 50 | above 0, at most 5000 |
| `CANDLE_UP_CANDLES` | 2 | 1 to 10 |
| `CANDLE_BUY_SHARE_PCT` | 50 | above 0, at most 100 |
| `CANDLE_SELL_SHARE_PCT` | 25 | above 0, at most 100 |
| `CANDLE_MAX_TOKEN_PCT` | 80 | above 0, at most 100 |
| `CANDLE_MEMORY_MIN` | 60 | 1 to 1440 |
| `CANDLE_COUNTER_REACT_SEC` | 120 | 1 to 3600 |
| `CANDLE_COUNTER_MIN_HITS` | 3 | 1 to 100 |
| `CANDLE_COUNTER_LOOKBACK_MIN` | 360 | 1 to 1440 |
| `CANDLE_DELAY_MAX_SEC` | 20 | 0 to 50 |
| `CANDLE_SIZE_JITTER_PCT` | 25 | 0 to 90 |

## 5. What does not apply in candle mode

- **The learner and the shadow.** Both replay the band strategy. In candle mode the shadow step is
  skipped and `learner.js` stays up and idle. A strategy version's `sizeScale` and state table are
  still read; its `edgeBps`, reference half-life and inventory target are not.
- **Support mode's overlay.** Its band, sell multiple, inventory target and front-running guard belong
  to the band strategy. Its budget and floor (`supportStep`) run as before if it is switched on.

## 6. What does not change

Every risk check, the loss limits, the kill, the send allowlist, paper by default and the two live
switches. The other limits that pace trading stand: `MIN_TRADE_GAP_SEC`, `MAX_TRADES_PER_HOUR`,
`MAX_VOLUME_SHARE_PCT`, `MAX_NET_BUY_PCT_24H`, `MAX_IMPACT_BPS`, `MAX_WINDOW_MOVE_BPS`.

Every trade answers a move other traders made. The agent never trades against itself and never on a
schedule.

## 7. Limits of the design

- A counter-trader who uses a new wallet each time is never marked. Rules 1, 3 and 4 still apply.
- Rule 3 can leave the agent holding through a fall deeper than its last sells for up to
  `CANDLE_MEMORY_MIN`: it buys again only at or under that price, or once the memory lapses.
- A trader can still sell into a buy. The buy is at most half of others' net selling and at most
  `MAX_TRADE_PCT`, so what they can take from one round is bounded, not zero.
- Nothing here has been tuned on real data. The defaults are starting points for a paper run.

## 8. Tests

- `src/engine/candles.test.js`, `src/engine/candleSignal.test.js`: every rule above, pure.
- `src/agent/tick.candle.test.js`: on the fake chain, on paper: a red candle others sold is bought
  after it closes, no second buy in the same candle, a rise on others' buying is clipped by a quarter
  of it, and a fall with no outside selling is not bought.
- `src/risk/checks.test.js`, `src/config.test.js`: the gap's floor per mode.
- The band strategy's own tests run with `STRATEGY_MODE=band` (`test/helpers/liveWorld.js`).
