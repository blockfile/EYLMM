'use strict';
const express = require('express');
const { latestSnapshot, liveAnomalies, anomaliesPage } = require('../db/market');
const { swapsPage } = require('../db/swaps');
const { latestIntel, intelPage } = require('../db/intel');
const { decisionsPage } = require('../db/decisions');
const { tradesPage } = require('../db/trades');
const { getPortfolio, dailyPage } = require('../db/portfolio');
const { fundingPage } = require('../db/funding');
const { burnTotals, blockingBurn, burnsPage } = require('../db/burns');
const { scoresPage } = require('../db/moduleA');
const { rateLimit } = require('./ratelimit');
const { sseHandler } = require('./sse');
const { mountLearning } = require('./learning');
const { modeOf } = require('../agent/commands');
const {
  statusView, marketView, historyPoint, swapView, anomalyView, decisionView, tradeView, pnlView, dailyView, fundingView, limitsView, intelJson, reasonsView, ALIVE_MS,
  burnView, burnsView, moduleAEvaluationView,
} = require('./serialize');

// The public read routes (spec 8). The server only reads here; `state` is read directly, never
// through getState, which would create it.

class HttpError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

// Every `before` cursor is checked against its exact shape here, so a malformed one is a 400 and
// never reaches a repository (ObjectId.isValid, for one, accepts any number).
const CURSORS = {
  id: { re: /^[1-9]\d{0,14}$/, help: 'an id from the previous page' },
  seq: { re: /^[1-9]\d{0,14}$/, help: 'a seq from the previous page' },
  swap: { re: /^\d{1,15}:\d{1,15}$/, help: '<blockNumber>:<logIndex> from the previous page' },
  anomaly: { re: /^[0-9a-f]{24}$/i, help: 'an anomaly id from the previous page' },
  day: { re: /^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/, help: 'a YYYY-MM-DD day from the previous page' },
};

// ?limit= (default 50, 1..200) and ?before= (the cursor of the last item already shown).
function pageArgs(query, kind = 'id') {
  const rawLimit = query.limit === undefined || query.limit === '' ? null : query.limit;
  const limit = rawLimit === null ? 50 : typeof rawLimit === 'string' && /^\d{1,3}$/.test(rawLimit) ? Number(rawLimit) : NaN;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, 'bad_request', 'limit: a whole number from 1 to 200');
  const given = query.before === undefined || query.before === '' ? null : query.before;
  if (given !== null && (typeof given !== 'string' || !CURSORS[kind].re.test(given))) throw new HttpError(400, 'bad_request', `before: ${CURSORS[kind].help}`);
  return { limit, before: given === null ? null : kind === 'id' || kind === 'seq' ? Number(given) : given };
}

const page = (items, limit, cursorOf) => ({ items, next: items.length === limit && items.length ? cursorOf(items[items.length - 1]) : null });

// ?mode=: paper, live, or the shadow trial's rows (stage 2 spec 4.2) where a route serves them.
// Without it a decision or trade list leaves the shadow out (pageFilter); the other routes default
// to the current mode. The P&L routes take paper or live only: the shadow's valuation is in its
// trial (GET /api/strategy, GET /api/performance?mode=shadow), so its P&L would read null.
const MODES = ['paper', 'live', 'shadow'];
const PORTFOLIO_MODES = ['paper', 'live'];
const modesText = (modes) => (modes.length === 2 ? modes.join(' or ') : `${modes.slice(0, -1).join(', ')} or ${modes[modes.length - 1]}`);
function modeArg(query, fallback, modes = MODES) {
  if (query.mode === undefined || query.mode === '') return fallback;
  if (typeof query.mode !== 'string' || !modes.includes(query.mode)) throw new HttpError(400, 'bad_request', `mode: ${modesText(modes)}`);
  return query.mode;
}

const readState = (db) => db.collection('state').findOne({ _id: 'agent' });
const wrap = (fn) => (req, res, next) => Promise.resolve().then(() => fn(req, res)).catch(next);

const HISTORY = { '1h': 3_600_000, '24h': 86_400_000, '7d': 7 * 86_400_000 };
const MAX_POINTS = 500;
const HISTORY_CACHE_MS = 5000;

