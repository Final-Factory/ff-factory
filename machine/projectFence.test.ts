/**
 * w11579: a full-profile project's daemon shares the computer's work folder with the main daemon. Its workers start inside
 * the fence the main daemon set up, in a game sandbox and in a light folder, write their own caches and are refused the rest.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { stopLanesForTests } from '../server/checkLane.ts';
import type { LaunchSpec } from '../server/launch.ts';
import { testsAsDaemon } from '../server/lowRunTest.ts';
import { removeTmp, tmpDir } from '../server/testTmp.ts';
import type { DaemonConfig } from './daemon.ts';
import { fencedSession } from './fencedTestKit.ts';
import { fenceSpawner, SANDBOX_EXEC } from '../server/workerFence.ts';
import { ownTempSpawner } from './ownTempWin.ts';
import { FULL_LEFT_OUT, fullChildConfig } from './childDaemons.ts';
import { childFenceFile } from './childFence.ts';
import { LOW_LABEL } from './lowIntegrity.ts';
import { type PeerSandbox, type SharedRootFacts, sharedRootFactsFile } from './sharedRoot.ts';
import { HOST_PROTOCOL, placeText } from './agentHost.ts';
import { hostFiles } from './hostLook.ts';
import { writeWorkers } from './sandboxWorkers.ts';
import { MARKER, missingSlotCaches, readMarker, slotCacheDir, type SlotCachesDeps } from './slotCaches.ts';
import { FF_LANDLOCK, LOCK_PYTHON, writeLockSpawner } from './writeLock.ts';

const noFence = (): string | undefined => {
  if (process.platform === 'linux') return Number(spawnSync(LOCK_PYTHON, [FF_LANDLOCK, '--abi'], { encoding: 'utf8' }).stdout) > 0 ? undefined : 'this kernel has no Landlock';
  if (process.platform === 'darwin') return spawnSync(SANDBOX_EXEC, ['-p', '(version 1)(allow default)', '/usr/bin/true']).status === 0 ? undefined : 'already inside a sandbox: sandbox-exec cannot nest';
  return undefined;
};

type Internals = {
  fence: { state: { state: string; why?: string }; on(): void };
  hostsRoot: string;
  hostedSession(i: { id: string }): unknown;
  adoptHosts(): void;
  fenceSetup(): Promise<void>;
  prepareRun(id: string, spec: LaunchSpec): Promise<void>;
  runSpec(info: { id: string }, spec: LaunchSpec): LaunchSpec;
  light: { create(id: string): string };
  sharedLock: string;
  storeLock: { locked: boolean };
  timers: NodeJS.Timeout[];
  stopped: boolean;
  children: { children: Map<string, unknown> };
  sharedRootTick(): void;
  slots: { holds(): Promise<unknown> };
  slotCaches?: { tick(): Promise<unknown>; d: SlotCachesDeps };
  startingIn: Map<string, number>;
  writeSharedRootFacts(): void;
  ownSandboxes(): PeerSandbox[];
  startClones(id: string): Promise<void>;
};

const TRY = `const fs = require('fs'), path = require('path'); const out = {};
for (const p of JSON.parse(process.argv[1])) { try { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, 'x'); out[p] = 'wrote'; } catch (e) { out[p] = e.code; } }
process.stdout.write(JSON.stringify(out));`;

/** Starts a program just as the worker's claude would start (server/launch.ts), and says what each write did. */
async function tryWrites(launch: LaunchSpec, files: string[]): Promise<Record<string, string>> {
  const command = process.platform === 'win32' ? launch.claudeExecutable! : process.execPath;
  // The Linux lock leaves /tmp create-only: node would leave an empty coverage file there, which fails the whole shard.
  const env = { ...process.env, ...launch.env, NODE_V8_COVERAGE: '' } as Record<string, string>;
  const o = { command, args: ['-e', TRY, JSON.stringify(files)], cwd: launch.cwd, env, signal: new AbortController().signal };
  const spawner = process.platform === 'darwin' ? fenceSpawner(launch.fence!) : process.platform === 'linux' ? writeLockSpawner(launch.writeLock!, {}) : launch.ownTemp ? ownTempSpawner(launch.ownTemp) : spawnPlain;
  const child = spawner(o as never) as unknown as import('node:child_process').ChildProcess;
  let text = '';
  child.stdout!.on('data', (c) => (text += c));
  child.stdin!.end();
  const code = await new Promise((r) => child.once('exit', r));
  assert.equal(code, 0, text);
  return JSON.parse(text);
}

