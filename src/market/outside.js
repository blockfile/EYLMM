'use strict';

// Who is outside: everyone but us and the owner's own wallets (EXCLUDED_WALLETS). Pure: nothing
// here reads a clock, a database or the chain. The agent's check context feeds outsideSwapsSince
// the stored swaps and the replay its recorded ones, so both count alike (OUTSIDE_TRADES_BETWEEN).

const lower = (a) => String(a || '').toLowerCase();

// A list or Set of addresses as a Set of lowercased ones; null or undefined is none. Anything
// else, or an entry that is not a non-empty string, is null: the caller fails closed on it.
function addressSet(list) {
  if (list === null || list === undefined) return new Set();
  if (!Array.isArray(list) && !(list instanceof Set)) return null;
  const out = new Set();
  for (const a of list) {
    if (typeof a !== 'string' || !a) return null;
    out.add(a.toLowerCase());
  }
  return out;
}

// How many outside trades landed after `sinceSec` (our last trade of the other side, in chain
// seconds; a swap in the same second is not after it), for opposite_side_gap's
// OUTSIDE_TRADES_BETWEEN. A swap counts when it moved at least `minQuote` of quote (and some), and
// its trader is known and is not us (`ours`, or `ourAddress`), not `excluded` (the owner's wallets)
// and not one of `counters` (the traders marked as trading against us; null where they are not
// known). A trade is a transaction: the swaps of one that count are one trade however many there
// are (an arbitrage that buys and sells at once is one, never two). A swap whose time, trader,
// quote or transaction hash is unknown never counts. Unknown input is NaN, which blocks.
function outsideSwapsSince({ swaps, sinceSec, minQuote, ourAddress = null, excluded = [], counters = null }) {
  const ex = addressSet(excluded);
  const against = addressSet(counters);
  if (!Array.isArray(swaps) || !Number.isFinite(sinceSec) || !(Number.isFinite(minQuote) && minQuote >= 0) || !ex || !against) return NaN;
  const us = lower(ourAddress);
  const trades = new Set();
  for (const s of swaps) {
    if (!s || typeof s !== 'object' || !(Number.isFinite(s.blockTime) && s.blockTime > sinceSec)) continue;
    if (!(Number.isFinite(s.quote) && s.quote > 0 && s.quote >= minQuote)) continue;
    if (typeof s.txHash !== 'string' || !s.txHash) continue;
    const who = lower(s.trader);
    if (!who || s.ours === true || who === us || ex.has(who) || against.has(who)) continue;
    trades.add(s.txHash.toLowerCase());
  }
  return trades.size;
}

// What a wallet is, from the code at its address (eth_getCode's answer). A swap's trader is its
// transaction's sender (ingest), which a contract (a Safe, a smart account) never is, so a contract
// in EXCLUDED_WALLETS would never match its own swaps. → 'account' with no code; 'delegated' for an
// EIP-7702 delegation (0xef0100 and the delegate's address: an account that still sends its own
// transactions); 'contract' for any other code; null when the answer is not hex bytes (unknown).
function codeKind(code) {
  if (typeof code !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(code)) return null;
  if (code === '0x') return 'account';
  if (/^0xef0100[0-9a-f]{40}$/i.test(code)) return 'delegated';
  return 'contract';
}

module.exports = { addressSet, outsideSwapsSince, codeKind };
