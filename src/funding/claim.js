'use strict';
const { getAddress } = require('ethers');
const { HOLDERS, HOOK, LENS, SPLITTER, TOKEN } = require('../montra/abi');
const { sameAddress } = require('../montra/address');
const { callView, latestBlock } = require('../montra/call');
const { buildHypeTransfer, buildTransfer } = require('../montra/trade');
const { runStep, findLogs, LegError } = require('../send/steps');
const { SendError } = require('../send/sender');
const { feeFieldsFromBase } = require('../send/fees');
const { readBalances, quoteExactInAt } = require('../market/pool');
const { toNum, toRaw } = require('../market/price');
const { getPortfolio, savePortfolio } = require('../db/portfolio');
const { newPortfolio } = require('../exec/portfolio');
const { bookManagedFunding } = require('../engine/managedLedger');
const { STATE_ID } = require('../db/state');
const { fundingPeakDeltaQuote, readSupport, supportStarted } = require('../engine/support');
const { emitEvent } = require('../db/events');
const { insertFunding, updateFunding } = require('../db/funding');
const { createSendsRepo } = require('../db/sends');
const { BarredError } = require('../exec/live');

// Automatic funding (spec 6.2). Every send is a runStep on the ledger, cycle_id `funding:<id>`,
// leg 'funding', step = the step's name. Amounts come from receipts, never balance changes.

const LEG = 'funding';
const keyOf = (fundingId, step) => ({ cycleId: `funding:${fundingId}`, leg: LEG, step });
// The sender's error for a send that was mined and reverted (sender.js): maybeSent, but settled.
const isReverted = (err) => err instanceof SendError && err.action === 'reverted';
const isHoldersSlot = (address, poolInfo) => sameAddress(address, HOLDERS) || sameAddress(address, poolInfo.token);
// A JS number of quote units as raw units, never in exponent notation.
const rawOfNumber = (x, decimals) => toRaw(Math.max(0, x).toFixed(decimals), decimals);

const RECIPIENT_RISK = 'FUNDING_MODE=recipient: the fee wallet key on this server can redirect the fee stream (updateRecipient) and lower and lock the fee. ELYMM never sends those calls (the send allowlist), but a stolen key is not bound by it. FUNDING_MODE=splitter removes this risk.';

// Startup checks (spec 6.1). Throws when the agent must refuse to start; returns warnings to log and
// the trading wallet's share of the splitter in basis points (null outside splitter mode: recipient
// mode's share is FUNDING_AI_PCT).
async function checkFundingSetup({ rpc, poolInfo, config, tradingAddress, feeAddress }) {
  const mode = config.funding.mode;
  if (mode === 'off') return { warnings: [], tradingShareBps: null };
  // With no fee wallet (on paper its key is not loaded) there is nothing to compare the recipient
  // with: say so before reading it, so a read that fails is never mistaken for that (tick.js).
  if (mode === 'recipient' && !feeAddress) throw new Error('FUNDING_MODE=recipient needs the fee wallet (FEE_KEYSTORE or FEE_PRIVATE_KEY)');
  const [recipient] = await callView(rpc, { to: poolInfo.hook, iface: HOOK, fn: 'recipientOf', args: [poolInfo.poolId] });
  if (mode === 'recipient') {
    if (!sameAddress(recipient, feeAddress)) throw new Error(`FUNDING_MODE=recipient: the pool's fee recipient is ${recipient}, not the fee wallet ${feeAddress}`);
    return { warnings: [RECIPIENT_RISK], tradingShareBps: null };
  }
  const splitter = config.funding.splitter;
  const { index, shareBps } = await splitterShareOf(rpc, splitter, tradingAddress);
  if (index < 0) throw new Error(`FUNDING_MODE=splitter: the splitter ${splitter} does not list the trading wallet ${tradingAddress}`);
  const warnings = sameAddress(recipient, splitter) ? [] : [`the pool's fee recipient is ${recipient}, not the splitter ${splitter}: distribute() pulls nothing until it is`];
  return { warnings, tradingShareBps: shareBps };
}

