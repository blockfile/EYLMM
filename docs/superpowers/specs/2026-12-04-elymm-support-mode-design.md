# ELYMM support mode: design

**Status:** approved by the owner on 2026-12-04 ("go"), with one addition: support mode must be able to spend the creator fees the agent claims on Montra.
**Branch:** `feat/support-mode`, from `feat/stage-2` at a28d780 (the code the server runs). Worktree `.worktrees/feat-support-mode`. Phase 2's branch `feat/self-serve` is not touched.

## 1. Goal

The owner wants the agent to trade more often, to give investors better entry prices and a smoother chart, and is willing to spend money on it. It must not be something scalpers can profit from.

Support mode is an opt-in layer over the agent's current strategy. While it is on, the agent:

- trades on smaller price moves;
- leans towards buying dips rather than selling rises;
- refuses trades whose price impact a front-runner could profit from;
- spends a set budget, plus every creator fee it claims while on, then switches itself off.

### What it is not

Support mode never trades on a schedule or in a fixed pattern ("three buys, then a sell"). Every trade still answers a real move in the price away from the agent's reference, against real buyers and sellers. The integrity limits in section 5 stay as they are. They are what separate market making from chart painting, and a fixed pattern would be the easiest thing for scalpers to front-run.

## 2. Owner decisions

| # | Decision | Answer |
| --- | --- | --- |
| S1 | Which agents | Our own single-token deployment only. Creator tokens (INTELIQ self-serve) keep today's strategy until a paper test has shown support mode working. |
| S2 | Loss budget | Its own budget, 10% of the capital at switch-on by default. When it is spent, support mode switches itself off and the agent returns to today's strategy. The daily and from-peak pauses still apply. |
| S3 | Funding | The creator fees the agent claims on Montra (its existing funding cycle) are spendable by support mode on top of the budget. |
| S4 | Approach | An overlay on the agent's strategy (this spec). Not plain settings, which cannot express a lean or a budget. Not live resting bands, which wait for stage 3 Part B. |

*Defaults* (mine, not asked): the parameter values in section 7; the learner does not apply versions automatically while support mode is on; the public status shows support mode.

## 3. Switching it on and off

Support mode needs two keys, like live trading:

1. **Deployment key:** `SUPPORT_MODE_ALLOWED=true` in the server's settings. Default `false`.
2. **Runtime switch:** an operator command, `support`, with body `{ "on": true }` or `{ "on": false }`. It is sent through the operator API, as `POST /api/operator/support`, behind the operator key like every operator route.

The rules:

- `on: true` is refused (422, `support_not_allowed`) unless the deployment key is set. `on: false` is always accepted.
- Turning it on stores `state.support`:
  - `on: true`;
  - `since` (chain time);
  - `startQuote` (capital at that moment, valued as the daily-loss check values it);
  - `budgetPct`;
  - `feesInQuote: 0`;
  - `outQuote: 0`;
  - `by`.
- Turning it on while it is already on is a no-op. It does not refresh the budget.
- Turning it off, by command or by itself (section 6), sets `on: false`, `offAt` and `offReason` (`operator`, `budget_spent` or `kill`). The agent's next decision uses today's strategy.
- A pause stops trading but leaves support mode on. A kill (the drawdown limit) also turns it off, with `offReason: 'kill'`.
- Support mode works the same in paper and live; whether trades are sent stays governed by the existing live switch.

## 4. What changes while it is on

All of these apply only while `state.support.on` is true.

### 4.1 The band: trading on smaller moves

Today the agent trades when the price is more than `t` away from its reference, where `t` is twice the pool fee plus `EDGE_BPS` (50 bps), times the state row's and Claude's multipliers. On a 1% pool, `t` is 2.5%.

Support mode replaces the base of `t` with `SUPPORT_BAND_FEE_MULT` × the pool fee + `SUPPORT_EDGE_BPS`. The defaults are 1 and 10 bps, so on a 1% pool `t` is 1.1%. The row and Claude multipliers apply as before.

**Floor.** `SUPPORT_BAND_FEE_MULT` is at least 1, so the band never drops below one pool fee. The agent's own round trip (a buy at −`t`, a sale at +1.5 `t`, section 4.2) then spans at least 2.5 fees, more than the two it pays: support mode spends money on holding the token through dips, never on its own churn.

A narrower band cannot be exploited by trading against the agent. Anyone who sells to push the price down and buys back after the agent buys pays two pool fees and loses the agent's impact too.

