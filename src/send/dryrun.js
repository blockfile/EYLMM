'use strict';
const { SEND_METHODS } = require('../rpc/client');

class DryRunError extends Error {
  constructor(method) {
    super(`DRY_RUN: ${method} was not sent`);
    this.name = 'DryRunError';
    this.method = method;
  }
}

// Wraps an RPC so that, in dry run, nothing that signs or broadcasts can
// reach the network. The sender also short-circuits in dry run; this is the
// second fence, and the one the guard test proves.
function guardSends(rpc, { dryRun }) {
  if (!dryRun) return rpc;
  return {
    url: rpc.url,
    call(method, params) {
      if (SEND_METHODS.has(method)) return Promise.reject(new DryRunError(method));
      return rpc.call(method, params);
    },
    async batch(requests) {
      const passthrough = requests.filter((r) => !SEND_METHODS.has(r.method));
      const results = passthrough.length ? await rpc.batch(passthrough) : [];
      let i = 0;
      return requests.map((r) => (SEND_METHODS.has(r.method) ? { error: new DryRunError(r.method) } : results[i++]));
    },
  };
}

module.exports = { guardSends, DryRunError };
