// A cell's whole start, as processes (w11104; docs/instances.md, "The whole start is ended before a swap").
//
// The updater used to find a portal by its listening port alone. A portal listens only once its modules are loaded, and on a
// starved computer that takes minutes: a start that ran over the health limit was not found, the rollback swapped the files
// under it, and it went on loading modules of two commits (Light Tree on BEAST, 2026-12-24). Its task was still running
// too, so the Start after the rollback did nothing, and the cell stayed down.
//
// A process belongs to the cell of the nearest process above it (itself included) that is
//   - a shell running <dir>/start-portal.sh, the action of the cell's task, or
//   - a node running server/index.ts from the cell's app folder: by its path, or by its working folder, since the start
//     script starts it as plain `node server/index.ts` and it can outlive the shell.
// An agent host, a daemon or this updater (a cell's portal can start it, server/cellUpdate.ts) met first on the way up ends
// the search: their processes are never the start's. A node running
// server/index.ts whose folder cannot be read is nobody's: the caller must not swap files while there is one.
//
// No npm package: the updater runs before npm ci.

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { NORMAL, priorityTypePs } from './priority.ts';

export interface Proc {
  pid: number;
  ppid: number;
  /** The program's file name: "node.exe", "bash". */
  name: string;
  /** Its command line; '' when this user may not read it. */
  cmd: string;
  /** When it started (ms): tells a parent from a later process that got its pid. */
  born: number;
  /** Grows while it works: CPU time, and what it read and wrote where the system tells. */
  work: number;
  /** Windows' base priority (8 is Normal); undefined elsewhere. */
  prio?: number;
  /** Its working folder, read only for a node running server/index.ts; undefined when it cannot be read. */
  cwd?: string;
}

/** The part of an instance this needs. */
export interface Cell {
  name: string;
  dir: string;
  app: string;
}

/** One form for a path however it is written: F:\x, F:/x/ and Git Bash's /f/x. */
export function samePathForm(p: string, win = process.platform === 'win32'): string {
  let s = p.replace(/\\/g, '/');
  if (win) s = s.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:').toLowerCase();
  return s.replace(/\/{2,}/g, '/').replace(/\/+$/, '');
}

