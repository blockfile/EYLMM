'use strict';
const { createRpc } = require('../rpc/client');
const { guardSends } = require('./dryrun');
const { createScheduler } = require('./scheduler');
const { createReceipts } = require('./receipts');
const { createNonces } = require('./nonces');
const { createSender } = require('./sender');
const { loadAddresses } = require('../montra/registry');

// Everything a send needs, built once per wallet in agent.js. The server never builds one.
// `dryRun` is explicit (ELYMM has no DRY_RUN env): the agent passes true unless that wallet's
// two-key switch is fully on, and guardSends then refuses every send method before the network.
// Reads go to config.readRpcUrl (read-only client); sends go to config.montraRpcUrl only.
// `repo` is the sends ledger (createSendsRepo(db), or memorySends() in tests).
function createSendContext({ config, wallet = null, repo = null, dryRun, read, sendRpc, now = Date.now, sleep, fetchImpl = globalThis.fetch }) {
  if (typeof dryRun !== 'boolean') throw new Error('createSendContext needs dryRun: true or false');
  const readRpc = read || createRpc({ url: config.readRpcUrl, fetchImpl, sleep, allowSend: false });
  const sendBase = sendRpc || createRpc({ url: config.montraRpcUrl, fetchImpl, sleep });
  const guarded = guardSends(sendBase, { dryRun });
  const s = config.send;
  const scheduler = createScheduler({ perMin: s.perMin, gapMs: s.gapMs, approvalsPerMin: s.approvalsPerMin, transfersPerMin: s.transfersPerMin, now, sleep });
  const receipts = createReceipts({ rpc: readRpc, intervalMs: s.receiptPollMs, timeoutMs: s.receiptTimeoutMs, sleep, now });
  const nonces = createNonces({ rpc: guarded });
  const sender = createSender({ rpc: guarded, feeRpc: readRpc, scheduler, receipts, nonces, chainId: config.chainId, dryRun, sleep });
  let cached = null;
  return {
    config,
    read: readRpc,
    sendRpc: guarded,
    sender,
    wallet,
    repo,
    dryRun,
    now,
    async addresses() {
      if (!cached) cached = await loadAddresses(readRpc, config.registry);
      return cached;
    },
  };
}

module.exports = { createSendContext };
