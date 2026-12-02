'use strict';
const { getAddress } = require('ethers');

// Whether two addresses are the same account: both set, and equal once checksummed (so case does
// not matter). getAddress throws on anything that is not an address.
const sameAddress = (a, b) => Boolean(a && b) && getAddress(a) === getAddress(b);

module.exports = { sameAddress };
