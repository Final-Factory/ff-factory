import './testLocalRemotes.ts'; // these checkouts' origins are bare repositories in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ADMISSION_REFUSED, DiskShort, FFU_FIRST_CLEANUP_RPC, NoFreeSlot, askFirstCleanup, ffuSlotMain, ffuSlotRpcHandler, readSlotState, realFfuSlotDeps, releaseSlot, retakeAfterAsk, slotCheckout, slotTarget, takeSlot, takeSlotWaiting, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import {
  ADMISSION_VAR,
  FFU_COLD_BUILD_GB, FFU_HANDOVER_GB,
  FFU_COLD_PENDING_MS,
  FFU_WARM_TARGET_MIN_GB,
  admissionFile,
  admissionLine,
  admissionModeLine,
  admissionModeOf,
  admissionNeedGB,
  judgeAdmission,
  liveAdmissionMode,
  pendingGB,
  targetSizeGB,
  writeAdmissionFile,
  type AdmissionMode,
} from '../machine/ffuSlotAdmission.ts';
import { CleanupRunner, type CleanupRun } from './cleanup.ts';
import { DISK_WARN_GB_DEFAULT } from '../shared/types.ts';

/**
 * w8726 (part of w8623): `ffu-slot take` admits a hand-over by the disk its cold build needs (machine/ffuSlotAdmission.ts,
 * machine/ffuSlots.ts admit). On m3 on 2026-12-06 two or three cold builds started together and took the disk under its
 * critical line: the only disk check was the 40 GB a NEW slot needs.
 */

