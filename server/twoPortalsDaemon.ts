// w11552: one daemon of the two-portal test (server/twoPortals.test.ts), run as a process of its own: the computer's own daemon
// (the parent) or the project daemon the parent's real ChildDaemons starts. It is the real Daemon on the daemon.json it is
// given, with three things made up: the agents (no Claude), the Unity editor, and the list of the computer's programs. The
// test starts it with a home and temp folder inside its own scratch folder, so no clean-up rule can see this computer's files.
// Test-only: no production code imports it.
import './twoPortalsEnv.ts';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import type { EventEmitter } from 'node:events';
import type { PermissionMode, SessionInfo } from '../shared/types.ts';
import type { SessionHandle, SessionSink } from './sessions.ts';
import type { FromDaemon, ToDaemon } from './machineProtocol.ts';
import type { HelperResult } from './privileged.ts';
import type { MachineGuardEffects } from '../machine/hostGuard.ts';
import { cleanupFactsFile, Daemon, insideStart, readToken, RECONNECT_MS, withRootDefaults, type DaemonConfig } from '../machine/daemon.ts';
import { CHILDREN } from '../machine/childDaemons.ts';
import type { StartInside } from '../machine/insideProject.ts';
import { LEFTOVER } from '../machine/childRunning.ts';
import { liveFfuSlotMax, NoFreeSlot, readSlotState, slotFree, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { readCleanupFacts } from '../machine/leftovers.ts';
import { gitSpawnSync } from './safeGit.ts';
import { FAKE_PROBES, fakePoolDeps } from './testMachine.ts';

/** A program the test says runs on the computer, with the worker it belongs to. Both daemons are given the same list. */
export interface FakeProgram {
  pid: number;
  cmd: string;
  /** Absent: no worker's, as a CI job's. */
  session?: string;
  /** The daemon that started its worker: `hub`, or the project. */
  scope?: string;
}

/** An agent that answers a message at once, or stays mid-turn on one starting "long" until it is told "end". */
class FakeAgent implements SessionHandle {
  live = false;
  lastFrom: 'human' | 'orchestrator' | 'system' = 'human';
  info: SessionInfo;
  private readonly sink: SessionSink;
  private readonly events: EventEmitter;
  constructor(info: SessionInfo, sink: SessionSink, events: EventEmitter) {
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
    if (!text.includes('long')) setImmediate(() => this.end());
    return uuid;
  }
  end() {
    if (!this.live || !this.info.turnOpenSince) return;
    Object.assign(this.info, { status: 'idle', turnOpenSince: undefined, turns: this.info.turns + 1 });
    this.sink.putSession(this.info);
    this.events.emit('result', this, 'success');
    this.events.emit('turnEnd', this, 'done');
  }
  async interrupt() {
    this.end();
  }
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

/** What the test reads of a daemon and does to it that no portal message covers. Private fields, named once, here. */
interface Inside {
  onMessage(m: ToDaemon): unknown;
  send(m: FromDaemon): unknown;
  welcomed: boolean;
  pause: { command(paused: boolean): void };
  cfg: { parentAdmission?: unknown };
  reportToParent(linked: boolean): void;
  closedSince?: object;
  doneSince?: object;
  noteClosed?(): void;
  lookTempIds?(): Promise<void>;
  tempIds?: Set<string>;
  mayReturn?: Set<string>;
  notClosedNow?(id: string): string | undefined;
  closedLately?(id: string): string | undefined;
  rootPeers?: { reread?(): void };
  /** Only a daemon that shares its worker root with another says these (w11545). */
  sharedRootTick?(): void;
  entries: Map<string, { s: SessionHandle }>;
  pool: { list(): { id: string; path: string; status: string }[]; tick?(): Promise<unknown> };
  leftovers: { tick(): Promise<unknown> };
  agentTempRoots(): string[];
  sandboxRoot(): string | undefined;
  machineHolds(): unknown;
  owners?: Record<string, unknown>;
  writeCleanupFacts(): void;
  awake: () => void;
  guard?: { tick(): Promise<void>; blockReason(kind: string): string | undefined };
  ciRunnerScale?: unknown;
  ffuReport?: { at: string };
  ffuReportAt: number;
  ffuReporting: boolean;
  refreshFfuReport(): void;
  reportStats(): Promise<void>;
  children?: { d: { script: string; nodeArgs: string[]; inside?: { start: StartInside } }; projects?(): unknown };
}

const say = { line: (_: string) => {} };

/** The project's daemon in the main one's process (w11567): the live start of one, on the rig's daemon. */
const rigInside: StartInside = async (file, env, end, gone) => {
  let rig: Rigged | undefined;
  // Its agent hosts get the scripted agent too: a light project's environment has no FF_ name of the main daemon's.
  const own = { ...env, ...(process.env.FF_AGENT_HOST_FAKE ? { FF_AGENT_HOST_FAKE: '1' } : {}) };
  const d = await insideStart((cfg) => (rig = rigDaemon(cfg)).d)(file, own, end, gone);
  if (!d || !rig) return d;
  await rig.open(() => end(0));
  const { close } = rig;
  return {
    stop: async () => {
      close();
      await d.stop();
    },
  };
};

async function main() {
  const file = process.argv[2];
  const cfg: DaemonConfig = withRootDefaults({ ...(JSON.parse(fs.readFileSync(file, 'utf8')) as DaemonConfig), configFile: file });
  cfg.token = readToken(cfg);
  say.line = (line) => fs.appendFileSync(path.join(cfg.appDir!, 'rig.log'), `${line}\n`);
  for (const k of ['log', 'warn', 'error'] as const) console[k] = (...a: unknown[]) => say.line(a.map(String).join(' '));

  // The waits between two daemons, shortened: what they decide does not depend on their length.
  RECONNECT_MS.value = 100;
  for (const [k, v] of Object.entries({ HANDOVER_LOOK_MS: 100 })) if (k in CHILDREN) (CHILDREN as Record<string, number>)[k] = v;
  Object.assign(LEFTOVER, { SELF_MS: 1_000, TERM_MS: 1_000 });
  const shared = (await import(new URL('../machine/sharedRoot.ts', import.meta.url).href).catch(() => undefined)) as { SHARED_ROOT?: Record<string, number> } | undefined;
  if (shared?.SHARED_ROOT) Object.assign(shared.SHARED_ROOT, { WRITE_MS: 250, READ_MS: 50 });

  const rig = rigDaemon(cfg);
  const quit = () => {
    rig.close();
    rig.d.shutdown();
    void rig.d.exitWhenWritten().then(() => process.exit(0));
  };
  process.on('SIGTERM', quit);
  process.on('uncaughtException', (e) => say.line(`UNCAUGHT ${e.stack}`));
  process.on('unhandledRejection', (e) => say.line(`UNHANDLED ${(e as Error)?.stack ?? String(e)}`));
  // Both daemons go when what started them goes: the child with its parent, as in machine/daemon.ts, and the parent with the test.
  process.stdin.on('end', quit);
  process.stdin.on('close', quit);
  process.stdin.resume();
  await rig.open(quit);
}

interface Rigged {
  d: Daemon;
  /** Answer the test, once it can be asked. `quit`: what its `quit` does. */
  open(quit: () => void): Promise<void>;
  close(): void;
}

/** The daemon of `cfg`, started, with the made-up parts and what the test asks of it. */
function rigDaemon(cfg: DaemonConfig): Rigged {
  const appDir = cfg.appDir!;
  let quit = () => {};
  let programs: FakeProgram[] = [];
  let ahead = 0;
  const ended: number[] = [];
  const now = () => Date.now() + ahead;
  let free = 500 * 1024 ** 3;
  const { d: poolDeps } = fakePoolDeps(cfg.repoPath, { free: () => free });
  // The clean-up and the sandboxes read this list too, beside the made-up editors.
  const editors = poolDeps.procs.bind(poolDeps);
  poolDeps.procs = async () => [...(await editors()), ...programs.map((p) => ({ pid: p.pid, ppid: 1, cmd: p.cmd }))];
  const started = Date.now() - 60 * 60_000;
  // The host guard on a made-up disk: the real one ends this computer's CI runners for a Dev Drive's grow.
  const guard: MachineGuardEffects = {
    exists: (p) => fs.existsSync(p),
    statfs: async () => ({ free, total: 1000 * 1024 ** 3 }),
    mem: () => ({ free: 32 * 1024 ** 3, total: 64 * 1024 ** 3 }),
    runHelper: async () => ({ ok: false, output: 'no helper in the test' }) as unknown as HelperResult,
  };
  const envs = (pids: number[]) => new Map(programs.filter((p) => p.session && pids.includes(p.pid)).map((p) => [p.pid, { session: p.session!, machine: cfg.id, root: cfg.root, scope: p.scope }]));
  const d = new Daemon(cfg, (i, s, _o, e) => new FakeAgent(i, s, e), FAKE_PROBES, poolDeps, guard, undefined, undefined, {
    procs: async () => programs.map((p) => ({ pid: p.pid, ppid: 1, cmd: p.cmd })),
    envOf: async (pids) => envs(pids),
    strictEnvOf: async (pids) => envs(pids),
    inspect: async (pids) => pids.map((pid) => ({ pid, startedAt: started })),
    kill: async (pid) => {
      ended.push(pid);
      programs = programs.filter((p) => p.pid !== pid);
      return undefined;
    },
    self: () => [process.pid, process.ppid],
    sleep: async () => {},
    now,
  });
  const me = d as unknown as Inside;
  const slotDeps = (session: string, max: number): FfuSlotDeps => ({
    root: cfg.root!,
    session,
    max,
    facts: readCleanupFacts(cleanupFactsFile(appDir)),
    now: () => Date.now(),
    git: (args, cwd) => {
      const r = gitSpawnSync(args, { cwd, encoding: 'utf8', windowsHide: true });
      return { code: r.status ?? 1, out: String(r.stdout ?? ''), err: String(r.stderr ?? '') };
    },
    freeGB: () => 500,
    write: () => {},
    say: () => {},
    sleep: () => {},
    procs: () => [],
  });
  me.awake = () => undefined;
  let waited = 0;
  for (const c of [me.closedSince, me.doneSince]) if (c) Object.assign(c, { now: () => Date.now() + waited });
  if (me.children) Object.assign(me.children.d, { script: import.meta.filename, nodeArgs: ['--no-warnings'] });
  if (me.children?.d.inside) me.children.d.inside.start = rigInside;

  // A message's answer goes to whoever asked: the test when it handed the message in here, else the portal.
  const asked = new Map<string, (m: FromDaemon) => void>();
  const send = me.send.bind(d);
  me.send = (m) => {
    const id = (m as { id?: string }).id;
    const to = id ? asked.get(id) : undefined;
    if (!to || !/_result$/.test(m.type)) return send(m);
    asked.delete(id!);
    to(m);
  };

  const ops: Record<string, (a: never) => unknown> = {
    deliver: ({ msg }: { msg: ToDaemon & { id?: string } }) =>
      new Promise((resolve) => {
        if (msg.id) asked.set(msg.id, resolve);
        me.onMessage(msg);
        if (!msg.id) resolve(null);
      }),
    look: () => ({
      pid: process.pid,
      welcomed: me.welcomed,
      live: [...me.entries].filter(([, e]) => e.s.live).map(([id]) => id),
      sandboxes: me.pool.list().map((s) => ({ id: s.id, path: s.path, status: s.status })),
      tempRoot: me.agentTempRoots()[0],
      sandboxRoot: me.sandboxRoot(),
      holds: me.machineHolds(),
      ended,
      owned: Object.keys(me.owners ?? {}),
      mayReturn: [...(me.mayReturn ?? [])],
      scalesRunners: !!me.ciRunnerScale,
      watchesDisk: !!me.guard,
    }),
    /** The free space the computer's drive has from now on. */
    free: async ({ gb }: { gb: number }) => {
      free = gb * 1024 ** 3;
      await me.guard?.tick();
      await me.pool.tick?.();
    },
    endTurn: ({ session }: { session: string }) => (me.entries.get(session)?.s as FakeAgent | undefined)?.end(),
    /** The computer's programs from now on. */
    programs: ({ list }: { list: FakeProgram[] }) => void (programs = list),
    /**
     * Looks of the leftover reaper, the last two further from the first than any grace it gives a stopped worker's programs.
     * Each is a minute on, as a look soon after the daemon's own is skipped; the first may only join one of those already going.
     */
    reap: async ({ list }: { list: FakeProgram[] }) => {
      programs = list;
      ended.length = 0;
      for (const on of [60_000, 60_000, 3 * 60 * 60_000, 60_000]) {
        ahead += on;
        await me.leftovers.tick();
      }
      return ended;
    },
    /** The 30 minutes a closed worker's folder waits pass, looked at each minute as its own timer does (w11194). */
    waits: async () => {
      await me.lookTempIds?.();
      // What the other daemon said last is remembered for seconds (LOOK_KEPT_MS); the looks below all come within a moment.
      me.rootPeers?.reread?.();
      for (let i = 0; i <= 31; i++) {
        me.noteClosed?.();
        if (i < 31) waited += 60_000;
      }
    },
    /** Why each worker folder on the root is not a closed worker's to this daemon, for a failure's text. */
    whyKept: () => [...(me.tempIds ?? [])].map((id) => `${id}: ${me.notClosedNow?.(id) ?? me.closedLately?.(id) ?? 'closed'}`),
    /** Whether `session` would be given FFU slot `slot` now, judged on the facts this daemon wrote for its workers. */
    slot: ({ slot, session }: { slot: string; session: string }) => {
      me.writeCleanupFacts();
      const s = readSlotState(cfg.root!).slots.find((x) => x.id === slot);
      if (!s) throw new Error(`no slot ${slot}`);
      const free: unknown = slotFree(slotDeps(session, 2), s);
      // Newer code says why beside it.
      return typeof free === 'object' && free ? (free as { free?: boolean }).free === true : free === true;
    },
    /** What `ffu-slot take` answers a worker of this daemon: the slot, or that none is free. */
    take: ({ session }: { session: string }) => {
      me.writeCleanupFacts();
      const max = liveFfuSlotMax(cfg.root!);
      try {
        return { max, slot: takeSlot(slotDeps(session, max), { remote: path.join(cfg.root!, 'no-such-remote') }) };
      } catch (e) {
        return { max, full: e instanceof NoFreeSlot, why: (e as Error).message };
      }
    },
    /** Read the FFU slots again and tell the portal; answers when they were judged. */
    slotReport: async () => {
      me.writeCleanupFacts();
      while (me.ffuReporting) await new Promise((r) => setTimeout(r, 10));
      me.ffuReportAt = 0;
      me.refreshFfuReport();
      while (me.ffuReporting) await new Promise((r) => setTimeout(r, 10));
      await me.reportStats();
      return me.ffuReport?.at;
    },
    /** What it tells the other daemon on a timer, told now. */
    tick: () => {
      me.sharedRootTick?.();
      if (me.cfg.parentAdmission) me.reportToParent(true);
    },
    /** Its tray's pause, on or off. */
    pause: ({ on }: { on: boolean }) => void me.pause.command(on),
    /** Its main thread hangs for good, once it has answered (w11614). */
    freeze: () => {
      setTimeout(() => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0), 200);
      return null;
    },
    quit: () => {
      setImmediate(() => quit());
      return null;
    },
  };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      void (async () => {
        const { op, args } = JSON.parse(body) as { op: string; args: never };
        return ops[op](args);
      })().then(
        (r) => res.end(JSON.stringify({ ok: r ?? null })),
        (e: Error) => res.end(JSON.stringify({ error: e.stack ?? String(e) })),
      );
    });
  });
  d.start();
  return {
    d,
    open: async (q) => {
      quit = q;
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const at = path.join(appDir, 'rig.json');
      fs.writeFileSync(`${at}.tmp`, JSON.stringify({ pid: process.pid, port: (server.address() as AddressInfo).port }));
      fs.renameSync(`${at}.tmp`, at);
    },
    close: () => {
      server.close();
      server.closeAllConnections();
    },
  };
}

await main();
