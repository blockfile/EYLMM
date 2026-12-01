'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, getAddress } = require('ethers');
const { createSendContext } = require('./context');
const { DryRunError } = require('./dryrun');
const { buildHypeTransfer } = require('../montra/trade');
const { A, TEST_KEY, montraWorld, testConfig, testContext } = require('../../test/helpers/montra');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { fakeFetch } = require('../../test/helpers/fakeFetch');
const { fakeClock } = require('../../test/helpers/clock');

const wallet = new Wallet(TEST_KEY);

test('dryRun must be given as true or false', () => {
  const rpc = fakeRpc({});
  assert.throws(() => createSendContext({ config: testConfig(), wallet, read: rpc, sendRpc: rpc }), /needs dryRun: true or false/);
  assert.throws(() => createSendContext({ config: testConfig(), wallet, read: rpc, sendRpc: rpc, dryRun: 'false' }), /needs dryRun/);
});

test('a dry-run context refuses every send method before the network', async () => {
  const inner = fakeRpc({ eth_sendRawTransaction: () => '0xhash', eth_chainId: () => '0x1863d' });
  const ctx = createSendContext({ config: testConfig(), wallet, read: inner, sendRpc: inner, dryRun: true });
  assert.equal(ctx.dryRun, true);
  await assert.rejects(ctx.sendRpc.call('eth_sendRawTransaction', ['0x02']), (e) => e instanceof DryRunError);
  assert.equal(await ctx.sendRpc.call('eth_chainId'), '0x1863d');
  assert.deepEqual(inner.calls.map((c) => c.method), ['eth_chainId']);
});

test('reads go to READ_RPC_URL on a read-only client; sends go to MONTRA_RPC_URL', async () => {
  const config = testConfig({ MONTRA_RPC_URL: 'https://send.invalid', READ_RPC_URL: 'https://read.invalid' });
  const f = fakeFetch([(url, init) => {
    const body = JSON.parse(init.body);
    return { json: { jsonrpc: '2.0', id: body.id, result: url.includes('read') ? '0xread' : '0xsent' } };
  }]);
  const ctx = createSendContext({ config, wallet, dryRun: false, fetchImpl: f });
  assert.equal(await ctx.read.call('eth_chainId'), '0xread');
  await assert.rejects(ctx.read.call('eth_sendRawTransaction', ['0x02']), /read-only/);
  assert.equal(await ctx.sendRpc.call('eth_sendRawTransaction', ['0x02']), '0xsent');
  assert.deepEqual(f.seen.map((s) => s.url), ['https://read.invalid', 'https://send.invalid']);
});

test('addresses() loads Montra\'s registry once and caches it', async () => {
  const world = montraWorld({ wallet: wallet.address });
  const ctx = testContext({ world, wallet });
  const a = await ctx.addresses();
  const b = await ctx.addresses();
  assert.equal(a, b);
  assert.equal(a.router, getAddress(A.router));
  assert.equal(a.lens, getAddress(A.lens));
  assert.equal(world.rpc.calls.filter((c) => c.method === 'eth_call').length, 9); // 8 names + hooks(), once
});

test('a live context signs for chain 99901 with tip 0, and paces sends by SEND_GAP_MS', async () => {
  const clock = fakeClock();
  const world = montraWorld({ wallet: wallet.address, now: clock.now }); // the world stamps each send with this clock
  const ctx = testContext({ world, wallet, clock, config: testConfig({ SEND_GAP_MS: '5000' }) });
  await ctx.sender.send({ wallet, tx: { ...buildHypeTransfer({ to: A.dead, amount: 1n }), gasLimit: 21000n }, kind: 'transfer' });
  await ctx.sender.send({ wallet, tx: { ...buildHypeTransfer({ to: A.dead, amount: 2n }), gasLimit: 21000n }, kind: 'transfer' });
  const [one, two] = world.sent;
  assert.equal(one.tx.chainId, 99901n);
  assert.equal(one.tx.maxPriorityFeePerGas, 0n);
  assert.ok(two.at - one.at >= 5000, `second send ${two.at - one.at} ms after the first`);
});
