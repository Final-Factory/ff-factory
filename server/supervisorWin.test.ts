import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import * as win from './machineDeployWin.ts';
import { SUPERVISOR_HAS_DAEMON, winControlAnswer } from './machineDeploy.ts';
import { DAEMON_ENDING_MARKER } from '../machine/freezeWatch.ts';
import { DAEMON_ALIVE, SELF_REBOOT_STATE } from '../machine/selfReboot.ts';
import { powershell } from './testPowershell.ts';
import { tmpDir } from './testTmp.ts';

// w6784, stage 2: the whole supervisor (run-daemon.ps1) run by real PowerShell (Windows PowerShell 5.1 on Windows, pwsh on
// macOS and Linux) against a fake daemon whose every run does what plan.txt says: `stuck` writes its ending marker and never
// exits, `live` runs until it is ended, `yield` exits 75 at once (DAEMON_YIELD_EXIT), which ends the supervisor and the test.
// A process stuck mid-exit cannot be made on purpose, so a stuck run's kill is a no-op (the supervisor's Stop-Held, which
// ends the daemon through its held handle, made empty); on Windows that run then really holds daemon.log, as BEAST's pid
// 16100 did.

const FAKE_DAEMON = `const fs = process.getBuiltinModule('node:fs');
const path = process.getBuiltinModule('node:path');
const dir = path.dirname(process.argv[process.argv.length - 1]);
const count = path.join(dir, 'runs.txt');
const n = (fs.existsSync(count) ? +fs.readFileSync(count, 'utf8') : 0) + 1;
fs.writeFileSync(count, String(n));
const what = fs.readFileSync(path.join(dir, 'plan.txt'), 'utf8').trim().split(',')[n - 1] || 'yield';
fs.appendFileSync(path.join(dir, 'pids.txt'), process.pid + ' ' + what + '\\n');
console.log('run ' + n + ': ' + what);
// The heartbeat is written as machine/selfReboot.ts writeAlive writes it, to a temp file renamed over it, so the supervisor
// never reads it half written (w6834: an in-place write read as torn under load dropped the portal hold, and it rebooted).
const alive = (o) => {
  const file = path.join(dir, 'logs', '${DAEMON_ALIVE}');
  try { fs.writeFileSync(file + '.' + process.pid + '.tmp', JSON.stringify(o)); fs.renameSync(file + '.' + process.pid + '.tmp', file); } catch { }
};
if (what === 'yield') process.exit(75);
if (what === 'stuck') fs.writeFileSync(path.join(dir, 'logs', '${DAEMON_ENDING_MARKER}'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), why: 'test: stuck' }));
// w6792: \`linked\` says it works as a real daemon does (machine/selfReboot.ts writeAlive); stop.txt ends any run with 75.
// \`linkedstuck\` said it works once, then 1 s later writes its ending marker and never exits: its heartbeat is still fresh.
if (what === 'linkedstuck') {
  alive({ pid: process.pid, at: new Date().toISOString(), linked: true });
  setTimeout(() => fs.writeFileSync(path.join(dir, 'logs', '${DAEMON_ENDING_MARKER}'), JSON.stringify({ pid: process.pid, at: new Date().toISOString(), why: 'test: stuck' })), 1000);
}
// \`unreachable\` works but cannot reach the portal: its last failed try is now while portal-down.txt is there, and stays at
// the last one once it is gone (machine/daemon.ts portalUnreachable).
if (what === 'unreachable') {
  let at = new Date().toISOString();
  setInterval(() => {
    if (fs.existsSync(path.join(dir, 'portal-down.txt'))) at = new Date().toISOString();
    alive({ pid: process.pid, at: new Date().toISOString(), linked: false, portalUnreachable: { at, why: 'no link: test: ECONNREFUSED' } });
  }, 100);
}
if (what === 'linked') setInterval(() => alive({ pid: process.pid, at: new Date().toISOString(), linked: true }), 100);
setInterval(() => {
  if (fs.existsSync(path.join(dir, 'stop.txt'))) process.exit(75);
}, 100);
`;

interface Rig {
  dir: string;
  log: () => string;
  pids: () => { pid: number; what: string }[];
  run: (opts?: { noKill?: boolean }) => Promise<{ code: number | null; took: number }>;
  end: () => void;
}