const spawnPlain = (o: { command: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv }) => spawn(o.command, o.args, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });

type Extra = Record<string, unknown>;

/** The main daemon and, by `child`, a full-profile project's daemon with the settings the main one writes for it. Neither is linked to a portal. */
async function computer(t: TestContext, extra: Extra) {
  // Seatbelt leaves the user's temp folder open to workers, so there every refusal would read as a miss.
  const made = process.platform === 'darwin' ? fs.mkdtempSync(path.join(process.cwd(), '.w11579-')) : process.platform === 'win32' ? tmpDir('w11579-') : tmpDir('w11579-', t);
  if (process.platform === 'darwin') {
    t.after(() => removeTmp(made));
    process.once('exit', () => removeTmp(made)); // a late gh of the daemon's makes its state folder again
  }
  const dir = fs.realpathSync.native(made);
  const root = path.join(dir, 'ffw');
  const childDir = path.join(dir, 'ff-final-factory');
  const folders = ['home', 'ffw/daemon/logs', 'ffw/secrets', 'ffw/sandboxes/slot1', 'ffw/sandboxes/slot2', 'ffw/tmp', 'ffw/players', 'ffw/seed', 'ffw/tools/gitleaks', 'ffw/cache/uv', 'ff-final-factory/daemon/logs', 'ff-final-factory/secrets'];
  for (const d of folders) fs.mkdirSync(path.join(dir, d), { recursive: true });
  assert.equal(spawnSync('git', ['init', '-q', path.join(root, 'repo')]).status, 0);
  if (process.platform === 'win32') {
    fs.mkdirSync(path.join(dir, 'editors', '6000.0.1f1', 'Editor'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'editors', '6000.0.1f1', 'Editor', 'Unity.exe'), 'x');
  }
  for (const k of Object.keys(process.env)) if (/^(FF_|CLAUDE)/.test(k)) delete process.env[k];
  process.env.HOME = path.join(dir, 'home');
  process.env.CLAUDE_CONFIG_DIR = path.join(root, 'claude');
  const { Daemon, withRootDefaults } = await import('./daemon.ts');
  const main = withRootDefaults({
    portalUrl: 'http://127.0.0.1:9', id: 'pc', token: 'x', root, repoPath: path.join(root, 'repo'), projectsWithoutSocketFence: true,
    claude: process.platform === 'win32' ? process.execPath : 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, agentHosts: false, leftovers: false,
    sandboxes: { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgents: 4, maxUnity: 0 },
    ...extra,
  } as never);
  const mainAppDir = path.join(root, 'daemon');
  fs.writeFileSync(childFenceFile(path.join(childDir, 'daemon')), JSON.stringify({ secrets: [path.join(root, 'secrets')], codeAppDir: mainAppDir }));
  const make = (cfg: unknown) => {
    const d = new Daemon(cfg as never, (() => ({ stop() {} })) as never, { gh: async () => ({ status: 0, stdout: '', stderr: '' }) } as never) as unknown as Internals;
    t.after(() => {
      d.stopped = true;
      d.timers.forEach((x) => clearInterval(x));
    });
    return d;
  };
  t.after(() => stopLanesForTests());
  return {
    dir,
    root,
    main,
    parent: () => {
      const d = make(main);
      // As once the project's assignment has handed the game sandboxes over (childDaemons.ts takeSandboxes), its process aside.
      d.children.children.set('final-factory', { rec: { project: 'final-factory', cap: 4, reserve: 0, profile: 'full', assignedAt: '', handedOver: true }, root: childDir, attempts: 0 });
      return d;
    },
    child: (over: Extra = {}) => make(withRootDefaults({ ...fullChildConfig({ ...main, ...over } as DaemonConfig, 'final-factory', 4, childDir), token: 'x' } as never)),
    mainSays: (fence: SharedRootFacts['fence'], pid = process.pid) =>
      fs.writeFileSync(sharedRootFactsFile(mainAppDir), JSON.stringify({ at: new Date().toISOString(), project: 'hub', pid, connected: true, live: [], sessions: [], folders: [], resumable: [], wakes: [], fence })),
  };
}

