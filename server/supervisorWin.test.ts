import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import * as win from './machineDeployWin.ts';
import { SUPERVISOR_HAS_DAEMON, winControlAnswer } from './machineDeploy.ts';
import { powershell } from './testPowershell.ts';
import { tmpDir } from './testTmp.ts';
import { type Rig, ELIGIBLE_PS, readState, rebootState, rig, skip, stopRun, until } from './supervisorWinRig.ts';

// w6784: the supervisor (run-daemon.ps1) under real PowerShell: a daemon stuck mid-exit, a held log, restarts and stops; and
// w6792's episode a fresh daemon that says it works ends (its 40 s window is most of this file's time).
//
// One of three files (with the rig in server/supervisorWinRig.ts), so these real-PowerShell tests, which run one after
// another inside a file, run beside each other and no one file sets a shard's whole time (w7031).

test('windows (real PowerShell): a daemon stuck mid-exit is ended again, then left behind and a fresh one started beside it (w6784)', { skip }, async (t) => {
  const r = rig(t, 'stuck,yield');
  const { code } = await r.run({ noKill: true });
  assert.equal(code, 0, r.log());
  const [stuck, fresh] = r.pids();
  assert.equal(stuck.what, 'stuck');
  assert.equal(fresh?.what, 'yield', r.log());
  const log = r.log();
  assert.match(log, new RegExp(`the daemon, pid ${stuck.pid}, said it ends \\(test: stuck\\) \\d+ s ago and has still not exited: ending it again \\(w6784\\)`));
  assert.match(log, new RegExp(`the daemon, pid ${stuck.pid}, is still there: it is stuck mid-exit; left behind, a fresh one starts beside it \\(w6784\\)`));
  assert.match(log, new RegExp(`started the daemon, pid ${fresh.pid}`));
  assert.ok(log.indexOf('left behind') < log.indexOf(`started the daemon, pid ${fresh.pid}`));
  // The stuck one really still runs: left behind, never waited on.
  assert.doesNotThrow(() => process.kill(stuck.pid, 0));
  const state = readState(path.join(r.dir, 'logs', win.SUPERVISOR_STATE));
  assert.deepEqual([state.abandoned].flat(), [stuck.pid]);
  if (process.platform === 'win32') assert.match(log, /daemon\.log is still held \(abandoned daemon pid\(s\) \d+\); this daemon writes daemon\.held1\.log/);
});

test('windows (real PowerShell): with supervisor-warn-only a daemon stuck mid-exit is only logged, and waited for (w6784)', { skip }, async (t) => {
  const r = rig(t, 'stuck,yield');
  fs.writeFileSync(path.join(r.dir, win.SUPERVISOR_WARN_ONLY), '');
  const done = r.run({ noKill: true });
  await until('the stuck line', () => /it is stuck mid-exit; .* says warn only/.test(r.log()));
  await new Promise((res) => setTimeout(res, 1500));
  assert.equal(r.pids().length, 1, 'no fresh daemon beside it');
  process.kill(r.pids()[0].pid, 'SIGKILL');
  assert.equal((await done).code, 0);
  assert.match(r.log(), /has exited after all/);
  assert.equal(r.pids()[1].what, 'yield');
});

test('windows (real PowerShell): a restart over ssh asks the live supervisor, with no Task Scheduler; a start leaves its daemon be (w6784)', { skip }, async (t) => {
  const r = rig(t, 'live,yield');
  const done = r.run();
  const state = path.join(r.dir, 'logs', win.SUPERVISOR_STATE);
  await until('the supervisor state', () => fs.existsSync(state) && /"daemonPid":\d+/.test(fs.readFileSync(state, 'utf8')));
  const ps = (action: 'start' | 'restart') =>
    new Promise<string>((resolve, reject) => {
      const s = win.controlScript(action, r.dir);
      const f = path.join(r.dir, `${action}.ps1`);
      fs.writeFileSync(f, s);
      execFile(powershell!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { timeout: 90_000, env: { ...process.env, USERPROFILE: process.env.USERPROFILE ?? r.dir } }, (e, out, err) => (e ? reject(new Error(`${e.message}\n${out}\n${err}`)) : resolve(out)));
    });
  await until("the daemon's first run", () => r.pids().length === 1);
  const live = r.pids()[0].pid;
  const started = await ps('start');
  assert.match(started, new RegExp(`supervisor=\\d+ daemonPid=${live}`));
  assert.doesNotMatch(started, /started=/, 'the task route is skipped');
  assert.match(winControlAnswer(started), new RegExp(`its supervisor \\(pid \\d+\\) ${SUPERVISOR_HAS_DAEMON.replace(/[()]/g, '\\$&')} pid ${live}`));
  assert.equal(r.pids().length, 1, 'a start ended nothing');
  const restarted = await ps('restart');
  assert.match(restarted, /restartedBy=supervisor daemonPid=\d+/, restarted);
  assert.doesNotMatch(restarted, /stopped=|started=/, 'neither Stop-FFDaemon nor the task ran');
  // The fresh daemon writes its pid once node has started, which can come after the supervisor's answer on a loaded machine.
  await until('the fresh daemon', () => r.pids().length >= 2);
  const fresh = r.pids()[1];
  assert.equal(fresh.what, 'yield');
  assert.match(winControlAnswer(restarted), new RegExp(`its supervisor \\(pid \\d+\\) started a fresh daemon, pid ${fresh.pid}, in place of pid ${live}, without the Task Scheduler`));
  assert.equal((await done).code, 0);
  assert.match(r.log(), /a restart was asked \(machine_daemon restart over ssh\): ending the daemon/);
  assert.throws(() => process.kill(live, 0), 'the old daemon was ended');
  assert.ok(!fs.existsSync(path.join(r.dir, 'logs', win.SUPERVISOR_REQUEST)), 'the request was taken');
});