// A state file the supervisor swaps in, read as its readers do: a read in the swap finds none or finds it busy, so up to 20
// tries 50 ms apart (w6792; machineDeployWin.ts Put-File).
function readState(file: string) {
  for (let i = 0; ; i++) {
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    } catch (e) {
      if (i >= 19) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}

// w6792: the self-reboot's readers made files the test writes: elig.ps1 answers the eligibility check (not eligible unless a
// test writes another), idle.txt the console's idle seconds, console.txt why the console is not this session's (empty: it is).
const NOT_ELIGIBLE_PS = "param($taskName) [pscustomobject]@{ eligible = $false; why = 'test: not eligible'; task = $null }";
const ELIGIBLE_PS = "param($taskName) [pscustomobject]@{ eligible = $true; why = 'test: eligible'; task = $true }";

// w6792: the reboot itself is never reachable from a test ("Reboot no machine while building or testing this"): shutdown.exe's
// call and NtShutdownSystem's are replaced by fakes, the native helper's source is blanked, and the rig refuses a script that
// still has either. Run-Shutdown appends its comment to shutdown.txt and answers shutdown-code.txt (0 when there is none,
// "hang" for no answer); Nt-Reboot appends to nt.txt and answers as a refused NtShutdownSystem would.
const FAKE_SHUTDOWN = `function Run-Shutdown($comment) { Add-Content -LiteralPath (Join-Path $F 'shutdown.txt') -Value $comment; $c = Get-Content -LiteralPath (Join-Path $F 'shutdown-code.txt') -Raw -ErrorAction SilentlyContinue; if (-not $c) { return 0 }; if ($c.Trim() -eq 'hang') { return $null }; [int]$c.Trim() }
function Nt-Reboot { Add-Content -LiteralPath (Join-Path $F 'nt.txt') -Value 'nt'; 'test: NtShutdownSystem answered 0xC0000061' }`;
const REAL_REBOOT = [/shutdown\.exe'/i, /\[FFSelfReboot\]::Reboot/, /NtShutdownSystem\(/, /DllImport/, /Restart-Computer|InitiateSystemShutdown|ExitWindowsEx/i];

interface RigOpts {
  delay?: number;
  rebootAfterS?: number;
  // The live switch: off (warn only) unless a test asks, whatever SUPERVISOR_REBOOT_LIVE says.
  live?: boolean;
  youngS?: number;
  portalHoldS?: number;
  rebootFallbackS?: number;
  eligWaitS?: number;
  eligEveryS?: number;
}

function rig(t: { after: (fn: () => void) => void }, plan: string, opts: RigOpts = {}): Rig {
  // The fake daemons end before the folder goes (after hooks run in the order they were added): Windows keeps a live
  // process's files, and the removal failed with EPERM on CI.
  let dir = '';
  t.after(() => end());
  dir = tmpDir('ffsup-', t as never);
  fs.mkdirSync(path.join(dir, 'app', 'machine'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'app', 'machine', 'daemon.ts'), FAKE_DAEMON);
  fs.writeFileSync(path.join(dir, 'daemon.json'), '{}');
  fs.writeFileSync(path.join(dir, 'plan.txt'), plan);
  fs.writeFileSync(path.join(dir, 'elig.ps1'), NOT_ELIGIBLE_PS);
  fs.writeFileSync(path.join(dir, 'idle.txt'), '99999');
  let s = win.supervisorScript(process.execPath, false);
  const swap = (from: string, to: string) => {
    assert.ok(s.includes(from), `the supervisor has ${from}`);
    s = s.replace(from, to);
  };
  swap(`$rebootAfterS = ${win.SUPERVISOR_REBOOT_AFTER_S}
`, `$rebootAfterS = ${opts.rebootAfterS ?? win.SUPERVISOR_REBOOT_AFTER_S}
`);
  swap('.AddScript($eligCheck)', ".AddScript((Get-Content -LiteralPath (Join-Path $F 'elig.ps1') -Raw))");
  swap(`$rebootLive = $${win.SUPERVISOR_REBOOT_LIVE}\n`, `$rebootLive = $${opts.live ?? false}\n`);
  swap(`$youngS = ${win.SUPERVISOR_PORTAL_HOLD_S}\n`, `$youngS = ${opts.youngS ?? 0}\n`);
  swap(`$portalHoldS = ${win.SUPERVISOR_PORTAL_HOLD_S}\n`, `$portalHoldS = ${opts.portalHoldS ?? win.SUPERVISOR_PORTAL_HOLD_S}\n`);
  swap(`$rebootFallbackS = ${win.SUPERVISOR_REBOOT_FALLBACK_S}\n`, `$rebootFallbackS = ${opts.rebootFallbackS ?? win.SUPERVISOR_REBOOT_FALLBACK_S}\n`);
  swap('$eligWaitS = 120\n', `$eligWaitS = ${opts.eligWaitS ?? 120}\n`);
  swap(`$eligEveryS = ${win.SUPERVISOR_ELIGIBLE_EVERY_S}\n`, `$eligEveryS = ${opts.eligEveryS ?? win.SUPERVISOR_ELIGIBLE_EVERY_S}\n`);
  s = s.replace(/^function Run-Shutdown\(\$comment\) \{[\s\S]*?\n\}\n/m, '').replace(/^function Nt-Reboot \{.*$/m, FAKE_SHUTDOWN);
  s = s.replace(/^\$nativeSrc = @'\n[\s\S]*?\n'@$/m, "$nativeSrc = ''");
  for (const real of REAL_REBOOT) assert.doesNotMatch(s, real, 'no test can reach a real reboot');
  assert.ok(s.includes("Join-Path $F 'shutdown.txt'") && s.includes("Join-Path $F 'nt.txt'"), 'the reboot calls are fakes');
  s = s.replace(/^function Idle-S \{.*$/m, "function Idle-S { [double](Get-Content -LiteralPath (Join-Path $F 'idle.txt') -Raw) }");
  s = s.replace(/^function Console-Why \{.*$/m, "function Console-Why { $c = Get-Content -LiteralPath (Join-Path $F 'console.txt') -Raw -ErrorAction SilentlyContinue; if ($c) { $c.Trim() } }");
  assert.ok(s.includes("Join-Path $F 'idle.txt'") && s.includes("Join-Path $F 'console.txt'"), 'the console readers are stubbed');
  // Test speed: 1 s to call a marked daemon stuck, 200 ms steps, 1 s for a kill to take, no back-off.
  s = s.replace(`$stuckAfter = ${win.SUPERVISOR_STUCK_AFTER_S}\n`, '$stuckAfter = 1\n').replace('$waitStepMs = 5000\n', '$waitStepMs = 200\n').replace('$p.WaitForExit(15000)', '$p.WaitForExit(1000)').replace(/\$delay = 10\b/g, `$delay = ${opts.delay ?? 0}`).replace('$leftWaitS = 10\n', '$leftWaitS = 0\n');
  if (process.platform !== 'win32') s = s.replace(/-WindowStyle Hidden /g, '').replace("'machine\\daemon.ts'", "'machine/daemon.ts'");
  const pids = () =>
    fs.existsSync(path.join(dir, 'pids.txt'))
      ? fs
          .readFileSync(path.join(dir, 'pids.txt'), 'utf8')
          .trim()
          .split(/\r?\n/)
          .map((l) => ({ pid: +l.split(' ')[0], what: l.split(' ')[1] }))
      : [];
  function end() {
    if (!dir) return;
    for (const p of pids()) {
      try {
        process.kill(p.pid, 'SIGKILL');
      } catch {
        // Gone already.
      }
    }
  }
  return {
    dir,
    pids,
    end,
    log: () => (fs.existsSync(path.join(dir, 'logs', 'supervisor.log')) ? fs.readFileSync(path.join(dir, 'logs', 'supervisor.log'), 'utf8') : ''),
    run: ({ noKill } = {}) => {
      const script = path.join(dir, 'run-daemon.ps1');
      const held = 'function Stop-Held($p) { $p.Kill() }';
      assert.ok(s.includes(held), 'the supervisor ends its daemon through Stop-Held');
      fs.writeFileSync(script, noKill ? s.replace(held, 'function Stop-Held($p) { }') : s);
      const t0 = Date.now();
      return new Promise((resolve) => {
        // 'exit', not execFile's close: a daemon left behind inherits the supervisor's output handles on Windows and keeps
        // them open, so a wait for the pipes to close lasted until the timeout (66 s on CI).
        const c = spawn(powershell!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: 'ignore' });
        // A supervisor that hangs is ended; 180 s outlasts a machine-wide stall (w6834, below).
        const timer = setTimeout(() => c.kill(), 180_000);
        c.on('exit', (code) => {
          clearTimeout(timer);
          resolve({ code, took: Date.now() - t0 });
        });
      });
    },
  };
}

// w6834: each wait outlasts a machine-wide stall. On BEAST on 2026-11-28 the test processes' heartbeats ran up to 35 s late
// and the w6809 review's test timed out at 30 s waiting for "portal held", which a later run on the same code passed. What
// each test waits for is a line the supervisor writes once its own steps run, so a longer deadline holds every assertion and
// only a real failure reaches it; it is looked at every 100 ms, so a pass takes no longer.
const until = async (what: string, ok: () => boolean, ms = 120_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 100))) if (ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};

const skip = !powershell && 'no PowerShell here';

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
const REBOOT_AFTER_S = 3;
const rebootState = (dir: string) => readState(path.join(dir, 'logs', SELF_REBOOT_STATE));
// w6834: the supervisor logs a held reboot before it writes its state (Say, then Write-RebootState), so a test that reads the
// state waits for it rather than reading it the moment the line shows: under a machine-wide stall that gap grew past the read.
const skipWhy = (dir: string) => {
  try { return String(rebootState(dir)?.skip?.why ?? ''); } catch { return ''; }
};
const stopRun = async (r: Rig, done: Promise<{ code: number | null }>) => {
  fs.writeFileSync(path.join(r.dir, 'stop.txt'), '');
  const { code } = await done;
  assert.equal(code, 0, r.log());
};

test('windows (real PowerShell): a stuck episode with no working daemon 15 minutes on says "would reboot now", once, and reboots nothing (w6792)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const done = r.run({ noKill: true });
  await until('would reboot', () => r.log().includes('would reboot now'));
  await new Promise((res) => setTimeout(res, 1500));
  await stopRun(r, done);
  const log = r.log();
  const [stuck] = r.pids();
  assert.match(log, /self-reboot: eligible: test: eligible; mode warn only \(w6792\)/);
  assert.match(log, new RegExp(`self-reboot: a stuck episode began at \\S+ \\(pid ${stuck.pid} said it ends \\(test: stuck\\) and did not exit\\)`));
  assert.match(log, new RegExp(`self-reboot: would reboot now \\(warn only\\), reason: the daemon was stuck \\d+ min \\(pid ${stuck.pid} said it ends \\(test: stuck\\) and did not exit\\) and this supervisor's own recovery brought back no working daemon \\(w6792\\)`));
  assert.equal(log.match(/would reboot now/g)?.length, 1, 'once per episode');
  assert.ok(log.indexOf('stuck episode began') < log.indexOf('would reboot now'));
  // The timing: not before the window, counted from when the daemon said it ends (its marker), and not long after.
  const st = rebootState(r.dir);
  assert.equal(st.mode, 'warn');
  assert.equal(st.eligible, true);
  assert.equal(st.last.mode, 'warn');
  const waited = (Date.parse(st.last.at) - Date.parse(st.last.stuckSince)) / 1000;
  assert.ok(waited >= REBOOT_AFTER_S && waited < REBOOT_AFTER_S + 10, `answered ${waited} s after the stuck state began`);
  assert.equal(st.stuckSince, st.last.stuckSince, 'the episode is still going on');
  assert.equal(st.lastLiveAt, undefined, 'a warning is no reboot: the rate guard does not count it');
  assert.ok(!fs.existsSync(path.join(r.dir, 'shutdown.txt')) && !fs.existsSync(path.join(r.dir, 'nt.txt')), 'warn only calls neither reboot');
});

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

test('windows (real PowerShell): a heartbeat the stuck daemon wrote before it said it ends does not end the episode (w6809 review)', { skip }, async (t) => {
  // supervisor-warn-only keeps the stuck daemon (w6784), so the supervisor's daemon is still the one whose heartbeat is fresh.
  const r = rig(t, 'linkedstuck,yield', { rebootAfterS: REBOOT_AFTER_S });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  fs.writeFileSync(path.join(r.dir, win.SUPERVISOR_WARN_ONLY), '');
  const done = r.run({ noKill: true });
  await until('would reboot', () => r.log().includes('would reboot now'));
  await stopRun(r, done);
  assert.match(r.log(), /self-reboot: a stuck episode began/);
  assert.doesNotMatch(r.log(), /the episode is over/);
});

test('windows (real PowerShell): a machine that would not come back by itself only logs why (w6792)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S });
  const done = r.run({ noKill: true });
  await until('not eligible', () => r.log().includes('no reboot: this machine would not come back by itself: test: not eligible'));
  await stopRun(r, done);
  assert.match(r.log(), /self-reboot: not eligible: test: not eligible; mode warn only \(w6792\)/);
  assert.doesNotMatch(r.log(), /would reboot now/);
  const st = rebootState(r.dir);
  assert.equal(st.eligible, false);
  assert.equal(st.skip.why, 'this machine would not come back by itself: test: not eligible');
});

