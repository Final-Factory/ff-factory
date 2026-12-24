import fs from 'node:fs';
import path from 'node:path';
import { localWorkWhy, norm, within } from '../server/cleanup.ts';
import { hasCleanSuffix, removeTree, renameAway, withoutCleanSuffix } from '../server/renameAway.ts';
import { gitExecFile } from '../server/safeGit.ts';
import { NO_PROMPT, clonesIn } from './moveRescue.ts';

/**
 * w10337: the git clones a stopped worker left in its temp folder while its request is still open. Such a folder stays until the
 * request closes (server/resumable.ts), so on m3 (2026-12-24) seven stopped workers held a full FFU checkout each, about 6.7 GB,
 * that GitHub has whole. This rule removes a clone that can be fetched again exactly as it was, on every OS, and leaves in its
 * place a note (CLONE_NOTE) and a script (CLONE_SCRIPT) that fetches it back at the same branch and commit: the worker that is
 * resumed finds them where the clone was. The rest of the worker's folder is not touched.
 *
 * A clone goes only when its worker is stopped, nothing of it was used for the settle time, no process names the worker's folder,
 * and judgeClone finds nothing in it that GitHub does not have: no change, untracked or odd ignored file, stash, unpushed commit
 * on any branch or tag, operation under way, or other clone or worktree that lives off it. Whatever cannot be read keeps it.
 */
export type PausedClonesMode = 'off' | 'warn' | 'on';
export const PAUSED_CLONES_DEFAULT: PausedClonesMode = 'warn';
/** Unused this long, or this long while the disk is low, before it goes. */
export const PAUSED_CLONE_MS = 6 * 3600_000;
export const PAUSED_CLONE_LOW_MS = 3600_000;
/** Smaller ones are not worth a refetch. */
export const PAUSED_CLONE_MIN_BYTES = 50e6;
export const CLONE_NOTE = 'FF-CLONE-REMOVED.md';
export const CLONE_SCRIPT = 'ff-restore-clone.sh';

/** daemon.json `pausedClonesMode`: "on" removes, "warn" only logs, "off" does neither (the way back). A value it does not know is "warn". */
export function pausedClonesMode(v: unknown): PausedClonesMode {
  if (v === undefined) return PAUSED_CLONES_DEFAULT;
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'on' || s === 'off' ? s : 'warn';
}

export function pausedClonesModeLine(v: unknown): string {
  return `clean-up: stopped workers' pushed clones rule ${pausedClonesMode(v)}${v === undefined ? ' (the default)' : ` (daemon.json pausedClonesMode ${JSON.stringify(v)})`} (w10337)`;
}

/** What is needed to fetch the clone back as it was. */
export interface CloneState {
  url: string;
  /** The branch checked out; undefined on a detached HEAD. */
  branch?: string;
  head: string;
  branches: { name: string; sha: string; upstream?: string }[];
  user: { name?: string; email?: string };
}

/** Ignored files a build makes again; any other ignored file (a note, a proof, a key) keeps the clone. */
const REBUILT = new Set(['target', 'node_modules', '__pycache__', '.venv', '.ds_store', '.pytest_cache', '.mypy_cache', '.ruff_cache']);
/** Files in the git folder that say an operation is under way. */
const UNDER_WAY = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock'];

/** A GitHub remote with no sign-in in it: the only kind a resumed worker can surely fetch from again. */
export function githubUrl(url: string): boolean {
  return /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/i.test(url) || /^(?:ssh:\/\/)?git@github\.com[:/][\w.-]+\/[\w.-]+$/i.test(url);
}

