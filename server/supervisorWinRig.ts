// The rig the supervisor's real-PowerShell tests share (server/supervisorWin*.test.ts, w6784, w6792). They were one file
// of about 244 s on Linux CI, its tests run one after another; node sorts the files by path, so it started near the end of
// its shard and the shard outran the watchdog's 10 min (w7031, run 46284224327). Split, the parts run beside each other.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import * as win from './machineDeployWin.ts';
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
  // blink.txt: every other 300 ms there is no heartbeat file, longer than the supervisor's step, as in a swap it reads during.
  setInterval(() => {
    if (fs.existsSync(path.join(dir, 'portal-down.txt'))) at = new Date().toISOString();
    if (fs.existsSync(path.join(dir, 'blink.txt')) && Math.floor(Date.now() / 300) % 2) {
      // w11776: Windows refuses the delete while the supervisor reads the file. Uncaught, that ended this daemon, and the
      // supervisor rebooted beside the next one, which had written no heartbeat yet.
      try { fs.rmSync(path.join(dir, 'logs', '${DAEMON_ALIVE}'), { force: true }); } catch { }
      return;
    }
    alive({ pid: process.pid, at: new Date().toISOString(), linked: false, portalUnreachable: { at, why: 'no link: test: ECONNREFUSED' } });
  }, 100);
}
if (what === 'linked') setInterval(() => alive({ pid: process.pid, at: new Date().toISOString(), linked: true }), 100);
setInterval(() => {
  if (fs.existsSync(path.join(dir, 'stop.txt'))) process.exit(75);
  // w7071: the rig's end (end.txt), or ten minutes, ends any run, stuck ones too; it says so in ended.txt as it goes.
  if (fs.existsSync(path.join(dir, 'end.txt')) || process.uptime() > 600) process.exit(0);
}, 100);
process.on('exit', () => fs.appendFileSync(path.join(dir, 'ended.txt'), process.pid + '\\n'));
`;

export interface Rig {
  dir: string;
  log: () => string;
  pids: () => { pid: number; what: string }[];
  run: (opts?: { noKill?: boolean }) => Promise<{ code: number | null; took: number }>;
  end: () => void;
}

// A state file the supervisor swaps in, read as its readers do: a read in the swap finds none or finds it busy, so up to 20
// tries 50 ms apart (w6792; machineDeployWin.ts Put-File).
export function readState(file: string) {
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
export const NOT_ELIGIBLE_PS = "param($taskName) [pscustomobject]@{ eligible = $false; why = 'test: not eligible'; task = $null }";
export const ELIGIBLE_PS = "param($taskName) [pscustomobject]@{ eligible = $true; why = 'test: eligible'; task = $true }";

// w6792: the reboot itself is never reachable from a test ("Reboot no machine while building or testing this"): shutdown.exe's
// call and NtShutdownSystem's are replaced by fakes, the native helper's source is blanked, and the rig refuses a script that
// still has either. Run-Shutdown appends its comment to shutdown.txt and answers shutdown-code.txt (0 when there is none,
// "hang" for no answer); Nt-Reboot appends to nt.txt and answers as a refused NtShutdownSystem would.
const FAKE_SHUTDOWN = `function Run-Shutdown($comment) { Add-Content -LiteralPath (Join-Path $F 'shutdown.txt') -Value $comment; $c = Get-Content -LiteralPath (Join-Path $F 'shutdown-code.txt') -Raw -ErrorAction SilentlyContinue; if (-not $c) { return 0 }; if ($c.Trim() -eq 'hang') { return $null }; [int]$c.Trim() }
function Nt-Reboot { Add-Content -LiteralPath (Join-Path $F 'nt.txt') -Value 'nt'; 'test: NtShutdownSystem answered 0xC0000061' }`;
export const REAL_REBOOT = [/shutdown(?:\.exe)?'?\W{0,8}[-/][rsp]\b/i, /\[FFSelfReboot\]::Reboot/, /::Reboot\(/, /NtShutdownSystem\(/, /DllImport/, /Restart-Computer|Stop-Computer|InitiateSystemShutdown|ExitWindowsEx|Win32Shutdown|-MethodName\s+'?(?:Reboot|Shutdown)|\.Reboot\(\)/i];

interface RigOpts {
  delay?: number;
  // w8513: whether the machine opted in to rebooting itself (supervisor-may-reboot in its folder); on unless a test says no,
  // so the w6792 tests below keep testing the guards after it.
  optIn?: boolean;
  rebootAfterS?: number;
  // The live switch: off (warn only) unless a test asks, whatever SUPERVISOR_REBOOT_LIVE says.
  live?: boolean;
  youngS?: number;
  portalHoldS?: number;
  rebootFallbackS?: number;
  eligWaitS?: number;
  eligEveryS?: number;
}

export function rig(t: { after: (fn: () => void) => void }, plan: string, opts: RigOpts = {}): Rig {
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
  if (opts.optIn ?? true) fs.writeFileSync(path.join(dir, win.SUPERVISOR_MAY_REBOOT), '');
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
  if (process.platform !== 'win32') s = s.replace(/-(?:WindowStyle Hidden|NoNewWindow) /g, '').replace("'machine\\daemon.ts'", "'machine/daemon.ts'");
  const pids = () =>
    fs.existsSync(path.join(dir, 'pids.txt'))
      ? fs
          .readFileSync(path.join(dir, 'pids.txt'), 'utf8')
          .trim()
          .split(/\r?\n/)
          .map((l) => ({ pid: +l.split(' ')[0], what: l.split(' ')[1] }))
      : [];
  // w7071: the fake daemons are asked to end (end.txt) and waited for, never killed by the pids they wrote: most have exited
  // by now (stop.txt), and Windows hands a freed pid out again within seconds, so that kill ended another test's process
  // (workerCaps.test.ts's stand-in host and, through libuv's kill-on-close jobs, its whole tree: run 46299930381). A run
  // that never says it ended is let go once its pid has gone or after 15 s; it ends itself within ten minutes.
  function end() {
    if (!dir || !fs.existsSync(dir)) return;
    fs.writeFileSync(path.join(dir, 'end.txt'), '');
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    for (const t0 = Date.now(); Date.now() - t0 < 15_000; Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100)) {
      const ended = new Set(lines(path.join(dir, 'ended.txt')).map(Number));
      if (pids().every((p) => ended.has(p.pid) || !alive(p.pid))) return;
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
export const until = async (what: string, ok: () => boolean, ms = 120_000) => {
  for (const t0 = Date.now(); Date.now() - t0 < ms; await new Promise((r) => setTimeout(r, 100))) if (ok()) return;
  throw new Error(`timed out waiting for ${what}`);
};

export const skip = !powershell && 'no PowerShell here';

export const REBOOT_AFTER_S = 3;
export const rebootState = (dir: string) => readState(path.join(dir, 'logs', SELF_REBOOT_STATE));
// w6834: the supervisor logs a held reboot before it writes its state (Say, then Write-RebootState), so a test that reads the
// state waits for it rather than reading it the moment the line shows: under a machine-wide stall that gap grew past the read.
export const skipWhy = (dir: string) => {
  try { return String(rebootState(dir)?.skip?.why ?? ''); } catch { return ''; }
};
export const stopRun = async (r: Rig, done: Promise<{ code: number | null }>) => {
  fs.writeFileSync(path.join(r.dir, 'stop.txt'), '');
  const { code } = await done;
  assert.equal(code, 0, r.log());
};

export const lines = (file: string) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split(/\r?\n/) : []);
