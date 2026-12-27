import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { NO_CLONE_FILE } from './baseClone.ts';
import { writeFileDurable } from './durable.ts';
import { gitSpawnSync, setGitLauncher } from './safeGit.ts';

/**
 * `fffctl base-clone check | save | remove` (w11649): prove that the main portal's clone of the game repo holds nothing
 * that is not on GitHub, keep what is, and empty its folder. docs/portal-on-ffbox-host.md, "The main portal without a clone".
 *
 *   check   reads only, and prints a plan id: what is there now, in twelve hex digits
 *   save    copies what exists only here to data/base-clone-saved/<plan>/ (it goes into the backup with data/)
 *   remove  checks again, refuses on any doubt, on another plan, or on anything unsaved, then deletes what is IN the folder
 *
 * The folder itself is never deleted or replaced: chats run in it (Claude Code names their transcript folder after the path)
 * and fff-agent-views has it bind-mounted, which follows the inode, not the name. git and the delete run as the portal's own
 * account; root only looks where that account cannot (other clones that might borrow this one's objects).
 */

export interface BaseCloneTarget {
  /** The portal's folder, /srv/fff. */
  root: string;
  /** The clone: must be exactly <root>/base. */
  base: string;
  /** Where it was cloned from (fff.conf BASE_REPO_URL). */
  url: string;
  /** How a command runs as the portal's account, e.g. ["runuser", "-u", "fff", "--"]; empty when we already are it. */
  as?: string[];
  /** Where to look for clones that borrow from this one; default every local disk's mount point. */
  searchIn?: string[];
  /** Another folder than /proc (tests). */
  proc?: string;
  now?: () => Date;
}

/** Something that exists only here. `path` for a file or folder in the clone, `sha` for a commit or tag. */
export interface Unsaved {
  kind: 'commit' | 'tag' | 'file';
  id: string;
  what: string;
}

export interface BaseCloneReport {
  state: 'clone' | 'none' | 'half-removed';
  /** Reasons a removal is refused that saving does not settle. */
  doubts: string[];
  unsaved: Unsaved[];
  /** What was looked at and found harmless. */
  notes: string[];
  plan: string;
  /** The saved copy of exactly this plan's unsaved things, when there is one that is whole. */
  saved?: string;
  bytes: number;
}

interface Marker {
  state: 'removing' | 'none';
  plan: string;
  by: string;
  at: string;
  path: string;
  dev: number;
  ino: number;
  freedBytes?: number;
}

const SHA = /^[0-9a-f]{40,64}$/;
const ZERO = /^0+$/;
const DISKS = new Set(['ext2', 'ext3', 'ext4', 'xfs', 'btrfs', 'zfs', 'f2fs']);
const REMOVING = '.git.removing';
/** Above this, what is unsaved is a person's to look at, not a copy to make on a disk that is already short. */
const SAVE_MAX_BYTES = 1024 ** 3;

const slugOfUrl = (url: string) => /github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(url.trim())?.[1]?.toLowerCase() ?? url.trim();
const lines = (s: string) => s.split('\n').map((l) => l.trim()).filter(Boolean);
const inside = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`);
const exists = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false }) !== undefined;
const isDir = (p: string) => fs.lstatSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
const read = (p: string) => (exists(p) ? fs.readFileSync(p, 'utf8') : '');

/** Every file under `dir` (none when it is not there), links not followed. */
function filesUnder(dir: string): string[] {
  if (!isDir(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(path.join(dir, e.name)) : [path.join(dir, e.name)]));
}

interface Out {
  code: number;
  stdout: string;
  stderr: string;
}

class Clone {
  readonly t: BaseCloneTarget;
  readonly gitDir: string;
  constructor(t: BaseCloneTarget) {
    this.t = t;
    this.gitDir = path.join(t.base, '.git');
    // Every git, safeGit's own look at the clone's config too, runs as the portal's account.
    const [cmd, ...pre] = t.as ?? [];
    if (cmd) setGitLauncher(() => ({ cmd, pre, env: { HOME: path.join(t.root, 'home') } }));
  }

  /** A command as the portal's account. */
  run(cmd: string[], o: { cwd?: string; input?: string; env?: Record<string, string> } = {}): Out {
    const opts = {
      cwd: o.cwd ?? '/',
      input: o.input ?? '',
      encoding: 'utf8' as const,
      maxBuffer: 1024 ** 3,
      env: { ...process.env, ...(this.t.as?.length ? { HOME: path.join(this.t.root, 'home') } : {}), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', GIT_LFS_SKIP_SMUDGE: '1', LC_ALL: 'C', ...o.env },
    };
    const [exe, ...args] = [...(cmd[0] === 'git' ? [] : (this.t.as ?? [])), ...cmd];
    const r = exe === 'git' ? gitSpawnSync(args, opts) : spawnSync(exe, args, opts);
    return { code: r.status ?? 1, stdout: r.stdout ?? '', stderr: r.stderr || r.error?.message || '' };
  }

  /** git in the clone; a failure throws, so that no check passes because git did not answer. */
  git(args: string[], input?: string): string {
    const r = this.run(['git', '-C', this.t.base, ...args], { input });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed in ${this.t.base}: ${r.stderr.trim().split('\n')[0]}`);
    return r.stdout;
  }

  /** Those of `shas` this clone has. */
  present(shas: Iterable<string>): string[] {
    const list = [...new Set(shas)].filter((s) => SHA.test(s) && !ZERO.test(s));
    if (!list.length) return [];
    return lines(this.git(['cat-file', '--batch-check=%(objectname) %(objecttype)'], `${list.join('\n')}\n`))
      .filter((l) => !l.endsWith(' missing'))
      .map((l) => l.split(' ')[0]);
  }
}

