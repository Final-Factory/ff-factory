// w7725: ffu_runner_adopt's Windows hands for real (machine/runnerAdopt.ts realRunnerAdoptDeps): schtasks' CSV listing and
// /xml definition read through the daemon's own runAsync (whether either comes as UTF-16 is printed, so the run measures
// it), the installer's fixed PATH, its whole tree ended through machine/winRunnerAdopt.cs's pid-pinned kill, icacls by its
// full path refusing a stage labelled Low, and NTFS file ids, junctions and hard links for the reads and the by-handle
// deletes of a registration. Windows CI only: it makes and deletes a scheduled task of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { ADOPT_ENV_KEYS, adoptBaseEnv, adoptModulePath, deleteFinal, installerTail, namesFolder, parseDeleteAnswer, readPlainFile, realRunnerAdoptDeps, runnerAdoptHelper, taskListed, winDeleteFiles, winKillTree } from './runnerAdopt.ts';
import { run as runAsync } from '../server/proc.ts';
import { realDeps } from './unity.ts';
import { tmpDir } from '../server/testTmp.ts';

const onWindowsCi = process.platform === 'win32' && process.env.CI === 'true';
const skip = !onWindowsCi && 'Windows CI only';
const sys = process.env.SystemRoot || 'C:\\Windows';
const schtasks = path.win32.join(sys, 'System32', 'schtasks.exe');

function deps(root: string, logs: string[] = []) {
  const procs = () => realDeps('win32').procs();
  return realRunnerAdoptDeps({ machine: 'lothlaptop', root, appDir: root, procs, freshProcs: procs, log: (l) => logs.push(l) });
}

