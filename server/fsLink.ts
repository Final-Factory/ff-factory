import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { retrySync } from './durable.ts';
import { wayReachedLater } from './fenceWay.ts';
import { launchedProgram } from './safeGit.ts';
import { execFileOffThread } from './spawnThread.ts';

/**
 * A junction, a mount point or a symbolic link. Missing: false.
 *
 * lstat alone is not enough on Windows: it called a junction a plain folder on LothDesktop's Node 24.22 (w5774), and every
 * junction a Low-integrity process makes (each BEAST worker: its target is \??\Global\F:\...) on BEAST's Node 24 (w5915,
 * measured: lstat isSymbolicLink false, readdir's entry a link, readlink EINVAL). Where `p` really is (the system resolves
 * every redirect) then differs from its folder's real place plus its name.
 *
 * Review w7023 (w5616): a junction whose target is gone is no entry to lstat on a Dev Drive (ReFS: ENOENT, measured on
 * BEAST F:), while its folder still lists it; such a name is a link too.
 */
/**
 * w9694: On Windows ReFS (e.g. BEAST's F: Dev Drive), deleting a directory watched by fs.watch leaves
 * libuv's ReadDirectoryChangesW spinning in a tight loop (~130k events/s) emitting `rename` with
 * `name = "\\\\?\\<full-path>"` and never emitting `error`. That prefix is never a real child name;
 * closing the watcher on it stops the spin after 1 event.
 */
export function isDeadWatchName(name: unknown): boolean {
  return typeof name === 'string' && name.startsWith('\\\\?\\');
}

export function isLink(p: string): boolean {
  try {
    if (fs.lstatSync(p).isSymbolicLink()) return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' && listedIn(path.dirname(p), path.basename(p));
  }
  try {
    const real = fs.realpathSync.native(p);
    return real.toLowerCase() !== path.join(fs.realpathSync.native(path.dirname(p)), path.basename(p)).toLowerCase();
  } catch {
    return true;
  }
}

/** Whether folder `dir` lists `name` (without case on Windows); false when it cannot be read. */
function listedIn(dir: string, name: string): boolean {
  try {
    const win = process.platform === 'win32';
    return fs.readdirSync(dir).some((e) => (win ? e.toLowerCase() === name.toLowerCase() : e === name));
  } catch {
    return false;
  }
}

async function listedInAsync(dir: string, name: string): Promise<boolean> {
  try {
    const win = process.platform === 'win32';
    return (await fs.promises.readdir(dir)).some((e) => (win ? e.toLowerCase() === name.toLowerCase() : e === name));
  } catch {
    return false;
  }
}

/** Async twin of isLink: keeps lstat, readdir and realpath off the main event loop (and async through readFenced). */
export async function isLinkAsync(p: string): Promise<boolean> {
  try {
    if ((await fs.promises.lstat(p)).isSymbolicLink()) return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' && (await listedInAsync(path.dirname(p), path.basename(p)));
  }
  try {
    const [real, parentReal] = await Promise.all([fs.promises.realpath(p), fs.promises.realpath(path.dirname(p))]);
    return real.toLowerCase() !== path.join(parentReal, path.basename(p)).toLowerCase();
  } catch {
    return true;
  }
}

/**
 * Review w6380: a name ending in a dot or a space. Windows drops those from a path it opens without the \\?\ prefix, so
 * icacls handed `cache\evil.` opens `cache\evil`, a junction beside it, while Node lists `evil.` as a plain folder and every
 * link check passes (measured on BEAST). A Low worker can make such a name (through \\?\); none of the folders we lock
 * holds one of ours (Node itself can make one, review w6452).
 *
 * Review w6452: a Windows device name too (NUL, CON, PRN, AUX, COM0-9, LPT0-9, COM and LPT with a superscript 1-3,
 * CONIN$, CONOUT$; any case, with or without an extension or spaces before it): icacls on `<dir>\NUL`, or `<dir>\*` with a
 * NUL in it, fails with exit 87 (measured on Windows 11), which failed the whole pass, on and off alike; older Windows opens
 * the others as devices as well. On Linux and macOS such a name is just a name, and skipping it there too keeps the tests
 * one on every OS.
 */
