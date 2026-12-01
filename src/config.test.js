'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig, redactUrl } = require('./config');

const TOKEN = '0x7a11000000000000000000000000000000007a11';
const OWNER = '0x00000000000000000000000000000000000000AA';
const SPLITTER = '0x00000000000000000000000000000000000000bb';
const BASE = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN, PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5' };
const load = (over = {}) => loadConfig({ ...BASE, ...over });
const throwsFor = (over, re) => assert.throws(() => load(over), re);

test('the minimal env gives every default of the shared config shape', () => {
  const c = load();
  assert.equal(c.mongoUri, 'mongodb://127.0.0.1:27017');
  assert.equal(c.mongoDb, 'elymm');
  assert.equal(c.token, TOKEN.toLowerCase());
  assert.equal(c.montraRpcUrl, 'https://rpc.montramarkets.xyz');
  assert.equal(c.readRpcUrl, c.montraRpcUrl);
  assert.equal(c.registry, '0xf1e2fa75422f889e565f3142bdbf60b28dce2aa7');
  assert.equal(c.chainId, 99901);
  assert.equal(c.anthropicApiKey, null);
  assert.equal(c.tickMs, 5000);
  assert.equal(c.depthEveryTicks, 6);
  assert.deepEqual(c.paper, { startQuote: '1000', startToken: '0', latencySec: 3 });
  assert.deepEqual(c.live, { swapsAllowed: false, fundingAllowed: false });
  assert.deepEqual({ ...c.keys }, { tradingKeystore: null, tradingPrivateKey: null, feeKeystore: null, feePrivateKey: null, keystorePassphrase: null });
  assert.equal(c.ownerAddress, null);
  assert.deepEqual(c.funding, { mode: 'off', aiPct: 100, everyMin: 60, minClaim: '0', aiMaxCapitalQuote: null, splitter: null });
  assert.deepEqual(c.gas, { reserveHype: 50000000000000000n, topupHype: 200000000000000000n, topupMaxQuote: null, route: null });
  assert.equal(c.approveUnlimited, false);
  assert.deepEqual(c.engine, { refHalflifeMin: 30, edgeBps: 50, targetTokenPct: 50, minTradeQuote: '5', slippageBps: 50, deadlineSec: 60 });
  assert.deepEqual(c.limits, {
    maxTradePct: 5, maxTradeQuote: null, maxImpactBps: 100, maxWindowMoveBps: 300, maxVolumeSharePct: 20,
    maxNetBuyPct24h: 20, oppositeSideGapSec: 600, minTradeGapSec: 60, maxTradesPerHour: 20, maxDailyLossPct: 5, maxDrawdownPct: 15,
  });
  assert.deepEqual(c.ceilings, { maxTradePct: 10, maxImpactBps: 200, maxVolumeSharePct: 40, maxNetBuyPct24h: 40, maxDailyLossPct: 10, maxDrawdownPct: 25 });
  assert.deepEqual(c.intel, {
    model: 'claude-opus-5-5', everyMin: 10, minGapSec: 120, minConfidence: 0.5, timeoutMs: 60000,
    dailyBudgetUsd: 10, priceInPerMtok: 4, priceOutPerMtok: 20, volHigh: 0.03, thinImpactBps: 100, trendPct: 10,
  });
  assert.deepEqual(c.api, { port: 3200, corsOrigins: [], operatorApiKey: null, publicRatePerMin: 120, sseMaxPerIp: 5, sseMaxStreams: 200 });
  assert.deepEqual(c.send, { perMin: 9, gapMs: 6500, approvalsPerMin: 4, transfersPerMin: 9, receiptPollMs: 750, receiptTimeoutMs: 180000 });
});

test('MONGODB_URI, TOKEN, PAPER_START_QUOTE and MIN_TRADE_QUOTE are required', () => {
  for (const name of ['MONGODB_URI', 'TOKEN', 'PAPER_START_QUOTE', 'MIN_TRADE_QUOTE']) {
    const env = { ...BASE };
    delete env[name];
    assert.throws(() => loadConfig(env), new RegExp(`^ConfigError: ${name}: required$`), name);
    assert.throws(() => loadConfig({ ...env, [name]: '   ' }), new RegExp(`^ConfigError: ${name}: required$`), `${name} blank`);
  }
});

