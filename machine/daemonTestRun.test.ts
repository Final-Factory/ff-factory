// w7000: a test daemon never sees the machine's real processes. server/machineVoice.test.ts built a Daemon with BEAST's id,
// no root, no session factory and no pool: a real one. Its leftover reaper listed BEAST's processes, took every live worker
// (FF_MACHINE_ID=beast) for one of its own stopped sessions, and ended them all, twice (11-28 01:06Z, 11-29 15:51Z).
// scripts/testEnv.ts sets FF_REAL_PROCS=off, and node --test sets NODE_TEST_CONTEXT where testEnv.ts is not loaded (CI's
// coverage run, a bare node --test): in a test no daemon is real, whatever deps a test leaves out.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { Daemon } from './daemon.ts';
import type { LeftoverDeps } from './leftovers.ts';
import { tmpDir } from '../server/testTmp.ts';

process.env.FF_UNITY_SLOTS ??= tmpDir('ff-slots-');

test('w7000: in a test a daemon with no test deps lists no process of the machine, not even a worker of its own id', async (t) => {
  const tmp = tmpDir('ff-w7000-');
  // A live worker's process on this machine: it carries the machine's id and a session the test daemon never knew, so a
  // real daemon's list would hold it.
  const worker = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], {
    env: { ...process.env, FF_MACHINE_ID: 'w7000-box', FF_SESSION_ID: 'w7000-live-worker' },
    stdio: 'ignore',
  });
  t.after(() => worker.kill());
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w7000-box', token: 't', repoPath: tmp, appDir: tmp, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => d.shutdown());
  const leftovers = (d.leftovers as unknown as { d: LeftoverDeps }).d;
  assert.deepEqual(await leftovers.procs(), [], 'the leftover reaper sees no process');
  const reaper = (d.reaper as unknown as { d: { procs: () => Promise<unknown[]> } }).d;
  assert.deepEqual(await reaper.procs(), [], 'the Unity reaper sees no process');
});
