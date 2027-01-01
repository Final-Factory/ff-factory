// w2544: work waiting on a computer away (offline or paused) past the grace moves elsewhere; a short blip moves nothing; a
// request that names the computer stays, its orchestrator told once; a person's named computer for timed work is honoured.
// lothsahn, 2026-10-29: "the dispatcher should not be scheduling work on offline computers--at least ones that have been
// offline for a few minutes or more. Make sure those get moved somewhere else". LothLaptop was paused and shut for the day
// while w2542's worker e6d3dfe1 sat Blocked on it; "w2542 should move to LothDesktop" was refused twice by the timing order.
// w8420: these computers are lunalaptop now; lothlaptop takes no build or test work, so a game request is never pinned to it.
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
import { awayLead, awayLine, awayOf, longAway } from './machineAway.ts';
import { decideTimedPlace } from './timedAsk.ts';
import { moveDecision, type MoveFacts } from './resumeMove.ts';
import { workLive } from '../shared/workState.ts';
import type { Computer } from './placement.ts';
import type { Config } from './config.ts';
import type { Machine, Requester, SessionInfo, UserInfo, WorkItem } from '../shared/types.ts';

const MIN = 60_000;
const NOW = Date.parse('2026-10-29T16:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

test('w2544: away past the grace is long; a blip or a running computer is not; a pause is (w4870)', () => {
  const grace = 5 * MIN;
  const off6 = awayOf({ online: false, offlineSince: ago(6 * MIN) }, NOW);
  assert.deepEqual(off6 && [off6.kind, off6.ms], ['offline', 6 * MIN]);
  assert.equal(longAway(off6, {}, grace, NOW), true);
  assert.equal(awayLine('lunalaptop', off6!), 'lunalaptop (offline 6 min)');
  // The longest drop the portal journal showed (2026-10-28 09:37:26 to 09:39:39, a portal restart) is 133 s: a blip.
  const blip = awayOf({ online: false, offlineSince: ago(133_000) }, NOW);
  assert.equal(longAway(blip, {}, grace, NOW), false);
  const paused = { paused: true, since: ago(7 * MIN) };
  assert.equal(awayLine('lunalaptop', awayOf({ online: true, pause: paused }, NOW)!), 'lunalaptop (paused 7 min)');
  assert.equal(longAway(awayOf({ online: true, pause: paused }, NOW), { pause: paused }, grace, NOW), true);
  const ending = { ...paused, until: new Date(NOW + 2 * MIN).toISOString() };
  assert.equal(longAway(awayOf({ online: true, pause: ending }, NOW), { pause: ending }, grace, NOW), true, 'w4870: a pause counts at once, even one said to end in 2 min');
  assert.equal(awayOf({ online: true }, NOW), undefined);
  assert.equal(awayOf({ online: true, pause: { paused: false } }, NOW), undefined);
  // A pause from before MachinePause.since counts from its earliest wait.
  assert.equal(awayOf({ online: true, pause: { paused: true }, fallbackSince: NOW - 9 * MIN }, NOW)?.ms, 9 * MIN);
});

test('w2544: an away computer no longer keeps work for what only it has; a pin to it and a pair run under way still do', () => {
  const pc = (id: string, o: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 2, maxSandboxes: 3, freeSandboxes: 2, platform: 'win32', ...o });
  const f: MoveFacts = {
    machine: 'lunalaptop',
    released: false,
    branch: 'sandbox/slot1-w2542',
    git: { ahead: 2, upstream: 'origin/sandbox/slot1-w2542', dirty: 3, untracked: 1 },
    canSave: false,
    benchHeld: true,
    requests: [{ id: 'w2547', priority: 'high', kind: 'game', timedLeg: true }],
    places: [pc('lunalaptop', { online: false }), pc('lothdesktop')],
    prefs: {},
  };
  assert.ok('stay' in moveDecision(f), 'without away it stays (bench lock, timed leg, unpushed work)');
  const d = moveDecision({ ...f, away: 'lunalaptop (offline 6 min)' });
  assert.deepEqual('move' in d && d.move.to, 'lothdesktop');
  const pinned = moveDecision({ ...f, away: 'lunalaptop (offline 6 min)', requests: [{ id: 'w2499', priority: 'high', kind: 'game', pinned: ['lunalaptop'] }] });
  assert.match('stay' in pinned ? pinned.stay : '', /w2499 is pinned to lunalaptop/);
  const pair = moveDecision({ ...f, away: 'x', requests: [{ id: 'w9', priority: 'normal', kind: 'game', pair: { leg: 2, others: ['beast'], live: true } }] });
  assert.ok('stay' in pair, 'a pair leg under way never moves alone');
  const lead = awayLead({ ids: 'w2542', first: 'w2542', worker: 'e6d3dfe1', from: 'lunalaptop/slot1', machine: 'lunalaptop', line: 'lunalaptop (offline 6 min)', kind: 'offline', graceMin: 5, to: 'lothdesktop/slot2', why: 'room', branch: 'sandbox/slot1-w2542', lost: 'UNPUSHED WORK: 3 changed and 1 untracked file on sandbox/slot1-w2542, not committed (as last seen at 15:50 UTC)' });
  assert.match(lead, /What may be lost: UNPUSHED WORK: 3 changed/);
  assert.match(lead, /nothing in its sandbox can be fetched: start from the pushed branch sandbox\/slot1-w2542/);
});

