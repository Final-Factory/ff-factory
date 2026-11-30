import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type QueuedSend, type SessionHandle } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { moveRescueGate } from './moveRescue.ts';
import { Identity } from './identity.ts';
import { latestWorker } from '../shared/blockers.ts';
import type { Computer } from './placement.ts';
import type { Config } from './config.ts';
import type { Machine, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

/**
 * w6998: the move rescue, seen from the move (the setup is resumeMoveOnce.test.ts's). Earlier header, kept for the setup:
 * w2079: one resume's move starts exactly one new worker. At 19:23Z on 2026-10-24 w1903's worker d5ab39da (released from
 * m3/slot1) was moved to m5/slot3 (worker d70e5d02); the sweep, which saw its resume dropped from the send queue, resumed it
 * again at 19:23:28, and that message moved it once more at 19:24:55 (biscuit/slot2, worker c477b52b), because its title
 * still named w1903 (workIdsOf). eca53c32 owned w1903 all along (PR #2369), live in lothdesktop/slot4 since 19:20:43.
 */

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...BEN, role: 'owner' }];
const OLD = new Date(Date.now() - 3 * 3600_000).toISOString();
const HOLD = 'no sandbox on m3 is free (its own, slot1, took other work after it was released)';
const pc = (id: string, over: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 3, maxSandboxes: 3, freeSandboxes: 3, platform: 'win32', ...over });

