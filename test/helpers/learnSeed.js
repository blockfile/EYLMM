'use strict';
// What the agent and the learner leave behind, for the learning API tests: versions through the real repository functions
// (Task 2), cycles in the shape src/learn/cycle.js stores them (Task 14), paper trades with the learner's measures (Task 8).
// Call it after seedApi, which creates `state`, the paper trade and the decisions.
//   versions: v1.0 retired (baseline), v1.1 active (learned, cycle c2, with the winner's evidence), v1.2 proposed,
//             v1.3 rejected (its reason has a URL)
//   cycles:   c1 finished (no_winner), c2 finished (shadow_queued, winner v1.1, Claude's research), c3 running (collect done)
//   state:    strategy { activeId: 'v1.1', shadowId: null, probation: null }, switches.learning false
//   paper rows for performance: 2 filled trades (markouts and cost), outcomes paper_filled 2, wait 1, blocked 1 (price_impact)
const { patchState } = require('../../src/db/state');
const { insertDecision } = require('../../src/db/decisions');
const { insertTrade } = require('../../src/db/trades');
const { ensureBaseline, insertCandidate, setVersionStatus, getVersion } = require('../../src/strategy/versions');
const { withParam, diffParams } = require('../../src/strategy/params');
const { NOW, STRANGER, PROPOSAL, EFFECTIVE, BLOCK, BLOCK_TIME, POOL_ID } = require('./apiSeed');

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const at = (msAgo) => new Date(NOW - msAgo);
const STATE_STRATEGY = { activeId: 'v1.1', shadowId: null, shadowStartedAt: null, probation: null };
const POOL = POOL_ID.toLowerCase();

async function child(db, config, parentId, edits, extra) {
  const parent = await getVersion(db, parentId);
  let params = parent.params;
  for (const [name, value] of Object.entries(edits)) params = withParam(params, name, value);
  return insertCandidate(db, { config, params, parentId, changes: diffParams(parent.params, params), ...extra });
}

// Per-day replay rows, as Task 12's evaluate gives them and Task 14 keeps them on the winner's evidence.
const rows = (scores) => scores.map((score, i) => ({ id: `${POOL}:2026-11-${String(20 + i).padStart(2, '0')}`, poolId: POOL, weight: 3, score, breached: false }));
const summary = (n, score, extra = {}) => ({ n, score, breached: 0, ...extra });
const STRESS = { thin: summary(30, 0.21), selloff: summary(30, 0.14), abnormal: summary(30, 0.19) };
const WINNER_EVIDENCE = {
  replay: {
    training: summary(120, 0.42), validation: { ...summary(2, 0.35, { winPct: 100 }), segments: rows([0.4, 0.3]) }, baseline: { ...summary(2, 0.12), segments: rows([0.1, 0.14]) },
    ownGateOpen: false,
  },
  stress: { candidate: STRESS, baseline: { thin: summary(30, 0.05), selloff: summary(30, 0.02), abnormal: summary(30, 0.04) } },
  own: null,
  shadow: {
    mode: 'paper', from: at(3 * DAY), to: at(2 * DAY), points: 17280, noTrades: false, pass: true, agentTrial: { returnPct: 0.4, maxDrawdownPct: 0.8, inventoryDevPct: 3.1, breaches: [] },
    shadow: { returnPct: 0.4, maxDrawdownPct: 0.8, inventoryDevPct: 3.1, breached: false, score: 0.9, fills: 14 },
    main: { returnPct: 0.3, maxDrawdownPct: 0.9, inventoryDevPct: 2.2, breached: false, score: 0.8, fills: 12 },
  },
};

// The learner's step results (src/learn/cycle.js), one per step.
const STEP_RESULTS = {
  collect: {
    toBlock: BLOCK - 1000, nowSec: BLOCK_TIME - DAY / 1000, fromSec: BLOCK_TIME - 31 * DAY / 1000, antiSnipeUntilSec: 0, antiSnipe: { [POOL]: 0 },
    launches: { added: 3, cursor: BLOCK - 1000 }, corpus: 8, corpusTokens: 8, corpusSwaps: 120000,
    corpusGaps: [{ token: STRANGER, poolId: POOL, fromBlock: 1, toBlock: 2, reason: 'rpc failed at https://leak.example/k' }],
    ownSwaps: 40, ownFilled: 40, pruned: 0, gaps: [],
  },
  measure: { fills: { paper: 14, live: 0, shadow: 0 } },
  search: {
    segments: { tokens: 8, own: 2, training: 120, validation: 30, skipped: [], dropped: [] }, baseline: summary(120, 0.12), top: ['s7', 's3', 's12'],
  },
  research: { candidates: 1, dropped: 1 },
  validate: {
    evaluated: 4, ownGateOpen: false, modelErrorRefused: false, winner: 's7',
    baseline: { validation: summary(30, 0.12), stress: { thin: summary(30, 0.05), selloff: summary(30, 0.02), abnormal: summary(30, 0.04) }, own: null },
    validationRows: { baseline: rows([0.1, 0.14]), s7: rows([0.4, 0.3]), 'claude-1': rows([0.2, 0.2]) },
  },
  explain: { source: 'claude' },
  shadow: { versionId: 'v1.1', commandId: 7, queued: true },
};
function doneSteps(startedAgoMs, names = Object.keys(STEP_RESULTS)) {
  const out = {};
  names.forEach((name, i) => { out[name] = { status: 'done', at: at(startedAgoMs - (i + 1) * 60_000), result: STEP_RESULTS[name], error: null }; });
  return out;
}

