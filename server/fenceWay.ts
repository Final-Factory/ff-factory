/**
 * Whether the way to a path goes through a folder a project's fenced runs can write (w11777; docs/multi-project.md 3.2).
 *
 * safeGit.ts workersReach() answers for a path as it is written. Here each link on the way is followed one at a time, as the system
 * does it, and the place of every link, every folder left again by `..` and the end are asked about. One of them in a folder open to
 * runs is enough: the work is then done inside the fence, or refused.
 *
 * What it costs: a path whose folder is spelled as the disk has it, as nearly all are, takes the one `realpath` it always took, and
 * one `lstat` more where the call would follow a link at the last name or the folder is not there yet. Only a path with a link in its
 * folder, or a folder spelled otherwise (a short name, another case), is walked name by name.
 *
 * What stays between this look and the call: every place on a way judged plain stands outside the folders open to runs, so no run can
 * change it before the call. A program outside the fence, the person's own included, can. The folders open to runs are those
 * remembered up to ten seconds ago (machine/diskLook.ts). What the system shows no link for is not seen: a Linux bind mount, the
 * folder behind a drive letter made with `subst`, a hard link. Nor is a local disk under a network name, or what lies between a
 * junction outside those folders that lstat shows as a plain folder and its end, when that end is a drive's root or gone.
 * A Windows link that names a volume instead of a drive letter is not followed: what lies behind it counts as open to runs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { type GitLaunch, gitLauncherNow, type GitRefusal, workersReach } from './safeGit.ts';

type Fence = GitLaunch | GitRefusal | undefined;

/** What is at a name itself: nothing, a link and where it leads (undefined: it does not say), a folder, or anything else. */
type At = 'none' | 'folder' | 'other' | 'unknown' | { to: string | undefined };
type Ask = { q: 'real' | 'at' | 'names'; p: string };
type Way<T> = Generator<Ask, T, unknown>;

const win = process.platform === 'win32';
const MAX_LINKS = 64;

// Taken before fenceGuard.ts wraps them: these looks are this process's own.
const { lstatSync, readlinkSync, readdirSync } = fs;
const realNow = fs.realpathSync.native;
const { lstat, readlink, readdir, realpath } = fs.promises;

const failed = (e: unknown): At => {
  const { code } = e as { code?: string };
  // What this account may not look at, or no disk can hold, it does not change either.
  return ['ENOENT', 'ENOTDIR'].includes(code!) ? 'none' : ['EACCES', 'EPERM', 'ENAMETOOLONG', 'ERR_INVALID_ARG_VALUE'].includes(code!) ? 'other' : 'unknown';
};
const kindOf = (s: fs.Stats): At => (s.isDirectory() ? 'folder' : 'other');

function answerNow({ q, p }: Ask): unknown {
  if (q === 'at') {
    try {
      const s = lstatSync(p); // sync-ok: only for a caller's own *Sync call; the others take answerLater()
      if (!s.isSymbolicLink()) return kindOf(s);
    } catch (e) {
      return failed(e);
    }
  }
  try {
    // sync-ok: only for a caller's own *Sync call, as fenceGuard.ts looked before; the others take answerLater()
    return q === 'real' ? realNow(p) : q === 'names' ? readdirSync(p) : { to: readlinkSync(p) };
  } catch {
    return q === 'at' ? { to: undefined } : undefined;
  }
}

async function answerLater({ q, p }: Ask): Promise<unknown> {
  if (q === 'at') {
    try {
      const s = await lstat(p);
      if (!s.isSymbolicLink()) return kindOf(s);
    } catch (e) {
      return failed(e);
    }
  }
  try {
    return q === 'real' ? await realpath(p) : q === 'names' ? await readdir(p) : { to: await readlink(p) };
  } catch {
    return q === 'at' ? { to: undefined } : undefined;
  }
}

function* real(p: string): Way<string | undefined> {
  return (yield { q: 'real', p }) as string | undefined;
}

const plain = (p: string): string => (win ? p.replace(/^\\\\\?\\UNC\\/i, '\\\\').replace(/^\\\\\?\\(?=[a-z]:)/i, '') : p);
const same = (a: string, b: string): boolean => a === b || (win && plain(a).toLowerCase() === plain(b).toLowerCase());
/** A name of Windows' own form that `plain` leaves: a volume or a device, which path.resolve() does not take as one. */
const device = (p: string): boolean => win && /^[\\/]{2}[?.][\\/]|^\\\?\?\\/.test(p);
/** Where macOS joins its data disk to the system's: what is above such a folder differs by which of its names it is reached. */
const JOINED = /^\/System\/Volumes\/Data(?:\/[^/]+|\/(?:usr|System)\/.+)?$/i;
/**
 * workersReach() by every name the system has for one place. macOS shows its data disk under a second name with no link to follow,
 * and has names at its root that stand for a file by number or change how the rest is looked up: what those lead to is not judged.
 */
function reach(p: string, l: Fence): boolean {
  if (workersReach(p, l)) return true;
  if (process.platform !== 'darwin') return false;
  const at = path.resolve(p).replace(/^(?:\/System\/Volumes\/Data(?=\/|$))+/i, '') || '/';
  return /^\/\.(?:vol|nofollow|resolve)(?:\/|$)/i.test(at) || workersReach(at, l);
}
const rootOf = (p: string): string => path.parse(p).root;
const namesIn = (p: string): string[] => p.split(win ? /[\\/]/ : '/').filter((n) => n && n !== '.');

