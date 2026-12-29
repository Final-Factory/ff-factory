/**
 * w11563: the four ways left, after w11545, to stop, delete or reuse the work of a worker this portal does not know: one that was removed,
 * restored and then moved to another portal; a delete of the sandbox its program runs in; the bench turn and the build reaper; and a
 * sandbox it stopped in, which read as free though its untracked and ignored files were there.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpDir } from './testTmp.ts';
import { Daemon } from '../machine/daemon.ts';
import { BenchTurn, type BenchTurnDeps } from '../machine/benchTurn.ts';
import { UnityReaper, type ReaperDeps } from '../machine/unityReaper.ts';
import { planInstallLeftovers } from './installLeftovers.ts';
import { peerView, readSharedRootFacts, sharedRootFactsFile, type PeerView } from '../machine/sharedRoot.ts';
import { SandboxWorkers, onlyIn, unsavedIn, workersNoted, writeWorkers } from '../machine/sandboxWorkers.ts';
import { fenced } from '../machine/fencedTestKit.ts';
import { guardFiles } from './fenceGuard.ts';
import { setGitLauncher } from './safeGit.ts';
import { neverDelete, type CleanupGuard } from './cleanup.ts';
import { judgeFfuSlotPath, judgeParrelClonePath, judgeSandbox, judgeSandboxCicdPath, type CleanupFacts } from './cleanupFolders.ts';
import { MachineManager } from './machines.ts';
import { lingeringLine } from './agents.ts';
import { readSlotsOrNone } from '../machine/ffuSlots.ts';
import { removeTree } from './renameAway.ts';
import { ANOTHER_PROJECT, type Machine } from '../shared/types.ts';

const KNOWN = '04aee803';
const OTHER = 'e3fcc507';
const NO_CONFIG = process.platform === 'win32' ? 'NUL' : '/dev/null';
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'maintenance.auto=false', '-c', 'gc.auto=0', '-c', 'core.autocrlf=false', '-c', 'user.name=Dev', '-c', 'user.email=1+dev@users.noreply.github.com', ...a], {
    cwd,
    env: { ...process.env, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' },
    encoding: 'utf8',
    windowsHide: true,
  });

function folder(t: TestContext) {
  const root = fs.realpathSync.native(tmpDir('ff-gaps-', t));
  return root;
}

/** A pushed checkout, as a sandbox has it, with the game's kind of .gitignore. */
function checkout(root: string, id = 'slot1') {
  const remote = path.join(root, `${id}.git`);
  const dir = path.join(root, 'sandboxes', id);
  fs.mkdirSync(dir, { recursive: true });
  git(root, 'init', '-q', '--bare', '-b', 'master', remote);
  git(dir, 'init', '-q', '-b', 'master');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'Library/\nTemp/\nBuilds/\n*.csproj\nnotes.local\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'first');
  git(dir, 'remote', 'add', 'origin', remote);
  git(dir, 'push', '-q', '-u', 'origin', 'master');
  return dir;
}

interface Sent {
  type: string;
  id?: string;
  ok?: boolean;
  text?: string;
  error?: string;
  list?: { id: string; kept?: string }[];
}
interface Inner {
  rootPeers: { view: () => PeerView | undefined };
  rootShared(): boolean;
  sweepCtx(): { closed: string[] } | undefined;
  strangers: Set<string>;
  writeSharedRootFacts(): void;
  onMessage(m: unknown): void;
  send(m: Sent): void;
  out(m: Sent): void;
  pool: Record<string, unknown>;
  light: Record<string, unknown>;
  cfg: { sharedRoot?: boolean };
  procs(): Promise<{ pid: number; ppid: number; cmd: string }[]>;
  freshProcs?: unknown;
  procPlaces(): Promise<{ pid: number; cwd?: string; exe?: string }[] | undefined>;
  noteWorkers(): void;
  gameOwner(): boolean;
  slotStranger(root: string, id?: string): boolean;
  endableBuilds(pids: number[], env: Map<number, object>, platform: string): Set<number>;
  staleCtx: { at: string; open: string[]; closed: string[] };
  cleanupGuard(): CleanupGuard;
  cleanupFacts(): CleanupFacts;
  pauseStop: { d: { liveSessions(): string[] } };
  hostSessions: Map<string, unknown>;
  entries: Map<string, unknown>;
  welcomed: boolean;
  portalSessions: Set<string>;
  removedHere: Set<string>;
  hostsRoot: string;
  hosted: boolean;
  workersOf: { look(): Promise<void>; kept(id: string): string | undefined; ran(id: string, session: string, starting?: boolean): string | undefined; alone<T>(id: string, op: () => Promise<T>): Promise<T>; startRefusal(id: string, session: string): string | undefined; made(dir: string): void; left(id: string): Promise<string[]> };
  hostStranger(id: string): string | undefined;
  cloneStranger(clone: string): string | undefined;
  partKnown: Set<string>;
  unknownWork(sandbox: string | undefined, session?: string): string | undefined;
  sandboxActivity(id: string): { busy: boolean };
  reportSandboxes(): void;
  workerTempsKept: () => boolean;
}

/** A real daemon with one sandbox at `dir`, told by its portal of KNOWN; what its pool is asked to do is only written down. */
function daemon(t: TestContext, root: string, dir: string) {
  const app = path.join(root, 'daemon');
  fs.mkdirSync(app, { recursive: true });
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11563-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude' } as never, undefined, undefined, undefined, undefined, true as never);
  t.after(() => d.shutdown());
  const i = d as unknown as Inner;
  const did: string[] = [];
  const sent: Sent[] = [];
  i.procs = async () => [];
  i.freshProcs = undefined;
  i.procPlaces = async () => [];
  i.pool.list = () => [{ id: 'slot1', path: dir, status: 'ready', unity: { state: 'stopped' } }];
  i.pool.remove = async () => (did.push('remove'), 'removed');
  i.pool.switch = async () => (did.push('switch'), { from: 'a', to: 'b' });
  i.pool.saveWork = async () => (did.push('save'), {});
  i.pool.release = () => (did.push('release'), 'released');
  i.pool.unity = async (_: string, action: string) => (did.push(`unity ${action}`), 'done');
  i.send = (m) => void sent.push(m);
  i.out = (m) => void sent.push(m);
  i.portalSessions = new Set([KNOWN]);
  i.welcomed = true;
  const ask = async (m: Record<string, unknown>) => {
    const from = sent.length;
    i.onMessage({ id: 'q', sandbox: 'slot1', ...m });
    for (let n = 0; n < 1500; n++) {
      const r = sent.slice(from).find((s) => s.id === 'q');
      if (r) return r;
      await new Promise((r) => setTimeout(r, 10));
    }
    throw new Error(`no answer to ${JSON.stringify(m)}`);
  };
  return { i, did, sent, ask };
}

