<#
.SYNOPSIS
  Configure Microsoft Defender performance mode, Dev Drive trust, and scoped Dev Drive exclusions (w9743).

.DESCRIPTION
  Run elevated by scripts/worker/worker.ts (in the installer's single administrator step alongside firewall.ps1).
  Implements Microsoft's recommended Dev Drive security/performance configuration plus a scoped path exclusion
  so MsMpEng.exe does not stall Rust/Unity builds on the worker's dedicated ReFS Dev Drive:

  1. Trust the Dev Drive volume (`fsutil devdrv trust <Letter>:`) when it is a Windows 11 Dev Drive and not
     yet marked trusted, enabling Microsoft Defender asynchronous scanning ("performance mode").
  2. Ensure Microsoft Defender Performance Mode is enabled (`Set-MpPreference -PerformanceModeStatus Enabled`;
     `Get-MpPreference` reports `PerformanceModeStatus = 1` when enabled, `0` when disabled).
  3. Add a scoped Microsoft Defender path exclusion (`Add-MpPreference -ExclusionPath`) strictly for the
     worker's dedicated Dev Drive (`<Letter>:\`) and, when the worker root lives outside that drive (legacy
     layout), the worker install folder itself. Never excludes C:, the system drive, or user profile folders.

  -Action ensure   Apply trust, performance mode, and scoped exclusion(s), verify them, and print FFW-DEFENDER {json}.
  -Action status   Read-only check; prints FFW-DEFENDER {json} without changing anything.
  -Action remove   Uninstall half: removes only the path exclusion(s) this installer manages (leaves global
                   Performance Mode enabled as it is a Windows 11 system default).

  Idempotent. Exit code 0 on success, 1 on failure.
