'use strict';
// The backtest's pure modules (spec "Parts": the window finder and the replay are pure, and so are the
// settings and the PHT clock) open no network, no file and no process. What they may load is a list:
// each other, the support sim's supportLogic.js, ELYMM's own src/ modules (loading is not opening; the
// source scan below keeps the pure modules from calling a network), and packages. The backtest's
// reading and writing modules (chain.js, history.js, launches.js, pick.js, report.js, run.js) and any
// other file under scripts/ fail here.
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawnSync } = require('node:child_process');
const test = require('node:test');
const assert = require('node:assert/strict');

const ROOT = path.join(__dirname, '..');
const PURE = ['scripts/backtest/settings.js', 'scripts/backtest/window.js', 'scripts/backtest/replay.js', 'scripts/backtest/pht.js'];
const ALLOWED_SCRIPTS = ['scripts/fork-sim/supportLogic.js'];
// What a pure module (or what it loads) may require of Node itself: never a network-capable built-in.
// src/learn/random.js (through supportLogic.js) needs crypto.
const ALLOWED_BUILTINS = ['fs', 'os', 'path', 'crypto'];

// Loads files in a child process; → { loaded: project-relative paths in require.cache, builtins: ids
// (node: prefix and subpath stripped) that project files required }.
function loadIn(files) {
  const script = `
    const Module = require('node:module');
    const builtins = new Set();
    const orig = Module.prototype.require;
    Module.prototype.require = function (id) {
      if (!/(^|[\\\\/])node_modules[\\\\/]/.test(this.filename || '') && Module.isBuiltin(id)) builtins.add(String(id).replace(/^node:/, '').split('/')[0]);
      return orig.apply(this, arguments);
    };
    for (const m of ${JSON.stringify(files)}) require(m);
    console.log(JSON.stringify({ cache: Object.keys(require.cache), builtins: [...builtins] }));`;
  const r = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.signal, null, 'the child was not killed (a handle left open at load would hang it)');
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  return { loaded: out.cache.map((p) => path.relative(ROOT, p).split(path.sep).join('/')), builtins: out.builtins };
}

// The network entry points a pure module's code (comments removed) must never name.
const NETWORK = /\b(fetch|WebSocket|XMLHttpRequest|EventSource|createRequire|spawn|spawnSync|execSync|execFile|writeFileSync|writeFile|mkdirSync)\b|Provider\b|FetchRequest|process\.binding|\bimport\s*\(|readFileSync|readFile\b|Date\.now|new Date\(\s*\)|process\.env/;
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

test('the backtest\'s pure modules load nothing but each other, supportLogic.js, src/ and packages, and name no network, file write or process', () => {
  const { loaded, builtins } = loadIn(PURE.map((p) => `./${p}`));
  for (const p of PURE) assert.ok(loaded.includes(p), `${p} was loaded`);
  const project = loaded.filter((p) => !/(^|\/)node_modules\//.test(p));
  assert.deepEqual(project.filter((p) => !PURE.includes(p) && !ALLOWED_SCRIPTS.includes(p) && !p.startsWith('src/')), []);
  assert.deepEqual(builtins.filter((b) => !ALLOWED_BUILTINS.includes(b)), [], 'a pure module (or what it loads) required a built-in off the list');
  for (const p of PURE) {
    const hit = NETWORK.exec(stripComments(fs.readFileSync(path.join(ROOT, p), 'utf8')));
    assert.equal(hit, null, `${p} names ${hit && hit[0]}`);
  }
});

test('the purity checks bite: probes in a temporary directory (never the repo)', () => {
  for (const text of [
    "module.exports = () => fetch('http://127.0.0.1:8545');\n",
    "const { spawnSync } = require('node:child_process');\nmodule.exports = () => spawnSync('chrome');\n",
    "module.exports = (f) => require('node:fs').writeFileSync(f, 'x');\n",
    "module.exports = () => import('node:http');\n",
    "module.exports = () => require('node:fs').readFileSync('.env', 'utf8');\n",
    "module.exports = (f) => require('node:fs').promises.readFile(f);\n",
    "module.exports = () => Date.now();\n",
    "module.exports = () => new Date( );\n",
    "module.exports = () => process.env.HOME;\n",
  ]) assert.ok(NETWORK.test(stripComments(text)), text);
  assert.ok(!NETWORK.test(stripComments("// fetch(url) and spawnSync in a comment\nconst a = 1;\n")), 'comments are not flagged');
  assert.ok(!NETWORK.test("module.exports = (sec) => new Date(sec * 1000);\n"), 'a date made from a given time is pure');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-purity-'));
  try {
    const f = path.join(tmp, 'net.js');
    fs.writeFileSync(f, "require('node:https'); require('node:child_process'); module.exports = 1;\n");
    assert.deepEqual(loadIn([f]).builtins.filter((b) => !ALLOWED_BUILTINS.includes(b)).sort(), ['child_process', 'https']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
