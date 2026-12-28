import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type SessionHandle } from './sessions.ts';
import { MachineManager, RESUME_DELAY_MS } from './machines.ts';
import { Agents, STRAY_SETTLE_MS } from './agents.ts';
import { Identity } from './identity.ts';
import { STOPPED_BEFORE_START, type FromDaemon, type ToDaemon } from './machineProtocol.ts';
import { tmpDir } from './testTmp.ts';
import type { Computer } from './placement.ts';
import type { Config } from './config.ts';
import type { MachineSandbox, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

/**
 * w11797: on 2026-12-27 the dispatcher moved w100252 off worker 6124c34a (lothdesktop) to m3 (stop_agent move_to) while that
 * worker's start was on its way: the portal read it as stopped, said no stop, and it began two minutes later and worked beside
 * its successor. Here one portal runs with computers whose daemons the test answers for.
 */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' }];
const OLD = new Date(Date.now() - 3 * 3600_000).toISOString();
const pc = (id: string): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 6, maxSandboxes: 6, freeSandboxes: 3, platform: 'win32' });

type Internals = {
  moveWorker: (id: string, to: string, why: string) => Promise<string>;
  places: () => Computer[];
  saveSandboxWork: () => Promise<unknown>;
  rescueForMove: () => Promise<undefined>;
};

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(what: string, ok: () => unknown) {
  for (let n = 0; n < 1000; n++) {
    if (ok()) return;
    await tick();
  }
  assert.fail(`never came: ${what}`);
}

type T = { after: (fn: () => void | Promise<void>) => void };

function boot(t: T, dir: string) {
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
  let open = true;
  const close = async () => {
    if (!open) return;
    open = false;
    agents.orchestrators.close();
    clearInterval(agents.placeAgainTick);
    agents.close();
    sessions.stopAll();
    await tick(60);
    store.flush();
    await store.saved();
  };
  t.after(close);
  const posted: { to: string; msg: ToDaemon }[] = [];
  const inner = machines as unknown as { links: Map<string, unknown>; hellos: Map<string, unknown>; onMessage(id: string, msg: FromDaemon): void; hooks: { specFor: unknown }; outdated: () => undefined };
  const link = (id: string) => {
    inner.links.set(id, { ws: { send: (s: string) => posted.push({ to: id, msg: JSON.parse(s) as ToDaemon }), ping() {}, close() {}, terminate() {} }, lastPong: Date.now(), since: Date.now() });
    inner.hellos.set(id, { protocol: 9 });
  };
  const unlink = (id: string) => (inner.links.delete(id), inner.hellos.delete(id));
  for (const id of ['m3', 'biscuit']) {
    const sb: MachineSandbox = { id: 'slot1', branch: 'sandbox/slot1', base: 'origin/develop', path: path.join(dir, id, 'slot1'), purpose: 'unused', status: 'ready', createdAt: '', unity: { state: 'stopped' }, sessionIds: [] };
    if (!store.machines.has(id)) machines.register({ id, host: id, purpose: 'unused', status: 'ready', repoPath: dir, home: dir, portalUrl: 'http://127.0.0.1:1', sandboxes: [sb] });
    link(id);
  }
  inner.outdated = () => undefined;
  inner.hooks.specFor = () => ({ cwd: dir, sandbox: 'slot1', settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: dir, protectedPaths: [], gameRepos: [] } });
  const x = agents as unknown as Internals;
  x.places = () => [pc('m3'), pc('biscuit')];
  x.saveSandboxWork = async () => ({ notes: [], files: 0 });
  x.rescueForMove = async () => undefined;
  const worker = (on: string) => machines.createSession(on, { kind: 'worker', sandbox: 'slot1', title: 'w135: the job', permissionMode: 'default' });
  const request = (sessionIds: string[]): WorkItem => {
    const w = { id: 'w135', title: 'the job', brief: 'Do it.', priority: 'urgent', keys: [], requestedBy: LOTH, requesters: [], humanAsked: true, status: 'active', createdAt: OLD, updatedAt: OLD, sessionIds, overlaps: [], asks: 0, log: [] } as unknown as WorkItem;
    store.putWork(w);
    store.workSeq = Math.max(store.workSeq, 135);
    return w;
  };
  const from = (id: string, msg: FromDaemon) => inner.onMessage(id, msg);
  const hello = (id: string, live: string[] = []) => {
    link(id);
    from(id, { type: 'hello', live, protocol: 9, host: id, sandboxes: store.machines.get(id)!.sandboxes } as unknown as FromDaemon);
  };
  const begins = (s: SessionHandle, at = new Date().toISOString()) => from(s.info.machineId!, { type: 'session', info: { ...s.info, status: 'running', turnOpenSince: at }, live: true });
  const ended = (s: SessionHandle, turns = 1) => from(s.info.machineId!, { type: 'session', info: { ...s.info, status: 'stopped', turnOpenSince: undefined, turns }, live: false });
  const withdrawn = (s: SessionHandle, uuid: string) => from(s.info.machineId!, { type: 'failed', sessionId: s.info.id, error: STOPPED_BEFORE_START, uuid });
  const stops = (id: string) => posted.flatMap((p) => (p.msg.type === 'stop' && p.msg.sessionId === id ? [p.msg] : []));
  const sends = (id: string) => posted.flatMap((p) => (p.msg.type === 'send' && p.msg.info.id === id ? [p.msg] : []));
  const said = (id: string) => store.readTranscript(id).map((e) => ('text' in e ? String(e.text) : '')).join('\n');
  const move = (s: SessionHandle) => x.moveWorker(s.info.id, 'biscuit', 'm3 is full');
  /** The dispatcher's start_agent for the moved request. */
  const next = (w: WorkItem) => {
    const s = worker('biscuit');
    agents.orchestrators.linkWorker(w.id, s.info, `started worker ${s.info.id} in biscuit/slot1`);
    sessions.send(s.info.id, 'go on with it', 'orchestrator', undefined, { hold: true });
    return s;
  };
  return { dir, store, sessions, machines, agents, x, posted, worker, request, from, hello, unlink, begins, ended, withdrawn, stops, sends, said, move, next, close };
}

