import fs from 'node:fs';
import path from 'node:path';
import { gitFolderOf, objectsOf } from '../server/isolatedFetch.ts';
import type { Borrowers } from '../server/borrowers.ts';
import { fencedFiles, fencedFilesSync } from '../server/fencedFiles.ts';
import { putBackInto } from '../server/cleanup.ts';
import { removeTree, run } from '../server/proc.ts';
import { procPlaces, type ProcPlace } from '../server/procPlaces.ts';
import { RETIRED_HELD, type LightCapMode } from '../server/lightCap.ts';
import { copyLoose, dropCopy, LOOSE_FILES_MAX, type LooseCopy } from './looseCopy.ts';
import { ATTACHMENT_ID, INBOX_DIR } from '../shared/attachments.ts';
import { splitFolderState, SWEEP_WAITS, UNCHECKED, withFolderState } from '../shared/folderState.ts';
import { isLink } from '../server/fsLink.ts';
import { FETCH_DIR, SCAN_DEPTH, SKIP } from './gitLeftFiles.ts';
import { folderMark, unsavedItems } from './folderState.ts';
import { oddLogsAndRefs, ownInGit } from './gitOwn.ts';
import { comparedBefore, comparedEver, inputsIn, rememberCompared, type InputsOf } from './comparedWithTrunk.ts';
import { cameFromGithub, GITHUB_LATER, githubAsker, githubSlug, MAX_CALLS, MAX_COMMITS, onGithub, type AskGithub } from './onGithub.ts';
import { DOWNLOAD_LIMITS } from '../server/gitLimits.ts';
import { NO_GIT_REWRITES } from '../server/safeGit.ts';
import { UNFINISHED } from '../server/cleanup.ts';
import { savedInBuildFolder, toolFile } from '../server/savedInBuild.ts';
import { startCheck } from '../server/startChecks.ts';
import type { DaemonSandbox, LooseFileHash, SavedLooseFile } from '../server/machineProtocol.ts';

/**
 * Light agent folders (w5924, lothsahn: "FFU and agent-only work run without a game sandbox"): work that needs only an agent
 * slot (a request whose needs is "agent": FF Factory, FFBox, the plugin, FFU, a review) gets a plain folder of its own instead
 * of a game sandbox (a FinalFactory checkout with its own Unity Library). The worker keeps its own clone of its repo there or
 * in its temp folder; FFU builds still borrow an ffu slot (`ffu-slot take`).
 *
 * Where: `<sandbox_root>/agent-work/<id>`, ids `agent1`, `agent2`, ... The sandbox root is already one of the worker fence's
 * work folders on every OS (the Linux Landlock lock and the Mac Seatbelt fence open it, and on Windows `sandboxes` is a Low
 * root child labelled `(OI)(CI)`, so a folder made in it is Low too): no fence, link or update path changes for it.
 *
 * The folders are the state: the daemon lists what is on disk (no state file a restart could lose), reports them with its
 * sandboxes as `kind: "light"`, and keeps them out of everything a game sandbox has (an editor, git status, Library trims,
 * slot repo conversion). A delete refuses while any git repository inside holds work its remote lacks (uncommitted or
 * untracked files, a commit on no remote branch, a stash): nothing is lost to a clean-up.
 */
export const LIGHT_DIR = 'agent-work';
export const LIGHT_ID = /^agent\d{1,3}$/;
export const isLightId = (id: string | undefined): boolean => !!id && LIGHT_ID.test(id);

/** The first free light folder id ("agent1", ...) among the ones that exist. */
export function lightName(have: Iterable<string>): string {
  const taken = new Set(have);
  for (let n = 1; n < 1000; n++) if (!taken.has(`agent${n}`)) return `agent${n}`;
  throw new Error('no free light folder id');
}

/**
 * What a scan of `dir` for git repositories found: `repos` (a folder with its own `.git`, or a `.git` file of a worktree) and
 * `unsure`, the folders it could not search to the end, which a delete must count as holding work (w6031).
 */
export interface RepoScan {
  repos: string[];
  unsure: string[];
}

/**
 * Whether folder `d`, whose read said "not there", is still listed where it was found: its name does not decode (bytes that are
 * not UTF-8, half a surrogate pair), so what it holds cannot be seen (w10897). One that went meanwhile is not listed.
 */
function stillListed(d: string): boolean {
  try {
    return fs.readdirSync(path.dirname(d)).includes(path.basename(d));
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ENOENT';
  }
}

/**
 * Scans `dir` for git repositories, `depth` levels down. A folder it does not walk into is still checked for a `.git` of its
 * own (w6031, the w6027 review: a clone 4 levels down or one named `build` was missed and a delete would have lost it):
 * - one level past `depth`: a repository there is found; one that is not and holds folders of its own is `unsure`;
 * - a build cache (node_modules, target, Library, ...): a repository of that name, or one directly inside it, is found; the
 *   cache is never walked deeper;
 * - a folder it cannot read is `unsure` (one that is gone is skipped).
 * Links are never followed.
 */
export function scanRepos(dir: string, depth = SCAN_DEPTH): RepoScan {
  const repos: string[] = [];
  const unsure: string[] = [];
  // w6031 (the w6046 review): a folder that is gone holds nothing, but one that cannot be read may hold a clone: unsure.
  const read = (d: string): fs.Dirent[] | undefined => {
    try {
      return fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || (code === 'ENOENT' && stillListed(d))) unsure.push(d);
      return undefined;
    }
  };
  const dirsOf = (names: fs.Dirent[]) => names.filter((n) => n.isDirectory() && !n.isSymbolicLink());
  const walk = (d: string, left: number) => {
    const names = read(d);
    if (!names) return;
    if (names.some((n) => n.name === '.git')) {
      repos.push(d);
      return;
    }
    const dirs = dirsOf(names);
    if (left < 0) {
      if (dirs.length) unsure.push(d);
      return;
    }
    for (const n of dirs) {
      const p = path.join(d, n.name);
      if (!SKIP.has(n.name)) {
        walk(p, left - 1);
        continue;
      }
      // A cache is read once, never walked: a clone of that name, or one directly inside it (build/ffr), is found.
      const inner = read(p);
      if (!inner) continue;
      if (inner.some((c) => c.name === '.git')) repos.push(p);
      else for (const c of dirsOf(inner)) if (fs.existsSync(path.join(p, c.name, '.git'))) repos.push(path.join(p, c.name));
    }
  };
  walk(dir, depth);
  return { repos, unsure };
}

/** The git repositories `scanRepos` finds in `dir`. */
export function reposIn(dir: string, depth = SCAN_DEPTH): string[] {
  return scanRepos(dir, depth).repos;
}

/** `github`: how GitHub is asked about a commit (machine/onGithub.ts). Without it only git says what a remote has. `relied`: told of each commit a remote lists that a check took as proof. `until`: when a check starts on no further commit (CHECK_MS). */
export type GitRun = ((cwd: string, args: string[], env?: Record<string, string>) => Promise<{ code: number; stdout: string; stderr: string; timedOut?: boolean }>) & { github?: AskGithub; relied?: (repo: string, tip: string) => void; until?: number };
/** For a check: it writes nothing either, so that the look after it can tell what others wrote (w11679: `status` rewrites the index). */
const noRewrites = (git: GitRun): GitRun =>
  Object.assign((cwd: string, args: string[], env?: Record<string, string>) => git(cwd, args, { ...NO_GIT_REWRITES, GIT_OPTIONAL_LOCKS: '0', ...env }), {
    ...(git.github ? { github: git.github } : {}),
    ...(git.relied ? { relied: git.relied } : {}),
    ...(git.until !== undefined ? { until: git.until } : {}),
  });
