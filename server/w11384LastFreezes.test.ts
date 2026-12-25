// w11384: eliminate the remaining ~1 s portal main-thread freezes (release pass waitLive, bench priorities,
// countLive / pageCapacity, and liveCounter over dormant sessions). Tests count calls and turns, never wall-clock time.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setup, setupOnMachine, putRequests, LOTH } from './orchestratorsTestKit.ts';
import { RemoteSession } from './machines.ts';
import { liveCounter, liveOnAccount } from './secrets.ts';
import { firstBuildError } from './trunkHold.ts';
import { backfillSpend } from './spendJobs.ts';
import { SpendStore } from './spend.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import type { BenchPriority, SessionInfo, WorkItem } from '../shared/types.ts';

const dormantWorker = (id: string, machineId: string, sandbox: string, extra: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  title: `Old worker ${id}`,
  kind: 'worker',
  status: 'stopped',
  machineId,
  machineSandbox: sandbox,
  placeReleased: { at: '2026-12-01T00:00:00.000Z', sandbox, branch: 'main', why: 'done' },
  turns: 3,
  sdkSessionId: `sdk-${id}`,
  permissionMode: 'bypassPermissions',
  pendingPermissions: [],
  costUsd: 0,
  createdAt: '2026-12-01T00:00:00.000Z',
  lastActivityAt: '2026-12-01T00:00:00.000Z',
  ...extra,
});

test('w11384: tickSliced warms waitLive in slices before the per-session loop and never holds withPlacesOnce across a yield', async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const { agents, store } = env;
  const now = new Date().toISOString();
  const s: SessionInfo = {
    id: 'wkr-1',
    title: 'w1: Test work',
    kind: 'worker',
    status: 'stopped',
    machineId: 'pc',
    machineSandbox: 'alpha',
    turns: 1,
    permissionMode: 'bypassPermissions',
    pendingPermissions: [],
    costUsd: 0,
    createdAt: now,
    lastActivityAt: now,
  };
  store.putSession(s);
  putRequests(store, [{ id: 'w1', title: 'Test work', brief: 'Do it.', status: 'active', sessionIds: ['wkr-1'] }]);

  const a = agents as unknown as {
    placesPass?: unknown;
    waitLive?: { at: number; live: Map<string, unknown> };
    workLiveNow: (...args: unknown[]) => Map<string, unknown>;
  };
  a.waitLive = undefined;

  const events: string[] = [];
  const origWorkLiveNow = a.workLiveNow.bind(agents);
  a.workLiveNow = (...args: unknown[]) => {
    events.push(`workLiveNow:${String(args[1] ?? 'read')}`);
    return origWorkLiveNow(...args);
  };

  let yielded = 0;
  let placesOpenOnYield = false;
  const origSetImmediate = globalThis.setImmediate;
  t.mock.method(globalThis, 'setImmediate', ((fn: (...a: unknown[]) => void, ...rest: unknown[]) => {
    yielded++;
    if (a.placesPass) placesOpenOnYield = true;
    events.push('yield');
    return origSetImmediate(fn, ...rest);
  }) as typeof setImmediate);

  await agents.placeAgain.tickSliced();

  assert.equal(placesOpenOnYield, false, 'withPlacesOnce must never be held across a yield');
  assert.ok(yielded >= 2, `expected multiple yields during warmWaitLive + releaseSteps, got ${yielded}`);
  const noneIdx = events.indexOf('workLiveNow:none');
  const askedIdx = events.indexOf('workLiveNow:asked');
  assert.ok(noneIdx >= 0, 'warmWaitLive ran step 1 (room=none)');
  assert.ok(a.waitLive, 'waitLive was populated');
  if (askedIdx >= 0) {
    const between = events.slice(noneIdx + 1, askedIdx);
    assert.ok(between.includes('yield'), 'event loop yielded between workLiveForWaitsSteps step 1 and step 2');
  }

  // Second tickSliced within 5 s reuses warm waitLive without calling workLiveNow again.
  events.length = 0;
  await agents.placeAgain.tickSliced();
  assert.equal(events.filter((e) => e.startsWith('workLiveNow:')).length, 0, 'fresh waitLive is reused');
});

