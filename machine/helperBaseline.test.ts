import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HELPER_KEYS, helperBaselineLine, helperBaselineScript, helperDrift, helperDriftLine, helperFlags, helperHealSetting, helperPrograms, parseHelperBaseline, readHelperBaseline, readUnixHelpers, slotFileState, unixSlotConfig, winSlotConfig } from './helperBaseline.ts';
import { helperFlagsFor, installFlags, resetHelperFlags } from './baseline.ts';

const ROOT = 'F:\\ffw';
const P = helperPrograms(ROOT, 2, ['C:\\Program Files\\Unity\\Hub\\Editor\\6000.0.1f1\\Editor\\Unity.exe']);

/**
 * firewallCheckScript's answer for P: every program ok and narrow (the node and ffu-server read as the tailnet, the slots
 * and editors as the tailnet and LocalSubnet), unless named. `home` gives the wide slots' and editors' addresses (w6948).
 */
function answer(o: { sshd?: string; missing?: string[]; wide?: string[]; home?: string } = {}): string {
  const all = [...P.slots, P.node, ...P.ffu, ...P.unity];
  const has = (l: string[] | undefined, e: string) => (l ?? []).includes(e);
  return [
    o.sshd === undefined ? 'sshd none' : `sshd ${o.sshd}`,
    'read apps=10 addrs=10 inbound=10',
    ...all.map((e) => (has(o.missing, e) ? `missing ${e}` : `ok ${e}`)),
    ...[P.node, ...P.ffu].filter((e) => !has(o.missing, e)).map((e) => `from ${e} ${has(o.wide, e) ? 'Any' : '100.64.0.0/10,fd7a:115c:a1e0::/48'}`),
    ...[...P.slots, ...P.unity].filter((e) => !has(o.missing, e)).map((e) => `from ${e} ${has(o.wide, e) ? (o.home ?? 'Any') : 'LocalSubnet,100.64.0.0/255.192.0.0,fd7a:115c:a1e0::/48'}`),
    ...(o.wide ?? []).map((e) => `wide ${e}`),
    'stale=0',
  ].join('\r\n');
}

test('helperHealSetting: unset and on are on (the default since w6913), off is kept, anything else is warn', () => {
  assert.equal(helperHealSetting('off'), 'off');
  assert.equal(helperHealSetting('warn'), 'warn');
  for (const v of [undefined, null, 'on']) assert.equal(helperHealSetting(v), 'on');
  for (const v of ['enforce', true, 1, 'OFF', 'Warn', 'On', '']) assert.equal(helperHealSetting(v), 'warn');
});

test('helperPrograms: both players of each pair, the agent node, ffu-server and the editors, as firewall.ps1 names them', () => {
  assert.equal(P.slots.length, 4);
  assert.match(P.slots[0], /players[\\/]slot1-0[\\/]player[\\/]finalfactory\.exe$/);
  assert.match(P.slots[3], /players[\\/]slot2-1[\\/]player[\\/]finalfactory\.exe$/);
  assert.match(P.node, /tools[\\/]node[\\/]node\.exe$/);
  assert.ok(P.ffu.length > 0);
});

test('helperBaselineScript: asks for sshd, then checks every program with the node and ffu-server tailnet only', () => {
  const s = helperBaselineScript(P, `${ROOT}\\tmp`);
  // w6948: the slots and the editors are checked for the tailnet and the home network.
  assert.ok(s.includes(`foreach ($e in @(${[...P.slots, ...P.unity].map((e) => `'${e}'`).join(', ')})) {`), s);
  assert.ok(s.includes("$homeNet = @('100.64.0.0/255.192.0.0', '100.64.0.0/10', 'fd7a:115c:a1e0::/48', 'LocalSubnet')"), s);
  assert.match(s, /^try \{ \$s = Get-Service -Name sshd/);
  for (const e of [...P.slots, P.node, ...P.ffu, ...P.unity]) assert.ok(s.includes(`'${e}'`), e);
  // Read only: nothing in it makes, removes or changes a rule.
  assert.doesNotMatch(s, /New-NetFirewallRule|Remove-NetFirewallRule|Set-NetFirewallRule|Set-Content|Out-File/);
});

test('helperFlags: a machine as the installer leaves it is ok on every key', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ sshd: 'Running' })), true, 'ok');
  assert.deepEqual(flags, { 'install.nodeRule': 'tailnet', 'install.slotRules': 'ok', 'install.ffuRules': 'ok', 'install.unityRules': 'ok', 'install.slotFile': 'ok', 'install.portalSsh': 'ok (recorded in root.json)', 'install.promptRules': 'none' });
  assert.deepEqual(helperDrift(flags), []);
  assert.equal(helperDriftLine(helperDrift(flags), 'warn'), undefined);
  assert.equal(helperBaselineLine('win32', flags), undefined);
});

