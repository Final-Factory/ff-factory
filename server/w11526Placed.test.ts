/** w11526: lightFolderCap.placed: when a light folder kept only for where its repositories are is deleted, when it stays, and the way back. */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import type { LightFolders } from '../machine/lightFolders.ts';
import { splitFolderState } from '../shared/folderState.ts';
import type { Borrowers } from './borrowers.ts';
import { lightPlacedOf } from './lightCap.ts';
import { gitExecFileSync } from './safeGit.ts';
import { bareAndTrees, type C, commit, edit, folders, goes, kept, MODES, put, sh, SIDE_BY_SIDE, WOULD } from './w11491PlacedTestKit.ts';

describe('w11526', SIDE_BY_SIDE, () => {
  test('w11526: "on" deletes a folder whose bare repository and linked worktrees are all saved, and says why it could', async (t) => {
    for (const o of MODES) {
      const said = await goes(bareAndTrees(t), o);
      assert.match(said, /all checked and saved \(lightFolderCap placed "on", w11526\): .*r\.git \(bare\)/, JSON.stringify(o));
      if (o.retire) assert.match(said, /r\.git/, 'the worker is told what to clone again');
    }
  });

  test('w11526: the way back: "off", "warn" and unset keep it, and a change counts from the next delete, with nothing started again', async (t) => {
    const c = bareAndTrees(t);
    const l = folders(c);
    const cfg: { placed?: unknown } = { placed: 'on' };
    const ask = async (o: Parameters<LightFolders['remove']>[1]) => l.remove('agent1', { ...o, placed: lightPlacedOf(cfg, 'm3') }).catch((e: Error) => splitFolderState(e.message).why);
    for (const o of MODES) {
      cfg.placed = 'warn';
      assert.match(await ask(o), WOULD);
      cfg.placed = { default: 'on', m3: 'off' };
      const off = await ask(o);
      assert.match(off, /holds what a new clone would lack|holds work its remotes lack/);
      assert.doesNotMatch(off, /w11491|w11526/, 'no further look');
      delete cfg.placed;
      assert.match(await ask(o), WOULD);
      assert.match(await l.remove('agent1', o).catch((e: Error) => splitFolderState(e.message).why), WOULD, 'a portal that never sends it');
    }
    assert.ok(fs.existsSync(c.dir));
    cfg.placed = 'on';
    assert.match(await ask({ over: true }), /^Deleted/);
  });

  const UNSAVED: [string, (c: C) => void, RegExp][] = [
    ['an edit in a worktree', (c) => edit(c.w1), /w1/],
    ['an untracked file in a worktree', (c) => put(c.w2, 'note.md'), /w2/],
    ['an ignored .env in a worktree', (c) => put(c.w1, '.env'), /\.env/],
    ['a commit on no remote', (c) => commit(c.w1, 'two'), /commit/],
    ['a commit only a detached HEAD names', (c) => commit(c.w2, 'three'), /commit/],
    ['a stash', (c) => (edit(c.w1), void sh(c.w1, 'stash')), /stash/],
    ['a loose file beside them', (c) => put(c.dir, 'findings.md'), /findings\.md/],
    ['a note', (c) => void sh(c.bare, 'notes', 'add', '-m', 'mine', 'main'), /commit|ref/],
    ['a worktree outside', (c) => void sh(c.bare, 'worktree', 'add', '-q', '--detach', path.join(c.root, 'out'), 'main'), /outside this folder/],
    ['a remote that does not answer', (c) => void (c.s.down = true), /./],
  ];
  for (const [what, make, why] of UNSAVED) {
    test(`w11526: "on" keeps it for ${what}`, async (t) => {
      const c = bareAndTrees(t);
      make(c);
      for (const o of MODES) assert.match(await kept(c, o), why, JSON.stringify(o));
    });
  }

  test('w11526: a clone elsewhere that borrows its objects keeps it, as does a look for one that cannot be asked or takes too long', async (t) => {
    const c = bareAndTrees(t);
    for (const o of MODES) {
      assert.match(await kept(c, o, { borrowers: undefined }), /it would stay: whether a clone elsewhere borrows from it cannot be asked/);
    }
    const never = { of: () => new Promise<undefined>(() => undefined) } as unknown as Borrowers;
    assert.match(await kept(c, { over: true }, { borrowers: never, lentMs: 100 - 3_600_000 }), /took too long; it is asked again later/);
    const other = path.join(c.root, 'other');
    gitExecFileSync(['clone', '-q', '--shared', c.bare, other], { stdio: 'ignore' });
    for (const o of MODES) assert.match(await kept(c, o), /other/);
    fs.rmSync(other, { recursive: true, force: true });
    await goes(c);
  });

  test('w11526: a program in it, an agent on it, or a change while it is checked keeps it', async (t) => {
    const c = bareAndTrees(t);
    assert.match(await kept(c, { over: true }, { places: async () => [{ pid: 7, exe: '/bin/x', cwd: c.w1, args: '' }] as never }), /process|program|runs/i);
    assert.match(await kept(c, { over: true, busy: () => 1 }), /agent|busy|use/i);
    const late = { of: async () => void put(c.w1, 'late.md') } as unknown as Borrowers;
    await assert.rejects(folders(c, { borrowers: late }).remove('agent1', { over: true, placed: 'on' }), /changed while it was checked/);
    assert.ok(fs.existsSync(path.join(c.w1, 'late.md')));
  });

  test('w11526: `listed` and placedVerdict delete nothing, whatever `placed` says', async (t) => {
    const c = bareAndTrees(t);
    assert.match(await kept(c, { over: true, listed: true }), /only listed/);
    assert.match(await folders(c).placedVerdict('agent1', () => 0), /^\. Warn-only \(w11491\): would delete it: /);
    edit(c.w1);
    assert.equal(await folders(c).placedVerdict('agent1', () => 0), '', 'unsaved work is what the sweep itself says');
    assert.ok(fs.existsSync(c.w1));
  });

  test('w11526: over "warn" keeps a bare or nested clone with a commit only squash-merged or a log left over, which over true lets go', async (t) => {
    for (const nested of [true, false]) {
      for (const log of nested ? [false, true] : [false]) {
        const c = bareAndTrees(t);
        fs.rmSync(c.dir, { recursive: true });
        fs.mkdirSync(c.dir);
        const outer = path.join(c.dir, 'r');
        if (nested) gitExecFileSync(['clone', '-q', c.far, outer], { stdio: 'ignore' });
        const at = nested ? path.join(outer, 'build', 'dep') : path.join(c.dir, 'only.git');
        gitExecFileSync(['clone', '-q', ...(nested ? [] : ['--bare']), c.far, at], { stdio: 'ignore' });
        if (log) put(at, 'my.log');
        else {
          const tree = path.join(c.root, 'tree');
          gitExecFileSync(['clone', '-q', c.far, tree], { stdio: 'ignore' });
          commit(tree, 'part');
          sh(at, 'fetch', '-q', tree, 'HEAD:refs/heads/mine');
          put(c.seed, 'part');
          sh(c.seed, 'add', '.');
          sh(c.seed, 'commit', '-q', '-m', 'squashed (#1)');
          sh(c.seed, 'push', '-q', 'origin', 'main');
          sh(at, 'fetch', '-q', 'origin');
        }
        assert.match(await kept(c, { over: 'warn' }), log ? /uncommitted or untracked/ : /commit/, `nested ${nested}, log ${log}`);
        await goes(c);
      }
    }
  });

  test('w11526: a hook that comes into a nested clone after the checks, or a switch to list-only, keeps it', async (t) => {
    const c = bareAndTrees(t);
    fs.rmSync(c.dir, { recursive: true });
    const outer = path.join(c.dir, 'r');
    gitExecFileSync(['clone', '-q', c.far, outer], { stdio: 'ignore' });
    const inner = path.join(outer, 'build', 'dep');
    gitExecFileSync(['clone', '-q', c.far, inner], { stdio: 'ignore' });
    const hook = path.join(inner, '.git', 'hooks', 'pre-commit');
    const late = { of: async () => void put(hook) } as unknown as Borrowers;
    for (const o of MODES) {
      await assert.rejects(folders(c, { borrowers: late }).remove('agent1', { ...o, placed: 'on' }), /changed while it was checked \(.*hooks\/pre-commit/);
      assert.ok(fs.existsSync(hook));
      fs.rmSync(hook);
    }
    assert.match(await kept(c, { over: true, listOnly: () => true }), /only listed/);
    fs.writeFileSync(path.join(inner, '.git', 'refs', 'stash'), '');
    assert.match(await kept(c), /its stashes could not be read/);
    fs.rmSync(path.join(inner, '.git', 'refs', 'stash'));
    await goes(c);
  });

  test('w11526: over "warn" (a plain check after a finished worker\'s) deletes only when the strict look agrees', async (t) => {
    await goes(bareAndTrees(t), { over: 'warn' });
    const c = bareAndTrees(t);
    put(c.w1, '.env');
    assert.match(await kept(c, { over: 'warn' }), /\.env/);
  });
});