type Internals = {
  roomMove: (h: SessionHandle, q: QueuedSend, hold: string, now: number) => true | string | undefined;
  startMoved: (info: SessionInfo, w: WorkItem, to: string, why: string, hold: string, branch: string | undefined, lead: string | undefined, hb: Parameters<Agents['orchestrators']['movedForRoom']>[2]) => Promise<string>;
  places: () => Computer[];
};

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-move-once-'));
  const cfg = {
    dataDir: dir,
    sandboxRoot: dir,
    standingRoot: path.join(dir, '_agents'),
    repo: { url: path.join(dir, 'base'), basePath: path.join(dir, 'base') },
    defaultBase: 'origin/master',
    models: ['opus'],
    defaultModel: 'opus',
    protectedPaths: [],
    limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 },
    orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false },
    worker: { permissionMode: 'bypassPermissions', effort: 'low' },
    unity: {},
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  t.after(async () => {
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close(); // w6152: Agents' timers stop before the folder goes (w5915: a release pass wrote into a removed transcript, ENOENT).
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const x = agents as unknown as Internals;
  // m3 is full, m5 and biscuit have room: every pass would pick one of them.
  x.places = () => [pc('m3', { freeSandboxes: 0, sandboxes: 1, maxSandboxes: 1 }), pc('m5'), pc('biscuit')];
  // The fresh session itself is the real startMoved's business (a daemon, a branch switch): here it is linked as one would be.
  const starts: string[] = [];
  let gate: Promise<void> = Promise.resolve();
  x.startMoved = async (info, w, to, _why, _hold, _branch, _lead, hb) => {
    await gate;
    const id = `new${starts.length + 1}`;
    starts.push(`${to}:${id}`);
    hbs.push(hb);
    agents.orchestrators.movedForRoom(w, info, hb);
    const s: SessionInfo = { id, kind: 'worker', title: info.title, status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 1, costUsd: 0, pendingPermissions: [], machineId: to, machineSandbox: 'slot3' };
    store.putSession(s);
    agents.orchestrators.linkWorker(w.id, s, `started worker ${id} in ${to}/slot3: moved from worker ${info.id}`);
    return `${to}/slot3 as worker ${id}`;
  };
  const worker = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => {
    const s: SessionInfo = { id, kind: 'worker', title: 'w1903: Circuit conditions on mobile-station route stops', status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 3, costUsd: 0, pendingPermissions: [], ...o };
    store.putSession(s);
    return s;
  };
  const request = (sessionIds: string[]): WorkItem => {
    const w: WorkItem = { id: 'w1903', title: 'Circuits for station stops', brief: 'Do it.', priority: 'normal', keys: [], requestedBy: BEN, requesters: [], humanAsked: true, status: 'active', createdAt: OLD, updatedAt: OLD, sessionIds, overlaps: [], asks: 0, log: [] };
    store.putWork(w);
    store.workSeq = Math.max(store.workSeq, 1903);
    return w;
  };
  const hbs: unknown[] = [];
  const queued = (id: string, text: string, at = OLD): QueuedSend => ({ uuid: `u-${text}`, id, text, from: 'system', at, why: HOLD });
  const roomMove = (info: SessionInfo, q: QueuedSend) => x.roomMove({ info } as SessionHandle, q, HOLD, Date.now());
  const settled = async () => {
    for (let n = 0; n < 200 && agents.isMoving('d5ab39da'); n++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(agents.isMoving('d5ab39da'), false, 'the move finished');
  };
  return { cfg, machines, hbs, store, agents, starts, worker, request, queued, roomMove, settled, hold: (p: Promise<void>) => (gate = p) };
}


const REPORT = { session: 'd5ab39da', request: 'w1903', saved: true, at: OLD, checkouts: [{ label: 'ffu slot4', branch: 'w1903-x', dirty: 3, unpushed: 0, rescue: { ref: 'rescue/ffu-slot/slot4-d5ab39da-01234567', sha: '0123456789abcdef', pushed: true } }] };

test('w6998: at "on" a move off an unreachable computer leaves its rescue pending, and it runs and tells the new worker when that computer is back', async (t) => {
  const { cfg, machines, hbs, store, agents, worker, request, queued, roomMove, settled } = await setup(t);
  (cfg as unknown as { moveRescue: unknown }).moveRescue = { default: 'on' };
  const released = { at: OLD, sandbox: 'slot1', branch: 'w1903-x', why: 'it waits' };
  const d5 = worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', placeReleased: released });
  request(['d5ab39da']);
  assert.equal(roomMove(d5, queued('d5ab39da', 'go on')), true);
  await settled();
  const hb = hbs[0] as { saved?: string };
  assert.match(hb.saved ?? '', /m3 is offline, so the move rescue \(w6998\) of d5ab39da's unpushed work on w1903-x is pending/);
  assert.deepEqual(store.sessions.get('d5ab39da')?.rescuePending?.requests, ['w1903']);
  // m3 is back: its daemon runs the rescue, the new worker gets the branch.
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; moveRescue: (id: string, a: { save: boolean; session: string }) => Promise<unknown> };
  const asked: unknown[] = [];
  m.canMoveRescue = () => true;
  (m as unknown as { canMoveRescueSave: () => boolean }).canMoveRescueSave = () => true;
  m.moveRescue = async (id, a) => (asked.push([id, a.session, a.save]), REPORT);
  const sent: [string, string][] = [];
  (agents as unknown as { sendWithAttachments: (id: string, text: string) => Promise<string> }).sendWithAttachments = async (id, text) => (sent.push([id, text]), 'u');
  agents.runPendingRescues('M3');
  for (let n = 0; n < 100 && store.sessions.get('d5ab39da')?.rescuePending; n++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(asked, [['m3', 'd5ab39da', true]]);
  assert.equal(store.sessions.get('d5ab39da')?.rescuePending, undefined);
  assert.equal(sent.length, 1);
  assert.match(sent[0]![0], /^new1$/);
  assert.match(sent[0]![1], /\[move rescue, w6998\] w1903 moved off its worker d5ab39da on m3.*m3 is back, and the rescue that waited for it ran.*rescue\/ffu-slot\/slot4-d5ab39da-01234567/);
});

test('w6998: unset, a move off a computer other than LothDesktop runs no rescue', async (t) => {
  const { cfg, machines, hbs, store, worker, request, queued, roomMove, settled } = await setup(t);
  const released = { at: OLD, sandbox: 'slot1', branch: 'w1903-x', why: 'it waits' };
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; moveRescue: (id: string, a: { save: boolean }) => Promise<unknown> };
  const asked: boolean[] = [];
  m.canMoveRescue = () => true;
  (m as unknown as { canMoveRescueSave: () => boolean }).canMoveRescueSave = () => true;
  m.moveRescue = async (_id, a) => (asked.push(a.save), { ...REPORT, saved: false, checkouts: [{ label: 'ffu slot4', dirty: 3, unpushed: 0 }] });
  const d5 = worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', placeReleased: released });
  request(['d5ab39da']);
  assert.equal(roomMove(d5, queued('d5ab39da', 'go on')), true);
  await settled();
  assert.deepEqual(asked, [], 'off on m3 by default');
  assert.equal((hbs[0] as { saved?: string }).saved, undefined);
  assert.equal(store.sessions.get('d5ab39da')?.rescuePending, undefined);
});

test('w6998: at "warn" the daemon only reads, and what it found goes to the handover', async (t) => {
  const { cfg, machines, hbs, worker, request, queued, roomMove, settled } = await setup(t);
  (cfg as unknown as { moveRescue: unknown }).moveRescue = { machines: { m3: 'warn' } };
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; moveRescue: (id: string, a: { save: boolean }) => Promise<unknown> };
  const asked: boolean[] = [];
  m.canMoveRescue = () => true;
  (m as unknown as { canMoveRescueSave: () => boolean }).canMoveRescueSave = () => true;
  m.moveRescue = async (_id, a) => (asked.push(a.save), { ...REPORT, saved: false, checkouts: [{ label: 'ffu slot4', dirty: 3, unpushed: 0 }] });
  const d5 = worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', placeReleased: { at: OLD, sandbox: 'slot1', branch: 'w1903-x', why: 'it waits' } });
  request(['d5ab39da']);
  assert.equal(roomMove(d5, queued('d5ab39da', 'go on')), true);
  await settled();
  assert.deepEqual(asked, [false]);
  assert.match((hbs[0] as { saved?: string }).saved ?? '', /m3 ffu slot4 has 3 uncommitted file\(s\), not saved.*moveRescue "warn"/);
});

test('w6998: with its gate shut, a move rescue set to "on" only reads', async (t) => {
  const { cfg, machines, hbs, worker, request, queued, roomMove, settled } = await setup(t);
  moveRescueGate.onAllowed = false;
  t.after(() => (moveRescueGate.onAllowed = true));
  (cfg as unknown as { moveRescue: unknown }).moveRescue = { default: 'on' };
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; moveRescue: (id: string, a: { save: boolean }) => Promise<unknown> };
  const asked: boolean[] = [];
  m.canMoveRescue = () => true;
  (m as unknown as { canMoveRescueSave: () => boolean }).canMoveRescueSave = () => true;
  m.moveRescue = async (_id, a) => (asked.push(a.save), { ...REPORT, saved: false, checkouts: [] });
  const d5 = worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', placeReleased: { at: OLD, sandbox: 'slot1', branch: 'w1903-x', why: 'it waits' } });
  request(['d5ab39da']);
  assert.equal(roomMove(d5, queued('d5ab39da', 'go on')), true);
  await settled();
  assert.deepEqual(asked, [false]);
  assert.equal((hbs[0] as { saved?: string }).saved, undefined, 'nothing found at warn: nothing in the handover');
});

