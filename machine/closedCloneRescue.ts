import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GIT_NOT_RUN, GIT_REFUSED, RESCUE_BEGUN, RESCUE_UNFINISHED, localRemotePath, norm, rescueMarkDirs, unpushedWorkWhy, unsavedCounter } from '../server/cleanup.ts';
import { Borrowers, type GitWalk, gitWalk, inside, lenders, needsNothing } from '../server/borrowers.ts';
import { journaled } from '../server/cleanupJournal.ts';
import { SAVED_MARK, gitDirOf, hasCleanSuffix, removeTree, renameAway, withoutCleanSuffix, type Unlock } from '../server/renameAway.ts';
import type { MoveRescueCheckout } from '../server/moveRescue.ts';
import { type GitRun, savedScans } from './lightFolders.ts';
import { clonesIn } from './moveRescue.ts';
import { CLONE_NOTE, UNDER_WAY, cloneGit, lastUsed, filterWhy, linkWhy, lookWhy, reason, restoreFiles, structureWhy } from './pausedClones.ts';
import { startCheck } from '../server/startChecks.ts';
import { CloneLedger, SOON_MS, VERDICT_MS, cloneStamp } from './cloneLedger.ts';

/**
 * w10337: the git clones of workers whose requests all closed, kept with no age limit because a commit or stash in them is on no
 * remote (server/cleanup.ts unpushedWorkWhy). On m3 (2026-12-24) one such FFU checkout held 3.95 GB for twelve edited files and
 * one commit of a pull request long merged. This rule saves that work first, edits, untracked files, and every local branch and
 * stash that origin lacks (a clone where only a tag, a note or another ref holds a commit stays, and so does one with ignored files that are no
 * build output), to `rescue/move/closed-<session>-...` branches on the clone's own private GitHub repository, by the rescue a moved
 * worker gets (moveRescue.ts rescueCheckout), and removes the clone only once the push landed whole. A public repository's clone
 * stays: a push there cannot be taken back. Every OS.
 *
 * w11177: a clone whose push GitHub refuses for good (rescueRefusal.ts) stays, is said once, and is not pushed again until what it
 * holds changes: REFUSED_MARK in its git folder keeps that over a daemon's restart. No file is left out here to get the rest
 * through: the clone goes after the push, and the file with it.
 *
 * w11194: a linked worktree of a clone in the same worker's folder goes the same way, before that clone, which its worktrees keep
 * (biscuit's ffa-c1d2cc02: a merge commit in `ffu`, and edits in its worktree `dt-ffu`). Its branches, stashes and tags are the
 * clone's, and stay with it; its HEAD and its files are what is saved.
 */
export type ClosedCloneMode = 'off' | 'warn' | 'on';
export const CLOSED_CLONE_DEFAULT: ClosedCloneMode = 'on';
/** Unused this long, or this long while the disk is low, before it goes. */
export const CLOSED_CLONE_MS = 24 * 3600_000;
export const CLOSED_CLONE_LOW_MS = 6 * 3600_000;

/** daemon.json `closedCloneRescueMode`: "on" saves and removes, "warn" only logs, "off" does neither (the way back). Unset is "on". A value it does not know is "warn". */
export function closedCloneMode(v: unknown): ClosedCloneMode {
  if (v === undefined) return CLOSED_CLONE_DEFAULT;
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
}

export function closedCloneModeLine(v: unknown): string {
  return `clean-up: closed workers' unpushed clones rule ${closedCloneMode(v)}${v === undefined ? ' (the default)' : ` (daemon.json closedCloneRescueMode ${JSON.stringify(v)})`} (w10337)`;
}

/** Why a rescue does not prove that all of the checkout's work is on GitHub; undefined when it does. */
export function notSaved(r: MoveRescueCheckout): string | undefined {
  if (r.error) return r.error;
  if (r.othersError) return `its other branches could not be read (${r.othersError})`;
  if (r.othersLeftOut) return `${r.othersLeftOut} of its branches and stashes were too many to save`;
  if (r.othersEarlier) return 'some of its branches or stashes were left out';
  if (!r.head) return 'it has no commit';
  if (r.rescue) return r.rescue.pushed ? undefined : `the push failed (${r.rescue.error ?? 'no reason given'})`;
  return r.dirty || r.unpushed || r.others?.length ? 'nothing was saved' : undefined;
}

