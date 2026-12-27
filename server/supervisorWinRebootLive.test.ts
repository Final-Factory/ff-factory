// w6792: the live stage of the self-reboot: its fake reboots under Windows PowerShell 5.1 (split from supervisorWinReboot.test.ts, w11727).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import * as win from './machineDeployWin.ts';
import { ELIGIBLE_PS, REBOOT_AFTER_S, lines, rebootState, rig, skip, stopRun, until } from './supervisorWinRig.ts';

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
