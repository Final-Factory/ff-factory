import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { GIT_NOT_RUN, GIT_REFUSED, RESCUE_BEGUN, RESCUE_UNFINISHED, norm, unpushedWorkWhy, unsavedCounter } from '../server/cleanup.ts';
import { Borrowers, gitWalk, inside, lenders, needsNothing } from '../server/borrowers.ts';
import { hasCleanSuffix, removeTree, renameAway } from '../server/renameAway.ts';
import type { MoveRescueCheckout } from '../server/moveRescue.ts';
import { clonesIn } from './moveRescue.ts';
import { CLONE_NOTE, type CloneMemo, cloneGit, lastUsed, filterWhy, lookWhy, reason, restoreFiles, structureWhy } from './pausedClones.ts';
import { startCheck } from '../server/startChecks.ts';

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
 */
export type ClosedCloneMode = 'off' | 'warn' | 'on';
export const CLOSED_CLONE_DEFAULT: ClosedCloneMode = 'on';
/** Unused this long, or this long while the disk is low, before it goes. */
export const CLOSED_CLONE_MS = 24 * 3600_000;
export const CLOSED_CLONE_LOW_MS = 6 * 3600_000;
/** A clone unchanged since it was judged is judged again after this long. */
const MEMO_MS = 6 * 3600_000;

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

/** The clones and worktrees among `all` that `dir` cannot go without breaking: they borrow its objects, live in its git folder or fetch from it. */
export async function dependents(dir: string, all: readonly string[]): Promise<string[]> {
  const realOf = (p: string) => fs.promises.realpath(p).catch(() => undefined);
  const dirs = [dir, await realOf(dir)];
  const inDir = async (p: string) => [p, await realOf(p)].some((x) => x && dirs.some((d) => d && inside(x, d)));
  const text = (p: string) => fs.promises.readFile(p, 'utf8');
  const out: string[] = [];
  for (const o of all) {
    if (inside(o, dir) || needsNothing(o)) continue;
    const config = await text(path.join(o, '.git', 'config')).catch((e) => ((e as NodeJS.ErrnoException).code === 'ENOENT' ? text(path.join(o, 'config')).catch(() => '') : ''));
    const urls = [...config.matchAll(/^\s*(?:url|worktree)\s*=\s*"?(?:file:\/\/)?([^"\n]+)/gim)].map((m) => path.resolve(o, m[1]!.trim()));
    const lent = await lenders(o).catch((e) => {
      throw new Error(`whether ${o} lives off it could not be read: ${reason(e)}`);
    });
    for (const p of [...lent, ...urls])
      if (await inDir(p)) {
        out.push(o);
        break;
      }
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
  return [await git('rev-parse', 'HEAD'), await git('symbolic-ref', '-q', 'HEAD').catch(() => ''), await git('for-each-ref'), await stashes(dir), at(path.join(dir, '.git', 'index')), ...files].join('\n');
}

const stashes = (dir: string) => cloneGit(dir, ['stash', 'list', '--format=%H']);

/** Folders a build or a tool makes again, when git ignores the whole of one, and such files. Any other ignored file may be somebody's only copy. */
const REBUILT_DIR = /^(?:target|node_modules|dist|build|builds|Library|obj|__pycache__|\.(?:venv|vs|gradle|turbo|vite|next|parcel-cache|pytest_cache|mypy_cache|ruff_cache))$/;
const REBUILT_FILE = /^(?:\.ds_store|thumbs\.db|desktop\.ini)$|\.(?:pyc|tsbuildinfo|dwo)$/i;

