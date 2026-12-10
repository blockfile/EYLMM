'use strict';
// The token pick (spec part 2): launches found by pool id or token, HYPE-quoted pools only, swaps counted
// per pool, the market cap in HYPE, the low and high picks, pick.json, and the CLI's refusals. The chain
// is the stub in test/helpers/backtestChain.js; the CLI child gets the network guard too. No network.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { pathToFileURL } = require('node:url');
const test = require('node:test');
const assert = require('node:assert/strict');
const { encodeBytes32String, decodeBytes32String, ZeroAddress, zeroPadValue } = require('ethers');
const { REGISTRY, TOKEN, HOOK: HOOK_ABI } = require('../src/montra/abi');
const { DEFAULT_REGISTRY } = require('../src/config');
const { midFromSqrt } = require('../src/market/price');
const LA = require('../scripts/backtest/launches');
const S = require('../scripts/backtest/scan');
const P = require('../scripts/backtest/pick');
const { readBacktestSettings } = require('../scripts/backtest/settings');
const { fakeChain, swapLog, launchLog } = require('./helpers/backtestChain');

const ROOT = path.join(__dirname, '..');
const NO_NETWORK = pathToFileURL(path.join(__dirname, 'helpers', 'noNetwork.js')).href;
const E18 = 10n ** 18n;
const ADDR = {
  factory: '0x00000000000000000000000000000000000000f1', lens: '0x00000000000000000000000000000000000000f2', router: '0x00000000000000000000000000000000000000f3',
  poolManager: '0x00000000000000000000000000000000000000f4', quoteRegistry: '0x00000000000000000000000000000000000000f5', universalRouter: '0x00000000000000000000000000000000000000f6',
  permit2: '0x00000000000000000000000000000000000000f7', quoter: '0x00000000000000000000000000000000000000f8',
};
const HOOK = '0x00000000000000000000000000000000000000b2';
const USDG = '0x00000000000000000000000000000000000000c3';
const id = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const token = (n) => `0x${n.toString(16).padStart(40, '0')}`;
const tx = (n) => `0x${(n + 0xabc0000).toString(16).padStart(64, '0')}`;

// The hook's poolConfig(poolId) for a pool it did (exists) or did not register: every other field zero.
const poolConfig = (exists) => HOOK_ABI.getFunction('poolConfig').outputs[0].components
  .map((c) => (c.name === 'exists' ? exists : c.baseType === 'bool' ? false : c.baseType === 'address' ? ZeroAddress : 0));
const registeredBy = (ids) => ({ iface: HOOK_ABI, answers: { poolConfig: (args) => [poolConfig(ids.includes(String(args[0]).toLowerCase()))] } });

// The registry, the hook (registering the pool ids in `registered`) and each token answer as Montra's do.
function contracts(tokens, registered = []) {
  const out = { [DEFAULT_REGISTRY]: { iface: REGISTRY, answers: { get: (args) => [ADDR[decodeBytes32String(args[0])]], hooks: [[HOOK]] } }, [HOOK]: registeredBy(registered) };
  for (const [addr, symbol, supply] of tokens) out[addr] = { iface: TOKEN, answers: { symbol: [symbol], decimals: [18], totalSupply: [supply], hook: [HOOK] } };
  return out;
}

test('the pick: the smallest and largest market cap among those with enough swaps; a tie goes to the lower address', () => {
  const c = (t, capHype, swaps48h) => ({ token: t, capHype, swaps48h });
  const r = P.rankPicks([c('0x03', 50, 200), c('0x01', 5, 99), c('0x02', 20, 100), c('0x05', 900, 1000), c('0x04', NaN, 500), c('0x06', 0, 500), c('0x00', 20, 300)], { minSwaps: 100 });
  assert.deepEqual(r.ranked.map((x) => x.token), ['0x00', '0x02', '0x03', '0x05']);
  assert.equal(r.low.token, '0x00');
  assert.equal(r.high.token, '0x05');
  const one = P.rankPicks([c('0x07', 3, 100)], { minSwaps: 100 });
  assert.equal(one.low, one.high);
  assert.deepEqual(P.rankPicks([], { minSwaps: 1 }), { low: null, high: null, ranked: [] });
});

test('swaps per pool: one PoolManager-wide scan, 10,000 blocks a query, counted from the start time, with each pool\'s newest swap', async () => {
  const s = (poolId, block, logIndex = 0) => swapLog({ poolManager: ADDR.poolManager, poolId, block, logIndex, time: 1_700_000_000 + block, tx: tx(block * 10 + logIndex), amount0: -E18, amount1: E18, sqrtPriceX96: 1000n << 96n, liquidity: 1n });
  const chain = fakeChain({ head: 30_000, timeOf: (n) => 1_700_000_000 + n, logs: [s(id(1), 4_000), s(id(1), 6_000), s(id(1), 24_000, 2), s(id(1), 24_000, 1), s(id(2), 15_000), s(id(3), 5_999)] });
  const pools = await P.countSwapsByPool(chain, { poolManager: ADDR.poolManager, fromBlock: 0, toBlock: 25_000, sinceSec: 1_700_005_000, timeline: null });
  assert.deepEqual([...pools.values()].map((p) => [p.poolId, p.swaps, Number(p.last.blockNumber), Number(p.last.logIndex)]).sort(), [[id(1), 3, 24_000, 2], [id(2), 1, 15_000, 0], [id(3), 1, 5_999, 0]]);
  assert.deepEqual(pools.get(id(1)).flow, { net0: -3n * E18, gross0: 3n * E18, net1: 3n * E18, gross1: 3n * E18 }, 'each currency\'s net and gross flow, counted swaps only');
  const ranges = chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => [Number(r.params[0].fromBlock), Number(r.params[0].toBlock), r.params[0].topics.length]);
  assert.deepEqual(ranges, [[0, 9_999, 1], [10_000, 19_999, 1], [20_000, 25_000, 1]]);
});

