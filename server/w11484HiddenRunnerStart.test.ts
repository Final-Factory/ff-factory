// w11484: the daemon starts a CI runner with no visible console window. LothDesktop's runner tasks run cmd itself, so each
// start through one (23:24Z and 23:49Z on 2026-12-25) left a Windows Terminal window open for as long as the runner ran.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { runnerRestartScript } from '../machine/hostGuard.ts';
import { noCiScript } from '../machine/noCiRunners.ts';
import { TASK_IS_HEADLESS } from '../machine/runnerStart.ts';

const skip = process.platform !== 'win32' && 'needs Windows PowerShell';
const ps = (script: string) => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8', timeout: 60_000, windowsHide: true }).trim();
const action = (execute: string, args: string) => `[pscustomobject]@{ Execute = '${execute}'; Arguments = '${args}'; WorkingDirectory = '' }`;

test('w11484: which task actions open no window', { skip }, () => {
  const rows: [string, string, boolean][] = [
    ['conhost.exe', '--headless cmd.exe /c cd /d V:\\r && run.cmd', true],
    ['C:\\Windows\\System32\\conhost.exe', '--headless cmd.exe /c V:\\r\\run.cmd', true],
    ['"C:\\Windows\\System32\\conhost.exe"', '--headless cmd.exe /c V:\\r\\run.cmd', true],
    ['cmd', '/c cd /d V:\\r && run.cmd', false],
    ['cmd.exe', '/c V:\\r\\run.cmd', false],
    ['V:\\r\\run.cmd', '', false],
    ['conhost.exe', 'cmd.exe /c V:\\r\\run.cmd', false],
    ['cmd.exe', '/c conhost.exe --headless cmd.exe /c V:\\r\\run.cmd', false],
  ];
  const out = ps(rows.map(([e, a]) => `$t = [pscustomobject]@{ Actions = @(${action(e, a)}) }; [string]${TASK_IS_HEADLESS}`).join('\n'));
  assert.deepEqual(out.split(/\r?\n/), rows.map((r) => (r[2] ? 'True' : 'False')));
});

/** The restart script run for real, with the Task Scheduler and Start-Process stood in for: says which start it chose. */
function choice(t: TestContext, act: ((root: string) => string) | undefined, runCmd = true): string {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync.native(os.tmpdir()), 'w11484-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'ffu-test');
  fs.mkdirSync(root);
  if (runCmd) fs.writeFileSync(path.join(root, 'run.cmd'), '@exit /b 0\r\n');
  return ps(
    [
      `function Get-ScheduledTask { ${act ? `[pscustomobject]@{ TaskName = 'ffu-test'; Actions = @(${act(root)}) }` : ''} }`,
      `function Start-ScheduledTask { param($InputObject) [Console]::Out.Write("[task]") }`,
      `function Start-Process { param($FilePath, $ArgumentList, $WorkingDirectory) [Console]::Out.Write("[$FilePath $ArgumentList]") }`,
      runnerRestartScript(root),
    ].join('\n'),
  ).replaceAll(root, '<root>');
}
const HIDDEN = '[conhost.exe --headless cmd.exe /c "<root>\\run.cmd"]run.cmd';

test('w11484: a runner whose task would open a console window is started hidden from its run.cmd', { skip }, (t) => {
  assert.equal(choice(t, (r) => action('cmd', `/c cd /d ${r} && run.cmd`)), HIDDEN);
  assert.equal(choice(t, undefined), HIDDEN, 'no task: as before');
});

test('w11484: a task that opens no window is still used, and a plain one when there is no run.cmd', { skip }, (t) => {
  assert.equal(choice(t, (r) => action('conhost.exe', `--headless cmd.exe /c cd /d ${r} && run.cmd`)), '[task]scheduled task ffu-test');
  assert.equal(choice(t, (r) => action('cmd', `/c cd /d ${r} && run.cmd`), false), '[task]scheduled task ffu-test');
});

test('w11484: the allowed runners of a no-CI machine start by the same rule', () => {
  const s = noCiScript('V:\\ffw', { allow: { runners: ['ffu-x-1'], env: [['FFU_BUILD_SLOTS', '1']], why: 'x' } });
  const start = s.split('\n').find((l) => l.includes('Start-ScheduledTask'));
  assert.ok(start?.includes(`if (${TASK_IS_HEADLESS} -or`), start ?? 'no start line');
  assert.match(start ?? '', /else \{ Start-Process -FilePath 'conhost\.exe' -ArgumentList \('--headless cmd\.exe/);
});
