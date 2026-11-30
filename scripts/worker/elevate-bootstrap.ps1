# w7036: the start of the installer's elevated half on Windows (scripts/worker/elevatedRoute.ts). It is NOT run from this
# file: the caller compresses its text, with the values below written in as literals, into a short stub on the elevated
# command line (powershell.exe -EncodedCommand), which no process of the account can change once the UAC prompt has
# started it. The stub inflates it and dot-sources it; it ends by setting $ffwExit, which the stub exits with.
#
# Elevated, it uses <Program Files>\ffw-elevated, a folder no account but an administrator can create or change (Program
# Files lets Users create nothing), made or checked here: owned by Administrators, rights not inherited, only
# Administrators and SYSTEM may write, not a link. In it each launch makes its own folder <Tag> (Administrators and SYSTEM
# only; refused if it was there before), copies node.exe and the scripts the steps run into it, checks each copy's
# SHA-256 against the one written in below, and runs the copies there with an environment built from an allowlist (the
# machine's own variables from HKLM, the folders from Windows APIs, TEMP and TMP inside the folder; nothing of the
# account's HKCU\Environment). The log is <Tag>\elevated.log, the one file the account may read; the caller reads it back.
#
# Under FFW_ELEVATED_ROUTE=warn (a recovery; enforce is the default since w7049): when the folder cannot be made or checked, it runs the route before w7036 (node and
# worker.ts from the checkout, with the environment it was started with, as Start-Process gave it then) with a WARNING
# in its log; a copy whose hash differs runs with a WARNING. $Enforce ($true unless FFW_ELEVATED_ROUTE=warn or old; the default since w7049) refuses
# both instead ($ffwExit 86). It uses .NET only, no cmdlet: a cmdlet loads its module from the module path, which the
# account's own environment can point elsewhere.
#
# Values the caller writes in (elevatedRoute.ts bootstrapText): $Tag, $Dir, $UserSid, $Files (relative name, source, SHA-256),
# $StepsSrc, $StepsSha, $NodeArgs (the copy's node arguments after the script), $NodeFlags, $Enforce, $OldNode, $OldArgs.
# FFW-VALUES
$ErrorActionPreference = 'Stop'
$sys = [Environment]::SystemDirectory
$win = [Environment]::GetFolderPath('Windows')
$pf = [Environment]::GetFolderPath('ProgramFiles')
$env:PSModulePath = "$pf\WindowsPowerShell\Modules;$sys\WindowsPowerShell\v1.0\Modules"
$SidA = 'S-1-5-32-544'
$SidS = 'S-1-5-18'
$ffwExit = 1

# The child's environment (w7048 finding 2): the machine's own variables (HKLM, which only an administrator can change),
# minus any that load code or name a folder, then the folders from Windows APIs. A value still holding a %VAR% is left
# out: expanding it would read this process's environment, which UAC built from the account's HKCU\Environment.
function New-CleanEnv([string]$tmp) {
  $e = @{}
  $m = [Environment]::GetEnvironmentVariables('Machine')
  foreach ($k in @($m.Keys)) {
    $v = [string]$m[$k]
    if ($v.Contains('%') -or $k -match '^(PATH|PSModulePath|TEMP|TMP|ProgramData|ALLUSERSPROFILE|USERPROFILE|APPDATA|LOCALAPPDATA|HOMEDRIVE|HOMEPATH)$' -or $k -match '^(NODE_|NPM_|OPENSSL_|SSL_|COR_|CORECLR_|COMPLUS_|DOTNET_|APPDOMAIN_MANAGER_|PSExecutionPolicy)') { continue }
    $e[$k] = $v
  }
  $e['SystemRoot'] = $win
  $e['windir'] = $win
  $e['SystemDrive'] = $win.Substring(0, 2)
  $e['ComSpec'] = "$sys\cmd.exe"
  $e['PATH'] = "$sys;$win;$sys\Wbem;$sys\WindowsPowerShell\v1.0"
  $e['PATHEXT'] = '.COM;.EXE;.BAT;.CMD'
  $e['PSModulePath'] = $env:PSModulePath
  $pd = [Environment]::GetFolderPath('CommonApplicationData')
  $e['ProgramData'] = $pd
  $e['ALLUSERSPROFILE'] = $pd
  $e['ProgramFiles'] = $pf
  $e['ProgramW6432'] = $pf
  $e['ProgramFiles(x86)'] = [Environment]::GetFolderPath('ProgramFilesX86')
  $e['CommonProgramFiles'] = [Environment]::GetFolderPath('CommonProgramFiles')
  $e['CommonProgramFiles(x86)'] = [Environment]::GetFolderPath('CommonProgramFilesX86')
  $e['USERPROFILE'] = [Environment]::GetFolderPath('UserProfile')
  $e['COMPUTERNAME'] = [Environment]::MachineName
  $e['USERNAME'] = [Environment]::UserName
  $e['NUMBER_OF_PROCESSORS'] = [string][Environment]::ProcessorCount
  $e['TEMP'] = $tmp
  $e['TMP'] = $tmp
  return $e
}