test('windows: schtasks lists and defines a task the way taskListed and namesFolder read it (w7725 item 8)', { skip }, async (t) => {
  const root = tmpDir('adopt-task-', t);
  const dir = path.join(root, 'ffu-runners', 'ffu-wintest');
  const name = `ff-adopt-test-${process.pid}`;
  // the installer's own action (install-ffu-runner.ps1: conhost --headless cmd /c cd /d "<dir>" && run.cmd)
  execFileSync(schtasks, ['/create', '/f', '/tn', name, '/sc', 'once', '/st', '23:59', '/tr', `conhost.exe --headless cmd.exe /c cd /d "${dir}" && run.cmd`], { stdio: 'pipe' });
  t.after(() => {
    execFileSync(schtasks, ['/delete', '/f', '/tn', name], { stdio: 'pipe' });
  });
  for (const args of [['/query', '/fo', 'csv', '/nh'], ['/query', '/tn', name, '/xml']]) {
    const raw = execFileSync(schtasks, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const nuls = raw.filter((b) => b === 0).length;
    console.log(`schtasks ${args.join(' ')}: ${raw.length} bytes, first ${raw.subarray(0, 8).toString('hex')}, ${nuls} NUL bytes (UTF-16: ${nuls > raw.length / 4})`);
  }
  const d = deps(root);
  const list = await d.task('list', name);
  assert.equal(list.code, 0, list.out);
  assert.deepEqual(taskListed(list.out, name), { listed: true, there: true });
  assert.deepEqual(taskListed(list.out, `${name}-not`), { listed: true, there: false });
  const xml = await d.task('xml', name);
  assert.equal(xml.code, 0, xml.out);
  assert.ok(namesFolder(xml.out, dir), xml.out.slice(0, 2000));
  assert.equal(namesFolder(xml.out, path.join(root, 'ffu-runners', 'ffu-wintes')), false);
});

/**
 * The block install-ffu-runner.ps1 runs with FFU_RUNNER_NO_REPLACE_TASK=1 (ffu, w7772), word for word but for the first
 * three lines, the OK line and its comments: the pinned installer is fetched from private ffu at run time, so CI runs this copy. With
 * `zero` a stand-in schtasks answers 0 and makes nothing, for the check after an exit 0.
 */
const NO_REPLACE_BLOCK = [
  'param([string]$task, [string]$dir, [string]$feed)',
  "$ErrorActionPreference = 'Stop'",
  "if ($feed -eq 'zero') { function schtasks { $null = @($input); $global:LASTEXITCODE = 0 } }",
  '$taskRun = "conhost.exe --headless cmd.exe /c cd /d `"$dir`" && run.cmd"',
  "if ($env:FFU_RUNNER_NO_REPLACE_TASK -eq '1') {",
  "  $ErrorActionPreference = 'Continue'",
  "  $made = 'N' | schtasks /create /it /tn $task /sc once /st 23:59 /sd 01/01/2030 /tr $taskRun 2>&1 | ForEach-Object { \"$_\" }",
  '  $code = $LASTEXITCODE',
  "  $ErrorActionPreference = 'Stop'",
  '  if ($code) { throw "schtasks /create $task failed ($code), so nothing of the task was changed (FFU_RUNNER_NO_REPLACE_TASK=1; a task of that name may be there already): $(($made -join \' \').Trim())" }',
  '  $acts = @((Get-ScheduledTask -TaskName $task).Actions | ForEach-Object { "$($_.Execute) $($_.Arguments)" })',
  '  if (-not ($acts -join "`n").Replace(\'"\', \'\').Contains("cd /d $dir && run.cmd")) { throw "schtasks /create $task answered 0 but the task runs \'$($acts -join \'; \')\', not $dir; it was left as it is (FFU_RUNNER_NO_REPLACE_TASK=1)" }',
  '} else {',
  '  schtasks /create /f /it /tn $task /sc once /st 23:59 /sd 01/01/2030 /tr $taskRun | Out-Null',
  '}',
  'Write-Output "OK: task $task"',
].join('\r\n');

/**
 * The step install-ffu-runner.ps1 (ffu 525cda6c, lines 223-239) runs on its task after creating it, word for word but for
 * the first lines (the installer's parameters, set as the lothlaptop adopt profile passes them: priority 7, a logon task),
 * its comments and the last line (the test's own marker): the task the daemon's clean-up reads is the one after this
 * step (w7876).
 */
const SETTINGS_BLOCK = [
  'param([string]$task)',
  "$ErrorActionPreference = 'Stop'",
  '$priority = 7',
  '$logonTask = $true',
  '$t = Get-ScheduledTask -TaskName $task',
  '$t.Settings.Priority = [int]$priority',
  "$t.Settings.ExecutionTimeLimit = 'PT0S'",
  'if ($logonTask) {',
  '  $atLogon = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)',
  "  $atLogon.Delay = 'PT2M'",
  '  $t.Triggers = @($atLogon)',
  '  $t.Settings.DisallowStartIfOnBatteries = $false',
  '  $t.Settings.StopIfGoingOnBatteries = $false',
  '}',
  'Set-ScheduledTask -InputObject $t | Out-Null',
  'Write-Output "OK: settings $task"',
].join('\r\n');

test('windows: with FFU_RUNNER_NO_REPLACE_TASK=1 the installer keeps a task of that name and stops; without one it makes the task (w7772)', { skip }, async (t) => {
  const root = tmpDir('adopt-noreplace-', t);
  const dir = path.join(root, 'ffu-runners', 'ffu-wintest');
  const name = `ff-adopt-noreplace-${process.pid}`;
  const script = path.join(root, 'block.ps1');
  fs.writeFileSync(script, NO_REPLACE_BLOCK);
  const powershell = path.win32.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // as the daemon runs it: -NonInteractive, stdin not a console (proc.ts run: execFile, an open pipe nothing writes to)
  const block = (env: Record<string, string>) => runAsync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, name, dir], { timeoutMs: 60_000, env: { ...process.env, ...env } });
  const d = deps(root);
  const xml = async () => (await d.task('xml', name)).out;
  const del = () => {
    try {
      execFileSync(schtasks, ['/delete', '/f', '/tn', name], { stdio: 'pipe' });
    } catch {
      /* none */
    }
  };
  t.after(del);
  // a person's task of that name, made by hand
  execFileSync(schtasks, ['/create', '/f', '/tn', name, '/sc', 'once', '/st', '23:59', '/tr', 'cmd.exe /c echo person-made'], { stdio: 'pipe' });
  const kept = await block({ FFU_RUNNER_NO_REPLACE_TASK: '1' });
  console.log(`no-replace over a task: exit ${kept.code}: ${`${kept.stdout} ${kept.stderr}`.replace(/\s+/g, ' ').slice(0, 600)}`);
  assert.notEqual(kept.code, 0, kept.stdout);
  assert.match(`${kept.stdout}\n${kept.stderr}`, new RegExp(`schtasks /create ${name} failed \\(\\d+\\), so nothing of the task was changed`));
  // what the daemon's answer carries of it: runScript's out is stdout, a newline, stderr (reviews of #1890); the message
  // as PowerShell wrapped it, so compared with its line breaks as spaces
  console.log(`no-replace stderr as printed: ${JSON.stringify(kept.stderr)}`);
  const tail = installerTail(`${kept.stdout}\n${kept.stderr}`);
  console.log(`no-replace answer tail: ${tail}`);
  assert.doesNotMatch(tail, /CategoryInfo|FullyQualifiedErrorId|char:\d/);
  assert.match(tail.replace(/ \| /g, ' ').replace(/\s+/g, ' '), new RegExp(`schtasks /create ${name} failed \\(1\\), so nothing of the task was changed \\(FFU_RUNNER_NO_REPLACE_TASK=1; a task of that name may be there already\\): .*Invalid input`));
  assert.doesNotMatch(kept.stdout, /^OK: /m);
  assert.match(await xml(), /person-made/, 'the person\'s task is kept');
  assert.equal(namesFolder(await xml(), dir), false);
  // for the record: schtasks without /f and without the N, its stdin empty, as the daemon's child would have it
  const bare = await runAsync(schtasks, ['/create', '/it', '/tn', name, '/sc', 'once', '/st', '23:59', '/tr', 'cmd.exe /c echo bare'], { timeoutMs: 30_000 });
  console.log(`schtasks /create without /f over a task, stdin empty: exit ${bare.code}${bare.timedOut ? ' (timed out)' : ''}: ${`${bare.stdout} ${bare.stderr}`.replace(/\s+/g, ' ').slice(0, 300)}`);
  assert.match(await xml(), /person-made/, 'and still kept');
  // a schtasks that answered 0 over it: the task is read, is not this install's, and the install stops
  const zero = await runAsync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, name, dir, 'zero'], { timeoutMs: 60_000, env: { ...process.env, FFU_RUNNER_NO_REPLACE_TASK: '1' } });
  assert.notEqual(zero.code, 0, zero.stdout);
  assert.match(`${zero.stdout}\n${zero.stderr}`, new RegExp(`schtasks /create ${name} answered 0 but the task runs '[^']*person-made`));
  assert.doesNotMatch(zero.stdout, /^OK: /m);
  assert.match(await xml(), /person-made/, 'and kept again');
  // no task of that name: the block makes it, naming the folder
  del();
  const made = await block({ FFU_RUNNER_NO_REPLACE_TASK: '1' });
  assert.equal(made.code, 0, `${made.stdout}\n${made.stderr}`);
  assert.match(made.stdout, /^OK: task /m);
  assert.ok(namesFolder(await xml(), dir), (await xml()).slice(0, 2000));
  // and after the installer's settings step, the task as the clean-up reads it (w7876)
  const settings = path.join(root, 'settings.ps1');
  fs.writeFileSync(settings, SETTINGS_BLOCK);
  const set = await runAsync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', settings, name], { timeoutMs: 60_000 });
  assert.equal(set.code, 0, `${set.stdout}\n${set.stderr}`);
  const after = await xml();
  console.log(`task after the settings step: ${after.replace(/\s+/g, ' ').slice(0, 1500)}`);
  assert.match(after, /<LogonTrigger>/);
  // the settings step ran: no time limit (the default is PT72H) and a logon trigger (the task was made /sc once).
  // Priority 7 is Task Scheduler's default, which the XML leaves out (run 47041546220; a priority 4 run showed
  // <Priority>4</Priority>, run 47039586984), so only "no other priority" can be checked here.
  assert.match(after, /<ExecutionTimeLimit>PT0S<\/ExecutionTimeLimit>/);
  assert.doesNotMatch(after, /<Priority>(?!7<)/);
  assert.ok(namesFolder(after, dir), after.slice(0, 2000));
  // a hand install (no switch) still replaces a task of that name
  execFileSync(schtasks, ['/create', '/f', '/tn', name, '/sc', 'once', '/st', '23:59', '/tr', 'cmd.exe /c echo person-made'], { stdio: 'pipe' });
  const hand = await block({});
  assert.equal(hand.code, 0, `${hand.stdout}\n${hand.stderr}`);
  assert.ok(namesFolder(await xml(), dir), 'replaced, as before');
});

