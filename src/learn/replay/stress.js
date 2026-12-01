'use strict';
const { seededRandom } = require('../random');

// Spec 7.5: the stress scenarios, as transforms of a segment's recorded steps (buildSteps' shape).
// Each returns new steps with new swap arrays; the input is never changed, and every other field
// of a step (its fees, the LP fee among them, tick, blockNumber) is kept. The random point or
// window is drawn by seededRandom from `${seed}:${kind}` (the caller passes the segment id), so a
// segment always gets the same scenario.
const STRESS_KINDS = Object.freeze(['thin', 'selloff', 'abnormal']);
const SELLOFF = Object.freeze({ fallPct: 30, fallSec: 300, recoverShare: 0.5, recoverSec: 6 * 3600 });
// The abnormal trader's swaps sort around and after the recorded ones of a block: the sandwich's
// legs a quarter of a log index either side of its victim (recorded log indexes are whole), the
// round trip's after everything the block recorded.
const ABNORMAL = Object.freeze({ windowSec: 2 * 3600, trader: 'stress:abnormal', sandwichGap: 0.25, sellIndex: 1_000_000, buyIndex: 2_000_000 });

const present = (x) => x !== null && x !== undefined;
// A bigint, or a decimal string of one, through fn: the same type comes back.
function mapBig(x, fn) {
  if (!present(x)) return x;
  const out = fn(BigInt(x));
  return typeof x === 'bigint' ? out : out.toString();
}
const swapsOf = (step) => (Array.isArray(step.swaps) ? step.swaps : []);
const copySteps = (steps) => steps.map((s) => ({ ...s, swaps: swapsOf(s).map((w) => ({ ...w })) }));

// A random step time at or after fromSec, leaving `room` seconds before the last step when the
// segment has them. Steps are in time order. → seconds, or null without a step after fromSec.
function pickTime(steps, fromSec, room, rand) {
  const scored = steps.filter((s) => s.t >= fromSec);
  if (!scored.length) return null;
  const last = scored[scored.length - 1].t;
  const fits = scored.filter((s) => s.t <= last - room);
  const from = fits.length ? fits : [scored[0]];
  return from[Math.min(from.length - 1, Math.floor(rand() * from.length))].t;
}

// Every recorded liquidity halved, prices unchanged: a trade's impact doubles.
function thin(steps) {
  const half = (l) => l / 2n;
  return steps.map((s) => ({
    ...s,
    liquidity: mapBig(s.liquidity, half),
    swaps: swapsOf(s).map((w) => ({ ...w, ...(present(w.liquidity) ? { liquidity: mapBig(w.liquidity, half) } : {}) })),
  }));
}

// The price's multiplier `sec` seconds after a sell-off starts: down 30 % over 5 min, back up half
// of that over the next 6 h, linearly, then level.
function selloffFactor(sec) {
  const { fallPct, fallSec, recoverShare, recoverSec } = SELLOFF;
  const low = 1 - fallPct / 100;
  const end = low + (fallPct / 100) * recoverShare;
  if (sec <= 0) return 1;
  if (sec <= fallSec) return 1 - ((fallPct / 100) * sec) / fallSec;
  if (sec <= fallSec + recoverSec) return low + ((end - low) * (sec - fallSec)) / recoverSec;
  return end;
}

// The mid (quote per token) and every swap's priceAfter follow selloffFactor; sqrtPriceX96 (the
// step's, and a swap's stored one), which is √(currency1 / currency0), moves with them: by √f when
// the token is currency0, by 1/√f when the quote is. Liquidity and the tick are left as recorded.
function selloff(steps, rand, { fromSec, poolMeta }) {
  if (!poolMeta || typeof poolMeta.quoteIsCurrency0 !== 'boolean') throw new Error('applyStress selloff: opts.poolMeta (quoteIsCurrency0) is needed to move sqrtPriceX96 with the mid');
  const start = pickTime(steps, fromSec, SELLOFF.fallSec, rand);
  if (start === null) return copySteps(steps);
  const sqrtTimes = (x, f) => {
    const k = poolMeta.quoteIsCurrency0 ? 1 / Math.sqrt(f) : Math.sqrt(f);
    return mapBig(x, (v) => (v * BigInt(Math.round(k * 1e12))) / 1_000_000_000_000n);
  };
  const moved = (obj, f, priceKey) => (f === 1 ? { ...obj } : {
    ...obj,
    [priceKey]: obj[priceKey] * f,
    ...(present(obj.sqrtPriceX96) ? { sqrtPriceX96: sqrtTimes(obj.sqrtPriceX96, f) } : {}),
  });
  return steps.map((s) => ({
    ...moved(s, selloffFactor(s.t - start), 'mid'),
    swaps: swapsOf(s).map((w) => (Number.isFinite(w.priceAfter) ? moved(w, selloffFactor(w.blockTime - start), 'priceAfter') : { ...w })),
  }));
}

