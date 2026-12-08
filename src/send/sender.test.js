'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { Wallet, Transaction, keccak256 } = require('ethers');
const { createSender, SendError } = require('./sender');
const { createNonces } = require('./nonces');
const { RpcError } = require('../rpc/client');
const { fakeRpc } = require('../../test/helpers/fakeRpc');
const { fakeClock } = require('../../test/helpers/clock');

const KEY = '0x' + '11'.repeat(32);
const TO = '0x00000000000000000000000000000000000000c0';

function setup({ sendHandler, receipt = { status: '0x1' }, dryRun = false, count = '0x0', lookup, scheduler, receipts } = {}) {
  const c = fakeClock(0);
  const sent = [];
  const sleeps = [];
  const rpc = fakeRpc({
    eth_getBlockByNumber: () => ({ baseFeePerGas: '0x1dcd6500' }),
    eth_getTransactionCount: () => (typeof count === 'function' ? count() : count),
    eth_sendRawTransaction: (params) => { sent.push(params[0]); return sendHandler ? sendHandler(params[0], sent.length) : keccak256(params[0]); },
    eth_getTransactionReceipt: ([h]) => (lookup ? lookup(h) : { transactionHash: h, ...receipt }),
  });
  const sl = scheduler || { acquire: async () => {} };
  const rc = receipts || {
    wait: async (h) => {
      const r = lookup ? lookup(h) : { transactionHash: h, ...receipt };
      if (!r) throw new Error(`no receipt for ${h} after waiting`);
      return r;
    },
  };
  const sleep = async (ms) => { sleeps.push(ms); return c.sleep(ms); };
  const nonces = createNonces({ rpc });
  const sender = createSender({ rpc, scheduler: sl, receipts: rc, nonces, dryRun, sleep });
  return { sender, sent, sleeps, rpc, nonces, clock: c, wallet: new Wallet(KEY) };
}

const refuse = (data, code = -32005) => new RpcError({ code, data });

test('signs a complete type-2 transaction with tip 0 and persists before sending', async () => {
  const { sender, sent, wallet } = setup();
  const records = [];
  const out = await sender.send({ wallet, tx: { to: TO, value: 5n, gasLimit: 21000n }, kind: 'transfer', persist: async (r) => records.push(r) });
  const tx = Transaction.from(sent[0]);
  assert.equal(tx.type, 2);
  assert.equal(tx.chainId, 99901n);
  assert.equal(tx.maxPriorityFeePerGas, 0n);
  assert.equal(tx.maxFeePerGas, 1_000_000_000n);
  assert.equal(tx.gasLimit, 21000n);
  assert.equal(tx.nonce, 0);
  assert.equal(tx.from, wallet.address);
  assert.deepEqual(records.map((r) => r.status), ['signed', 'sent', 'mined']);
  assert.equal(records[0].raw, sent[0]);
  assert.equal(out.hash, keccak256(sent[0]));
});

test('dry run signs and returns without broadcasting', async () => {
  const { sender, sent, wallet } = setup({ dryRun: true });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(out.dryRun, true);
  assert.equal(sent.length, 0);
});

test('dry run returns right after signing: no scheduler slot, no send, signed persisted', async () => {
  let slots = 0;
  const { sender, rpc, wallet } = setup({ dryRun: true, scheduler: { acquire: async () => { slots += 1; } } });
  const records = [];
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n }, persist: async (r) => records.push(r) });
  assert.equal(slots, 0);
  assert.equal(rpc.calls.filter((c) => c.method === 'eth_sendRawTransaction').length, 0);
  assert.equal(records.length, 1);
  assert.equal(records[0].status, 'signed');
  assert.equal(records[0].dryRun, true);
  assert.equal(records[0].hash, out.hash);
  assert.equal(records[0].nonce, out.nonce);
  assert.ok(!('raw' in records[0]), 'a dry-run record must not hold broadcastable bytes');
  assert.ok(out.raw);
});

test('a wait refusal resends the identical bytes after retryAfter', async () => {
  const { sender, sent, wallet, clock } = setup({ sendHandler: (raw, n) => { if (n === 1) throw refuse({ montra: 'busy', retryAfter: 4 }); return keccak256(raw); } });
  await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.ok(clock.now() >= 4000);
});

test('a negative retryAfter sleeps 1 s', async () => {
  const { sender, sent, sleeps, wallet } = setup({ sendHandler: (raw, n) => { if (n === 1) throw refuse({ montra: 'busy', retryAfter: -1 }); return keccak256(raw); } });
  await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.deepEqual(sleeps, [1000]);
  assert.equal(sent.length, 2);
});

