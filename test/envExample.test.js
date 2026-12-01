'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { loadConfig } = require('../src/config');

const root = path.join(__dirname, '..');
const lines = fs.readFileSync(path.join(root, '.env.example'), 'utf8').split(/\r?\n/).filter((l) => l && !l.startsWith('#'));
const example = Object.fromEntries(lines.map((l) => { const i = l.indexOf('='); return [l.slice(0, i), l.slice(i + 1)]; }));

test('.env.example lists every variable the config, the entries and the check read', () => {
  const sources = ['src/config.js', 'agent.js', 'server.js', 'learner.js', 'scripts/check.js'].map((f) => fs.readFileSync(path.join(root, f), 'utf8')).join('\n');
  const read = new Set([...sources.matchAll(/(?:env\.|r\.\w+\(\s*)['"]?([A-Z][A-Z0-9_]{2,})['"]?/g)].map((m) => m[1]));
  for (const name of read) assert.ok(Object.hasOwn(example, name), `${name} is missing from .env.example`);
  assert.ok(read.has('MONGODB_URI') && read.has('HARD_MAX_TRADE_PCT') && read.has('LOG_LEVEL'), 'the scan found the variables');
});

test('.env.example, with its blanks filled, is a valid configuration that matches the defaults', () => {
  const env = { ...example, TOKEN: '0x7e57000000000000000000000000000000007e57', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1' };
  const fromExample = loadConfig(env);
  const fromDefaults = loadConfig({ MONGODB_URI: example.MONGODB_URI, TOKEN: env.TOKEN, PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1' });
  assert.deepEqual(JSON.parse(JSON.stringify(fromExample, (k, v) => (typeof v === 'bigint' ? v.toString() : v))),
    JSON.parse(JSON.stringify(fromDefaults, (k, v) => (typeof v === 'bigint' ? v.toString() : v))));
});

test('the LEARN_RANGE_ example in .env.example, when switched on, is a valid narrowed range', () => {
  const text = fs.readFileSync(path.join(root, '.env.example'), 'utf8');
  const m = text.match(/^# (LEARN_RANGE_EDGE_BPS=\d+,\d+)\r?$/m);
  assert.ok(m, 'the commented LEARN_RANGE_EDGE_BPS example is there');
  const [name, value] = m[1].split('=');
  const c = loadConfig({ ...example, TOKEN: '0x7e57000000000000000000000000000000007e57', PAPER_START_QUOTE: '1000', MIN_TRADE_QUOTE: '1', [name]: value });
  assert.deepEqual([...c.learn.ranges.edgeBps], value.split(',').map(Number));
});
