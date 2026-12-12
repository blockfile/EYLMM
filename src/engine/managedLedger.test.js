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