test('a huge retryAfter sleeps 120 s', async () => {
  const { sender, sleeps, wallet } = setup({ sendHandler: (raw, n) => { if (n === 1) throw refuse({ montra: 'busy', retryAfter: 100000 }); return keccak256(raw); } });
  await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.deepEqual(sleeps, [120000]);
});

// A node where only the bytes it took have a receipt: `refusal(n)` for the nth send, or null to take it.
function takenOnly(refusal) {
  const taken = new Set();
  return {
    lookup: (h) => (taken.has(h) ? { transactionHash: h, status: '0x1' } : null),
    sendHandler: (raw, n) => {
      const err = refusal(n);
      if (err) throw err;
      taken.add(keccak256(raw));
      return keccak256(raw);
    },
  };
}

test('nonce-low re-signs at next', async () => {
  // The refused bytes have no receipt: the check a higher next nonce makes first finds nothing.
  const { sender, sent, wallet } = setup(takenOnly((n) => (n === 1 ? refuse({ montra: 'nonce-low', next: 7 }) : null)));
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(Transaction.from(sent[1]).nonce, 7);
  assert.equal(out.nonce, 7);
});

test('fee-low re-signs at the same nonce with the needed cap', async () => {
  const { sender, sent, wallet } = setup({ sendHandler: (raw, n) => { if (n === 1) throw refuse({ montra: 'fee-low', need: '0x77359400' }); return keccak256(raw); } });
  await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  const [a, b] = sent.map((r) => Transaction.from(r));
  assert.equal(a.nonce, b.nonce);
  assert.equal(b.maxFeePerGas, 2_000_000_000n);
});

test('not-posted reconciles first: landed means no resend', async () => {
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'not-posted' }); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n }, reconcile: async () => 'landed' });
  assert.equal(sent.length, 1);
  assert.ok(out.receipt);
});

test('a timeout may have broadcast: the receipt is checked and the tx is not resent', async () => {
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw new Error('timeout'); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 1);
  assert.ok(out.receipt);
  assert.equal(out.hash, keccak256(sent[0]));
});

test('a timeout with no receipt resends the identical bytes', async () => {
  const s = setup({ lookup: () => (s.sent.length >= 2 ? { status: '0x1' } : null), sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); return keccak256(raw); } });
  const { sender, sent, wallet } = s;
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
  assert.ok(out.receipt);
});

test('a timeout uses the reconcile callback when given, and absent means resend', async () => {
  let asked = 0;
  const s = setup({ lookup: () => (s.sent.length >= 2 ? { status: '0x1' } : null), sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); return keccak256(raw); } });
  const { sender, sent, wallet } = s;
  await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n }, reconcile: async () => { asked += 1; return 'absent'; } });
  assert.equal(asked, 1);
  assert.equal(sent.length, 2);
  assert.equal(sent[0], sent[1]);
});

test('nonce-low after a maybe-sent timeout finds the earlier tx landed and does not re-sign', async () => {
  const s = setup({
    lookup: (h) => (s.sent.length >= 2 ? { transactionHash: h, status: '0x1' } : null),
    sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw refuse({ montra: 'nonce-low', next: 1 }); },
  });
  const out = await s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[0], s.sent[1]);
  assert.equal(out.nonce, 0);
  assert.equal(out.hash, keccak256(s.sent[0]));
  assert.ok(out.receipt);
});

test('P3: a lagging read node (null receipts) never leads to a second distinct transaction', async () => {
  let reads = 0;
  const s = setup({
    lookup: (h) => { reads += 1; return reads <= 2 ? null : { transactionHash: h, status: '0x1' }; },
    sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw refuse({ montra: 'nonce-low', next: 1 }); },
  });
  const out = await s.sender.send({ wallet: s.wallet, tx: { to: TO, value: 5n, gasLimit: 21000n } });
  assert.equal(new Set(s.sent).size, 1);
  assert.equal(out.hash, keccak256(s.sent[0]));
  assert.equal(out.nonce, 0);
});

test('P3b: nonce-low after a maybe-sent attempt with no receipt in the bounded wait is unconfirmed, never re-signed', async () => {
  const s = setup({ lookup: () => null, sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw refuse({ montra: 'nonce-low', next: 1 }); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'unconfirmed' && e.hash === keccak256(s.sent[0]) && e.nonce === 0);
  assert.equal(new Set(s.sent).size, 1);
});

test('P9: reconcile says absent but a tried hash has a (reverted) receipt: finish on it, no re-sign', async () => {
  const s = setup({
    lookup: (h) => (s.sent.length >= 1 ? { transactionHash: h, status: '0x0' } : null),
    sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw refuse({ montra: 'nonce-low', next: 1 }); },
  });
  const records = [];
  await assert.rejects(
    s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n }, reconcile: async () => 'absent', persist: async (r) => records.push(r) }),
    (e) => e.action === 'reverted' && e.hash === keccak256(s.sent[0]),
  );
  assert.equal(s.sent.length, 1);
  assert.equal(records.at(-1).status, 'reverted');
  assert.equal(records.at(-1).raw, s.sent[0]);
});

