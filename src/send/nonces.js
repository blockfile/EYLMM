'use strict';

// The pending count comes from an Elysium node, which may lag a block behind a
// send the sequencer has just taken, so the local tracker is authoritative once
// seeded, and the sender corrects it from refusals (nonce-low/high/blocked) and
// receipts.
function createNonces({ rpc }) {
  const next = new Map();
  const key = (a) => a.toLowerCase();
  return {
    async next(address) {
      const k = key(address);
      if (!next.has(k)) next.set(k, Number(BigInt(await rpc.call('eth_getTransactionCount', [address, 'pending']))));
      return next.get(k);
    },
    confirm(address, nonce) {
      const k = key(address);
      if (!next.has(k) || nonce + 1 > next.get(k)) next.set(k, nonce + 1);
    },
    set(address, nonce) { next.set(key(address), nonce); },
    forget(address) { next.delete(key(address)); },
  };
}

module.exports = { createNonces };
