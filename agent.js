'use strict';
// ELYMM's agent (spec 1): the only process that holds keys. config → wallets → db → lock →
// recover → tick loop. Nothing listens; it talks to the RPCs, Anthropic and MongoDB only.
require('dotenv').config();
const Anthropic = require('@anthropic-ai/sdk');
const { loadConfig } = require('./src/config');
const { loadWallets } = require('./src/wallets');
const { createLog, exitOnFailure } = require('./src/log');
const { connect, ensureIndexes } = require('./src/db');
const { createRpc } = require('./src/rpc/client');
const { createSendContext } = require('./src/send/context');
const { deferredAllowlist } = require('./src/send/allowlist');
const { createSendsRepo } = require('./src/db/sends');
const { createAgent } = require('./src/agent/tick');
const { lazyHypeQuote } = require('./src/market/hypeQuote');

async function main() {
  const config = loadConfig(process.env);
  const log = createLog({ name: 'agent', level: process.env.LOG_LEVEL || 'info' });
  const wallets = loadWallets(config); // throws when a LIVE_*_ALLOWED switch has no key
  const { client, db } = await connect(config.mongoUri, config.mongoDb);
  try {
    await ensureIndexes(db);
    const readRpc = createRpc({ url: config.readRpcUrl, allowSend: false });
    const repo = createSendsRepo(db);
    // The send RPC is dry (guardSends refuses every send method) unless the environment allows a
    // live action. The runtime half of each switch is checked before every live swap and funding
    // cycle, so both keys are needed for anything to be signed.
    const fundingAllowed = config.live.fundingAllowed && config.funding.mode !== 'off';
    const dryRun = !(config.live.swapsAllowed || fundingAllowed);
    // Both senders are behind the send allowlist from construction. Its list is built from the
    // pool, which the agent resolves at start: until then the deferred allowlist refuses everything.
    const allowlist = deferredAllowlist();
    const ctx = (wallet) => (wallet ? createSendContext({ config, wallet, repo, dryRun, allowlist, read: readRpc }) : null);
    const agent = createAgent({
      config, db, readRpc, sendCtxs: { trading: ctx(wallets.trading), fee: ctx(wallets.fee) }, wallets,
      anthropicClient: config.anthropicApiKey ? new Anthropic({ apiKey: config.anthropicApiKey }) : null, log,
      // Quiet swaps on a quote that is not HYPE: their 0.05 HYPE cap is read in quote units each tick.
      paperHypeQuote: config.managed.quietSwapQuote > 0 ? lazyHypeQuote(readRpc, { config }) : null,
    });
    let stopping = false;
    const shutdown = (signal) => {
      if (stopping) return;
      stopping = true;
      log.info(`${signal}: finishing the current tick, then stopping`);
      agent.stop();
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    log.info(`ELYMM agent for ${config.token}: swaps ${config.live.swapsAllowed ? 'may go live (runtime switch)' : 'paper only'}, funding ${fundingAllowed ? `${config.funding.mode} (runtime switch)` : 'off'}, Claude ${config.anthropicApiKey ? config.intel.model : 'off (rules only)'}`);
    if (!config.anthropicApiKey) log.warn('no ANTHROPIC_API_KEY: the market is read by rules only');
    await agent.start(); // resolves on stop(); rejects when the lock is lost
  } finally {
    await client.close().catch(() => {});
  }
}

main().then(() => process.exit(0), exitOnFailure('agent')); // pm2 restarts it on a failure