/** The deepest folder on the way to `p` that is there, its real name, and what of `p` is left below it. */
function* deepest(p: string): Way<{ dir: string; at: string | undefined; rest: string[] }> {
  for (let dir = path.dirname(p); ; dir = path.dirname(dir)) {
    const at = yield* real(dir);
    if (at !== undefined || path.dirname(dir) === dir) return { dir, at, rest: namesIn(p.slice(dir.length)) };
  }
}

/** Whether runs can write `p`, as written or by its folder's real name. */
function* open(p: string, l: Fence): Way<boolean> {
  if (reach(p, l)) return true;
  const { at, rest } = yield* deepest(p);
  return at !== undefined && reach(path.join(at, ...rest), l);
}

/** Windows has two spellings of one name: a short one, and one with dots or spaces at its end that it drops. */
const spelling = (asked: string, got: string): boolean => same(path.dirname(asked), path.dirname(got)) && (/~\d/.test(path.basename(asked)) || same(asked.replace(/[. ]+$/, ''), got));

/**
 * Windows: where the folder `at` is when it is a mount or a junction `lstat` shows as a plain folder (fsLink.ts isLink); 'unknown':
 * one whose own target cannot be read, so what lies between is not known.
 */
function* mounted(at: string): Way<string | 'unknown'> {
  const got = yield* real(at);
  // A drive with no letter, or one whose driver answers no real names.
  if (got === undefined || same(got, at)) return at;
  if (spelling(at, got) || same(rootOf(got), got)) return got;
  return 'unknown';
}

function* judge(given: string, follow: boolean, l: Fence): Way<boolean> {
  if (reach(given, l)) return true;
  // Windows takes `..` away before it looks at a link; the others after.
  const p = win ? path.resolve(plain(given)) : given;
  const { dir, at: top, rest: below } = yield* deepest(p);
  if (top !== undefined && reach(path.join(top, ...below), l)) return true;
  // A separator at the end has the system follow a link at the last name.
  const last = follow || /[\\/]\.?$/.test(given);

  const straight = top !== undefined && same(top, dir);
  let cur = straight ? dir : win ? ((yield* real(rootOf(p))) ?? rootOf(p)) : rootOf(p);
  let rest = straight ? below : namesIn(p.slice(rootOf(p).length));
  let links = 0;
  while (rest.length) {
    const name = rest.shift()!;
    if (name === '..') {
      if ((yield* open(cur, l)) || (process.platform === 'darwin' && JOINED.test(cur))) return true;
      cur = path.dirname(cur);
      continue;
    }
    const at = path.join(cur, name);
    if (!rest.length && !last) {
      cur = at;
      break;
    }
    let is = (yield { q: 'at', p: at }) as At;
    if (is === 'none' && win && rest.length) {
      // A junction whose target is gone may be no entry to lstat while its folder lists it.
      const names = (yield { q: 'names', p: cur }) as string[] | undefined;
      if (names?.some((n) => n.toLowerCase() === name.toLowerCase())) {
        is = (yield { q: 'at', p: at }) as At;
        if (is === 'none') return true;
      }
    }
    if (is === 'unknown') return true;
    if (is === 'none' && !rest.includes('..')) {
      cur = path.join(at, ...rest);
      break;
    }
    if (typeof is === 'string') {
      if (win && is === 'folder') {
        const on = yield* mounted(at);
        // It is a link of its own, so its place counts as one's does.
        if (on === 'unknown' || (on !== at && (yield* open(at, l)))) return true;
        cur = on;
      } else cur = at;
      continue;
    }
    if (is.to === undefined || ++links > MAX_LINKS || (yield* open(at, l))) return true;
    if (device(plain(is.to))) return true;
    const to = win ? path.resolve(cur, plain(is.to)) : is.to;
    if (path.isAbsolute(to)) {
      cur = win ? ((yield* real(rootOf(to))) ?? rootOf(to)) : rootOf(to);
      rest = [...namesIn(to.slice(rootOf(to).length)), ...rest];
    } else rest = [...namesIn(to), ...rest];
  }
  return links ? yield* open(cur, l) : reach(cur, l);
}

/**
 * Whether the way to `p` goes through a folder open to runs. `follow`: the call goes on through a link at the last name (a write
 * does, a delete or a rename does not). False with no launcher. It looks at the disk on this thread.
 */
export function wayReached(p: string, follow = false, l: Fence = gitLauncherNow()): boolean {
  if (!l) return false;
  const way = judge(p, follow, l);
  let r = way.next();
  while (!r.done) r = way.next(answerNow(r.value));
  return r.value;
}

/** wayReached() with its looks off the event loop (w11743): on a busy disk one held the daemon for seconds. */
export async function wayReachedLater(p: string, follow = false, l: Fence = gitLauncherNow()): Promise<boolean> {
  if (!l) return false;
  const way = judge(p, follow, l);
  let r = way.next();
  while (!r.done) r = way.next(await answerLater(r.value));
  return r.value;
}
