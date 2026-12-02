'use strict';
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { startMongo } = require('../../test/helpers/mongo');
const { fakeAnthropic, okReply, hang, CALM_READ, USAGE } = require('../../test/helpers/fakeAnthropic');
const { fakeClock } = require('../../test/helpers/clock');
const { createIntel, buildRequest, SYSTEM_PROMPT } = require('./claude');
const { buildSummary } = require('./summary');
const { INTEL_SCHEMA } = require('./schema');
const { costOf, spentToday, timeoutCostUsd } = require('./budget');

const INTEL = { model: 'claude-opus-5-5', everyMin: 10, minGapSec: 120, minConfidence: 0.5, timeoutMs: 1000, dailyBudgetUsd: 10, priceInPerMtok: 4, priceOutPerMtok: 20, volHigh: 0.03, thinImpactBps: 100, trendPct: 10 };
const T0 = Date.UTC(2026, 11, 1, 12, 0);
const silent = { debug() {}, info() {}, warn() {}, error() {} };
const config = (intel = {}, key = 'sk-test') => ({ anthropicApiKey: key, intel: { ...INTEL, ...intel } });
const args = (o = {}) => ({ trigger: 'schedule', summaryInput: { market: { mid: 0.001 }, swaps: [] }, rulesState: 'calm', nowMs: T0, ...o });

let mongo;
let db;
before(async () => {
  mongo = await startMongo();
  db = mongo.db;
});
after(async () => { await mongo.stop(); });
beforeEach(async () => {
  await db.collection('intel').deleteMany({});
  await db.collection('events').deleteMany({});
});

const intelEvents = () => db.collection('events').find({ type: 'intel' }).toArray();
function setup(queue = [], intel = {}) {
  const client = fakeAnthropic(queue);
  const clock = fakeClock(T0);
  return { client, clock, intel: createIntel({ client, db, config: config(intel), now: clock.now, log: silent }) };
}
function mustRead(intel, a) {
  const p = intel.maybeRead(a);
  assert.ok(p, `expected a read for ${a.trigger} at ${a.nowMs}`);
  return p;
}

test('the real SDK exports the client class and the error classes claude.js relies on', () => {
  const sdk = require('@anthropic-ai/sdk');
  const Anthropic = sdk.default || sdk;
  assert.equal(typeof Anthropic, 'function');
  // agent.js builds the client as new (require('@anthropic-ai/sdk'))({ apiKey }); no network at construction.
  const client = new sdk({ apiKey: 'sk-test-not-used' });
  assert.equal(typeof client.messages.create, 'function');
  assert.equal(typeof Anthropic.APIError, 'function');
  assert.equal(typeof Anthropic.APIConnectionError, 'function');
  assert.ok(Anthropic.APIConnectionError.prototype instanceof Anthropic.APIError, 'APIConnectionError subclasses APIError, so it is checked first');
  assert.equal(new Anthropic.APIError(529, {}, 'overloaded', new Headers()).status, 529);
});

test('without an API key createIntel is a stub that never reads', () => {
  const client = fakeAnthropic();
  const svc = createIntel({ client, db, config: config({}, null), now: () => T0, log: silent });
  assert.equal(svc.enabled, false);
  assert.equal(svc.maybeRead(args({ trigger: 'operator' })), null);
  assert.equal(svc.inFlight(), false);
  assert.equal(client.calls.length, 0);
});

test('a read sends the documented request and records the parsed reply', async () => {
  const clock = fakeClock(T0);
  const client = fakeAnthropic([() => { clock.advance(250); return okReply(); }]);
  const svc = createIntel({ client, db, config: config(), now: clock.now, log: silent });
  const doc = await mustRead(svc, args());
  const req = client.calls[0];
  assert.equal(req.model, 'claude-opus-5-5');
  assert.equal(req.max_tokens, 16000);
  assert.deepEqual(req.thinking, { type: 'adaptive' });
  assert.equal(req.output_config.format.type, 'json_schema');
  assert.equal(req.output_config.format.schema, INTEL_SCHEMA);
  assert.deepEqual(req.system, [{ type: 'text', text: SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } }]);
  assert.equal('tool_choice' in req, false);
  assert.equal('tools' in req, false);
  assert.equal(req.messages.length, 1);
  assert.equal(req.messages[0].role, 'user');
  assert.match(req.messages[0].content, /Rules classifier state: calm/);
  assert.match(req.messages[0].content, /"mid":0\.001/);
  assert.deepEqual(doc.parsed, CALM_READ);
  assert.equal(doc.error, null);
  assert.equal(doc.trigger, 'schedule');
  assert.equal(doc.model, 'claude-opus-5-5');
  assert.equal(doc.latencyMs, 250);
  assert.deepEqual(doc.usage, USAGE);
  assert.equal(doc.costUsd, costOf(USAGE, INTEL));
  assert.equal(doc.at.getTime(), T0);
  assert.deepEqual(doc.input, { rulesState: 'calm', summary: args().summaryInput });
  assert.deepEqual((await db.collection('intel').findOne({ id: doc.id })).parsed, CALM_READ);
  const [ev] = await intelEvents();
  assert.equal(ev.data.id, doc.id);
  assert.equal(ev.data.state, 'calm');
});

