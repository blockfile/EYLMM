'use strict';
const { patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { nextSeq } = require('../db/counters');
const { swapsAfter, swapAtOrBefore } = require('../db/swaps');
const repo = require('../db/bands');
const { emitStatus } = require('../agent/commands');
const { bandsOf } = require('../exec/portfolio');
const { EMPTY_BOOK, holdings, markBand, accrueFee, bookValue, bookedOf } = require('./book');
const { landPaperPost, landingPrice, swapFees } = require('./paper');
const { isConverted } = require('./ladder');
const { bandsStateOf, COUNTED, IN_POOL, UNVALUED_ALERT_MS, UNVALUED_REMOVE_MS, UNVALUED_REPEAT_MS } = require('./state');

// Step 9's band book (stage 3 spec §A6 step 9, §A7, §A8.6): the recorded swaps since the fee cursor
// and the post due, in time order (fees to the bands live at each swap; the post landing at the last
// recorded price), then each band's conversion to the read's price as one fill, then the book's value.
// The row's entries are made in memory on the paper row, which the caller saves; commit() then writes
// the documents, the state and the events (Plan ruling 5). The trading baselines are not touched
// here: band gas waits in `bands.tradingGasPendingQuote` for the caller's rollTrading, which runs
// after this and before the loss limits (spec §A8.5).

const END_OF_BLOCK = Number.MAX_SAFE_INTEGER;
const posOf = (s) => ({ blockNumber: s.blockNumber, logIndex: s.logIndex });
const secOf = (d) => (d ? Math.floor(new Date(d).getTime() / 1000) : null);
const brief = (b, status = b.status) => ({ id: b.id, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper, status });
const emptyBook = (b) => BigInt(b.quoteRaw) === 0n && BigInt(b.tokenRaw) === 0n && Object.keys(b.marks).length === 0;
const raw = (x) => BigInt(x ?? 0).toString();

// Why a post due cannot land on this read, or null (Plan ruling 8, Task 10 amendment). It needs a
// base fee that is a positive bigint (gas is never booked as 0), and every swap up to its landing
// time recorded, since the landing price is the last of them: step 4's cursor (`ingestCursor`, the
// last block whose swaps are all recorded) has reached the read's block, or a recorded swap after
// the landing time shows step 4 has passed it (it records whole blocks, in order).
function landingWait({ post, read, ingestCursor, swaps }) {
  const fee = read.baseFeePerGas;
  if (typeof fee !== 'bigint' || fee <= 0n) return `the read has no usable base fee (${String(fee)})`;
  const caughtUp = (Number.isInteger(ingestCursor) && ingestCursor >= read.blockNumber) || swaps.some((x) => x.blockTime > post.landsAt);
  if (!caughtUp) return `step 4 has not recorded every swap up to its landing time (swaps recorded to block ${String(ingestCursor)}, the read is at ${read.blockNumber})`;
  return null;
}

// What each burn of a landed post returns to idle (the band document's `returned`, spec §A11): its
// holdings at the landing price (what markBand moves its mark to) and its fees from its mark just
// before the landing. A band with no mark returns nothing: burnBand books nothing for it.
function returnedOf(p, burning, landing, poolInfo) {
  const marks = bandsOf(p).marks;
  return burning.map((band) => {
    const m = marks[String(band.id)];
    if (!m) return { id: band.id, quoteRaw: '0', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' };
    const h = holdings(band, landing.sqrtPriceX96, poolInfo);
    return { id: band.id, quoteRaw: h.quoteRaw.toString(), tokenRaw: h.tokenRaw.toString(), feesQuoteRaw: raw(m.feesQuoteRaw), feesTokenRaw: raw(m.feesTokenRaw) };
  });
}

// The returns ride on the post's booked entry: a post booked before a crash has no marks left for
// its burns, and its documents are written again with these same figures.
function withReturned(p, postId, returned) {
  const b = bandsOf(p);
  return { ...p, bands: { ...b, booked: b.booked.map((x) => (x.id === postId ? { ...x, returned } : x)) } };
}

function returnedFor(outcome, band) {
  const r = outcome.returned.find((x) => x.id === band.id);
  return r ? { quoteRaw: r.quoteRaw, tokenRaw: r.tokenRaw, feesQuoteRaw: r.feesQuoteRaw, feesTokenRaw: r.feesTokenRaw } : null;
}

function createBookValuer({ config, db, now, log, live }) {
  let poolInfo = null;
  let lastAlertMs = null;
  const setPool = (info) => { poolInfo = info; };

  // Spec §A8.6: an error log and a status event (band_book_unvalued) after 60 s, then every 10 min.
  async function alertUnvalued({ why, sinceMs, nowMs }) {
    if (nowMs - sinceMs < UNVALUED_ALERT_MS) return;
    if (lastAlertMs !== null && nowMs - lastAlertMs < UNVALUED_REPEAT_MS) return;
    lastAlertMs = nowMs;
    log.error(`the band book cannot be valued since ${new Date(sinceMs).toISOString()}: ${why}`);
    await emitStatus(db, config, { reason: 'band_book_unvalued' });
  }

  async function cursorAt(blockNumber) {
    const s = await swapAtOrBefore(db, { blockNumber, logIndex: END_OF_BLOCK });
    return s ? posOf(s) : { blockNumber, logIndex: END_OF_BLOCK };
  }

  // `ingestCursor` is step 4's cursor this tick (the last block whose swaps are all recorded): a
  // post due lands only once the swaps up to its landing time are recorded (landingWait).
  async function valueBook({ mode, read, portfolio, state, nowMs, ingestCursor = null }) {
    const none = { ok: true, portfolio, book: EMPTY_BOOK, hasBook: false, degraded: false, commit: async () => {} };
    if (mode !== 'paper') {
      await live.valueBook({ read }); // Part B values the live book; the stub has none
      return none;
    }
    const bs = bandsStateOf(state);
    let counted = null;
    let why = null;
    try {
      counted = await repo.bandsOfMode(db, 'paper', COUNTED);
    } catch (err) {
      why = `own bands could not be read: ${err.message}`;
    }
    const unknown = (counted || []).filter((b) => b.status === 'unknown');
    if (!why && unknown.length) why = `own band #${unknown.map((b) => b.id).join(', #')} unknown`;
    const pending = counted ? await repo.pendingPost(db, 'paper') : null;
    const b0 = bandsOf(portfolio);
    if (!why && !counted.length && !pending && emptyBook(b0)) {
      if (bs.unvaluedSince) await patchState(db, { 'bands.unvaluedSince': null });
      return none;
    }
    let degraded = false;
    if (why) {
      const sinceMs = bs.unvaluedSince ? new Date(bs.unvaluedSince).getTime() : nowMs;
      if (!bs.unvaluedSince) await patchState(db, { 'bands.unvaluedSince': new Date(nowMs) });
      await alertUnvalued({ why, sinceMs, nowMs });
      if (nowMs - sinceMs < UNVALUED_REMOVE_MS) return { ok: false, why, since: new Date(sinceMs) };
      degraded = true; // Plan ruling 2: from here on, what cannot be read counts at 0
    }
    if (!poolInfo) throw new Error('valueBook: the band runtime has not loaded the pool');

    let p = portfolio;
    // With the bands unreadable (Plan ruling 2) no swap is walked: the fee cursor waits, or the fees
    // of the swaps walked past would be lost to the bands for good.
    const walk = counted !== null;
    const cursor = !walk ? b0.feeCursor : b0.feeCursor || (await cursorAt(pending && Number.isInteger(pending.decidedBlock) ? pending.decidedBlock : read.blockNumber));
    let swaps = walk ? await swapsAfter(db, cursor, read.blockNumber) : [];
    let prev = walk ? await swapAtOrBefore(db, cursor) : null;

    // The post due. One booked before a crash has its documents written now, whatever this read
    // (Plan ruling 5): the row already holds its outcome. Otherwise it lands at landsAt once landingWait
    // allows; until then the fee walk stops at its landing time, so it lands later in time order, at
    // the last swap at or before that time.
    let due = null;
    if (pending && bookedOf(portfolio, pending.id)) {
      due = pending;
    } else if (pending && pending.landsAt <= read.blockTime) {
      const wait = landingWait({ post: pending, read, ingestCursor, swaps });
      if (wait) {
        log.warn(`band post #${pending.id} is due, but ${wait}: it lands on a later tick (Plan ruling 8)`);
        swaps = swaps.filter((x) => x.blockTime <= pending.landsAt);
      } else {
        due = pending;
      }
    }
    const oursMoved = swaps.some((x) => x.ours);
    const meta = () => ({ blockNumber: read.blockNumber, blockTime: read.blockTime, oursMoved, lpStage: Number.isInteger(read.stage) ? read.stage : null });
    const byId = new Map((counted || []).map((b) => [b.id, b]));
    const inPool = new Map((counted || []).filter((b) => IN_POOL.includes(b.status)).map((b) => [b.id, { ...b, liveSec: secOf(b.liveAt) }]));

    // Swaps and the landing in time order; a swap at the landing second comes first.
    const steps = swaps.map((x) => ({ t: x.blockTime, swap: x }));
    if (due) steps.push({ t: due.landsAt, post: due });
    steps.sort((a, b) => a.t - b.t || (a.swap ? 0 : 1) - (b.swap ? 0 : 1));
    const fills = [];
    let landed = null;
    for (const st of steps) {
      if (st.swap) {
        const liveNow = [...inPool.values()].filter((b) => b.liveSec !== null && b.liveSec <= st.swap.blockTime);
        for (const f of swapFees({ swap: st.swap, prev, bands: liveNow, seedLiquidity: read.seedLiquidity, poolInfo })) p = accrueFee(p, f);
        prev = st.swap;
        continue;
      }
      const post = st.post;
      const minting = post.bandsIn.map((id) => byId.get(id)).filter(Boolean);
      const burning = post.bandsOut.map((id) => inPool.get(id)).filter(Boolean);
      const booked = bookedOf(p, post.id);
      let outcome;
      if (booked) {
        outcome = { status: booked.status, revert: booked.revert, gasWei: null, returned: booked.returned || [] };
      } else {
        const landing = landingPrice({ lastSwap: prev, post, read });
        const returned = returnedOf(p, burning, landing, poolInfo); // the marks before the landing
        const r = landPaperPost(p, { post, minting, burning, landing, baseFeePerGas: read.baseFeePerGas, poolInfo, meta: meta() });
        const keep = r.status === 'landed' && burning.length > 0;
        p = keep ? withReturned(r.portfolio, post.id, returned) : r.portfolio;
        fills.push(...r.fills);
        outcome = { status: r.status, revert: r.revert, gasWei: r.gasWei, returned: keep ? returned : [] };
      }
      if (outcome.status === 'landed') {
        for (const band of burning) inPool.delete(band.id);
        for (const band of minting) inPool.set(band.id, { ...band, status: 'live', liveSec: post.landsAt });
      }
      landed = { post, outcome, minting, burning };
    }

    // Each band's conversion to the read's price (spec §A7.3).
    for (const band of inPool.values()) {
      const r = markBand(p, { band, sqrtPriceX96: read.sqrtPriceX96, poolInfo, meta: meta() });
      p = r.portfolio;
      if (r.fill) fills.push(r.fill);
    }
    const converted = [...inPool.values()].filter((b) => !b.convertedAt && isConverted(b, read.sqrtPriceX96));
    const feeCursor = !walk ? b0.feeCursor : swaps.length ? posOf(swaps[swaps.length - 1]) : cursor;
    p = { ...p, bands: { ...bandsOf(p), feeCursor } };

    // The value: positions from liquidity at the price (an unknown band's too), fees from the marks
    // (0 for an unknown band's, which cannot be read), and idle (spec §A8.1, Plan ruling 2).
    const valued = [...inPool.values(), ...unknown];
    const book = bookValue({ bands: valued, portfolio: p, sqrtPriceX96: read.sqrtPriceX96, poolInfo, zeroFees: new Set(unknown.map((b) => b.id)) });

    const commit = async () => {
      if (landed) await commitLanding(landed, bs, nowMs);
      if (fills.length) {
        const docs = [];
        for (const f of fills) docs.push({ id: await nextSeq(db, 'band_fill'), at: new Date(nowMs), ...f });
        await repo.insertBandFills(db, docs);
      }
      const marks = bandsOf(p).marks;
      for (const band of inPool.values()) {
        const m = marks[String(band.id)];
        if (m) await repo.updateBand(db, band.id, { last: { sqrtPriceX96: m.sqrtPriceX96, quoteRaw: m.quoteRaw, tokenRaw: m.tokenRaw }, feesQuoteRaw: m.feesQuoteRaw, feesTokenRaw: m.feesTokenRaw });
      }
      for (const band of converted) {
        await repo.updateBand(db, band.id, { convertedAt: new Date(nowMs) });
        await emitEvent(db, 'band_converted', { mode: 'paper', band: brief(band, 'live') });
      }
      if (!degraded && bs.unvaluedSince) await patchState(db, { 'bands.unvaluedSince': null });
    };
    return { ok: true, portfolio: p, book, hasBook: true, degraded, commit };
  }

  // A landed or reverted post's documents, state and events. The post's own status is written last:
  // a commit cut short leaves it pending, and the next read (finding it booked on the row) writes every
  // document again. Each write is safe to repeat; an event may then go out twice.
  async function commitLanding({ post, outcome, minting, burning }, bs, nowMs) {
    const at = new Date(post.landsAt * 1000);
    const set = { status: outcome.status, revert: outcome.revert, resolvedAt: new Date(nowMs) };
    if (outcome.gasWei !== null) set.gasWei = outcome.gasWei.toString();
    if (outcome.status === 'landed') {
      for (const band of minting) await repo.setBandStatus(db, band.id, { from: ['pending_mint'], to: 'live', set: { liveAt: at } });
      for (const band of burning) {
        await repo.setBandStatus(db, band.id, { from: ['pending_burn'], to: 'removed', set: { removedAt: at, reason: post.reason, returned: returnedFor(outcome, band) } });
      }
      if (post.purpose === 'remove') {
        await patchState(db, { 'bands.removedAt': at, 'bands.ladder': null });
      } else {
        const ladder = bs.ladder && bs.ladder.id === post.ladderId ? bs.ladder : { id: post.ladderId, mode: 'paper', centreTick: post.centreTick, decidedAt: post.decidedAt };
        await patchState(db, { 'bands.ladder': { ...ladder, landedAt: at, returnPending: post.purpose === 'recentre' } });
        await emitEvent(db, 'band_placed', { mode: 'paper', postId: post.id, purpose: post.purpose, ladderId: post.ladderId, bands: minting.map((b) => brief(b, 'live')) });
      }
      if (burning.length) await emitEvent(db, 'band_removed', { mode: 'paper', postId: post.id, reason: post.reason, bands: burning.map((b) => brief(b, 'removed')) });
    } else {
      for (const band of minting) await repo.setBandStatus(db, band.id, { from: ['pending_mint'], to: 'failed', set: { reason: outcome.revert } });
      for (const band of burning) await repo.setBandStatus(db, band.id, { from: ['pending_burn'], to: 'live', set: { burnPostId: null } });
      if (post.purpose !== 'remove') await patchState(db, { 'bands.ladder': post.prevLadder ?? null });
      await emitEvent(db, 'band_post_failed', { mode: 'paper', postId: post.id, purpose: post.purpose, reason: 'reverted', revert: outcome.revert, retrying: false });
      log.warn(`band post #${post.id} (${post.purpose}) reverted: ${outcome.revert}`);
    }
    await repo.setPostStatus(db, post.id, { set });
  }

  return { setPool, valueBook };
}

module.exports = { createBookValuer };
