import fs from 'node:fs';
import path from 'node:path';
import { writeFileDurableAsync } from './durable.ts';
import { run, type RunResult } from './proc.ts';
import { withBaseRepoLock } from './sandboxes.ts';
import { fetchBaseClone } from './baseFetch.ts';
import { baseCloneNone } from './baseClone.ts';

/**
 * Keep the base clone the orchestrators read on origin's newest code (w467, change 11 of docs/portal-on-ffbox-host.md).
 * Until now it was fetched only by list_branches and sandbox creation, and its working tree, which the orchestrators
 * read, never moved. Every `repo.refreshMinutes` (default 15, 0 off): fetch, then a detached checkout of
 * config.defaultBase (origin/master), under the same lock as every other git call on that clone. A clone with
 * modified tracked files keeps its HEAD (someone is using it), except a cell's own (`saveModified` below). The portal VM's fff-base-refresh.timer does the same
 * from outside for the main portal's clone; run one of the two there (repo.refreshMinutes 0, or disable that timer). A
 * project's cell always refreshes its own (w11565): only it can read its vault's GitHub token (server/portalGit.ts).
 */

export const DEFAULT_REFRESH_MINUTES = 15;

type Git = (args: string[]) => Promise<RunResult>;

/** Where a cell keeps what it found modified in its base clone: one commit per time, in the clone itself. */
export const SAVED_REFS = 'refs/ff-saved/';

/**
 * Keep the clone's modified tracked files, staged and not, as a commit under refs/ff-saved/, then put the files back to HEAD.
 * Returns the ref, or why nothing was touched. `git stash create` writes the commit without changing a file.
 */
async function saveModified(basePath: string, git: Git, now: Date): Promise<{ ref: string } | { why: string }> {
  const err = (r: RunResult) => (r.stderr || r.stdout).trim().slice(0, 300);
  // A folder in a tracked file's place: the commit would not hold the untracked files in it, and the reset removes them.
  const gone = await git(['diff', '--name-only', '--diff-filter=D', '-z', 'HEAD']);
  if (gone.code !== 0) return { why: err(gone) };
  for (const f of gone.stdout.split('\0').filter(Boolean)) {
    const dir = await fs.promises.lstat(path.join(basePath, f)).then((st) => st.isDirectory(), () => false);
    if (dir) return { why: `${f} is a folder now` };
  }
  const made = await git(['-c', 'user.name=FF Factory', '-c', 'user.email=ff-factory@users.noreply.github.com', 'stash', 'create', 'found modified by the base refresh']);
  const sha = made.stdout.trim();
  if (made.code !== 0 || !/^[0-9a-f]{40,64}$/.test(sha)) return { why: err(made) || 'git made no commit of them' };
  const ref = `${SAVED_REFS}${now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z')}-${sha.slice(0, 9)}`;
  const kept = await git(['update-ref', ref, sha]);
  if (kept.code !== 0) return { why: err(kept) };
  const reset = await git(['reset', '--quiet', '--hard', 'HEAD']);
  return reset.code === 0 ? { ref } : { why: `kept as ${ref}, but the reset failed: ${err(reset)}` };
}

/**
 * One refresh; returns what happened, in a line. `ownClone`: the clone is the portal's alone (a project's cell, w11565), so
 * modified files there are saved aside and HEAD moves; elsewhere they may be a person's work, and HEAD stays.
 */
export async function refreshBaseClone(basePath: string, ref: string, dataDir: string, git: Git = (args) => run('git', ['-C', basePath, ...args], { timeoutMs: 10 * 60_000 }), ownClone = false): Promise<string> {
  // Not on the event loop: a stalled disk would hold it (w11167).
  if (!(await fs.promises.access(path.join(basePath, '.git')).then(() => true, () => false))) return `no base clone at ${basePath}`;
  return withBaseRepoLock(async () => {
    // w7790: origin checked, and its approved URL fetched in the portal's own git folder (server/baseFetch.ts).
    const fetched = await fetchBaseClone({ basePath, dataDir, what: 'the base refresh', timeoutMs: 10 * 60_000 });
    if (fetched.code !== 0) return `fetch failed: ${(fetched.stderr || fetched.stdout).trim().slice(0, 300)}`;
    const status = await git(['status', '--porcelain', '--untracked-files=no']);
    if (status.code !== 0) return `git status failed: ${status.stderr.trim().slice(0, 300)}`;
    let saved = '';
    if (status.stdout.trim()) {
      if (!ownClone) return 'the base clone has modified files: HEAD left where it is';
      const s = await saveModified(basePath, git, new Date());
      if ('why' in s) return `modified files could not be saved aside, HEAD left where it is: ${s.why}`;
      saved = `; modified files (${status.stdout.trim().split('\n').slice(0, 5).map((l) => l.trim()).join(', ')}) kept as ${s.ref}`;
    }
    const before = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    const moved = await git(['checkout', '--quiet', '--detach', ref]);
    if (moved.code !== 0) return `checkout of ${ref} failed: ${moved.stderr.trim().slice(0, 300)}${saved}`;
    const after = (await git(['rev-parse', 'HEAD'])).stdout.trim();
    if (before !== after) return `moved to ${ref} (${before.slice(0, 9)} → ${after.slice(0, 9)})${saved}`;
    return saved ? `put back at ${ref} (${after.slice(0, 9)})${saved}` : `already at ${ref} (${after.slice(0, 9)})`;
  });
}

/** How long a base clone may go without a good refresh before it is said (w11565). */
export const FETCH_ALERT_MS = 60 * 60_000;

/** `<dataDir>/base-fetch.json`: kept across restarts, so a portal that restarts more often than once an hour still says it. */
interface FetchRecord {
  /** The last good refresh; absent when there was none yet. */
  okAt?: string;
  /** With no good refresh yet: when the first try failed. */
  since?: string;
  /** This stretch of failures was said, at this time. */
  toldAt?: string;
}

/**
 * Says once, loudly, that the base clone has had no good refresh (a fetch, and HEAD moved) for an hour (two refresh intervals when that is longer),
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
    if (was.toldAt) this.notice('The base clone is refreshed again', `A refresh worked after ${this.length(was)} without one. The orchestrators read current code again.`);
  }

  async failed(why: string) {
    const was = this.read();
    const from = Date.parse(was.okAt ?? was.since ?? '');
    if (Number.isNaN(from)) return this.write({ since: new Date(this.now()).toISOString() });
    if (was.toldAt || this.now() - from < this.afterMs) return;
    await this.write({ ...was, toldAt: new Date(this.now()).toISOString() });
    this.notice('The base clone is not being refreshed', `No refresh has worked for ${this.length(was)}, so the orchestrators read old code. The last try: ${why}`);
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
    // Removed on purpose from a main portal (w11649).
    if (baseCloneNone(cfg)) return undefined;
    await alert?.failed(line);
  } else if (/^((fetch|refresh|git status) failed: |checkout of .* failed: |modified files could not be saved)/.test(line)) await alert?.failed(line);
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
  // Only the clone in the cell's own folder, beside its data/: a basePath set elsewhere may be a person's.
  const ownClone = !!cfg.cellMode && path.dirname(path.resolve(cfg.repo.basePath)) === path.dirname(path.resolve(cfg.dataDir));
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const line = await refreshTick(cfg, alert, () => refreshBaseClone(cfg.repo.basePath, cfg.defaultBase, cfg.dataDir, git, ownClone));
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
