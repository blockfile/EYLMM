'use strict';
const { openingTickOf } = require('./ladder');

// What the market step writes to each snapshot about the bands (stage 3 spec §A6 step 10, plan
// rulings 13 and 31), so the server can build GET /api/bands from the database alone.

// The band book on the snapshot's valuation, strings for amounts.
const bandsSnapshot = (valued, val, capPct) => ({
  valueQuote: val.bandBookQuote, capPct: Number.isFinite(capPct) ? capPct : null, rho: val.rho,
  idleQuoteRaw: String(valued.book.idle.quoteRaw), idleTokenRaw: String(valued.book.idle.tokenRaw),
  positionsQuoteRaw: String(valued.book.positions.quoteRaw), positionsTokenRaw: String(valued.book.positions.tokenRaw),
  uncollectedQuoteRaw: String(valued.book.uncollected.quoteRaw), uncollectedTokenRaw: String(valued.book.uncollected.tokenRaw),
  degraded: Boolean(valued.degraded),
});

// The pool's LP stage and line and the opening. The opening is the seed tick openingTickOf reads
// (the upper one when the quote is currency0, else the lower one), and null unless that tick is a
// whole number.
function lpOf(read, poolInfo) {
  const opening = openingTickOf(read, poolInfo);
  return {
    stage: read.stage ?? null, poolLpFee: read.poolLpFee ?? null, lpFee: read.lpFee ?? null, lpLineTick: read.lpLineTick ?? null,
    lpLineHeldSeconds: read.lpLineHeldSeconds ?? null, lpLineHoldSeconds: read.lpLineHoldSeconds ?? null,
    openingTick: Number.isInteger(opening) ? opening : null,
    seedLiquidity: read.seedLiquidity === undefined || read.seedLiquidity === null ? null : String(read.seedLiquidity),
  };
}

module.exports = { bandsSnapshot, lpOf };
