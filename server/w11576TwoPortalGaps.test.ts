/**
 * w11576: three clean-up gaps left after w11563 when two portals' daemons share one computer: the timed runs' folders, which were one
 * for both; the Unity editors and caches of a sandbox only the other daemon made; and the host folder of an unknown worker whose
 * program ends. CI's two-portals job runs this file on Linux, macOS and Windows.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import { HostedSession, hostFiles } from '../machine/agentHost.ts';
import { peerView, readSharedRootFacts, SHARED_ROOT, sharedRootFactsFile, type SharedRootFacts } from '../machine/sharedRoot.ts';
import { TimedRunner, timingDirOf, type RunTicket } from '../machine/timedRunner.ts';
import { hashVariant, scanBuild } from '../machine/timedRunPack.ts';
import type { TimedRunOrder, TimedRunReport } from '../shared/timedRun.ts';
import type { CleanupGuard } from './cleanup.ts';
import { installLeftoverSettings, planInstallLeftovers } from './installLeftovers.ts';
import { ownRecheck, planOwnLeftovers, type OwnLeftoverInputs } from './ownLeftovers.ts';
import { tmpDir } from './testTmp.ts';

const DAY = 86_400_000;
const put = (f: string, body = 'x', ageDays = 0) => {
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, body);
  const at = Date.now() / 1000 - ageDays * 86_400;
  if (ageDays) for (const p of [f, path.dirname(f)]) fs.utimesSync(p, at, at);
};

interface Inner {
  timed: { d: { timingDir?: string } };
  welcomed: boolean;
  portalSessions: Set<string>;
  hostStranger(id: string): string | undefined;
  hostedSession(info: object, seq: number, holder: object): HostedSession;
  hostsRoot: string;
  procs(): Promise<{ pid: number; ppid: number; cmd: string }[]>;
  sharedRootPeers(): { file: string }[];
  ownLeftovers(g: CleanupGuard): { plan(): Promise<{ items: { path: string }[]; listed: { path: string; why: string }[] }> };
}
const FULL = { sharedRoot: true, project: 'final-factory' };
function daemon(t: TestContext, root: string, app: string, extra: object = {}): Inner {
  fs.mkdirSync(path.join(root, app), { recursive: true });
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w11576-box', token: 't', repoPath: path.join(root, 'repo'), appDir: path.join(root, app), root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude', ...extra } as never);
  t.after(() => d.shutdown());
  return d as unknown as Inner;
}

// ---------------------------------------------------------------- 1. the timed runs

class Granted implements RunTicket {
  async wait() {
    return this.state();
  }
  state() {
    return { kind: 'granted' as const, ticket: 't00000001', line: 'granted' };
  }
  release() {}
}

/** Plays one timed run of a build whose program holds `exe`, on the worker root `root`, in `timingDir`. */
async function play(d: string, root: string, id: string, exe: string, timingDir: string | undefined, sandboxes = ['slot1']) {
  const build = path.join(d, `build-${id}`);
  put(path.join(build, 'finalfactory.exe'), exe);
  put(path.join(build, 'finalfactory_Data', 'level0'), `data of ${exe}`);
  const files = scanBuild(build);
  const pieces = await hashVariant(build, files);
  const portal = new Map<string, Buffer>();
  const pieceIds: Record<string, string> = {};
  for (const p of pieces) {
    pieceIds[p.sha256] = `att_${p.sha256.slice(0, 12)}`;
    portal.set(pieceIds[p.sha256], Buffer.concat(p.parts.map((x) => fs.readFileSync(path.join(build, x.path)).subarray(x.offset, x.offset + x.length))));
  }
  const save = Buffer.from('PK save');
  portal.set('att_save00000000', save);
  const fake = path.join(d, 'fake-player.cjs');
  fs.writeFileSync(
    fake,
    `const a = process.argv; require('fs').writeFileSync(a[a.indexOf('-logFile') + 1], '[Audit] PerfSummary hb=320 frames=1200 fps=60 ups=16 frameAvgMs=16.5 frameP95Ms=18 frameMaxMs=30\\n');`,
  );
  const order = {
    id,
    what: 'w11576',
    requests: ['w11576'],
    session: 'sess',
    variants: [{ name: 'base', args: [], files, pieces }],
    save: { id: 'att_save00000000', name: 'bench.zip', size: save.length, sha256: createHash('sha256').update(save).digest('hex') },
    pieceIds,
    settings: { rounds: 1, heartbeats: 320, warmup: 60, width: 1280, height: 720 },
  } as unknown as TimedRunOrder;
  let runner!: TimedRunner;
  const end = await new Promise<Extract<TimedRunReport, { type: 'timed_run_done' }>>((resolve) => {
    runner = new TimedRunner({
      root,
      ...(timingDir ? { timingDir } : {}),
      portalUrl: 'http://127.0.0.1:1',
      token: 'x',
      send: (m) => void (m.type === 'timed_run_done' && resolve(m)),
      resultsWaitMs: 5,
      log: () => {},
      personBusy: () => undefined,
      savesDir: path.join(d, 'saves'),
      pollMs: 5,
      fetchPiece: async (ref, dest) => fs.writeFileSync(dest, portal.get(ref.id)!),
      spawnPlayer: (_exe, args, cwd) => spawn(process.execPath, [fake, ...args], { cwd, stdio: 'ignore' }),
      worker: { sandboxIds: () => sandboxes, ticket: () => ({ ticket: new Granted() }), owner: () => ({ pid: process.pid, end: () => {} }) },
    });
    runner.enqueue(order);
  });
  assert.equal(end.ok, true, JSON.stringify(end));
  while (runner.busy()) await new Promise((r) => setTimeout(r, 5)); // it trims after its last word
}

