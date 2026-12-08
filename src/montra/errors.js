'use strict';
const { ALL_ERRORS } = require('./abi');
const { RpcError } = require('../rpc/client');

// RPC refusals → what the sender does next: Montra's codes of 2026-11-27 (old docs 2220-2239), kept
// for any RPC that still answers them; the sequencer's own refusals (docs 2026-12-03 2507); anything
// else may have been sent (2509). A `limit` carries a `scope` and `retryAfter` (2523).
const WAIT = new Set(['limit', 'busy', 'nodes', 'in-flight', 'budget', 'paused']);
const PERMANENT = new Set(['scope', 'invalid', 'contract-sender', 'guard', 'gas-limit', 'gas-low']);

const MESSAGES = {
  TooLittleReceived: 'The price moved past your minimum output; re-quote and try again.',
  Expired: 'The trade deadline passed before it could run; re-sign it.',
  PoolNotInitialized: 'The pool is not visible on chain yet; wait for the launch to land.',
  IncorrectValue: 'The HYPE sent does not match the amount; this is a console bug.',
  FailedDeployment: 'This launch (same salt) already exists; it was sent before.',
  InvalidFeeRecipient: 'A fee recipient is not allowed (zero address or a system contract).',
  InvalidRecipients: 'The fee split is not valid (zero address, duplicate, or shares not summing to 10,000).',
  LaunchesPaused: 'Montra has paused launches.',
  QuoteNotEnabled: 'That quote asset is not enabled on Montra.',
  FirstBuySlippage: 'The first buy would get less than its minimum.',
  ERC20InsufficientAllowance: 'The token allowance is too low; approve first.',
  ERC20InsufficientBalance: 'The wallet does not hold enough of that token.',
};

// Parses a field the RPC sends as a number, decimal string or 0x-hex string.
// Anything else (floats, exponents, negatives, words, objects) is undefined.
function parseUint(v) {
  if (typeof v === 'bigint') return v >= 0n ? v : undefined;
  if (typeof v === 'number') return Number.isSafeInteger(v) && v >= 0 ? BigInt(v) : undefined;
  if (typeof v === 'string' && /^(0x[0-9a-fA-F]+|[0-9]+)$/.test(v)) return BigInt(v);
  return undefined;
}

// A nonce the sender can sign with: a safe non-negative integer, else undefined.
function usableNonce(v) {
  const n = parseUint(v);
  return n !== undefined && n <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(n) : undefined;
}

// A nonce refusal that names no next nonce the sender may sign at: unless it is "too high", the sender
// looks for a receipt of the bytes it tried (they may be its own, taken); then it refuses the send, and
// reads the account's nonce from the chain again for its next one (sender.js). Never 'permanent': the
// account may be used outside ELYMM (the fee wallet is the owner's own), and only a re-read gets past that.
const NO_NONCE = (code) => ({
  action: 'reread-nonce',
  code,
  message: `The RPC refused the nonce (${code}) without a usable next nonce; the account's nonce is read again from the chain for its next send.`,
});

// A refusal that says the nonce is too low or too high (rehearsal 2026-12-08: anvil answered -32003
// "Transaction rejected: nonce too low"). Read only where the sequencer's other refusals are (below:
// -32000, and anvil's -32003). Signed again only at the sequencer's own next nonce, as Montra passes it
// on: -32000 with geth's "state: N" (Elysium is Nitro: "nonce too low: address 0x…, tx: 18 state: 19").
// Any other next nonce (-32003's, another wording's: "next nonce 19, tx nonce 18") is never signed at:
// it may answer bytes an RPC already passed on, whose receipt shows only after the sender's check.
const NONCE_REFUSAL = /^nonce too (low|high)\b/i;
function nonceRefusal(m, msg, rpcCode) {
  const code = `nonce-${m[1].toLowerCase()}`;
  const next = rpcCode === -32000 ? usableNonce((/\bstate:\s*(\d+)/i.exec(msg) || [])[1]) : undefined;
  return next === undefined ? NO_NONCE(code) : { action: 'use-next', code, next, message: `The sequencer refused the nonce (${code}); re-signing at ${next}.` };
}

// Anvil (a rehearsal on an anvil fork) refuses with -32003 and "Transaction rejected: " before the
// node's words; Montra's own -32003 with no data.montra is "sending switched off" (below).
const ANVIL_REJECTED = /^transaction rejected:\s*/i;

