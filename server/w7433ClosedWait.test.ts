// w7433: a worker that waits on a request that has ALREADY closed is resumed at once with its outcome, or its block is
// refused with that outcome, never left stopped. w5616's worker 2e0b7acb handed up its review at 09:20 UTC on 2026-12-01
// (filed as w7406); w7406 closed as done (PASS) at 09:30; at 09:34 the worker ended its turn "w5616: still open: blocked on
// the follow-up I handed up", saying the review "isn't in the ledger yet", and sat stopped 2 h until a person's
// orchestrator messaged it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import { BEN, firstTurn, setupOnMachine } from './orchestratorsTestKit.ts';
import { handUpClosedRef } from '../shared/workState.ts';
import { readWork } from './workRead.ts';

const W5616_LINE = 'w1: still open: blocked on the follow-up I handed up';
const PASS = 'For w1: **PASS** on both PRs. Neither has a P1 or P2 finding.';

async function handedUp(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { store, machines, agents, dispatcher, chat, call } = env;
  const ben = chat(BEN).info;
  await call(ben, 'request_work', { title: 'Per-slot fences', brief: 'Fence each slot.' });
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'w1: fences', work_id: 'w1' });
  assert.equal(started.isError, false, started.text);
  const id = /Started agent (\w+)/.exec(started.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({ items: [{ title: 'w1 review: bench/timing route', brief: 'Review both PRs.' }] });
  const clock = Date.now();
  const watch = new BlockerWatch({ store, orchestrators: env.o, now: () => clock, checkInPending: (sid) => agents.waker.pending(sid) !== undefined });
  return { ...env, ben, id, info, clock, watch, w: () => store.work.get('w1')! };
}

test('w7433: the w5616 order of events: the follow-up closes, then the worker blocks on it, and it is resumed at once with the outcome', async (t) => {
  const { store, agents, ben, call, id, info, clock, watch, w } = await handedUp(t);
  // 09:20: filed while its worker is mid-turn (it then blocked on CI, which the test leaves out).
  info.status = 'running';
  const fid = /Filed (w\d+)/.exec((await call(ben, 'file_follow_ups', { request: 'w1' })).text)![1];
  agents.waker.cancel(id);
  // 09:30: the review closes as done (PASS), before the worker says it waits on it.
  Object.assign(store.work.get(fid)!, { status: 'done', outcome: PASS });
  // 09:34: the worker stops on the hand-up wait.
  Object.assign(info, { status: 'stopped', lastResult: `Both PRs are green; waiting on the review.\n\n${W5616_LINE}`, lastResultAt: new Date(clock - 60_000).toISOString(), lastActivityAt: new Date(clock - 60_000).toISOString() });
  assert.equal(agents.waker.pending(id), undefined);
  const did = (await watch.tick()).get('w1') ?? '';
  assert.match(did, new RegExp(`^resumed: its worker ${id}'s report waits on ${fid}, closed already \\(w7433\\)`), did);
  const note = agents.waker.pending(id)?.note ?? '';
  assert.match(note, new RegExp(`^\\[wait over\\] w1: your report waits on the follow-up you handed up, filed as ${fid}`));
  assert.match(note, new RegExp(`${fid} closed as done: "For w1: \\*\\*PASS\\*\\* on both PRs`), 'the resume carries the outcome');
  assert.equal(w().status, 'active');
  assert.equal(w().blocked, undefined, 'no gate that would clear at once');
  assert.ok(w().log.some((l) => l.includes(`which has closed already`)));
  // The same report, and a later one quoting the same wait, resume it no more (the w2446 loop).
  agents.waker.cancel(id);
  assert.equal((await watch.tick()).has('w1'), false);
  Object.assign(info, { lastResult: `Still nothing.\n\n${W5616_LINE}`, lastResultAt: new Date(clock - 30_000).toISOString(), lastActivityAt: new Date(clock - 30_000).toISOString() });
  assert.equal((await watch.tick()).has('w1'), false);
  assert.equal(agents.waker.pending(id), undefined);
});

test('w7433: a report naming a request closed already resumes its worker once with how it ended, declined included', async (t) => {
  const { store, agents, ben, call, id, info, clock, watch, w } = await handedUp(t);
  await call(ben, 'request_work', { title: 'The other fix', brief: 'Fix the other thing.' });
  Object.assign(store.work.get('w2')!, { status: 'rejected', outcome: 'Declined: superseded by #12.' });
  Object.assign(info, { status: 'stopped', lastResult: 'w1: still open: blocked on w2 finishing', lastResultAt: new Date(clock - 60_000).toISOString(), lastActivityAt: new Date(clock - 60_000).toISOString() });
  assert.match((await watch.tick()).get('w1') ?? '', /^resumed: .* waits on w2, closed already/);
  const note = agents.waker.pending(id)?.note ?? '';
  assert.match(note, /your report waits on w2, and w2 has closed already/);
  assert.match(note, /w2 was declined: "Declined: superseded by #12\."/);
  assert.equal(w().status, 'active');
});

