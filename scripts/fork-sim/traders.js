'use strict';
// Outside traders on the fork (README.md, "traders.js"): real swaps through the same LaunchRouter
// ELYMM uses (swapExactIn, HYPE in as value, sells after an approval), driven by a scenario file
// (scenario.default.json): snipers inside the anti-snipe window, a dump, a pause, recovery buys, a
// quiet period, the owner wallet's own trades, dust under 0.015 HYPE.
//
//   node scripts/fork-sim/traders.js [--scenario <file>] [--time-scale 1] [--repeat 1]
//        [--slippage-bps 1000] [--append]
//
//   --time-scale  multiplies every gapSec and waitSec (0.1 for a quick run); the anti-snipe window
//                 is waited out on the chain clock whatever the scale
//   --repeat      runs the phases after the window N times (a longer rehearsal)
//
// Every swap is printed and appended to out/swaps.jsonl: wallet, side, HYPE amount (paid for a
// buy, received for a sell), tokens, the pool-side HYPE amount ELYMM reads from the PoolManager's
// Swap event, the hook's fee, block, time, and whether it landed inside the anti-snipe window, was
// the owner's, or was dust. The bot wallet never trades here: it is ELYMM's.
const fs = require('node:fs');
const path = require('node:path');
const { parseArgs } = require('node:util');
const { formatEther, getAddress, parseEther } = require('ethers');
const { FILES, outPath, readJson, sleep, toJson } = require('./config');
const { connectFork, ForkGuardError } = require('./safety');
const { forkUrlFromArgs } = require('./fork');
const { loadWallets, signersFor } = require('./accounts');
const M = require('./montra');

const DEFAULT_SCENARIO = path.join(__dirname, 'scenario.default.json');
// ELYMM's OUTSIDE_SWAP_MIN_QUOTE default: a swap that moved less HYPE is not an outside trade.
const DUST_HYPE = 0.015;
const DEADLINE_SEC = 120;

function loadScenario(file = DEFAULT_SCENARIO) {
  const s = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!s || !Array.isArray(s.phases) || !s.phases.length) throw new Error(`${file}: a scenario needs a non-empty "phases" list`);
  s.phases.forEach((p, i) => {
    const at = `${file}: phase ${i + 1} (${p.name || 'unnamed'})`;
    if (!p.name) throw new Error(`${at}: no name`);
    const kinds = [p.trades !== undefined, p.waitSec !== undefined, p.waitFor !== undefined].filter(Boolean).length;
    if (kinds !== 1) throw new Error(`${at}: give exactly one of trades, waitSec, waitFor`);
    if (p.waitFor !== undefined && p.waitFor !== 'window-end') throw new Error(`${at}: waitFor can only be "window-end"`);
    if (p.waitSec !== undefined && !(Number(p.waitSec) >= 0)) throw new Error(`${at}: waitSec must be 0 or more`);
    for (const [k, t] of (p.trades || []).entries()) {
      const where = `${at}, trade ${k + 1}`;
      if (!/^(owner|fee|trader\d+)$/.test(String(t.wallet))) throw new Error(`${where}: wallet must be owner, fee or traderN (the bot wallet is ELYMM's)`);
      if (t.side === 'buy' && !(Number(t.hype) > 0)) throw new Error(`${where}: a buy needs hype > 0`);
      if (t.side === 'sell' && !((Number(t.pct) > 0 && Number(t.pct) <= 100) !== (Number(t.hype) > 0))) throw new Error(`${where}: a sell needs pct (0-100] or hype > 0, not both`);
      if (t.side !== 'buy' && t.side !== 'sell') throw new Error(`${where}: side must be buy or sell`);
    }
  });
  return s;
}

function walletFor(name, { signers, wallets }) {
  if (name === 'owner') return { signer: signers.owner, label: 'owner', excluded: true };
  if (name === 'fee') return { signer: signers.fee, label: 'fee', excluded: true };
  const i = Number(/^trader(\d+)$/.exec(name)[1]) - 1;
  if (!signers.traders[i]) throw new Error(`the scenario names ${name}, but accounts.js made ${wallets.traders.length} traders`);
  return { signer: signers.traders[i], label: name, excluded: false };
}

