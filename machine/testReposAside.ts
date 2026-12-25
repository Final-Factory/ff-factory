import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { norm } from '../server/cleanup.ts';
import { Borrowers, inside, lenders, needsNothing, realUp } from '../server/borrowers.ts';
import { hasCleanSuffix, removeTree, renameAway, withoutCleanSuffix } from '../server/renameAway.ts';
import { NEVER_SEGMENT } from '../server/installLeftovers.ts';
import { gitExecFile } from '../server/safeGit.ts';
import { startCheck } from '../server/startChecks.ts';
import { clonesIn } from './moveRescue.ts';
import { reason } from './pausedClones.ts';

/**
 * w11265: the throwaway repositories a worker's own tests made with `git init`, left in its temp folder. They have no remote, so
 * their commits are "on no remote" and the closed worker's rule (server/installLeftovers.ts closedSession) kept them for good: some
 * 50 of `probe2-214802/1/super` in one folder on BEAST, about 28 KB each.
 *
 * No remote and a test's name on the commits prove nothing alone: w10991 met a prototype made under a test identity that was a
 * worker's only copy. So two things guard real work:
 *  1. What it holds is read whole and must be trivial: every object git stores in it (any branch, stash, reflog or lost commit, its
 *     submodules too) is by a test identity and tiny, and every checked-out file is one of those objects. An edit or a new file that
 *     git does not have keeps the repository. A prototype has a file longer than BLOB_MAX.
 *  2. It is not deleted: it is renamed, whole, to `<root>/backups/closed-test-repos/<session>/<n>/repo`, and goes after
 *     ASIDE_KEEP_MS, if nobody changed it. The way back is one move: `moved.json` beside it says where it was.
 *
 * A rename rather than a git bundle: a bundle leaves out the reflog, lost commits, edits and new files, and would have to be proven
 * whole. Whatever cannot be read, is locked, is in use, or answers late stays where it is. Every OS.
 */
export type TestReposMode = 'off' | 'warn' | 'on';
export const TEST_REPOS_DEFAULT: TestReposMode = 'on';
/** Untouched this long before it is moved. */
export const TEST_REPO_IDLE_MS = 24 * 3600_000;
/** Kept this long after the move. */
export const ASIDE_KEEP_MS = 30 * 24 * 3600_000;
/** All that is set aside together; past it a repository stays where it is, and nothing goes early. */
export const ASIDE_MAX_BYTES = 200 * 1024 * 1024;
/** Longest file content, and longest commit or tag, of a throwaway repository, in bytes. */
export const BLOB_MAX = 256;
const COMMIT_MAX = 600;
const OBJECTS_MAX = 300;
const COMMITS_MAX = 50;
/** All file contents of its whole history together: small notes under a test identity are more than this. */
export const BLOBS_MAX = 4096;
/** Files and folders on disk in one repository, and their bytes: a fresh `git init` has some 20 files, 25 KB of sample hooks. */
const ENTRIES_MAX = 2000;
const DISK_MAX = 2 * 1024 * 1024;
/** What git may answer about one repository: past it, git is stopped and the repository stays. */
const ANSWER_MAX = 512 * 1024;
/** git processes one pass may start: one per git folder, a submodule's too. The rest waits for the next pass. */
export const GIT_CALLS_PER_PASS = 100;
/** A repository git failed on is asked about again after this long, so that it takes no other's turn. */
export const FAILED_MS = 24 * 3600_000;
/** One that something around it keeps (another clone needs it, a protected name beside it): the look for such clones walks the whole install. */
export const NEEDED_MS = 6 * 3600_000;
/** The next look at what stays: the same moment for all of them, so those found at different hours share one walk of the install. */
const nextLook = (now: number) => (Math.floor(now / NEEDED_MS) + 1) * NEEDED_MS;
/** Git folders in one repository: always less than a pass may ask, so none waits for ever. */
const GIT_FOLDERS_MAX = 20;

/**
 * Test identities whose address can reach nobody: a reserved domain, or a domain of one letter with no dot (`t <t@x>`). And the three
 * our own tests use at GitHub's, whole, as in server/cleanup.ts TEST_WHO: a worker's own commits carry a person's.
 */
const TEST_ONLY = /^(?:[^<>]{0,40}<[^<>@\s]{1,20}@(?:[a-z]|(?:[\w-]+\.)*example\.(?:com|org|net)|(?:[\w-]+\.)*(?:invalid|example|test))>|t <t@users\.noreply\.github\.com>|CI <1\+ci@users\.noreply\.github\.com>|E2E <e2e@users\.noreply\.github\.com>)$/i;

/** daemon.json `testReposAsideMode`: "on" (unset) moves them aside, "warn" (or a value it does not know) only logs, "off" does neither. */
export function testReposMode(v: unknown): TestReposMode {
  if (v === undefined) return TEST_REPOS_DEFAULT;
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
}

export function testReposModeLine(v: unknown): string {
  return `clean-up: closed workers' throwaway test repositories rule ${testReposMode(v)}${v === undefined ? ' (the default)' : ` (daemon.json testReposAsideMode ${JSON.stringify(v)})`} (w11265)`;
}

export const asideRoot = (root: string) => path.join(root, 'backups', 'closed-test-repos');
const NOTE = 'moved.json';
const REPO = 'repo';

/**
 * Whether a folder that holds a test repository and its worktrees side by side is moved whole, or only named in the log. One rename, so
 * the way back is one move as well. On since the log of three passes on BEAST named six such folders, all a test's (w11400).
 */
export const GROUPS_DEFAULT = true;

