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
import { deleteFinal, namesFolder, readPlainFile, realRunnerAdoptDeps, runnerAdoptHelper, taskListed, winDeleteFiles, winKillTree } from './runnerAdopt.ts';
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

test('windows: a timed-out installer\'s whole tree is ended by taskkill /T, and the run answers ended (w7705 F5)', { skip }, async (t) => {
  const root = tmpDir('adopt-kill-', t);
  const stage = path.join(root, 'tmp-daemon', 'runner-adopt-x');
  fs.mkdirSync(stage, { recursive: true });
  const script = path.join(stage, 'install-ffu-runner.ps1');
  const pidFile = path.join(root, 'child.pid');
  const pathFile = path.join(root, 'path.txt');
  // the PATH it was given; then a child that holds the run's pipes as rustup-init would, then a long wait
  fs.writeFileSync(
    script,
    [
      `Set-Content -Path '${pathFile}' -Value $env:PATH`,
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
  await assert.rejects(d.stageCheck(path.join(root, 'missing')), /icacls could not read/);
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
  const exe = runnerAdoptHelper(root, (l) => logs.push(l));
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
  const exe = runnerAdoptHelper(root, (l) => logs.push(l));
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
