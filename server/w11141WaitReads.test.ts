// w11141: a turn's end asks whether its worker waits long, and which computers have room, only where the answer counts.
// Counts, never times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import { workerCompactionDue, workerCompactSettings } from './autoCompact.ts';
import { noTimedWaitOf } from '../shared/workState.ts';
import type { SessionInfo, WorkItem } from '../shared/types.ts';
import type { WorkLive } from '../shared/workState.ts';

const AT = '2026-12-24T05:00:00.000Z';

test('w11141: whether a worker waits is asked only from the context size where a wait compacts it', () => {
  const s = { ...workerCompactSettings({}, 'x'), beforeWaitTokens: 100_000, atTokens: 200_000 };
  let asked = 0;
  const waits = () => (asked++, 'it waits on Ben');
  const due = (contextTokens: number | undefined, over = s) => workerCompactionDue({ contextTokens, turns: 1 } as SessionInfo, over, waits)?.trigger;
  assert.equal(due(undefined), undefined);
  assert.equal(due(99_999), undefined);
  assert.equal(due(210_000, { ...s, beforeWaitTokens: 0 }), 'tokens');
  assert.equal(asked, 0);
  assert.equal(due(100_000), 'wait');
  assert.equal(due(210_000), 'wait', 'a wait comes before the size, as before');
  assert.equal(asked, 2);
});

test('w11141: the computers that take no timed work are asked for only by a line that waits for timed work', () => {
  let asked = 0;
  const noTimed = () => (asked++, { m5: 'no timed runs' });
  assert.equal(noTimedWaitOf('blocked on CI on ff-factory#1', noTimed), undefined);
  assert.equal(noTimedWaitOf('the timed runs are done on m5', noTimed), undefined);
  assert.equal(noTimedWaitOf('waiting for a sandbox on m5 for the clip', noTimed), undefined);
  assert.equal(asked, 0);
  assert.equal(noTimedWaitOf('waiting for a sandbox on m5 for the timed runs', noTimed), 'm5');
  assert.equal(asked, 1);
});

test("w11141: what a worker waits on is told without the computers' places, except for a pair run it is on", async (t) => {
  const { store, agents, dispatcher, call } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  putRequests(store, [
    { id: 'w1' },
    { id: 'w2', status: 'queued', queuedFor: { at: AT } },
    { id: 'w3', status: 'new' },
    { id: 'w4', status: 'queued', queuedFor: { at: AT }, pair: { legs: 2, avoid: ['pc'] } as never },
  ]);
  const r = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'w1: Job', work_id: 'w1' });
  assert.equal(r.isError, false, r.text);
  const worker = store.sessions.get(/Started agent (\w+)/.exec(r.text)![1])!;
  const inner = agents as unknown as { waitLive?: { live: Map<string, WorkLive> } };
  const read = () => {
    inner.waitLive = undefined;
    const before = agents.placeCost.places.n;
    const on = agents.waitOn(worker);
    return { on, n: agents.placeCost.places.n - before, live: inner.waitLive as { live: Map<string, WorkLive> } | undefined };
  };
  const w1 = store.work.get('w1')!;
  Object.assign(w1, { status: 'blocked', blocked: { kind: 'deploy', what: 'a portal deploy', at: AT, by: 'x' } } as unknown as Partial<WorkItem>);
  const states = (live: ReadonlyMap<string, WorkLive>, ids: readonly string[]) => ids.map((id) => [id, live.get(id)?.state]);

  const blocked = read();
  assert.match(blocked.on ?? '', /^it waits on w1: /);
  assert.equal(blocked.n, 0, 'no computer is asked');
  assert.deepEqual(states(blocked.live!.live, ['w1', 'w2', 'w3']), states(agents.workLive(), ['w1', 'w2', 'w3']));

  // A pair run no computers can take together is Stalled, not Queued: read from the computers when a worker is on it.
  store.work.get('w4')!.sessionIds = [worker.id];
  const whole = agents.workLive().get('w4')!;
  assert.equal(whole.state, 'stalled', 'its only computer is one to avoid');
  const pair = read();
  assert.ok(pair.n > 0, 'the computers are asked');
  assert.deepEqual(pair.live!.live.get('w4'), whole);
});
