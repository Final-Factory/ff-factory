/** w11496: pull requests that ffu's row number scan downloaded keep no closed worker's clone; a commit made in it still does. */
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { CLOSED_CLONE_MS, sweepClosedClones, type ClosedClonesDeps } from '../machine/closedCloneRescue.ts';
import { type GitRun } from '../machine/lightFolders.ts';
import { rescueCheckout } from '../machine/moveRescue.ts';
import { forgetAncestors, type AskGithub } from '../machine/onGithub.ts';
import { setGithubCommitExists, setGithubContains, setGithubMergedPr, unpushedWorkWhy } from './cleanup.ts';
import { run } from './proc.ts';
import { NO_CONFIG } from './testGitConfig.ts';
import { tmpDir } from './testTmp.ts';

beforeEach(() => forgetAncestors());

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@users.noreply.github.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@users.noreply.github.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const commit = (dir: string, file: string): string => {
  fs.writeFileSync(path.join(dir, file), file);
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', file);
  return git(dir, 'rev-parse', 'HEAD');
};
const SCAN = 'refs/ffu-numbers/pr/7';
const HELD = /only a note or a ref of its own holds/;

/** A closed worker's clone with a commit and an edit to save (`sweep` makes them), and pull request 7 as the scan downloaded it. `theirs` is somebody else's clone. */
function world(t: { after: (f: () => void) => void }) {
  const root = fs.realpathSync.native(tmpDir('ffw-w11496-', t));
  const remote = path.join(root, 'remote.git');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  const theirs = path.join(root, 'theirs');
  git(root, 'clone', '-q', remote, theirs);
  git(theirs, 'checkout', '-q', '-B', 'main');
  commit(theirs, 'one');
  git(theirs, 'push', '-q', 'origin', 'main');
  const session = path.join(root, 'tmp', 'ffa-0a1b2c3d');
  const clone = path.join(session, 'ffu');
  fs.mkdirSync(session, { recursive: true });
  git(root, 'clone', '-q', remote, clone);
  const work = () => (commit(clone, 'edit.txt'), fs.writeFileSync(path.join(clone, 'edit.txt'), 'mine'));
  const pull = (sha: string) => (git(theirs, 'push', '-q', '-f', 'origin', `${sha}:refs/pull/7/head`), sha);
  const scan = (sha: string) => git(clone, 'fetch', '-q', '--no-tags', 'origin', `+${sha}:${SCAN}`);
  git(theirs, 'checkout', '-q', '-b', 'pr');
  const head = pull(commit(theirs, 'pr'));
  const moved = () => pull(commit(theirs, 'more'));
  const rebased = () => {
    git(theirs, 'checkout', '-q', '-B', 'pr', 'main');
    return pull(commit(theirs, 'pr-again'));
  };
  const calls: string[] = [];
  /** GitHub: it has every commit of the remote, on a branch or not, and names no pull request for one (as for a closed one). */
  const github: AskGithub = async (p) => {
    calls.push(p);
    const has = (sha: string) => {
      try {
        return git(remote, 'cat-file', '-t', sha) === 'commit';
      } catch {
        return false;
      }
    };
    const asked = /\/commits\/(\w+)\/pulls/.exec(p)?.[1];
    if (asked) return has(asked) ? { status: 200, body: [] } : { status: 422 };
    const [, tip, sha] = /\/compare\/(\w+)\.\.\.(\w+)\?/.exec(p)!;
    if (!has(sha!)) return { status: 404 };
    const ahead = Number(git(remote, 'rev-list', '--count', `${tip}..${sha}`));
    return { status: 200, body: { status: ahead ? 'diverged' : 'behind', ahead_by: ahead, merge_base_commit: { sha: git(remote, 'merge-base', tip!, sha!) } } };
  };
  const asker = (gh: AskGithub): GitRun =>
    Object.assign(
      async (cwd: string, a: string[], e?: Record<string, string>) =>
        a[0] === 'remote' && a[1] === 'get-url' ? { code: 0, stdout: 'https://github.com/o/r.git\n', stderr: '' } : run('git', ['-C', cwd, ...a], { timeoutMs: 60_000, env: { ...env, ...e } }),
      { github: gh },
    );
  const log: string[] = [];
  const s = { during: () => {}, rescues: 0 };
  const d: ClosedClonesDeps = {
    root,
    tempRoots: [path.join(root, 'tmp')],
    closed: [session],
    low: false,
    still: () => true,
    user: async () => undefined,
    guard: () => undefined,
    size: async () => 4e9,
    isPrivate: async () => true,
    rescue: async (dir) => {
      const scratch = path.join(root, 'daemon', `scratch${++s.rescues}`);
      fs.mkdirSync(scratch, { recursive: true });
      const r = await rescueCheckout(
        {
          session: '0a1b2c3d',
          request: 'closed',
          save: true,
          targets: [],
          scratch,
          localOrigin: true,
          rescueBranches: true,
          publish: async () => Promise.reject(new Error('none')),
          git: (args, cwd, e) => new Promise((res) => execFile('git', args, { cwd, env: { ...env, ...e }, maxBuffer: 1e8 }, (err, out, er) => res({ code: err ? 1 : 0, out, err: er }))),
        },
        { dir, label: 'clone' },
      );
      s.during();
      fs.rmSync(scratch, { recursive: true, force: true });
      return r;
    },
    ask: asker(github),
    log: (l) => log.push(l),
    act: true,
    now: () => Date.now() + 2 * CLOSED_CLONE_MS,
  };
  const sweep = () => (work(), sweepClosedClones(d));
  const stays = async (why: RegExp) => {
    assert.deepEqual(await sweep(), [], log.join('\n'));
    assert.ok(fs.existsSync(path.join(clone, 'edit.txt')));
    assert.match(log.join('\n'), why);
  };
  return { root, remote, theirs, clone, session, head, moved, rebased, scan, pull, calls, asker, log, s, d, sweep, stays };
}
type World = ReturnType<typeof world>;

