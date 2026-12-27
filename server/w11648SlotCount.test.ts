// w11648: a slot given back is reported at once, and a lowered count is reached while ffuSlotSweep is on warn.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { deps, git, world } from './ffuSlotsTestKit.ts';
import { ffuSlotMain, readSlotState, releaseSlot, slotCheckout, slotDir, takeSlot, writeFfuSlotCount, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { FfuSlotAutoSweep, RETIRE_AGAIN_MS, slotGivenBack } from '../machine/ffuSlotAutoSweep.ts';
import type { FfuSlotsReport } from '../shared/types.ts';

const LIVE = ['a', 'b', 'c'];
const as = (root: string, s: string, max: number) => deps(root, s, { live: LIVE, max });
const ids = (root: string) => readSlotState(root).slots.map((s) => s.id);
/** The daemon's `ffu-slot sweep --over-count` at a count of 1. */
function overCount(root: string, extra: Partial<FfuSlotDeps> = {}) {
  const d = Object.assign(as(root, '', 1), { procs: () => [] }, extra);
  assert.equal(ffuSlotMain(['sweep', '--over-count'], d), 0, d.said.join(''));
  return d;
}
/** Slots 1 to 3 taken; b and c gave slot2 and slot3 back. */
function three(t: Parameters<typeof world>[0]) {
  const { root, remote } = world(t);
  assert.deepEqual(LIVE.map((s) => takeSlot(as(root, s, 3), { remote })), ['slot1', 'slot2', 'slot3']);
  releaseSlot(as(root, 'b', 3), {});
  releaseSlot(as(root, 'c', 3), {});
  return root;
}

test('w11648: sweep --over-count removes the released slots above a set count, and frees and rescues nothing', (t) => {
  const root = three(t);
  overCount(root);
  assert.deepEqual(ids(root), ['slot1', 'slot2', 'slot3'], 'no count was set for this computer: none goes');
  writeFfuSlotCount(root, 4);
  overCount(root);
  assert.deepEqual(ids(root), ['slot1', 'slot2', 'slot3'], 'the default, which the portal sends to every computer, is nobody\'s choice');
  writeFfuSlotCount(root, 1);
  // slot1's holder is gone, which a full sweep would free
  overCount(root, { partialView: () => 'part of the processes' });
  assert.deepEqual(ids(root), ['slot1', 'slot2', 'slot3'], 'not on a partial view');
  const d = as(root, '', 1);
  d.facts!.live = [];
  overCount(root, { facts: d.facts });
  assert.deepEqual(readSlotState(root).slots.map((s) => [s.id, s.holder]), [['slot1', 'a']]);
  assert.ok(!fs.existsSync(slotDir(root, 'slot2')) && !fs.existsSync(slotDir(root, 'slot3')));
});

test('w11648: one with work saved nowhere else stays, a change or a commit, and one a program runs in', (t) => {
  const root = three(t);
  writeFfuSlotCount(root, 1);
  fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), 'new.rs'), '// not saved\n');
  const three3 = slotCheckout(root, 'slot3');
  git(['checkout', '-q', '-b', 'mine'], three3);
  fs.writeFileSync(path.join(three3, 'c.rs'), '// committed, not pushed\n');
  git(['add', '.'], three3);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'mine'], three3);
  const d = overCount(root);
  assert.deepEqual(ids(root), ['slot1', 'slot2', 'slot3']);
  assert.match(d.said.join(''), /not retired yet slot2: it holds work that is saved nowhere else/);
  assert.match(d.said.join(''), /not retired yet slot3: it holds work that is saved nowhere else/);
  assert.equal(readSlotState(root).rescues, undefined, 'no rescue is made');
  fs.rmSync(path.join(slotCheckout(root, 'slot2'), 'new.rs'));
  overCount(root, { procs: () => [`cargo build --manifest-path ${path.join(slotCheckout(root, 'slot2'), 'Cargo.toml')}`] });
  assert.ok(ids(root).includes('slot2'), 'a build runs there');
  overCount(root);
  assert.deepEqual(ids(root), ['slot1', 'slot3']);
});

const report = (...slots: [string, string?][]): FfuSlotsReport => ({ at: new Date().toISOString(), max: 1, slots: slots.map(([id, holder]) => ({ id, ...(holder ? { holder } : {}), free: !holder, stale: false, ...(id === 'slot2' ? { over: true as const } : {}) })) });

test('w11648: on warn the daemon runs only the over-count sweep, and on off none', async () => {
  const ran: string[] = [];
  const logs: string[] = [];
  const rig = (mode: 'off' | 'warn' | 'on') =>
    new FfuSlotAutoSweep({
      mode: () => mode,
      sweep: async () => (ran.push('sweep'), { ok: true, out: '' }),
      retire: async () => (ran.push('retire'), { ok: true, out: "ffu-slot: retired slot2: above this computer's count of 1\n" }),
      log: (s) => void logs.push(s),
    });
  assert.deepEqual(await rig('warn').onReport(report(['slot1', 'a'], ['slot2'])), ['slot2']);
  assert.deepEqual(await rig('warn').onReport(report(['slot1', 'a'], ['slot2', 'b'])), [], 'a held one stays its holder\'s');
  await rig('off').onReport(report(['slot1', 'a'], ['slot2']));
  assert.deepEqual(ran, ['retire']);
  assert.match(logs.join('\n'), /auto sweep: retired slot2/);
});

test('w11648: a slot given back since the report is seen; one that changed hands or never was held is not', () => {
  const r = report(['slot1', 'a'], ['slot2']);
  assert.equal(slotGivenBack(r, [{ id: 'slot1' }, { id: 'slot2' }]), true);
  assert.equal(slotGivenBack(r, [{ id: 'slot1', holder: 'b' }, { id: 'slot2' }]), false);
  assert.equal(slotGivenBack(r, [{ id: 'slot1', holder: 'a' }]), false);
  assert.equal(slotGivenBack(undefined, [{ id: 'slot1' }]), false);
});

test('w11648: a slot that cannot go on warn is tried again after 30 minutes, or at once when the count or the slots change', async () => {
  let now = 0;
  let ran = 0;
  const s = new FfuSlotAutoSweep({ mode: () => 'warn', sweep: async () => ({ ok: true, out: '' }), retire: async () => (ran++, { ok: true, out: 'ffu-slot: not retired yet slot2: x\n' }), log: () => undefined, now: () => now });
  await s.onReport(report(['slot1', 'a'], ['slot2']));
  now = RETIRE_AGAIN_MS - 1;
  await s.onReport(report(['slot1', 'a'], ['slot2']));
  assert.equal(ran, 1);
  await s.onReport({ ...report(['slot1', 'a'], ['slot2']), max: 2 });
  assert.equal(ran, 2);
  now = 2 * RETIRE_AGAIN_MS;
  await s.onReport({ ...report(['slot1', 'a'], ['slot2']), max: 2 });
  assert.equal(ran, 3);
});
