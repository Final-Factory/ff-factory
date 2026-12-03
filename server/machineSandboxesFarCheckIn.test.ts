import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { until, twoSandboxes } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests: a worker stopped with a far check-in frees its sandbox, and new work there starts on a fresh branch (w640).
 * One of the server/machineSandboxes*.test.ts files (docs/machines.md); helpers in machineSandboxesTestKit.ts.
 * Split out of machineSandboxesTrim.test.ts (w7770), to keep each file well under the Windows shard's 180 s cap.
 */

// ---------------------------------------------------------------- far check-ins release their sandbox (w640)

test('w640: a worker stopped with a far check-in frees its sandbox; new work there starts on a fresh branch; the worker resumes in another sandbox on its branch, nothing lost', async (t) => {
  const { r, store, sessions, mm, agents, sbOf, path1, path2, gitNow, onDaemon } = await twoSandboxes(t);

  // A worker on feature/w1 commits work no remote has, then sets a check-in two hours out and ends its turn.
  const w = mm.createSession('pc', { kind: 'worker', title: 'w1 work', permissionMode: 'default', sandbox: 'sb1' });
  sessions.send(w.info.id, 'go');
  await until('w live and idle', () => w.live && w.info.status === 'idle');
  fs.writeFileSync(path.join(path1, 'work.txt'), 'w1');
  r.git(path1, 'add', 'work.txt');
  r.git(path1, 'commit', '-q', '-m', 'w1 work');
  assert.match(agents.waker.schedule(w.info.id, 120, 'check CI'), /I will message you/);
  assert.ok(w.info.wakeAt, 'its check-in is on the session');
  await gitNow('sb1');

  // Waiting with only a far check-in: stopped first, then its clean sandbox is released.
  assert.match(agents.placeAgain.tick().join('\n'), /stopped .*its check-in is 2.0 h away/);
  await until('w stopped', () => !w.live && w.info.status === 'stopped');
  await gitNow('sb1');
  assert.match(agents.placeAgain.tick().join('\n'), /released pc\/sb1/);
  assert.deepEqual({ sandbox: w.info.placeReleased?.sandbox, branch: w.info.placeReleased?.branch }, { sandbox: 'sb1', branch: 'feature/w1' });
  assert.match(agents.describeAllSandboxes(), /pc\/sb1 FREE/);
  assert.match(agents.describeAllSandboxes(), /its sandbox is released/);

  // New work there: the sandbox leaves w's branch first (its commit pushed on the way), so nothing lands on it.
  const prep = await agents.prepareForNewWork('pc/sb1', undefined, 'W999');
  assert.equal(prep.branch, 'sandbox/sb1-w999');
  assert.match(prep.note, /pushed 1 unpushed commit\(s\) of feature\/w1 first/);
  assert.equal(r.git(r.origin, 'log', '-1', '--format=%s', 'feature/w1'), 'w1 work', 'its work is on origin');
  const n = agents.startWorker({ sandbox: 'pc/sb1', prompt: 'new work', from: 'orchestrator' });
  await until('n live', () => n.live);
  await gitNow('sb1');
  assert.equal(sbOf('sb1')!.git?.branch, 'sandbox/sb1-w999');
  // Nothing more to release, and new work is not given a sandbox a waiting resume has spoken for.
  assert.deepEqual(agents.placeAgain.tick(), []);

  // Its check-in comes: placed in sb2, switched to its branch, and its message says where it is now.
  sessions.send(w.info.id, '[wake_me] Time is up. Your note: check CI', 'system');
  await until('w resumed in sb2', () => w.live && w.info.machineSandbox === 'sb2', 30_000);
  assert.equal(r.git(path2, 'branch', '--show-current'), 'feature/w1');
  assert.equal(r.git(path2, 'log', '-1', '--format=%s'), 'w1 work');
  assert.equal(onDaemon(w.info.id)?.spec?.cwd, path2, 'its process runs in sb2');
  const said = store.readTranscript(w.info.id).filter((e) => e.kind === 'user').map((e) => (e as { text: string }).text).at(-1) ?? '';
  assert.match(said, /^\[moved\] While you were stopped your sandbox pc\/sb1 went to other work/);
  assert.ok(said.includes(path2) && said.endsWith('[wake_me] Time is up. Your note: check CI'), said);
  assert.equal(w.info.placeReleased, undefined);
  assert.equal(w.info.movedFrom, undefined, 'said once');
  assert.deepEqual(sbOf('sb2')!.sessionIds, [w.info.id]);
  assert.ok(!sbOf('sb1')!.sessionIds.includes(w.info.id));
  n.stop();
  w.stop();
  await until('both stopped', () => !n.live && !w.live);
});
