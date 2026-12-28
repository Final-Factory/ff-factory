import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type QueuedSend, type SessionHandle } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents, STRAY_SETTLE_MS } from './agents.ts';
import { Identity } from './identity.ts';
import { HOME_WAIT_MS, MOVE_AFTER_MS, MoveGuard, URGENT_MOVE_AGAIN_MS } from './resumeMove.ts';
import { STOPPED_BEFORE_START, type FromDaemon, type ToDaemon } from './machineProtocol.ts';
import { tmpDir } from './testTmp.ts';
import type { Computer } from './placement.ts';
import type { Config } from './config.ts';
import type { MachineSandbox, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

/**
 * w11745: on 2026-12-27 an urgent request moved between three computers in two minutes. A worker taken off it, its start on its
 * way to its computer, started all the same and did the whole job; the one the ledger named never began, and the one that did
 * the work was then refused its CI wait. Here one portal runs with computers whose daemons the test answers for.
 */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' }];
const OLD = new Date(Date.now() - 3 * 3600_000).toISOString();
const FULL = 'no sandbox on m3 is free';
const pc = (id: string, over: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 6, maxSandboxes: 6, freeSandboxes: 3, platform: 'win32', ...over });

type Internals = {
  roomMove: (h: SessionHandle, q: QueuedSend, hold: string, now: number) => true | string | undefined;
  startMoved: (info: SessionInfo, w: WorkItem, to: string, why: string, hold: string, branch: string | undefined, lead: string | undefined, hb: Parameters<Agents['orchestrators']['movedForRoom']>[2]) => Promise<string>;
  places: () => Computer[];
  saveSandboxWork: () => Promise<unknown>;
  rescueForMove: () => Promise<undefined>;
  retireMovedAway: (info: SessionInfo, machineId: string, how: string, moved: WorkItem[], byReq: Map<string, string>) => Promise<void>;
  moveForRoom: (info: SessionInfo, reqs: WorkItem[], to: string, why: string, hold: string, entry: { texts: string[]; sends?: QueuedSend[] }) => Promise<string>;
  roomMoving: Map<string, { texts: string[]; sends?: QueuedSend[] }>;
};

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => unknown) {
  for (let n = 0; n < 1000; n++) {
    if (ok()) return;
    await tick();
  }
  assert.fail(`never came: ${what}`);
}

