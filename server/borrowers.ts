import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { norm } from './cleanup.ts';
import { guardedMediaFolder } from './homeWalk.ts';
import { goesAway } from './renameAway.ts';

/**
 * w11049: a clone made with `git clone --shared` or `--reference` keeps no copy of the objects it borrows
 * (.git/objects/info/alternates), and a worktree has no repository of its own. When the folder that lends them goes, every
 * commit of the clone that stays behind is lost, its unpushed ones too. Each delete rule judged the lender alone, so this is
 * asked right before a folder goes (runCleanup, runOwnLeftovers, LightFolders.remove, closedCloneRescue.ts).
 */

const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
/** Nothing is there, or can be: a name with a NUL in it (a file the disk zeroed), a link to itself, a name too long, a mount whose program ended (deadMounts.ts). */
const absent = (e: unknown) => /^(?:ENOENT|ENOTDIR|ERR_INVALID_ARG_VALUE|ELOOP|ENAMETOOLONG|ENOTCONN)$/.test(code(e));
const denied = (e: unknown) => /^(?:EACCES|EPERM)$/.test(code(e));

/** As compared here: `repo` and `Repo` are two folders on Linux, unlike in cleanup.ts's `within`, which guards. */
const key = (p: string) => (process.platform === 'linux' ? path.resolve(p) : norm(p));
/** Whether `p` is `root` or inside it. */
export const inside = (p: string, root: string) => {
  const r = key(root);
  return key(p) === r || key(p).startsWith(r.endsWith('/') ? r : `${r}/`);
};

/** `p`'s answer, or an error once `ms` passed: a read on a dead mount never answers. */
async function timed<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, no) => (t = setTimeout(() => no(new Error(`no answer in ${ms / 1000} s`)), ms)));
  return Promise.race([p, late]).finally(() => clearTimeout(t));
}
const REPO_MS = 30_000;
/** A file's text, '' when there is none; throws when it cannot be read. */
const read = async (p: string) =>
  fs.promises.readFile(p, 'utf8').catch((e) => {
    if (absent(e) || code(e) === 'EISDIR') return '';
    throw e;
  });
/** The real path, as far as it may be read; undefined when there is nothing there. */
const real = async (p: string): Promise<string | undefined> =>
  fs.promises.realpath(p).catch(async (e) => {
    if (absent(e)) return undefined;
    const up = path.dirname(p);
    if (!denied(e) || up === p) throw e;
    return path.join((await real(up)) ?? up, path.basename(p));
  });
/** `run` for each of `all`, a few at a time; the first error once those under way ended. */
async function eachOf<T>(all: readonly T[], run: (x: T) => Promise<void>): Promise<void> {
  const left = [...all].reverse();
  const failed: unknown[] = [];
  const lane = async () => {
    while (left.length && !failed.length) await run(left.pop()!).catch((e) => failed.push(e));
  };
  await Promise.all(Array.from({ length: 8 }, lane));
  if (failed.length) throw failed[0];
}
/** `p` with the real path of the nearest folder above it that is there. */
/** The real path of `p`, or of the nearest folder above it that exists with the rest put back. */
export async function realUp(p: string): Promise<string> {
  const up = path.dirname(p);
  return (await real(p)) ?? (up === p ? p : path.join(await realUp(up), path.basename(p)));
}
const BARE = ['HEAD', 'objects', 'refs'];

/** The folders an `objects` folder borrows from, those they borrow from included. */
async function alternates(objects: string, seen = new Set<string>()): Promise<string[]> {
  if (seen.has(key(objects)) || seen.size > 50) return [];
  seen.add(key(objects));
  const out: string[] = [];
  const text = await read(path.join(objects, 'info', 'alternates')).catch((e) => {
    // A lender that cannot be read lends git nothing further either.
    if (seen.size > 1 && denied(e)) return '';
    throw e;
  });
  for (const raw of text.split(/\r?\n/)) {
    if (!raw || raw.startsWith('#')) continue;
    // git reads a line in quotes as a C string, odd bytes in octal.
    const line = raw.startsWith('"')
      ? Buffer.from(raw.slice(1, raw.lastIndexOf('"')), 'utf8')
          .toString('latin1')
          .replace(/\\([0-7]{3}|.)/g, (_, c: string) => (c.length === 3 ? String.fromCharCode(parseInt(c, 8)) : (({ n: '\n', t: '\t', r: '\r' }) as Record<string, string>)[c] ?? c))
      : raw;
    const p0 = raw.startsWith('"') ? Buffer.from(line, 'latin1').toString('utf8') : line;
    const p = path.resolve(objects, p0);
    out.push(p, ...(await alternates(p, seen)));
  }
  return out;
}