/** An agent host of `id` in the sandbox that this daemon could not take over: its folder says a live pid. */
function strayHost(i: Inner, id: string) {
  const dir = path.join(i.hostsRoot, id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'host.json'), JSON.stringify({ hostProtocol: 0, pid: process.pid, startedAt: new Date().toISOString() }));
  fs.writeFileSync(path.join(dir, 'place.json'), JSON.stringify({ sandbox: 'slot1' }));
}

test('w11563 case 1: a worker removed, restored and moved to another portal is not stopped: the daemon forgets the removal when the portal has it again', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  const welcome = (sessions: string[], more: object = {}) =>
    i.onMessage({ type: 'welcome', machineId: 'box', maxSessions: 1, sessions: sessions.map((id) => ({ id, lastSeq: 0 })), ...more });
  welcome([KNOWN], { removed: [OTHER] });
  assert.equal(i.hostStranger(OTHER), undefined, 'the control: a removed worker is this portal\'s to end');
  welcome([KNOWN, OTHER]);
  welcome([KNOWN]);
  assert.match(i.hostStranger(OTHER) ?? '', /./, 'moved after it was restored: not this portal\'s any more');
  welcome([KNOWN], { removed: [OTHER] });
  welcome([KNOWN], { partKnown: [OTHER] });
  welcome([KNOWN]);
  assert.match(i.hostStranger(OTHER) ?? '', /./, 'the same for one whose requests are partly in another portal');
});

test('w11563 case 1: the portal does not name a restored worker as removed, not even after it left again', () => {
  const m = { id: 'box', sessionIds: [KNOWN], sandboxes: [], removedSessions: [OTHER, 'a04b9811'] } as unknown as Machine;
  const sessions = new Map<string, unknown>([[KNOWN, { id: KNOWN, machineId: 'box', machineSandbox: 'slot1' }], [OTHER, { id: OTHER }]]);
  let split: ((s: { id: string }) => boolean) | undefined;
  const store = { machines: new Map([['box', m]]), sessions, putMachine: () => undefined, lastSeq: () => 0, lastSeqNow: () => 0, work: new Map(), get split() { return split; } };
  const mgr = Object.assign(Object.create(MachineManager.prototype) as object, {
    store, liveRemoteIds: new Set(), sentResumable: new Map(), resumableNow: () => ({ ids: [], wakes: {}, owners: {}, mayReturn: [], saidDone: [], ffuQueued: [], key: '' }),
  }) as unknown as { welcomeOf(m: Machine): { removed?: string[] } };
  assert.deepEqual(mgr.welcomeOf(m).removed, ['a04b9811']);
  sessions.delete(OTHER);
  assert.deepEqual(mgr.welcomeOf(m).removed, ['a04b9811'], 'it moved: only the one that was really removed is named');
  split = (s) => s.id === 'a04b9811';
  assert.equal(mgr.welcomeOf(m).removed, undefined, 'nor one that has requests in the other portal');
});

test('w11563 case 2: a sandbox where an unknown worker\'s program runs that the daemon could not take over is not deleted, released or switched', async (t) => {
  const root = folder(t);
  const { i, did, ask } = daemon(t, root, checkout(root));
  writeWorkers(path.join(root, 'sandboxes', 'slot1'), [KNOWN]);
  strayHost(i, OTHER);
  for (const m of [{ type: 'sandbox', op: 'delete' }, { type: 'sandbox', op: 'release' }, { type: 'switch', branch: 'b' }, { type: 'save_work', branch: 'b', message: 'm' }, { type: 'unity', action: 'stop', force: true }]) {
    const r = await ask(m);
    assert.equal(r.ok, false, JSON.stringify(m));
    assert.match(r.text ?? r.error ?? '', new RegExp(`${OTHER}.*pid ${process.pid}`), JSON.stringify(m));
  }
  assert.deepEqual(did, []);
  fs.rmSync(path.join(i.hostsRoot, OTHER), { recursive: true });
  assert.equal((await ask({ type: 'sandbox', op: 'delete' })).ok, true, 'the control: with nobody there it goes');
  assert.deepEqual(did, ['remove']);
});

function turn(over: Partial<BenchTurnDeps>) {
  const did: string[] = [];
  const said: string[] = [];
  const bench = new BenchTurn({
    holder: () => ({ ticket: 't1', session: KNOWN, sandbox: 'slot9', what: 'a timed run', until: Date.now() + 600_000, ownerPid: 1 }) as never,
    editors: () => [{ id: 'slot1', running: true, pid: 11 }],
    closed: () => [],
    players: () => [{ pid: 12, session: OTHER, sandbox: 'slot1' }],
    procs: async () => [11, 12, 13].map((pid) => ({ pid, ppid: 2, cmd: 'x' })) as never,
    closeEditor: async (id) => (did.push(`editor ${id}`), { closed: true, text: 'closed' }),
    reopenEditor: async () => '',
    closePlayer: async (pid) => (did.push(`player ${pid}`), 'asked'),
    builds: () => [{ pid: 13, sandbox: 'slot1', session: OTHER }],
    stopBuild: async (pid) => (did.push(`build ${pid}`), 'stopped'),
    writeClosed: () => undefined,
    log: (l) => void said.push(l),
    now: () => Date.now(),
    ...over,
  });
  return { bench, did, said };
}

test('w11563 case 3: a bench turn leaves the test run, the editor and the player of an unknown worker running, and says so once', async () => {
  const control = turn({});
  await control.bench.tick();
  assert.deepEqual(control.did.sort(), ['build 13', 'editor slot1', 'player 12'], 'the control: known workers\' programs are stopped');
  const { bench, did, said } = turn({ unknownWork: () => 'not known here' });
  await bench.tick();
  await bench.tick();
  assert.deepEqual(did, []);
  assert.equal(said.filter((l) => /batch Unity pid 13 .*left running: not known here/.test(l)).length, 1);
});

test('w11563 case 3: the build reaper ends no build of an unknown worker, asked by a bench turn or by its own rounds', async () => {
  const project = path.resolve('/sandboxes/slot1');
  const killed: number[] = [];
  const cmd = `/Applications/Unity/Hub/Editor/6000.0.1f1/Unity.app/Contents/MacOS/Unity -batchmode -projectPath ${project} -runTests`;
  const deps: ReaperDeps = {
    platform: 'darwin',
    procs: async () => [{ pid: 13, ppid: 1, cmd }].filter((p) => !killed.includes(p.pid)) as never,
    inspect: async (pids) => pids.map((pid) => ({ pid, startedAt: 1_000, cpuMs: 0 })) as never,
    places: () => [{ id: 'slot1', path: project }] as never,
    mtime: () => undefined,
    kill: (pid) => void killed.push(pid),
    exists: () => false,
    remove: () => undefined,
    sleep: async () => undefined,
    now: () => clock,
    cpuIdle: () => ({ idleMs: 8 * clock, cores: 8 }),
    log: () => undefined,
    onEvent: () => undefined,
  };
  let clock = 10 * 3600_000;
  const rounds = async (r: UnityReaper) => {
    for (let n = 0; n < 6; n++, clock += 3600_000) await r.look();
  };
  const r = new UnityReaper(deps);
  r.unknownWork = () => 'not known here';
  await rounds(r);
  assert.match(await r.endBatch(13, 'a turn'), /left running: not known here/);
  assert.deepEqual(killed, []);
  await rounds(new UnityReaper(deps));
  assert.deepEqual(killed, [13], 'the control: without the check the same build is ended');
});

