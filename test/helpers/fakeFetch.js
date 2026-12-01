'use strict';
// routes: array of (url, init) => { status, headers?, json?, text? } | undefined (falls through)
function fakeFetch(routes) {
  const seen = [];
  async function fetchImpl(url, init = {}) {
    seen.push({ url: String(url), init });
    for (const r of routes) {
      const out = r(String(url), init);
      if (out) {
        const headers = new Map(Object.entries(out.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
        return {
          status: out.status ?? 200,
          ok: (out.status ?? 200) < 400,
          headers: { get: (k) => headers.get(k.toLowerCase()) ?? null },
          json: async () => out.json,
          text: async () => out.text ?? JSON.stringify(out.json),
        };
      }
    }
    throw new Error(`fakeFetch: no route for ${url}`);
  }
  fetchImpl.seen = seen;
  return fetchImpl;
}
module.exports = { fakeFetch };
