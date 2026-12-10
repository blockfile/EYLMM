'use strict';
// The replay (docs/superpowers/specs/2026-12-10-ladder-backtest-design.md, part 5): the owner's dip-buy
// ladder, exactly as the support sim runs it (supportLogic's viewOf, ladderStep, newState, recordFill
// and closeRun, unchanged), walked over one pool's real swaps. The ladder only: no round trips. Pure: no
// file, no network, no clock.
//   - The warm-up's swaps (the BT_DUMP_WINDOW_H hours before the window) are seen, never decided on.
//   - The bot decides at the window's start, after each block of real swaps (it reads a block whole),
//     and at each ladder buy's due time. A block at the same second as a due time goes first.
//   - A buy is priced exactly (src/learn/replay/impact.js quoteOut, Montra's two fees) on the pool as the
//     last real swap left it: a buy due between swaps uses the last swap's state.
//   - Every real swap is an outside swap (trader null; the bot list is [BOT]). The bot's buys are kept out
//     of the swaps its view sees and out of the pool state: their push is not carried (it would raise the
//     rolling high), later real swaps happen as recorded, and each buy's push is reported instead.
//   - At the window's end an open episode closes as run_end.
const L = require('../fork-sim/supportLogic');
const { quoteOut } = require('../../src/learn/replay/impact');
const { midFromSqrt, toNum } = require('../../src/market/price');

const BOT = 'backtest-bot';
const MAX_DECISIONS = 50; // at one time

// The ladder's next buy time, as supportLogic's ladderDueAt (not exported) has it: at the opening, then
// SIM_FOLLOW_WAIT_MIN after the last buy.
const ladderDueAt = (ep, settings) => (ep.buys === 0 ? ep.openedAt : ep.lastBuyAt + settings.followWaitMin * L.MINUTE);

// The first index of `seen` (the view's swaps, in time order) a decision at `now` needs, from `lo` on:
// the last swap before now - windowSec (its close carries into the window's first minute) and every
// swap after it, but never past keepFrom (the first swap after an open episode's opening: its follower
// check reads them all). viewOf and ladderStep decide the same on seen.slice(trimStart(...)) as on seen.
function trimStart(seen, lo, now, windowSec, keepFrom = null) {
  let i = lo;
  while (i + 1 < seen.length && seen[i + 1].time < now - windowSec && (keepFrom === null || i + 1 <= keepFrom)) i += 1;
  return i;
}

const viewSwap = (s) => ({ block: s.block, time: s.time, price: s.price, trader: null, side: s.side, poolQuoteHype: s.poolQuoteHype, tx: s.tx });
const hasFee = (s) => s.feePips !== null && s.feePips !== undefined;

