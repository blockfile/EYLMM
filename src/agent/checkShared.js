'use strict';
const { CHECKS } = require('../risk/checks');

// The parts of step 12's risk side that the replay runs as the agent does (stage 2 spec 7.3): the
// paper balances a proposal is checked against, the loss limits on a valuation and what they trip.
// Pure. The learner loads this module, so it must never load band code (stage 3 D14);
// checkContext.js re-exports these for the agent.

const DAILY_LOSS_REASON = 'the daily loss limit was reached';
const DRAWDOWN_REASON = 'the drawdown limit was reached';

// A paper portfolio row stands in for the wallet; paper trades spend no HYPE (stage 1 Task 10):
// with a HYPE quote its quote is the HYPE, else the gas reserve is.
function paperBalances(row, { poolInfo, config }) {
  const quoteRaw = BigInt(row.quoteRaw);
  return { quoteRaw, tokenRaw: BigInt(row.tokenRaw), hypeRaw: poolInfo.quoteIsNative ? quoteRaw : config.gas.reserveHype };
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

module.exports = { paperBalances, lossEffects, lossTrips };
