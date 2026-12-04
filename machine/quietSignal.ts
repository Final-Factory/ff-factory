// w7737 (w8095's review): suspend or resume the build tools an exclusive bench turn holds back, each checked to be the
// process the turn meant before it is signalled.
//
// The turn picks from a process listing that can be seconds old, and a Windows pid is soon reused. So every target carries
// its image name and a time `before` which the listing that picked it was taken; once suspended, also its own start (`id`).
// A process at that pid with another image, one that started after `before` or one whose start is not `id` is another
// process: it is answered "gone" and never signalled. On Windows the check and the suspend use one process handle, so the
// pid cannot change owner between them; on macOS and Linux the start is read again after SIGSTOP, and a process that turns
// out to be another is continued at once. All targets go in one call (one PowerShell, its helper compiled once), not one
// program per pid (w8095 finding 5: 0.6-0.9 s each).

import fs from 'node:fs';
import path from 'node:path';
import { run } from '../server/proc.ts';

export interface QuietTarget {
  pid: number;
  /** imageOf: the program's file name, lower case, without .exe */
  image: string;
  /** the process's own start, as quietSignal last answered it */
  id?: string;
  /** ms since 1970: the listing that picked it was taken before this */
  before: number;
}

/** done: signalled; gone: no process with this identity runs (never signalled); failed: not known whether it was. */
export interface QuietResult {
  pid: number;
  status: 'done' | 'gone' | 'failed';
  id?: string;
  err?: string;
}

/** A process that started within this much of `before` is not taken for the listed one (clocks and ticks round). */
export const START_MARGIN_MS = 100;

/** Image names that can pass through the PowerShell here-string and its spec unchanged. */
const SAFE_IMAGE = /^[\w.+-]+$/;

export type QuietSignal = (targets: QuietTarget[], resume: boolean) => Promise<QuietResult[]>;

export function quietSignal(platform: NodeJS.Platform = process.platform): QuietSignal {
  return platform === 'win32' ? winQuietSignal : (targets, resume) => unixQuietSignal(platform, targets, resume);
}

// ---------------------------------------------------------------------------------------------------------------- Windows

const FILETIME_EPOCH_MS = 11_644_473_600_000;
const toFiletime = (ms: number) => BigInt(Math.floor(ms) + FILETIME_EPOCH_MS) * 10_000n;

