import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { firewallCheckScript, parsePromptRules, type PromptRule } from '../server/agentNode.ts';
import { baselineDrift } from '../shared/machineBaseline.ts';
import { PROMPT_RULES_SHOWN, helperDrift, helperFlags, helperPrograms, parseHelperBaseline, promptRuleOpen, promptRulesLine, promptRulesReport, promptRulesValue } from './helperBaseline.ts';

// w8275 (warn only): the inbound Allow rules outside the install's groups on a finalfactory.exe or Unity.exe, as
// Windows' allow-access prompt leaves them. BEAST's known ones (the ops worker's reads for w8248 and w8424, 2026-12-05):
const RELEASE = 'F:\\ffw\\tools\\unity-release\\6000.3.19f1\\editor\\unity.exe';
const SLOT0 = 'F:\\ffw\\players\\slot0\\player\\finalfactory.exe';
const rydin = (i: number) => `C:\\Users\\rydin\\AppData\\Local\\Temp\\ff-build-${i}\\FinalFactory.exe`;
const BEAST = [
  `prompt there|Private, Public|Any|True|${RELEASE}|Unity Editor`,
  `prompt there|Private, Public|Any|True|${RELEASE}|Unity Editor`,
  `prompt gone|Private|LocalSubnet|True|${SLOT0}|finalfactory`,
  `prompt gone|Public|Any|False|${SLOT0}|finalfactory`,
  ...Array.from({ length: 64 }, (_, i) => `prompt ${i % 2 ? 'gone' : 'there'}|Private|Any|True|${rydin(i)}|finalfactory | copy ${i}`),
];

const rule = (o: Partial<PromptRule>): PromptRule => ({ there: 'there', profile: 'Private', remote: ['LocalSubnet'], enabled: true, program: 'C:\\x\\finalfactory.exe', name: 'x', ...o });

test('w8275: the prompt lines parse with their profile, addresses, state and a rule name holding "|"', () => {
  const rules = parsePromptRules(['sshd none', ...BEAST, 'stale=0'].join('\r\n'));
  assert.equal(rules.length, 68);
  assert.deepEqual(rules[0], { there: 'there', profile: 'Private, Public', remote: ['Any'], enabled: true, program: RELEASE, name: 'Unity Editor' });
  assert.deepEqual([rules[3].there, rules[3].enabled], ['gone', false]);
  assert.equal(rules[4].name, 'finalfactory | copy 0', 'the name keeps its "|"');
  assert.deepEqual(parsePromptRules('prompt unread|||||Access is denied'), [{ there: 'unread', profile: '', remote: [], enabled: false, program: '', name: 'Access is denied' }]);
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
  assert.ok(lines.some((l) => l === `  ${SLOT0} (Private; LocalSubnet; program gone) "finalfactory"`), 'slot0, gone, not open');
  assert.ok(lines.some((l) => l === `  ${SLOT0} (Public; Any; program gone; disabled) "finalfactory"`));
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
  assert.equal(helperFlags(P, undefined, true, 'ok')['install.promptRules'], undefined, 'no read, no value');
  assert.match(promptRulesLine('win32', flags)!, /^Windows-prompt firewall rules \(w8275, warn only: nothing is removed until lothsahn's go\): 68 rules on 66 programs/);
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
  const rules = parsePromptRules('read apps=0 addrs=0 inbound=0\r\nprompt unread|||||the firewall read gave no rules (apps=0 inbound=0): the read was refused or failed\r\nstale=0');
  const v = promptRulesValue(rules);
  assert.equal(v, 'unread: the firewall read gave no rules (apps=0 inbound=0): the read was refused or failed');
  assert.equal(promptRulesLine('win32', { 'install.promptRules': v }), `Windows-prompt firewall rules (w8275): ${v}`);
  assert.equal(promptRulesReport(rules), 'Windows-prompt firewall rules (w8275): could not read them: the firewall read gave no rules (apps=0 inbound=0): the read was refused or failed');
  assert.match(firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true), /if \(-not \$apps\.Count -or -not \$inbound\.Count\) \{ "prompt unread\|/);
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
    ['other', 'C:\\Program Files\\Other\\finalfactory-launcher.exe', '', 'Allow', 'True', 'Any', 'Any'],
  ];
  const mocks = `
function Test-Path { param($LiteralPath) $LiteralPath -notlike '*slot0*' }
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
    { there: 'there', profile: 'Private, Public', remote: ['Any'], enabled: true, program: rules[0][1], name: 'Rule ed1' },
    { there: 'gone', profile: 'Public', remote: ['Any'], enabled: false, program: SLOT0, name: 'Rule s0' },
    { there: 'there', profile: 'Private', remote: ['LocalSubnet'], enabled: true, program: ff, name: 'Rule ff' },
  ]);
  // A read that returns nothing (refused, the runner going on) is unread.
  const empty = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'w8275-')), 'empty.ps1');
  fs.writeFileSync(empty, 'function Get-NetConnectionProfile { param($ErrorAction) }\nfunction Get-NetFirewallApplicationFilter { }\nfunction Get-NetFirewallAddressFilter { }\nfunction Get-NetFirewallRule { param($Direction, $Name) }\n' + firewallCheckScript([], 'F:\\ffw\\tmp', [], [], [], true));
  const e = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', empty], { encoding: 'utf8' });
  fs.rmSync(path.dirname(empty), { recursive: true, force: true });
  assert.equal(e.status, 0, e.stderr);
  assert.match(promptRulesValue(parsePromptRules(e.stdout)), /^unread: the firewall read gave no rules \(apps=0 inbound=0\)/);
});
