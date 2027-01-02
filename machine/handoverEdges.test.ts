/**
 * w11573: the rare cases of the hand-over between two portals on one computer that pull request #2827 (w11545) left out. Each
 * test names its case by the number it has in docs/two-portals-first-connection.md.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir } from '../server/testTmp.ts';
import { at, own, world as slotWorld } from '../server/ffuSlotsTestKit.ts';
import { hostFiles } from './hostLook.ts';
import { FFU_SLOT_IDLE_MS, readSlotState, slotCheckout, slotFree, takeSlot } from './ffuSlots.ts';
import { CHILDREN, ChildDaemons, childFiles, childrenCopy, childrenFile, readChildren, type ChildDaemonsDeps, type ChildProc } from './childDaemons.ts';
import { Daemon, liveHosts, type DaemonConfig } from './daemon.ts';
import type { HostProcs } from './hostWatch.ts';
import { SHARED_ROOT, peerView, sharedRootFactsFile, writeSharedRootFacts, type SharedRootFacts } from './sharedRoot.ts';
import { SandboxPool } from './sandboxes.ts';
import { UnitySlots } from './unitySlots.ts';
import type { FromDaemon } from '../server/machineProtocol.ts';

const MIN = 60_000;
const P = 'final-factory';
type Said = FromDaemon & { type: string; text?: string; why?: string; ok?: boolean; running?: { id: string; sandbox?: string; what: string }[] };

function fakeProc(pid: number): ChildProc & { gone: boolean } {
  const ee = new EventEmitter();
  const p = {
    pid,
    gone: false,
    stdin: { end: () => p.kill() },
    kill: () => {
      if (!p.gone) {
        p.gone = true;
        setTimeout(() => ee.emit('exit', 0, null), 2);
      }
      return true;
    },
    once: (ev: string, fn: (...a: unknown[]) => void) => ee.once(ev, fn),
  };
  return p as unknown as ChildProc & { gone: boolean };
}

/** The main daemon's children on a folder of the test's own, with one full-profile project; every process is a fake. */
function rig(t: TestContext, extra: Partial<ChildDaemonsDeps> = {}) {
  const base = fs.realpathSync(tmpDir('w11573-', t));
  const root = path.join(base, 'ffw');
  const appDir = path.join(root, 'daemon');
  fs.mkdirSync(appDir, { recursive: true });
  const list = path.join(appDir, 'sandboxes.json');
  fs.writeFileSync(list, JSON.stringify([{ id: 'slot1', path: path.join(root, 'sandboxes', 'slot1') }]));
  const look = CHILDREN.HANDOVER_LOOK_MS;
  CHILDREN.HANDOVER_LOOK_MS = 10;
  const sent: Said[] = [];
  const started: (ChildProc & { gone: boolean })[] = [];
  const o = { now: Date.now(), linked: true, spawnFails: false };
  const childApp = childFiles(path.join(base, `ff-${P}`)).appDir;
  const make = () =>
    new ChildDaemons({
      cfg: { portalUrl: 'http://127.0.0.1:1', id: 'pc', token: 'p', root, repoPath: path.join(root, 'repo'), sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 4, maxAgentsPerSandbox: 1, maxAgents: 4, maxUnity: 1 } } as unknown as DaemonConfig,
      appDir,
      script: '/none.ts',
      nodeArgs: [],
      version: 'v',
      holds: () => ({ total: 6, parentUsed: 0 }),
      hostsRun: () => false,
      send: (m) => void sent.push(m as Said),
      log: () => {},
      lockSecrets: async (d) => void fs.mkdirSync(d, { recursive: true }),
      linked: () => o.linked,
      now: () => o.now,
      procs: { alive: () => false, look: async () => undefined, mark: () => undefined, kill: async () => {} } as unknown as ChildDaemonsDeps['procs'],
      spawn: () => {
        if (o.spawnFails) throw new Error('no more processes');
        const p = fakeProc(50_000 + started.length);
        started.push(p);
        return p;
      },
      ...extra,
    });
  const children = make();
  const all = [children];
  t.after(async () => {
    CHILDREN.HANDOVER_LOOK_MS = look;
    for (const c of all) await c.stopAll();
  });
  const until = async (what: string, f: () => boolean) => {
    for (let i = 0; i < 200 && !f(); i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(f(), what);
  };
  return {
    root, appDir, list, childApp, childList: path.join(childApp, 'sandboxes.json'), children, sent, started, o, until,
    again: () => (all.push(make()), all.at(-1)!),
    assign: () => children.assign(P, 4, 2, `ffm_pc_${'a'.repeat(48)}`, 'full'),
    reported: (r: object) => children.reported(P, { counted: [], linked: true, version: 'v', ...r } as Parameters<ChildDaemons['reported']>[1]),
    waits: (ms = 100) => new Promise((r) => setTimeout(r, ms)),
    back: () => sent.some((m) => m.type === 'project_unassigned'),
  };
}

