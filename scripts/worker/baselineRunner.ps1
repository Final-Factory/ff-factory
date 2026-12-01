# FF Factory's baseline runner on Windows (w7248; scripts/worker/baselineRunner.ts, docs/worker-install.md "The baseline
# runner"). lothsahn: "Build a small root/SYSTEM baseline runner on every OS, installed once, that fetches ff-factory main
# itself and takes no input from workers." The installer's elevated step puts it in <ProgramData>\FFFactoryBaseline (the
# machine's ProgramData, admin-only, made like the read log's folder, w6599) as runner-<first 12 of its SHA-256>.ps1, and the
# SYSTEM task FFFactoryBaseline runs it at boot and every hour; signed-in users may read that task, not run or change it.
#
# It reads nothing a worker can write: its own folder (checked on every run), runner.conf there (the machine's name and the
# local mode, written by the elevated step) and what it fetches from GitHub over https: main's commit, that commit's
# deploy/baseline-runner.conf (the mode per machine) and that commit's code, checked to be that commit's archive.
#
# Modes: off, warn, enforce; it acts on the lower of runner.conf's and the repo's. WARN (w7248): it fetches and checks the
# code and writes what it WOULD run as SYSTEM, nothing more. ENFORCE (w7327, Windows only): after the code is checked and
# extracted it also runs that commit's own scripts/worker/baselineEnforce.ts as SYSTEM, with the node that commit's
# server/agentNodePin.ts pins (a zip from nodejs.org checked against the pin's SHA-256, node.exe against its own, cached in
# <folder>/node/<version>), in a clean environment. That script makes only the read log task's refresh and this runner's own (a newer
# one, once it parses); it prints one FFW-ENFORCE line, which this runner puts in `status` (enforce=, made=, skipped=,
# failed=, node=). A run whose refresh re-registers this very task may end before it writes status; the next hour's runner
# writes it. Recovery with nobody at the machine: a commit to main setting the machine, or the default, to off or warn.
#
# Its arguments come only from the task, which only administrators may change: none, or for tests -Dir and -TestBase.
param([string]$Dir = '', [string]$TestBase = '')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2

$Repo = 'Final-Factory/ff-factory'
$MaxTar = 314572800
$MaxNodeZip = 67108864
$MaxNodeExe = 268435456
$LogLines = 400
$Sys = [Environment]::SystemDirectory

