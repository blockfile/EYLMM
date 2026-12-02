'use strict';
const express = require('express');
const cors = require('cors');
const { publicRouter, HttpError } = require('./public');
const { operatorRouter } = require('./operator');

// The API (spec 8): JSON only, CORS from CORS_ORIGINS, public routes rate-limited per IP, errors
// as { error: { code, message } }. It holds no key and loads no sender. `log` is optional.
// `operator` defaults to Task 16's router, mounted at /api/operator beside the public one and never rate-limited
// by the public limiter (it has its own key check).
function createApp({ db, config, now = Date.now, log = null, operator = operatorRouter({ db, config }) }) {
  const app = express();
  app.disable('x-powered-by');
  // The hops API_TRUST_PROXY says to believe ('loopback' by default: a proxy on this host), so req.ip
  // (rate limits, the stream cap) is the client's, not the proxy's.
  app.set('trust proxy', Array.isArray(config.api.trustProxy) ? [...config.api.trustProxy] : config.api.trustProxy);
  const origins = config.api.corsOrigins;
  app.use(cors({
    origin: (origin, cb) => cb(null, Boolean(origin) && (origins.includes('*') || origins.includes(origin))),
    methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
    allowedHeaders: ['content-type', 'x-api-key', 'last-event-id'],
    exposedHeaders: ['retry-after'],
    maxAge: 600,
  }));
  app.use(express.json({ limit: '16kb' }));

  if (operator) app.use('/api/operator', operator);
  app.use('/api', publicRouter({ db, config, now, log }));

  app.use((req, res) => res.status(404).json({ error: { code: 'not_found', message: `no route ${req.method} ${req.path}` } }));
  // A 500 says something went wrong, never what: no database or host names to a stranger.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'bad_json', message: 'the body is not valid JSON' } });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: { code: 'too_large', message: 'the body is larger than 16 kB' } });
    // Any other body-parser 4xx (an unsupported charset or encoding: 415, a bad length: 400) is the client's, not a server error.
    if (err && err.expose === true && Number.isInteger(err.status) && err.status >= 400 && err.status < 500) {
      return res.status(err.status).json({ error: { code: 'bad_request', message: 'the request body could not be read' } });
    }
    if (log) log.error(`${req.method} ${req.path} failed: ${err && err.message}`);
    return res.status(500).json({ error: { code: 'internal', message: 'something went wrong' } });
  });
  return app;
}

module.exports = { createApp };