const FENCE: Extra = process.platform === 'darwin' ? { workerFence: 'seatbelt' } : process.platform === 'win32' ? { workerIntegrity: 'low' } : { writeLock: true, transcriptLock: 'on' };

/** No fence of its own, and on Windows the Low copies a clone of the seed is made with. */
const UNFENCED: Extra = { projectsWithoutWorkerFence: true, ...(process.platform === 'win32' ? { workerIntegrity: 'low' } : {}) };

/** Starts a worker in each folder as the portal would, and lists what it could not write of its own, or could of anything else's. */
async function wrongWrites(d: Internals, who: string, dir: string, root: string, ids: string[]): Promise<string[]> {
  const problems: string[] = [];
  for (const sandbox of ids) {
    const cwd = path.join(root, 'sandboxes', ...(sandbox.startsWith('agent') ? ['agent-work'] : []), sandbox);
    try {
      const spec = { cwd, sandbox, env: {} } as unknown as LaunchSpec;
      const id = `${who}-${sandbox}`;
      await d.prepareRun(id, spec);
      const launch = d.runSpec({ id }, spec);
      const uv = launch.env!.UV_CACHE_DIR;
      if (!uv) problems.push(`${id}: no uv cache of its own`);
      const may = [cwd, ...(uv ? [uv] : []), launch.env!.TMPDIR ?? launch.env!.TMP!].map((p) => path.join(p, 'made.txt'));
      const mayNot = ['ffw/repo/x', 'ffw/repo/.git/objects/x', 'ffw/players/x', 'ffw/seed/x', 'ffw/tools/gitleaks/x', 'ffw/cache/uv/x', 'ffw/secrets/x', 'ffw/daemon/x', 'ff-final-factory/daemon/x', 'ff-final-factory/secrets/x', 'home/x'].map((p) => path.join(dir, p));
      const did = await tryWrites(launch, [...may, ...mayNot]);
      for (const p of may) if (did[p] !== 'wrote') problems.push(`${id}: may write ${p}: ${did[p]}`);
      for (const p of mayNot) if (did[p] === 'wrote') problems.push(`${id}: wrote ${p}`);
    } catch (e) {
      problems.push(`${who}-${sandbox}: did not start: ${(e as Error).message}`);
    }
  }
  return problems;
}

const AS_DAEMON = 'W11579_AS_DAEMON';
const LIVE = 'a project daemon on a shared root starts its workers inside the main fence';

