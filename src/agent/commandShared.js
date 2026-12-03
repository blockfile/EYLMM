'use strict';

// What the command planners share (commands.js, strategyCommands.js, settleCommands.js,
// bandCommands.js): the command types, a bad request, the fields a body may have, a reason, a raw
// amount, a refusal, and who sent a command.

// The commands the agent applies with the version documents, and the one it leaves to the learner.
const STRATEGY_TYPES = ['strategy_shadow', 'strategy_propose', 'strategy_activate', 'strategy_reject', 'strategy_probation_pass', 'strategy_rollback'];
const LEARNER_TYPES = ['learning_run'];

// A body the server answers 400 at once (validateCommand's answer), and the first of a body's fields
// that is not among `keys` (undefined when there is none).
const bad = (message) => ({ ok: false, status: 400, code: 'bad_request', message });
const onlyKeys = (body, keys) => Object.keys(body).find((k) => !keys.includes(k));

const REASON_MAX = 200;
// A reason: a non-empty string of at most REASON_MAX characters once trimmed (the length checked is
// the stored one). → what is wrong with it, or null.
function reasonError(r) {
  const t = typeof r === 'string' ? r.trim() : '';
  if (!t) return 'reason: a non-empty string is required';
  if (t.length > REASON_MAX) return `reason: at most ${REASON_MAX} characters`;
  return null;
}

const RAW = /^[0-9]+$/;
const rawOf = (x) => (typeof x === 'string' && RAW.test(x) ? BigInt(x) : null);

const refuse = (code, message) => ({ reject: { code, message } });
// Who sent a command, as public data shows it (never the operator key's fingerprint). The operator's
// commands carry that fingerprint, 8 lowercase hex (src/api/auth.js); the learner's say 'learner',
// the agent's 'agent'. Anything else is 'unknown' and has no operator authority: it fails closed.
const OPERATOR_BY = /^[0-9a-f]{8}$/;
function actor(by) {
  if (by === 'learner' || by === 'agent') return by;
  return typeof by === 'string' && OPERATOR_BY.test(by) ? 'operator' : 'unknown';
}

// The rollback a loss limit made due during probation (stage 2 spec 4.3), stored in state.strategy.
const rollbackDueOf = (state) => (state && state.strategy && state.strategy.rollbackDue) || null;

// A re-baseline flag (state.rebaseline.<kind>: { commandIds, at, modes }) waits for a mode's next
// valuation, and for no longer than this after the latest resume that asked for it: a mode switched
// on months later would otherwise forgive the drawdown it built while dormant (s1b-46).
const REBASELINE_MAX_AGE_MS = 24 * 3_600_000;
// A flag older than the limit, or with no readable time, is expired (fails closed: no re-baseline).
function rebaselineExpired(flag, nowMs) {
  const age = nowMs - new Date(flag.at).getTime();
  return !(age <= REBASELINE_MAX_AGE_MS);
}
// The resume commands a flag stands for: `commandIds`, or the old single `commandId`.
const commandIdsOf = (flag) => (Array.isArray(flag.commandIds) ? flag.commandIds : [flag.commandId]);

module.exports = { STRATEGY_TYPES, LEARNER_TYPES, REASON_MAX, REBASELINE_MAX_AGE_MS, bad, onlyKeys, reasonError, rawOf, refuse, actor, rebaselineExpired, commandIdsOf, rollbackDueOf };