test('windows (real PowerShell): another session at the console, or keyboard or mouse input in the last 30 minutes, holds it until it ends (w6792)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  fs.writeFileSync(path.join(r.dir, 'idle.txt'), '120');
  fs.writeFileSync(path.join(r.dir, 'console.txt'), 'test: the console is session 2');
  const done = r.run({ noKill: true });
  await until('console held', () => r.log().includes('no reboot: test: the console is session 2'));
  fs.rmSync(path.join(r.dir, 'console.txt'));
  await until('input held', () => r.log().includes('no reboot: the console had keyboard or mouse input 2 min ago; it waits for 30 min with none'));
  await until('input held in the state', () => /keyboard or mouse input 2 min ago/.test(skipWhy(r.dir)));
  assert.doesNotMatch(r.log(), /would reboot now/);
  fs.writeFileSync(path.join(r.dir, 'idle.txt'), String(win.SUPERVISOR_REBOOT_IDLE_S + 1));
  await until('would reboot', () => r.log().includes('would reboot now'));
  await stopRun(r, done);
  assert.equal(r.log().match(/keyboard or mouse input/g)?.length, 1, 'a held reboot is logged once per reason');
  assert.equal(rebootState(r.dir).skip, undefined);
});

test('windows (real PowerShell): at most one automatic reboot in 6 hours, and supervisor-no-reboot turns it off (w6792)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live,stuck,live', { rebootAfterS: REBOOT_AFTER_S });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  fs.mkdirSync(path.join(r.dir, 'logs'), { recursive: true });
  const seed = (agoH: number) => {
    const at = new Date(Date.now() - agoH * 3600_000).toISOString();
    const last = { at, mode: 'live', why: 'test: an earlier one', stuckSince: new Date(Date.parse(at) - 900_000).toISOString() };
    fs.writeFileSync(path.join(r.dir, 'logs', SELF_REBOOT_STATE), JSON.stringify({ mode: 'warn', why: 'x', last, lastLiveAt: at }));
    return at;
  };
  const lastLiveAt = seed(1);
  fs.writeFileSync(path.join(r.dir, win.SUPERVISOR_NO_REBOOT), '');
  const done = r.run({ noKill: true });
  await until('off', () => r.log().includes(`no reboot: ${path.join(r.dir, win.SUPERVISOR_NO_REBOOT)} turns it off`));
  fs.rmSync(path.join(r.dir, win.SUPERVISOR_NO_REBOOT));
  await until('rate', () => /no reboot: it rebooted itself at \S+, under 6 h ago/.test(r.log()));
  assert.doesNotMatch(r.log(), /would reboot now/);
  // The last reboot outlives the supervisor: it is the next daemon's to report.
  const st = rebootState(r.dir);
  assert.equal(Date.parse(st.lastLiveAt), Date.parse(lastLiveAt));
  assert.equal(st.last.why, 'test: an earlier one');
  await stopRun(r, done);
  // A supervisor that starts with the last one seven hours back answers.
  fs.rmSync(path.join(r.dir, 'stop.txt'));
  seed(7);
  const again = r.run({ noKill: true });
  await until('would reboot', () => r.log().includes('would reboot now'));
  await stopRun(r, again);
});

