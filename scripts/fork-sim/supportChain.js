'use strict';
// The support sim's chain on the local fork (README.md, "supportSim.js"): the `chain` supportRun.js
// runs on, built only on a ForkProvider from connectFork and signers from forkSigner (safety.js).
// Reads go through ELYMM's read code (src/market/pool.js readPool, after the guard) and montra.js;
// sends go through montra.js sendTx, as traders.js sends.
//
// The one thing here no other fork-sim script does: warpTo moves the fork's clock forward with
// evm_increaseTime, so a quiet hour takes seconds. The block producer's next block carries the jump.
// Nothing is sent between the warp and that block (a swap's deadline is the head's time + 120 s).
// After a warp the fork's clock is ahead of the wall clock: ELYMM (whose windows run on Date.now())
// must never run on this fork afterwards, and the sim refuses to start or warp while it runs.
//
// Time on the fork is the block timestamp, never a block count: a warp is a single block, and the
// fork mines one block a second while Elysium mines about ten. A detector must measure in seconds.
const { getAddress, toQuantity, ZeroAddress } = require('ethers');
const { readPool } = require('../../src/market/pool');
const { ForkProvider, ForkGuardError } = require('./safety');
const { readSwapReceipt } = require('./traders');
const { readBack, readSwapLogs } = require('./readback');
const { harnessProcesses } = require('./procs');
const { sleep, FORBIDDEN_SIGNERS } = require('./config');
const M = require('./montra');

const DEADLINE_SEC = 120;
const BLOCK_WAIT_MS = 15000;
const TIME_READS = 3; // tries at a mined transaction's block time, 100 ms apart (the fork is on loopback)
const WARP_BLOCKS = 5; // blocks a warp may take to reach its target time

// ELYMM on the fork (procs.js finds it by the guard it preloads): refused, before the sim starts and
// before every warp. list: harnessProcesses() rows.
function refuseIfElymmRuns(list = harnessProcesses()) {
  const elymm = list.filter((p) => p.kind === 'elymm');
  if (elymm.length) {
    throw new Error(`ELYMM is running on the fork (pid ${elymm.map((p) => p.pid).join(', ')}): stop it with "node scripts/fork-sim/elymm.js --stop" first. The support sim moves the fork's clock forward, and ELYMM's windows run on the wall clock`);
  }
}

// The hook's fee in a receipt (FeeAccrued for the pool), or null.
function hookFeeOf(receipt, launch) {
  for (const log of receipt.logs) {
    if (getAddress(log.address) !== getAddress(launch.hook)) continue;
    try {
      const p = M.HOOK.parseLog(log);
      if (p && p.name === 'FeeAccrued' && p.args.poolId === launch.poolId) return BigInt(p.args.fee);
    } catch { /* another event */ }
  }
  return null;
}

// The launch is one the sim may trade: launched on this fork by these wallets, HYPE-quoted with HYPE
// as currency0, read back by ELYMM's code as out/launch.json says, and with no swap in its pool but
// the launch's first buy (the key must hold every swap in the run's blocks, and the rolling high
// must start clean). → { pool (ELYMM's resolvePool), launchFill (null: no first buy) }.
async function checkLaunch({ provider, launch, wallets, probe }) {
  const lower = (a) => String(a).toLowerCase();
  if ((await provider.getCode(launch.token)) === '0x') throw new Error(`out/launch.json names ${launch.token}, which has no code on this fork: run launch.js on this fork`);
  if (!(Number(launch.launchBlock) > Number(probe.forkBlockNumber))) throw new Error(`out/launch.json's launch block ${launch.launchBlock} is not after the fork block ${probe.forkBlockNumber}: not a launch on this fork`);
  for (const role of ['owner', 'fee', 'bot']) {
    if (lower(launch.wallets[role]) !== lower(wallets[role].address)) throw new Error(`out/launch.json's ${role} wallet is not out/wallets.json's: run launch.js again with these wallets`);
  }
  if (getAddress(launch.quote) !== ZeroAddress || launch.quoteIsCurrency0 !== true) throw new Error('the support sim trades HYPE-quoted pools only (HYPE is currency0)');
  const back = await readBack({ url: provider.forkUrl, launch });
  if (!back.ok) throw new Error(`ELYMM's read of the pool does not match out/launch.json: ${JSON.stringify(back.checks)}`);
  const head = await provider.getBlockNumber();
  const { swaps } = await readSwapLogs({ url: provider.forkUrl, launch, fromBlock: Number(launch.launchBlock), toBlock: head });
  const others = swaps.filter((s) => lower(s.tx) !== lower(launch.launchTx));
  if (others.length) throw new Error(`the pool has ${others.length} swap(s) besides the launch's first buy: launch a fresh token (launch.js) for the support sim`);
  const first = swaps.find((s) => lower(s.tx) === lower(launch.launchTx)) || null;
  if (BigInt(launch.firstBuyIn) > 0n && !first) throw new Error('out/launch.json has a first buy, but the pool shows no swap in the launch transaction');
  let launchFill = null;
  if (first) {
    const receipt = await provider.getTransactionReceipt(launch.launchTx);
    launchFill = {
      tx: launch.launchTx, block: Number(launch.launchBlock), time: Number(launch.launchTime), side: 'buy', address: lower(first.trader),
      hypeRaw: BigInt(launch.firstBuyIn), tokensRaw: BigInt(launch.firstBuyOut), poolQuoteRaw: first.quoteRaw, feeRaw: hookFeeOf(receipt, launch), approveTx: null,
    };
  }
  return { pool: back.pool, launchFill };
}

