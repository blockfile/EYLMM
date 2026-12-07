'use strict';

// The burn's arithmetic, pure: what a filled trade owes, what is left to burn, and how much one burn
// may take (what a receipt says it burned is ./receipt.js). Raw token amounts are BigInt (or the
// decimal strings the database keeps); anything else is refused, never guessed at. Nothing here loads
// the send code: the API server reads the counts through it.

const BPS_DENOM = 10_000n;
const DIGITS = /^\d+$/;

// Raised when the counts do not add up (burned plus in flight above owed, or a count that is not a
// whole raw amount): the caller burns nothing until someone has looked.
class BurnInvariantError extends Error {
  constructor(message) { super(message); this.name = 'BurnInvariantError'; }
}

// A raw amount, 0 or more, from a BigInt or a string of digits. → BigInt, or null when it is not one.
function rawOrNull(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : null;
  if (typeof v === 'string' && DIGITS.test(v)) return BigInt(v);
  return null;
}

// What one filled trade owes: floor(tokens traded × bps / 10000). On a buy the tokens received, on
// a sell the tokens sold.
function owedRaw(tokenRaw, bps) {
  const tokens = rawOrNull(tokenRaw);
  if (tokens === null) throw new Error(`owedRaw: the tokens traded must be a whole raw amount of 0 or more, got ${String(tokenRaw)}`);
  if (!Number.isInteger(bps) || bps < 0 || bps > 10_000) throw new Error(`owedRaw: bps must be a whole number from 0 to 10000, got ${String(bps)}`);
  return (tokens * BigInt(bps)) / BPS_DENOM;
}

// What is still to burn: owed − burned − in flight. Burned plus in flight above owed means the
// counts are wrong (or something burned more than was owed): it throws, so nothing more is burned.
function outstandingRaw({ owedRaw: owed, burnedRaw: burned, inFlightRaw: inFlight } = {}) {
  const [o, b, f] = [owed, burned, inFlight].map(rawOrNull);
  if (o === null || b === null || f === null) {
    throw new BurnInvariantError(`the burn counts are not whole raw amounts (owed ${String(owed)}, burned ${String(burned)}, in flight ${String(inFlight)})`);
  }
  if (b + f > o) throw new BurnInvariantError(`burned ${b} plus in flight ${f} is above owed ${o}: no burn is sent until this is looked at`);
  return o - b - f;
}

// One burn takes what is outstanding, but never more than the wallet holds.
function burnAmountRaw({ outstandingRaw: outstanding, balanceRaw: balance } = {}) {
  const [o, h] = [outstanding, balance].map(rawOrNull);
  if (o === null || h === null) throw new Error(`burnAmountRaw: needs whole raw amounts of 0 or more (outstanding ${String(outstanding)}, balance ${String(balance)})`);
  return o < h ? o : h;
}

module.exports = { owedRaw, outstandingRaw, burnAmountRaw, BurnInvariantError, rawOrNull };
