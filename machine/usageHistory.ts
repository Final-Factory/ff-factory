import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HostStats, UnitySlotsReport } from '../shared/types.ts';
import { memUsed } from '../shared/stats.ts';
import {
  USAGE_HISTORY_CMD_MAX,
  USAGE_HISTORY_TOP_N,
  skippedUsageSample,
  type UsageAgents,
  type UsageDaemon,
  type UsageDisk,
  type UsageProc,
  type UsageProcIo,
  type UsageRunner,
  type UsageSample,
  type UsageThermal,
  type UsageUnity,
} from '../shared/usageHistory.ts';
import { runOffThread } from '../server/hostProbe.ts';
import { redactLogText } from '../server/logRedact.ts';
import { readBenchLock, timedHolder } from './benchLock.ts';
import { readListenerLog, runnerCensus, type RunnerCensus } from './benchRunners.ts';
import type { Proc } from './unity.ts';

/**
 * 10-minute machine usage-stats collector (w9691).
 *
 * Runs inside the machine daemon at normal integrity so Low-integrity sandbox workers can read the resulting
 * `<appDir>/logs/usage-history.jsonl` (and the portal keeps a copy in `<dataDir>/usage-history/<machine>/`).
 *
 * Cheap, cross-platform (Windows, macOS, Linux; w6996), offloaded via `runOffThread`, and completely skipped
 * whenever a timing or bench lock is held on the machine so it never perturbs timed runs.
 */

const truncCmd = (raw: string, redact: (s: string) => string = redactLogText): string =>
  redact(raw).replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, USAGE_HISTORY_CMD_MAX);

const round1 = (n: number) => Math.round(n * 10) / 10;
const round2 = (n: number) => Math.round(n * 100) / 100;

/**
 * w9700: each process's CPU read from the kernel's process table (NtQuerySystemInformation, SystemProcessInformation:
 * the list Task Manager reads), never WMI. One line a process,
 * `pid|created|cpu|workingSet|readBytes|writeBytes|reads|writes|name`, created and cpu in 100 ns units. x64 offsets of SYSTEM_PROCESS_INFORMATION; anything else answers nothing and the probe falls back to WMI.
 */
const WIN_PROC_TABLE_CS = [
  '[DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int c, IntPtr b, int len, out int ret);',
  'public static long SelfPid = 0, SelfOther = -1;',
  'public static string[] Procs() {',
  '  if (IntPtr.Size != 8) return new string[0];',
  '  int len = 1 << 20;',
  '  for (int i = 0; i < 8; i++) {',
  '    IntPtr buf = Marshal.AllocHGlobal(len);',
  '    try {',
  '      int ret;',
  '      int st = NtQuerySystemInformation(5, buf, len, out ret);',
  '      if (st == unchecked((int)0xC0000004)) { len = Math.Max(len * 2, ret + 65536); continue; }',
  '      if (st != 0) return new string[0];',
  '      var list = new System.Collections.Generic.List<string>();',
  '      long off = 0;',
  '      while (true) {',
  '        IntPtr p = new IntPtr(buf.ToInt64() + off);',
  '        int next = Marshal.ReadInt32(p, 0);',
  '        long created = Marshal.ReadInt64(p, 32);',
  '        long cpu = Marshal.ReadInt64(p, 40) + Marshal.ReadInt64(p, 48);',
  '        int nlen = Marshal.ReadInt16(p, 56) & 0xFFFF;',
  '        IntPtr nbuf = Marshal.ReadIntPtr(p, 64);',
  '        long pid = Marshal.ReadIntPtr(p, 80).ToInt64();',
  '        long ws = Marshal.ReadIntPtr(p, 144).ToInt64();',
  '        string name = nbuf == IntPtr.Zero ? "" : Marshal.PtrToStringUni(nbuf, nlen / 2);',
  '        if (pid > 0 && pid == SelfPid) SelfOther = Marshal.ReadInt64(p, 224);',
  '        string io = Marshal.ReadInt64(p, 232) + "|" + Marshal.ReadInt64(p, 240) + "|" + Marshal.ReadInt64(p, 208) + "|" + Marshal.ReadInt64(p, 216);',
  '        if (pid > 0) list.Add(pid + "|" + created + "|" + cpu + "|" + ws + "|" + io + "|" + name.Replace("|", " "));',
  '        if (next == 0) break;',
  '        off += next;',
  '      }',
  '      return list.ToArray();',
  '    } finally { Marshal.FreeHGlobal(buf); }',
  '  }',
  '  return new string[0];',
  '}',
].join('\n');

const WIN_TERM_COUNT_CS =
  'public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam); [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam); [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd); [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, System.Text.StringBuilder lpClassName, int nMaxCount); public static string Count() { int wt = 0, con = 0; EnumWindows((h, l) => { if (!IsWindowVisible(h)) return true; var sb = new System.Text.StringBuilder(128); if (GetClassName(h, sb, sb.Capacity) > 0) { var c = sb.ToString(); if (c == "CASCADIA_HOSTING_WINDOW_CLASS") wt++; else if (c == "ConsoleWindowClass") con++; } return true; }, IntPtr.Zero); return wt + "|" + con; }';

/** A PowerShell single-quoted string literal. */
const psQuote = (s: string) => `'${s.replace(/'/g, "''")}'`;