function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = tmpDir('w11745-', t as never);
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
    movedAwayWorkers: 'on',
  } as unknown as Config;
  const store = new Store(dir);
  const sessions = new SessionManager(cfg, store);
  const machines = new MachineManager(cfg, store, sessions);
  const agents = new Agents(cfg, store, sessions, machines, new Identity(cfg, () => PEOPLE));
  agents.boot();
  const settle = STRAY_SETTLE_MS.value;
  STRAY_SETTLE_MS.value = 40;
  t.after(async () => {
    STRAY_SETTLE_MS.value = settle;
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await tick(60);
    store.flush();
    await store.saved();
  });
  const posted: { to: string; msg: ToDaemon }[] = [];
  const inner = machines as unknown as { links: Map<string, unknown>; hellos: Map<string, unknown>; onMessage(id: string, msg: FromDaemon): void; hooks: { specFor: unknown }; outdated: () => undefined };
  for (const id of ['m3', 'biscuit']) {
    const sb: MachineSandbox = { id: 'slot1', branch: 'sandbox/slot1', base: 'origin/develop', path: path.join(dir, id, 'slot1'), purpose: 'unused', status: 'ready', createdAt: '', unity: { state: 'stopped' }, sessionIds: [] };
    machines.register({ id, host: id, purpose: 'unused', status: 'ready', repoPath: dir, home: dir, portalUrl: 'http://127.0.0.1:1', sandboxes: [sb] });
    inner.links.set(id, { ws: { send: (s: string) => posted.push({ to: id, msg: JSON.parse(s) as ToDaemon }), ping() {}, close() {}, terminate() {} }, lastPong: Date.now(), since: Date.now() });
    inner.hellos.set(id, { protocol: 9 });
  }
  inner.outdated = () => undefined;
  inner.hooks.specFor = () => ({ cwd: dir, sandbox: 'slot1', settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: dir, protectedPaths: [], gameRepos: [] } });
  const x = agents as unknown as Internals;
  x.places = () => [pc('m3', { freeSandboxes: 0 }), pc('biscuit')];
  x.saveSandboxWork = async () => ({ notes: [], files: 0 });
  x.rescueForMove = async () => undefined;
  const worker = (on: string, title = 'w100135: the job') => machines.createSession(on, { kind: 'worker', sandbox: 'slot1', title, permissionMode: 'default' });
  const request = (sessionIds: string[], priority = 'urgent'): WorkItem => {
    const w = { id: 'w135', title: 'the job', brief: 'Do it.', priority, keys: [], requestedBy: LOTH, requesters: [], humanAsked: true, status: 'active', createdAt: OLD, updatedAt: OLD, sessionIds, overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
    store.putWork(w);
    store.workSeq = Math.max(store.workSeq, 135);
    return w;
  };
  let heir: ReturnType<typeof worker> | undefined;
  x.startMoved = async (info, w, to, _why, _hold, _branch, _lead, hb) => {
    agents.orchestrators.movedForRoom(w, info, hb);
    heir = worker(to);
    agents.orchestrators.linkWorker(w.id, heir.info, `started worker ${heir.info.id} in ${to}/slot1: moved from worker ${info.id}`);
    return `${to}/slot1 as worker ${heir.info.id}`;
  };
  const from = (id: string, msg: FromDaemon) => inner.onMessage(id, msg);
  const begins = (s: SessionHandle) => from(s.info.machineId!, { type: 'session', info: { ...s.info, status: 'running', turnOpenSince: new Date().toISOString() }, live: true });
  const ended = (s: SessionHandle, turns = 1) => from(s.info.machineId!, { type: 'session', info: { ...s.info, status: 'stopped', turnOpenSince: undefined, turns }, live: false });
  const move = (old: SessionHandle, w: WorkItem) => {
    const entry: { texts: string[]; sends?: QueuedSend[] } = { texts: [] };
    x.roomMoving.set(old.info.id, entry);
    return x.moveForRoom(old.info, [w], 'biscuit', 'it has room', FULL, entry).finally(() => x.roomMoving.delete(old.info.id));
  };
  const stops = (id: string) => posted.filter((p) => p.msg.type === 'stop' && p.msg.sessionId === id).length;
  const sends = (id: string) => posted.flatMap((p) => (p.msg.type === 'send' && p.msg.info.id === id ? [p.msg] : []));
  const said = (id: string) => store.readTranscript(id).map((e) => ('text' in e ? String(e.text) : '')).join('\n');
  return { store, sessions, machines, agents, x, posted, worker, request, from, begins, ended, move, stops, sends, said, heir: () => heir! };
}

test('w11745: a message waiting for room never moves the request off a worker whose start is on its way', (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  assert.equal(r.sends(old.info.id).length, 1, 'its start went to m3');
  assert.equal(r.machines.isStarting(old), true);
  const now = Date.now();
  const q: QueuedSend = { uuid: 'q1', id: old.info.id, text: 'and this', from: 'orchestrator', at: new Date(now - MOVE_AFTER_MS - 1000).toISOString(), why: FULL };
  assert.equal(r.x.roomMove(old, q, FULL, now), undefined);
  assert.equal(r.agents.isMoving(old.info.id), false);
  assert.deepEqual(w.sessionIds, [old.info.id]);
});