const realOf = (p: string) => fs.promises.realpath(p).catch(() => undefined);
/** Every folder the repository `o` borrows from, lives in or fetches from, as written and by its real path. */
async function needsOf(o: string): Promise<string[]> {
  const text = (p: string) => fs.promises.readFile(p, 'utf8');
  const config = await text(path.join(o, '.git', 'config')).catch((e) => ((e as NodeJS.ErrnoException).code === 'ENOENT' ? text(path.join(o, 'config')).catch(() => '') : ''));
  const urls = [...config.matchAll(/^\s*(?:url|worktree)\s*=\s*"?([^"\n]+)/gim)].flatMap((m) => {
    const u = m[1]!.trim();
    return [path.resolve(o, u.replace(/^file:\/\//i, '')), localRemotePath(u, o) ?? []].flat();
  });
  const lent = await lenders(o).catch((e) => {
    throw new Error(`whether ${o} lives off it could not be read: ${reason(e)}`);
  });
  const out: string[] = [];
  for (const p of [...lent, ...urls]) out.push(p, (await realOf(p)) ?? p);
  return out;
}

/**
 * The clones and worktrees among `all` that `dir` cannot go without breaking: they borrow its objects, live in its git folder or
 * fetch from it. `known`: what each needs, read once for all the clones a pass judges.
 */
export async function dependents(dir: string, all: readonly string[], known = new Map<string, Promise<string[]>>()): Promise<string[]> {
  const dirs = [dir, (await realOf(dir)) ?? dir];
  const out: string[] = [];
  for (const o of all) {
    if (inside(o, dir) || needsNothing(o)) continue;
    let needs = known.get(o);
    if (!needs) {
      known.set(o, (needs = needsOf(o)));
      needs.catch(() => known.delete(o)); // the next clone asks again
    }
    if ((await needs).some((p) => dirs.some((d) => inside(p, d)))) out.push(o);
  }
  return out;
}

/**
 * What the clone holds, in a form that changes with any edit: refs, stashes, index, and each changed or untracked file's size and
 * times. Read before the push and after it: whatever was written in between is not in the push.
 */
export async function cloneState(dir: string): Promise<string> {
  const at = (p: string) => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    return st ? `${st.size} ${st.mtimeMs} ${st.ctimeMs}` : '-';
  };
  const status = await cloneGit(dir, ['status', '--porcelain', '-z', '--untracked-files=all'], 5 * 60_000);
  const files = status.split('\0').filter(Boolean).flatMap((l) => [`${l} ${at(path.join(dir, l.slice(3)))}`]);
  const git = (...a: string[]) => cloneGit(dir, a);
  // A detached HEAD has no name; any other call that fails keeps the clone.
  return [await git('rev-parse', 'HEAD'), await git('symbolic-ref', '-q', 'HEAD').catch(() => ''), await git('for-each-ref'), await stashes(dir), at(path.join(gitDirOf(dir), 'index')), ...files].join('\n');
}

const stashes = (dir: string) => cloneGit(dir, ['stash', 'list', '--format=%H']);

/** Folders a build or a tool makes again, when git ignores the whole of one, and such files. Any other ignored file may be somebody's only copy. */
const REBUILT_DIR = /^(?:target|node_modules|dist|build|builds|Library|obj|__pycache__|\.(?:venv|vs|gradle|turbo|vite|next|parcel-cache|pytest_cache|mypy_cache|ruff_cache))$/;
const REBUILT_FILE = /^(?:\.ds_store|thumbs\.db|desktop\.ini)$|\.(?:pyc|tsbuildinfo|dwo)$/i;

/** What somebody saved at the top of a build folder (target/bench.csv, build/.env): no build writes such a file there. */
const SAVED_IN_BUILD = /^\.env|\.(?:csv|tsv|zip|7z|sav|save|patch|diff|pem|key)$|^(?!readme|changelog|license).*\.md$/i;

/** The files at the top of the ignored build folder `f` that no build makes. */
async function savedInBuild(dir: string, f: string): Promise<string[]> {
  if (/^(?:node_modules|__pycache__|\.(?!vs))/.test(path.posix.basename(f))) return [];
  const top = await fs.promises.readdir(path.join(dir, f), { withFileTypes: true });
  return top.filter((n) => n.isFile() && SAVED_IN_BUILD.test(n.name)).map((n) => `${f}${n.name}`);
}

/** The files git was told to see no change in (assume-unchanged, skip-worktree) that differ from what it holds: no status names an edit in one. */
async function unseenEditsWhy(dir: string): Promise<string | undefined> {
  const flagged = (await cloneGit(dir, ['ls-files', '-v', '-s', '-z'], 5 * 60_000)).split('\0').flatMap((l) => {
    const m = /^[a-zS] \d+ (\w+) \d\t([^]+)$/.exec(l);
    return m ? [{ sha: m[1]!, f: m[2]! }] : [];
  });
  const edited: string[] = [];
  let asked = 0;
  for (const { sha, f } of flagged) {
    if (await fs.promises.lstat(path.join(dir, f)).then(() => false, (e: NodeJS.ErrnoException) => e.code === 'ENOENT' || e.code === 'ENOTDIR')) continue;
    const same = ++asked <= 200 && (await cloneGit(dir, ['hash-object', '--', f]).catch(() => '')).trim() === sha;
    if (!same) edited.push(f);
  }
  return edited.length ? `git was told to see no change in ${edited.length} of its files that may hold one (${edited.slice(0, 3).join(', ')})` : undefined;
}

/**
 * The files in a clone that a push does not carry and git does not report: ignored ones that no rebuild brings back (one may be a
 * secret), and those it was told to see no change in (w11679). They keep the clone.
 */
export async function ignoredWhy(dir: string): Promise<string | undefined> {
  // A folder is named whole ("target/") only when git tracks nothing in it; a file inside a tracked build/ is named itself.
  // An untracked folder that is not ignored but holds only ignored files is named before what it holds: what it holds decides.
  const listed = (await cloneGit(dir, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], 5 * 60_000))
    .split('\0')
    .filter((f, i, all) => !(f.endsWith('/') && all[i + 1]?.startsWith(f)))
    .filter((f) => f && f !== CLONE_NOTE && !(!f.endsWith('/') && REBUILT_FILE.test(path.posix.basename(f))));
  const built = (f: string) => f.endsWith('/') && REBUILT_DIR.test(path.posix.basename(f));
  const found = (await Promise.all(listed.map((f) => (built(f) ? savedInBuild(dir, f) : [f])))).flat();
  if (!found.length) return unseenEditsWhy(dir);
  return `it holds ignored files, which are not pushed (${found.slice(0, 3).join(', ')}${found.length > 3 ? `, ${found.length - 3} more` : ''})`;
}

/** Writes a mark in the clone's git folder anew: never through a link somebody put there. */
function writeMark(dir: string, name: string, text = ''): string {
  const p = path.join(gitDirOf(dir), name);
  fs.rmSync(p, { force: true });
  fs.writeFileSync(p, text, { flag: 'wx' });
  return p;
}

/** Gives a clone renamed for its delete its own name again, unless something else has it by now. */
async function putBack(doomed: string, dir: string, borrowers: Borrowers): Promise<boolean> {
  if (fs.lstatSync(dir, { throwIfNoEntry: false })) return false;
  if (!(await fs.promises.rename(doomed, dir).then(() => true, () => false))) return false;
  borrowers.moved(doomed, dir);
  const g = gitDirOf(dir);
  // A git that ran in a worktree under its other name may have written that one in its record.
  const back = path.join(g, 'gitdir');
  try {
    if (g !== path.join(dir, '.git') && norm(path.resolve(g, fs.readFileSync(back, 'utf8').trim())) !== norm(path.join(dir, '.git'))) fs.writeFileSync(back, `${path.join(dir, '.git').replace(/\\/g, '/')}\n`);
  } catch {
    // no record any more: linkedTo keeps it
  }
  fs.rmSync(path.join(g, SAVED_MARK), { force: true });
  return true;
}

