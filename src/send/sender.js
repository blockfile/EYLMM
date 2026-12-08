'use strict';
const { keccak256 } = require('ethers');
const { feeFields, raiseTo } = require('./fees');
const { explainRefusal } = require('../montra/errors');
const { RpcError } = require('../rpc/client');

class SendError extends Error {
  constructor(message, { action, code, revert, hash, nonce, maybeSent = false } = {}) {
    super(message);
    this.name = 'SendError';
    this.action = action;
    this.code = code;
    this.revert = revert;
    this.hash = hash;
    this.nonce = nonce;
    // true when these bytes may be on the wire or already landed: never sign different ones.
    this.maybeSent = Boolean(maybeSent);
  }
}

const noop = async () => {};
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// The only code that signs and broadcasts. One account at a time (the next
// send from an address waits for the previous one's receipt), every
// transaction fully specified (type 2, tip 0), and the signed bytes persisted
// before they go out so a restart can reconcile instead of guessing.
// `nonceCheckWaitMs`: how long a refusal naming a higher next nonce waits for a receipt of the bytes
// already tried before it signs at that nonce.
function createSender({ rpc, feeRpc = rpc, scheduler, receipts, nonces, chainId = 99901, dryRun = true, sleep = defaultSleep, maxAttempts = 8, confirmWaitMs = 60_000, nonceCheckWaitMs = 5_000 }) {
  const chains = new Map(); // lowercased address -> tail promise

  function serial(address, fn) {
    const k = address.toLowerCase();
    const prev = chains.get(k) || Promise.resolve();
    const run = prev.catch(() => {}).then(fn);
    chains.set(k, run);
    return run;
  }

  async function sign(wallet, tx, fees, nonce) {
    const body = typeof tx === 'function' ? tx(fees) : tx;
    if (body.gasLimit === undefined) throw new Error('every transaction needs an explicit gasLimit');
    const raw = await wallet.signTransaction({
      type: 2,
      chainId,
      nonce,
      to: body.to,
      data: body.data || '0x',
      value: body.value ?? 0n,
      gasLimit: body.gasLimit,
      maxPriorityFeePerGas: 0n,
      maxFeePerGas: fees.maxFeePerGas,
    });
    return { raw, hash: keccak256(raw) };
  }

  function unconfirmed(address, { hash, nonce }, message) {
    // The bytes may still land; keep the tracker past this nonce so the
    // account's next intent does not collide. A nonce refusal names the next
    // nonce (Montra's 2026-11-27 `next`, or the sequencer's `state:`, docs
    // 2026-12-03 2507) if the transaction was in fact dropped.
    nonces.confirm(address, nonce);
    return new SendError(message, { action: 'unconfirmed', hash, nonce, maybeSent: true });
  }

  async function finish({ address, hash, raw, nonce, persist }) {
    await persist({ status: 'sent', raw, hash, nonce });
    let receipt;
    try {
      receipt = await receipts.wait(hash);
    } catch (err) {
      throw unconfirmed(address, { hash, nonce }, `No receipt yet for ${hash}: ${err && err.message}. It may still land; resume through resend.`);
    }
    nonces.confirm(address, nonce);
    const ok = receipt.status === '0x1' || receipt.status === 1 || receipt.status === 1n;
    await persist({ status: ok ? 'mined' : 'reverted', raw, hash, nonce, receipt });
    if (!ok) throw new SendError('The transaction was mined but reverted.', { action: 'reverted', hash, nonce, maybeSent: true });
    return { hash, nonce, raw, receipt };
  }

  const clampWaitSec = (sec) => {
    const n = Number(sec);
    return Number.isFinite(n) ? Math.min(120, Math.max(1, n)) : 5;
  };

  // `mine`: the bytes may already be ours on the wire (resume path).
  async function broadcast({ address, raw, hash, nonce, kind, priority, persist, reconcile, resign, mine = false }) {
    // Every attempt's bytes, by hash. A send that timed out may still have
    // been broadcast, so before anything else we look for a receipt for any.
    const tried = new Map();
    let maybeSent = mine; // once true, we never sign different bytes again

    // Any receipt for a tried hash, success or revert, is ours. Receipts first,
    // then the caller's reconcile.
    async function landed() {
      // A read or reconcile that throws (link down, timeout, 5xx) is "not found
      // yet", never a verdict: the bounded wait that follows decides.
      for (const [h, t] of tried) {
        let rc = null;
        try { rc = await rpc.call('eth_getTransactionReceipt', [h]); } catch { rc = null; }
        if (rc) return { hash: h, raw: t.raw, nonce: t.nonce };
      }
      if (reconcile) {
        let state = null;
        try { state = await reconcile(); } catch { state = null; }
        if (state === 'landed') return { hash, raw, nonce };
      }
      return null;
    }

    // Bounded wait for any tried hash (a send the sequencer took lands in
    // seconds, docs 2026-12-03 136; this bound is generous).
    async function confirmWait(timeoutMs = confirmWaitMs) {
      const waits = [...tried].map(([h, t]) => receipts.wait(h, { timeoutMs }).then(() => ({ hash: h, raw: t.raw, nonce: t.nonce })));
      try { return await Promise.any(waits); } catch { return null; }
    }

    async function settled() {
      try {
        return (await landed()) || (await confirmWait());
      } catch (err) {
        throw unconfirmed(address, { hash, nonce }, `Could not confirm ${hash}: ${err && err.message}. It may still land; resume through resend.`);
      }
    }

    try {
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      tried.set(hash, { raw, nonce });
      let r = null;
      // The slot is taken immediately before the send, once per attempt.
      await scheduler.acquire(kind, priority);
      try {
        await rpc.call('eth_sendRawTransaction', [raw]);
      } catch (err) {
        if (err instanceof RpcError) {
          r = explainRefusal(err);
        } else {
          // Timeout or network failure: it may have been broadcast.
          r = { action: 'reconcile', code: 'maybe-sent', message: 'The send did not answer; checking whether it landed before resending.' };
        }
        // Anything that is not a recognised Montra refusal or a decoded revert (HTTP 5xx,
        // an error with no data) says nothing about whether the send was posted.
        if (r.action === 'reconcile' || r.action === 'unknown') maybeSent = true;
      }
      // Outside the try: a receipt-wait failure is not a send refusal.
      if (!r) return finish({ address, hash, raw, nonce, persist });
      switch (r.action) {
        case 'wait':
          await sleep(clampWaitSec(r.retryAfterSec) * 1000);
          continue;
        case 'reconcile': {
          const found = await settled();
          if (found) return finish({ address, persist, ...found });
          // "already known": the sequencer has these bytes. Sending them again only repeats that
          // answer (eight bounded waits, minutes in one call), so the step is held instead: the
          // next tick's receipt and drop checks settle it.
          if (r.code === 'already-known') throw unconfirmed(address, { hash, nonce }, 'The sequencer already has these bytes and no receipt appeared in time; it may still land.');
          continue; // nothing after the bounded wait: resend the identical bytes
        }
        case 'never-resend': {
          if (!maybeSent) throw new SendError(r.message, { action: r.action, code: r.code, hash, nonce });
          // A transaction at this nonce is pending, and it is probably ours.
          const found = await settled();
          if (found) return finish({ address, persist, ...found });
          throw unconfirmed(address, { hash, nonce }, 'Montra reports a transaction pending at this nonce but no receipt appeared in time; it may still land.');
        }
        case 'use-next':
        case 'resign-next':
        case 'raise-fee':
        case 'reread-nonce': {
          if (!resign) throw new SendError(r.message, { action: r.action, code: r.code, hash, nonce });
          if (maybeSent) {
            // Never sign different bytes after a maybe-sent attempt on one
            // negative read: the earlier bytes may be what the node now calls
            // nonce-low. Wait for them instead.
            const found = await settled();
            if (found) return finish({ address, persist, ...found });
            throw unconfirmed(address, { hash, nonce }, 'An earlier send may have landed and no receipt appeared in time; not signing a second transaction.');
          }
          const higher = (r.action === 'use-next' || r.action === 'resign-next') && r.next > nonce;
          if (higher || (r.action === 'reread-nonce' && r.code !== 'nonce-high')) {
            // A higher next nonce can mean these very bytes were taken: an RPC that passed them on
            // again after a timeout (a provider failing over) gets "nonce too low" for our own
            // nonce. So look for a receipt first, with a short wait, and sign at the higher nonce
            // only when none shows. The same for the legacy `nonce-blocked` (resign-next: final
            // review M3), which an RPC still sending `data.montra` codes may answer, and for a
            // nonce refusal that names no next nonce to sign at (only "too high" can never be ours).
            const found = (await landed()) || (await confirmWait(nonceCheckWaitMs));
            if (found) return finish({ address, persist, ...found });
          }
          if (r.action === 'reread-nonce') {
            // No receipt showed for the bytes tried, so they are taken as not sent (README: their
            // hash is worth a look before anything is sent by hand in their place). The tracker is
            // out of line with the account (it was used outside ELYMM: the fee wallet is the owner's
            // own), and the refusal names no next nonce to sign at (errors.js): the next send reads
            // the account's count again.
            nonces.forget(address);
            throw new SendError(`The RPC refused nonce ${nonce} (${r.code}) without a usable next nonce: nothing was sent, and the account's nonce is read again from the chain for its next send.`, { action: r.action, code: r.code, hash, nonce });
          }
          ({ raw, hash, nonce } = await resign(r));
          await persist({ status: 'signed', raw, hash, nonce });
          continue;
        }
        default:
          throw new SendError(r.message, { action: r.action, code: r.code, revert: r.revert, hash, nonce });
      }
    }
    if (maybeSent) throw unconfirmed(address, { hash, nonce }, `Gave up after ${maxAttempts} attempts; the transaction may still land.`);
    throw new SendError(`Gave up after ${maxAttempts} attempts.`, { action: 'exhausted', hash, nonce });
    } catch (err) {
      if (err instanceof SendError && maybeSent) err.maybeSent = true;
      throw err;
    }
  }

  function send({ wallet, tx, kind = 'trade', priority = 1, persist = noop, reconcile }) {
    const address = wallet.address;
    return serial(address, async () => {
      let fees = await feeFields(feeRpc, chainId);
      let nonce = await nonces.next(address);
      let { raw, hash } = await sign(wallet, tx, fees, nonce);
      if (dryRun) {
        // No raw in the record: a resume must never broadcast previewed bytes.
        await persist({ status: 'signed', hash, nonce, dryRun: true });
        return { dryRun: true, hash, nonce, raw };
      }
      await persist({ status: 'signed', raw, hash, nonce });
      const resign = async (r) => {
        if (r.action === 'raise-fee') fees = raiseTo(fees, r.need);
        else { nonce = r.next; nonces.set(address, nonce); fees = await feeFields(feeRpc, chainId); }
        ({ raw, hash } = await sign(wallet, tx, fees, nonce));
        return { raw, hash, nonce };
      };
      return broadcast({ address, raw, hash, nonce, kind, priority, persist, reconcile, resign });
    });
  }

  // Resume path: send exactly these bytes again (after a restart, or after a
  // not-posted that did not land). Never re-signs.
  function resend({ address, raw, hash, nonce, kind = 'trade', priority = 1, persist = noop, reconcile }) {
    return serial(address, async () => {
      if (dryRun) return { dryRun: true, hash, nonce, raw };
      const existing = await rpc.call('eth_getTransactionReceipt', [hash]);
      if (existing) return finish({ address, hash, raw, nonce, persist });
      return broadcast({ address, raw, hash, nonce, kind, priority, persist, reconcile, mine: true });
    });
  }

  return { send, resend };
}

module.exports = { createSender, SendError };
