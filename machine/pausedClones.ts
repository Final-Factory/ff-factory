import fs from 'node:fs';
import path from 'node:path';
import { norm, within } from '../server/cleanup.ts';
import { journaled } from '../server/cleanupJournal.ts';
import { gitDirOf, hasCleanSuffix } from '../server/renameAway.ts';
import { gitExecFile, NO_GIT_REWRITES } from '../server/safeGit.ts';
import { startCheck } from '../server/startChecks.ts';
import { clonesIn } from './moveRescue.ts';

/**
 * w10337: the git clones a stopped worker left in its temp folder while its request is still open. Such a folder stays until the
 * request closes (server/resumable.ts), so on m3 (2026-12-24) seven stopped workers held a full FFU checkout each, about 6.7 GB.
 * This rule takes the checked-out files out of such a clone, on every OS, and keeps its git folder whole: about 60% of an FFU
 * clone goes (570 of 950 MB, measured on biscuit), and every commit, branch, stash, staged edit and setting stays where it was.
 *
 * Git itself removes the files (`git sparse-checkout set` with a pattern no file matches): it takes only tracked files that equal
 * its index and leaves every edited, untracked or ignored one. `git sparse-checkout disable` puts them back from the clone's own
 * git folder. The first version removed the clone and fetched it back from GitHub; its review found six ways to lose work, which
 * a kept git folder rules out.
 */
export type PausedClonesMode = 'off' | 'warn' | 'on';
export const PAUSED_CLONES_DEFAULT: PausedClonesMode = 'on';
/** Unused this long, or this long while the disk is low, before its files go. */
export const PAUSED_CLONE_MS = 6 * 3600_000;
export const PAUSED_CLONE_LOW_MS = 3600_000;
/** Less than this is not worth a checkout. */
export const PAUSED_CLONE_MIN_BYTES = 50e6;
export const CLONE_NOTE = 'FF-CLONE-FILES-REMOVED.md';

/** daemon.json `pausedClonesMode`: "on" removes, "warn" only logs, "off" does neither (the way back). Unset is "on". A value it does not know is "warn". */
export function pausedClonesMode(v: unknown): PausedClonesMode {
  if (v === undefined) return PAUSED_CLONES_DEFAULT;
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
}

export function pausedClonesModeLine(v: unknown): string {
  return `clean-up: stopped workers' clone files rule ${pausedClonesMode(v)}${v === undefined ? ' (the default)' : ` (daemon.json pausedClonesMode ${JSON.stringify(v)})`} (w10337)`;
}

/** Files in the git folder that say an operation is under way. */
export const UNDER_WAY = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock'];

export const cloneGit = (dir: string, args: string[], timeout = 60_000, input?: string) =>
  new Promise<string>((resolve, reject) =>
    gitExecFile(['--no-optional-locks', '-C', dir, ...args], { encoding: 'utf8', timeout, windowsHide: true, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, ...NO_GIT_REWRITES }, ...(input === undefined ? {} : { input }) }, (e, out) => (e ? reject(e) : resolve(String(out).trimEnd()))),
  );
const git = cloneGit;
/** What went wrong, in git's own words when it said any (the first line of the error is only the command). */
export const reason = (e: unknown) => {
  const m = String((e as Error)?.message ?? e);
  return (/^(?:fatal|error): .*$/m.exec(m)?.[0] ?? m.split('\n')[0]!).slice(0, 200);
};
const lines = (s: string) => s.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
};

/** Whether a folder, with every link on its way followed, is where its path says it is: inside the root, under the same names. */
export function trulyWithin(dir: string, root: string): boolean {
  const [d, r] = [real(dir), real(root)];
  return !!d && !!r && within(dir, root) && norm(d) === norm(path.join(r, path.relative(root, dir)));
}

/** Whether two paths lead to one folder; a path that cannot be followed stands for itself. */
export const sameFolder = (a: string, b: string) => norm(real(a) ?? a) === norm(real(b) ?? b);