/** The arguments of a command line, quotes taken off (enough for the few shapes looked for here). */
export function words(cmd: string): string[] {
  const out: string[] = [];
  for (const m of cmd.matchAll(/(?:"[^"]*"|'[^']*'|[^\s"'])+/g)) out.push(m[0].replace(/"([^"]*)"|'([^']*)'/g, (_, a?: string, b?: string) => a ?? b ?? ''));
  return out;
}

const base = (p: string) => p.replace(/\\/g, '/').split('/').pop()!.toLowerCase().replace(/\.exe$/, '');
const SHELLS = new Set(['bash', 'sh']);
const PORTAL = 'server/index.ts';
const NOT_OURS = ['machine/agentHost.ts', 'machine/daemon.ts', 'scripts/instance/update-all.ts'];

const nodeRuns = (p: Proc, script: string) => base(p.name) === 'node' && words(p.cmd).slice(1).some((w) => { const x = w.replace(/\\/g, '/'); return x === script || x.endsWith(`/${script}`); });

/** A shell (or the conhost around one) whose last argument is that cell's start-portal.sh: running it, not reading it. */
function runsStart(p: Proc, c: Cell, win: boolean): boolean {
  const n = base(p.name);
  if (!SHELLS.has(n) && n !== 'conhost') return false;
  const w = words(p.cmd);
  if (n === 'conhost' && !w.slice(1).some((x) => SHELLS.has(base(x)))) return false;
  const script = `${samePathForm(c.dir, win)}/start-portal.sh`;
  // ps gives a command line without its quotes: a folder with a space in it is compared whole.
  return w.length > 1 && (samePathForm(w[w.length - 1], win) === script || (!win && p.cmd.slice(p.cmd.indexOf(' ') + 1) === script));
}

/** The app folder of a node running server/index.ts: undefined when it is not one, '' when it cannot be told. */
export function portalApp(p: Proc, win = process.platform === 'win32'): string | undefined {
  if (!nodeRuns(p, PORTAL)) return undefined;
  const w = words(p.cmd).slice(1).map((x) => x.replace(/\\/g, '/')).find((x) => x === PORTAL || x.endsWith(`/${PORTAL}`))!;
  const under = w.slice(0, -PORTAL.length).replace(/\/$/, '');
  if (under.startsWith('/') || /^[A-Za-z]:/.test(under)) return samePathForm(under, win);
  if (!p.cwd) return '';
  return samePathForm(under && under !== '.' ? `${p.cwd}/${under.replace(/^\.\//, '')}` : p.cwd, win);
}

export interface Owned {
  /** The cell's start: its shell, its portal and what they started, a parent before its children. */
  own: Proc[];
  /** Portals nobody can be named for: ending one could end another cell's, and swapping files under one could break it. */
  unknown: Proc[];
}

/** Which processes are `cell`'s start, by the rules at the top. `cells`: every cell of this computer. */
export function startOf(procs: Proc[], cell: Cell, cells: Cell[], win = process.platform === 'win32'): Owned {
  const by = new Map(procs.map((p) => [p.pid, p]));
  const all = cells.some((c) => c.name === cell.name) ? cells : [...cells, cell];
  const memo = new Map<number, { cell?: string; unknown?: boolean; depth: number }>();
  const at = (p: Proc, seen: Set<number>): { cell?: string; unknown?: boolean; depth: number } => {
    const known = memo.get(p.pid);
    if (known) return known;
    seen.add(p.pid);
    let r: { cell?: string; unknown?: boolean; depth: number };
    const up = by.get(p.ppid);
    // A "parent" younger than its child is another process that got the pid.
    const parent = up && up.pid !== p.pid && up.born <= p.born && !seen.has(up.pid) ? at(up, seen) : undefined;
    const depth = (parent?.depth ?? -1) + 1;
    const app = portalApp(p, win);
    const mine = all.find((c) => runsStart(p, c, win) || (!!app && app === samePathForm(c.app, win)));
    if (mine) r = { cell: mine.name, depth };
    else if (NOT_OURS.some((s) => nodeRuns(p, s))) r = { depth };
    else if (app === '' && !parent?.cell) r = { unknown: true, depth };
    // A portal from a folder that is no cell's (a test's, a sandbox's) is not the start of the cell it runs under.
    else if (app) r = { depth };
    else r = { cell: parent?.cell, depth };
    memo.set(p.pid, r);
    return r;
  };
  const own: Proc[] = [];
  const unknown: Proc[] = [];
  for (const p of procs) {
    const r = at(p, new Set());
    if (r.cell === cell.name) own.push(p);
    else if (r.unknown) unknown.push(p);
  }
  own.sort((a, b) => memo.get(a.pid)!.depth - memo.get(b.pid)!.depth);
  return { own, unknown };
}

export interface TreeDeps {
  list(): Proc[];
  /** Ends exactly these processes, each only if it is still the one that was listed. */
  end(procs: Proc[]): void;
  sleep(ms: number): Promise<void>;
  now(): number;
  log(line: string): void;
  /** The updater's own pid: a start that holds it is never ended. */
  pid: number;
}

/** How long a start's processes may take to be gone: ended processes stay listed while a starved disk finishes their I/O. */
export const END_LIMIT_MS = 2 * 60_000;

const said = (p: Proc) => `${p.name} ${p.pid}`;

/**
 * Ends the cell's whole start and returns once a listing shows none of it (w11104). Throws, having ended nothing more, when
 * a portal cannot be told whose it is, when the updater itself runs inside the start, or when something does not end.
 */
export async function endStart(cell: Cell, cells: Cell[], d: TreeDeps): Promise<number> {
  const until = d.now() + END_LIMIT_MS;
  const ended = new Set<string>();
  let blind = 0;
  for (;;) {
    const { own, unknown } = startOf(d.list(), cell, cells);
    if (unknown.length) {
      // Looked at again: a process that is just starting or ending has no readable folder for a moment.
      if (++blind < 3) {
        await d.sleep(2000);
        continue;
      }
      throw new Error(`cannot tell whose portal ${unknown.map(said).join(', ')} is (its folder cannot be read), so nothing was ended and no file may be swapped`);
    }
    blind = 0;
    if (!own.length) return ended.size;
    if (own.some((p) => p.pid === d.pid)) throw new Error(`this updater (pid ${d.pid}) runs inside ${cell.name}'s own start; it cannot end it`);
    if (d.now() >= until) throw new Error(`${own.map(said).join(', ')} of its start did not end within ${END_LIMIT_MS / 60_000} min`);
    const fresh = own.filter((p) => !ended.has(`${p.pid}:${p.born}`));
    if (fresh.length) d.log(`${cell.name}: ending its start: ${fresh.map(said).join(', ')}`);
    for (const p of fresh) ended.add(`${p.pid}:${p.born}`);
    try {
      d.end(own);
    } catch (e) {
      // The next listing says what is left, not this: the start is half ended by now, and giving up would leave the cell down.
      d.log(`${cell.name}: ending its start gave an error (${(e as Error).message}); looking again`);
    }
    await d.sleep(1000);
  }
}

/** What a look at a cell's start shows, to judge whether it still gets anywhere. */
export interface StartLook {
  /** How many processes the start has: 0 once it ended. */
  count: number;
  /** The node that runs the portal, once the script has started it. */
  portal?: string;
  /** Changes while the portal (before it is there: the script) uses CPU or reads. */
  work: number;
}

export function lookOf(own: Proc[]): StartLook {
  const portal = own.find((p) => portalApp(p) !== undefined);
  return { count: own.length, ...(portal ? { portal: `${portal.pid}:${portal.born}` } : {}), work: portal ? portal.work : own.reduce((n, p) => n + p.work, 0) };
}

// ---------------------------------------------------------------- the real processes

/** On a starved computer PowerShell alone takes a minute to start. */
const PS_TIMEOUT_MS = 3 * 60_000;

/**
 * `exit 0` last: PowerShell otherwise exits 1 when the last command failed, even one whose error the script caught. An
 * error it did not catch still ends it before that line, with 1 (Stop).
 */
function powershell(script: string): string {
  const full = `$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false\n${script}\nexit 0`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(full, 'utf16le').toString('base64')], {
    encoding: 'utf8', windowsHide: true, timeout: PS_TIMEOUT_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024 * 1024,
  });
  if (r.error || r.status !== 0) throw new Error(`PowerShell exit ${r.status}: ${r.error?.message ?? (r.stderr ?? '').trim().slice(0, 300)}`);
  return r.stdout;
}