function Now { [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ') }

# The machine's ProgramData from HKLM (never the environment's), as the read log's helper finds it (READ_LOG_RESOLVE_PS).
if (-not $Dir) {
  $k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList')
  $raw = [string]$k.GetValue('ProgramData', $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  $drive = [IO.Path]::GetPathRoot($Sys).TrimEnd('\')
  $pd = $raw -ireplace '%SystemDrive%', $drive
  if (-not $raw -or $pd.Contains('%') -or -not [IO.Path]::IsPathRooted($pd)) { [Console]::Error.WriteLine("ffw-baseline: HKLM's ProgramData is '$raw', not a plain path"); exit 1 }
  $Dir = [IO.Path]::Combine($pd, 'FFFactoryBaseline')
}

if ($TestBase) {
  if ($TestBase -notmatch '^http://(127\.0\.0\.1|localhost):\d+$') { [Console]::Error.WriteLine('ffw-baseline: -TestBase is for a local test server only'); exit 2 }
  $Api = "$TestBase/api"; $Raw = "$TestBase/raw"; $Codeload = "$TestBase/codeload"
} else {
  $Api = 'https://api.github.com'; $Raw = 'https://raw.githubusercontent.com'; $Codeload = 'https://codeload.github.com'
}

function Die([string]$why) { [Console]::Error.WriteLine("ffw-baseline: $why"); exit 1 }

# The folder only administrators (and SYSTEM) write: owned by them, no link, its rights its own (not inherited), and nobody
# else granted more than read and run. The account running this counts with them (SYSTEM when installed; a test's own).
$st = [Security.Principal.SecurityIdentifier]
$okSids = @('S-1-5-32-544', 'S-1-5-18', [Security.Principal.WindowsIdentity]::GetCurrent().User.Value)
function Locked([IO.FileSystemInfo]$i, [bool]$own) {
  if (-not $i.Exists) { return "$($i.FullName) is not there" }
  if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { return "$($i.FullName) is a link" }
  $acl = $i.GetAccessControl()
  if ($own -and -not $acl.AreAccessRulesProtected) { return "$($i.FullName) inherits its parent's rights" }
  $o = $acl.GetOwner($st).Value
  if ($okSids -notcontains $o) { return "$($i.FullName) is owned by $o" }
  foreach ($r in $acl.GetAccessRules($true, $true, $st)) {
    $id = $r.IdentityReference.Value
    if ($r.AccessControlType -ne [Security.AccessControl.AccessControlType]::Allow -or $okSids -contains $id) { continue }
    if (([int64][int]$r.FileSystemRights -band (-bnot [int64]0x1200a9)) -ne 0) { return "$($i.FullName) lets $id do more than read and run" }
  }
  return ''
}
$why = Locked ([IO.DirectoryInfo]::new($Dir)) $true
if ($why) { Die "$why`: nothing run" }

# this file is the runner the elevated step put here: in that folder, admin-only, its name carrying its own hash
$self = [IO.FileInfo]::new($PSCommandPath)
if ($self.Name -notmatch '^runner-([0-9a-f]{12})\.ps1$') { Die "$($self.FullName) is not a runner-<hash>.ps1" }
$want = $Matches[1]
if (-not [string]::Equals($self.Directory.FullName.TrimEnd('\'), ([IO.DirectoryInfo]::new($Dir)).FullName.TrimEnd('\'), [StringComparison]::OrdinalIgnoreCase)) { Die "$($self.FullName) is not in $Dir" }
$why = Locked $self $false
if ($why) { Die $why }
function Sha256Hex([byte[]]$b) { $h = [Security.Cryptography.SHA256]::Create(); try { -join ($h.ComputeHash($b) | ForEach-Object { $_.ToString('x2') }) } finally { $h.Dispose() } }
$got = Sha256Hex ([IO.File]::ReadAllBytes($self.FullName))
if (-not $got.StartsWith($want)) { Die "$($self.FullName) has changed since it was installed (its SHA-256 starts $($got.Substring(0, 12))): nothing run" }
foreach ($f in 'runner.conf', 'runner.log', 'status') {
  $fi = [IO.FileInfo]::new([IO.Path]::Combine($Dir, $f))
  if ($fi.Exists) { $why = Locked $fi $false; if ($why) { Die "$why`: nothing run" } }
}

function Conf([string]$key) {
  $p = [IO.Path]::Combine($Dir, 'runner.conf')
  if (-not [IO.File]::Exists($p)) { return '' }
  foreach ($l in [IO.File]::ReadAllLines($p)) { if ($l.StartsWith("$key=")) { return $l.Substring($key.Length + 1).Trim() } }
  return ''
}
$Machine = Conf 'machine'
$Local = Conf 'mode'
if ($Machine -notmatch '^[a-z0-9][a-z0-9-]{0,62}$') { Die 'runner.conf names no machine (machine=<name>): nothing run' }
if (@('off', 'warn', 'enforce') -notcontains $Local) { $Local = 'off' }
function Rank([string]$m) { switch ($m) { 'warn' { 1 } 'enforce' { 2 } default { 0 } } }
function Lower([string]$a, [string]$b) { if ((Rank $a) -le (Rank $b)) { $a } else { $b } }

$At = Now
$Sha = ''
$RepoMode = ''
$Result = ''
$Would = ''
$Enforce = ''; $Made = ''; $Skipped = ''; $Failed = ''; $NodeVer = ''
# w7374: the log is best-effort. Users may read runner.log, so any of them may hold it open with no sharing; a write that
# throws must not stop Status or enforce. Three tries a moment apart, then the line is dropped (status still says the result).
function Log([string]$line) {
  $p = [IO.Path]::Combine($Dir, 'runner.log')
  for ($i = 0; $i -lt 3; $i++) {
    try { [IO.File]::AppendAllText($p, "$(Now) $line`r`n"); return } catch { Start-Sleep -Milliseconds 200 }
  }
}
function Status([string]$eff) {
  $text = "at=$At`nos=windows`nmachine=$Machine`nsha=$Sha`nlocal=$Local`nrepo=$RepoMode`neffective=$eff`nresult=$Result`nwould=$Would`n"
  if ($Enforce) { $text += "enforce=$Enforce`nmade=$Made`nskipped=$Skipped`nfailed=$Failed`nnode=$NodeVer`n" }
  $t = [IO.Path]::Combine($Dir, '.status.new')
  [IO.File]::WriteAllText($t, $text)
  [IO.File]::Copy($t, [IO.Path]::Combine($Dir, 'status'), $true)
  [IO.File]::Delete($t)
  $lp = [IO.Path]::Combine($Dir, 'runner.log')
  # w7374: trimming the log is best-effort too (a held runner.log is trimmed on a later run)
  try {
    if ([IO.File]::Exists($lp)) {
      $lines = [IO.File]::ReadAllLines($lp)
      if ($lines.Count -gt $LogLines * 2) { [IO.File]::WriteAllLines($lp, $lines[($lines.Count - $LogLines)..($lines.Count - 1)]) }
    }
  } catch { }
}
function Fail([string]$why) {
  $script:Result = "failed: $why"
  Log "FAILED: $why"
  Status 'off'
  [Console]::Error.WriteLine("ffw-baseline: $why")
  exit 1
}

# One GET: https only (a test server's http only with -TestBase), no redirect followed, at most $max bytes. Returns the status
# code; the body goes to $out (a file) or comes back in $script:Body.
try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 -bor [Net.SecurityProtocolType]'Tls13' } catch { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 }
$script:Body = ''
function Fetch([string]$url, [string]$accept, [string]$out, [int64]$max, [int]$timeoutSec) {
  if (-not $TestBase -and -not $url.StartsWith('https://')) { throw "not https: $url" }
  $req = [Net.HttpWebRequest]::Create($url)
  $req.AllowAutoRedirect = $false
  $req.Timeout = $timeoutSec * 1000
  $req.ReadWriteTimeout = $timeoutSec * 1000
  $req.UserAgent = 'ffw-baseline-runner'
  if ($accept) { $req.Accept = $accept }
  try { $resp = $req.GetResponse() } catch [Net.WebException] {
    if ($_.Exception.Response) { $c = [int]$_.Exception.Response.StatusCode; $_.Exception.Response.Close(); return $c }
    throw
  }
  try {
    $code = [int]$resp.StatusCode
    if ($code -ne 200) { return $code }
    $in = $resp.GetResponseStream()
    $ms = if ($out) { [IO.File]::Create($out) } else { [IO.MemoryStream]::new() }
    try {
      $buf = [byte[]]::new(65536); $n = [int64]0
      while (($r = $in.Read($buf, 0, $buf.Length)) -gt 0) { $n += $r; if ($n -gt $max) { throw "$url is over $max bytes" }; $ms.Write($buf, 0, $r) }
      if (-not $out) { $script:Body = [Text.Encoding]::UTF8.GetString($ms.ToArray()) }
    } finally { $ms.Dispose() }
    return 200
  } finally { $resp.Close() }
}

$prev = ''
$sp = [IO.Path]::Combine($Dir, 'status')
if ([IO.File]::Exists($sp)) { foreach ($l in [IO.File]::ReadAllLines($sp)) { if ($l -match '^sha=([0-9a-f]{40})$') { $prev = $Matches[1] } } }

if ($Local -eq 'off') {
  $Result = 'off at this machine (runner.conf mode=off): nothing fetched'
  Log $Result; Status 'off'; exit 0
}

# 1. main's commit: 40 hex, nothing else
try { $c = Fetch "$Api/repos/$Repo/commits/main" 'application/vnd.github.sha' '' 4096 60 } catch { Fail "could not read main's commit from $Api`: $($_.Exception.Message)" }
if ($c -ne 200) { Fail "main's commit: $Api answered HTTP $c" }
if ($script:Body.Trim() -notmatch '^[0-9a-f]{40}$') { Fail "main's commit as GitHub gave it is not a 40-character hex sha" }
$Sha = $script:Body.Trim()

# 2. that commit's modes: `default <mode>` and `machine <name> <mode>` lines; no file is off
try { $c = Fetch "$Raw/$Repo/$Sha/deploy/baseline-runner.conf" '' '' 65536 60 } catch { Fail "could not read deploy/baseline-runner.conf at $Sha`: $($_.Exception.Message)" }
if ($c -eq 404) { $RepoMode = 'off' }
elseif ($c -eq 200) {
  $d = ''; $m = ''; $a = ''
  foreach ($l in ($script:Body -split "`r?`n")) {
    if ($l -match '^default\s+([a-z]+)\s*$') { $d = $Matches[1] }
    if ($l -match '^all\s+([a-z]+)\s*$') { $a = $Matches[1] }
    if ($l -match "^machine\s+$([regex]::Escape($Machine))\s+([a-z]+)\s*$") { $m = $Matches[1] }
  }
  $RepoMode = if ($m) { $m } elseif ($d) { $d } else { 'off' }
  if (@('off', 'warn', 'enforce') -notcontains $RepoMode) { $RepoMode = 'off' }
  # `all <mode>` caps every machine whatever its name (w7327): `all off` stops it whatever its name
  if ($a) {
    if (@('off', 'warn', 'enforce') -notcontains $a) { $a = 'off' }
    $RepoMode = Lower $RepoMode $a
  }
} else { Fail "deploy/baseline-runner.conf at $Sha answered HTTP $c" }

$Eff = Lower $Local $RepoMode
if ($Eff -eq 'off') {
  $Result = "off (this machine: $Local, ff-factory $Sha`: $RepoMode): nothing fetched"
  Log $Result; Status 'off'; exit 0
}

# 3. that commit's code, once per commit: GitHub's archive of exactly that sha, checked by the commit id git archive writes
#    into its pax header, extracted by System32's tar.exe into the admin-only folder (whose rights its files inherit)
$codeDir = [IO.Path]::Combine($Dir, 'code')
if (-not [IO.Directory]::Exists($codeDir)) { [void][IO.Directory]::CreateDirectory($codeDir) }
$why = Locked ([IO.DirectoryInfo]::new($codeDir)) $false
if ($why) { Fail $why }
$Code = [IO.Path]::Combine($codeDir, $Sha)
if (-not [IO.File]::Exists([IO.Path]::Combine($Code, 'scripts\worker\elevatedRun.ts'))) {
  $tf = [IO.Path]::Combine($Dir, '.download.tar.gz')
  $x = [IO.Path]::Combine($codeDir, ".x.$PID")
  try {
    try { $c = Fetch "$Codeload/$Repo/tar.gz/$Sha" '' $tf $MaxTar 600 } catch { Fail "could not download ff-factory $Sha`: $($_.Exception.Message)" }
    if ($c -ne 200) { Fail "could not download ff-factory $Sha`: HTTP $c" }
    $fs = [IO.File]::OpenRead($tf)
    try {
      $gz = [IO.Compression.GZipStream]::new($fs, [IO.Compression.CompressionMode]::Decompress)
      $head = [byte[]]::new(2048); $n = 0
      while ($n -lt $head.Length -and ($r = $gz.Read($head, $n, $head.Length - $n)) -gt 0) { $n += $r }
      $gz.Dispose()
    } finally { $fs.Dispose() }
    if (-not [Text.Encoding]::ASCII.GetString($head, 0, $n).Contains("comment=$Sha")) { Fail "the archive downloaded is not ff-factory $Sha (its pax header names another commit)" }
    if ([IO.Directory]::Exists($x)) { [IO.Directory]::Delete($x, $true) }
    [void][IO.Directory]::CreateDirectory($x)
    # the archive's links are left out (w7327, review w7275 N5): listed first, each excluded by its own name; the walk
    # below removes any that still comes through. The type is the long list's first character and the name the plain
    # list's line at the same place (review w7330: no reading of dates, which a locale may print otherwise)
    $tar = [IO.Path]::Combine($Sys, 'tar.exe')
    # w7327: tar.exe's stderr, as a native command's under Windows PowerShell 5.1, is an error record that Stop turns into a throw
    # before $LASTEXITCODE is read: each call runs with Continue, so the Fail lines below say it
    $long = @(& { $ErrorActionPreference = 'Continue'; & $tar -tvzf $tf 2>$null })
    if ($LASTEXITCODE -ne 0) { Fail "could not list ff-factory $Sha's archive" }
    $names = @(& { $ErrorActionPreference = 'Continue'; & $tar -tzf $tf 2>$null })
    if ($LASTEXITCODE -ne 0) { Fail "could not list ff-factory $Sha's archive" }
    if ($long.Count -ne $names.Count) { Fail "ff-factory $Sha's archive lists $($long.Count) entries long and $($names.Count) plain" }
    $skip = @()
    for ($i = 0; $i -lt $long.Count; $i++) {
      if ($long[$i] -notmatch '^[lh]') { continue }
      $skip += '--exclude'
      $skip += ($names[$i] -replace '([\\*?\[])', '\$1')
    }
    $out = & { $ErrorActionPreference = 'Continue'; & $tar -xzf $tf -C $x --strip-components=1 @skip 2>&1 }
    if ($LASTEXITCODE -ne 0) { Fail "could not extract ff-factory $Sha`: $((($out | Out-String).Trim() -replace '\s+', ' ').Substring(0, [Math]::Min(300, (($out | Out-String).Trim() -replace '\s+', ' ').Length)))" }
    # no link is kept (w7327, review w7275 N5): a symbolic link or junction could point an elevated run at a file another
    # account writes; the code needs none (AGENTS.md is the repo's one). Each is removed as itself, never followed.
    $dirs = [Collections.Generic.Stack[IO.DirectoryInfo]]::new()
    $dirs.Push([IO.DirectoryInfo]::new($x))
    while ($dirs.Count) {
      foreach ($i in $dirs.Pop().GetFileSystemInfos()) {
        if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { $i.Delete() }
        elseif ($i -is [IO.DirectoryInfo]) { $dirs.Push($i) }
      }
    }
    if (-not [IO.File]::Exists([IO.Path]::Combine($x, 'scripts\worker\elevatedRun.ts'))) { Fail "ff-factory $Sha has no scripts\worker\elevatedRun.ts" }
    if ([IO.Directory]::Exists($Code)) { [IO.Directory]::Delete($Code, $true) }
    [IO.Directory]::Move($x, $Code)
    Log "fetched ff-factory $Sha into $Code"
  } finally {
    if ([IO.File]::Exists($tf)) { [IO.File]::Delete($tf) }
    if ([IO.Directory]::Exists($x)) { [IO.Directory]::Delete($x, $true) }
  }
}
# only this commit's code and the one before it are kept
foreach ($d in [IO.DirectoryInfo]::new($codeDir).GetDirectories()) {
  if ($d.Name -ne $Sha -and $d.Name -ne $prev) {
    if ($d.Attributes -band [IO.FileAttributes]::ReparsePoint) { $d.Delete() } else { $d.Delete($true) }
  }
}

# 4. enforce (w7327), Windows only, only under effective enforce and only after the code above is checked and extracted. The
#    node is the one that commit's server\agentNodePin.ts pins: read here with anchored regexes (baselineRunner.ts NODE_PIN_RE
#    holds the same ones, and a test runs them over the real file), never run from a path a worker names. Any failure throws
#    to the one catch below: the status says it, nothing else is touched.
$PinRe = @{
  version = '^\s*version:\s*''(v[0-9]+\.[0-9]+\.[0-9]+)'',\s*$'
  zip = '^\s*zip:\s*''(node-v[0-9]+\.[0-9]+\.[0-9]+-win-x64\.zip)'',\s*$'
  sha256 = '^\s*sha256:\s*''([0-9a-f]{64})'',\s*$'
  exeSha256 = '^\s*exeSha256:\s*''([0-9a-f]{64})'',\s*$'
}
function PinValue([string]$text, [string]$key) {
  $m = [regex]::Matches($text, $PinRe[$key], [Text.RegularExpressions.RegexOptions]::Multiline)
  if ($m.Count -ne 1) { throw "server\agentNodePin.ts has $($m.Count) '$key' lines, not one" }
  return $m[0].Groups[1].Value
}
function FileSha256([string]$p) {
  $s = [IO.File]::OpenRead($p)
  try { $h = [Security.Cryptography.SHA256]::Create(); try { return -join ($h.ComputeHash($s) | ForEach-Object { $_.ToString('x2') }) } finally { $h.Dispose() } } finally { $s.Dispose() }
}
function DeleteTree([string]$p) {
  $i = [IO.DirectoryInfo]::new($p)
  if ($i.Attributes -band [IO.FileAttributes]::ReparsePoint) { $i.Delete() } else { $i.Delete($true) }
}

# <folder>\node\<version>\node.exe, used when its SHA-256 is the pin's exeSha256, else fetched: the pinned zip (at most
# $MaxNodeZip bytes, its SHA-256 checked), only its node.exe read out of it by that one entry name (never a path the zip
# gives) into a stage inside the folder, checked again, then moved in. The newest other version is kept, the rest deleted.
function EnsureNode([string]$ver, [string]$zip, [string]$zipSha, [string]$exeSha) {
  $nodeRoot = [IO.Path]::Combine($Dir, 'node')
  if (-not [IO.Directory]::Exists($nodeRoot)) { [void][IO.Directory]::CreateDirectory($nodeRoot) }
  $why = Locked ([IO.DirectoryInfo]::new($nodeRoot)) $false
  if ($why) { throw $why }
  $verDir = [IO.Path]::Combine($nodeRoot, $ver)
  $exe = [IO.Path]::Combine($verDir, 'node.exe')
  if ([IO.Directory]::Exists($verDir)) {
    if ([IO.File]::Exists($exe) -and -not (Locked ([IO.FileInfo]::new($exe)) $false) -and (FileSha256 $exe) -eq $exeSha) { return $exe }
    DeleteTree $verDir
  }
  $zp = [IO.Path]::Combine($Dir, '.node.zip')
  $x = [IO.Path]::Combine($nodeRoot, ".x.$PID")
  try {
    $url = if ($TestBase) { "$TestBase/nodejs/dist/$ver/$zip" } else { "https://nodejs.org/dist/$ver/$zip" }
    try { $c = Fetch $url '' $zp $MaxNodeZip 600 } catch { throw "could not download node $ver`: $($_.Exception.Message)" }
    if ($c -ne 200) { throw "could not download node $ver`: HTTP $c" }
    if ((FileSha256 $zp) -ne $zipSha) { throw "the node zip downloaded is not the one the pin names (SHA-256 of $zip differs)" }
    if ([IO.Directory]::Exists($x)) { DeleteTree $x }
    [void][IO.Directory]::CreateDirectory($x)
    $part = [IO.Path]::Combine($x, 'node.exe')
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    $za = [IO.Compression.ZipFile]::OpenRead($zp)
    try {
      $e = $za.GetEntry($zip.Substring(0, $zip.Length - 4) + '/node.exe')
      if (-not $e) { throw 'the node zip has no node.exe' }
      if ($e.Length -gt $MaxNodeExe) { throw "node.exe in the zip is over $MaxNodeExe bytes" }
      $in = $e.Open()
      try { $o = [IO.File]::Create($part); try { $in.CopyTo($o) } finally { $o.Dispose() } } finally { $in.Dispose() }
    } finally { $za.Dispose() }
    if ((FileSha256 $part) -ne $exeSha) { throw 'node.exe from the zip is not the one the pin names (SHA-256 differs)' }
    [void][IO.Directory]::CreateDirectory($verDir)
    [IO.File]::Move($part, $exe)
  } finally {
    if ([IO.File]::Exists($zp)) { [IO.File]::Delete($zp) }
    if ([IO.Directory]::Exists($x)) { DeleteTree $x }
  }
  $older = @([IO.DirectoryInfo]::new($nodeRoot).GetDirectories() | Where-Object { $_.Name -ne $ver } | Sort-Object LastWriteTimeUtc -Descending)
  for ($i = 1; $i -lt $older.Count; $i++) { DeleteTree $older[$i].FullName }
  return $exe
}

# node.exe over that commit's baselineEnforce.ts, as System.Diagnostics.Process (not a native command, so its stderr is never
# an error record), in an environment made here from System32 alone, never this process's: no NODE_OPTIONS, nothing the
# machine's or an account's environment sets. At most 30 minutes. Returns its stdout; throws when it fails or runs out.
function RunNode([string]$exe) {
  $tmp = [IO.Path]::Combine($Dir, 'tmp')
  if (-not [IO.Directory]::Exists($tmp)) { [void][IO.Directory]::CreateDirectory($tmp) }
  $d = $Dir.TrimEnd('\')
  $script = [IO.Path]::Combine($Code, 'scripts\worker\baselineEnforce.ts')
  if (-not [IO.File]::Exists($script)) { throw "ff-factory $Sha has no scripts\worker\baselineEnforce.ts" }
  $psi = [Diagnostics.ProcessStartInfo]::new($exe)
  $psi.UseShellExecute = $false
  $psi.CreateNoWindow = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.WorkingDirectory = $d
  $psi.Arguments = "`"$script`" --dir `"$d`" --sha $Sha --log `"$([IO.Path]::Combine($d, 'enforce.log'))`""
  $psi.EnvironmentVariables.Clear()
  $win = [IO.Path]::GetDirectoryName($Sys)
  $psi.EnvironmentVariables['SystemRoot'] = $win
  $psi.EnvironmentVariables['windir'] = $win
  $psi.EnvironmentVariables['PATH'] = $Sys
  $psi.EnvironmentVariables['TEMP'] = $tmp
  $psi.EnvironmentVariables['TMP'] = $tmp
  $p = [Diagnostics.Process]::Start($psi)
  try {
    $so = $p.StandardOutput.ReadToEndAsync()
    $se = $p.StandardError.ReadToEndAsync()
    if (-not $p.WaitForExit(1800000)) {
      # the whole tree: node's own SYSTEM children (powershell, schtasks, csc) go with it (review w7339)
      try { & ([IO.Path]::Combine($Sys, 'taskkill.exe')) /T /F /PID $p.Id 2>&1 | Out-Null } catch { }
      try { $p.Kill() } catch { }
      throw 'node ran out of its 30 minutes'
    }
    $p.WaitForExit()
    if ($p.ExitCode -ne 0) { $t = (($se.Result + ' ' + $so.Result) -replace '\s+', ' ').Trim(); throw "node exited $($p.ExitCode): $($t.Substring([Math]::Max(0, $t.Length - 300)))" }
    return $so.Result
  } finally { $p.Dispose() }
}

# one line of status text: no line break, at most 400 characters
function OneLine([string]$s) { $t = ($s -replace '\s+', ' ').Trim(); if ($t.Length -gt 400) { $t = $t.Substring(0, 400) }; return $t }

function Enforce {
  $pinFile = [IO.Path]::Combine($Code, 'server\agentNodePin.ts')
  if (-not [IO.File]::Exists($pinFile)) { throw "ff-factory $Sha has no server\agentNodePin.ts" }
  if ([IO.FileInfo]::new($pinFile).Length -gt 65536) { throw 'server\agentNodePin.ts is over 64 KB' }
  $pin = [IO.File]::ReadAllText($pinFile)
  $ver = PinValue $pin 'version'
  $zip = PinValue $pin 'zip'
  if ($zip -ne "node-$ver-win-x64.zip") { throw "the pin's zip $zip is not node-$ver-win-x64.zip" }
  $script:NodeVer = $ver
  $exe = EnsureNode $ver $zip (PinValue $pin 'sha256') (PinValue $pin 'exeSha256')
  Log "enforce: node $ver, running baselineEnforce.ts of ff-factory $Sha"
  $out = RunNode $exe
  $line = $null
  foreach ($l in ($out -split "`r?`n")) { if ($l -match '^FFW-ENFORCE (.*)$') { $line = $Matches[1] } }
  if ($null -eq $line) { throw 'baselineEnforce.ts printed no FFW-ENFORCE line' }
  if ($line -eq 'nothing-needed') { $script:Enforce = 'nothing-needed'; return }
  if ($line -match '^made=(.*?) skipped=(.*?) failed=(.*)$') {
    $script:Made = OneLine $Matches[1]; $script:Skipped = OneLine $Matches[2]; $script:Failed = OneLine $Matches[3]
    $script:Enforce = if ($Failed) { "failed: $Failed" } else { 'ok' }
  } else { throw "baselineEnforce.ts's line is not one this runner reads: $(OneLine $line)" }
}

if ($Eff -eq 'enforce') {
  try { Enforce } catch { $Enforce = "failed: $(OneLine $_.Exception.Message)" }
  $madeText = if ($Made) { $Made } else { 'nothing' }
  if ($Enforce.StartsWith('failed:')) { $Result = "enforce $Enforce (ff-factory $Sha)" }
  elseif ($Enforce -eq 'nothing-needed') { $Result = "enforce: nothing needed (ff-factory $Sha, node $NodeVer)" }
  else { $Result = "enforce: made $madeText$(if ($Skipped) { "; skipped $Skipped" }) (ff-factory $Sha, node $NodeVer)" }
  Log $Result
  Status $Eff
  if ($Enforce.StartsWith('failed:')) { [Console]::Error.WriteLine("ffw-baseline: $Result"); exit 1 }
  "ffw-baseline: $Result"
  exit 0
}

$Would = "the administrator steps of ff-factory $Sha ($Code) as SYSTEM, with no administrator prompt"
$Result = "warn only: would run $Would"
Log $Result
Status $Eff
"ffw-baseline: $Result"
exit 0
