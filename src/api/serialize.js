'use strict';
const { formatUnits } = require('ethers');
const { shortHash } = require('../market/price');
const { activePauses } = require('../db/state');
const { modeOf, fundingLive, limitBounds, clampLimits } = require('../agent/commands');
const { intelView } = require('../db/intel');

// What the API shows (spec 8): amounts as decimal strings in token units plus `*Raw` integer
// strings, times as ISO 8601 UTC, traders as short hashes, never a key, signed bytes or a full
// trader address. Each view is used by its REST route and by the matching SSE event.

const PAPER_BIAS = 'Paper fills are priced on the real pool a few seconds after each decision, but they do not move it: paper results leave out our own price impact on later trades.';
const ALIVE_MS = 30_000;
// A 20-byte hex address on its own, not part of a longer hex string (a tx hash).
const ADDRESS = /(?<![0-9a-fA-Fx])0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/g;

const iso = (d) => (d === null || d === undefined ? null : new Date(d).toISOString());
const str = (raw) => (raw === null || raw === undefined ? null : String(raw));
const human = (raw, decimals) => (raw === null || raw === undefined || !Number.isInteger(decimals) ? null : formatUnits(BigInt(raw), decimals));
const num = (x) => (typeof x === 'number' && Number.isFinite(x) ? x : null);

// bigint → string, Date → ISO, ObjectId → hex, `_id` dropped. Everything else as it is.
function toJson(v) {
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Date) return v.toISOString();
  if (Array.isArray(v)) return v.map(toJson);
  if (v && typeof v === 'object') {
    if (typeof v.toHexString === 'function') return v.toHexString();
    const out = {};
    for (const [k, x] of Object.entries(v)) if (k !== '_id') out[k] = toJson(x);
    return out;
  }
  return v;
}

// Every address inside a value becomes its short hash.
function scrub(v) {
  if (typeof v === 'string') return v.replace(ADDRESS, (a) => shortHash(a));
  if (Array.isArray(v)) return v.map(scrub);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = scrub(x);
    return out;
  }
  return v;
}

// Free text the agent stored from an exception (ethers messages embed request URLs, which may carry
// an API key, and signed transaction bytes): URLs and long hex runs are replaced, addresses hashed,
// the length capped. A tx hash (64 hex) is left alone.
const URL_RE = /[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;
const LONG_HEX = /(?:0x)?[0-9a-fA-F]{65,}/g;
const MAX_ERROR = 300;
function safeError(v) {
  if (typeof v !== 'string') return v ?? null;
  const out = scrub(v.replace(URL_RE, '[url]').replace(LONG_HEX, '[hex]'));
  return out.length > MAX_ERROR ? `${out.slice(0, MAX_ERROR)}...` : out;
}
// safeError on every string inside a value (a check's detail may be text or an object).
function safeDeep(v) {
  if (typeof v === 'string') return safeError(v);
  if (Array.isArray(v)) return v.map(safeDeep);
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = safeDeep(x);
    return out;
  }
  return v;
}

// The effective state's reasons: Claude's free text (public, attacker-influenced market data goes
// into it), so each goes through safeError like any stored error. Anything but a list is [].
const reasonsView = (r) => (Array.isArray(r) ? safeDeep(toJson(r)) : []);

const dec = (pool, which) => (pool ? pool[which] : null);
const inDecimals = (side, pool) => dec(pool, side === 'sell' ? 'tokenDecimals' : 'quoteDecimals');
const outDecimals = (side, pool) => dec(pool, side === 'sell' ? 'quoteDecimals' : 'tokenDecimals');

