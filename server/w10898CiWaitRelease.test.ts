import { NOW, at, own, settle, world, git, type Owners } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { FFU_SLOT_CI_WAIT_IDLE_MS, ffuSlotMain, readSlotState, slotCheckout, slotTarget, slotsReport, sweepSlots, takeSlot, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import { staleSlotsOf } from '../machine/ffuSlotAutoSweep.ts';
import { nudgeMessage } from './bashNudge.ts';
import { ownersOf } from './resumable.ts';
import type { WorkItem } from '../shared/types.ts';

/**
 * w10898: two m3 workers put `ffu-slot release` in one command with an `rm`; the command was refused, and both went to wait on
 * CI with their slots held and nobody in the slot line. The daemon frees such a slot by itself, never one with work or a build.
 */

const WHEN = NOW + FFU_SLOT_CI_WAIT_IDLE_MS + 60_000;
const waits = { aaaa1111: { ...own('blocked'), ciWait: true as const } } satisfies Owners;

/** aaaa1111 holds slot1, its work pushed, with a built target last touched at NOW. */
function held(t: { after: (fn: () => void) => void }) {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { live: ['aaaa1111'], owners: { aaaa1111: own('active') } }), { remote });
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  settle(root, 'slot1');
  return { root, remote };
}

/** The daemon's look, which no session asks for: a whole process list, nobody in line. */
const daemon = (root: string, o: Partial<FfuSlotDeps> & { owners?: Owners; when?: number } = {}) => {
  const { owners = waits, when = WHEN, ...over } = o;
  return Object.assign(at(root, '', when, { live: ['aaaa1111'], owners }), { procs: () => ['explorer.exe'] }, over);
};

/** The report names the slot for a sweep, and the sweep frees it: both or neither. */
function freed(root: string, o: Parameters<typeof daemon>[1] = {}): boolean {
  const named = staleSlotsOf(slotsReport(daemon(root, o))).map((s) => s.id);
  const done = sweepSlots(daemon(root, o));
  assert.deepEqual(named, done);
  return done.length > 0;
}

test('w10898: the refused combined command leaves the slot held and says so; the CI wait then frees it, and the worker gets it back', (t) => {
  const { root, remote } = held(t);
  assert.match(nudgeMessage('Bash', 'ffu-slot release; rm -rf $TMPDIR/$S'), /still held: run `ffu-slot release` now, as a command of its own/);
  assert.doesNotMatch(nudgeMessage('Bash', 'rm -rf $TMPDIR/$S'), /still held/);
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111', 'nothing of the command ran');
  assert.equal(freed(root), true);
  const s = readSlotState(root).slots[0];
  assert.deepEqual([s.holder, s.freedFrom, s.freedOnCi], [undefined, 'aaaa1111', true]);
  assert.ok(fs.existsSync(path.join(slotTarget(root, 'slot1'), 'debug')), 'its target stays warm');
  const back = at(root, 'aaaa1111', WHEN + 60_000, { live: ['aaaa1111'], owners: { aaaa1111: own('active') } });
  assert.equal(takeSlot(back, { remote }), 'slot1');
  assert.match(back.said.join(''), /freed while you were waiting on CI/);
  assert.equal(readSlotState(root).slots[0].freedOnCi, undefined);
});

test('w10898: uncommitted or unpushed work keeps the slot', (t) => {
  const { root } = held(t);
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'wip.rs'), '// wip\n');
  assert.equal(freed(root), false, 'uncommitted');
  git(['add', '.'], wt);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'wip'], wt);
  settle(root, 'slot1');
  assert.equal(freed(root), false, 'unpushed');
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
});

test('w10898: a build that runs, stands paused, wrote lately or cannot be ruled out keeps the slot', (t) => {
  const { root } = held(t);
  const rustc = `rustc --crate-name sim --out-dir ${slotTarget(root, 'slot1')}/debug/deps`;
  assert.equal(freed(root, { procs: () => [rustc] }), false, 'running');
  assert.equal(freed(root, { pausedBuild: (x) => x === 'aaaa1111' }), false, 'paused');
  assert.equal(freed(root, { pausedBuild: () => { throw new Error('EBUSY'); } }), false, 'paused or not: unread');
  assert.equal(freed(root, { procs: () => undefined }), false, 'no process list');
  assert.equal(freed(root, { partialView: () => 'low' }), false, 'a partial one');
  assert.equal(freed(root, { when: NOW + 60_000 }), false, 'written a minute ago');
  let looks = 0;
  assert.deepEqual(sweepSlots(daemon(root, { procs: () => (looks++ ? [rustc] : ['explorer.exe']) })), [], 'started since the first look');
  assert.equal(freed(root), true, 'and with none of these it goes');
});

test('w10898: an older portal sends no mark, and a mark older than the hold says nothing of it: the slot stays', (t) => {
  const { root } = held(t);
  assert.equal(freed(root, { owners: { aaaa1111: own('blocked') } }), false, 'no mark');
  const old = daemon(root);
  Object.assign(old.facts!, { ownersAt: new Date(NOW - 60_000).toISOString() });
  assert.deepEqual(sweepSlots(old), [], 'taken since');
  const cut = daemon(root);
  Object.assign(cut.facts!, { connected: false });
  assert.deepEqual(sweepSlots(cut), [], 'no link to the portal');
});

test('w10898: a freed slot its old holder builds in again goes to nobody else', (t) => {
  const { root } = held(t);
  assert.equal(freed(root), true);
  const rustc = `rustc --out-dir ${slotTarget(root, 'slot1')}/debug/deps`;
  const other = Object.assign(at(root, 'bbbb2222', WHEN + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { ...waits, bbbb2222: own('active') } }), { procs: () => [rustc] });
  assert.equal(ffuSlotMain(['take'], other), 4);
});

test('w10898: the portal marks a session only when its turn is over and all its open requests wait on its CI', () => {
  const gate = (kind: string, by = 'aaaa1111') => ({ kind, ref: 'Final-Factory/ffu#1', by, at: '2026-12-24T11:47:00Z' });
  const item = (id: string, o: object) => ({ id, sessionIds: ['aaaa1111'], links: [], status: 'blocked', ...o }) as unknown as WorkItem;
  const mark = (status: 'idle' | 'running' | 'stopped', ...items: WorkItem[]) => ownersOf([{ id: 'aaaa1111', status }], items).aaaa1111?.ciWait;
  const ci = item('w1', { blocked: gate('ci') });
  assert.equal(mark('idle', ci), true);
  assert.equal(mark('stopped', ci), true);
  assert.equal(mark('running', ci), undefined, 'mid-turn');
  assert.equal(mark('idle', ci, item('w2', { status: 'active' })), undefined, 'another request to work on');
  assert.equal(mark('idle', item('w1', { blocked: gate('request') })), undefined, 'no CI gate');
});