// An address's slot in the splitter: its index in recipients() (-1 when it has none) and its share
// in basis points (0 when it has none).
async function splitterShareOf(rpc, splitter, address) {
  const [[recipients], [shares]] = await Promise.all([
    callView(rpc, { to: splitter, iface: SPLITTER, fn: 'recipients' }),
    callView(rpc, { to: splitter, iface: SPLITTER, fn: 'shares' }),
  ]);
  const index = [...recipients].findIndex((r) => sameAddress(r, address));
  return { index, shareBps: index < 0 ? 0 : Number(shares[index]) };
}

// Whether a funding cycle is due (spec 6.2): every FUNDING_EVERY_MIN, or at once on the operator's
// request, when what would reach the trading wallet is non-zero and at least FUNDING_MIN_CLAIM.
// `evaluated` is true when the chain was read: the tick then moves lastFundingAt.
async function fundingDue({ rpc, poolInfo, config, tradingAddress, state, nowMs }) {
  const last = state.lastFundingAt ? new Date(state.lastFundingAt).getTime() : null;
  if (!state.fundingRequested && last !== null && nowMs - last < config.funding.everyMin * 60_000) {
    return { due: false, evaluated: false, reason: 'not yet', expectedRaw: null };
  }
  const [claimable] = await callView(rpc, { to: poolInfo.addresses.lens, iface: LENS, fn: 'creatorClaimable', args: [poolInfo.hook, poolInfo.poolId] });
  let expected = BigInt(claimable);
  if (config.funding.mode === 'splitter') {
    const splitter = config.funding.splitter;
    const [{ shareBps }, [owed]] = await Promise.all([
      splitterShareOf(rpc, splitter, tradingAddress),
      callView(rpc, { to: splitter, iface: SPLITTER, fn: 'owed', args: [tradingAddress] }),
    ]);
    expected = BigInt(owed) + (BigInt(claimable) * BigInt(shareBps)) / 10000n;
  }
  if (expected === 0n) return { due: false, evaluated: true, reason: 'nothing to claim', expectedRaw: 0n };
  if (expected < toRaw(config.funding.minClaim, poolInfo.quoteDecimals)) {
    return { due: false, evaluated: true, reason: `below FUNDING_MIN_CLAIM ${config.funding.minClaim}`, expectedRaw: expected };
  }
  return { due: true, evaluated: true, reason: state.fundingRequested ? 'operator' : 'schedule', expectedRaw: expected };
}

// The claimed amount, from the hook's own CreatorFeesClaimed(poolId, to, amount): quote the fee
// wallet already held is never split.
function claimedAmount(receipt, { hook, poolId, to }) {
  const logs = findLogs(receipt, { address: hook, iface: HOOK, event: 'CreatorFeesClaimed' })
    .filter((l) => String(l.args.poolId).toLowerCase() === String(poolId).toLowerCase() && sameAddress(l.args.to, to));
  if (!logs.length) throw new LegError('the claim was mined but the hook emitted no CreatorFeesClaimed for this pool and wallet');
  return logs.reduce((s, l) => s + BigInt(l.args.amount), 0n);
}

// What the splitter's Collected(recipient, to, amount) logs say we collected. A mined collect with
// no such log is an error, as a claim with no CreatorFeesClaimed is: never a silent zero.
function collectedAmount(receipt, { splitter, me }) {
  const logs = findLogs(receipt, { address: splitter, iface: SPLITTER, event: 'Collected' })
    .filter((l) => sameAddress(l.args.recipient, me) && sameAddress(l.args.to, me));
  if (!logs.length) throw new LegError('the collect was mined but the splitter emitted no Collected for the trading wallet');
  return logs.reduce((s, l) => s + BigInt(l.args.amount), 0n);
}

const payment = (poolInfo, to, amount) => (poolInfo.quoteIsNative
  ? buildHypeTransfer({ to: getAddress(to), amount })
  : buildTransfer({ token: poolInfo.quote, to: getAddress(to), amount }));

