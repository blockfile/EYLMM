'use strict';
// The replay (spec part 5): the support sim's ladder over made-up real swaps, every buy priced with
// impact.js on the pool as the last swap left it. No network.
const test = require('node:test');
const assert = require('node:assert/strict');
const L = require('../scripts/fork-sim/supportLogic');
const R = require('../scripts/backtest/replay');
const { readBacktestSettings } = require('../scripts/backtest/settings');
const { quoteOut } = require('../src/learn/replay/impact');
const { midFromSqrt, toNum } = require('../src/market/price');
const { sqrtForMid } = require('./helpers/backtestChain');
const { seededRandom } = require('../src/learn/random');

const H = 3600;
const T0 = 20428 * 86400;
const WIN = { warmFrom: T0, from: T0 + 24 * H, to: T0 + 72 * H };
const META = { quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 };
const LIQ = 10n ** 21n;
const LADDER = readBacktestSettings({}).ladder;
const D = T0 + 25 * H + 120; // the dump, an hour into the window

let n = 0;
// A real swap at `time` leaving the mid at `price`, in a block of its own (one block a second, so chain
// order is time order).
function sw(time, price, { side = 'sell', hype = 1, feePips = 30000 } = {}) {
  n += 1;
  const sqrtPriceX96 = sqrtForMid(price);
  return { block: time - T0 + 1, logIndex: 0, time, timeExact: true, tx: `0x${n.toString(16).padStart(64, '0')}`, side, poolQuoteHype: hype, tokens: hype / price, price: midFromSqrt(sqrtPriceX96, META), sqrtPriceX96, liquidity: LIQ, lpFeePips: 0, feePips, feeRaw: null };
}
// Swaps at `price` every `every` seconds from `from` to `to`, both included.
const flat = (from, to, price, every = 600) => { const out = []; for (let t = from; t <= to; t += every) out.push(sw(t, price)); return out; };
const run = (swaps, settings = LADDER) => R.replay({ swaps, window: WIN, settings, meta: META });
const ladder = (env) => readBacktestSettings(env).ladder;

test('followed: buys at the dump and 5 minutes later (between swaps, on the last swap\'s pool), until an outside buyer follows', () => {
  const dump = sw(D, 0.6, { hype: 5 });
  const follower = sw(D + 420, 0.62, { side: 'buy', hype: 0.5 });
  const r = run([...flat(T0, T0 + 25 * H, 1), dump, follower, ...flat(D + H, WIN.to, 0.62, H)]);
  assert.deepEqual(r.buys.map((b) => [b.episode, b.buyN, b.time, b.block, b.hypeIn]), [['E1', 1, D, dump.block, 0.1], ['E1', 2, D + 300, dump.block, 0.1]]);
  // Buy 2 is due between swaps: priced on the dump's pool, as buy 1 was (the bot's own push is not carried).
  const q = quoteOut({ sqrtPriceX96: dump.sqrtPriceX96, liquidity: LIQ, feePips: 30000, lpFeePips: 0, side: 'buy', amountInRaw: 10n ** 17n, poolMeta: META });
  for (const b of r.buys) {
    assert.equal(b.tokensRaw, q.amountOutRaw);
    assert.equal(b.priceBefore, dump.price);
    assert.equal(b.priceAfter, midFromSqrt(q.sqrtPriceAfterX96, META));
    assert.equal(b.impactBps, q.impactBps);
    assert.equal(b.feeHype, toNum(q.feeRaw, 18));
    assert.ok(b.pushPct > 0);
    assert.equal(b.h24, 1);
  }
  assert.equal(r.buys[1].pushTotalPct, r.buys[0].pushPct + r.buys[1].pushPct);
  assert.deepEqual(r.episodes.map((e) => [e.id, e.openedAt, e.endedAt, e.endReason, e.followerTx, e.buys, e.spentHype]), [['E1', D, D + 420, 'followed', follower.tx, 2, 0.2]]);
  assert.equal(r.spentHype, 0.2);
  assert.equal(r.tokensHeld, toNum(2n * q.amountOutRaw, 18));
  assert.equal(r.lastPrice, sw(0, 0.62).price);
  assert.equal(r.lowPrice, dump.price);
  assert.equal(r.lowTime, D);
  assert.equal(r.valueAtLast, r.tokensHeld * r.lastPrice);
  assert.equal(r.valueAtLow, r.tokensHeld * r.lowPrice);
  assert.equal(r.resultHype, r.valueAtLast - 0.2);
});

