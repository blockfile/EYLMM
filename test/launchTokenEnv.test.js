'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dotenv = require('dotenv');
const { Wallet } = require('ethers');
const { loadConfig, ConfigError } = require('../src/config');
const { loadWallets } = require('../src/wallets');

// deploy/launch-token.env.example holds the settings of the owner's launch instance
// (docs/launch-token-runbook.md). On the server each <NAME> placeholder gets a value copied from
// another file. Here each gets a dummy, and the result is read the way agent.js reads .env: dotenv,
// then the real config loader, and the real wallet loader for the keys. No network, no database.
// The last tests read the runbook's own commands, in the order it runs them.
const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const TEMPLATE = 'deploy/launch-token.env.example';
const RUNBOOK = 'docs/launch-token-runbook.md';
const PLACEHOLDERS = /<([A-Z][A-Z0-9_]*)>/g;
const HAS_PLACEHOLDER = /<[A-Z][A-Z0-9_]*>/;

// The owner's decisions of 2026-12-08. One owner wallet launches the token (its creator()), is the
// pool's one fee recipient and is OWNER_ADDRESS; ELYMM claims the fees with its key.
const OWNER = '0x6Ec15Ee6395c9D072c95BC60e3BfD3b31b463fB0';
const addr = (tag) => `0x${tag.padStart(40, '0')}`;
// Dummy keys, built here so that this file holds no 64-hex value either.
const TRADING_KEY = `0x${'11'.repeat(32)}`;
const FEE_KEY = `0x${'22'.repeat(32)}`;
// One dummy per placeholder in the template. A placeholder with no dummy here, or a dummy with no
// placeholder, fails the first test.
const DUMMY = {
  MONGODB_URI: 'mongodb://127.0.0.1:27017',
  OPERATOR_API_KEY: 'operator-key-for-this-test-only',
  ANTHROPIC_API_KEY: 'anthropic-key-for-this-test-only',
  MONTRA_RPC_URL: 'https://send-rpc.example.invalid',
  READ_RPC_URL: 'https://read-rpc.example.invalid',
  CORS_ORIGINS: 'https://inteliqmarkets.com,https://www.inteliqmarkets.com',
  API_TRUST_PROXY: 'loopback',
  PUBLIC_RATE_PER_MIN: '120',
  SSE_MAX_PER_IP: '5',
  SSE_MAX_STREAMS: '200',
  AGENT_NAME: 'INTELIQ',
  TOKEN: addr('7e57'),
  TRADING_PRIVATE_KEY: TRADING_KEY,
  FEE_PRIVATE_KEY: FEE_KEY,
};
// Free text the loaders cannot check: a placeholder left in one of these is caught by the runbook's
// placeholder check before the start, which prints the names of the settings still holding one.
const FREE_TEXT = ['MONGODB_URI', 'ANTHROPIC_API_KEY', 'CORS_ORIGINS'];
// The keys: paper reads none, and the wallet loader reads each one once a live switch needs it.
const KEYS = ['TRADING_PRIVATE_KEY', 'FEE_PRIVATE_KEY'];
// The settings that hold a secret, or may (an RPC URL may carry an API key): each is a placeholder.
const SECRETS = ['MONGODB_URI', 'OPERATOR_API_KEY', 'ANTHROPIC_API_KEY', 'MONTRA_RPC_URL', 'READ_RPC_URL', ...KEYS];
// The go-live edits, in the runbook's order: live swaps with live burns, then live funding.
const SWAPS_LIVE = { LIVE_SWAPS_ALLOWED: 'true', LIVE_BURNS_ALLOWED: 'true' };
const ALL_LIVE = { ...SWAPS_LIVE, LIVE_FUNDING_ALLOWED: 'true' };

const template = () => dotenv.parse(read(TEMPLATE));
const fill = (env) => Object.fromEntries(Object.entries(env).map(([k, v]) => [k, v.replace(PLACEHOLDERS, (_, p) => DUMMY[p])]));
const placeholdersOf = (env) => new Set(Object.values(env).flatMap((v) => [...v.matchAll(PLACEHOLDERS)].map((m) => m[1])));
// The fields of `actual` that `expected` names, compared with them.
const like = (actual, expected, what) => assert.deepEqual(Object.fromEntries(Object.keys(expected).map((k) => [k, actual[k]])), expected, what);
// The template after the runbook's sed edits (s|^NAME=.*|NAME=value|), filled and read as dotenv reads it.
function edited(sets) {
  let text = read(TEMPLATE);
  for (const [k, v] of Object.entries(sets)) {
    const line = new RegExp(`^${k}=.*$`, 'gm');
    assert.equal((text.match(line) || []).length, 1, `${k} is in the template once, so the edit finds it`);
    text = text.replace(line, `${k}=${v}`);
  }
  return fill(dotenv.parse(text));
}

