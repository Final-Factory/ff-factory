import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchBytes } from './agentGit.ts';
import { inventory, labelsProblem, rmInside, stamped, tidyLeftovers, tree, type AgentUvGhDeps, type AgentUvGhResult, type StampLimits } from './agentUvGh.ts';
import { ownFolderUnder, writeFresh } from './fsLink.ts';

export { rmInside };
import { PINNED_SCCACHE, SCCACHE_FOLDER } from './sccachePin.ts';
import type { PinnedTarget } from './uvGhPin.ts';

/**
 * The sccache of the shared Rust compile cache (w7864, docs/ffu-sandboxes.md "The compile cache"): `<root>/tools/sccache-0.20.1`
 * holds the program (sccache, sccache.exe on Windows), the pin in sccachePin.ts, stamped in `<root>/tools/sccache-0.20.1.json`.
 * `worker.ts tools` puts it there at install and update, on every OS: the one archive reader is tar (bsdtar on Windows reads
 * the zip), and the pin is the only thing that differs. On Windows only the daemon and `worker.ts tools` write it (MEDIUM_TOOLS
 * in machine/lowIntegrity.ts); on macOS and Linux a fenced worker may write `<root>/tools` (unless sharedLock is on), so the
 * archive is never unpacked or run there (w8105): it is checked against its SHA-256, unpacked and run (`--version`) in a stage
 * inside the daemon's own folder (`<appDir>/tools`, which no fenced worker writes), placed there as the daemon's private copy
 * (the only sccache the daemon's breaker runs, machine/compileCacheBreaker.ts), and `<root>/tools/sccache-0.20.1` is a plain
 * copy of that one's files with a whole-tree stamp (agentUvGh.ts stamped), labels read and never set (Windows).
 * Also makes `<root>/cache/sccache`, the local disk level, which every ffu build writes since w8290 (the CI runners, and the
 * slots' sccache), under the shared lock too (a worker child of `cache` since w8290, machine/sharedLockPaths.ts
 * WORKER_CACHE_CHILDREN); a slot that cannot write it reads it only (machine/compileCache.ts writableDir).
 *
 * Nothing waits on it (lothsahn's lockout rule): a failure only says WARNING and returns undefined, and a machine without it
 * builds as before, with no compile cache. The daemon and `ffu-slot take` use the copy only once its stamp checks
 * (pinnedSccacheReady).
 */

/** The path module a platform's paths are spelled with (a Windows daemon's, whatever runs the test). */
const pathOf = (platform: NodeJS.Platform) => (platform === 'win32' ? path.win32 : path.posix);

/**
 * Where the sccache and its local cache are under a worker root, spelled as `platform` spells paths: the folder, its stamp, the
 * program, and the local disk level (`<root>/cache/sccache`, one folder for every slot and runner on the machine, always under
 * the root, never on C:).
 */
export function sccacheLayout(root: string, platform: NodeJS.Platform = process.platform): { dir: string; stamp: string; exe: string; cache: string } {
  const p = pathOf(platform);
  const dir = p.join(root, 'tools', SCCACHE_FOLDER);
  return { dir, stamp: p.join(root, 'tools', `${SCCACHE_FOLDER}.json`), exe: p.join(dir, platform === 'win32' ? 'sccache.exe' : 'sccache'), cache: p.join(root, 'cache', 'sccache') };
}
export const agentSccacheDir = (root: string) => sccacheLayout(root).dir;
export const agentSccacheStamp = (root: string) => sccacheLayout(root).stamp;
export const sccacheCacheDir = (root: string) => sccacheLayout(root).cache;

const specFor = (platform: NodeJS.Platform) => ({ exes: [platform === 'win32' ? 'sccache.exe' : 'sccache'], pin: PINNED_SCCACHE });

export type AgentSccacheDeps = AgentUvGhDeps & {
  /**
   * The daemon's own folder (`appDir`, `<root>/daemon` by default), which no fenced worker writes. The archive is unpacked and
   * run only there (`<appDir>/tools`), and the daemon's compile cache breaker runs only the copy placed there (w8105).
   */
  daemonDir: string;
  /** fs.renameSync unless a test stands in a Windows lock (w8196). */
  rename?: (from: string, to: string) => void;
};

/** `sccache 0.20.1` is what `--version` prints. */
const says = (stdout: string) => /^sccache (\S+)/.exec(stdout.trim())?.[1];

/**
 * The daemon's private copy, under `<appDir>/tools`, never under the worker-writable `<root>/tools`: its folder, program and
 * stamp. Always spelled with this host's own `path` (only the program's name follows `platform`): these paths are made and
 * removed here, and a path.win32 spelling on a POSIX host once turned a dirname into `.` (w8105).
 */