/** When the clone was last used: its git folder's own files and its first level. Reading a clone's state writes none of them. */
export function lastUsed(dir: string): number {
  const g = gitDirOf(dir);
  // Nothing is under a `.git` file that names no worktree's git folder.
  const inGit = !!fs.lstatSync(g, { throwIfNoEntry: false })?.isDirectory();
  const at = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  return Math.max(at(dir), ...(inGit ? ['index', 'HEAD', 'FETCH_HEAD', 'ORIG_HEAD', 'config', path.join('logs', 'HEAD')] : []).map((f) => at(path.join(g, f))), ...fs.readdirSync(dir).map((n) => at(path.join(dir, n))));
}

/** A link in the git folder, or in its `info`, where this rule and closedCloneRescue.ts write: what it leads to is not theirs. */
export function linkWhy(dir: string, g = path.join(dir, '.git')): string | undefined {
  for (const f of [g, path.join(g, 'info')]) {
    const l = fs.existsSync(f) && fs.lstatSync(f).isDirectory() ? fs.readdirSync(f, { withFileTypes: true }).find((e) => e.isSymbolicLink()) : undefined;
    if (l) return `a file or folder in its git folder is a link (${l.name})`;
  }
  return undefined;
}

/**
 * What about the clone's own make-up keeps it, whatever is in it: a linked git folder, worktrees, submodules, an operation under way.
 * `trees` false: its worktrees are judged by the caller (closedCloneRescue.ts lostTreesWhy).
 */
export function structureWhy(dir: string, trees = true): string | undefined {
  const g = path.join(dir, '.git');
  if (!fs.lstatSync(g, { throwIfNoEntry: false })?.isDirectory()) return 'it is a worktree of another clone, or its git folder is a link';
  const link = linkWhy(dir);
  if (link) return link;
  if (trees && fs.existsSync(path.join(g, 'worktrees')) && fs.readdirSync(path.join(g, 'worktrees')).length) return 'it has worktrees of its own';
  if (fs.existsSync(path.join(g, 'modules'))) return 'it has submodules';
  const busy = UNDER_WAY.find((f) => fs.existsSync(path.join(g, f)));
  return busy ? `a git operation is under way in it (${busy})` : undefined;
}

/** What makes git look at other files than the clone's own, or look away from some: undefined when nothing does. */
export async function lookWhy(dir: string): Promise<string | undefined> {
  // core.worktree can name another folder: git would take that one's files.
  const top = await git(dir, ['rev-parse', '--show-toplevel']);
  if (!(await startCheck('sweep', 'sameFolder', top, dir))) return `its git folder belongs to another folder (${top})`;
  // Even its own path: under another name, as closedCloneRescue.ts gives it, git would no longer find its files.
  if (await git(dir, ['config', '--get', 'core.worktree']).catch(() => '')) return 'its git config names a folder for its files (core.worktree)';
  if ((await git(dir, ['config', '--get', 'core.sparseCheckout']).catch(() => '')) === 'true') return 'it has a sparse checkout of its own';
  // Told to look away from a file, git would take an edited one for an unchanged one.
  const hidden = lines(await git(dir, ['ls-files', '-v'])).find((l) => !l.startsWith('H '));
  return hidden ? `git was told to look away from a file, or one is unmerged (${hidden})` : undefined;
}

/** A file as this daemon's git would check it out now. The git fence decodes as UTF-8, so the file is read the same way. */
const checkedOut = (dir: string, file: string) =>
  new Promise<string>((resolve, reject) =>
    gitExecFile(['--no-optional-locks', '-C', dir, 'cat-file', '--filters', `:${file}`], { encoding: 'utf8', timeout: 60_000, windowsHide: true, maxBuffer: 256 * 1024 * 1024, env: { ...process.env, ...NO_GIT_REWRITES } }, (e, out) => (e ? reject(e) : resolve(String(out)))),
  );

