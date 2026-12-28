import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { looksSecret } from '../server/cleanup.ts';
import { inside } from '../server/borrowers.ts';
import { mountOps, mountsUnder, parseMountinfo } from '../server/deadMounts.ts';
import { startCheck } from '../server/startChecks.ts';
import { ciRunnerOf, type CiTemp } from './ciTempFolders.ts';
import { csHelperAsync } from './csHelper.ts';
import { reason } from './pausedClones.ts';

/**
 * w11194: a folder that cannot be listed may hold a clone that borrows another's git objects, so while there is one every folder
 * with a repository stays (server/borrowers.ts). On LothDesktop and BEAST (2026-12-24) these were temp folders left by Python tests,
 * open to SYSTEM and the administrators only, not to their owner. Nothing can be read of what is in one, but the file system
 * itself removes only an empty folder: once it says it did, no clone was in it. That the folder is no longer there proves nothing:
 * somebody may have moved it with what it holds. Where the delete is refused every clone waits, and openShut asks to look in. The same
 * on every OS; Windows needs a call of its own to ask, and only that one is used there: its rmdir removes a junction too.
 */

/** Written this lately, a folder may be in use. A running or resumable worker's folders are not asked at all (`guard`). */
export const SHUT_MS = 3600_000;

/** What the Windows helper answers for a folder: removed, or not empty. Anything else may pass, and is asked again. */
const REMOVED = '0x00000000';
const NOT_EMPTY = '0xC0000101';

/** Windows: the helper's answer for each path, in order (winShutFolder.cs). */
export type ShutHelper = (paths: string[], mode?: 'read' | 'full' | 'name') => Promise<string[]>;

export interface ShutFoldersDeps {
  root: string;
  tempRoots: string[];
  /** Why the folder must never be touched (server/cleanup.ts neverDelete). */
  guard: (dir: string) => string | undefined;
  /** Windows: removes those of the folders that are empty, by a call that asks for no more than the right to delete. The file system's own answer for each, in order. */
  helper?: ShutHelper;
  log: (line: string) => void;
  /** What was found of each folder before: one that was not empty is asked again only once it changed, and each reason is logged once. */
  asked?: Map<string, string>;
  /** For the empty folders in the `_temp` of the CI runners (machine/ciTempFolders.ts); absent: all stay. */
  ci?: CiTemp;
  /** Told of the folders openShut had no time for. */
  left?: (dirs: string[]) => void;
  /** Also git's commits and branch names, and every file of git's: for a folder that is to be judged, not only looked through for lenders. */
  whole?: boolean;
  now?: () => number;
}

/** `p` with every link on the way to it resolved, itself not; undefined unless that very path is inside `root`. */
async function realIn(p: string, root: string): Promise<string | undefined> {
  const real = path.join(await fs.promises.realpath(path.dirname(p)), path.basename(p));
  return inside(real, await fs.promises.realpath(root)) ? real : undefined;
}

const samePath = (a: string, b: string) => inside(a, b) && inside(b, a);