export const isTrickName = (name: string) => name !== '.' && name !== '..' && (/[. ]$/.test(name) || DEVICE_NAME.test(name));
const DEVICE_NAME = /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3]|conin\$|conout\$) *(\..*)?$/i;

/** What a trick name is, for the lines that say one was skipped. */
export const TRICK_WHY = 'a name ending in a dot or a space, or a device name such as NUL, which icacls would open as another path or fail on';

/** Whether any part of path `p` is a trick name (isTrickName). A drive (`V:`) is not one. */
export const hasTrickName = (p: string) => p.split(/[\\/]/).some((s) => s !== '' && isTrickName(s));

/**
 * Whether anything (a link included) is at `p`. Node's fs already opens an absolute Windows path by its exact name (it
 * hands the system the namespaced `\\?\` form), so `x.` answers for `x.`, never for `x` beside it (w6462: the test with
 * `pkg.` beside `pkg` fails if it did not).
 */
export function presentAt(p: string): boolean {
  try {
    return fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
  } catch (e) {
    // Not to be read (EPERM, EBUSY): something is there.
    return (e as NodeJS.ErrnoException).code !== 'ENOTDIR';
  }
}

/**
 * Take link `p` away, never what it leads to. rmSync refuses a junction lstat calls a folder (ERR_FS_EISDIR, and unlink
 * EPERM, measured on BEAST, w5915); rmdir removes the junction only, and refuses a real folder with anything in it. A
 * junction lstat cannot read (one whose target is gone on a Dev Drive, review w7023) rmSync's force passes over as
 * missing: rmdir takes it away too.
 */
export function removeLink(p: string): void {
  try {
    fs.rmSync(p, { force: true, recursive: false });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ERR_FS_EISDIR' || !isLink(p)) throw e;
    fs.rmdirSync(p);
    return;
  }
  if (isLink(p)) fs.rmdirSync(p);
}

