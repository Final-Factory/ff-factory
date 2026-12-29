/**
 * w5347: a Roslyn compiler server (VBCSCompiler) started at Low integrity breaks every Unity compile on the machine.
 *
 * Unity's Bee compiles with `dotnet exec <Editor>/Data/DotNetSdkRoslyn/csc.dll /shared`, and Roslyn names the server's pipe
 * from the user, elevation and the compiler's folder only, not the integrity level. So a server that a Low-integrity Unity
 * started (the w5333 trial) takes the pipe of every normal editor of that install, and writes their output with its Low
 * token: `error CS2012: Cannot open '...\Library\Bee\artifacts\...dll' for writing -- 'Access to the path ... is denied.'`
 * (measured on LothDesktop, 2026-11-23: three slot1 player builds and slot6, until the server ended; reproduced in
 * isolation, docs/worker-root.md 4.1). Roslyn ends an idle server after its keep-alive (10 minutes by default).
 *
 * A failed `unity-slot run` names that cause instead of a bare compile failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { execFileOffThread } from '../server/spawnThread.ts';

/** A Unity log's CS2012 under Library/Bee: the path it could not write, or undefined. */
export function beeAccessDenied(log: string): string | undefined {
  const m = /error CS2012: Cannot open '([^']*[\\/]Library[\\/]Bee[\\/][^']*)' for writing -- '?Access to the path/i.exec(log);
  return m?.[1];
}

/** The value after `-logFile` in a command, or undefined. */
export function logFileArg(args: string[]): string | undefined {
  const i = args.findIndex((a) => /^-logfile$/i.test(a));
  return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('-') ? args[i + 1] : undefined;
}

export interface CompilerServer {
  pid: number;
  /** The integrity level's RID: 0x1000 Low, 0x2000 Medium, 0x3000 High; 0 when it could not be read. */
  rid: number;
  started: string;
  /** The VBCSCompiler.dll it runs, which names the install whose editors share its pipe. */
  dll: string;
}

/** A type that reads a process's integrity level's RID from its token (0 when it cannot). */
const FF_IL = String.raw`
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class FfIl {
  [DllImport("kernel32.dll")] static extern IntPtr OpenProcess(int a, bool i, int pid);
  [DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr p, int a, out IntPtr t);
  [DllImport("advapi32.dll")] static extern bool GetTokenInformation(IntPtr t, int c, IntPtr b, int l, out int r);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthority(IntPtr s, int n);
  [DllImport("advapi32.dll")] static extern IntPtr GetSidSubAuthorityCount(IntPtr s);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
  public static int Rid(int pid) {
    IntPtr p = OpenProcess(0x1000, false, pid); if (p == IntPtr.Zero) return 0;
    IntPtr t; if (!OpenProcessToken(p, 8, out t)) { CloseHandle(p); return 0; }
    int n; GetTokenInformation(t, 25, IntPtr.Zero, 0, out n); IntPtr b = Marshal.AllocHGlobal(n); int r = 0;
    if (GetTokenInformation(t, 25, b, n, out n)) { IntPtr s = Marshal.ReadIntPtr(b); r = Marshal.ReadInt32(GetSidSubAuthority(s, Marshal.ReadByte(GetSidSubAuthorityCount(s)) - 1)); }
    Marshal.FreeHGlobal(b); CloseHandle(t); CloseHandle(p); return r;
  }
}
'@
`;

/** Each running VBCSCompiler server with its integrity level (Windows; PowerShell reads each process's token). */
const LIST_SERVERS =
  FF_IL +
  String.raw`
@(Get-CimInstance Win32_Process -Filter "Name='dotnet.exe' or Name='VBCSCompiler.exe'" | Where-Object { $_.CommandLine -match 'VBCSCompiler' } | ForEach-Object {
  $dll = if ($_.CommandLine -match '([^"]*VBCSCompiler\.(dll|exe))') { $matches[1].Trim() } else { '' }
  [pscustomobject]@{ pid = [int]$_.ProcessId; rid = [FfIl]::Rid([int]$_.ProcessId); started = $_.CreationDate.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'); dll = $dll }
}) | ConvertTo-Json -Compress
`;

/** Each running Unity.exe with its integrity level and path (Windows), for strayPlan (w6857). Reads only. */
const LIST_UNITY =
  FF_IL +
  String.raw`
@(Get-CimInstance Win32_Process -Filter "Name='Unity.exe'" | ForEach-Object {
  [pscustomobject]@{ pid = [int]$_.ProcessId; rid = [FfIl]::Rid([int]$_.ProcessId); exe = [string]$_.ExecutablePath }
}) | ConvertTo-Json -Compress
`;

