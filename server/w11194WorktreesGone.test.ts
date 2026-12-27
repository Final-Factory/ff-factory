/** w11194: a clone with the record of a worktree whose folder is gone (split from w11194Worktrees.test.ts, w11727). */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { sweepClosedClones } from '../machine/closedCloneRescue.ts';
import { git, put, world } from '../scripts/worktreeWorldTestKit.ts';

const admin = (w: ReturnType<typeof world>) => path.join(w.main, '.git', 'worktrees', 'dt-strike');
for (const [name, change, stays] of [
  ['on a commit its remote has (biscuit)', () => {}, undefined],
  ['on a commit no remote has', (_w, old) => (put(path.join(old, 'c.txt'), 'three\n'), git(old, 'add', '.'), git(old, 'commit', '-qm', 'three')), /1 commit only a note or a ref of its own holds/],
  ['with staged changes', (_w, old) => (put(path.join(old, 'c.txt'), 'three\n'), git(old, 'add', '.')), /holds staged changes/],
  ['that is locked', (w, old) => git(w.main, 'worktree', 'lock', old), /it is a locked worktree/],
  ['with a merge under way', (w) => put(path.join(admin(w), 'MERGE_HEAD')), /a git operation is under way/],
  ['that was outside its worker\'s folder', (w) => put(path.join(admin(w), 'gitdir'), path.join(w.root, 'elsewhere', '.git')), /not in this worker's folder/],
  ['behind a link that leads nowhere', (w) => (fs.mkdirSync(path.join(w.root, 'unplugged')), fs.symlinkSync(path.join(w.root, 'unplugged'), path.join(w.session, 'link'), 'junction'), fs.rmdirSync(path.join(w.root, 'unplugged')), put(path.join(admin(w), 'gitdir'), path.join(w.session, 'link', 'x', '.git'))), /cannot be told/],
] as [string, (w: ReturnType<typeof world>, old: string) => void, RegExp | undefined][])
  test(`w11194: a clone with the record of a worktree whose folder is gone, ${name}, ${stays ? 'stays' : 'goes too'}`, async (t) => {
    const w = world(t, false);
    git(w.main, 'worktree', 'remove', '--force', w.tree);
    const old = path.join(w.session, 'dt-strike');
    git(w.main, 'worktree', 'add', '-q', '--detach', old, 'origin/main');
    change(w, old);
    fs.rmSync(old, { recursive: true });
    assert.deepEqual((await sweepClosedClones(w.d)).map((x) => x.dir), stays ? [] : [w.main], w.log.join('\n'));
    if (stays) assert.match(w.log.join('\n'), stays);
    else assert.ok(w.saved('b.txt').includes('two'));
  });
