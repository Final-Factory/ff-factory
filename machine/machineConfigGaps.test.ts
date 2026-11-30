// w7080: the gaps the w7002 reviews left in the machine config's writes (docs/machine-config.md "Gaps closed (w7080)").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { convergeDaemonConfig, seedMachineConfig, workerFenceOf, type MachineConfig } from '../shared/machineConfig.ts';
import { MachineConfigRaced, machineConfigOwnerProblem, machineConfigStamp, readMachineConfigFile, writeMachineConfigFile, writeMachineConfigPortal } from './machineConfig.ts';
import { installMachineConfig, layoutOf, machineConfigTrustedSids, machineConfigWrite, ownerSids, type InstallOptions } from '../scripts/worker/worker.ts';
import { parseWhoamiGroups, tokenIsElevated } from '../server/elevation.ts';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `w7080-${name}-`));
const fenced = { ...{ [workerFenceOf('linux').key]: workerFenceOf('linux').want }, machineConfig: 'enforce' };

test('w7080 (1): a write made from an older read is refused at the rename, and leaves the other write and no temp file', () => {
  const dir = tmp('race');
  try {
    const file = path.join(dir, 'machine.json');
    const c = seedMachineConfig({ id: 'm5', daemon: fenced, portal: { maxUnity: 3 } });
    writeMachineConfigFile(file, c);
    const read = fs.readFileSync(file, 'utf8');
    writeMachineConfigFile(file, { ...c, portal: { maxUnity: 1 } });
    assert.throws(() => writeMachineConfigFile(file, { ...c, daemon: { ...c.daemon, longRuns: 9 } }, { expect: read }), MachineConfigRaced);
    assert.deepEqual((JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig).portal, { maxUnity: 1 });
    assert.deepEqual(fs.readdirSync(dir), ['machine.json']);
    // A seed (no file when read) is refused when one appeared meanwhile.
    assert.throws(() => writeMachineConfigFile(path.join(dir, 'machine.json'), c, { expect: null }), MachineConfigRaced);
    assert.equal(writeMachineConfigFile(path.join(dir, 'new.json'), c, { expect: null }), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("w7080 (1): the update's write keeps a portal write the daemon makes while it writes, merging again", async () => {
  const dir = tmp('race-update');
  try {
    const file = path.join(dir, 'machine.json');
    writeMachineConfigFile(file, seedMachineConfig({ id: 'm5', daemon: fenced, portal: { maxUnity: 3 } }));
    const c = convergeDaemonConfig({ daemon: fenced, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    let raced = 0;
    // The daemon's write lands between the update's read and its rename, once.
    const beforeRename = () => {
      if (raced++) return;
      const now = JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig;
      writeMachineConfigFile(file, { ...now, portal: { maxUnity: 1 } });
    };
    const lines = await machineConfigWrite(file, c, { ...fenced, longRuns: 4 }, { ownerCheck: async () => undefined, beforeRename, platform: 'linux' });
    assert.match(lines[0], /written from daemon\.json/);
    assert.equal(raced, 2, 'made twice');
    const after = JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig;
    assert.deepEqual(after.portal, { maxUnity: 1 }, "the daemon's write is kept");
    assert.equal(after.daemon.longRuns, 4, "and the update's");
    // A file that keeps changing is said after three tries, and left as the other wrote it.
    let n = 0;
    const always = () => writeMachineConfigFile(file, { ...(JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig), portal: { maxUnity: 10 + ++n } });
    const gave = await machineConfigWrite(file, c, { ...fenced, longRuns: 5 }, { ownerCheck: async () => undefined, beforeRename: always, platform: 'linux' });
    assert.match(gave.at(-1) ?? '', /kept changing while the update wrote it \(3 tries\)/);
    assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig).portal.maxUnity, 13);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("w7080 (1): the daemon's portal write refused at the rename reads as a changed file, so its pending write retries it", () => {
  // machine/daemon.ts writePortalConfig keeps a write whose reason says "changed since its check" and makes it again after
  // the check it starts (within 2 minutes), as for a file an update wrote before the daemon's check.
  assert.match(new MachineConfigRaced().message, /changed since its check/);
  const dir = tmp('race-daemon');
  try {
    const file = path.join(dir, 'machine.json');
    const cfg = path.join(dir, 'daemon.json');
    const fence = workerFenceOf(process.platform);
    const daemon = { [fence.key]: fence.want, machineConfig: 'enforce' };
    fs.writeFileSync(cfg, JSON.stringify(daemon));
    writeMachineConfigFile(file, seedMachineConfig({ id: 'm5', daemon, portal: { maxUnity: 3 } }));
    const trust = { stamp: `${machineConfigStamp(file)}|fence ${JSON.stringify(fence.want)}|mode enforce|writers warn` };
    assert.equal(writeMachineConfigPortal({ configFile: cfg, home: dir, file, trust, values: { maxUnity: 2 } }), undefined, 'no race: written');
    assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig).portal.maxUnity, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7080 (2): an --owner account is trusted by its SID: a SID as given, a name translated on Windows', async () => {
  assert.deepEqual(await ownerSids(undefined), []);
  assert.deepEqual(await ownerSids('*S-1-5-21-1-2-3-1002'), ['S-1-5-21-1-2-3-1002']);
  assert.deepEqual(await ownerSids('S-1-5-19'), ['S-1-5-19']);
  assert.deepEqual(await ownerSids('ben', 'linux'), []);
  if (process.platform === 'win32') {
    const me = execFileSync('powershell.exe', ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().User.Value'], { encoding: 'utf8' }).trim();
    const name = execFileSync('powershell.exe', ['-NoProfile', '-Command', '[Security.Principal.WindowsIdentity]::GetCurrent().Name'], { encoding: 'utf8' }).trim();
    assert.deepEqual(await ownerSids(name), [me]);
    assert.deepEqual(await ownerSids('no-such-user-w7080'), []);
  }
  // What an update and an install trust (w7087 review P2): the task's user an elevated update found, else the --owner's.
  assert.deepEqual(await machineConfigTrustedSids('S-1-5-21-9', '*S-1-5-19'), ['S-1-5-21-9']);
  assert.deepEqual(await machineConfigTrustedSids(undefined, '*S-1-5-19', 'linux'), ['S-1-5-19']);
  assert.deepEqual(await machineConfigTrustedSids(undefined, undefined), []);
});

// The give needs SeRestorePrivilege (an elevated administrator): CI's Windows runner is one, a fenced worker never is.
// Windows' own whoami by its full path: under Git Bash (the CI job's shell) a bare whoami.exe is coreutils' (w7087 review).
const elevatedWin = () => {
  if (process.platform !== 'win32') return false;
  try {
    const whoami = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'whoami.exe');
    return tokenIsElevated(parseWhoamiGroups(execFileSync(whoami, ['/groups', '/fo', 'csv'], { encoding: 'utf8' })));
  } catch {
    return false;
  }
};

test('w7080 (3): an elevated run gives the file it writes to the --owner account, with Modify (Windows, elevated: CI)', { skip: !elevatedWin() && 'needs an elevated Windows session: CI runs it' }, async () => {
  const dir = tmp('give');
  try {
    const file = path.join(dir, 'machine.json');
    const fence = workerFenceOf('win32');
    const daemon = { [fence.key]: fence.want, machineConfig: 'enforce' };
    const c = convergeDaemonConfig({ daemon, id: 'm5', platform: 'win32', read: readMachineConfigFile(file) });
    // LOCAL SERVICE stands for the task's user: an account that exists on every Windows machine and logs nobody in.
    const lines = await machineConfigWrite(file, c, daemon, { platform: 'win32', owner: '*S-1-5-19', ownerCheck: async () => undefined });
    assert.ok(!lines.some((l) => /could not be given/.test(l)), lines.join('\n'));
    const acl = execFileSync('powershell.exe', ['-NoProfile', '-Command', `$a = Get-Acl -LiteralPath '${file.replace(/'/g, "''")}'; $a.GetOwner([Security.Principal.SecurityIdentifier]).Value; $a.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]) | ForEach-Object { "$($_.IdentityReference.Value) $([int]$_.FileSystemRights)" }`], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/);
    assert.equal(acl[0], 'S-1-5-19', 'owned by the account');
    // Modify: 0x1301bf.
    assert.ok(acl.slice(1).some((l) => l.startsWith('S-1-5-19 ') && (Number(l.split(' ')[1]) & 0x1301bf) === 0x1301bf), acl.join('\n'));
    // The owner check takes the file the account owns only when it is told to trust that account (w7087 review P2)...
    assert.match((await machineConfigOwnerProblem(file, { platform: 'win32' })) ?? '', /S-1-5-19|LOCAL SERVICE/i, 'not trusted by itself');
    assert.equal(await machineConfigOwnerProblem(file, { platform: 'win32', trustedSids: ['S-1-5-19'] }), undefined);
    // ...and an install run with that --owner trusts it, one without holds it.
    const o = (owner?: string) => ({ maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2, portalUrl: 'https://p', machineConfigFile: file, workerFence: 'on', machineConfig: 'enforce', ...(owner ? { owner } : {}) }) as InstallOptions;
    const l = layoutOf(path.join(dir, 'root'));
    assert.equal((await installMachineConfig(o('*S-1-5-19'), 'm5', { l, platform: 'win32' })).converge.held, undefined, 'the --owner is trusted');
    assert.match((await installMachineConfig(o(), 'm5', { l, platform: 'win32' })).converge.held ?? '', /./, 'held without it');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