/** The git folders of the submodules kept in `dot`, which may borrow on their own (`git clone --recurse-submodules --reference`). */
async function modules(dot: string, depth = 6): Promise<string[]> {
  const out: string[] = [];
  const look = async (dir: string, left: number): Promise<void> => {
    const names = await fs.promises.readdir(dir, { withFileTypes: true }).catch((e) => {
      if (absent(e)) return [];
      throw e;
    });
    if (names.some((n) => n.name === 'objects')) {
      out.push(dir);
      return look(path.join(dir, 'modules'), left - 1);
    }
    if (left > 0) for (const n of names) if (n.isDirectory()) await look(path.join(dir, n.name), left - 1);
  };
  await look(path.join(dot, 'modules'), depth);
  return out;
}

/**
 * The folders outside its own that hold commits `repo` needs: what it borrows objects from, and the repository a worktree
 * belongs to. A partial clone's local remote too: it fetches the objects it left out from there. An ordinary clone's remote is
 * none of them. Throws when one of its files cannot be read, or gives no answer.
 */
export const lenders = (repo: string) => timed(lendersOf(repo), REPO_MS);
async function lendersOf(repo: string): Promise<string[]> {
  const dotFile = path.join(repo, '.git');
  const st = await fs.promises.stat(dotFile).catch((e) => {
    if (absent(e)) return undefined;
    throw e;
  });
  const out: string[] = [];
  let dot = st ? dotFile : repo;
  if (st?.isFile()) {
    const to = /^gitdir:\s*(.+?)\s*$/m.exec(await read(dotFile))?.[1];
    if (!to) return [];
    dot = path.resolve(repo, to);
    out.push(dot);
  }
  const common = (await read(path.join(dot, 'commondir'))).trim();
  if (common) out.push((dot = path.resolve(dot, common)));
  for (const d of [dot, ...(await modules(dot))]) {
    // `git-new-workdir` and the like link the folder itself.
    for (const p of [d, path.join(d, 'objects'), path.join(d, 'refs')]) {
      const r = await real(p);
      if (r) out.push(r);
      else {
        // A link to where a lender was before it was renamed for its delete.
        const to = await fs.promises.readlink(p).catch(() => undefined);
        if (to) out.push(path.resolve(path.dirname(p), to));
      }
    }
    out.push(...(await alternates(path.join(d, 'objects'))));
    const config = await read(path.join(d, 'config'));
    if (/^\s*(?:partialclone|promisor|partialclonefilter)\s*=/im.test(config))
      for (const m of config.matchAll(/^\s*url\s*=\s*"?(?:file:\/\/(?=\/))?([^"\n]+)/gim)) {
        const u = m[1]!.trim().replace(/^\/([A-Za-z]:)/, '$1');
        if (!/^(?:[a-z][\w+.-]+:\/\/|[^/\\]{2,}:)/i.test(u)) out.push(path.resolve(repo, u));
      }
  }
  // Only its own git folder: a build folder in its checkout can lend to it, and go alone.
  const own = [repo, (await real(repo)) ?? repo].flatMap((o) => (dot === repo ? ['objects', 'refs', 'modules'].map((n) => path.join(o, n)) : [path.join(o, '.git')]));
  return out.filter((p) => key(p) !== key(repo) && !own.some((o) => inside(p, o)));
}

/**
 * w11194: folders of the install that only a program of ours fills, never with a clone, and that are locked where that program locks
 * them. Such a one is passed over when it cannot be listed, never opened, given no rights and never removed for being empty. By
 * their exact place below the install folder, as the disk spells it; anything else that cannot be listed still holds every clone.
 * - steamcmd's login home: FFBox's ffsteam.py makes it for its owner alone, and workers cannot write `<root>/steam`.
 * - `share` of an unpacked PostgreSQL that ffu's CI (tools/ci-runners/pg_cluster.sh) set aside because it could not be read: files
 *   of an archive checked by its hash. Python locked that folder as it unpacked it (w7094).
 */