/** Removes the empty ones of `dirs`, folders that could not be listed, and answers those. Never throws. */
export async function clearShut(dirs: readonly string[], d: ShutFoldersDeps): Promise<string[]> {
  const now = d.now ?? Date.now;
  const asked = d.asked ?? new Map<string, string>();
  const gone: string[] = [];
  const ask: { dir: string; real: string; mtime: number }[] = [];
  const full = (mtime: number) => `not empty ${mtime}`;
  const stays = (dir: string, why: string, kept = why) => {
    if (asked.get(dir) !== kept) d.log(`the folder ${dir}, which cannot be listed, stays: ${why}`);
    asked.set(dir, kept);
  };
  const notEmpty = (dir: string, mtime: number) => stays(dir, 'it is not empty', full(mtime));
  for (const dir of dirs) {
    try {
      const st = await fs.promises.lstat(dir);
      if (st.isDirectory() && st.mtimeMs > now() + 60_000) stays(dir, 'its last change is dated in the future');
      if (asked.get(dir) === full(st.mtimeMs) || !st.isDirectory() || now() - st.mtimeMs < SHUT_MS) continue;
      const runner = inside(dir, d.root) ? ciRunnerOf(dir, d.root) : undefined;
      if (!inside(dir, d.root) || !(d.tempRoots.some((t) => inside(dir, t) && !inside(t, dir)) || (runner && d.ci))) {
        stays(dir, runner ? 'it is a CI runner\'s, which only the daemon that cleans this install removes' : 'it is not in a temp folder of the workers or of a CI runner');
        continue;
      }
      // Its own real path may be refused; its parent's is not, and it is no link itself.
      const ci = runner && d.ci;
      if ((ci ? ci.guard(dir) : d.guard(dir)) || !(await startCheck('sweep', 'trulyWithin', path.dirname(dir), d.root))) continue;
      const real = await realIn(dir, d.root);
      if (!real) continue;
      if (ci) {
        // By a link it would be another folder, of which the runner's job says nothing.
        if (!samePath(real, path.join(await fs.promises.realpath(d.root), path.relative(d.root, dir)))) {
          stays(dir, 'a link leads to it');
          continue;
        }
        const why = await ci.stays(runner, Math.max(st.mtimeMs, st.ctimeMs));
        if (why) {
          stays(dir, why, `CI: ${why.split(':')[0]}`); // each kind said once: the job is another each time
          continue;
        }
      }
      if (process.platform === 'win32') {
        // The helper refuses a path with a link in it, and the install folder may be reached by one.
        if (d.helper) ask.push({ dir, real, mtime: st.mtimeMs });
        continue;
      }
      try {
        await fs.promises.rmdir(dir); // never what is in it, and never a link
        gone.push(dir);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'ENOENT') continue;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') notEmpty(dir, st.mtimeMs);
        else stays(dir, `it could not be removed (${code})`);
      }
    } catch (e) {
      // Gone by another's hand, maybe to another place with what it held: the next look tells.
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') d.log(`the folder ${dir}, which cannot be listed, could not be judged: ${reason(e)}`);
    }
  }
  if (ask.length) {
    try {
      const said = await d.helper!(ask.map((x) => x.real));
      if (said.length !== ask.length) throw new Error(`its helper answered for ${said.length} of ${ask.length}`);
      for (const [i, { dir, mtime }] of ask.entries())
        if (said[i] === REMOVED) gone.push(dir);
        else if (said[i] === NOT_EMPTY) notEmpty(dir, mtime);
        else stays(dir, `it could not be removed (${said[i]})`);
    } catch (e) {
      d.log(`${ask.length} folders that cannot be listed could not be asked whether they are empty: ${reason(e)}`);
    }
  }
  for (const dir of gone) asked.delete(dir);
  if (gone.length) d.log(`removed ${gone.length} empty folder${gone.length === 1 ? '' : 's'} that could not be listed: ${gone.slice(0, 5).join(', ')}${gone.length > 5 ? `, ${gone.length - 5} more` : ''}`);
  return gone;
}

/** A folder of temporary files by its name, outside the workers' temp folders: another install's, a CI runner's, a test tool's. */
const TEMP_NAME = /^(?:_?te?mp|\.pytest_cache|pytest-of-.+)$/i;
/** No folder is begun past this in one call: ShutRounds goes on with the others. One begun is finished. */
export const OPEN_MS = 60_000;
/** More than touchedWhy (server/cleanup.ts) reads is not judged, so it need not be opened. */
const WHOLE_MAX = 200_000;
/** The files git keeps its lenders in (server/borrowers.ts `lenders`); of a locked folder's files only these are ever read. */
const GIT_FILES = new Set(['commondir', 'config', 'gitdir', 'alternates']);
const WHY: Record<string, string> = {
  'not-owner': 'it belongs to another account',
  'locked-on-purpose': 'its rights deny somebody something, so it may be locked on purpose',
  linked: 'it is a file with a second name elsewhere',
  'not-put-back': 'the rights of its other name could not be put back',
  'has-it': 'this account has the right to read it, and is refused all the same',
};
const code = (e: unknown) => (e as NodeJS.ErrnoException).code;
const refused = (e: unknown) => /^(?:EACCES|EPERM)$/.test(code(e) ?? '');
const readable = (p: string) =>
  fs.promises.open(p, 'r').then(
    (f) => f.close().then(() => true),
    (e) => !refused(e),
  );