/** Every object of one git folder, byte for byte (latin1). */
export type ReadObjects = (gitDir: string) => Promise<string>;
export const readObjects: ReadObjects = (gitDir) =>
  new Promise((resolve, reject) =>
    gitExecFile(['--no-optional-locks', '-C', gitDir, '--git-dir=.', 'cat-file', '--batch-all-objects', '--batch'], { encoding: 'latin1', timeout: 15_000, windowsHide: true, maxBuffer: ANSWER_MAX }, (e, out) => (e ? reject(e) : resolve(out))),
  );

interface Found {
  dir: string;
  session: string;
  bytes: number;
  state: string;
  /** It holds a repository and its worktrees, and is no repository itself. */
  group: boolean;
}

interface Look {
  /** Changes when any file or folder in it is written, added or removed; with `content`, made of the bytes alone. */
  state: string;
  newest: number;
  bytes: number;
  gitDirs: string[];
  files: string[];
}

/**
 * What git itself writes in a git folder, by the path in it, with the most bytes each may have. Anything else was put there by hand or
 * is a part git lost track of (a pack with no index: `cat-file` does not even mention its objects), and keeps the repository.
 */
const GIT_OWN: [RegExp, number][] = [
  [/^(?:HEAD|ORIG_HEAD|FETCH_HEAD|AUTO_MERGE|gc\.pid|description)$/, 256],
  [/^COMMIT_EDITMSG$/, COMMIT_MAX],
  [/^ff-rescue-begun$/, 0], // the clean-up's own mark: another clone of the worker was saved first (closedCloneRescue.ts)
  [/^(?:config|packed-refs|info\/refs|objects\/info\/packs)$/, 4096],
  [/^info\/exclude$/, 512],
  // A test's one line, `*.txt filter=w` (server/safeGit.test.ts); no git call here checks a file out or in, so none runs its filter.
  [/^info\/attributes$/, 64],
  [/^index$/, 64 * 1024],
  [/^hooks\/[\w-]+\.sample$/, 16 * 1024],
  [/^refs\/.+$/, 256],
  [/^logs\/.+$/, 32 * 1024],
  [/^objects\/info\/commit-graph$/, 64 * 1024],
  [/^objects\/[0-9a-f]{2}\/(?:[0-9a-f]{38}|[0-9a-f]{62})$/, 4096],
  [/^objects\/pack\/pack-[0-9a-f]{40,64}\.(?:pack|idx|rev|mtimes)$/, 256 * 1024],
];
/** The same for its record of a worktree, `worktrees/<name>/`, looked at only with the worktree (lookAt `group`). */
const WORKTREE_OWN: [RegExp, number][] = [
  [/^(?:HEAD|ORIG_HEAD|FETCH_HEAD|AUTO_MERGE|commondir)$/, 256],
  [/^COMMIT_EDITMSG$/, COMMIT_MAX],
  [/^gitdir$/, 4096],
  [/^index$/, 64 * 1024],
  [/^refs\/.+$/, 256],
  [/^logs\/.+$/, 32 * 1024],
];
const UNDER_WAY = /^(?:.*\.lock|MERGE_HEAD|CHERRY_PICK_HEAD|REVERT_HEAD|BISECT_LOG|rebase-merge|rebase-apply|sequencer)$/;

/**
 * All of `dir` from its folders alone, with no git; a string says why it stays. Throws when a part of it cannot be read. `content`: its
 * state from the files' bytes, for the note kept a month: `git submodule add` of a local path hard-links the objects of the two
 * repositories, and removing the one changes the other's file times. `group`: `dir` holds repositories and their worktrees; each must
 * be there with all it needs. `was`: where `dir` was before it was set aside, for a worktree and its repository name each other's place whole.
 * `guard`: a folder of worktrees may hold no protected name at any depth, for all of it goes; around one repository `fit` looks at the names.
 */
