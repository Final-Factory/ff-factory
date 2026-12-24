// w10866: the blocked-request check, its timed-leg step and the release pass let the event loop go between requests. Run in
// stretches they decide what they decide whole, and what changed while the loop was free is read again before they act.
// Nothing here is timed: a budget of -1 lets go at every step, Infinity never.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import { putRequests, setup, T0 as KIT_T0 } from './orchestratorsTestKit.ts';
import { PlaceAgain, RELEASE_AFTER_MS } from './placeAgain.ts';
import type { Pressure } from './priorityReclaim.ts';
import { LET_GO, runSliced, runWhole } from './slices.ts';
import type { Machine, MachineSandbox, SessionInfo, WorkItem, WorkPriority } from '../shared/types.ts';

const NOW = Date.parse('2026-12-24T05:00:00Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
/** Runs `fn` while the pass that called this has let the event loop go: before that pass goes on. */
const meanwhile = (fn: () => void) => void setImmediate(fn);

test('w10866: runSliced gives each stretch its own scope, and the loop goes free between them', async () => {
  const seen: string[] = [];
  let scope = 0;
  function* steps() {
    for (const x of ['a', 'b', 'c']) {
      yield;
      seen.push(`${x}${scope}`);
    }
    return seen.join();
  }
  const within = <T>(fn: () => T): T => (scope++, fn());
  const whole = runWhole(steps());
  assert.equal(whole, 'a0,b0,c0');
  seen.length = 0;
  meanwhile(() => seen.push('loop'));
  assert.equal(await runSliced(steps(), -1, within), 'loop,a2,b3,c4');
  seen.length = 0;
  scope = 0;
  assert.equal(await runSliced(steps(), Infinity, within), 'a1,b1,c1');
  // LET_GO ends a stretch with budget left.
  let n = 0;
  await runSliced((function* () { yield; yield LET_GO; yield; })(), Infinity, (fn) => (n++, fn()));
  assert.equal(n, 2);
});

// ---- The blocker watch ----

const by = { userId: 'lothsahn', displayName: 'Lothsahn' };
const item = (id: string, more: Partial<WorkItem>): WorkItem =>
  ({ id, title: id, brief: '', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'active', createdAt: iso(NOW), updatedAt: iso(NOW), sessionIds: [], overlaps: [], log: [], ...more }) as unknown as WorkItem;

/** Three requests Blocked on three whose workers stopped with nothing to wake them, a queued one, and places asked in scopes. */
function watchRig(sliceMs: number, onFlag: (id: string, work: Map<string, WorkItem>) => void = () => undefined) {
  const work = new Map<string, WorkItem>();
  const sessions = new Map<string, SessionInfo>();
  for (const n of [1, 2, 3]) {
    work.set(`w1${n}`, item(`w1${n}`, { sessionIds: [`s${n}`] }));
    work.set(`w2${n}`, item(`w2${n}`, { status: 'blocked', blocked: { kind: 'request', ref: `w1${n}`, on: 'report', what: 'its report', at: iso(NOW), by: 'worker aaaa1111' } as WorkItem['blocked'] }));
    sessions.set(`s${n}`, { id: `s${n}`, kind: 'worker', status: 'idle', lastActivityAt: iso(NOW) } as SessionInfo);
  }
  const calls: string[] = [];
  let scope = 0;
  let inScope = false;
  const watch = new BlockerWatch({
    store: { work, sessions, workRev: 0 },
    orchestrators: {
      flagDeadWait: (id: string) => (calls.push(`dead ${id}`), onFlag(id, work)),
      timedLegBoundSliced: async () => (calls.push('legs'), []),
      auditExclusions: () => (calls.push(`audit ${scope}`), []),
      cutDefaultPairs: () => (calls.push(`cut ${scope}`), []),
      flagQueuedWithRoom: () => (calls.push(`flag ${scope} ${inScope}`), ['w9']),
    },
    roomFacts: () => (calls.push(`room ${scope}`), { game: ['pc'], agent: [], held: [] }),
    placementOnce: <T>(fn: () => T): T => {
      scope++;
      inScope = true;
      try {
        return fn();
      } finally {
        inScope = false;
      }
    },
    now: () => NOW + 32 * MIN,
  } as unknown as ConstructorParameters<typeof BlockerWatch>[0]);
  watch.sliceMs = sliceMs;
  watch.placesSliceMs = sliceMs;
  return { watch, calls, work };
}

test('w10866: a look that lets go at every step does what one whole look does, in the same order; the room is read in the stretch that uses it', async () => {
  const whole = watchRig(Infinity);
  const sliced = watchRig(-1);
  const a = await whole.watch.tick();
  const b = await sliced.watch.tick();
  assert.deepEqual([...b], [...a]);
  assert.deepEqual([...a.keys()], ['w21', 'w22', 'w23', 'w9']);
  assert.deepEqual(whole.calls, ['dead w21', 'dead w22', 'dead w23', 'legs', 'audit 1', 'cut 1', 'room 1', 'flag 1 true']);
  assert.deepEqual(sliced.calls, ['dead w21', 'dead w22', 'dead w23', 'legs', 'audit 1', 'cut 2', 'room 3', 'flag 3 true']);
});

test('w10866: a request unblocked, closed or dropped while the look let go is not flagged on what it was', async () => {
  const { watch, calls } = watchRig(-1, (id, work) => {
    if (id !== 'w21') return;
    meanwhile(() => {
      const { blocked: _, ...w22 } = work.get('w22')!;
      work.set('w22', { ...w22, status: 'active' } as WorkItem);
      work.delete('w23');
    });
  });
  await watch.tick();
  assert.deepEqual(calls.filter((c) => c.startsWith('dead')), ['dead w21']);
});

test('w10866: a look asked for during a look that let go runs after it, never inside it', async () => {
  let inner: Map<string, string> | undefined;
  const { watch, calls } = watchRig(-1, (id) => {
    if (id === 'w21') meanwhile(() => void watch.tick().then((d) => (inner = d)));
  });
  let kicks = 0;
  watch.kick = () => void kicks++;
  const did = await watch.tick();
  assert.equal(inner?.size, 0);
  assert.equal(kicks, 1);
  assert.equal(did.size, 4);
  assert.equal(calls.filter((c) => c === 'legs').length, 1);
});

// ---- Timed legs ----

function legRig(t: Parameters<typeof setup>[0]) {
  const { store, o } = setup(t);
  putRequests(store, ['w1', 'w2', 'w3', 'w4'].map((id) => ({ id, status: 'queued' as const, needs: 'game' as const, timedLeg: { for: 'w90', forSession: 'nobody', from: 'pc', small: ['lap'], at: new Date(KIT_T0).toISOString() } })) as Partial<WorkItem>[] as Parameters<typeof putRequests>[1]);
  const asked: string[] = [];
  const started: string[] = [];
  let scopes = 0;
  const d = (o as unknown as { d: Record<string, unknown> }).d;
  d.placesOnce = <T>(fn: () => T): T => (scopes++, fn());
  d.placesChanged = () => undefined;
  d.withdrawStaleTimedHere = () => [];
  d.timedLegStep = (w: WorkItem) => (asked.push(w.id), { step: { start: 'lap', why: 'idle' }, big: false });
  d.startTimedLeg = (w: WorkItem) => (started.push(w.id), w.id !== 'w3');
  return { store, o, asked, started, scopes: () => scopes, d };
}

test('w10866: timed legs placed in stretches are placed as in one pass, each stretch reading the computers again', async (t) => {
  const whole = legRig(t);
  const a = whole.o.timedLegBound();
  const sliced = legRig(t);
  const b = await sliced.o.timedLegBoundSliced(-1);
  assert.deepEqual(a, ['w1', 'w2', 'w4']);
  assert.deepEqual(b, a);
  assert.deepEqual(sliced.started, whole.started);
  assert.equal(whole.scopes(), 1);
  assert.equal(sliced.scopes(), 5);
});

test('w10866: a timed leg that closed or started while the pass let go is not started by it', async (t) => {
  const r = legRig(t);
  const start = r.d.startTimedLeg as (w: WorkItem) => boolean;
  r.d.startTimedLeg = (w: WorkItem) => {
    if (w.id === 'w1')
      meanwhile(() => {
        r.store.putWork({ ...r.store.work.get('w2')!, status: 'cancelled' });
        r.store.putWork({ ...r.store.work.get('w3')!, status: 'active' });
      });
    return start(w);
  };
  assert.deepEqual(await r.o.timedLegBoundSliced(-1), ['w1', 'w4']);
  assert.deepEqual(r.started, ['w1', 'w4']);
});

// ---- The release pass ----

const worker = (id: string, sandbox: string, over: Partial<SessionInfo> = {}): SessionInfo => ({
  id, kind: 'worker', machineId: 'm5', machineSandbox: sandbox, title: id, status: 'stopped', permissionMode: 'default', createdAt: iso(NOW - 3600_000),
  lastActivityAt: iso(NOW - 5 * MIN), turns: 3, costUsd: 1, pendingPermissions: [], ...over,
});
const sandbox = (id: string): MachineSandbox => ({
  id, branch: `sandbox/${id}`, base: 'origin/master', path: `/sb/${id}`, purpose: id, status: 'ready', createdAt: iso(NOW - 86_400_000), unity: { state: 'stopped' }, sessionIds: [],
  git: { branch: `sandbox/${id}-work`, dirty: 0, untracked: 0, at: iso(NOW - MIN) },
});
const far = { wakeAt: iso(NOW + RELEASE_AFTER_MS + 60 * MIN) };

/** Three stopped workers in three sandboxes; `onSave` hears each save, `pressure` is the queued work that wants a sandbox. */
function releaseRig(over: Partial<SessionInfo>, o: { onSave?: (s: SessionInfo) => void; pressure?: () => Pressure[]; prio?: Record<string, WorkPriority>; queued?: Set<string> } = {}) {
  const sessions = new Map(['a', 'b', 'c'].map((id, i) => [id, worker(id, `slot${i + 1}`, over)]));
  const machine = { id: 'm5', sandboxes: [sandbox('slot1'), sandbox('slot2'), sandbox('slot3')] } as unknown as Machine;
  const freed: string[] = [];
  let scopes = 0;
  const p = new PlaceAgain({
    sessions: () => sessions.values(),
    machine: () => machine,
    machines: () => [machine],
    isLive: () => false,
    online: () => true,
    unityHolders: () => [],
    workOver: () => undefined,
    keepLive: () => undefined,
    queued: (id) => !!sessions.get(id)?.queuedSend,
    stopLive: () => undefined,
    stopEditor: async () => undefined,
    switchBranch: async () => ({ notes: [] }),
    save: (s) => o.onSave?.(s),
    saveMachine: () => undefined,
    note: () => undefined,
    drain: () => undefined,
    now: () => NOW,
    pass: (run) => (scopes++, run()),
    freed: (what) => void freed.push(what),
    ...(o.pressure ? { pressure: o.pressure } : {}),
    ...(o.queued ? { workQueued: (id: string) => o.queued!.has(id) } : {}),
    priorityOf: (s) => o.prio?.[s.id],
  });
  return { p, sessions, freed, scopes: () => scopes };
}

test('w10866: the release pass in stretches releases what one whole pass does, in the same order', async () => {
  const whole = releaseRig(far);
  const sliced = releaseRig(far);
  const a = whole.p.tick();
  const b = await sliced.p.tickSliced(-1);
  assert.equal(a.length, 3);
  assert.deepEqual(b, a);
  assert.deepEqual(sliced.freed, whole.freed);
  assert.equal(whole.scopes(), 1);
  assert.ok(sliced.scopes() > 3);
});

test('w10866: a worker that started, moved or went while the pass let go keeps its sandbox', async () => {
  const r = releaseRig(far, {
    onSave: (s) => {
      if (s.id !== 'a') return;
      meanwhile(() => {
        // Replaced, not changed in place: only a pass that reads it again sees it.
        r.sessions.set('b', { ...r.sessions.get('b')!, status: 'running' });
        r.sessions.delete('c');
      });
    },
  });
  const did = await r.p.tickSliced(-1);
  assert.equal(did.length, 1);
  assert.match(did[0], /^released m5\/slot1 of a /);
  assert.equal(r.sessions.get('b')!.placeReleased, undefined);
});

const want = (work: string, priority: WorkPriority = 'high'): Pressure => ({ work, title: work, priority, room: false, machines: ['m5'], preemptOn: [] });

test('w10866: a sandbox picked for queued work is left alone when that work started, or its holder rose, while the pass let go', async () => {
  const rig = (change?: (r: ReturnType<typeof releaseRig>, queued: Set<string>, prio: Record<string, WorkPriority>) => void) => {
    const queued = new Set(['w1', 'w2']);
    const prio: Record<string, WorkPriority> = { a: 'low', b: 'low', c: 'high' };
    const r = releaseRig({ wakeAt: iso(NOW + 20 * MIN) }, { pressure: () => [want('w1'), want('w2')], prio, queued, onSave: (s) => void (s.id === 'a' && s.placeReleased && change && meanwhile(() => change(r, queued, prio))) });
    return r;
  };
  const taken = (did: string[]) => did.filter((l) => l.startsWith('released')).map((l) => l.split(' ')[1]);
  assert.deepEqual(taken(rig().p.tick()), ['m5/slot1', 'm5/slot2']);
  assert.deepEqual(taken(await rig().p.tickSliced(-1)), ['m5/slot1', 'm5/slot2'], 'nothing changed: as whole');
  assert.deepEqual(taken(await rig((_r, queued) => void queued.clear()).p.tickSliced(-1)), ['m5/slot1'], 'w2 started elsewhere');
  assert.deepEqual(taken(await rig((_r, _q, prio) => void (prio.b = 'high')).p.tickSliced(-1)), ['m5/slot1'], 'its own work is as urgent now');
});

test('w10866: the release pass reads what presses, reads it again and acts in three stretches, however much budget is left', async () => {
  const reads: number[] = [];
  const r = releaseRig(far, { pressure: () => (reads.push(r.scopes()), [want('w1')]), prio: { a: 'low', b: 'low', c: 'low' }, queued: new Set(['w1']) });
  await r.p.tickSliced(Infinity);
  assert.deepEqual(reads, [1, 2]);
  assert.equal(r.scopes(), 3);
  // Closed between the two readings: nothing is picked or released.
  const c = releaseRig(far, { pressure: () => (meanwhile(() => c.p.close()), [want('w1')]), prio: { a: 'low', b: 'low', c: 'low' }, queued: new Set(['w1']) });
  assert.deepEqual(await c.p.tickSliced(Infinity), []);
  assert.equal(c.sessions.get('a')!.placeReleased, undefined);
});

test('w10866: a release pass asked for during one runs after it, and none goes on once the portal closes', async () => {
  let inside: string[][] = [];
  const r = releaseRig(far, {
    onSave: (s) => {
      if (s.id === 'a') meanwhile(() => void (inside.push(r.p.tick()), r.p.tickSliced(-1).then((d) => inside.push(d))));
    },
  });
  const before = r.scopes();
  assert.equal((await r.p.tickSliced(-1)).length, 3);
  assert.deepEqual(inside, [[], []]);
  const after = r.scopes();
  assert.ok(after > before);
  await new Promise((d) => setImmediate(d));
  await new Promise((d) => setImmediate(d));
  assert.ok(r.scopes() > after, 'the one asked for meanwhile runs now');
  r.p.close();

  const c = releaseRig(far, { onSave: (s) => void (s.id === 'a' && meanwhile(() => c.p.close())) });
  assert.equal((await c.p.tickSliced(-1)).length, 1);
  assert.equal(c.sessions.get('b')!.placeReleased, undefined);
});
