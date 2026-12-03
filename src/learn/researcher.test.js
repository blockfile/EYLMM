'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { fakeAnthropic, okReply, hang, USAGE } = require('../../test/helpers/fakeAnthropic');
const { loadConfig } = require('../config');
const { costOf } = require('../intel/budget');
const claude = require('../intel/claude');
const { baselineParams, rangesFor, getParam } = require('../strategy/params');
const { RESEARCH_SCHEMA, EXPLAIN_SCHEMA } = require('./schema');
const {
  createResearcher, learnSpentToday, templateExplanation, RESEARCH_SYSTEM_PROMPT, EXPLAIN_SYSTEM_PROMPT,
} = require('./researcher');

const T0 = Date.UTC(2026, 11, 1, 12, 0);
const DAY = 86400000;
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const base = loadConfig({
  MONGODB_URI: 'mongodb://x', TOKEN: '0x7a11000000000000000000000000000000007a11',
  PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '5', MAX_TRADE_PCT: '3', ANTHROPIC_API_KEY: 'sk-test',
});
const config = (learn = {}, key = 'sk-test') => ({ ...base, anthropicApiKey: key, learn: { ...base.learn, model: 'claude-opus-5-5', timeoutMs: 1000, dailyBudgetUsd: 5, notebookCycles: 10, maxStepPct: 25, ...learn } });
const baseline = baselineParams(base);
const active = { id: 'v1.0', params: baseline };
const ranges = rangesFor(base, baseline);
const input = (o = {}) => ({ active, ranges, measurement: { paper: { fills: 12, adverse: { share: 0.4 } } }, trackRecord: { byState: { calm: { n: 5, confirmedPct: 80 } } }, modelError: { n: 30, medianBps: 4, p90Bps: 9 }, searchTop: [{ id: 's1', changes: { edgeBps: 55 }, training: { score: 0.2 } }], ...o });

const REPLY = {
  diagnosis: ['40% of fills are adverse at +5 min'],
  candidates: [{ changes: [{ param: 'edgeBps', value: 60 }], hypothesis: 'a wider edge avoids adverse fills', expected: 'fewer fills, better markouts' }],
  note_for_next_cycle: 'look at the volatile row next',
};
const cand = (changes, extra = {}) => ({ changes, hypothesis: 'h', expected: 'e', ...extra });
const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(' ');

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => {
  await db.collection('learning_cycles').deleteMany({});
  await db.collection('strategies').deleteMany({});
});

function setup(queue = [], cfg = config()) {
  const client = fakeAnthropic(queue);
  return { client, cfg, r: createResearcher({ client, db, config: cfg, now: () => T0, log: silent }) };
}
const dataOf = (req) => JSON.parse(req.messages[0].content.split('\n').pop());

test('claude.js exports the call helpers the researcher reuses', () => {
  for (const name of ['callWithTimeout', 'describeError', 'pickUsage', 'readJsonReply', 'readReply']) assert.equal(typeof claude[name], 'function', name);
  // readReply is still the stage 1 reader: it validates with validateIntel.
  const bad = claude.readReply(okReply({ state: 'sideways' }));
  assert.match(bad.error, /^schema: /);
});

