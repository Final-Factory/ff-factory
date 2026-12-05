// w7320: after the ci-park hook install (machine/hookRefresh.ts, w7315) writes ACTIONS_RUNNER_HOOK_JOB_STARTED into a
// runner's .env, its listener takes the hook only at its next start (Runner.Listener reads .env then, LoadAndSetEnv, on
// every OS). On Windows runnerEnv.ts already restarts an idle listener started before .env last changed (w7013). On macOS
// (runnerEnv.ts, launchd) and Linux (runnerUnits.ts, systemd user units) nothing did, so exclusive bench tickets did not
// park those runners' jobs until they next started (biscuit's ffu-biscuit, 2026-12-01). These helpers let both restart such
// a listener once while idle, through their own restart paths and guards (not busy, no worker, not paused by a bench turn or
// the load gate, no load-gate hold, not an operations runner, the cooldown, HEALS_PER_DAY), keyed by the .env change so it is
// never restarted twice for one. daemon.json ciHookRestart: "enforce" (unset), "warn" (logs "would restart" only), "off".
import fs from 'node:fs';
import path from 'node:path';
import { REGULAR_READ_CAP, isLink, openRegular } from '../server/fsLink.ts';

export const HOOK_ENV_VAR = 'ACTIONS_RUNNER_HOOK_JOB_STARTED';
/** A listener counts as started before .env changed only when it started this much earlier (clock and mtime rounding). */
export const HOOK_RESTART_SLACK_MS = 2_000;

export type HookRestartMode = 'off' | 'warn' | 'enforce';

/**
 * daemon.json ciHookRestart: unset or "enforce" restarts (enforce by default since biscuit's warn line read right, w7320),
 * "off" does nothing, "warn" or anything else only logs.
 */
export function hookRestartMode(real: boolean, configured?: unknown): HookRestartMode {
  if (!real) return 'off';
  if (configured === undefined) return 'enforce';
  return configured === 'off' || configured === 'enforce' ? configured : 'warn';
}

export interface HookEnv {
  /** The hook .env names. */
  value: string;
  /** When .env last changed (ms). */
  mtime: number;
}

/**
 * w8300: a runner's `.env` as a regular file only, with its text and its mtime from the same opened descriptor (openRegular:
 * no link or junction followed, no FIFO waited on, at most 1 MiB). A job can write the runner's folder and the daemon reads on
 * its event loop. Undefined when it is missing; a link, a FIFO or anything else there is thrown as refused, as is a system error.
 */
export function readRunnerEnv(file: string): { text: string; mtime: number } | undefined {
  const o = openRegular(file, REGULAR_READ_CAP);
  if ('missing' in o) return undefined;
  if ('refused' in o) throw new Error(o.refused);
  try {
    const mtime = fs.fstatSync(o.fd).mtimeMs;
    const b = Buffer.allocUnsafe(o.size);
    let got = 0;
    while (got < o.size) {
      const n = fs.readSync(o.fd, b, got, o.size - got, null);
      if (n === 0) break;
      got += n;
    }
    return { text: b.subarray(0, got).toString('utf8'), mtime };
  } finally {
    fs.closeSync(o.fd);
  }
}

/** The job-started hook a runner's .env names, with when .env last changed, when its bench-hook copy is there too. */
export function readHookEnv(root: string): HookEnv | undefined {
  const file = path.join(root, '.env');
  try {
    // w8300: read as a regular file only (readRunnerEnv), the mtime from the same descriptor
    const env = readRunnerEnv(file);
    if (!env) return undefined;
    // as runnerEnv.ts envFileValues (LoadAndSetEnv): KEY=VALUE lines, the last of a key winning; not imported, which would
    // make runnerEnv -> runnerUnits -> this -> runnerEnv a cycle
    let value: string | undefined;
    for (const line of env.text.split(/\r?\n/)) if (line.startsWith(`${HOOK_ENV_VAR}=`)) value = line.slice(HOOK_ENV_VAR.length + 1);
    // w8254: a bench-hook that is a link or a junction has no copy, as for the refresh and the bench pause; the copy is a file
    const dir = path.join(root, 'bench-hook');
    if (!value || isLink(dir) || !fs.lstatSync(path.join(dir, 'bench_queue.py'), { throwIfNoEntry: false })?.isFile()) return undefined;
    return { value, mtime: env.mtime };
  } catch {
    return undefined;
  }
}

/** Whether a listener that started at `started` has not read the .env that changed at `env.mtime`. */
export function startedBeforeEnv(started: number, env: HookEnv): boolean {
  return started + HOOK_RESTART_SLACK_MS < env.mtime;
}

/** The text a restart for it is keyed and logged by. */
export const hookSeenText = (env: HookEnv) => `.env changed at ${new Date(env.mtime).toISOString()} after it started (${HOOK_ENV_VAR})`;

/**
 * Linux: when a process started (ms), from /proc/<pid>/stat's starttime (field 22, clock ticks since boot; USER_HZ 100 on
 * every architecture Linux ships) and /proc/stat's btime; undefined when unreadable.
 */
export function linuxStartedAt(pid: number, read: (file: string) => string = (f) => fs.readFileSync(f, 'utf8')): number | undefined {
  try {
    const stat = read(`/proc/${pid}/stat`);
    // the command name (field 2) is in parentheses and may hold spaces: the fields after it start past the last ')'
    const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const ticks = Number(rest[19]); // field 22 is the 20th after the name (fields 3.. start at rest[0])
    const btime = Number(/^btime (\d+)$/m.exec(read('/proc/stat'))?.[1]);
    if (!Number.isFinite(ticks) || !Number.isFinite(btime)) return undefined;
    return btime * 1000 + (ticks / 100) * 1000;
  } catch {
    return undefined;
  }
}

/** `ps -o etime=`'s [[dd-]hh:]mm:ss as seconds, undefined when it is not that. */
export function etimeSeconds(text: string): number | undefined {
  const m = /^\s*(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)\s*$/.exec(text);
  if (!m) return undefined;
  return Number(m[1] ?? 0) * 86_400 + Number(m[2] ?? 0) * 3_600 + Number(m[3]) * 60 + Number(m[4]);
}

/** macOS: when a process started (ms), from `ps -o etime= -p <pid>`; undefined when unreadable. */
export async function darwinStartedAt(pid: number, exec: (cmd: string, args: string[]) => Promise<string>, now = Date.now()): Promise<number | undefined> {
  try {
    const s = etimeSeconds(await exec('ps', ['-o', 'etime=', '-p', String(pid)]));
    return s === undefined ? undefined : now - s * 1000;
  } catch {
    return undefined;
  }
}
