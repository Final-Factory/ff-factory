import { NOW, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import { SET_ASIDE_DIR, keepSetAsides, readSetAsides, withSetAsides } from '../machine/ffuSlotPlaces.ts';
import { ffuSlotMain, readSlotState, realFfuSlotDeps, releaseSlot, slotsBase, slotsReport, takeSlot } from '../machine/ffuSlots.ts';
import { priorityRank, type FfuSlotView, type FfuSlotsReport } from '../shared/types.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { SLOT_CONFIRM_MS, SLOT_GRANT_MS, slotPromise, slotTurn, slotWaitsOf, slotsSetAsideElsewhere } from './ffuSlotWait.ts';
import { ownersOf } from './resumable.ts';
import { agentsRoom, firstTurn, putRequests, setupOnMachine } from './orchestratorsTestKit.ts';

/**
 * w11593: on 2026-12-26 worker 85ba5146 (LothDesktop, the Final Factory project's portal) was unblocked for an ffu build slot,
 * waited minutes at the computer's agent limit, was told twice that a slot was set aside for it for 10 minutes, and its takes
 * found all four held by others.
 */

const MIN = 60_000;
const GB = 1024 ** 3;
const iso = (min: number) => new Date(NOW + min * MIN).toISOString();
const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
const granted = (min: number): Owners[string] => ({ ...own('active'), slotWait: iso(1), slotGranted: iso(min) });
const view = (n: number, holder?: string): FfuSlotView => ({ id: `slot${n}`, free: !holder, stale: false, why: '', ...(holder ? { holder, holderIs: 'working' } : {}) }) as FfuSlotView;

/** One slot, just freed: bbbb2222's portal resumed it for the slot at minute 10, and cccc3333 is another portal's worker. */
function shared(t: TestContext) {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live }), { remote });
  releaseSlot(at(root, 'aaaa1111', NOW + 9 * MIN, { live }));
  const base = slotsBase(root);
  keepSetAsides(base, 'ff', { bbbb2222: granted(10) }, NOW + 10 * MIN);
  /** A worker whose daemon has no word from the other one: no owners at all. */
  const as = (session: string, min: number) => {
    const d = at(root, session, NOW + min * MIN, { live });
    d.facts = withSetAsides({ ...d.facts!, connected: false }, base, d.now());
    return d;
  };
  return { root, base, as };
}

test('w11593: a slot one portal set aside is refused to the other portal\'s worker, though the daemons do not hear each other', (t) => {
  const { as } = shared(t);
  const c = as('cccc3333', 12);
  assert.equal(ffuSlotMain(['take'], c), 4, c.said.join(''));
  const b = as('bbbb2222', 19);
  assert.equal(ffuSlotMain(['take'], b), 0, b.said.join(''));
});

test('w11593: a set-aside nobody comes for ends after 10 minutes', (t) => {
  const { as, base } = shared(t);
  assert.deepEqual(Object.keys(readSetAsides(base, NOW + 20 * MIN - 1)), ['bbbb2222']);
  const c = as('cccc3333', 20.1);
  assert.equal(ffuSlotMain(['take'], c), 0, c.said.join(''));
});

test('w11593: a take reads the set-asides on file beside its daemon\'s facts, and the report lists them until taken', (t) => {
  const { root, base, as } = shared(t);
  const report = () => slotsReport(as('', 11)).setAside;
  assert.deepEqual(report(), [{ session: 'bbbb2222', at: iso(10) }]);
  const file = path.join(root, 'facts.json');
  fs.writeFileSync(file, JSON.stringify({ ...as('cccc3333', 11).facts, setAside: undefined }));
  keepSetAsides(base, 'ff', { bbbb2222: { ...granted(0), slotGranted: new Date().toISOString() } }, Date.now());
  const real = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: 'cccc3333', FF_CLEANUP_FACTS: file });
  assert.deepEqual(Object.keys(real.facts?.setAside ?? {}), ['bbbb2222']);
  keepSetAsides(base, 'ff', { bbbb2222: granted(10) }, NOW + 10 * MIN);
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 10.5)), 0);
  assert.equal(readSlotState(root).slots[0].holder, 'bbbb2222');
  assert.deepEqual(report(), []);
});

