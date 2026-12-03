'use strict';
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { getState, patchState } = require('../db/state');
const { emitEvent } = require('../db/events');
const { nextSeq } = require('../db/counters');
const { hasPendingTrade, hasUnbookedTrade } = require('../db/trades');
const { createSendsRepo } = require('../db/sends');
const repo = require('../db/bands');
const { strip } = require('../agent/strip');
const { quoteExactInAt } = require('../market/pool');
const { toNum } = require('../market/price');
const { runtimeLimitsOf } = require('../risk/limits');
const { bandsOf, shiftTrading } = require('../exec/portfolio');
const { holdings, markBand, burnBand, moveCapital, bookedOf } = require('./book');
const { openingTickOf, planLadder, bandBudget, bandSides, decideBands, SIZE_MARGIN_PCT } = require('./ladder');
const { paperPost } = require('./paper');
const { returnedOf, commitBooked } = require('./valueBook');
const { poolCheck, lpStageName } = require('./settings');
const { bandsStateOf, bandModeOf, removalInForce, removalDue, bandHolds, COUNTED, IN_POOL, REMOVAL_ALERT_MS } = require('./state');

// Step 12a (stage 3 spec §A6): the band step. In order: a removal (even with no read), holds, a post
// in flight, then place or re-centre with any move in first; at most one post a tick. While swaps
// are live the paper book closes instead (spec §A2). Part A posts on paper only and sends nothing.

const MODE = 'paper';
// Returns keep 1.1 × each target (spec §A4.1, Plan ruling 28): the over-cap trigger's bound.
const KEEP_NUM = 11n;
const KEEP_DEN = 10n;
// What the mints need the book to hold: their amounts with the 2% sizing margin, mints × 100 / 98
// (bandBudget sizes each side at 98% of what the book can use: SIZE_MARGIN_PCT).
const MARGIN_NUM = SIZE_MARGIN_PCT;
const MARGIN_DEN = 100n;
const big = (x) => BigInt(x ?? 0);
const least = (a, b) => (a < b ? a : b);
const brief = (b, status = b.status) => ({ id: b.id, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper, status });
const inPool = (bands) => bands.filter((b) => IN_POOL.includes(b.status));
// A book with no idle and no band marked on it: there is nothing left in it.
const emptyBook = (b) => big(b.quoteRaw) === 0n && big(b.tokenRaw) === 0n && Object.keys(b.marks).length === 0;

