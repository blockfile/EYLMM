'use strict';
const { activePauses } = require('../db/state');
const { rowFor } = require('../engine/states');
const { priceMoveBps } = require('../market/price');
const { MODES } = require('../engine/moduleB');

// Spec 5.2. One pure function per check. Each fails closed: a missing or malformed input blocks.
const ORDER = Object.freeze([
  'paused', 'stale_data', 'anti_snipe', 'opposite_side_gap', 'min_trade_gap', 'trades_per_hour',
  'trade_size', 'price_impact', 'window_move', 'volume_share', 'net_buy', 'balance',
  'daily_loss', 'drawdown', 'state', 'band_in_range',
]);
// Support mode (support spec 4.3): frontrun_guard runs too, right after price_impact and window_move.
const AFTER_WINDOW_MOVE = ORDER.indexOf('window_move') + 1;
const SUPPORT_ORDER = Object.freeze([...ORDER.slice(0, AFTER_WINDOW_MOVE), 'frontrun_guard', ...ORDER.slice(AFTER_WINDOW_MOVE)]);
const STALE_MS = 30000;
// Spec 5.2 and 7: never below 10 minutes, whatever the limits say. The candle strategy runs on its
// own floor (config.minOppositeGapSec, 180 s), which the context then carries as minOppositeGapSec;
// anything but a whole number of seconds of at least 1 there is the 10 minutes.
const MIN_OPPOSITE_GAP_SEC = 600;
const gapFloor = (ctx) => (Number.isInteger(ctx.minOppositeGapSec) && ctx.minOppositeGapSec >= 1 ? ctx.minOppositeGapSec : MIN_OPPOSITE_GAP_SEC);

const pass = (code, detail = 'ok') => ({ ok: true, code, detail });
const fail = (code, detail, effect) => (effect ? { ok: false, code, detail, effect } : { ok: false, code, detail });
const DECIMAL = /^-?\d+(\.\d+)?$/;
// Strict: a number, a bigint, or a decimal string. Anything else (blank, boolean, array, object) is NaN, which blocks.
const num = (x) => {
  if (typeof x === 'number') return x;
  if (typeof x === 'bigint') return Number(x);
  if (typeof x === 'string') {
    const t = x.trim();
    return DECIMAL.test(t) ? Number(t) : NaN;
  }
  return NaN;
};
const finite = (...xs) => xs.every(Number.isFinite);
// Only null means "none yet" (handled by the caller). The earliest time the agent can meet, in epoch ms:
// 1e11 ms is 1973-03-03. A number or Date below it is a seconds value read as ms (1.8e9 s would be
// 21 Jan 1970) or garbage: no time, which blocks. Anything else, including 0, false and text, is NaN.
const MIN_EPOCH_MS = 1e11;
const msOf = (d) => {
  const ms = d instanceof Date ? d.getTime() : typeof d === 'number' ? d : NaN;
  return Number.isFinite(ms) && ms >= MIN_EPOCH_MS ? ms : NaN;
};
// A balance, reserve or amount is a bigint >= 0n, or a decimal string of wei. Anything else is null, which blocks.
const rawOf = (x) => {
  if (typeof x === 'bigint') return x >= 0n ? x : null;
  if (typeof x === 'string' && /^\d+$/.test(x)) return BigInt(x);
  return null;
};
// The chain's clock. A trade lands at or after the block that was read, so a gap measured from
// that block's time is the shortest the chain will show.
const chainNowMs = (ctx) => num(ctx.poolRead && ctx.poolRead.blockTime) * 1000;

function paused(ctx) {
  const code = 'paused';
  const state = ctx.state;
  if (state === null || typeof state !== 'object' || Array.isArray(state)) return fail(code, 'pause state unknown');
  if (state.kill) return fail(code, `killed: ${state.kill.reason || 'no reason given'}`);
  const active = activePauses(state, ctx.now);
  if (active.length) return fail(code, `paused by ${active.map((p) => p.by).join(', ')}`);
  // A wholly absent effective is the state check's job; a suggest whose pause is not a number is unknown.
  const suggest = ctx.effective && ctx.effective.suggest;
  const claudePause = num(suggest && suggest.pause_minutes);
  if (suggest && !Number.isFinite(claudePause)) return fail(code, 'pause unknown');
  if (claudePause > 0) return fail(code, `Claude asks for a ${claudePause} min pause`);
  return pass(code);
}