function waitAfter(n, ok = (h) => ({ transactionHash: h, status: '0x1' })) {
  let calls = 0;
  return { wait: async (h) => { calls += 1; if (calls <= n) throw new Error(`no receipt for ${h} after waiting`); return ok(h); } };
}

test('P1: nonce-pending after a maybe-sent attempt is on its way: the bounded wait finishes it', async () => {
  const s = setup({
    lookup: () => null,
    receipts: waitAfter(1),
    sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw refuse({ montra: 'nonce-pending' }, -32000); },
  });
  const out = await s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(s.sent.length, 2);
  assert.equal(s.sent[0], s.sent[1]);
  assert.equal(out.hash, keccak256(s.sent[0]));
  assert.ok(out.receipt);
});

test('P1b: nonce-pending and no receipt in the bounded wait is unconfirmed with the hash, and the tracker moves on', async () => {
  const s = setup({
    lookup: () => null,
    receipts: waitAfter(Infinity),
    sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw refuse({ montra: 'nonce-pending' }, -32000); },
  });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'unconfirmed' && e.hash === keccak256(s.sent[0]));
  assert.equal(await s.nonces.next(s.wallet.address), 1);
});

test('nonce-pending on a first send (not ours) is still never-resend', async () => {
  const s = setup({ lookup: () => null, sendHandler: () => { throw refuse({ montra: 'nonce-pending' }, -32000); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e.action === 'never-resend');
  assert.equal(s.sent.length, 1);
});

async function signedRaw(w) {
  return w.signTransaction({ type: 2, chainId: 99901, nonce: 3, to: TO, gasLimit: 21000n, maxFeePerGas: 1n, maxPriorityFeePerGas: 0n, value: 0n });
}

test('P2: resend() hitting nonce-pending waits for the receipt and finishes', async () => {
  const w = new Wallet(KEY);
  const raw = await signedRaw(w);
  const s = setup({ lookup: () => null, receipts: waitAfter(0), sendHandler: () => { throw refuse({ montra: 'nonce-pending' }, -32000); } });
  const out = await s.sender.resend({ address: w.address, raw, hash: keccak256(raw), nonce: 3 });
  assert.equal(s.sent.length, 1);
  assert.equal(out.hash, keccak256(raw));
  assert.ok(out.receipt);
});

test('P2b: resend() hitting nonce-pending with no receipt is unconfirmed', async () => {
  const w = new Wallet(KEY);
  const raw = await signedRaw(w);
  const s = setup({ lookup: () => null, receipts: waitAfter(Infinity), sendHandler: () => { throw refuse({ montra: 'nonce-pending' }, -32000); } });
  await assert.rejects(s.sender.resend({ address: w.address, raw, hash: keccak256(raw), nonce: 3 }), (e) => e.action === 'unconfirmed' && e.hash === keccak256(raw) && e.nonce === 3);
});

test('exhaustion after a maybe-sent attempt is unconfirmed, not exhausted', async () => {
  const s = setup({ lookup: () => null, sendHandler: () => { throw new Error('timeout'); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e.action === 'unconfirmed' && !!e.hash);
  assert.equal(s.sent.length, 8);
});

test('a receipt timeout inside finish is an unconfirmed SendError carrying the hash', async () => {
  const s = setup({ receipts: waitAfter(Infinity) });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'unconfirmed' && e.hash === keccak256(s.sent[0]) && e.nonce === 0);
  assert.equal(s.sent.length, 1);
});

test('R2-1: receipt reads that throw after a maybe-sent attempt count as not found; the bounded wait finishes it', async () => {
  const s = setup({
    lookup: () => { throw new Error('fetch failed'); },
    receipts: waitAfter(0),
    sendHandler: () => { throw new Error('timeout'); },
  });
  const out = await s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(s.sent.length, 1);
  assert.equal(out.hash, keccak256(s.sent[0]));
  assert.ok(out.receipt);
});

test('R2-2: failing reads and no receipt in the wait is unconfirmed with hash and nonce, tracker advanced', async () => {
  const s = setup({
    lookup: () => { throw new Error('fetch failed'); },
    receipts: waitAfter(Infinity),
    sendHandler: () => { throw new Error('timeout'); },
  });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'unconfirmed' && e.hash === keccak256(s.sent[0]) && e.nonce === 0);
  assert.equal(new Set(s.sent).size, 1);
  assert.equal(await s.nonces.next(s.wallet.address), 1);
});

test('R2-3: a throwing reconcile after a maybe-sent attempt is unconfirmed, not a plain Error', async () => {
  const s = setup({ lookup: () => null, receipts: waitAfter(Infinity), sendHandler: () => { throw new Error('timeout'); } });
  await assert.rejects(
    s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n }, reconcile: async () => { throw new Error('db down'); } }),
    (e) => e instanceof SendError && e.action === 'unconfirmed' && e.hash === keccak256(s.sent[0]) && e.nonce === 0,
  );
  assert.equal(await s.nonces.next(s.wallet.address), 1);
});

