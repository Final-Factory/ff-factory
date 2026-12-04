import fs from 'node:fs';
import path from 'node:path';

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
export function openRegular(file: string, maxSize?: number): OpenRegular {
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
 * Runs `fn` on `folder` once ownFolderUnder has checked it, with no gap between the check and what `fn` does there in which a
 * worker could swap the folder (or one above it) for a link (w8106 review: a check by path and a write by path race; a test
 * looping the swap got 11 writes out of the root in 3 s). On macOS and Linux the process's working folder is moved onto it
 * and `fn` is handed names relative to it (`at(name)`), so every call in `fn` opens through the folder's inode, never its
 * path: once there the working folder must be the very folder checked (dev, ino) and still at its real path under the root
 * (realpath of `.` is where that inode is now). The working folder is the process's: `fn` must be synchronous (nothing else
 * runs on the loop meanwhile, and the daemon's other file calls name absolute paths), and it is put back before this returns.
 * On Windows (a relative name is made absolute from the working folder's path there, so moving it pins nothing) `at` gives the
 * full path and the folder is checked again after `fn`: a swap in between is caught after the fact, not prevented.
 */
export function inOwnFolder<T>(root: string, folder: string, opts: { make?: boolean }, fn: (at: (name: string) => string) => T): T {
  const want = ownFolderUnder(root, folder, opts);
  if (process.platform === 'win32') {
    const out = fn((name) => path.join(folder, name));
    ownFolderUnder(root, folder);
    return out;
  }
  let prev: string | undefined;
  try {
    prev = process.cwd();
  } catch {
    // a working folder that was removed: put back on the root
  }
  process.chdir(folder);
  try {
    const here = fs.statSync('.', { bigint: true });
    const real = fs.realpathSync.native('.');
    if (here.dev !== want.dev || here.ino !== want.ino || real !== want.real) throw new Error(`${folder} was swapped while it was checked (it is now ${real})`);
    return fn((name) => {
      if (name.includes('/') || name === '..' || name === '.') throw new Error(`${name} is not a plain name in ${folder}`);
      return name;
    });
  } finally {
    try {
      process.chdir(prev ?? path.resolve(root));
    } catch {
      process.chdir(path.resolve(root));
    }
  }
}

/**
 * Writes `text` to a new file at `file`, never through what is there: a link, a FIFO or a file planted at the name is removed
 * (unlink takes a link away, never what it leads to) and the file made with `wx` (O_CREAT | O_EXCL: refuses any name that is
 * there again, a dangling link included). `rename`: written whole in a temp beside it (`wx` too, a stale temp unlinked first),
 * then renamed over the name (a rename replaces a link itself), so a reader sees the old file or the new, never half. The folder
 * must have been checked with ownFolderUnder.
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
    fs.writeFileSync(file, text, { flag: 'wx' });
    return;
  }
  const tmp = `${file}.${process.pid}.tmp`;
  unlink(tmp);
  try {
    fs.writeFileSync(tmp, text, { flag: 'wx' });
    fs.renameSync(tmp, file);
  } catch (e) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // gone or never made
    }
    throw e;
  }
}