const hypeOf = (wei) => Number(formatEther(wei));

async function tokenBalance(rpc, token, address) {
  const [b] = await M.callView(rpc, { to: token, iface: M.ERC20, fn: 'balanceOf', args: [address] });
  return BigInt(b);
}

// The tokens that should sell for about `hype` HYPE now: one probe quote, scaled (dust-sized sells).
async function tokensForHype(rpc, launch, hype, balance) {
  if (balance === 0n) return 0n;
  const probe = balance < 10n ** 21n ? balance : 10n ** 21n;
  const out = await M.quote(rpc, { router: launch.addresses.router, key: launch.key, quoteIsCurrency0: launch.quoteIsCurrency0, side: 'sell', amountIn: probe });
  if (out === 0n) return 0n;
  const want = (probe * parseEther(String(hype))) / out;
  return want > balance ? balance : want;
}

// What the swap's receipt says: the router's Swapped, the pool's Swap, the hook's FeeAccrued.
function readSwapReceipt(receipt, launch) {
  let swapped = null;
  let poolSwap = null;
  let fee = null;
  for (const log of receipt.logs) {
    const at = getAddress(log.address);
    try {
      if (at === getAddress(launch.addresses.router)) {
        const p = M.ROUTER.parseLog(log);
        if (p && p.name === 'Swapped' && p.args.poolId === launch.poolId) swapped = p.args;
      } else if (at === getAddress(launch.addresses.poolManager)) {
        const p = M.POOL_MANAGER.parseLog(log);
        if (p && p.name === 'Swap' && p.args.id === launch.poolId) poolSwap = p.args;
      } else if (at === getAddress(launch.hook)) {
        const p = M.HOOK.parseLog(log);
        if (p && p.name === 'FeeAccrued' && p.args.poolId === launch.poolId) fee = p.args;
      }
    } catch { /* another event */ }
  }
  if (!swapped || !poolSwap) throw new Error(`swap ${receipt.hash}: no Swapped/Swap event for the pool in its receipt`);
  const abs = (x) => (x < 0n ? -x : x);
  const quoteSide = launch.quoteIsCurrency0 ? poolSwap.amount0 : poolSwap.amount1;
  return {
    amountIn: BigInt(swapped.amountIn),
    amountOut: BigInt(swapped.amountOut),
    poolQuote: abs(BigInt(quoteSide)),
    feeRaw: fee ? BigInt(fee.fee) : null,
  };
}

async function ensureApproval({ rpc, signer, launch, amount, log }) {
  const [allowance] = await M.callView(rpc, { to: launch.token, iface: M.ERC20, fn: 'allowance', args: [signer.address, launch.addresses.router] });
  if (BigInt(allowance) >= amount) return null;
  const receipt = await M.sendTx(signer, M.approveTx({ token: launch.token, spender: launch.addresses.router }), { label: 'approve' });
  log(`traders:      ${signer.address.slice(0, 10)} approved the router (block ${receipt.blockNumber})`);
  return receipt;
}