test('w11593: each daemon keeps its own portal\'s set-asides on file and leaves the other\'s until they run out', (t) => {
  const { base } = shared(t);
  const names = () => fs.readdirSync(path.join(base, SET_ASIDE_DIR)).sort();
  const now = NOW + 11 * MIN;
  assert.equal(keepSetAsides(base, 'hub', { cccc3333: granted(11) }, now), true);
  assert.equal(keepSetAsides(base, 'hub', { cccc3333: granted(11) }, now), false, 'nothing new');
  assert.deepEqual(names(), ['bbbb2222', 'cccc3333']);
  assert.equal(keepSetAsides(base, 'hub', {}, now), true);
  assert.deepEqual(names(), ['bbbb2222'], 'its own ended, the other\'s stands');
  keepSetAsides(base, 'hub', {}, NOW + 21 * MIN);
  assert.deepEqual(names(), [], 'run out');
  keepSetAsides(base, 'hub', { '../evil': granted(11) }, now);
  assert.deepEqual(names(), []);
  fs.writeFileSync(path.join(base, SET_ASIDE_DIR, 'dddd4444'), `since=1 at=${NOW + 60 * MIN} by=ff\n`);
  assert.deepEqual(readSetAsides(base, now), {}, 'a clock gone wrong');
});

test('w11593: a daemon puts its portal\'s set-asides on file as it hears of them, and reports at once', async (t) => {
  const { root } = world(t);
  const app = path.join(root, 'app');
  fs.mkdirSync(app);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11593-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude' } as never, undefined, undefined, undefined, undefined, true as never);
  const inner = d as unknown as { onMessage(m: unknown): void; ffuReportAt: number };
  const say = (owners: Owners) => inner.onMessage({ type: 'resumable', ids: [], owners });
  const on = () => Object.keys(readSetAsides(slotsBase(root), Date.now()));
  // Written off the loop (w10397)
  const until = async (ok: () => boolean) => {
    for (let i = 0; i < 1000 && !ok(); i++) await new Promise((r) => setTimeout(r, 20));
  };
  inner.ffuReportAt = Date.now();
  say({ bbbb2222: { ...own('active'), slotWait: iso(0), slotGranted: new Date().toISOString() } });
  await until(() => inner.ffuReportAt === 0);
  assert.deepEqual(on(), ['bbbb2222']);
  assert.equal(inner.ffuReportAt, 0);
  say({ bbbb2222: own('active') });
  await until(() => !on().length);
  assert.deepEqual(on(), []);
});

test('w11593: a portal gives away no slot the other portal on the computer set aside', () => {
  const now = NOW + 11 * MIN;
  const report: FfuSlotsReport = { at: iso(11), max: 1, slots: [view(1)], setAside: [{ session: 'other001', at: iso(10) }] };
  const mine = { session: 'bbbb2222', machine: 'pc', since: iso(1), rank: priorityRank('urgent') };
  const turn = (r: FfuSlotsReport, known = false, when = now) =>
    slotTurn({ machine: 'pc', session: 'bbbb2222', waits: [mine, ...slotsSetAsideElsewhere(r, 'pc', when, () => known)], report: r, freeBytes: 500 * GB, warnGB: 15, rankOf: () => 0 }).ready;
  assert.equal(turn(report), false);
  assert.equal(turn(report, true), true, 'its own worker: the request says it ended');
  assert.equal(turn(report, false, NOW + 21 * MIN), true, 'run out');
  assert.equal(turn({ ...report, max: 2, slots: [view(1), view(2)] }), true, 'the second slot is free');
});