/**
 * Single PowerShell probe for Windows (w9691): fixed-drive free space, per-drive disk I/O, thermal zones
 * (where ACPI exposes them), visible Windows Terminal & Console window counts (w9686), and top 8 CPU + top 8 RAM
 * processes with truncated command lines. Runs via `runOffThread` (`windowsHide: true`, no `-WindowStyle Hidden`).
 *
 * w9700: a process's CPU is its average over the whole interval since the last sample (its CPU time then and now, from
 * the kernel's process table, kept in `statePath`), not Win32_PerfFormattedData_PerfProc_Process. That class cooks
 * the rate over a quarter second inside the query itself, so WmiPrvSE, busy answering it, read as 105-138% of a core in
 * most of LothLaptop's samples; and a 10-minute history wants the 10-minute average, not one instant. Without a usable
 * earlier state (the first sample, a gap over 30 min) the window is the 2 s the probe waits. Only the command lines of
 * the processes kept still come from WMI (Win32_Process filtered to those ids); WMI is the fallback when the table
 * cannot be read.
 *
 * w11756: which processes read and write is taken over the 2 s right after the disks were read, so a drive at 100% stands
 * beside the programs using it then. PercentDiskTime is the average queue length times 100, cut at 100: it says 100% as
 * soon as one request is always waiting, so the drive's idle time and queue are kept beside it.
 *
 * w9235: `selfPid`'s OtherOperationCount (opens, closes, queries: what a directory walk does) comes from the same table.
 */
