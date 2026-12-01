'use strict';
const { encodeBytes32String, getAddress, ZeroAddress } = require('ethers');
const { REGISTRY } = require('./abi');
const { callMany, callView } = require('./call');

const NAMES = ['factory', 'lens', 'router', 'poolManager', 'quoteRegistry', 'universalRouter', 'permit2', 'quoter'];

async function loadAddresses(rpc, registry) {
  const results = await callMany(rpc, [
    ...NAMES.map((name) => ({ to: registry, iface: REGISTRY, fn: 'get', args: [encodeBytes32String(name)] })),
    { to: registry, iface: REGISTRY, fn: 'hooks' },
  ]);
  const out = {};
  NAMES.forEach((name, i) => {
    const addr = results[i][0];
    if (!addr || addr === ZeroAddress) throw new Error(`registry has no "${name}"`);
    out[name] = getAddress(addr);
  });
  out.hooks = [...results[NAMES.length][0]].map(getAddress);
  return out;
}

async function isKnownHook(rpc, registry, hook) {
  const [known] = await callView(rpc, { to: registry, iface: REGISTRY, fn: 'isKnownHook', args: [hook] });
  return Boolean(known);
}

module.exports = { loadAddresses, isKnownHook, NAMES };
