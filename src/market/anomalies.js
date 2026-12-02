'use strict';
const { shortHash } = require('./price');

// Anomaly rules (spec section 3). Pure: the caller stores what comes back with insertAnomalies,
// whose unique key makes a repeat of the same event a no-op.
const RULES = Object.freeze({
  roundTripBlocks: 3,
  roundTripSec: 60,
  priceJumpPct: 8,
  priceJumpSec: 60,
  concentrationShare: 0.5,
  concentrationMinTrades: 5,
  concentrationSec: 3600,
  liquidityChangePct: 25,
  staleSec: 30,
});

const SEVERITY = Object.freeze({
  round_trip: 'warn', sandwich: 'critical', price_jump: 'warn',
  concentration: 'warn', liquidity_change: 'warn', stale_data: 'warn',
});

const TTL_SEC = Object.freeze({
  round_trip: 3600, sandwich: 3600, price_jump: 900,
  concentration: 3600, liquidity_change: 900, stale_data: 300,
});

const same = (a, b) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());
const idOf = (s) => `${s.txHash}:${s.logIndex}`;

function make(type, key, evidence, nowMs) {
  return { type, severity: SEVERITY[type], key, evidence, at: new Date(nowMs), expiresAt: new Date(nowMs + TTL_SEC[type] * 1000) };
}

