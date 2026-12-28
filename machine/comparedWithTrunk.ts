/**
 * What comparing a commit's changes with a default branch found (`addsNothing`, machine/lightFolders.ts), kept between checks
 * (w11527). Each comparison downloads files, so a check of a folder with hundreds of commits spent its 5 minutes on those that
 * the check before had already compared.
 *
 * An answer is kept for what it was worked out from, not for a commit or a branch: the commit, the one commit where it left the
 * default branch, its commits that branch lacks, and what the branch holds at each path the commit changed. All of these are
 * read anew at every check, from the default branch the remote lists at that moment, so a branch that moved on elsewhere keeps
 * its answers, and one that took a change back, was forced to other commits or is gone has none: the commit is compared again.
 */
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import type { GitRun } from './lightFolders.ts';
import { perProject } from '../server/projectRun.ts';

const REMEMBERED = 5000;
/** The first word of every line: another one after a change to the comparison makes every older answer void. */
const RULE = 'c1';
/** A change that reached the trunk under another name leaves the paths as they were, so "not in it" is worked out again after this long. */
export const UNSAVED_MS = 7 * 24 * 60 * 60_000;

/** `<commit> <digest of the inputs>` to the answer and when it was found, the longest unused first. */
const answers = new Map<string, { inTrunk: boolean; at: number }>();
/** The commits an answer was ever kept for. */
const commits = new Set<string>();
/** Each project's own file, in its own daemon's folder. What is remembered is all's: it is a fact about the commit, whoever asked. */
const kept = perProject<string>();
let keeping: Promise<void> = Promise.resolve();
/** Resolves once every answer so far is in the file, or could not be written. */
export const comparedKept = (): Promise<void> => keeping;

const add = (key: string, inTrunk: boolean, at: number): void => {
  answers.delete(key);
  answers.set(key, { inTrunk, at });
  commits.add(key.split(' ')[0]!);
  for (const k of answers.keys()) {
    if (answers.size <= REMEMBERED) break;
    answers.delete(k);
  }
};
const line = (key: string, inTrunk: boolean, at: number): string => `${RULE} ${key} ${inTrunk ? 'in' : 'out'} ${at}`;

export function rememberCompared(sha: string, digest: string, inTrunk: boolean, now = Date.now()): void {
  const key = `${sha} ${digest}`;
  add(key, inTrunk, now);
  const file = kept.now;
  if (!file) return;
  // Starts with a line end too, so a line that a crash cut off spoils no other.
  keeping = keeping.then(() => fs.promises.appendFile(file, `\n${line(key, inTrunk, now)}\n`)).catch(() => undefined);
}

/** The answer kept for the commit with these inputs, or undefined when it is to be compared. */
export function comparedBefore(sha: string, digest: string, now = Date.now()): boolean | undefined {
  const key = `${sha} ${digest}`;
  const a = answers.get(key);
  if (!a || (!a.inTrunk && Math.abs(now - a.at) > UNSAVED_MS)) return undefined;
  answers.delete(key);
  answers.set(key, a);
  return a.inTrunk;
}

/** Whether the commit was compared before, whatever its inputs were then. */
export const comparedEver = (sha: string): boolean => commits.has(sha);

/** Forgets all, and which file it was kept in. */
export const forgetCompared = (): void => {
  answers.clear();
  commits.clear();
  kept.now = undefined;
};

/** Reads what an earlier daemon kept in `file`, which belongs in the daemon's own folder (closed to fenced workers), and keeps the rest there from now on. */
export function keepComparedIn(file: string): void {
  kept.now = file;
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return;
  }
  const all = text.split('\n').filter(Boolean);
  for (const l of all) {
    const m = /^(\S+) ([0-9a-f]{40,64} [0-9a-f]{64}) (in|out) (\d{1,15})$/.exec(l);
    if (m?.[1] === RULE) add(m[2]!, m[3] === 'in', Number(m[4]));
  }
  if (all.length <= REMEMBERED) return;
  try {
    fs.writeFileSync(file, [...answers].map(([k, a]) => line(k, a.inTrunk, a.at)).join('\n') + '\n');
  } catch {
    // It stays long until a later start.
  }
}

/** `mayBeIn`: "its changes are in the trunk" may be kept for these inputs too. */
export interface Inputs {
  digest: string;
  mayBeIn: boolean;
}
export type InputsOf = (sha: string, trunk: string) => Promise<Inputs | undefined>;

/**
 * Tells what the comparison of a commit of `repo` with a trunk is worked out from; undefined when git cannot tell from what is
 * here, or when the answer could rest on more than that. For the length of one check: each trunk's files are listed once.
 */
export function inputsIn(repo: string, git: GitRun): InputsOf {
  const local = { GIT_NO_LAZY_FETCH: '1' };
  // Quoted alike by both, so that a path that is not UTF-8 is never taken for another.
  const quoted = ['-c', 'core.quotePath=true'];
  const files = new Map<string, Promise<Map<string, string> | undefined>>();
  const filesOf = (trunk: string): Promise<Map<string, string> | undefined> => {
    const read = async () => {
      const r = await git(repo, [...quoted, 'ls-tree', '-r', '--full-tree', trunk]);
      if (r.code !== 0) return undefined;
      const at = new Map<string, string>();
      for (const l of r.stdout.split('\n')) {
        const tab = l.indexOf('\t');
        if (tab > 0) at.set(l.slice(tab + 1), l.slice(0, tab));
      }
      return at;
    };
    const was = files.get(trunk) ?? read();
    files.set(trunk, was);
    return was;
  };
  return async (sha, trunk) => {
    const base = await git(repo, ['merge-base', '--all', trunk, sha], local);
    // With several, git merges them first, and what that gives is not looked at here.
    if (base.code !== 0 || !/^[0-9a-f]{40,64}$/.test(base.stdout.trim())) return undefined;
    const own = await git(repo, ['rev-list', sha, '--not', trunk], local);
    if (own.code !== 0) return undefined;
    const changed = await git(repo, [...quoted, 'diff-tree', '-r', '--no-renames', '--no-abbrev', '--ignore-submodules=dirty', base.stdout.trim(), sha], local);
    if (changed.code !== 0) return undefined;
    const at = await filesOf(trunk);
    if (!at) return undefined;
    const hash = createHash('sha256').update([sha, base.stdout.trim(), own.stdout.trim()].join('\n'));
    let mayBeIn = true;
    for (const l of changed.stdout.split('\n')) {
      if (!l) continue;
      const m = /^:\d+ \d+ [0-9a-f]+ [0-9a-f]+ ([A-Z])\d*\t(.+)$/.exec(l);
      if (!m) return undefined;
      const there = at.get(m[2]!);
      // The trunk has the change under another name, one that is not among these paths and could change unseen.
      if (m[1] !== 'D' && there === undefined) mayBeIn = false;
      hash.update(`\n${m[2]}\t${there ?? 'none'}`);
    }
    return { digest: hash.digest('hex'), mayBeIn };
  };
}
