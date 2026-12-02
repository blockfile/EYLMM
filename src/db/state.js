'use strict';

const STATE_ID = 'agent';
// The band state a stage 3 document starts with (spec §A2). Defined here, not in src/bands/, because
// the learner loads this file and must load no band code; src/bands/state.js imports it.
const BANDS_DEFAULT = Object.freeze({ hold: null, removeDue: null, ladder: null, lastPostAt: null, removedAt: null, unvaluedSince: null, summary: null });
// limits_corrupt: a stored runtime limit that is not a valid number (the agent sets it at start;
// only a `limits` command that leaves every limit valid clears it).
const PAUSE_KEYS = ['operator', 'daily_loss', 'barred', 'claude', 'limits_corrupt'];

function defaultState(config) {
  return {
    ingestCursor: null,
    ref: null,
    switches: { swaps: false, funding: false, learning: false, bands: true },
    strategy: { activeId: 'v1.0', shadowId: null, shadowStartedAt: null, probation: null },
    bands: { ...BANDS_DEFAULT },
    limits: { ...config.limits },
    pauses: { operator: null, daily_loss: null, barred: null, claude: null, limits_corrupt: null },
    kill: null,
    lastIntelAt: null,
    intelRequested: false,
    fundingRequested: false,
    lastFundingAt: null,
    lastGasTopupAt: null,
    lastTickAt: null,
    lastGoodReadAt: null,
    startedAt: null,
  };
}

// The one state document ({ _id: 'agent', … }), created with defaults on the first call: limits
// start as a copy of config.limits, the switches off. A stored document is returned as it is.
async function getState(db, config) {
  return db.collection('state').findOneAndUpdate(
    { _id: STATE_ID },
    { $setOnInsert: defaultState(config) },
    { upsert: true, returnDocument: 'after' },
  );
}

// `$set` of the patch; dotted paths ('pauses.operator', 'switches.swaps') are allowed.
async function patchState(db, patch) {
  const coll = db.collection('state');
  if (!patch || Object.keys(patch).length === 0) return coll.findOne({ _id: STATE_ID });
  const doc = await coll.findOneAndUpdate({ _id: STATE_ID }, { $set: patch }, { returnDocument: 'after' });
  if (!doc) throw new Error('patchState: there is no state document yet; call getState first');
  return doc;
}

// What stops trading now: kill first (it has no end), then every pause still in force.
// A pause with until: null lasts until it is cleared; one whose until has passed is over.
function activePauses(state, nowMs) {
  const out = [];
  if (state.kill) out.push({ by: 'kill', reason: state.kill.reason, until: null });
  for (const by of PAUSE_KEYS) {
    const p = state.pauses && state.pauses[by];
    if (!p) continue;
    const until = p.until ? new Date(p.until) : null;
    if (until && until.getTime() <= nowMs) continue;
    out.push({ by, reason: p.reason, until });
  }
  return out;
}

module.exports = { getState, patchState, activePauses, defaultState, BANDS_DEFAULT, PAUSE_KEYS, STATE_ID };
