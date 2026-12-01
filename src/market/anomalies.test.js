'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detectAnomalies, RULES, SEVERITY, TTL_SEC } = require('./anomalies');
const { shortHash } = require('./price');

const T0 = 1_800_000_000;
const NOW_MS = (T0 + 1000) * 1000;
const A = `0x${'a1'.repeat(20)}`;
const B = `0x${'b2'.repeat(20)}`;
let n = 0;
const tx = () => `0x${(n += 1).toString(16).padStart(64, '0')}`;
const sw = (o) => ({ txHash: tx(), logIndex: 0, blockNumber: 100, blockTime: T0, trader: A, side: 'buy', quote: 1, token: 1000, priceAfter: 0.001, ours: false, ...o });
const snap = (o = {}) => ({ blockNumber: 400, blockTime: T0 + 1000, mid: 0.001, tick: 5, activeLiquidity: '1000', ...o });
const run = (o) => detectAnomalies({ newSwaps: [], recentSwaps: [], prevSnapshot: null, snapshot: snap(), lastGoodReadAt: new Date(NOW_MS - 5000), nowMs: NOW_MS, ...o });
const ofType = (list, type) => list.filter((a) => a.type === type);

test('the defaults are the spec section 3 ones', () => {
  assert.equal(RULES.roundTripBlocks, 3);
  assert.equal(RULES.roundTripSec, 60);
  assert.equal(RULES.priceJumpPct, 8);
  assert.equal(RULES.concentrationShare, 0.5);
  assert.equal(RULES.concentrationMinTrades, 5);
  assert.equal(RULES.liquidityChangePct, 25);
  assert.equal(RULES.staleSec, 30);
  assert.equal(SEVERITY.sandwich, 'critical');
});

test('round_trip: a buy and a sell by one trader within 3 blocks, even 100 s apart', () => {
  const buy = sw({ blockNumber: 100, blockTime: T0 });
  const sell = sw({ blockNumber: 103, blockTime: T0 + 100, side: 'sell' });
  const [a] = ofType(run({ recentSwaps: [buy], newSwaps: [sell] }), 'round_trip');
  assert.equal(a.key, `round_trip:${shortHash(A)}:${sell.txHash}`);
  assert.equal(a.severity, 'warn');
  assert.equal(a.evidence.trader, shortHash(A));
  assert.equal(a.at.getTime(), NOW_MS);
  assert.equal(a.expiresAt.getTime(), NOW_MS + TTL_SEC.round_trip * 1000);
});

test('round_trip: within 60 s even 10 blocks apart, but not at 4 blocks and 61 s', () => {
  const buy = sw({ blockNumber: 100, blockTime: T0 });
  const near = sw({ blockNumber: 110, blockTime: T0 + 60, side: 'sell' });
  assert.equal(ofType(run({ recentSwaps: [buy], newSwaps: [near] }), 'round_trip').length, 1);
  const far = sw({ blockNumber: 104, blockTime: T0 + 61, side: 'sell' });
  assert.equal(ofType(run({ recentSwaps: [buy], newSwaps: [far] }), 'round_trip').length, 0);
});

test('round_trip: one anomaly when both legs are new, and the same key on a repeat run', () => {
  const buy = sw({ blockNumber: 100 });
  const sell = sw({ blockNumber: 101, side: 'sell' });
  const first = ofType(run({ recentSwaps: [buy, sell], newSwaps: [buy, sell] }), 'round_trip');
  assert.equal(first.length, 1);
  const again = ofType(run({ recentSwaps: [buy, sell], newSwaps: [sell] }), 'round_trip');
  assert.equal(again[0].key, first[0].key);
});

test('sandwich: A buys, B swaps, A sells in one block is critical; without B it is not', () => {
  const a1 = sw({ blockNumber: 200, logIndex: 1 });
  const b = sw({ blockNumber: 200, logIndex: 2, trader: B });
  const a2 = sw({ blockNumber: 200, logIndex: 3, side: 'sell' });
  const [s] = ofType(run({ newSwaps: [a1, b, a2] }), 'sandwich');
  assert.equal(s.severity, 'critical');
  assert.equal(s.key, `sandwich:${shortHash(A)}:200:1`);
  assert.equal(s.evidence.victim, shortHash(B));
  const c1 = sw({ blockNumber: 201, logIndex: 1 });
  const c2 = sw({ blockNumber: 201, logIndex: 2, side: 'sell' });
  assert.equal(ofType(run({ newSwaps: [c1, c2] }), 'sandwich').length, 0);
});