test('windows: a timed-out installer\'s whole tree is ended by taskkill /T, and the run answers ended (w7705 F5)', { skip }, async (t) => {
  const root = tmpDir('adopt-kill-', t);
  const stage = path.join(root, 'tmp-daemon', 'runner-adopt-x');
  fs.mkdirSync(stage, { recursive: true });
  const script = path.join(stage, 'install-ffu-runner.ps1');
  const pidFile = path.join(root, 'child.pid');
  const pathFile = path.join(root, 'path.txt');
  const modFile = path.join(root, 'modules.txt');
  // the PATH it was given; then a child that holds the run's pipes as rustup-init would, then a long wait
  fs.writeFileSync(
    script,
    [
      `Set-Content -Path '${pathFile}' -Value $env:PATH`,
      `Set-Content -Path '${modFile}' -Value $env:PSModulePath`,
      `$p = Start-Process -NoNewWindow -PassThru -FilePath ping.exe -ArgumentList '-n','600','127.0.0.1'`,
      `Set-Content -Path '${pidFile}' -Value $p.Id`,
      'Start-Sleep -Seconds 600',
      '',
    ].join('\r\n'),
  );
  t.after(() => {
    // whatever the assertions say, no ping is left running
    try {
      process.kill(Number(fs.readFileSync(pidFile, 'utf8').trim()));
    } catch {}
  });
  const logs: string[] = [];
  const t0 = Date.now();
  const r = await deps(root, logs).runScript(script, 'ffu-windows', 'ffu-wintest', { TEMP: stage, TMP: stage }, 15_000);
  assert.equal(r.code, -1);
  assert.match(r.timedOut ?? '', /process tree \(powershell pid \d+\) was ended/, JSON.stringify(r));
  assert.equal(r.ended, true);
  assert.ok(Date.now() - t0 < 90_000, 'answered before the grace');
  const given = fs.readFileSync(pathFile, 'utf8').trim().split(';');
  const lc = (x: string) => x.toLowerCase();
  assert.deepEqual(given.slice(0, 4).map(lc), [path.win32.join(sys, 'System32'), sys, path.win32.join(sys, 'System32', 'Wbem'), path.win32.join(sys, 'System32', 'WindowsPowerShell', 'v1.0')].map(lc), given.join(';'));
  assert.ok(given.every((x) => /^[a-z]:[\\/]/i.test(x) && !x.includes('..')), given.join(';'));
  // review of #1874: PowerShell's own modules folder, not the registry's list
  const modules = fs.readFileSync(modFile, 'utf8').trim();
  console.log(`the run's PSModulePath: ${modules}`);
  assert.ok(modules.toLowerCase().split(';').includes(adoptModulePath(sys).toLowerCase()), modules);
  assert.doesNotMatch(modules, /\\Modules\\az_/i, modules);
  const child = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(child > 0);
  let alive = true;
  for (let i = 0; i < 20 && alive; i++) {
    try {
      process.kill(child, 0);
      await new Promise((res) => setTimeout(res, 250));
    } catch {
      alive = false;
    }
  }
  assert.equal(alive, false, `ping ${child} was ended with its parent`);
  console.log(`installer PATH log: ${logs.join(' | ') || '(nothing left out)'}`);
});