// w7797: a start or restart tells a live supervisor by the "at" in its state, never the file's time. Read in the supervisor's
// swap (Put-File), Get-Item answered a LastWriteTimeUtc of 1601, which ended askSupervisor's tries at once as a stale
// supervisor (21 of 23 failed asks in a race on LothDesktop), and CI run 46979647356's start went the Task Scheduler route.
// The file's time is set to disagree with its "at" both ways: only the "at" may decide.
test('windows (real PowerShell): a start tells a live supervisor by the "at" in its state, not the file time (w7797)', { skip }, async (t) => {
  const dir = tmpDir('ffsup-ask-', t as never);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const block = /\$ErrorActionPreference = 'Continue'\n\$viaSupervisor = \$false\n[\s\S]*?\n\$ErrorActionPreference = 'Stop'/.exec(win.controlScript('start', dir))?.[0];
  assert.ok(block, 'askSupervisor in controlScript');
  const ask = async (atAgoS: number, fileAgoS: number) => {
    const state = path.join(logs, win.SUPERVISOR_STATE);
    // As Beat writes it: ConvertTo-Json of a round-trip ("o") UTC time, seven digits of fraction.
    const at = new Date(Date.now() - atAgoS * 1000).toISOString().replace('Z', '0000Z');
    fs.writeFileSync(state, '\ufeff' + JSON.stringify({ pid: process.pid, daemonPid: 4242, abandoned: [], at }));
    const file = new Date(Date.now() - fileAgoS * 1000);
    fs.utimesSync(state, file, file);
    const script = `$F = '${dir.replace(/'/g, "''")}'\n${block}\n'via=' + $viaSupervisor`;
    return new Promise<string>((resolve, reject) =>
      execFile(powershell!, ['-NoProfile', '-NonInteractive', '-Command', script], (e, o, err) => (e ? reject(new Error(`${e.message}\n${o}\n${err}`)) : resolve(o))),
    );
  };
  const fresh = await ask(0, 3600);
  assert.match(fresh, new RegExp(`supervisor=${process.pid} daemonPid=4242`), fresh);
  assert.match(fresh, /via=True/, fresh);
  const stale = await ask(win.SUPERVISOR_FRESH_S + 60, 0);
  assert.doesNotMatch(stale, /supervisor=/, stale);
  assert.match(stale, /via=False/, stale);
});

test('windows (real PowerShell): a held daemon.log gets daemon.held1.log, and the next rotation keeps both as archives (w6784)', { skip }, async (t) => {
  const dir = tmpDir('ffsup-rot-', t as never);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  fs.writeFileSync(path.join(logs, 'daemon.log'), 'old run\n');
  const s = win.supervisorScript(process.execPath, false);
  const fn = /function Rotate-Out\(\$base\) \{[\s\S]*?\n\}\n/.exec(s)?.[0];
  assert.ok(fn, 'Rotate-Out in supervisorScript');
  const script = [
    '$logs = $env:FFLOGS',
    fn,
    // daemon.log is held: its move fails, as a stuck process's open handle makes it on Windows.
    'function Move-Item { param($LiteralPath, $Destination, $ErrorAction) if ((Split-Path -Leaf $LiteralPath) -eq "daemon.log") { throw "held" } else { Microsoft.PowerShell.Management\\Move-Item -LiteralPath $LiteralPath -Destination $Destination } }',
    '"first=" + (Rotate-Out "daemon")',
    'Set-Content -LiteralPath (Join-Path $logs "daemon.held1.log") -Value "fresh run"',
    'Remove-Item Function:\\Move-Item',
    '"second=" + (Rotate-Out "daemon")',
  ].join('\n');
  const out = await new Promise<string>((resolve, reject) =>
    execFile(powershell!, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, FFLOGS: logs } }, (e, o, err) => (e ? reject(new Error(`${e.message}\n${o}\n${err}`)) : resolve(o))),
  );
  assert.match(out, /first=daemon\.held1\.log/);
  assert.match(out, /second=daemon\.log/);
  const archives = fs.readdirSync(logs).filter((f) => /^daemon\.log\.\d{8}T\d{9}Z(-\d+)?$/.test(f));
  assert.equal(archives.length, 2, fs.readdirSync(logs).join(', '));
  assert.deepEqual(archives.map((f) => fs.readFileSync(path.join(logs, f), 'utf8').trim()).sort(), ['fresh run', 'old run']);
});