const NO_CLONE_IN = [/^steam\/home$/, /^ffu-runners\/[^/]+\/_work\/_tool\/ffu-ci\/\.postgres-\d+(?:\.\d+)*\.unreadable\.[A-Za-z0-9]{6}\/share$/];
/** Whether `dir`, reached from the install folder `install` through no link, is one of NO_CLONE_IN. */
export function holdsNoClone(dir: string, install: string | undefined): boolean {
  if (!install || !inside(dir, install)) return false;
  const rel = path.relative(install, dir).split(path.sep).join('/');
  return NO_CLONE_IN.some((r) => r.test(rel));
}

/**
 * w11840: provably non-git tool cache subtrees inside `<install>/cache` (per-slot clones `cache/slots/<slot>`, shared seeds
 * `cache/<tool>`, and `cache-medium/<tool>`). On BEAST with 60+ light folders, walking `cache/slots/*` (npm `_cacache`/`_npx`,
 * `uv/archive-v0`, `uv/wheels-v8`, `upm/db`, `ms-playwright`) made `freshWalk` exceed its 1-min budget and refuse every light
 * folder deletion. Git-bearing cache subtrees (`uv/git-v*`, `upm/git*`, `cargo/git`, `cargo/registry/index`) and arbitrary
 * folders inside `cache/slots/<slot>` are NOT matched, so any clone or git dependency there is still walked and checked.
 */
const CACHE_PREFIX = '(?:cache(?:/slots/[^/]+)?|cache-medium)';
const KNOWN_NON_GIT_CACHES = [
  new RegExp(`^${CACHE_PREFIX}/npm/(?:_cacache|_npx)$`),
  new RegExp(`^${CACHE_PREFIX}/uv/(?:archive-v\\d+|wheels-v\\d+|simple-v\\d+|sdists-v\\d+|builds-v\\d+|environments-v\\d+|interpreter-v\\d+)$`),
  new RegExp(`^${CACHE_PREFIX}/upm/(?:db|npm)$`),
  new RegExp(`^${CACHE_PREFIX}/ms-playwright$`),
  new RegExp(`^${CACHE_PREFIX}/pip/(?:http(?:-v\\d+)?|wheels)$`),
  new RegExp(`^${CACHE_PREFIX}/nuget/(?:packages|v3-cache)$`),
  new RegExp(`^${CACHE_PREFIX}/cargo/registry/(?:cache|src)$`),
  new RegExp(`^${CACHE_PREFIX}/asset-store$`),
  /^cache\/sccache$/,
  /^cache\/ffu-shared\/sccache$/,
  /^cache\/ffu-shared\/cargo\/registry\/(?:cache|src)$/,
];
/** Whether `dir` is a provably non-git tool cache subtree below `install` that borrower walks may skip. */
export function isKnownCachePath(dir: string, install: string | undefined): boolean {
  if (!install || !inside(dir, install)) return false;
  const rel = path.relative(install, dir).split(path.sep).join('/');
  return KNOWN_NON_GIT_CACHES.some((r) => r.test(rel));
}

export interface GitWalk {
  /** Every folder that holds a .git or is a bare repository, those inside other clones too. */
  dirs: string[];
  /** A folder of git objects with no repository around it: a clone can borrow from one. */
  store?: boolean;
  /** Linked folders outside `tops`: only they and the folders directly in them were looked at. */
  outside?: string[];
  /** Why a clone may be missing from `dirs`: the folders that could not be read, or the limit that ran out. */
  cut?: string;
  /** The folders this user may not list. `other`: what else `cut` names; without it, only a clone in one of these can be missing. */
  shut?: string[];
  other?: string;
  /** The folders this user may not list that `noClone` knew to hold none: in neither `cut` nor `shut`. */
  passed?: string[];
}

/** `GitWalk.cut`, from its two parts. */
function cutOf(shut: readonly string[], other?: string): string | undefined {
  const named = shut.length ? `${shut[0]} could not be read (no right to list it)${shut.length > 1 ? `, nor could ${shut.length - 1} more (${shut.slice(1, 5).join(', ')}${shut.length > 5 ? ', ...' : ''})` : ''}` : undefined;
  return other && named ? `${other}; ${named}` : other ?? named;
}

