# Deploying ELYMM to Ubuntu 24.04

API host: **https://api.inteliqmarkets.com**, serving the site at **https://inteliqmarkets.com**.

Three PM2 processes over one MongoDB (a hosted URI), all run from `/var/www/elymm`:

| Process | Port | Reachable from |
| --- | --- | --- |
| `elymm-api` (`server.js`) | 3200 | the internet, through nginx at the API host |
| `elymm-agent` (`agent.js`) | none | nothing: it only reads the chain and MongoDB |
| `elymm-learner` (`learner.js`, optional) | none | nothing |

**Everything below runs as root.** That means one account and one pm2 daemon. pm2 keeps a separate daemon for each user, and mixing accounts is what leaves `pm2 list` empty while the agent is actually running.
- If your provider logs you in as `ubuntu`, run `sudo -i` once and stay in that shell.
- The config files are written with `sudo tee`, which also works as root.

**This deployment trades on paper.**
- `LIVE_SWAPS_ALLOWED` and `LIVE_FUNDING_ALLOWED` stay `false`, and no wallet key goes on the server.
- Going live needs the owner's explicit go-ahead. It is not part of this guide; see "Paper and live" in `README.md`.

**Before you start:**
1. **DNS.** Point a DNS `A` record for `api.inteliqmarkets.com` at the server's public IP, and let it propagate (`dig +short api.inteliqmarkets.com`). Certbot cannot issue a certificate until it resolves.
2. **The code on GitHub.** The server clones the branch you deploy, so that branch must be pushed first.

## 1. Base prep

```bash
apt update && apt upgrade -y
apt install -y curl git ufw ca-certificates
timedatectl set-timezone UTC
```

If `/var/run/reboot-required` exists afterwards, `reboot` and log back in.

## 2. Firewall

Allow only SSH and web traffic.
- **Port 3200 stays closed.** The API listens on every interface, so the firewall is what keeps 3200 private. Only nginx reaches it.
- **Allow the ports by number,** not by the `'Nginx Full'` profile. That profile doesn't exist until nginx is installed in step 8. Here its rule would fail silently and leave ufw enabled with only SSH open. Certbot would then time out.

```bash
ufw allow OpenSSH
ufw allow 80/tcp
ufw allow 443/tcp
ufw enable
ufw status
```

On a cloud provider with its own firewall (DigitalOcean, AWS, Hetzner), open 80 and 443 there too. That firewall sits in front of ufw: it drops traffic before the server sees it, and every check on the box still looks fine.

## 3. Node.js 24 LTS + npm + PM2

`package.json` requires Node 22 or later, and the test suite runs on Node 24. Ubuntu's own repo ships an older Node, so install from NodeSource; npm comes with it.

```bash
curl -fsSL https://deb.nodesource.com/setup_24.x | bash -
apt install -y nodejs
npm install -g pm2
node -v && npm -v && pm2 -v
```

## 4. MongoDB: a hosted URI (Atlas), nothing to install

ELYMM uses no change streams and no transactions, so any `MONGODB_URI` works. In Atlas:

1. **Database Access:** create a user with read and write access.
2. **Network Access:** add the server's public IP only, never `0.0.0.0/0`. To get it, run `curl -4 -s ifconfig.me` on the server.
3. **Connect → Drivers:** copy the connection string. You will put it in `.env` in step 6:

   ```ini
   MONGODB_URI=mongodb+srv://USER:PASSWORD@CLUSTER.xxxxx.mongodb.net/?retryWrites=true&w=majority
   MONGODB_DB=elymm
   ```

   A password with special characters must be URL-encoded: `@` → `%40`, `:` → `%3A`, `/` → `%2F`, `#` → `%23`.

**A missing IP allowlist is the most common reason a fresh deployment seems to hang.** The driver waits out its server-selection timeout on every connect, and PM2 restarts the process into the same wait.

## 5. Clone into /var/www

```bash
mkdir -p /var/www
cd /var/www
git clone -b feat/stage-2 https://github.com/blockfile/EYLMM.git elymm
cd /var/www/elymm
npm ci --omit=dev
```

**Which branch:**
- **`feat/stage-2`** until it is merged; after that, `main` (`git checkout main`).
- **`feat/stage-3`** for paper bands. See the stage 3 note in step 6.
- **`feat/candle-strategy`** for the 1-minute candle strategy (`feat/stage-2` plus that strategy). See "Switching a running server to the candle strategy" below.

