/**
 * w5615, review w6212 B1/B2: the daemon copies and writes for the players broker and the slot caches without lending a
 * worker its own rights. Every copy whose source a worker can change (its build, its cache clone, under "warn" the shared
 * seeds too) runs with a worker's rights on this machine, never the daemon's:
 * - macOS: inside the workers' Seatbelt profile (server/workerFence.ts) with its read rules on, the target's folder writable;
 * - Linux: under ff-landlock.py with the workers' write lock and its read half (machine/writeLock.ts);
 * - Windows: in the Low node copy (machine/lowIntegrity.ts LowCopies), so it reads only what a Low worker reads.
 * A link or junction in the source then reaches only what the worker could read anyway, and so does a folder swapped for
 * one while the copy runs (the check-then-copy race of a copy made with the daemon's rights). Where this machine has no
 * worker fence the workers' reads are not fenced either, so the plain copy adds nothing they could not read; it still
 * never follows a link inside the tree (cp -R copies a link as a link; the Windows walk below never enters one).
 * A built player holds no link (measured: none in m5's players/slot1-0, a Mac .app): with `links: "refuse"` a copy that
 * holds one is removed and refused, so nothing the daemon later writes or deletes inside it goes through a link.
 */
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fencedArgv, type WorkerFence } from '../server/workerFence.ts';
import { FF_LANDLOCK, LOCK_PYTHON } from './writeLock.ts';

/**
 * The real path, by the OS (realpathSync.native: GetFinalPathNameByHandle on Windows). The JS realpathSync returns a
 * junction whose target is stored as `\??\Global\F:\...` (what `mklink /J` writes in a worker session) unresolved
 * (review w6247, measured on BEAST with Node 24.22.1).
 */
export const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};

/** Async twin of real: uses fs.promises.realpath (libuv uv_fs_realpath / GetFinalPathNameByHandle on Windows, off the event loop, w11879). */
export const realAsync = async (p: string): Promise<string> => {
  try {
    return await fs.promises.realpath(p);
  } catch {
    return path.resolve(p);
  }
};

/**
 * `p` is a link or junction: lstat says so, or its entry in the parent folder does. Node's lstat reports a junction
 * stored as `\??\Global\X:\...` as a plain folder (libuv reads only the `\??\X:\` and `\??\UNC\` forms as a
 * link), while readdir's Dirent takes it from the reparse attribute and says link (review w6247, measured on BEAST).
 */
export function isLinkAt(p: string): boolean {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return true;
  } catch {
    return false;
  }
  const name = path.basename(p);
  try {
    return fs.readdirSync(path.dirname(p), { withFileTypes: true }).some((e) => e.name === name && e.isSymbolicLink());
  } catch {
    return true; // a folder whose parent cannot be listed is not one the daemon writes in
  }
}

/** Async twin of isLinkAt: keeps lstat and parent readdir off the main event loop (w11879). */
export async function isLinkAtAsync(p: string): Promise<boolean> {
  try {
    if ((await fs.promises.lstat(p)).isSymbolicLink()) return true;
  } catch {
    return false;
  }
  const name = path.basename(p);
  try {
    return (await fs.promises.readdir(path.dirname(p), { withFileTypes: true })).some((e) => e.name === name && e.isSymbolicLink());
  } catch {
    return true; // a folder whose parent cannot be listed is not one the daemon writes in
  }
}

/**
 * The first link in a tree (its relative path; '.' for the top itself), or undefined. Each entry's Dirent says whether
 * it is a link, which sees every Windows junction (isLinkAt); a Dirent link is never walked into.
 */
export function linkIn(tree: string): string | undefined {
  if (isLinkAt(tree)) return '.';
  const st = fs.lstatSync(tree);
  if (!st.isDirectory()) return undefined;
  const walk = (rel: string): string | undefined => {
    for (const e of fs.readdirSync(path.join(tree, rel), { withFileTypes: true })) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isSymbolicLink()) return r;
      if (e.isDirectory()) {
        const x = walk(r);
        if (x) return x;
      }
    }
    return undefined;
  };
  return walk('');
}

/** Async twin of linkIn: keeps lstat and readdir off the main event loop (w11879). */
export async function linkInAsync(tree: string): Promise<string | undefined> {
  if (await isLinkAtAsync(tree)) return '.';
  const st = await fs.promises.lstat(tree);
  if (!st.isDirectory()) return undefined;
  const walk = async (rel: string): Promise<string | undefined> => {
    for (const e of await fs.promises.readdir(path.join(tree, rel), { withFileTypes: true })) {
      const r = rel ? path.join(rel, e.name) : e.name;
      if (e.isSymbolicLink()) return r;
      if (e.isDirectory()) {
        const x = await walk(r);
        if (x) return x;
      }
    }
    return undefined;
  };
  return walk('');
}