test('a schema-invalid or non-JSON reply is recorded as an error with parsed null', async () => {
  const bad = { ...CALM_READ, state: 'sideways' };
  const { intel } = setup([okReply(bad), okReply(null, { text: 'not json' })]);
  const a = await mustRead(intel, args({ trigger: 'operator' }));
  assert.match(a.error, /^schema: state/);
  assert.equal(a.parsed, null);
  assert.equal(a.output, JSON.stringify(bad));
  assert.ok(a.costUsd > 0, 'a bad reply is still billed and counted');
  const b = await mustRead(intel, args({ trigger: 'operator' }));
  assert.match(b.error, /^invalid json/);
});

test('a reply whose reasons or risk_flags are not arrays of strings is rejected and never stored as parsed', async () => {
  const { intel } = setup([
    okReply({ ...CALM_READ, reasons: 'quiet market' }),
    okReply({ ...CALM_READ, risk_flags: [1, 2] }),
  ]);
  const a = await mustRead(intel, args({ trigger: 'operator' }));
  assert.match(a.error, /^schema: reasons: not an array of strings/);
  assert.equal(a.parsed, null);
  const b = await mustRead(intel, args({ trigger: 'operator' }));
  assert.match(b.error, /^schema: risk_flags: not an array of strings/);
  assert.equal(b.parsed, null);
});

test('an API error is recorded and the read still resolves', async () => {
  const { intel, client } = setup([Object.assign(new Error('overloaded'), { status: 529 })]);
  const doc = await mustRead(intel, args());
  assert.equal(client.calls.length, 1);
  assert.match(doc.error, /overloaded/);
  assert.equal(doc.parsed, null);
  assert.equal(doc.usage, null);
  assert.equal(doc.costUsd, 0);
});

test('no reply within INTEL_TIMEOUT_MS is recorded as a timeout', async () => {
  const { intel } = setup([hang], { timeoutMs: 30 });
  const doc = await mustRead(intel, args());
  assert.equal(doc.error, 'timeout');
  assert.equal(doc.parsed, null);
  assert.equal(intel.inFlight(), false);
});

test('a timed-out read books the upper-bound cost, the same formula as the learner, against the daily budget', async () => {
  const a = args({ trigger: 'operator' });
  const { intel } = setup([hang, okReply()], { timeoutMs: 30, dailyBudgetUsd: 0.2 });
  const doc = await mustRead(intel, a);
  assert.equal(doc.error, 'timeout');
  const expected = timeoutCostUsd(buildRequest(config(), a), INTEL);
  assert.ok(expected > 0.3, 'max_tokens at the output price dominates');
  assert.equal(doc.costUsd, expected);
  assert.equal(await spentToday(db, T0), expected);
  const next = await mustRead(intel, args({ trigger: 'operator', nowMs: T0 + 1000 }));
  assert.match(next.error, /^budget_spent/);
});

test('a refusal and an HTTP error book what they did before', async () => {
  const { intel } = setup([Object.assign(new Error('overloaded'), { status: 529 }), okReply(CALM_READ, { stop_reason: 'refusal' })]);
  const err = await mustRead(intel, args({ trigger: 'operator' }));
  assert.equal(err.costUsd, 0);
  const refusal = await mustRead(intel, args({ trigger: 'operator', nowMs: T0 + 1000 }));
  assert.equal(refusal.error, 'refusal');
  assert.equal(refusal.costUsd, costOf(USAGE, INTEL));
});

