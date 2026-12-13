'use strict';
const { isIP } = require('node:net');
const { getAddress, isAddress, parseUnits, ZeroAddress } = require('ethers');
const { PARAMS } = require('./strategy/params');
const { DEFAULT_AGENT_NAME, AGENT_NAME_RE } = require('./agentName');

// loadConfig(env) is a pure function of the env object it is given: it never reads process.env
// (the entry files pass process.env after dotenv). Fail-closed: a value that is set but cannot be
// read throws `<ENV_NAME>: <why>`; blank means the default.

// Montra's RPC. Any Elysium RPC reads and sends (docs 2026-12-03 2527); see .env.example.
const DEFAULT_RPC = 'https://rpc.montramarkets.xyz';
const DEFAULT_REGISTRY = '0xf1e2fa75422f889e565f3142bdbf60b28dce2aa7';
const FUNDING_MODES = ['off', 'splitter', 'recipient'];
// The base strategy (candle strategy spec 2): 'candle' reads closed 1-minute candles, 'band' is the
// strategy before it (a band around the reference price). Each has its own floor under
// OPPOSITE_SIDE_GAP_SEC: band's 10 minutes stand, candle's rounds are 3 minutes at the least.
const STRATEGY_MODES = ['candle', 'band'];
const MIN_OPPOSITE_GAP_SEC = { candle: 180, band: 600 };
const DEFAULT_OPPOSITE_GAP_SEC = { candle: 300, band: 600 };
const QUIET_INTERVAL_MIN_SEC = 60;
const QUIET_INTERVAL_MAX_SEC = 120;
const TRUE = ['1', 'true', 'yes', 'on'];
const FALSE = ['0', 'false', 'no', 'off'];
const NUMBER = /^-?\d+(\.\d+)?$/;
const DECIMAL = /^\d+(\.\d+)?$/;
const HEX = /^0x([0-9a-fA-F]{2})*$/;

const PCT = { gt: 0, max: 100 };
const BPS = { gt: 0, max: 10_000 };
const INT = (min, max = Infinity) => ({ int: true, min, max });

// Each runtime limit, its env name, and (when it has one) its HARD_ ceiling.
const LIMIT_ENV = {
  maxTradePct: 'MAX_TRADE_PCT', maxTradeQuote: 'MAX_TRADE_QUOTE', maxImpactBps: 'MAX_IMPACT_BPS',
  maxWindowMoveBps: 'MAX_WINDOW_MOVE_BPS', maxVolumeSharePct: 'MAX_VOLUME_SHARE_PCT', maxNetBuyPct24h: 'MAX_NET_BUY_PCT_24H',
  oppositeSideGapSec: 'OPPOSITE_SIDE_GAP_SEC', minTradeGapSec: 'MIN_TRADE_GAP_SEC', maxTradesPerHour: 'MAX_TRADES_PER_HOUR',
  maxDailyLossPct: 'MAX_DAILY_LOSS_PCT', maxDrawdownPct: 'MAX_DRAWDOWN_PCT',
};

const { redactUrl } = require('./redact');

class ConfigError extends Error {
  constructor(name, why) { super(`${name}: ${why}`); this.name = 'ConfigError'; this.envName = name; }
}
const fail = (name, why) => { throw new ConfigError(name, why); };
const blank = (v) => v === undefined || v === null || String(v).trim() === '';
const OPERATOR_KEY_MIN = 24;

function rangeWhy({ min = -Infinity, max = Infinity, gt }) {
  if (gt !== undefined) return max === Infinity ? `must be above ${gt}` : `must be above ${gt} and at most ${max}`;
  if (max === Infinity) return `must be at least ${min}`;
  if (min === -Infinity) return `must be at most ${max}`;
  return `must be between ${min} and ${max}`;
}

