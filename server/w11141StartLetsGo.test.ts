// w11141: a start_agent's checks and the start itself held the main thread in one run (0.8 s of a 1.0 s block on
// 2026-12-25). Others go first between the two, and what they change there still counts. Counted, never timed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';

type Inside = Record<'placeNote' | 'startWorker' | 'awayProblem', (...a: unknown[]) => unknown>;

/** w1 and w2 can start; `between` runs in the loop's first turn after the checks of the first start. */
async function env(t: Parameters<typeof setupOnMachine>[0], between: (e: Awaited<ReturnType<typeof setupOnMachine>>, a: Inside) => void) {
  const e = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  putRequests(e.store, [{ id: 'w1' }, { id: 'w2' }]);
  const a = e.agents as unknown as Inside;
  const seen: string[] = [];
  const { placeNote, startWorker } = a;
  a.placeNote = function (this: unknown, ...x) {
    if (!seen.length) {
      seen.push('checked');
      setImmediate(() => {
        seen.push('others');
        between(e, a);
      });
    }
    return placeNote.apply(this, x);
  };
  a.startWorker = function (this: unknown, ...x) {
    seen.push('started');
    return startWorker.apply(this, x);
  };
  const start = (id: string, sandbox: string) => e.call(e.dispatcher().info, 'start_agent', { prompt: 'Do it', title: `${id}: Job`, work_id: id, sandbox: `pc/${sandbox}` });
  return { ...e, seen, start };
}

test('w11141: others go first between the checks of a start and the start', async (t) => {
  const e = await env(t, () => {});
  const r = await e.start('w1', 'alpha');
  assert.equal(r.isError, false, r.text);
  assert.deepEqual(e.seen, ['checked', 'others', 'started']);
});

test('w11141: a request closed in between starts nothing', async (t) => {
  const closed = await env(t, (e) => e.store.putWork({ ...e.store.work.get('w1')!, status: 'cancelled' }));
  const r = await closed.start('w1', 'alpha');
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /w1 was closed \(cancelled\) while this start_agent was under way/);
  assert.deepEqual(closed.seen, ['checked', 'others']);
});

test('w11141: a computer held in between takes no start', async (t) => {
  const held = await env(t, (_e, a) => void (a.awayProblem = () => 'pc is held: no new work goes there.'));
  const r = await held.start('w1', 'alpha');
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, /pc is held/);
  assert.deepEqual(held.seen, ['checked', 'others']);
});

test('w11141: two starts at once for one request start one worker, and for one sandbox put one there', async (t) => {
  const e = await env(t, () => {});
  const same = await Promise.all([e.start('w1', 'alpha'), e.start('w1', 'beta')]);
  assert.deepEqual(same.map((r) => r.isError).sort(), [false, true], same.map((r) => r.text).join('\n'));
  const f = await env(t, () => {});
  const both = await Promise.all([f.start('w1', 'alpha'), f.start('w2', 'alpha')]);
  assert.deepEqual(both.map((r) => r.isError).sort(), [false, true], both.map((r) => r.text).join('\n'));
  assert.equal(f.seen.filter((s) => s === 'started').length, 1);
});
