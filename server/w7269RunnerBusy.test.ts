// w7269: a CI runner whose listener runs (it may be running a job) is never started again: not by the standard logon start
// file (w7115) on any OS, not by the daemon's restart script (w3721), and the daemon's stop never takes a runner with it.
// The real-Windows legs (cmd.exe, Windows PowerShell 5.1) are in machineDeployWin.test.ts, which the Windows job runs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { WIN_CHECK, startFileText } from '../machine/runnerStart.ts';
import { RUNNER_ALREADY_RUNS, runnerRestartScript, startedText } from '../machine/hostGuard.ts';
import { KILL_SET } from './machineDeployWin.ts';
import { tmpDir } from './testTmp.ts';

test('w7269: the Windows start file checks for a live listener before it starts, and the check can only skip on a clear yes', () => {
  const win = startFileText('win32');
  assert.ok(/^[\x00-\x7f]*$/.test(win), 'ASCII only');
  assert.ok(!WIN_CHECK.includes('"') && !WIN_CHECK.includes('%'), 'inside cmd double quotes: no quote, no percent sign');
  const lines = win.split('\r\n');
  const check = lines.findIndex((l) => l.startsWith('powershell.exe -NoProfile -NonInteractive -Command "'));
  const start = lines.findIndex((l) => l.startsWith('start "" /d "%~1"'));
  assert.ok(check > 0 && start > check, 'the check runs before the start');
  assert.ok(lines.slice(check, start).includes('if "%ffw_check%"=="7" exit /b 0'), 'only exit code 7 (a listener runs) skips: powershell.exe exits 1 by itself on a parse error');
  for (const v of ['FFW_ROOT', 'FFW_LOG', 'ffw_check']) assert.ok(lines.slice(check, start).includes(`set "${v}="`), `${v} stays out of the runner's environment`);
  assert.match(WIN_CHECK, /Get-Process -Name Runner\.Listener,Runner\.Worker/);
  assert.match(WIN_CHECK, /\} catch \{ exit 2 \}$/, 'an error is not a yes');
});

test('w7269: the restart script ends before any start when a listener or worker of the folder runs, and the log says so', () => {
  const s = runnerRestartScript('F:/ffw/ffu-runners/ffu-beast');
  const busy = s.indexOf('$busy = @(Get-Process -Name Runner.Listener,Runner.Worker');
  assert.ok(busy > 0 && busy < s.indexOf('Start-ScheduledTask') && busy < s.indexOf('Start-Process'), 'checked before either start');
  assert.ok(s.includes("$_.Path.StartsWith($root + '\\', [StringComparison]::OrdinalIgnoreCase)"), 'ffu-beast must not match ffu-beast-2');
  assert.ok(s.includes(`[Console]::Out.Write("${RUNNER_ALREADY_RUNS} (pid `) && s.includes('not started again (w7269)"); exit 0 }'));
  assert.equal(startedText('run.cmd'), 'started (run.cmd)');
  assert.equal(startedText('scheduled task ffu-beast', 'started again'), 'started again (scheduled task ffu-beast)');
  const no = `${RUNNER_ALREADY_RUNS} (pid 15980), not started again (w7269)`;
  assert.equal(startedText(no, 'started again'), no, 'a skip is never logged as a start');
});

test('w7269: the daemon stop never walks into a CI runner (text)', () => {
  assert.ok(KILL_SET.includes("-notmatch '^(Unity( Hub)?|Runner\\.(Listener|Worker))\\.exe$'"));
  assert.ok(KILL_SET.includes("-notmatch '\\\\run(-helper)?\\.cmd'"));
});

test('w7269 (real sh): the POSIX start file skips a runner whose listener runs and starts one with none, each logged', { skip: process.platform === 'win32' && 'POSIX only' }, async (t) => {
  const dir = tmpDir('ffw7269-', t);
  const root = path.join(dir, 'ffu-test');
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  const marker = path.join(root, 'started.txt');
  fs.writeFileSync(path.join(root, 'run.sh'), `#!/bin/sh\necho started > "${marker}"\n`, { mode: 0o755 });
  // A copy of node, not of sleep: uutils' multi-call sleep (Ubuntu 26.04) refuses to run under another name.
  const listener = path.join(root, 'bin', 'Runner.Listener');
  fs.copyFileSync(process.execPath, listener);
  fs.chmodSync(listener, 0o755);
  const startDir = path.join(dir, 'runner-start');
  fs.mkdirSync(startDir);
  const file = path.join(startDir, 'start-runner.sh');
  fs.writeFileSync(file, startFileText('linux'), { mode: 0o755 });
  const log = path.join(startDir, 'start-runner.log');

  const p = spawn(listener, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => p.kill());
  await new Promise((r) => setTimeout(r, 300));
  execFileSync(file, [root, 'run.sh'], { stdio: 'ignore' });
  assert.equal(fs.existsSync(marker), false, 'run.sh must not run beside a live listener');
  assert.match(fs.readFileSync(log, 'utf8'), /skip .*ffu-test: its runner already runs, not started again \(w7269\)/);

  p.kill();
  await new Promise((r) => p.once('exit', r));
  execFileSync(file, [root, 'run.sh'], { stdio: 'ignore' });
  assert.equal(fs.existsSync(marker), true, 'with no listener it runs run.sh');
  assert.match(fs.readFileSync(log, 'utf8'), /start .*ffu-test: no listener of it runs \(w7269\)/);
});
