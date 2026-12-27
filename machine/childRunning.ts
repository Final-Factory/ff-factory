// w11614: the project daemons the main daemon started, written down as they start, so that the next main daemon can end one a
// restart left behind before it starts another. At a restart the main daemon ends each child's stdin and is gone within a
// second or so: a child whose main thread is stuck never hears it, and nobody was left to end it (m5, 2026-12-25).
// Only a process written down here is ever ended, and only while its pid, start time and command line all still say it is
// that one. Only that one process: its workers run in agent hosts of their own, which the next project daemon takes back.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkArray, readJsonDurable, writeJsonDurable } from '../server/durable.ts';

export interface RunningChild {
  project: string;
  pid: number;
  /** The clock just before and just after it was started: the system's start time for it lies between them. */
  from: number;
  to: number;
  /** Linux: the boot and the clock tick it started at, exact and untouched by a change of the clock. */
  mark?: string;
  /** What it runs: the daemon's script, then its config file. */
  script: string;
  config: string;
}

/** Waits for a leftover to end: by itself (a healthy one is already stopping), after SIGTERM, after SIGKILL. */
export const LEFTOVER = { SELF_MS: 10_000, TERM_MS: 5_000, KILL_MS: 10_000, LOOK_MS: 200, START_SLACK_MS: 2_000 };

export const runningFile = (appDir: string) => path.join(appDir, 'children-running.json');

export function readRunning(file: string): RunningChild[] {
  const rows = readJsonDurable<unknown[]>(file, { check: checkArray }) ?? [];
  return rows.filter((r): r is RunningChild => {
    const x = r as RunningChild | null;
    return !!x && typeof x.project === 'string' && Number.isInteger(x.pid) && x.pid > 1 && Number.isFinite(x.from) && Number.isFinite(x.to) && !!x.script && typeof x.script === 'string' && !!x.config && typeof x.config === 'string';
  });
}

export const writeRunning = (file: string, rows: RunningChild[]) => writeJsonDurable(file, rows, { indent: 2 });

/** Linux: "<boot id>:<start tick>" of a process, or undefined. */
export function linuxMark(pid: number): string | undefined {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    // The program's name, in brackets, may hold spaces and brackets itself: the fields are counted from the last one.
    const tick = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
    return /^\d+$/.test(tick) ? `${fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()}:${tick}` : undefined;
  } catch {
    return undefined;
  }
}

export interface ProcSeen {
  startedAt: number;
  cmd: string;
  mark?: string;
  /** Ended, and only waiting for its parent to notice. */
  zombie?: boolean;
}

/** The program that prints a process's start time and command line. */
export function lookQuery(pid: number, platform: NodeJS.Platform): { cmd: string; args: string[]; env: NodeJS.ProcessEnv } {
  return platform === 'win32'
    ? {
        cmd: 'powershell.exe',
        args: [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `[Console]::OutputEncoding = [Text.Encoding]::UTF8; $p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -ErrorAction Stop; ` +
            `if ($p) { '{0} {1}' -f ([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds(), $p.CommandLine } else { 'gone' }`,
        ],
        env: process.env,
      }
    : {
        cmd: 'ps',
        args: ['-ww', '-o', 'stat=,lstart=,command=', '-p', String(pid)],
        // The date in English, a path with an accent as it is, and UTC: a local time is ambiguous in the hour the clocks go back.
        env: { ...process.env, LC_ALL: undefined, LC_TIME: 'C', LC_CTYPE: platform === 'darwin' ? 'UTF-8' : 'C.UTF-8', TZ: 'UTC' },
      };
}

/** lookQuery's output: the process, 'gone', or undefined when it says neither. */
export function parseLook(out: string, platform: NodeJS.Platform): ProcSeen | 'gone' | undefined {
  const text = out.trim();
  if (platform === 'win32') {
    if (text === 'gone') return 'gone';
    const m = /^(\d+) (.+)$/s.exec(text);
    return m ? { startedAt: Number(m[1]), cmd: m[2] } : undefined;
  }
  const m = /^(\S+)\s+\S+\s+(\w{3}\s+\d+\s+[\d:]{8}\s+\d{4})\s+(.+)$/s.exec(text);
  const startedAt = m ? Date.parse(`${m[2]} UTC`) : NaN;
  return m && Number.isFinite(startedAt) ? { startedAt, cmd: m[3], ...(m[1].startsWith('Z') ? { zombie: true } : {}) } : undefined;
}

