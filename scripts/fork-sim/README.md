# fork-sim: a local Elysium "testnet" for ELYMM

A rehearsal ground for a Montra launch and for ELYMM. `anvil` forks Elysium mainnet at the latest
block and serves it at `http://127.0.0.1:8545` as chain 99901, with every Montra contract as it is
on the real chain. On it you can launch a token through the real factory, trade it from throwaway
wallets, claim and split its fees, and point ELYMM at it in paper or live mode.

Nothing here reaches the real chain. The scripts talk only to the local fork, through one guard
(`safety.js`). The public RPC is read by anvil alone (`--fork-url`), lazily, for the state it needs.

Plain Node.js (CommonJS), run from the EYLMM repo root. It uses EYLMM's `node_modules` (ethers,
mongodb) and ELYMM's own code to read the pool (`src/market/pool.js`, `src/montra/*`,
`src/learn/rpc.js`), so what the harness sees is what ELYMM sees. There are no `*.test.js` files
here on purpose: `npm test` globs `scripts/**/*.test.js` and must not start a fork.

## Requirements

- Foundry's `anvil` (1.7.1 tested) at `~/.foundry/bin/anvil.exe`, or set `ANVIL_BIN`.
- Node 20 or later, and EYLMM's `npm install`.
- Port 8545 free (or set `FORK_PORT`; the guard then accepts that port only).
- Only to run ELYMM against the fork: the mongod binary that mongodb-memory-server keeps in
  `~/.cache/mongodb-binaries` (7.0.24 is there; or set `MONGOD_BIN`), and port 27018 free (or set
  `MONGO_PORT`).

## Quick start

Everything at once, on a fork of its own that it stops at the end (about 4 minutes, evidence in
`out/selftest.json`):

    node scripts/fork-sim/selftest.js [--window 60] [--time-scale 0.1] [--skip-split]

The guard alone, on a fork of its own, takes about a minute (evidence in `out/selftest.guard.json`):

    node scripts/fork-sim/selftest.js --guard-only

Step by step. Each step reads what the one before wrote in `out/`:

    node scripts/fork-sim/fork.js --detach     # 1. the fork, in the background
    node scripts/fork-sim/accounts.js          # 2. throwaway wallets: code cleared, HYPE set
    node scripts/fork-sim/launch.js            # 3. a token via the real factory: 3%, fee wallet, 60 s anti-snipe
    node scripts/fork-sim/readback.js          # 4. the pool as ELYMM's code reads it (optional)
    node scripts/fork-sim/traders.js           # 5. outside traders (about 10 min; --time-scale 0.1: about 2)
    node scripts/fork-sim/simenv.js            # 6. the env file for ELYMM against the fork (starts nothing)
    node scripts/fork-sim/fork.js --stop       # stop the fork (and its block producer)
    node scripts/fork-sim/procs.js             # nothing of the harness left running (exit 0)

Check the fork at any time with `node scripts/fork-sim/fork.js --status`.

A new fork starts from the latest real block. A token launched on an earlier fork does not exist
on it, so run `launch.js` again after every new fork. `accounts.js` funds the same wallets again.

## Safety

Every script gets its provider from `connectFork(url)` and every signer from `forkSigner(provider,
key)`, both in `safety.js`, and both run the guard first:

1. **The URL.** Only `http://127.0.0.1:<FORK_PORT>` or `http://localhost:<FORK_PORT>` passes. That
   means no https, no other host or port, no credentials, and no path, query or hash. Anything else
   is refused before a request is made, so these scripts never ask the public RPC anything.
2. **The node.** The node at that URL must answer `anvil_nodeInfo` with an environment. That method
   is anvil-only, and a real Elysium node does not have it. The node must also call itself
   `anvil/...` (`web3_clientVersion`) and answer chain id 99901.
3. **Every send.** The provider (`ForkProvider`) runs check 2 again right before every
   `eth_sendRawTransaction`, `eth_sendTransaction` or signing call. A node swapped in behind the
   port later is caught too.
4. **No redirect.** Neither the probe nor the provider follows a redirect. fetch's default, and
   ethers' `FetchRequest`, would POST the same body (a signed transaction too) again to wherever a
   307/308 points. A fork never redirects, so a node that does is refused.
5. **One way in.** A `ForkProvider` can only be made by `connectFork`. A signer needs a
   `ForkProvider`. The harness's own ELYMM read client (`createRpc`) is made only after
   `assertLocalFork(url)`, and always with `allowSend: false`.
6. **No real key.** Every key is made at runtime with `Wallet.createRandom()` and kept in
   `out/wallets.json` (gitignored). `forkSigner` refuses the owner's two real wallets as signers,
   whatever key it is handed. One is `0x150E78bD91440eB9bdb72361A9ac08148Ac71761`, the bot's real
   trading wallet. The other is `0x6Ec15Ee6395c9D072c95BC60e3BfD3b31b463fB0`, the TFG wallet. No
   anvil default account is used: those keys are public, and on real chains they are
   EIP-7702-delegated to sweepers. Nothing here reads a `.env`.