/**
 * Whether a folder at a real path inside `root` is on the install folder's own disk, with nothing mounted between them: a person's own
 * files may be mounted in a worker's temp folder. A bind mount has the device of what it shows, so Linux is asked for its mounts too;
 * where it does not say, no is the answer. On Windows a mount is a link, which the helper refuses.
 */
async function ownDisk(root: string): Promise<(p: string, dev: number) => boolean> {
  if (process.platform === 'win32') return () => true;
  const real = await fs.promises.realpath(root);
  const { dev } = await fs.promises.stat(real);
  const all = parseMountinfo(await mountOps.mountinfo());
  const points = mountsUnder(real, all).map((m) => m.point).filter((m) => m !== real);
  if (process.platform === 'linux' && !all.length) return () => false;
  return (p, its) => its === dev && !points.some((m) => p === m || inside(p, m));
}

const run = promisify(execFile);
/** Linux's O_PATH, which Node does not name: a handle on the thing itself, for which no right to read it is needed. */
const O_PATH = 0o10000000;

/**
 * As the Windows helper's `read`, where rights are mode bits: the owner's own read bit, and for a folder the one to pass through it.
 * chmod follows links, and something may be put in the place of `p` or of a folder above it meanwhile. So Linux checks and changes
 * one open handle, and macOS, which opens nothing it may not read, changes the name in a folder it stands in, whose path it checked.
 */
async function letRead(p: string): Promise<string> {
  let h: fs.promises.FileHandle | undefined;
  try {
    if (process.platform === 'linux') {
      h = await fs.promises.open(p, O_PATH | fs.constants.O_NOFOLLOW);
      if ((await fs.promises.readlink(`/proc/self/fd/${h.fd}`)) !== p) return 'moved';
    }
    const st = h ? await h.stat() : await fs.promises.lstat(p);
    if (st.uid !== process.getuid!()) return 'not-owner';
    if (!st.isDirectory() && !(st.isFile() && st.nlink === 1)) return 'linked';
    const bits = st.isDirectory() ? 0o500 : 0o400;
    if ((st.mode & bits) === bits) return 'has-it'; // refused by something else, such as macOS's privacy settings
    const mode = (st.mode & 0o7777) | bits;
    if (h) await fs.promises.chmod(`/proc/self/fd/${h.fd}`, mode);
    else await run('/bin/sh', ['-c', '[ "$(pwd -P)" = "$1" ] && exec /bin/chmod -h "$2" "./$3"', 'sh', path.dirname(p), mode.toString(8), path.basename(p)], { cwd: path.dirname(p), timeout: 10_000 });
    return 'granted';
  } catch (e) {
    return reason(e);
  } finally {
    await h?.close().catch(() => {});
  }
}

/**
 * w11194, lothsahn 2026-12-25: "Yes, let it add read access to those folders, only inside the worker install folder." Gives this
 * account the right to read those of `dirs`, folders it could not list and that are not empty, and what is locked in them: every
 * folder, and of the files only those that say whose objects a clone borrows. Only temp folders whose real path is inside `root`,
 * that this account owns, and that nothing guards; read access alone, for this account alone; links are never followed. Answers
 * the folders that can be listed now. They are not known to be harmless: the next look for clones goes into them. Never throws.
 */
