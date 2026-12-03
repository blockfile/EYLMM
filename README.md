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

This is stages 1 and 2 of the design in `docs/superpowers/specs/2026-12-01-elymm-design.md` (the trading agent) and `docs/superpowers/specs/2026-12-01-elymm-stage-2-learning-design.md` (learning), and stage 3's paper bands (`docs/superpowers/specs/2026-12-02-elymm-stage-3-bands-design.md`): nothing is ever sent for a band.

## How it works

There are three processes, sharing one MongoDB.

| Process | Command | Does | Holds keys |
| --- | --- | --- | --- |
| `agent.js` | `npm run agent` | The 5-second tick: read the pool, ingest swaps, compute metrics and anomaly flags, classify the market, value the row and its paper band book, place, re-centre or remove paper bands, decide, check the risk limits, fill on paper or live. It also funds itself and applies operator commands. | yes |
| `server.js` | `npm start` | The public and operator API, and the SSE stream (`docs/API.md`) | no |
| `learner.js` | `npm run learner` | The learning cycle: collect history, measure results, search, ask Claude, replay, gate, propose. Optional. | no |

**The band step comes before the swap.** After funding, each tick runs the band step (step 12a), then the swap (12b):
- **12a** removes bands when a removal is due, even with no market read, and otherwise places or re-centres the ladder, with at most one post in flight. No band is placed while a live trade is pending or a send is unsettled. A tick whose band step moved capital into or out of the book makes no swap.
- **12b** sizes the swap on the trading part (the capital outside the band book). The swap is fitted to the room the bands leave, or waits `band_room`. The guard is read after 12a, so it counts every band decided that tick, pending or live, and `band_in_range` checks the fitted swap again. A paper fill stores its price path and is checked against the bands live at its time: a self-cross removes every band and holds placement.
- **The shadow** is fitted and checked against the same bands.

Four rules hold throughout:
- **Claude is advisory.** The rules classify the market on every tick, and read thin or missing history as `unknown`, which never trades: a fresh start waits for 3 prices and for its 15-minute volatility to be measurable (2 one-minute returns: about 3 minutes in a row with a price), a restart after a gap waits until the gap is under half of the 15-minute and 1-hour windows (7.5 and 30 minutes), and a 1× depth probe missing or older than three probe intervals (at least 5 minutes) is not read as calm. Claude's read can only make the agent more careful, and any failure falls back to the rules. Its input holds no address (a trader is a short hash, even as a key or a padded topic, and a hex run longer than a 64-hex word, such as calldata, is cut whole), its `reasons` and `risk_flags` are cut to 5 and 10 entries of at most 300 characters, and a refusal's category is stored.
- **Risk checks are code.** Every proposed trade runs all 16 checks, and any one can block it. The checks cover:
  - never trading both sides within 10 minutes;
  - never buying in an anti-snipe window;
  - capping our share of the pool's volume, our price impact and our net buying;
  - the daily-loss and drawdown limits;
  - keeping each swap short of the agent's own bands.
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

Montra's site already gives wallets Elysium's own RPC, and is ready to tell them that Montra's RPC no longer sends transactions, so be ready to change `MONTRA_RPC_URL`. If the send RPC stops sending, every send is refused as "nothing was sent", with a message naming `MONTRA_RPC_URL`: point it at another Elysium RPC and restart the agent. On a network whose DNS filter sinkholes `rpc.elysium.kinetiq.xyz`, a TLS or connection error there is local, not the endpoint: resolve the name over DNS-over-HTTPS, and never turn TLS verification off.

