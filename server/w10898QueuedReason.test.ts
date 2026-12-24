// w10898: a queued FFU request says in plain words what it waits for: a build slot, disk space or memory.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ffuMissingText, type RoomFit } from '../shared/capacity.ts';
import { workLive, type WorkLiveFacts } from '../shared/workState.ts';
import type { WorkItem } from '../shared/types.ts';
import { roomNow, type Computer } from './placement.ts';

const NOW = Date.parse('2026-12-24T14:00:00Z');
const HELD = 'all 3 of its ffu build slots are held (up to 3), so a new FFU worker there waits for one (w7548)';
const LOW = 'its sandbox drive has 20.0 GB free, under the 30 GB a new FFU (cargo) worker needs';
const ffu = { repo: 'Final-Factory/ffu', needs: 'agent', title: 'Fix the belt', brief: 'Do it.' } as const;
const fit: Record<string, RoomFit> = { m3: { ffuSlotsFull: HELD }, biscuit: { ffuSlotsFull: HELD }, beast: { cargoShort: LOW }, lothdesktop: { memShort: 'RAM 96% used' }, m5: { ffuSlotFree: true } };

test('it names what is missing by computer, and only for FFU work', () => {
  assert.equal(ffuMissingText(ffu, fit), ' (it needs a free build slot on biscuit or m3, or disk space on beast, or memory on lothdesktop)');
  assert.equal(ffuMissingText({ ...ffu, repo: 'Final-Factory/ff-factory' }, fit), '');
  assert.equal(ffuMissingText(ffu, fit, ['m3']), ' (it needs a free build slot on m3)');
  assert.equal(ffuMissingText(ffu, fit, undefined, ['beast', 'lothdesktop']), ' (it needs a free build slot on biscuit or m3)');
  assert.equal(ffuMissingText(ffu, { x: { ...fit.m3, noBuildWork: 'reads only' }, m5: fit.m5 }), '');
  assert.equal(ffuMissingText(ffu, { m3: { ffuSlotsFull: 'all 2 of its ffu build slots are held (cannot make slot 3 with 35.0 GB free, under 40 GB)' } }), ' (it needs disk space on m3)');
  assert.equal(ffuMissingText(ffu, undefined), '', 'an older caller gives no facts');
});

test('the Queued line leads with it', () => {
  const w = { id: 'w1', ...ffu, priority: 'normal', status: 'queued', keys: [], requestedBy: { login: 'x', displayName: 'X' }, requesters: [], sessionIds: [], overlaps: [], asks: 0, log: [], createdAt: '2026-12-24T13:00:00Z', updatedAt: '2026-12-24T13:00:00Z', queuedFor: { at: '2026-12-24T13:00:00Z' } } as unknown as WorkItem;
  const facts = { session: () => undefined, items: [w], now: NOW, room: [], agentRoom: ['m3'], heldRoom: [], roomFit: { m3: { ffuSlotsFull: HELD, ffuSlotFree: false } } } as unknown as WorkLiveFacts;
  assert.match(workLive(w, facts)!.why, /^queued for capacity \(it needs a free build slot on m3\): no computer/);
});

test('a computer without room for memory alone says so; one that is also full or offline does not', () => {
  const c = (id: string, extra: Partial<Computer>) => ({ id, online: true, midTurn: 0, maxAgents: 4, live: 0, freeSandboxes: 1, maxSandboxes: 4, memUsedBytes: 97, memTotalBytes: 100, ...extra }) as unknown as Computer;
  const r = roomNow([c('low', {}), c('full', { midTurn: 4 }), c('off', { online: false })]);
  assert.equal(r.fit!.low?.memShort, 'RAM 97% used');
  assert.equal(r.fit!.full, undefined);
  assert.equal(r.fit!.off, undefined);
  assert.deepEqual(r.agent, []);
});