test('the spend is booked even when the intel insert throws', async () => {
  let failInsert = true;
  const flaky = new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') {
        return (name) => {
          const c = target.collection(name);
          if (name !== 'intel') return c;
          return new Proxy(c, {
            get(t, p) {
              if (p === 'insertOne' && failInsert) return async () => { throw new Error('db down'); };
              const v = Reflect.get(t, p, t);
              return typeof v === 'function' ? v.bind(t) : v;
            },
          });
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const client = fakeAnthropic([hang, okReply()]);
  const intel = createIntel({ client, db: flaky, config: config({ timeoutMs: 30, dailyBudgetUsd: 0.2 }), now: fakeClock(T0).now, log: silent });
  assert.equal(await intel.maybeRead(args({ trigger: 'operator' })), null, 'the failed record resolves null');
  assert.equal(await db.collection('intel').countDocuments(), 0);
  failInsert = false;
  const next = await mustRead(intel, args({ trigger: 'operator', nowMs: T0 + 1000 }));
  assert.match(next.error, /^budget_spent/);
  assert.equal(client.calls.length, 1, 'the second read never reached the API');
});

test('a refusal is recorded as an error', async () => {
  const { intel } = setup([okReply(CALM_READ, { stop_reason: 'refusal' })]);
  assert.equal((await mustRead(intel, args())).error, 'refusal');
});

test("once today's spend reaches the budget, reads stop without calling the API, and resume after 00:00 UTC", async () => {
  const { intel, client } = setup([], { dailyBudgetUsd: 0.01 });
  const first = await mustRead(intel, args({ trigger: 'operator' }));
  assert.ok(first.costUsd >= 0.01);
  const second = await mustRead(intel, args({ trigger: 'operator', nowMs: T0 + 60000 }));
  assert.match(second.error, /^budget_spent/);
  assert.equal(client.calls.length, 1);
  const tomorrow = await mustRead(intel, args({ trigger: 'operator', nowMs: Date.UTC(2026, 11, 2, 0, 0, 1) }));
  assert.equal(tomorrow.error, null);
  assert.equal(client.calls.length, 2);
});

test('only one read is in flight at a time', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const { intel, client } = setup([() => gate.then(() => okReply())]);
  const p = mustRead(intel, args());
  assert.equal(intel.inFlight(), true);
  assert.equal(intel.maybeRead(args({ trigger: 'operator' })), null);
  release();
  await p;
  assert.equal(intel.inFlight(), false);
  assert.equal(client.calls.length, 1);
});

test('schedule waits everyMin, an anomaly waits minGapSec, the operator never waits', async () => {
  const { intel, client } = setup();
  await mustRead(intel, args({ nowMs: T0 }));
  assert.equal(intel.maybeRead(args({ nowMs: T0 + 599_999 })), null);
  assert.equal(intel.maybeRead(args({ trigger: 'anomaly', nowMs: T0 + 119_999 })), null);
  await mustRead(intel, args({ trigger: 'anomaly', nowMs: T0 + 120_000 }));
  assert.equal(intel.maybeRead(args({ nowMs: T0 + 719_999 })), null, 'the anomaly read reset the schedule');
  await mustRead(intel, args({ nowMs: T0 + 720_000 }));
  await mustRead(intel, args({ trigger: 'operator', nowMs: T0 + 720_001 }));
  assert.equal(intel.maybeRead(args({ trigger: 'restart' })), null, 'an unknown trigger never reads');
  assert.equal(client.calls.length, 4);
});

test('every attempt is recorded in intel and emits an intel event', async () => {
  const { intel } = setup([
    Object.assign(new Error('bad gateway'), { status: 502 }),
    hang,
    okReply({ ...CALM_READ, confidence: 2 }),
    okReply(),
  ], { timeoutMs: 30, dailyBudgetUsd: 0.37 }); // the timeout books about 0.347, each answered read 0.0168
  const errors = [];
  for (let i = 0; i < 5; i += 1) errors.push((await mustRead(intel, args({ trigger: 'operator', nowMs: T0 + i }))).error);
  assert.match(errors[0], /bad gateway/);
  assert.equal(errors[1], 'timeout');
  assert.match(errors[2], /^schema: confidence/);
  assert.equal(errors[3], null);
  assert.match(errors[4], /^budget_spent/);
  assert.equal(await db.collection('intel').countDocuments(), 5);
  assert.equal((await intelEvents()).length, 5);
});

test('after a restart, a recent read in the db holds back the first scheduled read', async () => {
  await db.collection('intel').insertOne({ id: 999, at: new Date(T0 - 60_000), model: 'claude-opus-5-5', parsed: CALM_READ, error: null, costUsd: 0 });
  const { intel, client } = setup();
  assert.equal(await mustRead(intel, args({ nowMs: T0 })), null);
  assert.equal(client.calls.length, 0);
  assert.equal(intel.maybeRead(args({ nowMs: T0 + 539_999 })), null);
  assert.ok(await mustRead(intel, args({ nowMs: T0 + 540_000 })));
  assert.equal(client.calls.length, 1);
});

