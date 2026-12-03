'use strict';
const { newPortfolio, applyFill, utcDay, bookTradeOnce } = require('../exec/portfolio');
const { resolvePendingTrades, settleStuckTrade, STUCK_AFTER } = require('../exec/live');
const { toNum } = require('../market/price');
const { totalTokensOf } = require('../bands/book');
const { emitEvent } = require('../db/events');
const { updateDecision } = require('../db/decisions');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { insertTradeOnce, unbookedTrades, markBooked } = require('../db/trades');
const { emitStatus } = require('./commands');

// Trades booked once they settle, for tick.js: step 2's pending live trades, the operator's
// trade_settle, and step 12's own fills, paper and live (C1), each booked once (the decision's
// outcome, the fill on its row, with the self-rebate when live, their events).


const { strip } = require('./strip');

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
  // writes it `booked: false`; one whose booking did not finish is booked by step 2 on a later tick
  // (finishPendingTrades). Without a stored live row yet, bookFinished starts one; step 9 then sets
  // its balances from the wallet.
  // A trade whose fill cannot be read is left pending (trading stays blocked behind it) and warned
  // about until it is marked stuck; then one status event (reason trade_stuck) and a trade event.
  // The operator then settles it with trade_settle.
  // Its events are not the record (the trade is): one that fails is logged, and never stops the
  // other pending trades.
  async function pendingTradeFailed({ trade, err, attempts, stuck }) {
    const what = `pending live trade #${trade.id} (decision #${trade.decisionId})`;
    if (stuck) {
      log.error(`${what} is stuck: ${trade.error}; trading stays blocked until it is settled`);
      try {
        await emitEvent(db, 'trade', strip(trade));
        await emitStatus(db, config, { reason: 'trade_stuck' });
      } catch (emitErr) {
        log.warn(`${what} is stuck, but its events were not sent: ${emitErr.message}`);
      }
    } else if (trade.stuck) {
      log.debug(`${what} is still stuck (attempt ${attempts}): ${err.message}`);
    } else {
      log.warn(`${what}: its fill could not be read (attempt ${attempts} of ${STUCK_AFTER}): ${err.message}`);
    }
  }

  // One finished trade onto its row (`mode`), once: the row keeps the ids it booked (bookedTradeIds)
  // in the same write as the booking, so a trade booked before a crash is never booked twice. A live
  // fill books its self-rebate too (bookLive); a paper one pays no real fee to the pool. A paper
  // fill's cost basis is averaged over every token the row holds, its band book's too (stage 3 spec
  // §A8.3), counted on the row as stored; a live row has no band book in Part A.
  function bookOnce(mode, p, trade) {
    return bookTradeOnce(p, trade, (row) => (mode === 'live' ? bookLive(row, trade) : applyFill(row, trade, { poolInfo, totalTokensBeforeRaw: totalTokensOf(row) })));
  }

  // Finished trades of `mode` ({ trade, outcome, note, recovered }: resolvePendingTrades', the
  // operator's settle, step 12's own fill, or ones left unbooked), each booked once and saved at
  // once: the decision's outcome and trade (idempotent), the fill on the row, the trade marked
  // booked, then its events. Events are not the ledger of record: a failed emit is logged and the
  // next trade is still booked. A throw before markBooked leaves the trade `booked: false`, and a
  // later tick books it again (finishUnbooked), the row's bookedTradeIds keeping it from being
  // booked twice. A trade the row already holds is only marked booked: the row is not written again.
  // `recovered` (a legacy unbooked trade, stored before bookNote): the decision's error is left as it is.
  // With no stored row, live starts one (step 9 then sets its balances from the wallet); paper waits
  // for step 9 to start its row from PAPER_START_*, the trades left `booked: false` until then.
  async function bookFinished(mode, done) {
    if (!done.length) return;
    let p = strip(await getPortfolio(db, mode));
    if (!p && mode !== 'live') return;
    if (!p) p = newPortfolio({ startQuoteRaw: 0n, day: utcDay(now()) });
    for (const { trade, outcome, note, recovered = false } of done) {
      const decision = await updateDecision(db, trade.decisionId, recovered ? { outcome, tradeId: trade.id } : { outcome, tradeId: trade.id, error: note });
      const booked = bookOnce(mode, p, trade);
      if (booked !== p) {
        p = booked;
        await savePortfolio(db, mode, p);
      }
      await markBooked(db, trade.id);
      try {
        if (decision) await emitEvent(db, 'decision', strip(decision));
        await emitEvent(db, 'trade', strip({ ...trade, booked: true }));
      } catch (err) {
        log.warn(`${mode} trade #${trade.id} (decision #${trade.decisionId}) is booked, but its events were not sent: ${err.message}`);
      }
    }
  }

  // The trades of `mode` a crash or a failed booking left filled or reverted but unbooked, oldest
  // first, each booked once with the note its decision was to carry (bookNote, L15). Step 2 runs it
  // for live (finishPendingTrades) and for paper (C1: step 12's paper fills), every tick.
  async function finishUnbooked(mode) {
    const left = (await unbookedTrades(db, mode)).map((trade) => ({
      trade, outcome: `${mode}_${trade.status === 'filled' ? 'filled' : 'reverted'}`, note: trade.bookNote ?? null, recovered: trade.bookNote === undefined,
    }));
    await bookFinished(mode, left);
  }

  async function finishPendingTrades() {
    await finishUnbooked('live');
    await bookFinished('live', await resolvePendingTrades({ ctx: ctxs.trading, db, poolInfo, onError: pendingTradeFailed }));
  }

  // Step 12's decision and its fill (C1), paper or live. A fill that settled (filled or reverted)
  // is stored `booked: false` with the decision's note (bookNote: its error), then booked as step 2
  // books (bookFinished): a throw or a crash after the insert leaves it for finishUnbooked, never
  // unbooked for good. A pending live fill is stored as it is: step 2 books it once it settles. One
  // trade per decision (insertTradeOnce): a decision whose trade is already stored books nothing.
  // With no fill (`error`), only the decision's outcome is written. → the trade as stored, or null.
  async function recordStep12({ mode, decision, fill, outcome, error, versionId }) {
    let trade = null;
    if (fill) {
      const settled = fill.status !== 'pending';
      const once = await insertTradeOnce(db, { ...fill, mode, versionId, decisionId: decision.id, ...(settled ? { booked: false, bookNote: error } : {}) });
      trade = strip(once.trade);
      if (once.changed && settled) {
        await bookFinished(mode, [{ trade, outcome, note: error }]);
        return trade;
      }
    }
    const saved = strip(await updateDecision(db, decision.id, { outcome, tradeId: trade ? trade.id : null, error }));
    await emitEvent(db, 'decision', saved);
    if (trade) await emitEvent(db, 'trade', trade);
    return trade;
  }

  // trade_settle (applyCommands, hardening Task 3): a stuck live trade, filled with what the
  // operator read its wallet received (settleStuckTrade), and booked as a fill read from its receipt
  // is. It reads the chain through the trading context, as resolvePendingTrades does, so with no
  // trading key there is no settleTrade and the command waits. → { result } (the command's), or
  // { reject } with nothing booked: the trade settled meanwhile, its swap was not mined, or no time
  // could be read to book it at (DEADLINE_SEC bounds the last fallback: final review item 1).
  // A booking that throws once the trade is written settled is never a reject (a retry would only
  // say already_settled): the result's note says so, and step 2 books the trade on a later tick.
  async function settleTrade({ tradeId, amountOutRaw, reason }) {
    const done = await settleStuckTrade({ ctx: ctxs.trading, db, poolInfo, tradeId, amountOutRaw, reason, deadlineSec: config.engine.deadlineSec });
    if (done.refused) return { reject: done.refused };
    const { trade } = done;
    let { note } = done;
    try {
      await bookFinished('live', [done]);
      log.info(`live trade #${trade.id} (decision #${trade.decisionId}) ${note}`);
    } catch (err) {
      note = `${done.note}; its booking failed (${err.message}) and step 2 books it on a later tick`;
      log.error(`live trade #${trade.id} (decision #${trade.decisionId}) ${note}`);
    }
    return { result: { tradeId: trade.id, status: trade.status, amountOutRaw: trade.amountOutRaw, gasWei: trade.gasWei, note } };
  }
  const settleHook = ctxs.trading ? settleTrade : null;

  return { setPool, finishPendingTrades, finishUnbooked, recordStep12, settleHook };
}

module.exports = { createPendingTrades };
