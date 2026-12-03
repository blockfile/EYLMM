'use strict';
const { patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { nextSeq } = require('../db/counters');
const { swapsAfter, swapAtOrBefore } = require('../db/swaps');
const repo = require('../db/bands');
const { emitStatus } = require('../agent/commands');
const { bandsOf } = require('../exec/portfolio');
const { MIN_SQRT_PRICE, MAX_SQRT_PRICE } = require('../market/v4math');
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
//
// A book that cannot be valued (spec §A8.6) is answered here, never thrown: the band collections
// unreadable, an unknown band, or a walk that fails all start the same 60 s alert and 600 s rule, and
// after 600 s the book values degraded. The one throw is a read with no usable price, stage 1's
// unvalued row, which no 600 s rule covers (nothing can be valued without a price). It carries
// `code: NO_USABLE_PRICE`, so the caller can tell it apart: any other failure in here (the pool not
// loaded, a malformed row) is answered under the unvalued rule too.

const END_OF_BLOCK = Number.MAX_SAFE_INTEGER;
const DIGITS = /^\d+$/;
const posOf = (s) => ({ blockNumber: s.blockNumber, logIndex: s.logIndex });
const secOf = (d) => (d ? Math.floor(new Date(d).getTime() / 1000) : null);
const brief = (b, status = b.status) => ({ id: b.id, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper, status });
const emptyBook = (b) => BigInt(b.quoteRaw) === 0n && BigInt(b.tokenRaw) === 0n && Object.keys(b.marks).length === 0;
const raw = (x) => BigInt(x ?? 0).toString();
const NO_USABLE_PRICE = 'no_usable_price';
// An idle balance the row can be read as: a whole number of raw units, not below 0.
const readableRaw = (x) => (typeof x === 'bigint' ? x >= 0n : DIGITS.test(String(x)));
// A √P v4 can hold (a bigint, or its decimal string).
function usablePrice(x) {
  if (typeof x !== 'bigint' && !DIGITS.test(String(x ?? ''))) return false;
  const v = BigInt(x);
  return v >= MIN_SQRT_PRICE && v < MAX_SQRT_PRICE;
}

// Why a post due cannot land on this read, or null (Plan ruling 8, Task 10 amendment). It needs a
// base fee that is a positive bigint (gas is never booked as 0), and every swap up to its landing
// time recorded, since the landing price is the last of them. Step 4's cursor (`ingestCursor`, the
// last block whose swaps are all recorded) is the only proof: it has reached the read's block; or it
// is one block short of it (as step 4 always is: the cleanup's M12 reads the head block again on the
// next tick) and the read's block, the only one not recorded, is after the landing time; or one of
// `swaps` (the walk's, which stop at that cursor) is after the landing time (ingest records whole
// blocks, in order, up to its cursor). Without a cursor nothing is proven.
function landingWait({ post, read, ingestCursor, swaps }) {
  const fee = read.baseFeePerGas;
  if (typeof fee !== 'bigint' || fee <= 0n) return `the read has no usable base fee (${String(fee)})`;
  const caughtUp = Number.isInteger(ingestCursor) && (ingestCursor >= read.blockNumber
    || (ingestCursor === read.blockNumber - 1 && read.blockTime > post.landsAt)
    || swaps.some((x) => x.blockTime > post.landsAt));
  if (!caughtUp) return `step 4 has not recorded every swap up to its landing time (swaps recorded to block ${String(ingestCursor)}, the read is at ${read.blockNumber})`;
  return null;
}

// What each burn of a landed post returns to idle (the band document's `returned`, spec §A11): its
// holdings at the landing price (what markBand moves its mark to) and its fees from its mark just
// before the landing. A band with no mark returns nothing: burnBand books nothing for it. The band
// step's paper close (src/bands/step.js) books its burns with this too, at the read's price.
function returnedOf(p, burning, landing, poolInfo) {
  const marks = bandsOf(p).marks;
  return burning.map((band) => {
    const m = marks[String(band.id)];
    if (!m) return { id: band.id, quoteRaw: '0', tokenRaw: '0', feesQuoteRaw: '0', feesTokenRaw: '0' };
    const h = holdings(band, landing.sqrtPriceX96, poolInfo);
    return { id: band.id, quoteRaw: h.quoteRaw.toString(), tokenRaw: h.tokenRaw.toString(), feesQuoteRaw: raw(m.feesQuoteRaw), feesTokenRaw: raw(m.feesTokenRaw) };
  });
}

// What a booking charged and returned rides on the post's booked entry (`gasWei`, and `returned` for
// a landed post's burns): a post booked before a crash is written again with these same figures,
// since its burns have no marks left by then.
function withBooked(p, postId, extra) {
  const b = bandsOf(p);
  return { ...p, bands: { ...b, booked: b.booked.map((x) => (x.id === postId ? { ...x, ...extra } : x)) } };
}

function returnedFor(outcome, band) {
  const r = outcome.returned.find((x) => x.id === band.id);
  return r ? { quoteRaw: r.quoteRaw, tokenRaw: r.tokenRaw, feesQuoteRaw: r.feesQuoteRaw, feesTokenRaw: r.feesTokenRaw } : null;
}

function createBookValuer({ config, db, now, log, live }) {
  let poolInfo = null;
  let lastAlertMs = null; // this episode's last alert; cleared when the book values normally
  const setPool = (info) => { poolInfo = info; };

  // Spec §A8.6: an error log and a status event (band_book_unvalued) after 60 s, then every 10 min.
  // An alert that cannot be sent is logged and tried again on the next read.
  async function alertUnvalued({ why, sinceMs, nowMs }) {
    if (nowMs - sinceMs < UNVALUED_ALERT_MS) return;
    if (lastAlertMs !== null && nowMs - lastAlertMs < UNVALUED_REPEAT_MS) return;
    log.error(`the band book cannot be valued since ${new Date(sinceMs).toISOString()}: ${why}`);
    try {
      await emitStatus(db, config, { reason: 'band_book_unvalued' });
      lastAlertMs = nowMs;
    } catch (err) {
      log.error(`the band_book_unvalued alert could not be sent, and goes again on the next read: ${err.message}`);
    }
  }

  // The unvalued rule (spec §A8.6): unvaluedSince set at the first failure, the alert, and for the
  // first 600 s no valuation ({ ok: false }). null after 600 s: the book values degraded.
  async function unvalued({ why, bs, nowMs }) {
    const sinceMs = bs.unvaluedSince ? new Date(bs.unvaluedSince).getTime() : nowMs;
    if (!bs.unvaluedSince) await patchState(db, { 'bands.unvaluedSince': new Date(nowMs) });
    await alertUnvalued({ why, sinceMs, nowMs });
    return nowMs - sinceMs < UNVALUED_REMOVE_MS ? { ok: false, why, since: new Date(sinceMs) } : null;
  }

  // The book values normally: the episode is over.
  async function settled(bs) {
    lastAlertMs = null;
    if (bs.unvaluedSince) await patchState(db, { 'bands.unvaluedSince': null });
  }

  async function cursorAt(blockNumber) {
    const s = await swapAtOrBefore(db, { blockNumber, logIndex: END_OF_BLOCK });
    return s ? posOf(s) : { blockNumber, logIndex: END_OF_BLOCK };
  }

  // The degraded book past 600 s when the band documents or posts cannot be read, or the walk failed
  // (Plan ruling 2): nothing is walked, landed or marked, so the row is as it was and the fee cursor
  // waits. Principal comes from each counted band's liquidity at the read's price where the row marks
  // it (a post booked before a crash included), an unknown band's fees count 0, and what cannot be
  // computed or read (the bands unreadable, a band whose range cannot be, an idle balance that is not
  // a whole number of raw units) counts 0 (spec §A8.6).
  function staticBook({ portfolio, counted, unknown, read }) {
    const b = bandsOf(portfolio);
    const idle = { quoteRaw: readableRaw(b.quoteRaw) ? b.quoteRaw : '0', tokenRaw: readableRaw(b.tokenRaw) ? b.tokenRaw : '0' };
    if (idle.quoteRaw !== b.quoteRaw || idle.tokenRaw !== b.tokenRaw) log.error(`the paper row's idle band balances cannot be read (${String(b.quoteRaw)}, ${String(b.tokenRaw)}), so they count 0`);
    const at = { portfolio: { ...portfolio, bands: { ...b, ...idle } }, sqrtPriceX96: read.sqrtPriceX96, poolInfo };
    let book;
    try {
      book = bookValue({ ...at, bands: counted || [], zeroFees: new Set(unknown.map((b) => b.id)) });
    } catch (err) {
      log.error(`the band book's positions cannot be valued, so they count 0: ${err.message}`);
      book = bookValue({ ...at, bands: [] });
    }
    return { ok: true, portfolio, book, hasBook: true, degraded: true, commit: async () => {} };
  }

  // `ingestCursor` is step 4's cursor this tick (the last block whose swaps are all recorded): the
  // walk stops there, and a post due lands only once the swaps up to its landing time are recorded.
  // The one throw is a read with no usable price (NO_USABLE_PRICE). Any other failure (the pool not
  // loaded, a malformed row, a read past the ones handled below) is unvalued under the same 60 s and
  // 600 s rule, then values degraded with nothing it could not read (Task 12 review): the positions
  // from the counted bands' liquidity at the read's price whenever their records can be read (a
  // paper principal is never zeroed, spec §A8.6), 0 only when they cannot.
  async function valueBook(args) {
    try {
      return await valueOnce(args);
    } catch (err) {
      if ((err && err.code === NO_USABLE_PRICE) || args.mode !== 'paper') throw err;
      const stop = await unvalued({ why: `the band book could not be valued: ${err.message}`, bs: bandsStateOf(args.state), nowMs: args.nowMs });
      if (stop) return stop;
      let counted = null;
      try {
        counted = await repo.bandsOfMode(db, 'paper', COUNTED);
      } catch (readErr) {
        log.error(`own bands could not be read, so the degraded book counts their positions 0: ${readErr.message}`);
      }
      const unknown = (counted || []).filter((b) => b.status === 'unknown');
      return staticBook({ portfolio: args.portfolio, counted, unknown, read: args.read });
    }
  }

  async function valueOnce({ mode, read, portfolio, state, nowMs, ingestCursor = null }) {
    const none = { ok: true, portfolio, book: EMPTY_BOOK, hasBook: false, degraded: false, commit: async () => {} };
    if (mode !== 'paper') {
      await live.valueBook({ read }); // Part B values the live book; the stub has none
      return none;
    }
    const bs = bandsStateOf(state);
    let counted = null;
    let pending = null;
    let postsRead = false;
    let why = null;
    try {
      counted = await repo.bandsOfMode(db, 'paper', COUNTED);
    } catch (err) {
      why = `own bands could not be read: ${err.message}`;
    }
    try {
      pending = await repo.pendingPost(db, 'paper');
      postsRead = true;
    } catch (err) {
      why = why || `own band posts could not be read: ${err.message}`;
    }
    const unknown = (counted || []).filter((b) => b.status === 'unknown');
    if (!why && unknown.length) why = `own band #${unknown.map((b) => b.id).join(', #')} unknown`;
    const b0 = bandsOf(portfolio);
    const idleOk = readableRaw(b0.quoteRaw) && readableRaw(b0.tokenRaw);
    if (!why && !idleOk) why = `the paper row's idle band balances cannot be read (${String(b0.quoteRaw)}, ${String(b0.tokenRaw)})`;
    if (!why && !counted.length && !pending && emptyBook(b0)) {
      await settled(bs);
      return none;
    }
    if (!usablePrice(read && read.sqrtPriceX96)) {
      throw Object.assign(new Error(`valueBook: the read has no usable price (${String(read && read.sqrtPriceX96)})`), { code: NO_USABLE_PRICE });
    }
    if (!poolInfo) throw new Error('valueBook: the band runtime has not loaded the pool');
    let degraded = false;
    if (why) {
      const stop = await unvalued({ why, bs, nowMs });
      if (stop) return stop;
      degraded = true; // Plan ruling 2: from here on, what cannot be read counts at 0
    }
    if (counted === null || !postsRead || !idleOk) return staticBook({ portfolio, counted, unknown, read });
    try {
      return await walkBook({ read, portfolio, nowMs, ingestCursor, bs, counted, pending, unknown, degraded });
    } catch (err) {
      const stop = await unvalued({ why: `the band book could not be valued: ${err.message}`, bs, nowMs });
      if (stop) return stop;
      return staticBook({ portfolio, counted, unknown, read });
    }
  }

  // The walk, the landing, the marks and the value, on documents that could be read.
  async function walkBook({ read, portfolio, nowMs, ingestCursor, bs, counted, pending, unknown, degraded }) {
    let p = portfolio;
    const b0 = bandsOf(portfolio);
    const cursor = b0.feeCursor || (await cursorAt(pending && Number.isInteger(pending.decidedBlock) ? pending.decidedBlock : read.blockNumber));
    // Swaps past step 4's cursor are not walked: the ones before them may not all be recorded yet.
    const toBlock = Number.isInteger(ingestCursor) && ingestCursor < read.blockNumber ? ingestCursor : read.blockNumber;
    let swaps = await swapsAfter(db, cursor, toBlock);
    let prev = await swapAtOrBefore(db, cursor);

    // The post due. One booked before a crash has its documents written now, whatever this read
    // (Plan ruling 5): the row already holds its outcome. Otherwise it lands at landsAt once landingWait
    // allows; until then the fee walk stops at its landing time, so it lands later in time order, at
    // the last swap at or before that time, and its burns keep their marks (they are not marked at a
    // price past their landing time, and back again when it lands).
    let due = null;
    let waiting = null;
    if (pending && bookedOf(portfolio, pending.id)) {
      due = pending;
    } else if (pending && pending.landsAt <= read.blockTime) {
      const wait = landingWait({ post: pending, read, ingestCursor, swaps });
      if (wait) {
        log.warn(`band post #${pending.id} is due, but ${wait}: it lands on a later tick (Plan ruling 8)`);
        swaps = swaps.filter((x) => x.blockTime <= pending.landsAt);
        waiting = new Set(pending.bandsOut);
      } else {
        due = pending;
      }
    }
    const oursMoved = swaps.some((x) => x.ours);
    const meta = () => ({ blockNumber: read.blockNumber, blockTime: read.blockTime, oursMoved, lpStage: Number.isInteger(read.stage) ? read.stage : null });
    const byId = new Map(counted.map((b) => [b.id, b]));
    const inPool = new Map(counted.filter((b) => IN_POOL.includes(b.status)).map((b) => [b.id, { ...b, liveSec: secOf(b.liveAt) }]));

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
      // An unknown band is never minted: it is unproven (Plan ruling 23), and it is valued as unknown.
      const minting = post.bandsIn.map((id) => byId.get(id)).filter((b) => b && b.status !== 'unknown');
      const burning = post.bandsOut.map((id) => inPool.get(id)).filter(Boolean);
      const booked = bookedOf(p, post.id);
      let outcome;
      if (booked) {
        outcome = bookedOutcome(booked);
      } else {
        const landing = landingPrice({ lastSwap: prev, post, read });
        const returned = returnedOf(p, burning, landing, poolInfo); // the marks before the landing
        const r = landPaperPost(p, { post, minting, burning, landing, baseFeePerGas: read.baseFeePerGas, poolInfo, meta: meta() });
        const keep = r.status === 'landed' && burning.length > 0;
        p = withBooked(r.portfolio, post.id, { gasWei: r.gasWei.toString(), ...(keep ? { returned } : {}) });
        fills.push(...r.fills);
        outcome = { status: r.status, revert: r.revert, gasWei: r.gasWei.toString(), returned: keep ? returned : [] };
      }
      if (outcome.status === 'landed') {
        for (const band of burning) inPool.delete(band.id);
        for (const band of minting) inPool.set(band.id, { ...band, status: 'live', liveSec: post.landsAt });
      }
      landed = { post, outcome, minting, burning };
    }

    // Each band's conversion to the read's price (spec §A7.3), but a waiting burn's.
    const marked = [...inPool.values()].filter((b) => !(waiting && waiting.has(b.id)));
    for (const band of marked) {
      const r = markBand(p, { band, sqrtPriceX96: read.sqrtPriceX96, poolInfo, meta: meta() });
      p = r.portfolio;
      if (r.fill) fills.push(r.fill);
    }
    const converted = marked.filter((b) => !b.convertedAt && isConverted(b, read.sqrtPriceX96));
    p = { ...p, bands: { ...bandsOf(p), feeCursor: swaps.length ? posOf(swaps[swaps.length - 1]) : cursor } };

    // The value: positions from liquidity at the price (an unknown band's too), fees from the marks
    // (0 for an unknown band's, which cannot be read), and idle (spec §A8.1, Plan ruling 2).
    const valued = [...inPool.values(), ...unknown];
    const book = bookValue({ bands: valued, portfolio: p, sqrtPriceX96: read.sqrtPriceX96, poolInfo, zeroFees: new Set(unknown.map((b) => b.id)) });

    const commit = async () => {
      if (landed) await commitLanding({ db, log }, landed, bs, nowMs);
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
      if (!degraded) await settled(bs);
    };
    return { ok: true, portfolio: p, book, hasBook: true, degraded, commit };
  }

  // Step 9 valued the book, then could not value the row's tokens (its liquidation quote failed): the
  // book is unvalued as a failed read makes it, under the same episode, 60 s alert and 600 s removal
  // (spec §A8.6, final review M6). The next valuation that goes through ends the episode (settled).
  async function markUnvalued({ why, state, nowMs }) {
    await unvalued({ why, bs: bandsStateOf(state), nowMs });
  }

  return { setPool, valueBook, markUnvalued };
}