test('windows (real PowerShell): a restart request older than the asker waits is dropped, a fresh one taken once (w6790)', { skip }, async (t) => {
  const dir = tmpDir('ffsup-req-', t as never);
  const logs = path.join(dir, 'logs');
  fs.mkdirSync(logs);
  const req = path.join(logs, win.SUPERVISOR_REQUEST);
  const s = win.supervisorScript(process.execPath, false);
  const fn = /function Take-Request \{[\s\S]*?\n\}\n/.exec(s)?.[0];
  assert.ok(fn, 'Take-Request in supervisorScript');
  const script = [
    '$logs = $env:FFLOGS',
    `$request = Join-Path $logs '${win.SUPERVISOR_REQUEST}'`,
    '$log = Join-Path $logs "supervisor.log"',
    'function Say($line) { $line | Out-File $log -Append -Encoding utf8 }',
    fn,
    '"old=" + [string](Take-Request)',
    `Set-Content -LiteralPath $request -Value '{"why":"fresh ask"}'`,
    '"fresh=" + [string](Take-Request)',
    '"again=" + [string](Take-Request)',
  ].join('\n');
  fs.writeFileSync(req, JSON.stringify({ why: 'left behind' }));
  const old = new Date(Date.now() - (win.SUPERVISOR_ANSWER_S + 30) * 1000);
  fs.utimesSync(req, old, old);
  const out = await new Promise<string>((resolve, reject) =>
    execFile(powershell!, ['-NoProfile', '-NonInteractive', '-Command', script], { env: { ...process.env, FFLOGS: logs } }, (e, o, err) => (e ? reject(new Error(`${e.message}\n${o}\n${err}`)) : resolve(o))),
  );
  assert.match(out, /^old=\s*$/m, out);
  assert.match(out, /^fresh=fresh ask\s*$/m, out);
  assert.match(out, /^again=\s*$/m, out);
  assert.ok(!fs.existsSync(req));
  assert.match(fs.readFileSync(path.join(logs, 'supervisor.log'), 'utf8'), /dropped a restart request \d+ s old/);
});

test('windows (real PowerShell): an asked restart starts at once but keeps the back-off for the next exit (w6784 Worker update CI)', { skip }, async (t) => {
  const r = rig(t, 'live,live,yield', { delay: 1 });
  const done = r.run();
  await until("the daemon's first run", () => r.pids().length === 1);
  fs.writeFileSync(path.join(r.dir, 'logs', win.SUPERVISOR_REQUEST), JSON.stringify({ why: 'test ask' }));
  await until('the asked restart', () => r.pids().length === 2);
  // The second daemon is ended from outside (as an update's Stop-FFDaemon does): the supervisor waits its back-off.
  process.kill(r.pids()[1].pid, 'SIGKILL');
  assert.equal((await done).code, 0, r.log());
  const log = r.log();
  assert.match(log, /a restart was asked \(test ask\)/);
  assert.match(log, /starting it again in 0 s/, 'the asked restart starts at once');
  const waits = [...log.matchAll(/starting it again in (\d+) s/g)].map((m) => +m[1]);
  assert.ok(waits.at(-1)! >= 2, `the exit after an asked restart waits its back-off, not 0: ${waits.join(', ')}\n${log}`);
});