/** Each file named with the git filter its attributes give it, those without one left out. */
async function filtersOf(dir: string, files: readonly string[]): Promise<Map<string, string>> {
  // path, "filter", value, each ended by a NUL
  const attrs = files.length ? (await git(dir, ['check-attr', '-z', '--stdin', 'filter'], 5 * 60_000, files.map((f) => `${f}\0`).join(''))).split('\0') : [];
  const filters = new Map<string, string>();
  for (let i = 0; i + 2 < attrs.length; i += 3) if (!/^(?:unspecified|unset)$/.test(attrs[i + 2]!)) filters.set(attrs[i]!, attrs[i + 2]!);
  return filters;
}

/**
 * A filter of its own on any file, tracked or not: one that strips on commit (nbstripout) leaves git with less than the file holds,
 * and git status calls that unchanged. LFS keeps the whole file. Nor does git hold a binary file that its attributes call text (the
 * game's `*.asset eol=lf` over a baked LightingData.asset): each CR LF in it went into git as LF.
 */
export async function filterWhy(dir: string): Promise<string | undefined> {
  const files = (await git(dir, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], 5 * 60_000)).split('\0').filter(Boolean);
  const own = [...(await filtersOf(dir, files))].find(([, f]) => f !== 'lfs');
  if (own) return `a git filter (${own[1]}) stands between its files and git, which may not hold all that is in them (${own[0]})`;
  for (const l of (await git(dir, ['ls-files', '-z', '--eol', '--cached', '--others', '--exclude-standard'], 5 * 60_000)).split('\0')) {
    // "i/-text w/-text attr/text eol=lf<tab>path": binary on disk, and text for sure by its attributes (text=auto leaves binary alone).
    const file = /^i\/\S* +w\/-text +attr\/text(?: [^\t]*)?\t([\s\S]+)$/.exec(l)?.[1];
    if (file && (await fs.promises.readFile(path.join(dir, file))).includes('\r\n')) return `git turns line endings in a binary file, so it does not hold it as it is (${file})`;
  }
  return undefined;
}

/**
 * Why the daemon could not put the files back as they are, from the clone alone. LFS files left as pointers (GIT_LFS_SKIP_SMUDGE,
 * which no clone remembers) would come back whole, and ones whose content is not in the git folder need the network. And the
 * daemon's git may turn line endings another way than the worker's own (core.autocrlf), or be kept from running git-lfs
 * (an `lfs.url`, server/safeGit.ts): the smallest file of each kind is compared, and the smallest LFS file.
 */
