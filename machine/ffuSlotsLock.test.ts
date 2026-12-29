import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FfuSlotsAudit, OWN_RUNS_BACK_MS, applyFfuSlotsLock, ffuSlotsLockMode, knownSlotsName } from './ffuSlotsLock.ts';
import { FFU_SLOT_LEASE_VAR, OWN_RUNS_LOG, SLOTS_PROBE, noteOwnRun, slotsFolderClosed } from './ffuSlots.ts';
import { ROOT_AUDIT_QUIET_MS, ROOT_AUDIT_SEND_MS } from './sandboxRootLock.ts';

function world(t: TestContext): { root: string; base: string } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'w11592-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const base = path.join(root, 'ffu-sandboxes');
  fs.mkdirSync(base);
  return { root, base };
}

test('w11592: on needs the lease and a daemon whose own git is not at Low; unset is warn', () => {
  const o = { lease: true, fencesAll: false };
  assert.deepEqual(ffuSlotsLockMode('on', o), { mode: 'on' });
  assert.match(ffuSlotsLockMode('on', { ...o, lease: false }).why!, /ffuSlotLease is off/);
  assert.equal(ffuSlotsLockMode('on', { ...o, lease: false }).mode, 'warn');
  assert.equal(ffuSlotsLockMode('on', { ...o, fencesAll: true }).mode, 'warn');
  for (const v of [undefined, 'warn', 'enforce']) assert.deepEqual(ffuSlotsLockMode(v, o), { mode: 'warn' });
  assert.deepEqual(ffuSlotsLockMode('off', { lease: false, fencesAll: true }), { mode: 'off' });
});

test("w11592: on closes the one folder, with the build gate's folder made first; a failed check opens it again", async (t) => {
  const { root, base } = world(t);
  let locked = false;
  const labelled: string[] = [];
  const lines: string[] = [];
  const exec = async (cmd: string, args: string[]) => {
    if (cmd === 'icacls') return { code: 0, stdout: `${args[0]} Mandatory Label\\Low Mandatory Level:(OI)(CI)${locked ? '(IO)' : ''}(NW)`, stderr: '' };
    const sets = [...args.at(-1)!.matchAll(/\[FfLabel\]::Set\('([^']+)', '([^']+)'\)/g)];
    for (const m of sets) {
      labelled.push(m[1]!);
      locked = m[2]!.includes('IO');
    }
    return { code: 0, stdout: sets.map((_, i) => `ok ${i}`).join('\n'), stderr: '' };
  };
  let ok = true;
  const go = (mode: 'off' | 'warn' | 'on') =>
    applyFfuSlotsLock({ mode, root, exec, log: (l) => lines.push(l), reach: async (w) => { assert.deepEqual(w.closed, [base]); assert.ok(fs.existsSync(w.open[0]!)); return { ok, why: 'refused' }; } });
  assert.equal(await go('warn'), false);
  assert.deepEqual([labelled, lines, fs.readdirSync(base)], [[], [], []]);
  assert.equal(await go('on'), true);
  assert.deepEqual([labelled, locked, fs.readdirSync(base)], [[base], true, ['build-gate']]);
  assert.match(lines.at(-1)!, /^ffu slots lock: on: /);
  await go('off');
  assert.equal(locked, false);
  ok = false;
  assert.equal(await go('on'), false);
  assert.equal(locked, false);
  assert.match(lines.at(-1)!, /^ffu slots lock: WARNING: NOT on: refused; the old label is back/);
});

test('w11592: the audit counts strays, names made and gone, and runs in a worker\'s own process, each once', async (t) => {
  const { root, base } = world(t);
  for (const n of ['slots.json', 'SLOT4', '.lock', '.look-line', '.line-seen', '.set-aside', 'build-gate', 'repo', 'hooks', 'retired', 'runs.json', 'runs.json.0123456789abcdef01234567.tmp', `${SLOTS_PROBE}7`, 'repo.ffclean-12']) assert.ok(knownSlotsName(n), n);
  for (const n of ['soak-bin', 'slot4x', 'slot9.lnk', 'notes.json']) assert.ok(!knownSlotsName(n), n);
  fs.mkdirSync(path.join(base, 'soak-bin'));
  let now = Date.UTC(2026, 11, 26);
  const at = (ms: number) => new Date(now - ms).toISOString();
  fs.writeFileSync(path.join(base, OWN_RUNS_LOG), `${at(OWN_RUNS_BACK_MS + 1)} take aaaa1111 direct\n${at(5)} take aaaa1111 away\n${at(4)} release aaaa1111 direct\nnonsense\n`);
  const sent: string[] = [];
  let seen = (_: string) => {};
  let fail = () => {};
  const a = new FfuSlotsAudit({ mode: () => 'warn', lease: () => true, root, log: () => {}, send: (s) => sent.push(s), now: () => now, watch: (_d, s, f) => ((seen = s), (fail = f), { close() {} }) });
  await a.look();
  assert.match(sent[0]!, /^ffu slots audit \(w11592, warn, lease on\): first look .*: 1 name\(s\) there that no daemon makes \("soak-bin"\), 1 ffu-slot run\(s\) that never asked the daemon, 1 while it was away in the last 48 h/);
  seen('.lock');
  seen('soak-bin');
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.equal(sent.length, 1, "the daemon's names, and a stray that goes, are no news");
  seen('planted');
  seen('planted');
  noteOwnRun(['take'], {}, { root, session: 'bbbb2222' }, false);
  noteOwnRun(['take'], {}, { root, session: 'bbbb2222' }, true);
  noteOwnRun(['list'], {}, { root, session: 'bbbb2222' }, false);
  noteOwnRun(['take'], {}, { root, session: 'bbbb2222', medium: 'on' }, false);
  noteOwnRun(['take'], { [FFU_SLOT_LEASE_VAR]: 'run' }, { root, session: 'bbbb2222' }, false);
  await a.look();
  assert.match(sent[1]!, /: 1 new name\(s\) no daemon makes \("planted"\), 1 ffu-slot run\(s\) that never asked the daemon, 1 while it was away, 0 looks failed/);
  fail();
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.match(sent[2]!, /: 0 new .*, 1 looks failed/, 'a watch that ended is said');
  now += ROOT_AUDIT_QUIET_MS;
  await a.look();
  assert.match(sent[3]!, /: 0 new name\(s\) no daemon makes, 0 ffu-slot run\(s\) that never asked the daemon, 0 while it was away, 0 looks failed/, 'silence is never read as zero');
});

