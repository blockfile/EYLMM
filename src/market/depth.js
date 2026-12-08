'use strict';
const { ROUTER } = require('../montra/abi');
const { txFor } = require('../montra/call');
const { isRevert, decodeRevert } = require('../montra/errors');
const { RpcError } = require('../rpc/client');
const { keyTuple, buyDirection, sellDirection } = require('../montra/trade');
const { toRaw, impactBps } = require('./price');
const { tagOf } = require('./pool');

const MULTS = [0.25, 1, 4];
// A probe the pool refuses (the quote reverts) cannot be filled at any price: full impact.
const REFUSED_BPS = 10_000;
// The least impact a probe can read: a quote never beats the mid after the fee; 1 bps is rounding.
const LEAST_BPS = -1;
// A batch item's error is raw (callView's decoding never ran on it), so revert data under a code
// other than 3 is decoded here too.
const refused = (err) => isRevert(err) || (err instanceof RpcError && decodeRevert(err.data) !== null);

// Depth (spec 3 step 5): what a buy and a sell of P × [0.25, 1, 4] would deliver, as price impact
// beyond the fee: a buy probe is priced with `buyFee` (what a buy pays now, higher than the pool's
// `totalFee` inside an anti-snipe window), a sell probe with `totalFee`. P is `probeQuote` (quote units); a sell probe is P converted to tokens at mid.
// All six quotes go in one batch at one block. A reverted probe is REFUSED_BPS; any other failure
// (transport, rate limit after retries) throws, and the caller stores no depth this time.
// So does an impact that is not possible (rehearsal E, 2026-12-08): a quote cannot beat the mid
// after the fee, so one under LEAST_BPS, or one that is not a number, means the quotes and the
// mid came from different states (on the fork, a node served a later block's state at this one).
async function probeDepth(rpc, poolInfo, { probeQuote, mid, totalFee, buyFee = totalFee, blockTag = 'latest' }) {
  if (!(probeQuote > 0) || !(mid > 0)) throw new Error(`probeDepth needs probeQuote > 0 and mid > 0, got ${probeQuote} and ${mid}`);
  const tag = tagOf(blockTag);
  const probes = [];
  for (const mult of MULTS) {
    probes.push({ mult, side: 'buy', amountInRaw: toRaw(probeQuote * mult, poolInfo.quoteDecimals) });
    probes.push({ mult, side: 'sell', amountInRaw: toRaw((probeQuote * mult) / mid, poolInfo.tokenDecimals) });
  }
  const requests = probes.map((p) => {
    const zeroForOne = p.side === 'buy' ? buyDirection(poolInfo.quoteIsCurrency0) : sellDirection(poolInfo.quoteIsCurrency0);
    const tx = txFor({ to: poolInfo.addresses.router, iface: ROUTER, fn: 'quoteExactIn', args: [keyTuple(poolInfo.key), zeroForOne, p.amountInRaw] });
    return { method: 'eth_call', params: [tx, tag] };
  });
  const results = await rpc.batch(requests);
  const impacts = results.map((r, i) => {
    const p = probes[i];
    if (r.error) {
      if (refused(r.error)) return REFUSED_BPS;
      throw r.error;
    }
    const amountOutRaw = BigInt(ROUTER.decodeFunctionResult('quoteExactIn', r.result)[0]);
    return impactBps({ side: p.side, amountInRaw: p.amountInRaw, amountOutRaw, mid, totalFee: p.side === 'buy' ? buyFee : totalFee, poolInfo });
  });
  impacts.forEach((x, i) => {
    if (Number.isFinite(x) && x >= LEAST_BPS) return;
    const shown = Number.isFinite(x) ? x.toFixed(1) : String(x);
    throw new Error(`the probe's quotes and its mid disagree: ${probes[i].side} at ${probes[i].mult}x reads ${shown} bps`);
  });
  return MULTS.map((mult, k) => ({ mult, buyImpactBps: impacts[2 * k], sellImpactBps: impacts[2 * k + 1] }));
}

module.exports = { probeDepth, MULTS, REFUSED_BPS };