test('w6998, the w7016 review H1: the rescue never reads a sandbox that was released or that another worker holds now', async (t) => {
  const { cfg, machines, store, hbs, worker, request, queued, roomMove, settled } = await setup(t);
  (cfg as unknown as { moveRescue: unknown }).moveRescue = { machines: { m3: 'warn' } };
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; moveRescue: (id: string, a: { sandbox?: string; branch?: string }, ms?: number) => Promise<unknown> };
  const asked: { sandbox?: string; branch?: string; ms?: number }[] = [];
  m.canMoveRescue = () => true;
  (m as unknown as { canMoveRescueSave: () => boolean }).canMoveRescueSave = () => true;
  m.moveRescue = async (_id, a, ms) => (asked.push({ sandbox: a.sandbox, branch: a.branch, ms }), { ...REPORT, saved: false, checkouts: [] });
  // slot1 is held now by worker e7e7e7e7, which took other work there.
  store.machines.set('m3', { id: 'm3', sandboxes: [{ id: 'slot1', branch: 'other', base: 'origin/master', path: '/x/slot1', purpose: '', status: 'ready', createdAt: OLD, unity: { state: 'stopped' }, sessionIds: ['e7e7e7e7'] }] } as unknown as Machine);
  const d5 = worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1' });
  request(['d5ab39da']);
  assert.equal(roomMove(d5, queued('d5ab39da', 'go on')), true);
  await settled();
  assert.equal(asked.length, 1);
  assert.equal(asked[0]!.sandbox, undefined, 'another worker holds slot1: not sent');
  assert.equal(asked[0]!.ms, 60_000, 'a warn rescue waits a minute at most');
  assert.match((hbs[0] as { saved?: string }).saved ?? '', /m3 sandbox slot1 was not read: worker e7e7e7e7 holds it now/);
});

