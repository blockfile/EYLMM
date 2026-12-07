'use strict';
// One learning cycle (stage 2 spec 8, 10): collect → measure → search → research → validate →
// explain → shadow. Each step is persisted on the cycle's learning_cycles document when it ends,
// so a learner that dies mid-cycle resumes at the first unfinished step. Only research and explain
// degrade (spec 8.3); any other failed step ends the cycle as failed. Nothing here sends or writes
// `state`: a winner becomes a candidate version, and the agent is asked to shadow it through
// `commands`.
const { ZeroAddress, toQuantity } = require('ethers');
const { LENS } = require('../montra/abi');
const { latestBlock, callView } = require('../montra/call');
const { resolvePool } = require('../market/pool');
const { emitEvent } = require('../db/events');
const { insertCommand, pendingCommands } = require('../db/commands');
const { activeCorpus } = require('../db/corpus');
const { strategyOf, diffParams } = require('../strategy/params');
const { learnerRanges, getVersion, insertCandidate, versionsWithStatus, strategyStateOf } = require('../strategy/versions');
const {
  CYCLE_STEPS, insertCycle, patchCycle, setCycleStep, addCycleCost, unfinishedCycle,
  stateForLearner, versionOfCycle, commandFor, marketSwaps, swapBefore,
} = require('../db/learning');
const { scanLaunches, chooseCorpus, backfillCorpus, backfillOwn, pruneCorpus } = require('./corpus');
const { measureAll } = require('./measure');
const { trackRecord } = require('./trackRecord');
const { poolMetaOf, segmentsOf, buildSteps, WARMUP_SEC } = require('./replay/market');
const { modelError } = require('./replay/impact');
const { replayVersion, prepareMarket } = require('./replay/run');
const { applyStress } = require('./replay/stress');
const { searchCandidates } = require('./search');
const { STRESS_KINDS, TOP_TRAINING, splitSegments, evaluate, passes, pickWinner } = require('./gates');
const { templateExplanation } = require('./researcher');
const { corruptLimitKeys, runtimeLimitsOf } = require('../risk/limits');

const DAY_SEC = 86_400;
const HOUR_MS = 3_600_000;
const MIN_MODEL_FILLS = 20; // spec 7.2: the model error refuses a cycle only on at least 20 fills
const DEGRADE = new Set(['research', 'explain']); // spec 8.3: these steps fail without failing the cycle
const lower = (a) => String(a).toLowerCase();

// The stored limits over the environment's. Only a plain object counts (a string would spread its
// characters, an array its indexes). Only read once corruptLimitsNow found none corrupt.
function limitsOf(config, state) {
  return { ...config.limits, ...runtimeLimitsOf(state) };
}

// Thrown by the learner's heartbeat when its lease is gone. It is never recorded on the cycle: the
// learner that holds the lock resumes the step.
class LeaseLostError extends Error {
  constructor(owner = 'this learner') {
    super(`the learner lock is no longer held by ${owner}: stopping`);
    this.name = 'LeaseLostError';
  }
}

// Claude's input carries numbers and short labels only (spec 8.3). Any long hex string (a pool id
// inside a segment id, an address) becomes [id:<its first 4 hex digits>], in values and in keys.
const HEX_ID = /0x[0-9a-fA-F]{8,}/g;
function scrubIds(v) {
  if (typeof v === 'string') return v.replace(HEX_ID, (m) => `[id:${m.slice(2, 6)}]`);
  if (Array.isArray(v)) return v.map(scrubIds);
  if (v instanceof Date) return v;
  if (v && typeof v === 'object') {
    const out = {};
    for (const [k, x] of Object.entries(v)) out[scrubIds(k)] = scrubIds(x);
    return out;
  }
  return v;
}

const plainChanges = (changes) => (Array.isArray(changes) ? changes.map(({ param, from, to }) => ({ param, from, to })) : []);

// The learner's read client with the heartbeat before and after every read: a collect step runs
// for as long as its reads take (the first one for hours), and the lease must outlive it. One read
// can itself last minutes (429 retries), so the beat after it stops the collect before it writes
// what that read returned once the lease was lost meanwhile (final review M4).
const withHeartbeat = (rpc, heartbeat) => ({
  url: rpc.url,
  async call(method, params) {
    await heartbeat();
    const out = await rpc.call(method, params);
    await heartbeat();
    return out;
  },
  async batch(requests) {
    await heartbeat();
    const out = await rpc.batch(requests);
    await heartbeat();
    return out;
  },
});

// A pool's anti-snipe end (its config's earlyBuyFeeUntil, unix seconds) at `toBlock`, from the lens.
async function antiSnipeEnd(rpc, { lens, hook, poolId, toBlock }) {
  const [v] = await callView(rpc, { to: lens, iface: LENS, fn: 'poolView', args: [hook, poolId], blockTag: toQuantity(toBlock) });
  return Number(v.config.earlyBuyFeeUntil);
}