// A landed or reverted post's documents, state and events. The post's own status is written last:
// a commit cut short leaves it pending, and the next read (finding it booked on the row) writes every
// document again. Each write is safe to repeat; an event may then go out twice.
async function commitLanding({ db, log }, { post, outcome, minting, burning }, bs, nowMs) {
  const at = new Date(post.landsAt * 1000);
  const set = { status: outcome.status, revert: outcome.revert, resolvedAt: new Date(nowMs) };
  if (outcome.gasWei !== null) set.gasWei = String(outcome.gasWei);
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

// A post's outcome as the row booked it (Plan ruling 5): the figures its documents are written with.
const bookedOutcome = (booked) => ({ status: booked.status, revert: booked.revert, gasWei: booked.gasWei ?? null, returned: booked.returned || [] });

// The post in flight when the row already booked it (a commit cut short, or a crash, after step 9
// saved the row): its documents written now, from the row's booking, as the next valuation would
// write them (final review M2). Its mints and burns are found among `counted` as the walk finds them:
// an unknown band is never minted, and a burn is one still in the pool. → true when it was written.
async function commitBooked({ db, log, portfolio, pending, counted, bs, nowMs }) {
  const booked = pending ? bookedOf(portfolio, pending.id) : null;
  if (!booked) return false;
  const byId = new Map(counted.map((b) => [b.id, b]));
  const minting = pending.bandsIn.map((id) => byId.get(id)).filter((b) => b && b.status !== 'unknown');
  const burning = pending.bandsOut.map((id) => byId.get(id)).filter((b) => b && IN_POOL.includes(b.status));
  await commitLanding({ db, log }, { post: pending, outcome: bookedOutcome(booked), minting, burning }, bs, nowMs);
  return true;
}

module.exports = { createBookValuer, returnedOf, commitBooked, NO_USABLE_PRICE };
