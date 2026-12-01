'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createScheduler } = require('./scheduler');
const { fakeClock } = require('../../test/helpers/clock');

async function drain(s, kinds) {
  await Promise.all(kinds.map(([kind, prio]) => s.acquire(kind, prio)));
  return s.sentLog();
}

test('sends are at least gapMs apart', async () => {
  const c = fakeClock(0);
  const s = createScheduler({ now: c.now, sleep: c.sleep });
  const log = await drain(s, [['trade'], ['trade'], ['trade']]);
  assert.deepEqual(log.map((e) => e.at), [0, 3100, 6200]);
});

test('no more than perMin sends in any rolling minute', async () => {
  const c = fakeClock(0);
  const s = createScheduler({ perMin: 18, gapMs: 1, now: c.now, sleep: c.sleep });
  const log = await drain(s, Array.from({ length: 19 }, () => ['trade']));
  assert.equal(log.length, 19);
  assert.ok(log[18].at - log[0].at >= 60_000, `19th at ${log[18].at}`);
  for (let i = 18; i < log.length; i++) assert.ok(log[i].at - log[i - 18].at >= 60_000);
});

test('approvals are capped at approvalsPerMin, trades are not held back by them', async () => {
  const c = fakeClock(0);
  const s = createScheduler({ perMin: 18, gapMs: 1, approvalsPerMin: 9, now: c.now, sleep: c.sleep });
  const log = await drain(s, [...Array.from({ length: 10 }, () => ['approval']), ['trade']]);
  const approvals = log.filter((e) => e.kind === 'approval');
  assert.ok(approvals[9].at - approvals[0].at >= 60_000);
  const trade = log.find((e) => e.kind === 'trade');
  assert.ok(trade.at < 60_000, 'the trade went out before the 10th approval');
});

test('plain transfers are capped at transfersPerMin', async () => {
  const c = fakeClock(0);
  const s = createScheduler({ perMin: 18, gapMs: 1, transfersPerMin: 10, now: c.now, sleep: c.sleep });
  const log = await drain(s, Array.from({ length: 11 }, () => ['transfer']));
  assert.ok(log[10].at - log[0].at >= 60_000);
});

test('priority 0 is served before queued priority 1', async () => {
  const c = fakeClock(0);
  const s = createScheduler({ gapMs: 1000, now: c.now, sleep: c.sleep });
  const order = [];
  const p = [
    s.acquire('transfer', 1).then(() => order.push('t1')),
    s.acquire('transfer', 1).then(() => order.push('t2')),
    s.acquire('trade', 0).then(() => order.push('buy')),
  ];
  await Promise.all(p);
  assert.deepEqual(order, ['t1', 'buy', 't2']);
});

// A clock whose sleep resolves only when the test moves time forward, so a
// test can queue a request while the pump is asleep.
function steppedClock(start = 0) {
  let t = start;
  const waiters = []; // { at, resolve }
  const settle = () => new Promise((r) => setImmediate(r));
  return {
    now: () => t,
    sleep: (ms) => new Promise((resolve) => waiters.push({ at: t + ms, resolve })),
    async advanceTo(to) {
      for (;;) {
        await settle();
        const due = waiters.filter((w) => w.at <= to).sort((a, b) => a.at - b.at);
        if (!due.length) break;
        const next = due[0];
        waiters.splice(waiters.indexOf(next), 1);
        t = Math.max(t, next.at);
        next.resolve();
      }
      t = to;
      await settle();
    },
  };
}

test('a priority-0 request queued during a long sleep is granted at its gap, not at the sleep end', async () => {
  const c = steppedClock(0);
  const s = createScheduler({ perMin: 100, gapMs: 3100, transfersPerMin: 1, now: c.now, sleep: c.sleep });
  await s.acquire('transfer', 1); // t = 0
  let secondAt = null;
  s.acquire('transfer', 1).then(() => { secondAt = c.now(); }); // held to 60 s by the transfer cap
  await c.advanceTo(1000);
  let buyAt = null;
  s.acquire('trade', 0).then(() => { buyAt = c.now(); }); // eligible at 3100
  await c.advanceTo(3100);
  assert.equal(buyAt, 3100, `buy granted at ${buyAt}`);
  await c.advanceTo(60_000);
  assert.equal(secondAt, 60_000);
});

test('a priority-0 item due within gapMs is waited for, not beaten by a priority-1 item eligible now', async () => {
  const c = steppedClock(0);
  const s = createScheduler({ perMin: 100, gapMs: 3100, approvalsPerMin: 1, now: c.now, sleep: c.sleep });
  await s.acquire('approval', 1); // t = 0, uses the minute's one approval slot
  s.acquire('trade', 1); // eligible at the 3100 gap
  await c.advanceTo(3100);
  await c.advanceTo(59_000);
  let approvalAt = null;
  let transferAt = null;
  s.acquire('approval', 0).then(() => { approvalAt = c.now(); }); // eligible at 60000, 1 s from now
  s.acquire('transfer', 1).then(() => { transferAt = c.now(); }); // eligible now
  await c.advanceTo(200_000);
  assert.equal(approvalAt, 60_000, `approval granted at ${approvalAt}`);
  assert.ok(transferAt >= approvalAt + 3100, `transfer at ${transferAt}`);
});