async function lookAt(dir: string, { content = false, group = false, was = dir, guard }: { content?: boolean; group?: boolean; was?: string; guard?: TestReposDeps['guard'] } = {}): Promise<Look | string> {
  const sum = createHash('sha256');
  const out: Look = { state: '', newest: 0, bytes: 0, gitDirs: [], files: [] };
  let entries = 0;
  /** The `.git` folders in it, and where each `.git` file points, as a place in `dir`. */
  const dots: string[] = [];
  const points: [string, string][] = [];
  /** `top`: the git folder `d` is in; '' in a git folder's `modules`, where only another git folder may hold files. */
  const walk = async (d: string, top?: string): Promise<string | undefined> => {
    // Entries, not lstat: on Windows lstat calls a junction a folder (Node 24.22.1, measured), and this walk would leave the repository.
    const list = await fs.promises.readdir(d, { withFileTypes: true });
    const links = new Set(list.filter((e) => !e.isDirectory() && !e.isFile()).map((e) => e.name));
    const names = list.map((e) => e.name).sort();
    const isGit = names.includes('HEAD') && names.includes('objects');
    if (isGit) {
      out.gitDirs.push(d);
      top = d;
    }
    const git = top !== undefined;
    for (const n of names) {
      const p = path.join(d, n);
      if (++entries > ENTRIES_MAX) return `it holds more than ${ENTRIES_MAX} files and folders`;
      const st = await fs.promises.lstat(p);
      const rel = path.relative(dir, p).replace(/\\/g, '/');
      sum.update(content ? `${rel}\0${st.isFile() ? st.size : 'folder'}\n` : `${rel}\0${st.size}\0${st.mtimeMs}\0${st.ctimeMs}\0${st.ino}\n`);
      out.newest = Math.max(out.newest, st.mtimeMs);
      if (links.has(n) || (!st.isDirectory() && !st.isFile())) return `${rel} is a link or a special file`;
      if (group && !git && n !== '.git' && (NEVER_SEGMENT.test(n) || guard?.(p))) return `something protected is in it (${rel})`;
      if (git && UNDER_WAY.test(n)) return `a git operation is under way in it (${rel})`;
      if (st.isDirectory()) {
        if (!git && n === '.git') dots.push(p);
        const why = await walk(p, (isGit && n === 'modules') || (!git && n === '.git') ? '' : top);
        if (why) return why;
        continue;
      }
      out.bytes += st.size;
      if (out.bytes > DISK_MAX) return `it holds more than ${DISK_MAX / 1024 / 1024} MB`;
      if (content) sum.update(await fs.promises.readFile(p));
      const up = path.basename(d);
      if (git) {
        if (up === 'hooks' && !n.endsWith('.sample')) return `it has a git hook of its own (${rel})`;
        const own = top ? path.relative(top, p).replace(/\\/g, '/') : '';
        const record = group && path.basename(top!) === '.git' ? /^worktrees\/[^/]+\/(.+)$/.exec(own)?.[1] : undefined;
        if (record === 'gitdir') {
          const at = path.resolve(was, path.relative(dir, d), (await fs.promises.readFile(p, 'utf8')).trim());
          if (!inside(at, was)) return `a worktree of it is elsewhere (${at})`;
          if (!fs.existsSync(path.join(dir, path.relative(was, at)))) return `a worktree of it is not where git says (${at})`;
        }
        const its = record === 'commondir' && (await fs.promises.readFile(p, 'utf8')).trim() === '../..';
        if ((up === 'info' && /^(?:http-)?alternates$/.test(n)) || (n === 'commondir' && !its)) return `it uses another repository's git folder (${rel})`;
        if (up === 'remotes' || up === 'branches') return `it has a remote (${rel})`;
        const most = (record ? WORKTREE_OWN : GIT_OWN).find(([re]) => re.test(record ?? own))?.[1];
        if (most === undefined || st.size > most) return `its git folder holds something git did not put there (${rel})`;
      } else if (n === '.git') {
        const to = /^gitdir:\s*(.+?)\s*$/m.exec(await fs.promises.readFile(p, 'utf8'))?.[1];
        points.push([rel, to ? path.join(dir, path.relative(was, path.resolve(was, path.relative(dir, d), to))) : '']);
      } else out.files.push(p);
    }
    return undefined;
  };
  const why = await walk(dir);
  if (why) return why;
  const own = group ? dots : [path.join(dir, '.git')];
  for (const [rel, at] of points) if (!at || !own.some((x) => inside(at, x))) return `the git folder of ${rel} is not in it`;
  if (!own.length || own.some((x) => !out.gitDirs.includes(x))) return 'its git folder is not whole';
  // Its own config was read before this (noRemote). A submodule's names where it came from; any other repository in it, bare or not, may be real.
  for (const g of out.gitDirs) if ((group || g !== own[0]) && (own.includes(g) || !own.some((x) => inside(g, x))) && (await hasRemote(g))) return `${path.relative(dir, g).replace(/\\/g, '/')} in it has a remote`;
  if (out.gitDirs.length > GIT_FOLDERS_MAX) return `it holds more than ${GIT_FOLDERS_MAX} git folders`;
  out.state = sum.digest('hex');
  return out;
}

/** Why the objects of one git folder are more than a test's, or undefined; their ids go to `ids`. */
function objectsWhy(text: string, ids: Set<string>): string | undefined {
  let commits = 0;
  let count = 0;
  let blobs = 0;
  for (let at = 0; at < text.length; ) {
    const end = text.indexOf('\n', at);
    const m = /^([0-9a-f]{40,64}) (blob|tree|commit|tag) (\d+)$/.exec(text.slice(at, end < 0 ? undefined : end));
    if (!m) return 'git gave an object that could not be read';
    const size = Number(m[3]);
    const body = text.slice(end + 1, end + 1 + size);
    if (body.length !== size) return 'git gave an object that was cut off';
    at = end + 1 + size + 1;
    ids.add(m[1]!);
    if (++count > OBJECTS_MAX) return `it holds more than ${OBJECTS_MAX} git objects`;
    if (m[2] === 'blob' && size > BLOB_MAX) return `it holds a file of ${size} bytes, more than a test's ${BLOB_MAX}`;
    if (m[2] === 'blob' && (blobs += size) > BLOBS_MAX) return `its files hold more than ${BLOBS_MAX} bytes together`;
    if (m[2] === 'commit' || m[2] === 'tag') {
      if (size > COMMIT_MAX) return `it holds a ${m[2]} of ${size} bytes, more than a test's ${COMMIT_MAX}`;
      const who = [...body.split('\n\n', 1)[0]!.matchAll(/^(?:author|committer|tagger) (.*>) /gm)].map((x) => x[1]!);
      const other = who.find((w) => !TEST_ONLY.test(w));
      if (other !== undefined || who.length < (m[2] === 'commit' ? 2 : 1)) return `a ${m[2]} in it is by no test identity`;
      if (m[2] === 'commit' && ++commits > COMMITS_MAX) return `it holds more than ${COMMITS_MAX} commits`;
    }
  }
  return commits ? undefined : 'a git folder in it has no commit';
}

