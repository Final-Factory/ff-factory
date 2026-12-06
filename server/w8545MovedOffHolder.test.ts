import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Store } from './store.ts';
import { SessionManager, type QueuedSend, type SessionHandle } from './sessions.ts';
import { MachineManager } from './machines.ts';
import { Agents } from './agents.ts';
import { Identity } from './identity.ts';
import { leftBehind } from '../shared/blockers.ts';
import { setupOnMachine, until, BEN } from './orchestratorsTestKit.ts';
import type { Computer } from './placement.ts';
import type { Config } from './config.ts';
import type { Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

/**
 * w8545: w8487's log, 2026-12-05/06 UTC.
 * - 23:40 beast went offline; w8487 moved from worker c25439db (beast/agent8) to a new worker 1d9bd364 (m3/agent12).
 * - 00:00 a message_agent with work_id w8487 for c25439db ("Stand down: push w8487 work, moved to m3") read as unrelated and
 *   started a NEW session 454c2019 in beast/agent8, linked to w8487.
 * - The w2079 move of 1d9bd364 (m3 at its agent cap) then took w8487 off it: "its worker 454c2019 works on it"; later
 *   messages for 1d9bd364 went to 454c2019 (w5942).
 * - 00:02 454c2019 ended "still open: handed to worker 1d9bd364 on m3": nobody held w8487 for 3 h.
 */

const LOTH: Requester = { userId: 'lothsahn', displayName: 'lothsahn' };
const PEOPLE: UserInfo[] = [{ ...LOTH, role: 'owner' }];
const MOVED = '2026-12-05T23:40:15.396Z';
const STANDDOWN = '2026-12-06T00:00:30.000Z';
const OLD = '2026-12-05T22:19:00.000Z';
const M3_FULL = '3 agents mid-turn on m3, in sandboxes and standing agents together (its agent cap 3)';
const BEAST_HOLD = '6 agents mid-turn on beast, in sandboxes and standing agents together (its agent cap 6)';
const pc = (id: string, over: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 6, maxSandboxes: 6, freeSandboxes: 3, platform: 'win32', ...over });

type Internals = {
  roomMove: (h: SessionHandle, q: QueuedSend, hold: string, now: number) => true | string | undefined;
  startMoved: (info: SessionInfo, w: WorkItem, to: string, why: string, hold: string, branch: string | undefined, lead: string | undefined, hb: Parameters<Agents['orchestrators']['movedForRoom']>[2]) => Promise<string>;
  places: () => Computer[];
};

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w8545-'));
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
    agents.close();
    sessions.stopAll();
    await new Promise((r) => setTimeout(r, 60));
    store.flush();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  const x = agents as unknown as Internals;
  // m3 at its agent cap; beast offline; lothlaptop with room.
  x.places = () => [pc('m3', { maxAgents: 3, midTurn: 3 }), pc('beast', { maxAgents: 6, midTurn: 6 }), pc('lothlaptop')];
  const starts: string[] = [];
  x.startMoved = async (info, w, to, _why, _hold, _branch, _lead, hb) => {
    const id = `new${starts.length + 1}`;
    starts.push(`${to}:${id}`);
    agents.orchestrators.movedForRoom(w, info, hb);
    const s: SessionInfo = { id, kind: 'worker', title: info.title, status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 0, costUsd: 0, pendingPermissions: [], machineId: to, machineSandbox: 'agent1' };
    store.putSession(s);
    agents.orchestrators.linkWorker(w.id, s, `started worker ${id} in ${to}/agent1: moved from worker ${info.id}`);
    return `${to}/agent1 as worker ${id}`;
  };
  const worker = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => {
    const s: SessionInfo = { id, kind: 'worker', title: 'w8487: FFU crafting window', status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 0, costUsd: 0, pendingPermissions: [], ...o };
    store.putSession(s);
    return s;
  };
  // The ledger at 00:00:30, after the stand-down session was linked (what the w2079 move read).
  const w = {
    id: 'w8487',
    title: 'FFU crafting window',
    brief: 'Do it.',
    priority: 'normal',
    keys: [],
    requestedBy: LOTH,
    requesters: [LOTH],
    humanAsked: true,
    status: 'active',
    createdAt: OLD,
    updatedAt: OLD,
    sessionIds: ['1d9bd364', '454c2019'],
    movedOff: { c25439db: MOVED },
    links: { '1d9bd364': { at: MOVED, how: 'sent' }, '454c2019': { at: STANDDOWN, how: 'sent' } },
    overlaps: [],
    asks: 0,
    log: [],
  } as unknown as WorkItem;
  store.putWork(w);
  store.workSeq = Math.max(store.workSeq, 8487);
  const old = worker('c25439db', { machineId: 'beast', machineSandbox: 'agent8', turns: 12 });
  const moved = worker('1d9bd364', { machineId: 'm3', machineSandbox: 'agent12', turns: 0, placeReleased: { at: MOVED, sandbox: 'agent12', branch: 'w8487-crafting-window', why: 'idle' } });
  const stand = worker('454c2019', { status: 'running', machineId: 'beast', machineSandbox: 'agent8', turns: 1, title: 'w8487: Stand down: push w8487 work, moved to m3' });
  const sent: { id: string; text: string }[] = [];
  sessions.send = ((id: string, text: string) => {
    sent.push({ id, text });
    return 'queued';
  }) as SessionManager['send'];
  const queued = (id: string, text: string, from: QueuedSend['from'] = 'orchestrator'): QueuedSend => ({ uuid: `u-${id}-${text}`, id, text, from, at: new Date(Date.now() - 60_000).toISOString(), why: M3_FULL });
  const roomMove = (info: SessionInfo, q: QueuedSend, hold: string) => x.roomMove({ info } as SessionHandle, q, hold, Date.now());
  const settled = async (id: string) => {
    for (let n = 0; n < 200 && agents.isMoving(id); n++) await new Promise((r) => setTimeout(r, 10));
  };
  return { store, agents, starts, sent, old, moved, stand, queued, roomMove, settled };
}

