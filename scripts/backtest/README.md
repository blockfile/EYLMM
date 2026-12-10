# Ladder backtest

The owner's dip-buy ladder (Module A, exactly as the support sim runs it) replayed over real Montra
history on Elysium (chain 99901): what it would have bought, when, at what price, and how each ladder
run ended. Spec: `docs/superpowers/specs/2026-12-10-ladder-backtest-design.md`.

It is read-only. It never signs or sends a transaction, holds no key and reads no `.env`.

## Commands

```bash
node scripts/backtest/pick.js                      # choose the low-cap and high-cap tokens
node scripts/backtest/pick.js --low 0x… --high 0x… # or replace either choice
node scripts/backtest/run.js --pick low            # replay the low-cap pick
node scripts/backtest/run.js --pick high           # replay the high-cap pick
node scripts/backtest/run.js --token 0x…           # replay any HYPE-quoted Montra token
```

`pick.js` prints both picks (ticker, address, pool id, market cap in HYPE, swaps in the last 48 h,
launch time in PHT) and writes `scripts/backtest/out/pick.json`. Show the picks to the owner before
running `run.js`. `run.js --pick` reads `pick.json` and refuses to start without it.

Both exit 2 on a bad argument or setting (before anything is read) and 1 on a failed read.

## Settings

Every number is a setting with the owner's default, set in the environment
(`BT_WINDOW_H=72 node scripts/backtest/run.js --pick low`):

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

The nine ladder settings map one to one onto the support sim's `SIM_*` settings and pass through its
`readSettings`, so the same rules check them. A refusal names the `BT_*` setting. `SIM_*` values in the
environment are never read. An unknown `BT_*` name is refused. `BT_WINDOW_H` must be above 12 (the
window starts 12 h before the anchor).

## What a run does

1. **History.** The pool's `Swap` logs over the last `BT_LOOKBACK_DAYS` days (or since launch), by
   pool id: one query per 100,000 blocks.
2. **Window.** The deepest fall below the rolling `BT_DUMP_WINDOW_H` high (1-minute closes, as the
   sim's `rollingHigh`). The anchor is the first swap on the way down at or past the trigger level
   (`BT_DUMP_TRIGGER_PCT` below the high), or the deepest point if the fall never got that far. The
   window starts 12 h before the anchor and runs `BT_WINDOW_H` hours, shifted (never shortened) to
   start no earlier than `BT_DUMP_WINDOW_H` hours after the first swap and to end no later than the
   last. The `BT_DUMP_WINDOW_H` hours before it are the warm-up: replayed, never decided on. A history
   shorter than the warm-up and the window together is refused.
3. **Exact span.** Over the warm-up and the window (an hour either side), exact block times where a
   log carried none, and the hook's fee of each swap from its `FeeAccrued` log, paired as
   `src/market/ingest.js` pairs them.
4. **Replay.** The sim's `viewOf` and `ladderStep`, unchanged, decide at the window's start, after
   each block of real swaps, and at each ladder buy's due time. Each buy is priced exactly
   (`src/learn/replay/impact.js`, Montra's two fees) on the pool as the last real swap left it. The
   bot's buys stay out of what its view sees, so its 24 h high and trigger level come from real swaps only, and every real swap is an outside swap. At the window's end an open run closes as `run_end`.
5. **Report.** Written to `scripts/backtest/out/<symbol>-<window start>/` (`out/` is git-ignored).

## Outputs

- `backtest.json`: the settings, the window, the result (every buy, every ladder run, HYPE spent,
  tokens held, their value at the last and the lowest price), and every real swap in the window.
- `swaps.csv`: every real swap in the window and the bot's buys, by time, with PHT and UTC times and
  the transaction. The bot's rows say `bot (replayed)` and have no transaction.
- `backtest-PHT.html` and `backtest-PHT.pdf`: a summary, a price chart (1-minute closes, the trigger
  line, the bot's buys marked), the bot's buys, each ladder run and how it ended, every real swap
  during each run (from 1 h before it opened to its end), an hourly summary of the rest of the window (an hour a run's table only partly covers keeps the rest as a row labelled with its span),
  and the settings. Times are PHT, 12-hour.

The PDF is printed by headless Chrome (or Edge) from the HTML. Set `CHROME_BIN` to choose the browser.
Without one, the run says so and still writes the JSON, the CSV and the HTML.

## Limits stated in every report

- The replay can't know how real traders would have reacted to the bot's buys.
- The bot's own price push is not carried into later trades (it is shown per buy).
- Market cap is in HYPE (no USD price source is read).

## Read-only rules

- The client (`chain.js`) allows only `eth_chainId`, `eth_blockNumber`, `eth_getBlockByNumber`,
  `eth_getLogs`, `eth_call` and `eth_getTransactionByHash`. Any other method is refused before a
  request is made.
- It refuses to run unless the chain id is 99901.
- It never prints an RPC URL whole: the scheme and host only (a URL may carry a key).
- It is paced at 10 calls a second (a batch of n counts n), 50 calls a batch.
- Nothing in `src/`, the entry points, `ecosystem.config.js`, `deploy/` or the package scripts loads
  or names it (`test/forkSimIsolation.test.js`). The window finder, the replay, the settings and the
  PHT clock are pure (`test/backtestPurity.test.js`).

## The chain, as measured on 2026-12-10

- About 8.9 blocks a second (32,077 blocks an hour over the last 100,000 blocks); the lifetime average
  is about 4.8, so the rate has changed. Block times are read, never assumed.
- Logs carry `blockTimestamp`.
- `eth_getLogs` answers 10,000 blocks a query, or 100,000 when the query names a contract and an
  indexed topic. A filter may list at most 100 addresses and topics, so the pick asks for launches 90
  pool ids at a time.
- About 180 launches an hour and 497 swaps across 134 pools in 5,000 blocks (about 9 minutes) at the
  time measured. Most pools are not busy: the pick keeps those with `BT_MIN_SWAPS` swaps in 48 h.

## Cost

- `pick.js`: one PoolManager-wide `Swap` query per 10,000 blocks of the last 48 h (about 154 at the
  measured rate), launch lookups by pool id (up to 216 queries per 90 busy pools, newest first, stopping
  once all are found), and four reads per HYPE-quoted candidate.
- `run.js`: one `Swap` query per 100,000 blocks of the lookback, one `FeeAccrued` query per 100,000
  blocks of the replayed span, a batch of sampled block times, and the token's launch lookup for
  `--token`.

At 10 calls a second either can take a few minutes.

## Tests

`npm test` runs them with no network (`test/helpers/noNetwork.js`): `test/backtestSettings.test.js`,
`test/backtestPurity.test.js`, `test/backtestChain.test.js`, `test/backtestHistory.test.js`,
`test/backtestWindow.test.js`, `test/backtestReplay.test.js`, `test/backtestPht.test.js`,
`test/backtestPick.test.js`, `test/backtestReport.test.js`, `test/backtestRun.test.js` and
`test/backtestDocs.test.js`. The real run is manual.