test('the template names its placeholders, each its own setting, and each one is filled here', () => {
  const env = template();
  assert.deepEqual([...placeholdersOf(env)].sort(), Object.keys(DUMMY).sort());
  for (const [k, v] of Object.entries(env)) {
    if (HAS_PLACEHOLDER.test(v)) assert.equal(v, `<${k}>`, `${k}: a placeholder is the whole value and names its own setting`);
  }
  for (const [k, v] of Object.entries(fill(env))) assert.doesNotMatch(v, /[<>]/, `${k} still holds a placeholder`);
});

test('filled in, the template loads with the owner\'s launch settings', () => {
  const c = loadConfig(fill(template()));
  // The instance, and the settings the API needs to serve the website.
  assert.equal(c.mongoDb, 'elymm_launch');
  like(c.api, {
    port: 3201, corsOrigins: DUMMY.CORS_ORIGINS.split(','), trustProxy: 'loopback', publicRatePerMin: 120, sseMaxPerIp: 5,
    sseMaxStreams: 200, operatorApiKey: DUMMY.OPERATOR_API_KEY,
  }, 'the API');
  assert.equal(c.montraRpcUrl, DUMMY.MONTRA_RPC_URL);
  assert.equal(c.readRpcUrl, DUMMY.READ_RPC_URL);
  assert.equal(c.anthropicApiKey, DUMMY.ANTHROPIC_API_KEY);
  assert.equal(c.agentName, DUMMY.AGENT_NAME);
  assert.equal(c.token, DUMMY.TOKEN);
  // One owner wallet: OWNER_ADDRESS and the one excluded wallet, lowercased by the loader.
  assert.equal(c.ownerAddress, OWNER.toLowerCase());
  assert.deepEqual([...c.excludedWallets], [OWNER.toLowerCase()], 'the owner wallet, and no other');
  // The fee route: the owner wallet alone, no splitter; 80% of each claim to the bot, under its cap.
  like(c.funding, { mode: 'recipient', splitter: null, aiPct: 80, everyMin: 60, aiMaxCapitalQuote: 21 }, 'the fee claims');
  like(c.paper, { startQuote: '20', startToken: '0' }, 'the paper wallet');
  assert.equal(c.gas.reserveHype, 50_000_000_000_000_000n);
  // Every live switch off; the burn at 1% of each trade's tokens, at most one live burn a minute.
  assert.deepEqual({ ...c.live }, { swapsAllowed: false, fundingAllowed: false }, 'paper first, no live fee claims');
  assert.deepEqual({ ...c.burn }, { bps: 100, liveAllowed: false, everySec: 60 }, 'the burn, no live burns yet');
  // Raw keys, never a keystore; on paper no key is read at all.
  like(c.keys, {
    tradingPrivateKey: TRADING_KEY, feePrivateKey: FEE_KEY, tradingKeystore: null, feeKeystore: null, keystorePassphrase: null,
  }, 'the keys');
  assert.deepEqual(loadWallets(c), { trading: null, fee: null }, 'paper reads no key');
  // Everything else as it was: the candle strategy, no timed trades, outside flow only, the limits, Claude.
  assert.equal(c.strategyMode, 'candle');
  like(c.candle, {
    dropBps: 50, riseBps: 50, dropCandles: 3, upCandles: 2, buySharePct: 25, sellSharePct: 25, heavyTokenPct: 60,
    heavySellSharePct: 50, maxTokenPct: 80, minFlowQuote: 0.5, buyFullSize: true, sellBelowBuy: false, buyAboveSell: false,
  }, 'the candle strategy');
  assert.equal(c.quiet.enabled, false, 'no quiet buys');
  assert.equal(c.unwind.enabled, false, 'no unwind');
  // Depth sizing on (the owner, 2026-12-08): on this thin pool a trade the capital asks for would be
  // refused whole by price_impact; sized to the pool, it moves the price about 70 bps.
  assert.deepEqual({ ...c.depthSizing }, { on: true, targetPct: 70 }, 'trades sized to the pool');
  // The owner asked for more trades an hour (2026-12-08): the bot's own trades may move the price
  // 600 bps in 60 minutes, not 300. About 12 depth-sized trades an hour instead of about 6.
  assert.deepEqual({ ...c.limits }, {
    maxTradePct: 20, maxTradeQuote: 1, maxImpactBps: 100, maxWindowMoveBps: 600, maxVolumeSharePct: 20, maxNetBuyPct24h: 20,
    oppositeSideGapSec: 300, minTradeGapSec: 60, maxTradesPerHour: 20, maxDailyLossPct: 5, maxDrawdownPct: 15,
  });
  assert.deepEqual({ ...c.ceilings }, {
    maxTradePct: 20, maxImpactBps: 200, maxVolumeSharePct: 40, maxNetBuyPct24h: 40, maxDailyLossPct: 10, maxDrawdownPct: 25,
  });
  assert.equal(c.engine.minTradeQuote, '0.01');
  assert.equal(c.outsideTradesBetween, 1);
  assert.equal(c.outsideSwapMinQuote, 0.015);
  // No Claude pause (the owner, 2026-12-08): a resume cannot clear one, and at a launch it could hold
  // the bot for up to 2 hours. Claude can still stop trades with a manipulated or unknown read.
  like(c.intel, { canHalt: true, canShrink: true, maxPauseMin: 0 });
  like(c.moduleB, { on: false, lowShareScalePct: 0, highSells: false }, 'Module B\'s modes off, with the owner\'s two defaults');
  like(c.moduleA, { on: false, ceilingMaxQuote: 10, minAgeH: 24 }, 'Module A\'s scores off, with the pilot ceiling ready');
});