test('w8545: leftBehind marks a session that came onto a request after it left that session\'s sandbox, and nothing else', () => {
  const sessions = new Map([
    ['c25439db', { machineId: 'beast', machineSandbox: 'agent8' }],
    ['1d9bd364', { machineId: 'm3', machineSandbox: 'agent12' }],
  ]);
  const w = { movedOff: { c25439db: MOVED }, links: { '1d9bd364': { at: MOVED, how: 'sent' as const }, '454c2019': { at: STANDDOWN, how: 'sent' as const }, aaaa0000: { at: OLD, how: 'sent' as const } } };
  assert.equal(leftBehind(w, { id: '454c2019', machineId: 'beast', machineSandbox: 'agent8' }, sessions), true, 'the stand-down session in beast/agent8');
  assert.equal(leftBehind(w, { id: '1d9bd364', machineId: 'm3', machineSandbox: 'agent12' }, sessions), false, 'the worker it moved to');
  assert.equal(leftBehind(w, { id: 'aaaa0000', machineId: 'beast', machineSandbox: 'agent8' }, sessions), false, 'one on it before the move');
  assert.equal(leftBehind(w, { id: 'bbbb0000', machineId: 'beast', machineSandbox: 'agent8' }, sessions), false, 'no link: unknown, not marked');
  assert.equal(leftBehind({ links: w.links }, { id: '454c2019', machineId: 'beast', machineSandbox: 'agent8' }, sessions), false, 'never moved');
});

test('w8545: the 00:00 move of the moved worker 1d9bd364 does not take w8487 off it for the stand-down session 454c2019 left in beast/agent8', async (t) => {
  const { store, starts, moved, queued, roomMove, settled } = await setup(t);
  roomMove(moved, queued('1d9bd364', 'resume: an ffu slot freed'), M3_FULL);
  await settled('1d9bd364');
  const w = store.work.get('w8487')!;
  const log = w.log.join('\n');
  assert.doesNotMatch(log, /taken off worker 1d9bd364: not moved \(w2079\): its worker 454c2019 works on it/, log);
  // It is the request's worker: it waits for a seat on m3 or moves to a computer with room, as any worker would.
  assert.ok(w.sessionIds.includes('1d9bd364') || starts.length === 1, `still on 1d9bd364, or moved on for room: ${starts.join(', ')} | ${log}`);
  assert.ok(!starts.length || w.movedOff?.['1d9bd364'], 'a move for room takes it to the moved copy');
});

test('w8545: a message queued for the old worker c25439db goes to the current worker 1d9bd364, not the stand-down session', async (t) => {
  const { store, sent, old, queued, roomMove, settled } = await setup(t);
  roomMove(old, queued('c25439db', 'the gh login on beast answers 401 again'), BEAST_HOLD);
  await settled('c25439db');
  assert.deepEqual(sent.map((s) => s.id), ['1d9bd364'], store.work.get('w8487')!.log.join('\n'));
  assert.match(store.work.get('w8487')!.log.join('\n'), /went to its worker 1d9bd364 \(w5942\)/);
});

test('w8545: message_agent with work_id for a worker the request moved off, while another worker holds it, starts no session and says where it goes', async (t) => {
  const { store, sessions, o, dispatcher, chat, call } = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  await call(chat(BEN).info, 'request_work', { title: 'FFU crafting window', brief: 'Labelled tabs.' });
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Build the crafting window', title: 'Crafting window', work_id: 'w1' });
  const a = /Started agent (\w+)/.exec(started.text)![1]!;
  await until('the first worker idle', () => sessions.get(a).info.status === 'idle');
  // 23:40: its computer went offline and the request moved to a new worker on another computer.
  const w1 = store.work.get('w1')!;
  o.moveOff(w1, a, 'moved to m3: beast offline (w2544)');
  store.putWork(w1);
  const b: SessionInfo = { id: 'b0b0b0b0', kind: 'worker', title: 'w1: Crafting window', status: 'idle', permissionMode: 'default', createdAt: OLD, lastActivityAt: new Date().toISOString(), turns: 1, costUsd: 0, pendingPermissions: [], machineId: 'm3', machineSandbox: 'agent12' };
  store.putSession(b);
  o.linkWorker('w1', b, 'moved from beast (w2544)');
  const before = [...store.sessions.keys()].length;

  // 00:00: the dispatcher tells the old worker to stand down, with the work_id.
  const r = await call(dispatcher().info, 'message_agent', { session_id: a, text: 'Stand down: push your w1 work, it moved to m3.', work_id: 'w1', title: 'Stand down: push w1 work, moved to m3' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, new RegExp(`w1 was moved off worker ${a} .* its worker b0b0b0b0 in m3/agent12 holds it now \\(w8545\\)`));
  assert.match(r.text, /message_agent session_id "b0b0b0b0" with work_id "w1"/);
  assert.equal([...store.sessions.keys()].length, before, 'no new session');
  assert.deepEqual(store.work.get('w1')!.sessionIds, ['b0b0b0b0'], 'w1 stays with its current worker');
  assert.match(store.work.get('w1')!.log.join('\n'), new RegExp(`a message_agent for its old worker ${a} with work_id w1 was not delivered \\(w8545\\).*worker b0b0b0b0 holds it`));
});