// w6792, the live stage: the same episodes with the switch on; the fakes stand in for the reboot (see FAKE_SHUTDOWN).
const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(/\r?\n/) : []);

test('windows (real PowerShell): live, a stuck episode 15 minutes on reboots through shutdown.exe once, its reason written first (w6792)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S, live: true });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const done = r.run({ noKill: true });
  await until('the reboot', () => r.log().includes('shutdown.exe started the reboot'));
  await new Promise((res) => setTimeout(res, 1500));
  await stopRun(r, done);
  const log = r.log();
  const [stuck] = r.pids();
  assert.match(log, /self-reboot: eligible: test: eligible; mode live \(w6792\)/);
  assert.match(log, /this machine reboots if it may \(w6792\)/);
  assert.match(log, new RegExp(`self-reboot: rebooting now, reason: the daemon was stuck \\d+ min \\(pid ${stuck.pid} said it ends \\(test: stuck\\) and did not exit\\) and this supervisor's own recovery brought back no working daemon \\(w6792\\)`));
  assert.ok(log.indexOf('rebooting now') < log.indexOf('shutdown.exe started the reboot'));
  assert.doesNotMatch(log, /would reboot now|NtShutdownSystem/);
  const asked = lines(path.join(r.dir, 'shutdown.txt'));
  assert.equal(asked.length, 1, 'once per episode');
  assert.match(asked[0], /^FF Factory: the daemon was stuck \d+ min and its supervisor reboots this machine \(w6792\)$/);
  assert.ok(!fs.existsSync(path.join(r.dir, 'nt.txt')));
  const st = rebootState(r.dir);
  assert.equal(st.mode, 'live');
  assert.equal(st.last.mode, 'live');
  assert.equal(st.last.failed, undefined);
  assert.equal(Date.parse(st.lastLiveAt), Date.parse(st.last.at), 'the rate guard counts it');
  const waited = (Date.parse(st.last.at) - Date.parse(st.last.stuckSince)) / 1000;
  assert.ok(waited >= REBOOT_AFTER_S && waited < REBOOT_AFTER_S + 10, `rebooted ${waited} s after the stuck state began`);
});

