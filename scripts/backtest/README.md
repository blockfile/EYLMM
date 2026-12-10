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

The pick offers only tokens launched at least `BT_DUMP_WINDOW_H` + `BT_WINDOW_H` hours (72 by
default) before now, by the launch's own time: a younger token has no room for the warm-up and the
window, and `run.js` would refuse it. It prints how many busy pools were left out as too young.
`--low` and `--high` are not filtered. It looks up launches only for busy pools that Montra's hook
registered (the hook's `poolConfig(poolId)` says it exists), and prints how many those are: the
PoolManager is shared, most pools on it are not Montra's, and no launch names those. A pool whose
read fails is kept for the lookup to decide. While it looks up launches it prints a line a group of 90
pool ids (the group, how many were found, how many ids are left, the calls so far). A token whose
hook, decimals or total supply cannot be read is skipped and printed with its address; one whose
symbol cannot be read (a revert, bytes that are not text) is shown by a short address. Symbols are
printed with control and bidi characters removed.

Both exit 2 on a bad argument or setting (before any chain read) and 1 on a failed read. A read that
fails on the network (a timeout, a dropped connection, an HTTP 5xx) is asked again, up to 4 tries in
all with 1 s, 2 s and 4 s between them; an error the node answers (a revert, a bad parameter) is
not. The one exception is Montra's busy answer to a log query ("this RPC is busy; try again in a
second"): it is asked again twice, 2 s then 4 s apart, before its range is halved. The pick's 48 h
swap count runs in 100,000-block segments, each its own scan; a segment that is still busy past its
scan's budget is scanned again whole. The launch lookups and `run.js`'s swap and fee history carry on
from a range Montra refuses (`scan.js`), in half-size ranges (50,000 blocks, then 25,000, then
12,500) asked at once, for the rest of that read; a launch-lookup group asks only for the pool ids it
has not found. Both wait out a short refusal from Montra (30 s, then 60 s, up to 6 tries; a log read
only once its range is down to 12,500 blocks, the waits starting again after a range is read) before
giving up and failing the run. One read has neither: an override (`--low`, `--high`) whose pool did
not swap in the last 48 h has its newest swap found by a plain scan, which fails on the first
refusal. A run that still fails exits 1 with nothing written, and can simply be run again.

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
| `BT_MIN_NET_PCT` | 1 |

The nine ladder settings map one to one onto the support sim's `SIM_*` settings and pass through its
`readSettings`, so the same rules check them. A refusal names the `BT_*` setting. `SIM_*` values in the
environment are never read. An unknown `BT_*` name is refused. `BT_WINDOW_H` must be above 12 (the
window starts 12 h before the anchor).

`BT_MIN_NET_PCT` is the pick's volume-bot filter, added at the owner's request after the first real
low-cap pick: a busy pool whose 48 h trades net to under this % of their token volume (its buys and
sells cancelling out, as a volume bot's round trips do; that pick's 102 swaps netted exactly 0 tokens)
is not picked, and the pick prints how many were left out. 0 turns it off. Each pick in `pick.json`
carries its `netPct` (null for an override whose pool did not swap in the last 48 h); overrides are
not filtered.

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
   `src/market/ingest.js` pairs them. If a swap in the warm-up or the window still has only a coarse
   time after this, the run stops and names its block.
4. **Replay.** The sim's `viewOf` and `ladderStep`, unchanged, decide at the window's start, after
   each block of real swaps, and at each ladder buy's due time. Each buy is priced exactly
   (`src/learn/replay/impact.js`, Montra's two fees) on the pool as the last real swap left it. The
   bot's buys stay out of what its view sees, so its 24 h high and trigger level come from real
   swaps only, and every real swap is an outside swap. At the window's end an open run closes as
   `run_end`. The warm-up decides nothing, so a run can open at the window's first second when the
   price is already past the trigger (often a launch dump): such a run is labelled
   `openedAtWindowStart` in the JSON and marked in the runs table and the summary, because a bot
   that had been running through the warm-up might not have bought there. Last, the tokens held are
   priced as sold into the pool as the window's last real swap left it
   (`src/learn/replay/impact.js`, the hook's fee from the latest real sell, the LP fee, the price
   impact): the "value if sold at the window's end", next to the value at the last price (the mid),
   which is unchanged. With no tokens it is 0; a quote the pool refuses is reported as "could not be
   priced" with the reason.
5. **Report.** Written to `scripts/backtest/out/<symbol>-<window start>/` (`out/` is git-ignored).

## Outputs

- `backtest.json`: the settings, the window, the result (every buy, every ladder run, HYPE spent,
  tokens held, their value at the last and the lowest price and their value if sold at the window's
  end), and every real swap in the window.
- `swaps.csv`: every real swap in the window and the bot's buys, by time, with PHT and UTC times and
  the transaction. The bot's rows say `bot (replayed)` and have no transaction.
- `backtest-PHT.html` and `backtest-PHT.pdf`: a summary (with the value at the last price and the
  value if sold at the window's end, fees and price impact included), a price chart (1-minute
  closes, the trigger line, the bot's buys marked), the bot's buys, each ladder run and how it
  ended, every real swap during each run (from 1 h before it opened to its end), an hourly summary
  of the rest of the window (an hour a run's table only partly covers keeps the rest as a row
  labelled with its span), and the settings. Times are PHT, 12-hour, with the date in the buys and
  runs tables.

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
- The PoolManager is shared: 34 of 90 pools that swapped in the newest 10,000 blocks were registered
  by Montra's hook. 649 pools swapped at least 100 times in 48 h.
- Old history is slow. A 100,000-block launch query took about 1 s above block 11.4M and 8 s on
  average below it, and one past about 12 s was answered -32603 "Elysium's nodes cannot be reached
  right now; try again shortly" (10 of 116 below 11.5M). Asked again, most answered; one range was
  refused twice at 100,000 blocks and its halves answered. So the pick looks up only the pools
  Montra's hook registered (the others walk to block 0), and a refused range is asked again in halves
  rather than waited for. Busy Montra pools were launched as far back as the first blocks.
- A token's `launchBlock()` is not a block of this chain (about 53M against a head of 21.7M), so
  launches are found by their `TokenLaunched` log.

## Cost

- `pick.js`: one PoolManager-wide `Swap` query per 10,000 blocks of the last 48 h (about 160, each
  about 5 s, so about 15 minutes; it prints a line per 100,000-block segment with the swaps counted so
  far and the calls made), one `poolConfig` read per busy pool and known hook (50 a batch), launch
  lookups by pool id for the registered ones (up to 216 queries per 90 of them, newest first, stopping
  once all are found), and four reads per HYPE-quoted candidate.
- `run.js`: one `Swap` query per 100,000 blocks of the lookback, one `FeeAccrued` query per 100,000
  blocks of the replayed span, a batch of sampled block times, and the token's launch lookup for
  `--token`.

A retried call counts as a call made. At 10 calls a second either can take a few minutes.

## Tests

`npm test` runs them with no network (`test/helpers/noNetwork.js`): `test/backtestSettings.test.js`,
`test/backtestPurity.test.js`, `test/backtestChain.test.js`, `test/backtestHistory.test.js`,
`test/backtestWindow.test.js`, `test/backtestReplay.test.js`, `test/backtestPht.test.js`,
`test/backtestPick.test.js`, `test/backtestReport.test.js`, `test/backtestRun.test.js` and
`test/backtestDocs.test.js`. The real run is manual.
