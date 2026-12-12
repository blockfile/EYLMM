'use strict';
const { ZeroAddress, toQuantity } = require('ethers');
const { gasRouteFor } = require('../funding/gas');
const { quoteRoute } = require('../montra/universal');

// What an amount of HYPE is worth in a pool's quote, read from the chain at a block: the quiet
// swap's HYPE cap in quote units on a pool whose quote is not HYPE. Read-only (the quoter, by
// eth_call). The route is the gas top-up's (quote → HYPE), walked backwards. It throws when there
// is no such route: the caller then makes no quiet swap, never an uncapped one.
async function hypeQuoteReader(rpc, poolInfo, { config = { gas: { route: null } }, routeFor = gasRouteFor, quote = quoteRoute } = {}) {
  if (poolInfo.quoteIsNative) return async ({ hypeRaw }) => hypeRaw;
  const toHype = await routeFor({ rpc, poolInfo, config });
  if (!toHype?.length || toHype.at(-1).intermediateCurrency !== ZeroAddress) {
    throw new Error(`no read-only route between HYPE and ${poolInfo.quoteSymbol}`);
  }
  const fromHype = toHype.map((leg, i) => ({
    ...leg, intermediateCurrency: i === 0 ? poolInfo.quote : toHype[i - 1].intermediateCurrency,
  })).reverse();
  return ({ blockNumber, hypeRaw }) => quote(rpc, poolInfo.addresses.quoter, {
    currencyIn: ZeroAddress, path: fromHype, amountIn: hypeRaw, blockTag: toQuantity(blockNumber),
  });
}

// The reader in the shape the agent takes it (createAgent's paperHypeQuote): the route is found on
// the first use, once the agent has resolved the pool, and found again after a failure.
function lazyHypeQuote(rpc, options) {
  let reader = null;
  return async ({ poolInfo, blockNumber, hypeRaw }) => {
    if (!reader) reader = await hypeQuoteReader(rpc, poolInfo, options);
    return reader({ blockNumber, hypeRaw });
  };
}

module.exports = { hypeQuoteReader, lazyHypeQuote };
