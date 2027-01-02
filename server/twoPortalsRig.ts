// w11552: what server/twoPortals.test.ts drives: one computer in a scratch folder, its own daemon on the main portal (the hub)
// and, once connected, a full-profile project daemon on a second portal (the cell), on the same worker folders. The portals are
// real MachineManagers in the test's process; each daemon is a process of its own (server/twoPortalsDaemon.ts), the project's
// one started by the real ChildDaemons. The assignment is the hub's own messages (project_assign, project_unassign), with the
// credential issued as server/cellMachines.ts issues it. Nothing here reads or writes outside the scratch folder.
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { WorkItem } from '../shared/types.ts';
import type { Config } from './config.ts';
import type { FromDaemon, ToDaemon } from './machineProtocol.ts';
import type { FakeProgram } from './twoPortalsDaemon.ts';
import { machineCredential } from './cellMachines.ts';
import { drainHold, drainOf } from './machineDrain.ts';
import { issueMachineToken, MachineManager, revokeMachineToken } from './machines.ts';
import { PlaceAgain } from './placeAgain.ts';
import { gitSpawnSync } from './safeGit.ts';
import { killTree } from './proc.ts';
import { SessionManager } from './sessions.ts';
import { staleContextOf } from './staleOutput.ts';
import { Store } from './store.ts';
import { testRepos } from './testMachine.ts';
import { removeTmp, tmpDir } from './testTmp.ts';
import { hostAlive, hostFiles } from '../machine/agentHost.ts';
import { childRootOf } from '../machine/childDaemons.ts';
import { HUB_PROJECT } from '../machine/childrenList.ts';
import { lifelineEnv } from './testChildEnv.ts';

export const MACHINE = 'mx';
export const PROJECT = 'game';
const DAEMON = path.join(import.meta.dirname, 'twoPortalsDaemon.ts');
/** A safety net only, for a hang: no test waits for time to pass, and none measures any. */
const HANG_MS = 60_000;

export async function until<T>(what: string, cond: () => T | Promise<T>, detail: () => string = () => ''): Promise<NonNullable<T>> {
  const end = Date.now() + HANG_MS;
  for (;;) {
    const r = await cond();
    if (r) return r;
    if (Date.now() > end) throw new Error(`never came: ${what}${detail()}`);
    await new Promise((res) => setTimeout(res, 25));
  }
}

type Side = 'hub' | 'cell';
interface Place {
  cwd: string;
  sandbox?: string;
}

/** One portal: its store, sessions and machine link, and where each of its workers runs. */
function makePortal(dataDir: string, url: () => string) {
  const cfg = { dataDir, limits: { maxSessions: 50 }, repo: { url: 'x' }, worker: { effort: 'high' } } as unknown as Config;
  const store = new Store(dataDir);
  const sessions = new SessionManager(cfg, store);
  const mm = new MachineManager(cfg, store, sessions);
  const places = new Map<string, Place>();
  mm.cleanupFor = () => ({ everyMinutes: 0, softFreeGB: 0 });
  mm.cleanupContext = () => staleContextOf(store.work.values());
  mm.hooks = {
    specFor: (info: { id: string; model?: string }) => {
      const at = places.get(info.id);
      if (!at) throw new Error(`no folder for ${info.id}`);
      return { cwd: at.cwd, ...(at.sandbox ? { sandbox: at.sandbox } : {}), settingSources: [], append: '', strictMcp: true, guard: { id: info.id, ownPath: at.cwd, protectedPaths: [], gameRepos: [] }, model: info.model };
    },
    handlersFor: () => ({}),
  } as unknown as MachineManager['hooks'];
  return { dataDir, store, sessions, mm, places, url };
}

export interface Look {
  pid: number;
  welcomed: boolean;
  live: string[];
  sandboxes: { id: string; path: string; status: string }[];
  tempRoot: string;
  holds: { paused?: string; total: number; parentUsed: number };
  ended: number[];
  /** The workers whose request it knows to be open. */
  owned: string[];
  mayReturn: string[];
  scalesRunners: boolean;
  watchesDisk: boolean;
}

