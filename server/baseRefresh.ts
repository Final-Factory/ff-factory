import fs from 'node:fs';
import path from 'node:path';
import { writeFileDurableAsync } from './durable.ts';
import { run, type RunResult } from './proc.ts';
import { withBaseRepoLock } from './sandboxes.ts';
import { fetchBaseClone } from './baseFetch.ts';

/**
 * Keep the base clone the orchestrators read on origin's newest code (w467, change 11 of docs/portal-on-ffbox-host.md).
 * Until now it was fetched only by list_branches and sandbox creation, and its working tree, which the orchestrators
 * read, never moved. Every `repo.refreshMinutes` (default 15, 0 off): fetch, then a detached checkout of
 * config.defaultBase (origin/master), under the same lock as every other git call on that clone. A clone with
 * modified tracked files keeps its HEAD (someone is using it). The portal VM's fff-base-refresh.timer does the same
 * from outside for the main portal's clone; run one of the two there (repo.refreshMinutes 0, or disable that timer). A
 * project's cell always refreshes its own (w11565): only it can read its vault's GitHub token (server/portalGit.ts).
 */

export const DEFAULT_REFRESH_MINUTES = 15;

type Git = (args: string[]) => Promise<RunResult>;

/** One refresh; returns what happened, in a line. */
export async function refreshBaseClone(basePath: string, ref: string, dataDir: string, git: Git = (args) => run('git', ['-C', basePath, ...args], { timeoutMs: 10 * 60_000 })): Promise<string> {
  // Not on the event loop: a stalled disk would hold it (w11167).
  if (!(await fs.promises.access(path.join(basePath, '.git')).then(() => true, () => false))) return `no base clone at ${basePath}`;
  return withBaseRepoLock(async () => {
    // w7790: origin checked, and its approved URL fetched in the portal's own git folder (server/baseFetch.ts).
    const fetched = await fetchBaseClone({ basePath, dataDir, what: 'the base refresh', timeoutMs: 10 * 60_000 });
    if (fetched.code !== 0) return `fetch failed: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`;
    const status = await git(['status', '--porcelain', '--untracked-files=no']);
    if (status.code !== 0) return `git status failed: ${status.stderr.trim().slice(0, 300)}`;
    if (status.stdout.trim()) return 'the base clone has modified files: HEAD left where it is';
    const before = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    const moved = await git(['checkout', '--quiet', '--detach', ref]);
    if (moved.code !== 0) return `checkout of ${ref} failed: ${moved.stderr.trim().slice(0, 300)}`;
    const after = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    return before === after ? `already at ${ref} (${after.slice(0, 9)})` : `moved to ${ref} (${before.slice(0, 9)} → ${after.slice(0, 9)})`;
  });
}

/** How long a base clone may go without a good fetch before it is said (w11565). */
export const FETCH_ALERT_MS = 60 * 60_000;

/** `<dataDir>/base-fetch.json`: kept across restarts, so a portal that restarts more often than once an hour still says it. */
interface FetchRecord {
  /** The last good fetch; absent when there was none yet. */
  okAt?: string;
  /** With no good fetch yet: when the first try failed. */
  since?: string;
  /** This stretch of failures was said, at this time. */
  toldAt?: string;
}

/**
 * Says once, loudly, that the base clone has had no good fetch for an hour (two refresh intervals when that is longer),
 * and once that it works again (w11565: a project's cell failed every 15 minutes with one log line each and nobody knew).
 */
export class BaseFetchAlert {
  private readonly file: string;
  private readonly afterMs: number;
  private readonly notice: (title: string, body: string) => void;
  private readonly now: () => number;
  constructor(o: { dataDir: string; afterMs?: number; notice: (title: string, body: string) => void; now?: () => number }) {
    this.file = path.join(o.dataDir, 'base-fetch.json');
    this.afterMs = o.afterMs ?? FETCH_ALERT_MS;
    this.notice = o.notice;
    this.now = o.now ?? Date.now;
  }

  private read(): FetchRecord {
    try {
      const r: unknown = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      return r && typeof r === 'object' && !Array.isArray(r) ? (r as FetchRecord) : {};
    } catch {
      return {}; // missing or damaged: counted from now
    }
  }

