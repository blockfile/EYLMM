# ELYMM

ELYMM is a market-making agent for one token on [Montra](https://montramarkets.xyz), which runs on Elysium (chain 99901).

It does six things:
- watches the token's pool;
- reads the market with fixed rules and with Claude;
- buys dips and sells rises around a reference price, within hard risk limits;
- can fund itself from the token's creator fees;
- learns from its own results, offline, and proposes changes to its strategy for the operator to approve;
- serves a JSON API and a live event stream for a frontend built elsewhere.

**It trades on paper by default.** Live swaps and live funding each sit behind two switches, one in the environment and one at runtime. Both must be on, and both start off.

This is stages 1 and 2 of the design in `docs/superpowers/specs/2026-12-01-elymm-design.md` (the trading agent) and `docs/superpowers/specs/2026-12-01-elymm-stage-2-learning-design.md` (learning). Range bands (stage 3) come later.

## How it works

There are three processes, sharing one MongoDB.

| Process | Command | Does | Holds keys |
| --- | --- | --- | --- |
| `agent.js` | `npm run agent` | The 5-second tick: read the pool, ingest swaps, compute metrics and anomaly flags, classify the market, decide, check the risk limits, fill on paper or live. It also funds itself and applies operator commands. | yes |
| `server.js` | `npm start` | The public and operator API, and the SSE stream (`docs/API.md`) | no |
| `learner.js` | `npm run learner` | The learning cycle: collect history, measure results, search, ask Claude, replay, gate, propose. Optional. | no |

Four rules hold throughout:
- **Claude is advisory.** The rules classify the market on every tick, and read thin or missing history as `unknown`, which never trades: a fresh start waits for 3 prices and for its 15-minute volatility to be measurable (2 one-minute returns: about 3 minutes in a row with a price), a restart after a gap waits until the gap is under half of the 15-minute and 1-hour windows (7.5 and 30 minutes), and a 1× depth probe missing or older than three probe intervals (at least 5 minutes) is not read as calm. Claude's read can only make the agent more careful, and any failure falls back to the rules. Its input holds no address (a trader is a short hash, even as a key or a padded topic, and a hex run longer than a 64-hex word, such as calldata, is cut whole), its `reasons` and `risk_flags` are cut to 5 and 10 entries of at most 300 characters, and a refusal's category is stored.
- **Risk checks are code.** Every proposed trade runs all 16 checks, and any one can block it. The checks cover:
  - never trading both sides within the opposite-side gap (5 minutes by default and never under 3 with the candle strategy; 10 minutes with the band strategy);
  - never buying in an anti-snipe window;
  - capping our share of the pool's volume, our price impact and our net buying;
  - the daily-loss and drawdown limits.
- **Sends are fenced.** Before anything is signed, the send allowlist checks the wallet, the contract, the function and its arguments. The allowlist never includes:
  - `updateRecipient`, `lowerTotalFee`, `lockFee` or `rotate`;
  - a transfer to anyone but the trading wallet or `OWNER_ADDRESS`;
  - any swap by the fee wallet.
- **Learning proposes; people and the replay decide.** The learner has no keys and never writes the agent's `state`. It can change only the strategy's own numbers and the per-state table, never a risk limit, and never turns live trading on. See [Learning](#learning).

## Setup

You need Node.js 22 or later, and MongoDB. (The test script's quoted globs need Node 21 or later, and Node 20 has been end-of-life since 2026-04-30.)

```bash
npm install
cp .env.example .env
```

**One `.env` for all three processes.** `agent.js`, `server.js` and `learner.js` each read `.env` from the directory they start in, so run them from the repository root with the same file. The server checks operator commands against the same ceilings and switches the agent applies them with, and the learner reads the same strategy ranges; different files would make them disagree.

**One `MONGODB_DB` per token.** A database belongs to the token it was first started with. The agent refuses to start when `TOKEN` is not the token its database was used for. To run a second token, give it its own `MONGODB_DB`, and its own agent, server and learner.

Fill in `.env`. These four are required:

| Variable | What |
| --- | --- |
| `MONGODB_URI` | Your MongoDB |
| `TOKEN` | The token's Montra address on Elysium |
| `PAPER_START_QUOTE` | The paper portfolio's starting balance, in quote units |
| `MIN_TRADE_QUOTE` | The smallest trade, in quote units |

**Which RPC.** `MONTRA_RPC_URL` is the Elysium RPC every send goes to, and every read unless `READ_RPC_URL` is set. With `READ_RPC_URL` set, the market reads, the learner's reads and the receipt waits go there, but the sender's own reads stay on `MONTRA_RPC_URL`: its nonce counts and the receipt checks it makes before it signs at a new nonce or sends held bytes again. Since Montra's docs of 2026-12-03, any Elysium RPC sends, straight to Elysium's sequencer (`https://montramarkets.xyz/llms-full.txt`, The Montra RPC). So it may be:
- Montra's RPC, `https://rpc.montramarkets.xyz`: the default, and it sends today;
- Elysium's own public RPC, `https://rpc.elysium.kinetiq.xyz`: shared and rate-limited, so not for production traffic;
- a provider's node, which is Kinetiq's advice for production.

Montra's site already gives wallets Elysium's own RPC, and is ready to tell them that Montra's RPC no longer sends transactions, so be ready to change `MONTRA_RPC_URL`. If the send RPC stops sending, every send is refused as "nothing was sent", with a message naming `MONTRA_RPC_URL`: point it at another Elysium RPC and restart the agent. A refusal of a wallet's nonce ("nonce too low" or "nonce too high") is not that, and another RPC does not help: ELYMM's count for that wallet is out of line with the chain, most often because a transaction sent by hand from the same wallet took a nonce. ELYMM signs again at once only at the next nonce Elysium's sequencer names in its own words (`state: N`). Any other nonce refusal fails the send with a message that names the nonce, not `MONTRA_RPC_URL`, and the next send from that wallet reads its nonce from the chain again, with no restart; under a code ELYMM does not read, the send is held instead, like any answer that may have been a send, until its receipt or the chain settles it. A send that failed this way was looked for on the chain for only 5 s, and an RPC that passed its bytes on twice can still land them later: look its hash up on the explorer before you send anything by hand in its place. On a network whose DNS filter sinkholes `rpc.elysium.kinetiq.xyz`, a TLS or connection error there is local, not the endpoint: resolve the name over DNS-over-HTTPS, and never turn TLS verification off.

`.env.example` lists every other variable with its default and a note. The learning settings are in [Learning](#learning). The ones that bound what the agent may spend:

| Variable | What | Default |
| --- | --- | --- |
| `MAX_TRADE_PCT`, `MAX_TRADE_QUOTE` | The largest trade, as a share of capital and in quote units | 5%, no cap |
| `SIZE_TO_DEPTH`, `DEPTH_TARGET_PCT` | Also cap the largest trade at what the pool takes at a target impact; see [A small pool](#a-small-pool-depth-sizing) | off, 70% |
| `HARD_MAX_*` | Ceilings the operator's runtime limits can never pass | see `.env.example` |
| `AI_MAX_CAPITAL_QUOTE` | The most the trading wallet may hold; the rest of any funding goes to `OWNER_ADDRESS` | required for live funding |
| `GAS_RESERVE_HYPE`, `GAS_TOPUP_HYPE` | The HYPE the trading wallet keeps for gas, and how much one top-up buys | 0.05, 0.2 |
| `GAS_TOPUP_MAX_QUOTE` | The most one gas top-up may spend, in quote units | required for live swaps when the quote is not HYPE; blank: 1% of the trading wallet's quote balance |

Then check the setup, read-only, against the real RPCs:

```bash
npm run check   # checks both RPCs answer Elysium's chain id, resolves the pool, reads it, quotes a buy and a sell, reads claimable fees; never signs
npm test        # every test, on a fake chain and an in-memory MongoDB
```

The tests never touch the chain, Anthropic or a real database: `npm test` preloads a guard (`test/helpers/noNetwork.js`) that refuses any fetch, http(s) request or raw net, tls or http2 connection to a host that is not loopback, so a test that forgets its fake fails instead of reaching an RPC (a test fails if the preload is dropped from the script). The one exception is `mongodb-memory-server`'s download host: on its first run it downloads MongoDB 7.0.24 (pinned in `test/helpers/mongo.js`, about 100 MB) into its cache (`~/.cache/mongodb-binaries`), and later runs use the cached copy. In CI, cache that directory and set `MONGOMS_RUNTIME_DOWNLOAD=false`, so a missing binary fails at once instead of downloading. On a machine without internet access, point `MONGOMS_SYSTEM_BINARY` at a local `mongod` instead.

## Running

```bash
npm run agent    # the agent (one per token; a MongoDB lease stops a second one)
npm start        # the API on PORT (default 3200), behind nginx
npm run learner  # the learner (optional; one per token, also held by a lease)
```

Under pm2, run each as its own app (three: the agent, the server and the learner).
- **Give the agent a long `kill_timeout`** (for example 200000). On SIGINT or SIGTERM it finishes its tick, which may be waiting for a live receipt, then releases its lock. A signal that comes while it is starting lets the step it is on finish (taking the lock, init, the queued commands, recovery), runs nothing after it, and gives the lock back.
- **A non-zero exit is meant to restart it.** The agent exits non-zero if it loses its lock, and pm2 restarts it.
- **After a hard crash it waits for its old lease.** The crashed agent's 60-second lease is still stored when pm2 restarts it. On start the agent waits until that lease has been over for 5 seconds, looking again every 5 seconds, then takes the lock. If another agent keeps renewing the lock for two leases (about 120 seconds), it gives up and exits non-zero.
- **Space out pm2's restarts** so that a refused start (a bad setting, a second agent) does not use up its restarts in seconds. Set `restart_delay` (for example 10000 ms), or `exp_backoff_restart_delay` (for example 1000 ms, which doubles on each failed restart up to 15 s).
- **Recovery runs first.** On start, it settles any send left unsettled before it does anything else. A send of a wallet whose key this start does not load (the fee wallet, once live funding is off in the environment) is only watched, and this start never sends it: its receipt settles it, and so does a drop once another transaction from that wallet has taken its nonce. Until it settles, nothing trades or burns. If its bytes never reached the chain, its nonce stays unused and it does not settle by itself: a start with that key and the funding switch on sends it again, or any transaction from that wallet at that nonce (a 0-value transfer to itself, for example) drops it a minute after it lands. Its warning in the log names the wallet and the nonce.
- **The learner needs the same care.** Give it a `kill_timeout` of at least 300000: on SIGINT or SIGTERM it finishes the step it is on (a replay step can take minutes), then releases its lock. Set `restart_delay` (for example 10000 ms) too. It holds a 60-second lease like the agent, so a restart straight after a crash waits for the old lease. A non-zero exit means it lost the lease or could not start; pm2 restarts it. A cycle it was in the middle of resumes at its first unfinished step.

Without `ANTHROPIC_API_KEY`, the agent reads the market by rules alone and says so in `GET /api/status`. The learner then searches by numbers alone and explains a winner from a fixed template.

**The name Claude uses.** Claude's market reads, the learner's research and its explanations call the agent by `AGENT_NAME` (default `ELYMM`). These texts are public: they appear in `GET /api/market`, `/api/decisions`, `/api/intel` and `/api/strategy/versions`, and in the event stream. A site that runs under another brand sets it, for example `AGENT_NAME=INTELIQ`. It must be 1 to 40 letters, digits, spaces, dots, dashes or underscores, starting and ending with a letter or digit, or the agent, the API and the learner refuse to start. The repository, the processes and the logs keep the name ELYMM.

**A market read that times out still counts against its budget.** Aborting stops the agent's wait, not Anthropic's work, so a timed-out read books an upper-bound cost against `INTEL_DAILY_BUDGET_USD`: every byte of its input as a token at the input price, plus its whole `max_tokens` at the output price. Any other failure books what it used. The spend is booked even if saving the read fails.

Without `OPERATOR_API_KEY`, the operator routes answer 503. When it is set, it must be at least 24 characters, or both processes refuse to start (the error names the variable, never the key).

The event stream (`GET /api/stream`) is capped, because each open stream polls MongoDB once a second. One client address may hold `SSE_MAX_PER_IP` streams (default 5), and the server `SSE_MAX_STREAMS` in all (default 200). One more is answered `429 too_many_streams`. The address is `req.ip`, so behind a proxy it follows Express `trust proxy`. A client that stops reading is paused, and closed if it stays stuck for 30 seconds.

**Running behind nginx.** The API is meant to sit behind a reverse proxy. Two things must agree, or every client looks like the proxy and shares one rate limit and one stream cap:
- nginx passes the client address on: `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;` (and, for the event stream, `proxy_buffering off;`).
- the API is told to believe it, with `API_TRUST_PROXY`. It is `loopback` by default, so an nginx on the same host needs no setting. Accepted values: `loopback` (believe `X-Forwarded-For` from a proxy on this machine); `false` (ignore the header); `true` (trust any `X-Forwarded-For`: use it only behind a proxy that overwrites the header); a hop count from 1 to 32; or a comma list of the proxies' IPs and CIDR ranges (`10.0.0.5,172.16.0.0/12`, no IPv6 zone IDs). A proxy on another host or a Docker network needs a hop count or an IP list. Any other value, including Express's other keywords such as `uniquelocal`, stops the start with an error naming the variable.

`req.ip` is what `SSE_MAX_PER_IP` and `PUBLIC_RATE_PER_MIN` count by, so both follow this setting.

**Connecting a frontend.** Set `CORS_ORIGINS` to the site's origin (for example `https://app.example`; comma-separate several). The browser can then call the public routes and read the `Retry-After` header on a 429. Never call the operator routes (`/api/operator/*`) from browser code: the `OPERATOR_API_KEY` would be shipped to every visitor. Keep the key on your server and call the operator routes from there, behind your own proxy or backend.

## Going live

Every live action needs two keys turned on: one in the environment and one at runtime.

| Switch | Environment (deploy time) | Runtime (operator API) |
| --- | --- | --- |
| Live swaps | `LIVE_SWAPS_ALLOWED=true` | `POST /api/operator/live {"swaps": true}` |
| Live funding | `LIVE_FUNDING_ALLOWED=true` | `POST /api/operator/live {"funding": true}` |
| Live burns | `LIVE_BURNS_ALLOWED=true`, with `BURN_PCT` above 0 | the live swaps switch: live burns go only while swaps are live (see [The burn](#the-burn)) |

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
  - **Each cycle.** ELYMM reads the trading wallet's room under the cap, claims, then splits the claimed amount, read from the claim's own event: `FUNDING_AI_PCT` to the trading wallet and the rest to `OWNER_ADDRESS`. The room is read first, so a read that fails there claims nothing.
  - **Risk.** The fee wallet's key on the server could redirect the fee stream. ELYMM never sends such a call, but a stolen key is not bound by that. The agent logs this risk at start.
  - **The fee wallet needs its own HYPE.** It pays the gas of each claim and of the two transfers after it. ELYMM forwards the whole claimed amount and never tops the fee wallet up, so keep some HYPE in it.
  - **Funds can be stranded in the fee wallet.** If a cycle stops after its claim lands but before both transfers do (a crash, a refusal, a transfer dropped or reverted), whatever was claimed and not forwarded stays in the fee wallet. Later cycles split only what they claim themselves, so move it by hand, as the next point says. `GET /api/funding` shows such a cycle as `failed` with `claimed` set, and the agent's log has one WARN line for it, `funding cycle <id> failed at its <step> step: <why>` (`after its claim step` when it stopped before its next send was signed, as a crash can), whether it failed at once or recovery abandoned it later: read its `steps`. A `to-trading` or `to-owner` step that is not `mined` (`failed`, `reverted` or `dropped`), or absent, moved nothing, with one exception to rule out first: when the cycle's `error` says the RPC refused a nonce, the failed step's bytes were looked for on the chain for only 5 s, and an RPC that passed them on twice can still land them, so look its `hash` up on the explorer before you move anything by hand. Once the cycle has stopped, its `toTrading` and `toOwner` say what each transfer really moved (`0` for one that did not land), so `claimed − toTrading − toOwner` is what stayed in the fee wallet that was meant to move. With `OWNER_ADDRESS` the fee wallet there is no `to-owner` transfer: `toOwner` is then the owner's share once the claim landed, which never leaves the fee wallet. A step held when the cycle stopped is written as it settled once recovery abandons the cycle. One case leaves `claimed` blank: a recipient-mode claim held when the cycle stopped and mined later. Its `claim` step reads `mined`, and the whole claim stayed in the fee wallet, but the amount is only in that transaction's `CreatorFeesClaimed` event: read it on the explorer from the step's `hash`.
  - **A fee wallet also used by hand.** ELYMM reads the fee wallet's nonce from the chain again at the start of each cycle, so a transaction sent by hand from it between cycles does not hold up the next one. One sent while a cycle runs can still take the nonce of that cycle's next send: the send is then signed again at the next nonce the sequencer gives, or it fails, and so does the cycle. So send from the fee wallet by hand (stranded funds too) only as `docs/launch-token-runbook.md`, "The owner wallet by hand", says: fee claims off, with the command read back as `applied` and the newest cycle not `running`; then the send by hand; then fee claims on.

**The cap, in both funding modes.** The trading wallet's capital may not pass `AI_MAX_CAPITAL_QUOTE`.
- **Recipient mode.** The split sends the trading wallet only the room under the cap. The rest goes to `OWNER_ADDRESS`.
- **Splitter mode.** After each collect, the trading wallet's whole excess over the cap goes to `OWNER_ADDRESS`, so a cycle that failed earlier is made good by the next one. The transfer is capped by the wallet's quote, less what the wallet keeps to go on trading:
  - with a HYPE quote, `GAS_RESERVE_HYPE` plus the transfer's own gas;
  - with any other quote, one gas top-up's worth: `GAS_TOPUP_MAX_QUOTE`, or 1% of its quote when that is blank.
  - If nothing is left to send after that, the transfer is skipped and the cycle's `error` says why.
- **Set `GAS_TOPUP_MAX_QUOTE` when the quote is not HYPE.** With live swaps allowed, the agent refuses to start without it. Left blank, a top-up may spend only 1% of the wallet's quote, which a small wallet's 1% may not cover, so the wallet could run out of HYPE and stop trading.

**What funding books.** What reaches the trading wallet, and what the splitter-mode sweep returns to `OWNER_ADDRESS`, is booked on the live P&L row (`fundingQuote`). It is added to (or taken from) the day's starting capital and the peak, so it never counts as profit or loss.
- **Each step is booked once.** A send held when its cycle stopped and mined later is booked when a later tick settles it. `GET /api/funding` then shows that cycle as `failed` (abandoned), and its step is booked all the same.
- **While a funding send may still land,** the live row's day start and peak stay as they are, and the loss limits wait for the tick that books it: the wallet may already hold (or lack) money that is not booked yet. Nothing trades or sends meanwhile.
- **A send that is mined and reverts** fails its cycle at once. It moved nothing but its gas.
- **Each cycle lists every send it tried** in `steps`, with its hash and a status: `mined`, `held` (it may still land), `reverted` or `failed`.
- **In splitter mode, `toTrading` is the collect.** `toOwner` may be larger, since the sweep returns the wallet's whole excess over the cap.

**The gas top-up** (only when the quote is not HYPE). When the trading wallet's HYPE falls under `GAS_RESERVE_HYPE`, the agent swaps quote for `GAS_TOPUP_HYPE` through `GAS_ROUTE`, at most once an hour.
- **The default route.** With `GAS_ROUTE` blank, a MONTRA quote goes MONTRA → KNTQ → HYPE. A quote that is not itself a Montra token has no default route: set `GAS_ROUTE`. A failed read of the route at start fails the start, which is retried.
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
- **A corrupt stored limit pauses trading.** A stored limit that is not a valid number (text, a negative, a fraction where a whole number is needed) is never replaced by the environment's value, which may be less careful than yours. At start the agent logs an error, leaves the value as it is, sends a `status` event (`reason` `limits_corrupt`) and pauses trading (`pauses` shows `limits_corrupt`, naming the limit; `GET /api/limits` marks it `corrupt`). A `resume` does not lift this pause. Set the limit with `PUT /api/operator/limits`: once every limit is valid, the pause is lifted. Stored limits that are not an object at all (`null` included) count as every limit corrupt; the agent keeps ticking meanwhile (its snapshots and `GET /api/status` stay current). Meanwhile the learner does not measure either (see [Learning](#learning)).
- **Resume re-baselines.** A confirmed `resume` that clears a kill or a daily-loss pause moves the drawdown peak, or the day's starting capital, to the current capital, so the limit does not trip again on the same numbers. Each confirmed resume after a kill therefore allows a further `MAX_DRAWDOWN_PCT`. The command's result records it (`rebaselined`). A row not valued within 24 hours of the resume keeps its old baseline (a mode switched on later does not forgive the drawdown it built while idle), and a second resume before the first is done joins it when it again clears the kill or the daily-loss pause: both commands are noted, and the 24 hours count from the later one.
- **An RPC's bar.** If the send RPC answers `barred` (Montra's did until its docs of 2026-12-03, which have no such answer), the agent pauses itself for an hour.
- **The fee recipient never trades.** With live swaps allowed, the agent refuses to start while the pool's fee recipient (`LaunchHook.recipientOf`) is the trading wallet. It reads the recipient again at least every 10 minutes, and kills itself if it becomes the trading wallet. A confirmed `resume` after a kill has it read again on that tick, before anything is sent: if it is still the trading wallet, the agent kills itself again, and until the read succeeds nothing is sent.
- **A stuck live trade.** A live trade whose fill still cannot be read after 10 tries is marked `stuck` (`GET /api/trades` shows `stuck` and `error`), and a `status` event says so (`reason` `trade_stuck`). It stays pending, so trading stays blocked until it settles. A mined swap whose receipt the node does not return also counts as a failed read and becomes stuck. A reverted swap with no receipt after 10 reads is booked reverted with gas 0, and its decision says so.
- **A send in a block with no receipt.** A held send the node returns in a block, but never with its receipt, is never sent again. After 10 such reads, a swap whose pool `Swap` log from that transaction proves it succeeded is recorded mined, and its trade becomes stuck as above. Any other (a funding send, or a swap without that log) gets one `status` event (`reason` `send_stuck`) and an error in the log, and nothing new is sent until it settles. Nothing settles it without its receipt, and the agent reads receipts through the read RPC: point `READ_RPC_URL` (or `MONTRA_RPC_URL` when `READ_RPC_URL` is blank) at a node that returns it. The error in the log names the one to change.
  - **Settle it.** Look up its `txHash` on the explorer. If the swap succeeded, read what the trading wallet received (the token for a buy, the quote for a sell) and send `POST /api/operator/trades/<id>/settle` with `{"amountOutRaw": "<that amount, in the smallest unit>", "reason": "..."}`. Confirm on the explorer that the transaction is on the canonical chain before you settle: a reorg that un-mined it looks the same as a lagging node.
  - The agent books it as filled on its next tick, as it books a fill read from a receipt: the trade's recorded amount in, your amount out, and the receipt's gas (0 when the receipt can't be read, and the decision says so). The fee isn't known, so it is left out.
  - A settled trade always has a time, so the risk checks count it (the gaps, trades per hour, net buying). It is its block's time. When that can't be read, the trade is booked at the later of the latest block's time and the swap's deadline (its signed deadline, else its own time plus `DEADLINE_SEC`): never earlier than it can have been mined. The decision says so, and the learner takes no markouts from it. When no time can be read at all, the command is rejected `settle_failed` and nothing is booked. Send it again once the node answers.
  - The server and the agent refuse a trade that isn't stuck (`not_stuck`), one already settled (`already_settled`), and one whose swap isn't mined in the send ledger (`swap_not_mined`): a reverted, dropped or unsent swap is booked reverted by the agent itself. They also refuse an amount under the trade's `minOutRaw`, or 10 times it or more, which catches an appended digit (`invalid_amount`).
  - If the agent fails while settling the trade (a database or node error, say), the command is rejected `settle_failed` and the commands behind it still apply. Send it again. If it fails only while booking a trade it has settled, the command is still applied: its result's note says so, and the agent books the trade on a later tick.
  - A database error a step earlier, while the agent reads the trade to check your command, is not caught that way: it fails the whole tick closed (nothing is read or traded after it). Your command stays pending, and it and the commands behind it are applied on a later tick. At start, the agent stops instead, and pm2 restarts it.
  - `GET /api/trades` shows `settledBy: "operator"` on a trade you settled.

## The candle strategy

`STRATEGY_MODE=candle` (the default on this branch) decides on the closed 1-minute candles. `STRATEGY_MODE=band` is the strategy before it: a band around a 30-minute reference price, 10 minutes between a buy and a sell.

- **It buys a fall others made.** The last 1 to 3 candles are red and fell 0.5% or more, and other traders sold more than they bought. The buy is half of their net selling.
- **It sells a rise others made, a clip at a time.** The last 2 candles are green and rose 0.5% or more. The sale is a quarter of what others net bought in the last candle, so inventory is left for the next round. With no outside buying it does not sell.
- **It does not answer its own trades.** A fall its own sale made is not bought back, and a rise its own buy made is not sold into.
- **It marks traders who trade against it.** A trader who took the other side within 2 minutes of its trades, 3 times in 6 hours, counts for nothing: their volume neither triggers nor sizes a trade.
- **It does not buy above its last sells or sell under its last buys**, for 60 minutes.
- **Its timing and size vary.** Each minute it waits a random 0 to 20 seconds and trades up to 25% smaller.

Every risk check still runs on every trade. Only the opposite-side gap is shorter. An agent that already ran keeps its stored gap: lower it once with `PUT /api/operator/limits {"oppositeSideGapSec": 300}`.

**Claude advising, not halting.** By default Claude's read can stop trading: a `manipulated` or `unknown` read, a pause of up to 120 minutes, or a side switched off. On a new launch that can sit the bot out through real buying. `INTEL_CAN_HALT=false` makes it advise only: a `manipulated` or `unknown` read trades as `volatile` (half size), and its pause and side switches are dropped, while its size and threshold multipliers still apply. The rules' own stops (anomalies, missing history) are unchanged. `INTEL_CAN_SHRINK=false` drops Claude's size multiplier too: its state still picks the size row (`volatile` is half), but it no longer shrinks a trade on top of that. `INTEL_MAX_PAUSE_MIN` (0 to 120) caps the pause when Claude may halt.

**Full-size dip-buys.** `CANDLE_BUY_FULL_SIZE=true` stops the size row from halving a dip-buy while the pool reads `volatile`, `thin` or trending, so a big dump gets a buy the chart shows. The buy is still `CANDLE_BUY_SHARE_PCT` of the outside selling, capped by `MAX_TRADE_PCT`, `MAX_TRADE_QUOTE`, depth sizing and the jitter. Sells keep the row, and `manipulated` and `unknown` still never trade. With it on, `CANDLE_BUY_SHARE_PCT=50` buys back half of a dump in every state. By default a buy also waits while the price is above the average of the agent's sells in the last `CANDLE_MEMORY_MIN`; in an uptrend those sells were lower on the climb, so a dump is often skipped (`above_last_sell`). `CANDLE_BUY_ABOVE_SELL=true` drops that wait: every round trip then costs the pool fee twice plus the gap.

**Quiet-period buys.** With `QUIET_BUYS=true`, when nobody has traded the pool for a random 1 to 5 minutes (`QUIET_MIN_SEC`, `QUIET_MAX_SEC`), the agent makes one small buy (`QUIET_SIZE_MIN_QUOTE` to `QUIET_SIZE_MAX_QUOTE`), at most `QUIET_DAILY_BUDGET_QUOTE` in 24 hours. Buys only: there is no sell on a timer, so the agent never trades against itself. The candle strategy's buy gates and every risk check apply, except `volume_share` (in a pool nobody else trades, the daily budget is the cap). Off by default.

**Inventory unwind.** With `UNWIND=true`, tokens bought on others' dumps are sold back bit by bit while the pool is quiet, so quote is ready for the next dump. Once the agent has bought nothing for `UNWIND_AFTER_MIN` (first in, first out: the newest buy is that old) and nobody has traded for a random `UNWIND_MIN_SEC` to `UNWIND_MAX_SEC`, it sells a random `UNWIND_SLICE_MIN_PCT` to `UNWIND_SLICE_MAX_PCT` of the token it holds, until the token is `UNWIND_STOP_TOKEN_PCT` of the wallet. The legacy unwind and `QUIET_BUYS` are mutually exclusive. A dip an unwind sale made is not bought back. Sells into real buying can also go under the recent buy price (`CANDLE_SELL_BELOW_BUY`), and take a bigger share while the wallet is heavy in token (`CANDLE_HEAVY_TOKEN_PCT`, `CANDLE_HEAVY_SELL_SHARE_PCT`).

**Outside flow only.** The agent answers other traders, never its own wallet or the owner's. `EXCLUDED_WALLETS` lists the owner's addresses, comma-separated; `OWNER_ADDRESS` and the fee wallet are always excluded, listed or not. List accounts, not contracts: a swap's trader is the account that sent its transaction, so for a Safe or another contract wallet list the accounts that send for it. The agent refuses to start with a contract in `EXCLUDED_WALLETS` (an EIP-7702 delegated account is fine) and warns when `OWNER_ADDRESS` is one. Their swaps still move the candles' prices, but their volume is never outside buying or selling, they are never marked as counter-traders, and they are left out of the pool volume that `volume_share` compares the agent's trading with. The candle strategy never trades against them: a fall they sold into is not bought, nor a rise they bought into sold, however little they traded and however much others traded beside them. Any trade of theirs on the other side, from the first candle of the run to the trade (the minute still open too), makes it wait with `owner_move`. Their trades are read from the stored swaps, so while those may stop short of the pool read's block, a trade waits with `swaps_behind` until they are whole again. That is when the node did not return a swap's transaction, the lookups ran out or the ingest failed; when the read's price is not the one the newest stored swap left (only a swap moves the price, so a log node behind the read left swaps out: they are read again); and when the read is older than one already made (a node behind). The log says which, each tick it lasts. Before a buy, `OUTSIDE_TRADES_BETWEEN` trades by other traders (default 1) must have landed since the agent's last sell; before a sell, since its last buy. A trade is a transaction: one that swaps the pool twice is one trade. Each swap must be at least `OUTSIDE_SWAP_MIN_QUOTE` (default 0.015). Live, the agent's last trade of a side is also its trading wallet's own last swap of that side on the chain, so a swap whose trade was never written still counts. The agent's own swaps, the excluded wallets' and, in candle mode, the counter-traders' do not count, nor does a swap in the same second as the agent's trade. A count that cannot be read blocks the trade. The rule is part of the opposite-side gap (`opposite_side_gap`), so it applies in band mode too, and the replay counts the same way. `CANDLE_MIN_FLOW_QUOTE` (default 0, off) is the least outside flow a trade answers: a dip-buy needs that much net outside selling, a sell that much net outside buying in the last candle. Less waits with `flow_too_small`.

The learner and the shadow tune the band strategy, so they are idle in candle mode. Support mode's band settings do not apply either. The settings are the `CANDLE_*` variables in `.env.example`; the design and its limits are in `docs/superpowers/specs/2026-12-06-elymm-candle-strategy-design.md`.

A decision's `reason` says why it waited: `no_move`, `no_outside_selling`, `no_outside_buying`, `flow_too_small`, `own_move`, `owner_move`, `swaps_behind`, `counter_traders_only`, `above_last_sell`, `below_last_buy`, `recovered`, `reversing`, `inventory_full`, `traded_this_candle`, `jitter_delay`, `buys_off` and `sells_off` (the state table's row or Claude's `allow_buys`/`allow_sells`). With `B_MODES=true` there is one more, `missed_candles`, and `buys_off` and `sells_off` can then also come from the mode: the decision's `moduleB` shows the mode, and `effective` the state and Claude's suggestion (see "Module B modes").

## Module B modes

Off by default. With `B_MODES=true` (candle strategy only), the agent reads the last 30 minutes of organic flow each minute and puts the token in one of seven modes (design V2.0, section 8: `docs/superpowers/specs/2026-12-08-module-a-b-design.md`). A mode only takes away or shrinks a trade the candle strategy would make. It never adds a trade, makes one larger or skips a check: a trade it shrinks is first checked at its full size, and a check that refuses that size refuses the trade. The agent refuses `B_MODES=true` with `STRATEGY_MODE=band`, `QUIET_BUYS=true`, `UNWIND=true` or `SUPPORT_MODE_ALLOWED=true` (Module B replaces the support overlay). It also refuses it unless `CANDLE_MIN_FLOW_QUOTE` is above 0: that is design V2.0's `B_MIN_FLOW_HYPE` (0.5, the launch template's value), the least organic flow every trade answers, so none is made in a quiet pool.

| Mode | When | Buys | Sells |
| --- | --- | --- | --- |
| EMERGENCY | the agent is killed | no | no |
| RISK | a RISK cause (below); it ends `B_MODE_HOLD_MIN` (5) minutes after the last one cleared | no | no |
| SELL-OFF | S1 or S2 (below); it ends when neither holds and the episode's lowest close is `B_SELLOFF_EXIT_MIN` (30) minutes old | no | no |
| WARMUP | under `B_WARMUP_AGE_H` (6) hours since the agent's first read with `B_MODES=true`, or the baseline not ready | at `B_WARMUP_SCALE_PCT` (50%) of their size, never more than HIGH or LOW (below) | at `B_WARMUP_SCALE_PCT` (50%) of their size, never more than HIGH or LOW (below) |
| HIGH | volume at least `B_HIGH_VOLUME_X` (2) times the baseline, with the imbalance within `B_HIGH_MAX_IMBALANCE` (0.2) | no | only with `B_HIGH_SELLS=true` |
| LOW | volume under `B_LOW_VOLUME_X` (0.8) times the baseline at every minute for `B_LOW_HOLD_MIN` (30) minutes, or fewer than `B_LOW_MIN_SWAPS` (3) transactions | at `B_LOW_SHARE_SCALE_PCT` (0: none) of their size | only while the token is at least `CANDLE_HEAVY_TOKEN_PCT` of the wallet |
| NORMAL | none of the above | yes | yes |

When several match, the one highest in the table wins. S1 is broad selling: net selling at least `B_SELLOFF_NET_SELL_X` (3) times the baseline, by at least `B_SELLOFF_MIN_SELLERS` (4) net sellers, in at least `B_SELLOFF_MIN_RED_RUNS` (3) red runs. S2 is a deep fall on selling: the last close `B_SELLOFF_DROP_PCT` (20%) or more under the 30-minute high, with the imbalance at or below `B_SELLOFF_IMBALANCE` (-0.5).

- **Organic flow.** Every swap except the trading wallet's, those of `EXCLUDED_WALLETS`, `OWNER_ADDRESS` and the fee wallet. Volumes, net selling and the imbalance count every organic swap. The counts (transactions and net sellers) count only swaps of at least `OUTSIDE_SWAP_MIN_QUOTE`. The imbalance needs `METRIC_MIN_SWAPS` (3) such transactions. With fewer it is unknown, and an unknown input never meets a test, so one large trade never makes HIGH.
- **WARMUP under HIGH or LOW.** WARMUP outranks HIGH and LOW but never trades more than they would. While the market under it reads HIGH or LOW (an unknown L1 reads LOW), each side trades at the smaller of `B_WARMUP_SCALE_PCT` and that mode's size. With the owner's defaults WARMUP then buys nothing, and while it reads HIGH it sells nothing either. A young pool with few swaps reads LOW.
- **The baseline.** The median organic volume of the closed 30-minute buckets (from :00 and :30 UTC) of the last `BASELINE_LOOKBACK_H` (72) hours. Only buckets the stored swaps fully cover count, from `BASELINE_SKIP_H` (6) hours after the agent's first read with `B_MODES=true`. It is ready at `BASELINE_MIN_SAMPLES` (24) buckets. The base the modes compare with is never under `BASELINE_FLOOR_QUOTE` (1), and is that floor until the baseline is ready. So WARMUP lasts about 18 hours after the modes are first turned on, however old the token, or about 12 with `BASELINE_SKIP_H=0`.
- **The hold.** A mode is held `B_MODE_HOLD_MIN` (5) minutes before a lower one in the table replaces it. A higher one replaces it at once. EMERGENCY's end goes through RISK's hold too: a confirmed `resume` that clears the kill and a pause together leaves the agent in RISK for `B_MODE_HOLD_MIN` minutes.
- **RISK's causes.** A restart, until the stored swaps are whole again and cover the last 30 minutes (the first time the modes run, about 31 minutes). Reads or stored swaps more than `STALE_RISK_SEC` (300) seconds behind. Inputs that cannot be read. The anti-snipe fee. Any pause, the daily loss's included. Claude's pause. A `manipulated` or `unknown` market state.
- **Fresh candles only.** After EMERGENCY, RISK or SELL-OFF ends, a trade needs candles that began at or after the next minute. A run that began earlier waits `missed_candles`: a missed candle is never traded late. A side the mode does not trade waits `buys_off` or `sells_off`, as when the state table or Claude turns it off; the decision's `moduleB` shows the mode. A trade a mode shrinks ends its reason with ` (<mode>: <n>% size)`, such as ` (warmup: 50% size)`. If a check refuses it at its full size, the decision is that block, at the full size, and nothing trades.
- **The candles the modes read.** Each minute closes at its last price, from the agent's reads or the stored swaps, and a minute with neither closes at the close before it. So after a restart the swaps refilled for the downtime show its red candles and its high, though the agent made no read then.
- **The owner's two choices.** Design V2.0 buys in LOW at half size and sells into HIGH. The defaults here do neither: `B_LOW_SHARE_SCALE_PCT=0` and `B_HIGH_SELLS=false`, in WARMUP too while the market under it reads LOW or HIGH. Set `50` and `true` for V2.0. SELL-OFF trades nothing either way.
- **What you see.** `GET /api/status` → `moduleB` (the mode, its causes, since when, the trade-from time, the baseline and the last inputs). A `status` event with `reason` `"module_b"` on each change. Each decision's `moduleB`. A log line on each change, such as `module B: risk -> warmup`.
- **Not in this build.** Module A's buying (its scores are watch-only: "Module A scores", below). The ledger and Module B's own capital, band and caps: the global limits and `AI_MAX_CAPITAL_QUOTE` stand in. Alerts. The launch time from the registries: the agent's first read with `B_MODES=true` stands in. That makes WARMUP longer, and WARMUP never trades more than HIGH or LOW would.

## Module A scores

Off by default, and watch-only. With `A_SCORES=true` the agent scores each closed chain minute as design V2.0, section 9, says (`docs/superpowers/specs/2026-12-08-module-a-b-design.md`), and records the result. Module A sends nothing, makes no paper or live trade, and changes no candle or Module B decision. `A_SCORES=true` needs `A_CEILING_MAX_QUOTE` (design V2.0's `A_CEILING_MAX_HYPE`; the pilot value is 10).

- **When it runs.**
  - Once per closed chain minute, on its own. The tick starts it last and never waits for it.
  - It makes no RPC call. It reads the stored swaps, the pool read the tick already made, and how far the learner's backfill of the token's older swaps has got.
  - The work is five short passes, and the job hands the event loop back once the swaps are read and merged and after each pass, so a tick waits at most one pass (about 30 ms on 200,000 swaps). A minute over its time budget runs no further pass.
  - One minute runs at a time, with at most 20 seconds to compute and 20 to record. A minute that closes while one is still in flight, its record included, is skipped, with one log line.
  - A minute that fails, runs out of time or has more than 300,000 stored swaps to read is recorded as `unknown`, with the reason `error`, `timeout` or `too_many_swaps` and a log line. The tick goes on as before.
  - The minute is the one before the pool read's block while that block is at most 30 seconds behind the clock. Once the newest such block is more than 30 seconds old (no read since, or a node stuck on an old head or more than 30 seconds behind), each minute of the clock is still recorded, as `no_score` (`stale_read`), so an episode's clocks keep running. The 30 seconds count from that block's own time, not from when it was read, and an older block read since (another node behind the same RPC URL) does not move them back: a head that stops at 12:00:55 has the minute ending at 12:01 recorded by the first tick after 12:01:25, as when the node stops answering then. With no such read since the agent started, the 30 seconds count from the first tick that reaches Module A. Each minute is recorded once and in order, so one recorded this way is not scored later when a fresher read comes.
  - Stopping the agent waits at most 45 seconds for the minute in flight. An agent that has lost its lease writes nothing more.
- **Its inputs.**
  - The stored swaps of the last 7 days, rebuilt into 1-minute closes.
  - Organic flow is Module B's: every swap except those of the trading wallet, `EXCLUDED_WALLETS`, `OWNER_ADDRESS` and the fee wallet.
  - The prices the Timeframe Score reads leave out the lift from the trading wallet's buys.
  - The history starts at the oldest stored swap. A Health window that reaches back before that is short: its metric scores 0, with the reason `short`. A Timeframe segment is scored on the minutes it has, and marked short.
  - The learner backfills the token's older swaps, from its launch, once its launch scan has found the launch: that can be after the agent's first minutes. Module A reads how far the backfill has got on each minute that passes the early gate (a fresh read and whole stored swaps, checked before anything is read; a minute that fails it reads nothing). While no backfill runs, such a minute then reads the stored swaps, and the late gate after those reads can still record it as `stale_read`, if the pool read or its block is by then more than 30 seconds old. By the backfill's state:
    - Before the backfill starts, or with no learner, the history starts at the oldest swap the agent stored, and minutes are scored on that. Until a backfill starts, a token can read younger than it is.
    - While it runs, where the history starts, and so the token's age, is not known. The start the agent had stands in (with none yet, the second after the block of that minute's pool read), kept across restarts. No minute is scored on it: each is recorded as `no_score` (`backfill_running`), or as `unknown` when reading the backfill's progress fails or takes over 20 seconds, and an episode's clocks keep running.
    - Once it is done, where the history starts and the last 7 days of swaps are read again from the database, and scoring resumes. The same holds when the backfill started and finished between two minutes, or while the agent was stopped.
    - A start stored by a build from before the stand-in mark is treated like a stand-in: while the own backfill runs, it is kept and no minute is scored on it; otherwise (the backfill is done, there is none, or it is another token's), it is read again from the stored swaps and the minute is scored on that.
- **Waiting on the learner's backfill.** While the own backfill is unfinished, Module A fails closed, and only the learner moves it:
  - It moves only in learner cycles: one every `LEARN_EVERY_HOURS` (24), one an hour after the start of a cycle that failed, or at the learner's next pass if that cycle ran longer (see "Learning"), or one when you ask for it (`POST /api/operator/learning/run`). Each cycle makes at most about 20,000 RPC calls for it (soft, as the learner's other call budgets: see "Learning"). A cycle that meets a transaction the node does not return stops the backfill at that block (`ownStuck`), and the next cycle starts again from the same block.
  - Until it is done, no minute is scored, for days on a long history, and for good while no learner runs or while that transaction stays missing. Each is `no_score`, with `backfill_running` (or `stale_read` or `swaps_behind` when the early gate fails), or `unknown`, with `error` or `timeout`, when reading the backfill's progress fails or takes over 20 seconds. The episode clocks still run, and nothing is bought (this build buys nothing anyway). The reason is the same whether the backfill is moving, stuck or not running at all.
  - With `STRATEGY_MODE=candle` the learner is idle (it tunes the band strategy only), so it starts no backfill and moves none: a backfill an earlier learner left unfinished keeps every minute unscored, and a `POST /api/operator/learning/run` stays pending.
  - For a new token it is short. It spans the token's launch block to the block before the first swap the agent stored (or the agent's ingest cursor, with none stored), so an agent that has stored the swaps from the launch on has a few blocks or none to wait for.
  - Its progress is the job document `own_backfill` in `corpus_launches` (`db.corpus_launches.findOne({ _id: 'own_backfill' })`): `token` (the token it is for, lowercase), `from` (the launch block), `until` (its last block) and `cursor` (the last block read). Module A counts it as its own when `token` is `TOKEN`, and as done when `cursor` is at least `until`; `until` − `cursor` blocks are left. `GET /api/learning` shows each cycle's `steps.collect.result`: `ownSwaps` (the swaps it added), `ownStuck` (`{ fromBlock }`, the block it stopped at, else `null`) and `gaps` (an entry with `part` `own_backfill` when its reads failed). `GET /api/status` → `moduleA` shows only the last minute's `reason`.
  - When it is stuck, the learner tries the same block again each cycle, and `POST /api/operator/learning/run` asks for a cycle now. A block that stays stuck cycle after cycle needs a node that returns the transaction: the learner reads through `READ_RPC_URL`, which the agent's market reads share. Do not move `cursor` by hand: the swaps it skips would be missing from the history Module A scores on.
- **The trigger** (V2.0 9.2). A candidate opens when all of these hold:
  - the last close is `A_TRIGGER_MIN_PCT` (30%) or more under the 24-hour high;
  - the token is at least `A_MIN_AGE_H` (24) hours old;
  - our own sells since the high are at most `A_OWN_SELL_MAX_PCT` (10%) of all sells. Our own are the trading wallet, `EXCLUDED_WALLETS` (which always holds `OWNER_ADDRESS`) and the fee wallet;
  - no pause is on (Claude's aside);
  - the last episode is far enough behind: a close `A_REENTRY_NEW_LOW_PCT` (10%) under its low, or `A_REENTRY_COOLDOWN_H` (6) hours since it ended.

  The candidate is severe when the deepest fall since the high is above `A_SEVERE_PCT` (50%).
- **The episode.** Each minute after the trigger, the episode becomes one of these:
  - REJECTED on a manipulation veto, or on a floor miss: Health under `A_HEALTH_WAIT_MIN` (60), or Timeframe under `A_TIMEFRAME_WAIT_MIN` (65). With `A_FLOOR_MISS_WAIT=true` a floor miss waits instead.
  - SEVERE until the owner approves it, which this build cannot do. So a severe episode is rejected `A_SEVERE_APPROVAL_MIN` (120) minutes after it is flagged.
  - ELIGIBLE when both scores reach the pass mark, S5 and S6 hold, the price is still a dip, and nothing blocks it. The pass mark is `A_SCORE_PASS` (80), or `A_YOUNG_PASS` (85) while the token is young.
  - WAIT otherwise.
  - EXPIRED `A_CANDIDATE_MAX_H` (6) hours after the trigger.

  A pause (except Claude's) holds the state, and the clocks keep running. ELIGIBLE buys nothing here: the record lists the checks a buy would also need (`unchecked`).
- **The scores.**
  - Health (V2.0 9.3) has 11 metrics and 100 points. Its bands are constants in code (score version `a1.0`), not settings.
  - A missing, stale or too-thin input scores 0. A share needs at least `METRIC_MIN_SWAPS` (3) swaps in its window.
  - H1's exit time assumes selling into `A_EXIT_SLICE_FLOW_PCT` (50%) of outside buying. With no outside buying on rising minutes, or nothing planned to exit (no capital, or `A_CEILING_PCT` or `A_POSITION_CEILING_PCT` at 0), H1 scores 0.
  - H9, H10 and H11 need Montra-wide data this build does not read, so they always score 0. The best Health here is 91.
  - Timeframe (V2.0 9.4) has six segments over 7 days, with version 1.0's weights.
  - A bounce counts only above the cost floor (V2.0 9.5): `A_COST_FLOOR_K` (1) times the round-trip cost. That cost is two pool fees plus a buy's impact. The impact is the depth probe's, and never above `MAX_IMPACT_BPS`, the most a buy may cost (V2.0 9.8).
  - Under `A_FULL_AGE_DAYS` (7) days the token is young. S1 drops out, and the other five segments' 90 points scale to 100. A segment with no data scores 0.
- **The planned sizes.** H1 and the cost floor read the sizes a buy would have:
  - the ceiling, `A_CEILING_PCT` (25%) of capital and at most `A_CEILING_MAX_QUOTE`;
  - the position, `A_POSITION_CEILING_PCT` (100%) of the ceiling;
  - the tranches, `A_TRANCHE1_PCT` and `A_TRANCHE2_PCT` (25% each).

  Nothing is bought at these sizes.
- **Volume is never a goal.** Flow is something Module A reads, never something it aims for.
- **What you see.**
  - `GET /api/status` → `moduleA`: the last minute and the open episode.
  - `GET /api/module-a/evaluations`: one row per minute, newest first, about 1,440 a day, kept.
  - A `module_a` event per row.
  - A log line on each episode change, such as `module A: episode 3 candidate -> wait`.

  docs/API.md has every field.
- **Not in this build.**
  - Buying, on paper or live: tranches, exits, Module B's gate on Module A, lots, the ledger and reservations, and the owner's approval of a severe episode.
  - Montra-wide data (H9 to H11), and alerts.
  - The launch time from the registries: the coverage start stands in.

## Managed recovery trading

Set `MANAGED_TRADING_MODE=observe` to record candidate decisions with the existing market, Module B and Claude inputs. Set it to `trade` for managed paper trading. Live execution still requires the deployment and runtime live switches. The profile uses `STRATEGY_MODE=candle`. Keep quiet buys, inventory unwind and support mode off. Set `BURN_PCT=0` for managed execution so inventory stays available for its exit rules.

- **Entry.** The agent verifies 24 hours of swap coverage and obtains the rolling high from closed one-minute prices. It waits through a rapid 5% fall in 5 minutes, a 10% fall in 15 minutes, a Module B sell-off or suspicious transaction activity. Entry requires a 35% drawdown at both the last close and the current price, a higher low in the last hour, 15 closes at least 3% above the prior low, and reduced outside selling pressure. A severely negative 24-hour trend also requires a positive hour with at least as much outside buying as selling. It can fill one recovery buy per episode.
- **Funding.** The live ledger starts at zero and credits settled creator-fee funds after activation. It tracks purchased tokens and their cost separately from the wallet's other assets. Orders wait if the usable fee balance is below the minimum. A recovery buy may use up to one quarter of that balance and leaves one minimum trade's worth in reserve. `MANAGED_PAPER_FEE_QUOTE` allocates part of `PAPER_START_QUOTE` as simulated fee revenue when the paper ledger first opens.
- **Exits.** The agent quotes slices of up to 10% of purchased inventory and sets an execution minimum of twice its weighted average entry price. It waits at least 30 minutes between fills and requires fresh outside buying, healthy flows and a confirmed recovery after a sell-off. Sale proceeds stay outside the creator-fee budget.
- **Quiet swaps.** Set `MANAGED_QUIET_SWAP_QUOTE` above zero for HYPE pools. Quiet restart requires a verified 30-minute window with zero outside swaps, a price range below 2%, and clear market and safety checks. Quiet Restart randomly varies between one, two, and three consecutive buys with settled creator-fee credit, then sells from the resulting quiet inventory in capped orders. If the buy allowance or inventory limit blocks another buy, it can start selling sooner. It picks a random delay of 1 to 2 minutes after each quiet fill. Set the bounds in seconds with `MANAGED_QUIET_INTERVAL_MIN_SEC` and `MANAGED_QUIET_INTERVAL_MAX_SEC`. Funding and safety checks can delay the next fill further. A quiet buy stays within `MANAGED_QUIET_FEE_CAP_PCT` of usable fee credit and preserves the minimum-trade reserve. The default is 25%. The configured amount is the cap on buy inputs and quoted sell proceeds, in HYPE; there is no hard limit under it, so the trade limits (`MAX_TRADE_PCT`, `MAX_TRADE_QUOTE`, `MAX_IMPACT_BPS`) and the creator-fee cap also bound quiet swaps. With `MANAGED_QUIET_SIZE_JITTER_PCT` above zero a quiet buy is drawn smaller by a random share up to that percentage, changing each minute, so the swaps are not all one size. `MANAGED_QUIET_LADDER=true` sells a quiet lot in steps instead of at once: the first sale sells a random 25-40% of it, the second a random 55-65% of what is held then, and later sales use the rest, subject to the per-order cap. An outside swap, a 2% price range, or an active warning pauses the cycle. Each restart rechecks the inactivity window and safety conditions. Regular orders retain their own sustained-recovery rules. Quiet sells can realize a loss. A quiet sale returns its proceeds to the creator-fee budget, up to what the sold lot cost, so a round trip costs the budget its fees and its loss and the cycle keeps its size; a gain stays outside the budget, as a regular profit sale's proceeds do.
- **Portfolio loss stops.** Set `MANAGED_PORTFOLIO_LOSS_STOPS=false` to keep evaluating managed trades through portfolio losses. The bot still checks real-time market conditions, inventory, funding and operator pauses.
- **Claude.** Set `ANTHROPIC_API_KEY` to enable market reviews. A valid review may veto or shrink a managed order through the existing Intel controls. Local market, risk and treasury rules still apply on every order, including during an API outage.
- **Quiet percentage sizing.** Set `MANAGED_QUIET_SIZE_MIN_PCT=20` and `MANAGED_QUIET_SIZE_MAX_PCT=40` to draw each quiet order size from the allowed portion of that range. For buys, the basis is settled creator-fee credit available in the wallet after the gas and minimum-trade reserves. For sells, it is the remaining quiet tokens held in the trading wallet. Set `MANAGED_QUIET_FEE_CAP_PCT=40` to allow the full 40% sizing target when other order limits permit. Quiet Restart waits when an order cannot fit both the percentage range and the trade limits. These settings determine the size when enabled. Set both to `0` for the standard sizing rules.
- **Paper liquidity.** Set `MANAGED_QUIET_SWAP_QUOTE=0` and `MANAGED_LP_MAX_QUOTE` above zero to simulate one passive position on a supported pool after 30 quiet minutes. The position uses managed quote and tokens, with combined value capped at 10% of the eligible fee balance and the configured maximum. An outside buy, a 2% price excursion, or loss of safe funding or market conditions suspends it and triggers a withdrawal when settlement is possible. A new quiet period is required before placement. The paper position and its fees are modeled from observed chain swaps. Live mode reports `live_route_unverified` until a PositionManager mint and withdrawal route is proven for the pool and send host and integrated with the signer.

`GET /api/status` and `GET /api/decisions` show `managed` context while the profile is in use. It includes the observed block, entry and exit waits, fee balance, average entry, Claude read ID and liquidity status. The status reflects the latest evaluated block. A new or interrupted ingest can leave the agent waiting for a full verified 24-hour window.

For an isolated 2 HYPE live-data paper trial, run `node scripts/live-paper.js <token-address> <new-report-directory> [minutes]` with the development dependencies installed. The default run is 120 minutes. For ERC-20 pools the runner uses a read-only route to express the virtual starting credit in the pool's quote asset and enforce the 0.05 HYPE-equivalent order cap at each decision block. It uses its own loopback MongoDB and exports the report, paper decisions, paper fills and outside market swaps to the supplied directory. The runner starts with no signing wallet.

## Support mode

An opt-in overlay on the strategy, for our own single-token deployment (`docs/superpowers/specs/2026-12-04-elymm-support-mode-design.md`).

While it is on, the agent:
- trades on smaller moves;
- leans towards buying dips;
- blocks trades whose price move a front-runner could profit from;
- spends a budget plus the creator fees it claims.

Then it turns itself off, and the agent goes back to its strategy.

It changes none of the integrity limits: trade gaps, trades per hour, volume share, net buying, impact, window move, the loss limits and the state machine all still apply. It makes no scheduled, patterned or self-matching trades: every trade still answers a move of the price away from the reference.

- **Two keys.** The deployment key `SUPPORT_MODE_ALLOWED` defaults to `false`, and nothing changes without it. Set it to `true`, then send `POST /api/operator/support` with `{"on": true}`. `{"on": false}` turns it off at any time. The steps are in [DEPLOY.md](DEPLOY.md), "Support mode".
- **The budget.**
  - It is `SUPPORT_BUDGET_PCT` (10% by default) of the capital at the agent's first settled valuation after it is turned on, on the row the agent trades on. Until then the start is pending.
  - The floor is `start × (1 − budget %) − max(0, swept − fees claimed)`. A sweep to the owner counts against the claimed fees first, so only a sweep beyond them lowers the floor (live start only).
  - At or below the floor, support mode turns itself off (`budget_spent`). A kill (`kill`), a switch between paper and live (`mode_changed`), or the deployment key taken away (`not_allowed`) also turn it off. Turning it on while it is on changes nothing and does not refresh the budget. It is rejected while the agent is killed.
- **The fees.** Every creator fee the funding cycle moves into the trading wallet while support mode is on is spendable on top of the budget. It raises the day's starting capital, so the daily-loss pause still paces the spending. The drawdown peak's basis is `capital − max(0, fees − swept)`, so spending the fees never trips the kill. Fee claims are booked on the live row only, so a paper run's budget does not grow from fees. To keep the fees in the trading wallet, set `FUNDING_AI_PCT=100` and an `AI_MAX_CAPITAL_QUOTE` high enough to hold them.
- **Limits to know.**
  - The floor is a fixed amount set at the start. Money deposited while support mode is on, and unrealized gains, sit above the floor and can be lost before it turns off. Turn support mode off before a manual deposit, then on again (a new start).
  - Fees kept in the session lower the drawdown kill's basis, so support mode can spend them without the drawdown kill firing. The daily loss pause still applies.
  - The public status shows the budget left, so anyone can see how close support mode is to turning off.
- **Settings:**
  - `SUPPORT_BAND_FEE_MULT` and `SUPPORT_EDGE_BPS` set the band: one pool fee plus 10 bps by default, never under one fee;
  - `SUPPORT_SELL_MULT` is how much bigger a rise a sale needs (1.5 times the band);
  - `SUPPORT_TARGET_TOKEN_PCT` is the inventory target (60%);
  - `SUPPORT_FRONTRUN_PCT` is the front-running guard's share of a round trip's fees (80%). The guard bounds the price move of our same-side trades over 60 minutes, and is exact only inside one liquidity range;
  - `SUPPORT_BUDGET_PCT` is the budget (above 0, at most 25).
- **Watching it:**
  - `GET /api/status` → `support` (`floorQuote`, `budgetLeftQuote`, `feesInQuote`; no `by`);
  - the `support` events on the stream;
  - each decision's `reason` (ends in `support mode`) and checks (`frontrun_guard`).
- **The learner.** While support mode is on, auto mode activates no version and logs that it skipped. You can still approve one.

## A small pool (depth sizing)

On a small pool, the trade the capital asks for (`MAX_TRADE_PCT` of it) moves the price too far. The 1x depth probe is taken at that same amount, so the rules read the pool as `thin`, and any trade would fail `price_impact`: the agent never trades, however much capital it has. `SIZE_TO_DEPTH=true` sizes trades to the pool instead (`docs/superpowers/specs/2026-12-05-elymm-depth-sizing-design.md`). How to set it up: [DEPLOY.md](DEPLOY.md), "A small pool".

- **The cap.** The largest trade is the smaller of the capital's (`MAX_TRADE_PCT`, `MAX_TRADE_QUOTE`) and what the last depth probe says the pool takes at the target impact, for that side. The cap comes before everything that scales a trade down (the deviation, the state row, Claude's size suggestion, `sizeScale`).
- **The target impact.** `DEPTH_TARGET_PCT` (70% by default, above 0 and at most 90) of the smaller of the effective `maxImpactBps` limit and the active version's `thinImpactBps` (`THIN_IMPACT_BPS` until the learner moves it): 70 bps with the defaults. An operator's `PUT /api/operator/limits` or a new version moves it on the next tick.
- **How the cap is read from the probe.** The probe measures the impact of a buy and a sell at 0.25, 1 and 4 times its amount. Between two probes the cap is a straight line between them. Below the smallest, it is a straight line through zero. It is never above the largest probe (4 times the amount), so the cap can grow back by at most 4 times per probe when liquidity returns. A probe the pool refused counts as 10000 bps. A side whose impact could not be read is unknown, and a trade on that side waits (`no_depth`): an unknown cap never means no cap.
- **The probe follows the trade.** The next probe's 1x amount is the smaller of the capital's largest trade and the two caps, but never under `MIN_TRADE_QUOTE`; with either cap unknown, it is the capital's amount, as before. So the 1x impact the rules read is that of a trade the agent would really make: once fitted, a small pool no longer reads `thin` because the capital is large. A pool where even `MIN_TRADE_QUOTE` moves the price `THIN_IMPACT_BPS` or more still reads `thin`. The probe amount is stored with the probe, so a restart keeps it while the probe is fresh; a probe stored without it (from before this setting) gives no cap until the next probe. The first probe after turning it on is at the capital's amount, so for one probe interval (`DEPTH_EVERY_TICKS` ticks) the pool can still read `thin`.
- **What makes a small pool `thin`.** Once the probe is fitted, a small pool is no longer classed `thin` because of the agent's capital; it is `thin` only when even `MIN_TRADE_QUOTE` moves the price `THIN_IMPACT_BPS` or more. So `MIN_TRADE_QUOTE` is the setting that says "this pool is too small to trade in": set it to the smallest trade worth making. All other limits (window move, volume share, net buy, trades per hour, loss limits) apply unchanged.
- **It only makes trades smaller.** No limit changes or is skipped: every risk check, `price_impact` included, runs on the exact quote of every proposal as before. It does not make a pool deeper: on a pool that takes 20 units at the target, trades are 20 units.
- **Two new waits.** `pool_too_thin`: the pool's own cap for the side is under `MIN_TRADE_QUOTE`; a capital or `MAX_TRADE_QUOTE` that puts the trade under the minimum stays `below_min_trade`, as with the setting off. `no_depth`: there is no usable cap for the side (no probe yet, a probe older than three probe intervals, a side that could not be read, or no target because the effective `MAX_IMPACT_BPS` is 0). Both wait; neither trades.
- **Watching it:**
  - `GET /api/status` → `depthSizing`: `on`, the target in bps, the probe's 1x amount and the buy and sell caps of the last tick;
  - a decision the cap applied to keeps it in MongoDB as `depthCapQuote` (the `decisions` collection; `GET /api/decisions` does not show it).
- **Known limits.**
  - The straight-line estimate is exact only inside one liquidity range. The `price_impact` check on the real quote is the authority: a proposal over the limit is refused as before, and the next probe corrects the cap.
  - The learner's replay does not apply the depth cap (see [Learning](#learning)).
  - After a sudden large loss of liquidity the cap can be too high for 2 or 3 probes; `price_impact` refuses the proposals meanwhile.
  - One probe amount serves both sides, so a side the pool refuses holds the other side down.
  - A pool that refuses even the minimum probe keeps the agent waiting until it stops refusing.
- With `SIZE_TO_DEPTH=false` (the default) every tick, decision, probe and stored document is exactly as before; only `GET /api/status` and the `status` event gain the `depthSizing` field, with every value but `on` null.

## The burn

`BURN_PCT` (a percent from 0 to 5, in steps of 0.01; default 0, off) of the tokens of every filled trade goes to the token's `burn()`: on a buy, of the tokens it received; on a sell, of the tokens it sold, burned from what the wallet still holds. `GET /api/burns` shows what is owed, burned, on its way and left, and each burn. How to set it up: [DEPLOY.md](DEPLOY.md), "The burn".

- **What is owed.** Each filled trade owes `floor(tokens traded × BURN_PCT / 100)` in the token's smallest unit, written on the trade once, when it is booked: a later change of `BURN_PCT` changes nothing already owed. Paper and live are counted apart. With `BURN_PCT=0` nothing is written and nothing is burned.
- **On paper** the burn comes off the paper row's tokens at the fill, in the same write as the fill, with no transaction, and its cost with it (below). A burn written before a booking that failed comes off on the retry, whatever `BURN_PCT` is by then.
- **Live** burns need two keys, as every live action does: `LIVE_BURNS_ALLOWED=true` in the environment, and live mode at runtime (the swaps switch). While either is off, nothing is burned and the owed adds up; once both are on, the next burn takes everything owed, once.
- **When a live burn goes.** At most once every `BURN_EVERY_SEC` seconds (10 or more; default 60), on a tick that neither traded nor moved money, with no pending trade and no unsettled send, no pause, kill or bar, and the trading wallet's HYPE above `GAS_RESERVE_HYPE`. It burns what is owed and neither burned nor on its way yet, never more than the wallet holds; the rest waits for the next burn. Burned and on its way together never pass what is owed: counts that would are an error, and nothing more is burned until someone has looked.
- **From the trading wallet only, never the dev wallet.** The send allowlist has one rule for it, and only while live burns are on (`BURN_PCT` above 0 and `LIVE_BURNS_ALLOWED=true`): `burn(amount)` on this pool's token, from the trading wallet, with no value and an amount above 0. The fee wallet may not burn. The dev wallet, the token's `creator()` that launched it, never trades with `BURN_PCT` above 0: with a trading key and `LIVE_SWAPS_ALLOWED=true`, the agent refuses to start while the trading wallet is the `creator()`, or while `creator()` cannot be read. Trade from another wallet. (The burn step also reads `creator()` itself before its first burn, and burns nothing from it.)
- **The owed is the trading wallet's.** A burn goes from the wallet the agent runs with, so the agent refuses to start with another trading wallet than the last start's (or with none) while the live burns have not burned all they owe, or, with `BURN_PCT` above 0, while a live trade is still to be booked (a live swap a crash left with no trade counts too, though `GET /api/burns` does not show it yet). It never burns one wallet's owed from another wallet's tokens. The owed burns only while that wallet trades live (both keys of live swaps, `LIVE_BURNS_ALLOWED=true`, no pause or kill): a start with it on paper keeps it owed. DEPLOY.md, "The burn".
- **Read from the receipt.** What a burn burned is its receipt's `Transfer` from the trading wallet to the zero address, never a balance. A burn whose outcome is not known yet (it may still land) holds the next one back until it settles, across a restart too. Its signed bytes are re-sent only while live burns are on.
- **A failed burn stops every burn until it is reviewed.** A burn mined and reverted, or whose receipt has no such `Transfer` or one of another amount, is `failed`: an error in the log and a `burn_failed` event. No live burn is sent until an operator has looked at it on the explorer and set its `reviewedAt` (with `burnedRaw` set to what the chain shows): DEPLOY.md, "The burn". A burn refused before it ran, or never signed, burned nothing and does not hold the next one back. A refused burn is closed only once the send ledger holds none of its signed bytes: while it does (the ledger's write failed, say), it stays on its way until the ledger settles it.
- **It is a cost.** The burned tokens leave at the row's average cost and bring nothing back: realized P&L (and today's) falls by `burned × avgCost`, as a sale for nothing would book it, and the average cost of the tokens left is unchanged. On paper at the fill; live once the burn is confirmed (a failed one once it is reviewed, at the `burnedRaw` recorded), each burn once.
- **It counts against the loss limits.** The burned tokens leave the wallet, so the capital falls by their value, and the daily-loss and drawdown limits count a burn as a loss. A backlog burned at once (the catch-up after `LIVE_BURNS_ALLOWED` was off, a review or a bar) counts in full on that day: one worth `MAX_DAILY_LOSS_PCT` of the capital trips the daily-loss pause (to 00:00 UTC) on its own, and one worth `MAX_DRAWDOWN_PCT` of the peak the drawdown kill. Keep live burns on while the agent trades live, so each burn stays small.
- **The events.** `burn_sent`, `burn_confirmed` and `burn_failed` on the stream (`docs/API.md`).

## Learning

Stage 1 trades by a fixed table: the same market gets the same response forever. Stage 2 lets the agent learn from how that response has worked out, within fences that keep it safe. **The learner is optional.** Without it the agent runs its active strategy version, which is `v1.0` until one is promoted, exactly as it did before.

**The learner never sends and never writes the agent's state.** It holds no keys and builds no wallet: the wallet variables a shared `.env` gives it (`TRADING_*`, `FEE_*`, `KEYSTORE_PASSPHRASE`) are dropped from its environment before its config is loaded. Its RPC client cannot send. It asks the agent for every change to the agent's state through commands, which the agent applies. What it writes:
- its own collections: `learning_cycles`, the corpus (`corpus_launches`, `corpus_tokens`, `corpus_swaps`), and `strategies` (new candidate versions, and their `evidence`; never a status, which only the agent sets);
- `swaps`: the own token's backfill (real chain rows, as the agent's ingest writes them), and each row's liquidity fill and `fillTried` mark;
- `trades`: `markouts` and `costBps`, each set once, only where absent;
- `commands` (always `by: "learner"`), `events` (its `learning` events), `counters` (version and cycle numbers) and `locks` (its own lease, `learner`).

**v1.0 is seeded once.** On its first start the agent stores `v1.0` from your stage 1 settings (`EDGE_BPS`, `REF_HALFLIFE_MIN`, `TARGET_TOKEN_PCT`, `VOL_HIGH`, `THIN_IMPACT_BPS`, `TREND_PCT` and the stage 1 state table). After that the stored `v1.0` is the baseline, and changing those variables is warned about at start, not applied. To change the baseline, learn a new version or approve one. The ranges below are built around the stored `v1.0`, not the current environment.

**What learning may change.** A strategy version holds only these, each inside a built-in range:
- the strategy: `edgeBps`, `refHalflifeMin`, `targetTokenPct`, `sizeScale` (which can only shrink a trade);
- the classifier's three thresholds: `volHigh`, `thinImpactBps`, `trendPct`;
- the per-state rows for `calm`, `trending_up`, `trending_down`, `thin` and `volatile`: threshold multiplier, size multiplier, and whether buys and sells are allowed.

**What learning may never change.**
- The operator's risk limits, the `HARD_*` ceilings and the 16 risk checks (the integrity rules).
- The send allowlist, and anything about keys or wallets.
- `calm`'s threshold multiplier (always 1), and the `manipulated` and `unknown` rows, which never trade.
- **Live trading.** There is one active version, used by paper and live alike, but learning never turns live trading on, and activating a version never turns a live switch on.

**A cycle.** Every `LEARN_EVERY_HOURS` (24), or when the operator asks, the learner runs these steps, each saved as it finishes. A crash resumes at the first unfinished step, and an unfinished cycle older than a full interval is abandoned.

| Step | What |
| --- | --- |
| `collect` | Reads new swaps for the corpus and fills any gap in the own token's history |
| `measure` | Markouts at 1, 5 and 30 minutes, execution cost, adverse selection and P&L by state, for paper and live; and how Claude's earlier market reads turned out |
| `search` | `LEARN_SEARCH_SIZE` numeric candidates around the active version, each moving 1 to 3 numbers by at most `LEARN_MAX_STEP_PCT`; the best 3 on training days go on. It searches the overlap of this process's `LEARN_RANGE_*` and the agent's ranges (from its state), and can move a param that is 0 up; Claude's candidates are not replayed on training days |
| `research` | Claude reads the measurements and its own notebook, diagnoses, and proposes up to 3 candidates; its numbers are clamped to the ranges and the step bound |
| `validate` | Every candidate and the active version are replayed on days held back for validation, and under three stress scenarios (thin liquidity, a sell-off, abnormal activity) |
| `explain` | Claude writes a plain-language explanation of the winner, at most 120 words |
| `shadow` | The winner is saved as a candidate and a shadow trial is queued |

**The replay is the judge, and Claude only researches.** The replay runs the production decision code over markets rebuilt from recorded swaps. A candidate wins only when it beats the active version by `LEARN_MIN_GAIN` on validation days, on at least `LEARN_MIN_WIN_PCT` percent of them, holds up in each stress scenario, and (once the own token has `LEARN_OWN_MIN_DAYS` days) beats it on the own token alone. With at least 20 own paper fills, a median error above `LEARN_MAX_MODEL_ERROR_BPS` between the replay's price and the real fill stops the cycle from proposing. If Claude fails (no key, timeout, bad output, the daily budget `LEARN_DAILY_BUDGET_USD` spent), the cycle goes on without it. A call that times out may still be billed in full, so it counts against that budget at an upper bound: every byte of its input as a token at the input price, plus its whole `max_tokens` at the output price.

**Every version starts from the same position.** Each replayed day starts every version, the active one and each candidate, from `LEARN_REPLAY_CAPITAL_QUOTE` split at the active version's `targetTokenPct`. A candidate with another target has to trade its way there through the engine, paying the fees and impact, rather than being handed its own split for free: otherwise a lower target would win every falling market on price direction alone. A shadow trial likewise starts from the actual balances of the row it is compared against (the paper row, or the live row when the agent trades live). Each version's inventory deviation is still measured against its own target.

**A known limit: the replay's own-token market includes our own live swaps.** The own token's recorded swaps are replayed as they happened, ours included. Once the agent trades live, the recorded price path and pool volume carry its own impact, so a candidate is replayed on a market partly shaped by the active version it is compared with, and the volume-share check counts our live volume as the pool's. Paper fills never move the pool, and the other tokens' history has none of our swaps. The replay also does not model Montra's floor on sells at the opening price; the model-error gate is what catches a pool where it matters.

**A known limit: the replay does not size to depth.** The replay sizes trades without the depth cap, even with `SIZE_TO_DEPTH=true`, and keeps its own impact model. On a small pool its replayed trades are therefore larger than the live agent's, and a candidate is judged on trades the agent would not make. Worse, the replay does not fit its sizes there: it reads the market `thin` and has most proposals refused by `price_impact`, so it evaluates a strategy that barely trades, while the live agent trades the `calm` row. Its evidence on a small pool is unrepresentative: keep `LEARN_AUTO_ALLOWED=false` on such a pool.

**A failed cycle is tried again after 1 hour,** not a whole interval later (an RPC outage, say). Each new attempt is a new cycle, so it can repeat the Claude research call: up to 24 times a day, and never past `LEARN_DAILY_BUDGET_USD`. Set that budget to 0 to turn Claude off.

**No learning on corrupt limits.** While a stored runtime limit is corrupt (the agent's `limits_corrupt` pause, under Operating), the learner does not measure: a replay or a trial scored with it would score nonsense.
- A cycle stops before its next step and ends failed, with outcome `limits_corrupt` and the limits named in its log line and in that step's `error`. It is tried again an hour later, like any failed cycle.
- No shadow trial or probation is judged. One past its end waits, and is judged over its own hours once you have set the limits.
- Auto mode activates nothing: the agent is paused, so a new version's probation would run with nothing trading, and then pass unjudged. A proposed version waits until the limits are valid.

**The corpus and its RPC load.** The replay learns from other Montra tokens as well as from this one. Up to `LEARN_CORPUS_SIZE` (8) tokens with at least `LEARN_CORPUS_MIN_SWAPS_DAY` swaps a day over the window are chosen, tokens paired with the own token's quote first, and chosen again every `LEARN_CORPUS_REFRESH_DAYS` days. `LEARN_CORPUS_TOKENS` replaces the choice with your own list. The corpus is read, never traded.
- **The first cycle is the heavy one.** It reads the whole window (`LEARN_WINDOW_DAYS`, 30) of logs for each corpus token, plus the own token's history back to its launch. Later cycles read only new blocks. Corpus swaps are kept for the window plus 7 days in MongoDB.
- **An `eth_getLogs` weighs 10 on Montra's RPC.** The allowance is 6,000 a minute per connection (an IPv4 address, or an IPv6 /64), counted by weight (Montra's docs of 2026-12-03, line 2517: `https://montramarkets.xyz/llms-full.txt`, Limits), and **shared with the agent** when both use the same connection. So the learner is paced low: `LEARN_RPC_PER_SEC` is 2 by default (at most 120 requests a minute, 1,200 weight if every one is a log query). It splits log ranges to stay under Montra's limits, and halves a range the node is too busy for (a log query answered busy is not asked again as it is); every range it asks after that, the other half included, is at most that size. It halves at most 4 times a scan, so a scan finishes on a node busy only above a sixteenth of its largest query (6,250 of the agent's 100,000-block ingest query). A node busier than that fails the read with its fifth busy answer, for the agent's swap ingest as for the learner: the cursor stays, and each tick or cycle tries again, so the ingest waits until the node is less busy (or `READ_RPC_URL` points at another node). A provider's rate limit, even under the same code, is backed off and retried instead. Every send attempt counts against the same allowance, refused or not (docs 2026-12-03 2520).
- **The call budgets are soft.** The learner's collect steps stop at a call budget (20,000 calls a step, split equally among the corpus tokens), but it is checked between ingests: a token may overshoot its share by one ingest (up to 10,000 blocks of logs and their transaction lookups), and the setup reads (the registry addresses, the block-at-time search) are counted but not budgeted.
- **Rows and launches it cannot read are skipped, not retried for ever.** A stage 1 swap row whose log the pool's Swap logs do not hold is marked `fillTried` after one complete read and not selected again; a row with a liquidity but no LP fee is read again for the fee. A corpus choice skips a launch whose `tokenView` reverts (a `LEARN_CORPUS_TOKENS` list naming it still fails). To retry marked rows (say after a node lag), clear the flag: `db.swaps.updateMany({ fillTried: true }, { $unset: { fillTried: '' } })`. A stuck own-token backfill (a transaction the node does not return) shows as `ownStuck: { fromBlock }` in the collect step's result.
- **Use a separate `READ_RPC_URL` for the learner when you can,** so that the first backfill cannot eat the agent's reads. `READ_RPC_URL` defaults to `MONTRA_RPC_URL`.
- **A `READ_RPC_URL` provider must refuse an oversized `eth_getLogs`, not cut it short.** The learner marks rows `fillTried`, and moves its log cursors, only over a span it read whole, and it can tell a span was too big only from the node's refusal (Montra's RPC refuses an answer over 10,000 logs, as measured). A provider that silently returns fewer logs than the span holds (a cap below 10,000 with no error) would let rows of a partly read span be marked tried, and a cursor pass logs it never got. Check your provider's behaviour before you point the learner at it; if you used one that truncates, clear `fillTried` as above.

**Shadow, proposal, approval.** A winner is saved as a candidate, then trades on paper beside the active version for `LEARN_SHADOW_HOURS` (24), with every risk check running on its own history. It never sends and never touches the paper or live rows. After the 24 hours the learner scores it against the row the active version traded (live when the agent traded live in those hours, else paper):
- **Passes the trial** (its score is at least the active row's less `LEARN_SHADOW_TOLERANCE`, with no loss limit breached; a trial where neither side traded passes on the replay evidence alone, and says so): it becomes `proposed`.
- **Fails:** it is `rejected`, with the reason. A trial with fewer than 2 snapshot marks over its hours is also rejected: there is nothing to judge it on.
- **One at a time.** While a version is in a shadow trial, proposed or on probation, a later winner is recorded but not trialled.

| Mode | What happens to a proposal |
| --- | --- |
| **Approval** (default) | Nothing, until the operator approves it. It waits as long as it takes. |
| **Auto** | The learner activates it at once. Both keys must be on. |

**Auto mode needs two keys, as live trading does.** `LEARN_AUTO_ALLOWED=true` in the environment (default `false`) and the runtime switch `POST /api/operator/live {"learning": true}`. The API refuses the runtime switch when the environment forbids it (`409 not_allowed_by_env`). **Auto mode never switches a side back on by itself:** a version that turns `allowBuys` or `allowSells` from false to true for a state stays `proposed` for the operator. Each promotion moves any number by at most `LEARN_MAX_STEP_PCT`. Set `LEARN_AUTO_ALLOWED` the same for the agent and the learner: an activation the agent refuses (its own is `false`, say) is not queued again while that agent runs; after the agent restarts it is tried once more, and otherwise the version waits for the operator's approval.

**Probation and rollback.** When a version is activated, the version it replaced runs as the shadow for `LEARN_PROBATION_HOURS` (48), in approval and auto mode alike.
- **The agent rolls back by itself** when the daily-loss pause or the drawdown kill trips during probation. It records the due rollback in its state, so a crash before it is applied does not lose it, and goes back to the previous version, marking the new one `rolled_back`. Until it is applied, nothing trades (not even once the daily-loss pause ends at 00:00 UTC), the shadow does not decide, and a probation pass or an approval is refused (`rollback_due`).
  - **The exception: a previous version outside the ranges.** If a `LEARN_RANGE_*` was narrowed during the probation so that the previous version fails the agent's ranges, the agent rolls back to `v1.0` instead (always valid: the ranges are built around it), with an error in the log naming both versions. Only if that is refused too is the due rollback dropped, with an error in the log; the drawdown kill or daily-loss pause that made it due still holds.
- **The learner compares at the end of probation.** It rolls back when the previous version's shadow score beats the new version's score by more than `LEARN_ROLLBACK_MARGIN`. Otherwise probation passes and the previous version stays retired. A probation where neither side traded passes, and says so (it is never rolled back on no evidence).
  - **A probation with nothing to judge on waits for the operator.** When the previous version could not run as the shadow (a `LEARN_RANGE_*` narrowed since, say), there is no shadow row to compare: the learner queues nothing and logs a warning once, and the operator passes or rolls back.
  - **It only asks for a rollback the agent will accept.** It judges that by the agent's ranges, which the agent writes to its state at every start (the learner's own `LEARN_RANGE_*` may differ), as auto mode does. When the previous version fails them, the rollback goes to `v1.0`. When no version qualifies (in practice never: `v1.0` always passes, and is never on probation), it queues nothing, keeps the comparison on the version with `noTarget: true`, and logs a warning once per probation. That comparison stands: later checks do not compare again, and only look for a version the agent accepts. The probation then goes on until the operator rolls back to a version the agent accepts, or widens the range and restarts the agent (the learner then queues the rollback the kept comparison called for).
- **An unjudged probation passes.** When no snapshot marked the window (they live 7 days), the learner passes the probation with the note `unjudged: no marks in the window`, which the `probation_passed` event carries.
- **The operator can roll back at any time**, in any mode, to the previous version or to any version that was active before. It only returns to settings that were already approved.
- **A rollback leaves no proposal standing.** Any version waiting as `proposed` is rejected with it (`superseded by rollback to <toId>`), and the agent refuses to shadow or activate a version measured against another version than the active one (`stale_parent`), whoever asks: it was never compared with what it would replace.
- **Nothing ends a trial or probation by the agent's clock.** The learner checks every minute, during a running cycle too (between its steps, replays and chain reads). With no learner running, a trial or probation simply continues, and only the agent's own loss-limit rollback applies.

**A crash in the middle of a strategy command.** The agent saves what a strategy command will do (its plan) before it writes anything. If it is cut short, the next start finishes that saved plan as it was decided, even if the environment changed in between (`LEARN_AUTO_ALLOWED`, for instance). Only the strategy state may not have moved on: when another write came first (the agent's own rollback, applied at start before the commands), the saved plan is refused (`stale_plan`) instead of written over it. The agent's own rollback has no saved plan, so at every start the agent also makes the version documents agree with the active version in its state: only that one is `active`, and each change is logged. Another one still marked `active` that was activated after it is the version a cut-short rollback was taking out: it becomes `rolled_back` (`reconciled at start: a rollback to <id> was cut short`), so a later rollback that names no target can never land on it. Any other becomes `retired`.

**The operator calls.** All need `x-api-key` (`OPERATOR_API_KEY`), and each answers `202` with the queued command. The agent applies it within a tick, except `learning_run`, which the learner takes within about a minute. A command posted a moment after another waits up to 2 seconds for it, if the earlier one is not visible yet, so they are applied in the order they were made.

| Call | Body | Does |
| --- | --- | --- |
| `POST /api/operator/strategy/approve` | `{"versionId": "v1.3"}` | Activates a `proposed` version and starts probation |
| `POST /api/operator/strategy/reject` | `{"versionId": "v1.3", "reason": "..."}` | Rejects a `proposed` version, or one in its shadow trial |
| `POST /api/operator/strategy/rollback` | `{"toId": "v1.2", "reason": "..."}` (both optional) | Returns to `toId`, or the previous version (the server resolves it when it takes the call, and stores it as `toId`) |
| `POST /api/operator/learning/run` | `{}` | Starts a cycle on the learner's next check (within a minute, or once a cycle it is running ends); stays pending while no learner runs |
| `POST /api/operator/live` | `{"learning": true}` | The runtime half of auto mode |

To read it, with no key: `GET /api/strategy` (the active version, the shadow, probation, and the two auto keys), `GET /api/strategy/versions`, `GET /api/learning` and `/api/learning/latest` (each cycle's steps, candidates, scores and outcome), `GET /api/performance?mode=paper|live|shadow`, `GET /api/intel/track-record`, and the `learning` event on `GET /api/stream`. All are in `docs/API.md`.

**Settings.** `.env.example` lists each with its default. The values are checked at start, and a bad one stops the process with its name.

| Variable | What | Default |
| --- | --- | --- |
| `LEARN_EVERY_HOURS`, `LEARN_WINDOW_DAYS` | How often a cycle starts, and how many days of history it reads | 24, 30 |
| `LEARN_STEP_SEC`, `LEARN_REPLAY_CAPITAL_QUOTE` | The replay's step in seconds; the starting capital of each replayed day, split at the active version's `targetTokenPct` for every version | 15, `PAPER_START_QUOTE` |
| `LEARN_DD_WEIGHT`, `LEARN_INV_WEIGHT` | The score: return %, less this much per % of drawdown and per % of inventory off its target | 1.0, 0.02 |
| `LEARN_SEARCH_SIZE`, `LEARN_MAX_STEP_PCT` | Numeric candidates per cycle; the most any number may move, as a share of its value | 24, 25 |
| `LEARN_MIN_GAIN`, `LEARN_MIN_WIN_PCT`, `LEARN_STRESS_TOLERANCE` | The pass rule: score gain, share of days won, and the score a stress scenario may lose | 0.10, 55, 0.25 |
| `LEARN_IMPACT_DECAY_MIN`, `LEARN_MAX_MODEL_ERROR_BPS` | How fast the replay's own price impact fades; the pricing error that stops a proposal | 10, 25 |
| `LEARN_SHADOW_HOURS`, `LEARN_SHADOW_TOLERANCE` | The shadow trial's length and the score it may trail by | 24, 0.25 |
| `LEARN_PROBATION_HOURS`, `LEARN_ROLLBACK_MARGIN` | Probation's length; the score the previous version must lead by to roll back | 48, 0.25 |
| `LEARN_OWN_WEIGHT`, `LEARN_OWN_MIN_DAYS` | How much more an own-token day counts; the days needed before the own token must pass alone | 3, 7 |
| `LEARN_CORPUS_SIZE`, `LEARN_CORPUS_MIN_SWAPS_DAY`, `LEARN_CORPUS_REFRESH_DAYS`, `LEARN_CORPUS_TOKENS` | The corpus: how many tokens, how active, how often chosen again, or your own list | 8, 50, 7, blank |
| `LEARN_RPC_PER_SEC` | The learner's read rate (see the RPC load above) | 2 |
| `LEARN_MODEL`, `LEARN_TIMEOUT_MS`, `LEARN_DAILY_BUDGET_USD`, `LEARN_NOTEBOOK_CYCLES` | Claude as researcher: model, call timeout, its own daily budget, and how many past cycles it sees | `claude-opus-5-5`, 120000, 5, 10 |
| `LEARN_AUTO_ALLOWED` | Auto mode, environment key | false |

**Narrowing a range.** The environment may only narrow a parameter's built-in range, with `LEARN_RANGE_<NAME>=min,max`, inside it. A range outside it, or for a true/false parameter, stops the start. A baseline value outside its range widens the range to include it, with one warning per parameter at the start (also when the range was a `LEARN_RANGE_*` you narrowed to exclude v1.0). A stored version is checked against these ranges when it is read, and the agent refuses one that fails and stays on the version it has. A command to shadow, activate or roll back to such a version is refused at once (`invalid_params`), and auto mode never queues its activation. The agent's ranges are the ones that count: it writes them to its state (`learnRanges`) at every start, and the learner judges by those, not by its own `LEARN_RANGE_*`. Narrowing a range takes effect for the agent when it restarts.

| Parameter | Built-in range | Variable |
| --- | --- | --- |
| `edgeBps` | 10 to 300 | `LEARN_RANGE_EDGE_BPS` |
| `refHalflifeMin` | 5 to 240 | `LEARN_RANGE_REF_HALFLIFE_MIN` |
| `targetTokenPct` | 20 to 80 | `LEARN_RANGE_TARGET_TOKEN_PCT` |
| `sizeScale` | 0.1 to 1 | `LEARN_RANGE_SIZE_SCALE` |
| `volHigh` | 0.01 to 0.1 | `LEARN_RANGE_VOL_HIGH` |
| `thinImpactBps` | 30 to 300 | `LEARN_RANGE_THIN_IMPACT_BPS` |
| `trendPct` | 3 to 30 | `LEARN_RANGE_TREND_PCT` |
| `states.trending_up.thresholdMult` | 1 to 4 | `LEARN_RANGE_STATES_TRENDING_UP_THRESHOLD_MULT` |
| `states.trending_down.thresholdMult` | 1 to 4 | `LEARN_RANGE_STATES_TRENDING_DOWN_THRESHOLD_MULT` |
| `states.thin.thresholdMult` | 1 to 4 | `LEARN_RANGE_STATES_THIN_THRESHOLD_MULT` |
| `states.volatile.thresholdMult` | 1 to 4 | `LEARN_RANGE_STATES_VOLATILE_THRESHOLD_MULT` |
| `states.calm.sizeMult` | 0 to 1 | `LEARN_RANGE_STATES_CALM_SIZE_MULT` |
| `states.trending_up.sizeMult` | 0 to 1 | `LEARN_RANGE_STATES_TRENDING_UP_SIZE_MULT` |
| `states.trending_down.sizeMult` | 0 to 1 | `LEARN_RANGE_STATES_TRENDING_DOWN_SIZE_MULT` |
| `states.thin.sizeMult` | 0 to 1 | `LEARN_RANGE_STATES_THIN_SIZE_MULT` |
| `states.volatile.sizeMult` | 0 to 1 | `LEARN_RANGE_STATES_VOLATILE_SIZE_MULT` |

> **Turning on auto mode needs the owner's go-ahead, like the first live send.** Before you set `LEARN_AUTO_ALLOWED=true`:
> - run in approval mode for several cycles;
> - read `GET /api/learning` and the versions it proposed, and check that each held up in its shadow trial;
> - confirm with the owner.

## Layout

```
agent.js, server.js        the agent and the API
learner.js                 the third process: the learning cycle loop (no keys)
src/config.js              environment → config, fail-closed
src/rpc, src/montra        Montra RPC client and contracts (from moontra)
src/send                   sender, scheduler, ledger steps, dry-run guard, send allowlist
src/market                 pool reads, price math, depth, swap ingest, metrics, anomalies
src/intel                  rules classifier, Claude's read, merge, budget
src/engine, src/risk       reference price, signal, proposal; the risk checks
src/exec                   paper fills, live swaps, portfolio and P&L
src/funding                creator-fee funding and the gas top-up
src/agent                  the tick, operator commands, recovery, the shadow trial
src/strategy               strategy parameters and ranges, and the versions
src/learn                  the learner: corpus, measuring, replay, search, Claude's research, the cycle
src/api                    Express app (createApp mounts the operator router through its `operator` option), public, learning and operator routes, SSE
scripts/check.js           read-only smoke test (npm run check)
docs/API.md                the frontend developer's reference
```
