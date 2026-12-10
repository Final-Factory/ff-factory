/**
 * `worker.ts reinstall` on a Mac or Linux PC (w6919, docs/worker-install.md "Reinstalling"): the install is made again
 * in place, with its settings, its credential, its clone, its nightly lab, temp and scratch folders and its pinned node.
 * The old install is not deleted first: it goes aside in <root>/.reinstall/old-<stamp> (renames on one volume, instant),
 * the new install runs, and only once it has finished is the old one deleted. When the new one fails, everything goes
 * back where it was and the old daemon is started again, so a machine nobody is at keeps working (lothsahn's lockout rule).
 * These are the file moves, kept apart from worker.ts so tests run them on a temp folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DAEMON_NODE_FOLDER } from '../../server/agentNodePin.ts';
import { DAEMON_PYTHON_FOLDER } from '../../server/daemonPythonPin.ts';
import { DAEMON_GIT_LFS_FOLDER } from '../../server/gitLfsPin.ts';
import { DAEMON_RUST_FOLDER } from '../../server/rustPin.ts';
import { DAEMON_AGY_FOLDER, DAEMON_GH_FOLDER, DAEMON_GITLEAKS_FOLDER, DAEMON_SHELLCHECK_FOLDER, DAEMON_UV_FOLDER } from '../../server/uvGhPin.ts';

/** What stays in the daemon folder across a reinstall: the pinned node, Python, git-lfs, uv, gh, agy, shellcheck, gitleaks and rust and their archives (tools.sh), so no download again. */
export const KEEP_IN_DAEMON = [DAEMON_NODE_FOLDER, 'node-package', DAEMON_PYTHON_FOLDER, 'python-package', DAEMON_GIT_LFS_FOLDER, 'git-lfs-package', DAEMON_UV_FOLDER, 'uv-package', DAEMON_GH_FOLDER, 'gh-package', DAEMON_AGY_FOLDER, 'agy-package', DAEMON_SHELLCHECK_FOLDER, 'shellcheck-package', DAEMON_GITLEAKS_FOLDER, 'gitleaks-package', DAEMON_RUST_FOLDER];

export interface InPlaceAside {
  root: string;
  /** <root>/.reinstall */
  keep: string;
  /** <root>/.reinstall/old-<stamp>: the old install's entries. */
  old: string;
  stamp: string;
  /** The root's entries that stayed where they were (REINSTALL_KEEPS). */
  kept: string[];
  /** The root's entries that went into `old`. */
  moved: string[];
}