{
  const n = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
  [['maintenance.auto', 'false'], ['gc.auto', '0']].forEach(([k, v], i) => {
    process.env[`GIT_CONFIG_KEY_${n + i}`] = k;
    process.env[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  process.env.GIT_CONFIG_COUNT = String(n + 2);
}

const NOW = Date.now();
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FF_SESSION_ID'));

function git(args: string[], cwd?: string) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** An install folder and an "origin" ffu repo with main and the branches `feat` and `other`. */
function world(t: { after: (fn: () => void) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8726-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const work = path.join(base, 'src');
  fs.mkdirSync(work);
  git(['init', '-q', '-b', 'main'], work);
  git(['config', 'user.email', 't@example.com'], work);
  git(['config', 'user.name', 't'], work);
  fs.writeFileSync(path.join(work, 'Cargo.toml'), '[workspace]\n');
  git(['add', '.'], work);
  git(['commit', '-qm', 'one'], work);
  for (const b of ['feat', 'other']) git(['branch', b], work);
  const remote = path.join(base, 'origin.git');
  git(['clone', '-q', '--bare', work, remote]);
  const root = path.join(base, 'install');
  fs.mkdirSync(root);
  return { root, remote };
}

interface Rig {
  free: number;
  mode: AdmissionMode;
  /** Each slot's target size, GB (absent: 0, a target that is not there). */
  sizes: Record<string, number>;
  walks: string[];
  log: string[];
  now: number;
  warn?: number;
}

function rig(o: Partial<Rig> = {}): Rig {
  return { free: 100, mode: 'on', sizes: {}, walks: [], log: [], now: NOW, ...o };
}

function deps(root: string, session: string, r: Rig, o: { live?: string[]; max?: number; canAsk?: boolean } = {}): FfuSlotDeps & { said: string[] } {
  const said: string[] = [];
  const real = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: session });
  return {
    ...real,
    procs: undefined,
    partialView: undefined,
    max: o.max ?? 3,
    now: () => r.now,
    get facts() {
      return { at: new Date(r.now).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: o.live ?? [session], resumable: [], open: [], closed: [], ...(r.warn !== undefined ? { warnFreeGB: r.warn } : {}) } as FfuSlotDeps['facts'];
    },
    set facts(_v) {
      // the rig's own
    },
    freeGB: () => r.free,
    write: () => undefined,
    say: (s) => void said.push(s),
    sleep: () => void (r.now += 30_000),
    admission: {
      mode: () => r.mode,
      sizeOf: (dir) => {
        const id = path.basename(path.dirname(dir));
        r.walks.push(id);
        return { gb: r.sizes[id] ?? 0, whole: true };
      },
      log: (l) => void r.log.push(l),
      ...(o.canAsk ? { canAsk: true } : {}),
    },
    said,
  };
}

test('w8726: the estimate: a warm target on the own branch needs nothing, anything else what a cold build still lacks; the numbers are labelled', () => {
  assert.equal(admissionNeedGB({ targetGB: FFU_WARM_TARGET_MIN_GB, ownBranch: true }), 0, 'warm, own branch: never a need');
  assert.equal(admissionNeedGB({ targetGB: 20, ownBranch: false }), FFU_HANDOVER_GB, 'w10356: a full target of another branch still grows');
  assert.equal(admissionNeedGB({ targetGB: 0, ownBranch: true }), FFU_COLD_BUILD_GB, 'no target: a whole cold build, own branch or not');
  assert.equal(admissionNeedGB({ targetGB: 1, ownBranch: true }), FFU_COLD_BUILD_GB - 1, 'far under a warm size: cold');
  assert.equal(admissionNeedGB({ targetGB: 2, ownBranch: false }), FFU_COLD_BUILD_GB - 2);
  assert.equal(pendingGB({ targetGB: 2, takenMsAgo: 60_000, live: true }), FFU_COLD_BUILD_GB - 2);
  assert.equal(pendingGB({ targetGB: 2, takenMsAgo: FFU_COLD_PENDING_MS + 1, live: true }), 0, 'past the hour a small target is a holder that does not build');
  assert.equal(pendingGB({ targetGB: 2, takenMsAgo: 60_000, live: false }), 0, 'a holder that does not run writes nothing');

  // m3, 2026-12-06 17:18Z in outline: 24 GB free, two cold builds writing, a third take of an empty target.
  const v = judgeAdmission({ slot: 'slot3', target: { gb: 0, whole: true }, ownBranch: true, freeGB: 24, others: [{ slot: 'slot1', gb: 9 }, { slot: 'slot2', gb: 12 }], warnGB: 15 });
  assert.equal(v.fits, false);
  assert.equal(v.needGB, 14);
  assert.equal(v.roomGB, 24 - 21 - 15);
  assert.match(admissionLine('warn', 'cccc3333', v), /^ffu-slot w8726 admission \(warn\): would wait: needs 14\.0 GB, 24\.0 GB free \(slot3: target 0\.0 GB, its own branch; 21\.0 GB the other holders' builds still have to write \(slot1 9\.0, slot2 12\.0\); warning line 15\.0 GB; -12\.0 GB left for it; .*measured on m3 and, for the other branch, m5; a guess elsewhere\) for cccc3333$/);
  assert.match(admissionLine('on', 'cccc3333', v), /\(on\): waits: needs 14\.0 GB, 24\.0 GB free/);
  assert.match(admissionLine('on', 'cccc3333', v, true), /waits \(after the first clean-up step\)/);
  // The warning line is the default without one, and the same take fits on an empty machine.
  const ok = judgeAdmission({ slot: 'new', fresh: true, target: { gb: 0, whole: true }, ownBranch: false, freeGB: DISK_WARN_GB_DEFAULT + FFU_COLD_BUILD_GB, others: [] });
  assert.equal(ok.fits, true, 'exactly the cold build above the warning line fits');
  assert.equal(ok.warnGB, DISK_WARN_GB_DEFAULT);
  assert.match(admissionLine('warn', 'x', ok), /: fits: needs 14\.0 GB, 29\.0 GB free \(a new slot, no target; no other build writing;/);
  const warm = judgeAdmission({ slot: 'slot1', target: { gb: 9, whole: true }, ownBranch: true, freeGB: 2, others: [{ slot: 'slot2', gb: 14 }] });
  assert.equal(warm.fits, true, 'a warm slot on the own branch fits whatever the disk');
  assert.match(admissionLine('on', 'x', warm), /: warm, nothing to check: /);
  // w8948 (m3, 2026-12-07 02:19Z): whole numbers printed "needs 14 GB, 29 GB free ... 14 GB left" beside "would wait". With one
  // decimal, rounded the verdict's way, the line agrees with itself: refused, the room shows under the need; admitted, not over it.
  const close = judgeAdmission({ slot: 'slot2', target: { gb: 0, whole: true }, ownBranch: false, freeGB: 28.96, others: [], warnGB: 15 });
  assert.equal(close.fits, false);
  assert.match(admissionLine('warn', 'x', close), /would wait: needs 14\.0 GB, 28\.9 GB free .*warning line 15\.0 GB; 13\.9 GB left for it;/);
  const just = judgeAdmission({ slot: 'slot2', target: { gb: 0, whole: true }, ownBranch: false, freeGB: 29.04, others: [], warnGB: 15 });
  assert.equal(just.fits, true);
  assert.match(admissionLine('warn', 'x', just), /: fits: needs 14\.0 GB, 29\.1 GB free .*; 14\.1 GB left for it;/);
});

test('w8726: the mode: on unless daemon.json says warn or off (w10363), the file before the env var, and a start line that says it', (t) => {
  assert.equal(admissionModeOf({}), 'on');
  assert.equal(admissionModeOf({ ffuTakeAdmissionMode: 'warn' }), 'warn');
  assert.equal(admissionModeOf({ ffuTakeAdmissionMode: ' ON ' }), 'on');
  assert.equal(admissionModeOf({ ffuTakeAdmissionMode: 'off' }), 'off');
  assert.equal(admissionModeOf({ ffuTakeAdmissionMode: 'enforce' }), 'warn', 'anything else is warn: refuses nothing');
  assert.match(admissionModeLine({}), /: on \(the default\): a take waits when the disk cannot hold its cold build \(w8726\)$/);
  assert.match(admissionModeLine({ ffuTakeAdmissionMode: 'on' }), /: on \(daemon\.json ffuTakeAdmissionMode\): a take waits when the disk cannot hold its cold build/);
  assert.match(admissionModeLine({ ffuTakeAdmissionMode: 'yes' }), /: warn \(daemon\.json ffuTakeAdmissionMode "yes" is not "on", "warn" or "off"\)/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8726-mode-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.equal(liveAdmissionMode(root, { [ADMISSION_VAR]: 'on' }), 'on', 'no file: the environment');
  writeAdmissionFile(root, 'off');
  assert.equal(liveAdmissionMode(root, { [ADMISSION_VAR]: 'on' }), 'off', 'the file wins: a flip reaches an agent started before it');
  assert.deepEqual(JSON.parse(fs.readFileSync(admissionFile(root), 'utf8')), { mode: 'off' });
  // Only where FF Factory set the mode: a hand-run take and every other test check nothing.
  assert.equal(realFfuSlotDeps({ FF_WORKER_ROOT: root }).admission, undefined);
  const set = realFfuSlotDeps({ FF_WORKER_ROOT: root, [ADMISSION_VAR]: 'warn' }).admission;
  assert.equal(set?.mode(), 'off', 'read at each look, from the file');
  assert.equal(set?.canAsk, false, 'no daemon to ask from here');
});

test('w8726: the target walk counts files, follows no link, stops at its size cap and at its time, and a missing folder is 0', (t) => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8726-walk-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true }));
  assert.deepEqual(targetSizeGB(path.join(base, 'none')), { gb: 0, whole: true });
  const target = path.join(base, 'target');
  fs.mkdirSync(path.join(target, 'debug', 'deps'), { recursive: true });
  fs.writeFileSync(path.join(target, 'debug', 'deps', 'a.rlib'), Buffer.alloc(3 * 1024 * 1024));
  fs.writeFileSync(path.join(target, 'debug', 'b.rlib'), Buffer.alloc(1024 * 1024));
  const outside = path.join(base, 'outside');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'big'), Buffer.alloc(8 * 1024 * 1024));
  // cargo's hard links (deps/ and the profile folder) count once.
  fs.linkSync(path.join(target, 'debug', 'deps', 'a.rlib'), path.join(target, 'debug', 'a.rlib'));
  let linked = true;
  try {
    fs.symlinkSync(outside, path.join(target, 'link'), 'junction');
  } catch {
    linked = false; // no right to make one here: the rest still holds
  }
  const all = targetSizeGB(target);
  assert.equal(all.whole, true);
  assert.equal(Math.round(all.gb * 1024), 4, `4 MB${linked ? ', nothing through the link' : ''}`);
  const capped = targetSizeGB(target, { stopGB: 2 / 1024 });
  assert.equal(capped.whole, false, 'stopped once it had counted the cap');
  assert.ok(capped.gb * 1024 >= 1 && capped.gb * 1024 < 4.5);
  let clock = 0;
  const timed = targetSizeGB(target, { budgetMs: 5, now: () => (clock += 10) });
  assert.equal(timed.whole, false, 'stopped at its time');
});

