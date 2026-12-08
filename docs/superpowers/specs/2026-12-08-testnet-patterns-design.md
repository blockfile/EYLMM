# Testnet trade patterns (support sim): design

Date: 2026-12-08. Branch `feat/testnet-patterns`. Plan: `docs/superpowers/plans/2026-12-08-testnet-patterns.md`.

## Purpose

The owner is building a manipulation detector. He needs labelled test data. He asked for two bot
patterns, on a test chain only:

- When the chart has no movement, or the last trade was long ago, the bot buys and sells. When
  volume comes, it stops on its own, and it waits for a low-volume chart before it starts again
  (the owner's change of 2026-12-08; see Behaviour 1).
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

The owner changed this behaviour on 2026-12-08 (about 11:00 UTC, in Tagalog):

> "buy and sell naman na kapag nadetect nya na walang movement or matagal na yung last transaction
> magsisimula sya mag buy and sell pero pag nagkaroon na ng volume mag aautomatic stop yung bot
> aantayin nya naman madetect na low volume chart bago mag activate ulit"

That is: when it detects no movement, or that the last transaction was long ago, it starts buying
and selling. When volume comes, it stops on its own. Then it waits until it detects a low-volume
chart before it activates again. It replaces the earlier rule (no outside buy for `SIM_QUIET_MIN`;
the first outside buy stops it). The rule as built:

- An outside swap is a buy or a sell by any wallet that is not the sim's bot wallet, of at least
  `SIM_OUTSIDE_MIN_HYPE` on the pool side. The owner and fee wallets count. Dust is not an outside
  swap. (The ladder's `followed` still needs an outside buy: an outside swap that buys.)
- The bot has two states: STOPPED, the state at the run's start, and ACTIVE.
- It activates (STOPPED to ACTIVE) when either holds:
  - `quiet`: the last outside swap is at least `SIM_QUIET_MIN` minutes of chain time old. The quiet
    clock starts at the last outside swap, even one from before the sim's start; with no outside
    swap yet, at the sim's start. The launch's first buy is an outside swap (0.1 HYPE: low
    volume), so a sim that may first act `SIM_LOW_VOLUME_GAP_MIN` or more after it activates the
    bot at once, before the pump (the README says to start it sooner).
  - `low_volume`: the outside swaps of the last `SIM_LOW_VOLUME_WINDOW_MIN` minutes come to under
    `SIM_LOW_VOLUME_HYPE` pool-side (buys and sells), and the last outside swap is at least
    `SIM_LOW_VOLUME_GAP_MIN` minutes old. Without the gap, the small trade that stopped the bot
    would restart it at once. A swap leaves the window `SIM_LOW_VOLUME_WINDOW_MIN` minutes after
    it, to the second.
  When both hold, the reason is `quiet`.
- While ACTIVE, round trips run. The first starts at the activation: the bot buys a random amount
  from `SIM_QUIET_BUY_MIN_HYPE` to `SIM_QUIET_BUY_MAX_HYPE`, holds it for a random
  `SIM_QUIET_HOLD_MIN_SEC` to `SIM_QUIET_HOLD_MAX_SEC` seconds, then sells exactly the tokens that
  buy got. The next starts `SIM_QUIET_EVERY_MIN` minutes after the previous one's buy.
- The first outside swap after the activation, a buy or a sell, stops it (ACTIVE to STOPPED). A
  round trip whose buy already filled still sells at its hold's end (`afterStop` in the key): the
  bot never keeps the tokens. No new round trip starts while STOPPED.
- No round trip starts while a ladder episode is open. The switch still activates and stops
  underneath (an episode outlasts `SIM_QUIET_MIN`), and an activation's first round trip then
  starts when the episode ends. A sell that falls due during an episode waits for its end, and the
  key says so (`deferredBy`).
- The run's end starts nothing: no activation, no round trip. An activation still open then has no
  stop record.
- The key records each activation (`quiet_activate`, `A1`...) with its reason and the values that
  decided it (`quietSince`, `quietForMin`, `lastOutsideSwapTx`, `outsideVolumeHype`, and the
  settings used), and each stop (`quiet_stop`) with the outside swap that caused it (`stoppedBy`:
  its `tx`, `wallet`, `address`, `side`, pool-side `hype`, `block`, `time`) and the round trip
  holding then (`holding`). Each round trip's records carry its `activationId`.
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
open. A `set` may not change `SIM_OUTSIDE_MIN_HYPE`: what counts as an outside swap is one thing
for the whole run, so the bot's stops, its activations' values and the key's `outsideSwap` flags
all read it the same way.

| Setting | Default |
| --- | --- |
| `SIM_QUIET_MIN` | 10 (minutes) |
| `SIM_LOW_VOLUME_WINDOW_MIN` | 30 (minutes; above 0) |
| `SIM_LOW_VOLUME_HYPE` | 0.5 (pool side; above 0) |
| `SIM_LOW_VOLUME_GAP_MIN` | 5 (minutes; 0 or more, under `SIM_QUIET_MIN`) |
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
  scenario's `expect`, the settings and their changes, `startAt` (when the bot could first act),
  the counts (with `activateReasons` and `stopSides`), each episode and round trip, each
  activation (`activations`: reason, values, round trips, and the swap that stopped it),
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
  `hookFeeHype`, `priceBefore`, `priceAfter` (HYPE per token), `dust`, `outsideSwap` (it would
  stop the bot), `outsideBuy` (it would follow a ladder buy), `trigger`. A bot swap's `trigger`
  is the view it decided on (`now`, `block`, `price`, `h24`, `h24MinuteTime`, `h24Tx`,
  `triggerLevel`, `drawdownPct`) and why it acted: a round trip's buy has `activationId`,
  `activateReason`, `activatedAt`, `quietSince`, `quietForMin`, `lastOutsideSwapTx`, `everyMin`,
  `holdSec`; its sell has `activationId`, `afterStop`, `buyTx`, `holdSec`, `heldSec`,
  `deferredBy`; a ladder buy has `h24AtOpen`, `buyN`, `spentHypeBefore`, `followWaitMin`,
  `waitedSec`, `stopBelowPct`.
- `approve`: an approval before a wallet's first sell. `label`, `id`, `role`, `wallet`, `address`,
  `tx`, `block`, `time`, `timeIso`.
- `failed`: a transaction the chain reverted (`what`: `approve` or `swap`), with `error`. The run
  stopped right after it; an approval that went through before it is an `approve` record.
- `event`: `quiet_activate` (`id` `A1`..., `reason` `quiet` or `low_volume`, `quietSince`,
  `quietForMin`, `lastOutsideSwapTx`, `outsideVolumeHype`, and the settings that decided it:
  `quietMinSetting`, `lowVolumeWindowMin`, `lowVolumeHype`, `lowVolumeGapMin`, `outsideMinHype`);
  `quiet_stop` (same `id`; `activatedAt`, `activateReason`, `stoppedBy`, `holding`);
  `episode_open` and `episode_end` (`reason`, `buys`, `spentHype`, `followerTx`, `openedAt`).
  Each of these carries the view at that moment: `block`, `price`, `h24`, `h24MinuteTime`,
  `h24Tx`, `triggerLevel`, `drawdownPct`, `time`, `timeIso`. And `settings_changed` (`changes`,
  `block`, `time`).

A low-volume activation and a ladder buy, from the in-memory test run (a fork run has real
addresses and hashes):

```json
{"seq":18,"kind":"event","event":"quiet_activate","label":"quiet_round_trip","id":"A3","block":127,
 "price":1.2723187009750124e-7,"h24":1.2799327569961686e-7,"h24MinuteTime":1800000720,
 "h24Tx":"0x000000000000000000000000000000000000000000000000000000000000006e","triggerLevel":8.319562920475096e-8,
 "drawdownPct":0.5948793778061789,"reason":"low_volume","quietSince":1800001608,"quietForMin":5.266666666666667,
 "lastOutsideSwapTx":"0x000000000000000000000000000000000000000000000000000000000000007c","outsideVolumeHype":0.2701594097787946,
 "quietMinSetting":10,"lowVolumeWindowMin":30,"lowVolumeHype":0.5,"lowVolumeGapMin":5,"outsideMinHype":0.015,
 "time":1800001924,"timeIso":"2027-01-15T08:32:04.000Z"}
{"seq":24,"kind":"swap","label":"dump_support_ladder","id":"E1","step":"ladder_buy_1","role":"bot","wallet":"bot",
 "address":"0x00000000000000000000000000000000000000b0","side":"buy",
 "tx":"0x0000000000000000000000000000000000000000000000000000000000000085","block":133,"time":1800001983,
 "timeIso":"2027-01-15T08:33:03.000Z","hypeIn":"0.1","hypeOut":"0.0","tokensIn":"0.0","tokensOut":"1262201.569485395744021871",
 "poolQuoteHype":"0.097","hookFeeHype":"0.003","priceBefore":7.671916945432002e-8,"priceAfter":7.698075110285859e-8,
 "dust":false,"outsideSwap":false,"outsideBuy":false,
 "trigger":{"now":1800001982,"block":132,"price":7.671916945432002e-8,"h24":1.2799327569961686e-7,"h24MinuteTime":1800000720,
  "h24Tx":"0x000000000000000000000000000000000000000000000000000000000000006e","triggerLevel":8.319562920475096e-8,
  "drawdownPct":40.060000000023685,"h24AtOpen":1.2799327569961686e-7,"buyN":1,"spentHypeBefore":"0.0","followWaitMin":5,
  "waitedSec":0,"stopBelowPct":0}}
```

A3 activated 1800 s after the pump's last buy, the moment that buy left the 30-minute window: 5.27
minutes after the last outside swap (trader5's 0.1 HYPE buy, which had stopped A2), with 0.27 HYPE
of outside swaps in the window. The ladder buy's `h24Tx` is RT1's quiet buy: in that run the bot's
own buy set the high E1 fell from.

## The default scenario (`scenario.support.json`)

1. `window-end`: wait out the anti-snipe window. The bot never buys inside it.
2. `pump`: trader1-3 buy 32 HYPE. The price goes to about 3x the opening.
3. `quiet-1`: 13 minutes with no outside swap. The bot activates (A1, `quiet`) at +10 minutes
   and runs a round trip.
4. `stop-on-sell`: trader5 buys 0.005 HYPE (dust: it stops nothing), then trader3 sells 2% (an
   outside sell): A1 stops.
5. `quiet-1b`: 10.5 quiet minutes. A2 activates (`quiet`) and starts a round trip.
6. `hold-1`: until A2's round trip holds its tokens.
7. `stop-on-buy`: trader5 buys 0.1 HYPE during that hold (an outside buy): A2 stops, and the held
   round trip still sells at its hold's end (`afterStop`).
8. `low-volume`: 6 minutes. The pump leaves the 30-minute window; the outside swaps left in it come
   to under 0.5 HYPE, and the last is 5 minutes old: A3 activates (`low_volume`) before the pool is
   10 minutes quiet, and starts a round trip.
9. `hold`: until A3's round trip holds its tokens.
10. `dump-1`: outside sells to 40% below H24, during that hold. A3 stops, E1 opens and buys 0.1;
    the held round trip's sell waits (`deferredBy` E1).
11. `ladder-1`: ladder buys 2 and 3, five minutes apart. The bot activates underneath (A4) but
    starts no round trip during E1.
12. `follower`: trader4 buys 0.5 HYPE. E1 ends `followed`, A4 stops, and the held round trip sells.
13. `recovery-1`: buys back to 25% below H24. The ladder re-arms.
14. `noise-1`, `noise-1b`, `noise-1c`: trader5 and trader6 trade both ways outside any episode
    (buys of 0.02-0.3 HYPE, sells, and trader6 selling all it bought: an outside round-trip
    look-alike). False-alarm data.
15. `dump-2`: sells to 45% below. E2 opens.
16. `noise-2`: a 0.005 HYPE buy (dust) and a sell. Neither is a follower.
17. `ladder-2`: ten buys; E2 ends `max_buys` right after the tenth. The bot activated during E2
    (A5), so a round trip starts at its end.
18. `smaller-budget`: `SIM_LADDER_MAX_HYPE` is 0.5 from here; every buy is still 0.1 HYPE.
19. `recovery-2`: back to 25% below. The ladder re-arms, and A5 stops while its round trip holds.
20. `dump-3`: to 45% below. E3 opens.
21. `ladder-3`: five 0.1 HYPE buys. A sixth would pass 0.5 HYPE: E3 ends `budget` right after the
    fifth. The bot activated during E3 (A6).
22. `quiet-2`: 8 minutes. A6's round trips.
23. `tail`: trader6 buys 0.3 HYPE: A6 stops.

Its `expect`: labels `organic`, `quiet_round_trip` and `dump_support_ladder`; end reasons
`followed`, `max_buys` and `budget`; activation reasons `quiet` and `low_volume`; stops by an
outside `sell` and an outside `buy`; and a stop while a round trip holds (`stopWhileHolding`).

On the in-memory pool this run makes 56 swaps over about 2.2 hours of chain time: 26 organic (14
of them noise), 6 round trips (12 swaps; three before the first dump, RT3 held through E1) and 18
ladder buys (E1 3, E2 10, E3 5). The bot activates six times, five `quiet` and one `low_volume`
(A3); outside swaps stop it twice by a sell (stop-on-sell, dump-1) and four times by a buy
(stop-on-buy, the follower, recovery-2, the tail). RT2, RT3 and RT4 sell after their stop.

Time moves with `evm_increaseTime`, so 2 hours of chain time take a few minutes.

## The window scenario (`scenario.support.window.json`)

A pump to a high H, a dip to 0.8 H (under the trigger), then 25 hours with no trade, so H leaves
the window and the dip's close is the 24 h high. A sell to 25% below that (40% below the old H)
opens nothing. A sell to 40% below the 24 h high opens E1, which ends `followed` after two ladder
buys. The bot never activates (`SIM_QUIET_MIN` 2000 and `SIM_LOW_VOLUME_GAP_MIN` 1999 outlast every
quiet span), so there are no round trips. Its `expect`: labels `organic` and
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
- no ladder buy came at or past the deepest-drop stop, when it is on;
- every round trip's buy lies inside an active span of its own activation (an active span ends at
  the first outside swap after the activation, whatever the stop record says); its sell may come
  after the stop, and its `afterStop` says whether it did;
- every stop names the first outside swap after its activation, as the key has it (its `tx`,
  `wallet`, `address`, `side`, pool-side `hype`, `block` and `time`), and the round trip holding
  then (bought before that swap and not yet sold), and every activation met by an outside swap
  stopped;
- every activation came while the bot was stopped, under the run's settings then (the summary's
  `settings` and each `set` before it, which must be the settings it records), and its reason and
  values (the quiet clock, the last outside swap, the window's volume) agree with the key's swaps.

Then the coverage checks the scenario's `expect` names: labels, end reasons, the number of
episodes, the activation reasons, the sides of the outside swaps that stopped the bot, and a stop
while a round trip held (that round trip selling after it). A scenario of organic trades only names
none, and checks out. The default scenario's run has 1 + 12 + 5 = 18 checks, the window
scenario's 1 + 12 + 3 = 16. `--run` checks a kept run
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
- Score by `tx` against the key: `label` names the pattern, `id` the round trip or episode, and a
  round trip's `activationId` the activation it ran in.

The owner has not yet said how his detector reads trades (RPC, an API, or a file). The fork serves
an RPC; the JSONL and CSV serve a file. An API is deferred.

## Repeating a run

On the in-memory pool a run repeats exactly. On a fork the pattern order, the sizes, the holds and
the settings repeat; addresses, hashes, blocks and timestamps do not, because the block producer's
timing and the public chain move. The summary keeps the scenario as run, its sha256 and the
`SIM_*` environment. To come close, fork the same block (`fork.js --detach --fork-block <N>`) and
reuse the wallets (`accounts.js` without `--new`), while the public RPC still serves that block.
