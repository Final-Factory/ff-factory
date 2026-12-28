// w11648: when FFU work queued for other computers may go to one whose ffu slot stands empty (needsLetEmptySlot, roomForWork).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveCrashHoldList, needsLetEmptySlot, type ExclusionFacts } from './exclusionAudit.ts';
import { roomForWork, roomNow, type Computer } from './placement.ts';
import type { WorkItem } from '../shared/types.ts';

const pc = (id: string, over: Partial<Computer> = {}) => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 4, sandboxes: 1, maxSandboxes: 2, freeSandboxes: 1, agentSeats: 5, platform: 'darwin', cpuPct: 5, ffuSlotFree: true, ffuSlotsFree: 1, ...over }) as Computer;
const facts = (over: Partial<ExclusionFacts> = {}): ExclusionFacts => ({ crashHolds: liveCrashHoldList([]), prefs: {}, config: {}, computers: [pc('m3'), pc('lothdesktop', { platform: 'win32' }), pc('beast', { platform: 'win32' })], ...over });
const T = '2026-12-28T01:00:00.000Z';
const work = (over: Partial<WorkItem> = {}) =>
  ({ id: 'w1', repo: 'Final-Factory/ffu', title: 'Fix a hash', brief: 'The hash of a belt differs.', status: 'queued', priority: 'normal', needs: 'agent', sessionIds: [], log: [], createdAt: T, updatedAt: T, requestedBy: { userId: 'lothsahn', displayName: 'Lothsahn' }, queuedFor: { at: T, needs: ['lothdesktop'] }, ...over }) as WorkItem;
const lets = (over: Partial<WorkItem> = {}, f = facts()) => needsLetEmptySlot(work(over), 'm3', ['lothdesktop'], f);

test('w11648: work queued for LothDesktop may go to an empty m3, unless something ties it there', () => {
  assert.equal(lets(), true);
  assert.equal(lets({ brief: 'The hash of a belt differs. BEAST showed it first.' }), true, 'another computer named: it does not tie it to LothDesktop');
  assert.equal(lets({ brief: 'Two windows overlap in the inventory panel.' }), true, "a game's windows are no Windows");
  assert.equal(lets({ brief: 'The Mac shows a wrong hash.' }), true, 'm3 is a Mac');
  assert.equal(lets({ queuedFor: { at: T, needs: ['lothdesktop'], why: 'no room on lothdesktop now' } }), true, 'a note of who is full ties nothing');
  assert.equal(lets({}, facts({ prefs: { avoid: { m3: 'small' } } })), true, 'avoided for other work: its empty slot still comes first');
  assert.equal(lets({}, facts({ prefs: { hold: { m3: 'a repair' } } } as Partial<ExclusionFacts>)), false, 'held');
  const no: [string, Partial<WorkItem>][] = [
    ['a pin', { machinePin: { ids: ['lothdesktop'], why: 'the dispatcher: its GPU' } }],
    ['its brief names it', { brief: 'Run it on LothDesktop.' }],
    ['its constraints name it', { constraints: 'must run on LothDesktop' }],
    ['a note names it', { notes: [{ at: T, by: 'lothsahn', text: 'Keep this on LothDesktop.' }] }],
    ['a worker began it', { sessionIds: ['aaaa1111'] }],
    ['a game request', { needs: 'game' }],
    ['a pair', { pair: { legs: 2 } } as Partial<WorkItem>],
    ['timed', { timedLeg: { for: 'w2' } } as unknown as Partial<WorkItem>],
    ['no FFU work', { repo: 'Final-Factory/ff-factory' }],
    ['needs_only', { queuedFor: { at: T, needs: ['lothdesktop'], only: true } }],
    ['needs_only, kept by the open pull request limit', { queuedFor: undefined, openPrHeld: { queued: true, needs: ['lothdesktop'], only: true } }],
    ['moved to LothDesktop off m3', { handedBack: { at: T, from: 'm3/slot1', session: 'aaaa1111', why: 'more disk', note: '', how: 'move_to', to: 'lothdesktop' } }],
    ['Windows work', { brief: 'Windows only: the MSVC link error of ffu.dll.' }],
    ['not for a Mac', { brief: 'The link error. It cannot run on a Mac.' }],
    ['a queue note that says so', { queuedFor: { at: T, needs: ['lothdesktop'], why: 'needs Windows, no room on LothDesktop' } }],
    ['its brief keeps it off m3', { brief: 'Fix the hash. Do not run this on m3.' }],
    ['its words keep it off m3', { constraints: 'not on m3' }],
  ];
  for (const [what, over] of no) assert.equal(lets(over), false, what);
});

