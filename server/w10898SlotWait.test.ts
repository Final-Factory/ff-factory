import { NOW, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ffuSlotMain, readSlotState, releaseSlot, takeSlot } from '../machine/ffuSlots.ts';
import { blockerName, blockerProblem } from '../shared/blockers.ts';
import { capacityBlockProblem } from '../shared/capacity.ts';
import { priorityRank, SET_BLOCKER_KINDS, type FfuSlotsReport, type FfuSlotView, type WorkItem } from '../shared/types.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { SLOT_GRANT_MS, slotSleepers, slotTurn, slotWaitsOf, type SlotWait } from './ffuSlotWait.ts';
import { agentsRoom, firstTurn, putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import { ownersOf } from './resumable.ts';

/**
 * w10898: two m3 workers that found both ffu build slots held opened ffu #3412 and #3413 with code nothing had compiled. A
 * worker with code to compile now waits for its slot asleep and is resumed in its turn.
 */

const GB = 1024 ** 3;
const MIN = 60_000;
const iso = (min: number) => new Date(NOW + min * MIN).toISOString();
const view = (n: number, holder?: string): FfuSlotView => ({ id: `slot${n}`, free: !holder, stale: false, why: '', ...(holder ? { holder, holderIs: 'working' } : {}) }) as FfuSlotView;
const report = (slots: FfuSlotView[], over: Partial<FfuSlotsReport> = {}): FfuSlotsReport => ({ at: iso(10), max: slots.length, slots, ...over });
const wait = (session: string, since: number, priority: 'normal' | 'high' | 'urgent' = 'normal', over: Partial<SlotWait> = {}): SlotWait => ({ session, machine: 'pc', since: iso(since), rank: priorityRank(priority), ...over });
const turn = (session: string, waits: SlotWait[], r: FfuSlotsReport | undefined, o: { freeGB?: number; asks?: 'high' } = {}) =>
  slotTurn({ machine: 'PC', session, waits, report: r, freeBytes: (o.freeGB ?? 500) * GB, warnGB: 15, rankOf: () => priorityRank(o.asks ?? 'normal') });

test('w10898: a free slot goes to one sleeper, by priority and then by who asked first', () => {
  const waits = [wait('bbbb', 1), wait('cccc', 2), wait('dddd', 3, 'high')];
  const ready = (r: FfuSlotsReport) => waits.map((w) => w.session).filter((s) => turn(s, waits, r).ready);
  assert.deepEqual(ready(report([view(1, 'aaaa'), view(2, 'eeee')])), []);
  assert.deepEqual(ready(report([view(1, 'aaaa'), view(2)])), ['dddd']);
  assert.deepEqual(ready(report([view(1), view(2)])), ['bbbb', 'dddd']);
  assert.match(turn('cccc', waits, report([view(1), view(2)])).why, /2 ahead of it in line/);
  // The daemon's line knows cccc asked before bbbb.
  const asked = report([view(1), view(2)], { waiters: [{ session: 'cccc', since: iso(-5), seen: iso(-5) }] });
  assert.deepEqual(ready(asked), ['cccc', 'dddd']);
});

test('w10898: a worker still asking counts ahead only when it is ahead', () => {
  const waits = [wait('bbbb', 1)];
  const asking = (since: number) => report([view(1), view(2, 'aaaa')], { waiters: [{ session: 'cccc', since: iso(since), seen: iso(10) }] });
  assert.equal(turn('bbbb', waits, asking(5)).ready, true, 'behind it: the daemon keeps the slot from cccc, so bbbb must be woken');
  assert.equal(turn('bbbb', waits, asking(0)).ready, false, 'ahead of it');
  assert.equal(turn('bbbb', waits, asking(5), { asks: 'high' }).ready, false, 'a higher priority is ahead');
});

test('w10898: a slot given to one resumed worker is not given to the next until it is taken or lapses', () => {
  const item = (id: string, over: Partial<WorkItem>) => ({ id, title: id, status: 'active', sessionIds: [], ...over }) as unknown as WorkItem;
  const items = [
    item('w1', { slotGrants: [{ session: 'bbbb', machine: 'pc', since: iso(1), at: iso(8) }] }),
    item('w2', { status: 'blocked', blocked: { kind: 'ffuslot', ref: 'pc', what: 'x', at: iso(2), by: 'worker cccc' } as WorkItem['blocked'] }),
  ];
  const when = (min: number) => slotWaitsOf(items, NOW + min * MIN);
  assert.deepEqual(when(10).map((w) => [w.session, !!w.granted]), [['bbbb', true], ['cccc', false]]);
  const free = report([view(1), view(2, 'aaaa')]);
  assert.equal(turn('cccc', when(10), free).ready, false);
  assert.deepEqual(slotSleepers(when(10), 'pc', free), ['bbbb', 'cccc']);
  assert.equal(turn('cccc', when(10), report([view(1, 'bbbb'), view(2)])).ready, true, 'bbbb took its slot');
  assert.deepEqual(slotSleepers(when(10), 'pc', report([view(1, 'bbbb'), view(2)])), ['cccc']);
  assert.equal(turn('cccc', when(8 + SLOT_GRANT_MS / MIN), free).ready, true, 'bbbb never came');
  assert.deepEqual(slotWaitsOf([item('w3', { ...items[1], id: 'w3', status: 'done' as WorkItem['status'] })], NOW), [], 'a closed request waits for nothing');
});

test('w10898: no report, one older than the wait, or a low disk wakes nobody', () => {
  const waits = [wait('bbbb', 11)];
  assert.match(turn('bbbb', waits, undefined).why, /has not reported/);
  assert.match(turn('bbbb', waits, report([view(1)])).why, /since the wait began/);
  assert.equal(turn('bbbb', waits, report([view(1)], { at: iso(12) })).ready, true);
  assert.equal(turn('bbbb', waits, report([view(1)], { at: iso(12) }), { freeGB: 20 }).ready, false);
});

/** aaaa1111 holds the only slot; bbbb2222 is refused at 1 min and sleeps; cccc3333 is refused at 2 min. */
function line(t: { after: (fn: () => void) => void }) {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const awake: Owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active') };
  const asleep: Owners = { ...awake, bbbb2222: { ...own('blocked'), slotWait: iso(1) } };
  const as = (s: string, min: number, owners: Owners) => at(root, s, NOW + min * MIN, { live, owners });
  takeSlot(as('aaaa1111', 0, awake), { remote });
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 1, awake)), 4);
  const refused = as('cccc3333', 2, asleep);
  assert.equal(ffuSlotMain(['take'], refused), 4);
  assert.match(refused.said.join(''), /ffu_slot: true/);
  return { root, as, awake, asleep };
}