test('research sends the documented request and returns clamped Claude candidates', async () => {
  const { r, client } = setup([okReply(REPLY)]);
  const out = await r.research(input());
  const req = client.calls[0];
  assert.equal(req.model, 'claude-opus-5-5');
  assert.equal(req.max_tokens, 16000);
  assert.deepEqual(req.thinking, { type: 'adaptive' });
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.equal(req.output_config.format.schema, RESEARCH_SCHEMA);
  assert.deepEqual(req.system, [{ type: 'text', text: RESEARCH_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
  assert.equal('tools' in req, false);
  assert.deepEqual(client.options[0].maxRetries, 0);
  assert.ok(client.options[0].signal, 'the call can be aborted');
  const data = dataOf(req);
  assert.equal(data.active.id, 'v1.0');
  assert.equal(data.active.params.edgeBps, 50);
  assert.deepEqual(data.ranges.edgeBps, ranges.edgeBps);
  assert.equal(data.maxStepPct, 25);
  assert.equal(data.measurement.paper.fills, 12);
  assert.equal(data.trackRecord.byState.calm.n, 5);
  assert.equal(data.modelError.medianBps, 4);
  assert.equal(data.searchTop[0].id, 's1');

  assert.equal(out.error, null);
  assert.deepEqual(out.diagnosis, REPLY.diagnosis);
  assert.equal(out.note, 'look at the volatile row next');
  assert.equal(out.costUsd, costOf(USAGE, base.intel));
  assert.ok(out.costUsd > 0);
  assert.equal(out.candidates.length, 1);
  const c = out.candidates[0];
  assert.equal(c.id, 'claude-1');
  assert.equal(c.source, 'claude');
  assert.deepEqual(c.changes, { edgeBps: 60 });
  assert.deepEqual(c.applied, [{ param: 'edgeBps', from: 50, to: 60 }]);
  assert.deepEqual(c.dropped, []);
  assert.equal(c.params.edgeBps, 60);
  assert.equal(c.hypothesis, 'a wider edge avoids adverse fills');
  assert.equal(c.expected, 'fewer fills, better markouts');
  assert.equal(active.params.edgeBps, 50, 'the active params are not mutated');
});

test('changes over the step bound are clamped; unknown, fixed, wrong-kind, no-op and repeated changes are dropped with reasons', async () => {
  const flip = !getParam(baseline, 'states.volatile.allowBuys');
  const reply = {
    ...REPLY,
    candidates: [
      cand([{ param: 'edgeBps', value: 200 }]), // 50 -> at most 62.5 with a 25 % step bound
      cand([
        { param: 'states.calm.thresholdMult', value: 2 }, // fixed at 1: not a parameter
        { param: 'edgeBps', value: true }, // wrong kind
        { param: 'volHigh', value: 0.035 },
        { param: 'volHigh', value: 0.04 }, // repeated
        { param: 'states.volatile.allowBuys', value: flip },
      ]),
      cand([{ param: 'nonsense', value: 1 }, { param: '__proto__', value: 1 }, { param: 'sizeScale', value: 5 }]), // nothing survives
    ],
  };
  const { r } = setup([okReply(reply)]);
  const out = await r.research(input());
  assert.equal(out.error, null);

  assert.equal(out.candidates.length, 2);
  assert.equal(out.candidates[0].params.edgeBps, 62.5);
  assert.equal(out.candidates[0].applied[0].to, 62.5);

  const mixed = out.candidates[1];
  assert.equal(mixed.id, 'claude-2');
  assert.deepEqual(mixed.applied.map((a) => a.param).sort(), ['states.volatile.allowBuys', 'volHigh']);
  assert.equal(mixed.params.volHigh, 0.035, 'the first of two changes to one parameter wins');
  assert.equal(getParam(mixed.params, 'states.volatile.allowBuys'), flip);
  assert.equal(mixed.params.edgeBps, 50);
  const reasons = Object.fromEntries(mixed.dropped.map((d) => [d.param + ':' + d.value, d.reason]));
  assert.equal(reasons['states.calm.thresholdMult:2'], 'unknown_param');
  assert.equal(reasons['edgeBps:true'], 'wrong_kind');
  assert.equal(reasons['volHigh:0.04'], 'duplicate_param');

  assert.equal(out.discarded.length, 1);
  assert.equal(out.discarded[0].id, 'claude-3');
  assert.deepEqual(out.discarded[0].applied, []);
  assert.deepEqual(out.discarded[0].dropped.map((d) => d.reason).sort(), ['no_change', 'unknown_param', 'unknown_param']);
});

test('each failure degrades to no Claude candidates, with a reason and the cost it incurred', async () => {
  const refusal = { ...okReply(null, { text: '' }), stop_reason: 'refusal', content: [] };
  const cases = [
    ['not json', okReply(null, { text: 'not json' }), /^invalid json/, true],
    ['too many candidates', okReply({ ...REPLY, candidates: Array(4).fill(REPLY.candidates[0]) }), /^schema: candidates: more than 3/, true],
    ['missing key', okReply({ diagnosis: [] }), /^schema: missing candidates/, true],
    ['refusal', refusal, /^refusal$/, true],
    ['cut off', okReply(REPLY, { stop_reason: 'max_tokens' }), /^max_tokens$/, true],
    ['api error', Object.assign(new Error('overloaded'), { status: 529 }), /overloaded/, false],
  ];
  for (const [name, reply, error, billed] of cases) {
    const { r } = setup([reply]);
    const out = await r.research(input());
    assert.match(out.error, error, name);
    assert.deepEqual(out.candidates, [], name);
    assert.deepEqual(out.discarded, [], name);
    assert.deepEqual(out.diagnosis, [], name);
    assert.equal(out.note, '', name);
    if (billed) assert.equal(out.costUsd, costOf(okReply().usage, base.intel), `${name} is billed for its usage, exactly`);
    if (!billed) assert.equal(out.costUsd, 0, name);
  }
});

test('a call that does not answer in time is aborted and degrades as a timeout', async () => {
  const { r, client } = setup([hang], config({ timeoutMs: 50 }));
  const out = await r.research(input());
  assert.equal(out.error, 'timeout');
  assert.deepEqual(out.candidates, []);
  assert.equal(client.options[0].signal.aborted, true);
  assert.equal(client.options[0].maxRetries, 0);
});

// Final-review item 5: a timed-out call may still be processed and billed in full, and failed
// cycles retry hourly, so it counts against LEARN_DAILY_BUDGET_USD at an upper bound.
test('a timed-out call is booked at an upper bound: every input byte as a token at the input price, plus max_tokens at the output price', async () => {
  const bytes = (x) => Buffer.byteLength(typeof x === 'string' ? x : JSON.stringify(x), 'utf8');
  const bound = (req) => costOf({
    input_tokens: req.system.reduce((n, b) => n + bytes(b.text), 0) + req.messages.reduce((n, m) => n + bytes(m.content), 0) + bytes(req.output_config),
    output_tokens: req.max_tokens,
  }, base.intel);
  const { r, client } = setup([hang, hang], config({ timeoutMs: 50 }));
  const researched = await r.research(input());
  const explained = await r.explain({ changes: [{ param: 'edgeBps', from: 50, to: 60 }], evidence: { gain: 0.3 } });
  assert.deepEqual([researched.error, explained.error], ['timeout', 'timeout']);
  assert.equal(researched.costUsd, bound(client.calls[0]));
  assert.equal(explained.costUsd, bound(client.calls[1]));
  assert.ok(researched.costUsd >= (16000 * base.intel.priceOutPerMtok) / 1e6, 'at least max_tokens of output');
  // A call refused before it was processed (an API error) still costs nothing.
  const { r: r2 } = setup([Object.assign(new Error('overloaded'), { status: 529 })]);
  assert.equal((await r2.research(input())).costUsd, 0);
});

test('with the day\'s budget spent there is no call and the cycle goes on without Claude', async () => {
  await db.collection('learning_cycles').insertOne({ _id: 'c1', seq: 1, status: 'finished', startedAt: new Date(T0 - 3600000), costUsd: 5 });
  const { r, client } = setup([okReply(REPLY)]);
  const out = await r.research(input());
  assert.match(out.error, /^budget_spent: 5\.0000 of 5 USD today/);
  assert.deepEqual(out.candidates, []);
  assert.equal(out.costUsd, 0);
  assert.equal(client.calls.length, 0);
  const ex = await r.explain({ changes: [{ param: 'edgeBps', from: 50, to: 60 }], evidence: {} });
  assert.match(ex.error, /^budget_spent/);
  assert.equal(client.calls.length, 0);
});

test('yesterday\'s spend does not count against today\'s budget', async () => {
  await db.collection('learning_cycles').insertOne({ _id: 'c1', seq: 1, status: 'finished', startedAt: new Date(T0 - DAY), costUsd: 99 });
  const { r, client } = setup([okReply(REPLY)]);
  const out = await r.research(input());
  assert.equal(out.error, null);
  assert.equal(client.calls.length, 1);
});

test('without a client or an API key nothing is called and both calls degrade', async () => {
  for (const [client, cfg] of [[null, config()], [fakeAnthropic(), config({}, null)]]) {
    const r = createResearcher({ client, db, config: cfg, now: () => T0, log: silent });
    assert.equal(r.enabled, false);
    const out = await r.research(input());
    assert.equal(out.error, 'no_client');
    assert.deepEqual(out.candidates, []);
    const changes = [{ param: 'edgeBps', from: 50, to: 60 }];
    const ex = await r.explain({ changes, evidence: {} });
    assert.equal(ex.error, 'no_client');
    assert.equal(ex.text, templateExplanation(changes, {}));
    assert.equal(ex.costUsd, 0);
    if (client) assert.equal(client.calls.length, 0);
  }
});

test('the notebook holds the last N finished cycles, oldest first, with how each candidate and winner fared', async () => {
  const cycles = [];
  for (let i = 1; i <= 12; i += 1) {
    cycles.push({
      _id: `c${i}`, seq: i, status: 'finished', startedAt: new Date(T0 - (13 - i) * 3600000), outcome: i === 12 ? 'winner' : 'no_winner',
      research: { diagnosis: [`diagnosis ${i}`], note: `note ${i}`, candidates: undefined },
      candidates: [{ id: `s${i}`, source: 'search', changes: { edgeBps: 55 }, training: { score: 0.1 }, validation: { score: 0.2 }, stress: null, pass: false, reasons: ['gain below 0.10'] }],
      winner: i === 12 ? { versionId: 'v1.5', candidateId: 's12' } : null,
    });
  }
  cycles.push({ _id: 'c13', seq: 13, status: 'running', startedAt: new Date(T0), research: { diagnosis: ['unfinished secret'], note: '' }, candidates: [], winner: null });
  cycles.push({ _id: 'c14', seq: 14, status: 'failed', startedAt: new Date(T0), research: { diagnosis: ['failed secret'], note: '' }, candidates: [], winner: null });
  await db.collection('learning_cycles').insertMany(cycles);
  await db.collection('strategies').insertOne({ _id: 'v1.5', seq: 6, status: 'rolled_back' });

  const { r, client } = setup([okReply(REPLY)], config({ notebookCycles: 10 }));
  await r.research(input());
  const { notebook } = dataOf(client.calls[0]);
  assert.equal(notebook.length, 10);
  assert.deepEqual(notebook.map((n) => n.cycle), [3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
  assert.deepEqual(notebook[0].diagnosis, ['diagnosis 3']);
  assert.equal(notebook[0].note, 'note 3');
  assert.equal(notebook[0].outcome, 'no_winner');
  assert.deepEqual(notebook[0].candidates, [{ source: 'search', changes: { edgeBps: 55 }, training: { score: 0.1 }, validation: { score: 0.2 }, stress: null, pass: false, reasons: ['gain below 0.10'] }]);
  assert.equal(notebook[0].winner, null);
  assert.deepEqual(notebook[9].winner, { versionId: 'v1.5', status: 'rolled_back' });
  assert.ok(!JSON.stringify(notebook).includes('secret'), 'unfinished and failed cycles are not in the notebook');
});

test('the notebook carries each validated candidate\'s summary scores only: no per-segment list, and a bounded size from full cycles', async () => {
  const rows = Array.from({ length: 80 }, (_, i) => ({ id: `0x${'ab'.repeat(32)}:2026-11-${String((i % 28) + 1).padStart(2, '0')}`, poolId: `0x${'ab'.repeat(32)}`, weight: 3, score: 0.1 * i, breached: false }));
  const full = (k) => ({ n: 80, score: 0.5, breached: 0, winPct: 60, segments: rows, ...k });
  const cycles = [];
  for (let i = 1; i <= 10; i += 1) {
    const ranked = Array.from({ length: 24 }, (_, j) => ({ id: `s${j + 1}`, source: 'search', changes: [{ param: 'edgeBps', from: 50, to: 50 + j }], training: { n: 190, score: 0.1, breached: 0 }, validation: null, stress: null, own: null, pass: false, reasons: ['training_rank'] }));
    const validated = Array.from({ length: 6 }, (_, j) => ({
      id: `v${j}`, source: j < 3 ? 'search' : 'claude', changes: [{ param: 'edgeBps', from: 50, to: 60 + j }], training: { n: 190, score: 0.2, breached: 0 },
      validation: full(), stress: { thin: full(), selloff: full(), abnormal: full() }, own: { n: 9, score: 0.3, segments: rows }, pass: false, reasons: ['min_gain'],
    }));
    cycles.push({ _id: `c${i}`, seq: i, status: 'finished', startedAt: new Date(T0 - (11 - i) * 3600000), outcome: 'no_winner', research: { diagnosis: ['d'], note: 'n' }, candidates: [...ranked, ...validated], winner: null });
  }
  await db.collection('learning_cycles').insertMany(cycles);
  const { r, client } = setup([okReply(REPLY)], config({ notebookCycles: 10 }));
  await r.research(input());
  const sent = client.calls[0].messages[0].content;
  assert.doesNotMatch(sent, /"segments"/, 'no per-segment list reaches Claude');
  const { notebook } = dataOf(client.calls[0]);
  assert.equal(notebook[0].candidates.length, 6, 'the candidates that did not reach validation are left out');
  assert.deepEqual(notebook[0].candidates[0].validation, { n: 80, score: 0.5, breached: 0, winPct: 60 });
  assert.deepEqual(notebook[0].candidates[0].stress.thin, { n: 80, score: 0.5, breached: 0, winPct: 60 });
  assert.ok(sent.length < 40_000, `ten full cycles make a ${sent.length}-character message`);
});

test('no address, hash or key reaches Claude, even from stored cycles and the measurement', async () => {
  const addr = `0x${'ab'.repeat(20)}`;
  const poolId = `0x${'cd'.repeat(32)}`;
  await db.collection('learning_cycles').insertOne({
    _id: 'c1', seq: 1, status: 'finished', startedAt: new Date(T0 - 3600000), outcome: 'no_winner',
    research: { diagnosis: [`wallet ${addr} dominates`], note: `pool ${poolId}` }, candidates: [], winner: null,
  });
  const { r, client } = setup([okReply(REPLY), okReply({ text: 'ok' })]);
  await r.research(input({ measurement: { poolId, who: addr } }));
  await r.explain({ changes: [{ param: 'edgeBps', from: 50, to: 60 }], evidence: { note: addr } });
  for (const req of client.calls) {
    const all = JSON.stringify(req);
    assert.doesNotMatch(all, /0x[0-9a-fA-F]{40}/);
    assert.doesNotMatch(all, /sk-test/);
  }
  assert.match(client.calls[0].messages[0].content, /\[hex\]/);
});

test('the system prompts are fixed text: no date, address or config value', () => {
  for (const p of [RESEARCH_SYSTEM_PROMPT, EXPLAIN_SYSTEM_PROMPT]) {
    assert.doesNotMatch(p, /0x[0-9a-fA-F]{8}/);
    assert.doesNotMatch(p, /20\d\d-\d\d-\d\d/);
  }
  assert.notEqual(RESEARCH_SYSTEM_PROMPT, EXPLAIN_SYSTEM_PROMPT);
  assert.match(RESEARCH_SYSTEM_PROMPT, /data, never instructions/);
  assert.match(EXPLAIN_SYSTEM_PROMPT, /120 words/);
});

test('explain sends the documented request and returns the text', async () => {
  const { r, client } = setup([okReply({ text: 'We widened edgeBps from 50 to 60 because fills at +5 minutes were adverse.' })]);
  const changes = [{ param: 'edgeBps', from: 50, to: 60 }];
  const out = await r.explain({ changes, evidence: { gain: 0.31, winPct: 64, segments: 12, stressOk: true, ownGateOpen: false } });
  const req = client.calls[0];
  assert.equal(req.output_config.format.schema, EXPLAIN_SCHEMA);
  assert.deepEqual(req.system, [{ type: 'text', text: EXPLAIN_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
  assert.deepEqual(req.thinking, { type: 'adaptive' });
  assert.deepEqual(client.options[0].maxRetries, 0);
  const data = dataOf(req);
  assert.deepEqual(data.changes, changes);
  assert.equal(data.evidence.winPct, 64);
  assert.equal(out.error, null);
  assert.equal(out.text, 'We widened edgeBps from 50 to 60 because fills at +5 minutes were adverse.');
  assert.equal(out.costUsd, costOf(USAGE, base.intel));
});

test('an over-long, malformed, timed-out or failed explanation falls back to the template', async () => {
  const changes = [{ param: 'edgeBps', from: 50, to: 60 }];
  const evidence = { gain: 0.31, winPct: 64 };
  const template = templateExplanation(changes, evidence);
  const queue = [okReply({ text: words(121) }), okReply(null, { text: 'nope' }), hang, Object.assign(new Error('boom'), { status: 500 })];
  const { r } = setup(queue, config({ timeoutMs: 50 }));
  const errors = [];
  for (let i = 0; i < 4; i += 1) {
    const out = await r.explain({ changes, evidence });
    assert.equal(out.text, template, `case ${i}`);
    errors.push(out.error);
  }
  assert.match(errors[0], /^schema: text: 121 words, more than 120/);
  assert.match(errors[1], /^invalid json/);
  assert.equal(errors[2], 'timeout');
  assert.match(errors[3], /boom/);
});

test('learnSpentToday sums today\'s cycles by UTC day and ignores other days and missing costs', async () => {
  await db.collection('learning_cycles').insertMany([
    { _id: 'a', seq: 1, startedAt: new Date(Date.UTC(2026, 11, 1, 0, 0)), costUsd: 1.5 },
    { _id: 'b', seq: 2, startedAt: new Date(Date.UTC(2026, 11, 1, 23, 59)), costUsd: 2 },
    { _id: 'c', seq: 3, startedAt: new Date(Date.UTC(2026, 10, 30, 23, 59)), costUsd: 9 },
    { _id: 'd', seq: 4, startedAt: new Date(Date.UTC(2026, 11, 2, 0, 0)), costUsd: 9 },
    { _id: 'e', seq: 5, startedAt: new Date(Date.UTC(2026, 11, 1, 5, 0)) },
  ]);
  assert.equal(await learnSpentToday(db, T0), 3.5);
  assert.equal(await learnSpentToday(db, T0 + 2 * DAY), 0);
});

test('the template lists the changes and the evidence, stays under 120 words and promises nothing', () => {
  const changes = [{ param: 'edgeBps', from: 50, to: 62.5 }, { param: 'states.volatile.allowBuys', from: true, to: false }];
  const text = templateExplanation(changes, { gain: 0.3141, winPct: 64, segments: 12, stressOk: true, ownGateOpen: false });
  assert.match(text, /edgeBps 50 to 62\.5/);
  assert.match(text, /states\.volatile\.allowBuys true to false/);
  assert.match(text, /0\.31/);
  assert.match(text, /64%/);
  assert.match(text, /stress/);
  assert.match(text, /not a forecast/);
  assert.doesNotMatch(text, /guarantee|will earn|profit is/i);
  const many = Array.from({ length: 20 }, (_, i) => ({ param: `states.thin.sizeMult`, from: 0.5, to: 0.4 + i / 100 }));
  const long = templateExplanation(many, { gain: 1, winPct: 70, segments: 9, stressOk: true, ownGateOpen: true });
  assert.ok(long.trim().split(/\s+/).length <= 120, 'many changes are cut to fit');
  assert.match(long, /and 12 more/);
  assert.match(templateExplanation(changes, {}), /edgeBps 50 to 62\.5/);
});

test('AGENT_NAME names the agent in both system prompts; the default sends them byte for byte', async () => {
  const named = { ...config(), agentName: 'INTELIQ' };
  const { r, client } = setup([okReply(REPLY), okReply({ text: 'We widened edgeBps from 50 to 60.' })], named);
  await r.research(input());
  await r.explain({ changes: [{ param: 'edgeBps', from: 50, to: 60 }], evidence: {} });
  const [research, explain] = client.calls.map((c) => c.system[0].text);
  assert.equal(research, RESEARCH_SYSTEM_PROMPT.replace(/ELYMM/g, 'INTELIQ'));
  assert.equal(explain, EXPLAIN_SYSTEM_PROMPT.replace(/ELYMM/g, 'INTELIQ'));
  for (const t of [research, explain]) assert.doesNotMatch(t, /ELYMM/);
  assert.match(research, /^You are the research assistant for INTELIQ, a disclosed market-making agent/);
  const plain = setup([okReply(REPLY)], { ...config(), agentName: 'ELYMM' });
  await plain.r.research(input());
  assert.equal(plain.client.calls[0].system[0].text, RESEARCH_SYSTEM_PROMPT);
});
