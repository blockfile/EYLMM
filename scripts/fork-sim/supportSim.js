'use strict';
// The support sim (README.md, "supportSim.js"): test data for a manipulation detector, on the local
// fork ONLY. A bot wallet trades two patterns on a fresh token while scripted outside traders move the
// price, and every transaction is written to an answer key:
//   quiet_round_trip     the bot starts stopped. It activates when no outside swap (a buy or a sell)
//                        came for SIM_QUIET_MIN minutes, or when the outside swaps of the last
//                        SIM_LOW_VOLUME_WINDOW_MIN come to under SIM_LOW_VOLUME_HYPE and the last is
//                        SIM_LOW_VOLUME_GAP_MIN old. While active: a small buy, a short hold, a sell of
//                        exactly the tokens it got, again every SIM_QUIET_EVERY_MIN. The first outside
//                        swap stops it; a round trip holding then still sells
//   dump_support_ladder  the price SIM_DUMP_TRIGGER_PCT below the rolling 24 h high: a small buy,
//                        then another every SIM_FOLLOW_WAIT_MIN while no outside buyer follows,
//                        until followed, recovered, or out of buys or budget
// This is test data only. It is never ported to ELYMM's live code (src/, agent.js, server.js).
//
//   node scripts/fork-sim/supportSim.js [--scenario <file>] [--slippage-bps 1000] [--rpc http://127.0.0.1:8545]
//
// Needs a fork from fork.js (out/fork.json), wallets from accounts.js (out/wallets.json) and a fresh
// token from launch.js (out/launch.json). Settings: SIM_* in the environment (never a .env file),
// then the scenario's. Writes out/support-key.jsonl, out/support-key.csv and out/support-summary.json.
//
// It moves the fork's clock forward (evm_increaseTime). It refuses to start while ELYMM runs on the
// fork, and ELYMM must never be started on this fork afterwards: stop it, start a new one.
const fs = require('node:fs');
const crypto = require('node:crypto');
const { parseArgs } = require('node:util');
const { FILES, CHAIN_ID, readJson } = require('./config');
const { connectFork, forkSigner, ForkGuardError } = require('./safety');
const { forkUrlFromArgs } = require('./fork');
const { loadWallets } = require('./accounts');
const { recordedFork, assertEnvOnFork } = require('./simenv');
const { DEFAULT_SUPPORT_SCENARIO, checkScenario, loadSupportScenario } = require('./supportScenario');
const { readSettings, simEnvOf } = require('./supportLogic');
const { runSupport } = require('./supportRun');
const K = require('./supportKey');
const C = require('./supportChain');
const M = require('./montra');

// The sim's wallets by name, each with a signer from forkSigner (which refuses the owner's real wallets).
function walletsFor(provider, w) {
  const named = [['owner', w.owner], ['fee', w.fee], ['bot', w.bot], ...w.traders.map((t, i) => [`trader${i + 1}`, t])];
  const signers = Object.fromEntries(named.map(([name, x]) => [name, forkSigner(provider, x.privateKey)]));
  const byName = (name) => {
    if (!signers[name]) throw new Error(`the scenario names ${name}, but out/wallets.json has no such wallet`);
    return { name, address: signers[name].address };
  };
  return { signers, wallets: { bot: byName('bot'), byName } };
}