test('w11563 case 3: whose a program is: by the session that started it, else by who was in its sandbox', (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  assert.equal(i.unknownWork('slot1', KNOWN), undefined);
  assert.match(i.unknownWork('slot1', OTHER) ?? '', /./);
  assert.match(i.unknownWork('slot1') ?? '', /nobody has a record of/);
  assert.match(i.unknownWork(undefined) ?? '', /nobody recorded/);
  writeWorkers(dir, [KNOWN]);
  assert.equal(i.unknownWork('slot1'), undefined);
  assert.equal(i.sandboxActivity('slot1').busy, false);
  writeWorkers(dir, [OTHER, KNOWN]);
  assert.match(i.unknownWork('slot1') ?? '', new RegExp(OTHER));
  assert.equal(i.sandboxActivity('slot1').busy, true, 'its editor is not closed as idle');
});

test('w11563 case 4: a sandbox an unknown worker stopped in is not free while it holds an untracked, hidden or unpushed file, and nothing there is switched, saved or deleted', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, did, sent, ask } = daemon(t, root, dir);
  writeWorkers(dir, [OTHER]);
  const cases: [string, () => void, RegExp][] = [
    ['untracked', () => fs.writeFileSync(path.join(dir, 'Notes.md'), 'x'), /Notes\.md/],
    ['edited, and hidden from git', () => (git(dir, 'update-index', '--skip-worktree', '.gitignore'), fs.appendFileSync(path.join(dir, '.gitignore'), '# mine\n')), /\.gitignore/],
    ['a commit on no branch', () => (git(dir, 'checkout', '-q', '--detach'), git(dir, 'commit', '-q', '--allow-empty', '-m', 'mine')), /on no branch/],
  ];
  for (const [what, make, names] of cases) {
    make();
    for (const m of [{ type: 'switch', branch: 'b' }, { type: 'save_work', branch: 'b', message: 'm' }, { type: 'sandbox', op: 'delete' }]) {
      const r = await ask(m);
      assert.equal(r.ok, false, `${what}: ${JSON.stringify(m)}`);
      assert.match(r.error ?? r.text ?? '', names, what);
    }
    assert.match(i.workersOf.startRefusal('slot1', KNOWN) ?? '', names, what);
    assert.equal(i.workersOf.startRefusal('slot1', OTHER), undefined, 'the worker itself may come back');
    i.reportSandboxes();
    const kept = sent.filter((s) => s.type === 'sandboxes').at(-1)!.list!.find((s) => s.id === 'slot1')!.kept;
    assert.match(kept ?? '', names, what);
    assert.match(lingeringLine({ kept }), /not free/);
    assert.match((await i.workersOf.left('slot1')).join(', '), names, what);
    git(dir, 'checkout', '-q', '-f', 'master');
    git(dir, 'update-index', '--no-skip-worktree', '.gitignore');
    git(dir, 'checkout', '-q', '--', '.');
    git(dir, 'clean', '-q', '-fdx');
  }
  assert.deepEqual(did, []);
  assert.equal((await ask({ type: 'switch', branch: 'b' })).ok, true, 'the control: nothing unsaved, so it is free');
  assert.equal(i.workersOf.kept('slot1'), undefined);
  assert.deepEqual(did, ['switch']);
});

test('w11563 case 4: what Unity makes again is no one\'s work; a data file saved at the top of its folders is', async (t) => {
  const dir = checkout(folder(t));
  fs.mkdirSync(path.join(dir, 'Library', 'Bee'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Library', 'Bee', 'cache.json'), '{}');
  fs.writeFileSync(path.join(dir, 'Game.csproj'), 'x');
  git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  assert.deepEqual(await onlyIn(dir), []);
  fs.writeFileSync(path.join(dir, 'Library', 'my-save.zip'), 'x');
  assert.deepEqual(await onlyIn(dir), ['Library/my-save.zip']);
  assert.deepEqual(await unsavedIn(dir), [], 'a start leaves it where it is');
  const broken = async () => ({ code: 128, stdout: '', stderr: 'no' });
  assert.match((await unsavedIn(dir, broken)).join(), /git could not say/);
  assert.match((await onlyIn(dir, broken)).join(), /ignored files git could not list/);
});

test('w11563 case 4: a delete also keeps commits on no remote and stashes; a switch does not need to', async (t) => {
  const dir = checkout(folder(t));
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'mine');
  fs.appendFileSync(path.join(dir, '.gitignore'), 'x\n');
  git(dir, 'stash', '-q');
  assert.deepEqual(await unsavedIn(dir), []);
  const gone = (await onlyIn(dir)).join();
  assert.match(gone, /on no remote/);
  assert.match(gone, /stash/);
});

test('w11563 case 4: the note of who was there outlives the next worker while something is unsaved, and a sandbox nobody has a record of counts as unknown', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, ask } = daemon(t, root, dir);
  fs.writeFileSync(path.join(dir, 'Notes.md'), 'x');
  assert.match(i.workersOf.kept('slot1') ?? '', /not been looked at yet/);
  i.workersOf.ran('slot1', KNOWN);
  assert.deepEqual(workersNoted(dir)?.sort(), [KNOWN, 'unrecorded']);
  assert.match((await ask({ type: 'switch', branch: 'b' })).error ?? '', /Notes\.md/);
  await i.workersOf.look();
  fs.rmSync(path.join(dir, 'Notes.md'));
  assert.equal((await ask({ type: 'switch', branch: 'b' })).ok, true);
  i.workersOf.ran('slot1', 'b27e1b00');
  i.portalSessions.add('b27e1b00');
  assert.equal(i.workersOf.kept('slot1'), undefined);
});

