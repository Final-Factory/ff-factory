import fs from 'node:fs';
import path from 'node:path';
import { hasLocalWork, neverDelete, reposUnder, runCleanup, touchedSince, touchedWhy, within, type CleanupGuard, type CleanupItem, type CleanupRun } from './cleanup.ts';
import { descendants, type ProcLite } from './installLeftovers.ts';
import { expandShortNamesAsync, mentionsKnown, realAsync } from './ownLeftovers.ts';

/**
 * A worker's own temp folder, swept by the daemon once the worker has left (w913, lothsahn, 2026-10-10: "Random clean up
 * commands take a lot of approvals. Is there some way we can build what those cleanup commands are doing into the harness
 * (like we have for trimming the Burst Cache) so that they run every time a worker is done"). Every worker session has a
 * folder of its own, `<install>/tmp/ffa-<session>` (TMP, TEMP and TMPDIR of its process), where its clones, logs, builds,
 * tour output and scratch go; 21 GB of them sat on BEAST on 2026-10-10, up to 8.8 GB for one session, because workers
 * cleaned up by hand or not at all and the daemon's own pass (server/installLeftovers.ts) waits for a stopped session's
 * folder to be untouched for two hours and runs once a day.
 *
 * "A worker is done" is the end of its process with no request left waiting for it (w1097): its requests closed, or handed
 * to another worker (server/resumable.ts; the portal tells the daemon, ToDaemon `resumable`). Until w1097 the end of the
 * process alone counted, so a wait for CI or a person, a stop or a pause emptied the folder of a worker that came back to it
 * (2026-10-12: dcf976fc on w1086 lost its "before" clips and a player build during LothDesktop's V: grow). Once done, the
 * sweep has two steps:
 *
 * 1. after `graceMin` (default 10): everything in the folder goes except git clones (a resumed worker usually wants its clone
 *    back: CI came back red, a review comment) and what a running process still names;
 * 2. after `cloneKeepHours` (default 6, longer than a wait for CI): the clones too, except a clone with work that exists
 *    nowhere else (uncommitted changes, commits no remote has), which stays and is listed.
 *
 * A session that is live again starts over. Nothing outside `<install>/tmp/ffa-*` is looked at, and every item still goes
 * through the clean-up guard (`neverDelete`: the install folder itself, a live session's folder, the Git Bash /tmp, ...).
 */
export interface SweepSettings {
  /** Minutes after the process ended before the first sweep. */
  graceMin: number;
  /** Hours after it ended before the clones go too. */
  cloneKeepHours: number;
  /** An entry changed within this many minutes is left (something still writes there). */
  quietMin: number;
}

export const SWEEP_DEFAULTS: SweepSettings = { graceMin: 10, cloneKeepHours: 6, quietMin: 2 };

export function sweepSettings(raw: unknown): SweepSettings {
  const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const n = (k: keyof SweepSettings, min: number, max: number) => (typeof r[k] === 'number' && Number.isFinite(r[k]) && (r[k] as number) >= min && (r[k] as number) <= max ? (r[k] as number) : SWEEP_DEFAULTS[k]);
  return { graceMin: n('graceMin', 1, 24 * 60), cloneKeepHours: n('cloneKeepHours', 1, 24 * 30), quietMin: n('quietMin', 0, 60) };
}

export interface SweepPlan {
  items: CleanupItem[];
  /** Kept for a person: a clone with work that exists nowhere else. */
  listed: { path: string; why: string }[];
  /** Entries that stay for now, and why (a process names the folder, a clone waits for step 2, recent writes). */
  kept: { path: string; why: string }[];
}

const MIN = 60_000;

/**
 * What the sweep would take from one stopped session's folder. `step` 1: all but clones; 2: clones too (a clone with local
 * work is listed and kept). Reads only.
 */
