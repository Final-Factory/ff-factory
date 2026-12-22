import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkItem } from '../shared/types.ts';
import { assessWork, earlyDeferReason, type AutoDispatchAssessContext } from './autoDispatch.ts';

const baseWork = (over: Partial<WorkItem> = {}): WorkItem => ({
  id: 'w10096',
  title: 'FFU UI parity: HUD warnings',
  brief: 'Add active HUD warnings in FFU.',
  priority: 'normal',
  needs: 'agent',
  repo: 'Final-Factory/ffu',
  keys: ['ffu', 'ui', 'hud'],
  requestedBy: { userId: 'lothsahn', displayName: 'lothsahn' },
  requesters: [{ userId: 'lothsahn', displayName: 'lothsahn' }],
  humanAsked: true,
  status: 'queued',
  createdAt: '2026-12-22T06:00:00.000Z',
  updatedAt: '2026-12-22T06:00:00.000Z',
  sessionIds: [],
  overlaps: [],
  asks: 0,
  log: [],
  ...over,
});

const ctx = (over: Partial<AutoDispatchAssessContext> = {}): AutoDispatchAssessContext => ({
  blockingOverlapsCount: 0,
  allOverlapsCount: 5,
  crashPeersCount: 0,
  liveWorkersCount: 0,
  openRelatedLiveWorker: false,
  machineIds: ['lothdesktop', 'm5'],
  pinIds: [],
  allPinnedAway: false,
  fittingMachines: [{ id: 'm5' }],
  pickBest: (ids) => ({ id: ids[0]!, why: 'lowest load' }),
  unfitSummary: '',
  ...over,
});

test('w10073: capacity_freed does not defer already-queued work on non-blocking keyword overlaps', () => {
  const w = baseWork({ status: 'queued' });
  assert.equal(earlyDeferReason(w, 'capacity_freed', ctx({ allOverlapsCount: 5, blockingOverlapsCount: 0 })), undefined);
  assert.equal(assessWork(w, 'capacity_freed', ctx({ allOverlapsCount: 5, blockingOverlapsCount: 0 })).decision, 'start');
  // Blocking overlaps still defer even on capacity_freed
  assert.equal(earlyDeferReason(w, 'capacity_freed', ctx({ allOverlapsCount: 5, blockingOverlapsCount: 1 })), 'blocking_overlaps:1');
  // New filings and start_now still defer on non-blocking overlaps for initial triage
  assert.equal(earlyDeferReason(baseWork({ status: 'new' }), 'work_request', ctx({ allOverlapsCount: 5 })), 'overlaps:5');
  assert.equal(earlyDeferReason(w, 'start_now', ctx({ allOverlapsCount: 5 })), 'overlaps:5');
});
