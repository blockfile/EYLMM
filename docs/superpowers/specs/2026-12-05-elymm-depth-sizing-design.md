# ELYMM: trade sizes that fit the pool (depth sizing)

Date: 2026-12-05. Owner request: the agent must work on low market cap tokens, whose pools are small.

## 1. The problem

The agent sizes a trade from its own capital: `maxTrade = capital × MAX_TRADE_PCT / 100`, capped by `MAX_TRADE_QUOTE` (`src/engine/signal.js`). The depth probe uses the same amount as its 1x size (`src/agent/marketStep.js`, step 5). On a small pool that amount moves the price far beyond `THIN_IMPACT_BPS`, the rules class the market `thin`, and any proposal would fail `price_impact`. The agent never trades, whatever the capital. Observed on LETHE/HYPE: capital 5000 HYPE, 1x probe 250 HYPE, impact 332 bps against a limit of 100.

## 2. The change, in one sentence

With `SIZE_TO_DEPTH=true`, the largest trade is also capped by the amount the last depth probe says the pool takes at a target impact, and the next probe is taken at that capped amount.

## 3. Settings

- `SIZE_TO_DEPTH`: `false` by default. With it false, every tick, decision, probe, stored document and output is exactly as before this change, apart from the added status field of section 6.
- `DEPTH_TARGET_PCT`: 70 by default, above 0 and at most 90. The target impact is this percentage of the smaller of the effective `maxImpactBps` limit and the classifier's `thinImpactBps`. With the defaults (100 and 100): 70 bps.

Neither is an operator runtime limit. No existing limit changes, becomes configurable or is skipped: `price_impact`, `window_move`, `trade_size`, `frontrun_guard` and the rest run on the exact quote of every proposal as today. Depth sizing can only make a trade smaller.

## 4. The depth cap

A pure function, `depthCapQuote({ depth, probeQuote, targetBps })`, in a new file `src/engine/depthSize.js`, returning `{ buy, sell }` in quote units, or `null` when it cannot say.

Inputs: `depth` is the probe result (`[{ mult, buyImpactBps, sellImpactBps }]` for mults 0.25, 1, 4), `probeQuote` the 1x amount it was taken at.

Per side, with points `(size_k, impact_k)` = `(mult_k × probeQuote, impactBps_k)` in ascending size:

1. Any impact that is not a finite number: that side is `null` (unknown).
2. Treat an impact below 0 as 0.
3. If the smallest probe's impact is above the target: `cap = size_0 × target / impact_0` (a straight line through the origin; impact grows at least linearly with size while liquidity does not get deeper further out, and the risk check on the real quote catches the other case).
4. Otherwise (the smallest probe is at or under the target) walk the probes in ascending size and stop at the first one over the target: `k` is the probe before it, and the cap is interpolated linearly between `k` and `k+1` to the target. Never trust a later probe beyond that first crossing, even if it reads under the target. If no probe is over the target, `cap = size_last` (never above what was measured). If `impact_{k+1} <= impact_k` (not monotonic), `cap = size_k`; with `k` found this way it cannot happen, and the guard only avoids a division by zero.
5. A refused probe is 10000 bps and needs no special case.

The function returns `null` when `depth` is not a list holding all three mults, or `probeQuote` or `targetBps` is not a finite number above 0.

## 5. Where it applies

### 5.1 The decision (`decideSignal`)

A new optional input `depthCap` (`{ buy, sell }` or null), default null. With a cap for the trade's side, `maxTrade = min(maxTrade, cap)`, before the scaling by `d`, the row, the suggestion and `sizeScale`. If the cap itself is under `engine.minTradeQuote`, the result is `wait` with reason `pool_too_thin`. When the capital (`MAX_TRADE_PCT`) or `MAX_TRADE_QUOTE` is what puts the trade under the minimum, the reason stays `below_min_trade`, as with the setting off. With `SIZE_TO_DEPTH=true` and no usable cap for the side (null, or that side null), the result is `wait` with reason `no_depth` (fail closed). The shadow gets the same cap as the main decision. The replay does not pass one (section 8).

### 5.2 The probe (`marketStep`, step 5)

The agent keeps, in memory next to `depth` and `depthAt`, the `probeQuote` the stored depth was taken at. It is also persisted wherever `depth` is persisted, so a restart does not lose it; if the stored depth has no `probeQuote`, the cap is null until the next probe.

The next probe's 1x amount, with `SIZE_TO_DEPTH=true`:

`probeQuote = max(minTradeQuote, min(capitalCap, min(cap.buy, cap.sell) ))`

where `capitalCap` is today's amount. With no cap yet (the first probe, or a null side): `capitalCap`, as today. So the probes home in on the size the agent would trade, the 4x probe always looks above it (the cap can grow back when liquidity returns: at most 4 times per probe), and the 1x impact the rules read is the impact of a trade the agent would really make.

Consequence for the `thin` rule, which is unchanged: once the probe is fitted, its 1x impact is about the target, under `thinImpactBps`, so a small pool is no longer `thin` just because the capital is large. A pool where even `minTradeQuote` moves the price `thinImpactBps` or more stays `thin`.

Growth is bounded: the cap never exceeds `size_last = 4 × probeQuote`, and `capitalCap` always bounds the probe and the trade.

### 5.3 The tick

`tick.js` computes the cap once per tick from the stored depth, its `probeQuote` and the effective limits, and passes it to the main decision and the shadow. A stale depth (`depthStale`) gives a null cap: the state is `unknown` then anyway.

## 6. Output

`GET /api/status` and the status event gain `depthSizing: { on, targetBps, probeQuote, buyCapQuote, sellCapQuote }`, always present; with the setting off: `{ on: false, targetBps: null, probeQuote: null, buyCapQuote: null, sellCapQuote: null }`. The decision document records the cap used for its side when one applied (`depthCapQuote`). The two new wait reasons are listed in `docs/API.md`.

## 7. What it does not do

- It does not raise or loosen any limit, and it does not trade in `thin`, `manipulated` or `unknown` beyond what the strategy table already allows.
- It makes no scheduled, patterned or self-matching trades.
- It does not make a pool deeper: on a pool that takes 20 units at the target, trades are 20 units.

## 8. Known limits (documented, not built)

- The learner's replay sizes trades without the depth cap, so on a small pool its replayed sizes are larger than the live agent's. The replay keeps its own impact model. Documented in `docs/API.md` or the README's learner notes.
- The straight-line estimate is exact only inside one liquidity range. The `price_impact` check on the real quote remains the authority; a proposal over the limit is refused as today, and the next probe corrects the cap.

## 9. Tests

- `depthCapQuote`: each rule of section 4, both sides independent, every null case, a refused probe, non-monotonic probes.
- `decideSignal`: no cap input is byte-identical to today (existing tests untouched); a cap shrinks the size; `pool_too_thin`; `no_depth`; support mode combined with a cap.
- `marketStep` / tick: with the setting off, the probe amount is today's; with it on, the second probe is taken at the fitted amount; the floor at `minTradeQuote`; growth back by at most 4 times per probe; a small pool that read `thin` at the capital's size reads not-thin after fitting and a trade passes `price_impact`; restart with a stored depth without `probeQuote`.
- The status view, on and off.
- Config bounds.

## 10. Docs

`.env.example`, `README.md`, `DEPLOY.md` (how to run on a small pool: set `SIZE_TO_DEPTH=true`, remove a hand-set `MAX_TRADE_QUOTE` unless wanted, set `MIN_TRADE_QUOTE` to the smallest trade worth making), `docs/API.md`.