test('persist sequence after a re-sign is signed, signed, sent, mined', async () => {
  const s = setup({ sendHandler: (raw, n) => { if (n === 1) throw refuse({ montra: 'fee-low', need: '0x77359400' }); return keccak256(raw); } });
  const records = [];
  await s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n }, persist: async (r) => records.push(r) });
  assert.deepEqual(records.map((r) => r.status), ['signed', 'signed', 'sent', 'mined']);
  assert.notEqual(records[0].raw, records[1].raw);
});

test('a receipt-wait failure is not treated as a refusal and nothing is resent', async () => {
  const { sender, sent, wallet } = setup({ receipts: { wait: async () => { throw new Error('no receipt for 0x after waiting'); } } });
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e.action === 'unconfirmed' && !!e.hash);
  assert.equal(sent.length, 1);
});

test('each attempt acquires its own slot immediately before sending', async () => {
  const events = [];
  const scheduler = { acquire: async () => { events.push('slot'); } };
  const { sender, wallet } = setup({ scheduler, sendHandler: (raw, n) => { events.push('send'); if (n === 1) throw refuse({ montra: 'busy', retryAfter: 1 }); return keccak256(raw); } });
  await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.deepEqual(events, ['slot', 'send', 'slot', 'send']);
});

test('gives up after maxAttempts instead of looping', async () => {
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'busy', retryAfter: 1 }); } });
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'exhausted');
  assert.equal(sent.length, 8);
});

test('permanent refusals and reverts throw SendError with the decoded reason', async () => {
  const { sender, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'scope' }); } });
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'permanent' && e.code === 'scope');
});

test('a reverted receipt throws and is persisted as reverted', async () => {
  const { sender, wallet } = setup({ receipt: { status: '0x0' } });
  const records = [];
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n }, persist: async (r) => records.push(r) }), (e) => e.action === 'reverted');
  assert.equal(records.at(-1).status, 'reverted');
});

test('sends from one account are serial', async () => {
  const { sender, sent, wallet } = setup();
  await Promise.all([1, 2, 3].map(() => sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } })));
  assert.deepEqual(sent.map((r) => Transaction.from(r).nonce), [0, 1, 2]);
});

test('tx may be a function of the fee fields (sweeps)', async () => {
  const { sender, sent, wallet } = setup();
  await sender.send({ wallet, tx: (fees) => ({ to: TO, gasLimit: 21000n, value: 10n ** 18n - 21000n * fees.maxFeePerGas }) });
  const tx = Transaction.from(sent[0]);
  assert.equal(tx.value, 10n ** 18n - 21000n * 1_000_000_000n);
});

test('resend sends the identical bytes, or just waits if it already has a receipt', async () => {
  const a = setup({ lookup: () => (a.sent.length >= 1 ? { status: '0x1' } : null) });
  const first = await a.sender.send({ wallet: a.wallet, tx: { to: TO, gasLimit: 21000n } });
  const b = setup({ lookup: () => (b.sent.length >= 1 ? { status: '0x1' } : null) });
  await b.sender.resend({ address: a.wallet.address, raw: first.raw, hash: first.hash, nonce: first.nonce });
  assert.deepEqual(b.sent, [first.raw]);
  const c = setup();
  const out = await c.sender.resend({ address: a.wallet.address, raw: first.raw, hash: first.hash, nonce: first.nonce });
  assert.equal(c.sent.length, 0);
  assert.ok(out.receipt);
});

