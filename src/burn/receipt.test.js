'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Interface, ZeroAddress, getAddress } = require('ethers');
const { TOKEN } = require('../montra/abi');
const { burnedFromReceipt, judgeBurn } = require('./receipt');

const TOKEN_ADDR = getAddress('0x7e57000000000000000000000000000000007e57');
const OTHER = getAddress('0x9a07000000000000000000000000000000009a07');
const ME = getAddress('0x70997970c51812dc3a010c7d01b50e0d17dc79c8');
const STRANGER = getAddress('0x5e5e000000000000000000000000000000005e5e');
const TRANSFER = new Interface(['event Transfer(address indexed from, address indexed to, uint256 value)']);
const transferLog = (address, from, to, value) => ({ address, ...TRANSFER.encodeEventLog('Transfer', [from, to, value]) });
const receiptOf = (logs, status = '0x1') => ({ status, logs });

// ---- the burned amount comes from the receipt's Transfer(wallet → 0x0) logs, never a balance ----

test('burnedFromReceipt sums the token\'s Transfer logs from the wallet to the zero address, and nothing else', () => {
  const logs = [
    transferLog(TOKEN_ADDR, ME, ZeroAddress, 7n),
    transferLog(TOKEN_ADDR, ME, STRANGER, 1000n), // a transfer, not a burn
    transferLog(OTHER, ME, ZeroAddress, 1000n), // another token's burn
    transferLog(TOKEN_ADDR, STRANGER, ZeroAddress, 1000n), // someone else's burn
    { address: TOKEN_ADDR, ...TOKEN.encodeEventLog('Approval', [ME, STRANGER, 5n]) },
  ];
  assert.deepEqual(burnedFromReceipt(receiptOf(logs), { token: TOKEN_ADDR, from: ME }), { burnedRaw: 7n, logs: 1 });
  assert.deepEqual(burnedFromReceipt(receiptOf([...logs, transferLog(TOKEN_ADDR, ME, ZeroAddress, 3n)]), { token: TOKEN_ADDR.toLowerCase(), from: ME.toLowerCase() }), { burnedRaw: 10n, logs: 2 });
  assert.deepEqual(burnedFromReceipt(receiptOf([]), { token: TOKEN_ADDR, from: ME }), { burnedRaw: 0n, logs: 0 });
  assert.deepEqual(burnedFromReceipt({ status: '0x1' }, { token: TOKEN_ADDR, from: ME }), { burnedRaw: 0n, logs: 0 });
});

test('judgeBurn: confirmed only when the receipt succeeded and burned exactly the amount sent', () => {
  const ok = receiptOf([transferLog(TOKEN_ADDR, ME, ZeroAddress, 500n)]);
  assert.deepEqual(judgeBurn({ receipt: ok, token: TOKEN_ADDR, from: ME, intendedRaw: 500n }), { status: 'confirmed', burnedRaw: 500n, error: null });
  assert.deepEqual(judgeBurn({ receipt: { ...ok, status: 1 }, token: TOKEN_ADDR, from: ME, intendedRaw: '500' }), { status: 'confirmed', burnedRaw: 500n, error: null });
});

test('judgeBurn: a reverted receipt, a missing log or another amount is a failed burn, with what the logs show', () => {
  const reverted = judgeBurn({ receipt: receiptOf([], '0x0'), token: TOKEN_ADDR, from: ME, intendedRaw: 500n });
  assert.equal(reverted.status, 'failed');
  assert.equal(reverted.burnedRaw, 0n);
  assert.match(reverted.error, /reverted/);
  const missing = judgeBurn({ receipt: receiptOf([transferLog(TOKEN_ADDR, ME, STRANGER, 500n)]), token: TOKEN_ADDR, from: ME, intendedRaw: 500n });
  assert.deepEqual([missing.status, missing.burnedRaw], ['failed', 0n]);
  assert.match(missing.error, /no Transfer from the trading wallet to the zero address/);
  const less = judgeBurn({ receipt: receiptOf([transferLog(TOKEN_ADDR, ME, ZeroAddress, 499n)]), token: TOKEN_ADDR, from: ME, intendedRaw: 500n });
  assert.deepEqual([less.status, less.burnedRaw], ['failed', 499n]);
  assert.match(less.error, /burned 499, not the 500 sent/);
  const more = judgeBurn({ receipt: receiptOf([transferLog(TOKEN_ADDR, ME, ZeroAddress, 500n), transferLog(TOKEN_ADDR, ME, ZeroAddress, 1n)]), token: TOKEN_ADDR, from: ME, intendedRaw: 500n });
  assert.deepEqual([more.status, more.burnedRaw], ['failed', 501n]);
  const none = judgeBurn({ receipt: null, token: TOKEN_ADDR, from: ME, intendedRaw: 500n });
  assert.deepEqual([none.status, none.burnedRaw], ['failed', 0n]);
  assert.match(none.error, /no receipt/);
});