test('w7433: a line that waits on a deploy while quoting a closed request is the deploy\'s wait, not a resume (w2457)', async (t) => {
  const { store, agents, ben, call, id, info, clock, watch } = await handedUp(t);
  await call(ben, 'request_work', { title: 'The other fix', brief: 'Fix the other thing.' });
  Object.assign(store.work.get('w2')!, { status: 'done', outcome: 'Fixed.' });
  Object.assign(info, { status: 'stopped', lastResult: 'w1: still open: blocked on w2 landing in a portal deploy', lastResultAt: new Date(clock - 60_000).toISOString(), lastActivityAt: new Date(clock - 60_000).toISOString() });
  assert.doesNotMatch((await watch.tick()).get('w1') ?? '', /^resumed:/);
  assert.doesNotMatch(agents.waker.pending(id)?.note ?? '', /\[wait over\]/);
});

test('w7433: handUpClosedRef: only when every filed follow-up is closed and none is left to file', () => {
  const work = new Map([['w2', { status: 'done' as const }], ['w3', { status: 'cancelled' as const }], ['w4', { status: 'active' as const }]]);
  const look = (id: string) => work.get(id) as never;
  const h = (filed: string[], count = filed.length) => ({ id: 'w1', handedUp: { worker: 'a', at: '', count, items: [], to: [], filed } });
  assert.equal(handUpClosedRef(h(['w2', 'w3']), W5616_LINE, look), 'w3', 'the newest');
  assert.equal(handUpClosedRef(h(['w2', 'w4']), W5616_LINE, look), undefined, 'one still open: the wait is on it (handUpWaitRef)');
  assert.equal(handUpClosedRef(h(['w2'], 2), W5616_LINE, look), undefined, 'one still to file');
  assert.equal(handUpClosedRef(h(['w2']), 'w1: still open: blocked on CI on PR #12', look), undefined, 'no hand-up wait');
});

test('w7433: blocked_on and decide_work block on a request closed already are refused with its outcome', async (t) => {
  const { store, o, ben, call, dispatcher, id } = await handedUp(t);
  await call(ben, 'request_work', { title: 'The review', brief: 'Review it.' });
  Object.assign(store.work.get('w2')!, { status: 'done', outcome: PASS });
  for (const a of [{ requests: ['w2'] }, { reports: ['w2'] }])
    assert.throws(() => o.workerBlocked(id, { ...a, what: 'the review' }), /w2 is done already, nothing to wait for: w2 closed as done: "For w1: \*\*PASS\*\* on both PRs.*read_work w2/);
  const r = await call(dispatcher().info, 'decide_work', { id: 'w1', action: 'block', note: 'After the review.', blocker: { kind: 'request', ref: 'w2', what: 'the review' } });
  assert.match(r.text, /w2 is done already, nothing to wait for: w2 closed as done: "For w1/);
  assert.equal(store.work.get('w1')!.status === 'blocked', false);
});

test('w7433: a wait on a report that is in already is refused with that report', async (t) => {
  const { store, o, ben, call, dispatcher, id, info, clock } = await handedUp(t);
  await call(ben, 'request_work', { title: 'Stills for w1', brief: 'Take the stills.' });
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/beta', prompt: 'Do it', title: 'w2: stills', work_id: 'w2' });
  assert.equal(started.isError, false, started.text);
  const other = store.sessions.get(/Started agent (\w+)/.exec(started.text)![1])!;
  await firstTurn(other);
  // w1's worker last stopped before w2's worker delivered.
  Object.assign(info, { status: 'running', lastResultAt: new Date(clock - 120_000).toISOString() });
  Object.assign(other, { status: 'stopped', lastResult: 'For w1: the stills are published as att_123.\n\nw2: still open: the after-checks', lastActivityAt: new Date(clock - 60_000).toISOString() });
  assert.throws(() => o.workerBlocked(id, { reports: ['w2'], what: 'the stills' }), new RegExp(`w2's worker ${other.id} has reported for w1 already.*For w1: the stills are published as att_123`));
  // A report it had before its last turn ended is no answer to a new wait: that one is recorded.
  Object.assign(info, { lastResultAt: new Date(clock - 30_000).toISOString() });
  assert.match(o.workerBlocked(id, { reports: ['w2'], what: 'new stills' }), /^Recorded: w1 is Blocked on w2 reporting/);
});

test('w7433: read_work shows the follow-ups a request handed up, with their ids and states, and reads them', async (t) => {
  const { store, ben, call, id, w } = await handedUp(t);
  const before = readWork([...store.work.values()], id, { id: 'w1' }, new Map());
  assert.match(before, /Handed-up follow-ups \(w2969; read_work each by id\): none filed yet; 1 still to file/);
  const fid = /Filed (w\d+)/.exec((await call(ben, 'file_follow_ups', { request: 'w1' })).text)![1];
  Object.assign(store.work.get(fid)!, { status: 'done', outcome: PASS });
  assert.ok(w().handedUp?.filed.includes(fid));
  const after = readWork([...store.work.values()], id, { id: 'w1' }, new Map());
  assert.match(after, new RegExp(`Handed-up follow-ups \\(w2969; read_work each by id\\): filed ${fid} \\[done\\] "w1 review: bench/timing route"\\.`));
  assert.match(readWork([...store.work.values()], id, {}, new Map()), new RegExp(`filed ${fid} \\[done\\]`), 'in the list view too');
  assert.match(readWork([...store.work.values()], id, { id: fid }, new Map()), /For w1: \*\*PASS\*\*/, 'and its worker may read it');
});
