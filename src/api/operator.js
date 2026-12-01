'use strict';
const express = require('express');
const { insertCommand, listCommands } = require('../db/commands');
const { validateCommand } = require('../agent/commands');
const { getVersion } = require('../strategy/versions');
const { requireOperator } = require('./auth');
const { HttpError, pageArgs, page, wrap } = require('./public');
const { commandView } = require('./serialize');

// The operator routes (spec 8). Each POST/PUT is validated here as far as it can be without the
// agent's state (body shape, ceilings, env switches; 4xx at once), then becomes a `commands` row
// that the agent applies on its next tick. This router writes nothing else.
// A strategy route also checks that the version it names exists (404): whether it is in the right
// status is the agent's to say, with the rest of its state, as for `resume`.
function operatorRouter({ db, config }) {
  const r = express.Router();
  r.use(requireOperator(config));

  // `versionOf(body)` names the version a command is about, when it has one.
  const submit = (type, versionOf = null) => wrap(async (req, res) => {
    const v = validateCommand(type, req.body, config);
    if (!v.ok) {
      const { ok, status, code, message, ...extra } = v;
      throw new HttpError(status, code, message, extra);
    }
    const versionId = versionOf ? versionOf(v.body) : null;
    if (versionId && !(await getVersion(db, versionId))) throw new HttpError(404, 'not_found', `no strategy version ${versionId}`);
    const cmd = await insertCommand(db, { type, body: v.body, by: req.operator.by });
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
  r.post('/strategy/approve', submit('strategy_activate', (b) => b.versionId));
  r.post('/strategy/reject', submit('strategy_reject', (b) => b.versionId));
  r.post('/strategy/rollback', submit('strategy_rollback', (b) => b.toId));
  r.post('/learning/run', submit('learning_run'));

  r.get('/commands', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const rows = await listCommands(db, { limit, before });
    res.json(page(rows.map(commandView), limit, (c) => c.id));
  }));
  return r;
}

module.exports = { operatorRouter };