`--omit=dev` skips the test-only in-memory MongoDB, about a 100 MB download the server doesn't need.

Let the clone finish. If it is interrupted, there is no `package-lock.json` yet, and `npm ci` fails with `npm ci can only install with an existing package-lock.json`. That looks like a broken repo, but it isn't.

**If the repository is private,** clone it with a read-only deploy key:

```bash
ssh-keygen -t ed25519 -C "elymm-server" -f ~/.ssh/elymm_deploy -N ""
cat ~/.ssh/elymm_deploy.pub     # GitHub → the repo → Settings → Deploy keys → Add (leave write access off)

tee -a ~/.ssh/config > /dev/null <<'SSH'
Host github.com
  IdentityFile ~/.ssh/elymm_deploy
  IdentitiesOnly yes
SSH
chmod 600 ~/.ssh/config

cd /var/www
git clone -b feat/stage-2 git@github.com:blockfile/EYLMM.git elymm
```

## 6. Configure

```bash
cd /var/www/elymm
cp .env.example .env
nano .env
chmod 600 .env
```

Values for this deployment. Leave every other line at the default `.env.example` shows.

```ini
MONGODB_URI=                   # from step 4
MONGODB_DB=elymm

TOKEN=                         # the token's address on Elysium (its Montra launch)
MONTRA_RPC_URL=https://rpc.montramarkets.xyz
READ_RPC_URL=                  # optional: a provider's Elysium node for reads

ANTHROPIC_API_KEY=             # optional: blank reads the market by rules alone

PAPER_START_QUOTE=             # required: the paper portfolio's starting quote, in quote units
MIN_TRADE_QUOTE=               # required: the smallest trade, in quote units

LIVE_SWAPS_ALLOWED=false
LIVE_FUNDING_ALLOWED=false
FUNDING_MODE=off

PORT=3200
CORS_ORIGINS=https://inteliqmarkets.com,https://www.inteliqmarkets.com
OPERATOR_API_KEY=              # generated below
API_TRUST_PROXY=loopback       # nginx on this machine: rate limits see the real client address
```

Generate the operator key rather than inventing one. It must be at least 24 characters, or both the API and the agent refuse to start:

```bash
sed -i "s|^OPERATOR_API_KEY=.*|OPERATOR_API_KEY=$(openssl rand -hex 32)|" .env
```

**The operator key never goes into the frontend.**
- Anyone holding it can pause, resume or kill the agent and change its limits.
- Send operator commands from this server (step 11), or from a server-side function, never from a browser.

**A bad or missing required value stops the start,** with an error naming the variable. The error never prints a key.

**TLS verification is never turned off,** here or anywhere. If a request to an RPC fails with a certificate or connection error, fix the cause (DNS, a proxy, the clock) rather than disabling the check.

**Stage 3 (`feat/stage-3`, paper bands):** also set `BANDS_MAX_PCT=40` (the default).
- Keep `SLIPPAGE_BPS` at or below `BAND_GUARD_SPACINGS` × 100 (100 by default), or the agent refuses to start.
- After about 72 hours of band time, `npm run bands:check` audits the run.

### A small pool

On a pool that is small next to the capital, the trade the capital asks for (`MAX_TRADE_PCT`, 5% of it by default) moves the price past `THIN_IMPACT_BPS` and `MAX_IMPACT_BPS` (100 bps each by default). The rules then read the market `thin`, any trade would fail `price_impact`, and the agent never trades (README, "A small pool (depth sizing)"). Depth sizing caps each trade at what the pool takes at a target impact, 70 bps with the defaults. It only makes trades smaller: every risk limit stays as it is.

1. **Turn it on.** In `.env`:

   ```ini
   SIZE_TO_DEPTH=true
   DEPTH_TARGET_PCT=70            # % of the smaller of MAX_IMPACT_BPS and THIN_IMPACT_BPS (70 bps by default)
   ```