function statusView({ config, state, effectiveState = null, nowMs }) {
  const s = state || {};
  const info = s.info || {};
  const switches = { swaps: Boolean(s.switches && s.switches.swaps), funding: Boolean(s.switches && s.switches.funding) };
  const tradingWallet = info.tradingAddress || null;
  const mode = modeOf({ config, state: { switches }, tradingAddress: tradingWallet });
  const active = activePauses({ pauses: s.pauses || {}, kill: s.kill || null }, nowMs).filter((p) => p.by !== 'kill');
  const lastTickAt = s.lastTickAt ? new Date(s.lastTickAt) : null;
  const pool = info.pool || null;
  return {
    version: info.version || null,
    mode,
    switches: {
      swaps: { env: config.live.swapsAllowed, runtime: switches.swaps, live: mode === 'live' },
      funding: {
        env: config.live.fundingAllowed && config.funding.mode !== 'off', runtime: switches.funding,
        live: fundingLive({ config, state: { switches } }) && Boolean(tradingWallet), mode: config.funding.mode,
      },
    },
    paused: active.length > 0,
    pauses: active.map((p) => ({ by: p.by, reason: p.reason ?? null, until: iso(p.until) })),
    killed: Boolean(s.kill),
    kill: s.kill ? { reason: s.kill.reason, at: iso(s.kill.at), by: s.kill.by === 'agent' ? 'agent' : 'operator' } : null,
    token: config.token,
    pool: pool ? {
      poolId: pool.poolId, hook: pool.hook, quote: pool.quote, quoteIsNative: pool.quoteIsNative,
      quoteSymbol: pool.quoteSymbol, tokenSymbol: pool.tokenSymbol, quoteDecimals: pool.quoteDecimals, tokenDecimals: pool.tokenDecimals,
    } : null,
    quoteSymbol: pool ? pool.quoteSymbol : null,
    tradingWallet,
    effectiveState,
    intel: { enabled: Boolean(config.anthropicApiKey), model: config.anthropicApiKey ? config.intel.model : null },
    paper_bias: PAPER_BIAS,
    agent: { alive: lastTickAt ? nowMs - lastTickAt.getTime() <= ALIVE_MS : false, lastTickAt: iso(lastTickAt), startedAt: iso(s.startedAt) },
  };
}

// One snapshot. `depth` is the probe of that tick or null; GET /api/market passes the latest probe.
function marketView(s, { depth = null } = {}) {
  const probe = depth || (s.depth ? { at: s.at, depth: s.depth } : null);
  return {
    at: iso(s.at),
    blockNumber: s.blockNumber,
    blockTime: s.blockTime,
    mid: num(s.mid),
    ref: num(s.ref),
    d: num(s.d),
    fee: { totalPips: s.totalFee, buyPips: s.buyFee, totalPct: s.totalFee / 1e4, buyPct: s.buyFee / 1e4 },
    antiSnipe: {
      active: s.buyFee > s.totalFee || s.earlyBuyFeeUntil > s.blockTime,
      until: s.earlyBuyFeeUntil > 0 ? iso(s.earlyBuyFeeUntil * 1000) : null,
    },
    tick: s.tick,
    activeLiquidity: str(s.activeLiquidity),
    depth: probe ? toJson(probe.depth) : null,
    depthAt: probe ? iso(probe.at) : null,
    metrics: toJson(s.metrics || null),
    state: {
      rules: s.rulesState ?? null,
      effective: s.effectiveState ?? null,
      source: s.effective ? s.effective.source : null,
      reasons: s.effective ? reasonsView(s.effective.reasons) : [],
    },
    valuation: s.valuation ? {
      mode: s.valuation.mode, capitalQuote: num(s.valuation.capitalQuote), tokenValueShare: num(s.valuation.tokenValueShare), unrealizedQuote: num(s.valuation.unrealizedQuote),
    } : null,
  };
}

function historyPoint(p) {
  return { at: iso(p.at), mid: num(p.mid), ref: num(p.ref), d: num(p.d), state: p.effectiveState ?? null };
}

function swapView(s, pool) {
  return {
    cursor: `${s.blockNumber}:${s.logIndex}`,
    txHash: s.txHash,
    logIndex: s.logIndex,
    blockNumber: s.blockNumber,
    blockTime: s.blockTime,
    at: iso(s.blockTime * 1000),
    side: s.side,
    trader: s.trader ? shortHash(s.trader) : null,
    ours: Boolean(s.ours),
    quote: human(s.quoteRaw, dec(pool, 'quoteDecimals')),
    quoteRaw: str(s.quoteRaw),
    token: human(s.tokenRaw, dec(pool, 'tokenDecimals')),
    tokenRaw: str(s.tokenRaw),
    priceAfter: num(s.priceAfter),
    fee: human(s.feeRaw, dec(pool, 'quoteDecimals')),
    feeRaw: str(s.feeRaw),
  };
}

function anomalyView(a, nowMs) {
  return {
    id: a._id ? toJson(a._id) : null,
    type: a.type,
    severity: a.severity,
    key: scrub(a.key),
    evidence: scrub(toJson(a.evidence || {})),
    at: iso(a.at),
    expiresAt: iso(a.expiresAt),
    live: a.expiresAt ? new Date(a.expiresAt).getTime() > nowMs : false,
  };
}