for (const [name, then] of [
  ['is still listed', () => undefined],
  ['got more commits', (w) => w.moved()],
  ['was rebased', (w) => w.rebased()],
] as [string, (w: World) => unknown][])
  test(`w11496: a scanned pull request that ${name} does not keep a closed worker's clone, whose work is saved`, async (t) => {
    const w = world(t);
    w.scan(w.head);
    then(w);
    assert.equal((await w.sweep()).length, 1, w.log.join('\n'));
    assert.equal(fs.existsSync(w.clone), false);
    const saved = git(w.remote, 'for-each-ref', '--format=%(refname)', 'refs/heads/rescue').split('\n').filter(Boolean);
    assert.ok(saved.some((r) => git(w.remote, 'show', `${r}:edit.txt`) === 'mine'));
  });

test('w11496: a commit made in the clone still keeps it: under a scan\'s name, amended after its push, or beside a scanned one', async (t) => {
  const cases: [string, (w: World) => void][] = [
    ['GitHub never had it', (w) => git(w.clone, 'update-ref', SCAN, git(w.clone, 'commit-tree', '-p', 'HEAD', '-m', 'mine', 'HEAD^{tree}'))],
    [
      'pushed, scanned and amended',
      (w) => {
        git(w.clone, 'checkout', '-q', '-b', 'w7-mine');
        const mine = commit(w.clone, 'mine');
        git(w.clone, 'push', '-q', '-f', 'origin', `${mine}:refs/pull/7/head`);
        w.scan(mine);
        w.rebased();
        git(w.clone, 'reset', '-q', '--hard', 'origin/main');
      },
    ],
    ['another ref names it too', (w) => (w.scan(w.head), w.rebased(), git(w.clone, 'update-ref', 'refs/keep/x', SCAN))],
    ['beside a scanned one', (w) => (w.scan(w.head), w.rebased(), git(w.clone, 'update-ref', 'refs/keep/x', git(w.clone, 'commit-tree', '-p', 'HEAD', '-m', 'mine', 'HEAD^{tree}')))],
  ];
  for (const [name, make] of cases)
    await t.test(name, async (t2) => {
      const w = world(t2);
      make(w);
      await w.stays(HELD);
      assert.equal(w.s.rescues, 0);
    });
});

test('w11496: a clone stays when GitHub cannot be asked, and when the pull request that proved a commit saved moved during the push', async (t) => {
  const w = world(t);
  w.scan(w.head);
  w.rebased();
  w.d.ask = w.asker(async () => ({ why: 'it did not answer in time' }));
  await w.stays(/only a note or a ref of its own holds.*could be checked: GitHub could not be asked/);
  const x = world(t);
  git(x.clone, 'checkout', '-q', '-b', 'w7-mine');
  const mine = commit(x.clone, 'mine');
  git(x.clone, 'push', '-q', '-f', 'origin', `${mine}:refs/pull/7/head`);
  x.scan(mine);
  git(x.clone, 'checkout', '-q', 'main');
  git(x.clone, 'branch', '-q', '-D', 'w7-mine');
  x.s.during = () => x.rebased();
  await x.stays(HELD);
  assert.equal(x.s.rescues, 1);
});

test('w11496: the temp clone clean-up holds no clone for a scanned commit GitHub has, and holds one for a commit it lacks', async (t) => {
  t.after(() => {
    setGithubContains(undefined);
    setGithubMergedPr(undefined);
    setGithubCommitExists(undefined);
  });
  const w = world(t);
  const url = 'https://github.com/o/r.git';
  git(w.clone, 'config', `url.${w.remote}.insteadOf`, url);
  git(w.clone, 'remote', 'set-url', 'origin', url);
  git(w.clone, 'fetch', '-q', '--no-tags', w.remote, `+${w.head}:${SCAN}`);
  w.rebased();
  setGithubContains(async () => false);
  setGithubMergedPr(async () => false);
  setGithubCommitExists(async (_slug, sha) => sha === w.head);
  assert.equal(await unpushedWorkWhy(w.clone, 15_000, 0, w.session), undefined);
  git(w.clone, 'update-ref', SCAN, git(w.clone, 'commit-tree', '-p', 'HEAD', '-m', 'mine', 'HEAD^{tree}'));
  assert.match((await unpushedWorkWhy(w.clone, 15_000, 0, w.session)) ?? '', /1 commit of refs\/ffu-numbers\/pr\/7 on no remote/);
});