function stale_data(ctx) {
  const code = 'stale_data';
  const at = msOf(ctx.snapshotAt);
  if (!Number.isFinite(at)) return fail(code, 'no snapshot');
  const age = ctx.now - at;
  if (!(age >= 0 && age <= STALE_MS)) {
    return fail(code, age < 0 ? `latest snapshot is ${Math.round(-age / 1000)} s in the future` : `latest snapshot is ${Math.round(age / 1000)} s old`);
  }
  const read = ctx.poolRead ? ctx.poolRead.blockNumber : undefined;
  if (!Number.isInteger(read) || ctx.proposal.blockNumber !== read) return fail(code, `quoted at block ${ctx.proposal.blockNumber}, latest read is ${read}`);
  return pass(code, `snapshot ${Math.round(age / 1000)} s old`);
}

function anti_snipe(ctx) {
  const code = 'anti_snipe';
  if (ctx.proposal.action !== 'buy') return pass(code, 'sales never pay the anti-snipe fee');
  const p = ctx.poolRead || {};
  const buyFee = num(p.buyFee);
  const totalFee = num(p.totalFee);
  const until = num(p.earlyBuyFeeUntil); // no default: a missing or null end time is unknown and blocks a buy
  const blockTime = num(p.blockTime);
  if (!finite(buyFee, totalFee, until, blockTime)) return fail(code, 'fee reading incomplete');
  if (buyFee > totalFee) return fail(code, `buy fee ${buyFee} pips > total ${totalFee}: anti-snipe window open`);
  if (until > blockTime) return fail(code, `anti-snipe window open until ${until}, block time ${blockTime}`);
  return pass(code);
}

function gapCheck(code, ctx, last, minSec, what) {
  const nowMs = chainNowMs(ctx);
  if (!Number.isFinite(nowMs)) return fail(code, 'no chain time');
  if (last === null) return pass(code, `no ${what} yet`);
  const lastMs = msOf(last);
  if (!Number.isFinite(lastMs)) return fail(code, `${what} time unknown`);
  const gapSec = (nowMs - lastMs) / 1000;
  if (!(gapSec >= minSec)) return fail(code, `${what} ${Math.floor(gapSec)} s ago < ${minSec} s`);
  return pass(code, `${what} ${Math.floor(gapSec)} s ago`);
}

// Past the time gap, OUTSIDE_TRADES_BETWEEN: before a buy, that many outside trades (transactions
// whose swaps are not ours, not the owner's, not a counter-trader's, not dust: src/market/outside.js)
// must have landed since our last sell, before a sell since our last buy. An attested managed quiet swap
// uses its drawn interval. ctx.outsideTradesBetween is the setting (at least 1) and
// ctx.outsideSwapsSinceOpposite the count. For ordinary swaps either unknown blocks.
function opposite_side_gap(ctx) {
  const code = 'opposite_side_gap';
  const managedQuiet = ctx.proposal.managed?.kind === 'quiet' && ctx.managedQuietQuote > 0;
  const limit = num(ctx.limits.oppositeSideGapSec);
  const minSec = managedQuiet ? ctx.managedQuietIntervalSec : Math.max(gapFloor(ctx), Number.isFinite(limit) ? limit : 0);
  const isBuy = ctx.proposal.action === 'buy';
  const last = isBuy ? ctx.lastSellAt : ctx.lastBuyAt;
  const what = isBuy ? 'last sell' : 'last buy';
  const gap = gapCheck(code, ctx, last, minSec, what);
  if (!gap.ok || last === null || managedQuiet) return gap;
  const need = ctx.outsideTradesBetween;
  const seen = ctx.outsideSwapsSinceOpposite;
  if (!(Number.isInteger(need) && need >= 1)) return fail(code, 'OUTSIDE_TRADES_BETWEEN unknown');
  if (!(Number.isInteger(seen) && seen >= 0)) return fail(code, `outside trades since the ${what} unknown`);
  const trades = `${seen} outside trade${seen === 1 ? '' : 's'}`;
  if (seen < need) return fail(code, `${trades} since the ${what}, ${need} needed`);
  return pass(code, `${gap.detail}, ${trades} since`);
}

