'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  readSupport, supportStarted, floorQuote, budgetLeftQuote, supportOverlay, supportTable, peakBasisQuote, OFF_REASONS, SUPPORT_TRENDING_DOWN,
} = require('./support');
const { STATE_TABLE, rowFor } = require('./states');
const { loadConfig } = require('../config');

const BASE_ENV = { MONGODB_URI: 'mongodb://127.0.0.1:27017', TOKEN: '0x7a11000000000000000000000000000000007a11', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1' };
const allowed = loadConfig({ ...BASE_ENV, SUPPORT_MODE_ALLOWED: 'true' });
const T = new Date('2026-12-01T12:00:00Z');
const PENDING = {
  on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
  by: 'ab12cd34', at: T, offAt: null, offReason: null, fundingKeys: [],
};
const STARTED = { ...PENDING, since: T, startQuote: 1000, capitalQuote: 1000, mode: 'paper' };

test('readSupport: none is null; a pending and a started support read as stored, without the funding keys', () => {
  for (const x of [undefined, null, 'on', [], {}, { on: 'yes' }]) assert.equal(readSupport(x), null);
  assert.deepEqual(readSupport(PENDING), {
    on: true, since: null, startQuote: null, budgetPct: 10, feesInQuote: 0, outQuote: 0, capitalQuote: null, mode: null,
    by: 'ab12cd34', at: T, offAt: null, offReason: null,
  });
  assert.equal(readSupport(STARTED).startQuote, 1000);
  assert.equal(supportStarted(readSupport(PENDING)), false);
  assert.equal(supportStarted(readSupport(STARTED)), true);
  assert.equal(supportStarted(null), false);
});

test('readSupport: an on support with a field the floor or the overlay needs unsound reads as null (off, support spec 10)', () => {
  for (const bad of [
    { budgetPct: 0 }, { budgetPct: 26 }, { budgetPct: '10' }, { feesInQuote: -1 }, { outQuote: NaN }, { since: 'yesterday' },
    { startQuote: 0 }, { startQuote: null }, { mode: 'shadow' }, { mode: null }, { fundingKeys: 'k' },
  ]) assert.equal(readSupport({ ...STARTED, ...bad }), null, JSON.stringify(bad));
  assert.equal(readSupport({ ...PENDING, startQuote: 500 }), null, 'a start without its time');
});

test('readSupport: an off support is kept for the status, each unsound field as null', () => {
  const off = readSupport({ ...STARTED, on: false, offAt: T, offReason: 'budget_spent', budgetPct: 'x', startQuote: -5 });
  assert.deepEqual([off.on, off.offReason, off.offAt, off.budgetPct, off.startQuote, off.since], [false, 'budget_spent', T, null, null, T]);
  assert.equal(readSupport({ ...STARTED, on: false, offReason: 'bored' }).offReason, null);
  assert.deepEqual([...OFF_REASONS], ['operator', 'budget_spent', 'kill', 'mode_changed', 'not_allowed']);
});

test('the floor: the start less the budget, less the sweeps of a live start; fees in never move it; what is left is never below 0', () => {
  assert.equal(floorQuote(readSupport(PENDING)), null);
  assert.equal(floorQuote(readSupport(STARTED)), 900);
  assert.equal(floorQuote(readSupport({ ...STARTED, feesInQuote: 300 })), 900, 'fees raise the capital, not the floor');
  assert.equal(floorQuote(readSupport({ ...STARTED, mode: 'live', feesInQuote: 300, outQuote: 120 })), 780);
  assert.equal(floorQuote(readSupport({ ...STARTED, outQuote: 120 })), 900, 'on paper, the live wallet\'s sweeps are not the paper row\'s');
  const s = readSupport({ ...STARTED, capitalQuote: 950 });
  assert.equal(budgetLeftQuote(s), 50);
  assert.equal(budgetLeftQuote(s, 1200), 300);
  assert.equal(budgetLeftQuote(s, 850), 0);
  assert.equal(budgetLeftQuote(s, NaN), null);
  assert.equal(budgetLeftQuote(readSupport(PENDING), 1000), null);
  assert.equal(floorQuote(null), null);
  assert.equal(budgetLeftQuote(null), null);
});

test('supportOverlay: the deployment\'s settings while on, started and allowed; null otherwise', () => {
  assert.deepEqual({ ...supportOverlay(readSupport(STARTED), allowed) }, { bandFeeMult: 1, edgeBps: 10, sellMult: 1.5, targetTokenPct: 60, frontrunPct: 80 });
  const tuned = loadConfig({ ...BASE_ENV, SUPPORT_MODE_ALLOWED: 'true', SUPPORT_EDGE_BPS: '25', SUPPORT_SELL_MULT: '2' });
  const o = supportOverlay(readSupport(STARTED), tuned);
  assert.deepEqual([o.edgeBps, o.sellMult], [25, 2]);
  assert.equal(supportOverlay(readSupport(PENDING), allowed), null, 'not started yet');
  assert.equal(supportOverlay(readSupport({ ...STARTED, on: false }), allowed), null);
  assert.equal(supportOverlay(null, allowed), null);
  assert.equal(supportOverlay(readSupport(STARTED), loadConfig(BASE_ENV)), null, 'without the deployment key');
});

test('supportTable: the version\'s rows, with trending_down buying on 1.5x the band at half size; manipulated and unknown never trade', () => {
  const custom = { ...STATE_TABLE, calm: Object.freeze({ thresholdMult: 1.2, sizeMult: 0.8, allowBuys: true, allowSells: true }) };
  const t = supportTable(custom);
  assert.deepEqual({ ...t.trending_down }, { thresholdMult: 1.5, sizeMult: 0.5, allowBuys: true, allowSells: true });
  assert.equal(t.trending_down, SUPPORT_TRENDING_DOWN);
  assert.equal(t.calm, custom.calm, 'the other rows are the version\'s');
  assert.equal(supportTable(null).volatile, STATE_TABLE.volatile, 'no table: stage 1\'s');
  assert.equal(rowFor('manipulated', t).sizeMult, 0);
  assert.equal(rowFor('unknown', t).sizeMult, 0);
  assert.equal(supportTable('bad'), 'bad', 'a table that is not an object stays as it is: rowFor reads it as unknown');
  assert.equal(STATE_TABLE.trending_down.allowBuys, false, 'stage 1\'s table is not changed');
});

test('peakBasisQuote: the capital less the fees it was given, only while support mode is on for the live row', () => {
  const live = readSupport({ ...STARTED, mode: 'live', feesInQuote: 40 });
  assert.equal(peakBasisQuote({ support: live, mode: 'live', capitalQuote: 1040 }), 1000);
  assert.equal(peakBasisQuote({ support: live, mode: 'paper', capitalQuote: 1040 }), 1040);
  assert.equal(peakBasisQuote({ support: readSupport({ ...STARTED, feesInQuote: 40 }), mode: 'paper', capitalQuote: 1040 }), 1040);
  assert.equal(peakBasisQuote({ support: readSupport({ ...STARTED, mode: 'live', feesInQuote: 40, on: false }), mode: 'live', capitalQuote: 1040 }), 1040);
  assert.equal(peakBasisQuote({ support: null, mode: 'live', capitalQuote: 1040 }), 1040);
  assert.ok(Number.isNaN(peakBasisQuote({ support: live, mode: 'live', capitalQuote: NaN })));
});
