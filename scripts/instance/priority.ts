// Windows process priority for the instance scripts: the native calls that raise a portal (w6221, new.ts) and the updater
// itself (w10847, update-all.ts). Imports nothing of ours, so both can load it.
//
// A scheduled task's default priority, 7, starts its action at BelowNormal CPU, I/O priority 1 and memory priority 2, and
// every process it starts inherits all three (the CPU class because it is below Normal).

import { spawnSync } from 'node:child_process';
import os from 'node:os';

/** cls: a priority class of SetPriorityClass (0x20 Normal, 0x4000 BelowNormal, 0x8000 AboveNormal); io: 2 is normal; memory: 5 is normal. */
export interface Priorities {
  cls: number;
  io: number;
  memory: number;
}

/**
 * PowerShell that defines [FFPortalPrio]::Raise(pid): sets that process to `to` and answers its values before and after.
 * Text for -EncodedCommand, not a .ps1 file: BEAST's LocalMachine policy is AllSigned.
 */
export function priorityTypePs(to: Priorities): string {
  return [
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
    "Add-Type -TypeDefinition @'",
    'using System; using System.Runtime.InteropServices;',
    'public static class FFPortalPrio {',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint a, bool i, int p);',
    '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetPriorityClass(IntPtr h);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetPriorityClass(IntPtr h, uint c);',
    '  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int c, ref int v, int l, out int r);',
    '  [DllImport("ntdll.dll")] static extern int NtSetInformationProcess(IntPtr h, int c, ref int v, int l);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetProcessInformation(IntPtr h, int c, ref int v, int l);',
    '  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetProcessInformation(IntPtr h, int c, ref int v, int l);',
    '  static string Read(IntPtr h) { int io = 0, r = 0, m = 0; NtQueryInformationProcess(h, 33, ref io, 4, out r); GetProcessInformation(h, 0, ref m, 4); return "class 0x" + GetPriorityClass(h).ToString("X") + ", I/O " + io + ", memory " + m; }',
    '  public static string Raise(int pid) {',
    // PROCESS_QUERY_INFORMATION | PROCESS_SET_INFORMATION
    '    IntPtr h = OpenProcess(0x0600, false, pid);',
    '    if (h == IntPtr.Zero) return "could not open pid " + pid + ": error " + Marshal.GetLastWin32Error();',
    '    try {',
    '      string before = Read(h), err = "";',
    `      if (!SetPriorityClass(h, 0x${to.cls.toString(16).toUpperCase()})) err += "; class: error " + Marshal.GetLastWin32Error();`,
    `      int io = ${to.io}; int s = NtSetInformationProcess(h, 33, ref io, 4); if (s != 0) err += "; I/O: 0x" + s.ToString("X8");`,
    `      int m = ${to.memory}; if (!SetProcessInformation(h, 0, ref m, 4)) err += "; memory: error " + Marshal.GetLastWin32Error();`,
    '      return "pid " + pid + " from " + before + " to " + Read(h) + err;',
    '    } finally { CloseHandle(h); }',
    '  }',
    '}',
    "'@",
  ].join('\n');
}

/** Normal in all three: what a task registered with -Priority 4 starts at. */
export const NORMAL: Priorities = { cls: 0x20, io: 2, memory: 5 };

const shown = (p: Priorities) => `class 0x${p.cls.toString(16).toUpperCase()}, I/O ${p.io}, memory ${p.memory}`;

/** Sets `pid` to `to`: the arguments for powershell.exe. */
export function setPriorityArgs(pid: number, to: Priorities): string[] {
  const script = `${priorityTypePs(to)}\n[Console]::Out.WriteLine([FFPortalPrio]::Raise(${Math.trunc(pid)}))`;
  return ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')];
}

export interface RaiseDeps {
  platform: NodeJS.Platform;
  pid: number;
  getPriority(): number;
  setPriority(nice: number): void;
  powershell(args: string[]): { status: number | null; stdout: string; stderr: string; error?: Error };
}

/** The most the native calls may take: on a starved computer PowerShell starts slowly, and the pass must go on. */
const RAISE_TIMEOUT_MS = 120_000;

