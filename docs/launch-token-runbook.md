# Launch day: the owner's new token

**Nothing in this runbook is run without the owner's OK.** Every step that touches the server, the chain or money waits for his yes. Live swaps and live fee claims each need their own yes, given at that step.

- **Owner:** launches the token from the owner wallet, sends the bot its HYPE, and gives every OK.
- **Developer:** runs the server steps as root on the server, 165.22.48.40 (DEPLOY.md: one account, one pm2 daemon).

## The setup

The owner decided this on 2026-12-08.

- **The fee route.** Montra's 3% fee tier with one fee recipient, not a splitter. With one recipient, the owner can later lower the fee to the tier's floor (1.3%) and lock it. A split route is fixed at launch. ELYMM runs `FUNDING_MODE=recipient`, and there is no splitter.
- **One owner wallet, `0x6Ec15Ee6395c9D072c95BC60e3BfD3b31b463fB0`, does three jobs:**
  - it launches the token: it is the token's `creator()`;
  - it is the pool's one fee recipient. ELYMM claims the fees with its key, `FEE_PRIVATE_KEY`. 80% of each claim goes to the bot wallet (`FUNDING_AI_PCT=80`), never past `AI_MAX_CAPITAL_QUOTE`. The rest stays in the owner wallet;
  - it is `OWNER_ADDRESS`. It is listed in `EXCLUDED_WALLETS` too, so its swaps never count as outside trading.
- **The bot wallet already exists: `0x150E78bD91440eB9bdb72361A9ac08148Ac71761`.** Its key was made on this server. It sits in `/root/elymm-launch-secrets/trading.env` as `TRADING_PRIVATE_KEY`, with `OPERATOR_API_KEY`. No new wallet is made.
- **The budget.** The owner sends the bot wallet 10 to 20 HYPE. Paper starts with 20 (`PAPER_START_QUOTE`). `AI_MAX_CAPITAL_QUOTE=21`: raise it to let more of the fees reach the bot.
- **The burn.** 1% of the tokens of every filled bot trade goes to the token's `burn()` (`BURN_PCT=1`). At most one live burn goes each minute (`BURN_EVERY_SEC=60`).
- **Every live switch starts off.** `LIVE_SWAPS_ALLOWED`, `LIVE_BURNS_ALLOWED` and `LIVE_FUNDING_ALLOWED` stay `false` until the owner's OK.

**The risk.** The owner wallet's key is on this server. With it, the fee stream can be redirected, and the fee lowered and locked. ELYMM never sends those calls (its send allowlist refuses them), but a stolen key is not bound by that allowlist. A stolen key can also move everything the owner wallet holds.

**Names.**
- **This instance:**
  - the folder `/var/www/elymm-launch`, cloned from the GitHub branch `feat/launch-day`;
  - `PORT=3201`;
  - the database `elymm_launch`;
  - the pm2 processes `elymm-launch-api` and `elymm-launch-agent`. There is no learner: it tunes the band strategy only.
- **The other instance:** `/var/www/elymm`, on port 3200, with the pm2 processes `elymm-api`, `elymm-agent` and `elymm-learner`. It trades a different token. Leave it alone. This runbook does only three things to it: it reads its `.env` (step 2), stops its processes at the launch, and points the website away from it (step 8).

**Never do these for this instance:**
- Run `pm2 start ecosystem.config.js` or `pm2 restart ecosystem.config.js`. That file names the other instance's processes. Use the names above.
- Export an ELYMM setting in the shell that runs pm2. DEPLOY.md step 11 exports `OPERATOR_API_KEY`, for example. pm2 hands the shell's variables to the processes, and a variable already set wins over `.env`.

The other instance already runs on this server, so Node, pm2, nginx, the firewall and the certificate are in place (DEPLOY.md).

## Before launch

1. **The code (developer).** The server clones `feat/launch-day` from GitHub. The reviewed launch-day work must be committed and pushed first, with the owner's OK. Clone it one of two ways:

   - **A private repository** is cloned over SSH: a deploy key works only there. First check that GitHub accepts a key of this server:

     ```bash
     ssh -T git@github.com
     ```

     It must answer `Hi …! You've successfully authenticated, but GitHub does not provide shell access.` If the other instance has a deploy key, it works here too: it is the same repository. If it answers `Permission denied (publickey)`, set up a deploy key first, as DEPLOY.md step 5 does ("If the repository is private"). Run its lines up to `chmod 600 ~/.ssh/config` only: its `git clone` line clones the other instance's branch into its folder. Then:

     ```bash
     cd /var/www
     git clone -b feat/launch-day git@github.com:blockfile/EYLMM.git elymm-launch
     ```

   - **A public repository** may be cloned over HTTPS, with no key. For a private one, HTTPS asks for a GitHub login, and a deploy key does not help there:

     ```bash
     cd /var/www
     git clone -b feat/launch-day https://github.com/blockfile/EYLMM.git elymm-launch
     ```

   Then:

   ```bash
   cd /var/www/elymm-launch
   git log -1 --oneline
   npm ci --omit=dev
   node --test --import ./test/helpers/noNetwork.js test/launchTokenEnv.test.js
   ```

   - `git log` must show the reviewed commit.
   - The test must pass.

