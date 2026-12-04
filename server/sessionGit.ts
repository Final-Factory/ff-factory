import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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
 * links need the Git on the same volume, which `<root>\tools\git` always is. It is made by the daemon at Medium, so a Low
 * worker cannot write it (nor delete through its junctions), and removed junction-safe once the session's temp folder is
 * gone (sweepSessionGits). Nothing on C: is read or written.
 *
 * macOS and Linux: `/tmp` is the system's own folder, one per machine, and a process cannot be given another without a
 * mount namespace; each session's TMPDIR is its own (cleanup.ts sessionTempEnv), and a write or a git command in `/tmp`
 * is refused by server/tmpWriteFence.ts.
 *
 * Shipped warn-first (lothsahn's lockout rule): daemon.json "sessionGitBash" absent or "warn" makes and checks the folder
 * and logs what the session would get, but the session keeps the shared Git; "on" gives it the session's Git (falling
 * back to the shared one, with a WARNING, when it cannot be made); "off" does nothing.
 */
export type SessionGitMode = 'off' | 'warn' | 'on';

export const SESSION_GIT_DIR = 'git-session';
export const sessionGitParent = (root: string) => path.join(root, 'tools', SESSION_GIT_DIR);
export const sessionGitDir = (root: string, session: string) => path.join(sessionGitParent(root), session);
/** Written last: a folder without it is half made and is made again. */
const DONE = '.ff-session-git.json';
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
}
export const realSessionGitFs: SessionGitFs = {
  readdir: (d) => fs.readdirSync(d, { withFileTypes: true }),
  mkdir: (d) => fs.mkdirSync(d, { recursive: true }),
  link: (t, at) => fs.linkSync(t, at),
  junction: (t, at) => fs.symlinkSync(t, at, 'junction'),
  exists: (p) => fs.existsSync(p),
  write: (f, t) => fs.writeFileSync(f, t),
};

/** Mirror `src` at `dest` as above: links in LINKED folders, junctions for the rest. `rel` is the path below the Git. */
function mirror(src: string, dest: string, rel: string, f: SessionGitFs): void {
  f.mkdir(dest);
  const linked = LINKED.has(rel.toLowerCase());
  for (const e of f.readdir(src)) {
    const from = path.join(src, e.name);
    const to = path.join(dest, e.name);
    const r = rel ? path.join(rel, e.name) : e.name;
    if (!rel && SKIPPED.has(e.name.toLowerCase())) continue;
    if (f.exists(to)) continue;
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

/**
 * Make (or find made) the session Git for `session` from the shared Git `gitDir`. Returns its folder, or why it could not:
 * the caller then keeps the shared Git.
 */
export function makeSessionGit(root: string, gitDir: string, session: string, f: SessionGitFs = realSessionGitFs): { dir?: string; error?: string } {
  if (!/^[\w-]+$/.test(session)) return { error: `the session id ${JSON.stringify(session)} is not a folder name` };
  const dir = sessionGitDir(root, session);
  try {
    if (!f.exists(path.join(dir, DONE))) {
      mirror(gitDir, dir, '', f);
      for (const need of [sessionGitBash(dir), path.join(dir, 'usr', 'bin', 'msys-2.0.dll'), path.join(dir, 'cmd', 'git.exe')])
        if (!f.exists(need)) throw new Error(`${need} is missing after making it`);
      f.write(path.join(dir, DONE), `${JSON.stringify({ source: gitDir, session })}\n`);
    }
    return { dir };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/**
 * warn mode's check: what `/tmp` the session Git maps for a process whose TEMP is `temp` (its own cygpath, with only TEMP
 * and TMP set to the session's). Never run in "on" mode: msys made at Medium first would refuse the Low worker (w5333).
 */
export function probeSessionTmp(dir: string, temp: string): string | undefined {
  const r = spawnSync(path.join(dir, 'usr', 'bin', 'cygpath.exe'), ['-w', '/tmp'], {
    env: { ...process.env, TEMP: temp, TMP: temp },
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
function isLink(p: string, e: fs.Dirent, st: fs.Stats): boolean {
  if (e.isSymbolicLink() || st.isSymbolicLink()) return true;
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

/** Remove the session Gits whose session is closed (`closed`, the daemon's test for its temp folder). */
export function sweepSessionGits(root: string, closed: (session: string) => boolean, say: (line: string) => void): void {
  const parent = sessionGitParent(root);
  let names: string[];
  try {
    names = fs.readdirSync(parent);
  } catch {
    return;
  }
  for (const n of names) {
    if (!/^[\w-]+$/.test(n) || !closed(n)) continue;
    const left = removeSessionGit(path.join(parent, n));
    say(left.length ? `session git (w8269): ${n}'s Git kept ${left.length} path(s) in use (first ${left[0]}); tried again next pass` : `session git (w8269): removed ${n}'s Git at ${path.join(parent, n)}`);
  }
}