export const realGit: GitRun = Object.assign(
  (cwd: string, args: string[], env?: Record<string, string>) => run('git', ['-C', cwd, ...args], { timeoutMs: 60_000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', ...NO_GIT_REWRITES, ...env } }),
  { github: githubAsker() },
);
/** For the warn-only look (w11491) alone: with the calls of the checks that decide, a look could use them up and so keep another folder. */
const lookGithub = githubAsker(undefined, undefined, MAX_CALLS);

const lines = (text: string): string[] => text.split('\n').map((l) => l.trimEnd()).filter((l) => l.trim());

/** A remote on another computer: a clone whose remote is a path on this one may be the only copy of what it pushed there. */
export const isNetworkRemote = (url: string): boolean =>
  (/^(https?|ssh|git):\/\//i.test(url) || /^[^\s/\\:]{2,}@?[^\s/\\:]*:(?![\\/]{2})/.test(url)) && !/^([a-z]+:\/\/)?([^/]*@)?(localhost|127\.[\d.]+|\[::1\]|0\.0\.0\.0)([:/]|$)/i.test(url);

/** A remote's address with no user or token in it: it is sent to the portal and shown to a worker. */
export const bareRemote = (url: string): string => url.replace(/^([a-z]+:\/\/).*@/i, '$1').replace(/[?#].*$/, '');

/** Refs that are a remote's copy, or that another check reads (the stash). A name with no / at its end is that one ref. Every other ref counts as work: a backup, a note, a tag. */
const NOT_OWN = ['refs/remotes/', 'refs/prefetch/', 'refs/stash'];

/** Where ffu's row number scan (tools/row_numbers.py) keeps the head of each open pull request it read, by the pull request's number (w11492). */
const SCANNED = 'refs/ffu-numbers/pr/';

interface TextRef {
  ref: string;
  /** The object it names. */
  object: string;
  /** w11424: a replace ref (`refs/replace/*`), saved only when a remote lists that exact ref with the same object. */
  replace?: boolean;
}

/** `repo`'s own refs to what is no commit (an annotated tag has a text of its own, a file its bytes), and replace refs (`refs/replace/*`, w11424). Or undefined when they could not be read. A broken one is left out without a word: ownCommits fails for it. */
async function textRefs(repo: string, git: GitRun): Promise<TextRef[] | undefined> {
  const r = await git(repo, ['for-each-ref', '--format=%(objectname) %(objecttype) %(refname)']);
  if (r.code !== 0) return undefined;
  const out: TextRef[] = [];
  for (const l of lines(r.stdout)) {
    const [object, type, ref] = l.split(' ');
    if (!object || !type || !ref) return undefined;
    if (NOT_OWN.some((p) => (p.endsWith('/') ? ref.startsWith(p) : ref === p))) continue;
    const replace = ref.startsWith('refs/replace/');
    if (replace || type !== 'commit') out.push({ ref, object, ...(replace ? { replace: true } : {}) });
  }
  return out;
}

/**
 * The newest first: the commits `repo`'s own refs, its HEAD and the HEADs of its linked worktrees lead to, or undefined when one cannot be read. `for-each-ref`
 * will not do: it passes over a ref whose file a crash left empty, and knows no worktree's detached HEAD (w11285).
 */
async function ownCommits(repo: string, git: GitRun): Promise<string[] | undefined> {
  const r = await git(repo, ['rev-list', '--no-walk', ...NOT_OWN.map((p) => `--exclude=${p}${p.endsWith('/') ? '*' : ''}`), '--all'], { GIT_REF_PARANOIA: '1' });
  return r.code === 0 ? lines(r.stdout) : undefined;
}

/** What a remote lists now: each ref's commit, and its default branch. `slug`: it is on GitHub. */
interface Listed {
  name: string;
  slug?: string;
  refs: Map<string, string>;
  trunk?: string;
}

function listedBy(name: string, url: string, lsRemote: string): Listed {
  const refs = new Map<string, string>();
  for (const l of lines(lsRemote)) {
    const m = /^([0-9a-f]{40,64})\s+(refs\/\S+)$/.exec(l);
    if (m) refs.set(m[2]!, m[1]!);
  }
  const slug = githubSlug(url);
  const trunk = /^ref: (refs\/heads\/\S+)\s+HEAD$/m.exec(lsRemote)?.[1] ?? ['refs/heads/main', 'refs/heads/master'].find((r) => refs.has(r));
  return { name, refs, ...(slug ? { slug } : {}), ...(trunk ? { trunk } : {}) };
}

/** Why `tips`, which a check found listed, can no longer prove anything, or undefined while `repo`'s network remotes still list them all. */
async function noLongerListed(repo: string, git: GitRun, tips: Set<string>): Promise<string | undefined> {
  const remotes = await git(repo, ['remote']);
  const now = new Set<string>();
  for (const name of lines(remotes.stdout)) {
    const url = await git(repo, ['remote', 'get-url', name]);
    if (url.code !== 0 || !isNetworkRemote(url.stdout.trim())) continue;
    const refs = await git(repo, ['ls-remote', name]);
    if (refs.code !== 0) return `its remote ${name} did not answer when asked again`;
    for (const l of lines(refs.stdout)) now.add(l.split(/\s/)[0]!);
  }
  return [...tips].every((t) => now.has(t)) ? undefined : 'a branch of its remotes moved while it was checked; it is checked again later';
}

/** At most this many branches of the same request are compared with. */
const SAME_REQUEST = 6;
/** And with at most this many pull requests a scan read a commit from. */
const SCANNED_TIPS = 3;

/** `<ref> <its upstream>` of each branch, remote-tracking ref and scanned pull request that holds a commit, in git's own order. */
type RefsWith = (sha: string) => Promise<string[]>;

/**
 * Tells which refs of `repo` hold a commit, from one list of its commits, read when it is first asked. `git for-each-ref --contains` took
 * 3 s for each commit in a clone with 3,000 branches, and a check with 100 of them got no further than that in its 5 minutes (w11527).
 * It only leads to what GitHub is asked about and proves nothing, so when git cannot say, no ref is named.
 */
function refsHolding(repo: string, git: GitRun): RefsWith {
  const read = async (): Promise<{ rows: { tip: string; row: string }[]; children: Map<string, string[]> }> => {
    const kinds = ['refs/heads', 'refs/remotes', SCANNED];
    const refs = await git(repo, ['for-each-ref', '--format=%(objectname) %(refname) %(upstream)', ...kinds]);
    const all = await git(repo, ['rev-list', '--ignore-missing', '--parents', '--branches', '--remotes', `--glob=${SCANNED}*`], { GIT_NO_LAZY_FETCH: '1' });
    const children = new Map<string, string[]>();
    if (refs.code !== 0 || all.code !== 0) return { rows: [], children };
    for (const l of lines(all.stdout)) {
      const [sha, ...up] = l.split(' ');
      for (const p of up) {
        const of = children.get(p);
        if (of) of.push(sha!);
        else children.set(p, [sha!]);
      }
    }
    return { rows: lines(refs.stdout).map((l) => ({ tip: l.slice(0, l.indexOf(' ')), row: l.slice(l.indexOf(' ') + 1) })), children };
  };
  let was: ReturnType<typeof read> | undefined;
  return async (sha) => {
    const { rows, children } = await (was ??= read());
    const above = new Set([sha]);
    // A Set goes on to what is added while it is walked.
    for (const s of above) for (const c of children.get(s) ?? []) above.add(c);
    return rows.filter((r) => above.has(r.tip)).map((r) => r.row);
  };
}

/** The branches of `remote` a commit most likely went to: those the clone's own branches that hold it are named as or follow, those named for the same request, and the default branch. The pull request a scan read it from comes first. */
async function likelyRefs(refsWith: RefsWith, sha: string, remote: Listed): Promise<string[]> {
  const rows = await refsWith(sha);
  const tracking = `refs/remotes/${remote.name}/`;
  const out = new Set<string>();
  const requests = new Set<string>();
  // GitHub names no pull request for a commit of a closed one, but still lists its head (w11492: ffu 9fe14517 of #3204).
  for (const m of rows.join('\n').matchAll(/^refs\/ffu-numbers\/pr\/(\d+)(?: |$)/gm)) if (out.size < SCANNED_TIPS) out.add(`refs/pull/${m[1]}/head`);
  for (const ref of rows.flatMap((l) => l.split(' ')).filter(Boolean)) {
    const branch = ref.startsWith(tracking) ? ref.slice(tracking.length) : ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : undefined;
    if (!branch || branch === 'HEAD') continue;
    out.add(`refs/heads/${branch}`);
    for (const w of branch.match(/(?<![a-z0-9])w\d{3,}(?!\d)/gi) ?? []) requests.add(w.toLowerCase());
  }
  let same = 0;
  for (const ref of requests.size ? remote.refs.keys() : [])
    if (same < SAME_REQUEST && ref.startsWith('refs/heads/') && !out.has(ref) && ref.match(/(?<![a-z0-9])w\d{3,}(?!\d)/gi)?.some((w) => requests.has(w.toLowerCase()))) {
      out.add(ref);
      same++;
    }
  if (remote.trunk) out.add(remote.trunk);
  return [...out].filter((ref) => remote.refs.has(ref));
}

/**
 * How long a delete's check goes on to further commits: well below the 10 min the portal waits for the answer (server/machines.ts
 * deleteLightFolder), so the refusal arrives and names its cause (w11250: beast's agent17 was only ever "did not answer").
 */
export const CHECK_MS = 5 * 60_000;
const NO_TIME = 'the check ran out of time before it had seen to every commit';
/** When a check that starts now is out of time, by a clock nobody sets. */
const checkUntil = (ms = CHECK_MS): number => performance.now() + ms;
const outOfTime = (git: GitRun): boolean => git.until !== undefined && performance.now() >= git.until;

/** Those of `shas` that `by` holds, asked in one call: one each took minutes on a slow computer. Undefined when git could not say. */
async function heldBy(repo: string, git: GitRun, shas: string[], by: string[]): Promise<Set<string> | undefined> {
  if (!by.length) return new Set();
  if (shas.length > SHAS_AT_ONCE) return undefined;
  const r = await git(repo, ['rev-list', ...shas, '--not', ...by.slice(0, SHAS_AT_ONCE)], { GIT_NO_LAZY_FETCH: '1' });
  if (r.code !== 0) return undefined;
  const lacks = new Set(lines(r.stdout));
  return new Set(shas.filter((sha) => !lacks.has(sha)));
}

/**
 * Which of `shas` a tip of `tips` holds, and which tip (the first of them that does), and those of `tips` the others lead down to, the newest first: read
 * from one list of the clone's commits, where two calls for each commit took minutes (w11250: a bare clone with 149 unlisted
 * branches). git confirms what is held. Undefined when git could not say.
 */
async function holders(repo: string, git: GitRun, shas: string[], tips: string[]): Promise<{ by: Map<string, string>; below: string[] } | undefined> {
  const r = await git(repo, ['rev-list', '--parents', '--all'], { GIT_NO_LAZY_FETCH: '1' });
  if (r.code !== 0) return undefined;
  const parents = new Map<string, string[]>();
  for (const l of lines(r.stdout)) {
    const [sha, ...up] = l.split(' ');
    parents.set(sha!, up);
  }
  if (!shas.every((sha) => parents.has(sha))) return undefined;
  /** Marks what `from` leads down to and is not marked yet. */
  const walk = (from: string, marked: Map<string, string>): void => {
    const next = [from];
    for (let sha = next.pop(); sha; sha = next.pop()) {
      if (marked.has(sha) || !parents.has(sha)) continue;
      marked.set(sha, from);
      next.push(...parents.get(sha)!);
    }
  };
  const under = new Map<string, string>();
  for (const tip of tips) walk(tip, under);
  const by = new Map(shas.flatMap((sha) => (under.has(sha) ? [[sha, under.get(sha)!] as const] : [])));
  const held = [...by.keys()];
  for (let i = 0; i < held.length; i += SHAS_AT_ONCE) {
    const some = held.slice(i, i + SHAS_AT_ONCE);
    if (!(await allHeldBy(repo, git, some, [...new Set(some.map((sha) => by.get(sha)!))]))) return undefined;
  }
  const above = new Map<string, string>();
  for (const sha of shas) if (!by.has(sha)) walk(sha, above);
  const known = new Set(tips);
  return { by, below: [...parents.keys()].filter((sha) => above.has(sha) && known.has(sha)) };
}

/** Whether `by` holds all of `shas`. */
async function allHeldBy(repo: string, git: GitRun, shas: string[], by: string[]): Promise<boolean> {
  const r = by.length ? await git(repo, ['rev-list', '--count', ...shas, '--not', ...by.slice(0, SHAS_AT_ONCE)], { GIT_NO_LAZY_FETCH: '1' }) : undefined;
  return r?.code === 0 && r.stdout.trim() === '0';
}

/**
 * Tells which commits only the row number scan brought into `repo` (w11492): one that a ref of the scan names, where neither it
 * nor anything it leads down to, `known` left out, was made or checked out here. What was is told by every other ref, each HEAD
 * and the reflogs of HEAD and the branches: a commit made here and amended since is in those alone. In doubt it is no such commit.
 * That GitHub has it is for the caller to ask: the name of a ref proves nothing.
 */
function scannedOnly(repo: string, git: GitRun, known: string[]): (sha: string) => Promise<boolean> {
  const read = async (): Promise<{ scanned: Set<string>; here: Set<string> } | undefined> => {
    const refs = await git(repo, ['for-each-ref', '--format=%(objectname)', SCANNED]);
    const scanned = new Set(refs.code === 0 ? lines(refs.stdout) : []);
    if (!scanned.size) return undefined;
    const trees = await git(repo, ['worktree', 'list', '--porcelain']);
    // A linked worktree's HEAD has a reflog of its own: `--reflog` reads those too, and the remotes' (more than is needed).
    const linked = lines(trees.stdout).filter((l) => l.startsWith('worktree ')).length > 1;
    const made = await git(repo, ['log', '-g', '--format=%H', 'HEAD', '--branches', '--']);
    // No reflog, as in a bare clone: nothing tells what was made here.
    if (trees.code !== 0 || made.code !== 0 || !made.stdout.trim()) return undefined;
    const not = ['--not', ...known.slice(0, SHAS_AT_ONCE)];
    const own = await git(repo, ['rev-list', ...[...NOT_OWN, SCANNED].map((p) => `--exclude=${p}${p.endsWith('/') ? '*' : ''}`), '--all', ...(linked ? ['--reflog'] : []), ...not], { GIT_NO_LAZY_FETCH: '1', GIT_REF_PARANOIA: '1' });
    return own.code === 0 ? { scanned, here: new Set([...lines(made.stdout), ...lines(own.stdout)]) } : undefined;
  };
  let was: ReturnType<typeof read> | undefined;
  return async (sha) => {
    const x = await (was ??= read());
    if (!x?.scanned.has(sha)) return false;
    const r = await git(repo, ['rev-list', sha, '--not', ...known.slice(0, SHAS_AT_ONCE)], { GIT_NO_LAZY_FETCH: '1' });
    return r.code === 0 && !lines(r.stdout).some((c) => x.here.has(c));
  };
}

/**
 * Which of `shas` GitHub has on a branch or pull request now (w11250), those that `known` or another already holds left out.
 * One that only a scan brought here (`scannedOnly`) and that GitHub has at all is no work of this folder, so it is among them too.
 * `why`: it could not be asked about them all. One it has on none it was led to counts as unsaved, so then its own limits are no doubt.
 */
async function savedOnGithub(repo: string, git: GitRun, shas: string[], known: string[], remotes: Listed[]): Promise<{ saved: string[]; why?: string }> {
  const saved: string[] = [];
  const on = remotes.filter((r) => r.slug);
  if (!git.github || !on.length) return { saved };
  let calls = 0;
  const ask: AskGithub = (p) => {
    calls++;
    return git.github!(p);
  };
  let asked = 0;
  let missing = false;
  let further = false;
  let held = await heldBy(repo, git, shas, known);
  let heldFor = 0;
  const scanned = scannedOnly(repo, git, known);
  const refsWith = refsHolding(repo, git);
  for (const [i, sha] of shas.entries()) {
    if (held && heldFor < saved.length) {
      held = await heldBy(repo, git, shas.slice(i), [...saved, ...known]);
      heldFor = saved.length;
    }
    if (held ? held.has(sha) : !outOfTime(git) && (await allHeldBy(repo, git, [sha], [...saved, ...known]))) continue;
    if (cameFromGithub(sha) && (await scanned(sha))) {
      saved.push(sha);
      continue;
    }
    if (asked >= MAX_COMMITS || calls >= MAX_CALLS) return { saved, ...(missing ? {} : { why: `there are more commits than GitHub is asked about at one check; ${GITHUB_LATER}` }) };
    // What GitHub said is kept, so the next check gets further. One that got no further would not end by itself.
    if (outOfTime(git)) return { saved, why: further ? `${NO_TIME}; ${GITHUB_LATER}` : NO_TIME };
    const before = calls;
    let has = false;
    for (const r of on) {
      const start = calls;
      const a = await onGithub(ask, r.slug!, sha, r.refs, () => likelyRefs(refsWith, sha, r));
      // What stops one question stops the next.
      if (a.why) return { saved, why: `GitHub could not be asked: ${a.why}` };
      if (!a.saved) continue;
      further ||= calls > start;
      git.relied?.(repo, a.tip);
      saved.push(sha);
      has = true;
      break;
    }
    if (!has && cameFromGithub(sha) && (await scanned(sha))) {
      further ||= calls > before;
      saved.push(sha);
      has = true;
    }
    missing ||= !has;
    // One known from before costs no call, so a later check gets further.
    if (calls > before) asked++;
  }
  return { saved };
}

/** How long savedScans goes on to further commits: a clean-up pass has 5 minutes for all its clones. What GitHub said by then is kept. */
const SCANS_MS = 60_000;

/**
 * The pull request heads ffu's row number scan keeps in `repo` that are no work of it, by the rule above (w11492), for a check with a count of
 * its own (w11496, closedCloneRescue.ts): those a network remote lists now, and those `savedOnGithub` finds. `why`: not all could be asked about.
 */
export async function savedScans(repo: string, git: GitRun = realGit): Promise<{ saved: string[]; why?: string }> {
  git = Object.assign(noRewrites(git), { until: git.until ?? checkUntil(SCANS_MS) });
  const refs = await git(repo, ['for-each-ref', '--format=%(objectname) %(objecttype) %(refname)']);
  if (refs.code !== 0) return { saved: [], why: 'its refs could not be read' };
  const rows = lines(refs.stdout).map((l) => l.split(' ')).filter((r) => r[1] === 'commit');
  const scans = [...new Set(rows.filter((r) => r[2]?.startsWith(SCANNED)).map((r) => r[0]!))];
  if (!scans.length) return { saved: [] };
  const remotes = await git(repo, ['remote']);
  if (remotes.code !== 0) return { saved: [], why: 'its remotes could not be read' };
  const there: Listed[] = [];
  for (const name of lines(remotes.stdout)) {
    const url = await git(repo, ['remote', 'get-url', name]);
    if (url.code !== 0 || !isNetworkRemote(url.stdout.trim())) continue;
    const now = await git(repo, ['ls-remote', '--symref', name]);
    if (now.code !== 0) return { saved: [], why: `its remote ${name} did not answer` };
    there.push(listedBy(name, url.stdout.trim(), now.stdout));
  }
  const listed = new Set(there.flatMap((r) => [...r.refs.values()]));
  const known = [...new Set(rows.map((r) => r[0]!))].filter((sha) => listed.has(sha));
  const asked = await savedOnGithub(repo, git, scans.filter((sha) => !listed.has(sha)), known, there);
  return { ...asked, saved: [...scans.filter((sha) => listed.has(sha)), ...asked.saved] };
}

/**
 * What in `dir` its remotes lack, one line per repository, or [] when nothing: uncommitted or untracked files, what
 * `notOnRemotesNow` finds, a stash. A repository git cannot read counts as holding work (a delete then refuses). `over`: as for
 * `onlyHere`. `walked`: the caller asks `onlyHere` too, which looks at the commits. `placed`: gets the findings that may be only
 * a repository inside another. `only`: these repositories instead of those a scan finds.
 */
export async function unsavedWork(dir: string, git: GitRun = realGit, over?: Unsaved, walked = !!over, placed?: Placed, only?: string[]): Promise<string[]> {
  git = noRewrites(git);
  const found: string[] = [];
  const stores: Stores = new Map();
  const scan = only ? { repos: only, unsure: [] } : scanRepos(dir);
  // `walked` goes with onlyHere, whose walk has no depth and finds the clones and unreadable folders itself.
  if (!walked) for (const d of scan.unsure) found.push(`${path.relative(dir, d) || '.'}: could not be searched to the end for clones (too deep or unreadable)`);
  for (const repo of scan.repos) {
    const rel = path.relative(dir, repo) || '.';
    const status = await git(repo, ['status', '--porcelain', '--untracked-files=normal', '-z']);
    if (status.code !== 0) {
      found.push(`${rel}: git could not read it (${(status.stderr || status.stdout).trim().split('\n')[0] || `exit ${status.code}`})`);
      if (over) over.unchecked = true;
      continue;
    }
    const why: string[] = [];
    const entries = statusEntries(status.stdout);
    const changed = !over ? entries : isEmptied(repo, entries) ? [] : await withoutLeftovers(repo, git, entries);
    if (changed.length) why.push(`${changed.length} uncommitted or untracked file(s)`);
    if (over) over.files = over.files.concat(changed.map((e) => path.join(path.relative(dir, repo), e.slice(3))));
    if (!walked) why.push(...(await notOnRemotesNow(repo, git, undefined, stores)));
    const stash = await git(repo, ['stash', 'list']);
    if (stash.code !== 0) {
      why.push('its stashes could not be read');
      if (over) over.unchecked = true;
    } else if (stash.stdout.trim()) why.push(`${stash.stdout.trim().split('\n').length} stash entr(ies)`);
    if (why.length) found.push(`${rel}: ${why.join(', ')}`);
    if (why.length === 1 && changed.length && changed.every((e) => /^\?\? .*\/$/s.test(e))) placed?.lines.set(found.at(-1)!, changed.map((e) => ({ repo, at: path.resolve(repo, e.slice(3)) })));
  }
  return found;
}

/** Names an install or the system makes again wherever they are: a retired folder may lose them. */
const REBUILT = new Set(['node_modules', '.cargo', '.rustup', '.venv', 'venv', '__pycache__', '.pytest_cache', '.DS_Store', 'Thumbs.db', 'desktop.ini']);
/** Whether `name` is a folder or file that nothing is lost with: a tool makes it again. */
export const rebuiltName = (name: string): boolean => REBUILT.has(name);
/** Build caches where git ignores them. What a worker saved goes at their top (target/bench.csv): a data file there keeps the folder. */
const CACHES = new Set(['target', 'Library', '.cache', '.vite', '.turbo', 'test-results', 'playwright-report']);
/** Build output where git ignores the whole folder; a note, a secret or a data file in one still keeps it. */
const OUTPUT = new Set(['dist', 'build', 'Temp']);
/** Output whose own files are data files, so only a note or a secret in one keeps it. */
const DATA_OUTPUT = new Set(['obj', 'coverage']);
/** What cargo and other tools put in a cache of theirs (https://bford.info/cachedir/), so a cache outside a repository is known. */
const CACHE_TAG = 'CACHEDIR.TAG';
/** Cargo's own clones of dependencies, never a worker's. */
export const TOOL_HOMES = new Set(['.cargo', '.rustup']);
/** What cargo and rustup keep in their homes and make again: their own clones, downloads, programs and state. */
const TOOL_OWN = /^(registry|git|bin|toolchains|downloads|update-hashes|advisory-dbs?|env(\..+)?|settings\.toml|\.crates2?\.(toml|json)|\.(package|global)-cache.*)$/;
const handMade = (name: string): boolean => /^\.env|\.(md|patch|diff|pem|key)$/i.test(name);
export const dataFile = (name: string): boolean => handMade(name) || (!name.startsWith('.') && /\.(json|jsonl|csv|tsv|txt|log|zip|gz|7z|db|sqlite|sav|save|sh|ps1|py)$/i.test(name));
/** What `prepareInbox` writes: an attachment's copy (fetched again by its id) and the folder's .gitignore. */
const inboxCopy = (name: string): boolean => name === '.gitignore' || (name[16] === '-' && ATTACHMENT_ID.test(name.slice(0, 16)));

interface Found {
  /** Files in no repository. */
  loose: string[];
  /** Repositories `scanRepos` does not list: submodules, clones inside a clone or deep in build output. */
  hidden: string[];
  /** A folder in it could not be read. */
  unread?: true;
  /** Those folders. Apart from `loose`: a file may have any name (w11706). */
  unreadable?: string[];
}

/**
 * Walks all of `dir`, repositories and build output too, for what no check of its `repos` would see. Asynchronous, so a cargo
 * target of 100,000 files does not hold the daemon's loop. Each list stops at `max`. Outside repositories it also names what is
 * not the tool's own in a `.cargo` or `.rustup`, and what somebody saved in a tagged cache (w10897), a node_modules or a venv (w11706).
 */
export async function looseFiles(dir: string, repos: string[], max = 5, leftover: (name: string, p: string) => boolean = () => false): Promise<Found> {
  const known = new Set(repos);
  const f: Found = { loose: [], hidden: [] };
  const add = (list: string[], p: string) => void (list.length < max && list.push(path.relative(dir, p) || '.'));
  const saved = new Set<string>();
  const walk = async (d: string, covered: boolean, inRepo = false, home = false): Promise<void> => {
    let names: fs.Dirent[];
    try {
      names = await fs.promises.readdir(d, { withFileTypes: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || stillListed(d)) {
        add((f.unreadable ??= []), d);
        f.unread = true;
      }
      return;
    }
    const has = (n: string) => names.some((x) => x.name === n);
    const tagged = has(CACHE_TAG);
    const isRepo: boolean = has('.git') || (has('HEAD') && has('objects') && has('refs'));
    if (isRepo && !known.has(d)) add(f.hidden, d);
    if (!inRepo && !isRepo && !home && (tagged || REBUILT.has(path.basename(d)))) {
      // What cannot be read in it, the walk below comes to and says.
      for (const n of await savedInBuildFolder(d).catch(() => [])) {
        const p = path.join(d, n);
        if (saved.has(p) || leftover(path.basename(p), p)) continue;
        saved.add(p);
        add(f.loose, p);
      }
    }
    for (const n of names) {
      if (f.loose.length >= max || f.hidden.length >= max) return;
      const p = path.join(d, n.name);
      if (n.name === '.git' || (home && TOOL_OWN.test(n.name))) continue;
      if (TOOL_HOMES.has(n.name)) {
        // Read, so an unreadable one keeps the folder, and a worker's clone in it is found; the tool's own parts are not.
        if (n.isDirectory()) await walk(p, true, inRepo || isRepo, true);
        continue;
      }
      const free = !inRepo && !isRepo;
      if (free && n.isFile() && tagged && n.name !== CACHE_TAG && dataFile(n.name) && !toolFile(n.name)) {
        if (!saved.has(p) && !leftover(n.name, p)) add(f.loose, p);
        continue;
      }
      const known = (home && free ? n.name === 'tmp' : covered) || isRepo || tagged || REBUILT.has(n.name) || (d === path.join(dir, INBOX_DIR) && inboxCopy(n.name));
      if (n.isDirectory()) await walk(p, known, inRepo || isRepo);
      else if (!known && !leftover(n.name, p)) add(f.loose, p);
    }
  };
  await walk(dir, false);
  return f;
}

/** Loose files and unreadable folders as one list for a person. */
const withUnreadable = (loose: string[], unreadable: string[] = []): string[] => [...loose, ...unreadable.map((d) => `${d} (unreadable)`)];

/** The ignored files `git status --ignored -z` lists that nothing builds again. */
async function ignoredKept(repo: string, status: string): Promise<string[]> {
  const kept: string[] = [];
  for (const f of status.split('\0').filter((l) => l.startsWith('!! ')).map((l) => l.slice(3))) {
    const parts = f.split('/').filter(Boolean);
    if (parts.some((n) => REBUILT.has(n)) || /\.(tsbuildinfo|pyc)$/.test(f)) continue;
    const cache = parts.findIndex((n) => CACHES.has(n));
    if (cache >= 0) {
      if (!f.endsWith('/')) {
        if (cache === parts.length - 2 && dataFile(parts.at(-1)!) && !toolFile(parts.at(-1)!)) kept.push(f);
      } else if (cache === parts.length - 1) {
        const top = await fs.promises.readdir(path.join(repo, f), { withFileTypes: true }).catch(() => undefined);
        if (!top) kept.push(`${f} (unreadable)`);
        else {
          const saved = await savedInBuildFolder(path.join(repo, f)).catch(() => ['(unreadable)']);
          kept.push(...[...new Set([...top.filter((n) => !n.isDirectory() && dataFile(n.name) && !toolFile(n.name)).map((n) => n.name), ...saved])].map((n) => `${f}${n}`));
        }
      }
      continue;
    }
    const output = parts.some((n) => OUTPUT.has(n));
    if (!f.endsWith('/') || !(output || parts.some((n) => DATA_OUTPUT.has(n)))) {
      kept.push(f);
      continue;
    }
    const made = output ? dataFile : handMade;
    const inside = await fs.promises.readdir(path.join(repo, f), { recursive: true }).catch(() => undefined);
    if (!inside) kept.push(`${f} (unreadable)`);
    else kept.push(...inside.filter((n) => made(path.basename(n)) && !n.split(/[\\/]/).some((x) => REBUILT.has(x))).map((n) => `${f}${n}`));
  }
  return kept;
}

/** Commits given to one git call: Windows takes 32,767 characters of command line. */
const SHAS_AT_ONCE = 300;

/** What a check has asked the remotes about already, by the git folder that a clone and its linked worktrees share. */
type Stores = Map<string, Set<string>>;

/** What of `repo` its network remotes do not have NOW, or []: commits, replace refs, and what refs to anything else name (an annotated tag, a file). */
async function notOnRemotesNow(repo: string, git: GitRun, over?: Unsaved, stores?: Stores): Promise<string[]> {
  const texts: string[] = [];
  const replaces: string[] = [];
  const why = await commitsNotOnRemotes(repo, git, texts, replaces, over, stores);
  // Apart from the commits: `over.made` dates those only.
  return [
    ...(why ? [why] : []),
    ...(texts.length ? [`${texts.length} tag(s) with a text of their own, or refs to a file, its remotes do not have now: ${texts.slice(0, 5).join(', ')}`] : []),
    ...(replaces.length ? [`${replaces.length} replace ref(s) its remotes do not have now: ${replaces.slice(0, 5).join(', ')}`] : []),
  ];
}

/**
 * Why `repo`'s commits are not all on its network remotes as those are NOW, or undefined when they are. A remote-tracking ref
 * is not believed by itself (a branch deleted unmerged leaves one behind): a commit counts as pushed when a tip that a remote
 * lists now holds it. The default branch as last fetched is such a copy too: it counts once it is shown to be part of the listed
 * one (w11250: it may have been forced back since, or come from another store). Every ref of its own counts as work, as branches do.
 * `texts` gets the refs whose object is no commit and is on no remote: a saved commit does not save those (w11285).
 * `replaces` gets replace refs (`refs/replace/*`) that no network remote lists with the same target object (w11424).
 */
async function commitsNotOnRemotes(repo: string, git: GitRun, texts: string[], replaces: string[], over?: Unsaved, stores?: Stores): Promise<string | undefined> {
  const unread = 'its commits could not be compared with its remotes';
  const unchecked = (why: string): string => {
    if (over) over.unchecked = true;
    return why;
  };
  const head = await git(repo, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  const remotes = await git(repo, ['remote']);
  const own = await textRefs(repo, git);
  const commits = await ownCommits(repo, git);
  const tracked = await git(repo, ['for-each-ref', '--format=%(objectname)', 'refs/remotes']);
  if ((head.code !== 0 && head.code !== 1) || remotes.code !== 0 || !own || !commits || tracked.code !== 0) return unchecked(unread);
  const all = [...new Set([...commits, ...(head.code === 0 ? [head.stdout.trim()] : [])])];
  // A clone and its linked worktrees have the same refs: what was found there is said once, or was nothing.
  const shared = stores && (await git(repo, ['rev-parse', '--git-common-dir']));
  if (shared?.code === 0 && shared.stdout.trim()) {
    const store = path.resolve(repo, shared.stdout.trim());
    const was = stores!.get(store);
    const here = [...all, ...own.map((x) => `${x.ref} ${x.object}`)];
    if (was && here.every((x) => was.has(x))) return undefined;
    stores!.set(store, new Set([...(was ?? []), ...here]));
  }
  const listed = new Set<string>();
  const there: Listed[] = [];
  /** Each default branch as last fetched (`at`) and as listed now. */
  const trunks: { at: string; now?: string; on: Listed }[] = [];
  const tips: { now: string; name: string }[] = [];
  for (const name of lines(remotes.stdout)) {
    const url = await git(repo, ['remote', 'get-url', name]);
    if (url.code !== 0 && over) return unchecked(`the address of its remote ${name} could not be read`);
    if (url.code !== 0 || !isNetworkRemote(url.stdout.trim())) continue;
    const refs = await git(repo, ['ls-remote', '--symref', name]);
    if (refs.code !== 0) return unchecked(`its remote ${name} did not answer`);
    there.push(listedBy(name, url.stdout.trim(), refs.stdout));
    for (const l of lines(refs.stdout)) {
      const main = /^ref: refs\/heads\/(\S+)\s+HEAD$/.exec(l)?.[1];
      if (!main) {
        listed.add(l.split(/\s/)[0]!);
        continue;
      }
      const at = await git(repo, ['rev-parse', '--verify', '--quiet', `refs/remotes/${name}/${main}`]);
      const now = lines(refs.stdout).find((x) => x.endsWith(`\trefs/heads/${main}`))?.split(/\s/)[0];
      if (at.code === 0) trunks.push({ at: at.stdout.trim(), on: there.at(-1)!, ...(now ? { now } : {}) });
      if (now) tips.push({ now, name });
    }
  }
  for (const r of own) {
    if (r.replace) {
      if (there.some((remote) => remote.refs.get(r.ref) === r.object)) git.relied?.(repo, r.object);
      else replaces.push(r.ref);
    } else if (listed.has(r.object)) git.relied?.(repo, r.object);
    else texts.push(r.ref);
  }
  for (const sha of all) if (listed.has(sha)) git.relied?.(repo, sha);
  let mine = all.filter((sha) => !listed.has(sha));
  if (!mine.length) return undefined;
  // Why there may be less missing than was found.
  let doubt: string | undefined;
  let known = [...new Set([...trunks.map((t) => t.at), ...commits, ...lines(tracked.stdout)])].filter((sha) => listed.has(sha));
  // More than one call takes (a clone that fetched every pull request, w10897): git tells which of them are about each of `mine`.
  const trunksListed = trunks.map((t) => t.at).filter((sha) => listed.has(sha));
  const many = known.length > SHAS_AT_ONCE;
  const graph = many ? await holders(repo, git, mine, [...new Set([...trunksListed, ...known])]) : undefined;
  if (graph) {
    for (const tip of graph.by.values()) git.relied?.(repo, tip);
    mine = mine.filter((sha) => !graph.by.has(sha));
    if (!mine.length) return undefined;
    known = [...new Set([...trunksListed, ...graph.below, ...known])];
  } else if (known.length > SHAS_AT_ONCE && mine.length <= SHAS_AT_ONCE) {
    const those = async (how: '--contains' | '--merged', sha: string): Promise<string[]> => {
      const r = await git(repo, ['for-each-ref', how, sha, '--format=%(objectname)'], { GIT_NO_LAZY_FETCH: '1' });
      return r.code === 0 ? lines(r.stdout).filter((x) => listed.has(x)) : [];
    };
    const left: string[] = [];
    const below = new Set<string>();
    for (const sha of mine) {
      if (outOfTime(git)) {
        doubt ??= NO_TIME;
        left.push(sha);
        continue;
      }
      const holds = (await those('--contains', sha))[0];
      if (holds) git.relied?.(repo, holds);
      else {
        left.push(sha);
        for (const x of await those('--merged', sha)) below.add(x);
      }
    }
    mine = left;
    if (!mine.length) return undefined;
    known = [...new Set([...trunksListed, ...below, ...known])];
  }
  known = known.slice(0, SHAS_AT_ONCE);
  for (const sha of known) git.relied?.(repo, sha);
  const accounted = async (by: string[], g = git): Promise<boolean> => {
    const more = by.length ? await g(repo, ['rev-list', '--count', ...mine, '--not', ...by.slice(0, SHAS_AT_ONCE)]) : undefined;
    return more?.code === 0 && more.stdout.trim() === '0';
  };
  let unproven = trunks.filter((t) => !listed.has(t.at));
  const prove = (t: (typeof trunks)[number]): void => {
    unproven = unproven.filter((x) => x !== t);
    known.unshift(t.at);
    git.relied?.(repo, t.now!);
  };
  if (mine.length <= SHAS_AT_ONCE) {
    if (await accounted(known)) return undefined;
    for (const t of unproven) {
      if (!t.now) continue;
      const here = await git(repo, ['merge-base', '--is-ancestor', t.at, t.now], { GIT_NO_LAZY_FETCH: '1' });
      const a: { saved: boolean; why?: string } = here.code === 0 ? { saved: true } : git.github && t.on.slug ? await onGithub(git.github, t.on.slug, t.at, new Map([['refs/heads/trunk', t.now]]), ['refs/heads/trunk'], false) : { saved: false };
      if (a.saved) prove(t);
      else if (a.why) doubt = `GitHub could not be asked: ${a.why}`;
    }
    if (await accounted(known)) return undefined;
    // `mine` has the newest first, and one that is saved answers for those below it.
    // GitHub says whether a branch holds a commit, where a shallow clone could tell only from history it lacks.
    if (!doubt) {
      const asked = await savedOnGithub(repo, git, mine, known, there);
      known.unshift(...asked.saved);
      if (asked.saved.length && (await accounted(known))) return undefined;
      doubt = asked.why;
    }
  }
  // Without `over` only a copy of the default branch not yet shown to be part of it needs the newest one.
  const needed = over ? tips : tips.filter((t) => unproven.some((u) => u.now === t.now));
  const trunk = needed.length && mine.length <= SHAS_AT_ONCE ? await newestTrunks(repo, git, needed) : undefined;
  // From here git also sees the trunks' commits, which the clone itself never gets.
  const g = trunk?.git ?? git;
  try {
    for (const sha of trunk?.has ?? []) {
      known.unshift(sha);
      git.relied?.(repo, sha);
    }
    for (const t of unproven) if (t.now && trunk?.has.includes(t.now) && (await g(repo, ['merge-base', '--is-ancestor', t.at, t.now], { GIT_NO_LAZY_FETCH: '1' })).code === 0) prove(t);
    if (trunk?.has.length && (await accounted(known, g))) return undefined;
    if (trunk && needed.some((t) => canFetchFrom(t.name) && !trunk.has.includes(t.now))) doubt ??= 'the newest commit of its default branch could not be read';
    if (over && mine.length <= SHAS_AT_ONCE) {
      const left: string[] = [];
      const seen = await heldBy(repo, g, mine, known);
      const held = seen?.size && (await allHeldBy(repo, g, [...seen], known)) ? seen : undefined;
      const inputs = inputsIn(repo, g);
      let further = false;
      for (const sha of mine) {
        // A saved one needs no comparison, which downloads files: a folder with many outlasted the portal's wait at every sweep.
        if (held ? held.has(sha) : !outOfTime(git) && seen?.size !== 0 && (await allHeldBy(repo, g, [sha], known))) continue;
        if (outOfTime(git)) {
          // As with what GitHub said: the next check gets further. One that only compared again what moved would not end by itself.
          doubt ??= further ? `${NO_TIME}; ${GITHUB_LATER}` : NO_TIME;
          left.push(sha);
          continue;
        }
        const before = comparedEver(sha);
        if (!(await addsNothing(repo, g, sha, trunk?.has ?? [], inputs, () => (doubt ??= 'its changes could not be compared with its default branch')))) left.push(sha);
        further ||= !before && comparedEver(sha);
      }
      mine = left;
    }
    if (!mine.length) return undefined;
    if (mine.length > SHAS_AT_ONCE) {
      const why = `${mine.length} branches, tags and other refs its remotes do not list`;
      return many && !graph ? unchecked(`${why} (${outOfTime(git) ? NO_TIME : unread})`) : why;
    }
    const by = known.slice(0, SHAS_AT_ONCE);
    const range = [...mine, ...(by.length ? ['--not', ...by] : [])];
    const r = await g(repo, ['rev-list', '--count', ...range]);
    if (r.code !== 0 || !/^\d+$/.test(r.stdout.trim())) return unchecked(unread);
    const n = Number(r.stdout.trim());
    if (!n) return undefined;
    if (over) {
      over.commitCount += n;
      const log = await g(repo, ['log', '-n', '20', '--format=%h %s', ...range]);
      over.commits.push(...lines(log.stdout).map((l) => `${path.basename(repo)} ${l}`));
      const made = await commitsMade(repo, g, range, n);
      if (made) over.made.push(made);
    }
    const why = `${n} commit(s) its remotes do not have now`;
    return doubt ? unchecked(`${why} (${doubt})`) : why;
  } finally {
    await trunk?.done();
  }
}

/**
 * When the first and the last of the `n` commits `range` names were made (a rebase or an amend, maybe by a later worker, moves
 * only a commit's committer date, so the first counts from the author's), or undefined when that does not say who was in the
 * folder then: one is older than the clone, so it was made elsewhere, or git or the disk did not tell.
 */
async function commitsMade(repo: string, git: GitRun, range: string[], n: number): Promise<{ from: number; to: number } | undefined> {
  const log = await git(repo, ['log', '--format=%at %ct', ...range]);
  const at = lines(log.stdout).map((l) => l.split(' ').map((x) => Number(x) * 1000));
  if (log.code !== 0 || at.length !== n || !at.flat().every((t) => t > 0)) return undefined;
  const from = at.flat().reduce((a, b) => Math.min(a, b));
  try {
    const cloned = fs.statSync(path.join(repo, '.git')).birthtimeMs;
    return cloned > 0 && from >= Math.floor(cloned / 1000) * 1000 ? { from, to: at.flat().reduce((a, b) => Math.max(a, b)) } : undefined;
  } catch {
    return undefined;
  }
}

/** w11147: a clone's fetch from a remote that ran out of time is not started again for this long: it would only run out again. */
export const FETCH_AGAIN_MS = 6 * 60 * 60_000;
const tooLong = new Map<string, number>();
/** The clone itself, not its path: a light folder's path is used again by a later clone. */
const cloneKey = (repo: string, name: string): string => {
  let born = 0;
  try {
    born = fs.statSync(path.join(repo, '.git')).birthtimeMs;
  } catch {
    // no .git to date: its path alone
  }
  return `${repo}\0${born}\0${name}`;
};

/**
 * Whether a remote of this name can be given to `git fetch` and in a `-c remote.<name>.<key>=<value>` (w11285: `my+fork` can). Not
 * one git could read as an option, one with a `=`, where git would end the key, or one git itself makes no remote of.
 */
export const canFetchFrom = (name: string): boolean => !/^-|[=\s\p{Cc}~^:?*[\\]/u.test(name) && name !== '';

/**
 * The newest commit of each of `tips`' default branches, for a look that needs it: `has` are those that could be read, and `git`
 * reads them. The clone gets nothing (w11250): commits alone (`--filter=tree:0`, w11147: 7 MB of ffu, where the files of what
 * a shallow clone lacks were 637 MB) go to a folder of their own beside the clone's packs, and so does what git then reads of
 * them, a tree and the files it compares. `done` deletes it, however the look ended; what a helper still holds open then,
 * machine/gitLeftFiles.ts finds later. The promisor keys are given on the command line, so the clone's config stays as it is.
 */
async function newestTrunks(repo: string, git: GitRun, tips: { now: string; name: string }[]): Promise<{ has: string[]; git: GitRun; done: () => Promise<void> }> {
  let scratch: string | undefined;
  let dated: (() => Promise<void>) | undefined;
  const done = async (): Promise<void> => {
    if (scratch) await removeTree(scratch).then(dated).catch(() => undefined);
  };
  const has: string[] = [];
  const names = [...new Set(tips.map((t) => t.name))].filter(canFetchFrom);
  const keys = names.map((n) => cloneKey(repo, n));
  const late = (): boolean => keys.some((k) => Date.now() < (tooLong.get(k) ?? 0));
  try {
    const dir = gitFolderOf(repo);
    const objects = dir && objectsOf(path.resolve(dir));
    if (!objects || isLink(objects)) return { has, git, done };
    // w11679: this look is no write of the worker's, and one made meanwhile has a date of its own further in.
    const was = await fs.promises.stat(objects);
    dated = () => fs.promises.utimes(objects, was.atime, was.mtime);
    scratch = await fs.promises.mkdtemp(path.join(objects, FETCH_DIR));
    const env = { GIT_OBJECT_DIRECTORY: scratch, GIT_ALTERNATE_OBJECT_DIRECTORIES: objects };
    const conf = [...DOWNLOAD_LIMITS, '-c', 'gc.auto=0', '-c', 'maintenance.auto=false', '-c', 'fetch.writeCommitGraph=false'];
    // With these git downloads what it misses. A git before 2.45 does not know GIT_NO_LAZY_FETCH, so a look that must not download goes without them too.
    const lazy = names.flatMap((n) => ['-c', `remote.${n}.promisor=true`, '-c', `remote.${n}.partialclonefilter=tree:0`]);
    const g: GitRun = async (cwd, args, more) => {
      // After a download that ran out of time git may read only what is here.
      const here = late() || !!more?.GIT_NO_LAZY_FETCH;
      const r = await git(cwd, [...conf, ...(here ? [] : lazy), ...args], { ...env, ...(here ? { GIT_NO_LAZY_FETCH: '1' } : {}), ...more });
      if (r.timedOut && !here) for (const k of keys) tooLong.set(k, Date.now() + FETCH_AGAIN_MS);
      return r;
    };
    for (const { now, name } of tips) {
      const there = async () => (await g(repo, ['cat-file', '-e', `${now}^{commit}`], { GIT_NO_LAZY_FETCH: '1' })).code === 0;
      if (!(await there()) && names.includes(name) && !late()) await g(repo, ['fetch', '--quiet', '--filter=tree:0', '--no-tags', '--no-write-fetch-head', '--no-auto-maintenance', name, now]);
      if (await there()) has.push(now);
    }
    return { has, git: g, done };
  } catch {
    await done();
    return { has: [], git, done };
  }
}

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * Whether merging `sha` into one of `trunks` would change no file there: its work is in the trunk, as after a squash merge
 * whose branch was deleted. A conflict, or a change the trunk later took back, is not that, nor is a branch whose own later
 * commit took a file's change out again: the change is then in no trunk. What an earlier check found for the same `inputs` is
 * not worked out again (machine/comparedWithTrunk.ts); what git could not tell is never kept.
 */
async function addsNothing(repo: string, git: GitRun, sha: string, trunks: string[], inputs: InputsOf, failed: () => void): Promise<boolean> {
  for (const trunk of trunks) {
    const from = await inputs(sha, trunk);
    const before = from && comparedBefore(sha, from.digest);
    if (before) return true;
    if (before === false) continue;
    let told = true;
    const untold = (): void => {
      told = false;
      failed();
    };
    const tree = await git(repo, ['rev-parse', '--verify', '--quiet', `${trunk}^{tree}`]);
    if ((await git(repo, ['merge-base', trunk, sha])).code === 1) continue;
    // No attributes: a merge driver of the machine's own could drop a change.
    const merged = await git(repo, [`--attr-source=${EMPTY_TREE}`, 'merge-tree', '--write-tree', trunk, sha]);
    // 1 is a conflict; 129 a git too old for it (before 2.41), where the commit counts.
    if (tree.code !== 0 || ![0, 1, 129].includes(merged.code)) untold();
    const inTrunk = tree.code === 0 && merged.code === 0 && merged.stdout.trim() === tree.stdout.trim() && (await keptAllItChanged(repo, git, sha, trunk, untold));
    if (from && told && merged.code !== 129 && (!inTrunk || from.mayBeIn)) rememberCompared(sha, from.digest, inTrunk);
    if (inTrunk) return true;
  }
  return false;
}

/**
 * Whether every file a commit of `sha` not in `trunk` changed still differs, at `sha`, from where it left `trunk`.
 * `--ignore-submodules=dirty` overrides `.gitmodules` and config `ignore = all` (w11440) so moved-and-reverted submodules
 * still show up, without recursing into submodule working trees or tripping the w6630 git fence.
 */
async function keptAllItChanged(repo: string, git: GitRun, sha: string, trunk: string, failed: () => void): Promise<boolean> {
  const each = await git(repo, ['log', '-c', '--ignore-submodules=dirty', '--format=', '--name-only', '--no-renames', '-z', sha, '--not', trunk]);
  const net = await git(repo, ['diff', '--ignore-submodules=dirty', '--name-only', '--no-renames', '-z', `${trunk}...${sha}`]);
  if (each.code !== 0 || net.code !== 0) {
    failed();
    return false;
  }
  const names = (out: string) => out.split('\0').map((n) => n.replace(/^\n+/, '')).filter(Boolean);
  const kept = new Set(names(net.stdout));
  return names(each.stdout).every((n) => kept.has(n));
}

/** What a check of a finished worker's folder (w10896) found unsaved. */
export interface Unsaved {
  /** Paths in the folder. */
  files: string[];
  /** The newest commits, `commitCount` in all. */
  commits: string[];
  commitCount: number;
  /** When each repository's commits were made (commitsMade); one it could not be told for is missing. */
  made: { from: number; to: number }[];
  /** Something could not be read or did not answer, so this is not all there is to know. */
  unchecked?: true;
}

/** A run's log: what it was read for is in its worker's report. */
const isLog = (name: string): boolean => /\.log$/i.test(name);

/** The `git status --porcelain -z` entries of a finished worker's checkout but what a run left: logs, and rebuilt folders the repository tracks nothing in. */
async function withoutLeftovers(repo: string, git: GitRun, entries: string[]): Promise<string[]> {
  const tracked = new Map<string, boolean>();
  const kept: string[] = [];
  for (const e of entries) {
    if (!e.startsWith('?? ')) {
      kept.push(e);
      continue;
    }
    if (isLog(e)) continue;
    const parts = e.slice(3).split('/');
    const top = parts.findIndex((n) => REBUILT.has(n) && !TOOL_HOMES.has(n));
    const at = parts.slice(0, top + 1).join('/');
    if (at && !tracked.has(at)) {
      const r = await git(repo, ['ls-files', '-z', '--', `:(top,literal)${at}`]);
      tracked.set(at, r.code !== 0 || r.stdout !== '');
    }
    if (!at || tracked.get(at)) kept.push(e);
  }
  return kept;
}

/** The linked worktrees of `git worktree list --porcelain` that are not among `repos`, which are checked themselves. */
function worktreesElsewhere(list: string, repos: string[]): number {
  const real = (p: string): string => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return path.resolve(p);
    }
  };
  const here = new Set(repos.map(real));
  return lines(list).filter((l) => l.startsWith('worktree ') && !here.has(real(l.slice('worktree '.length)))).length;
}

/** Whether the checkout was emptied by a clean-up: every change is a deletion, and nothing but `.git` is on disk. */
function isEmptied(repo: string, entries: string[]): boolean {
  if (!entries.length || !entries.every((e) => /^(D | D) /.test(e))) return false;
  try {
    return fs.readdirSync(repo).every((n) => n === '.git');
  } catch {
    return false;
  }
}

/** The entries of `git status --porcelain -z`: a rename's or copy's old name, which follows as an entry of its own, is left out. */
function statusEntries(out: string): string[] {
  const all = out.split('\0').filter(Boolean);
  const entries: string[] = [];
  for (let i = 0; i < all.length; i++) {
    entries.push(all[i]!);
    if (/^(R|C|.R|.C)/.test(all[i]!)) i++;
  }
  return entries;
}

/**
 * What a folder whose worker still has open work would lose beyond `unsavedWork` if it went (w10659): files outside every
 * repository, a repository inside another or inside build output, ignored files no build makes again, edits in files git was
 * told not to look at, an unfinished rebase or merge (its autostash is in no list), a linked worktree elsewhere, commits its
 * remotes do not have now, and a repository with no network remote to clone again from. [] when nothing. `loose` (w10897) takes
 * the files outside every repository, which then are not in the answer, unless they are too many or a folder is unreadable. `over` (w10896): the
 * worker is finished, so what its runs left does not count (logs, commits whose changes are in the trunk), and what does is listed in it.
 */
export async function onlyHere(
  dir: string,
  git: GitRun = realGit,
  over?: Unsaved,
  loose?: string[],
  filterLoose?: (files: string[], blind: boolean) => Promise<string[]>,
  placed?: Placed,
): Promise<string[]> {
  git = noRewrites(git);
  const { repos } = scanRepos(dir);
  const found: string[] = [];
  const max = over ? Infinity : loose ? LOOSE_FILES_MAX + 1 : 5;
  const { loose: files0, hidden, unread: blind, unreadable } = await looseFiles(dir, repos, max, over ? isLog : undefined);
  const rawFiles = withUnreadable(files0, unreadable);
  const files = filterLoose ? await filterLoose(rawFiles, !!blind) : rawFiles;
  if (over) {
    over.files = over.files.concat(hidden, files);
    if (blind) over.unchecked = true;
  }
  if (loose && !blind && files.length <= LOOSE_FILES_MAX) loose.push(...files);
  else if (files.length) found.push(outside(files));
  if (hidden.length) {
    found.push(`repositories inside others or in build output: ${hidden.slice(0, 5).join(', ')}`);
    placed?.lines.set(found.at(-1)!, []);
    if (placed) Object.assign(placed, { hidden: hidden.map((h) => path.join(dir, h)), cut: hidden.length >= max });
  }
  return [...found, ...(await lackedBy(dir, repos, git, over, placed?.stores ?? new Map(), placed))];
}

/**
 * w11600: what a delete with no options (folderSaves off) would lose beside unsavedWork's findings: files outside every
 * repository, files a repository ignores and nothing builds again, and unsaved work of repositories inside others or in build output.
 */
async function unseenHere(dir: string, git: GitRun): Promise<string[]> {
  const { repos } = scanRepos(dir);
  // The walk stops at this many repositories inside others, so what comes after them was not looked at.
  const max = 1000;
  const { loose: files, hidden, unread, unreadable } = await looseFiles(dir, repos, max);
  const loose = withUnreadable(files, unreadable);
  if (hidden.length >= max) return ['more repositories inside others than one look reads'];
  const found = [...(loose.length ? [outside(loose)] : []), ...(unread && !loose.length ? ['its files outside every repository could not be read to the end'] : [])];
  const inner = hidden.map((h) => path.join(dir, h));
  if (inner.length) found.push(...(await unsavedWork(dir, git, undefined, false, undefined, inner)));
  for (const repo of [...repos, ...inner]) {
    const at = path.relative(dir, repo) || '.';
    const ignored = await git(repo, ['status', '--porcelain', '--ignored', '--untracked-files=normal', '-z']);
    if (ignored.code !== 0) {
      found.push(`${at}: its ignored files could not be read`);
      continue;
    }
    const kept = await ignoredKept(repo, ignored.stdout);
    if (kept.length) found.push(`${at}: ignored file(s) nothing builds again: ${kept.slice(0, 5).join(', ')}`);
  }
  return found;
}

/** What `onlyHere` says of each of `repos`, checkouts in `dir`. */
async function lackedBy(dir: string, repos: string[], git: GitRun, over: Unsaved | undefined, stores: Stores, placed?: Placed): Promise<string[]> {
  const found: string[] = [];
  for (const repo of repos) {
    const say = (why: string) => found.push(`${path.relative(dir, repo) || '.'}: ${why}`);
    const unread = (why: string) => {
      say(why);
      if (over) over.unchecked = true;
    };
    const ignored = await git(repo, ['status', '--porcelain', '--ignored', '--untracked-files=normal', '-z']);
    if (ignored.code !== 0) unread('its ignored files could not be read');
    const kept = (await ignoredKept(repo, ignored.stdout)).filter((f) => !over || !isLog(f));
    if (over) over.files = over.files.concat(kept.map((f) => path.join(path.relative(dir, repo), f)));
    if (kept.length) {
      say(`ignored file(s) nothing builds again: ${kept.slice(0, 5).join(', ')}`);
      placed?.lines.set(found.at(-1)!, kept.map((f) => ({ repo, at: path.resolve(repo, f) })));
    }
    // status never shows an edit to a file marked `S` (skip-worktree) or in lower case (assume-unchanged). A sparse checkout
    // marks the files it leaves out so, and those are not on disk.
    const flags = await git(repo, ['ls-files', '-v', '-z']);
    const unseen = flags.stdout.split('\0').filter((l) => /^[a-zS] /.test(l) && fs.existsSync(path.join(repo, l.slice(2))));
    if (flags.code !== 0) unread('its file flags could not be read');
    else if (unseen.length) say(`${unseen.length} file(s) git was told to ignore changes in: ${unseen.slice(0, 3).map((l) => l.slice(2)).join(', ')}`);
    const gitDir = await git(repo, ['rev-parse', '--absolute-git-dir']);
    const inGit = (n: string) => fs.existsSync(path.join(gitDir.stdout.trim(), n));
    if (gitDir.code !== 0) unread('its git folder could not be found');
    else {
      const half = UNFINISHED.filter(inGit);
      if (half.length) say(`an unfinished git operation (${half.join(', ')})`);
      if (inGit('modules')) say('it has submodules');
    }
    const trees = await git(repo, ['worktree', 'list', '--porcelain']);
    const n = trees.code === 0 ? (over ? worktreesElsewhere(trees.stdout, repos) : lines(trees.stdout).filter((l) => l.startsWith('worktree ')).length - 1) : -1;
    if (n) n < 0 ? unread('its worktrees could not be read') : say(`it has ${n} linked worktree(s)`);
    if (n > 0) placed?.lines.set(found.at(-1)!, []);
    const url = await git(repo, ['remote', 'get-url', 'origin']);
    if (url.code !== 0 || !isNetworkRemote(url.stdout.trim())) say('its origin is not a remote it can be cloned from again');
    for (const why of await notOnRemotesNow(repo, git, over, stores)) say(why);
  }
  return found;
}

/**
 * w11491: what a check found that says only where a repository is, not that anything in it is unsaved. While it is all that was
 * found, `placedOnly` looks at the rest, and `placed` (LightFolders.remove) says what follows from its answer.
 */
interface Placed {
  /** Those findings, each with what git listed as files of the repository around: every one must turn out to be a repository inside it. */
  lines: Map<string, { repo: string; at: string }[]>;
  /** The repositories `scanRepos` does not list. */
  hidden: string[];
  /** There may be more of them. */
  cut?: boolean;
  stores: Stores;
}
const newPlaced = (): Placed => ({ lines: new Map(), hidden: [], stores: new Map() });

const within = (p: string, dir: string): boolean => p.startsWith(dir.endsWith(path.sep) ? dir : dir + path.sep);

/** Whether `p` is one of `repos`, is in one, or is a folder that holds nothing else. */
async function onlyReposIn(p: string, repos: string[]): Promise<boolean> {
  if (repos.some((r) => p === r || within(p, r))) return true;
  const names = repos.some((r) => within(r, p)) ? await fs.promises.readdir(p, { withFileTypes: true }).catch(() => undefined) : undefined;
  if (!names) return false;
  for (const n of names) if (!(await onlyReposIn(path.join(p, n.name), repos))) return false;
  return true;
}

/** The first of `found` that is about more than where a repository is. */
async function notPlacing(found: string[], placed: Placed, hidden: string[]): Promise<string | undefined> {
  for (const line of found) {
    const listed = placed.lines.get(line);
    if (!listed) return line;
    for (const { repo, at } of listed) if (!(await onlyReposIn(at, hidden.filter((h) => within(h, repo))))) return line;
  }
  return undefined;
}

/** What git keeps in the record of a linked worktree (`worktrees/<id>`). */
const RECORD_OWN = /^(HEAD|ORIG_HEAD|FETCH_HEAD|REBASE_HEAD|AUTO_MERGE|COMMIT_EDITMSG|commondir|gitdir|index|sharedindex\.[0-9a-f]+|locked|logs|refs|info|config\.worktree)$/;

/** Why the bare repository `repo` may hold what is nowhere else, or undefined. It has no checkout, so git status cannot be asked. */
async function bareLacks(repo: string, git: GitRun, over: Unsaved | undefined, stores: Stores): Promise<string | undefined> {
  const names = await fs.promises.readdir(repo).catch(() => undefined);
  if (!names) return 'it could not be read';
  const half = UNFINISHED.filter((n) => names.includes(n));
  if (half.length) return `an unfinished git operation (${half.join(', ')})`;
  if (names.includes('modules')) return 'it has submodules';
  const mine = await ownInGit(repo);
  if (mine) return mine;
  const bare = await git(repo, ['rev-parse', '--is-bare-repository']);
  const own = await git(repo, ['rev-parse', '--absolute-git-dir']);
  if (bare.code !== 0 || own.code !== 0 || realOf(own.stdout.trim()) !== realOf(repo)) return 'git could not read it';
  if (bare.stdout.trim() !== 'true') return 'it is the git folder of a checkout elsewhere';
  // A stash ref a crash spoilt reads as none, so its files are looked for too.
  const stash = await git(repo, ['rev-parse', '--verify', '--quiet', 'refs/stash']);
  if (stash.code !== 1 || ['refs', path.join('logs', 'refs')].some((d) => fs.existsSync(path.join(repo, d, 'stash')))) return stash.code === 0 ? 'it has a stash' : 'its stashes could not be read';
  const url = await git(repo, ['remote', 'get-url', 'origin']);
  if (url.code !== 0 || !isNetworkRemote(url.stdout.trim())) return 'its origin is not a remote it can be cloned from again';
  return (await notOnRemotesNow(repo, git, over, stores))[0];
}

/** `p` as the disk spells it, or undefined when it is not there or cannot be read. */
function realOf(p: string): string | undefined {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
}

/** Why the records of linked worktrees in the git folder `store` are not all of folders in `here`. git lists none whose record is damaged. */
async function recordOutside(store: string, here: Set<string | undefined>): Promise<string | undefined> {
  const dir = path.join(store, 'worktrees');
  let ids: string[];
  try {
    ids = await fs.promises.readdir(dir);
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' && !stillListed(dir) ? undefined : 'its records of worktrees could not be read';
  }
  for (const id of ids) {
    const at = path.join(dir, id);
    const names = await fs.promises.readdir(at).catch(() => undefined);
    const text = await fs.promises.readFile(path.join(at, 'gitdir'), 'utf8').catch(() => '');
    const tree = text.trim() ? realOf(path.dirname(path.resolve(at, text.trim()))) : undefined;
    if (!names || !tree || !here.has(tree)) return `its record of the worktree ${id} names no repository that was checked`;
    const strange = names.filter((n) => !RECORD_OWN.test(n));
    strange.push(...(await oddLogsAndRefs(at)));
    if (names.includes('info')) strange.push(...(await fs.promises.readdir(path.join(at, 'info')).catch(() => ['?'])).filter((n) => n !== 'sparse-checkout').map((n) => `info/${n}`));
    if (strange.length) return `its record of the worktree ${id} holds ${strange.slice(0, 5).join(', ')}`;
  }
  return undefined;
}

/** Why the worktrees and shared git folders of `repos` are not all among `repos` and in `dir`, or undefined when they are. */
async function worktreeOutside(dir: string, repos: string[], git: GitRun): Promise<string | undefined> {
  const root = realOf(dir);
  const here = new Set(repos.map(realOf));
  const seen = new Set<string>();
  for (const repo of repos) {
    const rel = path.relative(dir, repo) || '.';
    if (outOfTime(git)) return `${rel}: ${NO_TIME}`;
    // With core.worktree set, git status looks at another folder than this one.
    if (fs.existsSync(path.join(repo, '.git'))) {
      const top = await git(repo, ['rev-parse', '--show-toplevel']);
      if (top.code !== 0 || !realOf(repo) || realOf(top.stdout.replace(/\r?\n$/, '')) !== realOf(repo)) return `${rel}: git does not take this folder for its checkout`;
    }
    const common = await git(repo, ['rev-parse', '--git-common-dir']);
    const store = common.code === 0 ? realOf(path.resolve(repo, common.stdout.trim())) : undefined;
    if (!root || !store) return `${rel}: the repository it belongs to could not be read`;
    if (!within(store, root)) return `${rel}: the repository it belongs to is outside this folder (${store})`;
    if (seen.has(store)) continue;
    seen.add(store);
    const list = await git(repo, ['worktree', 'list', '--porcelain']);
    const trees = lines(list.stdout).filter((l) => l.startsWith('worktree ')).map((l) => l.slice('worktree '.length));
    if (list.code !== 0 || !trees.length) return `${rel}: its worktrees could not be read`;
    for (const t of trees) {
      const real = realOf(t);
      if (real && here.has(real)) continue;
      if (!real) return `${rel}: its worktree at ${t} is not there now or could not be read`;
      return `${rel}: its worktree at ${t} ${within(real, root) ? 'is not one of the repositories that were checked' : 'is outside this folder'}`;
    }
    const record = await recordOutside(store, here);
    if (record) return `${rel}: ${record}`;
  }
  return undefined;
}

/**
 * w11491: when all that `found` says is where repositories are (a bare one, one inside another, a linked worktree), whether
 * all of them are in `dir` and hold nothing unsaved: `checked` names them, `stays` is the first reason they do not. Undefined
 * when something else was found, which keeps the folder anyway and costs no further look.
 */
async function placedOnly(dir: string, git: GitRun, found: string[], placed: Placed, over: boolean): Promise<{ stays: string } | { checked: string[] } | undefined> {
  if (!found.length || (await notPlacing(found, placed, placed.hidden))) return undefined;
  if (placed.cut) return { stays: 'it may hold more repositories inside others than were looked for' };
  const { repos } = scanRepos(dir);
  const all = [...repos, ...placed.hidden];
  const outside = await worktreeOutside(dir, all, git);
  if (outside) return { stays: outside };
  const checked = repos.map((r) => path.relative(dir, r) || '.');
  const isBare = (r: string): boolean => !fs.existsSync(path.join(r, '.git'));
  for (const repo of placed.hidden) {
    const rel = path.relative(dir, repo) || '.';
    if (outOfTime(git)) return { stays: `${rel}: ${NO_TIME}` };
    const around = all.filter((r) => within(repo, r)).sort((a, b) => b.length - a.length)[0];
    if (around) {
      if (isBare(around)) return { stays: `${rel}: it is inside a bare repository` };
      const tracked = await git(around, ['ls-files', '-s', '-z', '--', `:(top,literal)${path.relative(around, repo).split(path.sep).join('/')}`]);
      if (tracked.code !== 0 || tracked.stdout) return { stays: `${rel}: the repository around it has files of its own or a submodule there` };
    }
    const more: Unsaved | undefined = over ? { files: [], commits: [], commitCount: 0, made: [] } : undefined;
    if (isBare(repo)) {
      const why = await bareLacks(repo, git, more, placed.stores);
      if (why) return { stays: `${rel}: ${why}` };
      checked.push(`${rel} (bare)`);
      continue;
    }
    if (['HEAD', 'objects', 'refs'].every((n) => fs.existsSync(path.join(repo, n)))) return { stays: `${rel}: it is a bare repository and a checkout in one` };
    const inner: Placed = { ...newPlaced(), stores: placed.stores };
    const lacks = [...(await unsavedWork(dir, git, more, true, inner, [repo])), ...(await lackedBy(dir, [repo], git, more, placed.stores, inner))];
    const why = await notPlacing(lacks, inner, placed.hidden);
    if (why) return { stays: why };
    // A linked worktree's `.git` is a file: `worktreeOutside` read its record.
    const dot = path.join(repo, '.git');
    const mine = (await fs.promises.lstat(dot)).isFile() ? undefined : await ownInGit(dot, true);
    if (mine) return { stays: `${rel}: in its .git, ${mine}` };
    // One git can read was found above.
    if (['refs', path.join('logs', 'refs')].some((d) => fs.existsSync(path.join(dot, d, 'stash')))) return { stays: `${rel}: its stashes could not be read` };
    checked.push(rel);
  }
  return { checked };
}

/** How a refusal names files in no repository. */
const outside = (files: string[], note = '') => `file(s) outside any repository: ${files.slice(0, 5).join(', ')}${note}`;

/** The repositories in `dir` as a worker needs them to clone again: folder, address, branch and commit. */
export async function reposHeld(dir: string, git: GitRun = realGit, hidden: string[] = []): Promise<string[]> {
  git = noRewrites(git);
  const held: string[] = [];
  for (const repo of [...scanRepos(dir).repos, ...hidden]) {
    const url = await git(repo, ['remote', 'get-url', 'origin']);
    const branch = await git(repo, ['rev-parse', '--abbrev-ref', 'HEAD']);
    const sha = await git(repo, ['rev-parse', 'HEAD']);
    const at = branch.stdout.trim();
    held.push(`${path.relative(dir, repo) || '.'} (${bareRemote(url.stdout.trim())}, ${at === 'HEAD' ? 'detached' : `branch ${at}`}${sha.code === 0 ? ` at ${sha.stdout.trim()}` : ''})`);
  }
  return held;
}

/** What `remove` renames a folder to before it deletes anything in it. */
const TRASH = /^\.trash-agent\d{1,3}-\d+$/;
/** What the sweep renames a folder to while it looks once more whether anything uses it (w11705): it is still whole, so it is put back, never deleted, when that look was cut short. */
const LOOKED_AT = /^\.trash-(agent\d{1,3})-\d+\.look$/;
const PUT_BACK_TRIES = 4;
const PUT_BACK_MS = 300;
/** How long after the checks' own time the look for borrowing clones may go on (w11526). */
const LENT_MS = 3 * 60_000;
const LISTED_ONLY = 'nothing in it is unsaved; it is only listed (machines.cleanup.staleOutput); nothing was deleted';

/** What came into the git folders of `hidden` since they were checked, or undefined: a folder's mark says nothing of the inside of a `.git`. */
async function ownSince(dir: string, hidden: string[]): Promise<string | undefined> {
  for (const repo of hidden) {
    const dot = path.join(repo, '.git');
    const st = await fs.promises.lstat(dot).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? null : undefined));
    if (st?.isFile()) continue;
    const at = st ? dot : repo;
    const names = st === undefined ? undefined : await fs.promises.readdir(at).catch(() => undefined);
    const why = !names ? 'it could not be read' : names.some((n) => UNFINISHED.includes(n)) ? 'an unfinished git operation' : await ownInGit(at, !!st);
    if (why) return `${path.relative(dir, repo) || '.'}: ${why}`;
  }
  return undefined;
}

/** Whether a repository in `dir` is bare, inside another, or has a linked worktree: a look at names alone. */
async function holdsPlaced(dir: string): Promise<boolean> {
  const { repos } = scanRepos(dir);
  for (const r of repos) if ((await fs.promises.readdir(path.join(r, '.git', 'worktrees')).catch(() => [])).length || (await fs.promises.lstat(path.join(r, '.git')).catch(() => undefined))?.isFile()) return true;
  return (await looseFiles(dir, repos, Infinity)).hidden.length > 0;
}

/**
 * w11705: what the sweep of finished workers' folders asks of a folder besides its unsaved work: the closed workers' temp folder
 * clean-up's own checks (w11679), which the daemon gives.
 */
export interface SweepChecks {
  /** What the folder at `p` holds that no question about commits finds; `saved`: a file the portal has in its attachment store. Left out where every worker of it said DONE. */
  files?: (p: string, saved: (at: string) => boolean) => Promise<{ why?: string; unread?: string }>;
  /** The moment before a look at a folder (lookBegins). */
  begins: () => Promise<number>;
  /** Why the folder now at `at` (`gone`: its path before its rename) must stay for what uses it, what was written since `since`, or a worker that is back. */
  again: (at: string, gone: string | undefined, since: number) => Promise<string | undefined>;
}

interface LightOptions {
  root: () => string | undefined;
  git?: GitRun;
  /** Every process's executable and working folder (procPlaces); undefined when they could not be read. */
  places?: () => Promise<ProcPlace[] | undefined>;
  onChange?: () => void;
  /** The look for clones that borrow git objects from another (w11049). */
  borrowers?: Pick<Borrowers, 'of'>;
  /** Asks GitHub for the warn-only look (w11491), in place of its own asker. */
  lookGithub?: AskGithub;
  /** Throws when a folder about to be made or deleted is not plainly where its path says: a link a worker planted (w11548). */
  check?: (p: string) => void | Promise<void>;
  /** w11555: folders are made, moved aside and deleted inside the worker fence (server/fencedFiles.ts), whatever a worker swaps in after `check`. */
  fenced?: boolean;
  /** Instead of CHECK_MS, for tests. */
  checkMs?: number;
  /** Instead of LENT_MS, for tests. */
  lentMs?: number;
}

/** The processes that run from `dir` or have it, or a folder in it, as their working folder. */
export function processesIn(dir: string, places: ProcPlace[], platform: NodeJS.Platform = process.platform): number[] {
  const p = platform === 'win32' ? path.win32 : path.posix;
  const key = (s: string) => (platform === 'linux' ? p.normalize(s) : p.normalize(s).normalize('NFC').toLowerCase());
  const roots = [dir];
  try {
    roots.push(fs.realpathSync(dir));
  } catch {
    /* a folder that is gone has no other name */
  }
  const inside = (at: string | undefined) => !!at && roots.some((r) => key(at) === key(r) || key(at).startsWith(key(r) + p.sep));
  return places.filter((x) => inside(x.cwd) || inside(x.exe)).map((x) => x.pid);
}

/** w11377: refusal of a finished-worker light-folder delete, carrying hashed loose files for the portal's AttachmentStore look. */
export class LightDeleteRefused extends Error {
  readonly looseFiles?: LooseFileHash[];
  readonly onlyLoose?: boolean;
  constructor(message: string, o?: { looseFiles?: LooseFileHash[]; onlyLoose?: boolean }) {
    super(message);
    if (o?.looseFiles?.length) this.looseFiles = o.looseFiles;
    if (o?.onlyLoose) this.onlyLoose = true;
  }
}

const SHA256_HEX = /^[0-9a-f]{64}$/;

/** Validated map of normalized POSIX relative path -> SavedLooseFile. */
function savedLooseMap(list: SavedLooseFile[] | undefined): Map<string, SavedLooseFile> {
  const out = new Map<string, SavedLooseFile>();
  if (!Array.isArray(list) || !list.length || list.length > LOOSE_FILES_MAX) return out;
  for (const s of list) {
    if (!s || typeof s.path !== 'string' || typeof s.id !== 'string' || typeof s.sha256 !== 'string' || !Number.isInteger(s.size) || s.size < 0) continue;
    const rel = s.path.split('\\').join('/');
    const sha = s.sha256.toLowerCase();
    if (!rel || !s.id || !SHA256_HEX.test(sha)) continue;
    out.set(rel, { path: rel, size: s.size, sha256: sha, id: s.id });
  }
  return out;
}

/** w10397: how long the folders `refresh` read are listed (the daemon refreshes every SHARED_ROOT.LOOK_MS). */
const LIST_KEPT_MS = 8000;
/** And how long while the next read is going on: a disk that hangs must not hang the daemon with it. */
const LIST_HUNG_MS = 90_000;

export class LightFolders {
  /** Folders being deleted, as last listed. Each keeps its id until the delete is over: a new folder never gets it before. */
  private readonly deleting = new Map<string, DaemonSandbox>();

  /** The folders at the last good read, and when each id was last made here: NTFS gives a name made again within seconds its old creation time. */
  private last: DaemonSandbox[] = [];
  private readonly made = new Map<string, number>();

  /** w10397: when `refresh` read the folder `d` into `last`, and the read going on; `gen` drops one that began before a folder was made or deleted here. */
  private kept?: { at: number; d: string };
  private reading?: Promise<void>;
  private gen = 0;
  /** When the read `last` is of ended (performance.now). */
  readAt = 0;

  private readonly o: LightOptions;

  constructor(o: LightOptions) {
    this.o = o;
  }

  /** `<sandbox_root>/agent-work`, or undefined on a machine without sandboxes. */
  dir(): string | undefined {
    const r = this.o.root();
    return r ? path.join(r, LIGHT_DIR) : undefined;
  }

  pathOf(id: string): string | undefined {
    const d = this.dir();
    return d && isLightId(id) ? path.join(d, id) : undefined;
  }

  /** What is in agent-work ([] when none was made yet), or undefined when it cannot be told: the sandbox root is away, or a read failed. */
  private read(d: string): fs.Dirent[] | undefined {
    try {
      return fs.readdirSync(d, { withFileTypes: true });
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' && fs.existsSync(path.dirname(d)) ? [] : undefined;
    }
  }

  /**
   * Every light folder on disk, as the portal sees sandboxes (kind "light": no branch, no editor, never git status). Folders
   * that cannot be read are listed as they last were: one missing from the list is gone to the portal, and its worker moves.
   * w10397: as `refresh` last read them off the loop, while that is LIST_KEPT_MS young (LIST_HUNG_MS while a read is going on), and no folder was
   * made or deleted here since; else it reads them here.
   */
  list(): DaemonSandbox[] {
    const d = this.dir();
    if (!d) return [];
    const k = this.kept;
    if (k?.d !== d || !(Math.abs(Date.now() - k.at) < (this.reading ? LIST_HUNG_MS : LIST_KEPT_MS))) {
      const names = this.read(d);
      if (names) this.last = this.ready(d, names);
      this.readAt = performance.now();
    }
    return this.last
      .map((s) => ({ ...s, unity: { ...s.unity } }))
      .filter((s) => !this.deleting.has(s.id))
      .concat([...this.deleting.values()])
      .sort((a, b) => Number(a.id.slice(5)) - Number(b.id.slice(5)));
  }

  /** Read the folders off the loop, for the lists until the next one; again when one was made or deleted here meanwhile. Never throws. */
  refresh(): Promise<void> {
    return (this.reading ??= this.readSoon().finally(() => (this.reading = undefined)));
  }

  private async readSoon(tries = 3): Promise<void> {
    const d = this.dir();
    if (!d) return;
    const gen = this.gen;
    const names = await fs.promises.readdir(d, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) =>
      e.code === 'ENOENT' ? fs.promises.access(path.dirname(d)).then((): fs.Dirent[] => [], () => undefined) : undefined,
    );
    const now = names && (await Promise.all(this.lightOnes(names).map(async (id) => this.entry(d, id, await fs.promises.stat(path.join(d, id)).catch(() => undefined)))));
    if (gen !== this.gen) return tries > 1 ? this.readSoon(tries - 1) : undefined;
    if (now) this.last = now;
    this.kept = { at: Date.now(), d };
    this.readAt = performance.now();
  }

  /** A folder was made or deleted here: what was read before is not listed any more. */
  private changed(): void {
    this.gen++;
    this.kept = undefined;
  }

  private lightOnes(names: fs.Dirent[]): string[] {
    return names.filter((n) => n.isDirectory() && isLightId(n.name) && !this.deleting.has(n.name)).map((n) => n.name);
  }

  private ready(d: string, names: fs.Dirent[]): DaemonSandbox[] {
    return this.lightOnes(names).map((id) => {
      let st: fs.Stats | undefined;
      try {
        st = fs.statSync(path.join(d, id));
      } catch {
        /* listed a moment ago */
      }
      return this.entry(d, id, st);
    });
  }

  private entry(d: string, id: string, st: fs.Stats | undefined): DaemonSandbox {
    const createdAt = new Date(st ? Math.max(st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs, this.made.get(id) ?? 0) : 0).toISOString();
    return { id, kind: 'light', branch: '', base: '', path: path.join(d, id), createdAt, status: 'ready', unity: { state: 'stopped' } };
  }

  has(id: string): boolean {
    return this.list().some((s) => s.id === id);
  }

  /** Make a light folder (an empty folder; nothing else). Idempotent: one that exists is kept as it is. */
  create(id: string): string {
    const p = this.mayMake(id);
    const had = fs.existsSync(p);
    if (!had && !(this.o.fenced && fencedFilesSync([{ op: 'dir', path: p }]))) fs.mkdirSync(p, { recursive: true });
    return this.wasMade(id, p, had);
  }

  /** `create` for the daemon's loop: a project's folder is made by a program inside the worker fence, whose start took 6.6 s on LothDesktop (w11567). */
  async make(id: string): Promise<string> {
    const p = await this.mayMakeAsync(id);
    const had = !!(await fs.promises.stat(p).catch(() => undefined));
    if (!had) {
      if (this.o.fenced) {
        if (!(await fencedFiles([{ op: 'dir', path: p }], 60_000))) await fs.promises.mkdir(p, { recursive: true });
        await this.mayMakeAsync(id); // a delete of this number may have begun meanwhile
      } else {
        await fs.promises.mkdir(p, { recursive: true });
      }
    }
    return this.wasMade(id, p, had);
  }

  /** Where light folder `id` goes; throws when it may not be made now (without running `check`). */
  private mayMakePath(id: string): string {
    const p = this.pathOf(id);
    if (!p) throw new Error(this.dir() ? `"${id}" is not a light folder id (agent1, agent2, ...)` : 'this machine has no sandbox_root, so no light folders');
    if (this.deleting.has(id)) throw new Error(`light folder ${id} is still being deleted; nothing was made`);
    if (this.last.length && !this.read(path.dirname(p))) throw new Error(`the light folders of this computer cannot be read now, so light folder ${id} was not made`);
    return p;
  }

  /** Where light folder `id` goes; throws when it may not be made now. */
  private mayMake(id: string): string {
    const p = this.mayMakePath(id);
    const r = this.o.check?.(p);
    if (r && typeof (r as Promise<void>).then === 'function') throw new Error('LightFolders.create requires a synchronous check; use make()');
    return p;
  }

  private async mayMakeAsync(id: string): Promise<string> {
    const p = this.mayMakePath(id);
    await this.o.check?.(p);
    return p;
  }

  private wasMade(id: string, p: string, had: boolean): string {
    this.changed();
    if (!had) this.made.set(id, Math.floor(fs.statSync(p).mtimeMs));
    this.o.onChange?.();
    return had ? `Light folder ${id} at ${p} is there already; kept as it is.` : `Made light folder ${id} at ${p}.`;
  }

  /**
   * Delete a light folder, unless a repository in it holds work its remote lacks (then nothing is deleted and the refusal
   * says what): `force` deletes anyway, for a person's word only. `retire` (w10659): its worker still has open work and will
   * clone again in another folder, so `onlyHere` refuses too, and the answer names what it held. `busy` is asked again after
   * the checks, which take seconds: an agent started meanwhile keeps the folder, and so does any other program that runs in it
   * (a dev server, a build an agent left). Then the folder is renamed before anything in it is deleted: a daemon that ends half-way leaves a trash folder (`emptyTrash`), never half a folder a worker resumes in, and
   * Windows refuses the rename while a program has the folder open.
   *
   * `over` (w10896): its workers are finished and the portal has unsaved work seen to, so everything `onlyHere` finds refuses,
   * a run's leftovers aside, and the refusal carries the folder's state mark; with `'warn'` everything `unsavedWork` finds does too. `saved` is such a mark: a worker saved all that
   * was in the folder in that state, or showed it is not needed, so it goes while the mark still fits and is checked as ever once not.
   *
   * `loose` (w10897), with `retire`: files outside every repository do not refuse it when they are all there is. They are copied
   * into `to`, its one waiting worker's temp folder, before the folder is touched, and the answer names the copy. With `warn` the refusal says what would be copied.
   *
   * `sweep` (w11705): the portal's sweep asks, not a person: files that git ignores keep it too, and it is looked at again right before its rename and
   * under its new name, where it is put back if anything uses it. The copy then has a name `emptyTrash` does not take, so that a daemon that ends in between deletes nothing.
   *
   * `placed` (w11526, lightFolderCap.placed): what follows when only where repositories are keeps the folder. `off`: nothing is looked at
   * further; `warn`, and unset: the refusal says what the further look came to; `on`: when that look finds all of it saved, the folder goes
   * on to every check any other folder gets, and is deleted. `listed`: nothing is deleted, whatever was found (the clean-up is on dry-run).
   * `listOnly`: whether the clean-up is on dry-run, asked again right before the rename of a folder that goes by `placed`.
   */
  async remove(id: string, o: { force?: boolean; retire?: boolean; over?: true | 'warn'; saved?: string; loose?: { to: string; warn: boolean }; savedLoose?: SavedLooseFile[]; busy?: () => number; sweep?: SweepChecks; placed?: LightCapMode; listed?: true; listOnly?: () => boolean } = {}): Promise<string> {
    const p = this.pathOf(id);
    if (this.deleting.has(id)) throw new Error(`light folder ${id} is being deleted already`);
    if (p && !this.read(path.dirname(p))) throw new Error(`delete refused: the folder light folder ${id} is in could not be read; nothing was deleted`);
    if (!p || !fs.existsSync(p)) return `no light folder ${id}; nothing to delete`;
    await this.o.check?.(p);
    const asIs = this.o.git ?? realGit;
    const placing: LightCapMode = o.placed ?? 'warn';
    const began = performance.now();
    const aside = this.o.lookGithub ?? (asIs === realGit ? lookGithub : asIs.github);
    const relied = new Map<string, Set<string>>();
    const git: GitRun = noRewrites(
      Object.assign((...[cwd, args, env]: Parameters<GitRun>) => asIs(cwd, args, o.sweep ? { GIT_OPTIONAL_LOCKS: '0', ...env } : env), {
        ...(asIs.github ? { github: o.listed ? aside : asIs.github } : {}),
        relied: (repo: string, tip: string) => void relied.set(repo, (relied.get(repo) ?? new Set()).add(tip)),
        ...(o.force ? {} : { until: checkUntil(this.o.checkMs) }),
      }),
    );
    const over = !!o.over && !o.retire && !o.force;
    const soon = o.sweep ? `; ${SWEEP_WAITS}` : '';
    // Taken before the checks: what is written while they run is then not in it, and a later delete by this mark refuses.
    const mark = o.force ? undefined : ((await folderMark(p, git)) ?? (await folderMark(p, git)));
    const cleared = !!o.saved && !o.retire && mark === o.saved;
    // The checks ask remotes and GitHub, which takes a while: a branch deleted or a file written meanwhile is not in their answer (w11250).
    const stillListed = async () => {
      for (const [repo, tips] of relied) {
        const gone = await noLongerListed(repo, git, tips);
        if (gone) throw new Error(`delete refused: light folder ${id}: ${path.relative(p, repo) || '.'}: ${gone}; nothing was deleted`);
      }
    };
    const unchanged = async () => {
      // Without a mark nobody can tell whether something was written meanwhile.
      if (!mark && !o.force) throw new Error(`delete refused: light folder ${id} could not be read to the end; ${UNCHECKED}`);
      if (mark && (await folderMark(p, git)) !== mark) throw new Error(`delete refused: light folder ${id} changed while it was checked; nothing was deleted${soon}`);
    };
    /**
     * w11491: for `found`, all that keeps the folder, whether that says only where repositories are. The answer is what the refusal adds,
     * or, with `placed` "on" (w11526) and everything in them saved, the repositories that were checked: then `found` keeps it no more.
     */
    const verdict = async (found: string[], placed: Placed, rest?: (git: GitRun) => Promise<string[]>, finished = over): Promise<string | string[]> => {
      if (placing === 'off') return '';
      const said = placing === 'on' ? 'Checked further (w11526)' : 'Warn-only (w11491)';
      const stays = (why: string) => `. ${said}: it would stay: ${why.replace(/^delete refused: |; nothing was deleted$/g, '')}.`;
      // Once the refusal has gone out, a look still at work must start nothing more.
      let ended = false;
      const go = () => {
        if (ended) throw new Error(NO_TIME);
      };
      const quiet: GitRun = Object.assign(
        async (cwd: string, args: string[], env?: Record<string, string>) => {
          go();
          return git(cwd, args, { GIT_OPTIONAL_LOCKS: '0', ...env });
        },
        git,
        asIs.github ? { github: aside } : {},
      );
      const look = async (): Promise<string | string[]> => {
        const v = await placedOnly(p, quiet, [...found, ...(rest ? await rest(quiet) : [])], placed, finished);
        if (!v) return '';
        if ('stays' in v) return stays(v.stays);
        if (!mark) return stays('it could not be read to the end');
        if (placing === 'on') return this.o.borrowers ? v.checked : stays('whether a clone elsewhere borrows from it cannot be asked');
        // What a delete asks after the checks, but for clones that borrow from it: that walks the whole install, too much for a line of text.
        go();
        await stillListed();
        go();
        await unchanged();
        go();
        const runs = await (this.o.places ?? procPlaces)().catch(() => undefined);
        if (!runs) return stays('the programs running in it could not be read');
        if (processesIn(p, runs).length || o.busy?.()) return stays('a program or an agent runs in it');
        return `. Warn-only (w11491): would delete it: its repositories and linked worktrees are all in this folder, and their commits, edits, untracked and ignored files and stashes were checked and are saved: ${v.checked.slice(0, 10).join(', ')}${v.checked.length > 10 ? ` and ${v.checked.length - 10} more` : ''}. Not looked at: whether a clone elsewhere borrows from it. Not counted, as in any clone: what only a reflog, FETCH_HEAD, ORIG_HEAD or a remote's copy holds.`;
      };
      if (!found.every((l) => placed.lines.has(l))) return '';
      // The refusal must reach the portal while it waits, whatever this look still does.
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<string>((done) => (timer = setTimeout(() => done(stays(NO_TIME)), Math.max(0, (git.until ?? 0) - performance.now()))));
      try {
        return outOfTime(git) ? stays(NO_TIME) : await Promise.race([look(), late]);
      } catch (e) {
        return stays((e as Error).message);
      } finally {
        ended = true;
        clearTimeout(timer);
      }
    };
    const placed = newPlaced();
    /** w11526: the repositories in others, bare ones and linked worktrees the further look found saved. */
    const saved = new Set<string>();
    const passes = (v: string | string[]): v is string[] => Array.isArray(v) && (v.forEach((r) => saved.add(r)), true);
    let first: string[] = [];
    const matchedLoose = over && !cleared ? await this.refuseUnsaved(id, p, git, mark, placed, async (found) => {
      first = found;
      const v = await verdict(found, placed);
      return passes(v) ? undefined : (v as string);
    }, o.savedLoose) : [];
    const unsaved = o.force || (over && o.over !== 'warn') || cleared ? [] : await unsavedWork(p, git, undefined, !!o.retire, placed);
    // `over` "warn": refuseUnsaved let it go by what a finished worker's runs may leave, so all it found is asked again without that. The look
    // above sees no repository inside another, so it may have found nothing.
    const again = o.over === 'warn' && saved.size ? [...new Set([...first, ...unsaved])] : [];
    if (unsaved.length || again.length) {
      const v = o.retire ? await verdict(unsaved, placed, (quiet) => onlyHere(p, quiet, undefined, undefined, undefined, placed)) : again.length ? await verdict(again, { ...placed, stores: new Map() }, undefined, false) : '';
      if (!passes(v)) throw new Error(`delete refused: light folder ${id} holds work its remotes lack (${(unsaved.length ? unsaved : again).join('; ')}); nothing was deleted${v as string}`);
    }
    const lack = (what: string[]) => new Error(`delete refused: light folder ${id} holds what a new clone would lack (${what.join('; ')}); nothing was deleted`);
    const loose: string[] = [];
    // w11600: a delete with no options looks at the files outside every repository too: they were deleted unseen while folderSaves was off.
    const only = o.retire ? await onlyHere(p, git, undefined, o.loose ? loose : undefined, undefined, placed) : o.force || over ? [] : await unseenHere(p, git);
    if (only.length) {
      const e = lack(loose.length ? [outside(loose), ...only] : only);
      const v = loose.length ? '' : await verdict(only, placed);
      if (!passes(v)) {
        e.message += v as string;
        throw e;
      }
    }
    if (o.listed) throw new Error(`delete refused: light folder ${id}: ${LISTED_ONLY}`);
    const since = o.sweep ? await o.sweep.begins() : 0;
    if (o.sweep?.files && !cleared) {
      const has = new Set(matchedLoose.map((m) => m.path));
      const { why, unread } = await o.sweep.files(p, (at) => has.has(at));
      const text = `delete refused: light folder ${id} holds what a new clone would lack (${why ?? unread}); `;
      if (why) throw new Error(over && mark ? withFolderState(`${text}nothing was deleted`, { mark, items: [why] }) : `${text}nothing was deleted`);
      if (unread) throw new Error(`${text}${UNCHECKED}`);
    }
    const waits = (why: string) => new Error(`delete refused: light folder ${id}: ${why}; nothing was deleted${soon}`);
    const state = await startCheck('sweep', 'looseState', p, loose);
    if (typeof state === 'string') throw lack([outside(loose, ` (not copied: ${state})`)]);
    if (loose.length && o.loose?.warn) throw lack([outside(loose, ` (would copy ${loose.length} file(s), ${(state.bytes / 1e6).toFixed(1)} MB, to ${o.loose.to}: lightFolderCap loose "warn", w10897)`)]);
    let held = o.retire ? await reposHeld(p, git, placed.hidden) : [];
    // Even one with all its work pushed lends its objects to clones elsewhere (w11049).
    const lent = o.force ? undefined : saved.size ? await this.lentInTime(p, began) : await this.o.borrowers?.of(p);
    if (lent) throw new Error(`delete refused: light folder ${id}: ${lent.why}; nothing was deleted`);
    await stillListed();
    await unchanged();
    const places = o.force ? [] : await (this.o.places ?? procPlaces)().catch(() => undefined);
    if (!places) throw new Error(`delete refused: the programs running in light folder ${id} could not be read; nothing was deleted`);
    const pids = processesIn(p, places ?? []);
    if (pids.length) throw new Error(`delete refused: ${pids.length} program(s) run in light folder ${id} now (pid ${pids.slice(0, 5).join(', ')}); nothing was deleted${soon}`);
    if (this.deleting.has(id)) throw new Error(`light folder ${id} is being deleted already`);
    const live = o.busy?.() ?? 0;
    if (live) throw new Error(`delete refused: ${live} agent(s) run in light folder ${id} now; nothing was deleted${soon}`);
    const as = this.list().find((s) => s.id === id);
    if (!as) return `no light folder ${id}; nothing to delete`;
    this.deleting.set(id, { ...as, status: 'deleting' });
    this.o.onChange?.();
    let stuck = false;
    let copy: LooseCopy | undefined;
    try {
      if (loose.length) {
        copy = await copyLoose(p, state, o.loose!.to, `from-${id}`).catch((e: Error) => {
          throw lack([outside(loose, ` (not copied: ${e.message})`)]);
        });
        const lentNow = await this.o.borrowers?.of(p);
        if (lentNow) throw new Error(`delete refused: light folder ${id}: ${lentNow.why}; nothing was deleted`);
        // What changed or came while they were copied is in the folder only. Asked before the move: a folder moved aside that could not be moved back would be deleted as trash.
        const repos = scanRepos(p).repos.join();
        const files: string[] = [];
        // The look for borrowing clones and the copy took their own time.
        if (git.until !== undefined) git.until = checkUntil(this.o.checkMs);
        const since = [...(await unsavedWork(p, git, undefined, true)), ...(await onlyHere(p, git, undefined, files))];
        if (since.length) throw lack(since);
        const after = await startCheck('sweep', 'looseState', p, files);
        if (typeof after === 'string' || after.mark !== state.mark) throw lack([outside(loose, ' (they changed while they were copied)')]);
        held = await reposHeld(p, git);
        await stillListed();
        const runs = await (this.o.places ?? procPlaces)().catch(() => undefined);
        if (!runs || processesIn(p, runs).length) throw new Error(`delete refused: a program runs in light folder ${id} now, or that could not be read; nothing was deleted`);
        // Last, as the checks above ask remotes and take seconds: what was written or cloned meanwhile is not in the copy.
        const last = await looseFiles(p, scanRepos(p).repos, LOOSE_FILES_MAX + 1);
        const end = await startCheck('sweep', 'looseState', p, last.loose);
        if (last.unread || last.hidden.length || scanRepos(p).repos.join() !== repos || typeof end === 'string' || end.mark !== state.mark) throw lack([outside(loose, ' (they changed while they were copied)')]);
        // The loose files' look says nothing of a commit or a file in a repository.
        await unchanged();
        const still = await startCheck('sweep', 'looseState', p, last.loose);
        if (typeof still === 'string' || still.mark !== state.mark) throw lack([outside(loose, ' (they changed while they were copied)')]);
        const now = o.busy?.() ?? 0;
        if (now) throw new Error(`delete refused: ${now} agent(s) run in light folder ${id} now; nothing was deleted`);
      }
      if (matchedLoose.length) {
        // w11377: re-hash every skipped loose file off the main loop just before the rename, so a file changed between the
        // two hashes (even keeping its size and mtime) or a newly appeared loose file refuses the delete.
        const last = await looseFiles(p, scanRepos(p).repos, LOOSE_FILES_MAX + 1, isLog);
        if (last.unread || (saved.size ? last.hidden.length !== placed.hidden.length : last.hidden.length) || last.loose.length !== matchedLoose.length) {
          throw new Error(`delete refused: light folder ${id} loose file(s) changed while it was checked; nothing was deleted`);
        }
        const rehashed = await startCheck('sweep', 'hashLoose', p, last.loose);
        const byPath = new Map(matchedLoose.map((m) => [m.path, m]));
        const ok =
          rehashed.length === matchedLoose.length &&
          rehashed.every((h) => {
            const m = byPath.get(h.path);
            return !!m && m.size === h.size && m.sha256 === h.sha256;
          });
        if (!ok) throw new Error(`delete refused: light folder ${id} loose file(s) changed while it was checked; nothing was deleted`);
        if (relied.size) await stillListed();
        await unchanged();
        const runs = await (this.o.places ?? procPlaces)().catch(() => undefined);
        if (runs && processesIn(p, runs).length) throw o.sweep ? waits('a program runs in it now') : new Error(`delete refused: a program runs in light folder ${id} now; nothing was deleted`);
        const now = o.busy?.() ?? 0;
        if (now) throw o.sweep ? waits(`${now} agent(s) run in it now`) : new Error(`delete refused: ${now} agent(s) run in light folder ${id} now; nothing was deleted`);
      }
      if (saved.size) {
        const since = await ownSince(p, placed.hidden);
        if (since) throw new Error(`delete refused: light folder ${id} changed while it was checked (${since}); nothing was deleted${soon}`);
        if (o.listOnly?.()) throw new Error(`delete refused: light folder ${id}: ${LISTED_ONLY}`);
      }
      const trash = path.join(path.dirname(p), `.trash-${id}-${Date.now()}`);
      const usedNow = async (at: string, gone?: string) => {
        const used = await o.sweep!.again(at, gone, since).catch((e: Error) => `it could not be looked at again (${e.message})`);
        return used ?? (o.busy?.() ? 'an agent runs in it, or a message to one is on its way' : undefined);
      };
      const used = o.sweep && (await usedNow(p));
      if (used) throw waits(used);
      await this.o.check?.(p);
      try {
        const look = `${trash}.look`;
        await this.move(p, o.sweep ? look : trash);
        if (o.sweep) {
          const back = (await usedNow(look, p)) ?? (await this.move(look, trash).then(() => undefined, (e: Error) => `its copy could not be renamed (${e.message})`));
          if (back) {
            const how = await this.putBack(p, look);
            stuck = !how;
            throw Object.assign(waits(`${back} (${how ?? `it could not be put back yet from ${look}`})`), { said: true });
          }
        }
      } catch (e) {
        if ((e as { said?: true }).said) throw e;
        const why = `could not be moved aside (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): a program may have it open`;
        throw o.sweep ? waits(`it ${why}`) : new Error(`delete refused: light folder ${id} ${why}; nothing was deleted`);
      }
      if (copy) held.unshift(`${loose.length} file(s) outside any repository, copied to ${copy.dir}`);
      copy = undefined;
      await this.o.check?.(trash);
      const r = await removeTree(trash);
      const left = fs.existsSync(trash) ? ` Part of it is still at ${trash} (${(r.stderr || r.stdout).trim().split('\n')[0] || `exit ${r.code}`}); the daemon tries again within 10 min.` : '';
      const savedNote = matchedLoose.length ? ` Loose file(s) already in attachment store: ${matchedLoose.map((m) => `${m.path} (${m.id})`).join(', ')}.` : '';
      const placedNote = saved.size ? ` Kept only for where its repositories were, all checked and saved (lightFolderCap placed "on", w11526): ${[...saved].join(', ')}.` : '';
      return `Deleted light folder ${id} (${p}).${left}${savedNote}${placedNote}${held.length ? `${RETIRED_HELD}${held.join('; ')}` : ''}`;
    } finally {
      // Refused after the copy: the folder still has the files.
      if (copy) await dropCopy(copy);
      // Not back under its name yet: its number stays taken until `restoreLooked` has put it back.
      if (stuck) this.stuck.add(id);
      else this.deleting.delete(id);
      this.changed();
      this.o.onChange?.();
    }
  }

  /** Throws when a finished worker's folder holds what a new clone would lack. What could not be checked now says nothing about it, so that refusal has no mark. Returns the loose files skipped on the strength of `savedLoose`. */
  private async refuseUnsaved(id: string, p: string, git: GitRun, mark: string | undefined, placed: Placed, verdict: (found: string[]) => Promise<string | undefined>, savedLoose?: SavedLooseFile[]): Promise<SavedLooseFile[]> {
    const found: Unsaved = { files: [], commits: [], commitCount: 0, made: [] };
    const savedByPath = savedLooseMap(savedLoose);
    let rawLooseCount = 0;
    let rawHashed: LooseFileHash[] = [];
    const matched: SavedLooseFile[] = [];
    const repoWhy = await unsavedWork(p, git, found, true, placed);
    const onlyWhy = await onlyHere(p, git, found, undefined, async (files, blind) => {
      rawLooseCount = files.length;
      if (blind || !files.length || files.length > LOOSE_FILES_MAX) return files;
      rawHashed = await startCheck('sweep', 'hashLoose', p, files);
      if (!savedByPath.size || !rawHashed.length) return files;
      const matchedPaths = new Set<string>();
      for (const h of rawHashed) {
        const s = savedByPath.get(h.path);
        if (s && s.size === h.size && s.sha256 === h.sha256) {
          matched.push({ path: h.path, size: h.size, sha256: h.sha256, id: s.id });
          matchedPaths.add(h.path);
        }
      }
      return files.filter((f) => !matchedPaths.has(f.split(path.sep).join('/')));
    }, placed);
    const why = [...repoWhy, ...onlyWhy];
    if (!why.length) return matched;
    const text = `delete refused: light folder ${id} holds what a new clone would lack (${why.join('; ')}); `;
    // As many as there are findings: all that is unsaved is commits, and each repository's are dated.
    const made = found.made.length === why.length ? { from: Math.min(...found.made.map((m) => m.from)), to: Math.max(...found.made.map((m) => m.to)) } : undefined;
    // With no mark the portal reads the words for whether to ask a person, so they stay as they were.
    const more = found.unchecked || !mark ? '' : await verdict(why);
    if (more === undefined) return matched;
    const msg = found.unchecked || !mark ? `${text}${UNCHECKED}${more}` : withFolderState(`${text}nothing was deleted${more}`, { mark, items: unsavedItems(p, found, why), ...(made ? { made } : {}) });
    const onlyLoose =
      !savedByPath.size &&
      !found.unchecked &&
      repoWhy.length === 0 &&
      onlyWhy.length === 1 &&
      rawLooseCount > 0 &&
      rawHashed.length === rawLooseCount &&
      onlyWhy[0]!.startsWith('file(s) outside any repository:');
    throw new LightDeleteRefused(msg, !savedByPath.size && rawHashed.length ? { looseFiles: rawHashed, onlyLoose } : undefined);
  }

  /** What `borrowers` says of `p`, or that it took too long: with the checks before it, the answer must reach the portal within its 10 min. The walk goes on, and the next ask finds it done. */
  private async lentInTime(p: string, began: number): Promise<{ why: string } | undefined> {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<{ why: string }>((done) => (timer = setTimeout(() => done({ why: 'the look for clones elsewhere that borrow from it took too long; it is asked again later' }), Math.max(0, began + (this.o.checkMs ?? CHECK_MS) + (this.o.lentMs ?? LENT_MS) - performance.now()))));
    try {
      return await Promise.race([this.o.borrowers!.of(p), late]);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * w11526: what a delete of folder `id` would say of where its repositories are, for a computer whose clean-up is on dry-run and so
   * never asks: `. Warn-only (w11491): ...`, or '' when that is not all that keeps it. Deletes nothing.
   */
  async placedVerdict(id: string, busy: () => number): Promise<string> {
    const p = this.pathOf(id);
    if (!p || !(await holdsPlaced(p))) return '';
    const said = await this.remove(id, { over: true, placed: 'warn', listed: true, busy }).catch((e: Error) => splitFolderState(e.message).why);
    return /\. Warn-only \(w11491\): .*$/s.exec(said)?.[0] ?? '';
  }

  private async move(from: string, to: string): Promise<void> {
    if (!(this.o.fenced && (await fencedFiles([{ op: 'move', path: from, to }])))) fs.renameSync(from, to);
  }

  /** `look`, a whole folder, under its name `p` again: how, or undefined when that did not work now. A scanner may hold a file in it for a moment, so it is tried a few times. */
  private async putBack(p: string, look: string): Promise<string | undefined> {
    for (let i = 0; i < PUT_BACK_TRIES; i++) {
      if (i) await new Promise((r) => setTimeout(r, PUT_BACK_MS));
      if (this.o.fenced && !(await fs.promises.lstat(p).catch(() => undefined)) && (await this.move(look, p).then(() => true, () => false))) return 'put back after its rename';
      const how = await putBackInto(p, look);
      if (how) return how;
    }
    return undefined;
  }

  /** Folders whose copy under the sweep's look name could not be put back yet: in `deleting`, so that nothing is made or started under their number. */
  private readonly stuck = new Set<string>();

  /**
   * w11705: put back every folder the sweep had renamed for its last look when it was cut short (a daemon that ended, a rename Windows
   * refused): it was not deleted, so it is whole. Before its first wait it does what one rename can, so a starting daemon lists them at once.
   */
  async restoreLooked(): Promise<string[]> {
    const d = this.dir();
    const back: string[] = [];
    const later: { id: string; p: string; look: string }[] = [];
    const names = d ? this.read(d) : undefined;
    // Put back or deleted by the other daemon on this root, or by hand: its number is free again.
    if (names) for (const id of [...this.stuck]) if (!names.some(({ name }) => LOOKED_AT.exec(name)?.[1] === id)) this.freed(id);
    for (const { name } of names ?? []) {
      const id = LOOKED_AT.exec(name)?.[1];
      if (!d || !id || (this.deleting.has(id) && !this.stuck.has(id))) continue;
      const p = path.join(d, id);
      const look = path.join(d, name);
      try {
        await this.o.check?.(look);
      } catch {
        continue; // a link leads out of its place: left alone
      }
      try {
        // sync-ok: one rename, at start before the folders are listed, and rarely after a cut-short look
        if (fs.existsSync(p)) throw new Error('its folder was made again');
        // sync-ok: as above
        if (!(this.o.fenced && fencedFilesSync([{ op: 'move', path: look, to: p }]))) fs.renameSync(look, p);
        this.freed(id);
        back.push(p);
      } catch {
        this.stuck.add(id);
        // sync-ok: as above, for one that could not be put back
        this.deleting.set(id, { ...this.entry(d, id, fs.statSync(look, { throwIfNoEntry: false })), status: 'deleting' });
        later.push({ id, p, look });
      }
    }
    for (const { id, p, look } of later) {
      if (!(await this.putBack(p, look))) continue;
      this.freed(id);
      back.push(p);
    }
    return back;
  }

  private freed(id: string): void {
    this.stuck.delete(id);
    this.deleting.delete(id);
    this.changed();
    this.o.onChange?.();
  }

  /** Whether light folder `id` is on disk; undefined: the folder they are in cannot be read now. */
  onDisk(id: string): boolean | undefined {
    const p = this.pathOf(id);
    if (!p) return undefined;
    const names = this.read(path.dirname(p));
    return names && (this.deleting.has(id) || fs.existsSync(p));
  }

  /** The names in the light folders' folder, read off the event loop (w11807: the sweep's timer); undefined: it cannot be read. */
  private async namesLater(d: string): Promise<fs.Dirent[] | undefined> {
    return fs.promises.readdir(d, { withFileTypes: true }).catch(() => undefined);
  }

  /** restoreLooked for a timer: nothing is looked at on the event loop unless a folder waits to be put back. */
  async restoreLookedLater(): Promise<string[]> {
    const d = this.dir();
    if (!this.stuck.size && !(d && (await this.namesLater(d))?.some((n) => LOOKED_AT.test(n.name)))) return [];
    return this.restoreLooked();
  }

  /** trash() off the event loop. */
  async trashLater(): Promise<string[]> {
    const d = this.dir();
    return d ? this.trashOf(d, (await this.namesLater(d)) ?? []) : [];
  }

  /** What is left of folders whose delete was cut short and is not going on now. */
  trash(): string[] {
    const d = this.dir();
    return d ? this.trashOf(d, this.read(d) ?? []) : [];
  }

  private trashOf(d: string, names: { name: string }[]): string[] {
    return names.map((n) => n.name).filter((n) => TRASH.test(n) && ![...this.deleting.keys()].some((id) => n.startsWith(`.trash-${id}-`))).map((n) => path.join(d, n));
  }

  /** Remove what a delete cut short left (trash): a folder gets such a name only once every check passed. */
  async emptyTrash(): Promise<string[]> {
    const gone: string[] = [];
    for (const p of await this.trashLater()) {
      try {
        await this.o.check?.(p);
      } catch {
        continue; // a link leads out of its place: left alone
      }
      await removeTree(p).catch(() => undefined); // tried again at the next look
      if (await fs.promises.access(p).then(() => false, () => true)) gone.push(p);
    }
    return gone;
  }
}