export async function otherBackWhy(dir: string): Promise<string | undefined> {
  const own = await filterWhy(dir);
  if (own) return own;
  const lfs = (await git(dir, ['ls-files', '-s', '-z', '--', ':(attr:filter=lfs)'])).split('\0').filter(Boolean).map((l) => ({ blob: l.split(' ')[1]!, file: l.slice(l.indexOf('\t') + 1) }));
  if (lfs.length) {
    // git-lfs leaves the files these name as pointers when it checks out, though their worker may have fetched them by hand.
    const lfsconfig = fs.existsSync(path.join(dir, '.lfsconfig')) ? await git(dir, ['config', '-f', path.join(dir, '.lfsconfig'), '--list']) : '';
    if (/^lfs\.fetch(?:in|ex)clude=./im.test(`${lfsconfig}\n${await git(dir, ['config', '--list'])}`)) return 'its git settings leave some LFS files out (lfs.fetchinclude or lfs.fetchexclude)';
    const oids = [...(await git(dir, ['cat-file', '--batch'], 5 * 60_000, lfs.map((f) => `${f.blob}\n`).join(''))).matchAll(/^oid sha256:([0-9a-f]{64})$/gm)].map((m) => m[1]!);
    if (oids.length !== lfs.length || oids.some((o) => !fs.existsSync(path.join(dir, '.git', 'lfs', 'objects', o.slice(0, 2), o.slice(2, 4), o)))) return 'not all of its LFS files are in its git folder';
    for (const { file } of lfs) {
      const p = path.join(dir, file);
      if (fs.statSync(p).size < 1024 && fs.readFileSync(p, 'latin1').startsWith('version https://git-lfs')) return `its LFS files are not checked out (${file})`;
    }
  }
  const eol = (await git(dir, ['ls-files', '--eol', '-z'], 5 * 60_000)).split('\0').filter(Boolean).map((l) => ({ kind: l.slice(0, l.indexOf('\t')), file: l.slice(l.indexOf('\t') + 1) }));
  const filters = await filtersOf(dir, eol.map((e) => e.file));
  const smallest = new Map<string, { file: string; size: number }>();
  for (const { kind, file } of eol) {
    const filter = filters.get(file);
    const st = fs.lstatSync(path.join(dir, file), { throwIfNoEntry: false });
    // An empty file comes out empty whatever a filter does to others.
    if (!st?.isFile() || !st.size || (!filter && /^i\/(?:-text|none|\s)/.test(kind))) continue;
    const key = filter ? `filter ${filter}` : kind;
    if (st.size < (smallest.get(key)?.size ?? Infinity)) smallest.set(key, { file, size: st.size });
  }
  for (const { file } of smallest.values()) if ((await checkedOut(dir, file)) !== fs.readFileSync(path.join(dir, file), 'utf8')) return `git here would write its files another way, by its line endings or a filter (${file})`;
  return undefined;
}

const sparseFile = (dir: string) => path.join(dir, '.git', 'info', 'sparse-checkout');
const ourList = (dir: string) => fs.readFileSync(sparseFile(dir), 'utf8').trim() === `/${CLONE_NOTE}`;

/** Why its files stay, or undefined. No work can be lost to the removal; a clone in the middle of an edit is left alone all the same. */
export async function judgeClone(dir: string): Promise<string | undefined> {
  try {
    const odd = structureWhy(dir) ?? (await lookWhy(dir));
    if (odd) return odd;
    // A list left from an earlier sparse checkout would make a removal cut short look like the worker's own (putBack).
    if (fs.existsSync(sparseFile(dir)) && !ourList(dir)) return 'it has a sparse checkout list of its own';
    const changes = lines(await git(dir, ['status', '--porcelain', '--untracked-files=normal']));
    return changes.length ? `${changes.length} uncommitted change${changes.length === 1 ? '' : 's'}` : await otherBackWhy(dir);
  } catch (e) {
    return `its git state could not be read (${reason(e)})`;
  }
}

export function cloneNote(dir: string, at: Date): string {
  return `# This clone's checked-out files were removed to free disk space

FF Factory's clean-up took them out on ${at.toISOString()} (w10337), while the clone's worker was stopped. Its git folder is
whole: every commit, branch, stash and setting is there, and so is every file git did not track. Git shows no change, since the
files are left out by a sparse checkout.

FF Factory puts the files back by itself when the worker starts again. To do it by hand, from the clone's own git folder, run in
this folder (${dir.replace(/\\/g, '/')}):

    git sparse-checkout disable && rm -f ${CLONE_NOTE}

If git says that \`.git/index.lock\` exists, the removal was cut short: with no git running in here, delete that file and run the
command again. If git then lists files as deleted, \`git checkout -- .\` brings them back; it also undoes edits made since.
`;
}

/** Takes the unchanged tracked files out of a judged clone; the note first, so a removal cut short has its way back beside it. */
export function removeFiles(dir: string, at = new Date()): Promise<void> {
  const run = takeOut(dir, at);
  removing.set(norm(dir), run);
  return run.finally(() => removing.delete(norm(dir)));
}

/** Removals under way: a worker that starts meanwhile waits for its clone's, then gets the files back. */
const removing = new Map<string, Promise<void>>();

