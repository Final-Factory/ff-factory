// The daemon's du-style disk breakdown (w8091, docs/disk-usage.md): which folders it walks, how it runs the walker at the
// lowest priority with a time budget, when it runs, and the last result it keeps (<appDir>/disk-usage.json) for the
// portal's disk_usage tool and for workers on the machine. Read only: nothing here deletes, moves or changes a file
// outside its own result file.
//
// A scan is incremental, so a busy disk still gets a useful answer: a shape pass lists each root's folders to its depth
// without entering the deepest ones (the units: cache/slots/<name>, sandboxes/<id>/<part>), then each unit is walked whole,
// the ones never walked first and then the oldest, until the time budget runs out. A unit not reached this time keeps its
// numbers from the scan that last walked it, with their age (measured on LothDesktop, 2026-12-04: one depth-first walk of
// V:\ffw cut by its budget under load walked 26k entries, all in one folder, and every other folder read 0).
import { perProject } from '../server/projectRun.ts';
import { execFileOffThread } from '../server/spawnThread.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isDiskUsageReport, type DiskUsageAnswer, type DiskUsageReport, type VolumeUsage, type WalkNode, type WalkResult } from '../shared/diskUsage.ts';
import type { VolumeStat } from '../server/cleanup.ts';
import { cscOffThread } from './cscOffThread.ts';
import { csHelperAsync } from './csHelper.ts';
import { isSlotCache, slotCloneBytes } from './slotClones.ts';

/** Folder names never entered nor named past (secret folders, lothsahn: "leave secret folders out of the output"). */
export const DISK_USAGE_SKIP = ['secrets', 'gh-app', 'hosts', 'vault', '.ssh', '.gnupg'];

/** The file the last result is kept in: written in place, so the fences' give-back holds (server/daemonReads.ts). */
export const diskUsageFile = (appDir: string) => path.join(appDir, 'disk-usage.json');

/** One root to walk and how deep its folders are listed. */
export interface DiskRoot {
  path: string;
  depth: number;
}

/**
 * The roots: the install folder three levels deep (so cache/slots/<name> and sandboxes/<id>/<part> each have a line), and
 * the sandbox root and the daemon's own folder two deep when they lie outside it. A root inside another is walked once, as
 * part of the outer one; a root on Windows' system drive is never walked (lothsahn: nothing on C:).
 */