/**
 * Every git repository at or under `tops`, `at` folders read at once, `depth` levels down. A folder being removed is passed
 * over. Links are not followed, but with `links` a linked folder outside `tops` and those directly in it are looked at too: no
 * further, since such a link can lead to a whole disk (Wine's z:).
 */
export async function gitWalk(tops: readonly string[], o: { ms?: number; at?: number; depth?: number; links?: boolean; readdir?: (dir: string) => Promise<fs.Dirent[]>; noClone?: (dir: string) => boolean; skip?: (dir: string) => boolean } = {}): Promise<GitWalk> {
  const ms = o.ms ?? WALK_MS;
  const readdir = o.readdir ?? ((dir: string) => fs.promises.readdir(dir, { withFileTypes: true }));
  const dirs: string[] = [];
  let store = false;
  let cut: string | undefined;
  const shut: string[] = [];
  const passed: string[] = [];
  const queue: [string, number][] = tops.map((t) => [t, o.depth ?? Infinity]);
  const realTops = o.links ? (await Promise.all(tops.map((t) => real(t).catch(() => undefined)))).filter((t): t is string => !!t) : [];
  const linked = new Set<string>();
  const outside: string[] = [];
  const isRepo = (names: fs.Dirent[]) => names.some((n) => n.name === '.git') || BARE.every((b) => names.some((n) => n.name === b));
  const follow = async (link: string) => {
    const to = await fs.promises.realpath(link);
    if (linked.has(key(to)) || realTops.some((t) => inside(to, t) || inside(t, to))) return;
    linked.add(key(to));
    if (!(await fs.promises.stat(to)).isDirectory() || guardedMediaFolder(to, [os.homedir()])) return;
    outside.push(to);
    const names = await readdir(to);
    if (isRepo(names)) dirs.push(to);
    for (const n of names.slice(0, 200)) {
      const p = path.join(to, n.name);
      if (n.isDirectory() && n.name !== '.git' && !guardedMediaFolder(p, [os.homedir()]) && isRepo(await readdir(p).catch(() => []))) dirs.push(p);
    }
  };
  const one = async ([dir, left]: [string, number]) => {
    let names: fs.Dirent[];
    // Each read that never answers takes one of Node's few file threads for good, so it is not asked twice.
    if (stuck.has(key(dir))) return void (cut ??= `${dir} gives no answer`);
    asked.add(dir);
    try {
      names = await readdir(dir);
    } catch (e) {
      // Gone since its parent was listed, or another user's own folder in the system's temp folder.
      if (absent(e) || (await othersTemp(dir))) return;
      if (denied(e)) (o.noClone?.(dir) ? passed : shut).push(dir);
      else cut ??= `${dir} could not be read (${code(e)})`;
      return;
    } finally {
      asked.delete(dir);
      stuck.delete(key(dir));
    }
    const has = new Set(names.map((n) => n.name));
    const bare = BARE.every((n) => has.has(n));
    if (bare || has.has('.git')) dirs.push(dir);
    else if (has.has('pack') && has.has('info')) store = true;
    for (const n of names) {
      const p = path.join(dir, n.name);
      if (o.links && n.isSymbolicLink() && path.basename(dir) !== '.bin') await timed(follow(p), 5000).catch(() => {}); // outside the install folder: what can be seen of it
      if (left > 0 && n.isDirectory() && n.name !== '.git' && !goingAway(p) && !o.skip?.(p) && !(bare && (n.name === 'objects' || n.name === 'refs'))) queue.push([p, left - 1]);
    }
  };
  const asked = new Set<string>();
  let running = 0;
  let wake = () => {};
  let late = false;
  // Its own timer: a read that never answers must not hold the look, nor the passes that share it.
  const timer = setTimeout(() => ((late = true), wake()), ms);
  while (!late && (queue.length || running)) {
    // Depth first, so the queue stays short.
    while (queue.length && running < (o.at ?? 8)) {
      running++;
      void one(queue.pop()!)
        .catch((e) => void (cut ??= code(e)))
        .finally(() => (running--, wake()));
    }
    await new Promise<void>((go) => (wake = go));
  }
  clearTimeout(timer);
  if (late) for (const d of asked) stuck.add(key(d));
  if (late) cut ??= `the look took over ${ms < 60_000 ? `${ms / 1000} s` : `${Math.round(ms / 60_000)} min`}${asked.size ? ` (${[...asked][0]} gave no answer)` : ''}`;
  const other = cut;
  const all = cutOf(shut.sort(), other);
  return { dirs: [...dirs], ...(store ? { store } : {}), ...(outside.length ? { outside } : {}), ...(all ? { cut: all } : {}), ...(shut.length ? { shut: [...shut] } : {}), ...(other ? { other } : {}), ...(passed.length ? { passed: passed.sort() } : {}) };
}

