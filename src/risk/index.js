'use strict';
const { CHECKS, ORDER, SUPPORT_ORDER } = require('./checks');

// Spec 5.2: every proposal runs every check, in order, and one failure blocks it. A check that
// throws fails closed. Effects (the daily-loss pause, the drawdown kill) are for Task 14 to apply.
function runChecks(ctx) {
  const action = ctx && ctx.proposal && ctx.proposal.action;
  if (action !== 'buy' && action !== 'sell') throw new Error(`runChecks: only buy and sell proposals are checked, got ${action}`);
  // Support mode's overlay (ctx.support) adds frontrun_guard; without it, today's 16 checks.
  const order = ctx.support ? SUPPORT_ORDER : ORDER;
  const checks = ctx.portfolioLossStops === false ? order.filter((code) => code !== 'daily_loss' && code !== 'drawdown') : order;
  const results = checks.map((code) => {
    try {
      const r = CHECKS[code](ctx);
      return r && r.code === code && typeof r.ok === 'boolean' ? r : { ok: false, code, detail: 'check returned no result' };
    } catch (err) {
      return { ok: false, code, detail: `check failed: ${err.message}` };
    }
  });
  return { ok: results.every((r) => r.ok), results, effects: results.filter((r) => r.effect).map((r) => r.effect) };
}

module.exports = { runChecks };
