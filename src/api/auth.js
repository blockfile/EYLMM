'use strict';
const crypto = require('node:crypto');

// Operator auth (spec 8): `x-api-key` against OPERATOR_API_KEY. Both sides are hashed first, so the
// compare is timing-safe whatever the lengths. Unset in the environment: every operator route 503.
const sha256 = (s) => crypto.createHash('sha256').update(String(s)).digest();

// Who sent a command: the first 8 hex of sha256(key). Never the key.
const fingerprint = (key) => sha256(key).toString('hex').slice(0, 8);

function requireOperator(config) {
  const expected = config.api.operatorApiKey ? sha256(config.api.operatorApiKey) : null;
  return function operatorAuth(req, res, next) {
    if (!expected) return res.status(503).json({ error: { code: 'operator_disabled', message: 'operator routes are off: OPERATOR_API_KEY is not set' } });
    const given = req.get('x-api-key');
    if (!given || !crypto.timingSafeEqual(sha256(given), expected)) {
      return res.status(401).json({ error: { code: 'unauthorized', message: 'missing or wrong x-api-key' } });
    }
    req.operator = { by: fingerprint(given) };
    return next();
  };
}

module.exports = { requireOperator, fingerprint };