// supportRun.js's chain on the fork. signers: by wallet name (owner, fee, bot, traderN), each from
// forkSigner(provider, key), so each sends through this ForkProvider (forkSigner's Wallet keeps it as
// its provider). rpc: montra.js readRpc(provider.forkUrl), ELYMM's read client on the same fork.
function forkChain({ provider, rpc, launch, pool, signers, slippageBps = 1000 }) {
  if (!(provider instanceof ForkProvider)) throw new Error('the support sim\'s chain needs a ForkProvider from connectFork');
  if (!(Number.isInteger(slippageBps) && slippageBps >= 0 && slippageBps < 10000)) throw new Error('--slippage-bps must be 0 to 9999');
  for (const [name, s] of Object.entries(signers)) {
    if (!s || s.provider !== provider) throw new ForkGuardError(`signer ${name} is not on this ForkProvider: make it with forkSigner(provider, key)`);
    // Defence in depth for "no way around forkSigner": the same refusal forkSigner makes, before any request.
    if (FORBIDDEN_SIGNERS.includes(String(s.address).toLowerCase())) throw new ForkGuardError(`refused signer ${s.address}: one of the owner's real wallets`);
  }
  if (!rpc || rpc.url !== provider.forkUrl) throw new ForkGuardError('the read client must be M.readRpc(provider.forkUrl)');
  const latest = async () => {
    const b = await provider.getBlock('latest');
    return { block: b.number, time: b.timestamp };
  };
  // The first block after `after`, from the fork's block producer.
  async function nextBlock(after) {
    const until = Date.now() + BLOCK_WAIT_MS;
    while (Date.now() < until) {
      const b = await latest();
      if (b.block > after) return b;
      await sleep(200);
    }
    throw new Error(`no new block on the fork in ${BLOCK_WAIT_MS / 1000} s: is its block producer running (fork.js --status)?`);
  }
  function signerOf(who) {
    const s = signers[who.name];
    if (!s || s.address.toLowerCase() !== String(who.address).toLowerCase()) throw new Error(`no signer for ${who.name} ${who.address}`);
    return s;
  }
  // A mined transaction's block time, or null when it cannot be read: a few tries (the fork is on
  // loopback), never a throw, so the record of a mined transaction is never lost to this read.
  async function timeOf(n) {
    for (let i = 0; i < TIME_READS; i += 1) {
      try {
        const b = await provider.getBlock(n);
        if (b && Number.isFinite(Number(b.timestamp))) return Number(b.timestamp);
      } catch { /* try again */ }
      if (i < TIME_READS - 1) await sleep(100);
    }
    return null;
  }
  // What an error from montra.js sendTx says about a transaction it sent: the message names the hash
  // ("<label> (<hash>) failed: ..." or "<label> (<hash>) reverted"). → the receipt, or null when none
  // was named, the receipt is not there (a lost receipt) or the read fails; never throws. A "would
  // revert" refused before sending names no hash.
  async function minedBehind(err) {
    try {
      const m = /[(](0x[0-9a-fA-F]{64})[)] (?:failed: |reverted)/.exec(String(err && err.message));
      if (!m) return null;
      const receipt = await provider.getTransactionReceipt(m[1]);
      return receipt ? { hash: m[1], receipt } : null;
    } catch { return null; }
  }
  // What an error's transaction became (the original error is rethrown by the caller either way):
  // status 0 is a failed transaction; status 1 is a mined success behind a transport error.
  // Fills sent; never throws.
  async function settle(err, stage, sent, receiptFill) {
    try {
      const got = await minedBehind(err);
      if (!got) return;
      const { hash, receipt } = got;
      const rec = { tx: hash, block: receipt.blockNumber, time: null };
      if (Number(receipt.status) === 0) {
        sent.failedTx = { what: stage, ...rec };
        sent.failedTx.time = await timeOf(receipt.blockNumber);
      } else if (stage === 'approve') {
        sent.approveTx = rec;
        rec.time = await timeOf(receipt.blockNumber);
      } else {
        sent.minedSwap = { ...rec, fill: receiptFill(receipt) };
        sent.minedSwap.time = await timeOf(receipt.blockNumber);
      }
    } catch { /* what could be recorded is recorded */ }
  }

  return {
    head: latest,
    async poolAt(at) {
      const s = await readPool(rpc, pool, { blockTag: at === undefined ? 'latest' : at });
      return { block: s.blockNumber, time: s.blockTime, price: s.mid, sqrtPriceX96: s.sqrtPriceX96, liquidity: s.activeLiquidity, buyFee: s.buyFee, totalFee: s.totalFee };
    },
    // Returns only once a block at or after the target time exists: the block producer's next block
    // carries the jump, and the runner decides straight after this returns (spec point 13).
    async warpTo(target) {
      const t = Math.ceil(target);
      if (t <= (await latest()).time) return { warpedSec: 0 };
      // The process list first (it takes a moment, and the block producer goes on meanwhile), then
      // the head the warp is measured from.
      refuseIfElymmRuns();
      let h = await latest();
      if (t <= h.time) return { warpedSec: 0 };
      // The next block lands about a second after the head; the warp adds the rest.
      const gap = t - (h.time + 1);
      if (gap > 0) await provider.send('evm_increaseTime', [toQuantity(gap)]);
      for (let i = 0; i < WARP_BLOCKS; i += 1) {
        h = await nextBlock(h.block);
        if (h.time >= t) return { warpedSec: Math.max(0, gap) };
      }
      throw new Error(`the fork's clock did not reach ${t} in ${WARP_BLOCKS} blocks after the warp (head ${h.time})`);
    },
    // A failure throws with err.sent = { approveTx, failedTx, minedSwap? }: everything it mined before
    // failing, so the key holds an approval that went through, a transaction the chain reverted (receipt
    // status 0) and a swap that mined and succeeded whose later reads failed. Each mined transaction is
    // recorded the moment its receipt is in hand, before any further read; a block time that cannot be
    // read is null. err.sent is set before anything else on the error path can throw.
    async swap({ who, side, amountInRaw, label }) {
      const signer = signerOf(who);
      const amountIn = BigInt(amountInRaw);
      const sent = { approveTx: null, failedTx: null };
      let stage = 'approve';
      let receiptFill = () => null;
      try {
        if (side === 'sell') {
          const [allowance] = await M.callView(rpc, { to: launch.token, iface: M.ERC20, fn: 'allowance', args: [signer.address, launch.addresses.router] });
          if (BigInt(allowance) < amountIn) {
            const r = await M.sendTx(signer, M.approveTx({ token: launch.token, spender: launch.addresses.router }), { label: `${label} approve` });
            sent.approveTx = { tx: r.hash, block: r.blockNumber, time: null };
            sent.approveTx.time = await timeOf(r.blockNumber);
            if (sent.approveTx.time === null) throw new Error(`the block time of the approval ${r.hash} could not be read`);
          }
        }
        stage = 'swap';
        const h = await latest();
        const expected = await M.quote(rpc, { router: launch.addresses.router, key: launch.key, quoteIsCurrency0: launch.quoteIsCurrency0, side, amountIn });
        const minOut = (expected * BigInt(10000 - slippageBps)) / 10000n;
        const tx = M.swapTx({ router: launch.addresses.router, key: launch.key, quoteIsCurrency0: launch.quoteIsCurrency0, side, amountIn, minOut, recipient: signer.address, deadline: BigInt(h.time + DEADLINE_SEC) });
        // The fill from a receipt in hand: no request (readSwapReceipt is pure over it).
        const fillOf = (receipt, time) => {
          const r = readSwapReceipt(receipt, launch);
          return {
            tx: receipt.hash, block: receipt.blockNumber, time, side, address: signer.address,
            hypeRaw: side === 'buy' ? r.amountIn : r.amountOut, tokensRaw: side === 'buy' ? r.amountOut : r.amountIn,
            poolQuoteRaw: r.poolQuote, feeRaw: r.feeRaw, approveTx: sent.approveTx,
          };
        };
        receiptFill = (receipt) => { try { return fillOf(receipt, null); } catch { return null; } };
        const receipt = await M.sendTx(signer, tx, { label });
        // Mined and succeeded: kept before any further read.
        sent.minedSwap = { tx: receipt.hash, block: receipt.blockNumber, time: null, fill: receiptFill(receipt) };
        const time = await timeOf(receipt.blockNumber);
        if (time === null) throw new Error(`the block time of swap ${receipt.hash} could not be read`);
        sent.minedSwap.time = time;
        const fill = fillOf(receipt, time); // throws if the receipt has no swap events: minedSwap stays, fill null
        return fill;
      } catch (err) {
        err.sent = sent;
        await settle(err, stage, sent, receiptFill);
        throw err;
      }
    },
    async tokenBalance(address) {
      const [b] = await M.callView(rpc, { to: launch.token, iface: M.ERC20, fn: 'balanceOf', args: [address] });
      return BigInt(b);
    },
    async antiSnipeEndsAt() {
      const { endsAt } = await M.antiSnipe(rpc, { lens: launch.addresses.lens, hook: launch.hook, poolId: launch.poolId });
      return Math.max(Number(endsAt), Number((launch.antiSnipe && launch.antiSnipe.endsAt) || 0));
    },
  };
}

module.exports = { forkChain, checkLaunch, refuseIfElymmRuns, hookFeeOf, DEADLINE_SEC };