test('w8276 enforce stage: slot and editor rules that take the home network on a Public network are drift', async () => {
  // Every Windows worker before w8248 (LothLaptop measured in w8249): one rule, LocalSubnet with the tailnet, Profile Any.
  // The read says it public, and half a pair too (no tailnet-only rule on every profile).
  const old = [...P.slots, P.unity[0]];
  const out = answer({ sshd: 'Running' }).replace('stale=0', [...old.map((e) => `public ${e}`), ...old.map((e) => `half ${e}`)].join('\r\n') + '\r\nstale=0');
  const flags = helperFlags(P, parseHelperBaseline(out), true, 'ok');
  // No count: every machine still on it reads the same, so it is no cross-machine noise (review of #1972).
  assert.equal(flags['install.slotRules'], 'home network on public networks', 'public is said before half a pair');
  assert.equal(flags['install.unityRules'], 'home network on public networks');
  assert.deepEqual(helperDrift(flags), ['slotRules home network on public networks', 'unityRules home network on public networks'], "lothsahn's go (w8276): the heal asks its one prompt");
  assert.match(helperBaselineLine('win32', flags)!, /^helpers off the baseline \(w6913\): slotRules home network on public networks, unityRules home network on public networks$/);
  // helper_heal warn's or off's hold reads it in the drift, so a held machine is not narrowed by an update; on narrows it.
  const { warnHoldsFirewall, isNewlyMissing, helperHealDecision } = await import('../scripts/worker/helperAsks.ts');
  assert.match(warnHoldsFirewall(true, 'warn', helperDrift(flags))!, /slotRules home network on public networks/);
  assert.match(warnHoldsFirewall(true, 'off', helperDrift(flags))!, /unityRules home network on public networks/);
  assert.equal(warnHoldsFirewall(true, 'on', helperDrift(flags)), undefined, 'on (the default) narrows it');
  // An unattended update over the link with helper_heal on asks its one prompt on the desktop.
  const ask = helperHealDecision({ update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: helperDrift(flags), declined: undefined });
  assert.deepEqual([ask.run, ask.run && ask.onDesktop], [true, true]);
  // Declined once: asked again only when something new is missing.
  const declined = { at: '2026-12-05T00:00:00Z', why: 'declined', items: helperDrift(flags) };
  assert.equal(helperHealDecision({ update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: helperDrift(flags), declined }).run, false);
  // A missing rule beside them (a new sandbox, an editor installed since) keeps the note, so the hold still sees the
  // rules its rebuild would narrow (second review of #1972).
  const gap = answer({ sshd: 'Running', missing: [P.slots[3], P.unity[0]] }).replace('stale=0', [...P.slots.slice(0, 3)].map((e) => `public ${e}`).join('\r\n') + '\r\nstale=0');
  const gapFlags = helperFlags(P, parseHelperBaseline(gap), true, 'ok');
  assert.equal(gapFlags['install.slotRules'], 'missing 1 of 4 (home network on public networks)');
  assert.equal(gapFlags['install.unityRules'], 'missing 1 of 1', 'no public rule: no note');
  assert.match(warnHoldsFirewall(true, 'warn', helperDrift(gapFlags))!, /slotRules missing 1 of 4 \(home network/);
  assert.equal(isNewlyMissing('slotRules missing 1 of 4 (home network on public networks)', ['slotRules missing 2 of 4 (home network on public networks)']), false, 'fewer missing is not new');
  assert.equal(isNewlyMissing('slotRules missing 2 of 4 (home network on public networks)', ['slotRules missing 1 of 4']), true, 'more missing is new');
  // The rules alone after a declined prompt that also had one missing: fewer, not new; and the reverse is new.
  assert.equal(isNewlyMissing('slotRules home network on public networks', ['slotRules missing 1 of 4 (home network on public networks)']), false);
  assert.equal(isNewlyMissing('slotRules missing 1 of 4 (home network on public networks)', ['slotRules home network on public networks']), true);
  // w8386: blocked is counted against an earlier blocked (review of #2002)
  assert.equal(isNewlyMissing('unityRules blocked by a Windows rule 1 of 3', ['unityRules blocked by a Windows rule 2 of 3']), false, 'fewer blocked is not new');
  assert.equal(isNewlyMissing('unityRules blocked by a Windows rule 2 of 3', ['unityRules blocked by a Windows rule 1 of 3']), true, 'more blocked is new');
  assert.equal(isNewlyMissing('unityRules blocked by a Windows rule 1 of 3', ['unityRules missing 1 of 3']), false, 'blocked after the same missing is not new');
  assert.equal(isNewlyMissing('unityRules blocked by a Windows rule 2 of 3', ['unityRules missing 1 of 3']), true, 'more is new');
  assert.equal(isNewlyMissing('nodeRule blocked by a Windows rule', ['nodeRule missing']), false, 'the node: blocked after missing is not new');
  assert.equal(isNewlyMissing('nodeRule missing', ['nodeRule blocked by a Windows rule']), false);
  assert.equal(isNewlyMissing('slotRules home network on public networks', ['slotRules home network on public networks']), false);
  assert.equal(isNewlyMissing('slotRules home network on public networks', ['nodeRule any address']), true, 'a warn-stage decline never named it');
  // An open rule is still said first.
  const wide = answer({ sshd: 'Running', wide: [P.slots[0]] }).replace('stale=0', `public ${P.slots[0]}\r\nstale=0`);
  assert.equal(helperFlags(P, parseHelperBaseline(wide), true, 'ok')['install.slotRules'], 'any address 1 of 4');
});

test('w8276: a slot or editor with only half of its pair is drift, which no hold keeps (the rebuild narrows nothing)', async () => {
  // Third review of #1972: an install that failed between the two rules left one; the read said every allow rule fine.
  const out = answer({ sshd: 'Running' }).replace('stale=0', `half ${P.slots[1]}\r\nhalf ${P.unity[0]}\r\nstale=0`);
  const flags = helperFlags(P, parseHelperBaseline(out), true, 'ok');
  assert.equal(flags['install.slotRules'], 'half a pair 1 of 4');
  assert.equal(flags['install.unityRules'], 'half a pair 1 of 1');
  assert.deepEqual(helperDrift(flags), ['slotRules half a pair 1 of 4', 'unityRules half a pair 1 of 1']);
  const { warnHoldsFirewall } = await import('../scripts/worker/helperAsks.ts');
  assert.equal(warnHoldsFirewall(true, 'warn', helperDrift(flags)), undefined, 'the rebuild only adds the missing half');
  // Declined for one half a pair: the same, or fewer, after a sandbox is removed is not new; more is (review of #1989).
  const { isNewlyMissing } = await import('../scripts/worker/helperAsks.ts');
  assert.equal(isNewlyMissing('slotRules half a pair 1 of 6', ['slotRules half a pair 1 of 8']), false);
  assert.equal(isNewlyMissing('slotRules half a pair 2 of 8', ['slotRules half a pair 1 of 8']), true);
  assert.equal(isNewlyMissing('slotRules half a pair 1 of 8', ['slotRules missing 1 of 8']), true, 'another kind is new');
  // A read from a daemon before w8276 has no half lines: as before.
  assert.equal(helperFlags(P, parseHelperBaseline(answer({ sshd: 'Running' })), true, 'ok')['install.slotRules'], 'ok');
});

test('helperFlags: BEAST, LothDesktop and LothLaptop as measured (w6912, w6915, w6916): the node rule open to any address', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ sshd: 'Running', wide: [P.node] })), true, 'ok');
  assert.equal(flags['install.nodeRule'], 'any address');
  assert.deepEqual(helperDrift(flags), ['nodeRule any address']);
  assert.match(helperBaselineLine('win32', flags)!, /^helpers off the baseline \(w6913\): nodeRule any address$/);
  // A declined heal stays on the card (lothsahn: "if declined, don't ask again until something new is missing").
  assert.match(helperBaselineLine('win32', { ...flags, 'install.healDeclined': '2026-11-28' })!, /nodeRule any address; the heal's administrator step was declined, failed or left this off on 2026-11-28, and it asks again only when something new is missing \(machine_update helper_heal off silences it\)$/);
});

