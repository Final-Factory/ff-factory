// w8913 S3 (docs/multi-project.md §3, §4.4, §5, §12 "The child daemon"; review F12, F13): a worker's own daemon (the parent)
// runs one child daemon per other project its machine is assigned to. These tests start real daemons in this process against
// a real portal (MachineManager on loopback), with the child's process faked: the fake spawn builds the child's Daemon from
// the daemon.json the parent wrote, as machine/daemon.ts's entry point does.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { SpawnOptions } from 'node:child_process';
import { CHILDREN, ChildDaemons, childConfig, childEnv, childFiles, childRootOf, childrenFile, inside, lockSecrets, readChildren, type ChildProc } from './childDaemons.ts';
import { childFenceFile, readChildFence } from './childFence.ts';
import { readFenceMode, writeReadFenceMode } from './readFence.ts';
import { Admission, readChannel, type MachineHolds } from './childAdmission.ts';
import { Daemon, RECONNECT_MS, readToken, withRootDefaults, type DaemonConfig, type Probes } from './daemon.ts';
import { hostFolders, hostsDir } from './agentHost.ts';
import { sameRoot } from './leftovers.ts';
import { fenceFor } from '../server/workerFence.ts';
import type { LaunchSpec } from '../server/launch.ts';
import { carriesFence } from './childRuns.ts';
import { Store } from '../server/store.ts';
import { SessionManager, type SessionHandle, type SessionSink } from '../server/sessions.ts';
import { MachineManager, issueMachineToken, revokeMachineToken } from '../server/machines.ts';
import { machineCredential, type CellMachineDeps } from '../server/cellMachines.ts';
import { PROTOCOL_VERSION, type FromDaemon, type ToDaemon } from '../server/machineProtocol.ts';
import type { Config } from '../server/config.ts';
import type { HostStats, PermissionMode, SessionInfo } from '../shared/types.ts';
import { tmpDir } from '../server/testTmp.ts';

process.env.FF_UNITY_SLOTS = tmpDir('w8913-slots-');

const REPO = path.resolve(import.meta.dirname, '..');
const SCRIPT = path.join(REPO, 'machine', 'daemon.ts');
/** What a daemon says it runs (machine/daemon.ts readVersion): the parent and its child run the same code here. */
const VERSION = (() => {
  try {
    return fs.readFileSync(path.join(REPO, 'machine', 'VERSION'), 'utf8').trim();
  } catch {
    return `protocol ${PROTOCOL_VERSION}`;
  }
})();

