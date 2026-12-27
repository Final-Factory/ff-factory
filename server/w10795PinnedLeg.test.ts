// w10795: timed legs pinned to biscuit never started. 2026-12-23: it has 26.5 GB of RAM and always a CI job, and placement
// asked 24 GB free of it; its places went to later, lower work, and the legs said nothing for 7 h.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkItem } from '../shared/types.ts';
import { hasRoom, type Computer } from './placement.ts';
import { ffuTimedLeg, PINNED_STUCK_MS } from './timedAsk.ts';
import { pinnedLegHold, pinnedLegStep, pinnedMemNeedGB, pinnedShort, type LegInput, type PinnedLeg } from './timedLegPlace.ts';
import { putRequests, T0, twoComputers } from './orchestratorsTestKit.ts';

const GB = 1024 ** 3;
const biscuit = (freeGB: number, over: Partial<Computer> = {}): Computer => ({
  id: 'biscuit', online: true, live: 3, midTurn: 2, maxAgents: 6, sandboxes: 3, maxSandboxes: 3, freeSandboxes: 1, platform: 'linux',
  memTotalBytes: 26.5 * GB, memUsedBytes: (26.5 - freeGB) * GB, ciBusy: 1, light: { folders: 1, inUse: 1 }, ...over,
});
const PIN = { ids: ['biscuit'], why: 'its constraints: "Must run on biscuit only"' };
const leg = (c: Computer, over: Partial<LegInput> = {}): LegInput => ({
  id: 'w10600', priority: 'high', places: [c], occupants: { biscuit: [{ session: 'aaaa1111', requests: ['w1'], stays: 'it is mid-turn' }] }, now: Date.now(), blipMs: 60_000, ...over,
});
const waits = (s: ReturnType<typeof pinnedLegStep>) => ('wait' in s ? (s.short ?? []) : assert.fail(JSON.stringify(s)));

test('w10795: at 26.5 GB total, 21 GB free and one CI job running, a pinned leg starts on a busy biscuit; ordinary game work still waits', () => {
  const c = biscuit(21);
  assert.equal(hasRoom(c), false, 'w10285: ordinary game work keeps 10 GB for the CI job');
  const s = pinnedLegStep(leg(c), PIN);
  assert.equal('start' in s && s.start, 'biscuit', JSON.stringify(s));
  assert.match(s.why, /has room for it; its exclusive bench ticket makes the computer quiet/);
});

test('w10795: a pinned leg still waits when RAM would not hold its own editor, and says the measured and the needed value', () => {
  assert.deepEqual(waits(pinnedLegStep(leg(biscuit(12.3)), PIN)), ['biscuit: 12.3 GB RAM free, 14.0 GB needed for its Unity editor']);
  assert.deepEqual(waits(pinnedLegStep(leg(biscuit(21, { freeSandboxes: 0 })), PIN)), ['biscuit: no free sandbox (3 of 3 made, all in use)']);
  assert.match(waits(pinnedLegStep(leg(biscuit(21, { midTurn: 6 })), PIN)).join(), /6 agents mid-turn of 6/);
  assert.deepEqual(waits(pinnedLegStep(leg(biscuit(21, { online: false })), PIN)), ['biscuit: offline']);
});

test('w10795: the RAM a pinned leg needs is reachable on every computer size', () => {
  for (const total of [8, 16, 26.5, 64, 128]) assert.ok(pinnedMemNeedGB({ memTotalBytes: total * GB }) <= 0.6 * total, `${total} GB`);
  assert.equal(pinnedMemNeedGB({ memTotalBytes: 26.5 * GB }), 14);
});

test('w10795: an FFU leg needs a seat, disk and an ffu slot, not a game sandbox, an editor or its RAM', () => {
  const busy = biscuit(12, { freeSandboxes: 0, editors: 2, maxEditors: 2, ffuSlotsMax: 3, ffuSlotsFree: 1 });
  const ffu = { kind: 'agent', ffu: true } as const;
  assert.equal('start' in pinnedLegStep(leg(busy, ffu), PIN), true);
  // w10612: another worker waited there for disk while slot3 was free.
  const waiter = { ...busy, ffuSlotsFull: 'a worker there is already waiting on FFU disk admission (w8726)' };
  assert.equal('start' in pinnedLegStep(leg(waiter, ffu), PIN), true);
  assert.match(waits(pinnedLegStep(leg({ ...waiter, ffuSlotsFree: 0 }, ffu), PIN)).join(), /0 free ffu build slots, 1 needed: a worker there/);
  assert.deepEqual(pinnedShort({ ...busy, cargoShort: 'its drive has 19.0 GB free' }, 'agent', true), ['its drive has 19.0 GB free']);
});

