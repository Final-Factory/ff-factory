// w8259 (w8255 follow-up): the runner move's copy of a runner's folder, made without reading through a link or waiting on a FIFO.
//
// fs.promises.cp lstats each entry, then copies a file with copyFile, which follows a link and opens without O_NONBLOCK: a job
// that swaps a file for a link between the two got the link's target copied in as a plain file, and a FIFO swapped in held a
// threadpool thread for good. On LothDesktop's ReFS V: (Node 24.22.1) it also followed a junction anywhere in the folder, since
// lstat calls one a folder there (measured by the w8255 reviewer). A job can write the runner's folder while it is copied (the
// move copies while the runner is idle, and a job may come meanwhile), so every look and every open here holds against a swap.
import path from 'node:path';
import { execFileOffThread } from '../server/spawnThread.ts';

/**
 * The child copyRunnerFolder runs (plain JavaScript for `node -e`). It enters the source folder and walks it one level at a time
 * as its own working folder: each entry is lstat-ed by its plain name there, and
 * - a folder is entered only when it is the very folder looked at (dev, ino; on Windows also no junction: its real path is the
 *   folder's real path plus its name), and coming back up must land in the folder it left, so a folder swapped for a link or a
 *   junction is never walked through. On macOS and Linux a name opens through the working folder's inode, so a level renamed or
 *   swapped above the child changes nothing it reads; on Windows a working folder and every folder above it cannot be renamed or
 *   removed while it is one;
 * - a file is opened with O_RDONLY | O_NONBLOCK | O_NOFOLLOW (Windows has neither flag: the fstat stands alone), and copied
 *   from that descriptor only when fstat says it is a regular file and the same one the lstat saw: a link swapped in fails the
 *   open or the identity check, a FIFO opens without waiting for a writer and is refused;
 * - a link is copied as a link (its text, never what it leads to), as cp's verbatimSymlinks did;
 * - a FIFO, a socket or a device refuses the copy.
 * Files and folders keep their mode (exactly, past the umask) and times; Windows attributes such as hidden are not kept. An entry
 * that goes away while it is copied refuses the copy, so a move never takes a folder with parts missing. Exit 0 copied, 2 refused (why on stderr), 1 any other error.
 * `a.test` (tests only): after the look at the entry `rel`, swap it for a link to `target` or a FIFO, as a job racing the copy.
 */