test('maybeSent is false for a first send refused before posting (gas-low), and for exhausted waits', async () => {
  const { sender, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'gas-low' }); } });
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'permanent' && e.maybeSent === false);
  // Exhausted: every attempt answered "busy" (a clean refusal, nothing posted).
  const busy = setup({ sendHandler: () => { throw refuse({ montra: 'busy', retryAfter: 1 }); } });
  await assert.rejects(busy.sender.send({ wallet: busy.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'exhausted' && e.maybeSent === false);
});

test('a bare -32003 (sending switched off) on a first send is refused with maybeSent false; on a resend it stays maybe-sent', async () => {
  const off = () => { throw new RpcError({ code: -32003, message: 'sending is switched off' }); };
  const { sender, sent, wallet } = setup({ sendHandler: off });
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'off' && e.code === 'off' && e.maybeSent === false);
  assert.equal(sent.length, 1, 'not retried');
  const again = setup({ sendHandler: off, lookup: () => null });
  await assert.rejects(again.sender.resend({ address: wallet.address, raw: '0x02', hash: '0xh', nonce: 0 }), (e) => e instanceof SendError && e.action === 'off' && e.maybeSent === true);
});

test('fee-low with a need at or under the cap re-signs identical bytes until exhausted, with maybeSent false', async () => {
  // Base 0.5 gwei: the cap is 1 gwei; a need of 0.9 gwei changes nothing, so the bytes never change.
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'fee-low', need: '900000000' }, -32000); } });
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'exhausted' && e.maybeSent === false);
  assert.equal(new Set(sent).size, 1);
});

test('an unrecognised failure (HTTP 504, HTTP 502, -32603 with no data) may have been posted: maybeSent true', async () => {
  for (const err of [new RpcError({ code: 504, message: 'HTTP 504' }), new RpcError({ code: 502, message: 'HTTP 502' }), new RpcError({ code: -32603, message: 'internal error' })]) {
    const { sender, wallet } = setup({ sendHandler: () => { throw err; } });
    await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'unknown' && e.maybeSent === true, String(err.code));
  }
});

test('maybeSent is true for every resend refusal', async () => {
  const { sender, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'gas-low' }); }, lookup: () => null });
  await assert.rejects(sender.resend({ address: wallet.address, raw: '0x02', hash: '0xh', nonce: 0 }), (e) => e instanceof SendError && e.action === 'permanent' && e.maybeSent === true);
});

test('maybeSent is true when a first send times out and then is refused, and for unconfirmed', async () => {
  const s = setup({ lookup: () => null, sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw refuse({ montra: 'gas-low' }); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.maybeSent === true);
  const u = setup({ lookup: () => null, sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw refuse({ montra: 'nonce-low', next: 1 }); } });
  await assert.rejects(u.sender.send({ wallet: u.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e.action === 'unconfirmed' && e.maybeSent === true);
});

// The sequencer's own refusals, passed on by the RPC in its words (Montra's docs of 2026-12-03).
const NONCE_LOW_3 = () => new RpcError({ code: -32000, message: 'nonce too low: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 0 state: 3' });

test('a fresh send refused \'nonce too low … state: 3\' re-signs at nonce 3 and lands', async () => {
  // The tracker is behind the chain: the refused bytes have no receipt, so they are signed again at 3.
  const { sender, sent, wallet } = setup(takenOnly((n) => (n === 1 ? NONCE_LOW_3() : null)));
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 2);
  assert.equal(Transaction.from(sent[1]).nonce, 3);
  assert.equal(out.nonce, 3);
});

test('a first \'nonce too low\' naming a higher nonce looks for a receipt first: bytes the node took are finished, never signed again', async () => {
  // A node that failed over after a timeout and passed our bytes on twice answers the second time
  // "nonce too low … state: 1" for our own nonce 0. Our bytes have a receipt.
  const low1 = () => new RpcError({ code: -32000, message: 'nonce too low: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 0 state: 1' });
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw low1(); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 1);
  assert.equal(out.nonce, 0);
  assert.equal(out.hash, keccak256(sent[0]));
  assert.ok(out.receipt);
});

