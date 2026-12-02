'use strict';

// What the command planners share (commands.js, strategyCommands.js, settleCommands.js): the
// command types, a raw amount, a refusal, and who sent a command.

// The commands the agent applies with the version documents, and the one it leaves to the learner.
const STRATEGY_TYPES = ['strategy_shadow', 'strategy_propose', 'strategy_activate', 'strategy_reject', 'strategy_probation_pass', 'strategy_rollback'];
const LEARNER_TYPES = ['learning_run'];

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

module.exports = { STRATEGY_TYPES, LEARNER_TYPES, rawOf, refuse, actor };