test('w11384: countLive and seatsOn match full scan with >500 dormant sessions without scanning them', async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { machines, sessions, store } = env;

  // Populate 550 dormant workers on pc.
  for (let i = 0; i < 550; i++) {
    const info = dormantWorker(`dormant-${i}`, 'pc', 'alpha');
    store.putSession(info);
    sessions.sessions.set(info.id, { id: info.id, info, live: false, stop() {} } as never);
  }
  // Add 1 running worker and 1 held-start worker on pc.
  const now = new Date().toISOString();
  const running: SessionInfo = {
    id: 'run-1',
    title: 'Running',
    kind: 'worker',
    status: 'running',
    machineId: 'pc',
    machineSandbox: 'alpha',
    turns: 1,
    permissionMode: 'bypassPermissions',
    pendingPermissions: [],
    costUsd: 0,
    createdAt: now,
    lastActivityAt: now,
  };
  store.putSession(running);
  sessions.sessions.set(running.id, { id: running.id, info: running, live: true, stop() {} } as never);

  const held: SessionInfo = {
    id: 'held-1',
    title: 'Held start',
    kind: 'worker',
    status: 'stopped',
    machineId: 'pc',
    machineSandbox: 'beta',
    turns: 0,
    permissionMode: 'bypassPermissions',
    pendingPermissions: [],
    costUsd: 0,
    createdAt: now,
    lastActivityAt: now,
  };
  store.putSession(held);
  sessions.sessions.set(held.id, { id: held.id, info: held, live: false, stop() {} } as never);
  (sessions as unknown as { queue: unknown[] }).queue.push({ id: 'held-1', text: 'hi', at: now, why: 'cap', uuid: 'u-held-1' });

  assert.ok(sessions.sessions.size > 500, 'large store path active');
  const seats = machines.seatsOn('pc');
  assert.equal(machines.runningOn('pc'), 1);
  assert.equal(seats.held, 1);
  assert.equal(seats.total, 2);
  assert.equal(seats.inSandbox.get('alpha'), 1);
  assert.equal(seats.inSandbox.get('beta'), 1);
});

test('w11384: benchPrioritiesNow matches full scan with >500 dormant sessions including movedAway and followUpOn marks', async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const { agents, store } = env;
  const now = new Date().toISOString();

  for (let i = 0; i < 550; i++) {
    store.putSession(dormantWorker(`dormant-${i}`, 'pc', 'alpha'));
  }
  const activeWorker: SessionInfo = {
    id: 'act-1',
    title: 'w10: Active',
    kind: 'worker',
    status: 'running',
    machineId: 'pc',
    machineSandbox: 'alpha',
    turns: 1,
    permissionMode: 'bypassPermissions',
    pendingPermissions: [],
    costUsd: 0,
    createdAt: now,
    lastActivityAt: now,
  };
  store.putSession(activeWorker);
  putRequests(store, [{ id: 'w10', title: 'Active', brief: 'Work', priority: 'urgent', status: 'active', sessionIds: ['act-1'] }]);

  // A dormant worker with movedAway mark must still appear in benchPriorities via store.benchMarkSessions.
  const movedWorker = dormantWorker('moved-1', 'pc', 'alpha', {
    movedAway: { machine: 'pc', to: 'other', at: now },
  });
  store.putSession(movedWorker);
  assert.ok(store.benchMarkSessions.has('moved-1'), 'benchMarkSessions tracks movedAway');

  // A dormant worker with followUpOn mark on a closed request must also appear.
  const closedReq: WorkItem = {
    id: 'w9',
    title: 'Closed',
    brief: 'Done',
    priority: 'high',
    keys: [],
    requestedBy: LOTH,
    requesters: [LOTH],
    humanAsked: true,
    status: 'done',
    createdAt: now,
    updatedAt: now,
    sessionIds: ['fu-1'],
    overlaps: [],
    asks: 0,
    log: [],
  } as WorkItem;
  store.putWork(closedReq);
  const fuWorker = dormantWorker('fu-1', 'pc', 'alpha', {
    followUpOn: { id: 'w9', at: now, by: 'lothsahn' },
  });
  store.putSession(fuWorker);
  assert.ok(store.benchMarkSessions.has('fu-1'), 'benchMarkSessions tracks followUpOn');

  assert.ok(store.sessions.size > 500, 'large store path active');
  const bp = agents.benchPriorities('pc');
  assert.equal(bp['act-1']?.priority, 'urgent');
  assert.equal(bp['moved-1']?.priority, 'low');
  assert.ok(bp['moved-1']?.away?.why.includes('moved to other'));
  assert.equal(bp['fu-1']?.priority, 'high');

  // Clearing the marks removes them from benchMarkSessions.
  store.putSession({ ...movedWorker, movedAway: undefined });
  store.removeSession('fu-1');
  assert.equal(store.benchMarkSessions.has('moved-1'), false);
  assert.equal(store.benchMarkSessions.has('fu-1'), false);
});

