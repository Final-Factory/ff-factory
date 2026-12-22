import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { firewallCheckScript, parsePromptRules, type PromptRule } from '../server/agentNode.ts';
import { PROMPT_RULES_MAX, baselineDrift, sanitizeBaseline } from '../shared/machineBaseline.ts';
import { PROMPT_RULES_SHOWN, helperBaselineLine, helperDrift, helperFlags, helperPrograms, parseHelperBaseline, promptRuleOpen, promptRulesLine, promptRulesReport, promptRulesValue } from './helperBaseline.ts';

// w8275 (warn only): the inbound Allow rules outside the install's groups on a finalfactory.exe or Unity.exe, as
// Windows' allow-access prompt leaves them. BEAST's known ones (the ops worker's reads for w8248 and w8424, 2026-12-05):
const RELEASE = 'F:\\ffw\\tools\\unity-release\\6000.3.19f1\\editor\\unity.exe';
const SLOT0 = 'F:\\ffw\\players\\slot0\\player\\finalfactory.exe';
const rydin = (i: number) => `C:\\Users\\rydin\\AppData\\Local\\Temp\\ff-build-${i}\\FinalFactory.exe`;
const BEAST = [
  `prompt there|Private, Public|Any|True|${RELEASE}|TCP Query User{A}${RELEASE}|Unity Editor`,
  `prompt there|Private, Public|Any|True|${RELEASE}|UDP Query User{B}${RELEASE}|Unity Editor`,
  `prompt gone|Private|LocalSubnet|True|${SLOT0}|TCP Query User{C}${SLOT0}|finalfactory`,
  `prompt gone|Public|Any|False|${SLOT0}|UDP Query User{D}${SLOT0}|finalfactory`,
  ...Array.from({ length: 64 }, (_, i) => `prompt ${i % 2 ? 'gone' : 'there'}|Private|Any|True|${rydin(i)}|{r${i}}|finalfactory | copy ${i}`),
];

const rule = (o: Partial<PromptRule>): PromptRule => ({ there: 'there', profile: 'Private', remote: ['LocalSubnet'], enabled: true, program: 'C:\\x\\finalfactory.exe', id: 'x', name: 'x', ...o });

/** The registry stores refused too: the read stays unread. */
const NO_REGISTRY = "function Get-Item { param($LiteralPath, $ErrorAction) throw 'Access is denied.' }";

test('w8275: the prompt lines parse with their profile, addresses, state and a rule name holding "|"', () => {
  const rules = parsePromptRules(['sshd none', ...BEAST, 'stale=0'].join('\r\n'));
  assert.equal(rules.length, 68);
  assert.deepEqual(rules[0], { there: 'there', profile: 'Private, Public', remote: ['Any'], enabled: true, program: RELEASE, id: `TCP Query User{A}${RELEASE}`, name: 'Unity Editor' });
  assert.deepEqual([rules[3].there, rules[3].enabled], ['gone', false]);
  assert.equal(rules[4].name, 'finalfactory | copy 0', 'the name keeps its "|"');
  assert.deepEqual(parsePromptRules('prompt unread||||||Access is denied'), [{ there: 'unread', profile: '', remote: [], enabled: false, program: '', id: '', name: 'Access is denied' }]);
  assert.equal(parsePromptRules(`prompt unknown|Private|unread|True|${rydin(1)}|{u}|x`)[0].there, 'unknown');
  assert.deepEqual(parsePromptRules('ok F:\\a.exe\r\nstale=0'), []);
});