test("w11576: a project's daemon plays timed runs in its own folder: the main daemon's builds, pieces and results stay as they were", { timeout: 120_000 }, async (t) => {
  const d = tmpDir('w11576-timed-', t);
  const root = path.join(d, 'root');
  const [main, project] = [daemon(t, root, 'daemon'), daemon(t, root, 'child', FULL)].map((x) => x.timed.d.timingDir!);
  assert.equal(main, path.join(root, 'timing'), 'the main daemon keeps its folder');
  assert.equal(project, path.join(root, 'timing', 'projects', 'final-factory'));
  assert.equal(timingDirOf({ root, sharedRoot: true, project: '../x' }), path.join(root, 'timing', 'projects', '___x'), 'never another folder');

  const b0 = (dir: string) => fs.readFileSync(path.join(dir, 'builds', 'b0', 'finalfactory.exe'), 'utf8');
  await play(d, root, 'tr_00000000aa', "main's build", main);
  // Twelve runs: the one after them trims to the newest ten of its own folder.
  for (let n = 10; n < 22; n++) put(path.join(main, 'runs', `tr_00000000${n}`, 'log.txt'), 'x', 1);
  const runs = () => fs.readdirSync(path.join(main, 'runs')).sort();
  const before = [runs(), fs.readdirSync(path.join(main, 'cache')).sort()];
  await play(d, root, 'tr_00000000bb', "the project's build", project);
  assert.equal(b0(main), "main's build", 'not written over');
  assert.equal(b0(project), "the project's build");
  assert.deepEqual([runs(), fs.readdirSync(path.join(main, 'cache')).sort()], before, 'nothing trimmed, nothing added');

  // The control: in one folder, as before, the build is written over and the results are trimmed.
  await play(d, root, 'tr_00000000cc', "the project's build", undefined);
  assert.equal(b0(main), "the project's build");
  assert.ok(runs().filter((n) => !n.endsWith('.tar.gz')).length <= 10);
});

test("w11576: a project's daemon with no sandbox of its own lays no build into the main daemon's player slots", { timeout: 120_000 }, async (t) => {
  const d = tmpDir('w11576-noslot-', t);
  const root = path.join(d, 'root');
  const slot = path.join(root, 'players', 'slot1-0', 'player', 'finalfactory.exe');
  put(slot, "slot1's player");
  await play(d, root, 'tr_00000000dd', "the project's build", timingDirOf({ root, ...FULL }), []);
  assert.equal(fs.readFileSync(slot, 'utf8'), "slot1's player");
});

