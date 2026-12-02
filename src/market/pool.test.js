'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { ZeroAddress, getAddress, toQuantity } = require('ethers');
const { resolvePool, readPool, readBalances, quoteExactInAt } = require('./pool');
const { ROUTER } = require('../montra/abi');
const { A } = require('../../test/helpers/montra');
const { poolWorld, POOL_ID, TOKEN_ADDR, BLOCK0, timeOf } = require('../../test/helpers/pool');

const WALLET = '0x00000000000000000000000000000000000000AA';
const calls = (rpc, method) => rpc.calls.filter((c) => c.method === method);

test('resolvePool reads the key, hook, pool id, quote side, symbols, decimals and every Montra address', async () => {
  const w = poolWorld({ tokenSymbol: 'MOONTRA', quoteSymbol: 'MONTRA', quoteDecimals: 18 });
  const p = await resolvePool(w.rpc, { registry: A.registry.toLowerCase(), token: TOKEN_ADDR.toLowerCase() });
  assert.deepEqual(p, {
    token: TOKEN_ADDR,
    hook: A.hook,
    poolId: POOL_ID,
    key: { currency0: A.montra, currency1: TOKEN_ADDR, fee: 0x800000, tickSpacing: 200, hooks: A.hook },
    quote: A.montra,
    quoteIsNative: false,
    quoteIsCurrency0: true,
    tokenDecimals: 18,
    quoteDecimals: 18,
    quoteSymbol: 'MONTRA',
    tokenSymbol: 'MOONTRA',
    addresses: { lens: A.lens, router: A.router, poolManager: A.poolManager, quoter: A.quoter, universalRouter: A.universalRouter, permit2: A.permit2, factory: A.factory },
  });
});

test('a native HYPE quote is ZeroAddress, symbol HYPE, 18 decimals, and no ERC-20 read of it', async () => {
  const w = poolWorld({ quote: ZeroAddress });
  const p = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  assert.equal(p.quote, ZeroAddress);
  assert.equal(p.quoteIsNative, true);
  assert.equal(p.quoteIsCurrency0, true);
  assert.equal(p.quoteSymbol, 'HYPE');
  assert.equal(p.quoteDecimals, 18);
  assert.ok(!calls(w.rpc, 'eth_call').some((c) => getAddress(c.params[0].to) === ZeroAddress));
});

test('a quote that sorts after the token makes the token currency0', async () => {
  const p = await resolvePool(poolWorld({ quote: A.kntq, quoteDecimals: 6, quoteSymbol: 'KNTQ' }).rpc, { registry: A.registry, token: TOKEN_ADDR });
  assert.equal(p.quoteIsCurrency0, false);
  assert.equal(p.key.currency0, TOKEN_ADDR);
  assert.equal(p.quoteDecimals, 6);
  assert.equal(p.quoteSymbol, 'KNTQ');
});

test('resolvePool refuses a hook the registry does not name, and a token that is not a Montra launch', async () => {
  const w = poolWorld({ knownHook: '0x0000000000000000000000000000000000000f09' });
  await assert.rejects(resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR }), /is not a hook Montra's registry names/);
  await assert.rejects(resolvePool(poolWorld().rpc, { registry: A.registry, token: A.kntq }), /execution reverted/);
});

test('readPool reads the latest block, then poolView pinned to that block number', async () => {
  const w = poolWorld({ latest: BLOCK0 + 5, sqrtPriceX96: 2n * 2n ** 96n, tick: -1200, activeLiquidity: 123n, totalFee: 20_000, creatorFee: 15_000, buyFee: 40_000, earlyBuyFeeUntil: 1_800_000_300 });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  w.rpc.calls.length = 0;
  const r = await readPool(w.rpc, pool);
  assert.deepEqual(r, {
    blockNumber: BLOCK0 + 5,
    blockTime: timeOf(BLOCK0 + 5),
    sqrtPriceX96: 2n * 2n ** 96n,
    tick: -1200,
    activeLiquidity: 123n,
    totalFee: 20_000,
    creatorFee: 15_000,
    buyFee: 40_000,
    earlyBuyFeeUntil: 1_800_000_300,
    mid: 0.25, // quote is currency0: 4 tokens per quote
    tickSpacing: 200, poolLpFee: 0, lpFee: 0, stage: 0, lpLineTick: 0, lpLineHeldSeconds: 0, lpLineHoldSeconds: 0, seedLiquidity: 0n, seedTickLower: 0, seedTickUpper: 0, liquiditySealed: false, liquidityPolicy: '0x0000000000000000000000000000000000000000', baseFeePerGas: 500000000n,
  });
  assert.deepEqual(w.rpc.calls.map((c) => c.method), ['eth_getBlockByNumber', 'eth_call']);
  assert.deepEqual(w.rpc.calls[0].params, ['latest', false]);
  assert.equal(w.rpc.calls[1].params[1], toQuantity(BLOCK0 + 5));
});

test('readPool at a given block number reads that block', async () => {
  const w = poolWorld({ latest: BLOCK0 + 9 });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  w.rpc.calls.length = 0;
  const r = await readPool(w.rpc, pool, { blockTag: BLOCK0 + 2 });
  assert.equal(r.blockNumber, BLOCK0 + 2);
  assert.equal(r.blockTime, timeOf(BLOCK0 + 2));
  assert.equal(w.rpc.calls[0].params[0], toQuantity(BLOCK0 + 2));
  await assert.rejects(readPool(w.rpc, pool, { blockTag: BLOCK0 + 99 }), /no block/);
});