#>
param(
    [Parameter(Mandatory = $true)][ValidateSet('ensure', 'status', 'remove')][string]$Action,
    # The worker Dev Drive letter (e.g. 'F' or 'V'); never C or the system drive.
    [Parameter(Mandatory = $true)][ValidatePattern('^[A-Za-z]$')][string]$Letter,
    # Optional worker root when it lives outside the Dev Drive (legacy w900 layout). Must be a subfolder, never a drive root or under C:\Users.
    [string]$WorkerRoot = '',
    # w9801: the worker root sits on its own ReFS/Dev Drive volume that the installer did not make (BEAST's F:\ffw):
    # exclude the worker root only, never the whole drive, which may hold other things.
    [switch]$RootOnly,
    [string]$LogFile = ''
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Write-Log([string]$line) {
    Write-Output $line
    if ($LogFile) {
        try {
            $enc = New-Object Text.UTF8Encoding($false)
            [IO.File]::AppendAllText($LogFile, ($line + "`r`n"), $enc)
        } catch {
            # logging must never hide the primary result
        }
    }
}

function Finish($obj) {
    Write-Log ('FFW-DEFENDER ' + (ConvertTo-Json -InputObject $obj -Compress -Depth 6))
}

function Norm-Path([string]$p) {
    if (-not $p) { return '' }
    return $p.Trim().TrimEnd('\').ToLowerInvariant()
}

function Test-ForbiddenPath([string]$p, [string]$sysLetter) {
    $norm = Norm-Path $p
    if (-not $norm) { return $true }
    # Never allow the system drive root (e.g. C:) or C:\
    if ($norm -eq ($sysLetter.ToLowerInvariant() + ':') -or $norm -eq 'c:') { return $true }
    # Never allow anything under <SystemDrive>\Users or C:\Users
    if ($norm -match '^[a-z]:\\users(\\|$)') { return $true }
    # Must be a local drive path
    if ($norm -notmatch '^[a-z]:') { return $true }
    return $false
}

$Letter = $Letter.ToUpperInvariant()
$sysDrive = if ($env:SystemDrive) { $env:SystemDrive.Substring(0, 1).ToUpperInvariant() } else { 'C' }
if ($Letter -eq 'C' -or $Letter -eq $sysDrive) {
    throw "Refusing to configure Defender exclusions on system drive ${Letter}:"
}

$driveRoot = "${Letter}:\"
$targets = New-Object System.Collections.Generic.List[string]
$targets.Add($driveRoot)

if ($WorkerRoot) {
    $wr = [IO.Path]::GetFullPath($WorkerRoot).TrimEnd('\')
    if (Test-ForbiddenPath $wr $sysDrive) {
        throw "Refusing to exclude forbidden path: $wr"
    }
    # WorkerRoot must be a subfolder (at least one segment below drive root), never a whole non-Dev-Drive volume
    if ($wr -match '^[A-Za-z]:$') {
        throw "Refusing to exclude whole volume as WorkerRoot: $wr"
    }
    if ($RootOnly) {
        if (-not $wr.StartsWith($driveRoot, [StringComparison]::OrdinalIgnoreCase)) {
            throw "Refusing -RootOnly: WorkerRoot $wr is not on ${Letter}:"
        }
        $targets.Clear()
        $targets.Add($wr)
    } elseif (-not $wr.StartsWith($driveRoot, [StringComparison]::OrdinalIgnoreCase)) {
        # Only add WorkerRoot if it is not already inside the Dev Drive
        $targets.Add($wr)
    }
} elseif ($RootOnly) {
    throw 'Refusing -RootOnly without -WorkerRoot'
}

function Query-DevDrive([string]$l) {
    $isDev = $false
    $trusted = $false
    $raw = ''
    try {
        $raw = (fsutil devdrv query "${l}:" 2>&1 | Out-String) -replace '\s+', ' '
        $isDev = ($raw -match 'developer volume' -and $raw -notmatch 'not a developer volume')
        $trusted = ($isDev -and $raw -match '\btrusted developer volume\b' -and $raw -notmatch '\buntrusted\b')
    } catch {
        $raw = $_.Exception.Message
    }
    return @{ devDrive = $isDev; trusted = $trusted; raw = $raw.Trim() }
}

function Query-Defender([string[]]$wantPaths) {
    $avail = [bool](Get-Command -Name Get-MpPreference -ErrorAction SilentlyContinue)
    if (-not $avail) {
        return @{ available = $false; perfSupported = $false; performanceMode = $false; excluded = $false; existing = @(); missing = $wantPaths }
    }
    $mp = Get-MpPreference -ErrorAction Stop
    $perfProp = $mp.PSObject.Properties['PerformanceModeStatus']
    $perfSupported = ($null -ne $perfProp)
    # Microsoft Learn: Get-MpPreference reports PerformanceModeStatus as 1 when Enabled and 0 when Disabled.
    $perfOn = if ($perfSupported) { ([int]$perfProp.Value -eq 1) } else { $false }
    $existing = @()
    if ($null -ne $mp.ExclusionPath) {
        $existing = @($mp.ExclusionPath | Where-Object { $_ })
    }
    $normExisting = @($existing | ForEach-Object { Norm-Path $_ })
    $missing = @()
    foreach ($p in $wantPaths) {
        if ($normExisting -notcontains (Norm-Path $p)) {
            $missing += $p
        }
    }
    return @{
        available       = $true
        perfSupported   = $perfSupported
        performanceMode = $perfOn
        excluded        = ($missing.Count -eq 0)
        existing        = $existing
        missing         = $missing
    }
}

$targetArray = @($targets.ToArray())
$changed = New-Object System.Collections.Generic.List[string]

switch ($Action) {
    'status' {
        $dd = Query-DevDrive $Letter
        $df = Query-Defender $targetArray
        Finish ([ordered]@{
            action          = 'status'
            letter          = $Letter
            paths           = $targetArray
            devDrive        = $dd.devDrive
            trusted         = $dd.trusted
            defenderAvailable = $df.available
            performanceMode = $df.performanceMode
            excluded        = $df.excluded
            changed         = @()
        })
    }
    'ensure' {
        $dd = Query-DevDrive $Letter
        if ($dd.devDrive -and -not $dd.trusted) {
            Write-Log "Dev Drive Defender (w9743): trusting Dev Drive ${Letter}:..."
            $trustOut = (fsutil devdrv trust "${Letter}:" 2>&1 | Out-String).Trim()
            if ($LASTEXITCODE -ne 0) {
                throw "fsutil devdrv trust ${Letter}: failed (exit $LASTEXITCODE): $trustOut"
            }
            $changed.Add("trusted ${Letter}:")
            $dd = Query-DevDrive $Letter
        }

        $df = Query-Defender $targetArray
        if (-not $df.available) {
            Write-Log "Dev Drive Defender (w9743): Microsoft Defender cmdlets (Get-MpPreference) not available on this machine; skipped Defender settings."
            Finish ([ordered]@{
                action            = 'ensure'
                letter            = $Letter
                paths             = $targetArray
                devDrive          = $dd.devDrive
                trusted           = $dd.trusted
                defenderAvailable = $false
                performanceMode   = $false
                excluded          = $false
                changed           = @($changed.ToArray())
            })
            return
        }

        if ($df.perfSupported -and -not $df.performanceMode) {
            Write-Log 'Dev Drive Defender (w9743): enabling Microsoft Defender performance mode (Set-MpPreference -PerformanceModeStatus Enabled)...'
            Set-MpPreference -PerformanceModeStatus Enabled -ErrorAction Stop
            $changed.Add('performanceMode=Enabled')
        }

        foreach ($p in $df.missing) {
            Write-Log "Dev Drive Defender (w9743): adding Defender path exclusion for $p..."
            Add-MpPreference -ExclusionPath $p -ErrorAction Stop
            $changed.Add("excluded $p")
        }

        $dfAfter = Query-Defender $targetArray
        $summary = if ($changed.Count -gt 0) { 'applied: ' + ($changed -join ', ') } else { 'already configured' }
        Write-Log "Dev Drive Defender (w9743): ${Letter}: $summary (devDrive=$($dd.devDrive), trusted=$($dd.trusted), performanceMode=$($dfAfter.performanceMode), excluded=$($dfAfter.excluded))."
        Finish ([ordered]@{
            action            = 'ensure'
            letter            = $Letter
            paths             = $targetArray
            devDrive          = $dd.devDrive
            trusted           = $dd.trusted
            defenderAvailable = $true
            performanceMode   = $dfAfter.performanceMode
            excluded          = $dfAfter.excluded
            changed           = @($changed.ToArray())
        })
    }
    'remove' {
        $df = Query-Defender $targetArray
        if ($df.available) {
            $normExisting = @($df.existing | ForEach-Object { Norm-Path $_ })
            foreach ($p in $targetArray) {
                $np = Norm-Path $p
                if ($normExisting -contains $np) {
                    # Remove exact matching entry(ies) from Defender
                    foreach ($ex in $df.existing) {
                        if ((Norm-Path $ex) -eq $np) {
                            Write-Log "Dev Drive Defender (w9743): removing Defender path exclusion for $ex..."
                            Remove-MpPreference -ExclusionPath $ex -ErrorAction Stop
                            $changed.Add("removed $ex")
                        }
                    }
                }
            }
        }
        $dfAfter = Query-Defender $targetArray
        Write-Log "Dev Drive Defender (w9743): remove on ${Letter}: done (changed: $(if ($changed.Count) { $changed -join ', ' } else { 'none' }))."
        Finish ([ordered]@{
            action            = 'remove'
            letter            = $Letter
            paths             = $targetArray
            defenderAvailable = $df.available
            performanceMode   = $dfAfter.performanceMode
            excluded          = $dfAfter.excluded
            changed           = @($changed.ToArray())
        })
    }
}