/**
 * A plain folder (not a link or junction, nor below one) at `base/rel`: `dir` itself is no link, and its real path is
 * `rel` under the real `base`. The daemon checks this before it writes or deletes in a folder a worker can change.
 */
export function plainDirAt(dir: string, base: string, rel: string): boolean {
  try {
    if (isLinkAt(dir) || !fs.lstatSync(dir).isDirectory()) return false;
  } catch {
    return false;
  }
  const want = path.join(real(base), rel);
  const got = real(dir);
  return process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;
}

/** Async twin of plainDirAt: keeps lstat, readdir and realpath off the main event loop (w11879). */
export async function plainDirAtAsync(dir: string, base: string, rel: string): Promise<boolean> {
  try {
    if ((await isLinkAtAsync(dir)) || !(await fs.promises.lstat(dir)).isDirectory()) return false;
  } catch {
    return false;
  }
  const [baseReal, got] = await Promise.all([realAsync(base), realAsync(dir)]);
  const want = path.join(baseReal, rel);
  return process.platform === 'win32' ? got.toLowerCase() === want.toLowerCase() : got === want;
}

/**
 * Write a file without following a link at its name. On POSIX a link (or file) there is removed first, then the file is made
 * new with `wx` (O_CREAT|O_EXCL), which never follows a link and fails if one was planted in between. On Windows `wx` follows
 * a junction or a file link to a missing target and makes that target (measured in CI, w8299), so there the file is made
 * under a random name beside it and renamed over the name (writeFileSafe, w8312), which replaces a link, never follows it.
 */
export function writeNew(file: string, data: string): void {
  if (process.platform === 'win32') return writeFileSafe(file, data);
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, data, { flag: 'wx' });
}

/**
 * Made beside it under a random name (`wx`), then renamed over `file` (a rename replaces a link at `file`, never follows it).
 * On Windows a rename never replaces a junction (EPERM, measured on BEAST with Node 24.22.1), and a worker makes one with
 * no privilege (a file symlink needs one it lacks): the junction itself is removed (rmdir takes the reparse point, never
 * its target's files) and the rename made again (w6475).
 */
export function writeFileSafe(file: string, data: string): void {
  // w8312: 24 random hex characters, so no worker can plant a link at the temp's name first (Windows' `wx` would follow it)
  const tmp = `${file}.${randomBytes(12).toString('hex')}.tmp`;
  let made = false;
  try {
    const fd = fs.openSync(tmp, 'wx');
    made = true;
    try {
      fs.writeFileSync(fd, data);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, file);
    } catch (e) {
      if (process.platform !== 'win32' || !isLinkAt(file)) throw e;
      fs.rmdirSync(file);
      fs.renameSync(tmp, file);
    }
  } catch (e) {
    if (made) fs.rmSync(tmp, { force: true }); // only our own: an EEXIST at a name taken by chance leaves the other's file
    throw e;
  }
}

/**
 * The Windows copy, run by the Low node (`node -e LOW_COPY_SCRIPT <src> <dst> <keep|refuse>`). A folder walk that never
 * enters a link: with `keep` a junction or link is made again as one (the same target; a worker reads through it with its
 * own rights), with `refuse` the first one ends it with exit 3. Files go through CopyFileW (copyFileSync), which
 * block-clones on a ReFS Dev Drive as Copy-Item did. The target must not exist yet.
 */
export const LOW_COPY_SCRIPT =
  "const fs=require('node:fs'),path=require('node:path');const[,src,dst,mode]=process.argv;let skipped=0;" +
  // a link by lstat or by the parent's Dirent: lstat misses a \??\Global\ junction, the Dirent does not (w6247)
  "function linkAt(s){try{if(fs.lstatSync(s).isSymbolicLink())return true}catch{return false}const n=path.basename(s);" +
  "try{return fs.readdirSync(path.dirname(s),{withFileTypes:true}).some(e=>e.name===n&&e.isSymbolicLink())}catch{return true}}" +
  // keep: make it again with the same target; readlink fails on that junction form, so the OS's real path stands in
  "function mk(s,d){if(mode!=='keep'){console.error('a link: '+s);process.exit(3)}let t;try{t=fs.readlinkSync(s)}catch{" +
  "try{t=fs.realpathSync.native(s)}catch{skipped++;return}}let dir=false;try{dir=fs.statSync(s).isDirectory()}catch{}" +
  "try{fs.symlinkSync(t,d,dir?'junction':'file')}catch{skipped++}}" +
  "function cp(s,d,link){if(link)return mk(s,d);const st=fs.lstatSync(s);if(st.isSymbolicLink())return mk(s,d);" +
  "if(st.isDirectory()){fs.mkdirSync(d);for(const e of fs.readdirSync(s,{withFileTypes:true}))" +
  "cp(path.join(s,e.name),path.join(d,e.name),e.isSymbolicLink());return}" +
  "if(st.isFile()){fs.copyFileSync(s,d,fs.constants.COPYFILE_EXCL);return}skipped++}" +
  "cp(src,dst,linkAt(src));console.log('skipped '+skipped)";