7. **Clean accounts.** Before a wallet is used, its code is cleared with
   `anvil_setCode(address, "0x")` and its balance set with `anvil_setBalance`. Both happen on the
   fork, after the guard.

Why throwaway keys matter even on a fork: the fork answers the real chain id 99901, so a
transaction signed for it is also valid on Elysium. A throwaway key holds nothing on Elysium, so a
replay of its transactions can do nothing there. Never put a real key in `out/wallets.json`.

**ELYMM is behind the same guard.** ELYMM signs and sends on its own: its RPC client
(`src/rpc/client.js`) posts every `eth_sendRawTransaction` with `fetch` to `MONTRA_RPC_URL`, and it
never asks the node what it is. So the harness starts it only through `elymm.js`, which uses
`elymmLaunchSpec`, and never changes `src/`:

- **Checked before the start.** Right before each spawn, `elymmLaunchSpec` checks both RPC URLs
  with `assertLocalFork`. The probe must match `out/fork.json`: the same URL and the same fork
  block. The recorded anvil must still be the recorded process (`procs.js`). So ELYMM can only
  point at the fork this harness started, whatever else answers on 127.0.0.1:8545.
- **The guard inside ELYMM.** The spec runs `node --require scripts/fork-sim/elymmGuard.js
  agent.js` (or `server.js`). The preload replaces `fetch` before any ELYMM module loads. The new
  `fetch`:
  - reaches the fork's origin only. Any other URL is refused before a request is made. That covers
    `MONTRA_RPC_URL`, `READ_RPC_URL`, and any URL setting `src/config.js` gains later.
  - never follows a redirect.
  - probes the node, with the real fetch, before the first request, before every body that holds
    `eth_send*`, `eth_sign*` or `personal_sign`, and every 30 s. The node must be anvil, on chain
    99901, with the fork block the harness started ELYMM on.
- **What happens on a mismatch.** If something else answers at the fork URL (another node, another
  fork, a redirect), every request is refused and the process exits with code 3. If nothing
  answers, requests are refused; after 10 minutes of that, the process exits too.
- **No other way out.** http, https, http2 and WebSocket clients are refused (ELYMM uses none).
  Raw sockets may connect to loopback only (the fork and the local mongod).
- **No other way to start it.** The preload refuses to start without its settings, with any other
  node flag, or with `NODE_OPTIONS` or a proxy variable set.

The sim env adds its own checks. `assertSimEnvSafe` refuses an env that:

- has RPC URLs that are not the fork,
- points at a MongoDB that is not local,
- has a keystore set,
- carries keys that are not the sim's, or
- sets `NODE_OPTIONS`, a proxy variable or the guard's own `FORKSIM_*` settings.

`elymmLaunchSpec` also keeps the real `.env` out (see "Running ELYMM against the fork").

The self-test checks the guard. The public RPC URL and eight bad URLs are refused, with zero
requests made. Four fake local nodes are refused:

- a node without `anvil_nodeInfo`,
- a node that calls itself Nitro,
- an anvil on chain 1,
- a node that redirects (the redirect target gets nothing).

The self-test then checks the guard inside a process started the way ELYMM is, using ELYMM's own
`createRpc`:

- The public RPC, another port, another host, raw sockets, http(s) and WebSocket are refused
  before any request.
- A redirect is never followed.
- A node that is not anvil, or a fork of another block, ends the process.
- A start without the settings, with another node flag, with `NODE_OPTIONS`, or with an RPC URL
  that is not the fork is refused.
- On the fork, reads are answered, and a send is probed first.
- `elymmLaunchSpec` refuses any fork but the recorded one.

`node scripts/fork-sim/selftest.js --guard-only` runs just these checks on a fork of their own, in
about a minute.

## The pieces

| File | What it does |
| --- | --- |
| `config.js` | Shared constants (chain 99901, registry, port, the forbidden signers) and the `out/` helpers |
| `safety.js` | The guard: `checkUrl`, `assertLocalFork`, `connectFork`, `forkSigner`, `ForkProvider` |
| `fork.js` | Starts, watches and stops anvil and the block producer |
| `chainMocks.js` | The ArbSys stand-in at `0x64` |
| `accounts.js` | Throwaway wallets: made, code cleared, funded |
| `montra.js` | Montra helpers: menu rows, address predictions, fee fields, sends, quotes, swaps |
| `launch.js` | A token launch through the real factory, like the owner's launch tooling |
| `traders.js` + `scenario.default.json` | Scenario-driven outside traders through ELYMM's router |
| `readback.js` | The pool and its swap logs, read with ELYMM's own code |
| `simenv.js` | The env file for ELYMM against the fork, and `elymmLaunchSpec` (it starts nothing) |
| `elymmGuard.js` | The guard inside ELYMM, preloaded with `node --require` |
| `elymm.js` | Starts, records and stops ELYMM's `server.js` and `agent.js` against the fork |
| `mongo.js` | A throwaway local mongod for ELYMM runs |
| `procs.js` | Finds and stops the harness's processes by identity; the final "nothing left" check |
| `selftest.js` | Everything above, with evidence (`--guard-only`: the guard alone) |
| `elymmGuardCheck.js` | The self-test's probe inside a guarded process (not a test of `npm test`) |