/** Folders whose listing has not answered yet, from any look. */
const stuck = new Set<string>();
/** Another user's folder directly in the system's temp folder (systemd's, snap's): none of the workers' clones is in it. */
async function othersTemp(dir: string): Promise<boolean> {
  const uid = process.getuid?.();
  if (uid === undefined || !['/tmp', '/var/tmp', '/private/tmp', path.resolve(os.tmpdir())].includes(path.dirname(path.resolve(dir)))) return false;
  return fs.promises.lstat(dir).then((s) => s.uid !== uid, () => false);
}

const WALK_MS = 10 * 60_000;
const FRESH_MS = 60_000;
/** One look serves the items a pass removes in this time; clones made since are looked for at each (`fresh`). */
const LOOK_MS = 2 * 60_000;
/** How long the walk for clones made since the look serves the next said-DONE worker's folder (w11194, Borrowers.freshWalk). */
const SHARE_MS = 60_000;
/** Where workers make their clones: <root>/tmp/<session>/<clone>, <root>/sandboxes/agent-work/<agent>/<clone>, and Claude Code's scratchpad in a session's folder. */
const FRESH_DEPTH = 7;

/** Claude Code's own copy of a file edit, for its diff view: it holds no work, and goes with its worker's temp folder. `claude-1000`, or `claude` on Windows and in a worker's own temp folder. */
const EDIT_DIFF = /[\\/]claude(?:-[^\\/]+)?[\\/]bash-edit-diff[\\/][^\\/]+$/i;
const goingAway = (p: string) => goesAway(p) || /^\.trash-agent\d+-\d+$/.test(path.basename(p));
/** Being removed already, itself or a folder it is in, or a copy for a diff view: what it borrows need not stay for it. */
export function needsNothing(p: string): boolean {
  if (EDIT_DIFF.test(p)) return true;
  for (let d = p; ; d = path.dirname(d)) {
    if (goingAway(d)) return true;
    if (path.dirname(d) === d) return false;
  }
}

export interface Borrowed {
  why: string;
  /** The clones that borrow; none when it could not be told whether there are any. */
  by: string[];
}

/** The worktrees elsewhere of the repositories at `dirs`: each names its own, so one outside the install folder counts too. */
async function worktrees(dirs: string[], inP: (x: string) => boolean, here: (x: string) => string): Promise<string[]> {
  const out: string[] = [];
  for (const d of dirs)
    for (const admin of [path.join(d, '.git', 'worktrees'), path.join(d, 'worktrees')]) {
      const names = await fs.promises.readdir(admin).catch((e) => {
        if (absent(e)) return [];
        throw e;
      });
      for (const n of names) {
        const dot = (await read(path.join(admin, n, 'gitdir'))).trim();
        if (!dot) continue;
        const file = path.resolve(admin, n, dot);
        const back = /^gitdir:\s*(.+?)\s*$/m.exec(await read(file))?.[1];
        // Its record outlives a worktree that went, and its folder may hold something else by now.
        if (!back || inP(file) || needsNothing(file) || inP((await real(file)) ?? file)) continue;
        const r = await real(here(path.resolve(path.dirname(file), back)));
        if (r !== undefined && key(r) === key((await real(path.join(admin, n))) ?? '')) out.push(path.dirname(file));
      }
    }
  return out;
}

/** What the daemon's last look found, for `ff-leftovers` (w11176, CleanupFacts.borrowed). */
export interface BorrowedSaid {
  /** Each clone that borrows, with a folder it borrows from. */
  pairs: [borrower: string, lender: string][];
  /** Why a clone may be missing: the pass then keeps every folder that holds a repository. */
  cut?: string;
}

