// w11318: on 2026-12-25 between 03:05Z and 03:08Z automatic starts placed multiple FFU workers on beast while all 4 of
// its ffu build slots were held: beast had just reconnected after updating to 133404fc3, detach() cleared its cached
// ffuReports, and its first stats arrived before readFfuSlotsReport finished (ffuSlots: undefined). Unknown slots counted
// as not full, and in-flight starts awaiting createLightFolder were not counted against available slots.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { FfuSlotsReport, FfuSlotView, MachineStats, WorkItem } from '../shared/types.ts';
import { FFU_SLOTS_UNKNOWN_WHY, ffuSlotsFullOf } from '../shared/capacity.ts';
import { roomShares } from '../shared/workState.ts';
import { fitOf, roomForWork, roomNow, type Computer } from './placement.ts';
import { OWNERS, agentsRoom, putRequests, setupOnMachine, until } from './orchestratorsTestKit.ts';

const FFU = 'Final-Factory/ffu';
const PORTAL = 'Final-Factory/ff-factory';

const slot = (id: string, held: boolean): FfuSlotView => ({
  id,
  ...(held ? { holder: `h-${id}` } : {}),
  free: !held,
  stale: false,
});

const report = (slots: FfuSlotView[], max = slots.length): FfuSlotsReport => ({
  at: new Date().toISOString(),
  max,
  slots,
});

const ALL_HELD = () => report([slot('slot1', true), slot('slot2', true), slot('slot3', true), slot('slot4', true)], 4);
const ONE_FREE = () => report([slot('slot1', true), slot('slot2', true), slot('slot3', true), slot('slot4', false)], 4);

async function makeEnv(t: Parameters<typeof setupOnMachine>[0], opts: { ffuSlots?: () => FfuSlotsReport | undefined; root?: string } = {}) {
  const e = await setupOnMachine(t, { autoDispatch: 'live', people: OWNERS }, { sandboxes: ['alpha', 'beta', 'gamma', 'delta'] });
  agentsRoom(e.agents, ['pc']);
  const m = e.store.machines.get('pc')!;
  if (opts.root !== undefined) {
    m.root = opts.root;
    e.store.putMachine(m);
  }
  const origStatsOf = e.machines.statsOf.bind(e.machines);
  let currentReport: FfuSlotsReport | undefined = opts.ffuSlots?.();
  e.machines.statsOf = (id) => {
    const base = origStatsOf(id);
    if (!base || id !== 'pc') return base;
    if (currentReport) return { ...base, ffuSlots: currentReport };
    const { ffuSlots: _drop, ...rest } = base;
    return rest as MachineStats;
  };
  e.machines.diskRoom = () => ({ freeBytes: 500 * 1024 ** 3, warnGB: 15 });
  let lightIdx = 0;
  e.machines.offersLight = () => true;
  e.machines.createLightFolder = (async () => {
    const sbs = e.store.machines.get('pc')!.sandboxes!;
    return sbs[lightIdx++ % sbs.length]!;
  }) as unknown as typeof e.machines.createLightFolder;
  // Stub ffuShared so tests never shell out to GitHub API during start_agent.
  (e.agents as unknown as { ffuShared: () => Promise<unknown[]> }).ffuShared = async () => [];

  const disp = e.dispatcher().info;
  const start = (work_id: string) => e.call(disp, 'start_agent', { machine: 'pc', prompt: 'Fix the FFU bug', title: `${work_id}: ffu fix`, work_id });
  const inside = e.agents as unknown as {
    assessAndRunAutoDispatch(w: WorkItem, trigger: string): Promise<'handled' | 'wake_model'>;
    placesWork(): Computer[];
  };
  const auto = (id: string, trigger = 'capacity_freed') => inside.assessAndRunAutoDispatch(e.store.work.get(id)!, trigger);
  const workers = (id: string) => e.store.work.get(id)!.sessionIds?.length ?? 0;
  const setReport = (r: FfuSlotsReport | undefined) => {
    currentReport = r;
  };
  return { ...e, disp, start, auto, workers, setReport, inside };
}