test('w6998, the w7016 review L5: a pending rescue whose requests closed is dropped; one past its age or its tries is given up, and the new worker told', async (t) => {
  const { cfg, machines, store, agents, worker, request } = await setup(t);
  (cfg as unknown as { moveRescue: unknown }).moveRescue = { default: 'on' };
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; moveRescue: (id: string, a: { session: string }) => Promise<unknown> };
  const asked: string[] = [];
  let fail = false;
  m.canMoveRescue = () => true;
  (m as unknown as { canMoveRescueSave: () => boolean }).canMoveRescueSave = () => true;
  m.moveRescue = async (_id, a) => {
    asked.push(a.session);
    if (fail) throw new Error('m3 dropped the call');
    return REPORT;
  };
  const sent: [string, string][] = [];
  (agents as unknown as { sendWithAttachments: (id: string, text: string) => Promise<string> }).sendWithAttachments = async (id, text) => (sent.push([id, text]), 'u');
  const pending = (at = OLD, tries?: number) => ({ machine: 'm3', requests: ['w1903'], at, to: 'm5/slot3', branch: 'w1903-x', ...(tries ? { tries } : {}) });
  worker('new1', { machineId: 'm5', machineSandbox: 'slot3' });
  const w = request(['d5ab39da', 'new1']);
  const wait = async () => {
    for (let n = 0; n < 100 && store.sessions.get('d5ab39da')?.rescuePending; n++) await new Promise((r) => setTimeout(r, 10));
  };

  // Closed: nobody to tell, nothing run.
  store.putWork({ ...w, status: 'done' });
  worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', rescuePending: pending() });
  agents.runPendingRescues('m3');
  assert.equal(store.sessions.get('d5ab39da')?.rescuePending, undefined);
  assert.deepEqual([asked, sent], [[], []]);

  // Older than seven days: given up without reading the checkouts, and the new worker is told to start from what was pushed.
  store.putWork({ ...w, status: 'active' });
  worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', rescuePending: pending(new Date(Date.now() - 8 * 86_400_000).toISOString()) });
  agents.runPendingRescues('m3');
  assert.equal(store.sessions.get('d5ab39da')?.rescuePending, undefined);
  assert.deepEqual(asked, []);
  assert.equal(sent.length, 1);
  assert.equal(sent[0]![0], 'new1');
  assert.match(sent[0]![1], /\[move rescue, w6998\] w1903 moved off its worker d5ab39da on m3.*was given up \(more than 7 days old\)/);

  // Its fifth failed try: given up, and told why.
  fail = true;
  worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', rescuePending: pending(OLD, 4) });
  agents.runPendingRescues('m3');
  await wait();
  assert.equal(store.sessions.get('d5ab39da')?.rescuePending, undefined);
  assert.deepEqual(asked, ['d5ab39da']);
  assert.equal(sent.length, 2);
  assert.match(sent[1]![1], /failed 5 times \(last: m3 dropped the call\) and was given up/);
});