2. **Leave `MAX_TRADE_QUOTE` as it is.** It remains a fixed upper backstop: depth sizing only ever lowers the size under it, the smaller of the two applies, so it may stay set, and on real funds you should leave it set. On paper it can be blank.
3. **Set `MIN_TRADE_QUOTE` to the smallest trade worth making**, in quote units: one whose pool fee and gas the move it answers can pay for. It is also the smallest probe. When the pool takes less than that at the target impact, the agent waits (`pool_too_thin`) instead of trading dust. Once the probe is fitted, a small pool is no longer classed `thin` because of the agent's capital; it is `thin` only when even `MIN_TRADE_QUOTE` moves the price `THIN_IMPACT_BPS` or more. So `MIN_TRADE_QUOTE` is the setting that says "this pool is too small to trade in". All other limits (window move, volume share, net buy, trades per hour, loss limits) apply unchanged.
4. **Restart all three** (the API reads `SIZE_TO_DEPTH` from the same `.env` for `GET /api/status`):

   ```bash
   pm2 restart ecosystem.config.js --update-env
   ```

   The limits are copied from `.env` only on the agent's first start with a new database. If you blanked `MAX_TRADE_QUOTE` on paper and the database already stores a `maxTradeQuote` (`GET /api/limits`), clear the stored one too, after the restart (the key is exported as in step 11):

   ```bash
   curl -s -X PUT -H "x-api-key: $OPERATOR_API_KEY" -H "content-type: application/json" \
     -d '{"maxTradeQuote":null}' http://127.0.0.1:3200/api/operator/limits
   ```

5. **Watch it.** `GET /api/status` → `depthSizing` shows `on: true`, the target (`targetBps`), the probe's 1x amount (`probeQuote`) and the caps (`buyCapQuote`, `sellCapQuote`). The first probe after the restart is at the capital's amount, so for one probe interval (`DEPTH_EVERY_TICKS`, 6 ticks of about 5 s) the market can still read `thin`; then `probeQuote` comes down to about the caps. In `GET /api/decisions`, a wait `pool_too_thin` means the pool's cap for that side is under `MIN_TRADE_QUOTE` (even the minimum is too much for the pool), `no_depth` that there is no fresh probe or no target to size from, and `below_min_trade` that the capital or `MAX_TRADE_QUOTE` is what puts the trade under the minimum.

   Known limits: after a sudden large loss of liquidity the cap can be too high for 2 or 3 probes, during which `price_impact` refuses the proposals; one probe amount serves both sides, so a side the pool refuses holds the other side down; a pool that refuses even the minimum probe keeps the agent waiting until it stops refusing.

### The burn

`BURN_PCT` of the tokens of every filled trade goes to the token's `burn()` (README, "The burn"). It is off by default.

1. **Turn it on, on paper first.** In `.env`:

   ```ini
   BURN_PCT=1                     # % of the tokens of each filled trade: 0 to 5, in steps of 0.01
   LIVE_BURNS_ALLOWED=false       # true: live burns, while the agent trades live
   BURN_EVERY_SEC=60              # at most one live burn this often, in seconds (10 or more)
   ```

   Restart all three (`pm2 restart ecosystem.config.js --update-env`). On paper each burn comes off the paper row at its fill. `GET /api/burns` shows it:

   ```bash
   curl -s 'http://127.0.0.1:3200/api/burns?mode=paper'
   ```