test('windows: icacls passes a fresh stage and refuses one labelled Low (w7725 items 3 and 4)', { skip }, async (t) => {
  const root = tmpDir('adopt-stage-', t);
  const d = deps(root);
  const stage = path.join(root, 'stage');
  fs.mkdirSync(stage);
  // icacls runs by System32's path: with an empty PATH it is still found (w7725 item 4)
  const empty = path.join(root, 'empty');
  fs.mkdirSync(empty);
  const keys = Object.keys(process.env).filter((k) => k.toUpperCase() === 'PATH');
  const saved = keys.map((k) => [k, process.env[k]] as const);
  for (const k of keys) process.env[k] = empty;
  try {
    await d.stageCheck(stage);
  } finally {
    for (const [k, v] of saved) process.env[k] = v;
  }
  execFileSync(path.win32.join(sys, 'System32', 'icacls.exe'), [stage, '/setintegritylevel', 'low'], { stdio: 'pipe' });
  await assert.rejects(d.stageCheck(stage), /labelled Low/);
  await assert.rejects(d.stageCheck(path.join(root, 'missing')), /missing could not be read \(ENOENT\)/);
});

test('windows: a Medium stage inside a Low folder is refused, the label read on every folder up to the drive root (w7768 item 3)', { skip }, async (t) => {
  const root = tmpDir('adopt-stage-up-', t);
  const d = deps(root);
  const low = path.join(root, 'low');
  const stage = path.join(low, 'tmp-daemon', 'runner-adopt-x');
  fs.mkdirSync(stage, { recursive: true });
  await d.stageCheck(stage);
  const icacls = path.win32.join(sys, 'System32', 'icacls.exe');
  // `low` alone (an inheritable label would pass down to the folders made already, and the walk would stop at the first)
  execFileSync(icacls, [low, '/setintegritylevel', 'low'], { stdio: 'pipe' });
  // the folders below explicitly Medium, as a worker cannot change: still refused, for the Low folder two above the stage
  execFileSync(icacls, [path.dirname(stage), '/setintegritylevel', '(OI)(CI)medium'], { stdio: 'pipe' });
  execFileSync(icacls, [stage, '/setintegritylevel', '(OI)(CI)medium'], { stdio: 'pipe' });
  assert.match(execFileSync(icacls, [stage], { encoding: 'utf8' }), /Mandatory Label\\Medium Mandatory Level:\(OI\)\(CI\)/);
  await assert.rejects(d.stageCheck(stage), (e: Error) => {
    assert.ok(e.message.includes(`: ${low} is labelled Low,`), e.message);
    return true;
  });
});

