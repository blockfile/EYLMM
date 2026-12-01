# ELYMM

ELYMM is a market-making agent for one token on [Montra](https://montramarkets.xyz), which runs on Elysium (chain 99901).

It does five things:
- watches the token's pool;
- reads the market with fixed rules and with Claude;
- buys dips and sells rises around a reference price, within hard risk limits;
- can fund itself from the token's creator fees;
- serves a JSON API and a live event stream for a frontend built elsewhere.

**It trades on paper by default.** Live swaps and live funding each sit behind two switches, one in the environment and one at runtime. Both must be on, and both start off.

This is stage 1 of the design in `docs/superpowers/specs/2026-12-01-elymm-design.md`. Learning (stage 2) and range bands (stage 3) come later.

## How it works

There are two processes, sharing one MongoDB.

| Process | Command | Does | Holds keys |
| --- | --- | --- | --- |
| `agent.js` | `npm run agent` | The 5-second tick: read the pool, ingest swaps, compute metrics and anomaly flags, classify the market, decide, check the risk limits, fill on paper or live. It also funds itself and applies operator commands. | yes |
| `server.js` | `npm start` | The public and operator API, and the SSE stream (`docs/API.md`) | no |

Three rules hold throughout:
- **Claude is advisory.** The rules classify the market on every tick. Claude's read can only make the agent more careful, and any failure falls back to the rules.
- **Risk checks are code.** Every proposed trade runs all 16 checks, and any one can block it. The checks cover:
  - never trading both sides within 10 minutes;
  - never buying in an anti-snipe window;
  - capping our share of the pool's volume, our price impact and our net buying;
  - the daily-loss and drawdown limits.
- **Sends are fenced.** Before anything is signed, the send allowlist checks the wallet, the contract, the function and its arguments. The allowlist never includes:
  - `updateRecipient`, `lowerTotalFee`, `lockFee` or `rotate`;
  - a transfer to anyone but the trading wallet or `OWNER_ADDRESS`;
  - any swap by the fee wallet.

## Setup

You need Node.js 22 or later, and MongoDB. (The test script's quoted globs need Node 21 or later, and Node 20 has been end-of-life since 2026-04-30.)

```bash
npm install
cp .env.example .env
```

**One `.env` for both processes.** `agent.js` and `server.js` each read `.env` from the directory they start in, so run both from the repository root with the same file. The server checks operator commands against the same ceilings and switches the agent applies them with; two different files would make them disagree.

**One `MONGODB_DB` per token.** A database belongs to the token it was first started with. The agent refuses to start when `TOKEN` is not the token its database was used for. To run a second token, give it its own `MONGODB_DB`, and its own agent and server.

Fill in `.env`. These four are required:

| Variable | What |
| --- | --- |
| `MONGODB_URI` | Your MongoDB |
| `TOKEN` | The token's Montra address on Elysium |
| `PAPER_START_QUOTE` | The paper portfolio's starting balance, in quote units |
| `MIN_TRADE_QUOTE` | The smallest trade, in quote units |

`.env.example` lists every other variable with its default and a note. The ones that bound what the agent may spend:

| Variable | What | Default |
| --- | --- | --- |
| `MAX_TRADE_PCT`, `MAX_TRADE_QUOTE` | The largest trade, as a share of capital and in quote units | 5%, no cap |
| `HARD_MAX_*` | Ceilings the operator's runtime limits can never pass | see `.env.example` |
| `AI_MAX_CAPITAL_QUOTE` | The most the trading wallet may hold; the rest of any funding goes to `OWNER_ADDRESS` | required for live funding |
| `GAS_RESERVE_HYPE`, `GAS_TOPUP_HYPE` | The HYPE the trading wallet keeps for gas, and how much one top-up buys | 0.05, 0.2 |
| `GAS_TOPUP_MAX_QUOTE` | The most one gas top-up may spend, in quote units | required for live swaps when the quote is not HYPE; blank: 1% of the trading wallet's quote balance |

Then check the setup, read-only, against the real RPC:

```bash
npm run check   # resolves the pool, reads it, quotes a buy and a sell, reads claimable fees; never signs
npm test        # every test, on a fake chain and an in-memory MongoDB
```

The tests never touch the chain, Anthropic or a real database. On its first run, though, `mongodb-memory-server` downloads a MongoDB binary (about 100 MB) into its cache. Later runs use the cached copy. On a machine without internet access, point `MONGOMS_SYSTEM_BINARY` at a local `mongod` instead.

## Running

```bash
npm run agent   # the agent (one per token; a MongoDB lease stops a second one)
npm start       # the API on PORT (default 3200), behind nginx
```

Under pm2, run each as its own app.
- **Give the agent a long `kill_timeout`** (for example 200000). On SIGINT or SIGTERM it finishes its tick, which may be waiting for a live receipt, then releases its lock.
- **A non-zero exit is meant to restart it.** The agent exits non-zero if it loses its lock, and pm2 restarts it.
- **After a hard crash it waits for its old lease.** The crashed agent's 60-second lease is still stored when pm2 restarts it. On start the agent waits until that lease has been over for 5 seconds, looking again every 5 seconds, then takes the lock. If another agent keeps renewing the lock for two leases (about 120 seconds), it gives up and exits non-zero.
- **Space out pm2's restarts** so that a refused start (a bad setting, a second agent) does not use up its restarts in seconds. Set `restart_delay` (for example 10000 ms), or `exp_backoff_restart_delay` (for example 1000 ms, which doubles on each failed restart up to 15 s).
- **Recovery runs first.** On start, it settles any send left unsettled before it does anything else.

Without `ANTHROPIC_API_KEY`, the agent reads the market by rules alone and says so in `GET /api/status`.

Without `OPERATOR_API_KEY`, the operator routes answer 503. When it is set, it must be at least 24 characters, or both processes refuse to start (the error names the variable, never the key).

The event stream (`GET /api/stream`) is capped, because each open stream polls MongoDB once a second. One client address may hold `SSE_MAX_PER_IP` streams (default 5), and the server `SSE_MAX_STREAMS` in all (default 200). One more is answered `429 too_many_streams`.

## Going live

Every live action needs two keys turned on: one in the environment and one at runtime.

| Switch | Environment (deploy time) | Runtime (operator API) |
| --- | --- | --- |
| Live swaps | `LIVE_SWAPS_ALLOWED=true` | `POST /api/operator/live {"swaps": true}` |
| Live funding | `LIVE_FUNDING_ALLOWED=true` | `POST /api/operator/live {"funding": true}` |

- **The environment caps the runtime.** The API refuses a runtime switch the environment forbids (`409 not_allowed_by_env`).
- **Fail closed.** If either half is off, swaps run on paper and funding does not run.
- **Keys are checked at start.** With a `LIVE_*_ALLOWED` switch on, the agent refuses to start without the matching key: `TRADING_KEYSTORE` or `TRADING_PRIVATE_KEY`, and, in recipient mode, `FEE_KEYSTORE` or `FEE_PRIVATE_KEY`.
- **Keystores win.** A keystore (with `KEYSTORE_PASSPHRASE`) is used over a raw key.
- **Only the agent holds keys.** The server never reads a key.

> **The first live send needs the owner's explicit go-ahead, given outside this software.** Nothing in ELYMM turns live trading or live funding on by itself. Before you set either `LIVE_*_ALLOWED=true`:
> - run paper for a while;
> - read `GET /api/decisions` and `GET /api/pnl`;
> - start with a small trading wallet and conservative limits;
> - confirm with the owner.

**Funding modes** (`FUNDING_MODE`):
- **`off`.** You fund the trading wallet yourself.
- **`splitter`** (recommended for a new launch).
  - **Setup.** The pool's fee recipient is a Montra FeeSplitter with a slot for the trading wallet (`SPLITTER`).
  - **Each cycle.** ELYMM calls `distribute()`, collects exactly what its slot is owed, and keeps the holders' stream moving when holders have a slot.
  - **Risk.** A stolen trading key can take only that slot's future fees.
- **`recipient`.**
  - **Setup.** The fee wallet is the pool's sole recipient.
  - **Each cycle.** ELYMM claims, then splits the claimed amount, read from the claim's own event: `FUNDING_AI_PCT` to the trading wallet and the rest to `OWNER_ADDRESS`.
  - **Risk.** The fee wallet's key on the server could redirect the fee stream. ELYMM never sends such a call, but a stolen key is not bound by that. The agent logs this risk at start.
  - **The fee wallet needs its own HYPE.** It pays the gas of each claim and of the two transfers after it. ELYMM forwards the whole claimed amount and never tops the fee wallet up, so keep some HYPE in it.
  - **Funds can be stranded in the fee wallet.** If a cycle is abandoned after its claim lands but before both transfers do (a crash, a refusal, a read that fails), whatever was claimed and not forwarded stays in the fee wallet. Later cycles split only what they claim themselves, so move it by hand. `GET /api/funding` shows such a cycle as `failed`, with `claimed` set and `toTrading` or `toOwner` missing.

**The cap, in both funding modes.** The trading wallet's capital may not pass `AI_MAX_CAPITAL_QUOTE`.
- **Recipient mode.** The split sends the trading wallet only the room under the cap. The rest goes to `OWNER_ADDRESS`.
- **Splitter mode.** After each collect, the trading wallet's whole excess over the cap goes to `OWNER_ADDRESS`, so a cycle that failed earlier is made good by the next one. The transfer is capped by the wallet's quote, less what the wallet keeps to go on trading:
  - with a HYPE quote, `GAS_RESERVE_HYPE` plus the transfer's own gas;
  - with any other quote, one gas top-up's worth: `GAS_TOPUP_MAX_QUOTE`, or 1% of its quote when that is blank.
  - If nothing is left to send after that, the transfer is skipped and the cycle's `error` says why.
- **Set `GAS_TOPUP_MAX_QUOTE` when the quote is not HYPE.** With live swaps allowed, the agent refuses to start without it. Left blank, a top-up may spend only 1% of the wallet's quote, which a small wallet's 1% may not cover, so the wallet could run out of HYPE and stop trading.

**The gas top-up** (only when the quote is not HYPE). When the trading wallet's HYPE falls under `GAS_RESERVE_HYPE`, the agent swaps quote for `GAS_TOPUP_HYPE` through `GAS_ROUTE`, at most once an hour.
- **It belongs to the live swaps switch, not the funding one.** It runs only while swaps are live: `LIVE_SWAPS_ALLOWED`, the runtime swaps switch and a trading key. `FUNDING_MODE` and the funding switch make no difference.
- **When it does not run.** Never while the agent is paused or killed, or while a send is still unsettled.
- **The spend cap.** One top-up may spend at most `GAS_TOPUP_MAX_QUOTE` in quote units. Left blank, the cap is 1% of the trading wallet's quote balance. A top-up that would cost more is refused, sends nothing, and is tried again an hour later.

## Operating

All of this is in `docs/API.md`:
- **Pause and resume.** `POST /api/operator/pause` stops new trades, funding cycles and gas top-ups; `POST /api/operator/resume` restarts them.
- **A pause does not stop settling.** Each tick still settles the sends already out (live trades, funding and gas sends). It reads their receipts and books what landed, and it re-broadcasts already-signed bytes while that send's own switch is fully on. It never signs anything new. To make settling observe-only (receipts and drop checks, no re-broadcast), turn that send's switch off, or kill.
- **Kill.** `POST /api/operator/kill` stops them until a `resume` with `{"confirm":"resume-after-kill"}`. The drawdown limit sets the kill by itself.
- **Limits.** `PUT /api/operator/limits` changes the runtime limits. A change toward careful is always allowed. A change the other way may go only as far as the `HARD_*` ceilings, or the environment's value where there is no ceiling.
- **The environment only seeds the limits.** On the agent's first start with a new database, the runtime limits are copied from the environment. After that, the stored limits are what the agent uses.
- **The limits are re-clamped on every start.** A limit above its `HARD_*` ceiling (or above the environment's value where there is no ceiling) comes down to it. A gap below its floor goes up to it. A missing limit is filled from the environment. A log line and a `status` event (`reason` `limits_clamped`) say what changed. `GET /api/limits` shows the clamped values even before the agent restarts. So lowering a ceiling in a redeploy takes effect at once.
- **Resume re-baselines.** A confirmed `resume` that clears a kill or a daily-loss pause moves the drawdown peak, or the day's starting capital, to the current capital, so the limit does not trip again on the same numbers. Each confirmed resume after a kill therefore allows a further `MAX_DRAWDOWN_PCT`. The command's result records it (`rebaselined`).
- **Montra's bar.** When Montra bars the account after repeated dropped sends, the agent pauses itself for an hour.
- **The fee recipient never trades.** With live swaps allowed, the agent refuses to start while the pool's fee recipient (`LaunchHook.recipientOf`) is the trading wallet. It reads the recipient again at least every 10 minutes, and kills itself if it becomes the trading wallet.
- **A stuck live trade.** A live trade whose fill still cannot be read after 10 tries is marked `stuck` (`GET /api/trades` shows `stuck` and `error`), and a `status` event says so (`reason` `trade_stuck`). It stays pending, so trading stays blocked until it settles. Look up its `txHash`.

## Layout

```
agent.js, server.js        the two processes
src/config.js              environment → config, fail-closed
src/rpc, src/montra        Montra RPC client and contracts (from moontra)
src/send                   sender, scheduler, ledger steps, dry-run guard, send allowlist
src/market                 pool reads, price math, depth, swap ingest, metrics, anomalies
src/intel                  rules classifier, Claude's read, merge, budget
src/engine, src/risk       reference price, signal, proposal; the risk checks
src/exec                   paper fills, live swaps, portfolio and P&L
src/funding                creator-fee funding and the gas top-up
src/agent                  the tick, operator commands, recovery
src/api                    Express app (createApp mounts the operator router through its `operator` option), public and operator routes, SSE
scripts/check.js           read-only smoke test (npm run check)
docs/API.md                the frontend developer's reference
```
