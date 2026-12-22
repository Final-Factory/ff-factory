// w10144: a worker that stopped with "blocked on the follow-up I handed up" carries on by itself once that follow-up is
// filed and finishes (or is dropped): w6806's worker da3eb6a7 handed up w9587 on 2026-12-05 and stopped waiting on it;
// w9587 was filed 12 days later on 2026-12-17 and closed PASS 5 min after, but nothing tied w6806's wait to w9587 or
// resumed da3eb6a7 (the 3-day REPORTED_WAIT_MS cutoff skipped it, and drops never resumed a waiting worker).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch, REPORTED_WAIT_MS } from './blockerWatch.ts';
import { BEN, firstTurn, setupOnMachine, until } from './orchestratorsTestKit.ts';

const WAIT_LINE = 'w1: still open: blocked on the follow-up I handed up';
const PASS = 'Verdict: PASS on PR #2019 (commit 84097885).';

async function handedUp(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t);
  const { store, machines, agents, dispatcher, chat, call } = env;
  const ben = chat(BEN).info;
  await call(ben, 'request_work', { title: 'Switch offline backstop to enforce', brief: 'Flip mode to enforce after logs.' });
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'w1: enforce backstop', work_id: 'w1' });
  assert.equal(started.isError, false, started.text);
  const id = /Started agent (\w+)/.exec(started.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({
    items: [{ title: 'w1 review: independent review of PR #2019', brief: 'Review PR #2019 independently.' }],
  });
  let clock = Date.now();
  const watch = new BlockerWatch({
    store,
    orchestrators: env.o,
    now: () => clock,
    checkInPending: (sid) => agents.waker.pending(sid) !== undefined,
  });
  return {
    ...env,
    ben,
    id,
    info,
    watch,
    w: () => store.work.get('w1')!,
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
  };
}

test('w10144: finished follow-up filed 12 days after worker stopped ties parent wait immediately and resumes once with outcome', async (t) => {
  const { store, agents, ben, call, id, info, watch, w, now, advance } = await handedUp(t);
  const stoppedAt = now() - 60_000;
  Object.assign(info, { status: 'stopped', lastResult: `CI is green.\n\n${WAIT_LINE}`, lastResultAt: new Date(stoppedAt).toISOString(), lastActivityAt: new Date(stoppedAt).toISOString() });

  // 12 days pass (> REPORTED_WAIT_MS = 3 days), matching w6806 -> w9587.
  advance(REPORTED_WAIT_MS + 9 * 24 * 3_600_000);

  const filed = await call(ben, 'file_follow_ups', { request: 'w1' });
  assert.equal(filed.isError, false, filed.text);
  const fid = /Filed (w\d+)/.exec(filed.text)![1];

  // Immediately tied to the new follow-up request id at filing time.
  assert.equal(w().status, 'blocked', 'parent wait is tied to the newly filed follow-up');
  assert.equal(w().blocked?.kind, 'request');
  assert.equal(w().blocked?.ref, fid);
  assert.equal(agents.waker.pending(id), undefined, 'not resumed while follow-up is still open');

  // Follow-up closes as done with PASS: parent worker is resumed with the outcome.
  Object.assign(store.work.get(fid)!, { status: 'done', outcome: PASS });
  assert.match((await watch.tick()).get('w1') ?? '', new RegExp(`^clear: ${fid} closed as done`));
  assert.equal(w().status, 'active');
  const note = agents.waker.pending(id)?.note ?? '';
  assert.match(note, new RegExp(`${fid} closed as done`), 'resume names the follow-up');
  assert.match(note, /Verdict: PASS/, 'resume carries the follow-up outcome');

  // Never resumed a second time on subsequent ticks.
  agents.waker.cancel(id);
  assert.equal((await watch.tick()).has('w1'), false, 'second tick does not re-record or re-resume');
  assert.equal(agents.waker.pending(id), undefined);
});