const facts = (o: object): SharedRootFacts => ({ at: new Date().toISOString(), project: P, pid: 1, connected: true, live: [], sessions: [], folders: [], resumable: [], wakes: [], ...o }) as SharedRootFacts;

/** An agent host's record in the project's own folder. */
function host(childApp: string, id: string, o: { pid: number; startedAt: string; sandbox?: string }) {
  const dir = path.join(childApp, 'hosts', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'host.json'), JSON.stringify({ pid: o.pid, startedAt: o.startedAt }));
  if (o.sandbox) fs.writeFileSync(hostFiles(dir).place, JSON.stringify({ cwd: dir, sandbox: o.sandbox }));
}

/** The computer's processes: pid to when it started. */
function computerProcs(run: Map<number, number>, o: { deaf?: boolean; unkillable?: Set<number> } = {}): HostProcs {
  return {
    alive: (pid) => run.has(pid),
    startedAt: async (pid) => {
      if (o.deaf) throw new Error('the process list cannot be read');
      return run.get(pid);
    },
    killTree: async (pid) => void (o.unkillable?.has(pid) || run.delete(pid)),
    sleep: async () => undefined,
  };
}

test('w11573 case 1: a daemon that does not end for the newer copy goes on answering, and says that two do', async (t) => {
  const dir = tmpDir('w11573-slots-', t);
  const events: string[] = [];
  const mk = (name: string, startedAt: number, onNewerTwin: () => boolean) =>
    new UnitySlots({ dir, platform: 'win32', procs: async () => [], alive: () => true, now: () => Date.now(), limit: () => 1, places: () => [], ramPct: () => undefined, machine: 'pc', startedAt, onNewerTwin, onEvent: (e: string) => void events.push(`${name}: ${e}`) } as ConstructorParameters<typeof UnitySlots>[0]);
  const old = mk('old', 1_000, () => false);
  const fresh = mk('new', 2_000, () => false);
  await fresh.tick();
  await old.tick();
  assert.ok(events.some((e) => e.startsWith('old: another process')), 'said once');
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'arbiter.json'), 'utf8')).startedAt, new Date(1_000).toISOString(), 'its own look is written');
});

test("w11573 case 1: with a project connected, the older copy of this computer's daemon ends for the newer; never for its own project's daemon", async (t) => {
  const root = fs.realpathSync(tmpDir('w11573-twin-', t));
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'pc', token: 't', repoPath: path.join(root, 'repo'), appDir: path.join(root, 'daemon'), root, claude: 'no-such-claude' } as never) as unknown as {
    shutdown(): void;
    children: { children: Map<string, unknown> };
    gameOwner(): boolean;
    newerTwin(pid: number): boolean;
    yieldToNewer(pid: number): void;
  };
  t.after(() => d.shutdown());
  const ended: number[] = [];
  d.yieldToNewer = (pid) => void ended.push(pid);
  d.children.children.set(P, { root: path.join(root, 'x'), proc: { pid: 777, kill: () => true }, rec: { project: P, cap: 1, reserve: 0, profile: 'full', assignedAt: '', handedOver: true } });
  assert.equal(d.gameOwner(), false, 'the state the case is about');
  assert.equal(d.newerTwin(777), false);
  assert.deepEqual(ended, [], "the project's daemon is no newer copy");
  assert.equal(d.newerTwin(888), true);
  assert.deepEqual(ended, [888]);
});