// The gas cap of one transfer step (to-owner, to-trading).
const TRANSFER_CAP = 200_000n;

// What the over-cap sweep leaves in the trading wallet, in raw quote, so it can go on trading (final
// review item 2). A HYPE quote is also the gas: keep GAS_RESERVE_HYPE plus the sweep's own transfer at
// its gas cap and the current max fee. An ERC-20 quote buys the gas: keep one gas top-up's worth,
// GAS_TOPUP_MAX_QUOTE when set, else 1% of the quote held (the top-up's own ceilings, gas.js).
async function sweepKeep(ctx, poolInfo, config, quoteRaw) {
  if (poolInfo.quoteIsNative) {
    const { baseFeePerGas } = await latestBlock(ctx.read);
    return config.gas.reserveHype + TRANSFER_CAP * feeFieldsFromBase(baseFeePerGas).maxFeePerGas;
  }
  return config.gas.topupMaxQuote ? rawOfNumber(config.gas.topupMaxQuote, poolInfo.quoteDecimals) : quoteRaw / 100n;
}

// The trading wallet's quote and its capital in raw quote: its quote plus what its whole token
// balance would sell for.
async function capitalRaw(ctx, poolInfo, address) {
  const b = await readBalances(ctx.read, poolInfo, address);
  const liquidation = b.tokenRaw > 0n ? await quoteExactInAt(ctx.read, poolInfo, { side: 'sell', amountInRaw: b.tokenRaw }) : 0n;
  return { quoteRaw: b.quoteRaw, capital: b.quoteRaw + liquidation };
}

// Keep the holders' stream moving when they hold a slot (docs 1458, 1463). Best effort: a failure is
// noted, never fatal; only an RPC's bar propagates.
async function nudgeHolders({ ctx, poolInfo, splitter, step, record }) {
  try {
    const [recipients] = await callView(ctx.read, { to: splitter, iface: SPLITTER, fn: 'recipients' });
    const slot = [...recipients].find((r) => isHoldersSlot(r, poolInfo));
    if (!slot) return;
    const [owed] = await callView(ctx.read, { to: splitter, iface: SPLITTER, fn: 'owed', args: [slot] });
    if (BigInt(owed) > 0n) {
      await step(ctx, 'holders', 'trade', 400_000n, async () => ({ to: poolInfo.token, data: TOKEN.encodeFunctionData('distribute'), value: 0n }));
    }
  } catch (err) {
    if (err instanceof SendError && err.code === 'barred') throw err;
    await record({ error: `the holders' distribute() did not go through: ${err.message}` });
  }
}

