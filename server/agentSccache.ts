import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fetchBytes } from './agentGit.ts';
import { inventory, labelsProblem, stamped, tidyLeftovers, tree, type AgentUvGhDeps, type AgentUvGhResult, type StampLimits } from './agentUvGh.ts';
import { ownFolderUnder, writeFresh } from './fsLink.ts';
import { PINNED_SCCACHE, SCCACHE_FOLDER } from './sccachePin.ts';
import type { PinnedTarget } from './uvGhPin.ts';

/**
 * The sccache of the shared Rust compile cache (w7864, docs/ffu-sandboxes.md "The compile cache"): `<root>/tools/sccache-0.20.1`
 * holds the program (sccache, sccache.exe on Windows), the pin in sccachePin.ts, stamped in `<root>/tools/sccache-0.20.1.json`.
 * Placed as agentUvGh.ts places the uv and gh, and for the same reasons (Medium, a stage of this run's own, a whole-tree stamp,
 * labels read and never set), but on every OS: the one archive reader is tar (bsdtar on Windows reads the zip), and the pin is
 * the only thing that differs. `worker.ts tools` puts it there at install and update; only the daemon and `worker.ts tools`
 * write it (MEDIUM_TOOLS in machine/lowIntegrity.ts), so a Low worker reads and runs it and cannot swap what Medium runners run.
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

export type AgentSccacheDeps = AgentUvGhDeps;

/** `sccache 0.20.1` is what `--version` prints. */
const says = (stdout: string) => /^sccache (\S+)/.exec(stdout.trim())?.[1];

export async function ensureAgentSccache(root: string, d: AgentSccacheDeps): Promise<AgentUvGhResult | undefined> {
  const dir = agentSccacheDir(root);
  const stampFile = agentSccacheStamp(root);
  const target = `${d.platform}-${d.arch ?? process.arch}` as PinnedTarget;
  const asset = PINNED_SCCACHE.assets[target];
  if (!asset) {
    d.say(`sccache: no pinned sccache ${PINNED_SCCACHE.version} build for ${target}; none is placed (builds run without the compile cache).`);
    return undefined;
  }
  const spec = specFor(d.platform);
  const want = d.sha256 ?? asset.sha256;
  const tools = path.dirname(dir);
  const run = (d.now ?? Date.now)();
  const stage = path.join(tools, `sccache-${PINNED_SCCACHE.version}.part-${run}`);
  let old: string | undefined;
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
    if (st.ok) {
      d.say(`sccache: ${PINNED_SCCACHE.version} at ${dir} (current).`);
      return { dir, status: 'current' };
    }
    if (st.why !== 'none there') d.say(`sccache: the sccache at ${dir} has ${st.why}; it is replaced from a fresh download.`);
    fs.mkdirSync(stage, { recursive: true });
    const bytes = await (d.download ?? fetchBytes)(`${PINNED_SCCACHE.base}/${asset.file}`);
    const sum = crypto.createHash('sha256').update(bytes).digest('hex');
    if (sum !== want) throw new Error(`${asset.file} has SHA-256 ${sum}, not the pinned ${want}`);
    const archive = path.join(stage, asset.file);
    fs.writeFileSync(archive, bytes);
    const out = path.join(stage, 'x');
    fs.mkdirSync(out);
    const tar = d.tar ?? (d.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar');
    const x = await d.exec(tar, ['-xf', archive, '-C', out], { timeoutMs: 10 * 60_000 });
    if (x.code !== 0) throw new Error(`the sccache archive did not unpack: ${(x.stderr || x.stdout).trim().slice(-300)}`);
    fs.rmSync(archive, { force: true });
    const unpacked = path.join(out, asset.inner);
    const missing = spec.exes.find((e) => !fs.existsSync(path.join(unpacked, e)));
    if (missing) throw new Error(`the unpacked archive holds no ${asset.inner}/${missing}`);
    if (d.platform !== 'win32') fs.chmodSync(path.join(unpacked, 'sccache'), 0o755);
    // Only the copy this run unpacked is run, in its own folder, never the installed one (w5717).
    const r = await d.exec(path.join(unpacked, spec.exes[0]!), ['--version'], { timeoutMs: 30_000 });
    const got = r.code === 0 ? says(r.stdout) : undefined;
    if (got !== PINNED_SCCACHE.version) throw new Error(`the unpacked sccache says ${got ?? 'nothing'}, not ${PINNED_SCCACHE.version}`);
    if (fs.existsSync(dir)) {
      old = path.join(tools, `sccache.old-${run}`);
      try {
        fs.renameSync(dir, old);
      } catch (e) {
        d.say(`sccache: the sccache at ${dir} is in use (${(e as NodeJS.ErrnoException).code}); it stays until the next rollout.`);
        fs.rmSync(stage, { recursive: true, force: true });
        return undefined;
      }
    }
    fs.renameSync(unpacked, dir);
    const placed = tree(dir);
    // w8106 (review 23): a worker can write tools/ on macOS and Linux; a link planted at the stamp's name is replaced, never followed
    writeFresh(stampFile, `${JSON.stringify({ version: PINNED_SCCACHE.version, archive: want, tree: true, files: placed.files, sizes: placed.sizes })}\n`, true);
    fs.rmSync(stage, { recursive: true, force: true });
    if (old) fs.rmSync(old, { recursive: true, force: true });
    d.say(`sccache: ${PINNED_SCCACHE.version} placed at ${dir} (the ffu slots use it once their stamp checks, w7864).`);
    return { dir, status: 'installed' };
  } catch (e) {
    // Nothing here may throw: what cannot be removed stays for tidyLeftovers.
    const remove = (p: string) => {
      try {
        fs.rmSync(p, { recursive: true, force: true });
      } catch {
        // left for the next run's tidy
      }
    };
    remove(stage);
    // The copy put aside comes back when the new one did not get its place: a machine keeps the tool it had.
    if (old && !fs.existsSync(dir)) {
      try {
        fs.renameSync(old, dir);
      } catch {
        // left aside: the next run finds none there and places it again
      }
    } else if (old) {
      remove(old);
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