test('each env name sets its leaf', () => {
  const c = load({
    MONGODB_DB: 'elymm_x', MONTRA_RPC_URL: 'https://rpc.example/', READ_RPC_URL: 'https://read.example', REGISTRY: SPLITTER,
    ANTHROPIC_API_KEY: 'sk-test', TICK_MS: '7000', DEPTH_EVERY_TICKS: '3',
    PAPER_START_TOKEN: '12.5', PAPER_LATENCY_SEC: '4', LIVE_SWAPS_ALLOWED: 'true', LIVE_FUNDING_ALLOWED: 'yes',
    OWNER_ADDRESS: OWNER, FUNDING_MODE: 'Splitter', SPLITTER, FUNDING_AI_PCT: '80', FUNDING_EVERY_MIN: '30',
    FUNDING_MIN_CLAIM: '1.5', AI_MAX_CAPITAL_QUOTE: '5000', GAS_RESERVE_HYPE: '0.1', GAS_TOPUP_HYPE: '1', GAS_TOPUP_MAX_QUOTE: '2.5', APPROVE_UNLIMITED: 'on',
    REF_HALFLIFE_MIN: '15', EDGE_BPS: '25', TARGET_TOKEN_PCT: '40', SLIPPAGE_BPS: '75', DEADLINE_SEC: '90',
    MAX_TRADE_PCT: '4', MAX_TRADE_QUOTE: '250', MAX_IMPACT_BPS: '80', MAX_WINDOW_MOVE_BPS: '200', MAX_VOLUME_SHARE_PCT: '10',
    MAX_NET_BUY_PCT_24H: '15', OPPOSITE_SIDE_GAP_SEC: '900', MIN_TRADE_GAP_SEC: '120', MAX_TRADES_PER_HOUR: '6',
    MAX_DAILY_LOSS_PCT: '3', MAX_DRAWDOWN_PCT: '10', HARD_MAX_TRADE_PCT: '8', HARD_MAX_IMPACT_BPS: '150',
    HARD_MAX_VOLUME_SHARE_PCT: '30', HARD_MAX_NET_BUY_PCT_24H: '30', HARD_MAX_DAILY_LOSS_PCT: '6', HARD_MAX_DRAWDOWN_PCT: '20',
    INTEL_MODEL: 'claude-test', INTEL_EVERY_MIN: '5', INTEL_MIN_GAP_SEC: '60', INTEL_MIN_CONFIDENCE: '0.7', INTEL_TIMEOUT_MS: '30000',
    INTEL_DAILY_BUDGET_USD: '2.5', INTEL_PRICE_IN_PER_MTOK: '3', INTEL_PRICE_OUT_PER_MTOK: '15', VOL_HIGH: '0.05',
    THIN_IMPACT_BPS: '150', TREND_PCT: '8', PORT: '8080', CORS_ORIGINS: 'https://a.example, https://b.example,',
    OPERATOR_API_KEY: 'op-key-0123456789abcdefghij', PUBLIC_RATE_PER_MIN: '60', SSE_MAX_PER_IP: '3', SSE_MAX_STREAMS: '50', SEND_PER_MIN: '8', SEND_GAP_MS: '7000', APPROVALS_PER_MIN: '3',
    TRANSFERS_PER_MIN: '5', RECEIPT_POLL_MS: '500', RECEIPT_TIMEOUT_MS: '120000',
  });
  assert.equal(c.mongoDb, 'elymm_x');
  assert.equal(c.montraRpcUrl, 'https://rpc.example');
  assert.equal(c.readRpcUrl, 'https://read.example');
  assert.equal(c.registry, SPLITTER.toLowerCase());
  assert.equal(c.anthropicApiKey, 'sk-test');
  assert.equal(c.tickMs, 7000);
  assert.equal(c.depthEveryTicks, 3);
  assert.deepEqual(c.paper, { startQuote: '1000', startToken: '12.5', latencySec: 4 });
  assert.deepEqual(c.live, { swapsAllowed: true, fundingAllowed: true });
  assert.equal(c.ownerAddress, OWNER.toLowerCase());
  assert.deepEqual(c.funding, { mode: 'splitter', aiPct: 80, everyMin: 30, minClaim: '1.5', aiMaxCapitalQuote: 5000, splitter: SPLITTER.toLowerCase() });
  assert.equal(c.gas.reserveHype, 100000000000000000n);
  assert.equal(c.gas.topupHype, 1000000000000000000n);
  assert.equal(c.gas.topupMaxQuote, 2.5);
  assert.equal(c.approveUnlimited, true);
  assert.deepEqual(c.engine, { refHalflifeMin: 15, edgeBps: 25, targetTokenPct: 40, minTradeQuote: '5', slippageBps: 75, deadlineSec: 90 });
  assert.deepEqual(c.limits, {
    maxTradePct: 4, maxTradeQuote: 250, maxImpactBps: 80, maxWindowMoveBps: 200, maxVolumeSharePct: 10,
    maxNetBuyPct24h: 15, oppositeSideGapSec: 900, minTradeGapSec: 120, maxTradesPerHour: 6, maxDailyLossPct: 3, maxDrawdownPct: 10,
  });
  assert.deepEqual(c.ceilings, { maxTradePct: 8, maxImpactBps: 150, maxVolumeSharePct: 30, maxNetBuyPct24h: 30, maxDailyLossPct: 6, maxDrawdownPct: 20 });
  assert.deepEqual(c.intel, {
    model: 'claude-test', everyMin: 5, minGapSec: 60, minConfidence: 0.7, timeoutMs: 30000,
    dailyBudgetUsd: 2.5, priceInPerMtok: 3, priceOutPerMtok: 15, volHigh: 0.05, thinImpactBps: 150, trendPct: 8,
  });
  assert.deepEqual(c.api, { port: 8080, corsOrigins: ['https://a.example', 'https://b.example'], operatorApiKey: 'op-key-0123456789abcdefghij', publicRatePerMin: 60, sseMaxPerIp: 3, sseMaxStreams: 50 });
  assert.deepEqual(c.send, { perMin: 8, gapMs: 7000, approvalsPerMin: 3, transfersPerMin: 5, receiptPollMs: 500, receiptTimeoutMs: 120000 });
});

