# Ladder backtest: the Module A dip-buy ladder replayed on real Elysium history

Owner: Ivan. Approved in chat on 2026-12-10 ("go build it test first"). Branch `feat/ladder-backtest`,
from `feat/testnet-patterns` (3638809).

## Goal

Show what the owner's dip-buy ladder (Module A, as the support sim runs it) would have bought on two
real Montra tokens on Elysium (chain 99901): one low market cap and one high market cap. Each runs over
the 48 hours around that token's deepest fall from a 24-hour high. The answer is a table of every buy
with Philippine time (PHT, UTC+8) on a 12-hour clock, a price chart, the ladder's results, and a CSV
and a PDF.

## Decisions (owner's answers)

1. **Real history, not the test chain.** The ladder only. The quiet round trips are never backtested,
   so they are not in this code. This is the owner's own rule set, read-only, run on past data.
2. **I pick both tokens** from the chain and show them to the owner (ticker, address, market cap, swap
   count, window) before the replay runs. The pick is a separate command from the replay.
3. **Window: the biggest dip.** For each token, find the deepest fall from a rolling 24 h high within
   the last 30 days (or since launch, if the token is younger). Replay the 48 h around it:
   - **Anchor.** The first moment, on the way down to that deepest point, when the price reached the
     trigger level (`BT_DUMP_TRIGGER_PCT` below the rolling high). If it never got that far, the
     deepest point itself.
   - **Window.** It starts 12 h before the anchor and runs `BT_WINDOW_H` hours, shifted (never
     shortened) to stay inside the history: no earlier than 24 h after the first swap, no later than
     the last swap.
   - **Warm-up.** The 24 h before the window are replayed too, unscored, so the rolling high is right
     from the window's first second.

## Hard lines

- **Read-only.** The backtest never signs or sends a transaction, and it holds no key. Its RPC client
  allows only `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`, `eth_getLogs`, `eth_call` and
  `eth_getTransactionByHash`. Any other method is refused before a request is made. It also refuses to
  run unless the chain id is 99901.
- **Isolation.** The code lives under `scripts/backtest/`. Nothing in `src/` or any entry point loads
  it, and the existing isolation test covers that. The backtest may load `src/` modules and
  `scripts/fork-sim/supportLogic.js` (pure).
- **No network in `npm test`.** The tests feed made-up swaps. The real run is a manual command.
- **Never print an RPC URL whole.** Print the scheme and host only.
- **The same ladder as the sim.** Reuse `supportLogic.js`'s `viewOf` and `ladderStep`, exported
  unchanged, with the sim's state from `newState`. The fork-sim's tests must still pass.
- **Every number is a setting with the owner's default:**

  | Setting | Default |
  | --- | --- |
  | `BT_DUMP_TRIGGER_PCT` | 35 |
  | `BT_DUMP_WINDOW_H` | 24 |
  | `BT_LADDER_FIRST_HYPE` | 0.1 |
  | `BT_LADDER_STEP_HYPE` | 0.1 |
  | `BT_FOLLOW_WAIT_MIN` | 5 |
  | `BT_LADDER_MAX_BUYS` | 10 |
  | `BT_LADDER_MAX_HYPE` | 2 |
  | `BT_LADDER_STOP_BELOW_PCT` | 0 (off) |
  | `BT_OUTSIDE_MIN_HYPE` | 0.015 |
  | `BT_WINDOW_H` | 48 |
  | `BT_LOOKBACK_DAYS` | 30 |
  | `BT_MIN_SWAPS` | 100 |

  The ladder settings map one to one onto the sim's `SIM_*` settings and pass through its
  `readSettings`, so they are checked by the same rules.

## Parts

1. **Read-only chain client** (`scripts/backtest/chain.js`). It is built on `src/learn/rpc.js`
   (paced; `scanLogs` bounded and split). It has the method allowlist and the chain-id check. It reads
   block times in batches and keeps a block-to-time lookup that interpolates between sampled blocks,
   for coarse scans.
