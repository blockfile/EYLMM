'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assessManagedMarket } = require('./managedMarket');

const NOW = 1_800_000;
const DAY = 86_400;
const HOUR = 3600;
const MINUTE = 60;
const blockOf = (second) => second * 10;
const quote = (blockTime, priceAfter, side = 'buy', fields = {}) => ({ blockTime, priceAfter, side, ...fields });

function market({ now = NOW, mid, anchor = { blockTime: NOW - DAY - 60, mid: 100 }, rows = [], points = [], complete = true, coveredFromSec = anchor?.blockTime, ...opts } = {}) {
  const swaps = rows.filter((row) => row.blockTime <= now).map((row, index) => ({
    txHash: `tx${index}`, trader: 'outside', quote: 1, blockNumber: blockOf(row.blockTime), logIndex: index, ...row,
  }));
  return assessManagedMarket({
    read: { mid: mid ?? swaps.at(-1)?.priceAfter ?? anchor?.mid, blockTime: now, blockNumber: blockOf(now) + 9 },
    tape: { complete, coveredFromSec, points: [...(anchor ? [{ blockNumber: blockOf(anchor.blockTime), ...anchor }] : []), ...points], swaps },
    excluded: ['Owner'], ourAddress: 'Bot', minOutsideQuote: 0.1, ...opts,
  });
}

test('entry is inclusive at 35% and uses a settled close plus the present price', () => {
  const rows = [quote(NOW - HOUR, 65, 'sell'), quote(NOW + 4, 66)];
  const qualifying = market({ rows });
  assert.deepEqual([qualifying.high24h, qualifying.drawdownPct, qualifying.inDrawdown, qualifying.eligible], [100, 35, true, false]);
  assert.ok(qualifying.episodeId);
  const bump = market({ now: NOW + 5, rows, previous: qualifying });
  assert.deepEqual([bump.inDrawdown, bump.episodeId], [false, qualifying.episodeId]);
  const firstDrop = market({ now: NOW + 5, rows: [quote(NOW + 4, 65, 'sell')] });
  assert.equal(firstDrop.inDrawdown, false);
  assert.equal(firstDrop.buyReason, 'rapid_drop_5m');
});

test('a drawdown episode outlives a moving high and re-arms after a confirmed exit from the zone', () => {
  const rows = [quote(NOW - DAY + 4, 98, 'sell'), quote(NOW - DAY + 89, 100), quote(NOW - DAY + 125, 98, 'sell'), quote(NOW - HOUR, 62, 'sell'), quote(NOW + 121, 70), quote(NOW + 181, 62, 'sell')];
  const start = market({ rows });
  const moved = market({ now: NOW + 120, rows, previous: start });
  const confirmedRebound = market({ now: NOW + 180, rows, previous: moved });
  const next = market({ now: NOW + 240, rows, previous: confirmedRebound });
  assert.deepEqual([start.high24h, moved.high24h], [100, 98]);
  assert.equal(start.inDrawdown, true);
  assert.equal(moved.episodeId, start.episodeId);
  assert.equal(confirmedRebound.episodeId, null);
  assert.equal(next.inDrawdown, true);
  assert.notEqual(next.episodeId, start.episodeId);
  const skippedRebound = market({ now: NOW + 240, rows, previous: moved });
  assert.notEqual(skippedRebound.episodeId, start.episodeId);
});

test('an ordered close ignores an intraminute wick and snapshots confirm the end of their block', () => {
  const sec = NOW - 2 * HOUR;
  const rows = [quote(sec, 95, 'sell', { logIndex: 7 }), quote(sec, 250, 'buy', { logIndex: 5 }), quote(NOW - HOUR, 65, 'sell')];
  const sample = market({ rows, points: [{ blockTime: sec, blockNumber: blockOf(sec), mid: 95 }] });
  assert.equal(sample.high24h, 100);
  assert.equal(sample.inDrawdown, true);
  const wrong = market({ rows, points: [{ blockTime: sec, blockNumber: blockOf(sec), mid: 250 }] });
  assert.equal(wrong.buyReason, 'market_history_unavailable');
});

