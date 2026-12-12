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
  const w = poolWorld({
    latest: BLOCK0 + 5, sqrtPriceX96: 2n * 2n ** 96n, tick: -1200, activeLiquidity: 123n, totalFee: 20_000, creatorFee: 15_000, buyFee: 40_000, earlyBuyFeeUntil: 1_800_000_300,
    seedLiquidity: 77n, seedTickLower: -1800, seedTickUpper: 600,
    lpFeePips: 5_000, lpStage: 4, lpLineTick: -1000, liquiditySealed: false, liquidityPolicy: ZeroAddress,
    coreProtocolFeeZeroForOne: 10, coreProtocolFeeOneForZero: 15,
  });
  const pool = await resolvePool(w.rpc, { registry: A.registry, token: TOKEN_ADDR });
  w.rpc.calls.length = 0;
  const r = await readPool(w.rpc, pool);
  assert.deepEqual(r, {
    blockNumber: BLOCK0 + 5,
    blockTime: timeOf(BLOCK0 + 5),
    baseFeePerGas: 500_000_000n,
    sqrtPriceX96: 2n * 2n ** 96n,
    tick: -1200,
    activeLiquidity: 123n,
    totalFee: 20_000,
    creatorFee: 15_000,
    buyFee: 40_000,
    earlyBuyFeeUntil: 1_800_000_300,
    lpFeePips: 5_000,
    lpStage: 4,
    lpLineTick: -1000,
    liquiditySealed: false,
    liquidityPolicy: ZeroAddress,
    coreProtocolFeeZeroForOne: 10,
    coreProtocolFeeOneForZero: 15,
    seedLiquidity: 77n,
    seedTickLower: -1800,
    seedTickUpper: 600,
    mid: 0.25, // quote is currency0: 4 tokens per quote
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
