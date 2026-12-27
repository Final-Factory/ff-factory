// w11384: randomized state-transition equivalence tests comparing kept indexes (midTurnSessions, nonStoppedSessions,
// placeHoldSessions, benchMarkSessions, ciHoldWork, liveRemoteIds) and their consumers (countLive, placesWork, occupiedIn)
// against full scans after every step, including portal restart from disk and sliced production self-check/rebuild.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store, isPlaceIdleSession } from './store.ts';
import { RemoteSession } from './machines.ts';
import { occupiedIn, PlaceAgain } from './placeAgain.ts';
import { setupOnMachine, LOTH } from './orchestratorsTestKit.ts';
import { isMidTurn } from './sessions.ts';
import type { Machine, SessionInfo, SessionStatus, WorkItem } from '../shared/types.ts';

/** Deterministic xorshift32 PRNG so failures reproduce identically. */
function rng(seed: number) {
  let x = seed >>> 0;
  return () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return (x >>> 0) / 0x100000000;
  };
}

const pick = <T>(r: () => number, arr: readonly T[]): T => arr[Math.floor(r() * arr.length)];
const sorted = (it: Iterable<string>) => [...it].sort();

function assertAllStoreIndexesMatch(store: Store, step: string) {
  const wantMidTurn: string[] = [];
  const wantNonStopped: string[] = [];
  const wantPlaceHold: string[] = [];
  const wantBenchMark: string[] = [];
  for (const [id, s] of store.sessions) {
    if (isMidTurn(s)) wantMidTurn.push(id);
    if (s.status !== 'stopped' && s.status !== 'error') wantNonStopped.push(id);
    if (!isPlaceIdleSession(s)) wantPlaceHold.push(id);
    if (s.movedAway || s.followUpOn) wantBenchMark.push(id);
  }
  assert.deepEqual(sorted(store.midTurnSessions.keys()), sorted(wantMidTurn), `${step}: midTurnSessions`);
  assert.deepEqual(sorted(store.nonStoppedSessions.keys()), sorted(wantNonStopped), `${step}: nonStoppedSessions`);
  assert.deepEqual(sorted(store.placeHoldSessions.keys()), sorted(wantPlaceHold), `${step}: placeHoldSessions`);
  assert.deepEqual(sorted(store.benchMarkSessions.keys()), sorted(wantBenchMark), `${step}: benchMarkSessions`);

  const wantCiHold: string[] = [];
  for (const [id, w] of store.work) if (w.ciHolds?.length) wantCiHold.push(id);
  assert.deepEqual(sorted(store.ciHoldWork.keys()), sorted(wantCiHold), `${step}: ciHoldWork`);
}