test('w11384: pushBenchPrioritiesSliced yields between machines, runs each in benchPass, posts outside it, and skips disconnected links', async (t) => {
  const { machines } = await setupOnMachine(t);
  const m = machines as unknown as {
    links: Map<string, unknown>;
    post: (id: string, msg: { type: string }, must?: boolean) => void;
    benchPass?: <T>(fn: () => T) => T;
    benchPrioritiesFor?: (id: string) => Record<string, BenchPriority>;
  };
  // Add a second and third fake connected machine link.
  m.links.set('m2', m.links.get('pc'));
  m.links.set('m3', m.links.get('pc'));

  const trace: string[] = [];
  let inPass = false;
  m.benchPass = (fn) => {
    inPass = true;
    trace.push('pass:enter');
    try {
      return fn();
    } finally {
      inPass = false;
      trace.push('pass:exit');
    }
  };
  m.benchPrioritiesFor = (id) => {
    assert.equal(inPass, true, `${id} read inside benchPass`);
    trace.push(`read:${id}`);
    // Simulate m3 disconnecting before its turn arrives.
    if (id === 'pc') m.links.delete('m3');
    return {} as Record<string, BenchPriority>;
  };
  const post0 = m.post.bind(machines);
  m.post = (id, msg, must) => {
    if (msg.type === 'bench_priorities') {
      assert.equal(inPass, false, `${id} posted outside benchPass`);
      trace.push(`post:${id}`);
      return;
    }
    post0(id, msg as never, must);
  };

  let yields = 0;
  const origSetImmediate = globalThis.setImmediate;
  t.mock.method(globalThis, 'setImmediate', ((fn: (...a: unknown[]) => void, ...rest: unknown[]) => {
    assert.equal(inPass, false, 'benchPass must never span a yield');
    yields++;
    trace.push('yield');
    return origSetImmediate(fn, ...rest);
  }) as typeof setImmediate);

  await machines.pushBenchPrioritiesSliced();

  assert.ok(yields >= 2, `yielded between machines (${yields})`);
  assert.ok(trace.includes('post:pc'));
  assert.ok(trace.includes('post:m2'));
  assert.ok(!trace.includes('read:m3') && !trace.includes('post:m3'), 'disconnected machine skipped after yield');
  assert.ok(trace.indexOf('post:pc') < trace.indexOf('read:m2'), 'pc posted before m2 read');
  assert.ok(trace.slice(trace.indexOf('post:pc'), trace.indexOf('read:m2')).includes('yield'), 'yielded between pc and m2');
});

