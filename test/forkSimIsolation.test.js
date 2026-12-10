'use strict';
// scripts/fork-sim is test tooling for a local fork, and the support sim in it trades in patterns the
// live bot must never make (testnet-patterns plan, hard safety lines: its quiet round trips are never
// to be ported to ELYMM). So nothing ELYMM runs may load anything under scripts/: not src/, and not
// the entry points: agent.js, server.js, learner.js, ecosystem.config.js and scripts/check.js (DEPLOY.md
// runs `npm run check` on the server, with the real .env). The files are read as text: requiring
// agent.js or server.js would run them. Two rules, so a computed path is caught too:
//   - no module a file names (require, require.resolve, import, export ... from) resolves into scripts/;
//   - no file names the fork-sim, a support sim module, the backtest (scripts/backtest, which loads
//     supportLogic.js), or createRequire, even in a comment (src/ has no reason to name them).
// The scan's own probe lives in a temporary directory: nothing here ever writes into src/.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const ENTRIES = ['agent.js', 'server.js', 'learner.js', 'ecosystem.config.js', 'scripts/check.js'];
// The fork-sim by name (with or without its dash), a support sim module by name, the backtest by name,
// and createRequire (a require that a scan for require( would not see).
const FORBIDDEN_NAMES = [/fork-?sim/i, /\bsupport(?:Logic|Scenario|Key|Run|Chain|Sim|Check|E2E)\b/, /\bbacktest\b/i, /\bcreateRequire\b/];