# $clean: the allowlisted environment above, and the working folder $cwd. Not clean: the route before w7036, as
# Start-Process started it (this process's environment and working folder).
function Start-Child([string]$exe, [string]$argLine, [bool]$clean, [string]$tmp, [string]$cwd) {
  $si = [Diagnostics.ProcessStartInfo]::new($exe, $argLine)
  $si.UseShellExecute = $false
  $si.CreateNoWindow = $true
  if ($clean) {
    $si.EnvironmentVariables.Clear()
    $ce = New-CleanEnv $tmp
    foreach ($k in $ce.Keys) { $si.EnvironmentVariables[$k] = $ce[$k] }
    $si.WorkingDirectory = $cwd
  }
  $p = [Diagnostics.Process]::Start($si)
  $p.WaitForExit()
  return $p.ExitCode
}

function Get-Sha([string]$file) {
  $h = [Security.Cryptography.SHA256]::Create()
  $s = [IO.File]::OpenRead($file)
  try { return ([BitConverter]::ToString($h.ComputeHash($s)) -replace '-', '').ToLowerInvariant() } finally { $s.Dispose(); $h.Dispose() }
}

function Test-Link([string]$p) { return ([IO.File]::GetAttributes($p) -band [IO.FileAttributes]::ReparsePoint) -ne 0 }

# Owned by Administrators, rights not inherited, no allow rule that lets anyone but Administrators or SYSTEM write
# (generic rights included), not a link.
function Assert-Protected([string]$dir) {
  if (Test-Link $dir) { throw "$dir is a link" }
  $acl = [IO.Directory]::GetAccessControl($dir)
  $owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
  if ($owner -ne $SidA) { throw "$dir is owned by $owner, not Administrators" }
  if (-not $acl.AreAccessRulesProtected) { throw "$dir inherits rights" }
  $write = [int64]([Security.AccessControl.FileSystemRights]'WriteData,AppendData,WriteExtendedAttributes,WriteAttributes,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership') -bor 0x40000000 -bor 0x10000000
  foreach ($r in $acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier])) {
    $id = $r.IdentityReference.Value
    if ($r.AccessControlType -eq 'Allow' -and $id -ne $SidA -and $id -ne $SidS -and ([int64][int]$r.FileSystemRights -band $write) -ne 0) { throw "$dir lets $id write" }
  }
  if (Test-Link $dir) { throw "$dir is a link" }
}

function New-AdminSecurity {
  $sec = [Security.AccessControl.DirectorySecurity]::new()
  $A = [Security.Principal.SecurityIdentifier]::new($SidA)
  $sec.SetOwner($A)
  $sec.SetAccessRuleProtection($true, $false)
  $inh = [Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
  $np = [Security.AccessControl.PropagationFlags]::None
  $sec.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($A, 'FullControl', $inh, $np, 'Allow'))
  $sec.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($SidS), 'FullControl', $inh, $np, 'Allow'))
  return $sec
}
function Add-Log([string]$line) {
  # The bootstrap's own lines in the protected log (w7058 finding C): a warning or a fallback reason must not reach the log
  # only through the code it warns about. Its failure is said on stderr, never hidden.
  [Console]::Error.WriteLine($line)
  if (-not $D) { return }
  try { [IO.File]::AppendAllText([IO.Path]::Combine($D, 'elevated.log'), "$line`r`n") } catch { [Console]::Error.WriteLine("the protected log took no line: $($_.Exception.Message)") }
}
# FFW-MAIN

