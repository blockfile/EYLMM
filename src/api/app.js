'use strict';
const express = require('express');
const cors = require('cors');
const { publicRouter, HttpError } = require('./public');
const { sseHandler } = require('./sse');
const { rateLimit } = require('./ratelimit');

// The API (spec 8): JSON only, CORS from CORS_ORIGINS, public routes rate-limited per IP, errors
// as { error: { code, message } }. It holds no key and loads no sender. `log` is optional.
function createApp({ db, config, now = Date.now, log = null }) {
  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 'loopback'); // behind a local nginx: req.ip is the client's
  const origins = config.api.corsOrigins;
  app.use(cors({
    origin: (origin, cb) => cb(null, Boolean(origin) && (origins.includes('*') || origins.includes(origin))),
    methods: ['GET', 'POST', 'PUT', 'OPTIONS'],
    allowedHeaders: ['content-type', 'x-api-key', 'last-event-id'],
    maxAge: 600,
  }));
  app.use(express.json({ limit: '16kb' }));

  const limiter = rateLimit({ perMin: config.api.publicRatePerMin, now });
  app.get('/api/stream', limiter, sseHandler({ db, config, now }));
  app.use('/api', limiter, publicRouter({ db, config, now }));

  app.use((req, res) => res.status(404).json({ error: { code: 'not_found', message: `no route ${req.method} ${req.path}` } }));
  // A 500 says something went wrong, never what: no database or host names to a stranger.
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err instanceof HttpError) return res.status(err.status).json({ error: { code: err.code, message: err.message, ...err.extra } });
    if (err && err.type === 'entity.parse.failed') return res.status(400).json({ error: { code: 'bad_json', message: 'the body is not valid JSON' } });
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: { code: 'too_large', message: 'the body is larger than 16 kB' } });
    if (log) log.error(`${req.method} ${req.path} failed: ${err && err.message}`);
    return res.status(500).json({ error: { code: 'internal', message: 'something went wrong' } });
  });
  return app;
}

module.exports = { createApp };