2. **Token pick** (`scripts/backtest/pick.js`, CLI `node scripts/backtest/pick.js`):
   - Read the factory's `TokenLaunched` events and keep only HYPE-quoted pools.
   - Count each pool's swaps over the last 48 h, with one PoolManager-wide `Swap` scan grouped by
     pool id.
   - For pools with at least `BT_MIN_SWAPS` swaps, read the market cap in HYPE: the mid price from the
     pool's `sqrtPriceX96` × the token's total supply.
   - Low cap = the smallest such cap, high cap = the largest.
   - Print both, with ticker, address, pool id, cap, swaps and launch time in PHT. Write
     `scripts/backtest/out/pick.json`.
   - `--low <token>` and `--high <token>` override either pick.
3. **History** (`scripts/backtest/history.js`). It reads one pool's swaps over the lookback, with the
   pool-id topic (100,000 blocks a query). Each swap becomes `{ block, logIndex, time, tx, side,
   poolQuoteHype, tokens, price, sqrtPriceX96, liquidity, fee }`, decoded the way `src/market/ingest.js`
   decodes. Window finding uses coarse times from the interpolated lookup; the replayed 72 h use exact
   block times.
4. **Window finder** (pure, `scripts/backtest/window.js`). It takes the swaps and finds the deepest
   fall below the rolling 24 h high (1-minute closes, as `rollingHigh`), returning the 48 h window
   around it (rule in decision 3), clamped to the history. It also returns the drawdown and its time.
5. **Replay** (pure, `scripts/backtest/replay.js`):
   - Walk the real swaps in chain order. Decide after each swap and at each ladder buy's due time, with
     `ladderStep` and `viewOf` (no round trips, the bot list empty).
   - Price each ladder buy exactly with `src/learn/replay/impact.js` on the pool as it stood at that
     second, Montra's two fees included. A buy at a due time between swaps uses the last swap's pool
     state.
   - Record the buy (HYPE in, tokens out, price before and after, impact) and feed it to `recordFill`.
     The real swaps carry on as recorded. The bot's own price push is not carried into later swaps;
     each buy's impact and their running total are reported instead.
   - At the window's end, close any open episode as `run_end`.
   - Result: buys, episodes (open time, end reason, buys, HYPE), tokens held, value at the window's
     last price and at its lowest price, and the result in HYPE.
6. **Report** (`scripts/backtest/report.js`, CLI `node scripts/backtest/run.js --token <addr>` or
   `--pick low|high`):
   - Write `scripts/backtest/out/<symbol>-<window start>/` holding:
     - `backtest.json` (settings, window, result);
     - `swaps.csv` (every real swap in the window plus the bot's buys, PHT and UTC times, tx);
     - `backtest-PHT.pdf`.
   - The PDF has:
     - a summary;
     - a price chart (1-minute closes, the trigger line, the bot's buys marked);
     - the bot's buys;
     - each ladder run and how it ended;
     - every real swap during each ladder run (from 1 h before it opened to its end);
     - an hourly summary of the rest of the window.
   - Times are PHT, 12-hour. The PDF is printed by headless Chrome from HTML, as the support sim's run
     report was. A missing Chrome is reported, and the JSON and CSV are still written.

## Limits stated in every report

- The replay can't know how real traders would have reacted to the bot's buys.
- The bot's own price push is not carried into later trades (it is shown per buy).
- Market cap is in HYPE (no USD price source is read).

## Testing

- Each pure part is test-first with made-up swaps under `test/helpers/noNetwork.js`:
  - the window finder: a dip inside the lookback, a dip at the edges, no dip, a young token;
  - the replay: an episode followed, recovered, `max_buys`, `budget`, `run_end`, and a buy due between
    swaps priced on the last state;
  - the settings mapping and its refusals;
  - the chain client's method allowlist and chain-id refusal, with a stub transport;
  - the report's PHT formatting at the AM/PM and midnight edges.
- The isolation test still bites. The suite stays green.
- The real run is manual: `pick.js`, shown to the owner, then `run.js` for each token.