const realRaise: RaiseDeps = {
  platform: process.platform,
  pid: process.pid,
  getPriority: () => os.getPriority(),
  setPriority: (nice) => os.setPriority(nice),
  powershell: (args) => spawnSync('powershell.exe', args, { encoding: 'utf8', windowsHide: true, timeout: RAISE_TIMEOUT_MS, killSignal: 'SIGKILL' }),
};

/** The Windows class behind the nice value Node reports for it (libuv's uv_os_getpriority). */
const CLASS_OF_NICE: Record<number, string> = {
  [os.constants.priority.PRIORITY_LOW]: '0x40',
  [os.constants.priority.PRIORITY_BELOW_NORMAL]: '0x4000',
  [os.constants.priority.PRIORITY_NORMAL]: '0x20',
  [os.constants.priority.PRIORITY_ABOVE_NORMAL]: '0x8000',
  [os.constants.priority.PRIORITY_HIGH]: '0x80',
  [os.constants.priority.PRIORITY_HIGHEST]: '0x100',
};

/**
 * w10847: raises this very process to NORMAL on Windows, so the git and npm it starts afterwards inherit it, and logs one
 * line with the values before and after. At its task's default priority the updater's npm ci did not end in 20 minutes on
 * BEAST while CI ran there (7-15 s at quiet times). A raise that fails is logged and never throws.
 */
export function raiseOwnPriority(log: (line: string) => void, d: RaiseDeps = realRaise): void {
  if (d.platform !== 'win32') return;
  const failed = (why: string) => log(`updater priority (w10847): the raise failed (${why}); the pass goes on`);
  try {
    // The class first, from Node: it matters most, and the PowerShell that sets the other two then starts at Normal too.
    let was: string | undefined;
    let classError = '';
    try {
      was = CLASS_OF_NICE[d.getPriority()];
      d.setPriority(os.constants.priority.PRIORITY_NORMAL);
    } catch (e) {
      classError = `; class from Node: ${(e as Error).message}`;
    }
    const r = d.powershell(setPriorityArgs(d.pid, NORMAL));
    const out = r.stdout?.trim() ?? '';
    if (r.error || r.status !== 0 || !out) {
      const why = r.error?.message ?? (r.stderr?.trim().split(/\r?\n/)[0].slice(0, 300) || 'no output');
      failed(`PowerShell exit ${r.status}: ${why}; class ${was ?? 'unknown'} before${classError}`);
      return;
    }
    // PowerShell reads the class Node has already raised: the line shows the one from before that.
    const line = was ? out.replace(/ from class 0x[0-9A-F]+/, ` from class ${was}`) : out;
    if (out.endsWith(` to ${shown(NORMAL)}`)) log(`updater priority (w10847): ${line}`);
    else failed(`${line}${classError}`);
  } catch (e) {
    failed((e as Error).message);
  }
}

/** What new.ts registers a cell's task with: Normal CPU, I/O and memory priority. */
export const TASK_PRIORITY = 4;

/**
 * w11104: PowerShell that brings a cell's task from a below-Normal priority (7 to 10; 7 is the default) to what new cells get,
 * and prints one line when it did. 4 to 6 are Normal and 0 to 3 are above it, so those are left alone. Only the priority of
 * the registered definition is changed. It throws when the priority does not read back.
 */
export function raiseTaskPs(name: string): string {
  const n = `'${name.replace(/'/g, "''")}'`;
  return [
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
    `$k = Get-ScheduledTask -TaskName ${n}`,
    '$was = $k.Settings.Priority',
    'if ($was -lt 7) { exit 0 }',
    `$k.Settings.Priority = ${TASK_PRIORITY}`,
    '$k | Set-ScheduledTask | Out-Null',
    `$now = (Get-ScheduledTask -TaskName ${n}).Settings.Priority`,
    `if ($now -ne ${TASK_PRIORITY}) { throw ('its priority still reads ' + $now) }`,
    "[Console]::Out.WriteLine('priority ' + $was + ' to ' + $now)",
  ].join('; ');
}