// swaps: the pool's swaps (history.js's shape: block, logIndex, time, tx, side, poolQuoteHype, price,
// sqrtPriceX96, liquidity, lpFeePips, feePips), any order. window: { warmFrom, from, to }. settings: the
// ladder's (readBacktestSettings(...).ladder). meta: { quoteIsCurrency0, quoteDecimals, tokenDecimals }.
// → { buys, episodes, events, spentHype, tokensHeld, startPrice, lastPrice, lowPrice, lowTime,
//     valueAtLast, valueAtLow, resultHype (all at the mid), exitHype, exitResultHype, exitImpactBps,
//     exitFeePips, exitWhy (the tokens sold at the window's end), pushTotalPct, windowSwaps }.
function replay({ swaps, window: w, settings, meta }) {
  const all = swaps.filter((s) => Number.isFinite(s.time)).sort((a, b) => a.block - b.block || a.logIndex - b.logIndex);
  const windowSec = settings.dumpWindowH * 3600;
  const firstFee = all.find((s) => s.time >= w.warmFrom && s.time <= w.to && hasFee(s));
  const seen = [];
  let lo = 0;
  let epFrom = null;
  let last = null; // the last real swap: the pool's state
  let fee = null; // the hook's fee in pips, from the last swap that paired one
  let sellFee = null; // the same from the last real sell: the exit's rate
  const push = (s) => {
    seen.push(viewSwap(s));
    last = s;
    if (hasFee(s)) {
      fee = s.feePips;
      if (s.side === 'sell') sellFee = s.feePips;
    }
  };

  // The warm-up: before warmFrom only the last swap counts (its close carries); then every swap to the start.
  let i = 0;
  let before = null;
  while (i < all.length && all[i].time < w.warmFrom) { before = all[i]; i += 1; }
  if (before) push(before);
  while (i < all.length && all[i].time <= w.from) { push(all[i]); i += 1; }
  if (!last) throw new Error('replay: no swap before the window starts');
  const startPrice = last.price;

  let state = L.newState({ startAt: w.from, bots: [BOT] });
  const buys = [];
  const events = [];
  let spentWei = 0n;
  let tokensRaw = 0n;

  const visible = (now) => {
    lo = trimStart(seen, lo, now, windowSec, epFrom);
    return seen.slice(lo);
  };

  function buy(action, view, now, block) {
    const rate = fee !== null ? fee : firstFee ? firstFee.feePips : null;
    if (rate === null) throw new Error('replay: no swap in the replayed span carries the hook\'s fee, so a buy cannot be priced');
    let q;
    try {
      q = quoteOut({ sqrtPriceX96: last.sqrtPriceX96, liquidity: last.liquidity, feePips: rate, lpFeePips: last.lpFeePips, side: 'buy', amountInRaw: action.hypeWei, poolMeta: meta });
    } catch (e) {
      throw new Error(`replay: the pool refused the quote for episode ${action.id} buy ${action.trigger.buyN} at ${now}: ${e.message}`);
    }
    const priceAfter = midFromSqrt(q.sqrtPriceAfterX96, meta);
    const pushPct = (priceAfter / last.price - 1) * 100;
    const tx = `backtest:${action.id}:${action.step}`;
    const b = {
      n: buys.length + 1, episode: action.id, step: action.step, buyN: action.trigger.buyN, time: now, block,
      hypeWei: action.hypeWei, hypeIn: toNum(action.hypeWei, meta.quoteDecimals), tokensRaw: q.amountOutRaw, tokensOut: toNum(q.amountOutRaw, meta.tokenDecimals),
      feeHype: toNum(q.feeRaw, meta.quoteDecimals), feePips: rate, lpFeePips: last.lpFeePips,
      priceBefore: last.price, priceAfter, impactBps: q.impactBps, pushPct,
      pushTotalPct: (buys.length ? buys[buys.length - 1].pushTotalPct : 0) + pushPct,
      h24: view.h24, triggerLevel: view.triggerLevel, drawdownPct: view.drawdownPct, lastSwapTx: last.tx,
    };
    buys.push(b);
    spentWei += action.hypeWei;
    tokensRaw += q.amountOutRaw;
    state = L.recordFill(state, action, { tx, block, time: now, hypeRaw: action.hypeWei, tokensRaw: q.amountOutRaw });
  }

  function decideAt(now, block) {
    for (let k = 0; k < MAX_DECISIONS; k += 1) {
      const sw = visible(now);
      const view = L.viewOf({ now, block, price: last.price, swaps: sw, settings });
      const r = L.ladderStep(state, view, { swaps: sw, settings });
      state = r.state;
      for (const e of r.events) {
        events.push(e);
        if (e.event === 'episode_open') epFrom = seen.length;
        if (e.event === 'episode_end') epFrom = null;
      }
      if (!r.action) return;
      buy(r.action, view, now, block);
    }
    throw new Error(`replay: ${MAX_DECISIONS} decisions at ${now} without settling`);
  }

  const nextDue = () => (state.episode ? ladderDueAt(state.episode, settings) : null);
  function dueUntil(limit, inclusive) {
    for (let due = nextDue(); due !== null && (inclusive ? due <= limit : due < limit); due = nextDue()) {
      decideAt(due, last.block);
      if (nextDue() === due) throw new Error(`replay: the ladder buy due at ${due} did not happen`);
    }
  }

  decideAt(w.from, last.block);
  while (i < all.length && all[i].time <= w.to) {
    const { block, time } = all[i];
    dueUntil(time, false);
    while (i < all.length && all[i].block === block) { push(all[i]); i += 1; }
    decideAt(time, block);
  }
  dueUntil(w.to, true);
  const end = L.closeRun(state, { now: w.to, block: last.block, price: last.price, swaps: visible(w.to), settings });
  state = end.state;
  events.push(...end.events);

  const inWindow = all.filter((s) => s.time > w.from && s.time <= w.to);
  let lowPrice = startPrice;
  let lowTime = w.from;
  for (const s of inWindow) if (s.price < lowPrice) { lowPrice = s.price; lowTime = s.time; }
  const spentHype = toNum(spentWei, meta.quoteDecimals);
  const tokensHeld = toNum(tokensRaw, meta.tokenDecimals);
  const valueAtLast = tokensHeld * last.price;
  const exit = exitValue({ tokensRaw, last, rate: sellFee !== null ? sellFee : firstFee ? firstFee.feePips : null, meta });
  return {
    buys, episodes: episodesOf(events, meta, w.from), events,
    spentHype, tokensHeld, startPrice, lastPrice: last.price, lowPrice, lowTime,
    valueAtLast, valueAtLow: tokensHeld * lowPrice, resultHype: valueAtLast - spentHype,
    exitHype: exit.hype, exitResultHype: exit.hype === null ? null : exit.hype - spentHype, exitImpactBps: exit.impactBps, exitFeePips: exit.feePips, exitWhy: exit.why,
    pushTotalPct: buys.length ? buys[buys.length - 1].pushTotalPct : 0,
    windowSwaps: all.filter((s) => s.time >= w.from && s.time <= w.to).length,
  };
}