export function daemonSccacheLayout(daemonDir: string, platform: NodeJS.Platform = process.platform): { tools: string; dir: string; exe: string; stamp: string } {
  const tools = path.join(daemonDir, 'tools');
  const dir = path.join(tools, SCCACHE_FOLDER);
  return { tools, dir, exe: path.join(dir, platform === 'win32' ? 'sccache.exe' : 'sccache'), stamp: path.join(tools, `${SCCACHE_FOLDER}.json`) };
}

const sha256Of = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** chmod a regular file through a handle that follows no link and waits on no FIFO, checked to be a regular file. */
function chmodPlainFile(file: string, mode: number): void {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0));
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`${file} is not a regular file`);
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
}

/** The last program digest daemonSccacheReady computed (one entry), keyed by the file's path, inode, size and times. */
const ownDigest = new Map<string, string>();

/**
 * Whether the daemon's private copy is the one to run: `<appDir>/tools`, its folder and its program are no links, the
 * program is a non-empty regular file, the stamp names this version and the archive digest `sha` (the pinned one for this
 * platform and CPU by default, so a new pin turns it off until the next update places the new one), and the program's
 * SHA-256 is the stamped one (hashed again only when its inode, size or times change). Never throws.
 */
export function daemonSccacheReady(daemonDir: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch, sha?: string): boolean {
  try {
    const want = sha ?? PINNED_SCCACHE.assets[`${platform}-${arch}` as PinnedTarget]?.sha256;
    if (!want || !path.isAbsolute(daemonDir)) return false;
    const l = daemonSccacheLayout(daemonDir, platform);
    if (!fs.lstatSync(l.tools).isDirectory() || !fs.lstatSync(l.dir).isDirectory()) return false;
    const st = fs.lstatSync(l.exe);
    if (!st.isFile() || st.size === 0) return false;
    const ss = fs.lstatSync(l.stamp);
    if (!ss.isFile() || ss.size > 4096) return false;
    const j = JSON.parse(fs.readFileSync(l.stamp, 'utf8')) as { version?: unknown; archive?: unknown; exe?: unknown };
    if (j.version !== PINNED_SCCACHE.version || j.archive !== want || typeof j.exe !== 'string') return false;
    const key = `${l.exe}|${st.ino}|${st.size}|${st.mtimeMs}|${st.ctimeMs}`;
    let got = ownDigest.get(key);
    if (got === undefined) {
      got = sha256Of(l.exe);
      ownDigest.clear();
      ownDigest.set(key, got);
    }
    return got === j.exe;
  } catch {
    return false;
  }
}