export interface Worker {
  id: string;
  side: Side;
  request: string;
  /** Its temp folder, whether or not it exists. */
  temp: string;
}

export interface RigOptions {
  /** The computer's agent limit (default 6). */
  limit?: number;
  maxUnity?: number;
  /** The computer's FFU build slots, set in the main portal (default 4). */
  ffuSlots?: number;
  /** The second portal's project (default full): a light one has a root of its own beside the computer's. */
  profile?: 'light' | 'full';
  /** More of the environment the computer's own daemon starts with. */
  env?: Record<string, string>;
  /** More of the parent's daemon.json. */
  config?: Record<string, unknown>;
}

const OLD = new Date(Date.now() - 10 * 24 * 3600_000);

/** How the scratch folder of each of this process's rigs begins: its daemons and workers have it in their arguments. */
export const RIG_FOLDER = `ff2p${process.pid}-`;

export class Rig {
  readonly scratch: string;
  readonly root: string;
  readonly childRoot: string;
  readonly hub: ReturnType<typeof makePortal>;
  readonly cell: ReturnType<typeof makePortal>;
  readonly limit: number;
  readonly project: string;
  private readonly profile: 'light' | 'full';
  private readonly env: Record<string, string>;
  /** Its workers run in agent hosts of their own, as on a real computer (config.agentHosts). */
  private readonly hosts: boolean;
  private readonly server = http.createServer();
  private readonly token: string;
  private readonly origin: string;
  private parent?: ChildProcess;
  private share?: { cap: number; reserve: number };
  private requests = 0;
  /** The portals answer no daemon while true: a portal that restarts, or a network that is gone. */
  portalsDown = false;

  private constructor(o: RigOptions, url: string, server: http.Server) {
    this.server = server;
    this.limit = o.limit ?? 6;
    this.profile = o.profile ?? 'full';
    // w11880: only Final Factory shares the parent's root in place; light projects use their own sibling root (`ff-game`).
    this.project = this.profile === 'full' ? HUB_PROJECT : PROJECT;
    this.env = o.env ?? {};
    this.hosts = o.config?.agentHosts === true;
    // macOS's temp folder is behind a link; a daemon names its folders by their real path.
    this.scratch = fs.realpathSync.native(tmpDir(RIG_FOLDER));
    this.root = path.join(this.scratch, 'ffw');
    this.childRoot = childRootOf(this.root, this.project, process.platform, { allowFinalFactory: this.profile === 'full' });
    for (const d of ['daemon', 'secrets', 'tmp', 'sandboxes']) fs.mkdirSync(path.join(this.root, d), { recursive: true });
    for (const d of ['home', 'rigtmp', 'hubdata', 'celldata']) fs.mkdirSync(path.join(this.scratch, d));
    const repos = testRepos('repos-', this.scratch);
    this.origin = repos.origin;
    fs.renameSync(repos.main, path.join(this.root, 'repo'));
    this.hub = makePortal(path.join(this.scratch, 'hubdata'), () => url);
    this.cell = makePortal(path.join(this.scratch, 'celldata'), () => `${url}/p/${this.project}`);
    this.hub.mm.projectsFor = () => (this.share ? [{ project: this.project, ...this.share, profile: this.profile }] : []);
    this.hub.mm.projectsGone = () => (this.share ? [] : [this.project]);
    this.token = this.hub.mm.register({
      id: MACHINE,
      host: MACHINE,
      purpose: 'the test computer',
      status: 'ready',
      platform: process.platform as 'darwin',
      repoPath: path.join(this.root, 'repo'),
      home: path.join(this.scratch, 'home'),
      appDir: path.join(this.root, 'daemon'),
      tempDir: path.join(this.root, 'tmp'),
      sandboxRoot: path.join(this.root, 'sandboxes'),
      maxSandboxes: 6,
      maxAgentsPerSandbox: 2,
      maxUnity: o.maxUnity ?? 1,
      agentLimit: this.limit,
      portalUrl: url,
      noSsh: true,
    }).token;
    if (o.ffuSlots) Object.assign(this.hub.store.machines.get(MACHINE)!, { ffuSlotCount: { count: o.ffuSlots } });
    fs.writeFileSync(path.join(this.root, 'secrets', 'machine-token'), `${this.token}\n`);
    fs.writeFileSync(
      path.join(this.root, 'daemon', 'daemon.json'),
      JSON.stringify({
        portalUrl: url,
        id: MACHINE,
        root: this.root,
        repoPath: path.join(this.root, 'repo'),
        sandboxes: { root: path.join(this.root, 'sandboxes'), maxSandboxes: 6, maxAgentsPerSandbox: 2, maxAgents: this.limit, maxUnity: o.maxUnity ?? 1 },
        cleanup: { everyMinutes: 0, softFreeGB: 0 },
        hostGuard: { pollSeconds: 3600, warnFreeGB: 50, criticalFreeGB: 20, hysteresisGB: 5, remountMinFreeGB: 10, hostDiskPaths: [], reapBrowsersAfterHours: 0, reapEveryMinutes: 0 },
        claude: 'no-such-claude',
        pinnedClaude: 'off',
        maxEventsFile: null,
        tray: false,
        agentHosts: false,
        // These tests are of the two portals; the fence has its own (machine/projectFence.test.ts).
        projectsWithoutWorkerFence: true,
        ...o.config,
      }),
    );
    server.on('upgrade', (req, socket, head) => {
      if (this.portalsDown) return void socket.destroy();
      // The hub's proxy (server/cellProxy.ts) takes /p/<project>/machine to the project's portal.
      (req.url?.startsWith(`/p/${this.project}/`) ? this.cell : this.hub).mm.upgrade(req, socket, head, '127.0.0.1');
    });
  }