test('w10144: already-closed follow-up 12 days after worker stopped still resumes parent once via BlockerWatch (w6806 backlog)', async (t) => {
  const { store, agents, ben, call, id, info, watch, w, now, advance } = await handedUp(t);
  const stoppedAt = now() - 60_000;
  Object.assign(info, { status: 'stopped', lastResult: WAIT_LINE, lastResultAt: new Date(stoppedAt).toISOString(), lastActivityAt: new Date(stoppedAt).toISOString() });

  // Simulate a pre-existing stuck request: follow-up was filed and closed without a gate being recorded, >3 days later.
  const filed = await call(ben, 'file_follow_ups', { request: 'w1' });
  const fid = /Filed (w\d+)/.exec(filed.text)![1];
  w().status = 'active';
  w().blocked = undefined;
  w().waitRecorded = undefined;
  Object.assign(store.work.get(fid)!, { status: 'done', outcome: PASS });

  advance(REPORTED_WAIT_MS + 9 * 24 * 3_600_000);
  const res = await watch.tick();
  assert.match(res.get('w1') ?? '', new RegExp(`^resumed: .* waits on ${fid}, closed already`));
  const note = agents.waker.pending(id)?.note ?? '';
  assert.match(note, new RegExp(`${fid} closed as done: "Verdict: PASS`));

  // Never resumed twice.
  agents.waker.cancel(id);
  assert.equal((await watch.tick()).has('w1'), false);
  assert.equal(agents.waker.pending(id), undefined);
});

test('w10144: dropped follow-up (orchestrator drop and card drop) resumes waiting parent with reason and never twice', async (t) => {
  await t.test('file_follow_ups drop: true', async (tt) => {
    const { agents, ben, call, id, info, watch, w, now } = await handedUp(tt);
    Object.assign(info, { status: 'stopped', lastResult: WAIT_LINE, lastResultAt: new Date(now() - 60_000).toISOString(), lastActivityAt: new Date(now() - 60_000).toISOString() });
    const dropped = await call(ben, 'file_follow_ups', { request: 'w1', drop: true, reason: 'Ben: "skip the separate review, merge directly"' });
    assert.equal(dropped.isError, false, dropped.text);
    const note = agents.waker.pending(id)?.note ?? '';
    assert.match(note, /dropped/i, 'resume says the follow-up was dropped');
    assert.match(note, /skip the separate review/, 'resume includes the drop reason');
    assert.equal(w().status, 'active');

    // Never resumed twice.
    agents.waker.cancel(id);
    assert.equal((await watch.tick()).has('w1'), false);
    assert.equal(agents.waker.pending(id), undefined);
  });

  await t.test('card dropHandUps', async (tt) => {
    const { o, agents, id, info, watch, w, now } = await handedUp(tt);
    Object.assign(info, { status: 'stopped', lastResult: WAIT_LINE, lastResultAt: new Date(now() - 60_000).toISOString(), lastActivityAt: new Date(now() - 60_000).toISOString() });
    o.dropHandUps('w1', BEN, 'Not needed anymore');
    const note = agents.waker.pending(id)?.note ?? '';
    assert.match(note, /dropped/i, 'resume says the follow-up was dropped');
    assert.match(note, /Not needed anymore/, 'resume includes the drop note');
    assert.equal(w().status, 'active');

    // Never resumed twice.
    agents.waker.cancel(id);
    assert.equal((await watch.tick()).has('w1'), false);
    assert.equal(agents.waker.pending(id), undefined);
  });
});