test('w8726 on: a take of a cold slot waits (exit 4, the numbers) when the disk cannot hold its build, and nothing of the slot is touched', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const a = deps(root, 'aaaa1111', r, { live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  assert.match(r.log[0], /\(on\): fits: needs 14\.0 GB, 100\.0 GB free \(a new slot, no target;/);
  releaseSlot(a, {});
  const before = JSON.stringify(readSlotState(root).slots.map((s) => ({ ...s, sized: undefined })));

  // 20 GB free: 15 for the warning line leaves 5, the released slot's target is empty: a cold build of 14 does not fit.
  r.free = 20;
  r.log.length = 0;
  const b = deps(root, 'bbbb2222', r, { live: ['aaaa1111', 'bbbb2222'] });
  assert.throws(
    () => takeSlot(b, { branch: 'feat', remote }),
    (e: unknown) => e instanceof DiskShort && e instanceof NoFreeSlot && e.message.startsWith(`${ADMISSION_REFUSED}: needs 14.0 GB, 20.0 GB free (slot1: target 0.0 GB, its own branch;`) && /Wait for one: run `ffu-slot take --wait 9/.test(e.message),
  );
  assert.equal(b.admission!.refused, true);
  assert.deepEqual(r.log.map((l) => l.replace(/: needs.*/, '')), ['ffu-slot w8726 admission (on): waits'], 'one line for the wait');
  const st = readSlotState(root);
  assert.equal(JSON.stringify(st.slots.map((s) => ({ ...s, sized: undefined }))), before, 'the slot is as it was: no holder, no rescue, no reset');
  assert.deepEqual(st.waiters?.map((w) => w.session), ['bbbb2222'], 'in line, as with no free slot');
  // The CLI answers 4, as "no free slot" does; a second look writes no second line.
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], b), 4);
  assert.match(b.said.at(-1) ?? '', /^ffu-slot: the disk cannot hold this slot's cold build \(w8726 admission\): needs 14\.0 GB, 20\.0 GB free/);
  assert.equal(r.log.length, 1);

  // Space comes back (a clean-up, a build that ended): the same take gets the slot, and leaves the line.
  r.free = 40;
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  assert.match(r.log.at(-1) ?? '', /\(on\): fits: needs 14\.0 GB, 40\.0 GB free/);
  assert.equal(readSlotState(root).waiters, undefined);
});

test('w8726 on: a warm slot on the own branch is never refused, a slot held is never judged, and a warm one is picked before a cold one that does not fit', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const a = deps(root, 'aaaa1111', r, { live: ['aaaa1111', 'bbbb2222', 'cccc3333'] });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  r.sizes.slot1 = 9;
  r.free = 3; // under every line
  r.now += 5 * 60_000;
  r.log.length = 0;
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1', 'the slot it holds: kept, whatever the disk');
  assert.deepEqual(r.log, [], 'and never judged');
  releaseSlot(a, {});
  const b = deps(root, 'bbbb2222', r, { live: ['aaaa1111', 'bbbb2222', 'cccc3333'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1', 'warm, its own branch: handed over at 3 GB free');
  assert.match(r.log.at(-1) ?? '', /\(on\): warm, nothing to check: needs 0\.0 GB, 3\.0 GB free \(slot1: target 9\.0 GB, its own branch;/);
  releaseSlot(b, {});

  // Two released slots: slot2 on the taker's branch but with no target, slot1 (another branch) with a full one.
  r.free = 100;
  const c = deps(root, 'cccc3333', r, { live: ['aaaa1111', 'bbbb2222', 'cccc3333'] });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  assert.equal(takeSlot(c, { branch: 'other', remote }), 'slot2');
  r.now += 2 * FFU_COLD_PENDING_MS;
  r.sizes.slot1 = 16;
  releaseSlot(a, {});
  releaseSlot(c, {});
  r.free = 25; // holds the 10 GB a hand-over to another branch grows (w10356), not a cold build
  r.log.length = 0;
  assert.equal(takeSlot(b, { branch: 'other', remote }), 'slot1', "slot2 is on its branch but cold, and 14 GB do not fit: the full target's slot instead");
  assert.match(r.log.at(-1) ?? '', /fits: needs 10\.0 GB, 25\.0 GB free \(slot1: target 16\.0 GB;/);
});

test("w8726 on: the other live holders' cold builds still writing are taken off free disk, for an hour from their take", (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const a = deps(root, 'aaaa1111', r, { live });
  const b = deps(root, 'bbbb2222', r, { live });
  const c = deps(root, 'cccc3333', r, { live });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  r.now += 3 * 60_000;
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2');
  assert.match(r.log.at(-1) ?? '', /14\.0 GB the other holders' builds still have to write \(slot1 14\.0\)/);
  // 50 GB free, slot1 has written 4 of its 14 and slot2 2 of its 14: 50 - 10 - 12 - 15 = 13 left, a third cold build needs 14.
  r.now += 3 * 60_000;
  r.sizes = { slot1: 4, slot2: 2 };
  r.free = 50;
  assert.throws(() => takeSlot(c, { branch: 'feat', remote }), (e: unknown) => e instanceof DiskShort && /needs 14\.0 GB, 50\.0 GB free \(a new slot, no target; 22\.0 GB the other holders' builds still have to write \(slot1 10\.0, slot2 12\.0\); warning line 15\.0 GB; 13\.0 GB left for it/.test(e.message));
  // A machine with a lower warning line (cleanup-facts.json warnFreeGB) has the room.
  r.warn = 10;
  r.now += 3 * 60_000;
  assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot3');
  assert.match(r.log.at(-1) ?? '', /warning line 10\.0 GB; 18\.0 GB left for it/);
  releaseSlot(c, {});
  r.warn = undefined;
  // A holder that is gone writes nothing; and past the hour a small target is a holder that does not build.
  const gone = deps(root, 'cccc3333', r, { live: ['bbbb2222', 'cccc3333'] });
  r.free = 44; // 44 - 12 (slot2) - 15 = 17 with slot1's holder gone; 7 with it
  r.now += 3 * 60_000;
  assert.equal(takeSlot(gone, { branch: 'other', remote }), 'slot3', "aaaa1111 is gone: its build counts for nothing");
  assert.match(r.log.at(-1) ?? '', /fits: needs 14\.0 GB, 44\.0 GB free \(slot3: target 0\.0 GB; 12\.0 GB the other holders' builds still have to write \(slot2 12\.0\);/);
  releaseSlot(gone, {});
});

test('w8726 warn: nothing is refused; every hand-over is one line, and the taker is told when it would have waited', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100, mode: 'warn' });
  const first = deps(root, 'cccc3333', r);
  assert.equal(takeSlot(first, { branch: 'feat', remote }), 'slot1');
  assert.match(r.log[0], /\(warn\): fits: needs 14\.0 GB, 100\.0 GB free \(a new slot, no target;/);
  releaseSlot(first, {});
  r.free = 20;
  r.log.length = 0;
  const a = deps(root, 'aaaa1111', r);
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1', 'a cold slot handed over at 20 GB free: warn refuses nothing');
  assert.equal(r.log.length, 1);
  assert.match(r.log[0], /^ffu-slot w8726 admission \(warn\): would wait: needs 14\.0 GB, 20\.0 GB free \(slot1: target 0\.0 GB, its own branch; no other build writing; warning line 15\.0 GB; 5\.0 GB left for it; .*\) for aaaa1111$/);
  assert.ok(a.said.some((l) => /w8726 admission \(warn\): would wait: needs 14\.0 GB, 20\.0 GB free .*; warn mode refuses nothing, the take goes on\n$/.test(l)), a.said.join(''));
  assert.equal(a.admission!.refused, undefined);
  // The real log is take-sweep.log, one stamped line, beside each take's checkout line (w11639).
  releaseSlot(a, {});
  const real = deps(root, 'bbbb2222', r, { live: ['aaaa1111', 'bbbb2222'] });
  delete real.admission!.log;
  assert.equal(takeSlot(real, { branch: 'feat', remote }), 'slot1');
  const text = fs.readFileSync(path.join(root, 'ffu-sandboxes', 'take-sweep.log'), 'utf8').split('\n').filter((l) => l.includes('w8726')).map((l) => `${l}\n`).join('');
  assert.match(text, /^\d{4}-\d\d-\d\dT[\d:.]+Z ffu-slot w8726 admission \(warn\): would wait: needs 14\.0 GB, 20\.0 GB free .* for bbbb2222\n$/);
});

test('w8726 off, no free-disk reading, or no admission at all: no check, no line', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100, mode: 'off' });
  const a = deps(root, 'aaaa1111', r);
  a.max = 1;
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  releaseSlot(a, {});
  r.free = 16;
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1', 'off: a cold slot at 16 GB free, unjudged');
  releaseSlot(a, {});
  r.mode = 'on';
  const blind = { ...deps(root, 'bbbb2222', r, { live: ['bbbb2222'] }), freeGB: () => undefined };
  assert.equal(takeSlot(blind, { branch: 'feat', remote }), 'slot1', 'free disk cannot be read: nothing to judge by');
  releaseSlot(blind, {});
  const none = deps(root, 'cccc3333', r, { live: ['cccc3333'] });
  delete none.admission;
  assert.equal(takeSlot(none, { branch: 'feat', remote }), 'slot1');
  assert.deepEqual(r.log, []);
  assert.deepEqual(r.walks, []);
});

test('w8726 on: a walk cut off by its time counts as a full target, and a measured size is used again for two minutes', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const a = deps(root, 'aaaa1111', r, { live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  releaseSlot(a, {});
  r.free = 25;
  const b = deps(root, 'bbbb2222', r, { live: ['aaaa1111', 'bbbb2222'] });
  b.admission!.sizeOf = (dir) => (r.walks.push(path.basename(path.dirname(dir))), { gb: 0.4, whole: false });
  assert.equal(takeSlot(b, { branch: 'other', remote }), 'slot1', 'a size that is not known never asks for a cold build, only for what any hand-over to another branch grows (w10356)');
  assert.match(r.log.at(-1) ?? '', /needs 10\.0 GB, 25\.0 GB free \(slot1: target at least 14\.0 GB;/);
  assert.equal(readSlotState(root).slots[0].sized?.whole, false);
  // The line's looks every 30 s do not walk the same target each time.
  releaseSlot(b, {});
  r.walks.length = 0;
  const c = deps(root, 'aaaa1111', r, { live: ['aaaa1111', 'bbbb2222'] });
  r.now += 60_000;
  assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot1');
  assert.deepEqual(r.walks, [], 'measured a minute ago');
  assert.ok(fs.existsSync(path.dirname(slotTarget(root, 'slot1'))));
});

test('w8726 on: `take --wait` leaves the first refusal to the caller while the clean-up may still be asked, then waits in line as with no free slot', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const first = deps(root, 'cccc3333', r);
  assert.equal(takeSlot(first, { branch: 'feat', remote }), 'slot1');
  releaseSlot(first, {});
  r.free = 20;
  r.log.length = 0;
  const a = deps(root, 'aaaa1111', r, { canAsk: true });
  const t0 = r.now;
  assert.throws(() => takeSlotWaiting(a, { branch: 'feat', remote }, 9), DiskShort);
  assert.equal(r.now, t0, 'no waiting before the ask');
  assert.equal(a.admission!.waitUntil, t0 + 9 * 60_000, 'the run after the ask keeps this limit: `--wait 9` stays within 9 min');
  a.admission!.asked = true;
  // Asked: now it waits, and takes the slot at the look where the disk has the room (the fourth, 90 s on).
  const free = a.freeGB;
  a.freeGB = (dir) => (r.now - t0 >= 90_000 ? 60 : free(dir));
  assert.equal(takeSlotWaiting(a, { branch: 'feat', remote }, 9), 'slot1');
  assert.equal(r.now - t0, 90_000);
  assert.equal(a.admission!.waitUntil, undefined, 'used once');
  assert.ok(a.said.some((l) => /^ffu-slot: no slot is free; waiting up to 9 min for one \(the disk cannot hold this slot's cold build \(w8726 admission\): needs 14\.0 GB, 20\.0 GB free/.test(l)), a.said.join(''));
  assert.deepEqual(r.log.map((l) => l.replace(/: needs.*/, '')), ['ffu-slot w8726 admission (on): waits', 'ffu-slot w8726 admission (on): waits (after the first clean-up step)', 'ffu-slot w8726 admission (on): fits'], 'one line when the wait starts, one after the clean-up ask, one when it ends: how long it waited');
});

test("w8726: the daemon's take asks the first clean-up step once for a look the disk refused, then looks again; never for another refusal or without the step", async () => {
  const refusal = `ffu-slot: ${ADMISSION_REFUSED}: needs 14 GB, 20 GB free (slot1: target 0.0 GB). Wait for one\n`;
  const probe = (o: { runs: { code: number; slot?: string; say: string }[]; firstCleanup?: (s: string) => Promise<{ again: boolean; say: string }> }) => {
    const seen = { runs: 0, asked: [] as string[] };
    const h = ffuSlotRpcHandler({
      root: path.resolve('/w'),
      leaseOn: () => true,
      factsFile: () => '/w/facts.json',
      checkoutPin: () => 'warn',
      sharedWrite: (f) => f(),
      seed: async () => '',
      log: () => undefined,
      waiterSince: () => undefined,
      heldSlots: () => [],
      run: async () => o.runs[Math.min(seen.runs++, o.runs.length - 1)],
      ...(o.firstCleanup ? { firstCleanup: (s) => (seen.asked.push(s), o.firstCleanup!(s)) } : {}),
    });
    return { h, seen };
  };
  const who = { session: 'aaaa1111', sandbox: 'slot2' };
  const freed = probe({ runs: [{ code: 4, say: `ffu-slot: a notice\n${refusal}` }, { code: 0, slot: 'slot1', say: 'ffu-slot: took slot1\n' }], firstCleanup: async () => ({ again: true, say: 'ffu-slot: asked for the ffu first clean-up step (w8726): it freed 21.0 GB\n' }) });
  assert.deepEqual(await freed.h(who, { cmd: 'take', branch: 'feat' }), { code: 0, slot: 'slot1', say: 'ffu-slot: a notice\nffu-slot: asked for the ffu first clean-up step (w8726): it freed 21.0 GB\nffu-slot: took slot1\n' });
  assert.deepEqual([freed.seen.runs, freed.seen.asked], [2, ['aaaa1111']]);

  const still = probe({ runs: [{ code: 4, say: refusal }], firstCleanup: async () => ({ again: true, say: 'ffu-slot: asked: it found nothing it may take\n' }) });
  const out = (await still.h(who, { cmd: 'take', branch: 'feat' })) as { code: number; say: string };
  assert.equal(out.code, 4, 'still short: exit 4, as no free slot');
  assert.ok(out.say.includes('it found nothing it may take') && out.say.includes(ADMISSION_REFUSED), out.say);
  assert.equal(still.seen.runs, 2);

  const limited = probe({ runs: [{ code: 4, say: refusal }], firstCleanup: async () => ({ again: false, say: '' }) });
  assert.equal(((await limited.h(who, { cmd: 'take' })) as { code: number }).code, 4);
  assert.equal(limited.seen.runs, 1, 'the daemon ran the step minutes ago (or the mode is not on): no second look');

  const other = probe({ runs: [{ code: 4, say: 'ffu-slot: all 3 ffu slots are held\n' }], firstCleanup: async () => ({ again: true, say: '' }) });
  await other.h(who, { cmd: 'take' });
  assert.deepEqual([other.seen.runs, other.seen.asked], [1, []], 'no free slot is not a disk refusal');

  const older = probe({ runs: [{ code: 4, say: refusal }] });
  assert.equal(((await older.h(who, { cmd: 'take' })) as { code: number }).code, 4);
  assert.equal(older.seen.runs, 1);

  const broke = probe({ runs: [{ code: 4, say: refusal }], firstCleanup: async () => Promise.reject(new Error('boom')) });
  assert.equal(((await broke.h(who, { cmd: 'take' })) as { code: number }).code, 4, 'a failed ask is no reason to fail the take');
});

test("w8726: a take in the worker's own process asks the daemon's call, and a daemon without it is said, not thrown", async () => {
  const said: string[] = [];
  const calls: unknown[][] = [];
  const yes = await askFirstCleanup({}, (s) => void said.push(s), (async (...a: unknown[]) => (calls.push(a), { again: true, say: 'ffu-slot: asked: it freed 9.0 GB\n' })) as never);
  assert.equal(yes, true);
  assert.equal(calls[0][0], FFU_FIRST_CLEANUP_RPC);
  assert.deepEqual(said, ['ffu-slot: asked: it freed 9.0 GB\n']);
  const no = await askFirstCleanup({}, (s) => void said.push(s), (async () => Promise.reject(new Error('404 no such call'))) as never);
  assert.equal(no, false);
  assert.match(said.at(-1) ?? '', /could not ask for the ffu first clean-up step \(404 no such call\); waiting without it \(w8726\)/);
});

test('w8726: the clean-up runner runs the first step for a take with no pass in flight and beside one past its first step, never two at once', async () => {
  const none: CleanupRun = { removed: [], failed: [], bytes: 0 };
  const GB = 1024 ** 3;
  const alone: string[] = [];
  let release!: () => void;
  let hold = new Promise<void>((res) => (release = res));
  let passStep: ((name: string, done: Record<string, number>) => void) | undefined;
  let endPass!: () => void;
  const passing = new Promise<void>((res) => (endPass = res));
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 60 }),
    diskPaths: () => ['F:/'],
    statfs: async () => ({ free: 200 * GB, total: 900 * GB }),
    pass: async (_low, o) => {
      passStep = (o as { step?: typeof passStep }).step;
      await passing;
      return none;
    },
    consumers: async () => [],
    log: () => undefined,
    done: () => undefined,
    now: () => NOW,
    firstAlone: async (trigger, duringLow, why) => {
      alone.push(`${trigger} ${duringLow ? 'low' : 'not-low'} ${why}`);
      await hold;
      return { removed: 2, bytes: 21 * GB };
    },
  });
  // No pass in flight: it runs, and answers what the step answered; a second ask meanwhile does not start another.
  const first = r.firstForTake('for a take');
  assert.deepEqual(await r.firstForTake('for a take'), { ran: false }, 'one in flight');
  release();
  assert.deepEqual(await first, { ran: true, answer: { removed: 2, bytes: 21 * GB } });
  assert.deepEqual(alone, ['asked not-low for a take']);
  // A low (asked) pass in its own first step takes the same targets: none beside it. Past that step, one runs.
  hold = Promise.resolve();
  const pass = r.run('asked');
  await new Promise((res) => setImmediate(res));
  await new Promise((res) => setImmediate(res));
  assert.ok(passStep, 'the pass is in flight');
  assert.deepEqual(await r.firstForTake('for a take'), { ran: false });
  passStep!('stale-output', {});
  assert.equal((await r.firstForTake('for a take')).ran, true);
  assert.deepEqual(alone.slice(1), ['asked low for a take']);
  endPass();
  await pass;
});

test('w8726 on: a take refused for disk holds back no warm take: a later take of a warm slot on its own branch is handed it', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const c = deps(root, 'cccc3333', r, { live, max: 2 });
  assert.equal(takeSlot(c, { branch: 'other', remote }), 'slot1');
  assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot2');
  r.now += 2 * FFU_COLD_PENDING_MS;
  r.sizes = { slot1: 9, slot2: 0 };
  releaseSlot(c, { slot: 'slot1' });
  releaseSlot(c, { slot: 'slot2' });
  // 18 GB free, 3 above the warning line: slot2 (feat, empty) needs 14, slot1 (other, 9 GB) 5 for a feat take.
  r.free = 18;
  const a = deps(root, 'aaaa1111', r, { live, max: 2 });
  assert.throws(() => takeSlot(a, { branch: 'feat', remote }), DiskShort);
  assert.equal(readSlotState(root).waiters?.find((w) => w.session === 'aaaa1111')?.disk, true);
  const b = deps(root, 'bbbb2222', r, { live, max: 2 });
  assert.equal(takeSlot(b, { branch: 'other', remote }), 'slot1', 'warm on its own branch: handed over, whoever waits for disk');
  assert.match(r.log.at(-1) ?? '', /warm, nothing to check/);
});

test('w8726 on (second, third review): a take with a need waits behind a take refused for disk, as it needs the same room', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const c = deps(root, 'cccc3333', r, { live, max: 1 });
  assert.equal(takeSlot(c, { branch: 'other', remote }), 'slot1');
  r.now += 2 * FFU_COLD_PENDING_MS;
  r.sizes = { slot1: 9 };
  releaseSlot(c, { slot: 'slot1' });
  // 18 GB free, 3 above the warning line: a feat take of slot1 (other, 9 GB) needs 5.
  r.free = 18;
  const a = deps(root, 'aaaa1111', r, { live, max: 1 });
  assert.throws(() => takeSlot(a, { branch: 'feat', remote }), DiskShort);
  // The disk has the room now; a main take (the same need) asks first, and waits behind the one refused for disk.
  r.free = 40;
  r.now += 10_000;
  const b = deps(root, 'bbbb2222', r, { live, max: 1 });
  assert.throws(() => takeSlot(b, { branch: 'main', remote }), (e: Error) => e instanceof DiskShort && /1 worker\(s\) refused for disk asked before you and wait for that room \(aaaa1111\)/.test(e.message));
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
});

test('w8726 on (third review): with slots to spare, a take with a need still waits behind one refused for disk (a new slot too); a warm take goes past', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'];
  const c = deps(root, 'cccc3333', r, { live, max: 3 });
  assert.equal(takeSlot(c, { branch: 'other', remote }), 'slot1');
  r.now += 2 * FFU_COLD_PENDING_MS;
  r.sizes = { slot1: 9 };
  releaseSlot(c, { slot: 'slot1' });
  r.free = 18;
  const a = deps(root, 'aaaa1111', r, { live, max: 3 });
  assert.throws(() => takeSlot(a, { branch: 'feat', remote }), DiskShort);
  // 41 GB free: room for a new slot's build, and slot1 is free too; a main take needs 5 or 14, and A asked first.
  r.free = 41;
  r.now += 10_000;
  const b = deps(root, 'bbbb2222', r, { live, max: 3 });
  assert.throws(() => takeSlot(b, { branch: 'main', remote }), (e: Error) => e instanceof DiskShort && /refused for disk asked before you/.test(e.message));
  assert.equal(readSlotState(root).slots.length, 1, 'no new slot made past it');
  const w = deps(root, 'dddd4444', r, { live, max: 3 });
  assert.equal(takeSlot(w, { branch: 'other', remote }), 'slot1', 'warm on its own branch: needs nothing');
  assert.equal(readSlotState(root).slots.find((x) => x.id === 'slot1')?.admitted?.gb, 0, 'judged to need nothing');
});

test("w8726 (third review): a holder whose take was judged warm adds nothing to the others' sum; one judged cold adds what it lacks", () => {
  assert.equal(pendingGB({ targetGB: 9, takenMsAgo: 0, live: true, needGB: 0 }), 0);
  assert.equal(pendingGB({ targetGB: 9, takenMsAgo: 0, live: true }), FFU_COLD_BUILD_GB - 9);
  assert.equal(pendingGB({ targetGB: 0, takenMsAgo: 0, live: true, needGB: 20 }), FFU_COLD_BUILD_GB);
});

test("w8726 (third review): a timed run's hold defers the first step for a take, unless the disk is under its floor", async () => {
  const GB = 1024 ** 3;
  let free = 200 * GB;
  const runs: string[] = [];
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 60 }),
    diskPaths: () => ['F:/'],
    statfs: async () => ({ free, total: 900 * GB }),
    pass: async () => ({ removed: [], failed: [], bytes: 0 }),
    consumers: async () => [],
    log: () => undefined,
    done: () => undefined,
    now: () => NOW,
    hold: () => 'a timed run',
    holdFloorGB: () => 10,
    firstAlone: async (trigger) => {
      runs.push(trigger);
      return { removed: 1, bytes: GB };
    },
  });
  assert.deepEqual(await r.firstForTake('for a take'), { ran: false, held: true });
  free = 5 * GB;
  assert.equal((await r.firstForTake('for a take')).ran, true, 'under the floor: it runs');
  assert.deepEqual(runs, ['asked']);
});

test('w8726 (fourth review): the need a take was judged is kept for its own holder only, and not once its target shrank', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const a = deps(root, 'aaaa1111', r, { live });
  const b = deps(root, 'bbbb2222', r, { live });
  const c = deps(root, 'cccc3333', r, { live });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  assert.deepEqual(readSlotState(root).slots[0].admitted, { gb: 14, at: new Date(r.now).toISOString(), holder: 'aaaa1111', targetGB: 0, whole: true }, 'a new slot is a whole cold build (w10337: kept, so its release can say what it grew by)');
  releaseSlot(a, {});
  r.sizes = { slot1: 10 };
  r.now += 3 * 60_000;
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  assert.deepEqual(readSlotState(root).slots[0].admitted, { gb: 0, at: new Date(r.now).toISOString(), holder: 'bbbb2222', targetGB: 10, whole: true });
  // Fifth review: its take again on the branch (each command's eval) keeps the record.
  const rec = readSlotState(root).slots[0].admitted;
  r.now += 60_000;
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  assert.deepEqual(readSlotState(root).slots[0].admitted, rec);
  // Judged warm: bbbb2222's slot adds nothing to cccc3333's sum.
  r.now += 3 * 60_000;
  assert.equal(takeSlot(c, { branch: 'other', remote }), 'slot2');
  assert.doesNotMatch(r.log.at(-1) ?? '', /slot1/);
  releaseSlot(c, {});
  // Its target emptied after the judgement (a clean-up's step): the build is cold again, and counts whole.
  r.sizes = { slot1: 0 };
  r.now += 3 * 60_000;
  assert.equal(takeSlot(c, { branch: 'other', remote }), 'slot2');
  assert.match(r.log.at(-1) ?? '', /other holders' builds still have to write \(slot1 14\.0\)/);
  releaseSlot(c, {});
  // A look the disk refused writes nothing on any slot.
  r.free = 20;
  r.now += 3 * 60_000;
  const before = readSlotState(root).slots.map((s) => s.admitted);
  assert.throws(() => takeSlot(a, { branch: 'third', remote }), DiskShort);
  assert.deepEqual(readSlotState(root).slots.map((s) => s.admitted), before);
});

test('w8726 (fourth review): after the ask, the take looks again when the step freed something or a wait is owed', async () => {
  const run = async (o: { code?: number; argv?: string[]; refused?: boolean; asked?: boolean; canAsk?: boolean; waitUntil?: number; freed: boolean }) => {
    const calls = { ask: 0, again: 0 };
    const a = { mode: () => 'on' as const, refused: o.refused ?? true, asked: o.asked, canAsk: o.canAsk ?? true, waitUntil: o.waitUntil };
    const code = await retakeAfterAsk(o.argv ?? ['take', '--branch', 'feat'], o.code ?? 4, a, async () => (calls.ask++, o.freed), () => (calls.again++, 0));
    return { code, ...calls, asked: a.asked };
  };
  assert.deepEqual(await run({ freed: true }), { code: 0, ask: 1, again: 1, asked: true }, 'it freed something: look again');
  assert.deepEqual(await run({ freed: false }), { code: 4, ask: 1, again: 0, asked: true }, 'nothing freed, no wait owed: exit 4');
  assert.deepEqual(await run({ freed: false, argv: ['take', '--wait=9'], waitUntil: NOW + 9 * 60_000 }), { code: 0, ask: 1, again: 1, asked: true }, 'a wait owed: look again');
  assert.deepEqual(await run({ freed: true, asked: true }), { code: 4, ask: 0, again: 0, asked: true }, 'asked once only');
  assert.deepEqual(await run({ freed: true, canAsk: false }), { code: 4, ask: 0, again: 0, asked: undefined }, 'no daemon to ask');
  assert.deepEqual(await run({ freed: true, refused: false }), { code: 4, ask: 0, again: 0, asked: undefined }, 'not a disk refusal');
  assert.deepEqual(await run({ freed: true, argv: ['release'] }), { code: 4, ask: 0, again: 0, asked: undefined }, 'not a take');
  assert.deepEqual(await run({ freed: true, code: 0 }), { code: 0, ask: 0, again: 0, asked: undefined }, 'it was not refused');
});

test('w8948: a holder switching its own slot to another branch dates the take anew and drops the record its last hand-over judged', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const live = ['aaaa1111', 'bbbb2222'];
  const a = deps(root, 'aaaa1111', r, { live, max: 1 });
  const b = deps(root, 'bbbb2222', r, { live, max: 1 });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  releaseSlot(b, {});
  r.sizes = { slot1: 10 };
  r.now += 3 * 60_000;
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1', 'a hand-over: judged, and its need recorded');
  const first = readSlotState(root).slots[0];
  assert.equal(first.takenAt, new Date(r.now).toISOString());
  assert.equal(first.admitted?.holder, 'aaaa1111');
  // Two hours on, at the slot limit, its clean slot switches to another branch: a new build starts there now.
  r.now += 2 * 3_600_000;
  assert.equal(takeSlot(a, { branch: 'other', remote }), 'slot1');
  const sw = readSlotState(root).slots[0];
  assert.equal(sw.branch, 'other');
  assert.equal(sw.takenAt, new Date(r.now).toISOString(), "the switch is dated now: others' sums count its build for an hour from here");
  assert.equal(sw.admitted, undefined, 'the switch was not judged: the record of the feat hand-over goes');
  // Its take again on that branch (each command's eval) changes neither.
  r.now += 60_000;
  assert.equal(takeSlot(a, { branch: 'other', remote }), 'slot1');
  assert.equal(readSlotState(root).slots[0].takenAt, sw.takenAt);
  assert.equal(readSlotState(root).slots[0].admitted, undefined);
});

test('w8948: a held slot whose checkout is gone is set up again, dated anew, and its recorded need dropped, so others count its build', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const live = ['aaaa1111', 'bbbb2222'];
  const a = deps(root, 'aaaa1111', r, { live });
  const b = deps(root, 'bbbb2222', r, { live });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  releaseSlot(b, {});
  r.sizes = { slot1: 10 };
  r.now += 3 * 60_000;
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  assert.equal(readSlotState(root).slots[0].admitted?.gb, 0, 'judged warm: its build adds nothing to others');
  // 20 minutes on its checkout folder is gone: the take again makes it anew, a new build, not judged.
  r.now += 20 * 60_000;
  fs.rmSync(slotCheckout(root, 'slot1'), { recursive: true, force: true });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  const s = readSlotState(root).slots[0];
  assert.equal(s.takenAt, new Date(r.now).toISOString());
  assert.equal(s.admitted, undefined);
  r.now += 60_000;
  assert.equal(takeSlot(b, { branch: 'other', remote }), 'slot2');
  assert.match(r.log.at(-1) ?? '', /other holders' builds still have to write \(slot1 4\.0\)/, 'its build counts what a cold one still lacks');
});

test('w8948: a slot a sweep freed is given back judged like a hand-over, its need recorded and its take dated anew', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const a = deps(root, 'aaaa1111', r);
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  // A sweep freed it from aaaa1111 (stopped), nobody took it since; its target is 10 GB now.
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.slots[0].freedFrom = st.slots[0].holder;
  st.slots[0].freedAt = new Date(r.now).toISOString();
  delete st.slots[0].holder;
  fs.writeFileSync(file, JSON.stringify(st));
  r.sizes = { slot1: 10 };
  r.now += 2 * 3_600_000;
  const lines = r.log.length;
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  assert.ok(a.said.some((l) => /gave you back slot1/.test(l)), a.said.join(''));
  assert.equal(r.log.length, lines + 1, 'one admission line for the slot given back');
  const s = readSlotState(root).slots[0];
  assert.equal(s.holder, 'aaaa1111');
  assert.equal(s.takenAt, new Date(r.now).toISOString());
  assert.deepEqual(s.admitted, { gb: 0, at: new Date(r.now).toISOString(), holder: 'aaaa1111', targetGB: 10, whole: true });
  // Under "on" with the disk short, a slot given back whose target a clean-up emptied waits like any cold hand-over.
  st.slots[0] = { ...s, freedFrom: 'aaaa1111', freedAt: new Date(r.now).toISOString() };
  delete st.slots[0].holder;
  fs.writeFileSync(file, JSON.stringify(st));
  r.sizes = { slot1: 0 };
  r.free = 20;
  r.now += 60 * 60_000;
  assert.throws(() => takeSlot(a, { branch: 'feat', remote }), DiskShort);
  assert.equal(readSlotState(root).slots[0].holder, undefined, 'refused: the slot stays freed');
});

test('w10356: a full target of another branch needs its hand-over growth: m5 at 19.5 GB free waits, and the need shrinks as the holder writes', (t) => {
  // m5, 2026-12-23 07:55Z: logged "warm, nothing to check" at 19.5 GB free; the slot then grew to 18.1 GB.
  const m5 = judgeAdmission({ slot: 'slot3', target: { gb: 14, whole: false }, ownBranch: false, freeGB: 19.5, others: [], warnGB: 15 });
  assert.equal(m5.fits, false);
  assert.match(admissionLine('on', 'x', m5), /waits: needs 10\.0 GB, 19\.5 GB free/);
  // A machine at the 30 GB placement floor with no other build writing admits every take, a cold one included.
  assert.equal(judgeAdmission({ slot: 'new', fresh: true, target: { gb: 0, whole: true }, ownBranch: false, freeGB: 30, others: [], warnGB: 15 }).fits, true);
  // An admitted holder: the need less what its target grew since.
  const p = (targetGB: number, fromGB?: number) => pendingGB({ targetGB, takenMsAgo: 60_000, live: true, needGB: 8, ...(fromGB === undefined ? {} : { fromGB }) });
  assert.equal(p(16, 16), 8, 'nothing written yet');
  assert.equal(p(19, 16), 5);
  assert.equal(p(26, 16), 0);
  assert.equal(p(15.8, 16), 8, 'never over the need');
  assert.equal(p(16), 0, 'a walk cut off: as before, by the cold build');

  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  takeSlot(deps(root, 'aaaa1111', r, { live: ['aaaa1111'] }), { branch: 'feat', remote });
  releaseSlot(deps(root, 'aaaa1111', r), { slot: 'slot1' });
  r.sizes.slot1 = 20;
  r.now += 10 * 60_000;
  r.free = 20;
  // Its own branch: never refused, however short the disk. Another branch: waits, and nothing of the slot is touched.
  assert.throws(() => takeSlot(deps(root, 'bbbb2222', r, { live: ['bbbb2222'], max: 1 }), { branch: 'other', remote }), DiskShort);
  assert.equal(readSlotState(root).slots[0]!.branch, 'feat');
  assert.equal(takeSlot(deps(root, 'cccc3333', r, { live: ['cccc3333'], max: 1 }), { branch: 'feat', remote }), 'slot1');
});

test('w10356: a sweep that shrinks an admitted holder\'s target does not drop its need: it counts on from the smaller size', (t) => {
  const { root, remote } = world(t);
  const r = rig({ free: 100 });
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  takeSlot(deps(root, 'aaaa1111', r, { live }), { branch: 'feat', remote });
  releaseSlot(deps(root, 'aaaa1111', r), { slot: 'slot1' });
  const c = deps(root, 'cccc3333', r, { live });
  const pending = () => {
    r.now += 3 * 60_000;
    assert.equal(takeSlot(c, { branch: 'third', remote }), 'slot2');
    const line = r.log.at(-1) ?? '';
    releaseSlot(c, {});
    return /other holders' builds still have to write \(slot1 ([\d.]+)\)/.exec(line)?.[1];
  };
  r.sizes = { slot1: 20 };
  r.now += 3 * 60_000;
  assert.equal(takeSlot(deps(root, 'bbbb2222', r, { live, max: 1 }), { branch: 'other', remote }), 'slot1');
  assert.equal(pending(), '10.0');
  r.sizes = { slot1: 16 };
  assert.equal(pending(), '10.0', 'a sweep took 4 GB: the build still has its 10 GB to write');
  r.sizes = { slot1: 19 };
  assert.equal(pending(), '7.0', 'and what it writes from there counts');
  r.sizes = { slot1: 2 };
  assert.equal(pending(), '12.0', 'nearly emptied: what a cold build lacks');
});
