'use strict';
const { formatUnits } = require('ethers');
const { URL_RE } = require('../redact');
const { shortHash } = require('../market/price');
const { activePauses } = require('../db/state');
const { modeOf, fundingLive } = require('../agent/commands');
const { limitBounds, clampLimits } = require('../risk/limits');
const { intelView } = require('../db/intel');
const { strategyStateOf, BASELINE_ID } = require('../strategy/versions');
const { readSupport, floorQuote, budgetLeftQuote } = require('../engine/support');
const { outstandingRaw, BurnInvariantError } = require('../burn/math');
const { MODES, CAUSES, RISK_GROUPS } = require('../engine/moduleB');
const MA = require('../engine/moduleA');
const MAS = require('../engine/moduleAScores');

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
const LONG_HEX = /(?:0x)?[0-9a-fA-F]{65,}/g;
// Node's DNS and socket errors name the host they could not reach, which may be a private RPC node.
// ENOTFOUND and EAI_AGAIN are followed by a host; the others only when the token looks like host:port or a dotted name.
const HOST_RE = /\b(ENOTFOUND|EAI_AGAIN|(?:ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH)(?=\s+[^\s]*[.:]))\s+[^\s"'`<>,;()]+/g;
// undici's Connect Timeout Error: "(attempted address: node.example:443, timeout: 10000ms)", or with
// autoSelectFamily "(attempted addresses: a:443, b:443, timeout: 10000ms)" (final review L39, M1);
// and "hostname=..." / "host: ...".
const ATTEMPTED_RE = /\(attempted address(?:es)?: [^)]*\)/g;
const HOST_FIELD_RE = /\b(host(?:name)?)\s*[=:]\s*[^\s"'`<>,;()]+/gi;
const MAX_ERROR = 300;
// `max` is the cap: stage 1's 300 unless a caller allows more (Claude's prose, stage 2).
function safeError(v, max = MAX_ERROR) {
  if (typeof v !== 'string') return v ?? null;
  const out = scrub(v.replace(URL_RE, '[url]').replace(HOST_RE, '$1 [host]').replace(ATTEMPTED_RE, '(attempted address: [host])').replace(HOST_FIELD_RE, '$1=[host]').replace(LONG_HEX, '[hex]'));
  return out.length > max ? `${out.slice(0, max)}...` : out;
}
// safeError on every string inside a value (a check's detail may be text or an object).
function safeDeep(v, max = MAX_ERROR) {
  if (typeof v === 'string') return safeError(v, max);
  if (Array.isArray(v)) return v.map((x) => safeDeep(x, max));
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[k] = safeDeep(x, max);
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

// Support mode (support spec 9), in GET /api/status and the `support` event. Always there: before it
// was ever on, `on` is false and every other field null, and a stored support that cannot be read
// shows the same (it is off). Public: no `by`, no `fundingKeys`. The floor and budgetLeftQuote come
// from the helpers in engine/support.js, which take what readSupport returns; budgetLeftQuote is the
// capital of the agent's last valuation less the floor, never below 0.
function supportView(stored) {
  const s = readSupport(stored);
  if (!s) return { on: false, since: null, budgetPct: null, startQuote: null, floorQuote: null, budgetLeftQuote: null, feesInQuote: null, offAt: null, offReason: null };
  return {
    on: s.on,
    since: iso(s.since),
    budgetPct: num(s.budgetPct),
    startQuote: num(s.startQuote),
    floorQuote: num(floorQuote(s)),
    budgetLeftQuote: num(budgetLeftQuote(s)),
    feesInQuote: num(s.feesInQuote),
    offAt: iso(s.offAt),
    offReason: safeError(s.offReason),
  };
}

// Depth sizing (depth sizing spec 6), in GET /api/status and the status event. Always there. `on` is
// this deployment's SIZE_TO_DEPTH; while it is off every other field is null, whatever a run with
// it on left in the state. While it is on, the values the agent stored at its last tick
// (state.depthSizing): the target impact, the 1x amount of the probe the caps come from, and the
// cap per side, each null when unknown (or not a finite number).
const DEPTH_SIZING_OFF = Object.freeze({ on: false, targetBps: null, probeQuote: null, buyCapQuote: null, sellCapQuote: null });
function depthSizingView(config, stored) {
  if (!(config && config.depthSizing && config.depthSizing.on === true)) return { ...DEPTH_SIZING_OFF };
  const s = stored !== null && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
  return { on: true, targetBps: num(s.targetBps), probeQuote: num(s.probeQuote), buyCapQuote: num(s.buyCapQuote), sellCapQuote: num(s.sellCapQuote) };
}

// Module B's modes (Module B plan; V2.0 8.2), in GET /api/status, the status event and each decision.
// Always there in the status. `on` is this deployment's B_MODES (this server's .env, which must be
// the agent's); while it is off every other field is null, whatever a run with it on left in the
// state. While it is on, what the agent stored at its last change (state.moduleB). A value this view
// does not know shows as null, and a cause it does not know is left out: only enum values and
// numbers are shown.
const MODULE_B_OFF = Object.freeze({ on: false, mode: null, group: null, causes: null, since: null, tradeFrom: null, baseline: null, inputs: null });
const plainObject = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
// A time as ISO 8601, or null when it is not one (iso() throws on an invalid date).
function isoOf(d) {
  if (d === null || d === undefined) return null;
  const t = new Date(d).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : null;
}
const secIso = (sec) => (typeof sec === 'number' && Number.isFinite(sec) ? isoOf(sec * 1000) : null);
const causesView = (c) => (Array.isArray(c) ? CAUSES.filter((x) => c.includes(x)) : []);
// The mode, and in RISK its group; the causes in CAUSES' order.
function modeView(b) {
  const mode = MODES.includes(b.mode) ? b.mode : null;
  return { mode, group: mode === 'risk' && RISK_GROUPS.includes(b.group) ? b.group : null, causes: causesView(b.causes) };
}
function moduleBView(config, stored) {
  if (!(config && config.moduleB && config.moduleB.on === true)) return { ...MODULE_B_OFF };
  const s = plainObject(stored) ? stored : {};
  const b = plainObject(s.baseline) ? s.baseline : null;
  const i = plainObject(s.inputs) ? s.inputs : null;
  return {
    on: true,
    ...modeView(s),
    since: isoOf(s.since),
    tradeFrom: secIso(s.tradeFromSec),
    baseline: b ? { ready: b.ready === true, samples: num(b.samples), median: num(b.median), mad: num(b.mad), base: num(b.base) } : null,
    inputs: i ? {
      at: secIso(i.at), v30: num(i.v30), ns30: num(i.ns30), i30: num(i.i30), n30: num(i.n30), sellers30: num(i.sellers30), runs30: num(i.runs30), hi30: num(i.hi30), p: num(i.p),
    } : null,
  };
}
// A decision's mode, or null on one made with B_MODES off (it has no such field).
const decisionModuleB = (b) => (plainObject(b) ? modeView(b) : null);

// Module A's scores (Module A plan, Task 10; V2.0 9.2-9.7), watch-only. In GET /api/status and the
// status event it is always there; with A_SCORES off every field but `on` is null, whatever the
// state holds. With it on, the last minute the agent recorded (state.moduleA.last) and the open
// episode. One evaluation (a module_scores row) is one GET /api/module-a/evaluations item and one
// module_a event. Only enum values this view knows, finite numbers and times are shown: anything
// else is null, and a list entry it does not know is left out. A chain minute j shows as the end of
// that minute, when its close is taken.
const MODULE_A_OFF = Object.freeze({ on: false, id: null, minute: null, outcome: null, reason: null, verdict: null, health: null, timeframe: null, mark: null, young: null, episode: null });
const bool = (x) => (typeof x === 'boolean' ? x : null);
const intOf = (x) => (Number.isInteger(x) ? x : null);
const oneOf = (list, x) => (list.includes(x) ? x : null);
const someOf = (list, xs) => (Array.isArray(xs) ? list.filter((x) => xs.includes(x)) : []);
const minuteEnd = (j) => (Number.isInteger(j) ? secIso((j + 1) * 60) : null);
function episodeView(e) {
  if (!(plainObject(e) && Number.isInteger(e.id) && e.id >= 1)) return null;
  return {
    id: e.id, state: oneOf(MA.STATES, e.state), triggerAt: secIso(e.triggerSec), high: num(e.high), highAt: minuteEnd(e.highMinute), low: num(e.low), d: num(e.d),
    dmax: num(e.dmax), severe: bool(e.severe), severeAt: secIso(e.severeSec), eligibleAt: secIso(e.eligibleSec), endedAt: secIso(e.endedSec),
    endReason: oneOf(MA.END_REASONS, e.endReason),
  };
}
function moduleAView(config, stored) {
  if (!(config && config.moduleA && config.moduleA.on === true)) return { ...MODULE_A_OFF };
  const s = plainObject(stored) ? stored : {};
  const l = plainObject(s.last) ? s.last : {};
  return {
    on: true, id: intOf(l.id), minute: secIso(l.t), outcome: oneOf(MA.OUTCOMES, l.outcome), reason: oneOf(MA.REASONS, l.reason), verdict: oneOf(MA.VERDICTS, l.verdict),
    health: num(l.health), timeframe: num(l.timeframe), mark: num(l.mark), young: bool(l.young), episode: episodeView(s.episode),
  };
}
const triggerView = (t) => (plainObject(t) ? {
  high: num(t.high), highAt: minuteEnd(t.highMinute), close: num(t.close), d: num(t.d), dmax: num(t.dmax), opened: bool(t.opened), reasons: someOf(MA.TRIGGER_REASONS, t.reasons),
} : null);
const changeView = (c) => (plainObject(c) ? { from: oneOf(MA.STATES, c.from), to: oneOf(MA.STATES, c.to), reason: oneOf(MA.END_REASONS, c.reason) } : null);
// Health: the eleven metrics of the score table, each { value, points, reason }; h8 adds silentMin.
function healthView(h) {
  if (!plainObject(h)) return null;
  const m = plainObject(h.metrics) ? h.metrics : {};
  const metric = (k) => {
    const x = plainObject(m[k]) ? m[k] : {};
    const out = { value: num(x.value), points: num(x.points), reason: oneOf(MAS.WHY, x.reason) };
    if (k === 'h8') out.silentMin = num(x.silentMin);
    return out;
  };
  return { total: num(h.total), metrics: Object.fromEntries(Object.keys(MAS.HEALTH).map((k) => [k, metric(k)])) };
}
// Timeframe: the six segments s1 to s6.
function timeframeView(t) {
  if (!plainObject(t)) return null;
  const segs = plainObject(t.segments) ? t.segments : {};
  const seg = (k) => {
    const x = plainObject(segs[k]) ? segs[k] : {};
    return {
      points: num(x.points), weight: num(x.weight), reason: oneOf(MAS.WHY, x.reason), short: bool(x.short), dropped: bool(x.dropped), held: bool(x.held),
      low: num(x.low), ref: num(x.ref), value: num(x.value),
    };
  };
  return { total: num(t.total), young: bool(t.young), s5Held: bool(t.s5Held), s6Held: bool(t.s6Held), segments: Object.fromEntries(MAS.SEGMENTS.map((s) => [s.key, seg(s.key)])) };
}
const costView = (c) => (plainObject(c) ? {
  f: num(c.f), block: intOf(c.block), qPlan: num(c.qPlan), iBuy: num(c.iBuy), iBuySource: oneOf(['probe', 'cap'], c.iBuySource), rtc: num(c.rtc), k: num(c.k), floor: num(c.floor),
} : null);
const sizingView = (z) => (plainObject(z) ? {
  capitalQuote: num(z.capitalQuote), ceiling: num(z.ceiling), position: num(z.position), n1: num(z.n1), n2: num(z.n2), W: num(z.W), qPlan: num(z.qPlan),
} : null);
function moduleAEvaluationView(row) {
  const r = plainObject(row) ? row : {};
  return {
    id: intOf(r.id), at: isoOf(r.at), minute: secIso(r.t), mode: oneOf(['paper', 'live'], r.mode),
    scoreVersion: typeof r.scoreVersion === 'string' && /^a\d+\.\d+$/.test(r.scoreVersion) ? r.scoreVersion : null,
    outcome: oneOf(MA.OUTCOMES, r.outcome), reason: oneOf(MA.REASONS, r.reason), ageH: num(r.ageSec) === null ? null : r.ageSec / 3600, young: bool(r.young), mark: num(r.mark),
    trigger: triggerView(r.trigger), episode: episodeView(r.episode), change: changeView(r.change), health: healthView(r.health), timeframe: timeframeView(r.timeframe),
    cost: costView(r.cost), sizing: sizingView(r.sizing), ownShare: num(r.ownShare), blocks: someOf(MA.BLOCKS, r.blocks), vetoes: someOf(MA.VETOES, r.vetoes),
    verdict: oneOf(MA.VERDICTS, r.verdict), unchecked: someOf(MA.UNCHECKED, r.unchecked),
  };
}

function managedView(s) {
  if (!s) return null;
  return {
    profile: s.profile === 'trade' ? 'trade' : 'observe',
    asOfBlock: num(s.asOfBlock),
    buyEligible: Boolean(s.buyEligible), buyPaused: Boolean(s.buyPaused), sellPaused: Boolean(s.sellPaused),
    buyReason: safeError(s.buyReason ?? null), sellReason: safeError(s.sellReason ?? null),
    high24h: num(s.high24h), drawdownPct: num(s.drawdownPct),
    recovery: s.recovery ? {
      higherLow: Boolean(s.recovery.higherLow), sustainedLift: Boolean(s.recovery.sustainedLift),
      pressureEased: Boolean(s.recovery.pressureEased), severeDay: Boolean(s.recovery.severeDay),
      recovered: Boolean(s.recovery.recovered),
    } : null,
    fundingAvailable: Boolean(s.fundingAvailable), eligibleFeeQuote: num(s.eligibleFeeQuote), averageEntry: num(s.averageEntry),
    candidate: ['buy', 'sell', 'wait'].includes(s.candidate) ? s.candidate : null,
    candidateReason: safeError(s.candidateReason ?? null),
    claudeIntelId: num(s.claudeIntelId),
    liquidity: s.liquidity ? { action: safeError(s.liquidity.action), reason: safeError(s.liquidity.reason), open: Boolean(s.liquidity.open) } : null,
  };
}

function statusView({ config, state, effectiveState = null, nowMs }) {
  const s = state || {};
  const info = s.info || {};
  const switches = { swaps: Boolean(s.switches && s.switches.swaps), funding: Boolean(s.switches && s.switches.funding) };
  const learning = Boolean(s.switches && s.switches.learning);
  const tradingWallet = info.tradingAddress || null;
  const mode = modeOf({ config, state: { switches }, tradingAddress: tradingWallet });
  const active = activePauses({ pauses: s.pauses || {}, kill: s.kill || null }, nowMs).filter((p) => p.by !== 'kill');
  const lastTickAt = s.lastTickAt ? new Date(s.lastTickAt) : null;
  const pool = info.pool || null;
  const st = strategyStateOf(s);
  return {
    version: info.version || null,
    mode,
    switches: {
      swaps: { env: config.live.swapsAllowed, runtime: switches.swaps, live: mode === 'live' },
      funding: {
        env: config.live.fundingAllowed && config.funding.mode !== 'off', runtime: switches.funding,
        live: fundingLive({ config, state: { switches } }) && Boolean(tradingWallet), mode: config.funding.mode,
      },
      // Auto mode's two keys (stage 2 spec 9): the deployment's and the operator's. It never changes `mode`.
      learning: { env: config.learn.autoAllowed, runtime: learning, live: config.learn.autoAllowed && learning },
    },
    strategy: {
      active: st.activeId,
      shadow: st.shadowId,
      probation: st.probation ? { previousId: st.probation.previousId, until: iso(st.probation.until) } : null,
    },
    paused: active.length > 0,
    pauses: active.map((p) => ({ by: p.by, reason: safeError(p.reason ?? null), until: iso(p.until) })),
    killed: Boolean(s.kill),
    kill: s.kill ? { reason: safeError(s.kill.reason), at: iso(s.kill.at), by: s.kill.by === 'agent' ? 'agent' : 'operator' } : null,
    support: supportView(s.support),
    depthSizing: depthSizingView(config, s.depthSizing),
    moduleB: moduleBView(config, s.moduleB),
    moduleA: moduleAView(config, s.moduleA),
    ...(config.managed && config.managed.mode !== 'off' ? { managed: managedView(s.managedTrading?.summary) } : {}),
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

// `owners`: the owner's wallets, lowercased (ownerWallets in public.js); its swaps say `owner: true`.
function swapView(s, pool, owners = null) {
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
    owner: Boolean(owners && typeof s.trader === 'string' && owners.has(s.trader.toLowerCase())),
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
    versionId: d.versionId ?? null,
    blockNumber: d.blockNumber ?? null,
    mid: num(d.mid),
    ref: num(d.ref),
    outcome: d.outcome,
    error: safeError(d.error ?? null),
    tradeId: d.tradeId ?? null,
    effective: d.effective ? { state: d.effective.state, source: d.effective.source, reasons: reasonsView(d.effective.reasons) } : null,
    moduleB: decisionModuleB(d.moduleB),
    ...(d.managed ? { managed: managedView(d.managed) } : {}),
    proposal: d.proposal ? proposalView(d.proposal, pool) : null,
    checks: (d.checks || []).map((c) => ({ ok: Boolean(c.ok), code: c.code, detail: safeDeep(toJson(c.detail ?? null)) })),
  };
}

function tradeView(t, pool) {
  const side = t.side;
  const qd = dec(pool, 'quoteDecimals');
  // A live trade whose swap never went out, as resolvePendingTrades books it (rehearsal E,
  // 2026-12-08): its hash is of bytes never broadcast, which no explorer has, so none is served.
  // Only that flag on a reverted live trade says so: a trade stored before it, or one it does not
  // fit, is served with its hash and notSent false.
  const notSent = t.notSent === true && t.mode === 'live' && t.status === 'reverted';
  return {
    id: t.id,
    mode: t.mode,
    decisionId: t.decisionId ?? null,
    versionId: t.versionId ?? null,
    side,
    status: t.status,
    at: iso(t.at),
    blockNumber: t.blockNumber ?? null,
    blockTime: t.blockTime ?? null,
    txHash: notSent ? null : (t.txHash ?? null),
    notSent,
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
    // Written by the learner (stage 2 spec 6): the markouts once all three are due, the cost at once.
    markouts: t.markouts ? { m1: num(t.markouts.m1), m5: num(t.markouts.m5), m30: num(t.markouts.m30) } : null,
    costBps: num(t.costBps),
    fee: human(t.feeRaw, qd),
    feeRaw: str(t.feeRaw),
    gasWei: str(t.gasWei),
    gasHype: human(t.gasWei, 18),
    // A live trade still pending whose fill could not be read after 10 attempts: trading stays
    // blocked behind it until it is settled (final review item 3).
    stuck: Boolean(t.stuck),
    error: safeError(t.error ?? null),
    // 'operator' on a stuck trade the operator settled (trade_settle; hardening Task 3), else null.
    // The reason they gave stays in the trade and in the command, not here.
    settledBy: t.settledBy === 'operator' ? 'operator' : null,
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

// One burn (src/burn): a live one is token.burn(amount) from the trading wallet, a paper one is
// taken off the paper row at its fill (no transaction, `tradeId` its trade). `amount` is what was
// sent; `burned` is what the receipt's Transfer to the zero address shows, null while it is on its
// way. `reviewedAt`: when an operator reviewed a failed one (no live burn is sent until then).
function burnView(b, pool) {
  const td = dec(pool, 'tokenDecimals');
  return {
    id: b.id,
    mode: b.mode,
    status: b.status,
    at: iso(b.at),
    settledAt: iso(b.settledAt),
    amount: human(b.amountRaw, td),
    amountRaw: str(b.amountRaw),
    burned: human(b.burnedRaw, td),
    burnedRaw: str(b.burnedRaw),
    tradeId: b.tradeId ?? null,
    txHash: b.txHash ?? null,
    error: safeError(b.error ?? null),
    reviewedAt: iso(b.reviewedAt),
  };
}

// What one mode owes and has burned (burnTotals), and the settings. `outstanding` is owed − burned −
// in flight; null when the counts do not add up (more burned and in flight than owed), and then no
// live burn is sent until someone has looked. `waitingOn` is the live burn that stops the next one
// (still on its way, or failed and not reviewed), else null.
function burnsView({ mode, config, totals, waiting = null, pool }) {
  const td = dec(pool, 'tokenDecimals');
  const burn = config.burn || { bps: 0, liveAllowed: false, everySec: null };
  let left = null;
  try {
    left = outstandingRaw(totals);
  } catch (err) {
    if (!(err instanceof BurnInvariantError)) throw err;
  }
  return {
    mode,
    bps: burn.bps,
    pct: burn.bps / 100,
    liveAllowed: burn.liveAllowed,
    everySec: burn.everySec,
    owed: human(totals.owedRaw, td),
    owedRaw: str(totals.owedRaw),
    burned: human(totals.burnedRaw, td),
    burnedRaw: str(totals.burnedRaw),
    inFlight: human(totals.inFlightRaw, td),
    inFlightRaw: str(totals.inFlightRaw),
    outstanding: human(left, td),
    outstandingRaw: str(left),
    count: totals.confirmed,
    trades: totals.owing,
    waitingOn: waiting ? { id: waiting.id, status: waiting.status } : null,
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
// has restarted and saved the clamped limits. A corrupt stored one (stage 1 parked M-3) is shown as
// `corrupt: true` with no value: neither what is stored nor the environment's value is in force.
// With no state document yet, nothing is stored (the environment's values); a stored null is corrupt.
function limitsView({ config, state }) {
  const { limits, corrupt } = clampLimits(state ? state.limits : undefined, config);
  const bad = new Set(corrupt.map((c) => c.key));
  const out = {};
  for (const [k, b] of Object.entries(limitBounds(config))) {
    const value = bad.has(k) ? { value: null, corrupt: true } : { value: limits[k] ?? null };
    out[k] = b.moreCareful === 'lower'
      ? { ...value, moreCareful: 'lower', ceiling: b.ceiling, ceilingEnv: b.env }
      : { ...value, moreCareful: 'higher', floor: b.floor, floorEnv: b.env };
  }
  return { limits: out };
}

// A stored intel document (or the already-public view the agent emits) as the public JSON: the
// intelView fields only, so Claude's raw input and output never leave the server.
const publicIntel = (view) => ({
  ...scrub(toJson(view)), reasons: reasonsView(view.reasons), risk_flags: reasonsView(view.risk_flags), error: safeError(view.error ?? null),
});
const intelJson = (doc) => publicIntel(intelView(doc));

// ---- Stage 2: strategy versions and learning cycles (stage 2 spec 11) ----

// Claude's prose (an explanation may be 120 words) keeps 1000 characters; it is cleaned like any stored text.
const CLAUDE_TEXT_MAX = 1000;
const HOUR_MS = 3_600_000;
const STEP_NAMES = ['collect', 'measure', 'search', 'research', 'validate', 'explain', 'shadow'];
const round2 = (x) => Math.round(x * 100) / 100;
const hoursLeft = (endMs, nowMs) => (endMs === null || !Number.isFinite(endMs) ? null : Math.max(0, round2((endMs - nowMs) / HOUR_MS)));

const changesView = (changes) => (Array.isArray(changes) ? changes.map((c) => ({ param: String(c.param), from: c.from ?? null, to: c.to ?? null })) : []);

// The per-day replay rows a winner's evidence keeps (Task 14: evidence.replay.validation.segments and .baseline.segments,
// one row per segment) are left out of a list; one version shows them.
function withoutRows(x) {
  if (Array.isArray(x)) return x.map(withoutRows);
  if (x && typeof x === 'object') {
    const out = {};
    for (const [k, y] of Object.entries(x)) if (!(k === 'segments' && Array.isArray(y))) out[k] = withoutRows(y);
    return out;
  }
  return x;
}

// One version. `rows: false` (a list) leaves out the evidence's per-day replay rows.
function versionView(v, { rows = true } = {}) {
  const evidence = safeDeep(toJson(v.evidence ?? null));
  return {
    id: v._id,
    label: v.label ?? v._id,
    seq: v.seq,
    parentId: v.parentId ?? null,
    source: v.source,
    status: v.status,
    statusAt: iso(v.statusAt),
    createdAt: iso(v.createdAt),
    activatedAt: iso(v.activatedAt),
    retiredAt: iso(v.retiredAt),
    cycleId: v.cycleId ?? null,
    params: toJson(v.params ?? null),
    changes: changesView(v.changes),
    explanation: safeError(v.explanation ?? null, CLAUDE_TEXT_MAX),
    reason: safeError(v.reason ?? null),
    evidence: rows ? evidence : withoutRows(evidence),
  };
}

// A version without its parameters or evidence: the shadow and the proposal inside GET /api/strategy.
const versionBrief = (v) => ({
  id: v._id, label: v.label ?? v._id, status: v.status, statusAt: iso(v.statusAt), changes: changesView(v.changes), explanation: safeError(v.explanation ?? null, CLAUDE_TEXT_MAX),
});

// The active version in full, the version being trialled (a shadow trial, or the previous version while the new one is on
// probation), a rollback the agent has made due and not applied yet (state.strategy.rollbackDue, Task 5), the version
// waiting for approval, and the two auto keys. `state` may be a stage 1 document without `strategy`.
function strategyView({ config, state, active, shadow = null, proposed = null, nowMs }) {
  const st = strategyStateOf(state || {});
  const sw = (state && state.switches) || {};
  const due = state && state.strategy ? state.strategy.rollbackDue : null;
  let trial = null;
  if (st.shadowId) {
    const onProbation = Boolean(st.probation) && st.probation.previousId === st.shadowId;
    const startMs = st.shadowStartedAt ? new Date(st.shadowStartedAt).getTime() : null;
    const endMs = onProbation ? new Date(st.probation.until).getTime() : startMs === null ? null : startMs + config.learn.shadowHours * HOUR_MS;
    trial = {
      kind: onProbation ? 'probation' : 'trial',
      version: shadow ? versionBrief(shadow) : null,
      startedAt: iso(st.shadowStartedAt),
      endsAt: endMs === null ? null : iso(endMs),
      hoursLeft: hoursLeft(endMs, nowMs),
    };
  }
  return {
    baseline: BASELINE_ID,
    active: versionView(active),
    shadow: trial,
    probation: st.probation ? { previousId: st.probation.previousId, until: iso(st.probation.until), hoursLeft: hoursLeft(new Date(st.probation.until).getTime(), nowMs) } : null,
    rollbackDue: due ? { reason: safeError(due.reason ?? null), at: iso(due.at) } : null,
    proposed: proposed ? versionBrief(proposed) : null,
    auto: { env: config.learn.autoAllowed, runtime: Boolean(sw.learning), live: config.learn.autoAllowed && Boolean(sw.learning) },
  };
}

// A candidate without its full parameter set (`changes` says what differs; Claude's may carry `clamped` and `clampedFrom`).
const candidateView = (c) => ({
  id: c.id ?? null,
  source: c.source ?? null,
  changes: safeDeep(toJson(c.changes ?? [])),
  dropped: safeDeep(toJson(c.dropped ?? [])),
  hypothesis: safeDeep(toJson(c.hypothesis ?? null), CLAUDE_TEXT_MAX),
  expected: safeDeep(toJson(c.expected ?? null), CLAUDE_TEXT_MAX),
  training: toJson(c.training ?? null),
  validation: toJson(c.validation ?? null),
  stress: toJson(c.stress ?? null),
  own: toJson(c.own ?? null),
  pass: typeof c.pass === 'boolean' ? c.pass : null,
  reasons: safeDeep(toJson(Array.isArray(c.reasons) ? c.reasons : [])),
});

// Each step as recorded, or null when not reached. The validate step's per-day rows (`validationRows`, one list per
// candidate) are not served; the winner's version keeps its own (GET /api/strategy/versions/:id).
function stepsView(steps) {
  const out = {};
  for (const name of STEP_NAMES) {
    const s = steps && steps[name];
    if (!s) {
      out[name] = null;
      continue;
    }
    let result = s.result ?? null;
    if (result && typeof result === 'object' && Object.hasOwn(result, 'validationRows')) {
      const { validationRows, ...rest } = result;
      result = rest;
    }
    out[name] = { status: s.status ?? null, at: iso(s.at), result: safeDeep(toJson(result)), error: safeDeep(toJson(s.error ?? null)) };
  }
  return out;
}

// Claude's track record as a cycle stores it (Task 9: from and to in ms), with ISO times.
const trackRecordOf = (tr) => (tr ? { byState: toJson(tr.byState ?? {}), from: iso(tr.from), to: iso(tr.to) } : null);

function cycleView(c) {
  const r = c.research || null;
  return {
    id: c._id,
    seq: c.seq,
    trigger: c.trigger ?? null,
    status: c.status,
    startedAt: iso(c.startedAt),
    finishedAt: iso(c.finishedAt),
    baselineId: c.baselineId ?? null,
    outcome: safeError(c.outcome ?? null),
    steps: stepsView(c.steps),
    measurement: safeDeep(toJson(c.measurement ?? null)),
    trackRecord: trackRecordOf(c.trackRecord),
    modelError: toJson(c.modelError ?? null),
    candidates: (c.candidates || []).map(candidateView),
    research: r ? {
      diagnosis: safeDeep(toJson(r.diagnosis ?? []), CLAUDE_TEXT_MAX),
      hypotheses: safeDeep(toJson(r.hypotheses ?? []), CLAUDE_TEXT_MAX),
      note: safeDeep(toJson(r.note ?? null), CLAUDE_TEXT_MAX),
      error: safeDeep(toJson(r.error ?? null)),
      costUsd: num(r.costUsd),
    } : null,
    winner: toJson(c.winner ?? null),
    explanation: safeError(c.explanation ?? null, CLAUDE_TEXT_MAX),
    costUsd: num(c.costUsd),
  };
}

// `m` is Task 8's measureMode answer. Means are numbers or null (nothing measured yet).
function performanceView({ mode, windowDays, fromSec, toSec, m }) {
  const mk = (m && m.markouts) || {};
  const adv = (m && m.adverse) || {};
  return {
    mode,
    windowDays,
    from: iso(fromSec * 1000),
    to: iso(toSec * 1000),
    fills: (m && m.fills) || 0,
    markouts: { m1: num(mk.m1), m5: num(mk.m5), m30: num(mk.m30) },
    adverse: { share: num(adv.share), meanM5: num(adv.meanM5), byState: toJson(adv.byState ?? {}) },
    costBps: num(m && m.costBps),
    pnlByState: toJson((m && m.pnlByState) ?? {}),
    outcomes: toJson((m && m.outcomes) ?? {}),
    blockedBy: toJson((m && m.blockedBy) ?? {}),
  };
}

// Claude's track record as a finished cycle stored it (the table Claude is shown): numbers only.
function trackRecordView(cycle) {
  const tr = cycle ? trackRecordOf(cycle.trackRecord) : null;
  if (!tr) return { cycleId: null, at: null, from: null, to: null, byState: {} };
  return { cycleId: cycle._id, at: iso(cycle.finishedAt), from: tr.from, to: tr.to, byState: tr.byState };
}

// The agent's and the learner's `learning` event (emitLearning; the learner's cycle_finished has the outcome as `detail`).
const learningEventView = (d) => ({
  reason: d.reason ?? null, versionId: d.versionId ?? null, cycleId: d.cycleId ?? null, detail: safeDeep(toJson(d.detail ?? null)),
});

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
    case 'learning': data = learningEventView(d); break;
    case 'support': data = supportView(d.support); break;
    case 'burn_sent':
    case 'burn_confirmed':
    case 'burn_failed': data = burnView(d, pool); break;
    case 'module_a': data = moduleAEvaluationView(d); break;
    case 'status':
      data = { ...statusView({ config, state: d.state, effectiveState: d.effectiveState ?? null, nowMs }), command: safeDeep(toJson(d.command ?? null)), reason: safeError(d.reason ?? null) };
      break;
    // A new event type needs its own view; until it has one, nothing of its data is public.
    default: data = {};
  }
  return { id: ev.seq, type: ev.type, data };
}

module.exports = {
  toJson, scrub, safeError, safeDeep, reasonsView, statusView, marketView, historyPoint, swapView, anomalyView, decisionView, tradeView, pnlView, dailyView,
  fundingView, commandView, limitsView, eventView, intelJson, versionView, strategyView, cycleView, performanceView, trackRecordView, learningEventView,
  supportView, burnView, burnsView, moduleAView, moduleAEvaluationView, PAPER_BIAS, ALIVE_MS,
};