const NOTHING = { fills: 0, markouts: { m1: null, m5: null, m30: null }, adverse: { share: null, meanM5: null, byState: {} }, costBps: null, pnlByState: {}, outcomes: {}, blockedBy: {} };
const MEASUREMENT = {
  paper: {
    fills: 14, markouts: { m1: 1.2, m5: 0.4, m30: -0.3 }, adverse: { share: 0.43, meanM5: 0.4, byState: { calm: { n: 9, share: 0.4, meanM5: 0.5 } } }, costBps: 4.1,
    pnlByState: { calm: { buy: { n: 8, volumeQuote: 331.1, edgeQuote: -0.14, m30Quote: -0.02 }, sell: { n: 6, volumeQuote: 240.2, edgeQuote: -0.09, m30Quote: 0.05 } } },
    outcomes: { paper_filled: 14, wait: 4210, blocked: 36 }, blockedBy: { price_impact: 20, min_trade_gap: 16 },
  },
  live: NOTHING,
  shadow: NOTHING,
};
const TRACK_RECORD = {
  byState: { calm: { n: 31, confirmedPct: 80.6, meanVol: 0.0041, meanChangePct: -0.12, pnlQuote: 0.31 }, volatile: { n: 4, confirmedPct: 50, meanVol: 0.021, meanChangePct: -1.4, pnlQuote: -0.05 } },
  from: NOW - 7 * DAY, to: NOW - 3 * HOUR,
};
const MODEL_ERROR = { n: 20, medianBps: 3.1, p90Bps: 9.8, refused: false };