function setup(t: T) {
  const settle = STRAY_SETTLE_MS.value;
  const resume = RESUME_DELAY_MS.value;
  STRAY_SETTLE_MS.value = 40;
  RESUME_DELAY_MS.value = 10;
  t.after(() => {
    STRAY_SETTLE_MS.value = settle;
    RESUME_DELAY_MS.value = resume;
  });
  return boot(t, tmpDir('w11797-', t as never));
}

test('w11797: moved while its start is in flight: the start is withdrawn and the worker marked in the same step', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  const uuid = r.sends(old.info.id)[0]!.uuid;
  const moved = r.move(old);
  assert.deepEqual(r.stops(old.info.id), [{ type: 'stop', sessionId: old.info.id, pending: true }]);
  // A person's word during the move waits with it: sent, it would start the worker again.
  r.sessions.send(old.info.id, 'use the blue one', 'human', undefined, { requestedBy: LOTH });
  r.withdrawn(old, uuid);
  assert.match(await moved, /withdrawn[\s\S]*1 message\(s\) that waited/);
  assert.equal(old.info.noResume?.move, true);
  assert.equal(old.info.movedAway?.to, 'biscuit');
  assert.match(w.handedBack?.message ?? '', /do the job/, 'its brief goes with the hand-off');
  assert.doesNotMatch(w.handedBack?.message ?? '', /blue one/, 'said once: it goes to the new worker itself');
  r.sessions.drain();
  assert.equal(r.sends(old.info.id).length, 1, 'nothing starts it again');
  const heir = r.next(w);
  r.sessions.drain();
  const got = r.sends(heir.info.id).map((m) => m.text);
  assert.equal(got.filter((x) => /use the blue one/.test(x)).length, 1, 'the person\'s message reached the new worker, once');
  assert.equal(r.sessions.waitingFor(old.info.id).length, 0);
  // And one a person writes to the old worker afterwards goes there too.
  r.sessions.send(old.info.id, 'and hurry', 'human', undefined, { requestedBy: LOTH });
  assert.ok(r.sends(heir.info.id).some((m) => /and hurry/.test(m.text)));
  assert.equal(r.sends(old.info.id).length, 1);
});

test('w11797: moved while its messages are queued: none starts it, a check-in is dropped, a person\'s goes to the new worker', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  r.sessions.machineHold = (s) => (s.info.machineId === 'm3' ? 'm3 is held' : undefined);
  r.sessions.send(old.info.id, 'do the job', 'orchestrator', undefined, { hold: true });
  r.sessions.send(old.info.id, 'use the blue one', 'human', undefined, { requestedBy: LOTH });
  r.sessions.send(old.info.id, '[wake_me] look at the build', 'system');
  assert.equal(r.sends(old.info.id).length, 0);
  await r.move(old);
  r.sessions.machineHold = () => undefined;
  r.sessions.drain();
  assert.equal(r.sends(old.info.id).length, 0, 'the hold lifted, and it did not start');
  const heir = r.next(w);
  // The check-in and the person's message are taken in the queue's order, one a round.
  r.sessions.drain();
  r.sessions.drain();
  const got = r.sends(heir.info.id).map((m) => m.text).join('\n');
  assert.match(got, /use the blue one/);
  assert.doesNotMatch(got, /look at the build/);
  assert.equal(r.sends(old.info.id).length, 0);
  assert.equal(r.sessions.waitingFor(old.info.id).length, 0);
});

