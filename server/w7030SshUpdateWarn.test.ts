// w7030: an update by ssh (install.ps1 -Update, install.sh --update) of a machine already on machine_config enforce must
// not leave it enforcing with nothing to put daemon.json back: only the daemon link's job does that (linkJob.ts putBack).
// Every ssh update the portal writes carries machine_config warn, which the installer passes to worker.ts update, which
// then only reports the machine config and keeps warn in daemon.json. Checked on Windows, macOS and Linux.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { opsBrief, sshMachineConfig, workerUpdateFlags, workerUpdateRemote } from './opsWorker.ts';
import { machineConfigBefore, machineConfigFlag } from '../scripts/worker/worker.ts';
import { convergeDaemonConfig, workerFenceOf, type MachineConfig } from '../shared/machineConfig.ts';

const C = '3f1c2a9b8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a';
const OSES = [
  { platform: 'win32' as const, root: 'D:\\ffw' },
  { platform: 'darwin' as const, root: '/Users/Shared/ffw' },
  { platform: 'linux' as const, root: '/home/p/ffw' },
];
const ps1 = fs.readFileSync(new URL('../scripts/worker/install.ps1', import.meta.url), 'utf8');
const sh = fs.readFileSync(new URL('../scripts/worker/install.sh', import.meta.url), 'utf8');

/** The machine_config the installer is told, as its own option parser reads the ssh command's words. */
const machineConfigOf = (platform: string, remote: string): string | undefined => {
  const all = [...remote.matchAll(platform === 'win32' ? /\s-MachineConfig\s+(\S+?)"?(?=\s|$)/g : /\s--machine-config\s+(\S+?)'?(?=\s|$)/g)].map((m) => m[1]);
  assert.ok(all.length <= 1, `machine_config named once: ${remote}`);
  return all[0];
};

/** Every update command the portal sends by ssh: no setting (the rollout), settings (machine_update), a rollback. */
const commands = (platform: string, root: string) => {
  const dref = platform === 'win32' ? '-DaemonRef 1111111' : '--daemon-ref 1111111';
  const settings = workerUpdateFlags(platform, { maxUnity: 1 }, {}, 'on', undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined).join(' ');
  return { plain: workerUpdateRemote({ root, platform }, C), settings: workerUpdateRemote({ root, platform }, C, settings), rollback: workerUpdateRemote({ root, platform }, C, dref) };
};

test('w7030: every ssh update the portal writes tells the installer machine_config warn, once, on Windows, macOS and Linux', () => {
  for (const { platform, root } of OSES) {
    for (const [what, remote] of Object.entries(commands(platform, root))) assert.equal(machineConfigOf(platform, remote), 'warn', `${platform} ${what}: ${remote}`);
    // A warn the caller names is kept as it is; enforce never goes by ssh.
    const warn = platform === 'win32' ? '-MachineConfig warn' : '--machine-config warn';
    assert.equal(sshMachineConfig(platform, warn), warn);
    assert.throws(() => sshMachineConfig(platform, platform === 'win32' ? '-MachineConfig enforce' : '--machine-config enforce'), /warn only/);
  }
});

// The update commands a worker or a person types: the ops worker's brief, the docs and the installers' usage comments.
const UPDATE_LINE = /(-- --update\b|install\.sh --update\b|install\.ps1\)\)\) -Update\b|install\.ps1 -Update\b)/;
const typed = (name: string, text: string) =>
  text.split('\n').filter((l) => UPDATE_LINE.test(l)).map((l) => ({ name, l }));

test('w7030: every update command typed by hand carries machine_config warn too: the ops worker brief, the docs, the installers', () => {
  const read = (f: string) => fs.readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
  const lines = [
    ...typed('opsBrief', opsBrief('Lothsahn')),
    ...typed('docs/ops-worker.md', read('docs/ops-worker.md')),
    ...typed('docs/worker-install.md', read('docs/worker-install.md')),
    ...typed('install.sh', sh),
    ...typed('install.ps1', ps1),
  ].filter(({ name, l }) => name === 'opsBrief' || /^\s*(#\s*)?(ssh |bash |& \(|powershell )/.test(l)); // a command, not prose about one
  for (const name of ['opsBrief', 'docs/ops-worker.md', 'docs/worker-install.md', 'install.sh', 'install.ps1']) assert.ok(lines.some((x) => x.name === name), `${name} shows an update command`);
  for (const { name, l } of lines) {
    const mac = /install\.sh/.test(l) ? /--update\b/.test(l) && /--machine-config warn\b/.test(l) : true;
    const win = /install\.ps1/.test(l) ? /-Update\b/.test(l) && /-MachineConfig warn\b/.test(l) : true;
    assert.ok(mac && win, `${name}: an update command without machine_config warn: ${l.trim()}`);
  }
  // The brief's own two commands, Mac and Windows, by name.
  const brief = opsBrief('Lothsahn');
  assert.match(brief, /-- --update --ref <commit> --root <root> --machine-config warn'/);
  assert.match(brief, /-Update -Ref <commit> -Root <root> -MachineConfig warn"'/);
});

test('w7030: the installers take that warn and hand it to worker.ts update, which reads it', () => {
  assert.match(ps1, /\[ValidateSet\('warn', 'enforce'\)\]\s*\[string\]\$MachineConfig/);
  assert.match(ps1, /if \(\$MachineConfig\) \{ \$argv \+= @\('--machine-config', \$MachineConfig\) \}/);
  assert.match(sh, /--machine-config\) case "\$\{2:-\}" in warn\|enforce\) MCONFIG=\$2/);
  assert.match(sh, /UARGS\+=\(--machine-config "\$MCONFIG"\)/);
  assert.equal(machineConfigFlag('warn'), 'warn');
});

test('w7030: a machine on enforce, updated by ssh, only reports its machine config and stays on warn, on Windows, macOS and Linux', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7030-'));
  try {
    for (const { platform, root } of OSES) {
      const fence = workerFenceOf(platform);
      const daemon = { id: 'm1', portalUrl: 'https://p', [fence.key]: fence.want, machineConfig: 'enforce', sandboxIdleStopMinutes: 2 };
      const file: MachineConfig = { version: 1, id: 'm1', daemon: { [fence.key]: fence.want, sandboxIdleStopMinutes: 4 }, portal: {}, holds: {} };
      const f = path.join(dir, `${platform}.json`);
      fs.writeFileSync(f, JSON.stringify(file));
      // Before w7030 the update named nothing, so daemon.json's enforce applied the file with nothing to put it back.
      const before = convergeDaemonConfig({ daemon, id: 'm1', platform, read: { state: 'read', text: JSON.stringify(file) } });
      assert.equal(before.mode, 'enforce', platform);
      assert.deepEqual(before.changed, ['sandboxIdleStopMinutes: 2 -> 4'], platform);
      // Now: the flag the ssh command carries, through worker.ts update's own step.
      const flag = machineConfigFlag(machineConfigOf(platform, commands(platform, root).plain));
      const mc = await machineConfigBefore(daemon, { machineConfig: flag }, 'm1', { file: f, platform });
      assert.equal(mc.converge.mode, 'warn', platform);
      assert.deepEqual(mc.converge.changed, [], `${platform}: nothing taken from the file`);
      assert.equal(mc.converge.daemon.sandboxIdleStopMinutes, 2, platform);
      assert.equal(mc.converge.daemon.machineConfig, 'warn', `${platform}: daemon.json keeps warn, so the next update by any route only reports too`);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
