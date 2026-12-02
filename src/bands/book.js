'use strict';
const { sqrtAtTick, holdingsAt } = require('../market/v4math');
const { toNum } = require('../market/price');
const { bandsOf } = require('../exec/portfolio');

// The band book's maths (stage 3 spec §A7, §A8), pure: what a band holds at a price, the fill
// between two prices, a swap's LP fee share, the book's value, and the row's book entries (marks,
// mints, burns, fees, moves, gas). The paper row is the ledger of record (Plan ruling 5): `marks`
// holds each band's last booked holdings and its uncollected fees.

const PIPS = 1_000_000n;
const BOOKED_KEEP = 50;
const big = (x) => BigInt(x ?? 0);
const str = (x) => BigInt(x).toString();
const key = (id) => String(id);
const DIGITS = /^\d+$/;
const ZERO = Object.freeze({ quoteRaw: 0n, tokenRaw: 0n });
const EMPTY_BOOK = Object.freeze({ quoteRaw: 0n, tokenRaw: 0n, idle: ZERO, positions: ZERO, uncollected: ZERO, perBand: Object.freeze([]) });

const withBook = (p, b) => ({ ...p, bands: b });
const heldIsToken = (band, poolInfo) => band.holds === (poolInfo.quoteIsCurrency0 ? 'currency1' : 'currency0');

// What a band holds at a price, rounded down (a burn's payout), as quote and token.
function holdings(band, sqrtPriceX96, poolInfo) {
  const h = holdingsAt(BigInt(sqrtPriceX96), sqrtAtTick(band.tickLower), sqrtAtTick(band.tickUpper), BigInt(band.liquidity));
  return poolInfo.quoteIsCurrency0 ? { quoteRaw: h.amount0, tokenRaw: h.amount1 } : { quoteRaw: h.amount1, tokenRaw: h.amount0 };
}

// One band's net conversion from its mark to a price (spec §A7.3): holdings depend on the price
// alone, so this is path-independent. 'sell' is token → quote. null when nothing changed.
function fillBetween({ band, mark, sqrtPriceX96, poolInfo }) {
  const now = holdings(band, sqrtPriceX96, poolInfo);
  const dT = now.tokenRaw - big(mark.tokenRaw);
  const dQ = now.quoteRaw - big(mark.quoteRaw);
  if (dT === 0n && dQ === 0n) return null;
  const sold = dT < 0n || (dT === 0n && dQ > 0n);
  return { side: sold ? 'sell' : 'buy', tokenRaw: dT < 0n ? -dT : dT, quoteRaw: dQ < 0n ? -dQ : dQ, deltaTokenRaw: dT, deltaQuoteRaw: dQ, now };
}

// A band's LP fee from one recorded swap (spec §A7.4, D9): input × its part of the path ÷ the path ×
// lpFeePips / 1e6 × L_band / (L_swap + L_band), the part measured in √P when currency1 goes in and in
// 1/√P when currency0 goes in. The seed's displaced share is the fee × seedLiquidity / L_swap. None
// before LpActive (lpFeePips 0), from an `ours` swap, or from a swap with a missing field.
function feeShare({ band, swap, prev, seedLiquidity, poolInfo }) {
  if (!swap || swap.ours || !prev) return null;
  const lp = swap.lpFeePips;
  if (!Number.isInteger(lp) || lp <= 0) return null;
  if (![swap.sqrtPriceX96, prev.sqrtPriceX96, swap.liquidity].every((x) => DIGITS.test(String(x ?? '')))) return null;
  const quoteIn = swap.side === 'buy';
  const input = quoteIn ? swap.quoteRaw : swap.tokenRaw;
  if (!DIGITS.test(String(input ?? ''))) return null;
  const amount = BigInt(input);
  const Ls = BigInt(swap.liquidity);
  const Lb = BigInt(band.liquidity);
  const a = BigInt(prev.sqrtPriceX96);
  const b = BigInt(swap.sqrtPriceX96);
  const lo = a < b ? a : b;
  const hi = a < b ? b : a;
  if (amount <= 0n || hi === lo || Ls + Lb <= 0n) return null;
  const x1 = lo > sqrtAtTick(band.tickLower) ? lo : sqrtAtTick(band.tickLower);
  const x2 = hi < sqrtAtTick(band.tickUpper) ? hi : sqrtAtTick(band.tickUpper);
  if (x2 <= x1) return null;
  const currency1In = quoteIn !== poolInfo.quoteIsCurrency0; // the quote in is currency1 when it is not currency0
  const rate = BigInt(lp) * Lb;
  const fee = currency1In
    ? (amount * (x2 - x1) * rate) / ((hi - lo) * PIPS * (Ls + Lb))
    : (amount * (x2 - x1) * lo * hi * rate) / (x1 * x2 * (hi - lo) * PIPS * (Ls + Lb));
  if (fee <= 0n) return null;
  return { currency: quoteIn ? 'quote' : 'token', feeRaw: fee, displacedSeedRaw: Ls > 0n ? (fee * big(seedLiquidity)) / Ls : 0n };
}

