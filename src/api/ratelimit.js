'use strict';

// Per-IP rate limit for the public routes (spec 8, PUBLIC_RATE_PER_MIN): a fixed one-minute
// window per address. Over it: 429 with retry-after. In memory: one server process.
function rateLimit({ perMin, now = Date.now, windowMs = 60_000 }) {
  const hits = new Map(); // ip -> { start, count }
  let swept = 0;
  return function limiter(req, res, next) {
    const t = now();
    if (t - swept >= windowMs) {
      for (const [ip, h] of hits) if (t - h.start >= windowMs) hits.delete(ip);
      swept = t;
    }
    const ip = req.ip || 'unknown';
    let h = hits.get(ip);
    if (!h || t - h.start >= windowMs) {
      h = { start: t, count: 0 };
      hits.set(ip, h);
    }
    h.count += 1;
    if (h.count <= perMin) return next();
    const retry = Math.max(1, Math.ceil((h.start + windowMs - t) / 1000));
    res.set('retry-after', String(retry));
    return res.status(429).json({ error: { code: 'rate_limited', message: `more than ${perMin} requests a minute from this address; retry in ${retry} s` } });
  };
}

module.exports = { rateLimit };