export function winUsageScript(statePath?: string, selfPid?: number): string {
  return [
    "$ErrorActionPreference = 'SilentlyContinue'; $ProgressPreference = 'SilentlyContinue'",
    `$statePath = ${psQuote(statePath ?? '')}`,
    "foreach ($d in [System.IO.DriveInfo]::GetDrives()) {",
    "  if ($d.IsReady -and $d.DriveType -eq 'Fixed') {",
    "    $n = $d.Name.TrimEnd('\\')",
    '    "drive|$n|$($d.TotalSize)|$($d.AvailableFreeSpace)"',
    '  }',
    '}',
    "foreach ($io in Get-CimInstance Win32_PerfFormattedData_PerfDisk_LogicalDisk) {",
    "  if ($io.Name -and $io.Name -ne '_Total' -and $io.Name -notmatch 'HarddiskVolume') {",
    '    "diskio|$($io.Name)|$($io.PercentDiskTime)|$($io.DiskReadBytesPersec)|$($io.DiskWriteBytesPersec)|$($io.PercentIdleTime)|$($io.CurrentDiskQueueLength)"',
    '  }',
    '}',
    'foreach ($tz in Get-CimInstance Win32_PerfFormattedData_Counters_ThermalZoneInformation) {',
    '  if ($tz.Name) { "therm|$($tz.Name)|$($tz.Temperature)|$($tz.PercentPassiveLimit)|$($tz.ThrottleReasons)" }',
    '}',
    '$table = $false',
    'try {',
    "  $cs = @'",
    WIN_TERM_COUNT_CS,
    WIN_PROC_TABLE_CS,
    "'@",
    '  Add-Type -Name FFUsageTermCount -Namespace FFFactory -MemberDefinition $cs',
    '  "terms|$([FFFactory.FFUsageTermCount]::Count())"',
    '  $table = $true',
    '} catch {}',
    '$procs = @()',
    'if ($table) {',
    '  function Read-Table { $h = @{}; foreach ($l in [FFFactory.FFUsageTermCount]::Procs()) { $a = $l.Split([char]124, 9); if ($a.Count -eq 9) { $h["$($a[0])|$($a[1])"] = $a } }; $h }',
    '  $prev = @{}; $prevAt = [long]0',
    '  if ($statePath -and (Test-Path -LiteralPath $statePath)) {',
    '    foreach ($l in @(Get-Content -LiteralPath $statePath)) {',
    "      $a = $l.Split([char]124)",
    "      if ($a.Count -eq 2 -and $a[0] -eq 'at') { $prevAt = [long]$a[1] } elseif ($a.Count -eq 3) { $prev[\"$($a[0])|$($a[1])\"] = [long]$a[2] }",
    '    }',
    '  }',
    ...(selfPid ? [`  [FFFactory.FFUsageTermCount]::SelfPid = ${Math.trunc(selfPid)}`] : []),
    '  $cur = Read-Table; $nowT = [DateTime]::UtcNow.ToFileTimeUtc()',
    ...(selfPid ? ['  "self|$([FFFactory.FFUsageTermCount]::SelfOther)"'] : []),
    '  if ($cur.Count -gt 0) {',
    '    $gap = $nowT - $prevAt',
    '    if ($prevAt -le 0 -or $prev.Count -eq 0 -or $gap -lt 50000000 -or $gap -gt 18000000000) {',
    '      $prev = @{}; foreach ($k in $cur.Keys) { $prev[$k] = [long]$cur[$k][2] }; $prevAt = $nowT',
    '      Start-Sleep -Seconds 2',
    '      $cur = Read-Table; $nowT = [DateTime]::UtcNow.ToFileTimeUtc()',
    '    }',
    '    $state = New-Object System.Collections.Generic.List[string]; $state.Add("at|$nowT")',
    '    $procs = @(foreach ($k in $cur.Keys) {',
    '      $a = $cur[$k]; $created = [long]$a[1]; $cpuT = [long]$a[2]',
    '      $state.Add("$k|$cpuT")',
    '      $c = 0',
    '      if ($prev.ContainsKey($k)) { $from = $prevAt; $c0 = $prev[$k] } elseif ($created -gt $prevAt) { $from = $created; $c0 = 0 } else { $from = $nowT; $c0 = $cpuT }',
    '      if ($nowT -gt $from) { $c = [math]::Round(100.0 * ($cpuT - $c0) / ($nowT - $from), 1) }',
    '      [PSCustomObject]@{ pid = [int]$a[0]; name = $a[8]; cpu = $(if ($c -gt 0) { $c } else { 0 }); rss = [double]$a[3]; cmd = $null }',
    '    })',
    '    if ($statePath) { Set-Content -LiteralPath $statePath -Value $state -Encoding ASCII }',
    '    Start-Sleep -Seconds 2',
    '    $after = Read-Table; $s = ([DateTime]::UtcNow.ToFileTimeUtc() - $nowT) / 1e7',
    '    $io = @(foreach ($k in $after.Keys) {',
    '      $a = $after[$k]; $b = $cur[$k]',
    '      if (-not $b) { if ([long]$a[1] -lt $nowT) { continue }; $b = @(0) * 9 }',
    '      $d = @(foreach ($i in 4..7) { [math]::Round([math]::Max(0, [double]$a[$i] - [double]$b[$i]) / $s) })',
    '      if (($d[2] + $d[3]) -gt 0) { [PSCustomObject]@{ bytes = $d[0] + $d[1]; ops = $d[2] + $d[3]; line = "io|$($a[0])|$($d -join [char]124)|$($a[8])" } }',
    '    })',
    '    @($io | Sort-Object bytes -Descending | Select-Object -First 5) + @($io | Sort-Object ops -Descending | Select-Object -First 5) | ForEach-Object { $_.line } | Select-Object -Unique',
    '  }',
    '}',
    'if (-not $procs.Count) {',
    '  $cpuMap = @{}',
    '  foreach ($p in Get-CimInstance Win32_PerfFormattedData_PerfProc_Process -Property IDProcess,PercentProcessorTime) {',
    '    if ($p.IDProcess -gt 0) { $cpuMap[[int]$p.IDProcess] = [double]$p.PercentProcessorTime }',
    '  }',
    '  $procs = @(Get-CimInstance Win32_Process -Property ProcessId,Name,WorkingSetSize,CommandLine | Where-Object { $_.ProcessId -gt 0 } | ForEach-Object {',
    '    $id = [int]$_.ProcessId',
    '    $c = if ($cpuMap.ContainsKey($id)) { $cpuMap[$id] } else { 0 }',
    '    [PSCustomObject]@{ pid = $id; name = $_.Name; cpu = $c; rss = [double]$_.WorkingSetSize; cmd = $_.CommandLine }',
    '  })',
    '}',
    'if ($procs.Count) {',
    "  $oc = @($procs | Where-Object { $_.name -ieq 'OpenConsole.exe' }).Count",
    "  $ch = @($procs | Where-Object { $_.name -ieq 'conhost.exe' }).Count",
    '  "conprocs|$oc|$ch"',
    '}',
    '$seen = @{}',
    'foreach ($x in ($procs | Sort-Object cpu -Descending | Select-Object -First 8)) { $seen[$x.pid] = $x }',
    'foreach ($x in ($procs | Sort-Object rss -Descending | Select-Object -First 8)) { $seen[$x.pid] = $x }',
    '$need = @($seen.Values | Where-Object { $null -eq $_.cmd } | ForEach-Object { "ProcessId=$($_.pid)" })',
    "if ($need.Count) { foreach ($w in Get-CimInstance Win32_Process -Filter ($need -join ' OR ') -Property ProcessId,CommandLine) { $x = $seen[[int]$w.ProcessId]; if ($x) { $x.cmd = $w.CommandLine } } }",
    'foreach ($x in $seen.Values) {',
    "  $cmd = if ($x.cmd) { ([string]$x.cmd -replace '[\\r\\n\\|]+', ' ') } else { $x.name }",
    '  if ($cmd.Length -gt 180) { $cmd = $cmd.Substring(0, 180) }',
    '  "proc|$($x.pid)|$($x.name)|$($x.cpu)|$($x.rss)|$cmd"',
    '}',
  ].join('\n');
}

export interface PlatformProbeData {
  disks?: UsageDisk[];
  thermal?: UsageThermal[];
  topCpu?: UsageProc[];
  topRam?: UsageProc[];
  /** w11756: Windows only. */
  topIo?: UsageProcIo[];
  visibleTerminals?: number;
  visibleConsoles?: number;
  /** w11317: total `OpenConsole.exe` and `conhost.exe` processes from the same process table. */
  openConsoleProcs?: number;
  conhostProcs?: number;
  /** w9235: the daemon's cumulative count of I/O operations that are neither read nor write (Windows). */
  selfOtherOps?: number;
}

/** w11756: the three processes that move the most bytes, then those with the most operations: many small writes also fill a disk. */
function pickTopIo(ios: UsageProcIo[]): UsageProcIo[] {
  const bytes = [...ios].sort((a, b) => b.readBps + b.writeBps - a.readBps - a.writeBps).slice(0, 3);
  const ops = [...ios].sort((a, b) => b.readsPerSec + b.writesPerSec - a.readsPerSec - a.writesPerSec).filter((p) => !bytes.includes(p));
  return [...bytes, ...ops].slice(0, USAGE_HISTORY_TOP_N);
}