test('recovered: the price back above the trigger level with no outside buy (a dust buy lifts it) ends the run', () => {
  const lift = sw(D + 120, 0.7, { side: 'buy', hype: 0.01 });
  const r = run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), lift, ...flat(D + H, WIN.to, 0.7, H)]);
  assert.equal(r.buys.length, 1);
  assert.deepEqual(r.episodes.map((e) => [e.endReason, e.endedAt, e.followerTx]), [['recovered', D + 120, null]]);
  // In a thin pool one buy's push lifts the price past the high; the bot's own push is not carried, so the
  // view's high stays the real one and the run ends the same way.
  const thin = (x) => ({ ...x, liquidity: 4n * 10n ** 17n });
  const t = run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), sw(D + 120, 0.67, { side: 'buy', hype: 0.01 }), ...flat(D + H, WIN.to, 0.67, H)].map(thin));
  assert.ok(t.buys[0].priceAfter > 1);
  assert.equal(t.buys.length, 1);
  assert.deepEqual(t.buys.map((x) => x.h24), [1]);
  assert.deepEqual(t.episodes.map((e) => [e.endReason, e.endedAt]), [['recovered', D + 120]]);
});

test('max_buys: the cap ends the run on the decision right after the buy that reaches it; the bot\'s own buys never follow', () => {
  const r = run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), ...flat(D + H, WIN.to, 0.6, H)], ladder({ BT_LADDER_MAX_BUYS: '3' }));
  assert.deepEqual(r.buys.map((b) => b.time), [D, D + 300, D + 600]);
  assert.deepEqual(r.episodes.map((e) => [e.endReason, e.endedAt, e.buys]), [['max_buys', D + 600, 3]]);
});

test('budget: the next full buy past BT_LADDER_MAX_HYPE ends the run', () => {
  const r = run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), ...flat(D + H, WIN.to, 0.6, H)], ladder({ BT_LADDER_FIRST_HYPE: '0.5', BT_LADDER_STEP_HYPE: '0.5', BT_LADDER_MAX_HYPE: '1.2' }));
  assert.deepEqual(r.buys.map((b) => [b.time, b.hypeIn]), [[D, 0.5], [D + 300, 0.5]]);
  assert.deepEqual(r.episodes.map((e) => [e.endReason, e.endedAt, e.spentHype]), [['budget', D + 300, 1]]);
});

test('run_end: a run still open at the window\'s end closes there', () => {
  const late = WIN.to - 420;
  const r = run([...flat(T0, late - 600, 1), sw(late, 0.6)]);
  assert.deepEqual(r.buys.map((b) => b.time), [late, late + 300]);
  assert.deepEqual(r.episodes.map((e) => [e.endReason, e.endedAt, e.buys]), [['run_end', WIN.to, 2]]);
});

test('the warm-up is seen, not decided on: a dump in it opens nothing until the window starts', () => {
  const r = run([...flat(T0, T0 + 22 * H, 1), sw(T0 + 22 * H + 60, 0.6), ...flat(WIN.from + H, WIN.to, 0.6, H)], ladder({ BT_LADDER_MAX_BUYS: '2' }));
  assert.equal(r.startPrice, sw(0, 0.6).price);
  assert.deepEqual(r.buys.map((b) => b.time), [WIN.from, WIN.from + 300]);
  assert.equal(r.episodes[0].openedAt, WIN.from);
});

test('a buy cannot be priced without the hook\'s fee, and the window needs a swap before it', () => {
  const noFee = (s) => ({ ...s, feePips: null });
  assert.throws(() => run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6)].map(noFee)), /no swap in the replayed span carries the hook's fee/);
  assert.throws(() => run([sw(WIN.from + H, 1)]), /no swap before the window starts/);
  // A quote impact.js refuses (no liquidity) names the decision time, the episode and the buy.
  assert.throws(() => run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6)].map((x) => ({ ...x, liquidity: 0n }))), (e) => e.message.includes(`at ${D}`) && e.message.includes('E1') && e.message.includes('buy 1'));
});

test('trimStart keeps what the view reads: the same rolling high, high swap and follower on the slice as on everything', () => {
  const rand = seededRandom('trim-test');
  const W = 24 * H;
  for (let round = 0; round < 20; round += 1) {
    const seen = [];
    let t = T0;
    for (let k = 0; k < 400; k += 1) {
      t += Math.floor(rand() * 600);
      seen.push({ block: k, time: t, price: 0.5 + rand(), trader: rand() < 0.2 ? R.BOT : null, side: rand() < 0.5 ? 'buy' : 'sell', poolQuoteHype: rand(), tx: `t${k}` });
    }
    const keepFrom = rand() < 0.5 ? null : Math.floor(rand() * 400);
    const now = seen[399].time;
    const lo = R.trimStart(seen, 0, now, W, keepFrom);
    if (keepFrom !== null) assert.ok(lo <= keepFrom);
    const view = (list) => L.viewOf({ now, block: 399, price: seen[399].price, swaps: list, settings: LADDER });
    assert.deepEqual(view(seen.slice(lo)), view(seen));
    const openBlock = keepFrom === null ? 0 : keepFrom - 1;
    const follower = (list) => list.find((w) => w.block > openBlock && L.isOutsideBuy(w, { bots: [R.BOT], outsideMinHype: 0.015 }));
    if (keepFrom !== null) assert.equal(follower(seen.slice(lo)), follower(seen));
  }
});

