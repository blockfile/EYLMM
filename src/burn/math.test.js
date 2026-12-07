'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { owedRaw, outstandingRaw, burnAmountRaw, BurnInvariantError } = require('./math');

const E18 = 10n ** 18n;

// ---- owed: floor(tokens traded × bps / 10000), in raw token units ----

test('owedRaw is the floor of tokens × bps / 10000, in raw units', () => {
  assert.equal(owedRaw(1000n * E18, 100), 10n * E18, '1% of 1000 tokens');
  assert.equal(owedRaw('1000000000000000000000', 100), 10n * E18, 'a raw string, as trades store it');
  assert.equal(owedRaw(99n, 100), 0n, '1% of 99 raw is 0.99: floored to 0');
  assert.equal(owedRaw(199n, 100), 1n, '1.99 floored to 1');
  assert.equal(owedRaw(12345n, 1), 1n, '1 bp of 12345 is 1.2345');
  assert.equal(owedRaw(12345n, 500), 617n, '5% of 12345 is 617.25');
  assert.equal(owedRaw(10n ** 40n + 7n, 100), 10n ** 38n, 'no precision is lost on large amounts');
  assert.equal(owedRaw(0n, 100), 0n);
  assert.equal(owedRaw(1000n, 0), 0n, 'off: nothing is owed');
});

test('owedRaw fails closed on a malformed amount or a bad bps', () => {
  for (const bad of [-1n, '-1', '1.5', '1e3', '', ' ', null, undefined, 1.5, NaN, '0x10', {}, []]) {
    assert.throws(() => owedRaw(bad, 100), /owedRaw: /, String(bad));
  }
  for (const bad of [-1, 1.5, 10_001, NaN, '100', null, undefined, Infinity]) {
    assert.throws(() => owedRaw(100n, bad), /owedRaw: /, String(bad));
  }
});

// ---- outstanding = owed − burned − in flight, and the invariant behind it ----

test('outstandingRaw is owed less what is burned and what is in flight', () => {
  assert.equal(outstandingRaw({ owedRaw: 100n, burnedRaw: 30n, inFlightRaw: 20n }), 50n);
  assert.equal(outstandingRaw({ owedRaw: 100n, burnedRaw: 100n, inFlightRaw: 0n }), 0n);
  assert.equal(outstandingRaw({ owedRaw: 100n, burnedRaw: 0n, inFlightRaw: 100n }), 0n);
  assert.equal(outstandingRaw({ owedRaw: 0n, burnedRaw: 0n, inFlightRaw: 0n }), 0n);
  assert.equal(outstandingRaw({ owedRaw: '100', burnedRaw: '1', inFlightRaw: '2' }), 97n, 'raw strings too');
});

test('outstandingRaw throws BurnInvariantError when burned plus in flight is above owed, or an input is malformed', () => {
  assert.throws(() => outstandingRaw({ owedRaw: 100n, burnedRaw: 60n, inFlightRaw: 41n }), (err) => {
    assert.ok(err instanceof BurnInvariantError);
    assert.match(err.message, /burned 60 plus in flight 41 is above owed 100/);
    return true;
  });
  assert.throws(() => outstandingRaw({ owedRaw: 100n, burnedRaw: 101n, inFlightRaw: 0n }), BurnInvariantError);
  for (const bad of [{ owedRaw: -1n, burnedRaw: 0n, inFlightRaw: 0n }, { owedRaw: 1n, burnedRaw: null, inFlightRaw: 0n }, { owedRaw: 1n, burnedRaw: 0n, inFlightRaw: 'x' }, {}]) {
    assert.throws(() => outstandingRaw(bad), BurnInvariantError, JSON.stringify(bad, (k, v) => (typeof v === 'bigint' ? String(v) : v)));
  }
});

// ---- what one burn may take: never more than outstanding, never more than held ----

test('burnAmountRaw is the smaller of outstanding and the balance, and 0 when either is 0', () => {
  assert.equal(burnAmountRaw({ outstandingRaw: 50n, balanceRaw: 1000n }), 50n);
  assert.equal(burnAmountRaw({ outstandingRaw: 50n, balanceRaw: 20n }), 20n);
  assert.equal(burnAmountRaw({ outstandingRaw: 0n, balanceRaw: 1000n }), 0n);
  assert.equal(burnAmountRaw({ outstandingRaw: 50n, balanceRaw: 0n }), 0n);
  assert.equal(burnAmountRaw({ outstandingRaw: 50n, balanceRaw: 50n }), 50n);
  for (const bad of [{ outstandingRaw: -1n, balanceRaw: 5n }, { outstandingRaw: 1n, balanceRaw: -5n }, { outstandingRaw: 1n }, { outstandingRaw: '1.5', balanceRaw: 5n }]) {
    assert.throws(() => burnAmountRaw(bad), /burnAmountRaw: /);
  }
});