test('history requires coverage, a verified anchor and complete, consistent swaps', () => {
  const rows = [quote(NOW - 30 * MINUTE, 60, 'sell')];
  for (const opts of [
    { complete: false },
    { coveredFromSec: NOW - HOUR },
    { coveredFromSec: NOW - DAY },
    { coveredFromSec: null },
    { anchor: null, coveredFromSec: NOW - DAY },
    { mid: 70 },
    { rows: [quote(NOW - HOUR, 60, 'sell', { trader: null })] },
  ]) {
    const state = market({ rows, ...opts });
    assert.deepEqual([state.eligible, state.high24h, state.buyReason, state.sellReason], [false, null, 'market_history_unavailable', 'market_history_unavailable']);
  }
  const quiet = market();
  assert.equal(quiet.high24h, 100);
  assert.equal(quiet.recovery.higherLow, false);
  assert.equal(quiet.recovery.pressureEased, false);
  assert.equal(quiet.sellReason, 'no_outside_buying');
});

test('rapid selling pauses both sides during the open minute at both trigger levels', () => {
  const now = NOW + 10;
  const fast = market({ now, rows: [quote(now - 1, 95, 'sell')] });
  const slower = market({ now, rows: [quote(now - 550, 94, 'sell'), quote(now - 1, 90, 'sell')] });
  assert.deepEqual([fast.buyReason, fast.sellReason], ['rapid_drop_5m', 'rapid_drop_5m']);
  assert.deepEqual([slower.buyReason, slower.sellReason], ['rapid_drop_15m', 'rapid_drop_15m']);
});

test('a rapid fall and bounce between reads still pauses buying and selling', () => {
  const before = market();
  const current = market({ now: NOW + 30, previous: before, rows: [quote(NOW + 10, 94, 'sell'), quote(NOW + 20, 100)] });
  assert.equal(current.drawdownPct, 0);
  assert.deepEqual([current.buyReason, current.sellReason], ['rapid_drop_5m', 'rapid_drop_5m']);
});

function comeback(trader = 'real-buyer') {
  return [quote(NOW - 2 * HOUR, 60, 'sell'), quote(NOW - 31 * MINUTE, 61.8, 'buy', { trader, quote: 3 }), quote(NOW - 7 * MINUTE, 61.8, 'buy', { quote: 2 }), quote(NOW - 6 * MINUTE, 61.8, 'sell', { quote: 1 })];
}

test('a persisted stop waits for a confirmed higher low and fifteen closes 3% above the prior low', () => {
  const rows = comeback();
  const stopped = market({ now: NOW - 50 * MINUTE, rows, moduleBMode: { mode: 'sell_off' } });
  assert.deepEqual([stopped.buyReason, stopped.sellReason], ['module_b_sell_off', 'module_b_sell_off']);
  const incomplete = market({ now: NOW - 2 * MINUTE, rows, complete: false, previous: JSON.parse(JSON.stringify(stopped)) });
  assert.equal(incomplete.buyReason, 'market_history_unavailable');
  const recovered = market({ rows, previous: incomplete });
  assert.equal(recovered.recovery.higherLow, true);
  assert.equal(recovered.recovery.sustainedLift, true);
  assert.equal(recovered.recovery.recovered, true);
  assert.equal(recovered.eligible, true);
  assert.deepEqual([recovered.buyPaused, recovered.sellPaused, recovered.exitFlowQuote], [false, false, 4]);
});

test('own, owner, and known counter-trader buys cannot establish recovery or contribute exit flow', () => {
  for (const trader of ['BOT', 'oWNER', 'counter']) {
    const state = market({ rows: comeback(trader), counters: new Set(['Counter']) });
    assert.equal(state.recovery.higherLow, false);
    assert.equal(state.recovery.sustainedLift, false);
    assert.equal(state.recovery.severeDayRecovery, false);
    assert.equal(state.recovery.recovered, false);
    assert.equal(state.exitFlowQuote, 1);
    assert.equal(state.lastOutsideBuySec, NOW - 7 * MINUTE);
  }
});

test('a lower intraminute low defeats recovery even when all fifteen closes hold', () => {
  const rows = [...comeback(), quote(NOW - 180, 59.8, 'sell'), quote(NOW - 178, 61.8, 'buy')];
  const state = market({ rows });
  assert.equal(state.recovery.higherLow, false);
  assert.equal(state.recovery.sustainedLift, true);
  assert.equal(state.eligible, false);
});