/** The clone's own ignore list, which no commit holds: the note is not its worker's work, so no status or `git add` shows it. */
const excludeFile = (dir: string) => path.join(dir, '.git', 'info', 'exclude');
const readExclude = (dir: string) => (fs.existsSync(excludeFile(dir)) ? fs.readFileSync(excludeFile(dir), 'utf8') : '');

async function takeOut(dir: string, at: Date): Promise<void> {
  const note = path.join(dir, CLONE_NOTE);
  const exclude = readExclude(dir);
  if (!exclude.split('\n').includes(`/${CLONE_NOTE}`)) {
    fs.mkdirSync(path.dirname(excludeFile(dir)), { recursive: true });
    fs.writeFileSync(excludeFile(dir), `${exclude}${exclude && !exclude.endsWith('\n') ? '\n' : ''}/${CLONE_NOTE}\n`);
  }
  fs.writeFileSync(note, cloneNote(dir, at), { flag: 'wx' });
  try {
    await git(dir, ['sparse-checkout', 'set', '--no-cone', `/${CLONE_NOTE}`], 10 * 60_000);
  } catch (e) {
    // Cut short, git may have taken files its index still counts as there.
    const back = await filesBack(dir).then(() => true, () => false);
    if (back) fs.rmSync(note, { force: true });
    throw e;
  }
}

/**
 * Puts the files removeFiles took out back, from the clone's own git folder. A removal cut short (the daemon ended in it) left
 * git's lock and files its index still counts as there: `user` says that no git runs in the clone any more, then the lock goes and
 * the missing files come back too. The clone had no deletion of its own when its files went, and an edited file is never touched.
 */
export function restoreFiles(dir: string, user: (dir: string) => Promise<string | undefined>): Promise<void> {
  const at = norm(dir);
  const run = restoring.get(at) ?? putBack(dir, user).finally(() => restoring.delete(at));
  restoring.set(at, run);
  return run;
}

/** In the clone's git folder from a restore's begin until every file is back: git's own setting is off long before that. */
const backBegun = (dir: string) => path.join(dir, '.git', 'ff-files-back-begun');

/** Every tracked file that is not there comes back; one that is there is never touched. */
async function filesBack(dir: string): Promise<void> {
  fs.rmSync(backBegun(dir), { force: true });
  fs.writeFileSync(backBegun(dir), '', { flag: 'wx' });
  // Its exit code says nothing of files it could not write.
  await git(dir, ['sparse-checkout', 'disable'], 10 * 60_000);
  const gone = await git(dir, ['ls-files', '-d', '-z']);
  if (gone) await git(dir, ['checkout-index', '-z', '--stdin'], 10 * 60_000, gone);
  const still = (await git(dir, ['ls-files', '-d', '-z'])).split('\0').filter(Boolean);
  if (still.length) throw new Error(`${still.length} file${still.length === 1 ? ' is' : 's are'} still missing (${still[0]})`);
  fs.rmSync(backBegun(dir), { force: true });
}

/** Restores under way: a worker's start and a clean-up pass may ask for the same one. */
const restoring = new Map<string, Promise<void>>();

async function putBack(dir: string, user: (dir: string) => Promise<string | undefined>): Promise<void> {
  await removing.get(norm(dir))?.catch(() => {});
  const note = path.join(dir, CLONE_NOTE);
  if (!fs.existsSync(note)) return;
  const link = linkWhy(dir);
  if (link) throw new Error(link);
  const locks = ['index.lock', 'config.lock', 'config.worktree.lock', path.join('info', 'sparse-checkout.lock')].map((f) => path.join(dir, '.git', f)).filter((f) => fs.existsSync(f));
  const cut = locks.length > 0;
  if (cut) {
    const busy = await user(dir);
    if (busy) throw new Error(`git may still run in it (${busy.slice(0, 160)})`);
    for (const l of locks) fs.rmSync(l, { force: true });
  }
  // A git that cannot read the clone must not pass for one that says "nothing to put back": the note is the only sign left.
  await git(dir, ['rev-parse', '--verify', 'HEAD']);
  const on = (await git(dir, ['config', '--default', 'false', '--get', 'core.sparseCheckout'])) === 'true';
  // Its worker may have done it by hand and left the note: then what is missing, or a sparse checkout, is the worker's own doing.
  // A removal ended early has switched the setting on and may not have written its list yet.
  const ours = on && (!fs.existsSync(sparseFile(dir)) || ourList(dir));
  if (ours || cut || fs.existsSync(backBegun(dir))) await filesBack(dir);
  const exclude = readExclude(dir);
  fs.writeFileSync(excludeFile(dir), exclude.split('\n').filter((l) => l !== `/${CLONE_NOTE}`).join('\n'));
  fs.rmSync(note, { force: true });
}

