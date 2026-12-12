// w9032: stale, misassigned and duplicate cards on the Dispatcher's Waiting view (lothsahn, 2026-12-12). Cause 2 here:
// update_work question_for was refused on w8829 while it was active and its Waiting on input came from unfiled hand-ups
// ("is active: question_for hands on a question it waits on (new, question or stalled)").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BEN, LOTH, firstTurn, setupOnMachine } from './orchestratorsTestKit.ts';

async function started(t: Parameters<typeof setupOnMachine>[0]) {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const { store, dispatcher, chat, call } = env;
  const ben = chat(BEN).info;
  await call(ben, 'request_work', { title: 'Story cinematics', brief: 'Make the cinematics.' });
  const s = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'w1: cinematics', work_id: 'w1' });
  assert.equal(s.isError, false, s.text);
  const id = /Started agent (\w+)/.exec(s.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  return { ...env, ben, id, info, w: () => store.work.get('w1')! };
}

test('w9032: question_for hands an active request\'s unfiled hand-ups to another person: its card and Waiting on input are theirs, and they may file them', async (t) => {
  const { store, machines, agents, chat, call, ben, info, w } = await started(t);
  await machines.hooks!.handlersFor(info, store.machines.get('pc')!).hand_up_requests!({ items: [{ title: 'Stage 2', brief: 'Do stage 2.' }] });
  w().status = 'active';
  const r = await call(ben, 'update_work', { id: 'w1', question_for: 'Lothsahn', note: 'Loth owns the cinematics' });
  assert.equal(r.isError, false, r.text);
  assert.match(r.text, /wait on Lothsahn now/);
  assert.equal(w().status, 'active', 'its status is left as it was');
  assert.equal(w().handedUp!.for!.userId, 'lothsahn');
  assert.ok(w().handedUp!.card, 'a card at once, not 12 h after the hand-up');
  const live = agents.workLive().get('w1')!;
  assert.deepEqual([live.state, live.waitsOn], ['waiting', ['Lothsahn']], live.why);
  // Lothsahn's orchestrator files it.
  const f = await call(chat(LOTH).info, 'file_follow_ups', { request: 'w1' });
  assert.equal(f.isError, false, f.text);
  assert.equal(w().handedUp!.filed.length, 1);
});

test('w9032: question_for hands on a running request\'s derived person-wait (its worker\'s report) without changing its status', async (t) => {
  const { agents, call, ben, info, w } = await started(t);
  const at = new Date().toISOString();
  Object.assign(info, { status: 'idle', lastResult: 'Two layouts are ready.\n\nw1: still open: waiting on Ben to pick a layout', lastResultAt: at, lastActivityAt: at });
  w().status = 'active';
  const before = agents.workLive().get('w1')!;
  assert.deepEqual([before.state, before.waitsOn], ['waiting', ['Ben']], before.why);
  const r = await call(ben, 'update_work', { id: 'w1', question_for: 'Lothsahn' });
  assert.equal(r.isError, false, r.text);
  assert.equal(w().status, 'active');
  assert.deepEqual(w().question?.for?.map((p) => p.userId), ['lothsahn']);
  const after = agents.workLive().get('w1')!;
  assert.deepEqual([after.state, after.waitsOn], ['waiting', ['Lothsahn']], after.why);
});

test('w9032: question_for is still refused on a running request that waits on nobody', async (t) => {
  const { call, ben, info, w } = await started(t);
  info.status = 'running';
  w().status = 'active';
  const r = await call(ben, 'update_work', { id: 'w1', question_for: 'Lothsahn', note: 'x' });
  assert.equal(r.isError, true);
  assert.match(r.text, /question_for hands on a question it waits on/);
});
