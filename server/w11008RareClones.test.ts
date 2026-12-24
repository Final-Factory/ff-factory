/** w11008: work the clean-up did not see: a lost worktree's commit, a submodule five levels down, a repository deep in a folder or without a working tree. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RepoVerdictCache, setGithubCommitExists, setGithubContains, setGithubMergedPr, hasRealCommits, localWorkWhy, planCleanup, reposUnder, touchedWhy, unpushedWorkWhy, type CleanupGuard } from '../server/cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, finishedBulkIn, planInstallLeftovers } from '../server/installLeftovers.ts';
import { gitKeeps } from '../server/cleanupFolders.ts';
import { planStaleOutput, STALE_OUTPUT_DEFAULTS } from '../server/staleOutput.ts';
import { runOwnLeftovers } from '../server/ownLeftovers.ts';
import { NO_CONFIG } from './testGitConfig.ts';

const REAL = 'Dev <1+dev@users.noreply.github.com>';
const TEST = 'test <test@example.com>';
const git = (cwd: string, who: string, ...a: string[]) => {
  const [, name, email] = /^(.*) <(.*)>$/.exec(who)!;
  const id = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  return execFileSync('git', ['-c', 'protocol.file.allow=always', ...a], { cwd, env: { ...process.env, ...id, GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
};
const both = [unpushedWorkWhy, localWorkWhy];

function session(t: { after: (fn: () => void) => void }): string {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w11008-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const s = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  fs.mkdirSync(s, { recursive: true });
  return s;
}
function repo(dir: string, who = REAL): string {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, who, 'init', '-q', '-b', 'main');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'target/\n');
  git(dir, who, 'add', '.');
  git(dir, who, 'commit', '-qm', 'one');
  return dir;
}
/** A clone at `dir` whose commits are all on its remote, `<name>.git` in `s`. */
function pushed(s: string, dir: string, name: string): string {
  repo(dir);
  git(s, REAL, 'init', '-q', '--bare', '-b', 'main', `${name}.git`);
  git(dir, REAL, 'remote', 'add', 'origin', path.join(s, `${name}.git`));
  git(dir, REAL, 'push', '-q', '-u', 'origin', 'main');
  return dir;
}

test('w11008: a commit only a worktree\'s detached HEAD names keeps its repository, the worktree lost or not', async (t) => {
  const s = session(t);
  const outer = pushed(s, path.join(s, 'outer'), 'outer');
  const main = pushed(s, path.join(outer, 'target', 'main'), 'main');
  const wt = path.join(outer, 'target', 'wt');
  git(main, REAL, 'worktree', 'add', '-q', '--detach', wt);
  for (const why of both) assert.equal(await why(outer), undefined, 'a detached HEAD the remote has');
  git(wt, REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  fs.rmSync(path.join(wt, '.git')); // hidden on Windows, where a hidden file cannot be overwritten
  fs.writeFileSync(path.join(wt, '.git'), `gitdir: ${path.join(s, 'moved', '.git', 'worktrees', 'wt')}\n`);
  for (const why of both) assert.match((await why(outer)) ?? '', /clone target\/main: 1 commit of worktree wt on no remote/);
  fs.rmSync(wt, { recursive: true });
  assert.match((await unpushedWorkWhy(main)) ?? '', /1 commit of worktree wt on no remote/, 'the worktree is gone');

  git(main, REAL, 'push', '-q', 'origin', `${fs.readFileSync(path.join(main, '.git', 'worktrees', 'wt', 'HEAD'), 'utf8').trim()}:refs/heads/saved`);
  for (const why of both) assert.equal(await why(outer), undefined, 'pushed since');
  fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'HEAD'), `${'1'.repeat(40)}\n`);
  assert.equal(await unpushedWorkWhy(main), undefined, 'a commit the repository no longer has');
});