/** The repository a linked worktree belongs to: its own record there, the git folder all its worktrees share, and the clone around that. */
interface LinkedTo {
  admin: string;
  common: string;
  main: string;
}

/**
 * w11194: what the worktree at `dir` is linked to, why it stays, or undefined when it is a clone of its own. Only one whose
 * repository is a clone in the same closed worker's folder, each naming the other, is this rule's: any other may be somebody
 * else's. In doubt it stays, and its clone with it.
 */
async function linkedTo(dir: string, session: string): Promise<LinkedTo | string | undefined> {
  const dot = path.join(dir, '.git');
  if (!fs.lstatSync(dot, { throwIfNoEntry: false })?.isFile()) return undefined;
  const admin = gitDirOf(dir);
  if (admin === dot) return 'its .git file names no worktree of a clone';
  const common = path.dirname(path.dirname(admin));
  const main = path.dirname(common);
  const st = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
  if (!st(common)?.isDirectory() || !st(admin)?.isDirectory()) return `the git folder it belongs to is not there (${admin})`;
  if (!inside(main, session) || norm(main) === norm(session) || !(await startCheck('sweep', 'trulyWithin', main, session)) || !(await startCheck('sweep', 'trulyWithin', admin, session))) return `it is a worktree of a repository that is not in its worker's folder (${main})`;
  const text = (f: string) => fs.readFileSync(path.join(admin, f), 'utf8').trim();
  if (norm(path.resolve(admin, text('commondir'))) !== norm(common)) return `its record names another repository (${text('commondir')})`;
  if (norm(path.resolve(admin, text('gitdir'))) !== norm(dot)) return `its record names another folder (${text('gitdir')})`;
  const link = linkWhy(main) ?? linkWhy(dir, admin);
  if (link) return link;
  if (st(path.join(common, 'modules'))) return 'it has submodules';
  return recordWhy(admin) ?? { admin, common, main };
}

/** What in a worktree's own record the rescue would not save, or forbids to touch it. */
function recordWhy(admin: string): string | undefined {
  const st = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
  if (st(path.join(admin, 'locked'))) return 'it is a locked worktree';
  if (st(path.join(admin, 'modules'))) return 'it has submodules';
  const busy = UNDER_WAY.find((f) => st(path.join(admin, f)));
  if (busy) return `a git operation is under way in it (${busy})`;
  // refs/bisect, refs/worktree and refs/rewritten are a worktree's own, and may be all that holds a commit.
  const refs = path.join(admin, 'refs');
  if (st(refs) && fs.readdirSync(refs, { recursive: true, withFileTypes: true }).some((e) => !e.isDirectory())) return 'it has refs of its own, which the rescue does not push';
  return undefined;
}

/**
 * w11194: why the worktrees the clone at `dir` has on record keep it, or undefined when it has none, or only records of ones whose
 * folder is gone from this worker's folder and which hold nothing themselves (biscuit's `dt-strike`: deleted with no `git worktree
 * prune`). A commit of theirs on no remote is wouldMiss()'s to find: git counts their HEADs as the clone's refs. In doubt it stays.
 */
async function lostTreesWhy(dir: string, session: string): Promise<string | undefined> {
  const common = path.join(dir, '.git');
  const st = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false });
  const all = path.join(common, 'worktrees');
  if (!st(all)) return undefined;
  for (const name of fs.readdirSync(all)) {
    const admin = path.join(all, name);
    const its = (why: string) => `the record of its worktree ${name} keeps it: ${why}`;
    try {
      const text = (f: string) => fs.readFileSync(path.join(admin, f), 'utf8').trim();
      if (!st(admin)?.isDirectory() || norm(path.resolve(admin, text('commondir'))) !== norm(common)) return its('it is no record of this clone');
      const dot = path.resolve(admin, text('gitdir'));
      const at = path.dirname(dot);
      if (path.basename(dot) !== '.git' || !inside(at, session) || norm(at) === norm(session)) return its(`its folder is not in this worker's folder (${at})`);
      // Gone, and not only out of reach: what is left of its path is plain folders of the worker's, down from the worker's own.
      let up = at;
      let next = up;
      while (!st(up)) up = path.dirname((next = up));
      if (norm(up) === norm(at)) return 'it has worktrees of its own';
      // On Windows a junction whose target is missing is not there to lstat, and only the listing shows it (w7023).
      const listed = (p: string) => fs.readdirSync(path.dirname(p)).some((n) => n.toLowerCase() === path.basename(p).toLowerCase());
      if (!inside(up, session) || !st(up)!.isDirectory() || listed(next) || !(await startCheck('sweep', 'trulyWithin', up, session))) return its(`whether its folder is gone cannot be told (${at})`);
      const why = linkWhy(dir, admin) ?? recordWhy(admin);
      if (why) return its(why);
      if (st(path.join(admin, 'index')) && (await cloneGit(dir, ['--git-dir', admin, 'diff-index', '--cached', '--name-only', '--ignore-submodules', 'HEAD', '--']))) return its('it holds staged changes');
    } catch (e) {
      return its(`it could not be read: ${reason(e)}`);
    }
  }
  return undefined;
}

/** Another folder that names the same record: a plain copy of the worktree, which would be no checkout any more once that is gone. */
const copyOf = (dir: string, to: LinkedTo, dirs: readonly string[]) => {
  const copy = dirs.find((c) => norm(c) !== norm(dir) && norm(gitDirOf(c)) === norm(to.admin));
  return copy && `${copy} is a copy of it and uses the same record in its clone`;
};

/** Takes the worktree renamed to `doomed` out of its clone: first its record, whole or not at all, then the file that names it. What is left is plain files. */
async function unlink(doomed: string, to: LinkedTo): Promise<void> {
  const out = path.join(to.common, `ff-worktree-gone-${path.basename(to.admin)}`);
  await fs.promises.rm(out, { recursive: true, force: true });
  await fs.promises.rename(to.admin, out);
  try {
    await fs.promises.rm(path.join(doomed, '.git'), { force: true });
  } catch (e) {
    await fs.promises.rename(out, to.admin);
    throw e;
  }
  await fs.promises.rm(out, { recursive: true, force: true }).catch(() => {}); // it goes with the clone
}