test('w10898: the daemon keeps a sleeping worker\'s place past 30 min and holds the freed slot back for it', (t) => {
  const { root, as, awake, asleep } = line(t);
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 50, asleep)), 4);
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222', 'cccc3333']);
  releaseSlot(as('aaaa1111', 51, asleep));
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 52, asleep)), 4, 'the slot is the sleeper\'s');
  const b = as('bbbb2222', 53, { ...awake, bbbb2222: { ...own('active'), slotWait: iso(1) } });
  assert.equal(ffuSlotMain(['take'], b), 0, b.said.join(''));
});

test('w10898: a sleeper holds nothing back once its wait ended, on a lost link or old facts, or with an older portal', (t) => {
  const { as, awake, asleep } = line(t);
  releaseSlot(as('aaaa1111', 9, asleep));
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 10, asleep)), 4);
  const takes = (change: (d: ReturnType<typeof as>) => void, owners = asleep) => {
    const d = as('cccc3333', 10, owners);
    change(d);
    const got = ffuSlotMain(['take'], d) === 0;
    if (got) releaseSlot(as('cccc3333', 10, asleep));
    return got;
  };
  assert.equal(takes(() => {}, awake), true, 'the wait ended, or the portal says nothing of it');
  assert.equal(takes((d) => Object.assign(d.facts!, { connected: false })), true, 'link lost');
  assert.equal(takes((d) => Object.assign(d.facts!, { at: iso(-6) })), true, 'facts 16 min old');
});

test('w10898: only a worker sets the slot wait; the capacity text points to it', () => {
  assert.ok(!SET_BLOCKER_KINDS.includes('ffuslot'));
  assert.equal(blockerProblem({ kind: 'ffuslot', ref: 'pc', what: 'an ffu build slot on pc' }, 'w1', { now: NOW } as Parameters<typeof blockerProblem>[2]), undefined);
  assert.match(capacityBlockProblem('waiting for a free slot', 'worker') ?? '', /ffu_slot: true/);
});