test(LIVE, { timeout: 290_000 }, async (t) => {
  const none = noFence();
  if (none) return t.skip(none);
  const fenced = fencedSession();
  if (fenced) return t.skip(fenced);
  if (process.platform === 'win32' && !process.env[AS_DAEMON]) {
    // A GitHub runner's elevated token passes every integrity label.
    const { status, out, err } = testsAsDaemon(tmpDir('w11579-win-', t), [import.meta.filename], [`"--test-name-pattern=${LIVE}"`], { [AS_DAEMON]: '1' });
    assert.equal(status, 0, `${err}\n${out.slice(-12_000)}`);
    assert.match(out, /^\S+ pass 1\r?$/m, out);
    return;
  }
  const c = await computer(t, { ...FENCE, sharedLock: 'on', storeLock: 'on', ...(process.platform === 'win32' ? {} : { slotFence: 'on' }) });
  if (process.platform === 'win32') Object.assign(c.main, { unityEditorRoot: path.join(c.dir, 'editors') });
  const parent = c.parent();
  await parent.fenceSetup();
  assert.equal(parent.fence.state.state, 'on', JSON.stringify(parent.fence.state));
  assert.deepEqual([parent.sharedLock, parent.storeLock.locked], ['on', true]);
  const child = c.child();
  child.ownSandboxes = () => [{ id: 'slot1', path: path.join(c.root, 'sandboxes', 'slot1'), ready: true, editorRunning: false }];
  await child.fenceSetup();
  const problems: string[] = [];
  if (child.fence.state.state !== 'on') problems.push(`the project's fence: ${JSON.stringify(child.fence.state)}`);
  // The main daemon's own rounds, a slot's caches among them, faster than its timers.
  child.sharedRootTick();
  await new Promise((r) => setTimeout(r, 1100));
  await parent.slotCaches?.tick();
  const round = setInterval(() => parent.sharedRootTick(), 1000);
  t.after(() => clearInterval(round));

  child.light.create('agent1');
  problems.push(...(await wrongWrites(child, 'project', c.dir, c.root, ['slot1', 'agent1'])));
  // The main portal's own workers, after the project's daemon has started beside them.
  parent.light.create('agent2');
  problems.push(...(await wrongWrites(parent, 'main', c.dir, c.root, ['agent2'])));
  assert.deepEqual(problems, []);
});

test('no word, a failed fence or none of the main daemon: the project starts no worker, and says why', async (t) => {
  const c = await computer(t, FENCE);
  const start = async (d: Internals) => {
    await d.fenceSetup();
    const { state, why } = d.fence.state;
    return { state, why };
  };
  c.mainSays({ state: 'failed', why: 'no labels' });
  assert.deepEqual(await start(c.child()), { state: 'failed', why: "the main daemon's worker fence failed: no labels" });
  c.mainSays({ state: 'off' });
  assert.deepEqual(await start(c.child()), { state: 'failed', why: "the main daemon's worker fence is off" });

  const { SHARED_ROOT } = await import('./sharedRoot.ts');
  const was = { ...SHARED_ROOT };
  t.after(() => void Object.assign(SHARED_ROOT, was));
  Object.assign(SHARED_ROOT, { FENCE_WAIT_MS: 50, FENCE_LOOK_MS: 10 });
  c.mainSays({ state: 'on' }, 2 ** 30);
  assert.match((await start(c.child())).why ?? '', /has not said that its worker fence is on: the process that spoke last has ended/);
  c.mainSays({ state: 'setting_up' });
  const waiting = c.child();
  let done = false;
  const setup = waiting.fenceSetup().then(() => (done = true));
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(done, false, 'the main daemon still sets its fence up: it waits');
  assert.equal(waiting.fence.state.state, 'setting_up');
  c.mainSays({ state: 'failed', why: 'late' });
  await setup;
  assert.match(waiting.fence.state.why ?? '', /late/);

  const off = { workerFence: undefined, workerIntegrity: undefined, writeLock: undefined };
  const child = c.child(off);
  assert.equal((await start(child)).why, "the main daemon's worker fence is off");
  const cwd = path.join(c.root, 'sandboxes', 'slot1');
  assert.throws(() => child.runSpec({ id: 's-slot1' }, { cwd, sandbox: 'slot1', env: {} } as unknown as LaunchSpec), /fence is off/);
});

test('a project worker\'s light folder gets its caches from the main daemon before it starts', async (t) => {
  const c = await computer(t, { ...UNFENCED, sharedLock: 'on' });
  const parent = c.parent();
  assert.equal(parent.sharedLock, 'on');
  const child = c.child();
  child.light.create('agent1');
  assert.ok(missingSlotCaches(c.root, 'agent1').length);
  const started = child.startClones('agent1');
  const round = setInterval(() => parent.sharedRootTick(), 1000);
  t.after(() => clearInterval(round));
  await started;
  assert.deepEqual(missingSlotCaches(c.root, 'agent1', undefined, undefined, true), []);
});

