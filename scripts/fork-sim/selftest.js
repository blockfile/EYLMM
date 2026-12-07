'use strict';
// The harness's self-test (README.md, "Self-test"): every piece, on a fresh fork, with evidence.
//
//   node scripts/fork-sim/selftest.js [--window 60] [--time-scale 0.1] [--skip-split]
//
//   1. the guard refuses the public RPC (before any request), other hosts, ports, schemes, paths
//      and credentials, and local nodes that are not anvil; it accepts the fork. The same inside a
//      process started the way ELYMM is (elymmGuard.js preloaded, ELYMM's own createRpc): the public
//      RPC, other ports and hosts, raw sockets, http(s) and WebSocket refused; a node that is not
//      anvil, or another fork, ends the process; a redirect is never followed
//   2. the fork starts on chain 99901 with the ArbSys stand-in and the base fee held at 0.5 gwei
//   3. the wallets: code cleared, balances set
//   4. a launch (3%, single recipient = the fee wallet, a 60 s window), read back with ELYMM's
//      own pool and registry code; the anti-snipe buy fee above the pool fee right after launch
//   5. the trader scenario: 20+ swaps; the buy fee back at the pool fee after the window; the
//      swaps seen by ELYMM's log scan with their traders
//   6. token.burn from a holder: Transfer to the zero address, the supply down by the amount
//   7. LaunchHook.claim(poolId, fee wallet) from the fee wallet pays HYPE; another caller is refused
//   8. a second launch with the split route (bot 8,000 / fee 2,000): distribute, then the bot's collect
//   9. the sim env for ELYMM, accepted by ELYMM's own loadConfig; the launch spec, made only for the
//      fork it was probed and matched to, with the guard preloaded (not started); inside a process
//      started from that spec, reads reach the fork and a send is probed first; the fork's anvil is
//      recognised by its command line and start time, and nothing else is
//  10. the fork is stopped (also on a failure): no anvil left, the port free
// Evidence goes to out/selftest.json.
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { parseArgs } = require('node:util');
const { Contract, formatEther, ZeroAddress, getAddress } = require('ethers');
const { PUBLIC_RPC, FILES, forkPort, writeJson, sleep } = require('./config');
const { checkUrl, assertLocalFork, ForkGuardError } = require('./safety');
const { startFork, portInUse } = require('./fork');
const { createWallets, fundWallets, signersFor } = require('./accounts');
const { launchToken } = require('./launch');
const { runScenario, loadScenario } = require('./traders');
const { readBack, readSwapLogs } = require('./readback');
const {
  simEnv, assertSimEnvSafe, writeSimEnv, validateWithElymm, elymmLaunchSpec, ELYMM_CWD,
} = require('./simenv');
const { identify, expectAnvil, GUARD_JS } = require('./procs');
const M = require('./montra');

