// w11596: a noNewHeavyWork with an end keeps the FFU build slot line as it is: nobody is woken, and slots go out in the same order after.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { blockerVerdict, type BlockerFacts } from '../shared/blockers.ts';
import { ffuMoveOffers } from '../shared/capacity.ts';
import type { FfuSlotsReport, FfuSlotView, WorkBlocker } from '../shared/types.ts';
import { heavyPauseOf, linePauseEnd, setWorkSettingsSource } from '../shared/workSettings.ts';
import { writeHeavyBar } from '../machine/heavyBar.ts';
import { ffuSlotMain, readSlotState, releaseSlot, takeSlot } from '../machine/ffuSlots.ts';
import { Agents } from './agents.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { slotSleepers, slotWaitsOf } from './ffuSlotWait.ts';
import { NOW, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { Identity } from './identity.ts';
import { MachineManager } from './machines.ts';
import { LOTH, OWNERS, agentsRoom, firstTurn, putRequests, setupOnMachine } from './orchestratorsTestKit.ts';
import { SessionManager } from './sessions.ts';
import { Store } from './store.ts';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const GB = 1024 ** 3;
const FFU = 'Final-Factory/ffu';
const iso = (ms: number) => new Date(ms).toISOString();
const view = (n: number, holder?: string) => ({ id: `slot${n}`, free: !holder, stale: false, why: '', ...(holder ? { holder, holderIs: 'working' } : {}) }) as FfuSlotView;

test('w11596: the line is kept for a day at most, and only by a setting that has an end', () => {
  const on = NOW;
  const end = (o: { until?: string; untilRequest?: string }, after = MIN) => linePauseEnd({ at: iso(on), ...o }, on + after)?.ends;
  assert.equal(end({}), undefined, 'no end');
  assert.match(end({ until: iso(on + 2 * HOUR) }) ?? '', /^until \d{4}-\d\d-\d\d \d\d:\d\d UTC$/);
  assert.equal(end({ until: iso(on + 3 * DAY) }), undefined, 'an end days away releases them at once');
  assert.match(end({ untilRequest: 'w4' }) ?? '', /^until w4 closes, or .* UTC at the latest$/);
  assert.match(end({ until: iso(on + 3 * DAY), untilRequest: 'w4' }) ?? '', /^until w4 closes, or /, 'the request may close today');
  assert.equal(end({ untilRequest: 'w4' }, DAY), undefined, 'w4 stayed open for a day');
});

/** Two FFU workers asleep in pc's slot line, bbbb's request first, and a portal watch over them. */
async function line(t: Parameters<typeof setupOnMachine>[0]) {
  const e = await setupOnMachine(t, { people: OWNERS }, { sandboxes: ['alpha', 'beta'] });
  agentsRoom(e.agents, ['pc']);
  putRequests(e.store, [
    { id: 'w1', repo: FFU, requestedBy: LOTH, requesters: [LOTH] },
    { id: 'w2', repo: FFU, requestedBy: LOTH, requesters: [LOTH] },
    { id: 'w4', needs: 'agent', requestedBy: LOTH, requesters: [LOTH] },
  ]);
  let slots: FfuSlotView[] = [view(1), view(2)];
  let clock = Date.now();
  const statsOf = e.machines.statsOf.bind(e.machines);
  const report = (): FfuSlotsReport => ({ at: iso(clock), max: slots.length, slots });
  e.machines.statsOf = (id) => ({ ...statsOf(id)!, ffuSlots: report() });
  e.machines.diskRoom = () => ({ freeBytes: 500 * GB, warnGB: 15 });
  const disp = e.dispatcher().info;
  const ids: string[] = [];
  for (const [w, sb] of [['w1', 'alpha'], ['w2', 'beta']] as const) {
    const r = await e.call(disp, 'start_agent', { sandbox: `pc/${sb}`, prompt: 'Fix it', title: `${w}: ffu fix`, work_id: w });
    assert.equal(r.isError, false, r.text);
    const id = /Started agent (\w+)/.exec(r.text)![1]!;
    await firstTurn(e.store.sessions.get(id)!);
    ids.push(id);
  }
  slots = [view(1, 'aaaa')];
  const block = (i: number) => {
    e.o.workerBlocked(ids[i]!, { ffuSlot: true, what: `a build slot for fix ${i + 1}` });
    Object.assign(e.store.sessions.get(ids[i]!)!, { status: 'stopped' });
  };
  const set = async (o: Record<string, unknown>) => {
    const r = await e.call(disp, 'machine_settings', { machine: 'pc', setting: 'noNewHeavyWork', value: 'on', why: 'test: lagging', work_id: 'w4', ...o });
    assert.equal(r.isError, false, r.text);
  };
  const entry = () => e.store.machines.get('pc')!.workSettings!.noNewHeavyWork!;
  const watch = new BlockerWatch({ store: e.store, orchestrators: e.o, now: () => clock, online: () => true, ffuSlot: (m, s) => e.agents.ffuSlotTurn(m, s), checkInPending: (id) => e.agents.waker.pending(id) !== undefined });
  const look = (free?: FfuSlotView[]) => {
    clock = Date.now() + 1000;
    if (free) slots = free;
    return [...watch.slotLook().keys()];
  };
  t.after(() => ids.forEach((id) => e.agents.waker.cancel(id)));
  const w = (id: string) => e.store.work.get(id)!;
  return { ...e, disp, ids, block, set, entry, look, w };
}

for (const [name, o, says] of [
  ['until', { until: iso(NOW + 2 * HOUR) }, /until \d{4}-\d\d-\d\d \d\d:\d\d UTC/],
  ['until_request', { until_request: 'w4' }, /until w4 closes, or .* UTC at the latest/],
] as const)
  test(`w11596: ${name}: nobody in line is woken, each request says until when, a restart keeps it, and the order holds after`, async (t) => {
    const e = await line(t);
    e.block(0);
    const asked = e.w('w1').blocked!.at;
    await e.set(o);
    e.block(1);
    assert.match(e.w('w2').blocked!.what, says, 'one that joins during the pause says it at once');
    assert.deepEqual(e.look([view(1), view(2)]), [], 'two free slots, and nobody is woken');
    for (const [id, i] of [['w1', 1], ['w2', 2]] as const) {
      assert.equal(e.w(id).status, 'blocked');
      assert.match(e.w(id).blocked!.what, new RegExp(`^a build slot for fix ${i}; paused: no new slot is handed out on pc until .*its place in line is kept$`));
      assert.match(e.w(id).blocked!.what, says);
    }
    assert.equal(e.w('w1').blocked!.at, asked, 'its place is when it asked');
    const logged = e.w('w1').log?.length;
    e.look();
    assert.equal(e.w('w1').log?.length, logged, 'said once, not at each look');
    assert.equal(e.machines.benchPrioritiesMsg('pc', {}).heavyBar?.keeps, heavyPauseOf('pc', Date.now())!.ends, 'the daemon hears it too');

    // The portal restarts: everything is read back from its store.
    e.store.flush();
    const store = new Store(e.dir);
    const sessions = new SessionManager(e.cfg, store);
    const machines = new MachineManager(e.cfg, store, sessions);
    const after = new Agents(e.cfg, store, sessions, machines, new Identity(e.cfg, () => OWNERS));
    t.after(() => {
      after.orchestrators.close();
      after.close();
    });
    assert.deepEqual(slotWaitsOf(store.openWork.values(), Date.now()).map((x) => [x.session, x.paused]), [[e.ids[0], true], [e.ids[1], true]]);
    for (const id of e.ids) assert.match(after.ffuSlotTurn('pc', id).paused ?? '', says);

    setWorkSettingsSource((id) => e.store.machines.get(id)?.workSettings); // this test goes on in the first portal

    // It ends: one slot goes to the first in line, the next to the second.
    const off = await e.call(e.disp, 'machine_settings', { machine: 'pc', setting: 'noNewHeavyWork', value: 'default', why: 'over', work_id: 'w4' });
    assert.equal(off.isError, false, off.text);
    assert.deepEqual(e.look([view(1), view(2, 'aaaa')]), ['w1']);
    assert.equal(e.w('w2').blocked!.what, 'a build slot for fix 2');
    assert.deepEqual(e.look([view(1, e.ids[0]), view(2)]), ['w2']);
  });

test('w11596: with no end, one days away, or a day gone by, they are woken to go on without a slot', async (t) => {
  const e = await line(t);
  await e.set({ until_request: 'w4' });
  e.block(0);
  e.block(1);
  assert.deepEqual(e.look(), []);
  e.entry().at = iso(Date.now() - DAY);
  assert.match(e.agents.ffuSlotTurn('pc', e.ids[0]!).why, /^no slot is coming/);
  e.entry().at = iso(Date.now());
  delete e.entry().untilRequest;
  assert.equal(e.agents.ffuSlotTurn('pc', e.ids[0]!).ready, true, 'no end');
  e.entry().until = iso(Date.now() + 3 * DAY);
  assert.equal(e.machines.benchPrioritiesMsg('pc', {}).heavyBar?.keeps, undefined);
  assert.deepEqual(e.look().sort(), ['w1', 'w2']);
  assert.throws(() => e.block(0), /no new build slot is handed out on pc/);
});

test('w11596: a paused sleeper holds back nobody, and is offered another computer at once', async (t) => {
  const e = await line(t);
  await e.set({ until_request: 'w4' });
  e.block(0);
  const waits = slotWaitsOf(e.store.openWork.values(), Date.now());
  const r: FfuSlotsReport = { at: iso(NOW), max: 1, slots: [view(1, 'aaaa')] };
  assert.deepEqual(slotSleepers(waits, 'pc', r), []);
  const pc = { id: 'pc', online: true, room: true, report: r, paused: waits };
  const m5 = { id: 'm5', online: true, room: true, ffuSlotFree: true, report: { at: iso(NOW), max: 1, slots: [view(1)] } };
  assert.deepEqual(ffuMoveOffers([pc, m5], Date.now()).map((x) => [x.session, x.from, x.to, x.paused]), [[e.ids[0], 'pc', ['m5'], true]]);
  assert.deepEqual(ffuMoveOffers([pc, { ...m5, ffuSlotFree: false }], Date.now()), []);
});

test('w11596: paused time is not the slot\'s lateness, but two days of waiting is shown', () => {
  const v = (age: number, held?: number) =>
    blockerVerdict({ kind: 'ffuslot', ref: 'pc', what: 'x', at: iso(NOW - age), by: 'worker bbbb', ...(held === undefined ? {} : { heldUntil: iso(NOW - held) }) } as WorkBlocker, { now: NOW, online: () => true, ffuSlot: () => ({ ready: false, why: 'in line' }) } as unknown as BlockerFacts, 'w1').state;
  assert.deepEqual([v(HOUR), v(25 * HOUR), v(25 * HOUR, HOUR), v(47 * HOUR, 25 * HOUR), v(49 * HOUR, HOUR)], ['open', 'stuck', 'open', 'stuck', 'stuck']);
});

test('w11596: ffu-slot says to wait asleep, keeps the place, and lets another project\'s worker by', async (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const awake: Owners = Object.fromEntries(live.map((s) => [s, own('active')]));
  const asleep: Owners = { ...awake, bbbb2222: { ...own('blocked'), slotWait: iso(NOW + MIN) } };
  const as = (s: string, min: number, owners: Owners) => at(root, s, NOW + min * MIN, { live, owners });
  takeSlot(as('aaaa1111', 0, awake), { remote });
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 1, awake)), 4);
  const bar = (min: number, sessions: string[]) => writeHeavyBar(root, 'hub', { why: 'lag', sessions, keeps: 'until w4 closes' }, NOW + min * MIN);
  await bar(2, ['bbbb2222']);
  const again = as('bbbb2222', 3, awake);
  assert.equal(ffuSlotMain(['take'], again), 4, 'the code that says to wait');
  assert.match(again.said.join(''), /until w4 closes \(lag\).*ffu_slot: true.*your place in line is kept/);
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 4, asleep)), 4, 'the slot is held');
  releaseSlot(as('aaaa1111', 50, asleep));
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 51, asleep)), 0, 'the other project is not paused');
  assert.ok(readSlotState(root).waiters?.some((w) => w.session === 'bbbb2222'), 'its place is kept');
  releaseSlot(as('cccc3333', 52, asleep));
  await bar(53, []);
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 54, asleep)), 4, 'over: the slot is the sleeper\'s again');
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 55, { ...awake, bbbb2222: { ...own('active'), slotWait: iso(NOW + MIN) } })), 0);
});