test('w11384: liveCounter and liveOnAccount over store.nonStoppedSessions match full store.sessions', (t) => {
  const { store } = setup(t);
  const baseNonStopped = store.nonStoppedSessions.size;
  const basePlaceHold = store.placeHoldSessions.size;
  const now = new Date().toISOString();
  for (let i = 0; i < 550; i++) {
    // Finished stopped workers WITHOUT placeReleased (~10k+ in production): still in activeSessions, excluded from nonStoppedSessions.
    store.putSession({
      id: `stopped-${i}`,
      title: `Stopped ${i}`,
      kind: 'worker',
      status: 'stopped',
      account: 'token:fp1',
      machineId: 'pc',
      machineSandbox: 'alpha',
      turns: 2,
      sdkSessionId: `sdk-stopped-${i}`,
      permissionMode: 'bypassPermissions',
      pendingPermissions: [],
      costUsd: 0,
      createdAt: now,
      lastActivityAt: now,
    });
  }
  store.putSession({
    id: 'live-1',
    title: 'Live 1',
    kind: 'worker',
    status: 'running',
    account: 'token:fp1',
    turns: 1,
    permissionMode: 'bypassPermissions',
    pendingPermissions: [],
    costUsd: 0,
    createdAt: now,
    lastActivityAt: now,
  });
  store.putSession({
    id: 'live-2',
    title: 'Live 2',
    kind: 'worker',
    status: 'idle',
    account: 'agy:ben',
    turns: 1,
    permissionMode: 'bypassPermissions',
    pendingPermissions: [],
    costUsd: 0,
    createdAt: now,
    lastActivityAt: now,
  });

  assert.equal(store.nonStoppedSessions.size, baseNonStopped + 2);
  assert.equal(store.midTurnSessions.size, 1);
  assert.equal(store.placeHoldSessions.size, basePlaceHold + 2);

  const fromNarrow = liveCounter(store.nonStoppedSessions.values());
  const fromAll = liveCounter(store.sessions.values());
  assert.equal(fromNarrow('token:fp1'), fromAll('token:fp1'));
  assert.equal(fromNarrow('token:fp1'), 1);
  assert.equal(fromNarrow('agy:ben'), fromAll('agy:ben'));
  assert.equal(fromNarrow('agy:ben'), 1);
  assert.equal(liveOnAccount(store.nonStoppedSessions.values(), 'token:fp1'), liveOnAccount(store.sessions.values(), 'token:fp1'));
});

test('w11384: countLive, placesWork, and relevantPlaceSessions skip finished stopped workers without placeReleased', async (t) => {
  const { store, sessions, machines, agents } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const basePlaceHold = store.placeHoldSessions.size;
  const now = new Date().toISOString();
  // 550 finished stopped workers WITHOUT placeReleased (the production shape that stayed in activeSessions).
  for (let i = 0; i < 550; i++) {
    const info: SessionInfo = {
      id: `fin-${i}`,
      title: `Finished ${i}`,
      kind: 'worker',
      status: 'stopped',
      machineId: 'pc',
      machineSandbox: 'alpha',
      turns: 2,
      sdkSessionId: `sdk-fin-${i}`,
      permissionMode: 'bypassPermissions',
      pendingPermissions: [],
      costUsd: 0,
      createdAt: now,
      lastActivityAt: now,
    };
    store.putSession(info);
    sessions.adopt(new RemoteSession(info, machines));
  }
  const runningInfo: SessionInfo = {
    id: 'run-narrow',
    title: 'Running',
    kind: 'worker',
    status: 'running',
    machineId: 'pc',
    machineSandbox: 'alpha',
    turns: 1,
    permissionMode: 'bypassPermissions',
    pendingPermissions: [],
    costUsd: 0,
    createdAt: now,
    lastActivityAt: now,
  };
  store.putSession(runningInfo);
  const runHandle = new RemoteSession(runningInfo, machines);
  runHandle.liveFlag = true;
  sessions.adopt(runHandle);

  assert.equal(store.midTurnSessions.size, 1);
  assert.equal(store.placeHoldSessions.size, basePlaceHold + 1);
  assert.deepEqual([...machines.liveSessionIds()], ['run-narrow']);

  // Count Map.get lookups on sessions.sessions during countLive (seatsOn) and placesWork (pageCapacity).
  let sessionGets = 0;
  const origGet = sessions.sessions.get.bind(sessions.sessions);
  sessions.sessions.get = ((id: string) => {
    sessionGets++;
    return origGet(id);
  }) as typeof sessions.sessions.get;

  const seats = machines.seatsOn('pc');
  assert.equal(seats.total, 1);
  assert.ok(sessionGets <= 10, `countLive should only visit midTurn/starting/queued sessions, got ${sessionGets} lookups`);

  sessionGets = 0;
  const cap = agents.pageCapacity('pc');
  assert.equal(cap?.agents.used, 1);
  assert.ok(sessionGets <= 25, `pageCapacity should skip 550 finished stopped workers, got ${sessionGets} lookups`);

  // Clearing liveFlag removes from liveSessionIds, and stopping removes from midTurnSessions & placeHoldSessions.
  runHandle.liveFlag = false;
  assert.deepEqual([...machines.liveSessionIds()], []);
  store.putSession({ ...runningInfo, status: 'stopped', sdkSessionId: 'sdk-run' });
  assert.equal(store.midTurnSessions.size, 0);
  assert.equal(store.placeHoldSessions.size, basePlaceHold);
});