function min_trade_gap(ctx) {
  return gapCheck('min_trade_gap', ctx, ctx.lastTradeAt, num(ctx.limits.minTradeGapSec), 'last trade');
}

function trades_per_hour(ctx) {
  const code = 'trades_per_hour';
  const count = num(ctx.tradesLastHour);
  const max = num(ctx.limits.maxTradesPerHour);
  if (!finite(count, max) || !(count >= 0)) return fail(code, 'trade count unknown');
  if (count >= max) return fail(code, `${count} trades in the last hour, max ${max}`);
  return pass(code, `${count} of ${max}`);
}

function trade_size(ctx) {
  const code = 'trade_size';
  const capital = num(ctx.capitalQuote);
  const pct = num(ctx.limits.maxTradePct);
  const amount = num(ctx.proposal.amountInQuote);
  if (!finite(capital, pct, amount) || !(capital > 0) || amount < 0) return fail(code, 'capital or size unknown');
  if (amount * 100 > capital * pct) return fail(code, `${amount} > ${pct}% of capital ${capital}`);
  const capQuote = ctx.limits.maxTradeQuote;
  if (capQuote === undefined) return fail(code, 'MAX_TRADE_QUOTE unknown');
  if (capQuote !== null && !(amount <= num(capQuote))) return fail(code, `${amount} > MAX_TRADE_QUOTE ${capQuote}`);
  // The text names the cap that applies; the two checks above are the enforcement.
  const pctMax = (capital * pct) / 100;
  if (capQuote !== null && num(capQuote) < pctMax) return pass(code, `${amount} of max ${num(capQuote)} (MAX_TRADE_QUOTE)`);
  return pass(code, `${amount} of max ${pctMax}`);
}

function price_impact(ctx) {
  const code = 'price_impact';
  const impact = num(ctx.proposal.impactBps);
  const max = num(ctx.limits.maxImpactBps);
  if (!finite(impact, max)) return fail(code, 'impact unknown');
  if (impact > max) return fail(code, `impact ${impact.toFixed(2)} bps > ${max}`);
  return pass(code, `impact ${impact.toFixed(2)} bps`);
}

function window_move(ctx) {
  const code = 'window_move';
  const past = num(ctx.ourImpact60mBps);
  const now = num(ctx.proposal.impactBps);
  const max = num(ctx.limits.maxWindowMoveBps);
  if (!finite(past, now, max)) return fail(code, 'impact history unknown');
  const total = Math.max(0, past) + Math.max(0, now); // a negative impact never offsets the hour
  if (total > max) return fail(code, `our impact over 60 min would be ${total.toFixed(2)} bps > ${max}`);
  return pass(code, `${total.toFixed(2)} of ${max} bps`);
}

// Support mode only (support spec 4.3): the price move of our trades on this side over the last
// 60 min, plus this one's, at most SUPPORT_FRONTRUN_PCT of a round trip's fees: 2 × totalFee, in
// bps (100 pips are 1 bp). A fill's impactBps is its slippage against the mid, and the mid moves
// about twice that, so each trade's impact goes through priceMoveBps first (tradeStats does it for
// the history). A scalper who runs ahead of those trades then pays more in fees than they move the
// price. An unknown fee, setting, impact or same-side history blocks, and the detail says which.
// The details are fixed strings and numbers, never a value from a request.
function frontrun_guard(ctx) {
  const code = 'frontrun_guard';
  const fee = num(ctx.poolRead && ctx.poolRead.totalFee);
  const pct = num(ctx.support && ctx.support.frontrunPct);
  const past = num(ctx.sideMove60mBps);
  const own = priceMoveBps(ctx.proposal.impactBps);
  if (!Number.isFinite(fee) || fee < 0) return fail(code, 'pool fee unknown');
  if (!Number.isFinite(pct) || !(pct > 0)) return fail(code, 'frontrun setting missing');
  if (!Number.isFinite(past)) return fail(code, 'same-side impact history unknown');
  if (!Number.isFinite(own)) return fail(code, 'trade impact unknown');
  const max = (pct / 100) * ((2 * fee) / 100);
  const total = Math.max(0, past) + own; // a negative impact never offsets the hour
  if (total > max) return fail(code, `our ${ctx.proposal.action} price move over 60 min would be ${total.toFixed(2)} bps > ${max.toFixed(2)} (${pct}% of a round trip's fees)`);
  return pass(code, `${total.toFixed(2)} of ${max.toFixed(2)} bps of price move`);
}