async function main() {
  const { values } = parseArgs({
    options: {
      scenario: { type: 'string', default: DEFAULT_SUPPORT_SCENARIO },
      'slippage-bps': { type: 'string', default: '1000' },
      rpc: { type: 'string' },
    },
  });
  // Everything that needs no chain first: a bad scenario or setting stops the sim before a request.
  const scenario = loadSupportScenario(values.scenario);
  const scenarioText = fs.readFileSync(values.scenario, 'utf8');
  const simEnv = simEnvOf(process.env);
  readSettings({ ...simEnv, ...(scenario.settings || {}) });
  // Every set phase is checked against the environment's SIM_* values too, before any request.
  checkScenario({ ...scenario, settings: { ...simEnv, ...(scenario.settings || {}) } }, values.scenario);
  const launch = readJson(FILES.launch);
  const walletFile = loadWallets();
  const fork = recordedFork();
  C.refuseIfElymmRuns();
  const provider = await connectFork(forkUrlFromArgs(values.rpc), { port: Number(fork.port) });
  try {
    const probe = await assertEnvOnFork({ MONTRA_RPC_URL: provider.forkUrl, READ_RPC_URL: provider.forkUrl }, fork);
    const rpc = await M.readRpc(provider.forkUrl);
    const { signers, wallets } = walletsFor(provider, walletFile);
    const { pool, launchFill } = await C.checkLaunch({ provider, launch, wallets: walletFile, probe });
    const chain = C.forkChain({ provider, rpc, launch, pool, signers, slippageBps: Number(values['slippage-bps']) });
    const writer = K.createKeyWriter();
    const started = await chain.head();
    console.log(`support: scenario "${scenario.name}" on ${launch.symbol} ${launch.token}, fork ${provider.forkUrl} (fork block ${probe.forkBlockNumber}), bot ${wallets.bot.address}`);
    const out = await runSupport({ chain, wallets, scenario, env: process.env, writer, launchFill, log: (l) => console.log(l) });
    const head = await chain.head();
    const fromBlock = launchFill ? launchFill.block : started.block;
    const summary = writer.finish({
      scenario: scenario.name, scenarioFile: values.scenario, complete: !out.error, error: out.error ? out.error.message : null,
      // To repeat the run: this scenario (scenarioContent, its sha256) with these SIM_* values (simEnv),
      // on a fork of the same block. Only the in-memory pool repeats it exactly (README.md).
      scenarioSha256: crypto.createHash('sha256').update(scenarioText).digest('hex'), scenarioContent: JSON.parse(scenarioText), simEnv,
      expect: scenario.expect || null,
      fork: { url: provider.forkUrl, chainId: CHAIN_ID, forkBlockNumber: probe.forkBlockNumber, anvilPid: fork.anvilPid, startedAt: fork.startedAt || null },
      token: launch.token, poolId: launch.poolId, symbol: launch.symbol, bots: [wallets.bot.address.toLowerCase()],
      fromBlock, toBlock: head.block, startedAtBlock: started.block,
      warpedSec: out.warpedSec, clockAheadSec: head.time - Math.floor(Date.now() / 1000),
      settings: out.settings, settingsChanges: out.settingsChanges, startAt: out.startAt,
      detector: {
        rpc: provider.forkUrl, chainId: CHAIN_ID, forkBlockNumber: probe.forkBlockNumber,
        token: launch.token, poolId: launch.poolId, poolManager: launch.addresses.poolManager, hook: launch.hook, router: launch.addresses.router,
        fromBlock, toBlock: head.block,
        bots: [wallets.bot.address.toLowerCase()],
        wallets: Object.fromEntries(Object.entries(signers).map(([name, s]) => [name, s.address.toLowerCase()])),
        blocks: `read from fromBlock, never below forkBlockNumber + 1 (${probe.forkBlockNumber + 1}): blocks up to the fork block are the public chain's, served through the fork`,
        trader: 'tx.from of each swap transaction (the Swap event names the router)',
        funding: 'every wallet was funded with anvil_setBalance: no funding transfer is on chain, so there is no funder to trace',
        time: 'block timestamps: chain time, ahead of the wall clock by clockAheadSec. Never measure time in blocks: a warp is a single block, this fork mines one block a second, Elysium about ten',
        keep: 'the fork keeps this state only while it runs: fork.js --stop discards it',
      },
      warning: 'The support sim moved this fork\'s clock forward. Never start ELYMM on this fork: stop it (fork.js --stop) and start a new one.',
    });
    const reasons = summary.episodes.map((e) => `${e.id} ${e.endReason} after ${e.buys} buys (${e.spentHype} HYPE)`).join('; ');
    console.log(`support: ${out.error ? 'STOPPED' : 'done'}: ${summary.counts.swaps} swaps (${JSON.stringify(summary.counts.byLabel)}), ${summary.roundTrips.length} round trips; episodes: ${reasons || 'none'}`);
    console.log(`support: the bot activated ${summary.activations.length} times (${JSON.stringify(summary.counts.activateReasons)}); outside swaps stopped it ${JSON.stringify(summary.counts.stopSides)}`);
    console.log(`support: blocks ${summary.fromBlock}-${summary.toBlock}; the fork's clock is ${summary.clockAheadSec} s ahead of the wall clock: never start ELYMM on this fork`);
    console.log(`support: key in out/support-key.jsonl and out/support-key.csv, summary in out/support-summary.json, a copy kept in out/${summary.archive}; check it with supportCheck.js (a kept run: --run ${summary.archive})`);
    if (out.error) process.exitCode = 1;
  } finally {
    provider.destroy();
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err instanceof ForkGuardError ? err.message : err.stack || err.message);
    process.exit(1);
  });
}

module.exports = { walletsFor };
