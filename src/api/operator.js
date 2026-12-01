'use strict';
const express = require('express');
const { insertCommand, listCommands } = require('../db/commands');
const { validateCommand } = require('../agent/commands');
const { requireOperator } = require('./auth');
const { HttpError, pageArgs, page, wrap } = require('./public');
const { commandView } = require('./serialize');

// The operator routes (spec 8). Each POST/PUT is validated here as far as it can be without the
// agent's state (body shape, ceilings, env switches; 4xx at once), then becomes a `commands` row
// that the agent applies on its next tick. This router writes nothing else.
function operatorRouter({ db, config }) {
  const r = express.Router();
  r.use(requireOperator(config));

  const submit = (type) => wrap(async (req, res) => {
    const v = validateCommand(type, req.body, config);
    if (!v.ok) {
      const { ok, status, code, message, ...extra } = v;
      throw new HttpError(status, code, message, extra);
    }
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

  r.get('/commands', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const rows = await listCommands(db, { limit, before });
    res.json(page(rows.map(commandView), limit, (c) => c.id));
  }));
  return r;
}

module.exports = { operatorRouter };
