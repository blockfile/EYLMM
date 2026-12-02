'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { buildSummary, sanitize } = require('./summary');
const { shortHash } = require('../market/price');

const ADDRESS = /0x[0-9a-fA-F]{40}(?![0-9a-fA-F])/;
const T = `0x${'a1'.repeat(20)}`;
const US = `0x${'c3'.repeat(20)}`;
const poolInfo = {
  token: `0x${'7a'.repeat(20)}`, hook: `0x${'6b'.repeat(20)}`, poolId: `0x${'aa'.repeat(32)}`,
  quote: '0x0000000000000000000000000000000000000000', quoteIsNative: true, quoteSymbol: 'HYPE', tokenSymbol: 'TKN',
  addresses: { router: `0x${'c6'.repeat(20)}`, lens: `0x${'b4'.repeat(20)}` },
};
const snapshot = { at: new Date(Date.UTC(2026, 11, 1, 12)), blockNumber: 500, blockTime: 1_800_000_000, mid: 0.001, ref: 0.00102, d: -0.0196, totalFee: 10000, buyFee: 30000, earlyBuyFeeUntil: 1_800_000_600, tick: 5, activeLiquidity: '123456', depth: [{ mult: 1, buyImpactBps: 40, sellImpactBps: 35 }] };
const swaps = Array.from({ length: 25 }, (_, i) => ({ txHash: `0x${String(i).padStart(64, '0')}`, logIndex: 0, blockNumber: 400 + i, blockTime: 1_799_999_000 + i, trader: i === 24 ? US : T, side: i % 2 ? 'sell' : 'buy', quote: 1, token: 1000, priceAfter: 0.001, ours: i === 24 }));
const decisions = Array.from({ length: 7 }, (_, i) => ({ id: 70 - i, at: new Date(Date.UTC(2026, 11, 1, 11, 59 - i)), mode: 'paper', proposal: { action: 'buy', reason: 'dip', amountInRaw: '1000' }, effective: { state: 'calm' }, checks: [{ ok: false, code: 'opposite_side_gap', detail: `last sell by ${T}` }, { ok: true, code: 'paused', detail: 'ok' }], outcome: 'blocked', error: null }));
const build = (o = {}) => buildSummary({
  poolInfo, snapshot, metrics: { w5m: { trades: 3 } },
  anomalies: [{ _id: 'x', type: 'round_trip', severity: 'warn', key: 'k', evidence: { note: `seen from ${T}`, tx: swaps[0].txHash }, at: new Date(0), expiresAt: new Date(3600000) }],
  recentSwaps: swaps, portfolioView: { mode: 'paper', capitalQuote: 100, quoteRaw: 5n * 10n ** 18n, wallet: US }, decisions,
  limits: { maxTradePct: 5 }, engine: { edgeBps: 50 }, ...o,
});

test('no full address appears anywhere; traders and stray addresses become short hashes', () => {
  const s = build();
  const text = JSON.stringify(s);
  assert.ok(!ADDRESS.test(text), text.match(ADDRESS) && text.match(ADDRESS)[0]);
  assert.equal(s.swaps[0].trader, shortHash(T));
  assert.equal(s.anomalies[0].evidence.note, `seen from ${shortHash(T)}`);
  assert.equal(s.anomalies[0].evidence.tx, swaps[0].txHash, 'tx hashes are not addresses and stay');
  assert.equal(s.inventory.wallet, shortHash(US));
  assert.equal(s.anomalies[0]._id, undefined);
});

test('it keeps the last 20 swaps and the first 5 decisions', () => {
  const s = build();
  assert.equal(s.swaps.length, 20);
  assert.equal(s.swaps[0].blockNumber, 405);
  assert.equal(s.swaps[19].ours, true);
  assert.equal(s.decisions.length, 5);
  assert.deepEqual(s.decisions.map((d) => d.id), [70, 69, 68, 67, 66]);
  assert.deepEqual(s.decisions[0].blockedBy, ['opposite_side_gap']);
});

test('the market section flags an open anti-snipe window; dates and bigints are JSON-safe', () => {
  const s = build();
  assert.equal(s.market.antiSnipeOpen, true);
  assert.equal(s.market.mid, 0.001);
  assert.equal(s.pool.tokenSymbol, 'TKN');
  assert.equal(s.inventory.quoteRaw, '5000000000000000000');
  assert.equal(s.anomalies[0].at, '1970-01-01T00:00:00.000Z');
  assert.doesNotThrow(() => JSON.stringify(s));
  assert.equal(build({ snapshot: null }).market, null);
});
const TR = {
  from: Date.UTC(2026, 11, 1), to: Date.UTC(2026, 11, 1) + 48 * 3600_000,
  byState: {
    thin: { n: 4, confirmedPct: 25, meanVol: 0.0123, meanChangePct: -1.5, pnlQuote: 0.4 },
    volatile: { n: 6, confirmedPct: 66.7, meanVol: 0.02, meanChangePct: 2.1, pnlQuote: -0.2 },
    bogus: { n: 3, confirmedPct: 1, meanVol: 1, meanChangePct: 1, pnlQuote: 1 },
    calm: { n: 0, confirmedPct: 0, meanVol: 0, meanChangePct: 0, pnlQuote: 0 },
    unknown: { n: 2, confirmedPct: null, meanVol: 0, meanChangePct: 0, pnlQuote: 0 },
  },
};

