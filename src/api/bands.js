'use strict';

// The band routes (stage 3 spec §A10): the operator's here, which operator.js mounts behind the
// operator key; GET /api/bands and /api/bands/posts are mountBands, which publicRouter calls. This file
// requires neither router: their helpers come in.
const { formatUnits } = require('ethers');
const { sqrtAtTick } = require('../market/v4math');
const { midFromSqrt } = require('../market/price');
const { bandsOf } = require('../exec/portfolio');
const { bandsStateOf, bandModeOf } = require('../bands/state');
const { settingsView, lpStageName, TICK_SPACING } = require('../bands/settings');
const { getPortfolio } = require('../db/portfolio');
const { latestSnapshot } = require('../db/market');
const { countedBands, pendingPost, postsPage } = require('../db/bands');
const { safeError } = require('./serialize');

const iso = (d) => (d === null || d === undefined ? null : new Date(d).toISOString());
const human = (raw, decimals) => (raw === null || raw === undefined || !Number.isInteger(decimals) ? null : formatUnits(BigInt(raw), decimals));
const whole = (raw, decimals) => Number(formatUnits(BigInt(raw ?? 0), decimals));
const amounts = (quoteRaw, tokenRaw, pool) => ({
  quote: human(quoteRaw ?? '0', pool && pool.quoteDecimals), quoteRaw: String(quoteRaw ?? '0'),
  token: human(tokenRaw ?? '0', pool && pool.tokenDecimals), tokenRaw: String(tokenRaw ?? '0'),
});
// A price as the API shows a band's edges: 4 significant digits, never in exponent form.
function priceText(x) {
  if (!Number.isFinite(x)) return null;
  const s = x.toPrecision(4);
  return /e/.test(s) ? x.toFixed(20).replace(/0+$/, '') : s;
}

// What a removed band's burn returned to idle (spec §A11): null until then.
const returnedView = (r) => (r && typeof r === 'object'
  ? { quoteRaw: String(r.quoteRaw ?? '0'), tokenRaw: String(r.tokenRaw ?? '0'), feesQuoteRaw: String(r.feesQuoteRaw ?? '0'), feesTokenRaw: String(r.feesTokenRaw ?? '0') }
  : null);

// One counted band: its edges as prices, its holdings and uncollected fees as of the row's last
// valuation (the mark; a band not yet live holds its amount), its value with tokens at rho, and how
// much of its own currency has converted. Only these fields are served, never the document whole.
function bandView(b, { mark, rho, pool }) {
  const qd = pool ? pool.quoteDecimals : 18;
  const td = pool ? pool.tokenDecimals : 18;
  const tokenHeld = pool ? b.holds === (pool.quoteIsCurrency0 ? 'currency1' : 'currency0') : b.side === 'ask';
  const held = mark ? { quoteRaw: mark.quoteRaw, tokenRaw: mark.tokenRaw } : tokenHeld ? { quoteRaw: '0', tokenRaw: b.amountRaw } : { quoteRaw: b.amountRaw, tokenRaw: '0' };
  const fees = mark ? { quoteRaw: mark.feesQuoteRaw, tokenRaw: mark.feesTokenRaw } : { quoteRaw: '0', tokenRaw: '0' };
  const edges = pool ? [midFromSqrt(sqrtAtTick(b.tickLower), pool), midFromSqrt(sqrtAtTick(b.tickUpper), pool)] : [NaN, NaN];
  const placed = BigInt(b.amountRaw || '0');
  const left = BigInt((tokenHeld ? held.tokenRaw : held.quoteRaw) || '0');
  const convertedPct = placed > 0n && left < placed ? Math.min(100, Number(((placed - left) * 10000n) / placed) / 100) : 0;
  return {
    id: b.id, side: b.side, index: b.index, tickLower: b.tickLower, tickUpper: b.tickUpper,
    priceLower: priceText(Math.min(...edges)), priceUpper: priceText(Math.max(...edges)), status: b.status, tokenId: b.tokenId ?? null,
    liquidity: String(b.liquidity), holdings: amounts(held.quoteRaw, held.tokenRaw, pool), uncollectedFees: amounts(fees.quoteRaw, fees.tokenRaw, pool),
    valueQuote: whole(held.quoteRaw, qd) + whole(held.tokenRaw, td) * (Number(rho) || 0), convertedPct: Math.round(convertedPct * 100) / 100, placedAt: iso(b.liveAt),
    returned: returnedView(b.returned),
  };
}