test('helperFlags: a join whose prompt was declined: no rules, no slot config, an sshd without the key', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ sshd: 'Running', missing: [...P.slots, P.node, ...P.ffu, ...P.unity] })), false, 'missing');
  assert.equal(flags['install.nodeRule'], 'missing');
  assert.equal(flags['install.slotRules'], 'missing 4 of 4');
  assert.equal(flags['install.ffuRules'], `missing ${P.ffu.length} of ${P.ffu.length}`);
  assert.equal(flags['install.unityRules'], 'missing 1 of 1');
  assert.equal(flags['install.slotFile'], 'missing');
  assert.equal(flags['install.portalSsh'], 'missing (sshd runs, no key)');
  assert.equal(helperDrift(flags).length, 6);
});

test('helperFlags: a stopped OpenSSH Server gets no key, as the installer gives none (w6913 review: else every update asks)', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ sshd: 'Stopped' })), false, 'ok');
  assert.equal(flags['install.portalSsh'], 'ok (no sshd)');
  assert.ok(!helperDrift(flags).some((d) => d.startsWith('portalSsh')));
});

test('helperFlags: no OpenSSH Server is on the baseline (the key goes only where an sshd runs); no editors is ok', () => {
  const p = helperPrograms(ROOT, 1, []);
  const flags = helperFlags(p, parseHelperBaseline(answer({}).replace(/^ok .*Unity\.exe$/m, '')), false, 'ok');
  assert.equal(flags['install.portalSsh'], 'ok (no sshd)');
  assert.equal(flags['install.unityRules'], 'ok');
  assert.deepEqual(helperDrift(flags), []);
});

test('helperFlags: an unreadable firewall is said so on every rule, never read as ok', () => {
  assert.equal(parseHelperBaseline('Get-NetFirewallRule: access denied'), undefined);
  const flags = helperFlags(P, undefined, true, undefined);
  assert.equal(flags['install.nodeRule'], 'unread');
  assert.equal(flags['install.slotRules'], 'unread');
  assert.equal('install.slotFile' in flags, false);
  assert.deepEqual(helperDrift(flags), ['nodeRule unread', 'slotRules unread', 'ffuRules unread', 'unityRules unread']);
});

