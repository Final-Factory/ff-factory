// w10866: what starting a worker and a queue change read of the ledger and the sessions. Counts and order, never times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import type { FfuClash } from './ffuOverlap.ts';
import type { Orchestrators } from './orchestrators.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';

type Inside = { tellFfuShared(w: WorkItem, clashes: readonly FfuClash[]): void; orchestrators: Orchestrators };
const turn = () => new Promise<void>((done) => setImmediate(done));

test('w10866: requests that share ffu files are told one per loop turn after the start, each read again', async (t) => {
  const { store, agents } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  putRequests(store, [{ id: 'w1' }, { id: 'w2' }, { id: 'w3' }, { id: 'w4' }]);
  const a = agents as unknown as Inside;
  const { orchestrators } = a;
  const told: string[] = [];
  const real = orchestrators.tellPrConflict.bind(orchestrators);
  orchestrators.tellPrConflict = (id, x) => {
    const did = real(id, x);
    told.push(`${id} ${did}`);
    return did;
  };
  a.tellFfuShared(store.work.get('w1')!, [{ id: 'w2', files: ['a.rs'] }, { files: ['b.rs'] }, { id: 'w3', files: ['a.rs'] }, { id: 'w4', files: ['a.rs'] }]);
  assert.deepEqual(told, [], 'none inside the start');
  assert.ok(store.work.get('w1')!.log.some((l) => l.includes('started anyway')));
  store.putWork({ ...store.work.get('w3')!, status: 'done' });
  await turn();
  assert.deepEqual(told, ['w2 true']);
  for (let i = 0; i < 4; i++) await turn();
  assert.deepEqual(told, ['w2 true', 'w3 false', 'w4 true'], 'w3 closed meanwhile: not told');
});

test('w10866: a queue change looks at the sessions that can wait, not at every worker that ever ran', async (t) => {
  const { store, sessions, agents } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  const at = new Date().toISOString();
  const old = (id: string): SessionInfo => ({
    id, kind: 'worker', title: id, status: 'stopped', permissionMode: 'default', createdAt: at, lastActivityAt: at, turns: 3, costUsd: 0, pendingPermissions: [],
    placeReleased: { at, sandbox: 'alpha', why: 'far', branch: 'x' },
  });
  for (const id of ['old1', 'old2']) store.putSession(old(id));
  assert.equal(store.activeSessions.has('old1'), false);
  let looked = 0;
  const seen = store.sessions.get('old2')!;
  Object.defineProperty(seen, 'wakeAt', { configurable: true, enumerable: true, get: () => (looked++, undefined) });
  let held = [{ id: 'old1', why: 'all slots busy' }];
  Object.defineProperty(sessions, 'queued', { value: () => held });
  agents.syncWaiting();
  assert.equal(store.sessions.get('old1')!.queuedSend, 'all slots busy', 'a dormant worker that waits now is marked');
  assert.equal(store.activeSessions.has('old1'), true);
  held = [];
  agents.syncWaiting();
  assert.equal(store.sessions.get('old1')!.queuedSend, undefined, 'and cleared');
  assert.equal(looked, 0);
});