// In a random 2 h window, one trader trades around and after every recorded swap, in its block and
// at its amounts: a buy just before it and a sell just after it (a sandwich, which stage 1 reads as
// critical, so the rules classify the window manipulated), and a sell and a buy after the block's
// own swaps (a round trip). Their volume also makes that trader most of the pool's, so round_trip,
// concentration and sandwich all fire.
function abnormal(steps, rand, { fromSec }) {
  const start = pickTime(steps, fromSec, ABNORMAL.windowSec, rand);
  if (start === null) return copySteps(steps);
  const { trader, sandwichGap, sellIndex, buyIndex } = ABNORMAL;
  let k = 0;
  return steps.map((s) => {
    const swaps = swapsOf(s).map((w) => ({ ...w }));
    const added = [];
    for (const w of swaps) {
      if (!(w.blockTime >= start && w.blockTime < start + ABNORMAL.windowSec)) continue;
      k += 1;
      const twin = { ...w, trader, ours: false };
      added.push(
        { ...twin, side: 'buy', txHash: `${w.txHash}:stress-front`, logIndex: w.logIndex - sandwichGap },
        { ...twin, side: 'sell', txHash: `${w.txHash}:stress-back`, logIndex: w.logIndex + sandwichGap },
        { ...twin, side: 'sell', txHash: `${w.txHash}:stress-sell`, logIndex: sellIndex + k },
        { ...twin, side: 'buy', txHash: `${w.txHash}:stress-buy`, logIndex: buyIndex + k },
      );
    }
    return { ...s, swaps: [...swaps, ...added].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex) };
  });
}

// kind: 'thin' | 'selloff' | 'abnormal'. seed: the segment id. opts.fromSec: the time (seconds)
// the random point may fall from; pass the segment's start (segment.fromSec, the time of
// buildSteps' steps[scoredFrom]) so it never falls in the warm-up; default the first step. It must
// lie within the steps' times, so a step index or a time in ms is refused rather than leaving the
// scenario outside its segment. opts.poolMeta: needed by 'selloff'. → new steps.
function applyStress(kind, steps, seed, { fromSec = null, poolMeta = null } = {}) {
  if (!STRESS_KINDS.includes(kind)) throw new Error(`applyStress: kind must be one of ${STRESS_KINDS.join(', ')}, got ${kind}`);
  if (!Array.isArray(steps)) throw new Error('applyStress: steps must be an array');
  if (typeof seed !== 'string' || !seed.length) throw new Error('applyStress: the seed must be a non-empty string (the segment id)');
  if (fromSec !== null && !Number.isFinite(fromSec)) throw new Error(`applyStress: fromSec must be a time in seconds, got ${fromSec}`);
  if (fromSec !== null && steps.length) {
    const first = steps[0].t;
    const last = steps[steps.length - 1].t;
    if (fromSec < first) throw new Error(`applyStress: fromSec ${fromSec} is before the first step (${first}); it must be a time in seconds, not a step index`);
    if (fromSec > last) throw new Error(`applyStress: fromSec ${fromSec} is after the last step (${last}); it must be a time in seconds`);
  }
  const from = fromSec ?? (steps.length ? steps[0].t : 0);
  const rand = seededRandom(`${seed}:${kind}`);
  if (kind === 'thin') return thin(steps);
  if (kind === 'selloff') return selloff(steps, rand, { fromSec: from, poolMeta });
  return abnormal(steps, rand, { fromSec: from });
}

module.exports = { applyStress, selloffFactor, STRESS_KINDS, SELLOFF, ABNORMAL };