test('helperFlags: a program the read did not answer for is unread, never ok; a tailnet rule whose addresses were not read is unread (w6913 review)', () => {
  const none = helperFlags(P, parseHelperBaseline('sshd none\nstale=0'), false, 'ok');
  assert.equal(none['install.nodeRule'], 'unread');
  assert.equal(none['install.slotRules'], 'unread 4 of 4');
  assert.equal(none['install.ffuRules'], `unread ${P.ffu.length} of ${P.ffu.length}`);
  assert.equal(helperDriftLine(helperDrift(none).filter((d) => d.includes('unread')), 'warn')!.includes('could not read what the installer gives'), true);
  // The rules are there, but the node's addresses came back unreadable. The script's catch then prints "wide" and
  // "from <path> unread: ..." (server/agentNode.ts): unread, not "any address" (the re-review's nit).
  const noFrom = answer({ sshd: 'Running' }).replace(new RegExp(`^from ${P.node.replace(/\\/g, '\\\\')} .*$`, 'm'), `wide ${P.node}\r\nfrom ${P.node} unread: access denied`);
  assert.equal(helperFlags(P, parseHelperBaseline(noFrom), true, 'ok')['install.nodeRule'], 'unread');
  const ffuFailed = answer({}).replace(new RegExp(`^from ${P.ffu[0].replace(/\\/g, '\\\\')} .*$`, 'm'), `wide ${P.ffu[0]}\r\nfrom ${P.ffu[0]} unread: x`);
  assert.equal(helperFlags(P, parseHelperBaseline(ffuFailed), true, 'ok')['install.ffuRules'], `unread 1 of ${P.ffu.length}`);
});

test('w6948 enforce: slot and editor rules wider than the tailnet and the home network are drift, which the heal narrows', () => {
  // A worker before its first update with the enforce stage (firewall.ps1 made them from any address).
  const wide = helperFlags(P, parseHelperBaseline(answer({ wide: [...P.slots, ...P.unity] })), true, 'ok');
  assert.equal(wide['install.slotRules'], `any address ${P.slots.length} of ${P.slots.length}`);
  assert.equal(wide['install.unityRules'], 'any address 1 of 1');
  assert.deepEqual(helperDrift(wide), [`slotRules any address ${P.slots.length} of ${P.slots.length}`, 'unityRules any address 1 of 1'], "firewall.ps1 makes them narrowed now, so the heal's remake fixes it");
  assert.match(helperBaselineLine('win32', wide)!, /^helpers off the baseline \(w6913\): slotRules any address 4 of 4, unityRules any address 1 of 1$/);
  assert.match(helperDriftLine(helperDrift(wide), 'warn')!, /slotRules any address 4 of 4/);
  // A LAN range beside the tailnet is not LocalSubnet: wide too.
  assert.equal(helperFlags(P, parseHelperBaseline(answer({ wide: [P.slots[0]], home: '192.168.1.0/255.255.255.0,100.64.0.0/255.192.0.0' })), true, 'ok')['install.slotRules'], `any address 1 of ${P.slots.length}`);
  // Narrowed (the enforce stage): ok, nothing said.
  const narrow = helperFlags(P, parseHelperBaseline(answer({})), true, 'ok');
  assert.deepEqual([narrow['install.slotRules'], narrow['install.unityRules'], helperDrift(narrow)], ['ok', 'ok', []]);
  // A missing rule beside open ones: the open ones are said (w6913 fifth review), since the heal's rebuild for the missing
  // one narrows them too, and helper_heal warn's hold reads these words. Both are drift the heal fixes.
  const gone = helperFlags(P, parseHelperBaseline(answer({ missing: [P.slots[0]], wide: P.slots.slice(1) })), true, 'ok');
  assert.deepEqual(helperDrift(gone), [`slotRules any address ${P.slots.length - 1} of ${P.slots.length}`]);
  // A slot whose addresses were not read is unread, never ok.
  assert.equal(helperFlags(P, parseHelperBaseline(answer({}).replace(/^from .*slot1-0.*$/m, '')), true, 'ok')['install.slotRules'], `unread 1 of ${P.slots.length}`);
});

test('helperFlags: an ffu-server rule open to any address is drift', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ wide: [P.ffu[0]] })), true, 'ok');
  assert.equal(flags['install.ffuRules'], `any address 1 of ${P.ffu.length}`);
});

test('w6913 (fifth review): an open rule is said before a missing one beside it, so helper_heal warn holds the rebuild', async () => {
  const { warnHoldsFirewall } = await import('../scripts/worker/helperAsks.ts');
  // One ffu-server rule missing, another open to any address: the open one is named.
  const ffu = helperFlags(P, parseHelperBaseline(answer({ missing: [P.ffu[1]], wide: [P.ffu[0]] })), true, 'ok');
  assert.equal(ffu['install.ffuRules'], `any address 1 of ${P.ffu.length}`);
  assert.match(warnHoldsFirewall(true, 'warn', helperDrift(ffu))!, /ffuRules any address/);
  // The node with a Block (missing) and an "allow access" Allow from any address (wide) read at once.
  const raw = answer({ wide: [P.node] }).replace(`ok ${P.node}`, `missing ${P.node}`);
  const node = helperFlags(P, parseHelperBaseline(raw), true, 'ok');
  assert.equal(node['install.nodeRule'], 'any address');
  assert.match(warnHoldsFirewall(true, 'warn', helperDrift(node))!, /nodeRule any address/);
  // A slot rule from any address (every Windows worker before w6948's enforce stage): the rebuild narrows it too.
  const slot = helperFlags(P, parseHelperBaseline(answer({ wide: [P.slots[0]] })), true, 'ok');
  assert.match(warnHoldsFirewall(true, 'warn', helperDrift(slot))!, /slotRules any address 1 of/);
  assert.equal(warnHoldsFirewall(true, 'on', helperDrift(slot)), undefined, 'on (the default) narrows it');
  assert.match(warnHoldsFirewall(true, 'off', ['unityRules unread 1 of 1'])!, /unityRules unread/, 'an editor rule not read holds it too');
  // The tools run's repair asks the same hold before it reaches its rebuild (w6913 review of the w6948 merge).
  const src = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'worker.ts'), 'utf8');
  const repair = src.slice(src.indexOf('export async function firewallRepair('));
  const at = (s: string) => repair.indexOf(s);
  assert.ok(at("const held = heal !== 'on' ? warnHoldsFirewall(true, heal, await helperDriftNow(l, m))") > 0, 'firewallRepair asks the hold');
  assert.ok(src.includes("warnHoldsFirewall(true, healSet, await helperDriftNow(l, m))"), "the update's hold reads the drift, w8248's rules in it (w8276)");
  assert.ok(at("const held = heal !== 'on'") < at('if (!elevated()) return say(`WARNING: Windows Firewall: ${what}'), 'before the rebuild');
  // Only missing: rebuilt as before (made tailnet only, nothing narrowed).
  assert.equal(warnHoldsFirewall(true, 'warn', helperDrift(helperFlags(P, parseHelperBaseline(answer({ missing: [P.ffu[1], P.node] })), true, 'ok'))), undefined);
});

