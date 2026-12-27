// w10898: two faults the dispatcher reported on 2026-12-24. Five FFU legs waiting for an ffu build slot kept the last agent
// places of three computers from work that builds nothing (w10456 and w10528 were refused), and m3 was offered for FFU work
// while start_agent refused it there for its disk.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SandboxPool } from '../machine/sandboxes.ts';
import { ffuLegsStartable, ffuSlotFreeOf, LEG_HOLD_MS } from '../shared/capacity.ts';
import type { FfuSlotsReport, FfuSlotView } from '../shared/types.ts';
import type { Computer, RoomNow } from './placement.ts';
import { pinnedLegHold, type PinnedLeg } from './timedLegPlace.ts';
import { putRequests, queuedItem, setup, T0, twoComputers } from './orchestratorsTestKit.ts';

const GB = 1024 ** 3;
const LATER = '2026-09-28T10:00:00.000Z';
const FFU = { repo: 'Final-Factory/ffu', needs: 'agent' } as const;
const view = (n: number, holder?: string): FfuSlotView => ({ id: `slot${n}`, free: !holder, stale: false, why: '', ...(holder ? { holder, holderIs: 'working' } : {}) }) as FfuSlotView;
const report = (slots: FfuSlotView[], over: Partial<FfuSlotsReport> = {}): FfuSlotsReport => ({ at: new Date().toISOString(), max: slots.length, slots, ...over });

/** Two FFU legs wait for pc, which has one agent place left. */
async function ffuLegs(t: Parameters<typeof twoComputers>[0], over: Partial<Computer>) {
  const env = await twoComputers(t);
  putRequests(env.store, [
    { id: 'w10302', title: 'FFU: first leg', priority: 'high', status: 'active', ...FFU, legs: [{ at: T0, needs: ['pc'], what: 'run it there' }] },
    { id: 'w10405', title: 'FFU: second leg', priority: 'high', status: 'active', ...FFU, legs: [{ at: T0, needs: ['pc'], what: 'run it there' }] },
    { id: 'w20001', title: 'Read the docs', priority: 'high', needs: 'agent', createdAt: LATER },
    { id: 'w20002', title: 'FFU: later build', priority: 'high', ...FFU, createdAt: LATER },
  ]);
  const places = env.agents.places.bind(env.agents);
  const set = (o: Partial<Computer>) => (env.agents.places = () => places().map((p) => (p.id === 'pc' ? { ...p, maxAgents: 3, midTurn: 2, ...o } : p)));
  set(over);
  return { ...env, set, hold: (id: string) => env.agents.legHoldProblem('pc', env.store.work.get(id), 'seat') };
}

test('w10898: FFU legs with no ffu build slot to take hold no agent place', async (t) => {
  const { hold, set } = await ffuLegs(t, { ffuSlotsFree: 0, ffuSlotsFull: 'all 4 of its ffu build slots are held' });
  assert.equal(hold('w20001'), undefined);
  set({ ffuSlotsFree: 2, cargoShort: 'its sandbox drive has 26.7 GB free' });
  assert.equal(hold('w20001'), undefined, 'nor with no disk for a build');
  set({ ffuSlotsFree: 1, maxAgents: 4 });
  assert.equal(hold('w20001'), undefined, 'one slot, so one leg can start: the second place is free');
  set({ ffuSlotsFree: 1 });
  assert.match(hold('w20001') ?? '', /^pc's next agent slot is held for w10302's leg "FFU: first leg"/, 'a leg that can start holds its place');
  assert.doesNotMatch(hold('w20001') ?? '', /w10405/, 'and only that leg is named');
  set({});
  assert.match(hold('w20001') ?? '', /and 1 more leg ahead: w10405/, 'slots not reported: as before');
});

test('w10898: FFU legs hold the free ffu build slots against later FFU work, until the hold lapses', async (t) => {
  const { agents, o, hold, set } = await ffuLegs(t, { maxAgents: 9, ffuSlotsFree: 2 });
  assert.match(hold('w20002') ?? '', /^pc's next free ffu build slot is held for w10302's leg/);
  assert.equal(hold('w20001'), undefined, 'work that builds nothing takes no build slot');
  set({ maxAgents: 9, ffuSlotsFree: 3 });
  assert.equal(hold('w20002'), undefined, 'a slot to spare');
  set({ maxAgents: 9, ffuSlotsFree: 2 });
  const facts = agents.roomFacts.bind(agents);
  const since = (at: number) => (agents.roomFacts = () => ({ ...facts(), since: { 'agent:pc': 0, 'ffu:pc': at } }));
  const now = o.now().getTime();
  since(now - LEG_HOLD_MS + 60_000);
  assert.ok(hold('w20002'), 'counted from when the slot freed, not the agent place');
  since(now - LEG_HOLD_MS);
  assert.equal(hold('w20002'), undefined);
});

