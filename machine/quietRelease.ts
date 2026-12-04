// w8143 finding 1: Stop-FFDaemon ends the Windows daemon with Stop-Process -Force, so its release() never runs, and after a
// stop or an uninstall no daemon follows to resume what a bench turn paused. Stop-FFDaemon runs this once the daemon is gone:
// it resumes what quiet.json and quiet.orphans list, through the daemon's own BenchQuiet.release() (the same identity check
// on every process, an entry leaving its file only on a confirmed resume, the orphans retried for ORPHAN_RETRY_MS).
//
//   node machine/quietRelease.ts <root> [--daemon-stopped]
//     root: the worker install folder; quiet.json is <root>/daemon/bench.queue. --daemon-stopped (Stop-FFDaemon, once every
//     daemon of the machine has ended): quiet.lock is taken over whoever it names, as a pid the OS gave again to another
//     process would otherwise keep it for QUIET_LOCK_STALE_MS and nothing would be resumed (w8182 finding B).
//
// Exit 0 when nothing is left suspended, 1 when something is (it stays listed for the next daemon), 2 on a bad call.

import { pathToFileURL } from 'node:url';
import { BenchQuiet, fileQuietLock, fileQuietOrphans, readQuietFile, writeQuietFile, type QuietState } from './benchQuiet.ts';
import { quietSignal, type QuietSignal } from './quietSignal.ts';

/** Resume everything a stopped daemon's turn left paused under root; answers how many are still suspended. */
export async function releaseQuiet(
  root: string,
  log: (line: string) => void,
  opts: { signal?: QuietSignal; orphanRetryMs?: number; orphanRetryStepMs?: number; daemonStopped?: boolean } = {},
): Promise<number> {
  const q = new BenchQuiet({
    mode: 'enforce',
    // no turn: release() resumes everything listed
    holder: () => undefined,
    procs: async () => [],
    envOf: async () => new Map(),
    log,
    signal: opts.signal ?? quietSignal(),
    read: () => readQuietFile(root),
    write: (st: QuietState) => writeQuietFile(root, st, log),
    lock: opts.daemonStopped ? fileQuietLock(root, process.pid, () => false) : fileQuietLock(root),
    orphans: fileQuietOrphans(root, log),
    ...(opts.orphanRetryMs !== undefined ? { orphanRetryMs: opts.orphanRetryMs } : {}),
    ...(opts.orphanRetryStepMs !== undefined ? { orphanRetryStepMs: opts.orphanRetryStepMs } : {}),
  });
  await q.release('the daemon was stopped (Stop-FFDaemon, w8143)');
  let listed = 0;
  try {
    listed = readQuietFile(root)?.paused?.length ?? 0;
  } catch {
    listed = 1;
  }
  return listed + q.orphanCount();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const root = process.argv[2];
  if (!root) {
    console.error('usage: node machine/quietRelease.ts <root>');
    process.exit(2);
  }
  const stamp = (l: string) => console.log(`${new Date().toISOString()} ${l}`);
  const left = await releaseQuiet(root, stamp, { daemonStopped: process.argv.includes('--daemon-stopped') });
  stamp(left ? `bench quiet: ${left} process(es) still suspended; listed for the next daemon` : 'bench quiet: nothing left suspended');
  process.exit(left ? 1 : 0);
}