/** The folder is the one path this may touch, a plain folder on its own disk; the reasons it is not. */
function folderDoubts(t: BaseCloneTarget): string[] {
  const out: string[] = [];
  if (!path.isAbsolute(t.root) || path.resolve(t.root) !== t.root || t.root === '/') return [`${t.root} is not a plain absolute path`];
  if (t.base !== path.join(t.root, 'base')) return [`the clone's path is ${t.base}, not ${path.join(t.root, 'base')}: only that one path is ever emptied`];
  if (!isDir(t.base)) return [`${t.base} is not a folder (or is a symbolic link)`];
  if (fs.realpathSync(t.base) !== t.base) out.push(`${t.base} is reached through a symbolic link (${fs.realpathSync(t.base)})`);
  if (fs.statSync(t.base).dev !== fs.statSync(t.root).dev) out.push(`${t.base} is on another disk than ${t.root}`);
  for (const m of mounts(t)) if (inside(m.at, t.base)) out.push(`something is mounted at ${m.at}`);
  return out;
}

/** The mounts this process sees (Linux). */
function mounts(t: BaseCloneTarget): { at: string; from: string; dev: string; type: string }[] {
  return read(path.join(t.proc ?? '/proc', 'self/mountinfo')).split('\n').filter(Boolean).map((l) => {
    const f = l.split(' ');
    const un = (s: string) => s.replace(/\\([0-7]{3})/g, (_, o: string) => String.fromCharCode(parseInt(o, 8)));
    return { dev: f[2], from: un(f[3]), at: un(f[4]), type: f[f.indexOf('-') + 1] };
  });
}

/** Other repositories and links on this computer that point into the clone, by a search of every local disk. */
function borrowers(t: BaseCloneTarget): { found: string[]; doubts: string[]; searched: string[] } {
  const disks = mounts(t).filter((m) => DISKS.has(m.type) && m.from === '/');
  const searched = t.searchIn ?? [...new Map(disks.reverse().map((m) => [m.dev, m.at])).values()];
  if (!searched.length) return { found: [], searched, doubts: ['no local disk found to search for clones that borrow from this one'] };
  const found: string[] = [];
  const doubts: string[] = [];
  for (const top of searched) {
    const r = spawnSync('find', [top, '-xdev', '-path', t.base, '-prune', '-o', '(', '-path', '*/objects/info/alternates', '-o', '-type', 'l', '-lname', `${t.base}*`, ')', '-print0'], { encoding: 'utf8', maxBuffer: 256 * 1024 ** 2 });
    // A file that went while find ran is no gap in the search; anything else is.
    const gaps = lines(r.stderr ?? '').filter((l) => !/No such file or directory/.test(l));
    if (r.error || gaps.length) doubts.push(`the search of ${top} for clones that borrow from this one was not complete: ${r.error?.message ?? gaps[0]}`);
    for (const f of (r.stdout ?? '').split('\0').filter((x) => x && !inside(x, t.base))) {
      const st = fs.lstatSync(f, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink()) {
        if (inside(path.resolve(path.dirname(f), fs.readlinkSync(f)), t.base)) found.push(`${f} is a link into it`);
        continue;
      }
      const objects = path.dirname(path.dirname(f));
      for (const l of lines(fs.readFileSync(f, 'utf8'))) {
        const to = path.resolve(objects, l);
        if (inside(to, t.base) || (fs.existsSync(to) && inside(fs.realpathSync(to), t.base))) found.push(`${f} borrows its objects`);
      }
    }
  }
  return { found, doubts, searched };
}

