'use strict';
const { createRpc } = require('../rpc/client');
const { guardSends } = require('./dryrun');
const { createScheduler } = require('./scheduler');
const { createReceipts } = require('./receipts');
const { createNonces } = require('./nonces');
const { createSender } = require('./sender');
const { guardAllowlist } = require('./allowlist');
const { loadAddresses } = require('../montra/registry');

// Everything a send needs, built once per wallet in agent.js. The server never builds one.
// `dryRun` is explicit (ELYMM has no DRY_RUN env): the agent passes true unless that wallet's
// two-key switch is fully on, and guardSends then refuses every send method before the network.
// Reads go to config.readRpcUrl (read-only client); sends go to config.montraRpcUrl only.
// `repo` is the sends ledger (createSendsRepo(db), or memorySends() in tests).
// `allowlist` (spec 6.3) is required for a live context (dryRun: false), and the sender is guarded
// by it here, at construction: no live context ever has an unguarded sender (final review item 16).
// agent.js passes a deferredAllowlist(), which refuses everything until the agent's init() sets the
// real list; `ctx.allowlist` is that object. The raw send RPC is not on the context: only the
// sender, behind the allowlist, reaches it (nothing in src/ needs it otherwise).
function createSendContext({ config, wallet = null, repo = null, dryRun, allowlist = null, read, sendRpc, now = Date.now, sleep, fetchImpl = globalThis.fetch }) {
  if (typeof dryRun !== 'boolean') throw new Error('createSendContext needs dryRun: true or false');
  const hasList = Boolean(allowlist) && typeof allowlist.check === 'function';
  if (!dryRun && !hasList) throw new Error('createSendContext: a live context (dryRun: false) needs an allowlist (buildAllowlist, or deferredAllowlist until the pool is known)');
  if (allowlist && !hasList) throw new Error('createSendContext: allowlist must have a check(from, tx) function');
  const readRpc = read || createRpc({ url: config.readRpcUrl, fetchImpl, sleep, allowSend: false });
  const sendBase = sendRpc || createRpc({ url: config.montraRpcUrl, fetchImpl, sleep });
  const guarded = guardSends(sendBase, { dryRun });
  const s = config.send;
  const scheduler = createScheduler({ perMin: s.perMin, gapMs: s.gapMs, approvalsPerMin: s.approvalsPerMin, transfersPerMin: s.transfersPerMin, now, sleep });
  const receipts = createReceipts({ rpc: readRpc, intervalMs: s.receiptPollMs, timeoutMs: s.receiptTimeoutMs, sleep, now });
  const nonces = createNonces({ rpc: guarded });
  const raw = createSender({ rpc: guarded, feeRpc: readRpc, scheduler, receipts, nonces, chainId: config.chainId, dryRun, sleep });
  const sender = hasList ? guardAllowlist(raw, allowlist) : raw;
  let cached = null;
  return {
    config,
    read: readRpc,
    sender,
    allowlist: hasList ? allowlist : null,
    wallet,
    repo,
    dryRun,
    now,
    // The wallet's next send reads its nonce from the chain again, for a wallet also used outside
    // ELYMM (funding/claim.js: the fee wallet, at the start of each cycle).
    forgetNonce() { if (wallet) nonces.forget(wallet.address); },
    async addresses() {
      if (!cached) cached = await loadAddresses(readRpc, config.registry);
      return cached;
    },
  };
}

module.exports = { createSendContext };