const until = async (what: string, cond: () => boolean, ms = 20_000, more = () => '') => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}${more()}`);
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** An agent that answers "echo <text>", or stays mid-turn for a text starting "long". */
class FakeAgent implements SessionHandle {
  info: SessionInfo;
  live = false;
  lastFrom: 'human' | 'orchestrator' | 'system' = 'human';
  private readonly sink: SessionSink;
  private readonly events: EventEmitter;
  constructor(info: SessionInfo, sink: SessionSink, _o: unknown, events: EventEmitter) {
    this.info = info;
    this.sink = sink;
    this.events = events;
  }
  send(text: string, from: 'human' | 'orchestrator' | 'system' = 'human', uuid = 'u') {
    this.live = true;
    this.sink.append(this.info.id, { kind: 'user', text, from, uuid, images: [] });
    this.info.status = 'running';
    this.info.turnOpenSince ??= new Date().toISOString();
    this.sink.putSession(this.info);
    if (text.startsWith('long')) return uuid;
    setTimeout(() => {
      this.sink.append(this.info.id, { kind: 'assistant', text: `echo ${text}` });
      Object.assign(this.info, { status: 'idle', turnOpenSince: undefined, turns: this.info.turns + 1 });
      this.sink.putSession(this.info);
      this.events.emit('result', this, 'success');
      this.events.emit('turnEnd', this, `echo ${text}`);
    }, 20);
    return uuid;
  }
  async interrupt() {}
  async setMode(m: PermissionMode) {
    this.info.permissionMode = m;
  }
  stop(onPurpose = true) {
    if (!this.live) return;
    this.live = false;
    this.info.status = 'stopped';
    if (onPurpose) this.info.turnOpenSince = undefined;
    this.sink.putSession(this.info);
    this.events.emit('ended', this);
  }
  decide() {
    return false;
  }
}

const STATS: HostStats = { hostname: 'mx', platform: 'test', cpuModel: 'x', cpuCount: 4, loadPct: 1, memTotalBytes: 2 ** 30, memFreeBytes: 2 ** 29, memUsedBytes: 2 ** 29 };
const PROBES: Probes = { stats: async () => STATS, usage: async () => ({ account: { email: 'x@example.com', plan: 'Claude Max' }, reply: {} }) } as unknown as Probes;

/** A portal on loopback (a project's cell, or the hub), recording the paths daemons dialled. */
async function portal(t: { after: (fn: () => void | Promise<void>) => void }, name: string) {
  const dataDir = tmpDir(`w8913-${name}-`, t);
  const cfg = { dataDir, limits: { maxSessions: 6 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  const dialled: string[] = [];
  const server = http.createServer();
  server.on('upgrade', (req, socket, head) => {
    dialled.push(req.url ?? '');
    // The hub's cell proxy takes /p/<id>/machine to the cell's /machine (server/cellProxy.ts); this stands in for both.
    mm.upgrade(req, socket, head, '127.0.0.1');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  t.after(async () => {
    server.closeAllConnections();
    server.close();
    store.flush();
    await store.saved();
  });
  return { dataDir, store, sessions, mm, url, dialled };
}

/** The cell's credential calls (server/index.ts cellMachineDeps), against a portal. */
function cellDeps(p: Awaited<ReturnType<typeof portal>>, project: string): CellMachineDeps {
  return {
    has: (id) => p.store.machines.has(id),
    register: (id, cap) => p.mm.register({ id, host: id, purpose: `assigned to ${project} by the hub`, status: 'ready', repoPath: '', home: '', portalUrl: p.url, noSsh: true, agentLimit: cap }).token,
    issue: (id) => issueMachineToken(p.dataDir, id),
    revoke: (id) => revokeMachineToken(p.dataDir, id),
    log: () => undefined,
  };
}

/** A child process that is a Daemon in this process, built from the daemon.json its parent wrote (as the entry point does). */
function daemonSpawn(made: { args: string[]; opts: SpawnOptions; d: Daemon; proc: ChildProc }[]) {
  return (_cmd: string, args: string[], opts: SpawnOptions): ChildProc => {
    const file = args[args.length - 1];
    const cfg: DaemonConfig = withRootDefaults({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as DaemonConfig), configFile: file });
    cfg.token = readToken(cfg);
    // A child always wants its fence, and Windows' needs a program to make the Low copy of: node stands in for claude (w11713).
    Object.assign(cfg, { claude: process.platform === 'win32' ? process.execPath : 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null });
    const d = new Daemon(cfg, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES);
    d.start();
    const ev = new EventEmitter();
    let gone = false;
    const end = () => {
      if (gone) return;
      gone = true;
      d.shutdown();
      setImmediate(() => ev.emit('exit', 0, null));
    };
    const proc = { pid: 4242, stdin: { end }, kill: () => end(), once: (n: string, f: (...a: unknown[]) => void) => ev.once(n, f) } as unknown as ChildProc;
    made.push({ args, opts, d, proc });
    return proc;
  };
}

/** A process that only records what was asked of it. */
function fakeSpawn(made: { args: string[]; opts: SpawnOptions; stdinEnded: boolean; exit: (code?: number) => void }[]) {
  return (_cmd: string, args: string[], opts: SpawnOptions): ChildProc => {
    const ev = new EventEmitter();
    const rec = { args, opts, stdinEnded: false, exit: (code = 0) => ev.emit('exit', code, null) };
    made.push(rec);
    return {
      pid: 1000 + made.length,
      stdin: { end: () => ((rec.stdinEnded = true), setImmediate(() => rec.exit(0))) },
      kill: () => rec.exit(1),
      once: (n: string, f: (...a: unknown[]) => void) => ev.once(n, f),
    } as unknown as ChildProc;
  };
}

const parentCfg = (root: string, url: string): DaemonConfig =>
  withRootDefaults({ portalUrl: url, id: 'mx', token: '', root, repoPath: path.join(root, 'repo'), workerFence: 'seatbelt', claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, cleanup: { everyMinutes: 0, softFreeGB: 0 } } as DaemonConfig);

const shorten = (t: { after: (fn: () => void) => void }, o: Partial<typeof CHILDREN>) => {
  const was = { ...CHILDREN };
  Object.assign(CHILDREN, o);
  t.after(() => Object.assign(CHILDREN, was));
};

test("a child's root is a sibling of the parent's, never inside it; its daemon folder, temp, token and mailbox are its own; Final Factory has none", () => {
  for (const [platform, parent, want] of [
    ['linux', '/home/u/ffw', '/home/u/ff-wingman'],
    ['darwin', '/Users/u/ffw/', '/Users/u/ff-wingman'],
  ] as const) {
    if (path.sep !== '/') continue;
    assert.equal(childRootOf(parent, 'wingman', platform), want);
  }
  if (process.platform === 'win32') {
    assert.equal(childRootOf('F:\\ffw', 'wingman', 'win32'), 'F:\\ff-wingman');
    assert.throws(() => childRootOf('F:\\', 'wingman', 'win32'), /a drive's root/);
  }
  assert.throws(() => childRootOf(path.resolve('/x/ffw'), 'final-factory'), /no child daemon for project "final-factory"/);
  assert.throws(() => childRootOf(path.resolve('/x/ffw'), '../evil'), /no child daemon/);
  assert.throws(() => childRootOf(path.resolve('/x/ffw'), 'Wingman'), /no child daemon/);
  // A parent root named ff-<project> would be its own child's root: refused, never shared.
  assert.throws(() => childRootOf(path.resolve('/x/ff-wingman'), 'wingman'), /inside the worker root/);
  assert.equal(inside('F:\\FFW\\tmp', 'f:\\ffw', 'win32'), true);
  assert.equal(inside('F:\\ffw-2', 'F:\\ffw', 'win32'), false, 'whole folder names, not a prefix');

  const parentRoot = path.resolve('/w/ffw');
  const parent = parentCfg(parentRoot, 'https://hub.example');
  const root = childRootOf(parentRoot, 'wingman');
  const child = withRootDefaults(childConfig({ ...parent, pathFence: 'on', updateOrigin: { url: 'https://hub.example/app.git', branch: 'main' } } as DaemonConfig, 'wingman', 3, root));
  assert.equal(child.root, root);
  assert.equal(child.appDir, path.join(root, 'daemon'), 'its own app folder');
  assert.equal(child.appDir, childFiles(root).appDir);
  assert.equal(child.tokenFile, childFiles(root).token);
  assert.equal(child.repoPath, path.join(root, 'repo'));
  assert.equal(child.portalUrl, 'https://hub.example/p/wingman');
  assert.equal(child.id, 'mx', 'the same machine, to its own cell');
  assert.equal(child.token, '', 'the credential is in its token file only');
  assert.equal(child.parentAdmission, childFiles(root).channel);
  assert.equal(child.project, 'wingman');
  assert.equal(child.sandboxes?.maxAgents, 3);
  assert.equal(child.sandboxes?.maxUnity, 0, 'light folders only: no Unity editor of its own');
  assert.equal(child.workerFence, 'seatbelt', "the machine's fence");
  assert.equal(child.pathFence, 'on');
  assert.deepEqual(child.updateOrigin, { url: 'https://hub.example/app.git', branch: 'main' });
  assert.equal(child.tray, false);
  assert.equal(child.leftovers, false, "the reaper reads the whole machine: the parent's alone");
  assert.equal(child.cleanup?.everyMinutes, 0);
  for (const k of ['runnerPlace', 'runnerStart', 'benchQuiet', 'ciHookInstall', 'licenseClientHeal'] as const) assert.equal((child as unknown as Record<string, string>)[k], 'off', `${k}: machine-wide, the parent's`);
  // Nothing of the child's is in the parent's root, and nothing of the parent's in the child's.
  for (const p of [child.root, child.appDir, child.tempDir, child.tokenFile, child.unitySlotsDir, child.repoPath, child.sandboxes?.root, child.parentAdmission, hostsDir(child.appDir!)]) {
    assert.ok(p && inside(p, root) && !inside(p, parentRoot), `${p} is the child's`);
  }
  for (const p of [parent.appDir, parent.tempDir, parent.tokenFile, parent.unitySlotsDir, parent.repoPath, hostsDir(parent.appDir!)]) {
    assert.ok(p && !inside(p, root), `${p} is the parent's`);
  }
});