function proposalView(p, pool) {
  return {
    action: p.action,
    reason: p.reason ?? null,
    state: p.state ?? null,
    d: num(p.d),
    t: num(p.t),
    amountIn: human(p.amountInRaw, inDecimals(p.action, pool)),
    amountInRaw: str(p.amountInRaw),
    amountInQuote: num(p.amountInQuote),
    expectedOut: human(p.expectedOutRaw, outDecimals(p.action, pool)),
    expectedOutRaw: str(p.expectedOutRaw),
    minOut: human(p.minOutRaw, outDecimals(p.action, pool)),
    minOutRaw: str(p.minOutRaw),
    impactBps: num(p.impactBps),
    feePips: p.feePips ?? null,
    blockNumber: p.blockNumber ?? null,
    blockTime: p.blockTime ?? null,
  };
}

function decisionView(d, pool) {
  return {
    id: d.id,
    at: iso(d.at),
    mode: d.mode,
    blockNumber: d.blockNumber ?? null,
    mid: num(d.mid),
    ref: num(d.ref),
    outcome: d.outcome,
    error: safeError(d.error ?? null),
    tradeId: d.tradeId ?? null,
    effective: d.effective ? { state: d.effective.state, source: d.effective.source, reasons: reasonsView(d.effective.reasons) } : null,
    proposal: d.proposal ? proposalView(d.proposal, pool) : null,
    checks: (d.checks || []).map((c) => ({ ok: Boolean(c.ok), code: c.code, detail: safeDeep(toJson(c.detail ?? null)) })),
  };
}

function tradeView(t, pool) {
  const side = t.side;
  const qd = dec(pool, 'quoteDecimals');
  return {
    id: t.id,
    mode: t.mode,
    decisionId: t.decisionId ?? null,
    side,
    status: t.status,
    at: iso(t.at),
    blockNumber: t.blockNumber ?? null,
    blockTime: t.blockTime ?? null,
    txHash: t.txHash ?? null,
    amountIn: human(t.amountInRaw, inDecimals(side, pool)),
    amountInRaw: str(t.amountInRaw),
    amountOut: human(t.amountOutRaw, outDecimals(side, pool)),
    amountOutRaw: str(t.amountOutRaw),
    quote: human(t.quoteRaw, qd),
    quoteRaw: str(t.quoteRaw),
    token: human(t.tokenRaw, dec(pool, 'tokenDecimals')),
    tokenRaw: str(t.tokenRaw),
    price: num(t.price),
    expectedOut: human(t.expectedOutRaw, outDecimals(side, pool)),
    expectedOutRaw: str(t.expectedOutRaw),
    minOut: human(t.minOutRaw, outDecimals(side, pool)),
    minOutRaw: str(t.minOutRaw),
    slippageBps: num(t.slippageBps),
    impactBps: num(t.impactBps),
    fee: human(t.feeRaw, qd),
    feeRaw: str(t.feeRaw),
    gasWei: str(t.gasWei),
    gasHype: human(t.gasWei, 18),
    // A live trade still pending whose fill could not be read after 10 attempts: trading stays
    // blocked behind it until it is settled (final review item 3).
    stuck: Boolean(t.stuck),
    error: safeError(t.error ?? null),
  };
}

// The portfolio of one mode, valued at the latest snapshot when that snapshot is of this mode.
function pnlView(p, { mode, pool, snapshot = null }) {
  const v = snapshot && snapshot.valuation && snapshot.valuation.mode === mode ? snapshot.valuation : null;
  const today = p.today || {};
  return {
    mode,
    quoteSymbol: pool ? pool.quoteSymbol : null,
    tokenSymbol: pool ? pool.tokenSymbol : null,
    quote: human(p.quoteRaw, dec(pool, 'quoteDecimals')),
    quoteRaw: str(p.quoteRaw),
    token: human(p.tokenRaw, dec(pool, 'tokenDecimals')),
    tokenRaw: str(p.tokenRaw),
    avgCost: num(p.avgCost),
    realizedQuote: num(p.realizedQuote),
    unrealizedQuote: v ? num(v.unrealizedQuote) : null,
    capitalQuote: v ? num(v.capitalQuote) : null,
    tokenValueShare: v ? num(v.tokenValueShare) : null,
    valuedAt: v ? iso(snapshot.at) : null,
    feesQuote: num(p.feesQuote),
    gasWei: str(p.gasWei),
    gasHype: human(p.gasWei, 18),
    selfRebateQuote: num(p.selfRebateQuote),
    fundingQuote: num(p.fundingQuote),
    peakCapitalQuote: num(p.peakCapitalQuote),
    dayStartCapitalQuote: num(p.dayStartCapitalQuote),
    day: p.day ?? null,
    today: { realizedQuote: num(today.realizedQuote) ?? 0, feesQuote: num(today.feesQuote) ?? 0, gasWei: str(today.gasWei ?? '0'), trades: today.trades ?? 0 },
    updatedAt: iso(p.updatedAt),
  };
}

