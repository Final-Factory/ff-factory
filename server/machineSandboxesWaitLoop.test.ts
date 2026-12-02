import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { BlockerWatch } from './blockerWatch.ts';
import type { WorkItem } from '../shared/types.ts';
import { until, twoSandboxes } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests (docs/machines.md): the whole wait loop (a worker blocked on a deploy frees its sandbox and is placed again when it lands) and sandboxes in use read from FREE.
 * One of the server/machineSandboxes*.test.ts files split out of machineSandboxes.test.ts (w5826), and out of
 * machineSandboxesEditors.test.ts (w7767: 206 s on a slow-disk Windows runner, past the shard's 180 s cap); helpers in
 * machineSandboxesTestKit.ts.
 */

test('w890: the whole loop: a worker that ends its turn waiting on a deploy frees its sandbox within a minute, new work takes it, the deploy lands, the block clears and the worker resumes and is placed again, on its branch, in the other sandbox', async (t) => {
  const { r, store, sessions, mm, agents, sbOf, path1, path2, gitNow, onDaemon } = await twoSandboxes(t);

  // A worker on feature/w1 has its PR merged and its work pushed; its request is Blocked on the portal deploy, which only a
  // person starts (it declared the wait itself, blocked_on deploys ["portal"]). It ends its turn: Idle, no check-in.
  const w = mm.createSession('pc', { kind: 'worker', title: 'w1 work', permissionMode: 'default', sandbox: 'sb1' });
  sessions.send(w.info.id, 'go');
  await until('w live and idle', () => w.live && w.info.status === 'idle');
  fs.writeFileSync(path.join(path1, 'work.txt'), 'w1');
  r.git(path1, 'add', 'work.txt');
  r.git(path1, 'commit', '-q', '-m', 'w1 work');
  r.git(path1, 'push', '-q', '-u', 'origin', 'HEAD');
  // No requesters: the notices to a person's orchestrator would start a real agent session in this harness.
  const by = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const item: WorkItem = { id: 'w1', title: 'Fix the CI read', brief: 'Do it.', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'active', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), sessionIds: [w.info.id], overlaps: [], asks: 0, log: [] };
  store.putWork(item);
  store.workSeq = Math.max(store.workSeq, 1);
  let portal = 'aaa1111';
  const o = agents.orchestrators;
  (o as unknown as { d: { deploySha?: (id?: string) => string | undefined } }).d.deploySha = () => portal;
  assert.match(o.workerBlocked(w.info.id, { deploys: ['portal'], what: 'the portal deploy of 65b1d27' }), /^Recorded: w1 is Blocked on a portal deploy\./);
  assert.equal(item.blocked?.sha, 'aaa1111');
  await gitNow('sb1');

  // The first pass stops it (it holds nothing to do), the next, which the server runs 5 s later, frees the sandbox. (The
  // timer is the server's: here the test asks for the pass itself, and checks that the first one asked for it.)
  let soon = 0;
  (agents.placeAgain as unknown as { d: { soon?: () => void } }).d.soon = () => void soon++;
  assert.match(agents.placeAgain.tick().join('\n'), /stopped .*\(it waits on w1: a portal deploy\)/);
  assert.equal(soon, 1, 'the next pass is asked for at once, not left a minute away');
  await until('w stopped', () => !w.live && w.info.status === 'stopped');
  await gitNow('sb1');
  assert.match(agents.placeAgain.tick().join('\n'), /released pc\/sb1 of .* \(it waits on w1: a portal deploy\)/);
  assert.equal(w.info.placeReleased?.branch, 'feature/w1');
  assert.match(agents.describeAllSandboxes(), /pc\/sb1 FREE/);

  // New work takes the sandbox (feature/w1 is left first, nothing lost).
  const prep = await agents.prepareForNewWork('pc/sb1', undefined, 'W999');
  assert.equal(prep.branch, 'sandbox/sb1-w999');
  const n = agents.startWorker({ sandbox: 'pc/sb1', prompt: 'new work', from: 'orchestrator' });
  await until('n live', () => n.live);
  await gitNow('sb1');

  // The deploy lands: a different commit runs. The blocker watch clears the gate and resumes the worker.
  const watch = new BlockerWatch({ store, orchestrators: o, portalSha: () => portal });
  assert.equal((await watch.tick()).has('w1'), false, 'the same commit still runs: it waits');
  assert.equal(item.status, 'blocked');
  portal = 'bbb2222';
  assert.match((await watch.tick()).get('w1')!, /^clear: the portal runs bbb2222 now \(aaa1111 when it was blocked\)$/);
  assert.equal(item.status, 'active');
  const wake = agents.waker.pending(w.info.id)!;
  assert.ok(wake && Date.parse(wake.at) - Date.now() <= 61_000, 'its check-in is within a minute');
  assert.match(wake.note, /The deploy you waited for has happened: do the check that comes after it now/);

  // The check-in fires (what the waker does when its time comes): the worker is placed again in sb2, on its branch.
  agents.waker.cancel(w.info.id);
  sessions.send(w.info.id, `[wake_me] Time is up. Your note: ${wake.note}`, 'system');
  await until('w resumed in sb2', () => w.live && w.info.machineSandbox === 'sb2', 30_000);
  assert.equal(r.git(path2, 'branch', '--show-current'), 'feature/w1');
  assert.equal(r.git(path2, 'log', '-1', '--format=%s'), 'w1 work');
  assert.equal(onDaemon(w.info.id)?.spec?.cwd, path2, 'its process runs in sb2');
  assert.equal(w.info.placeReleased, undefined);
  const said = store.readTranscript(w.info.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text).at(-1) ?? '';
  assert.match(said, /^\[moved\] While you were stopped your sandbox pc\/sb1 went to other work/);
  assert.ok(said.includes('do the check that comes after it now'), said);
  assert.ok(!sbOf('sb1')!.sessionIds.includes(w.info.id));
  n.stop();
  w.stop();
  await until('both stopped', () => !n.live && !w.live);
});

test('w2067: a machine reads sandboxes in use of its limit, from the FREE that marks each sandbox, and the page gets that same FREE', async (t) => {
  const { sessions, mm, agents } = await twoSandboxes(t);
  const pc = () => mm.list().find((m) => m.id === 'pc')!;
  // Both made, neither used: "0/2", not "2/2" (biscuit read full with two of its three empty, 2026-10-24).
  assert.match(agents.describeAllSandboxes(), /0\/2 sandboxes in use, up to 2 agents each/);
  assert.deepEqual(pc().sandboxes!.map((sb) => agents.sandboxFree('pc', sb)), [true, true]);
  const w = mm.createSession('pc', { kind: 'worker', title: 'w2067 work', permissionMode: 'default', sandbox: 'sb1' });
  sessions.send(w.info.id, 'go');
  await until('w live and idle', () => w.live && w.info.status === 'idle');
  const text = agents.describeAllSandboxes();
  assert.match(text, /1\/2 sandboxes in use, up to 2 agents each/);
  // The header, the per-sandbox FREE marks and what the page is sent agree.
  const free = pc().sandboxes!.filter((sb) => agents.sandboxFree('pc', sb)).map((sb) => sb.id);
  assert.deepEqual(free, ['sb2']);
  assert.deepEqual([...text.matchAll(/- pc\/(\w+) FREE/g)].map((m) => m[1]), free);
  w.stop();
  await until('w stopped', () => !w.live);
});