/** The computer's processes, as this needs them; tests replace them. */
export interface LeftoverProcs {
  alive(pid: number): boolean;
  /** Throws when the computer could not be asked. */
  look(pid: number): Promise<ProcSeen | 'gone'>;
  mark(pid: number): string | undefined;
  /** That one process, never its tree. Throws when it is not allowed. */
  kill(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void;
}

export function realLeftoverProcs(platform: NodeJS.Platform = process.platform): LeftoverProcs {
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (e) {
      // Another user's process is there, and may not be signalled.
      return (e as NodeJS.ErrnoException).code !== 'ESRCH';
    }
  };
  const mark = (pid: number) => (platform === 'linux' ? linuxMark(pid) : undefined);
  return {
    alive,
    mark,
    look: (pid) =>
      new Promise((resolve, reject) => {
        const q = lookQuery(pid, platform);
        execFile(q.cmd, q.args, { env: q.env, timeout: 60_000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, out, said) => {
          const seen = parseLook(String(out), platform);
          if (seen === 'gone' || !alive(pid)) return resolve('gone');
          if (!seen) return reject(new Error(`could not read what pid ${pid} is: ${String(said).trim().slice(0, 200) || err?.message || 'no answer'}`));
          const m = mark(pid);
          resolve(m ? { ...seen, mark: m } : seen);
        });
      }),
    // On Windows either signal is TerminateProcess on that process.
    kill: (pid, signal) => void process.kill(pid, signal),
  };
}

/**
 * What the recorded pid is now. `same`: the recorded process. `other`: the pid is another program's now. `unsure`: only its
 * start or only its command line fits (that project's daemon, started by somebody else): not ours to end, and not known gone.
 */
export function whoIs(rec: RunningChild, p: ProcSeen | 'gone'): 'same' | 'other' | 'gone' | 'unsure' {
  if (p === 'gone' || p.zombie) return 'gone';
  const that = p.cmd.includes(rec.script) && p.cmd.includes(rec.config);
  const then = rec.mark && p.mark ? rec.mark === p.mark : p.startedAt >= rec.from - LEFTOVER.START_SLACK_MS && p.startedAt <= rec.to + LEFTOVER.START_SLACK_MS;
  return that && then ? 'same' : that || then ? 'unsure' : 'other';
}

/** The last line of a log, for a word on a daemon that says nothing more. */
export function lastLine(file: string): string | undefined {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const buf = Buffer.alloc(Math.min(size, 4096));
      fs.readSync(fd, buf, 0, buf.length, size - buf.length);
      return buf.toString('utf8').trim().split('\n').at(-1)?.trim().slice(0, 200) || undefined;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** End a recorded project daemon that still runs. `ok`: nothing of it runs any more, and another may start. */
export async function endLeftover(rec: RunningChild, procs: LeftoverProcs, stop: () => boolean = () => false): Promise<{ ok: boolean; what: string }> {
  const gone = async (ms: number) => {
    const end = Date.now() + ms;
    while (procs.alive(rec.pid)) {
      if (Date.now() >= end || stop()) return false;
      await new Promise((r) => setTimeout(r, LEFTOVER.LOOK_MS));
    }
    return true;
  };
  for (const [signal, ms] of [[undefined, LEFTOVER.SELF_MS], ['SIGTERM', LEFTOVER.TERM_MS], ['SIGKILL', LEFTOVER.KILL_MS]] as const) {
    if (stop()) return { ok: false, what: 'the main daemon is stopping' };
    try {
      // Looked at again before each signal: the pid may have changed hands since.
      const now = await procs.look(rec.pid);
      const who = whoIs(rec, now);
      if (now === 'gone' || who === 'gone') return { ok: true, what: 'it has ended' };
      if (who === 'other') return { ok: true, what: `it has ended, and pid ${rec.pid} is another program's now: left alone` };
      if (who === 'unsure') return { ok: false, what: `pid ${rec.pid} fits what was written down only in part (it started ${new Date(now.startedAt).toISOString()}), so it is not ended` };
      if (signal && !stop()) procs.kill(rec.pid, signal);
    } catch (e) {
      if (!procs.alive(rec.pid)) return { ok: true, what: 'it has ended' };
      return { ok: false, what: (e as Error).message };
    }
    if (await gone(ms)) return { ok: true, what: signal ? `it did not stop by itself: ended (${signal})` : 'it has ended by itself' };
  }
  return { ok: false, what: `pid ${rec.pid} still runs after SIGKILL` };
}