/** git processes working in the clone now. */
function gitRunning(t: BaseCloneTarget): string[] {
  const proc = t.proc ?? '/proc';
  if (!isDir(proc)) return [];
  const out: string[] = [];
  for (const pid of fs.readdirSync(proc).filter((d) => /^\d+$/.test(d))) {
    try {
      const comm = fs.readFileSync(path.join(proc, pid, 'comm'), 'utf8').trim();
      if (!/^git(-|$)/.test(comm)) continue;
      const args = fs.readFileSync(path.join(proc, pid, 'cmdline'), 'utf8').split('\0');
      let cwd = '';
      try {
        cwd = fs.readlinkSync(path.join(proc, pid, 'cwd'));
      } catch {
        // gone, or a kernel thread
      }
      if (inside(cwd, t.base) || args.some((a) => inside(a.replace(/^--git-dir=/, ''), t.base))) out.push(`${comm} (pid ${pid})`);
    } catch {
      // it ended while we looked
    }
  }
  return out;
}

/** Final Factory's own clone, which game work uses now: it must be there and be another folder. */
function gameCloneDoubts(t: BaseCloneTarget, c: Clone): string[] {
  const other = path.join(t.root, 'projects', 'final-factory', 'base');
  if (!isDir(path.join(other, '.git'))) return [`Final Factory's own clone is not at ${other}: this one may be the only one`];
  const [a, b] = [fs.statSync(t.base), fs.statSync(other)];
  if (inside(fs.realpathSync(other), t.base) || (a.dev === b.dev && a.ino === b.ino)) return [`Final Factory's clone ${other} is this same folder`];
  // Read as a file, so nothing runs in that clone; handed over as text, because the portal's account may not read it.
  const r = c.run(['git', 'config', '--file', '-', '--get', 'remote.origin.url'], { input: fs.readFileSync(path.join(other, '.git', 'config'), 'utf8') });
  const slug = slugOfUrl(r.stdout);
  return slug === slugOfUrl(c.t.url) ? [] : [`Final Factory's clone ${other} is of "${slug}", not of ${slugOfUrl(c.t.url)}`];
}

const STASH_SUBJECT = /^(WIP on |index on |untracked files on |On [^ ]+: |ff-factory: )/;

/**
 * Those of `commits` that GitHub's `newer` branch tips do not hold. A branch that moved on since this clone last fetched has a
 * tip the clone lacks, so its own history says nothing about the commits below. The tips are fetched into a throwaway
 * repository that borrows this clone's objects through the environment: nothing in the clone changes, and no alternates file
 * is there for the search for borrowers. When GitHub does not hand them over, all of `commits` count as only here.
 */
function notIn(c: Clone, commits: string[], newer: string[], notes: string[]): string[] {
  const made = c.run(['mktemp', '-d']);
  const dir = made.stdout.trim();
  if (made.code !== 0 || !path.isAbsolute(dir)) throw new Error(`no temp folder to compare with GitHub's newer branches: ${made.stderr.trim()}`);
  try {
    const env = { GIT_ALTERNATE_OBJECT_DIRECTORIES: path.join(c.gitDir, 'objects') };
    const git = (args: string[], input?: string) => c.run(['git', '-C', dir, ...args], { env, input });
    const steps = [
      () => git(['init', '-q', '--bare']),
      () => git(['-c', 'gc.auto=0', '-c', 'maintenance.auto=false', 'fetch', '-q', '--no-tags', '--stdin', c.t.url], `${newer.join('\n')}\n`),
      () => git(['rev-list', '--no-walk=unsorted', '--stdin'], `${[...commits, ...newer.map((s) => `^${s}`)].join('\n')}\n`),
    ];
    let r: Out = { code: 0, stdout: '', stderr: '' };
    for (const step of steps) {
      r = step();
      if (r.code !== 0) {
        notes.push(`GitHub's ${newer.length} newer branch tips could not be compared: ${r.stderr.trim().split('\n')[0]}`);
        return commits;
      }
    }
    return lines(r.stdout);
  } finally {
    c.run(['rm', '-rf', dir]);
  }
}

