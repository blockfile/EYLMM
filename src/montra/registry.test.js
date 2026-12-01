'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeBytes32String, decodeBytes32String, getAddress } = require('ethers');
const { loadAddresses, isKnownHook } = require('./registry');
const { REGISTRY } = require('./abi');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { ethCallHandler } = require('../../test/helpers/ethCall');

const REG = '0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7';
const BOOK = {
  factory: '0x0000000000000000000000000000000000000f01', lens: '0x0000000000000000000000000000000000000f02',
  router: '0x0000000000000000000000000000000000000f03', poolManager: '0x0000000000000000000000000000000000000f04',
  quoteRegistry: '0x0000000000000000000000000000000000000f05', universalRouter: '0x0000000000000000000000000000000000000f06',
  permit2: '0x0000000000000000000000000000000000000f07', quoter: '0x0000000000000000000000000000000000000f08',
};
const HOOK = '0x0000000000000000000000000000000000000f09';

function registryRpc() {
  return fakeRpc({ eth_call: ethCallHandler({ [REG]: { iface: REGISTRY, fns: {
    get: ([key]) => [BOOK[decodeBytes32String(key)] || '0x0000000000000000000000000000000000000000'],
    hooks: () => [[HOOK]],
    isKnownHook: ([h]) => [h.toLowerCase() === HOOK.toLowerCase()],
  } } }) });
}

test('loads every name the console needs from the live registry', async () => {
  const a = await loadAddresses(registryRpc(), REG);
  for (const [k, v] of Object.entries(BOOK)) assert.equal(a[k], getAddress(v), k);
  assert.deepEqual(a.hooks, [getAddress(HOOK)]);
});

test('a name the registry does not know is an error, never a zero address', async () => {
  const rpc = fakeRpc({ eth_call: ethCallHandler({ [REG]: { iface: REGISTRY, fns: { get: () => ['0x0000000000000000000000000000000000000000'], hooks: () => [[]] } } }) });
  await assert.rejects(loadAddresses(rpc, REG), /registry has no "factory"/);
});

test('isKnownHook asks the registry', async () => {
  assert.equal(await isKnownHook(registryRpc(), REG, HOOK), true);
  assert.equal(await isKnownHook(registryRpc(), REG, BOOK.lens), false);
});

test('keys are ASCII right-padded bytes32', () => {
  assert.equal(encodeBytes32String('factory').length, 66);
  assert.equal(encodeBytes32String('factory'), '0x666163746f727900000000000000000000000000000000000000000000000000');
});
