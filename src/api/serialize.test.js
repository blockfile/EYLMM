'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { toJson, scrub, statusView, marketView, decisionView, tradeView, anomalyView, eventView, limitsView, intelJson, safeError } = require('./serialize');
const { shortHash } = require('../market/price');
const { liveConfig } = require('../../test/helpers/liveWorld');
const { POOL, snapshot, NOW } = require('../../test/helpers/apiSeed');

const ADDR = '0x5e5e000000000000000000000000000000005e5e';

test('toJson: bigint to string, Date to ISO, ObjectId to hex, _id dropped', () => {
  const id = new ObjectId();
  assert.deepEqual(toJson({ _id: id, a: 5n, b: new Date(0), c: [1n, { d: id }] }), { a: '5', b: '1970-01-01T00:00:00.000Z', c: ['1', { d: id.toHexString() }] });
});

test('scrub hashes every 20-byte address but leaves tx hashes alone', () => {
  const tx = `0x${'ab'.repeat(32)}`;
  assert.deepEqual(scrub({ k: `round_trip:${ADDR}:${tx}`, list: [ADDR] }), { k: `round_trip:${shortHash(ADDR)}:${tx}`, list: [shortHash(ADDR)] });
});

test('statusView: pauses in force, kill shown as operator or agent, mode from both switch halves', () => {
  const config = liveConfig({ LIVE_SWAPS_ALLOWED: 'true' });
  const state = {
    switches: { swaps: true, funding: false },
    pauses: { operator: { reason: 'checks', at: new Date(NOW), until: null }, daily_loss: { reason: 'old', at: new Date(0), until: new Date(NOW - 1) } },
    kill: { reason: 'drawdown', at: new Date(NOW), by: 'ab12cd34' },
    info: { version: '0.1.0', tradingAddress: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8', pool: POOL },
    lastTickAt: new Date(NOW - 40_000),
  };
  const s = statusView({ config, state, effectiveState: 'volatile', nowMs: NOW });
  assert.equal(s.mode, 'live');
  assert.deepEqual(s.pauses, [{ by: 'operator', reason: 'checks', until: null }]);
  assert.equal(s.paused, true);
  assert.deepEqual(s.kill, { reason: 'drawdown', at: new Date(NOW).toISOString(), by: 'operator' });
  assert.equal(s.agent.alive, false);
  assert.equal(statusView({ config, state: null, nowMs: NOW }).mode, 'paper');
});

test('marketView flags the anti-snipe window; tradeView reads a sell\'s amounts in the right decimals', () => {
  const m = marketView({ ...snapshot(0), buyFee: 50000, earlyBuyFeeUntil: Math.floor(NOW / 1000) + 60 });
  assert.equal(m.antiSnipe.active, true);
  assert.equal(m.antiSnipe.until, new Date(NOW + 60_000).toISOString());
  const pool = { ...POOL, quoteDecimals: 6 };
  const t = tradeView({ id: 1, mode: 'paper', side: 'sell', status: 'filled', amountInRaw: '2000000000000000000', amountOutRaw: '1500000', quoteRaw: '1500000', tokenRaw: '2000000000000000000', feeRaw: '3000', gasWei: '0', at: new Date(NOW) }, pool);
  assert.deepEqual([t.amountIn, t.amountOut, t.quote, t.fee], ['2.0', '1.5', '1.5', '0.003']);
});

test('item 13: Claude\'s reasons are scrubbed in marketView and decisionView: addresses hashed, URLs and long hex replaced, length capped', () => {
  const reasons = [`whale ${ADDR} keeps buying`, 'see https://evil.example/x?k=1', `0x${'ab'.repeat(40)}`, 'y'.repeat(400)];
  const want = [`whale ${shortHash(ADDR)} keeps buying`, 'see [url]', '[hex]', `${'y'.repeat(300)}...`];
  const m = marketView({ ...snapshot(0), effective: { source: 'claude', reasons, suggest: {}, intelId: 1 } });
  assert.deepEqual(m.state.reasons, want);
  const d = decisionView({ id: 1, at: new Date(NOW), mode: 'paper', outcome: 'wait', effective: { state: 'calm', source: 'claude', reasons }, checks: [] }, POOL);
  assert.deepEqual(d.effective.reasons, want);
  assert.deepEqual(marketView({ ...snapshot(0), effective: { source: 'rules', reasons: 'not a list' } }).state.reasons, []);
  // The read itself, as /api/intel and the intel event show it.
  const i = intelJson({ id: 1, at: new Date(NOW), model: 'm', trigger: 'schedule', parsed: { state: 'calm', confidence: 0.9, reasons, risk_flags: ['see https://x.example/k'], suggest: null } });
  assert.deepEqual(i.reasons, want);
  assert.deepEqual(i.risk_flags, ['see [url]']);
});

test('tradeView shows a stuck pending trade and its error, scrubbed; a normal trade is not stuck', () => {
  const base = { id: 2, mode: 'live', side: 'buy', status: 'pending', amountInRaw: '1', at: new Date(NOW) };
  const t = tradeView({ ...base, stuck: true, error: `its fill could not be read after 10 attempts: see https://rpc.example/key123 for ${ADDR}` }, POOL);
  assert.equal(t.stuck, true);
  assert.equal(t.error, `its fill could not be read after 10 attempts: see [url] for ${shortHash(ADDR)}`);
  const n = tradeView(base, POOL);
  assert.deepEqual([n.stuck, n.error], [false, null]);
});

test('tradeView shows who settled a trade the operator settled (settledBy), never the reason they gave; any other trade has settledBy null', () => {
  const base = { id: 3, mode: 'live', side: 'buy', status: 'filled', amountInRaw: '1', amountOutRaw: '2', at: new Date(NOW) };
  const t = tradeView({ ...base, settledBy: 'operator', settleReason: 'read on the explorer' }, POOL);
  assert.equal(t.settledBy, 'operator');
  assert.equal('settleReason' in t, false);
  assert.equal(tradeView(base, POOL).settledBy, null);
});

// Rehearsal E, 2026-12-08: the website links txHash to the explorer, and a live trade whose swap
// never went out was served with the hash of bytes never broadcast. resolvePendingTrades books such
// a trade notSent; it is served with no hash. Any other trade keeps its hash, notSent false.
const HASH = `0x${'9c'.repeat(32)}`;
const NEVER_SENT = {
  id: 8, mode: 'live', side: 'sell', status: 'reverted', amountInRaw: '5', amountOutRaw: '0', gasWei: '0', txHash: HASH,
  notSent: true, bookNote: 'the swap expired unsent: it never ran and cost nothing', at: new Date(NOW),
};
const hashOf = (t) => { const v = tradeView(t, POOL); return [v.txHash, v.notSent]; };

test('tradeView serves a live trade whose swap never went out with no hash, notSent; a filled, a reverted and a paper trade as before, notSent false', () => {
  const v = tradeView(NEVER_SENT, POOL);
  assert.deepEqual([v.status, v.txHash, v.notSent, v.gasWei], ['reverted', null, true, '0']);
  const { notSent: _n, bookNote: _b, ...ran } = NEVER_SENT;
  assert.deepEqual(hashOf({ ...ran, status: 'filled', amountOutRaw: '4' }), [HASH, false]);
  assert.deepEqual(hashOf(ran), [HASH, false], 'mined and reverted');
  assert.deepEqual(hashOf({ ...ran, mode: 'paper', txHash: null }), [null, false]);
});

test('tradeView fails safe: a trade stored before notSent, or one whose flag or status does not fit, is served as before, with its hash', () => {
  const { notSent: _n, ...legacy } = NEVER_SENT;
  assert.deepEqual(hashOf({ ...legacy, bookNote: 'no ledger row for the swap: it never went out' }), [HASH, false], 'stored before notSent: no note is read');
  assert.deepEqual(hashOf({ ...NEVER_SENT, notSent: 'true' }), [HASH, false]);
  assert.deepEqual(hashOf({ ...NEVER_SENT, notSent: 1 }), [HASH, false]);
  assert.deepEqual(hashOf({ ...NEVER_SENT, status: 'filled' }), [HASH, false], 'a fill ran');
  assert.deepEqual(hashOf({ ...NEVER_SENT, status: 'pending' }), [HASH, false]);
  assert.deepEqual(hashOf({ ...NEVER_SENT, mode: 'shadow' }), [HASH, false]);
});

test('limitsView never publishes a stored limit past the environment: values are re-clamped for display, missing ones filled', () => {
  const config = liveConfig({ HARD_MAX_TRADE_PCT: '6', MAX_TRADE_QUOTE: '50' });
  const { maxDrawdownPct, ...stored } = config.limits;
  const { limits } = limitsView({ config, state: { limits: { ...stored, maxTradePct: 9, maxTradeQuote: null, oppositeSideGapSec: 300 } } });
  assert.deepEqual(limits.maxTradePct, { value: 6, moreCareful: 'lower', ceiling: 6, ceilingEnv: 'HARD_MAX_TRADE_PCT' });
  assert.equal(limits.maxTradeQuote.value, 50);
  assert.equal(limits.oppositeSideGapSec.value, 600);
  assert.equal(limits.maxDrawdownPct.value, 15);
  assert.equal(limits.maxTradePct.corrupt, undefined, 'only a corrupt one says so');
});

test('limitsView shows a corrupt stored limit as corrupt, with no value: never the stored garbage, never the environment value', () => {
  const config = liveConfig();
  const { limits } = limitsView({ config, state: { limits: { ...config.limits, maxImpactBps: 'lots', minTradeGapSec: { $gt: 1 } } } });
  assert.deepEqual(limits.maxImpactBps, { value: null, corrupt: true, moreCareful: 'lower', ceiling: 200, ceilingEnv: 'HARD_MAX_IMPACT_BPS' });
  assert.deepEqual(limits.minTradeGapSec, { value: null, corrupt: true, moreCareful: 'higher', floor: 60, floorEnv: 'MIN_TRADE_GAP_SEC' });
  assert.equal(limits.maxTradePct.value, 5);
  // Stored limits that are not an object, null among them: every one is corrupt.
  for (const stored of ['garbage', null]) {
    const whole = limitsView({ config, state: { limits: stored } }).limits;
    assert.ok(Object.values(whole).every((l) => l.value === null && l.corrupt === true), String(stored));
  }
  // No state document yet (the agent has not run), or one without limits: the environment's values.
  for (const state of [null, {}]) {
    const seeded = limitsView({ config, state }).limits;
    assert.ok(Object.entries(seeded).every(([k, l]) => l.value === config.limits[k] && l.corrupt === undefined), JSON.stringify(state));
  }
});

test('anomalyView is live until it expires; eventView renders each type with its REST view', () => {
  const a = { _id: new ObjectId(), type: 'stale_data', severity: 'warn', key: 'stale_data:1', evidence: {}, at: new Date(NOW), expiresAt: new Date(NOW + 1) };
  assert.equal(anomalyView(a, NOW).live, true);
  assert.equal(anomalyView(a, NOW + 1).live, false);
  const ev = eventView({ seq: 9, type: 'anomaly', data: a }, { config: liveConfig(), pool: POOL, nowMs: NOW });
  assert.deepEqual([ev.id, ev.type, ev.data.type], [9, 'anomaly', 'stale_data']);
});

test('safeError strips a bare hostname from getaddrinfo ENOTFOUND, EAI_AGAIN and refused-connect messages', () => {
  assert.equal(safeError('getaddrinfo ENOTFOUND rpc.private-node.example'), 'getaddrinfo ENOTFOUND [host]');
  assert.equal(safeError('request failed: getaddrinfo ENOTFOUND eth-mainnet.g.alchemy.com:443 (retrying)'), 'request failed: getaddrinfo ENOTFOUND [host] (retrying)');
  assert.equal(safeError('getaddrinfo EAI_AGAIN node-7.internal'), 'getaddrinfo EAI_AGAIN [host]');
  assert.equal(safeError('connect ECONNREFUSED 10.1.2.3:8545'), 'connect ECONNREFUSED [host]');
  assert.equal(safeError('connect ETIMEDOUT node.example:8545'), 'connect ETIMEDOUT [host]');
  assert.doesNotMatch(safeError('getaddrinfo ENOTFOUND rpc.private-node.example'), /private-node/);
  assert.equal(safeError('plain reason: drawdown'), 'plain reason: drawdown');
});

test('statusView passes kill.reason and pauses[].reason through safeError', () => {
  const config = liveConfig();
  const leak = 'read failed https://node.example/v2/KEY123 getaddrinfo ENOTFOUND rpc.private-node.example';
  const state = {
    pauses: { operator: { reason: leak, at: new Date(NOW), until: null } },
    kill: { reason: leak, at: new Date(NOW), by: 'ab12cd34' },
    info: { pool: POOL },
  };
  const s = statusView({ config, state, nowMs: NOW });
  for (const text of [s.kill.reason, s.pauses[0].reason]) {
    assert.doesNotMatch(text, /KEY123|private-node|node\.example/);
    assert.match(text, /\[url\]/);
  }
});

test('the status event on the SSE stream scrubs its reason and its command', () => {
  const leak = 'rpc failed at https://node.example/v2/KEY123 getaddrinfo ENOTFOUND rpc.private-node.example';
  const ev = eventView({ seq: 3, type: 'status', data: { state: { pauses: {}, info: { pool: POOL } }, reason: leak, command: { type: 'kill', body: { reason: leak } } } }, { config: liveConfig(), pool: POOL, nowMs: NOW });
  const text = JSON.stringify(ev.data);
  assert.doesNotMatch(text, /KEY123|private-node/);
  assert.equal(ev.data.command.type, 'kill');
  assert.equal(eventView({ seq: 4, type: 'status', data: { state: { pauses: {}, info: { pool: POOL } } } }, { config: liveConfig(), pool: POOL, nowMs: NOW }).data.reason, null);
});

test('item 6.2: safeError strips the host from undici attempted address, ECONNRESET and hostname=', () => {
  for (const m of ['connect ECONNREFUSED (attempted address: node.example:443)', 'read ECONNRESET node.example:443', 'getaddrinfo failed hostname=node.example']) {
    assert.ok(!safeError(m).includes('node.example'), safeError(m));
  }
});

// L39 / M1: undici's real Connect Timeout messages (Node's bundled undici, lib/core/connect.js):
// one address, or the addresses autoSelectFamily tried, each followed by ", timeout: …ms".
test('L39: safeError strips the hosts from both real undici attempted-address forms', () => {
  const one = 'Connect Timeout Error (attempted address: node.example:443, timeout: 10000ms)';
  const many = 'Connect Timeout Error (attempted addresses: node-a.example:443, 203.0.113.7:443, timeout: 10000ms)';
  assert.equal(safeError(one), 'Connect Timeout Error (attempted address: [host])');
  assert.equal(safeError(many), 'Connect Timeout Error (attempted address: [host])');
  for (const m of [one, many, `${one}; then ${many}`]) assert.doesNotMatch(safeError(m), /node(-a)?\.example|203\.0\.113/);
});

test('item 6.5: an unknown event type carries no data', () => {
  const ev = eventView({ seq: 1, type: 'mystery', data: { secret: 'x' } }, { config: liveConfig(), pool: POOL, nowMs: NOW });
  assert.deepEqual(ev.data, {});
});

test('item 6.8: a tx hash survives safeError', () => {
  const m = `mined 0x${'ab'.repeat(32)}`;
  assert.equal(safeError(m), m);
});