test('w11563: a worker another daemon here runs is seen by its note, and nothing of its sandbox is taken; two daemons\' notes never replace each other', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, did, ask } = daemon(t, root, dir);
  const hosts = path.join(root, 'other', 'hosts', OTHER);
  fs.mkdirSync(hosts, { recursive: true });
  const refused = async (what: string, names: RegExp) => {
    for (const m of [{ type: 'sandbox', op: 'delete' }, { type: 'sandbox', op: 'release' }, { type: 'switch', branch: 'b' }, { type: 'unity', action: 'stop', force: true }]) {
      const r = await ask(m);
      assert.match(r.ok === false ? (r.text ?? r.error ?? '') : 'done', names, `${what}: ${JSON.stringify(m)}`);
    }
    assert.match(i.workersOf.startRefusal('slot1', KNOWN) ?? '', names, `${what}: nor may one that was there before come back`);
  };
  writeWorkers(dir, [KNOWN]);
  writeWorkers(dir, [OTHER], { host: hosts, at: Date.now() });
  await refused('noted a moment ago', new RegExp(`${OTHER}.*runs there`));
  fs.writeFileSync(path.join(hosts, 'host.json'), JSON.stringify({ pid: process.pid }));
  writeWorkers(dir, [OTHER], { host: hosts, at: 0 });
  await refused('its host runs', new RegExp(`${OTHER}.*runs there`));
  i.workersOf.ran('slot1', KNOWN);
  assert.deepEqual(workersNoted(dir)?.sort(), [KNOWN, OTHER].sort());
  fs.rmSync(path.join(hosts, 'host.json'));
  i.procs = async () => [{ pid: 7, ppid: 1, cmd: `/bin/sh ${path.join(dir, 'run.sh')}` }];
  assert.match((await ask({ type: 'switch', branch: 'b' })).error ?? '', /still runs \(pid 7\)/);
  i.procs = async () => Promise.reject(new Error('ps failed'));
  assert.match((await ask({ type: 'switch', branch: 'b' })).error ?? '', /ps failed/);
  assert.deepEqual(did, []);
  i.procs = async () => [{ pid: 7, ppid: 1, cmd: `/bin/sh ${dir}0/run.sh` }];
  for (const w of [KNOWN, OTHER]) fs.utimesSync(path.join(root, 'sandboxes', '.ff-workers', 'slot1', `${w}.json`), new Date(0), new Date(0));
  assert.equal((await ask({ type: 'switch', branch: 'b' })).ok, true, 'the control: it stopped and left nothing');
  assert.deepEqual(workersNoted(dir), [KNOWN], 'and is forgotten');
});

test('w11563: notes that cannot be read keep the sandbox', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, ask } = daemon(t, root, dir);
  writeWorkers(dir, [KNOWN]);
  const notes = path.join(root, 'sandboxes', '.ff-workers', 'slot1');
  fs.rmSync(notes, { recursive: true });
  fs.writeFileSync(notes, 'x');
  fs.writeFileSync(path.join(dir, 'Notes.md'), 'x');
  assert.deepEqual(workersNoted(dir), ['unrecorded']);
  assert.match((await ask({ type: 'sandbox', op: 'delete' })).text ?? '', /Notes\.md/);
  assert.match(i.workersOf.kept('slot1') ?? '', /Notes\.md/);
});

test('w11563: while another daemon changes a sandbox no worker starts there and nothing else changes it; a dead one\'s claim is taken over', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, did, ask } = daemon(t, root, dir);
  writeWorkers(dir, [KNOWN]);
  const claim = path.join(root, 'sandboxes', '.ff-workers', 'slot1.claim');
  fs.writeFileSync(claim, String(process.ppid));
  assert.match(i.workersOf.startRefusal('slot1', KNOWN) ?? '', /another FF Factory daemon/);
  assert.match(i.workersOf.ran('slot1', KNOWN) ?? '', /another FF Factory daemon/);
  assert.match((await ask({ type: 'sandbox', op: 'delete' })).text ?? '', /another FF Factory daemon/);
  assert.deepEqual(did, []);
  fs.writeFileSync(claim, '2147483646');
  assert.equal((await ask({ type: 'sandbox', op: 'delete' })).ok, true);
  assert.equal(fs.existsSync(claim), false);
});

test('w11563: a start looks at the sandbox before anything records the new worker there: with a file nobody can explain it is refused', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, sent } = daemon(t, root, dir);
  fs.writeFileSync(path.join(dir, 'Notes.md'), 'x');
  const start = async () => {
    const from = sent.length;
    i.onMessage({ type: 'send', info: { id: KNOWN, status: 'stopped', lastActivityAt: new Date().toISOString() }, spec: { cwd: dir, sandbox: 'slot1', env: {} }, text: 'hi', from: 'x', uuid: 'u', lastSeq: 0 });
    for (let n = 0; n < 1500; n++) {
      const why = sent.slice(from).find((s) => s.type === 'failed')?.error;
      if (why || workersNoted(dir)?.includes(KNOWN)) return why;
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  assert.match((await start()) ?? '', /Notes\.md/);
  assert.equal(workersNoted(dir)?.includes(KNOWN) ?? false, false);
  fs.rmSync(path.join(dir, 'Notes.md'));
  await start();
  assert.deepEqual(workersNoted(dir), [KNOWN], 'the control: with nothing unsaved it starts');
});

test('w11563: no clean-up deletes in a sandbox an unknown worker may have work in, and a request number of this portal ends nothing where another portal\'s workers are', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  const out = path.join(dir, 'Builds', 'w100-player');
  writeWorkers(dir, [KNOWN]);
  const free = { ...i.cleanupGuard(), keep: [] };
  assert.equal(neverDelete(out, free), undefined, 'the control');
  assert.equal(judgeSandbox('slot1', i.cleanupFacts()).verdict, 'delete', 'the control');
  writeWorkers(dir, [OTHER]);
  assert.match(neverDelete(out, { ...i.cleanupGuard(), keep: [] }) ?? '', new RegExp(OTHER));
  assert.match(neverDelete(path.dirname(dir), { ...i.cleanupGuard(), keep: [] }) ?? '', new RegExp(OTHER));
  assert.equal(judgeSandbox('slot1', i.cleanupFacts()).verdict, 'keep');
  i.staleCtx = { at: new Date().toISOString(), open: [], closed: ['w100'] };
  assert.deepEqual(i.cleanupFacts().closed, ['w100']);
  i.cfg.sharedRoot = true;
  assert.deepEqual(i.cleanupFacts().closed, []);
});

test('w11563: a delete of a light folder an unknown worker was in is never forced, and gives up or packs nothing', async (t) => {
  const root = folder(t);
  const { i, ask } = daemon(t, root, checkout(root));
  const at = path.join(root, 'agent-work', 'agent1');
  fs.mkdirSync(at, { recursive: true });
  const asked: Record<string, unknown>[] = [];
  i.light.list = () => [{ id: 'agent1', path: at }];
  i.light.remove = async (_: string, { busy, listOnly, ...o }: Record<string, unknown>) => (asked.push(o), 'gone');
  i.workerTempsKept = () => false;
  const every = { type: 'sandbox', op: 'delete', sandbox: 'agent1', force: true, over: 'warn', placed: 'on', saved: 'm', savedLoose: [{}], loose: 'on', looseFor: KNOWN };
  writeWorkers(at, [KNOWN]);
  await ask(every);
  assert.equal(asked[0].force, true, 'the control');
  assert.equal(asked[0].placed, 'on');
  assert.ok(asked[0].saved && asked[0].savedLoose && asked[0].loose);
  writeWorkers(at, [OTHER]);
  await ask(every);
  await ask({ ...every, retire: true });
  assert.deepEqual(asked.slice(1), [{ over: 'warn', placed: 'warn' }, { retire: true, placed: 'warn' }]);
  writeWorkers(at, [OTHER], { at: Date.now() });
  assert.match((await ask(every)).text ?? '', /runs there/);
  assert.equal(asked.length, 3);
  const bare = path.join(root, 'agent-work', 'agent2');
  fs.mkdirSync(bare);
  i.light.list = () => [{ id: 'agent2', path: bare }];
  i.light.pathOf = () => bare;
  i.cfg.sharedRoot = true;
  await ask({ ...every, sandbox: 'agent2' });
  assert.deepEqual(asked[3], { over: 'warn', placed: 'warn' }, 'nobody is noted there, so it may be the other portal\'s');
});