test("a child's environment names nothing of the parent's root or settings; its temp folder is its own", () => {
  const parentRoot = path.resolve('/w/ffw');
  const root = childRootOf(parentRoot, 'wingman');
  const d = path.delimiter;
  const env = childEnv(
    {
      FF_WORKER_ROOT: parentRoot,
      FF_UNITY_SLOTS: path.join(parentRoot, 'players'),
      CLAUDE_CONFIG_DIR: path.join(parentRoot, 'claude'),
      CARGO_HOME: path.join(parentRoot, 'cache', 'cargo'),
      PATH: [path.join(parentRoot, 'bin'), path.resolve('/usr/bin')].join(d),
      TEMP: path.join(parentRoot, 'tmp'),
      HOME: path.resolve('/home/u'),
      LANG: 'en_US.UTF-8',
      FF_ABANDONED_GIT: 'off',
      FF_ABANDONED_GIT_FILES: 'delete',
    },
    parentRoot,
    root,
    process.platform,
  );
  assert.equal(env.FF_ABANDONED_GIT, 'off', "the computer's off switch holds for its project daemons (w11147)");
  assert.equal(env.FF_ABANDONED_GIT_FILES, 'delete');
  assert.equal(env.FF_WORKER_ROOT, undefined);
  assert.equal(env.FF_UNITY_SLOTS, undefined);
  assert.equal(env.CLAUDE_CONFIG_DIR, undefined, 'its entry point sets its own (<root>/claude)');
  assert.equal(env.CARGO_HOME, undefined);
  assert.equal(env.PATH, path.resolve('/usr/bin'));
  assert.equal(env.TEMP, childFiles(root).tmp);
  assert.equal(env.HOME, path.resolve('/home/u'));
  assert.equal(env.LANG, 'en_US.UTF-8');
});

test('Seatbelt (macOS) takes the child\'s root as its write root, not the parent\'s', () => {
  const parentRoot = path.resolve('/Users/u/ffw');
  const root = childRootOf(parentRoot, 'wingman');
  const cfg = withRootDefaults(childConfig(parentCfg(parentRoot, 'https://hub.example'), 'wingman', 2, root));
  // As the daemon calls it (machine/daemon.ts), on a Mac.
  const fence = fenceFor({ setting: cfg.workerFence, root: cfg.root, home: path.resolve('/Users/u'), workFolders: [cfg.tempDir, cfg.sandboxes?.root], platform: 'darwin', exists: () => true, getconf: () => '/var/folders/x' });
  assert.ok(fence, 'fenced');
  assert.equal(fence.root, path.resolve(root));
  assert.ok(!inside(fence.root, parentRoot));
  const parentFence = fenceFor({ setting: 'seatbelt', root: parentRoot, home: path.resolve('/Users/u'), platform: 'darwin', exists: () => true, getconf: () => '/var/folders/x' });
  assert.ok(parentFence && !inside(root, parentFence.root), "the parent's workers cannot write the child's root");
});