const exists = (p: string) => {
  try {
    fs.lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

/** An earlier reinstall's old install still aside (it stopped before it could finish or put it back). Exported for tests. */
export function leftoverAside(root: string): string[] {
  const keep = path.join(root, '.reinstall');
  return exists(keep) ? fs.readdirSync(keep).filter((n) => n.startsWith('old-')).map((n) => path.join(keep, n)) : [];
}

/**
 * Put the old install aside: every root entry but `kept`, root.json (copied, so the new install keeps its record) and
 * .reinstall goes into .reinstall/old-<stamp>; the pinned node comes back into a new, empty daemon folder. If one entry will
 * not move (a process holds a file in it), the ones moved go back and it throws: nothing is left half done.
 */
export function setOldInstallAside(root: string, kept: string[], stamp: string, rename: (from: string, to: string) => void = fs.renameSync): InPlaceAside {
  const keep = path.join(root, '.reinstall');
  const old = path.join(keep, `old-${stamp}`);
  fs.mkdirSync(old, { recursive: true });
  const names = fs.readdirSync(root).filter((n) => n !== '.reinstall' && n !== 'root.json' && !kept.includes(n));
  const moved: string[] = [];
  const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
  // Puts back every entry moved so far; one that will not move is named and the rest still go back (review r401 finding 3).
  const undo = (why: string): never => {
    const stuck: string[] = [];
    for (const d of [...moved].reverse()) {
      try {
        rename(path.join(old, d), path.join(root, d));
      } catch (e) {
        stuck.push(`${d} (${code(e)})`);
      }
    }
    if (stuck.length) throw new Error(`${why}; these did not come back and are in ${old}: ${stuck.join(', ')}`);
    fs.rmSync(old, { recursive: true, force: true });
    throw new Error(`${why} Nothing was changed; end it and run the reinstall again`);
  };
  for (const n of names) {
    try {
      rename(path.join(root, n), path.join(old, n));
      moved.push(n);
    } catch (e) {
      undo(`could not set ${path.join(root, n)} aside (${code(e)}): a process holds a file in it?`);
    }
  }
  if (exists(path.join(root, 'root.json'))) fs.copyFileSync(path.join(root, 'root.json'), path.join(old, 'root.json'));
  if (moved.includes('daemon')) {
    const back: string[] = [];
    try {
      fs.mkdirSync(path.join(root, 'daemon'), { recursive: true });
      for (const n of KEEP_IN_DAEMON) {
        if (!exists(path.join(old, 'daemon', n))) continue;
        rename(path.join(old, 'daemon', n), path.join(root, 'daemon', n));
        back.push(n);
      }
    } catch (e) {
      // The pinned tools go back into the old daemon folder; the new folder goes only once empty (else undo names it).
      let left = false;
      for (const n of back) {
        try {
          rename(path.join(root, 'daemon', n), path.join(old, 'daemon', n));
        } catch {
          left = true;
        }
      }
      if (!left) fs.rmSync(path.join(root, 'daemon'), { recursive: true, force: true });
      undo(`could not move the pinned tools into the new daemon folder (${code(e)}).`);
    }
  }
  return { root, keep, old, stamp, kept, moved };
}

/**
 * The new install failed: what it made goes into .reinstall/failed-<stamp> (the caller deletes it), the old install's
 * entries and root.json come back, the pinned node goes back into the old daemon folder. Returns the failed folder and any
 * entry that would not move (the rest still moved).
 */
export function putOldInstallBack(a: InPlaceAside, rename: (from: string, to: string) => void = fs.renameSync): { failed: string; errors: string[] } {
  const failed = path.join(a.keep, `failed-${a.stamp}`);
  fs.mkdirSync(failed, { recursive: true });
  const errors: string[] = [];
  const tryRename = (from: string, to: string) => {
    try {
      rename(from, to);
    } catch (e) {
      errors.push(`${from} -> ${to}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
    }
  };
  if (exists(path.join(a.old, 'daemon'))) {
    for (const n of KEEP_IN_DAEMON) if (exists(path.join(a.root, 'daemon', n)) && !exists(path.join(a.old, 'daemon', n))) tryRename(path.join(a.root, 'daemon', n), path.join(a.old, 'daemon', n));
  }
  for (const n of fs.readdirSync(a.root)) {
    if (n === '.reinstall' || n === 'root.json' || a.kept.includes(n)) continue;
    tryRename(path.join(a.root, n), path.join(failed, n));
  }
  for (const n of a.moved) tryRename(path.join(a.old, n), path.join(a.root, n));
  if (exists(path.join(a.old, 'root.json'))) {
    fs.copyFileSync(path.join(a.old, 'root.json'), path.join(a.root, 'root.json'));
    fs.rmSync(path.join(a.old, 'root.json'), { force: true });
  }
  if (!errors.length) {
    try {
      fs.rmdirSync(a.old);
    } catch {
      /* something still there: left for a person to look at */
    }
  }
  return { failed, errors };
}

/**
 * Processes whose command line names one of `paths`, from `ps -axww -o pid=,ppid=,command=`: not this process or its
 * ancestors (the installer, its shell, an ssh session started from a sandbox), and not one `except` matches (the daemon
 * and its agent hosts, which the reinstall stops itself). Exported for tests.
 */
export function processesNaming(psOut: string, paths: string[], self: number, except: (command: string) => boolean): string[] {
  const rows = psOut
    .split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), command: m[3]! }));
  const parent = new Map(rows.map((r) => [r.pid, r.ppid]));
  const mine = new Set<number>();
  for (let id: number | undefined = self; id && !mine.has(id); id = parent.get(id)) mine.add(id);
  const roots = paths.map((p) => p.replace(/\/+$/, '') + '/');
  return rows
    .filter((r) => !mine.has(r.pid) && !except(r.command) && roots.some((p) => `${r.command} `.includes(p) || r.command.split(/\s+/).includes(p.slice(0, -1))))
    .map((r) => `${r.pid}: ${r.command.length > 160 ? `${r.command.slice(0, 160)}...` : r.command}`);
}