test('price_jump: 8% inside 60 s is flagged, 7.9% is not', () => {
  const before = sw({ blockNumber: 380, blockTime: T0 + 900, priceAfter: 1.0, trader: B });
  const jump = sw({ blockNumber: 399, blockTime: T0 + 990, priceAfter: 1.08 });
  const [j] = ofType(run({ recentSwaps: [before], newSwaps: [jump], snapshot: snap({ mid: 1.08 }) }), 'price_jump');
  assert.equal(j.key, `price_jump:${Math.floor((T0 + 1000) / 60)}`);
  assert.equal(j.evidence.direction, 'up');
  const small = sw({ blockNumber: 399, blockTime: T0 + 990, priceAfter: 1.079 });
  assert.equal(ofType(run({ recentSwaps: [before], newSwaps: [small], snapshot: snap({ mid: 1.079 }) }), 'price_jump').length, 0);
});

test('concentration: one trader with half the hour volume over 5 trades; 4 trades is not enough', () => {
  const others = [sw({ blockNumber: 390, blockTime: T0 + 950, trader: B, side: 'sell', quote: 50 })];
  const five = [1, 2, 3, 4, 5].map((i) => sw({ blockNumber: 300 + i, blockTime: T0 + 100 * i, quote: 10 }));
  const [c] = ofType(run({ recentSwaps: five, newSwaps: others }), 'concentration');
  assert.equal(c.evidence.trader, shortHash(A));
  assert.equal(c.evidence.share, 0.5);
  assert.equal(c.key, `concentration:${shortHash(A)}:${Math.floor((T0 + 1000) / 3600)}`);
  const four = [1, 2, 3, 4].map((i) => sw({ blockNumber: 300 + i, blockTime: T0 + 100 * i, quote: 12.5 }));
  assert.equal(ofType(run({ recentSwaps: four, newSwaps: others }), 'concentration').length, 0);
});

test('liquidity_change: 25% with the tick unchanged is flagged; 24.9% or a moved tick is not', () => {
  const prev = snap({ blockNumber: 399, blockTime: T0 + 995, activeLiquidity: '1000' });
  const [l] = ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '750' }) }), 'liquidity_change');
  assert.equal(l.key, 'liquidity_change:400');
  assert.equal(l.evidence.from, '1000');
  assert.equal(ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '751' }) }), 'liquidity_change').length, 0);
  assert.equal(ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '500', tick: 6 }) }), 'liquidity_change').length, 0);
});

test('stale_data: 30 s without a good read is flagged, even with no snapshot; the key holds for one outage', () => {
  const last = new Date(NOW_MS - 30000);
  const [s] = run({ snapshot: null, lastGoodReadAt: last });
  assert.equal(s.type, 'stale_data');
  assert.equal(s.key, `stale_data:${last.getTime()}:${Math.floor(NOW_MS / 300000)}`);
  const later = run({ snapshot: null, lastGoodReadAt: last, nowMs: NOW_MS + 5000 });
  assert.equal(later[0].key, s.key);
  assert.equal(run({ snapshot: null, lastGoodReadAt: new Date(NOW_MS - 29999) }).length, 0);
});

test('stale_data: a new 5-minute bucket of the same outage gets a new key', () => {
  const last = new Date(NOW_MS - 30000);
  const first = run({ snapshot: null, lastGoodReadAt: last });
  const later = run({ snapshot: null, lastGoodReadAt: last, nowMs: NOW_MS + 300000 });
  assert.equal(first.length, 1);
  assert.equal(later.length, 1);
  assert.notEqual(later[0].key, first[0].key);
});

test('no full address appears in any key or evidence', () => {
  const a1 = sw({ blockNumber: 200, logIndex: 1 });
  const b = sw({ blockNumber: 200, logIndex: 2, trader: B });
  const a2 = sw({ blockNumber: 200, logIndex: 3, side: 'sell' });
  const text = JSON.stringify(run({ newSwaps: [a1, b, a2] }));
  assert.ok(!text.includes(A.slice(2)) && !text.includes(B.slice(2)));
});