test('w10898: a pinned timed FFU leg with no build slot to take holds the slot, not an agent place', () => {
  const c: Computer = { id: 'biscuit', online: true, live: 3, midTurn: 4, maxAgents: 5, sandboxes: 3, maxSandboxes: 3, freeSandboxes: 1, ffuSlotsFree: 0 };
  const leg: PinnedLeg = { id: 'w10612', title: 'FFU leg', priority: 'urgent', since: T0, kind: 'agent', ffu: true };
  assert.equal(pinnedLegHold(c, [leg], { sandbox: false, game: false, ffu: false }), undefined);
  assert.match(pinnedLegHold(c, [leg], { sandbox: false, game: false, ffu: true }) ?? '', /next free ffu build slot/);
  assert.match(pinnedLegHold({ ...c, ffuSlotsFree: 1 }, [leg], { sandbox: false, game: false, ffu: false }) ?? '', /next agent slot/);
  assert.equal(ffuLegsStartable({}, 3), 3);
});

test('w10898: a computer under the disk floor has no ffu build slot to take, as start_agent says', () => {
  const r = report([view(1, 'a'), view(2)]);
  assert.equal(ffuSlotFreeOf(r, 0, 26.7 * GB, 15), false);
  assert.equal(ffuSlotFreeOf(r, 0, 39.3 * GB, 15), true);
  assert.equal(ffuSlotFreeOf({ ...r, pendingGB: 12.4 }, 0, 39.3 * GB, 15), false);
});

test('w10898: a build slot counts as freed when the slot and the disk are both there, whichever comes last', async (t) => {
  const { machines } = await twoComputers(t);
  const m = machines as unknown as { stats: Map<string, unknown>; diskRoom(id: string): unknown; noteFfuTakes(id: string): void; onFfuSlotFreed?: (id: string) => void };
  let freed = 0;
  m.onFfuSlotFreed = () => void freed++;
  const look = (id: string, slots: FfuSlotView[] | undefined, freeGB: number) => {
    m.stats.set(id, slots ? { ffuSlots: report(slots) } : {});
    m.diskRoom = () => ({ freeBytes: freeGB * GB, warnGB: 15 });
    m.noteFfuTakes(id);
    return freed;
  };
  assert.equal(look('m3', undefined, 60), 0);
  assert.equal(look('m3', [view(1)], 60), 0, 'the first look, as after a portal restart');
  assert.equal(look('m3', [view(1, 'a')], 60), 0);
  assert.equal(look('m3', [view(1)], 26), 0, 'a slot freed under the disk floor');
  assert.equal(look('m3', [view(1)], 45), 1, 'the disk came back');
  assert.equal(look('m3', [view(1)], 45), 1, 'said once');
});

test('w10898: the capacity ping drops an event that no longer holds, and names the computers that take no FFU build', (t) => {
  const { store, agents, o, dispatcher, heard } = setup(t);
  store.putWork({ ...queuedItem('w1', 'FFU: belts', 'normal'), ...FFU });
  store.putWork({ ...queuedItem('w2', 'Read the docs', 'normal'), needs: 'agent' });
  const f: RoomNow = { game: [], agent: ['m3', 'beast'], held: [], fit: { m3: { platform: 'darwin', cargoShort: 'its sandbox drive has 26.7 GB free' }, beast: { platform: 'win32', ffuSlotFree: true } } };
  agents.roomNow = () => f.game;
  agents.roomFacts = () => f;
  const pings = () => heard(dispatcher().info.id, '[ledger] Capacity may have freed').map((e) => e.text);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let still = true;
  o.capacityMayHaveFreed('m3 has a free ffu build slot', () => still);
  still = false;
  t.mock.timers.tick(30_000);
  assert.deepEqual(pings(), []);
  o.capacityMayHaveFreed('m3 has a free ffu build slot', () => still);
  o.capacityMayHaveFreed('worker x stopped');
  t.mock.timers.tick(30_000);
  t.mock.timers.reset();
  assert.equal(pings().length, 1);
  assert.match(pings()[0]!, /^\[ledger\] Capacity may have freed \(worker x stopped, \d+ min ago\)\./);
  assert.match(pings()[0]!, /Room now: agent-slot work: m3, beast; no new FFU build on: m3\./);
});

test('w10898: the daemon tells its free disk when it moved over 1 GB since it last told it, however slowly', async () => {
  let freeGB = 39.3;
  const pool = Object.create(SandboxPool.prototype) as { diskGuard(s: unknown): Promise<boolean> };
  Object.assign(pool, { disk: { level: 'ok' }, d: { freeBytes: async () => freeGB * GB }, o: { onEvent: () => undefined } });
  const look = () => pool.diskGuard({ root: process.cwd(), diskWarnGB: 15, diskCriticalGB: 5 });
  assert.equal(await look(), true, 'the first look');
  const told: number[] = [];
  for (let n = 0; n < 12; n++) {
    freeGB -= 0.9;
    if (await look()) told.push(Math.round(freeGB * 10) / 10);
  }
  assert.deepEqual(told, [37.5, 35.7, 33.9, 32.1, 30.3, 28.5]);
});