test('w11008: a test\'s own repo with a worktree of a test\'s commit still goes', async (t) => {
  const s = session(t);
  const main = repo(path.join(s, 'w2255-AbC123'), TEST);
  git(main, TEST, 'worktree', 'add', '-q', '--detach', path.join(s, 'wt'));
  git(path.join(s, 'wt'), TEST, 'commit', '-q', '--allow-empty', '-m', 'x');
  assert.equal(await unpushedWorkWhy(main), undefined);
});

test('w11008: a submodule five levels down keeps the clone; one never checked out does not', async (t) => {
  const s = session(t);
  /** A clone with submodules in each other, `levels` deep, all pushed. */
  const nest = (name: string, levels: number): string => {
    let inner: string | undefined;
    for (let i = levels; i >= 0; i--) {
      const dir = pushed(s, path.join(s, `${name}-src${i}`), `${name}${i}`);
      if (inner) {
        git(dir, REAL, 'submodule', 'add', '-q', inner, 'sub');
        git(dir, REAL, 'commit', '-qm', 'sub');
        git(dir, REAL, 'push', '-q');
      }
      inner = path.join(s, `${name}${i}.git`);
    }
    git(s, REAL, 'clone', '-q', inner!, name);
    return path.join(s, name);
  };
  const five = nest('five', 5);
  let at = five;
  for (let i = 1; i <= 4; i++) {
    git(at, REAL, 'submodule', 'update', '-q', '--init');
    at = path.join(at, 'sub');
  }
  assert.equal(await unpushedWorkWhy(five), undefined, 'the fifth is not checked out');
  git(at, REAL, 'submodule', 'update', '-q', '--init');
  at = path.join(at, 'sub');
  git(at, REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  for (const why of both) assert.match((await why(five)) ?? '', /its submodules more than 4 levels down were not checked/);
  git(path.dirname(at), REAL, 'submodule', 'deinit', '-q', '-f', 'sub');
  assert.match((await unpushedWorkWhy(five)) ?? '', /its submodules more than 4 levels down were not checked/, 'its git folder still holds the commit');
});

test('w11008: reposUnder finds a repository at any depth, in any folder, and one without a working tree', async (t) => {
  const s = session(t);
  const deep = repo(path.join(s, 'x', 'a', 'b', 'c', 'd', 'e', 'node_modules', 'Library', 'proto'));
  const bare = path.join(s, 'x', 'only.git');
  git(s, REAL, 'clone', '-q', '--bare', deep, bare);
  const found = (await reposUnder(path.join(s, 'x'))).repos.sort((a, b) => a.repo.length - b.repo.length);
  assert.deepEqual(found, [{ repo: bare, bare: true }, { repo: deep, bare: false }]);
  assert.deepEqual(await reposUnder(bare), { repos: [{ repo: bare, bare: true }] });
  assert.deepEqual(await reposUnder(deep), { repos: [{ repo: deep, bare: false }] });
  assert.deepEqual(await reposUnder(path.join(deep, '.gitignore')), { repos: [] }, 'a file');
  assert.deepEqual(await reposUnder(path.join(s, 'gone')), { repos: [] });
  assert.match((await gitKeeps(path.join(s, 'x'), path.dirname(s))) ?? '', /proto: 1 commit on no remote/, 'ff-leftovers');
});

test('w11008: a bare repository is judged by what it holds', async (t) => {
  const s = session(t);
  const src = repo(path.join(s, 'src'));
  const bare = path.join(s, 'only.git');
  git(s, REAL, 'clone', '-q', '--bare', src, bare);
  for (const why of both) assert.equal(await why(bare), undefined, 'its remote has it all');
  fs.rmSync(src, { recursive: true });
  for (const why of both) assert.match((await why(bare)) ?? '', /1 commit on no remote/);
  fs.writeFileSync(path.join(bare, 'HEAD'), '');
  for (const why of both) assert.equal(await why(bare), 'its git state could not be read');

  const mirror = repo(path.join(s, 'stashed'));
  fs.writeFileSync(path.join(mirror, '.gitignore'), 'x\n');
  git(mirror, REAL, 'stash', '-q');
  git(s, REAL, 'clone', '-q', '--mirror', mirror, 'mirror.git');
  assert.match((await unpushedWorkWhy(path.join(s, 'mirror.git'))) ?? '', /1 stash/);

  const fixture = repo(path.join(s, 'work'), TEST);
  git(s, TEST, 'init', '-q', '--bare', '-b', 'main', 'origin.git');
  git(fixture, TEST, 'push', '-q', path.join(s, 'origin.git'), 'main');
  for (const why of both) assert.equal(await why(path.join(s, 'origin.git')), undefined, 'the remote a test made for its clone');
  const half = path.join(s, 'half.git');
  for (const d of ['objects', 'refs']) fs.mkdirSync(path.join(half, d), { recursive: true });
  fs.writeFileSync(path.join(half, 'HEAD'), '');
  assert.equal(await unpushedWorkWhy(half), undefined, 'a half-deleted one without objects');
});

test('w11008: Claude Code\'s own snapshot of a work tree is no work, a worker\'s commit in one is', async (t) => {
  const s = session(t);
  const own = 'bash-edit-diff <bash-edit-diff@localhost>';
  const src = repo(path.join(s, 'src'), own);
  const at = path.join(s, 'claude-1000', 'bash-edit-diff', '539-939-53f1');
  git(s, own, 'clone', '-q', '--bare', src, at);
  git(at, own, 'remote', 'remove', 'origin');
  for (const why of both) assert.equal(await why(at), undefined);
  assert.match((await unpushedWorkWhy(src)) ?? '', /1 commit on no remote/, 'only there');
  git(src, REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  git(src, REAL, 'push', '-q', at, 'main');
  assert.match((await unpushedWorkWhy(at)) ?? '', /on no remote/);
});

test('w11008: the age rules keep a folder with work deep in it, at any depth and in a bare repository', async (t) => {
  const s = session(t);
  const dir = path.join(s, 'temp');
  const old = (name: string) => path.join(dir, name);
  repo(path.join(old('deep'), 'a', 'b', 'c', 'd', 'e', 'node_modules', 'proto'));
  git(dir, REAL, 'clone', '-q', '--bare', path.join(old('deep'), 'a', 'b', 'c', 'd', 'e', 'node_modules', 'proto'), path.join(old('bare'), 'only.git'));
  git(path.join(old('bare'), 'only.git'), REAL, 'remote', 'remove', 'origin');
  fs.mkdirSync(old('plain'), { recursive: true });
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(s, 'home') };
  const plan = async (repos?: 'pushed') => {
    const rule = { id: 'temp-old', dir, olderThanHours: 1, what: 'old', ...(repos ? { repos } : {}) };
    return (await planCleanup({ rules: [rule], guard, now: Date.now() + 48 * 3_600_000 })).map((i) => path.basename(i.path)).sort();
  };
  for (const repos of ['pushed', undefined] as const) assert.deepEqual(await plan(repos), ['plain'], String(repos));
});

test('w11008: a closed worker\'s temp folder keeps what holds such a repository, says why, and loses the rest', async (t) => {
  const s = session(t);
  const tmp = path.dirname(s);
  const deep = repo(path.join(s, 'legs', 'a', 'b', 'c', 'd', 'node_modules', 'proto'));
  git(s, REAL, 'clone', '-q', '--bare', deep, 'only.git');
  git(path.join(s, 'only.git'), REAL, 'remote', 'remove', 'origin');
  pushed(s, path.join(s, 'done'), 'done');
  // The remote is a folder in the same session: with a real commit it is the only place that has it.
  fs.mkdirSync(path.join(s, 'out'));
  fs.writeFileSync(path.join(s, 'out', 'log.txt'), 'x');
  const p = await planInstallLeftovers({
    root: path.dirname(tmp), sandboxes: [], tempRoots: [tmp], guard: { keep: [], inUse: [], resumable: [], home: path.join(path.dirname(tmp), 'home') },
    procs: [], skipFfuSlots: true, closed: [s], settings: INSTALL_LEFTOVER_DEFAULTS, now: Date.now() + 48 * 3_600_000,
  });
  const gone = (f: string) => p.items.some((i) => path.join(s, f) === i.path || path.join(s, f).startsWith(i.path + path.sep));
  assert.deepEqual(['out', 'done', 'only.git', 'done.git', path.relative(s, deep)].map(gone), [true, true, false, false, false]);
  const why = (f: string) => p.listed.find((l) => l.path === path.join(s, f))?.why ?? '';
  assert.match(why('only.git'), /commits on no remote or a stash/);
  assert.ok(p.listed.some((l) => l.why.includes(deep)), 'the deep one is named');
});

test('w11008: a finished worker\'s caches and test output go only without such a repository in them', async (t) => {
  const s = session(t);
  const lib = (name: string) => {
    for (const d of ['BurstCache', 'ScriptAssemblies', 'Bee', 'PackageCache']) fs.mkdirSync(path.join(s, name, d), { recursive: true });
    return path.join(s, name);
  };
  const held = lib('lib-held');
  const free = lib('lib-free');
  const proto = repo(path.join(held, 'PackageCache', 'x', 'proto'));
  fs.mkdirSync(path.join(s, 'out'));
  git(s, REAL, 'clone', '-q', '--bare', proto, path.join('out', 'only.git'));
  git(path.join(s, 'out', 'only.git'), REAL, 'remote', 'remove', 'origin');
  const { take, keep } = await finishedBulkIn(s, {});
  assert.deepEqual(take.map((x) => x.path), [free]);
  assert.match(keep.find((k) => k.path === held)?.why ?? '', /holds a git repo/);
  assert.match(keep.find((k) => k.path === path.join(s, 'out', 'only.git'))?.why ?? '', /1 commit on no remote/);
});

/** Remove the one object `sha` of the repository with git folder `g`, as a damaged disk does. */
const lose = (g: string, sha: string) => fs.rmSync(path.join(g, 'objects', sha.slice(0, 2), sha.slice(2)), { force: true });

test('w11008: a worktree\'s commit git cannot follow keeps the clone and hides no branch\'s work', async (t) => {
  const s = session(t);
  const main = pushed(s, path.join(s, 'main'), 'main');
  const wt = path.join(s, 'wt');
  git(main, REAL, 'worktree', 'add', '-q', '--detach', wt);
  git(wt, REAL, 'commit', '-q', '--allow-empty', '-m', 'a');
  const parent = git(wt, REAL, 'rev-parse', 'HEAD');
  git(wt, REAL, 'commit', '-q', '--allow-empty', '-m', 'b');
  lose(path.join(main, '.git'), parent);
  assert.match((await unpushedWorkWhy(main)) ?? '', /^the commits of worktree wt could not be read$/);
  git(main, REAL, 'checkout', '-q', '-b', 'side');
  git(main, REAL, 'commit', '-q', '--allow-empty', '-m', 'side');
  git(main, REAL, 'checkout', '-q', 'main');
  assert.match((await unpushedWorkWhy(main)) ?? '', /1 commit of branch side on no remote/);
});

test('w11008: a worktree HEAD a crash left empty, one in a reftable repository and a real one beside a test\'s commits all keep', async (t) => {
  const s = session(t);
  const main = pushed(s, path.join(s, 'main'), 'main');
  git(main, REAL, 'worktree', 'add', '-q', '--detach', path.join(s, 'wt'));
  assert.equal(await unpushedWorkWhy(main), undefined);
  for (const broken of ['', '\0'.repeat(41)]) {
    fs.writeFileSync(path.join(main, '.git', 'worktrees', 'wt', 'HEAD'), broken);
    for (const why of both) assert.match((await why(main)) ?? '', /the commit of its worktree wt could not be read/);
  }

  const table = path.join(s, 'table');
  let reftable = true;
  try {
    git(s, REAL, 'clone', '-q', '--ref-format=reftable', path.join(s, 'main.git'), table);
  } catch {
    reftable = false; // git before 2.45
  }
  if (reftable) {
    git(table, REAL, 'worktree', 'add', '-q', '--detach', path.join(s, 'twt'));
    assert.equal(await unpushedWorkWhy(table), undefined);
    git(path.join(s, 'twt'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
    fs.rmSync(path.join(s, 'twt'), { recursive: true });
    for (const why of both) assert.match((await why(table)) ?? '', /1 commit of worktree twt on no remote/);
  }

  const fixture = repo(path.join(s, 'w2255-AbC123'), TEST);
  git(fixture, TEST, 'worktree', 'add', '-q', '--detach', path.join(s, 'fwt'));
  git(path.join(s, 'fwt'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  fs.rmSync(path.join(fixture, '.git', 'worktrees', 'fwt', 'gitdir'));
  fs.rmSync(path.join(s, 'fwt'), { recursive: true });
  assert.match((await unpushedWorkWhy(fixture)) ?? '', /on no remote/);
  assert.equal(await hasRealCommits(fixture), true);
});

test('w11008: a submodule\'s git folder is judged with its worktrees, its HEAD without a commit or not', async (t) => {
  const s = session(t);
  const outer = pushed(s, path.join(s, 'outer'), 'outer');
  const sub = path.join(outer, '.git', 'modules', 'sub');
  const src = repo(path.join(s, 'src'));
  git(s, REAL, 'clone', '-q', '--bare', src, sub);
  git(sub, REAL, 'fetch', '-q', src, '+refs/heads/*:refs/remotes/origin/*');
  assert.equal(await unpushedWorkWhy(outer), undefined);
  git(sub, REAL, 'worktree', 'add', '-q', '--detach', path.join(s, 'swt'));
  git(path.join(s, 'swt'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  fs.writeFileSync(path.join(sub, 'HEAD'), 'ref: refs/heads/unborn\n');
  assert.match((await unpushedWorkWhy(outer)) ?? '', /submodule git folder \.git\/modules\/sub: 1 commit of worktree swt on no remote/);
});

test('w11008: a bare repository keeps for any ref, a damaged history and a lost HEAD', async (t) => {
  const s = session(t);
  const src = pushed(s, path.join(s, 'src'), 'src');
  const bare = path.join(s, 'copy.git');
  git(s, REAL, 'clone', '-q', '--bare', path.join(s, 'src.git'), bare);
  git(src, REAL, 'commit', '-q', '--allow-empty', '-m', 'one');
  const parent = git(src, REAL, 'rev-parse', 'HEAD');
  git(src, REAL, 'commit', '-q', '--allow-empty', '-m', 'two');
  git(src, REAL, 'push', '-q', bare, 'HEAD:refs/wip/x');
  for (const why of both) assert.match((await why(bare)) ?? '', /2 commits of refs\/wip\/x on no remote/);
  fs.renameSync(path.join(bare, 'HEAD'), path.join(bare, 'lost'));
  assert.deepEqual((await reposUnder(s)).repos.filter((r) => r.repo === bare), [{ repo: bare, bare: true }]);
  for (const why of both) assert.equal(await why(bare), 'its git state could not be read');
  fs.renameSync(path.join(bare, 'lost'), path.join(bare, 'HEAD'));
  lose(bare, parent);
  for (const why of both) assert.equal(await why(bare), 'its git state could not be read');

  const scratch = path.join(s, 'scratch.git');
  git(s, REAL, 'clone', '-q', '--bare', path.join(s, 'src.git'), scratch);
  git(scratch, REAL, 'update-ref', '-d', 'refs/heads/main');
  fs.writeFileSync(path.join(scratch, 'packed-refs'), `${'1'.repeat(40)} refs/remotes/origin/main\n`);
  assert.equal(await unpushedWorkWhy(scratch), undefined, 'only a remote ref is broken');
  git(scratch, REAL, 'update-ref', 'refs/heads/main', git(src, REAL, 'rev-parse', 'HEAD~2'));
  assert.equal(await unpushedWorkWhy(scratch), 'its git state could not be read', 'what the remote has is unknown');
});

test('w11008: a cache with a repository in it keeps the folder around the cache too', async (t) => {
  const s = session(t);
  const web = path.join(s, 'web');
  repo(path.join(web, 'node_modules', 'proto'));
  fs.writeFileSync(path.join(web, 'package.json'), '{}');
  fs.mkdirSync(path.join(web, 'out'));
  fs.writeFileSync(path.join(web, 'out', 'run.txt.tmp'), 'x');
  const { take, keep } = await finishedBulkIn(s);
  assert.deepEqual(take.map((x) => x.path), [path.join(web, 'out')]);
  assert.deepEqual(keep.map((x) => x.path), [path.join(web, 'node_modules')]);
});

test('w11008: a stale output folder with unpushed work deep in it or in a bare repository is listed, not taken', async (t) => {
  const s = session(t);
  const sb = path.join(s, 'sb1');
  repo(path.join(sb, 'Builds', 'w123-x', 'a', 'b', 'proto'));
  git(s, REAL, 'clone', '-q', '--bare', path.join(sb, 'Builds', 'w123-x', 'a', 'b', 'proto'), path.join(sb, 'Builds', 'w124-y', 'only.git'));
  git(path.join(sb, 'Builds', 'w124-y', 'only.git'), REAL, 'remote', 'remove', 'origin');
  fs.mkdirSync(path.join(sb, 'Builds', 'w125-z'));
  pushed(s, path.join(sb, 'Builds', 'w126-p', 'a', 'b', 'saved'), 'saved');
  const now = Date.now() + 90 * 24 * 3_600_000;
  const plan = await planStaleOutput({
    places: [{ kind: 'sandbox', path: sb } as never],
    nightlyRoots: [],
    ctx: { at: new Date(now).toISOString(), open: [], closed: ['w123', 'w124', 'w125', 'w126'] } as never,
    settings: STALE_OUTPUT_DEFAULTS,
    guard: { keep: [], inUse: [], home: os.homedir() } as unknown as CleanupGuard,
    now,
  });
  assert.deepEqual(plan.items.map((x) => path.basename(x.path)).sort(), ['w125-z', 'w126-p']);
  assert.deepEqual(plan.listed.map((x) => path.basename(x.path)).sort(), ['w123-x', 'w124-y']);
});

test('w11008: the record of a lost worktree with work is not pruned', async (t) => {
  const s = session(t);
  const main = pushed(s, path.join(s, 'main'), 'main');
  const add = (n: string) => git(main, REAL, 'worktree', 'add', '-q', '--detach', path.join(s, n));
  const records = () => fs.readdirSync(path.join(main, '.git', 'worktrees'));
  add('wt');
  git(path.join(s, 'wt'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  fs.rmSync(path.join(s, 'wt'), { recursive: true });
  await runOwnLeftovers({ items: [], prune: [main] } as never, async () => undefined);
  assert.deepEqual(records(), ['wt']);
  add('live');
  git(path.join(s, 'live'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work in a worktree still there');
  git(main, REAL, 'push', '-q', 'origin', `${fs.readFileSync(path.join(main, '.git', 'worktrees', 'wt', 'HEAD'), 'utf8').trim()}:refs/heads/saved`);
  await runOwnLeftovers({ items: [], prune: [main] } as never, async () => undefined);
  assert.deepEqual(records(), ['live']);
});

test('w11008: a package tool\'s git cache and a bare repository whose worktree lost its commit still go', async (t) => {
  const s = session(t);
  const src = pushed(s, path.join(s, 'src'), 'src');
  const db = path.join(s, 'uv', 'git-v0', 'db', '0a1b');
  git(s, REAL, 'init', '-q', '--bare', db);
  const sha = git(src, REAL, 'rev-parse', 'HEAD');
  git(db, REAL, 'fetch', '-q', src, `+${sha}:refs/commit/${sha}`);
  for (const why of both) assert.equal(await why(db), undefined);
  git(db, REAL, 'update-ref', `refs/commit/${'1'.repeat(40)}`, sha);
  for (const why of both) assert.match((await why(db)) ?? '', /1 commit of refs\/commit\/1+ on no remote/);

  const bare = path.join(s, 'copy.git');
  git(s, REAL, 'clone', '-q', '--bare', path.join(s, 'src.git'), bare);
  git(bare, REAL, 'worktree', 'add', '-q', '--detach', path.join(s, 'wt'));
  git(path.join(s, 'wt'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  for (const why of both) assert.match((await why(bare)) ?? '', /1 commit of worktree wt on no remote/);
  lose(bare, git(path.join(s, 'wt'), REAL, 'rev-parse', 'HEAD'));
  for (const why of both) assert.equal(await why(bare), undefined);
});

test('w11008: a bare clone of a branch whose pull request merged goes, as a clone with a working tree does', async (t) => {
  t.after(() => [setGithubContains, setGithubMergedPr, setGithubCommitExists].forEach((f) => f(undefined)));
  const s = session(t);
  const bare = path.join(s, 'feat.git');
  git(s, REAL, 'clone', '-q', '--bare', repo(path.join(s, 'src')), bare);
  git(bare, REAL, 'branch', '-m', 'main', 'feat');
  git(bare, REAL, 'config', `url.${path.join(s, 'gone.git')}.insteadOf`, 'https://github.com/o/r.git');
  git(bare, REAL, 'remote', 'set-url', 'origin', 'https://github.com/o/r.git');
  setGithubContains(async () => false);
  setGithubCommitExists(async () => false);
  setGithubMergedPr(async () => undefined);
  for (const why of both) assert.match((await why(bare)) ?? '', /1 commit/, 'nobody could say whether it merged');
  setGithubMergedPr(async () => true);
  for (const why of both) assert.equal(await why(bare), undefined);
});

test('w11008: a folder one repository keeps is answered by that one on the next pass', async (t) => {
  const s = session(t);
  for (const n of ['a', 'b', 'c']) pushed(s, path.join(s, n), n);
  for (const n of ['a', 'b', 'c']) fs.renameSync(path.join(s, `${n}.git`), path.join(path.dirname(s), `${n}.git`));
  for (const n of ['a', 'b', 'c']) git(path.join(s, n), REAL, 'remote', 'set-url', 'origin', path.join(path.dirname(s), `${n}.git`));
  git(path.join(s, 'c'), REAL, 'commit', '-q', '--allow-empty', '-m', 'work');
  const cache = new RepoVerdictCache();
  const { repos } = await reposUnder(s);
  for (const { repo: r } of repos) await cache.check('unpushed', r, () => unpushedWorkWhy(r));
  assert.equal(cache.keptFirst('unpushed', repos)[0]!.repo, path.join(s, 'c'));
  assert.equal(cache.keptFirst('unpushed', repos).length, repos.length);
  assert.deepEqual(cache.keptFirst('local', repos), repos);
});

test('w11008: a subfolder nobody may open keeps its folder by the age check already', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async (t) => {
  const s = session(t);
  const shut = path.join(s, 'run', 'shut');
  fs.mkdirSync(shut, { recursive: true });
  fs.writeFileSync(path.join(s, 'run', 'big.bin'), 'x');
  fs.chmodSync(shut, 0);
  const [touched, { unread }] = await Promise.all([touchedWhy(s, Date.now() + 3_600_000), reposUnder(s)]).finally(() => fs.chmodSync(shut, 0o755));
  assert.equal(touched, 'unreadable', 'as before the wider search: it already kept the folder');
  assert.match(unread ?? '', /EACCES/);
});
