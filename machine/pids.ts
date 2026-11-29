// Whether a process lives, and whether a lock its pid holds can still be live after the machine restarted (w7132).
import os from 'node:os';

/**
 * Whether a process lives. Node's signal 0 checks a native pid on Windows too (libuv uv_kill: OpenProcess, then
 * GetExitCodeProcess for STILL_ACTIVE; it never terminates). EPERM means a process with that pid EXISTS but this one may
 * not signal it: another user's, or on Windows a protected or higher-integrity one (OpenProcess ERROR_ACCESS_DENIED).
 * So EPERM-means-alive is right for "does pid N run", on Windows, macOS and Linux alike; it is wrong only as "does the
 * holder that wrote pid N run", because the system hands a dead holder's pid to another process. A lock read with it
 * also needs lockDeadSinceBoot (w7132: lothlaptop, 2026-11-29, pids 35188 and 6336 of leases from before a power cut
 * answered EPERM after the reboot and held player slot1 for 12 h).
 */
export function pidAlive(pid: number): boolean {
  return pidState(pid) !== 'gone';
}

/** 'ours': it runs and this process may signal it; 'foreign': it runs but EPERM (another user's, protected); 'gone'. */
export function pidState(pid: number): 'ours' | 'foreign' | 'gone' {
  if (!Number.isInteger(pid) || pid <= 0) return 'gone';
  try {
    process.kill(pid, 0);
    return 'ours';
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM' ? 'foreign' : 'gone';
  }
}

/** When this computer last booted (ms since the epoch), by os.uptime: the same clock the daemon's hello sends as bootedAt. */
export const bootedAtMs = (now = Date.now()): number => now - os.uptime() * 1000;

/**
 * How far before the boot a lock may be written and still be a live one's, for a wall clock set forward after it was
 * written (an NTP step in the first minutes after boot): a lock's time and the boot come from the same clock, so only a
 * forward step later than the write can put a lock written after boot before it.
 */
export const BOOT_CLOCK_SLACK_MS = 10 * 60_000;

/**
 * w7132: whether a lock (a player-slot lease, a bench ticket) written at `writtenMs` by holder `pid` on THIS computer is
 * dead because the computer booted since: every process that ran before a boot ended with it, so its pid, if it answers
 * now, is another process's. Written more than BOOT_CLOCK_SLACK_MS before the boot: dead, whatever the pid answers.
 * Written within the slack before it: dead unless the pid runs as ours (a holder we may signal: the daemon's own owner
 * process, a worker's player_slots.py or bench_queue.py helper); a foreign (EPERM) pid there is a system process that took
 * the number. Written after the boot, or `boot` unknown (undefined: a test's injected world), it says nothing (false).
 */
export function lockDeadSinceBoot(writtenMs: number, pid: number, boot: number | undefined, ours: (pid: number) => boolean = (p) => pidState(p) === 'ours'): boolean {
  if (boot === undefined || !Number.isFinite(writtenMs) || !Number.isFinite(boot) || writtenMs >= boot) return false;
  if (writtenMs < boot - BOOT_CLOCK_SLACK_MS) return true;
  return !ours(pid);
}

/**
 * The boot a lock reader uses with the `alive` it was given: the real one with the system's own check (pidAlive), none
 * with one a test injects, which stands for a world of its own pids and its own boot (tests pass `boot` to set one).
 */
export const bootFor = (alive: (pid: number) => boolean, boot?: number): number | undefined => boot ?? (alive === pidAlive ? bootedAtMs() : undefined);

/** The "runs as ours" check that goes with `alive`: the system's for pidAlive, the injected world's own otherwise. */
export const oursFor = (alive: (pid: number) => boolean): ((pid: number) => boolean) => (alive === pidAlive ? (p) => pidState(p) === 'ours' : alive);
