# Testnet trade patterns (support sim): design

Date: 2026-12-08. Branch `feat/testnet-patterns`. Plan: `docs/superpowers/plans/2026-12-08-testnet-patterns.md`.

## Purpose

The owner is building a manipulation detector. He needs labelled test data. He asked for two bot
patterns, on a test chain only:

- When nobody buys, the bot buys and sells.
- When the chart dumps 35-50% within 24 hours, the bot buys a small amount first. If nobody
  follows, it buys again, a little at a time, to hold the chart up.

The support sim makes these patterns on the local Elysium fork (`scripts/fork-sim`), next to
scripted outside traders. It writes an answer key that labels every transaction. The detector reads
the fork and is scored against the key.

This is test data. It is not a feature of ELYMM. Nothing in it is ever ported to ELYMM's live code.

## Where it lives

- New files under `scripts/fork-sim/` only:
  - pure: `supportLogic.js`, `supportScenario.js`, `supportKey.js`, `supportRun.js`;
  - fork: `supportChain.js`, `supportSim.js`, `supportCheck.js`, and `supportE2E.js` (the one
    end-to-end run, manual);
  - scenarios: `scenario.support.json` (the default) and `scenario.support.window.json` (the 24 h
    window rolling off).
  The fork-sim README gets a section.
- Tests under `test/` only. They never start a fork and never open a socket.
- `src/`, `agent.js`, `server.js`, `learner.js`, `deploy/`, `.env.example`, the runbook and
  `package.json` do not change.

## Behaviour 1: `quiet_round_trip`

- An outside buy is a buy by any wallet that is not the sim's bot wallet, of at least
  `SIM_OUTSIDE_MIN_HYPE` on the pool side. The owner and fee wallets count. Dust and sells are not
  outside buys.
