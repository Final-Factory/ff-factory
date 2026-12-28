/** w11526: what in the git folders themselves counts as somebody's own, and the mark of a folder with a bare repository. */
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { folderMark } from '../machine/folderState.ts';
import { ownInGit } from '../machine/gitOwn.ts';
import { gitExecFileSync } from './safeGit.ts';
import { bareAndTrees, goes, kept, put, sh, SIDE_BY_SIDE } from './w11491PlacedTestKit.ts';

describe('w11526', SIDE_BY_SIDE, () => {
  test('w11526: somebody\'s own things in a git folder keep it and are named; what git writes by itself does not', async (t) => {
    const c = bareAndTrees(t);
    const [record] = fs.readdirSync(path.join(c.bare, 'worktrees'));
    const own: [string, string, RegExp][] = [
      ['notes.txt', 'x', /notes\.txt/],
      ['hooks/pre-commit', '#!/bin/sh\nmake lint\n', /hooks\/pre-commit/],
      ['hooks/pre-push', '#!/bin/sh\ngit lfs pre-push "$@"\nrm x\n', /hooks\/pre-push/],
      ['info/exclude', '# git\nmine/\n', /own in its info\/exclude/],
      ['info/attributes', '*.x diff=mine\n', /own in its info\/attributes/],
      ['description', 'the one with the fix\n', /own in its description/],
      ['lfs/objects/ab/cd/abcd', 'x', /lfs/],
      ['logs/refs/heads/todo', 'call them back\n', /logs\/refs\/heads\/todo/],
      ['refs/heads/todo.txt.lock', 'x', /todo\.txt\.lock/],
      ['refs/heads/left.lock', `${sh(c.bare, 'rev-parse', 'main')}\n`, /left\.lock/],
      [`worktrees/${record}/logs/todo`, 'x', /todo/],
      [`worktrees/${record}/info/todo`, 'x', /info\/todo/],
    ];
    for (const [file, text, why] of own) {
      const p = path.join(c.bare, file);
      const was = fs.existsSync(p) ? fs.readFileSync(p) : undefined;
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, text);
      assert.match(await kept(c), why, file);
      if (was) fs.writeFileSync(p, was);
      else fs.rmSync(p);
      if (file.startsWith('lfs/')) fs.rmSync(path.join(c.bare, 'lfs/objects'), { recursive: true });
    }
    // git-lfs 3.8.1's own hook, as `git lfs install --local` writes it.
    const lfs = (n: string) => `#!/bin/sh\ncommand -v git-lfs >/dev/null 2>&1 || { printf >&2 "\\n%s\\n\\n" "This repository is configured for Git LFS but 'git-lfs' was not found on your path. If you no longer wish to use Git LFS, remove this hook by deleting the '${n}' file in the hooks directory (set by 'core.hookspath'; usually '.git/hooks')."; exit 2; }\ngit lfs ${n} "$@"\n`;
    for (const n of ['pre-push', 'post-checkout', 'post-commit', 'post-merge']) fs.writeFileSync(path.join(c.bare, 'hooks', n), lfs(n));
    sh(c.bare, 'config', 'core.logAllRefUpdates', 'true');
    sh(c.w1, 'commit', '-q', '--allow-empty', '-m', 'only a reflog has it');
    sh(c.w1, 'reset', '-q', '--hard', 'origin/w1'.replace('origin/', 'refs/heads/') + '@{1}');
    sh(c.bare, 'fetch', '-q', 'origin', 'main');
    sh(c.bare, 'fetch', '-q', 'origin', '+refs/heads/*:refs/remotes/origin/*');
    assert.equal(await ownInGit(c.bare), undefined);
    await goes(c);
  });

  test('w11526: a clone inside another goes when saved, and an own hook in its .git keeps it', async (t) => {
    const c = bareAndTrees(t);
    fs.rmSync(c.dir, { recursive: true });
    const outer = path.join(c.dir, 'r');
    gitExecFileSync(['clone', '-q', c.far, outer], { stdio: 'ignore' });
    const inner = path.join(outer, 'build', 'dep');
    gitExecFileSync(['clone', '-q', c.far, inner], { stdio: 'ignore' });
    const hook = path.join(inner, '.git', 'hooks', 'pre-commit');
    fs.writeFileSync(hook, 'mine');
    assert.match(await kept(c), /in its \.git, file\(s\) git did not put there: hooks\/pre-commit/);
    fs.rmSync(hook);
    assert.match(await goes(c), /dep/);
  });

  test('w11526: the folder\'s mark stays when git only touches an object or a pack of a bare repository, and changes with anything new', async (t) => {
    const c = bareAndTrees(t);
    const mark = async () => (await folderMark(c.dir, c.git)) ?? assert.fail('unread');
    const blob = sh(c.bare, 'hash-object', '-w', path.join(c.w1, 'one'));
    const object = path.join(c.bare, 'objects', blob.slice(0, 2), blob.slice(2));
    if (!fs.existsSync(object)) gitExecFileSync(['-C', c.bare, 'unpack-objects', '-q'], { input: gitExecFileSync(['-C', c.far, 'pack-objects', '--all', '--stdout', '-q'], { input: '' }) as Buffer });
    const packs = path.join(c.bare, 'objects', 'pack');
    fs.writeFileSync(path.join(packs, `pack-${'a'.repeat(40)}.pack`), 'x');
    const [record] = fs.readdirSync(path.join(c.bare, 'worktrees'));
    const loose = fs.readdirSync(path.join(c.bare, 'objects')).filter((d) => d.length === 2).flatMap((d) => fs.readdirSync(path.join(c.bare, 'objects', d)).map((f) => path.join(c.bare, 'objects', d, f)));
    assert.ok(loose.length || fs.existsSync(object));
    const first = await mark();
    for (const f of [...loose, path.join(packs, `pack-${'a'.repeat(40)}.pack`)]) fs.utimesSync(f, new Date(), new Date());
    assert.equal(await mark(), first);
    const changes: [string, () => void][] = [
      ['a new object', () => void gitExecFileSync(['-C', c.bare, 'hash-object', '-w', '--stdin'], { input: 'new' })],
      ['a touched index of a worktree', () => fs.utimesSync(path.join(c.bare, 'worktrees', record!, 'index'), new Date(5e11), new Date(5e11))],
      ['a new ref', () => void sh(c.bare, 'branch', 'more', 'main')],
      ['a touched config', () => fs.utimesSync(path.join(c.bare, 'config'), new Date(5e11), new Date(5e11))],
      ['a touched file named as an object, elsewhere', () => (put(c.dir, 'f'.repeat(38)), undefined)],
      ['and its time', () => fs.utimesSync(path.join(c.dir, 'f'.repeat(38)), new Date(5e11), new Date(5e11))],
      ['an object of another size', () => (fs.chmodSync(loose[0] ?? object, 0o644), fs.appendFileSync(loose[0] ?? object, 'x'))],
    ];
    let was = first;
    for (const [what, change] of changes) {
      change();
      const now = await mark();
      assert.notEqual(now, was, what);
      was = now;
    }
  });

  test('w11526: a mark a worker cleared does not count once something is staged in a worktree that was moved out of the folder', async (t) => {
    const c = bareAndTrees(t);
    const out = path.join(c.root, 'moved');
    fs.renameSync(c.w1, out);
    const saved = (await folderMark(c.dir, c.git))!;
    sh(out, 'update-index', '--cacheinfo', `100644,${sh(out, 'rev-parse', 'HEAD:.gitignore')},one`);
    assert.match(await kept(c, { over: true, saved }), /./);
  });

  test('w11526: a folder that only looks like a bare repository keeps every time in its mark', async (t) => {
    const c = bareAndTrees(t);
    const like = path.join(c.dir, 'like');
    for (const d of ['refs', 'objects/ab']) fs.mkdirSync(path.join(like, d), { recursive: true });
    put(like, 'HEAD');
    const file = path.join(like, 'objects', 'ab', 'f'.repeat(38));
    fs.writeFileSync(file, 'mine');
    const was = await folderMark(c.dir, c.git);
    fs.utimesSync(file, new Date(5e11), new Date(5e11));
    assert.notEqual(await folderMark(c.dir, c.git), was);
  });
});