test('launches by pool id: 90 ids a query, newest first, each group stopping once all its pools are found; only HYPE-quoted pools count', async () => {
  const ids = Array.from({ length: 95 }, (_, i) => id(i + 1));
  const logs = ids.slice(0, 94).map((p, i) => launchLog({ factory: ADDR.factory, token: token(i + 1), poolId: p, quote: i === 93 ? USDG : ZeroAddress, block: i < 90 ? 300_000 : 100_000, time: 1_700_000_000 + i, tx: tx(i) }));
  const chain = fakeChain({ head: 350_000, logs });
  const found = await LA.findLaunchesByPool(chain, { factory: ADDR.factory, poolIds: ids, toBlock: 350_000 });
  assert.equal(found.size, 94, 'the 95th pool has no launch: not Montra\'s');
  assert.deepEqual(found.get(id(1)), { token: token(1), creator: `0x${'22'.repeat(20)}`, poolId: id(1), quote: ZeroAddress, quoteIsCurrency0: true, supply: 10n ** 27n, block: 300_000, time: 1_700_000_000, tx: tx(0) });
  assert.equal(LA.isHypeQuoted(found.get(id(1))), true);
  assert.equal(LA.isHypeQuoted(found.get(id(94))), false);
  const queries = chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => [r.params[0].topics[3].length, Number(r.params[0].fromBlock), Number(r.params[0].toBlock)]);
  assert.deepEqual(queries, [
    [90, 250_001, 350_000], // the first 90, all found in the newest range
    [5, 250_001, 350_000], [5, 150_001, 250_000], [5, 50_001, 150_000], [5, 0, 50_000], // the last 5: one is never found
  ]);
});