export async function openShut(dirs: readonly string[], d: ShutFoldersDeps): Promise<string[]> {
  const now = d.now ?? Date.now;
  const asked = d.asked ?? new Map<string, string>();
  const until = now() + OPEN_MS;
  const opened: string[] = [];
  let own: Awaited<ReturnType<typeof ownDisk>> | undefined;
  const stays = (p: string, why: string) => {
    if (asked.get(`read ${p}`) !== why) d.log(`${p}, which cannot be read, stays so: ${why}`);
    asked.set(`read ${p}`, why);
  };
  for (const [i, dir] of dirs.entries()) {
    if (now() > until) {
      d.left?.(dirs.slice(i));
      break;
    }
    let given = 0;
    let top = dir;
    try {
      // Off Windows a folder may be listed and not passed through: then what is in it cannot be asked about, and it is the locked one.
      let st = await fs.promises.lstat(top).catch((e) => (refused(e) ? undefined : Promise.reject(e)));
      while (!st && inside(path.dirname(top), d.root)) {
        top = path.dirname(top);
        st = await fs.promises.lstat(top).catch((e) => (refused(e) ? undefined : Promise.reject(e)));
      }
      if (!st) {
        stays(dir, 'nothing can be asked about it');
        continue;
      }
      if (!st.isDirectory() || now() - st.mtimeMs < SHUT_MS) continue;
      // Refused for good, and unchanged since: else those at the front would take every call's time.
      const refusal = `refused ${st.ctimeMs}`; // a change of its owner or rights counts
      if (asked.get(`open ${top}`) === refusal) continue;
      const temp = d.tempRoots.some((t) => inside(top, t) && !inside(t, top)) || path.relative(d.root, top).split(path.sep).some((n) => TEMP_NAME.test(n));
      if (!inside(top, d.root) || !temp) {
        stays(top, 'it is no temp folder inside the install folder');
        continue;
      }
      if (!(await startCheck('sweep', 'trulyWithin', path.dirname(top), d.root))) {
        stays(top, 'it is not truly inside the install folder');
        continue;
      }
      // Links in the way to it are resolved here; from it down none is followed.
      const at = await realIn(top, d.root);
      if (!at) {
        stays(top, 'it is not truly inside the install folder');
        continue;
      }
      if (path.relative(d.root, top).split(path.sep).some(looksSecret)) {
        stays(top, 'it is in a folder that looks like a secret');
        continue;
      }
      own ??= await ownDisk(d.root);
      if (!own(at, st.dev)) {
        stays(top, 'it is on another disk, or on something mounted in the install folder');
        continue;
      }
      const mine = own;
      const guarded = (p: string) => {
        const why = d.guard(path.join(top, path.relative(at, p)));
        if (why) stays(p, why);
        return !!why;
      };
      /** Those of `paths` that this account was just given the right to read. */
      const give = async (paths: string[]): Promise<string[]> => {
        const ask = paths.filter((p) => !guarded(p));
        if (!ask.length) return [];
        const said = process.platform === 'win32' ? ((await d.helper?.(ask, 'read')) ?? []) : await Promise.all(ask.map(letRead));
        if (said.length !== ask.length) throw new Error(`its helper answered for ${said.length} of ${ask.length}`);
        return ask.filter((p, i) => {
          if (said[i] === 'granted') given++;
          else if (p === at && WHY[said[i]!]) asked.set(`open ${top}`, refusal);
          if (said[i] !== 'granted') stays(p, WHY[said[i]!] ?? `the right to read it could not be added (${said[i]})`);
          return said[i] === 'granted';
        });
      };
      let level: { p: string; git: boolean }[] = [{ p: at, git: false }];
      let seen = 0;
      while (level.length) {
        if (d.whole && seen > WHOLE_MAX) {
          stays(top, `it holds over ${WHOLE_MAX} entries, too many to open and judge`);
          break;
        }
        const next: typeof level = [];
        const shut: typeof level = [];
        const files: string[] = [];
        const list = async (x: (typeof level)[number], again: boolean): Promise<void> => {
          let names: fs.Dirent[];
          try {
            names = await fs.promises.readdir(x.p, { withFileTypes: true });
            if (process.platform !== 'win32') await fs.promises.access(x.p, fs.constants.X_OK);
          } catch (e) {
            if (code(e) === 'ENOENT') return;
            if (!refused(e)) stays(x.p, `it could not be listed (${code(e)})`);
            else if (again) stays(x.p, 'the right to read it was added, and it is refused all the same');
            else shut.push(x);
            return;
          }
          if (x.p === at) opened.push(top);
          seen += names.length;
          const git = x.git || path.basename(x.p) === '.git' || ['HEAD', 'objects', 'refs'].every((n) => names.some((y) => y.name === n));
          for (const n of names) {
            const p = path.join(x.p, n.name);
            // Of git's own folders, those with nothing but commits and branch names in them tell nothing of a lender.
            if (n.isDirectory()) {
              if ((!git || d.whole || (n.name !== 'refs' && (path.basename(x.p) !== 'objects' || n.name === 'info'))) && !guarded(p) && (process.platform === 'win32' || (await fs.promises.lstat(p).then((s) => mine(p, s.dev), () => false)))) next.push({ p, git });
            } else if (n.isFile() && (n.name === '.git' || (git && (d.whole || GIT_FILES.has(n.name)))) && !(await readable(p))) files.push(p);
          }
        };
        for (const x of level) await list(x, false);
        const can = new Set(await give(shut.map((x) => x.p)));
        for (const x of [...shut]) if (can.has(x.p)) await list(x, true);
        await give(files);
        level = next;
      }
    } catch (e) {
      if (code(e) !== 'ENOENT') stays(top, `the right to read all of it could not be added (${reason(e)})`);
    } finally {
      if (given) d.log(`gave this account the right to read ${given} locked folder${given === 1 ? '' : 's and git files'} at ${top}, so that ${d.whole ? 'it can be judged' : 'clones in it can be looked for'}`);
    }
  }
  return opened;
}

