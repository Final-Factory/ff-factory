/** w11022: a remote that is a folder in the one being removed is no proof that a commit is saved elsewhere. */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { unpushedWorkWhy } from './cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers } from './installLeftovers.ts';
import { planSessionSweep } from './sessionSweep.ts';
import { both, git, pair, place, repo } from './test/localRemotes.fixtures.ts';

test('w11022: two repositories in one folder that are each other\'s remote both hold their commit', async (t) => {
  const { s, out } = place(t);
  const [a, b] = pair(s);
  for (const why of both) for (const r of [a, b]) assert.match((await why(r, undefined, 0, s)) ?? '', /2 commits.* on no remote/);
  for (const r of [a, b]) assert.ok(await unpushedWorkWhy(r), 'judged alone, each still leads back to itself');

  git(out, 'init', '-q', '--bare', 'c.git');
  git(a, 'remote', 'add', 'away', path.join(out, 'c.git'));
  git(a, 'push', '-q', 'away', 'main');
  for (const why of both) for (const r of [a, b]) assert.equal(await why(r, undefined, 0, s), undefined, 'saved outside the folder, b through a');
});

test('w11022: the whole temp folder of a closed worker stays for such a pair and goes once it is saved', async (t) => {
  const { root, s, out } = place(t);
  const [a] = pair(path.join(s, 'work'));
  const done = path.join(root, 'tmp', 'ffa-1a1b2c3d');
  git(out, 'init', '-q', '--bare', 'd.git');
  const d = repo(path.join(done, 'd'));
  git(d, 'remote', 'add', 'origin', path.join(out, 'd.git'));
  git(d, 'push', '-q', '-u', 'origin', 'main');
  // A clone of that finished clone goes with it.
  git(done, 'clone', '-q', d, 'second');
  const tmp = path.join(root, 'tmp');
  const plan = async () => {
    const p = await planInstallLeftovers({
      root, sandboxes: [], tempRoots: [tmp], guard: { keep: [], inUse: [], resumable: [], home: path.join(root, 'home') },
      procs: [], skipFfuSlots: true, closed: [s, done], settings: INSTALL_LEFTOVER_DEFAULTS, now: Date.now() + 48 * 3_600_000,
    });
    return p.items.map((i) => i.path);
  };
  const first = await plan();
  assert.ok(first.includes(done), `an ordinary finished folder goes: ${first.join(', ')}`);
  assert.ok(!first.some((p) => p === s || p.startsWith(path.join(s, 'work'))), first.join(', '));
  git(out, 'init', '-q', '--bare', 'c.git');
  git(a, 'remote', 'add', 'away', path.join(out, 'c.git'));
  git(a, 'push', '-q', 'away', 'main');
  assert.ok((await plan()).includes(s), 'saved since');
});

test('w11022: a pair in two folders keeps both, whichever is removed first', async (t) => {
  const { s, out } = place(t);
  const [a, b] = pair(s, out);
  for (const why of both) {
    assert.match((await why(a, undefined, 0, s)) ?? '', /on no remote/);
    assert.match((await why(b, undefined, 0, out)) ?? '', /on no remote/);
  }
  git(b, 'remote', 'remove', 'origin');
  git(b, 'update-ref', '-d', 'refs/remotes/origin/main');
  for (const why of both) assert.equal(await why(a, undefined, 0, s), undefined, 'b leads nowhere, so it holds the commit itself');
  assert.match((await unpushedWorkWhy(b, undefined, 0, out)) ?? '', /on no remote/);
});

test('w11022: every way of naming a folder in the one removed is seen', async (t) => {
  const { s, out } = place(t);
  const [a, b] = pair(s);
  git(b, 'remote', 'remove', 'origin');
  const why = () => unpushedWorkWhy(a, undefined, 0, s);
  const ways: [string, () => void][] = [
    ['a relative path', () => git(a, 'remote', 'set-url', 'origin', '../b.git')],
    ['a file URL', () => git(a, 'remote', 'set-url', 'origin', pathToFileURL(b).href)],
    ['a push address of its own', () => {
      git(a, 'remote', 'set-url', 'origin', 'https://nowhere.invalid/x.git');
      git(a, 'remote', 'set-url', '--push', 'origin', b);
    }],
    ['an address git rewrites', () => {
      git(a, 'config', '--unset', 'remote.origin.pushurl');
      git(a, 'config', `url.${b}.insteadOf`, 'https://nowhere.invalid/x.git');
    }],
  ];
  if (process.platform !== 'win32') {
    ways.push(['a link outside it', () => {
      git(a, 'config', '--unset', `url.${b}.insteadOf`);
      fs.symlinkSync(b, path.join(out, 'link.git'));
      git(a, 'remote', 'set-url', 'origin', path.join(out, 'link.git'));
    }]);
  }
  for (const [name, set] of ways) {
    set();
    assert.match((await why()) ?? '', /2 commits on no remote/, name);
  }
});

test('w11022: the sweep of a session\'s own folder sees clones at any depth, bare ones, and such pairs', async (t) => {
  const { root, s, out } = place(t);
  pair(path.join(s, 'x', 'y'));
  git(s, 'clone', '-q', '--bare', path.join(s, 'x', 'y', 'a'), 'only.git');
  pair(s);
  fs.mkdirSync(path.join(s, 'build'));
  git(out, 'init', '-q', '--bare', 'd.git');
  const d = repo(path.join(s, 'deep', 'done'));
  git(d, 'remote', 'add', 'origin', path.join(out, 'd.git'));
  git(d, 'push', '-q', '-u', 'origin', 'main');
  const plan = await planSessionSweep({ dir: s, step: 2, root, guard: { home: path.join(root, 'home'), inUse: [], keep: [] }, settings: { graceMin: 10, cloneKeepHours: 6, quietMin: 0 } });
  const of = (l: { path: string }[]) => l.map((i) => path.basename(i.path)).sort();
  assert.deepEqual(of(plan.items), ['build', 'deep']);
  assert.deepEqual(of(plan.listed), ['a', 'b.git', 'only.git', 'x']);
});
