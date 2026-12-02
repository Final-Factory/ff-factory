/**
 * Whether this Windows account is an administrator: a member of Administrators (S-1-5-32-544), or a token that carries
 * it. The installer (scripts/worker/portalSsh.ts) decides by it where the portal's key goes; the daemon's ssh key audit
 * (machine/portalSshAuditRead.ts, w7722) reports it. Here, in machine/, because the daemon's code is server/, shared/ and
 * machine/ only (scripts/worker/worker.ts copyDaemonCode).
 */
export const ADMIN_PROBE_PS = `$ErrorActionPreference = 'SilentlyContinue'
$me = [Security.Principal.WindowsIdentity]::GetCurrent()
$member = [bool](@(Get-LocalGroupMember -SID 'S-1-5-32-544') | Where-Object { $_.SID.Value -eq $me.User.Value })
$token = [bool](& (Join-Path $env:SystemRoot 'System32\\whoami.exe') /groups /fo csv | Select-String -SimpleMatch '"S-1-5-32-544"')
"admin=$($member -or $token)"`;

export const adminFromProbe = (out: string) => /^admin=True\s*$/m.test(out);
