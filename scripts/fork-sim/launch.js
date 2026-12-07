'use strict';
// Launch a test token on the fork through the real Montra factory, the way the owner's launch
// tooling does it (montra-launcher backend/src/jobs/preflight.js and launch.js): the menu row for
// (HYPE, tier, anti-snipe window); the token and pool predicted locally and by the factory, and
// the splitter too for a split; the creator's first buy quoted by the FirstBuySlippage probe and
// sent with a 99% minimum; the launch simulated from the owner wallet with the exact value; then
// sent, and its receipt checked against the predictions and a registry-known hook.
//
//   node scripts/fork-sim/launch.js [--route single|split] [--window 60] [--first-buy 0.1]
//        [--tier 3] [--name "Fork Sim"] [--symbol FSIM] [--config-id N]
//
//   --route single   the fee wallet is the only fee recipient (fee not locked: it can be lowered)
//   --route split    a FeeSplitter: bot 8,000 / fee wallet 2,000 (fee locked for good)
//   --window         anti-snipe seconds, one of Montra's 0, 5, 10, 30, 60, 300, 900, 1800
//                    (default 60: the shortest that still leaves time for snipers on 1 s blocks)
//
// Writes out/launch.json. The metadata URIs are placeholders: nothing is uploaded to Montra's API.
const { parseArgs } = require('node:util');
const { formatEther, getAddress, MaxUint256, parseEther } = require('ethers');
const { FILES, REGISTRY, writeJson } = require('./config');
const { connectFork, ForkGuardError } = require('./safety');
const { forkUrlFromArgs } = require('./fork');
const { loadWallets, signersFor } = require('./accounts');
const M = require('./montra');

const DEFAULTS = Object.freeze({ route: 'single', windowSec: 60, firstBuyHype: '0.1', tierPct: 3, name: 'Fork Sim', symbol: 'FSIM' });

// The fee route's recipients and shares (shared/feeRoute.js shapes: 'address' and 'split').
function feeRoute(route, wallets) {
  if (route === 'single') return { recipients: [getAddress(wallets.fee.address)], shares: [10000] };
  if (route === 'split') {
    const recipients = [getAddress(wallets.bot.address), getAddress(wallets.fee.address)];
    if (recipients[0] === recipients[1]) throw new Error('a split needs two different wallets');
    return { recipients, shares: [8000, 2000] };
  }
  throw new Error(`--route must be single or split, not "${route}"`);
}

