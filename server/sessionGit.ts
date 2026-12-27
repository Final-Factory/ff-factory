import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { bareEnv } from '../machine/maxEventsFence.ts';
import { retrySync } from './durable.ts';
import { lowStart } from './lowStart.ts';

/**
 * w8269: each Windows worker session's own Git Bash, so its `/tmp` is its own temp folder.
 *
 * Git Bash mounts `/tmp` with the `usertemp` option (`<git>\etc\fstab`): the msys runtime reads TEMP once, when the first
 * msys process of an install starts, into a mount table it shares with every later msys process of the same install while
 * any of them runs. Which install is named by the path msys-2.0.dll was loaded from (msys' "installation key"), so every
 * worker on a machine running `<root>\tools\git` (server/agentGit.ts) shared one table, and with it one `/tmp`: on
 * LothDesktop, 2026-12-04 17:44:39Z, w8259's worker ran `cd /tmp/ff && git switch -c ...` inside w8101's clone at
 * `/tmp/ff`, since both sessions' `/tmp` was `V:\ffw\tmp\ffa-a872331c`. Measured in w8269: with TEMP set to a new folder,
 * `cygpath -w /tmp` still named another session's folder; through a junction to the Git folder too (msys resolves it);
 * but a folder whose `usr\bin` holds hard links of the Git's `usr\bin` files is another install: `cygpath -w /tmp` named
 * that session's TEMP and `/` the new folder (252 ms to make, 366 links).
 *
 * So a session's Git is `<root>\tools\git-session\<session>`: real folders holding hard links of the files in `bin`,
 * `cmd` and `usr\bin` (each program's own path is in it, so git.exe's and bash.exe's launchers and msys find this
 * install), and junctions for every other folder (etc, mingw64, usr\lib, usr\share, ...), which msys reads through. Hard
 * links need the Git on the same volume, which `<root>\tools\git` always is. The daemon makes it at Medium and it is
 * Medium-only (MEDIUM_TOOLS), so a Low worker cannot add, swap or remove its folders and junctions; the linked files are
 * the shared Git's own files, as writable as they are there. It is removed junction-safe once the daemon finds the session
 * closed (sessionClosed, in sweepSessionGits, Windows only: a link planted for the folder or its parent is skipped, never followed). It is built in
 * `<session>.part` and renamed into place once whole. One made from an older shared Git (an update swaps
 * `<root>\tools\git`; its programs are then other files) is never rebuilt under its session: that session runs the shared
 * Git, and a new session gets a new one. Nothing on C: is read or written.
 *
 * macOS and Linux: `/tmp` is the system's own folder, one per machine. macOS has no way to give one process another; Linux
 * would need a mount namespace around each worker, which the worker fences (Landlock) do not make. Each session's TMPDIR,
 * TEMP and TMP are its own (cleanup.ts sessionTempEnv), and a write, or a git write command after a cd, in `/tmp` is
 * refused by server/tmpWriteFence.ts.
 *
 * Shipped warn-first (lothsahn's lockout rule, PR #1980), then on after an independent review: daemon.json
 * "sessionGitBash" absent or "on" gives the session its own Git (falling back to the shared one, with a WARNING, when it
 * cannot be made); "warn" makes and checks the folder and logs what the session would get,
 * but the session keeps the shared Git; "off" does nothing.
 */
export type SessionGitMode = 'off' | 'warn' | 'on';

export const SESSION_GIT_DIR = 'git-session';
export const sessionGitParent = (root: string) => path.join(root, 'tools', SESSION_GIT_DIR);
export const sessionGitDir = (root: string, session: string) => path.join(sessionGitParent(root), session);
/** Written last, before the folder is renamed into place. */
const DONE = '.ff-session-git.json';
/** A session Git is built in `<session>.part` and renamed to `<session>` once whole. */
const PART = '.part';
/** Folders whose files are linked, not junctioned: the programs a launcher or msys finds its install from. */
const LINKED = new Set(['bin', 'cmd', path.join('usr', 'bin')].map((p) => p.toLowerCase()));
/** Never carried over: Git's own /tmp folder (the usertemp mount covers /tmp). */
const SKIPPED = new Set(['tmp']);