/** The PowerShell script for these targets: one line per target, "pid<TAB>status<TAB>id<TAB>message". */
export function winQuietScript(targets: QuietTarget[], resume: boolean): string {
  const spec = targets
    .map((t) => {
      if (!Number.isInteger(t.pid) || t.pid <= 4) throw new Error(`pid ${t.pid} is not a process to signal`);
      if (!SAFE_IMAGE.test(t.image)) throw new Error(`image ${JSON.stringify(t.image)} is not a plain file name`);
      if (t.id !== undefined && !/^\d+$/.test(t.id)) throw new Error(`id ${JSON.stringify(t.id)} is not a Windows start time`);
      return `${t.pid}|${t.image}|${t.id ?? ''}|${toFiletime(t.before - START_MARGIN_MS)}`;
    })
    .join(';');
  return [
    `Add-Type -TypeDefinition @'`,
    `using System; using System.Text; using System.Runtime.InteropServices;`,
    `public static class FFQuiet {`,
    `  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, int p);`,
    `  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);`,
    `  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr h, out uint code);`,
    `  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessTimes(IntPtr h, out long c, out long e, out long k, out long u);`,
    `  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr h, int f, StringBuilder s, ref int n);`,
    `  [DllImport("ntdll.dll")] static extern int NtSuspendProcess(IntPtr h);`,
    `  [DllImport("ntdll.dll")] static extern int NtResumeProcess(IntPtr h);`,
    `  public static string Run(string spec, bool resume) {`,
    `    var sb = new StringBuilder();`,
    `    foreach (var item in spec.Split(';')) {`,
    `      if (item.Length == 0) continue;`,
    `      var f = item.Split('|');`,
    `      int pid = int.Parse(f[0]);`,
    `      string r;`,
    `      try { r = One(pid, f[1], f[2], long.Parse(f[3]), resume); } catch (Exception e) { r = "failed\\t\\t" + e.Message.Replace("\\n", " "); }`,
    `      sb.Append(pid).Append('\\t').Append(r).Append('\\n');`,
    `    }`,
    `    return sb.ToString();`,
    `  }`,
    // the pid's owner is checked and signalled through one handle: it cannot be reused between the two
    `  static string One(int pid, string image, string id, long before, bool resume) {`,
    `    IntPtr h = OpenProcess(0x0800 | 0x1000, false, pid);`,
    `    if (h == IntPtr.Zero) { int e = Marshal.GetLastWin32Error(); return e == 87 ? "gone\\t\\tno such process" : "failed\\t\\tOpenProcess error " + e; }`,
    `    try {`,
    `      uint code;`,
    `      if (GetExitCodeProcess(h, out code) && code != 259) return "gone\\t\\tit exited";`,
    `      long c, x, k, u;`,
    `      if (!GetProcessTimes(h, out c, out x, out k, out u)) return "failed\\t\\tGetProcessTimes error " + Marshal.GetLastWin32Error();`,
    `      var s = new StringBuilder(1024); int n = s.Capacity;`,
    `      if (!QueryFullProcessImageNameW(h, 0, s, ref n)) return "failed\\t" + c + "\\tQueryFullProcessImageName error " + Marshal.GetLastWin32Error();`,
    `      string name = System.IO.Path.GetFileName(s.ToString()).ToLowerInvariant();`,
    `      if (name.EndsWith(".exe")) name = name.Substring(0, name.Length - 4);`,
    `      if (id.Length == 0 && name != image) return "gone\\t" + c + "\\tthe pid runs " + name + " now";`,
    `      if (id.Length > 0 ? c.ToString() != id : c >= before) return "gone\\t" + c + "\\tanother process with the same pid, started later";`,
    `      int st = resume ? NtResumeProcess(h) : NtSuspendProcess(h);`,
    `      return (st == 0 ? "done\\t" : "failed\\t") + c + "\\t" + (st == 0 ? "" : "NTSTATUS 0x" + st.ToString("X8"));`,
    `    } finally { CloseHandle(h); }`,
    `  }`,
    `}`,
    `'@`,
    `[Console]::Out.Write([FFQuiet]::Run('${spec}', $${resume ? 'true' : 'false'}))`,
  ].join('\n');
}

/** The script's answer, one QuietResult per target; a target it did not answer is "failed" (it may have been signalled). */
export function parseQuietAnswer(targets: QuietTarget[], out: string, err?: string): QuietResult[] {
  const got = new Map<number, QuietResult>();
  for (const line of out.split(/\r?\n/)) {
    const [pid, status, id, msg] = line.split('\t');
    if (status !== 'done' && status !== 'gone' && status !== 'failed') continue;
    got.set(Number(pid), {
      pid: Number(pid),
      status,
      ...(id ? { id } : {}),
      ...(msg ? { err: msg } : {}),
    });
  }
  return targets.map(
    (t) =>
      got.get(t.pid) ?? {
        pid: t.pid,
        status: 'failed',
        err: err ?? 'no answer',
      },
  );
}

async function winQuietSignal(targets: QuietTarget[], resume: boolean): Promise<QuietResult[]> {
  if (!targets.length) return [];
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', winQuietScript(targets, resume)], { timeoutMs: 120_000 });
  return parseQuietAnswer(targets, r.stdout, r.code !== 0 ? `powershell exited ${r.code}: ${r.stderr.trim().slice(0, 200)}` : undefined);
}

// ------------------------------------------------------------------------------------------------------------ macOS, Linux