export function diskRoots(o: { root?: string; sandboxRoot?: string; appDir?: string; systemDrive?: string; platform?: NodeJS.Platform }, real: (p: string) => string = realOrSelf): DiskRoot[] {
  const win = (o.platform ?? process.platform) === 'win32';
  const sys = (o.systemDrive ?? process.env.SystemDrive ?? 'C:').toLowerCase();
  // On Windows a root written \\?\C:\..., \\.\C:\... or \??\C:\... is the same drive: the prefix goes before the C: check (w8179).
  const key = (p: string) => (win ? p.replace(/\//g, '\\').replace(/^(\\\\[?.]\\|\\\?\?\\)(?=[a-z]:)/i, '').replace(/\\+$/, '').toLowerCase() : p.replace(/\/+$/, ''));
  const sep = win ? '\\' : '/';
  const out: DiskRoot[] = [];
  const add = (p: string | undefined, depth: number) => {
    if (!p) return;
    const r = real(p);
    if (win && key(r).startsWith(sys)) return;
    if (out.some((x) => key(r) === key(x.path) || key(r).startsWith(key(x.path) + sep))) return;
    out.push({ path: r, depth });
  };
  add(o.root, 3);
  add(o.sandboxRoot, 2);
  add(o.appDir, 2);
  return out;
}

function realOrSelf(p: string): string {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return p;
  }
}

async function realOrSelfAsync(p: string): Promise<string> {
  try {
    return await fs.promises.realpath(p);
  } catch {
    return p;
  }
}

/** Async twin of diskRoots: resolves each root off the main event loop so a disk stall never freezes diskUsage.tick (w11567). */
export async function diskRootsAsync(
  o: { root?: string; sandboxRoot?: string; appDir?: string; systemDrive?: string; platform?: NodeJS.Platform },
  real: (p: string) => Promise<string> = realOrSelfAsync,
): Promise<DiskRoot[]> {
  const resolved = new Map<string, string>();
  for (const p of [o.root, o.sandboxRoot, o.appDir]) if (p && !resolved.has(p)) resolved.set(p, await real(p));
  return diskRoots(o, (p) => resolved.get(p) ?? p);
}

/** One walker run: a root's shape pass (shallow), or the unit pass over `units` (each walked whole, in order). */
export interface WalkSpec {
  root?: string;
  units?: string[];
  depth: number;
  shallow?: boolean;
  budgetMs: number;
  workMs: number;
  restMs: number;
  skip: string[];
}

/** The walker's arguments, the same for the C# helper and the node script; the units go on its stdin. */
export const walkArgs = (s: WalkSpec): string[] => [
  '--max-depth',
  String(s.depth),
  '--budget-ms',
  String(Math.max(1000, Math.round(s.budgetMs))),
  '--work-ms',
  String(s.workMs),
  '--rest-ms',
  String(s.restMs),
  ...s.skip.flatMap((n) => ['--skip', n]),
  ...(s.shallow ? ['--shallow'] : []),
  ...(s.units ? ['--stdin'] : [s.root ?? '']),
];

/** How the walker is started on this OS: the command, its arguments and what the report says about it. */
export interface WalkCommand {
  cmd: string;
  args: string[];
  how: string;
  /** After the spawn: lower the child further (nice, ionice). */
  lower?: (pid: number) => void;
}

/**
 * Windows: the C# helper (FindFirstFileEx, large fetch; background mode, idle CPU, set by itself), else the node script at
 * the idle class. Linux: the node script at nice 19 and ionice's idle class. macOS: under taskpolicy -b (background: CPU and
 * I/O throttled, the darwin background band), and nice 19.
 */
export function walkCommand(o: { platform: NodeJS.Platform; helper?: string; node: string; script: string; ionice?: string; taskpolicy?: string; setPriority?: (pid: number, p: number) => void; run?: (cmd: string, args: string[]) => void }, spec: WalkSpec): WalkCommand {
  const setPriority = o.setPriority ?? ((pid, p) => os.setPriority(pid, p));
  const nice = (pid: number) => {
    try {
      setPriority(pid, os.constants.priority.PRIORITY_LOW);
    } catch {
      // gone already, or not allowed: the walker's own duty cycle still holds it down
    }
  };
  const args = walkArgs(spec);
  if (o.platform === 'win32' && o.helper) return { cmd: o.helper, args, how: 'Windows helper (FindFirstFileEx, background mode, idle CPU, duty cycle)', lower: nice };
  if (o.platform === 'darwin' && o.taskpolicy) return { cmd: o.taskpolicy, args: ['-b', o.node, o.script, ...args], how: 'node walker under taskpolicy -b (background CPU and I/O), nice 19, duty cycle', lower: nice };
  const ionice = o.platform === 'linux' && o.ionice;
  return {
    cmd: o.node,
    args: [o.script, ...args],
    how: `node walker, ${o.platform === 'win32' ? 'idle class (the C# helper could not be built)' : 'nice 19'}${ionice ? ', ionice idle' : ''}, duty cycle`,
    lower: (pid) => {
      nice(pid);
      if (ionice) o.run?.(ionice, ['-c', '3', '-p', String(pid)]);
    },
  };
}

/** The walkers running now, ended by stopWalks when the daemon shuts down (a walk never outlives its daemon). */
const liveWalks = perProject<Set<{ kill(signal?: NodeJS.Signals | number): boolean }>>();

/** Set by stopWalks: no walker starts after it (a scan still running cannot spawn its next one, review w8131). */
const walksStopped = perProject<boolean>();

/** Lets walkers start again after stopWalks: a new DiskUsage (a new daemon in the same process, as tests make) calls it. */
export function resumeWalks(): void {
  walksStopped.now = false;
}

/** Ends every walk still running and lets no new one start (the daemon's shutdown). */
export function stopWalks(): number {
  walksStopped.now = true;
  const mine = [...(liveWalks.now ?? [])];
  liveWalks.now = undefined;
  for (const c of mine) c.kill('SIGKILL');
  return mine.length;
}

/** What one walker run gave: its results (one per line it finished), and why it gave none or fewer. */
export interface WalkRun {
  results: WalkResult[];
  error?: string;
}

/**
 * Run one walker: each JSON line it finished. Killed when it outlives its budget by two minutes. Started off the event loop
 * (w10397: its start alone held LothDesktop's daemon 38.9 s, 2026-12-23 08:28Z).
 */
export function runWalk(c: WalkCommand, spec: WalkSpec, exec: typeof execFileOffThread = execFileOffThread): Promise<WalkRun> {
  return new Promise((resolve) => {
    if (walksStopped.now) {
      resolve({ results: [], error: 'not started: the daemon is shutting down' });
      return;
    }
    const gone = new AbortController();
    let pid: number | undefined;
    // By pid at once when it is known (a shutdown does not wait for the thread), else as soon as the thread has started it.
    const live = {
      kill: () => {
        gone.abort();
        if (pid === undefined) return true;
        try {
          return process.kill(pid, 'SIGKILL');
        } catch {
          return false; // gone already
        }
      },
    };
    const finish = (stdout: string, stderr: string, why?: string) => {
      liveWalks.now?.delete(live);
      const err = stderr.trim() ? `: ${stderr.trim().slice(0, 300)}` : '';
      const results: WalkResult[] = [];
      // Every whole line: a walker cut off mid-line loses only that line.
      for (const line of stdout.split('\n')) {
        try {
          const r = JSON.parse(line) as WalkResult;
          if (Array.isArray(r?.nodes)) results.push(r);
        } catch {
          // a partial or empty line
        }
      }
      resolve({ results, ...(why || !results.length ? { error: why ? `${why}${err}` : `the walker gave no result${err}` } : {}) });
    };
    (liveWalks.now ??= new Set()).add(live);
    try {
      exec(
        c.cmd,
        c.args,
        {
          windowsHide: true,
          timeout: spec.budgetMs + 120_000,
          maxBuffer: 64 * 1024 * 1024,
          signal: gone.signal,
          ...(spec.units ? { input: `${spec.units.join('\n')}\n` } : {}),
          onPid: (p) => {
            pid = p;
            if (walksStopped.now) live.kill();
            else c.lower?.(p);
          },
        },
        (e, stdout, stderr) => finish(stdout, stderr, e ? `the walker ${e.signal ? `ended on ${e.signal}` : typeof e.code === 'number' ? `ended with ${e.code}` : `failed: ${e.message.slice(0, 300)}`}` : undefined),
      );
    } catch (e) {
      finish('', '', `could not start the walker: ${(e as Error).message}`);
    }
  });
}

/** The real walker for one spec on this OS (realWalk), with the line the report shows for how it ran. */
export type Walker = (spec: WalkSpec) => Promise<WalkRun & { how?: string }>;

export interface DiskUsageDeps {
  machine?: string;
  appDir: string;
  roots(): DiskRoot[] | Promise<DiskRoot[]>;
  walk: Walker;
  /** How much of each slot cache is shared clones (default slotCloneBytes: macOS only, w11626). */
  slotClones?: typeof slotCloneBytes;
  /** Ends the walkers running and refuses new ones (default stopWalks; a test gives its own). */
  stopWalks?: () => number;
  statfs(p: string): Promise<VolumeStat | undefined>;
  /** Free space is short now (below the clean-up's soft threshold, or the pool's warn line). */
  low(): boolean;
  log(line: string): void;
  now?: () => number;
  /** The whole scan's budget across its roots (default 60 min). */
  budgetMs?: number;
  /** The scheduled scan's interval (default 24 h) and, while space is short, the shorter one (default 3 h). */
  everyMs?: number;
  lowEveryMs?: number;
  /** After a scan where a root's shape pass failed (not a shutdown, not the budget): the first retry this soon (1 h; w8179), each one after it twice as long, up to everyMs (w8206). */
  retryEveryMs?: number;
}

/** The start of a root's error when its shape pass failed and it kept the last report's folders (w8179). */
export const SHAPE_FAILED = 'the shape pass failed: ';

/** A refresh within this long of the last scan's end answers the last one instead (the scan is not free). */
export const REFRESH_FLOOR_MS = 10 * 60_000;

/** The shape passes' share of the budget at most: the unit walks need the rest. */
const SHAPE_SHARE = 0.5;

const joinUnit = (root: string, rel: string) => path.join(root, ...rel.split('/'));

export class DiskUsage {
  private last?: DiskUsageReport;
  private current?: { since: string; why: string; done: Promise<DiskUsageReport> };
  /** Set by stop (the daemon's shutdown): the scan running ends at its next step, keeps nothing, and none starts again. */
  private stopped = false;
  private readonly now: () => number;
  private readonly d: DiskUsageDeps;

  constructor(d: DiskUsageDeps) {
    this.d = d;
    this.now = d.now ?? Date.now;
    // A stopped DiskUsage before this one (an earlier daemon in this process) left walksStopped set; this one's scans are
    // guarded by its own stop flag (halt), so the module flag only bridges a stop to a spawn already on its way (w8179).
    if (!d.stopWalks) resumeWalks();
    try {
      const x = JSON.parse(fs.readFileSync(diskUsageFile(d.appDir), 'utf8'));
      if (isDiskUsageReport(x)) this.last = x;
    } catch {
      // none yet
    }
  }

  get lastReport(): DiskUsageReport | undefined {
    return this.last;
  }

  /** The scheduled turn (called every few minutes): a scan when none is kept, the last is a day old, or space is short and it is 3 h old. */
  tick(): Promise<DiskUsageReport> | undefined {
    if (this.current || this.stopped) return undefined;
    const age = this.last ? this.now() - Date.parse(this.last.finishedAt) : Infinity;
    const every = this.d.everyMs ?? 24 * 3600_000;
    // A root whose shape pass failed kept its earlier numbers, but the report is not a fresh one for it: try again sooner
    // than the daily scan (review w8136, w8179), backed off (review w8206) so a root that fails on every scan does not cost
    // a whole scan an hour for ever: each retry that fails again doubles the wait (1 h, 2 h, 4 h, ...) up to the daily
    // scan's, and from there it stays daily. This decides alone while such a root is kept (the daily and low-space scans
    // would start the count again). The count is the kept report's why ("retry N"), so a restart keeps it; a refresh
    // asked through disk_usage starts it again.
    if (this.last?.roots.some((r) => r.error?.startsWith(SHAPE_FAILED))) {
      const n = Number(/^retry (\d+)$/.exec(this.last.why)?.[1] ?? 0);
      const wait = Math.min((this.d.retryEveryMs ?? 3600_000) * 2 ** n, every);
      return age >= wait ? this.run(`retry ${n + 1}`) : undefined;
    }
    if (age >= every) return this.run(this.last ? 'schedule' : 'start');
    if (this.d.low() && age >= (this.d.lowEveryMs ?? 3 * 3600_000)) return this.run('low-space');
    return undefined;
  }

  /** The tool's read: the last report, and with refresh a new scan unless one runs or ended within REFRESH_FLOOR_MS. */
  ask(refresh: boolean): DiskUsageAnswer {
    let note: string | undefined;
    if (refresh && !this.current && !this.stopped) {
      const age = this.last ? this.now() - Date.parse(this.last.finishedAt) : Infinity;
      if (age < REFRESH_FLOOR_MS) note = `not rescanned: the last scan ended ${Math.round(age / 60_000)} min ago (a new one is taken at most every ${REFRESH_FLOOR_MS / 60_000} min)`;
      else this.run('asked').catch((e) => this.d.log(`disk usage: the scan failed: ${(e as Error).message}`));
    }
    return { ...(this.last ? { report: this.last } : {}), ...(this.current ? { running: { since: this.current.since, why: this.current.why } } : {}), ...(note ? { note } : {}) };
  }

  /** The scan running now, if any. */
  get running(): Promise<DiskUsageReport> | undefined {
    return this.current?.done;
  }

  /**
   * The daemon's shutdown: ends the walker running now and every one after it (stopWalks), ends the scan at its next step
   * without writing its result (the kept file stays the last whole report), and starts no scan again. Review w8131: before
   * this, the scan spawned the next root's walker after the kill, which outlived the daemon, and a kill during the shape
   * pass overwrote the kept file with an empty report.
   */
  stop(): number {
    this.stopped = true;
    return (this.d.stopWalks ?? stopWalks)();
  }

  run(why: string): Promise<DiskUsageReport> {
    if (this.current) return this.current.done;
    if (this.stopped) return Promise.reject(new Error('disk usage: stopped (the daemon is shutting down)'));
    const since = new Date(this.now()).toISOString();
    const done = this.scan(since, why).finally(() => {
      this.current = undefined;
    });
    this.current = { since, why, done };
    return done;
  }

  /** Ends a scan once stop was called: it throws, so nothing after it spawns or writes. */
  private halt(): void {
    if (this.stopped) throw new Error('disk usage: scan ended: the daemon is shutting down; the last kept report stays');
  }

  private async scan(startedAt: string, why: string): Promise<DiskUsageReport> {
    const t0 = this.now();
    const budget = this.d.budgetMs ?? 60 * 60_000;
    const left = () => budget - (this.now() - t0);
    const rawRoots = this.d.roots();
    const roots = Array.isArray(rawRoots) ? rawRoots : await rawRoots;
    const base = { workMs: 100, restMs: 100, skip: DISK_USAGE_SKIP };
    let how = '';
    // 1. The shape of each root, its deepest folders (the units) listed and not entered.
    const shapes: WalkResult[] = [];
    // Roots whose shape pass failed and kept the last report's folders (their units are not walked: the walker just failed).
    const kept = new Set<WalkResult>();
    for (const r of roots) {
      const room = Math.min(left(), budget * SHAPE_SHARE);
      if (room < 5_000) {
        shapes.push({ root: r.path, sizeKind: 'apparent', maxDepth: r.depth, complete: false, entries: 0, ms: 0, nodes: [], error: 'not scanned: the time budget ran out before it' });
        continue;
      }
      this.halt();
      const w = await this.d.walk({ ...base, root: r.path, depth: r.depth, shallow: true, budgetMs: room });
      this.halt();
      how ||= w.how ?? '';
      if (w.results[0]) {
        shapes.push(w.results[0]);
        continue;
      }
      // Failed (the walker did not start, crashed or said nothing): the root keeps its earlier folders, each with the age of
      // its numbers, rather than an empty line (review w8136, w8179).
      const error = `${SHAPE_FAILED}${w.error ?? 'no result'}`;
      const prior = this.last?.roots.find((x) => x.root === r.path);
      if (prior?.nodes.length) {
        const copy: WalkResult = { ...structuredClone(prior), complete: false, error: `${error} (its folders' numbers are the last scan's, each with its age)` };
        delete copy.units;
        kept.add(copy);
        shapes.push(copy);
      } else shapes.push({ root: r.path, sizeKind: 'apparent', maxDepth: r.depth, complete: false, entries: 0, ms: 0, nodes: [], error });
    }
    // 2. The units, never walked first, then the oldest walk first; each keeps its last numbers when not reached.
    const before = new Map<string, WalkNode>();
    for (const w of this.last?.roots ?? []) for (const n of w.nodes) if (n.u) before.set(`${w.root}\0${n.p}`, n);
    const units: { shape: WalkResult; node: WalkNode; abs: string; prior?: WalkNode }[] = [];
    for (const s of shapes) for (const n of s.nodes) if (n.u && !kept.has(s)) units.push({ shape: s, node: n, abs: joinUnit(s.root, n.p), prior: before.get(`${s.root}\0${n.p}`) });
    // Equally stale units take turns across the root's top folders (cache, sandboxes, tmp, ...), so a scan cut short still
    // covers every area a little, not one folder's thousands of units in a row (measured on LothDesktop: in listing order a
    // 5-minute scan under load walked 35 units, all in tools/).
    const turn = new Map<string, number>();
    const rank = new Map<(typeof units)[number], number>();
    for (const u of units) {
      const top = `${u.shape.root}\0${u.node.p.split('/')[0]}`;
      const k = turn.get(top) ?? 0;
      turn.set(top, k + 1);
      rank.set(u, k);
    }
    // The stalest first by the last time a unit was tried, not the age of its numbers: a unit whose walk the budget cuts
    // short keeps its earlier whole count (and that count's age) but goes to the back, so one huge folder cannot take every
    // scan's budget and leave the rest stale for ever (review w8127).
    const stale = (u: (typeof units)[number]) => Math.max(u.prior?.at ?? -1, u.prior?.t ?? -1);
    units.sort((a, b) => stale(a) - stale(b) || rank.get(a)! - rank.get(b)!);
    // Each result is matched to its folder by the root it echoes, never by its place in the output.
    const walked = new Map<string, WalkResult>();
    let unitError: string | undefined;
    if (units.length && left() >= 5_000) {
      this.halt();
      const w = await this.d.walk({ ...base, units: units.map((u) => u.abs), depth: 0, budgetMs: left() });
      this.halt();
      how ||= w.how ?? '';
      for (const r of w.results) walked.set(r.root, r);
      unitError = w.error;
    }
    const at = this.now();
    for (const u of units) {
      const r = walked.get(u.abs);
      const n = u.node;
      const prior = u.prior?.at !== undefined ? u.prior : undefined;
      const keep = () => {
        const { b, f, d, m, l, e, i, s, at: was } = prior!;
        Object.assign(n, { b, f, d, m: Math.max(m, n.m), at: was }, l ? { l } : {}, e ? { e } : {}, i ? { i } : {}, s ? { s } : {});
      };
      if (!r) {
        // Not reached in this scan: its last counts, with their age, and when it was last tried.
        if (prior) keep();
        else n.i = 1;
        if (u.prior?.t !== undefined) n.t = u.prior.t;
        continue;
      }
      n.t = at;
      if (r.error) {
        if (prior) keep();
        else n.i = 1;
        n.e = (n.e ?? 0) + 1;
        continue;
      }
      let b = 0, f = 0, d = 0, m = n.m, l = 0, e = 0;
      for (const x of r.nodes) {
        b += x.b;
        f += x.f;
        d += x.d;
        m = Math.max(m, x.m);
        l += x.l ?? 0;
        e += x.e ?? 0;
      }
      // A walk the budget cut short is a floor: an earlier whole count, or a larger earlier floor, is kept over it.
      if (!r.complete && prior && (!prior.i || prior.b >= b)) {
        keep();
        continue;
      }
      Object.assign(n, { b, f, d, m, at }, l ? { l } : {}, e ? { e } : {}, r.complete ? {} : { i: 1 as const });
      u.shape.entries += r.entries;
      if (r.secret) u.shape.secret = (u.shape.secret ?? 0) + r.secret;
      if (r.sizeKind === 'allocated') u.shape.sizeKind = 'allocated';
    }
    // 3. Of the slot caches walked whole now, how much is only shared clones. All of them are read, a clone family counting
    // once across them. A reading that fails leaves the sizes as du has them and never fails the scan.
    const slots = units.filter((u) => isSlotCache(u.node.p));
    if (slots.some((u) => u.node.at === at && !u.node.i)) {
      const c = await (this.d.slotClones ?? slotCloneBytes)(slots.map((u) => u.abs));
      this.halt();
      for (const u of slots) {
        const s = c.shared.get(u.abs);
        if (s && u.node.at === at && !u.node.i) u.node.s = Math.min(s, u.node.b);
      }
      if (c.error) this.d.log(`disk usage: the slot caches' shared clones were read for ${c.shared.size} of ${slots.length}: ${c.error}`);
    }
    for (const s of shapes) {
      if (kept.has(s)) {
        const mineK = s.nodes.filter((n) => n.u);
        const was = mineK.filter((n) => n.at !== undefined).map((n) => n.at!);
        s.units = { n: mineK.length, now: 0, earlier: was.length, never: mineK.length - was.length, ...(was.length ? { oldest: Math.min(...was) } : {}) };
        continue;
      }
      const mine = units.filter((u) => u.shape === s);
      s.complete = s.complete && !s.error && mine.every((u) => !u.node.i && u.node.at === at);
      s.ms = this.now() - t0;
      s.units = {
        n: mine.length,
        now: mine.filter((u) => u.node.at === at).length,
        earlier: mine.filter((u) => u.node.at !== undefined && u.node.at !== at).length,
        never: mine.filter((u) => u.node.at === undefined).length,
        ...(mine.some((u) => u.node.at !== undefined && u.node.at !== at) ? { oldest: Math.min(...mine.filter((u) => u.node.at !== undefined).map((u) => u.node.at!)) } : {}),
      };
      if (!s.error && unitError && mine.some((u) => u.node.at !== at)) s.error = unitError;
    }
    const report: DiskUsageReport = {
      v: 1,
      ...(this.d.machine ? { machine: this.d.machine } : {}),
      startedAt,
      finishedAt: new Date(this.now()).toISOString(),
      why,
      how: how || 'walker',
      volumes: await this.volumes(roots.map((r) => r.path)),
      roots: shapes,
    };
    this.halt();
    this.last = report;
    try {
      // In place (truncate and write the same file): its read give-back on the fences is by inode (server/daemonReads.ts).
      await fs.promises.mkdir(this.d.appDir, { recursive: true });
      await fs.promises.writeFile(diskUsageFile(this.d.appDir), JSON.stringify(report));
    } catch (e) {
      this.d.log(`disk usage: could not keep the result: ${(e as Error).message}`);
    }
    const entries = shapes.reduce((a, r) => a + r.entries, 0);
    this.d.log(`disk usage: scanned ${shapes.length} root(s), ${entries} entries, ${walked.size} of ${units.length} folders walked in ${Math.round((this.now() - t0) / 1000)} s (${why})${shapes.some((r) => !r.complete) ? '; not complete' : ''}`);
    return report;
  }

  /** df: each volume once (by device), with the roots on it. */
  private async volumes(paths: string[]): Promise<VolumeUsage[]> {
    const out: (VolumeUsage & { dev?: number })[] = [];
    for (const p of paths) {
      const s = await this.d.statfs(p).catch(() => undefined);
      const same = s?.dev !== undefined ? out.find((v) => v.dev === s.dev) : undefined;
      if (same) same.paths.push(p);
      else out.push({ paths: [p], ...(s ? { totalBytes: s.total, freeBytes: s.free, dev: s.dev } : {}) });
    }
    return out.map(({ dev: _dev, ...v }) => v);
  }
}

/** The real walker for this OS: builds the Windows helper once (into <appDir>/bin), finds ionice and taskpolicy. */
export function realWalk(appDir: string, log: (s: string) => void): Walker {
  let helper: Promise<string | undefined> | undefined;
  let ionice: Promise<string | undefined> | undefined;
  let taskpolicy: Promise<string | undefined> | undefined;
  const script = path.join(import.meta.dirname, 'diskUsageWalk.ts');
  const findFirst = async (cands: string[]): Promise<string | undefined> => {
    for (const c of cands) if (await fs.promises.access(c).then(() => true, () => false)) return c;
    return undefined;
  };
  return async (spec) => {
    if (process.platform === 'win32') helper ??= csHelperAsync(appDir, path.join(import.meta.dirname, 'winDiskUsage.cs'), 'ffdiskusage', 'disk usage: the walker', log, undefined, undefined, cscOffThread);
    if (process.platform === 'linux') ionice ??= findFirst(['/usr/bin/ionice', '/bin/ionice']);
    if (process.platform === 'darwin') taskpolicy ??= findFirst(['/usr/sbin/taskpolicy']);
    const c = walkCommand(
      {
        platform: process.platform,
        helper: helper ? await helper : undefined,
        node: process.execPath,
        script,
        ionice: ionice ? await ionice : undefined,
        taskpolicy: taskpolicy ? await taskpolicy : undefined,
        run: (cmd, args) => {
          execFileOffThread(cmd, args, { windowsHide: true }, () => undefined);
        },
      },
      spec,
    );
    return { ...(await runWalk(c, spec)), how: c.how };
  };
}