/** Why git's list of one git folder's objects is not all that is in its files, or undefined: a damaged index hides a whole pack. */
async function unlistedWhy(g: string, ids: Set<string>): Promise<string | undefined> {
  const objects = path.join(g, 'objects');
  for (const d of await fs.promises.readdir(objects))
    if (/^[0-9a-f]{2}$/.test(d)) for (const f of await fs.promises.readdir(path.join(objects, d))) if (!ids.has(d + f)) return `git did not list its object ${d}${f}`;
  const packs = await fs.promises.readdir(path.join(objects, 'pack')).catch((e): string[] => {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw e;
  });
  for (const f of packs.filter((x) => x.endsWith('.idx'))) if (!packs.includes(f.replace(/idx$/, 'pack'))) return `its pack index ${f} has no pack`;
  const bytes = ([...ids][0]?.length ?? 40) / 2;
  for (const f of packs.filter((x) => x.endsWith('.pack'))) {
    if (!packs.includes(f.replace(/pack$/, 'idx'))) return `its pack ${f} has no index`;
    const pack = await fs.promises.readFile(path.join(objects, 'pack', f));
    const idx = await fs.promises.readFile(path.join(objects, 'pack', f.replace(/pack$/, 'idx')));
    // An index of version 2: a magic, the version, 256 running counts (the last is the total), then the sorted ids.
    const count = pack.readUInt32BE(8);
    if (idx.readUInt32BE(0) !== 0xff744f63 || idx.readUInt32BE(4) !== 2 || idx.readUInt32BE(8 + 255 * 4) !== count) return `its pack ${f} and the index do not match`;
    for (let i = 0, at = 8 + 1024; i < count; i++, at += bytes) if (!ids.has(idx.toString('hex', at, at + bytes))) return `git did not list every object of its pack ${f}`;
  }
  return undefined;
}

const lf = (b: Buffer) => Buffer.from(b.toString('latin1').replace(/\r\n/g, '\n'), 'latin1');

/** Why a checked-out file is in no git object, or undefined: then the repository holds nothing its objects do not. */
async function filesWhy(dir: string, files: string[], ids: Set<string>): Promise<string | undefined> {
  const algo = [...ids][0]?.length === 64 ? 'sha256' : 'sha1';
  const known = (b: Buffer) => ids.has(createHash(algo).update(`blob ${b.length}\0`).update(b).digest('hex'));
  for (const f of files) {
    const rel = path.relative(dir, f).replace(/\\/g, '/');
    // Twice: every line of a checked-out file may have gained a carriage return on Windows.
    if ((await fs.promises.stat(f)).size > 2 * BLOB_MAX) return `${rel} is larger than a test's file`;
    const b = await fs.promises.readFile(f);
    if (b.length && !known(b) && !known(lf(b))) return `${rel} is an edit or a new file git does not have`;
  }
  return undefined;
}

/** Whether git has a record of a worktree of the repository at `repo`. */
async function worktreesOf(repo: string): Promise<boolean> {
  return fs.promises.readdir(path.join(repo, '.git', 'worktrees')).then(
    (l) => l.length > 0,
    (e) => {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false;
      throw e;
    },
  );
}

/** Whether the repository at `dir` is one of its own, with no remote; false: other rules judge it. Its config is read as text, with no git. */
async function noRemote(dir: string): Promise<boolean> {
  const st = await fs.promises.lstat(path.join(dir, '.git'));
  if (!st.isDirectory()) return false;
  return !(await hasRemote(path.join(dir, '.git')));
}

/** Whether the config of a git folder names a remote, or includes another file, which may. */
async function hasRemote(gitDir: string): Promise<boolean> {
  return /^\s*\[\s*(?:remote|include|includeif)\b/im.test(await fs.promises.readFile(path.join(gitDir, 'config'), 'utf8'));
}

/** The folders `repo` needs: whose objects it borrows, and what it fetches from. */
async function needs(repo: string): Promise<string[]> {
  /** '' when there is no such file: in a worktree or a submodule `.git` is a file, and `config` may be a folder of its own. */
  const text = (p: string) =>
    fs.promises.readFile(p, 'utf8').catch((e: NodeJS.ErrnoException) => {
      if (['ENOENT', 'ENOTDIR', 'EISDIR'].includes(e.code ?? '')) return '';
      throw e;
    });
  // Its own, a bare repository's, and where a `.git` file points: a submodule's in its superproject, a worktree's in its repository.
  const gits = [path.join(repo, '.git'), repo];
  const to = /^gitdir:\s*(.+?)\s*$/m.exec(await text(path.join(repo, '.git')))?.[1];
  if (to) {
    const dot = path.resolve(repo, to);
    gits.push(dot, path.resolve(dot, (await text(path.join(dot, 'commondir'))).trim()));
  }
  const config = (await Promise.all(gits.map((g) => text(path.join(g, 'config'))))).join('\n');
  const urls = [...config.matchAll(/^\s*(?:url|worktree)\s*=\s*"?(?:file:\/\/(?=\/))?([^"\n]+)/gim)].map((m) => path.resolve(repo, m[1]!.trim().replace(/^\/([A-Za-z]:)/, '$1')));
  const all = [...(await lenders(repo)), ...urls];
  // One that was moved away has no real path any more, but the links on its way have.
  return [...all, ...(await Promise.all(all.map((p) => realUp(p).catch(() => p))))];
}

/** Whether `p` may name `was`, which is gone, or a place in it. Windows' short names (`LONGNA~1`) cannot be looked up any more: each may be any name. */
export function mayName(p: string, was: string): boolean {
  const names = path.resolve(p).split(/[\\/]/);
  return inside(p, path.resolve(was).split(/[\\/]/).map((n, i) => (/~\d/.test(names[i] ?? '') ? names[i]! : n)).join(path.sep));
}

/** `state`: what it was when judged; `failed`: git gave no answer, so it is not judged; `later`: not looked at again before then; `would`: warn mode said it would be moved. */
export type TestRepoMemo = Map<string, { state: string; why?: string; said?: string; later?: number; would?: boolean; failed?: boolean }>;

