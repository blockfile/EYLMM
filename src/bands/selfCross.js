'use strict';
const { sqrtAtTick, tickAtSqrt, Q96, MIN_TICK, MAX_TICK, MIN_SQRT_PRICE, MAX_SQRT_PRICE } = require('../market/v4math');
const { quoteOut } = require('../learn/replay/impact');
const { TICK_SPACING: S } = require('./settings');
const { orientation } = require('./ladder');

// The self-cross guard (stage 3 spec §A5): no swap is sent that its guard says could reach one of
// ELYMM's bands, and every executed swap's path is checked against them. Pure. A buy moves the
// token's price up, toward the asks; a sale moves it down, toward the bids; the rule is geometric.

const PIPS = 1_000_000n;
const FIT_TRIES = 20; // Plan ruling 24
const CLEAR_CROSS = Object.freeze({ known: true, why: null, inside: false, reaches: false, behind: false, postTick: null, bandId: null, edge: null, h: null, count: 0 });

// The way a swap moves the tick: a buy moves it `up`, a sale the other way.
const directionOf = (proposal, poolInfo) => (proposal.action === 'buy' ? 1 : -1) * orientation(poolInfo).up;
const isPips = (x) => Number.isInteger(x) && x >= 0 && x < 1_000_000;
const isSpacings = (x) => Number.isInteger(x) && x > 0;
// The hook's part of the proposal's fee: the pool's LP fee is charged by v4 itself (docs 1432).
// Called only on a read whose price priceOf accepts, so read.lpFee is whole pips.
const hookPipsOf = (proposal, read) => Math.max(0, Number(proposal.feePips) - read.lpFee);
// The read's seed liquidity, and its price: √P within v4's range with the pool's LP fee in whole
// pips (a price without its fee is no price). null when there is none to compute with, so v4math is
// never called on a zero liquidity, a price outside v4's range or an unknown fee.
const seedOf = (read) => (read && typeof read.seedLiquidity === 'bigint' && read.seedLiquidity > 0n ? read.seedLiquidity : null);
const priceOf = (read) => (read && typeof read.sqrtPriceX96 === 'bigint' && read.sqrtPriceX96 >= MIN_SQRT_PRICE && read.sqrtPriceX96 < MAX_SQRT_PRICE && isPips(read.lpFee) ? read.sqrtPriceX96 : null);

// Where the swap's own move ends (spec §A5.3): the replay's v4 single-range step from the read's
// price at the seed's liquidity, the hook's part off a buy's input and the LP fee on what the pool
// swaps. At least the seed is in range everywhere a swap can go, so the move is never short.
// Throws when the read has no seed liquidity or no price (or no LP fee); quoteOut's refusal
// (`refused: true`) past v4's price limits passes through.
function postTradeTick({ proposal, read, poolInfo }) {
  const L = seedOf(read);
  if (L === null) throw new Error('postTradeTick: the pool read has no seed liquidity');
  const P = priceOf(read);
  if (P === null) throw new Error('postTradeTick: the pool read has no price');
  const out = quoteOut({
    sqrtPriceX96: P, liquidity: L, feePips: hookPipsOf(proposal, read), lpFeePips: read.lpFee,
    side: proposal.action, amountInRaw: BigInt(proposal.amountInRaw), poolMeta: poolInfo,
  });
  return { tick: tickAtSqrt(out.sqrtPriceAfterX96), sqrtPriceX96: out.sqrtPriceAfterX96 };
}

// Why a counted band cannot be checked, or null: its state is unknown, or it has no valid range
// (a band the rule cannot place would otherwise be passed over).
function bandUnknown(b) {
  if (!b || b.status === 'unknown') return `own band #${b && b.id} is unknown`;
  if (!Number.isInteger(b.tickLower) || !Number.isInteger(b.tickUpper) || b.tickLower >= b.tickUpper) return `own band #${b.id} has no valid range`;
  return null;
}

// The rule of spec §A5.4 against every counted band of `guard`. Inside any band, or a band within h
// spacings behind the swap, refuses whatever its size; otherwise the post-trade tick must stay short
// of the nearest band ahead by g spacings. Not known when the guard is not, when its bands are not
// a list, when the settings lack whole positive g and h, when a counted band cannot be checked, or
// when a band is counted and the read has no seed liquidity (Plan ruling 4) or no price (with its
// LP fee) and tick. → cross.
function bandCross({ proposal, read, poolInfo, guard, settings }) {
  if (!guard || guard.known !== true) return { known: false, why: (guard && guard.why) || 'no guard was read', count: 0 };
  if (!Array.isArray(guard.bands)) return { known: false, why: 'the guard has no band list', count: 0 };
  const bands = guard.bands;
  if (!settings || !isSpacings(settings.guardSpacings) || !isSpacings(settings.behindGuardSpacings)) {
    return { known: false, why: 'the band settings have no guard spacings', count: bands.length };
  }
  if (!bands.length) return CLEAR_CROSS;
  for (const b of bands) {
    const why = bandUnknown(b);
    if (why) return { known: false, why, count: bands.length };
  }
  if (seedOf(read) === null) return { known: false, why: 'the pool read has no seed liquidity', count: bands.length };
  if (priceOf(read) === null || !Number.isInteger(read.tick)) return { known: false, why: 'the pool read has no price', count: bands.length };
  const base = { ...CLEAR_CROSS, count: bands.length, h: settings.behindGuardSpacings };
  const tc = read.tick;
  const g = settings.guardSpacings * S;
  const h = settings.behindGuardSpacings * S;
  const dir = directionOf(proposal, poolInfo);
  const inside = bands.find((b) => b.tickLower <= tc && tc < b.tickUpper);
  if (inside) return { ...base, inside: true, bandId: inside.id };
  for (const b of bands) {
    if (dir < 0 && b.tickLower > tc && b.tickLower - tc < h) return { ...base, behind: true, bandId: b.id, edge: b.tickLower };
    if (dir > 0 && b.tickUpper <= tc && tc - b.tickUpper < h) return { ...base, behind: true, bandId: b.id, edge: b.tickUpper };
  }
  // The nearest band ahead and its guard edge e: going up, post ≥ e is refused; going down, post < e.
  let ahead = null;
  for (const b of bands) {
    if (dir > 0 && b.tickLower > tc && (!ahead || b.tickLower - g < ahead.edge)) ahead = { id: b.id, edge: b.tickLower - g };
    if (dir < 0 && b.tickUpper <= tc && (!ahead || b.tickUpper + g > ahead.edge)) ahead = { id: b.id, edge: b.tickUpper + g };
  }
  let postTick;
  try {
    postTick = postTradeTick({ proposal, read, poolInfo }).tick;
  } catch (err) {
    if (!err.refused) throw err;
    postTick = dir > 0 ? MAX_TICK : MIN_TICK; // past v4's own limit: it reaches everything ahead
  }
  if (!ahead) return { ...base, postTick };
  const reaches = dir > 0 ? postTick >= ahead.edge : postTick < ahead.edge;
  return reaches ? { ...base, postTick, reaches: true, bandId: ahead.id, edge: ahead.edge } : { ...base, postTick };
}