// What the tokens held would fetch sold at once into the pool as the window's last real swap left it, with
// the hook's fee (the latest real sell's, else the buys' fallback) and the pool's LP fee, by quoteOut.
// 0 tokens are worth 0. A quote the pool refuses is reported, not thrown: hype null and the reason in why.
function exitValue({ tokensRaw, last, rate, meta }) {
  if (tokensRaw === 0n) return { hype: 0, impactBps: 0, feePips: rate, why: null };
  try {
    if (rate === null) throw new Error('no swap in the replayed span carries the hook\'s fee');
    const q = quoteOut({ sqrtPriceX96: last.sqrtPriceX96, liquidity: last.liquidity, feePips: rate, lpFeePips: last.lpFeePips, side: 'sell', amountInRaw: tokensRaw, poolMeta: meta });
    return { hype: toNum(q.amountOutRaw, meta.quoteDecimals), impactBps: q.impactBps, feePips: rate, why: null };
  } catch (e) {
    return { hype: null, impactBps: null, feePips: rate, why: e.message };
  }
}

// The ladder runs from the events: [{ id, openedAt, openPrice, h24, triggerLevel, drawdownPctAtOpen,
// endedAt, endReason, endPrice, followerTx, buys, spentHype }]. openedAtWindowStart: the run opened at the
// window's first second, where the replay starts the bot (the warm-up decides nothing): the price may
// have been past the trigger long before, as after a launch dump.
function episodesOf(events, meta, windowFrom = null) {
  const out = [];
  for (const e of events) {
    if (e.event === 'episode_open') {
      out.push({ id: e.id, openedAt: e.now, openedAtWindowStart: windowFrom !== null && e.now === windowFrom, openPrice: e.price, h24: e.h24, triggerLevel: e.triggerLevel, drawdownPctAtOpen: e.drawdownPct, endedAt: null, endReason: null, endPrice: null, followerTx: null, buys: 0, spentHype: 0 });
    } else if (e.event === 'episode_end') {
      const ep = out.find((x) => x.id === e.id);
      Object.assign(ep, { endedAt: e.now, endReason: e.reason, endPrice: e.price, followerTx: e.followerTx, buys: e.buys, spentHype: toNum(e.spentWei, meta.quoteDecimals) });
    }
  }
  return out;
}

module.exports = { BOT, trimStart, replay, episodesOf };
