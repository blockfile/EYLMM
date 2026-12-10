'use strict';
// The backtest's CLI (spec part 6): its arguments, its refusals before it reads anything, and one whole
// run on the stub chain (test/helpers/backtestChain.js): five days of a pool's swaps, some logs with no
// time, the hook's fees paired, a dump, ten ladder buys, the report written to a temporary directory
// with the PDF skipped. No network, no browser.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const assert = require('node:assert/strict');
const RUN = require('../scripts/backtest/run');
const { readBacktestSettings } = require('../scripts/backtest/settings');
const { fakeChain, swapLog, feeLog, sqrtForMid } = require('./helpers/backtestChain');

const ROOT = path.join(__dirname, '..');
const NO_NETWORK = pathToFileURL(path.join(__dirname, 'helpers', 'noNetwork.js')).href;
const TOKEN = '0x00000000000000000000000000000000000000a1';
const HOOK = '0x00000000000000000000000000000000000000b2';
const POOL_MANAGER = '0x00000000000000000000000000000000000000f4';
const POOL = `0x${'07'.repeat(32)}`;
const E18 = 10n ** 18n;
const T0 = 20428 * 86400; // block 0's time; one block a second
const H = 3600;
const tx = (n) => `0x${n.toString(16).padStart(64, '0')}`;

test('arguments: exactly one of --token <address> and --pick low|high', () => {
  assert.deepEqual(RUN.parseArgs(['--token', TOKEN.toUpperCase().replace('0X', '0x')]), { token: TOKEN, pick: null });
  assert.deepEqual(RUN.parseArgs(['--pick', 'high']), { token: null, pick: 'high' });
  for (const [argv, re] of [
    [[], /give one of --token and --pick/], [['--token', TOKEN, '--pick', 'low'], /give one of --token and --pick/],
    [['--token'], /--token needs a token address, got nothing/], [['--token', '0x12'], /--token needs a token address, got "0x12"/],
    [['--pick', 'mid'], /--pick needs low or high, got "mid"/], [['--pick', 'low', '--pick', 'high'], /--pick given twice/],
    [['--token', TOKEN, '--token', TOKEN], /--token given twice/], [['--bogus'], /unknown argument "--bogus"/],
  ]) assert.throws(() => RUN.parseArgs(argv), (err) => err instanceof RUN.UsageError && re.test(err.message), argv.join(' '));
});

test('the CLI refuses bad arguments, bad settings and a missing pick before it reads anything', async (t) => {
  for (const [argv, env, re] of [
    [['--pick', 'mid'], {}, /--pick needs low or high/],
    [['--token', TOKEN], { BT_WINDOW_H: '12' }, /BT_WINDOW_H: must be above 12/],
    [['--token', TOKEN], { BT_LADDER_MAX_BUYS: '1.5' }, /BT_LADDER_MAX_BUYS/],
    [['--token', TOKEN], { BT_BOGUS: '1' }, /BT_BOGUS: not a backtest setting/],
  ]) {
    const r = spawnSync(process.execPath, ['--import', NO_NETWORK, path.join(ROOT, 'scripts', 'backtest', 'run.js'), ...argv], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000 });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, re);
    assert.doesNotMatch(r.stderr, /SIM_/);
    assert.match(r.stderr, /usage: node scripts\/backtest\/run\.js --token <token address> \| --pick low\|high/);
    assert.equal(r.stdout, '', 'nothing was read');
  }
  const errors = [];
  t.mock.method(console, 'error', (m) => { errors.push(m); });
  t.mock.method(console, 'log', () => { throw new Error('nothing is printed before a read'); });
  const code = await RUN.main(['--pick', 'low'], {}, { pickFile: path.join(os.tmpdir(), 'bt-no-such-dir', 'pick.json') });
  assert.equal(code, 2);
  assert.match(errors[0], /pick\.json does not exist: run node scripts\/backtest\/pick\.js first/);
});

// Five days of a pool's swaps, every 600 blocks: flat at 1, a dump to 0.5 three days and an hour in,
// held two hours, flat at 1 again. Every swap a sell of 1 HYPE with its hook fee (3%) in a
// FeeAccrued just before it; every fifth Swap log has no time.
function chainOf() {
  const head = 5 * 86400;
  const D = 3 * 86400 + H;
  const logs = [];
  for (let b = 600; b <= head; b += 600) {
    const price = b >= D && b < D + 2 * H ? 0.5 : 1;
    const hash = tx(b);
    logs.push(feeLog({ hook: HOOK, poolId: POOL, block: b, logIndex: 0, time: T0 + b, tx: hash, zeroForOne: false, fee: 3n * 10n ** 16n }));
    logs.push(swapLog({ poolManager: POOL_MANAGER, poolId: POOL, block: b, logIndex: 1, time: b % 3000 === 0 ? undefined : T0 + b, tx: hash, amount0: E18, amount1: -BigInt(Math.round(1e18 / price)), sqrtPriceX96: sqrtForMid(price), liquidity: 10n ** 21n }));
  }
  return { chain: fakeChain({ head, timeOf: (n) => T0 + n, logs }), head: { number: head, time: T0 + head }, D: T0 + D };
}