  static async start(o: RigOptions = {}): Promise<Rig> {
    const server = http.createServer((_q, res) => void res.writeHead(404).end());
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    try {
      const rig = new Rig(o, `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server);
      await rig.startParent();
      return rig;
    } catch (e) {
      // An open server would keep the test's process from ending.
      server.close();
      throw e;
    }
  }

  /** The computer's own daemon, up and (unless the portals are down) welcomed by the hub. */
  async startParent(): Promise<void> {
    const env: Record<string, string> = {};
    // Without PowerShell's module cache every read of the programs takes 12-22 s on a GitHub Windows runner, not 0.3 s (scripts/testEnv.ts, w6895).
    // Only what a process needs to run: a worker's own environment names this computer's live caches (UV_CACHE_DIR, CARGO_HOME).
    const NEEDED = /^(PATH|PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|PROGRAMFILES|PROGRAMFILES\(X86\)|PROGRAMDATA|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|PSMODULEPATH|PSMODULEANALYSISCACHEPATH|USER|USERNAME|LOGNAME|SHELL|LANG)$/i;
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined && NEEDED.test(k)) env[k] = v;
    const live = process.env.FF_WORKER_ROOT;
    if (live) for (const k of Object.keys(env)) if (/^path$/i.test(k)) env[k] = env[k].split(path.delimiter).filter((d) => path.relative(live, d).startsWith('..')).join(path.delimiter);
    const at = (...p: string[]) => path.join(this.scratch, ...p);
    const tmp = at('rigtmp');
    Object.assign(env, { HOME: at('home'), USERPROFILE: at('home'), LOCALAPPDATA: at('home', 'local'), APPDATA: at('home', 'roaming'), RIG_TMP: tmp, ...(this.hosts ? { RIG_HOSTS: '1' } : {}), TMP: tmp, TEMP: tmp, TMPDIR: tmp });
    Object.assign(env, { FF_REAL_PROCS: 'off', FF_KEEP_AWAKE: 'off', GIT_CONFIG_GLOBAL: at('home', '.gitconfig'), GIT_CONFIG_NOSYSTEM: '1', ...this.env });
    // w11783: both daemons and their detached agent hosts end with the test, also when the run is stopped half way.
    Object.assign(env, lifelineEnv());
    fs.writeFileSync(at('home', '.gitconfig'), '[user]\n\tname = test\n\temail = test@example.com\n[protocol "file"]\n\tallow = always\n');
    fs.rmSync(this.rigFile('hub'), { force: true });
    this.parent = spawn(process.execPath, ['--no-warnings', DAEMON, path.join(this.root, 'daemon', 'daemon.json')], { env, stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    let err = '';
    this.parent.stderr!.on('data', (d) => (err = `${err}${d}`.slice(-4000)));
    const p = this.parent;
    await until('the computer\'s own daemon up', () => {
      if (p.exitCode !== null) throw new Error(`the computer's daemon ended at its start (${p.exitCode}): ${err}`);
      return this.up('hub');
    }, () => ` (pid ${p.pid}, ${this.asks('hub')})\n--- its stderr\n${err || '(nothing)'}${this.tail('hub')}`);
    if (!this.portalsDown) await until('the main portal\'s welcome', async () => this.said(this.hub) && (await this.look('hub')).welcomed, () => this.tail('hub'));
  }