test('w11573 case 2: the build slot of a worker of a disconnected project is free once unused for 2 h, its work saved first', (t) => {
  const { root, remote } = slotWorld(t);
  // w11883: capture `now` after slotWorld and pin wip.rs's mtime to it; module-load NOW drifts >1 min behind Date.now() on loaded Windows runners.
  const now = Date.now();
  assert.equal(takeSlot(at(root, 'a04b9811', now), { branch: 'feat', remote }), 'slot1');
  const file = path.join(slotCheckout(root, 'slot1'), 'wip.rs');
  fs.writeFileSync(file, '// not committed\n');
  fs.utimesSync(file, new Date(now), new Date(now));
  const view = (ms: number, o: object) => {
    const d = at(root, 'bbbb2222', now + ms, { max: 1, live: ['bbbb2222'], owners: { bbbb2222: own('active') } });
    Object.assign(d.facts!, o);
    return d;
  };
  const free = (ms: number, o: object, extra: object = {}) => slotFree(Object.assign(view(ms, o), extra), readSlotState(root).slots[0]!);
  const later = FFU_SLOT_IDLE_MS + MIN;
  const gone = { retired: ['a04b9811'] };
  assert.equal(free(later, {}).free, false, 'the control: a connected project\'s worker keeps it');
  assert.equal(free(FFU_SLOT_IDLE_MS / 2, gone).free, false, 'a short disconnect takes nothing');
  assert.equal(free(later, { ...gone, peersUnknown: 'x' }).free, false, 'nor does a doubt who is connected');
  const f = free(later, gone);
  assert.equal(f.free, true, f.why);
  assert.match(f.why, /disconnected/);
  assert.ok(f.rescue, 'its unsaved file goes on a rescue branch');
  assert.equal(takeSlot(view(later, gone), { branch: 'main', remote }), 'slot1');
  assert.equal(readSlotState(root).slots[0]!.holder, 'bbbb2222');
});

test('w11573 case 2: which workers are of a disconnected project alone', () => {
  const word: Record<string, SharedRootFacts> = {
    gone: facts({ sessions: ['aaaaaaaa', 'bbbbbbbb'], known: ['cccccccc'], owners: { dddddddd: { state: 'active', requests: [] } } }),
    here: facts({ project: 'other', sessions: ['bbbbbbbb'], known: ['cccccccc'], pool: [], made: [] }),
  };
  const v = peerView([{ file: 'gone', retired: true }, { file: 'here' }], Date.now(), (f) => word[f]);
  assert.deepEqual([...v.retired].sort(), ['aaaaaaaa', 'dddddddd']);
});

test('w11573 case 4: a word dated in the future is no fresh word', () => {
  const now = Date.now();
  const word = (at: number) => facts({ at: new Date(at).toISOString(), ownersAt: new Date(at).toISOString(), neverLinked: true, owners: {}, mayReturn: [], context: { at: '', open: [], closed: [] }, pool: [], made: [], clones: ['agent1'], ffuQueued: [1], pid: 7 });
  const see = (at: number) => peerView([{ file: 'x' }], now, () => word(at));
  // The control: fresh, and a second ahead is only two clocks read at two moments.
  for (const at of [now, now + 1_000]) {
    const v = see(at);
    assert.deepEqual([v.unknown, v.silent, v.poolUnknown, v.pids], [undefined, undefined, undefined, [7]]);
  }
  const v = see(now + 3 * 60 * MIN);
  assert.match(v.unknown ?? '', /clock/);
  assert.match(v.silent ?? '', /clock/);
  assert.match(v.poolUnknown ?? '', /clock/);
  assert.deepEqual([v.pids, v.ffuQueued, [...v.clones]], [[], [], []]);
  assert.ok((v.at ?? 0) <= now && (v.ownersAt ?? 0) <= now, 'nothing here is judged by a time to come');
  assert.ok(SHARED_ROOT.MAX_AGE_MS > 0);
});

test('w11573 case 5: a damaged entry in the list of sandboxes is not given back as it is, and no other sandbox is lost for it', async (t) => {
  const r = rig(t);
  await r.assign();
  const sb = (id: string) => {
    fs.mkdirSync(path.join(r.root, 'sandboxes', id), { recursive: true });
    return { id, path: path.join(r.root, 'sandboxes', id) };
  };
  // Its daemon had written slot1 and slot2 down, then slot3 too; that version is damaged: slot2's entry is gone.
  fs.writeFileSync(`${r.childList}.1`, JSON.stringify([sb('slot1'), sb('slot2')]));
  fs.writeFileSync(r.childList, JSON.stringify([sb('slot1'), null, sb('slot3'), { id: 7 }, 'x']));
  await r.children.unassign(P);
  r.reported({ drained: true });
  await r.until('given back', r.back);
  const rows = JSON.parse(fs.readFileSync(r.list, 'utf8')) as { id: string }[];
  assert.deepEqual(rows.map((x) => x?.id).sort(), ['slot1', 'slot2', 'slot3']);
  assert.ok(r.sent.some((m) => m.type === 'project_rollout' && m.ok === false && /list of game sandboxes was damaged/.test(m.why ?? '')), 'a person is told');
});