2. **Trade from a wallet that is not the dev wallet.** The agent never burns from the token's `creator()`, the dev wallet that launched it, so it never trades from it either: with `BURN_PCT` above 0 and `LIVE_SWAPS_ALLOWED=true`, a start whose trading wallet is the `creator()` is refused (`ELYMM never trades from the dev wallet with BURN_PCT above 0`), and so is one while `creator()` cannot be read. Burns go from the trading wallet only; the fee wallet never burns.
3. **Go live** with `LIVE_BURNS_ALLOWED=true` and a restart. Live burns go only while the agent trades live (`POST /api/operator/live {"swaps": true}`), and the first one burns everything owed while they were off. Turn them on before live swaps: a backlog burned at once is a loss of its whole value on that day, and one worth `MAX_DAILY_LOSS_PCT` of the capital pauses trading until 00:00 UTC by itself. Each burn pays its own gas: keep the trading wallet's HYPE above `GAS_RESERVE_HYPE`, or the burns wait.
4. **Watch it.** `GET /api/burns?mode=live`: `outstanding` is what the next burn takes, and `waitingOn` names a burn that holds the next one back. The log says `burn #<id>: burned <amount> raw token (<tx hash>)` for each.
5. **A failed burn stops every later one until you review it.** `GET /api/burns` shows it `failed` with its `error`, `waitingOn` names it, and the log has an error. Look its `txHash` up on the explorer and read what the trading wallet really burned: its `Transfer` to the zero address, or nothing for a revert. Record that amount, in the token's smallest unit, and mark the burn reviewed. Here burn 7, which burned nothing:

   ```bash
   cd /var/www/elymm
   node -e 'require("dotenv").config();const{MongoClient}=require("mongodb");const[id,burned]=process.argv.slice(1);if(!/^\d+$/.test(burned))throw new Error("burnedRaw: a whole number of the smallest unit");const c=new MongoClient(process.env.MONGODB_URI);c.connect().then(()=>c.db(process.env.MONGODB_DB).collection("burns").updateOne({id:Number(id),mode:"live",status:"failed",reviewedAt:null},{$set:{burnedRaw:burned,reviewedAt:new Date()}})).then((r)=>{console.log(r.modifiedCount===1?"reviewed":"no unreviewed failed burn with that id");return c.close()})' 7 0
   ```

   This sets the burn's `burnedRaw` and `reviewedAt`; its `status` stays `failed`, as it was judged. The next tick books what it burned on the live P&L, and the next burn takes what is still owed. A burn `refused` or `dropped` burned nothing and needs no review.
6. **Change the trading wallet only with nothing owed.** The owed is the wallet's whose trades owe it: a start with another trading wallet than the last one (or with none) is refused while `GET /api/burns?mode=live` shows more owed than burned (a burn on its way counts as not burned yet), and, with `BURN_PCT` above 0, while a live trade is still to be booked (a live swap a crash left with no trade counts too, though the burns do not show it yet). The log names both wallets. Start with the old wallet live (`LIVE_SWAPS_ALLOWED=true`, `LIVE_BURNS_ALLOWED=true`, the swaps switch on, no pause or kill: on paper nothing is burned) until nothing is owed, then switch; or, if the old wallet cannot burn, start the new one on a new `MONGODB_DB`. Going back to paper by taking the trading key away (`LIVE_SWAPS_ALLOWED=false` with live funding off) is such a change: first let the owed burn, or turn only the runtime swaps switch off (`POST /api/operator/live {"swaps": false}`) and keep the key.

### Check before starting

The first command is read-only:
- it checks that both RPCs answer Elysium's chain id;
- it resolves the pool and reads it;
- it quotes a buy and a sell, and reads the claimable fees;
- it never signs anything.

It doesn't touch the database, so the second command tests Atlas on its own.

```bash
cd /var/www/elymm
npm run check
node -e "require('dotenv').config();const{MongoClient}=require('mongodb');new MongoClient(process.env.MONGODB_URI).connect().then(c=>c.db(process.env.MONGODB_DB).command({ping:1}).then(()=>{console.log('Atlas OK');return c.close()})).catch(e=>{console.error('Atlas FAILED:',e.message);process.exit(1)})"
```

## 7. PM2: one command for all three

The repo ships `ecosystem.config.js`.
- The agent gets 200 s to finish a tick and give its lock back; the learner gets 300 s to finish its step.
- Restarts are spaced 10 s apart.
- To leave out the optional learner: run `pm2 delete elymm-learner && pm2 save` after starting.

```bash
cd /var/www/elymm
pm2 start ecosystem.config.js
pm2 save
pm2 status
```

Run these two **once**, then never again:

```bash
pm2 startup systemd         # prints ONE line: run it, then `pm2 save`
pm2 install pm2-logrotate   # keeps the logs from filling the disk
```

Check that everything is up. Use `--nostream`, or the logs command tails forever. The API connects to MongoDB before it listens, so wait for the port:

```bash
pm2 logs --nostream --lines 30
until curl -sf http://127.0.0.1:3200/api/health >/dev/null; do sleep 1; done
curl -s http://127.0.0.1:3200/api/health
```

`agentAlive: true` means the agent has ticked within the last 30 seconds. Right after a start it can take a moment.

## 8. nginx

```bash
apt install -y nginx
```

