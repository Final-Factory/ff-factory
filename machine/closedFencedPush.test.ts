/** w11561: a closed worker's clone pushed from inside the fence, on the real fence of each OS (split from closedFenced.test.ts, w11727). */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { readFenced } from '../server/fenceGuard.ts';
import { gitExecFile, gitPipe } from '../server/safeGit.ts';
import { NO_CONFIG } from '../server/testGitConfig.ts';
import { tmpDir } from '../server/testTmp.ts';
import { put, world } from './test/closedFenced.fixtures.ts';
import { type GitRan, rescueCheckout } from './moveRescue.ts';
import { hasLfs, lfsOid } from './moveRescueTestKit.ts';
import { ownGit, pushesTo } from './ownPush.ts';

const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1' };
const git = (cwd: string, ...a: string[]) => execFileSync('git', a, { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

/** A clone in a run's folder with work of every kind that its origin lacks. */
function clone(w: { inside: string; outside: string; root: string }) {
  const remote = path.join(w.outside, 'remote.git');
  const dir = path.join(w.inside, 'ffa-0a1b2c3d', 'work');
  git(w.outside, 'init', '-q', '--bare', '-b', 'main', remote);
  git(w.outside, 'clone', '-q', remote, dir);
  git(dir, 'checkout', '-q', '-b', 'main');
  if (hasLfs) {
    git(dir, 'lfs', 'install', '--local');
    git(dir, 'lfs', 'track', '*.bin');
  }
  put(path.join(dir, 'old.bin'), 'on origin already');
  for (const n of ['one', 'two', 'three']) {
    put(path.join(dir, 'deep', `${n}.txt`), `${n}\n`);
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', n);
  }
  git(dir, 'push', '-q', '-u', 'origin', 'main');
  git(dir, 'checkout', '-q', '-b', 'side', 'HEAD~1');
  put(path.join(dir, 'side.txt'), 'side\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'side');
  git(dir, 'checkout', '-q', '-b', 'both');
  git(dir, 'merge', '-q', '-m', 'both', 'main');
  git(dir, 'checkout', '-q', 'main');
  put(path.join(dir, 'deep', 'one.txt'), 'stashed\n');
  git(dir, 'stash');
  put(path.join(dir, 'committed.bin'), 'committed large file');
  git(dir, 'add', '.');
  git(dir, 'commit', '-qm', 'four');
  put(path.join(dir, 'deep', 'two.txt'), 'edited\n');
  put(path.join(dir, 'new.bin'), 'untracked large file');

  const own = path.join(w.root, 'daemon', 'own');
  const scratch = path.join(w.inside, 'scratch');
  const outsideCalls: { args: string[]; cwd: string; err: string; env?: NodeJS.ProcessEnv }[] = [];
  const fencedCalls: { args: string[]; env?: NodeJS.ProcessEnv }[] = [];
  const rescue = async (mayPush = true) => {
    for (const p of [own, scratch]) {
      fs.rmSync(p, { recursive: true, force: true });
      fs.mkdirSync(p, { recursive: true });
    }
    const run = ownGit(() => 60_000);
    return readFenced([path.dirname(own)], () =>
      rescueCheckout(
        {
          session: '0a1b2c3d',
          request: 'closed',
          save: true,
          targets: [],
          scratch,
          own: { dir: own, mayPush: (url) => mayPush && url.includes('remote.git'), git: async (args, cwd, e) => {
            const r = await run(args, cwd, { GIT_CONFIG_GLOBAL: NO_CONFIG, GIT_CONFIG_NOSYSTEM: '1', ...(args.includes('push') ? { GIT_TRACE: '1' } : {}), ...e });
            outsideCalls.push({ args, cwd, err: r.err, ...(e ? { env: e } : {}) });
            return r;
          } },
          pushEnv: { FF_TEST_TOKEN: 'tok' },
          localOrigin: true,
          rescueBranches: true,
          publish: async () => Promise.reject(new Error('none')),
          git: (args, cwd, e) => {
            fencedCalls.push({ args, ...(e ? { env: e } : {}) });
            return new Promise<GitRan>((ok) => gitExecFile(args, { cwd, env: { ...env, ...e }, maxBuffer: 1e8 }, (err, out, er) => ok({ code: err ? 1 : 0, out, err: er || (err?.message ?? '') })));
          },
        },
        { dir, label: 'clone' },
      ),
    );
  };
  const branches = () => git(remote, 'for-each-ref', '--format=%(refname:short)', 'refs/heads/rescue').split('\n').filter(Boolean);
  const show = (part: RegExp, file: string) => git(remote, 'show', `${branches().find((b) => part.test(b))}:${file}`);
  return { remote, dir, own, scratch, outsideCalls, fencedCalls, rescue, branches, show };
}

test("w11561: a clone's work is pushed from a repository no run can write, and only there is the token", { timeout: 200_000 }, async (t) => {
  const w = world(t, true);
  if ('skip' in w) return t.skip(w.skip);
  const c = clone(w);
  // Origin moved on since the clone last looked, and has branches that end where nothing of the clone's hangs.
  git(c.remote, 'branch', 'early', 'main~2');
  const other = path.join(w.outside, 'other');
  git(w.outside, 'clone', '-q', c.remote, other);
  put(path.join(other, 'later.txt'), 'later\n');
  git(other, 'add', '.');
  git(other, 'commit', '-qm', 'later');
  git(other, 'push', '-q', 'origin', 'main');

  const r = await c.rescue();
  assert.deepEqual([r.error, r.rescue?.error, r.rescue?.pushed], [undefined, undefined, true]);
  assert.equal(c.branches().length, 4);
  const HEAD = /^rescue\/move\/closed-0a1b2c3d-[0-9a-f]{8}$/;
  assert.equal(c.show(HEAD, 'deep/two.txt'), 'edited');
  assert.equal(c.show(HEAD, 'deep/three.txt'), 'three');
  assert.equal(c.show(/-branch-side-/, 'side.txt'), 'side');
  assert.equal(c.show(/-branch-both-/, 'side.txt') + c.show(/-branch-both-/, 'deep/three.txt'), 'sidethree');
  assert.equal(c.show(/-stash0-/, 'deep/one.txt'), 'stashed');
  git(c.remote, 'fsck', '--full', '--strict');
  if (hasLfs) {
    // A file origin shares lfs.storage with the push (moveRescueLfs.test.ts), so what git-lfs says it sent is what counts.
    const sent = c.outsideCalls.filter((x) => x.args.includes('push')).map((x) => [...x.err.matchAll(/tq: sending batch of size (\d+)/g)].reduce((n, m) => n + Number(m[1]), 0));
    assert.equal(sent.slice(1).reduce((n, m) => n + m, 0), 2, `the large files went with it: ${sent.join(' ')}`);
    const kept = (fs.readdirSync(path.join(c.own, 'push.git', 'lfs', 'objects'), { recursive: true }) as string[]).map((f) => path.basename(f));
    for (const x of ['committed large file', 'untracked large file']) assert.ok(kept.includes(lfsOid(x)), x);
  }
  assert.ok(c.outsideCalls.some((x) => x.args.includes('push')));
  for (const x of c.outsideCalls) {
    assert.equal(x.cwd === c.own || x.cwd.startsWith(c.own + path.sep), true, x.args.join(' '));
    for (const v of [...x.args, ...Object.values(x.env ?? {})]) assert.ok(!v?.includes(w.inside), `${x.args[0]} is told of ${v}`);
  }
  assert.equal(c.fencedCalls.some((x) => x.args.includes('push') || x.env?.FF_TEST_TOKEN), false);
  assert.equal(fs.existsSync(path.join(c.own, 'push.git', 'objects', 'info', 'alternates')), false);
});

test('w11561: a clone made with --depth is pushed too', { timeout: 200_000 }, async (t) => {
  const w = world(t, true);
  if ('skip' in w) return t.skip(w.skip);
  const c = clone(w);
  fs.rmSync(c.dir, { recursive: true, force: true });
  git(w.outside, 'clone', '-q', '--depth', '2', pathToFileURL(c.remote).href, c.dir);
  put(path.join(c.dir, 'only.txt'), 'only here\n');
  git(c.dir, 'add', '.');
  git(c.dir, 'commit', '-qm', 'only here');
  const r = await c.rescue();
  assert.deepEqual([r.error, r.rescue?.error, r.rescue?.pushed], [undefined, undefined, true]);
  assert.equal(c.show(/./, 'only.txt'), 'only here');
  assert.equal(git(c.remote, 'rev-list', '--count', c.branches()[0]!), '4');
  assert.equal(fs.existsSync(path.join(c.remote, 'shallow')), false);
});

test("w11561: a clone's work goes only to a repository the computer's owner named", { timeout: 200_000 }, async (t) => {
  const may = pushesTo(['Some-Org/game', 7]);
  for (const u of ['https://github.com/some-org/Game.git', 'https://github.com/Some-Org/game', 'https://github.com/Some-Org/game/']) assert.equal(may(u), true, u);
  for (const u of ['https://github.com/some-org/other', 'https://github.com/other/game', 'https://example.com/some-org/game', 'https://github.com/some-org/game/x']) assert.equal(may(u), false, u);
  assert.equal(pushesTo(undefined)('https://github.com/some-org/game'), false);
  const w = world(t, true);
  if ('skip' in w) return t.skip(w.skip);
  const c = clone(w);
  const r = await c.rescue(false);
  assert.match(r.rescue?.error ?? '', /closedCloneRepos/);
  assert.deepEqual([r.rescue?.pushed, c.outsideCalls, c.branches()], [false, [], []]);
});

test('w11561: commits said to be on origin that are not there make the push fail, and nothing lands', { timeout: 200_000 }, async (t) => {
  const w = world(t, true);
  if ('skip' in w) return t.skip(w.skip);
  const c = clone(w);
  put(path.join(c.dir, 'only.txt'), 'only here\n');
  git(c.dir, 'add', 'only.txt');
  git(c.dir, 'commit', '-qm', 'only here');
  git(c.dir, 'update-ref', 'refs/remotes/origin/gone', 'HEAD');
  const r = await c.rescue();
  assert.notEqual(r.rescue?.pushed, true);
  assert.ok(r.error || r.rescue?.error);
  assert.equal(r.rescue?.bundle, undefined);
  assert.deepEqual(c.branches(), []);
  assert.equal(fs.readFileSync(path.join(c.dir, 'only.txt'), 'utf8'), 'only here\n');
});

test("w11561: a pipe between two gits answers the failure of either, and ends in time", async (t) => {
  const dir = tmpDir('w11561-', t);
  git(dir, 'init', '-q', '-b', 'main', 'from');
  git(dir, 'init', '-q', '--bare', 'to.git');
  const from = path.join(dir, 'from');
  const to = path.join(dir, 'to.git');
  put(path.join(from, 'a'), 'a');
  git(from, 'add', '.');
  git(from, 'commit', '-qm', 'one');
  const head = git(from, 'rev-parse', 'HEAD');
  const pack = { args: ['pack-objects', '--stdout', '-q', '--revs'], cwd: from, input: `${head}\n` };
  const index = { args: ['index-pack', '--stdin'], cwd: to };
  assert.equal((await gitPipe(pack, index, 30_000)).code, 0);
  assert.equal(git(to, 'cat-file', '-t', head), 'commit');
  const noSuch = await gitPipe({ ...pack, input: `${'1'.repeat(40)}\n` }, index, 30_000);
  assert.ok(noSuch.code !== 0 && /1111|bad (?:object|revision)/.test(noSuch.stderr), noSuch.stderr);
  const small = await gitPipe(pack, { ...index, args: [...index.args, '--max-input-size=20'] }, 30_000);
  assert.ok(small.code !== 0 && /maximum allowed size/.test(small.stderr), small.stderr);
  const tight = await gitPipe(pack, { ...index, env: { ...process.env, GIT_ALLOC_LIMIT: '1' } }, 30_000);
  assert.ok(tight.code !== 0 && /alloc/i.test(tight.stderr), tight.stderr);
  const none = await gitPipe(pack, { ...index, cwd: path.join(dir, 'none') }, 30_000);
  assert.notEqual(none.code, 0);
  const slow = await gitPipe(pack, index, 1);
  assert.notEqual(slow.code, 0);
  assert.match(slow.stderr, /not done in/);
});