export interface SessionGitFs {
  readdir: (dir: string) => fs.Dirent[];
  mkdir: (dir: string) => void;
  link: (target: string, at: string) => void;
  junction: (target: string, at: string) => void;
  exists: (p: string) => boolean;
  write: (file: string, text: string) => void;
  rename: (from: string, to: string) => void;
}
export const realSessionGitFs: SessionGitFs = {
  readdir: (d) => fs.readdirSync(d, { withFileTypes: true }),
  mkdir: (d) => fs.mkdirSync(d, { recursive: true }),
  link: (t, at) => fs.linkSync(t, at),
  junction: (t, at) => fs.symlinkSync(t, at, 'junction'),
  exists: (p) => fs.existsSync(p),
  write: (f, t) => fs.writeFileSync(f, t),
  rename: (a, b) => fs.renameSync(a, b),
};

/** Mirror `src` at `dest` as above: links in LINKED folders, junctions for the rest. `rel` is the path below the Git. */
export function mirror(src: string, dest: string, rel: string, f: SessionGitFs): void {
  f.mkdir(dest);
  const linked = LINKED.has(rel.toLowerCase());
  for (const e of f.readdir(src)) {
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    const r = rel ? path.join(rel, e.name) : e.name;
    if (!rel && SKIPPED.has(e.name.toLowerCase())) continue;
    // w8269 review: the shared Git is Low-writable, so a marker or a link planted in it is never carried over
    if (e.name.toLowerCase() === DONE || e.isSymbolicLink() || !(e.isDirectory() || e.isFile())) continue;
    if (e.isDirectory()) {
      // a folder that holds a LINKED folder is mirrored too (usr, for usr\bin); every other one is a junction
      const holds = [...LINKED].some((l) => l.startsWith(`${r.toLowerCase()}${path.sep}`));
      if (linked || !(LINKED.has(r.toLowerCase()) || holds)) f.junction(from, to);
      else mirror(from, to, r, f);
    } else if (rel === '' || linked) f.link(from, to);
  }
}

/** The bash a session's Claude Code runs (CLAUDE_CODE_GIT_BASH_PATH), as agentGitBash names the shared one. */
export const sessionGitBash = (dir: string) => path.join(dir, 'bin', 'bash.exe');

/** How often the rename into place is tried, and the first wait between tries (then twice it, three times it, ...: durable.ts retrySync). */
export interface RenameTries {
  tries: number;
  ms: number;
}
/** On the file-check thread, before a start: 2.5 s of waits in all. */
export const START_RENAME: RenameTries = { tries: 5, ms: 250 };
/** On the daemon's event loop, which answers nothing meanwhile: 0.15 s of waits in all. */
export const LOOP_RENAME: RenameTries = { tries: 3, ms: 50 };

export interface MadeSessionGit {
  dir?: string;
  error?: string;
  /** How many times the rename into place was refused (w11594); absent: never. */
  refused?: number;
  /** The whole `<session>.part` whose rename was refused to the last try; it stays for the sweep, or for this session's next start. */
  held?: string;
}

/**
 * Make (or find made) the session Git for `session` from the shared Git `gitDir`. Returns its folder, or why it could not:
 * the caller then keeps the shared Git. w11594: Windows refuses to rename a folder while a file in it is held open (EPERM on
 * LothDesktop, 2026-12-26, 2 of 26 setups; the holder is not known), so a refused rename is tried again, on every OS alike.
 */