// Every token the row holds: the trading part, idle, each mark's tokens and uncollected token fees.
function totalTokensOf(p) {
  const b = bandsOf(p);
  let t = big(p.tokenRaw) + big(b.tokenRaw);
  for (const m of Object.values(b.marks)) t += big(m.tokenRaw) + big(m.feesTokenRaw);
  return t;
}

// A band fill on the row (spec §A8.3): only the cost basis and realized P&L change. A buy averages its
// quote into avgCost over the whole inventory; a sale realizes quote − tokens × avgCost. Neither
// touches the trading part's balances nor its trade count; today.bandFills counts fills apart.
function applyBandFill(portfolio, fill, { totalTokensBeforeRaw, poolInfo }) {
  const p = { ...portfolio, today: { ...(portfolio.today || {}) } };
  const before = toNum(big(totalTokensBeforeRaw), poolInfo.tokenDecimals);
  const tokens = toNum(big(fill.tokenRaw), poolInfo.tokenDecimals);
  const quote = toNum(big(fill.quoteRaw), poolInfo.quoteDecimals);
  const avg = Number(p.avgCost) || 0;
  if (fill.side === 'buy') {
    p.avgCost = before + tokens > 0 ? (avg * before + quote) / (before + tokens) : 0;
  } else {
    const realized = quote - tokens * avg;
    p.realizedQuote = (Number(p.realizedQuote) || 0) + realized;
    p.today.realizedQuote = (Number(p.today.realizedQuote) || 0) + realized;
  }
  p.today.bandFills = (Number(p.today.bandFills) || 0) + 1;
  return p;
}

// Collected fees (spec §A8.4): quote fees are realized income. Token fees joined the inventory at zero
// cost when they accrued (accrueFee), so collecting them changes no cost basis.
function collectFees(portfolio, { quoteRaw, poolInfo }) {
  const p = { ...portfolio, today: { ...(portfolio.today || {}) } };
  const q = toNum(big(quoteRaw), poolInfo.quoteDecimals);
  if (q > 0) {
    p.realizedQuote = (Number(p.realizedQuote) || 0) + q;
    p.today.realizedQuote = (Number(p.today.realizedQuote) || 0) + q;
  }
  return p;
}

// A band's conversion since its mark, booked as one fill, and its mark moved to this price.
// → { portfolio, fill } (fill null when nothing changed; `meta` adds the fill document's block fields).
function markBand(portfolio, { band, sqrtPriceX96, poolInfo, meta = {} }) {
  const b = bandsOf(portfolio);
  const mark = b.marks[key(band.id)];
  if (!mark) return { portfolio, fill: null };
  const f = fillBetween({ band, mark, sqrtPriceX96, poolInfo });
  if (!f) return { portfolio, fill: null };
  const booked = applyBandFill(portfolio, f, { totalTokensBeforeRaw: totalTokensOf(portfolio), poolInfo });
  const marks = { ...b.marks, [key(band.id)]: { ...mark, sqrtPriceX96: str(sqrtPriceX96), quoteRaw: str(f.now.quoteRaw), tokenRaw: str(f.now.tokenRaw) } };
  const out = withBook(booked, {
    ...b, marks, fills: b.fills + 1,
    fillNetQuoteRaw: (big(b.fillNetQuoteRaw) + f.deltaQuoteRaw).toString(), fillNetTokenRaw: (big(b.fillNetTokenRaw) + f.deltaTokenRaw).toString(),
  });
  const tokens = toNum(f.tokenRaw, poolInfo.tokenDecimals);
  return {
    portfolio: out,
    fill: {
      mode: band.mode, bandId: band.id, ladderId: band.ladderId ?? null, side: f.side, tokenRaw: str(f.tokenRaw), quoteRaw: str(f.quoteRaw),
      price: tokens > 0 ? toNum(f.quoteRaw, poolInfo.quoteDecimals) / tokens : null, sqrtBefore: String(mark.sqrtPriceX96), sqrtAfter: str(sqrtPriceX96),
      source: 'paper', ...meta,
    },
  };
}