/** Parse winUsageScript() stdout into disks, thermal, terminal window counts, and top CPU/RAM processes. */
export function parseWinUsageOut(out: string, redact: (s: string) => string = redactLogText): PlatformProbeData {
  const diskMap = new Map<string, UsageDisk>();
  const thermal: UsageThermal[] = [];
  const procs: UsageProc[] = [];
  const ios: UsageProcIo[] = [];
  let visibleTerminals: number | undefined;
  let visibleConsoles: number | undefined;
  let openConsoleProcs: number | undefined;
  let conhostProcs: number | undefined;
  let selfOtherOps: number | undefined;

  const getDisk = (drive: string) => {
    const key = drive.toUpperCase();
    let d = diskMap.get(key);
    if (!d) {
      d = { drive: key };
      diskMap.set(key, d);
    }
    return d;
  };

  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const parts = line.split('|');
    const kind = parts[0];
    if (kind === 'drive' && parts.length >= 4) {
      const drive = parts[1].trim();
      const total = Number(parts[2]);
      const free = Number(parts[3]);
      if (drive && Number.isFinite(total) && Number.isFinite(free)) {
        const d = getDisk(drive);
        d.totalBytes = Math.round(total);
        d.freeBytes = Math.round(free);
      }
    } else if (kind === 'diskio' && parts.length >= 5) {
      const drive = parts[1].trim();
      const busy = Number(parts[2]);
      const r = Number(parts[3]);
      const w = Number(parts[4]);
      if (drive) {
        const d = getDisk(drive);
        if (Number.isFinite(busy)) d.busyPct = Math.min(100, round1(busy));
        if (Number.isFinite(r)) d.readBps = Math.round(r);
        if (Number.isFinite(w)) d.writeBps = Math.round(w);
        const idle = Number(parts[5] || NaN);
        const queue = Number(parts[6] || NaN);
        if (Number.isFinite(idle)) d.idlePct = Math.min(100, round1(idle));
        if (Number.isFinite(queue)) d.queue = Math.round(queue);
      }
    } else if (kind === 'therm' && parts.length >= 5) {
      const zone = parts[1].replace(/^.*[\\.]/, '').trim();
      const tempK = Number(parts[2]);
      const passive = Number(parts[3]);
      const thr = Number(parts[4]);
      if (zone) {
        const tempC = Number.isFinite(tempK) && tempK > 200 ? round1(tempK - 273.15) : undefined;
        thermal.push({
          zone,
          ...(tempC !== undefined ? { tempC } : {}),
          ...(Number.isFinite(passive) ? { passivePct: round1(passive) } : {}),
          ...(Number.isFinite(thr) ? { throttle: Math.round(thr) } : {}),
        });
      }
    } else if (kind === 'terms' && parts.length >= 3) {
      const wt = Number(parts[1]);
      const con = Number(parts[2]);
      if (Number.isInteger(wt) && wt >= 0) visibleTerminals = wt;
      if (Number.isInteger(con) && con >= 0) visibleConsoles = con;
    } else if (kind === 'conprocs' && parts.length >= 3) {
      const oc = Number(parts[1]);
      const ch = Number(parts[2]);
      if (Number.isInteger(oc) && oc >= 0) openConsoleProcs = oc;
      if (Number.isInteger(ch) && ch >= 0) conhostProcs = ch;
    } else if (kind === 'self' && parts.length === 2) {
      const n = Number(parts[1]);
      if (parts[1] && Number.isInteger(n) && n >= 0) selfOtherOps = n;
    } else if (kind === 'io' && parts.length >= 7) {
      const [pid, readBps, writeBps, readsPerSec, writesPerSec] = parts.slice(1, 6).map(Number);
      const name = parts.slice(6).join('|').trim();
      if (Number.isInteger(pid) && pid > 0 && name && [readBps, writeBps, readsPerSec, writesPerSec].every((n) => Number.isFinite(n) && n >= 0)) {
        ios.push({ pid, name: name.slice(0, 48), readBps, writeBps, readsPerSec, writesPerSec });
      }
    } else if (kind === 'proc' && parts.length >= 6) {
      const pid = Number(parts[1]);
      const name = parts[2].trim();
      const cpu = Number(parts[3]);
      const rssBytes = Number(parts[4]);
      const cmd = parts.slice(5).join('|');
      if (Number.isInteger(pid) && pid > 0 && name && Number.isFinite(cpu) && Number.isFinite(rssBytes)) {
        procs.push({
          pid,
          name: name.slice(0, 48),
          cpuPct: round1(Math.max(0, cpu)),
          rssMiB: Math.round(Math.max(0, rssBytes) / 2 ** 20),
          cmd: truncCmd(cmd || name, redact),
        });
      }
    }
  }

  const topCpu = [...procs].sort((a, b) => b.cpuPct - a.cpuPct || b.rssMiB - a.rssMiB).slice(0, USAGE_HISTORY_TOP_N);
  const topRam = [...procs].sort((a, b) => b.rssMiB - a.rssMiB || b.cpuPct - a.cpuPct).slice(0, USAGE_HISTORY_TOP_N);

  return {
    disks: [...diskMap.values()],
    ...(thermal.length ? { thermal } : {}),
    ...(topCpu.length ? { topCpu } : {}),
    ...(topRam.length ? { topRam } : {}),
    ...(ios.length ? { topIo: pickTopIo(ios) } : {}),
    ...(visibleTerminals !== undefined ? { visibleTerminals } : {}),
    ...(visibleConsoles !== undefined ? { visibleConsoles } : {}),
    ...(openConsoleProcs !== undefined ? { openConsoleProcs } : {}),
    ...(conhostProcs !== undefined ? { conhostProcs } : {}),
    ...(selfOtherOps !== undefined ? { selfOtherOps } : {}),
  };
}