/**
 * Why the daemon's pass would keep `p` by its last look, or undefined. An agent cannot look for itself: the daemon's own temp
 * folder refuses it, so its look would never be whole, and on LothDesktop it took 110 s (w11176).
 */
export async function borrowedBySaid(p: string, said: BorrowedSaid | undefined): Promise<string | undefined> {
  if (!said) return undefined;
  const at = [p, (await real(p).catch(() => undefined)) ?? p];
  const inP = (x: string) => at.some((d) => inside(x, d));
  // Only a clone that is gone counts as gone: one an agent may not read still borrows.
  const there = (b: string) => fs.promises.lstat(b).then(() => true, (e) => !absent(e));
  let by: string | undefined;
  // The look leaves out what is going away, and an agent may not be able to read the mark that says a renamed clone is not.
  for (const [b, l] of said.pairs) if (inP(l) && !inP(b) && !EDIT_DIFF.test(b) && (await there(b))) by ??= b;
  if (by) return `another clone borrows its git objects and would lose its commits (${by})`;
  // As `of` does: nothing can borrow from a folder that holds no repository.
  const own = await gitWalk([p]);
  // A worktree in a folder the look passed over (NO_CLONE_IN) is in none of the pairs.
  const trees = await timed(worktrees(own.dirs, inP, (x) => x), REPO_MS).catch((e) => `it cannot be told whether a worktree elsewhere needs it (${code(e)})`);
  if (typeof trees === 'string') return trees;
  if (trees.length) return `a worktree elsewhere needs its git objects (${trees[0]})`;
  if (!said.cut) return undefined;
  return own.dirs.length || own.store || own.cut ? `it cannot be told whether another clone borrows its git objects: ${said.cut}` : undefined;
}

/** Who borrows from whom in the install folder, looked up once for all that a pass removes. */
export class Borrowers {
  private look?: { at: number; began: number; found: Promise<{ roots: string[]; dirs: string[]; borrowers: string[]; cut?: string; shut: string[]; other?: string }> };
  /** The last look that ended, undefined before the first. */
  said?: BorrowedSaid;
  private readonly d: { roots: () => (string | undefined)[]; install?: () => string | undefined; now?: () => number; walk?: typeof gitWalk; readdir?: (dir: string) => Promise<fs.Dirent[]>; onShut?: (shut: string[]) => void; log?: (line: string) => void };
  /** `install`: the install folder itself among `roots`, whose own folders that hold no clone are known (NO_CLONE_IN). `onShut`: told after each look of the folders it could not list, if any. */
  constructor(d: { roots: () => (string | undefined)[]; install?: () => string | undefined; now?: () => number; walk?: typeof gitWalk; readdir?: (dir: string) => Promise<fs.Dirent[]>; onShut?: (shut: string[]) => void; log?: (line: string) => void }) {
    this.d = d;
  }

  private readonly noClone = (dir: string) => holdsNoClone(dir, this.d.install?.());
  private readonly skipCache = (dir: string) => isKnownCachePath(dir, this.d.install?.());

  /** Every repository in the install folder, with why one may be missing. */
  async repos(): Promise<GitWalk> {
    const { dirs, cut, shut, other } = await this.found();
    return { dirs, ...(cut ? { cut } : {}), ...(shut.length ? { shut: [...shut] } : {}), ...(other ? { other } : {}) };
  }

  /** The folder `from` is at `to` now: what the last look said of the clones in it goes with it (w11194). */
  moved(from: string, to: string): void {
    for (const pair of this.said?.pairs ?? []) if (inside(pair[0], from)) pair[0] = path.join(to, path.relative(from, pair[0]));
  }

  /** `gone`: folders that could not be listed and were empty, since the file system let them be removed (machine/shutFolders.ts). No clone was in them. */
  async cleared(gone: readonly string[], before = Infinity): Promise<void> {
    // `before`: when their removal began. A look begun since says itself what is there now.
    if (!gone.length || !this.look || this.look.began > before) return;
    const f = await this.look.found;
    f.shut = f.shut.filter((s) => !gone.includes(s));
    f.cut = cutOf(f.shut, f.other);
    if (this.said) this.said = { pairs: this.said.pairs, ...(f.cut ? { cut: f.cut } : {}) };
  }

