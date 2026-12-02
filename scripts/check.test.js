'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { SEND_METHODS } = require('../src/rpc/client');
const { runCheck, failureLine, handleFailure } = require('./check');
const { liveWorld, liveConfig } = require('../test/helpers/liveWorld');

const E18 = 10n ** 18n;

test('check resolves the pool, reads it, quotes a buy and a sell, reads claimable, and sends nothing', async () => {
  const world = liveWorld({ quote: 'erc20', mid: 0.002, claimable: 5n * E18 });
  const lines = [];
  const report = await runCheck({ config: liveConfig({ MIN_TRADE_QUOTE: '2' }), rpc: world.rpc, print: (l) => lines.push(l) });

  assert.equal(report.tokenSymbol, 'TKN');
  assert.equal(report.quoteSymbol, 'MONTRA');
  assert.equal(report.poolId, world.pool.poolId);
  assert.ok(Math.abs(report.mid - 0.002) < 1e-12);
  assert.equal(report.totalFeePips, 2000);
  assert.equal(report.antiSnipe, false);
  assert.equal(report.buy.in, 2);
  assert.equal(report.buy.out, Number(world.outFor('buy', 2n * E18)) / 1e18);
  assert.ok(Math.abs(report.sell.in - 1000) < 1e-9);
  assert.ok(report.sell.out > 1.99 && report.sell.out < 2);
  assert.equal(report.claimable, 5);
  assert.match(lines[0], /read-only/);
  assert.ok(lines.some((l) => /^claimable 5 MONTRA/.test(l)));
  assert.equal(world.rpc.calls.filter((c) => SEND_METHODS.has(c.method)).length, 0);
  assert.equal(world.attempts.length, 0);
});

test('item 10: check prints the RPC as its scheme and host only, never a key in its path, query or userinfo', async () => {
  const world = liveWorld({ quote: 'native' });
  const rpc = { ...world.rpc, url: 'https://user:pa55@elysium.example/v2/KEY123abc?apikey=s3cret' };
  const lines = [];
  await runCheck({ config: liveConfig(), rpc, print: (l) => lines.push(l) });
  assert.equal(lines[0], 'ELYMM check (read-only) via https://elysium.example');
  assert.doesNotMatch(lines.join('\n'), /KEY123|s3cret|pa55|user/);
});

test('check reports an anti-snipe window', async () => {
  const world = liveWorld({ quote: 'native', totalFeePips: 10000, buyFeePips: 300000 });
  const report = await runCheck({ config: liveConfig(), rpc: world.rpc, print: () => {} });
  assert.equal(report.quoteSymbol, 'HYPE');
  assert.equal(report.antiSnipe, true);
});

test('the failure line redacts an RPC URL in the error: host kept, key gone', () => {
  const line = failureLine(new Error('request to https://node.example/v2/KEY123?apikey=s3cret failed'));
  assert.equal(line, 'check failed: request to https://node.example failed');
});

test('the failure handler main uses writes the redacted line to stderr and exits 1', () => {
  const written = [];
  const exits = [];
  handleFailure(new Error('request to https://node.example/v2/KEY123 failed'), { stderr: { write: (s) => written.push(s) }, exit: (n) => exits.push(n) });
  assert.deepEqual(written, ['check failed: request to https://node.example failed\n']);
  assert.deepEqual(exits, [1]);
});