test('an agent host that outlived the project\'s daemon goes on only in the fence and locks its workers get now', async (t) => {
  const c = await computer(t, { ...FENCE, sharedLock: 'on' });
  c.parent().sharedRootTick();
  const cwd = path.join(c.root, 'sandboxes', 'slot1');
  const launchOf = (over: Extra) => {
    const d = c.child(over);
    d.fence.on();
    // The portal's word for the fence counts for nothing.
    return d.runSpec({ id: 's' }, { cwd, sandbox: 'slot1', env: {}, rootFence: 'any' } as unknown as LaunchSpec);
  };
  const today = launchOf({});
  const kept = { sharedLock: 'warn' };
  const places: Record<string, string | undefined> = {
    today: placeText(today),
    weaker: placeText(launchOf({ sharedLock: 'warn' })),
    unfenced: placeText({ ...today, rootFence: undefined }),
    unknown: undefined,
    outsideSandbox: placeText({ cwd: c.root, env: {} } as unknown as LaunchSpec),
  };
  const stopped = (over: Extra) => {
    const d = c.child(over);
    const stops: string[] = [];
    Object.defineProperty(d, 'hosted', { value: true });
    d.hostedSession = (info) => ({ info, live: true, seq: 0, adopt: () => true, stop: (onPurpose = true) => void stops.push(`${info.id} ${onPurpose}`) });
    for (const [id, place] of Object.entries(places)) {
      const f = hostFiles(path.join(d.hostsRoot, id));
      fs.mkdirSync(path.dirname(f.host), { recursive: true });
      fs.writeFileSync(f.host, JSON.stringify({ sessionId: id, pid: process.pid, hostProtocol: HOST_PROTOCOL, startedAt: new Date().toISOString() }));
      fs.writeFileSync(f.state, JSON.stringify({ info: { id, title: id, status: 'running', pendingPermissions: [] } }));
      if (place) fs.writeFileSync(f.place, place);
    }
    d.adoptHosts();
    return stops.sort();
  };
  assert.deepEqual(stopped({}), ['unfenced false', 'unknown false', 'weaker false']);
  const off = { workerFence: undefined, workerIntegrity: undefined, writeLock: undefined, projectsWithoutWorkerFence: true };
  assert.deepEqual(stopped(kept), ['unfenced false', 'unknown false'], 'a stronger lock than today\'s goes on');
  assert.deepEqual(stopped(off), [], 'no fence is wanted here, so none is asked of them');
  assert.deepEqual(stopped({ ...off, projectsWithoutWorkerFence: undefined }), ['unfenced false', 'unknown false'], 'the main fence is off and no start is allowed');
});

test('a busy project sandbox without caches gets them, and does not loosen the main daemon\'s shared lock at its next start', async (t) => {
  const c = await computer(t, { ...UNFENCED, sharedLock: 'on' });
  const parent = c.parent();
  assert.equal(parent.sharedLock, 'on');
  const child = c.child();
  const box = (id: string, over: Partial<PeerSandbox>) => ({ id, path: path.join(c.root, 'sandboxes', id), ready: true, editorRunning: false, ...over }) as PeerSandbox;
  child.ownSandboxes = () => [box('slot1', { editorRunning: true }), box('slot2', { ready: false })];
  child.sharedRootTick();
  await new Promise((r) => setTimeout(r, 1100));
  for (let i = 0; i < 2; i++) await parent.slotCaches!.tick();
  assert.deepEqual(['slot1', 'slot2'].map((id) => missingSlotCaches(c.root, id)), [[], []]);
  assert.equal(c.parent().sharedLock, 'on');

  parent.slots.holds = async () => ({ reqs: [], unity: [] }); // no process list on some computers
  const marker = path.join(slotCacheDir(c.root, 'slot1'), MARKER);
  const linked = () => JSON.parse(fs.readFileSync(marker, 'utf8')).linked ?? [];
  const m = JSON.parse(fs.readFileSync(marker, 'utf8'));
  fs.writeFileSync(marker, JSON.stringify({ ...m, linked: m.tools }));
  await parent.slotCaches!.tick();
  assert.ok(linked().length, 'in use: not replaced');
  child.ownSandboxes = () => [box('slot1', {}), box('slot2', {})];
  await new Promise((r) => setTimeout(r, 1100));
  child.sharedRootTick();
  await new Promise((r) => setTimeout(r, 1100));
  const said = await parent.slotCaches!.tick();
  assert.deepEqual(linked(), [], String(said));
});