test('slotFileState: ok for this root and pair count (any case, a BOM), stale for another, missing when absent', () => {
  const file = (body: string) => () => body;
  assert.equal(slotFileState('x', ROOT, 2, file('\uFEFF{"root":"f:\\\\FFW\\\\players","layout":"sandbox-pairs","count":2}')), 'ok');
  assert.equal(slotFileState('x', ROOT, 3, file('{"root":"F:\\\\ffw\\\\players","count":2}')), 'stale');
  assert.equal(slotFileState('x', ROOT, 2, file('{"root":"V:\\\\ffw\\\\players","count":2}')), 'stale');
  assert.equal(slotFileState('x', ROOT, 2, file('not json')), 'stale');
  assert.equal(slotFileState('x', ROOT, 2, file('null')), 'stale', 'a JSON null does not throw (w6913 review)');
  assert.equal(slotFileState('x', ROOT, 2, file('7')), 'stale');
  const gone = () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  assert.equal(slotFileState('x', ROOT, 2, gone), 'missing');
  assert.equal(winSlotConfig({ ProgramData: 'D:\\PD' }), 'D:\\PD\\FinalFactory\\player-slots.json');
});

test('helperDriftLine: warn says nothing changed; on says the next update heals it, or what the heal did; off says nothing', () => {
  assert.match(helperDriftLine(['nodeRule any address'], 'warn')!, /^WARNING: helper baseline \(w6913\): this machine is off .*: nodeRule any address\. Nothing was changed \(helper_heal warn; .*\)\. Silence: machine_update helper_heal off\.$/);
  assert.match(helperDriftLine(['slotFile missing'], 'on')!, /slotFile missing\. Nothing was changed here; the next update heals it\./);
  assert.match(helperDriftLine(['slotFile missing'], 'on', 'Its prompt was declined.')!, /slotFile missing\. Its prompt was declined\. Silence/);
  assert.match(helperDriftLine(['nodeRule unread'], 'on')!, /could not read what the installer gives/);
  assert.equal(helperDriftLine(['slotFile missing'], 'off'), undefined);
});

test("helperBaselineLine: only a Windows daemon that reads the machine; an older one's root.json counts are not drift", () => {
  assert.equal(helperBaselineLine('win32', { 'install.firewallGroups': '0', 'install.portalSsh': 'no' }), undefined);
  assert.equal(helperBaselineLine('darwin', { 'install.nodeRule': 'missing' }), undefined);
  assert.deepEqual(helperDrift({ 'install.firewallGroups': '0', 'flag.x': 'y' }), []);
  assert.equal(HELPER_KEYS.length, 6);
});

test('readHelperBaseline: off Windows reads nothing; a failed read is unread; a test install skips the slot config', async () => {
  let ran = 0;
  assert.deepEqual(await readHelperBaseline({ root: ROOT, pairs: 2, key: true, ps: async () => (ran++, ''), platform: 'darwin' }), {});
  assert.equal(ran, 0);
  const failed = await readHelperBaseline({ root: ROOT, pairs: 2, key: true, ps: async () => Promise.reject(new Error('no powershell')), platform: 'win32', unity: [], read: () => '{}' });
  assert.equal(failed['install.nodeRule'], 'unread');
  assert.equal(failed['install.slotFile'], 'stale');
  const suffixed = await readHelperBaseline({ root: ROOT, pairs: 2, key: true, ps: async () => answer({ sshd: 'Running' }), platform: 'win32', unity: P.unity, suffix: 'w1596-test', read: () => '{}' });
  assert.equal('install.slotFile' in suffixed, false);
  assert.equal(suffixed['install.nodeRule'], 'tailnet');
});