test('w6998, the w7016 review M6: a rescue\'s publish is answered for a stopped worker only through its own open move_rescue call', async (t) => {
  const { machines, store, worker } = await setup(t);
  store.putMachine({ id: 'm3', name: 'm3' } as unknown as Machine);
  store.putMachine({ id: 'm5', name: 'm5' } as unknown as Machine);
  worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1' });
  worker('other', { machineId: 'm3', machineSandbox: 'slot2' });
  const x = machines as unknown as {
    rescueCalls: Map<string, { machine: string; session: string }>;
    hooks: { rescuePublish?: (info: SessionInfo, m: Machine, a: Record<string, unknown>) => Promise<string>; handlersFor: () => object };
    reply: (id: string, msg: { type: 'rpc'; id: string; sessionId: string; method: string; args: Record<string, unknown>; rescue?: string }) => Promise<{ ok: boolean; text: string }>;
  };
  const got: string[] = [];
  x.hooks = { ...x.hooks, handlersFor: () => ({}), rescuePublish: async (info, m, a) => (got.push(`${info.id}@${m.id}:${String(a.path)}`), 'att_000000000001') };
  x.rescueCalls.set('mr1', { machine: 'm3', session: 'd5ab39da' });
  const ask = (o: Partial<{ sessionId: string; rescue: string; method: string }>, on = 'm3') => x.reply(on, { type: 'rpc', id: 'r', sessionId: 'd5ab39da', method: 'publish_attachment', args: { path: 'a.bundle' }, rescue: 'mr1', ...o });
  assert.deepEqual(await ask({}), { type: 'rpc_result', id: 'r', ok: true, text: 'att_000000000001' });
  assert.deepEqual(got, ['d5ab39da@m3:a.bundle']);
  // Another session, another machine, another call or another tool: refused as before (the session is not live).
  for (const r of [await ask({ sessionId: 'other' }), await ask({}, 'm5'), await ask({ rescue: 'nope' }), await ask({ method: 'post_as_max' })]) assert.equal(r.ok, false);
  assert.equal(got.length, 1);
});

test('w6998, the second review M2: at "on" a daemon without moveRescueSave only reads, and a pending rescue waits for its update', async (t) => {
  const { cfg, machines, store, hbs, agents, worker, request, queued, roomMove, settled } = await setup(t);
  (cfg as unknown as { moveRescue: unknown }).moveRescue = { default: 'on' };
  const m = machines as unknown as { canMoveRescue: (id: string) => boolean; canMoveRescueSave: (id: string) => boolean; moveRescue: (id: string, a: { save: boolean }) => Promise<unknown> };
  const asked: boolean[] = [];
  let updated = false;
  m.canMoveRescue = () => true;
  m.canMoveRescueSave = () => updated;
  m.moveRescue = async (_id, a) => (asked.push(a.save), { ...REPORT, saved: a.save, checkouts: [] });
  const d5 = worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', placeReleased: { at: OLD, sandbox: 'slot1', branch: 'w1903-x', why: 'it waits' } });
  request(['d5ab39da']);
  assert.equal(roomMove(d5, queued('d5ab39da', 'go on')), true);
  await settled();
  assert.deepEqual(asked, [false]);
  assert.equal((hbs[0] as { saved?: string }).saved, undefined);
  // A pending rescue (its computer was offline at the move) is not run by a daemon without the fixes, and is by one with them.
  worker('d5ab39da', { machineId: 'm3', machineSandbox: 'slot1', rescuePending: { machine: 'm3', requests: ['w1903'], at: new Date().toISOString(), to: 'm5/slot3' } });
  agents.runPendingRescues('m3');
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(asked, [false]);
  assert.ok(store.sessions.get('d5ab39da')?.rescuePending, 'still pending');
  updated = true;
  agents.runPendingRescues('m3');
  for (let n = 0; n < 100 && store.sessions.get('d5ab39da')?.rescuePending; n++) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(asked, [false, true]);
});