test('w11580: a worker of either daemon that starts while the main one copies keeps its sandbox\'s caches', async (t) => {
  for (const [who, id] of [['main', 'agent1'], ['project', 'slot1'], ['project', 'agent1']] as const) {
    const c = await computer(t, { ...UNFENCED, sharedLock: 'on' });
    const parent = c.parent();
    assert.equal(parent.sharedLock, 'on');
    parent.slots.holds = async () => ({ reqs: [], unity: [] }); // no process list on some computers
    const child = c.child();
    if (id === 'agent1') parent.light.create(id);
    writeWorkers(path.join(c.root, 'sandboxes', id === 'agent1' ? 'agent-work' : '', id), []); // no unknown worker's files there
    child.ownSandboxes = () => (id === 'slot1' ? [{ id, path: path.join(c.root, 'sandboxes', id), ready: true, editorRunning: false } as PeerSandbox] : []);
    child.writeSharedRootFacts();
    await new Promise((r) => setTimeout(r, 1100));
    await parent.slotCaches!.tick();
    const dir = slotCacheDir(c.root, id);
    const m = readMarker(dir)!;
    // Hard-linked clones are made again as copies while their sandbox is idle.
    fs.writeFileSync(path.join(dir, MARKER), JSON.stringify({ ...m, linked: m.tools }));
    fs.writeFileSync(path.join(dir, 'uv', 'in-use'), 'x');
    const { d } = parent.slotCaches!;
    const copy = d.copy;
    let copies = 0;
    d.copy = async (...a) => {
      await copy(...a);
      if (copies++) return;
      const starts = who === 'main' ? parent : child;
      starts.startingIn.set(id, Date.now() + 60_000);
      starts.writeSharedRootFacts();
    };
    const said = String(await parent.slotCaches!.tick());
    assert.equal(copies, 1, `${who} ${id}: ${said}`);
    assert.ok(fs.existsSync(path.join(dir, 'uv', 'in-use')), `${who} ${id}: ${said}`);
    assert.match(said, /no longer idle/);
  }
});

test('w11580: clones are hard-linked only where the shared lock is not asked for, also when it is held at warn', async (t) => {
  const linkedWith = async (extra: Extra, lock: string) => {
    const c = await computer(t, { ...UNFENCED, ...extra });
    const seed = path.join(c.root, 'cache', 'npm', '_cacache', 'content-v2', 'a1');
    fs.mkdirSync(path.dirname(seed), { recursive: true });
    fs.writeFileSync(seed, 'package');
    if (process.platform === 'win32') {
      // As the fence's setup labels it: without the label the Low copy of a file into it is refused (EPERM).
      const slots = path.join(c.root, 'cache', 'slots');
      fs.mkdirSync(slots, { recursive: true });
      assert.equal(spawnSync('icacls', [slots, '/setintegritylevel', LOW_LABEL]).status, 0);
    }
    const child = c.child();
    child.ownSandboxes = () => [{ id: 'slot1', path: path.join(c.root, 'sandboxes', 'slot1'), ready: true, editorRunning: false } as PeerSandbox];
    child.writeSharedRootFacts();
    const parent = c.parent();
    assert.equal(parent.sharedLock, lock);
    parent.slotCaches!.d.blockClone = () => false; // as on ext4
    const said = String(await parent.slotCaches!.tick());
    const dir = slotCacheDir(c.root, 'slot1');
    assert.equal(fs.readFileSync(path.join(dir, 'npm', '_cacache', 'content-v2', 'a1'), 'utf8'), 'package', said);
    const linked = !!readMarker(dir)!.linked?.includes('npm');
    assert.equal(fs.statSync(seed).nlink, linked ? 2 : 1, said);
    return linked;
  };
  assert.equal(await linkedWith({ sharedLock: 'on' }, 'warn'), false, 'a linked clone would hold the lock at warn at the next start too');
  assert.equal(await linkedWith({ sharedLock: 'warn' }, 'warn'), process.platform === 'linux');
  assert.equal(await linkedWith({ sharedLock: 'warn', slotCacheLinks: 'off' }, 'warn'), false);
});

