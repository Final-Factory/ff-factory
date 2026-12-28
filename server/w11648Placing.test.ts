// w11648: the portal's own wiring of steadyFfu: placesWork(), the disk room and start_agent, on a linked computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FfuSlotsReport, MachineStats } from '../shared/types.ts';
import type { Computer } from './placement.ts';
import { OWNERS, putRequests, setupOnMachine, until } from './orchestratorsTestKit.ts';

const GB = 1024 ** 3;
const slots = (holder?: string): FfuSlotsReport => ({ at: new Date().toISOString(), max: 1, slots: [{ id: 'slot1', ...(holder ? { holder } : {}), free: !holder, stale: false }] });

async function small(t: Parameters<typeof setupOnMachine>[0], steady: boolean) {
  const e = await setupOnMachine(t, { people: OWNERS }, { sandboxes: ['alpha', 'beta'] });
  e.store.putMachine({ ...e.store.machines.get('pc')!, diskWarnGB: 10, diskCriticalGB: 10, ...(steady ? { steadyFfu: true } : {}) });
  const now = { freeGB: 26, memPressure: 'normal' as MachineStats['memPressure'], ffuSlots: slots() };
  const statsOf = e.machines.statsOf.bind(e.machines);
  e.machines.statsOf = (id) => {
    const base = statsOf(id);
    return base && id === 'pc' ? { ...base, memPressure: now.memPressure, ffuSlots: now.ffuSlots } : base;
  };
  const inside = e.machines as unknown as { disks: Map<string, { freeBytes: number }> };
  const row = () => {
    inside.disks.set('pc', { ...inside.disks.get('pc'), freeBytes: now.freeGB * GB });
    return (e.agents as unknown as { placesWork(): Computer[] }).placesWork().find((p) => p.id === 'pc')!;
  };
  let n = 0;
  e.machines.offersLight = () => true;
  e.machines.createLightFolder = (async () => e.store.machines.get('pc')!.sandboxes![n++]!) as unknown as typeof e.machines.createLightFolder;
  (e.agents as unknown as { ffuShared: () => Promise<unknown[]> }).ffuShared = async () => [];
  putRequests(e.store, [{ id: 'w1', status: 'queued', needs: 'agent', repo: 'Final-Factory/ffu' }]);
  const start = () => (row(), e.call(e.dispatcher().info, 'start_agent', { machine: 'pc', prompt: 'Fix the FFU bug', title: 'w1: ffu fix', work_id: 'w1' }));
  return { ...e, now, row, start };
}

test('w11648: 26 GB free with a line of 10 takes a new FFU build with steadyFfu, and none without it', async (t) => {
  const on = await small(t, true);
  assert.equal(on.row().cargoShort, undefined);
  assert.equal(on.row().ffuSlotFree, true);
  assert.equal(on.row().firstFfuBuild, true);
  assert.equal(on.row().emptyFfuSlot, true);
  on.now.freeGB = 12;
  assert.ok(on.row().cargoShort, 'too little for a build is refused still');
  assert.equal(on.row().firstFfuBuild, undefined);
  const off = await small(t, false);
  assert.ok(off.row().cargoShort);
  assert.equal(off.row().firstFfuBuild, undefined);
  off.now.freeGB = 200;
  assert.equal(off.row().ffuSlotFree, true);
  assert.equal(off.row().firstFfuBuild, undefined, 'never without the setting');
  assert.equal(off.row().emptyFfuSlot, undefined);
});

test('w11648: only the first build, and only with memory pressure read as normal', async (t) => {
  const e = await small(t, true);
  e.now.ffuSlots = slots('a-worker');
  assert.equal(e.row().firstFfuBuild, undefined, 'a build is under way there');
  assert.equal(e.row().emptyFfuSlot, undefined);
  e.now.ffuSlots = slots();
  e.now.memPressure = undefined;
  assert.equal(e.row().firstFfuBuild, undefined, 'unknown waives nothing');
  for (const p of ['warn', 'critical'] as const) {
    e.now.memPressure = p;
    assert.match(e.row().ffuSlotsFull ?? '', new RegExp(`memory pressure ${p}`));
    assert.equal(e.row().ffuSlotFree, undefined);
    assert.equal(e.row().firstFfuBuild, undefined);
  }
});

test('w11648: start_agent by name is refused under pressure, and starts once it eases', async (t) => {
  const e = await small(t, true);
  e.now.freeGB = 40; // over the usual 30, which holds under pressure
  e.now.memPressure = 'warn';
  const no = await e.start();
  assert.equal(no.isError, true, no.text);
  assert.match(no.text, /memory pressure warn/);
  assert.equal(e.store.work.get('w1')!.sessionIds?.length ?? 0, 0);
  e.now.memPressure = 'normal';
  const yes = await e.start();
  assert.equal(yes.isError, false, yes.text);
  await until('the build starts', () => (e.store.work.get('w1')!.sessionIds?.length ?? 0) === 1);
});

test('w11648: nobody in the slot line is woken under memory pressure; one that holds a slot goes on', async (t) => {
  const e = await small(t, true);
  e.row();
  assert.equal(e.agents.ffuSlotTurn('pc', 'a-worker').pressed, undefined);
  e.now.memPressure = 'warn';
  const turn = e.agents.ffuSlotTurn('pc', 'a-worker');
  assert.equal(turn.ready, false);
  assert.match(turn.pressed ?? '', /memory pressure warn/);
  e.now.ffuSlots = slots('a-worker');
  assert.equal(e.agents.ffuSlotTurn('pc', 'a-worker').pressed, undefined);
});

test('w11648: with pressure unknown the usual 30 GB floor holds, and a portal with other projects there waives no CPU', async (t) => {
  const e = await small(t, true);
  assert.equal(e.row().cargoShort, undefined);
  e.now.memPressure = undefined;
  assert.ok(e.row().cargoShort);
  e.now.memPressure = 'normal';
  assert.equal(e.row().firstFfuBuild, true);
  e.machines.othersCounted = () => 1;
  assert.equal(e.row().firstFfuBuild, undefined);
  assert.equal(e.row().emptyFfuSlot, true, 'its empty slot still comes first, within the CPU rule');
});
