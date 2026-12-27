import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import { RESUME_LATE_MS, RESUME_SWEEP_MS } from '../shared/blockers.ts';
import { agentsRoom, putRequests, setupOnMachine, startedFor, until } from './orchestratorsTestKit.ts';

/**
 * w11625: w9035's CI wait cleared at 00:45Z on 2026-12-27 while its worker's computer updated. The resume was lost with the
 * link; until the sweep sent it again the ledger read Stalled, and 15 requests behind it were told they may wait forever.
 */

const MIN = 60_000;
const CI = 'Final-Factory/ffu#3673';

type Inner = { d: { daemonUpdating?: (id: string) => boolean; pendingWake?: (id: string) => unknown } };

/** w1's worker stopped long ago on CI; w2 waits on w1. The CI clears now, and the resume is lost on its way to the computer. */
async function lostResume(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t);
  const { store, agents, o } = env;
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }, { id: 'w2' }]);
  const a = await startedFor(env, 'w1');
  const start = Date.now();
  let clock = start;
  (o as { now: () => Date }).now = () => new Date(clock);
  const at = new Date(start - 90 * MIN).toISOString();
  const w1 = store.work.get('w1')!;
  Object.assign(w1, { status: 'blocked', blocked: { kind: 'ci', ref: CI, what: `CI on ${CI}`, at, by: `worker ${a.id}` } });
  store.putWork(w1);
  const w2 = store.work.get('w2')!;
  Object.assign(w2, { status: 'blocked', blocked: { kind: 'request', ref: 'w1', what: 'w1 done', at, by: 'dispatcher' } });
  store.putWork(w2);
  o.unblock('w1', `CI on ${CI} cleared`);
  assert.equal(store.work.get('w1')!.status, 'active');
  assert.equal(store.work.get('w1')!.gateResumes?.[0]?.session, a.id);
  // Stopped 90 minutes ago, as a worker is after a long CI wait.
  const stopped = () => Object.assign(store.sessions.get(a.id)!, { status: 'stopped', lastActivityAt: at, wakeAt: undefined });
  /** The wake went out and never arrived: nothing pending, nothing queued. */
  const lose = () => {
    agents.waker.cancel(a.id);
    stopped();
  };
  lose();
  const flagged: string[] = [];
  const watch = new BlockerWatch({
    store,
    orchestrators: { flagDeadWait: (id: string, why: string) => flagged.push(`${id}: ${why}`) },
    now: () => clock,
    checkInPending: (id: string) => agents.waker.pending(id) !== undefined,
    workLive: (of: Parameters<typeof agents.workLive>[0]) => agents.workLive(of),
  } as unknown as ConstructorParameters<typeof BlockerWatch>[0]);
  return {
    ...env, a, lose, watch, flagged,
    inner: o as unknown as Inner,
    live: () => agents.workLive([store.work.get('w1')!]).get('w1')!,
    to: (ms: number) => (clock = start + ms),
  };
}

test('w11625: a resume lost to its computer\'s update reads Blocked on that computer, and the requests behind it get no notice', async (t) => {
  const e = await lostResume(t);
  e.to(3 * MIN);
  let l = e.live();
  assert.equal(l.state, 'blocked', l.why);
  assert.deepEqual(l.waitsOn, ['pc']);
  assert.match(l.why, /the message has not reached it on pc: FF Factory sends it again by itself/, 'a project\'s own portal, which knows of no update');
  (e.agents.rollout as unknown as { updating: (id: string) => boolean }).updating = (id) => id === 'pc';
  l = e.live();
  assert.match(l.why, /pc is being updated/);
  assert.deepEqual(e.watch.flagDeadWaits(), []);

  // The sweep sends it again; the clock of the limit keeps running from the first time.
  const first = e.store.work.get('w1')!.gateResumes![0].at;
  e.to(RESUME_SWEEP_MS + MIN);
  assert.equal(e.o.sweepResumes(() => false).get('w1'), `resumed ${e.a.id} again`);
  assert.ok(e.agents.waker.pending(e.a.id), 'a wake is on its way again');
  assert.equal(e.store.work.get('w1')!.gateResumes![0].first, first);
  assert.deepEqual(e.watch.flagDeadWaits(), []);
});

test('w11625: a resume still not taken past the limit is Stalled, and the requests behind it are told', async (t) => {
  const e = await lostResume(t);
  e.to(RESUME_LATE_MS - MIN);
  assert.equal(e.live().state, 'blocked');
  assert.deepEqual(e.watch.flagDeadWaits(), []);
  e.to(RESUME_LATE_MS + MIN);
  assert.equal(e.live().state, 'stalled');
  assert.equal(e.watch.flagDeadWaits().length, 1);
  assert.match(e.flagged[0], /^w2: w1, which it waits on, has nothing to wake it/);
});

test('w11625: a resume lost on a computer that is not updating is given up after three tries: Stalled at once, and told', async (t) => {
  const e = await lostResume(t);
  for (const n of [1, 2, 3]) {
    e.to(n * (RESUME_SWEEP_MS + MIN));
    e.o.sweepResumes(() => false);
    e.lose();
  }
  assert.equal(e.store.work.get('w1')!.gateResumes, undefined, 'given up');
  assert.equal(e.live().state, 'stalled');
  assert.equal(e.watch.flagDeadWaits().length, 1);
});

test('w11625: tries lost while the computer updates are not counted, so the resume still goes after the update', async (t) => {
  const e = await lostResume(t);
  e.inner.d.daemonUpdating = () => true;
  for (const n of [1, 2, 3, 4]) {
    e.to(n * (RESUME_SWEEP_MS + 1000));
    assert.equal(e.o.sweepResumes(() => false).get('w1'), `resumed ${e.a.id} again`);
    e.lose();
  }
  assert.equal(e.store.work.get('w1')!.gateResumes![0].tries, 1);
  e.inner.d.daemonUpdating = () => false;
  e.to(5 * (RESUME_SWEEP_MS + 1000));
  assert.equal(e.o.sweepResumes(() => false).get('w1'), `resumed ${e.a.id} again`);
});

test('w11625: a resume due while its computer is offline waits for it and reaches the worker once it is back', async (t) => {
  const e = await lostResume(t);
  const { store, sessions, agents, a } = e;
  const note = store.work.get('w1')!.gateResumes![0].mark;
  const took = () => store.readTranscript(a.id).some((x) => x.kind === 'user' && x.text.includes(note));
  // Its link drops, as when an update restarts the daemon, and the daemon connects again by itself.
  const m = e.machines as unknown as { links: Map<string, { ws: { terminate(): void } }>; isOnline(id: string): boolean };
  m.links.get('pc')!.ws.terminate();
  await until('pc offline', () => !m.isOnline('pc'), 5000);
  e.to(RESUME_SWEEP_MS + MIN);
  assert.equal(e.o.sweepResumes(() => false).get('w1'), `resumed ${a.id} again`);
  agents.waker.fireEarly(a.id, 'its minute is over');
  await until('kept for its computer', () => sessions.queued().some((q) => q.id === a.id));
  assert.equal(took(), false);
  assert.equal(e.live().state, 'blocked');
  assert.equal(e.o.sweepResumes((id) => sessions.hasQueued(id)).size, 0, 'its wait for the computer uses no try');
  assert.deepEqual(e.watch.flagDeadWaits(), []);
  await until('back online, the resume reached it', () => m.isOnline('pc') && took(), 30_000);
});
