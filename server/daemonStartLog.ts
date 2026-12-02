/**
 * Reading a daemon's own log for "alive and still starting" (w7646, w6806). Pure, no imports: the update job on the machine
 * (scripts/worker/codeHeal.ts daemonLogWatch) and the portal's offline backstop (server/machines.ts, over ssh) share it.
 */

/** How recent a daemon's own log line must be for it to count as alive and still starting. */
export const DAEMON_BUSY_MS = 5 * 60_000;
/** More new daemon starts than this since a point in time is a daemon that keeps dying at start (a crash loop), not a slow one. */
export const DAEMON_LOOP_STARTS = 2;
/** The daemon's own lines start with its ISO time (machine/daemon.ts log). */
export const DAEMON_STAMPED = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z) (.*)$/;
/** Each start writes the probe guard's line first (w6784). */
export const DAEMON_START = /^probe guard: /;

/**
 * w6806: whether the daemon whose log ends with `text` started at or after `since` and is still writing: its newest start
 * (the probe guard's line) is stamped at or after `since`, there are at most DAEMON_LOOP_STARTS of them since then, and its
 * newest stamped line is under DAEMON_BUSY_MS older than `now` (the machine's own clock, so no skew). Unstamped text (a
 * crash's stack, a supervisor's note) is no progress, and a daemon whose last start came before `since` (one stuck mid-exit
 * since its link dropped, w6784) is not starting, whatever it still writes.
 */
export function daemonStartingSince(text: string, since: number, now: number): boolean {
  let newest: number | undefined;
  let starts = 0;
  for (const line of text.split(/\r?\n/)) {
    const m = DAEMON_STAMPED.exec(line);
    if (!m) continue;
    const at = Date.parse(m[1]);
    newest = at;
    if (DAEMON_START.test(m[2]) && at >= since) starts++;
  }
  return starts > 0 && starts <= DAEMON_LOOP_STARTS && newest !== undefined && now - newest < DAEMON_BUSY_MS;
}