test('windows (real PowerShell): live, shutdown.exe refusing or not answering falls back to NtShutdownSystem, and a failure is kept for the portal (w6792)', { skip }, async (t) => {
  for (const [code, said] of [
    ['1190', 'shutdown.exe answered exit code 1190'],
    ['hang', 'shutdown.exe did not answer in 60 s'],
  ]) {
    const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S, live: true });
    fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
    fs.writeFileSync(path.join(r.dir, 'shutdown-code.txt'), code);
    const done = r.run({ noKill: true });
    await until('the fallback', () => r.log().includes('this machine did not reboot'));
    await new Promise((res) => setTimeout(res, 1000));
    await stopRun(r, done);
    const log = r.log();
    assert.ok(log.includes(`self-reboot: ${said}; rebooting through NtShutdownSystem (w6792)`), log);
    assert.match(log, /self-reboot: this machine did not reboot: test: NtShutdownSystem answered 0xC0000061 \(w6792\)/);
    assert.equal(lines(path.join(r.dir, 'shutdown.txt')).length, 1);
    assert.equal(lines(path.join(r.dir, 'nt.txt')).length, 1, 'tried once, never again this episode');
    const st = rebootState(r.dir);
    assert.equal(st.last.failed, `${said}, and test: NtShutdownSystem answered 0xC0000061`);
    assert.ok(st.lastLiveAt, 'a failed try counts for the rate guard too');
  }
});