test('w11384: allCiHolds, isMassMergeHold, and ciHoldRelease use ciHoldWork/openWork instead of scanning store.work', (t) => {
  const { store, agents } = setup(t);
  const { orchestrators } = agents;
  const now = new Date().toISOString();
  const baseWork = { keys: [], requesters: [], humanAsked: false, overlaps: [], asks: 0, log: [] };
  for (let i = 1; i <= 300; i++) {
    store.putWork({
      ...baseWork,
      id: `w${i}`,
      title: `Closed ${i}`,
      brief: '',
      status: 'done',
      priority: 'normal',
      requestedBy: LOTH,
      sessionIds: [],
      createdAt: now,
      updatedAt: now,
    });
  }
  store.putWork({
    ...baseWork,
    id: 'w900',
    title: 'Mass merge holder',
    brief: '',
    status: 'active',
    priority: 'normal',
    requestedBy: LOTH,
    sessionIds: [],
    createdAt: now,
    updatedAt: now,
    ciHolds: [{ id: 'w900.h1', repo: 'Final-Factory/FinalFactory', prs: [], by: 'lothsahn', why: 'batch', at: now, kind: 'mass-merge', phase: 'merging' }],
  });
  store.putWork({
    ...baseWork,
    id: 'w901',
    title: 'Held PR',
    brief: '',
    status: 'blocked',
    priority: 'normal',
    requestedBy: LOTH,
    sessionIds: [],
    createdAt: now,
    updatedAt: now,
    blocked: { kind: 'ci', ciHold: 'w900.h1', what: 'held', by: 's1', at: now },
    ciHeld: { hold: 'w900.h1', at: now, gates: [{ kind: 'ci', ref: 'Final-Factory/FinalFactory#1', what: 'CI', by: 's1', at: now }] },
  });

  assert.equal(store.ciHoldWork.size, 1);
  let workValuesCalls = 0;
  const origValues = store.work.values.bind(store.work);
  store.work.values = (() => {
    workValuesCalls++;
    return origValues();
  }) as typeof store.work.values;

  assert.equal(orchestrators.allCiHolds().length, 1);
  assert.equal(orchestrators.isMassMergeHold('w900.h1'), true);
  assert.equal(orchestrators.isMassMergeHold('w900.h99'), false);
  const released = orchestrators.ciHoldRelease(() => false);
  assert.equal(released.length, 0);
  assert.equal(workValuesCalls, 0, 'allCiHolds, isMassMergeHold, and ciHoldRelease must not scan full store.work');
});