  /** Folders the last look could not list can be listed now (machine/shutFolders.ts openShut): only another look tells what is in them. */
  lookAgain(): void {
    this.look = undefined;
  }

  private found() {
    const now = this.d.now ?? Date.now;
    if (!this.look || now() - this.look.at > LOOK_MS) {
      const look = { at: now(), began: Date.now(), found: this.lookNow() };
      this.look = look;
      // Its age counts from its end: a look that took longer than LOOK_MS still serves the items after it.
      void look.found.then(
        (f) => {
          look.at = now();
          if (f.shut.length) this.d.onShut?.([...f.shut]);
        },
        () => (this.look = undefined),
      );
    }
    return this.look.found;
  }

  private async lookNow() {
    const began = Date.now();
    const all = this.d.roots().filter((r): r is string => !!r);
    // By real path: a root that is a link in another root is not walked with it.
    const at = await Promise.all(all.map(async (r) => (await timed(real(r), REPO_MS).catch(() => undefined)) ?? r));
    const roots = all.filter((_, i) => !at.some((x, j) => (key(x) === key(at[i]!) ? j < i : inside(at[i]!, x))));
    const { dirs, cut: missed, shut = [], other: missing, outside, passed } = await (this.d.walk ?? gitWalk)(roots, { links: true, noClone: this.noClone, skip: this.skipCache, readdir: this.d.readdir });
    let other = !roots.length ? 'the install folder is not known' : shut.length ? missing : missed;
    const borrowers: string[] = [];
    const pairs: BorrowedSaid['pairs'] = [];
    await eachOf(dirs, async (r) => {
      try {
        if (Date.now() - began > 2 * WALK_MS) throw new Error('the look ran out of time');
        const from = await lenders(r);
        if (from.length) borrowers.push(r);
        // The outermost only: the facts file that carries them is written every 30 s.
        for (const l of new Set(from)) if (!from.some((o) => key(o) !== key(l) && inside(l, o))) pairs.push([r, l]);
      } catch (e) {
        other ??= `${r} could not be read (${code(e)})`;
      }
    });
    const cut = cutOf(shut, other);
    this.d.log?.(`clean-up: looked for clones that borrow another's objects in ${((Date.now() - began) / 1000).toFixed(0)} s: ${dirs.length} repositories, ${borrowers.length} that borrow${cut ? `; not all could be looked at, so every folder with a repository stays until that is put right: ${cut}` : ''}${outside ? `; ${outside.length} linked folders outside the install folder were looked at one level deep (${outside.slice(0, 5).join(', ')})` : ''}${passed?.length ? `; ${passed.length} folders that cannot be listed were passed over unopened, since only programs that keep no clone there write them (${passed.slice(0, 5).join(', ')})` : ''} (w11049)`);
    this.said = { pairs, ...(cut ? { cut } : {}) };
    return { roots, dirs, borrowers, cut, shut, other };
  }

  /**
   * The walk for clones made since the look. w11194: with `share` one that ended under SHARE_MS ago serves again, for a
   * first answer only: the one that counts is asked after the folder's rename, with a walk of its own (cleanup.ts runCleanup).
   */
  private async freshWalk(roots: string[], share: boolean): Promise<Awaited<ReturnType<typeof gitWalk>>> {
    const now = this.d.now ?? Date.now;
    const k = roots.map(key).join('|');
    if (share && this.fresh?.key === k && now() - this.fresh.at < SHARE_MS) return this.fresh.walk;
    const walk = await gitWalk(roots, { depth: FRESH_DEPTH, ms: FRESH_MS, noClone: this.noClone, skip: this.skipCache, readdir: this.d.readdir });
    this.fresh = walk.cut ? undefined : { at: now(), key: k, walk };
    return walk;
  }
  private fresh?: { at: number; key: string; walk: Awaited<ReturnType<typeof gitWalk>> };