test('windows (real PowerShell): live, still up after shutdown.exe said yes reboots through NtShutdownSystem, unless someone used the console since (w6792)', { skip }, async (t) => {
  for (const used of [false, true]) {
    const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S, live: true, rebootFallbackS: 2 });
    fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
    const done = r.run({ noKill: true });
    await until('the reboot', () => r.log().includes('shutdown.exe started the reboot'));
    if (used) fs.writeFileSync(path.join(r.dir, 'idle.txt'), '0');
    await until('the fallback check', () => /did not reboot|no fallback/.test(r.log()));
    await new Promise((res) => setTimeout(res, 1000));
    await stopRun(r, done);
    const log = r.log();
    if (used) {
      assert.match(log, /self-reboot: this machine is still up 0 min after shutdown\.exe started the reboot, but someone used the console since; no fallback \(w6792\)/);
      assert.ok(!fs.existsSync(path.join(r.dir, 'nt.txt')));
    } else {
      assert.match(log, /self-reboot: this machine is still up 0 min after shutdown\.exe started the reboot; rebooting through NtShutdownSystem \(w6792\)/);
      assert.equal(lines(path.join(r.dir, 'nt.txt')).length, 1, 'once');
      assert.match(rebootState(r.dir).last.failed, /^this machine is still up 0 min after shutdown\.exe started the reboot, and test: NtShutdownSystem answered/);
    }
  }
});

test('windows (real PowerShell): a daemon that works but cannot reach the portal holds the reboot until its last failed try is 2 minutes old (w6809 review)', { skip }, async (t) => {
  // w6834: both windows outlast a machine-wide stall. With a 3 s stuck window and a 2 s hold the supervisor's one check came
  // just as the fresh daemon started (about 3 s into the episode), or read a last failed try a stall had aged past 2 s, and
  // rebooted instead of holding (BEAST, 2026-11-28: "timed out waiting for portal held" after 120 s).
  const r = rig(t, 'stuck,unreachable', { rebootAfterS: 40, live: true, portalHoldS: 40 });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  fs.writeFileSync(path.join(r.dir, 'portal-down.txt'), '');
  const done = r.run({ noKill: true });
  await until('portal held', () => r.log().includes('no reboot: the daemon works but cannot reach the portal (no link: test: ECONNREFUSED); a reboot would not bring the portal back'));
  await new Promise((res) => setTimeout(res, 1500));
  assert.ok(!fs.existsSync(path.join(r.dir, 'shutdown.txt')), 'held while the portal is down');
  await until('portal held in the state', () => /cannot reach the portal/.test(skipWhy(r.dir)));
  // The portal answers again but this daemon never links: its last failed try ages out, and the reboot goes ahead.
  fs.rmSync(path.join(r.dir, 'portal-down.txt'));
  await until('the reboot', () => r.log().includes('shutdown.exe started the reboot'));
  await stopRun(r, done);
  assert.doesNotMatch(r.log(), /the episode is over/, 'unlinked is not working');
  assert.equal(lines(path.join(r.dir, 'shutdown.txt')).length, 1);
});

test('windows (real PowerShell): a daemon started under 2 minutes ago gets its time to link before the reboot (w6792)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S, live: true, youngS: 600 });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const done = r.run({ noKill: true });
  await until('young held', () => /no reboot: the daemon running now, pid \d+, started \d+ s ago; it gets 600 s to link to the portal/.test(r.log()));
  await new Promise((res) => setTimeout(res, 1000));
  await stopRun(r, done);
  const [, fresh] = r.pids();
  assert.match(r.log(), new RegExp(`the daemon running now, pid ${fresh.pid}, started`));
  assert.ok(!fs.existsSync(path.join(r.dir, 'shutdown.txt')));
});