/** Clones whose worker was told once that their files are not back: a pass every few minutes tries again without a word. */
const told = new Set<string>();

export const cloneMissing = (dir: string, why: string) =>
  `FF Factory took the checked-out files of your clone ${dir} away while you were stopped, to free disk space, and could not put them back (${why}). They are not deleted from the repository, though git status looks clean: run \`git sparse-checkout disable && rm -f ${CLONE_NOTE}\` in it, and read ${CLONE_NOTE} there if that fails.`;

/**
 * Every clone in a worker's temp folder gets its files back before the worker starts. Answers how many; never throws. `failed`: to
 * tell the worker itself, since git shows no missing file.
 */
export async function restoreClones(session: string, user: (dir: string) => Promise<string | undefined>, log: (line: string) => void, failed?: (line: string) => void): Promise<number> {
  let n = 0;
  if (!fs.existsSync(session)) return n;
  for (const dir of await clonesIn(session)) {
    if (!removing.has(norm(dir)) && !fs.existsSync(path.join(dir, CLONE_NOTE))) continue;
    try {
      const t = Date.now();
      await restoreFiles(dir, user);
      told.delete(norm(dir));
      log(`put the checked-out files of ${dir} back for its worker, in ${((Date.now() - t) / 1000).toFixed(1)} s`);
      n++;
    } catch (e) {
      log(`the checked-out files of ${dir} could not be put back (${reason(e)}); ${CLONE_NOTE} in it says how`);
      if (!told.has(norm(dir))) failed?.(cloneMissing(dir, reason(e)));
      if (failed) told.add(norm(dir));
    }
  }
  return n;
}

/** A clone judged lately: when it was last used then, when it was judged, and what was said of it. */
export type CloneMemo = Map<string, { used: number; at: number; said: string }>;
const MEMO_MS = 3600_000;

export interface PausedClonesDeps {
  root: string;
  /** The folders holding the workers' ffa-<session> folders. */
  tempRoots: string[];
  /** The temp folders of stopped workers a request still waits for. */
  paused: string[];
  low: boolean;
  /** Whether that folder's worker is still stopped and waited for: asked again right before each removal. */
  still: (session: string) => boolean;
  /** The first running process that names a folder or runs in it; throws when the processes cannot be read. */
  user: (dir: string) => Promise<string | undefined>;
  /** Bytes a folder's delete frees. */
  size: (dir: string) => Promise<number>;
  log: (line: string) => void;
  remove: boolean;
  now?: () => number;
  /** No clone is begun past this time: the next pass goes on. */
  until?: number;
  minBytes?: number;
  /** Kept between passes: a clone unchanged since is judged again only after an hour, and a verdict is logged once. */
  seen?: CloneMemo;
}

/** Those of these folders that hold no `.git` any more. */
export const withoutGit = (dirs: readonly string[]) => dirs.filter((d) => !fs.existsSync(path.join(d, '.git')));

