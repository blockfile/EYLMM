'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../src/config');
const { PARAMS } = require('../src/strategy/params');

const root = path.join(__dirname, '..');
const lines = fs.readFileSync(path.join(root, '.env.example'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
const readme = fs.readFileSync(path.join(root, 'README.md'), 'utf8');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const mentioned = (text, name) => new RegExp(`\\b${name}\\b`).test(text);
const example = Object.fromEntries(lines.map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));

test('.env.example lists every variable the config, the entries and the check read', () => {
  const sources = ['src/config.js', 'agent.js', 'server.js', 'learner.js', 'scripts/check.js'].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  const read = new Set([...sources.matchAll(/(?:env\.|r\.\w+\(\s*)['"]?([A-Z][A-Z0-9_]{2,})['"]?/g)].map((m) => m[1]));
  // Every quoted name passed to a reader in config.js (r.num('X'), r.str("X"), ...), whatever the call.
  const config = fs.readFileSync(path.join(root, 'src/config.js'), 'utf8');
  for (const m of config.matchAll(/\br\.\w+\(\s*'([A-Z][A-Z0-9_]+)'/g)) read.add(m[1]);
  for (const name of read) assert.ok(Object.hasOwn(example, name), `${name} is missing from .env.example`);
  assert.ok(read.has('MONGODB_URI') && read.has('HARD_MAX_TRADE_PCT') && read.has('LOG_LEVEL'), 'the scan found the variables');
});

test('config.js reads variables only through env[name] with a plain identifier, or a literal the scan found', () => {
  const config = fs.readFileSync(path.join(root, 'src/config.js'), 'utf8');
  const literals = new Set([...config.matchAll(/\br\.\w+\(\s*'([A-Z][A-Z0-9_]+)'/g)].map((m) => m[1]));
  for (const m of config.matchAll(/\benv\[([^\]]*)\]/g)) {
    const arg = m[1].trim();
    const literal = arg.match(/^['"]([A-Z][A-Z0-9_]+)['"]$/);
    assert.ok(/^[A-Za-z_$][\w$]*$/.test(arg) || (literal && literals.has(literal[1])), `env[${arg}] reads a variable the scan cannot name`);
  }
});

test('.env.example, with its blanks filled, is a valid configuration that matches the defaults', () => {
  const env = { ...example, TOKEN: '0x7e57000000000000000000000000000000007e57', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1' };
  const fromExample = loadConfig(env);
  const fromDefaults = loadConfig({ MONGODB_URI: example.MONGODB_URI, TOKEN: env.TOKEN, PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1' });
  assert.deepEqual(JSON.parse(JSON.stringify(fromExample, (k, v) => (typeof v === 'bigint' ? v.toString() : v))),
    JSON.parse(JSON.stringify(fromDefaults, (k, v) => (typeof v === 'bigint' ? v.toString() : v))));
});

test('.env.example lists the depth sizing settings, off, with a comment on each', () => {
  assert.equal(example.SIZE_TO_DEPTH, 'false');
  assert.equal(example.DEPTH_TARGET_PCT, '70');
  const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const name of ['SIZE_TO_DEPTH', 'DEPTH_TARGET_PCT']) assert.match(text, new RegExp(`^# .*\\n${name}=`, 'm'), `${name} has a comment line above it`);
});

test('.env.example lists the burn settings, off, with a comment on each', () => {
  assert.equal(example.BURN_PCT, '0');
  assert.equal(example.LIVE_BURNS_ALLOWED, 'false');
  assert.equal(example.BURN_EVERY_SEC, '60');
  const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const name of ['BURN_PCT', 'LIVE_BURNS_ALLOWED', 'BURN_EVERY_SEC']) assert.match(text, new RegExp(`^# .*\\n${name}=`, 'm'), `${name} has a comment line above it`);
});

test('the LEARN_RANGE_ example in .env.example, when switched on, is a valid narrowed range', () => {
  const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  const m = text.match(/^# (LEARN_RANGE_EDGE_BPS=\d+,\d+)\r?$/m);
  assert.ok(m, 'the commented LEARN_RANGE_EDGE_BPS example is there');
  const [name, value] = m[1].split('=');
  const c = loadConfig({ ...example, TOKEN: '0x7e57000000000000000000000000000000007e57', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1', [name]: value });
  assert.deepEqual([...c.learn.ranges.edgeBps], value.split(',').map(Number));
});

const LEARN_NAMES = [
  'LEARN_EVERY_HOURS', 'LEARN_WINDOW_DAYS', 'LEARN_STEP_SEC', 'LEARN_REPLAY_CAPITAL_QUOTE', 'LEARN_SEARCH_SIZE',
  'LEARN_MAX_STEP_PCT', 'LEARN_MIN_GAIN', 'LEARN_MIN_WIN_PCT', 'LEARN_STRESS_TOLERANCE', 'LEARN_SHADOW_TOLERANCE',
  'LEARN_ROLLBACK_MARGIN', 'LEARN_DD_WEIGHT', 'LEARN_INV_WEIGHT', 'LEARN_IMPACT_DECAY_MIN', 'LEARN_MAX_MODEL_ERROR_BPS',
  'LEARN_SHADOW_HOURS', 'LEARN_PROBATION_HOURS', 'LEARN_OWN_WEIGHT', 'LEARN_OWN_MIN_DAYS', 'LEARN_CORPUS_SIZE',
  'LEARN_CORPUS_MIN_SWAPS_DAY', 'LEARN_CORPUS_REFRESH_DAYS', 'LEARN_CORPUS_TOKENS', 'LEARN_RPC_PER_SEC', 'LEARN_MODEL',
  'LEARN_TIMEOUT_MS', 'LEARN_DAILY_BUDGET_USD', 'LEARN_NOTEBOOK_CYCLES', 'LEARN_AUTO_ALLOWED',
];

test('every LEARN_* setting config.js reads is listed in .env.example and in the README', () => {
  const config = fs.readFileSync(path.join(root, 'src/config.js'), 'utf8');
  const found = new Set(config.match(/\bLEARN_[A-Z0-9_]*[A-Z0-9]\b/g) ?? []);
  for (const name of LEARN_NAMES) assert.ok(found.has(name), `${name} is not read by src/config.js`);
  for (const name of found) {
    assert.ok(Object.hasOwn(example, name), `${name} is missing from .env.example`);
    assert.ok(mentioned(readme, name), `${name} is missing from the README`);
  }
});

test('every numeric strategy parameter has a blank LEARN_RANGE_ line in .env.example and a row in the README', () => {
  const numeric = PARAMS.filter((p) => p.kind === 'number');
  assert.equal(numeric.length, 16, 'the scan found the number parameters');
  const known = new Set();
  for (const p of numeric) {
    const name = `LEARN_RANGE_${p.envKey}`;
    known.add(name);
    assert.ok(Object.hasOwn(example, name), `${name} is missing from .env.example`);
    assert.equal(example[name], '', `${name} must be blank in .env.example (blank means the built-in range)`);
    assert.ok(mentioned(readme, name), `${name} is missing from the README`);
  }
  for (const name of Object.keys(example)) {
    if (name.startsWith('LEARN_RANGE_')) assert.ok(known.has(name), `${name} in .env.example matches no parameter`);
  }
});

test('the README says how to run the learner and names the learning routes', () => {
  assert.equal(pkg.scripts.learner, 'node learner.js');
  assert.match(readme, /npm run learner/);
  for (const route of [
    '/api/strategy', '/api/strategy/versions', '/api/learning', '/api/learning/latest', '/api/performance',
    '/api/intel/track-record', '/api/operator/strategy/approve', '/api/operator/strategy/reject',
    '/api/operator/strategy/rollback', '/api/operator/learning/run',
  ]) assert.ok(readme.includes(route), `${route} is missing from the README`);
});

// Module B (Module B plan, Task 1): the 23 settings it reads. Task 10 checks the README names each.
const MODULE_B_NAMES = [
  'B_MODES', 'B_WARMUP_AGE_H', 'B_WARMUP_SCALE_PCT', 'B_MODE_HOLD_MIN', 'B_SELLOFF_NET_SELL_X', 'B_SELLOFF_MIN_SELLERS',
  'B_SELLOFF_MIN_RED_RUNS', 'B_SELLOFF_DROP_PCT', 'B_SELLOFF_IMBALANCE', 'B_SELLOFF_EXIT_MIN', 'B_HIGH_VOLUME_X',
  'B_HIGH_MAX_IMBALANCE', 'B_HIGH_SELLS', 'B_LOW_VOLUME_X', 'B_LOW_HOLD_MIN', 'B_LOW_MIN_SWAPS', 'B_LOW_SHARE_SCALE_PCT',
  'METRIC_MIN_SWAPS', 'BASELINE_LOOKBACK_H', 'BASELINE_SKIP_H', 'BASELINE_MIN_SAMPLES', 'BASELINE_FLOOR_QUOTE', 'STALE_RISK_SEC',
];

test('.env.example lists the Module B settings, the modes off and the owner\'s two defaults, with a comment on each', () => {
  assert.equal(example.B_MODES, 'false');
  assert.equal(example.B_LOW_SHARE_SCALE_PCT, '0');
  assert.equal(example.B_HIGH_SELLS, 'false');
  const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const name of MODULE_B_NAMES) assert.match(text, new RegExp(`^# .*\\n${name}=`, 'm'), `${name} has a comment line above it`);
});

test('the README names every Module B setting and the waits a mode gives (Module B plan, Task 10)', () => {
  for (const name of MODULE_B_NAMES) assert.ok(mentioned(readme, name), `${name} is missing from the README`);
  for (const wait of ['buys_off', 'sells_off', 'missed_candles']) assert.ok(readme.includes(`\`${wait}\``), `the wait ${wait} is missing from the README`);
});

const MODULE_A_NAMES = [
  'A_SCORES', 'A_MIN_AGE_H', 'A_FULL_AGE_DAYS', 'A_TRIGGER_MIN_PCT', 'A_SEVERE_PCT', 'A_SEVERE_APPROVAL_MIN', 'A_CANDIDATE_MAX_H',
  'A_REENTRY_NEW_LOW_PCT', 'A_REENTRY_COOLDOWN_H', 'A_SCORE_PASS', 'A_YOUNG_PASS', 'A_HEALTH_WAIT_MIN', 'A_TIMEFRAME_WAIT_MIN',
  'A_FLOOR_MISS_WAIT', 'A_COST_FLOOR_K', 'A_OWN_SELL_MAX_PCT', 'A_EXIT_SLICE_FLOW_PCT', 'A_CEILING_PCT', 'A_CEILING_MAX_QUOTE',
  'A_POSITION_CEILING_PCT', 'A_TRANCHE1_PCT', 'A_TRANCHE2_PCT',
];

test('.env.example lists the Module A settings, the scores off and the ceiling blank, with a comment on each (Module A plan, Task 1)', () => {
  assert.equal(MODULE_A_NAMES.length, 22);
  assert.equal(example.A_SCORES, 'false');
  assert.equal(example.A_CEILING_MAX_QUOTE, '');
  const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  for (const name of MODULE_A_NAMES) assert.match(text, new RegExp(`^# .*\\n${name}=`, 'm'), `${name} has a comment line above it`);
});

test('the README names every Module A setting, its route and its event, and says the scores are watch-only (Module A plan, Task 11)', () => {
  for (const name of MODULE_A_NAMES) assert.ok(mentioned(readme, name), `${name} is missing from the README`);
  for (const s of ['## Module A scores', 'watch-only', '/api/module-a/evaluations', '`module_a`']) assert.ok(readme.includes(s), `the README says ${s}`);
  assert.ok(!readme.includes('**Not in this build.** Module A. '), 'Module B\'s section no longer says Module A is missing');
});