// The largest gross input whose end price stays short of the guard edge `edge` ahead (spec §A5.6
// step 3), by the inverse of postTradeTick at the seed's liquidity: currency1 in moves the price
// up, currency0 in moves it down. Grossed up for the LP fee and, on a buy, the hook's part. No room
// (0n) without a seed liquidity or a price (with its LP fee), or for an edge outside v4's ticks: only
// the guard edge of a band ahead that the price has already passed can be, such as b + g·S for a
// band at b = 887,200 with the swap moving down.
function bandRoom({ proposal, read, poolInfo, edge }) {
  const L = seedOf(read);
  const P = priceOf(read);
  if (L === null || P === null || !Number.isInteger(edge) || edge < MIN_TICK || edge > MAX_TICK) return 0n;
  const Pe = sqrtAtTick(edge);
  let net;
  if (directionOf(proposal, poolInfo) > 0) {
    if (Pe <= P) return 0n;
    net = (L * (Pe - P)) / Q96 - 1n;
  } else {
    if (Pe >= P) return 0n;
    net = (L * Q96 * (P - Pe)) / (P * Pe) - 1n;
  }
  if (net <= 0n) return 0n;
  let gross = (net * PIPS) / (PIPS - BigInt(read.lpFee));
  if (proposal.action === 'buy') gross = (gross * PIPS) / (PIPS - BigInt(hookPipsOf(proposal, read)));
  return gross;
}

const isClear = (c) => c.known === true && !c.inside && !c.behind && !c.reaches;

// Shrink or skip (spec §A5.6), between buildProposal and checkProposal, in tick.js and shadow.js
// alike. Clear, or not known (band_in_range blocks it and says why): the proposal as it is. Inside,
// behind, or no room ahead: wait band_room. Otherwise the room, checked forward and shrunk by 0.1%
// at a time while it still reaches (Plan ruling 24), re-quoted at the read's block by `requote`
// (whose reason ends "; fit to own bands"), and a wait when that is under MIN_TRADE_QUOTE or the
// re-quoted proposal is not clear.
async function fitToBands({ proposal, read, poolInfo, guard, settings, requote, minTradeQuote }) {
  const cross = bandCross({ proposal, read, poolInfo, guard, settings });
  if (cross.known !== true || isClear(cross)) return { proposal, cross };
  if (cross.inside || cross.behind) return { wait: 'band_room', cross };
  const check = (amountInRaw) => bandCross({ proposal: { ...proposal, amountInRaw }, read, poolInfo, guard, settings });
  let amount = bandRoom({ proposal, read, poolInfo, edge: cross.edge });
  for (let i = 0; amount > 0n && !isClear(check(amount)); i += 1) {
    if (i >= FIT_TRIES) return { wait: 'band_room', cross };
    const step = amount / 1000n;
    amount -= step > 0n ? step : 1n;
  }
  if (amount <= 0n) return { wait: 'band_room', cross };
  const fitted = await requote(amount);
  if (!(Number(fitted.amountInQuote) >= Number(minTradeQuote) * (1 - 1e-9))) return { wait: 'band_room', cross };
  const after = bandCross({ proposal: fitted, read, poolInfo, guard, settings });
  if (!isClear(after)) return { wait: 'band_room', cross: after };
  return { proposal: fitted, cross: after, shrunk: true };
}

// Detection (spec §A5.8): the bands whose range a price path overlaps in √P. A path that only
// touches an edge is not a cross. → band ids.
function crossedBands({ startSqrtX96, endSqrtX96, bands }) {
  if (startSqrtX96 === null || startSqrtX96 === undefined || endSqrtX96 === null || endSqrtX96 === undefined) return [];
  const a = BigInt(startSqrtX96);
  const b = BigInt(endSqrtX96);
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  return bands.filter((band) => {
    const sa = sqrtAtTick(band.tickLower);
    const sb = sqrtAtTick(band.tickUpper);
    return (hi < sb ? hi : sb) > (lo > sa ? lo : sa);
  }).map((band) => band.id);
}

module.exports = { CLEAR_CROSS, directionOf, postTradeTick, bandCross, bandRoom, fitToBands, crossedBands };