async function splitterCycle({ ctx, poolInfo, config, step, record, book }) {
  const me = ctx.wallet.address;
  const splitter = getAddress(config.funding.splitter);
  const [claimable] = await callView(ctx.read, { to: poolInfo.addresses.lens, iface: LENS, fn: 'creatorClaimable', args: [poolInfo.hook, poolInfo.poolId] });
  if (BigInt(claimable) > 0n) {
    await step(ctx, 'distribute', 'trade', 400_000n, async () => ({ to: splitter, data: SPLITTER.encodeFunctionData('distribute'), value: 0n }));
  }
  // Exactly what is owed: the docs (1458) do not say collect(to, 0) means "all of it". collect(me,
  // owed) takes exactly that, so it is recorded before the send: what recovery books should the
  // collect land after the cycle stopped (bookLandedFunding).
  const [owed] = await callView(ctx.read, { to: splitter, iface: SPLITTER, fn: 'owed', args: [me] });
  if (BigInt(owed) > 0n) await record({ collectRaw: String(owed) });
  const collect = await step(ctx, 'collect', 'trade', 300_000n, async () => (BigInt(owed) > 0n
    ? { to: splitter, data: SPLITTER.encodeFunctionData('collect', [me, BigInt(owed)]), value: 0n }
    : null));
  const collected = collect && collect.receipt ? collectedAmount(collect.receipt, { splitter, me }) : 0n;
  // The money is in the trading wallet: record and book it before anything that can fail.
  await record({ claimedRaw: String(collected), toTradingRaw: String(collected), toOwnerRaw: '0' });
  if (collected > 0n) await book('collect', collected);
  // Over AI_MAX_CAPITAL_QUOTE (spec 6.2): the wallet's whole excess goes to OWNER_ADDRESS, capped by its
  // quote less what it keeps to go on trading (sweepKeep), so a cycle that failed earlier is healed by
  // the next one and the sweep never strands the wallet without gas.
  let toOwner = 0n;
  const { quoteRaw, capital } = await capitalRaw(ctx, poolInfo, me);
  const excess = capital - rawOfNumber(config.funding.aiMaxCapitalQuote, poolInfo.quoteDecimals);
  if (excess > 0n) {
    const keep = await sweepKeep(ctx, poolInfo, config, quoteRaw);
    const room = quoteRaw - keep;
    toOwner = excess < room ? excess : room;
    if (toOwner <= 0n) {
      toOwner = 0n;
      await record({ error: `over AI_MAX_CAPITAL_QUOTE by ${excess} raw quote, but the trading wallet's ${quoteRaw} raw quote is within what it keeps for gas (${keep}): nothing is returned this cycle` });
    } else if (!config.ownerAddress) {
      await record({ error: 'over AI_MAX_CAPITAL_QUOTE, but OWNER_ADDRESS is not set: the excess stays in the trading wallet' });
      toOwner = 0n;
    }
  }
  // toTrading is what reached the trading wallet: the collect. The sweep returns the wallet's excess,
  // not only this cycle's collect, so toOwner may be larger.
  if (toOwner > 0n) {
    await record({ toTradingRaw: String(collected), toOwnerRaw: String(toOwner) });
    const sent = await step(ctx, 'to-owner', 'transfer', TRANSFER_CAP, async () => payment(poolInfo, config.ownerAddress, toOwner));
    if (sent) await book('to-owner', -toOwner);
  }
  await nudgeHolders({ ctx, poolInfo, splitter, step, record });
  return { claimedRaw: collected, toTradingRaw: collected, toOwnerRaw: toOwner };
}

async function recipientCycle({ ctxTrading, ctxFee, poolInfo, config, step, record, book }) {
  const fee = ctxFee.wallet.address;
  const trading = ctxTrading.wallet.address;
  // The room under AI_MAX_CAPITAL_QUOTE is read before the claim: the claim pays the fee wallet, never
  // the trading wallet, so its capital is the same either way, and a read that fails then fails the
  // cycle before anything is claimed (rather than leave the claimed amount in the fee wallet).
  const room = rawOfNumber(config.funding.aiMaxCapitalQuote, poolInfo.quoteDecimals) - (await capitalRaw(ctxTrading, poolInfo, trading)).capital;
  // The fee wallet may be used by hand too (at the launch of 2026-12-08 it is the owner's own), so the
  // claim reads its nonce from the chain again rather than trust this process's count. Safe: the tick
  // starts a cycle only once every earlier send is settled (recovery, sendsBlocked) and no cycle is
  // running, so no send of ours from this wallet is in flight. The trading wallet's count is its own.
  ctxFee.forgetNonce();
  const claim = await step(ctxFee, 'claim', 'trade', 300_000n, async () => ({ to: poolInfo.hook, data: HOOK.encodeFunctionData('claim', [poolInfo.poolId, fee]), value: 0n }));
  const claimed = claim && claim.receipt ? claimedAmount(claim.receipt, { hook: poolInfo.hook, poolId: poolInfo.poolId, to: fee }) : 0n;
  if (claimed === 0n) return { claimedRaw: 0n, toTradingRaw: 0n, toOwnerRaw: 0n };
  await record({ claimedRaw: String(claimed) }); // before anything that can fail
  // FUNDING_AI_PCT to the trading wallet, never past AI_MAX_CAPITAL_QUOTE; the rest to OWNER_ADDRESS.
  let toTrading = (claimed * BigInt(Math.round(config.funding.aiPct * 100))) / 10000n;
  if (toTrading > room) toTrading = room > 0n ? room : 0n;
  const toOwner = claimed - toTrading;
  // OWNER_ADDRESS may be the fee wallet itself (the creator's own wallet takes the fees and keeps the
  // rest): the owner's share is already there, and a transfer to itself would only spend gas.
  const ownerIsFee = sameAddress(config.ownerAddress, fee);
  // The split is written before any transfer, so the record says what was meant even if one fails;
  // and whether the owner's share is his once claimed (landedPatch reads it: review 2026-12-08, KW-2).
  await record({ claimedRaw: String(claimed), toTradingRaw: String(toTrading), toOwnerRaw: String(toOwner), ownerIsFee });
  if (toTrading > 0n) {
    const sent = await step(ctxFee, 'to-trading', 'transfer', TRANSFER_CAP, async () => payment(poolInfo, trading, toTrading));
    if (sent) await book('to-trading', toTrading);
  }
  if (toOwner > 0n && !ownerIsFee) await step(ctxFee, 'to-owner', 'transfer', TRANSFER_CAP, async () => payment(poolInfo, config.ownerAddress, toOwner));
  return { claimedRaw: claimed, toTradingRaw: toTrading, toOwnerRaw: toOwner };
}