export async function planSessionSweep(o: {
  dir: string;
  step: 1 | 2;
  root: string;
  guard: CleanupGuard;
  procs?: ProcLite[];
  /** Pids never named a holder (this daemon and its parents). */
  self?: number[];
  settings?: SweepSettings;
  now?: number;
  /** `gone`: the whole session folder, which goes entry by entry: a remote in it proves nothing (w11022). */
  localWork?: (dir: string, gone: string) => Promise<boolean>;
}): Promise<SweepPlan> {
  const plan: SweepPlan = { items: [], listed: [], kept: [] };
  const s = o.settings ?? SWEEP_DEFAULTS;
  const now = o.now ?? Date.now();
  const localWork = o.localWork ?? ((d: string, gone: string) => hasLocalWork(d, 60_000, gone));
  const self = new Set(o.self ?? []);
  if (!within(o.dir, o.root) || path.resolve(o.dir) === path.resolve(o.root) || !/^ffa-/i.test(path.basename(o.dir))) return plan;
  // A process that names the folder (a build started in it, a watcher): the whole folder waits.
  // w6553: the folder's real path once, and every file system look off the event loop (BEAST's daemon held its loop 891 s
  // in synchronous realpaths of this folder, one per process, 2026-11-27 22:06-22:21Z).
  const others = (o.procs ?? []).filter((p) => !self.has(p.pid));
  const realDir = others.length ? await realAsync(o.dir) : o.dir;
  const holders: ProcLite[] = [];
  for (const p of others) if (mentionsKnown(await expandShortNamesAsync(p.cmd), o.dir, realDir)) holders.push(p);
  if (holders.length) {
    const live = new Set<number>();
    for (const h of holders) for (const p of [h, ...descendants(o.procs ?? [], h.pid)]) live.add(p.pid);
    plan.kept.push({ path: o.dir, why: `a process still names it (pid ${[...live].slice(0, 3).join(', ')}): ${holders[0].cmd.slice(0, 100)}` });
    return plan;
  }
  let names: fs.Dirent[] = [];
  try {
    names = await fs.promises.readdir(o.dir, { withFileTypes: true });
  } catch {
    return plan;
  }
  for (const e of names) {
    const p = path.join(o.dir, e.name);
    const no = neverDelete(p, o.guard);
    if (no) {
      plan.kept.push({ path: p, why: no });
      continue;
    }
    if (s.quietMin > 0 && (await touchedSince(p, now - s.quietMin * MIN))) {
      plan.kept.push({ path: p, why: `changed in the last ${s.quietMin} min` });
      continue;
    }
    // At any depth, bare ones too (w11022): one level down was looked at, and a clone at `x/y/work` went as if it were none.
    const { repos, unread } = e.isDirectory() ? await reposUnder(p) : { repos: [], unread: undefined };
    if (repos.length || unread) {
      if (o.step === 1) {
        plan.kept.push({ path: p, why: 'a git clone: kept for the worker\'s return until step 2' });
        continue;
      }
      let work: string | undefined;
      for (const c of repos) if (!work && (await localWork(c.repo, o.dir))) work = c.repo;
      if (!work && unread) {
        plan.kept.push({ path: p, why: `not all of it could be searched for git clones (${unread})` });
        continue;
      }
      if (work) {
        plan.listed.push({ path: p, why: `holds a git clone with uncommitted or unpushed work (${work})` });
        continue;
      }
    }
    plan.items.push({ path: p, rule: 'session-end-temp', why: `left in a stopped session's temp folder (step ${o.step})`, base: o.dir });
  }
  return plan;
}

export interface SweepSession {
  id: string;
  live: boolean;
  /** Stopped, but a request still waits for it (server/resumable.ts, w1097): its folder stays, as a live one's does. */
  resumable?: boolean;
}

export interface SweeperDeps {
  /** The install folder (root.json's root); without one nothing is swept. */
  root?: string;
  /** The agent temp root, `<install>/tmp`. */
  tempRoot: () => string;
  /** Medium agents' own temp root (w5862, machine/mediumFolders.ts), once daemon.json `mediumAgentFolders` is "on". */
  mediumTempRoot?: () => string | undefined;
  /**
   * The portal's welcome has come since the daemon started, so `resumable` is known (w1379): until then every stopped session
   * looks finished, and a daemon restarted while the portal was down would sweep the folders of workers a request waits for.
   * Absent: always ready.
   */
  ready?: () => boolean;
  /** The sessions this daemon knows. */
  sessions: () => SweepSession[];
  /** The folder of a session (cleanup.ts sessionTempDir). */
  dirOf: (sessionId: string) => string;
  guard: () => CleanupGuard;
  procs?: () => Promise<ProcLite[]>;
  self?: () => number[];
  settings?: () => SweepSettings;
  /** `gone`: the whole session folder, which goes entry by entry: a remote in it proves nothing (w11022). */
  localWork?: (dir: string, gone: string) => Promise<boolean>;
  now?: () => number;
  log?: (line: string) => void;
  /** w11194: why session `id` is not finished at this moment, or undefined; asked before each entry's rename and again after it. */
  busyNow?: (id: string) => string | undefined;
  /** Runs the items (default: cleanup.ts runCleanup). */
  run?: (items: CleanupItem[], guard: CleanupGuard, busyNow?: (it: CleanupItem) => Promise<string | undefined>) => Promise<CleanupRun>;
}

