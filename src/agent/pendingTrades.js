'use strict';
const { newPortfolio, applyFill, utcDay } = require('../exec/portfolio');
const { resolvePendingTrades, settleStuckTrade, STUCK_AFTER } = require('../exec/live');
const { toNum } = require('../market/price');
const { emitEvent } = require('../db/events');
const { updateDecision } = require('../db/decisions');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { emitStatus } = require('./commands');

// Live trades booked once they settle, for tick.js: step 2's pending trades and the operator's
// trade_settle, each booked once (the decision's outcome, the fill on the live row with its
// self-rebate, their events), and a live fill booked in step 12 (bookLive).

const strip = (doc) => {
  if (!doc) return doc;
  const { _id, ...rest } = doc;
  return rest;
};

// One per agent. init() gives it the pool and the self-rebate share (setPool) before anything is
// booked. → the functions tick.js calls, and settleHook for applyCommands (null with no trading key).
function createPendingTrades({ db, config, log, now, ctxs }) {
  let poolInfo = null;
  let rebateShare = 0; // our share of the creator part of the fees our own trades pay

  function setPool(info, share) {
    poolInfo = info;
    rebateShare = share;
  }

  // A live fill, booked: the fill itself, then our share of its creator fee as self-rebate (spec
  // 5.3), apart from P&L. Paper fills pay no real fee to the pool and book none.
  function bookLive(p, fill) {
    const out = applyFill(p, fill, { poolInfo });
    if (fill.status !== 'filled' || !fill.creatorPartRaw || !(rebateShare > 0)) return out;
    return { ...out, selfRebateQuote: (Number(out.selfRebateQuote) || 0) + toNum(fill.creatorPartRaw, poolInfo.quoteDecimals) * rebateShare };
  }

  // Step 2's second half: live trades whose swap has settled are booked, each once: resolvePendingTrades
  // returns a trade only on its move from pending, as the operator's settle does (settleTrade), and
  // nothing else books it. Without a stored live row yet, bookFinished starts one; step 9 then sets
  // its balances from the wallet.
  // A trade whose fill cannot be read is left pending (trading stays blocked behind it) and warned
  // about until it is marked stuck; then one status event (reason trade_stuck) and a trade event.
  // The operator then settles it with trade_settle.
  async function pendingTradeFailed({ trade, err, attempts, stuck }) {
    const what = `pending live trade #${trade.id} (decision #${trade.decisionId})`;
    if (stuck) {
      log.error(`${what} is stuck: ${trade.error}; trading stays blocked until it is settled`);
      await emitEvent(db, 'trade', strip(trade));
      await emitStatus(db, config, { reason: 'trade_stuck' });
    } else if (trade.stuck) {
      log.debug(`${what} is still stuck (attempt ${attempts}): ${err.message}`);
    } else {
      log.warn(`${what}: its fill could not be read (attempt ${attempts} of ${STUCK_AFTER}): ${err.message}`);
    }
  }

  // Finished live trades ({ trade, outcome, note }: resolvePendingTrades', or the operator's
  // settle), each booked once: the decision's outcome, the fill on the live row, their events.
  async function bookFinished(done) {
    if (!done.length) return;
    let p = strip(await getPortfolio(db, 'live')) || newPortfolio({ startQuoteRaw: 0n, day: utcDay(now()) });
    for (const { trade, outcome, note } of done) {
      const decision = await updateDecision(db, trade.decisionId, { outcome, error: note });
      p = bookLive(p, trade);
      if (decision) await emitEvent(db, 'decision', strip(decision));
      await emitEvent(db, 'trade', strip(trade));
    }
    await savePortfolio(db, 'live', p);
  }

  async function finishPendingTrades() {
    await bookFinished(await resolvePendingTrades({ ctx: ctxs.trading, db, poolInfo, onError: pendingTradeFailed }));
  }

  // trade_settle (applyCommands, hardening Task 3): a stuck live trade, filled with what the
  // operator read its wallet received (settleStuckTrade), and booked as a fill read from its receipt
  // is. It reads the chain through the trading context, as resolvePendingTrades does, so with no
  // trading key there is no settleTrade and the command waits. → { result } (the command's), or
  // { reject } with nothing booked: the trade settled meanwhile, its swap was not mined, or no time
  // could be read to book it at (DEADLINE_SEC bounds the last fallback: final review item 1).
  async function settleTrade({ tradeId, amountOutRaw, reason }) {
    const done = await settleStuckTrade({ ctx: ctxs.trading, db, poolInfo, tradeId, amountOutRaw, reason, deadlineSec: config.engine.deadlineSec });
    if (done.refused) return { reject: done.refused };
    await bookFinished([done]);
    const { trade, note } = done;
    log.info(`live trade #${trade.id} (decision #${trade.decisionId}) ${note}`);
    return { result: { tradeId: trade.id, status: trade.status, amountOutRaw: trade.amountOutRaw, gasWei: trade.gasWei, note } };
  }
  const settleHook = ctxs.trading ? settleTrade : null;

  return { setPool, bookLive, finishPendingTrades, settleHook };
}

module.exports = { createPendingTrades };