test('w11384 fuzz: kept indexes and countLive/placesWork/occupiedIn match full scans across 300 random transitions + restart', async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { store, sessions, machines, agents } = env;
  const r = rng(0x11384f00);
  const nowMs = Date.now();
  const nowIso = new Date(nowMs).toISOString();

  // Seed >500 finished stopped workers (without placeReleased) so every >500 narrow-index path is active.
  for (let i = 0; i < 510; i++) {
    const info: SessionInfo = {
      id: `hist-${i}`,
      title: `Historical ${i}`,
      kind: 'worker',
      status: 'stopped',
      machineId: 'pc',
      machineSandbox: i % 2 === 0 ? 'alpha' : 'beta',
      turns: 2,
      sdkSessionId: `sdk-hist-${i}`,
      permissionMode: 'bypassPermissions',
      pendingPermissions: [],
      costUsd: 0,
      createdAt: '2026-12-01T00:00:00.000Z',
      lastActivityAt: '2026-12-01T00:00:00.000Z',
    };
    store.putSession(info);
    sessions.adopt(new RemoteSession(info, machines));
  }

  // Dynamic pool of 16 worker sessions that undergo all lifecycle transitions.
  const pool: string[] = [];
  const makeWorker = (id: string, sb: string): SessionInfo => ({
    id,
    title: `Worker ${id}`,
    kind: 'worker',
    status: 'stopped',
    machineId: 'pc',
    machineSandbox: sb,
    turns: 0,
    permissionMode: 'bypassPermissions',
    pendingPermissions: [],
    costUsd: 0,
    createdAt: nowIso,
    lastActivityAt: nowIso,
  });
  for (let i = 0; i < 16; i++) {
    const id = `w-${i}`;
    pool.push(id);
    const info = makeWorker(id, i % 2 === 0 ? 'alpha' : 'beta');
    store.putSession(info);
    sessions.adopt(new RemoteSession(info, machines));
  }

  // Dynamic work items for openWork / ciHolds transitions.
  const workIds = ['w100', 'w101', 'w102', 'w103'];
  const putW = (id: string, status: WorkItem['status'], sids: string[], ciHolds?: WorkItem['ciHolds']) => {
    store.putWork({
      id,
      title: `Work ${id}`,
      brief: '',
      status,
      priority: 'normal',
      requestedBy: LOTH,
      sessionIds: sids,
      keys: [],
      requesters: [],
      humanAsked: false,
      overlaps: [],
      asks: 0,
      log: [],
      createdAt: nowIso,
      updatedAt: nowIso,
      ...(ciHolds ? { ciHolds } : {}),
    });
  };
  for (const wid of workIds) putW(wid, 'active', []);

  // Reference full-scan helpers (bypassing >500 narrow paths).
  const fullScanCountLive = () => {
    let total = 0;
    let held = 0;
    const bySb = new Map<string, number>();
    const starting = (machines as unknown as { starting: Map<string, unknown> }).starting;
    for (const s of sessions.sessions.values()) {
      if (s.info.machineId !== 'pc') continue;
      const sb = s.info.machineSandbox;
      const runs = isMidTurn(s.info) || starting.has(s.info.id);
      if (runs) {
        if (sb !== '') total++;
        if (sb) bySb.set(sb, (bySb.get(sb) ?? 0) + 1);
      } else if (sb !== '' && s.info.kind === 'worker' && !s.info.turns && !s.info.releaseDue && !s.info.placeReleased && !isMidTurn(s.info) && sessions.hasQueued(s.info.id)) {
        held++;
      }
    }
    return { total: total + held, running: total, held, bySb };
  };

  const fullScanOccupiedIn = (now: number) => {
    const sess = [...store.sessions.values()].filter((s) => s.machineId === 'pc' && s.machineSandbox);
    const m = occupiedIn({
      sessions: sess,
      live: (id) => !!sessions.sessions.get(id)?.live,
      unityHolders: [],
      now,
    });
    return Object.fromEntries([...m.entries()].map(([k, v]) => [k, [...v].sort()]).sort());
  };

  const narrowOccupiedIn = (now: number) => {
    const relevant = (agents as unknown as { relevantPlaceSessions: () => SessionInfo[] }).relevantPlaceSessions();
    const sess = relevant.filter((s) => s.machineId === 'pc' && s.machineSandbox);
    const m = occupiedIn({
      sessions: sess,
      live: (id) => !!sessions.sessions.get(id)?.live,
      unityHolders: [],
      now,
    });
    return Object.fromEntries([...m.entries()].map(([k, v]) => [k, [...v].sort()]).sort());
  };

  const fullScanPlacesWorkLive = () => {
    let live = 0;
    for (const s of sessions.sessions.values()) {
      if (s.info.kind !== 'orchestrator' && s.info.machineId === 'pc' && s.info.machineSandbox && s.live) live++;
    }
    return live;
  };

  const queue = (sessions as unknown as { queue: { id: string; text: string; at: string; why: string; uuid: string }[] }).queue;
  const starting = (machines as unknown as { starting: Map<string, { at: number }> }).starting;
  let nextId = 100;

  for (let step = 0; step < 300; step++) {
    const tag = `step ${step}`;
    const op = Math.floor(r() * 13);
    const id = pick(r, pool);
    const h = sessions.sessions.get(id) as RemoteSession | undefined;
    const info = store.sessions.get(id);

    if (op === 0 && info && h) {
      // Start turn
      info.status = pick(r, ['starting', 'running', 'waiting_permission'] as SessionStatus[]);
      h.liveFlag = true;
      if (r() < 0.5) starting.set(id, { at: Date.now() });
      else starting.delete(id);
      store.putSession(info);
    } else if (op === 1 && info && h) {
      // Turn end -> idle
      info.status = 'idle';
      info.turns = (info.turns || 0) + 1;
      info.sdkSessionId = info.sdkSessionId ?? `sdk-${id}`;
      starting.delete(id);
      store.putSession(info);
    } else if (op === 2 && info && h) {
      // Stop
      info.status = 'stopped';
      h.liveFlag = false;
      starting.delete(id);
      store.putSession(info);
    } else if (op === 3 && info && h) {
      // Error
      info.status = 'error';
      h.liveFlag = false;
      starting.delete(id);
      store.putSession(info);
    } else if (op === 4) {
      // Adopt new or remove existing
      if (pool.length < 24 && r() < 0.6) {
        const nid = `dyn-${nextId++}`;
        const ninfo = makeWorker(nid, pick(r, ['alpha', 'beta']));
        store.putSession(ninfo);
        const nh = new RemoteSession(ninfo, machines);
        nh.liveFlag = r() < 0.5;
        sessions.adopt(nh);
        pool.push(nid);
      } else if (pool.length > 8 && h) {
        sessions.remove(id);
        starting.delete(id);
        for (let k = queue.length - 1; k >= 0; k--) if (queue[k].id === id) queue.splice(k, 1);
        pool.splice(pool.indexOf(id), 1);
      }
    } else if (op === 5 && info) {
      // Hold / releaseDue / preempted / wakeAt / pendingPermissions toggle
      const f = Math.floor(r() * 5);
      if (f === 0) info.heldSince = info.heldSince ? undefined : nowIso;
      else if (f === 1) info.releaseDue = info.releaseDue ? undefined : { at: nowIso, why: 'idle' };
      else if (f === 2) info.preempted = info.preempted ? undefined : { at: nowIso, for: 'w100', sandbox: info.machineSandbox ?? 'alpha' };
      else if (f === 3) info.wakeAt = info.wakeAt ? undefined : new Date(nowMs + 10 * 60_000).toISOString();
      else info.pendingPermissions = info.pendingPermissions.length ? [] : [{ requestId: 'p1', toolName: 'Bash', input: {}, createdAt: nowIso }];
      store.putSession(info);
    } else if (op === 6 && info) {
      // Release / un-release sandbox
      if (info.placeReleased) delete info.placeReleased;
      else {
        info.placeReleased = { at: nowIso, sandbox: info.machineSandbox ?? 'alpha', branch: 'main', why: 'released' };
        delete info.heldSince;
        delete info.releaseDue;
      }
      store.putSession(info);
    } else if (op === 7 && info) {
      // Queue / dequeue message
      const idx = queue.findIndex((q) => q.id === id);
      if (idx >= 0) {
        queue.splice(idx, 1);
        delete info.queuedSend;
      } else {
        queue.push({ id, text: 'hi', at: nowIso, why: 'cap', uuid: `u-${step}` });
        info.queuedSend = 'cap';
      }
      store.putSession(info);
    } else if (op === 8) {
      // Computer lost (all remote liveFlag -> false)
      for (const s of sessions.sessions.values()) if (s instanceof RemoteSession && s.info.machineId === 'pc') s.liveFlag = false;
    } else if (op === 9) {
      // Computer back (subset of remote sessions report live)
      for (const pid of pool) {
        const ph = sessions.sessions.get(pid);
        if (ph instanceof RemoteSession && r() < 0.35) ph.liveFlag = true;
      }
    } else if (op === 10 && info) {
      // Bench marks (movedAway / followUpOn)
      if (r() < 0.5) info.movedAway = info.movedAway ? undefined : { at: nowIso, machine: 'pc', to: 'm2' };
      else info.followUpOn = info.followUpOn ? undefined : { id: 'w100', at: nowIso, by: 'lothsahn' };
      store.putSession(info);
    } else if (op === 11) {
      // Work item status & ciHolds transitions
      const wid = pick(r, workIds);
      const st = pick(r, ['active', 'blocked', 'done'] as WorkItem['status'][]);
      const hasHold = r() < 0.4;
      putW(wid, st, [pick(r, pool)], hasHold ? [{ id: `${wid}.h1`, repo: 'Final-Factory/FinalFactory', prs: [], by: 'lothsahn', why: 'test', at: nowIso, kind: 'mass-merge', phase: 'merging' }] : undefined);
    } else if (op === 12 && info) {
      // Reset to finished stopped worker without placeReleased
      info.status = 'stopped';
      info.turns = 3;
      info.sdkSessionId = `sdk-${id}`;
      delete info.placeReleased;
      delete info.heldSince;
      delete info.releaseDue;
      delete info.preempted;
      delete info.wakeAt;
      delete info.wakeNote;
      delete info.queuedSend;
      delete info.queuedOn;
      info.pendingPermissions = [];
      if (h) h.liveFlag = false;
      starting.delete(id);
      store.putSession(info);
    }

    // Verify ALL Store indexes match full scan.
    assertAllStoreIndexesMatch(store, tag);

    // Verify liveRemoteIds matches full scan.
    const wantLive: string[] = [];
    for (const [sid, sh] of sessions.sessions) if (sh instanceof RemoteSession && sh.liveFlag) wantLive.push(sid);
    assert.deepEqual(sorted(machines.liveSessionIds()), sorted(wantLive), `${tag}: liveRemoteIds`);

    // Verify countLive (seatsOn / runningOn) matches full scan.
    const refLive = fullScanCountLive();
    const gotSeats = machines.seatsOn('pc');
    assert.equal(gotSeats.total, refLive.total, `${tag}: seatsOn.total`);
    assert.equal(gotSeats.held, refLive.held, `${tag}: seatsOn.held`);
    assert.equal(machines.runningOn('pc'), refLive.running, `${tag}: runningOn`);

    // Verify placesWork (pageCapacity / places) live & midTurn counts match full scan.
    const cap = agents.pageCapacity('pc');
    assert.ok(cap, `${tag}: pageCapacity`);
    assert.equal(cap.agents.used, refLive.total, `${tag}: pageCapacity.agents.used`);
    const places = (agents as unknown as { placesWork: (only?: string) => { live: number; midTurn: number }[] }).placesWork('pc');
    assert.equal(places[0]?.live, fullScanPlacesWorkLive(), `${tag}: placesWork.live`);
    assert.equal(places[0]?.midTurn, refLive.total, `${tag}: placesWork.midTurn`);

    // Verify occupiedIn via relevantPlaceSessions matches full scan.
    const checkNow = Date.now();
    assert.deepEqual(narrowOccupiedIn(checkNow), fullScanOccupiedIn(checkNow), `${tag}: occupiedIn`);
  }

  // Portal restart simulation: flush to disk, load into a fresh Store, verify every index matches full scan.
  store.flush();
  const reloaded = new Store(env.dir);
  assert.equal(reloaded.sessions.size, store.sessions.size, 'reloaded session count');
  assert.equal(reloaded.work.size, store.work.size, 'reloaded work count');
  assertAllStoreIndexesMatch(reloaded, 'after portal restart from disk');
});

