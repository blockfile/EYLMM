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

test('check refuses a send RPC on another chain, and sends nothing', async () => {
  const world = liveWorld({ quote: 'native' });
  const asked = [];
  const sendRpc = { url: 'https://other.example', call: async (m) => { asked.push(m); return m === 'eth_chainId' ? '0x1' : null; }, batch: async () => [] };
  await assert.rejects(runCheck({ config: liveConfig(), rpc: world.rpc, sendRpc, print: () => {} }), /MONTRA_RPC_URL answers chain 1, not 99901/);
  assert.deepEqual(asked, ['eth_chainId'], 'the send RPC is only asked its chain id');
  assert.equal(world.attempts.length, 0);
});

test('check refuses a read RPC on another chain', async () => {
  const world = liveWorld({ quote: 'native' });
  const rpc = { ...world.rpc, call: (m, p) => (m === 'eth_chainId' ? Promise.resolve('0x2105') : world.rpc.call(m, p)) };
  await assert.rejects(runCheck({ config: liveConfig({ READ_RPC_URL: 'http://read.invalid' }), rpc, sendRpc: world.rpc, print: () => {} }), /READ_RPC_URL answers chain 8453, not 99901/);
});

test('with READ_RPC_URL blank, a read RPC on another chain is named MONTRA_RPC_URL, where the reads go', async () => {
  const world = liveWorld({ quote: 'native' });
  const config = liveConfig();
  assert.equal(config.readRpcUrl, config.montraRpcUrl);
  const rpc = { ...world.rpc, call: (m, p) => (m === 'eth_chainId' ? Promise.resolve('0x2105') : world.rpc.call(m, p)) };
  await assert.rejects(runCheck({ config, rpc, sendRpc: world.rpc, print: () => {} }), /^Error: MONTRA_RPC_URL answers chain 8453, not 99901/);
});

test('check prints the send RPC by scheme and host', async () => {
  const world = liveWorld({ quote: 'native' });
  const lines = [];
  await runCheck({ config: liveConfig(), rpc: world.rpc, sendRpc: { ...world.rpc, url: 'https://u:p@send.example/KEY' }, print: (l) => lines.push(l) });
  assert.equal(lines[1], 'sends     via https://send.example, chain 99901');
  assert.doesNotMatch(lines.join('\n'), /KEY|u:p/);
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