test('a malformed number, bool, address, amount, URL or enum throws with its env name', () => {
  throwsFor({ TICK_MS: '5s' }, /^ConfigError: TICK_MS: not a number: "5s"$/);
  throwsFor({ GAS_TOPUP_MAX_QUOTE: '0' }, /^ConfigError: GAS_TOPUP_MAX_QUOTE: must be above 0/);
  throwsFor({ MAX_TRADE_PCT: '1e1' }, /^ConfigError: MAX_TRADE_PCT: not a number/);
  throwsFor({ DEPTH_EVERY_TICKS: '2.5' }, /^ConfigError: DEPTH_EVERY_TICKS: must be a whole number/);
  throwsFor({ MAX_IMPACT_BPS: '0' }, /^ConfigError: MAX_IMPACT_BPS: must be above 0/);
  throwsFor({ INTEL_MIN_CONFIDENCE: '1.5' }, /^ConfigError: INTEL_MIN_CONFIDENCE: must be between 0 and 1/);
  throwsFor({ LIVE_SWAPS_ALLOWED: 'ture' }, /^ConfigError: LIVE_SWAPS_ALLOWED: must be true or false, got "ture"$/);
  throwsFor({ TOKEN: '0x123' }, /^ConfigError: TOKEN: not an address/);
  throwsFor({ TOKEN: '0x7A11000000000000000000000000000000007a11' }, /^ConfigError: TOKEN: not an address/); // bad checksum
  throwsFor({ OWNER_ADDRESS: '0x0000000000000000000000000000000000000000' }, /^ConfigError: OWNER_ADDRESS: must not be the zero address$/);
  throwsFor({ PAPER_START_QUOTE: 'abc' }, /^ConfigError: PAPER_START_QUOTE: not a decimal amount/);
  throwsFor({ PAPER_START_QUOTE: '-5' }, /^ConfigError: PAPER_START_QUOTE: not a decimal amount/);
  throwsFor({ MIN_TRADE_QUOTE: '0' }, /^ConfigError: MIN_TRADE_QUOTE: must be above 0/);
  throwsFor({ GAS_RESERVE_HYPE: '0.1234567890123456789' }, /^ConfigError: GAS_RESERVE_HYPE: more than 18 decimals/);
  throwsFor({ READ_RPC_URL: 'ftp://x' }, /^ConfigError: READ_RPC_URL: not an http\(s\) URL/);
  throwsFor({ FUNDING_MODE: 'auto' }, /^ConfigError: FUNDING_MODE: must be one of off \| splitter \| recipient, got "auto"$/);
  throwsFor({ PORT: '70000' }, /^ConfigError: PORT: must be between 1 and 65535/);
});

test('item 7: SSE_MAX_PER_IP and SSE_MAX_STREAMS are whole numbers of at least 1', () => {
  throwsFor({ SSE_MAX_PER_IP: '0' }, /^ConfigError: SSE_MAX_PER_IP: must be at least 1, got 0$/);
  throwsFor({ SSE_MAX_STREAMS: '2.5' }, /^ConfigError: SSE_MAX_STREAMS: must be a whole number/);
  throwsFor({ SSE_MAX_STREAMS: 'many' }, /^ConfigError: SSE_MAX_STREAMS: not a number/);
});