/** The sessions of a list that are a worker's own folder, straight under a temp root in the install folder, with no link on the way. */
export const workerFolders = (sessions: readonly string[], tempRoots: readonly string[], root: string) =>
  sessions.filter((s) => /^ffa-[\w-]+$/i.test(path.basename(s)) && tempRoots.some((t) => norm(path.dirname(s)) === norm(t)) && trulyWithin(s, root) && fs.statSync(s).isDirectory());

/** One pass over the stopped workers' folders. Answers what it removed (or, without `remove`, would remove). Never throws. */
export async function sweepPausedClones(d: PausedClonesDeps): Promise<{ dir: string; bytes: number }[]> {
  const done: { dir: string; bytes: number }[] = [];
  const now = d.now ?? Date.now;
  const late = () => d.until !== undefined && now() > d.until;
  const seen: CloneMemo = d.seen ?? new Map();
  // w10397: a clone's looks run on a thread; they held LothDesktop's daemon for 5.8 s
  for (const dir of await startCheck('sweep', 'withoutGit', [...seen.keys()])) seen.delete(dir);
  const say = async (dir: string, line: string) => {
    if (line && seen.get(dir)?.said !== line) d.log(line);
    seen.set(dir, { used: await startCheck('sweep', 'lastUsed', dir), at: now(), said: line });
  };
  const settle = d.low ? PAUSED_CLONE_LOW_MS : PAUSED_CLONE_MS;
  for (const session of await startCheck('sweep', 'workerFolders', d.paused, d.tempRoots, d.root)) {
    if (late()) break;
    if (!d.still(session)) continue;
    for (const dir of await clonesIn(session)) {
      if (late()) break;
      try {
        // Its note is there until its files are back.
        if (norm(dir) === norm(session) || hasCleanSuffix(dir) || fs.existsSync(path.join(dir, CLONE_NOTE))) continue;
        const used = await startCheck('sweep', 'lastUsed', dir);
        const memo = seen.get(dir);
        if (now() - used < settle || (memo && memo.used === used && now() - memo.at < MEMO_MS)) continue;
        const files = async () => (await d.size(dir)) - (await d.size(path.join(dir, '.git')));
        const bytes = await files();
        if (bytes < (d.minBytes ?? PAUSED_CLONE_MIN_BYTES)) {
          await say(dir, '');
          continue;
        }
        const what = (b: number) => `the checked-out files of a stopped worker's clone ${dir} (${(b / 1e9).toFixed(2)} GB)`;
        const busy = await d.user(session);
        const why = busy ? `a running process uses its worker's folder (${busy.slice(0, 160)})` : await judgeClone(dir);
        if (why) {
          await say(dir, `${what(bytes)} stay: ${why}`);
          continue;
        }
        if (!d.remove) {
          await say(dir, `would remove ${what(bytes)}; its git folder stays`);
          done.push({ dir, bytes });
          continue;
        }
        // Judging took a while: the worker may be back, or someone may have used the clone.
        const user = await d.user(session);
        const linked = !(await startCheck('sweep', 'trulyWithin', dir, d.root));
        const usedNow = await startCheck('sweep', 'lastUsed', dir);
        const change = user ? `a running process uses its worker's folder (${user.slice(0, 160)})` : linked ? 'a link is on its way now' : usedNow !== used ? 'it was used meanwhile' : d.still(session) ? undefined : 'its worker was resumed';
        if (change) {
          await say(dir, `${what(bytes)} stay: ${change}`);
          continue;
        }
        let freed = 0;
        await journaled({ path: dir, bytes, rule: 'paused-clone-files', why: "the unchanged files of a stopped worker's clone; its git folder stays" }, async () => {
          await removeFiles(dir, new Date(now()));
          return (freed = bytes - (await files()));
        });
        d.log(`removed ${what(freed)}; its git folder stays, and ${CLONE_NOTE} in it says how to get them back`);
        done.push({ dir, bytes: freed });
      } catch (e) {
        d.log(`the files of ${dir} could not be judged or removed: ${reason(e)}`);
      }
    }
  }
  return done;
}