/** w1's worker, stopped, its wait for a slot just cleared; `go` hands it the resume as its check-in does. */
async function resumed(t: TestContext) {
  const { store, agents, o, dispatcher, call, machines, sessions } = await setupOnMachine(t);
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }]);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const state = { slots: [view(1, 'aaaa')], setAside: undefined as FfuSlotsReport['setAside'] };
  const statsOf = machines.statsOf.bind(machines);
  machines.statsOf = (id) => ({ ...statsOf(id)!, ffuSlots: { at: new Date(clock).toISOString(), max: 1, slots: state.slots, setAside: state.setAside } });
  machines.diskRoom = () => ({ freeBytes: 500 * GB, warnGB: 15 });
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Fix it', title: 'w1: ffu fix', work_id: 'w1' });
  assert.equal(started.isError, false, started.text);
  const id = /Started agent (\w+)/.exec(started.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  const m = info.machineId!.toLowerCase();
  const w = store.work.get('w1')!;
  Object.assign(o as unknown as { now: () => Date }, { now: () => new Date(clock) });
  o.workerBlocked(id, { ffuSlot: true, what: 'a free build slot for my fix' });
  Object.assign(info, { status: 'stopped' });
  const watch = new BlockerWatch({ store, orchestrators: o, now: () => clock, online: () => true, ffuSlot: (x, s) => agents.ffuSlotTurn(x, s), checkInPending: (x) => agents.waker.pending(x) !== undefined });
  clock += 3 * MIN;
  state.slots = [view(1)];
  assert.ok(watch.slotLook().has('w1'));
  const note = w.gateResumes![0].note;
  assert.ok(note.includes(slotPromise(m)));
  agents.waker.cancel(id);
  const sent: string[] = [];
  const s = sessions.get(id);
  const handOver = { refuse: false };
  s.send = ((text: string) => {
    if (handOver.refuse) throw new Error('machine pc: no');
    sent.push(text);
    store.append(id, { kind: 'user', text, from: 'system' } as Parameters<typeof store.append>[1]);
    return 'u';
  }) as typeof s.send;
  const go = () => sessions.send(id, `[wake_me] Time is up. Your note: ${note}`, 'system', undefined, { ops: 'wake', resumeOf: { work: 'w1', note } });
  const cleared = clock;
  const queued = () => (sessions as unknown as { queue: { id: string; why: string }[] }).queue.filter((q) => q.id === id);
  return { store, w, id, m, o, sessions, state, sent, go, queued, handOver, watch, note, cleared, tick: (min: number) => (clock += min * MIN), at: () => new Date(clock).toISOString() };
}

test('w11593: a worker held up on its way has its whole 10 minutes from when its message goes out, and gets it once', async (t) => {
  const r = await resumed(t);
  r.tick(8);
  r.go();
  assert.equal(r.sent.length, 1);
  assert.deepEqual(r.w.slotGrants?.map((g) => [g.session, g.at, g.first]), [[r.id, r.at(), new Date(r.cleared).toISOString()]]);
  r.tick(0.5);
  r.go();
  assert.equal(r.sent.length, 1, 'the same resume again');
  r.o.sweepResumes(() => false);
  assert.equal(r.w.gateResumes, undefined);
  r.go();
  assert.equal(r.sent.length, 1, 'nor once the sweep saw it taken');
});

test('w11593: a worker whose slot went to another before it could start is not started: it waits in line again', async (t) => {
  const r = await resumed(t);
  r.tick(SLOT_GRANT_MS / MIN + 1);
  r.state.slots = [view(1, 'cccc')];
  r.go();
  assert.deepEqual([r.sent.length, r.queued().length], [0, 0]);
  assert.deepEqual([r.w.status, r.w.blocked?.kind, r.w.blocked?.ref, r.w.slotGrants], ['blocked', 'ffuslot', r.m, undefined]);
  assert.ok(Date.parse(r.w.blocked!.at) < r.cleared, 'its place in line kept');
  r.tick(1);
  r.state.slots = [view(1)];
  assert.ok(r.watch.slotLook().has('w1'), 'resumed for the next one');
  const next = r.w.gateResumes![0].note;
  assert.equal(next.split(slotPromise(r.m)).length, 2, 'the promise once, for the new slot');
  assert.match(next, /that slot went to another worker before you could start/);
});