// The default collect step (spec 5, 10): new launches, the corpus (chosen again every
// LEARN_CORPUS_REFRESH_DAYS, never from a launch scan still behind the head), the corpus and
// own-token backfills, pruning, and each pool's anti-snipe end. A part that fails is recorded as a
// gap and the cycle goes on with what is stored, except the head and the own pool's anti-snipe
// end: without it no own-token day can be told safe to replay (spec 7.1), so the step fails.
async function collectHistory({ db, rpc, config, poolInfo, log, heartbeat = async () => {} }) {
  const L = config.learn;
  const chain = withHeartbeat(rpc, heartbeat);
  const head = await latestBlock(chain);
  const toBlock = head.number;
  const nowSec = head.timestamp;
  const gaps = [];
  const part = async (name, fn) => {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof LeaseLostError) throw err;
      gaps.push({ part: name, error: err.message });
      log.warn(`collect: ${name} failed (${err.message}); going on with what is stored`);
      return null;
    }
  };
  const launches = await part('launches', () => scanLaunches({ rpc: chain, db, addresses: poolInfo.addresses, toBlock }));
  let corpus = null;
  if (launches && launches.cursor >= toBlock) {
    const chosen = await part('corpus_choice', () => chooseCorpus({ rpc: chain, db, config, ownToken: lower(poolInfo.token), ownQuote: lower(poolInfo.quote), nowSec, toBlock, log }));
    corpus = chosen ? chosen.length : null;
  } else {
    const why = launches ? `the launch scan has read to block ${launches.cursor} of ${toBlock}` : 'the launch scan failed';
    gaps.push({ part: 'corpus_choice', error: `deferred: ${why}` });
  }
  const backfill = await part('corpus_backfill', () => backfillCorpus({ rpc: chain, db, config, toBlock, nowSec }));
  const own = await part('own_backfill', () => backfillOwn({ rpc: chain, db, config, poolInfo, toBlock }));
  const pruned = await part('prune', () => pruneCorpus(db, config, nowSec));

  const ownPoolId = lower(poolInfo.poolId);
  const antiSnipeUntilSec = await antiSnipeEnd(chain, { lens: poolInfo.addresses.lens, hook: poolInfo.hook, poolId: ownPoolId, toBlock });
  const antiSnipe = { [ownPoolId]: antiSnipeUntilSec };
  for (const t of await activeCorpus(db)) {
    if (t.poolId === ownPoolId) continue;
    const end = await part(`anti_snipe:${t.poolId}`, () => antiSnipeEnd(chain, { lens: poolInfo.addresses.lens, hook: t.hook, poolId: t.poolId, toBlock }));
    antiSnipe[t.poolId] = end;
  }
  return {
    toBlock, nowSec, fromSec: nowSec - L.windowDays * DAY_SEC, antiSnipeUntilSec, antiSnipe,
    launches: launches ? { added: launches.added, cursor: launches.cursor } : null,
    corpus,
    corpusTokens: backfill ? backfill.tokens : null, corpusSwaps: backfill ? backfill.swaps : null, corpusGaps: backfill ? backfill.gaps : null,
    ownSwaps: own ? own.swaps : null, ownFilled: own ? own.filled : null, ownStuck: own && own.stuck ? own.stuck : null,
    pruned,
    gaps,
  };
}

