import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { CleanupItem, CleanupRun } from '../server/cleanup.ts';
import type { FfuFloorStep } from '../server/ffuFloor.ts';
import { FfuFloorRetry, type FfuFloorRetryDeps } from './ffuFloorRetry.ts';

const GB = 1024 ** 3;
const MIN = 60_000;

/** m3 between its passes of 18:07Z and 18:17Z: 14.8 GB free, slot3 (8.1 GB) and slot2 (11.9 GB) each plannable once settled. */
function world(over: Partial<FfuFloorRetryDeps> = {}, mode: FfuFloorStep['mode'] = 'on') {
  const w = { now: Date.parse('2026-12-23T18:07:00Z'), free: 14.8, plans: 0, removed: [] as string[], log: [] as string[], entries: [] as Record<string, unknown>[] };
  const slots = [{ path: '/ffw/ffu-sandboxes/slot3/target', gb: 8.1, from: Date.parse('2026-12-23T18:08:30Z') }, { path: '/ffw/ffu-sandboxes/slot2/target', gb: 11.9, from: Date.parse('2026-12-23T18:10:30Z') }];
  const step: FfuFloorStep = {
    mode,
    floorBytes: 30 * GB,
    free: async () => w.free * GB,
    plan: async () => (w.plans++, slots.filter((s) => w.now >= s.from && !w.removed.includes(s.path)).map((s) => ({ path: s.path, rule: 'ffu-slot-target', why: 'released' }) as CleanupItem)),
    size: async (it) => slots.find((s) => s.path === it.path)!.gb * GB,
    report: (x) => void w.log.push(x),
  };
  const retry = new FfuFloorRetry({
    step: () => step,
    staleMode: () => 'on',
    waits: () => false,
    holdFloorBytes: () => undefined,
    fence: (items) => items,
    remove: async (items) => {
      const run: CleanupRun = { removed: [], failed: [], bytes: 0 };
      for (const it of items) {
        const gb = slots.find((s) => s.path === it.path)!.gb;
        w.removed.push(it.path);
        w.free += gb;
        run.removed.push({ ...it, bytes: gb * GB });
        run.bytes += gb * GB;
      }
      return run;
    },
    record: (e) => void w.entries.push(e),
    now: () => w.now,
    ...over,
  });
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i++, w.now += MIN) await retry.maybeTick();
  };
  return { w, minutes, retry };
}

test('w10337: slots that settle between two passes go within 2 min, not at the next pass', async () => {
  const { w, minutes } = world();
  await minutes(2);
  assert.deepEqual([w.removed, w.log, w.entries], [[], [], []], 'nothing settled yet, and nothing said about it');
  await minutes(4);
  assert.deepEqual(w.removed, ['/ffw/ffu-sandboxes/slot3/target', '/ffw/ffu-sandboxes/slot2/target']);
  assert.ok(w.free > 30);
  assert.equal(w.entries.length, 2);
  assert.equal(w.entries[0]!.trigger, 'ffu-floor-retry');
  assert.match(w.log[0]!, /^between passes, /);
  const plans = w.plans;
  await minutes(6);
  assert.equal(w.plans, plans, 'above the floor nothing is planned');
});

test('w10337: the re-check waits for a pass and a timed run, and does nothing in warn or dry-run mode', async () => {
  for (const [over, mode] of [[{ waits: () => true }], [{ staleMode: () => 'dry-run' as const }], [{ step: () => undefined }], [{ holdFloorBytes: () => 10 * GB }], [{ fence: () => [] }], [{}, 'warn' as const]] as [Partial<FfuFloorRetryDeps>, FfuFloorStep['mode']?][]) {
    const { w, minutes } = world(over, mode);
    await minutes(10);
    assert.deepEqual([w.removed, w.log, w.entries], [[], [], []]);
  }
  const short = world({ holdFloorBytes: () => 20 * GB });
  await short.minutes(10);
  assert.equal(short.w.removed.length, 1, 'a timed run is left alone from 20 GB free on');
});

test('w10337: a timed run that starts while the re-check plans is left alone', async () => {
  let asked = 0;
  const { w, minutes } = world({ holdFloorBytes: () => (++asked > 1 ? 10 * GB : undefined) });
  w.now += 5 * MIN;
  await minutes(1);
  assert.equal(w.plans, 1);
  assert.deepEqual([w.removed, w.entries], [[], []]);
});

test('w10337: a pass that starts while the re-check plans gets the slots', async () => {
  let asked = 0;
  const { w, minutes } = world({ waits: () => ++asked > 1 });
  w.now += 5 * MIN;
  await minutes(1);
  assert.equal(w.plans, 1);
  assert.deepEqual([w.removed, w.entries], [[], []]);
});

test('w10337: the re-check has the turn while it is due, not right after it ran', async () => {
  const { w, minutes, retry } = world();
  assert.equal(retry.turn, true);
  await minutes(1);
  assert.equal(retry.turn, false);
  w.now += MIN;
  assert.equal(retry.turn, true);
});