// Every module a source text names: require('x'), require.resolve('x'), import('x'), import ... from
// 'x', import 'x', export ... from 'x'. A template literal counts when it has no ${}, and so does a
// trailing comma: require('x',).
function specifiersOf(text) {
  const out = [];
  for (const re of [
    /\brequire(?:\.resolve)?\s*\(\s*(['"`])([^'"`$]+)\1\s*[,)]/g,
    /\bimport\s*\(\s*(['"`])([^'"`$]+)\1\s*[,)]/g,
    /\b(?:import|export)\s+(?:[^'"`;]*?\s+from\s+)?(['"])([^'"]+)\1/g,
  ]) for (const m of text.matchAll(re)) out.push(m[2]);
  return out;
}

// Whether `spec`, named in `file` of the tree at `root`, reaches scripts/: anything naming the
// fork-sim, or a path into scripts/.
function reachesScripts(root, file, spec) {
  if (/fork-?sim/i.test(spec)) return true;
  if (!spec.startsWith('.') && !path.isAbsolute(spec)) return false; // a package or a node: module
  const rel = path.relative(root, path.resolve(path.dirname(file), spec)).split(path.sep).join('/');
  return rel === 'scripts' || rel.startsWith('scripts/');
}

// What is wrong with one file's text: each module it loads from scripts/, and each forbidden name.
function findingsOf(root, file, text) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  return [
    ...specifiersOf(text).filter((s) => reachesScripts(root, file, s)).map((s) => `${rel}: loads ${s}`),
    ...FORBIDDEN_NAMES.filter((re) => re.test(text)).map((re) => `${rel}: names ${re.source}`),
  ];
}

// The source files under dir: .js, .cjs and .mjs, the tests left out.
function sourcesOf(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return sourcesOf(p);
    return /\.[cm]?js$/.test(e.name) && !/\.test\.[cm]?js$/.test(e.name) ? [p] : [];
  });
}

// The scan of a tree: root's src/ and the entry points given. → { files, bad }.
function badLoads(root, entries = ENTRIES) {
  const files = [...sourcesOf(path.join(root, 'src')), ...entries.map((f) => path.join(root, f))];
  return { files, bad: files.flatMap((file) => findingsOf(root, file, fs.readFileSync(file, 'utf8'))) };
}

test('the scanner catches every way of loading the fork-sim, literal or computed, and passes packages, src/ and a comment naming scripts/check.js', () => {
  const file = path.join(ROOT, 'src', 'x', 'probe.js');
  const literal = [
    "const a = require('../../scripts/fork-sim/supportLogic');",
    'const b = require("../../scripts/fork-sim/supportSim.js");',
    'const c = require(`../../scripts/check`);',
    "const d = require.resolve('../../scripts/fork-sim/traders');",
    "const e = await import('../../scripts/fork-sim/supportKey.js');",
    "import f from '../../scripts/fork-sim/supportChain.js';",
    "import '../../scripts/fork-sim/supportScenario.js';",
    "export { g } from '../../scripts/fork-sim/supportCheck.js';",
    "const h = require('fork-sim-anything');",
    "const i = require(\n  '../../scripts/fork-sim/supportRun',\n);",
  ];
  const hits = specifiersOf(literal.join('\n')).filter((s) => reachesScripts(ROOT, file, s));
  assert.deepEqual(hits.sort(), [
    '../../scripts/check', '../../scripts/fork-sim/supportChain.js', '../../scripts/fork-sim/supportCheck.js', '../../scripts/fork-sim/supportKey.js',
    '../../scripts/fork-sim/supportLogic', '../../scripts/fork-sim/supportRun', '../../scripts/fork-sim/supportScenario.js', '../../scripts/fork-sim/supportSim.js',
    '../../scripts/fork-sim/traders', 'fork-sim-anything',
  ]);
  // A computed path is no specifier, but it names the fork-sim, a support sim module or createRequire.
  const computed = [
    "require(path.join(__dirname, '..', '..', 'scripts', 'fork-sim', 'supportLogic'));",
    "const p = '../../scripts/fork-sim/supportLogic'; require(p);",
    "require(`../../scripts/${'fork-sim'}/supportLogic`);",
    "require('node:module').createRequire(__filename)(dir);",
    "require('../../scripts/fork-sim/supportLogic' /* c */);",
    "require('../../scripts/' + 'fork' + '-sim/' + 'supportLogic');",
  ];
  for (const t of [...literal, ...computed]) assert.ok(findingsOf(ROOT, file, t).length > 0, t);
  for (const t of [
    "const i = require('ethers');",
    "const j = require('../market/pool');",
    "const k = require('node:fs');",
    '// a comment that names scripts/check.js is not a require',
  ]) assert.deepEqual(findingsOf(ROOT, file, t), [], t);
});

test('nothing in src/ or the entry points (scripts/check.js among them) loads anything under scripts/, or names the fork-sim', () => {
  const { files, bad } = badLoads(ROOT);
  assert.ok(files.length > 50, `scanned ${files.length} files`);
  assert.ok(files.some((f) => f.endsWith(path.join('scripts', 'check.js'))), 'scripts/check.js is scanned');
  assert.deepEqual(bad, []);
});

test('the scan bites: a probe in a src/ of its own (a temporary directory, never the repo\'s) is named', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'iso-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src'));
    fs.writeFileSync(path.join(tmp, 'src', 'zzForkSimProbe.js'), "require('../scripts/fork-sim/config');\n");
    fs.writeFileSync(path.join(tmp, 'src', 'computed.js'), "require(require('path').join(__dirname, '..', 'scripts', 'fork-sim', 'config'));\n");
    fs.writeFileSync(path.join(tmp, 'src', 'fine.js'), "require('ethers');\n");
    assert.deepEqual(badLoads(tmp, []).bad.sort(), [
      'src/computed.js: names fork-?sim',
      'src/zzForkSimProbe.js: loads ../scripts/fork-sim/config',
      'src/zzForkSimProbe.js: names fork-?sim',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('the deployment never names the fork-sim: ecosystem.config.js, deploy/ and every package script but the tests', () => {
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'ecosystem.config.js'), 'utf8'), /fork-?sim|scripts\//i);
  for (const f of fs.readdirSync(path.join(ROOT, 'deploy'))) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'deploy', f), 'utf8'), /fork-?sim/i, f);
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const [name, cmd] of Object.entries(scripts)) if (name !== 'test') assert.doesNotMatch(cmd, /fork-?sim/i, name);
});

test('the scan covers the backtest: src/ loading scripts/backtest, literal or computed, is named, and the deployment never names it', () => {
  assert.ok(fs.existsSync(path.join(ROOT, 'scripts', 'backtest')), 'scripts/backtest exists');
  const file = path.join(ROOT, 'src', 'x', 'probe.js');
  for (const t of [
    "const r = require('../../scripts/backtest/replay');",
    "require(path.join(__dirname, '..', '..', 'scripts', 'backtest', 'chain'));",
    "const p = 'backtest'; require(`../../scripts/${p}/settings`);",
    "// see the Backtest tool",
  ]) assert.ok(findingsOf(ROOT, file, t).length > 0, t);
  assert.deepEqual(findingsOf(ROOT, file, "const r = require('../learn/replay/impact');"), []);
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'ecosystem.config.js'), 'utf8'), /backtest/i);
  for (const f of fs.readdirSync(path.join(ROOT, 'deploy'))) assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'deploy', f), 'utf8'), /backtest/i, f);
  const { scripts } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  for (const [name, cmd] of Object.entries(scripts)) if (name !== 'test') assert.doesNotMatch(cmd, /backtest/i, name);
});