function reader(env) {
  const raw = (name) => (blank(env[name]) ? null : String(env[name]).trim());
  const r = {
    str: (name, d = null) => raw(name) ?? d,
    required(name) {
      const v = raw(name);
      if (v === null) fail(name, 'required');
      return v;
    },
    num(name, d, range = {}) {
      const v = raw(name);
      if (v === null) return d;
      if (!NUMBER.test(v)) fail(name, `not a number: "${v}"`);
      const n = Number(v);
      if (range.int && !Number.isInteger(n)) fail(name, `must be a whole number, got ${v}`);
      const { min = -Infinity, max = Infinity, gt } = range;
      if (n < min || n > max || (gt !== undefined && !(n > gt))) fail(name, `${rangeWhy(range)}, got ${v}`);
      return n;
    },
    bool(name, d) {
      const v = raw(name);
      if (v === null) return d;
      const s = v.toLowerCase();
      if (TRUE.includes(s)) return true;
      if (FALSE.includes(s)) return false;
      return fail(name, `must be true or false, got "${v}"`);
    },
    // An address, lowercased with its 0x. ethers also takes one without the 0x, or in ICAP form:
    // each is read as the 0x address it is, as the chain's own (a transaction's `from`) are stored,
    // so it is never kept in a form nothing matches.
    address(name, d = null) {
      const v = raw(name) ?? d;
      if (v === null) return null;
      if (!isAddress(v)) fail(name, `not an address: "${v}"`);
      const a = getAddress(v).toLowerCase();
      if (a === ZeroAddress) fail(name, 'must not be the zero address');
      return a;
    },
    // A quote- or token-unit amount kept as its decimal string (it is turned into raw units later).
    decimal(name, d) {
      const v = d === undefined ? r.required(name) : raw(name) ?? d;
      if (!DECIMAL.test(v)) fail(name, `not a decimal amount: "${v}"`);
      return v;
    },
    // Decimal HYPE → wei.
    wei(name, d) {
      const v = r.decimal(name, d);
      try { return parseUnits(v, 18); } catch { return fail(name, `more than 18 decimals: "${v}"`); }
    },
    // An RPC URL may carry an API key in its path, query or userinfo: an error echoes only its
    // scheme and host (redactUrl), never the value as given.
    url(name, d) {
      const v = raw(name) ?? d;
      let u = null;
      try { u = new URL(v); } catch { u = null; }
      if (!u || !/^https?:$/.test(u.protocol) || !u.host || /\s/.test(v)) fail(name, `not an http(s) URL: "${redactUrl(v)}"`);
      return v.replace(/\/+$/, '');
    },
    oneOf(name, d, options) {
      const v = (raw(name) ?? d).toLowerCase();
      const shown = v.length > 40 ? `${v.slice(0, 40)}...` : v;
      if (!options.includes(v)) fail(name, `must be one of ${options.join(' | ')}, got "${shown}"`);
      return v;
    },
    // Express `trust proxy`, strictly: 'loopback' (the default, blank too: a proxy on this host),
    // false, true, a hop count 1..32, or a comma list of IPs and CIDR ranges. `loopback` is the one
    // Express keyword accepted; the others (uniquelocal, linklocal ...) are refused on purpose.
    trustProxy(name) {
      const v = raw(name);
      if (v === null || v.toLowerCase() === 'loopback') return 'loopback';
      if (v.toLowerCase() === 'false') return false;
      if (v.toLowerCase() === 'true') return true;
      if (/^\d+$/.test(v)) {
        const n = Number(v);
        if (n < 1 || n > 32) fail(name, `a hop count must be 1 to 32 (use false for none), got ${v}`);
        return n;
      }
      const entries = v.split(',').map((s) => s.trim());
      for (const e of entries) {
        if (e.includes('%')) fail(name, `an IPv6 zone ID is not allowed, bad entry "${e}"`);
        const [ip, prefix, ...extra] = e.split('/');
        const family = isIP(ip);
        const ok = family && !extra.length && (prefix === undefined
          || (/^\d{1,3}$/.test(prefix) && Number(prefix) <= (family === 4 ? 32 : 128)));
        if (!ok) fail(name, `must be false, true, a hop count, or a comma list of IPs and CIDR ranges; bad entry "${e}"`);
      }
      return entries;
    },
    list: (name) => (raw(name) ?? '').split(',').map((s) => s.trim()).filter(Boolean),
    // A comma list of addresses, each read as a single address is (lowercased with its 0x),
    // deduplicated; blank is none. A malformed or zero one stops the start.
    addresses(name) {
      const out = [];
      for (const a of r.list(name)) {
        if (!isAddress(a)) fail(name, `not an address: "${a}"`);
        const v = getAddress(a).toLowerCase();
        if (v === ZeroAddress) fail(name, 'must not be the zero address');
        if (!out.includes(v)) out.push(v);
      }
      return out;
    },
  };
  return r;
}

// GAS_ROUTE: a JSON array of Universal Router path keys, the `path` that src/montra/universal.js
// encodes: [{ "intermediateCurrency": "0x…", "fee": 8388608, "tickSpacing": 200, "hooks": "0x…" }, …].
// Blank means null: the funding task derives the default route.
function gasRoute(env) {
  if (blank(env.GAS_ROUTE)) return null;
  let hops;
  try { hops = JSON.parse(String(env.GAS_ROUTE)); } catch { return fail('GAS_ROUTE', 'not valid JSON'); }
  if (!Array.isArray(hops) || hops.length === 0) fail('GAS_ROUTE', 'must be a non-empty JSON array of hops');
  return hops.map((h, i) => {
    const at = `hop ${i}`;
    if (!h || typeof h !== 'object') fail('GAS_ROUTE', `${at} is not an object`);
    for (const k of ['intermediateCurrency', 'hooks']) {
      if (typeof h[k] !== 'string' || !isAddress(h[k])) fail('GAS_ROUTE', `${at}.${k} is not an address`);
    }
    if (!Number.isInteger(h.fee) || h.fee < 0 || h.fee > 0xffffff) fail('GAS_ROUTE', `${at}.fee must be a uint24`);
    if (!Number.isInteger(h.tickSpacing) || h.tickSpacing < 1 || h.tickSpacing > 32767) fail('GAS_ROUTE', `${at}.tickSpacing must be 1..32767`);
    const hookData = h.hookData === undefined ? '0x' : h.hookData;
    if (typeof hookData !== 'string' || !HEX.test(hookData)) fail('GAS_ROUTE', `${at}.hookData must be 0x-hex`);
    return { intermediateCurrency: h.intermediateCurrency.toLowerCase(), fee: h.fee, tickSpacing: h.tickSpacing, hooks: h.hooks.toLowerCase(), hookData };
  });
}

// LEARN_RANGE_<KEY>=min,max narrows a number param's built-in range (<KEY> is the param's envKey in
// PARAMS). It may only narrow: a range that reaches outside the built-in one throws. A key that is no
// param, a boolean param, and a value that is not "min,max" throw too. Blank means not set.
function learnRanges(env) {
  const ranges = {};
  for (const name of Object.keys(env).filter((k) => k.startsWith('LEARN_RANGE_')).sort()) {
    if (blank(env[name])) continue;
    const p = PARAMS.find((x) => `LEARN_RANGE_${x.envKey}` === name);
    if (!p) fail(name, 'unknown parameter (the name is LEARN_RANGE_ plus the parameter in upper snake case, e.g. LEARN_RANGE_EDGE_BPS)');
    if (p.kind !== 'number') fail(name, 'a boolean parameter has no range');
    const raw = String(env[name]).trim();
    const parts = raw.split(',').map((s) => s.trim());
    if (parts.length !== 2 || !parts.every((s) => NUMBER.test(s))) fail(name, `must be "min,max", got "${raw}"`);
    const [min, max] = parts.map(Number);
    if (min > max) fail(name, `min must not exceed max, got "${raw}"`);
    const [lo, hi] = p.range;
    if (min < lo || max > hi) fail(name, `${min},${max} is not inside the built-in range ${lo},${hi}`);
    ranges[p.name] = [min, max];
  }
  return ranges;
}