test('w11592: a run is counted only where the daemon made the file, and an open folder reads as open', (t) => {
  const { root, base } = world(t);
  noteOwnRun(['take'], {}, { root, session: 'bbbb2222' }, false);
  assert.equal(slotsFolderClosed(root), false);
  assert.equal(slotsFolderClosed(path.join(root, 'gone')), false);
  assert.deepEqual(fs.readdirSync(base), [], 'nothing left behind');
});

test('w11816: a look waits off the loop: one at a time, a name told meanwhile counts once, and a lost thread is a failed look', async () => {
  const root = path.resolve('ffu-root');
  let now = Date.UTC(2026, 11, 26);
  let asked = 0;
  let names: () => Promise<string[] | 'gone' | 'failed'> = async () => ['soak-bin'];
  const from: (number | undefined)[] = [];
  let runs = { logAt: 10, own: 0, away: 0, failed: false };
  let seen = (_: string) => {};
  const sent: string[] = [];
  const a = new FfuSlotsAudit({
    mode: () => 'on', lease: () => true, root, log: () => {}, send: (s) => sent.push(s), now: () => now, watch: (_d, s) => ((seen = s), { close() {} }),
    reads: { names: () => (asked++, names()), ownRuns: async (_f, at) => (from.push(at), runs) },
  });
  await a.look();
  assert.match(sent[0]!, /, on, lease on\): first look .*: 1 name\(s\)/);
  let answer = (_: string[]) => {};
  names = () => new Promise((r) => (answer = r));
  now += ROOT_AUDIT_SEND_MS;
  const slow = a.look();
  await a.look();
  assert.equal(asked, 2, 'the timer firing again starts no second look');
  seen('soak-bin'); // stood at the last look: it goes
  seen('planted');
  seen('brief');
  runs = { logAt: 20, own: 2, away: 1, failed: false };
  answer(['planted']);
  await slow;
  assert.match(sent[1]!, /: 1 new name\(s\) no daemon makes \("planted"\), 2 ffu-slot run\(s\) .*, 1 while it was away, 0 looks failed/);
  names = async () => Promise.reject(new Error('the check thread ended'));
  runs = { logAt: 20, own: 0, away: 0, failed: false };
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.match(sent[2]!, /: 1 new name\(s\) no daemon makes \("brief"\).*, 1 looks failed/, 'told during the slow look: kept for the next line, the one the look itself found not twice');
  assert.deepEqual(from, [undefined, 10, 20], 'the log is read on from where the last look ended');
  names = async () => ['planted'];
  now += ROOT_AUDIT_QUIET_MS;
  await a.look();
  assert.match(sent[3]!, /: 0 new name\(s\) no daemon makes, .*, 0 looks failed/, 'a lost read makes nothing that stood new');
});

test('w11816: a thread lost at the first look is not the first look; a stray removed, then made and gone again while the runs are read, counts', async () => {
  let now = Date.UTC(2026, 11, 26);
  let names: () => Promise<string[]> = async () => Promise.reject(new Error('the check thread ended'));
  let during = () => {};
  let seen = (_: string) => {};
  const sent: string[] = [];
  const a = new FfuSlotsAudit({
    mode: () => 'warn', lease: () => true, root: path.resolve('ffu-root'), log: () => {}, send: (s) => sent.push(s), now: () => now, watch: (_d, s) => ((seen = s), { close() {} }),
    reads: { names: () => names(), ownRuns: async () => (during(), { logAt: 0, own: 0, away: 0, failed: false }) },
  });
  await a.look();
  assert.deepEqual(sent, []);
  names = async () => ['x'];
  await a.look();
  assert.match(sent[0]!, /first look .*: 1 name\(s\)/);
  names = async () => [];
  during = () => seen('x');
  await a.look();
  during = () => {};
  now += ROOT_AUDIT_SEND_MS;
  await a.look();
  assert.match(sent[1]!, /: 1 new name\(s\) no daemon makes \("x"\)/);
});
