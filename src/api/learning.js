'use strict';
const { getVersion, getVersions, versionsPage, versionsWithStatus, strategyStateOf } = require('../strategy/versions');
const { cyclesPage, latestFinishedCycle, unfinishedCycle } = require('../db/learning');
const { measureMode } = require('../learn/measure');
const { versionView, strategyView, cycleView, performanceView, trackRecordView } = require('./serialize');

// The public learning routes (stage 2 spec 11). Read-only: they read `strategies`, `learning_cycles`, `state`, `decisions`
// and `trades` and write nothing. Mounted by publicRouter, which passes its own rate-limited `get` and helpers (`kit`), so
// this file does not require public.js (which requires this one).
const VERSION_ID = /^v1\.\d{1,6}$/;
const DAY_SEC = 86_400;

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
    const rows = await versionsPage(db, { limit, before });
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
    const rows = await cyclesPage(db, { limit, before });
    res.json(page(rows.map(cycleView), limit, (c) => c.seq));
  }));

  get('/learning/latest', wrap(async (req, res) => {
    const [cycle, running] = await Promise.all([latestFinishedCycle(db), unfinishedCycle(db)]);
    res.json({ cycle: cycle ? cycleView(cycle) : null, running: running ? cycleView(running) : null });
  }));

  // Task 8's measurement of one mode over the last LEARN_WINDOW_DAYS (block time for fills, wall clock for decisions, as the
  // learner's), in the pool's quote decimals.
  get('/performance', wrap(async (req, res) => {
    const state = await readState(db);
    const mode = modeArg(req.query, currentMode(state));
    const pool = state && state.info ? state.info.pool : null;
    const quoteDecimals = pool && Number.isInteger(pool.quoteDecimals) ? pool.quoteDecimals : 18;
    const toSec = Math.floor(now() / 1000);
    const fromSec = toSec - config.learn.windowDays * DAY_SEC;
    const m = await measureMode({ db, mode, fromSec, toSec, quoteDecimals });
    res.json(performanceView({ mode, windowDays: config.learn.windowDays, fromSec, toSec, m }));
  }));

  // The table Claude is shown (Task 9's latestTrackRecord: the latest finished cycle that has one), not a fresh scan of the
  // snapshots per request.
  get('/intel/track-record', wrap(async (req, res) => {
    const cycle = await db.collection('learning_cycles').findOne(
      { status: 'finished', 'trackRecord.byState': { $type: 'object' } },
      { sort: { seq: -1 }, projection: { trackRecord: 1, finishedAt: 1 } },
    );
    res.json(trackRecordView(cycle));
  }));
}

module.exports = { mountLearning };