### 4.2 The lean towards buying dips

- **Sells need bigger rises.** The sell threshold is `t × SUPPORT_SELL_MULT` (default 1.5). Buys use `t`.
- **Holds more of the token.** The inventory target is `SUPPORT_TARGET_TOKEN_PCT` (default 60%) in place of `TARGET_TOKEN_PCT`, in the existing skew term.
- **Buys in a downtrend.** In the state `trending_down` the row is threshold ×1.5, size ×0.5, buys allowed, sells allowed. Today buys are off there.
- **The other rows stay** as the active strategy version has them. `manipulated` and `unknown` still never trade.
- **Size** follows today's formula, using the side's own threshold: the buy threshold for buys, the sell threshold for sells.

### 4.3 The front-running guard

A scalper who buys just before a run of the agent's buys and sells after them gains the price move of that run, less two pool fees. So support mode adds a risk check, `frontrun_guard`.

- **Measure.** The sum of the price move of the agent's trades on the same side in the last 60 minutes, plus this trade's. A trade's stored `impactBps` is its fill's slippage against the mid before the trade, fee excluded, not the move of the mid. In constant liquidity the average fill is the geometric mean of the price before and after the trade, so the move is `((1 + impactBps / 1e4)² − 1) × 1e4` bps. The mid moves about twice the slippage, and it is the mid a front-runner trades against. The conversion is `priceMoveBps` in `src/market/price.js`, applied to each trade (after `max(0, …)`) before they are summed.
- **Limit.** It must stay at or below `SUPPORT_FRONTRUN_PCT` (default 80%) of a round trip's fees, that is `2 × totalFee`. With a 1% pool that is 160 bps, and it now bounds the price move (about 80 bps of summed slippage). With a 2% pool it is 320 bps, which the existing `MAX_WINDOW_MOVE_BPS` (300) caps further.
- **Unknowns.** An unknown fee or impact history fails the check: no trade.
- **Placement.** It runs with the other risk checks, after `price_impact` and `window_move`.

With it on, front-running the agent costs more in fees than the agent's trades move the price.

## 5. What stays the same

These limits are enforced in code and support mode does not change them:

