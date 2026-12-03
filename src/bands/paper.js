'use strict';
const { sqrtAtTick, MIN_SQRT_PRICE, MAX_SQRT_PRICE } = require('../market/v4math');
const { bandsOf } = require('../exec/portfolio');
const { heldIsToken, markBand, mintBand, burnBand, chargeBandGas, recordBooked, feeShare } = require('./book');
const { postTradeTick, directionOf } = require('./selfCross');

// Paper band posts (stage 3 spec §A7): a post is decided at step 12a and lands BAND_PAPER_LATENCY_SEC
// later, on the first tick at or after that time (Plan ruling 8). A mint whose band the landing price
// has entered or passed reverts the whole post (facts §3.8), and a re-centre whose burns and idle
// cannot pay its mints reverts too (Plan ruling 7); either way the old bands stay and the gas is
// charged. Pure: the runtime (src/bands/valueBook.js) reads and writes the documents.

const PAPER_GAS = Object.freeze({ base: 130_000n, mint: 130_000n, askMint: 90_000n, burn: 90_000n }); // refit to facts §3.9

const DIGITS = /^\d+$/;
// A √P v4 can hold, as a bigint, or null (a missing, malformed or out-of-range price is no price).
const sqrtOrNull = (x) => {
  if (typeof x !== 'bigint' && !DIGITS.test(String(x ?? ''))) return null;
  const v = BigInt(x);
  return v >= MIN_SQRT_PRICE && v < MAX_SQRT_PRICE ? v : null;
};

function paperPostGas({ mints, askMints, burns }) {
  return PAPER_GAS.base + PAPER_GAS.mint * BigInt(mints) + PAPER_GAS.askMint * BigInt(askMints) + PAPER_GAS.burn * BigInt(burns);
}

// The mints a landing price reverts: a currency0 band (above the price) once the price is past its
// lower edge, a currency1 band (below) once it is under its upper edge. An edge itself is not entered.
function revertedMints(minting, landingSqrtX96) {
  const p = BigInt(landingSqrtX96);
  return minting.filter((b) => (b.holds === 'currency0' ? p > sqrtAtTick(b.tickLower) : p < sqrtAtTick(b.tickUpper))).map((b) => b.id);
}

// A post and its new bands, as documents (pending; the bands pending_mint). Throws when a planned
// band has no id, or when the decision time or the latency is not a finite number: a post that never
// lands would hold the one in-flight slot, removals included, for ever, and a null one (null + 3 is
// 3) would land at once.
function paperPost({ postId, purpose, ladderId, planned, burnIds, bandIds, reason, decidedAt, decidedSec, decidedSqrtPriceX96, settings, budget = null, prevLadder = null, mode = 'paper' }) {
  if (bandIds.length !== planned.length) throw new Error(`paperPost: ${planned.length} planned bands but ${bandIds.length} ids`);
  if (!Number.isFinite(decidedSec) || !Number.isFinite(settings.paperLatencySec)) {
    throw new Error(`paperPost: post #${postId} has no landing time (decided ${decidedSec}, latency ${settings.paperLatencySec})`);
  }
  const landsAt = decidedSec + settings.paperLatencySec;
  const bands = planned.map((b, i) => ({
    id: bandIds[i], mode, ladderId, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper, liquidity: String(b.liquidity), holds: b.holds,
    amountRaw: String(b.amountRaw), amount0Max: String(b.amount0Max), amount1Max: String(b.amount1Max), status: 'pending_mint', tokenId: null,
    mintPostId: postId, burnPostId: null, decidedAt, liveAt: null, liveAtPos: null, removedAt: null, removedAtPos: null, convertedAt: null,
    last: null, feesQuoteRaw: '0', feesTokenRaw: '0', returned: false, reason: null,
  }));
  const post = {
    id: postId, mode, purpose, ladderId, bandsIn: bands.map((b) => b.id), bandsOut: [...burnIds], reason, decidedAt, decidedSec,
    decidedSqrtPriceX96: decidedSqrtPriceX96 === null || decidedSqrtPriceX96 === undefined ? null : String(decidedSqrtPriceX96),
    deadline: null, landsAt, sendKey: null, status: 'pending', txHash: null, nonce: null,
    gasWei: null, revert: null, resolvedAt: null, error: null, budget, prevLadder,
  };
  return { post, bands };
}

// The landing price (spec §A7.2): the last recorded swap at or before the landing time, else the
// decision's price, else (a removal decided with no read) the read's. A price outside v4's range is
// unusable. A recorded swap whose price is unusable never falls back to the decision's price: that
// swap came after the decision, so the decision's price is stale, and a mint the real price has
// entered could land; the read's price stands in. Throws when no usable price is left (the book
// then goes unvalued, which fails closed).
function landingPrice({ lastSwap, post, read }) {
  if (lastSwap) {
    const swap = sqrtOrNull(lastSwap.sqrtPriceX96);
    if (swap !== null) return { sqrtPriceX96: swap, from: 'swap' };
  } else {
    const decided = sqrtOrNull(post.decidedSqrtPriceX96);
    if (decided !== null) return { sqrtPriceX96: decided, from: 'decision' };
  }
  const atRead = sqrtOrNull(read && read.sqrtPriceX96);
  if (atRead !== null) return { sqrtPriceX96: atRead, from: 'read' };
  throw new Error(`landingPrice: post #${post.id} has no usable price (swap, decision or read)`);
}