// The working folder is in the process's own memory (PEB, ProcessParameters, CurrentDirectory: the 64-bit layout); no
// Windows command shows it. 0x0410: PROCESS_QUERY_INFORMATION | PROCESS_VM_READ, which this user has on its own processes.
const LIST_PS = [
  "Add-Type -TypeDefinition @'",
  'using System; using System.Runtime.InteropServices; using System.Text;',
  'public static class FFCwd {',
  '  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(uint a, bool i, int p);',
  '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
  '  [DllImport("kernel32.dll")] static extern bool ReadProcessMemory(IntPtr h, IntPtr at, byte[] b, IntPtr n, out IntPtr got);',
  '  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, byte[] b, int l, out int r);',
  '  static byte[] Mem(IntPtr h, long at, int n) { var b = new byte[n]; IntPtr got; return at != 0 && ReadProcessMemory(h, new IntPtr(at), b, new IntPtr(n), out got) && got.ToInt64() == n ? b : null; }',
  '  public static string Of(int pid) {',
  '    IntPtr h = OpenProcess(0x0410, false, pid); if (h == IntPtr.Zero) return "";',
  '    try {',
  '      var b = new byte[48]; int r; if (NtQueryInformationProcess(h, 0, b, 48, out r) != 0) return "";',
  '      var p = Mem(h, BitConverter.ToInt64(b, 8) + 0x20, 8); if (p == null) return "";',
  '      var u = Mem(h, BitConverter.ToInt64(p, 0) + 0x38, 16); if (u == null) return "";',
  '      int n = BitConverter.ToUInt16(u, 0); if (n == 0) return "";',
  '      var s = Mem(h, BitConverter.ToInt64(u, 8), n); return s == null ? "" : Encoding.Unicode.GetString(s);',
  '    } finally { CloseHandle(h); }',
  '  }',
  '}',
  "'@",
  "$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)",
  'foreach ($p in Get-CimInstance Win32_Process) {',
  '  if (-not $p.CreationDate) { continue }',
  '  $c = [string]$p.CommandLine; $d = ""',
  "  if ($p.Name -eq 'node.exe' -and $c -match 'index\\.ts') { $d = [FFCwd]::Of([int]$p.ProcessId) }",
  '  $born = [int64]($p.CreationDate.ToUniversalTime() - $epoch).TotalMilliseconds',
  '  $work = [decimal]$p.KernelModeTime + $p.UserModeTime + $p.ReadOperationCount + $p.ReadTransferCount + $p.WriteTransferCount',
  '  [Console]::Out.WriteLine((@($p.ProcessId, $p.ParentProcessId, $p.Name, $born, $work, $p.Priority, $d, ($c -replace "[\\t\\r\\n]", " ")) -join "`t"))',
  '}',
].join('\n');