/** Renamed for its delete, but the daemon stopped before that began: somebody may have worked in it under that name since. */
const cutShort = (dir: string) => hasCleanSuffix(dir) && fs.existsSync(path.join(gitDirOf(dir), SAVED_MARK));

/** Gives such a clone its own name again. Answers what stopped it: a clone made from it under the name it has now would lose its objects. */
async function undoRename(doomed: string, borrowers: Borrowers): Promise<string | undefined> {
  const lent = await borrowers.of(doomed);
  if (lent?.by.length) return lent.why;
  return (await putBack(doomed, withoutCleanSuffix(doomed), borrowers)) ? undefined : 'it could not be given its own name back';
}

/** The clones a pass of this daemon renamed and has not settled yet, each under its own name. */
const settling = new Map<string, Promise<void>>();

/** Gives the clones in a worker's folder `temp` their names back when a pass stopped in the middle of their delete. */
export async function putBackClones(temp: string, borrowers: Borrowers, log: (line: string) => void): Promise<void> {
  // A pass is at one now: it puts the clone back itself, or has begun its delete. Listed after that, or one it has just renamed would be missed.
  for (const [dir, settled] of settling) if (inside(dir, norm(temp))) await settled;
  for (const dir of await clonesIn(temp)) {
    if (!cutShort(dir)) continue;
    await settling.get(norm(withoutCleanSuffix(dir)));
    if (!cutShort(dir)) continue;
    const why = await undoRename(dir, borrowers);
    log(`${dir}, renamed for its delete, ${why ? `keeps that name: ${why}` : 'has its own name again'}`);
  }
}

const hasLfs = (dir: string) => cloneGit(dir, ['lfs', 'version'], 15_000).then(() => true, () => false);

/** w11496: said when GitHub could not be asked about every pull request a scan downloaded; the clone is then judged again sooner. */
const SCANS_UNSURE = 'not every pull request that was downloaded could be checked';

/** The rev-list arguments for what the rescue pushes of a clone: HEAD and the branches. */
const PUSHES = ['--not', '--branches', 'HEAD', '--not'];

/**
 * Why a ref that is no branch, tag or stash keeps the clone `dir`, or undefined. The pull requests that ffu's row number scan
 * downloaded do not, by the rule the agent folders have (w11496, lightFolders.ts savedScans): they kept each clone with any work beside them.
 */
async function loneRefsWhy(dir: string, unsaved: (...revs: string[]) => Promise<number>, ask?: GitRun): Promise<string | undefined> {
  const count = (...saved: string[]) => unsaved('--exclude=refs/stash', '--all', ...saved.map((sha) => `^${sha}`), ...PUSHES);
  let other = await count();
  if (!other) return undefined;
  const scans = await savedScans(dir, ask);
  if (scans.saved.length) other = await count(...scans.saved);
  return other ? `${other} commit${other === 1 ? '' : 's'} only a note or a ref of its own holds, which the rescue does not push${scans.why ? ` (${SCANS_UNSURE}: ${scans.why})` : ''}` : undefined;
}

/** What the rescue would leave behind without saying so: a commit only a tag, a note or another ref holds, ignored files, or LFS files this machine cannot push. */
async function wouldMiss(dir: string, session: string, lfs: (dir: string) => Promise<boolean>, tree?: LinkedTo, ask?: GitRun): Promise<string | undefined> {
  // The tracking refs of a remote that is a folder, or is no longer in the config, may be the last that hold a commit (w11050).
  const unsaved = await unsavedCounter(dir, 60_000, session);
  // What it pushes: HEAD and the branches, but for what the tracking refs say origin has. Those may be out of date.
  // Of a worktree, HEAD: the clone it belongs to keeps the branches and every other ref.
  const own = tree ? ['HEAD'] : ['HEAD', '--branches'];
  const all = await unsaved(...own);
  const left = all && all - (await unsaved(...own, '--not', '--remotes=origin', '--not'));
  if (left) return `${left} commit${left === 1 ? '' : 's'} its tracking refs say origin has, and no remote is known to hold now, which the rescue does not push`;
  const tagged = tree ? 0 : await unsaved('--tags', ...PUSHES);
  if (tagged) return `${tagged} commit${tagged === 1 ? '' : 's'} only a tag holds, which the rescue does not push`;
  const other = tree ? undefined : await loneRefsWhy(dir, unsaved, ask);
  if (other) return other;
  // w11424: moveRescue pushes HEAD, branches and stashes only, never refs/replace/*; keep the clone if it holds any replace ref.
  const replaces = (await cloneGit(dir, ['for-each-ref', '--format=%(refname)', 'refs/replace'])).split(/\r?\n/).filter(Boolean);
  if (replaces.length) return `it holds ${replaces.length} replace ref${replaces.length === 1 ? '' : 's'} (${replaces.slice(0, 3).join(', ')}), which the rescue does not push`;
  const kept = (await ignoredWhy(dir)) ?? (await filterWhy(dir));
  if (kept) return kept;
  // What is staged and then changed or gone in the folder is in the index alone: the rescue saves the files as they are.
  const names = async (...a: string[]) => (await cloneGit(dir, ['diff', '--name-only', '--no-renames', '--ignore-submodules', ...a])).split('\n').filter(Boolean);
  const staged = new Set(await names('--cached'));
  const only = staged.size ? (await names()).find((f) => staged.has(f)) : undefined;
  if (only) return `a staged version of a file differs from the file (${only}), and the rescue does not push it`;
  if (await cloneGit(dir, ['config', '--get', 'lfs.storage']).catch(() => '')) return 'it keeps its LFS files in another folder';
  const objects = path.join(tree?.common ?? path.join(dir, '.git'), 'lfs', 'objects');
  return fs.existsSync(objects) && fs.readdirSync(objects).length && !(await lfs(dir)) ? 'it holds LFS files, and git-lfs does not run here to push them' : undefined;
}