test('w11384: firstBuildError parses C# and Rust errors with ANSI/timestamps and base commit', () => {
  const csLog = [
    '2026-12-25T10:30:01.000Z HEAD is now at a1b2c3d Merge 1111111 into 2222222',
    '2026-12-25T10:30:02.000Z ' + 'x'.repeat(2000),
    '2026-12-25T10:30:03.000Z \x1b[36mAssets/Scripts/Foo.cs\x1b[0m(42,13): error CS0103: The name bar does not exist',
  ].join('\r\n');
  const cs = firstBuildError(csLog, 'csharp');
  assert.deepEqual(cs, {
    key: 'Assets/Scripts/Foo.cs:42:13 CS0103',
    file: 'Assets/Scripts/Foo.cs',
    error: 'Assets/Scripts/Foo.cs(42,13): error CS0103: The name bar does not exist',
    base: '2222222',
  });

  const rsLog = [
    '2026-12-25T10:30:01.000Z HEAD is now at a1b2c3d Merge 3333333 into 4444444',
    '2026-12-25T10:30:02.000Z error: could not compile `ffu`',
    '2026-12-25T10:30:03.000Z \x1b[1m\x1b[31merror[E0308]\x1b[0m: mismatched types',
    '2026-12-25T10:30:03.001Z  --> crates/sim/src/lib.rs:10:5',
  ].join('\n');
  const rs = firstBuildError(rsLog, 'rust');
  assert.deepEqual(rs, {
    key: 'crates/sim/src/lib.rs:10:5 [E0308] mismatched types',
    file: 'crates/sim/src/lib.rs',
    error: 'error[E0308]: mismatched types',
    base: '4444444',
  });
});

test('w11384: backfillSpend checks transcripts off the event loop via transcriptIdsAsync (0 sync hasTranscript calls)', async (t) => {
  const { store } = setup(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11384-spend-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spend = new SpendStore(dir, { work: () => [], session: (id) => store.sessions.get(id), priorResults: () => 0 });
  const now = new Date().toISOString();
  for (let i = 0; i < 20; i++) {
    store.putSession({
      id: `s-${i}`,
      title: `Session ${i}`,
      kind: 'worker',
      status: 'stopped',
      turns: 1,
      permissionMode: 'bypassPermissions',
      pendingPermissions: [],
      costUsd: 0,
      createdAt: now,
      lastActivityAt: now,
    });
  }
  let syncChecks = 0;
  let asyncDirReads = 0;
  const origSync = store.hasTranscript.bind(store);
  store.hasTranscript = ((id: string) => {
    syncChecks++;
    return origSync(id);
  }) as typeof store.hasTranscript;
  const origAsync = store.transcriptIdsAsync.bind(store);
  store.transcriptIdsAsync = (async () => {
    asyncDirReads++;
    return origAsync();
  }) as typeof store.transcriptIdsAsync;

  // Write both a plain .jsonl transcript and a compressed .jsonl.gz transcript on disk to verify transcriptIdsAsync/hasTranscriptIn/hasTranscriptAsync.
  const line = JSON.stringify({ seq: 1, t: now, kind: 'result', costUsd: 0.25, durationMs: 1000 }) + '\n';
  store.append('s-0', { kind: 'result', costUsd: 0.25, durationMs: 1000 } as never);
  const gzPath = path.join((store as unknown as { transcriptDir: string }).transcriptDir, 's-1.jsonl.gz');
  fs.writeFileSync(gzPath, zlib.gzipSync(Buffer.from(line, 'utf8')));

  const res = await backfillSpend(store, spend, { log() {}, warn() {} });
  assert.equal(syncChecks, 0, 'backfillSpend must not call synchronous store.hasTranscript');
  assert.equal(asyncDirReads, 1, 'backfillSpend should read transcript directory once asynchronously');
  assert.equal(res.sessions, 2, 'backfillSpend processed both plain/pending and .jsonl.gz transcripts');
  assert.equal(await store.hasTranscriptAsync('s-0'), true);
  assert.equal(await store.hasTranscriptAsync('s-1'), true);
  assert.equal(await store.hasTranscriptAsync('s-2'), false);
});