`.env.example` lists every other variable with its default and a note. The learning settings are in [Learning](#learning). The ones that bound what the agent may spend:

| Variable | What | Default |
| --- | --- | --- |
| `MAX_TRADE_PCT`, `MAX_TRADE_QUOTE` | The largest trade, as a share of the trading part's capital (capital outside the band book) and in quote units | 5%, no cap |
| `HARD_MAX_*` | Ceilings the operator's runtime limits can never pass | see `.env.example` |
| `AI_MAX_CAPITAL_QUOTE` | The most the trading wallet may hold; the rest of any funding goes to `OWNER_ADDRESS` | required for live funding |
| `GAS_RESERVE_HYPE`, `GAS_TOPUP_HYPE` | The HYPE the trading wallet keeps for gas, and how much one top-up buys | 0.05, 0.2 |
| `GAS_TOPUP_MAX_QUOTE` | The most one gas top-up may spend, in quote units | required for live swaps when the quote is not HYPE; blank: 1% of the trading wallet's quote balance |

**Bands (stage 3 Part A: paper only, nothing is ever sent).** The ladder of range bands is simulated against the real pool. Spacings are 200-tick spacings.

| Variable | What | Default and bounds |
| --- | --- | --- |
| `BANDS_MAX_PCT` | The band book's share of capital; a runtime limit (0 removes every band) | 40, 0 to 100, at most its ceiling |
| `BANDS_MAX_PCT_CEILING` | The most the operator may raise `BANDS_MAX_PCT` to | 60, 0 to 100 |
| `BAND_COUNT` | Bands a side | 3, 1 to 3 |
| `BAND_SIDES` | Which sides carry bands: `both`, `asks` or `bids` | both |
| `BAND_WIDTH_SPACINGS` | Each band's width | 1, 1 to 10 |
| `BAND_GAP_SPACINGS` | The gap before the first band | 2, 2 to 10 |
| `BAND_GUARD_SPACINGS` | The guard ahead of a swap | 1, 1 to `BAND_GAP_SPACINGS` - 1 |
| `BAND_BEHIND_GUARD_SPACINGS` | The guard behind a swap | 1, 1 to `BAND_GAP_SPACINGS` |
| `BAND_RECENTER_SPACINGS` | Re-centre when the price has moved this far | 2, 1 to `BAND_GAP_SPACINGS` + 1 |
| `BAND_MIN_RECENTER_SEC` | The least time between re-centres | 300, 60 to 86400 |
| `BAND_MIN_QUOTE` | The smallest band, in quote units | `MIN_TRADE_QUOTE`, above 0 |
| `BAND_PAPER_LATENCY_SEC` | Seconds from a paper post's decision to its landing | 3, 0 to 300 |
| `OURS_ADDRESS` | For a key-less paper instance beside a live one: the live trading wallet, so its swaps are marked ours | blank |

`SLIPPAGE_BPS` may not exceed `BAND_GUARD_SPACINGS` x 100, or the agent refuses to start.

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
- **Recovery runs first.** On start, it settles any send left unsettled before it does anything else.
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

## Paper bands and `npm run bands:check`

**Paper bands are resting liquidity, simulated.** The agent keeps a ladder of range bands near the price, booked against the real pool as if they were in it. Nothing is sent for them in this build: there is no band wallet, no band key and no band transaction.
- **The ladder.** Up to 3 bands a side (`BAND_COUNT`), each one spacing wide (`BAND_WIDTH_SPACINGS`; a spacing is 200 ticks), the first a gap of 2 spacings from the price (`BAND_GAP_SPACINGS`). Asks hold the token above the price, bids hold the quote below it. No bid goes past the opening price.
- **The budget.** The book holds at most `bandsMaxPct` of capital (`BANDS_MAX_PCT`, 40%). Capital moves in from the trading part only as far as the bands placed need it, and after a re-centre whatever the book holds above 1.1 times its target goes back. Moves make no profit or loss. The swap engine sizes its swaps on the trading part alone.
- **Fills and fees.** A swap that moves the price through a band converts it, as the pool would. Each tick books every band's holdings at the pool's price, and its share of the LP fees of the pool's recorded swaps: fees are booked only while the pool is `LpActive` (LP stage 4), and never from the agent's own swaps.
- **Re-centring.** When the price has moved 2 spacings from the ladder's centre (`BAND_RECENTER_SPACINGS`), a band holds only the other currency, or the book is above 1.1 times its cap, the ladder is burned and placed again around the price, at most once every 300 seconds (`BAND_MIN_RECENTER_SEC`). A paper post lands 3 seconds after it is decided (`BAND_PAPER_LATENCY_SEC`) and pays paper gas, from the trading quote when HYPE is the quote.
- **Removal.** Every band is removed when the market reads `manipulated` or `unknown` (a cold start reads `unknown` for about 3 minutes, so expect a removal and a fresh placement after each restart), on a kill or a loss-limit pause, when the book cannot be valued for 600 seconds (its records unreadable, a band unknown, or the row's tokens without a liquidation quote), and when one of the agent's own swaps crosses a band (a self-cross, which also holds placement until bands are switched on again).

**Swaps are fitted to the bands.** A swap must never trade through the agent's own liquidity. Before the checks, a swap whose price would reach a band's guard (`BAND_GUARD_SPACINGS`) is shrunk to the room left, or waits `band_room` when there is no room worth `MIN_TRADE_QUOTE`. The `band_in_range` check then refuses any swap still inside a band, too close behind one, or reaching one. Every paper fill stores its price path (from the pool read at its block, moved through the seed's liquidity, which overstates the move) and is checked against the bands live at its time.

**Switching them.** `POST /api/operator/bands` with `{"on": false, "reason": "..."}` removes every band and, unless the agent is killed, returns the book's capital; `{"on": true}` switches them back on. `POST /api/operator/bands/remove-all` removes every band but keeps the capital in the book, and holds placement. `PUT /api/operator/limits` with `{"bandsMaxPct": 20}` sets the book's share; `{"bandsMaxPct": 0}` removes every band and returns the capital. `GET /api/bands` shows the book (see [Operating](#operating)).

**The paper acceptance check.** After a paper run, check it:

```bash
npm run bands:check   # read-only over MongoDB; exits 1 when a criterion fails
```

It reads only `MONGODB_URI`, `MONGODB_DB`, `BAND_MIN_RECENTER_SEC`, `BAND_PAPER_LATENCY_SEC` and `TICK_MS` from the environment: no key and no RPC, and it never writes or sends anything. It prints its report, then each failure with what failed. The run is the time from the first landed band post to the last paper trade. It checks:
- **Executed paths.** Every paper fill from the first moment a paper band could be crossed (stage 1 and 2 fills before it are left out) is checked by its stored path, against each paper band's live interval as it finally stood.
  - A cross is handled only when the agent marked the trade a self-cross and every band it crossed was removed. Any other cross fails (`unhandled_cross`), and so does a swap of the trading key through a live band (there are none in this build).
  - A handled cross whose bands were removed more than 300 seconds plus `BAND_PAPER_LATENCY_SEC` after the self-cross was raised fails (`removal_late`). The removal posts on the next tick, and a slower one has waited past its first repeat alert.
  - A fill with no stored path cannot be checked. The count and the reasons are always printed, and more than 3 such fills, or 1% of the paper fills checked if that is more, fail (`unchecked_fills`).
  - The shadow's fills, and swaps marked ours through `OURS_ADDRESS`, are checked the same way and reported apart, never failing.
- **The cap.** Every placement and re-centre placed at most `bandsMaxPct` of capital (`over_cap_placed`). The book never stayed above 1.1 times its cap for longer than an over-cap re-centre takes: `BAND_MIN_RECENTER_SEC` plus `BAND_PAPER_LATENCY_SEC` plus a tick's slack, the larger of 60 seconds and two ticks (`TICK_MS`) (`over_cap_held`). This is read from the valued snapshots, which are kept 7 days, so the report says which part of the run it covers. Only the time between two of them at most 10 minutes (or two ticks) apart counts: a stopped agent checks nothing. Snapshots that cover less than 72 hours of the run fail (`cap_unchecked`), so run the check within 4 days of the run's end.
- **The book.** On the paper row, per currency, moved in − moved out + the fills' net + collected fees = idle + the bands' holdings, within 2 raw units per landed mint. Landed posts with no paper row fail too (`reconcile`). The `band_moves` rows, per currency and direction, never add up to more than the row booked (`moves_ledger`). The row is the ledger of record: a crash can leave a booked move without its `band_moves` row, or a fill without its `band_fills` document, and the report shows such a gap without failing.
- **Removals.** No removal post landed, or is still pending, more than a tick's slack (the larger of 60 seconds and two ticks) past its landing time (`removal_stuck`), and a removal due for 5 minutes has had its alert (`removal_unalerted`).
- **The run.** At least 72 hours with a paper band live and the agent running within the run (`too_short`). The agent counts as running between two heartbeats, valued snapshots or paper decisions (which have no TTL), at most 10 minutes (or two ticks) apart; the time it was stopped counts for nothing. The report prints these hours beside the time elapsed. The run also needs at least one placement, one re-centre, one full conversion and one removal landed (`no_place`, `no_recentre`, `no_conversion`, `no_removal`).

Its report lists the posts by outcome and the mint revert share, the fills by LP stage and the fees, the re-centres an hour, the swaps shrunk, skipped and blocked by `band_in_range`, and the fills booked while one of the agent's own swaps moved the price. **No band goes live until `bands:check` passes over such a run** (spec §B11.2).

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
  - **Each cycle.** ELYMM reads the trading wallet's room under the cap, claims, then splits the claimed amount, read from the claim's own event: `FUNDING_AI_PCT` to the trading wallet and the rest to `OWNER_ADDRESS`. The room is read first, so a read that fails there claims nothing.
  - **Risk.** The fee wallet's key on the server could redirect the fee stream. ELYMM never sends such a call, but a stolen key is not bound by that. The agent logs this risk at start.
  - **The fee wallet needs its own HYPE.** It pays the gas of each claim and of the two transfers after it. ELYMM forwards the whole claimed amount and never tops the fee wallet up, so keep some HYPE in it.
  - **Funds can be stranded in the fee wallet.** If a cycle stops after its claim lands but before both transfers do (a crash, a refusal, a transfer dropped or reverted), whatever was claimed and not forwarded stays in the fee wallet. Later cycles split only what they claim themselves, so move it by hand. `GET /api/funding` shows such a cycle as `failed` with `claimed` set: read its `steps`. A `to-trading` or `to-owner` step that is not `mined` (`failed`, `reverted` or `dropped`), or absent, moved nothing. Once the cycle has stopped, its `toTrading` and `toOwner` say what each transfer really moved (`0` for one that did not land), so `claimed − toTrading − toOwner` is what stayed in the fee wallet. A step held when the cycle stopped is written as it settled once recovery abandons the cycle. One case leaves `claimed` blank: a recipient-mode claim held when the cycle stopped and mined later. Its `claim` step reads `mined`, and the whole claim stayed in the fee wallet, but the amount is only in that transaction's `CreatorFeesClaimed` event: read it on the explorer from the step's `hash`.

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
- **Paper bands.** They are on by default, at `BANDS_MAX_PCT` (40%) of capital, and nothing is ever sent for a band in this build. The `bandsMaxPct` runtime limit sets that share. At 0, every band is removed, and unless the agent is killed, the book's capital goes back to the trading part. `POST /api/operator/bands` with `{"on": false, "reason": "..."}` switches them off: every band is removed and, unless the agent is killed, the book's capital goes back too. `{"on": true}` switches them back on and lifts a hold. `POST /api/operator/bands/remove-all` with a `reason` removes every band but keeps the capital in the book, and holds placement until bands are switched on again. A `pause` with `"removeBands": true` removes them as well. These commands apply under a kill too. `GET /api/bands` shows the band book (the bands, what they hold, the book against its cap, what is pending, due or held) and `GET /api/bands/posts` the band posts, newest first; `GET /api/status`, `/api/pnl`, `/api/performance` and `/api/limits` carry the band figures.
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
- **The agent rolls back by itself** when the daily-loss pause or the drawdown kill trips during probation. On a row that has had a band book (one now, or one closed before or during the probation), the trip that counts is a new trip of the trading part's own measure (its quote and its tokens' own sale, against its own day start and peak, both set to that measure when the probation starts). So neither the bands' P&L nor a loss from before the probation rolls a version back: such a loss pauses or kills on the total, without a rollback. It records the due rollback in its state, so a crash before it is applied does not lose it, and goes back to the previous version, marking the new one `rolled_back`. Until it is applied, nothing trades (not even once the daily-loss pause ends at 00:00 UTC), the shadow does not decide, and a probation pass or an approval is refused (`rollback_due`).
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
src/bands                  paper bands: the ladder, the budget, the self-cross guard and fit, the book, paper posts, the band step
src/funding                creator-fee funding and the gas top-up
src/agent                  the tick, operator commands, recovery, the shadow trial
src/strategy               strategy parameters and ranges, and the versions
src/learn                  the learner: corpus, measuring, replay, search, Claude's research, the cycle
src/api                    Express app (createApp mounts the operator router through its `operator` option), public, learning and operator routes, SSE
scripts/check.js           read-only smoke test (npm run check)
scripts/bandsCheck.js      the paper acceptance check, read-only over MongoDB (npm run bands:check)
docs/API.md                the frontend developer's reference
```
