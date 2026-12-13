import { NOW, world, at, own, settle, age, ownP, freedWhileWaiting } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ffuSlotMain, readSlotState, slotCheckout, slotTarget, takeSlot, sweepSlots, slotsReport, FFU_SLOT_CONTENDED_IDLE_MS, FREED_FRESH_MS } from '../machine/ffuSlots.ts';

/**
 * w3764: ffu slots (w8597 part 2: a second slot, partial process views, a process list that cannot be read). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test('w8597 (third review): a holder asking for a second branch switches its own clean slot and never takes another worker\'s idle one for it', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  for (const id of ['slot1', 'slot2']) {
    fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
    settle(root, id);
  }
  const a = Object.assign(at(root, 'aaaa1111', NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], a), 0, a.said.join(''));
  const st = readSlotState(root);
  assert.equal(st.slots[0].holder, 'aaaa1111');
  assert.equal(st.slots[0].branch, 'feat', 'its own slot switched');
  assert.equal(st.slots[1].holder, 'bbbb2222', 'bbbb2222 keeps slot2');
});

test('w8597 (third review): a take that sees only part of the processes resets a slot the daemon freed while others waited only within 3 min of the daemon\'s last check, while its old holder still runs; the daemon checks it again each report', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  settle(root, 'slot1');
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (w: number) => Object.assign(at(root, 'bbbb2222', w, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], low(when)), 4);
  const daemon = Object.assign(at(root, '', when + 30_000, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.deepEqual(sweepSlots(daemon), ['slot1']);
  // past FREED_FRESH_MS the Low take cannot tell whether aaaa1111 started a process there since: it keeps the slot for it
  const late = low(when + 30_000 + FREED_FRESH_MS + 60_000);
  assert.equal(ffuSlotMain(['take'], late), 4, late.said.join(''));
  assert.match(late.said.join(''), /sees only part of the processes, so kept for it/);
  // fourth review (liveness): the daemon's next report asks for a check, its sweep finds the slot still unused, and the Low take
  // gets it within FREED_FRESH_MS of that check
  const t1 = when + 30_000 + FREED_FRESH_MS + 70_000;
  const seen = Object.assign(at(root, '', t1, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.equal(slotsReport(seen).slots[0].recheck, true);
  assert.deepEqual(sweepSlots(seen), []);
  const back = low(t1 + 60_000);
  assert.equal(ffuSlotMain(['take'], back), 0, back.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'bbbb2222');
});

test('w8597 (fourth review): a process list that cannot be read keeps a freed slot for its running old holder', (t) => {
  const { root, live, owners, when } = freedWhileWaiting(t);
  const b = Object.assign(at(root, 'bbbb2222', when + 60_000, { live, owners }), { procs: () => undefined });
  assert.equal(ffuSlotMain(['take'], b), 4, b.said.join(''));
  assert.match(b.said.join(''), /process list cannot be read, so kept for it/);
});

test('w8597 (fourth review): an edit in a freed checkout counts as use: no take resets it under its old holder', (t) => {
  const { root, when, low } = freedWhileWaiting(t);
  const f = path.join(slotCheckout(root, 'slot1'), 'edit.rs');
  fs.writeFileSync(f, '// written after the free\n');
  fs.utimesSync(f, (when + 40_000) / 1000, (when + 40_000) / 1000);
  const b = low(when + 60_000);
  assert.equal(ffuSlotMain(['take'], b), 4, b.said.join(''));
  assert.match(b.said.join(''), /written to 0 min ago since, so kept for it/);
  assert.ok(fs.existsSync(f), 'the edit is where it was');
});

test('w8597 (fourth review): the lowest priority holder gives up its slot first, and a lower priority waiter never frees a higher one\'s', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'cccc3333', 'dddd4444', 'eeee5555'];
  const owners = { aaaa1111: ownP('active', 'urgent'), cccc3333: ownP('active', 'low'), dddd4444: own('active'), eeee5555: ownP('active', 'low') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'cccc3333', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  for (const id of ['slot1', 'slot2']) fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
  age(root, 'slot1', NOW - 5 * 60_000);
  age(root, 'slot2', NOW);
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (who: string, w: number) => Object.assign(at(root, who, w, { live, owners, max: 2 }), { procs: () => ['explorer.exe'], partialView: partial });
  const daemon = (w: number) => Object.assign(at(root, '', w, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when)), 4);
  assert.deepEqual(sweepSlots(daemon(when + 30_000)), ['slot2'], 'the low holder\'s, though the urgent one is unused longer');
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when + 60_000)), 0);
  age(root, 'slot2', when + 60_000);
  // a low waiter now: the urgent holder, unused far past the limit, keeps slot1
  assert.equal(ffuSlotMain(['take'], low('eeee5555', when + 90_000)), 4);
  assert.deepEqual(sweepSlots(daemon(when + 120_000)), []);
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
});