test('one token\'s launch: found by its token topic, refused when unknown or not HYPE-quoted, described by batched reads', async () => {
  const logs = [
    launchLog({ factory: ADDR.factory, token: token(1), poolId: id(1), quote: ZeroAddress, block: 120_000, time: 1_700_120_000, tx: tx(1) }),
    launchLog({ factory: ADDR.factory, token: token(2), poolId: id(2), quote: USDG, quoteIsCurrency0: false, block: 130_000, time: 1_700_130_000, tx: tx(2) }),
  ];
  const chain = fakeChain({ head: 200_000, logs, contracts: contracts([[token(1), 'AAA', 10n ** 27n]]) });
  const t = await LA.resolveLaunch(chain, { factory: ADDR.factory, token: token(1).toUpperCase().replace('0X', '0x'), toBlock: 200_000 });
  assert.deepEqual(t, { token: token(1), symbol: 'AAA', poolId: id(1), hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 120_000, launchTime: 1_700_120_000, launchTx: tx(1) });
  const topic = chain.requests.find((r) => r.method === 'eth_getLogs').params[0].topics[1];
  assert.equal(topic, zeroPadValue(token(1), 32));
  await assert.rejects(LA.resolveLaunch(chain, { factory: ADDR.factory, token: token(2), toBlock: 200_000 }), /quoted in 0x0+c3, not HYPE/);
  await assert.rejects(LA.resolveLaunch(chain, { factory: ADDR.factory, token: token(9), toBlock: 200_000 }), /no TokenLaunched from Montra's factory names this token/);
});

test('pick(): busy HYPE-quoted Montra pools only, capped by their newest swap\'s mid times the supply; an override replaces a side', async () => {
  const head = 400_000;
  const timeOf = (n) => 1_700_000_000 + n; // one block a second
  const sqrtA = 1000n << 96n; // mid 1e-6
  const sqrtB = BigInt(Math.round(Math.sqrt(1e5))) << 96n; // mid about 1e-5
  const sqrtC = 100n << 96n; // mid 1e-4
  const logs = [];
  const swaps = (poolId, sqrt, blocks) => blocks.forEach((b, k) => logs.push(swapLog({ poolManager: ADDR.poolManager, poolId, block: b, time: timeOf(b), tx: tx(b), amount0: -E18, amount1: E18, sqrtPriceX96: k === blocks.length - 1 ? sqrt : 7n << 96n, liquidity: 1n })));
  swaps(id(1), sqrtA, [225_000, 240_000, 250_000, 260_000]); // A: the first is before the 48 h
  swaps(id(2), sqrtB, [241_000, 251_000, 261_000]);
  swaps(id(3), sqrtC, [242_000, 252_000, 262_000]); // C: quoted in USDG
  swaps(id(4), sqrtC, [243_000, 253_000, 263_000]); // D: no Montra launch
  swaps(id(5), sqrtC, [244_000, 254_000]); // E: too few swaps
  logs.push(
    launchLog({ factory: ADDR.factory, token: token(1), poolId: id(1), quote: ZeroAddress, block: 50_000, time: timeOf(50_000), tx: tx(1) }),
    launchLog({ factory: ADDR.factory, token: token(2), poolId: id(2), quote: ZeroAddress, block: 60_000, time: timeOf(60_000), tx: tx(2) }),
    launchLog({ factory: ADDR.factory, token: token(3), poolId: id(3), quote: USDG, quoteIsCurrency0: false, block: 70_000, time: timeOf(70_000), tx: tx(3) }),
    launchLog({ factory: ADDR.factory, token: token(5), poolId: id(5), quote: ZeroAddress, block: 80_000, time: timeOf(80_000), tx: tx(5) }),
  );
  const chain = fakeChain({ head, timeOf, logs, contracts: contracts([[token(1), 'AAA', 10n ** 27n], [token(2), 'BBB', 10n ** 27n], [token(5), 'EEE', 10n ** 27n]], [id(1), id(2), id(3), id(5)]) });
  const settings = readBacktestSettings({ BT_MIN_SWAPS: '3' });
  const lines = [];
  const r = await P.pick({ chain, settings, log: (m) => lines.push(m) });
  assert.deepEqual([r.pools, r.busy, r.registered, r.candidates], [5, 4, 3, 2]);
  const named = chain.requests.filter((q) => q.method === 'eth_getLogs' && q.params[0].address === ADDR.factory).flatMap((q) => q.params[0].topics[3]);
  assert.ok(named.length > 0 && !named.includes(id(4)), 'D, a pool the hook never registered, is never looked up');
  assert.ok(lines.some((l) => /^pick: 5 pools swapped, 4 of them at least 3 times, 3 of those registered by Montra's hook; finding their launches$/.test(l)), lines.join('\n'));
  assert.equal(r.low.token, token(1));
  assert.equal(r.low.swaps48h, 3);
  assert.equal(r.low.price, midFromSqrt(sqrtA, { quoteIsCurrency0: true, quoteDecimals: 18, tokenDecimals: 18 }));
  assert.equal(r.low.capHype, r.low.price * 1e9);
  assert.ok(Math.abs(r.low.capHype - 1000) < 1e-6);
  assert.deepEqual([r.high.token, r.high.symbol, r.high.hook, r.high.launchBlock, r.high.launchTime], [token(2), 'BBB', HOOK, 60_000, timeOf(60_000)]);
  assert.equal(r.settings.BT_MIN_SWAPS, 3);
  assert.equal(r.calls, chain.calls);
  // An override: E has too few swaps for the pick, but the owner may still choose it.
  const o = await P.pick({ chain, settings, overrides: { low: token(5), high: null } });
  assert.deepEqual([o.low.token, o.low.swaps48h, o.low.override, o.high.token], [token(5), 2, true, token(2)]);
});

test('pick(): a pool whose trades net to under BT_MIN_NET_PCT of its token volume (a volume bot\'s round trips) is not picked; 0 turns the filter off', async () => {
  const head = 400_000;
  const timeOf = (n) => 1_700_000_000 + n;
  const logs = [];
  const T = 1000n * E18; // tokens a swap
  // A (the lower cap): buys and sells of the same size, netting to 0 tokens. B: buys only.
  [[1, 1000n << 96n], [2, 100n << 96n]].forEach(([n, sqrt]) => {
    for (let k = 0; k < 4; k += 1) {
      const sell = n === 1 && k % 2 === 1;
      const b = 250_000 + n * 1_000 + k * 10_000;
      logs.push(swapLog({ poolManager: ADDR.poolManager, poolId: id(n), block: b, time: timeOf(b), tx: tx(b), amount0: sell ? E18 : -E18, amount1: sell ? -T : T, sqrtPriceX96: sqrt, liquidity: 1n }));
    }
    logs.push(launchLog({ factory: ADDR.factory, token: token(n), poolId: id(n), quote: ZeroAddress, block: 50_000 + n, time: timeOf(50_000 + n), tx: tx(n) }));
  });
  const chain = fakeChain({ head, timeOf, logs, contracts: contracts([[token(1), 'AAA', 10n ** 27n], [token(2), 'BBB', 10n ** 27n]], [id(1), id(2)]) });
  const lines = [];
  const r = await P.pick({ chain, settings: readBacktestSettings({ BT_MIN_SWAPS: '4' }), log: (m) => lines.push(m) });
  assert.deepEqual([r.candidates, r.roundTrips, r.low.symbol, r.high.symbol], [1, 1, 'BBB', 'BBB']);
  assert.equal(r.low.netPct, 100);
  assert.ok(lines.some((l) => /^pick: 1 of 2 HYPE-quoted busy pools traded back and forth \(their trades net to under 1% of their token volume, as a volume bot's do\) and are left out$/.test(l)), lines.join('\n'));
  const off = await P.pick({ chain, settings: readBacktestSettings({ BT_MIN_SWAPS: '4', BT_MIN_NET_PCT: '0' }) });
  assert.deepEqual([off.candidates, off.roundTrips, off.low.symbol, off.low.netPct], [2, 0, 'AAA', 0]);
});

test('pick.json: written with bigints as strings, read back as run.js replays a side; a missing side or file is refused', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'bt-pick-'));
  try {
    const file = path.join(tmp, 'out', 'pick.json');
    const low = { token: token(1), symbol: 'AAA', poolId: id(1), hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 5, launchTime: 1_700_000_005, launchTx: tx(1), swaps48h: 120, price: 1e-6, priceBlock: 9, capHype: 1000 };
    P.writePick({ low, high: null }, file);
    assert.match(fs.readFileSync(file, 'utf8'), /"totalSupply": "1000000000000000000000000000"/);
    assert.deepEqual(P.readPick('low', file), { token: token(1), symbol: 'AAA', poolId: id(1), hook: HOOK, tokenDecimals: 18, quoteIsCurrency0: true, totalSupply: 10n ** 27n, launchBlock: 5, launchTime: 1_700_000_005, launchTx: tx(1) });
    assert.throws(() => P.readPick('high', file), /pick\.json has no high pick/);
    assert.throws(() => P.readPick('low', path.join(tmp, 'none.json')), /does not exist: run node scripts\/backtest\/pick\.js first/);
    assert.match(P.describeEntry('low', low), /^pick: low cap  AAA  0x0+1\n {6}pool 0x0+1\n {6}cap 1,000 HYPE, 120 swaps in the last 48 h, launched Nov 15, 2023, 6:13:25 AM PHT$/);
    assert.match(P.describeEntry('high', null), /none/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('the CLI refuses bad arguments and bad settings before it reads anything', () => {
  for (const [argv, re] of [
    [['--bogus'], /unknown argument "--bogus"/], [['--low'], /--low needs a token address, got nothing/], [['--high', 'xyz'], /--high needs a token address, got "xyz"/],
    [['--low', token(1), '--low', token(2)], /--low given twice/],
  ]) assert.throws(() => P.parseArgs(argv), (err) => err instanceof P.UsageError && re.test(err.message), argv.join(' '));
  assert.deepEqual(P.parseArgs(['--high', token(1).toUpperCase().replace('0X', '0x')]), { low: null, high: token(1) });
  for (const [argv, env, re] of [[['--bogus'], {}, /unknown argument/], [[], { BT_MIN_SWAPS: '0' }, /BT_MIN_SWAPS: must be at least 1/]]) {
    const r = spawnSync(process.execPath, ['--import', NO_NETWORK, path.join(ROOT, 'scripts', 'backtest', 'pick.js'), ...argv], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, ...env }, timeout: 30000 });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, re);
    assert.match(r.stderr, /usage: node scripts\/backtest\/pick\.js/);
    assert.equal(r.stdout, '', 'nothing was read');
  }
});

// A token whose answers are as `answers` says; a call it has no answer for reverts. bad: ABI bytes for symbol().
const BAD_UTF8_SYMBOL = `0x${'20'.padStart(64, '0')}${'02'.padStart(64, '0')}${'fffe'.padEnd(64, '0')}`;
function oddContracts(tokens) {
  const real = contracts([]);
  for (const [addr, answers, rawSymbol] of tokens) {
    const iface = rawSymbol ? { parseTransaction: (x) => TOKEN.parseTransaction(x), encodeFunctionResult: (name, v) => (name === 'symbol' ? rawSymbol : TOKEN.encodeFunctionResult(name, v)) } : TOKEN;
    real[addr] = { iface, answers };
  }
  return real;
}

test('describing tokens: one token\'s symbol that reverts or is not UTF-8 gets a short address; one whose hook or supply cannot be read is skipped, never failing the rest', async () => {
  const ok = { symbol: ['AAA'], decimals: [18], totalSupply: [10n ** 27n], hook: [HOOK] };
  const { symbol, ...noSymbol } = ok;
  const { hook, ...noHook } = ok;
  const { totalSupply, ...noSupply } = ok;
  const chain = fakeChain({ contracts: oddContracts([[token(1), ok], [token(2), noSymbol], [token(3), ok, BAD_UTF8_SYMBOL], [token(4), noHook], [token(5), noSupply]]) });
  const out = await LA.describeTokens(chain, { tokens: [token(1), token(2), token(3), token(4), token(5)] });
  assert.deepEqual(out[0], { symbol: 'AAA', tokenDecimals: 18, totalSupply: 10n ** 27n, hook: HOOK });
  for (const k of [1, 2]) assert.deepEqual([out[k].symbol, out[k].hook, out[k].skipped], [`${token(k + 1).slice(0, 6)}…${token(k + 1).slice(-4)}`, HOOK, undefined], `token ${k + 1}`);
  assert.match(out[3].skipped, /^hook\(\) could not be read/);
  assert.match(out[4].skipped, /^totalSupply\(\) could not be read/);
  assert.deepEqual([out[3].token, out[4].token], [token(4), token(5)]);
  await assert.rejects(LA.resolveLaunch(fakeChain({ contracts: oddContracts([[token(4), noHook]]), logs: [launchLog({ factory: ADDR.factory, token: token(4), poolId: id(4), quote: ZeroAddress, block: 5, time: 1_700_000_005, tx: tx(4) })], head: 10 }), { factory: ADDR.factory, token: token(4), toBlock: 10 }), new RegExp(`${token(4)}.*hook\\(\\) could not be read`));
});

test('text from a permissionless token never reaches the terminal with control or bidi characters', () => {
  assert.equal(LA.printable('A\u001b[31mB\u0007\u202eC\u2067D\u0085E\u007fF\u200bG'), 'A[31mBCDEF\u200bG');
  const e = { symbol: 'EVIL\u001b]0;x\u0007\u202e', token: token(1), poolId: id(1), capHype: 5, swaps48h: 120, launchTime: 1_700_000_005 };
  const text = P.describeEntry('low', e);
  assert.doesNotMatch(text, /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/);
  assert.match(text, /EVIL\]0;x/);
});

test('the pick offers no token too young to replay: launched at least BT_DUMP_WINDOW_H + BT_WINDOW_H hours before the head, by its own time; the count dropped is reported; overrides stay', async () => {
  const head = 800_000;
  const timeOf = (n) => 1_700_000_000 + n;
  const age = (h) => head - h * 3600; // the launch block that is h hours old at one block a second
  const logs = [];
  const sqrt = 1000n << 96n;
  const launches = [[1, 'OLD', age(80)], [2, 'EDGE', age(72)], [3, 'YOUNG', age(71)], [4, 'NEW', age(2)]];
  launches.forEach(([n, , block]) => {
    for (const b of [head - 30_000, head - 20_000, head - 10_000]) logs.push(swapLog({ poolManager: ADDR.poolManager, poolId: id(n), block: b, time: timeOf(b), tx: tx(b + n), amount0: -E18, amount1: E18, sqrtPriceX96: sqrt, liquidity: 1n }));
    logs.push(launchLog({ factory: ADDR.factory, token: token(n), poolId: id(n), quote: ZeroAddress, block, time: timeOf(block), tx: tx(n) }));
  });
  const chain = fakeChain({ head, timeOf, logs, contracts: contracts(launches.map(([n, symbol]) => [token(n), symbol, 10n ** 27n]), launches.map(([n]) => id(n))) });
  const lines = [];
  const settings = readBacktestSettings({ BT_MIN_SWAPS: '3' });
  const r = await P.pick({ chain, settings, log: (m) => lines.push(m) });
  assert.deepEqual([r.busy, r.candidates, r.tooYoung], [4, 2, 2]);
  assert.deepEqual([r.low.symbol, r.high.symbol], ['OLD', 'EDGE'], 'exactly 72 h old counts; 71 h does not');
  assert.ok(lines.some((l) => /^pick: launch lookup: group 1 of 1: 4 of 4 found/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /2 of 4 busy pools were launched less than 72 h ago and are left out/.test(l)), lines.join('\n'));
  // A wider window moves the edge: 24 + 72 = 96 h, and none of them is old enough.
  const wide = await P.pick({ chain, settings: readBacktestSettings({ BT_MIN_SWAPS: '3', BT_WINDOW_H: '72' }) });
  assert.deepEqual([wide.candidates, wide.tooYoung, wide.low, wide.high], [0, 4, null, null]);
  // An override is the owner's own choice: no age filter.
  const o = await P.pick({ chain, settings, overrides: { low: token(4), high: null } });
  assert.deepEqual([o.low.symbol, o.low.override], ['NEW', true]);
});

test('the launch lookup reports each group of pool ids: its number, how many were found, how many are left, the calls so far', async () => {
  const ids = Array.from({ length: 95 }, (_, i) => id(i + 1));
  const logs = ids.slice(0, 94).map((p, i) => launchLog({ factory: ADDR.factory, token: token(i + 1), poolId: p, quote: ZeroAddress, block: i < 90 ? 300_000 : 100_000, time: 1_700_000_000 + i, tx: tx(i) }));
  const chain = fakeChain({ head: 350_000, logs });
  const lines = [];
  const found = await LA.findLaunchesByPool(chain, { factory: ADDR.factory, poolIds: ids, toBlock: 350_000, log: (m) => lines.push(m) });
  assert.equal(found.size, 94);
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^launch lookup: group 1 of 2: 90 of 90 found \(90 in all\), 5 pool ids left, 1 calls so far$/);
  assert.match(lines[1], /^launch lookup: group 2 of 2: 4 of 5 found \(94 in all\), 0 pool ids left, 5 calls so far$/);
  await LA.findLaunchesByPool(chain, { factory: ADDR.factory, poolIds: ids.slice(0, 3), toBlock: 350_000 });
});

test('registered pools: those a known hook says exist, from batched poolConfig reads; one whose read fails is kept for the lookup to decide', async () => {
  const HOOK2 = '0x00000000000000000000000000000000000000b3';
  const ids = Array.from({ length: 30 }, (_, i) => id(i + 1));
  const refused = id(4);
  const second = registeredBy([id(2)]);
  const chain = fakeChain({
    contracts: {
      [HOOK]: { iface: HOOK_ABI, answers: { poolConfig: (args) => { if (String(args[0]) === refused) throw new RpcError({ code: -32603, message: 'internal error' }); return [poolConfig(String(args[0]) === id(1))]; } } },
      [HOOK2]: second,
    },
  });
  const sizes = [];
  const batch = chain.batch;
  chain.batch = (reqs) => { sizes.push(reqs.length); return batch(reqs); };
  const got = await LA.registeredPools(chain, { hooks: [HOOK, HOOK2], poolIds: ids.map((x) => x.toUpperCase().replace('0X', '0x')) });
  assert.deepEqual([...got].sort(), [id(1), id(2), refused], 'pool 1 on the first hook, pool 2 on the second, pool 4 unread; the other 27 dropped');
  assert.deepEqual(sizes, [50, 10], 'one read a pool a hook, 50 a batch');
  assert.equal(chain.requests.every((q) => q.method === 'eth_call'), true);
  assert.deepEqual([...(await LA.registeredPools(chain, { hooks: [HOOK], poolIds: [] }))], []);
});

// A short outage of Montra's RPC: its 'nodes' refusal outlasts the client's own retries and reaches the code.
// A launch-lookup group or a swap segment that throws a wait answer waits (30 s, then 60 s) and is asked again.
const nodesError = (msg = 'Elysium\'s nodes cannot be reached right now; try again shortly') => new RpcError({ code: -32005, message: msg, data: { montra: 'nodes' } });
const WAITS = [30_000, 60_000, 60_000, 60_000, 60_000];
function groupLogs() {
  const l = (n, block) => launchLog({ factory: ADDR.factory, token: token(n), poolId: id(n), quote: ZeroAddress, block, time: 1_700_000_000 + n, tx: tx(n) });
  return [l(1, 300_000), l(2, 300_000), l(3, 100_000)];
}
const GROUP_ARGS = { factory: ADDR.factory, poolIds: [id(1), id(2), id(3)], toBlock: 350_000 };

const rangesAsked = (chain) => chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => [Number(r.params[0].fromBlock), Number(r.params[0].toBlock)]);

test('a launch-lookup range refused with a nodes answer is asked again at once in half-size ranges, from the range refused, for only the pools not found', async () => {
  let n = 0; // the group's first query answers (pools 1 and 2), its second (blocks 150,001 to 250,000) is refused once
  const chain = fakeChain({ head: 350_000, logs: groupLogs(), logFault: () => ((n += 1) === 2 ? nodesError() : undefined) });
  const sleeps = [];
  const lines = [];
  const found = await LA.findLaunchesByPool(chain, { ...GROUP_ARGS, sleep: async (ms) => { sleeps.push(ms); }, log: (m) => lines.push(m) });
  assert.deepEqual([...found.keys()].sort(), [id(1), id(2), id(3)], 'every launch found, the ones before the refusal kept');
  assert.deepEqual(sleeps, [], 'a range too slow for the node is cut, not waited for');
  assert.deepEqual(rangesAsked(chain), [[250_001, 350_000], [150_001, 250_000], [200_001, 250_000], [150_001, 200_000], [100_001, 150_000], [50_001, 100_000]]);
  const asked = chain.requests.filter((r) => r.method === 'eth_getLogs').map((r) => r.params[0].topics[3]);
  assert.deepEqual(asked[asked.length - 1], [id(3)], 'the retry names only the pool still left');
  assert.ok(lines.some((l) => /^launch lookup: group 1 of 1: the RPC refused \(.*\), asking for 50000 blocks at a time$/.test(l)), lines.join('\n'));
});

test('a range still refused at 12,500 blocks waits 30 s, then 60 s; six refusals there throw the refusal', async () => {
  assert.deepEqual(S.GROUP_WAIT_MS, WAITS);
  const chain = fakeChain({ head: 350_000, logs: groupLogs(), logFault: () => nodesError() });
  const sleeps = [];
  const lines = [];
  await assert.rejects(LA.findLaunchesByPool(chain, { ...GROUP_ARGS, sleep: async (ms) => { sleeps.push(ms); }, log: (m) => lines.push(m) }), (err) => err.code === -32005 && err.data.montra === 'nodes');
  assert.deepEqual(sleeps, WAITS);
  assert.deepEqual(rangesAsked(chain).map(([from, to]) => to - from + 1), [100_000, 50_000, 25_000, 12_500, 12_500, 12_500, 12_500, 12_500, 12_500]);
  assert.ok(lines.some((l) => /^launch lookup: group 1 of 1: the RPC refused \(.*\), asking again in 30 s \(try 2 of 6\)$/.test(l)), lines.join('\n'));
  let n = 0; // eight refusals, then answers: three cuts, then the five waits in order
  const eighth = fakeChain({ head: 350_000, logs: groupLogs(), logFault: () => ((n += 1) <= 8 ? nodesError() : undefined) });
  const taken = [];
  const found = await LA.findLaunchesByPool(eighth, { ...GROUP_ARGS, sleep: async (ms) => { taken.push(ms); } });
  assert.equal(found.size, 3);
  assert.deepEqual(taken, WAITS);
});

test('the waits start again from 30 s once the lookup has read a range since the last refusal', async () => {
  const refused = new Set([2, 3, 4, 5, 7]); // cut three times, refused at 12,500 (a wait), a range read, refused again
  let n = 0;
  const chain = fakeChain({ head: 350_000, logs: groupLogs(), logFault: () => (refused.has((n += 1)) ? nodesError() : undefined) });
  const sleeps = [];
  const found = await LA.findLaunchesByPool(chain, { ...GROUP_ARGS, sleep: async (ms) => { sleeps.push(ms); } });
  assert.equal(found.size, 3);
  assert.deepEqual(sleeps, [30_000, 30_000]);
});

test('one token\'s launch lookup refused with a nodes answer is asked again at once in half-size ranges', async () => {
  let n = 0; // the first query (blocks 250,001 to 350,000) is refused once
  const chain = fakeChain({ head: 350_000, logs: groupLogs(), logFault: () => ((n += 1) === 1 ? nodesError() : undefined) });
  const found = await LA.findLaunchByToken(chain, { factory: ADDR.factory, token: token(1), toBlock: 350_000, sleep: async () => { throw new Error('no wait for a range that can be cut'); } });
  assert.deepEqual([found.token, found.block], [token(1), 300_000]);
  assert.deepEqual(rangesAsked(chain), [[250_001, 350_000], [300_001, 350_000], [250_001, 300_000]]);
});

test('a launch-lookup error that is not a wait answer throws at once', async () => {
  const chain = fakeChain({ head: 350_000, logs: groupLogs(), logFault: () => new RpcError({ code: -32602, message: 'invalid params' }) });
  const sleeps = [];
  await assert.rejects(LA.findLaunchesByPool(chain, { ...GROUP_ARGS, sleep: async (ms) => { sleeps.push(ms); } }), (err) => err.code === -32602);
  assert.deepEqual(sleeps, []);
});

test('isWaitAnswer: Montra\'s busy answer and its wait-type refusals, nothing else', () => {
  assert.equal(S.isWaitAnswer(busyError()), true);
  assert.equal(S.isWaitAnswer(nodesError()), true);
  // The live shape (real pick runs 2 and 3, 2026-12-10): -32603 with no data, right after the swap scan.
  assert.equal(S.isWaitAnswer(new RpcError({ code: -32603, message: 'Elysium\'s nodes cannot be reached right now; try again shortly' })), true);
  assert.equal(S.isWaitAnswer(new RpcError({ code: -32603, message: 'internal error' })), false, 'another internal error is not a wait answer');
  assert.equal(S.isWaitAnswer(new RpcError({ code: -32602, message: 'invalid params' })), false);
  assert.equal(S.isWaitAnswer(new Error('boom')), false);
});

// The 48 h swap count runs in SEGMENT_BLOCKS segments, each its own scan with its own busy budget; a segment
// whose scan throws Montra's busy answer is scanned again whole.
const { RpcError } = require('../src/rpc/client');
const busyError = () => new RpcError({ code: -32005, message: 'this RPC is busy; try again in a second' });
const segmentOf = (filter) => Math.floor(Number(BigInt(filter.fromBlock)) / P.SEGMENT_BLOCKS);
const SEG_ARGS = { poolManager: ADDR.poolManager, fromBlock: 0, toBlock: 349_999, sinceSec: 0, timeline: null };
function segmentedLogs() {
  const s = (poolId, block, logIndex = 0) => swapLog({ poolManager: ADDR.poolManager, poolId, block, logIndex, time: 1_700_000_000 + block, tx: tx(block * 10 + logIndex), amount0: -E18, amount1: E18, sqrtPriceX96: 1000n << 96n, liquidity: 1n });
  return [s(id(1), 100), s(id(2), 5_000), s(id(1), 15_000), s(id(1), 105_000), s(id(2), 105_000, 3), s(id(2), 105_000, 7), s(id(1), 205_000), s(id(3), 250_000), s(id(2), 305_000), s(id(1), 349_999, 4), s(id(1), 349_999, 9)];
}
const summary = (pools) => [...pools.values()].map((p) => [p.poolId, p.swaps, Number(p.last.blockNumber), Number(p.last.logIndex)]).sort();

test('the 48 h count in 100,000-block segments: more than 4 busy answers in all, never more than 4 in one segment, the same counts as a calm node', async () => {
  assert.equal(P.SEGMENT_BLOCKS, 100_000);
  const calm = await P.countSwapsByPool(fakeChain({ head: 350_000, logs: segmentedLogs() }), SEG_ARGS);
  assert.equal(calm.size, 3);
  const seen = new Map();
  const noisy = fakeChain({ head: 350_000, logs: segmentedLogs(), logFault: (f) => { const n = (seen.get(segmentOf(f)) || 0) + 1; seen.set(segmentOf(f), n); return n <= 2 ? busyError() : undefined; } });
  const sleeps = [];
  const pools = await P.countSwapsByPool(noisy, { ...SEG_ARGS, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(summary(pools), summary(calm));
  assert.deepEqual(sleeps, [], 'no segment needed a re-scan');
  assert.equal([...seen.values()].reduce((a, b) => a + b, 0) > 8, true);
});

test('a segment whose scan throws busy partway is scanned again whole, 30 s later, without counting a swap twice', async () => {
  const calm = await P.countSwapsByPool(fakeChain({ head: 350_000, logs: segmentedLogs() }), SEG_ARGS);
  let n = 0; // segment 1: its first query answers, its next five are busy (the 5th is past the scan's budget of 4)
  const chain = fakeChain({ head: 350_000, logs: segmentedLogs(), logFault: (f) => (segmentOf(f) === 1 && (n += 1) >= 2 && n <= 6 ? busyError() : undefined) });
  const sleeps = [];
  const pools = await P.countSwapsByPool(chain, { ...SEG_ARGS, sleep: async (ms) => { sleeps.push(ms); } });
  assert.deepEqual(sleeps, [30_000]);
  assert.deepEqual(summary(pools), summary(calm), 'segment 1 was counted once');
  assert.equal(pools.get(id(2)).swaps, 4);
});

test('a segment still busy after 5 more tries throws the busy answer; another error throws at once', async () => {
  let n = 0;
  const chain = fakeChain({ head: 350_000, logs: segmentedLogs(), logFault: (f) => (segmentOf(f) === 2 && (n += 1) >= 2 ? busyError() : undefined) });
  const sleeps = [];
  await assert.rejects(P.countSwapsByPool(chain, { ...SEG_ARGS, sleep: async (ms) => { sleeps.push(ms); } }), (err) => err.code === -32005 && /busy/.test(err.message));
  assert.deepEqual(sleeps, [30_000, 60_000, 60_000, 60_000, 60_000]);
  const other = fakeChain({ head: 350_000, logs: segmentedLogs(), logFault: (f) => (segmentOf(f) === 1 ? new RpcError({ code: -32602, message: 'invalid params' }) : undefined) });
  const slept = [];
  await assert.rejects(P.countSwapsByPool(other, { ...SEG_ARGS, sleep: async (ms) => { slept.push(ms); } }), (err) => err.code === -32602);
  assert.deepEqual(slept, []);
});

test('a segment hit by a nodes refusal is scanned again whole, 30 s later, with exact counts', async () => {
  const calm = await P.countSwapsByPool(fakeChain({ head: 350_000, logs: segmentedLogs() }), SEG_ARGS);
  let n = 0; // segment 1: its first query answers, its second is refused with 'nodes' (no halving: not a busy answer)
  const chain = fakeChain({ head: 350_000, logs: segmentedLogs(), logFault: (f) => (segmentOf(f) === 1 && (n += 1) === 2 ? nodesError() : undefined) });
  const sleeps = [];
  const lines = [];
  const pools = await P.countSwapsByPool(chain, { ...SEG_ARGS, sleep: async (ms) => { sleeps.push(ms); }, log: (m) => lines.push(m) });
  assert.deepEqual(sleeps, [30_000]);
  assert.deepEqual(summary(pools), summary(calm), 'no swap counted twice');
  assert.ok(lines.some((l) => /^pick: segment 2\/4: the RPC refused \(.*\), asking again in 30 s \(try 2 of 6\)$/.test(l)), lines.join('\n'));
});

test('a segment refused past its tries throws the refusal, after the 30 s and four 60 s waits', async () => {
  const chain = fakeChain({ head: 350_000, logs: segmentedLogs(), logFault: (f) => (segmentOf(f) === 2 ? nodesError() : undefined) });
  const sleeps = [];
  await assert.rejects(P.countSwapsByPool(chain, { ...SEG_ARGS, sleep: async (ms) => { sleeps.push(ms); } }), (err) => err.data && err.data.montra === 'nodes');
  assert.deepEqual(sleeps, WAITS);
});

test('one progress line per segment: its number, the swaps counted so far, and the calls made', async () => {
  const chain = fakeChain({ head: 350_000, logs: segmentedLogs() });
  const lines = [];
  await P.countSwapsByPool(chain, { ...SEG_ARGS, log: (m) => lines.push(m) });
  assert.equal(lines.length, 4);
  assert.deepEqual(lines.map((l) => l.match(/segment (\d+)\/(\d+)/).slice(1, 3).join('/')), ['1/4', '2/4', '3/4', '4/4']);
  assert.match(lines[0], /pick: segment 1\/4: 3 swaps so far, 10 calls/);
  assert.match(lines[3], /11 swaps so far, 35 calls/);
});
