// w10772: the live capacity pass over every Queued request blocked the portal's event loop for seconds (6.1 s for 160 requests on
// 2026-12-23): it never gave the loop back and worked placement out afresh for each request. It now assesses in slices, each
// sharing one placement result. These tests hold that it yields, and that it picks what the old loop picked, also when the
// state changes in between. CI runs no timing tests: the clock here is a stand-in, and scripts/bench-loop-blocks.ts --adRounds times it.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CAPACITY_PASS } from './orchestrators.ts';
import { putRequests, setupOnMachine, until } from './orchestratorsTestKit.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

const T0 = new Date(Date.now() - 600_000).toISOString();
const N = 220;
/** The longest the pass may hold the loop (w10772's target). */
const TARGET_MS = 250;

type Outcome = 'handled' | 'wake_model';
type Assess = (w: WorkItem, trigger: string) => Outcome | (() => Promise<Outcome>);
type Env = Omit<Awaited<ReturnType<typeof setupOnMachine>>, 'o'>;
type Inside = {
  runStartAgent(a: { work_id: string; sandbox?: string; machine?: string }): Promise<string>;
  autoDispatch: { recordWorkPlan(id: string, trigger: string, plan: unknown, mode: string): void };
  assessAndRunAutoDispatch(w: WorkItem, trigger: string): Promise<Outcome>;
  placesNow(): unknown;
};
type OInside = { d: { autoAssess: Assess }; assessForCapacity(works: readonly WorkItem[], assess: Assess, mode: 'live'): Promise<WorkItem[]>; toDispatcher(text: string): void };

const PRIORITIES = ['normal', 'high', 'low', 'normal', 'urgent'] as const;

/** 220 Queued requests of several kinds on a computer with three sandboxes; each start is a stand-in that takes its sandbox. */
async function env(t: Parameters<typeof setupOnMachine>[0]) {
  const e = await setupOnMachine(t, { autoDispatch: 'live' }, { sandboxes: ['alpha', 'beta', 'gamma'] });
  const { store, agents, sessions } = e;
  putRequests(
    store,
    Array.from({ length: N }, (_, i) => ({
      id: `w${i + 1}`,
      status: 'queued' as const,
      priority: PRIORITIES[i % PRIORITIES.length],
      createdAt: new Date(Date.parse(T0) + i * 1000).toISOString(),
      queuedFor: { at: T0, ...(i % 11 === 3 ? { needs: ['elsewhere'] } : {}) },
      ...(i % 13 === 5 ? { needs: 'agent' as const } : {}),
      // An overlap the dispatcher must judge: deferred before placement is read, as most of the live queue was.
      ...(i % 2 ? { overlaps: [{ kind: 'work', ref: `w${i}`, score: 0.99, why: 'the same key', title: 'x' }] as unknown as WorkItem['overlaps'] } : {}),
    })),
  );
  const log: string[] = [];
  const a = agents as unknown as Inside;
  const o = agents.orchestrators as unknown as OInside;
  const record = a.autoDispatch.recordWorkPlan.bind(a.autoDispatch);
  a.autoDispatch.recordWorkPlan = (id, trigger, plan, mode) => {
    log.push(`${id} ${JSON.stringify(plan)}`);
    record(id, trigger, plan, mode);
  };
  a.runStartAgent = async (x) => {
    log.push(`start ${x.work_id} in ${x.sandbox ?? x.machine}`);
    await new Promise((r) => setImmediate(r));
    const sb = x.sandbox?.split('/')[1];
    occupy(e, `s-${x.work_id}`, sb, x.work_id);
    return 'started';
  };
  o.toDispatcher = () => {};
  return { ...e, a, o, log, sessions };
}

/** A worker mid-turn in `sandbox`, on request `wid`: the sandbox is taken. */
function occupy(e: Env, id: string, sandbox: string | undefined, wid?: string) {
  const info = { id, kind: 'worker', title: id, status: 'running', permissionMode: 'bypassPermissions', createdAt: T0, lastActivityAt: T0, turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'pc', ...(sandbox ? { machineSandbox: sandbox } : {}) } as unknown as SessionInfo;
  e.store.putSession(info);
  e.sessions.sessions.set(id, { info, live: true, lastFrom: 'system', stop: () => {} } as unknown as Parameters<typeof e.sessions.sessions.set>[1]);
  const w = wid ? e.store.work.get(wid) : undefined;
  if (w) e.store.putWork({ ...w, status: 'active', queuedFor: undefined, sessionIds: [id] } as WorkItem);
}

function release(e: Env, id: string) {
  e.sessions.sessions.delete(id);
  const info = e.store.sessions.get(id)!;
  e.store.putSession({ ...info, status: 'stopped', machineSandbox: undefined } as SessionInfo);
}

const queued = (e: Env) => [...e.store.work.values()].filter((w) => w.status === 'queued');

/** What the pass did before w10772: each request assessed by itself and carried out before the next. */
async function oldLoop(e: Awaited<ReturnType<typeof env>>, works: WorkItem[], after?: (id: string) => void) {
  const left: string[] = [];
  for (const w of works) {
    const cur = e.store.work.get(w.id);
    if (cur?.status !== 'queued') continue;
    if ((await e.a.assessAndRunAutoDispatch(cur, 'capacity_freed')) !== 'handled') left.push(w.id);
    after?.(w.id);
  }
  return left;
}

function pass(t: { after(fn: () => void): void }, set: Partial<typeof CAPACITY_PASS>) {
  const was = { ...CAPACITY_PASS };
  Object.assign(CAPACITY_PASS, set);
  t.after(() => void Object.assign(CAPACITY_PASS, was));
}

