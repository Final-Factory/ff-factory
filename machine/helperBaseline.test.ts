import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HELPER_KEYS, helperBaselineLine, helperBaselineScript, helperDrift, helperDriftLine, helperFlags, helperHealSetting, helperPrograms, parseHelperBaseline, readHelperBaseline, slotFileState, winSlotConfig } from './helperBaseline.ts';
import { installFlags } from './baseline.ts';

const ROOT = 'F:\\ffw';
const P = helperPrograms(ROOT, 2, ['C:\\Program Files\\Unity\\Hub\\Editor\\6000.0.1f1\\Editor\\Unity.exe']);

/** firewallCheckScript's answer for P: every program ok and narrow, unless named. */
function answer(o: { sshd?: string; missing?: string[]; wide?: string[] } = {}): string {
  const all = [...P.slots, P.node, ...P.ffu, ...P.unity];
  return [
    o.sshd === undefined ? 'sshd none' : `sshd ${o.sshd}`,
    'read apps=10 addrs=10 inbound=10',
    ...all.map((e) => ((o.missing ?? []).includes(e) ? `missing ${e}` : `ok ${e}`)),
    ...(o.wide ?? []).map((e) => `wide ${e}`),
    'stale=0',
  ].join('\r\n');
}

test('helperHealSetting: off and on are kept; anything else is warn (the default)', () => {
  assert.equal(helperHealSetting('off'), 'off');
  assert.equal(helperHealSetting('on'), 'on');
  for (const v of [undefined, 'warn', 'enforce', true, 1, 'OFF']) assert.equal(helperHealSetting(v), 'warn');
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
  assert.match(s, /^try \{ \$s = Get-Service -Name sshd/);
  for (const e of [...P.slots, P.node, ...P.ffu, ...P.unity]) assert.ok(s.includes(`'${e}'`), e);
  // Read only: nothing in it makes, removes or changes a rule.
  assert.doesNotMatch(s, /New-NetFirewallRule|Remove-NetFirewallRule|Set-NetFirewallRule|Set-Content|Out-File/);
});

test('helperFlags: a machine as the installer leaves it is ok on every key', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ sshd: 'Running' })), true, 'ok');
  assert.deepEqual(flags, { 'install.nodeRule': 'tailnet', 'install.slotRules': 'ok', 'install.ffuRules': 'ok', 'install.unityRules': 'ok', 'install.slotFile': 'ok', 'install.portalSsh': 'ok' });
  assert.deepEqual(helperDrift(flags), []);
  assert.equal(helperDriftLine(helperDrift(flags), 'warn'), undefined);
  assert.equal(helperBaselineLine('win32', flags), undefined);
});

test('helperFlags: BEAST, LothDesktop and LothLaptop as measured (w6912, w6915, w6916): the node rule open to any address', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ sshd: 'Running', wide: [P.node] })), true, 'ok');
  assert.equal(flags['install.nodeRule'], 'any address');
  assert.deepEqual(helperDrift(flags), ['nodeRule any address']);
  assert.match(helperBaselineLine('win32', flags)!, /^helpers off the baseline \(w6913, warn only\): nodeRule any address$/);
});

test('helperFlags: a join whose prompt was declined: no rules, no slot config, an sshd without the key', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ sshd: 'Stopped', missing: [...P.slots, P.node, ...P.ffu, ...P.unity] })), false, 'missing');
  assert.equal(flags['install.nodeRule'], 'missing');
  assert.equal(flags['install.slotRules'], 'missing 4 of 4');
  assert.equal(flags['install.ffuRules'], `missing ${P.ffu.length} of ${P.ffu.length}`);
  assert.equal(flags['install.unityRules'], 'missing 1 of 1');
  assert.equal(flags['install.slotFile'], 'missing');
  assert.equal(flags['install.portalSsh'], 'missing (sshd runs, no key)');
  assert.equal(helperDrift(flags).length, 6);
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

test('helperFlags: an ffu-server rule open to any address is drift', () => {
  const flags = helperFlags(P, parseHelperBaseline(answer({ wide: [P.ffu[0]] })), true, 'ok');
  assert.equal(flags['install.ffuRules'], `any address 1 of ${P.ffu.length}`);
});

test('slotFileState: ok for this root and pair count (any case, a BOM), stale for another, missing when absent', () => {
  const file = (body: string) => () => body;
  assert.equal(slotFileState('x', ROOT, 2, file('\uFEFF{"root":"f:\\\\FFW\\\\players","layout":"sandbox-pairs","count":2}')), 'ok');
  assert.equal(slotFileState('x', ROOT, 3, file('{"root":"F:\\\\ffw\\\\players","count":2}')), 'stale');
  assert.equal(slotFileState('x', ROOT, 2, file('{"root":"V:\\\\ffw\\\\players","count":2}')), 'stale');
  assert.equal(slotFileState('x', ROOT, 2, file('not json')), 'stale');
  const gone = () => {
    throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  };
  assert.equal(slotFileState('x', ROOT, 2, gone), 'missing');
  assert.equal(winSlotConfig({ ProgramData: 'D:\\PD' }), 'D:\\PD\\FinalFactory\\player-slots.json');
});

test('helperDriftLine: warn says what is off and that nothing changed; on runs as warn; off says nothing', () => {
  assert.match(helperDriftLine(['nodeRule any address'], 'warn')!, /^WARNING: helper baseline \(w6913, warn only\): .*nodeRule any address\. Nothing was changed;.*machine_update helper_heal off\.$/);
  assert.match(helperDriftLine(['slotFile missing'], 'on')!, /helper_heal on asked, but the heal is not built yet, so this runs as warn/);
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

test("installFlags: Windows reads the machine with root.json's pairs and key; elsewhere root.json's record", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? '/tmp', 'helper-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.writeFileSync(path.join(root, 'root.json'), JSON.stringify({ slots: 3, outside: [{ kind: 'firewall-group', name: 'Final Factory player slots' }] }));
  let script = '';
  const win = await installFlags(root, 'win32', async (s) => ((script = s), 'sshd none\nstale=0'));
  assert.ok(script.includes('slot3-1'), 'reads all three pairs');
  assert.equal(win['install.portalSsh'], 'ok (no sshd)');
  assert.equal(win['install.slotRules'], 'ok');
  const mac = await installFlags(root, 'darwin', async () => assert.fail('no PowerShell off Windows'));
  assert.deepEqual(mac, { 'install.firewallGroups': '1', 'install.portalSsh': 'no' });
  assert.deepEqual(await installFlags(undefined, 'win32', async () => ''), {});
});