/** Commits and tags that are not on GitHub. Asks GitHub itself: this clone's own copy of its branches can be old. */
function unsavedCommits(c: Clone, notes: string[], doubts: string[]): Unsaved[] {
  // Not from inside the clone: its own config could send the question elsewhere.
  const ls = c.run(['git', 'ls-remote', c.t.url]);
  const listed = lines(ls.stdout).map((l) => l.split(/\s+/));
  const onGitHub = listed.map(([sha]) => sha);
  if (ls.code !== 0 || !onGitHub.length) {
    doubts.push(`GitHub did not say which commits it has (${ls.stderr.trim().split('\n')[0] || 'no branches'})`);
    return [];
  }
  const known = c.present(onGitHub);
  const not = known.map((s) => `^${s}`);
  const newer = listed.filter(([sha, name]) => name?.startsWith('refs/heads/') && !known.includes(sha)).map(([sha]) => sha);
  const missing = (tips: string[]) => {
    const here = tips.length ? lines(c.git(['rev-list', '--stdin'], `${[...tips, ...not].join('\n')}\n`)) : [];
    return here.length && newer.length ? notIn(c, here, newer, notes) : here;
  };

  const refs = lines(c.git(['for-each-ref', '--format=%(objectname) %(objecttype) %(refname)'])).map((l) => {
    const [sha, type, ...name] = l.split(' ');
    return { sha, type, name: name.join(' ') };
  });
  const own = refs.filter((r) => !r.name.startsWith('refs/remotes/'));
  // Where HEAD, the local branches and the stash have been: a commit reset away or a dropped branch's is still found here.
  const logs = filesUnder(path.join(c.gitDir, 'logs')).filter((f) => !f.startsWith(path.join(c.gitDir, 'logs', 'refs', 'remotes')));
  const logged = logs.flatMap((f) => read(f).split('\n').flatMap((l) => l.split(' ').slice(0, 2)));
  const head = c.git(['rev-parse', 'HEAD']).trim();
  const tips = c.present([head, ...own.map((r) => r.sha), ...logged]);
  const out = new Map<string, Unsaved>();
  const subject = (sha: string) => c.git(['log', '-1', '--format=%cI %ce: %s', sha]).trim().slice(0, 160);
  for (const sha of missing(tips)) out.set(sha, { kind: 'commit', id: sha, what: subject(sha) });
  for (const r of own.filter((x) => x.type === 'tag' && !onGitHub.includes(x.sha))) out.set(r.sha, { kind: 'tag', id: r.sha, what: r.name });
  for (const r of own.filter((x) => !['commit', 'tag'].includes(x.type))) doubts.push(`${r.name} names a ${r.type}, not a commit: look at it by hand`);
  notes.push(`refs of its own: ${own.map((r) => r.name).join(', ') || 'none'}; HEAD ${head.slice(0, 12)}; ${logs.length} reflogs; ${refs.length - own.length} copies of GitHub's branches`);

  // Commits nothing names any more. Most were fetched for branches since deleted on GitHub; one made here has the stash's
  // subject or this account's own name on it.
  const loose = lines(c.git(['fsck', '--unreachable', '--no-reflogs', '--connectivity-only', '--no-progress']))
    .map((l) => /^unreachable (?:commit|tag) ([0-9a-f]+)$/.exec(l)?.[1])
    .filter((x): x is string => !!x);
  const lost = missing(c.present(loose)).filter((s) => !out.has(s));
  if (lost.length) {
    const me = /<([^>]*)>/.exec(c.run(['git', '-C', c.t.base, 'var', 'GIT_COMMITTER_IDENT']).stdout)?.[1];
    const rows = c.git(['log', '--no-walk=unsorted', '--stdin', '--format=%H%x1f%ce%x1f%s'], `${lost.join('\n')}\n`).split('\n').filter(Boolean).map((l) => l.split('\x1f'));
    const mine = rows.filter(([, mail, s]) => STASH_SUBJECT.test(s) || (!!me && mail === me));
    for (const [sha, mail, s] of mine) out.set(sha, { kind: 'commit', id: sha, what: `(no branch) ${mail}: ${s}`.slice(0, 160) });
    notes.push(`${lost.length - mine.length} commits of branches since deleted on GitHub, fetched and not made here`);
  }
  // The files behind a local commit's Git LFS pointers may exist only in .git/lfs: a bundle does not hold them.
  const commits = [...out.values()].filter((u) => u.kind === 'commit').map((u) => u.id);
  if (commits.length && c.git(['log', '--no-walk=unsorted', '--stdin', '-m', '--root', '--format=%H', '-G', '^oid sha256:'], `${commits.join('\n')}\n`).trim()) {
    doubts.push('a commit that is not on GitHub changes Git LFS files: save it by hand (git lfs push)');
  }
  return [...out.values()];
}