This site proxies port 3200 only. The live event stream (`/api/stream`) gets its own block with buffering off, or events would arrive in bursts.

```bash
sudo tee /etc/nginx/sites-available/api.inteliqmarkets.com > /dev/null <<'NGINX'
server {
    listen 80;
    listen [::]:80;
    server_name api.inteliqmarkets.com;

    access_log /var/log/nginx/elymm.access.log;
    error_log  /var/log/nginx/elymm.error.log;

    client_max_body_size 1m;

    location / {
        proxy_pass http://127.0.0.1:3200;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_read_timeout 30s;
    }

    # Server-sent events: no buffering, and long reads (the API sends a keep-alive line).
    location = /api/stream {
        proxy_pass http://127.0.0.1:3200;
        proxy_http_version 1.1;
        proxy_set_header Host              $host;
        proxy_set_header X-Real-IP         $remote_addr;
        proxy_set_header X-Forwarded-For   $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Connection        '';
        proxy_buffering off;
        proxy_cache off;
        proxy_read_timeout 1h;
    }
}
NGINX

ln -s /etc/nginx/sites-available/api.inteliqmarkets.com /etc/nginx/sites-enabled/
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx
curl http://api.inteliqmarkets.com/api/health
```

`X-Forwarded-For` and `API_TRUST_PROXY=loopback` work as a pair. Each client gets its own rate limit and stream cap, instead of every client sharing nginx's.

## 9. Certbot / HTTPS

The site is HTTPS, so the API must be too: a browser on an HTTPS page refuses to fetch an `http://` API, because that is mixed content.

```bash
snap install core && snap refresh core
snap install --classic certbot
ln -sf /snap/bin/certbot /usr/bin/certbot

certbot --nginx -d api.inteliqmarkets.com --redirect \
  -m you@example.com --agree-tos --no-eff-email

certbot renew --dry-run
systemctl list-timers | grep certbot
```

## 10. Verify

```bash
curl https://api.inteliqmarkets.com/api/health
curl https://api.inteliqmarkets.com/api/status
curl https://api.inteliqmarkets.com/api/market

# CORS: must echo the site's origin back
curl -s -H "Origin: https://inteliqmarkets.com" -D- -o /dev/null \
  https://api.inteliqmarkets.com/api/status | grep -i access-control-allow-origin

# The event stream: events keep arriving (Ctrl+C to stop)
curl -N https://api.inteliqmarkets.com/api/stream

# Port 3200 must NOT be reachable from outside
curl -m 5 http://api.inteliqmarkets.com:3200/api/health   # must fail or time out
```

**What to expect:**
- `/api/market` answers `503 no_data` until the agent writes its first snapshot.
- For about 3 minutes after each start, the market state reads `unknown` and nothing trades. That is deliberate: the agent waits for enough price history before it trusts a calm reading.
- Every API path starts with `/api/`. The frontend's base URL is `https://api.inteliqmarkets.com`.

## 11. Operator commands (from the server only)

```bash
cd /var/www/elymm
export OPERATOR_API_KEY=$(grep -E '^OPERATOR_API_KEY=' .env | cut -d= -f2-)

# Pause: no new trades, funding cycles or gas top-ups until a resume
curl -s -X POST -H "x-api-key: $OPERATOR_API_KEY" -H "content-type: application/json" \
  -d '{"reason":"maintenance"}' http://127.0.0.1:3200/api/operator/pause

curl -s -X POST -H "x-api-key: $OPERATOR_API_KEY" -H "content-type: application/json" \
  -d '{}' http://127.0.0.1:3200/api/operator/resume
```

A command is stored, and the agent applies it on its next tick. Every operator route, with its body and answers, is in `docs/API.md`.

### Support mode

Support mode is an opt-in overlay on the strategy (README, "Support mode"). While it is on, the agent:
- trades on smaller moves;
- leans towards buying dips;
- refuses trades whose price move a front-runner could profit from;
- spends a budget plus the creator fees it claims, then switches itself off.

It changes none of the integrity limits or the loss limits, and it makes no scheduled, patterned or self-matching trades. The deployment key defaults to off, and nothing changes without it. Try it on paper first.

1. **The deployment key.** In `.env`, set `SUPPORT_MODE_ALLOWED=true`. The other `SUPPORT_*` settings keep their defaults unless you change them (see `.env.example`). Then restart:

   ```bash
   pm2 restart ecosystem.config.js --update-env
   ```