$warn = @()
$D = ''
$P = [IO.Path]::Combine($pf, 'ffw-elevated')
$code = $null
try {
  $D0 = [IO.Path]::Combine($P, $Tag)
  if ($D0 -ne $Dir) { throw "the protected folder would be $D0, not the $Dir the installer named" }
  if (-not [IO.Directory]::Exists($P)) { [void][IO.Directory]::CreateDirectory($P, (New-AdminSecurity)) }
  Assert-Protected $P
  if ([IO.Directory]::Exists($D0) -or [IO.File]::Exists($D0)) { throw "$D0 was there before this launch made it" }
  [void][IO.Directory]::CreateDirectory($D0, (New-AdminSecurity))
  $D = $D0
  Assert-Protected $D
  # The log: the one file the account may read (w7048 finding 4); node appends to it and keeps its rights.
  $log = [IO.Path]::Combine($D, 'elevated.log')
  # Its rules are all explicit: a security descriptor given at creation is not merged with the folder's inherited rules.
  $fs = [Security.AccessControl.FileSecurity]::new()
  $fs.SetAccessRuleProtection($true, $false)
  $fs.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($SidA), 'FullControl', 'Allow'))
  $fs.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($SidS), 'FullControl', 'Allow'))
  $fs.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($UserSid), 'Read', 'Allow'))
  [IO.File]::Create($log, 1, [IO.FileOptions]::None, $fs).Dispose()
  $tmp = [IO.Path]::Combine($D, 'tmp')
  [void][IO.Directory]::CreateDirectory($tmp)
  foreach ($f in @($Files) + ,@('steps.json', $StepsSrc, $StepsSha)) {
    if (Test-Link $f[1]) { throw "$($f[1]) is a link" }
    $dst = [IO.Path]::Combine($D, $f[0])
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dst))
    [IO.File]::Copy($f[1], $dst, $false)
    $got = Get-Sha $dst
    if ($got -ne $f[2]) {
      $why = "the copy of $($f[1]) has SHA-256 $got, not the $($f[2]) the installer read (it changed after that read)"
      if ($Enforce) { throw $why }
      $w = "WARNING: protected elevated launch (w7036, warn only): $why; it runs anyway"
      Add-Log $w
      $warn += $w
    }
  }
  [IO.File]::WriteAllText([IO.Path]::Combine($D, 'package.json'), '{"type":"module"}')
  $wa = ''
  foreach ($w in $warn) { $wa += ' --warning "' + ($w -replace '"', "'") + '"' }
  $code = Start-Child ([IO.Path]::Combine($D, 'node.exe')) ("$NodeFlags `"$D\scripts\worker\elevatedRun.ts`" --steps `"$D\steps.json`" --sha256 $StepsSha --log `"$log`" $NodeArgs" + $wa) $true $tmp $D
} catch {
  $why = "$($_.Exception.Message)" -replace '"', "'"
  if ($Enforce -or -not $OldNode) {
    Add-Log "FAILED: protected elevated launch (w7036): $why"
    $code = 86  # REFUSED_EXIT in elevatedRoute.ts
  } else {
    # Warn only: the route before w7036. The reason goes to the protected log first (when the folder was made), then to
    # the checkout's code, whose own log the account can change.
    $w = "WARNING: protected elevated launch (w7036, warn only): $why; ran the steps from the checkout instead"
    Add-Log $w
    $code = Start-Child $OldNode ("$OldArgs --warning `"$w`"") $false '' ''
  }
} finally {
  # Everything but the log goes, refused or not; this launch's folders more than a day old go whole. Only inside $P,
  # which no account but an administrator can change (w7048 finding 5).
  try {
    if ($D -and [IO.Directory]::Exists($D)) {
      # Each entry on its own, so one that fails leaves the rest to go. node.exe can still be held for a moment after its
      # process exits (its image, or a scanner opening the new file): CI saw every copy left when the first delete threw
      # (w7024, run 46315317038). Tried again for up to 5 s, then left for the day-old sweep.
      foreach ($e in [IO.Directory]::GetFileSystemEntries($D)) {
        if ([IO.Path]::GetFileName($e) -eq 'elevated.log') { continue }
        for ($try = 0; $try -lt 20; $try++) {
          try {
            if ([IO.Directory]::Exists($e)) { [IO.Directory]::Delete($e, $true) } elseif ([IO.File]::Exists($e)) { [IO.File]::Delete($e) }
            break
          } catch [IO.IOException], [UnauthorizedAccessException] {
            Start-Sleep -Milliseconds 250
          }
        }
      }
    }
    if ([IO.Directory]::Exists($P)) {
      Assert-Protected $P
      foreach ($old in [IO.Directory]::GetDirectories($P)) {
        if ($old -eq $D -or [IO.Directory]::GetLastWriteTimeUtc($old) -gt [DateTime]::UtcNow.AddDays(-1)) { continue }
        [IO.Directory]::Delete($old, $true)
      }
    }
  } catch {}
}
$ffwExit = $code