const GUARD_CHECK_JS = path.join(__dirname, 'elymmGuardCheck.js');
const CHAIN_HEX = '0x1863d';

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`);
  return Boolean(ok);
}

// A local JSON-RPC server that is not anvil: it answers what `answers` gives, errors otherwise.
// redirectTo: any other method gets a 308 to that URL instead. requests: every method asked.
function fakeNode(answers, { redirectTo = null } = {}) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let msg = {};
      try { msg = JSON.parse(body); } catch { /* empty */ }
      requests.push(msg.method);
      const has = Object.prototype.hasOwnProperty.call(answers, msg.method);
      if (!has && redirectTo) {
        res.statusCode = 308;
        res.setHeader('location', redirectTo);
        res.end();
        return;
      }
      const out = has ? { jsonrpc: '2.0', id: msg.id, result: answers[msg.method] } : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `the method ${msg.method} does not exist/is not available` } };
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(out));
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, requests })));
}

// What a fake anvil says when probed, as a fork of `forkBlock`.
const anvilAnswers = (forkBlock) => ({
  anvil_nodeInfo: { environment: { chainId: 99901 }, forkConfig: { forkUrl: 'https://example.invalid', forkBlockNumber: forkBlock }, currentBlockNumber: forkBlock },
  web3_clientVersion: 'anvil/v1.7.1',
  eth_chainId: CHAIN_HEX,
});

async function refuses(fn) {
  try { await fn(); return null; } catch (err) { return err instanceof ForkGuardError ? err.message : `not a guard error: ${err.message}`; }
}

// The few OS variables a node child needs (as elymmLaunchSpec passes them), nothing else.
function osEnv() {
  const out = {};
  for (const k of ['PATH', 'Path', 'SYSTEMROOT', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'HOME', 'USERPROFILE']) if (process.env[k] !== undefined) out[k] = process.env[k];
  return out;
}

// elymmGuardCheck.js in a process started the way elymm.js starts ELYMM. → { status, out, err }.
// Async (the fake nodes answer from this process's event loop).
function runGuarded(env, steps, { nodeArgs = ['--require', GUARD_JS] } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, GUARD_CHECK_JS, steps.join(',')], { cwd: ELYMM_CWD, env, windowsHide: true });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on('close', (status) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(out.trim().split('\n').pop()); } catch { parsed = null; }
      resolve({ status, out: parsed, err: err.trim() });
    });
  });
}

// 1b. The guard inside a process started the way ELYMM is, against fake local nodes (no fork yet).
async function elymmGuardChecks() {
  fs.mkdirSync(ELYMM_CWD, { recursive: true });
  const envFor = (port, block = 123) => ({
    ...osEnv(),
    MONTRA_RPC_URL: `http://127.0.0.1:${port}`, READ_RPC_URL: `http://127.0.0.1:${port}`,
    FORKSIM_FORK_URL: `http://127.0.0.1:${port}`, FORKSIM_FORK_PORT: String(port), FORKSIM_FORK_BLOCK: String(block),
  });
  const trap = await fakeNode({});
  const anvilish = await fakeNode(anvilAnswers(123), { redirectTo: `http://127.0.0.1:${trap.port}/` });
  const geth = await fakeNode({ eth_chainId: CHAIN_HEX, web3_clientVersion: 'Geth/v1.14' });
  const otherFork = await fakeNode(anvilAnswers(999));
  try {
    // Everything that must be refused, plus a read and a send that the fake anvil redirects.
    const r = await runGuarded(envFor(anvilish.port), ['public', 'other-port', 'other-host', 'net', 'tls', 'http', 'https', 'ws', 'block', 'send']);
    const res = (r.out && r.out.results) || {};
    const refusedSteps = ['public', 'other-port', 'other-host', 'net', 'tls', 'http', 'https', 'ws'];
    const allRefused = refusedSteps.every((s) => res[s] && !res[s].ok && res[s].guard && res[s].forwarded === 0);
    check('ELYMM under the guard: public RPC, other ports and hosts, raw sockets, http(s) and WebSocket refused before any request', r.status === 0 && allRefused,
      refusedSteps.map((s) => `${s}: ${res[s] ? (res[s].guard ? 'refused' : res[s].error || 'NOT refused') : 'no result'}`).join('; '));
    const redirectsRefused = ['block', 'send'].every((s) => res[s] && !res[s].ok && /redirect/i.test(`${res[s].cause} ${res[s].error}`));
    check('ELYMM under the guard: a redirect is never followed (the redirect target got nothing), and a send is probed first', r.status === 0 && redirectsRefused && trap.requests.length === 0 && res.send && res.send.probes === 1,
      `block: ${res.block && res.block.cause}; send: ${res.send && res.send.cause} after ${res.send && res.send.probes} probe; requests at the redirect target: ${trap.requests.length}; guard stats ${JSON.stringify(r.out && r.out.stats)}`);
    // A node at the fork URL that is not anvil, or another fork: the process ends (exit 3).
    const g = await runGuarded(envFor(geth.port), ['read']);
    check('ELYMM under the guard: a node that is not anvil ends the process before ELYMM\'s own request goes out', g.status === 3 && /not an anvil node/.test(g.err) && !geth.requests.includes('eth_chainId'),
      `exit ${g.status}; ${g.err.split('\n').pop()}`);
    const f = await runGuarded(envFor(otherFork.port, 123), ['read']);
    check('ELYMM under the guard: another fork (another fork block) ends the process', f.status === 3 && /not the fork ELYMM was started on/.test(f.err), `exit ${f.status}; ${f.err.split('\n').pop()}`);
    // Started any other way: no settings, another node flag, NODE_OPTIONS.
    const noBlock = envFor(anvilish.port);
    delete noBlock.FORKSIM_FORK_BLOCK;
    const a = await runGuarded(noBlock, ['read']);
    const b = await runGuarded(envFor(anvilish.port), ['read'], { nodeArgs: ['--require', GUARD_JS, '--no-warnings'] });
    const c = await runGuarded({ ...envFor(anvilish.port), NODE_OPTIONS: '--no-deprecation' }, ['read']);
    const d = await runGuarded({ ...envFor(anvilish.port), MONTRA_RPC_URL: PUBLIC_RPC }, ['read']);
    check('ELYMM under the guard: refuses to start without its settings, with another node flag, with NODE_OPTIONS, or with an RPC URL that is not the fork', [a, b, c, d].every((x) => x.status === 3),
      [a, b, c, d].map((x) => `exit ${x.status}: ${x.err.split('\n').pop()}`).join(' | '));
  } finally {
    for (const n of [trap, anvilish, geth, otherFork]) n.server.close();
  }
}

