'use strict';
const { runChecks } = require('../risk');
const { tradeStats } = require('../db/trades');
const { poolVolumeSince } = require('../db/swaps');
const { requoteProposal, waitProposal } = require('../engine/propose');
const { bandCross, fitToBands } = require('../bands/selfCross');
const { paperBalances, lossEffects, lossTrips } = require('./checkShared');

// The risk side of step 12, written once for the active version's trade (tick.js) and the
// shadow's (shadow.js), so the shadow runs every check on the same kind of inputs (stage 2 spec
// 4.2): the checks' context and how often a repeated wait or block is written. The paper balances,
// the loss limits and what they trip are in checkShared.js (the replay's, which loads no band
// code) and are re-exported here.

const REPEAT_MS = 5 * 60_000; // the same wait or block is written again at most this often

// Shrink or skip against own bands (stage 3 spec §A5.6), between buildProposal and checkProposal:
// the same fit for the active version's proposal and the shadow's (re-review N11), on `guard`, the
// band runtime's guardFor(mode) read after step 12a. A wait proposal is returned as it is. → the
// proposal as it is, re-quoted at the read's block for the room the bands leave (its reason ending
// "; fit to own bands"), or a wait with reason band_room.
async function fitProposal({ config, poolInfo, readRpc, read, proposal, guard }) {
  if (proposal.action === 'wait') return proposal;
  const fit = await fitToBands({
    proposal, read, poolInfo, guard, settings: config.bands, minTradeQuote: config.engine.minTradeQuote,
    requote: (amountInRaw) => requoteProposal({ rpc: readRpc, poolInfo, poolRead: read, proposal, amountInRaw, engine: config.engine }),
  });
  return fit.wait ? waitProposal(proposal, read, fit.wait) : fit.proposal;
}

// bandCross for the checks. It runs here, outside runChecks' own catch, so a throw from it (a
// proposal or read it cannot compute with) is answered as an unknown cross: band_in_range fails it
// closed, and the proposal is blocked rather than failing the tick (Task 13 amendment).
function crossFor(args) {
  try {
    return bandCross(args);
  } catch (err) {
    return { known: false, why: `the self-cross check failed: ${err instanceof Error ? err.message : String(err)}`, count: 0 };
  }
}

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
    tradingCapitalQuote, bandCross: crossFor({ proposal, read, poolInfo, guard, settings: config.bands }),
    stateTable,
  });
}

// A wait, block or error decision is written when it differs from the last one written, or every
// REPEAT_MS. Its signature: the version, the outcome, the proposal and the checks that failed.
function decisionSig(fields) {
  const failing = (fields.checks || []).filter((c) => !c.ok).map((c) => c.code).join(',');
  return `${fields.versionId}:${fields.outcome}:${fields.proposal ? `${fields.proposal.action}:${fields.proposal.reason}` : ''}:${failing}:${fields.error || ''}`;
}

module.exports = { REPEAT_MS, paperBalances, fitProposal, checkProposal, lossEffects, lossTrips, decisionSig };
