import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchBytes } from './agentGit.ts';
import { labelsProblem, stamped, tidyLeftovers, tree, type AgentUvGhDeps, type AgentUvGhResult } from './agentUvGh.ts';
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
 * Also makes `<root>/cache/sccache`, the local disk level, which only the CI runners write (a locked folder under the shared
 * lock: machine/sharedLockPaths.ts SHARED_LOCK_CACHE_DIRS; the slots' sccache is READ_ONLY).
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

/**
 * fs.rmSync with a guard: `target` must be absolute and strictly inside the absolute `base` (`<appDir>/tools` or
 * `<root>/tools`), or it throws and removes nothing. An earlier draft spelled these paths with path.win32 on a POSIX host,
 * got `.` from dirname and removed its own working folder (w8105): every removal here goes through this.
 */
export function rmInside(base: string, target: string, opts: fs.RmOptions = { recursive: true, force: true }): void {
  const rel = path.relative(base, target);
  if (!path.isAbsolute(base) || !path.isAbsolute(target) || !rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`refused to remove ${JSON.stringify(target)}: not an absolute path inside ${JSON.stringify(base)}`);
  }
  fs.rmSync(target, opts);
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

/**
 * The daemon's private copy from archive bytes already checked against the pin: written, unpacked and run (`--version`) in a
 * stage of this run's own inside `<appDir>/tools`, renamed into place, and stamped `{version, archive, exe}` with an
 * exclusive create. The stamp goes first, so a copy half replaced is never ready. Throws on any failure (its stage removed).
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
    rmInside(l.tools, l.stamp, { force: true });
    rmInside(l.tools, l.dir);
    fs.renameSync(unpacked, l.dir);
    fs.writeFileSync(l.stamp, `${JSON.stringify({ version: PINNED_SCCACHE.version, archive: want, exe: digest })}\n`, { flag: 'wx' });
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
 * fresh stage in `<root>/tools`, the program made executable through a handle that follows no link, the stage renamed into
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
  fs.writeFileSync(stampFile, `${JSON.stringify({ version: PINNED_SCCACHE.version, archive: want, tree: true, files: tree(own).files })}\n`);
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
  const stage = path.join(tools, `sccache-${PINNED_SCCACHE.version}.part-${run}`);
  const own = daemonSccacheLayout(d.daemonDir, d.platform);
  try {
    // The local level first, so a machine whose download fails still has the folder the next run finds.
    fs.mkdirSync(sccacheCacheDir(root), { recursive: true });
    tidyLeftovers(tools, 'sccache', run);
    let st = stamped(spec, dir, stampFile, want);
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
      rmInside(tools, stage);
    } catch {
      // left for the next run's tidy
    }
    d.say(`WARNING: sccache: could not put ${PINNED_SCCACHE.version} at ${dir}: ${(e as Error).message}`);
    return undefined;
  }
}

/**
 * Whether the sccache at `<root>/tools/sccache-0.20.1` is the pinned one right now: the stamp check `ensure` starts from, with
 * the archive digest it would compute (`arch` and `platform` are the process's by default), and no more (never the Windows
 * label check, which runs icacls; `worker.ts tools` replaces a copy a Low worker could write). Hashes the copy's few files.
 * Never throws.
 */
export function pinnedSccacheReady(root: string, platform: NodeJS.Platform = process.platform, arch: string = process.arch): { ok: boolean; why: string } {
  const asset = PINNED_SCCACHE.assets[`${platform}-${arch}` as PinnedTarget];
  if (!asset) return { ok: false, why: `no pinned sccache ${PINNED_SCCACHE.version} build for ${platform}-${arch}` };
  try {
    return stamped(specFor(platform), agentSccacheDir(root), agentSccacheStamp(root), asset.sha256);
  } catch (e) {
    return { ok: false, why: `its stamp could not be checked (${(e as Error).message})` };
  }
}
