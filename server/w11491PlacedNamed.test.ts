/** w11491: what only the further look into a folder kept for where its repositories are finds, and that the refusal names it. */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { GitRun } from '../machine/lightFolders.ts';
import { UNCHECKED } from '../shared/folderState.ts';
import { bareAndTrees, commit, edit, MODES, put, sh, SIDE_BY_SIDE, WOULD, type C } from './w11491PlacedTestKit.ts';

/** What only the further look sees: the refusal must name it. */
const STAYS: [string, (c: C) => void, RegExp][] = [
  ['a worktree that is gone', (c) => {
    sh(c.bare, 'worktree', 'add', '-q', '--detach', path.join(c.dir, 'w3'), 'main');
    fs.rmSync(path.join(c.dir, 'w3'), { recursive: true });
  }, /its worktree at \S*w3 is not there now or could not be read/],
  ['a file in the bare repository', (c) => put(c.bare, 'notes.md'), /r\.git: file\(s\) git did not put there: notes\.md/],
  ['a file in a folder of the bare repository', (c) => put(c.bare, 'info', 'notes.md'), /r\.git: file\(s\) git did not put there: info\/notes\.md/],
  ['a file among the packs of the bare repository', (c) => put(c.bare, 'objects', 'pack', 'notes.md'), /file\(s\) git did not put there: objects\/pack\/notes\.md/],
  ['a file among the loose objects of the bare repository', (c) => (fs.mkdirSync(path.join(c.bare, 'objects', 'ab'), { recursive: true }), put(c.bare, 'objects', 'ab', 'notes.md')), /file\(s\) git did not put there: objects\/ab\/notes\.md/],
  ['git-lfs files in the bare repository', (c) => (fs.mkdirSync(path.join(c.bare, 'lfs', 'objects', 'ab'), { recursive: true }), put(c.bare, 'lfs', 'objects', 'ab', 'abcd')), /file\(s\) git did not put there: lfs/],
  ['a hook of its own in the bare repository', (c) => put(c.bare, 'hooks', 'pre-push'), /file\(s\) git did not put there: hooks\/pre-push/],
  ['a file in the record of a worktree', (c) => put(c.bare, 'worktrees', 'w1', 'notes.md'), /its record of the worktree w1 holds notes\.md/],
  ['a worktree outside whose record is damaged, so that git lists it no more', (c) => {
    sh(c.bare, 'worktree', 'add', '-q', '--detach', path.join(c.root, 'out'), 'main');
    fs.writeFileSync(path.join(c.bare, 'worktrees', 'out', 'gitdir'), '');
  }, /its record of the worktree out names no repository that was checked/],
  ['a spoilt stash in the bare repository', (c) => fs.writeFileSync(path.join(c.bare, 'refs', 'stash'), ''), /r\.git: its stashes could not be read/],
];
describe('w11491', SIDE_BY_SIDE, () => {
  for (const [what, make, why] of STAYS)
    test(`w11491: ${what} keeps the folder and is named`, async (t) => {
      const c = bareAndTrees(t);
      make(c);
      for (const o of MODES) {
        const text = await c.refused(o);
        assert.doesNotMatch(text, /would delete/);
        assert.match(text, /Warn-only \(w11491\): it would stay: /);
        assert.match(text, why);
      }
    });

  test('w11491: a lone bare repository is checked like a clone: its branch, its stash, its origin', async (t) => {
    const c = bareAndTrees(t);
    for (const w of [c.w1, c.w2]) sh(c.bare, 'worktree', 'remove', w);
    for (const o of MODES) assert.match(await c.refused(o), WOULD);
    c.s.down = true;
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: r\.git: its remote origin did not answer/);
    c.s.down = false;
    c.s.url = c.far;
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: r\.git: its origin is not a remote/);
    c.s.url = 'https://example.com/o/r.git';
    const sha = sh(c.bare, '-c', 'user.name=t', 'commit-tree', '-m', 'mine', '-p', 'main', 'main^{tree}');
    sh(c.bare, 'update-ref', 'refs/heads/mine', sha);
    for (const o of [{ retire: true }]) assert.match(await c.refused(o), /it would stay: r\.git: 1 commit\(s\) its remotes do not have now/);
    sh(c.bare, 'update-ref', '-d', 'refs/heads/mine');
    sh(c.bare, 'update-ref', 'refs/stash', sha);
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: r\.git: it has a stash/);
  });

  test('w11491: a clone and a worktree inside another clone are judged for what is in them', async (t) => {
    const c = bareAndTrees(t);
    for (const w of [c.w1, c.w2]) sh(c.bare, 'worktree', 'remove', w);
    fs.rmSync(c.bare, { recursive: true });
    const r = path.join(c.dir, 'r');
    execFileSync('git', ['clone', '-q', c.far, r], { stdio: 'ignore' });
    sh(r, 'worktree', 'add', '-q', '--detach', path.join(r, 'trees', 'w1'), 'main');
    execFileSync('git', ['clone', '-q', c.far, path.join(r, 'build', 'in')], { stdio: 'ignore' });
    for (const o of MODES) assert.match(await c.refused(o), WOULD, JSON.stringify(o));
    // Its git looks at another folder, so its status says nothing of this one.
    sh(path.join(r, 'build', 'in'), 'config', 'core.worktree', c.seed);
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: r[\\/]build[\\/]in: git does not take this folder for its checkout/);
    sh(path.join(r, 'build', 'in'), 'config', '--unset', 'core.worktree');
    put(r, 'trees', 'w1', 'new.txt');
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: r[\\/]trees[\\/]w1: 1 uncommitted or untracked/);
    fs.rmSync(path.join(r, 'trees', 'w1', 'new.txt'));
    put(r, 'build', 'in', '.env');
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: r[\\/]build[\\/]in: ignored file/);
    fs.rmSync(path.join(r, 'build', 'in', '.env'));
    put(r, 'trees', 'beside.txt');
    for (const o of MODES) assert.doesNotMatch(await c.refused(o), /would delete|would stay/, 'a file beside them is the outer clone\'s own finding');
    fs.rmSync(path.join(r, 'trees', 'beside.txt'));
    // A submodule with a git folder of its own: the clone around it names its commit.
    sh(r, 'update-index', '--add', '--cacheinfo', `160000,${sh(r, 'rev-parse', 'HEAD')},build/in`);
    // Plain git, as the clones above: FF Factory's own git (`sh`) makes no commit beside a submodule (w6630).
    execFileSync('git', ['-C', r, '-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', 'commit', '-q', '-m', 'sub'], { stdio: 'ignore' });
    sh(r, 'push', '-q', 'origin', 'HEAD:main');
    for (const o of MODES) assert.match(await c.refused(o), /it would stay: r[\\/]build[\\/]in: the repository around it has/);
  });

  test('w11491: what a delete asks last is asked too, and a check out of time says so', async (t) => {
    const c = bareAndTrees(t);
    for (const o of MODES) {
      assert.match(await c.refused(o, { places: async () => undefined }), /it would stay: the programs running in it could not be read/);
      assert.match(await c.refused(o, {}, () => 1), /it would stay: a program or an agent runs in it/);
      const walks = { of: async () => assert.fail('a line of text walked the whole install') };
      assert.match(await c.refused(o, { borrowers: walks }), /would delete it: .*Not looked at: whether a clone elsewhere borrows from it/);
      assert.match(await c.refused(o, { checkMs: 0 }), /it would stay: the check ran out of time/);
      let asked = 0;
      const git: GitRun = async (cwd, a, env) => {
        // The branch goes from the remote while the folder is checked.
        if (a[0] === 'ls-remote' && !a.includes('--symref') && ++asked) return { code: 0, stdout: '', stderr: '' };
        return c.git(cwd, a, env);
      };
      assert.match(await c.refused(o, { git }), /it would stay: .*a branch of its remotes moved while it was checked/);
      assert.ok(asked);
    }
  });

  test('w11491: a further look that takes too long ends with the check\'s time, and the refusal still comes', async (t) => {
    const c = bareAndTrees(t);
    let asked = 0;
    let end = (): void => undefined;
    const slow = new Promise<undefined>((done) => (end = () => done(undefined)));
    t.after(() => end());
    // The look for programs never answers. By the clock of the check, not of this test: a slow computer runs out before it.
    assert.match(await c.refused({ over: true }, { checkMs: 20_000, places: () => (asked++, slow) }), /holds what a new clone would lack .*it would stay: the check ran out of time/s);
    assert.ok(asked <= 1);
  });

  test('w11491: a plain delete says nothing of it and decides as before', async (t) => {
    const c = bareAndTrees(t);
    edit(c.w1);
    assert.match(await c.refused({}), /holds work its remotes lack \(w1: 1 uncommitted or untracked file\(s\)\); nothing was deleted$/);
  });

  test('w11491: the look asks GitHub by itself, so it uses up no call of the checks that decide', async (t) => {
    const c = bareAndTrees(t);
    commit(c.w2, 'mine');
    sh(c.w2, 'branch', 'mine');
    for (const w of [c.w1, c.w2]) sh(c.bare, 'worktree', 'remove', w);
    c.s.url = 'https://github.com/o/r.git';
    for (const o of MODES) {
      let [deciding, looking] = [0, 0];
      const git = Object.assign((...a: Parameters<GitRun>) => c.git(...a), { github: async () => (deciding++, { why: 'not now' }) });
      assert.match(await c.refused(o, { git, lookGithub: async () => (looking++, { why: 'its limit of calls was reached' }) }), /it would stay: r\.git: .*its limit of calls was reached/);
      assert.equal(deciding, 0);
      assert.ok(looking);
    }
  });

  test('w11491: a folder whose state could not be read is refused in the words of before', async (t) => {
    const c = bareAndTrees(t);
    for (const w of [c.w1, c.w2]) sh(c.bare, 'worktree', 'remove', w);
    const inner = path.join(c.dir, 'z1', 'inner');
    execFileSync('git', ['clone', '-q', c.far, inner], { stdio: 'ignore' });
    fs.writeFileSync(path.join(inner, '.git', 'index'), 'spoilt');
    const text = await c.refused({ over: true });
    assert.ok(text.endsWith(UNCHECKED), text);
  });
});
