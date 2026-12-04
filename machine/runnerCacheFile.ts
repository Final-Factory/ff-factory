import fs from 'node:fs';
import path from 'node:path';
import { ownFolderUnder, pinnedOps, readRegularText, writeFresh, type PinnedOp } from '../server/fsLink.ts';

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
 * two looks; each look reads the file on disk and rewrites it whenever it differs from what it should be (nothing remembered).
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
  /** Makes the write or the removal in the work folder, checked (and with `make`, made) as a real folder under the root with no gap for a swap (pinnedOps; tests stand in). Used when `write` and `remove` are not given. */
  pinned?: (root: string, folder: string, opts: { make?: boolean }, ops: PinnedOp[]) => Promise<void>;
  log: (line: string) => void;
}

/**
 * Writes `file` whole through a fresh temp in its folder (`wx`, a stale one unlinked first) and a rename, which replaces a link or
 * a FIFO planted at the name itself, never what it leads to (w8106, review 13). The folder is made and checked first: a real
 * folder of its own under the folder above it, no link or junction on the way (the daemon's tick checks it from the worker root).
 */
export function writeAtomic(file: string, text: string): void {
  const dir = path.dirname(file);
  ownFolderUnder(path.dirname(dir), dir, { make: true });
  writeFresh(file, text, true);
}

/** Keeps each runner's `.ff-compile-cache.env` as the daemon's compile cache setting says: written when its content changes, deleted when there is no cache. Never restarts anything. */
export class RunnerCacheFiles {
  private said = new Set<string>();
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
      const pinned = this.d.pinned ?? pinnedOps;
      for (const r of await this.d.runners()) {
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
          // w8106 (review 13): a job can write _work, so the work folder must be a real folder of its own under the worker root,
          // no link or junction on the way, before the daemon (outside every fence) reads, writes or removes anything in it
          // a look by path first (a read through a swapped folder only sees another file by that name, O_NOFOLLOW and never a
          // FIFO); the change itself is made by pinnedOps in the folder it checks
          try {
            ownFolderUnder(this.d.root, dir);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
            if (want === undefined) continue; // no folder: no file to remove
          }
          const have = read(file);
          const change = async (op: PinnedOp, legacy: () => void) => {
            if (this.d.write || this.d.remove) {
              ownFolderUnder(this.d.root, dir, { make: op.op === 'write' });
              legacy();
            } else await pinned(this.d.root, dir, { make: op.op === 'write' }, [op]);
          };
          if (want === undefined) {
            if (have === undefined && !presentAt(file)) continue;
            await change({ op: 'remove', name: RUNNER_CACHE_FILE }, () => (this.d.remove ?? ((f: string) => fs.rmSync(f, { force: true })))(file));
            this.d.log(`compile cache: removed ${file}: the cache is off or its sccache is not placed (w7864)`);
          } else if (have !== want) {
            await change({ op: 'write', name: RUNNER_CACHE_FILE, text: want, rename: true }, () => (this.d.write ?? writeAtomic)(file, want));
            this.d.log(`compile cache: wrote ${file} for ${r.root}: its next job reads it (w7864)`);
          }
          this.said.delete(r.root);
        } catch (e) {
          if (!this.said.has(r.root)) {
            this.said.add(r.root);
            this.d.log(`compile cache: could not update ${file}: ${(e as Error).message} (w7864)`);
          }
        }
      }
    } catch (e) {
      if (!this.said.has('')) {
        this.said.add('');
        this.d.log(`compile cache: could not list the runners: ${(e as Error).message} (w7864)`);
      }
    } finally {
      this.busy = false;
    }
  }
}

/** A regular file's text, or undefined (w8106, review 15): a FIFO or a link a job planted reads as no file, never waits for a writer. */
const readText = (file: string): string | undefined => readRegularText(file);

function presentAt(file: string): boolean {
  try {
    return fs.lstatSync(file, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
}