// The default replay markets (spec 5.4, 7.1, 7.3): the own token's and each corpus token's
// segments over the window, and runSegment(segment, strategy, stressKind), which replays one
// version from LEARN_REPLAY_CAPITAL_QUOTE split at startTokenPct (the baseline's targetTokenPct:
// every version of a cycle starts from the same split) over the segment's steps, or a stress variant of them
// (seeded by the segment id, from the segment's start). A segment's swaps are read from the last one
// before its warm-up on, never from before its token's anti-snipe end. Each segment is built once
// here to keep only the days the replay can price (a day without a liquidity or a paired fee is
// dropped); runSegment keeps the last segment's steps and prepared market, and the last stress
// variant's, so replaying every version on one segment before the next builds each market once.
// A token whose anti-snipe end is unknown is skipped.
async function loadReplayMarkets({ db, config, poolInfo, window, limits, startTokenPct, heartbeat = async () => {} }) {
  const L = config.learn;
  if (!(typeof startTokenPct === 'number' && startTokenPct >= 0 && startTokenPct <= 100)) {
    throw new Error(`loadReplayMarkets: startTokenPct (the baseline's targetTokenPct) is required, got ${startTokenPct}`);
  }
  const { fromSec, nowSec: toSec } = window;
  const ownMeta = poolMetaOf(poolInfo);
  const antiSnipe = window.antiSnipe || {};
  const tokens = [{ meta: ownMeta, quoteIsNative: poolInfo.quoteIsNative === true, collection: 'swaps', byPool: false }];
  for (const t of await activeCorpus(db)) {
    if (lower(t.poolId) === ownMeta.poolId) continue;
    tokens.push({ meta: poolMetaOf(t), quoteIsNative: lower(t.quote) === ZeroAddress, collection: 'corpus_swaps', byPool: true });
  }
  const markets = new Map();
  const segmentsByToken = {};
  const skipped = [];
  const dropped = [];

  async function stepsOf(t, segment) {
    const poolId = t.byPool ? t.meta.poolId : null;
    const warmFrom = segment.fromSec - WARMUP_SEC;
    const before = await swapBefore(db, { collection: t.collection, poolId, beforeSec: warmFrom, notBeforeSec: t.antiSnipeUntilSec });
    const swaps = await marketSwaps(db, { collection: t.collection, poolId, fromSec: warmFrom, toSec: segment.toSec });
    return () => buildSteps({ swaps: before ? [before, ...swaps] : swaps, poolMeta: t.meta, fromSec: segment.fromSec, toSec: segment.toSec, stepSec: L.stepSec, warmupSec: WARMUP_SEC });
  }

  for (const t of tokens) {
    const poolId = t.meta.poolId;
    segmentsByToken[poolId] = [];
    const until = antiSnipe[poolId];
    if (!Number.isFinite(until)) {
      skipped.push({ poolId, reason: 'its anti-snipe end could not be read' });
      continue;
    }
    markets.set(poolId, { ...t, antiSnipeUntilSec: until, replayMeta: { ...t.meta, quoteIsNative: t.quoteIsNative } });
    const times = await marketSwaps(db, { collection: t.collection, poolId: t.byPool ? poolId : null, fromSec, toSec, fields: ['blockTime'] });
    for (const seg of segmentsOf({ swaps: times, poolMeta: t.meta, fromSec, toSec, antiSnipeUntilSec: until, warmupSec: WARMUP_SEC })) {
      await heartbeat();
      const segment = { ...seg, poolId };
      const build = await stepsOf(markets.get(poolId), segment);
      try {
        build();
      } catch (err) {
        dropped.push({ id: segment.id, error: err.message });
        continue;
      }
      segmentsByToken[poolId].push(segment);
    }
  }

  const capitalQuote = L.replayCapitalQuote ?? config.paper.startQuote;
  let base = null; // { id, steps, scoredFrom, prepared }
  let stressed = null; // { id, kind, steps, prepared }
  // Each market is prepared with the config's EXCLUDED_WALLETS, the owner's, left out of the volume
  // as the agent leaves them out; replayVersion refuses a market prepared without them.
  async function marketFor(t, segment, kind) {
    if (!base || base.id !== segment.id) {
      base = null;
      stressed = null;
      const built = (await stepsOf(t, segment))();
      base = { id: segment.id, steps: built.steps, scoredFrom: built.scoredFrom, prepared: prepareMarket({ steps: built.steps, excludedWallets: config.excludedWallets }) };
    }
    if (!kind) return base;
    if (!stressed || stressed.id !== segment.id || stressed.kind !== kind) {
      stressed = null;
      const { steps } = base;
      // The scenario's random point falls in the scored part: from the segment's start (seconds),
      // inside the steps' times.
      const from = steps.length ? Math.min(Math.max(segment.fromSec, steps[0].t), steps[steps.length - 1].t) : segment.fromSec;
      const out = applyStress(kind, steps, segment.id, { fromSec: from, poolMeta: t.replayMeta });
      stressed = { id: segment.id, kind, steps: out, prepared: prepareMarket({ steps: out, excludedWallets: config.excludedWallets }) };
    }
    return stressed;
  }
  async function runSegment(segment, strategy, stressKind = null) {
    const t = markets.get(segment.poolId);
    if (!t) throw new Error(`runSegment: no market for segment ${segment.id}`);
    const mk = await marketFor(t, segment, stressKind);
    return replayVersion({ steps: mk.steps, prepared: mk.prepared, scoredFrom: base.scoredFrom, poolMeta: t.replayMeta, strategy, limits, config, capitalQuote, startTokenPct });
  }
  return { segmentsByToken, ownPoolId: ownMeta.poolId, runSegment, skipped, dropped };
}

// Every token's segments split as the evaluation splits them (spec 8.1), each with its weight.
function splitAll(m, ownWeight) {
  const training = [];
  const validation = [];
  for (const poolId of Object.keys(m.segmentsByToken).sort()) {
    const weight = poolId === m.ownPoolId ? ownWeight : 1;
    const split = splitSegments(m.segmentsByToken[poolId]);
    for (const segment of split.training) training.push({ segment, weight });
    for (const segment of split.validation) validation.push({ segment, weight });
  }
  return { training, validation };
}

// A candidate as the cycle stores it. `changes` are the applied changes ({ param, from, to }).
// pass: null while it is still in the running, false once out (with its reasons).
function candidateDoc(c, training, goesOn) {
  return {
    id: c.id, source: c.source, changes: c.applied || [], params: c.params, dropped: c.dropped || [],
    training, validation: null, stress: null, own: null,
    pass: goesOn ? null : false, reasons: goesOn ? [] : ['training_rank'],
    ...(c.source === 'claude' ? { hypothesis: c.hypothesis ?? null, expected: c.expected ?? null } : {}),
  };
}