/** The ignored files that no rebuild brings back: they are not pushed (one may be a secret), so they keep the clone. */
async function ignoredWhy(dir: string): Promise<string | undefined> {
  // A folder is named whole ("target/") only when git tracks nothing in it; a file inside a tracked build/ is named itself.
  // An untracked folder that is not ignored but holds only ignored files is named before what it holds: what it holds decides.
  const found = (await cloneGit(dir, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], 5 * 60_000))
    .split('\0')
    .filter((f, i, all) => !(f.endsWith('/') && all[i + 1]?.startsWith(f)))
    .filter((f) => f && f !== CLONE_NOTE && !(f.endsWith('/') ? REBUILT_DIR : REBUILT_FILE).test(path.posix.basename(f)));
  return found.length ? `it holds ignored files, which are not pushed (${found.slice(0, 3).join(', ')}${found.length > 3 ? `, ${found.length - 3} more` : ''})` : undefined;
}

/** Writes a mark in the clone's git folder anew: never through a link somebody put there. */
function writeMark(dir: string, name: string, text = ''): string {
  const p = path.join(dir, '.git', name);
  fs.rmSync(p, { force: true });
  fs.writeFileSync(p, text, { flag: 'wx' });
  return p;
}

const hasLfs = (dir: string) => cloneGit(dir, ['lfs', 'version'], 15_000).then(() => true, () => false);

/** What the rescue would leave behind without saying so: a commit only a tag, a note or another ref holds, ignored files, or LFS files this machine cannot push. */
async function wouldMiss(dir: string, session: string, lfs: (dir: string) => Promise<boolean>): Promise<string | undefined> {
  // The tracking refs of a remote that is a folder, or is no longer in the config, may be the last that hold a commit (w11050).
  const unsaved = await unsavedCounter(dir, 60_000, session);
  // What it pushes: HEAD and the branches, but for what the tracking refs say origin has. Those may be out of date.
  const pushes = ['--not', '--branches', 'HEAD', '--not'];
  const all = await unsaved('HEAD', '--branches');
  const left = all && all - (await unsaved('HEAD', '--branches', '--not', '--remotes=origin', '--not'));
  if (left) return `${left} commit${left === 1 ? '' : 's'} its tracking refs say origin has, and no remote is known to hold now, which the rescue does not push`;
  const tagged = await unsaved('--tags', ...pushes);
  if (tagged) return `${tagged} commit${tagged === 1 ? '' : 's'} only a tag holds, which the rescue does not push`;
  const other = await unsaved('--exclude=refs/stash', '--all', ...pushes);
  if (other) return `${other} commit${other === 1 ? '' : 's'} only a note or a ref of its own holds, which the rescue does not push`;
  const kept = (await ignoredWhy(dir)) ?? (await filterWhy(dir));
  if (kept) return kept;
  if (await cloneGit(dir, ['config', '--get', 'lfs.storage']).catch(() => '')) return 'it keeps its LFS files in another folder';
  const objects = path.join(dir, '.git', 'lfs', 'objects');
  return fs.existsSync(objects) && fs.readdirSync(objects).length && !(await lfs(dir)) ? 'it holds LFS files, and git-lfs does not run here to push them' : undefined;
}

/** Left in a clone's git folder once its work is pushed, right before its delete: a delete cut short is finished by a later pass. */
export const SAVED_MARK = 'ff-work-saved';
/** w11177: in a clone's git folder once GitHub refused its work for good: the hash of the cloneState it refused. */
export const REFUSED_MARK = 'ff-rescue-refused';
const stateHash = (state: string) => createHash('sha256').update(state).digest('hex');
/** Whether GitHub refused for good exactly what the clone holds now. */
async function refusedBefore(dir: string): Promise<boolean> {
  const p = path.join(dir, '.git', REFUSED_MARK);
  if (!fs.lstatSync(p, { throwIfNoEntry: false })?.isFile()) return false;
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
  /** Saves the checkout to rescue branches (moveRescue.ts rescueCheckout with `save`). */
  rescue: (dir: string, session: string) => Promise<MoveRescueCheckout>;
  /** Whether git-lfs runs here: without it the push leaves LFS files out and still succeeds (server/gitHooks/pre-push). */
  lfs?: (dir: string) => Promise<boolean>;
  log: (line: string) => void;
  /** Save and remove; false only says what would go. */
  act: boolean;
  /** w11177: a refusal for good is remembered (the staleOutput setting rescueRefusals); false: pushed again as any other failure. */
  settle?: boolean;
  /** The look for clones that borrow from another, shared with the delete rules (w11049). */
  borrowers?: Borrowers;
  seen?: CloneMemo;
  now?: () => number;
  /** No clone is begun past this time: the next pass goes on. */
  until?: number;
}