test("installFlags: Windows reads the machine with root.json's pairs and key; a Mac or Linux PC reads its own (w6913)", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'helper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'root.json'), JSON.stringify({ slots: 3, outside: [{ kind: 'firewall-group', name: 'Final Factory player slots' }] }));
  let script = '';
  const win = await installFlags(root, 'win32', async (s) => ((script = s), 'sshd none\nstale=0'));
  assert.ok(script.includes('slot3-1'), 'reads all three pairs');
  assert.equal(win['install.portalSsh'], 'ok (no sshd)');
  assert.equal(win['install.slotRules'], 'unread 6 of 6', 'no ok line for a slot: unread, not ok');
  const mac = await installFlags(root, 'darwin', async () => assert.fail('no PowerShell off Windows'));
  // This root lists no slot config, as a test install's does not: not judged on it. The key's answer is this computer's.
  assert.equal(mac['install.slotFile'], 'ok (a test install makes none)');
  assert.match(mac['install.portalSsh'], /^(ok \(no sshd\)|missing \(sshd runs, no key\)|unread)$/);
  assert.equal('install.firewallGroups' in mac, false);
  assert.deepEqual(await installFlags(root, 'freebsd', async () => ''), { 'install.firewallGroups': '1', 'install.portalSsh': 'no' }, 'any other OS: root.json');
  assert.deepEqual(await installFlags(undefined, 'win32', async () => ''), {});
});

// POSIX paths through path.join: on Windows they come back with backslashes (w8914: the nightly whole-suite run).
test('readUnixHelpers: a Mac or Linux install is read from the machine: the slot config and the key where an sshd runs (w6913)', { skip: process.platform === 'win32' }, async () => {
  const home = '/Users/w';
  const cfg = unixSlotConfig(home);
  assert.equal(cfg, '/Users/w/.config/finalfactory/player-slots.json');
  const keys = '/Users/w/.ssh/authorized_keys';
  const files: Record<string, string> = {
    '/r/root.json': JSON.stringify({ slots: 2, outside: [{ kind: 'file', name: cfg }, { kind: 'authorized-key', name: keys, note: 'AAAAblob' }] }),
    [cfg]: JSON.stringify({ root: '/r/players', layout: 'sandbox-pairs', count: 2 }),
    [keys]: 'ssh-ed25519 AAAAother x\nssh-ed25519 AAAAblob portal\n',
  };
  const read = (f: string) => {
    if (f in files) return files[f];
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  const at = (over: Record<string, string>, sshd: boolean | 'throw') =>
    readUnixHelpers({ root: '/r', pairs: 2, platform: 'darwin', home, read: (f) => (f in over ? over[f] : read(f)), sshd: async () => (sshd === 'throw' ? Promise.reject(new Error('x')) : sshd), gamePorts: () => undefined });
  assert.deepEqual(await at({}, true), { 'install.slotFile': 'ok', 'install.portalSsh': 'ok' });
  assert.deepEqual(helperDrift(await at({}, true)), []);
  // Remote Login off: never turned on, so no key is ok.
  assert.equal((await at({ [keys]: '' }, false))['install.portalSsh'], 'ok (no sshd)');
  // Remote Login on and the key gone (a person's edit): off the baseline; the next update writes it back, no prompt.
  assert.equal((await at({ [keys]: 'ssh-ed25519 AAAAother x\n' }, true))['install.portalSsh'], 'missing (sshd runs, no key)');
  assert.equal((await at({}, 'throw'))['install.portalSsh'], 'unread');
  // A commented-out key is no key (as the installer's writer reads the file), nor is the blob inside another word.
  assert.equal((await at({ [keys]: '# ssh-ed25519 AAAAblob portal\n' }, true))['install.portalSsh'], 'missing (sshd runs, no key)');
  assert.equal((await at({ [keys]: 'ssh-ed25519 AAAAblobX portal\n' }, true))['install.portalSsh'], 'missing (sshd runs, no key)');
  assert.equal((await at({ [keys]: 'from="100.64.0.0/10" ssh-ed25519 AAAAblob portal\n' }, true))['install.portalSsh'], 'ok', 'after options');
  // A key file that cannot be read is unread, never missing; a slot config that is gone is missing.
  const denied = (f: string) => { if (f === keys) throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); return read(f); };
  assert.equal((await readUnixHelpers({ root: '/r', pairs: 2, platform: 'linux', home, read: denied, sshd: async () => true }))['install.portalSsh'], 'unread');
  const noCfg = (f: string) => { if (f === cfg) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }); return read(f); };
  assert.equal((await readUnixHelpers({ root: '/r', pairs: 2, platform: 'linux', home, read: noCfg, sshd: async () => false }))['install.slotFile'], 'missing');
  // The slot config pointing at another root or count: stale.
  assert.equal((await at({ [cfg]: JSON.stringify({ root: '/other/players', count: 2 }) }, true))['install.slotFile'], 'stale');
  assert.equal((await at({ [cfg]: JSON.stringify({ root: '/r/players', count: 3 }) }, true))['install.slotFile'], 'stale');
  // Paths on a Mac compare with case.
  assert.equal((await at({ [cfg]: JSON.stringify({ root: '/R/players', count: 2 }) }, true))['install.slotFile'], 'stale');
  // No root.json: nothing to say.
  assert.deepEqual(await readUnixHelpers({ root: '/none', pairs: 2, platform: 'linux', home, read, sshd: async () => false }), {});
  // The card judges a Mac or Linux PC only once its daemon reads the machine (install.slotFile), never on an old daemon's yes/no.
  assert.equal(helperBaselineLine('darwin', { 'install.firewallGroups': '0', 'install.portalSsh': 'no' }), undefined);
  assert.equal(helperBaselineLine('linux', { 'install.slotFile': 'ok', 'install.portalSsh': 'ok (no sshd)' }), undefined);
  assert.match(helperBaselineLine('darwin', { 'install.slotFile': 'missing', 'install.portalSsh': 'ok' })!, /helpers off the baseline \(w6913\): slotFile missing/);
});

