// w10894 (lothsahn): "Make sure the overview pane in the portal is updated to show the number of used and available agents per
// machine, and the light agent line is gone" and "Show FFU build slots in the overview pane of the portal".
import test from 'node:test';
import assert from 'node:assert/strict';
import { capacityOf } from './computerCapacity.ts';
import { bus } from './store.ts';
import { LOTH, twoComputers } from './orchestratorsTestKit.ts';
import type { Computer } from './placement.ts';
import { agentLimitHint, agentsLine, capacityHint, capacityLine, ffuLine, fleetOf, placesLine } from '../shared/fleet.ts';
import type { ComputerCapacity, FfuSlotsReport, Machine, MachineStats, ServerEvent } from '../shared/types.ts';

const row = (o: Partial<Computer> = {}): Computer => ({ id: 'pc', online: true, live: 3, midTurn: 3, maxAgents: 5, sandboxes: 1, maxSandboxes: 1, freeSandboxes: 1, ...o });
const report = (held: number, made: number, max = made): FfuSlotsReport => ({
  at: '2026-12-24T10:00:00.000Z',
  max,
  slots: Array.from({ length: made }, (_, i) => ({ id: `slot${i + 1}`, free: i >= held, stale: false, ...(i < held ? { holder: 'w', holderIs: 'live' as const } : {}) })),
});
/** The pane's lines of one computer, online with `capacity` and `ffuSlots` or offline (no stats). */
const pane = (capacity?: ComputerCapacity, ffuSlots?: FfuSlotsReport, m: Partial<Machine> = {}) => {
  const machine = {
    id: 'pc', host: 'pc', purpose: '', status: 'ready', online: true, sandboxRoot: 'D:/x', maxSandboxes: 1, agentLimit: 5, sessionIds: ['w'], createdAt: '',
    sandboxes: [{ id: 'agent1', kind: 'light', path: '', branch: '', base: '', purpose: '', status: 'ready', sessionIds: ['w'], unity: { state: 'stopped' }, createdAt: '' }],
    ...m,
  } as unknown as Machine;
  const stats = { ...(capacity ? { capacity } : {}), ...(ffuSlots ? { ffuSlots } : {}) } as MachineStats;
  return fleetOf({
    sessions: [{ id: 'w', title: 'Fix the belt', status: 'running', pendingPermissions: [], lastActivityAt: '2026-12-24T10:00:00.000Z', createdAt: '' }],
    machines: [machine],
    machineStats: machine.online ? { pc: stats } : {},
    work: [{ id: 'w7', status: 'active', sessionIds: ['w'], requesters: [], keys: [], createdAt: '', updatedAt: '', log: [] }],
  } as never).find((c) => c.key === 'pc')!;
};

test('w10894: one agents line, used and available of the limit, and no light agents anywhere', () => {
  const c = pane(capacityOf(row()));
  assert.equal(agentsLine(c), 'Agents: 3 used, 2 available of 5');
  for (const text of [capacityLine(c), capacityHint(c), placesLine(c)]) assert.doesNotMatch(text ?? '', /light/i);
});

test('w10894: over its limit while it drains it has 0 available, never less; held, offline and just started say so', () => {
  const over = pane(capacityOf(row({ midTurn: 6 })));
  assert.equal(agentsLine(over), 'Agents: 6 used, 0 available of 5');
  assert.match(agentLimitHint(over)!, /nothing new starts until fewer than 5 run/);
  assert.equal(agentsLine(pane(capacityOf(row(), 'paused by ben'))), 'Agents: 3 used, 2 available of 5 · on hold');
  assert.equal(agentsLine(pane(undefined, undefined, { online: false })), 'Agents: offline, limit 5');
  assert.equal(agentsLine(pane()), 'Agents: not counted yet, limit 5');
  assert.equal(agentsLine(pane(undefined, undefined, { sandboxRoot: undefined })), undefined, 'a computer that runs no agents');
});