test('w11797: a worker whose first prompt still waits for its sandbox is moved: the prompt that comes later starts nothing', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  await r.move(old);
  r.sessions.send(old.info.id, 'do the job', 'orchestrator', undefined, { hold: true });
  assert.equal(r.sends(old.info.id).length, 0);
  assert.match(w.handedBack?.message ?? '', /do the job/);
});

test('w11797: across restarts: a start sent by the portal before this one is withdrawn, and the mark and the messages outlive the next', async (t) => {
  const a = setup(t);
  const old = a.worker('m3');
  a.request([old.info.id]);
  a.sessions.send(old.info.id, 'do the job', 'orchestrator');
  assert.equal(a.sends(old.info.id).length, 1);
  await tick(50);
  await a.close();
  const dir = a.dir;

  const b = boot(t, dir);
  const again = b.sessions.get(old.info.id);
  assert.equal(b.machines.isStarting(again), false, 'this portal never saw the start');
  await b.move(again);
  assert.equal(b.stops(old.info.id).length, 1, 'withdrawn all the same');
  b.sessions.send(old.info.id, 'use the blue one', 'human', undefined, { requestedBy: LOTH });
  await tick(50);
  await b.close();

  const c = boot(t, dir);
  const third = c.sessions.get(old.info.id);
  assert.equal(third.info.noResume?.move, true);
  // The daemon restarted too: its hello has the stop said again, and nothing resumes it.
  c.hello('m3');
  await tick(60);
  c.sessions.drain();
  assert.deepEqual(c.stops(old.info.id).map((m) => m.pending), [true]);
  assert.equal(c.sends(old.info.id).length, 0);
  const heir = c.next(c.store.work.get('w135')!);
  c.sessions.drain();
  assert.ok(c.sends(heir.info.id).some((m) => /use the blue one/.test(m.text)), 'the person\'s message outlived both restarts');
});

test('w11797: moved while its computer is offline: the stop is said again at its hello, and a start that arrives is refused', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  r.unlink('m3');
  assert.match(await r.move(old), /refused when m3 is back/);
  assert.equal(r.stops(old.info.id).length, 0, 'nobody heard the stop');
  r.hello('m3');
  assert.equal(r.stops(old.info.id).length, 1, 'said again');
  // An older daemon starts it all the same: stopped at once, and the request stays where it went.
  r.begins(old);
  assert.equal(r.stops(old.info.id).length, 2, 'refused at once');
  r.ended(old, 0);
  await tick(120);
  assert.equal(w.sessionIds.includes(old.info.id), false);
  assert.equal(w.status, 'queued');
  assert.match(r.said(old.info.id), /refused, and stopped at once \(w11797\)/);
});

test('w11797: a turn that began before the move, unseen as its computer was away, is not refused: it has the request back', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  const began = new Date(Date.now() - 1000).toISOString();
  r.unlink('m3');
  await r.move(old);
  r.hello('m3', [old.info.id]);
  r.begins(old, began);
  assert.equal(r.stops(old.info.id).length, 0);
  await until('it is given back', () => w.sessionIds.includes(old.info.id));
  assert.equal(old.info.noResume, undefined, 'the mark was the move\'s');
  assert.equal(old.info.movedAway, undefined);
});

test('w11797: moved as it begins: stopped, and its save and rescue go on as for any worker; what it took is not said twice', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  let rescued = 0;
  r.x.rescueForMove = async () => void rescued++ as undefined;
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  const moved = r.move(old);
  r.begins(old, new Date(Date.now() - 500).toISOString());
  await tick(300);
  r.ended(old);
  await moved;
  assert.equal(rescued, 1);
  assert.equal(w.handedBack?.message, undefined);
  assert.equal(r.sessions.waitingFor(old.info.id).length, 0);
});

test('w11797: a move that fails leaves its worker its messages, unmarked; a request linked to it again ends the mark', async (t) => {
  const r = setup(t);
  const old = r.worker('m3');
  const w = r.request([old.info.id]);
  r.sessions.send(old.info.id, 'do the job', 'orchestrator');
  const uuid = r.sends(old.info.id)[0]!.uuid;
  r.x.rescueForMove = async () => {
    throw new Error('no');
  };
  const failed = assert.rejects(r.move(old), /no/);
  r.withdrawn(old, uuid);
  await failed;
  assert.ok(!old.info.noResume);
  await until('its message goes again', () => r.sends(old.info.id).length === 2);

  r.x.rescueForMove = async () => undefined;
  const moved = r.move(old);
  r.withdrawn(old, r.sends(old.info.id)[1]!.uuid);
  await moved;
  assert.ok(old.info.noResume);
  r.agents.orchestrators.linkWorker(w.id, old.info, 'given back by the dispatcher');
  r.sessions.send(old.info.id, 'go on after all', 'orchestrator');
  assert.ok(!old.info.noResume);
  assert.equal(r.sends(old.info.id).length, 3);
});
