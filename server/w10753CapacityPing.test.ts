import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkItem } from '../shared/types.ts';
import { agentsRoom, pingOrder, putRequests, setup, sleep, T0 } from './orchestratorsTestKit.ts';

type AdHook = {
  d: {
    autoAssess?: (w: WorkItem, trigger: string) => 'handled' | 'wake_model' | (() => Promise<'handled' | 'wake_model'>);
  };
};

test('w10753: live capacity ping drops a request that stops being queued during runAd and still pings for remaining queued work without crashing', async (t) => {
  const { store, agents, o, dispatcher, heard } = setup(t, { autoDispatch: 'live' });
  putRequests(store, [
    { id: 'w1', status: 'queued', priority: 'normal', createdAt: '2026-10-24T01:00:00.000Z', queuedFor: { at: T0 } },
    { id: 'w2', status: 'queued', priority: 'normal', createdAt: '2026-10-24T02:00:00.000Z', queuedFor: { at: T0 } },
    // w3 does not fit lothdesktop (needs another machine); it also stops being queued during runAd.
    { id: 'w3', status: 'queued', priority: 'low', createdAt: '2026-10-24T03:00:00.000Z', queuedFor: { at: T0, needs: ['biscuit'] } },
  ]);
  agentsRoom(agents, ['lothdesktop']);

  const rejections: unknown[] = [];
  const onReject = (err: unknown) => rejections.push(err);
  process.on('unhandledRejection', onReject);
  t.after(() => process.off('unhandledRejection', onReject));

  (o as unknown as AdHook).d.autoAssess = (w) => async () => {
    await Promise.resolve();
    if (w.id === 'w1') return 'wake_model';
    // While w2 is being assessed, w1 is started (no legs) and w3 is closed.
    if (w.id === 'w2') {
      store.work.get('w1')!.status = 'active';
      store.work.get('w3')!.status = 'done';
      return 'wake_model';
    }
    return 'wake_model';
  };

  t.mock.timers.enable({ apis: ['setTimeout'] });
  o.capacityMayHaveFreed('sandbox lothdesktop/slot1 released');
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  await sleep(30);

  assert.deepEqual(rejections, [], `unexpected unhandledRejection: ${rejections.map((e) => (e instanceof Error ? e.stack : String(e))).join('\n')}`);
  const pings = heard(dispatcher().info.id, '[ledger] Capacity may have freed');
  assert.equal(pings.length, 1, 'dispatcher should receive the capacity ping');
  const ping = pings[0].text;
  assert.deepEqual(pingOrder(ping), ['w2'], ping);
  assert.doesNotMatch(ping, /\bw1\b/, 'started request w1 should not appear in fitting or rest');
  assert.doesNotMatch(ping, /\bw3\b/, 'closed request w3 should not appear in rest');
});

test('w10753: live capacity ping skips sending when all fitting requests stop waiting for capacity during runAd', async (t) => {
  const { store, agents, o, dispatcher, heard } = setup(t, { autoDispatch: 'live' });
  putRequests(store, [
    { id: 'w1', status: 'queued', priority: 'normal', createdAt: '2026-10-24T01:00:00.000Z', queuedFor: { at: T0 } },
  ]);
  agentsRoom(agents, ['lothdesktop']);

  const rejections: unknown[] = [];
  const onReject = (err: unknown) => rejections.push(err);
  process.on('unhandledRejection', onReject);
  t.after(() => process.off('unhandledRejection', onReject));

  (o as unknown as AdHook).d.autoAssess = (w) => async () => {
    await Promise.resolve();
    store.work.get(w.id)!.status = 'blocked';
    return 'wake_model';
  };

  t.mock.timers.enable({ apis: ['setTimeout'] });
  o.capacityMayHaveFreed('sandbox lothdesktop/slot1 released');
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  await sleep(30);

  assert.deepEqual(rejections, []);
  const pings = heard(dispatcher().info.id, '[ledger] Capacity may have freed');
  assert.equal(pings.length, 0, 'no ping when nothing still waits for capacity');
});

test('w10753: an unexpected error inside the live capacity-ping block is caught and logged by name instead of becoming an unhandled rejection', async (t) => {
  const { store, agents, o } = setup(t, { autoDispatch: 'live' });
  putRequests(store, [
    { id: 'w1', status: 'queued', priority: 'normal', createdAt: '2026-10-24T01:00:00.000Z', queuedFor: { at: T0 } },
  ]);
  agentsRoom(agents, ['lothdesktop']);

  const rejections: unknown[] = [];
  const onReject = (err: unknown) => rejections.push(err);
  process.on('unhandledRejection', onReject);
  t.after(() => process.off('unhandledRejection', onReject));

  const warns: string[] = [];
  const origWarn = console.warn;
  console.warn = (...args: unknown[]) => warns.push(args.map(String).join(' '));
  t.after(() => { console.warn = origWarn; });

  (o as unknown as AdHook).d.autoAssess = () => 'wake_model';
  (o as unknown as { toDispatcher: (text: string) => void }).toDispatcher = () => {
    throw new Error('simulated ping send boom');
  };

  t.mock.timers.enable({ apis: ['setTimeout'] });
  o.capacityMayHaveFreed('sandbox lothdesktop/slot1 released');
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  await sleep(30);

  assert.deepEqual(rejections, [], 'error in live capacity-ping block must not become an unhandledRejection');
  assert.ok(warns.some((m) => m.includes('live capacity ping') && m.includes('simulated ping send boom')), `expected named warning, got: ${warns.join(' | ')}`);
});
