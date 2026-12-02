'use strict';
const { getTrade } = require('../db/trades');
const { createSendsRepo, tradeSendKey } = require('../db/sends');
const { rawOf, refuse } = require('./commandShared');

// trade_settle's planning (hardening Task 3), for commands.js: its checks against the trade
// (settleRefusal, which the server runs too), the trade and ledger row they read, and the
// command's outcome once the agent has settled it.

// A trade_settle against the trade it names, as stored (`trade` null when there is none): the
// server checks it when it takes the command, and the agent again when it applies it. Only a live
// trade still pending and marked stuck is settled. Its swap succeeded, so the router held it to
// minOutRaw: the amount is at least that, and under 10 × minOutRaw, since a true fill is at least
// minOutRaw and a digit appended to it always lands at 10 × minOutRaw or more (a dropped digit
// falls under minOutRaw). A trade with no minOutRaw over 0, or no amountInRaw and expectedOutRaw to
// book with, is refused. Last, its swap's row in the send ledger (`swapRow`, findSend of
// tradeSendKey; null when there is none) must be mined: the sender marks it so only on a receipt
// that says it succeeded. A reverted, dropped or refused swap, or one with no row, is booked
// reverted by the agent itself, and one still signed or sent is settled by recovery first.
// `body` is validateCommand's. → { status, code, message }, or null.
function settleRefusal(trade, body, swapRow) {
  const id = body.tradeId;
  if (!trade) return { status: 404, code: 'unknown_trade', message: `there is no trade #${id}` };
  if (trade.mode !== 'live') return { status: 409, code: 'not_stuck', message: `trade #${id} is a ${trade.mode} trade: only a stuck live trade is settled` };
  if (trade.status !== 'pending') return { status: 409, code: 'already_settled', message: `trade #${id} is already ${trade.status}: there is nothing to settle` };
  if (!trade.stuck) return { status: 409, code: 'not_stuck', message: `trade #${id} is pending but not stuck: the agent is still reading its fill` };
  const min = rawOf(trade.minOutRaw);
  if (min === null || min === 0n) {
    return { status: 422, code: 'invalid_amount', message: `trade #${id} has no minOutRaw over 0 to check the amount against` };
  }
  if (rawOf(trade.amountInRaw) === null || rawOf(trade.expectedOutRaw) === null) {
    return { status: 422, code: 'invalid_amount', message: `trade #${id} has no amountInRaw and expectedOutRaw to settle it with` };
  }
  const out = BigInt(body.amountOutRaw);
  if (out < min) {
    return { status: 422, code: 'invalid_amount', message: `amountOutRaw ${out} is under the trade's minOutRaw ${min}: its swap succeeded, so the router held it to at least that` };
  }
  if (out >= 10n * min) {
    return { status: 422, code: 'invalid_amount', message: `amountOutRaw ${out} is 10 times the trade's minOutRaw ${min} or more: check it for an extra digit` };
  }
  if (swapRow && swapRow.status === 'mined') return null;
  let why;
  if (!swapRow) why = 'has no ledger row: it never went out, and the agent books it reverted at no cost';
  else if (swapRow.status === 'reverted') why = 'reverted: the agent books it reverted from its receipt';
  else if (swapRow.status === 'dropped' || swapRow.status === 'refused') why = `was ${swapRow.status}: it never ran, and the agent books it reverted at no cost`;
  else why = `is still ${swapRow.status}: the agent settles the send first`;
  return { status: 409, code: 'swap_not_mined', message: `trade #${id}'s swap ${why}; only a swap that succeeded is settled` };
}

// The trade a trade_settle names and its swap's ledger row, for planCommand: { trade, swapRow },
// each null when there is none. The stored body is not trusted as a query: the trade is read only
// for a whole-number id (validateCommand refuses any other). It runs outside settleOutcome's catch,
// as strategyContext does: a database error here leaves applyCommands and fails the tick closed,
// and the command stays pending for a later tick.
async function settleContext(db, body) {
  const id = body && typeof body === 'object' ? body.tradeId : null;
  const trade = Number.isSafeInteger(id) ? await getTrade(db, id) : null;
  const swapRow = trade ? await createSendsRepo(db).findSend(tradeSendKey(trade.decisionId, 'swap')) : null;
  return { trade, swapRow };
}

// A trade_settle's plan once `settleTrade` has run: { result } becomes the command's result, and
// { reject } its refusal (the trade settled meanwhile, its swap was not mined, no time to book it
// at). A throw while settling or booking (the database, the node) never leaves applyCommands (only
// settleContext's reads, before it, do): it is logged and the command rejected
// settle_failed, so the commands queued behind it (a kill) still apply. The operator sends it again
// once the cause is gone; one that did settle before the throw is then already_settled.
async function settleOutcome(settleTrade, out, log) {
  try {
    const settled = await settleTrade(out.settle);
    return settled.reject ? { reject: settled.reject } : { ...out, result: settled.result };
  } catch (err) {
    const message = `settling trade #${out.settle.tradeId} failed: ${(err && err.message) || String(err)}`;
    if (log) log.error(message);
    return refuse('settle_failed', message);
  }
}

module.exports = { settleRefusal, settleContext, settleOutcome };
