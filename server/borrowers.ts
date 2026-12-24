import fs from 'node:fs';
import path from 'node:path';
import { norm, within } from './cleanup.ts';
import { hasCleanSuffix } from './renameAway.ts';

/**
 * w11049: a clone made with `git clone --shared` or `--reference` keeps no copy of the objects it borrows
 * (.git/objects/info/alternates), and a worktree has no repository of its own. When the folder that lends them goes, every
 * commit of the clone that stays behind is lost, its unpushed ones too. Each delete rule judged the lender alone, so this is
 * asked right before a folder goes (runCleanup, runOwnLeftovers, LightFolders.remove, closedCloneRescue.ts).
 */

const code = (e: unknown) => (e as NodeJS.ErrnoException).code ?? (e as Error).message;
const absent = (e: unknown) => /^(?:ENOENT|ENOTDIR)$/.test(code(e));
/** A file's text, '' when there is none; throws when it cannot be read. */
const read = async (p: string) =>
  fs.promises.readFile(p, 'utf8').catch((e) => {
    if (absent(e) || code(e) === 'EISDIR') return '';
    throw e;
  });
/** The real path; undefined when there is nothing there. */
const real = async (p: string) =>
  fs.promises.realpath(p).catch((e) => {
    if (absent(e)) return undefined;
    throw e;
  });
const BARE = ['HEAD', 'objects', 'refs'];

/** The folders an `objects` folder borrows from, those they borrow from included. */
async function alternates(objects: string, seen = new Set<string>()): Promise<string[]> {
  if (seen.has(norm(objects)) || seen.size > 50) return [];
  seen.add(norm(objects));
  const out: string[] = [];
  for (const raw of (await read(path.join(objects, 'info', 'alternates'))).split(/\r?\n/)) {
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
 * none of them. Throws when one of its files cannot be read.
 */
export async function lenders(repo: string): Promise<string[]> {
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
    }
    out.push(...(await alternates(path.join(d, 'objects'))));
    const config = await read(path.join(d, 'config'));
    if (/^\s*(?:partialclone|promisor|partialclonefilter)\s*=/im.test(config))
      for (const m of config.matchAll(/^\s*url\s*=\s*"?(?:file:\/\/(?=\/))?([^"\n]+)/gim)) {
        const u = m[1]!.trim().replace(/^\/([A-Za-z]:)/, '$1');
        if (!/^(?:[a-z][\w+.-]+:\/\/|[^/\\]{2,}:)/i.test(u)) out.push(path.resolve(repo, u));
      }
  }
  const own = [repo, (await real(repo)) ?? repo];
  return out.filter((p) => !own.some((o) => within(p, o)));
}

export interface GitWalk {
  /** Every folder that holds a .git or is a bare repository, those inside other clones too. */
  dirs: string[];
  /** Why a clone may be missing from `dirs`: the first folder that could not be read, or the limit that ran out. */
  cut?: string;
}