test('w8275: a prompt rule is open when enabled on the Public profile or to any address', () => {
  assert.equal(promptRuleOpen(rule({ profile: 'Private', remote: ['LocalSubnet'] })), false);
  assert.equal(promptRuleOpen(rule({ profile: 'Domain, Private', remote: ['100.64.0.0/10'] })), false);
  assert.equal(promptRuleOpen(rule({ profile: 'Private, Public', remote: ['LocalSubnet'] })), true, 'Public');
  assert.equal(promptRuleOpen(rule({ profile: 'Any', remote: ['LocalSubnet'] })), true, 'Any profile');
  assert.equal(promptRuleOpen(rule({ profile: '', remote: ['LocalSubnet'] })), true, 'an unread profile counts as every profile');
  assert.equal(promptRuleOpen(rule({ profile: '4', remote: ['LocalSubnet'] })), true, 'numeric Public');
  assert.equal(promptRuleOpen(rule({ profile: '3', remote: ['LocalSubnet'] })), false, 'numeric Domain and Private');
  assert.equal(promptRuleOpen(rule({ profile: 'Private', remote: ['Any'] })), true, 'any address');
  assert.equal(promptRuleOpen(rule({ profile: 'Private', remote: [] })), true, 'no address read is any');
  assert.equal(promptRuleOpen(rule({ profile: 'Private', remote: ['unread'] })), false, 'a refused address read is not said open');
  assert.equal(promptRuleOpen(rule({ profile: 'Public', remote: ['Any'], enabled: false })), false, 'a disabled rule lets nothing in');
});

test("w8275: install.promptRules counts BEAST's rules and names the open ones first, the editor's among them", () => {
  const v = promptRulesValue(parsePromptRules(BEAST.join('\n')));
  assert.match(v, /^68 rules on 66 programs, 66 open on Public or to any address, 34 on programs gone: /);
  assert.ok(v.startsWith(`68 rules on 66 programs, 66 open on Public or to any address, 34 on programs gone: ${RELEASE} (Private, Public; Any; OPEN); ${RELEASE} (Private, Public; Any; OPEN); ${rydin(0)} (Private; Any; OPEN); `), 'open first, editors first, then programs on disk');
  assert.ok(v.includes(`${RELEASE} (Private, Public; Any; OPEN)`), "the unity-release editor's rules are named");
  assert.match(v, new RegExp(`; and ${68 - PROMPT_RULES_SHOWN} more \\(the installer's prompt-rules command lists every one\\)$`));
  assert.equal(promptRulesValue([]), 'none');
  assert.equal(promptRulesValue([rule({})]), '1 rule on 1 program, 0 open on Public or to any address, 0 on programs gone: C:\\x\\finalfactory.exe (Private; LocalSubnet)');
  assert.match(promptRulesValue([rule({}), rule({ there: 'unread', name: 'denied' })]), /^1 rule on 1 program, 0 open .*, 1 unread: /);
});