/** Parse `df -k -l` output on macOS and Linux into local fixed-disk entries (deduped by mount point). */
export function parseDfOutput(out: string): UsageDisk[] {
  const seen = new Set<string>();
  const disks: UsageDisk[] = [];
  const lines = out.split(/\r?\n/).slice(1);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    // Filesystem 1024-blocks Used Available Capacity ... Mounted on
    const m = /^(\S+)\s+(\d+)\s+(\d+)\s+(\d+)\s+\d+%(?:\s+\d+\s+\d+\s+\d+%)?\s+(.+)$/.exec(line);
    if (!m) continue;
    const fsName = m[1];
    const totalK = Number(m[2]);
    const availK = Number(m[4]);
    const mount = m[5].trim();
    if (!fsName.startsWith('/dev/')) continue;
    if (mount.startsWith('/System/Volumes/') && mount !== '/System/Volumes/Data') continue;
    if (mount.startsWith('/snap/') || mount.startsWith('/boot')) continue;
    if (seen.has(mount)) continue;
    seen.add(mount);
    disks.push({
      drive: mount,
      totalBytes: totalK * 1024,
      freeBytes: availK * 1024,
    });
  }
  return disks;
}

/** Parse macOS `iostat -d -c 2 -w 1` (takes the second sample, the 1-second instantaneous reading). */
export function parseMacIostatOutput(out: string): UsageDisk[] {
  const lines = out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 3) return [];
  const drives = lines[0].split(/\s+/).filter((d) => /^disk\d+$/i.test(d));
  if (!drives.length) return [];
  // Last numeric row is the 2nd (instantaneous) sample; each disk has 3 columns: KB/t, tps, MB/s.
  const nums = lines[lines.length - 1].split(/\s+/).map(Number);
  if (nums.some((n) => !Number.isFinite(n))) return [];
  const outDisks: UsageDisk[] = [];
  for (let i = 0; i < drives.length; i++) {
    const mbPerSec = nums[i * 3 + 2];
    if (mbPerSec !== undefined && Number.isFinite(mbPerSec)) {
      outDisks.push({ drive: drives[i], readBps: Math.round(Math.max(0, mbPerSec) * 2 ** 20) });
    }
  }
  return outDisks;
}

export interface LinuxDiskstatSnap {
  atMs: number;
  devs: Record<string, { sectorsRead: number; sectorsWritten: number; ioMs: number }>;
}

/** Parse `/proc/diskstats` and compute per-device readBps, writeBps, and busyPct against the previous snapshot. */
export function parseLinuxDiskstats(
  text: string,
  prev: LinuxDiskstatSnap | undefined,
  nowMs: number,
): { snap: LinuxDiskstatSnap; io: UsageDisk[] } {
  const devs: LinuxDiskstatSnap['devs'] = {};
  for (const raw of text.split(/\r?\n/)) {
    const f = raw.trim().split(/\s+/);
    if (f.length < 13) continue;
    const name = f[2];
    // Whole block devices only (sdX, nvmeXnY, vdX, xvdX); skip loop/ram/partitions.
    if (!/^(sd[a-z]+|vd[a-z]+|xvd[a-z]+|nvme\d+n\d+)$/.test(name)) continue;
    const sectorsRead = Number(f[5]);
    const sectorsWritten = Number(f[9]);
    const ioMs = Number(f[12]);
    if (Number.isFinite(sectorsRead) && Number.isFinite(sectorsWritten) && Number.isFinite(ioMs)) {
      devs[name] = { sectorsRead, sectorsWritten, ioMs };
    }
  }
  const snap: LinuxDiskstatSnap = { atMs: nowMs, devs };
  const io: UsageDisk[] = [];
  const elapsedMs = prev ? nowMs - prev.atMs : 0;
  if (prev && elapsedMs > 100) {
    const elapsedSec = elapsedMs / 1000;
    for (const [name, cur] of Object.entries(devs)) {
      const old = prev.devs[name];
      if (!old) continue;
      const dRead = Math.max(0, cur.sectorsRead - old.sectorsRead);
      const dWrite = Math.max(0, cur.sectorsWritten - old.sectorsWritten);
      const dIo = Math.max(0, cur.ioMs - old.ioMs);
      io.push({
        drive: `/dev/${name}`,
        readBps: Math.round((dRead * 512) / elapsedSec),
        writeBps: Math.round((dWrite * 512) / elapsedSec),
        busyPct: Math.min(100, round1((dIo / elapsedMs) * 100)),
      });
    }
  }
  return { snap, io };
}

/** Parse macOS `pmset -g therm` output into thermal throttling info (no sudo required). */
export function parseMacThermal(out: string): UsageThermal[] {
  const speed = /CPU_Speed_Limit\s*=\s*(\d+)/.exec(out);
  if (!speed) return [];
  const limit = Number(speed[1]);
  if (!Number.isFinite(limit)) return [];
  return [{ zone: 'cpu', speedLimitPct: limit }];
}