const git = (dir: string, args: string[], timeout = 60_000, env?: NodeJS.ProcessEnv) =>
  new Promise<string>((resolve, reject) =>
    gitExecFile(['--no-optional-locks', '-C', dir, ...args], { encoding: 'utf8', timeout, ...(env ? { env } : {}), windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (e, out) => (e ? reject(e) : resolve(String(out).trimEnd()))),
  );
const lines = (s: string) => s.split('\n').map((l) => l.replace(/\r$/, '')).filter(Boolean);
const real = (p: string) => {
  try {
    return fs.realpathSync.native(p);
  } catch {
    return undefined;
  }
};
/** Branches nobody rewrites: what a clone fetched of them is still on the remote once they moved on. */
const KEPT_BRANCH = /^(?:main|master|release(?:\/.+)?)$/;
const read = (p: string) => {
  try {
    return fs.readFileSync(p, 'utf8');
  } catch {
    return '';
  }
};

/** The clones and worktrees among `all` that `dir` cannot go without breaking: they borrow its objects, live in its git folder or fetch from it. */
export function dependents(dir: string, all: readonly string[]): string[] {
  const inDir = (p: string) => [p, real(p)].some((x) => x && [dir, real(dir)].some((d) => d && (norm(x) === norm(d) || within(x, d))));
  return all.filter((o) => {
    if (norm(o) === norm(dir)) return false;
    const dot = path.join(o, '.git');
    const objects = path.join(dot, 'objects');
    const file = fs.statSync(dot, { throwIfNoEntry: false })?.isFile() ? /^gitdir:\s*(.+)$/m.exec(read(dot))?.[1] : undefined;
    const paths = [
      ...(file ? [path.resolve(o, file.trim())] : []),
      ...lines(read(path.join(objects, 'info', 'alternates'))).map((l) => path.resolve(objects, l.trim())),
      ...[...read(path.join(dot, 'config')).matchAll(/^\s*(?:url|worktree)\s*=\s*"?(?:file:\/\/)?([^"\n]+)/gim)].map((m) => path.resolve(o, m[1]!.trim())),
    ];
    return paths.some(inDir);
  });
}

/** When the clone was last used: its git folder's own files and its first level. Reading a clone's state writes none of them. */
export function lastUsed(dir: string): number {
  const at = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  const g = path.join(dir, '.git');
  return Math.max(at(dir), ...['index', 'HEAD', 'FETCH_HEAD', 'ORIG_HEAD', 'config', path.join('logs', 'HEAD')].map((f) => at(path.join(g, f))), ...fs.readdirSync(dir).map((n) => at(path.join(dir, n))));
}

/** What about the clone's own make-up keeps it, whatever is in it: links, worktrees, submodules, an operation under way, others that need it. */
export function structureWhy(dir: string, all: readonly string[]): string | undefined {
  const g = path.join(dir, '.git');
  if (!fs.lstatSync(g, { throwIfNoEntry: false })?.isDirectory()) return 'it is a worktree of another clone, or its git folder is a link';
  if (fs.existsSync(path.join(g, 'worktrees')) && fs.readdirSync(path.join(g, 'worktrees')).length) return 'it has worktrees of its own';
  if (fs.existsSync(path.join(g, 'modules'))) return 'it has submodules';
  const busy = UNDER_WAY.find((f) => fs.existsSync(path.join(g, f)));
  if (busy) return `a git operation is under way in it (${busy})`;
  const users = dependents(dir, all);
  if (users.length) return `another clone lives off it (${users[0]})`;
  return undefined;
}

