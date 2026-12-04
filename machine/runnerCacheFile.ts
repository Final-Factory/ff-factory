import fs from 'node:fs';
import path from 'node:path';

/**
 * w7864: where a CI runner finds the machine's compile cache. The daemon writes one file per runner, `<work folder>/.ff-compile-cache.env`
 * (the work folder is the `workFolder` of the runner's own `.runner`, default `_work`: the parent of RUNNER_TEMP inside a job), and
 * ci-actions' rust-cache.sh reads it at the start of each job. Nothing is put in the runner's .env or service and nothing is ever
 * restarted for it: a change reaches the next job, and a port that is allocated late appears in the file later.
 *
 * KEY=value lines, the five names below only, a name with no value left out. The file is there only while the cache is on and the
 * sccache is placed (FF_SCCACHE has a value); it is deleted when the cache is off or the program is not ready.
 *
 * Only a runner this daemon serves is given one: its folder AND its resolved work folder both inside the worker root, and (when the
 * daemon says so) a runner that serves ffu. A runner elsewhere on the machine (another install's, or a `workFolder` that is an absolute
 * path out of the root) is left untouched: no file written, none removed. A job can write `_work`, so the file may be replaced between
 * two looks; each look reads the file on disk and rewrites it whenever it differs from what it should be.
 *
 * w8107 (w7864 review 12): the daemon remembers, in memory, the files it wrote or found as they should be at the last look. A
 * remembered file that no runner wants at this look is removed: its runner left the list, stopped serving ffu, is no configured
 * runner any more, or names another work folder. A file an earlier daemon process wrote, and one that was never this daemon's (a
 * runner elsewhere, a stale file it never wrote), is not found this way and stays, unless its runner is listed at some look of this daemon: then the file is
 * remembered (as it is, or after it is rewritten) like one this daemon wrote. A file is removed by its path, whatever it holds. Nothing is removed when the lister throws; a
 * lister that swallows a failure (an unreadable folder, `.runner` or root.json) has the files removed, and they are written again at
 * the next look that lists the runners. On win32 a path is compared without case (the runner list may spell a folder either way).
 */

export const RUNNER_CACHE_FILE = '.ff-compile-cache.env';
/** The names the file may hold (ci-actions' rust-cache.sh accepts these and no others). */
export const RUNNER_CACHE_NAMES = ['FF_COMPILE_CACHE_URL', 'FF_COMPILE_CACHE_DIR', 'FF_COMPILE_CACHE_GB', 'FF_SCCACHE', 'FF_SCCACHE_PORT'] as const;

/** The runner's work folder: `.runner`'s "workFolder" resolved against the runner's folder, `_work` when it says none. Undefined when `.runner` is not there (not a configured runner). */
export function runnerWorkFolder(root: string, platform: NodeJS.Platform = process.platform, read: (file: string) => string | undefined = readText): string | undefined {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const text = read(p.join(root, '.runner'));
  if (text === undefined) return undefined;
  let name = '_work';
  try {
    const j = JSON.parse(text.replace(/^﻿/, '')) as { workFolder?: unknown };
    if (typeof j.workFolder === 'string' && j.workFolder.trim() && !/[\0\r\n]/.test(j.workFolder)) name = j.workFolder.trim();
  } catch {
    // a .runner that is not JSON still names a runner: the default folder
  }
  return p.resolve(root, name);
}