test('w11745: moved before its start arrives: the start is stopped, nothing runs there, and its message goes with the move', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  let handOff = '';
  const plain = r.x.startMoved;
  r.x.startMoved = async (...a) => ((handOff = a[7].message ?? ''), plain(...a));
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  const uuid = r.sends(old.info.id)[0]!.uuid;
  const moved = r.move(old, w);
  const stop = r.posted.find((p) => p.msg.type === 'stop');
  assert.deepEqual(stop?.msg, { type: 'stop', sessionId: old.info.id, pending: true });
  // A message that comes meanwhile goes with the move: sent, it would start the worker the move takes the request from.
  r.sessions.send(old.info.id, 'one more thing', 'orchestrator');
  assert.equal(r.sends(old.info.id).length, 1);
  r.from('m3', { type: 'failed', sessionId: old.info.id, error: STOPPED_BEFORE_START, uuid });
  assert.equal(await moved, 'moved');
  assert.match(handOff, /do the job[\s\S]*one more thing/);
  assert.equal(old.info.status, 'stopped');
  assert.deepEqual(w.sessionIds, [r.heir().info.id], 'one worker, the one the ledger names');
  assert.match(r.said(old.info.id), /nothing started on m3/);
  assert.equal(r.sends(old.info.id).length, 1, 'nothing queued it again');
});

test('w11745: moved while it starts: it begins, is stopped before the move goes on, and its first message is not given twice', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  let handOff: string | undefined = 'unset';
  let saves = 0;
  r.x.saveSandboxWork = async () => (saves++, { notes: [], files: 0 });
  const plain = r.x.startMoved;
  r.x.startMoved = async (...a) => ((handOff = a[7].message), plain(...a));
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  const moved = r.move(old, w);
  r.begins(old);
  await tick(300);
  assert.deepEqual(w.sessionIds, [old.info.id], 'no second worker while the first still runs');
  r.ended(old);
  assert.equal(await moved, 'moved');
  assert.equal(handOff, undefined);
  assert.equal(saves, 1, "its sandbox's work was saved before the request went on");
  await tick(100);
  assert.deepEqual(w.sessionIds, [r.heir().info.id]);
});

/** A move whose old worker's daemon never answered the stop (it is from before w11745): it may start after the move. */
async function unanswered(r: ReturnType<typeof setup>) {
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  const isStarting = r.machines.isStarting.bind(r.machines);
  r.machines.isStarting = (s) => s.info.id !== old.info.id && isStarting(s); // the 10 s the move waits, skipped
  old.stop(true);
  await r.move(old, w);
  r.machines.isStarting = isStarting;
  assert.deepEqual(w.sessionIds, [r.heir().info.id]);
  return { old, w, heir: r.heir() };
}

test('w11745: a worker taken off starts all the same, and the new one has not begun: it is the worker again, the new one starts nothing', async (t) => {
  const r = setup(t);
  const { old, w, heir } = await unanswered(r);
  r.sessions.putBack({ uuid: 'q9', id: heir.info.id, text: 'the hand-off', from: 'orchestrator', at: new Date().toISOString(), why: FULL }, FULL);
  r.begins(old);
  await until('it has its request back', () => w.sessionIds.includes(old.info.id));
  assert.deepEqual(w.sessionIds, [old.info.id]);
  assert.equal(old.info.movedAway, undefined);
  assert.equal(old.info.stoppedOnPurpose, undefined);
  assert.equal(old.info.placeReleased, undefined, 'its sandbox is its own again');
  assert.match(r.sends(old.info.id).at(-1)!.text, /given back, w11745[\s\S]*the hand-off/);
  assert.equal(r.sends(heir.info.id).length, 0, 'the other never started');
  assert.equal(r.sessions.takeQueued(heir.info.id).length, 0);
});

test('w11745: a worker taken off starts all the same, and the new one began: it is stopped and its work saved', async (t) => {
  const r = setup(t);
  const { old, w, heir } = await unanswered(r);
  const retired: string[] = [];
  r.x.retireMovedAway = async (info, machineId, how, moved, byReq) => void retired.push(`${info.id} ${machineId} ${how} ${moved.map((m) => m.id)} ${byReq.get('w135')}`);
  r.sessions.send(heir.info.id, 'go', 'orchestrator');
  r.begins(old);
  await tick(150);
  assert.deepEqual(retired, [], "the new one's start is on its way: neither is ended yet");
  r.begins(heir);
  await until('it is retired', () => retired.length);
  assert.deepEqual(retired, [`${old.info.id} m3 live w135 ${heir.info.id}`]);
  assert.deepEqual(w.sessionIds, [heir.info.id]);
});