  /** Off the main thread: a busy disk must not hold the portal. */
  private async write(r: FetchRecord) {
    try {
      await writeFileDurableAsync(this.file, `${JSON.stringify(r)}\n`);
    } catch (e) {
      console.warn(`base clone: could not write ${this.file}: ${(e as Error).message}`);
    }
  }

  async fetched() {
    const was = this.read();
    await this.write({ okAt: new Date(this.now()).toISOString() });
    if (was.toldAt) this.notice('The base clone fetches again', `A fetch worked after ${this.length(was)} without one. The orchestrators read current code again.`);
  }

  async failed(why: string) {
    const was = this.read();
    const from = Date.parse(was.okAt ?? was.since ?? '');
    if (Number.isNaN(from)) return this.write({ since: new Date(this.now()).toISOString() });
    if (was.toldAt || this.now() - from < this.afterMs) return;
    await this.write({ ...was, toldAt: new Date(this.now()).toISOString() });
    this.notice('The base clone is not being fetched', `No fetch has worked for ${this.length(was)}, so the orchestrators read old code. The last try: ${why}`);
  }

  private length(r: FetchRecord): string {
    const min = Math.max(0, Math.round((this.now() - Date.parse(r.okAt ?? r.since ?? '')) / 60_000));
    return min < 120 ? `${min} minutes` : `${Math.round(min / 60)} hours`;
  }
}

/** Minutes between refreshes, 0 for none. A cell's own portal is the only one that refreshes its clone, so 0 is the default there (w11565). */
export function refreshMinutesOf(cfg: { repo: { refreshMinutes?: number }; cellMode?: unknown }): number {
  const m = cfg.repo.refreshMinutes ?? DEFAULT_REFRESH_MINUTES;
  return m > 0 ? m : cfg.cellMode ? DEFAULT_REFRESH_MINUTES : 0;
}

export interface BaseRefreshConfig {
  repo: { basePath: string; url?: string; refreshMinutes?: number };
  defaultBase: string;
  dataDir: string;
  cellMode?: unknown;
}

/** One timed refresh: the log line (undefined for nothing to say), with the alert told how the fetch went. */
export async function refreshTick(cfg: BaseRefreshConfig, alert: { fetched(): unknown; failed(why: string): unknown } | undefined, refresh: () => Promise<string>): Promise<string | undefined> {
  let line: string;
  try {
    line = await refresh();
  } catch (e) {
    line = `refresh failed: ${(e as Error).message}`;
  }
  if (/^no base clone at /.test(line)) {
    // A project with no repository has no clone to keep.
    if (!cfg.repo.url) return undefined;
    await alert?.failed(line);
  } else if (/^(fetch|refresh) failed: /.test(line)) await alert?.failed(line);
  else await alert?.fetched();
  return /^already at /.test(line) ? undefined : `base clone: ${line}`;
}

/** Start the timer (server startup); returns a stop function. A failed refresh is logged and tried again next time. */
export function startBaseRefresh(cfg: BaseRefreshConfig, log: (line: string) => void = console.log, notice?: (title: string, body: string) => void): () => void {
  const minutes = refreshMinutesOf(cfg);
  if (!minutes) return () => undefined;
  const alert = notice && new BaseFetchAlert({ dataDir: cfg.dataDir, notice, afterMs: Math.max(FETCH_ALERT_MS, 2 * minutes * 60_000) });
  // A cell's checkout downloads no LFS files (the VM's rule, lib.sh as_fff): it only reads code, and git-lfs has no login there.
  const git: Git | undefined = cfg.cellMode ? (args) => run('git', ['-C', cfg.repo.basePath, ...args], { timeoutMs: 10 * 60_000, env: { ...process.env, GIT_LFS_SKIP_SMUDGE: '1' } }) : undefined;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const line = await refreshTick(cfg, alert, () => refreshBaseClone(cfg.repo.basePath, cfg.defaultBase, cfg.dataDir, git));
      if (line) log(line);
    } finally {
      busy = false;
    }
  };
  const first = setTimeout(() => void tick(), 60_000);
  const every = setInterval(() => void tick(), minutes * 60_000);
  first.unref?.();
  every.unref?.();
  return () => {
    clearTimeout(first);
    clearInterval(every);
  };
}