test('windows (real PowerShell): an eligibility check that hangs is stopped and let go, and none starts beside it until it has stopped (w6809 review)', { skip }, async (t) => {
  const r = rig(t, 'live', { eligWaitS: 1, eligEveryS: 1 });
  // A .NET wait a pipeline stop cannot cut short, as a hung registry or schtasks call would be: the stop takes 4 s.
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), "param($taskName) [Threading.Thread]::Sleep(4000); [pscustomobject]@{ eligible = $true; why = 'test: late'; task = $true }");
  const done = r.run();
  await until('let go', () => r.log().includes('the eligibility check that hung has stopped (Stopped) and is let go'));
  await stopRun(r, done);
  const log = r.log();
  assert.match(log, /self-reboot: its eligibility check has not answered in 1 s; stopped, and tried again in 0 min \(w6792\)/);
  assert.equal(log.match(/has not stopped yet; no new one starts beside it/g)?.length, 1, 'said once while it hangs');
  assert.ok(log.indexOf('has not stopped yet') < log.indexOf('is let go'));
  assert.doesNotMatch(log, /eligible: test: late/, 'a stopped check answers nothing');
});

test('windows: the live stage reboots through one named step, and nothing a worker, a file or the portal sends asks for it (w6792)', () => {
  assert.equal(win.SUPERVISOR_REBOOT_LIVE, true);
  const s = win.supervisorScript('C:\\node\\node.exe', false);
  assert.match(s, /^\$rebootLive = \$true$/m);
  // The one reboot command, and the one fallback, each called from one place (counted in the code, not its comments).
  const code = s.replace(/^\s*#.*$/gm, '');
  assert.equal(code.match(/shutdown\.exe'/g)?.length, 1);
  assert.match(code, /'\/r \/f \/t 0 \/d u:0:5 \/c "'/);
  assert.doesNotMatch(s, /Restart-Computer|InitiateSystemShutdown|ExitWindowsEx|Stop-Computer/i);
  assert.equal(code.match(/\bRun-Shutdown\b/g)?.length, 2, 'defined, and called by Reboot-Now');
  assert.equal(code.match(/\bNt-Reboot\b/g)?.length, 2, 'defined, and called by Nt-Now');
  assert.equal(code.match(/\bReboot-Now\b/g)?.length, 2, 'defined, and called by Watch-RebootStep after its guards');
  assert.equal(code.match(/\bNt-Now\b/g)?.length, 3, 'defined, and called by Reboot-Now and by the fallback');
  // The restart request a worker or the portal may write (w6784) never reaches it.
  const take = /function Take-Request \{[\s\S]*?\n\}\n/.exec(s)?.[0];
  assert.ok(take);
  assert.doesNotMatch(take, /Reboot|shutdown/i);
  // The eligibility check reads the Winlogon key's values by name, never the stored password's.
  const e = win.selfRebootEligibilityScript();
  assert.doesNotMatch(e, /GetValue\('DefaultPassword'\)|Get-ItemProperty/);
  assert.match(e, /\$w\.names -contains 'DefaultPassword'/);
});

// w6792: the eligibility check, its readers replaced after ELIG_READERS_END with fakes (a later function replaces an earlier one).
// The base answers as BEAST did on 2026-11-28: automatic logon on for this user, no DefaultPassword value (the password in the
// LSA), the last boot logged on by itself 11 s after it started and 2.3 s after the console connected, and the logon task there.
const ELIG_BASE = `function Read-Winlogon { @{ names = @('AutoAdminLogon', 'DefaultUserName', 'AutoLogonSID'); auto = '1'; user = 'rydin'; domain = 'BEAST'; autoSid = 'S-1-5-21-1' } }
function Read-Who { @{ name = 'BEAST\\rydin'; sid = 'S-1-5-21-1'; groups = @('S-1-1-0', 'S-1-11-96-9'); user = 'rydin'; domain = 'BEAST'; computer = 'BEAST' } }
function Read-Sid($domain, $user) { if ($user -eq 'me@example.com') { 'S-1-11-96-9' } else { 'S-1-5-21-2' } }
function Read-Logon { @(11, 2.3) }
function Read-Task { $true }
`;
const winlogon = (fields: string) => `function Read-Winlogon { $w = @{ names = @('AutoAdminLogon', 'DefaultUserName'); auto = '1'; user = 'rydin'; domain = 'BEAST'; autoSid = '' }; ${fields}; $w }`;

test('windows (real PowerShell): a machine is eligible only when it would come back by itself, read without the password (w6792)', { skip }, async (t) => {
  const cases: { name: string; fakes?: string; prev?: boolean; eligible: boolean; why: RegExp; task?: boolean | null }[] = [
    { name: 'BEAST', eligible: true, task: true, why: /^automatic logon to this daemon's user \(BEAST\\rydin\), its password stored \(the last boot logged this user on by itself 11 s after it started, 2\.3 s after the console connected, and AutoAdminLogon stayed 1\), and the FFFactoryDaemon logon task$/ },
    { name: 'off', fakes: winlogon("$w.auto = '0'"), eligible: false, why: /^automatic logon is off \(Winlogon AutoAdminLogon is '0', not 1\)$/ },
    { name: 'unset', fakes: winlogon("$w.auto = ''"), eligible: false, why: /AutoAdminLogon is '', not 1/ },
    { name: 'another SID', fakes: winlogon("$w.autoSid = 'S-1-5-21-7'"), eligible: false, why: /^automatic logon is for another account \(Winlogon AutoLogonSID is not this daemon's user, BEAST\\rydin\)$/ },
    { name: 'another name', fakes: winlogon("$w.user = 'guest'"), eligible: false, why: /^automatic logon names another account than this daemon's user \(BEAST\\rydin\)$/ },
    { name: 'another domain', fakes: winlogon("$w.domain = 'CORP'"), eligible: false, why: /names another account/ },
    // A Microsoft account: its address, matched by the group SID this user's token carries; a DefaultPassword value by its name.
    { name: 'Microsoft account', fakes: winlogon("$w.user = 'me@example.com'; $w.domain = 'MicrosoftAccount'; $w.names += 'DefaultPassword'"), eligible: true, task: true, why: /^automatic logon to this daemon's user \(BEAST\\rydin\), its password stored \(a DefaultPassword value, not read; the last boot logged this user on by itself 11 s after it started, 2\.3 s after the console connected, and AutoAdminLogon stayed 1\), and the FFFactoryDaemon logon task$/ },
    // A DefaultPassword value can be stale or wrong: the last boot must still have logged on by itself (w6809's review).
    { name: 'DefaultPassword, logon typed', fakes: `${winlogon("$w.names += 'DefaultPassword'")}\nfunction Read-Logon { @(300, 40) }`, eligible: false, why: /^the last boot did not log this user on by itself: a DefaultPassword value is there \(not read\), but this user's logon came 300 s after the last boot and 40 s after the console connected \(by itself: within 120 s and 5 s\)$/ },
    { name: 'a slow logon', fakes: 'function Read-Logon { @(300, 40) }', eligible: false, why: /^no stored password for automatic logon can be seen: no DefaultPassword value, and this user's logon came 300 s after the last boot and 40 s after the console connected \(by itself: within 120 s and 5 s\); one in the LSA only an administrator can check$/ },
    { name: 'a quick logon typed late', fakes: 'function Read-Logon { @(60, 30) }', eligible: false, why: /no stored password/ },
    { name: 'no logon times', fakes: 'function Read-Logon { $null }', eligible: false, why: /this session's logon times could not be read/ },
    { name: 'no task', fakes: "function Read-Task { 'ERROR: The system cannot find the file specified.' }", eligible: false, task: false, why: /^schtasks finds no FFFactoryDaemon logon task \(ERROR: The system cannot find the file specified\.\), so the daemon would not start after a reboot$/ },
    // The Task Scheduler hung (BEAST, w6784): the last answer stands; with none yet it says so.
    { name: 'hung, seen before', fakes: 'function Read-Task { $null }', prev: true, eligible: true, task: true, why: /and the FFFactoryDaemon logon task$/ },
    { name: 'hung, never seen', fakes: 'function Read-Task { $null }', eligible: false, task: null, why: /^the Task Scheduler did not say in 15 s whether the FFFactoryDaemon logon task is there$/ },
  ];
  const dir = tmpDir('ffelig-', t as never);
  const script = win.selfRebootEligibilityScript();
  assert.ok(script.includes(win.ELIG_READERS_END));
  cases.forEach((c, i) => fs.writeFileSync(path.join(dir, `case${i}.ps1`), script.replace(win.ELIG_READERS_END, `${ELIG_BASE}${c.fakes ?? ''}\n`)));
  fs.writeFileSync(
    path.join(dir, 'drive.ps1'),
    `$prev = @(${cases.map((c) => (c.prev ? '$true' : '$null')).join(', ')})
for ($i = 0; $i -lt ${cases.length}; $i++) {
  $r = & (Join-Path $PSScriptRoot "case$i.ps1") 'FFFactoryDaemon' '' $prev[$i] ${win.SUPERVISOR_AUTOLOGON_BOOT_S} ${win.SUPERVISOR_AUTOLOGON_CONNECT_S}
  [pscustomobject]@{ eligible = $r.eligible; why = $r.why; task = $r.task } | ConvertTo-Json -Compress
}
`,
  );
  const out = await new Promise<string>((res, rej) =>
    execFile(powershell!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', path.join(dir, 'drive.ps1')], { timeout: 60_000 }, (e, so, se) => (e ? rej(new Error(`${e.message}\n${se}`)) : res(so))),
  );
  const answers = out.trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(answers.length, cases.length, out);
  cases.forEach((c, i) => {
    assert.equal(answers[i].eligible, c.eligible, `${c.name}: ${answers[i].why}`);
    assert.match(answers[i].why, c.why, c.name);
    if (c.task !== undefined) assert.equal(answers[i].task, c.task, c.name);
  });
});