// A landed mint: idle pays the band's held currency (its amountRaw, the mint's maximum), and the band
// is marked at the landing price with no fees. Throws when the price has reached the band (it would
// hold the other currency too): such a mint reverts (facts §3.8), and is never booked.
function mintBand(portfolio, { band, sqrtPriceX96, poolInfo }) {
  const b = bandsOf(portfolio);
  const owed = big(band.amountRaw);
  const token = heldIsToken(band, poolInfo);
  const h = holdings(band, sqrtPriceX96, poolInfo);
  if ((token ? h.quoteRaw : h.tokenRaw) > 0n) throw new Error(`mintBand: the price has reached band #${band.id}: it would hold both currencies`);
  const idleQuote = big(b.quoteRaw) - (token ? 0n : owed);
  const idleToken = big(b.tokenRaw) - (token ? owed : 0n);
  if (idleQuote < 0n || idleToken < 0n) throw new Error(`mintBand: band #${band.id} needs ${owed} more than the idle capital holds`);
  return withBook(portfolio, {
    ...b, quoteRaw: idleQuote.toString(), tokenRaw: idleToken.toString(),
    marks: { ...b.marks, [key(band.id)]: { sqrtPriceX96: str(sqrtPriceX96), quoteRaw: str(h.quoteRaw), tokenRaw: str(h.tokenRaw), feesQuoteRaw: '0', feesTokenRaw: '0' } },
  });
}

// A landed burn (its mark already moved to the landing price by markBand): its holdings and fees go
// to idle, the fees are collected (spec §A8.4), and the mark is dropped. → { portfolio, collected }.
function burnBand(portfolio, { band, poolInfo }) {
  const b = bandsOf(portfolio);
  const mark = b.marks[key(band.id)];
  if (!mark) return { portfolio, collected: { quoteRaw: 0n, tokenRaw: 0n } };
  const fq = big(mark.feesQuoteRaw);
  const ft = big(mark.feesTokenRaw);
  const marks = { ...b.marks };
  delete marks[key(band.id)];
  const out = withBook(portfolio, {
    ...b, marks,
    quoteRaw: (big(b.quoteRaw) + big(mark.quoteRaw) + fq).toString(), tokenRaw: (big(b.tokenRaw) + big(mark.tokenRaw) + ft).toString(),
    feesQuoteRaw: (big(b.feesQuoteRaw) + fq).toString(), feesTokenRaw: (big(b.feesTokenRaw) + ft).toString(),
  });
  return { portfolio: collectFees(out, { quoteRaw: fq, poolInfo }), collected: { quoteRaw: fq, tokenRaw: ft } };
}

// A swap's fee on a band's mark (uncollected), and the seed's displaced share on the book. A token fee
// joins the inventory at zero cost now (spec §A8.4): it is in the total tokens from here on, so
// avgCost is diluted over them at once, by the inventory before it over the inventory after it.
function accrueFee(portfolio, { bandId, currency, feeRaw, displacedSeedRaw }) {
  const b = bandsOf(portfolio);
  const m = b.marks[key(bandId)];
  if (!m) return portfolio;
  const quote = currency === 'quote';
  const fee = big(feeRaw);
  const mark = quote ? { ...m, feesQuoteRaw: (big(m.feesQuoteRaw) + fee).toString() } : { ...m, feesTokenRaw: (big(m.feesTokenRaw) + fee).toString() };
  const displaced = quote
    ? { displacedSeedQuoteRaw: (big(b.displacedSeedQuoteRaw) + big(displacedSeedRaw)).toString() }
    : { displacedSeedTokenRaw: (big(b.displacedSeedTokenRaw) + big(displacedSeedRaw)).toString() };
  const out = withBook(portfolio, { ...b, ...displaced, marks: { ...b.marks, [key(bandId)]: mark } });
  if (!quote && fee > 0n) {
    const before = totalTokensOf(portfolio);
    out.avgCost = ((Number(portfolio.avgCost) || 0) * Number(before)) / Number(before + fee);
  }
  return out;
}

// An internal move (spec §A4.2): 'in' from the trading part to idle, 'out' back. No P&L; it never
// overdraws either side (a negative amount would overdraw the other one).
function moveCapital(portfolio, { direction, quoteRaw = 0n, tokenRaw = 0n, at = null }) {
  const b = bandsOf(portfolio);
  const q = big(quoteRaw);
  const t = big(tokenRaw);
  if (q < 0n || t < 0n) throw new Error(`moveCapital: a move's amounts are never negative, got ${q} quote and ${t} token`);
  if (direction === 'in') {
    if (q > big(portfolio.quoteRaw) || t > big(portfolio.tokenRaw)) throw new Error('moveCapital: the trading part does not hold that much');
    return {
      ...portfolio, quoteRaw: (big(portfolio.quoteRaw) - q).toString(), tokenRaw: (big(portfolio.tokenRaw) - t).toString(),
      bands: {
        ...b, quoteRaw: (big(b.quoteRaw) + q).toString(), tokenRaw: (big(b.tokenRaw) + t).toString(), startedAt: b.startedAt || at,
        movedInQuoteRaw: (big(b.movedInQuoteRaw) + q).toString(), movedInTokenRaw: (big(b.movedInTokenRaw) + t).toString(),
      },
    };
  }
  if (direction === 'out') {
    if (q > big(b.quoteRaw) || t > big(b.tokenRaw)) throw new Error('moveCapital: the idle capital does not hold that much');
    return {
      ...portfolio, quoteRaw: (big(portfolio.quoteRaw) + q).toString(), tokenRaw: (big(portfolio.tokenRaw) + t).toString(),
      bands: {
        ...b, quoteRaw: (big(b.quoteRaw) - q).toString(), tokenRaw: (big(b.tokenRaw) - t).toString(),
        movedOutQuoteRaw: (big(b.movedOutQuoteRaw) + q).toString(), movedOutTokenRaw: (big(b.movedOutTokenRaw) + t).toString(),
      },
    };
  }
  throw new Error(`moveCapital: direction must be in or out, got ${direction}`);
}