/**
 * w11194, lothsahn 2026-12-25: "Why does windows refuse the harness on the v:? The harness should have full access." Gives this
 * account full rights on what in `dir` it may not delete: what makeTreeWritable (server/renameAway.ts) is off Windows. Only
 * for a tree the clean-up's rules have judged and are deleting; only in the workers' own temp folders inside `root`; only what this
 * account owns and whose rights deny nobody anything (winShutFolder.cs). Links are not followed. Answers how many it opened; with
 * `top`, `dir` alone is asked about.
 */
export async function unlockDoomed(dir: string, d: Pick<ShutFoldersDeps, 'root' | 'tempRoots' | 'helper' | 'log'>, top = false): Promise<number> {
  if (!d.helper || !inside(dir, d.root) || !d.tempRoots.some((t) => inside(dir, t) && !inside(t, dir))) return 0;
  if (path.relative(d.root, dir).split(path.sep).some(looksSecret)) return 0;
  if (!(await startCheck('sweep', 'trulyWithin', path.dirname(dir), d.root))) return 0;
  const at = await realIn(dir, d.root);
  if (!at) return 0;
  let given = 0;
  let names = 0;
  const no: string[] = [];
  let level = [at];
  try {
    while (level.length) {
      const said = [...(await d.helper(level, 'full'))];
      if (said.length !== level.length) throw new Error(`its helper answered for ${said.length} of ${level.length}`);
      // A file with a second name, as `git clone` of a folder makes its objects: the rights are the other name's too, so this name goes here.
      const linked = top ? [] : level.flatMap((_, i) => (said[i] === 'linked' ? [i] : []));
      if (linked.length) {
        // In small lots: each has the helper's whole time, so that it is not ended between giving a right and taking it back.
        const did: string[] = [];
        for (let n = 0; n < linked.length; n += 1000) {
          const lot = linked.slice(n, n + 1000);
          const its = await d.helper(lot.map((i) => level[i]!), 'name');
          if (its.length !== lot.length) throw new Error(`its helper answered for ${its.length} of ${lot.length}`);
          did.push(...its);
        }
        linked.forEach((i, n) => (said[i] = did[n] ?? 'no answer'));
        // Its other names were in here too, and went first.
        const last = linked.filter((i) => said[i] === 'not-linked');
        const own = last.length ? await d.helper(last.map((i) => level[i]!), 'full') : [];
        last.forEach((i, n) => (said[i] = own[n] ?? 'no answer'));
      }
      const ours = level.filter((_, i) => said[i] === 'granted' || said[i] === 'has-it'); // no link: the helper refuses those
      said.forEach((s, i) => {
        if (s === 'granted') given++;
        else if (s === 'gone') names++;
        else if (s !== 'has-it') no.push(`${level[i]}: ${WHY[s] ?? s}`);
      });
      if (top) break;
      const next: string[] = [];
      for (const p of ours)
        for (const n of await fs.promises.readdir(p, { withFileTypes: true }).catch(() => [] as fs.Dirent[])) // a file's too
          if (!n.isSymbolicLink()) next.push(path.join(p, n.name));
      level = next;
    }
  } finally {
    // Also when its helper failed half way: a right that was given stays, and is said.
    if (given) d.log(`gave this account full rights on ${given} locked folder${given === 1 ? '' : 's and files'} at ${dir}, so that it can be deleted`);
    if (names) d.log(`deleted ${names} locked file${names === 1 ? '' : 's'} at ${dir} by name alone: the rights and the content of their other names are as they were`);
    if (no.length) d.log(`${no.length} of what is in ${dir} could not be opened for its delete: ${no.slice(0, 3).join('; ')}`);
  }
  return given + names;
}