test('helperFlagsFor: the hello waits only so long for the read, then answers the last one and lets this one finish (w6913 review)', async () => {
  resetHelperFlags();
  let finish: (r: Record<string, string>) => void = () => {};
  const slow = () => new Promise<Record<string, string>>((res) => (finish = res));
  const t0 = Date.now();
  assert.deepEqual(await helperFlagsFor(slow, 30), { 'install.helpers': 'pending' }, 'nothing read yet: said pending rather than a held hello');
  assert.match(helperBaselineLine('win32', { 'install.helpers': 'pending' })!, /^helpers not read yet/);
  assert.equal(helperBaselineLine('darwin', { 'install.helpers': 'pending' }), undefined);
  assert.ok(Date.now() - t0 < 1000);
  finish({ 'install.nodeRule': 'tailnet' });
  await new Promise((r) => setImmediate(r));
  // A later hello whose read is slow answers the last finished read.
  assert.deepEqual(await helperFlagsFor(() => new Promise(() => {}), 30), { 'install.nodeRule': 'tailnet' });
  resetHelperFlags();
  assert.deepEqual(await helperFlagsFor(async () => ({ 'install.nodeRule': 'missing' }), 1000), { 'install.nodeRule': 'missing' }, 'a quick read is answered at once');
  resetHelperFlags();
  assert.deepEqual(await helperFlagsFor(async () => Promise.reject(new Error('boom')), 1000), {}, 'a failed read never throws (and an unread machine says so in its flags, not here)');
  resetHelperFlags();
});

test('w8386: a program not on disk is not counted as missing or blocked, though an open rule on it is said; one a Windows Block rule beats is said apart and never asks', async () => {
  // BEAST, 2026-12-05: "ffuRules missing 8 of 12" with 6 of the 12 ffu-server paths never built. Absent ones are not counted.
  const absent = P.ffu.slice(0, 6);
  const out = answer({ sshd: 'Running', missing: [P.ffu[6], P.ffu[7]] }).replace('stale=0', `${absent.map((e) => `absent ${e}`).join('\r\n')}\r\nstale=0`);
  const cut = out.split('\r\n').filter((l) => !absent.some((e) => l === `ok ${e}` || l.startsWith(`from ${e} `))).join('\r\n');
  assert.equal(helperFlags(P, parseHelperBaseline(cut), true, 'ok')['install.ffuRules'], 'missing 2 of 6');
  const allThere = answer({ sshd: 'Running' }).split('\r\n').filter((l) => !absent.some((e) => l === `ok ${e}` || l.startsWith(`from ${e} `))).join('\r\n').replace('stale=0', `${absent.map((e) => `absent ${e}`).join('\r\n')}\r\nstale=0`);
  assert.equal(helperFlags(P, parseHelperBaseline(allThere), true, 'ok')['install.ffuRules'], 'ok', 'the rest have their rules: ok');
  // The node is read by its rule as before, on disk or not (the tools run places it after the install; review of #2002).
  const noNode = answer({ sshd: 'Running' }).replace('stale=0', `absent ${P.node}\r\nstale=0`);
  assert.equal(helperFlags(P, parseHelperBaseline(noNode), true, 'ok')['install.nodeRule'], 'tailnet');
  // An open rule on a program not on disk is still said, so helper_heal warn holds the rebuild that would narrow it.
  const openAbsent = answer({ sshd: 'Running', wide: [P.ffu[0]] }).replace('stale=0', `absent ${P.ffu[0]}\r\nstale=0`);
  assert.equal(helperFlags(P, parseHelperBaseline(openAbsent), true, 'ok')['install.ffuRules'], `any address 1 of ${P.ffu.length}`);
  // A Windows prompt's Block rule beats the allow: said as its own value, drift the heal's rebuild fixes (firewall.ps1
  // Add-Allow removes a Block outside its groups for its own exact paths).
  const blocked = answer({ sshd: 'Running', missing: [P.unity[0]] }).replace('stale=0', `blocked ${P.unity[0]}\r\nstale=0`);
  const flags = helperFlags(P, parseHelperBaseline(blocked), true, 'ok');
  assert.equal(flags['install.unityRules'], 'blocked by a Windows rule 1 of 1');
  assert.deepEqual(helperDrift(flags), ['unityRules blocked by a Windows rule 1 of 1']);
  const { helperHealDecision } = await import('../scripts/worker/helperAsks.ts');
  const ask = helperHealDecision({ update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: helperDrift(flags), declined: undefined });
  assert.equal(ask.run, true, ask.why);
  const { isNewlyMissing } = await import('../scripts/worker/helperAsks.ts');
  assert.equal(isNewlyMissing('unityRules blocked by a Windows rule 1 of 1', ['unityRules blocked by a Windows rule 1 of 1']), false, 'declined once: not asked again for the same');
  // Missing beside blocked: missing is said first.
  const both = answer({ sshd: 'Running', missing: [P.ffu[8], P.ffu[9]] }).replace('stale=0', `blocked ${P.ffu[9]}\r\nstale=0`);
  const f2 = helperFlags(P, parseHelperBaseline(both), true, 'ok');
  assert.equal(f2['install.ffuRules'], 'missing 1 of 12');
  assert.equal(helperHealDecision({ update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: helperDrift(f2), declined: undefined }).run, true);
  // The node: blocked is its own value too.
  const node = answer({ sshd: 'Running', missing: [P.node] }).replace('stale=0', `blocked ${P.node}\r\nstale=0`);
  assert.equal(helperFlags(P, parseHelperBaseline(node), true, 'ok')['install.nodeRule'], 'blocked by a Windows rule');
});