test('w11648: roomForWork offers the empty slot beside the needs, and only while it stands empty', () => {
  const room = (empty: boolean) => ({ ...roomNow([pc('m3', empty ? { emptyFfuSlot: true } : {}), pc('lothdesktop'), pc('beast')]), emptySlotLets: (id: string, w: WorkItem, needs: readonly string[]) => needsLetEmptySlot(w, id, needs, facts()) });
  assert.deepEqual(roomForWork(room(true), work(), ['lothdesktop']).ids, ['m3', 'lothdesktop']);
  assert.deepEqual(roomForWork(room(false), work(), ['lothdesktop']).ids, ['lothdesktop']);
  assert.deepEqual(roomForWork(room(true), work({ constraints: 'must run on LothDesktop' }), ['lothdesktop']).ids, ['lothdesktop']);
});

test('w11648: a queue note or brief ties work only where it says what the work needs, never by who is full', () => {
  const note = (why: string) => lets({ queuedFor: { at: T, needs: ['lothdesktop'], why } });
  const full = ['m3 has no free ffu slot now', 'No free slot on the Mac now, queue for lothdesktop', "the Mac's one slot is busy, lothdesktop next", 'm3 is full, both Windows PCs are full too', 'cannot start now: m3 (Mac) and lothdesktop are full', 'not on m3 while its slot is taken', 'only lothdesktop has room'];
  for (const why of full) assert.equal(note(why), true, why);
  const tied = ['needs Windows', 'needs windows', 'windows only', 'for windows', 'needs an x64 PC', 'needs x86-64 (AVX2)', 'needs a PC, not arm64', 'needs Visual Studio', 'needs an NVIDIA card', 'only lothdesktop has the save it needs', 'needs Windows, lothdesktop is full', 'it cannot run on the Mac', 'not on m3: its disk is too small'];
  tied.push('does not build on m3 yet', 'cannot run on M3', 'it must run on lothdesktop now', 'only lothdesktop has the save it needs right now');
  for (const why of tied) assert.equal(note(why), false, why);
  const plain = ['CI is red on ubuntu: clippy finds an unused import.', 'The hash differs between Windows and Mac. Make the sum order fixed.', 'The hash is not the same on the Mac.', 'The panel needs two windows side by side.'];
  for (const brief of plain) assert.equal(lets({ brief }), true, brief);
  const only = ['Fix the ffu.dll export.', 'The fault needs Linux to show.', 'It must run on a Windows PC.', 'This is Linux-only.', 'It does not matter; do not run it on a Mac.'];
  only.push('Run it on Windows.', 'Use a Windows PC.', 'Check it on a Windows computer.', 'Reproduce it on Windows first.', 'It has to run on Windows.', 'Windows is required.', 'A Windows machine is needed.', 'It does not compile on macOS.', 'It cannot be reproduced on a Mac.', 'Not supported on macOS.', "Don't run it on a Mac", 'It doesn’t run on a Mac', 'Use a PC for this', 'It cannot run on m3.');
  for (const brief of only) assert.equal(lets({ brief }), false, brief);
  assert.equal(lets({ title: 'Crash at start on Windows' }), false, 'a title that names another system');
});