export interface TestReposDeps {
  root: string;
  tempRoots: string[];
  /** The temp folders of workers whose requests all closed. */
  closed: string[];
  /** Whether that worker is still closed, asked again before each move. */
  still: (session: string) => boolean;
  /** A running process that names the folder; throws or answers when it cannot be told. */
  user: (dir: string) => Promise<string | undefined>;
  /** Why the never-delete guard keeps a folder. */
  guard: (dir: string) => string | undefined;
  log: (line: string) => void;
  /** Move; false only says what would be moved. */
  act: boolean;
  borrowers?: Borrowers;
  /** What was found of an unchanged repository, so git is not asked again. */
  seen?: TestRepoMemo;
  read?: ReadObjects;
  /** Move a repository together with its worktrees (GROUPS_DEFAULT); false only says what would be moved. */
  groups?: boolean;
  /** The most git calls of this pass (GIT_CALLS_PER_PASS). */
  calls?: number;
  now?: () => number;
  /** Each of the three phases (looking, moving, removing the old) begins nothing past this many ms; the next pass goes on. */
  phaseMs?: number;
}

/** One pass. Answers the repositories moved aside (or, without `act`, that would be). Never throws for one of them. */
export async function sweepTestRepos(d: TestReposDeps): Promise<{ dir: string; bytes: number; to?: string }[]> {
  const now = d.now ?? Date.now;
  const seen: TestRepoMemo = (d.seen ??= new Map());
  for (const dir of seen.keys()) if (!fs.existsSync(dir)) seen.delete(dir);
  const read = d.read ?? readObjects;
  const most = d.calls ?? GIT_CALLS_PER_PASS;
  let calls = 0;
  const phase = () => {
    const end = now() + (d.phaseMs ?? Infinity);
    return () => now() > end;
  };
  let waiting = 0;
  const found: Found[] = [];
  const say = (dir: string, line: string) => {
    const m = seen.get(dir) ?? { state: '' };
    if (m.said !== line) d.log(line);
    seen.set(dir, { ...m, said: line });
  };
  await dropOld(d, now, seen, phase);
  const late = phase();
  let cutShort = false;
  const groups = d.groups ?? GROUPS_DEFAULT;
  const grouped = new Set<string>();
  const sessions = await startCheck('sweep', 'workerFolders', d.closed, d.tempRoots, d.root);
  // Begun at another folder each hour: a few huge ones that use up the time never hide the rest.
  const first = sessions.length ? Math.floor(now() / 3600_000) % sessions.length : 0;
  for (const session of [...sessions.slice(first), ...sessions.slice(0, first)]) {
    if ((cutShort ||= late())) break;
    if (!d.still(session)) continue;
    for (const repo of await clonesIn(session)) {
      if ((cutShort ||= late())) break;
      if (norm(repo) === norm(session) || hasCleanSuffix(repo)) continue;
      let dir = repo;
      try {
        if (!(await noRemote(repo))) continue;
        // With worktrees it goes only together with them, as the folder that holds them all, and never as the worker's whole temp folder.
        const group = norm(path.dirname(repo)) !== norm(session) && (await worktreesOf(repo));
        if (group) {
          dir = path.dirname(repo);
          if (grouped.has(norm(dir))) continue;
          grouped.add(norm(dir));
        }
        const look = await lookAt(dir, { group, guard: d.guard });
        if (typeof look === 'string') {
          say(dir, `a closed worker's repository with no remote ${dir} stays: ${look}`);
          continue;
        }
        if (now() - look.newest < TEST_REPO_IDLE_MS) continue;
        const memo = seen.get(dir);
        if (memo?.state === look.state && ((memo.later !== undefined && now() < memo.later) || (group && !groups && memo.would))) continue;
        let why = memo?.why;
        if (memo?.state !== look.state || memo.failed) {
          if (calls + look.gitDirs.length > most) {
            waiting++;
            continue;
          }
          const ids = new Set<string>();
          why = undefined;
          try {
            for (const g of look.gitDirs) {
              calls++;
              const own = new Set<string>();
              why = objectsWhy(await read(g), own) ?? (await unlistedWhy(g, own));
              if (why) break;
              for (const id of own) ids.add(id);
            }
            why ??= await filesWhy(dir, look.files, ids);
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') why = `its objects take more than ${ANSWER_MAX / 1024} KB`;
            else {
              seen.set(dir, { state: look.state, failed: true, later: now() + FAILED_MS, ...(memo?.said ? { said: memo.said } : {}) });
              throw e;
            }
          }
          seen.set(dir, { state: look.state, ...(why ? { why } : {}), ...(memo?.said ? { said: memo.said } : {}) });
        }
        if (why) say(dir, `a closed worker's repository with no remote ${dir} stays: ${why}`);
        else found.push({ dir, session, bytes: look.bytes, state: look.state, group });
      } catch (e) {
        // Unreadable, locked, or git gave no answer in time: it stays, and is asked about again (FAILED_MS).
        say(dir, `a closed worker's repository with no remote ${dir} stays: it could not be read (${reason(e)})`);
      }
    }
  }
  if (waiting) d.log(`${waiting} repositories with no remote wait for the next pass: this one asked git ${calls} times, its limit is ${most}`);
  if (cutShort) d.log('the look at repositories with no remote ran out of time; the next pass goes on');
  // One in a folder that goes whole goes with it.
  const list = found.filter((f) => !found.some((g) => g.group && g !== f && inside(f.dir, g.dir)));
  // Warn mode never empties its list: once each was named, the walk of the whole install is not made again for them.
  if (!list.length || (!d.act && list.every((f) => seen.get(f.dir)?.would))) return list.map(({ dir, bytes }) => ({ dir, bytes }));
  const fits = await fit(d, list, say);
  const named = groups ? [] : fits.filter((f) => f.group);
  const go = fits.filter((f) => !named.includes(f));
  d.borrowers ??= new Borrowers({ roots: () => [d.root, ...d.tempRoots], install: () => d.root });
  const only = { ...d, act: false };
  if (named.length) await moveAll(only, await free(only, named, say), phase(), say);
  return go.length ? moveAll(d, await free(d, go, say), phase(), say) : [];
}