2. **Fund it with the claimed creator fees** (optional). Automatic funding must already run: `FUNDING_MODE`, `LIVE_FUNDING_ALLOWED=true` and the runtime `funding` switch. Then set `FUNDING_AI_PCT=100` (it is the default, so this only matters if you changed it), and an `AI_MAX_CAPITAL_QUOTE` high enough to hold the fees, so they stay in the trading wallet for support mode to spend. Restart as above.
3. **Turn it on, on paper.** Leave the runtime `swaps` switch off, so the agent trades on paper, and send:

   ```bash
   curl -s -X POST -H "x-api-key: $OPERATOR_API_KEY" -H "content-type: application/json" \
     -d '{"on":true}' http://127.0.0.1:3200/api/operator/support
   ```

   The budget (`SUPPORT_BUDGET_PCT`, 10% by default) counts from the paper capital at the agent's first settled valuation after that, within a few ticks (about 5 s each). Until then `since` is `null`. Fee claims are booked on the live row only: on paper they show in `feesInQuote`, but the paper capital and the budget do not grow with them.

   Three things to know before you turn it on:
   - **The floor is a fixed amount**, set at the start (`start × (1 − budget %)`, lowered only by sweeps beyond the fees). Money you deposit while support mode is on, and unrealized gains (a token rally), sit above the floor, so support mode can spend and lose them before it turns off. Turn support mode off before a manual deposit, then on again (a new start, a fresh budget).
   - **Fees kept lower the drawdown kill's basis.** The peak follows the capital less the fees kept in the session, so support mode can spend the kept fees without the drawdown kill firing. The daily loss pause still applies.
   - **The public status shows the budget left** (`budgetLeftQuote`), so anyone can see how close support mode is to turning off.
4. **Watch it.** Check these:
   - `GET /api/status` → `support` shows `since`, `startQuote`, `floorQuote`, `budgetLeftQuote` and `feesInQuote`:

     ```bash
     curl -s http://127.0.0.1:3200/api/status
     ```

   - `GET /api/decisions`: a decision made in support mode has a reason ending in `support mode`, and `frontrun_guard` among its checks;
   - the event stream sends a `support` event when support mode starts or stops.
5. **Turn it off** at any time:

   ```bash
   curl -s -X POST -H "x-api-key: $OPERATOR_API_KEY" -H "content-type: application/json" \
     -d '{"on":false}' http://127.0.0.1:3200/api/operator/support
   ```

   It also turns itself off:
   - when its budget is spent (`offReason` `budget_spent`);
   - on a kill (`kill`);
   - when the agent switches between paper and live (`mode_changed`);
   - when `SUPPORT_MODE_ALLOWED` is no longer true (`not_allowed`).

   Turning it on while it is on changes nothing, and does not refresh the budget. Turn it off and on again for a fresh budget from the capital at that moment. While the agent is killed, turning it on is rejected.

Going live is the existing switch, `POST /api/operator/live {"swaps": true}`. Support mode turns off when the agent switches from paper to live (`mode_changed`). Turn it on again once the agent trades live, so that its budget counts from the live capital.

## Redeploying

```bash
cd /var/www/elymm
git pull
npm ci --omit=dev
pm2 restart ecosystem.config.js --update-env

# WAIT before checking anything. `pm2 restart` returns as soon as it signals the processes, and the
# API connects to MongoDB before it listens: a curl on the next line can get a 502 from nginx.
until curl -sf https://api.inteliqmarkets.com/api/health >/dev/null; do sleep 1; done
curl -s https://api.inteliqmarkets.com/api/status | head -c 300
```

The agent may take a while to stop, because it finishes its tick first. After a hard crash, it also waits for its old lease to expire before it takes the lock again (see Troubleshooting).

## Switching a running server to the candle strategy

`feat/candle-strategy` is `feat/stage-2` plus the candle strategy (README, "The candle strategy"). It still trades on paper; nothing here touches the live switches.

1. **Check which branch the server runs.** A server on `feat/stage-3` loses its paper bands on this branch.

   ```bash
   cd /var/www/elymm
   git branch --show-current
   ```