test('w11563: a pause ends this portal\'s workers here, not one it does not know', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  i.hostSessions.set(KNOWN, { live: true });
  i.hostSessions.set(OTHER, { live: true });
  t.after(() => i.hostSessions.clear());
  assert.deepEqual(i.pauseStop.d.liveSessions(), [KNOWN]);
});

test('w11563: a git checkout inside Unity\'s own folders is someone\'s work', async (t) => {
  const dir = checkout(folder(t));
  fs.mkdirSync(path.join(dir, 'Temp', 'clone'), { recursive: true });
  git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  assert.deepEqual(await onlyIn(dir), []);
  git(path.join(dir, 'Temp', 'clone'), 'init', '-q');
  assert.deepEqual(await onlyIn(dir), ['Temp/clone/ (a git checkout)']);
});

test('w11545: ignored files an unknown worker left do not keep a sandbox from the next worker; they stay there, and a delete still keeps them', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, did, sent, ask } = daemon(t, root, dir);
  writeWorkers(dir, [OTHER]);
  fs.utimesSync(path.join(root, 'sandboxes', '.ff-workers', 'slot1', `${OTHER}.json`), new Date(0), new Date(0));
  fs.writeFileSync(path.join(dir, 'notes.local'), 'x');
  fs.mkdirSync(path.join(dir, 'Builds'));
  fs.writeFileSync(path.join(dir, 'Builds', 'game.bin'), 'x');
  await i.workersOf.look();
  assert.equal(i.workersOf.startRefusal('slot1', KNOWN), undefined);
  i.reportSandboxes();
  assert.equal(sent.filter((s) => s.type === 'sandboxes').at(-1)!.list!.find((s) => s.id === 'slot1')!.kept, undefined);
  assert.equal((await ask({ type: 'switch', branch: 'b' })).ok, true);
  for (const force of [false, true]) assert.match((await ask({ type: 'sandbox', op: 'delete', force })).text ?? '', new RegExp(`${OTHER}.*(notes\\.local|Builds)`));
  assert.deepEqual(did, ['switch']);
  assert.ok(fs.existsSync(path.join(dir, 'notes.local')) && fs.existsSync(path.join(dir, 'Builds', 'game.bin')));
});

test('w11545: a lock file a crashed editor left does not keep a sandbox; an editor that has or may have the project open does', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, ask } = daemon(t, root, dir);
  writeWorkers(dir, [OTHER]);
  fs.mkdirSync(path.join(dir, 'Temp'));
  fs.writeFileSync(path.join(dir, 'Temp', 'UnityLockfile'), '');
  const unity = '/Applications/Unity/Hub/Editor/6000.3.2f1/Unity.app/Contents/MacOS/Unity';
  const shell = { pid: 11, ppid: 1, cmd: '/bin/zsh' };
  const kept = async (why: RegExp, what: string) => assert.match((await ask({ type: 'switch', branch: 'b' })).error ?? '', why, what);
  await kept(/could not be read/, 'an empty list of programs says nothing');
  i.procs = async () => [shell, { pid: 12, ppid: 1, cmd: `${unity} -projectPath ${dir}` }];
  await kept(/pid 12/, 'an editor on this project');
  i.procs = async () => [shell, { pid: 13, ppid: 1, cmd: unity }];
  await kept(/names no project \(pid 13\)/, 'an editor on no named project');
  i.procs = async () => [shell, { pid: 14, ppid: 1, cmd: '' }];
  i.procPlaces = async () => [{ pid: 14, exe: 'C:\\Unity\\Editor\\Unity.exe' }];
  await kept(/pid 14/, 'an editor whose command line cannot be read');
  i.procPlaces = async () => undefined;
  await kept(/could not be read/, 'places that cannot be read');
  i.procPlaces = async () => [];
  i.procs = async () => [shell, { pid: 15, ppid: 1, cmd: `${unity} -projectPath /somewhere/else` }];
  assert.equal((await ask({ type: 'switch', branch: 'b' })).ok, true, 'only another project\'s editor runs');
});

test('w11563: a submodule with files in it, and a file git was told not to look at, count as unsaved', async (t) => {
  const dir = checkout(folder(t));
  git(dir, 'update-index', '--add', '--cacheinfo', `160000,${git(dir, 'rev-parse', 'HEAD').trim()},sub`);
  git(dir, 'commit', '-q', '-m', 'sub');
  fs.mkdirSync(path.join(dir, 'sub'));
  assert.deepEqual(await unsavedIn(dir), [], 'the control: an empty one');
  fs.writeFileSync(path.join(dir, 'sub', 'work.txt'), 'x');
  git(dir, 'update-index', '--skip-worktree', '.gitignore');
  assert.deepEqual((await unsavedIn(dir)).sort(), ['.gitignore (git ignores changes to it)', 'sub (a submodule)']);
});

test('w11563: a worker that was in a sandbox before may not come back over what an unknown worker left there since; the one that was there last may', (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  fs.writeFileSync(path.join(dir, 'Notes.md'), 'x');
  writeWorkers(dir, [KNOWN], { at: 1000 });
  assert.equal(i.workersOf.startRefusal('slot1', KNOWN), undefined);
  writeWorkers(dir, [OTHER], { at: 2000 });
  assert.match(i.workersOf.startRefusal('slot1', KNOWN) ?? '', new RegExp(OTHER));
  writeWorkers(dir, [KNOWN], { at: 3000 });
  assert.equal(i.workersOf.startRefusal('slot1', KNOWN), undefined);
});

test('w11563: once only an unknown worker\'s commits or stashes are left, others may work there, and a delete still keeps them', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, did, ask } = daemon(t, root, dir);
  writeWorkers(dir, [OTHER]);
  fs.utimesSync(path.join(root, 'sandboxes', '.ff-workers', 'slot1', `${OTHER}.json`), new Date(0), new Date(0));
  fs.appendFileSync(path.join(dir, '.gitignore'), 'x\n');
  git(dir, 'stash', '-q');
  await i.workersOf.look();
  i.workersOf.ran('slot1', KNOWN);
  fs.writeFileSync(path.join(dir, 'Mine.md'), 'x');
  assert.equal(i.workersOf.startRefusal('slot1', KNOWN), undefined);
  assert.equal((await ask({ type: 'switch', branch: 'b' })).ok, true, 'its own files are its own to switch with');
  fs.rmSync(path.join(dir, 'Mine.md'));
  assert.match((await ask({ type: 'sandbox', op: 'delete' })).text ?? '', new RegExp(`${OTHER}.*stash`));
  assert.deepEqual(did, ['switch']);
  i.workersOf.ran('slot1', OTHER);
  assert.match(i.unknownWork('slot1') ?? '', new RegExp(OTHER), 'it came back: its files count again');
});

