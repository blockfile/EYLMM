'use strict';
const { getVersion, getVersions, versionsPage, versionsWithStatus, strategyStateOf } = require('../strategy/versions');
const { cyclesPage, latestFinishedCycle, unfinishedCycle } = require('../db/learning');
const { measureMode } = require('../learn/measure');
const { latestTrackRecordCycle } = require('../learn/trackRecord');
const { bandsPerformance } = require('./bands');
const { versionView, strategyView, cycleView, performanceView, trackRecordView } = require('./serialize');

// The public learning routes (stage 2 spec 11). Read-only: they read `strategies`, `learning_cycles`, `state`, `decisions`
// and `trades` and write nothing. Mounted by publicRouter, which passes its own rate-limited `get` and helpers (`kit`), so
// this file does not require public.js (which requires this one).
const VERSION_ID = /^v1\.\d{1,6}$/;
const DAY_SEC = 86_400;
// What the views never serve stays in MongoDB: a cycle's per-day validation rows and its candidates' full params, and (in a
// list) a version's per-day replay rows. The views leave them out too, so a whole document renders the same.
const CYCLE_FIELDS_LEFT_OUT = { 'steps.validate.result.validationRows': 0, 'candidates.params': 0 };
const VERSION_LIST_FIELDS_LEFT_OUT = { 'evidence.replay.validation.segments': 0, 'evidence.replay.baseline.segments': 0 };
// GET /performance measures a mode's whole window (Task 8): each mode's answer is kept this long, as stage 1 keeps
// /market/history's, so a burst of requests reads MongoDB once. A cached answer keeps its own from and to.
const PERFORMANCE_CACHE_MS = 60_000;

function mountLearning({ get, db, config, now, kit }) {
  const { HttpError, pageArgs, page, wrap, readState, currentMode, modeArg } = kit;

  get('/strategy', wrap(async (req, res) => {
    const state = await readState(db);
    const st = strategyStateOf(state || {});
    const versions = await getVersions(db, [st.activeId, st.shadowId].filter(Boolean));
    const active = versions.get(st.activeId);
    if (!active) throw new HttpError(503, 'no_data', 'there is no active strategy version yet');
    const [proposed] = await versionsWithStatus(db, ['proposed']);
    res.json(strategyView({ config, state, active, shadow: st.shadowId ? versions.get(st.shadowId) || null : null, proposed: proposed || null, nowMs: now() }));
  }));

  // A list leaves out each version's per-day replay rows; GET /strategy/versions/:id has them.
  get('/strategy/versions', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const rows = await versionsPage(db, { limit, before, projection: VERSION_LIST_FIELDS_LEFT_OUT });
    res.json(page(rows.map((v) => versionView(v, { rows: false })), limit, (v) => v.seq));
  }));

  get('/strategy/versions/:id', wrap(async (req, res) => {
    const { id } = req.params;
    const version = VERSION_ID.test(id) ? await getVersion(db, id) : null;
    if (!version) throw new HttpError(404, 'not_found', `no strategy version ${id}`);
    res.json(versionView(version));
  }));

  get('/learning', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const rows = await cyclesPage(db, { limit, before, projection: CYCLE_FIELDS_LEFT_OUT });
    res.json(page(rows.map(cycleView), limit, (c) => c.seq));
  }));

  get('/learning/latest', wrap(async (req, res) => {
    const opts = { projection: CYCLE_FIELDS_LEFT_OUT };
    const [cycle, running] = await Promise.all([latestFinishedCycle(db, opts), unfinishedCycle(db, opts)]);
    res.json({ cycle: cycle ? cycleView(cycle) : null, running: running ? cycleView(running) : null });
  }));

  // Task 8's measurement of one mode over the last LEARN_WINDOW_DAYS (block time for fills, wall clock for decisions, as the
  // learner's), in the pool's quote decimals.
  const performanceCache = new Map(); // mode -> { at, body }
  get('/performance', wrap(async (req, res) => {
    const state = await readState(db);
    const mode = modeArg(req.query, currentMode(state));
    const nowMs = now();
    const hit = performanceCache.get(mode);
    if (hit && nowMs - hit.at < PERFORMANCE_CACHE_MS && nowMs >= hit.at) return res.json(hit.body);
    const pool = state && state.info ? state.info.pool : null;
    const quoteDecimals = pool && Number.isInteger(pool.quoteDecimals) ? pool.quoteDecimals : 18;
    const toSec = Math.floor(nowMs / 1000);
    const fromSec = toSec - config.learn.windowDays * DAY_SEC;
    const m = await measureMode({ db, mode, fromSec, toSec, quoteDecimals });
    const bands = mode === 'shadow' ? null : await bandsPerformance(db, { mode, fromSec, toSec, pool });
    const body = performanceView({ mode, windowDays: config.learn.windowDays, fromSec, toSec, m, bands });
    performanceCache.set(mode, { at: nowMs, body });
    return res.json(body);
  }));

  // The table Claude is shown (Task 9's latestTrackRecordCycle), not a fresh scan of the snapshots per request.
  get('/intel/track-record', wrap(async (req, res) => {
    res.json(trackRecordView(await latestTrackRecordCycle(db)));
  }));
}

module.exports = { mountLearning };