function dailyView(r) {
  const start = num(r.startCapitalQuote);
  const end = num(r.endCapitalQuote);
  return {
    day: r.day,
    startCapitalQuote: start,
    endCapitalQuote: end,
    pnlQuote: start !== null && end !== null ? end - start : null,
    realizedQuote: num(r.realizedQuote),
    feesQuote: num(r.feesQuote),
    gasWei: str(r.gasWei),
    gasHype: human(r.gasWei, 18),
    trades: r.trades ?? 0,
  };
}

function fundingView(f, pool) {
  const qd = dec(pool, 'quoteDecimals');
  return {
    id: f.id,
    mode: f.mode,
    at: iso(f.at),
    status: f.status,
    claimed: human(f.claimedRaw, qd),
    claimedRaw: str(f.claimedRaw),
    toTrading: human(f.toTradingRaw, qd),
    toTradingRaw: str(f.toTradingRaw),
    toOwner: human(f.toOwnerRaw, qd),
    toOwnerRaw: str(f.toOwnerRaw),
    steps: (f.steps || []).map((x) => ({ name: x.name, hash: x.hash ?? null, status: x.status })),
    error: safeError(f.error ?? null),
  };
}

function commandView(c) {
  return {
    id: c.id, type: c.type, body: safeDeep(toJson(c.body ?? {})), by: c.by ?? null, at: iso(c.at),
    status: c.status, result: safeDeep(toJson(c.result ?? null)), appliedAt: iso(c.appliedAt),
  };
}

// The runtime limits and how far each may go: published so anyone can see how the agent is bounded.
// The stored values are re-clamped to this environment first (clampLimits, as the agent does at
// start), so a value past a ceiling lowered by a redeploy is never published, even before the agent
// has restarted and saved the clamped limits.
function limitsView({ config, state }) {
  const { limits } = clampLimits(state && state.limits, config);
  const out = {};
  for (const [k, b] of Object.entries(limitBounds(config))) {
    out[k] = b.moreCareful === 'lower'
      ? { value: limits[k] ?? null, moreCareful: 'lower', ceiling: b.ceiling, ceilingEnv: b.env }
      : { value: limits[k] ?? null, moreCareful: 'higher', floor: b.floor, floorEnv: b.env };
  }
  return { limits: out };
}

// A stored intel document (or the already-public view the agent emits) as the public JSON: the
// intelView fields only, so Claude's raw input and output never leave the server.
const publicIntel = (view) => ({
  ...scrub(toJson(view)), reasons: reasonsView(view.reasons), risk_flags: reasonsView(view.risk_flags), error: safeError(view.error ?? null),
});
const intelJson = (doc) => publicIntel(intelView(doc));

// One `events` row as the SSE frame's { id, type, data }. `data` is the same object the matching
// REST route returns for one item; `status` adds the `command` or `reason` that caused it.
function eventView(ev, { config, pool, nowMs }) {
  const d = ev.data || {};
  let data;
  switch (ev.type) {
    case 'tick': data = marketView(d); break;
    case 'decision': data = decisionView(d, pool); break;
    case 'trade': data = tradeView(d, pool); break;
    case 'anomaly': data = anomalyView(d, nowMs); break;
    case 'funding': data = fundingView(d, pool); break;
    case 'intel': data = publicIntel(d); break; // the agent emits intelView(doc) already
    case 'status':
      data = { ...statusView({ config, state: d.state, effectiveState: d.effectiveState ?? null, nowMs }), command: toJson(d.command ?? null), reason: d.reason ?? null };
      break;
    default: data = scrub(toJson(d));
  }
  return { id: ev.seq, type: ev.type, data };
}

module.exports = {
  toJson, scrub, safeError, reasonsView, statusView, marketView, historyPoint, swapView, anomalyView, decisionView, tradeView, pnlView, dailyView,
  fundingView, commandView, limitsView, eventView, intelJson, PAPER_BIAS, ALIVE_MS,
};