// What reaches (or, negative, leaves) the trading wallet as funding is booked into the live portfolio
// (spec 5.3) as fundingQuote, and added to the day's starting capital and the peak, so that daily P&L
// and drawdown compare like with like. Each step is booked once, by `key` ("<fundingId>:<step>"): the
// live row keeps the keys it booked last (fundingBooked), written in the same save as the booking, so
// a step booked at once is never booked again by recovery (bookLandedFunding), nor twice by either.
const FUNDING_BOOKED_KEEP = 50;
const SUPPORT_KEYS_KEEP = 50;

// Support mode (support spec 6.1, 6.3): while it is on and started, each funding step booked here is
// counted on state.support, once by its key: money in to feesInQuote, money out to the owner to
// outQuote. The count and the key go in one conditional findOneAndUpdate, so a booking repeated by
// recovery after a crash is not counted twice. -> null when support mode does not count this booking
// (off, not started, unreadable, or the update matched nothing); otherwise the counts as they were
// before it (readSupport's shape), which fundingPeakDeltaQuote turns into the peak's movement. A
// booking whose key is already there was counted by an earlier try that did not reach the save: its
// counts before are the current ones less its own amount (recovery books before any later step, so
// nothing else has moved them).
async function countSupportFunding(db, amount, key) {
  const coll = db.collection('state');
  const doc = await coll.findOne({ _id: STATE_ID }, { projection: { support: 1 } });
  const now = doc && readSupport(doc.support);
  if (!supportStarted(now)) return null;
  const mag = Math.abs(amount);
  if (Array.isArray(doc.support.fundingKeys) && doc.support.fundingKeys.includes(key)) {
    return amount >= 0 ? { ...now, feesInQuote: Math.max(0, now.feesInQuote - mag) } : { ...now, outQuote: Math.max(0, now.outQuote - mag) };
  }
  const field = amount >= 0 ? 'support.feesInQuote' : 'support.outQuote';
  const before = await coll.findOneAndUpdate(
    { _id: STATE_ID, 'support.on': true, 'support.since': { $type: 'date' }, 'support.fundingKeys': { $ne: key } },
    { $inc: { [field]: mag }, $push: { 'support.fundingKeys': { $each: [key], $slice: -SUPPORT_KEYS_KEEP } } },
    { returnDocument: 'before', projection: { support: 1 } },
  );
  const read = before && readSupport(before.support);
  return supportStarted(read) ? read : null;
}

