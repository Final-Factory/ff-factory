// w11141: a start_agent's checks and the start itself held the main thread in one run (0.8 s of a 1.0 s block on
// 2026-12-25). Others go first between the two, and what they change there still counts. Counted, never timed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MachineSandbox } from '../shared/types.ts';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';

type Inside = Record<'placeNote' | 'startWorker' | 'awayProblem' | 'ffuSlotProblem', (...a: unknown[]) => unknown>;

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

test('w11141: an ffu start asks for its build slot again, then lets others go once more before it starts', async (t) => {
  const FFU = { needs: 'agent' as const, repo: 'Final-Factory/ffu', title: 'FFU: conveyors' };
  /** `again` answers the second ask for a build slot; `after` runs in the loop's first turn after that ask. */
  const run = async (again: string | undefined, after: (a: Inside) => void = () => {}) => {
    const e = await env(t, () => {});
    putRequests(e.store, [{ id: 'w1', ...FFU }]);
    e.machines.offersLight = () => true;
    e.machines.createLightFolder = async (id) => {
      const m = e.store.machines.get(id)!;
      const made = { ...m.sandboxes![0]!, id: 'agent9', kind: 'light', sessionIds: [] } as MachineSandbox;
      e.store.putMachine({ ...m, sandboxes: [...m.sandboxes!, made] });
      return made;
    };
    const a = e.agents as unknown as Inside;
    let asks = 0;
    a.ffuSlotProblem = () => {
      e.seen.push('slot');
      if (++asks !== 2) return undefined;
      setImmediate(() => {
        e.seen.push('others');
        after(a);
      });
      return again;
    };
    const r = await e.call(e.dispatcher().info, 'start_agent', { prompt: 'Do it', title: 'w1: Job', work_id: 'w1', machine: 'pc' });
    return { seen: e.seen, r };
  };
  const ok = await run(undefined);
  assert.equal(ok.r.isError, false, ok.r.text);
  assert.deepEqual(ok.seen, ['slot', 'slot', 'others', 'started']);

  const full = await run('all its build slots are held');
  assert.equal(full.r.isError, true, full.r.text);
  assert.match(full.r.text, /all its build slots are held/);
  assert.ok(!full.seen.includes('started'));

  const held = await run(undefined, (a) => void (a.awayProblem = () => 'pc is held: no new work goes there.'));
  assert.match(held.r.text, /pc is held/);
  assert.ok(!held.seen.includes('started'));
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