test('w11563: every sandbox is noted while this portal is alone on the computer, with whom the daemon remembers', (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  i.gameOwner = () => true;
  fs.writeFileSync(path.join(root, 'daemon', 'move-rescue-placements.json'), JSON.stringify({ [KNOWN]: { slot1: 1_700_000_000 } }));
  i.noteWorkers();
  assert.deepEqual(workersNoted(dir), [KNOWN]);
  i.cfg.sharedRoot = true;
  assert.equal(i.unknownWork('slot1'), undefined, 'so when another portal\'s workers come, it is still known who was there');
});

test('w11563: a program that runs in the sandbox without naming it keeps it, and so does a list of programs that cannot be read', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i, did, ask } = daemon(t, root, dir);
  writeWorkers(dir, [OTHER]);
  for (const at of [{ cwd: path.join(dir, 'Assets') }, { exe: path.join(dir, 'Builds', 'game') }]) {
    i.procPlaces = async () => [{ pid: 7, ...at }];
    assert.match((await ask({ type: 'sandbox', op: 'delete' })).text ?? '', /still runs \(pid 7\)/);
  }
  i.procPlaces = async () => undefined;
  assert.match((await ask({ type: 'sandbox', op: 'delete' })).text ?? '', /could not be read/);
  assert.deepEqual(did, []);
  i.procPlaces = async () => [{ pid: 7, cwd: `${dir}0` }];
  assert.equal((await ask({ type: 'sandbox', op: 'delete' })).ok, true, 'the control');
});

test('w11563: a start whose note cannot be written is refused: another daemon could take the sandbox under it', (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  assert.equal(i.workersOf.ran('slot1', KNOWN), undefined, 'the control');
  fs.rmSync(path.join(root, 'sandboxes', '.ff-workers'), { recursive: true });
  fs.writeFileSync(path.join(root, 'sandboxes', '.ff-workers'), 'x');
  assert.match(i.workersOf.ran('slot1', KNOWN) ?? '', /could not be noted/);
});

test('w11563: no worker starts in a light folder that holds something of an unknown worker', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  const at = path.join(root, 'agent-work', 'agent1');
  fs.mkdirSync(at, { recursive: true });
  i.light.list = () => [{ id: 'agent1', path: at }];
  writeWorkers(at, [OTHER]);
  assert.equal(i.workersOf.startRefusal('agent1', KNOWN), undefined, 'the control: it is empty');
  fs.writeFileSync(path.join(at, 'x'), 'x');
  assert.match(i.workersOf.startRefusal('agent1', KNOWN) ?? '', new RegExp(OTHER));
  fs.rmSync(path.join(at, 'x'));
  i.workersOf.ran('agent1', KNOWN);
  assert.deepEqual(workersNoted(at), [KNOWN], 'and what comes after is the new worker\'s');
});

test('w11563: a worker removed here that has requests in the other portal is not this portal\'s to end afterwards', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  i.portalSessions = new Set([KNOWN, OTHER, 'a04b9811']);
  i.onMessage({ type: 'remove', sessionId: KNOWN });
  assert.equal(i.hostStranger(KNOWN), undefined, 'the control');
  i.onMessage({ type: 'remove', sessionId: OTHER, split: true });
  assert.match(i.hostStranger(OTHER) ?? '', /./);
  i.onMessage({ type: 'welcome', machineId: 'box', maxSessions: 1, sessions: [], partKnown: ['a04b9811'] });
  i.onMessage({ type: 'remove', sessionId: 'a04b9811' });
  assert.match(i.hostStranger('a04b9811') ?? '', /./);
});

test('w11563: a build that fills the disk is ended only when a worker of this portal started it', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  const env = new Map([[1, { session: KNOWN, root }], [2, { session: OTHER, root }]]);
  assert.deepEqual([...i.endableBuilds([1, 2, 3], env, process.platform)], [1]);
});

test('w11563: an ffu slot is an unknown worker\'s by its holder; a slot list that cannot be read is nobody\'s to give away', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  assert.equal(i.slotStranger(root), false);
  assert.deepEqual(readSlotsOrNone(root), { slots: [] });
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ slots: [{ id: 'slot1', holder: KNOWN }, { id: 'slot2', holder: OTHER }, { id: 'slot3' }] }));
  assert.deepEqual([i.slotStranger(root), i.slotStranger(root, 'slot1'), i.slotStranger(root, 'slot2'), i.slotStranger(root, 'slot3')], [true, false, true, false]);
  fs.writeFileSync(file, '{"slots": [{"id": "sl');
  assert.equal(i.slotStranger(root), true);
  assert.throws(() => readSlotsOrNone(root), /could not be read/);
});

test('w11563: of two daemons that start a worker in one sandbox at the same moment, the later one sees the other\'s note and does not start', (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  writeWorkers(dir, []);
  assert.equal(i.workersOf.startRefusal('slot1', KNOWN), undefined);
  writeWorkers(dir, [OTHER], { at: Date.now() });
  assert.match(i.workersOf.ran('slot1', KNOWN) ?? '', new RegExp(`${OTHER}.*runs there`));
});

test('w11563: a sandbox found clean is looked at again once its unknown worker was back', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  fs.writeFileSync(path.join(dir, 'new.cs'), 'x');
  writeWorkers(dir, [OTHER], { at: Date.now() - 60 * 60_000 });
  await i.workersOf.look();
  assert.match(i.workersOf.kept('slot1') ?? '', /new\.cs/, 'the control: the last look stands');
  writeWorkers(dir, [OTHER], { at: Date.now() - 6 * 60_000 });
  (i.workersOf as unknown as { looks: Map<string, { at: number }> }).looks.get('slot1')!.at = Date.now() - 30 * 60_000;
  assert.match(i.workersOf.kept('slot1') ?? '', /has not been looked at yet/);
});

test('w11563: the pool\'s own work on a sandbox holds its claim, and does not begin where an unknown worker runs', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  const alone = (i.pool.o as { alone<T>(id: string, op: () => Promise<T>): Promise<T> }).alone;
  const claim = path.join(root, 'sandboxes', '.ff-workers', 'slot1.claim');
  writeWorkers(dir, [KNOWN]);
  assert.equal(await alone('slot1', async () => fs.existsSync(claim)), true);
  assert.equal(fs.existsSync(claim), false);
  writeWorkers(dir, [OTHER], { at: Date.now() });
  await assert.rejects(alone('slot1', async () => assert.fail('it ran')), /runs there/);
});