/** Removes the empty ones of `dirs`, answers those, and makes the others readable where that is allowed: they count as looked at only after another look. */
export async function settleShut(dirs: readonly string[], d: ShutFoldersDeps, borrowers: { lookAgain(): void; cleared(gone: readonly string[], before: number): Promise<void> }): Promise<string[]> {
  const before = Date.now();
  const gone = await clearShut(dirs, d);
  await borrowers.cleared(gone, before).catch(() => {});
  if ((await openShut(dirs.filter((x) => !gone.includes(x)), d)).length) borrowers.lookAgain();
  return gone;
}

/**
 * Settles the folders each look for clones could not list, right after that look, whoever asked for it: the hourly pass alone was
 * not enough, since a daemon that is updated every hour never came to it knowing of any (LothDesktop, 2026-12-25). One round at a
 * time, each with openShut's bound; what a round had no time for, and what a look met while it ran, has the next: after a pause, or
 * with the next look.
 */
export class ShutRounds {
  private readonly run: (dirs: readonly string[], left: (dirs: string[]) => void) => Promise<string[]>;
  private readonly pauseMs: number;
  private round?: Promise<string[]>;
  private next?: NodeJS.Timeout;
  /** For the next round. */
  private waiting = new Set<string>();
  constructor(run: ShutRounds['run'], pauseMs = OPEN_MS) {
    this.run = run;
    this.pauseMs = pauseMs;
  }

  /** The folders among `dirs` that were empty and are removed; the answer of the round under way when there is one. Never rejects. */
  settle(dirs: readonly string[]): Promise<string[]> {
    if (this.round) {
      for (const x of dirs) this.waiting.add(x);
      return this.round;
    }
    clearTimeout(this.next);
    const all = [...new Set([...dirs, ...this.waiting])];
    this.waiting.clear();
    this.round = this.run(all, (left) => left.forEach((x) => this.waiting.add(x)))
      .catch((): string[] => [])
      .finally(() => {
        this.round = undefined;
        if (this.waiting.size) this.next = setTimeout(() => void this.settle([]), this.pauseMs).unref();
      });
    return this.round;
  }
}

/** The Windows helper (winShutFolder.cs), built at its first use; undefined on other systems, where rmdir needs no right on the folder itself. */
export function shutHelper(appDir: string, log: (line: string) => void): ShutHelper | undefined {
  if (process.platform !== 'win32') return undefined;
  return async (dirs, mode) => {
    const exe = await csHelperAsync(appDir, path.join(import.meta.dirname, 'winShutFolder.cs'), 'ffshutfolder', 'clean-up: the helper for folders that cannot be listed', log);
    if (!exe) throw new Error('its helper could not be built');
    return await new Promise<string[]>((resolve, reject) => {
      const c = execFile(exe, mode ? [mode] : [], { windowsHide: true, timeout: 60_000, maxBuffer: 16 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(out.split(/\r?\n/).filter(Boolean))));
      c.stdin!.on('error', () => {}); // it ended early: execFile says so
      c.stdin!.end(dirs.map((p) => `${path.resolve(p)}\n`).join(''), 'utf8');
    });
  };
}
