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

test('the floor: the start less the budget, less the sweeps beyond the fees of a live start; fees in never move it; what is left is never below 0', () => {
  assert.equal(floorQuote(readSupport(PENDING)), null);
  assert.equal(floorQuote(readSupport(STARTED)), 900);
  assert.equal(floorQuote(readSupport({ ...STARTED, feesInQuote: 300 })), 900, 'fees raise the capital, not the floor');
  assert.equal(floorQuote(readSupport({ ...STARTED, mode: 'live', feesInQuote: 300, outQuote: 120 })), 900, 'a sweep inside the fees given is not a loss');
  assert.equal(floorQuote(readSupport({ ...STARTED, mode: 'live', feesInQuote: 100, outQuote: 120 })), 880, 'only the part of a sweep beyond the fees lowers it');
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

const live = (x) => readSupport({ ...STARTED, mode: 'live', ...x });

test('the floor and the peak basis: a sweep counts against the fees first (fix pass 1)', () => {
  // Pass-through: 300 collected and 300 swept to the owner. The wallet's own money is still 900 above the floor.
  const pass = live({ feesInQuote: 300, outQuote: 300, capitalQuote: 1000 });
  assert.equal(floorQuote(pass), 900);
  assert.equal(budgetLeftQuote(pass), 100);
  assert.equal(peakBasisQuote({ support: pass, mode: 'live', capitalQuote: 1000 }), 1000);
  // Fees kept.
  const kept = live({ feesInQuote: 300, outQuote: 0, capitalQuote: 1300 });
  assert.equal(floorQuote(kept), 900);
  assert.equal(budgetLeftQuote(kept), 400);
  assert.equal(peakBasisQuote({ support: kept, mode: 'live', capitalQuote: 1300 }), 1000);
  // A partial sweep.
  const part = live({ feesInQuote: 300, outQuote: 100, capitalQuote: 1200 });
  assert.equal(floorQuote(part), 900);
  assert.equal(budgetLeftQuote(part), 300);
  assert.equal(peakBasisQuote({ support: part, mode: 'live', capitalQuote: 1200 }), 1000);
  // A sweep with no fees: the wallet's own money left.
  const own = live({ feesInQuote: 0, outQuote: 100, capitalQuote: 900 });
  assert.equal(floorQuote(own), 800);
  assert.equal(budgetLeftQuote(own), 100);
  assert.equal(peakBasisQuote({ support: own, mode: 'live', capitalQuote: 900 }), 900);
});

test('the helpers take what readSupport returns: a raw stored document is not started', () => {
  assert.equal(supportStarted({ on: true }), false);
  assert.equal(supportStarted({ on: true, since: 'yesterday', startQuote: 1000 }), false);
  assert.equal(supportOverlay({ on: true, since: 'yesterday' }, allowed), null);
  assert.equal(supportOverlay({ on: true }, allowed), null);
  assert.equal(floorQuote({ on: true, since: 'yesterday', startQuote: 1000, budgetPct: 10 }), null);
  assert.equal(floorQuote({ on: true, since: T, startQuote: 'x', budgetPct: 10 }), null);
  assert.equal(floorQuote({ on: true, since: T, startQuote: 1000, budgetPct: 90 }), null);
});

test('budgetLeftQuote is never above the capital and never below 0', () => {
  const swept = live({ feesInQuote: 0, outQuote: 950 }); // floor 900 - 950 = -50
  assert.equal(floorQuote(swept), -50);
  assert.equal(budgetLeftQuote(swept, 40), 40, 'not above what the wallet holds');
  assert.equal(budgetLeftQuote(swept, 0), 0);
  assert.equal(budgetLeftQuote(swept, -5), 0);
});

test('readSupport: the unsound-field checks hold on a pending document too, and a negative sweep reads as off', () => {
  for (const bad of [{ budgetPct: 0 }, { budgetPct: 26 }, { budgetPct: 'x' }, { feesInQuote: -1 }, { outQuote: -1 }, { outQuote: NaN }, { fundingKeys: 'k' }]) {
    assert.equal(readSupport({ ...PENDING, ...bad }), null, JSON.stringify(bad));
  }
  assert.equal(readSupport({ ...STARTED, outQuote: -0.01 }), null);
  assert.equal(readSupport({ ...STARTED, budgetPct: 25 }).budgetPct, 25, 'the boundary is allowed');
  assert.equal(readSupport({ ...STARTED, budgetPct: 25.01 }), null);
});

test('supportOverlay is frozen; supportTable changes the rows only through trending_down', () => {
  assert.ok(Object.isFrozen(supportOverlay(readSupport(STARTED), allowed)));
  const t = supportTable({ ...STATE_TABLE, trending_down: { thresholdMult: 9, sizeMult: 9, allowBuys: false, allowSells: false } });
  assert.equal(t.manipulated, STATE_TABLE.manipulated);
  assert.equal(t.trending_down, SUPPORT_TRENDING_DOWN);
  // A table that tried to let manipulated and unknown trade: rowFor still refuses.
  const loose = supportTable({ ...STATE_TABLE, manipulated: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true }, unknown: { thresholdMult: 1, sizeMult: 1, allowBuys: true, allowSells: true } });
  assert.equal(rowFor('manipulated', loose).sizeMult, 0);
  assert.equal(rowFor('unknown', loose).sizeMult, 0);
});

test('peakBasisQuote: a paper start never takes the live basis, even on the live row', () => {
  const paperStart = readSupport({ ...STARTED, mode: 'paper', feesInQuote: 40 });
  assert.equal(peakBasisQuote({ support: paperStart, mode: 'live', capitalQuote: 1040 }), 1040);
});

test('fundingPeakDeltaQuote: the peak moves by minus the change in the net sweep beyond fees; any start but a live one moves by the amount', () => {
  const { fundingPeakDeltaQuote: delta } = require('./support');
  const live = (feesInQuote, outQuote) => ({ mode: 'live', feesInQuote, outQuote });
  assert.equal(delta(live(300, 0), -300), 0, 'a fee passing through');
  assert.equal(delta(live(0, 0), 300), 0, 'fees kept');
  assert.equal(delta(live(100, 0), -160), -60, 'a sweep beyond the fees');
  assert.equal(delta(live(0, 100), 50), 50, 'money in refilling an excess sweep');
  assert.equal(delta(live(0, 100), 250), 100, 'only the excess comes back');
  assert.equal(delta({ mode: 'paper', feesInQuote: 0, outQuote: 0 }, 40), 40);
  assert.equal(delta(null, -40), -40);
});
