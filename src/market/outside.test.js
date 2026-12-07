'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { addressSet, outsideSwapsSince, codeKind } = require('./outside');

const US = '0x00000000000000000000000000000000000000aa';
const BOB = '0x0000000000000000000000000000000000000b0b';
const EVE = '0x0000000000000000000000000000000000000e5e';
const OWNER = '0x0000000000000000000000000000000000000c0c';
const SINCE = 1000; // our last trade of the other side, in chain seconds
// Each swap its own transaction, unless a test says otherwise.
let nextTx = 0;
const swap = (blockTime, trader, quote = 1, o = {}) => ({ txHash: `0x${(nextTx += 1).toString(16).padStart(64, '0')}`, blockTime, trader, side: 'buy', quote, ours: false, ...o });
// The outside swaps since SINCE, for an agent trading from US, with the owner's wallet excluded and Eve marked as a counter-trader.
const count = (swaps, o = {}) => outsideSwapsSince({ swaps, sinceSec: SINCE, minQuote: 0.015, ourAddress: US, excluded: [OWNER], counters: new Set([EVE]), ...o });

test('outsideSwapsSince counts other traders\' swaps of either side strictly after our last opposite trade', () => {
  assert.equal(count([swap(1001, BOB), swap(1500, BOB, 2, { side: 'sell' })]), 2);
  assert.equal(count([swap(1000, BOB)]), 0, 'a same-second tie is not after it');
  assert.equal(count([swap(999, BOB)]), 0);
  assert.equal(count([]), 0, 'nothing since');
});

test('outsideSwapsSince: a swap under OUTSIDE_SWAP_MIN_QUOTE is dust, not a trade', () => {
  assert.equal(count([swap(1001, BOB, 0.0149), swap(1002, BOB, 0.015)]), 1);
  assert.equal(count([swap(1001, BOB, 0.0149)], { minQuote: 0 }), 1, 'no minimum: any swap that moved quote');
  assert.equal(count([swap(1001, BOB, 0)], { minQuote: 0 }), 0, 'a swap that moved no quote is none');
});

test('outsideSwapsSince leaves out our own swaps, the owner\'s wallets and counter-traders, whatever the case', () => {
  const swaps = [
    swap(1001, US), swap(1002, BOB, 1, { ours: true }), swap(1003, '0x00000000000000000000000000000000000000AA'),
    swap(1004, OWNER), swap(1005, '0x0000000000000000000000000000000000000C0C'),
    swap(1006, EVE),
  ];
  assert.equal(count(swaps), 0);
  assert.equal(count(swaps, { counters: null }), 1, 'counter-traders not known (the band strategy): Eve counts');
  assert.equal(count(swaps, { excluded: [] }), 2, 'no wallet excluded: the owner\'s two count');
  assert.equal(count([...swaps, swap(1007, BOB)]), 1);
  assert.equal(count([swap(1001, BOB)], { ourAddress: null }), 1, 'no trading address: only the ours flag says ours');
});

test('outsideSwapsSince: a swap whose trader, time or quote is unknown never counts', () => {
  assert.equal(count([swap(1001, null), swap(1002, ''), swap(NaN, BOB), swap(1003, BOB, '5'), swap(1004, BOB, NaN), null, 'x']), 0);
});

test('outsideSwapsSince fails closed: unknown input is NaN, never a count', () => {
  const bad = [
    { swaps: null }, { swaps: 'x' }, { sinceSec: NaN }, { sinceSec: null }, { sinceSec: '1000' },
    { minQuote: -1 }, { minQuote: NaN }, { minQuote: undefined }, { minQuote: '0.015' },
    { excluded: OWNER }, { excluded: [7] }, { counters: 'eve' }, { counters: [null] },
  ];
  for (const o of bad) assert.ok(Number.isNaN(count([swap(1001, BOB)], o)), JSON.stringify(o));
});

test('addressSet: a list or Set of addresses lowercased, none for null or undefined; anything else is null', () => {
  assert.deepEqual([...addressSet(['0x0000000000000000000000000000000000000C0C', OWNER])], [OWNER]);
  assert.deepEqual([...addressSet(new Set([EVE]))], [EVE]);
  assert.equal(addressSet(null).size, 0);
  assert.equal(addressSet(undefined).size, 0);
  for (const bad of [OWNER, 7, {}, [OWNER, ''], [OWNER, null]]) assert.equal(addressSet(bad), null, JSON.stringify(bad));
});

// Review 2026-12-08 (failclosed-4): a swap's trader is its transaction's sender, which a wallet
// with contract code never is (an EIP-7702 delegated account still sends its own).
test('codeKind: no code is an account, an EIP-7702 delegation a delegated account, other code a contract; anything but hex bytes is unknown', () => {
  assert.equal(codeKind('0x'), 'account');
  assert.equal(codeKind(`0xef0100${'ab'.repeat(20)}`), 'delegated');
  assert.equal(codeKind(`0xEF0100${'AB'.repeat(20)}`), 'delegated');
  assert.equal(codeKind('0x6080604052'), 'contract');
  assert.equal(codeKind(`0xef0100${'ab'.repeat(21)}`), 'contract', 'longer than a delegation');
  assert.equal(codeKind(`0xef0100${'ab'.repeat(19)}`), 'contract', 'shorter than a delegation');
  for (const bad of [null, undefined, '', '0x0', '6080', '0xzz', 7, {}]) assert.equal(codeKind(bad), null, String(bad));
});

// Review 2026-12-08 (failclosed-5): OUTSIDE_TRADES_BETWEEN counts trades, and one transaction is one
// trade however many Swap logs it leaves: an arbitrage that buys and sells in one transaction is
// one outside trade, never two. A swap with no transaction hash cannot be told apart: it is none.
test('outsideSwapsSince counts transactions, not Swap logs: two swaps of one transaction are one trade', () => {
  const tx = `0x${'aa'.repeat(32)}`;
  assert.equal(count([swap(1001, BOB, 0.02, { txHash: tx, logIndex: 3 }), swap(1001, BOB, 0.02, { txHash: tx, logIndex: 7, side: 'sell' })]), 1);
  assert.equal(count([swap(1001, BOB, 0.02, { txHash: tx }), swap(1001, BOB, 0.02, { txHash: tx.toUpperCase().replace('0X', '0x') })]), 1, 'the hash in any case');
  assert.equal(count([swap(1001, BOB, 0.02, { txHash: tx }), swap(1002, BOB, 0.02)]), 2, 'two transactions, two trades');
  assert.equal(count([swap(1001, BOB, 1, { txHash: null }), swap(1002, BOB, 1, { txHash: '' }), swap(1003, BOB, 1, { txHash: undefined }), swap(1004, BOB, 1, { txHash: 7 })]), 0, 'no transaction hash: none');
  assert.equal(count([swap(1001, OWNER, 1, { txHash: tx }), swap(1001, BOB, 1, { txHash: tx })]), 1, 'a transaction counts by its swaps that count');
});
