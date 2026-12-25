/**
 * What a light folder's check found when it compared a commit's changes with a default branch (w11527). Each comparison downloads
 * files, about a second of it, so a clone with hundreds of branches its remote no longer lists ran out of its 5 minutes at every
 * check, and began again from the start at the next one.
 *
 * A default branch moves many times an hour and may take a change back, so an answer about an earlier commit of it, `was`, is no
 * answer about the one listed now. It is taken over only when git shows that the comparison would have the same input again:
 * - `was` is part of the branch as listed now, so nothing was forced back;
 * - the commit leaves both at the same merge base, or the same several (git merges those into one, from them alone);
 * - no file that differs between the commit and any of those bases differs between the two.
 * Whatever git cannot say, and any other case, is compared anew. A commit whose file the default branch has under another name is
 * not remembered as saved: a later change to that other name would not be seen. That a commit is not saved may be out of date only
 * where the default branch took its work in under another name since; the folder then stays, as in any doubt.
 */
import fs from 'node:fs';
import type { GitRun } from './lightFolders.ts';

const REMEMBERED = 2000;
const MAX_BASES = 8;
/** By commit: the default branch's commit it was last compared with, and whether its changes were in that. Oldest first. */
const compared = new Map<string, { trunk: string; saved: boolean }>();
let kept: string | undefined;
/** The appends to `kept`, one after the other, off the event loop (w11127, as in onGithub.ts). */
let keeping: Promise<void> = Promise.resolve();
/** Resolves once all remembered so far is in the file, or could not be written. */
export const comparedKept = (): Promise<void> => keeping;

const add = (sha: string, trunk: string, saved: boolean): void => {
  compared.delete(sha);
  compared.set(sha, { trunk, saved });
  if (compared.size > REMEMBERED) compared.delete(compared.keys().next().value!);
};
const line = (sha: string, x: { trunk: string; saved: boolean }): string => `${sha} ${x.trunk} ${x.saved ? 'saved' : 'unsaved'}`;
const remember = (sha: string, trunk: string, saved: boolean): void => {
  add(sha, trunk, saved);
  const file = kept;
  if (!file) return;
  // Starts with a line end too, so a line that a crash cut off spoils no other.
  keeping = keeping.then(() => fs.promises.appendFile(file, `\n${line(sha, { trunk, saved })}\n`)).catch(() => undefined);
};

/** Forgets all, and which file it was kept in. */
export const forgetCompared = (): void => {
  compared.clear();
  kept = undefined;
};

/** Reads what an earlier daemon remembered in `file`, which belongs in the daemon's own folder (closed to fenced workers), and keeps the rest there from now on. */
export function keepComparedIn(file: string): void {
  kept = file;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const all = text.split('\n').filter(Boolean);
  for (const l of all) {
    const m = /^([0-9a-f]{40}) ([0-9a-f]{40}) (saved|unsaved)$/.exec(l);
    if (m) add(m[1]!, m[2]!, m[3] === 'saved');
  }
  if (all.length <= REMEMBERED) return;
  try {
    fs.writeFileSync(file, [...compared].map(([sha, x]) => `${line(sha, x)}\n`).join(''));
  } catch {
    // It stays long until a later start.
  }
}

/** One check's use of what is remembered, for one clone. */
export interface Compared {
  /** Whether `sha`'s changes are in `trunk`, from an earlier comparison, or undefined when they must be compared. */
  known: (sha: string, trunk: string) => Promise<boolean | undefined>;
  /** Keeps what a comparison of `sha`, which leaves `trunk` at `bases`, found. Only for one git finished. */
  found: (sha: string, trunk: string, bases: string[], saved: boolean) => Promise<void>;
  /** Something new was kept, so the next check gets further. */
  further: boolean;
}

export function comparedIn(repo: string, git: GitRun): Compared {
  const here = { GIT_NO_LAZY_FETCH: '1' };
  /** The files two commits differ in, or undefined when git could not say. As lightFolders.ts keptAllItChanged compares them. */
  const files = async (from: string, to: string, ...more: string[]): Promise<string[] | undefined> => {
    const r = await git(repo, ['diff', '--ignore-submodules=dirty', '--name-only', '--no-renames', '-z', ...more, from, to]);
    return r.code === 0 ? r.stdout.split('\0').filter(Boolean) : undefined;
  };
  const basesOf = async (trunk: string, sha: string): Promise<string[]> => {
    const r = await git(repo, ['merge-base', '--all', trunk, sha], here);
    return r.code === 0 ? r.stdout.split(/\s+/).filter(Boolean).sort() : [];
  };
  /** The files that differ between `sha` and any of `bases`, or undefined when that is not known or takes too many looks. */
  const changedBy = async (sha: string, bases: string[]): Promise<Set<string> | undefined> => {
    if (!bases.length || bases.length > MAX_BASES || ![sha, ...bases].every((x) => /^[0-9a-f]{40}$/.test(x))) return undefined;
    const all = new Set<string>();
    for (const b of bases) {
      const names = await files(b, sha);
      if (!names) return undefined;
      for (const f of names) all.add(f);
    }
    return all;
  };
  /** By `was now`: read once for all the commits last compared with the same one. */
  const moves = new Map<string, Promise<Set<string> | undefined>>();
  const moved = (was: string, now: string): Promise<Set<string> | undefined> => {
    const key = `${was} ${now}`;
    const read = async (): Promise<Set<string> | undefined> => {
      if ((await git(repo, ['merge-base', '--is-ancestor', was, now], here)).code !== 0) return undefined;
      const names = await files(was, now);
      return names && new Set(names);
    };
    const at = moves.get(key) ?? read();
    moves.set(key, at);
    return at;
  };
  const it: Compared = {
    further: false,
    async known(sha, trunk) {
      const x = compared.get(sha);
      if (!x) return undefined;
      if (x.trunk === trunk) return x.saved;
      const since = await moved(x.trunk, trunk);
      if (!since) return undefined;
      const bases = await basesOf(trunk, sha);
      if (bases.join() !== (await basesOf(x.trunk, sha)).join()) return undefined;
      const own = await changedBy(sha, bases);
      if (!own || [...own].some((f) => since.has(f))) return undefined;
      remember(sha, trunk, x.saved);
      return x.saved;
    },
    async found(sha, trunk, bases, saved) {
      if (![sha, trunk].every((x) => /^[0-9a-f]{40}$/.test(x))) return;
      if (saved) {
        const own = await changedBy(sha, bases);
        const lacks = own && (await files(trunk, sha, '--diff-filter=A'));
        if (!own || !lacks || lacks.some((f) => own.has(f))) return;
      }
      remember(sha, trunk, saved);
      it.further = true;
    },
  };
  return it;
}
