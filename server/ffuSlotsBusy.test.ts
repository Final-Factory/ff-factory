import { NOW, git, world, deps, target, at, own, settle, age, busy, ownP } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ffuSlotMain, readSlotState, slotCheckout, slotTarget, takeSlot, releaseSlot, sweepSlots, slotsReport, FFU_SLOT_IDLE_MS, FFU_SLOT_CONTENDED_IDLE_MS, FFU_SLOT_CONTENDED_WAIT_MS, namesPath, slotInUse } from '../machine/ffuSlots.ts';
import { staleSlotsOf } from '../machine/ffuSlotAutoSweep.ts';

/**
 * w3764: ffu slots (w8597 part 1: slot-in-use detection and waiter priority). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test('w8597: namesPath finds a slot folder in a command line in its Windows, forward-slash and Git Bash forms, not a longer name', () => {
  const dir = 'V:\\ffw\\ffu-slots\\slot1';
  assert.ok(namesPath('rustc --crate-name ffu --out-dir V:\\ffw\\ffu-slots\\slot1\\target\\debug\\deps -C x', dir));
  assert.ok(namesPath('"V:/ffw/ffu-slots/slot1/target/debug/deps/ffu-1234.exe" --test-threads 4', dir));
  assert.ok(namesPath('bash -c cd /v/ffw/ffu-slots/slot1/ffu && cargo test', dir));
  assert.ok(namesPath('cargo build --manifest-path=v:\\FFW\\ffu-slots\\slot1', dir), 'case and a trailing end');
  assert.ok(!namesPath('rustc --out-dir V:\\ffw\\ffu-slots\\slot10\\target\\debug\\deps', dir), 'slot10 is not slot1');
  assert.ok(!namesPath('rustc --out-dir V:\\ffw\\ffu-slots\\slot2\\target', dir));
  assert.ok(namesPath('/home/w/ffw/ffu-slots/slot1/target/release/ffu', '/home/w/ffw/ffu-slots/slot1'), 'macOS and Linux paths');
  assert.ok(namesPath('cargo test --target-dir=V:\\\\ffw\\\\ffu-slots\\\\slot1=x', dir), 'doubled backslashes and an = after it');
});

test('w8597: slotInUse names the process using a slot, says unknown when the list is unreadable, and nothing otherwise', (t) => {
  const { root, remote } = world(t);
  const a = at(root, 'aaaa1111', NOW);
  takeSlot(a, { remote });
  const s = readSlotState(root).slots[0];
  const tgt = slotTarget(root, 'slot1');
  assert.match(slotInUse(a, s, ['explorer.exe', `rustc --out-dir ${path.join(tgt, 'debug', 'deps')}`]) ?? '', /a running process uses it \(rustc/);
  assert.equal(slotInUse(a, s, undefined), 'unknown');
  assert.equal(slotInUse(a, s, ['explorer.exe', 'claude.exe --resume x']), undefined);
});

test('w8597: while others wait, a running holder on a working request keeps an unused slot 25 min, then gives it up with its work saved', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  fs.utimesSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), NOW / 1000, NOW / 1000); // edited at NOW, however long the run
  settle(root, 'slot1');
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const early = at(root, 'bbbb2222', NOW + FFU_SLOT_CONTENDED_IDLE_MS - 60_000, { live, owners });
  early.procs = () => ['explorer.exe'];
  assert.throws(() => takeSlot(early, { remote }), /which runs, used 24 min ago/);
  const late = at(root, 'bbbb2222', NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000, { live, owners });
  late.procs = () => ['explorer.exe'];
  assert.equal(takeSlot(late, { remote }), 'slot1');
  assert.match(late.said.join(''), /saved aaaa1111's work in slot1/);
  const r = readSlotState(root).rescues?.[0];
  assert.equal(git(['show', `${r?.branch}:wip.rs`], remote), '// not committed', 'its work is on origin before the reset');
});

test('w8597: a process using the slot keeps it while its holder runs or within 2 h, not for a stray past that; an unreadable list keeps the older limits', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { remote });
  settle(root, 'slot1');
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const tgt = slotTarget(root, 'slot1').replace(/\\/g, '/');
  const build = `cargo test --target-dir ${/^[A-Za-z]:/.test(tgt) ? `/${tgt[0]!.toLowerCase()}${tgt.slice(2)}` : tgt}`; // Git Bash's form on Windows
  const b = at(root, 'bbbb2222', NOW + FFU_SLOT_IDLE_MS + 60_000, { live, owners });
  b.procs = () => ['explorer.exe', build];
  assert.throws(() => takeSlot(b, { remote }), /a running process uses it \(cargo test/, 'a build running in it, past even the 2 h idle limit');
  // the holder stopped and finished its request while its build still runs: still kept within the 2 h limit
  const gone = at(root, 'bbbb2222', NOW + 60 * 60_000, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } });
  gone.procs = () => [build];
  assert.throws(() => takeSlot(gone, { remote }), /a running process uses it/);
  // the list cannot be read: 30 min unused is kept as before (the older 2 h limit), not freed on the shorter one
  const blind = at(root, 'bbbb2222', NOW + 30 * 60_000, { live, owners });
  blind.procs = () => undefined;
  assert.throws(() => takeSlot(blind, { remote }), /which runs, used 30 min ago/);
  // second review: a leftover process naming a gone holder's slot unused past 2 h (no build writes there) keeps it no more
  const stray = at(root, 'bbbb2222', NOW + FFU_SLOT_IDLE_MS + 2 * 60_000, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } });
  stray.procs = () => [build];
  assert.equal(takeSlot(stray, { remote }), 'slot1', stray.said.join(''));
});

test('w8597: while others wait, a stopped holder (even one on a check-in) or one whose requests all wait gives its slot up after 10 min', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { max: 2 }), { remote });
  takeSlot(at(root, 'cccc3333', NOW, { max: 2, live: ['aaaa1111', 'cccc3333'] }), { remote });
  settle(root, 'slot1');
  settle(root, 'slot2');
  // aaaa1111 stopped on a wake_me with its request open (resumable: kept however long before w8597); cccc3333 runs, blocked on CI
  const owners = { aaaa1111: own('active'), cccc3333: own('blocked'), bbbb2222: own('active') };
  const mk = (when: number) => {
    const d = at(root, 'bbbb2222', when, { live: ['cccc3333', 'bbbb2222'], owners, max: 2 });
    Object.assign(d.facts!, { resumable: ['aaaa1111'] });
    d.procs = () => ['explorer.exe'];
    return d;
  };
  assert.throws(() => takeSlot(mk(NOW + FFU_SLOT_CONTENDED_WAIT_MS - 60_000), { remote }), /stopped until its check-in/);
  const got = takeSlot(mk(NOW + FFU_SLOT_CONTENDED_WAIT_MS + 60_000), { remote });
  assert.ok(['slot1', 'slot2'].includes(got));
  const r = slotsReport(mk(NOW + FFU_SLOT_CONTENDED_WAIT_MS + 60_000));
  assert.deepEqual(r.slots.filter((s) => s.holder === 'bbbb2222').length, 1);
  // with nobody else asking (no take, nobody in line) the older rules hold: the sweep keeps the other slot
  const quiet = at(root, '', NOW + FFU_SLOT_CONTENDED_WAIT_MS + 2 * 60_000, { live: ['cccc3333', 'bbbb2222'], owners, max: 2 });
  Object.assign(quiet.facts!, { resumable: ['aaaa1111'] });
  quiet.procs = () => ['explorer.exe'];
  assert.deepEqual(sweepSlots(quiet), [], 'the sweep frees nothing on the shorter limits while nobody waits');
});

test('w8597: an urgent waiter goes ahead of older normal ones in line and gets the next free slot', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'];
  const owners = { aaaa1111: own('active'), bbbb2222: ownP('active', 'normal'), cccc3333: ownP('active', 'low'), dddd4444: ownP('active', 'urgent') };
  const a = at(root, 'aaaa1111', NOW, { live, owners });
  takeSlot(a, { remote });
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + 60_000, { live, owners })), 4);
  assert.equal(ffuSlotMain(['take'], at(root, 'cccc3333', NOW + 70_000, { live, owners })), 4);
  assert.equal(ffuSlotMain(['take'], at(root, 'dddd4444', NOW + 90_000, { live, owners })), 4, 'urgent, but no slot is free');
  const l = at(root, 'aaaa1111', NOW + 100_000, { live, owners });
  assert.deepEqual(slotsReport(l).waiters?.map((w) => w.session), ['dddd4444', 'bbbb2222', 'cccc3333'], 'by priority, then by when each asked');
  releaseSlot(a);
  const b = at(root, 'bbbb2222', NOW + 120_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], b), 4, 'the older normal waiter is held back for the urgent one');
  assert.match(b.said.join(''), /before you and still wait \(dddd4444\)/);
  assert.equal(ffuSlotMain(['take'], at(root, 'dddd4444', NOW + 130_000, { live, owners })), 0);
});

test('w8597 (review): a take with room makes a new slot and leaves an idle holder\'s alone; the shorter limits wait until none is free', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { max: 2 }), { remote });
  settle(root, 'slot1');
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const b = at(root, 'bbbb2222', NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000, { live, owners, max: 2 });
  b.procs = () => ['explorer.exe'];
  assert.equal(takeSlot(b, { remote }), 'slot2', b.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111', 'aaaa1111 keeps its slot1');
});

test('w8597 (review): an urgent worker\'s first take gets a free slot ahead of a normal one already in line', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'dddd4444'];
  const owners = { aaaa1111: own('active'), bbbb2222: ownP('active', 'normal'), dddd4444: ownP('active', 'urgent') };
  const a = at(root, 'aaaa1111', NOW, { live, owners });
  takeSlot(a, { remote });
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + 60_000, { live, owners })), 4);
  releaseSlot(a);
  const d = at(root, 'dddd4444', NOW + 90_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], d), 0, d.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'dddd4444');
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222'], 'bbbb2222 keeps its place for the next slot');
});

test('w8597 (review): on a partial process view (a Low worker\'s own take) the shorter limits free nothing; the daemon\'s sweep, seeing every process, frees a running holder while another waits', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { remote });
  settle(root, 'slot1');
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const low = at(root, 'bbbb2222', when, { live, owners });
  low.procs = () => ['explorer.exe'];
  low.partialView = () => 'at low integrity the process list is partial (w8544)';
  assert.equal(ffuSlotMain(['take'], low), 4, 'refused, and now in line');
  assert.match(low.said.join(''), /which runs, used 26 min ago/);
  // the daemon (no session, whole view) reports the slot stale on the shorter limit and its sweep frees it
  const daemon = at(root, '', when + 30_000, { live, owners });
  daemon.procs = () => ['explorer.exe'];
  const r = slotsReport(daemon);
  assert.equal(r.slots[0].contended, true, JSON.stringify(r.slots[0]));
  assert.deepEqual(staleSlotsOf(r).map((s) => s.id), ['slot1'], 'the auto sweep acts on a running holder\'s contended slot');
  assert.deepEqual(sweepSlots(daemon), ['slot1']);
  const b = at(root, 'bbbb2222', when + 60_000, { live, owners });
  b.partialView = low.partialView;
  b.procs = low.procs;
  assert.equal(ffuSlotMain(['take'], b), 0, b.said.join(''));
});

test('w8597 (review): the daemon\'s sweep leaves a running holder\'s idle slot alone while nobody waits, and under a build while someone does', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { remote });
  settle(root, 'slot1');
  const owners = { aaaa1111: own('active') };
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const quiet = at(root, '', when, { live: ['aaaa1111'], owners });
  quiet.procs = () => ['explorer.exe'];
  assert.deepEqual(sweepSlots(quiet), [], 'nobody in line');
  const b = at(root, 'bbbb2222', when, { live: ['aaaa1111', 'bbbb2222'], owners: { ...owners, bbbb2222: own('active') } });
  const build = `rustc --out-dir ${path.join(slotTarget(root, 'slot1'), 'debug', 'deps')}`;
  b.procs = () => [build];
  assert.equal(ffuSlotMain(['take'], b), 4, 'the build keeps it');
  const busy = at(root, '', when + 30_000, { live: ['aaaa1111', 'bbbb2222'], owners: { ...owners, bbbb2222: own('active') } });
  busy.procs = () => [build];
  assert.deepEqual(sweepSlots(busy), [], 'the daemon keeps it while the build runs');
});

test('w8597 (second review): one waiter makes the daemon free one slot, the one unused longest; its holder writing there again gets it back, and no other take resets it under that', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active'), dddd4444: own('active') };
  for (const [who, id] of [['aaaa1111', 'slot1'], ['bbbb2222', 'slot2'], ['cccc3333', 'slot3']] as const) {
    assert.equal(takeSlot(at(root, who, NOW, { live, owners, max: 3 }), { remote }), id);
    fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
  }
  age(root, 'slot1', NOW - 20 * 60_000);
  age(root, 'slot2', NOW - 10 * 60_000);
  age(root, 'slot3', NOW);
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (who: string, w: number) => Object.assign(at(root, who, w, { live, owners, max: 3 }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when)), 4);
  const daemon = Object.assign(at(root, '', when + 30_000, { live, owners, max: 3 }), { procs: () => ['explorer.exe'] });
  assert.deepEqual(slotsReport(daemon).slots.map((s) => !!s.contended), [true, false, false], 'the report marks only the slot the one waiter can take');
  assert.deepEqual(sweepSlots(daemon), ['slot1'], 'one waiter: one slot, the one unused longest');
  // aaaa1111 asks again at once, with dddd4444 still in line: slot1 went to the line, so it is not given back
  const a = at(root, 'aaaa1111', when + 40_000, { live, owners, max: 3 });
  assert.equal(ffuSlotMain(['take'], a), 4, a.said.join(''));
  // aaaa1111 builds there anyway (it was not told): dddd4444's take leaves slot1 alone, and aaaa1111's next take gets it back
  const tw = (when + 60_000) / 1000;
  fs.utimesSync(path.join(slotTarget(root, 'slot1'), 'debug'), tw, tw);
  const dd = low('dddd4444', when + 90_000);
  assert.equal(ffuSlotMain(['take'], dd), 4, dd.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, undefined);
  const a2 = at(root, 'aaaa1111', when + 100_000, { live, owners, max: 3 });
  assert.equal(ffuSlotMain(['take'], a2), 0, a2.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
  assert.match(a2.said.join(''), /gave you back slot1, which a sweep freed while you were unused while other workers waited/);
});

test('w8597 (second review): a holder waiting in line for a second slot keeps the one it has, and a portal that says nothing of the holders frees nothing on the shorter limits', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote }), 'slot1');
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), 'wip'); // so its own slot cannot switch to the branch
  fs.utimesSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), NOW / 1000, NOW / 1000); // edited at NOW, however long the run
  settle(root, 'slot1');
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const a = Object.assign(at(root, 'aaaa1111', when, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take', '--branch', 'other'], a), 4, a.said.join(''));
  const daemon = Object.assign(at(root, '', when + 30_000, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.deepEqual(sweepSlots(daemon), [], 'aaaa1111 waits in line itself');
  // bbbb2222 waits too, and aaaa1111 stops asking (its place lapses): the portal disconnected, the holder's state is unknown
  const b = Object.assign(at(root, 'bbbb2222', when + 4 * 60_000, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], b), 4);
  const blind = Object.assign(at(root, '', when + 4 * 60_000 + 30_000, { live, owners }), { procs: () => ['explorer.exe'] });
  Object.assign(blind.facts!, { connected: false });
  assert.deepEqual(sweepSlots(blind), [], 'unknown state: the shorter limits do not apply');
  const seen = Object.assign(at(root, '', when + 4 * 60_000 + 30_000, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.deepEqual(sweepSlots(seen), ['slot1'], 'with the portal back, aaaa1111 no longer in line, it goes to bbbb2222');
});