test('w8275: the installer says every rule, open ones first, and that nothing is removed', () => {
  const out = promptRulesReport(parsePromptRules(BEAST.join('\n')));
  const lines = out.split('\n');
  assert.equal(lines.length, 69, 'a head line and one line per rule');
  assert.match(lines[0], /^WARNING: Windows-prompt firewall rules \(w8275, warn only: nothing is removed until lothsahn's go\): 68 rules on 66 programs, 66 open on Public or to any address, 34 on programs gone\.$/);
  assert.ok(lines.some((l) => l === `  ${SLOT0} (Private; LocalSubnet; program gone) "finalfactory" [TCP Query User{C}${SLOT0}]`), 'slot0, gone, not open, with its id');
  assert.ok(lines.some((l) => l === `  ${SLOT0} (Public; Any; program gone; disabled) "finalfactory" [UDP Query User{D}${SLOT0}]`));
  assert.equal(promptRulesReport([rule({ there: 'unknown', remote: ['unread'] })]).split('\n')[1], '  C:\\x\\finalfactory.exe (Private; unread; program not readable) "x" [x]');
  assert.equal(lines.filter((l) => l.includes(RELEASE)).length, 2);
  assert.ok(lines.slice(1, 67).every((l) => l.includes('OPEN')) && !lines.slice(67).some((l) => l.includes('OPEN')), 'open first');
  assert.match(promptRulesReport([]), /: none on a finalfactory\.exe or Unity\.exe/);
});

test('w8275: said on list_machines for a Windows daemon that reads it, never drift and never compared across machines', () => {
  const P = helperPrograms('F:\\ffw', 1, []);
  const base = ['sshd none', 'read apps=1 addrs=1 inbound=1', ...[...P.slots, P.node, ...P.ffu].map((e) => `ok ${e}`), ...[P.node, ...P.ffu].map((e) => `from ${e} 100.64.0.0/10,fd7a:115c:a1e0::/48`), ...P.slots.map((e) => `from ${e} LocalSubnet,100.64.0.0/10,fd7a:115c:a1e0::/48`)];
  const flags = helperFlags(P, parseHelperBaseline([...base, ...BEAST, 'stale=0'].join('\r\n')), true, 'ok');
  assert.match(flags['install.promptRules'], /^68 rules on 66 programs/);
  assert.deepEqual(helperDrift(flags), [], 'warn: not drift');
  assert.equal(helperDrift(flags, 'enforce').filter((d) => d.startsWith('promptRules 68 rules')).length, 1, 'enforce would make it drift');
  assert.equal(helperFlags(P, parseHelperBaseline([...base, 'stale=0'].join('\r\n')), true, 'ok')['install.promptRules'], 'none');
  assert.equal(helperFlags(P, undefined, true, 'ok')['install.promptRules'], 'unread: the firewall read failed', 'a failed read is said');
  assert.match(promptRulesLine('win32', flags)!, /^Windows-prompt firewall rules \(w8275, warn only: this list removes nothing until lothsahn's go; the firewall step still removes such rules on the install's own slot and editor programs, as before\): 68 rules on 66 programs/);
  assert.equal(promptRulesLine('win32', { 'install.promptRules': 'none' }), 'Windows-prompt firewall rules (w8275): none');
  assert.equal(promptRulesLine('win32', {}), undefined, 'an older daemon says nothing');
  assert.equal(promptRulesLine('darwin', { 'install.promptRules': 'none' }), undefined);
  const drift = baselineDrift([
    { id: 'beast', platform: 'win32', baseline: { tools: {}, flags: { 'install.promptRules': flags['install.promptRules'] } } },
    { id: 'lothdesktop', platform: 'win32', baseline: { tools: {}, flags: { 'install.promptRules': 'none' } } },
  ]);
  assert.deepEqual(drift.get('win32') ?? [], [], 'each machine has its own list');
});

test('w8275: a refused firewall read is said unread, never none', () => {
  // Measured on LothDesktop (2026-12-05) from an agent's account: Get-NetFirewallApplicationFilter "Access is denied",
  // and through the worker's runner the script went on to "read apps=0 addrs=0 inbound=0" with exit 0.
  const rules = parsePromptRules('read apps=0 addrs=0 inbound=0\r\nprompt unread||||||the firewall read gave no rules (apps=0 inbound=0): the read was refused or failed\r\nstale=0');
  const v = promptRulesValue(rules);
  assert.equal(v, 'unread: the firewall read gave no rules (apps=0 inbound=0): the read was refused or failed');
  assert.equal(promptRulesLine('win32', { 'install.promptRules': v }), `Windows-prompt firewall rules (w8275): ${v}`);
  assert.equal(promptRulesReport(rules), 'Windows-prompt firewall rules (w8275): could not read them: the firewall read gave no rules (apps=0 inbound=0): the read was refused or failed');
  assert.match(firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true), /if \(-not \$apps\.Count -or -not \$inbound\.Count\) \{ "prompt unread\|/);
});

test("w8275 (review of #2016): the portal keeps the whole value and every key of a Windows daemon's baseline", () => {
  const v = promptRulesValue(parsePromptRules(BEAST.join('\n')));
  assert.ok(v.length <= PROMPT_RULES_MAX, `${v.length} characters`);
  assert.match(v, /; and 56 more \(the installer's prompt-rules command lists every one\)$/, 'the 12 shown fit');
  const many = promptRulesValue(Array.from({ length: 40 }, (_, i) => rule({ program: `C:\\Users\\someone\\${'deep\\'.repeat(30)}${i}\\finalfactory.exe`, remote: ['Any'] })));
  assert.ok(many.length <= PROMPT_RULES_MAX && many.endsWith("more (the installer's prompt-rules command lists every one)"), 'long paths: fewer shown, never cut mid-rule');
  // 57 feature keys and the install keys, install.healDeclined last: none dropped (it was the 65th at the old cap of 64).
  const flags: Record<string, string> = Object.fromEntries(Array.from({ length: 57 }, (_, i) => [`feature.f${i}`, 'on']));
  Object.assign(flags, { 'install.nodeRule': 'tailnet', 'install.slotRules': 'missing 1 of 2', 'install.ffuRules': 'ok', 'install.unityRules': 'ok', 'install.slotFile': 'ok', 'install.portalSsh': 'ok (no sshd)', 'install.promptRules': v, 'install.healDeclined': '2026-12-05' });
  const kept = sanitizeBaseline({ tools: {}, flags })!.flags;
  assert.equal(kept['install.promptRules'], v);
  assert.equal(kept['install.healDeclined'], '2026-12-05');
  assert.match(helperBaselineLine('win32', kept) ?? '', /declined/);
  assert.equal(sanitizeBaseline({ tools: {}, flags: { 'install.slotRules': 'x'.repeat(500) } })!.flags['install.slotRules'].length, 160, 'other values keep their cap');
});

test('w8275: the check says the prompt lines only when asked', () => {
  assert.match(firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true), /"prompt \$there\|/);
  assert.doesNotMatch(firewallCheckScript([], 'F:\\ffw\\tmp'), /"prompt /);
});

test('w8275: the installer reads them unelevated, says them and never fails on a failed read', async () => {
  const { sayPromptRules } = await import('../scripts/worker/worker.ts');
  const said: string[] = [];
  let script = '';
  await sayPromptRules('F:\\ffw\\tmp', async (s) => ((script = s), BEAST.slice(0, 2).join('\r\n') + '\r\nstale=0'), (l) => said.push(l));
  assert.match(script, /"prompt \$there\|/);
  assert.match(said[0], /^WARNING: Windows-prompt firewall rules \(w8275, warn only/);
  await sayPromptRules('F:\\ffw\\tmp', async () => { throw new Error('reading the Windows-prompt firewall rules failed: exit 1'); }, (l) => said.push(l));
  assert.equal(said.at(-1), 'Windows-prompt firewall rules (w8275): could not read them: reading the Windows-prompt firewall rules failed: exit 1');
});

/**
 * The check script run in Windows PowerShell against mocked Get-NetFirewall* cmdlets: only Allow rules outside the
 * install's groups on a finalfactory.exe or Unity.exe are listed, with the program's own case, and gone when not on disk.
 */
test('w8275: the firewall read, run, lists the prompt rules and nothing of the install\'s own', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const ff = 'C:\\Users\\rydin\\Desktop\\Build\\FinalFactory.exe';
  const rules: [string, string, string, string, string, string, string][] = [
    // id, program, group, action, enabled, profile, address
    ['ed1', RELEASE.replace('editor\\unity.exe', 'Editor\\Unity.exe'), '', 'Allow', 'True', 'Private, Public', 'Any'],
    ['s0', SLOT0, '', 'Allow', 'False', 'Public', 'Any'],
    ['ff', ff, '', 'Allow', 'True', 'Private', 'LocalSubnet'],
    ['own', 'F:\\ffw\\players\\slot1-0\\player\\finalfactory.exe', 'Final Factory player slots', 'Allow', 'True', 'Any', '100.64.0.0/10'],
    ['blk', ff, '', 'Block', 'True', 'Public', 'Any'],
    ['unc', '\\\\srv\\share\\finalfactory.exe', '', 'Allow', 'True', 'Private', 'LocalSubnet'],
    ['other', 'C:\\Program Files\\Other\\finalfactory-launcher.exe', '', 'Allow', 'True', 'Any', 'Any'],
  ];
  const mocks = `
function Test-Path { param($LiteralPath) $LiteralPath -notlike '*slot0*' }
function Get-DriveKind { param($d) 'Fixed' }
function Test-Linked { param($d) $false }
function Get-NetConnectionProfile { param($ErrorAction) [pscustomobject]@{ InterfaceAlias = 'Tailscale'; NetworkCategory = 'Private' } }
function Get-NetFirewallApplicationFilter { ${rules.map((r) => `[pscustomobject]@{ InstanceID = '${r[0]}'; Program = '${r[1]}' }`).join('; ')} }
function Get-NetFirewallAddressFilter { ${rules.map((r) => `[pscustomobject]@{ InstanceID = '${r[0]}'; RemoteAddress = '${r[6]}' }`).join('; ')} }
function Get-NetFirewallRule { param($Direction, $Name) ${rules.map((r) => `[pscustomobject]@{ Name = '${r[0]}'; DisplayName = 'Rule ${r[0]}'; Enabled = '${r[4]}'; Action = '${r[3]}'; Group = '${r[2]}'; Profile = '${r[5]}' }`).join('; ')} }
`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8275-'));
  const file = path.join(dir, 'check.ps1');
  fs.writeFileSync(file, mocks + firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true));
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(parsePromptRules(r.stdout), [
    { there: 'there', profile: 'Private, Public', remote: ['Any'], enabled: true, program: rules[0][1], id: 'ed1', name: 'Rule ed1' },
    { there: 'gone', profile: 'Public', remote: ['Any'], enabled: false, program: SLOT0, id: 's0', name: 'Rule s0' },
    { there: 'there', profile: 'Private', remote: ['LocalSubnet'], enabled: true, program: ff, id: 'ff', name: 'Rule ff' },
    { there: 'unknown', profile: 'Private', remote: ['LocalSubnet'], enabled: true, program: '\\\\srv\\share\\finalfactory.exe', id: 'unc', name: 'Rule unc' },
  ]);
  // A read that returns nothing (refused, the runner going on) is unread.
  const empty = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'w8275-')), 'empty.ps1');
  fs.writeFileSync(empty, `function Get-NetConnectionProfile { param($ErrorAction) }\nfunction Get-NetFirewallApplicationFilter { }\nfunction Get-NetFirewallAddressFilter { }\nfunction Get-NetFirewallRule { param($Direction, $Name) }\n${NO_REGISTRY}\n` + firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true));
  const e = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', empty], { encoding: 'utf8' });
  fs.rmSync(path.dirname(empty), { recursive: true, force: true });
  assert.equal(e.status, 0, e.stderr);
  assert.match(promptRulesValue(parsePromptRules(e.stdout)), /^unread: the firewall read gave no rules \(apps=0 inbound=0\)/);
  // Rules and programs read, the address read refused (empty): each rule's addresses unread, never Any (third review of #2016).
  const noAddr = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'w8275-')), 'noaddr.ps1');
  fs.writeFileSync(noAddr, mocks.replace(/function Get-NetFirewallAddressFilter \{[^\n]*\}/, 'function Get-NetFirewallAddressFilter { }') + firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true));
  const a = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', noAddr], { encoding: 'utf8' });
  fs.rmSync(path.dirname(noAddr), { recursive: true, force: true });
  assert.equal(a.status, 0, a.stderr);
  const got = parsePromptRules(a.stdout);
  assert.equal(got.length, 4);
  assert.ok(got.every((x) => x.remote.join() === 'unread'), JSON.stringify(got.map((x) => x.remote)));
  assert.equal(got.filter(promptRuleOpen).map((x) => x.id).join(), 'ed1', 'open only by its Public profile (s0 is disabled)');
});


