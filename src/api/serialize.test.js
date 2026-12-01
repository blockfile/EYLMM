'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ObjectId } = require('mongodb');
const { toJson, scrub, statusView, marketView, tradeView, anomalyView, eventView, limitsView } = require('./serialize');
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

test('tradeView shows a stuck pending trade and its error, scrubbed; a normal trade is not stuck', () => {
  const base = { id: 2, mode: 'live', side: 'buy', status: 'pending', amountInRaw: '1', at: new Date(NOW) };
  const t = tradeView({ ...base, stuck: true, error: `its fill could not be read after 10 attempts: see https://rpc.example/key123 for ${ADDR}` }, POOL);
  assert.equal(t.stuck, true);
  assert.equal(t.error, `its fill could not be read after 10 attempts: see [url] for ${shortHash(ADDR)}`);
  const n = tradeView(base, POOL);
  assert.deepEqual([n.stuck, n.error], [false, null]);
});

test('limitsView never publishes a stored limit past the environment: values are re-clamped for display, missing ones filled', () => {
  const config = liveConfig({ HARD_MAX_TRADE_PCT: '6', MAX_TRADE_QUOTE: '50' });
  const { maxDrawdownPct, ...stored } = config.limits;
  const { limits } = limitsView({ config, state: { limits: { ...stored, maxTradePct: 9, maxTradeQuote: null, oppositeSideGapSec: 300 } } });
  assert.deepEqual(limits.maxTradePct, { value: 6, moreCareful: 'lower', ceiling: 6, ceilingEnv: 'HARD_MAX_TRADE_PCT' });
  assert.equal(limits.maxTradeQuote.value, 50);
  assert.equal(limits.oppositeSideGapSec.value, 600);
  assert.equal(limits.maxDrawdownPct.value, 15);
});

test('anomalyView is live until it expires; eventView renders each type with its REST view', () => {
  const a = { _id: new ObjectId(), type: 'stale_data', severity: 'warn', key: 'stale_data:1', evidence: {}, at: new Date(NOW), expiresAt: new Date(NOW + 1) };
  assert.equal(anomalyView(a, NOW).live, true);
  assert.equal(anomalyView(a, NOW + 1).live, false);
  const ev = eventView({ seq: 9, type: 'anomaly', data: a }, { config: liveConfig(), pool: POOL, nowMs: NOW });
  assert.deepEqual([ev.id, ev.type, ev.data.type], [9, 'anomaly', 'stale_data']);
});