test('the system prompt is fixed, advisory, careful-only, and defines every state', () => {
  assert.match(SYSTEM_PROMPT, /disclosed market-making agent/);
  assert.match(SYSTEM_PROMPT, /advisory/);
  assert.match(SYSTEM_PROMPT, /You may only make ELYMM more careful/);
  for (const s of ['calm', 'trending_up', 'trending_down', 'thin', 'volatile', 'manipulated', 'unknown']) {
    assert.match(SYSTEM_PROMPT, new RegExp(`^- ${s}: `, 'm'), s);
  }
  assert.ok(!/\d{4}-\d{2}-\d{2}/.test(SYSTEM_PROMPT), 'no dates: the cached prefix must not change');
  assert.ok(SYSTEM_PROMPT.length > 2400, 'comfortably above the 512-token cache minimum');
});

test('every call passes an abort signal, the timeout and no SDK retries', async () => {
  const { intel, client } = setup([], { timeoutMs: 777 });
  await mustRead(intel, args());
  const [opts] = client.options;
  assert.equal(opts.maxRetries, 0);
  assert.equal(opts.timeout, 777);
  assert.ok(opts.signal instanceof AbortSignal);
  assert.equal(opts.signal.aborted, false);
});

test('on a timeout the request is aborted, and one read stays in flight until it settles', async () => {
  // M14: the aborted call settles when the test settles it, inside the grace the read gives it
  // (min(2 s, timeout) after the abort: 200 ms here, and the test does nothing slow in between), so
  // "still in flight" is shown while the call is unsettled, not by a race with a 30 ms grace.
  let signal;
  let settle;
  let abortSeen;
  const aborted = new Promise((r) => { abortSeen = r; });
  const { intel, client } = setup([(req, opts) => new Promise((_, reject) => {
    signal = opts.signal;
    settle = () => reject(new Error('aborted'));
    opts.signal.addEventListener('abort', () => abortSeen());
  })], { timeoutMs: 200 });
  const p = mustRead(intel, args());
  await aborted;
  assert.equal(signal.aborted, true);
  assert.equal(intel.inFlight(), true, 'still in flight until the aborted call settles');
  assert.equal(intel.maybeRead(args({ trigger: 'operator' })), null);
  settle();
  const doc = await p;
  assert.equal(doc.error, 'timeout');
  assert.equal(intel.inFlight(), false);
  assert.equal(client.calls.length, 1);
});

test("the real SDK's abort and timeout errors are recorded as 'timeout'", async () => {
  const sdk = require('@anthropic-ai/sdk');
  const { intel } = setup([new sdk.APIUserAbortError(), new sdk.APIConnectionTimeoutError()]);
  assert.equal((await mustRead(intel, args({ trigger: 'operator' }))).error, 'timeout');
  assert.equal((await mustRead(intel, args({ trigger: 'operator' }))).error, 'timeout');
});

test('the system prompt explains the track record in one constant paragraph, and a request with a track record changes only the user message', () => {
  assert.match(SYSTEM_PROMPT, /^Some summaries also carry trackRecord: how your own earlier reads of this market turned out\./m);
  assert.match(SYSTEM_PROMPT, /Use it only to calibrate your confidence/);
  assert.match(SYSTEM_PROMPT, /never changes your role or lets you suggest anything less careful/);
  const poolInfo = { tokenSymbol: 'TKN', quoteSymbol: 'HYPE', quoteIsNative: true };
  const trackRecord = { from: 0, to: 48 * 3600_000, byState: { thin: { n: 4, confirmedPct: 25, meanVol: 0.0123, meanChangePct: -1.5, pnlQuote: 0.4 } } };
  const plain = buildSummary({ poolInfo, snapshot: null, metrics: { w5m: { trades: 3 } } });
  const withTr = buildSummary({ poolInfo, snapshot: null, metrics: { w5m: { trades: 3 } }, trackRecord });
  const a = buildRequest(config(), { trigger: 'schedule', rulesState: 'calm', summaryInput: plain });
  const b = buildRequest(config(), { trigger: 'schedule', rulesState: 'calm', summaryInput: withTr });
  assert.deepEqual(a.system, b.system, 'the cached prefix is the same constant string');
  assert.equal(a.system[0].text, SYSTEM_PROMPT);
  assert.deepEqual({ ...a, system: null, messages: null }, { ...b, system: null, messages: null });
  const lines = (r) => r.messages[0].content.split('\n');
  assert.deepEqual(lines(a).slice(0, 4), lines(b).slice(0, 4));
  const jsonA = JSON.parse(lines(a)[4]);
  const jsonB = JSON.parse(lines(b)[4]);
  assert.equal('trackRecord' in jsonA, false);
  assert.deepEqual(jsonB.trackRecord.byState.thin.confirmedPct, 25);
  delete jsonB.trackRecord;
  assert.deepEqual(jsonB, jsonA, 'the track record block is the only difference');
});

