/**
 * The read log's elevated helper (w6599). The warn-only read log never ran on LothDesktop or BEAST: Windows lets only an
 * elevated token enable the kernel providers it follows, and the daemon's logon task runs at LeastPrivilege (w6989, w6990,
 * 2026-11-28/29: every hourly try "EnableTraceEx2 failed: access denied (5)"). lothsahn's pick, 2026-11-29: "Run only the
 * read-log helper elevated, as its own task, from a folder only admins can write."
 *
 * So the installer's one administrator step (worker.ts elevatedSteps) does this, the same on every Windows PC:
 * - `%ProgramData%\FFFactoryReadLog`, its owner Administrators, inheritance cut, SYSTEM and Administrators full control,
 *   Users read and run only. Directly under ProgramData (owned by SYSTEM; HKLM's, never the environment's, and every folder above it checked: w7033 N3), not under a folder a user may own and so rename
 *   (`ProgramData\FinalFactory` may be one, and the worker root is the person's own): the task's program stays the one the
 *   installer put there. A reparse point in its place is refused, never followed.
 * - the helper built there (machine/winReadLog.cs, by the .NET Framework's csc.exe since w7218, `bin\ffreadlog-<source hash>.exe`): a new source is a new file,
 *   so an update writes beside the running one, and deletes nothing (BEAST: "nothing deleted on C:").
 * - the FFFactoryReadLog task: SYSTEM, at boot and hourly (a server that died comes back), one instance, no time limit,
 *   restarted on failure; it runs `ffreadlog --serve ffw-readlog <the daemon account's SID>`. Workers can neither change it
 *   nor start it (a SYSTEM task: only administrators may), and the daemon only reads what it serves (machine/readLog.ts).
 *
 * The way back with nobody there: daemon.json `readLog` `off` (machine_update read_log off): the daemon then never opens the
 * pipe, and the server starts no session without a client. An uninstall removes the task and the folder.
 */
import fs from 'node:fs';
import path from 'node:path';
import { READ_LOG_SESSION, READ_LOG_TASK } from '../../machine/readLogNames.ts';