test('w10898: blocked_on ffu_slot sleeps until the slot is the worker\'s, then resumes it and sets the slot aside', async (t) => {
  const { store, agents, o, dispatcher, call, machines } = await setupOnMachine(t);
  agentsRoom(agents, ['pc']);
  putRequests(store, [{ id: 'w1' }]);
  let clock = Date.now();
  let slots: FfuSlotView[] = [view(1, 'aaaa')];
  let online = true;
  let known = false;
  const statsOf = machines.statsOf.bind(machines);
  machines.statsOf = (id) => ({ ...statsOf(id)!, ffuSlots: known ? report(slots, { at: new Date(clock).toISOString() }) : undefined });
  machines.diskRoom = () => ({ freeBytes: 500 * GB, warnGB: 15 });
  const watch = new BlockerWatch({ store, orchestrators: o, now: () => clock, online: () => online, ffuSlot: (m, s) => agents.ffuSlotTurn(m, s), checkInPending: (id) => agents.waker.pending(id) !== undefined });
  const started = await call(dispatcher().info, 'start_agent', { sandbox: 'pc/alpha', prompt: 'Fix it', title: 'w1: ffu fix', work_id: 'w1' });
  assert.equal(started.isError, false, started.text);
  const id = /Started agent (\w+)/.exec(started.text)![1];
  const info = store.sessions.get(id)!;
  await firstTurn(info);
  const m = info.machineId!.toLowerCase();
  const w = store.work.get('w1')!;
  const block = (over = {}) => o.workerBlocked(id, { ffuSlot: true, what: 'a free build slot for my fix', ...over });
  assert.throws(() => block(), /has reported no ffu build slots/);
  known = true;
  slots = [view(1, id)];
  assert.throws(() => block(), /you hold slot1/);
  slots = [view(1, 'aaaa')];
  assert.throws(() => block({ prs: ['Final-Factory/ffu#1'] }), /wait for the slot alone/);
  assert.equal(w.status, 'active', 'nothing refused is recorded');
  block();
  assert.deepEqual([w.status, w.blocked?.kind, w.blocked?.ref], ['blocked', 'ffuslot', m]);
  assert.equal(blockerName(w.blocked!), `an ffu build slot on ${m}`);
  assert.equal(ownersOf([info], [w])?.[id]?.slotWait, w.blocked!.at, 'the daemon is told it sleeps in line');
  Object.assign(info, { status: 'stopped' });
  clock += 3 * MIN;
  assert.equal((await watch.tick()).has('w1'), false, 'no slot free');
  slots = [view(1)];
  online = false;
  assert.equal((await watch.tick()).has('w1'), false, 'its computer is offline');
  assert.equal(watch.slotLook().has('w1'), false, 'nor does the slot look wake it there');
  online = true;
  // A tick that hangs on a read of GitHub holds no slot back: the slot look runs beside it.
  let read = () => {};
  Object.assign((watch as unknown as { d: object }).d, { legacyPairs: () => new Promise<string[]>((r) => (read = () => r([]))) });
  const hung = watch.tick();
  const sent: { type: string; owners?: ReturnType<typeof ownersOf> }[] = [];
  const link = (machines as unknown as { links: Map<string, { ws: { send: (x: string) => void } }> }).links.get(m)!;
  const send = link.ws.send.bind(link.ws);
  link.ws.send = (x) => (sent.push(JSON.parse(x)), send(x));
  const woken = watch.slotLook();
  await new Promise((r) => setImmediate(r));
  assert.ok(sent.find((x) => x.type === 'resumable')?.owners?.[id]?.slotGranted, 'w11473: its computer is told at once, not at the next heartbeat');
  assert.equal(watch.slotLook().size, 0, 'once');
  read();
  assert.equal((await hung).has('w1'), false, 'the tick finds it awake already');
  assert.match(woken.get('w1') ?? '', /^clear: a build slot on \S+ is set aside for you for 10 minutes: run `eval/);
  assert.equal(w.status, 'active');
  assert.ok(agents.waker.pending(id), 'its worker is resumed');
  assert.deepEqual(w.slotGrants?.map((g) => [g.session, g.machine]), [[id, m]]);
  assert.ok(ownersOf([info], [w])?.[id]?.slotWait, 'the daemon holds the slot for it');
  agents.waker.cancel(id);
});
