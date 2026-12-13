'use strict';
const { big } = require('../market/price');

const floor0 = (raw) => raw < 0n ? 0n : raw;

function newManagedLedger(nowMs, paperCreditRaw = 0n) {
  return {
    activatedAtMs: nowMs,
    availableQuoteRaw: floor0(big(paperCreditRaw)).toString(),
    tokenRaw: '0',
    costQuoteRaw: '0',
    lastEntryEpisodeId: null,
    lastSellSec: null,
  };
}

function bookManagedFunding(ledger, signedRaw) {
  if (!ledger || signedRaw === 0n) return ledger;
  return { ...ledger, availableQuoteRaw: floor0(big(ledger.availableQuoteRaw) + signedRaw).toString() };
}

function removeManagedTokens(ledger, amountRaw) {
  if (!ledger) return ledger;
  const tokens = big(ledger.tokenRaw);
  if (tokens <= 0n || amountRaw <= 0n) return ledger;
  const cost = big(ledger.costQuoteRaw);
  const sold = amountRaw < tokens ? amountRaw : tokens;
  return { ...ledger, tokenRaw: (tokens - sold).toString(), costQuoteRaw: (cost - cost * sold / tokens).toString() };
}

function bookManagedFill(ledger, trade, metadata) {
  if (!ledger || trade.status !== 'filled' || (trade.side !== 'buy' && trade.side !== 'sell')) return ledger;
  const tokens = big(ledger.tokenRaw);
  const cost = big(ledger.costQuoteRaw);
  const filledTokens = big(trade.tokenRaw);

  if (metadata?.kind === 'quiet') {
    const quiet = ledger.quiet ?? { tokenRaw: '0', costQuoteRaw: '0' };
    const quietTokens = big(quiet.tokenRaw);
    const next = trade.side === 'buy'
      ? { tokenRaw: (quietTokens + filledTokens).toString(), costQuoteRaw: (big(quiet.costQuoteRaw) + big(trade.quoteRaw)).toString() }
      : removeManagedTokens(quiet, filledTokens);
    // A quiet buy spends the budget; its sale gives back what it brought, never more than the lot
    // cost (owner's ruling, 2026-12-13): a round trip costs the budget its fees and its loss, so quiet
    // swaps go on at a steady size instead of using the budget up a quarter at a time. A gain is not
    // budget: like a profit sale's proceeds, it stays out.
    const released = big(quiet.costQuoteRaw) - big(next.costQuoteRaw);
    const proceeds = big(trade.quoteRaw);
    const funds = bookManagedFunding(ledger, trade.side === 'buy' ? -proceeds : (proceeds < released ? proceeds : released));
    // The sales made since the lot was last empty: the ladder's step (MANAGED_QUIET_LADDER).
    const sells = big(next.tokenRaw) === 0n ? 0 : (quiet.sells ?? 0) + (trade.side === 'sell' ? 1 : 0);
    const previousBuys = quietTokens > 0n ? quiet.buys ?? 0 : 0;
    const buys = trade.side === 'buy' ? previousBuys + 1 : 0;
    return { ...funds, quiet: { ...next, buys, sells, lastFillSec: trade.blockTime, lastFillSide: trade.side } };
  }

  if (trade.side === 'buy') {
    const spent = big(trade.quoteRaw);
    // While a prior managed ledger exists, also account for known wallet outflows from legacy trades.
    // Their inventory and proceeds do not acquire managed attribution.
    if (metadata?.kind !== 'entry' || metadata.episodeId == null) return bookManagedFunding(ledger, -spent);
    return {
      ...ledger,
      availableQuoteRaw: floor0(big(ledger.availableQuoteRaw) - spent).toString(),
      tokenRaw: (tokens + filledTokens).toString(),
      costQuoteRaw: (cost + spent).toString(),
      lastEntryEpisodeId: metadata.episodeId,
    };
  }

  // The proportional release rounds down so the remaining units retain the cost remainder.
  const remaining = removeManagedTokens(ledger, filledTokens);
  if (metadata?.kind !== 'profit' && ledger.quiet && filledTokens > tokens) {
    return { ...remaining, quiet: removeManagedTokens(ledger.quiet, filledTokens - tokens) };
  }
  return metadata?.kind === 'profit' && remaining !== ledger
    ? { ...remaining, lastSellSec: Math.max(ledger.lastSellSec ?? 0, trade.blockTime) } : remaining;
}

module.exports = { newManagedLedger, bookManagedFunding, bookManagedFill, removeManagedTokens };