test('w10894: the FFU build slots line is held of the count its report carries, and who holds them', () => {
  const full = pane(capacityOf(row()), report(4, 4));
  assert.equal(ffuLine(full), 'FFU build slots: 4 of 4 held');
  assert.equal(full.ffu!.holders[0], 'slot1: Fix the belt (w7)');
  assert.equal(ffuLine(pane(capacityOf(row()), report(1, 2))), 'FFU build slots: 1 of 2 held, 1 free');
  assert.equal(ffuLine(pane(capacityOf(row()), report(0, 0, 2))), 'FFU build slots: 0 of 2 held, 2 free', 'slots it may still make');
  assert.equal(ffuLine(pane(capacityOf(row()), report(3, 4, 2))), 'FFU build slots: 3 held, limit 2');
  assert.equal(ffuLine(pane(capacityOf(row()))), undefined, 'no report, no line');
});

test('w10894: free FFU slots that take no new worker say why', () => {
  const why = (o: Partial<Computer>, hold?: string) => ffuLine(pane(capacityOf(row(o), hold), report(1, 2)))!.split(' · ')[1];
  assert.equal(why({}), undefined);
  assert.equal(why({}, 'held by lothsahn'), 'on hold');
  assert.equal(why({ noBuildWork: 'lothsahn: no builds' }), 'takes no build work');
  assert.equal(why({ cargoShort: 'its sandbox drive has 20.0 GB free, under the 44 GB a new FFU (cargo) worker needs' }), 'low disk');
  assert.equal(why({ memTotalBytes: 100, memUsedBytes: 99 }), 'low memory');
  assert.equal(why({ midTurn: 5 }), 'no agent slot free');
  assert.equal(why({ ffuPlaced: 1, ffuSlotsFull: 'its 1 ffu build slot to take goes to the 1 FFU worker there that hold none yet' }), 'workers already started take them');
  assert.equal(why({ ffuSlotsFull: 'all 2 of its ffu build slots are held (up to 2), so a new FFU worker there waits for one (w7548)' }), 'not ready to take yet', 'released, still written to');
  assert.equal(ffuLine(pane(capacityOf(row({ ffuSlotsFree: 1 })), report(1, 1, 4))), 'FFU build slots: 1 of 4 held, 3 free · only 1 can be taken now', 'no room on disk to make the others');
  assert.equal(ffuLine(pane(capacityOf(row({ ffuSlotsFree: 1 })), report(1, 2))), 'FFU build slots: 1 of 2 held, 1 free');
});

test('w10894: a held slot that may be taken over, a computer with no build work, and a play-only one', () => {
  const r = report(2, 2);
  r.slots[0].stale = 'its worker stopped' as never;
  assert.equal(ffuLine(pane(capacityOf(row()), r)), 'FFU build slots: 2 of 2 held (1 may be taken over)');
  assert.equal(agentsLine(pane(capacityOf(row({ noBuildWork: 'lothsahn: no builds' })))), 'Agents: 3 used, 2 available of 5 · takes no build work');
  assert.equal(agentsLine(pane(undefined, undefined, { playOnly: 'a player' })), undefined);
});

test('w10894: the page gets the count and limit placement uses, and a changed limit at once', async (t) => {
  const env = await twoComputers(t);
  const machines = (env.agents as unknown as { machines: { stats: Map<string, MachineStats>; allPageStats(): Record<string, MachineStats> } }).machines;
  if (!machines.stats.has('pc')) machines.stats.set('pc', { memTotalBytes: 100, memFreeBytes: 60, at: new Date().toISOString() } as MachineStats);
  const sent: MachineStats[] = [];
  const on = (e: ServerEvent) => void (e.type === 'machine_stats' && e.id === 'pc' && e.stats && sent.push(e.stats));
  bus.on('event', on);
  t.after(() => bus.off('event', on));
  const set = await env.call(env.chat(LOTH).info, 'machine_settings', { machine: 'pc', setting: 'agentLimit', value: 3, why: 'test' });
  assert.equal(set.isError, false, set.text);
  const place = env.agents.places().find((p) => p.id === 'pc')!;
  assert.equal(place.maxAgents, 3);
  assert.deepEqual([sent.at(-1)?.capacity?.agents.used, sent.at(-1)?.capacity?.agents.limit], [place.midTurn, 3]);
  assert.deepEqual(machines.allPageStats().pc.capacity, sent.at(-1)?.capacity, 'a page that loads gets the same');
});
