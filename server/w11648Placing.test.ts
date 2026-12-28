// w11648: the portal's own wiring of steadyFfu: placesWork(), the disk room and start_agent, on a linked computer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { until } from './orchestratorsTestKit.ts';
import { slots, small } from './w11648TestKit.ts';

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