function mergeSwaps(recentSwaps, newSwaps) {
  const byId = new Map();
  for (const s of [...recentSwaps, ...newSwaps]) byId.set(idOf(s), s);
  return [...byId.values()].sort((a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex);
}

// Either order counts: a buy then a sell, or a sell then a buy, by one trader inside the window.
// `buyTx` and `sellTx` in the evidence name the trade by its side, not by its time. Our own swaps
// count here and in concentration like anyone's: the 600 s gap between our opposite-side trades
// and the 20% volume cap keep us out of both.
function roundTrips(newSwaps, all, nowMs) {
  const out = [];
  for (const n of newSwaps) {
    if (!n.trader) continue;
    for (const o of all) {
      if (!same(o.trader, n.trader) || o.side === n.side) continue;
      const blocks = Math.abs(n.blockNumber - o.blockNumber);
      const seconds = Math.abs(n.blockTime - o.blockTime);
      if (blocks > RULES.roundTripBlocks && seconds > RULES.roundTripSec) continue;
      const [buy, sell] = n.side === 'buy' ? [n, o] : [o, n];
      const trader = shortHash(n.trader);
      out.push(make('round_trip', `round_trip:${trader}:${sell.txHash}`, {
        trader, buyTx: buy.txHash, sellTx: sell.txHash, blocks, seconds, buyQuote: buy.quote, sellQuote: sell.quote,
      }, nowMs));
    }
  }
  return out;
}

function sandwiches(newSwaps, all, nowMs) {
  const out = [];
  for (const block of new Set(newSwaps.map((s) => s.blockNumber))) {
    const inBlock = all.filter((s) => s.blockNumber === block);
    for (let i = 0; i < inBlock.length; i += 1) {
      const first = inBlock[i];
      if (first.side !== 'buy' || !first.trader) continue;
      for (let k = i + 2; k < inBlock.length; k += 1) {
        const last = inBlock[k];
        if (last.side !== 'sell' || !same(last.trader, first.trader)) continue;
        const victim = inBlock.slice(i + 1, k).find((s) => s.trader && !same(s.trader, first.trader));
        if (!victim) continue;
        const attacker = shortHash(first.trader);
        out.push(make('sandwich', `sandwich:${attacker}:${block}:${first.logIndex}`, {
          attacker, victim: shortHash(victim.trader), block, buyTx: first.txHash, victimTx: victim.txHash, sellTx: last.txHash,
        }, nowMs));
        break;
      }
    }
  }
  return out;
}

// The price only moves by swaps, so the path over the last 60 s is: the price after the last
// swap before the window, the previous snapshot if it falls inside, each swap's priceAfter, and
// the current mid.
function priceJump(all, prevSnapshot, snapshot, nowMs) {
  const t = snapshot.blockTime;
  const from = t - RULES.priceJumpSec;
  const pts = [];
  const before = all.filter((s) => s.blockTime < from && s.priceAfter > 0);
  if (before.length) pts.push({ time: from, price: before[before.length - 1].priceAfter });
  if (prevSnapshot && prevSnapshot.blockTime >= from && prevSnapshot.mid > 0) pts.push({ time: prevSnapshot.blockTime, price: prevSnapshot.mid });
  for (const s of all) if (s.blockTime >= from && s.blockTime <= t && s.priceAfter > 0) pts.push({ time: s.blockTime, price: s.priceAfter });
  if (snapshot.mid > 0) pts.push({ time: t, price: snapshot.mid });
  if (pts.length < 2) return [];
  pts.sort((a, b) => a.time - b.time);
  let lo = 0;
  let hi = 0;
  pts.forEach((p, i) => {
    if (p.price < pts[lo].price) lo = i;
    if (p.price > pts[hi].price) hi = i;
  });
  const min = pts[lo].price;
  const max = pts[hi].price;
  if (max < min * (1 + RULES.priceJumpPct / 100)) return [];
  const up = lo < hi;
  return [make('price_jump', `price_jump:${up ? 'up' : 'down'}:${pts[Math.max(lo, hi)].time}`, {
    from: up ? min : max, to: up ? max : min, movePct: (max / min - 1) * 100, direction: up ? 'up' : 'down', windowSec: RULES.priceJumpSec, blockTime: t,
  }, nowMs)];
}

function concentration(all, snapshot, nowMs) {
  const from = snapshot.blockTime - RULES.concentrationSec;
  let total = 0;
  const per = new Map();
  for (const s of all) {
    if (s.blockTime < from || s.blockTime > snapshot.blockTime) continue;
    const q = Math.abs(Number(s.quote) || 0);
    total += q;
    if (!s.trader) continue;
    const k = s.trader.toLowerCase();
    const e = per.get(k) || { vol: 0, trades: 0 };
    e.vol += q;
    e.trades += 1;
    per.set(k, e);
  }
  if (total <= 0) return [];
  const hour = Math.floor(snapshot.blockTime / 3600);
  const out = [];
  for (const [trader, e] of per) {
    if (e.trades < RULES.concentrationMinTrades || e.vol < total * RULES.concentrationShare) continue;
    const h = shortHash(trader);
    out.push(make('concentration', `concentration:${h}:${hour}`, { trader: h, share: e.vol / total, trades: e.trades, volQuote: e.vol, poolVolQuote: total }, nowMs));
  }
  return out;
}

function liquidityChange(prevSnapshot, snapshot, nowMs) {
  if (!prevSnapshot || prevSnapshot.tick !== snapshot.tick) return [];
  // Own live bands in range are left out at both snapshots (stage 3 spec §A6, review M18).
  const others = (s) => {
    const x = BigInt(String(s.activeLiquidity ?? 0)) - BigInt(String(s.ownActiveLiquidity ?? 0));
    return x > 0n ? x : 0n;
  };
  const before = others(prevSnapshot);
  const after = others(snapshot);
  const diff = after > before ? after - before : before - after;
  if (diff === 0n) return [];
  if (before > 0n && diff * 100n < before * BigInt(RULES.liquidityChangePct)) return [];
  return [make('liquidity_change', `liquidity_change:${snapshot.blockNumber}`, {
    from: before.toString(), to: after.toString(), changePct: before > 0n ? Number((diff * 10000n) / before) / 100 : null, tick: snapshot.tick,
  }, nowMs)];
}

function staleData(lastGoodReadAt, nowMs) {
  if (!lastGoodReadAt) return [];
  const last = new Date(lastGoodReadAt).getTime();
  const ageMs = nowMs - last;
  if (!(ageMs >= RULES.staleSec * 1000)) return [];
  // One key per 5-minute bucket, so a long outage gets a fresh row each bucket. A row lives until
  // the end of the NEXT bucket: the next bucket's row is written at its first detection, which is
  // within one tick of its start, so the row never expires before its successor exists.
  const bucketMs = TTL_SEC.stale_data * 1000;
  const bucket = Math.floor(nowMs / bucketMs);
  const a = make('stale_data', `stale_data:${last}:${bucket}`, { lastGoodReadAt: new Date(last), ageSec: Math.floor(ageMs / 1000) }, nowMs);
  return [{ ...a, expiresAt: new Date((bucket + 2) * bucketMs) }];
}

// snapshot === null means this tick's read failed: only stale_data can be judged.
function detectAnomalies({ newSwaps = [], recentSwaps = [], prevSnapshot = null, snapshot = null, lastGoodReadAt = null, nowMs }) {
  const all = mergeSwaps(recentSwaps, newSwaps);
  const found = [...staleData(lastGoodReadAt, nowMs), ...roundTrips(newSwaps, all, nowMs), ...sandwiches(newSwaps, all, nowMs)];
  if (snapshot) found.push(...priceJump(all, prevSnapshot, snapshot, nowMs), ...concentration(all, snapshot, nowMs), ...liquidityChange(prevSnapshot, snapshot, nowMs));
  const byKey = new Map();
  for (const a of found) if (!byKey.has(a.key)) byKey.set(a.key, a);
  return [...byKey.values()];
}

module.exports = { detectAnomalies, RULES, SEVERITY, TTL_SEC };
