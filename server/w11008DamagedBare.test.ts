/** w11008: damaged bare repositories, lost worktrees, stale output and caches, and those that may still go (split from w11008DamagedClones.test.ts, w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RepoVerdictCache, setGithubCommitExists, setGithubContains, setGithubMergedPr, reposUnder, touchedWhy, unpushedWorkWhy, type CleanupGuard } from '../server/cleanup.ts';
import { planStaleOutput, STALE_OUTPUT_DEFAULTS } from '../server/staleOutput.ts';
import { runOwnLeftovers } from '../server/ownLeftovers.ts';
import { REAL, both, git, pushed, repo, session } from './test/rareClones.fixtures.ts';

/** Remove the one object `sha` of the repository with git folder `g`, as a damaged disk does. */
const lose = (g: string, sha: string) => fs.rmSync(path.join(g, 'objects', sha.slice(0, 2), sha.slice(2)), { force: true });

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
