'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createReceipts } = require('./receipts');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { fakeClock } = require('../../test/helpers/clock');

test('polls in batches until each receipt appears', async () => {
  const c = fakeClock(0);
  let polls = 0;
  const rpc = fakeRpc({ eth_getTransactionReceipt: ([h]) => (h === '0xa' || polls > 3 ? { transactionHash: h, status: '0x1' } : null) });
  const origBatch = rpc.batch;
  rpc.batch = async (reqs) => { polls += 1; assert.ok(reqs.length <= 50); return origBatch(reqs); };
  const r = createReceipts({ rpc, intervalMs: 750, sleep: c.sleep, now: c.now });
  const [a, b] = await Promise.all([r.wait('0xa'), r.wait('0xb')]);
  assert.equal(a.transactionHash, '0xa');
  assert.equal(b.transactionHash, '0xb');
  assert.ok(polls >= 4);
});

test('times out with a clear error', async () => {
  const c = fakeClock(0);
  const rpc = fakeRpc({ eth_getTransactionReceipt: () => null });
  const r = createReceipts({ rpc, intervalMs: 1000, sleep: c.sleep, now: c.now });
  await assert.rejects(r.wait('0xdead', { timeoutMs: 5000 }), /no receipt for 0xdead/);
});
