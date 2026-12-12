'use strict';

const { addressSet } = require('../market/outside');
const { organicFilter } = require('../market/metrics');
const { RULES, TTL_SEC } = require('../market/anomalies');
const { STOP_MODES } = require('./moduleB');

const MINUTE = 60;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const DRAW_DOWN = 0.35;
const THIRTY_MINUTES = 30 * MINUTE;
const RECOVERY_CLOSES = 15;
const RECOVERY_LIFT = Math.log1p(0.03);
const COUNTER_DEFAULTS = { counterReactSec: 120, counterMinHits: 3, counterLookbackMin: 360 };
const knownPrice = (n) => Number.isFinite(n) && n > 0;
const knownSec = (n) => Number.isSafeInteger(n) && n > 0;
const knownBlock = (n) => Number.isSafeInteger(n) && n >= 0;
const knownAddress = (s) => typeof s === 'string' && s.length > 0;
const lower = (s) => s.toLowerCase();
const knownSide = (side) => side === 'buy' || side === 'sell';
const closeBoundary = (sec) => Math.floor(sec / MINUTE) * MINUTE;
const matchesPrice = (a, b) => Math.abs(a - b) <= 8 * Number.EPSILON * Math.max(a, b);
const ordered = (a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex || 0;

function storedTime(value) {
  if (!(value instanceof Date) && typeof value !== 'string') return null;
  const ms = new Date(value).getTime();
  return Number.isFinite(ms) ? Math.ceil(ms / 1000) : null;
}

// A complete head read alone does not prove historical coverage. The coverage floor attests to
// every swap since that second. An anchor supplies the pool price at or before the window edge.
// A snapshot is a confirmation of the last swap's price at the end of its block.
function readHistory(tape, read) {
  const cutoff = read.blockTime - DAY;
  if (!tape || tape.complete !== true || !knownSec(tape.coveredFromSec) || tape.coveredFromSec > cutoff
    || !Array.isArray(tape.points) || !Array.isArray(tape.swaps)) return null;

  const swaps = [];
  const transactions = new Map();
  for (const s of tape.swaps) {
    if (!s || !knownSec(s.blockTime) || !knownBlock(s.blockNumber)) return null;
    if (s.blockNumber > read.blockNumber) continue;
    if (s.blockTime > read.blockTime || !knownBlock(s.logIndex) || !knownPrice(s.priceAfter)
      || !knownAddress(s.trader) || !knownAddress(s.txHash) || !knownSide(s.side)
      || !Number.isFinite(s.quote) || s.quote < 0) return null;
    const hash = lower(s.txHash);
    const recorded = transactions.get(hash);
    if (recorded && (recorded.blockNumber !== s.blockNumber || lower(recorded.trader) !== lower(s.trader))) return null;
    transactions.set(hash, s);
    swaps.push({ ...s, price: s.priceAfter });
  }
  const points = [];
  for (const p of [...tape.points, read]) {
    if (!p || !knownSec(p.blockTime) || !knownBlock(p.blockNumber)) return null;
    if (p.blockNumber > read.blockNumber) continue;
    if (p.blockTime > read.blockTime || !knownPrice(p.mid)) return null;
    points.push({ blockTime: p.blockTime, blockNumber: p.blockNumber, logIndex: Infinity, price: p.mid });
  }
  const events = [...swaps, ...points].sort(ordered);
  let anchor = null;
  let prior = null;
  for (const e of events) {
    if (prior && (e.blockTime < prior.blockTime || (e.blockNumber === prior.blockNumber && e.blockTime !== prior.blockTime))) return null;
    if (prior && e.blockNumber === prior.blockNumber && e.logIndex === prior.logIndex
      && (e.logIndex !== Infinity || !matchesPrice(e.price, prior.price))) return null;
    prior = e;
    if (e.blockTime >= tape.coveredFromSec && e.blockTime <= cutoff) anchor = e;
  }
  if (anchor === null) return null;

  const moves = [anchor];
  let price = anchor.price;
  for (const e of events.slice(events.indexOf(anchor) + 1)) {
    if (e.logIndex === Infinity) {
      if (!matchesPrice(price, e.price)) return null;
    } else {
      price = e.price;
      moves.push(e);
    }
  }
  return { moves, swaps: moves.slice(1) };
}

function activeScalpers(anomalies, candidates, nowSec) {
  const tx = new Map(candidates.map((s) => [lower(s.txHash), s]));
  const rounds = new Map();
  for (const a of anomalies) {
    if (a?.type !== 'round_trip' || !a.evidence) continue;
    const until = storedTime(a.expiresAt);
    const { buyTx, sellTx } = a.evidence;
    if (!(until > nowSec) || !knownAddress(buyTx) || !knownAddress(sellTx)) continue;
    const buy = tx.get(lower(buyTx));
    const sell = tx.get(lower(sellTx));
    if (!buy || !sell || buy === sell || buy.side !== 'buy' || sell.side !== 'sell' || lower(buy.trader) !== lower(sell.trader)) continue;
    if (Math.abs(buy.blockTime - sell.blockTime) > RULES.roundTripSec && Math.abs(buy.blockNumber - sell.blockNumber) > RULES.roundTripBlocks) continue;
    const who = lower(buy.trader);
    if (!rounds.has(who)) rounds.set(who, { buys: new Set(), sells: new Set(), until: 0 });
    const joined = rounds.get(who);
    joined.buys.add(lower(buyTx));
    joined.sells.add(lower(sellTx));
    joined.until = Math.max(joined.until, until);
  }
  return [...rounds].filter(([, r]) => r.buys.size >= 2 && r.sells.size >= 2).map(([who, r]) => [who, r.until]);
}

function counterEvidence({ candidates, ownTrades, nowSec, settings }) {
  const { counterReactSec, counterMinHits, counterLookbackMin } = { ...COUNTER_DEFAULTS, ...settings };
  const cutoff = nowSec - counterLookbackMin * MINUTE;
  const ours = ownTrades.flatMap((t) => {
    const time = t?.time ?? t?.blockTime;
    return Number.isFinite(time) && time >= cutoff && time <= nowSec && knownSide(t.side) && (t.status === undefined || t.status === 'filled')
      ? [{ time, side: t.side }]
      : [];
  }).sort((a, b) => a.time - b.time);
  const hits = new Map();
  let first = 0;
  for (const s of candidates) {
    if (s.blockTime < cutoff) continue;
    while (first < ours.length && ours[first].time < s.blockTime - counterReactSec) first += 1;
    const who = lower(s.trader);
    const hit = hits.get(who) || { trades: new Set(), tx: new Set(), latest: 0 };
    const tx = lower(s.txHash);
    if (hit.tx.has(tx)) continue;
    for (let i = first; i < ours.length && ours[i].time < s.blockTime; i += 1) {
      const mine = `${ours[i].time}:${ours[i].side}`;
      if (ours[i].side === s.side || hit.trades.has(mine)) continue;
      hit.trades.add(mine);
      hit.tx.add(tx);
      hit.latest = s.blockTime;
      hits.set(who, hit);
      break;
    }
  }
  return [...hits].filter(([, hit]) => hit.trades.size >= counterMinHits).map(([who, hit]) => [who, hit.latest + TTL_SEC.round_trip]);
}

function sandwichExpiry(anomalies, nowSec) {
  let until = 0;
  for (const a of anomalies) {
    if (a?.type !== 'sandwich') continue;
    const end = storedTime(a.expiresAt) ?? (storedTime(a.at) ?? nowSec) + TTL_SEC.sandwich;
    if (end > nowSec) until = Math.max(until, end);
  }
  return until;
}

function marketPrices(moves, outside, nowSec) {
  const raw = [];
  let excludedLift = 0;
  for (const e of moves) {
    const logPrice = Math.log(e.price);
    const prev = raw.at(-1);
    // Retain the adjusted level through later trades, including a small outside swap at an
    // elevated price. Removing a single tainted close would still credit its lift a minute later.
    if (prev && e.side === 'buy' && !outside(e)) excludedLift += Math.max(0, logPrice - prev.logPrice);
    raw.push({ sec: e.blockTime, block: e.blockNumber, price: e.price, logPrice, clean: logPrice - excludedLift });
  }

  const closes = [];
  let i = 0;
  for (let sec = closeBoundary(nowSec - DAY) + MINUTE; sec <= closeBoundary(nowSec); sec += MINUTE) {
    while (i + 1 < raw.length && raw[i + 1].sec < sec) i += 1;
    closes.push({ ...raw[i], sec });
  }
  return { raw, closes };
}

function flowSince(candidates, cutoff) {
  let buy = 0;
  let sell = 0;
  let lastTrade = null;
  let lastBuy = null;
  const tx = new Map();
  for (const s of candidates) {
    if (s.blockTime <= cutoff) continue;
    if (s.side === 'buy') buy += s.quote;
    else sell += s.quote;
    lastTrade = s.blockTime;
    const key = lower(s.txHash);
    const leg = tx.get(key) || { net: 0, time: s.blockTime };
    leg.net += s.side === 'buy' ? s.quote : -s.quote;
    tx.set(key, leg);
  }
  for (const { net, time } of tx.values()) if (net > 0) lastBuy = Math.max(lastBuy ?? 0, time);
  const volume = buy + sell;
  return { buy, sell, informed: tx.size >= 2 && Number.isFinite(volume), sellShare: volume > 0 && Number.isFinite(volume) ? sell / volume : null, lastTrade, lastBuy };
}

function priceAt(raw, sec) {
  for (let i = raw.length - 1; i > 0; i -= 1) if (raw[i].sec <= sec) return raw[i];
  return raw[0];
}

function dropped(raw, nowSec, seconds, fraction, previousBlock) {
  // Retain descending peaks inside the window, including the last price before its boundary.
  // Evaluate newly observed swaps as well as the latest price so a fast round trip cannot hide a fall.
  const points = [...raw, { ...raw.at(-1), sec: nowSec, block: Infinity }];
  const peaks = [];
  let first = 0;
  let front = 0;
  for (let i = 0; i < points.length; i += 1) {
    const point = points[i];
    while (first + 1 < i && points[first + 1].sec <= point.sec - seconds) first += 1;
    while (front < peaks.length && peaks[front] < first) front += 1;
    if (point.block > previousBlock && point.sec >= nowSec - seconds && front < peaks.length
      && point.price <= points[peaks[front]].price * (1 - fraction)) return true;
    while (peaks.length > front && points[peaks.at(-1)].price <= point.price) peaks.pop();
    peaks.push(i);
  }
  return false;
}

function windowLow(raw, fromSec, untilSec) {
  let low = priceAt(raw, fromSec).clean;
  for (const point of raw) {
    if (point.sec >= fromSec && point.sec < untilSec) low = Math.min(low, point.clean);
  }
  return low;
}

function recoveryOf(raw, closes, nowSec, hour, day) {
  const last = raw.at(-1);
  const dayOpen = priceAt(raw, nowSec - DAY).price;
  const priorLow = windowLow(raw, nowSec - HOUR, nowSec - THIRTY_MINUTES);
  const latestLow = windowLow(raw, nowSec - THIRTY_MINUTES, nowSec + 1);
  const lastFifteen = closes.slice(-RECOVERY_CLOSES);
  const sustainedLift = lastFifteen.every((c) => c.clean - priorLow >= RECOVERY_LIFT - 1e-12)
    && last.clean - priorLow >= RECOVERY_LIFT - 1e-12;
  const higherLow = latestLow > priorLow + 1e-12;
  const pressureEased = hour.informed && hour.sellShare <= 0.6;
  const severeDay = last.price <= dayOpen * 0.75 || last.clean - raw[0].clean <= Math.log(0.75) + 1e-12
    || (day.sellShare !== null && day.sellShare >= 0.7);
  const severeDayRecovery = last.clean > priceAt(raw, nowSec - HOUR).clean + 1e-12 && hour.buy >= hour.sell;
  return {
    higherLow, sustainedLift, pressureEased, severeDay, severeDayRecovery,
    recoverySinceSec: lastFifteen[0].sec - MINUTE,
    recovered: higherLow && sustainedLift && pressureEased && (!severeDay || severeDayRecovery),
  };
}

function hold(previousAt, nowSec, reason, recovery) {
  if (reason) return nowSec;
  if (previousAt === null || (recovery?.recovered && recovery.recoverySinceSec >= previousAt)) return null;
  return previousAt;
}

function rearmedDuringGap(old, closes, high24h) {
  if (!old.episodeId || !knownSec(old.lastCloseSec) || !knownPrice(old.episodeHigh24h)) return false;
  // The previous and current 24-hour windows together cover each intervening window for a gap of
  // up to one day. Using the larger high keeps rearming conservative when the earlier window rolls.
  if (closes.at(-1).sec - old.lastCloseSec > DAY) return false;
  const threshold = Math.max(old.episodeHigh24h, high24h) * (1 - DRAW_DOWN);
  return closes.some((c) => c.sec > old.lastCloseSec && c.price > threshold);
}

function assessManagedMarket({ previous = null, tape, read, moduleBMode, anomalies = [], ownTrades = [], ourAddress = null, excluded = [], counters = null, minOutsideQuote, counterSettings }) {
  const old = previous || {};
  const readKnown = read && knownSec(read.blockTime) && knownBlock(read.blockNumber) && knownPrice(read.mid);
  const orderedRead = readKnown && (!knownSec(old.asOfSec) || read.blockTime >= old.asOfSec)
    && (!knownBlock(old.asOfBlock) || read.blockNumber >= old.asOfBlock);
  const nowSec = orderedRead ? read.blockTime : old.asOfSec ?? null;
  const anomalyList = Array.isArray(anomalies) ? anomalies : [];
  const sandwichUntilSec = Math.max(old.sandwichUntilSec || 0, nowSec === null ? 0 : sandwichExpiry(anomalyList, nowSec));
  let counterUntilSec = old.counterUntilSec || 0;
  const mode = typeof moduleBMode === 'string' ? moduleBMode : moduleBMode?.mode;
  const modeReason = STOP_MODES.includes(mode) ? `module_b_${mode}` : null;
  const ex = addressSet(excluded);
  const against = addressSet(counters);
  const evidenceKnown = ex && against && (ourAddress === null || knownAddress(ourAddress)) && Array.isArray(anomalies) && Array.isArray(ownTrades)
    && Number.isFinite(minOutsideQuote) && minOutsideQuote >= 0;
  const history = orderedRead && evidenceKnown ? readHistory(tape, read) : null;
  let high24h = null;
  let highSec = null;
  let drawdownPct = null;
  let inDrawdown = false;
  let episodeId = old.episodeId ?? null;
  let episodeHigh24h = old.episodeHigh24h ?? null;
  let lastCloseSec = old.lastCloseSec ?? null;
  let recovery = null;
  let rapidDrop = null;
  let highPressure = false;
  let exitFlowQuote = 0;
  let lastOutsideSec = null;
  let lastOutsideBuySec = null;
  let hourSellShare = null;
  let daySellShare = null;

  if (history) {
    const organic = organicFilter({ ourAddress, excluded: ex });
    const meaningful = history.swaps.filter((s) => organic(s) && s.quote > 0 && s.quote >= minOutsideQuote);
    const repeated = [...activeScalpers(anomalyList, meaningful, nowSec), ...counterEvidence({ candidates: meaningful, ownTrades, nowSec, settings: counterSettings })];
    for (const [who, until] of repeated) {
      against.add(who);
      counterUntilSec = Math.max(counterUntilSec, until);
    }
    const outside = organicFilter({ ourAddress, excluded: [...ex, ...against] });
    const candidates = meaningful.filter(outside);
    const { raw, closes } = marketPrices(history.moves, outside, nowSec);
    const hour = flowSince(candidates, nowSec - HOUR);
    const day = flowSince(candidates, nowSec - DAY);
    recovery = recoveryOf(raw, closes, nowSec, hour, day);
    highPressure = (hour.sellShare !== null && hour.sellShare > 0.6) || (recovery.severeDay && !recovery.severeDayRecovery);
    const previousBlock = old.lastTapeBlock ?? -1;
    rapidDrop = dropped(raw, nowSec, 5 * MINUTE, 0.05, previousBlock) ? 'rapid_drop_5m'
      : dropped(raw, nowSec, 15 * MINUTE, 0.10, previousBlock) ? 'rapid_drop_15m' : null;
    const lastClose = closes.at(-1);
    lastCloseSec = lastClose.sec;
    const high = closes.reduce((best, c) => c.price >= best.price ? c : best);
    high24h = high.price;
    highSec = high.sec;
    const threshold = high24h * (1 - DRAW_DOWN);
    const change = (1 - read.mid / high24h) * 100;
    drawdownPct = Number.isFinite(change) ? change : null;
    const closeQualifies = lastClose.price <= threshold;
    if (!closeQualifies) episodeId = null;
    else if (episodeId === null || rearmedDuringGap(old, closes, high24h)) episodeId = `drawdown-${lastCloseSec}`;
    episodeHigh24h = episodeId === null ? null : high24h;
    inDrawdown = closeQualifies && read.mid <= threshold;
    exitFlowQuote = hour.informed ? Math.max(0, hour.buy - hour.sell) : 0;
    lastOutsideSec = day.lastTrade;
    lastOutsideBuySec = day.lastBuy;
    hourSellShare = hour.sellShare;
    daySellShare = day.sellShare;
  }

  const mev = nowSec !== null && sandwichUntilSec > nowSec ? 'sandwich'
    : nowSec !== null && counterUntilSec > nowSec ? 'repeated_counter_flow' : null;
  const buyHazard = modeReason || mev || rapidDrop;
  const sellHazard = buyHazard || (highPressure ? 'outside_sell_pressure' : null);
  // A data or operator hold can clear when its own condition clears. Recovery latches apply to
  // demonstrated market hazards and do not turn a restart in a quiet pool into a sell-off.
  const marketHazard = mev || rapidDrop || (mode === 'sell_off' ? modeReason : null);
  const buyPausedAtSec = hold(old.buyPausedAtSec ?? null, nowSec, marketHazard, recovery);
  const sellPausedAtSec = hold(old.sellPausedAtSec ?? null, nowSec, marketHazard || highPressure, recovery);
  const commonReason = buyHazard || (!history ? 'market_history_unavailable' : null);
  const buyReason = commonReason || (buyPausedAtSec !== null ? 'awaiting_recovery' : null);
  const sellReason = sellHazard || commonReason || (sellPausedAtSec !== null ? 'awaiting_recovery' : null)
    || (exitFlowQuote <= 0 ? 'no_outside_buying' : null);
  const eligible = inDrawdown && recovery?.recovered === true && buyReason === null;
  return {
    buyPaused: buyReason !== null, sellPaused: sellReason !== null, buyReason, sellReason,
    buyPausedAtSec, sellPausedAtSec, sandwichUntilSec, counterUntilSec,
    asOfSec: nowSec, asOfBlock: orderedRead ? read.blockNumber : old.asOfBlock ?? null,
    lastTapeBlock: history ? read.blockNumber : old.lastTapeBlock ?? null,
    eligible, inDrawdown, high24h, highSec, drawdownPct, episodeId, episodeHigh24h, lastCloseSec, recovery,
    exitFlowQuote, lastOutsideSec, lastOutsideBuySec, hourSellShare, daySellShare,
  };
}

module.exports = { assessManagedMarket };