  appDir(side: Side): string {
    return path.join(side === 'hub' ? this.root : this.childRoot, 'daemon');
  }
  private rigFile(side: Side): string {
    return path.join(this.appDir(side), 'rig.json');
  }
  /** The last lines a daemon logged, for a failure's message. */
  tail(side: Side, lines = 25): string {
    return `\n--- ${side} daemon's log\n${this.logOf(side).split('\n').slice(-lines).join('\n')}`;
  }
  logOf(side: Side): string {
    try {
      return fs.readFileSync(path.join(this.appDir(side), 'rig.log'), 'utf8');
    } catch {
      return '';
    }
  }

  /** Whether a daemon has said yet where the test can ask it. */
  private asks(side: Side): string {
    return fs.existsSync(this.rigFile(side)) ? 'it said where it can be asked, and did not answer' : 'it has not said yet where it can be asked';
  }

  async up(side: Side): Promise<boolean> {
    try {
      await this.op(side, 'look');
      return true;
    } catch {
      return false;
    }
  }

  async op<T = unknown>(side: Side, op: string, args: unknown = {}): Promise<T> {
    const { port } = JSON.parse(fs.readFileSync(this.rigFile(side), 'utf8')) as { port: number };
    const text = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', agent: false }, (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve(body));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(JSON.stringify({ op, args }));
    });
    const r = JSON.parse(text) as { ok?: T; error?: string };
    if (r.error) throw new Error(`${side} ${op}: ${r.error}${this.tail(side)}`);
    return r.ok as T;
  }
  look = (side: Side) => this.op<Look>(side, 'look');
  portal = (side: Side) => (side === 'hub' ? this.hub : this.cell);

  private asked = 0;
  /** Hand a daemon a portal's message and wait for its answer. */
  ask<R extends FromDaemon['type']>(side: Side, msg: Record<string, unknown>): Promise<Extract<FromDaemon, { type: R }>> {
    return this.op(side, 'deliver', { msg: { id: `rig-${++this.asked}`, ...msg } });
  }

  // --- connecting and disconnecting, as server/index.ts does

  /** The credential and the hub's message, not waiting for anything. */
  assign(cap = 3, reserve = 0): void {
    const c = this.cell;
    const r = machineCredential(
      {
        has: (id) => c.store.machines.has(id),
        register: (id, n) => c.mm.register({ id, host: id, purpose: `assigned to ${this.project} by the hub`, status: 'ready', repoPath: '', home: '', portalUrl: c.url(), noSsh: true, agentLimit: n }).token,
        issue: (id) => issueMachineToken(c.dataDir, id),
        revoke: (id) => revokeMachineToken(c.dataDir, id),
        log: () => undefined,
      },
      this.project,
      { machine: MACHINE, action: 'issue', cap },
    );
    this.share = { cap, reserve };
    this.hub.mm.post(MACHINE, { type: 'project_assign', project: this.project, cap, reserve, token: String(r.body.token), profile: this.profile } satisfies ToDaemon, false);
  }
  async connect(cap = 3, reserve = 0): Promise<void> {
    this.assign(cap, reserve);
    await this.cellUp();
  }
  cellUp = () => until('the project daemon welcomed by the second portal', async () => this.said(this.cell) && (await this.up('cell')) && (await this.look('cell')).welcomed, () => this.tail('hub') + this.tail('cell'));
  /** The computer is connected to this portal and has said what it can do. */
  private said(p: { mm: { requireSandboxDaemon(id: string): void } }): boolean {
    try {
      p.mm.requireSandboxDaemon(MACHINE);
      return true;
    } catch {
      return false;
    }
  }
  /** The project daemon is not started yet because the main portal's workers are still in the game sandboxes. */
  waitsForSandboxes = () => /waits for this computer's game sandboxes/.test(this.logOf('hub'));
  /** The hub's half of a disconnect. */
  unassign(force = false): void {
    this.share = undefined;
    this.hub.mm.post(MACHINE, { type: 'project_unassign', project: this.project, ...(force ? { force } : {}) } satisfies ToDaemon, false);
  }
  cellDown = () =>
    until('the project daemon stopped', async () => {
      if (await this.up('cell')) await this.tick('cell').catch(() => undefined);
      return !this.cell.mm.isOnline(MACHINE) && !(await this.up('cell'));
    }, () => this.tail('hub') + this.tail('cell'));
  /** The disconnect is over: the sandboxes are the main daemon's again. */
  gone = () => until('the project gone from this computer', () => /unassigned from project \S+; its folder .* stays, and the game sandboxes are the hub's again/.test(this.logOf('hub')), () => this.tail('hub'));
  tick = (side: Side) => this.op(side, 'tick');
  /** Each daemon that is up says what it holds. */
  async tickBoth(): Promise<void> {
    for (const s of ['cell', 'hub'] as const) if (await this.up(s)) await this.tick(s);
  }

  /** End the project daemon at once, as a crash does. Its parent starts it again. */
  async crashCell(): Promise<void> {
    const { pid } = await this.look('cell');
    process.kill(pid, 'SIGKILL');
    await until('the project daemon gone', async () => !(await this.up('cell')) || (await this.look('cell')).pid !== pid);
  }
  /** Stop the computer's own daemon (its project daemon goes with it), as an update does. */
  async stopParent(cellStays = false): Promise<void> {
    const p = this.parent;
    if (!p || p.exitCode !== null || p.signalCode) return;
    const gone = new Promise((r) => p.once('exit', r));
    p.stdin!.end();
    const hang = setTimeout(() => p.kill('SIGKILL'), 20_000);
    await gone;
    clearTimeout(hang);
    if (cellStays) return;
    await until('the project daemon gone with it', async () => !(await this.up('cell')));
  }
  /** The computer's own daemon ends by itself, to be started again by what keeps it running. */
  parentEnded = () => until("the computer's own daemon ended", () => this.parent!.exitCode !== null || !!this.parent!.signalCode, () => this.tail('hub'));
  /** End the computer's own daemon at once, as a crash of its program does. */
  async crashParent(): Promise<void> {
    const gone = new Promise((r) => this.parent!.once('exit', r));
    this.parent!.kill('SIGKILL');
    await gone;
  }
  async restart(): Promise<void> {
    await this.stopParent();
    await this.startParent();
    if (this.share && !this.portalsDown) await this.cellUp();
  }

  // --- workers

  /** A worker of `side`'s portal, on an open request. It runs in its own folder, or in game sandbox `sandbox`. */
  async worker(side: Side, o: { sandbox?: string; long?: boolean; start?: boolean; text?: string } = {}): Promise<Worker> {
    const p = this.portal(side);
    // A standing worker's folder is no clean-up rule's subject.
    const cwd = o.sandbox ? path.join(this.root, 'sandboxes', ...(/^agent\d/.test(o.sandbox) ? ['agent-work'] : []), o.sandbox) : path.join(this.scratch, 'home', '.ff-factory', 'agents', 'standing');
    fs.mkdirSync(cwd, { recursive: true });
    const h = p.mm.createSession(MACHINE, { kind: o.sandbox ? 'worker' : 'standing', title: 'a made-up worker', permissionMode: 'default', ...(o.sandbox ? { sandbox: o.sandbox } : {}) });
    const id = h.info.id;
    p.places.set(id, { cwd, ...(o.sandbox ? { sandbox: o.sandbox } : {}) });
    const request = `w${++this.requests}`;
    p.store.putWork({ id: request, title: request, status: 'active', sessionIds: [id] } as unknown as WorkItem);
    if (await this.up(side)) {
      this.tellWork(side);
      await until(`${side}'s daemon told of ${request}`, async () => (await this.look(side)).owned.includes(id), () => this.tail(side));
    }
    if (o.start !== false) p.sessions.send(id, o.text ?? (o.long ? 'long task' : 'hello'));
    return { id, side, request, temp: path.join(side === 'cell' && this.profile === 'light' ? this.childRoot : this.root, 'tmp', `ffa-${id}`) };
  }
  info = (w: Worker) => this.portal(w.side).sessions.get(w.id)!.info;
  running = (w: Worker) => until(`${w.side}'s worker ${w.id} mid-turn`, () => this.info(w).status === 'running', () => ` (it is ${this.info(w).status}; ${this.queuedWhy(w) ?? 'not queued'})${this.tail(w.side)}`);
  queuedWhy = (w: Worker) => this.portal(w.side).sessions.queued().find((q) => q.id === w.id)?.why;
  /** Why the worker's start waits, once it does. A worker that started instead is a failure at once. */
  refused = (w: Worker) =>
    until(`${w.side}'s worker ${w.id} refused`, async () => {
      if ((await this.up(w.side)) && (await this.look(w.side)).live.includes(w.id)) throw new Error(`${w.side}'s worker ${w.id} was started; it had to wait`);
      return this.logOf(w.side).match(new RegExp(`start of ${w.id} refused: (.*)`))?.[1] ?? this.queuedWhy(w);
    });
  endTurn = async (w: Worker) => {
    await this.op(w.side, 'endTurn', { session: w.id });
    await until('its turn over', () => this.info(w).status !== 'running');
  };

  /** Close a worker's request and stop it: its folder is its portal's to clean from now on. */
  async finish(w: Worker): Promise<void> {
    const p = this.portal(w.side);
    p.sessions.get(w.id)?.stop?.();
    await until('it stopped', async () => !(await this.look(w.side)).live.includes(w.id));
    p.store.putWork({ ...p.store.work.get(w.request)!, status: 'done' } as WorkItem);
    // It ran as a standing agent only to need no sandbox, and a standing agent never counts as finished (w11194).
    p.store.sessions.get(w.id)!.kind = 'worker';
    // Told again until it holds: the portal may still wait for word that its message arrived, and the worker counts as one that may return.
    await until('its daemon told that its request is closed and nothing brings it back', async () => {
      this.tellWork(w.side);
      const l = await this.look(w.side);
      return !l.owned.includes(w.id) && !l.mayReturn.includes(w.id);
    });
  }
  /** What the portal says of its workers, told to its daemon now rather than at the next heartbeat. */
  tellWork(side: Side): void {
    (this.portal(side).mm as unknown as { pushResumable(): void }).pushResumable();
  }

  /** `side`'s portal places its stopped workers in light folders its daemon makes, as Agents wires it (w11604). */
  placeAgain(side: Side): void {
    const p = this.portal(side);
    const { mm, sessions, store } = p;
    const again = new PlaceAgain({
      sessions: () => store.sessions.values(),
      machine: (id) => store.machines.get(id),
      machines: () => [...store.machines.values()],
      isLive: (id) => !!sessions.get(id)?.live,
      online: (id) => mm.isOnline(id),
      unityHolders: () => [],
      workOver: () => undefined,
      keepLive: () => undefined,
      queued: (id) => sessions.hasQueued(id),
      stopLive: () => undefined,
      stopEditor: async () => undefined,
      switchBranch: async () => ({ notes: [] }),
      save: (info) => {
        if (info.machineSandbox && !info.placeReleased) p.places.set(info.id, { cwd: path.join(this.root, 'sandboxes', 'agent-work', info.machineSandbox), sandbox: info.machineSandbox });
        store.putSession(info);
      },
      saveMachine: (m) => store.putMachine(m),
      note: () => undefined,
      drain: () => sessions.drainSliced(),
      agentOnly: () => true,
      seats: () => 2,
      light: () => true,
      makeLight: (id, why) => mm.createLightFolder(id, why),
      agentsFull: (m, coming) => mm.capFull(m, true, coming),
      waiting: () => sessions.queued().flatMap((q) => {
        const info = sessions.get(q.id)?.info;
        return info ? [{ info, ...(q.refusedAt ? { refusedAt: Date.parse(q.refusedAt) } : {}) }] : [];
      }),
      startPending: (id) => mm.startPending(id),
    });
    sessions.machineHold = (s) => {
      const d = drainOf(store.machines.get(s.info.machineId!));
      return d && drainHold(d);
    };
    mm.placeAgain = (info) => again.answer(info);
    mm.capStarted = (id) => void (again.startTaken(id) && setImmediate(() => sessions.drainSliced()));
  }

  // --- files

  /** Write files under `dir` and date everything there ten days back, past every rule's age. */
  files(dir: string, names: Record<string, string>): string {
    for (const [n, text] of Object.entries(names)) {
      const f = path.join(dir, n);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, text);
    }
    this.age(dir);
    return dir;
  }
  age(dir: string): void {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) this.age(p);
      else if (!e.isSymbolicLink()) fs.utimesSync(p, OLD, OLD);
    }
    fs.utimesSync(dir, OLD, OLD);
  }
  git(cwd: string, ...args: string[]): string {
    const r = gitSpawnSync(['-c', 'user.name=test', '-c', 'user.email=test@example.com', '-c', 'protocol.file.allow=always', ...args], { cwd, encoding: 'utf8', windowsHide: true });
    if (r.status !== 0) throw new Error(`git ${args.join(' ')} in ${cwd}: ${r.stderr}`);
    return String(r.stdout);
  }
  /** A clone of the test repository at `dir`: with nothing unsaved, or with an uncommitted change and an untracked file. */
  clone(dir: string, unsaved: boolean): string {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    this.git(this.scratch, 'clone', '-q', this.origin, dir);
    if (unsaved) {
      fs.appendFileSync(path.join(dir, 'README.md'), 'an uncommitted change\n');
      fs.writeFileSync(path.join(dir, 'untracked.txt'), 'an untracked file');
    }
    this.age(dir);
    return dir;
  }

  /**
   * One whole clean-up pass by `side`'s daemon, on its low-space rules (a pass asked for by hand takes those whatever the disk
   * holds). It is planned first, and nothing is removed if the plan names a path outside the test's own folder.
   */
  async cleanup(side: Side) {
    if (side === 'cell' && (await this.oneCleaner())) return;
    // A pass's own git calls make a clone look used: every folder is old again for the plan, and for the pass.
    const old = () => {
      for (const e of fs.readdirSync(path.join(this.root, 'tmp'), { withFileTypes: true })) if (e.isDirectory() && e.name.startsWith('ffa-')) this.age(path.join(this.root, 'tmp', e.name));
    };
    old();
    await this.tickBoth();
    await this.op(side, 'waits');
    const plan = await this.ask<'cleanup_result'>(side, { type: 'cleanup_now', dryRun: true });
    for (const x of plan.summary?.planned ?? []) {
      const rel = path.relative(this.scratch, x.path);
      if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`STOP: the clean-up of the test's daemon would remove ${x.path}, outside ${this.scratch}`);
    }
    old();
    const r = await this.ask<'cleanup_result'>(side, { type: 'cleanup_now' });
    if (!r.ok) throw new Error(`${side}'s clean-up did not run: ${r.error}${this.tail(side)}`);
    return r.summary!;
  }
  /** Only the computer's own daemon cleans its disk, for both portals: the project daemon refuses a pass. */
  async oneCleaner(): Promise<boolean> {
    const a = await this.ask<'cleanup_result'>('cell', { type: 'cleanup_now', dryRun: true });
    return !a.ok && /cleaned by its main daemon/.test(a.error ?? '');
  }

  /** Both daemons see these programs on the computer from now on. */
  async programs(list: FakeProgram[]): Promise<void> {
    for (const s of ['hub', 'cell'] as const) if (await this.up(s)) await this.op(s, 'programs', { list });
  }
  private jobs: ChildProcess[] = [];
  /** A stand-in CI job: a real process that runs from runner `name`'s work folder until the rig stops, and its runner's program. */
  ciJob(name: string): { list: FakeProgram[]; work: string; goesOn: () => boolean } {
    const runner = path.join(this.root, 'ffu-runners', name);
    const work = path.join(runner, '_work', 'ffu', 'ffu');
    const script = path.join(work, 'build.mjs');
    this.files(runner, { '.runner': '{}', '_work/ffu/ffu/build.mjs': 'process.stdin.resume().on("end", () => process.exit());', '_work/ffu/ffu/target/CACHEDIR.TAG': 'Signature: 8a477f597d28d172789f06886806bc55', '_work/ffu/ffu/target/debug/lib.rlib': 'built' });
    const job = spawn(process.execPath, [script], { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true });
    this.jobs.push(job);
    return {
      work,
      list: [
        { pid: 910001, cmd: `${path.join(runner, 'bin', 'Runner.Worker')} spawnclient 1 2` },
        { pid: job.pid!, cmd: `${process.execPath} ${script}` },
      ],
      goesOn: () => job.exitCode === null && job.signalCode === null,
    };
  }

  async reap(side: Side, list: FakeProgram[]): Promise<number[]> {
    await this.tickBoth();
    return this.op<number[]>(side, 'reap', { list });
  }

  /** An agent's host outlives its daemon: left running it would stay on the computer, and Windows removes no folder a program still runs in. */
  private async endHosts(): Promise<void> {
    const dirs = (['hub', 'cell'] as const).flatMap((s) => {
      const hosts = path.join(this.appDir(s), 'hosts');
      return fs.existsSync(hosts) ? fs.readdirSync(hosts).map((id) => path.join(hosts, id)) : [];
    });
    await Promise.all(dirs.filter((dir) => hostAlive(dir)).map((dir) => killTree((JSON.parse(fs.readFileSync(hostFiles(dir).host, 'utf8')) as { pid: number }).pid, 1000)));
  }

  async stop(): Promise<void> {
    await this.stopParent();
    await this.endHosts();
    for (const j of this.jobs.filter((x) => x.exitCode === null && !x.signalCode)) {
      const gone = new Promise((r) => j.once('exit', r));
      j.stdin!.end();
      await gone;
    }
    // To look at a failure: RIG_LOGS names a folder that gets both daemons' logs.
    const logs = process.env.RIG_LOGS;
    if (logs) fs.mkdirSync(logs, { recursive: true });
    if (logs) for (const s of ['hub', 'cell'] as const) if (fs.existsSync(path.join(this.appDir(s), 'rig.log'))) fs.copyFileSync(path.join(this.appDir(s), 'rig.log'), path.join(logs, `${path.basename(this.scratch)}-${s}.log`));
    this.server.closeAllConnections();
    this.server.close();
    for (const p of [this.hub, this.cell]) {
      p.store.flush();
      await p.store.saved();
    }
    removeTmp(this.scratch);
  }
}
