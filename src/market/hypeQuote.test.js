'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ZeroAddress } = require('ethers');
const { hypeQuoteReader, lazyHypeQuote } = require('./hypeQuote');

const MONTRA = '0x00000000000000000000000000000000000000a1';
const KNTQ = '0x00000000000000000000000000000000000000b2';
const HOOKS = '0x00000000000000000000000000000000000000c3';
const QUOTER = '0x00000000000000000000000000000000000000d4';
const pool = { quoteIsNative: false, quote: MONTRA, quoteSymbol: 'MONTRA', addresses: { quoter: QUOTER } };
// The gas top-up's route: MONTRA → KNTQ through MONTRA's own pool, then KNTQ → HYPE through a plain one.
const toHype = [
  { intermediateCurrency: KNTQ, fee: 10000, tickSpacing: 200, hooks: HOOKS, hookData: '0x' },
  { intermediateCurrency: ZeroAddress, fee: 3000, tickSpacing: 60, hooks: ZeroAddress, hookData: '0x' },
];

test('a HYPE quote needs no route: the amount is already in quote units', async () => {
  const reader = await hypeQuoteReader(null, { quoteIsNative: true }, { routeFor: () => assert.fail('no route is read') });
  assert.equal(await reader({ blockNumber: 5, hypeRaw: 123n }), 123n);
});

test('another quote is priced along the gas route walked backwards, from HYPE, at the block asked', async () => {
  const calls = [];
  const reader = await hypeQuoteReader('rpc', pool, {
    routeFor: async ({ rpc, poolInfo }) => { assert.equal(rpc, 'rpc'); assert.equal(poolInfo, pool); return toHype; },
    quote: async (rpc, quoter, args) => { calls.push({ rpc, quoter, ...args }); return 4190n; },
  });
  assert.equal(await reader({ blockNumber: 255, hypeRaw: 50n }), 4190n);
  assert.deepEqual(calls, [{
    rpc: 'rpc', quoter: QUOTER, currencyIn: ZeroAddress, amountIn: 50n, blockTag: '0xff',
    path: [
      { intermediateCurrency: KNTQ, fee: 3000, tickSpacing: 60, hooks: ZeroAddress, hookData: '0x' },
      { intermediateCurrency: MONTRA, fee: 10000, tickSpacing: 200, hooks: HOOKS, hookData: '0x' },
    ],
  }]);
});

test('no route, or one that does not end in HYPE, is refused: there is no cap to give', async () => {
  await assert.rejects(hypeQuoteReader('rpc', pool, { routeFor: async () => null }), /no read-only route between HYPE and MONTRA/);
  await assert.rejects(hypeQuoteReader('rpc', pool, { routeFor: async () => [toHype[0]] }), /no read-only route/);
});

test('the lazy reader finds the route once, on first use, and tries again after a failure', async () => {
  let routes = 0;
  let fail = true;
  const lazy = lazyHypeQuote('rpc', {
    routeFor: async () => { routes += 1; if (fail) throw new Error('rpc down'); return toHype; },
    quote: async (rpc, quoter, { amountIn }) => amountIn * 2n,
  });
  await assert.rejects(lazy({ poolInfo: pool, blockNumber: 1, hypeRaw: 10n }), /rpc down/);
  fail = false;
  assert.equal(await lazy({ poolInfo: pool, blockNumber: 1, hypeRaw: 10n }), 20n);
  assert.equal(await lazy({ poolInfo: pool, blockNumber: 2, hypeRaw: 7n }), 14n);
  assert.equal(routes, 2);
});
