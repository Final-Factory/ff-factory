// w11648: when FFU work queued for other computers may go to one whose ffu slot stands empty (needsLetEmptySlot, roomForWork).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { liveCrashHoldList, needsLetEmptySlot, type ExclusionFacts } from './exclusionAudit.ts';
import { roomForWork, roomNow, type Computer } from './placement.ts';
import type { WorkItem } from '../shared/types.ts';

const pc = (id: string, over: Partial<Computer> = {}) => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 4, sandboxes: 1, maxSandboxes: 2, freeSandboxes: 1, agentSeats: 5, platform: 'darwin', cpuPct: 5, ffuSlotFree: true, ffuSlotsFree: 1, ...over }) as Computer;
const facts = (over: Partial<ExclusionFacts> = {}): ExclusionFacts => ({ crashHolds: liveCrashHoldList([]), prefs: {}, config: {}, computers: [pc('m3'), pc('lothdesktop'), pc('beast')], ...over });
const T = '2026-12-28T01:00:00.000Z';
const work = (over: Partial<WorkItem> = {}) =>
  ({ id: 'w1', repo: 'Final-Factory/ffu', title: 'Fix a hash', brief: 'The hash of a belt differs.', status: 'queued', priority: 'normal', needs: 'agent', sessionIds: [], log: [], createdAt: T, updatedAt: T, requestedBy: { userId: 'lothsahn', displayName: 'Lothsahn' }, queuedFor: { at: T, needs: ['lothdesktop'] }, ...over }) as WorkItem;
const lets = (over: Partial<WorkItem> = {}, f = facts()) => needsLetEmptySlot(work(over), 'm3', ['lothdesktop'], f);

test('w11648: work queued for LothDesktop may go to an empty m3, unless something ties it there', () => {
  assert.equal(lets(), true);
  assert.equal(lets({ brief: 'The hash of a belt differs. BEAST showed it first.' }), true, 'another computer named: it does not tie it to LothDesktop');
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