/** One pass. Answers the clones removed (or, without `act`, that would be tried). Never throws. */
export async function sweepClosedClones(d: ClosedClonesDeps): Promise<{ dir: string; bytes: number }[]> {
  const done: { dir: string; bytes: number }[] = [];
  const now = d.now ?? Date.now;
  const late = () => d.until !== undefined && now() > d.until;
  const seen: CloneMemo = d.seen ?? new Map();
  for (const dir of seen.keys()) if (!fs.existsSync(path.join(dir, '.git'))) seen.delete(dir);
  const say = (dir: string, line: string) => {
    if (line && seen.get(dir)?.said !== line) d.log(line);
    seen.set(dir, { used: lastUsed(dir), at: now(), said: line });
  };
  const borrowers = d.borrowers ?? new Borrowers({ roots: () => [d.root, ...d.tempRoots] });
  for (const session of await startCheck('sweep', 'workerFolders', d.closed, d.tempRoots, d.root)) {
    if (late()) break;
    if (!d.still(session)) continue;
    for (const dir of await clonesIn(session)) {
      if (late()) break;
      try {
        if (d.act && hasCleanSuffix(dir) && fs.existsSync(path.join(dir, '.git', SAVED_MARK)) && (await startCheck('sweep', 'trulyWithin', dir, d.root)) && !d.guard(dir)) {
          await removeTree(dir);
          continue;
        }
        let used = lastUsed(dir);
        const memo = seen.get(dir);
        if (norm(dir) === norm(session) || hasCleanSuffix(dir) || now() - used < (d.low ? CLOSED_CLONE_LOW_MS : CLOSED_CLONE_MS)) continue;
        if (memo && memo.used === used && now() - memo.at < MEMO_MS) continue;
        // Without such work the closed worker's own rule takes it (installLeftovers.ts closedSession).
        const work = await unpushedWorkWhy(dir, 60_000, 0, session);
        // Nothing is known of what it holds: neither this rescue nor the rule touches it, and the next pass asks again.
        if (work && (work.includes(GIT_NOT_RUN) || work.includes(GIT_REFUSED))) {
          say(dir, `a closed worker's clone ${dir} stays for this pass, and is asked again on the next: ${work}`);
          seen.get(dir)!.used = -1;
          continue;
        }
        if (work && d.act && d.settle !== false && (await refusedBefore(dir))) {
          // Said when it was refused: remembered without a line, here and after each restart.
          seen.set(dir, { used, at: now(), said: seen.get(dir)?.said ?? '' });
          continue;
        }
        const bytes = work ? await d.size(dir) : 0;
        if (!work) {
          say(dir, '');
          continue;
        }
        const what = `a closed worker's clone ${dir} (${(bytes / 1e9).toFixed(2)} GB, ${work})`;
        const stays = (why: string) => say(dir, `${what} stays: ${why}`);
        // Any clone in the install folder may borrow from this one, so all of them are looked for, once a pass.
        const every = await borrowers.repos();
        const inner = await gitWalk([dir]);
        // The stopped-worker rule took its files out (pausedClones.ts): they come back first, so all below sees the whole clone.
        const emptied = fs.existsSync(path.join(dir, CLONE_NOTE));
        const user0 = (await dependents(dir, every.dirs))[0];
        const odd =
          d.guard(dir) ??
          structureWhy(dir) ??
          (inner.dirs.some((c) => norm(c) !== norm(dir)) ? 'another clone is inside it' : inner.cut || every.cut ? `not every folder could be looked at for clones that need it: ${inner.cut ?? every.cut}` : user0 ? `another clone lives off it (${user0})` : undefined) ??
          (emptied ? undefined : await lookWhy(dir)) ??
          (await wouldMiss(dir, session, d.lfs ?? hasLfs));
        if (odd) {
          stays(odd);
          continue;
        }
        if ((await d.isPrivate(dir)) !== true) {
          stays('its origin is not known to be a private GitHub repository, so its work cannot be pushed there');
          continue;
        }
        const busy = await d.user(session);
        if (busy) {
          stays(`a running process names its folder (${busy.slice(0, 160)})`);
          continue;
        }
        if (!d.act) {
          say(dir, `would save to a rescue branch and remove ${what}`);
          done.push({ dir, bytes });
          continue;
        }
        if (!d.still(session)) break;
        if (emptied) {
          await restoreFiles(dir, d.user);
          const other = await lookWhy(dir);
          if (other) {
            stays(other);
            continue;
          }
          used = lastUsed(dir);
        }
        if (lastUsed(dir) !== used) {
          stays('it was used meanwhile');
          continue;
        }
        writeMark(dir, RESCUE_BEGUN);
        used = lastUsed(dir);
        const state = await cloneState(dir);
        const held = (await stashes(dir)).split('\n').filter(Boolean);
        const r = await d.rescue(dir, session);
        // There was work, or it would not be here: a rescue that found none to push did not see it (w11050). But one left unfinished
        // is all that `work` says when a remote has the rest by now, and wouldMiss() found nothing it lacks.
        const unsaved = notSaved(r) ?? (r.rescue || work === RESCUE_UNFINISHED ? undefined : 'the rescue found nothing to push') ?? (held.every((s) => r.others?.some((o) => o.sha === s)) ? undefined : 'not every stash was saved');
        if (unsaved) {
          const forGood = d.settle !== false && !!r.rescue?.refused && (await cloneState(dir)) === state;
          if (forGood) writeMark(dir, REFUSED_MARK, stateHash(state));
          stays(`its work could not be saved: ${unsaved}${forGood ? '; GitHub refuses it for good, so it is not pushed again until what it holds changes' : ''}`);
          continue;
        }
        // The push took a while: whatever was written since is not in it.
        const ignored = await ignoredWhy(dir);
        const linked = !(await startCheck('sweep', 'trulyWithin', dir, d.root));
        const same = !ignored && lastUsed(dir) === used && (await cloneState(dir)) === state;
        const user = await d.user(session);
        const why = user ? `a running process names its folder (${user.slice(0, 160)})` : linked ? 'a link is on its way now' : !same || lastUsed(dir) !== used ? 'it was used while its work was saved' : d.still(session) ? undefined : 'its worker was resumed';
        const lent = why ? undefined : await borrowers.of(dir); // a clone made while the push ran
        if (why || lent) {
          stays(why ?? lent!.why);
          continue;
        }
        const mark = writeMark(dir, SAVED_MARK);
        let refused = '';
        const doomed = await renameAway(dir).catch((e) => ((refused = ` (${reason(e)})`), dir));
        if (doomed === dir) {
          fs.rmSync(mark, { force: true });
          stays(`it could not be renamed${refused}`);
          continue;
        }
        const refs = r.rescue ? [r.rescue.ref, ...(r.rescue.extra ?? []).map((x) => x.ref)].join(', ') : 'its remote, which has all of it';
        d.log(`removing ${what}; its work is on ${refs}`);
        await removeTree(doomed);
        done.push({ dir, bytes });
      } catch (e) {
        d.log(`the closed worker's clone ${dir} could not be judged: ${reason(e)}`);
      }
    }
  }
  return done;
}
