'use strict';
// PHT on a 12-hour clock (spec "Testing": the report's PHT formatting at the AM/PM and midnight edges).
const test = require('node:test');
const assert = require('node:assert/strict');
const P = require('../scripts/backtest/pht');

const utc = (...a) => Date.UTC(...a) / 1000;

test('PHT midnight is 12:00:00 AM of the next day; the second before is 11:59:59 PM', () => {
  const midnight = utc(2026, 11, 9, 16, 0, 0); // 2026-12-09T16:00:00Z
  assert.equal(P.phtTime(midnight), '12:00:00 AM');
  assert.equal(P.phtDate(midnight), 'Thursday, December 10, 2026');
  assert.equal(P.phtDateTime(midnight), 'Dec 10, 2026, 12:00:00 AM');
  assert.equal(P.phtTime(midnight - 1), '11:59:59 PM');
  assert.equal(P.phtDate(midnight - 1), 'Wednesday, December 9, 2026');
  assert.equal(P.phtStamp(midnight), '20261210-0000PHT');
  assert.equal(P.utcIso(midnight), '2026-12-09T16:00:00Z');
});

test('PHT noon is 12:00:00 PM; the second before is 11:59:59 AM; an hour prints as one', () => {
  const noon = utc(2026, 11, 10, 4, 0, 0);
  assert.equal(P.phtTime(noon), '12:00:00 PM');
  assert.equal(P.phtTime(noon - 1), '11:59:59 AM');
  assert.equal(P.phtTime(noon + 3 * 3600 + 4 * 60 + 5), '3:04:05 PM');
  assert.equal(P.phtHour(noon + 3 * 3600), 'Dec 10, 3 PM');
  assert.equal(P.phtStamp(noon + 3 * 3600 + 4 * 60 + 5), '20261210-1504PHT');
});

test('every PHT string uses a plain space before AM and PM, never U+202F; a fractional second is fine', () => {
  for (const f of [P.phtTime, P.phtDate, P.phtDateTime, P.phtHour]) assert.doesNotMatch(f(utc(2026, 11, 10, 7, 4, 5)), /[\u202f\u00a0]/);
  assert.equal(P.phtTime(utc(2026, 11, 10, 7, 4, 5) + 0.5), '3:04:05 PM');
  assert.equal(P.utcIso(utc(2026, 11, 10, 7, 4, 5) + 0.5), '2026-12-10T07:04:05Z');
});
