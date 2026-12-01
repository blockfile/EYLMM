'use strict';
const { ALL_ERRORS } = require('./abi');

// Montra RPC refusals (docs 2220-2239) → what the sender does next.
// 'all-low-minute' is a scope of 'limit', not a code of its own (facts §5).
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

const NO_NONCE = (code) => ({
  action: 'permanent',
  code,
  message: `Montra refused the nonce (${code}) without a usable next nonce; check the account before retrying.`,
});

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
// facts �8.3), at most 4 layers. Returns the innermost decodable error, or the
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
  if (WAIT.has(code)) return { action: 'wait', code, retryAfterSec: Number(d.retryAfter) || 5, message: `Montra RPC is holding sends (${code}).` };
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
  const revert = decodeRevert(data);
  if (revert) return { action: 'revert', code: code || 'revert', revert, message: revert.message };
  // Docs 2218: "While sending is switched off, every send answers -32003." With no data.montra
  // (scope, the other -32003, has one) it is that answer, and like every refusal but not-posted
  // it sent nothing. Never unknown, which is read as "may have been posted".
  if (err && err.code === -32003 && !code) {
    return { action: 'off', code: 'off', message: 'Montra has sending switched off (-32003); nothing was sent. Press Resume once its /health shows sends enabled.' };
  }
  return { action: 'unknown', code, message: (err && err.message) || 'Unknown RPC error' };
}

module.exports = { explainRefusal, decodeRevert, MESSAGES };