test('w11573 case 5: the pool starts on a list with a damaged entry', (t) => {
  const root = fs.realpathSync(tmpDir('w11573-list-', t));
  const stateFile = path.join(root, 'sandboxes.json');
  const row = { id: 'slot1', path: path.join(root, 'slot1'), status: 'ready', branch: 'main', createdAt: new Date().toISOString() };
  fs.writeFileSync(stateFile, JSON.stringify([null, row, { path: 3 }]));
  const events: string[] = [];
  const pool = new SandboxPool({ repoPath: root, stateFile, settings: { root, maxSandboxes: 1, maxAgentsPerSandbox: 1, maxAgents: 1, maxUnity: 1 }, activity: () => ({ busy: false, lastActivityMs: 0 }), onChange() {}, onEvent: (e: { text: string }) => void events.push(e.text) } as unknown as ConstructorParameters<typeof SandboxPool>[0], {} as unknown as ConstructorParameters<typeof SandboxPool>[1]);
  assert.deepEqual(pool.list().map((s) => s.id), ['slot1']);
  assert.match(events.join('\n'), /damaged/);
});

test("w11573 case 6: a process that got an ended agent's id does not hold up a disconnect", async (t) => {
  const start = Date.parse('2026-12-20T10:00:00Z');
  const run = new Map([[process.pid, start + 5 * 60 * MIN]]);
  const ask = { deaf: false };
  const procs: HostProcs = { ...computerProcs(run), startedAt: async (pid) => (ask.deaf ? Promise.reject(new Error('no answer')) : run.get(pid)) };
  const r = rig(t, { hostsRun: (d) => liveHosts(path.join(d, 'hosts'), procs) });
  // Its daemon cannot be started, so the agents' own records alone tell.
  r.o.spawnFails = true;
  await r.assign();
  host(r.childApp, 'aaaaaaaa', { pid: process.pid, startedAt: new Date(start).toISOString() });
  // Where the computer cannot say when that process began, it counts as the agent.
  ask.deaf = true;
  await r.children.unassign(P);
  await r.waits();
  assert.equal(r.back(), false, 'not known: it waits');
  ask.deaf = false;
  await r.until("another program's process is no agent", r.back);
});

test('w11573 case 6: an agent that runs still holds it up', async (t) => {
  const start = Date.now() - 60 * MIN;
  const run = new Map([[process.pid, start - 2_000]]);
  const r = rig(t, { hostsRun: (d) => liveHosts(path.join(d, 'hosts'), computerProcs(run)) });
  r.o.spawnFails = true;
  await r.assign();
  host(r.childApp, 'aaaaaaaa', { pid: process.pid, startedAt: new Date(start).toISOString() });
  await r.children.unassign(P);
  await r.waits();
  assert.equal(r.back(), false);
  run.clear();
  await r.until('it ended', r.back);
});

test('w11573 case 7: while a disconnect waits, the portal is told which workers it waits for', async (t) => {
  const r = rig(t);
  await r.assign();
  const running = [{ id: 'aaaaaaaa', sandbox: 'slot1', what: 'its turn runs' }];
  r.reported({ running });
  await r.waits(30);
  const told = () => r.sent.filter((m) => m.type === ('project_leaving' as string));
  assert.deepEqual(told(), [], 'nothing is leaving');
  await r.children.unassign(P);
  r.reported({ running });
  r.reported({ running });
  await r.until('said', () => told().length > 0);
  const last = told().at(-1)!;
  assert.deepEqual([(last as { project?: string }).project, last.running], [P, running]);
  const n = told().length;
  r.reported({ running });
  assert.equal(told().length, n, 'the same is said once');
  // The portal asks again after a restart: it is told again.
  await r.children.unassign(P);
  assert.equal(told().length, n + 1);
  assert.deepEqual(told().at(-1)!.running, running);
  r.reported({ drained: true });
  await r.until('gone', r.back);
});

test("w11573 case 7: the project's daemon does not run: its agents are named by their own records", async (t) => {
  const start = Date.now() - 60 * MIN;
  const run = new Map([[4242, start - 2_000]]);
  const r = rig(t, { hostsRun: (d) => liveHosts(path.join(d, 'hosts'), computerProcs(run)) });
  r.o.spawnFails = true;
  await r.assign();
  host(r.childApp, 'aaaaaaaa', { pid: 4242, startedAt: new Date(start).toISOString(), sandbox: 'slot1' });
  await r.children.unassign(P);
  const last = () => r.sent.filter((m) => m.type === ('project_leaving' as string)).at(-1);
  await r.until('named', () => last()?.running?.[0]?.id === 'aaaaaaaa');
  assert.equal(last()!.running![0]!.sandbox, 'slot1');
});

