'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { guardSends, DryRunError } = require('./dryrun');
const { fakeRpc } = require('../../test/helpers/fakeRpc');

test('in dry run no send method reaches the RPC', async () => {
  const inner = fakeRpc({ eth_sendRawTransaction: () => '0xhash', eth_chainId: () => '0x1863d' });
  const rpc = guardSends(inner, { dryRun: true });
  await assert.rejects(rpc.call('eth_sendRawTransaction', ['0x02']), (e) => e instanceof DryRunError);
  assert.equal(await rpc.call('eth_chainId'), '0x1863d');
  assert.deepEqual(inner.calls.map((c) => c.method), ['eth_chainId']);
  const out = await rpc.batch([{ method: 'eth_sendRawTransaction', params: ['0x02'] }, { method: 'eth_chainId', params: [] }]);
  assert.ok(out[0].error instanceof DryRunError);
  assert.equal(out[1].result, '0x1863d');
});

test('live mode passes sends through', async () => {
  const inner = fakeRpc({ eth_sendRawTransaction: () => '0xhash' });
  const rpc = guardSends(inner, { dryRun: false });
  assert.equal(await rpc.call('eth_sendRawTransaction', ['0x02']), '0xhash');
});