test('a severe day requires a positive outside hour with buy volume at least matching sell volume', () => {
  const rows = comeback();
  const buyLight = rows.map((s, i) => i === 3 ? { ...s, quote: 6 } : s);
  const state = market({ rows: buyLight });
  assert.equal(state.recovery.severeDay, true);
  assert.equal(state.recovery.pressureEased, true);
  assert.equal(state.recovery.severeDayRecovery, false);
  assert.equal(state.sellReason, 'outside_sell_pressure');
});

test('the sandwich holds to its fixed expiry and pre-stop candles cannot clear it', () => {
  const until = NOW + MINUTE;
  const anomaly = { type: 'sandwich', expiresAt: new Date(until * 1000) };
  const rows = comeback();
  const start = market({ rows, anomalies: [anomaly] });
  assert.equal(start.recovery.recovered, true);
  assert.equal(start.eligible, false);
  assert.equal(start.buyReason, 'sandwich');
  const beforeExpiry = market({ now: NOW + 59, rows, previous: JSON.parse(JSON.stringify(start)) });
  const afterExpiry = market({ now: until, rows, previous: beforeExpiry });
  assert.equal(beforeExpiry.buyReason, 'sandwich');
  assert.equal(afterExpiry.buyReason, 'awaiting_recovery');
  assert.equal(afterExpiry.sandwichUntilSec, until);
});

test('counter evidence needs distinct outside transactions and distinct own fills', () => {
  const ownTrades = [NOW - 280, NOW - 250, NOW - 220].map((time) => ({ time, side: 'buy' }));
  const reactions = ownTrades.map((t) => quote(t.time + 5, 100, 'sell', { trader: 'counter', quote: 2 }));
  const oneTx = market({ rows: reactions.map((s) => ({ ...s, txHash: 'one', blockTime: NOW - 200 })), ownTrades });
  assert.equal(oneTx.buyPaused, false);
  const repeated = market({ rows: reactions, ownTrades });
  assert.equal(repeated.buyReason, 'repeated_counter_flow');
  assert.equal(repeated.counterUntilSec, reactions.at(-1).blockTime + HOUR);
  assert.equal(repeated.lastOutsideSec, null);
});

test('scalper anomalies require independent meaningful buys and sells by the same trader', () => {
  const rows = [
    quote(NOW - 350, 100, 'buy', { txHash: 'buy1', trader: 'scalper' }),
    quote(NOW - 340, 100, 'sell', { txHash: 'sell1', trader: 'scalper' }),
    quote(NOW - 250, 100, 'buy', { txHash: 'buy2', trader: 'scalper' }),
    quote(NOW - 240, 100, 'sell', { txHash: 'sell2', trader: 'scalper' }),
  ];
  const anomaly = (buyTx, sellTx) => ({ type: 'round_trip', evidence: { buyTx, sellTx }, expiresAt: new Date((NOW + HOUR) * 1000) });
  const repeatedSell = market({ rows, anomalies: [anomaly('buy1', 'sell1'), anomaly('buy2', 'sell1')] });
  assert.equal(repeatedSell.buyPaused, false);
  const repeated = market({ rows, anomalies: [anomaly('buy1', 'sell1'), anomaly('buy2', 'sell2')] });
  assert.equal(repeated.buyReason, 'repeated_counter_flow');
  assert.equal(repeated.lastOutsideSec, null);
});

test('anonymous self, owner, and dust flow cannot qualify a profit exit', () => {
  const rows = [quote(NOW - 40, 100, 'buy', { trader: 'owner', quote: 99 }), quote(NOW - 30, 100, 'buy', { ours: true, quote: 99 }), quote(NOW - 20, 100, 'buy', { quote: 0.01 }), quote(NOW - 10, 100, 'buy')];
  const state = market({ rows });
  assert.equal(state.lastOutsideBuySec, NOW - 10);
  assert.equal(state.exitFlowQuote, 0);
  assert.equal(state.sellReason, 'no_outside_buying');
  const withDemand = market({ rows: [...rows, quote(NOW - 1, 100, 'buy', { trader: 'another' })] });
  assert.equal(withDemand.exitFlowQuote, 2);
  assert.equal(withDemand.sellPaused, false);
});
