import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ELIGIBLE_PS, REBOOT_AFTER_S, lines, rig, skip, skipWhy, stopRun, until } from './supervisorWinRig.ts';

// w6792, w6809 review: the self-reboot's holds: a daemon that cannot reach the portal (its two 40 s windows are most of
// this file's time) and a daemon too young to have linked.
//
// One of three files (with the rig in server/supervisorWinRig.ts), so these real-PowerShell tests, which run one after
// another inside a file, run beside each other and no one file sets a shard's whole time (w7031).

// w6792: the self-reboot, warn only (lothsahn's lockout rule: stage 1 logs "would reboot now, reason X" and tells the portal).
// Each test runs the whole supervisor with a 3 s stuck window for the 900 s one: a daemon stuck mid-exit is left behind (w6784)
// and a fresh `live` one never says it works, so the episode goes on; stop.txt then ends the run.

test('windows (real PowerShell): a daemon that works but cannot reach the portal holds the reboot until its last failed try is 2 minutes old (w6809 review)', { skip }, async (t) => {
  // w6834: both windows outlast a machine-wide stall. With a 3 s stuck window and a 2 s hold the supervisor's one check came
  // just as the fresh daemon started (about 3 s into the episode), or read a last failed try a stall had aged past 2 s, and
  // rebooted instead of holding (BEAST, 2026-11-28: "timed out waiting for portal held" after 120 s).
  const r = rig(t, 'stuck,unreachable', { rebootAfterS: 40, live: true, portalHoldS: 40 });
  fs.writeFileSync(path.join(r.dir, 'elig.ps1'), ELIGIBLE_PS);
  fs.writeFileSync(path.join(r.dir, 'portal-down.txt'), '');
  const done = r.run({ noKill: true });
  await until('portal held', () => r.log().includes('no reboot: the daemon works but cannot reach the portal (no link: test: ECONNREFUSED); a reboot would not bring the portal back'));
  // w11685: a heartbeat the supervisor cannot read for a moment (the daemon swaps the file) is read again: one failed read
  // dropped the hold, and it rebooted.
  fs.writeFileSync(path.join(r.dir, 'blink.txt'), '');
  await new Promise((res) => setTimeout(res, 3000));
  fs.rmSync(path.join(r.dir, 'blink.txt'));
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