test('w11745: a worker taken off by choice that starts all the same is stopped again', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  old.stop(true);
  assert.equal(r.stops(old.info.id), 1);
  r.begins(old);
  await until('the second stop', () => r.stops(old.info.id) === 2);
});

test('w11745: a queued first message of a worker that never ran and was taken off goes to the worker that has the request', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  const heir = r.worker('biscuit');
  r.agents.orchestrators.linkWorker(w.id, heir.info, 'started');
  r.agents.orchestrators.moveOff(w, old.info.id, 'moved to biscuit');
  r.sessions.putBack({ uuid: 'q2', id: old.info.id, text: 'do the job', from: 'orchestrator', at: new Date().toISOString(), why: FULL }, FULL);
  (r.sessions as unknown as { drain(): void }).drain();
  await until('it reached the new worker', () => r.sends(heir.info.id).length);
  assert.match(r.sends(heir.info.id)[0]!.text, /do the job/);
  assert.equal(r.sends(old.info.id).length, 0, 'nothing started on m3');
});

test('w11745: moved after its first step: its CI wait works while the new one has not begun, and names the new one once it has', async (t) => {
  const r = setup(t);
  const { old, w, heir } = await unanswered(r);
  const o = r.agents.orchestrators as unknown as { workerRequest(sid: string, named?: string, ...rest: unknown[]): WorkItem | { w: WorkItem } };
  heir.info.turns = 1;
  r.store.putSession(heir.info);
  assert.throws(() => o.workerRequest(old.info.id, 'w135'), new RegExp(`you are not on w135: it moved to .*${heir.info.id}.*which has begun[\\s\\S]*Commit and push`));
  assert.deepEqual(w.sessionIds, [heir.info.id]);
  heir.info.turns = 0;
  r.store.putSession(heir.info);
  o.workerRequest(old.info.id, 'w135');
  assert.deepEqual(w.sessionIds, [old.info.id], 'it finishes what it did');
});

test('w11745: one a person took off its request is still refused', (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  r.agents.orchestrators.moveOff(w, old.info.id, 'taken off by its orchestrator');
  const o = r.agents.orchestrators as unknown as { workerRequest(sid: string, named?: string): unknown };
  assert.throws(() => o.workerRequest(old.info.id, 'w135'), /you are not on/);
  assert.deepEqual(w.sessionIds, []);
});

test('w11745: an urgent request moves again only after URGENT_MOVE_AGAIN_MS; other work still after HOME_WAIT_MS', () => {
  const g = new MoveGuard();
  const t0 = Date.parse('2026-12-27T22:59:00Z');
  g.noteMove(['w135'], 'beast', t0);
  assert.match(g.movedLately(['w135'], t0 + 30_000, URGENT_MOVE_AGAIN_MS) ?? '', /moves again at 23:04Z/);
  assert.equal(g.movedLately(['w135'], t0 + URGENT_MOVE_AGAIN_MS, URGENT_MOVE_AGAIN_MS), undefined);
  assert.ok(g.movedLately(['w135'], t0 + URGENT_MOVE_AGAIN_MS), 'normal work still waits');
  assert.equal(g.movedLately(['w135'], t0 + HOME_WAIT_MS), undefined);
});

test('w11745: an urgent request that moved seconds ago stays, with the line that says until when', (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  r.request([old.info.id]);
  (r.agents as unknown as { moveGuard: MoveGuard }).moveGuard.noteMove(['w135'], 'm3', Date.now() - 30_000);
  const now = Date.now();
  const q: QueuedSend = { uuid: 'q3', id: old.info.id, text: 'do the job', from: 'orchestrator', at: new Date(now - MOVE_AFTER_MS - 1000).toISOString(), why: FULL };
  assert.match(String(r.x.roomMove(old, q, FULL, now)), /moved to m3 \d min ago/);
  assert.equal(r.agents.isMoving(old.info.id), false);
});
