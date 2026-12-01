'use strict';
const { getAddress } = require('ethers');

// contracts: { [address]: { iface, fns: { [fnName]: (args, tx) => resultArray } } }
// Returns an eth_call handler for fakeRpc. Unknown targets or functions throw.
function ethCallHandler(contracts) {
  const byAddr = new Map(Object.entries(contracts).map(([a, c]) => [getAddress(a), c]));
  return ([tx]) => {
    const c = byAddr.get(getAddress(tx.to));
    if (!c) throw new Error(`eth_call to unknown ${tx.to}`);
    const parsed = c.iface.parseTransaction({ data: tx.data, value: tx.value || 0 });
    const fn = c.fns[parsed.name];
    if (!fn) throw new Error(`eth_call: no fake for ${parsed.name}`);
    const out = fn(parsed.args, tx);
    if (typeof out === 'string' && out.startsWith('0x')) return out;
    return c.iface.encodeFunctionResult(parsed.name, out);
  };
}

module.exports = { ethCallHandler };
