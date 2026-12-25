/** w11008: clones a crash or a damaged disk left, caches and output around a repository, and those that may still go (split from w11008RareClones.test.ts, whose one file set its Windows shard's time). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RepoVerdictCache, setGithubCommitExists, setGithubContains, setGithubMergedPr, hasRealCommits, reposUnder, touchedWhy, unpushedWorkWhy, type CleanupGuard } from '../server/cleanup.ts';
import { finishedBulkIn } from '../server/installLeftovers.ts';
import { planStaleOutput, STALE_OUTPUT_DEFAULTS } from '../server/staleOutput.ts';
import { runOwnLeftovers } from '../server/ownLeftovers.ts';
import { REAL, TEST, both, git, pushed, repo, session } from './test/rareClones.fixtures.ts';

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
