// w11636: on 2026-12-27 biscuit had noNewHeavyWork on for its low disk, and refused w100046, which was to empty two idle ffu
// slots there and build nothing: its words name ffu slots, and the dispatcher's marks were not read.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkItem } from '../shared/types.ts';
import { barredWorkOf, heavyBarredFor, isFfuCargoWork, unfitWhy } from '../shared/capacity.ts';
import { LOTH, OWNERS, agentsRoom, putRequests, setupOnMachine, until } from './orchestratorsTestKit.ts';

const AT = '2026-12-27T03:40:00Z';
const FFU = 'Final-Factory/ffu';
const WORDS = { title: 'Clean up the build output of idle FFU slots 1 and 2', brief: 'Repo Final-Factory/ffu. Delete the cargo targets of the two idle slots, the old stress test output and the screenshots.' };
const cleanup = (machine = 'pc') => ({ diskCleanup: { machine, by: 'Lothsahn', at: AT } });
const ffuMark = (build: boolean) => ({ ffuBuildMark: { build, at: AT, by: 'the dispatcher', note: 'said' } });
const row = (o: Partial<WorkItem> = {}) => ({ id: 'w5', needs: 'agent', notes: [], ...WORDS, ...o }) as unknown as WorkItem;
const bar = (w: WorkItem, text = '') => barredWorkOf({ noNewHeavyWork: 'low disk' }, w, text, 'pc')?.what;

test('w11636: a disk clean-up of the computer is not heavy there, whatever its words; one of another computer, or none, is', () => {
  for (const repo of [undefined, FFU]) {
    assert.equal(bar(row({ repo, ...cleanup() }), 'empty the ffu-slot targets'), undefined);
    assert.equal(isFfuCargoWork(row({ repo, ...cleanup() })), false);
    assert.match(bar(row({ repo })) ?? '', /FFU work/);
    assert.match(bar(row({ repo, ...cleanup('m5') })) ?? '', /FFU work/);
  }
  assert.equal(unfitWhy(row(cleanup('PC')), 'pc', { pc: { noNewHeavyWork: 'low disk', cargoShort: 'its drive is short' } }), undefined);
});

test('w11636: a clean-up that is marked as a build is still heavy', () => {
  const marks: Partial<WorkItem>[] = [{ needs: 'game' }, { needs: undefined }, ffuMark(true), { pair: { legs: 2 } as unknown as WorkItem['pair'] }, { timedMark: { timed: true, at: AT, by: 'x', note: '' } }, { windowMark: { window: true, at: AT, by: 'x', note: '' } }];
  for (const m of marks) assert.ok(bar(row({ ...cleanup(), ...m })), JSON.stringify(m));
});

test('w11636: ffu_build false lifts the FFU reading only: a load test or a timed render of it is heavy, and noBuildWork still goes by the repo', () => {
  const plain = { repo: FFU, title: 'Read the slot logs', brief: 'Say which slots are idle.' };
  assert.equal(bar(row({ ...plain, ...ffuMark(false) })), undefined);
  assert.match(bar(row(plain)) ?? '', /FFU work/);
  assert.match(bar(row({ ...plain, ...ffuMark(false), brief: 'Run a stress test on it.' })) ?? '', /stress/);
  assert.match(bar(row({ ...plain, ...ffuMark(false), brief: 'A frame-time A/B of the bot.' })) ?? '', /timed FFU work/);
  assert.equal(barredWorkOf({ noBuildWork: 'x' }, row({ ...plain, ...ffuMark(false) }), '', 'pc')?.key, 'noBuildWork');
});

for (const [where, opts] of [['the main portal', { portalOnly: true }], ["a project's portal", { project: 'final-factory' }]] as const) {
  const env = async (t: Parameters<typeof setupOnMachine>[0]) => {
    const repo = 'portalOnly' in opts ? undefined : FFU;
    const e = await setupOnMachine(t, { autoDispatch: 'live', people: OWNERS, ...opts }, { sandboxes: ['alpha', 'beta', 'gamma'] });
    agentsRoom(e.agents, ['pc']);
    const queued = { status: 'new', needs: 'agent', repo, ...WORDS } as const;
    putRequests(e.store, [
      { id: 'w1', ...queued, ...cleanup() },
      { id: 'w2', ...queued, brief: 'Repo Final-Factory/ffu. Say which slots are idle.', ...ffuMark(false) },
      { id: 'w3', ...queued },
      { id: 'w4', status: 'new', needs: 'agent', requestedBy: LOTH, requesters: [LOTH] },
      { id: 'w5', ...queued },
      { id: 'w6', ...queued, ...cleanup(), needs: 'game' },
    ]);
    let n = 0;
    e.machines.offersLight = () => true;
    e.machines.createLightFolder = (async () => e.store.machines.get('pc')!.sandboxes![n++]!) as unknown as typeof e.machines.createLightFolder;
    const disp = e.dispatcher().info;
    const on = await e.call(disp, 'machine_settings', { machine: 'pc', setting: 'noNewHeavyWork', value: 'on', why: 'low disk', work_id: 'w4' });
    assert.equal(on.isError, false, on.text);
    const inside = e.agents as unknown as { assessAndRunAutoDispatch(w: WorkItem, trigger: string): Promise<string> };
    return {
      ...e,
      start: (work_id: string, o: Record<string, unknown> = {}) => e.call(disp, 'start_agent', { machine: 'pc', prompt: 'Do it', title: 'leg', work_id, ...o }),
      auto: (id: string) => inside.assessAndRunAutoDispatch(e.store.work.get(id)!, 'capacity_freed'),
      workers: (id: string) => e.store.work.get(id)!.sessionIds?.length ?? 0,
    };
  };

  test(`w11636: ${where}: automatic placement starts the marked clean-up and the agent-only request, and no build`, async (t) => {
    const e = await env(t);
    for (const id of ['w3', 'w6']) {
      await e.auto(id);
      assert.equal(e.workers(id), 0, id);
    }
    for (const id of ['w1', 'w2']) {
      await e.auto(id);
      await until(`${id} starts`, () => e.workers(id) === 1);
    }
    assert.ok(heavyBarredFor([e.store.work.get('w1')!], 'pc'), 'its worker still gets no build slot there');
  });

  test(`w11636: ${where}: start_agent refuses a build that mentions clean-up, names the marks, and starts it once it is one`, async (t) => {
    const e = await env(t);
    for (const id of ['w3', 'w6']) {
      const r = await e.start(id);
      assert.equal(r.isError, true, id);
      assert.match(r.text, /pc takes no new heavy work .* a disk clean-up of this computer is marked disk_cleanup .* decide_work seat agent and ffu_build false/, id);
      assert.equal(e.workers(id), 0, id);
    }
    const marked = await e.start('w5', { disk_cleanup: true });
    assert.equal(marked.isError, false, marked.text);
    assert.equal(e.store.work.get('w5')!.diskCleanup?.machine, 'pc');
    const light = await e.start('w2');
    assert.equal(light.isError, false, light.text);
  });
}
