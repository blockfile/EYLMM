'use strict';
const { runChecks } = require('../risk');
const { CHECKS } = require('../risk/checks');
const { tradeStats } = require('../db/trades');
const { poolVolumeSince, swapsBetween, lastSwapTimeOf } = require('../db/swaps');
const { outsideSwapsSince } = require('../market/outside');
const { isQuietReason } = require('../engine/quietBuy');
const { isUnwindReason } = require('../engine/unwind');
const { managedBalances } = require('../engine/managedSignal');
const { approvedQuietQuote } = require('../engine/managedQuiet');

// The risk side of step 12, written once for the active version's trade (tick.js) and the
// shadow's (shadow.js), so the shadow runs every check on the same kind of inputs (stage 2 spec
// 4.2): the paper balances a proposal is checked against, the checks' context, the loss limits
// and what they trip, and how often a repeated wait or block is written.

const REPEAT_MS = 5 * 60_000; // the same wait or block is written again at most this often
const DAILY_LOSS_REASON = 'the daily loss limit was reached';
const DRAWDOWN_REASON = 'the drawdown limit was reached';

// A paper portfolio row stands in for the wallet; paper trades spend no HYPE (stage 1 Task 10):
// with a HYPE quote its quote is the HYPE, else the gas reserve is.
function paperBalances(row, { poolInfo, config }) {
  const quoteRaw = BigInt(row.quoteRaw);
  return { quoteRaw, tokenRaw: BigInt(row.tokenRaw), hypeRaw: poolInfo.quoteIsNative ? quoteRaw : config.gas.reserveHype };
}

// opposite_side_gap's OUTSIDE_TRADES_BETWEEN: the outside trades since our last trade of the other
// side (`opposite`, lastOfSide's Date), counted by outsideSwapsSince on the stored swaps up to the
// read, as the replay counts its recorded ones. null with no such trade (the time alone decides);
// NaN when its time is unknown, which blocks.
async function outsideSinceOpposite({ db, config, read, opposite, ourAddress, counters, excluded }) {
  if (opposite === null) return null;
  const sinceSec = opposite instanceof Date ? opposite.getTime() / 1000 : NaN;
  if (!Number.isFinite(sinceSec)) return NaN;
  const swaps = await swapsBetween(db, sinceSec, read.blockTime);
  return outsideSwapsSince({ swaps, sinceSec, minQuote: config.outsideSwapMinQuote, ourAddress, excluded, counters });
}

// Our last trade of `side`: tradeStats' (`last`, a Date, or null with none). Live it is also the
// trading wallet's own newest stored swap of that side, by its address: a swap whose trade was
// never written (a crash or a failed write after it went out, until step 2 adopts it), or one made
// with the key outside the agent, still holds the other side back. → the later of the two. An
// unknown time stays unknown, and live with no trading address known the time is unknown: both
// block. On paper the wallet's swaps are not the paper trades: `last` as it is.
async function lastOfSide({ db, mode, side, last, ourAddress }) {
  if (mode !== 'live') return last;
  if (typeof ourAddress !== 'string' || !ourAddress) return new Date(NaN);
  if (last !== null && !(last instanceof Date && Number.isFinite(last.getTime()))) return last;
  const sec = await lastSwapTimeOf(db, { trader: ourAddress, side });
  if (sec === null) return last;
  if (!(Number.isFinite(sec) && sec > 0)) return new Date(NaN);
  const own = new Date(sec * 1000);
  return last === null || own > last ? own : last;
}