test('w10144: parent machine offline or session gone when follow-up closes hands parent back to dispatcher', async (t) => {
  await t.test('parent machine offline', async (tt) => {
    const { o, store, agents, ben, call, dispatcher, heard, id, info, watch, w, now } = await handedUp(tt);
    Object.assign(info, { status: 'stopped', lastResult: WAIT_LINE, lastResultAt: new Date(now() - 60_000).toISOString(), lastActivityAt: new Date(now() - 60_000).toISOString() });
    const fid = /Filed (w\d+)/.exec((await call(ben, 'file_follow_ups', { request: 'w1' })).text)![1];
    assert.equal(w().blocked?.ref, fid);

    // Parent's machine goes offline before the follow-up finishes.
    (o as unknown as { d: { machineOnline: (m: string) => boolean | undefined } }).d.machineOnline = (m) => (m === 'pc' ? false : undefined);
    Object.assign(store.work.get(fid)!, { status: 'done', outcome: PASS });

    const beforeDisp = heard(dispatcher().info.id, '[ledger]').length;
    await watch.tick();
    assert.equal(agents.waker.pending(id), undefined, 'does not schedule a wake on the offline worker');
    assert.equal(w().status, 'new', 'parent is handed back to the dispatcher as new');
    await until('dispatcher receives hand-back notice', () => heard(dispatcher().info.id, '[ledger]').length > beforeDisp);
    const dispMsg = heard(dispatcher().info.id, '[ledger]').at(-1)!.text;
    assert.match(dispMsg, /w1.*unblocked|start_agent with work_id "w1"/i);
    assert.match(dispMsg, /offline/i, 'dispatcher is told the worker machine is offline');

    // Second tick does not hand back twice.
    const afterDisp = heard(dispatcher().info.id, '[ledger]').length;
    await watch.tick();
    assert.equal(heard(dispatcher().info.id, '[ledger]').length, afterDisp);
  });

  await t.test('parent session gone', async (tt) => {
    const { store, agents, ben, call, dispatcher, heard, id, info, watch, w, now } = await handedUp(tt);
    Object.assign(info, { status: 'stopped', lastResult: WAIT_LINE, lastResultAt: new Date(now() - 60_000).toISOString(), lastActivityAt: new Date(now() - 60_000).toISOString() });
    const fid = /Filed (w\d+)/.exec((await call(ben, 'file_follow_ups', { request: 'w1' })).text)![1];
    assert.equal(w().blocked?.ref, fid);

    // Parent's session is gone when the follow-up closes as cancelled.
    store.sessions.delete(id);
    Object.assign(store.work.get(fid)!, { status: 'cancelled', outcome: 'Cancelled: superseded.' });

    const beforeDisp = heard(dispatcher().info.id, '[ledger]').length;
    await watch.tick();
    assert.equal(agents.waker.pending(id), undefined);
    assert.equal(w().status, 'new', 'handed back to dispatcher, not turned into a person question');
    assert.equal(w().question, undefined);
    await until('dispatcher receives hand-back notice', () => heard(dispatcher().info.id, '[ledger]').length > beforeDisp);
    assert.match(heard(dispatcher().info.id, '[ledger]').at(-1)!.text, /start_agent with work_id "w1"/);
  });
});

test('w10144: parent that handed up a brief without waiting on it is never resumed on close or drop', async (t) => {
  await t.test('follow-up closes', async (tt) => {
    const { store, agents, ben, call, id, info, watch, w, now } = await handedUp(tt);
    Object.assign(info, {
      status: 'stopped',
      lastResult: 'Handed up the separate follow-up.\n\nw1: still open: waiting for 24h of warn logs',
      lastResultAt: new Date(now() - 60_000).toISOString(),
      lastActivityAt: new Date(now() - 60_000).toISOString(),
    });
    const fid = /Filed (w\d+)/.exec((await call(ben, 'file_follow_ups', { request: 'w1' })).text)![1];
    assert.equal(w().blocked, undefined, 'not blocked on the follow-up');
    Object.assign(store.work.get(fid)!, { status: 'done', outcome: PASS });
    await watch.tick();
    assert.equal(agents.waker.pending(id), undefined, 'worker is not resumed');
  });

  await t.test('follow-up dropped', async (tt) => {
    const { agents, ben, call, id, info, watch, now } = await handedUp(tt);
    Object.assign(info, {
      status: 'stopped',
      lastResult: 'Handed up the separate follow-up.\n\nw1: still open: waiting for 24h of warn logs',
      lastResultAt: new Date(now() - 60_000).toISOString(),
      lastActivityAt: new Date(now() - 60_000).toISOString(),
    });
    await call(ben, 'file_follow_ups', { request: 'w1', drop: true, reason: 'Ben: "not needed"' });
    await watch.tick();
    assert.equal(agents.waker.pending(id), undefined, 'worker is not resumed when it was not waiting');
  });
});