// Snapshots of a window, downsampled in MongoDB to the last snapshot of each of ≤ 500 buckets.
async function historyPoints(db, { since, windowMs }) {
  const bucketMs = Math.ceil(windowMs / MAX_POINTS);
  const rows = await db.collection('snapshots').aggregate([
    { $match: { at: { $gte: since } } },
    { $sort: { at: 1 } },
    { $group: { _id: { $floor: { $divide: [{ $toLong: '$at' }, bucketMs] } }, at: { $last: '$at' }, mid: { $last: '$mid' }, ref: { $last: '$ref' }, d: { $last: '$d' }, effectiveState: { $last: '$effectiveState' } } },
    { $sort: { _id: 1 } },
  ]).toArray();
  return rows.slice(-MAX_POINTS);
}

function publicRouter({ db, config, now = Date.now, log = null }) {
  const r = express.Router();
  // The limiter is on each public route, not on the router: a path that falls through this router
  // (an operator route, an unknown path) is never counted against the public quota.
  const limited = rateLimit({ perMin: config.api.publicRatePerMin, now });
  const get = (path, ...handlers) => r.get(path, limited, ...handlers);
  const context = async () => {
    const state = await readState(db);
    return { state, pool: state && state.info ? state.info.pool : null };
  };
  const currentMode = (state) => modeOf({ config, state: state || {}, tradingAddress: state && state.info ? state.info.tradingAddress : null });
  // The owner's wallets, as the agent leaves them out of outside flow: EXCLUDED_WALLETS (OWNER_ADDRESS
  // among them) and the fee wallet the agent named at its start (state.info.feeAddress).
  const ownerWallets = (state) => new Set([...config.excludedWallets, state && state.info ? state.info.feeAddress : null]
    .filter((a) => typeof a === 'string' && a).map((a) => a.toLowerCase()));

  get('/health', wrap(async (req, res) => {
    const state = await readState(db);
    const last = state && state.lastTickAt ? new Date(state.lastTickAt) : null;
    res.json({ ok: true, agentAlive: last ? now() - last.getTime() <= ALIVE_MS : false, lastTickAt: last ? last.toISOString() : null });
  }));

  get('/status', wrap(async (req, res) => {
    const [state, snap] = await Promise.all([readState(db), latestSnapshot(db)]);
    res.json(statusView({ config, state, effectiveState: snap ? snap.effectiveState ?? null : null, nowMs: now() }));
  }));

  get('/market', wrap(async (req, res) => {
    const snap = await latestSnapshot(db);
    if (!snap) throw new HttpError(503, 'no_data', 'the agent has not written a snapshot yet');
    const probe = snap.depth ? null : await db.collection('snapshots').findOne({ depth: { $ne: null } }, { sort: { at: -1 }, projection: { at: 1, depth: 1 } });
    res.json(marketView(snap, { depth: probe }));
  }));

  // Each window's answer is kept for HISTORY_CACHE_MS: the 7-day aggregation is not run per request
  // (final review item 7). A cached answer keeps its own from/to.
  const historyCache = new Map(); // window -> { at, body }
  get('/market/history', wrap(async (req, res) => {
    const window = req.query.window === undefined ? '1h' : String(req.query.window);
    if (!Object.hasOwn(HISTORY, window)) throw new HttpError(400, 'bad_request', 'window: 1h, 24h or 7d');
    const to = now();
    const hit = historyCache.get(window);
    if (hit && to - hit.at < HISTORY_CACHE_MS && to >= hit.at) return res.json(hit.body);
    const since = new Date(to - HISTORY[window]);
    const points = await historyPoints(db, { since, windowMs: HISTORY[window] });
    const body = { window, from: since.toISOString(), to: new Date(to).toISOString(), points: points.map(historyPoint) };
    historyCache.set(window, { at: to, body });
    return res.json(body);
  }));

  get('/swaps', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query, 'swap');
    const { state, pool } = await context();
    const rows = await swapsPage(db, { limit, before });
    const owners = ownerWallets(state);
    res.json(page(rows.map((s) => swapView(s, pool, owners)), limit, (s) => s.cursor));
  }));

  get('/anomalies', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query, 'anomaly');
    const nowMs = now();
    const [live, rows] = await Promise.all([liveAnomalies(db, new Date(nowMs)), anomaliesPage(db, { limit, before })]);
    res.json({ live: live.map((a) => anomalyView(a, nowMs)), ...page(rows.map((a) => anomalyView(a, nowMs)), limit, (a) => a.id) });
  }));

  get('/intel/latest', wrap(async (req, res) => {
    const [doc, snap] = await Promise.all([latestIntel(db), latestSnapshot(db)]);
    res.json({
      intel: doc ? intelJson(doc) : null,
      effective: snap ? { state: snap.effectiveState ?? null, source: snap.effective ? snap.effective.source : null, reasons: snap.effective ? reasonsView(snap.effective.reasons) : [], at: snap.at.toISOString() } : null,
    });
  }));

  get('/intel', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const rows = await intelPage(db, { limit, before });
    res.json(page(rows.map(intelJson), limit, (d) => d.id));
  }));

  get('/decisions', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const mode = modeArg(req.query, null);
    const { pool } = await context();
    const rows = await decisionsPage(db, { mode, limit, before });
    res.json(page(rows.map((d) => decisionView(d, pool)), limit, (d) => d.id));
  }));

  get('/trades', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const { state, pool } = await context();
    const mode = modeArg(req.query, currentMode(state));
    const rows = await tradesPage(db, { mode, limit, before });
    res.json({ mode, ...page(rows.map((t) => tradeView(t, pool)), limit, (t) => t.id) });
  }));

  get('/pnl', wrap(async (req, res) => {
    const { state, pool } = await context();
    const mode = modeArg(req.query, currentMode(state), PORTFOLIO_MODES);
    const [p, snap] = await Promise.all([getPortfolio(db, mode), latestSnapshot(db)]);
    if (!p) throw new HttpError(503, 'no_data', `there is no ${mode} portfolio yet`);
    res.json(pnlView(p, { mode, pool, snapshot: snap }));
  }));

  get('/pnl/daily', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query, 'day');
    const { state } = await context();
    const mode = modeArg(req.query, currentMode(state), PORTFOLIO_MODES);
    const rows = await dailyPage(db, { mode, limit, before });
    res.json({ mode, ...page(rows.map(dailyView), limit, (d) => d.day) });
  }));

  get('/funding', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const { pool } = await context();
    const rows = await fundingPage(db, { limit, before });
    res.json(page(rows.map((f) => fundingView(f, pool)), limit, (f) => f.id));
  }));

  get('/limits', wrap(async (req, res) => {
    res.json(limitsView({ config, state: await readState(db) }));
  }));

  // The burn (src/burn): what one mode owes and has burned, and its burns, newest first. Paper or
  // live only (the shadow trial burns nothing); without ?mode= the current mode.
  get('/burns', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const { state, pool } = await context();
    const mode = modeArg(req.query, currentMode(state), PORTFOLIO_MODES);
    const [totals, waiting, rows] = await Promise.all([
      burnTotals(db, mode), mode === 'live' ? blockingBurn(db) : null, burnsPage(db, { mode, limit, before }),
    ]);
    res.json({ ...burnsView({ mode, config, totals, waiting, pool }), ...page(rows.map((b) => burnView(b, pool)), limit, (b) => b.id) });
  }));

  // Module A's evaluations (Module A plan, Task 10): one row a closed chain minute, newest first.
  // Watch-only. Rows written while A_SCORES was on stay readable after it is turned off.
  get('/module-a/evaluations', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const rows = await scoresPage(db, { limit, before });
    res.json(page(rows.map(moduleAEvaluationView), limit, (r) => r.id));
  }));

  // Stage 2: /strategy, /strategy/versions, /learning, /performance, /intel/track-record (src/api/learning.js).
  mountLearning({ get, db, config, now, kit: { HttpError, pageArgs: (query) => pageArgs(query, 'seq'), page, wrap, readState, currentMode, modeArg } });

  get('/stream', sseHandler({ db, config, now, log }));

  return r;
}

module.exports = { publicRouter, HttpError, pageArgs, page, wrap, historyPoints };