test('item 10: a bad RPC URL is echoed as its scheme and host only: never its path, query or userinfo', () => {
  const secret = 'ftp://user:pa55word@node.example:8545/v2/KEY123abc?apikey=s3cret#frag';
  assert.throws(() => load({ READ_RPC_URL: secret }), (err) => {
    assert.equal(err.message, 'READ_RPC_URL: not an http(s) URL: "ftp://node.example:8545"');
    return true;
  });
  // Not parseable at all (a space in the host): nothing of it is echoed.
  assert.throws(() => load({ MONTRA_RPC_URL: 'https://node example/KEY123' }), (err) => {
    assert.equal(err.message, 'MONTRA_RPC_URL: not an http(s) URL: "[not a URL]"');
    assert.doesNotMatch(err.message, /KEY|123/);
    return true;
  });
  assert.throws(() => load({ READ_RPC_URL: 'node.example/KEY123' }), (err) => !/KEY123/.test(err.message));
  assert.equal(redactUrl('https://user:pw@node.example/v2/KEY?apikey=x'), 'https://node.example');
  assert.equal(redactUrl('not a url'), '[not a URL]');
});

test('item 15: OPERATOR_API_KEY, when set, must be at least 24 characters; the error names the variable and never echoes the key', () => {
  assert.throws(() => load({ OPERATOR_API_KEY: 'short-key-1234567890123' }), (err) => {
    assert.equal(err.message, 'OPERATOR_API_KEY: must be at least 24 characters (got 23)');
    assert.doesNotMatch(err.message, /short-key/);
    return true;
  });
  assert.equal(load({ OPERATOR_API_KEY: 'x'.repeat(24) }).api.operatorApiKey, 'x'.repeat(24));
  assert.equal(load({ OPERATOR_API_KEY: '' }).api.operatorApiKey, null, 'blank: operator routes off');
});

test('funding rules: splitter needs SPLITTER; live funding needs the cap, and the owner for a split or recipient mode', () => {
  throwsFor({ FUNDING_MODE: 'splitter' }, /^ConfigError: SPLITTER: required when FUNDING_MODE=splitter$/);
  // Funding not allowed live: no cap or owner needed.
  assert.equal(load({ FUNDING_MODE: 'recipient' }).funding.mode, 'recipient');
  throwsFor({ FUNDING_MODE: 'recipient', LIVE_FUNDING_ALLOWED: 'true' }, /^ConfigError: AI_MAX_CAPITAL_QUOTE: required/);
  throwsFor({ FUNDING_MODE: 'recipient', LIVE_FUNDING_ALLOWED: 'true', AI_MAX_CAPITAL_QUOTE: '100' }, /^ConfigError: OWNER_ADDRESS: required/);
  throwsFor({ FUNDING_MODE: 'splitter', SPLITTER, LIVE_FUNDING_ALLOWED: 'true', AI_MAX_CAPITAL_QUOTE: '100', FUNDING_AI_PCT: '90' }, /^ConfigError: OWNER_ADDRESS: required/);
  const ok = load({ FUNDING_MODE: 'splitter', SPLITTER, LIVE_FUNDING_ALLOWED: 'true', AI_MAX_CAPITAL_QUOTE: '100' });
  assert.equal(ok.funding.aiMaxCapitalQuote, 100);
  assert.equal(load({ FUNDING_MODE: 'recipient', LIVE_FUNDING_ALLOWED: 'true', AI_MAX_CAPITAL_QUOTE: '100', OWNER_ADDRESS: OWNER }).ownerAddress, OWNER.toLowerCase());
  // Live funding with funding off needs nothing.
  assert.equal(load({ LIVE_FUNDING_ALLOWED: 'true' }).live.fundingAllowed, true);
});

