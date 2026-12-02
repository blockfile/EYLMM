'use strict';

// One scheduler per process. Every send attempt, retries included, from every
// job and user, takes a slot here first. These are ELYMM's own brakes. Since
// its docs of 2026-12-03, the Montra RPC has had no per-account or
// per-connection send budget and no lanes. Sends are limited across everyone
// (96 on their way, 50 begun a second), and every attempt, refused or not,
// counts against the connection's read budget of 6,000 a minute (docs
// 2026-12-03 2517, 2520). The approval and transfer caps are ELYMM's own pacing.

const WINDOW_MS = 60_000;
const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createScheduler({ perMin = 18, gapMs = 3100, approvalsPerMin = 9, transfersPerMin = 10, now = Date.now, sleep = defaultSleep } = {}) {
  const sent = []; // { at, kind }, oldest first, pruned to the rolling minute
  const history = []; // every send, never pruned, for sentLog()
  const queue = []; // { kind, priority, seq, resolve }
  let seq = 0;
  let pumping = false;
  let wake = null; // resolves the pump's sleep early when a request arrives

  function capFor(kind) {
    if (kind === 'approval') return approvalsPerMin;
    if (kind === 'transfer') return transfersPerMin;
    return Infinity;
  }

  function prune(t) {
    while (sent.length && t - sent[0].at >= WINDOW_MS) sent.shift();
  }

  function earliest(kind, t) {
    let at = t;
    const last = sent[sent.length - 1];
    if (last) at = Math.max(at, last.at + gapMs);
    if (sent.length >= perMin) at = Math.max(at, sent[sent.length - perMin].at + WINDOW_MS);
    const cap = capFor(kind);
    if (cap !== Infinity) {
      const same = sent.filter((s) => s.kind === kind);
      if (same.length >= cap) at = Math.max(at, same[same.length - cap].at + WINDOW_MS);
    }
    return at;
  }

  // Priority 0 first. An eligible priority-0 item is granted now, earliest-queued
  // first. A priority-0 item due within gapMs is waited for rather than giving
  // the slot to a priority-1 item now. Otherwise the earliest slot wins, with
  // priority and then queue order breaking ties.
  function choose(t) {
    const ready = queue.map((item) => ({ item, at: earliest(item.kind, t) })); // queue is in seq order
    const p0 = ready.filter((r) => r.item.priority === 0);
    const p0Now = p0.find((r) => r.at <= t);
    if (p0Now) return p0Now;
    const p0Soon = p0.filter((r) => r.at <= t + gapMs).sort((a, b) => a.at - b.at || a.item.seq - b.item.seq)[0];
    if (p0Soon) return p0Soon;
    let best = null;
    for (const r of ready) {
      if (!best || r.at < best.at || (r.at === best.at && (r.item.priority < best.item.priority || (r.item.priority === best.item.priority && r.item.seq < best.item.seq)))) {
        best = r;
      }
    }
    return best;
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (queue.length) {
        const t = now();
        prune(t);
        const best = choose(t);
        if (best.at > t) {
          // Sleep until the slot, but wake early if a request arrives and may change the choice.
          await Promise.race([sleep(best.at - t), new Promise((r) => { wake = r; })]);
          wake = null;
          continue;
        }
        queue.splice(queue.indexOf(best.item), 1);
        sent.push({ at: t, kind: best.item.kind });
        history.push({ at: t, kind: best.item.kind });
        best.item.resolve();
      }
    } finally {
      pumping = false;
    }
  }

  function acquire(kind = 'trade', priority = 1) {
    return new Promise((resolve) => {
      queue.push({ kind, priority, seq: seq++, resolve });
      if (wake) wake();
      pump();
    });
  }

  return { acquire, sentLog: () => history.map((s) => ({ ...s })) };
}

module.exports = { createScheduler };