/**
 * w11194: the push puts commits on the remote that another clone or worktree of the worker may stand on too. They were all that kept
 * its uncommitted edits from the closed workers' own rule, so each with work gets the mark first, in its own git folder: a worktree's
 * record or a separate git folder may be outside the worker's folder, but never outside the install folder. Answers which could not have it:
 * one whose git folder goes with `dir` (a worktree renamed by hand), is behind a link or cannot be read, or is another folder's.
 */
async function markOthers(dir: string, session: string, dirs: readonly string[], root: string): Promise<string | undefined> {
  for (const c of new Set(dirs)) {
    if (norm(c) === norm(dir) || !inside(c, session)) continue;
    // A bare repository has no edits to lose.
    if (!fs.lstatSync(path.join(c, '.git'), { throwIfNoEntry: false })) continue;
    const marks = rescueMarkDirs(c);
    const g = marks[0]!;
    const real = (await realOf(g)) ?? g;
    const goes = inside(g, dir) || inside(real, (await realOf(dir)) ?? dir);
    if (!goes && marks.some((m) => fs.existsSync(path.join(m, RESCUE_BEGUN)))) continue;
    // Nothing kept it before the push, so the push takes nothing from it.
    if (!(await unpushedWorkWhy(c, 60_000, 0, session))) continue;
    if (goes || !fs.lstatSync(g, { throwIfNoEntry: false })?.isDirectory() || !(await startCheck('sweep', 'trulyWithin', g, root))) return c;
    // A plain copy of a live worker's worktree names that one's record.
    if (!inside(real, (await realOf(session)) ?? session) && !(await namesBack(g, c))) return c;
    fs.writeFileSync(path.join(g, RESCUE_BEGUN), '', { flag: 'wx' });
  }
  return undefined;
}

/** Whether the worktree record `g` is the one of the checkout at `c`. */
async function namesBack(g: string, c: string): Promise<boolean> {
  const to = await fs.promises.readFile(path.join(g, 'gitdir'), 'utf8').catch(() => '');
  if (!to.trim()) return false;
  const named = path.dirname(path.resolve(g, to.trim()));
  return norm((await realOf(named)) ?? named) === norm((await realOf(c)) ?? c);
}

/** w11177: in a clone's git folder once GitHub refused its work for good: the hash of the cloneState it refused. */
export const REFUSED_MARK = 'ff-rescue-refused';
const stateHash = (state: string) => createHash('sha256').update(state).digest('hex');
/** Whether GitHub refused for good exactly what the clone holds now. */
async function refusedBefore(dir: string): Promise<boolean> {
  const p = path.join(gitDirOf(dir), REFUSED_MARK);
  // Under a `.git` file lstat throws ENOTDIR outside Windows, whatever throwIfNoEntry says.
  if (!fs.existsSync(p) || !fs.lstatSync(p).isFile()) return false;
  return fs.readFileSync(p, 'utf8') === stateHash(await cloneState(dir));
}

export interface ClosedClonesDeps {
  root: string;
  tempRoots: string[];
  /** The temp folders of workers whose requests all closed. */
  closed: string[];
  low: boolean;
  /** Whether that folder's worker is still closed: asked again right before the push and the delete. */
  still: (session: string) => boolean;
  /** The first running process that names a folder; throws when the processes cannot be read. */
  user: (dir: string) => Promise<string | undefined>;
  /** Why the clean-up may never delete a folder (cleanup.ts neverDelete), or undefined. */
  guard: (dir: string) => string | undefined;
  /** Bytes the folder's delete frees. */
  size: (dir: string) => Promise<number>;
  /** Whether its origin is a private GitHub repository; undefined when it cannot be told. */
  isPrivate: (dir: string) => Promise<boolean | undefined>;
  /** Saves the checkout to rescue branches (moveRescue.ts rescueCheckout with `save`). `commonDir`: the git folder a linked worktree belongs to. */
  rescue: (dir: string, session: string, commonDir?: string) => Promise<MoveRescueCheckout>;
  /** Whether git-lfs runs here: without it the push leaves LFS files out and still succeeds (server/gitHooks/pre-push). */
  lfs?: (dir: string) => Promise<boolean>;
  /** How git and GitHub are asked about the pull requests a scan downloaded (lightFolders.ts); absent: as the agent folders' check asks. */
  ask?: GitRun;
  log: (line: string) => void;
  /** Save and remove; false only says what would go. */
  act: boolean;
  /** w11177: a refusal for good is remembered (the staleOutput setting rescueRefusals); false: pushed again as any other failure. */
  settle?: boolean;
  /** The look for clones that borrow from another, shared with the delete rules (w11049). */
  borrowers?: Borrowers;
  /** What was said of each clone, and when each had its turn (w11194). */
  ledger?: CloneLedger;
  /** Removes the empty ones of folders that cannot be listed, and answers those (shutFolders.ts). */
  clearShut?: (dirs: readonly string[]) => Promise<string[]>;
  /** Windows: opens the locked folders of what is being deleted (shutFolders.ts unlockDoomed). */
  unlock?: Unlock;
  /** Told what the pass did, when there was any clone. */
  passed?: (p: ClosedClonesPass) => void;
  now?: () => number;
  /** No clone but the pass's first is begun past this time: the next pass goes on. */
  until?: number;
}

export interface ClosedClonesPass {
  /** The closed workers' clones found, and of these: used too lately to be judged, and unchanged since a verdict that still counts. */
  clones: number;
  young: number;
  unchanged: number;
  judged: number;
  removed: number;
  /** Due, but left for the next pass. */
  waiting: number;
  /** Why none could be removed: folders that could not be looked at for clones that need these. */
  held?: string;
  /** Why the ones judged so far stay, most frequent first, by what was last said of each; the ones used too lately are not in it. */
  why?: [string, number][];
  /** Of these, the ones nothing was ever said of. */
  unknown?: number;
  ms: number;
}

