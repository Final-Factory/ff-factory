import { NOW, git, world, target, plan, ffuItems, at, own, settle, age, ownP, freedWhileWaiting } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffuSlotMain, readSlotState, slotCheckout, slotFree, slotTarget, takeSlot, sweepSlots, FFU_SLOT_CONTENDED_IDLE_MS, sessionPriority } from '../machine/ffuSlots.ts';
import { priorityRank } from '../shared/types.ts';

/**
 * w3764: ffu slots (w8597 part 3: edits in freed checkouts, urgent and low waiters, seventh-review pairing). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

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

test('w11563: a slot freed from a worker of another portal while others waited stays its own as a running holder\'s does', (t) => {
  const { root, owners, when } = freedWhileWaiting(t);
  const judge = (known: string[]) => {
    const d = Object.assign(at(root, 'bbbb2222', when + 20 * 60_000, { live: ['bbbb2222'], owners }), { procs: () => ['explorer.exe'], partialView: () => 'partial' });
    Object.assign(d.facts!, { known });
    return slotFree(d, readSlotState(root).slots.find((s) => s.id === 'slot1')!);
  };
  assert.equal(judge(['aaaa1111', 'bbbb2222']).free, true, 'the control: a known holder that no longer runs');
  assert.match(judge(['bbbb2222']).why, /so kept for it/);
});