test('the track record goes in as numbers only: known states in STATE_ORDER, usable rows, the window in hours', () => {
  const s = build({ trackRecord: TR });
  assert.deepEqual(s.trackRecord, {
    windowHours: 48,
    byState: {
      volatile: { n: 6, confirmedPct: 66.7, meanVol: 0.02, meanChangePct: 2.1, pnlQuote: -0.2 },
      thin: { n: 4, confirmedPct: 25, meanVol: 0.0123, meanChangePct: -1.5, pnlQuote: 0.4 },
    },
  });
  assert.deepEqual(Object.keys(s.trackRecord.byState), ['volatile', 'thin']);
  assert.ok(!ADDRESS.test(JSON.stringify(s)));
});

test('without a usable track record the summary is exactly the stage 1 summary', () => {
  const base = build();
  assert.ok(!('trackRecord' in base));
  for (const none of [null, undefined, {}, { byState: {} }, { byState: { calm: { n: 0 } } }, { byState: 'x' }]) {
    assert.deepEqual(build({ trackRecord: none }), base);
  }
  const rest = build({ trackRecord: TR });
  delete rest.trackRecord;
  assert.deepEqual(rest, base, 'the track record is the only difference');
});

test('sanitize hides an address as an object key, a padded topic and a bare 40-hex; a 64-hex hash stays', () => {
  const addr = `0x${'d4'.repeat(10)}${'E5'.repeat(10)}`;
  const hash = `0x${'ab'.repeat(32)}`;
  const out = sanitize({ [addr]: 1, topic: `0x${'0'.repeat(24)}${addr.slice(2)}`, bare: addr.slice(2), hash });
  const text = JSON.stringify(out).toLowerCase();
  assert.ok(!text.includes(addr.slice(2).toLowerCase()), text);
  assert.equal(out.hash, hash);
  assert.equal(out.topic, shortHash(addr));
  assert.equal(out.bare, shortHash(addr));
});

test('a 64-hex value with 44 leading zeros is not an address and stays; a padded address with a nonzero tail is hidden', () => {
  const word = `0x${'0'.repeat(44)}${'1f'.repeat(10)}`;
  assert.equal(sanitize({ amount: word }).amount, word);
  const padded = `0x${'0'.repeat(24)}${'0'.repeat(19)}1${'ab'.repeat(10)}`; // 19 zeros then a nonzero digit
  assert.equal(sanitize({ topic: padded }).topic, shortHash(`0x${padded.slice(26)}`));
  assert.ok(!JSON.stringify(sanitize({ topic: padded })).includes(padded.slice(26)));
});

// M6 (final review): an address inside a longer hex run (calldata, revert data) has no hex boundary
// on either side, so hideAddresses passed it. Long hex runs are cut first, as safeError does.
test('M6: a decision error carrying calldata with the trading address leaves no address hex in Claude\'s input', () => {
  const calldata = `0xa9059cbb${'0'.repeat(24)}${US.slice(2)}${'0'.repeat(48)}de0b6b3a7640000`;
  const s = build({ decisions: [{ ...decisions[0], outcome: 'error', error: `execution reverted, data ${calldata}` }] });
  const text = JSON.stringify(s).toLowerCase();
  assert.ok(!text.includes(US.slice(2).toLowerCase()), text);
  assert.match(s.decisions[0].error, /data \[hex\]/);
  // A 64-hex hash is no long run, and stays.
  assert.equal(sanitize({ tx: swaps[0].txHash }).tx, swaps[0].txHash);
});

test('Claude sees ours only on the trading address\'s swaps: an OURS_ADDRESS mark reads not ours (its prompt: ours is ELYMM\'s own trades; Task 12 review)', () => {
  const marked = [
    { ...swaps[0], ours: true, oursBy: 'ours_address' },
    { ...swaps[1], ours: true, oursBy: 'trading' },
    { ...swaps[2], ours: true },
    { ...swaps[3], ours: false },
  ];
  const s = buildSummary({ poolInfo, snapshot, metrics: null, recentSwaps: marked });
  assert.deepEqual(s.swaps.map((w) => w.ours), [false, true, true, false]);
});