test('w10772: a pass over 220 queued requests starts and defers what the old loop did, with one placement result per slice', async (t) => {
  pass(t, { sliceMs: Infinity, startGapMs: 0 });
  const [was, now] = [await env(t), await env(t)];
  const leftWas = await oldLoop(was, queued(was));
  let places = 0;
  const real = now.a.placesNow.bind(now.a);
  now.a.placesNow = () => (places++, real());
  const left = await now.o.assessForCapacity(queued(now), now.o.d.autoAssess, 'live');
  assert.deepEqual(now.log, was.log);
  assert.deepEqual(left.map((w) => w.id), leftWas);
  const starts = now.log.filter((l) => l.startsWith('start '));
  assert.ok(starts.length >= 2, `starts: ${starts.join('; ')}`);
  assert.ok(now.log.some((l) => l.includes('noop_stay_queued')), 'requests past the room stay queued');
  assert.ok(now.log.some((l) => l.includes('blocking_overlaps')), 'and an overlap goes to the dispatcher');
  // One per slice: a slice ends at each start, and the start itself reads placement afresh.
  assert.ok(places <= starts.length * 2 + 1, `placement was worked out ${places} times for ${starts.length} starts`);
});

test('w10772: a computer that fills or frees while the pass yields is read by the very next request, as before', async (t) => {
  pass(t, { sliceMs: 0, startGapMs: 0 });
  const [was, now] = [await env(t), await env(t)];
  // After the 40th assessment a worker leaves its sandbox; after the 80th request the computer goes under a full load again;
  // after the 120th a request is closed, and one more sandbox frees.
  const changes = (e: Env & { log: string[] }) => {
    let n = 0;
    return () => {
      n++;
      const started = e.log.filter((l) => l.startsWith('start ')).map((l) => `s-${l.split(' ')[1]}`);
      if (n === 40) release(e, started[0]!);
      if (n === 80) occupy(e, 'outsider', 'alpha');
      if (n === 120) {
        const w = queued(e).at(-1)!;
        e.store.putWork({ ...w, status: 'done' } as WorkItem);
        release(e, started[1]!);
      }
    };
  };
  const wasChange = changes(was);
  const leftWas = await oldLoop(was, queued(was), () => wasChange());
  const nowChange = changes(now);
  const assess = now.o.d.autoAssess;
  const left = await now.o.assessForCapacity(
    queued(now),
    (w, trigger) => {
      const res = assess(w, trigger);
      // The change lands while the loop is free, between this request and the next: never inside a slice.
      if (typeof res !== 'function') {
        setImmediate(nowChange);
        return res;
      }
      return async () => {
        const r = await res();
        nowChange();
        return r;
      };
    },
    'live',
  );
  assert.deepEqual(now.log, was.log);
  assert.deepEqual(left.map((w) => w.id), leftWas);
  const starts = now.log.filter((l) => l.startsWith('start '));
  assert.ok(starts.length >= 4, `the sandboxes that freed mid-pass were given out: ${starts.join('; ')}`);
});

test('w10772: the whole pass, 220 queued and 38 ms each, never holds the event loop past the target', async (t) => {
  const e = await env(t);
  pass(t, { startGapMs: 0 });
  // The live cost of one assessment on 2026-12-23, on a stand-in clock: only assessing moves it.
  let clock = 1000;
  t.mock.method(performance, 'now', () => clock);
  const assess = e.o.d.autoAssess;
  let assessed = 0;
  e.o.d.autoAssess = (w, trigger) => {
    assessed++;
    clock += 38;
    return assess(w, trigger);
  };
  let pinged = 0;
  e.o.toDispatcher = () => void pinged++;
  let worst = 0;
  let last = clock;
  let on = true;
  const beat = () => {
    worst = Math.max(worst, clock - last);
    last = clock;
    if (on) setImmediate(beat);
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  e.agents.orchestrators.capacityMayHaveFreed('pc/alpha released');
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  setImmediate(beat);
  await until('the pass ends with its ping', () => pinged > 0);
  on = false;
  assert.ok(assessed > 40, `${assessed} assessed`);
  assert.ok(worst > 0 && worst <= TARGET_MS, `the loop was held ${worst} ms of the stand-in clock`);
  assert.equal(pinged, 1);
});

test('w10772: hasQueued answers as queued() does after every change of the queue', async (t) => {
  const { sessions } = await setupOnMachine(t);
  type Q = { uuid: string; id: string; text: string; from: string; at: string; why: string; parked?: boolean };
  const s = sessions as unknown as { queue: Q[]; saveQueue(): void; enqueue(q: Q): void };
  const same = (what: string) => {
    for (const id of ['a', 'b', 'c']) assert.equal(sessions.hasQueued(id), sessions.queued().some((q) => q.id === id), `${id} after ${what}`);
  };
  const msg = (uuid: string, id: string): Q => ({ uuid, id, text: 'go on', from: 'orchestrator', at: T0, why: 'capacity' });
  same('nothing');
  s.queue.push(msg('1', 'a'));
  same('a push');
  s.queue.push(msg('2', 'b'));
  s.saveQueue();
  same('a save');
  s.queue[0]!.parked = true;
  s.saveQueue();
  same('parking');
  assert.equal(sessions.hasQueued('a'), false);
  sessions.dropQueued('b', 'test');
  same('a drop');
  assert.equal(sessions.hasQueued('b'), false);
});