export type Ran = { code: number; stdout: string; stderr: string };

export interface WorkerCopyDeps {
  platform?: NodeJS.Platform;
  /** macOS: the workers' Seatbelt fence on this machine (its read rules are switched on for the copy), or undefined. */
  macFence?: () => WorkerFence | undefined;
  /** Linux: ff-landlock.py's arguments for a worker, its write lock and read half, or undefined with no lock. */
  linuxLock?: () => string[] | undefined;
  /** Windows: the Low node copy, or undefined when none can be made. */
  /** w9796: may answer later (the daemon makes the copy off its event loop). */
  lowNode?: () => string | undefined | Promise<string | undefined>;
  run: (cmd: string, argv: string[]) => Promise<Ran>;
  removeTree: (dir: string) => Promise<void>;
}

/**
 * `hardLink` (w9062, Linux only): every file is a hard link to the source's (GNU `cp -al`), folders made anew; for the slot
 * caches' content-addressed entries on a disk with no block clone (slotCaches.ts linkedCopy). Elsewhere it throws.
 * `symLink` (w11605, Linux only): every file is a symlink to the source's own path (GNU `cp -Rs`), folders made anew. Not
 * `-a`: nothing about a link's target is ever set through it.
 */
export type WorkerCopy = (src: string, dst: string, o: { links: 'keep' | 'refuse'; hardLink?: boolean; symLink?: boolean }) => Promise<void>;

/** The copy with a worker's rights (see the top of this file). `dst` must not exist; its folder must. */
export function workerCopier(d: WorkerCopyDeps): WorkerCopy {
  const platform = d.platform ?? process.platform;
  return async (src, dst, o) => {
    const s = await realAsync(src);
    if (o.links === 'refuse') {
      const l = await linkInAsync(s);
      if (l) throw new Error(`${s} holds a link or junction (${l}); a build to copy holds none`);
    }
    const parent = await realAsync(path.dirname(dst));
    let cmd: string;
    let argv: string[];
    if (o.hardLink && platform !== 'linux') throw new Error(`hard-linked copies are made on Linux only, not ${platform} (w9062)`);
    if (o.symLink && platform !== 'linux') throw new Error(`symlinked copies are made on Linux only, not ${platform} (w11605)`);
    if (platform === 'win32') {
      const node = await d.lowNode?.();
      if (!node) throw new Error("no Low node copy to copy with; a worker's files are never copied with the daemon's rights");
      [cmd, argv] = [node, ['-e', LOW_COPY_SCRIPT, s, dst, o.links]];
    } else {
      const cp = platform === 'darwin' ? ['/bin/cp', '-cR', s, dst] : o.symLink ? ['cp', '-Rs', s, dst] : o.hardLink ? ['cp', '-al', s, dst] : ['cp', '-a', '--reflink=auto', s, dst];
      const fence = platform === 'darwin' ? d.macFence?.() : undefined;
      const lock = platform === 'linux' ? d.linuxLock?.() : undefined;
      if (fence) {
        const [c, ...a] = fencedArgv({ ...fence, readOff: false, extraWritable: [...(fence.extraWritable ?? []), parent] }, cp[0], cp.slice(1));
        [cmd, argv] = [c, a];
      } else if (lock) [cmd, argv] = [LOCK_PYTHON, [FF_LANDLOCK, ...lock, '--rw', parent, '--', ...cp]];
      else [cmd, argv] = [cp[0], cp.slice(1)];
    }
    const r = await d.run(cmd, argv);
    if (r.code !== 0) {
      await d.removeTree(dst).catch(() => undefined);
      const lines = (r.stderr || r.stdout).trim().split('\n');
      // The Low node's own error stands above its stack; its last lines are only `}` and node's version (w11580).
      const why = lines.find((l) => /^\w*Error: /.test(l)) ?? lines.slice(-3).join(' ');
      throw new Error(`copying ${s} failed (${r.code}): ${why.trim().slice(0, 300)}`);
    }
    if (o.links === 'refuse' && (await fs.promises.access(dst).then(() => true, () => false))) {
      const l = await linkInAsync(dst);
      if (l) {
        await d.removeTree(dst).catch(() => undefined);
        throw new Error(`the copy of ${s} held a link or junction (${l}); removed`);
      }
    }
  };
}