/** Why the clone stays, or all it takes to fetch it back. `isRemote` is for tests. */
export async function judgeClone(dir: string, all: readonly string[], isRemote: (url: string) => boolean = githubUrl): Promise<{ keep: string } | { state: CloneState }> {
  const keep = (why: string) => ({ keep: why });
  const odd = structureWhy(dir, all);
  if (odd) return keep(odd);
  try {
    const work = await localWorkWhy(dir, 60_000);
    if (work) return keep(work);
    const hidden = lines(await git(dir, ['ls-files', '-v'])).find((l) => !l.startsWith('H '));
    if (hidden) return keep(`git was told to look away from a file (${hidden})`);
    const ignored = lines(await git(dir, ['status', '--porcelain', '--ignored'])).filter((l) => l.startsWith('!! '));
    const own = ignored.map((l) => l.slice(3).replace(/^"|"$/g, '')).find((p) => !REBUILT.has(path.posix.basename(p.replace(/\/+$/, '')).toLowerCase()));
    if (own) return keep(`it holds an ignored file no build makes again (${own})`);

    const remotes = lines(await git(dir, ['remote']));
    if (remotes.length !== 1 || remotes[0] !== 'origin') return keep('its remotes are not just origin');
    const url = await git(dir, ['config', '--get', 'remote.origin.url']);
    if (!isRemote(url)) return keep('its origin is not a plain GitHub address');
    // A branch name holds no space.
    const refs = lines(await git(dir, ['for-each-ref', '--format=%(refname) %(objectname) %(upstream:short)'])).map((l) => l.split(' '));
    const other = refs.find(([r]) => !/^refs\/(?:heads|tags|remotes\/origin)\//.test(r!));
    if (other) return keep(`it holds a ref of its own (${other[0]})`);
    const there = lines(await git(dir, ['ls-remote', '--heads', '--tags', url], 60_000, { ...process.env, ...NO_PROMPT })).map((l) => l.split('\t'));
    const onRemote = new Map(there.map(([sha, ref]) => [ref!, sha!]));
    const tag = refs.find(([r, sha]) => r!.startsWith('refs/tags/') && onRemote.get(r!) !== sha);
    if (tag) return keep(`the tag ${tag[0]} is not on its remote`);
    // Counted against what the remote holds now, not the clone's own memory of it: a branch deleted there may be gone for good.
    const heads = refs.filter(([r]) => r!.startsWith('refs/heads/'));
    const held = new Set(there.filter(([, r]) => r!.startsWith('refs/heads/')).map(([sha]) => sha!));
    const tips = [
      ...new Set(
        refs
          .filter(([r, sha]) => {
            const b = /^refs\/remotes\/origin\/(.+)$/.exec(r!)?.[1];
            return !!b && b !== 'HEAD' && (held.has(sha!) || (KEPT_BRANCH.test(b) && onRemote.has(`refs/heads/${b}`)));
          })
          .map(([, sha]) => sha!),
      ),
    ];
    if (!tips.length) return keep('its remote has no commit it knows');
    const ahead = Number(await git(dir, ['rev-list', '--count', 'HEAD', '--branches', '--not', ...tips]));
    if (ahead !== 0) return keep(`${ahead} commit(s) of its branches are on no branch of its remote now`);

    const head = await git(dir, ['rev-parse', 'HEAD']);
    const branch = await git(dir, ['symbolic-ref', '-q', '--short', 'HEAD']).catch(() => undefined);
    const user = async (k: string) => (await git(dir, ['config', '--local', '--get', `user.${k}`]).catch(() => '')) || undefined;
    return {
      state: {
        url,
        ...(branch ? { branch } : {}),
        head,
        branches: heads.map(([r, sha, up]) => ({ name: r!.slice('refs/heads/'.length), sha: sha!, ...(up ? { upstream: up } : {}) })),
        user: { name: await user('name'), email: await user('email') },
      },
    };
  } catch (e) {
    return keep(`its git state could not be read (${String((e as Error).message ?? e).split('\n')[0]!.slice(0, 120)})`);
  }
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** The script left where the clone was: run from anywhere, it fetches the clone back into its own folder and removes itself. */
export function restoreScript(s: CloneState): string {
  const out = [
    '#!/usr/bin/env bash',
    '# FF Factory (w10337) removed this clone to free disk space: all of it was on its remote. This fetches it back as it was.',
    'set -euo pipefail',
    'main() {',
    'cd "$(dirname "$0")"',
    'git init -q .',
    // One already half restored (a fetch cut short) is taken up again.
    `git remote add origin ${q(s.url)} 2>/dev/null || true`,
    'git fetch -q --tags origin',
    // A branch deleted on the remote since: GitHub still serves a commit by name.
    `for c in ${[...new Set([s.head, ...s.branches.map((b) => b.sha)])].join(' ')}; do git cat-file -e "$c^{commit}" 2>/dev/null || git fetch -q origin "$c"; done`,
  ];
  if (s.user.name) out.push(`git config user.name ${q(s.user.name)}`);
  if (s.user.email) out.push(`git config user.email ${q(s.user.email)}`);
  out.push(`git checkout -q -f --detach ${s.head}`);
  for (const b of s.branches) {
    out.push(`git update-ref ${q(`refs/heads/${b.name}`)} ${b.sha}`);
    if (b.upstream) out.push(`git branch -q --set-upstream-to=${q(b.upstream)} ${q(b.name)} 2>/dev/null || true`);
  }
  if (s.branch) out.push(`git checkout -q ${q(s.branch)}`);
  out.push(`rm -f ${CLONE_NOTE} ${CLONE_SCRIPT}`, 'git status -sb | head -1', '}', 'main "$@"; exit');
  return `${out.join('\n')}\n`;
}

export function cloneNote(dir: string, s: CloneState, at: Date): string {
  return `# This clone was removed to free disk space

FF Factory's clean-up removed it on ${at.toISOString()} (w10337). Its worker was stopped, and all of it was on its remote: no change, stash or unpushed commit was in it.

- Remote: ${s.url}
- ${s.branch ? `Branch: ${s.branch}` : 'Detached HEAD'}
- Commit: ${s.head}

To get it back exactly as it was, run:

    bash "${path.join(dir, CLONE_SCRIPT).replace(/\\/g, '/')}"
`;
}

/** Removes a judged clone: renamed first, so one with a file open in it (Windows) stays whole; then the note, then the delete. */
export async function removeClone(dir: string, s: CloneState, still: () => boolean, at = new Date()): Promise<string | undefined> {
  if (!still()) return 'its worker was resumed';
  const doomed = await renameAway(dir);
  if (doomed === dir) return 'it could not be renamed';
  try {
    fs.mkdirSync(dir);
    fs.writeFileSync(path.join(dir, CLONE_SCRIPT), restoreScript(s), { mode: 0o755 });
    fs.writeFileSync(path.join(dir, CLONE_NOTE), cloneNote(dir, s, at));
  } catch (e) {
    // No way back was left: the clone goes back instead.
    fs.rmSync(dir, { recursive: true, force: true });
    fs.renameSync(doomed, dir);
    throw e;
  }
  await removeTree(doomed);
  return undefined;
}

/** The rests of removals cut short (`<clone>.ffclean-<ms>`) in a worker's folder: only beside the note that says the clone was judged. */
export async function cloneRests(session: string, depth = 3): Promise<string[]> {
  const out: string[] = [];
  const walk = async (d: string, left: number) => {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true }).catch(() => [] as fs.Dirent[])) {
      if (!e.isDirectory()) continue;
      const p = path.join(d, e.name);
      if (hasCleanSuffix(p)) {
        if (fs.existsSync(path.join(withoutCleanSuffix(p), CLONE_NOTE))) out.push(p);
      } else if (left > 1 && !['.git', 'node_modules', 'target'].includes(e.name)) await walk(p, left - 1);
    }
  };
  await walk(session, depth);
  return out;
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
  /** Whether that folder's worker is still stopped and waited for: asked again right before each delete. */
  still: (session: string) => boolean;
  /** The first running process that names a folder; throws when the processes cannot be read. */
  user: (dir: string) => Promise<string | undefined>;
  /** Bytes the folder's delete frees. */
  size: (dir: string) => Promise<number>;
  log: (line: string) => void;
  remove: boolean;
  now?: () => number;
  /** No clone is begun past this time: the next pass goes on. */
  until?: number;
  isRemote?: (url: string) => boolean;
  minBytes?: number;
  /** Kept between passes: a clone unchanged since is judged again only after an hour, and a verdict is logged once. */
  seen?: CloneMemo;
}