2. **The settings (developer).** `.env` is built from `deploy/launch-token.env.example`. The script below copies 13 settings into it, by name, from the two files that hold them:
   - from `/root/elymm-launch-secrets/trading.env`: `TRADING_PRIVATE_KEY` and `OPERATOR_API_KEY`;
   - from `/var/www/elymm/.env`: its `TRADING_PRIVATE_KEY`, the owner wallet's key, as `FEE_PRIVATE_KEY`;
   - also from `/var/www/elymm/.env`: `MONGODB_URI`, `ANTHROPIC_API_KEY`, `MONTRA_RPC_URL` and `READ_RPC_URL`;
   - and, from there too, what the website needs to read this API as it read the other one: `CORS_ORIGINS`, `API_TRUST_PROXY`, `PUBLIC_RATE_PER_MIN`, `SSE_MAX_PER_IP`, `SSE_MAX_STREAMS` and `AGENT_NAME`.

   How the script behaves:
   - It prints names only, never a value.
   - A setting blank in `/var/www/elymm/.env` stays blank here, so it takes the same default as there.
   - It writes nothing unless every value reads back exactly as copied.
   - An `.env` already in the folder is kept; the script sets the same 13 settings in it again.

   Copy the block whole, with no space in front of the closing `NODE`, or the shell waits for more input:

```bash
cd /var/www/elymm-launch
test -e .env || install -m 600 deploy/launch-token.env.example .env
node - <<'NODE'
// Copies each value into .env, by name, from the file that holds it. Prints names only, never a value.
const fs = require('node:fs');
const dotenv = require('dotenv');
const BOT = '/root/elymm-launch-secrets/trading.env';
const OLD = '/var/www/elymm/.env';
const from = { [BOT]: dotenv.parse(fs.readFileSync(BOT)), [OLD]: dotenv.parse(fs.readFileSync(OLD)) };
// [the setting here, the file it is copied from, its name there, true when it must be set there]
const COPY = [
  ['TRADING_PRIVATE_KEY', BOT, 'TRADING_PRIVATE_KEY', true],
  ['OPERATOR_API_KEY', BOT, 'OPERATOR_API_KEY', true],
  ['FEE_PRIVATE_KEY', OLD, 'TRADING_PRIVATE_KEY', true],
  ['MONGODB_URI', OLD, 'MONGODB_URI', true],
  ['CORS_ORIGINS', OLD, 'CORS_ORIGINS', true],
  ['ANTHROPIC_API_KEY', OLD, 'ANTHROPIC_API_KEY', false],
  ['MONTRA_RPC_URL', OLD, 'MONTRA_RPC_URL', false],
  ['READ_RPC_URL', OLD, 'READ_RPC_URL', false],
  ['API_TRUST_PROXY', OLD, 'API_TRUST_PROXY', false],
  ['PUBLIC_RATE_PER_MIN', OLD, 'PUBLIC_RATE_PER_MIN', false],
  ['SSE_MAX_PER_IP', OLD, 'SSE_MAX_PER_IP', false],
  ['SSE_MAX_STREAMS', OLD, 'SSE_MAX_STREAMS', false],
  ['AGENT_NAME', OLD, 'AGENT_NAME', false],
];
const valueOf = ([, file, there]) => String(from[file][there] ?? '').trim();
let text = fs.readFileSync('.env', 'utf8');
const done = [];
for (const item of COPY) {
  const [name, file, there, required] = item;
  const value = valueOf(item);
  if (required && !value) throw new Error(`${there} is not set in ${file}, so ${name} cannot be copied; nothing was written`);
  // Bare when dotenv reads it back as it is, else in single quotes. A value with a ' or a line break is refused.
  const bare = value === '' || (/^[^\s#'"`][^#\r\n]*$/.test(value) && !/\s$/.test(value));
  if (!bare && /['\r\n]/.test(value)) throw new Error(`${name} cannot be written to .env safely; nothing was written`);
  const at = new RegExp(`^${name}=.*$`, 'gm');
  if ((text.match(at) || []).length !== 1) throw new Error(`${name} is not in .env exactly once; nothing was written`);
  text = text.replace(at, () => `${name}=${bare ? value : `'${value}'`}`);
  done.push(`${name.padEnd(20)} ${value ? 'copied from' : 'blank, as in'} ${file}${there === name ? '' : ` (its ${there})`}`);
}
// Read back before anything is written: each value must come out as it went in.
const back = dotenv.parse(text);
for (const item of COPY) {
  if ((back[item[0]] ?? '') !== valueOf(item)) throw new Error(`${item[0]} does not read back as copied; nothing was written`);
}
fs.writeFileSync('.env', text);
fs.chmodSync('.env', 0o600);
console.log(`.env: ${done.length} settings set, no value shown\n  ${done.join('\n  ')}`);
NODE
chmod 600 .env
stat -c '%a %U %n' .env
```

   - The script must end with a list of 13 settings.
   - If it stops, its error names the setting, and nothing was written. `… is not set in …` means that file lacks the value. Tell the owner.
   - `stat` must print `600 root .env`.
   - The MongoDB user must be allowed to read and write two new databases: `elymm_launch_smoke` and `elymm_launch`. If the start in step 4 logs `not authorized` or `not allowed to do action`, give it that in Atlas, under Database Access.

3. **The smoke-test token (developer).** The new token does not exist yet. So the smoke test runs on paper against a live, HYPE-quoted Montra token (any one), in a database of its own. In the second line, put that token's address in place of `0x…`:

   ```bash
   cd /var/www/elymm-launch
   SMOKE_TOKEN=0x…
   sed -i "s|^TOKEN=.*|TOKEN=$SMOKE_TOKEN|; s|^MONGODB_DB=.*|MONGODB_DB=elymm_launch_smoke|" .env
   grep -nE '^[A-Z0-9_]+=.*<[A-Z0-9_]+>' .env | cut -d= -f1
   npm run check
   ```

   - `grep` must print nothing. It lists, by name only, any setting that still holds a placeholder.
   - `npm run check` is read-only, and prints the RPCs as scheme and host only. Its `pool` line must read the token's symbol, then `/HYPE`, then the pool id: the token is quoted in HYPE itself.

   Then read the settings, and check both keys. Copy the block whole:

```bash
cd /var/www/elymm-launch
node - <<'NODE'
const fs = require('node:fs');
const env = require('dotenv').parse(fs.readFileSync('.env'));
const { loadConfig, redactUrl } = require('./src/config');
const { loadWallets } = require('./src/wallets');
const c = loadConfig(env);
// Settings only: never the database URI or a key. The RPCs as scheme and host: a URL may hold an API key.
console.log(JSON.stringify({
  database: c.mongoDb, port: c.api.port, token: c.token, rpc: redactUrl(c.montraRpcUrl), readRpc: redactUrl(c.readRpcUrl),
  website: { cors: c.api.corsOrigins, trustProxy: c.api.trustProxy, ratePerMin: c.api.publicRatePerMin, streamsPerIp: c.api.sseMaxPerIp, streams: c.api.sseMaxStreams, agentName: c.agentName },
  claude: c.anthropicApiKey ? c.intel.model : 'off (rules only)',
  owner: c.ownerAddress, excludedWallets: c.excludedWallets, live: c.live, burn: c.burn, paper: c.paper,
  funding: { mode: c.funding.mode, aiPct: c.funding.aiPct, everyMin: c.funding.everyMin, aiMaxCapitalQuote: c.funding.aiMaxCapitalQuote },
  strategy: c.strategyMode, candle: c.candle, quietBuys: c.quiet.enabled, unwind: c.unwind.enabled,
  outsideTradesBetween: c.outsideTradesBetween, outsideSwapMinQuote: c.outsideSwapMinQuote,
  minTradeQuote: c.engine.minTradeQuote, depthSizing: c.depthSizing, limits: c.limits, ceilings: c.ceilings,
  intel: { canHalt: c.intel.canHalt, canShrink: c.intel.canShrink, maxPauseMin: c.intel.maxPauseMin },
}, null, 1));
// Both keys, read the way the agent reads them once every live switch is on. In memory only: nothing is written or sent.
const { trading, fee } = loadWallets(loadConfig({ ...env, LIVE_SWAPS_ALLOWED: 'true', LIVE_FUNDING_ALLOWED: 'true' }));
const check = (w, want) => `${w.address} ${w.address.toLowerCase() === want.toLowerCase() ? 'ok' : `WRONG: it must be ${want}`}`;
console.log(`bot wallet (TRADING_PRIVATE_KEY): ${check(trading, '0x150E78bD91440eB9bdb72361A9ac08148Ac71761')}`);
console.log(`fee wallet (FEE_PRIVATE_KEY):     ${check(fee, '0x6Ec15Ee6395c9D072c95BC60e3BfD3b31b463fB0')}`);
NODE
```

   - The owner reads the printed settings against the template. `database` reads `elymm_launch_smoke` and `port` 3201. `live` and `burn.liveAllowed` are all `false`. `funding.mode` is `recipient`, with `aiPct` 80.
   - The last two lines must end in `ok`. An error that names a key means that key is missing or wrong; it never shows the key.

4. **The smoke test (developer).** The API listens on every interface, so the firewall is what keeps 3201 closed. First, four checks:

   ```bash
   cd /var/www/elymm-launch
   ufw status verbose | grep -E '^(Status|Default):'
   ufw status | grep -c 3201
   ss -tln | grep -c ':3201 '
   env | cut -d= -f1 | grep -xFf <(grep -oE '^[A-Z][A-Z0-9_]*' .env.example)
   ```

   - The first `ufw` line must print two lines: `Status: active`, and one that starts `Default: deny (incoming)`. If not, stop: the API would be open to anyone.
   - The second `ufw` line must print 0: no firewall rule opens 3201. So the API is not exposed. nginx is not touched until the launch.
   - The `ss` line must print 0: nothing listens on 3201 yet.
   - The `env` line must print nothing: the shell exports no ELYMM setting. If it prints a name, `unset` that name, or open a new login shell, and check again.

   Then start both processes on paper:

   ```bash
   pm2 start /var/www/elymm-launch/server.js --name elymm-launch-api --cwd /var/www/elymm-launch --restart-delay 10000
   pm2 start /var/www/elymm-launch/agent.js --name elymm-launch-agent --cwd /var/www/elymm-launch --restart-delay 10000 --kill-timeout 200000
   pm2 save
   until curl -sf http://127.0.0.1:3201/api/health >/dev/null; do sleep 1; done
   curl -s http://127.0.0.1:3201/api/status
   ```

   - The `until` line waits for the API; Ctrl+C stops the wait.
   - The agent gets 200 s to finish its tick before it stops (DEPLOY.md step 7).
   - `/api/status` must show the smoke token as `token`, and `mode: "paper"`.
   - Watch it for 15 minutes or more, as "Watch (paper)" below says.
   - If the launch is not soon, stop both with `pm2 stop elymm-launch-agent elymm-launch-api`. Step 6 starts them again.

## Launch

5. **Launch (owner).**
   - On Montra, launch the token from the owner wallet, on the 3% fee tier. Make the owner wallet itself the one fee recipient: no splitter.
   - Record the token's address.
   - Send the bot wallet its whole budget, 10 to 20 HYPE, in one transfer before step 9. On paper it stays untouched.
   - Nobody sends the bot wallet HYPE or token while it trades live. The bot books money that arrives by hand as profit. So a budget split over two transfers, or a top-up, loosens that day's 5% loss limit: the day's start stays at the first amount. Only the 15% drawdown stop keeps working as set.
   - Keep some HYPE in the owner wallet. Once live fee claims are on, it pays the gas of each claim, and of each transfer to the bot.

6. **The new token (developer).** Run this as soon as the token exists. The website's swap lists and volumes start at the agent's first start on the new token. Swaps before that start are never stored: the launch, the owner's first buy, the anti-snipe rush.

   - In the second line, put the new token's address in place of `0x…`.
   - In the third line, put the budget the owner sent the bot wallet in step 5, in HYPE, in place of `…` (the explorer shows it). The paper row is created once, at this start. At the budget, the paper minutes run at live's scale, and the website's capital does not jump at go-live.
   - The launch starts on a fresh database, `elymm_launch`. Nothing has used it before: the smoke test used `elymm_launch_smoke`.

   ```bash
   cd /var/www/elymm-launch
   NEW_TOKEN=0x…
   BUDGET=…
   sed -i "s|^TOKEN=.*|TOKEN=$NEW_TOKEN|; s|^MONGODB_DB=.*|MONGODB_DB=elymm_launch|; s|^PAPER_START_QUOTE=.*|PAPER_START_QUOTE=$BUDGET|" .env
   grep -nE '^[A-Z0-9_]+=.*<[A-Z0-9_]+>' .env | cut -d= -f1
   grep -nE '^(TOKEN|MONGODB_DB|PAPER_START_QUOTE)=' .env
   npm run check
   ```

   - The first `grep` must print nothing.
   - The second prints the three edited lines, one each, with the new token, `elymm_launch` and the budget.
   - `npm run check`'s `pool` line names the new token, over HYPE. Its `fee` line reads 3%. It shows `ANTI-SNIPE WINDOW` while that window is open.

   Run step 3's settings block again. Now `database` must read `elymm_launch`, and `token` the new token. Then:

   ```bash
   pm2 restart elymm-launch-agent elymm-launch-api
   pm2 logs elymm-launch-agent --nostream --lines 20
   curl -s http://127.0.0.1:3201/api/status
   ```

   - The agent may take up to 200 s to finish its tick. Run `pm2 logs` again until the new start line names the new token.
   - `/api/status` must show the new token as `token`. If it still shows the smoke token, ask again a few seconds later.
   - Neither proves the agent started. The start line is logged before the agent's start checks, and `token` comes from the API's own settings. So also check two things:
     - `pm2 logs` shows no `ELYMM agent stopped:` line after the start line. An agent that fails a start check stops, and pm2 starts it again, printing the same start line each time.
     - `/api/status` shows `agent.alive: true`, with `agent.startedAt` later than the restart.

7. **The fee recipient (developer, read-only).** Before any live switch, check that the pool's fee recipient is the owner wallet. With live fee claims on, the agent refuses to start otherwise; on paper it does not check. This block only reads the chain: its RPC refuses every send. Copy it whole:

```bash
cd /var/www/elymm-launch
node - <<'NODE'
const fs = require('node:fs');
const env = require('dotenv').parse(fs.readFileSync('.env'));
const { loadConfig } = require('./src/config');
const { createRpc } = require('./src/rpc/client');
const { guardSends } = require('./src/send/dryrun');
const { resolvePool } = require('./src/market/pool');
const { callView } = require('./src/montra/call');
const { HOOK, TOKEN } = require('./src/montra/abi');
const { redactText } = require('./src/log');
const OWNER = '0x6Ec15Ee6395c9D072c95BC60e3BfD3b31b463fB0';
const BOT = '0x150E78bD91440eB9bdb72361A9ac08148Ac71761';
const is = (a) => `${a} ${String(a).toLowerCase() === OWNER.toLowerCase() ? 'ok' : `WRONG: it must be ${OWNER}`}`;
(async () => {
  const c = loadConfig(env);
  const rpc = guardSends(createRpc({ url: c.readRpcUrl, allowSend: false }), { dryRun: true });
  const pool = await resolvePool(rpc, { registry: c.registry, token: c.token });
  const [recipient] = await callView(rpc, { to: pool.hook, iface: HOOK, fn: 'recipientOf', args: [pool.poolId] });
  const [creator] = await callView(rpc, { to: pool.token, iface: TOKEN, fn: 'creator' });
  const wei = BigInt(await rpc.call('eth_getBalance', [BOT, 'latest']));
  console.log(`pool ${pool.tokenSymbol}/${pool.quoteSymbol} ${pool.poolId}`);
  console.log(`fee recipient, recipientOf(poolId): ${is(recipient)}`);
  console.log(`token creator, creator():           ${is(creator)}`);
  console.log(`bot wallet ${BOT}: ${Number(wei / 10n ** 14n) / 1e4} HYPE`);
})().catch((err) => { console.error(`check failed: ${redactText(err.message)}`); process.exit(1); });
NODE
```

   - Both lines must end in `ok`: the owner wallet is the pool's fee recipient and the token's creator.
   - The last line shows the bot wallet's HYPE. Before step 9 it must be the whole budget from step 5.
   - The explorer gives the same answer: the hook's `recipientOf`, read with the pool id that `npm run check` prints.
   - If either line is wrong, stop and tell the owner. Nothing goes live.

8. **The website (developer).** First, stop the other instance's processes. Stop them, never delete them:

   ```bash
   pm2 stop elymm-api elymm-agent elymm-learner
   pm2 save
   pm2 status
   ```

   `pm2 status` must show the other instance's three processes `stopped`, and `elymm-launch-api` and `elymm-launch-agent` `online`.

   Then find the website's nginx site. This must print `/etc/nginx/sites-available/api.inteliqmarkets.com`:

   ```bash
   readlink -f /etc/nginx/sites-enabled/api.inteliqmarkets.com
   ```

   Point both of its `proxy_pass` lines at this instance, 3201 instead of 3200:

   ```bash
   SITE=/etc/nginx/sites-available/api.inteliqmarkets.com
   test -e /root/api.inteliqmarkets.com.before-launch || cp "$SITE" /root/api.inteliqmarkets.com.before-launch
   sed -i 's|proxy_pass http://127.0.0.1:3200;|proxy_pass http://127.0.0.1:3201;|' "$SITE"
   grep -c 'proxy_pass http://127.0.0.1:3201;' "$SITE"
   grep -c '127.0.0.1:3200' "$SITE"
   nginx -t && systemctl reload nginx
   ```

   - The `cp` keeps the site as it was before the launch, in `/root`.
   - The first `grep` must print 2, and the second 0.
   - nginx is reloaded only if `nginx -t` says the configuration is ok.

   Then check the website's API:

   ```bash
   curl -s https://api.inteliqmarkets.com/api/status
   curl -s -H "Origin: https://inteliqmarkets.com" -D- -o /dev/null https://api.inteliqmarkets.com/api/status | grep -i access-control-allow-origin
   ```

   - The status must show the new token as `token`, and `mode: "paper"`.
   - The second line must print the site's origin. That means `CORS_ORIGINS` works.

## Watch (paper)

Run this in every new shell. These are plain shell variables, not exported, so pm2 never sees them:

```bash
cd /var/www/elymm-launch
API=http://127.0.0.1:3201
OP_KEY=$(node -e 'process.stdout.write(require("dotenv").parse(require("fs").readFileSync(".env")).OPERATOR_API_KEY || "")')
```

Port 3201 stays closed in the firewall, so every call here runs on the server, against 127.0.0.1:

```bash
pm2 logs elymm-launch-agent --nostream --lines 40
curl -s "$API/api/health"
curl -s "$API/api/status"
curl -s "$API/api/decisions?limit=30" | node -e '
let s = ""; process.stdin.on("data", (d) => { s += d; }).on("end", () => {
  for (const d of JSON.parse(s).items.reverse()) {
    const blocked = d.checks.filter((c) => !c.ok).map((c) => `${c.code}: ${typeof c.detail === "string" ? c.detail : JSON.stringify(c.detail)}`);
    console.log(d.at.slice(11, 19), d.outcome.padEnd(12), (d.proposal && d.proposal.reason) || "", blocked.join("; "));
  }
});'
curl -s "$API/api/trades?mode=paper&limit=20"
curl -s "$API/api/pnl?mode=paper"
curl -s "$API/api/burns?mode=paper&limit=5"
```

What you should see:
1. **The start line in the log.** `ELYMM agent for 0x…: swaps paper only, funding off, Claude claude-opus-5-5`. Without an Anthropic key, it ends `off (rules only)`, and the warning `no ANTHROPIC_API_KEY: the market is read by rules only` follows.
2. **A warning, expected on paper.** `funding setup: live fee claims are off in the environment (LIVE_FUNDING_ALLOWED=false), so the fee key is not loaded; no self-rebate is booked until they are on`. Paper reads no key. The line stays until live fee claims are on (step 10).
3. **Health and status.** `/api/health` shows `agentAlive: true`. `/api/status` shows `mode: "paper"`.
4. **The first minutes: candles forming.** The waits read `no_candle` until the first 1-minute candle closes. They read `state_unknown` for about 3 minutes, until the market state can be read. Nothing trades in an unknown state.
   - After every restart, `state_unknown` also lasts until that run's first depth probe: about 30 s, longer while the read RPC lags. Look further only if it lasts past about 5 minutes while `depth probe failed` or `swaps behind` warnings repeat in the log.
   - Three more waits:
     - `no_depth`: no depth probe yet, or the last is over 300 s old.
     - `pool_too_thin`: even MIN_TRADE_QUOTE would move the price over 70 bps. That is right on such a pool, not a fault.
     - `no_capital`: the wallet holds nothing to trade.
5. **The anti-snipe window,** on the new token only. For the window Montra sets at launch, any dip-buy is blocked by the `anti_snipe` check. Its detail says the window is open: `buy fee <n> pips > total <n>: anti-snipe window open` while the early-buy fee is still raised, or `anti-snipe window open until <time>, block time <time>`. Sales are never blocked by it. The bot holds no token yet, though, so sales wait with `no_tokens`.
6. **Each decision.** A decision is written when it changes, and every 5 minutes while it does not. Each one is a wait with its reason, a block with its check, or a paper trade:
   - **Waits:**
     - `no_move`: the candles did not fall or rise 0.5%.
     - `no_outside_selling`, `no_outside_buying`: other traders did not net sell or buy. The owner wallet never counts.
     - `flow_too_small`: their net flow was under 0.5 HYPE.
     - `owner_move`: the owner wallet traded the other way during the candles the bot would answer (it sold into the fall, or bought into the rise). The bot never trades against the owner, but waits only while those candles (up to the last 3 of a fall, the last 2 of a rise) include his trade.
     - `swaps_behind`: the stored swaps stop short of the block just read, so an owner trade may be missing. The bot waits a tick. It clears on its own; if it shows for minutes, the read RPC is failing (see the log).
     - `counter_traders_only`, `own_move`, `recovered`, `reversing`, `inventory_full`, `no_tokens`, `above_last_sell`, `below_last_buy`, `traded_this_candle`, `jitter_delay`, `below_min_trade`, `state_<state>`.
   - **Blocks** (outcome `blocked`), with the check and its detail. For example:
     - `opposite_side_gap: 0 outside trades since the last buy, 1 needed`;
     - `opposite_side_gap: last sell 120 s ago < 300 s`.

     The other checks are `paused`, `stale_data`, `min_trade_gap`, `trades_per_hour`, `trade_size`, `price_impact`, `window_move`, `volume_share`, `net_buy`, `balance`, `daily_loss`, `drawdown` and `state`.
   - **Trades** (outcome `paper_filled`). For example `2 red candles fell 0.84% on outside selling: buying 25% of it`, or `2 green candles rose 0.61% on outside buying: selling 25% of the last candle's`.
7. **The owner wallet.** A buy or sale from the owner wallet moves the candles, but never counts as outside trading. A rise made only by the owner's buying waits with `no_outside_buying`. When others trade too, an owner trade on the other side still stops the bot (`owner_move`).
8. **The burn on paper.** Each paper trade burns 1% of its tokens at once, with no transaction. `/api/burns?mode=paper` counts them.

**Changing a limit later.** The limits in `.env` are copied into the database at the agent's first start only. After that, change one through the operator API, for example:

```bash
curl -s -X PUT -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{"maxTradeQuote":0.5}' "$API/api/operator/limits"
```

- A change toward careful always works. The other way goes only up to the `HARD_*` ceilings, or to the `.env` value for a limit with no ceiling.
- `GET /api/limits` shows what is in force.

## Go live (only on the owner's OK)

9. **Live swaps and live burns, together.** Before you start:
   - the bot wallet holds its whole budget (step 5), with every transfer landed: step 7's last line shows it;
   - step 7 printed `ok` twice;
   - `/api/status` shows `depthSizing` with `on: true`, `targetBps: 70`, and numbers in `probeQuote`, `buyCapQuote` and `sellCapQuote`. The recent decisions wait for market reasons, not `no_depth`. Trades are then capped at what the pool takes. Without it, a trade the capital asks for is refused whole by `price_impact` on a thin pool;
   - `curl -s "$API/api/status"` shows `"paused":false` and `"killed":false`. A pause or a kill holds across the switch to live. A paper loss can leave one: a `daily_loss` pause, or the agent's own kill for drawdown. If `paused` is true, `pauses` says why. Tell the owner, and clear it only on his OK:

     ```bash
     curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{}' "$API/api/operator/resume"
     curl -s -H "x-api-key: $OP_KEY" "$API/api/operator/commands?limit=1"
     ```

     After a kill, the body must be `{"confirm":"resume-after-kill"}`. The command must read `applied`, and `/api/status` must then show both `false`. A resume resets the loss limits' start to the capital at the next valuation.

     **A pause by `claude` is not cleared by a resume.** Claude's market read can ask for one, and it lasts until its `until`. Do not resend the resume, and do not ask Claude again: a new read without a pause leaves the stored one in force. Either:
     - wait for it to end;
     - or, on the owner's OK, switch under it. The switch applies, nothing trades or burns until the pause ends, and trading then starts with no further step.

     `INTEL_MAX_PAUSE_MIN=0` in `.env`, before a restart, stops new ones; one already stored still runs to its `until`.

   Live swaps and live burns go on in one edit. Each live trade's burn then goes soon after it, at most one burn a minute, so no backlog builds up. A backlog burned at once would count in full against that day's loss limits.

   Live swaps need two switches: `.env`, then the runtime switch. Restart both processes. The API refuses the runtime switch (`409 not_allowed_by_env`) while it runs with the old `.env`:

   ```bash
   cd /var/www/elymm-launch
   sed -i 's|^LIVE_SWAPS_ALLOWED=.*|LIVE_SWAPS_ALLOWED=true|; s|^LIVE_BURNS_ALLOWED=.*|LIVE_BURNS_ALLOWED=true|' .env
   pm2 restart elymm-launch-agent elymm-launch-api
   ```

   The agent may take up to 200 s to finish its tick. Run `pm2 logs elymm-launch-agent --nostream --lines 20` until its new start line reads `swaps may go live (runtime switch)`. A switch sent before that can reach the old agent, which rejects it. Then:

   ```bash
   curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{"swaps":true}' "$API/api/operator/live"
   curl -s -H "x-api-key: $OP_KEY" "$API/api/operator/commands?limit=1"
   curl -s "$API/api/status"
   curl -s "$API/api/burns?mode=live&limit=3"
   ```

   - The command must read `applied`.
   - The status must read `mode: "live"`, with `tradingWallet` the bot wallet, `0x150E78bD91440eB9bdb72361A9ac08148Ac71761`.
   - The status must also read `"paused":false` and `"killed":false`.
     - A `daily_loss` pause, or a kill by the agent for drawdown, comes from the paper minutes: the paper row tripped between the check above and the switch.
     - `curl -s "$API/api/pnl?mode=live"` shows the live row untouched: its `capitalQuote` equals its `dayStartCapitalQuote` and `peakCapitalQuote`.
     - On the owner's OK, resume as above, then read the status again.
     - Never clear this way a kill whose reason names the fee recipient, or a `barred` pause.
   - Trades then show as `live_filled`.
   - The first live decision can take up to 5 minutes to show. A wait is written when it changes, and every 5 minutes, so one that matches the last paper wait waits too.
   - From now on the website's capital, trades and burns are the bot wallet's own. Its capital is now the wallet's balance.
   - `/api/burns?mode=live` shows `liveAllowed: true` and `bps: 100`. The log says `burn #<id>: burned <amount> raw token (<tx hash>)` for each burn.
   - An error naming `TRADING_PRIVATE_KEY` means the key is missing or wrong. The agent refuses to start until it is fixed.

10. **Live fee claims (only on the owner's OK).** Before you start:
    - step 7 printed `ok` twice: the pool's fee recipient is the owner wallet;
    - the owner wallet holds some HYPE for gas;
    - the owner has read "The owner wallet by hand" below.

    This also takes two switches:

    ```bash
    cd /var/www/elymm-launch
    sed -i 's|^LIVE_FUNDING_ALLOWED=.*|LIVE_FUNDING_ALLOWED=true|' .env
    pm2 restart elymm-launch-agent elymm-launch-api
    ```

    As in step 9, wait for the agent's new start line. It now says `funding recipient (runtime switch)`.
    - From now on, every start logs a warning: `FUNDING_MODE=recipient: the fee wallet key on this server can redirect the fee stream …`. It is the risk in "The setup". Its last sentence points to splitter mode; the owner ruled that out on purpose.
    - If instead the log shows `FUNDING_MODE=recipient: the pool's fee recipient is 0x…, not the fee wallet 0x…`, the recipient is not the owner wallet. The agent refuses to start, and pm2 tries again every 10 s. Set `LIVE_FUNDING_ALLOWED=false` again, restart, and tell the owner.
    - An error naming `FEE_PRIVATE_KEY` means that key is missing or wrong. The agent refuses to start until it is fixed.

    Then:

    ```bash
    curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{"funding":true}' "$API/api/operator/live"
    curl -s -H "x-api-key: $OP_KEY" "$API/api/operator/commands?limit=1"
    curl -s "$API/api/funding?limit=5"
    ```

    - The command must read `applied`.
    - The agent looks for fees to claim within a tick or two, then every 60 minutes, and claims whatever has built up. With nothing to claim, no cycle is written.
    - A good cycle shows `mode: "recipient"` and `status: "done"`, with the steps `claim` and `to-trading` `mined`:
      - `claimed` is what the owner wallet claimed;
      - `toTrading` is what it sent the bot: 80%, or less when the bot is near `AI_MAX_CAPITAL_QUOTE`;
      - `toOwner` is the rest. It stays in the owner wallet, so there is no `to-owner` step: that wallet is `OWNER_ADDRESS` itself.
    - A cycle `failed` with `claimed` set left what it did not send in the owner wallet (README, "Going live", recipient). Nothing is lost. The log has one line for it: `funding cycle <id> failed at its <step> step: <why>`. The owner may send the bot its share by hand, as the next section says. When `<why>` says the RPC refused a nonce, first look up that step's `hash` on the explorer: the bot looked for it on the chain for only 5 seconds, and it may have landed after all.

## The owner wallet by hand

The bot signs each claim with the owner wallet's key. While live fee claims are on, a transaction the owner sends from that wallet can take the same nonce as a claim. Then one of the two fails.

So before the owner uses that wallet by hand (any send or swap, or the fee change below), he tells the operator, who:
1. turns fee claims off, and reads the command back:

   ```bash
   curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{"funding":false}' "$API/api/operator/live"
   curl -s -H "x-api-key: $OP_KEY" "$API/api/operator/commands?limit=1"
   ```

   The command must read `applied`. Ask again until it does: a tick already under way runs on with claims on, and may still start one;
2. only then reads the newest fee claim:

   ```bash
   curl -s "$API/api/funding?limit=1"
   ```

   It must not be `running`: a send of it may still land. Ask again until it is not. From then on, the bot sends nothing from the owner wallet;
3. tells the owner to go ahead. The owner sends his transactions, and waits until they are mined;
4. turns fee claims back on, and reads the command back:

   ```bash
   curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{"funding":true}' "$API/api/operator/live"
   curl -s -H "x-api-key: $OP_KEY" "$API/api/operator/commands?limit=1"
   ```

   The command must read `applied`. No restart is needed: each fee cycle reads the owner wallet's nonce from the chain again before its claim.

**Lowering the fee.** Lowering the fee from 3% to the tier's floor (1.3%), and locking it, is the owner's own manual action. He sends it from the owner wallet, with the steps above. ELYMM never sends it: its send allowlist refuses `lowerTotalFee`, `lockFee` and `updateRecipient`.

**A buy or sale by hand.** The bot never trades against the owner wallet, but holds back only while the candles it would answer include his trade: the last 2 green candles for a sale, up to 3 red for a buy. So it may sell within about 3 minutes of his buy while the rise goes on, sized by others' buying alone; after his sale, it may buy within about 4 minutes. The decisions show `owner_move`.

**A send that will not settle.** If the log repeats `send … is still unsettled: … No live trade or burn goes until it settles`, an earlier send from that wallet never reached the chain, and nothing trades or burns until it settles. The line names the wallet and the nonce. Two ways out, each only on the owner's OK:
- start the agent again with that wallet's key loaded and its switch on (for the owner wallet: `LIVE_FUNDING_ALLOWED=true` in `.env` and fee claims on); the agent then sends it again;
- or the owner sends any transaction from that wallet at that nonce, for example 0 HYPE to itself. About a minute after it lands, the agent records the stuck send as dropped (it never ran), and trading goes on.

**The other instance uses the same key.** The owner wallet's key is that instance's `TRADING_PRIVATE_KEY`. Its processes are stopped at the launch (step 8). Its sends would clash with the claims in the same way, so tell the operator before it is started again.

## Pause and resume

The operator routes are under `/api/operator/` and need the header `x-api-key`. A good command answers `202 {"command":{"id":…,"status":"pending"}}`, and the agent applies it on its next tick (about 5 s).

```bash
curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{"reason":"owner asked"}' "$API/api/operator/pause"
curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{}' "$API/api/operator/resume"
curl -s -H "x-api-key: $OP_KEY" "$API/api/operator/commands?limit=3"
```

- **A pause** stops new trades, fee claims, burns and gas top-ups. It does not stop the agent settling sends already out. The `reason` is 1 to 200 characters.
- **A resume** clears an operator pause, a daily-loss pause and a `barred` pause. It never clears a kill (that needs the confirm body, step 11), or Claude's pause (`by: "claude"`), which lasts until its `until`.
- **`/api/status`** shows `paused` and `pauses`.

## Stop and roll back

11. **Stop trading now.** A kill holds across restarts:

    ```bash
    curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{"reason":"stop"}' "$API/api/operator/kill"
    ```

    Only `{"confirm":"resume-after-kill"}` to `/api/operator/resume` lifts it. That resume also resets the drawdown peak to the capital at the next valuation.

12. **Back to paper.** Turning the runtime switches off always works, and holds across restarts:

    ```bash
    curl -s -X POST -H "x-api-key: $OP_KEY" -H "content-type: application/json" -d '{"swaps":false,"funding":false}' "$API/api/operator/live"
    curl -s -H "x-api-key: $OP_KEY" "$API/api/operator/commands?limit=1"
    curl -s "$API/api/burns?mode=live&limit=1"
    ```

    - The command must read `applied`. Ask again until it does, then read the burns again: a tick already under way runs on with the old switches, and may still trade, claim or burn.
    - From then on, nothing new is sent live: no swap, no claim and no burn. **A burn still owed stays owed: nothing burns on paper, or under a pause or a kill.** It burns only once live swaps are on again, with the owner's OK, and no pause or kill: step 9's runtime switch, which `.env` still allows. That trades live again too. Once `owed` equals `burned`, turn the swaps off again, as above.
    - **`inFlight` above 0:** a burn is on its way. On paper its receipt is read only when the agent starts. Restart the agent with `.env` as it is (`pm2 restart elymm-launch-agent`), wait for its start line, and read the burns again a few seconds later. If it still shows, restart once more a minute later: a burn that never landed takes two looks, a minute apart.
    - **`owed` above `burned`: leave `.env` as it is.** The runtime switches keep the agent on paper. With every `LIVE_*` switch `false` in `.env`, the agent would start without the bot wallet. It refuses that start while a live burn is owed: it never burns one wallet's owed from another (DEPLOY.md, "The burn", step 6).
    - **Once `owed` equals `burned` and `inFlight` is 0,** `.env` may say paper too:

    ```bash
    cd /var/www/elymm-launch
    sed -i 's|^LIVE_SWAPS_ALLOWED=.*|LIVE_SWAPS_ALLOWED=false|; s|^LIVE_BURNS_ALLOWED=.*|LIVE_BURNS_ALLOWED=false|; s|^LIVE_FUNDING_ALLOWED=.*|LIVE_FUNDING_ALLOWED=false|' .env
    pm2 restart elymm-launch-agent elymm-launch-api
    ```

    The agent may still refuse that start: a live trade not booked yet counts too, and `/api/burns` does not show it. The log says why. Then run the first block of step 9 again (its `.env` edit and restart), but not its runtime switch: the runtime switches keep the agent on paper. What holds the start clears once live swaps are on again, as above.

13. **Stop the processes.**
    - To stop them: `pm2 stop elymm-launch-agent elymm-launch-api`. The agent finishes its tick first, up to 200 s.
    - To remove them: `pm2 delete elymm-launch-agent elymm-launch-api && pm2 save`.

14. **The website back to port 3200.** Point both `proxy_pass` lines back at the other instance:

    ```bash
    SITE=/etc/nginx/sites-available/api.inteliqmarkets.com
    sed -i 's|proxy_pass http://127.0.0.1:3201;|proxy_pass http://127.0.0.1:3200;|' "$SITE"
    grep -c 'proxy_pass http://127.0.0.1:3200;' "$SITE"
    nginx -t && systemctl reload nginx
    ```

    - `grep` must print 2.
    - `/root/api.inteliqmarkets.com.before-launch` holds the site as it was before the launch, if the `sed` does not do it.
    - The other instance's processes stay stopped (step 8). So nothing answers on port 3200, and the website shows an error, until the owner decides what runs there. Starting them again is not part of this runbook.

15. **There is no older code to roll back to.** The commit before the launch-day work has none of the outside-flow guards. Rolling back means paper (step 12) or stopped (step 13).

16. **The money.**
    - Live claims send the bot wallet only the room under `AI_MAX_CAPITAL_QUOTE`. The rest stays in the owner wallet.
    - Everything in the bot wallet, its HYPE and any token, moves only with a transfer signed with the bot key on this server. That is not scripted here: plan it with the developer, with the agent stopped.
    - Never delete `/root/elymm-launch-secrets/trading.env` or `.env` while the bot wallet holds anything.