// The decoded revert of an eth_call, or null when it does not revert.
async function revertOf(provider, tx) {
  try { await provider.call(tx); return null; } catch (err) { return M.revertName(err); }
}

// 1. The guard, before any fork exists.
async function guardChecks() {
  const port = forkPort();
  let fetches = 0;
  const realFetch = globalThis.fetch;
  // Counts, and never calls through: whatever the guard does, no request leaves this test.
  globalThis.fetch = async () => { fetches += 1; throw new Error('selftest stub: no request is made here'); };
  try {
    const why = await refuses(() => assertLocalFork(PUBLIC_RPC));
    check('guard refuses the public RPC URL, before any request', why && fetches === 0, `${why} (requests made: ${fetches})`);
    const bad = [
      `https://127.0.0.1:${port}`, `http://127.0.0.1:${port + 1}`, 'http://127.0.0.1', `http://10.0.0.5:${port}`,
      `http://localhost.example.com:${port}`, `http://user:pw@127.0.0.1:${port}`, `http://127.0.0.1:${port}/some/key`, `http://127.0.0.1:${port}?key=1`,
    ];
    const refused = bad.filter((u) => { try { checkUrl(u); return false; } catch (e) { return e instanceof ForkGuardError; } });
    check('guard refuses other schemes, hosts, ports, credentials, paths and queries', refused.length === bad.length && fetches === 0, `${refused.length}/${bad.length} refused, requests made: ${fetches}`);
  } finally {
    globalThis.fetch = realFetch;
  }
  const cases = [
    ['a local node without anvil_nodeInfo', { eth_chainId: '0x1863d', web3_clientVersion: 'Geth/v1.14' }],
    ['a local node that is not anvil by name', { anvil_nodeInfo: { environment: { chainId: 99901 } }, web3_clientVersion: 'Nitro/v3', eth_chainId: '0x1863d' }],
    ['a local anvil on another chain', { anvil_nodeInfo: { environment: { chainId: 1 } }, web3_clientVersion: 'anvil/v1.7.1', eth_chainId: '0x1' }],
  ];
  for (const [label, answers] of cases) {
    const { server, port: p } = await fakeNode(answers);
    try {
      const why = await refuses(() => assertLocalFork(`http://127.0.0.1:${p}`, { port: p }));
      check(`guard refuses ${label}`, why, why || 'accepted');
    } finally {
      server.close();
    }
  }
  // A node that redirects: refused, and the redirect target is asked nothing.
  const trap = await fakeNode(anvilAnswers(123));
  const redirecting = await fakeNode({}, { redirectTo: `http://127.0.0.1:${trap.port}/` });
  try {
    const why = await refuses(() => assertLocalFork(`http://127.0.0.1:${redirecting.port}`, { port: redirecting.port }));
    check('guard refuses a node that redirects, and does not follow the redirect', why && /redirect/.test(why) && trap.requests.length === 0, `${why || 'accepted'} (requests at the redirect target: ${trap.requests.length})`);
  } finally {
    trap.server.close();
    redirecting.server.close();
  }
  await elymmGuardChecks();
}