async function launchToken({ provider, url, wallets, route = DEFAULTS.route, windowSec = DEFAULTS.windowSec, firstBuyHype = DEFAULTS.firstBuyHype, tierPct = DEFAULTS.tierPct, name = DEFAULTS.name, symbol = DEFAULTS.symbol, configId = null, outFile = FILES.launch, log = (l) => console.log(l) }) {
  const rpc = await M.readRpc(url);
  const signers = signersFor(provider, wallets);
  const owner = signers.owner;
  const addrs = await M.montraAddresses(rpc);
  const [[enabled], [launchFee]] = await M.callMany(rpc, [
    { to: addrs.factory, iface: M.FACTORY, fn: 'launchEnabled' },
    { to: addrs.factory, iface: M.FACTORY, fn: 'launchFee' },
  ]);
  if (!enabled) throw new Error('Montra has launches switched off at the fork block');

  let row;
  if (configId === null) {
    row = await M.findLaunchRow(rpc, addrs.factory, { tierPct, windowSec });
  } else {
    const [[c]] = await M.callMany(rpc, [{ to: addrs.factory, iface: M.FACTORY, fn: 'getConfig', args: [configId] }]);
    if (!c.exists || !c.enabled) throw new Error(`config ${configId} is not an enabled row`);
    row = { id: configId, quote: getAddress(c.quote), totalFeePips: Number(c.totalFeePips), totalFeeMinPips: Number(c.totalFeeMinPips), earlyBuyFeeStartPips: Number(c.earlyBuyFeeStartPips), earlyBuyFeeWindow: Number(c.earlyBuyFeeWindow), moduleSetId: Number(c.moduleSetId), baseSupply: BigInt(c.baseSupply) };
  }
  if (row.quote !== M.HYPE) throw new Error(`row ${row.id} is not HYPE-quoted`);
  const mods = await M.moduleSet(rpc, addrs.factory, row.moduleSetId);
  const { recipients, shares } = feeRoute(route, wallets);
  for (const r of recipients) {
    if ((await provider.getCode(r)) !== '0x') throw new Error(`fee recipient ${r} has code; run accounts.js first`);
  }
  log(`launch: row ${row.id}: HYPE, ${row.totalFeePips / 10000}% (floor ${row.totalFeeMinPips / 10000}%), anti-snipe ${row.earlyBuyFeeStartPips / 10000}% falling over ${row.earlyBuyFeeWindow}s; launch fee ${formatEther(launchFee)} HYPE`);

  // Predictions: the token locally and by the factory (they must agree), the pool, the splitter.
  const salt = M.newSalt();
  const token = M.predictTokenLocal({ factory: addrs.factory, sender: owner.address, salt, tokenMaster: mods.tokenMaster });
  const [[onChainToken]] = await M.callMany(rpc, [{ to: addrs.factory, iface: M.FACTORY, fn: 'predictTokenAddress', args: [owner.address, salt, row.id] }]);
  if (getAddress(onChainToken) !== token) throw new Error(`token prediction differs: local ${token}, factory ${onChainToken}`);
  const key = M.poolKeyFor({ quote: M.HYPE, token, hook: mods.hook });
  const poolId = M.poolIdOf(key);
  let splitter = null;
  if (recipients.length >= 2) {
    const [[s]] = await M.callMany(rpc, [{ to: addrs.factory, iface: M.FACTORY, fn: 'predictSplitterAddress', args: [row.id, poolId] }]);
    splitter = getAddress(s);
  }
  if ((await provider.getCode(token)) !== '0x') throw new Error(`the predicted token ${token} already has code`);

  const firstBuy = parseEther(String(firstBuyHype));
  const value = launchFee + firstBuy;
  const paramsFor = (minOut) => M.launchParams({
    name, symbol, metadataURI: `ipfs://fork-sim-placeholder/${symbol}`, logo: 'ipfs://fork-sim-placeholder/logo',
    description: 'A test token launched on a local anvil fork of Elysium by scripts/fork-sim.',
    configId: row.id, supply: row.baseSupply, salt, recipients, shares, firstBuyAmount: firstBuy, firstBuyMinOut: minOut,
  });
  const launchTx = (minOut) => ({ to: addrs.factory, data: M.FACTORY.encodeFunctionData('launch', [paramsFor(minOut)]), value });
  const call = (minOut) => ({ ...launchTx(minOut), from: owner.address });

  // The first buy's output: the launch with minOut = max reverts FirstBuySlippage(received, min).
  let expectedOut = 0n;
  if (firstBuy > 0n) {
    try {
      await provider.call(call(MaxUint256));
      throw new Error('the first-buy probe (minOut = max) did not revert');
    } catch (err) {
      const reason = M.revertName(err);
      const m = reason.match(/^FirstBuySlippage\((\d+), /);
      if (!m) throw new Error(`the first-buy probe reverted with ${reason}, not FirstBuySlippage`);
      expectedOut = BigInt(m[1]);
    }
  }
  const minOut = (expectedOut * 99n) / 100n;
  let simulated;
  try {
    simulated = M.FACTORY.decodeFunctionResult('launch', await provider.call(call(minOut)));
  } catch (err) {
    throw new Error(`the launch simulation reverted: ${M.revertName(err)}`);
  }
  if (getAddress(simulated[0]) !== token || simulated[1] !== poolId) throw new Error(`the simulation returned ${simulated[0]} / ${simulated[1]}, not the prediction`);
  log(`launch: predicted token ${token}, pool ${poolId}${splitter ? `, splitter ${splitter}` : ''}; first buy ${formatEther(firstBuy)} HYPE -> ${formatEther(expectedOut)} tokens (min ${formatEther(minOut)})`);

  const receipt = await M.sendTx(owner, launchTx(minOut), { label: 'launch' });
  const d = M.decodeLaunch(receipt, { factory: addrs.factory, poolManager: addrs.poolManager });
  if (d.token !== token || d.poolId !== poolId) throw new Error(`launched ${d.token} / ${d.poolId}, not the prediction`);
  if (!d.key || M.poolIdOf(d.key) !== poolId) throw new Error('the Initialize event does not hash to the launched pool');
  if (!(await M.isKnownHook(rpc, REGISTRY, d.key.hooks))) throw new Error(`hook ${d.key.hooks} is not one the registry names`);
  if (splitter && (!d.splitter || d.splitter.address !== splitter)) throw new Error(`the splitter deployed (${d.splitter && d.splitter.address}) is not the predicted ${splitter}`);
  const block = await provider.getBlock(receipt.blockNumber);
  const snipe = await M.antiSnipe(rpc, { lens: addrs.lens, hook: d.key.hooks, poolId });

  const record = {
    launchedAt: new Date().toISOString(),
    name, symbol,
    token: d.token,
    poolId,
    hook: d.key.hooks,
    key: d.key,
    quote: d.quote,
    quoteIsCurrency0: d.quoteIsCurrency0,
    supply: d.supply,
    addresses: { registry: REGISTRY, factory: addrs.factory, router: addrs.router, lens: addrs.lens, poolManager: addrs.poolManager, quoter: addrs.quoter, universalRouter: addrs.universalRouter, permit2: addrs.permit2 },
    route,
    feeRecipients: recipients,
    feeShares: shares,
    feeRecipient: d.feeRecipient,
    feeLocked: d.feeLocked,
    splitter: d.splitter ? d.splitter.address : null,
    configId: row.id,
    tierPct: row.totalFeePips / 10000,
    totalFeePips: row.totalFeePips,
    totalFeeMinPips: row.totalFeeMinPips,
    antiSnipe: { startPips: row.earlyBuyFeeStartPips, windowSec: row.earlyBuyFeeWindow, endsAt: snipe.endsAt },
    launchTx: receipt.hash,
    launchBlock: receipt.blockNumber,
    launchTime: block.timestamp,
    launchGas: receipt.gasUsed,
    firstBuyIn: d.firstBuyIn,
    firstBuyOut: d.firstBuyOut,
    wallets: { owner: wallets.owner.address, fee: wallets.fee.address, bot: wallets.bot.address, feeIsOwner: Boolean(wallets.feeIsOwner) },
  };
  writeJson(outFile, record);
  log(`launch: ${symbol} ${d.token} launched in block ${receipt.blockNumber} (time ${block.timestamp}), gas ${receipt.gasUsed}`);
  log(`launch: pool ${poolId}, hook ${d.key.hooks}, router ${addrs.router}`);
  log(`launch: fee recipient ${d.feeRecipient}${d.splitter ? ` (splitter: ${d.splitter.recipients.join(' / ')} = ${d.splitter.shares.join(' / ')})` : ''}, fee locked ${d.feeLocked}`);
  log(`launch: creator's first buy ${formatEther(d.firstBuyIn)} HYPE -> ${formatEther(d.firstBuyOut)} tokens`);
  log(`launch: anti-snipe buy fee now ${snipe.currentBuyFeeRate / 10000}% (pool fee ${row.totalFeePips / 10000}%), until ${snipe.endsAt} (launch time + ${snipe.endsAt - block.timestamp}s)`);
  return record;
}

async function main() {
  const { values } = parseArgs({
    options: {
      route: { type: 'string', default: DEFAULTS.route },
      window: { type: 'string', default: String(DEFAULTS.windowSec) },
      'first-buy': { type: 'string', default: DEFAULTS.firstBuyHype },
      tier: { type: 'string', default: String(DEFAULTS.tierPct) },
      name: { type: 'string', default: DEFAULTS.name },
      symbol: { type: 'string', default: DEFAULTS.symbol },
      'config-id': { type: 'string' },
      rpc: { type: 'string' },
    },
  });
  const url = forkUrlFromArgs(values.rpc);
  const provider = await connectFork(url);
  try {
    await launchToken({
      provider, url: provider.forkUrl, wallets: loadWallets(), route: values.route, windowSec: Number(values.window),
      firstBuyHype: values['first-buy'], tierPct: Number(values.tier), name: values.name, symbol: values.symbol,
      configId: values['config-id'] === undefined ? null : Number(values['config-id']),
    });
    console.log('launch: wrote out/launch.json');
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

module.exports = { launchToken, feeRoute, DEFAULTS };
