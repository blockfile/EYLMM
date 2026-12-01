'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createNonces } = require('./nonces');
const { fakeRpc } = require('../../test/helpers/fakeRpc');

test('seeds from the pending count once, then tracks locally', async () => {
  const rpc = fakeRpc({ eth_getTransactionCount: ([addr, tag]) => { assert.equal(tag, 'pending'); return '0x5'; } });
  const n = createNonces({ rpc });
  const a = '0x00000000000000000000000000000000000000Aa';
  assert.equal(await n.next(a), 5);
  n.confirm(a, 5);
  assert.equal(await n.next(a), 6);
  n.set(a, 9);
  assert.equal(await n.next(a), 9);
  assert.equal(rpc.calls.length, 1);
  n.forget(a);
  assert.equal(await n.next(a), 5);
});

test('confirm never moves the nonce backwards', async () => {
  const n = createNonces({ rpc: fakeRpc({ eth_getTransactionCount: () => '0x8' }) });
  const a = '0x00000000000000000000000000000000000000bB';
  await n.next(a);
  n.confirm(a, 3);
  assert.equal(await n.next(a), 8);
});
