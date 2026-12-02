'use strict';
const { runChecks } = require('../risk');
const { tradeStats } = require('../db/trades');
const { poolVolumeSince } = require('../db/swaps');
const { bandCross } = require('../bands/selfCross');
const { paperBalances, lossEffects, lossTrips } = require('./checkShared');

// The risk side of step 12, written once for the active version's trade (tick.js) and the
// shadow's (shadow.js), so the shadow runs every check on the same kind of inputs (stage 2 spec
// 4.2): the checks' context and how often a repeated wait or block is written. The paper balances,
// the loss limits and what they trip are in checkShared.js (the replay's, which loads no band
// code) and are re-exported here.

const REPEAT_MS = 5 * 60_000; // the same wait or block is written again at most this often

// Every check on one proposal (spec 5.2). The history is the trades of `mode`, of `versionId`
// only when one is given (the shadow's; paper and live count every version's). `state` holds the
// pauses and kill the `paused` check reads, `portfolio` the peak and day start, and `stateTable`
// is the table of the version that made the proposal. stale_data measures from the successful pool
// read (readAt) to now(), read here at check time (final review item 14). `guard` is the band
// runtime's `guardFor(mode)`, read after step 12a (stage 3 spec §A5.2); `tradingCapitalQuote` sizes
// trade_size and net_buy, `capitalQuote` (the total) the loss limits. → runChecks' result.
async function checkProposal({
  db, config, poolInfo, mode, versionId = null, read, readAt, now, proposal, limits, state, effective, capitalQuote, tradingCapitalQuote, portfolio, balances,
  stateTable, guard = null,
}) {
  const stats = await tradeStats(db, { mode, versionId, blockTimeNow: read.blockTime, quoteDecimals: poolInfo.quoteDecimals });
  const vol = await poolVolumeSince(db, read.blockTime - 3600);
  return runChecks({
    now: now(), poolRead: read, snapshotAt: new Date(readAt), proposal, limits, state, effective,
    lastBuyAt: stats.lastBuyAt, lastSellAt: stats.lastSellAt, lastTradeAt: stats.lastTradeAt, tradesLastHour: stats.tradesLastHour,
    poolVol60mQuote: vol.poolVolQuote, ourVol60mQuote: stats.ourVol60mQuote, ourImpact60mBps: stats.ourImpact60mBps, netBuy24hQuote: stats.netBuy24hQuote,
    capitalQuote, peakCapitalQuote: portfolio.peakCapitalQuote, dayStartCapitalQuote: portfolio.dayStartCapitalQuote,
    balances, gasReserveHype: config.gas.reserveHype, quoteIsNative: poolInfo.quoteIsNative,
    tradingCapitalQuote, bandCross: bandCross({ proposal, read, poolInfo, guard, settings: config.bands }),
    stateTable,
  });
}

// A wait, block or error decision is written when it differs from the last one written, or every
// REPEAT_MS. Its signature: the version, the outcome, the proposal and the checks that failed.
function decisionSig(fields) {
  const failing = (fields.checks || []).filter((c) => !c.ok).map((c) => c.code).join(',');
  return `${fields.versionId}:${fields.outcome}:${fields.proposal ? `${fields.proposal.action}:${fields.proposal.reason}` : ''}:${failing}:${fields.error || ''}`;
}

module.exports = { REPEAT_MS, paperBalances, checkProposal, lossEffects, lossTrips, decisionSig };