### fork.js

    node scripts/fork-sim/fork.js [--detach] [--fork-block N] [--block-time 1] [--port 8545]
    node scripts/fork-sim/fork.js --status
    node scripts/fork-sim/fork.js --stop

Starts anvil as follows:

- forked from `https://rpc.montramarkets.xyz` at the latest block, or `--fork-block`
- `--chain-id 99901`
- on `127.0.0.1` only
- `--gas-limit 32000000` (Elysium's)
- `--block-base-fee-per-gas 500000000` (Elysium's 0.5 gwei)
- patient retries, and `--compute-units-per-second 150`, so the public RPC is read politely

Without `--detach` it runs in the foreground until Ctrl-C. `--detach` starts a small supervisor
process (`fork.js --supervise`) that owns anvil and the block producer, then returns once the fork
is ready. `--stop` ends both.

`out/fork.json` names the processes from the moment they exist. `--detach` writes the supervisor's
pid right after spawning it. The supervisor adds anvil's pid right after spawning anvil, and the
full record follows once the fork is ready. So a `--stop` during a start finds what is starting.

`--detach` refuses, before it starts or records anything, when the port is busy or when the record
names a process that still runs as recorded (or runs but cannot be checked). A start that fails says
so (`failedAt` in the record, and the cause from the supervisor's log), stops what it started, and
exits 1. It stops through the record, and stops its own supervisor only while that child has not
exited, so never a pid another process got since. `mongo.js --detach` does the same.

`--stop` acts only on the processes the record names, and only while each one is still that process
(see "Stopping and the final check"). After the stop the record keeps no pid and says `stoppedAt`,
so a later `--stop` has nothing to act on. `--stop` exits 1, naming what is left, if a recorded
process is still running or the port still answers.

Two things make the fork behave like Elysium:

- **The block producer.** Anvil runs with `--no-mining`. Once a second, the producer sets the next
  block's base fee to 0.5 gwei (`anvil_setNextBlockBaseFeePerGas`), then mines it (`evm_mine`).
  See "Findings" for why. Blocks exist only while `fork.js` or its supervisor runs: if it dies,
  sent transactions sit in anvil's pool unmined. `--status` tells.
- **The ArbSys stand-in.** Elysium is an Arbitrum-style rollup. Its precompiles live in the node,
  so the fork gets `0xfe` (INVALID) at `0x64` and `0x6c`. `chainMocks.js` puts a small contract at
  `0x64` that answers:
  - `arbBlockNumber()` (the block number)
  - `arbChainID()` (99901)
  - `arbOSVersion()` (116)
  - `arbBlockHash(n)`

  Anything else reverts with "ArbSys mock (fork-sim): function not supported". Nothing in Montra
  or ELYMM calls it (see "Findings"). It only keeps an `eth_call` to ArbSys answering as on
  Elysium.

Writes `out/fork.json` and `out/anvil.log`, plus `out/fork-supervisor.log` when detached. The
other scripts find the fork URL in this order: `--rpc`, then `FORK_URL`, then `out/fork.json`,
then `http://127.0.0.1:8545`. The guard checks it whichever way it came.

### accounts.js

    node scripts/fork-sim/accounts.js [--traders 6] [--new] [--fee-is-owner]

Makes (or reuses, from `out/wallets.json`) the throwaway wallets, clears their code and sets their
balances:

| Wallet | HYPE |
| --- | --- |
| owner (creator) | 25 |
| fee | 2 |
| bot | 20 (the plan's 10-20 HYPE budget) |
| trader1..N | 100 each |

`--new` makes new keys. With `--fee-is-owner`, the fee wallet is the owner wallet. That mirrors the
real plan, where the TFG wallet launches, takes the fees and is the cold reserve. A layout change
(other `--traders` count or `--fee-is-owner`) makes new wallets.

### launch.js

    node scripts/fork-sim/launch.js [--route single|split] [--window 60] [--first-buy 0.1]
        [--tier 3] [--name "Fork Sim"] [--symbol FSIM] [--config-id N]

Launches the way the owner's launch tooling does it (montra-launcher `jobs/preflight.js` and
`jobs/launch.js`, re-implemented here and read-only; nothing of montra-launcher runs):

1. Checks that launches are on.
2. Picks the menu row for (HYPE, tier, window). Several matches are refused, not guessed.
3. Checks that the fee recipients have no code.
4. Predicts the token address locally (CREATE2 of an EIP-1167 clone) and by the factory, and
   requires both to agree. Predicts the pool id, and the splitter for a split.
5. Quotes the creator's first buy with the `FirstBuySlippage` probe (minOut = max reverts with the
   real output), then sets a 99% minimum.
6. Simulates the launch from the owner wallet, then sends it.
7. Checks the receipt:
   - `TokenLaunched` matches the prediction
   - `Initialize` hashes to the pool id
   - the hook is one the registry names
   - for a split, `FeeSplitterDeployed` is the predicted splitter

The fee routes:

- `--route single`: the fee wallet is the only fee recipient. The fee is not locked.
- `--route split`: a FeeSplitter, bot 8,000 / fee wallet 2,000. The fee is locked for good.

`--window` is the anti-snipe window in seconds: 0, 5, 10, 30, 60, 300, 900 or 1800 (Montra's
menu). The metadata URIs are placeholders, and nothing is uploaded to Montra's API. Writes
`out/launch.json` with the token, pool id, pool key, hook, every Montra address, the fee route and
the anti-snipe schedule.

### traders.js

    node scripts/fork-sim/traders.js [--scenario file] [--time-scale 1] [--repeat 1]
        [--slippage-bps 1000] [--append]

Real swaps through the same `LaunchRouter.swapExactIn` that ELYMM uses. A buy sends HYPE as value.
A sell approves the router first. The bot wallet never trades here: it is ELYMM's.

The default scenario (`scenario.default.json`, 25 swaps):

| Phase | What happens |
| --- | --- |
| snipe | 4 buys inside the anti-snipe window |
| (window end) | waits on the chain clock for the window to end |
| early | 3 buys |
| dump | 4 sells close together |
| pause | 120 s of nothing |
| recovery | 4 buys |
| quiet | 240 s of nothing; ELYMM must not trade into it |
| owner | 3 trades by the owner wallet; excluded, never outside flow |
| dust | 4 trades under 0.015 HYPE (ELYMM's `OUTSIDE_SWAP_MIN_QUOTE`) |
| tail | 3 ordinary trades |

The flags:

- `--time-scale` multiplies every gap and wait. The anti-snipe window is always waited out on the
  chain clock.
- `--repeat N` runs the phases after the window N times, for a longer rehearsal.

**Scenario format.** A phase gives exactly one of:

- `trades`: a list of `{ wallet, side, hype | pct }`, with `gapSec` before each trade
- `waitSec`
- `waitFor: "window-end"`

The wallet is `owner`, `fee` or `traderN`. A buy names the HYPE it spends. A sell names a share of
the wallet's tokens (`pct`) or the HYPE it should bring (`hype`).

Each swap is printed and appended to `out/swaps.jsonl` with these fields:

- `phase`, `wallet`, `address`, `side`
- `hype` (paid for a buy, received for a sell) and `tokens`
- `poolQuoteHype`: the pool-side HYPE in the PoolManager's `Swap` event, which ELYMM reads
- `hookFeeHype`: the hook's `FeeAccrued`
- `buyFeePipsBefore`: the anti-snipe rate at the head block when the trade was prepared. The fee
  actually charged is `hookFeeHype`.
- `block`, `time`
- the flags `inWindow`, `owner` and `dust`
- `tx`, `gasUsed`

### readback.js

    node scripts/fork-sim/readback.js

Runs ELYMM's `resolvePool`, `readPool` and `quoteExactInAt` on the launched token, and checks them
against `out/launch.json`: the token, pool id, hook, key, router, native quote and symbol. Then it
scans the pool's logs the way ELYMM's ingest does (PoolManager `Swap` and hook `FeeAccrued`, with
topic1 = pool id, and the trader taken from `tx.from`). `ingest.js` itself is not loaded, because
it needs MongoDB.

### simenv.js

    node scripts/fork-sim/simenv.js [--live-allowed] [--set KEY=VALUE ...] [--mongo-uri URI]

Writes `out/elymm.sim.env` from `out/launch.json` and `out/wallets.json`, and checks it with
`assertSimEnvSafe` and with ELYMM's own `loadConfig`. Then it makes the launch spec against the
running fork and prints the command `elymm.js` would use. It starts nothing.

| Setting | Value |
| --- | --- |
| `MONTRA_RPC_URL`, `READ_RPC_URL` | the fork |
| `TOKEN`, `REGISTRY` | the launch |
| `MONGODB_URI` | the local mongod (`mongodb://127.0.0.1:27018`) |
| `MONGODB_DB` | `elymm_forksim` |
| `LIVE_SWAPS_ALLOWED`, `LIVE_FUNDING_ALLOWED` | `false` (paper, as the real start) |
| `PAPER_START_QUOTE` | 20 |
| `MIN_TRADE_QUOTE` | 0.02 |
| `MAX_TRADE_QUOTE` | 1 (the plan: at most 1 HYPE a trade) |
| `MAX_NET_BUY_PCT_24H` | 20 (the plan: net buying at most 20% a day) |
| `FUNDING_MODE` | `recipient` (single route) or `splitter` (split route, with `SPLITTER`) |
| `FUNDING_AI_PCT` | 80 |
| `AI_MAX_CAPITAL_QUOTE` | 20 |
| `OWNER_ADDRESS` | the fee wallet (the cold reserve) |
| `EXCLUDED_WALLETS` | owner and fee |
| `TRADING_PRIVATE_KEY` | the sim bot key |
| `FEE_PRIVATE_KEY` | the sim fee key, single route only |
| `TRADING_KEYSTORE`, `FEE_KEYSTORE`, `KEYSTORE_PASSPHRASE`, `ANTHROPIC_API_KEY` | set blank on purpose |
| `OPERATOR_API_KEY` | random |
| `PORT` | 3299 |

The flags:

- `--live-allowed` sets the deployment half of both live switches to `true`. The agent still
  trades on paper until the runtime half is turned on through the operator API.
- `--set` changes any other setting, for example `TICK_MS=5000`. It is never allowed to set a key,
  the RPC URLs, the database URI, `TOKEN` or `REGISTRY`.

### mongo.js

    node scripts/fork-sim/mongo.js --detach [--fresh]
    node scripts/fork-sim/mongo.js --status
    node scripts/fork-sim/mongo.js --stop

A throwaway mongod for ELYMM: the cached 7.0.24 binary, on `127.0.0.1:27018`, with its data in
`out/mongo/`.

- `--fresh` empties `out/mongo/` first, for a new ELYMM history.
- `--stop` shuts it down cleanly, or kills it if it does not answer. It acts only while the pid in
  `out/mongo.json` is still that mongod. The image name proves nothing here: ELYMM's tests run the
  very same binary through mongodb-memory-server. The `shutdown` command goes only to a server that
  reports the recorded pid and data directory. Then the record keeps no pid. `--stop` exits 1 if the
  mongod or the port is left.

A standalone mongod is enough: ELYMM uses no transactions or change streams. ELYMM's
`ensureIndexes` was checked on it (14 collections).

## Files in out/ (gitignored)

| File | Contents |
| --- | --- |
| `fork.json` | URL, port, fork block, the supervisor and anvil pids with their start times, and `ready`/`stoppedAt` (plus `failedAt` after a failed start, `stopFailedAt` when a stop left something) |
| `anvil.log`, `fork-supervisor.log` | the fork's output |
| `wallets.json` | the throwaway keys; worthless off the fork, never to be funded on a real chain |
| `launch.json` | the last launch (`selftest.js` also writes `launch.split.json`) |
| `swaps.jsonl` | one line per trader swap |
| `elymm.sim.env` | the env for ELYMM against the fork; throwaway keys |
| `elymm-cwd/` | the empty directory ELYMM must run in (no `.env`) |
| `elymm.json`, `elymm-server.log`, `elymm-agent.log` | ELYMM's processes (entry, pid, start time) and their output |
| `mongo.json`, `mongod.log`, `mongo/` | the local mongod |
| `selftest.json`, `selftest.guard.json` | the last self-test's evidence, and the last `--guard-only` run's |

## Running ELYMM against the fork (for the runner)

ELYMM reads swaps from the block it starts at ("a first start begins at the current block",
`src/agent/marketStep.js`). It must therefore be running before the outside traders trade. The
token must exist before ELYMM starts (`TOKEN`). So the order is: launch, then ELYMM, then traders.
Use a long enough anti-snipe window to get ELYMM up inside it. `--window 300` leaves five
minutes. With `--window 60`, start ELYMM at once.

    node scripts/fork-sim/fork.js --detach
    node scripts/fork-sim/accounts.js --new --fee-is-owner     # the real plan's one-wallet layout (or leave the flag off)
    node scripts/fork-sim/launch.js --window 300
    node scripts/fork-sim/mongo.js --detach --fresh
    node scripts/fork-sim/elymm.js --detach                    # server.js and agent.js, paper; --live-allowed to rehearse going live
    node scripts/fork-sim/traders.js                           # once the agent is up (out/elymm-agent.log)
    # ... watch ELYMM (elymm.js --status, the logs, the API on port 3299) ...
    node scripts/fork-sim/elymm.js --stop                      # first: the agent holds the keys and the DB lock
    node scripts/fork-sim/mongo.js --stop
    node scripts/fork-sim/fork.js --stop
    node scripts/fork-sim/procs.js                             # the final check: exit 0 = nothing left

`elymm.js --detach` takes the same `--set KEY=VALUE` and `--live-allowed` as `simenv.js`, and
`--entry agent|server` to start just one. It writes the sim env, checks it with ELYMM's own
`loadConfig`, and checks that the mongod answers. Then it starts `server.js` (no key), then
`agent.js`, each through `elymmLaunchSpec`, and waits until each logs its start line. Each pid goes
into `out/elymm.json` the moment it is spawned. If any step fails, whatever did start is stopped
again. It refuses to start while ELYMM from an earlier start is still running.

**Start ELYMM only through `elymm.js` (or `elymmLaunchSpec`).** `agent.js` and `server.js` call
`require('dotenv').config()`, which reads `<cwd>/.env`. Run from the repo root, that is the real
`.env`: its keystore settings would beat the sim key (a keystore wins over a raw key in
`src/wallets.js`), and its other settings would fill every variable the sim leaves unset.
`elymmLaunchSpec` avoids all of this, and puts ELYMM behind the guard (see "Safety"):

- It runs ELYMM in `out/elymm-cwd/`, which has no `.env`, and refuses to run if one appears there.
- It sets every key variable explicitly, blank where unused. dotenv never overrides a variable
  that is already set.
- It passes only the sim env plus the OS variables Node needs, never the parent's environment.
- It preloads `elymmGuard.js`, pinned to the fork it has just probed and matched to `out/fork.json`.

Do not copy `elymm.sim.env` next to `agent.js`, and do not run ELYMM from the repo root. A runner
that drives ELYMM from its own script uses `elymm.js`'s functions, which record every pid:

    const { startElymm, stopElymm } = require('./scripts/fork-sim/elymm');
    const { overridesFromFlags } = require('./scripts/fork-sim/simenv');
    try {
      // The fork URL comes from forkUrlFromArgs() (--rpc, FORK_URL, out/fork.json), never a literal,
      // and the spec is made only for the fork out/fork.json names.
      await startElymm({ entries: ['server', 'agent'], overrides: overridesFromFlags({ liveAllowed: false }) });
      // ... run traders.js, watch ...
    } finally {
      await stopElymm();   // the agent first; exits 1 (process.exitCode) if anything is left
    }

A runner that must spawn ELYMM itself gets the spec with `await elymmLaunchSpec({ env, wallets,
entry })`, right before the spawn. `env` comes from `writeSimEnv({ url: forkUrlFromArgs(), ... })`.
The runner must add the pid to `out/elymm.json` at once, as `startElymm` does, or `elymm.js
--stop` will not stop it. It will only report it.

**Going live on the fork.** Live mode needs both halves of a switch:

1. The deployment half comes from the environment: `simenv.js --live-allowed`, or the overrides
   above.
2. The runtime half comes from the operator API on `server.js`:

       POST http://127.0.0.1:3299/api/operator/live
       x-api-key: <OPERATOR_API_KEY from out/elymm.sim.env>
       { "swaps": true, "funding": true }

The agent applies the command on its next tick (`TICK_MS`, 5 s by default). On the fork, "live"
sends real transactions, but only to the fork, from the sim bot wallet. Paper mode needs neither.

Notes for the runner:

- **Addresses.** ELYMM excludes the owner and fee wallets (`EXCLUDED_WALLETS`).
  `OWNER_ADDRESS` is the fee wallet, the cold reserve; with `--fee-is-owner` it is the owner
  wallet itself, as in the real plan. Funding in `recipient` mode claims with `FEE_PRIVATE_KEY`
  (the sim fee key). In `splitter` mode the bot collects its 80% from the splitter.
- **Keys.** In paper mode ELYMM reads no key at all (`src/wallets.js`). ELYMM's own `loadWallets`
  was checked on the sim env with `--live-allowed`. It picks the sim bot as the trading wallet and
  the sim fee wallet as the fee wallet.
- **Claude intel is off.** With `ANTHROPIC_API_KEY` blank, the agent reads the market by rules
  only. `simEnv` refuses that key as an override on purpose, so a real key never lands in
  `out/elymm.sim.env`.
- **Do not run `learner.js` against the fork.** It builds a history corpus over many blocks. On
  the fork, every block before the fork block is fetched from the public RPC through anvil.
- **ELYMM ends with its fork.** If the fork is stopped and another one comes up on the port, an
  ELYMM still running exits on its next request (exit 3, "not the fork ELYMM was started on").
  If nothing answers for 10 minutes, it exits too. The API server makes no RPC request, so it
  stays until `elymm.js --stop`.
- **Stop everything at the end, on errors too,** in this order: `elymm.js --stop`, `mongo.js
  --stop`, `fork.js --stop`. Each exits 1 and names what is left if it cannot stop something.
  Then run the final check, `node scripts/fork-sim/procs.js`. It lists every process that looks
  like the harness's, whatever the records say:
  - node with the guard preloaded (ELYMM), or running `fork.js` or any other fork-sim script,
  - anvil on chain 99901,
  - mongod on `out/mongo/`.

  It also checks ports 8545, 27018 and 3299, and exits 1 if anything is left. By hand:

      powershell -NoProfile -Command "Get-CimInstance Win32_Process -Filter \"Name='node.exe' OR Name='anvil.exe' OR Name LIKE 'mongod%'\" | Where-Object CommandLine -match 'fork-sim|EYLMM\\(agent|server)\.js|--chain-id 99901' | Select-Object ProcessId,CommandLine"

## Stopping and the final check

A pid in `out/fork.json`, `out/mongo.json` or `out/elymm.json` is only a hint. Once the process is
gone, Windows gives the number to the next process that starts. So `fork.js`, `mongo.js` and
`elymm.js` never stop a process by its pid alone. Before a kill, `procs.js` reads the process's
command line and creation time (`Get-CimInstance Win32_Process`; `ps` elsewhere), and both must
match the record:

| Process | Its command line must have | And it started |
| --- | --- | --- |
| the fork's supervisor | `fork-sim\fork.js` and `--supervise` | no later than the record (plus 2 s of clock slack) |
| anvil | `--chain-id 99901 --host 127.0.0.1 --port <port>` | no later than the record |
| mongod | `--dbpath <fork-sim>\out\mongo --port <port> --bind_ip 127.0.0.1` | no later than the record |
| ELYMM | `--require <fork-sim>\elymmGuard.js <EYLMM>\agent.js` (or `server.js`) | no later than the record |

The records are written right after each spawn. So a process that started later than its record is
a newer process that got the same pid, and it is left alone and named. A process that cannot be
checked is not stopped, and the stop exits 1. A new start does not overwrite its record either. A
guarded ELYMM process that `out/elymm.json` does not name is reported by `elymm.js --stop` (exit 1),
never killed. A kill ends that one process (`taskkill /F` without
`/T`). Anvil, the supervisor's one child, is not detached: it sits in the supervisor's job object and
ends with it. A tree kill by a reused pid could take a stranger's children. After a stop, the record
keeps no pid and says `stoppedAt`, and a record that says `stoppedAt` is never acted on again.

## Findings and quirks

- **The base fee must be held, not just set.** Anvil lowers the base fee by 12.5% for every empty
  block (EIP-1559), down to a few wei within minutes. Elysium holds it at 0.5 gwei. A keeper that
  reset it between anvil's own timed blocks lost the race while anvil was busy reading fork state.
  The fee decayed (0.5 to 0.13 gwei, measured on 2026-12-08), then jumped back. Every transaction
  priced on the decayed fee was then refused with "max fee per gas less than block base fee". ELYMM
  prices at twice the latest base fee, so it would fail the same way. Hence `--no-mining` plus the
  block producer, which sets the fee and then mines. The self-test checks the result: consecutive
  blocks one second apart, each at 500000000 wei.
- **Fee fields.** Sends use type 2, a tip of 0 and a max fee of twice the base fee, as ELYMM does
  (`src/send/fees.js`). This stops ethers adding its default 1 gwei tip.
- **The chain clock is the wall clock.** Every block is stamped "now", so ELYMM's real-time windows
  (24 h net-buy cap, quiet periods, trade gaps) line up with the chain. Do not use
  `evm_increaseTime`: ELYMM's `Date.now()` would then disagree with the chain.
- **Block cadence differs.** Elysium makes about 10 blocks a second. Its block number advanced
  9.6-9.8 a second between the three forks made on 2026-12-08. The fork makes one block a second.
  Montra's anti-snipe window and ELYMM's rules run on timestamps, so they behave the same.
  Anything counted in blocks (log ranges, `MAX_BLOCKS_INDEXED`, a lookback in blocks) covers about
  ten times more time on the fork.
- **No precompile is used.** The bytecode of every Montra contract has no ArbSys, ArbGasInfo or
  NodeInterface selector. Call traces of launches (both routes), buys, sells, a burn, a claim, a
  distribute and a collect make no call below `0x10000`. ELYMM calls none either. NodeInterface
  (`0xc8`) is virtual on Elysium too, and is not mocked; neither is ArbGasInfo (`0x6c`).
- **`token.launchBlock()` differs.** On Elysium, `block.number` is HyperEVM's block number (Montra
  docs, llms-full.txt line 1413). On the fork it is the fork's own height. Take the launch block
  from the `TokenLaunched` receipt, never from `launchBlock()`.
- **Menu rows.** HYPE rows at 3%, by anti-snipe window: none = row 2, 5 s = 7, 10 s = 12,
  30 s = 17, 60 s = 22, 300 s = 27, 900 s = 32, 1800 s = 37. They sit on a 40-row HYPE grid, and
  `configCount` was 646 at the fork block. The 3% rows have a 1.3% floor. The launch fee was 0.
  `launch.js` looks rows up by (tier, window) every time and never hard-codes the ids.
- **The anti-snipe fee.** It starts at 99% (990000 pips) and falls linearly to the pool fee
  (30000 pips at 3%) over the window: 16000 pips a second for a 60 s window. Read before each of
  four sniper buys a second apart, it was 958000, 926000, 910000 and 894000 pips. After the window,
  `hook.currentBuyFeeRate` and ELYMM's `readPool` `buyFee` both read 30000. It is a buy fee
  (Montra's `earlyBuyFee`). No sell was tried inside a window here.
- **The creator's first buy pays the pool fee, not the anti-snipe fee.** It is part of the launch
  transaction: 0.1 HYPE put 0.097 HYPE into the pool. For the real launch, the dev buy is not
  taxed at 99%.
- **Fees.** `LaunchHook.claim(poolId, to)` by the fee recipient pays exactly
  `LaunchLens.creatorClaimable`. Any other caller gets `NotRecipient()`. On the split route,
  `FeeSplitter.distribute` pulls the fees and owes 80/20, and the bot collected its share with
  `collect`. The fee wallet's collect was not tried.
- **`token.burn(amount)`** emits `Transfer(holder, 0x0, amount)` and lowers `totalSupply` by the
  amount.
- **Logs.** Anvil 1.7.1 puts `blockTimestamp` on logs, which ELYMM's ingest uses. Each swap gives
  one PoolManager `Swap` and one hook `FeeAccrued`. ELYMM's dust rule (0.015 HYPE) is measured on
  the pool side.
- **Gas.** A launch costs about 1.05M gas, about 0.0005 HYPE at 0.5 gwei. A buy costs about 154k
  gas.
- **A fresh fork is slow at first.** Anvil fetches every account and storage slot it touches from
  the public RPC on first use, so the first launch and the first trades on a new fork take
  noticeably longer than later ones. The reads are rate-limited on purpose.
- **Windows.** anvil is not on PATH (`~/.foundry/bin`). Processes are stopped one at a time with
  `taskkill /F` (no `/T`), after checking their command line and start time (see "Stopping and
  the final check"). Detached children use `windowsHide`.
- **process.exit() next to open fetch sockets aborts on Windows.** On Node 24.18, a guarded process
  that called `process.exit()` right after the probe's requests died on a libuv assertion
  (`!(handle->flags & UV_HANDLE_CLOSING)`, exit code 3221226505) in 10 of 10 runs. So
  `elymmGuard.js` refuses every request at once and exits from a fresh timer 300 ms later, which
  exited cleanly with code 3 in 12 of 12 runs.
- **Re-running.** A busy port is refused with a hint, before anything is started or recorded. Stop
  an earlier fork with `fork.js --stop`, or stop the process on the port yourself. `--stop` exits 1
  while the port still answers, even when the record names nothing.

## Last self-test (2026-12-08, 35/35 passed, 258 s; `--guard-only` 17/17 passed, 52 s)

Fork of block 19540177:

- **Guard.** It refused the public RPC and eight bad URLs with zero requests made, and refused
  three fake local nodes. It refused a redirecting node without following it: the redirect target
  got zero requests.
- **ELYMM under the guard.** The public RPC, other ports and hosts, raw sockets, http(s) and
  WebSocket were refused before any request. A node that is not anvil, or another fork, ended the
  process with exit 3. A start without the settings, with another node flag, with `NODE_OPTIONS` or
  with an RPC URL that is not the fork was refused. On the fork, its reads were answered, and a
  send was probed first and then answered by anvil.
- **Fork.** Chain 99901. Blocks were one second apart at 0.5 gwei.
- **Launch.** FSIM `0x65012d0953b54E39d9E4F6A3eA9d4CC0f5088363`, row 22 (3%, 60 s), single route,
  gas 1,051,949. It read back OK through ELYMM's code.
- **Anti-snipe.** 990000 pips at launch by the hook (ELYMM's `readPool` read 974000), and 30000
  after the window.
- **Swaps.** All 25 went through, and the log scan found 26 swaps with their traders (25 plus the
  first buy).
- **Burn.** It sent a `Transfer` to `0x0`, and the supply fell by the amount.
- **Claim.** 1.469559483208420774 HYPE, equal to `creatorClaimable`. A stranger's claim got
  `NotRecipient()`.
- **Split launch.** The splitter `0x020603d50ba835034c28B05A9282aAEA92c7815B` owed the bot
  0.02184 HYPE and the fee wallet 0.00546 HYPE, and the bot collected its share.
- **Sim env and launch spec.** ELYMM's `loadConfig` accepted the env. The spec was refused for any
  fork but the recorded one.
- **Process identity.** The fork's anvil was recognised. A record older than the process, or a
  process that is not anvil, was not.
- **Cleanup.** The fork stopped: anvil was gone and the port free.

The stop paths were also run by hand that day. Each run ended with `procs.js` at exit 0.

- **Fork.** `fork.js --detach`, `--status`, `--stop`, then a second `--stop` ("nothing to stop").
- **Stop during a start.** A `--stop` during a start, both before and after anvil's pid was
  recorded. The start exited 1 with "stopped during its start".
- **Failed start.** A start whose anvil binary is missing exited 1, with `failedAt` in the record.
- **Busy port.** `--detach` was refused with the record untouched, and `--stop` exited 1.
- **mongod.** The same checks for `mongo.js`.
- **ELYMM.** A paper `elymm.js --detach` brought up the server and the agent, and the agent ticked
  on the fork every 5 s. Its `--stop` ended the agent, then the server. It named a guarded process
  it had not started, exited 1, and did not kill it.