const BEN: Requester = { userId: 'ben', displayName: 'Ben' };
const PEOPLE: UserInfo[] = [{ ...BEN, role: 'owner' }];
const OLD = ago(3 * 3600_000);
const pcx = (id: string, o: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 3, maxSandboxes: 3, freeSandboxes: 3, platform: 'win32', ...o });

type Internals = {
  roomMove: (h: SessionHandle, q: QueuedSend, hold: string, now: number) => true | string | undefined;
  startMoved: (info: SessionInfo, w: WorkItem, to: string, why: string, hold: string, branch: string | undefined, lead: string | undefined, hb: Parameters<Agents['orchestrators']['movedForRoom']>[2]) => Promise<string>;
  places: () => Computer[];
  timedOrderProblem: (on: string | undefined, w: WorkItem | undefined, prompt?: string) => string | undefined;
};

async function setup(t: { after: (fn: () => void | Promise<void>) => void }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ffsb-w2544-'));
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
  const online = new Set(['lothdesktop', 'm3', 'beast']);
  machines.isOnline = (id: string) => online.has(id.toLowerCase());
  const x = agents as unknown as Internals;
  x.places = () => [pcx('lunalaptop', { online: false, sandboxes: 1, maxSandboxes: 1, freeSandboxes: 0 }), pcx('lothdesktop')];
  const machine = (id: string, o: Partial<Machine> = {}) =>
    store.putMachine({ id, host: id, purpose: 'unused', status: 'ready', online: false, repoPath: '/r', home: '/h', portalUrl: 'http://x', sessionIds: [], createdAt: '', ...o } as Machine);
  const git = { branch: 'sandbox/slot1-w2542', upstream: 'origin/sandbox/slot1-w2542', ahead: 0, dirty: 0, untracked: 0, at: ago(10 * MIN) };
  const laptop = (o: Partial<Machine> = {}) => machine('lunalaptop', { sandboxes: [{ id: 'slot1', git } as never], ...o });
  machine('lothdesktop');
  const starts: { to: string; lead?: string; why: string }[] = [];
  x.startMoved = async (info, w, to, _why, _hold, _branch, lead, hb) => {
    const id = `new${starts.length + 1}`;
    starts.push({ to, ...(lead ? { lead } : {}), why: hb.why });
    agents.orchestrators.movedForRoom(w, info, hb);
    const s: SessionInfo = { id, kind: 'worker', title: info.title, status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 1, costUsd: 0, pendingPermissions: [], machineId: to, machineSandbox: 'slot2' };
    store.putSession(s);
    agents.orchestrators.linkWorker(w.id, s, `started worker ${id} in ${to}/slot2: moved from worker ${info.id}`, { moved: true });
    return `${to}/slot2 as worker ${id}`;
  };
  const worker = (id: string, o: Partial<SessionInfo> = {}): SessionInfo => {
    const s: SessionInfo = { id, kind: 'worker', title: 'w2542: frame pacing A/B', status: 'stopped', permissionMode: 'default', createdAt: OLD, lastActivityAt: OLD, turns: 3, costUsd: 0, pendingPermissions: [], machineId: 'lunalaptop', machineSandbox: 'slot1', ...o };
    store.putSession(s);
    return s;
  };
  const request = (o: Partial<WorkItem> = {}): WorkItem => {
    const w: WorkItem = { id: 'w2542', title: 'Frame pacing A/B', brief: 'Compare frame pacing on the branch.', priority: 'high', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: OLD, updatedAt: OLD, sessionIds: ['e6d3dfe1'], overlaps: [], asks: 0, log: [], ...o };
    store.putWork(w);
    store.workSeq = Math.max(store.workSeq, 2542);
    return w;
  };
  // Blocked on lunalaptop by its drop (w2433) or its pause (w2443), set `gateAgo` ago.
  const gated = (gateAgo: number, pause = false, o: Partial<WorkItem> = {}) =>
    request({ status: 'blocked', blocked: { kind: 'machine', ref: 'lunalaptop', what: 'lunalaptop coming back', at: ago(gateAgo), by: 'worker e6d3dfe1', ...(pause ? { pause: true } : {}) } as never, ...o });
  const settled = async () => {
    for (let n = 0; n < 200 && agents.isMoving('e6d3dfe1'); n++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(agents.isMoving('e6d3dfe1'), false, 'the move finished');
  };
  const told = () => store.work.get('w2542')!.log.filter((l) => /stays waiting for/.test(l)).length;
  return { store, agents, x, online, laptop, worker, request, gated, starts, settled, told };
}

test('w2544: a worker Blocked on a computer offline past the grace moves; its gate goes and the move is on its log and live line', async (t) => {
  const { store, agents, laptop, worker, gated, starts, settled } = await setup(t);
  laptop({ lastSeen: ago(6 * MIN) });
  worker('e6d3dfe1');
  gated(6 * MIN);
  const did = agents.moveAwayWork(NOW);
  assert.deepEqual(did, [['w2542', 'moved off lunalaptop (offline 6 min) (w2544)']]);
  await settled();
  assert.deepEqual(starts.map((s) => s.to), ['lothdesktop']);
  assert.match(starts[0].lead ?? '', /^\[moved, w2544\] FF Factory moved w2542 to this computer: its worker e6d3dfe1 on lunalaptop\/slot1 waited for lunalaptop \(offline 6 min\), past the 5 min grace/);
  assert.match(starts[0].lead ?? '', /What may be lost: nothing unpushed: sandbox\/slot1-w2542 is clean and pushed/);
  const w = store.work.get('w2542')!;
  assert.equal(w.status, 'active', `no longer Blocked on lunalaptop: ${w.log.join(' | ')}`);
  assert.equal(w.blocked, undefined);
  assert.deepEqual(w.sessionIds, ['new1']);
  assert.ok(w.log.some((l) => l.includes('moved from lunalaptop (offline 6 min) to lothdesktop/slot2 (w2544)')), w.log.join(' | '));
  assert.equal(w.awayMove?.line, 'moved from lunalaptop (offline 6 min) to lothdesktop/slot2');
  const l = workLive(w, { session: (id) => store.sessions.get(id), items: [w], now: Date.now() });
  assert.match(l?.why ?? '', /; moved from lunalaptop \(offline 6 min\) to lothdesktop\/slot2 at \d\d:\d\d UTC \(w2544\)$/);
  assert.deepEqual(agents.moveAwayWork(NOW), [], 'nothing moves twice');
});

test('w2544: a short blip moves nothing', async (t) => {
  const { store, agents, laptop, worker, gated, starts } = await setup(t);
  laptop({ lastSeen: ago(90_000) });
  worker('e6d3dfe1');
  gated(90_000);
  assert.deepEqual(agents.moveAwayWork(NOW), []);
  assert.equal(starts.length, 0);
  assert.equal(store.work.get('w2542')!.status, 'blocked');
});

test('w2544: a worker stopped by a pause past the grace moves too', async (t) => {
  const { store, agents, online, laptop, worker, gated, starts, settled } = await setup(t);
  online.add('lunalaptop');
  laptop({ pause: { paused: true, reason: 'manual', since: ago(8 * MIN) } as never });
  worker('e6d3dfe1');
  gated(8 * MIN, true);
  assert.equal(agents.moveAwayWork(NOW).length, 1);
  await settled();
  assert.equal(starts.length, 1);
  assert.match(starts[0].lead ?? '', /lunalaptop \(paused 8 min\)/);
  assert.equal(store.work.get('w2542')!.status, 'active');
});

test('w2544: a request whose brief names the computer stays waiting for it, and its orchestrator is told once', async (t) => {
  const { store, agents, laptop, worker, gated, starts, told } = await setup(t);
  laptop({ lastSeen: ago(20 * MIN) });
  worker('e6d3dfe1');
  gated(20 * MIN, false, { constraints: 'Must run on LunaLaptop (the only G-SYNC screen).' });
  assert.deepEqual(agents.moveAwayWork(NOW), []);
  assert.deepEqual(agents.moveAwayWork(NOW + MIN), []);
  assert.equal(starts.length, 0);
  assert.equal(store.work.get('w2542')!.status, 'blocked');
  assert.equal(told(), 1, 'told once');
});

test('w2544: a Queued request waiting only for a long-away computer waits for it no longer, unless it names it', async (t) => {
  const { store, agents, laptop, request, told } = await setup(t);
  laptop({ lastSeen: ago(30 * MIN) });
  request({ status: 'queued', sessionIds: [], queuedFor: { at: ago(25 * MIN), needs: ['lunalaptop'] } });
  assert.deepEqual(agents.moveAwayWork(NOW), [['w2542', 'no longer waits for lunalaptop (offline 30 min) (w2544)']]);
  const w = store.work.get('w2542')!;
  assert.deepEqual(w.queuedFor?.needs, undefined);
  assert.equal(w.awayMove?.line, 'no longer waits for lunalaptop (offline 30 min)');
  // Named: it stays, said once.
  request({ id: 'w2542', status: 'queued', sessionIds: [], queuedFor: { at: ago(25 * MIN), needs: ['lunalaptop'] }, machinePin: { ids: ['lunalaptop'], why: 'G-SYNC' } });
  assert.deepEqual(agents.moveAwayWork(NOW), []);
  assert.deepEqual(agents.moveAwayWork(NOW), []);
  assert.deepEqual(store.work.get('w2542')!.queuedFor?.needs, ['lunalaptop']);
  assert.equal(told(), 1);
});

test('w2544: a message held for a worker on a computer offline past the grace moves with its work; within the grace it waits', async (t) => {
  const { agents, x, laptop, worker, request, starts, settled } = await setup(t);
  const info = worker('e6d3dfe1');
  request();
  const q = (at: string): QueuedSend => ({ uuid: 'u1', id: 'e6d3dfe1', text: 'CI on #900 is green', from: 'system', at, why: 'lunalaptop is offline' });
  laptop({ lastSeen: ago(60_000) });
  assert.equal(x.roomMove({ info } as SessionHandle, q(ago(30_000)), 'lunalaptop is offline', NOW), undefined, 'a 1 min drop waits');
  laptop({ lastSeen: new Date(Date.now() - 7 * MIN).toISOString() });
  assert.equal(x.roomMove({ info } as SessionHandle, q(ago(30_000)), 'lunalaptop is offline', Date.now()), true);
  await settled();
  assert.deepEqual(starts.map((s) => s.to), ['lothdesktop']);
  assert.equal(agents.isMoving('e6d3dfe1'), false);
});

test("w2544: a person's named computer for timed work is honoured by the timing order (w2542 to LothDesktop)", async (t) => {
  const { store, agents, x, request } = await setup(t);
  // 2026-10-29 ~15:10Z: lothdesktop busy and big, m3 idle and small; the timing order offered m3.
  x.places = () => [pcx('lothdesktop', { maxAgents: 10, live: 6, midTurn: 4, freeSandboxes: 1 }), pcx('m3', { maxAgents: 2, sandboxes: 1, maxSandboxes: 1, freeSandboxes: 1, platform: 'win32' })];
  const w = request({ brief: 'Timed A/B of frame pacing: frame times on the Windows player, both sides on one computer.' });
  const before = x.timedOrderProblem('lothdesktop', w);
  assert.ok(before, 'unpinned, the timing order refuses the busy big computer');
  agents.orchestrators.pinByPerson(w, 'LothDesktop', 'lothsahn: "w2542 should move to LothDesktop"');
  const after = store.work.get('w2542')!;
  assert.deepEqual(after.machinePin, { ids: ['lothdesktop'], why: 'a person\'s words, passed by the dispatcher: lothsahn: "w2542 should move to LothDesktop"' });
  assert.equal(x.timedOrderProblem('lothdesktop', after), undefined);
  assert.ok(after.log.some((l) => /pinned to lothdesktop \(w2544\)/.test(l)));
});

// w2610: w2607, w2597's timed leg Queued for m3, lost its wait for m3 (w2544) and was started on BEAST; its worker asked
// timed_place, which filed w2608 (a leg of the leg) and blocked w2607 on it; merged back, w2609 was filed the same way.
test('w2610: a timed leg whose wait for an away computer was dropped times where it was started; no leg of a leg; a merged copy is no gate', async (t) => {
  const { store, agents, laptop, request, worker } = await setup(t);
  const o = agents.orchestrators;
  laptop({ lastSeen: ago(30 * MIN) });
  store.putWork({ id: 'w2541', title: 'Station refill fix', brief: 'Fix it.', priority: 'high', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'blocked', blocked: { kind: 'request', ref: 'w2542', on: 'report', what: 'timed leg w2542', at: ago(40 * MIN), by: 'worker 2e4db6f1' }, createdAt: OLD, updatedAt: OLD, sessionIds: [], overlaps: [], asks: 0, log: [] });
  const leg = { for: 'w2541', forSession: '2e4db6f1', from: 'lothdesktop', small: ['lunalaptop'] };
  request({ title: 'Timed leg for w2541: 5 arms', status: 'queued', sessionIds: [], timedLeg: leg, queuedFor: { at: ago(25 * MIN), needs: ['lunalaptop'] } });
  // 1. The wait is dropped (w2544): the leg may run on any computer that fits, and that is recorded as its widening.
  assert.deepEqual(agents.moveAwayWork(NOW), [['w2542', 'no longer waits for lunalaptop (offline 30 min) (w2544)']]);
  assert.ok(store.work.get('w2542')!.timedLeg?.widened, 'the drop widens the leg');
  // 2. The dispatcher starts it on BEAST (flagged: queued while beast has room); its worker asks timed_place there.
  worker('9b0ad6be', { status: 'idle', machineId: 'beast', machineSandbox: 'slot3' });
  store.putWork({ ...store.work.get('w2542')!, status: 'active', queuedFor: undefined, sessionIds: ['9b0ad6be'] });
  const own = o.ownTimedLegOf('9b0ad6be', undefined);
  assert.equal(own?.id, 'w2542');
  const beast = pcx('beast', { live: 3, midTurn: 3, freeSandboxes: 2, maxSandboxes: 5 });
  // m3 offline 20 min, shorter than the busy fleet's wait: before w2610 the answer filed a new leg queued for it.
  const places = [beast, pcx('m3', { maxAgents: 3, maxSandboxes: 1, online: false, offlineSince: ago(20 * MIN) })];
  const ask = { here: beast, places, now: NOW, waitMs: 60 * MIN };
  assert.equal(decideTimedPlace(ask).verdict, 'elsewhere', 'the asker as any worker: a leg for m3 (the loop)');
  const d = decideTimedPlace({ ...ask, ownLeg: own });
  assert.equal(d.verdict, 'here', d.why);
  assert.match(d.why, /^w2542 is itself the timed leg, and FF Factory let it run on any computer that takes timed runs \(widened at \d\d:\d\d UTC, w2048\): time here\. Every number of this comparison comes from beast/);
  // A leg never files a leg of itself, whatever asks.
  assert.throws(() => o.fileTimedLeg('9b0ad6be', { what: '5 arms', brief: 'Time them.', from: 'beast', needs: ['m3'], why: 'beast is big' }), /w2542 is itself a timed leg \(of w2541\): no leg is filed for it/);
  assert.equal(store.work.get('w2543'), undefined);
  // Not widened and started on a big computer it was not filed for: told to move, still no new leg.
  const narrow = decideTimedPlace({ ...ask, ownLeg: { id: 'w2542', small: ['m3'] } });
  assert.deepEqual([narrow.verdict, narrow.ownLeg, narrow.needs], ['elsewhere', 'w2542', ['m3']]);
  assert.match(o.misplacedTimedLeg('9b0ad6be', 'w2542', 'beast', ['m3'], narrow.why), /^Do not time it here and file nothing: w2542 is itself the timed leg, and FF Factory moves it to m3 by itself once your turn ends/);
  assert.equal(store.work.get('w2543'), undefined);
  // 3. Had a copy been filed and the leg blocked on it, merging the copy into the leg clears that gate (it named itself).
  store.putWork({ id: 'w2543', title: 'Timed leg for w2542: 5 arms', brief: 'Time them.', priority: 'high', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: false, status: 'queued', queuedFor: { at: ago(MIN), needs: ['m3'] }, timedLeg: { for: 'w2542', forSession: '9b0ad6be', from: 'beast', small: ['m3'] }, createdAt: OLD, updatedAt: OLD, sessionIds: [], overlaps: [], asks: 0, log: [] });
  store.workSeq = 2543;
  store.putWork({ ...store.work.get('w2542')!, status: 'blocked', blocked: { kind: 'request', ref: 'w2543', on: 'report', what: 'timed leg w2543', at: ago(MIN), by: 'worker 9b0ad6be' } });
  o.decide({ id: 'w2543', action: 'merge', into: 'w2542', note: 'This repeats w2542, the timed leg itself.' });
  const after = store.work.get('w2542')!;
  assert.equal(store.work.get('w2543')!.status, 'merged');
  assert.notEqual(after.status, 'blocked', after.log.join(' | '));
  assert.equal(after.blocked, undefined);
  assert.ok(after.log.some((l) => /w2543 was merged into w2542, so a wait on it was a wait on w2542 itself \(w2610\)/.test(l)), after.log.join(' | '));
  // The parent stays Blocked on its leg's report all along: nothing above was its result.
  assert.equal(store.work.get('w2541')!.status, 'blocked');
});

test('w6432: a move off an away computer waits while higher-priority work is queued for a game sandbox there, and goes once it is not', async (t) => {
  const { store, agents, laptop, worker, gated, starts, settled } = await setup(t);
  laptop({ lastSeen: ago(6 * MIN) });
  worker('e6d3dfe1');
  gated(6 * MIN);
  // w6431 (frantic, the 0.50.0.118 release) just failed to start on lothdesktop: its sandbox is held for it, as on 2026-11-27
  // at 15:04Z, when a move off offline m5 took lothdesktop/slot1 for w6235 (normal) six seconds after w6431's start failed.
  store.putWork({ id: 'w6431', title: 'Release 0.50.0.118', brief: 'Release.', priority: 'frantic', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: OLD, updatedAt: OLD, sessionIds: [], overlaps: [], asks: 0, log: [] });
  const failed = (agents as unknown as { failedStarts: Map<string, { machine: string; at: number }> }).failedStarts;
  failed.set('w6431', { machine: 'lothdesktop', at: Date.now() });
  const warned: string[] = [];
  t.mock.method(console, 'warn', (l: string) => void warned.push(l));
  agents.moveAwayWork(NOW);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(starts.length, 0, 'high w2542 does not take the sandbox frantic w6431 is held for');
  assert.ok(warned.some((l) => /^move: worker e6d3dfe1 on lunalaptop\/slot1 \(w2542, high\) takes no game sandbox on lothdesktop: higher-priority w6431 \(frantic\) is queued for a game sandbox on lothdesktop, so it goes first \(w6432\)/.test(l)), warned.join('\n'));
  assert.equal(store.work.get('w2542')!.status, 'blocked');
  failed.delete('w6431'); // w6431 started (or its hold ran out)
  agents.moveAwayWork(NOW);
  await settled();
  assert.deepEqual(starts.map((s) => s.to), ['lothdesktop']);
});

test('w6432: a move off an away computer passes over the computer held for higher work and goes to another with room', async (t) => {
  const { store, agents, x, laptop, worker, gated, starts, settled } = await setup(t);
  x.places = () => [pcx('lunalaptop', { online: false, sandboxes: 1, maxSandboxes: 1, freeSandboxes: 0 }), pcx('lothdesktop'), pcx('beast')];
  laptop({ lastSeen: ago(6 * MIN) });
  worker('e6d3dfe1');
  gated(6 * MIN);
  store.putWork({ id: 'w6431', title: 'Release 0.50.0.118', brief: 'Release.', priority: 'frantic', keys: [], requestedBy: BEN, requesters: [BEN], humanAsked: true, status: 'active', createdAt: OLD, updatedAt: OLD, sessionIds: [], overlaps: [], asks: 0, log: [] });
  (agents as unknown as { failedStarts: Map<string, { machine: string; at: number }> }).failedStarts.set('w6431', { machine: 'lothdesktop', at: Date.now() });
  t.mock.method(console, 'warn', () => undefined);
  agents.moveAwayWork(NOW);
  await settled();
  assert.deepEqual(starts.map((s) => s.to), ['beast']);
});

test('w10772: the loop goes free between two workers, and each is looked at again before it moves', async (t) => {
  const { store, agents, online, laptop, worker, gated, starts, settled } = await setup(t);
  laptop({ lastSeen: ago(6 * MIN) });
  for (const [id, sid] of [['w2542', 'e6d3dfe1'], ['w2543', 'e6d3dfe2'], ['w2544', 'e6d3dfe3']] as const) {
    worker(sid);
    gated(6 * MIN, false, { id, sessionIds: [sid], blocked: { kind: 'machine', ref: 'lunalaptop', what: 'lunalaptop coming back', at: ago(6 * MIN), by: `worker ${sid}` } as never });
  }
  const steps = agents.moveAwaySteps(NOW);
  assert.equal(steps.next().done, false);
  assert.equal(agents.isMoving('e6d3dfe1'), false, 'the loop is free before the first');
  assert.equal(steps.next().done, false);
  assert.equal(agents.isMoving('e6d3dfe1'), true);
  assert.equal(agents.isMoving('e6d3dfe2'), false, 'one worker a step');
  // Meanwhile the second request stops waiting for that computer, then the computer comes back.
  const w = store.work.get('w2543')!;
  delete w.blocked;
  w.status = 'active';
  store.putWork(w);
  assert.equal(steps.next().done, false);
  assert.equal(agents.isMoving('e6d3dfe2'), false, 'it waits for that computer no longer');
  online.add('lunalaptop');
  const end = steps.next();
  assert.deepEqual([end.done, end.value], [true, [['w2542', 'moved off lunalaptop (offline 6 min) (w2544)']]]);
  await settled();
  assert.equal(starts.length, 1, 'the third stays: its computer is back');
});

test('w10772: a move reads the computers once, however many computers and requests', async (t) => {
  const { store, agents, laptop, worker, request } = await setup(t);
  laptop({ lastSeen: ago(6 * MIN) });
  const info = worker('e6d3dfe1');
  const reqs = ['w2542', 'w2543', 'w2544'].map((id) => request({ id, needs: 'agent' } as Partial<WorkItem>));
  // The whole of places() again, its reading counted.
  const x = agents as unknown as { places?: unknown; placesNow: () => Computer[]; moveFacts(i: SessionInfo, r: WorkItem[]): MoveFacts };
  delete x.places;
  let reads = 0;
  x.placesNow = () => (reads++, ['lunalaptop', 'lothdesktop', 'm3', 'beast'].map((id) => pcx(id)));
  x.moveFacts(info, reqs.map((w) => store.work.get(w.id)!));
  assert.equal(reads, 1);
});
