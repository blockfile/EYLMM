'use strict';

const { hostOnly } = require('./redact');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

// A last fence for "no key material in logs": a field whose name smells of a secret is never written.
const SECRET = /(priv|secret|pass(word|phrase)?|auth(orization)?|api[-_]?key|token|keystore|mnemonic|seed)/i;
// Names the pattern catches that are trading or bookkeeping data, not secrets (grep of src/ for
// token, pass, seed, auth, keystore). Over-redaction hides trading data, so these stay visible.
const SAFE_NAMES = new Set([
  'token', 'tokens', 'tokenAddress', 'tokenAddr', 'tokenPct', 'targetTokenPct', 'startTokenPct', 'tokenRaw', 'startTokenRaw', 'tokenDecimals',
  'tokenSymbol', 'tokenValueShare', 'tokenValue', 'tokenAmt', 'tokenAt', 'tokensBefore', 'ownToken', 'storedToken', 'corpusTokens', 'corpus_tokens',
  'own_token', 'max_tokens', 'input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens', 'inputTokens',
  'outputTokens', 'toToken', 'tokenDec', 'startToken',
  'pass', 'passes', 'passed', 'passing', 'passthrough', 'probation_pass', 'probation_passed', 'strategy_probation_pass',
  'seeded', 'seededAt', 'seeds', 'seedBalances', 'seedShadow', 'keystoreName', 'authority', 'authoritative', 'unauthorized',
].map((n) => n.toLowerCase()));

// Names whose value is free text, so the name alone says nothing: these stay as they are.
const FREE_TEXT = new Set(['tokenSymbol', 'keystoreName', 'authority', 'authoritative', 'unauthorized'].map((n) => n.toLowerCase()));
const ADDRESS = /^0x[0-9a-f]{40}$/i;
const SAFE_LEAF_DEPTH = 6;
const NUMERIC = /^\d+(\.\d+)?$/;
// A decimal string is a raw amount only under these names; under any other allowlisted name it could be a PIN or a code.
const NUMERIC_NAMES = new Set(['starttoken']);
const numericOk = (k) => /raw$/i.test(k) || NUMERIC_NAMES.has(k.toLowerCase());

// An allowlisted name is shown only when its value is a boolean, a number, a decimal string (a raw
// amount, only under a raw-amount name) or a 0x address, or a container whose leaves are all such
// values. A string such as { pass: 'hunter2' } or { pass: '123456' } is redacted: the name alone
// does not make a value safe.
const safeScalar = (k, v) => v === null || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'bigint'
  || (typeof v === 'string' && (ADDRESS.test(v) || (NUMERIC.test(v) && numericOk(k))));
// A container is safe when every leaf inside it is (so { pass: ['hunter2'] } is not).
function safeLeaves(k, v, depth = 0) {
  if (safeScalar(k, v)) return true;
  if (v === undefined || typeof v !== 'object' || depth >= SAFE_LEAF_DEPTH) return false;
  return Object.values(v).every((x) => safeLeaves(k, x, depth + 1));
}
function allowedValue(k, v) {
  if (FREE_TEXT.has(k.toLowerCase())) return true;
  return v === undefined || safeLeaves(k, v);
}

const isSecretName = (k, v) => SECRET.test(k) && (!SAFE_NAMES.has(k.toLowerCase()) || !allowedValue(k, v));

// A 64-hex value, with or without 0x (a private key is one), with the word "key" or "private" within
// a few characters of it. A 64-hex string with no such word near it is a tx hash or pool id and stays;
// a pool id near "key" is over-redacted, which fails closed.
const HEX64 = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-f])/gi;
const KEY_WORD = /(key|private)/i;
function redactKeys(s) {
  return s.replace(HEX64, (m, at) => {
    const before = s.slice(Math.max(0, at - 24), at);
    const after = s.slice(at + m.length, at + m.length + 24);
    return KEY_WORD.test(before) || KEY_WORD.test(after) ? '[redacted]' : m;
  });
}

// A string as it may be written: URLs cut to scheme and host, key-like hex redacted.
const redactText = (v) => redactKeys(hostOnly(v));

function serialize(data) {
  try {
    return JSON.stringify(data, (k, v) => {
      if (k && isSecretName(k, v)) return '[redacted]';
      if (typeof v === 'bigint') return v.toString();
      if (v instanceof Error) return { name: v.name, message: v.message, ...(v.code !== undefined ? { code: v.code } : {}) };
      if (typeof v === 'string') return redactText(v);
      return v;
    });
  } catch {
    // A circular structure (or a getter that throws): a log call must never throw.
    return '"[unserializable]"';
  }
}

// One line per call: `<ISO time> <LEVEL> [<name>] <message> <json data>`.
function createLog({ name, level = 'info', write = (line) => process.stdout.write(`${line}\n`), now = () => new Date() } = {}) {
  if (!Object.hasOwn(LEVELS, level)) throw new Error(`log level must be one of ${Object.keys(LEVELS).join(', ')}, got "${level}"`);
  const floor = LEVELS[level];
  const at = (lvl) => (message, data) => {
    if (LEVELS[lvl] < floor) return;
    const tail = data === undefined ? '' : ` ${serialize(data)}`;
    write(`${now().toISOString()} ${lvl.toUpperCase()} [${name}] ${redactText(message)}${tail}`);
  };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

// What an entry file (agent.js, server.js, learner.js) does when its main() fails: one line to
// stderr, `ELYMM <what> stopped: <message>`, the message redacted as a log line is (a driver or
// RPC error can carry a URL with its API key; final review of stage 2.1, item 6), then exit 1, and
// pm2 restarts it. → the handler for main()'s rejection. `stderr` and `exit` are for tests.
function exitOnFailure(what, { stderr = process.stderr, exit = process.exit } = {}) {
  return (err) => {
    stderr.write(`ELYMM ${what} stopped: ${redactText((err && err.message) || String(err))}\n`);
    exit(1);
  };
}

module.exports = { createLog, LEVELS, redactText, exitOnFailure };