interface Track {
  /** When the process was first seen gone. */
  since: number;
  /** The steps done. */
  done: 0 | 1 | 2;
  /** w11194: not looked at before this: something in it was written lately. */
  next?: number;
}

/**
 * The sweep of stopped sessions' folders (see above). `tick()` is called every half minute or so; it only reads the session
 * list until a session has been gone for `graceMin`.
 */
export class SessionSweeper {
  private readonly tracks = new Map<string, Track>();
  private running = false;
  private readonly d: SweeperDeps;
  constructor(deps: SweeperDeps) {
    this.d = deps;
  }

  /** The sessions waiting for a sweep (tests, status). */
  pending(): { id: string; sinceMs: number; done: number }[] {
    const now = (this.d.now ?? Date.now)();
    return [...this.tracks].map(([id, t]) => ({ id, sinceMs: now - t.since, done: t.done }));
  }

  async tick(): Promise<void> {
    if (!this.d.root || this.running || this.d.ready?.() === false) return;
    const now = (this.d.now ?? Date.now)();
    const s = this.d.settings?.() ?? SWEEP_DEFAULTS;
    const known = new Set<string>();
    for (const x of this.d.sessions()) {
      known.add(x.id);
      // It came back (or never left), or it will: the clock starts when it is gone AND no request waits for it (w1097).
      if (x.live || x.resumable) this.tracks.delete(x.id);
      else if (!this.tracks.has(x.id)) this.tracks.set(x.id, { since: now, done: 0 });
    }
    for (const id of [...this.tracks.keys()]) if (!known.has(id)) this.tracks.delete(id);
    this.running = true;
    try {
      for (const [id, t] of this.tracks) {
        const age = now - t.since;
        const step: 1 | 2 | undefined = t.done < 2 && age >= s.cloneKeepHours * 60 * MIN ? 2 : t.done < 1 && age >= s.graceMin * MIN ? 1 : undefined;
        const back = this.d.busyNow;
        if (!step || now < (t.next ?? 0) || back?.(id)) continue;
        const dir = this.d.dirOf(id);
        const roots = [this.d.tempRoot(), this.d.mediumTempRoot?.()].filter((t): t is string => !!t);
        if (!roots.some((t) => within(dir, t))) continue;
        if (!fs.existsSync(dir)) {
          t.done = 2;
          continue;
        }
        // w11194: the wait counts from the last write anywhere in the folder.
        if (s.quietMin > 0 && (await touchedWhy(dir, now - s.quietMin * MIN)) === 'changed') {
          t.next = now + 10 * MIN;
          continue;
        }
        const plan = await planSessionSweep({ dir, step, root: this.d.root, guard: this.d.guard(), procs: await this.d.procs?.().catch(() => undefined), self: this.d.self?.(), settings: s, now, localWork: this.d.localWork });
        // A process that names the folder: look again next tick, do not count the step as done.
        if (plan.kept.some((k) => k.path === dir)) continue;
        const run = await (this.d.run ?? runCleanup)(plan.items, this.d.guard(), back && (async () => back(id)));
        // w11194: it came back, or the portal is away: the step is not done.
        if (back?.(id)) continue;
        t.done = step;
        // Nothing left of it: the folder itself goes (an empty ffa- folder is the session's TMPDIR, made again when it returns).
        if (!plan.kept.length && !plan.listed.length && !run.failed.length) await fs.promises.rmdir(dir).catch(() => undefined);
        const gb = (b: number) => `${(b / 1024 ** 3).toFixed(2)} GB`;
        if (run.removed.length || run.failed.length || plan.listed.length || plan.kept.length) {
          this.d.log?.(
            `session sweep ${path.basename(dir)} (step ${step}, process gone ${Math.round(age / MIN)} min): removed ${run.removed.length} entries, ${gb(run.bytes)}` +
              `${run.failed.length ? `; ${run.failed.length} could not go (${run.failed.slice(0, 2).map((f) => `${path.basename(f.path)}: ${f.why}`).join('; ')})` : ''}` +
              `${plan.listed.length ? `; kept for a person: ${plan.listed.map((l) => path.basename(l.path)).join(', ')}` : ''}` +
              `${plan.kept.length ? `; kept for now: ${plan.kept.slice(0, 4).map((k) => `${path.basename(k.path)} (${k.why})`).join(', ')}` : ''}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }
}
