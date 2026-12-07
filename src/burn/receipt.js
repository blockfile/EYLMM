'use strict';
const { ZeroAddress, getAddress } = require('ethers');
const { TOKEN } = require('../montra/abi');
const { findLogs } = require('../send/steps');
const { rawOrNull } = require('./math');

// What a live burn's receipt says it burned, for the burn step (src/burn/step.js): read from the
// token's own Transfer logs to the zero address, never from a balance. Pure. Apart from ./math.js
// because it reads logs with the send code's findLogs, which the API server never loads.

// What the receipt says `from` burned of `token`: the token's own Transfer(from, 0x0, value) logs,
// summed. → { burnedRaw, logs }: how much, and in how many logs.
function burnedFromReceipt(receipt, { token, from }) {
  const me = getAddress(from);
  const logs = findLogs(receipt, { address: token, iface: TOKEN, event: 'Transfer' })
    .filter((l) => getAddress(l.args.from) === me && getAddress(l.args.to) === ZeroAddress);
  return { burnedRaw: logs.reduce((s, l) => s + BigInt(l.args.value), 0n), logs: logs.length };
}

const succeeded = (receipt) => receipt.status === '0x1' || receipt.status === 1 || receipt.status === 1n;

// A mined burn's verdict from its receipt: 'confirmed' only when it succeeded and its logs burned
// exactly what was sent. Anything else is 'failed', with what the logs show as burnedRaw, so the
// counts stay true to the chain; a failed burn stops further burns until an operator has looked.
// → { status, burnedRaw, error }.
function judgeBurn({ receipt, token, from, intendedRaw }) {
  const intended = rawOrNull(intendedRaw);
  if (intended === null) return { status: 'failed', burnedRaw: 0n, error: `the amount sent is not a whole raw amount: ${String(intendedRaw)}` };
  if (!receipt) return { status: 'failed', burnedRaw: 0n, error: 'no receipt to read the burn from' };
  if (!succeeded(receipt)) return { status: 'failed', burnedRaw: 0n, error: 'the burn was mined and reverted: nothing was burned' };
  const { burnedRaw, logs } = burnedFromReceipt(receipt, { token, from });
  if (!logs) return { status: 'failed', burnedRaw, error: 'the burn was mined, but its receipt has no Transfer from the trading wallet to the zero address' };
  if (burnedRaw !== intended) return { status: 'failed', burnedRaw, error: `the receipt's Transfer logs burned ${burnedRaw}, not the ${intended} sent` };
  return { status: 'confirmed', burnedRaw, error: null };
}

module.exports = { burnedFromReceipt, judgeBurn };