// A replay result as the cycle's candidates keep it: the numbers, never the per-segment list (the
// researcher's notebook shows the candidates to Claude; the lists stay with the validate step).
const summaryOf = (x) => (x ? { n: x.n, score: x.score, breached: x.breached ?? 0, ...(x.winPct !== undefined ? { winPct: x.winPct } : {}) } : null);
const stressOf = (st) => (st ? Object.fromEntries(Object.entries(st).map(([kind, x]) => [kind, summaryOf(x)])) : null);

// The winner's evidence, as its version keeps it (spec 3.2), with the per-day validation scores of
// the winner and the baseline.
function evidenceOf(w, validated) {
  const base = (validated && validated.baseline) || {};
  const rows = (validated && validated.validationRows) || {};
  const withRows = (summary, id) => (summary ? { ...summary, segments: rows[id] || [] } : null);
  return {
    replay: {
      training: w.training ?? null, validation: withRows(w.validation, w.id), baseline: withRows(base.validation, 'baseline'),
      ownGateOpen: Boolean(validated && validated.ownGateOpen),
    },
    stress: { candidate: w.stress ?? null, baseline: base.stress ?? null },
    own: w.own ?? null,
    shadow: null,
  };
}

// What the explanation is given about the winner (Task 13): its validation gain over the baseline,
// the share of validation days it won, how many it was scored on, whether it held up under stress,
// and whether the own token's days decided too.
function explainEvidence(w, validated) {
  const base = (validated && validated.baseline) || {};
  const v = w.validation || {};
  const b = base.validation || {};
  return {
    gain: Number.isFinite(v.score) && Number.isFinite(b.score) ? v.score - b.score : null,
    winPct: Number.isFinite(v.winPct) ? v.winPct : null,
    segments: Number.isInteger(v.n) ? v.n : null,
    stressOk: !(w.reasons || []).some((r) => r.startsWith('stress_')),
    ownGateOpen: Boolean(validated && validated.ownGateOpen),
  };
}