const COPY_CHILD = String.raw`
const fs = require('fs'), path = require('path');
process.on('uncaughtException', (e) => { process.stderr.write('\n' + (e.code || 'Error') + ': ' + e.message); process.exit(1); });
const a = JSON.parse(process.argv[1]);
const win = process.platform === 'win32';
const fold = (s) => (win ? s.toLowerCase() : s);
const C = fs.constants;
const NOFOLLOW = C.O_NOFOLLOW || 0, NONBLOCK = C.O_NONBLOCK || 0;
const no = (why) => { process.stderr.write('\n' + why); process.exit(2); };
const same = (x, y) => x.ino === y.ino && x.dev === y.dev;
const kind = (st) => st.isFIFO() ? 'a FIFO' : st.isSocket() ? 'a socket' : st.isCharacterDevice() || st.isBlockDevice() ? 'a device' : st.isSymbolicLink() ? 'a link' : st.isDirectory() ? 'a folder' : 'not a regular file';
// Windows: whether name, looked at from the folder whose real path is hereReal, leads somewhere else (a junction, or a link lstat
// does not show as one: on ReFS lstat calls a junction a folder, with its target's inode)
const elsewhere = (name, hereReal) => win && fold(fs.realpathSync.native(name)) !== fold(path.join(hereReal, name));
const times = (st) => [new Date(Number(st.atimeMs)), new Date(Number(st.mtimeMs))];
const buf = Buffer.allocUnsafe(1 << 20);
const skip = new Set(a.skipTop);
function swapForTest(rel, name) {
  if (!a.test || a.test.rel !== rel) return;
  fs.rmSync(name, { recursive: true, force: true });
  if (a.test.kind === 'fifo') require('child_process').execFileSync('mkfifo', [name]);
  else fs.symlinkSync(a.test.target, name, a.test.kind === 'dirlink' ? (win ? 'junction' : 'dir') : 'file');
}
function copyFile(name, st, to, rel) {
  swapForTest(rel, name);
  let fd;
  try {
    fd = fs.openSync(name, C.O_RDONLY | NONBLOCK | NOFOLLOW);
  } catch (e) {
    // O_NOFOLLOW on a link: ELOOP (Linux, macOS), EMLINK (FreeBSD)
    if (e.code === 'ELOOP' || e.code === 'EMLINK') no(rel + ' became a link while it was copied: not moved');
    throw e;
  }
  try {
    const now = fs.fstatSync(fd, { bigint: true });
    if (!now.isFile()) no(rel + ' became ' + kind(now) + ' while it was copied: not moved');
    if (!same(now, st)) no(rel + ' was replaced while it was copied: not moved');
    const mode = Number(st.mode & 0o7777n);
    const out = fs.openSync(to, 'wx', 0o600);
    try {
      let n;
      while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
        let w = 0;
        while (w < n) w += fs.writeSync(out, buf, w, n - w);
      }
      // the source's mode exactly (open's mode is cut by the umask)
      fs.fchmodSync(out, mode);
      fs.futimesSync(out, ...times(st));
    } finally {
      fs.closeSync(out);
    }
  } finally {
    fs.closeSync(fd);
  }
}
function copyLink(name, to, rel) {
  let text;
  try {
    text = fs.readlinkSync(name);
  } catch (e) {
    no(rel + ' is a link whose text cannot be read (' + e.code + '): not moved');
  }
  // Windows makes a file and a folder link differently: the kind of what it leads to (a look at its kind only, nothing read)
  let type;
  if (win) {
    try {
      type = fs.statSync(name).isDirectory() ? 'dir' : 'file';
    } catch {
      type = 'file'; // dangling, a loop or not ours to look at: as cp did
    }
  }
  fs.symlinkSync(text, to, type);
}
function walk(rel, to, top, hereReal) {
  const here = fs.statSync('.', { bigint: true });
  for (const ent of fs.readdirSync('.', { withFileTypes: true })) {
    const name = ent.name;
    if (top && skip.has(name)) continue;
    const r = rel ? rel + '/' + name : name;
    const st = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
    // gone since the listing, or (ReFS) a junction with no target: the copy would lack it, so the move waits for a later try
    if (!st) no(r + ' went away while it was copied (or is a junction that leads nowhere): not moved');
    // ReFS: the listing calls a junction a link where lstat calls it a folder
    if (ent.isSymbolicLink() && !st.isSymbolicLink()) no(r + ' is a junction: not moved');
    const dst = path.join(to, name);
    if (st.isSymbolicLink()) copyLink(name, dst, r);
    else if (st.isDirectory()) {
      if (elsewhere(name, hereReal)) no(r + ' is a junction: not moved');
      swapForTest(r, name);
      fs.mkdirSync(dst);
      process.chdir(name);
      const inside = fs.statSync('.', { bigint: true });
      // Windows: checked again once in it, since a junction on ReFS has its target's inode
      const inReal = win ? fs.realpathSync.native('.') : '';
      if (!same(inside, st) || (win && fold(inReal) !== fold(path.join(hereReal, name)))) no(r + ' was swapped while it was copied: not moved');
      walk(r, dst, false, inReal);
      process.chdir('..');
      if (!same(fs.statSync('.', { bigint: true }), here) || (win && fold(fs.realpathSync.native('.')) !== fold(hereReal))) no((rel || 'the runner folder') + ' was moved while it was copied: not moved');
      fs.chmodSync(dst, Number(st.mode & 0o7777n));
      fs.utimesSync(dst, ...times(st));
    } else if (st.isFile()) {
      // Windows has no O_NOFOLLOW: a link lstat does not show (ReFS) is caught by where it leads
      if (elsewhere(name, hereReal)) no(r + ' is a link or a junction: not moved');
      copyFile(name, st, dst, r);
    } else no(r + ' is ' + kind(st) + ': not moved');
  }
}
const root = fs.lstatSync(a.src, { bigint: true });
if (!root.isDirectory()) no(a.src + ' is ' + kind(root) + ', not a folder: not moved');
if (win && fold(fs.realpathSync.native(a.src)) !== fold(path.join(fs.realpathSync.native(path.dirname(a.src)), path.basename(a.src)))) no(a.src + ' is a junction: not moved');
process.chdir(a.src);
if (!same(fs.statSync('.', { bigint: true }), root)) no(a.src + ' was swapped while it was copied: not moved');
const rootReal = win ? fs.realpathSync.native('.') : '';
fs.mkdirSync(a.dest);
walk('', a.dest, true, rootReal);
fs.chmodSync(a.dest, Number(root.mode & 0o7777n));
fs.utimesSync(a.dest, ...times(root));
`;

/** A swap a test makes right after the copy's look at entry `rel` (a path under the source with /): what a racing job could do. */
export type CopyTestSwap = { rel: string; kind: 'link' | 'dirlink' | 'fifo'; target?: string };

/**
 * Copies runner folder `src` to `dest` (which must not exist; its parent must), leaving out the top-level entries in `skipTop`,
 * from a short-lived child (COPY_CHILD): nothing is read through a link or a junction, a FIFO is never waited on, and the daemon's
 * loop and threadpool are never held. Rejects with why when the source holds a FIFO, a socket, a device or a junction, or an
 * entry is swapped while it is copied; a child that outlives `timeoutMs` (15 min by default) is killed. The caller removes a
 * half-made `dest`.
 */
export function copyRunnerFolder(src: string, dest: string, opts: { skipTop?: Iterable<string>; timeoutMs?: number; test?: CopyTestSwap } = {}): Promise<void> {
  const arg = JSON.stringify({ src: path.resolve(src), dest: path.resolve(dest), skipTop: [...(opts.skipTop ?? [])], test: opts.test });
  return new Promise((resolve, reject) => {
    execFileOffThread(process.execPath, ['-e', COPY_CHILD, arg], { timeout: opts.timeoutMs ?? 15 * 60_000, killSignal: 'SIGKILL', windowsHide: true, maxBuffer: 1 << 16 }, (err, _out, stderr) => {
      if (!err) return resolve();
      const why = String(stderr).trim().split('\n').slice(-1)[0] || err.message;
      const e = err as { killed?: boolean; code?: unknown };
      reject(new Error(`copying ${src}: ${e.killed && e.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? `not done within ${Math.round((opts.timeoutMs ?? 15 * 60_000) / 1000)} s, ended` : why}`));
    });
  });
}
