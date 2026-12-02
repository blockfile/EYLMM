'use strict';
// A real HTTP server on a free port for Express apps, as moontra's API tests do (no supertest):
// listen(app) → { base, close }, request(base, path, opts) → { status, headers, body, text }, and
// readSse(url, { headers, until, timeoutMs }) for event streams.
const { once } = require('node:events');

async function listen(app) {
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    base: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

async function request(base, path, { method = 'GET', headers = {}, body } = {}) {
  const init = { method, headers: { ...headers } };
  if (body !== undefined) {
    init.headers['content-type'] = init.headers['content-type'] || 'application/json';
    init.body = typeof body === 'string' ? body : JSON.stringify(body);
  }
  const res = await fetch(base + path, init);
  const text = await res.text();
  let parsed = null;
  try { parsed = text ? JSON.parse(text) : null; } catch { parsed = null; }
  return { status: res.status, headers: res.headers, body: parsed, text };
}

// Parses an SSE byte stream into { id, event, data } frames (comments kept as { comment }).
function parseFrames(raw) {
  return raw.split('\n\n').filter((b) => b.trim()).map((block) => {
    const f = {};
    for (const line of block.split('\n')) {
      if (line.startsWith(':')) f.comment = line.slice(1).trim();
      else {
        const i = line.indexOf(':');
        const k = line.slice(0, i);
        const v = line.slice(i + 1).replace(/^ /, '');
        f[k] = k === 'data' ? JSON.parse(v) : v;
      }
    }
    return f;
  });
}

// Reads a stream until until(frames, raw) is true, or timeoutMs passes; then closes it.
// `onOpen()` is called once the stream's `retry:` line arrives: the server has read where it starts
// from, so an event written after that is one the stream must send (no sleep to guess it).
async function readSse(url, { headers = {}, until = () => false, timeoutMs = 3000, onOpen = null } = {}) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const res = await fetch(url, { headers, signal: ac.signal });
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let raw = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      raw += decoder.decode(value, { stream: true });
      if (onOpen && raw.includes('retry:')) { onOpen(); onOpen = null; }
      const complete = raw.slice(0, raw.lastIndexOf('\n\n') + 2);
      if (until(parseFrames(complete), raw)) break;
    }
  } catch (err) {
    if (err.name !== 'AbortError') throw err;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return { status: res.status, headers: res.headers, frames: parseFrames(raw.slice(0, raw.lastIndexOf('\n\n') + 2)), raw };
}

module.exports = { listen, request, readSse, parseFrames };
