'use strict';
const { big, toNum } = require('../market/price');
const { owedRaw, outstandingRaw, burnAmountRaw } = require('./math');
const { stampOwed, paperBurnOnce, burnTotals } = require('../db/burns');
const { removeManagedTokens } = require('../engine/managedLedger');

// The burn's half of the booking (src/agent/pendingTrades.js bookFinished), for paper and live
// alike: every filled trade carries what it owes, stamped when it is booked; a paper fill also burns
// at once, from the paper row it is booked onto, with no transaction (live burns are the burn step's,
// src/burn/step.js, from the wallet). BURN_PCT=0 is off: no stamp, no burn, nothing written.

const MODES = ['paper', 'live'];
const bpsOf = (config) => (config && config.burn && Number.isInteger(config.burn.bps) ? config.burn.bps : 0);

// A burn's cost on a portfolio row, pure: the burned tokens leave at the row's average cost and bring
// nothing back, so realized P&L (the day's too) falls by burned × avgCost, as a sell for nothing would
// book it. The average cost of the tokens left is unchanged. Only the P&L moves: the caller takes the
// tokens off (paper), or the wallet already holds fewer (live). → the row.
function withBurnCost(p, burnedRaw, tokenDecimals) {
  if (!Number.isInteger(tokenDecimals)) throw new Error(`withBurnCost: the token's decimals must be a whole number, got ${String(tokenDecimals)}`);
  const cost = toNum(big(burnedRaw), tokenDecimals) * (Number(p.avgCost) || 0);
  const today = p.today || {};
  const managed = p.managed ? { managed: removeManagedTokens(p.managed, big(burnedRaw)) } : {};
  return { ...p, ...managed, realizedQuote: (Number(p.realizedQuote) || 0) - cost, today: { ...today, realizedQuote: (Number(today.realizedQuote) || 0) - cost } };
}

function createBurnBook({ db, config }) {
  const bps = bpsOf(config);

  // The trade with its owed: BURN_PCT of the tokens it traded (received on a buy, sold on a sell),
  // written on the trade once. A trade that did not fill owes nothing and is left as it is.
  async function owe(mode, trade) {
    if (!(bps > 0) || !MODES.includes(mode) || trade.status !== 'filled') return trade;
    if (trade.burnOwedRaw !== undefined) return trade;
    const stamp = await stampOwed(db, { tradeId: trade.id, owedRaw: owedRaw(trade.tokenRaw, bps), bps });
    return { ...trade, ...stamp };
  }

  // The paper burn written for this trade, or null.
  const storedPaperBurn = (trade) => db.collection('burns').findOne({ mode: 'paper', tradeId: trade.id }, { projection: { _id: 0 } });

  // A paper fill's burn, for the row it is booked onto: `booked` is that row with the fill applied
  // (not yet saved). Its burn is what the paper side owes, all fills counted, but never more than
  // the row then holds; the burn row is written first, so a booking retried after a failure deducts
  // the burn it wrote, once, whatever BURN_PCT is by then (only a new burn needs it above 0). Its cost
  // is booked in the same row (withBurnCost; `tokenDecimals` are the pool's).
  // → { portfolio, burn, inserted }: the row with the burn taken off (saved with the fill), or null
  // when nothing is burned.
  async function paperBurn(mode, trade, booked, tokenDecimals) {
    if (mode !== 'paper' || trade.status !== 'filled') return null;
    const held = big(booked.tokenRaw);
    const prior = await storedPaperBurn(trade);
    let out = prior ? { burn: prior, inserted: false } : null;
    if (!out) {
      if (!(bps > 0)) return null;
      const amount = burnAmountRaw({ outstandingRaw: outstandingRaw(await burnTotals(db, 'paper')), balanceRaw: held });
      if (amount === 0n) return null;
      out = await paperBurnOnce(db, { tradeId: trade.id, amountRaw: amount, at: trade.at instanceof Date ? trade.at : new Date(trade.at) });
    }
    const amount = big(out.burn.amountRaw);
    // The row holds less than the burn it wrote: the counts no longer match the row, so stop here.
    if (amount > held) throw new Error(`paper burn #${out.burn.id} of ${amount} is more than the ${held} the paper row holds after trade #${trade.id}`);
    return { portfolio: withBurnCost({ ...booked, tokenRaw: (held - amount).toString() }, amount, tokenDecimals), burn: out.burn, inserted: out.inserted };
  }

  // The burn of a paper trade the row already holds (a booking saved, then not marked booked, so its
  // events never went out): its event goes with the trade's on the retry. → the burn, or null.
  async function paperBurnOf(mode, trade) {
    return mode === 'paper' && trade.status === 'filled' ? storedPaperBurn(trade) : null;
  }

  return { owe, paperBurn, paperBurnOf, bps };
}

module.exports = { createBurnBook, bpsOf, withBurnCost };
