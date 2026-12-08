'use strict';
// An in-memory HYPE-quoted pool on its own chain clock, for the support sim's run loop (testnet-patterns
// plan, Task 10). It has supportRun.js's `chain` shape. One liquidity range from the opening price up,
// as a Montra pool: sqrt(m) = 1 + Q / MC0, and no selling below the opening. A buy's fee comes off the
// HYPE paid, a sell's off the HYPE received; the pool side is what the Swap event would show. One
// transaction a block, a second apart; a warp makes one block at the new time. tickSec: an empty block
// that many seconds later before every read of the latest block, as the fork's block producer goes on
// mining while the sim works (0: the clock moves only when the sim sends or warps). revertSell: the
// run's n-th sell mines its approval (when it needs one) and then a reverted transaction, and throws as
// supportChain.js does: `<label> (<tx>) failed: reverted`, with err.sent. Opens nothing.
const Q96 = 2n ** 96n;
const WEI = 10n ** 18n;

function fakeSupportChain({ mc0Hype = 42.27, supply = 1e9, feePips = 30000, startTime = 1_800_000_000, windowSec = 60, hype = {}, launchBuyHype = '0.1', tickSec = 0, revertSell = 0 } = {}) {
  const sqrtP0 = Math.sqrt(supply / mc0Hype); // sqrt(tokens per HYPE) at the opening
  const sqrt0 = BigInt(Math.round(sqrtP0 * 2 ** 40)) * 2n ** 56n;
  const L = BigInt(Math.round(mc0Hype * sqrtP0 * 1e6)) * 10n ** 12n;
  let sqrtX = sqrt0;
  let block = 100;
  let time = startTime;
  const blocks = new Map(); // block → { time, sqrtX }
  const tokens = new Map();
  const balance = new Map(Object.entries(hype).map(([a, h]) => [a.toLowerCase(), BigInt(Math.round(h * 1e6)) * 10n ** 12n]));
  const approved = new Set();
  let sells = 0;
  const swaps = []; // as readback.js readSwapLogs reads them, with the block's time
  const windowEndsAt = startTime + windowSec;
  const mid = (s) => (Number(Q96) / Number(s)) ** 2;
  const mine = (sec = 1) => { block += 1; time += sec; blocks.set(block, { time, sqrtX }); };
  const txOf = () => `0x${block.toString(16).padStart(64, '0')}`;
  const pay = (who, wei) => {
    const a = who.address.toLowerCase();
    const have = balance.get(a) || 0n;
    if (have < wei) throw new Error(`${who.name} has ${have} wei of HYPE, needs ${wei}`);
    balance.set(a, have - wei);
  };
  blocks.set(block, { time, sqrtX });

  function swapNow(who, side, amountInRaw, label = `${who.name} ${side}`) {
    const a = who.address.toLowerCase();
    const amount = BigInt(amountInRaw);
    let approveTx = null;
    if (side === 'sell' && !approved.has(a)) {
      mine();
      approved.add(a);
      approveTx = { tx: txOf(), block, time };
    }
    if (side === 'sell') {
      sells += 1;
      if (sells === revertSell) {
        mine(); // the reverted transaction: in a block, no Swap event, nothing moved
        const err = new Error(`${label} (${txOf()}) failed: reverted`);
        err.sent = { approveTx, failedTx: { what: 'swap', tx: txOf(), block, time } };
        throw err;
      }
    }
    let hypeRaw;
    let tokensRaw;
    let poolQuoteRaw;
    let feeRaw;
    if (side === 'buy') {
      pay(who, amount);
      feeRaw = (amount * BigInt(feePips)) / 1000000n;
      poolQuoteRaw = amount - feeRaw;
      const next = (L * Q96 * sqrtX) / (L * Q96 + poolQuoteRaw * sqrtX);
      tokensRaw = (L * (sqrtX - next)) / Q96;
      sqrtX = next;
      tokens.set(a, (tokens.get(a) || 0n) + tokensRaw);
      hypeRaw = amount;
    } else {
      const have = tokens.get(a) || 0n;
      if (have < amount) throw new Error(`${who.name} holds ${have} tokens, sells ${amount}`);
      const next = sqrtX + (amount * Q96) / L;
      if (next > sqrt0) throw new Error('the pool has no liquidity below its opening price');
      poolQuoteRaw = (L * Q96 * (next - sqrtX)) / (sqrtX * next);
      feeRaw = (poolQuoteRaw * BigInt(feePips)) / 1000000n;
      hypeRaw = poolQuoteRaw - feeRaw;
      sqrtX = next;
      tokens.set(a, have - amount);
      balance.set(a, (balance.get(a) || 0n) + hypeRaw);
      tokensRaw = amount;
    }
    mine();
    const fill = { tx: txOf(), block, time, side, address: who.address, hypeRaw, tokensRaw, poolQuoteRaw, feeRaw, approveTx };
    swaps.push({ block, tx: fill.tx, trader: a, side, quoteRaw: poolQuoteRaw, time });
    return fill;
  }

  const chain = {
    async head() {
      if (tickSec) mine(tickSec);
      return { block, time };
    },
    async poolAt(at) {
      if (tickSec && at === undefined) mine(tickSec);
      const b = at === undefined ? block : at;
      const s = blocks.get(b);
      if (!s) throw new Error(`no block ${b}`);
      return { block: b, time: s.time, price: mid(s.sqrtX), sqrtPriceX96: s.sqrtX, liquidity: L, buyFee: s.time < windowEndsAt ? 990000 : feePips, totalFee: feePips };
    },
    async warpTo(target) {
      const t = Math.ceil(target);
      if (t <= time) return { warpedSec: 0 };
      const warpedSec = Math.max(0, t - (time + 1));
      block += 1;
      time = t;
      blocks.set(block, { time, sqrtX });
      return { warpedSec };
    },
    async swap({ who, side, amountInRaw, label }) { return swapNow(who, side, amountInRaw, label); },
    async tokenBalance(address) { return tokens.get(address.toLowerCase()) || 0n; },
    async antiSnipeEndsAt() { return windowEndsAt; },
  };
  return {
    chain, swaps, L, sqrt0,
    // The creator's first buy, inside the launch (it pays the pool fee, not the anti-snipe fee).
    launch(owner) { return swapNow(owner, 'buy', (BigInt(Math.round(Number(launchBuyHype) * 1e6)) * WEI) / 1000000n); },
    hypeOf: (address) => balance.get(address.toLowerCase()) || 0n,
  };
}

module.exports = { fakeSupportChain };