interface Ident {
  /** the start as the system gives it, stable for the process's life */
  id: string;
  /** the start in ms since 1970, rounded up (never earlier than the real one by more than a few ms) */
  started: number;
  image: string;
}

let clkTck: number | undefined;
async function ticksPerSecond(): Promise<number> {
  if (clkTck === undefined) {
    const r = await run('getconf', ['CLK_TCK'], { timeoutMs: 10_000 });
    clkTck = Number(r.stdout.trim()) > 0 ? Number(r.stdout.trim()) : 100;
  }
  return clkTck;
}

/**
 * Whether a pid is free: only ESRCH from kill(pid, 0) says no process has it. EPERM, or a kill that works, means one runs.
 * w8112 finding A: a read that failed or timed out never counts as "no such process".
 */
export type PidProbe = (pid: number) => boolean;
const pidFree: PidProbe = (pid) => {
  try {
    process.kill(pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
};

/** The identity read for a pid: who runs it, or "gone" (no process has it, or it is a zombie), or "unknown" (the read failed). */
type IdentRead = Ident | 'gone' | 'unknown';

/** Linux: /proc/<pid>/stat's start ticks (field 22) and comm; macOS: ps's lstart (to the second) and comm. */
export async function identities(
  platform: NodeJS.Platform,
  pids: number[],
  deps: { ps?: typeof run; readFile?: (f: string) => string; free?: PidProbe } = {},
): Promise<Map<number, IdentRead>> {
  const out = new Map<number, IdentRead>();
  if (!pids.length) return out;
  const readFile = deps.readFile ?? ((f: string) => fs.readFileSync(f, 'utf8'));
  const free = deps.free ?? pidFree;
  if (platform === 'linux') {
    let boot: number | undefined;
    let hz = 100;
    try {
      hz = await ticksPerSecond();
      boot = Date.now() - Number(readFile('/proc/uptime').split(' ')[0]) * 1000;
    } catch {
      // the start in ms is only for an entry with no id; one with an id is checked by its ticks
    }
    for (const pid of pids) {
      let stat: string;
      try {
        stat = readFile(`/proc/${pid}/stat`);
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        out.set(pid, (code === 'ENOENT' || code === 'ESRCH') && free(pid) ? 'gone' : 'unknown');
        continue;
      }
      const close = stat.lastIndexOf(')');
      const comm = stat.slice(stat.indexOf('(') + 1, close).toLowerCase();
      const rest = stat.slice(close + 2).split(' ');
      if (rest[0] === 'Z' || rest[0] === 'X') {
        // w8122 finding H: a main thread that exited is a zombie while other threads run on; gone only with no thread left
        let threads: number;
        try {
          threads = Number(/^Threads:\s+(\d+)/m.exec(readFile(`/proc/${pid}/status`))?.[1] ?? Number.NaN);
        } catch {
          threads = Number.NaN;
        }
        if (threads <= 1) {
          out.set(pid, 'gone');
          continue;
        }
        if (!Number.isFinite(threads)) {
          out.set(pid, 'unknown');
          continue;
        }
      }
      const ticks = Number(rest[19]);
      if (close < 0 || !Number.isFinite(ticks)) {
        out.set(pid, 'unknown');
        continue;
      }
      out.set(pid, {
        id: rest[19],
        started: boot === undefined ? Number.NaN : boot + (ticks * 1000) / hz + 20,
        image: comm,
      });
    }
    return out;
  }
  const r = await (deps.ps ?? run)('ps', ['-o', 'pid=,lstart=,comm=', '-p', pids.join(',')], { timeoutMs: 30_000 });
  // ps exits 1 when any pid is missing, so its code says little: a pid it does not list is gone only if kill(pid, 0) says so
  for (const pid of pids) out.set(pid, free(pid) ? 'gone' : 'unknown');
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    const t = Date.parse(m[2]);
    if (!Number.isFinite(t)) continue;
    out.set(Number(m[1]), {
      id: m[2].replace(/\s+/g, ' '),
      started: t + 999,
      image: path.basename(m[3].trim()).toLowerCase(),
    });
  }
  return out;
}

/** Linux's comm is cut at 15 characters. */
const sameImage = (platform: NodeJS.Platform, want: string, got: string) => (platform === 'linux' ? want.slice(0, 15) === got : want === got);

/**
 * Why the process at this pid is not the target, or undefined when it is. With an id (it was suspended) the start alone is the
 * identity, before and after SIGSTOP alike (w8112 finding B: an exec keeps the pid and the start but changes comm).
 */
function check(platform: NodeJS.Platform, t: QuietTarget, i: Ident): string | undefined {
  if (t.id !== undefined) return i.id === t.id ? undefined : 'another process with the same pid, started later';
  if (!sameImage(platform, t.image, i.image)) return `the pid runs ${i.image} now`;
  if (i.started >= t.before - START_MARGIN_MS) return 'another process with the same pid, started later';
  return undefined;
}

export async function unixQuietSignal(
  platform: NodeJS.Platform,
  targets: QuietTarget[],
  resume: boolean,
  deps: Parameters<typeof identities>[2] & { kill?: (pid: number, sig: NodeJS.Signals) => void } = {},
): Promise<QuietResult[]> {
  const kill = deps.kill ?? ((pid: number, sig: NodeJS.Signals) => process.kill(pid, sig));
  const ids = await identities(
    platform,
    targets.map((t) => t.pid),
    deps,
  );
  const res = new Map<number, QuietResult>();
  for (const t of targets) {
    const i = ids.get(t.pid) ?? 'unknown';
    if (i === 'gone') {
      res.set(t.pid, { pid: t.pid, status: 'gone', err: 'no such process' });
      continue;
    }
    if (i === 'unknown') {
      res.set(t.pid, { pid: t.pid, status: 'failed', err: 'could not read the process' });
      continue;
    }
    // w8112 finding F: an entry with no id (the daemon stopped between its suspend and its answer) is resumed by image only:
    // its start in ms rests on the wall clock, and SIGCONT to a running process does nothing
    const bad = resume && t.id === undefined ? (sameImage(platform, t.image, i.image) ? undefined : `the pid runs ${i.image} now`) : check(platform, t, i);
    if (bad) {
      res.set(t.pid, {
        pid: t.pid,
        status: 'gone',
        err: bad,
        ...(i ? { id: i.id } : {}),
      });
      continue;
    }
    try {
      kill(t.pid, resume ? 'SIGCONT' : 'SIGSTOP');
      res.set(t.pid, { pid: t.pid, status: 'done', id: i.id });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      res.set(
        t.pid,
        code === 'ESRCH'
          ? { pid: t.pid, status: 'gone', err: 'it exited' }
          : {
              pid: t.pid,
              status: 'failed',
              id: i.id,
              err: (e as Error).message,
            },
      );
    }
  }
  if (!resume) {
    // the pid may have changed owner between the read and SIGSTOP: a process that is not the one read is continued at once
    const stopped = targets.filter((t) => res.get(t.pid)?.status === 'done');
    const again = await identities(
      platform,
      stopped.map((t) => t.pid),
      deps,
    );
    for (const t of stopped) {
      const i = again.get(t.pid) ?? 'unknown';
      // w8112 finding A: not read again: it stays "done" (listed, resumed with the rest), never dropped while it may be stopped
      if (i === 'unknown' || (i !== 'gone' && i.id === res.get(t.pid)!.id)) continue;
      if (i !== 'gone') {
        try {
          kill(t.pid, 'SIGCONT');
        } catch {
          // it ended
        }
      }
      res.set(t.pid, {
        pid: t.pid,
        status: 'gone',
        err: i === 'gone' ? 'it exited' : 'the pid changed owner while it was signalled',
      });
    }
  }
  return targets.map((t) => res.get(t.pid)!);
}
