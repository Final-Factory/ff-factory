// w7753: the event-loop blocks of 1 s or more left after #1843 (stall profiles, 2026-12-02 16:17-16:55Z): places() and
// workOver outside a placement pass scanned the whole ledger per agent, pushBenchPriorities indexed the ledger once per
// machine and asked servedBy of the whole ledger per worker, and the blocker watch cleared every gate in one go. Each fix keeps
// its answer; these tests hold that. CI runs no timing tests: scripts/bench-loop-blocks.ts measures the times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupOnMachine, putRequests, LOTH } from './orchestratorsTestKit.ts';
import { GATE_SLICE_MS } from './blockerWatch.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

const T0 = new Date(Date.now() - 600_000).toISOString();
const worker = (id: string, o: Partial<SessionInfo> = {}) =>
  ({ id, kind: 'worker', title: `${id}`, status: 'stopped', permissionMode: 'bypassPermissions', createdAt: T0, lastActivityAt: T0, turns: 1, costUsd: 0, pendingPermissions: [], requestedBy: LOTH, machineId: 'pc', machineSandbox: 'alpha', ...o }) as SessionInfo;

type Inside = { workOver(i: SessionInfo): string | undefined; byWorkerKept?: { rev: number }; bySessionKept?: { rev: number } };

test('w7753: workOver outside a placement pass reads the requests-by-worker index, built once per ledger revision, and follows each save', async (t) => {
  const { agents, store } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const a = agents as unknown as Inside;
  store.putSession(worker('x1'));
  store.putSession(worker('x2'));
  putRequests(store, [
    { id: 'w1', status: 'active', sessionIds: ['x1'] },
    { id: 'w2', status: 'active', sessionIds: ['x2'] },
  ]);
  const x1 = store.sessions.get('x1')!;
  assert.equal(a.workOver(x1), undefined, 'its open request: its work is not over');
  const kept = a.byWorkerKept;
  assert.ok(kept, 'outside a pass, the index was built');
  assert.equal(a.workOver(store.sessions.get('x2')!), undefined);
  assert.equal(a.byWorkerKept, kept, 'and kept for the next worker while no request was saved');
  const w1 = store.work.get('w1')!;
  store.putWork({ ...w1, status: 'done' } as WorkItem);
  assert.match(a.workOver(x1) ?? '', /its request is closed \(w1 done\)/, 'a save is read: the index is built again at the new revision');
  assert.notEqual(a.byWorkerKept, kept);
  // Handed to another worker: the request names both, so it is in the old worker's list as before.
  store.putSession(worker('x3'));
  const w2 = store.work.get('w2')!;
  store.putWork({ ...w2, sessionIds: ['x2', 'x3'], links: { x2: { at: T0, how: 'sent' }, x3: { at: new Date().toISOString(), how: 'sent' } } } as WorkItem);
  assert.match(a.workOver(store.sessions.get('x2')!) ?? '', /with another worker now \(w2: x3\)/);
});

test('w7753: places() outside a pass works each machine out as one pass would, and leaves no pass behind', async (t) => {
  const { agents, store } = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  store.putSession(worker('x1', { status: 'running' }));
  putRequests(store, [{ id: 'w1', status: 'active', sessionIds: ['x1'] }]);
  const bare = agents.places();
  const inPass = agents.withPlacesOnce(() => agents.places());
  assert.deepEqual(bare, inPass);
  assert.equal((agents as unknown as { placesPass?: unknown }).placesPass, undefined, 'the pass places() made ended with it');
});

test('w7753: bench priorities read each worker\'s requests from one index per ledger revision, with the same answer as from the ledger', async (t) => {
  const { agents, store } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const a = agents as unknown as Inside & { benchPrioritiesNow(m: string): Record<string, { priority: string; requests: string[] }> };
  store.putSession(worker('x1', { status: 'running' }));
  const old = new Date(Date.now() - 300_000).toISOString();
  const late = new Date(Date.now() - 60_000).toISOString();
  // Like w6850: it holds an urgent request and a high one; its current turn serves the high one (sent last).
  putRequests(store, [
    { id: 'w1', status: 'active', priority: 'urgent', sessionIds: ['x1'], links: { x1: { at: old, how: 'sent' } } },
    { id: 'w2', status: 'active', priority: 'high', sessionIds: ['x1'], links: { x1: { at: late, how: 'sent' } } },
    { id: 'w3', status: 'active', priority: 'frantic', sessionIds: ['other'] },
  ]);
  const first = a.benchPrioritiesNow('pc');
  assert.equal(first.x1?.priority, 'high', 'the request its turn serves, not the top of all it holds (w6850)');
  const kept = a.bySessionKept;
  assert.ok(kept);
  assert.deepEqual(a.benchPrioritiesNow('pc'), first);
  assert.equal(a.bySessionKept, kept, 'kept while no request was saved');
  store.putWork({ ...store.work.get('w2')!, status: 'done' } as WorkItem);
  assert.equal(a.benchPrioritiesNow('pc').x1?.priority, 'urgent', 'a save is read: only the urgent one is open');
  assert.notEqual(a.bySessionKept, kept);
});