// One post landing on the row: reverted (the input row plus its gas and a revert count), or landed
// (burns marked to the landing price and taken to idle, then mints paid from idle, then gas). Either
// way the post goes on the row's booked list. Throws without a usable base fee: a read without one
// defers the landing (Plan ruling 8), and gas is never booked as 0.
// → { portfolio, status, revert, reached, gasWei, fills }.
function landPaperPost(portfolio, { post, minting, burning, landing, baseFeePerGas, poolInfo, meta = {} }) {
  if (typeof baseFeePerGas !== 'bigint' || baseFeePerGas <= 0n) throw new Error(`landPaperPost: post #${post.id} has no usable base fee (${baseFeePerGas})`);
  const askMints = minting.filter((b) => heldIsToken(b, poolInfo)).length;
  const gasWei = paperPostGas({ mints: minting.length, askMints, burns: burning.length }) * baseFeePerGas;
  const reverted = (revert, reached = []) => {
    const charged = chargeBandGas(portfolio, { gasWei, poolInfo });
    const b = bandsOf(charged);
    const p = recordBooked({ ...charged, bands: { ...b, revertedPosts: b.revertedPosts + 1 } }, { id: post.id, status: 'reverted', revert });
    return { portfolio: p, status: 'reverted', revert, reached, gasWei, fills: [] };
  };
  const reached = revertedMints(minting, landing.sqrtPriceX96);
  if (reached.length) return reverted('MaximumAmountExceeded', reached);
  let p = portfolio;
  const fills = [];
  for (const band of burning) {
    const marked = markBand(p, { band, sqrtPriceX96: landing.sqrtPriceX96, poolInfo, meta });
    if (marked.fill) fills.push(marked.fill);
    p = burnBand(marked.portfolio, { band, poolInfo }).portfolio;
  }
  const idle = bandsOf(p);
  const need = { quoteRaw: 0n, tokenRaw: 0n };
  for (const band of minting) need[heldIsToken(band, poolInfo) ? 'tokenRaw' : 'quoteRaw'] += BigInt(band.amountRaw);
  if (BigInt(idle.quoteRaw) < need.quoteRaw || BigInt(idle.tokenRaw) < need.tokenRaw) return reverted('shortfall');
  for (const band of minting) p = mintBand(p, { band, sqrtPriceX96: landing.sqrtPriceX96, poolInfo });
  p = recordBooked(chargeBandGas(p, { gasWei, poolInfo }), { id: post.id, status: 'landed', revert: null });
  return { portfolio: p, status: 'landed', revert: null, reached: [], gasWei, fills };
}

// One recorded swap's LP fee to each band it passed (feeShare's rule).
function swapFees({ swap, prev, bands, seedLiquidity, poolInfo }) {
  const out = [];
  for (const band of bands) {
    const f = feeShare({ band, swap, prev, seedLiquidity, poolInfo });
    if (f) out.push({ bandId: band.id, ...f });
  }
  return out;
}

// A paper fill's executed path, for detection (spec §A5.8), from the pool read at its landing block:
// start is the read's price, end that price moved by the fill's input through the seed's liquidity
// (postTradeTick's maths: an overstatement, which errs toward alerting), and null without a seed
// liquidity. A move the seed cannot hold runs to v4's price limit in the swap's direction, as the
// guard counts it. Throws when the read has no price (with its LP fee). src/exec/paper.js's
// paperFill gets this from the agent: the learner loads that file and must load no band code.
// → { startSqrtPriceX96, endSqrtPriceX96 }, decimal strings; with no end, `why` there is none (the
// fill's pathError, final review T8).
const NO_SEED = 'the read has no seed liquidity';
function fillPath({ read, proposal, poolInfo }) {
  const start = sqrtOrNull(read && read.sqrtPriceX96);
  if (start === null) throw new Error('fillPath: the read has no price');
  if (!(typeof read.seedLiquidity === 'bigint' && read.seedLiquidity > 0n)) return { startSqrtPriceX96: start.toString(), endSqrtPriceX96: null, why: NO_SEED };
  let end;
  try {
    end = postTradeTick({ proposal, read, poolInfo }).sqrtPriceX96;
  } catch (err) {
    if (!err.refused) throw err;
    end = directionOf(proposal, poolInfo) > 0 ? MAX_SQRT_PRICE - 1n : MIN_SQRT_PRICE;
  }
  return { startSqrtPriceX96: start.toString(), endSqrtPriceX96: end.toString() };
}

module.exports = { PAPER_GAS, paperPostGas, revertedMints, paperPost, landingPrice, landPaperPost, swapFees, fillPath };