/** Parse Linux `/sys/class/thermal/thermal_zone*` readings + optional package throttle count. */
export function parseLinuxThermal(
  zones: { zone: string; tempMilliC: number }[],
  throttleCount?: number,
): UsageThermal[] {
  const out: UsageThermal[] = [];
  for (const z of zones) {
    if (!Number.isFinite(z.tempMilliC)) continue;
    out.push({
      zone: z.zone,
      tempC: round1(z.tempMilliC / 1000),
      ...(throttleCount !== undefined && Number.isFinite(throttleCount) ? { throttle: Math.round(throttleCount) } : {}),
    });
  }
  return out;
}

/** Parse Unix `ps -eo pid=,pcpu=,rss=,comm=,args=` output into topCpu and topRam lists. */
/** Extract a readable executable name from a Unix `args` command line (used on macOS where `comm` truncates full paths to 16 chars). */
export function extractProcNameFromArgs(args: string): string {
  const s = args.trim();
  if (!s) return 'unknown';
  const macApp = /\/Contents\/MacOS\/([^/\r\n]+?)(?:\s+(?:-|\/)|$)/.exec(s);
  if (macApp?.[1]) return macApp[1].trim().slice(0, 48);
  const first = s.split(/\s+/)[0] ?? s;
  const base = path.posix.basename(first).replace(/^-+/, '');
  return (base || first).slice(0, 48);
}

/**
 * Parse `ps -eo pid=,pcpu=,rss=,comm=,args=` (Linux, `hasComm = true`) or `ps -eo pid=,pcpu=,rss=,args=`
 * (macOS, `hasComm = false`, since BSD `comm` truncates full paths to 16 chars).
 */
export function parseUnixPsOutput(
  out: string,
  redact: (s: string) => string = redactLogText,
  hasComm = true,
): { topCpu: UsageProc[]; topRam: UsageProc[] } {
  const procs: UsageProc[] = [];
  for (const raw of out.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    let pid: number;
    let cpuPct: number;
    let rssKiB: number;
    let name: string;
    let args: string;
    if (hasComm) {
      const m = /^(\d+)\s+(\d+(?:\.\d+)?)\s+(\d+)\s+(\S+)\s*(.*)$/.exec(line);
      if (!m) continue;
      pid = Number(m[1]);
      cpuPct = Number(m[2]);
      rssKiB = Number(m[3]);
      name = path.posix.basename(m[4]).slice(0, 48);
      args = m[5] || m[4];
    } else {
      const m = /^(\d+)\s+(\d+(?:\.\d+)?)\s+(\d+)\s+(.+)$/.exec(line);
      if (!m) continue;
      pid = Number(m[1]);
      cpuPct = Number(m[2]);
      rssKiB = Number(m[3]);
      args = m[4];
      name = extractProcNameFromArgs(args);
    }
    if (!Number.isInteger(pid) || pid <= 0 || !Number.isFinite(cpuPct) || !Number.isFinite(rssKiB)) continue;
    procs.push({
      pid,
      name,
      cpuPct: round1(cpuPct),
      rssMiB: Math.round(rssKiB / 1024),
      cmd: truncCmd(args, redact),
    });
  }
  const topCpu = [...procs].sort((a, b) => b.cpuPct - a.cpuPct || b.rssMiB - a.rssMiB).slice(0, USAGE_HISTORY_TOP_N);
  const topRam = [...procs].sort((a, b) => b.rssMiB - a.rssMiB || b.cpuPct - a.cpuPct).slice(0, USAGE_HISTORY_TOP_N);
  return { topCpu, topRam };
}

/**
 * Extract the current job id and display name from a GitHub Actions runner's `_diag/Runner_*.log` tail and
 * (optionally) newest `_diag/Worker_*.log` head. Pure parser exported for tests.
 */
export function parseRunnerJobFromLogs(
  runnerTail: string | undefined,
  workerHead: string | undefined,
): { jobId?: string; jobName?: string } {
  let jobId: string | undefined;
  let jobName: string | undefined;

  if (workerHead) {
    const checkRun = /"check_run_id"\s*:\s*(\d+)/.exec(workerHead);
    const runId = /"GITHUB_RUN_ID"[^0-9]{0,20}(\d+)/.exec(workerHead) ?? /"run_id"\s*:\s*"?(\d+)/.exec(workerHead);
    if (checkRun) jobId = checkRun[1];
    else if (runId) jobId = runId[1];
  }

  if (runnerTail) {
    const lines = runnerTail.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (!jobName) {
        const nm = /Running job:\s*(.+)$/.exec(line);
        if (nm) jobName = nm[1].trim().slice(0, 80);
      }
      if (!jobId) {
        const req = /Job request (\d+) for plan [\w-]+ job ([\w-]+) received\./.exec(line);
        if (req) jobId = req[1] !== '0' ? req[1] : req[2];
      }
      if (jobName && jobId) break;
    }
  }

  return { ...(jobId ? { jobId } : {}), ...(jobName ? { jobName } : {}) };
}