async function selfTest({ windowSec = 60, timeScale = 0.1, skipSplit = false }) {
  const evidence = { startedAt: new Date().toISOString(), windowSec, timeScale };
  await guardChecks();

  const port = forkPort();
  if (await portInUse(port)) throw new Error(`port ${port} is in use: stop the other fork first (node scripts/fork-sim/fork.js --stop)`);
  const fork = await startFork({});
  try {
    const { provider, url } = fork;
    // 2. The fork.
    const chainHex = await provider.send('eth_chainId', []);
    const info = await provider.send('anvil_nodeInfo', []);
    check('fork answers chain id 99901', chainHex === '0x1863d' && info.environment.chainId === 99901, `eth_chainId ${chainHex}, anvil_nodeInfo chainId ${info.environment.chainId}, fork block ${info.forkConfig.forkBlockNumber}`);
    const probe = await assertLocalFork(url);
    check('guard accepts the fork', probe.chainId === 99901 && /^anvil\//.test(probe.version), `${probe.version} at ${url}`);
    check('ArbSys stand-in answers on the fork', fork.mocks[0] && fork.mocks[0].checked.arbChainID === 99901, fork.mocks[0].checked);
    await sleep(4500);
    const head = await provider.getBlockNumber();
    const mined = [];
    for (let n = Math.max(info.forkConfig.forkBlockNumber + 1, head - 4); n <= head; n += 1) mined.push(await provider.getBlock(n));
    const gaps = mined.slice(1).map((b, i) => b.timestamp - mined[i].timestamp);
    check('one block a second, each at 0.5 gwei base fee, as on Elysium', mined.length >= 3 && mined.every((b) => b.baseFeePerGas === 500_000_000n) && gaps.every((g) => g >= 1 && g <= 2),
      `blocks ${mined[0].number}-${head}: base fees ${[...new Set(mined.map((b) => String(b.baseFeePerGas)))].join(', ')} wei, gaps ${gaps.join(', ')} s`);
    evidence.fork = { url, chainId: 99901, forkBlock: info.forkConfig.forkBlockNumber, anvil: probe.version };

    // 3. Wallets.
    const wallets = createWallets({ traders: 6 });
    writeJson(FILES.wallets, wallets);
    const funded = await fundWallets(provider, wallets);
    check('test wallets: code cleared, balances set', funded.length === 9, funded.map((w) => `${w.label} ${w.hype}`).join(', '));
    const signers = signersFor(provider, wallets);

    // 4. Launch, read back with ELYMM's code, the anti-snipe fee.
    const launch = await launchToken({ provider, url, wallets, route: 'single', windowSec });
    const rpc = await M.readRpc(url);
    const snipe0 = await M.antiSnipe(rpc, { lens: launch.addresses.lens, hook: launch.hook, poolId: launch.poolId });
    const rb = await readBack({ url, launch });
    check('launch: 3% tier, single recipient = fee wallet, fee not locked', launch.totalFeePips === 30000 && getAddress(launch.feeRecipient) === getAddress(wallets.fee.address) && launch.feeLocked === false, `row ${launch.configId}, recipient ${launch.feeRecipient}, token ${launch.token}`);
    check('pool reads back with ELYMM resolvePool/readPool', rb.ok, { checks: rb.checks, poolId: rb.pool.poolId, mid: rb.state.mid, tick: rb.state.tick });
    check('anti-snipe buy fee above the pool fee right after launch', snipe0.currentBuyFeeRate > launch.totalFeePips && rb.state.buyFee > rb.state.totalFee,
      `hook.currentBuyFeeRate ${snipe0.currentBuyFeeRate} pips, ELYMM readPool buyFee ${rb.state.buyFee} vs totalFee ${rb.state.totalFee}; schedule ${snipe0.startPips} -> ${snipe0.endPips} pips, ${snipe0.startsAt} to ${snipe0.endsAt}`);
    evidence.launch = launch;
    evidence.antiSnipeAtLaunch = { ...snipe0, readPoolBuyFee: rb.state.buyFee, readPoolTotalFee: rb.state.totalFee, blockTime: rb.state.blockTime };

    // 5. The trader scenario.
    const run = await runScenario({ provider, url, wallets, launch, scenario: loadScenario(), timeScale });
    const inWindow = run.swaps.filter((s) => s.inWindow);
    check('20+ trader swaps went through', run.swaps.length >= 20 && run.failures.length === 0, `${run.swaps.length} swaps, ${run.failures.length} failed: ${JSON.stringify(run.failures)}`);
    check('snipers landed inside the window and paid the anti-snipe fee', inWindow.length >= 1 && inWindow.every((s) => s.buyFeePipsBefore > launch.totalFeePips),
      inWindow.map((s) => `${s.wallet} at ${s.time}: ${s.buyFeePipsBefore} pips`).join('; '));
    check('owner and dust trades are in the mix', run.swaps.some((s) => s.owner) && run.swaps.some((s) => s.dust), `${run.swaps.filter((s) => s.owner).length} owner, ${run.swaps.filter((s) => s.dust).length} dust`);
    const snipe1 = await M.antiSnipe(rpc, { lens: launch.addresses.lens, hook: launch.hook, poolId: launch.poolId });
    const rb1 = await readBack({ url, launch });
    check('anti-snipe buy fee falls to the pool fee after the window', snipe1.currentBuyFeeRate === launch.totalFeePips && rb1.state.buyFee === rb1.state.totalFee && rb1.state.blockTime >= snipe1.endsAt,
      `hook.currentBuyFeeRate ${snipe1.currentBuyFeeRate} pips, ELYMM readPool buyFee ${rb1.state.buyFee} = totalFee ${rb1.state.totalFee} at ${rb1.state.blockTime} (window ended ${snipe1.endsAt})`);
    const logs = await readSwapLogs({ url, launch });
    const byTx = new Map(logs.swaps.map((l) => [l.tx.toLowerCase(), l]));
    const matched = run.swaps.filter((s) => { const l = byTx.get(s.tx.toLowerCase()); return l && l.trader === s.address.toLowerCase() && l.side === s.side; }).length;
    check('ELYMM-style log scan sees every swap with its trader and side', logs.swapLogs === run.swaps.length + 1 && logs.feeLogs === logs.swapLogs && logs.tradersKnown && matched === run.swaps.length,
      `${logs.swapLogs} Swap logs (the scenario's ${run.swaps.length} + the creator's first buy), ${logs.feeLogs} FeeAccrued, traders known ${logs.tradersKnown}, logs carry blockTimestamp: ${logs.swaps.every((s) => s.hasBlockTimestamp)}`);
    evidence.swaps = run.swaps;
    evidence.antiSnipeAfter = { ...snipe1, readPoolBuyFee: rb1.state.buyFee, readPoolTotalFee: rb1.state.totalFee };

    // 6. Burn.
    const holder = signers.traders[4];
    const tokenC = (s) => new Contract(launch.token, M.TOKEN, s);
    const before = await tokenC(provider).balanceOf(holder.address);
    const supply0 = await tokenC(provider).totalSupply();
    const amount = before / 10n;
    const burnRc = await M.sendTx(holder, { to: launch.token, data: M.TOKEN.encodeFunctionData('burn', [amount]), value: 0n }, { label: 'burn' });
    const burnLogs = burnRc.logs.filter((l) => getAddress(l.address) === getAddress(launch.token)).map((l) => { try { return M.TOKEN.parseLog(l); } catch { return null; } }).filter(Boolean);
    const toZero = burnLogs.find((p) => p.name === 'Transfer' && getAddress(p.args.from) === getAddress(holder.address) && p.args.to === ZeroAddress && p.args.value === amount);
    const supply1 = await tokenC(provider).totalSupply();
    check('token.burn(uint256) from a holder emits Transfer to the zero address', Boolean(toZero) && supply0 - supply1 === amount,
      `burned ${formatEther(amount)} ${launch.symbol} from ${holder.address} in block ${burnRc.blockNumber}; Transfer(${toZero ? `${toZero.args.from} -> ${toZero.args.to}, ${formatEther(toZero.args.value)}` : 'missing'}); totalSupply ${formatEther(supply0)} -> ${formatEther(supply1)}`);
    evidence.burn = { tx: burnRc.hash, holder: holder.address, amount, supplyBefore: supply0, supplyAfter: supply1 };

    // 7. Claim by the fee wallet.
    const [claimable] = await M.callView(rpc, { to: launch.addresses.lens, iface: M.LENS, fn: 'creatorClaimable', args: [launch.hook, launch.poolId] });
    const stranger = await revertOf(provider, { from: wallets.owner.address, to: launch.hook, data: M.HOOK.encodeFunctionData('claim', [launch.poolId, wallets.owner.address]) });
    const hypeBefore = await provider.getBalance(wallets.fee.address);
    const claimRc = await M.sendTx(signers.fee, { to: launch.hook, data: M.HOOK.encodeFunctionData('claim', [launch.poolId, wallets.fee.address]), value: 0n }, { label: 'claim' });
    const hypeAfter = await provider.getBalance(wallets.fee.address);
    const claimed = claimRc.logs.filter((l) => getAddress(l.address) === getAddress(launch.hook)).map((l) => { try { return M.HOOK.parseLog(l); } catch { return null; } }).find((p) => p && p.name === 'CreatorFeesClaimed');
    const gasCost = claimRc.gasUsed * claimRc.gasPrice;
    check('LaunchHook.claim(poolId, to) by the fee wallet pays HYPE', claimed && claimed.args.amount > 0n && hypeAfter - hypeBefore + gasCost === claimed.args.amount && claimed.args.amount === BigInt(claimable),
      `claimed ${claimed ? formatEther(claimed.args.amount) : 0} HYPE (lens creatorClaimable said ${formatEther(claimable)}); fee wallet +${formatEther(hypeAfter - hypeBefore)} HYPE after ${formatEther(gasCost)} gas; tx ${claimRc.hash}`);
    check('a claim by anyone else is refused', stranger && /NotRecipient/.test(stranger), stranger || 'accepted');
    evidence.claim = { tx: claimRc.hash, claimed: claimed ? claimed.args.amount : 0n, claimableBefore: claimable, gasCost };

    // 8. The split route.
    if (!skipSplit) {
      const split = await launchToken({ provider, url, wallets, route: 'split', windowSec: 5, firstBuyHype: '0.05', name: 'Fork Sim Split', symbol: 'FSPL', outFile: 'launch.split.json' });
      check('split launch: FeeSplitter bot 8,000 / fee 2,000, fee locked', split.splitter && getAddress(split.feeRecipient) === getAddress(split.splitter) && split.feeLocked === true
        && split.feeRecipients[0] === getAddress(wallets.bot.address) && split.feeShares.join('/') === '8000/2000', `splitter ${split.splitter}, token ${split.token}`);
      const splitScenario = { name: 'split-check', phases: [{ name: 'window-end', waitFor: 'window-end' }, { name: 'buys', gapSec: 0, trades: [{ wallet: 'trader1', side: 'buy', hype: 0.5 }, { wallet: 'trader2', side: 'buy', hype: 0.5 }] }] };
      const r2 = await runScenario({ provider, url, wallets, launch: split, scenario: splitScenario, timeScale: 0, append: true, log: () => {} });
      const splitter = (s) => new Contract(split.splitter, M.SPLITTER, s);
      const distRc = await M.sendTx(signers.bot, { to: split.splitter, data: M.SPLITTER.encodeFunctionData('distribute'), value: 0n }, { label: 'distribute' });
      const owedBot = await splitter(provider).owed(wallets.bot.address);
      const owedFee = await splitter(provider).owed(wallets.fee.address);
      const botBefore = await provider.getBalance(wallets.bot.address);
      const collRc = await M.sendTx(signers.bot, { to: split.splitter, data: M.SPLITTER.encodeFunctionData('collect', [wallets.bot.address, owedBot]), value: 0n }, { label: 'collect' });
      const botAfter = await provider.getBalance(wallets.bot.address);
      const total = owedBot + owedFee;
      check('splitter: distribute pulls the fees, 80/20 owed, the bot collects its share', r2.swaps.length === 2 && owedBot > 0n && (owedBot * 10000n) / total >= 7999n && (owedBot * 10000n) / total <= 8001n
        && botAfter - botBefore + collRc.gasUsed * collRc.gasPrice === owedBot,
        `distribute ${distRc.hash}: owed bot ${formatEther(owedBot)}, fee wallet ${formatEther(owedFee)} HYPE; bot collected ${formatEther(owedBot)} HYPE`);
      evidence.split = { launch: split, owedBot, owedFee, distributeTx: distRc.hash, collectTx: collRc.hash };
    }

    // 9. The sim env and the launch spec for ELYMM (not started), for this fork only.
    const { file, env } = writeSimEnv({ launch, wallets, url });
    let elymm = null;
    let why = null;
    try { elymm = validateWithElymm(env); } catch (err) { why = err.message; }
    check('sim env for ELYMM accepted by its own loadConfig', elymm && elymm.chainId === 99901 && elymm.montraRpcUrl === url && elymm.fundingMode === 'recipient', elymm || why);
    const onFork = await elymmOnForkChecks({ fork, probe, url, port, env, wallets });
    evidence.simEnv = { file, fundingMode: env.FUNDING_MODE, token: env.TOKEN, ...onFork };
  } finally {
    // 10. Always stop the fork.
    await fork.stop();
  }
  return finish({ evidence, fork, port });
}

// 9 (the ELYMM part). The launch spec is made for this fork only, with the guard preloaded; inside a
// process started from it, the guard lets ELYMM's reads and a (probed) send reach the fork only; the
// fork's anvil is recognised by identity. → evidence.
async function elymmOnForkChecks({ fork, probe, url, port, env, wallets }) {
  // This fork's record, as fork.js writes it to out/fork.json.
  const record = { url, port, anvilPid: fork.pid, anvilStartedAt: fork.startedAt, forkBlockNumber: probe.forkBlockNumber, ready: true };
  const spec = await elymmLaunchSpec({ env, wallets, fork: record });
  check('ELYMM launch spec: the fork guard preloaded, pinned to this fork; no .env in its cwd, fork RPC, sim keys only',
    spec.args[0] === '--require' && spec.args[1] === GUARD_JS && spec.env.FORKSIM_FORK_URL === url && spec.env.FORKSIM_FORK_BLOCK === String(probe.forkBlockNumber)
    && !fs.existsSync(`${spec.cwd}/.env`) && spec.env.MONTRA_RPC_URL === url && spec.env.TRADING_KEYSTORE === '' && !('NODE_OPTIONS' in spec.env),
    `${spec.args.join(' ')} in ${spec.cwd}, fork block ${spec.env.FORKSIM_FORK_BLOCK}`);
  const anHourBefore = new Date(Date.parse(fork.startedAt) - 3_600_000).toISOString();
  const wrong = [
    ['another fork block', { ...record, forkBlockNumber: record.forkBlockNumber - 1 }],
    ['another URL for the same port', { ...record, url: `http://localhost:${port}` }],
    ['an anvil pid whose process started after the record', { ...record, anvilStartedAt: anHourBefore }],
    ['a pid that is not anvil', { ...record, anvilPid: process.pid }],
  ];
  const specRefusals = [];
  for (const [label, rec] of wrong) specRefusals.push([label, await refuses(() => elymmLaunchSpec({ env, wallets, fork: rec }))]);
  check('ELYMM launch spec refused for any fork but the recorded one', specRefusals.every(([, w]) => w && !/not a guard error/.test(w)), specRefusals.map(([l, w]) => `${l}: ${w ? 'refused' : 'ACCEPTED'}`).join('; '));
  // Inside a process started from the spec: reads reach the fork, a send is probed first and
  // reaches the fork only (anvil cannot decode 0x00 and says so), the public RPC is refused.
  const g = await runGuarded(spec.env, ['public', 'read', 'block', 'send']);
  const gr = (g.out && g.out.results) || {};
  check('ELYMM under the guard on the fork: reads answered by the fork, a send probed first and answered by anvil, the public RPC refused',
    g.status === 0 && gr.public && gr.public.guard && gr.public.forwarded === 0 && gr.read && gr.read.ok && gr.read.value === CHAIN_HEX && gr.read.probes === 1
    && gr.block && gr.block.ok && gr.send && !gr.send.ok && !gr.send.guard && /RpcError/.test(gr.send.error) && gr.send.probes === 1,
    `exit ${g.status}; read ${gr.read && (gr.read.value || gr.read.error)}; block ${gr.block && (gr.block.value || gr.block.error)}; send: ${gr.send && gr.send.error} after ${gr.send && gr.send.probes} probe; public: ${gr.public && (gr.public.guard ? 'refused' : gr.public.error)}; stats ${JSON.stringify(g.out && g.out.stats)}${g.err ? `; stderr ${g.err.split('\n').slice(-3).join(' / ')}` : ''}`);
  // The fork's anvil, by command line and start time, as fork.js --stop and elymm.js check it.
  const ours = identify(fork.pid, expectAnvil({ port }), fork.startedAt);
  const late = identify(fork.pid, expectAnvil({ port }), anHourBefore);
  const notAnvil = identify(process.pid, expectAnvil({ port }), new Date().toISOString());
  check('process identity: the fork\'s anvil is recognised; a record older than the process, or a process that is not anvil, is not', ours.state === 'ours' && late.state === 'other' && notAnvil.state === 'other',
    `anvil pid ${fork.pid}: ${ours.state}; with a record from an hour before its start: ${late.state} (${late.why}); this node process as anvil: ${notAnvil.state} (${notAnvil.why})`);
  return { guardArgs: spec.args, guardStats: g.out && g.out.stats };
}

// 10. The fork is gone: no anvil, the port free. Then the evidence.
async function finish({ evidence, fork, port, file = FILES.selftest }) {
  const stillListening = await portInUse(port);
  let anvilLeft = false;
  try { process.kill(fork.pid, 0); anvilLeft = true; } catch { anvilLeft = false; }
  check('fork stopped: anvil gone, port free', !stillListening && !anvilLeft, `port ${port} in use: ${stillListening}, anvil pid ${fork.pid} alive: ${anvilLeft}`);
  evidence.endedAt = new Date().toISOString();
  evidence.checks = results;
  evidence.passed = results.every((r) => r.ok);
  writeJson(file, evidence);
  return evidence;
}

// The guard alone: step 1, then a fork for "the guard accepts it" and the ELYMM part of step 9 (no
// launch, no traders; the sim env names a placeholder token). Evidence: out/selftest.guard.json.
async function guardSelfTest() {
  const evidence = { startedAt: new Date().toISOString(), guardOnly: true };
  await guardChecks();
  const port = forkPort();
  if (await portInUse(port)) throw new Error(`port ${port} is in use: stop the other fork first (node scripts/fork-sim/fork.js --stop)`);
  const fork = await startFork({});
  try {
    const { url } = fork;
    const probe = await assertLocalFork(url);
    check('guard accepts the fork', probe.chainId === 99901 && /^anvil\//.test(probe.version), `${probe.version} at ${url}, fork block ${probe.forkBlockNumber}`);
    evidence.fork = { url, chainId: probe.chainId, forkBlock: probe.forkBlockNumber, anvil: probe.version };
    const wallets = createWallets({ traders: 1 });
    const launch = { route: 'single', token: `0x${'11'.repeat(20)}`, symbol: 'NONE', launchBlock: 0 };
    const env = simEnv({ launch, wallets, url });
    assertSimEnvSafe(env, wallets);
    evidence.simEnv = await elymmOnForkChecks({ fork, probe, url, port, env, wallets });
  } finally {
    await fork.stop();
  }
  return finish({ evidence, fork, port, file: 'selftest.guard.json' });
}

async function main() {
  const { values } = parseArgs({
    options: {
      window: { type: 'string', default: '60' },
      'time-scale': { type: 'string', default: '0.1' },
      'skip-split': { type: 'boolean', default: false },
      'guard-only': { type: 'boolean', default: false },
    },
  });
  const t0 = Date.now();
  const ev = values['guard-only']
    ? await guardSelfTest()
    : await selfTest({ windowSec: Number(values.window), timeScale: Number(values['time-scale']), skipSplit: values['skip-split'] });
  const failed = ev.checks.filter((c) => !c.ok);
  console.log(`\nselftest: ${ev.checks.length - failed.length}/${ev.checks.length} checks passed in ${Math.round((Date.now() - t0) / 1000)}s; evidence in out/${values['guard-only'] ? 'selftest.guard.json' : 'selftest.json'}`);
  if (failed.length) {
    console.log(`selftest: FAILED: ${failed.map((c) => c.name).join('; ')}`);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err.stack || err.message);
    writeJson(process.argv.includes('--guard-only') ? 'selftest.guard.json' : FILES.selftest, { endedAt: new Date().toISOString(), error: err.message, checks: results, passed: false });
    process.exit(1);
  });
}

module.exports = { selfTest, guardSelfTest, guardChecks };