test("w11576: the main daemon's clean-up takes nothing of a project's timed runs, whose player it cannot see, and says it keeps them", async (t) => {
  const root = tmpDir('w11576-timing-', t);
  const files = ['builds/b0/finalfactory.exe', 'cache/piece', 'runs/tr_00000000aa/log.txt'];
  const project = timingDirOf({ root, ...FULL });
  for (const dir of [path.join(root, 'timing'), project]) for (const f of files) put(path.join(dir, ...f.split('/')), 'x', 40);
  const plan = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [path.join(root, 'tmp')],
    guard: { keep: [], inUse: [], home: path.join(root, 'home') },
    procs: [],
    settings: installLeftoverSettings({}),
    localWork: async () => false,
    low: true,
    critical: true,
    heldMinBytes: 0,
    alive: () => false,
  });
  const taken = plan.items.map((i) => path.relative(root, i.path).replaceAll('\\', '/'));
  assert.ok(taken.includes('timing/builds/b0') && taken.includes('timing/cache/piece'), `the control: its own go: ${taken}`);
  assert.deepEqual(taken.filter((p) => p.startsWith('timing/projects') || p === 'timing'), []);
  assert.ok(plan.held?.some((h) => h.path === path.join(root, 'timing', 'projects')), 'reported as kept');
});

// ---------------------------------------------------------------- 2. editors and caches

const project = (dir: string, version: string) => put(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), `m_EditorVersion: ${version}\n`);
const [OURS, THEIRS, UNUSED] = ['6000.3.2f1', '6000.4.1f1', '6000.0.5f1'];

/** Three installed editors, a sandbox this daemon lists and one only the other daemon made. */
function editors(root: string) {
  const hub = path.join(root, 'Unity', 'Hub', 'Editor');
  for (const v of [OURS, THEIRS, UNUSED]) put(path.join(hub, v, 'Editor', 'Unity.exe'));
  const [ours, theirs] = ['slot1', 'slot2'].map((s) => path.join(root, 'sandboxes', s));
  project(ours, OURS);
  project(theirs, THEIRS);
  const inputs: OwnLeftoverInputs = {
    platform: process.platform,
    home: path.join(root, 'home'),
    guard: { keep: [], inUse: [], home: path.join(root, 'home') },
    slotRoots: [],
    host: 'h',
    alive: () => true,
    clones: [],
    sandboxes: [ours],
    busy: [],
    relax: [],
    editorDirs: [hub],
    procs: [],
  };
  const goes = async (i: OwnLeftoverInputs) => (await planOwnLeftovers(i)).items.map((x) => path.basename(x.path)).sort();
  return { hub, theirs, inputs, goes, roots: { versionRoots: [path.join(root, 'sandboxes')] } };
}

test('w11576: the Unity editor of a sandbox only the other daemon made is needed; with its sandboxes unknown no editor goes', async (t) => {
  const { hub, theirs, inputs, goes, roots } = editors(tmpDir('w11576-editors-', t));
  assert.deepEqual(await goes(inputs), [UNUSED, THEIRS], 'the gap: by the list alone the other one\'s editor is unused');
  assert.deepEqual(await goes({ ...inputs, ...roots }), [UNUSED], 'found on disk, listed or not');
  const unknown = await planOwnLeftovers({ ...inputs, ...roots, sandboxesUnknown: 'the other daemon has not said' });
  assert.deepEqual(unknown.items, []);
  assert.match(unknown.listed.map((l) => l.why).join(), /the other daemon has not said/, 'and it is reported');
  // A root that is there and cannot be read (a file, on every OS) hides sandboxes.
  const file = path.join(path.dirname(theirs), 'not-a-folder');
  put(file);
  assert.deepEqual(await goes({ ...inputs, versionRoots: [file] }), []);
  assert.deepEqual(await goes({ ...inputs, versionRoots: [path.join(hub, 'missing')] }), [UNUSED, THEIRS], 'one that is not there holds none');
});

test('w11576: an editor planned as unused stays when a sandbox needs it by the time it would go', async (t) => {
  const { hub, inputs } = editors(tmpDir('w11576-recheck-', t));
  const item = { path: path.join(hub, THEIRS), rule: 'unity-editor' as const, why: '' };
  const why = (o: object) => ownRecheck({ guard: inputs.guard, busy: [], host: 'h', alive: () => true, procs: async () => [], ...o })(item);
  assert.equal(await why({ versions: async () => new Set([OURS]) }), undefined, 'the control');
  assert.match((await why({ versions: async () => new Set([OURS, THEIRS]) })) ?? '', /uses it now/);
  assert.match((await why({ versions: async () => undefined })) ?? '', /could not be read/);
  assert.equal(await why({ sandboxesUnknown: 'not said' }), 'not said');
});