// Every check on one proposal (spec 5.2). The history is the trades of `mode`, of `versionId`
// only when one is given (the shadow's; paper and live count every version's). `state` holds the
// pauses and kill the `paused` check reads, `portfolio` the peak and day start, and `stateTable`
// is the table of the version that made the proposal. stale_data measures from the successful pool
// read (readAt) to now(), read here at check time (final review item 14). `support` is support
// mode's overlay (null while it is off): with it, frontrun_guard runs too, on this mode's
// price move on the proposal's side over the last hour (support spec 4.3). Only outside trading
// counts: `ourAddress` is the trading wallet, `counters` the traders the candle strategy marked as
// trading against us (null where none are known), and `excluded` (config.excludedWallets, the
// owner's, plus any other wallet the agent knows is its own: the fee wallet) are left out of the
// pool volume and of the outside swaps opposite_side_gap needs. Live, opposite_side_gap counts
// from the trading wallet's own last swap of the other side too (lastOfSide). `moduleB` is Module B's
// actions for this tick (null with B_MODES off): the `state` check reads it. → runChecks' result.
async function checkProposal({
  db, config, poolInfo, mode, versionId = null, read, readAt, now, proposal, limits, state, effective, capitalQuote, portfolio, balances, stateTable, support = null,
  ourAddress = null, counters = null, excluded = config.excludedWallets, moduleB = null, tape = null, managedMarket = null, paperQuoteCapRaw = null,
  quietRolls = null, tokenValueShare = null,
}) {
  const side = support ? { impactSide: proposal.action } : {};
  const stats = await tradeStats(db, { mode, versionId, blockTimeNow: read.blockTime, quoteDecimals: poolInfo.quoteDecimals, ...side });
  const vol = await poolVolumeSince(db, read.blockTime - 3600, { excluded });
  const isBuy = proposal.action === 'buy';
  const opposite = await lastOfSide({ db, mode, side: isBuy ? 'sell' : 'buy', last: isBuy ? stats.lastSellAt : stats.lastBuyAt, ourAddress });
  const outsideSince = await outsideSinceOpposite({ db, config, read, opposite, ourAddress, counters, excluded });
  const managedQuiet = proposal.managed?.kind === 'quiet';
  const managedQuietQuote = managedQuiet && config.managed?.mode === 'trade' && managedMarket && portfolio.managed
    ? approvedQuietQuote({
      proposal, maxQuote: config.managed.quietSwapQuote, market: managedMarket, ledger: portfolio.managed,
      funds: managedBalances({ ledger: portfolio.managed, balances, poolInfo, config }),
      read, tape, ourAddress, effective, engine: config.engine, limits, stateTable, poolInfo,
      paperQuoteCapRaw, sizeRange: config.managed.quietSizeRange, feeCapPct: config.managed.quietFeeCapPct,
      rolls: quietRolls, tokenValueShare, maxTokenPct: config.candle.maxTokenPct,
    }) : null;
  // Every read is done before now(): a slow one counts in the snapshot's age (stale_data).
  return runChecks({
    now: now(), poolRead: read, snapshotAt: new Date(readAt), proposal, limits, state, effective,
    lastBuyAt: isBuy ? stats.lastBuyAt : opposite, lastSellAt: isBuy ? opposite : stats.lastSellAt, lastTradeAt: stats.lastTradeAt, tradesLastHour: stats.tradesLastHour,
    outsideTradesBetween: config.outsideTradesBetween,
    outsideSwapsSinceOpposite: outsideSince,
    poolVol60mQuote: vol.poolVolQuote, ourVol60mQuote: stats.ourVol60mQuote, ourImpact60mBps: stats.ourImpact60mBps, netBuy24hQuote: stats.netBuy24hQuote,
    capitalQuote, peakCapitalQuote: portfolio.peakCapitalQuote, dayStartCapitalQuote: portfolio.dayStartCapitalQuote,
    balances, gasReserveHype: config.gas.reserveHype, quoteIsNative: poolInfo.quoteIsNative, bandInRange: false, stateTable, minOppositeGapSec: config.minOppositeGapSec,
    quietBuy: Boolean(config.quiet && config.quiet.enabled) && isQuietReason(proposal.reason),
    unwindSell: Boolean(config.unwind && config.unwind.enabled) && isUnwindReason(proposal.reason),
    managedQuietQuote, managedQuietIntervalSec: quietRolls?.intervalSec,
    portfolioLossStops: config.managed?.mode === 'off' || config.managed?.portfolioLossStops !== false,
    ...(support ? { support, sideMove60mBps: stats.sideMove60mBps } : {}),
    ...(moduleB ? { moduleB } : {}),
  });
}

// The loss limits on a valuation, every tick whatever the engine proposes, so a loss that builds
// while it waits still trips: the same daily_loss and drawdown functions runChecks runs. → effects.
function lossEffects({ capitalQuote, portfolio, limits, nowMs }) {
  const ctx = { now: nowMs, capitalQuote, dayStartCapitalQuote: portfolio.dayStartCapitalQuote ?? null, peakCapitalQuote: portfolio.peakCapitalQuote, limits };
  return [CHECKS.daily_loss(ctx), CHECKS.drawdown(ctx)].filter((r) => r.effect).map((r) => r.effect);
}

// What loss effects newly trip (spec 5.2), against the pause and kill in force: { pause:
// 'daily_loss', until } pauses until 00:00 UTC, { kill: true } kills. Each is written once: a pause
// already in force to that time, or a kill already there, is left as it is.
// → { pause: { reason, at, until } | null, kill: { reason, at } | null }, null when nothing new.
function lossTrips({ pause = null, kill = null }, effects, nowMs) {
  const at = new Date(nowMs);
  const out = { pause: null, kill: null };
  for (const e of effects) {
    if (e.pause === 'daily_loss') {
      const holds = pause && pause.until && new Date(pause.until).getTime() >= new Date(e.until).getTime();
      if (!holds) out.pause = { reason: DAILY_LOSS_REASON, at, until: new Date(e.until) };
    }
    if (e.kill && !kill) out.kill = { reason: DRAWDOWN_REASON, at };
  }
  return out;
}

// A wait, block or error decision is written when it differs from the last one written, or every
// REPEAT_MS. Its signature: the version, the outcome, the proposal and the checks that failed, then
// Module B's mode when the decision has one (V2.0 8.2: a new mode writes a new decision). Without
// one it signs as before.
function decisionSig(fields) {
  const failing = (fields.checks || []).filter((c) => !c.ok).map((c) => c.code).join(',');
  const mode = fields.moduleB ? `:${fields.moduleB.mode}` : '';
  return `${fields.versionId}:${fields.outcome}:${fields.proposal ? `${fields.proposal.action}:${fields.proposal.reason}` : ''}:${failing}:${fields.error || ''}${mode}`;
}

module.exports = { REPEAT_MS, paperBalances, checkProposal, lossEffects, lossTrips, decisionSig };