test("the parent's reaper and host watch leave a child's agents alone, and the child's leave the parent's", () => {
  const parentRoot = path.resolve('/w/ffw');
  const root = childRootOf(parentRoot, 'wingman');
  // machine/leftovers.ts: a process is the reaper's only with its own root's FF_WORKER_ROOT (the child's agents get the
  // child's root from its own entry point, since childEnv drops the parent's).
  for (const platform of ['win32', 'darwin', 'linux'] as const) {
    assert.equal(sameRoot(root, parentRoot, platform), false, platform);
    assert.equal(sameRoot(parentRoot, root, platform), false, platform);
  }
  // machine/hostWatch.ts watches hostFolders(<appDir>/hosts): each daemon's own.
  const tmp = tmpDir('w8913-hosts-');
  const parentHosts = hostsDir(path.join(tmp, 'ffw', 'daemon'));
  const childHosts = hostsDir(childFiles(childRootOf(path.join(tmp, 'ffw'), 'wingman')).appDir);
  fs.mkdirSync(path.join(parentHosts, 'p-1'), { recursive: true });
  fs.mkdirSync(path.join(childHosts, 'c-1'), { recursive: true });
  assert.deepEqual(hostFolders(parentHosts).map((h) => h.sessionId), ['p-1']);
  assert.deepEqual(hostFolders(childHosts).map((h) => h.sessionId), ['c-1']);
});

test('no project assigned: start() writes nothing, starts nothing and listens on nothing; the parent decides its starts as before', async (t) => {
  const tmp = tmpDir('w8913-none-', t);
  const root = path.join(tmp, 'ffw');
  fs.mkdirSync(root);
  const made: Parameters<typeof fakeSpawn>[0] = [];
  const logs: string[] = [];
  const sent: FromDaemon[] = [];
  const kids = new ChildDaemons({ cfg: parentCfg(root, 'http://127.0.0.1:1'), appDir: path.join(root, 'daemon'), script: SCRIPT, nodeArgs: [], version: VERSION, holds: () => ({ total: 4, parentUsed: 0 }), send: (m) => sent.push(m), log: (l) => logs.push(l), spawn: fakeSpawn(made), lockSecrets: async () => assert.fail('no secrets folder') });
  const before = fs.readdirSync(tmp);
  await kids.start();
  await kids.sync([], ['wingman']);
  await kids.unassign('wingman');
  await kids.stopAll();
  assert.deepEqual(fs.readdirSync(tmp), before, 'no sibling root');
  assert.deepEqual(fs.readdirSync(root), [], 'nothing in the parent root, not even its daemon folder');
  assert.equal(made.length, 0);
  assert.deepEqual(logs, []);
  assert.deepEqual(sent, [{ type: 'project_unassigned', project: 'wingman' }], 'an unassign of what is not here is answered, so the hub can finish (w11545)');
  assert.equal(kids.active(), false);
  assert.equal(kids.admission.parentRefusal(99, 1, Date.now()), undefined);
});

test("no project assigned, a whole daemon: its hello says it can run children, the hub's sync lists none, and nothing on the machine changes", async (t) => {
  const hub = await portal(t, 'hub');
  const asked: string[] = [];
  hub.mm.projectsFor = (id) => (asked.push(id), []);
  const { token } = hub.mm.register({ id: 'mx', host: 'mx', purpose: 'unused', status: 'ready', repoPath: '', home: '', portalUrl: hub.url, noSsh: true });
  const tmp = tmpDir('w8913-whole-', t);
  const root = path.join(tmp, 'ffw');
  fs.mkdirSync(root);
  RECONNECT_MS.value = 200;
  t.after(() => (RECONNECT_MS.value = 2000));
  const cfg = withRootDefaults({ portalUrl: hub.url, id: 'mx', token, root, repoPath: path.join(root, 'repo'), claude: 'no-such-claude', pinnedClaude: 'off', maxEventsFile: null, cleanup: { everyMinutes: 0, softFreeGB: 0 }, unitySlotsDir: path.join(root, 'slots') } as DaemonConfig);
  const d = new Daemon(cfg, (i, s, o, e) => new FakeAgent(i, s, o, e), PROBES);
  const sends: ToDaemon[] = [];
  const handle = (d as unknown as { onMessage(m: ToDaemon): unknown }).onMessage.bind(d);
  (d as unknown as { onMessage(m: ToDaemon): unknown }).onMessage = (m: ToDaemon) => (sends.push(m), handle(m));
  d.start();
  t.after(async () => {
    d.shutdown();
    await d.exitWhenWritten();
  });
  await until('online', () => hub.mm.isOnline('mx') && (d as unknown as { welcomed: boolean }).welcomed);
  await until('the sync', () => sends.some((m) => m.type === 'project_sync'));
  assert.deepEqual(asked, ['mx']);
  assert.deepEqual(sends.find((m) => m.type === 'project_sync'), { type: 'project_sync', projects: [], gone: [] });
  assert.ok(d.children, 'a root install can run children');
  assert.equal(d.children.active(), false);
  assert.deepEqual(d.children.projects(), []);
  assert.equal(fs.existsSync(childrenFile(cfg.appDir!)), false, 'no children.json');
  assert.deepEqual(fs.readdirSync(tmp), ['ffw'], 'no child root beside it');
  assert.equal(fs.existsSync(path.join(root, 'secrets', 'parent-admission.json')), false);
  // Its own starts: no admission over children (parentRefusal is never asked while it has none).
  assert.equal(d.children.admission.ids().length, 0);
});