async function bookFunding(db, poolInfo, signedRaw, nowMs, key, cycleStartedAtMs = nowMs, managedRaw = signedRaw) {
  if (typeof key !== 'string' || !key) throw new Error('bookFunding needs the step\'s key, "<fundingId>:<step>"');
  const day = new Date(nowMs).toISOString().slice(0, 10);
  const found = await getPortfolio(db, 'live');
  const { _id, ...p } = found || newPortfolio({ startQuoteRaw: 0n, startTokenRaw: 0n, day });
  const booked = Array.isArray(p.fundingBooked) ? p.fundingBooked : [];
  if (booked.includes(key)) return;
  const amount = (signedRaw < 0n ? -1 : 1) * toNum(signedRaw < 0n ? -signedRaw : signedRaw, poolInfo.quoteDecimals);
  // Support mode counts it first, by the same key: should the save below fail, recovery books it
  // again here and the count is not doubled.
  const support = await countSupportFunding(db, amount, key);
  const out = {
    ...p, fundingQuote: (Number(p.fundingQuote) || 0) + amount, fundingBooked: [...booked, key].slice(-FUNDING_BOOKED_KEEP), updatedAt: new Date(nowMs),
  };
  // Recovery can finish an older cycle after deployment. The first managed cycle starts after
  // recovery and activation, so older cycles only affect the general portfolio.
  if (p.managed && cycleStartedAtMs >= p.managed.activatedAtMs) out.managed = bookManagedFunding(p.managed, managedRaw);
  // A withdrawal larger than the day start or the peak leaves 0 there, never a negative: 0 is "unset",
  // and the next valuation re-baselines it to the capital then (the more careful baseline: a later
  // loss counts from there).
  if (p.dayStartCapitalQuote > 0) out.dayStartCapitalQuote = Math.max(0, p.dayStartCapitalQuote + amount);
  // While support mode counts it, the peak moves by support.js's rule (support spec 6.3, the ruled
  // basis): the fees do not raise it, and a sweep lowers it only beyond the fees. No peak arithmetic
  // of its own here for a counted booking; otherwise the amount, as before.
  if (p.peakCapitalQuote > 0) out.peakCapitalQuote = Math.max(0, p.peakCapitalQuote + (support ? fundingPeakDeltaQuote(support, amount) : amount));
  await savePortfolio(db, 'live', out);
}

// What each funding step moves into (+) or out of (-) the trading wallet, in cycle order. A
// splitter sweep follows its collect because a withdrawal can exhaust the managed budget.
const BOOKED_STEPS = {
  recipient: { 'to-trading': (doc) => doc.toTradingRaw },
  splitter: { collect: (doc) => doc.toTradingRaw ?? doc.collectRaw, 'to-owner': (doc) => (doc.toOwnerRaw === null ? null : `-${doc.toOwnerRaw}`) },
};

// A cycle recovery is about to abandon (all its sends settled), or one runFunding is about to mark
// failed: each step of it that was mined but not booked (a send held, then landed; a booking that
// failed) is booked now, once (bookFunding's key).
async function recoveredCollectRaw({ doc, row, read, splitter }) {
  if (typeof doc.toTradingRaw === 'string' && /^\d+$/.test(doc.toTradingRaw)) return BigInt(doc.toTradingRaw);
  if (!read || !splitter || !row.hash || !row.from) return 0n;
  const receipt = await read.call('eth_getTransactionReceipt', [row.hash]);
  if (!receipt || BigInt(receipt.status ?? 0) !== 1n) return 0n;
  try {
    return collectedAmount(receipt, { splitter, me: row.from });
  } catch {
    // The legacy portfolio recovery uses the recorded request when evidence is missing. The
    // managed budget can spend only the amount proven to have reached this wallet.
    return 0n;
  }
}