export type Run = (cmd: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

let cachedSystemDirectory: string | null | undefined;

/**
 * w7044 N4: the real System32 folder, the one Windows loaded kernel32.dll from (a KnownDLL, never searched for), so never
 * an environment variable: `HKCU\Environment` may set SystemRoot, windir or Path for the account's elevated processes too.
 *
 * w10281: cached once per process and read with `process.report.excludeNetwork = true` so `getReport()` never enumerates
 * network handles or performs reverse DNS lookups synchronously on the event loop.
 */
export function systemDirectory(objects?: string[]): string | undefined {
  if (objects !== undefined) {
    const k = objects.find((x) => /^[A-Za-z]:\\[^"*?<>|]*\\kernel32\.dll$/i.test(x));
    return k ? path.win32.dirname(k) : undefined;
  }
  if (cachedSystemDirectory !== undefined) return cachedSystemDirectory ?? undefined;
  const report = process.report as (NodeJS.ProcessReport & { excludeNetwork?: boolean }) | undefined;
  let shared: string[] = [];
  if (report?.getReport) {
    const hasExclude = 'excludeNetwork' in report;
    const prevExclude = report.excludeNetwork;
    try {
      if (hasExclude) report.excludeNetwork = true;
      shared = ((report.getReport() as { sharedObjects?: string[] } | undefined)?.sharedObjects ?? []);
    } finally {
      if (hasExclude) report.excludeNetwork = prevExclude;
    }
  }
  const found = systemDirectory(shared);
  cachedSystemDirectory = found ?? null;
  return found;
}

/**
 * w7044 N4: the read log step's programs, by their full System32 paths (never powershell.exe found through the working
 * folder or Path), and the one module folder PowerShell may load from: System32's (it adds Program Files', admin-only, by
 * itself). With PSModulePath unset, Windows PowerShell 5.1 puts the account's own Documents\WindowsPowerShell\Modules
 * first, whose Microsoft.PowerShell.Utility would replace Add-Type (measured, w7044).
 */
export function elevatedTools(sys: string): { powershell: string; schtasks: string; modules: string; csc: string } {
  return { powershell: path.win32.join(sys, 'WindowsPowerShell', 'v1.0', 'powershell.exe'), schtasks: path.win32.join(sys, 'schtasks.exe'), modules: path.win32.join(sys, 'WindowsPowerShell', 'v1.0', 'Modules'), csc: frameworkCsc(path.win32.dirname(sys)) };
}

/**
 * w7218: the .NET Framework 4 C# compiler under the Windows folder given (the one Add-Type itself starts), which every
 * Windows 10 and 11 PC has in the box: Framework64's on a 64-bit Windows, else Framework's. TrustedInstaller's, like System32.
 */
export function frameworkCsc(windows: string, exists: (f: string) => boolean = fs.existsSync): string {
  const at = (fw: string) => path.win32.join(windows, 'Microsoft.NET', fw, 'v4.0.30319', 'csc.exe');
  return exists(at('Framework64')) ? at('Framework64') : at('Framework');
}

/**
 * w7075 finding 1: the whole environment the read log step's programs get, made from the System32 folder alone. Never the
 * elevated process's own: a split-token administrator's elevated process takes `HKCU\Environment`, which any Medium process
 * of the account writes, and its COR_PROFILER_PATH loaded a planted DLL into the step's PowerShell (measured on BEAST, w7075);
 * COMPLUS_, DOTNET_, PATH and the rest pick code the same way. TEMP and TMP are Windows' own Temp until the build sets them to
 * the locked folder's `tmp` (installReadLogTask).
 */
export function stepEnv(sys: string): Record<string, string> {
  const win = path.win32.dirname(sys);
  const t = elevatedTools(sys);
  const temp = path.win32.join(win, 'Temp');
  return {
    SystemRoot: win,
    windir: win,
    SystemDrive: win.slice(0, 2),
    ComSpec: path.win32.join(sys, 'cmd.exe'),
    PATH: [sys, win, path.win32.join(sys, 'Wbem'), path.win32.join(sys, 'WindowsPowerShell', 'v1.0')].join(';'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD',
    PSModulePath: t.modules,
    TEMP: temp,
    TMP: temp,
  };
}

/** The Run the elevated step hands installReadLogTask: each program by its System32 path, anything else refused. */
export function systemRun(sys: string, exec: Run): Run {
  const t = elevatedTools(sys);
  const full: Record<string, string> = { 'powershell.exe': t.powershell, 'schtasks.exe': t.schtasks };
  return (cmd, args) => {
    const f = full[cmd];
    if (!f) throw new Error(`the read log step runs only PowerShell and schtasks, not ${cmd}`);
    return exec(f, args);
  };
}

/** The admin-only folder the task's program lives in, under the ProgramData folder given (READ_LOG_RESOLVE_PS finds it). */
export function readLogTaskDir(programData: string): string {
  return path.win32.join(programData, 'FFFactoryReadLog');
}

/** NT SERVICE\TrustedInstaller, which owns a drive's root on current Windows. */
export const TRUSTED_INSTALLER = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464';

/**
 * w7033 N3: the machine's ProgramData folder, never the environment's: `HKCU\Environment` may set ProgramData for a
 * process of the account, an elevated one too (its block is built from HKCU's), and so point the SYSTEM task at a folder
 * the account owns and may later rename away. HKLM's ProfileList keeps the machine's own (`%SystemDrive%\ProgramData`),
 * expanded against the drive of GetSystemDirectory (not an environment variable either); anything else to expand is refused.
 */
export const READ_LOG_RESOLVE_PS = `$ErrorActionPreference = 'Stop'
$k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList')
$raw = [string]$k.GetValue('ProgramData', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
if (-not $raw) { "FFW-REFUSED HKLM's ProfileList has no ProgramData"; exit 3 }
$drive = [IO.Path]::GetPathRoot([Environment]::SystemDirectory).TrimEnd('\\')
$p = $raw -ireplace '%SystemDrive%', $drive
if ($p.Contains('%') -or -not [IO.Path]::IsPathRooted($p)) { "FFW-REFUSED HKLM's ProgramData is $raw, not a plain path"; exit 3 }
"FFW-DIR $p"
`;

/** Runs elevated: the machine's ProgramData folder (READ_LOG_RESOLVE_PS), refused when HKLM's is not a plain path. */
export async function machineProgramData(run: Run): Promise<string> {
  const r = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', READ_LOG_RESOLVE_PS]);
  const refused = /^FFW-REFUSED (.*)$/m.exec(r.stdout)?.[1];
  if (refused) throw new Error(`the read log's folder: ${refused.trim()}; refused (nothing registered, nothing deleted)`);
  const dir = /^FFW-DIR (.+)$/m.exec(r.stdout)?.[1]?.trim();
  if (r.code !== 0 || !dir || !/^[A-Za-z]:\\/.test(dir)) throw new Error(`reading the machine's ProgramData folder exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  return dir;
}

/**
 * w7091 (w7085 L3): the task as Windows has it, read unelevated (its rights let signed-in users read it): the machine's
 * ProgramData (READ_LOG_RESOLVE_PS, HKLM's, which any account may read) and the registered task's XML, base64 so no console
 * code page bends it on its way to node, or FFW-NOTASK. readLogTaskVerdict judges what it prints.
 *
 * w7111: the XML comes from System32's schtasks.exe (`/query /xml ONE`), not the Task Scheduler's COM object. Under stepEnv's
 * environment `Schedule.Service`'s Connect() took 12 to 30 s on GitHub's Windows runner (230 ms with the caller's environment;
 * schtasks under stepEnv 220 ms with the same verdict; run 46318404972), and an update reads it two or three times, which
 * pushed link-e2e's rollback leg past its 300 s. A task schtasks cannot show (not there, or not readable) is FFW-NOTASK, as
 * the COM read's throw was. A path outside the console's code page reads back bent and fails the verdict: the heal asks again.
 */
export function readLogTaskReadPs(task = READ_LOG_TASK): string {
  if (!/^[A-Za-z0-9._-]+$/.test(task)) throw new Error(`"${task}" is not a task name`);
  // w7218: the folder's rights too, read unelevated (Users may read it): a folder that inherits ProgramData's "Users create
  // files" is drift, so the heal asks for its prompt again and the step locks it
  return `${READ_LOG_RESOLVE_PS}${readLogLockPs()}$ErrorActionPreference = 'Continue'
try { $why = FfwLocked ([IO.Path]::Combine($p, 'FFFactoryReadLog')) } catch { $why = "could not be read: $($_.Exception.Message)" }
if ($why) { 'FFW-UNLOCKED ' + ($why -replace '\\s+', ' ') } else { 'FFW-LOCKED' }
$x = & ([IO.Path]::Combine([Environment]::SystemDirectory, 'schtasks.exe')) /query /tn '${task}' /xml ONE
if ($LASTEXITCODE -ne 0 -or -not $x) { 'FFW-NOTASK'; exit 0 }
'FFW-TASK ' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($x -join "\`n")))
`;
}

const SYSTEM_PRINCIPALS = new Set(['s-1-5-18', 'system', 'nt authority\\system']);
/** What the helper heal reads of the task: the installer's in its locked folder, or the drift it names (w7218). */
export type ReadLogVerdict = { ok: boolean; why: string; drift?: 'missing' | 'folder-not-admin-only' };
/**
 * w7091 (w7085 L3): whether the task registered as FFFactoryReadLog is the installer's: it runs as SYSTEM (which only an
 * administrator may register, so an account's own task of that name fails here) and its one action is
 * `<the machine's ProgramData>\FFFactoryReadLog\bin\ffreadlog-<12 hex>.exe`, the admin-only folder. Anything else, or a read
 * that did not finish, is not the installer's task: the helper heal counts it as drift and asks for its prompt again.
 */
export function readLogTaskVerdict(stdout: string): ReadLogVerdict {
  const dir = /^FFW-DIR (.+)$/m.exec(stdout)?.[1]?.trim();
  if (/^FFW-NOTASK\b/m.test(stdout)) return { ok: false, why: 'not registered', drift: 'missing' };
  const b64 = /^FFW-TASK (\S*)$/m.exec(stdout)?.[1];
  if (!dir || !/^[A-Za-z]:\\/.test(dir) || b64 === undefined) return { ok: false, why: 'could not be read', drift: 'missing' };
  const x = Buffer.from(b64, 'base64').toString('utf8');
  const users = [...x.matchAll(/<UserId>\s*([^<]*?)\s*<\/UserId>/g)].map((m) => m[1]!.toLowerCase());
  if (!users.length || users.some((u) => !SYSTEM_PRINCIPALS.has(u))) return { ok: false, why: `runs as ${users.join(', ') || 'no named account'}, not SYSTEM`, drift: 'missing' };
  if (/<GroupId>/.test(x)) return { ok: false, why: 'runs as a group, not SYSTEM', drift: 'missing' };
  const actions = /<Actions\b[^>]*>([\s\S]*)<\/Actions>/.exec(x)?.[1] ?? '';
  const kinds = [...actions.matchAll(/<(Exec|ComHandler|SendEmail|ShowMessage)\b/g)].map((m) => m[1]);
  const cmds = [...actions.matchAll(/<Command>\s*([^<]*?)\s*<\/Command>/g)].map((m) => m[1]!.replace(/&quot;/g, '"').replace(/^"(.*)"$/, '$1'));
  const bin = `${readLogTaskDir(dir)}\\bin\\`.toLowerCase();
  const ok = kinds.length === 1 && kinds[0] === 'Exec' && cmds.length === 1 && cmds[0]!.toLowerCase().startsWith(bin) && /^ffreadlog-[0-9a-f]{12}\.exe$/i.test(cmds[0]!.slice(bin.length));
  if (!ok) return { ok: false, why: `its action is ${cmds.join(', ') || kinds.join(', ') || 'missing'}, not ${bin}ffreadlog-<hash>.exe`, drift: 'missing' };
  // w7218: and its folder admin-only (LothDesktop's inherited ProgramData's rights): a read with no lock line counts as off
  if (!/^FFW-LOCKED$/m.test(stdout)) return { ok: false, why: `its folder is not admin-only: ${/^FFW-UNLOCKED (.*)$/m.exec(stdout)?.[1]?.trim() ?? 'not read'}`, drift: 'folder-not-admin-only' };
  return { ok: true, why: 'the installer\'s' };
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The task: SYSTEM, at boot and every hour after (IgnoreNew: one server), restarted on failure, no time limit. */
export function readLogTaskXml(exe: string, sid: string, session = READ_LOG_SESSION): string {
  if (!/^S-1-\d+(-\d+)+$/.test(sid)) throw new Error(`"${sid}" is not a Windows SID`);
  if (!/^[A-Za-z0-9._-]+$/.test(session)) throw new Error(`"${session}" is not a session name`);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
    <SecurityDescriptor>${READ_LOG_TASK_SDDL}</SecurityDescriptor>
    <Description>FF Factory read log (w6599, warn only): the helper that records what workers open outside their work folder, run as SYSTEM, since only an elevated token may enable the kernel's file events. It serves the daemon of ${xml(sid)} only. Installed by the FF Factory worker installer.</Description>
  </RegistrationInfo>
  <Triggers>
    <BootTrigger>
      <Enabled>true</Enabled>
    </BootTrigger>
    <TimeTrigger>
      <StartBoundary>2026-01-01T00:00:00</StartBoundary>
      <Enabled>true</Enabled>
      <Repetition>
        <Interval>PT1H</Interval>
      </Repetition>
    </TimeTrigger>
  </Triggers>
  <Principals>
    <Principal id="Author">
      <UserId>S-1-5-18</UserId>
      <RunLevel>HighestAvailable</RunLevel>
    </Principal>
  </Principals>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <AllowHardTerminate>true</AllowHardTerminate>
    <StartWhenAvailable>true</StartWhenAvailable>
    <AllowStartOnDemand>true</AllowStartOnDemand>
    <Enabled>true</Enabled>
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>
    <RestartOnFailure>
      <Interval>PT1M</Interval>
      <Count>999</Count>
    </RestartOnFailure>
    <Priority>7</Priority>
  </Settings>
  <Actions Context="Author">
    <Exec>
      <Command>${xml(exe)}</Command>
      <Arguments>--serve ${session} ${sid}</Arguments>
    </Exec>
  </Actions>
</Task>
`;
}

/** The task's own rights (w7008 L3): SYSTEM and Administrators full, signed-in users may read it, nobody else may change or run it. */
export const READ_LOG_TASK_SDDL = 'D:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FR;;;AU)';

/** The folder's exact rights: owner Administrators, inheritance cut, SYSTEM and Administrators full, Users read and run. */
export const READ_LOG_DIR_SDDL = 'O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)';

/**
 * w7218: PowerShell defining `FfwLocked <dir>`: '' when the folder is admin-only, else why not. Admin-only: the folder's own
 * rights are protected (not inherited from ProgramData), and it and everything in it is owned by Administrators or SYSTEM,
 * is no link, and grants nobody else more than read and run (0x1200a9; generic rights count as more). Read unelevated by
 * the helper heal, and elevated at the end of the prep. `alsoOwners`: SIDs counted with those two (a test's own account).
 */
export function readLogLockPs(alsoOwners: string[] = []): string {
  for (const s of alsoOwners) if (!/^S-1-\d+(-\d+)+$/.test(s)) throw new Error(`"${s}" is not a Windows SID`);
  const ok = ['S-1-5-32-544', 'S-1-5-18', ...alsoOwners].map((s) => `'${s}'`).join(', ');
  return `function FfwLocked([string]$dir) {
  $okSids = @(${ok})
  $st = [Security.Principal.SecurityIdentifier]
  $root = [IO.DirectoryInfo]::new($dir)
  if (-not $root.Exists) { return "$dir is not there" }
  if (-not $root.GetAccessControl().AreAccessRulesProtected) { return "$dir inherits its parent's rights" }
  foreach ($i in @($root) + @($root.GetFileSystemInfos('*', [IO.SearchOption]::AllDirectories))) {
    if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { return "$($i.FullName) is a link" }
    $acl = $i.GetAccessControl()
    $o = $acl.GetOwner($st).Value
    if ($okSids -notcontains $o) { return "$($i.FullName) is owned by $o" }
    foreach ($r in $acl.GetAccessRules($true, $true, $st)) {
      $id = $r.IdentityReference.Value
      if ($r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $okSids -contains $id) { continue }
      if (([int64][int]$r.FileSystemRights -band (-bnot [int64]0x1200a9)) -ne 0) { return "$($i.FullName) lets $id do more than read and run" }
    }
  }
  return ''
}
`;
}

/** w7218: the prep's reset of what is in the folder, never of the folder itself: `icacls <dir> /reset /T` gave it its parent's rights (measured). */
export const READ_LOG_RESET_PS = "[void](& ([IO.Path]::Combine([Environment]::SystemDirectory, 'icacls.exe')) ([IO.Path]::Combine($d, '*')) /reset /T /C /Q)";

/**
 * PowerShell, run elevated, that makes the folder admin-only, or refuses. ProgramData lets any user make a folder, and its
 * maker owns it: a folder or file there that a non-administrator made (or a link) could hold a planted helper of the very
 * name the build would reuse, so anything in it not owned by Administrators or SYSTEM is refused, never trusted, followed or
 * deleted. No moment in which another user may write it (w7008 F1): a new folder is made with READ_LOG_DIR_SDDL already on
 * it; one already there is refused unless it is Administrators' or SYSTEM's and no link, then locked with READ_LOG_DIR_SDDL
 * first, so nothing more may be added, and only then is everything in it checked, and given the folder's rights (icacls
 * /reset of what is in it; w7218: never of the folder itself, which that left inheriting ProgramData's rights on
 * LothDesktop, measured). Its `tmp` folder (the build's temp files) is made inside. Run again after the build, it checks
 * what was built. Last, the folder is read back (FfwLocked) and must be admin-only. Exit 3 and an `FFW-REFUSED <why>` line
 * when refused; exit 4 and `FFW-NOTLOCKED <why>` when it is not admin-only after all that.
 */
export function readLogTaskPrepPs(dir: string): string {
  const q = dir.replace(/'/g, "''");
  // .NET only, no cmdlet: Windows PowerShell started from a pwsh 7 session inherits its PSModulePath and cannot load
  // Microsoft.PowerShell.Security or .Management (measured, w6599's Windows CI: "Set-Acl ... CouldNotAutoloadMatchingModule").
  return `$ErrorActionPreference = 'Stop'
${readLogLockPs()}$d = '${q}'
$ok = @('S-1-5-32-544', 'S-1-5-18')
$sidType = [Security.Principal.SecurityIdentifier]
# w7033 N3: every folder above it SYSTEM's, Administrators' or TrustedInstaller's and no link, so no user may rename it away
$up = [IO.DirectoryInfo]::new($d)
while ($up.Parent) {
  $up = $up.Parent
  if (-not $up.Exists) { "FFW-REFUSED $($up.FullName), above it, does not exist"; exit 3 }
  if ($up.Attributes -band [IO.FileAttributes]::ReparsePoint) { "FFW-REFUSED $($up.FullName), above it, is a link"; exit 3 }
  $o = $up.GetAccessControl([Security.AccessControl.AccessControlSections]::Owner).GetOwner($sidType).Value
  if (($ok + '${TRUSTED_INSTALLER}') -notcontains $o) { "FFW-REFUSED $($up.FullName), above it, is owned by $o, not SYSTEM, Administrators or TrustedInstaller"; exit 3 }
}
function Own([IO.FileSystemInfo]$i) {
  if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { "FFW-REFUSED $($i.FullName) is a link"; exit 3 }
  $o = $i.GetAccessControl([Security.AccessControl.AccessControlSections]::Owner).GetOwner($sidType).Value
  if ($ok -notcontains $o) { "FFW-REFUSED $($i.FullName) is owned by $o, not Administrators or SYSTEM"; exit 3 }
}
function Check([IO.FileSystemInfo]$i) {
  Own $i
  if ($i -is [IO.DirectoryInfo]) { foreach ($c in $i.GetFileSystemInfos()) { Check $c } }
}
function DirAcl { $x = [Security.AccessControl.DirectorySecurity]::new(); $x.SetSecurityDescriptorSddlForm('${READ_LOG_DIR_SDDL}'); $x }
$a = DirAcl
if ([IO.File]::Exists($d)) { "FFW-REFUSED $d is a file"; exit 3 }
$di = [IO.DirectoryInfo]::new($d)
if (-not $di.Exists) { [void][IO.Directory]::CreateDirectory($d, $a) }
$di.Refresh()
Own $di
$di.SetAccessControl($a)
Check $di
if ($di.GetFileSystemInfos().Count -gt 0) { ${READ_LOG_RESET_PS} }
$di.SetAccessControl((DirAcl))
$t = [IO.DirectoryInfo]::new([IO.Path]::Combine($d, 'tmp'))
if (-not $t.Exists) { [void][IO.Directory]::CreateDirectory($t.FullName, $a) }
$t.Refresh()
Own $t
$why = FfwLocked $d
if ($why) { "FFW-NOTLOCKED $why"; exit 4 }
"FFW-READY $d"
`;
}

/** Runs elevated: the folder, the helper built in it, the task registered and (re)started. Returns its log lines. */
export async function installReadLogTask(o: { source: string; sid: string; dir?: string; run: Run; build: (dir: string, source: string) => string | undefined; env?: Record<string, string | undefined>; buildWhy?: string[] }): Promise<string[]> {
  const dir = o.dir ?? readLogTaskDir(await machineProgramData(o.run));
  const out: string[] = [];
  const prep = async (when: string) => {
    const r = await o.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', readLogTaskPrepPs(dir)]);
    const refused = /^FFW-REFUSED (.*)$/m.exec(r.stdout)?.[1];
    if (refused) throw new Error(`the read log's folder${when}: ${refused.trim()}; refused (nothing followed, nothing deleted): an administrator looks at it`);
    const notLocked = /^FFW-NOTLOCKED (.*)$/m.exec(r.stdout)?.[1];
    if (notLocked) throw new Error(`the read log's folder${when} is not admin-only after it was locked: ${notLocked.trim()}; nothing registered, nothing deleted`);
    if (r.code !== 0 || !/^FFW-READY /m.test(r.stdout)) throw new Error(`making ${dir} admin-only${when} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  };
  // the folder's rights first, so the helper is built inside an admin-only folder
  await prep('');
  // Add-Type's own temp files go in the locked folder, not the person's %TEMP% (w7008 F2): powershell.exe takes them from TEMP,
  // in the environment the build runs with (o.env, stepEnv's, which `build` and `run` share; else this process's)
  const target: Record<string, string | undefined> = o.env ?? process.env;
  const env = { TEMP: target.TEMP, TMP: target.TMP };
  target.TEMP = target.TMP = path.join(dir, 'tmp');
  let exe: string | undefined;
  try {
    exe = o.build(dir, o.source);
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete target[k];
      else target[k] = v;
    }
  }
  if (!exe) throw new Error(`the read log's helper could not be built in ${dir}${o.buildWhy?.length ? `: ${o.buildWhy.join('; ')}` : ''}`);
  // the task's XML in the locked folder too, kept (it is what was registered), so nobody swaps it before schtasks reads it
  const file = path.join(dir, 'task.xml');
  fs.writeFileSync(file, `\ufeff${readLogTaskXml(exe, o.sid)}`, 'utf16le');
  // again: what the build made, and the XML, are Administrators' and no link, before the task names them
  await prep(' after the build');
  // w7029 I1: a hard link has its target's owner, so the owner check passes a link to a file a user can still write (made
  // in an older folder that inherited ProgramData's "Users create files"); nothing the task runs or reads may be one
  shared(dir);
  // the running server, an older helper perhaps, ends first: the daemon is back on the new one within a minute
  await o.run('schtasks.exe', ['/end', '/tn', READ_LOG_TASK]);
  const r = await o.run('schtasks.exe', ['/create', '/tn', READ_LOG_TASK, '/xml', file, '/f']);
  if (r.code !== 0) throw new Error(`registering the ${READ_LOG_TASK} task exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  const st = await o.run('schtasks.exe', ['/run', '/tn', READ_LOG_TASK]);
  if (st.code !== 0) out.push(`WARNING: the ${READ_LOG_TASK} task is registered but did not start now (${(st.stderr || st.stdout).trim().slice(-200)}); it starts at the next hour or boot.`);
  out.push(`The read log's elevated helper (w6599): the ${READ_LOG_TASK} task runs ${exe} as SYSTEM, from a folder only administrators can write, and serves this account's daemon only.`);
  return out;
}

/** Refuses the folder when any file under it has another name too (a hard link): the folder is locked by now, so no new one. */
export function shared(dir: string): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true, recursive: true })) {
    const f = path.join(e.parentPath, e.name);
    const st = fs.lstatSync(f);
    if (st.isFile() && st.nlink > 1) throw new Error(`the read log's folder after the build: ${f} has ${st.nlink} names (a hard link to a file elsewhere); refused (nothing registered, nothing deleted): an administrator looks at it`);
  }
}

/** Runs elevated, at an uninstall: the task ended and removed, its folder deleted. */
export async function removeReadLogTask(o: { dir?: string; run: Run }): Promise<string[]> {
  // the same folder the install made (w7033 N3: never one the environment names, which the delete below would then take)
  const dir = o.dir ?? readLogTaskDir(await machineProgramData(o.run));
  await o.run('schtasks.exe', ['/end', '/tn', READ_LOG_TASK]);
  const r = await o.run('schtasks.exe', ['/delete', '/tn', READ_LOG_TASK, '/f']);
  let st: fs.Stats | undefined;
  try {
    st = fs.lstatSync(dir);
  } catch {
    // gone already
  }
  if (st?.isSymbolicLink()) fs.unlinkSync(dir);
  else if (st) fs.rmSync(dir, { recursive: true, force: true });
  return [`The read log's elevated helper: the ${READ_LOG_TASK} task ${r.code === 0 ? 'removed' : 'was not there'}, and ${dir} deleted.`];
}