test('w11318: daemon that just linked with no slot report yet counts unknown slots as held across auto-dispatch, start_agent, and roomForWork', async (t) => {
  const e = await makeEnv(t, { root: 'F:/ffw', ffuSlots: () => undefined });
  putRequests(e.store, [
    { id: 'w1', status: 'queued', needs: 'agent', repo: FFU },
    { id: 'w2', status: 'queued', needs: 'agent', repo: PORTAL },
  ]);

  // Direct unit check on ffuSlotsFullOf
  assert.equal(ffuSlotsFullOf(undefined, 0, undefined, undefined, true), FFU_SLOTS_UNKNOWN_WHY);
  assert.equal(ffuSlotsFullOf(undefined, 0, undefined, undefined, false), undefined);

  // placesWork marks pc as full with 0 free slots while awaiting its first report
  const pcRow = e.inside.placesWork().find((p) => p.id === 'pc')!;
  assert.equal(pcRow.ffuSlotsFull, FFU_SLOTS_UNKNOWN_WHY);
  assert.equal(pcRow.ffuSlotFree, undefined);
  assert.equal(pcRow.ffuSlotsFree, 0);

  // roomForWork excludes pc for FFU work
  const r = roomNow([pcRow]);
  assert.deepEqual(roomForWork(r, e.store.work.get('w1')!).ids, []);
  assert.deepEqual(roomForWork(r, e.store.work.get('w2')!).ids, ['pc']);

  // Automatic start keeps FFU work queued, while non-FFU light work still starts
  const autoRes = await e.auto('w1');
  assert.equal(autoRes, 'handled');
  assert.equal(e.workers('w1'), 0, 'auto-dispatch must not start FFU work before first slot report');

  // Dispatcher start_agent also refuses FFU work on the same unified check
  const startRes = await e.start('w1');
  assert.equal(startRes.isError, true, startRes.text);
  assert.match(startRes.text, /has not reported its ffu build slots since it linked/);
  assert.equal(e.workers('w1'), 0);

  // Non-FFU light work is unaffected and starts normally
  await e.auto('w2');
  await until('non-FFU worker starts', () => e.workers('w2') === 1);

  // Once the first slot report arrives with a free slot, FFU work starts
  e.setReport(ONE_FREE());
  await e.auto('w1');
  await until('FFU worker starts after first report', () => e.workers('w1') === 1);
});

test('w11318: full ffu build slots block both auto-dispatch and start_agent', async (t) => {
  const e = await makeEnv(t, { root: 'F:/ffw', ffuSlots: ALL_HELD });
  putRequests(e.store, [
    { id: 'w1', status: 'queued', needs: 'agent', repo: FFU },
    { id: 'w2', status: 'new', needs: 'agent', repo: FFU },
  ]);

  const autoQueued = await e.auto('w1', 'capacity_freed');
  assert.equal(autoQueued, 'handled');
  assert.equal(e.workers('w1'), 0);

  const autoNew = await e.auto('w2', 'work_request');
  assert.equal(autoNew, 'handled');
  assert.equal(e.workers('w2'), 0);
  assert.equal(e.store.work.get('w2')!.status, 'queued');

  const startRes = await e.start('w1');
  assert.equal(startRes.isError, true, startRes.text);
  assert.match(startRes.text, /all 4 of its ffu build slots are held/);
  assert.equal(e.workers('w1'), 0);
});

