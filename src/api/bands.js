'use strict';

// The band routes (stage 3 spec §A10): the operator's here, which operator.js mounts behind the
// operator key; GET /api/bands and /api/bands/posts are added by mountBands (Task 15). This file
// requires neither router: their helpers come in.

// POST /api/operator/bands: { "on": true } is bands_on, { "on": false, "reason": "…" } is bands_off.
// POST /api/operator/bands/remove-all: bands_remove_all.
function mountBandOperator({ r, submit, HttpError }) {
  r.post('/bands', (req, res, next) => {
    const b = req.body;
    const on = b !== null && typeof b === 'object' && !Array.isArray(b) ? b.on : undefined;
    if (on !== true && on !== false) return next(new HttpError(400, 'bad_request', 'on: true or false'));
    return submit(on ? 'bands_on' : 'bands_off')(req, res, next);
  });
  r.post('/bands/remove-all', submit('bands_remove_all'));
}

module.exports = { mountBandOperator };