// A band post as GET /api/bands/posts shows it: never its raw bytes, budget or previous ladder, and
// every free-text field scrubbed like an error.
const postView = (p) => ({
  id: p.id, mode: p.mode, purpose: p.purpose, status: p.status, reason: safeError(p.reason ?? null), revert: safeError(p.revert ?? null),
  ladderId: p.ladderId ?? null, bandsIn: p.bandsIn || [], bandsOut: p.bandsOut || [], decidedAt: iso(p.decidedAt),
  landsAt: Number.isFinite(p.landsAt) ? iso(p.landsAt * 1000) : null, resolvedAt: iso(p.resolvedAt),
  gasWei: p.gasWei ?? null, gasHype: p.gasWei ? formatUnits(BigInt(p.gasWei), 18) : null, txHash: p.txHash ?? null, nonce: p.nonce ?? null,
  error: safeError(p.error ?? null),
});

// GET /api/bands (spec §A10.1), from the database: the server has no runtime (Plan ruling 13).
function bandsView({ config, state, snapshot, portfolio, bands, pending, pool, swapMode }) {
  const s = state || {};
  const bs = bandsStateOf(s);
  const band = bs.summary ? { mode: bs.summary.mode, why: bs.summary.why } : bandModeOf({ state: s, swapMode, poolCheck: null });
  const lp = (snapshot && snapshot.lp) || {};
  const v = snapshot && snapshot.valuation && snapshot.valuation.mode === 'paper' ? snapshot.valuation : null;
  const vb = v && v.bands ? v.bands : null;
  const rho = vb ? vb.rho : null;
  const b = portfolio ? bandsOf(portfolio) : bandsOf({});
  const limits = s.limits || {};
  const stage = Number.isInteger(lp.stage) ? lp.stage : null;
  const qd = pool ? pool.quoteDecimals : 18;
  const td = pool ? pool.tokenDecimals : 18;
  const ladder = bs.ladder;
  return {
    mode: band.mode,
    why: band.why,
    switches: { bands: bs.on },
    settings: settingsView(config, limits),
    pool: {
      tick: snapshot ? snapshot.tick : null, tickSpacing: TICK_SPACING, lpStage: stage, lpStageName: lpStageName(stage), lpFeeOn: Number(lp.poolLpFee) > 0,
      lpFeePips: lp.lpFee ?? null, lpLineTick: lp.lpLineTick ?? null, lpLineHeldSeconds: lp.lpLineHeldSeconds ?? null, lpLineHoldSeconds: lp.lpLineHoldSeconds ?? null,
      openingTick: lp.openingTick ?? null,
    },
    ladder: ladder ? {
      id: ladder.id, centreTick: ladder.centreTick, decidedAt: iso(ladder.decidedAt), landedAt: iso(ladder.landedAt),
      nextRecentreAfter: bs.lastPostAt ? iso(new Date(bs.lastPostAt).getTime() + config.bands.minRecentreSec * 1000) : null,
    } : null,
    bands: bands.map((x) => bandView(x, { mark: b.marks[String(x.id)] || null, rho, pool })),
    book: {
      valueQuote: vb ? vb.valueQuote : null,
      capitalQuote: v ? v.capitalQuote : null,
      sharePct: vb && v.capitalQuote > 0 ? Math.round((vb.valueQuote / v.capitalQuote) * 10000) / 100 : null,
      capPct: Number.isFinite(limits.bandsMaxPct) ? limits.bandsMaxPct : null,
      idle: amounts(b.quoteRaw, b.tokenRaw, pool),
      fees: {
        collectedQuote: human(b.feesQuoteRaw, qd), collectedToken: human(b.feesTokenRaw, td),
        uncollectedValueQuote: vb ? whole(vb.uncollectedQuoteRaw, qd) + whole(vb.uncollectedTokenRaw, td) * (Number(rho) || 0) : null,
      },
    },
    pending: pending ? [postView(pending)] : [],
    removeDue: bs.removeDue ? { reason: safeError(bs.removeDue.reason), at: iso(bs.removeDue.at) } : null,
    hold: bs.hold ? { reason: safeError(bs.hold.reason), at: iso(bs.hold.at), by: bs.hold.by === 'agent' ? 'agent' : 'operator' } : null,
    unvaluedSince: iso(bs.unvaluedSince),
  };
}

// The reverts a paper landing gives (src/bands/paper.js). `revertReasons` is keyed by these only, and
// counts any other under `other`: a stored revert is never a public key (final review, T15), so a
// Part B revert text cannot name one, `__proto__` included. Part B adds its own reasons here.
const REVERT_REASONS = Object.freeze(['MaximumAmountExceeded', 'shortfall']);
const revertKey = (revert) => (REVERT_REASONS.includes(revert) ? revert : 'other');