/**
 * Those of `found` nothing else needs: a repository that only others going with it, or set aside before it, fetch from may go.
 * `forGood`: they are deleted, not moved, so a clone somebody made beside them in the aside folder counts too. `was`: where it was
 * before it was set aside; a clone elsewhere that still names that place needs it as well.
 *
 * A folder this user may not list keeps none from being moved: LothDesktop had 550 such, left by Python tests, and none would ever
 * have gone. Should a clone in one need a moved repository, git refuses to repack or prune it meanwhile, and it is whole again once
 * that is moved back. Nothing is deleted while there is such a folder. Whatever else cut the look short, time above all, keeps them all.
 */
async function free<T extends { dir: string; was?: string }>(d: TestReposDeps, found: T[], say: (dir: string, line: string) => void, forGood = false): Promise<T[]> {
  const every = await (d.borrowers ??= new Borrowers({ roots: () => [d.root, ...d.tempRoots], install: () => d.root })).repos();
  const shut = !forGood && every.shut?.length ? every.shut : undefined;
  let cut = shut ? every.other : every.cut;
  const needed: { by: string; at: string[] }[] = [];
  const aside = asideRoot(d.root);
  if (!cut)
    for (const o of every.dirs) {
      if (needsNothing(o) || (!forGood && inside(o, aside))) continue;
      try {
        needed.push({ by: o, at: await needs(o) });
      } catch (e) {
        cut = `${o}: ${reason(e)}`;
        break;
      }
    }
  const now = d.now ?? Date.now;
  if (cut) {
    for (const f of found) remember(d, f.dir, { later: nextLook(now()) });
    for (const f of found) say(f.dir, `a closed worker's test repository ${f.dir} stays: not every folder could be looked at for clones that need it: ${cut}`);
    return [];
  }
  const real = new Map<string, string>();
  const was = new Map<string, string[]>();
  for (const f of found) {
    real.set(f.dir, await fs.promises.realpath(f.dir).catch(() => f.dir));
    // As the note spells it, and with the links on its way followed: a clone may name either.
    was.set(f.dir, f.was ? [f.was, await realUp(f.was)] : []);
  }
  for (let left = found; ; ) {
    const goes = (o: string) => left.some((f) => inside(o, f.dir) || inside(o, real.get(f.dir)!));
    const stay = needed.filter((n) => !goes(n.by));
    const next = left.filter((f) => {
      const by = stay.find((n) => n.at.some((p) => inside(p, f.dir) || inside(p, real.get(f.dir)!) || (!inside(n.by, aside) && was.get(f.dir)!.some((w) => mayName(p, w)))));
      if (by) {
        say(f.dir, `a closed worker's test repository ${f.dir} stays: another clone needs it (${by.by})`);
        remember(d, f.dir, { later: nextLook(now()) });
      }
      return !by;
    });
    if (next.length === left.length) {
      if (shut && next.length && d.act) d.log(`${shut.length} folder${shut.length === 1 ? '' : 's'} could not be listed (${shut[0]}): test repositories are moved all the same, and none set aside is deleted meanwhile`);
      return next;
    }
    left = next;
  }
}

interface Note {
  from: string;
  at: number;
  bytes: number;
  /** Of its content (lookAt). */
  state: string;
  /** What was moved holds repositories and their worktrees (lookAt). */
  group?: boolean;
}

/** What is set aside now: each entry's folder, with its note when that can be read. */
async function entries(root: string): Promise<{ dir: string; note?: Note }[]> {
  const list = (p: string) =>
    fs.promises.readdir(p, { withFileTypes: true }).then(
      (x) => x.filter((e) => e.isDirectory()).map((e) => path.join(p, e.name)),
      (e) => {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw e;
      },
    );
  const out: { dir: string; note?: Note }[] = [];
  for (const s of await list(asideRoot(root)))
    for (const dir of await list(s)) {
      const note = await fs.promises.readFile(path.join(dir, NOTE), 'utf8').then((t) => JSON.parse(t) as Note, () => undefined).catch(() => undefined);
      const good = note && typeof note.from === 'string' && Number.isFinite(note.at) && Number.isFinite(note.bytes) && note.bytes >= 0 && typeof note.state === 'string';
      out.push({ dir, ...(good ? { note } : {}) });
    }
  return out;
}

function remember(d: TestReposDeps, dir: string, more: { would?: boolean; later?: number }): void {
  d.seen?.set(dir, { state: '', ...d.seen.get(dir), ...more });
}

/**
 * Those of `found` that may leave as far as their place tells, before the walk of the whole install (free). What stays is not looked
 * at again before the next look (nextLook). The names beside it matter: while a repository is in it, the closed worker's rule
 * (server/installLeftovers.ts takeApart) judges each entry of the folders on the way to it by name; with none left, it takes the folder whole.
 */