/** fs.rmdirSync of an empty folder, with rmInside's guard: `target` absolute and strictly inside the absolute `base` (w8105). */
function rmdirInside(base: string, target: string): void {
  const rel = path.relative(base, target);
  if (!path.isAbsolute(base) || !path.isAbsolute(target) || !rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refused to remove ${JSON.stringify(target)}: not an absolute path inside ${JSON.stringify(base)}`);
  }
  fs.rmdirSync(target);
}

/**
 * Renames the folder `from` to `to`, both inside `base`. Windows refuses to delete a running program (EPERM), so the copy is
 * moved, never removed in place (w8196). A volume that refuses to rename a folder holding a running program (seen allowed on
 * ReFS; NTFS not checked) still renames the program itself: then `to` is made, the entries are moved into it one by one, and
 * `from` removed. Throws with every entry moved back if that fails too, so the folder is as it was.
 */
function moveFolder(base: string, from: string, to: string, rename: (a: string, b: string) => void): void {
  try {
    rename(from, to);
    return;
  } catch (e) {
    if (isLink(from) || !fs.lstatSync(from).isDirectory()) throw e;
  }
  fs.mkdirSync(to);
  const moved: string[] = [];
  try {
    for (const name of fs.readdirSync(from)) {
      rename(path.join(from, name), path.join(to, name));
      moved.push(name);
    }
    rmdirInside(base, from);
  } catch (e) {
    for (const name of moved.reverse()) {
      try {
        rename(path.join(to, name), path.join(from, name));
      } catch {
        // stays in `to`, which the next run's tidyLeftovers removes
      }
    }
    try {
      rmdirInside(base, to);
    } catch {
      // not empty: left for tidyLeftovers
    }
    throw e;
  }
}

/**
 * The daemon's private copy from archive bytes already checked against the pin: written, unpacked and run (`--version`) in a
 * stage of this run's own inside `<appDir>/tools`, renamed into place after the old copy is set aside (w8196), and stamped
 * `{version, archive, exe}` with an exclusive create. A copy half replaced is never ready: its stamp names other bytes. Throws on any failure (its stage removed).
 */
async function placeDaemonCopy(daemonDir: string, bytes: Buffer, want: string, inner: string, d: AgentSccacheDeps, run: number): Promise<void> {
  const l = daemonSccacheLayout(daemonDir, d.platform);
  const exeName = path.basename(l.exe);
  fs.mkdirSync(l.tools, { recursive: true });
  if (!fs.lstatSync(l.tools).isDirectory()) throw new Error(`${l.tools} is not a folder`);
  tidyLeftovers(l.tools, 'sccache', run);
  const stage = path.join(l.tools, `${SCCACHE_FOLDER}.part-${run}`);
  fs.mkdirSync(stage);
  try {
    const archive = path.join(stage, 'archive');
    fs.writeFileSync(archive, bytes, { flag: 'wx' });
    const out = path.join(stage, 'x');
    fs.mkdirSync(out);
    const tar = d.tar ?? (d.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar');
    const x = await d.exec(tar, ['-xf', archive, '-C', out], { timeoutMs: 10 * 60_000 });
    if (x.code !== 0) throw new Error(`the sccache archive did not unpack: ${(x.stderr || x.stdout).trim().slice(-300)}`);
    const unpacked = path.join(out, inner);
    const exe = path.join(unpacked, exeName);
    if (!fs.existsSync(exe) || !fs.lstatSync(exe).isFile()) throw new Error(`the unpacked archive holds no ${inner}/${exeName}`);
    if (d.platform !== 'win32') chmodPlainFile(exe, 0o755);
    const v = await d.exec(exe, ['--version'], { timeoutMs: 30_000 });
    const got = v.code === 0 ? says(v.stdout) : undefined;
    if (got !== PINNED_SCCACHE.version) throw new Error(`the unpacked sccache says ${got ?? 'nothing'}, not ${PINNED_SCCACHE.version}`);
    const digest = sha256Of(exe);
    const rename = d.rename ?? fs.renameSync;
    // w8196: the old copy is set aside, never removed in place, so a program a runner still runs cannot stop the new one going
    // in; until the new stamp is written the old stamp names a program that is not there, or not these bytes, so none is ready
    const old = fs.existsSync(l.dir) || isLink(l.dir) ? path.join(l.tools, `sccache.old-${run}`) : undefined;
    if (old) moveFolder(l.tools, l.dir, old, rename);
    try {
      rename(unpacked, l.dir);
    } catch (e) {
      if (old) moveFolder(l.tools, old, l.dir, rename);
      throw e;
    }
    rmInside(l.tools, l.stamp, { force: true });
    fs.writeFileSync(l.stamp, `${JSON.stringify({ version: PINNED_SCCACHE.version, archive: want, exe: digest })}\n`, { flag: 'wx' });
    if (old) {
      try {
        rmInside(l.tools, old);
      } catch {
        // a program still running there: left for tidyLeftovers once it has ended
      }
    }
  } finally {
    try {
      rmInside(l.tools, stage);
    } catch {
      // left for the next run's tidyLeftovers
    }
  }
}

/**
 * `<root>/tools/sccache-0.20.1` as a plain copy of the daemon's private one: its regular files copied (COPYFILE_EXCL) into a
 * fresh stage in `<appDir>/tools` (no worker can swap it for a link mid-copy; the same volume, both under the root), the program made executable through a handle that follows no link, the stage renamed into
 * place, and the stamp written from the daemon's copy's own digests. Nothing is unpacked or run under `<root>/tools`, which
 * a fenced worker may write on macOS and Linux. Returns the folder put aside, if any, for the caller to remove.
 */
function copyIntoTools(own: string, dir: string, stampFile: string, stage: string, want: string, d: AgentSccacheDeps, run: number): string | undefined {
  const tools = path.dirname(dir);
  fs.mkdirSync(stage);
  for (const name of fs.readdirSync(own).sort()) {
    const src = path.join(own, name);
    if (!fs.lstatSync(src).isFile()) throw new Error(`the daemon's copy holds ${name}, which is no regular file`);
    fs.copyFileSync(src, path.join(stage, name), fs.constants.COPYFILE_EXCL);
  }
  if (d.platform !== 'win32') chmodPlainFile(path.join(stage, 'sccache'), 0o755);
  let old: string | undefined;
  if (fs.existsSync(dir) || isLink(dir)) {
    old = path.join(tools, `sccache.old-${run}`);
    fs.renameSync(dir, old);
  }
  try {
    fs.renameSync(stage, dir);
  } catch (e) {
    if (old) fs.renameSync(old, dir);
    throw e;
  }
  const placed = tree(own);
  // w8106 (review 23): a link planted at the stamp's name is replaced, never followed
  writeFresh(stampFile, `${JSON.stringify({ version: PINNED_SCCACHE.version, archive: want, tree: true, files: placed.files, sizes: placed.sizes })}\n`, true);
  return old;
}

