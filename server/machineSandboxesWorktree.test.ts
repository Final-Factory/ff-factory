import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { treeBytes } from '../machine/sandboxes.ts';
import { repos, pool, ready } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests (docs/machines.md): worktree creation: a worktree of the main clone with a warm Library, a Library seeded from another sandbox, treeBytes.
 * One of the server/machineSandboxes*.test.ts files split out of machineSandboxes.test.ts (w5826), and out of
 * machineSandboxesEditors.test.ts (w7767: 206 s on a slow-disk Windows runner, past the shard's 180 s cap); helpers in
 * machineSandboxesTestKit.ts.
 */

test('machine sandboxes: a worktree of the main clone on its own branch, a warm Library, removed cleanly', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r);
  const created = await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: true, startUnity: false });
  assert.equal(created.status, 'creating');
  assert.equal(created.path, path.join(r.sbRoot, 'sb1'));
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  assert.equal(fs.readFileSync(path.join(dir, 'README.md'), 'utf8').replace(/\r\n/g, '\n'), 'game\n', 'checked out');
  assert.equal(fs.readFileSync(path.join(dir, 'Library', 'Artifacts', 'warm.bin'), 'utf8'), 'imported', "the main clone's Library, copied");
  // The copied Library's stale script mappings: the first editor start reimports the scripts, via a script git ignores.
  const script = path.join(dir, 'Assets', '__FFFactoryReimport', 'Editor', 'ScriptReimportAfterLibraryCopy.cs');
  assert.match(fs.readFileSync(script, 'utf8'), /ImportAsset\(p, ImportAssetOptions\.ForceUpdate\)[\s\S]*DeleteAsset\(Folder\)/);
  fs.writeFileSync(path.join(dir, 'Assets', '__FFFactoryReimport.meta'), 'guid: x');
  assert.equal(r.git(dir, 'status', '--porcelain'), '', 'excluded from git, with the .meta Unity makes');
  assert.equal(r.git(r.main, 'status', '--porcelain'), '', 'the main clone is clean too');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/sb1');
  assert.match(r.git(r.main, 'worktree', 'list'), /ffsb[\\/]sb1/);
  assert.equal(r.git(r.main, 'branch', '--show-current'), 'master', "the main clone's own checkout is untouched");
  assert.equal(p.list()[0].git?.branch, 'sandbox/sb1');

  // Persisted: a new daemon finds it.
  const again = pool(r).p;
  assert.deepEqual(again.list().map((s) => [s.id, s.status]), [['sb1', 'ready']]);

  const text = await p.remove('sb1');
  assert.match(text, /Deleted sandbox sb1/);
  assert.equal(fs.existsSync(dir), false, 'the folder is gone');
  assert.doesNotMatch(r.git(r.main, 'worktree', 'list'), /sb1/);
  assert.match(r.git(r.main, 'branch', '--list', 'sandbox/sb1'), /sandbox\/sb1/, 'the branch is kept by default');
  assert.deepEqual(p.list(), []);
});

test('w11566: a sandbox whose folder became a link is not deleted, renamed or adopted through it', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r);
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: true, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  const other = path.join(r.root, 'other-project');
  fs.renameSync(dir, `${dir}-aside`);
  fs.mkdirSync(path.join(other, 'Library'), { recursive: true });
  fs.writeFileSync(path.join(other, 'Library', 'mine.bin'), 'mine');
  fs.symlinkSync(other, dir, 'junction');
  await assert.rejects(p.remove('sb1'), /is a link/);
  await assert.rejects(p.rename('sb1', 'sb9'), /is a link/);
  assert.equal(fs.readFileSync(path.join(other, 'Library', 'mine.bin'), 'utf8'), 'mine');
  assert.ok(fs.lstatSync(dir).isSymbolicLink(), 'left as it was');
  fs.symlinkSync(other, path.join(r.sbRoot, 'sb3'), 'junction');
  await assert.rejects(p.create({ id: 'sb3', branch: 'sandbox/sb3', base: 'origin/master', seedLibrary: false, startUnity: false }), /is a link|exists/);
  fs.unlinkSync(dir);
  fs.renameSync(`${dir}-aside`, dir);
  assert.match(await p.remove('sb1'), /Deleted sandbox sb1/, 'the folder itself back in its place: deleted as ever');
});

test('machine sandboxes: a second one seeds its Library from a sandbox when the main clone has none; limits and bad names are refused', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r);
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: true, startUnity: false });
  await ready(p, 'sb1');
  fs.rmSync(path.join(r.main, 'Library'), { recursive: true, force: true });
  await p.create({ id: 'sb2', branch: 'feature/x', base: 'origin/master', seedLibrary: true, startUnity: false });
  await ready(p, 'sb2');
  assert.equal(fs.readFileSync(path.join(r.sbRoot, 'sb2', 'Library', 'Artifacts', 'warm.bin'), 'utf8'), 'imported', "sb1's Library");
  assert.ok(fs.existsSync(path.join(r.sbRoot, 'sb2', 'Assets', '__FFFactoryReimport')), 'armed after any Library copy');
  const exclude = fs.readFileSync(path.join(r.main, '.git', 'info', 'exclude'), 'utf8');
  assert.equal(exclude.split('\n').filter((l) => l === '/Assets/__FFFactoryReimport*').length, 1, 'the exclude line once');

  await assert.rejects(p.create({ id: 'sb3', branch: 'sandbox/sb3', base: 'origin/master', seedLibrary: false, startUnity: false }), /already 2 sandboxes on this machine \(max_sandboxes 2\)/);
  await p.remove('sb2', true);
  assert.equal(r.git(r.main, 'branch', '--list', 'feature/x'), '', 'deleteBranch removes the branch');
  await assert.rejects(p.create({ id: 'sb1', branch: 'sandbox/other', base: 'origin/master', seedLibrary: false, startUnity: false }), /already exists/);
  await assert.rejects(p.create({ id: 'sb3', branch: 'master', base: 'origin/master', seedLibrary: false, startUnity: false }), /never master, main or develop/);
  await assert.rejects(p.create({ id: 'sb3', branch: 'bad..name', base: 'origin/master', seedLibrary: false, startUnity: false }), /not a valid branch name/);
  await assert.rejects(p.create({ id: 'finalfactory', branch: 'sandbox/ff', base: 'origin/master', seedLibrary: false, startUnity: false }), /main clone's folder name/);
  await assert.rejects(p.create({ id: 'Bad Name', branch: 'sandbox/x', base: 'origin/master', seedLibrary: false, startUnity: false }), /not a usable sandbox name/);
});

test('machine sandboxes: treeBytes sums the files under a folder', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-tree-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'one.bin'), Buffer.alloc(1000));
  fs.writeFileSync(path.join(dir, 'a', 'b', 'two.bin'), Buffer.alloc(2345));
  assert.equal(await treeBytes(dir), 3345);
  assert.equal(await treeBytes(path.join(dir, 'missing')), undefined);
});