test('the receipt check before a higher nonce waits at most 5 s, and a receipt seen in it finishes the send', async () => {
  const waits = [];
  const receipts = { wait: async (h, opts) => { waits.push(opts && opts.timeoutMs); return { transactionHash: h, status: '0x1' }; } };
  const { sender, sent, wallet } = setup({ lookup: () => null, receipts, sendHandler: () => { throw NONCE_LOW_3(); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(waits[0], 5_000);
  assert.equal(sent.length, 1);
  assert.equal(out.nonce, 0);
});

test('a nonce refusal naming a lower nonce re-signs at once, with no receipt check', async () => {
  // The tracker is ahead (5); the sequencer's next is 2. Every hash has a receipt here, so a check
  // would have finished the send at 5.
  const high = () => new RpcError({ code: -32000, message: 'nonce too high: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 5 state: 2' });
  const { sender, sent, wallet } = setup({ count: '0x5', sendHandler: (raw, n) => { if (n === 1) throw high(); return keccak256(raw); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 2);
  assert.equal(Transaction.from(sent[1]).nonce, 2);
  assert.equal(out.nonce, 2);
});

test('\'already known\' is checked once for its receipt, then held as unconfirmed: the same bytes are not sent again and again', async () => {
  const known = () => new RpcError({ code: -32000, message: 'already known' });
  const s = setup({ lookup: () => null, receipts: waitAfter(Infinity), sendHandler: () => { throw known(); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'unconfirmed' && e.maybeSent === true && e.hash === keccak256(s.sent[0]) && e.nonce === 0);
  assert.equal(s.sent.length, 1);
  assert.equal(await s.nonces.next(s.wallet.address), 1, 'the tracker moves past the held nonce');
  // A receipt in that one check finishes it.
  const found = setup({ lookup: () => null, receipts: waitAfter(0), sendHandler: () => { throw known(); } });
  const out = await found.sender.send({ wallet: found.wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(found.sent.length, 1);
  assert.ok(out.receipt);
});

test('a fresh send under the base fee re-signs at twice the base fee in the message', async () => {
  const underBase = () => new RpcError({ code: -32000, message: 'max fee per gas less than block base fee: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, maxFeePerGas: 1000000000, baseFee: 1500000000' });
  const { sender, sent, wallet } = setup({ sendHandler: (raw, n) => { if (n === 1) throw underBase(); return keccak256(raw); } });
  await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 2);
  assert.equal(Transaction.from(sent[1]).nonce, 0);
  assert.equal(Transaction.from(sent[1]).maxFeePerGas, 3_000_000_000n);
});

test('a resend refused \'nonce too low … state: 3\' is never re-signed', async () => {
  // resend() has no way to re-sign: the refusal comes back as it is, marked maybe sent, and the
  // caller (steps.js settleHeld) keeps the step held for the receipt or the two-phase drop rule.
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw NONCE_LOW_3(); }, lookup: () => null });
  await assert.rejects(sender.resend({ address: wallet.address, raw: '0x02', hash: '0xh', nonce: 0 }), (e) => e instanceof SendError && e.action === 'use-next' && e.maybeSent === true);
  assert.equal(sent.length, 1);
});

test('a first send answered public-rpc (the RPC no longer sends) is off, with maybeSent false', async () => {
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'public-rpc' }); } });
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'off' && e.maybeSent === false && /MONTRA_RPC_URL/.test(e.message));
  assert.equal(sent.length, 1, 'not retried');
});

test('the 30 s hold as a limit waits retryAfter and sends the identical bytes', async () => {
  const { sender, sent, sleeps, wallet } = setup({ sendHandler: (raw, n) => { if (n === 1) throw refuse({ montra: 'limit', scope: 'all-minute', retryAfter: 30 }); return keccak256(raw); } });
  await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.ok(sleeps.includes(30_000));
  assert.equal(sent.length, 2);
  assert.equal(sent[1], sent[0]);
});

test('a may-have answer is never followed by different bytes', async () => {
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'unsure' }); } });
  await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'unknown' && e.maybeSent === true);
  assert.equal(sent.length, 1);
});

