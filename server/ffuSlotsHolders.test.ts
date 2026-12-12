import { NOW, git, world, target, plan, ffuItems, at, own, settle, age, ownP, freedWhileWaiting } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffuSlotMain, readSlotState, slotCheckout, slotTarget, takeSlot, sweepSlots, slotsReport, FFU_SLOT_CONTENDED_IDLE_MS, FREED_FRESH_MS, sessionPriority } from '../machine/ffuSlots.ts';
import { priorityRank } from '../shared/types.ts';

/**
 * w3764: ffu slots (w8597 part 2: second-slot, partial process views and freed checkouts). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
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

test('w8597 (fifth review): the old holder that edited its freed checkout gets it back on its next take, edit and all', (t) => {
  const { root, live, owners, when } = freedWhileWaiting(t);
  const f = path.join(slotCheckout(root, 'slot1'), 'edit.rs');
  fs.writeFileSync(f, '// written after the free\n');
  fs.utimesSync(f, (when + 40_000) / 1000, (when + 40_000) / 1000);
  const a = Object.assign(at(root, 'aaaa1111', when + 70_000, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take'], a), 0, a.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
  assert.ok(fs.existsSync(f), 'its edit is where it was');
});

test('w8597 (fifth review): a held checkout edited within the limit is kept, though git and its target say unused', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  settle(root, 'slot1');
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const f = path.join(slotCheckout(root, 'slot1'), 'wip.rs');
  fs.writeFileSync(f, '// being edited\n');
  fs.utimesSync(f, (when - 60_000) / 1000, (when - 60_000) / 1000);
  const partial = () => 'at low integrity the process list is partial (w8544)';
  assert.equal(ffuSlotMain(['take'], Object.assign(at(root, 'bbbb2222', when, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial })), 4);
  assert.deepEqual(sweepSlots(Object.assign(at(root, '', when + 30_000, { live, owners }), { procs: () => ['explorer.exe'] })), [], 'edited 90 s before the sweep');
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
  assert.ok(fs.existsSync(f));
});

test('w8597 (fifth review): an urgent and a low waiter free one normal holder\'s slot, not two (the low one takes no normal holder\'s)', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'cccc3333', 'dddd4444', 'eeee5555'];
  const owners = { aaaa1111: own('active'), cccc3333: own('active'), dddd4444: ownP('active', 'urgent'), eeee5555: ownP('active', 'low') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'cccc3333', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  for (const id of ['slot1', 'slot2']) {
    fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
    settle(root, id);
  }
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (who: string, w: number) => Object.assign(at(root, who, w, { live, owners, max: 2 }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], low('eeee5555', when)), 4);
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when + 5_000)), 4);
  const daemon = Object.assign(at(root, '', when + 30_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(sweepSlots(daemon).length, 1, 'one slot, for the urgent waiter');
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when + 60_000)), 0);
});

test('w8597 (fifth review): a slot freed for a worker with none is not another holder\'s second', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  settle(root, 'slot1');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), 'wip.rs'), 'wip'); // so its own slot cannot switch
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  age(root, 'slot2', when);
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (who: string, w: number) => Object.assign(at(root, who, w, { live, owners, max: 2 }), { procs: () => ['explorer.exe'], partialView: partial });
  // bbbb2222 asks for a second branch first, so it stands ahead of cccc3333 in line
  const b0 = Object.assign(at(root, 'bbbb2222', when - 10_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take', '--branch', 'other'], b0), 4, b0.said.join(''));
  assert.equal(ffuSlotMain(['take'], low('cccc3333', when)), 4);
  assert.deepEqual(sweepSlots(Object.assign(at(root, '', when + 30_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] })), ['slot1']);
  const b = Object.assign(at(root, 'bbbb2222', when + 40_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take', '--branch', 'other'], b), 4, b.said.join(''));
  const c = low('cccc3333', when + 50_000);
  assert.equal(ffuSlotMain(['take'], c), 0, c.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'cccc3333');
});

test('w8597 (seventh review): a take that sees every process pairs freed slots with askers too: a low worker takes no normal holder\'s slot beside an urgent waiter', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'cccc3333', 'dddd4444', 'eeee5555'];
  const owners = { aaaa1111: own('active'), cccc3333: own('active'), dddd4444: ownP('active', 'urgent'), eeee5555: ownP('active', 'low') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'cccc3333', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  for (const id of ['slot1', 'slot2']) {
    fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
    settle(root, id);
  }
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  assert.equal(ffuSlotMain(['take'], Object.assign(at(root, 'dddd4444', when, { live, owners, max: 2 }), { procs: () => ['explorer.exe'], partialView: partial })), 4);
  // eeee5555's take sees every process (the daemon's under the lease, or macOS)
  const e = Object.assign(at(root, 'eeee5555', when + 10_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take'], e), 4, e.said.join(''));
  assert.deepEqual(readSlotState(root).slots.map((s) => s.holder), ['aaaa1111', 'cccc3333'], 'both kept: the one slot the line may have is the urgent waiter\'s');
  const u = Object.assign(at(root, 'dddd4444', when + 20_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take'], u), 0, u.said.join(''));
});

test('w8597 (seventh review): a stalled request counts for its worker\'s priority', () => {
  const f = { connected: true, live: [], owners: { aaaa1111: { requests: [{ id: 'w1', status: 'stalled', priority: 'urgent' }] } } } as never;
  assert.equal(sessionPriority(f, 'aaaa1111'), priorityRank('urgent'));
});

test('w8597 (seventh review): the leftovers sweep keeps a slot freed while others waited as its old holder\'s until someone takes it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8597l-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot2', 8 * 24);
  target(root, 'slot3', 8 * 24);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot2', freedFrom: 'gone0002', freedContended: true }, { id: 'slot3', freedFrom: 'live0001', freedContended: true }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0001')] });
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot2/target', 'ffu-sandboxes/slot3/target/debug/incremental'], 'slot3 stays warm as live0001\'s; slot2\'s old holder is gone');
});