/** Read the first 16 KB of the newest `<root>/_diag/Worker_*.log` (cheap, read-only). */
function readWorkerLogHead(root: string): string | undefined {
  let fd: number | undefined;
  try {
    const dir = path.join(root, '_diag');
    const logs = fs.readdirSync(dir).filter((f) => /^Worker_.*\.log$/.test(f));
    if (!logs.length) return undefined;
    const newest = logs
      .map((f) => ({ f, at: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => a.at - b.at || a.f.localeCompare(b.f))
      .at(-1)?.f;
    if (!newest) return undefined;
    fd = fs.openSync(path.join(dir, newest), 'r');
    const size = fs.fstatSync(fd).size;
    const len = Math.min(size, 16 * 1024);
    const buf = Buffer.alloc(len);
    fs.readSync(fd, buf, 0, len, 0);
    return buf.toString('utf8');
  } catch {
    return undefined;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

export interface RunnerLogs {
  runnerTail?: string;
  workerHead?: string;
}
export const runnerLogs = (root: string): RunnerLogs => ({ runnerTail: readListenerLog(root), workerHead: readWorkerLogHead(root) });

/** Build busy CI runner entries from a `RunnerCensus` plus each busy runner's `_diag` logs. */
export function buildBusyRunners(census: RunnerCensus, readLogs: (root: string) => RunnerLogs = runnerLogs): UsageRunner[] {
  return census.workers.map((w) => {
    const logs = readLogs(w.root);
    const info = parseRunnerJobFromLogs(logs.runnerTail, logs.workerHead);
    return {
      name: path.basename(w.root) || w.root,
      pid: w.pid,
      ...(w.parked ? { parked: true } : {}),
      ...info,
    };
  });
}

let lastLinuxDiskstat: LinuxDiskstatSnap | undefined;

async function probePlatform(platform: NodeJS.Platform, winCpuStatePath?: string): Promise<PlatformProbeData> {
  if (platform === 'win32') {
    const encoded = Buffer.from(winUsageScript(winCpuStatePath, process.pid), 'utf16le').toString('base64');
    const r = await runOffThread('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', encoded], 30_000);
    return r.stdout.trim() ? parseWinUsageOut(r.stdout) : {};
  }

  if (platform === 'darwin') {
    const [df, io, therm, ps] = await Promise.all([
      runOffThread('df', ['-k', '-l'], 5000),
      runOffThread('iostat', ['-d', '-c', '2', '-w', '1'], 5000),
      runOffThread('pmset', ['-g', 'therm'], 5000),
      runOffThread('ps', ['-eo', 'pid=,pcpu=,rss=,args='], 5000),
    ]);
    const disks = [...(df.code === 0 ? parseDfOutput(df.stdout) : []), ...(io.code === 0 ? parseMacIostatOutput(io.stdout) : [])];
    const thermal = therm.code === 0 ? parseMacThermal(therm.stdout) : [];
    const { topCpu, topRam } = ps.code === 0 ? parseUnixPsOutput(ps.stdout, redactLogText, false) : { topCpu: [], topRam: [] };
    return {
      ...(disks.length ? { disks } : {}),
      ...(thermal.length ? { thermal } : {}),
      ...(topCpu.length ? { topCpu } : {}),
      ...(topRam.length ? { topRam } : {}),
    };
  }

  // Linux
  const [df, ps] = await Promise.all([
    runOffThread('df', ['-k', '-l'], 5000),
    runOffThread('ps', ['-eo', 'pid=,pcpu=,rss=,comm=,args='], 5000),
  ]);
  const disks = df.code === 0 ? parseDfOutput(df.stdout) : [];
  try {
    const diskstats = fs.readFileSync('/proc/diskstats', 'utf8');
    const { snap, io } = parseLinuxDiskstats(diskstats, lastLinuxDiskstat, Date.now());
    lastLinuxDiskstat = snap;
    disks.push(...io);
  } catch {
    // /proc/diskstats unavailable
  }

  const zones: { zone: string; tempMilliC: number }[] = [];
  try {
    for (const name of fs.readdirSync('/sys/class/thermal')) {
      if (!/^thermal_zone\d+$/.test(name)) continue;
      const base = `/sys/class/thermal/${name}`;
      const tempMilliC = Number(fs.readFileSync(`${base}/temp`, 'utf8').trim());
      let zone = name;
      try {
        zone = fs.readFileSync(`${base}/type`, 'utf8').trim() || name;
      } catch {
        // fallback to directory name
      }
      if (Number.isFinite(tempMilliC)) zones.push({ zone, tempMilliC });
    }
  } catch {
    // thermal sysfs unavailable
  }
  let throttleCount: number | undefined;
  try {
    const n = Number(fs.readFileSync('/sys/devices/system/cpu/cpu0/thermal_throttle/package_throttle_count', 'utf8').trim());
    if (Number.isFinite(n)) throttleCount = n;
  } catch {
    // throttle sysfs unavailable
  }
  const thermal = parseLinuxThermal(zones, throttleCount);
  const { topCpu, topRam } = ps.code === 0 ? parseUnixPsOutput(ps.stdout) : { topCpu: [], topRam: [] };
  return {
    ...(disks.length ? { disks } : {}),
    ...(thermal.length ? { thermal } : {}),
    ...(topCpu.length ? { topCpu } : {}),
    ...(topRam.length ? { topRam } : {}),
  };
}

/** True when a timing or exclusive bench lock is currently held on `root`, so usage sampling must be skipped. */
export function isUsageSamplingSuppressed(root: string | undefined, extraLocked = false): boolean {
  if (extraLocked) return true;
  if (!root) return false;
  if (readBenchLock(root)) return true;
  if (timedHolder(root)) return true;
  return false;
}

/** w11514: isUsageSamplingSuppressed's reason as the sample that stands in for the one not taken; it probes nothing. */
export function suppressedUsageSample(root: string | undefined, extraLocked = false, now: number = Date.now()): UsageSample | undefined {
  if (!isUsageSamplingSuppressed(root, extraLocked)) return undefined;
  const t = timedHolder(root, now);
  const who = t ? `timed turn ${t.ticket} holds this computer${t.what ? ` ("${t.what.slice(0, 100)}")` : ''}` : extraLocked ? 'a timed run holds this computer' : 'the bench lock is held';
  return skippedUsageSample(new Date(now).toISOString(), `${who}, and a sample would disturb it`);
}

export interface CollectUsageDeps {
  root?: string;
  platform?: NodeJS.Platform;
  now?: () => number;
  extraLocked?: boolean;
  getHostStats: () => Promise<HostStats>;
  getProcs?: () => Proc[];
  getUnity?: () => UnitySlotsReport | undefined;
  getAgents?: () => UsageAgents | undefined;
  /** w9235: the daemon's own cost since the last sample; takes the Windows probe's count of its other I/O operations. */
  getDaemon?: (otherOps?: number) => UsageDaemon | undefined;
  probe?: (platform: NodeJS.Platform) => Promise<PlatformProbeData>;
  /** w9700: where the Windows probe keeps each process's CPU time between samples (per-interval averages). */
  winCpuStatePath?: string;
  /** isUsageSamplingSuppressed, read on another thread (w11807); else read here. */
  suppressed?: () => Promise<boolean>;
  /** runnerLogs, read on another thread (w11807); else read here. */
  readRunnerLogs?: (root: string) => RunnerLogs | Promise<RunnerLogs>;
}

/**
 * Collect one 10-minute usage sample. Returns `undefined` without spawning any probe if a timing or bench lock is held.
 */
export async function collectUsageSample(deps: CollectUsageDeps): Promise<UsageSample | undefined> {
  if (await (deps.suppressed ?? (() => isUsageSamplingSuppressed(deps.root, deps.extraLocked)))()) return undefined;

  const platform = deps.platform ?? process.platform;
  const nowMs = (deps.now ?? Date.now)();
  const [host, plat] = await Promise.all([
    deps.getHostStats(),
    (deps.probe ? deps.probe(platform) : probePlatform(platform, deps.winCpuStatePath)).catch(() => ({} as PlatformProbeData)),
  ]);

  const procs = deps.getProcs?.() ?? [];
  const census = procs.length ? runnerCensus(procs) : undefined;
  const logs = new Map<string, RunnerLogs>();
  for (const { root } of census?.workers ?? []) if (!logs.has(root)) logs.set(root, await (deps.readRunnerLogs ?? runnerLogs)(root));
  const runners = census ? buildBusyRunners(census, (root) => logs.get(root)!) : [];
  const u = deps.getUnity?.();
  const unity: UsageUnity | undefined = u
    ? {
        used: u.used,
        limit: u.limit ?? 0,
        interactive: u.interactive,
        batch: u.batch,
        starting: u.starting ?? 0,
        outside: u.outside,
        players: u.players,
      }
    : undefined;
  const agents = deps.getAgents?.();
  const daemon = deps.getDaemon?.(plat.selfOtherOps);
  const rawLoad = platform !== 'win32' ? os.loadavg() : undefined;
  const loadAvg: [number, number, number] | undefined =
    rawLoad && rawLoad.length === 3 ? [round2(rawLoad[0]), round2(rawLoad[1]), round2(rawLoad[2])] : undefined;

  return {
    at: new Date(nowMs).toISOString(),
    cpuPct: Math.round(host.loadPct),
    ...(loadAvg ? { loadAvg } : {}),
    memTotalBytes: host.memTotalBytes,
    memUsedBytes: memUsed(host),
    memFreeBytes: host.memFreeBytes,
    ...(host.memPressure ? { memPressure: host.memPressure } : {}),
    ...(host.commit ? { commitUsedBytes: host.commit.committedBytes, commitLimitBytes: host.commit.limitBytes } : {}),
    ...(host.gpu ? { gpu: { name: host.gpu.name, utilPct: host.gpu.utilPct, memUsedMiB: host.gpu.memUsedMiB, memTotalMiB: host.gpu.memTotalMiB, ...(host.gpu.unified ? { unified: true } : {}) } } : {}),
    ...(plat.disks?.length ? { disks: plat.disks } : {}),
    ...(plat.thermal?.length ? { thermal: plat.thermal } : {}),
    ...(plat.topCpu?.length ? { topCpu: plat.topCpu } : {}),
    ...(plat.topRam?.length ? { topRam: plat.topRam } : {}),
    ...(plat.topIo?.length ? { topIo: plat.topIo } : {}),
    ...(runners.length ? { runners } : {}),
    ...(agents ? { agents } : {}),
    ...(unity ? { unity } : {}),
    ...(daemon ? { daemon } : {}),
    ...(plat.visibleTerminals !== undefined ? { visibleTerminals: plat.visibleTerminals } : {}),
    ...(plat.visibleConsoles !== undefined ? { visibleConsoles: plat.visibleConsoles } : {}),
    ...(plat.openConsoleProcs !== undefined ? { openConsoleProcs: plat.openConsoleProcs } : {}),
    ...(plat.conhostProcs !== undefined ? { conhostProcs: plat.conhostProcs } : {}),
  };
}