test("w11576: the daemon hands that clean-up the other daemon's sandboxes, and plans no editor while they are not known", async (t) => {
  const root = tmpDir('w11576-daemons-', t);
  const { hub, theirs } = editors(root);
  const far = path.join(root, 'elsewhere', 'slot3');
  project(far, UNUSED);
  const i = daemon(t, root, 'daemon', { unityEditorRoot: hub });
  i.procs = async () => [];
  const facts = sharedRootFactsFile(path.join(root, 'child'));
  i.sharedRootPeers = () => [{ file: facts }];
  const plan = () => i.ownLeftovers({ keep: [], inUse: [], home: path.join(root, 'home') }).plan();
  const mine = (p: { items: { path: string }[] }) => p.items.map((x) => x.path).filter((x) => x.startsWith(hub));
  assert.deepEqual(mine(await plan()), [], 'no word from the other daemon');
  const word = { at: new Date().toISOString(), project: 'p', pid: 1, connected: true, live: [], sessions: [], folders: [], resumable: [], wakes: [], owners: {}, mayReturn: [] } as SharedRootFacts;
  const pool = [far, theirs].map((p) => ({ id: path.basename(p), path: p, ready: true, editorRunning: false }));
  put(facts, JSON.stringify({ ...word, pool }));
  await new Promise((r) => setTimeout(r, SHARED_ROOT.READ_MS + 20));
  const got = mine(await plan()).map((p) => path.basename(p));
  assert.ok(!got.includes(THEIRS) && !got.includes(UNUSED), `both are used by the other one's sandboxes: ${got}`);
});

test('w11576: when the sandboxes of another daemon count as known', (t) => {
  const file = sharedRootFactsFile(tmpDir('w11576-facts-', t));
  const why = (o: { retired?: boolean; now?: number } = {}) => peerView([{ file, ...(o.retired ? { retired: true } : {}) }], o.now).poolUnknown;
  assert.match(why() ?? '', /has not said/, 'no word');
  assert.match(why({ retired: true }) ?? '', /has not said/, 'one that left without a word');
  const word = { at: new Date().toISOString(), project: 'p', pid: 1, connected: true, live: [], sessions: [], folders: [], resumable: [], wakes: [] };
  put(file, JSON.stringify(word));
  assert.ok(readSharedRootFacts(file), 'the word is read');
  assert.match(why() ?? '', /which sandboxes it has/, 'an older daemon, which names none');
  put(file, JSON.stringify({ ...word, pool: [{ id: 'slot1', path: '/x/slot1', ready: true, editorRunning: false }] }));
  assert.equal(why(), undefined);
  assert.match(why({ now: Date.now() + DAY }) ?? '', /lately/, 'an old word');
  assert.equal(why({ retired: true, now: Date.now() + DAY }), undefined, 'one that left makes no new sandbox');
  assert.deepEqual(peerView([{ file, retired: true }]).places, ['/x/slot1']);
});

test('w11576: the caches of a sandbox this daemon does not list are never taken: the rules look only into listed ones', async (t) => {
  const root = tmpDir('w11576-caches-', t);
  const files = ['Builds/bench-1/a.exe', '.nightly-builds/clips/a.mp4', 'Library/ArtifactDB', 'Temp/a'];
  const [listed, other] = ['slot1', 'slot2'].map((s) => path.join(root, 'sandboxes', s));
  for (const sb of [listed, other]) for (const f of files) put(path.join(sb, ...f.split('/')), 'x', 400);
  const plan = await planInstallLeftovers({
    root,
    sandboxes: [listed],
    tempRoots: [path.join(root, 'tmp')],
    guard: { keep: [], inUse: [], home: path.join(root, 'home') },
    procs: [],
    settings: installLeftoverSettings({}),
    localWork: async () => false,
    low: true,
    critical: true,
    alive: () => false,
  });
  const under = (sb: string) => plan.items.filter((i) => i.path === sb || i.path.startsWith(sb + path.sep)).length;
  assert.ok(under(listed) > 0, 'the control: the listed one is cleaned');
  assert.equal(under(other), 0);
});

// ---------------------------------------------------------------- 3. the host folder