// GET /api/performance's `bands` (spec §A10.2, Plan ruling 14): fills, posts, re-centres, removals,
// crosses and fitted or skipped swaps in the window; fees as the row's totals since its book started.
async function bandsPerformance(db, { mode, fromSec, toSec, pool }) {
  const qd = pool ? pool.quoteDecimals : 18;
  const td = pool ? pool.tokenDecimals : 18;
  const from = new Date(fromSec * 1000);
  const to = new Date(toSec * 1000);
  const NO_ID = { _id: 0 };
  const [fills, posts, crosses, decisions, portfolio, snapshot] = await Promise.all([
    db.collection('band_fills').find({ mode, blockTime: { $gte: fromSec, $lte: toSec } }, { projection: { ...NO_ID, side: 1, quoteRaw: 1 } }).toArray(),
    db.collection('band_posts').find({ mode, decidedAt: { $gte: from, $lte: to } }, { projection: { ...NO_ID, purpose: 1, status: 1, revert: 1, gasWei: 1 } }).toArray(),
    db.collection('trades').countDocuments({ mode, selfCross: { $exists: true }, blockTime: { $gte: fromSec, $lte: toSec } }),
    db.collection('decisions').find({ mode, at: { $gte: from, $lte: to } }, { projection: { ...NO_ID, outcome: 1, 'proposal.reason': 1 } }).toArray(),
    getPortfolio(db, mode),
    latestSnapshot(db),
  ]);
  const b = bandsOf(portfolio || {});
  const rho = snapshot && snapshot.valuation && snapshot.valuation.bands ? Number(snapshot.valuation.bands.rho) || 0 : 0;
  const count = (status) => posts.filter((p) => p.status === status).length;
  const landed = (purpose) => posts.filter((p) => p.status === 'landed' && p.purpose === purpose).length;
  const revertReasons = {};
  for (const p of posts) {
    if (p.status !== 'reverted' || !p.revert) continue;
    const k = revertKey(p.revert);
    revertReasons[k] = (revertReasons[k] || 0) + 1;
  }
  const reason = (d) => (d.proposal && typeof d.proposal.reason === 'string' ? d.proposal.reason : '');
  return {
    fills: fills.length,
    volumeQuote: fills.reduce((sum, f) => sum + whole(f.quoteRaw, qd), 0),
    buys: fills.filter((f) => f.side === 'buy').length,
    sells: fills.filter((f) => f.side === 'sell').length,
    fees: {
      quote: human(b.feesQuoteRaw, qd), token: human(b.feesTokenRaw, td), valueQuote: whole(b.feesQuoteRaw, qd) + whole(b.feesTokenRaw, td) * rho,
      displacedSeedQuote: human(b.displacedSeedQuoteRaw, qd), displacedSeedToken: human(b.displacedSeedTokenRaw, td),
    },
    posts: { landed: count('landed'), reverted: count('reverted'), dropped: count('dropped') },
    revertReasons,
    recentres: landed('recentre'),
    removals: landed('remove'),
    selfCrosses: crosses,
    swapsShrunk: decisions.filter((d) => d.outcome === `${mode}_filled` && reason(d).endsWith('; fit to own bands')).length,
    swapsSkipped: decisions.filter((d) => d.outcome === 'wait' && reason(d) === 'band_room').length,
    gasHype: formatUnits(posts.reduce((sum, p) => sum + BigInt(p.gasWei || '0'), 0n), 18),
    adjustQuote: Number(b.adjustQuote) || 0,
  };
}

// GET /api/bands and GET /api/bands/posts, mounted by publicRouter with its rate-limited `get`.
function mountBands({ get, db, config, kit }) {
  const { pageArgs, page, wrap, readState, currentMode, modeArg } = kit;
  get('/bands', wrap(async (req, res) => {
    const state = await readState(db);
    const pool = state && state.info ? state.info.pool : null;
    const [snapshot, portfolio, bands, pending] = await Promise.all([latestSnapshot(db), getPortfolio(db, 'paper'), countedBands(db, { modes: ['paper', 'live'] }), pendingPost(db, 'paper')]);
    res.json(bandsView({ config, state, snapshot, portfolio, bands, pending, pool, swapMode: currentMode(state) }));
  }));
  get('/bands/posts', wrap(async (req, res) => {
    const { limit, before } = pageArgs(req.query);
    const mode = modeArg(req.query, null, ['paper', 'live']);
    const rows = await postsPage(db, mode ? { mode, limit, before } : { modes: 'all', limit, before });
    res.json({ mode, ...page(rows.map(postView), limit, (p) => p.id) });
  }));
}

// POST /api/operator/bands: { "on": true } is bands_on, { "on": false, "reason": "…" } is bands_off.
// POST /api/operator/bands/remove-all: bands_remove_all.
function mountBandOperator({ r, submit, HttpError }) {
  r.post('/bands', (req, res, next) => {
    const b = req.body;
    const on = b !== null && typeof b === 'object' && !Array.isArray(b) ? b.on : undefined;
    if (on !== true && on !== false) return next(new HttpError(400, 'bad_request', 'on: true or false'));
    return submit(on ? 'bands_on' : 'bands_off')(req, res, next);
  });
  r.post('/bands/remove-all', submit('bands_remove_all'));
}

module.exports = { mountBandOperator, mountBands, bandsView, postView, bandsPerformance };