- The quiet clock starts at the last outside buy (or at the sim's start, if later).
- After `SIM_QUIET_MIN` minutes of chain time with no outside buy, the bot buys a random amount
  from `SIM_QUIET_BUY_MIN_HYPE` to `SIM_QUIET_BUY_MAX_HYPE`.
- It holds for a random `SIM_QUIET_HOLD_MIN_SEC` to `SIM_QUIET_HOLD_MAX_SEC` seconds.
- Then it sells exactly the tokens that buy got.
- While the quiet lasts, the next round trip starts `SIM_QUIET_EVERY_MIN` minutes after the last
  one's buy.
- The first outside buy stops new round trips. A round trip already holding still sells.
- No round trip starts while a ladder episode is open. A sell that falls due then waits for the
  episode's end, and the key says so (`deferredBy`).
- The key says why a round trip fired: `quietForMin` (how long it had been quiet) next to
  `quietMinSetting`, and the last outside buy.
- Sizes and holds come from `SIM_SEED` and the round trip's id: the same seed draws the same sizes
  and holds. On the in-memory pool a run repeats exactly. On a fork the pattern repeats, not the
  bytes (see "Repeating a run").

## Behaviour 2: `dump_support_ladder`

- H24 is the highest of the last `SIM_DUMP_WINDOW_H` x 60 one-minute closes (1440 at 24 h), the
  current minute's close so far included. A minute's close is the price after its last swap; a
  minute with no swap keeps the close before it. A minute leaves the window `SIM_DUMP_WINDOW_H`
  hours after it began. Every swap counts, the bot's too. Each decision names the swap whose close
  made H24 (`h24Tx`).
- The trigger level is H24 x (1 - `SIM_DUMP_TRIGGER_PCT` / 100).
- At or below the trigger level, an episode opens. The bot buys `SIM_LADDER_FIRST_HYPE` at once.
- After each buy it waits `SIM_FOLLOW_WAIT_MIN` minutes. If no outside buy came, it buys
  `SIM_LADDER_STEP_HYPE`.
- The episode ends on the first of these, in this order:
  1. `followed`: an outside buy after the opening.
  2. `recovered`: the price is back above the trigger level.
  3. `stop_below`: the price is `SIM_LADDER_STOP_BELOW_PCT` or more below H24 (off by default).
  4. `max_buys`: right after the `SIM_LADDER_MAX_BUYS`-th buy. No wait follows the last buy.
  5. `budget`: right after the buy that left too little for the next full one within
     `SIM_LADDER_MAX_HYPE`. The ladder never makes a cut-down last buy.
  6. `run_end`: the scenario ended.
- With the stop on, the ladder never buys at or past it. A price already that far below H24 opens
  no episode, and the ladder stays armed: a bounce back into the band (at least the trigger, less
  than the stop) opens one.
- The ladder never sells. One episode at a time. After an end, a new episode needs the price back
  above the trigger level first.

## Settings

Defaults, then `SIM_*` in the environment (never a `.env`), then the scenario's `settings`, then
each `set` phase. An unknown `SIM_*` name stops the sim, and so does a `set` while an episode is
open.

| Setting | Default |
| --- | --- |
| `SIM_QUIET_MIN` | 10 (minutes) |
| `SIM_QUIET_EVERY_MIN` | 5 (minutes) |
| `SIM_QUIET_BUY_MIN_HYPE` | 0.05 |
| `SIM_QUIET_BUY_MAX_HYPE` | 0.2 |
| `SIM_QUIET_HOLD_MIN_SEC` | 60 |
| `SIM_QUIET_HOLD_MAX_SEC` | 180 |
| `SIM_OUTSIDE_MIN_HYPE` | 0.015 (ELYMM's `OUTSIDE_SWAP_MIN_QUOTE`, pool side) |
| `SIM_DUMP_WINDOW_H` | 24 |
| `SIM_DUMP_TRIGGER_PCT` | 35 |
| `SIM_LADDER_FIRST_HYPE` | 0.1 |
| `SIM_LADDER_STEP_HYPE` | 0.1 |
| `SIM_FOLLOW_WAIT_MIN` | 5 |
| `SIM_LADDER_MAX_HYPE` | 2 |
| `SIM_LADDER_MAX_BUYS` | 10 |
| `SIM_LADDER_STOP_BELOW_PCT` | 0 (off; else above the trigger and below 100) |
| `SIM_SEED` | `support-sim` |

## The answer key

Files in `scripts/fork-sim/out/` (gitignored):

- `support-key.jsonl`: one record a line, in the order things happened, numbered by `seq`.
- `support-key.csv`: the swap records, one a row; `trigger` is JSON in its cell.
- `support-summary.json`: the fork, the token, the block range, the scenario as run
  (`scenarioFile`, `scenarioContent`, `scenarioSha256`), the `SIM_*` environment (`simEnv`), the
  scenario's `expect`, the settings and their changes, the counts, each episode and round trip,
  `clockAheadSec`, `archive`, and a `detector` block.
- `support-runs/<fromBlock>-<token>/`: a copy of the three files above for each run, so the next
  run does not overwrite it.
- `support-check.json`: `supportCheck.js`'s evidence, next to the key it checked.
- `support-e2e.json`: `supportE2E.js`'s evidence.

Record kinds:

- `swap`: `seq`, `kind`, `label` (`organic`, `quiet_round_trip`, `dump_support_ladder`), `id`
  (`RT1`.. or `E1`..; null for organic), `step` (`quiet_buy`, `quiet_sell`, `ladder_buy_N`, or the
  organic role: `launch`, `pump`, `dump`, `follower`, `recovery`, `noise`), `role` (`bot` for the
  bot), `wallet`, `address`, `side`, `tx`, `block`, `time`, `timeIso`, `hypeIn`, `hypeOut`,
  `tokensIn`, `tokensOut` (decimal strings), `poolQuoteHype` (the Swap event's HYPE),
  `hookFeeHype`, `priceBefore`, `priceAfter` (HYPE per token), `dust`, `outsideBuy`, `trigger`.
  A bot swap's `trigger` is the view it decided on (`now`, `block`, `price`, `h24`,
  `h24MinuteTime`, `h24Tx`, `triggerLevel`, `drawdownPct`) and why it acted: a round trip's
  `quietSince`, `quietForMin`, `quietMinSetting`, `lastOutsideBuyTx`, `everyMin`, `holdSec` (and a
  sell's `heldSec`, `deferredBy`); a ladder buy's `h24AtOpen`, `buyN`, `spentHypeBefore`,
  `followWaitMin`, `waitedSec`, `stopBelowPct`.
- `approve`: an approval before a wallet's first sell. `label`, `id`, `role`, `wallet`, `address`,
  `tx`, `block`, `time`, `timeIso`.
- `failed`: a transaction the chain reverted (`what`: `approve` or `swap`), with `error`. The run
  stopped right after it; an approval that went through before it is an `approve` record.
- `event`: `episode_open` and `episode_end` (`reason`, `buys`, `spentHype`, `followerTx`,
  `openedAt`). Each episode event carries the view at that moment: `block`, `price`, `h24`,
  `h24MinuteTime`, `h24Tx`, `triggerLevel`, `drawdownPct`, `time`, `timeIso`. And
  `settings_changed` (`changes`, `block`, `time`).

A ladder buy, from the in-memory test run (a fork run has real addresses and hashes):

```json
{"seq":19,"kind":"swap","label":"dump_support_ladder","id":"E1","step":"ladder_buy_1","role":"bot","wallet":"bot",
 "address":"0x00000000000000000000000000000000000000b0","side":"buy",
 "tx":"0x0000000000000000000000000000000000000000000000000000000000000086","block":134,"time":1800001683,
 "timeIso":"2027-01-15T08:28:03.000Z","hypeIn":"0.1","hypeOut":"0.0","tokensIn":"0.0","tokensOut":"1262201.569485433725534667",
 "poolQuoteHype":"0.097","hookFeeHype":"0.003","priceBefore":7.671916945431775e-8,"priceAfter":7.698075110285627e-8,
 "dust":false,"outsideBuy":false,
 "trigger":{"now":1800001682,"block":133,"price":7.671916945431775e-8,"h24":1.2799327569961686e-7,"h24MinuteTime":1800000720,
  "h24Tx":"0x000000000000000000000000000000000000000000000000000000000000006e","triggerLevel":8.319562920475096e-8,
  "drawdownPct":40.060000000025475,"h24AtOpen":1.2799327569961686e-7,"buyN":1,"spentHypeBefore":"0.0","followWaitMin":5,
  "waitedSec":0,"stopBelowPct":0}}
```

Its `h24Tx` is RT1's quiet buy: in that run the bot's own buy set the high E1 fell from.

## The default scenario (`scenario.support.json`)

1. `window-end`: wait out the anti-snipe window. The bot never buys inside it.
2. `pump`: trader1-3 buy 32 HYPE. The price goes to about 3x the opening.
3. `quiet-1`: 13 minutes with no outside buy. A round trip at about +10 minutes.
4. `quiet-noise`: trader3 sells 5% and trader5 buys 0.005 HYPE (dust). Neither is an outside buy,
   so the quiet goes on.
5. `quiet-1b`: 10 more quiet minutes. Round trips at about +15 and +20.
6. `hold`: until a round trip holds its tokens.
7. `dump-1`: outside sells to 40% below H24, during that hold. E1 opens and buys 0.1; the held
   round trip's sell waits (`deferredBy` E1).
8. `ladder-1`: ladder buys 2 and 3, five minutes apart.
9. `follower`: trader4 buys 0.5 HYPE. E1 ends `followed`, and the held round trip sells.
10. `recovery-1`: buys back to 25% below H24. The ladder re-arms.
11. `noise-1`, `noise-1b`, `noise-1c`: trader5 and trader6 trade both ways outside any episode
    (buys of 0.02-0.3 HYPE, sells, and trader6 selling all it bought: an outside round-trip
    look-alike). False-alarm data.
12. `dump-2`: sells to 45% below. E2 opens.
13. `noise-2`: a 0.005 HYPE buy (dust) and a sell. Neither is a follower.
14. `ladder-2`: ten buys; E2 ends `max_buys` right after the tenth. Round trips resume.
15. `smaller-budget`: `SIM_LADDER_MAX_HYPE` is 0.5 from here; every buy is still 0.1 HYPE.
16. `recovery-2`: back to 25% below. The ladder re-arms.
17. `dump-3`: to 45% below. E3 opens.
18. `ladder-3`: five 0.1 HYPE buys. A sixth would pass 0.5 HYPE: E3 ends `budget` right after the
    fifth.
19. `quiet-2`: 8 minutes. Round trips.
20. `tail`: trader6 buys 0.3 HYPE.

Its `expect`: labels `organic`, `quiet_round_trip` and `dump_support_ladder`; end reasons
`followed`, `max_buys` and `budget`.

On the in-memory pool this run makes 57 swaps over about 2 hours of chain time: 25 organic (13 of
them noise), 7 round trips (14 swaps; four before the first dump, RT4 held through E1) and 18
ladder buys (E1 3, E2 10, E3 5).

Time moves with `evm_increaseTime`, so 2 hours of chain time take a few minutes.

## The window scenario (`scenario.support.window.json`)

A pump to a high H, a dip to 0.8 H (under the trigger), then 25 hours with no trade, so H leaves
the window and the dip's close is the 24 h high. A sell to 25% below that (40% below the old H)
opens nothing. A sell to 40% below the 24 h high opens E1, which ends `followed` after two ladder
buys. Round trips are off (`SIM_QUIET_MIN` 2000). Its `expect`: labels `organic` and
`dump_support_ladder`, end reason `followed`, one episode.

## Checking a run

`supportCheck.js` reads the key and the pool's swaps over the run's blocks, the way ELYMM's ingest
reads them. First: the key is from this fork (fork block, anvil pid), after its fork block, and on
this token. If not, it stops there and reads nothing more from the chain. Then, on every run:

- the run completed;
- every swap on chain in the run's blocks has exactly one key record, and every keyed swap is on
  chain;
- trader (`tx.from`), side, block, time and pool-side HYPE match the chain;
- every episode opened at or below its trigger level, and ended;
- each round trip sold exactly what its buy got, after its hold, from the bot wallet;
- no round-trip swap landed inside an open episode;
- ladder buys are `SIM_FOLLOW_WAIT_MIN` apart, and an episode's only outside buy is the follower
  that ended it;
- no ladder buy came at or past the deepest-drop stop, when it is on.

Then the coverage checks the scenario's `expect` names: labels, end reasons, the number of
episodes. A scenario of organic trades only names none, and checks out. `--run` checks a kept run
in `support-runs/` while its fork still runs.

## Safety

- TESTNET ONLY. Every provider comes from `connectFork`, every signer from `forkSigner`
  (`safety.js`). The sim adds no other way to reach any network. The fork's chain refuses a signer
  that is not on its own `ForkProvider`, and a read client that is not `readRpc` on its URL.
- It starts only if the guard accepts the fork (loopback, `anvil_nodeInfo`, an `anvil/` client,
  chain 99901) and the fork is the one `out/fork.json` records (`assertEnvOnFork`).
- Throwaway keys only, from `out/wallets.json`. It never reads a `.env` or a keystore.
  `forkSigner` refuses the owner's two real wallets; the sim adds no way around that.
- It trades only a token launched on this fork, after the fork block, by these wallets, with no
  swap in its pool but the launch's first buy.
- It refuses to start, and to warp, while ELYMM runs on the fork. After a run the fork's clock is
  ahead of the wall clock. ELYMM must never be started on that fork.
- A test fails if anything in `src/` or the entry points (`agent.js`, `server.js`, `learner.js`,
  `ecosystem.config.js`, `scripts/check.js`) loads `scripts/`, or names the fork-sim, a support
  module or `createRequire`; and if the deployment or a package script names the fork-sim. The pure
  modules load only each other, `config.js`, `src/learn/random.js` and packages.
- The end-to-end run (`supportE2E.js`) starts only when nothing of the harness runs, stops nothing
  it did not start, and always ends with `fork.js --stop` and `procs.js` exit 0. It is never part of
  `npm test`.

## Pointing the detector at the fork

- RPC `http://127.0.0.1:8545`, chain id 99901.
- The token, pool id, PoolManager, hook and router, the bot wallet and every wallet by name are in
  `support-summary.json`, under `detector`.
- Read from the summary's `fromBlock` to `toBlock`, never below `forkBlockNumber` + 1: anvil
  serves the blocks up to the fork block from the public chain.
- The trader of a swap is the transaction's `tx.from`. The Swap event's sender is the router.
- The wallets were funded with `anvil_setBalance`. No funding transfer is on chain, so there is no
  funder to trace.
- Use block timestamps, not the wall clock. The chain is `clockAheadSec` ahead. Never measure time
  in blocks: a warp is a single block, the fork mines one block a second, and Elysium about ten.
- To watch a run live, read `out/launch.json`'s `token` and `launchBlock` once `launch.js` is done.
- H24 counts the bot's own swaps: a high may be the bot's own buy (`h24Tx`).
- Keep the fork running while the detector reads. `fork.js --stop` throws the chain away;
  `support-runs/` keeps only the key and the summary.
- Score by `tx` against the key: `label` names the pattern, `id` the round trip or episode.

The owner has not yet said how his detector reads trades (RPC, an API, or a file). The fork serves
an RPC; the JSONL and CSV serve a file. An API is deferred.

## Repeating a run

On the in-memory pool a run repeats exactly. On a fork the pattern order, the sizes, the holds and
the settings repeat; addresses, hashes, blocks and timestamps do not, because the block producer's
timing and the public chain move. The summary keeps the scenario as run, its sha256 and the
`SIM_*` environment. To come close, fork the same block (`fork.js --detach --fork-block <N>`) and
reuse the wallets (`accounts.js` without `--new`), while the public RPC still serves that block.
