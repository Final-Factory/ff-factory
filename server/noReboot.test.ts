import { test } from 'node:test';
import assert from 'node:assert/strict';
import { macControlScript, plist } from './machineDeploy.ts';
import { linuxControlScript, systemdUnit } from './machineDeployLinux.ts';
import * as win from './machineDeployWin.ts';

// w8513 (lothsahn: "never reboot LothDesktop or BEAST"): what FF Factory installs to keep a daemon running restarts the daemon,
// never the machine. macOS (launchd) and Linux (systemd --user) have no reboot path at all; Windows' supervisor has one, behind
// the per-machine opt-in file supervisor-may-reboot (server/supervisorWinReboot.test.ts tests that it holds).

// A command that reboots, powers off or halts the machine, in any of the three shells.
const POWER = /\b(?:shutdown(?:\.exe)?\W{0,8}(?:-[rhPk]|\/[rsp]|now)|(?:^|[;&|/]|sudo|exec)\s*reboot\b(?![-.\w'])|Action\s*=\s*(?:reboot|poweroff|halt|exit-force)|poweroff|halt\b|systemctl\s+(?:reboot|poweroff|halt|kexec)|Restart-Computer|Stop-Computer|NtShutdownSystem|InitiateSystemShutdown|ExitWindowsEx|launchctl\s+reboot)/im;

test('macOS and Linux: the supervisors FF Factory installs never reboot or shut down the machine (w8513)', () => {
  const texts: [string, string][] = [
    ['launchd plist', plist('/Users/u', '/usr/local/bin/node', true, '/usr/bin:/bin', '/Users/u/ffw/daemon')],
    ['systemd unit', systemdUnit({ home: '/home/u', node: '/usr/bin/node', flag: true, path: '/usr/bin:/bin', appDir: '/home/u/ffw/daemon', label: 'com.ff.daemon' })],
  ];
  for (const a of ['start', 'stop', 'restart', 'uninstall'] as const) texts.push([`mac ${a}`, macControlScript(a)]);
  for (const a of ['start', 'stop', 'restart', 'uninstall'] as const) texts.push([`linux ${a}`, linuxControlScript(a, 'com.ff.daemon')]);
  for (const [what, text] of texts) {
    assert.ok(text.length > 50, `${what} was made`);
    assert.doesNotMatch(text, POWER, `${what} has no reboot or shutdown`);
  }
});