- `MIN_TRADE_GAP_SEC` (60 s) and `MAX_TRADES_PER_HOUR` (20);
- the opposite-side gap, never below 10 minutes;
- `MAX_VOLUME_SHARE_PCT` (20% of the pool's 60-minute volume);
- `MAX_NET_BUY_PCT_24H` (20% of capital);
- `MAX_IMPACT_BPS` (100) and `MAX_WINDOW_MOVE_BPS` (300);
- the anti-snipe check;
- the daily-loss pause (5%) and the drawdown kill (15%), whose hard ceilings are 10% and 25%;
- the state machine;
- Claude's caution (its suggestions can only make a trade more careful);
- one trading wallet.

The agent trades more often in support mode because its band is narrower and it buys in downtrends. It never trades faster or larger than these limits allow.

## 6. The budget, and spending the claimed creator fees

### 6.1 The floor

The agent's existing funding cycle claims the creator fees on Montra (`FUNDING_MODE`) and moves `FUNDING_AI_PCT` of them into the trading wallet, up to `AI_MAX_CAPITAL_QUOTE`. Anything over that cap goes to the owner.

While support mode is on:

- every amount the funding cycle moves into the trading wallet is added to `state.support.feesInQuote`;
- every amount it sends from the trading wallet to the owner is added to `state.support.outQuote`.

The floor is:

```
floorQuote = startQuote × (1 − budgetPct / 100) − max(0, outQuote − feesInQuote)
```

Every claimed fee that stays in the wallet is spendable on top of the budget: fees raise the capital but not the floor. A sweep counts against the fees first: a fee that passes straight through to the owner (collected, then swept) is neither spendable nor a loss, so only the part of the sweeps beyond the fees lowers the floor, and a sweep of the wallet's own money is never counted as a loss. Example: a start of 1000, a 10% budget, 300 collected and 300 swept leave the floor at 900 and the budget left at 100.

### 6.2 Switching itself off

Each decision checks the floor before trading. When the capital, valued as the daily-loss check values it, is at or below `floorQuote`, the agent:

- sets support mode off with `offReason: 'budget_spent'`;
- emits a `support` event and a status;
- decides this tick with today's strategy.

The operator turns it on again for a fresh budget from the capital at that moment.

### 6.3 The pauses still pace the spending

- **Daily-loss pause.** The funding cycle raises the day-start capital by each fee it brings in (`src/funding/claim.js`), so spending today's fees counts towards the 5% daily pause. A single sell-off cannot drain the fees in one day.
- **Drawdown kill.** Today the funding cycle also raises the drawdown peak by each fee. While support mode is on it does not, so spending the fees the agent was given does not trip the 15% kill. The peak follows the capital less the fees kept, `max(0, feesInQuote − outQuote)`: a sweep counts against the fees first, as in the floor, so fees that passed through to the owner leave the basis at the capital. The kill still guards the base capital. When support mode turns off, the peak becomes the higher of the stored peak and the capital at that moment.

### 6.4 Settings to fund support mode

To make the claimed fees available, the operator sets:

- `FUNDING_AI_PCT=100`;
- `AI_MAX_CAPITAL_QUOTE` high enough to hold them.

These are existing settings; support mode doesn't change them.

## 7. Settings

| Setting | Default | Allowed | Meaning |
| --- | --- | --- | --- |
| `SUPPORT_MODE_ALLOWED` | `false` | bool | The deployment key (section 3). |
| `SUPPORT_BUDGET_PCT` | 10 | above 0, at most 25 | The budget, as a share of the capital at switch-on (section 6). |
| `SUPPORT_BAND_FEE_MULT` | 1 | 1 to 2 | The band's base, in pool fees (section 4.1). |
| `SUPPORT_EDGE_BPS` | 10 | 0 to 500 | Added to the band's base. |
| `SUPPORT_SELL_MULT` | 1.5 | 1 to 3 | How much larger a rise a sale needs (section 4.2). |
| `SUPPORT_TARGET_TOKEN_PCT` | 60 | 50 to 80 | The inventory target while on. |
| `SUPPORT_FRONTRUN_PCT` | 80 | above 0, at most 100 | The front-running guard's share of a round trip's fees (section 4.3). |

A value outside its range refuses the start, with the variable's name and the range, as the other settings do.

## 8. The learner and Claude

- **Learner auto mode.** The stage 2 learner chases profit, which support mode deliberately gives up. While support mode is on, auto mode does not activate versions; it logs that it skipped. An operator can still activate a version by hand. Support mode then applies over it.
- **Shadow and replay.** They keep judging versions on the base strategy, without the overlay.
- **Claude.** Its intel still runs, and its suggestions apply as they do today.

## 9. Visibility

The public status read gains:

```
support: { on, since, budgetPct, startQuote, floorQuote, budgetLeftQuote, feesInQuote, offAt, offReason }
```

Here `budgetLeftQuote` is the capital less `floorQuote`, never below 0. The live event stream carries `support` events when it turns on or off. The frontend can then say plainly that a market-making agent supports the token, and how much it has left. The lawyer should approve that wording before the site shows it.

## 10. Errors and failure

- An unknown fee, capital or impact history fails closed: no trade, as every risk check does today.
- A support state that can't be read is treated as off.
- The floor check runs before the decision. If the capital is unknown, support mode stays as it is and no trade is made.

## 11. Testing

- **Unit tests:**
  - the band with and without support mode, including the one-fee floor;
  - the sell multiplier and the target;
  - the `trending_down` row;
  - `frontrun_guard` at its limit, over its limit, with an unknown fee and with opposite-side trades (which don't count);
  - the floor arithmetic with fees in and sweeps out;
  - the settings' ranges;
  - the command refused without the deployment key, and off always accepted.
- **Tick-level, in paper mode:**
  - a sell-off in which support mode buys dips within every limit in section 5;
  - the budget spent, so it switches itself off and the next decision is today's;
  - a funding claim while on, which raises `feesInQuote` and the day start but not the peak;
  - a kill, which turns it off.
- **API:**
  - the operator route;
  - the public status fields;
  - learner auto mode skipping while on.

The owner then paper-tests it on the server in paper mode, the way the stage-2 paper test runs today, before anything goes live.

## 12. Out of scope

- **Creator tokens.** S1: later, after the paper test, as an option the creator turns on, with losses taken from the creator's own capital.
- **Live resting bands as support.** These come with stage 3 Part B. When `feat/stage-3` merges, the band-crossing check still applies to support mode's swaps.
- **Randomised timing or size.** Not needed: the front-running guard makes front-running unprofitable whatever the timing.
