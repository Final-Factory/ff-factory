import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { readHealRecord } from '../../machine/helperBaseline.ts';
import { clearHealRecord, clearHelperAsk, healNote, helperAskDecision, helperAsksFile, helperHealDecision, helperReadFlags, isNewlyMissing, noteHealDeclined, noteHelperDeclined, readHelperAsks, reportClearsHealRecord, warnHoldsFirewall, type HealInput } from './helperAsks.ts';

const tmpHost = () => fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-w6906-'));

test('w6906: an unattended update asks for a missing helper task once, then not again after a decline', () => {
  const host = tmpHost();
  try {
    assert.deepEqual(helperAskDecision(readHelperAsks(host), 'ffsb-helper-dedup', false), { ask: true }, 'never asked: ask');
    noteHelperDeclined(host, 'ffsb-helper-dedup', 'the administrator step failed or was declined (1223): ', new Date('2026-11-22T05:53:59Z'));
    const d = helperAskDecision(readHelperAsks(host), 'ffsb-helper-dedup', false);
    assert.equal(d.ask, false, 'declined once: the next update over the link does not ask');
    assert.equal(!d.ask && d.declined.at, '2026-11-22T05:53:59.000Z');
    assert.deepEqual(helperAskDecision(readHelperAsks(host), 'ffsb-helper-deduprepair', false), { ask: true }, 'another task is asked for on its own');
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test('w6906: an update a person runs (at the PC, or elevated) asks again after a decline', () => {
  const host = tmpHost();
  try {
    noteHelperDeclined(host, 'ffsb-helper-grow', 'declined');
    assert.deepEqual(helperAskDecision(readHelperAsks(host), 'ffsb-helper-grow', true), { ask: true });
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test('w6906: an installed task clears its note, and the file goes when nothing is left in it', () => {
  const host = tmpHost();
  try {
    noteHelperDeclined(host, 'ffsb-helper-dedup', 'a');
    noteHelperDeclined(host, 'ffsb-helper-grow', 'b');
    clearHelperAsk(host, 'ffsb-helper-dedup');
    assert.deepEqual(Object.keys(readHelperAsks(host)), ['ffsb-helper-grow']);
    clearHelperAsk(host, 'ffsb-helper-grow');
    assert.equal(fs.existsSync(helperAsksFile(host)), false);
    clearHelperAsk(host, 'ffsb-helper-grow');
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test('w6906: an unreadable or odd note file asks as before (never blocks the prompt by mistake)', () => {
  const host = tmpHost();
  try {
    for (const body of ['not json', '[]', 'null', '{"ffsb-helper-dedup": 5}', '{"ffsb-helper-dedup": {"why": "no date"}}']) {
      fs.writeFileSync(helperAsksFile(host), body);
      assert.deepEqual(helperAskDecision(readHelperAsks(host), 'ffsb-helper-dedup', false), { ask: true }, body);
    }
    fs.writeFileSync(helperAsksFile(host), `﻿${JSON.stringify({ 'ffsb-helper-dedup': { at: '2026-11-19T01:20:09Z', why: 'x' } })}`);
    assert.equal(helperAskDecision(readHelperAsks(host), 'ffsb-helper-dedup', false).ask, false, 'a BOM is read');
  } finally {
    fs.rmSync(host, { recursive: true, force: true });
  }
});

test('w6906: a note into a host folder that cannot be written does not throw', () => {
  assert.doesNotThrow(() => noteHelperDeclined(path.join(os.tmpdir(), 'ffw-w6906-no-such', 'deeper'), 'ffsb-helper-dedup', 'x'));
});

test('w6906: worker.ts asks for helper tasks with the strict launch and the person-ran gate', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'worker.ts'), 'utf8');
  const fn = src.slice(src.indexOf('async function ensureHelperTask('), src.indexOf('async function wantDevDriveGrow('));
  assert.match(fn, /devDriveEnsure\(host, ensureArgs, 'ensure', 'devdrive', 5 \* 60_000, true\)/, 'strict: a declined prompt is not logged as done');
  assert.match(fn, /helperAskDecision\(readHelperAsks\(host\), task, personRan \|\| elevated\(\)\)/);
  assert.match(fn, /noteHelperDeclined\(host, task, why\)/);
  for (const t of ['ffsb-helper-grow', 'ffsb-helper-dedup', 'ffsb-helper-deduprepair']) assert.match(src, new RegExp(`ensureHelperTask\\('${t}', [^\\n]*, personRan\\);`), t);
  assert.doesNotMatch(src, /ensureHelperTask\('ffsb-helper-livedumps'/, 'w9528: the prune task is no longer installed');
  assert.match(src, /await retireLiveDumpFolder\(host, ensureArgs\(state\.maxGB\), personRan\);/, 'w9528: an update takes it away');
  assert.match(src, /const personRan = !o\.update \|\| !!process\.stdin\.isTTY;/, 'w6913: no install_helpers flavour');
});

// w6913 (lothsahn: "One admin prompt that fixes everything; if declined, don't ask again until something new is missing").
const unattended: HealInput = { update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: ['nodeRule any address'], declined: undefined };

test('w6913: an install, an elevated update and one a person runs always take the helper step', () => {
  assert.deepEqual(helperHealDecision({ ...unattended, update: false, heal: 'off', drift: undefined }), { run: true, onDesktop: false, why: 'an install or join makes the helpers' });
  assert.equal(helperHealDecision({ ...unattended, elevated: true, heal: 'off', drift: [] }).run, true, 'elevated: no prompt, whatever the setting');
  const c = helperHealDecision({ ...unattended, console: true, desktop: false, heal: 'warn' });
  assert.deepEqual([c.run, c.run && c.onDesktop], [true, false], "at the PC: the person's own prompt");
});

test('w6913: an unattended update asks once on the desktop only for drift it read, with heal on (the default)', () => {
  const d = helperHealDecision(unattended);
  assert.deepEqual([d.run, d.run && d.onDesktop], [true, true]);
  assert.match(d.why, /nodeRule any address/);
  for (const heal of ['warn', 'off'] as const) assert.equal(helperHealDecision({ ...unattended, heal }).run, false, heal);
  assert.match(helperHealDecision({ ...unattended, drift: undefined }).why, /no prompt is raised blind/);
  assert.equal(helperHealDecision({ ...unattended, drift: [] }).run, false, 'nothing off: no prompt');
  assert.match(helperHealDecision({ ...unattended, drift: ['nodeRule unread', 'slotRules unread'] }).why, /only unread entries/);
  assert.match(helperHealDecision({ ...unattended, desktop: false }).why, /no desktop/, 'an ssh session has no desktop to ask on');
});

test('w6913: a declined heal is not asked again until something new is missing', () => {
  const declined = { at: '2026-11-28T05:00:00.000Z', why: '1223', items: ['nodeRule any address', 'slotRules missing 2 of 6'] };
  const same = helperHealDecision({ ...unattended, drift: ['slotRules missing 2 of 6', 'nodeRule any address'], declined });
  assert.equal(same.run, false);
  assert.match(same.why, /declined or failed on 2026-11-28/);
  assert.equal(helperHealDecision({ ...unattended, drift: ['slotRules missing 1 of 6'], declined }).run, false, 'fewer missing is not new');
  assert.equal(helperHealDecision({ ...unattended, drift: ['slotRules missing 3 of 6'], declined }).run, true, 'more missing is');
  const fresh = helperHealDecision({ ...unattended, drift: ['nodeRule any address', 'slotFile missing'], declined });
  assert.equal(fresh.run, true);
  assert.match(fresh.why, /new since the prompt declined on 2026-11-28: slotFile missing/);
  assert.equal(isNewlyMissing('nodeRule missing', ['nodeRule any address']), true, 'another fault of the same helper is new');
});

test('w6913: the declined record is kept in the root and cleared once the helpers are made', () => {
  const root = tmpHost();
  try {
    assert.equal(readHealRecord(root), undefined);
    noteHealDeclined(root, ['slotFile missing', 'nodeRule any address', 'slotFile missing'], 'x'.repeat(400), new Date('2026-11-28T05:00:00Z'));
    const r = readHealRecord(root)!;
    assert.deepEqual(r.items, ['nodeRule any address', 'slotFile missing']);
    assert.equal(r.at, '2026-11-28T05:00:00.000Z');
    assert.equal(r.why.length, 300);
    clearHealRecord(root);
    assert.equal(readHealRecord(root), undefined);
    assert.doesNotThrow(() => noteHealDeclined(path.join(root, 'no', 'such'), ['a'], 'b'), 'an unwritable root asks again next time');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w6913 (fourth review): the heal note keeps the read before the prompt wherever the read after it says unread', () => {
  const before = ['nodeRule missing', 'slotRules missing 2 of 2', 'slotFile missing'];
  assert.deepEqual(healNote(before, ['nodeRule unread', 'slotRules unread 2 of 2', 'slotFile missing']), before, 'a failed firewall read keeps the known entries');
  assert.deepEqual(healNote(before, undefined), before, 'no read after: the read before');
  assert.deepEqual(healNote(before, ['slotRules missing 1 of 2']), ['slotRules missing 1 of 2'], 'a sure read after wins');
  assert.deepEqual(healNote(undefined, ['nodeRule unread']), ['nodeRule unread'], 'nothing known before: the unread entry stays');
  assert.deepEqual(healNote(undefined, undefined), []);
  // The probe's case: the next update reads the same machine for sure, and nothing is new, so nothing is asked.
  const d = helperHealDecision({ update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: before, declined: { at: '2026-11-28T00:00:00Z', why: 'x', items: healNote(before, ['nodeRule unread', 'slotRules unread 2 of 2', 'slotFile missing']) } });
  assert.equal(d.run, false);
});

test('w6913 (fourth review): warn or off never rebuilds the rules beside an open or unread node or ffu-server rule, elevated or not', () => {
  assert.equal(warnHoldsFirewall(true, 'on', ['nodeRule any address']), undefined, 'on: the rebuild narrows it (card 1)');
  assert.equal(warnHoldsFirewall(false, 'warn', ['nodeRule any address']), undefined, 'an install always makes the rules');
  assert.match(warnHoldsFirewall(true, 'warn', ['nodeRule any address'])!, /helper_heal is warn and nodeRule any address/);
  assert.match(warnHoldsFirewall(true, 'off', ['ffuRules unread 1 of 3'])!, /ffuRules unread/);
  assert.match(warnHoldsFirewall(true, 'warn', ['ffuRules any address 2 of 3'])!, /ffuRules any address/);
  assert.match(warnHoldsFirewall(true, 'warn', undefined)!, /could not be read/);
  assert.equal(warnHoldsFirewall(true, 'warn', ['nodeRule missing', 'slotRules missing 1 of 2']), undefined, 'a missing rule is made again tailnet only, as before');
  assert.equal(warnHoldsFirewall(true, 'warn', []), undefined);
  assert.doesNotMatch(warnHoldsFirewall(true, 'warn', ['nodeRule any address'])!, /Windows Firewall/, 'the rollout never reruns the tools elevated for it');
});

test('w7327: a stale baseline runner alone raises the unattended update\'s one prompt; declined, it is asked again only for the next runner', () => {
  const base: HealInput = { update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: ['baselineRunner stale runner-aaaaaaaaaaaa.ps1'], declined: undefined };
  const d = helperHealDecision(base);
  assert.equal(d.run, true);
  assert.equal(d.onDesktop, true);
  const declined = { at: '2026-12-01T05:00:00Z', why: 'declined', items: ['baselineRunner stale runner-aaaaaaaaaaaa.ps1'] };
  assert.equal(helperHealDecision({ ...base, declined }).run, false, 'the same runner is not asked for again');
  assert.equal(helperHealDecision({ ...base, declined, drift: ['baselineRunner stale runner-bbbbbbbbbbbb.ps1'] }).run, true, 'the next runner is');
  assert.equal(helperHealDecision({ ...base, drift: ['baselineRunner unread'] }).run, false, 'unread alone never prompts');
  assert.equal(isNewlyMissing('baselineRunner stale runner-bbbbbbbbbbbb.ps1', declined.items), true);
});

test('w7327 (review w7353): worker.ts\'s closing report reads with helperReadFlags and clears only through reportClearsHealRecord', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'worker.ts'), 'utf8');
  const fn = src.slice(src.indexOf('async function helperBaselineReport('), src.indexOf('async function helperDriftNow('));
  assert.ok(fn.length > 0, 'helperBaselineReport is before helperDriftNow');
  assert.match(fn, /const f = helperReadFlags\(isWin, m\.firewallSuffix, MACHINE_RE\.test\(m\.machineId\)\);/);
  assert.match(fn, /helperDriftNow\(l, m, false, f\.readLog, f\.baseline\)/);
  assert.match(fn, /if \(reportClearsHealRecord\(drift, declined\)\) clearHealRecord\(l\.root\);/);
  assert.equal((fn.match(/clearHealRecord\(/g) ?? []).length, 1, 'no other clear');
  assert.match(src, /const after = \(await helperDriftNow\(l, m, true, readLog, baseline\)\)\?\.filter\(addressed\);\r?\n/, 'review w7364: nothing is dropped from the read after, so a runner that never writes its status is noted, not asked for again');
  assert.match(src, /started \? "the administrator step ran and started the baseline runner/, 'review w7356: a runner the step just set up is noted as started');
  assert.match(src, /if \(!\(e instanceof BaselineUnreadable\)\) throw e;\r?\n\s*drift\.push\(`baselineRunner locked \$\{name\}`\);/, 'review w7364: a runner file that cannot be read is a sure entry (review w7373: named locked, not unread-like)');
  assert.match(src, /else if \(folder\.v === 'nodir'\) drift\.push\(baselineRunnerDrift\('missing', undefined, runnerFile\('win32'\)\.name\)!\);/, 'review w7356: no folder reads nothing from the path');
  assert.match(src, /const reads = helperReadFlags\(isWin, o\.firewallSuffix, MACHINE_RE\.test\(m\.machineId\), !!f\.probe\.sid\)/, 'the heal reads with the same flags');
});

test('w7327 (review w7348): decline, then the update\'s closing report, then the next update: the same runner is not asked for again', () => {
  const root = tmpHost();
  const entry = 'baselineRunner stale runner-aaaaaaaaaaaa.ps1';
  // The report reads what the install's heal reads, on the main instance of a Windows PC.
  const install = helperReadFlags(true, undefined, true, true);
  assert.deepEqual(helperReadFlags(true, undefined, true), install, 'the report reads the read log and the runner, as the install does');
  assert.deepEqual(install, { readLog: true, baseline: true });
  assert.deepEqual(helperReadFlags(true, '-2', true), { readLog: false, baseline: false }, 'a second instance reads neither');
  assert.deepEqual(helperReadFlags(false, undefined, true), { readLog: false, baseline: false });
  // 1. The unattended update's prompt is declined: the heal notes the runner.
  noteHealDeclined(root, [entry], 'declined');
  // 2. Its closing report reads with those flags and still sees the runner off: the record stays.
  const reportRead = install.baseline ? [entry] : [];
  if (reportClearsHealRecord(reportRead, readHealRecord(root))) clearHealRecord(root);
  assert.ok(readHealRecord(root), 'the report keeps the record while the runner is still off');
  // 3. The next unattended update does not ask again for the same runner.
  const next: HealInput = { update: true, elevated: false, console: false, desktop: true, heal: 'on', drift: [entry], declined: readHealRecord(root) };
  assert.equal(helperHealDecision(next).run, false);
  // Before the fix the report read without the runner ([]), cleared the record, and the next update asked again.
  assert.equal(reportClearsHealRecord([], readHealRecord(root)), true, 'a read that leaves the runner out would have cleared it');
  assert.equal(helperHealDecision({ ...next, declined: undefined }).run, true);
  // Nothing off, or nothing declined: an unread report never clears.
  assert.equal(reportClearsHealRecord(undefined, readHealRecord(root)), false);
  assert.equal(reportClearsHealRecord([], undefined), false);
  fs.rmSync(root, { recursive: true, force: true });
});

test('w7327 (review w7373): every sure baselineRunner entry raises the prompt; only `baselineRunner unread` does not', () => {
  const name = 'runner-0123456789ab.ps1';
  for (const kind of ['locked', 'stale', 'missing', 'not-running', 'foreign-folder']) {
    const d = `baselineRunner ${kind} ${name}`;
    assert.equal(helperHealDecision({ ...unattended, drift: [d] }).run, true, `${d} prompts`);
    assert.deepEqual(healNote([d], [d]), [d], `${d} is noted as itself`);
  }
  assert.equal(helperHealDecision({ ...unattended, drift: ['baselineRunner unread'] }).run, false);
  const src = fs.readFileSync(path.join(import.meta.dirname, 'worker.ts'), 'utf8');
  const kinds = [...src.matchAll(/`baselineRunner (\S+) \$\{/g)].map((x) => x[1]);
  assert.ok(kinds.includes('locked'), 'the locked entry is made in worker.ts');
  for (const k of kinds) assert.doesNotMatch(` ${k}`, / unread/, `worker.ts makes no sure entry named like unread (${k})`);
});