// The sequencer's other refusals, passed on in its words (docs 2026-12-03 2507): geth's messages, the
// ones Montra's site reads the same way for a wallet on another RPC, plus "already known". Each says the
// sequencer did not take the bytes ("already known": it has them). Read only for code -32000, or anvil's
// -32003 after its "Transaction rejected: ", with no data.montra, and only at the start of the message,
// so an answer that quotes one stays unknown, as does one under any other code: it may have been sent.
const SEQUENCER = [
  [/^max fee per gas less than block base fee\b/i, (m, msg) => {
    const base = parseUint((/\bbaseFee:\s*(\d+)/i.exec(msg) || [])[1]);
    // Twice the base fee: the sender's own rule (send/fees.js feeFieldsFromBase).
    return base ? { action: 'raise-fee', code: 'fee-low', need: 2n * base, message: 'The fee cap is under the base fee; raising it.' }
      : { action: 'permanent', code: 'fee-low', message: 'The sequencer refused the fee cap without a usable base fee; check the fee settings before retrying.' };
  }],
  [/^insufficient funds for gas \* price \+ value\b/i, () => ({ action: 'funds', code: 'funds', message: 'The wallet cannot pay for this transaction; top it up.' })],
  [/^intrinsic gas too low\b/i, () => ({ action: 'permanent', code: 'gas-low', message: 'The sequencer refused the gas limit (gas-low); fix the gas limit for this transaction.' })],
  [/^already known\b/i, () => ({ action: 'reconcile', code: 'already-known', message: 'The sequencer already has these bytes; waiting for them to land.' })],
];

// The send RPC will not send at all: Montra's site knows 'read-only' and 'public-rpc', and -32601 for a
// method an RPC does not serve. Nothing was sent, and nothing will be through this RPC.
const NO_SENDS = /^this RPC (is read-only|no longer (sends transactions|serves wallets))/i;

function hexFrom(data) {
  if (typeof data === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(data)) return data;
  if (data && typeof data === 'object') {
    for (const k of ['data', 'revert', 'error']) if (typeof data[k] === 'string' && /^0x[0-9a-fA-F]{8,}$/.test(data[k])) return data[k];
  }
  return null;
}

function parseOne(hex) {
  try { return ALL_ERRORS.parseError(hex) || null; } catch { return null; }
}

// Unwraps UnexpectedRevert / UnexpectedRevertBytes (arg 0) and WrappedError (arg 2,
// facts §8.3), at most 4 layers. Returns the innermost decodable error, or the
// last decodable wrapper when the bytes inside it do not decode.
function decodeRevert(data) {
  let hex = hexFrom(data);
  let parsed = hex ? parseOne(hex) : null;
  for (let i = 0; parsed && i < 4; i++) {
    const idx = parsed.name === 'WrappedError' ? 2 : (parsed.name === 'UnexpectedRevert' || parsed.name === 'UnexpectedRevertBytes') ? 0 : -1;
    if (idx < 0) break;
    const innerHex = hexFrom(parsed.args[idx]);
    const inner = innerHex ? parseOne(innerHex) : null;
    if (!inner) break;
    parsed = inner;
  }
  if (!parsed) return null;
  return { name: parsed.name, args: parsed.args, selector: parsed.selector, message: MESSAGES[parsed.name] || `Reverted: ${parsed.name}` };
}

// The node's own answer that a call reverted: an RpcError with code 3, a revert callView decoded
// (err.revert), or "execution reverted" in its message (a node that answers a revert without data
// under -32000). The client's HTTP failures (a 5xx, a 429) are RpcErrors too, but no answer from the
// node, so they are never a revert, and neither is anything that is not an RpcError.
function isRevert(err) {
  return err instanceof RpcError && (err.code === 3 || Boolean(err.revert) || /execution reverted/i.test(String(err.message)));
}

function explainRefusal(err) {
  try {
    return explainRefusalUnsafe(err);
  } catch {
    return { action: 'unknown', message: 'Unknown RPC error' };
  }
}