/** Every git repository at or under `tops`, `at` folders read at once. Links are not followed. */
export async function gitWalk(tops: readonly string[], o: { ms?: number; at?: number; now?: () => number } = {}): Promise<GitWalk> {
  const now = o.now ?? Date.now;
  const until = now() + (o.ms ?? WALK_MS);
  const dirs: string[] = [];
  let cut: string | undefined;
  const queue = [...tops];
  const one = async (dir: string) => {
    let names: fs.Dirent[];
    try {
      names = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch (e) {
      // Gone since its parent was listed.
      if (!absent(e)) cut ??= `${dir} could not be read (${code(e)})`;
      return;
    }
    const has = new Set(names.map((n) => n.name));
    const bare = BARE.every((n) => has.has(n));
    if (bare || has.has('.git')) dirs.push(dir);
    for (const n of names) if (n.isDirectory() && n.name !== '.git' && !(bare && (n.name === 'objects' || n.name === 'refs'))) queue.push(path.join(dir, n.name));
  };
  const running = new Set<Promise<void>>();
  while (queue.length || running.size) {
    if (now() > until) {
      cut ??= `the look took over ${Math.round((o.ms ?? WALK_MS) / 60_000)} min`;
      break;
    }
    // Depth first, so the queue stays short.
    while (queue.length && running.size < (o.at ?? 8)) {
      const p: Promise<void> = one(queue.pop()!).finally(() => running.delete(p));
      running.add(p);
    }
    await Promise.race(running);
  }
  await Promise.all(running);
  return { dirs, ...(cut ? { cut } : {}) };
}

const WALK_MS = 10 * 60_000;
/** One look serves a pass's steps; a longer pass looks again, since a clone may have been made meanwhile. */
const LOOK_MS = 10 * 60_000;

/** Claude Code's own copy of a file edit, for its diff view: it holds no work, and goes with its worker's temp folder. */
const EDIT_DIFF = /[\\/]claude-[^\\/]+[\\/]bash-edit-diff[\\/][^\\/]+$/i;
/** Being removed already, itself or a folder it is in. */
const goingAway = (p: string) => {
  for (let d = p; d !== path.dirname(d); d = path.dirname(d)) if (hasCleanSuffix(d) || /^\.trash-agent\d+-\d+$/.test(path.basename(d))) return true;
  return false;
};

export interface Borrowed {
  why: string;
  /** The clones that borrow; none when it could not be told whether there are any. */
  by: string[];
}

/** Who borrows from whom in the install folder, looked up once for all that a pass removes. */
export class Borrowers {
  private look?: { at: number; found: Promise<{ dirs: string[]; borrowers: string[]; cut?: string }> };
  private readonly d: { roots: () => (string | undefined)[]; now?: () => number; walk?: typeof gitWalk; log?: (line: string) => void };
  constructor(d: { roots: () => (string | undefined)[]; now?: () => number; walk?: typeof gitWalk; log?: (line: string) => void }) {
    this.d = d;
  }

  /** Every repository in the install folder, with why one may be missing. */
  async repos(): Promise<GitWalk> {
    const { dirs, cut } = await this.found();
    return { dirs, ...(cut ? { cut } : {}) };
  }

  private found() {
    const now = this.d.now ?? Date.now;
    if (!this.look || now() - this.look.at > LOOK_MS) {
      const look = { at: now(), found: this.lookNow() };
      this.look = look;
      // Its age counts from its end: a look that took longer than LOOK_MS still serves the items after it.
      void look.found.then(
        () => (look.at = now()),
        () => (this.look = undefined),
      );
    }
    return this.look.found;
  }

  private async lookNow() {
    const began = Date.now();
    const all = this.d.roots().filter((r): r is string => !!r);
    const roots = all.filter((r, i) => !all.some((x, j) => (norm(x) === norm(r) ? j < i : within(r, x))));
    const { dirs, cut: missed } = await (this.d.walk ?? gitWalk)(roots);
    let cut = roots.length ? missed : 'the install folder is not known';
    const borrowers: string[] = [];
    for (const r of dirs) {
      try {
        if ((await lenders(r)).length) borrowers.push(r);
      } catch (e) {
        cut ??= `${r} could not be read (${code(e)})`;
      }
    }
    this.d.log?.(`clean-up: looked for clones that borrow another's objects in ${((Date.now() - began) / 1000).toFixed(0)} s: ${dirs.length} repositories, ${borrowers.length} that borrow${cut ? `; not all could be looked at: ${cut}` : ''} (w11049)`);
    return { dirs, borrowers, ...(cut ? { cut } : {}) };
  }

  /** Why the folder `p` must stay: a clone outside it needs commits in it, or it cannot be told whether one does. */
  async of(p: string): Promise<Borrowed | undefined> {
    try {
      const st = await fs.promises.lstat(p).catch((e) => {
        if (absent(e)) return undefined;
        throw e;
      });
      if (!st?.isDirectory()) return undefined;
      // Most of what goes (build output, caches) holds no repository, so nothing can borrow from it.
      const inGit = p.split(/[\\/]/).some((n) => n === '.git' || n === 'objects');
      const own = inGit ? undefined : await gitWalk([p]);
      if (own && !own.dirs.length && !own.cut) return undefined;
      const { borrowers, cut } = await this.found();
      const at = [p, (await real(p)) ?? p];
      const inP = (x: string) => at.some((d) => within(x, d));
      const by: string[] = [];
      for (const b of borrowers) {
        if (inP(b) || goingAway(b) || EDIT_DIFF.test(b)) continue;
        // Read again: it may be gone, or repacked, since the look.
        for (const l of await lenders(b)) {
          const r = await real(l);
          if (r === undefined || !(inP(l) || inP(r))) continue;
          by.push(b);
          break;
        }
      }
      if (by.length) return { by, why: `another clone borrows its git objects and would lose its commits (${by[0]}${by.length > 1 ? `, ${by.length - 1} more` : ''})` };
      if (cut) return { by, why: `it cannot be told whether another clone borrows its git objects: ${cut}` };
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
export async function borrowersFirst<T extends { path: string }>(items: readonly T[], borrowers: Borrowers | undefined, each: (it: T, kept: () => Promise<string | typeof AFTER_BORROWERS | undefined>) => Promise<void>): Promise<void> {
  let left = [...items];
  let stuck = false;
  while (left.length) {
    const later: T[] = [];
    for (const [i, it] of left.entries())
      await each(it, async () => {
        const b = await borrowers?.of(it.path);
        const pending = [...left.slice(i + 1), ...later];
        if (stuck || !b?.by.length || !b.by.every((c) => pending.some((x) => within(c, x.path)))) return b?.why;
        later.push(it);
        return AFTER_BORROWERS;
      });
    // Each needs another of them: none can go first, so they stay.
    stuck = later.length === left.length;
    left = later;
  }
}