async function bookLandedFunding({ db, poolInfo, doc, repo, nowMs, read = null, splitter = null }) {
  const steps = BOOKED_STEPS[doc.mode] || {};
  const rows = await repo.getSends({ cycleId: `funding:${doc.id}`, leg: 'funding' });
  const mined = new Map(rows.filter((row) => row.status === 'mined').map((row) => [row.step, row]));
  const managed = mined.has('collect') && Boolean((await getPortfolio(db, 'live'))?.managed);
  const startedAtMs = new Date(doc.at).getTime();
  for (const [step, amountOf] of Object.entries(steps)) {
    const row = mined.get(step);
    if (!row) continue;
    const raw = amountOf(doc);
    if (raw === null || raw === undefined || !/^-?\d+$/.test(String(raw))) continue;
    const managedRaw = managed && step === 'collect' ? await recoveredCollectRaw({ doc, row, read, splitter }) : BigInt(raw);
    await bookFunding(db, poolInfo, BigInt(raw), nowMs, `${doc.id}:${step}`, startedAtMs, managedRaw);
  }
}

// What a cycle that stops short (failed here, or abandoned by recovery) really moved, from its send
// ledger rows (final review I1, L35): each step's status as its row settled it (a refused row is
// `failed`, one still signed or sent `held`), with the steps the record missed (a crash before it
// was written) added; and toTradingRaw/toOwnerRaw as what the transfers that landed moved, '0' for
// one that did not. In splitter mode the collect is the claim and the toTrading: one that landed
// after its cycle stopped counts as collectRaw, what recovery booked. With OWNER_ADDRESS the fee
// wallet itself, toOwnerRaw is the owner's share once the claim landed: it never moves. So
// `claimedRaw − toTradingRaw − toOwnerRaw` of a recipient cycle is what stayed in the fee wallet
// that was meant to move. → the patch for its record.
const STEP_STATUS = { mined: 'mined', reverted: 'reverted', dropped: 'dropped', refused: 'failed', signed: 'held', sent: 'held' };
function landedPatch(doc, rows) {
  const steps = (doc.steps || []).map((x) => ({ ...x }));
  for (const row of [...rows].sort((a, b) => new Date(a.at) - new Date(b.at))) {
    const status = STEP_STATUS[row.status] || 'failed';
    const found = steps.find((x) => x.name === row.step);
    if (!found) steps.push({ name: row.step, hash: row.hash || null, status });
    else {
      found.status = status;
      if (!found.hash && row.hash) found.hash = row.hash;
    }
  }
  const landed = (name) => steps.some((x) => x.name === name && x.status === 'mined');
  const amount = (name, raw) => (landed(name) ? String(raw ?? '0') : '0');
  if (doc.mode !== 'splitter') {
    // With OWNER_ADDRESS the fee wallet, the owner's share has nowhere to go: his once the claim
    // landed, as a done cycle records it (review 2026-12-08, KW-2).
    const toOwnerRaw = amount(doc.ownerIsFee === true ? 'claim' : 'to-owner', doc.toOwnerRaw);
    return { steps, toTradingRaw: amount('to-trading', doc.toTradingRaw), toOwnerRaw };
  }
  const collected = amount('collect', doc.toTradingRaw ?? doc.collectRaw);
  const claimed = landed('collect') && (doc.claimedRaw === null || doc.claimedRaw === undefined) ? { claimedRaw: collected } : {};
  return { steps, ...claimed, toTradingRaw: collected, toOwnerRaw: amount('to-owner', doc.toOwnerRaw) };
}

// landedPatch from the cycle's own rows in the send ledger.
async function landedRecord({ doc, repo }) {
  return landedPatch(doc, await repo.getSends({ cycleId: `funding:${doc.id}`, leg: LEG }));
}