test('a whole run on the stub chain: the window around the dump, ten buys then max_buys, the JSON and CSV written, the PDF skipped with the reason', async () => {
  const { chain, head, D } = chainOf();
  const target = { token: TOKEN, symbol: 'DIP', poolId: POOL, hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 500, launchTime: T0 + 500, launchTx: tx(500) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-run-'));
  try {
    const lines = [];
    const { report, files } = await RUN.runBacktest({
      chain, addresses: { poolManager: POOL_MANAGER }, target, settings: readBacktestSettings({}), head, outRoot: tmp,
      chrome: { bin: null, why: 'no Chrome or Edge found (set CHROME_BIN to one)' }, log: (m) => lines.push(m),
    });
    assert.deepEqual([report.window.anchor.time, report.window.from, report.window.to, report.window.warmFrom, report.window.shift], [D, D - 12 * H, D + 36 * H, D - 36 * H, 'none']);
    assert.deepEqual(report.result.buys.map((b) => b.time), Array.from({ length: 10 }, (_, k) => D + 300 * k));
    assert.ok(report.result.buys.every((b) => b.feePips === 30000 && b.hypeIn === 0.1));
    assert.deepEqual(report.result.episodes.map((e) => [e.openedAt, e.endedAt, e.endReason, e.buys]), [[D, D + 2700, 'max_buys', 10]]);
    assert.equal(report.result.windowSwaps, 48 * 6 + 1);
    assert.equal(report.calls, chain.calls);
    // Reads only: the stub's limits held (100,000 blocks a Swap query), and only blocks and logs were asked for.
    assert.deepEqual([...new Set(chain.requests.map((r) => r.method))].sort(), ['eth_getBlockByNumber', 'eth_getLogs']);
    const swapQueries = chain.requests.filter((r) => r.method === 'eth_getLogs' && r.params[0].address === POOL_MANAGER);
    assert.deepEqual(swapQueries.map((r) => Number(r.params[0].fromBlock)), [500, 100_500, 200_500, 300_500, 400_500]);
    const feeQueries = chain.requests.filter((r) => r.method === 'eth_getLogs' && r.params[0].address === HOOK);
    const span = [D - 37 * H - T0, D + 37 * H - T0]; // the warm-up and the window, an hour either side
    assert.deepEqual(feeQueries.map((r) => [Number(r.params[0].fromBlock), Number(r.params[0].toBlock)]), [[span[0], span[0] + 99_999], [span[0] + 100_000, span[0] + 199_999], [span[0] + 200_000, span[1]]], 'the hook\'s fees are read over the replayed span only');
    assert.deepEqual([files.pdf, files.pdfSkipped], [null, 'no Chrome or Edge found (set CHROME_BIN to one)']);
    assert.deepEqual(fs.readdirSync(files.dir).sort(), ['backtest-PHT.html', 'backtest.json', 'swaps.csv']);
    assert.equal(JSON.parse(fs.readFileSync(files.json, 'utf8')).window.from, D - 12 * H);
    assert.equal(fs.readFileSync(files.csv, 'utf8').trim().split('\n').length, 1 + 48 * 6 + 1 + 10);
    assert.match(lines.join('\n'), /the window is Dec 8, 2025, 9:00:00 PM to Dec 10, 2025, 9:00:00 PM PHT/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a coarse time never reaches the replay: a swap in the replayed span still not timed exactly after the refinement stops the run, naming its block', async () => {
  const { chain, head } = chainOf();
  const target = { token: TOKEN, symbol: 'DIP', poolId: POOL, hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 500, launchTime: T0 + 500, launchTx: tx(500) };
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-run-'));
  try {
    const args = { chain, addresses: { poolManager: POOL_MANAGER }, target, settings: readBacktestSettings({}), head, outRoot: tmp, chrome: { bin: null, why: 'none' } };
    const coarse = (swaps) => swaps.map((s) => (s.block === 3 * 86400 + 600 * 3 ? { ...s, timeExact: false } : s));
    const refine = async (c, o) => coarse(await RUN.refineSpan(c, o));
    await assert.rejects(RUN.runBacktest({ ...args, refine }), (err) => {
      assert.match(err.message, /block 261000 is in the replayed span but its time is only a coarse estimate/);
      return true;
    });
    assert.deepEqual(fs.readdirSync(tmp), [], 'nothing was written');
    const ok = await RUN.runBacktest({ ...args });
    assert.equal(ok.report.result.buys.length, 10, 'the real refinement times the whole span exactly');
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
