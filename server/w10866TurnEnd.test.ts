// w10866: a worker's turn end and a start read the computers and the ledger's live state only as far as they need, and
// decide as with the whole reading. Counts, never times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import type { WorkLive } from '../shared/workState.ts';
import type { WorkItem } from '../shared/types.ts';

const AT = '2026-12-24T05:00:00.000Z';

test('w10866: the waits on a person a turn leaves are those the whole ledger gives; a turn that asks nobody reads no live state', async (t) => {
  const { store, agents, dispatcher, call } = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  putRequests(store, [1, 2, 3, 4].map((n) => ({ id: `w${n}`, title: `Job ${n}` })));
  const start = async (id: string, sandbox: string) => {
    const r = await call(dispatcher().info, 'start_agent', { sandbox: `pc/${sandbox}`, prompt: 'Do it', title: `${id}: Job`, work_id: id });
    assert.equal(r.isError, false, r.text);
    return /Started agent (\w+)/.exec(r.text)![1];
  };
  const worker = await start('w1', 'alpha');
  const other = await start('w2', 'beta');
  store.work.get('w3')!.sessionIds.push(worker);
  // w4 was this worker's and moved to the other.
  const w4 = store.work.get('w4')!;
  w4.sessionIds.push(worker, other);
  w4.movedOff = { [worker]: AT } as WorkItem['movedOff'];
  (agents.orchestrators as unknown as { now: () => Date }).now = () => new Date(AT);

  const inner = agents as unknown as { mayWaitOnPerson(worker: string, report: string): WorkItem[]; workLive(of?: readonly WorkItem[]): Map<string, WorkLive> };
  const narrow = inner.mayWaitOnPerson;
  const live = inner.workLive;
  let lives = 0;
  inner.workLive = function (of) {
    lives++;
    return live.call(this, of);
  };
  const ask = (report: string) => {
    lives = 0;
    const got = agents.personWaits({ worker, report });
    const asked = lives;
    inner.mayWaitOnPerson = () => [...store.work.values()];
    const whole = agents.personWaits({ worker, report });
    inner.mayWaitOnPerson = narrow;
    assert.deepEqual(got, whole, report);
    return { ids: got.map((x) => `${x.w.id} ${x.wait.kind}`), asked };
  };
  const s = store.sessions.get(worker)!;
  assert.deepEqual(ask('All built and merged.\n\nDONE: w1\nLearned: nothing new'), { ids: [], asked: 0 });
  assert.deepEqual(ask('w1: still open: blocked on CI on #12'), { ids: [], asked: 0 });
  assert.deepEqual(ask('w2: still open: waiting on Ben to OK the look'), { ids: [], asked: 0 }, 'another worker\'s request');
  assert.deepEqual(ask('w1: still open: waiting on Ben to OK the look'), { ids: ['w1 report'], asked: 1 });
  assert.deepEqual(ask('w3: still open: waiting on a person to press the button'), { ids: ['w3 report'], asked: 1 });
  assert.equal(ask('Should I merge it, or wait for your answer?').asked, 1, 'a report that ends asking is decided by the live state');
  s.waitingOn = { who: 'Ben', what: 'OK the look', at: AT, request: 'w3' };
  assert.deepEqual(ask('Stills are up.'), { ids: ['w3 declared'], asked: 1 });
  s.waitingOn = { who: 'Ben', what: 'OK the look', at: AT };
  assert.deepEqual(ask('Stills are up.'), { ids: ['w1 declared', 'w3 declared'], asked: 1 }, 'w4 moved off this worker');
});

test('w10866: the live state of some requests is theirs in the whole answer', async (t) => {
  const { store, agents } = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  putRequests(store, [
    { id: 'w1', status: 'queued', queuedFor: { at: AT } },
    { id: 'w2', status: 'queued', queuedFor: { at: AT }, priority: 'high' },
    { id: 'w3', status: 'queued', queuedFor: { at: AT }, pair: { legs: 2 } as never },
    { id: 'w4', status: 'blocked', blocked: { kind: 'request', ref: 'w1', at: AT, by: 'test' } as WorkItem['blocked'] },
  ]);
  const now = new Date();
  (agents.orchestrators as unknown as { now: () => Date }).now = () => now;
  const whole = agents.workLive();
  assert.equal(whole.size, 4);
  for (const w of store.work.values()) assert.deepEqual([...agents.workLive([w])], [[w.id, whole.get(w.id)]]);
});

test('w10866: a start\'s hold checks and its placement notes each read the computers once', async (t) => {
  const { store, agents, dispatcher, call } = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta', 'gamma'] });
  putRequests(store, [{ id: 'w1' }]);
  const by = new Map<string, number>();
  const inner = agents as unknown as Record<string, (...a: unknown[]) => unknown>;
  for (const name of ['pairHoldProblem', 'timedHoldProblem', 'legHoldProblem', 'placeNote', 'placedLog']) {
    const was = inner[name];
    inner[name] = function (...a: unknown[]) {
      const before = agents.placeCost.places.n;
      // Each asks for the computers whatever its own answer rests on, as it does with a hold standing.
      agents.places();
      const r = was.apply(this, a);
      by.set(name, (by.get(name) ?? 0) + agents.placeCost.places.n - before);
      return r;
    };
  }
  const r = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Do it', title: 'w1: Job', work_id: 'w1' });
  assert.equal(r.isError, false, r.text);
  assert.equal(by.size, 5);
  const sum = (...names: string[]) => names.reduce((n, x) => n + by.get(x)!, 0);
  assert.ok(sum('pairHoldProblem', 'timedHoldProblem', 'legHoldProblem') <= 1, JSON.stringify([...by]));
  assert.equal(sum('placeNote', 'placedLog'), 1, JSON.stringify([...by]));
});