test('w7753: the blocker watch lets the portal answer between cleared gates once a slice has run', async (t) => {
  const { BlockerWatch } = await import('./blockerWatch.ts');
  const { agents, store } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const o = agents.orchestrators;
  const n = 6;
  const done = new Date(Date.now() - 60_000).toISOString();
  // Each request waits on one that closed: its gate clears in the look.
  putRequests(store, [
    ...Array.from({ length: n }, (_, i) => ({ id: `w${10 + i}`, status: 'done' as const, closedAt: done })),
    ...Array.from({ length: n }, (_, i) => ({ id: `w${30 + i}`, status: 'blocked' as const, blocked: { kind: 'request', ref: `w${10 + i}`, why: `w${10 + i} finishing`, by: 'orchestrator', at: done } as never })),
  ]);
  // Each clear takes longer than a slice, as 50 resumes in one tick did live.
  const cleared: string[] = [];
  const turns: number[] = [];
  let turn = 0;
  const tick = setInterval(() => turn++, 0);
  t.after(() => clearInterval(tick));
  const busy = (ms: number) => {
    const end = performance.now() + ms;
    while (performance.now() < end);
  };
  const wrap = (name: 'unblock' | 'gatesCleared') => {
    const real = (o as unknown as Record<string, (...x: unknown[]) => unknown>)[name].bind(o);
    (o as unknown as Record<string, unknown>)[name] = (id: string, ...rest: unknown[]) => {
      busy(GATE_SLICE_MS + 5);
      cleared.push(id);
      turns.push(turn);
      return real(id, ...rest);
    };
  };
  wrap('unblock');
  wrap('gatesCleared');
  const watch = new BlockerWatch({ store, orchestrators: o } as unknown as ConstructorParameters<typeof BlockerWatch>[0]);
  await watch.tick();
  assert.deepEqual(cleared.sort(), Array.from({ length: n }, (_, i) => `w${30 + i}`), 'every gate cleared, as before');
  for (let i = 0; i < n; i++) assert.notEqual(store.work.get(`w${30 + i}`)!.status, 'blocked');
  // A 0 ms timer stands for the portal's other work; the first yield can come before it is due, so one turn may hold two.
  assert.ok(new Set(turns).size >= n - 1, `the clears were split across turns of the loop (${turns.join(',')})`);
});

test('w7753: places() outside a pass works out every machine inside a placement pass of its own (review w7776, should-fix 1)', async (t) => {
  const { agents, store } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  store.putSession(worker('x1', { status: 'running' }));
  putRequests(store, [{ id: 'w1', status: 'active', sessionIds: ['x1'] }]);
  const a = agents as unknown as { placesNow(): unknown; placesPass?: unknown };
  const real = a.placesNow.bind(agents);
  const inPass: boolean[] = [];
  a.placesNow = () => {
    inPass.push(!!a.placesPass);
    return real();
  };
  agents.places();
  assert.deepEqual(inPass, [true], 'worked out once, inside a pass, not over the whole ledger per agent');
});

test('w7753: a worker started since the ffu slot report, on an open FFU request, counts as placed there (review w7776, should-fix 2)', async (t) => {
  const { agents, store } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const reportAt = new Date(Date.now() - 3_600_000).toISOString();
  const ffuSlots = { at: reportAt, max: 4, slots: [{ id: 'slot1', holder: 's-slot1', free: false, stale: false }, { id: 'slot2', free: true, stale: false }] };
  const m = (agents as unknown as { machines: { statsOf(id: string): unknown } }).machines;
  const realStats = m.statsOf.bind(m);
  m.statsOf = (id: string) => (id === 'pc' ? { ...((realStats(id) as object) ?? { memTotalBytes: 64e9, memFreeBytes: 32e9 }), ffuSlots } : realStats(id));
  store.putSession(worker('f1', { status: 'running' }));
  store.putSession(worker('g1', { status: 'running' }));
  // Placed as live handles (the placement reads agents' sessions, not the store's).
  const handles = (agents as unknown as { sessions: { sessions: Map<string, { info: SessionInfo }> } }).sessions.sessions;
  for (const id of ['f1', 'g1']) handles.set(id, { info: store.sessions.get(id)!, stop: () => {} } as never);
  t.after(() => ['f1', 'g1'].forEach((id) => handles.delete(id)));
  putRequests(store, [
    { id: 'w1', status: 'active', repo: 'Final-Factory/ffu', sessionIds: ['f1'] },
    { id: 'w2', status: 'active', repo: 'Final-Factory/FinalFactory', sessionIds: ['g1'] },
  ]);
  const pc = agents.places().find((c) => c.id === 'pc');
  assert.ok(pc, 'the machine is placed');
  assert.equal(pc.ffuPlaced, 1, 'f1 (FFU, started since the report) counts; g1 (another repo) does not');
  // w10337: its turn ended (it waits for its CI or a person): it is not about to build.
  const f1 = handles.get('f1')!;
  const wasRunning = f1.info;
  f1.info = { ...wasRunning, status: 'idle' };
  assert.equal(agents.places().find((c) => c.id === 'pc')?.ffuPlaced, undefined, 'its turn ended: it no longer counts');
  f1.info = { ...wasRunning, status: 'starting' };
  assert.equal(agents.places().find((c) => c.id === 'pc')?.ffuPlaced, 1, 'starting: it counts');
  store.putWork({ ...store.work.get('w1')!, status: 'done' } as WorkItem);
  assert.equal(agents.places().find((c) => c.id === 'pc')?.ffuPlaced, undefined, 'its request closed: it no longer counts');
});