// w6862: Stop-FFDaemon's stop request, run as a job below the supervisor's integrity runs it: it asks and waits, and kills
// nothing itself (a Medium job can neither read nor end a High supervisor on a UAC-off runner, w6662).
const askStop = (r: Rig, why: string) =>
  new Promise<string>((resolve, reject) => {
    const f = path.join(r.dir, 'stop.ps1');
    fs.writeFileSync(f, `${win.stopScript(false, r.dir).replace(/'stopped=' \+ \(Stop-FFDaemon\)\n?$/, '')}$at = Request-FFSupervisorStop '${why}'\nWait-FFSupervisorStop $at\n'waited=' + [int]([DateTime]::UtcNow - $at).TotalSeconds\n`);
    execFile(powershell!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', f], { timeout: 90_000, env: { ...process.env, USERPROFILE: process.env.USERPROFILE ?? r.dir } }, (e, out, err) => (e ? reject(new Error(`${e.message}\n${out}\n${err}`)) : resolve(out)));
  });

test('windows (real PowerShell): a stop it cannot kill ends the supervisor and its daemon, and one started after an earlier stop runs on (w6862)', { skip }, async (t) => {
  const r = rig(t, 'live,live');
  // An earlier stop's file: this supervisor started after it, so it is not for this one.
  fs.mkdirSync(path.join(r.dir, 'logs'), { recursive: true });
  fs.writeFileSync(path.join(r.dir, 'logs', win.SUPERVISOR_STOP), JSON.stringify({ id: 'earlier', why: 'an earlier stop', at: new Date().toISOString() }));
  const done = r.run();
  await until("the daemon's first run", () => r.pids().length === 1);
  await new Promise((res) => setTimeout(res, 1000));
  assert.doesNotMatch(r.log(), /a stop was asked/, 'the earlier stop is not taken');
  const live = r.pids()[0].pid;
  const out = await askStop(r, 'test stop');
  assert.match(out, /waited=\d+/, out);
  assert.equal((await done).code, 0, r.log());
  assert.match(r.log(), new RegExp(`a stop was asked \\(test stop\\): ending the daemon, pid ${live}, and this supervisor \\(w6862\\)`), r.log());
  assert.throws(() => process.kill(live, 0), 'the daemon was ended by its supervisor');
  assert.equal(r.pids().length, 1, 'no daemon was started again');
});

test('windows (real PowerShell): a stop during the back-off ends the supervisor before it starts the daemon again (w6862, Worker update CI run 46196699062)', { skip }, async (t) => {
  // A 10 s back-off after the kill: the unload's Stop-FFDaemon ended the daemon, and the supervisor it could not end waited.
  const r = rig(t, 'live,live', { delay: 5 });
  const done = r.run();
  await until("the daemon's first run", () => r.pids().length === 1);
  process.kill(r.pids()[0].pid, 'SIGKILL');
  await until('the back-off', () => /starting it again in [1-9]\d* s/.test(r.log()));
  await askStop(r, 'test unload');
  assert.equal((await done).code, 0, r.log());
  assert.match(r.log(), /a stop was asked \(test unload\): this supervisor ends and starts no daemon \(w6862\)/, r.log());
  assert.equal(r.pids().length, 1, 'no daemon was started again');
});

// w6792: the self-reboot, warn only (lothsahn's lockout rule: stage 1 logs "would reboot now, reason X" and tells the portal).
// Each test runs the whole supervisor with a 3 s stuck window for the 900 s one: a daemon stuck mid-exit is left behind (w6784)
// and a fresh `live` one never says it works, so the episode goes on; stop.txt then ends the run.

test('windows (real PowerShell): a fresh daemon that says it works ends the stuck episode: no reboot (w6792)', { skip }, async (t) => {
  // w6834: the fresh daemon must say it works inside the window, so this test's window outlasts a machine-wide stall: with
  // 3 s it lost to one on BEAST (the fresh daemon linked at 3.0 s and "would reboot now" came first). The wait after the
  // episode ends still runs past the window counted from the episode's start, so a timer left running would still show.
  const LINKED_AFTER_S = 40;
  const r = rig(t, 'stuck,linked', { rebootAfterS: LINKED_AFTER_S });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const done = r.run({ noKill: true });
  await until('the episode over', () => r.log().includes('the episode is over'));
  const began = Date.parse(/a stuck episode began at (\S+?\.\d{3})\d*Z/.exec(r.log())![1] + 'Z');
  await new Promise((res) => setTimeout(res, Math.max(0, began + (LINKED_AFTER_S + 1.5) * 1000 - Date.now())));
  await stopRun(r, done);
  const [, fresh] = r.pids();
  assert.match(r.log(), new RegExp(`self-reboot: the daemon, pid ${fresh.pid}, works \\(linked to the portal\\) \\d+ min after the stuck state began: the episode is over, no reboot \\(w6792\\)`));
  assert.doesNotMatch(r.log(), /would reboot now/);
  const st = rebootState(r.dir);
  assert.equal(st.stuckSince, undefined);
  assert.equal(st.last, undefined);
});
