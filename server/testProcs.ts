// w11758: the worker fence on a Mac refuses `ps` (setuid root, machine/procsBroker.ts), so a test that reads real processes
// died there on "spawn ps EPERM" and passed in CI. Its reads go through the route a fenced worker has: this computer's own
// `ps` first, and only when the fence refuses that, the daemon. Outside the fence nothing is asked of the daemon.
//
// The daemon answers a worker only about its own session's processes. A test's child has lost FF_SESSION_ID
// (scripts/testEnv.ts), so one the test must find again, also once its parent is gone, is given `testWorker.session`.
//
// w11764: a test that plants processes of another session, or ones that name only FF_TEST_OWNER, can get neither from the
// daemon, and must not (sessionScope). It uses `fencedPs`: a `ps` of our own, for the test's own children only.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { procsMailbox, orDaemon, askDaemon, execRefused } from '../machine/procsBroker.ts';
import { localReaders, workerReaders, type ProcReaders } from '../machine/leftovers.ts';
import { slotsDir } from '../machine/unitySlots.ts';
import type { Proc, UnityPlatform } from '../machine/unity.ts';
import { testOwner } from '../shared/testOwner.ts';

/** The worker whose test run this is, with or without scripts/testEnv.ts loaded; undefined in CI and in a person's shell. */
export const testWorker = ((): { session: string; mailbox: string } | undefined => {
  const [session, , root, , , sandbox] = (testOwner(process.env) ?? '').split(',').map(decodeURIComponent);
  if (!session) return undefined;
  return { session, mailbox: procsMailbox(slotsDir({ ...process.env, ...(root ? { FF_WORKER_ROOT: root } : {}) }), sandbox) };
})();

const who = testWorker && { session: testWorker.session, pid: process.pid };

/** `local`'s reads, each asked of the daemon instead where the fence refuses its program. */
export const testReaders = (platform: UnityPlatform, local: ProcReaders = localReaders(platform)): ProcReaders =>
  testWorker ? workerReaders(platform, testWorker.mailbox, local, askDaemon, who) : local;

/** Off Windows: `ps`'s own list, not the product's reader, so a test can check what the product found against it. */
export function psTable(): Promise<Proc[]> {
  const local = async (): Promise<Proc[]> =>
    execFileSync('ps', ['-axww', '-o', 'pid=,ppid=,command='], { encoding: 'utf8' })
      .split('\n')
      .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l))
      .filter((m): m is RegExpExecArray => !!m)
      .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), cmd: m[3]! }));
  return testWorker ? orDaemon(local, () => askDaemon<Proc[]>(testWorker.mailbox, { op: 'procs', who })) : local();
}

/**
 * Where the fence refuses `ps`, puts server/fencedPs.py on this process's PATH under that name until `t` ends, so the
 * product's own readers run as they are on the processes `t` planted. Anywhere else the real `ps` stays.
 */
export function fencedPs(t: TestContext): void {
  if (process.platform !== 'darwin') return;
  try {
    execFileSync('ps', ['-p', String(process.pid), '-o', 'pid='], { stdio: 'ignore' });
    return;
  } catch (e) {
    if (!execRefused(e)) throw e;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fenced-ps-'));
  const quoted = `'${path.join(import.meta.dirname, 'fencedPs.py').replaceAll("'", "'\\''")}'`;
  fs.writeFileSync(path.join(dir, 'ps'), `#!/bin/sh\nexec python3 -I ${quoted} ${process.pid} "$@"\n`, { mode: 0o755 });
  const was = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${was ?? ''}`;
  t.after(() => {
    if (was === undefined) delete process.env.PATH;
    else process.env.PATH = was;
    fs.rmSync(dir, { recursive: true, force: true });
  });
}
