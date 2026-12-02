// w7725: ffu_runner_adopt's Windows hands for real (machine/runnerAdopt.ts realRunnerAdoptDeps): schtasks' CSV listing and
// /xml definition read through the daemon's own runAsync (whether either comes as UTF-16 is printed, so the run measures
// it), taskkill /T ending the installer's whole tree, icacls refusing a stage labelled Low, and NTFS file ids and junctions
// for the reads and deletes of a registration. Windows CI only: it makes and deletes a scheduled task of its own.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { deleteFinal, namesFolder, readPlainFile, realRunnerAdoptDeps, taskListed } from './runnerAdopt.ts';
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
  // a child that holds the run's pipes as rustup-init would, then a long wait
  fs.writeFileSync(script, [`$p = Start-Process -NoNewWindow -PassThru -FilePath ping.exe -ArgumentList '-n','600','127.0.0.1'`, `Set-Content -Path '${pidFile}' -Value $p.Id`, 'Start-Sleep -Seconds 600', ''].join('\r\n'));
  const logs: string[] = [];
  const t0 = Date.now();
  const r = await deps(root, logs).runScript(script, 'ffu-windows', 'ffu-wintest', { TEMP: stage, TMP: stage }, 15_000);
  assert.equal(r.code, -1);
  assert.match(r.timedOut ?? '', /process tree \(powershell pid \d+\) was ended/, JSON.stringify(r));
  assert.equal(r.ended, true);
  assert.ok(Date.now() - t0 < 60_000, 'answered well before the grace');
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
  await d.stageCheck(stage);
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