test("assign: the cell's credential, the child's daemon.json and secrets, the child dials <hub>/p/<id> and is accepted; the parent's admission decides its starts; unassign stops it and leaves its folder", async (t) => {
  shorten(t, { ROLLOUT_MS: 4_000 });
  RECONNECT_MS.value = 200;
  t.after(() => (RECONNECT_MS.value = 2000));
  const cell = await portal(t, 'cell');
  // The cell's sessions run in a folder of the child's, as a standing agent's.
  const tmp = tmpDir('w8913-assign-', t);
  const parentRoot = path.join(tmp, 'ffw');
  fs.mkdirSync(parentRoot);
  const root = childRootOf(parentRoot, 'wingman');
  const work = path.join(root, 'standing');
  cell.mm.hooks = {
    specFor: (info) => ({ cwd: work, settingSources: [], append: '', strictMcp: true, guard: { id: 'x', ownPath: work, protectedPaths: [], gameRepos: [] }, model: info.model }),
    handlersFor: () => ({}),
  };

  // The hub asks the cell for the machine's credential (POST /internal/machine-credential).
  const issued = machineCredential(cellDeps(cell, 'wingman'), 'wingman', { machine: 'mx', action: 'issue', cap: 2 });
  assert.equal(issued.status, 200);
  const token = String(issued.body.token);

  const made: Parameters<typeof daemonSpawn>[0] = [];
  const sent: FromDaemon[] = [];
  const logs: string[] = [];
  const holds: MachineHolds = { total: 3, parentUsed: 0 };
  const locked: string[] = [];
  const kids = new ChildDaemons({
    cfg: { ...parentCfg(parentRoot, cell.url), childFenceMode: 'on', childGithubMode: 'warn', childRuleModes: { wingman: { childGithubMode: 'on' } }, projectsWithoutSocketFence: true },
    appDir: path.join(parentRoot, 'daemon'),
    script: SCRIPT,
    nodeArgs: ['--no-warnings'],
    version: VERSION,
    holds: () => holds,
    send: (m) => sent.push(m),
    log: (l) => logs.push(l),
    spawn: daemonSpawn(made),
    lockSecrets: async (dir) => {
      locked.push(dir);
      fs.mkdirSync(dir, { recursive: true });
    },
    env: { FF_WORKER_ROOT: parentRoot, PATH: process.env.PATH ?? '', GH_TOKEN: 'the-computers-own' },
  });
  t.after(() => kids.stopAll());

  await kids.assign('wingman', 2, 1, token);
  const f = childFiles(root);
  assert.equal(made.length, 1);
  assert.deepEqual(made[0].args, ['--no-warnings', SCRIPT, f.config], 'node <its own app folder>/machine/daemon.ts <its daemon.json>');
  assert.equal(made[0].opts.cwd, REPO);
  assert.deepEqual(made[0].opts.stdio?.slice(0, 1), ['pipe'], 'its stdin is how its parent stops it');
  assert.equal((made[0].opts.env as Record<string, string>).FF_WORKER_ROOT, undefined);
  assert.equal((made[0].opts.env as Record<string, string>).GH_TOKEN, undefined, "the project's own rule goes before the computer's");
  assert.ok(logs.some((l) => /project wingman: its own rules.*childGithubMode on/.test(l)), logs.join('\n'));
  assert.deepEqual(locked, [f.secrets], 'the secrets folder locked before the credential is in it');
  assert.equal(fs.readFileSync(f.token, 'utf8').trim(), token);
  assert.ok(!logs.some((l) => l.includes(token)), 'the credential is never logged');
  assert.ok(!fs.readFileSync(f.config, 'utf8').includes(token), "nor in the child's daemon.json");
  assert.ok(!fs.readFileSync(childrenFile(path.join(parentRoot, 'daemon')), 'utf8').includes(token), 'nor in children.json');
  assert.deepEqual(readChildren(childrenFile(path.join(parentRoot, 'daemon'))).map((r) => [r.project, r.cap, r.reserve]), [['wingman', 2, 1]]);
  assert.ok(readChannel(f.channel)?.url.startsWith('http://127.0.0.1:'));

  // The child dials its cell through the hub's /p/<id> and its credential is accepted.
  await until('the child online at its cell', () => cell.mm.isOnline('mx') && (made[0].d as unknown as { welcomed: boolean }).welcomed);
  assert.ok(cell.dialled.includes('/p/wingman/machine'), cell.dialled.join(', '));
  assert.equal(made[0].d.children, undefined, 'a child runs no children of its own');

  // Its rollout came through: it said hello on the parent's version (no failure after the rollout wait).
  await new Promise((r) => setTimeout(r, CHILDREN.ROLLOUT_MS + 500));
  assert.deepEqual(sent.filter((m) => m.type === 'project_rollout'), [], sent.map((m) => JSON.stringify(m)).join('\n'));

  // The parent paused: the child's start is refused by the parent's admission and goes back to the cell's queue.
  holds.paused = 'paused from the tray';
  const a = cell.mm.createSession('mx', { kind: 'standing', title: 'a', permissionMode: 'default' });
  cell.sessions.send(a.info.id, 'hello');
  await until('requeued', () => cell.sessions.queued().some((q) => q.id === a.info.id), 20_000, () => `: ${JSON.stringify([a.info, cell.sessions.queued()])}\n${logs.slice(-15).join('\n')}`);
  assert.match(cell.sessions.queued().find((q) => q.id === a.info.id)!.why, /^mx is paused: paused from the tray$/);
  assert.notEqual(a.info.status, 'error');

  // Running: admitted. The machine's total (3) with the parent's 2 leaves one: a second start of the child is refused.
  delete holds.paused;
  holds.parentUsed = 2;
  const b = cell.mm.createSession('mx', { kind: 'standing', title: 'b', permissionMode: 'default' });
  cell.sessions.send(b.info.id, 'long task');
  await until('b mid-turn', () => b.info.status === 'running' && b.live);
  assert.equal(kids.admission.used('wingman', Date.now()), 1);
  // w11548: the cell sent it without a sandbox; the child runs it inside its root and this OS's fence.
  const kid = made[0].d as unknown as { entries: Map<string, { spec: LaunchSpec }>; low?: unknown; runSpec(i: { id: string }, s: LaunchSpec): LaunchSpec };
  const ran = kid.entries.get(b.info.id)!.spec;
  assert.equal(ran.cwd, path.join(root, 'sandboxes', ran.sandbox!));
  assert.match(ran.sandbox!, /^own-/);
  assert.ok(carriesFence(kid.runSpec({ id: b.info.id }, ran), !!kid.low, process.platform));
  const c = cell.mm.createSession('mx', { kind: 'standing', title: 'c', permissionMode: 'default' });
  cell.sessions.send(c.info.id, 'hello');
  await until('c requeued', () => cell.sessions.queued().some((q) => q.id === c.info.id));
  assert.match(cell.sessions.queued().find((q) => q.id === c.info.id)!.why, /every project's together \(its total 3\)/);

  // Unassign: the child stops (its stdin ends), leaves its cell, and its folder stays.
  await kids.unassign('wingman');
  await until('the child offline', () => !cell.mm.isOnline('mx'));
  assert.equal(kids.active(), false);
  assert.deepEqual(readChildren(childrenFile(path.join(parentRoot, 'daemon'))), []);
  assert.ok(fs.existsSync(f.config) && fs.existsSync(f.token), 'its folder stays');
  assert.equal(made.length, 1, 'not started again');
  // The cell revokes the credential: the child, were it started by hand, is refused.
  assert.deepEqual(machineCredential(cellDeps(cell, 'wingman'), 'wingman', { machine: 'mx', action: 'revoke' }).body, { ok: true, revoked: true });
  assert.equal(cell.mm.authenticate(`Bearer ${token}`), undefined);
});

test('the parent keeps its children: a backoff restart after a crash, a restart on a new credential, again at its own start on new code, a failed rollout for that project only, and stopped with it', async (t) => {
  shorten(t, { BACKOFF_MS: 40, ROLLOUT_MS: 300 });
  const tmp = tmpDir('w8913-keep-', t);
  const root = path.join(tmp, 'ffw');
  fs.mkdirSync(root);
  const made: Parameters<typeof fakeSpawn>[0] = [];
  const sent: FromDaemon[] = [];
  const deps = { cfg: parentCfg(root, 'https://hub.example'), appDir: path.join(root, 'daemon'), script: SCRIPT, nodeArgs: [], version: 'v2', holds: () => ({ total: 4, parentUsed: 0 }), send: (m: FromDaemon) => sent.push(m), log: () => undefined, spawn: fakeSpawn(made), lockSecrets: async (dir: string) => void fs.mkdirSync(dir, { recursive: true }) };
  const kids = new ChildDaemons(deps);
  t.after(() => kids.stopAll());
  await kids.assign('wingman', 2, 1, 'tok-1');
  await kids.assign('gizmo', 1, 0, 'tok-2');
  assert.equal(made.length, 2);

  // wingman's child says hello on the parent's version; gizmo's says none: gizmo's rollout fails, wingman's does not.
  kids.reported('wingman', { counted: [], linked: true, version: 'v2' });
  await until('the rollout wait', () => sent.length > 0, 5_000);
  await new Promise((r) => setTimeout(r, 100));
  assert.deepEqual(sent.map((m) => m.type === 'project_rollout' && [m.project, m.ok]), [['gizmo', false]]);
  // Its hello later: its recovery is said.
  kids.reported('gizmo', { counted: [], linked: true, version: 'v2' });
  assert.deepEqual(sent.at(-1), { type: 'project_rollout', project: 'gizmo', ok: true });
  // A child on another version than its parent's is a failed rollout too.
  kids.reported('gizmo', { counted: [], linked: true, version: 'v1' });
  assert.match((sent.at(-1) as { why?: string }).why ?? '', /says hello on v1, not the parent's v2/);

  // w8913 S4: the census each beat carries: per project, its agents mid-turn (the child's count), its share, and whether it runs.
  kids.admission.report('wingman', ['s1', 's2']);
  assert.deepEqual(kids.occupancy(), [
    { project: 'wingman', workers: 2, cap: 2, reserve: 1, running: true },
    { project: 'gizmo', workers: 0, cap: 1, reserve: 0, running: true },
  ]);
  kids.admission.report('wingman', []);

  // A crash: started again after the backoff.
  made[0].exit(1);
  await until('restarted', () => made.length === 3, 5_000);
  assert.deepEqual(made[2].args, made[0].args);
  // A new credential: the running child is stopped and started again at once.
  await kids.assign('wingman', 3, 1, 'tok-3');
  assert.equal(made[2].stdinEnded, true);
  await until('restarted on its new credential', () => made.length === 4, 5_000);
  assert.equal(fs.readFileSync(childFiles(childRootOf(root, 'wingman')).token, 'utf8').trim(), 'tok-3');
  assert.equal((JSON.parse(fs.readFileSync(childFiles(childRootOf(root, 'wingman')).config, 'utf8')) as DaemonConfig).sandboxes?.maxAgents, 3);

  // The hub's sync at a welcome: a project no longer listed stops; a changed share is taken; one the parent lacks is said.
  // w11567: a list cut short ends nothing; only a project named as gone stops, and one in both lists stays.
  for (const gone of [undefined, [], ['other'], 'gizmo' as unknown as string[]]) await kids.sync([], gone);
  assert.deepEqual(kids.projects().map((r) => r.project).sort(), ['gizmo', 'wingman']);
  assert.equal(made[1].stdinEnded, false, "gizmo's child runs on");
  await kids.sync([{ project: 'wingman', cap: 2, reserve: 2 }, { project: 'newone', cap: 2, reserve: 1 }], ['gizmo', 'wingman']);
  assert.deepEqual(kids.projects().map((r) => [r.project, r.cap, r.reserve]), [['wingman', 2, 2]]);
  assert.equal(made[1].stdinEnded, true, "gizmo's child stopped");
  assert.ok(sent.some((m) => m.type === 'project_rollout' && m.project === 'newone' && /assign it again/.test(m.why ?? '')));
  assert.ok(sent.some((m) => m.type === 'project_unassigned' && m.project === 'gizmo'));

  // The parent stops: its children with it. It starts again (an update): its children again, from children.json, with a
  // new admission token.
  const channel = readChannel(childFiles(childRootOf(root, 'wingman')).channel)!;
  await kids.stopAll();
  assert.equal(made[3].stdinEnded, true);
  const again = new ChildDaemons(deps);
  t.after(() => again.stopAll());
  await again.start();
  assert.equal(made.length, 5);
  assert.deepEqual(made[4].args, made[0].args);
  assert.notEqual(readChannel(childFiles(childRootOf(root, 'wingman')).channel)!.token, channel.token);
  assert.equal(again.admission.ids().join(), 'wingman');
  await again.stopAll();
  assert.equal(made.length, 5, 'stopped on purpose: not started again');
});

test('assign refuses what it cannot take, and says so to the hub: Final Factory, no root, a bad share, no credential', async (t) => {
  const tmp = tmpDir('w8913-refuse-', t);
  const root = path.join(tmp, 'ffw');
  const sent: FromDaemon[] = [];
  const made: Parameters<typeof fakeSpawn>[0] = [];
  const mk = (cfg: DaemonConfig) => new ChildDaemons({ cfg, appDir: path.join(root, 'daemon'), script: SCRIPT, nodeArgs: [], version: 'v', holds: () => ({ total: 4, parentUsed: 0 }), send: (m) => sent.push(m), log: () => undefined, spawn: fakeSpawn(made), lockSecrets: async (d) => void fs.mkdirSync(d, { recursive: true }) });
  const kids = mk(parentCfg(root, 'https://hub.example'));
  await kids.assign('final-factory', 2, 1, 'tok');
  await kids.assign('wingman', 0, 0, 'tok');
  await kids.assign('wingman', 2, 3, 'tok');
  await kids.assign('wingman', 2, 1, '');
  await mk({ portalUrl: 'x', id: 'mx', token: 't', repoPath: tmp } as DaemonConfig).assign('wingman', 2, 1, 'tok');
  assert.equal(made.length, 0);
  assert.deepEqual(
    sent.map((m) => m.type === 'project_rollout' && m.ok === false && m.project),
    ['final-factory', 'wingman', 'wingman', 'wingman', 'wingman'],
  );
  assert.equal(fs.existsSync(path.join(tmp, 'ff-final-factory')), false);
  assert.equal(new Admission().ids().length, 0);
});

test('w11546: an unassign or a sync without the project, come while its assign still makes its folders, is not lost; a later assign stands', async (t) => {
  const tmp = tmpDir('w11546-turns-', t);
  const root = path.join(tmp, 'ffw');
  fs.mkdirSync(path.join(root, 'daemon'), { recursive: true });
  const made: Parameters<typeof fakeSpawn>[0] = [];
  let go = () => undefined as void;
  let wait = new Promise<void>((r) => (go = r));
  const kids = new ChildDaemons({ cfg: parentCfg(root, 'http://127.0.0.1:1'), appDir: path.join(root, 'daemon'), script: SCRIPT, nodeArgs: [], version: 'v', holds: () => ({ total: 4, parentUsed: 0 }), send: () => undefined, log: () => undefined, spawn: fakeSpawn(made), lockSecrets: async (d) => { fs.mkdirSync(d, { recursive: true }); await wait; } });
  t.after(() => { for (const m of made) m.exit(0); return kids.stopAll(); });
  for (const end of [() => kids.unassign('wingman'), () => kids.sync([], ['wingman'])]) {
    wait = new Promise<void>((r) => (go = r));
    const n = made.length;
    const a = kids.assign('wingman', 2, 1, 'tok-1');
    const u = end();
    go();
    await a;
    await until('its child to be asked to stop', () => made.slice(n).every((m) => m.stdinEnded));
    for (const m of made.slice(n)) m.exit(0);
    await u;
    assert.equal(kids.active(), false);
    assert.deepEqual(readChildren(childrenFile(path.join(root, 'daemon'))), []);
  }
  const s = kids.sync([], ['wingman']);
  await Promise.all([s, kids.assign('wingman', 2, 1, 'tok-2')]);
  assert.equal(kids.active(), true, 'assigned after the sync');
});

test('w11546: a child that ignores being asked to stop is killed outright, so the next assign of its project runs', async (t) => {
  const tmp = tmpDir('w11546-stuck-', t);
  const root = path.join(tmp, 'ffw');
  fs.mkdirSync(path.join(root, 'daemon'), { recursive: true });
  const kills: (string | undefined)[] = [];
  const spawn = () => {
    const ev = new EventEmitter();
    return { pid: 1, stdin: { end: () => undefined }, kill: (s?: string) => (kills.push(s), s === 'SIGKILL' && ev.emit('exit', null, s)), once: (n: string, f: (...a: unknown[]) => void) => ev.once(n, f) } as unknown as ChildProc;
  };
  const kids = new ChildDaemons({ cfg: parentCfg(root, 'http://127.0.0.1:1'), appDir: path.join(root, 'daemon'), script: SCRIPT, nodeArgs: [], version: 'v', holds: () => ({ total: 4, parentUsed: 0 }), send: () => undefined, log: () => undefined, spawn, lockSecrets: async (d) => void fs.mkdirSync(d, { recursive: true }) });
  t.after(() => kids.stopAll()); // before the timings are put back
  shorten(t, { STOP_KILL_MS: 20, STOP_FORCE_MS: 20 });
  await kids.assign('wingman', 2, 1, 'tok-1');
  void kids.unassign('wingman');
  // The kill timers are unref'd: this keeps the test alive while they run.
  const alive = setInterval(() => undefined, 10);
  t.after(() => clearInterval(alive));
  await kids.assign('wingman', 1, 0, 'tok-2');
  assert.deepEqual(kills, [undefined, 'SIGKILL']);
  assert.equal(kids.active(), true);
});

test("lockSecrets: the secrets folder is its owner's alone, and its owner can still write and remove it", async (t) => {
  const dir = path.join(tmpDir('w8913-secrets-', t), 'secrets');
  await lockSecrets(dir);
  fs.writeFileSync(path.join(dir, 'machine-token'), 'x\n', { mode: 0o600 });
  assert.equal(fs.readFileSync(path.join(dir, 'machine-token'), 'utf8'), 'x\n');
  if (process.platform !== 'win32') assert.equal(fs.statSync(dir).mode & 0o777, 0o700);
});

test("each child's runs are fenced from its parent's and its siblings' secrets, and its read fence is the parent's (S3 review, item 1)", async (t) => {
  const tmp = tmpDir('w8913-fence-', t);
  const root = path.join(tmp, 'ffw');
  fs.mkdirSync(root);
  const appDir = path.join(root, 'daemon');
  fs.mkdirSync(appDir);
  writeReadFenceMode(appDir, 'on');
  const made: Parameters<typeof fakeSpawn>[0] = [];
  const kids = new ChildDaemons({ cfg: parentCfg(root, 'https://hub.example'), appDir, script: SCRIPT, nodeArgs: [], version: 'v', holds: () => ({ total: 4, parentUsed: 0 }), send: () => undefined, log: () => undefined, spawn: fakeSpawn(made), lockSecrets: async (d) => void fs.mkdirSync(d, { recursive: true }) });
  t.after(() => kids.stopAll());
  await kids.assign('wingman', 2, 1, 'tok-1');
  await kids.assign('gizmo', 1, 0, 'tok-2');
  const wing = childFiles(childRootOf(root, 'wingman'));
  const giz = childFiles(childRootOf(root, 'gizmo'));
  assert.deepEqual(kids.secretsDirs().sort(), [giz.secrets, wing.secrets].sort(), "the parent's runs are fenced from both");
  const fence = readChildFence(wing.appDir)!;
  assert.ok(fence.secrets.includes(path.join(path.resolve(root), 'secrets')), "the parent's secrets");
  assert.ok(fence.secrets.includes(giz.secrets), "a sibling's, assigned after it");
  assert.ok(!fence.secrets.includes(wing.secrets), 'not its own (its daemon adds that itself)');
  assert.equal(fence.codeAppDir, path.resolve(appDir), "the parent's code folder");
  assert.equal(readFenceMode(wing.appDir), 'on', "the parent's mode");
  // The hub switches the machine's fence: every child follows.
  writeReadFenceMode(appDir, 'warn');
  kids.writeFences();
  assert.equal(readFenceMode(giz.appDir), 'warn');
  // A sibling unassigned is no longer listed; junk in fence.json is not trusted.
  await kids.unassign('gizmo');
  assert.ok(!readChildFence(wing.appDir)!.secrets.includes(giz.secrets));
  fs.writeFileSync(childFenceFile(wing.appDir), JSON.stringify({ codeAppDir: appDir, secrets: ['relative/secrets', path.join(tmp, 'Documents'), 7] }));
  assert.deepEqual(readChildFence(wing.appDir)!.secrets, []);
});

test('a child daemon that never starts (only an error event) is started again after the backoff (S3 review, item 6)', async (t) => {
  shorten(t, { BACKOFF_MS: 40 });
  const tmp = tmpDir('w8913-nostart-', t);
  const root = path.join(tmp, 'ffw');
  fs.mkdirSync(root);
  let spawned = 0;
  const failing = (): ChildProc => {
    spawned++;
    const ev = new EventEmitter();
    setImmediate(() => ev.emit('error', new Error('spawn ENOENT')));
    return { pid: undefined, stdin: { end: () => undefined }, kill: () => undefined, once: (n: string, f: (...a: unknown[]) => void) => ev.once(n, f) } as unknown as ChildProc;
  };
  const kids = new ChildDaemons({ cfg: parentCfg(root, 'https://hub.example'), appDir: path.join(root, 'daemon'), script: SCRIPT, nodeArgs: [], version: 'v', holds: () => ({ total: 4, parentUsed: 0 }), send: () => undefined, log: () => undefined, spawn: failing, lockSecrets: async (d) => void fs.mkdirSync(d, { recursive: true }) });
  await kids.assign('wingman', 2, 1, 'tok-1');
  await until('started again', () => spawned >= 2, 5_000);
  await kids.stopAll();
});
