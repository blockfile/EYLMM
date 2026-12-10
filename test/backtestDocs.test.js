'use strict';
// The backtest's README (spec "Hard lines" and "Limits stated in every report"): its settings table is
// the code's, row for row and in order; it states the report's limits as the report does, the client's
// method allowlist as the client has it, the commands, and the outputs. Reads the README only.
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');
const { SETTINGS } = require('../scripts/backtest/settings');
const { LIMITS } = require('../scripts/backtest/report');
const { ALLOWED_METHODS, CHAIN_ID, PER_SEC, BATCH } = require('../scripts/backtest/chain');

const README = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'backtest', 'README.md'), 'utf8');
const shown = (name, def) => (name === 'BT_LADDER_STOP_BELOW_PCT' ? '0 (off)' : String(def));

test('the README\'s settings table is the code\'s: every setting with its default, in order, and no other', () => {
  const rows = [...README.matchAll(/^\| `(BT_[A-Z_]+)` \| (.+) \|$/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(rows, SETTINGS.map(([name, def]) => [name, shown(name, def)]));
  const named = new Set([...README.matchAll(/\bBT_[A-Z_]+[A-Z]\b/g)].map((m) => m[0]));
  assert.deepEqual([...named].filter((n) => !SETTINGS.some(([name]) => name === n)), [], 'the README names no setting the code lacks');
});

test('the README states the report\'s limits, the client\'s allowlist and pace, the commands and the outputs', () => {
  for (const l of LIMITS) assert.ok(README.includes(`- ${l}`), l);
  const allow = ALLOWED_METHODS.map((m) => `\`${m}\``);
  assert.match(README.replace(/\s+/g, ' '), new RegExp(`allows only ${allow.slice(0, -1).join(', ')} and ${allow[allow.length - 1]}`));
  assert.match(README, new RegExp(`chain id is ${CHAIN_ID}`));
  assert.match(README.replace(/\s+/g, ' '), new RegExp(`paced at ${PER_SEC} calls a second \\(a batch of n counts n\\), ${BATCH} calls a batch`));
  for (const s of [
    'node scripts/backtest/pick.js', 'node scripts/backtest/run.js --pick low', 'node scripts/backtest/run.js --pick high', 'node scripts/backtest/run.js --token 0x…',
    '`scripts/backtest/out/pick.json`', '`backtest.json`', '`swaps.csv`', '`backtest-PHT.html`', '`backtest-PHT.pdf`', '`CHROME_BIN`', '`bot (replayed)`',
    'never prints an RPC URL whole', 'test/forkSimIsolation.test.js', 'test/backtestPurity.test.js',
  ]) assert.ok(README.includes(s), s);
  assert.match(README, /never\s+signs\s+or\s+sends\s+a\s+transaction/);
});
