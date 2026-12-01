'use strict';
const express = require('express');
const { insertCommand, listCommands } = require('../db/commands');
const { validateCommand, rollbackTargetOf } = require('../agent/commands');
const { STATE_ID } = require('../db/state');
const { getVersion, versionsWithStatus, strategyStateOf } = require('../strategy/versions');
const { requireOperator } = require('./auth');
const { HttpError, pageArgs, page, wrap } = require('./public');
const { commandView } = require('./serialize');

// The operator routes (spec 8). Each POST/PUT is validated here as far as it can be without the
// agent's state (body shape, ceilings, env switches; 4xx at once), then becomes a `commands` row
// that the agent applies on its next tick. This router writes nothing else.
// A strategy route also checks that the version it names exists (404): whether it is in the right
// status is the agent's to say, with the rest of its state, as for `resume`. A rollback that names
// no target gets one here (final review item 7), from the state as the operator sees it.
function operatorRouter({ db, config }) {
  const r = express.Router();
  r.use(requireOperator(config));

  // `resolve(body)` completes a validated body from the stored data (it may answer 4xx);
  // `versionOf(body)` names the version a command is about, when it has one.
  const submit = (type, { versionOf = null, resolve = null } = {}) => wrap(async (req, res) => {
    const v = validateCommand(type, req.body, config);
    if (!v.ok) {
      const { ok, status, code, message, ...extra } = v;
      throw new HttpError(status, code, message, extra);
    }
    const body = resolve ? await resolve(v.body) : v.body;
    const versionId = versionOf ? versionOf(body) : null;
    if (versionId && !(await getVersion(db, versionId))) throw new HttpError(404, 'not_found', `no strategy version ${versionId}`);
    const cmd = await insertCommand(db, { type, body, by: req.operator.by });
    res.status(202).json({ command: { id: cmd.id, status: 'pending' } });
  });

  r.post('/pause', submit('pause'));
  r.post('/resume', submit('resume'));
  r.post('/kill', submit('kill'));
  r.post('/live', submit('live'));
  r.put('/limits', submit('limits'));
  r.post('/intel/run', submit('intel_run'));
  r.post('/funding/run', submit('funding_run'));
  // Stage 2 (its spec 9, 11): approve a proposal, reject it, roll back, ask the learner for a cycle.
  r.post('/strategy/approve', submit('strategy_activate', { versionOf: (b) => b.versionId }));
  r.post('/strategy/reject', submit('strategy_reject', { versionOf: (b) => b.versionId }));
  r.post('/strategy/rollback', submit('strategy_rollback', { versionOf: (b) => b.toId, resolve: rollbackTarget }));
  r.post('/learning/run', submit('learning_run'));

  // A rollback with no toId (final review item 7): its target is resolved now, as the operator sees
  // the state, and stored as toId (the probation's previous version, else the version retired
  // last), so the agent applies exactly that one, whatever changes before its next tick. Read only.
  async function rollbackTarget(body) {
    if (body.toId) return body;
    const state = await db.collection('state').findOne({ _id: STATE_ID });
    const toId = rollbackTargetOf(strategyStateOf(state || {}), await versionsWithStatus(db, ['retired']));
    if (!toId) throw new HttpError(409, 'no_rollback_target', 'there is no version to roll back to: no other version was active before');
    return { toId, ...body };
  }

  r.get('/commands', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const rows = await listCommands(db, { limit, before });
    res.json(page(rows.map(commandView), limit, (c) => c.id));
  }));
  return r;
}

module.exports = { operatorRouter };