// One trade. Returns the swap record (also appended to out/swaps.jsonl by the caller).
async function trade({ rpc, provider, launch, who, t, phase, slippageBps, log }) {
  const { signer, label, excluded } = who;
  let amountIn;
  if (t.side === 'buy') {
    amountIn = parseEther(String(t.hype));
  } else {
    const balance = await tokenBalance(rpc, launch.token, signer.address);
    amountIn = t.pct !== undefined
      ? (Number(t.pct) >= 100 ? balance : (balance * BigInt(Math.round(Number(t.pct) * 100))) / 10000n)
      : await tokensForHype(rpc, launch, t.hype, balance);
    if (amountIn === 0n) throw new Error(`${label} has no ${launch.symbol} to sell`);
    await ensureApproval({ rpc, signer, launch, amount: amountIn, log });
  }
  const [head, snipe] = await Promise.all([provider.getBlock('latest'), M.antiSnipe(rpc, { lens: launch.addresses.lens, hook: launch.hook, poolId: launch.poolId })]);
  const expected = await M.quote(rpc, { router: launch.addresses.router, key: launch.key, quoteIsCurrency0: launch.quoteIsCurrency0, side: t.side, amountIn });
  const minOut = (expected * BigInt(10000 - slippageBps)) / 10000n;
  const tx = M.swapTx({ router: launch.addresses.router, key: launch.key, quoteIsCurrency0: launch.quoteIsCurrency0, side: t.side, amountIn, minOut, recipient: signer.address, deadline: BigInt(head.timestamp + DEADLINE_SEC) });
  const receipt = await M.sendTx(signer, tx, { label: `${label} ${t.side}` });
  const r = readSwapReceipt(receipt, launch);
  const block = await provider.getBlock(receipt.blockNumber);
  const hypeRaw = t.side === 'buy' ? r.amountIn : r.amountOut;
  const tokensRaw = t.side === 'buy' ? r.amountOut : r.amountIn;
  return {
    phase,
    wallet: label,
    address: signer.address,
    side: t.side,
    hype: formatEther(hypeRaw),
    tokens: formatEther(tokensRaw),
    poolQuoteHype: formatEther(r.poolQuote),
    hookFeeHype: r.feeRaw === null ? null : formatEther(r.feeRaw),
    buyFeePipsBefore: t.side === 'buy' ? snipe.currentBuyFeeRate : null,
    block: receipt.blockNumber,
    time: block.timestamp,
    timeIso: new Date(block.timestamp * 1000).toISOString(),
    inWindow: block.timestamp < launch.antiSnipe.endsAt,
    owner: excluded,
    dust: hypeOf(r.poolQuote) < DUST_HYPE,
    tx: receipt.hash,
    gasUsed: receipt.gasUsed,
  };
}

async function waitForWindowEnd({ rpc, provider, launch, log }) {
  const { endsAt } = await M.antiSnipe(rpc, { lens: launch.addresses.lens, hook: launch.hook, poolId: launch.poolId });
  const end = Math.max(endsAt, launch.antiSnipe.endsAt || 0);
  if (!end) return;
  let said = false;
  for (;;) {
    const b = await provider.getBlock('latest');
    if (b.timestamp >= end) break;
    if (!said) { log(`traders: waiting ${end - b.timestamp}s on the chain clock for the anti-snipe window to end`); said = true; }
    await sleep(500);
  }
  // One more block: the next swap lands at or after the end.
  const from = await provider.getBlockNumber();
  while ((await provider.getBlockNumber()) <= from) await sleep(200);
}

function describe(s, i, symbol) {
  const tag = [s.inWindow ? `anti-snipe ${(s.buyFeePipsBefore || 0) / 10000}%` : null, s.owner ? 'OWNER (excluded)' : null, s.dust ? 'dust' : null].filter(Boolean).join(', ');
  const tok = Number(s.tokens).toLocaleString('en-US', { maximumFractionDigits: 0 });
  return `traders: #${String(i).padStart(2, '0')} ${s.phase.padEnd(9)} ${s.wallet.padEnd(8)} ${s.side.padEnd(4)} ${Number(s.hype).toFixed(6)} HYPE ${s.side === 'buy' ? '->' : '<-'} ${tok} ${symbol}  pool ${Number(s.poolQuoteHype).toFixed(6)}  block ${s.block} ${s.timeIso}${tag ? `  [${tag}]` : ''}`;
}

