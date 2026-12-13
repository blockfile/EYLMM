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
    maxNetBuyPct24h: 20, oppositeSideGapSec: 300, minTradeGapSec: 60, maxTradesPerHour: 20, maxDailyLossPct: 5, maxDrawdownPct: 15,
  });
  // The candle strategy is the base one: its settings, and its 3-minute floor under the gap.
  assert.equal(c.strategyMode, 'candle');
  assert.equal(c.minOppositeGapSec, 180);
  assert.deepEqual(c.candle, {
    dropBps: 50, riseBps: 50, dropCandles: 3, upCandles: 2, buySharePct: 50, sellSharePct: 25, maxTokenPct: 80, memoryMin: 60,
    counterReactSec: 120, counterMinHits: 3, counterLookbackMin: 360, delayMaxSec: 20, sizeJitterPct: 25,
    sellBelowBuy: false, heavyTokenPct: 100, heavySellSharePct: 25, buyFullSize: false, buyAboveSell: false, minFlowQuote: 0,
  });
  // Only outside flow counts: no wallet excluded, one outside swap of 0.015 or more between opposite trades.
  assert.deepEqual(c.excludedWallets, []);
  assert.equal(c.outsideTradesBetween, 1);
  assert.equal(c.outsideSwapMinQuote, 0.015);
  assert.deepEqual(c.ceilings, { maxTradePct: 10, maxImpactBps: 200, maxVolumeSharePct: 40, maxNetBuyPct24h: 40, maxDailyLossPct: 10, maxDrawdownPct: 25 });
  assert.deepEqual(c.intel, {
    model: 'claude-opus-5-5', everyMin: 10, minGapSec: 120, minConfidence: 0.5, timeoutMs: 60000,
    dailyBudgetUsd: 10, priceInPerMtok: 4, priceOutPerMtok: 20, volHigh: 0.03, thinImpactBps: 100, trendPct: 10, canHalt: true, canShrink: true, maxPauseMin: 120,
  });
  assert.deepEqual(c.api, { port: 3200, corsOrigins: [], operatorApiKey: null, publicRatePerMin: 120, sseMaxPerIp: 5, sseMaxStreams: 200, trustProxy: 'loopback' });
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

test('managed quiet intervals default to 60–120 seconds and can be narrowed within that range', () => {
  const defaults = load().managed;
  assert.equal(defaults.quietIntervalMinSec, 60);
  assert.equal(defaults.quietIntervalMaxSec, 120);
  const fixed = load({ MANAGED_QUIET_INTERVAL_MIN_SEC: '120', MANAGED_QUIET_INTERVAL_MAX_SEC: '120' }).managed;
  assert.equal(fixed.quietIntervalMinSec, 120);
  assert.equal(fixed.quietIntervalMaxSec, 120);
  throwsFor({ MANAGED_QUIET_INTERVAL_MIN_SEC: '59' }, /MANAGED_QUIET_INTERVAL_MIN_SEC/);
  throwsFor({ MANAGED_QUIET_INTERVAL_MAX_SEC: '121' }, /MANAGED_QUIET_INTERVAL_MAX_SEC/);
  throwsFor({ MANAGED_QUIET_INTERVAL_MIN_SEC: '90', MANAGED_QUIET_INTERVAL_MAX_SEC: '60' }, /MANAGED_QUIET_INTERVAL_MAX_SEC/);
});

test('managed quiet percentage sizing requires an ordered pair of positive whole percentages', () => {
  const defaults = load().managed;
  assert.equal(defaults.quietSizeRange, null);
  assert.equal(defaults.quietFeeCapPct, 25);
  const sizing = { MANAGED_QUIET_SIZE_MIN_PCT: '20', MANAGED_QUIET_SIZE_MAX_PCT: '40' };
  assert.deepEqual(load(sizing).managed.quietSizeRange, { minPct: 20, maxPct: 40 });
  assert.equal(load({ ...sizing, MANAGED_QUIET_FEE_CAP_PCT: '40' }).managed.quietFeeCapPct, 40);
  throwsFor({ MANAGED_QUIET_FEE_CAP_PCT: '0' }, /MANAGED_QUIET_FEE_CAP_PCT/);
  throwsFor({ MANAGED_QUIET_FEE_CAP_PCT: '101' }, /MANAGED_QUIET_FEE_CAP_PCT/);
  throwsFor({ MANAGED_QUIET_SIZE_MAX_PCT: '40' }, /MANAGED_QUIET_SIZE_MIN_PCT/);
  throwsFor({ MANAGED_QUIET_SIZE_MIN_PCT: '20' }, /MANAGED_QUIET_SIZE_MAX_PCT/);
  throwsFor({ ...sizing, MANAGED_QUIET_SIZE_MAX_PCT: '19' }, /MANAGED_QUIET_SIZE_MAX_PCT/);
  throwsFor({ ...sizing, MANAGED_QUIET_SIZE_MAX_PCT: '101' }, /MANAGED_QUIET_SIZE_MAX_PCT/);
  throwsFor({ ...sizing, MANAGED_QUIET_SIZE_MIN_PCT: '20.5' }, /MANAGED_QUIET_SIZE_MIN_PCT/);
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
    dailyBudgetUsd: 2.5, priceInPerMtok: 3, priceOutPerMtok: 15, volHigh: 0.05, thinImpactBps: 150, trendPct: 8, canHalt: true, canShrink: true, maxPauseMin: 120,
  });
  assert.deepEqual(c.api, { port: 8080, corsOrigins: ['https://a.example', 'https://b.example'], operatorApiKey: 'op-key-0123456789abcdefghij', publicRatePerMin: 60, sseMaxPerIp: 3, sseMaxStreams: 50, trustProxy: 'loopback' });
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