test("w8386: the editors include the machine's unity_editor_root and unity_path (daemon.json), once each", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR ?? process.env.TEMP ?? '.', 'w8386-'));
  try {
    // A machine whose daemon.json sets unity_editor_root and unity_path to editors no Hub list names.
    const release = path.join(dir, 'tools', 'unity-release');
    const exe = path.join(release, '6000.3.19f1', 'Editor', 'Unity.exe');
    const own = path.join(dir, 'own', 'Unity.exe');
    for (const f of [exe, own]) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, '');
    }
    fs.mkdirSync(path.join(dir, 'daemon'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'daemon', 'daemon.json'), `\uFEFF${JSON.stringify({ unityEditorRoot: release, unityPath: own })}`);
    const { editorWhere, unityEditors } = await import('./helperBaseline.ts');
    assert.deepEqual(editorWhere(path.join(dir, 'daemon')), { editorRoot: release, unityPath: own });
    assert.deepEqual(editorWhere(path.join(dir, 'nowhere')), {}, 'no daemon.json: nothing');
    const env = { APPDATA: path.join(dir, 'appdata'), ProgramFiles: path.join(dir, 'pf') };
    assert.deepEqual(unityEditors(dir, 'win32', env, editorWhere(path.join(dir, 'daemon'))), [own, exe]);
    // The same exe from the Hub's list in another case is one entry (one pair of rules, not two).
    fs.mkdirSync(path.join(env.APPDATA, 'UnityHub'), { recursive: true });
    fs.writeFileSync(path.join(env.APPDATA, 'UnityHub', 'editors-v2.json'), JSON.stringify({ data: [{ location: [exe.toUpperCase()] }] }));
    assert.equal(unityEditors(dir, 'win32', env, editorWhere(path.join(dir, 'daemon'))).length, 2);
    // A Hub list's forward-slash path is the rule's backslash form, so it is the one entry the check compares (review of #2002).
    fs.writeFileSync(path.join(env.APPDATA, 'UnityHub', 'editors-v2.json'), JSON.stringify({ data: [{ location: [exe.replace(/\\/g, '/')] }] }));
    assert.deepEqual(unityEditors(dir, 'win32', env, editorWhere(path.join(dir, 'daemon'))), [own, exe]);
    fs.writeFileSync(path.join(env.APPDATA, 'UnityHub', 'editors-v2.json'), JSON.stringify({ data: [{ location: [exe] }] }));
    assert.deepEqual(unityEditors(dir, 'win32', env).map((e) => e.toLowerCase()), [exe.toLowerCase()], 'without the machine config, only the Hub');
    // A root on its Dev Drive keeps the daemon's folder in the anchor (layoutOf): the installer reads that daemon.json,
    // not one under the root (review of #2002).
    const anchor = path.join(dir, 'anchor'), root = path.join(dir, 'devdrive');
    fs.mkdirSync(path.join(anchor, 'daemon'), { recursive: true });
    fs.writeFileSync(path.join(anchor, 'daemon', 'daemon.json'), JSON.stringify({ unityEditorRoot: release }));
    const { layoutOf, editorWhereOf } = await import('../scripts/worker/worker.ts');
    const l = layoutOf(root, anchor);
    assert.deepEqual(editorWhereOf({}, l.daemon), { editorRoot: release }, 'the anchor\'s daemon.json');
    assert.deepEqual(editorWhereOf({ unityPath: own }, l.daemon), { editorRoot: release, unityPath: own }, 'an option adds to it');
    assert.deepEqual(editorWhereOf({ unityEditorRoot: path.join(dir, 'x') }, l.daemon), { editorRoot: path.join(dir, 'x') }, 'an option wins');
    // The fallback read (no `where`) reads daemon.json under the root.
    let script = '';
    await readHelperBaseline({ root: dir, pairs: 1, key: false, platform: 'win32', env, ps: async (s) => ((script = s), '') });
    assert.ok(script.toLowerCase().includes(exe.toLowerCase()) && script.includes(own), 'the check names the release editor and unity_path');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("w8386: the daemon's hello reads the editors of its own unity_editor_root (its config), not only the Hub's", async () => {
  const dir = fs.mkdtempSync(path.join(process.env.TEMP ?? process.env.TMPDIR ?? '.', 'w8386cfg-'));
  try {
    const exe = path.join(dir, 'unity-release', '6000.3.19f1', 'Editor', 'Unity.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    fs.writeFileSync(path.join(dir, 'root.json'), JSON.stringify({ slots: 1 }));
    const { probeBaseline } = await import('./baseline.ts');
    resetHelperFlags();
    let script = '';
    await probeBaseline({ run: async () => ({ code: 1, stdout: '', stderr: '' }), cfg: { unityEditorRoot: path.join(dir, 'unity-release') }, root: dir, platform: 'win32', env: {}, ps: async (s) => ((script = s), ''), helperWaitMs: 60_000 });
    assert.ok(script.includes(exe), 'the check names the editor in unity_editor_root');
  } finally {
    resetHelperFlags();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