// Stage 2 (learning). Counts and hours are positive whole numbers; weights, tolerances and the budget
// are numbers of at least 0.
function learnConfig(r, env) {
  const replay = r.str('LEARN_REPLAY_CAPITAL_QUOTE');
  if (replay !== null) {
    r.decimal('LEARN_REPLAY_CAPITAL_QUOTE');
    if (!(Number(replay) > 0)) fail('LEARN_REPLAY_CAPITAL_QUOTE', `must be above 0, got ${replay}`);
  }
  const corpusTokens = [];
  for (const t of r.list('LEARN_CORPUS_TOKENS')) {
    if (!isAddress(t)) fail('LEARN_CORPUS_TOKENS', `not an address: "${t}"`);
    if (t.toLowerCase() === ZeroAddress) fail('LEARN_CORPUS_TOKENS', 'must not be the zero address');
    if (!corpusTokens.includes(t.toLowerCase())) corpusTokens.push(t.toLowerCase());
  }
  return {
    everyHours: r.num('LEARN_EVERY_HOURS', 24, INT(1)),
    windowDays: r.num('LEARN_WINDOW_DAYS', 30, INT(1)),
    stepSec: r.num('LEARN_STEP_SEC', 15, INT(1)),
    replayCapitalQuote: replay,
    searchSize: r.num('LEARN_SEARCH_SIZE', 24, INT(1)),
    maxStepPct: r.num('LEARN_MAX_STEP_PCT', 25, PCT),
    minGain: r.num('LEARN_MIN_GAIN', 0.1, { min: 0 }),
    minWinPct: r.num('LEARN_MIN_WIN_PCT', 55, { min: 0, max: 100 }),
    stressTolerance: r.num('LEARN_STRESS_TOLERANCE', 0.25, { min: 0 }),
    shadowTolerance: r.num('LEARN_SHADOW_TOLERANCE', 0.25, { min: 0 }),
    rollbackMargin: r.num('LEARN_ROLLBACK_MARGIN', 0.25, { min: 0 }),
    ddWeight: r.num('LEARN_DD_WEIGHT', 1, { min: 0 }),
    invWeight: r.num('LEARN_INV_WEIGHT', 0.02, { min: 0 }),
    impactDecayMin: r.num('LEARN_IMPACT_DECAY_MIN', 10, INT(1)),
    maxModelErrorBps: r.num('LEARN_MAX_MODEL_ERROR_BPS', 25, { min: 0 }),
    shadowHours: r.num('LEARN_SHADOW_HOURS', 24, INT(1)),
    probationHours: r.num('LEARN_PROBATION_HOURS', 48, INT(1)),
    ownWeight: r.num('LEARN_OWN_WEIGHT', 3, { min: 0 }),
    ownMinDays: r.num('LEARN_OWN_MIN_DAYS', 7, INT(1)),
    corpusSize: r.num('LEARN_CORPUS_SIZE', 8, INT(1)),
    corpusMinSwapsDay: r.num('LEARN_CORPUS_MIN_SWAPS_DAY', 50, INT(1)),
    corpusRefreshDays: r.num('LEARN_CORPUS_REFRESH_DAYS', 7, INT(1)),
    corpusTokens,
    rpcPerSec: r.num('LEARN_RPC_PER_SEC', 2, INT(1)),
    model: r.str('LEARN_MODEL', 'claude-opus-5-5'),
    timeoutMs: r.num('LEARN_TIMEOUT_MS', 120_000, INT(1000)),
    dailyBudgetUsd: r.num('LEARN_DAILY_BUDGET_USD', 5, { min: 0 }),
    notebookCycles: r.num('LEARN_NOTEBOOK_CYCLES', 10, INT(1)),
    autoAllowed: r.bool('LEARN_AUTO_ALLOWED', false),
    ranges: learnRanges(env),
  };
}

// The burn: BURN_PCT is a percent of every filled trade's tokens, from 0 (off) to 5, kept as whole
// basis points (1 → 100 bps). A value finer than 0.01 % would be rounded, so it stops the start.
const MAX_BURN_BPS = 500n;
function burnConfig(r) {
  const pct = r.decimal('BURN_PCT', '0');
  const [whole, frac = ''] = pct.split('.');
  if (/[1-9]/.test(frac.slice(2))) fail('BURN_PCT', `must be whole basis points (at most 2 decimals), got ${pct}`);
  const bps = BigInt(whole) * 100n + BigInt(frac.padEnd(2, '0').slice(0, 2));
  if (bps > MAX_BURN_BPS) fail('BURN_PCT', `must be between 0 and 5, got ${pct}`);
  return {
    bps: Number(bps),
    // The deployment key for live burns: without it the owed is only counted, and caught up once it is set.
    liveAllowed: r.bool('LIVE_BURNS_ALLOWED', false),
    // At most one burn transaction per this many seconds.
    everySec: r.num('BURN_EVERY_SEC', 60, INT(10)),
  };
}

function deepFreeze(o) {
  for (const v of Object.values(o)) if (v && typeof v === 'object' && !Object.isFrozen(v)) deepFreeze(v);
  return Object.freeze(o);
}

