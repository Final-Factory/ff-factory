// w10983: list_machines reads the places and each computer's claims once for the whole list. Counts, never times.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import { startTestMachine } from './testMachine.ts';
import type { PlaceAgain } from './placeAgain.ts';

type Inside = { placesWork(): unknown; placeAgain: PlaceAgain; placementRead<T>(fn: () => T): T };

test('w10983: list_machines works the places out once and each computer\'s claims once, and says the same', async (t) => {
  const env = await setupOnMachine(t, {}, { sandboxes: ['alpha', 'beta'] });
  const beast = await startTestMachine(env.machines, { id: 'beast', sandboxes: ['slot1', 'slot2'] });
  t.after(() => beast.stop());
  putRequests(env.store, [{ id: 'w1', status: 'queued', queuedFor: { at: '2026-12-24T05:00:00.000Z' }, priority: 'high' }]);
  const a = env.agents as unknown as Inside;
  const real = a.placesWork.bind(env.agents);
  let reads = 0;
  a.placesWork = () => (reads++, real());
  const list = async () => {
    reads = 0;
    const claims = a.placeAgain.claimsMade;
    const text = (await env.call(env.dispatcher().info, 'list_machines', {})).text;
    return { text: text.replace(/\d+(\.\d+)? ?(ms|s|min) ago/g, 'ago'), reads, claims: a.placeAgain.claimsMade - claims };
  };
  const once = await list();
  const memo = a.placementRead;
  a.placementRead = (fn) => fn();
  const afresh = await list();
  a.placementRead = memo;
  assert.equal(once.text, afresh.text);
  assert.match(once.text, /machine pc[\s\S]*machine beast|machine beast[\s\S]*machine pc/);
  assert.ok(once.reads === 1 && once.claims <= 2, `${once.reads} places, ${once.claims} claims`);
  assert.ok(afresh.reads > once.reads && afresh.claims > once.claims, `without it ${afresh.reads} places, ${afresh.claims} claims`);
});