test('readBalances reads quote, token and HYPE; a native quote is the HYPE balance', async () => {
  const erc = poolWorld({ balances: { [A.montra]: { [WALLET]: 500n }, [TOKEN_ADDR]: { [WALLET]: 70n } }, hype: { [WALLET]: 9n } });
  const pool = await resolvePool(erc.rpc, { registry: A.registry, token: TOKEN_ADDR });
  assert.deepEqual(await readBalances(erc.rpc, pool, WALLET), { quoteRaw: 500n, tokenRaw: 70n, hypeRaw: 9n });
  const nat = poolWorld({ quote: ZeroAddress, balances: { [TOKEN_ADDR]: { [WALLET]: 70n } }, hype: { [WALLET]: 9n } });
  const npool = await resolvePool(nat.rpc, { registry: A.registry, token: TOKEN_ADDR });
  nat.rpc.calls.length = 0;
  assert.deepEqual(await readBalances(nat.rpc, npool, WALLET, { blockTag: BLOCK0 }), { quoteRaw: 9n, tokenRaw: 70n, hypeRaw: 9n });
  assert.ok(nat.rpc.calls.every((c) => c.params[1] === toQuantity(BLOCK0)), 'every read at the given block');
});

test('quoteExactInAt: a buy spends the quote side, a sell the token side, at the given block', async () => {
  const seen = [];
  const w = poolWorld({ quoteOut: (zeroForOne, amountIn) => { seen.push({ zeroForOne, amountIn }); return amountIn * 2n; } });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  w.rpc.calls.length = 0;
  assert.equal(await quoteExactInAt(w.rpc, pool, { side: 'buy', amountInRaw: 10n, blockTag: BLOCK0 }), 20n);
  assert.equal(await quoteExactInAt(w.rpc, pool, { side: 'sell', amountInRaw: 7n }), 14n);
  assert.deepEqual(seen, [{ zeroForOne: true, amountIn: 10n }, { zeroForOne: false, amountIn: 7n }]); // quote is currency0
  assert.equal(w.rpc.calls[0].params[1], toQuantity(BLOCK0));
  assert.equal(w.rpc.calls[1].params[1], 'latest');
  const key = ROUTER.decodeFunctionData('quoteExactIn', w.rpc.calls[0].params[0].data)[0];
  assert.equal(key.hooks, A.hook);
  assert.equal(await quoteExactInAt(w.rpc, pool, { side: 'buy', amountInRaw: 0n }), 0n);
  assert.equal(w.rpc.calls.length, 2, 'zero in makes no call');
  await assert.rejects(quoteExactInAt(w.rpc, pool, { side: 'hold', amountInRaw: 1n }), /side must be buy or sell/);
});

test('readPool also returns the LP stage and fees, the LP line, the seed, the pool checks and the block\'s base fee (stage 3 spec §A6 step 3)', async () => {
  const w = poolWorld({
    latest: BLOCK0 + 5, stage: 4, lpFee: 3000, poolLpFee: 3000, lpLineTick: 120200, lpLineHeldSeconds: 600, lpLineHoldSeconds: 600,
    seedLiquidity: 205600513195795932137885n, seedTickLower: -887200, seedTickUpper: 169800, liquiditySealed: false,
  });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  const r = await readPool(w.rpc, pool);
  assert.deepEqual(
    [r.tickSpacing, r.stage, r.lpFee, r.poolLpFee, r.lpLineTick, r.lpLineHeldSeconds, r.lpLineHoldSeconds, r.seedLiquidity, r.seedTickLower, r.seedTickUpper, r.liquiditySealed, r.liquidityPolicy, r.baseFeePerGas],
    [200, 4, 3000, 3000, 120200, 600, 600, 205600513195795932137885n, -887200, 169800, false, '0x0000000000000000000000000000000000000000', 500000000n],
  );
});

test('readPool\'s stage 3 fields have the types their readers need: ticks, fees, the stage and the LP line as whole Numbers (ethers decodes int24 and uint24 as bigint), the seed and the base fee as bigints (Task 12 amendment)', async () => {
  const policy = '0x00000000000000000000000000000000000000AB'; // checksummed: the read returns it lowercased
  const w = poolWorld({
    latest: BLOCK0 + 5, stage: 2, lpFee: 2500, poolLpFee: 2400, lpLineTick: -120200, lpLineHeldSeconds: 12, lpLineHoldSeconds: 600,
    seedLiquidity: 7n, seedTickLower: -169800, seedTickUpper: 887200, liquiditySealed: true, liquidityPolicy: policy,
  });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  const r = await readPool(w.rpc, pool);
  for (const k of ['tickSpacing', 'stage', 'lpFee', 'poolLpFee', 'lpLineTick', 'lpLineHeldSeconds', 'lpLineHoldSeconds', 'seedTickLower', 'seedTickUpper']) {
    assert.equal(typeof r[k], 'number', `${k} is a Number`);
    assert.ok(Number.isInteger(r[k]), `${k} is whole`);
  }
  assert.deepEqual([r.lpFee, r.poolLpFee, r.seedTickLower, r.seedTickUpper, r.lpLineTick], [2500, 2400, -169800, 887200, -120200]);
  assert.equal(typeof r.seedLiquidity, 'bigint');
  assert.equal(typeof r.baseFeePerGas, 'bigint');
  assert.equal(r.liquiditySealed, true);
  assert.equal(r.liquidityPolicy, policy.toLowerCase());
});

test('readPool reads a block with no base fee as baseFeePerGas null (a paper landing then waits)', async () => {
  const w = poolWorld({
    latest: BLOCK0 + 5,
    extra: { eth_getBlockByNumber: () => ({ number: toQuantity(BLOCK0 + 5), timestamp: toQuantity(timeOf(BLOCK0 + 5)) }) },
  });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  assert.equal((await readPool(w.rpc, pool)).baseFeePerGas, null);
});