// Runs the scenario. Returns { swaps, failures, startedAt, endedAt }.
async function runScenario({ provider, url, wallets, launch, scenario, timeScale = 1, repeat = 1, slippageBps = 1000, append = false, log = (l) => console.log(l) }) {
  if (!(timeScale >= 0)) throw new Error('--time-scale must be 0 or more');
  if (!(Number.isInteger(repeat) && repeat >= 1)) throw new Error('--repeat must be a whole number, at least 1');
  if (!(Number.isInteger(slippageBps) && slippageBps >= 0 && slippageBps < 10000)) throw new Error('--slippage-bps must be 0 to 9999');
  const rpc = await M.readRpc(url);
  const signers = signersFor(provider, wallets);
  const file = outPath(FILES.swaps);
  if (!append) fs.writeFileSync(file, '');
  const swaps = [];
  const failures = [];
  const startedAt = new Date().toISOString();
  const windowAt = scenario.phases.findIndex((p) => p.waitFor === 'window-end');
  const before = windowAt < 0 ? [] : scenario.phases.slice(0, windowAt + 1);
  const after = windowAt < 0 ? scenario.phases : scenario.phases.slice(windowAt + 1);
  const phases = [...before, ...Array.from({ length: repeat }, () => after).flat()];
  log(`traders: scenario "${scenario.name}" on ${launch.symbol} ${launch.token}, ${phases.length} phases, time scale ${timeScale}`);
  for (const p of phases) {
    if (p.waitFor === 'window-end') { await waitForWindowEnd({ rpc, provider, launch, log }); log(`traders: --- ${p.name}: ${p.note || ''}`); continue; }
    if (p.waitSec !== undefined) {
      const ms = Math.round(Number(p.waitSec) * timeScale * 1000);
      log(`traders: --- ${p.name}: ${p.note || ''} (${(ms / 1000).toFixed(1)}s)`);
      await sleep(ms);
      continue;
    }
    log(`traders: --- ${p.name}: ${p.note || ''}`);
    for (const t of p.trades) {
      await sleep(Math.round(Number(p.gapSec || 0) * timeScale * 1000));
      const who = walletFor(t.wallet, { signers, wallets });
      try {
        const s = await trade({ rpc, provider, launch, who, t, phase: p.name, slippageBps, log });
        swaps.push(s);
        fs.appendFileSync(file, `${toJson(s).replace(/\s*\n\s*/g, ' ')}\n`);
        log(describe(s, swaps.length, launch.symbol));
      } catch (err) {
        failures.push({ phase: p.name, wallet: t.wallet, side: t.side, error: err.message });
        log(`traders: FAILED ${p.name} ${t.wallet} ${t.side}: ${err.message}`);
      }
    }
  }
  const endedAt = new Date().toISOString();
  const count = (f) => swaps.filter(f).length;
  log(`traders: done: ${swaps.length} swaps (${count((s) => s.side === 'buy')} buys, ${count((s) => s.side === 'sell')} sells; ${count((s) => s.inWindow)} in the anti-snipe window, ${count((s) => s.owner)} by the owner, ${count((s) => s.dust)} dust), ${failures.length} failed; log in out/swaps.jsonl`);
  return { swaps, failures, startedAt, endedAt };
}

async function main() {
  const { values } = parseArgs({
    options: {
      scenario: { type: 'string', default: DEFAULT_SCENARIO },
      'time-scale': { type: 'string', default: '1' },
      repeat: { type: 'string', default: '1' },
      'slippage-bps': { type: 'string', default: '1000' },
      append: { type: 'boolean', default: false },
      rpc: { type: 'string' },
    },
  });
  const url = forkUrlFromArgs(values.rpc);
  const provider = await connectFork(url);
  try {
    const out = await runScenario({
      provider, url: provider.forkUrl, wallets: loadWallets(), launch: readJson(FILES.launch), scenario: loadScenario(values.scenario),
      timeScale: Number(values['time-scale']), repeat: Number(values.repeat), slippageBps: Number(values['slippage-bps']), append: values.append,
    });
    if (out.failures.length) process.exitCode = 1;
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

module.exports = { runScenario, loadScenario, trade, readSwapReceipt, DEFAULT_SCENARIO, DUST_HYPE };