function explainRefusalUnsafe(err) {
  const data = err && err.data;
  const d = data && typeof data === 'object' ? data : {};
  const code = d.montra;
  if (err && err.code === 429) return { action: 'wait', code: 'http-429', retryAfterSec: Number(d.retryAfter) || 2, message: 'The RPC is rate-limiting this server.' };
  // A provider's limit (Conduit's -32017 on Elysium's public RPC, QuickNode's -32007): by code only; the
  // message-based PROVIDER_LIMIT in rpc/client.js stays a rule for reads.
  if (err && (err.code === -32017 || err.code === -32007)) return { action: 'wait', code: 'provider-limit', retryAfterSec: Number(d.retryAfter) || 2, message: 'The send RPC is rate-limiting this server; nothing was sent.' };
  if (WAIT.has(code)) return { action: 'wait', code, retryAfterSec: Number(d.retryAfter) || 5, message: `Montra RPC is holding sends (${code}).` };
  const said = String((err && err.message) || '').trim();
  if (code === 'read-only' || code === 'public-rpc' || (err && err.code === -32601) || (code === undefined && NO_SENDS.test(said))) {
    return {
      action: 'off',
      code: code || (err.code === -32601 ? 'no-send-method' : /serves wallets/i.test(said) ? 'public-rpc' : 'read-only'),
      message: 'The send RPC does not send transactions; nothing was sent. Point MONTRA_RPC_URL at another Elysium RPC (Elysium\'s own: https://rpc.elysium.kinetiq.xyz) and restart the agent.',
    };
  }
  switch (code) {
    case 'nonce-low':
    case 'nonce-high': {
      const next = usableNonce(d.next);
      if (next === undefined) return NO_NONCE(code);
      return { action: 'use-next', code, next, message: `Nonce out of line (${code}).` };
    }
    case 'nonce-pending':
      return { action: 'never-resend', code, message: 'A transaction at this nonce is already pending; it must not be resent.' };
    case 'nonce-blocked': {
      const next = usableNonce(d.next);
      if (next === undefined) return NO_NONCE(code);
      return { action: 'resign-next', code, next, message: 'An earlier send was dropped; re-signing at the next nonce.' };
    }
    case 'not-posted':
      return { action: 'reconcile', code, message: 'Montra could not confirm posting; checking whether it landed before resending.' };
    case 'fee-low': {
      const need = parseUint(d.need);
      if (need === undefined || need === 0n) {
        return { action: 'permanent', code, message: `Montra refused the fee (${code}) without a usable fee amount; check the fee settings before retrying.` };
      }
      return { action: 'raise-fee', code, need, message: 'Fee cap too low; raising it.' };
    }
    case 'funds':
      return { action: 'funds', code, message: 'The wallet cannot pay for this transaction; top it up.' };
    case 'barred':
      return { action: 'barred', code, message: 'Montra barred this account for an hour after repeated drops.' };
    case 'gas-limit':
    case 'gas-low':
      return { action: 'permanent', code, message: `Montra refused the gas limit (${code}); fix the gas limit for this transaction.` };
    default:
      if (PERMANENT.has(code)) return { action: 'permanent', code, message: `Montra refused this transaction permanently (${code}).` };
  }
  // The sequencer's refusals (-32000) and anvil's (-32003), before the bare -32003 below: a refusal in
  // the node's own words is never "sending switched off".
  if (code === undefined && err && (err.code === -32000 || err.code === -32003)) {
    const words = err.code === -32003 ? said.replace(ANVIL_REJECTED, '') : said;
    const nonce = NONCE_REFUSAL.exec(words);
    if (nonce) return nonceRefusal(nonce, words, err.code);
    for (const [re, read] of SEQUENCER) {
      const m = re.exec(words);
      if (m) return read(m, words);
    }
  }
  const revert = decodeRevert(data);
  if (revert) return { action: 'revert', code: code || 'revert', revert, message: revert.message };
  // Montra's 2026-11-27 docs (old docs 2218): "While sending is switched off, every send answers
  // -32003." With no data.montra (scope, the other -32003, has one) it is that answer, and like every
  // refusal but not-posted it sent nothing. Never unknown, which is read as "may have been posted".
  if (err && err.code === -32003 && !code) {
    return { action: 'off', code: 'off', message: 'The send RPC answered -32003 with no code (Montra\'s 2026-11-27 docs: sending switched off); nothing was sent.' };
  }
  // Anything else may have been sent: Montra's "may have" answers (no answer in time, a connection
  // cut mid-answer, and its 30 s hold after five of them when it does not say when) have no
  // documented shape (docs 2026-12-03 2509). The sender then never signs different bytes, and reads
  // the receipt or the nonce before it sends the same bytes again.
  return { action: 'unknown', code, message: (err && err.message) || 'Unknown RPC error' };
}

module.exports = { explainRefusal, decodeRevert, isRevert, MESSAGES };