export function makeSessionGit(root: string, gitDir: string, session: string, f: SessionGitFs = realSessionGitFs, again: RenameTries = START_RENAME): MadeSessionGit {
  if (!/^[\w-]+$/.test(session)) return { error: `the session id ${JSON.stringify(session)} is not a folder name` };
  const dir = sessionGitDir(root, session);
  const part = `${dir}${PART}`;
  let refused = 0;
  try {
    for (const p of [path.join(root, 'tools'), sessionGitParent(root), dir, part]) if (isLinkPath(p) || viaLink(root, p)) throw new Error(`${p} is a link or junction`);
    if (f.exists(path.join(dir, DONE))) {
      // Made already. Made from an older shared Git (an update swapped <root>\tools\git: its junctions name the new Git and
      // its links the old programs), it is never rebuilt under a session that may be running it: the session keeps the
      // shared Git, and the folder goes when the session closes (w8269 review).
      if (!sameFiles(dir, gitDir)) throw new Error(`it was made from an older ${gitDir}; it is left for the sweep`);
      return { dir };
    }
    // w8269 review: built in <session>.part and renamed into place once whole, so a half-made folder is never taken as made
    for (const half of [part, dir])
      if (f.exists(half)) {
        const left = removeSessionGit(half);
        if (left.length) throw new Error(`a half-made ${half} is in use (first ${left[0]})`);
      }
    mirror(gitDir, part, '', f);
    for (const need of [sessionGitBash(part), path.join(part, 'usr', 'bin', 'msys-2.0.dll'), path.join(part, 'cmd', 'git.exe')])
      if (!f.exists(need)) throw new Error(`${need} is missing after making it`);
    if (!sameFiles(part, gitDir)) throw new Error(`${part} does not hold the shared Git's own programs after making it`);
    f.write(path.join(part, DONE), `${JSON.stringify({ source: gitDir, session })}\n`);
    retrySync(() => {
      try {
        f.rename(part, dir);
      } catch (e) {
        refused++;
        throw e;
      }
    }, again.tries, again.ms);
    return refused ? { dir, refused } : { dir };
  } catch (e) {
    return { error: (e as Error).message, ...(refused ? { refused, held: part } : {}) };
  }
}

/**
 * w11594: the log line that says what holds `part` open, after its rename was refused to the last try. `read` is the daemon's
 * open-handle finder; it sees only processes below Medium integrity, so a virus scanner is never named, and the line says so.
 */
export async function heldPartLine(part: string, read: (dir: string) => Promise<{ holders: string[]; unread: number } | { error: string }>): Promise<string> {
  const got = await read(part).catch((e: unknown) => ({ error: (e as Error).message }));
  const start = `session git (w11594): what held ${part} when its rename was refused`;
  if ('error' in got) return `${start} could not be read (${got.error})`;
  const unread = got.unread ? `; ${got.unread} process(es) could not be read` : '';
  if (got.holders.length) return `${start}, read just after: ${got.holders.join(', ')}${unread}`;
  return `${start}: no worker's process holds it now${unread}. It was let go since, or a program this read cannot see holds it (a virus scanner, a service)`;
}

/** The programs msys and the launchers load: in a session Git each is a hard link of the shared Git's own file. */
const KEY_FILES = [['usr', 'bin', 'msys-2.0.dll'], ['usr', 'bin', 'bash.exe'], ['bin', 'bash.exe'], ['cmd', 'git.exe']];
/** Whether `dir`'s key programs are the shared Git's very files (the same file id: an update makes new files). */
function sameFiles(dir: string, gitDir: string): boolean {
  try {
    return KEY_FILES.every((k) => {
      const a = fs.statSync(path.join(dir, ...k), { bigint: true });
      const b = fs.statSync(path.join(gitDir, ...k), { bigint: true });
      return a.ino === b.ino && a.dev === b.dev;
    });
  } catch {
    return false;
  }
}

/**
 * warn mode's check: what `/tmp` the session Git maps for a process whose TEMP is `temp` (its own cygpath, with only TEMP
 * and TMP set to the session's), run once per session. Never in "on" mode, where the session's own msys must be the first
 * of its install (w5333: an msys of another integrity that came first refuses the worker's).
 *
 * w11616: that cygpath is a hard link of the shared Git's own file, which workers write. So it is started by the Low node
 * `lowNode` (server/lowStart.ts), and gets nothing of the daemon's environment.
 */