/**
 * w8462: the cmdlets refused ("Access is denied" on LothDesktop and LothLaptop), the same rules are read from the
 * firewall's registry store: each value's fields become the cmdlets' (profiles joined, no profile Any, no address Any).
 */
test('w8462: a refused cmdlet read falls back to the registry store', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const values: [string, string][] = [
    ['{ed1}', `v2.33|Action=Allow|Active=TRUE|Dir=In|Protocol=6|Profile=Private|Profile=Public|App=${RELEASE}|Name=Unity 6000.3.19f1 Editor|`],
    ['TCP Query User{s0}', `v2.30|Action=Allow|Active=FALSE|Dir=In|Protocol=6|Profile=Public|App=${SLOT0}|Name=finalfactory|`],
    ['{own}', 'v2.33|Action=Allow|Active=TRUE|Dir=In|RA4=100.64.0.0/255.192.0.0|RA6=fd7a:115c:a1e0::/48|App=F:\\ffw\\players\\slot1-0\\player\\finalfactory.exe|Name=Final Factory player slot1-0|EmbedCtxt=Final Factory player slots|'],
    ['{home}', 'v2.33|Action=Allow|Active=TRUE|Dir=In|Profile=Domain|Profile=Private|RA4=LocalSubnet|RA6=LocalSubnet|App=C:\\Games\\FinalFactory.exe|Name=Final Factory|'],
    ['{out}', `v2.33|Action=Allow|Active=TRUE|Dir=Out|App=C:\\Games\\FinalFactory.exe|Name=Out rule|`],
    ['{blk}', 'v2.33|Action=Block|Active=TRUE|Dir=In|Profile=Public|App=C:\\Games\\FinalFactory.exe|Name=Final Factory|'],
  ];
  const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
  const mocks = `
function Test-Path { param($LiteralPath) $LiteralPath -notlike '*slot0*' }
function Get-DriveKind { param($d) 'Fixed' }
function Test-Linked { param($d) $false }
function Get-NetConnectionProfile { param($ErrorAction) throw 'Access is denied.' }
function Get-NetFirewallApplicationFilter { Write-Error 'Access is denied.' -ErrorAction Continue }
function Get-NetFirewallAddressFilter { Write-Error 'Access is denied.' -ErrorAction Continue }
function Get-NetFirewallRule { param($Direction, $Name) Write-Error 'Access is denied.' -ErrorAction Continue }
$fwValues = [ordered]@{ ${values.map(([k, v]) => `${ps(k)} = ${ps(v)}`).join('; ')} }
function Get-Item { param($LiteralPath, $ErrorAction)
  if ($LiteralPath -notlike '*SharedAccess*') { throw 'not there' }
  $o = [pscustomobject]@{}
  $o | Add-Member ScriptMethod GetValueNames { @($fwValues.Keys) }
  $o | Add-Member ScriptMethod GetValue { param($n) $fwValues[$n] }
  $o
}
`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8462-'));
  const file = path.join(dir, 'check.ps1');
  fs.writeFileSync(file, mocks + firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true));
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /^read apps=5 addrs=5 inbound=5 via=registry\r?$/m);
  assert.deepEqual(parsePromptRules(r.stdout), [
    { there: 'there', profile: 'Private, Public', remote: ['Any'], enabled: true, program: RELEASE, id: '{ed1}', name: 'Unity 6000.3.19f1 Editor' },
    { there: 'gone', profile: 'Public', remote: ['Any'], enabled: false, program: SLOT0, id: 'TCP Query User{s0}', name: 'finalfactory' },
    { there: 'there', profile: 'Domain, Private', remote: ['LocalSubnet'], enabled: true, program: 'C:\\Games\\FinalFactory.exe', id: '{home}', name: 'Final Factory' },
  ]);
});