function volume_share(ctx) {
  const code = 'volume_share';
  if (ctx.proposal.managed?.kind === 'quiet') {
    const cap = ctx.managedQuietQuote;
    const size = num(ctx.proposal.amountInQuote);
    return Number.isFinite(cap) && cap > 0 && size > 0 && size <= cap * (1 + 1e-9)
      ? pass(code, 'managed quiet swap within its dedicated quote cap')
      : fail(code, 'quiet period, funds, order side or quote cap unverified');
  }
  // A quiet-period buy (src/engine/quietBuy.js) is made because nobody else trades: its own daily
  // budget is its cap, not a share of a volume that is ours alone.
  if (ctx.quietBuy === true && ctx.proposal.action === 'buy') return pass(code, 'a quiet-period buy: capped by its daily budget');
  // An inventory unwind sale (src/engine/unwind.js) is made because nobody else trades too: its
  // slices and its floor are its cap. Only a sale: config refuses UNWIND beside QUIET_BUYS, so
  // nothing buys back what it sells into a quiet pool.
  if (ctx.unwindSell === true && ctx.proposal.action === 'sell') return pass(code, 'an inventory unwind sale: capped by its slices and its floor');
  const pool = num(ctx.poolVol60mQuote);
  const ours = num(ctx.ourVol60mQuote);
  const x = num(ctx.proposal.amountInQuote);
  const pct = num(ctx.limits.maxVolumeSharePct);
  if (!finite(pool, ours, x, pct) || pool < 0 || ours < 0 || x < 0) return fail(code, 'volume unknown');
  if ((ours + x) * 100 > pct * (pool + x)) {
    const share = pool + x > 0 ? (100 * (ours + x)) / (pool + x) : 100;
    return fail(code, `our share of 60 min volume would be ${share.toFixed(2)}% > ${pct}%`);
  }
  return pass(code, `share within ${pct}%`);
}

function net_buy(ctx) {
  const code = 'net_buy';
  if (ctx.proposal.action !== 'buy') return pass(code, 'a sale reduces net buying');
  const capital = num(ctx.capitalQuote);
  const amount = num(ctx.proposal.amountInQuote);
  const net = num(ctx.netBuy24hQuote) + amount;
  const pct = num(ctx.limits.maxNetBuyPct24h);
  if (!finite(capital, net, pct) || !(capital > 0) || !(amount >= 0)) return fail(code, 'net buying or capital unknown');
  if (net * 100 > capital * pct) return fail(code, `net buying over 24 h would be ${net} > ${pct}% of capital ${capital}`);
  return pass(code, `net ${net} of ${(capital * pct) / 100}`);
}

function balance(ctx) {
  const code = 'balance';
  const b = ctx.balances || {};
  const quote = rawOf(b.quoteRaw);
  const token = rawOf(b.tokenRaw);
  const hype = rawOf(b.hypeRaw);
  const reserve = rawOf(ctx.gasReserveHype);
  const amount = rawOf(ctx.proposal.amountInRaw);
  if (quote === null || token === null || hype === null || reserve === null || amount === null) return fail(code, 'balance, reserve or amount unknown');
  if (typeof ctx.quoteIsNative !== 'boolean') return fail(code, 'quote currency unknown');
  if (amount <= 0n) return fail(code, 'nothing to trade');
  if (ctx.proposal.action === 'buy') {
    const spendable = ctx.quoteIsNative ? quote - reserve : quote;
    if (spendable < amount) return fail(code, `quote ${quote} short of ${amount}${ctx.quoteIsNative ? ' after the gas reserve' : ''}`);
  } else if (token < amount) {
    return fail(code, `token ${token} short of ${amount}`);
  }
  const gasHype = ctx.quoteIsNative ? quote : hype;
  if (gasHype < reserve) return fail(code, `HYPE ${gasHype} below the gas reserve ${reserve}`);
  return pass(code);
}