function createBandStep({ config, db, readRpc, now, log }) {
  const settings = config.bands;
  const sends = createSendsRepo(db);
  let poolInfo = null;
  let v1Table = null;
  const setPool = (info, table) => { poolInfo = info; v1Table = table; };
  // What the trading part keeps back from a move in: its gas reserve, when HYPE is the quote.
  const reserves = () => ({ quoteRaw: poolInfo.quoteIsNative ? config.gas.reserveHype : 0n, tokenRaw: 0n });
  let movesSaved = 0; // moves written to the paper row so far: a step that throws says whether it moved capital
  // A condition that repeats every tick (a read the ladder cannot be planned on) warns once, then at
  // most every 5 min, like the blocked-removal alert; the episode ends (and the next one warns at
  // once) when the condition clears.
  const warnedAt = new Map();
  function warnEvery(kind, nowMs, message) {
    const last = warnedAt.get(kind);
    if (last !== undefined && nowMs - last < REMOVAL_ALERT_MS) return;
    warnedAt.set(kind, nowMs);
    log.warn(message);
  }

  async function writeSummary({ band, read, counted, inFlight, nowMs }) {
    const stage = read && Number.isInteger(read.stage) ? read.stage : null;
    await patchState(db, { 'bands.summary': { mode: band.mode, why: band.why, count: counted.length, pending: inFlight ? 1 : 0, lpStage: stage, lpStageName: lpStageName(stage), at: new Date(nowMs) } });
  }

  // A live trade pending or unbooked, or a send signed or sent and not settled (spec §A9, review I1,
  // Plan ruling 30); `blocked` is step 2's sendsBlocked or settleFailed.
  async function tradePending(blocked) {
    if (blocked) return true;
    if ((await hasPendingTrade(db, 'live')) || (await hasUnbookedTrade(db, 'live'))) return true;
    return (await sends.getUnsettledSends()).length > 0;
  }

  // An internal move on the paper row (spec §A4.2), saved, with its band_moves rows. The trading
  // measure's baselines scale by the measure after the move over the measure before it (spec §A8.5,
  // unitised): the trading quote plus the trading tokens' own liquidation, both at the read's block.
  // The tokens before the move are step 9's figure when it gave one, else quoted here: never 0. A
  // move out that leaves the book empty closes it, so its fee cursor resets (a later book walks the
  // swaps from its own first post). The move counts as made just before the row is written: a write
  // whose reply is lost may have landed, so a step that throws from there on says it moved capital.
  // → the row.
  async function bookMove({ m, portfolio, direction, quoteRaw, tokenRaw, reason, nowMs }) {
    const qd = poolInfo.quoteDecimals;
    const sale = (tokens) => (tokens > 0n ? quoteExactInAt(readRpc, poolInfo, { side: 'sell', amountInRaw: tokens, blockTag: m.read.blockNumber }) : 0n);
    const measure = (row, liq) => toNum(big(row.quoteRaw), qd) + toNum(liq, qd);
    let p = moveCapital(portfolio, { direction, quoteRaw, tokenRaw, at: new Date(nowMs) });
    const tokensBefore = big(portfolio.tokenRaw);
    const tokensAfter = big(p.tokenRaw);
    const given = m.tradingLiquidationQuoteRaw;
    const liqBefore = given === null || given === undefined ? await sale(tokensBefore) : big(given);
    const liqAfter = tokensAfter === tokensBefore ? liqBefore : await sale(tokensAfter);
    p = shiftTrading(p, { before: measure(portfolio, liqBefore), after: measure(p, liqAfter) });
    if (direction === 'out' && emptyBook(bandsOf(p))) p = { ...p, bands: { ...bandsOf(p), feeCursor: null } };
    movesSaved += 1;
    await savePortfolio(db, MODE, p);
    for (const [currency, amount] of [['quote', big(quoteRaw)], ['token', big(tokenRaw)]]) {
      if (amount <= 0n) continue;
      await repo.insertMove(db, { id: await nextSeq(db, 'band_move'), mode: MODE, currency, amountRaw: amount.toString(), direction, reason, at: new Date(nowMs), sendKey: null, status: 'booked' });
    }
    return p;
  }

  // The budget with what the book can use: idle, and for a re-centre the burned bands' holdings at
  // the read's price and their uncollected fees (spec §A4.1). → bandBudget's answer, with `available`.
  function budgetFor({ m, portfolio, burning, limits }) {
    const b = bandsOf(portfolio);
    const available = { quoteRaw: big(b.quoteRaw), tokenRaw: big(b.tokenRaw) };
    for (const band of burning) {
      const h = holdings(band, m.read.sqrtPriceX96, poolInfo);
      const mk = b.marks[String(band.id)] || {};
      available.quoteRaw += h.quoteRaw + big(mk.feesQuoteRaw);
      available.tokenRaw += h.tokenRaw + big(mk.feesTokenRaw);
    }
    const budget = bandBudget({
      capitalQuote: m.val.capitalQuote, tokenValueShare: m.val.tokenValueShare, bandsMaxPct: limits.bandsMaxPct, rho: m.val.rho, available,
      trading: { quoteRaw: big(portfolio.quoteRaw), tokenRaw: big(portfolio.tokenRaw) }, reserves: reserves(), poolInfo,
    });
    return { ...budget, available };
  }

  const ladderFor = (read, sides, budget) => planLadder({
    tick: read.tick, poolInfo, openingTick: openingTickOf(read, poolInfo), settings, sides,
    budget: { askTokenRaw: budget.askTokenRaw, bidQuoteRaw: budget.bidQuoteRaw, rho: budget.rho, minQuote: Number(settings.minQuote) },
  });

  // Plan ruling 10: the sides planLadder would place a band on now, at the funded sizes executePost
  // places (the budget's `askTokenRaw` and `bidQuoteRaw`: each target within what the book can use,
  // final review M1), not the targets: a side the book cannot fund over BAND_MIN_QUOTE is not wanted,
  // so it neither places nor re-centres every interval for a post that leaves it empty again.
  function placeableSides({ read, sides, budget, rho }) {
    const plan = ladderFor(read, sides, { askTokenRaw: budget.askTokenRaw, bidQuoteRaw: budget.bidQuoteRaw, rho });
    return { asks: plan.bands.some((b) => b.side === 'ask'), bids: plan.bands.some((b) => b.side === 'bid') };
  }

  // Returns from idle to the trading part (spec §A4.1): everything (`all`), or per currency the book's
  // holdings (idle plus positions at the read's price) above 1.1 × the target, taken from idle, at
  // most all of it (Plan ruling 28). → true when something moved.
  async function returnIdle({ m, portfolio, counted, limits, reason, all, nowMs }) {
    const b = bandsOf(portfolio);
    let q = big(b.quoteRaw);
    let t = big(b.tokenRaw);
    if (!all) {
      const held = { quoteRaw: q, tokenRaw: t };
      for (const band of inPool(counted)) {
        const h = holdings(band, m.read.sqrtPriceX96, poolInfo);
        held.quoteRaw += h.quoteRaw;
        held.tokenRaw += h.tokenRaw;
      }
      const { targets } = budgetFor({ m, portfolio, burning: [], limits });
      const excess = (have, target) => {
        const keep = (target * KEEP_NUM) / KEEP_DEN;
        return have > keep ? have - keep : 0n;
      };
      const min = (a, c) => (a < c ? a : c);
      q = min(excess(held.quoteRaw, targets.bidQuoteRaw), q);
      t = min(excess(held.tokenRaw, targets.askTokenRaw), t);
    }
    if (q === 0n && t === 0n) return false;
    await bookMove({ m, portfolio, direction: 'out', quoteRaw: q, tokenRaw: t, reason, nowMs });
    return true;
  }

  // A removal that cannot go now (spec §A9, Plan ruling 29): kept in removeDue and retried every
  // tick, with band_post_failed (removal_blocked) at once and every 5 min; `why` it waits goes in the
  // warning that comes with each alert.
  async function keepRemovalDue({ bs, removal, nowMs, why = 'waits for the post in flight' }) {
    const due = bs.removeDue ? { ...bs.removeDue } : { reason: removal.reason, at: new Date(nowMs), alertedAt: null, returnCapital: Boolean(removal.returnCapital) };
    const last = due.alertedAt ? new Date(due.alertedAt).getTime() : null;
    if (last === null || nowMs - last >= REMOVAL_ALERT_MS) {
      await emitEvent(db, 'band_post_failed', { mode: MODE, postId: null, purpose: 'remove', reason: 'removal_blocked', revert: null, retrying: true });
      log.warn(`removing the bands (${due.reason}) ${why}; tried again every tick`);
      due.alertedAt = new Date(nowMs);
    }
    await patchState(db, { 'bands.removeDue': due });
  }

  // A removal post burning every in-pool band. An unknown band cannot be proven, so it is not burned
  // (Plan ruling 23): a removal with no band it can prove is a blocked removal, kept due and alerted
  // as one (spec §A9, final review M8). With no read (an operator's removal, or a tick whose market
  // step failed) it is decided at the clock's time and lands at the price of its landing read.
  // → the step's answer.
  async function postRemoval({ counted, reason, returnCapital = false, read, nowMs, bs }) {
    const burning = inPool(counted);
    if (!burning.length) {
      const why = `has no band in the pool to burn: ${counted.map((b) => `#${b.id} ${b.status}`).join(', ')} cannot be proven, and an operator repairs them (Plan ruling 23)`;
      await keepRemovalDue({ bs, removal: { reason, returnCapital }, nowMs, why });
      return { moved: false, action: 'none', reason: 'nothing_provable' };
    }
    const postId = await nextSeq(db, 'band_post');
    const { post } = paperPost({
      postId, purpose: 'remove', ladderId: bs.ladder ? bs.ladder.id : null, planned: [], burnIds: burning.map((b) => b.id), bandIds: [], reason,
      decidedAt: new Date(nowMs), decidedSec: read && Number.isFinite(read.blockTime) ? read.blockTime : Math.floor(nowMs / 1000),
      decidedSqrtPriceX96: read ? read.sqrtPriceX96 : null, settings, prevLadder: bs.ladder,
    });
    await repo.insertPost(db, { ...post, decidedBlock: read && Number.isInteger(read.blockNumber) ? read.blockNumber : null, centreTick: null });
    for (const band of burning) await repo.setBandStatus(db, band.id, { from: ['live'], to: 'pending_burn', set: { burnPostId: postId } });
    await patchState(db, { 'bands.removeDue': null });
    log.info(`band removal #${postId} (${reason}): ${burning.length} band(s)`);
    return { moved: false, action: 'remove_all', reason, postId };
  }

  // A place or re-centre (spec §A4.1, §A4.3): one post minting the new ladder and, for a re-centre,
  // burning every band in the pool, with any move in booked first. Everything that can refuse (the
  // plan, the post's documents) is built before anything is written: a refusal moves no capital. Each
  // currency moves in what the placed bands mint in it, with the 2% sizing margin, less what the book
  // already has for it (idle, and on a re-centre the burned bands' holdings and fees), within the
  // budget's move: min(budget's move, max(0, ceil(mints × 100 / 98) − available)). A full ladder
  // moves the budget's move; a side with no placed band, or a band dropped from a side (past the
  // opening, at the range's edge, under BAND_MIN_QUOTE), leaves its share in the trading wallet; and
  // burns that already pay a smaller ladder move nothing in. The post is inserted before its bands, so
  // a crash between them leaves a post that lands with fewer mints, never a band no post will land.
  async function executePost({ action, reason, m, portfolio, counted, sides, limits, nowMs, bs }) {
    const read = m.read;
    const burning = action === 'recentre' ? inPool(counted) : [];
    const budget = budgetFor({ m, portfolio, burning, limits });
    const plan = ladderFor(read, sides, { askTokenRaw: budget.askTokenRaw, bidQuoteRaw: budget.bidQuoteRaw, rho: m.val.rho });
    if (!plan.bands.length && !burning.length) return { moved: false, action: 'none', reason: 'nothing_to_place' };
    const postId = await nextSeq(db, 'band_post');
    const ladderId = await nextSeq(db, 'band_ladder');
    const bandIds = [];
    for (let i = 0; i < plan.bands.length; i += 1) bandIds.push(await nextSeq(db, 'band'));
    const placedQuote = plan.bands.reduce((sum, b) => sum + (b.side === 'bid' ? toNum(b.amountRaw, poolInfo.quoteDecimals) : toNum(b.amountRaw, poolInfo.tokenDecimals) * m.val.rho), 0);
    const { post, bands } = paperPost({
      postId, purpose: action, ladderId, planned: plan.bands, burnIds: burning.map((b) => b.id), bandIds, reason, decidedAt: new Date(nowMs),
      decidedSec: read.blockTime, decidedSqrtPriceX96: read.sqrtPriceX96, settings,
      budget: { capitalQuote: m.val.capitalQuote, bandsMaxPct: limits.bandsMaxPct, placedQuote }, prevLadder: bs.ladder,
    });
    const mints = { quoteRaw: 0n, tokenRaw: 0n };
    for (const b of plan.bands) mints[b.side === 'ask' ? 'tokenRaw' : 'quoteRaw'] += BigInt(b.amountRaw);
    const short = (k) => {
      const need = (mints[k] * MARGIN_DEN + MARGIN_NUM - 1n) / MARGIN_NUM; // ceil(mints × 100 / 98)
      return need > budget.available[k] ? need - budget.available[k] : 0n;
    };
    const moveIn = { quoteRaw: least(budget.movesIn.quoteRaw, short('quoteRaw')), tokenRaw: least(budget.movesIn.tokenRaw, short('tokenRaw')) };
    let moved = false;
    if (moveIn.quoteRaw > 0n || moveIn.tokenRaw > 0n) {
      await bookMove({ m, portfolio, direction: 'in', quoteRaw: moveIn.quoteRaw, tokenRaw: moveIn.tokenRaw, reason: action, nowMs });
      moved = true;
    }
    await repo.insertPost(db, { ...post, decidedBlock: read.blockNumber, centreTick: plan.centreTick });
    await repo.insertBands(db, bands);
    for (const band of burning) await repo.setBandStatus(db, band.id, { from: ['live'], to: 'pending_burn', set: { burnPostId: postId } });
    // lastPostAt is the decision read's chain time: decideBands measures BAND_MIN_RECENTER_SEC against
    // the next read's block time, so a server clock that trails the chain must not shorten it (final
    // review M7).
    await patchState(db, {
      'bands.ladder': { id: ladderId, mode: MODE, centreTick: plan.centreTick, decidedAt: new Date(nowMs), landedAt: null, returnPending: false },
      'bands.lastPostAt': new Date(Number.isFinite(read.blockTime) ? read.blockTime * 1000 : nowMs),
    });
    log.info(`band ${action} #${postId} (${reason}): ${bands.length} band(s) at T0 ${plan.centreTick}${burning.length ? `, ${burning.length} burned` : ''}`);
    return { moved, action, reason, postId };
  }

  // Swaps went live (spec §A2, review M10, Plan ruling 26): every paper band is removed in the book at
  // the read's price (its conversion booked first, its `returned` filled), its holdings and fees and
  // all idle move into the paper row's trading part, a post in flight is dropped, and band_removed
  // follows. The book is then closed: no `trading` (the measure is the total again) and no fee cursor
  // (a later book walks the swaps from its own first post). Nothing is done, and false answered, when
  // nothing is left to close: no band in the pool or minting, no post in flight, no idle. An unknown
  // band (Plan ruling 23) is not closed: it stays, with its mark, for an operator, and is not closed
  // again on every tick. Each burned band's `returned` is written before the row is saved and its
  // status after, so a crash between them keeps it: the redo, whose row has no mark left for the band,
  // does not write it again. A post in flight that the row already booked (step 9 saved its landing or
  // revert, then its documents were never written) is written first, from the row's booking, as the
  // next valuation would (final review M2): its landed mints are in the pool on the row, marked, so
  // they are closed with the rest, never failed with their marks left behind.
  async function closePaperBook({ read, nowMs, reason }) {
    const stored = strip(await getPortfolio(db, MODE));
    if (!stored) return false;
    let counted = await repo.bandsOfMode(db, MODE, COUNTED);
    let pending = await repo.pendingPost(db, MODE);
    if (pending && bookedOf(stored, pending.id)) {
      await commitBooked({ db, log, portfolio: stored, pending, counted, bs: bandsStateOf(await getState(db, config)), nowMs });
      counted = await repo.bandsOfMode(db, MODE, COUNTED);
      pending = await repo.pendingPost(db, MODE);
    }
    const removed = inPool(counted);
    const b0 = bandsOf(stored);
    const idleLeft = big(b0.quoteRaw) > 0n || big(b0.tokenRaw) > 0n;
    if (!removed.length && !counted.some((b) => b.status === 'pending_mint') && !pending && !idleLeft) return false;
    const returned = new Map(returnedOf(stored, removed, { sqrtPriceX96: read.sqrtPriceX96 }, poolInfo).map(({ id, ...r }) => [id, r]));
    const marked = (band) => Boolean(b0.marks[String(band.id)]);
    for (const band of removed) if (marked(band)) await repo.updateBand(db, band.id, { returned: returned.get(band.id) });
    const meta = { blockNumber: read.blockNumber, blockTime: read.blockTime, oursMoved: false, lpStage: Number.isInteger(read.stage) ? read.stage : null };
    let p = stored;
    const fills = [];
    for (const band of removed) {
      const r = markBand(p, { band, sqrtPriceX96: read.sqrtPriceX96, poolInfo, meta });
      if (r.fill) fills.push(r.fill);
      p = burnBand(r.portfolio, { band, poolInfo }).portfolio;
    }
    const idle = bandsOf(p);
    const out = big(idle.quoteRaw);
    const outTokens = big(idle.tokenRaw);
    p = moveCapital(p, { direction: 'out', quoteRaw: out, tokenRaw: outTokens, at: new Date(nowMs) });
    const { trading, ...rest } = { ...p, bands: { ...bandsOf(p), feeCursor: null } };
    await savePortfolio(db, MODE, rest);
    const at = new Date(read.blockTime * 1000);
    for (const band of counted) {
      if (band.status === 'pending_mint') await repo.setBandStatus(db, band.id, { from: ['pending_mint'], to: 'failed', set: { reason } });
      else if (IN_POOL.includes(band.status)) {
        // A band with no mark returns nothing (burnBand books nothing for it); one already given its
        // figures before a crash keeps them.
        const nothing = !marked(band) && !band.returned ? { returned: returned.get(band.id) } : {};
        await repo.setBandStatus(db, band.id, { from: [...IN_POOL], to: 'removed', set: { removedAt: at, reason, ...nothing } });
      }
    }
    if (pending) await repo.setPostStatus(db, pending.id, { set: { status: 'dropped', error: reason, resolvedAt: new Date(nowMs) } });
    if (fills.length) {
      const docs = [];
      for (const f of fills) docs.push({ id: await nextSeq(db, 'band_fill'), at: new Date(nowMs), ...f });
      await repo.insertBandFills(db, docs);
    }
    for (const [currency, amount] of [['quote', out], ['token', outTokens]]) {
      if (amount > 0n) await repo.insertMove(db, { id: await nextSeq(db, 'band_move'), mode: MODE, currency, amountRaw: amount.toString(), direction: 'out', reason, at: new Date(nowMs), sendKey: null, status: 'booked' });
    }
    await patchState(db, { 'bands.ladder': null, 'bands.removedAt': at, 'bands.removeDue': null });
    await emitEvent(db, 'band_removed', { mode: MODE, postId: null, reason, bands: removed.map((b) => brief(b, 'removed')) });
    log.info(`the paper band book is closed (${reason}): ${removed.length} band(s) removed, its capital back in the paper row`);
    return true;
  }

  // A step that throws says whether it moved capital first (`err.bandMoved`): the tick makes no swap
  // after a move, and may after a throw that moved nothing.
  async function step(args) {
    const before = movesSaved;
    try {
      return await stepOnce(args);
    } catch (err) {
      const e = err instanceof Error ? err : new Error(String(err));
      e.bandMoved = movesSaved !== before;
      throw e;
    }
  }

  async function stepOnce({ state, swapMode, m, nowMs, blocked = false, lockOrStop }) {
    await lockOrStop();
    const read = m ? m.read : null;
    const band = bandModeOf({ state, swapMode, poolCheck: poolCheck(read, poolInfo) });
    if (swapMode === 'live') {
      const closed = read ? await closePaperBook({ read, nowMs, reason: 'live_swaps' }) : false;
      await writeSummary({ band, read, counted: [], inFlight: null, nowMs });
      return { moved: false, action: closed ? 'closed' : 'none', reason: 'live_swaps' };
    }
    let bs = bandsStateOf(state);
    const limits = runtimeLimitsOf(state);
    const counted = await repo.bandsOfMode(db, MODE, COUNTED);
    const inFlight = await repo.pendingPost(db, MODE);
    const effective = m ? m.effective : null;
    const removal = removalInForce({ state, band, limits, effective, nowMs });
    // A removal goes ahead of holds and of everything the row is read for (final review M9): the holds'
    // reads (trades, sends) and the stored row are asked for only with no removal in force, so a read
    // that fails never stands in front of a due removal. With a removal the row is only used to return
    // capital once nothing is counted, which needs step 9's valuation and so its row.
    const holds = removal ? [] : bandHolds({ state, nowMs, effective, hasValuation: Boolean(m && m.val), unvalued: Boolean(bs.unvaluedSince), tradePending: await tradePending(blocked) });
    await writeSummary({ band, read, counted, inFlight, nowMs });
    const killed = Boolean(state && state.kill);
    const portfolio = m && m.portfolio ? strip(m.portfolio) : removal ? null : strip(await getPortfolio(db, MODE));
    // A stronger removal in force behind a due one bands_on lifts (the market state behind bands_off's,
    // say) takes its place in removeDue at once, where a bands_on cannot drop it, whatever this step
    // goes on to do (Task 14 fix round 1). It alerts as any removal waiting for a post does.
    if (removal && bs.removeDue && removal.reason !== bs.removeDue.reason) {
      const due = removalDue(removal.reason, new Date(nowMs), Boolean(removal.returnCapital));
      await patchState(db, { 'bands.removeDue': due });
      bs = { ...bs, removeDue: due };
    }

    // A removal waiting for its own removal post raises no alert (Plan ruling 29).
    if (removal && inFlight && inFlight.purpose === 'remove') return { moved: false, action: 'none', reason: 'removal_in_flight' };
    // After a re-centre landed: the returns, once nothing holds the book (spec §A4.1, Plan ruling 28).
    if (!removal && !holds.length && !killed && !inFlight && bs.ladder && bs.ladder.returnPending && m && m.val && portfolio) {
      const moved = await returnIdle({ m, portfolio, counted, limits, reason: 'recentre', all: false, nowMs });
      await patchState(db, { 'bands.ladder.returnPending': false });
      if (moved) return { moved: true, action: 'return', reason: 'recentre' };
    }
    const sides = bandSides({ settings, effective, v1Table });
    // The book against its budget, with Plan ruling 10's placeable sides, only when no removal is due:
    // planLadder refuses a read it cannot plan on (a seed tick that is not a whole number, say), and a
    // removal goes ahead of everything, such a read included (spec §A4.3 step 1). With none due, such
    // a read places and re-centres nothing, logged.
    let book = null;
    if (!removal && m && m.val && read && portfolio) {
      const budget = budgetFor({ m, portfolio, burning: inPool(counted), limits });
      let placeable;
      try {
        placeable = placeableSides({ read, sides, budget, rho: m.val.rho });
      } catch (err) {
        warnEvery('cannot_plan', nowMs, `the band ladder cannot be planned on this read, so nothing is placed or re-centred: ${err.message}`);
        return { moved: false, action: 'none', reason: 'cannot_plan' };
      }
      warnedAt.delete('cannot_plan');
      book = { valueQuote: m.val.bandBookQuote, budgetQuote: budget.budgetQuote, placeable };
    }
    const decision = decideBands({
      nowSec: read ? read.blockTime : Math.floor(nowMs / 1000), read, settings, bandsState: bs, counted, inFlight: Boolean(inFlight),
      effective, v1Table, holds, removal, book,
    });
    if (decision.action === 'remove_all') return postRemoval({ counted, reason: decision.reason, returnCapital: Boolean(removal.returnCapital), read, nowMs, bs });
    if (decision.reason === 'nothing_to_remove') {
      if (bs.removeDue) await patchState(db, { 'bands.removeDue': null });
      // Plan ruling 11: bands_off and a cap of 0 return the capital once nothing is counted, under a
      // pause too, never under a kill.
      const back = removal.returnCapital && !killed && m && m.val && portfolio ? await returnIdle({ m, portfolio, counted, limits, reason: removal.reason, all: true, nowMs }) : false;
      return { moved: back, ...decision };
    }
    if (decision.reason === 'removal_waits_for_post') {
      await keepRemovalDue({ bs, removal, nowMs });
      return { moved: false, ...decision };
    }
    if (decision.action === 'place' || decision.action === 'recentre') return executePost({ ...decision, m, portfolio, counted, sides, limits, nowMs, bs });
    return { moved: false, ...decision };
  }

  // An operator removal (bands_off, bands_remove_all, pause with removeBands), which the command has
  // already put in removeDue: posted at once when it can be (Plan ruling 12). A post in flight is
  // asked about first, as decideBands does: it may still land bands, so the removal stays due.
  // → 'posted', 'due' or 'nothing_to_remove'.
  async function removeNow({ reason, nowMs }) {
    if (await repo.pendingPost(db, MODE)) return 'due';
    const counted = await repo.bandsOfMode(db, MODE, COUNTED);
    if (!counted.length) {
      await patchState(db, { 'bands.removeDue': null });
      return 'nothing_to_remove';
    }
    const out = await postRemoval({ counted, reason, read: null, nowMs, bs: bandsStateOf(await getState(db, config)) });
    return out.action === 'remove_all' ? 'posted' : 'due';
  }

  return { setPool, step, removeNow, closePaperBook };
}

module.exports = { createBandStep };
