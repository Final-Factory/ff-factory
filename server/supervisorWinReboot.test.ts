import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import * as win from './machineDeployWin.ts';
import { SELF_REBOOT_STATE } from '../machine/selfReboot.ts';
import { sanitizeSelfReboot } from '../shared/selfReboot.ts';
import { spawn } from 'node:child_process';
import { powershell } from './testPowershell.ts';
import { tmpDir } from './testTmp.ts';
import { ELIGIBLE_PS, REAL_REBOOT, REBOOT_AFTER_S, lines, rebootState, rig, skip, skipWhy, stopRun, until } from './supervisorWinRig.ts';

// w6792: the self-reboot's stuck episode, its guards, the live stage and the eligibility check.
//
// One of three files (with the rig in server/supervisorWinRig.ts), so these real-PowerShell tests, which run one after
// another inside a file, run beside each other and no one file sets a shard's whole time (w7031).

// w6792: the self-reboot, warn only (lothsahn's lockout rule: stage 1 logs "would reboot now, reason X" and tells the portal).
// Each test runs the whole supervisor with a 3 s stuck window for the 900 s one: a daemon stuck mid-exit is left behind (w6784)
// and a fresh `live` one never says it works, so the episode goes on; stop.txt then ends the run.

test('windows (real PowerShell): a stuck episode with no working daemon 15 minutes on says "would reboot now", once, and reboots nothing (w6792)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const done = r.run({ noKill: true });
  await until('would reboot', () => r.log().includes('would reboot now'));
  await new Promise((res) => setTimeout(res, 1500));
  await stopRun(r, done);
  const log = r.log();
  const [stuck] = r.pids();
  assert.match(log, /self-reboot: eligible: test: eligible; mode warn only; opted in \(w6792\)/);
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
  assert.match(r.log(), /self-reboot: not eligible: test: not eligible; mode warn only; opted in \(w6792\)/);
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

test('windows (real PowerShell): live, a stuck episode 15 minutes on reboots through shutdown.exe once, its reason written first (w6792)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S, live: true });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const done = r.run({ noKill: true });
  await until('the reboot', () => r.log().includes('shutdown.exe started the reboot'));
  await new Promise((res) => setTimeout(res, 1500));
  await stopRun(r, done);
  const log = r.log();
  const [stuck] = r.pids();
  assert.match(log, /self-reboot: eligible: test: eligible; mode live; opted in \(w6792\)/);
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

// w8513 (lothsahn: "never reboot LothDesktop or BEAST"): with the live switch on and every other guard passed (a machine that
// comes back by itself, an idle console, no reboot in 6 hours), a machine without supervisor-may-reboot never calls a reboot.
test('windows (real PowerShell): live, a machine that has not opted in is only reported, and neither reboot is called (w8513)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: REBOOT_AFTER_S, live: true, optIn: false });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const done = r.run({ noKill: true });
  await until('the skip', () => r.log().includes('no reboot: this machine has not opted in'));
  await new Promise((res) => setTimeout(res, 1500));
  await stopRun(r, done);
  const log = r.log();
  assert.match(log, /self-reboot: eligible: test: eligible; mode live; not opted in, so it never reboots \(w8513\) \(w6792\)/);
  assert.match(log, /this machine is only reported \(not opted in to rebooting itself, w8513\) \(w6792\)/);
  assert.ok(log.includes(`no reboot: this machine has not opted in to rebooting itself (${path.join(r.dir, win.SUPERVISOR_MAY_REBOOT)} is absent)`), 'names the file');
  assert.equal(log.match(/no reboot: this machine has not opted in/g)?.length, 1, 'said once');
  assert.doesNotMatch(log, /rebooting now|shutdown\.exe started|NtShutdownSystem/);
  assert.ok(!fs.existsSync(path.join(r.dir, 'shutdown.txt')) && !fs.existsSync(path.join(r.dir, 'nt.txt')), 'neither reboot was called');
  const st = rebootState(r.dir);
  assert.equal(st.eligible, false, 'the portal shows it not eligible');
  assert.match(st.why, /has not opted in to rebooting itself .* it would come back by itself: yes \(test: eligible\)/);
  assert.match(st.skip.why, /has not opted in/);
  assert.equal(st.last, undefined);
  assert.equal(st.lastLiveAt, undefined);
});

// w8513: Reboot-Now and Nt-Now, taken from the supervisor as they are and run under real PowerShell with the two reboot calls
// replaced by fakes: without the opt-in neither calls one (the fallback path included); with it both do, so this is not blind.
test('windows (real PowerShell): Reboot-Now and Nt-Now themselves refuse without supervisor-may-reboot, and call the reboot with it (w8513)', { skip }, async (t) => {
  const s = win.supervisorScript('node', false).replace(/\r\n/g, '\n');
  const fn = (re: RegExp) => { const m = s.match(re); assert.ok(m, `the supervisor has ${re}`); return m![0]; };
  const body = [fn(/^\$mayReboot = .*$/m), fn(/^function OptIn-Why \{.*$/m), fn(/^function Reboot-Now\(\$mins\) \{[\s\S]*?\n\}$/m), fn(/^function Nt-Now\(\$because\) \{[\s\S]*?\n\}$/m)].join('\n');
  // The functions are run for real, so nothing in them may reboot this machine: the two reboot calls are fakes defined below.
  for (const real of REAL_REBOOT) assert.doesNotMatch(body, real, 'no real reboot in the functions this test runs');
  for (const optIn of [false, true]) {
    const dir = tmpDir('ffreboot-', t as never);
    if (optIn) fs.writeFileSync(path.join(dir, win.SUPERVISOR_MAY_REBOOT), '');
    const script = path.join(dir, 'r.ps1');
    fs.writeFileSync(script, [
      `$F = '${dir.replace(/'/g, "''")}'`,
      '$shutdownWaitS = 60',
      '$rebootAsked = $null',
      '$rebootLast = $null',
      "function Say($m) { Add-Content -LiteralPath (Join-Path $F 'log.txt') -Value $m }",
      'function Write-RebootState { }',
      // shutdown.exe "fails" so Reboot-Now goes on to Nt-Now, the fallback.
      "function Run-Shutdown($comment) { Add-Content -LiteralPath (Join-Path $F 'shutdown.txt') -Value $comment; 1190 }",
      "function Nt-Reboot { Add-Content -LiteralPath (Join-Path $F 'nt.txt') -Value 'nt'; 'test: not rebooted' }",
      body,
      'Reboot-Now 15',
      "Nt-Now 'test: the fallback, called directly'",
    ].join('\n'));
    await new Promise<void>((res, rej) => execFile(powershell!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script], { timeout: 60_000 }, (e, _o, err) => (e ? rej(new Error(`${e.message}\n${err}`)) : res())));
    const log = lines(path.join(dir, 'log.txt')).join('\n');
    if (!optIn) {
      assert.ok(!fs.existsSync(path.join(dir, 'shutdown.txt')), `shutdown.exe was not called: ${log}`);
      assert.ok(!fs.existsSync(path.join(dir, 'nt.txt')), `NtShutdownSystem was not called: ${log}`);
      assert.match(log, /self-reboot: refused to reboot: this machine has not opted in/);
      assert.match(log, /self-reboot: refused to reboot through NtShutdownSystem: this machine has not opted in/);
    } else {
      assert.equal(lines(path.join(dir, 'shutdown.txt')).length, 1, `with the opt-in shutdown.exe is called: ${log}`);
      assert.equal(lines(path.join(dir, 'nt.txt')).length, 2, `with the opt-in the fallback is called (from Reboot-Now and directly): ${log}`);
    }
  }
});

// w8513: every line that can reboot the machine sits in Run-Shutdown, Nt-Reboot or the native helper's source, and their only
// callers are Reboot-Now and Nt-Now, which read the opt-in first; a new reboot line elsewhere fails here.
test('the supervisor reboots only through Reboot-Now and Nt-Now, and both refuse without supervisor-may-reboot (w8513)', () => {
  const s = win.supervisorScript('node', false).replace(/\r\n/g, '\n');
  assert.ok(s.includes(`$mayReboot = Join-Path $F '${win.SUPERVISOR_MAY_REBOOT}'`));
  for (const fn of ['Reboot-Now($mins)', 'Nt-Now($because)']) {
    const body = s.slice(s.indexOf(`function ${fn} {`)).split('\n').slice(1, 3).join('\n');
    assert.match(body, /^  \$o = OptIn-Why\n  if \(\$o\) \{.*refused to reboot.*return \}$/, `${fn} reads the opt-in first`);
  }
  const fnOf = (index: number) => { const i = s.slice(0, index).lastIndexOf('\nfunction '); return i < 0 ? '' : s.slice(i + 10, s.indexOf(' ', i + 10)); };
  const native = [s.indexOf("$nativeSrc = @'"), s.indexOf("\n'@", s.indexOf("$nativeSrc = @'"))];
  assert.ok(native[0] > 0 && native[1] > native[0], 'the native helper source is found');
  // Any way PowerShell or C# can reboot or power off Windows.
  const POWER = /shutdown(?:\.exe)?'?\W{0,8}[-/][rsp]\b|Restart-Computer|Stop-Computer|::Reboot\(|\.Reboot\(\)|NtShutdownSystem\(|InitiateSystemShutdown|ExitWindowsEx|Win32Shutdown|-MethodName\s+'?(?:Reboot|Shutdown)/gi;
  const where = [...s.matchAll(POWER)].filter((m) => !s.slice(s.lastIndexOf('\n', m.index) + 1, m.index).trimStart().startsWith('#')).map((m) => (m.index > native[0] && m.index < native[1] ? 'native source' : fnOf(m.index)));
  assert.ok(where.length >= 3, `the pattern finds the reboot calls: ${where}`);
  assert.deepEqual([...new Set(where)].sort(), ['Nt-Reboot', 'Run-Shutdown($comment)', 'native source'].sort());
  // Their callers.
  const code = (m: RegExpMatchArray) => !s.slice(s.lastIndexOf('\n', m.index) + 1, m.index).trimStart().startsWith('#');
  const calls = (re: RegExp) => [...s.matchAll(re)].filter(code).map((m) => fnOf(m.index!));
  assert.deepEqual([...new Set(calls(/(?<!function )Run-Shutdown /g))], ['Reboot-Now($mins)']);
  assert.deepEqual([...new Set(calls(/(?<!function )Nt-Reboot\b(?! \{)/g))], ['Nt-Now($because)']);
  assert.deepEqual([...new Set(calls(/(?<!function )\bNt-Now\b(?!\(\$because\) \{)/g))].sort(), ['Reboot-Now($mins)', 'Watch-RebootStep($daemonPid)'].sort());
  assert.deepEqual([...new Set(calls(/(?<!function )\bReboot-Now\b(?!\(\$mins\) \{)/g))], ['Watch-RebootStep($daemonPid)']);
});

// w8513: an install and a rollback both leave the off switch on a machine that has not opted in, so a supervisor from before
// w8513 (which reboots unless supervisor-no-reboot is there) cannot reboot it after a rollback puts it back.
test('windows: the install and the rollback set supervisor-no-reboot unless the machine opted in (w8513)', () => {
  const install = win.installScript({ sid: 'S-1-5-21-1-2-3-1001', home: 'C:\\Users\\u', config: '{}', node: 'node', flag: false }).replace(/\r\n/g, '\n');
  const rollback = win.rollbackScript('C:\\ffw\\daemon').replace(/\r\n/g, '\n');
  const guard = `if (-not (Test-Path -LiteralPath (Join-Path $F '${win.SUPERVISOR_MAY_REBOOT}'))) {\n  try { Set-Content -LiteralPath (Join-Path $F '${win.SUPERVISOR_NO_REBOOT}')`;
  assert.ok(install.includes(guard), 'the install sets it');
  assert.ok(rollback.includes(guard), 'the rollback sets it');
  assert.ok(rollback.indexOf(guard) < rollback.indexOf("Move-Item -LiteralPath ($sup + '.old') -Destination $sup"), 'before the old supervisor comes back');
});

// w8521: a daemon its supervisor cannot end (its kill a no-op, as a process stuck mid-exit refuses TerminateProcess) is written
// to the state file the portal reads, with its pid and why, while it runs, and a fresh daemon starts beside it.
test('windows (real PowerShell): a daemon that ignores the kill is recorded for the portal with its pid while it runs (w8521)', { skip }, async (t) => {
  const r = rig(t, 'stuck,live', { rebootAfterS: 600, optIn: false });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const done = r.run({ noKill: true });
  await until('the record', () => r.log().includes('could not be ended; the portal is told'));
  await until('the fresh daemon', () => r.pids().length >= 2);
  await new Promise((res) => setTimeout(res, 1000));
  const st = rebootState(r.dir);
  await stopRun(r, done);
  const [stuck] = r.pids();
  const log = r.log();
  assert.match(log, new RegExp(`the daemon, pid ${stuck.pid}, could not be ended; the portal is told, and it is left running \\(w8521\\)`));
  const ab = Array.isArray(st.abandoned) ? st.abandoned : [st.abandoned];
  assert.equal(ab.length, 1, JSON.stringify(st));
  assert.equal(ab[0].pid, stuck.pid);
  assert.match(ab[0].why, /^it said it ends \(test: stuck\) and did not exit, and ending it did not take/);
  assert.ok(!Number.isNaN(Date.parse(ab[0].since)));
  // What the daemon would send passes the portal's sanitizer whole.
  assert.deepEqual(sanitizeSelfReboot(st)?.abandoned, [{ pid: stuck.pid, since: ab[0].since, why: ab[0].why }]);
  assert.ok(!fs.existsSync(path.join(r.dir, 'shutdown.txt')) && !fs.existsSync(path.join(r.dir, 'nt.txt')), 'no reboot');
});

// w8521's review: a daemon a supervisor before this one left behind is still told after the supervisor starts again (an
// update rewrites run-daemon.ps1 and restarts it), but only the same process: a pid handed out again, or not node, is dropped.
test('windows (real PowerShell): a daemon left behind before the supervisor started is still told while it runs (w8521)', { skip }, async (t) => {
  const r = rig(t, 'linked', { rebootAfterS: 600, optIn: false });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  const held = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 120000)'], { stdio: 'ignore' });
  t.after(() => held.kill());
  await new Promise((res) => setTimeout(res, 500));
  const since = new Date().toISOString();
  fs.mkdirSync(path.join(r.dir, 'logs'), { recursive: true });
  fs.writeFileSync(
    path.join(r.dir, 'logs', SELF_REBOOT_STATE),
    JSON.stringify({
      mode: 'live',
      why: 'x',
      abandoned: [
        { pid: held.pid, since, why: 'it said it ends (test) and did not exit, and ending it did not take' },
        // this test's own node, which started long after 2000: a pid handed out again is another process
        { pid: process.pid, since: '2000-01-01T00:00:00.000Z', why: 'reused pid' },
      ],
    }),
  );
  const done = r.run({ noKill: true });
  await until('the leftover kept', () => r.log().includes(`the daemon, pid ${held.pid}, left behind at`));
  await new Promise((res) => setTimeout(res, 6000));
  const st = rebootState(r.dir);
  held.kill();
  await until('it is dropped once it ends', () => {
    try { return !rebootState(r.dir)?.abandoned; } catch { return false; }
  });
  await stopRun(r, done);
  const ab = Array.isArray(st.abandoned) ? st.abandoned : [st.abandoned];
  assert.deepEqual(ab.map((a: { pid: number }) => a.pid), [held.pid], JSON.stringify(st));
  assert.equal(Date.parse(ab[0].since), Date.parse(since));
  assert.doesNotMatch(r.log(), new RegExp(`pid ${process.pid}, left behind`));
});