function listWindows(): Proc[] {
  const out: Proc[] = [];
  for (const line of powershell(LIST_PS).split(/\r?\n/)) {
    const f = line.split('\t');
    if (f.length < 8) continue;
    out.push({ pid: Number(f[0]), ppid: Number(f[1]), name: f[2], born: Number(f[3]), work: Number(f[4]), prio: Number(f[5]), ...(f[6] ? { cwd: f[6] } : {}), cmd: f.slice(7).join(' ') });
  }
  if (!out.length) throw new Error('the process listing came back empty');
  return out;
}

const run = (cmd: string, args: string[]) => spawnSync(cmd, args, { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' }, timeout: 60_000, maxBuffer: 64 * 1024 * 1024 });

/** This user's processes: another user's cannot be a cell's start, and their folders cannot be read. */
function listPosix(): Proc[] {
  // -x on macOS: a task's processes have no terminal, and its ps leaves those out otherwise.
  const r = run('ps', [...(process.platform === 'darwin' ? ['-x'] : []), '-ww', '-U', String(process.getuid!()), '-o', 'pid=,ppid=,lstart=,time=,command=']);
  if (r.status !== 0) throw new Error(`ps failed: ${(r.stderr ?? '').trim().slice(0, 300)}`);
  const out: Proc[] = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+([\d:.-]+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const cmd = m[5];
    const secs = m[4].split(/[:-]/).reduce((n, x) => n * 60 + Number(x), 0);
    const p: Proc = { pid, ppid: Number(m[2]), name: base(words(cmd)[0] ?? ''), cmd, born: Date.parse(m[3]), work: secs * 1000 };
    try {
      p.work += Number(/^rchar: (\d+)/m.exec(fs.readFileSync(`/proc/${pid}/io`, 'utf8'))?.[1] ?? 0);
    } catch {
      /* macOS, or gone: CPU time only */
    }
    if (nodeRuns(p, PORTAL)) {
      try {
        p.cwd = process.platform === 'linux' ? fs.readlinkSync(`/proc/${pid}/cwd`) : /^n(.+)$/m.exec(run('lsof', ['-a', '-p', String(pid), '-d', 'cwd', '-Fn']).stdout ?? '')?.[1];
      } catch {
        /* gone, or not readable: unknown */
      }
    }
    out.push(p);
  }
  return out;
}

export const listProcs = (): Proc[] => (process.platform === 'win32' ? listWindows() : listPosix());

/** Ends these very processes: on Windows each is opened first and its start time compared, so a reused pid is left alone. */
export function endProcs(procs: Proc[]): void {
  if (process.platform === 'win32') {
    powershell([
      "$epoch = [DateTime]::new(1970, 1, 1, 0, 0, 0, [DateTimeKind]::Utc)",
      `foreach ($x in ${procs.map((p) => `'${p.pid}:${p.born}'`).join(', ')}) {`,
      "  $a = $x.Split(':')",
      '  try {',
      '    $p = [Diagnostics.Process]::GetProcessById([int]$a[0]); $null = $p.Handle',
      '    if ([Math]::Abs(($p.StartTime.ToUniversalTime() - $epoch).TotalMilliseconds - [double]$a[1]) -lt 1000) { $p.Kill() }',
      '  } catch { }',
      '}',
    ].join('\n'));
    return;
  }
  const now = new Map(listPosix().map((p) => [p.pid, p.born]));
  for (const p of procs) {
    if (now.get(p.pid) !== p.born) continue;
    try {
      process.kill(p.pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

/**
 * Raises the start's processes that run below Normal CPU priority to Normal in all three (Windows): what a task at
 * priority 7 starts is starved on a busy computer, the start script's own raise included. Nothing in the task or the
 * script changes; one already at Normal or above is left alone. Answers a line for the log, or undefined.
 */
export function raiseStart(own: Proc[]): string | undefined {
  const low = own.filter((p) => p.prio !== undefined && p.prio < 8);
  if (process.platform !== 'win32' || !low.length) return undefined;
  const out = powershell(`${priorityTypePs(NORMAL)}\nforeach ($p in ${low.map((p) => p.pid).join(', ')}) { [Console]::Out.WriteLine([FFPortalPrio]::Raise($p)) }`);
  return out.trim().split(/\r?\n/).join('; ');
}