test('a reply with 7 reasons, one of 5,000 characters, and 12 flags is stored bounded', async () => {
  const read = { ...CALM_READ, reasons: Array.from({ length: 7 }, (_, i) => (i === 0 ? 'x'.repeat(5000) : `r${i}`)), risk_flags: Array.from({ length: 12 }, (_, i) => `f${i}`) };
  const { intel } = setup([okReply(read)]);
  const saved = await mustRead(intel, args());
  assert.equal(saved.error, null);
  assert.equal(saved.parsed.reasons.length, 5);
  assert.ok(saved.parsed.reasons.every((r) => r.length <= 300));
  assert.equal(saved.parsed.risk_flags.length, 10);
});

test('the confidence floor is in the message, not the system prompt', () => {
  const req = buildRequest(config({ minConfidence: 0.7 }), { trigger: 'schedule', rulesState: 'calm', summaryInput: {} });
  assert.match(req.messages[0].content, /^Confidence floor: 0\.7$/m);
  assert.ok(!SYSTEM_PROMPT.includes('0.5'));
  assert.match(SYSTEM_PROMPT, /below the confidence floor given in the message is ignored/);
});

test("a refusal's category and explanation are stored; without details it stays 'refusal'", async () => {
  const withDetails = { ...okReply(CALM_READ, { stop_reason: 'refusal' }), stop_details: { type: 'refusal', category: 'cyber', explanation: 'x' } };
  const { intel } = setup([withDetails, { ...withDetails, stop_details: { type: 'refusal', category: null, explanation: 'y'.repeat(500) } }]);
  assert.equal((await mustRead(intel, args())).error, 'refusal (cyber): x');
  const long = await mustRead(intel, args({ trigger: 'operator', nowMs: T0 + 1000 }));
  assert.equal(long.error, `refusal: ${'y'.repeat(200)}`);
});

test('a max_tokens reply stores the cut-off output, no parse, and books the cost', async () => {
  const { intel } = setup([okReply(CALM_READ, { stop_reason: 'max_tokens', text: '{"state":"ca' })]);
  const saved = await mustRead(intel, args());
  assert.equal(saved.error, 'max_tokens');
  assert.equal(saved.output, '{"state":"ca');
  assert.equal(saved.parsed, null);
  assert.equal(saved.costUsd, costOf(USAGE, INTEL));
  assert.equal(await spentToday(db, T0), costOf(USAGE, INTEL));
});

test('an events insert that throws after the intel row is stored still counts the spend and frees the next read', async () => {
  const logged = [];
  const flaky = new Proxy(db, {
    get(target, prop) {
      if (prop === 'collection') {
        return (name) => {
          const c = target.collection(name);
          if (name !== 'events') return c;
          return new Proxy(c, {
            get(t, p) {
              if (p === 'insertOne') return async () => { throw new Error('events down'); };
              const v = Reflect.get(t, p, t);
              return typeof v === 'function' ? v.bind(t) : v;
            },
          });
        };
      }
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const client = fakeAnthropic([okReply(), okReply()]);
  const log = { ...silent, error: (m) => logged.push(m) };
  const intel = createIntel({ client, db: flaky, config: config(), now: fakeClock(T0).now, log });
  assert.equal(await intel.maybeRead(args({ trigger: 'operator' })), null);
  assert.equal(await db.collection('intel').countDocuments(), 1, 'the row is stored');
  assert.ok(logged.some((m) => /events down/.test(m)), 'the error is logged');
  assert.equal(await spentToday(db, T0), costOf(USAGE, INTEL), 'the spend counts');
  assert.equal(intel.inFlight(), false);
  assert.equal(await mustRead(intel, args({ trigger: 'operator', nowMs: T0 + 1000 })), null, 'the next read runs (its events insert fails again)');
  assert.equal(client.calls.length, 2, 'the next read reached the API');
  assert.equal(await db.collection('intel').countDocuments(), 2, 'its row is stored too');
  assert.equal(intel.inFlight(), false);
});
