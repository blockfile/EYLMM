'use strict';
// A small Elysium for tests that run the real sender: nonces, receipts and block time follow
// what was sent. Every method is a fakeRpc handler, so nothing reaches the network.
//
// A send is checked the way Montra checks one (docs 2160-2240) as far as these tests need:
// - a nonce out of turn is refused nonce-low / nonce-high with `next`, or with the RpcError
//   `nonceRefusal(tx, next)` returns (a node's own words: anvil's, geth's);
// - a swapExactIn past its deadline is refused with the Expired revert (Montra runs every
//   send once before posting it, docs 2162);
// - `onSend(rec)` may throw any other refusal (an RpcError) before the transaction is taken.
// A taken send gets a receipt at once, unless `onSend` returns { receipt: false } (then
// land(hash) lands it later). The 'pending' nonce count moves when a send is taken, the
// 'latest' one only when it lands, as on a real node. A count pinned to a block number is what
// had landed by that block, and a block this node does not have yet is an error, as on a node.
const { Transaction, keccak256, getAddress, toQuantity } = require('ethers');
const { RpcError } = require('../../src/rpc/client');
const { ROUTER, ALL_ERRORS } = require('../../src/montra/abi');
const { fakeRpc } = require('./fakeRpc');
const { ethCallHandler } = require('./ethCall');

function swapDeadline(tx) {
  try { return BigInt(ROUTER.decodeFunctionData('swapExactIn', tx.data)[0].deadline); } catch { return null; }
}

function fakeChain({ now, baseFee = 500_000_000n, contracts = {}, onSend, nonceRefusal = null, extra = {} } = {}) {
  const nonces = new Map(); // checksummed address -> next nonce, counting taken sends ('pending')
  const mined = new Map(); // checksummed address -> next nonce, counting landed sends ('latest')
  const landedAt = []; // { number, from, count }: from block `number` on, `from`'s latest count is `count`
  const byHash = new Map();
  const receipts = new Map();
  const sent = []; // every taken send: { at, hash, raw, tx, from }
  const attempts = []; // every eth_sendRawTransaction, taken or refused
  let number = 0x1000;
  const ts = () => Math.floor(now() / 1000);
  const landNow = (hash) => {
    const rec = byHash.get(hash);
    number += 1;
    receipts.set(hash, { transactionHash: hash, status: '0x1', blockNumber: toQuantity(number), gasUsed: '0x5208', logs: [] });
    if (rec) {
      const count = Math.max(mined.get(rec.from) || 0, rec.tx.nonce + 1);
      mined.set(rec.from, count);
      landedAt.push({ number, from: rec.from, count });
    }
  };
  const countAt = (who, tag) => {
    const at = Number(BigInt(tag));
    if (at > number) throw new RpcError({ code: -32000, message: `header not found (block ${tag})` });
    return landedAt.reduce((c, l) => (l.from === who && l.number <= at ? Math.max(c, l.count) : c), 0);
  };

  const handlers = {
    eth_chainId: () => '0x1863d', // 99901
    eth_getBlockByNumber: () => ({ number: toQuantity(number), timestamp: toQuantity(ts()), baseFeePerGas: toQuantity(baseFee) }),
    eth_getTransactionCount: ([a, tag]) => {
      const who = getAddress(a);
      if (typeof tag === 'string' && /^0x[0-9a-f]+$/i.test(tag)) return toQuantity(countAt(who, tag));
      return toQuantity((tag === 'pending' ? nonces : mined).get(who) || 0);
    },
    eth_getBalance: () => toQuantity(10n ** 21n),
    eth_estimateGas: () => toQuantity(60_000n),
    eth_getTransactionReceipt: ([h]) => receipts.get(h) || null,
    // As a node answers: a taken send is known, pending (blockNumber null) or mined; anything else is null.
    eth_getTransactionByHash: ([h]) => {
      const rec = byHash.get(h);
      if (!rec) return null;
      const r = receipts.get(h);
      return { hash: h, from: rec.from, to: rec.tx.to, nonce: toQuantity(rec.tx.nonce), blockNumber: r ? r.blockNumber : null };
    },
    eth_call: ethCallHandler(contracts),
    eth_sendRawTransaction: ([raw]) => {
      const tx = Transaction.from(raw);
      const rec = { at: now(), hash: keccak256(raw), raw, tx, from: getAddress(tx.from) };
      attempts.push(rec);
      const next = nonces.get(rec.from) || 0;
      if (tx.nonce !== next) {
        if (nonceRefusal) throw nonceRefusal(tx, next);
        throw new RpcError({ code: -32000, message: 'nonce out of turn', data: { montra: tx.nonce < next ? 'nonce-low' : 'nonce-high', next } });
      }
      const deadline = swapDeadline(tx);
      if (deadline !== null && BigInt(ts()) > deadline) throw new RpcError({ code: 3, message: 'execution reverted', data: ALL_ERRORS.encodeErrorResult('Expired', [deadline]) });
      const out = onSend ? onSend(rec) : null;
      sent.push(rec);
      byHash.set(rec.hash, rec);
      nonces.set(rec.from, next + 1);
      if (!(out && out.receipt === false)) landNow(rec.hash);
      return rec.hash;
    },
    ...extra,
  };
  return {
    rpc: fakeRpc(handlers), handlers, sent, attempts, receipts, nonces,
    land: landNow,
  };
}

module.exports = { fakeChain };
