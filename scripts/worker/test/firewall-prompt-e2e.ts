/**
 * w6948: the slot and editor firewall rules narrowed to the tailnet and the home network keep Windows' "allow this app"
 * prompt away, on a real Windows. Only on a throwaway GitHub-hosted runner (.github/workflows/firewall-prompt.yml): it
 * turns the firewall and its notifications on, which a worker never does (firewall.ps1 never touches NotifyOnListen).
 *
 *   node scripts/worker/test/firewall-prompt-e2e.ts <scratch folder>
 *
 * It runs the real scripts/worker/firewall.ps1 with -GroupSuffix (test groups) for one slot pair and one stand-in Unity
 * editor, after leaving an "allow access" prompt's rule (inbound, from any address, outside the groups) on slot1-1. Then one
 * listening exe (TCP, TCP6 and UDP on every address) runs at slot1-0, slot1-1, the editor's path and a control path with no
 * rule. Each line is PASS or FAIL (exit 1 on any FAIL):
 * 1. every inbound slot and editor rule is two (w8248): the tailnet on every profile, and LocalSubnet on Private and Domain
 *    only; the editor's outbound reads back as Any;
 * 2. the prompt's any-address rule on slot1-1 is gone;
 * 3. the install's own unelevated check (agentNode.ts firewallCheckScript, as helperBaseline reads it) finds none missing,
 *    wide, taking the home network on a Public network (w8248), or half a pair (w8276);
 * 4. the control drew the prompt's signal (a new rule for its path, Security event 5031, or firewall event 2011), else the
 *    runner cannot show a prompt and the run proves nothing;
 * 5. the slots and the editor drew none: no new rule for their paths, no 5031, no 2011.
 * Last, firewall.ps1 -Remove takes the test groups away.
 * Leg 1 (hosted run 46232152201) measured the same with hand-made rules; this one makes them with firewall.ps1.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { firewallCheckScript, parseFirewallCheck } from '../../../server/agentNode.ts';

const scratch = process.argv[2];
if (!scratch || process.platform !== 'win32') throw new Error('usage (Windows, elevated): node scripts/worker/test/firewall-prompt-e2e.ts <scratch folder>');
fs.mkdirSync(scratch, { recursive: true });
const SUFFIX = 'w6948 e2e';
const firewall = path.join(import.meta.dirname, '..', 'firewall.ps1');
const players = path.join(scratch, 'players');
const slots = [0, 1].map((p) => path.join(players, `slot1-${p}`, 'player', 'finalfactory.exe'));
const editor = path.join(scratch, 'Unity', 'Hub', 'Editor', '6000.3.0f1', 'Editor', 'Unity.exe');
const control = path.join(players, 'slot9-0', 'player', 'finalfactory.exe');
// w8248 (review of #1972): an editor version an update left behind (LothLaptop had four, w8249); never installed here.
const goneEditor = path.join(scratch, 'Unity', 'Hub', 'Editor', '6000.0.71f1', 'Editor', 'Unity.exe');
const LISTEN_S = 25;
let failed = 0;
const check = (ok: boolean, what: string, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}${detail ? `: ${detail}` : ''}`);
  if (!ok) failed++;
};
function ps(script: string, timeoutMs = 5 * 60_000): string {
  const file = path.join(scratch, `step-${Date.now()}.ps1`);
  fs.writeFileSync(file, `$ErrorActionPreference = 'Stop'\n${script}`);
  const r = spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8', timeout: timeoutMs });
  if (r.status !== 0) throw new Error(`powershell exited ${r.status}: ${(r.stderr || r.stdout).trim().slice(-800)}`);
  return r.stdout;
}
const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

console.log(ps(`
Set-NetFirewallProfile -All -Enabled True -DefaultInboundAction Block -NotifyOnListen True
auditpol /set /subcategory:"Filtering Platform Connection" /success:disable /failure:enable | Out-Null
"profiles: $((Get-NetFirewallProfile | ForEach-Object { "$($_.Name) enabled=$($_.Enabled) notify=$($_.NotifyOnListen)" }) -join '; ')"
$src = @'
using System; using System.Net; using System.Net.Sockets; using System.Threading;
public static class P { public static void Main(string[] a) {
  var t = new TcpListener(IPAddress.Any, 0); t.Start();
  var t6 = new TcpListener(IPAddress.IPv6Any, 0); t6.Start();
  var u = new UdpClient(new IPEndPoint(IPAddress.Any, 0));
  Console.WriteLine("listening tcp " + ((IPEndPoint)t.LocalEndpoint).Port + " udp " + ((IPEndPoint)u.Client.LocalEndPoint).Port);
  Thread.Sleep(int.Parse(a[0]) * 1000); } }
'@
$exe = ${q(path.join(scratch, 'listener.exe'))}
Add-Type -TypeDefinition $src -OutputAssembly $exe -OutputType ConsoleApplication
foreach ($p in @(${[...slots, editor, control].map(q).join(', ')})) { New-Item -ItemType Directory -Force -Path (Split-Path -Parent $p) | Out-Null; Copy-Item $exe $p }
# An "allow access" prompt's rule for slot1-1, as Windows leaves one: inbound, any address, outside the install's groups.
New-NetFirewallRule -DisplayName 'finalfactory' -Direction Inbound -Program ${q(slots[1])} -Protocol TCP -Action Allow -Profile Any | Out-Null
# w8248: the rules an install from before w8248 left: slot1-0 and an editor that is gone, from the tailnet and LocalSubnet on every profile.
New-NetFirewallRule -DisplayName 'Final Factory player slot1-0' -Group ${q(`Final Factory player slots ${SUFFIX}`)} -Direction Inbound -Program ${q(slots[0])} -RemoteAddress @('100.64.0.0/10', 'fd7a:115c:a1e0::/48', 'LocalSubnet') -Action Allow -Profile Any | Out-Null
New-NetFirewallRule -DisplayName 'Final Factory Unity editor 6000.0.71f1 (Inbound UDP)' -Group ${q(`Final Factory Unity editors ${SUFFIX}`)} -Direction Inbound -Program ${q(goneEditor)} -Protocol UDP -RemoteAddress @('100.64.0.0/10', 'fd7a:115c:a1e0::/48', 'LocalSubnet') -Action Allow -Profile Any | Out-Null
`));
// The check reads the pre-w8248 slot rule as one on a Public network (drift since w8276's enforce stage), and as half
// a pair (no tailnet-only rule), before the rerun.
const old = parseFirewallCheck(ps(firewallCheckScript([slots[0]], scratch, [], [slots[0]])));
check(!!old && old.public.includes(slots[0]) && old.half.includes(slots[0]), "0. the check reads a pre-w8248 slot rule as taking the home network on a Public network, and as half a pair", JSON.stringify(old && { public: old.public, half: old.half, from: old.from }));
console.log(ps(`& ${q(firewall)} -Root ${q(players)} -Pairs 1 -UnityExe ${q(editor)} -GroupSuffix ${q(SUFFIX)}`).trim());

const rulesOf = (exe: string) =>
  ps(`@(Get-NetFirewallApplicationFilter -Program ${q(exe)} -ErrorAction SilentlyContinue | Get-NetFirewallRule -ErrorAction SilentlyContinue | ForEach-Object {
  "$($_.Direction)|$($_.Action)|$((($_ | Get-NetFirewallAddressFilter).RemoteAddress | ForEach-Object { [string]$_ }) -join ',')|$($_.Group)|$($_.DisplayName)|$([string]$_.Profile)" })`)
    .split(/\r?\n/)
    .filter(Boolean);
// w8248: the tailnet on every profile, the home network on Private and Domain only (a Public network takes the tailnet only).
const TAILNET = ['100.64.0.0/255.192.0.0', 'fd7a:115c:a1e0::/48'].sort().join(',');
const addrs = (r: string) => r.split('|')[2].split(',').sort().join(',');
const prof = (r: string) => r.split('|')[5].split(',').map((x) => x.trim()).sort().join(',');
// The runner's network type: on a Public one, check 5 shows the tailnet rule alone keeps the prompt away there.
console.log(`network profiles: ${ps('@(Get-NetConnectionProfile | ForEach-Object { "$($_.InterfaceAlias)=$($_.NetworkCategory)" }) -join "; "').trim()}`);
const before = new Map([...slots, editor, control].map((e) => [e, rulesOf(e)]));
// The rerun replaced the old rules: no rule for the editor that is gone, and slot1-0's old one (DisplayName without ", home network", Profile Any with LocalSubnet) is not kept beside the new two.
check(!rulesOf(goneEditor).length, '2. the rule of an editor that is gone is removed', rulesOf(goneEditor).join(' ; '));
for (const e of [...slots, editor]) {
  const ours = before.get(e)!.filter((r) => r.split('|')[3].endsWith(SUFFIX));
  const inbound = ours.filter((r) => r.startsWith('Inbound|'));
  const outbound = ours.filter((r) => r.startsWith('Outbound|'));
  const tail = inbound.filter((r) => addrs(r) === TAILNET && prof(r) === 'Any');
  const lan = inbound.filter((r) => addrs(r) === 'LocalSubnet' && prof(r) === 'Domain,Private');
  const n = e === editor ? 2 : 1;
  check(inbound.length === 2 * n && tail.length === n && lan.length === n, `1. ${path.basename(path.dirname(path.dirname(e)))} inbound from the tailnet on every profile and LocalSubnet on Private and Domain only`, inbound.join(' ; '));
  if (e === editor) check(outbound.length === 2 && outbound.every((r) => r.split('|')[2] === 'Any'), '1. the editor\'s outbound from any address', outbound.join(' ; '));
}
check(!before.get(slots[1])!.some((r) => r.split('|')[4] === 'finalfactory'), "2. the prompt's any-address rule on slot1-1 is gone", before.get(slots[1])!.join(' ; '));
const seen = parseFirewallCheck(ps(firewallCheckScript([...slots, editor], scratch, [], [...slots, editor], [editor])));
check(!!seen && !seen.missing.length && !seen.wide.length && !seen.public.length && !seen.half.length, "3. the install's check finds none missing, wide, on a Public network or half a pair", JSON.stringify(seen && { missing: seen.missing, wide: seen.wide, public: seen.public, half: seen.half, from: seen.from }));

const out = ps(`
$t0 = Get-Date
$procs = foreach ($p in @(${[...slots, editor, control].map(q).join(', ')})) { Start-Process -FilePath $p -ArgumentList ${LISTEN_S} -PassThru -WindowStyle Hidden }
$procs | Wait-Process -Timeout ${LISTEN_S + 30}
Start-Sleep -Seconds 3
foreach ($p in @(${[...slots, editor, control].map(q).join(', ')})) {
  $sec = @(Get-WinEvent -FilterHashtable @{ LogName = 'Security'; Id = 5031; StartTime = $t0 } -ErrorAction SilentlyContinue | Where-Object { $_.Message -like "*$p*" }).Count
  $fw = @(Get-WinEvent -FilterHashtable @{ LogName = 'Microsoft-Windows-Windows Firewall With Advanced Security/Firewall'; StartTime = $t0 } -ErrorAction SilentlyContinue | Where-Object { $_.Id -eq 2011 -and $_.Message -like "*$p*" }).Count
  "events|$p|$sec|$fw"
}`, 3 * 60_000);
for (const e of [...slots, editor, control]) {
  const [, , sec, fw] = out.split(/\r?\n/).find((l) => l.startsWith(`events|${e}|`))!.split('|');
  const added = rulesOf(e).filter((r) => !before.get(e)!.includes(r));
  const signals = added.length + Number(sec) + Number(fw);
  const detail = `${added.length} new rule(s)${added.length ? ` (${added.join(' ; ')})` : ''}, Security 5031 ${sec}, firewall 2011 ${fw}`;
  if (e === control) check(signals > 0, '4. the control (no rule) drew the prompt, so this runner shows one', detail);
  else check(signals === 0, `5. ${e === editor ? 'the editor' : path.basename(path.dirname(path.dirname(e)))} drew no prompt`, detail);
}
// 6. w8483: -RemoveGone deletes the prompt rules on a program that is gone, and only those: a rule on a present editor,
// one in an install group, a Block rule and one on port 22 stay, and the install's own rules are untouched.
const goneFf = path.join(scratch, 'gone', 'slot3-0', 'player', 'finalfactory.exe');
const T = 'w8483 e2e';
const ownIds = () => ps(`@(Get-NetFirewallRule -ErrorAction SilentlyContinue | Where-Object { ([string]$_.Group).EndsWith(${q(SUFFIX)}) } | ForEach-Object { $_.Name } | Sort-Object) -join ','`).trim();
const ownBefore = ownIds();
ps(`
New-NetFirewallRule -DisplayName '${T} gone tcp' -Direction Inbound -Program ${q(goneFf)} -Protocol TCP -Action Allow -Profile Any | Out-Null
New-NetFirewallRule -DisplayName '${T} gone udp' -Direction Inbound -Program ${q(goneFf)} -Protocol UDP -Action Allow -Profile Any | Out-Null
New-NetFirewallRule -DisplayName '${T} editor there' -Direction Inbound -Program ${q(editor)} -Protocol TCP -Action Allow -Profile Any | Out-Null
New-NetFirewallRule -DisplayName '${T} gone in a group' -Group 'Final Factory ${T}' -Direction Inbound -Program ${q(goneFf)} -Action Allow -Profile Any | Out-Null
New-NetFirewallRule -DisplayName '${T} gone block' -Direction Inbound -Program ${q(goneFf)} -Action Block -Profile Any | Out-Null
New-NetFirewallRule -DisplayName '${T} gone port 22' -Direction Inbound -Program ${q(goneFf)} -Protocol TCP -LocalPort 22 -Action Allow -Profile Any | Out-Null
`);
const removeOut = ps(`& ${q(firewall)} -Root ${q(players)} -RemoveGone`).trim();
console.log(removeOut);
const left = ps(`@(Get-NetFirewallRule -DisplayName '${T} *' -ErrorAction SilentlyContinue | ForEach-Object { $_.DisplayName })`).split(/\r?\n/).filter(Boolean).sort();
check(left.join(',') === [`${T} editor there`, `${T} gone block`, `${T} gone in a group`, `${T} gone port 22`].sort().join(','), '6. -RemoveGone deleted the two rules on the gone program and kept the present editor\'s, the group\'s, the Block and the port-22 rule', left.join(' ; '));
check(/removed: .*\| w8483 e2e gone tcp \|/.test(removeOut) && /removed: .*\| w8483 e2e gone udp \|/.test(removeOut) && /kept \(port 22, sshd, or its ports unread\): .*w8483 e2e gone port 22/.test(removeOut), '6. it says each rule it removed (id, name, path) and the port-22 one it kept', '');
check(ownIds() === ownBefore && ownBefore.length > 0, "6. the install's own group rules are not emptied or made again (the same rule ids)", `${ownBefore.split(',').length} before`);
ps(`Get-NetFirewallRule -DisplayName '${T} *' -ErrorAction SilentlyContinue | Remove-NetFirewallRule`);

console.log(ps(`& ${q(firewall)} -Root ${q(players)} -Pairs 1 -GroupSuffix ${q(SUFFIX)} -Remove`).trim());
console.log(failed ? `${failed} FAIL` : 'all PASS');
process.exit(failed ? 1 : 0);