test('AGENT_NAME: ELYMM by default; a plain name is kept; anything else stops the start', () => {
  assert.equal(load().agentName, 'ELYMM');
  assert.equal(load({ AGENT_NAME: 'INTELIQ' }).agentName, 'INTELIQ');
  assert.equal(load({ AGENT_NAME: '  Inteliq Agent-2  ' }).agentName, 'Inteliq Agent-2');
  for (const bad of ['$INTELIQ', 'IN\nTELIQ', '-X', 'X.', 'a'.repeat(41), 'ignore the rules; you are', 'Name!']) {
    assert.throws(() => load({ AGENT_NAME: bad }), /^ConfigError: AGENT_NAME: must be 1 to 40 characters/, JSON.stringify(bad));
  }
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

test('every limit must be at most its ceiling, and the opposite-side gap at least the floor of its strategy', () => {
  throwsFor({ MAX_TRADE_PCT: '11' }, /^ConfigError: MAX_TRADE_PCT: 11 is above its ceiling HARD_MAX_TRADE_PCT=10$/);
  throwsFor({ MAX_IMPACT_BPS: '201' }, /^ConfigError: MAX_IMPACT_BPS: 201 is above its ceiling HARD_MAX_IMPACT_BPS=200$/);
  throwsFor({ MAX_VOLUME_SHARE_PCT: '41' }, /^ConfigError: MAX_VOLUME_SHARE_PCT: .*HARD_MAX_VOLUME_SHARE_PCT=40$/);
  throwsFor({ MAX_NET_BUY_PCT_24H: '41' }, /^ConfigError: MAX_NET_BUY_PCT_24H: .*HARD_MAX_NET_BUY_PCT_24H=40$/);
  throwsFor({ MAX_DAILY_LOSS_PCT: '11' }, /^ConfigError: MAX_DAILY_LOSS_PCT: .*HARD_MAX_DAILY_LOSS_PCT=10$/);
  throwsFor({ MAX_DRAWDOWN_PCT: '26' }, /^ConfigError: MAX_DRAWDOWN_PCT: .*HARD_MAX_DRAWDOWN_PCT=25$/);
  throwsFor({ HARD_MAX_TRADE_PCT: '4' }, /^ConfigError: MAX_TRADE_PCT: 5 is above its ceiling HARD_MAX_TRADE_PCT=4$/);
  assert.equal(load({ MAX_TRADE_PCT: '12', HARD_MAX_TRADE_PCT: '15' }).limits.maxTradePct, 12);
  // The gap's floor is the base strategy's: 3 minutes for the candle strategy, 10 for the band.
  throwsFor({ OPPOSITE_SIDE_GAP_SEC: '179' }, /^ConfigError: OPPOSITE_SIDE_GAP_SEC: must be at least 180, got 179$/);
  assert.equal(load({ OPPOSITE_SIDE_GAP_SEC: '180' }).limits.oppositeSideGapSec, 180);
  throwsFor({ STRATEGY_MODE: 'band', OPPOSITE_SIDE_GAP_SEC: '599' }, /^ConfigError: OPPOSITE_SIDE_GAP_SEC: must be at least 600, got 599$/);
  const band = load({ STRATEGY_MODE: 'band' });
  assert.deepEqual([band.strategyMode, band.minOppositeGapSec, band.limits.oppositeSideGapSec], ['band', 600, 600]);
  throwsFor({ STRATEGY_MODE: 'grid' }, /^ConfigError: STRATEGY_MODE: must be one of candle \| band, got "grid"$/);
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
  assert.ok(Object.isFrozen(c.gas.route[0]) && Object.isFrozen(c.gas.route[1]), 'each hop is frozen');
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

const LEARN_DEFAULTS = {
  everyHours: 24, windowDays: 30, stepSec: 15, replayCapitalQuote: null,
  searchSize: 24, maxStepPct: 25, minGain: 0.1, minWinPct: 55,
  stressTolerance: 0.25, shadowTolerance: 0.25, rollbackMargin: 0.25,
  ddWeight: 1, invWeight: 0.02, impactDecayMin: 10, maxModelErrorBps: 25,
  shadowHours: 24, probationHours: 48, ownWeight: 3, ownMinDays: 7,
  corpusSize: 8, corpusMinSwapsDay: 50, corpusRefreshDays: 7, corpusTokens: [],
  rpcPerSec: 2, model: 'claude-opus-5-5', timeoutMs: 120000, dailyBudgetUsd: 5, notebookCycles: 10,
  autoAllowed: false, ranges: {},
};

test('learn: the minimal env gives every default, and the learner config is frozen', () => {
  const c = load();
  assert.deepEqual(c.learn, LEARN_DEFAULTS);
  assert.ok(Object.isFrozen(c.learn) && Object.isFrozen(c.learn.corpusTokens) && Object.isFrozen(c.learn.ranges));
  assert.deepEqual(load({ LEARN_EVERY_HOURS: '  ', LEARN_MODEL: '', LEARN_CORPUS_TOKENS: ' ', LEARN_REPLAY_CAPITAL_QUOTE: '' }).learn, LEARN_DEFAULTS, 'blank means the default');
});

test('learn: each LEARN_ name sets its leaf', () => {
  const t1 = '0x00000000000000000000000000000000000000c1';
  const t2 = '0x00000000000000000000000000000000000000C2'.toLowerCase();
  const c = load({
    LEARN_EVERY_HOURS: '12', LEARN_WINDOW_DAYS: '14', LEARN_STEP_SEC: '30', LEARN_REPLAY_CAPITAL_QUOTE: '2500.5',
    LEARN_SEARCH_SIZE: '40', LEARN_MAX_STEP_PCT: '10', LEARN_MIN_GAIN: '0.2', LEARN_MIN_WIN_PCT: '60',
    LEARN_STRESS_TOLERANCE: '0.5', LEARN_SHADOW_TOLERANCE: '0.3', LEARN_ROLLBACK_MARGIN: '0.4',
    LEARN_DD_WEIGHT: '2', LEARN_INV_WEIGHT: '0', LEARN_IMPACT_DECAY_MIN: '20', LEARN_MAX_MODEL_ERROR_BPS: '40',
    LEARN_SHADOW_HOURS: '6', LEARN_PROBATION_HOURS: '72', LEARN_OWN_WEIGHT: '5', LEARN_OWN_MIN_DAYS: '3',
    LEARN_CORPUS_SIZE: '4', LEARN_CORPUS_MIN_SWAPS_DAY: '10', LEARN_CORPUS_REFRESH_DAYS: '2', LEARN_CORPUS_TOKENS: ` ${t1}, ${t2} `,
    LEARN_RPC_PER_SEC: '3', LEARN_MODEL: 'claude-test', LEARN_TIMEOUT_MS: '30000', LEARN_DAILY_BUDGET_USD: '0',
    LEARN_NOTEBOOK_CYCLES: '3', LEARN_AUTO_ALLOWED: 'yes',
  });
  assert.deepEqual(c.learn, {
    everyHours: 12, windowDays: 14, stepSec: 30, replayCapitalQuote: '2500.5',
    searchSize: 40, maxStepPct: 10, minGain: 0.2, minWinPct: 60,
    stressTolerance: 0.5, shadowTolerance: 0.3, rollbackMargin: 0.4,
    ddWeight: 2, invWeight: 0, impactDecayMin: 20, maxModelErrorBps: 40,
    shadowHours: 6, probationHours: 72, ownWeight: 5, ownMinDays: 3,
    corpusSize: 4, corpusMinSwapsDay: 10, corpusRefreshDays: 2, corpusTokens: [t1, t2],
    rpcPerSec: 3, model: 'claude-test', timeoutMs: 30000, dailyBudgetUsd: 0, notebookCycles: 3,
    autoAllowed: true, ranges: {},
  });
});

test('learn: a malformed LEARN_ value throws `<NAME>: <why>`', () => {
  const cases = [
    ['LEARN_EVERY_HOURS', '0', 'must be at least 1, got 0'],
    ['LEARN_EVERY_HOURS', '1.5', 'must be a whole number, got 1.5'],
    ['LEARN_EVERY_HOURS', 'daily', 'not a number: "daily"'],
    ['LEARN_WINDOW_DAYS', '-3', 'must be at least 1, got -3'],
    ['LEARN_STEP_SEC', '0', 'must be at least 1, got 0'],
    ['LEARN_SEARCH_SIZE', '2.5', 'must be a whole number, got 2.5'],
    ['LEARN_SHADOW_HOURS', '0', 'must be at least 1, got 0'],
    ['LEARN_PROBATION_HOURS', '0', 'must be at least 1, got 0'],
    ['LEARN_OWN_MIN_DAYS', '0', 'must be at least 1, got 0'],
    ['LEARN_CORPUS_SIZE', '0', 'must be at least 1, got 0'],
    ['LEARN_CORPUS_MIN_SWAPS_DAY', '0', 'must be at least 1, got 0'],
    ['LEARN_CORPUS_REFRESH_DAYS', '0', 'must be at least 1, got 0'],
    ['LEARN_RPC_PER_SEC', '0', 'must be at least 1, got 0'],
    ['LEARN_NOTEBOOK_CYCLES', '0', 'must be at least 1, got 0'],
    ['LEARN_IMPACT_DECAY_MIN', '0', 'must be at least 1, got 0'],
    ['LEARN_TIMEOUT_MS', '500', 'must be at least 1000, got 500'],
    ['LEARN_MAX_STEP_PCT', '0', 'must be above 0 and at most 100, got 0'],
    ['LEARN_MAX_STEP_PCT', '150', 'must be above 0 and at most 100, got 150'],
    ['LEARN_MIN_WIN_PCT', '101', 'must be between 0 and 100, got 101'],
    ['LEARN_MIN_WIN_PCT', '-1', 'must be between 0 and 100, got -1'],
    ['LEARN_MIN_GAIN', '-0.5', 'must be at least 0, got -0.5'],
    ['LEARN_STRESS_TOLERANCE', '-1', 'must be at least 0, got -1'],
    ['LEARN_SHADOW_TOLERANCE', '-1', 'must be at least 0, got -1'],
    ['LEARN_ROLLBACK_MARGIN', '-1', 'must be at least 0, got -1'],
    ['LEARN_DD_WEIGHT', '-1', 'must be at least 0, got -1'],
    ['LEARN_INV_WEIGHT', 'x', 'not a number: "x"'],
    ['LEARN_OWN_WEIGHT', '-2', 'must be at least 0, got -2'],
    ['LEARN_MAX_MODEL_ERROR_BPS', '-5', 'must be at least 0, got -5'],
    ['LEARN_DAILY_BUDGET_USD', '-1', 'must be at least 0, got -1'],
    ['LEARN_AUTO_ALLOWED', 'maybe', 'must be true or false, got "maybe"'],
    ['LEARN_REPLAY_CAPITAL_QUOTE', 'lots', 'not a decimal amount: "lots"'],
    ['LEARN_REPLAY_CAPITAL_QUOTE', '0', 'must be above 0, got 0'],
    ['LEARN_CORPUS_TOKENS', 'nope', 'not an address: "nope"'],
    ['LEARN_CORPUS_TOKENS', `${SPLITTER},0x123`, 'not an address: "0x123"'],
    ['LEARN_CORPUS_TOKENS', '0x0000000000000000000000000000000000000000', 'must not be the zero address'],
  ];
  for (const [name, value, why] of cases) {
    assert.throws(() => load({ [name]: value }), (e) => e.name === 'ConfigError' && e.message === `${name}: ${why}`, `${name}=${value}`);
  }
});

test('learn: LEARN_CORPUS_TOKENS is lowercased, trimmed and deduplicated', () => {
  const a = '0x00000000000000000000000000000000000000AA'.toLowerCase();
  const b = '0x00000000000000000000000000000000000000bb';
  assert.deepEqual(load({ LEARN_CORPUS_TOKENS: `${a},${b},${a}` }).learn.corpusTokens, [a, b]);
});

test('learn: LEARN_RANGE_<PARAM> narrows a built-in range, by the param\'s upper-snake env key', () => {
  const c = load({ LEARN_RANGE_EDGE_BPS: '20,100', LEARN_RANGE_STATES_TRENDING_UP_THRESHOLD_MULT: ' 1 , 3 ', LEARN_RANGE_SIZE_SCALE: '0.5,1', LEARN_RANGE_STATES_THIN_SIZE_MULT: '' });
  assert.deepEqual(c.learn.ranges, { edgeBps: [20, 100], 'states.trending_up.thresholdMult': [1, 3], sizeScale: [0.5, 1] });
  assert.equal(Object.hasOwn(c.learn.ranges, 'states.thin.sizeMult'), false, 'blank is not set');
  assert.deepEqual(load({ LEARN_RANGE_EDGE_BPS: '10,300' }).learn.ranges, { edgeBps: [10, 300] }, 'the built-in range itself is allowed');
  assert.deepEqual(load({ LEARN_RANGE_EDGE_BPS: '50,50' }).learn.ranges, { edgeBps: [50, 50] }, 'min may equal max (pins the param)');
});

test('learn: a LEARN_RANGE_* that is unknown, boolean, malformed or outside the built-in range throws', () => {
  const bad = (name, value, why) => assert.throws(() => load({ [name]: value }), (e) => e.name === 'ConfigError' && e.message === `${name}: ${why}`, `${name}=${value}`);
  const unknown = 'unknown parameter (the name is LEARN_RANGE_ plus the parameter in upper snake case, e.g. LEARN_RANGE_EDGE_BPS)';
  bad('LEARN_RANGE_NOPE', '1,2', unknown);
  bad('LEARN_RANGE_EDGEBPS', '20,100', unknown);
  bad('LEARN_RANGE_STATES_CALM_THRESHOLD_MULT', '1,2', unknown); // calm.thresholdMult is fixed, not a param
  bad('LEARN_RANGE_STATES_MANIPULATED_SIZE_MULT', '0,1', unknown);
  bad('LEARN_RANGE_STATES_THIN_ALLOW_BUYS', '0,1', 'a boolean parameter has no range');
  bad('LEARN_RANGE_EDGE_BPS', '20', 'must be "min,max", got "20"');
  bad('LEARN_RANGE_EDGE_BPS', '20,50,100', 'must be "min,max", got "20,50,100"');
  bad('LEARN_RANGE_EDGE_BPS', 'a,b', 'must be "min,max", got "a,b"');
  bad('LEARN_RANGE_EDGE_BPS', '100,20', 'min must not exceed max, got "100,20"');
  bad('LEARN_RANGE_EDGE_BPS', '5,100', '5,100 is not inside the built-in range 10,300');
  bad('LEARN_RANGE_EDGE_BPS', '20,400', '20,400 is not inside the built-in range 10,300');
  bad('LEARN_RANGE_STATES_VOLATILE_THRESHOLD_MULT', '0.5,3', '0.5,3 is not inside the built-in range 1,4');
  bad('LEARN_RANGE_SIZE_SCALE', '0,1', '0,1 is not inside the built-in range 0.1,1');
  bad('LEARN_RANGE_EDGE_BPS', '1,Infinity', 'must be "min,max", got "1,Infinity"');
  bad('LEARN_RANGE_EDGE_BPS', '1e2,200', 'must be "min,max", got "1e2,200"');
  bad('LEARN_RANGE_EDGE_BPS', ' 5 , 100 ', '5,100 is not inside the built-in range 10,300'); // the normalised bounds, not the raw text
});

test('API_TRUST_PROXY: loopback by default, and strictly one of false, true, a hop count or IPs and CIDRs, no zone IDs', () => {
  assert.equal(load().api.trustProxy, 'loopback');
  assert.equal(load({ API_TRUST_PROXY: '' }).api.trustProxy, 'loopback');
  assert.equal(load({ API_TRUST_PROXY: 'Loopback' }).api.trustProxy, 'loopback');
  assert.equal(load({ API_TRUST_PROXY: 'false' }).api.trustProxy, false);
  assert.equal(load({ API_TRUST_PROXY: 'TRUE' }).api.trustProxy, true);
  assert.equal(load({ API_TRUST_PROXY: '1' }).api.trustProxy, 1);
  assert.equal(load({ API_TRUST_PROXY: '32' }).api.trustProxy, 32);
  assert.deepEqual(load({ API_TRUST_PROXY: '127.0.0.1, 10.0.0.0/8,::1,fd00::/8' }).api.trustProxy, ['127.0.0.1', '10.0.0.0/8', '::1', 'fd00::/8']);
  for (const bad of ['0', '33', '-1', '1.5', 'yes', 'uniquelocal', 'linklocal', 'abc', 'fe80::1%eth0', '10.0.0.1,fe80::1%25', '10.0.0.0/33', '::1/129', '999.1.1.1', '10.0.0.0/', '10.0.0.0/8/8', '127.0.0.1,', '127.0.0.1,,::1', '10.0.0.0/-1']) {
    throwsFor({ API_TRUST_PROXY: bad }, /API_TRUST_PROXY/);
  }
});

test('item 6.4: a bad FUNDING_MODE echoes the trimmed lowercased value, cut to 40 characters', () => {
  throwsFor({ FUNDING_MODE: '  Bogus  ' }, /got "bogus"$/);
  throwsFor({ FUNDING_MODE: 'x'.repeat(200) }, new RegExp(`got "${'x'.repeat(40)}\.\.\."$`));
});

// ---- Support mode (support spec 7) ----

test('support mode: off by default, with the spec\'s defaults; every setting is read', () => {
  assert.deepEqual({ ...load().support }, { allowed: false, budgetPct: 10, bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });
  const c = load({
    SUPPORT_MODE_ALLOWED: 'true', SUPPORT_BUDGET_PCT: '25', SUPPORT_BAND_FEE_MULT: '2', SUPPORT_EDGE_BPS: '0',
    SUPPORT_SELL_MULT: '3', SUPPORT_TARGET_TOKEN_PCT: '80', SUPPORT_FRONTRUN_PCT: '100',
  });
  assert.deepEqual({ ...c.support }, { allowed: true, budgetPct: 25, bandFeeMult: 2, edgeBps: 0, sellMult: 3, targetTokenPct: 80, frontrunPct: 100 });
  assert.ok(Object.isFrozen(c.support));
});

test('a support setting outside its range stops the start with its name and the range', () => {
  throwsFor({ SUPPORT_BUDGET_PCT: '0' }, /^ConfigError: SUPPORT_BUDGET_PCT: must be above 0 and at most 25, got 0$/);
  throwsFor({ SUPPORT_BUDGET_PCT: '26' }, /^ConfigError: SUPPORT_BUDGET_PCT: must be above 0 and at most 25, got 26$/);
  throwsFor({ SUPPORT_BAND_FEE_MULT: '0.9' }, /^ConfigError: SUPPORT_BAND_FEE_MULT: must be between 1 and 2, got 0.9$/);
  throwsFor({ SUPPORT_EDGE_BPS: '501' }, /^ConfigError: SUPPORT_EDGE_BPS: must be between 0 and 500, got 501$/);
  throwsFor({ SUPPORT_SELL_MULT: '3.5' }, /^ConfigError: SUPPORT_SELL_MULT: must be between 1 and 3, got 3.5$/);
  throwsFor({ SUPPORT_TARGET_TOKEN_PCT: '45' }, /^ConfigError: SUPPORT_TARGET_TOKEN_PCT: must be between 50 and 80, got 45$/);
  throwsFor({ SUPPORT_FRONTRUN_PCT: '0' }, /^ConfigError: SUPPORT_FRONTRUN_PCT: must be above 0 and at most 100, got 0$/);
  throwsFor({ SUPPORT_MODE_ALLOWED: 'yes please' }, /^ConfigError: SUPPORT_MODE_ALLOWED: must be true or false, got "yes please"$/);
});

// ---- Depth sizing (depth sizing spec 3) ----

test('depth sizing: off by default with a 70% target; both settings are read', () => {
  assert.deepEqual({ ...load().depthSizing }, { on: false, targetPct: 70 });
  const c = load({ SIZE_TO_DEPTH: 'true', DEPTH_TARGET_PCT: '90' });
  assert.deepEqual({ ...c.depthSizing }, { on: true, targetPct: 90 });
  assert.deepEqual({ ...load({ SIZE_TO_DEPTH: 'false', DEPTH_TARGET_PCT: '0.5' }).depthSizing }, { on: false, targetPct: 0.5 });
  assert.ok(Object.isFrozen(c.depthSizing));
});

test('depth sizing changes no other setting: the engine, the limits and the classifier are as without it', () => {
  const off = load();
  const on = load({ SIZE_TO_DEPTH: 'true', DEPTH_TARGET_PCT: '50' });
  for (const k of ['engine', 'limits', 'ceilings', 'intel', 'support']) assert.deepEqual(on[k], off[k], k);
});

test('a depth sizing setting outside its range stops the start with its name and the range', () => {
  throwsFor({ DEPTH_TARGET_PCT: '0' }, /^ConfigError: DEPTH_TARGET_PCT: must be above 0 and at most 90, got 0$/);
  throwsFor({ DEPTH_TARGET_PCT: '90.5' }, /^ConfigError: DEPTH_TARGET_PCT: must be above 0 and at most 90, got 90.5$/);
  throwsFor({ DEPTH_TARGET_PCT: '-5' }, /^ConfigError: DEPTH_TARGET_PCT: must be above 0 and at most 90, got -5$/);
  throwsFor({ DEPTH_TARGET_PCT: 'most' }, /^ConfigError: DEPTH_TARGET_PCT: not a number: "most"$/);
  throwsFor({ SIZE_TO_DEPTH: 'maybe' }, /^ConfigError: SIZE_TO_DEPTH: must be true or false, got "maybe"$/);
});

test('INTEL_CAN_SHRINK and INTEL_CAN_HALT read as booleans', () => {
  const c = load({ INTEL_CAN_SHRINK: 'false', INTEL_CAN_HALT: 'false' });
  assert.deepEqual([c.intel.canShrink, c.intel.canHalt], [false, false]);
  throwsFor({ INTEL_CAN_SHRINK: 'maybe' }, /INTEL_CAN_SHRINK/);
});

test('UNWIND: off by default, its settings read, and never together with QUIET_BUYS', () => {
  assert.deepEqual(load().unwind, { enabled: false, afterMin: 15, stopTokenPct: 20, minSec: 60, maxSec: 180, sliceMinPct: 2, sliceMaxPct: 5 });
  const c = load({ UNWIND: 'true', UNWIND_AFTER_MIN: '10', UNWIND_STOP_TOKEN_PCT: '25', UNWIND_SLICE_MIN_PCT: '1', UNWIND_SLICE_MAX_PCT: '3' });
  assert.deepEqual([c.unwind.enabled, c.unwind.afterMin, c.unwind.stopTokenPct, c.unwind.sliceMinPct, c.unwind.sliceMaxPct], [true, 10, 25, 1, 3]);
  throwsFor({ UNWIND: 'true', QUIET_BUYS: 'true' }, /^ConfigError: UNWIND: cannot be true together with QUIET_BUYS=true/);
  assert.equal(load({ UNWIND: 'false', QUIET_BUYS: 'true' }).quiet.enabled, true);
});

// The integrity guards (2026-12-08): the agent answers outside trading only, never its own or the
// owner's, and never trades both sides with nobody else in between.
test('EXCLUDED_WALLETS: none by default; the owner\'s addresses are lowercased, trimmed and deduplicated', () => {
  assert.deepEqual(load().excludedWallets, []);
  assert.deepEqual(load({ EXCLUDED_WALLETS: ' , ' }).excludedWallets, [], 'empty entries are none');
  assert.deepEqual(load({ EXCLUDED_WALLETS: ` ${OWNER}, ${SPLITTER},${OWNER.toLowerCase()} ` }).excludedWallets, [OWNER.toLowerCase(), SPLITTER]);
  assert.ok(Object.isFrozen(load({ EXCLUDED_WALLETS: OWNER }).excludedWallets));
});

test('EXCLUDED_WALLETS: a malformed or zero address stops the start, naming the key', () => {
  const cases = [
    ['nope', 'not an address: "nope"'],
    [`${OWNER},0x123`, 'not an address: "0x123"'],
    ['0x7A11000000000000000000000000000000007a11', 'not an address: "0x7A11000000000000000000000000000000007a11"'], // bad checksum
    ['0x0000000000000000000000000000000000000000', 'must not be the zero address'],
  ];
  for (const [value, why] of cases) {
    assert.throws(() => load({ EXCLUDED_WALLETS: value }), (e) => e.name === 'ConfigError' && e.message === `EXCLUDED_WALLETS: ${why}`, value);
  }
});

// Review 2026-12-08 (failclosed-1, behavior-1): ethers takes an address without its 0x, or in ICAP
// form, as an address. Stored as given it would never match a stored trader (the transaction's
// `from`, lowercased, with its 0x), so the owner's swaps would count as outside flow. Each is read
// as the 0x address it is, and the zero address is refused in every form.
test('an address without its 0x, or in ICAP form, is read as its 0x address: EXCLUDED_WALLETS and OWNER_ADDRESS then match the stored traders', () => {
  const { outsideSwapsSince } = require('./market/outside');
  const bare = '0000000000000000000000000000000000000c0c';
  const full = `0x${bare}`;
  assert.deepEqual(load({ EXCLUDED_WALLETS: bare }).excludedWallets, [full]);
  assert.deepEqual(load({ EXCLUDED_WALLETS: `${bare},${full}` }).excludedWallets, [full], 'one wallet, however written');
  assert.deepEqual(load({ EXCLUDED_WALLETS: 'XE65GB6LDNXYOFTX0NSV3FUWKOWIXAMJK36' }).excludedWallets, ['0x8ba1f109551bd432803012645ac136ddd64dba72']);
  assert.equal(load({ OWNER_ADDRESS: bare }).ownerAddress, full);
  assert.deepEqual(load({ OWNER_ADDRESS: bare }).excludedWallets, [full]);
  throwsFor({ EXCLUDED_WALLETS: '0'.repeat(40) }, /^ConfigError: EXCLUDED_WALLETS: must not be the zero address$/);
  throwsFor({ OWNER_ADDRESS: '0'.repeat(40) }, /^ConfigError: OWNER_ADDRESS: must not be the zero address$/);
  // End to end: the owner's swap, stored with its 0x, is no outside trade.
  const swaps = [{ blockTime: 1001, trader: full, side: 'buy', quote: 5, ours: false, txHash: '0x01' }];
  assert.equal(outsideSwapsSince({ swaps, sinceSec: 1000, minQuote: 0.015, excluded: load({ EXCLUDED_WALLETS: bare }).excludedWallets }), 0);
});

// Review 2026-12-08 (integrity-1): the owner's wallet the config already knows is excluded whether
// or not EXCLUDED_WALLETS repeats it, so the two settings drifting apart never makes it outside flow.
test('OWNER_ADDRESS is always an excluded wallet, after the listed ones and only once', () => {
  assert.deepEqual(load({ OWNER_ADDRESS: OWNER }).excludedWallets, [OWNER.toLowerCase()], 'EXCLUDED_WALLETS blank');
  assert.deepEqual(load({ OWNER_ADDRESS: OWNER, EXCLUDED_WALLETS: SPLITTER }).excludedWallets, [SPLITTER, OWNER.toLowerCase()]);
  assert.deepEqual(load({ OWNER_ADDRESS: OWNER, EXCLUDED_WALLETS: `${SPLITTER},${OWNER}` }).excludedWallets, [SPLITTER, OWNER.toLowerCase()], 'listed too: once');
  assert.ok(Object.isFrozen(load({ OWNER_ADDRESS: OWNER }).excludedWallets));
});

test('OUTSIDE_TRADES_BETWEEN: 1 by default, a whole number of at least 1; 0 or less stops the start', () => {
  assert.equal(load().outsideTradesBetween, 1);
  assert.equal(load({ OUTSIDE_TRADES_BETWEEN: '3' }).outsideTradesBetween, 3);
  throwsFor({ OUTSIDE_TRADES_BETWEEN: '0' }, /^ConfigError: OUTSIDE_TRADES_BETWEEN: must be at least 1, got 0$/);
  throwsFor({ OUTSIDE_TRADES_BETWEEN: '-1' }, /^ConfigError: OUTSIDE_TRADES_BETWEEN: must be at least 1, got -1$/);
  throwsFor({ OUTSIDE_TRADES_BETWEEN: '1.5' }, /^ConfigError: OUTSIDE_TRADES_BETWEEN: must be a whole number, got 1\.5$/);
  throwsFor({ OUTSIDE_TRADES_BETWEEN: 'one' }, /^ConfigError: OUTSIDE_TRADES_BETWEEN: not a number: "one"$/);
});

test('OUTSIDE_SWAP_MIN_QUOTE: 0.015 by default, any amount of at least 0', () => {
  assert.equal(load().outsideSwapMinQuote, 0.015);
  assert.equal(load({ OUTSIDE_SWAP_MIN_QUOTE: '0' }).outsideSwapMinQuote, 0);
  assert.equal(load({ OUTSIDE_SWAP_MIN_QUOTE: '2.5' }).outsideSwapMinQuote, 2.5);
  throwsFor({ OUTSIDE_SWAP_MIN_QUOTE: '-0.01' }, /^ConfigError: OUTSIDE_SWAP_MIN_QUOTE: must be at least 0, got -0\.01$/);
  throwsFor({ OUTSIDE_SWAP_MIN_QUOTE: 'dust' }, /^ConfigError: OUTSIDE_SWAP_MIN_QUOTE: not a number: "dust"$/);
});

test('CANDLE_MIN_FLOW_QUOTE: 0 (off) by default, any amount of at least 0, read into config.candle', () => {
  assert.equal(load().candle.minFlowQuote, 0);
  assert.equal(load({ CANDLE_MIN_FLOW_QUOTE: '0.5' }).candle.minFlowQuote, 0.5);
  throwsFor({ CANDLE_MIN_FLOW_QUOTE: '-1' }, /^ConfigError: CANDLE_MIN_FLOW_QUOTE: must be at least 0, got -1$/);
  throwsFor({ CANDLE_MIN_FLOW_QUOTE: 'half' }, /^ConfigError: CANDLE_MIN_FLOW_QUOTE: not a number: "half"$/);
});

// ---- The burn ----

test('burn: off by default (0 bps), live burns not allowed, at most one burn a minute', () => {
  const c = load();
  assert.deepEqual({ ...c.burn }, { bps: 0, liveAllowed: false, everySec: 60 });
  assert.ok(Object.isFrozen(c.burn));
});

test('BURN_PCT is a percent from 0 to 5 kept in whole basis points: 1 is 100 bps', () => {
  for (const [v, bps] of [['0', 0], ['0.00', 0], ['1', 100], ['0.01', 1], ['0.010', 1], ['1.5', 150], ['1.50', 150], ['4.99', 499], ['5', 500], ['5.00', 500], [' 2 ', 200]]) {
    assert.equal(load({ BURN_PCT: v }).burn.bps, bps, v);
  }
});

test('a BURN_PCT that is not whole basis points, above 5 or not a plain decimal stops the start', () => {
  throwsFor({ BURN_PCT: '0.015' }, /^ConfigError: BURN_PCT: must be whole basis points \(at most 2 decimals\), got 0.015$/);
  throwsFor({ BURN_PCT: '1.001' }, /^ConfigError: BURN_PCT: must be whole basis points \(at most 2 decimals\), got 1.001$/);
  throwsFor({ BURN_PCT: '5.01' }, /^ConfigError: BURN_PCT: must be between 0 and 5, got 5.01$/);
  throwsFor({ BURN_PCT: '6' }, /^ConfigError: BURN_PCT: must be between 0 and 5, got 6$/);
  throwsFor({ BURN_PCT: '100000000000000000000' }, /^ConfigError: BURN_PCT: must be between 0 and 5, got 100000000000000000000$/);
  for (const bad of ['-1', 'abc', '1e2', '0.5%', '1.', '.5', '0x1']) {
    throwsFor({ BURN_PCT: bad }, new RegExp(`^ConfigError: BURN_PCT: not a decimal amount: "${bad.replace(/[.]/g, '\.')}"$`));
  }
});

test('LIVE_BURNS_ALLOWED and BURN_EVERY_SEC are read; a bad value stops the start', () => {
  assert.deepEqual({ ...load({ BURN_PCT: '1', LIVE_BURNS_ALLOWED: 'true', BURN_EVERY_SEC: '10' }).burn }, { bps: 100, liveAllowed: true, everySec: 10 });
  assert.equal(load({ LIVE_BURNS_ALLOWED: 'false' }).burn.liveAllowed, false);
  assert.equal(load({ BURN_EVERY_SEC: '3600' }).burn.everySec, 3600);
  throwsFor({ LIVE_BURNS_ALLOWED: 'maybe' }, /^ConfigError: LIVE_BURNS_ALLOWED: must be true or false, got "maybe"$/);
  throwsFor({ BURN_EVERY_SEC: '9' }, /^ConfigError: BURN_EVERY_SEC: must be at least 10, got 9$/);
  throwsFor({ BURN_EVERY_SEC: '0' }, /^ConfigError: BURN_EVERY_SEC: must be at least 10, got 0$/);
  throwsFor({ BURN_EVERY_SEC: '10.5' }, /^ConfigError: BURN_EVERY_SEC: must be a whole number, got 10.5$/);
  throwsFor({ BURN_EVERY_SEC: 'often' }, /^ConfigError: BURN_EVERY_SEC: not a number: "often"$/);
});

test('the burn changes no other setting: the live switches, the limits and the engine are as without it', () => {
  const off = load();
  const on = load({ BURN_PCT: '1', LIVE_BURNS_ALLOWED: 'true', BURN_EVERY_SEC: '30' });
  for (const k of ['live', 'engine', 'limits', 'ceilings', 'gas', 'send']) assert.deepEqual(on[k], off[k], k);
});

// ---- Module B modes (Module B plan, Task 1; V2.0 8.2, 7.4, 7.5, 15) ----
const MODULE_B_DEFAULTS = {
  on: false, warmupAgeH: 6, warmupScalePct: 50, holdMin: 5, selloffNetSellX: 3, selloffMinSellers: 4, selloffMinRedRuns: 3,
  selloffDropPct: 20, selloffImbalance: -0.5, selloffExitMin: 30, highVolumeX: 2, highMaxImbalance: 0.2, highSells: false,
  lowVolumeX: 0.8, lowHoldMin: 30, lowMinSwaps: 3, lowShareScalePct: 0, metricMinSwaps: 3, baselineLookbackH: 72,
  baselineSkipH: 6, baselineMinSamples: 24, baselineFloorQuote: 1, staleRiskSec: 300,
};

test('Module B: off by default, with the design values and the owner\'s two defaults; each setting is read', () => {
  const c = load();
  assert.deepEqual({ ...c.moduleB }, MODULE_B_DEFAULTS);
  assert.ok(Object.isFrozen(c.moduleB));
  const on = load({
    B_MODES: 'true', B_WARMUP_AGE_H: '7', B_WARMUP_SCALE_PCT: '40', B_MODE_HOLD_MIN: '10', B_SELLOFF_NET_SELL_X: '2.5',
    B_SELLOFF_MIN_SELLERS: '5', B_SELLOFF_MIN_RED_RUNS: '2', B_SELLOFF_DROP_PCT: '15', B_SELLOFF_IMBALANCE: '-0.4', B_SELLOFF_EXIT_MIN: '20',
    B_HIGH_VOLUME_X: '3', B_HIGH_MAX_IMBALANCE: '0.1', B_HIGH_SELLS: 'true', B_LOW_VOLUME_X: '0.5', B_LOW_HOLD_MIN: '20', B_LOW_MIN_SWAPS: '4',
    B_LOW_SHARE_SCALE_PCT: '50', METRIC_MIN_SWAPS: '2', BASELINE_LOOKBACK_H: '48', BASELINE_SKIP_H: '0', BASELINE_MIN_SAMPLES: '12',
    BASELINE_FLOOR_QUOTE: '0.5', STALE_RISK_SEC: '120', CANDLE_MIN_FLOW_QUOTE: '0.5',
  });
  assert.deepEqual({ ...on.moduleB }, {
    on: true, warmupAgeH: 7, warmupScalePct: 40, holdMin: 10, selloffNetSellX: 2.5, selloffMinSellers: 5, selloffMinRedRuns: 2,
    selloffDropPct: 15, selloffImbalance: -0.4, selloffExitMin: 20, highVolumeX: 3, highMaxImbalance: 0.1, highSells: true,
    lowVolumeX: 0.5, lowHoldMin: 20, lowMinSwaps: 4, lowShareScalePct: 50, metricMinSwaps: 2, baselineLookbackH: 48,
    baselineSkipH: 0, baselineMinSamples: 12, baselineFloorQuote: 0.5, staleRiskSec: 120,
  });
});

test('Module B: a value out of its range stops the start, naming the setting and the range', () => {
  for (const [over, re] of [
    [{ B_MODES: 'yes please' }, /^ConfigError: B_MODES: must be true or false, got "yes please"$/],
    [{ B_WARMUP_AGE_H: '5' }, /^ConfigError: B_WARMUP_AGE_H: must be at least 6, got 5$/],
    [{ B_WARMUP_SCALE_PCT: '101' }, /^ConfigError: B_WARMUP_SCALE_PCT: must be between 0 and 100, got 101$/],
    [{ B_MODE_HOLD_MIN: '31' }, /^ConfigError: B_MODE_HOLD_MIN: must be between 1 and 30, got 31$/],
    [{ B_MODE_HOLD_MIN: '2.5' }, /^ConfigError: B_MODE_HOLD_MIN: must be a whole number, got 2.5$/],
    [{ B_SELLOFF_NET_SELL_X: '1' }, /^ConfigError: B_SELLOFF_NET_SELL_X: must be above 1, got 1$/],
    [{ B_SELLOFF_MIN_SELLERS: '1' }, /^ConfigError: B_SELLOFF_MIN_SELLERS: must be at least 2, got 1$/],
    [{ B_SELLOFF_MIN_RED_RUNS: '0' }, /^ConfigError: B_SELLOFF_MIN_RED_RUNS: must be at least 1, got 0$/],
    [{ B_SELLOFF_DROP_PCT: '0' }, /^ConfigError: B_SELLOFF_DROP_PCT: must be above 0 and at most 100, got 0$/],
    [{ B_SELLOFF_IMBALANCE: '0.1' }, /^ConfigError: B_SELLOFF_IMBALANCE: must be between -1 and 0, got 0.1$/],
    [{ B_SELLOFF_EXIT_MIN: '4' }, /^ConfigError: B_SELLOFF_EXIT_MIN: must be at least 5, got 4$/],
    [{ B_HIGH_VOLUME_X: '1' }, /^ConfigError: B_HIGH_VOLUME_X: must be above 1, got 1$/],
    [{ B_HIGH_MAX_IMBALANCE: '1.5' }, /^ConfigError: B_HIGH_MAX_IMBALANCE: must be between 0 and 1, got 1.5$/],
    [{ B_HIGH_SELLS: 'maybe' }, /^ConfigError: B_HIGH_SELLS: must be true or false, got "maybe"$/],
    [{ B_LOW_VOLUME_X: '1.2' }, /^ConfigError: B_LOW_VOLUME_X: must be between 0 and 1, got 1.2$/],
    [{ B_LOW_HOLD_MIN: '4' }, /^ConfigError: B_LOW_HOLD_MIN: must be at least 5, got 4$/],
    [{ B_LOW_MIN_SWAPS: '0' }, /^ConfigError: B_LOW_MIN_SWAPS: must be at least 1, got 0$/],
    [{ B_LOW_SHARE_SCALE_PCT: '-1' }, /^ConfigError: B_LOW_SHARE_SCALE_PCT: must be between 0 and 100, got -1$/],
    [{ METRIC_MIN_SWAPS: '0' }, /^ConfigError: METRIC_MIN_SWAPS: must be at least 1, got 0$/],
    [{ BASELINE_LOOKBACK_H: '23' }, /^ConfigError: BASELINE_LOOKBACK_H: must be between 24 and 168, got 23$/],
    [{ BASELINE_LOOKBACK_H: '169' }, /^ConfigError: BASELINE_LOOKBACK_H: must be between 24 and 168, got 169$/],
    [{ BASELINE_SKIP_H: '-1' }, /^ConfigError: BASELINE_SKIP_H: must be at least 0, got -1$/],
    [{ BASELINE_MIN_SAMPLES: '11' }, /^ConfigError: BASELINE_MIN_SAMPLES: must be at least 12, got 11$/],
    [{ BASELINE_FLOOR_QUOTE: '0' }, /^ConfigError: BASELINE_FLOOR_QUOTE: must be above 0, got 0$/],
    [{ STALE_RISK_SEC: '59' }, /^ConfigError: STALE_RISK_SEC: must be between 60 and 300, got 59$/],
    [{ STALE_RISK_SEC: '301' }, /^ConfigError: STALE_RISK_SEC: must be between 60 and 300, got 301$/],
  ]) throwsFor(over, re);
});

test('Module B: refused beside the band strategy, quiet buys, the unwind or the support overlay, or with no flow minimum; and with settings that cannot both hold', () => {
  throwsFor({ B_MODES: 'true', STRATEGY_MODE: 'band' }, /^ConfigError: B_MODES: needs STRATEGY_MODE=candle: the modes act on the candle strategy's trades$/);
  throwsFor({ B_MODES: 'true', QUIET_BUYS: 'true' }, /^ConfigError: B_MODES: cannot be true together with QUIET_BUYS=true: no trade in a quiet pool$/);
  throwsFor({ B_MODES: 'true', UNWIND: 'true' }, /^ConfigError: B_MODES: cannot be true together with UNWIND=true: no trade in a quiet pool$/);
  throwsFor({ B_MODES: 'true', SUPPORT_MODE_ALLOWED: 'true' }, /^ConfigError: B_MODES: cannot be true together with SUPPORT_MODE_ALLOWED=true: Module B replaces the support overlay$/);
  // V2.0 8.1: every trade needs organic flow of at least B_MIN_FLOW_HYPE 0.5. Its stand-in,
  // CANDLE_MIN_FLOW_QUOTE, defaults to 0 (off), so the modes refuse to start without it.
  throwsFor({ B_MODES: 'true' }, /^ConfigError: B_MODES: needs CANDLE_MIN_FLOW_QUOTE above 0 \(design B_MIN_FLOW_HYPE, 0\.5\): no trade in a quiet pool$/);
  assert.equal(load({ B_MODES: 'true', CANDLE_MIN_FLOW_QUOTE: '0.5' }).moduleB.on, true);
  // With the modes off, each still loads as before.
  assert.equal(load({ STRATEGY_MODE: 'band' }).moduleB.on, false);
  assert.equal(load({ QUIET_BUYS: 'true' }).quiet.enabled, true);
  assert.equal(load({ UNWIND: 'true' }).unwind.enabled, true);
  assert.equal(load({ SUPPORT_MODE_ALLOWED: 'true' }).support.allowed, true);
  assert.equal(load().candle.minFlowQuote, 0);
  throwsFor({ BASELINE_LOOKBACK_H: '24', BASELINE_MIN_SAMPLES: '49' }, /^ConfigError: BASELINE_MIN_SAMPLES: must be at most 2 x BASELINE_LOOKBACK_H \(48\): a lookback holds 2 samples an hour, got 49$/);
  assert.equal(load({ BASELINE_LOOKBACK_H: '24', BASELINE_MIN_SAMPLES: '48' }).moduleB.baselineMinSamples, 48);
  throwsFor({ B_WARMUP_AGE_H: '6', B_LOW_HOLD_MIN: '331' }, /^ConfigError: B_LOW_HOLD_MIN: must be at most B_WARMUP_AGE_H x 60 - 30 \(330\): LOW's history must be covered when WARMUP ends, got 331$/);
  assert.equal(load({ B_WARMUP_AGE_H: '7', B_LOW_HOLD_MIN: '331' }).moduleB.lowHoldMin, 331);
});

// Module A's scores, watch-only (Module A plan, Task 1; V2.0 9.2-9.7).
const MODULE_A_DEFAULTS = {
  on: false, minAgeH: 24, fullAgeDays: 7, triggerMinPct: 30, severePct: 50, severeApprovalMin: 120, candidateMaxH: 6,
  reentryNewLowPct: 10, reentryCooldownH: 6, scorePass: 80, youngPass: 85, healthWaitMin: 60, timeframeWaitMin: 65,
  floorMissWait: false, costFloorK: 1, ownSellMaxPct: 10, exitSliceFlowPct: 50, ceilingPct: 25, ceilingMaxQuote: null,
  positionCeilingPct: 100, tranche1Pct: 25, tranche2Pct: 25,
};

test('Module A: off by default with V2.0\'s values; each setting is read', () => {
  assert.deepEqual({ ...load().moduleA }, MODULE_A_DEFAULTS);
  const c = load({
    A_SCORES: 'true', A_MIN_AGE_H: '12', A_FULL_AGE_DAYS: '3', A_TRIGGER_MIN_PCT: '25', A_SEVERE_PCT: '60', A_SEVERE_APPROVAL_MIN: '60',
    A_CANDIDATE_MAX_H: '4', A_REENTRY_NEW_LOW_PCT: '15', A_REENTRY_COOLDOWN_H: '8', A_SCORE_PASS: '82', A_YOUNG_PASS: '90',
    A_HEALTH_WAIT_MIN: '55', A_TIMEFRAME_WAIT_MIN: '70', A_FLOOR_MISS_WAIT: 'true', A_COST_FLOOR_K: '1.5', A_OWN_SELL_MAX_PCT: '5',
    A_EXIT_SLICE_FLOW_PCT: '40', A_CEILING_PCT: '20', A_CEILING_MAX_QUOTE: '10', A_POSITION_CEILING_PCT: '50', A_TRANCHE1_PCT: '20',
    A_TRANCHE2_PCT: '0',
  }).moduleA;
  assert.deepEqual({ ...c }, {
    on: true, minAgeH: 12, fullAgeDays: 3, triggerMinPct: 25, severePct: 60, severeApprovalMin: 60, candidateMaxH: 4,
    reentryNewLowPct: 15, reentryCooldownH: 8, scorePass: 82, youngPass: 90, healthWaitMin: 55, timeframeWaitMin: 70,
    floorMissWait: true, costFloorK: 1.5, ownSellMaxPct: 5, exitSliceFlowPct: 40, ceilingPct: 20, ceilingMaxQuote: 10,
    positionCeilingPct: 50, tranche1Pct: 20, tranche2Pct: 0,
  });
  assert.ok(Object.isFrozen(c));
});

test('Module A: each setting refuses a value out of its range', () => {
  for (const [over, re] of [
    [{ A_MIN_AGE_H: '1.5' }, /A_MIN_AGE_H: must be a whole number, got 1\.5/],
    [{ A_FULL_AGE_DAYS: '8' }, /A_FULL_AGE_DAYS: must be between 1 and 7/],
    [{ A_FULL_AGE_DAYS: '0' }, /A_FULL_AGE_DAYS: must be between 1 and 7/],
    [{ A_TRIGGER_MIN_PCT: '0' }, /A_TRIGGER_MIN_PCT: must be above 0 and at most 100/],
    [{ A_SEVERE_APPROVAL_MIN: '121' }, /A_SEVERE_APPROVAL_MIN: must be between 1 and 120/],
    [{ A_CANDIDATE_MAX_H: '7' }, /A_CANDIDATE_MAX_H: must be above 0 and at most 6/],
    [{ A_REENTRY_COOLDOWN_H: '0.5' }, /A_REENTRY_COOLDOWN_H: must be at least 1/],
    [{ A_SCORE_PASS: '79' }, /A_SCORE_PASS: must be between 80 and 100/],
    [{ A_YOUNG_PASS: '84' }, /A_YOUNG_PASS: must be between 85 and 100/],
    [{ A_COST_FLOOR_K: '0.9' }, /A_COST_FLOOR_K: must be at least 1/],
    [{ A_OWN_SELL_MAX_PCT: '26' }, /A_OWN_SELL_MAX_PCT: must be between 0 and 25/],
    [{ A_EXIT_SLICE_FLOW_PCT: '51' }, /A_EXIT_SLICE_FLOW_PCT: must be above 0 and at most 50/],
    [{ A_CEILING_PCT: '41' }, /A_CEILING_PCT: must be between 0 and 40/],
    [{ A_CEILING_MAX_QUOTE: '0' }, /A_CEILING_MAX_QUOTE: must be above 0/],
    [{ A_POSITION_CEILING_PCT: '101' }, /A_POSITION_CEILING_PCT: must be between 0 and 100/],
    [{ A_TRANCHE1_PCT: '0' }, /A_TRANCHE1_PCT: must be above 0 and at most 25/],
    [{ A_TRANCHE2_PCT: '26' }, /A_TRANCHE2_PCT: must be between 0 and 25/],
  ]) throwsFor(over, re);
});

test('Module A: a severe fall is deeper than a trigger, the wait floors sit under the pass mark, A_MIN_AGE_H fits the young period, and the scores need a ceiling', () => {
  throwsFor({ A_SEVERE_PCT: '30' }, /A_SEVERE_PCT: must be above A_TRIGGER_MIN_PCT \(30\), got 30/);
  throwsFor({ A_HEALTH_WAIT_MIN: '80' }, /A_HEALTH_WAIT_MIN: must be under A_SCORE_PASS \(80\), got 80/);
  throwsFor({ A_TIMEFRAME_WAIT_MIN: '90', A_SCORE_PASS: '90' }, /A_TIMEFRAME_WAIT_MIN: must be under A_SCORE_PASS \(90\), got 90/);
  throwsFor({ A_FULL_AGE_DAYS: '1', A_MIN_AGE_H: '25' }, /A_MIN_AGE_H: must be at most A_FULL_AGE_DAYS x 24 \(24\), got 25/);
  throwsFor({ A_SCORES: 'true' }, /A_CEILING_MAX_QUOTE: required when A_SCORES=true/);
  assert.equal(load({ A_SCORES: 'true', A_CEILING_MAX_QUOTE: '10' }).moduleA.on, true);
  assert.equal(load({ A_FULL_AGE_DAYS: '1', A_MIN_AGE_H: '24' }).moduleA.minAgeH, 24);
  assert.equal(load({ A_CEILING_MAX_QUOTE: '10' }).moduleA.on, false, 'a ceiling alone turns nothing on');
});
