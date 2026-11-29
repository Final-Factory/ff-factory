import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { ELEVATE_PS, ELEVATE_STRICT_PS } from './elevate.ts';
import { checkSteps, type ElevatedStep } from './elevatedCheck.ts';
import { devDrivePsArgs, elevatedCheckContext, exec, firewallArgs, layoutOf } from './worker.ts';

test('w6665: the strict RunAs launch of an install_helpers update never exits 0 when Start-Process fails (the old one did)', { skip: process.platform !== 'win32' && 'Windows only' }, async () => {
  // A missing exe fails Start-Process the way a declined prompt does (a terminating error at the -ErrorAction Stop launch),
  // and needs nobody to click: the old form's `exit $p.ExitCode` with $p null exited 0 and the update called it done.
  const env = { ...process.env, FFW_NODE: path.join(os.tmpdir(), 'ffw-w6665-no-such.exe'), FFW_ARGS: 'x' };
  const strict = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ELEVATE_STRICT_PS], { env, timeoutMs: 60_000 });
  assert.equal(strict.code, 1223, `${strict.stdout}${strict.stderr}`);
  const old = await exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ELEVATE_PS], { env, timeoutMs: 60_000 });
  assert.equal(old.code, 0, 'the default form is unchanged (and is why strict exists)');
});

// w7032: on Windows paths for real (firewallArgs joins with path.join), so it runs in the Windows job (.github/windows-tests.txt).
test('w7032: the steps worker.ts itself builds pass the elevated half\'s own check', { skip: process.platform !== 'win32' && 'Windows paths' }, () => {
  const l = layoutOf('D:\\work\\ffw');
  const steps: ElevatedStep[] = [
    { kind: 'firewall', args: firewallArgs('add', l, 6, ['C:\\Program Files\\Unity\\Hub\\Editor\\6000.0.47f1\\Editor\\Unity.exe'], 'test', true) },
    { kind: 'firewall', args: firewallArgs('remove', l, 6, [], 'test') },
    { kind: 'dev-drive', args: devDrivePsArgs(['-Action', 'remove', '-Root', 'D:\\work']) },
  ];
  assert.deepEqual(checkSteps(steps, elevatedCheckContext(l.root)), []);
});