test('w11563: ff-leftovers keeps the build output of an unknown worker: its ffu slot, a kept sandbox\'s release output and paired clone', async (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  const sb = path.join(root, 'sandboxes', 'slot1');
  const slot = path.join(root, 'ffu-sandboxes', 'slot2');
  const build = path.join(sb, 'cicd', 'builds', 'b1');
  const clone = `${sb}_clone_0`;
  const incremental = path.join(slot, 'target', 'debug', 'incremental');
  const extra = path.join(slot, 'target-mine');
  for (const d of [build, incremental, extra, path.join(clone, 'Library')]) fs.mkdirSync(d, { recursive: true });
  for (const d of ['target', 'target-mine']) fs.writeFileSync(path.join(slot, d, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n');
  fs.writeFileSync(path.join(incremental, 'query-cache.bin'), 'x'); // an empty one is no candidate (w11372)
  fs.writeFileSync(path.join(clone, '.clone'), '');
  const later = Date.now() + 60 * 86_400_000;
  const facts = { ...i.cleanupFacts(), at: new Date(later).toISOString(), connected: true, owners: {}, root };
  const ctx = { host: 'box', alive: () => false, procs: [] as string[] };
  const verdicts = async (holder: string, kept?: string) => {
    fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot2', holder }] }));
    const f = { ...facts, sandboxes: [{ id: 'slot1', path: sb, ...(kept ? { kept } : {}) }] } as CleanupFacts;
    return [await judgeFfuSlotPath(incremental, f, later, ctx), await judgeFfuSlotPath(extra, f, later, ctx), await judgeSandboxCicdPath(build, f, later, ctx), await judgeParrelClonePath(path.join(clone, 'Library'), f, later, ctx)].map((r) => r?.verdict);
  };
  assert.deepEqual(await verdicts(KNOWN), ['delete', 'delete', 'delete', 'delete'], 'the control');
  assert.deepEqual(await verdicts(OTHER, 'an unknown worker left files'), ['keep', 'keep', 'keep', 'keep']);
});

test('w11563: a start that is refused leaves no fresh note of its worker', (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  writeWorkers(dir, [OTHER], { at: Date.now() });
  assert.ok(i.workersOf.ran('slot1', KNOWN, true));
  assert.deepEqual(workersNoted(dir), [OTHER]);
  writeWorkers(dir, [KNOWN], { at: 7 });
  assert.ok(i.workersOf.ran('slot1', KNOWN, true));
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'sandboxes', '.ff-workers', 'slot1', `${KNOWN}.json`), 'utf8')).at, 7);
});

test('w11563: a claim a crash left goes stale though another program has its pid now, and a held one does not', async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  writeWorkers(dir, [KNOWN]);
  const claim = path.join(root, 'sandboxes', '.ff-workers', 'slot1.claim');
  fs.writeFileSync(claim, String(process.ppid));
  await assert.rejects(i.workersOf.alone('slot1', async () => 1), /is changing it/);
  const old = (Date.now() - 31 * 60_000) / 1000;
  fs.utimesSync(claim, old, old);
  assert.equal(i.workersOf.startRefusal('slot1', KNOWN), undefined);
  assert.equal(await i.workersOf.alone('slot1', async () => 1), 1);
});

test('w11563: in an empty light folder the note of an unknown worker that starts right now stays', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  const dir = path.join(root, 'sandboxes', 'agent-work', 'agent1');
  fs.mkdirSync(dir, { recursive: true });
  i.light.list = () => [{ id: 'agent1', path: dir }];
  writeWorkers(dir, [OTHER], { at: Date.now() });
  assert.match(i.workersOf.ran('agent1', KNOWN, true) ?? '', /runs there/);
  assert.deepEqual(workersNoted(dir), [OTHER]);
});

test('w11563: a restarted daemon still says which workers its portal had, and forgets those of another portal', (t) => {
  const root = folder(t);
  const dir = checkout(root);
  fs.mkdirSync(path.join(root, 'daemon'), { recursive: true });
  const facts = (portal: string) => fs.writeFileSync(path.join(root, 'daemon', 'cleanup-facts.json'), JSON.stringify({ known: [], lastKnown: { portal, ids: [KNOWN] } }));
  const said = (welcomed: boolean) => {
    const { i } = daemon(t, root, dir);
    i.welcomed = welcomed;
    return i.cleanupFacts();
  };
  facts('http://127.0.0.1:1');
  assert.deepEqual([said(false).known, said(false).lastKnown?.ids], [[], [KNOWN]]);
  facts('http://elsewhere');
  assert.equal(said(false).lastKnown, undefined);
  assert.deepEqual(said(true).lastKnown?.ids, [KNOWN]);
});

test('w11563: a start in an empty light folder nobody has a record of leaves no note that nobody has a record of it', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  const dir = path.join(root, 'sandboxes', 'agent-work', 'agent1');
  fs.mkdirSync(dir, { recursive: true });
  i.light.list = () => [{ id: 'agent1', path: dir }];
  assert.equal(i.workersOf.ran('agent1', KNOWN, true), undefined);
  assert.deepEqual(workersNoted(dir), [KNOWN]);
});

test("a project's fenced daemon, which opens no file for writing where its runs write (w11555), still notes, claims and gives back a folder", async (t) => {
  const real = fenced(t);
  const inside = 'skip' in real ? path.join(folder(t), 'sandboxes') : real.inside;
  if ('skip' in real && process.platform === 'win32') return t.skip(real.skip);
  // Where the OS's fence cannot nest, a launcher that only passes the call on: the guard's own refusals are the same.
  const launch = 'skip' in real ? { cmd: '/usr/bin/env', pre: [], open: [inside] } : real.launch;
  const dir = path.join(inside, 'agent1');
  fs.mkdirSync(dir, { recursive: true });
  const undo = guardFiles();
  t.after(() => (setGitLauncher(undefined), undo()));
  setGitLauncher(() => launch);
  assert.throws(() => fs.openSync(path.join(inside, 'x'), 'wx'), { code: 'EPERM' }, 'the guard is on');

  let alive = true;
  const mine = new SandboxWorkers({
    places: () => [{ id: 'agent1', path: dir, light: true }],
    stranger: () => undefined,
    remembered: () => new Map(),
    running: () => undefined,
    processIn: async () => undefined,
    hostDir: () => undefined,
    alive: () => alive,
    changed: () => {},
    log: () => {},
  });
  mine.made(dir);
  assert.equal(mine.ran('agent1', KNOWN), undefined);
  assert.deepEqual(workersNoted(dir), [KNOWN]);
  const claim = path.join(inside, '.ff-workers', 'agent1.claim');
  await mine.alone('agent1', async () => {
    assert.equal(fs.readFileSync(claim, 'utf8'), String(process.pid));
  });
  assert.equal(fs.existsSync(claim), false);

  fs.writeFileSync(claim, String(process.ppid));
  await assert.rejects(mine.alone('agent1', async () => assert.fail('two daemons hold it at once')), /another FF Factory daemon/);
  alive = false;
  assert.equal(await mine.alone('agent1', async () => 'taken over'), 'taken over', "a dead daemon's claim");
  assert.equal(fs.existsSync(claim), false);
});