export function probeSessionTmp(dir: string, temp: string, lowNode: string): string | undefined {
  const [node, ...args] = lowStart(lowNode, [path.join(dir, 'usr', 'bin', 'cygpath.exe'), '-w', '/tmp']);
  const r = spawnSync(node, args, {
    env: { ...bareEnv(), TEMP: temp, TMP: temp },
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  return r.status === 0 ? r.stdout.trim().replace(/\\+$/, '') : undefined;
}

/**
 * A junction or symbolic link. Node 24 on Windows says a junction is a directory from lstat (measured in w8269, v24.22.1:
 * isSymbolicLink false, isDirectory true, and readlink EINVAL on V:) while its Dirent says a link, so any of the three counts.
 */
/** isLink for a path alone: its entry in its parent folder, lstat and readlink. */
function isLinkPath(p: string): boolean {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(p);
  } catch {
    return false;
  }
  let e: fs.Dirent | undefined;
  try {
    // Windows and macOS names are case-insensitive: `Tools` is `tools` (w8269 third review)
    const want = path.basename(p);
    const same = process.platform === 'linux' ? (n: string) => n === want : (n: string) => n.toLowerCase() === want.toLowerCase();
    e = fs.readdirSync(path.dirname(p), { withFileTypes: true }).find((d) => same(d.name));
  } catch {
    /* lstat and readlink still say */
  }
  return isLink(p, e, st);
}

/**
 * Whether `p` (below `root`) is reached through a link or junction anywhere under the root: its real path is not the root's
 * real path joined with the rest, compared without case (w8269 third review: a check by name alone missed `Tools`).
 */
function viaLink(root: string, p: string): boolean {
  try {
    const real = fs.realpathSync.native(p);
    const want = path.join(fs.realpathSync.native(root), path.relative(root, p));
    return real.toLowerCase() !== want.toLowerCase();
  } catch {
    return false; // not there (yet): the folders above it were checked
  }
}
function isLink(p: string, e: fs.Dirent | undefined, st: fs.Stats): boolean {
  if (e?.isSymbolicLink() || st.isSymbolicLink()) return true;
  try {
    fs.readlinkSync(p);
    return true;
  } catch {
    return false;
  }
}
/** Remove the link itself, never what it names: rmdir for a directory junction or link, else unlink. */
function unlinkLink(p: string): void {
  try {
    fs.rmdirSync(p);
  } catch {
    fs.unlinkSync(p);
  }
}

/**
 * Remove `dir` without ever entering a junction or link (a recursive delete that followed one would empty the shared Git,
 * the w8269 hazard Git Bash's `rm -rf` has). Returns the paths it could not remove (a program of the session still running).
 */
export function removeSessionGit(dir: string): string[] {
  if (isLinkPath(dir)) return [dir];
  const left: string[] = [];
  const walk = (d: string): void => {
    let es: fs.Dirent[];
    try {
      es = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of es) {
      const p = path.join(d, e.name);
      try {
        const st = fs.lstatSync(p);
        if (isLink(p, e, st)) unlinkLink(p);
        else if (st.isDirectory()) {
          walk(p);
          fs.rmdirSync(p);
        } else fs.unlinkSync(p);
      } catch {
        left.push(p);
      }
    }
  };
  walk(dir);
  try {
    fs.rmdirSync(dir);
  } catch {
    if (!left.length) left.push(dir);
  }
  return left;
}

/**
 * Remove the session Gits whose session is closed (`closed`: the daemon's sessionClosed). Only a real folder
 * this code made (its DONE marker a plain file) under a real `<root>\tools\git-session`: a link planted in its place, or
 * for the parent, is never followed (w8269 review: a sweep through one would empty whatever it names).
 */
export function sweepSessionGits(root: string, closed: (session: string) => boolean, say: (line: string) => void): void {
  const parent = sessionGitParent(root);
  if ([path.join(root, 'tools'), parent].some((p) => isLinkPath(p) || viaLink(root, p))) return;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(parent, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const n = e.name;
    const id = n.endsWith(PART) ? n.slice(0, -PART.length) : n;
    if (!/^[\w-]+$/.test(id) || !closed(id)) continue;
    const d = path.join(parent, n);
    let real = false;
    try {
      // a half-made <session>.part has no marker yet: a real folder is enough there
      real = !isLink(d, e, fs.lstatSync(d)) && !viaLink(root, d) && fs.lstatSync(d).isDirectory() && (n !== id || (!isLinkPath(path.join(d, DONE)) && fs.lstatSync(path.join(d, DONE)).isFile()));
    } catch {
      real = false;
    }
    if (!real) {
      say(`session git (w8269): ${d} is not a session Git this daemon made (a link, or no marker); left alone`);
      continue;
    }
    const left = removeSessionGit(d);
    say(left.length ? `session git (w8269): ${n}'s Git kept ${left.length} path(s) in use (first ${left[0]}); tried again next pass` : `session git (w8269): removed ${n}'s Git at ${path.join(parent, n)}`);
  }
}