function loadConfig(env = {}) {
  const r = reader(env);

  const mongoUri = r.required('MONGODB_URI');
  const token = r.address('TOKEN');
  if (token === null) fail('TOKEN', 'required');
  const paper = {
    startQuote: r.decimal('PAPER_START_QUOTE'),
    startToken: r.decimal('PAPER_START_TOKEN', '0'),
    latencySec: r.num('PAPER_LATENCY_SEC', 3, { min: 0 }),
  };
  const minTradeQuote = r.decimal('MIN_TRADE_QUOTE');
  if (!(Number(minTradeQuote) > 0)) fail('MIN_TRADE_QUOTE', `must be above 0, got ${minTradeQuote}`);

  const montraRpcUrl = r.url('MONTRA_RPC_URL', DEFAULT_RPC);
  const ownerAddress = r.address('OWNER_ADDRESS');
  const live = { swapsAllowed: r.bool('LIVE_SWAPS_ALLOWED', false), fundingAllowed: r.bool('LIVE_FUNDING_ALLOWED', false) };

  const funding = {
    mode: r.oneOf('FUNDING_MODE', 'off', FUNDING_MODES),
    aiPct: r.num('FUNDING_AI_PCT', 100, { min: 0, max: 100 }),
    everyMin: r.num('FUNDING_EVERY_MIN', 60, { gt: 0 }),
    minClaim: r.decimal('FUNDING_MIN_CLAIM', '0'),
    aiMaxCapitalQuote: r.num('AI_MAX_CAPITAL_QUOTE', null, { gt: 0 }),
    splitter: r.address('SPLITTER'),
  };
  if (funding.mode === 'splitter' && !funding.splitter) fail('SPLITTER', 'required when FUNDING_MODE=splitter');
  if (funding.mode !== 'off' && live.fundingAllowed) {
    if (funding.aiMaxCapitalQuote === null) fail('AI_MAX_CAPITAL_QUOTE', 'required when LIVE_FUNDING_ALLOWED=true and FUNDING_MODE is not off');
    if (!ownerAddress && (funding.aiPct < 100 || funding.mode === 'recipient')) {
      fail('OWNER_ADDRESS', 'required when LIVE_FUNDING_ALLOWED=true and FUNDING_AI_PCT < 100 or FUNDING_MODE=recipient');
    }
  }

  const strategyMode = r.oneOf('STRATEGY_MODE', 'candle', STRATEGY_MODES);
  const quietIntervalMinSec = r.num('MANAGED_QUIET_INTERVAL_MIN_SEC', QUIET_INTERVAL_MIN_SEC, INT(QUIET_INTERVAL_MIN_SEC, QUIET_INTERVAL_MAX_SEC));
  const quietSizeMinPct = r.num('MANAGED_QUIET_SIZE_MIN_PCT', 0, INT(0, 100));
  const quietSizeMaxPct = r.num('MANAGED_QUIET_SIZE_MAX_PCT', 0, INT(quietSizeMinPct, 100));
  if ((quietSizeMinPct === 0) !== (quietSizeMaxPct === 0)) {
    fail('MANAGED_QUIET_SIZE_MIN_PCT / MANAGED_QUIET_SIZE_MAX_PCT', 'set both percentages or leave both at 0');
  }
  const managed = {
    mode: r.oneOf('MANAGED_TRADING_MODE', 'off', ['off', 'observe', 'trade']),
    paperFeeQuote: r.decimal('MANAGED_PAPER_FEE_QUOTE', '0'),
    lpMaxQuote: r.decimal('MANAGED_LP_MAX_QUOTE', '0'),
    quietSwapQuote: r.num('MANAGED_QUIET_SWAP_QUOTE', 0, { min: 0 }),
    quietFeeCapPct: r.num('MANAGED_QUIET_FEE_CAP_PCT', 25, INT(1, 100)),
    quietSizeRange: quietSizeMinPct > 0 ? { minPct: quietSizeMinPct, maxPct: quietSizeMaxPct } : null,
    quietSizeJitterPct: r.num('MANAGED_QUIET_SIZE_JITTER_PCT', 0, { min: 0, max: 90 }),
    quietLadder: r.bool('MANAGED_QUIET_LADDER', false),
    quietIntervalMinSec,
    quietIntervalMaxSec: r.num('MANAGED_QUIET_INTERVAL_MAX_SEC', QUIET_INTERVAL_MAX_SEC, INT(quietIntervalMinSec, QUIET_INTERVAL_MAX_SEC)),
    portfolioLossStops: r.bool('MANAGED_PORTFOLIO_LOSS_STOPS', true),
  };
  const minOppositeGapSec = MIN_OPPOSITE_GAP_SEC[strategyMode];
  const limits = {
    maxTradePct: r.num('MAX_TRADE_PCT', 5, PCT),
    maxTradeQuote: r.num('MAX_TRADE_QUOTE', null, { gt: 0 }),
    maxImpactBps: r.num('MAX_IMPACT_BPS', 100, BPS),
    maxWindowMoveBps: r.num('MAX_WINDOW_MOVE_BPS', 300, BPS),
    maxVolumeSharePct: r.num('MAX_VOLUME_SHARE_PCT', 20, PCT),
    maxNetBuyPct24h: r.num('MAX_NET_BUY_PCT_24H', 20, PCT),
    oppositeSideGapSec: r.num('OPPOSITE_SIDE_GAP_SEC', DEFAULT_OPPOSITE_GAP_SEC[strategyMode], INT(minOppositeGapSec)),
    minTradeGapSec: r.num('MIN_TRADE_GAP_SEC', 60, INT(0)),
    maxTradesPerHour: r.num('MAX_TRADES_PER_HOUR', 20, INT(1)),
    maxDailyLossPct: r.num('MAX_DAILY_LOSS_PCT', 5, PCT),
    maxDrawdownPct: r.num('MAX_DRAWDOWN_PCT', 15, PCT),
  };
  const ceilings = {
    maxTradePct: r.num('HARD_MAX_TRADE_PCT', 10, PCT),
    maxImpactBps: r.num('HARD_MAX_IMPACT_BPS', 200, BPS),
    maxVolumeSharePct: r.num('HARD_MAX_VOLUME_SHARE_PCT', 40, PCT),
    maxNetBuyPct24h: r.num('HARD_MAX_NET_BUY_PCT_24H', 40, PCT),
    maxDailyLossPct: r.num('HARD_MAX_DAILY_LOSS_PCT', 10, PCT),
    maxDrawdownPct: r.num('HARD_MAX_DRAWDOWN_PCT', 25, PCT),
  };
  for (const [k, ceiling] of Object.entries(ceilings)) {
    if (limits[k] > ceiling) fail(LIMIT_ENV[k], `${limits[k]} is above its ceiling HARD_${LIMIT_ENV[k]}=${ceiling}`);
  }

  const keys = Object.freeze({
    tradingKeystore: r.str('TRADING_KEYSTORE'),
    tradingPrivateKey: r.str('TRADING_PRIVATE_KEY'),
    feeKeystore: r.str('FEE_KEYSTORE'),
    feePrivateKey: r.str('FEE_PRIVATE_KEY'),
    // Not trimmed: a passphrase may end in a space.
    keystorePassphrase: blank(env.KEYSTORE_PASSPHRASE) ? null : String(env.KEYSTORE_PASSPHRASE),
  });

  // Blank turns the operator routes off; set, it must be long enough not to be guessed. The key
  // itself is never echoed, only its length.
  const operatorApiKey = r.str('OPERATOR_API_KEY');
  if (operatorApiKey !== null && operatorApiKey.length < OPERATOR_KEY_MIN) {
    fail('OPERATOR_API_KEY', `must be at least ${OPERATOR_KEY_MIN} characters (got ${operatorApiKey.length})`);
  }

  // The name Claude's prompts give the agent (src/agentName.js). Plain text only: it goes into them.
  const agentName = r.str('AGENT_NAME', DEFAULT_AGENT_NAME);
  if (!AGENT_NAME_RE.test(agentName)) {
    fail('AGENT_NAME', 'must be 1 to 40 characters: letters, digits, spaces, dots, dashes or underscores, starting and ending with a letter or digit');
  }

  const config = {
    mongoUri,
    mongoDb: r.str('MONGODB_DB', 'elymm'),
    token,
    montraRpcUrl,
    readRpcUrl: r.url('READ_RPC_URL', montraRpcUrl),
    registry: r.address('REGISTRY', DEFAULT_REGISTRY),
    chainId: 99901,
    anthropicApiKey: r.str('ANTHROPIC_API_KEY'),
    agentName,
    tickMs: r.num('TICK_MS', 5000, INT(1000)),
    depthEveryTicks: r.num('DEPTH_EVERY_TICKS', 6, INT(1)),
    paper,
    live,
    ownerAddress,
    funding,
    gas: { reserveHype: r.wei('GAS_RESERVE_HYPE', '0.05'), topupHype: r.wei('GAS_TOPUP_HYPE', '0.2'), topupMaxQuote: r.num('GAS_TOPUP_MAX_QUOTE', null, { gt: 0 }), route: gasRoute(env) },
    approveUnlimited: r.bool('APPROVE_UNLIMITED', false),
    engine: {
      refHalflifeMin: r.num('REF_HALFLIFE_MIN', 30, { gt: 0 }),
      edgeBps: r.num('EDGE_BPS', 50, { min: 0, max: 10_000 }),
      targetTokenPct: r.num('TARGET_TOKEN_PCT', 50, { min: 0, max: 100 }),
      minTradeQuote,
      slippageBps: r.num('SLIPPAGE_BPS', 50, INT(0, 9_999)),
      deadlineSec: r.num('DEADLINE_SEC', 60, INT(1)),
    },
    limits,
    ceilings,
    // The base strategy and the floor it puts under the opposite-side gap (the risk check and the
    // runtime limit both read it from here).
    strategyMode,
    managed,
    minOppositeGapSec,
    // The agent answers outside trading only. EXCLUDED_WALLETS are the owner's own wallets (dev,
    // cold, team): their swaps still move the price, but never count as outside flow, a
    // counter-trader, pool volume or an outside trade. OWNER_ADDRESS is always one of them, listed
    // or not, so the two settings drifting apart never makes the owner outside flow. Before a buy,
    // OUTSIDE_TRADES_BETWEEN outside trades (transactions: one that swaps twice is one) with swaps of
    // OUTSIDE_SWAP_MIN_QUOTE or more must have landed since our last sell (before a sell, since our
    // last buy): at least 1 for ordinary swaps. Managed quiet swaps verify their own zero-volume window.
    excludedWallets: [...new Set([...r.addresses('EXCLUDED_WALLETS'), ...(ownerAddress ? [ownerAddress] : [])])],
    outsideTradesBetween: r.num('OUTSIDE_TRADES_BETWEEN', 1, INT(1)),
    outsideSwapMinQuote: r.num('OUTSIDE_SWAP_MIN_QUOTE', 0.015, { min: 0 }),
    // The candle strategy's settings (candle strategy spec 4). Read only with STRATEGY_MODE=candle.
    candle: {
      dropBps: r.num('CANDLE_DROP_BPS', 50, { gt: 0, max: 5000 }),
      riseBps: r.num('CANDLE_RISE_BPS', 50, { gt: 0, max: 5000 }),
      dropCandles: r.num('CANDLE_DROP_CANDLES', 3, INT(1, 10)),
      upCandles: r.num('CANDLE_UP_CANDLES', 2, INT(1, 10)),
      buySharePct: r.num('CANDLE_BUY_SHARE_PCT', 50, PCT),
      sellSharePct: r.num('CANDLE_SELL_SHARE_PCT', 25, PCT),
      maxTokenPct: r.num('CANDLE_MAX_TOKEN_PCT', 80, PCT),
      memoryMin: r.num('CANDLE_MEMORY_MIN', 60, INT(1, 1440)),
      counterReactSec: r.num('CANDLE_COUNTER_REACT_SEC', 120, INT(1, 3600)),
      counterMinHits: r.num('CANDLE_COUNTER_MIN_HITS', 3, INT(1, 100)),
      counterLookbackMin: r.num('CANDLE_COUNTER_LOOKBACK_MIN', 360, INT(1, 1440)),
      delayMaxSec: r.num('CANDLE_DELAY_MAX_SEC', 20, INT(0, 50)),
      sizeJitterPct: r.num('CANDLE_SIZE_JITTER_PCT', 25, { min: 0, max: 90 }),
      // Sells are into real buying only. true: also below the average price of our recent buys.
      sellBelowBuy: r.bool('CANDLE_SELL_BELOW_BUY', false),
      // With this share of the wallet or more in token, a sell takes CANDLE_HEAVY_SELL_SHARE_PCT of
      // the last candle's real buying (never less than CANDLE_SELL_SHARE_PCT). 100: off.
      heavyTokenPct: r.num('CANDLE_HEAVY_TOKEN_PCT', 100, PCT),
      heavySellSharePct: r.num('CANDLE_HEAVY_SELL_SHARE_PCT', 25, PCT),
      // true: a dip-buy keeps its full size in volatile, thin and trending states (the row no longer
      // halves it); the limits, depth sizing and jitter still cap it. Sells keep the row.
      buyFullSize: r.bool('CANDLE_BUY_FULL_SIZE', false),
      // Buys go only into real selling. true: also above the average price of our recent sells.
      buyAboveSell: r.bool('CANDLE_BUY_ABOVE_SELL', false),
      // A buy needs others to have net sold at least this much quote in the fall, a sell others to
      // have net bought this much in the last candle: their flow itself, not our share of it. 0: off.
      minFlowQuote: r.num('CANDLE_MIN_FLOW_QUOTE', 0, { min: 0 }),
    },
    // Quiet-period buys (src/engine/quietBuy.js), candle mode only: off unless QUIET_BUYS=true.
    quiet: {
      enabled: r.bool('QUIET_BUYS', false),
      minSec: r.num('QUIET_MIN_SEC', 60, INT(30, 3600)),
      maxSec: r.num('QUIET_MAX_SEC', 300, INT(30, 3600)),
      sizeMinQuote: r.num('QUIET_SIZE_MIN_QUOTE', 0.005, { gt: 0 }),
      sizeMaxQuote: r.num('QUIET_SIZE_MAX_QUOTE', 0.01, { gt: 0 }),
      dailyBudgetQuote: r.num('QUIET_DAILY_BUDGET_QUOTE', 2, { gt: 0 }),
    },
    // Inventory unwind (src/engine/unwind.js), candle mode only: off unless UNWIND=true.
    unwind: {
      enabled: r.bool('UNWIND', false),
      afterMin: r.num('UNWIND_AFTER_MIN', 15, INT(1, 1440)),
      stopTokenPct: r.num('UNWIND_STOP_TOKEN_PCT', 20, { min: 0, max: 100 }),
      minSec: r.num('UNWIND_MIN_SEC', 60, INT(30, 3600)),
      maxSec: r.num('UNWIND_MAX_SEC', 180, INT(30, 3600)),
      sliceMinPct: r.num('UNWIND_SLICE_MIN_PCT', 2, PCT),
      sliceMaxPct: r.num('UNWIND_SLICE_MAX_PCT', 5, PCT),
    },
    // Module B's modes (Module B plan; V2.0 8.2, 7.4, 7.5, 15), candle mode only: off unless
    // B_MODES=true. Each mode only takes away or shrinks a trade the candle strategy would make.
    // B_LOW_SHARE_SCALE_PCT and B_HIGH_SELLS are the owner's choice: 0 and false (no LOW buys, no
    // HIGH trades, design V1.0) by default; 50 and true are design V2.0.
    moduleB: {
      on: r.bool('B_MODES', false) || managed.mode !== 'off',
      warmupAgeH: r.num('B_WARMUP_AGE_H', 6, { min: 6 }),
      warmupScalePct: r.num('B_WARMUP_SCALE_PCT', 50, { min: 0, max: 100 }),
      holdMin: r.num('B_MODE_HOLD_MIN', 5, INT(1, 30)),
      selloffNetSellX: r.num('B_SELLOFF_NET_SELL_X', 3, { gt: 1 }),
      selloffMinSellers: r.num('B_SELLOFF_MIN_SELLERS', 4, INT(2)),
      selloffMinRedRuns: r.num('B_SELLOFF_MIN_RED_RUNS', 3, INT(1)),
      selloffDropPct: r.num('B_SELLOFF_DROP_PCT', 20, PCT),
      selloffImbalance: r.num('B_SELLOFF_IMBALANCE', -0.5, { min: -1, max: 0 }),
      selloffExitMin: r.num('B_SELLOFF_EXIT_MIN', 30, INT(5)),
      highVolumeX: r.num('B_HIGH_VOLUME_X', 2, { gt: 1 }),
      highMaxImbalance: r.num('B_HIGH_MAX_IMBALANCE', 0.2, { min: 0, max: 1 }),
      highSells: r.bool('B_HIGH_SELLS', false),
      lowVolumeX: r.num('B_LOW_VOLUME_X', 0.8, { min: 0, max: 1 }),
      lowHoldMin: r.num('B_LOW_HOLD_MIN', 30, INT(5)),
      lowMinSwaps: r.num('B_LOW_MIN_SWAPS', 3, INT(1)),
      lowShareScalePct: r.num('B_LOW_SHARE_SCALE_PCT', 0, { min: 0, max: 100 }),
      metricMinSwaps: r.num('METRIC_MIN_SWAPS', 3, INT(1)),
      baselineLookbackH: r.num('BASELINE_LOOKBACK_H', 72, INT(24, 168)),
      baselineSkipH: r.num('BASELINE_SKIP_H', 6, { min: 0 }),
      baselineMinSamples: r.num('BASELINE_MIN_SAMPLES', 24, INT(12)),
      baselineFloorQuote: r.num('BASELINE_FLOOR_QUOTE', 1, { gt: 0 }),
      staleRiskSec: r.num('STALE_RISK_SEC', 300, INT(60, 300)),
    },
    // Module A's scores, watch-only (Module A plan; V2.0 9.2-9.7). Off by default: with A_SCORES off
    // nothing is read, computed, stored or sent. The design's HYPE names read _QUOTE here. Bands are
    // code (src/engine/moduleAScores.js), never settings (V2.0 9.3).
    moduleA: {
      on: r.bool('A_SCORES', false),
      minAgeH: r.num('A_MIN_AGE_H', 24, INT(0)),
      fullAgeDays: r.num('A_FULL_AGE_DAYS', 7, INT(1, 7)),
      triggerMinPct: r.num('A_TRIGGER_MIN_PCT', 30, PCT),
      severePct: r.num('A_SEVERE_PCT', 50, PCT),
      severeApprovalMin: r.num('A_SEVERE_APPROVAL_MIN', 120, INT(1, 120)),
      candidateMaxH: r.num('A_CANDIDATE_MAX_H', 6, { gt: 0, max: 6 }),
      reentryNewLowPct: r.num('A_REENTRY_NEW_LOW_PCT', 10, PCT),
      reentryCooldownH: r.num('A_REENTRY_COOLDOWN_H', 6, { min: 1 }),
      scorePass: r.num('A_SCORE_PASS', 80, { min: 80, max: 100 }),
      youngPass: r.num('A_YOUNG_PASS', 85, { min: 85, max: 100 }),
      healthWaitMin: r.num('A_HEALTH_WAIT_MIN', 60, { min: 0, max: 100 }),
      timeframeWaitMin: r.num('A_TIMEFRAME_WAIT_MIN', 65, { min: 0, max: 100 }),
      floorMissWait: r.bool('A_FLOOR_MISS_WAIT', false),
      costFloorK: r.num('A_COST_FLOOR_K', 1, { min: 1 }),
      ownSellMaxPct: r.num('A_OWN_SELL_MAX_PCT', 10, { min: 0, max: 25 }),
      exitSliceFlowPct: r.num('A_EXIT_SLICE_FLOW_PCT', 50, { gt: 0, max: 50 }),
      ceilingPct: r.num('A_CEILING_PCT', 25, { min: 0, max: 40 }),
      ceilingMaxQuote: r.num('A_CEILING_MAX_QUOTE', null, { gt: 0 }),
      positionCeilingPct: r.num('A_POSITION_CEILING_PCT', 100, { min: 0, max: 100 }),
      tranche1Pct: r.num('A_TRANCHE1_PCT', 25, { gt: 0, max: 25 }),
      tranche2Pct: r.num('A_TRANCHE2_PCT', 25, { min: 0, max: 25 }),
    },
    intel: {
      model: r.str('INTEL_MODEL', 'claude-opus-5-5'),
      everyMin: r.num('INTEL_EVERY_MIN', 10, { gt: 0 }),
      minGapSec: r.num('INTEL_MIN_GAP_SEC', 120, { min: 0 }),
      minConfidence: r.num('INTEL_MIN_CONFIDENCE', 0.5, { min: 0, max: 1 }),
      timeoutMs: r.num('INTEL_TIMEOUT_MS', 60_000, INT(1000)),
      dailyBudgetUsd: r.num('INTEL_DAILY_BUDGET_USD', 10, { min: 0 }),
      priceInPerMtok: r.num('INTEL_PRICE_IN_PER_MTOK', 4, { min: 0 }),
      priceOutPerMtok: r.num('INTEL_PRICE_OUT_PER_MTOK', 20, { min: 0 }),
      volHigh: r.num('VOL_HIGH', 0.03, { gt: 0 }),
      thinImpactBps: r.num('THIN_IMPACT_BPS', 100, { gt: 0 }),
      trendPct: r.num('TREND_PCT', 10, { gt: 0 }),
      // What Claude's read may do (src/intel/merge.js): true lets it stop trading (a manipulated or
      // unknown read, a pause, a side switched off); false makes it advise only (it shrinks sizes).
      // canShrink false: its size_mult no longer shrinks a trade either (its state still picks the row).
      canHalt: r.bool('INTEL_CAN_HALT', true),
      canShrink: r.bool('INTEL_CAN_SHRINK', true),
      maxPauseMin: r.num('INTEL_MAX_PAUSE_MIN', 120, INT(0, 120)),
    },
    learn: learnConfig(r, env),
    // Support mode (support spec 7): the deployment key and the overlay's settings. budgetPct is
    // taken when it is switched on; the others are read on every decision while it is on.
    support: {
      allowed: r.bool('SUPPORT_MODE_ALLOWED', false),
      budgetPct: r.num('SUPPORT_BUDGET_PCT', 10, { gt: 0, max: 25 }),
      bandFeeMult: r.num('SUPPORT_BAND_FEE_MULT', 1, { min: 1, max: 2 }),
      edgeBps: r.num('SUPPORT_EDGE_BPS', 10, { min: 0, max: 500 }),
      sellMult: r.num('SUPPORT_SELL_MULT', 1.5, { min: 1, max: 3 }),
      targetTokenPct: r.num('SUPPORT_TARGET_TOKEN_PCT', 60, { min: 50, max: 80 }),
      frontrunPct: r.num('SUPPORT_FRONTRUN_PCT', 80, { gt: 0, max: 100 }),
    },
    // Depth sizing (depth sizing spec 3). Off: every probe and trade is sized as before. On: the
    // largest trade is also capped by what the last depth probe says the pool takes at targetPct % of
    // the smaller of the effective MAX_IMPACT_BPS and the classifier's THIN_IMPACT_BPS, and the next
    // probe is taken at that size. Not a runtime limit: no limit changes, and a trade only gets smaller.
    depthSizing: {
      on: r.bool('SIZE_TO_DEPTH', false),
      targetPct: r.num('DEPTH_TARGET_PCT', 70, { gt: 0, max: 90 }),
    },
    // The burn (src/burn): a share of every filled trade's tokens owed to token.burn().
    burn: burnConfig(r),
    api: {
      port: r.num('PORT', 3200, INT(1, 65_535)),
      corsOrigins: r.list('CORS_ORIGINS'),
      operatorApiKey,
      publicRatePerMin: r.num('PUBLIC_RATE_PER_MIN', 120, INT(1)),
      // GET /api/stream: open streams per client address, and in all (429 past either).
      sseMaxPerIp: r.num('SSE_MAX_PER_IP', 5, INT(1)),
      sseMaxStreams: r.num('SSE_MAX_STREAMS', 200, INT(1)),
      // Express `trust proxy`: which hops' X-Forwarded-For to believe. Default: a loopback proxy.
      trustProxy: r.trustProxy('API_TRUST_PROXY'),
    },
    send: {
      perMin: r.num('SEND_PER_MIN', 9, INT(1)),
      gapMs: r.num('SEND_GAP_MS', 6500, INT(0)),
      approvalsPerMin: r.num('APPROVALS_PER_MIN', 4, INT(1)),
      transfersPerMin: r.num('TRANSFERS_PER_MIN', 9, INT(1)),
      receiptPollMs: r.num('RECEIPT_POLL_MS', 750, INT(1)),
      receiptTimeoutMs: r.num('RECEIPT_TIMEOUT_MS', 180_000, INT(1000)),
    },
  };
  // The agent must not buy and sell in the same pool nobody else trades: quiet buys and the unwind
  // are both made while the pool is quiet, so at most one of them may be on.
  if (config.quiet.enabled && config.unwind.enabled) fail('UNWIND', 'cannot be true together with QUIET_BUYS=true: switch one of them off');
  // Module B acts on the candle strategy's trades only, never beside a trade made in a quiet pool
  // or the support overlay it replaces (V2.0 8.1), and every trade answers organic flow of at
  // least CANDLE_MIN_FLOW_QUOTE (V2.0's B_MIN_FLOW_HYPE, above 0). Its baseline must be able to get
  // ready inside its lookback, and LOW's 30 minutes of history must be covered by the time WARMUP ends.
  const mb = config.moduleB;
  if (managed.mode !== 'off' && config.strategyMode !== 'candle') fail('MANAGED_TRADING_MODE', 'needs STRATEGY_MODE=candle');
  if (managed.mode === 'trade' && config.burn.bps > 0) fail('BURN_PCT', 'must be 0 with MANAGED_TRADING_MODE=trade to preserve purchased inventory');
  if (mb.on && config.strategyMode !== 'candle') fail('B_MODES', 'needs STRATEGY_MODE=candle: the modes act on the candle strategy\'s trades');
  if (mb.on && config.quiet.enabled) fail('B_MODES', 'cannot be true together with QUIET_BUYS=true: no trade in a quiet pool');
  if (mb.on && config.unwind.enabled) fail('B_MODES', 'cannot be true together with UNWIND=true: no trade in a quiet pool');
  if (mb.on && config.support.allowed) fail('B_MODES', 'cannot be true together with SUPPORT_MODE_ALLOWED=true: Module B replaces the support overlay');
  if (mb.on && managed.mode === 'off' && !(config.candle.minFlowQuote > 0)) fail('B_MODES', 'needs CANDLE_MIN_FLOW_QUOTE above 0 (design B_MIN_FLOW_HYPE, 0.5): no trade in a quiet pool');
  if (mb.baselineMinSamples > 2 * mb.baselineLookbackH) {
    fail('BASELINE_MIN_SAMPLES', `must be at most 2 x BASELINE_LOOKBACK_H (${2 * mb.baselineLookbackH}): a lookback holds 2 samples an hour, got ${mb.baselineMinSamples}`);
  }
  if (mb.lowHoldMin > mb.warmupAgeH * 60 - 30) {
    fail('B_LOW_HOLD_MIN', `must be at most B_WARMUP_AGE_H x 60 - 30 (${mb.warmupAgeH * 60 - 30}): LOW's history must be covered when WARMUP ends, got ${mb.lowHoldMin}`);
  }
  // Module A (Module A plan, Task 1; V2.0 9.2, 9.6, 9.7): a severe fall is deeper than a trigger,
  // the wait floors sit under the pass mark, and A_MIN_AGE_H falls inside the young period. With the
  // scores on, A_CEILING_MAX_QUOTE caps the planned sizes H1 and the cost floor read (V2.0 9.8).
  const ma = config.moduleA;
  if (!(ma.severePct > ma.triggerMinPct)) fail('A_SEVERE_PCT', `must be above A_TRIGGER_MIN_PCT (${ma.triggerMinPct}), got ${ma.severePct}`);
  if (!(ma.healthWaitMin < ma.scorePass)) fail('A_HEALTH_WAIT_MIN', `must be under A_SCORE_PASS (${ma.scorePass}), got ${ma.healthWaitMin}`);
  if (!(ma.timeframeWaitMin < ma.scorePass)) fail('A_TIMEFRAME_WAIT_MIN', `must be under A_SCORE_PASS (${ma.scorePass}), got ${ma.timeframeWaitMin}`);
  if (ma.minAgeH > ma.fullAgeDays * 24) fail('A_MIN_AGE_H', `must be at most A_FULL_AGE_DAYS x 24 (${ma.fullAgeDays * 24}), got ${ma.minAgeH}`);
  if (ma.on && ma.ceilingMaxQuote === null) {
    fail('A_CEILING_MAX_QUOTE', 'required when A_SCORES=true (design A_CEILING_MAX_HYPE, pilot 10): it caps the planned sizes the scores read');
  }
  // Keys never show in JSON.stringify, Object.keys or a spread of the config.
  Object.defineProperty(config, 'keys', { value: keys, enumerable: false });
  return deepFreeze(config);
}

module.exports = { loadConfig, redactUrl, ConfigError, LIMIT_ENV, DEFAULT_RPC, DEFAULT_REGISTRY, OPERATOR_KEY_MIN };
