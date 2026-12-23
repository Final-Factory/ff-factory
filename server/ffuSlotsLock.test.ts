import { NOW, world, deps, at, own, busy } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ffuSlotMain, readSlotState, takeSlot, releaseSlot, slotsReport, fileBusy, takeSlotWaiting } from '../machine/ffuSlots.ts';

/**
 * w3764: ffu slots (the take lock and its tickets, errors and wait loop). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test('w7548: contenders for the lock go in the order they came; a gone contender\'s ticket is dropped', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  fs.mkdirSync(line, { recursive: true });
  const older = path.join(line, `${String(Date.now() - 5000).padStart(15, '0')}-${String(777).padStart(10, '0')}-aaaaaa`);
  const gone = path.join(line, `${String(Date.now() - 9000).padStart(15, '0')}-${String(4242).padStart(10, '0')}-bbbbbb`);
  fs.writeFileSync(older, 'xxxx pid=777\n');
  fs.writeFileSync(gone, 'yyyy pid=4242\n');
  const a = deps(root, 'aaaa1111');
  a.pidRuns = (p) => p !== 4242;
  let slept = 0;
  a.sleep = () => {
    if (++slept === 3) fs.rmSync(older); // the one before it takes and gives back the lock
  };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 3, 'it waited its turn behind the running contender, not behind the gone one');
  assert.ok(!fs.existsSync(gone), "the gone contender's ticket was dropped");
  assert.deepEqual(fs.readdirSync(line), [], 'its own ticket is gone too');
});

test('w7548: a freed slot goes to the worker that waited longest; one that stopped asking holds nothing back', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active') };
  const a = at(root, 'aaaa1111', NOW, { live, owners });
  takeSlot(a, { remote });
  const b = at(root, 'bbbb2222', NOW + 60_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], b), 4, 'b asks first and is refused');
  const c = at(root, 'cccc3333', NOW + 90_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], c), 4, 'c asks after b');
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222', 'cccc3333']);
  releaseSlot(a);
  // c (a repeat taker) looks first after the release: the slot is b's, who is still asking.
  const c2 = at(root, 'cccc3333', NOW + 120_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], c2), 4);
  assert.match(c2.said.join(''), /1 worker\(s\) asked for an ffu slot before you and still wait \(bbbb2222\)/);
  const b2 = at(root, 'bbbb2222', NOW + 150_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], b2), 0, b2.said.join(''));
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['cccc3333'], 'b left the line with its slot');
  const l = at(root, 'cccc3333', NOW + 150_000, { live, owners });
  assert.equal(ffuSlotMain(['list'], l), 0);
  assert.match(l.out.join(''), /^waiting\tcccc3333\t/m);

  // b gives it back; d asks, while c stopped asking 4 min ago (a wake_me): d is not held back by c.
  releaseSlot(b2);
  const d = at(root, 'dddd4444', NOW + 150_000 + 4 * 60_000, { live: [...live, 'dddd4444'], owners: { ...owners, dddd4444: own('active') } });
  assert.equal(ffuSlotMain(['take'], d), 0, d.said.join(''));
});

test('w7581: back-to-back waits keep their place: a slot freed in the gap between two takes stays the waiter\'s', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  // b waited long (its first refusal 40 min ago, asking again every few minutes), then its take --wait ended.
  for (let m = 0; m <= 40; m += 5) assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + m * 60_000, { live, owners })), 4);
  // The slot frees 90 s after b's wait ended, and c, new, asks first: refused, b is still in line and counted as asking.
  releaseSlot(at(root, 'aaaa1111', NOW + 41 * 60_000, { live, owners }));
  assert.equal(ffuSlotMain(['take'], at(root, 'cccc3333', NOW + 41.5 * 60_000, { live, owners })), 4);
  // b's next wait starts 2.5 min after the last: it gets the slot.
  const b = at(root, 'bbbb2222', NOW + 42.5 * 60_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], b), 0, b.said.join(''));
});

test('w7581: the slot report names the waiters in line, and take --wait says once, after 20 min, that a move needs a turn end', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  let clock = NOW + 60_000;
  const b = at(root, 'bbbb2222', clock, { live, owners, max: 1 });
  b.now = () => clock;
  b.sleep = (ms) => void (clock += ms);
  assert.equal(ffuSlotMain(['take', '--branch', 'w7581-b', '--wait', '25'], b), 4);
  const said = b.said.join('');
  assert.equal(said.match(/FF Factory can move you/g)?.length, 1, said);
  assert.match(said, /you have waited 20 min in line here; .*between turns/);
  const r = slotsReport(b);
  assert.deepEqual(r.waiters?.map((w) => [w.session, w.since, w.branch]), [['bbbb2222', new Date(NOW + 60_000).toISOString(), 'w7581-b']]);
});

test('review w7552 P2-2: a lock ticket nobody rewrote for a minute is dropped even if its pid runs again (Windows reuses pids)', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  fs.mkdirSync(line, { recursive: true });
  const old = Date.now() - 5 * 60_000;
  const reused = path.join(line, `${String(old).padStart(15, '0')}-${String(777).padStart(10, '0')}-aaaaaa`);
  fs.writeFileSync(reused, `xxxx pid=777 seen=${old}\n`);
  const a = deps(root, 'aaaa1111');
  a.pidRuns = () => true;
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 0, 'it did not wait behind the stale ticket');
  assert.ok(!fs.existsSync(reused));
});

test('w7548 EPERM: a live ticket caught mid-rewrite (empty) is kept, not dropped as stale', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  fs.mkdirSync(line, { recursive: true });
  const old = Date.now() - 5 * 60_000;
  const live = path.join(line, `${String(old).padStart(15, '0')}-${String(777).padStart(10, '0')}-aaaaaa`);
  fs.writeFileSync(live, ''); // the waiter's writeFileSync has truncated it and not yet written
  const a = deps(root, 'aaaa1111');
  a.pidRuns = () => true;
  let slept = 0;
  a.sleep = () => {
    slept++;
    if (slept === 2) fs.rmSync(live); // the waiter ahead goes
  };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.ok(slept >= 2, 'it waited behind the live ticket');
});

test('w7548 EPERM: fileBusy names the Windows errors of a file in use', () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  assert.ok(fileBusy(err('EPERM')) && fileBusy(err('EBUSY')) && fileBusy(err('EACCES')));
  assert.ok(!fileBusy(err('ENOENT')) && !fileBusy(new Error('x')));
});

test('review w7566: an empty ticket ages by its mtime; a dead pid drops it at once; an unreadable one is still aged', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  fs.mkdirSync(line, { recursive: true });
  const old = Date.now() - 5 * 60_000;
  const name = (pid: number, tag: string) => path.join(line, `${String(old).padStart(15, '0')}-${String(pid).padStart(10, '0')}-${tag}`);
  // A take killed mid-write whose pid runs again (Windows reuse): its empty ticket last changed 5 min ago, so it is dropped.
  const reused = name(777, 'aaaaaa');
  fs.writeFileSync(reused, '');
  fs.utimesSync(reused, old / 1000, old / 1000);
  // A dead pid's empty ticket, written just now: dropped at once by the pid check.
  const dead = name(888, 'bbbbbb');
  fs.writeFileSync(dead, '');
  // A ticket whose read fails EPERM every time (another account's ACL), stale by mtime: dropped, not kept for good.
  const locked = name(999, 'cccccc');
  fs.writeFileSync(locked, 'x');
  fs.utimesSync(locked, old / 1000, old / 1000);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === locked) throw Object.assign(new Error('EPERM'), { code: 'EPERM', path: locked });
    return (read as (...a: unknown[]) => unknown)(p, ...rest);
  });
  const a = deps(root, 'aaaa1111');
  a.pidRuns = (pid) => pid !== 888;
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 0, 'it waited behind none of them');
  assert.ok(!fs.existsSync(reused) && !fs.existsSync(dead) && !fs.existsSync(locked));
});

test('review w7568: a lock folder that fails busy a few times is polled, and one that keeps failing is said with its code', (t) => {
  const { root, remote } = world(t);
  const lock = path.join(root, 'ffu-sandboxes', '.lock');
  const mkdir = fs.mkdirSync;
  let fails = 2;
  t.mock.method(fs, 'mkdirSync', (p: fs.PathLike, ...rest: unknown[]) => {
    if (p === lock && fails > 0) {
      fails--;
      throw busy('EPERM', lock);
    }
    return (mkdir as (...a: unknown[]) => unknown)(p, ...rest);
  });
  const a = deps(root, 'aaaa1111');
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 2, 'it polled past the delete-pending folder');
  // A folder that fails every time: the take ends within seconds of polls, naming the code, not after 10 min as a held lock.
  fails = Infinity;
  const b = deps(root, 'bbbb2222');
  slept = 0;
  b.sleep = () => void slept++;
  assert.throws(() => takeSlot(b, { remote }), /could not be made: EPERM 20 times in a row/);
  assert.equal(slept, 19);
});

test('review w7568: an owner file that cannot be written leaves no ownerless lock behind', (t) => {
  const { root, remote } = world(t);
  const lock = path.join(root, 'ffu-sandboxes', '.lock');
  const owner = path.join(lock, 'owner');
  const write = fs.writeFileSync;
  let fails = 1;
  t.mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === owner && fails > 0) {
      fails--;
      throw busy('EBUSY', owner);
    }
    return (write as (...a: unknown[]) => unknown)(p, ...rest);
  });
  const a = deps(root, 'aaaa1111');
  let slept = 0;
  a.sleep = () => {
    slept++;
    assert.ok(!fs.existsSync(lock), 'the ownerless lock was removed before the next poll');
  };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 1, 'one poll, not a 10 min wait behind itself');
  // Any other owner-file error is thrown, and the lock is still removed.
  t.mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === owner) throw busy('ENOSPC', owner);
    return (write as (...a: unknown[]) => unknown)(p, ...rest);
  });
  assert.throws(() => takeSlot(deps(root, 'bbbb2222'), { remote }), /ENOSPC/);
  assert.ok(!fs.existsSync(lock));
});

test('review w7568: take --wait rides out 5 lock-file errors in a row, then names a permissions problem', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof p === 'string' && path.dirname(p) === line) throw busy('EACCES', p);
    return (write as (...a: unknown[]) => unknown)(p, ...rest);
  });
  const a = deps(root, 'aaaa1111');
  let slept = 0;
  a.sleep = () => void slept++;
  assert.throws(() => takeSlotWaiting(a, { remote }, 9), /failed 6 times in a row: EACCES.*permissions/s);
  assert.equal(slept, 5);
  assert.equal(a.said.filter((s) => /a file error on the slots' lock/.test(s)).length, 5);
});

test('w5616 (review w7766 2): a lock held past its wait answers 5 to the daemon\'s one-try run, so it looks again, and 3 elsewhere', (t) => {
  const { root, remote } = world(t);
  takeSlot(deps(root, 'aaaa1111', { live: ['aaaa1111', 'bbbb2222'], max: 2 }), { remote });
  const before = process.env.FF_FFU_SLOT_LEASE;
  t.after(() => (before === undefined ? delete process.env.FF_FFU_SLOT_LEASE : (process.env.FF_FFU_SLOT_LEASE = before)));
  // w10397: the looks' lock (.look-lock) as the slots' own
  for (const [lease, code, name] of [[undefined, 3, '.lock'], ['run', 5, '.lock'], [undefined, 3, '.look-lock'], ['run', 5, '.look-lock']] as const) {
    for (const n of ['.lock', '.look-lock']) fs.rmSync(path.join(root, 'ffu-sandboxes', n), { recursive: true, force: true });
    const lock = path.join(root, 'ffu-sandboxes', name);
    fs.mkdirSync(lock);
    fs.writeFileSync(path.join(lock, 'owner'), `live5678 ${new Date().toISOString()}\n`);
    if (lease === undefined) delete process.env.FF_FFU_SLOT_LEASE;
    else process.env.FF_FFU_SLOT_LEASE = lease;
    let clock = Date.now();
    const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'], max: 2 });
    b.now = () => clock;
    b.sleep = (ms) => void (clock += ms);
    assert.equal(ffuSlotMain(['take'], b), code, `${lease ?? 'no lease'}, ${name}: ${b.said.join('')}`);
  }
});