test('windows: the adopt helper is built off the event loop, once, before an adoption stages anything (w7768 item 1)', { skip }, async (t) => {
  const root = tmpDir('adopt-helper-', t);
  const logs: string[] = [];
  const d = deps(root, logs);
  let ticks = 0;
  const timer = setInterval(() => ticks++, 5);
  const t0 = Date.now();
  try {
    assert.equal(await d.helperReady(), true, logs.join(' | '));
  } finally {
    clearInterval(timer);
  }
  const ms = Date.now() - t0;
  console.log(`csc build: ${ms} ms, ${ticks} timer ticks meanwhile`);
  assert.ok(ticks > 0, 'timers ran while csc built the helper');
  assert.equal(fs.readdirSync(path.join(root, 'bin')).filter((f) => /^ffrunneradopt-[0-9a-f]{12}\.exe$/.test(f)).length, 1);
  const t1 = Date.now();
  assert.equal(await d.helperReady(), true);
  assert.ok(Date.now() - t1 < 1_000, 'the second call reuses the build');
});

test('windows: the helper deletes with POSIX semantics, so the name goes while another handle holds the file (w7768 item 5)', { skip }, async (t) => {
  const root = tmpDir('adopt-posix-', t);
  const logs: string[] = [];
  const exe = await runnerAdoptHelper(root, (l) => logs.push(l));
  assert.ok(exe, `the helper builds: ${logs.join(' | ')}`);
  const dir = path.join(root, 'r');
  fs.mkdirSync(dir);
  const want = fs.realpathSync.native(dir);
  const file = path.join(dir, '.credentials');
  const mk = () => fs.writeFileSync(file, 'secret');
  const del = (verb: string) => runAsync(exe, [verb, dir, want, '.credentials'], { timeoutMs: 60_000 }).then((r) => parseDeleteAnswer(r, ['.credentials']));

  // POSIX: the name is gone at once, though another program (here Node, which shares DELETE) still holds the file open
  mk();
  let held = fs.openSync(file, 'r');
  try {
    assert.deepEqual(await del('delete'), { gone: ['.credentials'] });
    assert.deepEqual(fs.readdirSync(dir), [], 'no delete-pending name is left while the handle is open');
    fs.writeFileSync(file, 'new');
    assert.equal(fs.readFileSync(file, 'utf8'), 'new', 'the name can be used again at once');
  } finally {
    fs.closeSync(held);
  }
  fs.rmSync(file);

  // the old way, the fallback where a volume has no POSIX delete: with the file held open its name stays, and the helper
  // says so rather than "gone"
  mk();
  held = fs.openSync(file, 'r');
  try {
    const r = await del('delete-old');
    assert.deepEqual(r.gone, []);
    assert.match(r.stopped ?? '', /^\.credentials is still there after its delete \(another program holds it open\)$/, JSON.stringify(r));
  } finally {
    fs.closeSync(held);
  }
  assert.deepEqual(fs.readdirSync(dir), [], 'it went when the last handle closed');
  mk();
  assert.deepEqual(await del('delete-old'), { gone: ['.credentials'] });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('windows: Windows PowerShell runs the installer\'s archive and hash steps with only the adopt env and PATH (w7768 item 6)', { skip }, async (t) => {
  const root = tmpDir('adopt-env-', t);
  const tmp = path.join(root, 'tmp');
  fs.mkdirSync(tmp);
  const script = path.join(root, 'probe.ps1');
  fs.writeFileSync(
    script,
    [
      '$ErrorActionPreference = "Stop"',
      `$d = '${root}'`,
      'Set-Content -Path (Join-Path $d "a.txt") -Value "abc"',
      'Compress-Archive -Path (Join-Path $d "a.txt") -DestinationPath (Join-Path $d "a.zip")',
      'Expand-Archive -Path (Join-Path $d "a.zip") -DestinationPath (Join-Path $d "out")',
      '$h = (Get-FileHash -Algorithm SHA256 (Join-Path $d "out\\a.txt")).Hash',
      'Write-Output "hash $h"',
      // review of #1874: the installer's ScheduledTasks cmdlets load from the same module path
      '$null = Get-Command Get-ScheduledTask,New-ScheduledTaskTrigger,Set-ScheduledTask -ErrorAction Stop',
      'Write-Output "tasks ok"',
      'Write-Output ("psmodulepath " + $env:PSModulePath)',
      'Write-Output ("switch " + [string]$env:FFU_RUNNER_OUTSIDE_ROOT)',
      '',
    ].join('\r\n'),
  );
  const core = [path.win32.join(sys, 'System32'), sys, path.win32.join(sys, 'System32', 'Wbem'), path.win32.join(sys, 'System32', 'WindowsPowerShell', 'v1.0')].join(';');
  const base = adoptBaseEnv({ ...process.env, FFU_RUNNER_OUTSIDE_ROOT: '1', PSModulePath: path.join(root, 'planted') });
  assert.ok(!Object.keys(base).some((k) => /^PSModulePath$/i.test(k)));
  const env = { ...base, PATH: core, PSModulePath: adoptModulePath(sys), TEMP: tmp, TMP: tmp };
  assert.ok(Object.keys(env).every((k) => ['PATH', 'PSModulePath', 'TEMP', 'TMP'].includes(k) || ADOPT_ENV_KEYS.some((a) => a.toLowerCase() === k.toLowerCase())), Object.keys(env).join(','));
  console.log(`PSModuleAnalysisCachePath here: ${process.env.PSModuleAnalysisCachePath ?? '(none)'}`);
  const t0 = Date.now();
  const powershell = path.win32.join(sys, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const r = await runAsync(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { timeoutMs: 120_000, env });
  console.log(`powershell under the adopt env: ${Date.now() - t0} ms`);
  assert.equal(r.code, 0, `${r.stdout}\n${r.stderr}`);
  assert.match(r.stdout, /^hash [0-9A-F]{64}\r?$/m, r.stdout);
  assert.match(r.stdout, /^switch \r?$/m, 'the daemon\'s FFU_RUNNER_ switches never reach the installer');
  assert.doesNotMatch(r.stdout, /planted/i, 'nor its PSModulePath');
  assert.match(r.stdout, /^tasks ok\r?$/m, r.stdout);
  assert.doesNotMatch(r.stdout, /\\Modules\\az_/i, 'nor the registry\'s module folders');
  console.log(r.stdout.split(/\r?\n/).find((l) => l.startsWith('psmodulepath')));
});

test('windows: a registration file reads through its own handle, and a junction swapped in stops the deletes (w7725 items 1 and 2)', { skip }, (t) => {
  const root = tmpDir('adopt-ntfs-', t);
  const files = ['.runner', '.credentials', '.credentials_rsaparams'];
  const mk = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(dir, f), f);
  };
  const src = path.join(root, 'sb', 'w', 'ffu-runners', 'r');
  mk(src);
  // NTFS: the lstat and the handle agree on the file id, so a plain file reads
  assert.equal(readPlainFile(path.join(src, '.runner')).bytes?.toString(), '.runner');
  const other = path.join(root, 'other', 'ffu-runners', 'r');
  mk(other);
  const r = deleteFinal(src, fs.realpathSync.native(src), files, (file) => {
    if (file !== '.credentials') return;
    fs.renameSync(path.join(root, 'sb', 'w'), path.join(root, 'sb', 'w-moved'));
    fs.symlinkSync(path.join(root, 'other'), path.join(root, 'sb', 'w'), 'junction');
  });
  assert.deepEqual(r.gone, ['.runner']);
  assert.match(r.stopped ?? '', /other.* now, not /i);
  assert.deepEqual(fs.readdirSync(other).sort(), files.slice().sort());
});

test('windows: the helper deletes a registration by handle, and stops at a junction or a hard link (review of #1850)', { skip }, async (t) => {
  const root = tmpDir('adopt-handle-', t);
  const logs: string[] = [];
  const exe = await runnerAdoptHelper(root, (l) => logs.push(l));
  assert.ok(exe, `the helper builds: ${logs.join(' | ')}`);
  const del = winDeleteFiles(() => exe);
  const files = ['.runner', '.credentials', '.credentials_rsaparams'];
  const mk = (dir: string) => {
    fs.mkdirSync(dir, { recursive: true });
    for (const f of files) fs.writeFileSync(path.join(dir, f), f);
  };
  const plain = path.join(root, 'plain', 'r');
  mk(plain);
  assert.deepEqual(await del(plain, fs.realpathSync.native(plain), files), { gone: files });
  assert.deepEqual(fs.readdirSync(plain), []);

  // a junction put in place of the folder before the call: the final path is the other folder's, nothing there is deleted
  const src = path.join(root, 'sb', 'w', 'r');
  mk(src);
  const want = fs.realpathSync.native(src);
  const other = path.join(root, 'other', 'r');
  mk(other);
  fs.renameSync(path.join(root, 'sb', 'w'), path.join(root, 'sb', 'w-moved'));
  fs.symlinkSync(path.join(root, 'other'), path.join(root, 'sb', 'w'), 'junction');
  const j = await del(src, want, files);
  assert.deepEqual(j.gone, []);
  assert.match(j.stopped ?? '', /^\.runner is .*other.* now, not /i, JSON.stringify(j));
  assert.deepEqual(fs.readdirSync(other).sort(), files.slice().sort());

  // a hard link in place of a file: two links, so not deleted, and the files after it are left
  const linked = path.join(root, 'linked', 'r');
  mk(linked);
  const keep = path.join(root, 'keep.txt');
  fs.writeFileSync(keep, 'keep');
  fs.rmSync(path.join(linked, '.credentials'));
  fs.linkSync(keep, path.join(linked, '.credentials'));
  const h = await del(linked, fs.realpathSync.native(linked), files);
  assert.deepEqual(h.gone, ['.runner']);
  assert.match(h.stopped ?? '', /^\.credentials is not a plain file with one link now$/, JSON.stringify(h));
  assert.equal(fs.readFileSync(keep, 'utf8'), 'keep');
  assert.deepEqual(fs.readdirSync(linked).sort(), ['.credentials', '.credentials_rsaparams']);
});

test('windows: the helper ends a tree only when the pid is still the installer\'s (review of #1850)', { skip }, async (t) => {
  const root = tmpDir('adopt-pin-', t);
  const logs: string[] = [];
  const exe = await runnerAdoptHelper(root, (l) => logs.push(l));
  assert.ok(exe, `the helper builds: ${logs.join(' | ')}`);
  const ping = path.win32.join(sys, 'System32', 'PING.EXE');
  const live: number[] = [];
  const start = () => {
    const c = spawn(ping, ['-n', '600', '127.0.0.1'], { stdio: 'ignore' });
    assert.ok(c.pid);
    live.push(c.pid);
    return c.pid;
  };
  t.after(() => {
    for (const pid of live) {
      try {
        process.kill(pid);
      } catch {}
    }
  });
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const theirs = start();
  const refused = await winKillTree(() => exe, path.join(root, 'install-ffu-runner.ps1'), process.pid)(theirs);
  assert.equal(refused.code, -2, JSON.stringify(refused));
  assert.match(refused.why ?? '', /^nothing was ended: pid \d+ is another program now: .*ping/i);
  assert.equal(alive(theirs), true, 'a process that does not name the script is left running');
  const ours = start();
  const stranger = await winKillTree(() => exe, '127.0.0.1', 4)(ours);
  assert.equal(stranger.code, -2, JSON.stringify(stranger));
  assert.match(stranger.why ?? '', /was started by pid \d+, not by 4/);
  assert.equal(alive(ours), true, 'a process whose parent is not the given one is left running');
  const k = await winKillTree(() => exe, '127.0.0.1', process.pid)(ours);
  assert.deepEqual(k, { code: 0 });
  for (let i = 0; i < 20 && alive(ours); i++) await new Promise((res) => setTimeout(res, 250));
  assert.equal(alive(ours), false, 'the matching process was ended');
  const gone = await winKillTree(() => exe, 'no-such-script.ps1', process.pid)(ours);
  assert.equal(gone.code, -2, `a pid that ended is not killed: ${JSON.stringify(gone)}`);
});
