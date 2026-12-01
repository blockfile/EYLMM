'use strict';

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

// One shared poller: every waiting hash is checked in one batched request per
// interval, so 25 wallets in flight cost one request every 750 ms, not 25.
function createReceipts({ rpc, intervalMs = 750, batchMax = 50, sleep = defaultSleep, now = Date.now, timeoutMs = 180_000 } = {}) {
  const waiting = new Map(); // hash -> [{ resolve, reject, deadline }]
  let loop = null;

  function wait(hash, opts = {}) {
    const deadline = now() + (opts.timeoutMs ?? timeoutMs);
    return new Promise((resolve, reject) => {
      const list = waiting.get(hash) || [];
      list.push({ resolve, reject, deadline });
      waiting.set(hash, list);
      if (!loop) loop = run().finally(() => { loop = null; });
    });
  }

  async function run() {
    while (waiting.size) {
      const hashes = [...waiting.keys()].slice(0, batchMax);
      let results;
      try {
        results = await rpc.batch(hashes.map((h) => ({ method: 'eth_getTransactionReceipt', params: [h] })));
      } catch {
        results = hashes.map(() => ({ result: null }));
      }
      const t = now();
      hashes.forEach((h, i) => {
        const list = waiting.get(h);
        if (!list) return;
        const receipt = results[i] && results[i].result;
        if (receipt) {
          waiting.delete(h);
          list.forEach((w) => w.resolve(receipt));
          return;
        }
        const keep = list.filter((w) => {
          if (t >= w.deadline) { w.reject(new Error(`no receipt for ${h} after waiting`)); return false; }
          return true;
        });
        if (keep.length) waiting.set(h, keep); else waiting.delete(h);
      });
      if (waiting.size) await sleep(intervalMs);
    }
  }

  return { wait };
}

module.exports = { createReceipts };
