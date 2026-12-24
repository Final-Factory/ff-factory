// w10898: on 2026-12-24 from 16:12:42 to 16:13:18Z the dispatcher started seven FFU workers on biscuit, which has 3 ffu build
// slots. A worker is "stopped" to the portal until its daemon reports its first turn, so each start read the ones before it as
// not there and the slots as still free.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FFU_PLACED_GRACE_MS } from '../shared/capacity.ts';
import { agentsRoom, firstTurn, putRequests, setupOnMachine } from './orchestratorsTestKit.ts';

test('w10898: a worker just started takes a build slot in the count before its daemon reports its turn', async (t) => {
  const { store, agents, dispatcher, call, machines } = await setupOnMachine(t);
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1', repo: 'Final-Factory/ffu' }]);
  const statsOf = machines.statsOf.bind(machines);
  const slots = [{ id: 'slot1', free: true, stale: false }];
  machines.statsOf = (id) => ({ ...statsOf(id)!, ffuSlots: { at: new Date().toISOString(), max: 1, slots } });
  machines.diskRoom = () => ({ freeBytes: 500 * 1024 ** 3, warnGB: 15 });
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Fix it', title: 'w1: ffu fix', work_id: 'w1' });
  assert.equal(started.isError, false, started.text);
  const id = /Started agent (\w+)/.exec(started.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  // The row itself: agentsRoom replaces what places() says of the room.
  const row = () => (agents as unknown as { placesWork(): { id: string; ffuPlaced?: number; ffuSlotFree?: true; ffuSlotsFull?: string }[] }).placesWork().find((p) => p.id === 'pc')!;
  const inner = machines as unknown as { starting: Map<string, unknown>; sessions: { hasQueued(id: string): boolean } };
  const placed = () => [row().ffuPlaced ?? 0, !!row().ffuSlotFree, !!row().ffuSlotsFull];
  const TAKEN = [1, false, true];
  const OPEN = [0, true, false];

  assert.deepEqual(placed(), OPEN, 'its turn ended: it is not about to take a slot (w10337)');
  Object.assign(info, { status: 'stopped', turns: 0 });
  assert.deepEqual(placed(), OPEN, 'nothing is on its way to it');

  inner.starting.set(id, { at: Date.now(), text: 'x', from: 'system', uuid: 'u', images: [], attachments: [] });
  assert.deepEqual(placed(), TAKEN, 'sent, not yet reported');
  inner.starting.set(id, { at: Date.now() - 3 * 60_000, text: 'x', from: 'system', uuid: 'u', images: [], attachments: [] });
  assert.deepEqual(placed(), OPEN, 'a daemon that never reported it frees the slot after 2 minutes');
  inner.starting.delete(id);

  inner.sessions.hasQueued = (s) => s === id;
  assert.deepEqual(placed(), TAKEN, 'a new worker whose first message is held');
  Object.assign(info, { turns: 3 });
  assert.deepEqual(placed(), OPEN, 'a message held for one that ran before says nothing of a build');
  Object.assign(info, { turns: 0, createdAt: new Date(Date.now() - FFU_PLACED_GRACE_MS - 60_000).toISOString() });
  assert.deepEqual(placed(), OPEN, 'started over 30 minutes ago');
});