test("w11576: an adopted unknown worker's host folder stays when its program ends; a known one's goes", { timeout: 60_000 }, async (t) => {
  const root = tmpDir('w11576-host-', t);
  const i = daemon(t, root, 'daemon');
  const [KNOWN, OTHER] = ['04aee803', 'e3fcc507'];
  i.portalSessions = new Set([KNOWN]);
  i.welcomed = true;
  assert.ok(i.hostStranger(OTHER) && !i.hostStranger(KNOWN));
  const ends = async (id: string) => {
    const f = hostFiles(path.join(i.hostsRoot, id));
    // Its host is gone: the pid is one no program has.
    put(f.host, JSON.stringify({ hostProtocol: 0, pid: 2 ** 30, startedAt: new Date().toISOString() }));
    put(f.out, '');
    put(path.join(f.dir, 'host.log'), 'what it did');
    const s = i.hostedSession({ id, title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 }, 0, { e: { spec: { cwd: root } } });
    assert.equal(s.adopt(), false);
    await s.settled();
    return fs.existsSync(path.join(f.dir, 'host.log'));
  };
  assert.equal(await ends(KNOWN), false, 'the control');
  assert.equal(await ends(OTHER), true, 'its log is still there');
});

test('w11576: a kept host folder does not hinder the worker: its next start begins a clean one', { timeout: 60_000 }, async (t) => {
  const root = tmpDir('w11576-again-', t);
  const s = new HostedSession({ id: 'sess', title: 't', kind: 'worker', status: 'idle', pendingPermissions: [], turns: 0 } as never, 0, {
    root,
    out: () => {},
    events: new EventEmitter(),
    handlers: () => ({}),
    spec: () => ({ cwd: root }) as never,
    editorUp: () => undefined,
    changed: () => {},
    log: () => {},
    stranger: () => 'unknown here',
    launch: () => 2 ** 30,
  } as never);
  const f = hostFiles(path.join(root, 'sess'));
  put(f.host, JSON.stringify({ hostProtocol: 0, pid: 2 ** 30, startedAt: new Date().toISOString() }));
  put(path.join(f.dir, 'old.log'));
  s.adopt();
  await s.settled();
  assert.ok(fs.existsSync(path.join(f.dir, 'old.log')));
  s.send('go on', 'orchestrator');
  await s.flushed();
  assert.ok(!fs.existsSync(path.join(f.dir, 'old.log')));
  assert.match(fs.readFileSync(f.in, 'utf8'), /go on/);
  await s.endNow('the test is over');
});

// ---------------------------------------------------------------- the test runs (w11632)

test("w11632: of two daemons on one worker root, only the full-profile child sends the root's test runs", async (t) => {
  const root = tmpDir('w11632-', t);
  type Sender = { ws: object; children: object; send(m: { type: string }): void; testHistoryTick(): void; testHistory: { ack(sandbox: string, file: string, ok: boolean): Promise<void> } };
  const sent: string[] = [];
  const linked = (who: string, extra: object, full: boolean) => {
    const d = daemon(t, root, who, extra) as unknown as Sender;
    d.ws = { readyState: 1, close() {}, terminate() {}, removeAllListeners() {} };
    if (who === 'hub') d.children = { hasFullProfile: () => full, stopAll() {}, stop() {} };
    d.send = (m) => void sent.push(`${who}: ${m.type}`);
    return d;
  };
  const looked = async () => {
    for (let i = 0; i < 100 && !sent.length; i++) await new Promise((r) => setTimeout(r, 20));
  };
  put(path.join(root, 'test-history', 'slot1', '20261226T101500123Z-0a1b2c3d.json'), '{}');

  const parent = linked('hub', {}, true);
  parent.testHistoryTick();
  await new Promise((r) => setTimeout(r, 300));
  assert.deepEqual(sent, [], "the hub's daemon leaves them");
  linked('final-factory', FULL, false).testHistoryTick();
  await looked();
  assert.deepEqual(sent, ['final-factory: test_history']);

  // A machine with no daemon of the cell's: the hub gets them, and passes them on.
  sent.length = 0;
  parent.children = { ...parent.children, hasFullProfile: () => false };
  parent.testHistoryTick();
  await looked();
  assert.deepEqual(sent, ['hub: test_history']);
});