function nextUtcMidnight(nowMs) {
  const d = new Date(nowMs);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1));
}

function daily_loss(ctx) {
  const code = 'daily_loss';
  const start = ctx.dayStartCapitalQuote;
  const capital = num(ctx.capitalQuote);
  const pct = num(ctx.limits.maxDailyLossPct);
  // A check that cannot date its pause blocks this trade and writes none.
  if (!finite(capital, pct, num(ctx.now))) return fail(code, 'capital or time unknown');
  if (start === null) return pass(code, 'no day-start capital yet');
  if (!(Number.isFinite(start) && start > 0)) return fail(code, 'day-start capital unknown');
  const pnl = capital - start;
  if (pnl * 100 <= -start * pct) {
    return fail(code, `today's P&L ${pnl.toFixed(6)} <= -${pct}% of ${start}`, { pause: 'daily_loss', until: nextUtcMidnight(ctx.now) });
  }
  return pass(code, `today's P&L ${pnl.toFixed(6)}`);
}

function drawdown(ctx) {
  const code = 'drawdown';
  const peak = num(ctx.peakCapitalQuote);
  const capital = num(ctx.capitalQuote);
  const pct = num(ctx.limits.maxDrawdownPct);
  if (!finite(capital, peak, pct)) return fail(code, 'capital unknown');
  if (!(peak > 0)) return pass(code, 'no peak yet');
  if (capital * 100 <= peak * (100 - pct)) return fail(code, `capital ${capital} <= peak ${peak} less ${pct}%`, { kill: true });
  return pass(code, `capital ${capital}, peak ${peak}`);
}

// ctx.stateTable is the active strategy version's table (stage 2 spec 3.1), the one decideSignal
// used; left out, stage 1's STATE_TABLE. manipulated and unknown block whatever a table says.
function state(ctx) {
  const code = 'state';
  const eff = ctx.effective || {};
  const s = eff.state;
  if (!s || s === 'manipulated' || s === 'unknown') return fail(code, `state ${s || 'missing'}`);
  const row = rowFor(s, ctx.stateTable);
  const suggest = eff.suggest || {};
  if (ctx.proposal.action === 'buy' && !(row.allowBuys && suggest.allow_buys !== false)) return fail(code, `buys are off (${s})`);
  if (ctx.proposal.action === 'sell' && !(row.allowSells && suggest.allow_sells !== false)) return fail(code, `sells are off (${s})`);
  // Module B (V2.0 8.3): the side must be on in the mode the decision was made in. decideCandle has
  // already waited buys_off or sells_off; this only adds a way to fail. Absent with the modes off.
  const b = ctx.moduleB;
  if (b !== undefined && b !== null) {
    const isBuy = ctx.proposal.action === 'buy';
    const f = isBuy ? b.buyFactor : b.sellFactor;
    const named = MODES.includes(b.mode) ? b.mode : 'unknown';
    if (!(typeof f === 'number' && f > 0)) return fail(code, `${isBuy ? 'buys' : 'sells'} are off (module B ${named})`);
  }
  return pass(code, s);
}

// Stage 3 sets bandInRange when one of our bands covers the current tick. Stage 1 passes false.
function band_in_range(ctx) {
  return ctx.bandInRange ? fail('band_in_range', 'one of our bands covers the current tick') : pass('band_in_range', 'no band in range');
}

const CHECKS = Object.freeze({
  paused, stale_data, anti_snipe, opposite_side_gap, min_trade_gap, trades_per_hour, trade_size, price_impact,
  window_move, frontrun_guard, volume_share, net_buy, balance, daily_loss, drawdown, state, band_in_range,
});

module.exports = { ...CHECKS, CHECKS, ORDER, SUPPORT_ORDER };