/** One pass over the stopped workers' folders. Answers what it removed (or, without `remove`, would remove). Never throws. */
export async function sweepPausedClones(d: PausedClonesDeps): Promise<{ dir: string; bytes: number }[]> {
  const done: { dir: string; bytes: number }[] = [];
  const now = d.now ?? Date.now;
  const late = () => d.until !== undefined && now() > d.until;
  let every: string[] | undefined;
  const seen: CloneMemo = d.seen ?? new Map();
  for (const [dir] of seen) if (!fs.existsSync(path.join(dir, '.git'))) seen.delete(dir);
  const say = (dir: string, line: string) => {
    if (seen.get(dir)?.said !== line) d.log(line);
    seen.set(dir, { used: lastUsed(dir), at: now(), said: line });
  };
  for (const session of d.paused) {
    if (late()) break;
    // Only a worker's own folder, straight under a temp root in the install folder.
    if (!/^ffa-[\w-]+$/i.test(path.basename(session)) || !d.tempRoots.some((t) => norm(path.dirname(session)) === norm(t)) || !within(session, d.root)) continue;
    if (!fs.lstatSync(session, { throwIfNoEntry: false })?.isDirectory() || !d.still(session)) continue;
    try {
      if (d.remove) for (const r of await cloneRests(session)) if (d.still(session)) await removeTree(r);
      const settled = (await clonesIn(session)).filter((c) => {
        if (norm(c) === norm(session)) return false;
        const used = lastUsed(c);
        const memo = seen.get(c);
        if (memo && memo.used === used && now() - memo.at < MEMO_MS) return false;
        return now() - used >= (d.low ? PAUSED_CLONE_LOW_MS : PAUSED_CLONE_MS);
      });
      if (!settled.length || (await d.user(session))) continue;
      for (const dir of settled) {
        if (late()) break;
        const bytes = await d.size(dir);
        if (bytes < (d.minBytes ?? PAUSED_CLONE_MIN_BYTES)) {
          seen.set(dir, { used: lastUsed(dir), at: now(), said: '' });
          continue;
        }
        // Any worker's clone may borrow from this one, so all of them are looked at, read once a pass.
        every ??= (await Promise.all(d.tempRoots.map((t) => allClones(t)))).flat();
        const v = await judgeClone(dir, every, d.isRemote);
        const gb = `${(bytes / 1e9).toFixed(2)} GB`;
        if ('keep' in v) {
          say(dir, `a stopped worker's clone ${dir} (${gb}) stays: ${v.keep}`);
          continue;
        }
        const what = `a stopped worker's clone ${dir} (${gb}), all of it on ${v.state.url} at ${v.state.branch ?? 'a detached HEAD'} ${v.state.head.slice(0, 10)}`;
        if (!d.remove) {
          say(dir, `would remove ${what}`);
          done.push({ dir, bytes });
          continue;
        }
        // Judging took a while: the worker may be back, or someone may have used the clone.
        const user = await d.user(session);
        const why = user ? `a running process names it (${user.slice(0, 160)})` : now() - lastUsed(dir) < PAUSED_CLONE_LOW_MS ? 'it was used meanwhile' : await removeClone(dir, v.state, () => d.still(session));
        if (why) say(dir, `a stopped worker's clone ${dir} (${gb}) stays: ${why}`);
        else {
          d.log(`removed ${what}; bash ${path.join(dir, CLONE_SCRIPT)} fetches it back`);
          done.push({ dir, bytes });
        }
      }
    } catch (e) {
      d.log(`the clones in ${session} could not be judged: ${(e as Error).message}`);
    }
  }
  return done;
}

/** Every clone in the workers' folders under a temp root. */
export async function allClones(tempRoot: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await fs.promises.readdir(tempRoot, { withFileTypes: true }).catch(() => [] as fs.Dirent[]))
    if (e.isDirectory()) out.push(...(await clonesIn(path.join(tempRoot, e.name))));
  return out;
}
