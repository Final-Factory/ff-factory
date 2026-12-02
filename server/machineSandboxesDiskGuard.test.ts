import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DISK_CRITICAL_GB_DEFAULT, DISK_WARN_GB_DEFAULT } from '../shared/types.ts';
import { GB, until, repos, pool, ready } from './machineSandboxesTestKit.ts';

/**
 * The machine sandbox tests (docs/machines.md): editors limited by max_unity, a switch waiting for the editor to stop, and the disk guard (w628).
 * One of the server/machineSandboxes*.test.ts files split out of machineSandboxes.test.ts (w5826), and out of
 * machineSandboxesEditors.test.ts (w7767: 206 s on a slow-disk Windows runner, past the shard's 180 s cap); helpers in
 * machineSandboxesTestKit.ts.
 */

test('machine sandboxes: editors are limited by max_unity; a switch waits for the editor to stop; the disk guard', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let free: number | undefined = 500 * GB;
  let busy = true;
  const { p, events, running } = pool(r, { free: () => free, settings: { maxUnity: 1 }, activity: () => ({ busy, lastActivityMs: Date.now() }) });
  for (const id of ['a', 'b']) await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  await ready(p, 'b');
  await p.unity('a', 'start');
  assert.equal(p.list().find((s) => s.id === 'a')!.unity.state, 'starting');
  assert.match(p.list().find((s) => s.id === 'a')!.unity.logPath ?? '', /sandbox-editor\.log$/, 'its own log, not the shared Editor.log');
  await assert.rejects(p.unity('b', 'start'), /already 1 sandbox editors running or starting on this machine \(a; max_unity 1\)/);
  await p.tick();
  assert.equal(p.list().find((s) => s.id === 'a')!.unity.state, 'running', 'up once its bridge is');
  await assert.rejects(p.switch('a', 'feature/y'), /editor of sandbox a is running: stop it first/);
  await p.unity('a', 'stop');
  assert.equal(running.size, 0);
  const res = await p.switch('a', 'feature/y');
  assert.equal(res.to, 'feature/y');
  assert.equal(p.list().find((s) => s.id === 'a')!.branch, 'feature/y');

  // Low disk: no new sandboxes or editors; critical: idle editors stop, busy agents are asked to checkpoint.
  free = 30 * GB;
  await p.tick();
  assert.equal(p.diskState().level, 'warn');
  await assert.rejects(p.unity('b', 'start'), /disk space is warn/);
  await assert.rejects(p.create({ id: 'c', branch: 'sandbox/c', base: 'origin/master', seedLibrary: false, startUnity: false }), /disk space is warn|already 2 sandboxes/);
  free = 52 * GB;
  await p.tick();
  assert.equal(p.diskState().level, 'warn', 'hysteresis: 5 GB above the threshold before it clears');
  free = 200 * GB;
  await p.tick();
  assert.equal(p.diskState().level, 'ok');
  await p.unity('b', 'start');
  free = 10 * GB;
  await p.tick();
  assert.equal(p.diskState().level, 'critical');
  assert.equal(running.size, 1, 'an editor with a busy agent keeps running');
  assert.ok(events.some((e) => e.checkpoint), 'the portal is asked to tell busy agents to checkpoint');
  busy = false;
  await p.tick();
  assert.equal(running.size, 0, 'an idle one is stopped');
});

test('machine sandboxes: the default disk guard (w628) starts an editor at 25 GB free; a full Library copy needs the Library', async (t) => {
  const r = repos();
  t.after(r.cleanup);
  let free: number | undefined = 25 * GB;
  const defaults = { diskWarnGB: DISK_WARN_GB_DEFAULT, diskCriticalGB: DISK_CRITICAL_GB_DEFAULT };
  const { p } = pool(r, { free: () => free, settings: defaults });
  await p.create({ id: 'a', branch: 'sandbox/a', base: 'origin/master', seedLibrary: false, startUnity: false });
  await ready(p, 'a');
  // The m3 of 2026-10-07: about 25 GB free, which the old 50 GB guard refused.
  await p.tick();
  assert.equal(p.diskState().level, 'ok');
  assert.match(await p.unity('a', 'start'), /Started/);
  free = 14 * GB;
  await p.tick();
  assert.equal(p.diskState().level, 'warn', 'below 15 GB no new editors (w1951)');
  free = 9 * GB;
  await p.tick();
  assert.equal(p.diskState().level, 'critical', 'below 10 GB idle editors stop');
  free = 19 * GB;
  await p.tick();
  assert.equal(p.diskState().level, 'warn', 'hysteresis: not ok again until 20 GB');
  free = 20 * GB;
  await p.tick();
  assert.equal(p.diskState().level, 'ok');

  // A full copy (robocopy onto NTFS) of a 100 GB Library at 110 GB free: refused, where the flat 30 GB allowance passed.
  const full = pool(r, { free: () => 110 * GB, copyBytes: 100 * GB, settings: defaults }).p;
  await full.create({ id: 'b', branch: 'sandbox/b', base: 'origin/master', seedLibrary: true, startUnity: false });
  await until('b refused', () => full.list().find((x) => x.id === 'b')?.status === 'error');
  assert.match(full.list().find((x) => x.id === 'b')!.statusDetail ?? '', /not enough disk for the Library copy \(~100 GB\): 110 GB free .* need 115 GB/);
  await full.remove('b').catch(() => undefined);
  // A block clone reports no size: the allowance stands.
  const cloned = pool(r, { free: () => 110 * GB, settings: defaults }).p;
  await cloned.create({ id: 'c', branch: 'sandbox/c', base: 'origin/master', seedLibrary: true, startUnity: false });
  await ready(cloned, 'c');
});