// One funding cycle, recorded in `funding` and emitted as a `funding` event. Returns the document:
// status 'done', 'empty' (nothing came in), 'failed' (a refusal, or a send mined and reverted: that
// step moved nothing but its gas), or still 'running' with an error when a send may yet land (step 2
// of a later tick settles it, and books what landed).
// Throws BarredError on an RPC's bar so the tick can pause.
async function runFunding({ ctxTrading, ctxFee = null, db, poolInfo, config, fundingId }) {
  const mode = config.funding.mode;
  if (mode !== 'splitter' && mode !== 'recipient') throw new Error(`runFunding: FUNDING_MODE is "${mode}"`);
  if (!ctxTrading || (mode === 'recipient' && !ctxFee)) throw new Error(`runFunding: ${mode} mode needs the ${mode === 'recipient' ? 'fee and trading' : 'trading'} wallet`);
  for (const c of [ctxTrading, ctxFee]) if (c && c.dryRun) throw new Error('runFunding needs live send contexts; this one is a dry run');
  const nowMs = ctxTrading.now();
  let doc = await insertFunding(db, { id: fundingId, mode, at: new Date(nowMs) });
  const steps = [];
  const record = async (patch) => { doc = await updateFunding(db, fundingId, patch); };
  // A step that throws is recorded too, with its hash when it was sent: 'reverted' (mined and
  // reverted), 'held' (it may still land) or 'failed'; the catch below writes `steps`.
  const step = async (ctx, name, kind, cap, build) => {
    let r;
    try {
      r = await runStep(ctx, { ...keyOf(fundingId, name), kind, cap, build });
    } catch (err) {
      const status = isReverted(err) ? 'reverted' : err && err.maybeSent ? 'held' : 'failed';
      steps.push({ name, hash: (err && err.hash) || null, status });
      throw err;
    }
    if (r) {
      steps.push({ name, hash: r.hash, status: 'mined' });
      await record({ steps });
    }
    return r;
  };
  const book = (step, signedRaw) => bookFunding(db, poolInfo, signedRaw, nowMs, `${fundingId}:${step}`);
  try {
    const out = mode === 'splitter'
      ? await splitterCycle({ ctx: ctxTrading, poolInfo, config, step, record, book })
      : await recipientCycle({ ctxTrading, ctxFee, poolInfo, config, step, record, book });
    await record({
      status: out.claimedRaw > 0n || out.toOwnerRaw > 0n ? 'done' : 'empty',
      claimedRaw: String(out.claimedRaw), toTradingRaw: String(out.toTradingRaw), toOwnerRaw: String(out.toOwnerRaw), steps,
    });
  } catch (err) {
    // A send mined and reverted is settled (its ledger row says so): it moved nothing but its gas, and
    // no later tick settles it, so the cycle fails now rather than wait to be abandoned.
    const reverted = isReverted(err);
    const maybeSent = Boolean(err && err.maybeSent) && !reverted;
    // A cycle marked failed is never revisited by recovery, which books only running ones: a step
    // that mined but was not booked (a booking or a record that failed after its send, a collect
    // whose receipt has no Collected log) is booked now, once (the keys pass over the ones booked).
    // Should that throw too, the cycle is left running, and recovery books it.
    // Its record then says what each step moved (landedPatch), as recovery's does for a cycle it abandons.
    const repo = createSendsRepo(db);
    if (!maybeSent) await bookLandedFunding({ db, poolInfo, doc, repo, nowMs, read: ctxTrading.read, splitter: config.funding.splitter });
    await record(maybeSent
      ? { error: `${err.message} (a send may still land; it is settled on a later tick)`, steps }
      : { status: 'failed', error: reverted ? `${err.message} (it was mined and reverted: it moved nothing but its gas)` : err.message, ...(await landedRecord({ doc: { ...doc, steps }, repo })) });
    await emitEvent(db, 'funding', doc);
    if (err instanceof SendError && err.code === 'barred') throw new BarredError(err.message);
    return doc;
  }
  await emitEvent(db, 'funding', doc);
  return doc;
}

// The agent log's line for a cycle that failed: the cycle, the step it stopped at (the first that did
// not land; none when it failed before any send, or after they all landed), and why.
function fundingFailure(doc) {
  const steps = doc.steps || [];
  const stopped = steps.find((x) => x.status !== 'mined');
  const at = stopped ? `at its ${stopped.name} step` : steps.length ? `after its ${steps[steps.length - 1].name} step` : 'before any send';
  return `funding cycle ${doc.id} failed ${at}: ${doc.error}`;
}

module.exports = { runFunding, fundingDue, checkFundingSetup, claimedAmount, collectedAmount, bookFunding, bookLandedFunding, landedPatch, landedRecord, fundingFailure, RECIPIENT_RISK };