/** A disconnect that a worker holds up for good: its daemon runs and never says that nothing of it does. */
async function hung(t: TestContext, unkillable = new Set<number>()) {
  const start = Date.now() - 60 * MIN;
  const run = new Map([[4242, start - 2_000], [5151, start + 30 * MIN]]);
  const procs = computerProcs(run, { unkillable });
  const { endHostTree } = await import('./hostWatch.ts');
  const r = rig(t, {
    hostsRun: (d) => liveHosts(path.join(d, 'hosts'), procs),
    endHost: (h: { pid: number; startedAt: string }) => endHostTree(procs, h.pid, h.startedAt),
  } as Partial<ChildDaemonsDeps>);
  await r.assign();
  host(r.childApp, 'aaaaaaaa', { pid: 4242, startedAt: new Date(start).toISOString(), sandbox: 'slot1' });
  host(r.childApp, 'bbbbbbbb', { pid: 5151, startedAt: new Date(start - 24 * 60 * MIN).toISOString() });
  await r.children.unassign(P);
  await r.waits();
  assert.equal(r.back(), false, 'it waits for the worker');
  return { ...r, run, unkillable, force: () => (r.children.unassign as (p: string, force?: boolean) => Promise<void>)(P, true) };
}

test('w11573 case 9: a forced disconnect ends the hung worker, that one alone, and keeps every file', async (t) => {
  const r = await hung(t);
  await r.force();
  await r.until('gone', r.back);
  assert.deepEqual([...r.run.keys()], [5151], "another program's process with an old agent's id is not touched");
  assert.ok(r.started.every((p) => p.gone), "the project's daemon ended first");
  assert.ok(fs.existsSync(path.join(r.childApp, 'hosts', 'aaaaaaaa', 'host.json')));
  assert.deepEqual(readChildren(childrenFile(r.appDir)), []);
  assert.deepEqual(JSON.parse(fs.readFileSync(r.list, 'utf8')).map((x: { id: string }) => x.id), ['slot1'], 'the sandboxes are back');
});

test('w11573 case 9: a worker that cannot be ended: the sandboxes stay where they are, it is said, and it is tried again', async (t) => {
  const r = await hung(t, new Set([4242]));
  await r.force();
  await r.until('said', () => r.sent.some((m) => m.type === 'project_rollout' && /aaaaaaaa.*could not be ended/.test(m.why ?? '')));
  assert.equal(r.back(), false);
  assert.equal(r.children.sandboxOwner(), P);
  assert.equal((readChildren(childrenFile(r.appDir))[0] as { forced?: true }).forced, true, 'a restart of the daemon goes on with it');
  r.unkillable.clear();
  await r.until('gone', r.back);
});

test('w11573 case 9: a project assigned again is forced no more', async (t) => {
  const r = await hung(t, new Set([4242]));
  await r.force();
  await r.assign();
  const [rec] = readChildren(childrenFile(r.appDir)) as { leaving?: true; forced?: true }[];
  assert.deepEqual([rec!.leaving, rec!.forced], [undefined, undefined]);
  await r.waits();
  assert.ok(r.run.has(4242));
  assert.equal(r.back(), false);
});

test("w11573 case 10: the portal is told that the list of this computer's projects cannot be read, and when it can again", async (t) => {
  const r = rig(t);
  await r.assign();
  await r.children.stopAll();
  const file = childrenFile(r.appDir);
  const good = fs.readFileSync(file);
  for (const f of [file, childrenCopy(file)]) fs.writeFileSync(f, '\0\0');
  r.o.linked = false;
  const c = r.again();
  const events = () => r.sent.filter((m) => m.type === 'sandbox_event').map((m) => m.text ?? '');
  await c.start();
  await r.waits(50);
  assert.deepEqual(events(), [], 'nobody hears it yet');
  r.o.linked = true;
  await r.until('said', () => events().length === 1);
  assert.match(events()[0]!, /list of the projects assigned here cannot be read/);
  await r.waits();
  assert.equal(events().length, 1, 'not at each look');
  r.o.now += 61 * MIN;
  await r.until('again after an hour', () => events().length === 2);
  fs.writeFileSync(file, good);
  await r.until('read', () => events().length === 3);
  assert.match(events()[2]!, /can be read again/);
  assert.equal(c.sandboxOwner(), P);
});
