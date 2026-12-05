<#
.SYNOPSIS
  The worker install's Windows Firewall rules (w513, docs/worker-install.md): run elevated by scripts/worker/worker.ts.

.DESCRIPTION
  Built players run only from <Root>\slotK-P\player\finalfactory.exe: each sandbox slotK (K = 1..Pairs) owns slotK-0
  (peer 0, the host) and slotK-1 (peer 1, the client) (w576; scripts/nightly/player_slots.py, layout sandbox-pairs),
  so each of those paths needs its rules once. This adds, per player folder, inbound allow rules, in the group "Final Factory player slots" (the group scripts/nightly/setup_player_slot_firewall.ps1
  uses too), after deleting rules an earlier prompt left for those exact paths (a dismissed prompt leaves Block rules,
  and a block outranks an allow). -UnityExe adds the same for the Unity editors (play mode's networking), in the
  group "Final Factory Unity editors". It records Root, the layout and the count (Pairs) in %ProgramData%\FinalFactory\player-slots.json,
  where player_slots.py finds the slots outside the daemon (a CI runner, a person's shell).

  w6948 (lothsahn, w6913's card 2: "Close the player and editor rules to Tailscale plus the home network"): every inbound
  slot and editor rule takes only the tailnet and LocalSubnet (the home network; loopback is never filtered); an editor's
  outbound rules stay from any address. w8248 (lothsahn, after audit w8243): each of those inbound rules is two, one from
  the tailnet on every profile and one ("..., home network") from LocalSubnet on the Private and Domain profiles only, so
  on a Public network (airport wifi, where LocalSubnet is everyone on it) a slot or an editor takes the tailnet only. A
  rerun deletes the groups' rules first and makes them again, so an update replaces the old ones in place. A narrowed rule keeps Windows' "allow this app" prompt away as an any-address one
  does (measured on a GitHub-hosted runner, .github/workflows/firewall-prompt.yml). An inbound allow rule outside the
  groups for those exact paths (an earlier "allow access" prompt's, from any address) is removed, as for the node: it
  would keep the program open to the internet. Back to any address: Get-NetFirewallRule -Group 'Final Factory player
  slots' (and 'Final Factory Unity editors' -Direction Inbound) | Set-NetFirewallRule -RemoteAddress Any, elevated, with
  the PR reverted first (the next update makes them narrowed again).

  -AgentNode names the agents' node (<root>\tools\node\node.exe, server/agentNode.ts, w1742): one inbound allow rule
  for that exact path, any protocol, every profile, from Tailscale only (100.64.0.0/10 and fd7a:115c:a1e0::/48;
  loopback is never filtered), in the group "Final Factory agent node" (w5581; before it, from any address). Always
  tailnet only (w6913, lothsahn: "Close it to tailscale on all workers now"): no install, update or repair makes it wider. Its own
  listeners bind 127.0.0.1 (ff-factory's server/listenLoopback.test.ts), which never prompts; the rule is for any other
  node listen, so it never prompts either: on BEAST the instance portals (docs/instances.md) run on this node and their
  daemons and people reach them over the tailnet. It names no port: a new instance takes a new one (scripts/instance/new.ts
  --port). A rule widened by hand is made tailnet only again by the next install, update or repair (not while the machine's
  helper_heal is warn or off: then an update or repair beside an open rule rebuilds nothing), so a wider one
  needs a code change here (docs/worker-install.md "The agent node's firewall rule"). -StaleUnder (the root's tmp folder) deletes the rules earlier prompts left for programs
  under it: a worker's own node copies, each in a session temp folder the harness has since removed.

  -FfuServer names ffu-server's paths in the ffu slots (machine/ffuSlots.ts ffuServerExes, w5442): one inbound TCP allow
  rule per path, every profile, from Tailscale only (100.64.0.0/10 and fd7a:115c:a1e0::/48; loopback is never filtered),
  in the group "Final Factory ffu-server". Its ports come from flags (--listen, --peer-listen; port 0 picks one), so the
  rule goes by program and names no port. No UDP: ffu has no UDP socket.

  -Remove deletes the four groups' rules, and the config file if it points at -Root.

  -RemoveGone (w8483; lothsahn, w8482: "Remove the rules on programs that no longer exist ... keep the rest") deletes,
  and only deletes, the Windows-prompt rules whose program is gone: the rules `worker.ts prompt-rules` lists
  (server/agentNode.ts PROMPT_LINES, the same selection and the same "gone"), inbound Allow outside the "Final Factory*"
  groups on a finalfactory.exe or Unity.exe, each said with its id, name and path. A rule whose program is there, or
  whose path is not looked at (a network or UNC path, one with an environment variable, a drive not present, a read
  that fails), stays, and so does any rule naming port 22 or sshd. The four groups are not emptied or made again and
  the slot config is not written: nothing else changes.
  Idempotent. Never touches NotifyOnListen (lothsahn, 2026-10-06: the prompts stay on).
#>
param(
    [Parameter(Mandatory = $true)][string]$Root,
    # The machine's sandbox count: player folders slot1-0..slot<Pairs>-1.
    [int]$Pairs = 1,
    [string]$UnityExe = '',
    [string]$AgentNode = '',
    [string]$StaleUnder = '',
    # ffu-server's paths, ';'-separated (w5442).
    [string]$FfuServer = '',
    [switch]$Remove,
    # w8483: delete only the Windows-prompt rules on programs that are gone (see -RemoveGone above); nothing else.
    [switch]$RemoveGone,
    [string]$LogFile = '',
    # A test install beside a live one: its own rule groups ("<group> <suffix>") and no slot config (the live one's stays).
    [string]$GroupSuffix = ''
)
$ErrorActionPreference = 'Stop'
$SlotGroup = 'Final Factory player slots'
$UnityGroup = 'Final Factory Unity editors'
$NodeGroup = 'Final Factory agent node'
$FfuGroup = 'Final Factory ffu-server'
if ($GroupSuffix) { $SlotGroup = "$SlotGroup $GroupSuffix"; $UnityGroup = "$UnityGroup $GroupSuffix"; $NodeGroup = "$NodeGroup $GroupSuffix"; $FfuGroup = "$FfuGroup $GroupSuffix" }
# The tailnet's addresses (Tailscale's CGNAT range and its IPv6 ULA prefix): ffu-server's peers on the other machines.
$Tailnet = @('100.64.0.0/10', 'fd7a:115c:a1e0::/48')
# w8248 (lothsahn, after audit w8243): the player slots' and Unity editors' inbound peers are the tailnet on every
# profile, and the home network (LocalSubnet) on a Private or Domain network only: on a Public one (airport wifi)
# LocalSubnet is the strangers' network. Two rules each, so a Public network lets in the tailnet only.
$HomeProfiles = 'Private,Domain'
$Config = Join-Path $env:ProgramData 'FinalFactory\player-slots.json'

function Say([string]$text) {
    Write-Host $text
    if ($LogFile) { Add-Content -LiteralPath $LogFile -Value $text }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
    Say 'FAILED: this step changes Windows Firewall rules and needs administrator rights.'
    exit 1
}

function Add-Allow([string]$exe, [string]$name, [string]$group, [string]$why, [switch]$One, [switch]$Tailnet, [string]$Protocol = 'TCP', [switch]$HomeNet) {
    # A Block rule an earlier, dismissed prompt left for this exact path (outside our groups) would win over ours.
    # Allow rules people made stay: an uninstall then leaves the path as it found it. Except for a tailnet-only path
    # (-Tailnet, w5581): there an inbound Allow from outside our groups (an "allow access" prompt's, any address) would
    # undo the narrowing, and these are the install's own programs at its own paths, so it goes too; so for a slot or
    # an editor narrowed to the tailnet and the home network (-HomeNet, w6948).
    $stale = @(Get-NetFirewallApplicationFilter -Program $exe -ErrorAction SilentlyContinue |
               Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { $_.Group -ne $SlotGroup -and $_.Group -ne $UnityGroup -and $_.Group -ne $FfuGroup -and $_.Group -ne $NodeGroup -and
                   ($_.Action -eq 'Block' -or (($Tailnet -or $HomeNet) -and $_.Action -eq 'Allow' -and [string]$_.Direction -eq 'Inbound')) })
    if ($stale.Count) {
        Say "  ${name}: removing $($stale.Count) earlier rule(s) for $exe outside the install's groups"
        $stale | Remove-NetFirewallRule
    }
    if ($Tailnet) {
        # ffu-server (w5442, TCP) and the agents' node (w5581, any protocol): inbound from the tailnet only, every
        # profile. Loopback is never filtered, so local callers still reach them.
        New-NetFirewallRule -DisplayName $name -Group $group -Direction Inbound -Program $exe -Protocol $Protocol `
            -RemoteAddress $script:Tailnet -Action Allow -Profile Any -Description $why | Out-Null
        return 1
    }
    if ($One) {
        # One rule per player folder (lothsahn, w576): inbound, any protocol, every profile. The prompt only ever asks
        # about inbound (a listening player), and Windows allows outbound unless a rule blocks it. -HomeNet (w6948, w8248):
        # from the tailnet on every profile, plus a second rule from the home network on Private and Domain only.
        if (-not $HomeNet) {
            New-NetFirewallRule -DisplayName $name -Group $group -Direction Inbound -Program $exe -Protocol Any `
                -RemoteAddress Any -Action Allow -Profile Any -Description $why | Out-Null
            return 1
        }
        New-HomeNetPair $exe $name $group $why 'Any'
        return 2
    }
    $n = 0
    foreach ($dir in 'Inbound', 'Outbound') {
        foreach ($proto in 'TCP', 'UDP') {
            if ($HomeNet -and $dir -eq 'Inbound') {
                New-HomeNetPair $exe "$name ($dir $proto)" $group $why $proto
                $n += 2
                continue
            }
            New-NetFirewallRule -DisplayName "$name ($dir $proto)" -Group $group -Direction $dir -Program $exe `
                -Protocol $proto -RemoteAddress Any -Action Allow -Profile Any -Description $why | Out-Null
            $n++
        }
    }
    $n
}

function New-HomeNetPair([string]$exe, [string]$name, [string]$group, [string]$why, [string]$Protocol) {
    # w8248: the tailnet on every profile (it keeps Windows' prompt away on any network, as one allow rule for the path
    # does), and the home network on Private and Domain only, as its own rule: a Public network takes the tailnet only.
    New-NetFirewallRule -DisplayName $name -Group $group -Direction Inbound -Program $exe -Protocol $Protocol `
        -RemoteAddress $script:Tailnet -Action Allow -Profile Any -Description $why | Out-Null
    New-NetFirewallRule -DisplayName "$name, home network" -Group $group -Direction Inbound -Program $exe -Protocol $Protocol `
        -RemoteAddress LocalSubnet -Action Allow -Profile $script:HomeProfiles.Split(',') -Description "$why; the home network on Private and Domain networks only (w8248)" | Out-Null
}

# region RemoveGone (w8483: machine/promptRules.test.ts runs this region against stand-in cmdlets)
# Whether a rule's program is on disk, as server/agentNode.ts PROMPT_LINES says it: 'there', 'gone', or 'unknown' for a
# path not looked at. Only 'gone' is ever removed.
# Only a fixed drive (w8483 review: a removable one may now hold another stick, a network one may stall), and no linked
# folder (a junction, symlink or mount may point at a drive or share that is offline) above the program's place.
# Get-DriveKind and Test-Linked are defined only when not already (the tests define their own first).
if (-not (Get-Command Get-DriveKind -CommandType Function -ErrorAction SilentlyContinue)) {
    function Get-DriveKind([string]$d) { [string]([IO.DriveInfo]::new($d)).DriveType }
}
if (-not (Get-Command Test-Linked -CommandType Function -ErrorAction SilentlyContinue)) {
    function Test-Linked([string]$d) { try { [bool]([IO.File]::GetAttributes($d) -band [IO.FileAttributes]::ReparsePoint) } catch { $true } }
}
function Get-ProgramThere([string]$p) {
    if ($p -match '%') { return 'unknown' }
    if ($p -notmatch '^[A-Za-z]:[\\/]') { return 'unknown' }
    try {
        if ((Get-DriveKind $p.Substring(0, 2)) -ne 'Fixed') { return 'unknown' }
        if (-not (Test-Path -LiteralPath $p.Substring(0, 3))) { return 'unknown' }
        if (Test-Path -LiteralPath $p) { return 'there' }
        $d = [IO.Path]::GetDirectoryName($p)
        while ($d.Length -gt 3 -and -not (Test-Path -LiteralPath $d)) { $d = [IO.Path]::GetDirectoryName($d) }
        while ($d.Length -gt 3) { if (Test-Linked $d) { return 'unknown' }; $d = [IO.Path]::GetDirectoryName($d) }
        return 'gone'
    } catch { return 'unknown' }
}

function Remove-GonePromptRules {
    $byId = @{}
    foreach ($f in @(Get-NetFirewallApplicationFilter -ErrorAction Stop)) { if ($f.Program) { $byId[[string]$f.InstanceID] = [string]$f.Program } }
    $inbound = @(Get-NetFirewallRule -Direction Inbound -ErrorAction Stop)
    if (-not $byId.Count -or -not $inbound.Count) { throw "the firewall read gave no rules (apps=$($byId.Count) inbound=$($inbound.Count)); nothing removed" }
    $where = @{}; $gone = 0; $kept = 0; $failed = 0
    foreach ($r in $inbound) {
        $pr = $byId[[string]$r.Name]
        if (-not $pr -or [string]$r.Action -ne 'Allow' -or ([string]$r.Group) -like 'Final Factory*') { continue }
        $leaf = ($pr.ToLowerInvariant() -split '[\\/]')[-1]
        if ($leaf -ne 'finalfactory.exe' -and $leaf -ne 'unity.exe') { continue }
        if (-not $where.ContainsKey($pr)) { $where[$pr] = Get-ProgramThere $pr }
        if ($where[$pr] -ne 'gone') { $kept++; continue }
        # Port 22 alone, in a range, or ports that could not be read (w8483 review: never fail open) keep the rule.
        $p22 = $false
        try {
            $ports = @($r | Get-NetFirewallPortFilter -ErrorAction Stop | ForEach-Object { @($_.LocalPort) + @($_.RemotePort) } | ForEach-Object { [string]$_ })
            if (-not $ports.Count) { $p22 = $true }
            foreach ($t in $ports) { if ($t -eq '22' -or ($t -match '^(\d+)-(\d+)$' -and [int]$matches[1] -le 22 -and [int]$matches[2] -ge 22)) { $p22 = $true } }
        } catch { $p22 = $true }
        if ($p22 -or "$($r.Name) $($r.DisplayName)" -match '(?i)sshd|openssh') { Say "  kept (port 22, sshd, or its ports unread): $($r.Name) | $($r.DisplayName) | $pr"; $kept++; continue }
        try {
            $r | Remove-NetFirewallRule -ErrorAction Stop
            Say "  removed: $($r.Name) | $($r.DisplayName) | $pr"
            $gone++
        } catch { Say "  NOT removed ($($_.Exception.Message)): $($r.Name) | $($r.DisplayName) | $pr"; $failed++ }
    }
    if ($failed) { throw "removed $gone, could not remove $failed (each said above); kept $kept" }
    Say "OK: removed $gone Windows-prompt rule(s) on programs that are gone (w8483); kept $kept on programs there or not looked at. Nothing else changed."
}
# endregion RemoveGone

try {
    if ($RemoveGone) {
        # w8483: delete only; the four groups are not emptied or made again, and the slot config is not written.
        Remove-GonePromptRules
        exit 0
    }
    $old = @(Get-NetFirewallRule -Group $SlotGroup -ErrorAction SilentlyContinue) + @(Get-NetFirewallRule -Group $UnityGroup -ErrorAction SilentlyContinue) + @(Get-NetFirewallRule -Group $NodeGroup -ErrorAction SilentlyContinue) + @(Get-NetFirewallRule -Group $FfuGroup -ErrorAction SilentlyContinue)
    if ($old.Count) { $old | Remove-NetFirewallRule }
    if ($Remove) {
        $removedConfig = $false
        if (-not $GroupSuffix -and (Test-Path -LiteralPath $Config)) {
            $rec = Get-Content -Raw -LiteralPath $Config | ConvertFrom-Json
            if ([string]$rec.root -and ([IO.Path]::GetFullPath([string]$rec.root)).TrimEnd('\') -ieq ([IO.Path]::GetFullPath($Root)).TrimEnd('\')) {
                Remove-Item -LiteralPath $Config -Force
                $removedConfig = $true
            }
        }
        Say "Removed $($old.Count) firewall rule(s)$(if ($removedConfig) { " and $Config" } else { '' })."
        exit 0
    }
    $made = 0
    # Each sandbox's pair (w576). The nightly lab's own pair is gone since w1099: the night plays from its sandbox's pair.
    foreach ($k in 1..$Pairs) {
        foreach ($p in 0, 1) {
            $who = "Sandbox slot$k"
            $made += Add-Allow (Join-Path $Root "slot$k-$p\player\finalfactory.exe") "Final Factory player slot$k-$p" $SlotGroup "$who's player $p (scripts/nightly/player_slots.py, w576), from Tailscale, and the home network on a Private or Domain network (w6948, w8248)" -One -HomeNet
        }
    }
    if ($AgentNode) {
        $made += Add-Allow $AgentNode 'Final Factory agent node' $NodeGroup "The agents' node at its one fixed path, from Tailscale only (server/agentNode.ts, w1742, w5581)" -Tailnet -Protocol Any
    }
    $ffu = 0
    foreach ($exe in @($FfuServer -split ';' | Where-Object { $_ })) {
        $slot = Split-Path -Leaf (Split-Path -Parent (Split-Path -Parent $exe))
        if ($slot -eq 'target') { $slot = Split-Path -Leaf (Split-Path -Parent (Split-Path -Parent (Split-Path -Parent $exe))) }
        $made += Add-Allow $exe "Final Factory ffu-server $slot $(Split-Path -Leaf (Split-Path -Parent $exe))" $FfuGroup "ffu-server in ffu sandbox $slot, from Tailscale only (machine/ffuSlots.ts ffuServerExes, w5442)" -Tailnet
        $ffu++
    }
    $staleGone = 0
    if ($StaleUnder) {
        # Rules prompts left for programs in the root's temp folders (a worker's node copy, w1742), never one of ours or a test install's.
        $under = ([IO.Path]::GetFullPath($StaleUnder)).TrimEnd('\') + '\'
        $staleRules = @(Get-NetFirewallApplicationFilter -ErrorAction SilentlyContinue | Where-Object { [string]$_.Program -like ($under + '*') } |
                        Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { ([string]$_.Group) -notlike 'Final Factory*' })
        if ($staleRules.Count) { $staleRules | Remove-NetFirewallRule; $staleGone = $staleRules.Count }
    }
    $editors = 0
    foreach ($exe in @($UnityExe -split ';' | Where-Object { $_ })) {
        $made += Add-Allow $exe "Unity editor $(Split-Path -Leaf (Split-Path -Parent (Split-Path -Parent $exe)))" $UnityGroup 'Unity editor play mode (worker install, w513), inbound from Tailscale, and the home network on a Private or Domain network (w6948, w8248)' -HomeNet
        $editors++
    }
    if (-not $GroupSuffix) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Config) | Out-Null
        [IO.File]::WriteAllText($Config, (@{ root = $Root; layout = 'sandbox-pairs'; count = $Pairs } | ConvertTo-Json))
    }
    Say "OK: $made allow rule(s): $Root\slot1-0..slot$Pairs-1 ($(2 * $Pairs) player folders, two rules each) and $editors Unity editor(s), inbound from Tailscale on every network and the home network on Private and Domain networks only$(if ($AgentNode) { ", one for the agents' node $AgentNode (Tailscale only)" } else { '' })$(if ($ffu) { ", $ffu for ffu-server in the ffu slots (Tailscale only)" } else { '' })$(if ($staleGone) { "; removed $staleGone rule(s) earlier prompts left under $StaleUnder" } else { '' })$(if ($GroupSuffix) { ' (test groups; no slot config)' } else { "; slot root recorded in $Config" })."
} catch {
    Say "FAILED: $($_.Exception.Message)"
    exit 1
}