const isLink = (p: string) => {
  try {
    return fs.lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

export async function ensureAgentSccache(root: string, d: AgentSccacheDeps): Promise<AgentUvGhResult | undefined> {
  const dir = agentSccacheDir(root);
  const stampFile = agentSccacheStamp(root);
  const target = `${d.platform}-${d.arch ?? process.arch}` as PinnedTarget;
  const asset = PINNED_SCCACHE.assets[target];
  if (!asset) {
    d.say(`sccache: no pinned sccache ${PINNED_SCCACHE.version} build for ${target}; none is placed (builds run without the compile cache).`);
    return undefined;
  }
  if (!path.isAbsolute(root) || !path.isAbsolute(d.daemonDir)) {
    d.say(`WARNING: sccache: the worker root (${root}) and the daemon's folder (${d.daemonDir}) must be absolute paths; nothing is placed.`);
    return undefined;
  }
  const spec = specFor(d.platform);
  const want = d.sha256 ?? asset.sha256;
  const tools = path.dirname(dir);
  const run = (d.now ?? Date.now)();
  const own = daemonSccacheLayout(d.daemonDir, d.platform);
  // the tools/ copy is staged in the daemon's own tools folder, which no worker writes (w8114 review), and renamed across
  const stage = path.join(own.tools, `sccache-${PINNED_SCCACHE.version}_tools.part-${run}`);
  try {
    // The local level first, so a machine whose download fails still has the folder the next run finds.
    fs.mkdirSync(sccacheCacheDir(root), { recursive: true });
    tidyLeftovers(tools, 'sccache', run);
    let st = stamped(spec, dir, stampFile, want, SCCACHE_LIMITS);
    // Its bytes are the pinned ones, but who could write them is in its labels, which only a fresh copy resets (Windows).
    if (st.ok && d.platform === 'win32') {
      const bad = await labelsProblem(dir, d);
      if (bad) st = { ok: false, why: bad };
    }
    const ownOk = daemonSccacheReady(d.daemonDir, d.platform, d.arch ?? process.arch, want);
    if (st.ok && ownOk) {
      d.say(`sccache: ${PINNED_SCCACHE.version} at ${dir} (current).`);
      return { dir, status: 'current' };
    }
    if (!ownOk) {
      const bytes = await (d.download ?? fetchBytes)(`${PINNED_SCCACHE.base}/${asset.file}`);
      const sum = crypto.createHash('sha256').update(bytes).digest('hex');
      if (sum !== want) throw new Error(`${asset.file} has SHA-256 ${sum}, not the pinned ${want}`);
      await placeDaemonCopy(d.daemonDir, bytes, want, asset.inner, d, run);
      if (!daemonSccacheReady(d.daemonDir, d.platform, d.arch ?? process.arch, want)) throw new Error(`the daemon's copy at ${own.dir} does not check after placing it`);
      d.say(`sccache: the daemon's own copy placed at ${own.exe} (the compile cache breaker runs only this one, w8105).`);
    }
    if (st.ok) {
      d.say(`sccache: ${PINNED_SCCACHE.version} at ${dir} (current).`);
      return { dir, status: 'current' };
    }
    if (st.why !== 'none there') d.say(`sccache: the sccache at ${dir} has ${st.why}; it is replaced from the daemon's checked copy.`);
    fs.mkdirSync(tools, { recursive: true });
    const old = copyIntoTools(own.dir, dir, stampFile, stage, want, d, run);
    if (old) {
      try {
        rmInside(tools, old);
      } catch {
        // left for the next run's tidyLeftovers
      }
    }
    d.say(`sccache: ${PINNED_SCCACHE.version} placed at ${dir} (the ffu slots use it once their stamp checks, w7864).`);
    return { dir, status: 'installed' };
  } catch (e) {
    // Nothing here may throw: what cannot be removed stays for tidyLeftovers.
    try {
      rmInside(own.tools, stage);
    } catch {
      // left for the next run's tidy
    }
    d.say(`WARNING: sccache: could not put ${PINNED_SCCACHE.version} at ${dir}: ${(e as Error).message}`);
    return undefined;
  }
}

/**
 * What the sccache copy is checked up to (w8106, review 16): the archive unpacks to 3 files (sccache, LICENSE, README.md), so 64
 * entries of any kind, 8 folders deep and 256 MiB in all are far past a real copy, and a copy over them is refused without a byte
 * hashed. A worker can write the folder on macOS and Linux; the daemon looks at it every minute.
 */
export const SCCACHE_LIMITS: Required<StampLimits> = { maxEntries: 64, maxDepth: 8, maxBytes: 256 * 1024 * 1024 };

/**
 * A signature of the copy and its stamp from lstat calls alone: each entry's name, kind, size, mtime, inode and ctime (a program
 * swapped in with its mtime put back still has another ctime and inode), under the same bounded walk as the check. Undefined
 * when the walk is over its limits or anything cannot be looked at: then the full check runs (and refuses what is over).
 */
function signature(dir: string, stampFile: string, now = Date.now()): string | undefined {
  try {
    const parts: string[] = [];
    let newest = 0;
    const one = (name: string, st: fs.Stats) => {
      newest = Math.max(newest, st.ctimeMs, st.mtimeMs);
      parts.push(`${name}\0${st.mode}\0${st.size}\0${st.mtimeMs}\0${st.ino}\0${st.ctimeMs}\0${st.nlink}`);
    };
    one('<dir>', fs.lstatSync(dir));
    const stampSt = fs.lstatSync(stampFile, { throwIfNoEntry: false });
    parts.push(stampSt ? '' : '<no stamp>');
    if (stampSt) one('<stamp>', stampSt);
    const inv = inventory(dir, SCCACHE_LIMITS, (rel, st) => one(rel, st));
    // racily clean (as git's index): a file changed within RACY_MS of the look may be changed again within the same clock tick
    // of a file system that keeps coarse times, with nothing in its signature to show it; such an answer is not remembered
    return inv.over || newest > now - RACY_MS ? undefined : parts.join('\n');
  } catch {
    return undefined;
  }
}

/** A copy changed this recently is hashed at every look (signature). */
const RACY_MS = 1000;

/** pinnedSccacheReady's answers by root, platform and arch, with the signature each was had at (w8106, review 12). */
const readyMemo = new Map<string, { sig: string; result: { ok: boolean; why: string } }>();

/**
 * Whether the sccache at `<root>/tools/sccache-0.20.1` is the pinned one right now: the stamp check `ensure` starts from, with
 * the archive digest it would compute (`arch` and `platform` are the process's by default), and no more (never the Windows
 * label check, which runs icacls; `worker.ts tools` replaces a copy a Low worker could write). Hashes the copy's few files, only
 * when their lstat signature changed since the last answer (w8106), and refuses a copy over SCCACHE_LIMITS unhashed. Never throws.
 */
export function pinnedSccacheReady(root: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): { ok: boolean; why: string } {
  const asset = PINNED_SCCACHE.assets[`${platform}-${arch}` as PinnedTarget];
  if (!asset) return { ok: false, why: `no pinned sccache ${PINNED_SCCACHE.version} build for ${platform}-${arch}` };
  const dir = agentSccacheDir(root);
  const stampFile = agentSccacheStamp(root);
  const key = `${root}\0${platform}\0${arch}`;
  try {
    // tools and the copy's folder are real folders of the root, no link or junction (w8106 review 3: a link there was walked)
    let own;
    try {
      own = ownFolderUnder(root, dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { ok: false, why: 'none there' };
      throw e;
    }
    // The daemon asks every minute: the program is hashed again only when a name, size, mtime, inode or ctime under it changed.
    const sig = signature(dir, stampFile);
    const had = readyMemo.get(key);
    if (sig !== undefined && had?.sig === sig) return had.result;
    let result = stamped(specFor(platform), dir, stampFile, asset.sha256, SCCACHE_LIMITS);
    // still the same real folder of the root after the hashing (w8106 review 4): one swapped for a link meanwhile is no answer
    const after = ownFolderUnder(root, dir);
    if (after.dev !== own.dev || after.ino !== own.ino || after.real !== own.real) result = { ok: false, why: `${dir} was replaced while it was checked` };
    // the signature again after the check: a change while it ran is not remembered as checked
    if (sig !== undefined && signature(dir, stampFile) === sig) readyMemo.set(key, { sig, result });
    else readyMemo.delete(key);
    return result;
  } catch (e) {
    return { ok: false, why: `its stamp could not be checked (${(e as Error).message})` };
  }
}