test('every limit must be at most its ceiling, and the opposite-side gap at least 600 s', () => {
  throwsFor({ MAX_TRADE_PCT: '11' }, /^ConfigError: MAX_TRADE_PCT: 11 is above its ceiling HARD_MAX_TRADE_PCT=10$/);
  throwsFor({ MAX_IMPACT_BPS: '201' }, /^ConfigError: MAX_IMPACT_BPS: 201 is above its ceiling HARD_MAX_IMPACT_BPS=200$/);
  throwsFor({ MAX_VOLUME_SHARE_PCT: '41' }, /^ConfigError: MAX_VOLUME_SHARE_PCT: .*HARD_MAX_VOLUME_SHARE_PCT=40$/);
  throwsFor({ MAX_NET_BUY_PCT_24H: '41' }, /^ConfigError: MAX_NET_BUY_PCT_24H: .*HARD_MAX_NET_BUY_PCT_24H=40$/);
  throwsFor({ MAX_DAILY_LOSS_PCT: '11' }, /^ConfigError: MAX_DAILY_LOSS_PCT: .*HARD_MAX_DAILY_LOSS_PCT=10$/);
  throwsFor({ MAX_DRAWDOWN_PCT: '26' }, /^ConfigError: MAX_DRAWDOWN_PCT: .*HARD_MAX_DRAWDOWN_PCT=25$/);
  throwsFor({ HARD_MAX_TRADE_PCT: '4' }, /^ConfigError: MAX_TRADE_PCT: 5 is above its ceiling HARD_MAX_TRADE_PCT=4$/);
  assert.equal(load({ MAX_TRADE_PCT: '12', HARD_MAX_TRADE_PCT: '15' }).limits.maxTradePct, 12);
  throwsFor({ OPPOSITE_SIDE_GAP_SEC: '599' }, /^ConfigError: OPPOSITE_SIDE_GAP_SEC: must be at least 600, got 599$/);
});

test('the config is deep-frozen and its keys are not enumerable', () => {
  const c = load({ TRADING_PRIVATE_KEY: ' 0xabc ', KEYSTORE_PASSPHRASE: ' pass phrase ' });
  assert.ok(Object.isFrozen(c) && Object.isFrozen(c.limits) && Object.isFrozen(c.api.corsOrigins) && Object.isFrozen(c.keys));
  assert.throws(() => { 'use strict'; c.limits.maxTradePct = 50; }, TypeError);
  assert.equal(c.keys.tradingPrivateKey, '0xabc');
  assert.equal(c.keys.keystorePassphrase, ' pass phrase ', 'a passphrase is kept exactly');
  assert.equal(Object.getOwnPropertyDescriptor(c, 'keys').enumerable, false);
  assert.ok(!Object.keys(c).includes('keys'));
  assert.equal({ ...c }.keys, undefined);
});

test('GAS_ROUTE is a JSON array of path keys', () => {
  const hop = { intermediateCurrency: '0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0', fee: 8388608, tickSpacing: 200, hooks: '0x6b1216A40B65c83e9c9e18a562C446697B8cf8EC' };
  const c = load({ GAS_ROUTE: JSON.stringify([hop, { intermediateCurrency: '0x0000000000000000000000000000000000000000', fee: 3000, tickSpacing: 60, hooks: '0x0000000000000000000000000000000000000000' }]) });
  assert.deepEqual(c.gas.route, [
    { intermediateCurrency: hop.intermediateCurrency.toLowerCase(), fee: 8388608, tickSpacing: 200, hooks: hop.hooks.toLowerCase(), hookData: '0x' },
    { intermediateCurrency: '0x0000000000000000000000000000000000000000', fee: 3000, tickSpacing: 60, hooks: '0x0000000000000000000000000000000000000000', hookData: '0x' },
  ]);
  throwsFor({ GAS_ROUTE: 'MONTRA>KNTQ>HYPE' }, /^ConfigError: GAS_ROUTE: not valid JSON$/);
  throwsFor({ GAS_ROUTE: '[]' }, /^ConfigError: GAS_ROUTE: must be a non-empty JSON array of hops$/);
  throwsFor({ GAS_ROUTE: JSON.stringify([{ ...hop, fee: 2 ** 24 }]) }, /^ConfigError: GAS_ROUTE: hop 0.fee must be a uint24$/);
  throwsFor({ GAS_ROUTE: JSON.stringify([{ ...hop, hooks: 'x' }]) }, /^ConfigError: GAS_ROUTE: hop 0.hooks is not an address$/);
});

test('loadConfig reads only the env it is given, never process.env', () => {
  const saved = process.env.MONGODB_URI;
  process.env.MONGODB_URI = 'mongodb://from-process-env';
  try {
    const env = { ...BASE };
    delete env.MONGODB_URI;
    assert.throws(() => loadConfig(env), /MONGODB_URI: required/);
  } finally {
    if (saved === undefined) delete process.env.MONGODB_URI; else process.env.MONGODB_URI = saved;
  }
});