async function fit(d: TestReposDeps, found: Found[], say: (dir: string, line: string) => void): Promise<Found[]> {
  const held = await entries(d.root);
  let total = held.reduce((n, e) => n + (e.note && fs.existsSync(path.join(e.dir, REPO)) ? e.note.bytes : 0), 0);
  // A note names a place that has a repository again: somebody moved or copied it back, and it is never taken again (dropOld keeps the note).
  const restored = held.flatMap((e) => (e.note ? [e.note.from] : []));
  const looked = new Map<string, string | undefined>();
  const besideWhy = async (f: Found): Promise<string | undefined> => {
    for (let dir = f.group ? f.dir : path.dirname(f.dir); inside(dir, f.session); dir = path.dirname(dir)) {
      if (!looked.has(dir)) {
        const names = (await fs.promises.readdir(dir)).map((n) => path.join(dir, n));
        const p = names.find((x) => NEVER_SEGMENT.test(path.basename(x)) || d.guard(x));
        looked.set(dir, p && `something protected is beside it (${p})`);
      }
      const why = looked.get(dir);
      if (why) return why;
    }
    return undefined;
  };
  const out: Found[] = [];
  for (const f of found) {
    const why =
      d.guard(f.dir) ??
      (restored.some((x) => inside(f.dir, x) || (inside(x, f.dir) && fs.existsSync(x))) ? 'it was set aside before, and somebody put it back' : undefined) ??
      (await besideWhy(f).catch((e) => `the folders around it could not be read (${reason(e)})`)) ??
      (total + f.bytes > ASIDE_MAX_BYTES ? `${asideRoot(d.root)} is full` : undefined);
    if (why) {
      say(f.dir, `a closed worker's test repository ${f.dir} stays: ${why}`);
      remember(d, f.dir, { later: nextLook((d.now ?? Date.now)()) });
      continue;
    }
    total += f.bytes;
    out.push(f);
  }
  return out;
}

async function moveAll(d: TestReposDeps, found: Found[], late: () => boolean, say: (dir: string, line: string) => void): Promise<{ dir: string; bytes: number; to?: string }[]> {
  const now = d.now ?? Date.now;
  const done: { dir: string; bytes: number; to?: string }[] = [];
  // Listing the processes is the dear part on Windows: once for a session's folder, asked again after half a minute.
  const users = new Map<string, { at: number; user: string | undefined }>();
  const userOf = async (session: string) => {
    let u = users.get(session);
    if (!u || now() - u.at > 30_000) users.set(session, (u = { at: now(), user: await d.user(session) }));
    return u.user;
  };
  for (const [i, f] of found.entries()) {
    if (late()) {
      d.log(`${found.length - i} throwaway test repositories wait for the next pass: this one ran out of time`);
      break;
    }
    const what = `a closed worker's test repository ${f.dir} (${Math.ceil(f.bytes / 1024)} KB, no remote)`;
    // Whatever the reason, not tried again before the next look: each try costs a walk of the whole install (free).
    const stays = (why: string) => {
      say(f.dir, `${what} stays: ${why}`);
      remember(d, f.dir, { later: nextLook(now()) });
    };
    try {
      const no = d.guard(f.dir);
      const user = no ? undefined : await userOf(f.session);
      const odd =
        no ??
        (user ? `a running process names its folder (${user.slice(0, 160)})` : undefined) ??
        ((await startCheck('sweep', 'trulyWithin', f.dir, d.root)) ? undefined : 'a link is on its way');
      if (odd) {
        stays(odd);
        continue;
      }
      if (!d.act) {
        say(f.dir, `would set aside ${what}`);
        remember(d, f.dir, { would: true });
        done.push({ dir: f.dir, bytes: f.bytes });
        continue;
      }
      const home = path.join(asideRoot(d.root), path.basename(f.session));
      await fs.promises.mkdir(home, { recursive: true });
      if (!(await startCheck('sweep', 'trulyWithin', home, d.root))) {
        stays(`${home} is reached through a link`);
        continue;
      }
      const kept = await lookAt(f.dir, { content: true, group: f.group });
      if (typeof kept === 'string') {
        stays(kept);
        continue;
      }
      const to = await fs.promises.mkdtemp(path.join(home, 'r-'));
      const note: Note = { from: f.dir, at: now(), bytes: f.bytes, state: kept.state, ...(f.group ? { group: true } : {}) };
      const undo = async () => {
        await fs.promises.rm(path.join(to, NOTE), { force: true });
        await fs.promises.rmdir(to);
        await fs.promises.rmdir(home).catch(() => undefined); // only an empty one goes
      };
      // The note first: a daemon stopped between the two leaves a note with no repository, never the other way round.
      await fs.promises.writeFile(path.join(to, NOTE), JSON.stringify(note, null, 2), { flag: 'wx' });
      const last = await lookAt(f.dir, { group: f.group, guard: d.guard }).catch((e) => reason(e));
      const why = typeof last === 'string' ? last : last.state !== f.state ? 'it was used meanwhile' : d.still(f.session) ? undefined : 'its worker was resumed';
      if (why) {
        await undo();
        stays(why);
        continue;
      }
      try {
        await fs.promises.rename(f.dir, path.join(to, REPO));
      } catch (e) {
        await undo();
        stays(`it could not be moved (${reason(e)})`);
        continue;
      }
      d.log(`set aside ${what} in ${path.join(to, REPO)} for ${ASIDE_KEEP_MS / 24 / 3600_000} days; moving that folder back to ${f.dir} restores it`);
      done.push({ dir: f.dir, bytes: f.bytes, to: path.join(to, REPO) });
    } catch (e) {
      stays(`it could not be moved (${reason(e)})`);
    }
  }
  return done;
}

/** In a renamed entry judged fit to go: one without it, left by a daemon stopped between the two, is judged again. A name nobody gives a file of their own. */
const GOING = '.w11265-going';

/** Deletes an entry that holds GOING, the repository first: stopped in the middle, the mark is still there and the next pass finishes. */
async function removeEntry(dir: string): Promise<void> {
  await removeTree(path.join(dir, REPO));
  await removeTree(dir);
  await fs.promises.rmdir(path.dirname(dir)).catch(() => undefined); // only an empty one goes
}

/**
 * Deletes what was set aside over ASIDE_KEEP_MS ago and is unchanged since. It stays when somebody worked in it, when a repository is
 * at its old place again, and when its note cannot be read. A note alone stays as long as the repository put back does.
 */
