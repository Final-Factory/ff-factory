/**
 * The read log's elevated helper (w6599). The warn-only read log never ran on LothDesktop or BEAST: Windows lets only an
 * elevated token enable the kernel providers it follows, and the daemon's logon task runs at LeastPrivilege (w6989, w6990,
 * 2026-11-28/29: every hourly try "EnableTraceEx2 failed: access denied (5)"). lothsahn's pick, 2026-11-29: "Run only the
 * read-log helper elevated, as its own task, from a folder only admins can write."
 *
 * So the installer's one administrator step (worker.ts elevatedSteps) does this, the same on every Windows PC:
 * - `%ProgramData%\FFFactoryReadLog`, its owner Administrators, inheritance cut, SYSTEM and Administrators full control,
 *   Users read and run only. Directly under ProgramData (owned by SYSTEM), not under a folder a user may own and so rename
 *   (`ProgramData\FinalFactory` may be one, and the worker root is the person's own): the task's program stays the one the
 *   installer put there. A reparse point in its place is refused, never followed.
 * - the helper built there (machine/winReadLog.cs, Add-Type, `bin\ffreadlog-<source hash>.exe`): a new source is a new file,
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
import { READ_LOG_SESSION, READ_LOG_TASK } from '../../machine/readLog.ts';

export type Run = (cmd: string, args: string[]) => Promise<{ code: number | null; stdout: string; stderr: string }>;

/** The admin-only folder the task's program lives in. */
export function readLogTaskDir(programData = process.env.ProgramData || 'C:\\ProgramData'): string {
  return path.win32.join(programData, 'FFFactoryReadLog');
}

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The task: SYSTEM, at boot and every hour after (IgnoreNew: one server), restarted on failure, no time limit. */
export function readLogTaskXml(exe: string, sid: string, session = READ_LOG_SESSION): string {
  if (!/^S-1-\d+(-\d+)+$/.test(sid)) throw new Error(`"${sid}" is not a Windows SID`);
  if (!/^[A-Za-z0-9._-]+$/.test(session)) throw new Error(`"${session}" is not a session name`);
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo>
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

/** The folder's exact rights: owner Administrators, inheritance cut, SYSTEM and Administrators full, Users read and run. */
export const READ_LOG_DIR_SDDL = 'O:BAG:SYD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)';

/**
 * PowerShell, run elevated, that makes the folder admin-only, or refuses. ProgramData lets any user make a folder, and its
 * maker owns it: a folder or file there that a non-administrator made (or a link) could hold a planted helper of the very
 * name the build would reuse, so anything in it not owned by Administrators or SYSTEM is refused, never trusted, followed
 * or deleted. Then the folder takes exactly READ_LOG_DIR_SDDL, and what is in it inherits that (icacls /reset). Exit 3 and an
 * `FFW-REFUSED <why>` line when refused.
 */
export function readLogTaskPrepPs(dir: string): string {
  const q = dir.replace(/'/g, "''");
  // .NET only, no cmdlet: Windows PowerShell started from a pwsh 7 session inherits its PSModulePath and cannot load
  // Microsoft.PowerShell.Security or .Management (measured, w6599's Windows CI: "Set-Acl ... CouldNotAutoloadMatchingModule").
  return `$ErrorActionPreference = 'Stop'
$d = '${q}'
$ok = @('S-1-5-32-544', 'S-1-5-18')
$sidType = [Security.Principal.SecurityIdentifier]
function Check([IO.FileSystemInfo]$i) {
  if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { "FFW-REFUSED $($i.FullName) is a link"; exit 3 }
  $o = $i.GetAccessControl([Security.AccessControl.AccessControlSections]::Owner).GetOwner($sidType).Value
  if ($ok -notcontains $o) { "FFW-REFUSED $($i.FullName) is owned by $o, not Administrators or SYSTEM"; exit 3 }
  if ($i -is [IO.DirectoryInfo]) { foreach ($c in $i.GetFileSystemInfos()) { Check $c } }
}
$di = New-Object IO.DirectoryInfo $d
if ($di.Exists -or [IO.File]::Exists($d)) {
  if (-not $di.Exists) { "FFW-REFUSED $d is a file"; exit 3 }
  Check $di
  if ($di.GetFileSystemInfos().Count -gt 0) { & icacls.exe $d /reset /T /C /Q | Out-Null }
} else { [void][IO.Directory]::CreateDirectory($d) }
$a = New-Object Security.AccessControl.DirectorySecurity
$a.SetSecurityDescriptorSddlForm('${READ_LOG_DIR_SDDL}')
$di = New-Object IO.DirectoryInfo $d
$di.SetAccessControl($a)
"FFW-READY $d"
`;
}

/** Runs elevated: the folder, the helper built in it, the task registered and (re)started. Returns its log lines. */
export async function installReadLogTask(o: { source: string; sid: string; dir?: string; run: Run; build: (dir: string, source: string) => string | undefined; tmp: string }): Promise<string[]> {
  const dir = o.dir ?? readLogTaskDir();
  const out: string[] = [];
  // the folder's rights first, so the helper is built inside an admin-only folder
  const prep = await o.run('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', readLogTaskPrepPs(dir)]);
  const refused = /^FFW-REFUSED (.*)$/m.exec(prep.stdout)?.[1];
  if (refused) throw new Error(`the read log's folder: ${refused.trim()}; refused (nothing followed, nothing deleted): an administrator looks at it`);
  if (prep.code !== 0 || !/^FFW-READY /m.test(prep.stdout)) throw new Error(`making ${dir} admin-only exited ${prep.code}: ${(prep.stderr || prep.stdout).trim().slice(-300)}`);
  const exe = o.build(dir, o.source);
  if (!exe) throw new Error(`the read log's helper could not be built in ${dir}`);
  const file = path.join(o.tmp, `ff-readlog-task-${process.pid}.xml`);
  fs.writeFileSync(file, `\ufeff${readLogTaskXml(exe, o.sid)}`, 'utf16le');
  try {
    // the running server, an older helper perhaps, ends first: the daemon is back on the new one within a minute
    await o.run('schtasks.exe', ['/end', '/tn', READ_LOG_TASK]);
    const r = await o.run('schtasks.exe', ['/create', '/tn', READ_LOG_TASK, '/xml', file, '/f']);
    if (r.code !== 0) throw new Error(`registering the ${READ_LOG_TASK} task exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-300)}`);
    const s = await o.run('schtasks.exe', ['/run', '/tn', READ_LOG_TASK]);
    if (s.code !== 0) out.push(`WARNING: the ${READ_LOG_TASK} task is registered but did not start now (${(s.stderr || s.stdout).trim().slice(-200)}); it starts at the next hour or boot.`);
  } finally {
    fs.rmSync(file, { force: true });
  }
  out.push(`The read log's elevated helper (w6599): the ${READ_LOG_TASK} task runs ${exe} as SYSTEM, from a folder only administrators can write, and serves this account's daemon only.`);
  return out;
}

/** Runs elevated, at an uninstall: the task ended and removed, its folder deleted. */
export async function removeReadLogTask(o: { dir?: string; run: Run }): Promise<string[]> {
  const dir = o.dir ?? readLogTaskDir();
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
