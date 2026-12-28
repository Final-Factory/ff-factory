import type { ChildProcess } from 'node:child_process';

/** How long after a failed write the child's exit may still arrive: the pipe closes first, and a loaded machine reports the exit late. */
export const EXIT_GRACE_MS = 5000;

/**
 * w11767: a write to a child's stdin fails later, as an 'error' event of the stream, which is an uncaught exception when
 * nobody listens. Checking `writable` first cannot prevent it: the child may end between the check and the write. A failed
 * write to a child that has ended says nothing new (its 'exit' does), so it is dropped; one to a child that still runs
 * `graceMs` later is a real fault and goes to `onLive`.
 */
export function guardStdin(proc: ChildProcess, onLive: (e: Error) => void, graceMs = EXIT_GRACE_MS): void {
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  const end = () => {
    ended = true;
    clearTimeout(timer);
  };
  proc.once('exit', end);
  proc.stdin?.on('error', (e: Error) => {
    if (ended || timer || (proc.exitCode ?? null) !== null || (proc.signalCode ?? null) !== null) return;
    timer = setTimeout(() => onLive(e), graceMs);
  });
}