async function seedLearning(db, config) {
  await ensureBaseline(db, config);
  await child(db, config, 'v1.0', { edgeBps: 80 }, {
    cycleId: 'c2', evidence: WINNER_EVIDENCE,
    explanation: 'The edge was too tight: fills right after a buy lost money. A wider edge waits for a bigger gap.',
  });
  await child(db, config, 'v1.1', { 'states.volatile.sizeMult': 0.3, 'states.thin.allowBuys': false }, {
    cycleId: 'c4', evidence: { replay: { training: summary(24, 0.3), validation: summary(30, 0.2, { winPct: 58 }) }, stress: null, own: null, shadow: null },
    explanation: 'Smaller trades in volatile markets, no buys in thin ones.',
  });
  await child(db, config, 'v1.1', { refHalflifeMin: 20 }, { cycleId: 'c4', evidence: {}, explanation: null });
  await setVersionStatus(db, 'v1.0', 'retired', { at: at(2 * DAY) });
  await setVersionStatus(db, 'v1.1', 'active', { at: at(2 * DAY) });
  await setVersionStatus(db, 'v1.2', 'proposed', { at: at(HOUR) });
  await setVersionStatus(db, 'v1.3', 'rejected', { reason: 'the shadow lost to the paper row, see https://leak.example/report', at: at(HOUR) });
  await patchState(db, { strategy: { ...STATE_STRATEGY }, 'switches.learning': false });

  const cycles = db.collection('learning_cycles');
  await cycles.insertMany([
    {
      _id: 'c1', seq: 1, trigger: 'schedule', startedAt: at(3 * DAY), finishedAt: at(3 * DAY - 20 * 60_000), status: 'finished', baselineId: 'v1.0',
      steps: { ...doneSteps(3 * DAY, ['collect', 'measure', 'search', 'research', 'validate']), explain: { status: 'skipped', at: at(3 * DAY - 6 * 60_000), result: { reason: 'no winner' }, error: null }, shadow: { status: 'skipped', at: at(3 * DAY - 7 * 60_000), result: { reason: 'no_winner' }, error: null } },
      measurement: MEASUREMENT, trackRecord: TRACK_RECORD, modelError: MODEL_ERROR,
      candidates: [], research: null, winner: null, explanation: null, costUsd: 0, outcome: 'no_winner',
    },
    {
      _id: 'c2', seq: 2, trigger: 'operator', startedAt: at(DAY), finishedAt: at(DAY - 25 * 60_000), status: 'finished', baselineId: 'v1.0',
      steps: doneSteps(DAY), measurement: MEASUREMENT, trackRecord: TRACK_RECORD, modelError: MODEL_ERROR,
      candidates: [
        {
          id: 's7', source: 'search', changes: [{ param: 'edgeBps', from: 50, to: 62.5 }], params: { edgeBps: 62.5 }, dropped: [],
          training: summary(120, 0.42), validation: summary(30, 0.35, { winPct: 62 }), stress: STRESS, own: null, pass: true, reasons: [],
        },
        {
          id: 'claude-1', source: 'claude', changes: [{ param: 'states.thin.allowBuys', from: true, to: false }], params: { edgeBps: 50 },
          dropped: [{ param: 'edgeBps', value: 900, reason: 'duplicate_param' }],
          hypothesis: 'Buys in thin books lose to adverse flow.', expected: 'a lower cost',
          training: summary(120, 0.3), validation: summary(30, 0.2, { winPct: 40 }), stress: { ...STRESS, thin: summary(30, -0.3) }, own: null, pass: false,
          reasons: [`stress_thin_score: a wallet ${STRANGER} and https://leak.example/k`],
        },
      ],
      research: {
        diagnosis: [`Fills after a buy lose in the next 5 minutes; a wallet ${STRANGER} sells into them, see https://leak.example/k.`, 'The calm state made 0.31 in 31 reads.'],
        hypotheses: [{
          id: 'claude-1', hypothesis: 'Buys in thin books lose to adverse flow.', expected: 'a lower cost',
          applied: [{ param: 'states.thin.allowBuys', from: true, to: false }], dropped: [{ param: 'edgeBps', value: 900, reason: 'duplicate_param' }],
        }],
        note: 'Watch the thin state next time.', error: null, costUsd: 0.21,
      },
      winner: { versionId: 'v1.1', candidateId: 's7' },
      explanation: `The edge was too tight. A wider one waits for a bigger gap, as the ${STRANGER} flow shows.`, costUsd: 0.21, outcome: 'shadow_queued',
    },
    {
      _id: 'c3', seq: 3, trigger: 'schedule', startedAt: at(5 * 60_000), finishedAt: null, status: 'running', baselineId: 'v1.1',
      steps: doneSteps(5 * 60_000, ['collect']), measurement: null, trackRecord: null, modelError: null, candidates: [], research: null,
      winner: null, explanation: null, costUsd: 0, outcome: null,
    },
  ]);

  // Performance rows (paper). The stage 1 seed has one filled paper trade, one filled and one wait decision already.
  await db.collection('trades').updateOne({ mode: 'paper' }, { $set: { markouts: { m1: 2, m5: -4, m30: 6 }, costBps: 3, versionId: 'v1.1' } });
  const d2 = await insertDecision(db, {
    at: at(60_000), mode: 'paper', versionId: 'v1.1', blockNumber: BLOCK - 60, mid: 0.001, ref: 0.001, effective: EFFECTIVE, proposal: PROPOSAL, checks: [],
    outcome: 'paper_filled', tradeId: null, error: null,
  });
  const t2 = await insertTrade(db, {
    mode: 'paper', versionId: 'v1.1', decisionId: d2.id, side: 'sell', status: 'filled', blockNumber: BLOCK - 60, blockTime: BLOCK_TIME - 60, at: at(60_000),
    amountInRaw: '1000000000000000000000', amountOutRaw: '1000000000000000000', quoteRaw: '1000000000000000000', tokenRaw: '1000000000000000000000', price: 0.001,
    expectedOutRaw: '1000000000000000000', minOutRaw: '990000000000000000', slippageBps: 0, impactBps: 0.1, feeRaw: '1', gasWei: '0', txHash: null,
    markouts: { m1: 4, m5: 2, m30: 2 }, costBps: 5,
  });
  await db.collection('decisions').updateOne({ id: d2.id }, { $set: { tradeId: t2.id } });
  await insertDecision(db, {
    at: at(40_000), mode: 'paper', versionId: 'v1.1', blockNumber: BLOCK - 40, mid: 0.001, ref: 0.001, effective: EFFECTIVE, proposal: PROPOSAL,
    checks: [{ ok: false, code: 'price_impact', detail: 'too big' }], outcome: 'blocked', tradeId: null, error: null,
  });
  // A shadow decision and trade: the lists leave them out unless asked for (?mode=shadow).
  const d3 = await insertDecision(db, {
    at: at(30_000), mode: 'shadow', versionId: 'v1.2', blockNumber: BLOCK - 30, mid: 0.001, ref: 0.001, effective: EFFECTIVE, proposal: PROPOSAL, checks: [],
    outcome: 'shadow_filled', tradeId: null, error: null,
  });
  const t3 = await insertTrade(db, {
    mode: 'shadow', versionId: 'v1.2', decisionId: d3.id, side: 'buy', status: 'filled', blockNumber: BLOCK - 30, blockTime: BLOCK_TIME - 30, at: at(30_000),
    amountInRaw: '1000000000000000000', amountOutRaw: '1000000000000000000000', quoteRaw: '1000000000000000000', tokenRaw: '1000000000000000000000', price: 0.001,
    expectedOutRaw: '1000000000000000000000', minOutRaw: '990000000000000000000', slippageBps: 0, impactBps: 0.1, feeRaw: '1', gasWei: '0', txHash: null,
  });
  await db.collection('decisions').updateOne({ id: d3.id }, { $set: { tradeId: t3.id } });
}

module.exports = { seedLearning, STATE_STRATEGY, STEP_RESULTS, WINNER_EVIDENCE };