test("w11563: a game sandbox only the other daemon on this computer lists is cleaned only when every worker noted there is known", async (t) => {
  const root = folder(t);
  const dir = checkout(root);
  const { i } = daemon(t, root, dir);
  i.pool.list = () => [];
  i.rootPeers.view = () => ({ ...peerView([]), known: new Set([OTHER]), pool: [{ id: 'slot1', path: dir, ready: true, editorRunning: false }] });
  const out = path.join(dir, 'Builds', 'w100-player');
  const why = () => neverDelete(out, { ...i.cleanupGuard(), keep: [] });
  writeWorkers(dir, [KNOWN, OTHER]);
  assert.equal(why(), undefined, 'the control: each is known to one of the two portals');
  assert.equal(judgeSandbox('slot1', i.cleanupFacts()).verdict, 'delete', 'the control');
  const third = '33333333-3333-4333-8333-333333333333';
  writeWorkers(dir, [KNOWN, third]);
  assert.match(why() ?? '', new RegExp(third));
  assert.equal(judgeSandbox('slot1', i.cleanupFacts()).verdict, 'keep');
  fs.rmSync(path.join(root, 'sandboxes', '.ff-workers'), { recursive: true });
  assert.match(why() ?? '', /nobody has a record of/);
});

test("w11563: scratch that may be another portal's worker's stays, while its project is on this computer and after it left", async (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  i.staleCtx = { at: new Date().toISOString(), open: [], closed: ['w123'] };
  const old = new Date(Date.now() - 10 * 86_400_000);
  for (const name of ['w123-notes', 'notes']) {
    const dir = path.join(root, 'scratch', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'a.txt'), 'x');
    for (const p of [path.join(dir, 'a.txt'), dir]) fs.utimesSync(p, old, old);
  }
  const taken = async () => {
    const plan = await planInstallLeftovers({ root, sandboxes: [], tempRoots: [], guard: { ...i.cleanupGuard(), keep: [] }, ctx: i.sweepCtx() as never, shared: i.rootShared(), procs: [] });
    return plan.items.filter((x) => x.rule === 'stale-scratch').map((x) => path.basename(x.path)).sort();
  };
  assert.deepEqual(await taken(), ['notes', 'w123-notes'], 'the control: one portal alone');
  i.rootPeers.view = () => peerView([]);
  assert.deepEqual(await taken(), [], 'the other project left, its files did not');
  i.rootPeers.view = () => undefined;
  i.cfg.sharedRoot = true;
  assert.deepEqual(await taken(), []);
});

test('w11563: a daemon tells the other one on its computer only of workers its own portal knows', (t) => {
  const root = folder(t);
  const { i } = daemon(t, root, checkout(root));
  i.cfg.sharedRoot = true;
  (i.cfg as { parentAdmission?: object }).parentAdmission = {};
  i.entries.set(OTHER, { s: { live: false, stop() {}, dispose() {} }, spec: {} });
  i.strangers.add(OTHER);
  i.writeSharedRootFacts();
  assert.deepEqual(readSharedRootFacts(sharedRootFactsFile(path.join(root, 'daemon')))?.known, [KNOWN]);
});

test('w11147: what git left in a light folder\'s clone is only this portal\'s to delete when it knows every worker noted there', (t) => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ff-clone-')));
  t.after(() => removeTree(root));
  const home = path.join(root, 'agent-work', 'agent5');
  const clone = path.join(home, 'work', 'fff');
  fs.mkdirSync(clone, { recursive: true });
  const { i: d } = daemon(t, root, path.join(root, 'sandbox'));
  d.light = { list: () => [{ id: 'agent5', path: home }], dir: () => path.dirname(home) };
  const why = () => d.cloneStranger(clone) ?? 'known';
  assert.match(why(), /nobody recorded/, 'no note at all');
  writeWorkers(home, [KNOWN]);
  assert.match(why(), /nobody recorded/, 'notes begun from memory may lack someone');
  d.workersOf.made(home);
  assert.match(why(), /nobody recorded/, 'a new folder nobody ran in');
  assert.equal(d.workersOf.ran('agent5', KNOWN), undefined);
  assert.equal(why(), 'known');
  d.rootPeers = { view: () => ({ known: new Set(), partKnown: new Set(), folders: new Set(['agent5']), owners: {} }) as unknown as PeerView };
  assert.match(why(), /another project/, 'the other daemon here holds the folder');
  d.rootPeers = { view: () => undefined };
  assert.match(d.cloneStranger(path.join(root, 'agent-work', 'agent6')) ?? '', /no agent folder/);
  assert.match(d.cloneStranger(root) ?? '', /no agent folder/, 'a folder above it');
  d.partKnown.add(KNOWN);
  assert.match(why(), /not known/, 'a worker with requests in both portals');
  d.partKnown.delete(KNOWN);
  d.welcomed = false;
  assert.match(why(), /has not said/);
  d.welcomed = true;
  writeWorkers(home, [OTHER], { at: 0, clean: true });
  assert.match(why(), new RegExp(`${OTHER} is not known`), 'one that left only commits counts too');
  // An emptied folder starts anew; one with files whose notes began from memory does not.
  const old = path.join(root, 'agent-work', 'agent7');
  fs.mkdirSync(old);
  d.light = { list: () => [{ id: 'agent7', path: old }], dir: () => path.dirname(old) };
  fs.writeFileSync(path.join(old, 'left.txt'), 'x');
  d.workersOf.ran('agent7', KNOWN);
  assert.match(d.cloneStranger(old) ?? '', /nobody recorded/);
  fs.rmSync(path.join(old, 'left.txt'));
  d.workersOf.ran('agent7', KNOWN);
  fs.mkdirSync(path.join(old, 'r'));
  assert.equal(d.cloneStranger(path.join(old, 'r')), undefined);
});

test("w11545: a sandbox that another project's daemon has is named as that, never as an agent host with pid 0", () => {
  const since = '2026-12-26T00:00:00Z';
  const mark = { sessionId: ANOTHER_PROJECT, pid: 0, since };
  assert.equal(lingeringLine({ lingering: [mark] }), ' (not free: another project on this computer uses it, or is about to get it)');
  assert.equal(lingeringLine({ lingering: [mark], kept: 'may hold unsaved work' }), ' (not free: another project on this computer uses it, or is about to get it; may hold unsaved work)');
  assert.equal(lingeringLine({ lingering: [{ sessionId: 'aaaaaaaa', pid: 12, since }] }), ' (not free: the old agent host of aaaaaaaa, pid 12 still runs while its daemon stops it)');
  assert.equal(lingeringLine({}), '');
});