test('a run that opens at the window\'s first second is labelled; one that opens later is not', () => {
  const early = run([...flat(T0, T0 + 22 * H, 1), sw(T0 + 22 * H + 60, 0.6), ...flat(WIN.from + H, WIN.to, 0.6, H)], ladder({ BT_LADDER_MAX_BUYS: '2' }));
  assert.deepEqual(early.episodes.map((e) => [e.openedAt, e.openedAtWindowStart]), [[WIN.from, true]]);
  assert.ok(early.episodes[0].drawdownPctAtOpen > 35, 'the price was already past the trigger');
  const later = run([...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), ...flat(D + H, WIN.to, 0.6, H)], ladder({ BT_LADDER_MAX_BUYS: '2' }));
  assert.deepEqual(later.episodes.map((e) => [e.openedAt, e.openedAtWindowStart]), [[D, false]]);
});

// A dump to 0.6 in a thin pool (a buy of 0.1 HYPE moves it), then hourly swaps, the last one a sell.
const THIN = 4n * 10n ** 18n;
const thin = (x) => ({ ...x, liquidity: THIN });
const dumped = (tail) => [...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), ...flat(D + H, WIN.to - H, 0.6, H), ...tail].map(thin);

test('the exit value: the tokens sold into the pool as the last swap left it, both fees and the impact in; below the mid value', () => {
  const lastSell = sw(WIN.to, 0.6, { feePips: 50000 });
  const r = run(dumped([{ ...lastSell, side: 'sell' }]), ladder({ BT_LADDER_MAX_BUYS: '3' }));
  assert.ok(r.tokensHeld > 0);
  const tokensRaw = r.buys.reduce((a, b) => a + b.tokensRaw, 0n);
  const q = quoteOut({ sqrtPriceX96: lastSell.sqrtPriceX96, liquidity: THIN, feePips: 50000, lpFeePips: 0, side: 'sell', amountInRaw: tokensRaw, poolMeta: META });
  assert.equal(r.exitHype, toNum(q.amountOutRaw, 18));
  assert.equal(r.exitImpactBps, q.impactBps);
  assert.equal(r.exitFeePips, 50000, 'the latest real sell\'s fee');
  assert.equal(r.exitResultHype, r.exitHype - r.spentHype);
  assert.equal(r.exitWhy, null);
  assert.ok(r.exitHype < r.valueAtLast, 'selling pays the fees and moves the price');
  assert.ok(r.exitImpactBps > 100, 'a thin pool: the sell\'s impact is large');
  assert.ok(r.exitResultHype < r.resultHype);
  assert.equal(r.valueAtLast, r.tokensHeld * r.lastPrice, 'the mid values are unchanged');
  assert.equal(r.resultHype, r.valueAtLast - r.spentHype);
});

test('the exit fee is the latest sell\'s, not a later buy\'s; with no sell in the span it falls back to the first fee, as a buy does', () => {
  const lateBuy = sw(WIN.to, 0.6, { side: 'buy', feePips: 10000 });
  const sell = sw(WIN.to - 60, 0.6, { feePips: 40000 });
  assert.equal(run(dumped([sell, lateBuy]), ladder({ BT_LADDER_MAX_BUYS: '2' })).exitFeePips, 40000);
  const buysOnly = [...flat(T0, T0 + 25 * H, 1), sw(D, 0.6), ...flat(D + H, WIN.to, 0.6, H)].map((x) => ({ ...thin(x), side: 'buy', feePips: 20000 }));
  assert.equal(run(buysOnly, ladder({ BT_LADDER_MAX_BUYS: '2' })).exitFeePips, 20000);
});

test('no tokens held: the exit value is 0; a sell the pool refuses is reported, not thrown', () => {
  const none = run(flat(T0, WIN.to, 1, H));
  assert.deepEqual([none.tokensHeld, none.exitHype, none.exitResultHype, none.exitImpactBps, none.exitWhy], [0, 0, 0, 0, null]);
  const dry = { ...sw(WIN.to, 0.6), liquidity: 0n };
  const r = run([...dumped([]), dry], ladder({ BT_LADDER_MAX_BUYS: '2' }));
  assert.ok(r.tokensHeld > 0);
  assert.deepEqual([r.exitHype, r.exitResultHype, r.exitImpactBps], [null, null, null]);
  assert.match(r.exitWhy, /liquidity must be above 0/);
  assert.equal(r.valueAtLast, r.tokensHeld * r.lastPrice);
});
