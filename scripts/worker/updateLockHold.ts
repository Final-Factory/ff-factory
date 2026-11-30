// w7143: hold a daemon's update lock (scripts/worker/updateLock.ts) for the portal's ssh deploy (server/machineDeploy.ts
// deploy, server/updateLockRemote.ts). The portal runs this on the target machine in a session of its own, in the
// foreground, for as long as the deploy's own steps run; it imports node builtins and updateLock.ts only, since it is
// shipped beside them into <daemon>/update-lock-code before the deploy's code is there.
//
//   node updateLockHold.ts <daemon folder> <what> <release file> <max ms> [stdin]
//
// It takes the lock in the machine's mode (daemon.json `updateLock`, warn when unset: wait at most 15 min, then go on
// without it and say so; enforce: refuse and exit non-zero, changing nothing), prints one line
// `FFLOCK <how> held=<true|false>` once it has an answer, then holds until the release file appears, the session ends
// (SIGHUP, SIGTERM, SIGINT, or with `stdin` its stdin closing: the Mac session's, where ssh's channel is it) or <max ms> passes, whichever is first; then it releases and exits 0.
// A portal that dies mid-deploy so leaves no lock behind: the session drops and its pid is gone (stale), and on a
// machine where the session's end does not reach this process, the deadline ends it. Nobody has to be at the machine.
import fs from 'node:fs';
import path from 'node:path';
import { UpdateLockRefused, takeUpdateLock, updateLockModeOf, type UpdateLockMode } from './updateLock.ts';

export const HOLD_MARK = 'FFLOCK';

export interface HoldDeps {
  mode?: UpdateLockMode;
  say?: (line: string) => void;
  pollMs?: number;
  now?: () => number;
  /** Resolves when the holder must let go early (the session ended). */
  ended?: Promise<string>;
  /** Passed to takeUpdateLock (tests: a short wait). */
  waitMs?: number;
}

/** Take the lock, print the mark, hold until released, the session ends or the deadline; answers why it let go. */
export async function hold(daemonDir: string, what: string, releaseFile: string, maxMs: number, d: HoldDeps = {}): Promise<string> {
  const say = d.say ?? ((l: string) => console.log(l));
  const now = d.now ?? Date.now;
  const pollMs = d.pollMs ?? 1_000;
  let ended: string | undefined;
  void d.ended?.then((why) => (ended = why));
  try {
    fs.rmSync(releaseFile, { force: true });
  } catch {
    /* a release file left by an earlier deploy that cannot go: the first poll lets go at once, which is no worse than before w7143 */
  }
  let lock: Awaited<ReturnType<typeof takeUpdateLock>>;
  try {
    lock = await takeUpdateLock(daemonDir, what, { mode: d.mode ?? updateLockModeOf(daemonDir), say, waitMs: d.waitMs });
  } catch (e) {
    if (!(e instanceof UpdateLockRefused)) throw e;
    // w7121 enforce: another live updater still holds the lock after the wait. Say so and let the deploy stop.
    say(e.message);
    say(`${HOLD_MARK} refused held=false`);
    return 'refused';
  }
  say(`${HOLD_MARK} ${lock.how} held=${lock.held}`);
  const until = now() + maxMs;
  let why = 'deadline';
  try {
    for (;;) {
      if (ended) {
        why = ended;
        break;
      }
      if (fs.existsSync(releaseFile)) {
        why = 'released';
        break;
      }
      if (now() >= until) break;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  } finally {
    lock.release();
    try {
      fs.rmSync(releaseFile, { force: true });
    } catch {
      /* the next deploy removes it first */
    }
  }
  if (why === 'deadline') say(`Update lock (w7143): the deploy did not let go within ${Math.round(maxMs / 60_000)} min; released by the deadline.`);
  return why;
}

/** The ways the session can end under this process: a signal, or its stdin closing (ssh gone). */
function sessionEnd(watchStdin: boolean): Promise<string> {
  return new Promise((resolve) => {
    for (const s of ['SIGHUP', 'SIGTERM', 'SIGINT'] as const) process.on(s, () => resolve(s));
    // Only where the session's stdin is this process's own (the Mac's exec): under PowerShell a native child's stdin may be
    // closed from the start, which would let go at once.
    if (!watchStdin) return;
    process.stdin.on('end', () => resolve('stdin closed'));
    process.stdin.on('error', () => resolve('stdin error'));
    process.stdin.resume();
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === import.meta.filename) {
  const [dir, what, releaseFile, max, watch] = process.argv.slice(2);
  if (!dir || !what || !releaseFile || !Number(max)) {
    console.error('usage: node updateLockHold.ts <daemon folder> <what> <release file> <max ms>');
    process.exit(2);
  }
  const ended = sessionEnd(watch === 'stdin');
  // The hold loop lets go within a second; a session that ends while the take still waits ends this process too (any lock
  // file it had written by then names a dead pid, so it is stale).
  void ended.then(() => setTimeout(() => process.exit(0), 3_000).unref());
  hold(dir, what, releaseFile, Number(max), { ended }).then(
    (why) => {
      console.log(`FFLOCK released ${why}`);
      process.exit(0);
    },
    (e) => {
      console.error(`update lock: ${(e as Error).message}`);
      process.exit(1);
    },
  );
}