test('w11384: auditIndexesSliced and auditLiveRemoteIdsSliced detect drift, log WARNING naming id, and rebuild', async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const { store, sessions, machines } = env;
  const now = new Date().toISOString();

  const s1: SessionInfo = {
    id: 'drift-run',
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
  store.putSession(s1);
  const h1 = new RemoteSession(s1, machines);
  h1.liveFlag = true;
  sessions.adopt(h1);

  store.putWork({
    id: 'w777',
    title: 'CI hold work',
    brief: '',
    status: 'active',
    priority: 'normal',
    requestedBy: LOTH,
    sessionIds: ['drift-run'],
    keys: [],
    requesters: [],
    humanAsked: false,
    overlaps: [],
    asks: 0,
    log: [],
    createdAt: now,
    updatedAt: now,
    ciHolds: [{ id: 'w777.h1', repo: 'Final-Factory/FinalFactory', prs: [], by: 'lothsahn', why: 'test', at: now, kind: 'mass-merge', phase: 'merging' }],
  });

  // Clean state: 0 diffs.
  assert.deepEqual(await store.auditIndexesSliced(), []);
  assert.deepEqual(await machines.auditLiveRemoteIdsSliced(), []);

  // Deliberately corrupt indexes (simulating a direct mutation that bypassed putSession/putWork/liveFlag).
  store.midTurnSessions.delete('drift-run');
  store.nonStoppedSessions.set('ghost-session', s1);
  store.ciHoldWork.delete('w777');
  (machines as unknown as { liveRemoteIds: Set<string> }).liveRemoteIds.delete('drift-run');
  (machines as unknown as { liveRemoteIds: Set<string> }).liveRemoteIds.add('ghost-live');

  const warns: string[] = [];
  t.mock.method(console, 'warn', (...args: unknown[]) => warns.push(args.map(String).join(' ')));

  const storeDiffs = await store.auditIndexesSliced();
  const liveDiffs = await machines.auditLiveRemoteIdsSliced();

  assert.ok(storeDiffs.some((d) => d.index === 'midTurnSessions' && d.id === 'drift-run' && d.kind === 'missing'));
  assert.ok(storeDiffs.some((d) => d.index === 'nonStoppedSessions' && d.id === 'ghost-session' && d.kind === 'extra'));
  assert.ok(storeDiffs.some((d) => d.index === 'ciHoldWork' && d.id === 'w777' && d.kind === 'missing'));
  assert.ok(liveDiffs.some((d) => d.index === 'liveRemoteIds' && d.id === 'drift-run' && d.kind === 'missing'));
  assert.ok(liveDiffs.some((d) => d.index === 'liveRemoteIds' && d.id === 'ghost-live' && d.kind === 'extra'));

  assert.ok(warns.some((w) => w.includes('WARNING') && w.includes('drift-run')), 'WARNING names drift-run');
  assert.ok(warns.some((w) => w.includes('WARNING') && w.includes('ghost-session')), 'WARNING names ghost-session');
  assert.ok(warns.some((w) => w.includes('WARNING') && w.includes('w777')), 'WARNING names w777');
  assert.ok(warns.some((w) => w.includes('WARNING') && w.includes('ghost-live')), 'WARNING names ghost-live');

  // After rebuild, a second audit finds 0 diffs.
  assert.deepEqual(await store.auditIndexesSliced(), []);
  assert.deepEqual(await machines.auditLiveRemoteIdsSliced(), []);
  assert.equal(store.midTurnSessions.has('drift-run'), true);
  assert.equal(store.nonStoppedSessions.has('ghost-session'), false);
  assert.equal(store.ciHoldWork.has('w777'), true);
  assert.deepEqual([...machines.liveSessionIds()], ['drift-run']);
});
