import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from './proc.ts';
import { repos, pool, ready } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: a sandbox folder gone, remade by an agent start, come back empty, or a remake cut off by a daemon restart (w1915, w1918).
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * Split out of machineSandboxesLife.test.ts (w7770), to keep each file well under the Windows shard's 180 s cap.
 */

test("w1918: a free sandbox whose folder is gone (its drive reset) is made again on its branch; one whose sandbox root is gone (the drive not attached) is left", async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const lines: string[] = [];
  const { p, events } = pool(r, { log: (l) => lines.push(l) });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  fs.writeFileSync(path.join(dir, 'work.txt'), 'pushed');
  r.git(dir, 'add', 'work.txt');
  r.git(dir, 'commit', '-q', '-m', 'sb1 work');
  r.git(dir, 'push', '-q', '-u', 'origin', 'HEAD');

  // The drive is not attached: no sandbox root, so nothing is made (the host guard reattaches it).
  fs.renameSync(r.sbRoot, `${r.sbRoot}-away`);
  await p.tick();
  assert.equal(p.list()[0].status, 'ready');
  assert.equal(fs.existsSync(r.sbRoot), false, 'no sandbox root made on the bare volume');
  fs.renameSync(`${r.sbRoot}-away`, r.sbRoot);

  // The drive was reset: the root is there, the sandbox folder is not (and the clone still lists it as a worktree).
  fs.rmSync(dir, { recursive: true, force: true });
  await p.tick();
  assert.equal(p.list()[0].status, 'creating');
  await ready(p, 'sb1');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/sb1');
  assert.equal(fs.readFileSync(path.join(dir, 'work.txt'), 'utf8'), 'pushed', 'its committed work, on its branch');
  assert.equal(p.list()[0].git?.branch, 'sandbox/sb1', 'git status is read again');
  assert.ok(lines.some((l) => /sandbox sb1: its folder .* is gone .*making its worktree again on sandbox\/sb1/.test(l)), lines.join('\n'));
  assert.ok(events.some((e) => /is gone/.test(e.text)));

  // Once per daemon run: gone again, it is left to a delete and a create.
  fs.rmSync(dir, { recursive: true, force: true });
  await p.tick();
  assert.equal(p.list()[0].status, 'ready');
  assert.equal(fs.existsSync(dir), false);
});

test("w1918: a sandbox folder an agent start made again (no .git, only the agent's files) is remade in place, the agent's files kept; one holding a checkout's files is left", async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const lines: string[] = [];
  const { p } = pool(r, { log: (l) => lines.push(l) });
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await p.create({ id: 'sb2', branch: 'sandbox/sb2', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  await ready(p, 'sb2');
  const dir = path.join(r.sbRoot, 'sb1');
  const dir2 = path.join(r.sbRoot, 'sb2');
  const tracked = r.git(dir, 'ls-tree', '--name-only', 'HEAD').split('\n')[0].trim();

  // The drive was reset, then an agent started in sb1 (its folder made, with its Inbox); sb2 lost only its .git.
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'Inbox'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'Inbox', 'a-save.zip'), 'save');
  fs.rmSync(path.join(dir2, '.git'), { force: true });
  await p.tick();
  await ready(p, 'sb1');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/sb1');
  assert.equal(fs.readFileSync(path.join(dir, 'Inbox', 'a-save.zip'), 'utf8'), 'save', "the agent's files stay");
  assert.ok(fs.existsSync(path.join(dir, tracked)), 'checked out');
  assert.equal(fs.existsSync(`${dir}.remake`), false, 'the folder beside it is gone');
  assert.ok(r.git(r.main, 'worktree', 'list').includes('sb1'), r.git(r.main, 'worktree', 'list'));
  assert.ok(lines.some((l) => /sandbox sb1: its folder .* has no checkout .*making its worktree again/.test(l)), lines.join('\n'));
  for (let i = 0; i < 100 && p.list().find((x) => x.id === 'sb2')!.status === 'creating'; i++) await new Promise((res) => setTimeout(res, 50));
  const sb2 = p.list().find((x) => x.id === 'sb2')!;
  assert.equal(sb2.status, 'error');
  assert.match(sb2.statusDetail ?? '', /holds a checkout's files/);
  assert.ok(fs.existsSync(path.join(dir2, tracked)), 'its files are left');
});

test('w1915: a free sandbox whose folder came back empty (a worker started in it after the drive reset) is made again in that folder', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r);
  await p.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  r.git(dir, 'push', '-q', '-u', 'origin', 'HEAD');

  // A folder with files in it is a sandbox: left alone.
  await p.tick();
  assert.equal(p.list()[0].status, 'ready');

  // The drive was reset and the folder made again empty (LothLaptop's slot1: the worker's own directory).
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir);
  await p.tick();
  assert.equal(p.list()[0].status, 'creating');
  await ready(p, 'sb1');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/sb1');
});

test('w1918: a remake a daemon restart cut off (after its worktree was added, before the checkout) is made again by the next daemon, not left as an error', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const lines: string[] = [];
  const first = pool(r, { log: (l) => lines.push(l) }).p;
  await first.create({ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(first, 'sb1');
  const dir = path.join(r.sbRoot, 'sb1');
  const tracked = r.git(dir, 'ls-tree', '--name-only', 'HEAD').split('\n')[0].trim();
  r.git(dir, 'push', '-q', '-u', 'origin', 'HEAD');

  // The drive was reset; the remake got as far as the worktree (a .git, nothing checked out) when an update restarted the
  // daemon: sandboxes.json still says creating, with the remake's mark.
  fs.rmSync(dir, { recursive: true, force: true });
  r.git(r.main, 'worktree', 'prune');
  r.git(r.main, 'worktree', 'add', '--no-checkout', dir, 'sandbox/sb1');
  assert.equal(fs.existsSync(path.join(dir, tracked)), false);
  const file = path.join(r.root, 'app', 'sandboxes.json');
  const rows = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(rows[0], { status: 'creating', remaking: true });
  fs.writeFileSync(file, JSON.stringify(rows));

  const { p } = pool(r, { log: (l) => lines.push(l) });
  assert.equal(p.list()[0].status, 'ready');
  await p.tick();
  assert.equal(p.list()[0].status, 'creating');
  await ready(p, 'sb1');
  assert.equal(r.git(dir, 'branch', '--show-current'), 'sandbox/sb1');
  assert.ok(fs.existsSync(path.join(dir, tracked)), 'checked out');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].remaking, undefined, 'the mark is cleared once it is ready');
  // A plain create cut off still reads as an error (the restart test above).
});