// createCycleRunner → { runCycle({ trigger, onStart }), resume() }.
// - heartbeat(): called before each step, between replays and before every chain read of the
//   collect step; the learner renews its lease there and throws LeaseLostError when it is gone.
// - beatMs: how often the heartbeat is called while a Claude call is out (a call may take up to
//   LEARN_TIMEOUT_MS, longer than the lease).
// - shouldStop(): checked between steps; true leaves the cycle running, to be resumed.
// - poolInfo: the own pool (resolved through `rpc` when not given). collect and loadMarkets
//   replace the default collect step and replay markets (tests pass fakes).
function createCycleRunner({
  db, rpc, config, researcher = null, now = Date.now, log,
  poolInfo = null, heartbeat = async () => {}, shouldStop = () => false, beatMs = 10_000,
  collect = collectHistory, loadMarkets = loadReplayMarkets,
}) {
  const L = config.learn;
  let pool = poolInfo;
  let markets = null; // { cycleId, value, results }: one load per cycle and process

  async function ownPool() {
    if (!pool) pool = await resolvePool(rpc, { registry: config.registry, token: config.token });
    return pool;
  }
  // The stored runtime limits that are corrupt now (the agent's rule), by name.
  async function corruptLimitsNow() {
    const state = await stateForLearner(db);
    return state ? corruptLimitKeys(state.limits, config) : [];
  }
  // A cycle's replay markets, loaded once. Every version is replayed from the baseline's split (its
  // targetTokenPct; final review item 3), so a candidate's score never includes a free move to its
  // own target at mid.
  async function marketsFor(cycle) {
    if (markets && markets.cycleId === cycle._id) return markets;
    const state = await stateForLearner(db);
    const startTokenPct = (await activeOf(cycle)).params.targetTokenPct;
    const value = await loadMarkets({ db, config, poolInfo: await ownPool(), window: cycle.steps.collect.result, limits: limitsOf(config, state), startTokenPct, heartbeat });
    markets = { cycleId: cycle._id, value, results: new Map(), strategyIds: new Map() };
    return markets;
  }
  async function activeOf(cycle) {
    const v = await getVersion(db, cycle.baselineId);
    if (!v) throw new Error(`the cycle's baseline version ${cycle.baselineId} is missing`);
    return v;
  }
  function winnerOf(cycle) {
    const w = cycle.candidates.find((c) => c.id === cycle.winner.candidateId);
    if (!w) throw new Error(`the winner ${cycle.winner.candidateId} is not among the cycle's candidates`);
    return w;
  }

  // Awaits one of Claude's calls with the heartbeat beating every beatMs meanwhile. → { value, lost }:
  // lost is the LeaseLostError of a lease lost during the call, for the caller to throw once it
  // has booked the call's cost. Any other heartbeat failure (a database blip) is logged and the
  // beating goes on: research and explain degrade, they never fail the cycle.
  async function withBeats(call) {
    let stopped = false;
    let timer = null;
    let lost = null;
    const schedule = () => {
      timer = setTimeout(async () => {
        try {
          await heartbeat();
        } catch (err) {
          if (err instanceof LeaseLostError) {
            lost = err;
            return;
          }
          log.warn(`heartbeat failed during a Claude call: ${err.message}; trying again in ${beatMs / 1000} s`);
        }
        if (!stopped) schedule();
      }, beatMs);
      if (timer.unref) timer.unref();
    };
    schedule();
    try {
      return { value: await call(), lost };
    } finally {
      stopped = true;
      clearTimeout(timer);
    }
  }

  // One replay, remembered for the cycle: the evaluation asks again for what the search replayed.
  function resultKey(mk, segment, strategy, kind) {
    const json = JSON.stringify(strategy);
    if (!mk.strategyIds.has(json)) mk.strategyIds.set(json, mk.strategyIds.size);
    return `${segment.id}|${kind || '-'}|${mk.strategyIds.get(json)}`;
  }
  async function replayOnce(mk, segment, strategy, kind = null) {
    const key = resultKey(mk, segment, strategy, kind);
    if (!mk.results.has(key)) {
      await heartbeat();
      const r = await mk.value.runSegment(segment, strategy, kind);
      mk.results.set(key, { score: r.score, breached: Boolean(r.breached) });
    }
    return mk.results.get(key);
  }
  // Every strategy on every segment under every kind, one segment and kind at a time: each
  // segment's market (and each stress variant's) is built once for all of them.
  async function replayAll(mk, items, strategies, kinds) {
    for (const { segment } of items) {
      for (const kind of kinds) {
        for (const strategy of strategies) await replayOnce(mk, segment, strategy, kind);
      }
    }
  }
  // The weighted mean score over some segments (an own-token segment weighs LEARN_OWN_WEIGHT).
  async function scoreOn(mk, items, strategy) {
    let sum = 0;
    let weights = 0;
    let breached = 0;
    for (const { segment, weight } of items) {
      const r = await replayOnce(mk, segment, strategy, null);
      sum += weight * r.score;
      weights += weight;
      if (r.breached) breached += 1;
    }
    return { n: items.length, score: weights > 0 ? sum / weights : null, breached };
  }

  // Why a winner cannot be shadowed now (spec 8.4: one version at a time in shadow, proposed or on
  // probation), or null. A queued rollback or activation counts too: the winner was measured
  // against the active version, and must not be shadowed against another.
  async function pendingTrial(cycle) {
    const s = strategyStateOf((await stateForLearner(db)) || {});
    if (s.activeId !== cycle.baselineId) return `the active version changed from ${cycle.baselineId} to ${s.activeId} during the cycle`;
    if (s.shadowId) return `${s.shadowId} is in its shadow trial`;
    if (s.probation) return `${s.activeId} is on probation`;
    const busy = await versionsWithStatus(db, ['shadow', 'proposed']);
    if (busy.length) return `${busy[0]._id} is ${busy[0].status}`;
    const [queued] = await pendingCommands(db, { types: ['strategy_shadow', 'strategy_rollback', 'strategy_activate'] });
    if (queued) {
      const body = queued.body || {};
      return body.versionId ? `a ${queued.type} for ${body.versionId} is queued` : `a ${queued.type} to ${body.toId || 'the previous version'} is queued`;
    }
    return null;
  }

  // Each step → { status, result, error, patch }: patch is written with the step's record.
  const steps = {
    async collect() {
      const result = await collect({ db, rpc, config, poolInfo: await ownPool(), log, heartbeat });
      return { status: 'done', result };
    },

    // Spec 6 and 7.2, over the window the collect step read (block time): the measurement report
    // (markouts and costs first written on the trades), Claude's track record, and the model error.
    async measure(cycle) {
      const { nowSec, fromSec } = cycle.steps.collect.result;
      const p = await ownPool();
      const measurement = await measureAll({ db, poolInfo: p, nowSec, windowDays: L.windowDays });
      const track = await trackRecord({ db, fromMs: (nowSec - L.windowDays * DAY_SEC) * 1000, toMs: nowSec * 1000, quoteDecimals: p.quoteDecimals, tokenDecimals: p.tokenDecimals });
      const me = await modelError({ db, poolInfo: p, fromSec, toSec: nowSec });
      const refused = me.n >= MIN_MODEL_FILLS && me.medianBps > L.maxModelErrorBps;
      return {
        status: 'done',
        result: { fills: { paper: measurement.paper.fills, live: measurement.live.fills, shadow: measurement.shadow.fills } },
        patch: { measurement, trackRecord: track, modelError: { n: me.n, medianBps: me.medianBps, p90Bps: me.p90Bps, refused } },
      };
    },

    // Spec 8.2 step 1: the numeric candidates, each replayed on every training segment; the best
    // 3 go on (Claude sees them before the validation).
    async search(cycle) {
      const mk = await marketsFor(cycle);
      const m = mk.value;
      const active = await activeOf(cycle);
      const { training, validation } = splitAll(m, L.ownWeight);
      const found = searchCandidates({ active: active.params, ranges: await learnerRanges(db, config, await stateForLearner(db)), maxStepPct: L.maxStepPct, size: L.searchSize, seed: cycle._id });
      const baselineStrategy = strategyOf(active.params);
      await replayAll(mk, training, [baselineStrategy, ...found.map((c) => strategyOf(c.params))], [null]);
      const baseline = await scoreOn(mk, training, baselineStrategy);
      const trained = [];
      for (const c of found) trained.push({ c, training: await scoreOn(mk, training, strategyOf(c.params)) });
      const top = trained
        .filter((x) => x.training.score !== null)
        .sort((a, b) => b.training.score - a.training.score)
        .slice(0, TOP_TRAINING)
        .map((x) => x.c.id);
      const candidates = trained.map(({ c, training: t }) => candidateDoc(c, t, top.includes(c.id)));
      const segments = {
        tokens: Object.keys(m.segmentsByToken).length, own: (m.segmentsByToken[m.ownPoolId] || []).length,
        training: training.length, validation: validation.length, skipped: m.skipped || [], dropped: m.dropped || [],
      };
      return { status: 'done', result: { segments, baseline, top }, patch: { candidates } };
    },

    // Spec 8.3: Claude's diagnosis and up to 3 candidates (clamped by the researcher), from numbers
    // and labels only. A failure degrades: the search candidates go on alone.
    async research(cycle) {
      if (!researcher) return { status: 'skipped', result: { reason: 'no researcher' } };
      const active = await activeOf(cycle);
      const top = cycle.candidates.filter((c) => c.source === 'search' && c.pass === null);
      const input = scrubIds({
        active: { id: active._id, params: active.params },
        ranges: await learnerRanges(db, config, await stateForLearner(db)),
        maxStepPct: L.maxStepPct,
        measurement: cycle.measurement,
        trackRecord: cycle.trackRecord,
        modelError: cycle.modelError,
        searchTop: top.map((c) => ({ id: c.id, changes: plainChanges(c.changes), training: c.training })),
      });
      let r;
      let lost = null;
      try {
        ({ value: r, lost } = await withBeats(() => researcher.research(input)));
      } catch (err) {
        if (err instanceof LeaseLostError) throw err;
        r = { diagnosis: [], candidates: [], discarded: [], note: null, error: err.message, costUsd: 0 };
      }
      await addCycleCost(db, cycle._id, r.costUsd);
      if (lost) throw lost;
      const proposed = Array.isArray(r.candidates) ? r.candidates : [];
      const discarded = Array.isArray(r.discarded) ? r.discarded : [];
      const claude = proposed.filter((c) => Array.isArray(c.applied) && c.applied.length > 0).map((c) => candidateDoc(c, null, true));
      const research = {
        diagnosis: r.diagnosis || [],
        hypotheses: [...proposed, ...discarded].map((c) => ({ id: c.id, hypothesis: c.hypothesis ?? null, expected: c.expected ?? null, applied: plainChanges(c.applied), dropped: c.dropped || [] })),
        note: r.note || null,
        error: r.error || null,
        costUsd: Number(r.costUsd) || 0,
      };
      return {
        status: research.error ? 'failed' : 'done',
        result: { candidates: claude.length, dropped: [...proposed, ...discarded].reduce((n, c) => n + (c.dropped || []).length, 0) },
        error: research.error,
        patch: { research, candidates: [...cycle.candidates.filter((c) => c.source !== 'claude'), ...claude] },
      };
    },

    // Spec 8.2 steps 2-3 and the pass rule (Task 12's evaluate), on the search's best 3 and
    // Claude's candidates against the active version. A refused model error (spec 7.2) fails every
    // candidate, so the cycle records everything and proposes nothing.
    async validate(cycle) {
      const mk = await marketsFor(cycle);
      const m = mk.value;
      const active = await activeOf(cycle);
      const pending = cycle.candidates.filter((c) => c.pass === null);
      const { training, validation } = splitAll(m, L.ownWeight);
      const refused = Boolean(cycle.modelError && cycle.modelError.refused);
      if (!pending.length || validation.length === 0) {
        const reason = pending.length ? 'no_validation_segments' : 'no_candidates';
        const candidates = cycle.candidates.map((c) => (c.pass === null ? { ...c, pass: false, reasons: [reason] } : c));
        const ownGateOpen = (m.segmentsByToken[m.ownPoolId] || []).length >= L.ownMinDays;
        return { status: 'done', result: { evaluated: 0, reason, ownGateOpen, modelErrorRefused: refused, winner: null, baseline: null }, patch: { candidates, winner: null } };
      }
      const baselineStrategy = strategyOf(active.params);
      const strategies = pending.map((c) => strategyOf(c.params));
      // Claude's candidates get no training run (nothing used its score): only the search's pending ones.
      await replayAll(mk, training, pending.filter((c) => c.source === 'search').map((c) => strategyOf(c.params)), [null]);
      await replayAll(mk, validation, [baselineStrategy, ...strategies], [null, ...STRESS_KINDS]);
      const out = await evaluate({
        candidates: pending.map(({ id, source, changes, params, dropped }) => ({ id, source, changes, params, applied: changes, dropped })),
        baselineStrategy,
        segmentsByToken: m.segmentsByToken,
        ownPoolId: m.ownPoolId,
        runSegment: (segment, strategy, kind) => replayOnce(mk, segment, strategy, kind),
        config,
        seed: cycle._id,
      });
      const judged = refused
        ? out.results.map((r) => (r.validation ? { ...r, ...passes(r, out.baseline, config, { ownGateOpen: out.ownGateOpen, modelErrorRefused: true }) } : r))
        : out.results;
      const winner = pickWinner(judged);
      const byId = new Map(judged.map((r) => [r.id, r]));
      const b = out.baseline;
      const validationRows = { baseline: (b.validation && b.validation.segments) || [] };
      const candidates = [];
      for (const c of cycle.candidates) {
        const r = byId.get(c.id);
        if (!r) {
          candidates.push(c);
          continue;
        }
        if (r.validation) validationRows[c.id] = r.validation.segments || [];
        // Claude's candidates have no training score (null); the search's keep theirs.
        const trained = c.training ?? null;
        candidates.push({ ...c, training: trained, validation: summaryOf(r.validation), stress: stressOf(r.stress), own: r.own ?? null, pass: r.pass, reasons: r.reasons });
      }
      return {
        status: 'done',
        result: {
          evaluated: judged.length, ownGateOpen: out.ownGateOpen, modelErrorRefused: refused, winner: winner ? winner.id : null,
          baseline: { validation: summaryOf(b.validation), stress: stressOf(b.stress), own: b.own ?? null },
          validationRows,
        },
        patch: { candidates, winner: winner ? { versionId: null, candidateId: winner.id } : null },
      };
    },

    // Spec 8.3: the winner's plain-language explanation; the template when Claude is not there or fails.
    async explain(cycle) {
      if (!cycle.winner) return { status: 'skipped', result: { reason: 'no winner' } };
      const active = await activeOf(cycle);
      const w = winnerOf(cycle);
      const changes = diffParams(active.params, w.params);
      const evidence = explainEvidence(w, cycle.steps.validate.result);
      let text = null;
      let error = null;
      if (researcher) {
        let r;
        let lost = null;
        try {
          ({ value: r, lost } = await withBeats(() => researcher.explain(scrubIds({ changes, evidence }))));
        } catch (err) {
          if (err instanceof LeaseLostError) throw err;
          r = { text: null, error: err.message, costUsd: 0 };
        }
        await addCycleCost(db, cycle._id, r.costUsd);
        if (lost) throw lost;
        error = r.error || null;
        if (!error && typeof r.text === 'string' && r.text.trim()) text = r.text.trim();
      }
      const source = text ? 'claude' : 'template';
      return { status: error ? 'failed' : 'done', result: { source }, error, patch: { explanation: text || templateExplanation(changes, evidence) } };
    },

    // Spec 8.4: the winner as a candidate version, and the agent asked to shadow it, unless another
    // version is in its trial (then the winner stays on the cycle).
    async shadow(cycle) {
      if (!cycle.winner) {
        const outcome = cycle.modelError && cycle.modelError.refused ? 'model_error' : 'no_winner';
        return { status: 'skipped', result: { reason: outcome }, patch: { outcome } };
      }
      const active = await activeOf(cycle);
      const w = winnerOf(cycle);
      // Run again after a crash: the version this cycle wrote, and its command, are found again.
      let version = await versionOfCycle(db, cycle._id);
      if (version && (await commandFor(db, 'strategy_shadow', version._id))) {
        return { status: 'done', result: { versionId: version._id, queued: true }, patch: { winner: { candidateId: w.id, versionId: version._id }, outcome: 'shadow_queued' } };
      }
      const pending = await pendingTrial(cycle);
      if (pending) {
        log.info(`cycle ${cycle._id}: winner ${w.id} recorded, not shadowed: ${pending}`);
        return { status: 'done', result: { queued: false, pending }, patch: { winner: { candidateId: w.id, versionId: version ? version._id : null }, outcome: 'winner_pending' } };
      }
      if (!version) {
        version = await insertCandidate(db, {
          config, params: w.params, parentId: active._id, cycleId: cycle._id, changes: diffParams(active.params, w.params),
          evidence: evidenceOf(w, cycle.steps.validate.result), explanation: cycle.explanation,
        });
      }
      const command = await insertCommand(db, { type: 'strategy_shadow', body: { versionId: version._id }, by: 'learner' });
      return {
        status: 'done',
        result: { versionId: version._id, commandId: command.id, queued: true },
        patch: { winner: { candidateId: w.id, versionId: version._id }, outcome: 'shadow_queued' },
      };
    },
  };

  async function finish(id, status, outcome) {
    const cycle = await patchCycle(db, id, { status, finishedAt: new Date(now()), outcome });
    if (markets && markets.cycleId === id) markets = null;
    const data = { reason: 'cycle_finished', cycleId: id, detail: outcome };
    if (cycle.winner && cycle.winner.versionId) data.versionId = cycle.winner.versionId;
    await emitEvent(db, 'learning', data);
    log.info(`cycle ${id} ${status}: ${outcome}`);
    return cycle;
  }

  async function runSteps(start) {
    let cycle = start;
    for (const name of CYCLE_STEPS) {
      const done = cycle.steps && cycle.steps[name];
      // A step recorded as failed just before a crash still ends the cycle (research and explain
      // only degrade).
      if (done && done.status === 'failed' && !DEGRADE.has(name)) {
        const corrupt = typeof done.error === 'string' && done.error.startsWith('limits_corrupt:');
        return finish(cycle._id, 'failed', corrupt ? 'limits_corrupt' : 'failed');
      }
      if (done) continue;
      if (shouldStop()) {
        log.info(`cycle ${cycle._id}: stopping before ${name}; the next learner resumes it there`);
        return cycle;
      }
      await heartbeat();
      // While a stored runtime limit is corrupt the agent does not trade (its limits_corrupt pause),
      // and the learner does not measure: a replay or a trial scored with it scores garbage (stage 1
      // parked M-3). The cycle stops before the step, as failed, so it is tried again on the
      // failed-cycle schedule.
      const corrupt = await corruptLimitsNow();
      if (corrupt.length) {
        const error = `limits_corrupt: stored runtime limits not valid: ${corrupt.join(', ')}; the learner does not measure until a limits command sets them`;
        log.error(`cycle ${cycle._id}: ${name} not run: ${error}`);
        await setCycleStep(db, cycle._id, name, { status: 'failed', error, at: new Date(now()) });
        return finish(cycle._id, 'failed', 'limits_corrupt');
      }
      let out;
      try {
        out = await steps[name](cycle);
      } catch (err) {
        if (err instanceof LeaseLostError) throw err;
        const error = err && err.message ? err.message : String(err);
        log.error(`cycle ${cycle._id}: ${name} failed: ${error}`);
        await heartbeat(); // the failure is fenced like a result: a lost lease records nothing
        await setCycleStep(db, cycle._id, name, { status: 'failed', error, at: new Date(now()) });
        return finish(cycle._id, 'failed', 'failed');
      }
      // A learner that lost its lease while the step ran must not write over the new owner's cycle:
      // the heartbeat throws LeaseLostError and the result is discarded. The window left is the
      // heartbeat's own renewal and this write (two database round trips, no chain read: the
      // collect's reads are fenced on both sides); only a transaction across locks and
      // learning_cycles could close it.
      await heartbeat();
      cycle = await setCycleStep(db, cycle._id, name, { status: out.status, result: out.result ?? null, error: out.error ?? null, at: new Date(now()) }, out.patch || {});
      log.info(`cycle ${cycle._id}: ${name} ${out.status}${out.error ? ` (${out.error})` : ''}`);
    }
    return finish(cycle._id, 'finished', cycle.outcome);
  }

  // A new cycle against the version active now. onStart(cycle) runs once it is stored (the
  // learner marks the operator's learning_run commands applied with its id).
  async function runCycle({ trigger = 'schedule', onStart = null } = {}) {
    const { activeId } = strategyStateOf((await stateForLearner(db)) || {});
    const cycle = await insertCycle(db, { trigger, baselineId: activeId, startedAt: new Date(now()) });
    log.info(`cycle ${cycle._id} started (${trigger}) against ${activeId}`);
    if (onStart) await onStart(cycle);
    return runSteps(cycle);
  }

  // The unfinished cycle, resumed at its first unfinished step; one older than LEARN_EVERY_HOURS
  // is closed as abandoned instead. → the cycle as it ends (status 'running' when stopped), or
  // null when there was none.
  async function resume() {
    const cycle = await unfinishedCycle(db);
    if (!cycle) return null;
    const age = now() - new Date(cycle.startedAt).getTime();
    if (age > L.everyHours * HOUR_MS) {
      log.warn(`cycle ${cycle._id} is ${(age / HOUR_MS).toFixed(1)} h old and unfinished: abandoned`);
      return finish(cycle._id, 'abandoned', 'abandoned');
    }
    log.info(`resuming cycle ${cycle._id}`);
    return runSteps(cycle);
  }

  return { runCycle, resume };
}

module.exports = { createCycleRunner, collectHistory, loadReplayMarkets, limitsOf, LeaseLostError, scrubIds };