/** Whether `p` is `root` or inside it: both resolved, case-insensitively on win32, and no `..` or other drive in between. */
export function insideRoot(root: string, p: string, platform: NodeJS.Platform = process.platform): boolean {
  const m = platform === 'win32' ? path.win32 : path.posix;
  const fold = (x: string) => (platform === 'win32' ? x.toLowerCase() : x);
  const rel = m.relative(fold(m.resolve(root)), fold(m.resolve(p)));
  return !m.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${m.sep}`);
}

/** The file's text for a runner given the daemon's pairs (compileCacheEnv + withRunnerPort); undefined (no file) while FF_SCCACHE has no value. */
export function runnerCacheText(pairs: readonly [string, string][]): string | undefined {
  const m = new Map(pairs);
  if (!m.get('FF_SCCACHE')) return undefined;
  const out = RUNNER_CACHE_NAMES.flatMap((k) => {
    const v = m.get(k);
    return v && !/[\0\r\n]/.test(v) ? [`${k}=${v}`] : [];
  });
  return `${out.join('\n')}\n`;
}

export interface RunnerCacheFilesDeps {
  platform: NodeJS.Platform;
  /** The worker root (daemon.json root): a runner's folder and its work folder must both be inside it. */
  root: string;
  /** Whether the runner at this folder serves ffu (its .runner's repository or group). Absent: every runner inside the root. */
  serves?: (root: string) => boolean;
  /** The runners' folders this daemon manages (its own, by the ownership rule). */
  runners: () => Promise<{ root: string }[]> | { root: string }[];
  /** The compile cache's pairs for this runner now: compileCacheEnv's four and the runner's port. Empty: the cache is not ready. */
  env: (root: string) => [string, string][];
  read?: (file: string) => string | undefined;
  /** Writes through a temp file in the same folder and a rename. */
  write?: (file: string, text: string) => void;
  remove?: (file: string) => void;
  log: (line: string) => void;
}

export function writeAtomic(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    fs.renameSync(tmp, file);
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/** Keeps each runner's `.ff-compile-cache.env` as the daemon's compile cache setting says: written when its content changes, deleted when there is no cache. Never restarts anything. */
export class RunnerCacheFiles {
  private said = new Set<string>();
  /** The files written, or found as they should be, at the last look (by `this.key`), each with the runner folder it is for (w8107). */
  private written = new Map<string, { file: string; runner: string }>();
  private busy = false;
  private readonly d: RunnerCacheFilesDeps;
  constructor(d: RunnerCacheFilesDeps) {
    this.d = d;
  }

  /** One look at every runner; never throws, and a look still running is not started again. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const read = this.d.read ?? readText;
      const write = this.d.write ?? writeAtomic;
      const remove = this.d.remove ?? ((f: string) => fs.rmSync(f, { force: true }));
      const runners = await this.d.runners();
      /** The files this look keeps (by `this.key`): a remembered file not in here is stale once the look is done. */
      const kept = new Set<string>();
      for (const r of runners) {
        const skip = !insideRoot(this.d.root, r.root, this.d.platform) ? 'its folder is outside the worker root' : this.d.serves && !this.d.serves(r.root) ? 'it does not serve ffu' : undefined;
        const dir = skip ? undefined : runnerWorkFolder(r.root, this.d.platform, read);
        const out = !skip && dir && !insideRoot(this.d.root, dir, this.d.platform) ? `its work folder ${dir} is outside the worker root` : undefined;
        if (skip ?? out) {
          if (!this.said.has(`skip ${r.root}`)) {
            this.said.add(`skip ${r.root}`);
            this.d.log(`compile cache: no ${RUNNER_CACHE_FILE} for ${r.root}: ${skip ?? out} (w7864)`);
          }
          continue;
        }
        this.said.delete(`skip ${r.root}`);
        if (!dir) continue;
        const file = (this.d.platform === 'win32' ? path.win32 : path.posix).join(dir, RUNNER_CACHE_FILE);
        try {
          const want = runnerCacheText(this.d.env(r.root));
          const have = read(file);
          if (want === undefined) {
            if (have !== undefined) {
              remove(file);
              this.d.log(`compile cache: removed ${file}: the cache is off or its sccache is not placed (w7864)`);
            }
            this.written.delete(this.key(file));
          } else {
            kept.add(this.key(file));
            if (have !== want) {
              write(file, want);
              this.d.log(`compile cache: wrote ${file} for ${r.root}: its next job reads it (w7864)`);
            }
            this.written.set(this.key(file), { file, runner: r.root });
          }
          this.said.delete(r.root);
        } catch (e) {
          kept.add(this.key(file)); // a write that failed this look is tried again at the next, not taken for stale
          if (!this.said.has(r.root)) {
            this.said.add(r.root);
            this.d.log(`compile cache: could not update ${file}: ${(e as Error).message} (w7864)`);
          }
        }
      }
      this.dropStale(kept, read, remove);
    } catch (e) {
      if (!this.said.has('')) {
        this.said.add('');
        this.d.log(`compile cache: could not list the runners: ${(e as Error).message} (w7864)`);
      }
    } finally {
      this.busy = false;
    }
  }

  /** A file's key in `written` and `kept`: case-folded on win32, where `C:\\X` and `c:\\x` are one file. */
  private key(file: string): string {
    return this.d.platform === 'win32' ? file.toLowerCase() : file;
  }

  /** w8107: removes each remembered file this look did not keep (its runner left the list, no longer serves ffu, or moved its work folder). */
  private dropStale(kept: Set<string>, read: (file: string) => string | undefined, remove: (file: string) => void): void {
    for (const [k, { file, runner }] of [...this.written]) {
      if (kept.has(k)) continue;
      const key = `stale ${file}`;
      try {
        // defensive: every remembered path was inside the worker root when it was written, and the root does not change
        if (insideRoot(this.d.root, file, this.d.platform) && read(file) !== undefined) {
          remove(file);
          this.d.log(`compile cache: removed ${file}: ${runner} is no longer a runner of this daemon that serves ffu there (w8107)`);
        }
        this.written.delete(k);
        this.said.delete(key);
      } catch (e) {
        // kept in memory: tried again at the next look
        if (!this.said.has(key)) {
          this.said.add(key);
          this.d.log(`compile cache: could not remove the stale ${file}: ${(e as Error).message} (w8107)`);
        }
      }
    }
  }
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}