  /**
   * Why the folder `p` must stay: a clone outside it needs commits in it, or it cannot be told whether one does. `was`: where it
   * lay before it moved here. `share`: freshWalk's.
   */
  async of(p: string, was?: string, o: { share?: boolean } = {}): Promise<Borrowed | undefined> {
    try {
      const st = await fs.promises.lstat(p).catch((e) => {
        if (absent(e)) return undefined;
        throw e;
      });
      if (!st?.isDirectory()) return undefined;
      // Most of what goes (build output, caches) holds no repository, so nothing can borrow from it.
      const inGit = p.split(/[\\/]/).some((n) => n === '.git' || n === 'objects');
      const own = inGit ? undefined : await gitWalk([p]);
      if (own && !own.dirs.length && !own.store && !own.cut) return undefined;
      // The look passes these over, but none goes with the folder around it.
      const known = own?.shut?.find(this.noClone);
      if (known) return { by: [], why: `${known} in it could not be read (no right to list it)` };
      const { roots, borrowers, cut } = await this.found();
      const at = [p, (await real(p)) ?? p];
      const inP = (x: string) => at.some((d) => inside(x, d));
      // There is nothing at `was` now, and a clone may name it by a link on the way there.
      const wasAt = was ? [was, await realUp(was)] : [];
      const here = (x: string) => {
        const w = wasAt.find((d) => inside(x, d));
        return w ? path.join(p, path.relative(w, x)) : x;
      };
      const by = await timed(worktrees(own?.dirs ?? [], inP, here), REPO_MS);
      const ask = (repos: string[]) =>
        eachOf(repos, async (b) => {
          if (inP(b) || needsNothing(b) || by.some((x) => key(x) === key(b)) || inP((await real(b)) ?? b)) return;
          // Read again: it may be gone, or repacked, since the look.
          for (const l of await lenders(b)) {
            const r = await real(l);
            const far = wasAt.length ? await realUp(l) : l;
            const old = wasAt.flatMap((d) => [l, far].filter((x) => inside(x, d)).map((x) => path.join(p, path.relative(d, x))))[0];
            // What it borrowed from may be gone from the copy already: keeping the rest does not help it.
            const lent = old !== undefined && (await fs.promises.stat(old).then(() => true, (e) => !absent(e)));
            if (!lent && (r === undefined || !(inP(l) || inP(r)))) continue;
            by.push(b);
            break;
          }
        });
      await ask(borrowers);
      // About to go: a clone made since the look, or made again where another was, is looked for now.
      let missed = cut;
      if (!by.length && !missed) {
        const fresh = await this.freshWalk(roots, !!o.share);
        const asked = new Set(borrowers.map(key));
        await ask(fresh.dirs.filter((d) => !asked.has(key(d))));
        missed = fresh.cut;
      }
      if (by.length) return { by, why: `another clone borrows its git objects and would lose its commits (${by[0]}${by.length > 1 ? `, ${by.length - 1} more` : ''})` };
      if (missed) return { by, why: `it cannot be told whether another clone borrows its git objects: ${missed}` };
      return undefined;
    } catch (e) {
      return { by: [], why: `it cannot be told whether another clone borrows its git objects (${code(e)})` };
    }
  }
}

/** The clones that borrow from it are among the items still to be removed: it is tried again after them. */
export const AFTER_BORROWERS = Symbol('after the clones that borrow from it');

/**
 * `items` one at a time through `each`, a lender after the clones among them that borrow from it, so both go when both may.
 * `each` asks `kept` last, right before the removal: why the item must stay, or AFTER_BORROWERS, when it does nothing and is
 * called again later.
 */
export async function borrowersFirst<T extends { path: string; saidDone?: true }>(items: readonly T[], borrowers: Borrowers | undefined, each: (it: T, kept: () => Promise<string | typeof AFTER_BORROWERS | undefined>) => Promise<void>): Promise<void> {
  let left = [...items];
  let stuck = false;
  while (left.length) {
    const later: T[] = [];
    for (const [i, it] of left.entries())
      await each(it, async () => {
        const b = await borrowers?.of(it.path, undefined, { share: it.saidDone });
        const pending = [...left.slice(i + 1), ...later];
        if (stuck || !b?.by.length || !b.by.every((c) => pending.some((x) => inside(c, x.path)))) return b?.why;
        later.push(it);
        return AFTER_BORROWERS;
      });
    // Each needs another of them: none can go first, so they stay.
    stuck = later.length === left.length;
    left = later;
  }
}