2. **Switch the code.** `.env` is not in git, so it stays as it is.

   ```bash
   git fetch origin
   git checkout feat/candle-strategy
   npm ci --omit=dev
   ```

3. **Set the strategy in `.env`.** Blank or missing, `STRATEGY_MODE` is `candle`. `OPPOSITE_SIDE_GAP_SEC` may now be as low as 180; an `.env` copied from an older `.env.example` still says 600, which is allowed but keeps 10 minutes between a buy and a sell. Every `CANDLE_*` setting has a default (see `.env.example`).

   ```ini
   STRATEGY_MODE=candle
   OPPOSITE_SIDE_GAP_SEC=300
   ```

4. **Restart all three, and wait for the API.**

   ```bash
   pm2 restart ecosystem.config.js --update-env
   until curl -sf http://127.0.0.1:3200/api/health >/dev/null; do sleep 1; done
   ```

5. **Lower the stored gap.** The limits are copied from `.env` only on the agent's first start, so a running database keeps its 600 until you set it:

   ```bash
   export OPERATOR_API_KEY=$(grep -E '^OPERATOR_API_KEY=' .env | cut -d= -f2-)
   curl -s -X PUT -H "x-api-key: $OPERATOR_API_KEY" -H "content-type: application/json"      -d '{"oppositeSideGapSec":300}' http://127.0.0.1:3200/api/operator/limits
   ```

6. **Watch it.**
   - `curl -s 'http://127.0.0.1:3200/api/decisions?limit=5'`: the waits now read `no_move`, `no_outside_selling`, `own_move`, `above_last_sell` and the like (README, "The candle strategy"); a trade's reason starts with `… red candle(s) fell` or `… green candles rose`.
   - `pm2 logs elymm-learner --nostream --lines 5`: the learner says it is idle. It tunes the band strategy only; `pm2 stop elymm-learner` if you prefer it off.
   - For about 3 minutes after the restart the market reads `unknown` and nothing trades, as after any start.

**Going back:** set `STRATEGY_MODE=band` and restart (the agent raises the stored gap back to 600 on its own), or `git checkout feat/stage-2` and restart.

## Troubleshooting

**Everything hangs, or PM2 keeps restarting.**
- **The cause:** almost always the database. The driver waits out its server-selection timeout, the process exits, PM2 restarts it, and it waits again.
- **Check:** run `pm2 logs --nostream --lines 40` and `pm2 status`. A climbing restart count is the tell.
- **Fix:** on Atlas, the usual cause is that the server's IP isn't on the access list (step 4).

**The agent logs `waiting for the agent lock (…)`.** It found a lease it doesn't hold, usually left by an agent that crashed or was killed.
- It takes the lock once that lease has been over for 5 s.
- If another agent keeps renewing it for about 120 s, it exits with `another ELYMM agent holds the lock (…) and kept it for 2 leases: stop it first`.
- That means a second agent really is running against this database: a second pm2 daemon, or a laptop pointed at the same Atlas URI. Only one may run, so stop the other one.

**`pm2 list` is empty, but the agent is running.** There are two pm2 daemons, because something was started under another account. Everything here runs as root: check with `whoami` before any pm2 command.

**The site shows placeholder data, but the API works.** Almost always CORS. `CORS_ORIGINS` must contain the exact origin, including `https://`, and `www.` if the site is served there. Confirm with the `Origin:` curl in step 10.

**Operator routes answer `503 operator_disabled`.** `OPERATOR_API_KEY` is blank. Set it (step 6), then run `pm2 restart elymm-api elymm-agent --update-env`.

**`pm2 logs` never returns.** That is not a hang; it tails. Press Ctrl+C, and use `pm2 logs --nostream --lines 50` for a one-shot read.

**`npm ci` says it needs an existing package-lock.json.** The clone didn't finish. Run it again and let it complete.

**Certbot: `Timeout during connect (likely firewall problem)`.** Port 80 can't be reached from the internet. The domain resolving rules out DNS. Check in this order:

```bash
ufw status verbose                    # 80/tcp and 443/tcp must be ALLOW
ss -tlnp | grep -E ':80|:443'         # nginx must be listening
systemctl status nginx --no-pager
```

If ufw and nginx both look right, the block is the cloud provider's own firewall, which sits in front of ufw. Open 80 and 443 in its panel.
