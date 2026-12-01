'use strict';
const { RpcError } = require('../../src/rpc/client');

// handlers: { [method]: (params, callIndex) => result | throws }
function fakeRpc(handlers = {}) {
  const calls = [];
  async function call(method, params = []) {
    calls.push({ method, params });
    const h = handlers[method];
    if (!h) throw new RpcError({ code: -32601, message: `fakeRpc: no handler for ${method}` });
    return h(params, calls.length - 1);
  }
  async function batch(requests) {
    const out = [];
    for (const r of requests) {
      try { out.push({ result: await call(r.method, r.params) }); } catch (error) { out.push({ error }); }
    }
    return out;
  }
  return { url: 'fake://rpc', call, batch, calls };
}

// Layers handlers over a base rpc. A handler gets (params, next); next() asks the base.
// Methods with no handler go straight to the base. Batches go through the layer too.
function overlayRpc(base, handlers = {}) {
  const calls = [];
  async function call(method, params = []) {
    calls.push({ method, params });
    const next = () => base.call(method, params);
    const h = handlers[method];
    return h ? h(params, next) : next();
  }
  async function batch(requests) {
    const out = [];
    for (const r of requests) {
      try { out.push({ result: await call(r.method, r.params) }); } catch (error) { out.push({ error }); }
    }
    return out;
  }
  return { url: base.url, call, batch, calls };
}

module.exports = { fakeRpc, overlayRpc };
