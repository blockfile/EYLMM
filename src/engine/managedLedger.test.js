'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { newManagedLedger, bookManagedFunding, bookManagedFill } = require('./managedLedger');

const NOW_MS = 1_800_000_000_000;
const NOW_SEC = NOW_MS / 1000;
const entry = { kind: 'entry', episodeId: 7 };
const profit = { kind: 'profit' };
const buy = { side: 'buy', status: 'filled', quoteRaw: '11', tokenRaw: '7', gasWei: '10', blockTime: NOW_SEC };

test('the managed budget starts empty or from its explicit paper credit', () => {
  assert.equal(newManagedLedger(NOW_MS).availableQuoteRaw, '0');
  const amount = 9_000_000_000_000_000_001n;
  const paper = newManagedLedger(NOW_MS, amount);
  assert.deepEqual(JSON.parse(JSON.stringify(paper)), paper);
  assert.equal(paper.availableQuoteRaw, String(amount));
  assert.equal(bookManagedFunding(paper, -amount - 1n).availableQuoteRaw, '0');
  assert.equal(bookManagedFunding(paper, 2n).availableQuoteRaw, String(amount + 2n));
  assert.equal(bookManagedFunding(undefined, amount), undefined);
});

test('only an attributed, filled entry adds inventory and marks its episode', () => {
  const ledger = newManagedLedger(NOW_MS, 40n);
  for (const status of ['pending', 'reverted']) assert.equal(bookManagedFill(ledger, { ...buy, status }, entry), ledger);
  assert.deepEqual(bookManagedFill(ledger, buy), { ...ledger, availableQuoteRaw: '29' });
  assert.deepEqual(bookManagedFill(ledger, buy, profit), { ...ledger, availableQuoteRaw: '29' });
  assert.equal(bookManagedFill(undefined, buy, entry), undefined);

  const first = bookManagedFill(ledger, buy, entry);
  assert.deepEqual(first, { ...ledger, availableQuoteRaw: '29', tokenRaw: '7', costQuoteRaw: '11', lastEntryEpisodeId: 7 });
  const second = bookManagedFill(first, { ...buy, quoteRaw: '20', tokenRaw: '10' }, { ...entry, episodeId: 8 });
  assert.deepEqual(second, { ...first, availableQuoteRaw: '9', tokenRaw: '17', costQuoteRaw: '31', lastEntryEpisodeId: 8 });
});

test('a confirmed profit sale removes proportional cost and keeps sale proceeds out of the managed budget', () => {
  const ledger = bookManagedFill(newManagedLedger(NOW_MS, 30n), buy, entry);
  const sale = { side: 'sell', status: 'filled', tokenRaw: '3', quoteRaw: '100', blockTime: NOW_SEC + 10 };
  assert.equal(bookManagedFill(ledger, { ...sale, status: 'reverted' }, profit), ledger);
  const remaining = bookManagedFill(ledger, sale, profit);
  assert.deepEqual(remaining, { ...ledger, tokenRaw: '4', costQuoteRaw: '7', lastSellSec: NOW_SEC + 10 });
  assert.deepEqual(bookManagedFill(ledger, sale), { ...remaining, lastSellSec: null });
  const sold = bookManagedFill(remaining, { ...sale, tokenRaw: '4', blockTime: NOW_SEC + 30 }, profit);
  assert.deepEqual(sold, { ...remaining, tokenRaw: '0', costQuoteRaw: '0', lastSellSec: NOW_SEC + 30 });
});

test('a quiet buy spends the budget and its sale returns the proceeds, never more than the lot cost', () => {
  const quiet = { kind: 'quiet' };
  const ledger = newManagedLedger(NOW_MS, 400n);
  const bought = bookManagedFill(ledger, { ...buy, quoteRaw: '100', tokenRaw: '50' }, quiet);
  assert.deepEqual(bought, { ...ledger, availableQuoteRaw: '300', quiet: { tokenRaw: '50', costQuoteRaw: '100', buys: 1, sells: 0, lastFillSec: NOW_SEC, lastFillSide: 'buy' } });
  const sale = { side: 'sell', status: 'filled', tokenRaw: '50', quoteRaw: '98', blockTime: NOW_SEC + 300 };
  // The whole lot sold at a loss: the budget is short by the loss alone.
  const sold = bookManagedFill(bought, sale, quiet);
  assert.deepEqual(sold, { ...ledger, availableQuoteRaw: '398', quiet: { tokenRaw: '0', costQuoteRaw: '0', buys: 0, sells: 0, lastFillSec: NOW_SEC + 300, lastFillSide: 'sell' } });
  // Sold at a gain: only the cost comes back.
  assert.equal(bookManagedFill(bought, { ...sale, quoteRaw: '130' }, quiet).availableQuoteRaw, '400');
  // Part of the lot: that part's cost is the most that comes back.
  const part = bookManagedFill(bought, { ...sale, tokenRaw: '20', quoteRaw: '45' }, quiet);
  assert.equal(part.availableQuoteRaw, '340');
  assert.deepEqual({ tokenRaw: part.quiet.tokenRaw, costQuoteRaw: part.quiet.costQuoteRaw }, { tokenRaw: '30', costQuoteRaw: '60' });
  // A sale that did not fill, or with no quiet lot behind it, returns nothing.
  assert.equal(bookManagedFill(bought, { ...sale, status: 'reverted' }, quiet), bought);
  assert.equal(bookManagedFill(ledger, sale, quiet).availableQuoteRaw, '400');
  // Seven round trips at a 2% loss leave the budget short by the losses, not by the buys.
  let l = newManagedLedger(NOW_MS, 1000n);
  for (let i = 0; i < 7; i += 1) {
    l = bookManagedFill(l, { ...buy, quoteRaw: '100', tokenRaw: '10' }, quiet);
    l = bookManagedFill(l, { ...sale, tokenRaw: '10', quoteRaw: '98' }, quiet);
  }
  assert.equal(l.availableQuoteRaw, '986');
});