/** Where link `p` leads, as the system resolves it (readlink answers EINVAL for a Low-integrity junction, w5915). */
export function linkTarget(p: string): string {
  try {
    return fs.readlinkSync(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EINVAL' || !isLink(p)) throw e;
    return fs.realpathSync.native(p);
  }
}

/** Async twin of linkTarget: keeps readlink, isLink and realpath off the main event loop (and async through readFenced). */
export async function linkTargetAsync(p: string): Promise<string> {
  try {
    return await fs.promises.readlink(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EINVAL' || !(await isLinkAsync(p))) throw e;
    return await fs.promises.realpath(p);
  }
}

/**
 * w8106 (reviews 13, 15 of ff-factory #1907): what the unfenced daemon reads and writes in folders a worker or a CI job can
 * write (a slot's `sccache-tmp`, a runner's `_work` and `.runner`, the port registry, the sccache copy and its stamp on macOS and
 * Linux). A worker may plant a link, a junction or a FIFO at any of those names; the daemon must neither follow one out of its
 * root nor stop its event loop on one.
 */

/** O_NOFOLLOW and O_NONBLOCK where the platform has them (Node on Windows has neither: 0, and the lstat and fstat checks stand alone). */
const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

/** The cap of a whole-file read through readRegularFile: every file it reads is a few hundred bytes. */
export const REGULAR_READ_CAP = 1024 * 1024;

/** What `openRegular` and `readRegularFile` answer: open (or read), not there, or refused with why. */
export type OpenRegular = { fd: number; size: number } | { missing: true } | { refused: string };
export type ReadRegular = { text: string } | { missing: true } | { refused: string };

/**
 * Opens `file` for reading only when it is a regular file: an lstat first (a link, a junction, a FIFO, a device, a socket or a
 * folder is refused), an `O_RDONLY | O_NONBLOCK | O_NOFOLLOW` open (a FIFO swapped in after the look opens without waiting for a
 * writer, a link swapped in fails), then an fstat of the descriptor: still a regular file, the same file the look saw. `maxSize`
 * refuses a bigger file before anything is read. A system error other than a missing file (EACCES, EBUSY) is thrown. The caller
 * closes `fd`.
 */
export function openRegular(file: string, maxSize?: number, afterLook?: () => void): OpenRegular {
  let look: fs.Stats;
  try {
    look = fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT' || (e as NodeJS.ErrnoException).code === 'ENOTDIR') return { missing: true };
    throw e;
  }
  if (!look.isFile()) return { refused: `${file} is ${kindOf(look)}, not a regular file` };
  if (process.platform === 'win32' && isLink(file)) return { refused: `${file} is a link, not a regular file` };
  if (maxSize !== undefined && look.size > maxSize) return { refused: `${file} holds ${look.size} bytes, more than the ${maxSize} it is read up to` };
  // tests: a swap made between the look and the open, where only the open's flags stand
  afterLook?.();
  let fd: number;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NONBLOCK | NOFOLLOW);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { missing: true };
    // O_NOFOLLOW on a link: ELOOP (Linux, macOS), EMLINK (FreeBSD)
    if (code === 'ELOOP' || code === 'EMLINK') return { refused: `${file} became a link` };
    throw e;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${file} became ${kindOf(st)}`);
    if (st.ino !== look.ino || st.dev !== look.dev) throw new Error(`${file} was replaced while it was opened`);
    if (maxSize !== undefined && st.size > maxSize) throw new Error(`${file} holds ${st.size} bytes, more than the ${maxSize} it is read up to`);
    return { fd, size: st.size };
  } catch (e) {
    fs.closeSync(fd);
    return { refused: (e as Error).message };
  }
}

/** The whole text of regular file `file`, at most `cap` bytes (openRegular's checks); a system error other than a missing file is thrown. */
export function readRegularFile(file: string, cap: number = REGULAR_READ_CAP): ReadRegular {
  const o = openRegular(file, cap);
  if (!('fd' in o)) return o;
  try {
    const b = Buffer.allocUnsafe(o.size);
    let got = 0;
    while (got < o.size) {
      const n = fs.readSync(o.fd, b, got, o.size - got, null);
      if (n === 0) break;
      got += n;
    }
    return { text: b.subarray(0, got).toString('utf8') };
  } finally {
    fs.closeSync(o.fd);
  }
}

/** readRegularFile's text, or undefined for a missing file, a refused one or any error: for the reads that had `readFileSync` in a try. */
export function readRegularText(file: string, cap?: number): string | undefined {
  try {
    const r = readRegularFile(file, cap);
    return 'text' in r ? r.text : undefined;
  } catch {
    return undefined;
  }
}

function kindOf(st: fs.Stats): string {
  if (st.isSymbolicLink()) return 'a link';
  if (st.isDirectory()) return 'a folder';
  if (st.isFIFO()) return 'a FIFO';
  if (st.isSocket()) return 'a socket';
  if (st.isCharacterDevice() || st.isBlockDevice()) return 'a device';
  return 'not a regular file';
}

/**
 * Checks that `folder` is a real folder inside `root`, reached from it through real folders only, and throws why not: `folder`
 * must be `root` or under it as spelled (no `..`), each part from `root` down is lstat-ed (a link or a junction, a file or
 * anything else is refused; on Windows isLink also catches the junctions lstat calls folders), and its real path must be the
 * root's real path plus the same parts (a link anywhere in between, swapped in after a look, shows there). `make`: a missing part
 * is made (one level, never recursive through a link) and then looked at like the rest. Links above `root` are the root's own
 * and allowed (macOS /var is /private/var).
 */
export function ownFolderUnder(root: string, folder: string, opts: { make?: boolean } = {}): OwnFolder {
  const win = process.platform === 'win32';
  const fold = (s: string) => (win ? s.toLowerCase() : s);
  const absRoot = path.resolve(root);
  const absFolder = path.resolve(folder);
  const rel = path.relative(absRoot, absFolder);
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) throw new Error(`${folder} is not inside ${root}`);
  const parts = rel === '' ? [] : rel.split(path.sep);
  let at = absRoot;
  let st: fs.BigIntStats | undefined;
  for (const part of ['', ...parts]) {
    at = part ? path.join(at, part) : at;
    // the root is the daemon's own (a worker writes under it, never its entry): it may be reached through a link of the machine's
    st = part ? fs.lstatSync(at, { bigint: true, throwIfNoEntry: false }) : fs.statSync(at, { bigint: true, throwIfNoEntry: false });
    if (!st && part && opts.make) {
      try {
        fs.mkdirSync(at);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
      st = fs.lstatSync(at, { bigint: true, throwIfNoEntry: false });
    }
    if (!st) throw Object.assign(new Error(`${at} is not there`), { code: 'ENOENT' });
    if (part && (st.isSymbolicLink() || isLink(at))) throw new Error(`${at} is a link or a junction, not a folder of its own`);
    if (!st.isDirectory()) throw new Error(`${at} is not a folder`);
  }
  const realRoot = fs.realpathSync.native(absRoot);
  const real = fs.realpathSync.native(absFolder);
  const want = parts.length ? path.join(realRoot, ...parts) : realRoot;
  if (fold(real) !== fold(want)) throw new Error(`${folder} is really ${real}, not under ${realRoot}`);
  return { real: want, dev: st!.dev, ino: st!.ino };
}

/** The folder ownFolderUnder checked: its real path and the identity its last look saw. */
export type OwnFolder = { real: string; dev: bigint; ino: bigint };

/**
 * One change pinnedOps makes in the folder, by a plain name in it. A write's `mode` (w8299) is the new file's mode (a umask
 * does not narrow it: fchmod on macOS and Linux; Windows has no modes), `keepMode` takes it from a regular file already at the
 * name instead (looked at in the pinned folder, so never a link's target), and `exec` makes it executable wherever readable.
 */
export type PinnedOp = { op: 'write'; name: string; text: string; rename?: boolean; mode?: number; keepMode?: boolean; exec?: boolean } | { op: 'remove'; name: string; only?: { size: number; mtimeMs: number }; atMost?: number } | PinnedCopy | { op: 'rmdir'; name: string };

/** A `remove` with `only` or `atMost` (w11285: a plain file of so many bytes or fewer) leaves any other file. A copy is written as `tmp`, a plain name nobody else knows (else a random one), then renamed: a caller that gave it can remove what a copy cut short left. Copies the plain file `from` (`size` bytes, not changed since `mtimeMs`) to a new file `name`, flushed to disk; `from` is refused when it is anything else (w10897). `rmdir` removes an empty folder, or a link itself. */
export type PinnedCopy = { op: 'copy'; name: string; from: string; size: number; mtimeMs: number; tmp?: string };

/**
 * The child pinnedOps runs (plain JavaScript for `node -e`). It moves its own working folder onto the root, then down one level
 * at a time: each level is lstat-ed by its name in the level above (a link or a junction, or anything not a folder, is refused;
 * with `make` a missing level is made there by name), entered, and checked to be the very folder looked at (dev, ino) at the
 * real path it should have. Then each change is made by name in that folder: on macOS and Linux every name opens through the
 * working folder's inode, so a level swapped for a link after its look leaves the child in the folder it checked; on Windows a
 * folder that is a process's working folder, and every folder above it, cannot be renamed or removed while it is, so the chain
 * it checked stays as it was (checked again before the changes). Exit 0 done, 3 a level missing (no `make`), 2 refused.
 */
const PINNED_CHILD = String.raw`
const fs = require('fs'), path = require('path'), crypto = require('crypto');
process.on('uncaughtException', (e) => { process.stderr.write('\n' + (e.code || 'Error') + ': ' + e.message); process.exit(1); });
const a = JSON.parse(fs.readFileSync(0, 'utf8')); // stdin: a hook file is past an argument's limit (Linux 128 KB, Windows 32 K)
const win = process.platform === 'win32';
const fold = (s) => (win ? s.toLowerCase() : s);
const no = (why, code = 2) => { process.stderr.write(why); process.exit(code); };
const isLinkHere = (st, name) => st.isSymbolicLink() || (win && st.isDirectory() && fold(fs.realpathSync.native(name)) !== fold(path.join(fs.realpathSync.native('.'), name)));
process.chdir(a.root);
let real = fs.realpathSync.native('.');
const seen = [];
for (const p of a.parts) {
  let st = fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
  if (!st && a.make) {
    try { fs.mkdirSync(p); } catch (e) { if (e.code !== 'EEXIST') throw e; }
    st = fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
  }
  if (!st) no(p + ' is not there', 3);
  if (isLinkHere(st, p)) no(p + ' is a link or a junction, not a folder of its own');
  if (!st.isDirectory()) no(p + ' is not a folder');
  process.chdir(p);
  real = path.join(real, p);
  const here = fs.statSync('.', { bigint: true });
  if (here.dev !== st.dev || here.ino !== st.ino) no(p + ' was swapped while it was checked');
  if (fold(fs.realpathSync.native('.')) !== fold(real)) no(p + ' is really ' + fs.realpathSync.native('.') + ', not ' + real);
  seen.push(st);
}
if (win) {
  // the chain is held now (this process's working folder): look at every level once more, by its full path
  let at = path.resolve(a.root);
  for (let i = 0; i < a.parts.length; i++) {
    at = path.join(at, a.parts[i]);
    const st = fs.lstatSync(at, { bigint: true });
    if (st.isSymbolicLink() || st.ino !== seen[i].ino || st.dev !== seen[i].dev) no(at + ' changed while it was checked');
  }
  if (fold(fs.realpathSync.native(at)) !== fold(real)) no(at + ' is really ' + fs.realpathSync.native(at));
}
const unlink = (n) => { try { fs.unlinkSync(n); } catch (e) { if (e.code !== 'ENOENT') throw e; } };
for (const o of a.ops) {
  if (o.name.includes('/') || o.name.includes('\\') || o.name === '.' || o.name === '..') no(o.name + ' is not a plain name');
  if (o.tmp !== undefined && !/^\.[0-9a-f]{24}\.tmp$/.test(o.tmp)) no(o.tmp + ' is not a temp name');
  if (o.op === 'remove') {
    // futimes keeps some file systems' times to a coarser step
    const st = (o.only || o.atMost !== undefined) && fs.lstatSync(o.name, { throwIfNoEntry: false });
    if (o.atMost !== undefined && !(st && st.isFile() && st.size <= o.atMost)) continue;
    if (!o.only || (st && st.isFile() && st.size === o.only.size && Math.abs(st.mtimeMs - o.only.mtimeMs) < 2000)) unlink(o.name);
    continue;
  }
  if (o.op === 'rmdir') { try { fs.rmdirSync(o.name); } catch (e) { if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EPERM', 'ENOTDIR'].includes(e.code)) throw e; } continue; }
  if (o.op === 'copy') {
    // O_NONBLOCK: a FIFO put at the name is opened at once and refused below
    const src = fs.openSync(o.from, win ? 'r' : fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const tmp = o.tmp || '.' + crypto.randomBytes(12).toString('hex') + '.tmp';
    let made = false;
    try {
      const st = fs.fstatSync(src);
      if (!st.isFile() || st.size !== o.size || st.mtimeMs !== o.mtimeMs || fold(fs.realpathSync.native(o.from)) !== fold(o.from)) no(o.from + ' changed while it was copied');
      const fd = fs.openSync(tmp, 'wx', 0o600 | (st.mode & 0o777));
      made = true;
      try {
        const b = Buffer.alloc(1 << 20);
        let at = 0;
        for (let n; (n = fs.readSync(src, b, 0, b.length, null)) > 0; at += n) for (let w = 0; w < n; ) w += fs.writeSync(fd, b, w, n - w);
        if (at !== o.size) throw new Error(o.from + ' was not copied whole');
        fs.futimesSync(fd, st.atime, st.mtime);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      if (fs.lstatSync(o.name, { throwIfNoEntry: false })) throw new Error(o.name + ' is there already');
      fs.renameSync(tmp, o.name);
    } catch (e) { if (made) { try { fs.unlinkSync(tmp); } catch {} } throw e; } finally { fs.closeSync(src); }
    continue;
  }
  let mode = o.mode;
  if (mode !== undefined && o.keepMode) { const st = fs.lstatSync(o.name, { throwIfNoEntry: false }); if (st && st.isFile()) mode = st.mode & 0o7777; }
  if (mode !== undefined && o.exec) mode |= 0o100 | ((mode & 0o044) >> 2);
  let made = false;
  const put = (n) => {
    const fd = fs.openSync(n, 'wx', mode === undefined ? 0o666 : mode);
    made = true;
    try { fs.writeFileSync(fd, o.text); if (mode !== undefined && !win) fs.fchmodSync(fd, mode); } finally { fs.closeSync(fd); }
  };
  // POSIX: wx (O_EXCL) never follows a link at the name. Windows: it does (w8299, measured in CI: a junction or a dangling file
  // symlink to a missing X makes X), so there the file is made only at a temp name nobody can know before it is made, and renamed
  // in (a rename replaces a file link itself and fails on a junction, which is a folder)
  if (!o.rename && !win) { unlink(o.name); put(o.name); continue; }
  if (!o.rename) unlink(o.name);
  const tmp = o.name + '.' + crypto.randomBytes(12).toString('hex') + '.tmp';
  try { put(tmp); fs.renameSync(tmp, o.name); } catch (e) { if (made) { try { fs.unlinkSync(tmp); } catch {} } throw e; }
}
`;

/**
 * Makes `ops` in `folder` (a folder under `root`, as ownFolderUnder spells it) from a short-lived child (PINNED_CHILD), so the
 * folder that is checked is the folder that is written, with no gap a worker can swap a link or a junction into (w8106 review:
 * a check by path and a write by path race; a loop of swaps got 11 of 32 writes out of the root in 3 s), and a level `make`
 * makes is made inside the level checked above it, never through a link swapped in there. A child of its own, not the
 * daemon's working folder: the daemon starts programs from another thread, which would start them in the worker's folder.
 * A rejection carries why; `code` ENOENT when a level is missing and `make` was not asked. Asynchronous: the loop is never held
 * (10 s at most, or `timeoutMs`).
 */
export async function pinnedOps(root: string, folder: string, opts: { make?: boolean; timeoutMs?: number }, ops: PinnedOp[]): Promise<void> {
  const rel = path.relative(path.resolve(root), path.resolve(folder));
  if (path.isAbsolute(rel) || rel === '..' || rel.startsWith(`..${path.sep}`)) throw new Error(`${folder} is not inside ${root}`);
  const parts = rel === '' ? [] : rel.split(path.sep);
  const arg = JSON.stringify({ root: path.resolve(root), parts, make: opts.make === true, ops });
  // In a folder a project's fenced run writes, the child stands inside that fence too (w11555): it reads what it copies by path.
  const p = ((await wayReachedLater(folder, true)) && launchedProgram(process.execPath, ['-e', PINNED_CHILD])) || { cmd: process.execPath, args: ['-e', PINNED_CHILD], env: undefined };
  return new Promise((resolve, reject) => {
    // the ops go on stdin (w8299 review: a 244 KB hook file in the argument list is E2BIG on Linux, too long on Windows)
    execFileOffThread(p.cmd, p.args, { ...(p.env ? { env: p.env } : {}), cwd: path.resolve(root), timeout: opts.timeoutMs ?? 10_000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1 << 16, input: arg }, (err, _out, stderr) => {
      if (!err) return resolve();
      const why = String(stderr).trim().split('\n').slice(-1)[0] || err.message;
      reject(Object.assign(new Error(`${folder}: ${why}`), (err as { code?: unknown }).code === 3 ? { code: 'ENOENT' } : {}));
    });
  });
}

/**
 * Writes `text` to a new file at `file`, never through what is there: a link, a FIFO or a file planted at the name is removed
 * (unlink takes a link away, never what it leads to) and the file made with `wx` (O_CREAT | O_EXCL: on POSIX refuses any name
 * that is there again, a dangling link included). `rename`: written whole in a temp beside it, then renamed over the name (a
 * rename replaces a link itself), so a reader sees the old file or the new, never half. The temp's name is random, so nothing can
 * be planted at it before it is made. On Windows `wx` follows a junction or a file link to a missing target and makes that
 * target (w8299, measured in CI), so there the file is only ever made at the random temp and renamed in, `rename` or not. The
 * folder must have been checked with ownFolderUnder.
 */
export function writeFresh(file: string, text: string, rename = false): void {
  const unlink = (p: string) => {
    try {
      fs.unlinkSync(p);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }
  };
  if (!rename) {
    unlink(file);
    if (process.platform !== 'win32') {
      fs.writeFileSync(file, text, { flag: 'wx' });
      return;
    }
  }
  const tmp = `${file}.${crypto.randomBytes(12).toString('hex')}.tmp`;
  try {
    // One call by path, so that a project's daemon can have it made inside the worker fence (w11555, fenceGuard.ts).
    fs.writeFileSync(tmp, text, { flag: 'wx' });
    // sync-ok: writeFresh is synchronous (daemon callers run it on a worker thread via startCheck); Windows retries transient EPERM/EBUSY while a concurrent reader holds `file` open (w11883)
    if (process.platform === 'win32') retrySync(() => fs.renameSync(tmp, file));
    else fs.renameSync(tmp, file); // sync-ok: atomic rename in synchronous writeFresh
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // never made, or gone already
    }
    throw e;
  }
}

/**
 * Makes `file` with `text` only if nothing is at its name, never through what is there: on POSIX `wx` (O_CREAT|O_EXCL never
 * follows a link); on Windows, where `wx` follows a junction or a file link to a missing target and makes that target
 * (measured in CI, w8299, w8312), the file is made under a name with 24 random hex characters and hard-linked to `file` (a
 * hard link creates nothing through a taken name, dangling link or junction included: EEXIST), then the temp is removed.
 * Throws EEXIST when something, a link included, is at the name (w8332).
 */
export function createOnly(file: string, text: string): void {
  if (process.platform !== 'win32') {
    fs.writeFileSync(file, text, { flag: 'wx' });
    return;
  }
  const own = `${file}.${crypto.randomBytes(12).toString('hex')}.new`;
  try {
    fs.writeFileSync(own, text, { flag: 'wx' });
    fs.linkSync(own, file);
  } finally {
    try {
      fs.unlinkSync(own);
    } catch {
      // held a moment (a scanner): a stray .new beside it, never a failed write
    }
  }
}

/**
 * w8365: hard-link `src` at `dst`, then check that `dst` is the file `want` names (its dev and file id, bigint, taken from
 * the descriptor or lstat the caller made it with). macOS link() follows a symbolic link at `src` (xnu link.2), so a worker
 * that swaps `src` for a link in a folder it writes, between the caller's look and this link, would have the daemon make
 * `dst` a second name for any file the link leads to, one the worker may not write, in a folder it may. False when `dst` is
 * not that file; it is then removed at once when it has another name (such a link always does: the file it leads to keeps
 * its own), and left when it is a file of one name, which another process put there after the link (a lock's new holder).
 * A failed link throws, as linkSync does.
 */
export function linkSame(src: string, dst: string, want: { dev: bigint; ino: bigint }): boolean {
  fs.linkSync(src, dst);
  let st: fs.BigIntStats | undefined;
  try {
    st = fs.lstatSync(dst, { bigint: true });
  } catch {
    return false;
  }
  if (st.isFile() && st.dev === want.dev && st.ino === want.ino) return true;
  if (st.isFile() && st.nlink < 2n) return false;
  try {
    fs.unlinkSync(dst);
  } catch {
    // gone already
  }
  return false;
}