const pinnedLeg = (over: Partial<PinnedLeg> = {}): PinnedLeg => ({ id: 'w10612', title: 'FFU leg', priority: 'urgent', since: T0, kind: 'agent', ffu: true, ...over });
const FFU_START = { sandbox: false, game: false, ffu: true };
const GAME_START = { sandbox: true, game: true, ffu: false };

test('w10795: a pinned leg holds only what it uses: its ffu slot, its sandbox, the RAM of its editor', () => {
  const c = biscuit(21, { ffuSlotsFree: 1 });
  assert.match(pinnedLegHold(c, [pinnedLeg()], FFU_START) ?? '', /next free ffu build slot \(1 free\) is held for timed leg w10612/);
  assert.equal(pinnedLegHold({ ...c, ffuSlotsFree: 2 }, [pinnedLeg()], FFU_START), undefined, 'a slot to spare');
  assert.equal(pinnedLegHold(c, [pinnedLeg()], GAME_START), undefined, 'game work takes no ffu slot');
  assert.equal(pinnedLegHold({ ...c, cargoShort: 'short of disk' }, [pinnedLeg()], FFU_START), undefined, 'a hold frees no disk');
  const game = pinnedLeg({ id: 'w10600', kind: 'game', ffu: false });
  assert.match(pinnedLegHold(c, [game], GAME_START) ?? '', /next free sandbox \(1 free\) is held for timed leg w10600/);
  assert.match(pinnedLegHold({ ...c, freeSandboxes: 2 }, [game], GAME_START) ?? '', /free RAM \(21\.0 GB, 24\.0 GB needed for both\)/);
  assert.equal(pinnedLegHold(c, [game], FFU_START), undefined, 'an FFU worker takes no sandbox');
});

const pinnedTimed = (id: string, over: Partial<WorkItem> = {}): Partial<WorkItem> & { id: string } => ({
  id, title: `Timed leg ${id}`, status: 'queued', priority: 'urgent', needs: 'agent', repo: 'Final-Factory/ffu', machinePin: { ids: ['pc'], why: 'its GPU' },
  queuedFor: { at: T0, needs: ['pc'] }, timedLeg: { for: 'w1', forSession: 'nobody', from: 'beast', small: ['pc'] }, ...over,
});

test('w10795: a high FFU request does not take the ffu slot an urgent pinned leg waits for, though filed first', async (t) => {
  const { store, agents, machines, dispatcher, call } = await twoComputers(t);
  machines.offersLight = () => true;
  machines.createLightFolder = async () => assert.fail('no folder is made for held work');
  putRequests(store, [
    { id: 'w10502', title: 'FFU: conveyor work', priority: 'high', needs: 'agent', repo: 'Final-Factory/ffu', createdAt: '2026-09-28T08:00:00.000Z' },
    pinnedTimed('w10612'),
    { id: 'w10700', title: 'FFU: broken build', priority: 'frantic', needs: 'agent', repo: 'Final-Factory/ffu' },
  ]);
  const places = agents.places.bind(agents);
  agents.places = () => places().map((p) => (p.id === 'pc' ? { ...p, ffuSlotsFree: 1, ffuSlotsMax: 3 } : p));
  const held = /pc's next free ffu build slot \(1 free\) is held for timed leg w10612 "Timed leg w10612" \(urgent, Queued since 09:00 UTC\)/;
  assert.match(agents.heldFor('pc', store.work.get('w10502')!) ?? '', held);
  const r = await call(dispatcher().info, 'start_agent', { work_id: 'w10502', prompt: 'Build it', title: 'conveyors', machine: 'pc' });
  assert.equal(r.isError, true, r.text);
  assert.match(r.text, held);
  assert.equal(agents.legHoldProblem('pc', store.work.get('w10612')), undefined, 'never held from itself');
  assert.equal(agents.legHoldProblem('pc', store.work.get('w10700')), undefined, 'higher work goes first');
  assert.equal(agents.legHoldProblem('beast', store.work.get('w10502')), undefined, 'only its own computer');
});