test('w11318: one free ffu slot and three queued requests starts only one across roomShares, auto-dispatch pass, and concurrent starts', async (t) => {
  const e = await makeEnv(t, { root: 'F:/ffw', ffuSlots: ONE_FREE });
  putRequests(e.store, [
    { id: 'w1', status: 'queued', needs: 'agent', repo: FFU, createdAt: '2026-12-25T03:00:01.000Z' },
    { id: 'w2', status: 'queued', needs: 'agent', repo: FFU, createdAt: '2026-12-25T03:00:02.000Z' },
    { id: 'w3', status: 'queued', needs: 'agent', repo: FFU, createdAt: '2026-12-25T03:00:03.000Z' },
  ]);

  // 1. roomShares hands the single free FFU slot only to the oldest queued request (w1), even with 6 agent seats
  const pcRow = e.inside.placesWork().find((p) => p.id === 'pc')!;
  assert.equal(pcRow.ffuSlotsFree, 1);
  const shares = roomShares(
    [e.store.work.get('w1')!, e.store.work.get('w2')!, e.store.work.get('w3')!],
    { room: [], agentRoom: ['pc'], roomFit: { pc: fitOf(pcRow) }, roomSlots: { 'agent:pc': 6 } },
  )!;
  assert.equal(shares.get('w1')!.gets, 'pc');
  assert.equal(shares.get('w2')!.gets, undefined);
  assert.equal(shares.get('w3')!.gets, undefined);

  // 2. Sequential auto-dispatch pass over all 3 queued requests starts only w1; w2 and w3 stay queued
  for (const id of ['w1', 'w2', 'w3']) {
    const res = await e.auto(id, 'capacity_freed');
    assert.equal(res, 'handled', id);
  }
  assert.equal(e.workers('w1'), 1, 'w1 should take the 1 free slot');
  assert.equal(e.workers('w2'), 0, 'w2 must not claim the already-taken slot');
  assert.equal(e.workers('w3'), 0, 'w3 must not claim the already-taken slot');
});

test('w11318: concurrent start_agent calls racing during createLightFolder only claim one free ffu slot', async (t) => {
  const e = await makeEnv(t, { root: 'F:/ffw', ffuSlots: ONE_FREE });
  putRequests(e.store, [
    { id: 'w1', status: 'queued', needs: 'agent', repo: FFU },
    { id: 'w2', status: 'queued', needs: 'agent', repo: FFU },
    { id: 'w3', status: 'queued', needs: 'agent', repo: FFU },
  ]);

  let releaseFolder!: () => void;
  const folderReady = new Promise<void>((r) => {
    releaseFolder = r;
  });
  let folderCalls = 0;
  e.machines.createLightFolder = (async () => {
    folderCalls++;
    await folderReady;
    return e.store.machines.get('pc')!.sandboxes![0]!;
  }) as unknown as typeof e.machines.createLightFolder;

  // Launch 3 concurrent starts against 1 free slot while createLightFolder is pending
  const p1 = e.start('w1');
  const p2 = e.start('w2');
  const p3 = e.start('w3');
  const [r2, r3] = await Promise.all([p2, p3]);
  assert.equal(r2.isError, true, 'w2 must be refused while w1 is creating its light folder');
  assert.match(r2.text, /its 1 ffu build slot to take goes to the 1 FFU worker/);
  assert.equal(r3.isError, true, 'w3 must be refused while w1 is creating its light folder');
  await until('w1 asks for its light folder', () => folderCalls === 1);
  assert.equal(folderCalls, 1, 'only w1 should even ask for a light folder');

  releaseFolder();
  const r1 = await p1;
  assert.equal(r1.isError, false, r1.text);
  assert.equal(e.workers('w1'), 1);
  assert.equal(e.workers('w2'), 0);
  assert.equal(e.workers('w3'), 0);
});

test('w11318: if slots fill while createLightFolder is awaiting, post-await re-check refuses the start', async (t) => {
  const e = await makeEnv(t, { root: 'F:/ffw', ffuSlots: ONE_FREE });
  putRequests(e.store, [{ id: 'w1', status: 'queued', needs: 'agent', repo: FFU }]);

  e.machines.createLightFolder = (async () => {
    // Slot report flips to all held while the light folder is being created
    e.setReport(ALL_HELD());
    return e.store.machines.get('pc')!.sandboxes![0]!;
  }) as unknown as typeof e.machines.createLightFolder;

  const r1 = await e.start('w1');
  assert.equal(r1.isError, true, r1.text);
  assert.match(r1.text, /all 4 of its ffu build slots are held/);
  assert.equal(e.workers('w1'), 0);
});
