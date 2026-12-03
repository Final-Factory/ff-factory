import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BlockerWatch } from './blockerWatch.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

/**
 * w7861: the blocker watch's "may wait forever" flag (w2457, flagDeadWaits) on a request Blocked on another whose worker
 * stopped 32 minutes ago: never while that worker has a live background task (the ledger's Working, "f31fffee between
 * turns: Wait for an ffu slot in the background", w7838 for w7814 on 2026-12-03), still when it has nothing to wake it.
 */

const T0 = Date.parse('2026-12-03T10:00:00Z');

function setup(worker: Partial<SessionInfo>) {
  const iso = (ms: number) => new Date(ms).toISOString();
  const by = { userId: 'lothsahn', displayName: 'Lothsahn' };
  const item = (id: string, more: Partial<WorkItem>): WorkItem =>
    ({ id, title: id, brief: '', priority: 'normal', keys: [], requestedBy: by, requesters: [], humanAsked: true, status: 'active', createdAt: iso(T0), updatedAt: iso(T0), sessionIds: [], overlaps: [], asks: 0, log: [], ...more }) as WorkItem;
  const leg = item('w7838', { sessionIds: ['f31fffee'] });
  const waiter = item('w7814', { status: 'blocked', blocked: { kind: 'request', ref: 'w7838', on: 'report', what: "w7838's worker reporting", at: iso(T0), by: 'worker aaaa1111' } });
  const session = { id: 'f31fffee', kind: 'worker', status: 'idle', lastActivityAt: iso(T0), ...worker } as SessionInfo;
  const store = { work: new Map([[leg.id, leg], [waiter.id, waiter]]), sessions: new Map([[session.id, session]]) };
  const flagged: [string, string][] = [];
  const watch = new BlockerWatch({
    store,
    orchestrators: { flagDeadWait: (id: string, text: string) => flagged.push([id, text]) },
    now: () => T0 + 32 * 60_000,
  } as unknown as ConstructorParameters<typeof BlockerWatch>[0]);
  return { watch, flagged, session };
}

test('w7861: a stopped worker with a live background task (an ffu slot wait) is not flagged as a dead wait', () => {
  const { watch, flagged } = setup({ backgroundTasks: 1, backgroundJobs: [{ type: 'local_bash', description: 'Wait for an ffu slot in the background' }] });
  assert.deepEqual(watch.flagDeadWaits(), []);
  assert.deepEqual(flagged, []);
});

test('w7861: the SDK count alone (no job description) counts as a live background task too', () => {
  const { watch } = setup({ backgroundTasks: 1 });
  assert.deepEqual(watch.flagDeadWaits(), []);
});

test('w7861: a stopped worker with no background task, no check-in and no message on its way is still flagged, once', () => {
  const { watch, flagged } = setup({});
  const out = watch.flagDeadWaits();
  assert.equal(out.length, 1);
  assert.equal(out[0][0], 'w7814');
  assert.match(out[0][1], /^flagged: w7838, which it waits on, has nothing to wake it: its worker f31fffee stopped 32 min ago with no wait of its own, no check-in and no message on its way/);
  assert.equal(flagged.length, 1);
  assert.deepEqual(watch.flagDeadWaits(), [], 'once per stop');
});

test('w7861: a stale background-task mark on a worker whose process has stopped does not hide a dead wait', () => {
  const { watch } = setup({ status: 'stopped', backgroundTasks: 1 });
  assert.equal(watch.flagDeadWaits().length, 1);
});