test('w10795: FF Factory starts a pinned FFU leg in a new light folder while no game sandbox is free', async (t) => {
  const { store, agents, machines, o } = await twoComputers(t);
  putRequests(store, [pinnedTimed('w10612')]);
  const places = agents.places.bind(agents);
  agents.places = () => places().map((p) => (p.id === 'pc' ? { ...p, live: 2, midTurn: 1, maxAgents: 6, freeSandboxes: 0, light: { folders: 0, inUse: 0 } } : p));
  machines.offersLight = () => true;
  const made: string[] = [];
  machines.createLightFolder = async (id, why) => {
    made.push(`${id} ${why}`);
    return { ...store.machines.get('pc')!.sandboxes![0]!, id: 'agent1', kind: 'light', sessionIds: [] };
  };
  const seats: unknown[] = [];
  agents.prepareForNewWork = async (_s, _m, _n, _src, seat) => (seats.push(seat), { note: '' });
  const started = new Promise<{ sandbox?: string; prompt: string }>((res) => {
    agents.startWorker = ((req: { sandbox?: string; prompt: string }) => {
      res(req);
      return { info: { id: 'bbbb2222', status: 'starting' } };
    }) as unknown as typeof agents.startWorker;
  });
  o.linkWorker = (() => undefined) as unknown as typeof o.linkWorker;
  assert.deepEqual(o.timedLegBound(), ['w10612']);
  const req = await started;
  assert.equal(req.sandbox, 'agent1');
  assert.deepEqual([made, seats], [['pc w10612'], [true]]);
  assert.doesNotMatch(req.prompt, /before you open Unity/);
});

test('w10795: a pinned leg that waited 2 h says the failing condition on itself and its asker, once every 2 h', async (t) => {
  const { store, agents, o } = await twoComputers(t);
  putRequests(store, [{ id: 'w1', status: 'active' }, pinnedTimed('w10600', { needs: 'game', repo: undefined })]);
  let now = Date.parse(T0) + PINNED_STUCK_MS - 60_000;
  (o as unknown as { now: () => Date }).now = () => new Date(now);
  const places = agents.places.bind(agents);
  agents.places = () => places().map((p) => (p.id === 'pc' ? { ...biscuit(9.5), id: 'pc' } : p));
  const notes = (id: string) => store.work.get(id)!.log.filter((l) => /w10795/.test(l));
  o.timedLegBound();
  assert.deepEqual(notes('w10600'), [], 'under 2 h');
  now += 60_000;
  o.timedLegBound();
  now += 60_000;
  o.timedLegBound();
  assert.equal(notes('w10600').length, 1);
  assert.match(notes('w10600')[0]!, /it has waited 2 h and cannot start on its pinned computer \(w10795\): pc: 9\.5 GB RAM free, 14\.0 GB needed for its Unity editor/);
  assert.match(notes('w1')[0]!, /its timed leg w10600 has waited 2 h .*9\.5 GB RAM free, 14\.0 GB needed/);
  now += PINNED_STUCK_MS;
  o.timedLegBound();
  assert.equal(notes('w10600').length, 2);
});

test('w10795: timed_place files an FFU leg as an agent seat, and a leg that opens Unity as game work', () => {
  const ffu = { repo: 'Final-Factory/ffu' };
  assert.equal(ffuTimedLeg(ffu, { what: 'tick budget A/B', brief: 'Time crates/ffu-sim at both commits.' }), true);
  assert.equal(ffuTimedLeg({}, { what: 'FFU tick budget', brief: 'ffu-slot take, then time it. Needs no Unity editor.' }), true);
  assert.equal(ffuTimedLeg(ffu, { what: 'FFU against FF1', brief: 'Time both, FF1 in the Unity editor.' }), false);
  assert.equal(ffuTimedLeg({}, { what: 'EditMode A/B', brief: 'Time master and the fix.' }), false);
});