/** Parses LIST_SERVERS's JSON (one object or an array); anything else is no servers. */
export function parseCompilerServers(json: string): CompilerServer[] {
  try {
    const v: unknown = JSON.parse(json.trim() || '[]');
    const list = Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : [];
    return list
      .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && Number.isInteger((s as { pid?: unknown }).pid))
      .map((s) => ({ pid: s.pid as number, rid: Number(s.rid) || 0, started: String(s.started ?? ''), dll: String(s.dll ?? '') }));
  } catch {
    return [];
  }
}

/** The running compiler servers (Windows only; empty elsewhere or when PowerShell fails). */
export function compilerServers(platform: NodeJS.Platform = process.platform): CompilerServer[] {
  if (platform !== 'win32') return [];
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(LIST_SERVERS, 'utf16le').toString('base64')], {
    encoding: 'utf8',
    timeout: 30_000,
    windowsHide: true,
  });
  return r.status === 0 ? parseCompilerServers(r.stdout) : [];
}

/**
 * The same, without blocking the caller's event loop: the daemon's 15 s look (w5347) ran compilerServers() on its main
 * thread, and from beast's Low switch-on (2026-11-24 11:30 UTC) its LoopWatch logged a blocked loop 90-230 times an hour
 * (about 5 before), up to 72 s, until its link heartbeat and the update download's stall check fired late (w5938).
 */
export async function compilerServersAsync(platform: NodeJS.Platform = process.platform): Promise<CompilerServer[]> {
  return (await compilerServersLookAsync(platform)) ?? [];
}

/** The same, but undefined when the look failed (a PowerShell error or its 30 s timeout), so a caller can tell it from none (w6857). */
export function compilerServersLookAsync(platform: NodeJS.Platform = process.platform): Promise<CompilerServer[] | undefined> {
  if (platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) =>
    // w6077: started from the daemon's spawn thread: the PowerShell start itself held BEAST's loop up to 35.5 s.
    execFileOffThread('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(LIST_SERVERS, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30_000, windowsHide: true }, (err, stdout) =>
      resolve(err ? undefined : parseCompilerServers(stdout)),
    ),
  );
}

/** A running Unity.exe: its integrity level's RID (0 unread) and its path ('' unread). */
export interface UnityProcess {
  pid: number;
  rid: number;
  exe: string;
}

/** Parses LIST_UNITY's JSON (one object or an array); undefined when it is not JSON, so the caller spares every server. */
export function parseUnityProcesses(json: string): UnityProcess[] | undefined {
  try {
    const v: unknown = JSON.parse(json.trim() || '[]');
    const list = Array.isArray(v) ? v : v && typeof v === 'object' ? [v] : [];
    return list
      .filter((s): s is Record<string, unknown> => !!s && typeof s === 'object' && Number.isInteger((s as { pid?: unknown }).pid))
      .map((s) => ({ pid: s.pid as number, rid: Number(s.rid) || 0, exe: String(s.exe ?? '') }));
  } catch {
    return undefined;
  }
}

/** The running Unity.exe processes, off the event loop (Windows; [] elsewhere); undefined when PowerShell fails. */
export function unityProcessesAsync(platform: NodeJS.Platform = process.platform): Promise<UnityProcess[] | undefined> {
  if (platform !== 'win32') return Promise.resolve([]);
  return new Promise((resolve) =>
    execFileOffThread('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(LIST_UNITY, 'utf16le').toString('base64')], { encoding: 'utf8', timeout: 30_000, windowsHide: true }, (err, stdout) =>
      resolve(err ? undefined : parseUnityProcesses(stdout)),
    ),
  );
}

const LOW = (s: { rid: number }) => s.rid > 0 && s.rid < 0x2000;

/** The folder of the Low Unity junctions, one `<version>` junction per install's Editor folder (lowIntegrity.ts lowUnityJunctions). */
export const lowUnityDir = (root: string) => path.join(root, 'tools', 'unity-low');

/**
 * w6857: the one test of a harmful Low compiler server, shared by a failed run's advice and the daemon's sweep. Roslyn names
 * the pipe by user, elevation and the compiler's folder (w5347), so a Low server that runs through a junction under
 * `<root>\tools\unity-low` has a pipe of its own that no Medium Unity of the install reaches (from transcripts on BEAST: the
 * junction's servers ran with `-pipename:Bluj8kns...`, the C:\Program Files install's with `-pipename:OY_z+0hm...`; on
 * LothDesktop w6814's build compiled at 15:12Z beside junction server 118664). Only a Low server on an install's own path
 * is stray. One whose dll could not be read names no install and is left alone. With no root known (a shell the daemon did
 * not start), a path through a `tools\unity-low` folder counts as the junction.
 */