// A paper post's gas (Plan ruling 6): on bands.gasWei and, with HYPE as the quote, off the trading
// quote, floored at 0, as a paper swap's gas is. Band gas never reaches the trading measure (spec
// §A8.5): the quote actually taken is added to `tradingGasPendingQuote`, and the next valuation
// (rollTrading) scales the trading baselines by the measure after it over the measure before it.
// That is the same ratio taken here would be, at the valuation's price, which only it knows.
function chargeBandGas(portfolio, { gasWei, poolInfo }) {
  const b = bandsOf(portfolio);
  const g = big(gasWei);
  const held = big(portfolio.quoteRaw);
  const taken = !poolInfo.quoteIsNative ? 0n : g < held ? g : held;
  const pending = (Number(b.tradingGasPendingQuote) || 0) + toNum(taken, poolInfo.quoteDecimals);
  return {
    ...portfolio, quoteRaw: (held - taken).toString(),
    bands: { ...b, gasWei: (big(b.gasWei) + g).toString(), tradingGasPendingQuote: pending },
  };
}

// The posts booked on the row, with their outcome: a post found here is never booked again.
function recordBooked(portfolio, { id, status, revert }) {
  const b = bandsOf(portfolio);
  return withBook(portfolio, { ...b, booked: [...b.booked.filter((x) => x.id !== id), { id, status, revert }].slice(-BOOKED_KEEP) });
}
const bookedOf = (portfolio, postId) => bandsOf(portfolio).booked.find((x) => x.id === postId) || null;

// The book's value parts at a price (spec §A8.1): each band's holdings from its liquidity, its
// uncollected fees from its mark (0 for an id in `zeroFees`: fees that cannot be read, Plan ruling
// 2), and idle. Only a band the paper ledger marks holds principal: an unmarked band's capital is
// still in idle, and counting it again would count it twice. → bigints.
function bookValue({ bands, portfolio, sqrtPriceX96, poolInfo, zeroFees = new Set() }) {
  const b = bandsOf(portfolio);
  const idle = { quoteRaw: big(b.quoteRaw), tokenRaw: big(b.tokenRaw) };
  const positions = { quoteRaw: 0n, tokenRaw: 0n };
  const uncollected = { quoteRaw: 0n, tokenRaw: 0n };
  const perBand = [];
  for (const band of bands) {
    const m = b.marks[key(band.id)];
    if (!m) continue;
    const h = holdings(band, sqrtPriceX96, poolInfo);
    const fees = !zeroFees.has(band.id) ? { quoteRaw: big(m.feesQuoteRaw), tokenRaw: big(m.feesTokenRaw) } : { quoteRaw: 0n, tokenRaw: 0n };
    positions.quoteRaw += h.quoteRaw;
    positions.tokenRaw += h.tokenRaw;
    uncollected.quoteRaw += fees.quoteRaw;
    uncollected.tokenRaw += fees.tokenRaw;
    perBand.push({ id: band.id, quoteRaw: h.quoteRaw, tokenRaw: h.tokenRaw, feesQuoteRaw: fees.quoteRaw, feesTokenRaw: fees.tokenRaw });
  }
  return {
    quoteRaw: idle.quoteRaw + positions.quoteRaw + uncollected.quoteRaw,
    tokenRaw: idle.tokenRaw + positions.tokenRaw + uncollected.tokenRaw,
    idle, positions, uncollected, perBand,
  };
}

module.exports = {
  EMPTY_BOOK, heldIsToken, holdings, fillBetween, feeShare, totalTokensOf, applyBandFill, collectFees, markBand, mintBand, burnBand,
  accrueFee, moveCapital, chargeBandGas, recordBooked, bookedOf, bookValue,
};