test('a project whose shared-cache lock is weaker than the main daemon\'s starts no worker', async (t) => {
  const c = await computer(t, { ...FENCE, sharedLock: 'on' });
  c.mainSays({ state: 'on' });
  fs.rmdirSync(path.join(c.root, 'cache', 'uv'));
  fs.symlinkSync(path.join(c.root, 'seed'), path.join(c.root, 'cache', 'uv'), 'junction');
  const child = c.child();
  await child.fenceSetup();
  assert.match(child.fence.state.why ?? '', /keeps the shared caches closed to workers, and this one cannot/);
});

test('every setting of the main daemon reaches a full-profile project\'s, or is left out for a reason', () => {
  const src = fs.readFileSync(new URL('./daemon.ts', import.meta.url), 'utf8');
  const start = src.indexOf('interface DaemonConfig {');
  const body = src.slice(start, src.indexOf('\n}', start));
  const keys = [...body.matchAll(/^ {2}(?:readonly )?([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]) as (keyof DaemonConfig)[];
  assert.ok(keys.length > 40);
  const root = path.resolve('/w/ffw');
  for (const k of keys) {
    const parent = { portalUrl: 'http://127.0.0.1:9', id: 'pc', root, repoPath: path.join(root, 'repo'), sandboxes: { root: path.join(root, 'sandboxes') }, [k]: ['root', 'repoPath', 'sandboxes', 'portalUrl', 'id'].includes(k) ? undefined : 'mark' };
    if (parent[k as 'id'] === undefined) Object.assign(parent, { root, repoPath: path.join(root, 'repo'), sandboxes: { root: path.join(root, 'sandboxes') }, portalUrl: 'http://127.0.0.1:9', id: 'pc' });
    const got = fullChildConfig(parent as never, 'final-factory', 4, path.resolve('/w/ff-final-factory')) as unknown as Extra;
    assert.ok(k in got || FULL_LEFT_OUT[k], `DaemonConfig.${k} does not reach a full-profile project's daemon: add it to FULL_COPIED, or to FULL_LEFT_OUT with the reason`);
  }
  for (const k of Object.keys(FULL_LEFT_OUT)) assert.ok(keys.includes(k as keyof DaemonConfig), `${k} is no DaemonConfig key`);
  const reach = { ownTemp: true, slotFence: 'on', editorTmpdir: false, sharedLock: 'on', storeLock: 'on', workerFence: 'seatbelt', workerIntegrity: 'low', writeLock: true };
  const got = fullChildConfig({ portalUrl: 'http://127.0.0.1:9', id: 'pc', root, repoPath: path.join(root, 'repo'), sandboxes: { root: path.join(root, 'sandboxes') }, ...reach } as never, 'final-factory', 4, path.resolve('/w/ff-final-factory')) as unknown as Extra;
  assert.deepEqual(Object.fromEntries(Object.keys(reach).map((k) => [k, got[k]])), reach);
});
