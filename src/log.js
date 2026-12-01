'use strict';

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };
// A last fence for "no key material in logs": fields with these names are never written.
const SECRET = /^(privateKey|mnemonic|passphrase|keystorePassphrase|tradingPrivateKey|feePrivateKey|anthropicApiKey|operatorApiKey|apiKey|x-api-key)$/i;

function serialize(data) {
  return JSON.stringify(data, (k, v) => {
    if (k && SECRET.test(k)) return '[redacted]';
    if (typeof v === 'bigint') return v.toString();
    if (v instanceof Error) return { name: v.name, message: v.message, ...(v.code !== undefined ? { code: v.code } : {}) };
    return v;
  });
}

// One line per call: `<ISO time> <LEVEL> [<name>] <message> <json data>`.
function createLog({ name, level = 'info', write = (line) => process.stdout.write(`${line}\n`), now = () => new Date() } = {}) {
  if (!Object.hasOwn(LEVELS, level)) throw new Error(`log level must be one of ${Object.keys(LEVELS).join(', ')}, got "${level}"`);
  const floor = LEVELS[level];
  const at = (lvl) => (message, data) => {
    if (LEVELS[lvl] < floor) return;
    const tail = data === undefined ? '' : ` ${serialize(data)}`;
    write(`${now().toISOString()} ${lvl.toUpperCase()} [${name}] ${message}${tail}`);
  };
  return { debug: at('debug'), info: at('info'), warn: at('warn'), error: at('error') };
}

module.exports = { createLog, LEVELS };