async function dropOld(d: TestReposDeps, now: () => number, memo: TestRepoMemo, phase: () => () => boolean): Promise<void> {
  let late = phase();
  let walked = false;
  const say = (dir: string, line: string) => {
    if (memo.get(dir)?.said !== line) d.log(line);
    memo.set(dir, { state: '', ...memo.get(dir), said: line });
  };
  const list = await entries(d.root).catch((e) => (d.log(`${asideRoot(d.root)} could not be read: ${reason(e)}`), []));
  // Listed once for all that is set aside: a process that names any of it keeps all of it.
  let user: { at: number; user: string | undefined } | undefined;
  const userNow = async () => {
    if (!user || now() - user.at > 30_000) user = { at: now(), user: await d.user(asideRoot(d.root)) };
    return user.user;
  };
  // First of all: one renamed for its delete by a daemon that stopped, or that could not be put back, gets its name again. The look
  // for clones passes over such names, so a clone made in it would not keep the repository it takes its objects from.
  // The look may be one made before that, so nothing else is removed in such a pass.
  if (d.act) {
    let again = 0;
    for (const e of list) {
      const name = withoutCleanSuffix(e.dir);
      if (name === e.dir || fs.existsSync(path.join(e.dir, GOING))) continue;
      try {
        const no = d.guard(e.dir) ?? ((await startCheck('sweep', 'trulyWithin', e.dir, d.root)) ? undefined : 'a link is on its way');
        if (no) throw new Error(no);
        // Something may be at that name again; the name itself says nothing, the note does.
        await fs.promises.rename(e.dir, fs.existsSync(name) ? `${name}-${now()}` : name);
        again++;
      } catch (x) {
        return d.log(`nothing set aside is removed in this pass: ${e.dir} could not get its name back (${reason(x)})`);
      }
    }
    if (again) return d.log(`${again} set aside got the name back that a delete cut short had changed; the next pass goes on`);
  }
  for (const { dir, note } of list) {
    if (late()) return d.log('the removal of old test repositories ran out of time; the next pass goes on');
    try {
      const names = await fs.promises.readdir(dir);
      const within = () => startCheck('sweep', 'trulyWithin', dir, d.root);
      if (names.includes(GOING)) {
        if (d.act && !d.guard(dir) && (await within())) await removeEntry(dir);
        continue;
      }
      // A daemon stopped before it wrote the note; only an empty folder goes.
      if (!names.length && d.act && !d.guard(dir) && (await within())) {
        await fs.promises.rmdir(dir);
        await fs.promises.rmdir(path.dirname(dir)).catch(() => undefined); // only an empty one goes
        continue;
      }
      if (now() < (memo.get(dir)?.later ?? 0)) continue;
      if (!note || now() - note.at < ASIDE_KEEP_MS) continue;
      const back = fs.existsSync(note.from);
      if (!names.includes(REPO) && back) continue;
      const extra = names.find((n) => n !== NOTE && n !== REPO);
      const changed = async (at: string) => {
        if (!names.includes(REPO)) return undefined;
        const look = await lookAt(path.join(at, REPO), { content: true, group: note.group === true, was: note.from });
        return typeof look === 'string' ? look : look.state !== note.state ? 'it was changed since' : undefined;
      };
      const why =
        d.guard(dir) ??
        (back ? `there is a repository at ${note.from} again` : undefined) ??
        (extra ? `it holds more than was put there (${extra})` : undefined) ??
        (await changed(dir)) ??
        ((await within()) ? await userNow() : 'a link is on its way');
      if (why) {
        say(dir, `the test repository set aside in ${dir} stays: ${why}`);
        continue;
      }
      if (!d.act) {
        say(dir, `would remove the test repository set aside in ${dir}`);
        continue;
      }
      // A `git clone --shared` somebody made of it takes its objects from here. The walk is shared by all of a pass.
      if (names.includes(REPO)) {
        const began = now();
        const goes = await free(d, [{ dir, was: note.from }], say, true);
        // The walk can take minutes: the processes are listed again after it, and its time is not the removals', or a slow walk
        // would let one go a pass.
        if (now() - began > 1000) user = undefined;
        if (!walked) [walked, late] = [true, phase()];
        if (!goes.length) continue;
      }
      const using = await userNow();
      if (using) {
        say(dir, `the test repository set aside in ${dir} stays: ${using}`);
        continue;
      }
      const doomed = await renameAway(dir);
      // Looked at again under its new name, where nobody who knew the old one still writes or clones from it (w11307).
      const lent = !names.includes(REPO) ? undefined : await d.borrowers?.of(doomed, dir).then((b) => b?.why, reason);
      // Last, for that look can take a minute: what is in it.
      // All of the entry: a file or a clone put beside the repository during the walk goes back with it.
      const more = await fs.promises.readdir(doomed).then((l) => l.find((n) => !names.includes(n)), reason);
      const edited = more
        ? `something was put beside it meanwhile (${more})`
        : ((await changed(doomed).catch((e) => reason(e))) ?? (!back && fs.existsSync(note.from) ? `something is at ${note.from} again` : undefined));
      const last = lent ?? edited;
      if (last) {
        if (doomed !== dir) await fs.promises.rename(doomed, dir);
        if (lent) memo.set(dir, { state: '', ...memo.get(dir), later: nextLook(now()) });
        say(dir, `the test repository set aside in ${dir} stays: ${last}`);
        continue;
      }
      await fs.promises.writeFile(path.join(doomed, GOING), '');
      await removeEntry(doomed);
      d.log(`removed the test repository set aside in ${dir} (from ${note.from}), kept for ${ASIDE_KEEP_MS / 24 / 3600_000} days`);
    } catch (e) {
      say(dir, `the test repository set aside in ${dir} stays: ${reason(e)}`);
      memo.set(dir, { state: '', ...memo.get(dir), later: nextLook(now()) });
    }
  }
}
