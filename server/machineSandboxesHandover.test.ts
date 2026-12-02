import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { run } from './proc.ts';
import type { WorkItem } from '../shared/types.ts';
import { until, repos, pool, ready, twoSandboxes } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests (docs/machines.md): a pair ask that frees the worker's sandbox, and a sandbox handed to a worker's branch with another worker's untracked files in it.
 * One of the server/machineSandboxes*.test.ts files split out of machineSandboxes.test.ts (w5826), and out of
 * machineSandboxesEditors.test.ts (w7767: 206 s on a slow-disk Windows runner, past the shard's 180 s cap); helpers in
 * machineSandboxesTestKit.ts.
 */

test('w1945: a worker that asks for a pair run with request_pair frees its sandbox as its turn ends: stopped, released FREE on its branch, and placed again when the pair reports', async (t) => {
  const { r, store, sessions, mm, agents, path1, gitNow } = await twoSandboxes(t);
  // w665's case (2026-10-23): its worker held m3's only sandbox while the two-machine run of its PR waited for a pair.
  const w = mm.createSession('pc', { kind: 'worker', title: 'w665 work', permissionMode: 'default', sandbox: 'sb1' });
  sessions.send(w.info.id, 'go');
  await until('w live and idle', () => w.live && w.info.status === 'idle');
  fs.writeFileSync(path.join(path1, 'pin.txt'), 'no collider');
  r.git(path1, 'add', 'pin.txt');
  r.git(path1, 'commit', '-q', '-m', 'w665 pin');
  r.git(path1, 'push', '-q', '-u', 'origin', 'HEAD');
  const by = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const item: WorkItem = { id: 'w665', title: 'Low-ore pin collider', brief: 'Do it.', priority: 'urgent', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sessionIds: [w.info.id], overlaps: [], asks: 0, log: [] };
  store.putWork(item);
  store.workSeq = Math.max(store.workSeq, 665);
  const o = agents.orchestrators;
  const out = o.filePair(w.info.id, { what: 'MP-lowore-pin-pair on PR #2340', brief: 'Run MP-lowore-pin-pair on the branch; 400 heartbeats compared, none diverged.' });
  const id = /^Filed (w\d+)/.exec(out)![1];
  assert.equal(item.status, 'blocked');
  assert.equal(store.work.get(id)!.pair?.for, 'w665');
  await gitNow('sb1');
  (agents.placeAgain as unknown as { d: { soon?: () => void } }).d.soon = () => undefined;
  assert.match(agents.placeAgain.tick().join('\n'), new RegExp(`stopped .*\\(it waits on w665: ${id}`));
  await until('w stopped', () => !w.live && w.info.status === 'stopped');
  await gitNow('sb1');
  assert.match(agents.placeAgain.tick().join('\n'), new RegExp(`released pc/sb1 of .* \\(it waits on w665: ${id}`));
  assert.equal(w.info.placeReleased?.branch, 'feature/w1');
  assert.match(agents.describeAllSandboxes(), /pc\/sb1 FREE/);
});

test("w2988: a sandbox handed to a worker's branch still holding another worker's untracked folder: both CI-wait saves commit only the worker's own files, the folder stays untracked and never reaches the branch, and the worker is told", async (t) => {
  const r = repos();
  t.after(r.cleanup);
  const { p } = pool(r);
  await p.create({ id: 'slot1', branch: 'regress/fog-lock', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'slot1');
  const sb = p.list().find((s) => s.id === 'slot1')!.path;
  // m5/slot1 on 2026-11-03: worker 3be01245's `ffu-bake asteroid --preview` output, and its editor's .meta files.
  const theirs = ['Assets/_RM1Preview.meta', 'Assets/_RM1Preview/asteroid.obj', 'Assets/_RM1Preview/asteroid.obj.meta', 'Assets/_RM1Preview/asteroid_albedo.tga'];
  fs.mkdirSync(path.join(sb, 'Assets', '_RM1Preview'), { recursive: true });
  for (const f of theirs) fs.writeFileSync(path.join(sb, f), 'not w2979s');
  const hand = await p.switch('slot1', 'sandbox/slot1-w2979', 'origin/master');
  assert.match(hand.notes.join('; '), /4 untracked file\(s\) were already here from before, not yours.*Assets\/_RM1Preview/, 'the worker placed there is told');

  fs.writeFileSync(path.join(sb, 'Mine.cs'), 'w2979');
  fs.writeFileSync(path.join(sb, 'README.md'), 'changed by w2979');
  const first = await p.saveWork('slot1', 'sandbox/slot1-w2979', 'FF Factory: saved 5589ceba (w656)');
  assert.equal(first.files, 2, 'its new file and its change, nothing of the folder');
  assert.match(first.notes.join('; '), /left 4 untracked file\(s\) uncommitted.*not this worker's \(w2988\)/);
  const onBranch = r.git(r.origin, 'ls-tree', '-r', '--name-only', 'sandbox/slot1-w2979');
  assert.match(onBranch, /Mine\.cs/);
  assert.doesNotMatch(onBranch, /_RM1Preview/, 'never pushed to the PR branch');
  for (const f of theirs) assert.ok(fs.existsSync(path.join(sb, f)), `${f} is left where it was`);
  assert.deepEqual(r.git(sb, 'status', '--porcelain', '-uall', '--', 'Assets').split('\n').sort(), theirs.map((f) => `?? ${f}`).sort(), 'still untracked');

  // Rewritten in the sandbox meanwhile (the editor re-imported it at 10:41), released again: the PR head does not move.
  const head = r.git(r.origin, 'rev-parse', 'sandbox/slot1-w2979');
  fs.writeFileSync(path.join(sb, theirs[1]), 'rewritten');
  const second = await p.saveWork('slot1', 'sandbox/slot1-w2979', 'FF Factory: saved 5589ceba (w656)');
  assert.equal(second.sha, undefined);
  assert.match(second.notes.join('; '), /nothing else to save/);
  assert.equal(r.git(r.origin, 'rev-parse', 'sandbox/slot1-w2979'), head, "the PR's head stays, so its merge on green holds");
});