test('Module B\'s modes are in the template, off: one edit turns them on, and the owner\'s two choices can be set to design V2.0\'s', () => {
  like(loadConfig(edited({ B_MODES: 'true' })).moduleB, { on: true, lowShareScalePct: 0, highSells: false }, 'on, with the owner\'s defaults');
  const v2 = loadConfig(edited({ B_MODES: 'true', B_LOW_SHARE_SCALE_PCT: '50', B_HIGH_SELLS: 'true' }));
  like(v2.moduleB, { on: true, lowShareScalePct: 50, highSells: true }, 'design V2.0');
  assert.equal(v2.candle.heavyTokenPct, 60, 'LOW sells at 60% of the wallet in token, V2.0\'s band edge');
});

test('Module A\'s scores are in the template, off: one edit turns them on, with the pilot ceiling and V2.0\'s ages', () => {
  like(loadConfig(edited({ A_SCORES: 'true' })).moduleA, { on: true, ceilingMaxQuote: 10, minAgeH: 24, fullAgeDays: 7 }, 'on, watch-only');
});

test('the runbook\'s go-live edits load: live swaps with live burns, then live funding, each key read as the agent reads it', () => {
  const swaps = loadConfig(edited(SWAPS_LIVE));
  assert.deepEqual({ ...swaps.live }, { swapsAllowed: true, fundingAllowed: false });
  assert.deepEqual({ ...swaps.burn }, { bps: 100, liveAllowed: true, everySec: 60 }, 'live burns go on with live swaps');
  const first = loadWallets(swaps);
  assert.equal(first.trading.address, new Wallet(TRADING_KEY).address, 'live swaps read the bot wallet\'s key');
  assert.equal(first.fee, null, 'the fee key waits for live funding');

  const all = loadConfig(edited(ALL_LIVE));
  assert.deepEqual({ ...all.live }, { swapsAllowed: true, fundingAllowed: true });
  assert.equal(all.burn.liveAllowed, true);
  // The loader refuses live recipient funding without its cap and OWNER_ADDRESS: both are there.
  like(all.funding, { mode: 'recipient', aiPct: 80, aiMaxCapitalQuote: 21 });
  assert.equal(all.ownerAddress, OWNER.toLowerCase());
  const both = loadWallets(all);
  assert.equal(both.trading.address, new Wallet(TRADING_KEY).address);
  assert.equal(both.fee.address, new Wallet(FEE_KEY).address, 'live funding also reads the fee wallet\'s key');
});