/** Files git does not have: changed, untracked, ignored, and hooks somebody wrote. Paths are relative to the clone. */
function unsavedFiles(c: Clone, doubts: string[]): Unsaved[] {
  const out: Unsaved[] = [];
  const parts = c.git(['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignored=matching', '--no-renames']).split('\0').filter(Boolean);
  for (const p of parts) {
    const [xy, name] = [p.slice(0, 2), p.slice(3)];
    out.push({ kind: 'file', id: name, what: xy === '??' ? 'untracked' : xy === '!!' ? 'ignored' : `changed (${xy.trim()})` });
  }
  // git status says nothing of a change to a file marked so.
  const hidden = c.git(['ls-files', '-v', '-z']).split('\0').filter((l) => /^([a-z]|S) /.test(l));
  if (hidden.length) doubts.push(`${hidden.length} files are marked assume-unchanged or skip-worktree, so git does not say whether they changed: ${hidden[0].slice(2)}`);
  for (const f of filesUnder(path.join(c.gitDir, 'hooks'))) {
    if (f.endsWith('.sample') || /git lfs /.test(read(f))) continue;
    out.push({ kind: 'file', id: path.relative(c.t.base, f), what: 'a git hook' });
  }
  return out;
}

function gitStateDoubts(c: Clone): string[] {
  const out: string[] = [];
  const g = (...p: string[]) => path.join(c.gitDir, ...p);
  if (!isDir(c.gitDir)) return [`${c.gitDir} is not a folder: this is a linked worktree or a submodule, not a clone`];
  const origin = c.run(['git', '-C', c.t.base, 'config', '--local', '--get-all', 'remote.origin.url']).stdout;
  if (lines(origin).length !== 1 || slugOfUrl(origin) !== slugOfUrl(c.t.url)) out.push(`its origin is "${lines(origin).join(', ')}", not ${c.t.url}`);
  const remotes = lines(c.git(['remote']));
  if (remotes.join() !== 'origin') out.push(`it has other remotes than origin: ${remotes.join(', ')}`);
  if (c.run(['git', '-C', c.t.base, 'config', '--local', '--get', 'core.worktree']).stdout.trim()) out.push('its working tree is set to another folder (core.worktree)');
  for (const [dir, what] of [['worktrees', 'linked worktrees'], ['modules', 'submodules']] as const) {
    if (isDir(g(dir)) && fs.readdirSync(g(dir)).length) out.push(`it has ${what}: ${fs.readdirSync(g(dir)).slice(0, 5).join(', ')}`);
  }
  if (read(g('objects', 'info', 'alternates')).trim()) out.push('it borrows objects from another repository (objects/info/alternates)');
  const busy = ['index.lock', 'HEAD.lock', 'config.lock', 'packed-refs.lock', 'shallow.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'BISECT_LOG', 'rebase-merge', 'rebase-apply'].filter((f) => exists(g(f)));
  if (busy.length) out.push(`git is in the middle of something there: ${busy.join(', ')}`);
  return out;
}

const markerFile = (t: BaseCloneTarget) => path.join(t.root, 'data', NO_CLONE_FILE);
const savedDir = (t: BaseCloneTarget, plan: string) => path.join(t.root, 'data', 'base-clone-saved', plan);

function readMarker(t: BaseCloneTarget): Marker | undefined {
  const text = read(markerFile(t));
  return text ? (JSON.parse(text) as Marker) : undefined;
}

function planOf(t: BaseCloneTarget, unsaved: Unsaved[]): string {
  const st = fs.statSync(t.base);
  const rows = unsaved.map((u) => {
    if (u.kind !== 'file') return [u.kind, u.id];
    const full = path.join(t.base, u.id);
    const all = isDir(full) ? filesUnder(full) : [full];
    return [u.kind, u.id, u.what, ...all.map((f) => { const s = fs.lstatSync(f, { throwIfNoEntry: false }); return s ? `${f}:${s.size}:${s.mtimeMs}` : `${f}:gone`; }).sort()];
  });
  return crypto.createHash('sha256').update(JSON.stringify([t.base, st.dev, st.ino, slugOfUrl(t.url), rows.sort((a, b) => a.join().localeCompare(b.join()))])).digest('hex').slice(0, 12);
}

const sha256 = (file: string) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

/** The saved copy of `plan`, if every file of it is still what was written. */
function wholeSave(t: BaseCloneTarget, plan: string): string | undefined {
  const dir = savedDir(t, plan);
  const text = read(path.join(dir, 'MANIFEST.json'));
  if (!text) return undefined;
  const m = JSON.parse(text) as { plan: string; files: Record<string, string> };
  return m.plan === plan && Object.entries(m.files).every(([f, sum]) => exists(path.join(dir, f)) && sha256(path.join(dir, f)) === sum) ? dir : undefined;
}

/** Bytes on the disk, hard-linked files once. */
function diskUse(dir: string): number {
  const r = spawnSync('du', ['-skx', dir], { encoding: 'utf8' });
  return (Number(/^\d+/.exec(r.stdout ?? '')?.[0]) || 0) * 1024;
}

/** Reads only: writes no file, starts nothing. */
export function checkBaseClone(t: BaseCloneTarget): BaseCloneReport {
  const report: BaseCloneReport = { state: 'clone', doubts: folderDoubts(t), unsaved: [], notes: [], plan: '', bytes: 0 };
  if (report.doubts.length) return report;
  const { doubts, notes } = report;
  const c = new Clone(t);
  report.bytes = diskUse(t.base);
  const marker = readMarker(t);
  if (!exists(c.gitDir)) {
    const st = fs.statSync(t.base);
    if (marker?.state === 'removing' && marker.dev === st.dev && marker.ino === st.ino) return { ...report, state: 'half-removed', plan: marker.plan };
    if (!fs.readdirSync(t.base).length) return { ...report, state: 'none' };
    doubts.push(`${t.base} has files and no .git, and no removal of it was begun: look at it by hand`);
    return report;
  }
  if (exists(path.join(t.root, 'data', 'migrate-h4.mutating'))) doubts.push('a move of Final Factory stopped half way (data/migrate-h4.mutating)');
  if (exists(path.join(t.root, 'data', 'migrate-h4.request'))) doubts.push('a move of Final Factory, or its rollback, is asked for (data/migrate-h4.request)');
  doubts.push(...gameCloneDoubts(t, c));
  const state = gitStateDoubts(c);
  doubts.push(...state);
  // The delete runs as the folder's owner: one folder of somebody else's inside would stop it half way.
  const foreign = spawnSync('find', [t.base, '-xdev', '!', '-user', String(fs.statSync(t.base).uid), '-print'], { encoding: 'utf8', maxBuffer: 256 * 1024 ** 2 });
  if (foreign.status !== 0 || foreign.stdout) doubts.push(`not all of it belongs to the folder's owner: ${lines(foreign.stdout ?? '')[0] ?? lines(foreign.stderr ?? '')[0] ?? 'find failed'}`);
  const running = gitRunning(t);
  if (running.length) doubts.push(`git is running there: ${running.join(', ')}; try again in a minute`);
  const b = borrowers(t);
  doubts.push(...b.doubts, ...b.found.map((f) => `another place on this computer needs it: ${f}`));
  notes.push(`searched for clones that borrow from it, and links into it, in: ${b.searched.join(', ')}`);
  if (isDir(c.gitDir)) {
    try {
      report.unsaved = [...unsavedCommits(c, notes, doubts), ...unsavedFiles(c, doubts)];
    } catch (e) {
      doubts.push((e as Error).message);
    }
  }
  report.plan = planOf(t, report.unsaved);
  if (report.unsaved.length) report.saved = wholeSave(t, report.plan);
  return report;
}

/** Keeps what `check` found only here, under data/, and proves the copy reads back. */
export function saveBaseClone(t: BaseCloneTarget, plan: string): string {
  const r = checkBaseClone(t);
  if (r.state !== 'clone' || !r.plan) throw new Error(`nothing to save: ${r.doubts[0] ?? `${t.base} is ${r.state}`}`);
  if (r.plan !== plan) throw new Error(`what is there changed since that check (now ${r.plan}): read the check again`);
  if (!r.unsaved.length) throw new Error('nothing there exists only there');
  if (r.saved) return r.saved;
  const c = new Clone(t);
  const dir = savedDir(t, plan);
  if (exists(dir)) throw new Error(`${dir} is there already and is not whole: move it away first`);
  const must = (what: string, o: Out) => {
    if (o.code !== 0) throw new Error(`${what} failed: ${o.stderr.trim().split('\n')[0]}`);
    return o.stdout;
  };
  const files = r.unsaved.filter((u) => u.kind === 'file').map((u) => u.id);
  const there = files.filter((f) => exists(path.join(t.base, f)));
  const size = there.reduce((n, f) => n + diskUse(path.join(t.base, f)), 0);
  if (size > SAVE_MAX_BYTES) throw new Error(`${Math.round(size / 1024 ** 2)} MB exist only there: too much to copy without a person looking`);
  must('making the folder', c.run(['mkdir', '-p', '-m', '0700', dir]));
  if (there.length) {
    const tar = path.join(dir, 'files.tar.gz');
    must('the copy of the files', c.run(['tar', '-C', t.base, '--null', '-T', '-', '-czf', tar], { input: there.map((f) => `./${f}`).join('\0') }));
    must('reading the copy of the files back', c.run(['tar', '-tzf', tar]));
  }
  // What was staged, and how the changed files differ from HEAD, deletions included.
  for (const [name, args] of [['staged.patch', ['diff', '--cached', '--binary', 'HEAD']], ['changed.patch', ['diff', '--binary', 'HEAD']]] as const) {
    const text = c.git(['-c', 'diff.external=', ...args, '--no-ext-diff']);
    if (text) must(name, c.run(['tee', path.join(dir, name)], { input: text }));
  }
  const commits = r.unsaved.filter((u) => u.kind !== 'file').map((u) => u.id);
  if (commits.length) {
    // A bundle needs names: they are made in a repository beside it that borrows the clone's objects, never in the clone.
    const tmp = path.join(dir, 'names.git');
    must('git init', c.run(['git', 'init', '-q', '--bare', tmp]));
    must('the names', c.run(['tee', path.join(tmp, 'objects', 'info', 'alternates')], { input: `${path.join(c.gitDir, 'objects')}\n` }));
    must('the names', c.run(['git', '-C', tmp, 'update-ref', '--stdin'], { input: commits.map((s) => `create refs/saved/${s} ${s}\n`).join('') }));
    const onGitHub = c.present(lines(must('git ls-remote', c.run(['git', 'ls-remote', t.url]))).map((l) => l.split(/\s/)[0]));
    const bundle = path.join(dir, 'commits.bundle');
    must('the bundle', c.run(['git', '-C', tmp, 'bundle', 'create', '-q', bundle, '--stdin'], { input: `${[...commits.map((s) => `refs/saved/${s}`), ...onGitHub.map((s) => `^${s}`)].join('\n')}\n` }));
    const heads = lines(must('reading the bundle back', c.run(['git', '-C', tmp, 'bundle', 'list-heads', bundle]))).map((l) => l.split(' ')[0]);
    must('checking the bundle', c.run(['git', '-C', tmp, 'bundle', 'verify', '-q', bundle]));
    const left = commits.filter((s) => !heads.includes(s));
    if (left.length) throw new Error(`the bundle lacks ${left.join(', ')}`);
    must('clean-up', c.run(['rm', '-rf', '--', tmp]));
  }
  must('git config', c.run(['cp', '--', path.join(c.gitDir, 'config'), path.join(dir, 'config')]));
  const sums = Object.fromEntries(fs.readdirSync(dir).map((f) => [f, sha256(path.join(dir, f))]));
  const manifest = { plan, at: (t.now?.() ?? new Date()).toISOString(), from: t.base, url: t.url, unsaved: r.unsaved, files: sums };
  must('the manifest', c.run(['tee', path.join(dir, 'MANIFEST.json')], { input: `${JSON.stringify(manifest, null, 2)}\n` }));
  const whole = wholeSave(t, plan);
  if (!whole) throw new Error(`the copy in ${dir} does not read back`);
  return whole;
}

export interface RemovalResult {
  freedBytes: number;
  availBefore: number;
  availAfter: number;
}

const avail = (dir: string) => {
  const s = fs.statfsSync(dir);
  return s.bavail * s.bsize;
};

/** Empties the folder, once the check made right now has no doubt, is the plan that was read, and leaves nothing unsaved. */
export function removeBaseClone(t: BaseCloneTarget, plan: string, by: string): RemovalResult {
  if (!/^[a-z0-9_-]{2,40}$/i.test(by)) throw new Error('--by LOGIN: the person who said to remove it');
  const r = checkBaseClone(t);
  if (r.doubts.length) throw new Error(`refused, nothing was touched: ${r.doubts.join('; ')}`);
  if (r.state === 'none') throw new Error(`${t.base} is empty already: nothing to remove`);
  if (r.plan !== plan) throw new Error(`refused, nothing was touched: what is there is ${r.plan} now, not the ${plan} that was checked. Run check and read it again`);
  if (r.unsaved.length && !r.saved) throw new Error(`refused, nothing was touched: ${r.unsaved.length} things exist only there. Run save first`);
  const c = new Clone(t);
  const st = fs.statSync(t.base);
  const availBefore = avail(t.root);
  const write = (m: Marker) => {
    writeFileDurable(markerFile(t), `${JSON.stringify(m)}\n`);
    const data = fs.statSync(path.join(t.root, 'data'));
    if (process.getuid?.() === 0) fs.chownSync(markerFile(t), data.uid, data.gid);
  };
  const marker: Marker = { state: 'removing', plan, by, at: (t.now?.() ?? new Date()).toISOString(), path: t.base, dev: st.dev, ino: st.ino };
  if (r.state === 'clone') {
    write(marker);
    // First, in one step, no longer a repository: a refresh that starts now finds no clone rather than half of one.
    const moved = c.run(['mv', '--', c.gitDir, path.join(t.base, REMOVING)]);
    if (moved.code !== 0) {
      fs.rmSync(markerFile(t));
      throw new Error(`nothing was removed: ${moved.stderr.trim().split('\n')[0]}`);
    }
  }
  // From inside the folder, on its disk only, links not followed: the names given to find are relative to it.
  const del = c.run(['find', '.', '-xdev', '-mindepth', '1', '-delete'], { cwd: t.base });
  const left = fs.readdirSync(t.base);
  if (del.code !== 0 || left.length) throw new Error(`half removed (${left.length} entries left in ${t.base}): ${del.stderr.trim().split('\n')[0] || 'something wrote there'}. Run the same remove again`);
  const after = fs.statSync(t.base);
  if (after.ino !== st.ino || after.dev !== st.dev) throw new Error(`${t.base} is not the folder it was: the agents' mount of it must be made again (fff-agent-views)`);
  const availAfter = avail(t.root);
  write({ ...marker, state: 'none', freedBytes: r.bytes });
  return { freedBytes: r.bytes, availBefore, availAfter };
}

const mb = (n: number) => `${(n / 1024 ** 2).toFixed(0)} MB`;

export function reportText(t: BaseCloneTarget, r: BaseCloneReport): string {
  const out: string[] = [`${t.base}: ${r.state === 'clone' ? `a clone, ${mb(r.bytes)} on disk` : r.state === 'none' ? 'empty, no clone' : `half removed, ${mb(r.bytes)} left`}`];
  for (const n of r.notes) out.push(`  looked at: ${n}`);
  for (const u of r.unsaved.slice(0, 40)) out.push(`  ONLY HERE: ${u.kind} ${u.id} ${u.what}`);
  if (r.unsaved.length > 40) out.push(`  ... and ${r.unsaved.length - 40} more only here`);
  for (const d of r.doubts) out.push(`  DOUBT: ${d}`);
  if (r.doubts.length) out.push(`result: a removal is REFUSED (${r.doubts.length} doubts)`);
  else if (r.state === 'none') out.push('result: nothing to remove');
  else if (r.unsaved.length && !r.saved) out.push(`result: ${r.unsaved.length} things exist only here: fffctl base-clone save --plan ${r.plan} --by LOGIN, then check again`);
  else out.push(`${r.saved ? `saved: ${r.saved}\n` : ''}result: nothing here is only here${r.saved ? ' and unsaved' : ''}. Nothing was changed. To remove it: fffctl base-clone remove --plan ${r.plan} --by LOGIN`);
  return out.join('\n');
}

function main(argv: string[]) {
  const [action, root, base, url, user, ...rest] = argv;
  const opt = (name: string) => (rest.includes(name) ? rest[rest.indexOf(name) + 1] : undefined);
  const usage = 'Usage: node server/baseCloneRemoval.ts check|save|remove ROOT BASE URL USER [--plan PLAN --by LOGIN]';
  if (!['check', 'save', 'remove'].includes(action) || !user || rest.length !== (action === 'check' ? 0 : 4)) throw new Error(usage);
  // The one path this is for; a fixture's only in the unit tests of the shell scripts.
  if (base !== '/srv/fff/base' && process.env.FFF_TEST_NOROOT !== '1') throw new Error(`refused: ${base} is not /srv/fff/base`);
  const t: BaseCloneTarget = { root, base, url, as: process.getuid?.() === 0 ? ['runuser', '-u', user, '--'] : [], ...(process.env.FFF_TEST_NOROOT === '1' ? { searchIn: [root] } : {}) };
  if (action === 'check') {
    const r = checkBaseClone(t);
    console.log(reportText(t, r));
    process.exitCode = r.doubts.length || (r.unsaved.length && !r.saved) ? 1 : 0;
    return;
  }
  const [plan, by] = [opt('--plan'), opt('--by')];
  if (!plan || !/^[0-9a-f]{12}$/.test(plan) || !by) throw new Error(usage);
  if (action === 'save') {
    console.log(`saved in ${saveBaseClone(t, plan)} (asked for by ${by}); the clone was not changed`);
    return;
  }
  const r = removeBaseClone(t, plan, by);
  console.log(`removed: ${base} is an empty folder now (the same one: chats and mounts keep it), for ${by}`);
  console.log(`freed: ${mb(r.freedBytes)} by its size; free on the disk: ${mb(r.availBefore)} before, ${mb(r.availAfter)} after`);
  console.log('to go back: fffctl base-clone restore --by LOGIN (a fresh clone from GitHub)');
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename)) {
  try {
    main(process.argv.slice(2));
  } catch (e) {
    console.error(`base-clone: ${(e as Error).message}`);
    process.exit(1);
  }
}
