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
# Modes: off, warn, enforce; it acts on the lower of runner.conf's and the repo's. WARN ONLY (w7248): it fetches and checks
# the code and writes what it WOULD run as SYSTEM, nothing more; enforce is not built yet and acts as warn, and says so.
# Recovery with nobody at the machine: a commit to main setting the machine, or the default, to off or warn.
#
# Its arguments come only from the task, which only administrators may change: none, or for tests -Dir and -TestBase.
param([string]$Dir = '', [string]$TestBase = '')
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Set-StrictMode -Version 2

$Repo = 'Final-Factory/ff-factory'
$MaxTar = 314572800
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
function Log([string]$line) { [IO.File]::AppendAllText([IO.Path]::Combine($Dir, 'runner.log'), "$(Now) $line`r`n") }
function Status([string]$eff) {
  $text = "at=$At`nos=windows`nmachine=$Machine`nsha=$Sha`nlocal=$Local`nrepo=$RepoMode`neffective=$eff`nresult=$Result`nwould=$Would`n"
  $t = [IO.Path]::Combine($Dir, '.status.new')
  [IO.File]::WriteAllText($t, $text)
  [IO.File]::Copy($t, [IO.Path]::Combine($Dir, 'status'), $true)
  [IO.File]::Delete($t)
  $lp = [IO.Path]::Combine($Dir, 'runner.log')
  if ([IO.File]::Exists($lp)) {
    $lines = [IO.File]::ReadAllLines($lp)
    if ($lines.Count -gt $LogLines * 2) { [IO.File]::WriteAllLines($lp, $lines[($lines.Count - $LogLines)..($lines.Count - 1)]) }
  }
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
    $long = @(& $tar -tvzf $tf 2>$null)
    if ($LASTEXITCODE -ne 0) { Fail "could not list ff-factory $Sha's archive" }
    $names = @(& $tar -tzf $tf 2>$null)
    if ($LASTEXITCODE -ne 0) { Fail "could not list ff-factory $Sha's archive" }
    if ($long.Count -ne $names.Count) { Fail "ff-factory $Sha's archive lists $($long.Count) entries long and $($names.Count) plain" }
    $skip = @()
    for ($i = 0; $i -lt $long.Count; $i++) {
      if ($long[$i] -notmatch '^[lh]') { continue }
      $skip += '--exclude'
      $skip += ($names[$i] -replace '([\\*?\[])', '\$1')
    }
    $out = & $tar -xzf $tf -C $x --strip-components=1 @skip 2>&1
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

$Would = "the administrator steps of ff-factory $Sha ($Code) as SYSTEM, with no administrator prompt"
if ($Eff -eq 'enforce') { $Result = "enforce is not built yet (w7248): acted as warn; would run $Would" }
else { $Result = "warn only: would run $Would" }
Log $Result
Status $Eff
"ffw-baseline: $Result"
exit 0