export function isStrayLowServer(s: { rid: number; dll: string }, root?: string): boolean {
  if (!LOW(s) || !s.dll) return false;
  const resolved = path.resolve(s.dll);
  // w11567: any worker install's `tools\unity-low\` junction has its own Roslyn pipe hash (w5347) and is not the Unity
  // install's own path, so another project daemon with a different root never ends the main install's compiler servers.
  if (/[\\/]tools[\\/]unity-low[\\/]/i.test(resolved)) return false;
  if (!root) return true;
  return !resolved.toLowerCase().startsWith((lowUnityDir(root) + path.sep).toLowerCase());
}

/** The pids of the stray Low servers (isStrayLowServer). */
export function strayLowServers(servers: { pid: number; rid: number; dll: string }[], root: string): number[] {
  return servers.filter((s) => isStrayLowServer(s, root)).map((s) => s.pid);
}

/** The Editor folder of a server's `...\Editor\Data\DotNetSdkRoslyn\VBCSCompiler.dll` (up 3) or a `...\Editor\Unity.exe` (up 1). */
function editorFolder(p: string, up: number): string {
  let d = path.resolve(p).replace(/[\\/]+$/, '');
  for (let i = 0; i < up; i++) d = d.replace(/[\\/][^\\/]*$/, '');
  return d.toLowerCase();
}

/**
 * w6857: what the sweep may end. A stray server (isStrayLowServer) is spared while a Low Unity of its own install runs, or
 * a Unity whose integrity or path could not be read: it may be serving that Unity's live build. With no Unity list at all
 * (PowerShell failed) every stray one is spared. Medium and junction servers are never in either list.
 */
export function strayPlan(servers: CompilerServer[], unity: UnityProcess[] | undefined, root?: string): { end: CompilerServer[]; spare: { server: CompilerServer; by?: number }[] } {
  const end: CompilerServer[] = [];
  const spare: { server: CompilerServer; by?: number }[] = [];
  for (const s of servers.filter((x) => isStrayLowServer(x, root))) {
    if (!unity) {
      spare.push({ server: s });
      continue;
    }
    const home = editorFolder(s.dll, 3);
    const live = unity.find((u) => (u.rid === 0 || LOW(u)) && (!u.exe || editorFolder(u.exe, 1) === home));
    if (live) spare.push({ server: s, by: live.pid });
    else end.push(s);
  }
  return { end, spare };
}

/**
 * w6857: the warn-only sweep's log lines that are new. `said` holds each server's last logged line by pid; pids no longer
 * running (not in `running`) are dropped, and a line already logged for its pid is not logged again. Call it only after a
 * look that worked: a failed look reads as no servers and would make every line new again.
 */
export function newStrayLines(said: Map<number, string>, running: number[], lines: (readonly [number, string])[]): string[] {
  for (const pid of [...said.keys()]) if (!running.includes(pid)) said.delete(pid);
  const out: string[] = [];
  for (const [pid, line] of lines) {
    if (said.get(pid) === line) continue;
    said.set(pid, line);
    out.push(line);
  }
  return out;
}

/**
 * What to tell the worker after a failed run: a stray Low-integrity compiler server is running (isStrayLowServer: the cause,
 * whether or not the log shows it yet), or the log's CS2012 under Library/Bee with no such server left. Undefined when
 * neither. `root` is the worker root, whose junction servers are harmless (w6857).
 */
export function compilerServerAdvice(denied: string | undefined, servers: CompilerServer[], root?: string): string | undefined {
  const low = servers.filter((s) => isStrayLowServer(s, root));
  if (low.length) {
    const list = low.map((s) => `pid ${s.pid} (started ${s.started}, ${s.dll || 'VBCSCompiler'})`).join(', ');
    return (
      `w5347: a Low-integrity Roslyn compiler server runs on this machine: ${list}. Every Unity of that install shares its pipe and ` +
      `fails to compile with CS2012 "Access to the path ... is denied" under Library/Bee${denied ? ` (this run: ${denied})` : ''}. ` +
      `It came from a Low-integrity run (the w5333 trial). If your session started it, \`ff-leftovers end\` ends it; otherwise ` +
      `do not kill it: tell your orchestrator, and run again once it is gone (Roslyn ends an idle server after 10 minutes).`
    );
  }
  if (denied)
    return (
      `w5347: CS2012 "Access to the path ... is denied" under Library/Bee (${denied}). The known cause is a Roslyn compiler server ` +
      `left by a Low-integrity Unity run, which every editor of the install shares; none runs now, so run again.`
    );
  return undefined;
}

/** The last `max` bytes of a log, or '' when it cannot be read. */
export function logTail(file: string | undefined, max = 4 << 20): string {
  if (!file) return '';
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size;
      const len = Math.min(size, max);
      const b = Buffer.alloc(len);
      fs.readSync(fd, b, 0, len, size - len);
      return b.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}