test('a placeholder left in an address, a number, a URL or a key stops the start, naming the setting', () => {
  const raw = template();
  const filled = fill(raw);
  const held = Object.keys(raw).filter((k) => HAS_PLACEHOLDER.test(raw[k]));
  assert.deepEqual(held.filter((k) => FREE_TEXT.includes(k)).sort(), [...FREE_TEXT].sort(), 'the free-text placeholders');
  assert.deepEqual(held.filter((k) => KEYS.includes(k)).sort(), [...KEYS].sort(), 'the key placeholders');
  const checked = held.filter((k) => !FREE_TEXT.includes(k) && !KEYS.includes(k)).sort();
  assert.deepEqual(checked, [
    'AGENT_NAME', 'API_TRUST_PROXY', 'MONTRA_RPC_URL', 'OPERATOR_API_KEY', 'PUBLIC_RATE_PER_MIN', 'READ_RPC_URL', 'SSE_MAX_PER_IP',
    'SSE_MAX_STREAMS', 'TOKEN',
  ], 'the placeholders the config loader checks');
  for (const k of checked) {
    assert.throws(() => loadConfig({ ...filled, [k]: raw[k] }), (e) => e instanceof ConfigError && e.envName === k, k);
  }
  // A key is read once a live switch needs it: a placeholder left in one stops that start, naming it.
  for (const k of KEYS) {
    assert.throws(() => loadWallets(loadConfig({ ...filled, ...ALL_LIVE, [k]: raw[k] })), new RegExp(`^Error: ${k}: not a valid private key$`), k);
  }
  assert.throws(() => loadConfig(raw), ConfigError, 'the template as it ships never starts');
});

test('the fee route is the owner wallet alone: no splitter, no keystore, the owner listed, every live switch off', () => {
  // A keystore wins over a raw key (src/wallets.js), so none may be set, not even commented out.
  const text = read(TEMPLATE);
  for (const k of ['SPLITTER', 'TRADING_KEYSTORE', 'KEYSTORE_PASSPHRASE', 'FEE_KEYSTORE']) {
    assert.doesNotMatch(text, new RegExp(`^\\s*#?\\s*${k}\\s*=`, 'm'), `no ${k} line`);
  }
  const env = template();
  assert.equal(env.FUNDING_MODE, 'recipient');
  assert.equal(env.OWNER_ADDRESS, OWNER, 'OWNER_ADDRESS is the owner wallet');
  assert.equal(env.EXCLUDED_WALLETS, OWNER, 'listed here as well, though the loader also folds OWNER_ADDRESS in');
  for (const k of ['LIVE_SWAPS_ALLOWED', 'LIVE_FUNDING_ALLOWED', 'LIVE_BURNS_ALLOWED']) assert.equal(env[k], 'false', `${k} starts off`);
});

