// w11758: the worker fence on a Mac refuses `ps` (setuid root, machine/procsBroker.ts), so a test that reads real processes
// died there on "spawn ps EPERM" and passed in CI. Its reads go through the route a fenced worker has: this computer's own
// `ps` first, and only when the fence refuses that, the daemon. Outside the fence nothing is asked of the daemon.
//
// The daemon answers a worker only about its own session's processes. A test's child has lost FF_SESSION_ID
// (scripts/testEnv.ts), so one the test must find again, also once its parent is gone, is given `testWorker.session`.
import { execFileSync } from 'node:child_process';
import { procsMailbox, orDaemon, askDaemon } from '../machine/procsBroker.ts';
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
