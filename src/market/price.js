'use strict';
const { formatUnits, parseUnits, keccak256, toUtf8Bytes } = require('ethers');

// Raw (bigint, base units) → a JS number in whole units. Prices and P&L are numbers; amounts on
// chain stay bigint.
function toNum(raw, decimals) {
  return Number(formatUnits(BigInt(raw), decimals));
}

// The shortest round-trip digits of a finite number, written as a plain decimal string: String()
// gives exponent form for very large and very small values, which the decimal check and parseUnits
// reject. The digits are exactly those String() chose, so truncating them never rounds up.
function plainDecimal(n) {
  const s = String(n);
  const m = /^(-?)(\d+)(?:\.(\d+))?e([+-]\d+)$/.exec(s);
  if (!m) return s;
  const [, sign, int, frac = '', exp] = m;
  const digits = int + frac;
  const point = int.length + Number(exp);
  if (point <= 0) return `${sign}0.${'0'.repeat(-point)}${digits}`;
  if (point >= digits.length) return `${sign}${digits}${'0'.repeat(point - digits.length)}`;
  return `${sign}${digits.slice(0, point)}.${digits.slice(point)}`;
}

// A decimal string or a number → raw base units. Digits past `decimals` are cut (toward zero),
// never rounded up: a raw amount must not exceed what the decimal says.
function toRaw(value, decimals) {
  let s;
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error(`toRaw: not a finite number: ${value}`);
    s = plainDecimal(value);
  } else {
    s = String(value).trim();
    if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`toRaw: not a decimal: "${value}"`);
  }
  const [whole, frac = ''] = s.split('.');
  const kept = frac.slice(0, decimals);
  return parseUnits(kept ? `${whole}.${kept}` : whole, decimals);
}

// Mid price, quote per token in whole units, from the pool's sqrtPriceX96 (spec 3 step 3).
// sqrtPriceX96² / 2¹⁹² is currency1 per currency0 in raw units; scaling by 10^(tokenDec − quoteDec)
// gives whole units either way round.
function midFromSqrt(sqrtPriceX96, poolInfo) {
  const s = Number(BigInt(sqrtPriceX96)) / 2 ** 96;
  const raw1per0 = s * s;
  const scale = 10 ** (poolInfo.tokenDecimals - poolInfo.quoteDecimals);
  return poolInfo.quoteIsCurrency0 ? scale / raw1per0 : raw1per0 * scale;
}

// Price impact in bps: the shortfall beyond the fee (spec 3 step 5):
//   1e4 × (1 − out / (in × p × (1 − totalFee/1e6)))
// p is mid in the trade's direction: tokens per quote (1/mid) for a buy, quote per token (mid) for
// a sell. All in whole units. Zero input has no impact.
function impactBps({ side, amountInRaw, amountOutRaw, mid, totalFee, poolInfo }) {
  if (side !== 'buy' && side !== 'sell') throw new Error(`impactBps: side must be buy or sell, got "${side}"`);
  if (!(mid > 0)) throw new Error(`impactBps: mid must be above 0, got ${mid}`);
  if (BigInt(amountInRaw) === 0n) return 0;
  const buy = side === 'buy';
  const amountIn = toNum(amountInRaw, buy ? poolInfo.quoteDecimals : poolInfo.tokenDecimals);
  const amountOut = toNum(amountOutRaw, buy ? poolInfo.tokenDecimals : poolInfo.quoteDecimals);
  const p = buy ? 1 / mid : mid;
  return 1e4 * (1 - amountOut / (amountIn * p * (1 - totalFee / 1e6)));
}

// The price move, in bps, of a trade whose fill had `impactBps` of slippage against the mid before it
// (fee excluded). In constant liquidity the average fill is the geometric mean of the price before and
// after the trade, so the mid moves by (1 + i/1e4)^2 - 1: about twice the slippage (support spec 4.3).
// A negative impact is no move (0); an impact that is not a number stays unknown (NaN).
function priceMoveBps(impact) {
  if (typeof impact !== 'number' || !Number.isFinite(impact)) return NaN;
  return ((1 + Math.max(0, impact) / 1e4) ** 2 - 1) * 1e4;
}

// How a trader appears in the API and to Claude: 't_' + the first 10 hex characters of
// keccak256 of the lowercased address string. Never the address itself.
function shortHash(address) {
  if (!address) return null;
  return `t_${keccak256(toUtf8Bytes(String(address).toLowerCase())).slice(2, 12)}`;
}

// A raw amount from a stored string, a number or a bigint; a missing one is 0.
const big = (x) => BigInt(x ?? 0);

module.exports = { big, toNum, toRaw, midFromSqrt, impactBps, priceMoveBps, shortHash };
