// w11141: one start_agent read every computer up to five times in one run of the loop (0.9 to 1.1 s portal blocks under
// startAgentHeld on 2026-12-24). Its checks share one reading, dropped at each write and wait. Counted, never timed.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MachineSandbox, WorkItem } from '../shared/types.ts';
import { putRequests, setupOnMachine } from './orchestratorsTestKit.ts';

const AT = '2026-12-24T09:00:00.000Z';
type Inside = Record<'placesNow' | 'ffuShared' | 'timedOrderProblem', (...a: unknown[]) => unknown>;

/** Starts w1 and says, in order, each reading of the computers and each write or wait of the start. */
async function start(t: Parameters<typeof setupOnMachine>[0], work: Partial<WorkItem>, args: Record<string, unknown>) {
  const { store, agents, machines, dispatcher, call } = await setupOnMachine(t, {}, { sandboxes: ['alpha'] });
  putRequests(store, [
    { id: 'w1', ...work },
    { id: 'w2', status: 'queued', queuedFor: { at: AT } },
    { id: 'w3', status: 'queued', queuedFor: { at: AT }, timedLeg: { for: 'w2', forSession: 'nobody', from: 'pc', small: ['elsewhere'] } },
  ]);
  const seen: string[] = [];
  const a = agents as unknown as Inside;
  const o = agents.orchestrators as unknown as Record<'pinByPerson' | 'markDiskCleanup', (...x: unknown[]) => unknown>;
  const note = (on: Record<string, (...x: unknown[]) => unknown>, name: string, as: string) => {
    const was = on[name]!;
    on[name] = function (this: unknown, ...x: unknown[]) {
      seen.push(as);
      return was.apply(this, x);
    };
  };
  machines.offersLight = () => true;
  machines.createLightFolder = async (id) => {
    seen.push('folder');
    const m = store.machines.get(id)!;
    const made = { ...m.sandboxes![0]!, id: 'agent9', kind: 'light', sessionIds: [] } as MachineSandbox;
    store.putMachine({ ...m, sandboxes: [...m.sandboxes!, made] });
    return made;
  };
  note(a, 'placesNow', 'read');
  note(a, 'ffuShared', 'ffu');
  note(o, 'pinByPerson', 'pin');
  note(o, 'markDiskCleanup', 'cleanup');
  const r = await call(dispatcher().info, 'start_agent', { prompt: 'Do it', title: 'w1: Job', work_id: 'w1', ...args });
  assert.equal(r.isError, false, r.text);
  return seen;
}

test('w11141: a start in a game sandbox reads the computers once for all its checks and its note', async (t) => {
  assert.deepEqual(await start(t, {}, { sandbox: 'pc/alpha' }), ['read']);
});

test('w11141: so does a timed one, which asks for them in every check', async (t) => {
  assert.deepEqual(await start(t, { title: 'Timed A/B of belts', brief: 'A timed A/B leg under an exclusive bench ticket.' }, { sandbox: 'pc/alpha' }), ['read']);
});

test('w11141: a pin or a clean-up mark saved by the start is followed by a new reading', async (t) => {
  assert.deepEqual(await start(t, {}, { sandbox: 'pc/alpha', pin_words: 'on pc, please' }), ['read', 'pin', 'read']);
  assert.deepEqual(await start(t, {}, { sandbox: 'pc/alpha', disk_cleanup: true }), ['read', 'cleanup', 'read']);
});

test('w11141: each wait of a start is followed by a new reading: the ffu check, the light folder', async (t) => {
  const r = await start(t, { needs: 'agent', repo: 'Final-Factory/ffu', title: 'FFU: conveyors' }, { machine: 'pc' });
  // The last is the build slot, asked again after others went first (w11141StartLetsGo).
  assert.deepEqual(r, ['read', 'ffu', 'read', 'folder', 'read', 'read']);
});