test('each setting has its own comment line above it, and none is set twice', () => {
  const lines = read(TEMPLATE).split(/\r?\n/);
  const seen = new Set();
  lines.forEach((line, i) => {
    const m = line.match(/^([A-Z][A-Z0-9_]*)=/);
    if (!m) {
      assert.ok(line === '' || line.startsWith('#'), `line ${i + 1} is not a setting, a comment or blank: "${line}"`);
      return;
    }
    assert.ok(!seen.has(m[1]), `${m[1]} is set twice`);
    seen.add(m[1]);
    assert.match(lines[i - 1] || '', /^# \S/, `${m[1]} has no comment line above it`);
  });
  assert.ok(seen.size >= 40, 'the scan found the settings');
  assert.deepEqual([...seen].sort(), Object.keys(template()).sort(), 'dotenv reads the same settings');
});

test('every setting in the template is one ELYMM reads: a misspelt name would silently take the default', () => {
  const known = new Set(Object.keys(dotenv.parse(read('.env.example'))));
  for (const k of Object.keys(template())) assert.ok(known.has(k), `${k} is not a setting .env.example lists`);
});

test('no secret is in the template: each one is a placeholder, and there is no raw key', () => {
  const env = template();
  for (const k of SECRETS) assert.match(env[k], /^<[A-Z_]+>$/, `${k} must be a placeholder`);
  assert.doesNotMatch(read(TEMPLATE), /[0-9a-fA-F]{64}/, 'no 64-hex-digit value (a private key) anywhere');
});

// The runbook, and its bash blocks in order, each as its lines, trimmed.
const runbook = () => read(RUNBOOK).replace(/\r\n/g, '\n');
const bashBlocks = (text) => [...text.matchAll(/^[ \t]*```bash\n([\s\S]*?)^[ \t]*```[ \t]*$/gm)]
  .map((m) => m[1].split('\n').map((l) => l.trim()).filter(Boolean));
// The runbook from the line that starts with `from` to the next line that starts with `to`.
function partOf(text, from, to) {
  const start = text.indexOf(`\n${from}`);
  assert.ok(start >= 0, `the runbook has a line "${from}"`);
  const end = text.indexOf(`\n${to}`, start + 1);
  assert.ok(end > start, `the runbook has a line "${to}" after "${from}"`);
  return text.slice(start, end);
}
const SSH_URL = 'git@github.com:blockfile/EYLMM.git';
const HTTPS_URL = 'https://github.com/blockfile/EYLMM.git';

test('the runbook clones feat/launch-day into elymm-launch, over SSH for a private repository', () => {
  const blocks = bashBlocks(runbook());
  const isClone = (l) => /^git clone\b/.test(l);
  const urls = blocks.flat().filter(isClone).map((l) => {
    // DEPLOY.md's own clone line is the other instance's: its branch, its folder.
    const m = l.match(/^git clone -b feat\/launch-day (\S+) elymm-launch$/);
    assert.ok(m, `"${l}": the launch-day branch, into elymm-launch`);
    return m[1];
  });
  assert.ok(urls.length > 0, 'the runbook clones the code');
  for (const u of urls) assert.ok([SSH_URL, HTTPS_URL].includes(u), `${u} is not the ELYMM repository`);
  // A deploy key (DEPLOY.md step 5) works only over SSH. Over HTTPS a private repository asks for a
  // GitHub login, and the key does not help there.
  assert.ok(urls.includes(SSH_URL), 'a private repository is cloned over SSH');
  for (const b of blocks) assert.ok(b.filter(isClone).length <= 1, 'each clone has its own block: copying one never runs the other');
});

test('each live switch the runbook sends is read back applied before the next read', () => {
  // The API only queues a command (202, pending). The agent applies it at the start of its next tick
  // (src/agent/tick.js), and a tick already past that runs on with the old switches: a fee claim, a
  // trade or a burn may still start. A read made before the command shows applied can miss it.
  let sent = 0;
  for (const block of bashBlocks(runbook())) {
    const calls = block.filter((l) => l.includes('"$API/api/'));
    calls.forEach((l, i) => {
      if (!/-X POST\b/.test(l) || !l.includes('"$API/api/operator/live"')) return;
      sent += 1;
      const next = calls[i + 1] || '(none)';
      assert.ok(next.includes('"$API/api/operator/commands?limit=1"'), `after "${l}", the next call must read the command back, not "${next}"`);
    });
  }
  assert.ok(sent >= 5, 'the scan found the switches: swaps on, fee claims on, off and on again by hand, and back to paper');
});

test('back to paper (step 12) never waits on paper for a live burn: one goes only live', () => {
  // src/burn/step.js sends a burn only in live mode, with no pause or kill. With the swaps switch off,
  // the agent is on paper: what is owed stays owed, and a burn on its way is settled only at a start.
  const step = partOf(runbook(), '12. **Back to paper.**', '13. ');
  assert.doesNotMatch(step, /try again later/i, 'later is no different: on paper nothing burns');
  assert.match(step, /nothing burns on paper, or under a pause or a kill/i, 'step 12 says what holds the owed');
  assert.match(step, /only once live swaps are on again, with the owner's OK/, 'and what burns it');
  assert.match(step, /read only when the agent starts/, 'and what settles a burn on its way');
  // The off switch read back applied, then the burns, and only then .env to paper.
  const lines = bashBlocks(step).flat();
  const first = (s) => lines.findIndex((l) => l.includes(s));
  const [back, burns, paper] = [first('/api/operator/commands?limit=1'), first('/api/burns?mode=live'), first('LIVE_SWAPS_ALLOWED=false')];
  assert.ok(back >= 0 && back < burns && burns < paper, 'the switch read back, then the burns, then .env');
});
