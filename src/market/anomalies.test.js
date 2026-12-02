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
  assert.equal(j.key, `price_jump:up:${T0 + 990}`);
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

test('round_trip: a sell then a buy by one trader fires too; the evidence names the trade by its side', () => {
  const sell = sw({ blockNumber: 100, blockTime: T0, side: 'sell' });
  const buy = sw({ blockNumber: 101, blockTime: T0 + 10 });
  const [a] = ofType(run({ recentSwaps: [sell], newSwaps: [buy] }), 'round_trip');
  assert.equal(a.key, `round_trip:${shortHash(A)}:${sell.txHash}`);
  assert.equal(a.evidence.buyTx, buy.txHash);
  assert.equal(a.evidence.sellTx, sell.txHash);
});

test('price_jump: one move seen by ticks on either side of a minute boundary is one key', () => {
  const Ts = T0 + 30; // T0 is a multiple of 60
  const before = sw({ blockNumber: 380, blockTime: T0 - 600, priceAfter: 1.0, trader: B });
  const jump = sw({ blockNumber: 399, blockTime: Ts, priceAfter: 1.1 });
  const seen = (dt) => ofType(run({ recentSwaps: [before], newSwaps: [jump], snapshot: snap({ blockTime: Ts + dt, mid: 1.1 }) }), 'price_jump');
  assert.notEqual(Math.floor((Ts + 20) / 60), Math.floor((Ts + 50) / 60));
  const [a, b] = [seen(20), seen(50)];
  assert.equal(a.length, 1);
  assert.equal(b.length, 1);
  assert.equal(a[0].key, b[0].key);
  assert.equal(a[0].key, `price_jump:up:${Ts}`);
});

test('price_jump: a move down is flagged, keyed by its later extreme', () => {
  const before = sw({ blockNumber: 380, blockTime: T0 + 900, priceAfter: 1.0, trader: B });
  const drop = sw({ blockNumber: 399, blockTime: T0 + 990, priceAfter: 0.9 });
  const [j] = ofType(run({ recentSwaps: [before], newSwaps: [drop], snapshot: snap({ mid: 0.9 }) }), 'price_jump');
  assert.equal(j.evidence.direction, 'down');
  assert.equal(j.evidence.from, 1.0);
  assert.equal(j.evidence.to, 0.9);
  assert.equal(j.key, `price_jump:down:${T0 + 990}`);
});

test('price_jump: the earlier point can be the previous snapshot', () => {
  const prev = snap({ blockNumber: 399, blockTime: T0 + 980, mid: 1.0 });
  const [j] = ofType(run({ prevSnapshot: prev, snapshot: snap({ mid: 1.1 }) }), 'price_jump');
  assert.equal(j.evidence.direction, 'up');
  assert.equal(j.evidence.from, 1.0);
  assert.equal(j.evidence.to, 1.1);
});

test('price_jump: 10% spread over more than 60 s is not a jump', () => {
  const start = sw({ blockNumber: 360, blockTime: T0 + 800, priceAfter: 1.0, trader: B });
  const middle = sw({ blockNumber: 385, blockTime: T0 + 930, priceAfter: 1.05, trader: B }); // before the window (from = T0 + 940)
  const end = sw({ blockNumber: 399, blockTime: T0 + 1000, priceAfter: 1.1 });
  assert.equal(ofType(run({ recentSwaps: [start, middle], newSwaps: [end], snapshot: snap({ mid: 1.1 }) }), 'price_jump').length, 0, 'only 4.8% inside the window');
});

test('sandwich: A, A, A with no victim does not fire, nor does an attacker who sells before the victim', () => {
  const a = (index, side) => sw({ blockNumber: 210, logIndex: index, side });
  assert.equal(ofType(run({ newSwaps: [a(1, 'buy'), a(2, 'buy'), a(3, 'sell')] }), 'sandwich').length, 0);
  const a1 = sw({ blockNumber: 211, logIndex: 1 });
  const a2 = sw({ blockNumber: 211, logIndex: 2, side: 'sell' });
  const b = sw({ blockNumber: 211, logIndex: 3, trader: B });
  assert.equal(ofType(run({ newSwaps: [a1, a2, b] }), 'sandwich').length, 0);
});

test('concentration: 5 or more trades with the top trader under 50% does not fire', () => {
  const five = [1, 2, 3, 4, 5].map((i) => sw({ blockNumber: 300 + i, blockTime: T0 + 100 * i, quote: 10 }));
  const others = [sw({ blockNumber: 390, blockTime: T0 + 950, trader: B, side: 'sell', quote: 51 })];
  assert.equal(ofType(run({ recentSwaps: five, newSwaps: others }), 'concentration').length, 0); // 50 of 101
});

test('liquidity_change: 0 before never divides by 0; 0 to 0 does not fire, 0 to something has no percentage', () => {
  const prev = snap({ blockNumber: 399, blockTime: T0 + 995, activeLiquidity: '0' });
  assert.equal(ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '0' }) }), 'liquidity_change').length, 0);
  const [l] = ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '750' }) }), 'liquidity_change');
  assert.equal(l.evidence.changePct, null);
});

test('liquidity_change leaves out own active liquidity at both snapshots (stage 3 spec §A6, review M18)', () => {
  const prev = snap({ blockNumber: 399, blockTime: T0 + 995, activeLiquidity: '1000', ownActiveLiquidity: '400' });
  assert.equal(ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '600', ownActiveLiquidity: '0' }) }), 'liquidity_change').length, 0, 'only our own band left');
  const [l] = ofType(run({ prevSnapshot: prev, snapshot: snap({ activeLiquidity: '800', ownActiveLiquidity: '400' }) }), 'liquidity_change');
  assert.deepEqual([l.evidence.from, l.evidence.to], ['600', '400'], 'others\' liquidity fell by a third');
});