/**
 * w8483: firewall.ps1 -RemoveGone, its region run against stand-in cmdlets (the script itself stops unless elevated).
 * It deletes exactly the rules the reader says gone (port 22 aside), and nothing on a present program, in an install
 * group, of another action or program, or on a path it cannot judge.
 */
test('w8483: -RemoveGone deletes only the rules the reader says gone, never one naming port 22', { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const ps1 = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'firewall.ps1'), 'utf8');
  const region = ps1.slice(ps1.indexOf('# region RemoveGone'), ps1.indexOf('# endregion RemoveGone'));
  assert.ok(region.includes('function Remove-GonePromptRules'), 'the region is in firewall.ps1');
  const gone = 'F:\\ffw\\players\\slot0\\player\\finalfactory.exe';
  const rules: [string, string, string, string, string][] = [
    // id, program, group, action, direction
    ['ed1', RELEASE.replace('editor\\unity.exe', 'Editor\\Unity.exe'), '', 'Allow', 'Inbound'],
    ['s0tcp', gone, '', 'Allow', 'Inbound'],
    ['s0udp', gone.toUpperCase(), '', 'Allow', 'Inbound'],
    ['ued', 'D:\\Old\\slot0\\Editor\\Unity.exe', '', 'Allow', 'Inbound'],
    ['own', gone, 'Final Factory player slots', 'Allow', 'Inbound'],
    ['blk', gone, '', 'Block', 'Inbound'],
    ['out', gone, '', 'Allow', 'Outbound'],
    ['unc', '\\\\srv\\slot0\\finalfactory.exe', '', 'Allow', 'Inbound'],
    ['env', '%USERPROFILE%\\slot0\\finalfactory.exe', '', 'Allow', 'Inbound'],
    ['pct', 'C:\\%GAMES%\\slot0\\finalfactory.exe', '', 'Allow', 'Inbound'],
    ['other', 'F:\\slot0\\finalfactory-launcher.exe', '', 'Allow', 'Inbound'],
    ['g22', gone, '', 'Allow', 'Inbound'],
    ['g2x', gone, '', 'Allow', 'Inbound'],
    ['gpu', gone, '', 'Allow', 'Inbound'],
    ['nodrv', 'Q:\\slot0\\finalfactory.exe', '', 'Allow', 'Inbound'],
    ['rem', 'R:\\slot0\\finalfactory.exe', '', 'Allow', 'Inbound'],
    ['net', 'N:\\slot0\\finalfactory.exe', '', 'Allow', 'Inbound'],
    ['lnk', 'F:\\linked\\slot0\\x\\finalfactory.exe', '', 'Allow', 'Inbound'],
  ];
  const mocks = `
function Test-Path { param($LiteralPath) if ($LiteralPath -like 'Q:*') { return $false } $LiteralPath -notlike '*slot0*' }
function Get-DriveKind { param($d) switch ($d) { 'R:' { 'Removable' } 'N:' { 'Network' } default { 'Fixed' } } }
function Test-Linked { param($d) $d -like '*\\linked' }
function Get-NetConnectionProfile { param($ErrorAction) [pscustomobject]@{ InterfaceAlias = 'Tailscale'; NetworkCategory = 'Private' } }
function Get-NetFirewallApplicationFilter { param($ErrorAction) ${rules.map((r) => `[pscustomobject]@{ InstanceID = '${r[0]}'; Program = '${r[1]}' }`).join('; ')} }
function Get-NetFirewallAddressFilter { ${rules.map((r) => `[pscustomobject]@{ InstanceID = '${r[0]}'; RemoteAddress = 'Any' }`).join('; ')} }
function Get-NetFirewallRule { param($Direction, $Name, $ErrorAction) @(${rules.map((r) => `[pscustomobject]@{ Name = '${r[0]}'; DisplayName = 'Rule ${r[0]}'; Enabled = 'True'; Action = '${r[3]}'; Group = '${r[2]}'; Profile = 'Any'; Direction = '${r[4]}' }`).join('; ')}) | Where-Object { (-not $Direction -or $_.Direction -eq $Direction) -and (-not $Name -or $_.Name -eq $Name) } }
function Get-NetFirewallPortFilter { param([Parameter(ValueFromPipeline)]$InputObject) process {
  switch ($InputObject.Name) { 'g22' { [pscustomobject]@{ LocalPort = @('22'); RemotePort = @('Any') } } 'g2x' { [pscustomobject]@{ LocalPort = @('20-30'); RemotePort = @('Any') } } 'gpu' { throw 'Access is denied.' } default { [pscustomobject]@{ LocalPort = @('Any'); RemotePort = @('Any') } } } } }
function Remove-NetFirewallRule { param([Parameter(ValueFromPipeline)]$InputObject) process { Write-Output "DELETED $($InputObject.Name)" } }
`;
  const say = 'function Say([string]$text) { Write-Output $text }';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w8483-'));
  const run = (name: string, body: string) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, body);
    return spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
  };
  const rm = run('remove.ps1', `${mocks}\n${say}\n${region}\nRemove-GonePromptRules\n`);
  const read = run('read.ps1', mocks + firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true));
  // Nothing read at all: it refuses, removing nothing.
  const noApps = mocks.replace(/function Get-NetFirewallApplicationFilter \{[^\n]*\}/, 'function Get-NetFirewallApplicationFilter { param($ErrorAction) }');
  const none = run('none.ps1', `${noApps}\n${say}\n${region}\nRemove-GonePromptRules\n`);
  // One delete refused: the others still go, each said, and the run fails naming the count.
  const oneFails = mocks.replace(/function Remove-NetFirewallRule \{[^\n]*\}/, `function Remove-NetFirewallRule { param([Parameter(ValueFromPipeline)]$InputObject) process { if ($InputObject.Name -eq 's0udp') { throw 'The rule is locked.' } Write-Output "DELETED $($InputObject.Name)" } }`);
  const fails = run('fails.ps1', `${oneFails}\n${say}\n${region}\nRemove-GonePromptRules\n`);
  fs.rmSync(dir, { recursive: true, force: true });
  assert.equal(rm.status, 0, rm.stderr);
  const deleted = [...rm.stdout.matchAll(/^DELETED (\S+)/gm)].map((x) => x[1]);
  assert.deepEqual(deleted, ['s0tcp', 's0udp', 'ued'], rm.stdout);
  assert.match(rm.stdout, /removed: s0tcp \| Rule s0tcp \| F:\\ffw\\players\\slot0\\player\\finalfactory\.exe/);
  for (const id of ['g22', 'g2x', 'gpu']) assert.match(rm.stdout, new RegExp(`kept \\(port 22, sshd, or its ports unread\\): ${id} `));
  assert.match(rm.stdout, /OK: removed 3 Windows-prompt rule\(s\) on programs that are gone \(w8483\); kept 11 /);
  // The same choice as the reader the person reviewed: its gone rules are the deleted ones, plus the port-22 ones kept.
  assert.equal(read.status, 0, read.stderr);
  const said = parsePromptRules(read.stdout);
  assert.deepEqual(said.filter((x) => x.there === 'gone').map((x) => x.id).sort(), [...deleted, 'g22', 'g2x', 'gpu'].sort());
  assert.deepEqual(said.filter((x) => x.there === 'unknown').map((x) => x.id).sort(), ['env', 'lnk', 'net', 'nodrv', 'pct', 'rem', 'unc']);
  assert.notEqual(none.status, 0);
  assert.doesNotMatch(none.stdout, /DELETED/);
  assert.notEqual(fails.status, 0);
  assert.deepEqual([...fails.stdout.matchAll(/^DELETED (\S+)/gm)].map((x) => x[1]), ['s0tcp', 'ued'], fails.stdout);
  assert.match(fails.stdout, /NOT removed \(The rule is locked\.\): s0udp /);
  assert.match(`${fails.stdout}${fails.stderr}`, /removed 2, could not remove 1/);
});
