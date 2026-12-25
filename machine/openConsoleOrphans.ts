import fs from 'node:fs';
import { runOffThread } from '../server/hostProbe.ts';
import type { Proc } from './unity.ts';
import type { ProcFacts } from './unityReaper.ts';

/** w11317: whether the Windows `OpenConsole.exe -Embedding` pass is off, log-only (dry run), or ending proven orphans. */
export type OpenConsoleMode = 'off' | 'log' | 'end';

/**
 * w11317: safely identify and reap orphaned `OpenConsole.exe -Embedding` processes on Windows.
 *
 * When Windows Terminal is the default terminal and a Low-integrity process (such as a sandbox worker
 * child spawned without a console) allocates a console, inbox `conhost.exe` activates `OpenConsole.exe -Embedding`
 * via DCOM (`svchost.exe -k DcomLaunch -p`) at Medium integrity. When the cross-integrity handoff fails,
 * `OpenConsole.exe -Embedding` never receives `CConsoleHandoff::EstablishHandoff` and lingers forever.
 *
 * Safety invariants (fail-closed — never touches a person's own terminal):
 * 1. Windows only.
 * 2. Image name is `OpenConsole.exe` (case-insensitive).
 * 3. Command line carries `-Embedding` (NOT `--headless` / `--server`, which are normal Windows Terminal tabs).
 * 4. Parent is `svchost.exe` with `-k DcomLaunch` (never `WindowsTerminal.exe`).
 * 5. Process has zero live child processes.
 * 6. Process is at least `MIN_AGE_MS` (5 min) old — 60x upstream Windows Terminal's 5 s handoff timeout.
 * 7. Process has zero CPU growth across at least 2 consecutive looks spanning >= `MIN_IDLE_SPAN_MS` (60 s).
 * 8. Kernel handle & window probe succeeds (`ok`) AND confirms:
 *    - 0 visible top-level windows (`EnumWindows` + `IsWindowVisible`), AND
 *    - 0 `\Device\ConDrv` console server handles (`NtQueryInformationProcess(ProcessHandleInformation)` +
 *      `GetFileType == FILE_TYPE_CHAR` + `NtQueryObject(ObjectNameInformation)`).
 *    Any live delegated console (such as a person's idle `cmd.exe` tab handed off to Windows Terminal)
 *    holds an open `\Device\ConDrv` handle and is therefore ALWAYS spared. Any unreadable process
 *    (another user, elevated, access denied) is also spared (fail-closed).
 */

export const OPEN_CONSOLE_LIMITS = {
  /** Minimum process age before it can be considered a stuck COM handoff server (5 minutes). */
  MIN_AGE_MS: 5 * 60_000,
  /** Minimum elapsed time between two idle looks with 0 CPU delta (60 seconds). */
  MIN_IDLE_SPAN_MS: 60_000,
  /** Maximum gap between looks before idle clocks reset (sleep / clock jump). */
  LOOK_GAP_MS: 10 * 60_000,
  /** Cap per pass so large backlogs drain smoothly without CPU spikes. */
  MAX_PER_PASS: 200,
  /** Cooldown before retrying a PID whose kill failed. */
  STUCK_RETRY_MS: 10 * 60_000,
} as const;

export interface OpenConsoleProbeResult {
  pid: number;
  ok: boolean;
  visibleWindows: number;
  conDrvHandles: number;
  fileHandles?: number;
  reason?: string;
}