/** What was said of a clone, without what is its own: its name, sizes, numbers and other folders. For counting. */
export function whyInShort(said: string): string {
  if (!said) return "nothing in it is on no remote, so the closed workers' own rule decides";
  if (said.includes(' stays for this pass, and is asked again on the next: ')) return 'git could not be asked';
  const at = said.indexOf(' stays: ');
  if (at < 0) return 'it would be saved and removed';
  const why = said.slice(at + ' stays: '.length);
  if (why.includes(' has work too, and could not be marked to stay')) return 'another one with work could not be marked to stay';
  return why.replace(/(?: \(|: |; ).*$/s, '').replace(/\d+/g, 'N').slice(0, 160);
}
/** Reasons named in the pass's line; the rest are counted together. */
const WHY_MAX = 12;
const whyLine = ({ why = [], unknown = 0 }: ClosedClonesPass) => {
  const rest = why.slice(WHY_MAX).reduce((n, [, k]) => n + k, 0);
  const all = [...why.slice(0, WHY_MAX).map(([w, k]) => `${k}: ${w}`), ...(rest ? [`${rest}: other reasons`] : []), ...(unknown ? [`${unknown}: not judged yet`] : [])];
  return all.length ? `; why they stay: ${all.join('; ')}` : '';
};

/**
 * What is said of a clone, and how long it counts. `by`: the clone it rests on. `held`: only a folder that could not be looked at
 * keeps it, so it is judged again once all can be. `again`: it rests on what may be over any moment, so the next pass asks again.
 * `soon`: it may be over in a while, or never.
 */
interface Said {
  by?: string;
  held?: boolean;
  again?: boolean;
  soon?: boolean;
}
type Say = (said: string, o?: Said) => void;
/** What the clone's verdict is kept against. `again`: this step changed the clone itself; `held`: nothing else had, before that. */
interface Stamp {
  holds: () => Promise<boolean>;
  again: (held: boolean) => Promise<void>;
}

/** A pass in words, for the log. */
export const passLine = (p: ClosedClonesPass) =>
  `closed workers' unpushed clones: ${p.clones} found, ${p.judged} judged, ${p.removed} removed, ${p.unchanged} unchanged since they were judged, ${p.young} used too lately, ${p.waiting} left for the next pass, in ${(p.ms / 60_000).toFixed(1)} min${p.held ? `; none is removed while not every folder can be looked at for clones that need them: ${p.held}` : ''}${whyLine(p)}`;

/**
 * One pass. Answers the clones removed (or, without `act`, that would be tried). Never throws. The clone whose last turn is longest
 * ago goes first, and each pass judges at least one, so with N clones due every one has its turn within N passes, however often the
 * daemon starts again (w11194).
 */
export async function sweepClosedClones(d: ClosedClonesDeps): Promise<{ dir: string; bytes: number }[]> {
  const done: { dir: string; bytes: number }[] = [];
  const now = d.now ?? Date.now;
  const late = () => d.until !== undefined && now() > d.until;
  const began = now();
  const ledger = d.ledger ?? new CloneLedger();
  await ledger.prune();
  const how = d.act ? 'on' : 'warn';
  const borrowers = d.borrowers ?? new Borrowers({ roots: () => [d.root, ...d.tempRoots], install: () => d.root });
  const p: ClosedClonesPass = { clones: 0, young: 0, unchanged: 0, judged: 0, removed: 0, waiting: 0, ms: 0 };
  const due: { dir: string; session: string; since: number }[] = [];
  /** Unchanged since they were judged, but only a folder that could not be looked at kept them. */
  const heldBack: typeof due = [];
  /** All found that were not used too lately, for the reasons they stay. */
  const old = new Set<string>();
  const young = (used: number) => now() - used < (d.low ? CLOSED_CLONE_LOW_MS : CLOSED_CLONE_MS);
  for (const session of await startCheck('sweep', 'workerFolders', d.closed, d.tempRoots, d.root)) {
    if (!d.still(session)) continue;
    for (const dir of await clonesIn(session)) {
      try {
        if (d.act && cutShort(dir)) {
          if (d.guard(dir) || !(await startCheck('sweep', 'trulyWithin', dir, d.root))) continue;
          // Nothing is deleted on its mark: the next passes judge it from the start, as one that just had its turn.
          const why = await undoRename(dir, borrowers);
          d.log(`the closed worker's clone ${dir}, renamed for a delete that was cut short, ${why ? `stays: ${why}` : 'has its own name again and is judged anew'}`);
          if (!why) ledger.begin(withoutCleanSuffix(dir), now());
          continue;
        }
        if (norm(dir) === norm(session)) continue;
        if (hasCleanSuffix(dir)) {
          d.log(`the closed worker's clone ${dir}, what is left of a delete the daemon stopped in, is not judged here: the closed workers' own rule keeps or removes it`);
          continue;
        }
        p.clones++;
        const used = lastUsed(dir);
        const item = { dir, session, since: ledger.turn(dir, now()) ?? used };
        if (!young(used)) old.add(dir);
        if (young(used)) p.young++;
        else if (!(await ledger.fresh(dir, now(), how))) due.push(item);
        else if (ledger.held(dir)) heldBack.push(item);
        else p.unchanged++;
      } catch (e) {
        d.log(`the closed worker's clone ${dir} could not be judged: ${reason(e)}`);
      }
    }
  }
  if (due.length || heldBack.length) {
    // Any clone in the install folder may borrow from one of these, so all of them are looked for, once a pass. While one may be
    // missing none of these can go; each is judged all the same, so that what else keeps it is known.
    let every = await borrowers.repos().catch((e): GitWalk => ({ dirs: [], cut: reason(e) }));
    if (every.shut && d.act && d.clearShut) {
      const before = Date.now();
      await borrowers.cleared(await d.clearShut(every.shut).catch((e) => (d.log(`folders that cannot be listed could not be judged: ${reason(e)}`), [])), before).catch(() => {});
      every = await borrowers.repos().catch((e): GitWalk => ({ dirs: [], cut: reason(e) }));
    }
    if (every.cut) {
      p.held = every.cut;
      p.unchanged += heldBack.length;
    } else due.push(...heldBack);
    due.sort((a, b) => a.since - b.since || (a.dir < b.dir ? -1 : 1));
    p.waiting = due.length;
    const needs = new Map<string, Promise<string[]>>();
    for (const { dir, session } of due) {
      if (p.judged && late()) break;
      p.waiting--;
      // The ones before it took a while: it may be in use again.
      let used: number;
      try {
        used = lastUsed(dir);
      } catch (e) {
        d.log(`the closed worker's clone ${dir} could not be judged: ${reason(e)}`);
        continue;
      }
      if (young(used)) {
        old.delete(dir);
        p.young++;
        continue;
      }
      p.judged++;
      ledger.begin(dir, now());
      let verdict: ({ said: string } & Said) | undefined;
      const say: Say = (said, o = {}) => {
        if (said && ledger.said(dir) !== said) d.log(said);
        verdict = { said, ...o };
      };
      try {
        let was = await cloneStamp(dir);
        // This step's own marks change the clone too: they alone must not make it look changed, or a refused push is tried each pass.
        const stamp: Stamp = {
          holds: async () => was !== undefined && (await cloneStamp(dir)) === was,
          again: async (held) => void (was = held ? await cloneStamp(dir) : undefined),
        };
        await judge(dir, session, used, every, needs, say, stamp);
        if (verdict) await ledger.keep(dir, verdict.said, verdict.again ? undefined : was, verdict.soon ? now() - VERDICT_MS + SOON_MS : now(), how, verdict);
      } catch (e) {
        d.log(`the closed worker's clone ${dir} could not be judged: ${reason(e)}`);
      }
    }
    ledger.save();
  }
  p.removed = d.act ? done.length : 0;
  if (d.act) for (const { dir } of done) old.delete(dir);
  const why = new Map<string, number>();
  for (const dir of old) {
    const said = ledger.said(dir);
    if (said === undefined) p.unknown = (p.unknown ?? 0) + 1;
    else why.set(whyInShort(said), (why.get(whyInShort(said)) ?? 0) + 1);
  }
  p.why = [...why].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  p.ms = now() - began;
  if (p.clones) d.passed?.(p);
  return done;

  /** `used`: when it was last used, read when its age was checked; any use since keeps it. */
  async function judge(dir: string, session: string, used: number, every: GitWalk, needs: Map<string, Promise<string[]>>, say: Say, stamp: Stamp): Promise<void> {
    if (!d.still(session)) return;
    // Without such work the closed worker's own rule takes it (installLeftovers.ts closedSession).
    const linked0 = await linkedTo(dir, session).catch((e) => `what it is a worktree of could not be read: ${reason(e)}`);
    const tree = typeof linked0 === 'object' ? linked0 : undefined;
    // A worktree with nothing to save still keeps its clone from being saved: it goes first. If neither has any, that rule takes both.
    const own = await unpushedWorkWhy(dir, 60_000, 0, session);
    const work = own ?? (tree && (await unpushedWorkWhy(tree.main, 60_000, 0, session)) ? `a worktree of the clone ${tree.main}, which has work to save` : undefined);
    // Nothing is known of what it holds: neither this rescue nor the rule touches it, and the next pass asks again.
    if (work && (work.includes(GIT_NOT_RUN) || work.includes(GIT_REFUSED))) {
      say(`a closed worker's clone ${dir} stays for this pass, and is asked again on the next: ${work}`, { again: true });
      return;
    }
    if (work && d.act && d.settle !== false && (await refusedBefore(dir))) {
      // Said when it was refused: remembered without a line, here and after each restart.
      say(ledger.said(dir) ?? '');
      return;
    }
    const bytes = work ? await d.size(dir) : 0;
    if (!work) {
      say('');
      return;
    }
    const what = `a closed worker's clone ${dir} (${(bytes / 1e9).toFixed(2)} GB, ${work})`;
    const stays = (why: string, o?: Parameters<Say>[1]) => say(`${what} stays: ${why}`, o);
    const unseen = (cut: string) => stays(`not every folder could be looked at for clones that need it: ${cut}`, { held: true });
    const inner = await gitWalk([dir]);
    // The stopped-worker rule took its files out (pausedClones.ts): they come back first, so all below sees the whole clone.
    const emptied = fs.existsSync(path.join(dir, CLONE_NOTE));
    // One found by what was read once for the pass is read again: it may have gone since, and this clone need not wait for it.
    let unread: string | undefined;
    const user0 = await dependents(dir, every.dirs, needs).then((u) => (u.length ? dependents(dir, u) : u)).then((u) => u[0], (e) => ((unread = reason(e)), undefined));
    const odd =
      d.guard(dir) ??
      (typeof linked0 === 'string' ? linked0 : tree ? copyOf(dir, tree, every.dirs) : (structureWhy(dir, false) ?? (await lostTreesWhy(dir, session)))) ??
      (inner.dirs.some((c) => norm(c) !== norm(dir)) ? 'another clone is inside it' : user0 ? `another clone lives off it (${user0})` : undefined) ??
      (emptied ? undefined : await lookWhy(dir)) ??
      (await wouldMiss(dir, session, d.lfs ?? hasLfs, tree, d.ask));
    if (odd) {
      stays(odd, { by: user0, soon: odd.includes(SCANS_UNSURE) });
      return;
    }
    const hidden = await d.isPrivate(dir);
    if (hidden !== true) {
      stays('its origin is not known to be a private GitHub repository, so its work cannot be pushed there', { soon: hidden === undefined });
      return;
    }
    const busy = await d.user(session);
    if (busy) {
      stays(`a running process names its folder (${busy.slice(0, 160)})`, { again: true });
      return;
    }
    const cut = inner.cut ?? every.cut ?? unread;
    if (cut) {
      unseen(cut);
      return;
    }
    if (!d.act) {
      say(`would save to a rescue branch and remove ${what}`);
      done.push({ dir, bytes });
      return;
    }
    if (!d.still(session)) return;
    // Read again: what each clone needs was read once for the pass, and the look may be old by now.
    const live = await borrowers.repos();
    if (live.cut) {
      unseen(live.cut);
      return;
    }
    const user1 = (await dependents(dir, live.dirs))[0];
    if (user1) {
      stays(`another clone lives off it (${user1})`, { by: user1 });
      return;
    }
    if (emptied) {
      await restoreFiles(dir, d.user);
      const other = await lookWhy(dir);
      if (other) {
        stays(other);
        return;
      }
      used = lastUsed(dir);
    }
    const unmarked = await markOthers(dir, session, [...live.dirs, ...(await clonesIn(session))], d.root);
    if (unmarked) {
      stays(`${unmarked} has work too, and could not be marked to stay`, { by: unmarked });
      return;
    }
    const unchanged0 = await stamp.holds();
    if (lastUsed(dir) !== used) {
      stays('it was used meanwhile');
      return;
    }
    // The push may put the last of its clone's commits on the remote, and uncommitted edits alone keep no clone: the mark does.
    if (tree) writeMark(tree.main, RESCUE_BEGUN);
    writeMark(dir, RESCUE_BEGUN);
    await stamp.again(unchanged0);
    used = lastUsed(dir);
    const state = await cloneState(dir);
    const held = tree ? [] : (await stashes(dir)).split('\n').filter(Boolean); // the clone's, which stays
    const r = await d.rescue(dir, session, tree?.common);
    // There was work, or it would not be here: a rescue that found none to push did not see it (w11050). But one left unfinished
    // is all that `work` says when a remote has the rest by now, and wouldMiss() found nothing it lacks.
    const unsaved = notSaved(r) ?? (r.rescue || !own || own === RESCUE_UNFINISHED ? undefined : 'the rescue found nothing to push') ?? (held.every((s) => r.others?.some((o) => o.sha === s)) ? undefined : 'not every stash was saved');
    if (unsaved) {
      const forGood = d.settle !== false && !!r.rescue?.refused && (await cloneState(dir)) === state;
      if (forGood) {
        const unchanged = await stamp.holds();
        writeMark(dir, REFUSED_MARK, stateHash(state));
        await stamp.again(unchanged);
      }
      stays(`its work could not be saved: ${unsaved}${forGood ? '; GitHub refuses it for good, so it is not pushed again until what it holds changes' : ''}`);
      return;
    }
    // A clone made while the push ran. This may look through the whole install folder, so it comes before the checks below.
    const lent = await borrowers.of(dir);
    if (lent) {
      stays(lent.why, lent.by.length ? { by: lent.by[0] } : { held: true });
      return;
    }
    // The push and the look took a while: whatever was written since is not in it.
    const unchanged1 = await stamp.holds();
    const ignored = await ignoredWhy(dir);
    // A pull request that proved a commit saved may have moved since (w11496).
    const lone = tree ? undefined : await loneRefsWhy(dir, await unsavedCounter(dir, 60_000, session), d.ask);
    if (lone) {
      stays(lone, { again: true });
      return;
    }
    const linked = !(await startCheck('sweep', 'trulyWithin', dir, d.root));
    // Locked, copied or linked elsewhere since the first look.
    const tree1 = tree && (await linkedTo(dir, session).catch(reason));
    const relinked = !tree ? await lostTreesWhy(dir, session) : (typeof tree1 === 'string' ? tree1 : tree1?.admin !== tree.admin ? 'it is linked elsewhere now' : copyOf(dir, tree, [...(await borrowers.repos()).dirs, ...(await clonesIn(session))]));
    const same = !ignored && lastUsed(dir) === used && (await cloneState(dir)) === state;
    const user = await d.user(session);
    const why = user ? `a running process names its folder (${user.slice(0, 160)})` : linked ? 'a link is on its way now' : relinked ? relinked : !same || lastUsed(dir) !== used ? 'it was used while its work was saved' : d.still(session) ? undefined : 'its worker was resumed';
    if (why) {
      stays(why, { again: true });
      return;
    }
    let settled = () => {};
    settling.set(norm(dir), new Promise<void>((go) => (settled = go)));
    try {
      writeMark(dir, SAVED_MARK); // nothing between the checks above and the rename
      let refused = '';
      const doomed = await renameAway(dir).catch((e) => ((refused = ` (${reason(e)})`), dir));
      if (doomed === dir) {
        fs.rmSync(path.join(gitDirOf(dir), SAVED_MARK), { force: true });
        await stamp.again(unchanged1);
        stays(`it could not be renamed${refused}`);
        return;
      }
      borrowers.moved(dir, doomed);
      // A clone made from it since the look above wrote nothing here. Under its new name none can be made any more, so this answer holds.
      const late = await borrowers.of(doomed, dir);
      // An edit deep in the clone while the processes were listed shows only here: its state is read last.
      // One git at a time: one still running in the clone would refuse the rename back.
      const edited = late ? undefined : await ignoredWhy(doomed).then(async (w) => w ?? ((await cloneState(doomed)) === state ? undefined : 'it was used while its work was saved')).catch(reason);
      let back = late?.why ?? edited ?? (d.still(session) ? undefined : 'its worker was resumed');
      if (!back && tree) back = await unlink(doomed, tree).then(() => undefined, (e) => `its record in its clone could not be removed (${reason(e)})`);
      if (back) {
        // One that cannot be put back now is by the next pass, or when its worker starts: nothing deletes it on its mark.
        stays((await putBack(doomed, dir, borrowers)) ? back : `${back}; it could not be given its own name back yet: ${doomed}`, { again: true });
        return;
      }
      const refs = r.rescue ? [r.rescue.ref, ...(r.rescue.extra ?? []).map((x) => x.ref)].join(', ') : 'its remote, which has all of it';
      d.log(`removing ${what}; its work is on ${refs}`);
      // Gone before the first file is: half a clone, should the daemon stop now, is never given its name back.
      if (!tree) fs.rmSync(path.join(doomed, '.git', SAVED_MARK), { force: true });
      await journaled({ path: dir, bytes, rule: 'closed-clone', why: `a closed worker's clone; its work is on ${refs}` }, () => removeTree(doomed, process.platform, d.unlock));
      done.push({ dir, bytes });
    } finally {
      settling.delete(norm(dir));
      settled();
    }
  }
}