test('w11596: a pause that begins while a worker is on its way puts it back in its place, asleep until it ends', async (t) => {
  const r = await resumed(t);
  const pc = r.store.machines.get(r.m)!;
  pc.workSettings = { noNewHeavyWork: { on: true, why: 'test: lagging', by: 'ben', at: r.at(), until: new Date(Date.parse(r.at()) + 60 * MIN).toISOString() } };
  r.state.setAside = [];
  r.go();
  assert.deepEqual([r.sent.length, r.queued().length, r.w.status, r.w.blocked?.kind, r.w.slotGrants], [0, 0, 'blocked', 'ffuslot', undefined]);
  assert.ok(Date.parse(r.w.blocked!.at) < r.cleared, 'its place in line kept');
  r.tick(1);
  assert.equal(r.watch.slotLook().has('w1'), false);
  assert.match(r.w.blocked!.what, /; paused: no new slot is handed out on pc until /);
  pc.workSettings = undefined;
  assert.ok(r.watch.slotLook().has('w1'), 'over: resumed for the free slot');
  assert.match(r.w.gateResumes![0].note, /that slot was taken back \(noNewHeavyWork.*before you could start/);
});

test('w11593: a set-aside that ran out on the way is given again when the slot is still free', async (t) => {
  const r = await resumed(t);
  r.tick(SLOT_GRANT_MS / MIN + 5);
  r.go();
  assert.equal(r.sent.length, 1);
  assert.equal(r.w.slotGrants?.[0].at, r.at());
});

test('w11593: a start its computer refuses does not prolong the set-aside', async (t) => {
  const r = await resumed(t);
  r.tick(4);
  r.go();
  assert.equal(r.w.slotGrants?.[0].at, r.at());
  r.sessions.requeueRefused(r.id, { uuid: 'u', text: r.sent[0], from: 'system' }, '20 agents mid-turn on pc');
  assert.deepEqual(r.w.slotGrants?.map((g) => [g.at, g.first]), [[new Date(r.cleared).toISOString(), undefined]]);
  assert.equal(r.queued().length, 1);
});

test('w10397: a worker whose computer refuses its start past the end of its set-aside keeps its place in line, and no slot', async (t) => {
  const r = await resumed(t);
  const owner = () => ownersOf([r.store.sessions.get(r.id)!], [r.w])[r.id]!;
  const place = owner().slotWait;
  assert.ok(place && Date.parse(place) < r.cleared);
  r.go();
  r.sessions.requeueRefused(r.id, { uuid: 'u', text: r.sent[0], from: 'system' }, 'an exclusive bench hold on pc');
  for (const min of [5, 15, 60]) {
    r.tick(min);
    const o = owner();
    assert.equal(o.slotWait, place, `after ${min} more minutes`);
    assert.ok(Date.parse(o.slotGranted!) <= r.cleared, 'the set-aside is not prolonged');
  }
  assert.equal(slotWaitsOf([r.w], Date.parse(r.at())).length, 0, 'no slot is kept for it');
  r.o.sweepResumes(() => false);
  assert.equal(owner().slotWait, undefined, 'its resume was taken: it asks for itself now');
});

test('w11593: the message waits until the computer has the set-aside on file, and no longer than 3 minutes', async (t) => {
  const r = await resumed(t);
  r.state.setAside = [];
  r.go();
  r.go();
  assert.equal(r.sent.length, 0);
  assert.equal(r.queued().length, 1, 'queued once');
  assert.match(r.queued()[0].why, /has not confirmed yet/);
  r.tick(0.5);
  r.state.setAside = [{ session: r.id, at: r.w.slotGrants![0].at }];
  r.sessions.drain();
  assert.equal(r.sent.length, 1);
  const s = await resumed(t);
  s.state.setAside = [];
  s.go();
  s.tick(SLOT_CONFIRM_MS / MIN);
  s.sessions.drain();
  assert.equal(s.sent.length, 1);
});