/** True when `p` is `OpenConsole.exe -Embedding` (not a Windows Terminal `--headless`/`--server` tab host). */
export function isOpenConsoleEmbedding(p: Pick<Proc, 'name' | 'cmd'>): boolean {
  const name = (p.name ?? '').toLowerCase();
  const cmd = p.cmd ?? '';
  const isImg = name === 'openconsole.exe' || /(?:^|[\s"'\\/])openconsole\.exe(?:["'\s]|$)/i.test(cmd);
  if (!isImg) return false;
  if (/(?:^|\s)--(?:headless|server)(?:\s|=|$)/i.test(cmd)) return false;
  return /(?:^|\s)-embedding(?:\s|$)/i.test(cmd);
}

/**
 * True when `parent` is the DCOM launcher `svchost.exe -k DcomLaunch`.
 * Non-elevated `ffprocs` / WMI cannot read a `SYSTEM`-owned `svchost.exe`'s command line (raw `cmd === ""`),
 * and `procsOf` in `machine/unity.ts` falls back empty `cmd` to `r.name` (`"svchost.exe"`).
 * So when `cmd` is blank or just `"svchost.exe"` we accept `name === 'svchost.exe'` (DCOM is the only
 * `svchost.exe` that spawns `OpenConsole.exe -Embedding`, and the kernel probe still proves 0 ConDrv
 * handles and 0 visible windows). Whenever a full command line is readable, it must carry `-k DcomLaunch`.
 */
export function isDcomLaunchParent(parent: Pick<Proc, 'name' | 'cmd'> | undefined): boolean {
  if (!parent) return false;
  const name = (parent.name ?? '').toLowerCase();
  const cmd = (parent.cmd ?? '').trim();
  const isSvc = name === 'svchost.exe' || /(?:^|[\s"'\\/])svchost\.exe(?:["'\s]|$)/i.test(cmd);
  if (!isSvc) return false;
  return cmd === '' || cmd.toLowerCase() === 'svchost.exe' || /-k\s+dcomlaunch\b/i.test(cmd);
}

/**
 * Filter `procs` to `OpenConsole.exe -Embedding` processes parented by `svchost.exe -k DcomLaunch`
 * with zero live child processes.
 */
export function openConsoleCandidates(procs: Proc[]): Proc[] {
  const byPid = new Map<number, Proc>();
  const hasChild = new Set<number>();
  for (const p of procs) {
    byPid.set(p.pid, p);
    if (p.ppid > 0) hasChild.add(p.ppid);
  }
  const out: Proc[] = [];
  for (const p of procs) {
    if (!isOpenConsoleEmbedding(p)) continue;
    if (hasChild.has(p.pid)) continue;
    if (!isDcomLaunchParent(byPid.get(p.ppid))) continue;
    out.push(p);
  }
  return out;
}

const INSPECT_CS = [
  'using System;',
  'using System.Collections.Generic;',
  'using System.IO;',
  'using System.Runtime.InteropServices;',
  'public static class FFOpenConsoleProbe {',
  '  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);',
  '  [DllImport("user32.dll")] static extern bool EnumWindows(EnumWindowsProc f, IntPtr l);',
  '  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);',
  '  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '  [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int cls, IntPtr buf, int len, out int ret);',
  '  [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr h, int cls, IntPtr buf, int len, out int ret);',
  '  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint acc, bool inh, uint pid);',
  '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DuplicateHandle(IntPtr sp, IntPtr sh, IntPtr tp, out IntPtr th, uint acc, bool inh, uint opt);',
  '  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();',
  '  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);',
  '  [DllImport("kernel32.dll", SetLastError=true)] static extern uint GetFileType(IntPtr h);',
  '  [StructLayout(LayoutKind.Sequential)]',
  '  struct HandleEntry { public IntPtr HandleValue; public UIntPtr HandleCount; public UIntPtr PointerCount; public uint GrantedAccess; public uint ObjectTypeIndex; public uint HandleAttributes; public uint Reserved; }',
  '  static IntPtr QueryHandles(IntPtr hp) {',
  '    int len = 1 << 16;',
  '    for (int i = 0; i < 8; i++) {',
  '      IntPtr buf = Marshal.AllocHGlobal(len);',
  '      int ret; int st = NtQueryInformationProcess(hp, 51, buf, len, out ret);',
  '      if (st == unchecked((int)0xC0000004)) { Marshal.FreeHGlobal(buf); len = Math.Max(len * 2, ret + 4096); continue; }',
  '      if (st == 0) return buf;',
  '      Marshal.FreeHGlobal(buf); return IntPtr.Zero;',
  '    }',
  '    return IntPtr.Zero;',
  '  }',
  '  static int FindFileTypeIndex(IntPtr cur, int entrySize) {',
  '    using (var fs = File.OpenRead(Environment.SystemDirectory + "\\\\kernel32.dll")) {',
  '      IntPtr myHandle = fs.SafeFileHandle.DangerousGetHandle();',
  '      IntPtr buf = QueryHandles(cur);',
  '      if (buf == IntPtr.Zero) return -1;',
  '      try {',
  '        long count = Marshal.ReadIntPtr(buf, 0).ToInt64();',
  '        for (long i = 0; i < count; i++) {',
  '          IntPtr ep = new IntPtr(buf.ToInt64() + IntPtr.Size * 2 + i * entrySize);',
  '          var e = (HandleEntry)Marshal.PtrToStructure(ep, typeof(HandleEntry));',
  '          if (e.HandleValue == myHandle) return (int)e.ObjectTypeIndex;',
  '        }',
  '      } finally { Marshal.FreeHGlobal(buf); }',
  '    }',
  '    return -1;',
  '  }',
  '  public static string[] Inspect(uint[] pids) {',
  '    var vis = new Dictionary<uint, int>();',
  '    EnumWindows((h, l) => {',
  '      if (!IsWindowVisible(h)) return true;',
  '      uint p; GetWindowThreadProcessId(h, out p);',
  '      if (p > 0) { int n; vis.TryGetValue(p, out n); vis[p] = n + 1; }',
  '      return true;',
  '    }, IntPtr.Zero);',
  '    var res = new List<string>(pids.Length);',
  '    IntPtr cur = GetCurrentProcess();',
  '    int entrySize = Marshal.SizeOf(typeof(HandleEntry));',
  '    int fileIdx = FindFileTypeIndex(cur, entrySize);',
  '    if (fileIdx < 0) {',
  '      foreach (uint pid in pids) res.Add(pid + "|unreadable|0|0|0|file_type_index_failed");',
  '      return res.ToArray();',
  '    }',
  '    IntPtr nBuf = Marshal.AllocHGlobal(4096);',
  '    try {',
  '      foreach (uint pid in pids) {',
  '        IntPtr hp = OpenProcess(0x0040 | 0x0400, false, pid);',
  '        if (hp == IntPtr.Zero) { res.Add(pid + "|unreadable|0|0|0|open_failed=" + Marshal.GetLastWin32Error()); continue; }',
  '        try {',
  '          IntPtr buf = QueryHandles(hp);',
  '          if (buf == IntPtr.Zero) { res.Add(pid + "|unreadable|0|0|0|query_handles_failed"); continue; }',
  '          try {',
  '            long count = Marshal.ReadIntPtr(buf, 0).ToInt64();',
  '            int files = 0, conDrv = 0, dupFail = 0, typeFail = 0, nameFail = 0;',
  '            for (long i = 0; i < count; i++) {',
  '              IntPtr ep = new IntPtr(buf.ToInt64() + IntPtr.Size * 2 + i * entrySize);',
  '              var e = (HandleEntry)Marshal.PtrToStructure(ep, typeof(HandleEntry));',
  '              if ((int)e.ObjectTypeIndex != fileIdx) continue;',
  '              files++;',
  '              IntPtr dup;',
  '              if (!DuplicateHandle(hp, e.HandleValue, cur, out dup, 0, false, 2)) { dupFail++; continue; }',
  '              try {',
  '                uint ft = GetFileType(dup);',
  '                if (ft == 0 && Marshal.GetLastWin32Error() != 0) { typeFail++; continue; }',
  '                if (ft != 2) continue;',
  '                int rlen;',
  '                if (NtQueryObject(dup, 1, nBuf, 4096, out rlen) != 0) { nameFail++; continue; }',
  '                ushort nlen = (ushort)Marshal.ReadInt16(nBuf, 0);',
  '                IntPtr nptr = Marshal.ReadIntPtr(nBuf, IntPtr.Size);',
  '                if (nlen > 0 && nptr != IntPtr.Zero) {',
  '                  string oname = Marshal.PtrToStringUni(nptr, nlen / 2);',
  '                  if (oname.StartsWith("\\\\Device\\\\ConDrv", StringComparison.OrdinalIgnoreCase)) { conDrv++; }',
  '                }',
  '              } finally { CloseHandle(dup); }',
  '            }',
  '            int vw; vis.TryGetValue(pid, out vw);',
  '            if (dupFail > 0 || typeFail > 0 || nameFail > 0) {',
  '              res.Add(pid + "|unreadable|" + vw + "|" + conDrv + "|" + files + "|dup=" + dupFail + ",type=" + typeFail + ",name=" + nameFail);',
  '            } else {',
  '              res.Add(pid + "|ok|" + vw + "|" + conDrv + "|" + files);',
  '            }',
  '          } finally { Marshal.FreeHGlobal(buf); }',
  '        } finally { CloseHandle(hp); }',
  '      }',
  '    } finally { Marshal.FreeHGlobal(nBuf); }',
  '    return res.ToArray();',
  '  }',
  '}',
].join('\n');

/** Build the PowerShell script that inspects candidate `OpenConsole.exe -Embedding` PIDs for visible windows and ConDrv handles. */
export function openConsoleInspectScript(pids: number[]): string {
  const clean = pids.filter((p) => Number.isInteger(p) && p > 0);
  return [
    "$ErrorActionPreference = 'Stop'; $ProgressPreference = 'SilentlyContinue'",
    "$cs = @'",
    INSPECT_CS,
    "'@",
    'Add-Type -TypeDefinition $cs',
    `$pids = [uint32[]]@(${clean.join(',')})`,
    '[FFOpenConsoleProbe]::Inspect($pids)',
  ].join('\n');
}

/** Build the environment for the PowerShell probe, pinning TEMP/TMP/TMPDIR to the daemon's own temp folder so Add-Type never writes to C:. */
export function openConsoleProbeEnv(baseEnv: NodeJS.ProcessEnv, tempDir?: string): NodeJS.ProcessEnv {
  if (!tempDir) return { ...baseEnv };
  return { ...baseEnv, TEMP: tempDir, TMP: tempDir, TMPDIR: tempDir };
}

/** Format one process's probe result for daemon logs. */
export function formatOpenConsoleProbe(pid: number, r: OpenConsoleProbeResult | undefined): string {
  if (!r) return `pid=${pid} missing`;
  const files = r.fileHandles !== undefined ? ` files=${r.fileHandles}` : '';
  const why = r.reason ? ` (${r.reason})` : '';
  return `pid=${pid} ${r.ok ? 'ok' : 'unreadable'} vw=${r.visibleWindows} cd=${r.conDrvHandles}${files}${why}`;
}

/** Parse stdout of `openConsoleInspectScript`. Missing or malformed lines are omitted (fail-closed). */
export function parseOpenConsoleInspect(stdout: string): Map<number, OpenConsoleProbeResult> {
  const out = new Map<number, OpenConsoleProbeResult>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|');
    const pid = Number(parts[0]);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    if (parts[1] === 'ok' && parts.length >= 4) {
      const vw = Number(parts[2]);
      const cd = Number(parts[3]);
      const files = parts.length >= 5 && /^\d+$/.test(parts[4]!) ? Number(parts[4]) : undefined;
      if (Number.isInteger(vw) && vw >= 0 && Number.isInteger(cd) && cd >= 0) {
        out.set(pid, { pid, ok: true, visibleWindows: vw, conDrvHandles: cd, ...(files !== undefined ? { fileHandles: files } : {}) });
      }
    } else if (parts[1] === 'unreadable') {
      const vw = parts.length >= 3 && /^\d+$/.test(parts[2]!) ? Number(parts[2]) : 0;
      const cd = parts.length >= 4 && /^\d+$/.test(parts[3]!) ? Number(parts[3]) : 0;
      const files = parts.length >= 5 && /^\d+$/.test(parts[4]!) ? Number(parts[4]) : undefined;
      const reason = parts.length >= 6 && parts[5] ? parts.slice(5).join('|') : undefined;
      out.set(pid, {
        pid,
        ok: false,
        visibleWindows: vw,
        conDrvHandles: cd,
        ...(files !== undefined ? { fileHandles: files } : {}),
        ...(reason ? { reason } : {}),
      });
    }
  }
  return out;
}

/** Run the read-only Windows handle & visible-window probe for `pids` off the main loop. */
export async function inspectOpenConsoleHandles(
  pids: number[],
  opts: { tempDir?: string } = {},
): Promise<Map<number, OpenConsoleProbeResult>> {
  if (process.platform !== 'win32' || !pids.length) return new Map();
  if (opts.tempDir) {
    try {
      fs.mkdirSync(opts.tempDir, { recursive: true });
    } catch {
      return new Map();
    }
  }
  const encoded = Buffer.from(openConsoleInspectScript(pids), 'utf16le').toString('base64');
  const r = await runOffThread('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], 30_000, {
    env: openConsoleProbeEnv(process.env, opts.tempDir),
  });
  if (r.code !== 0 || !r.stdout.trim()) return new Map();
  return parseOpenConsoleInspect(r.stdout);
}

/** True ONLY when the probe succeeded and proved 0 visible windows and 0 `\Device\ConDrv` handles. */
export const isProvenOrphanedOpenConsole = (r: OpenConsoleProbeResult | undefined): boolean =>
  !!r && r.ok && r.visibleWindows === 0 && r.conDrvHandles === 0;

/**
 * Tracks consecutive idle looks for `OpenConsole.exe -Embedding` candidates and returns those eligible
 * for handle inspection (age >= MIN_AGE_MS, >= 2 consecutive looks spanning >= MIN_IDLE_SPAN_MS with 0 CPU delta).
 */
export class OpenConsoleTracker {
  private seen = new Map<string, { firstIdleAt: number; looks: number; cpuMs: number }>();
  private lastLookAt?: number;
  private stuck = new Map<string, number>();

  /** Clear idle clocks after a sleep / clock jump. */
  private checkGap(now: number): void {
    const gap = this.lastLookAt === undefined ? 0 : now - this.lastLookAt;
    if (gap < 0 || gap > OPEN_CONSOLE_LIMITS.LOOK_GAP_MS) this.seen.clear();
    this.lastLookAt = now;
  }

  /** Record a failed kill so the same PID is not retried on every pass. */
  markStuck(p: Pick<Proc, 'pid' | 'cmd'>, now: number): void {
    this.stuck.set(`${p.pid}|${p.cmd}`, now);
  }

  /**
   * Update state with the current candidates and their inspected facts (`startedAt`, `cpuMs`),
   * returning candidates ready for kernel handle inspection (capped at `maxPerPass`).
   */
  eligible(
    cands: Proc[],
    facts: Map<number, ProcFacts>,
    now: number,
    opts: { minAgeMs?: number; minIdleSpanMs?: number; maxPerPass?: number } = {},
  ): Proc[] {
    this.checkGap(now);
    const minAgeMs = opts.minAgeMs ?? OPEN_CONSOLE_LIMITS.MIN_AGE_MS;
    const minIdleSpanMs = opts.minIdleSpanMs ?? OPEN_CONSOLE_LIMITS.MIN_IDLE_SPAN_MS;
    const maxPerPass = opts.maxPerPass ?? OPEN_CONSOLE_LIMITS.MAX_PER_PASS;

    const liveKeys = new Set<string>();
    const ready: Proc[] = [];

    for (const p of cands) {
      const k = `${p.pid}|${p.cmd}`;
      liveKeys.add(k);
      const stuckAt = this.stuck.get(k);
      if (stuckAt !== undefined && now - stuckAt < OPEN_CONSOLE_LIMITS.STUCK_RETRY_MS) continue;

      const f = facts.get(p.pid);
      if (!f || f.startedAt === undefined || f.cpuMs === undefined) continue;
      if (now - f.startedAt < minAgeMs) continue;

      const prev = this.seen.get(k);
      if (!prev || f.cpuMs !== prev.cpuMs) {
        this.seen.set(k, { firstIdleAt: now, looks: 1, cpuMs: f.cpuMs });
        continue;
      }
      prev.looks++;
      if (prev.looks >= 2 && now - prev.firstIdleAt >= minIdleSpanMs) {
        ready.push(p);
      }
    }

    for (const k of [...this.seen.keys()]) if (!liveKeys.has(k)) this.seen.delete(k);
    for (const k of [...this.stuck.keys()]) if (!liveKeys.has(k)) this.stuck.delete(k);

    // Reap oldest first when capping per pass.
    ready.sort((a, b) => (facts.get(a.pid)?.startedAt ?? 0) - (facts.get(b.pid)?.startedAt ?? 0));
    return ready.slice(0, maxPerPass);
  }
}