test('a send answered with a provider\'s rate limit (-32017) waits 2 s and sends the identical bytes', async () => {
  const conduit = () => new RpcError({ code: -32017, message: 'Rate Limit Exceeded. Please get an api key at https://app.conduit.xyz/nodes' });
  const { sender, sent, sleeps, wallet } = setup({ sendHandler: (raw, n) => { if (n === 1) throw conduit(); return keccak256(raw); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 2);
  assert.equal(sent[1], sent[0]);
  assert.deepEqual(sleeps, [2000]);
  assert.ok(out.receipt);
});

// M3 (final review): Montra's legacy `nonce-blocked` refusal (an RPC that still sends `data.montra`
// codes) re-signs at `next`, like `use-next`; a higher `next` may mean these very bytes were taken,
// so it gets the same receipt check first.
test('M3: nonce-blocked naming a higher next after our first bytes landed finishes them: no second signature', async () => {
  const blocked = () => refuse({ montra: 'nonce-blocked', next: 1 });
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw blocked(); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 1, 'never signed at the higher nonce');
  assert.equal(out.nonce, 0);
  assert.equal(out.hash, keccak256(sent[0]));
});

test('M3: nonce-blocked with no receipt in the 5 s check re-signs at next', async () => {
  const waits = [];
  let first = null; // the bytes refused: they never get a receipt
  const lookup = (h) => (h === first ? null : { transactionHash: h, status: '0x1' });
  const receipts = { wait: async (h, opts) => { waits.push(opts && opts.timeoutMs); const r = lookup(h); if (!r) throw new Error(`no receipt for ${h}`); return r; } };
  const { sender, sent, wallet } = setup({ lookup, receipts, sendHandler: (raw, n) => {
    if (n === 1) { first = keccak256(raw); throw refuse({ montra: 'nonce-blocked', next: 1 }); }
    return keccak256(raw);
  } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(waits[0], 5_000, 'the receipt check came first');
  assert.equal(sent.length, 2);
  assert.equal(Transaction.from(sent[1]).nonce, 1);
  assert.equal(out.nonce, 1);
});

// Rehearsal 2026-12-08: the fee wallet is the owner's own, and a send he made by hand took the nonce
// the tracker held. Anvil answered the claim signed there -32003 "Transaction rejected: nonce too
// low", with no next nonce.
const ANVIL_LOW = () => new RpcError({ code: -32003, message: 'Transaction rejected: nonce too low' });
const pendingReads = (rpc) => rpc.calls.filter((c) => c.method === 'eth_getTransactionCount' && c.params[1] === 'pending').length;

test('a first send refused \'Transaction rejected: nonce too low\' with no next nonce looks for its receipt, then is not sent: the next send reads the chain\'s count', async () => {
  let count = '0x0';
  const waits = [];
  // The refused bytes never get a receipt; the next send's do.
  const receipts = { wait: async (h, opts) => {
    waits.push(opts && opts.timeoutMs);
    if (h === keccak256(s.sent[0])) throw new Error(`no receipt for ${h}`);
    return { transactionHash: h, status: '0x1' };
  } };
  const s = setup({ count: () => count, lookup: () => null, receipts, sendHandler: (raw, n) => { if (n === 1) throw ANVIL_LOW(); return keccak256(raw); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'reread-nonce' && e.code === 'nonce-low' && e.maybeSent === false && e.nonce === 0 && e.hash === keccak256(s.sent[0]) && /nothing was sent/.test(e.message));
  assert.equal(waits[0], 5_000, 'its receipt was looked for first, for at most 5 s');
  count = '0x3'; // the owner's own sends took 0, 1 and 2
  const out = await s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(Transaction.from(s.sent[1]).nonce, 3);
  assert.equal(out.nonce, 3);
  assert.equal(pendingReads(s.rpc), 2, 'the count was read again');
});

test('a first send refused \'nonce too high\' with no next nonce is not sent, with no receipt check: the next send reads the chain\'s count', async () => {
  let count = '0x5';
  let waited = 0;
  // Only the refused bytes' receipt is counted: the next send's own wait is not a check.
  const receipts = { wait: async (h) => {
    if (h !== keccak256(s.sent[0])) return { transactionHash: h, status: '0x1' };
    waited += 1;
    throw new Error('no receipt');
  } };
  const s = setup({ count: () => count, lookup: () => null, receipts, sendHandler: (raw, n) => { if (n === 1) throw new RpcError({ code: -32003, message: 'nonce too high' }); return keccak256(raw); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'reread-nonce' && e.code === 'nonce-high' && e.maybeSent === false && e.nonce === 5);
  assert.equal(waited, 0, 'bytes at a nonce too high can never have been taken');
  count = '0x2';
  const out = await s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(out.nonce, 2);
  assert.equal(pendingReads(s.rpc), 2);
});

test('bytes the RPC took and then answered \'Transaction rejected: nonce too low\' (passed on twice) are finished from their receipt: never refused, never signed again', async () => {
  const { sender, sent, wallet, rpc } = setup({ sendHandler: () => { throw ANVIL_LOW(); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 1);
  assert.equal(out.nonce, 0);
  assert.equal(out.hash, keccak256(sent[0]));
  assert.ok(out.receipt);
  assert.equal(pendingReads(rpc), 1, 'the counter is kept: these bytes took the nonce');
});

test('after a maybe-sent attempt, \'Transaction rejected: nonce too low\' finishes the first bytes from their receipt: a transfer that landed is never signed again at a new nonce', async () => {
  const s = setup({
    lookup: (h) => (s.sent.length >= 2 ? { transactionHash: h, status: '0x1' } : null),
    sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw ANVIL_LOW(); },
  });
  const out = await s.sender.send({ wallet: s.wallet, tx: { to: TO, value: 7n, gasLimit: 21000n } });
  assert.equal(new Set(s.sent).size, 1, 'one set of bytes, sent twice');
  assert.equal(out.hash, keccak256(s.sent[0]));
  assert.equal(out.nonce, 0);
  assert.ok(out.receipt);
});

test('after a maybe-sent attempt, \'Transaction rejected: nonce too low\' with no receipt in the wait is held unconfirmed, never signed again', async () => {
  const s = setup({ lookup: () => null, receipts: waitAfter(Infinity), sendHandler: (raw, n) => { if (n === 1) throw new Error('timeout'); throw ANVIL_LOW(); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'unconfirmed' && e.maybeSent === true && e.hash === keccak256(s.sent[0]) && e.nonce === 0);
  assert.equal(new Set(s.sent).size, 1);
});

test('a resend refused \'Transaction rejected: nonce too low\' is never signed again, and stays maybe sent', async () => {
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw ANVIL_LOW(); }, lookup: () => null });
  await assert.rejects(sender.resend({ address: wallet.address, raw: '0x02', hash: '0xh', nonce: 4 }), (e) => e instanceof SendError && e.action === 'reread-nonce' && e.maybeSent === true && e.nonce === 4);
  assert.equal(sent.length, 1);
});

test('a refusal after signing carries the nonce its bytes were signed at', async () => {
  for (const err of [refuse({ montra: 'gas-low' }), new RpcError({ code: -32003, message: 'sending is switched off' })]) {
    const { sender, wallet } = setup({ count: '0x9', sendHandler: () => { throw err; } });
    await assert.rejects(sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.maybeSent === false && e.nonce === 9, err.message);
  }
});

// Bytes an RPC took (it passed them on, then failed over) and then answered with a next nonce in
// words that are not the sequencer's own as Montra passes them on (-32000, geth's "state: N"): their
// receipt shows only after the 5 s check. Signing at that next nonce would pay twice.
test('a first send answered a next nonce under another code or wording, its receipt later than the 5 s check, is never signed a second time', async () => {
  for (const err of [
    new RpcError({ code: -32603, message: 'nonce too low: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 0 state: 1' }),
    new RpcError({ code: -32003, message: 'nonce too low: address 0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A, tx: 0 state: 1' }),
    new RpcError({ code: -32000, message: 'nonce too low: next nonce 1, tx nonce 0' }),
  ]) {
    const s = setup({ lookup: () => null, receipts: waitAfter(Infinity), sendHandler: () => { throw err; } });
    await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, value: 8n, gasLimit: 21000n } }), (e) => e instanceof SendError && e.nonce === 0, `${err.code} ${err.message}`);
    assert.equal(new Set(s.sent).size, 1, `${err.code} ${err.message}: one set of bytes`);
    assert.equal(Transaction.from(s.sent[0]).nonce, 0);
  }
});

// Final checks review 2026-12-08: Montra's legacy nonce-blocked with no usable `next` gets the same
// 5 s receipt check as a too-low refusal: these may be our own bytes, taken.
test('a first send refused nonce-blocked with no next, whose bytes the RPC took, is finished from their receipt: never refused', async () => {
  const { sender, sent, wallet } = setup({ sendHandler: () => { throw refuse({ montra: 'nonce-blocked' }); } });
  const out = await sender.send({ wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(sent.length, 1);
  assert.equal(out.nonce, 0);
  assert.equal(out.hash, keccak256(sent[0]));
  assert.ok(out.receipt);
});

test('a first send refused nonce-blocked with no next and no receipt in the 5 s check is not sent: the next send reads the chain\'s count', async () => {
  let count = '0x0';
  const waits = [];
  const receipts = { wait: async (h, opts) => {
    waits.push(opts && opts.timeoutMs);
    if (h === keccak256(s.sent[0])) throw new Error(`no receipt for ${h}`);
    return { transactionHash: h, status: '0x1' };
  } };
  const s = setup({ count: () => count, lookup: () => null, receipts, sendHandler: (raw, n) => { if (n === 1) throw refuse({ montra: 'nonce-blocked' }); return keccak256(raw); } });
  await assert.rejects(s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } }), (e) => e instanceof SendError && e.action === 'reread-nonce' && e.code === 'nonce-blocked' && e.maybeSent === false && e.nonce === 0);
  assert.equal(waits[0], 5_000, 'its receipt was looked for first, for at most 5 s');
  count = '0x4';
  const out = await s.sender.send({ wallet: s.wallet, tx: { to: TO, gasLimit: 21000n } });
  assert.equal(out.nonce, 4);
  assert.equal(pendingReads(s.rpc), 2, 'the count was read again');
});
