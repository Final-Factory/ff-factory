import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import { cargoFloorGB, cargoShortOf, isCargoShortWhy } from '../shared/capacity.ts';
import { CleanupRunner, passLineBytes, runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { DiskRefusals } from './diskRefusals.ts';
import { ffuFloorRetryMinutes, ffuFloorStepOf, ffuRoom, ffuRoomLineGB, releasedTargetsOldestFirst, runFfuFloor, underFfuFloor, type FfuFloorStep } from './ffuFloor.ts';
import { ffuFloorModeLine, ffuSlotBusyNow, installLeftoverSettings, newestTopWrite, runnerFirstSettings, type ProcLite } from './installLeftovers.ts';
import { cleanupPass } from './staleOutput.ts';
import { NOW, plan, rel, target } from './ffuSlotsTestKit.ts';
import { writeCargoUnit, type FakeUnit } from './cargoGraphFixture.ts';

const GB = 1024 ** 3;

test('w10337: a pass starts above the floor under which FFU work is refused, by the sandbox drive alone', () => {
  assert.ok(ffuRoomLineGB(15) > cargoFloorGB(15), 'the line is above the floor');
  assert.equal(ffuRoomLineGB(15), 45);
  assert.equal(ffuRoomLineGB(40), 59, 'a higher warn line raises both');
  const base = { mode: 'on' as const, hasSlots: true, warnGB: 15 };
  const room = { lineGB: 45, floorGB: 30 };
  assert.deepEqual(ffuRoom({ ...base, sandboxFreeBytes: 28 * GB }), room);
  assert.deepEqual(ffuRoom({ ...base, mode: 'warn', sandboxFreeBytes: 28 * GB }), room, 'warn holds back only the last step');
  assert.equal(ffuRoom({ ...base, mode: 'off', sandboxFreeBytes: 28 * GB }), undefined);
  assert.equal(ffuRoom({ ...base, hasSlots: false, sandboxFreeBytes: 28 * GB }), undefined);
  assert.equal(ffuRoom({ ...base, sandboxFreeBytes: 200 * GB }), undefined, 'a full home drive does not clear the sandbox drive');
  assert.equal(ffuRoom({ ...base, sandboxFreeBytes: undefined }), undefined);
  assert.equal(passLineBytes({ softFreeGB: 20, room }, undefined), 45 * GB);
  assert.equal(passLineBytes({ softFreeGB: 60, room }, undefined), 60 * GB, 'never lowered');
  assert.equal(passLineBytes({ softFreeGB: 20 }, 900 * GB), 20 * GB);
  assert.equal(passLineBytes({ softFreeGB: 20, room }, 100 * GB), 35 * GB, 'a small drive: a quarter of it is under the floor, the line is not');
  assert.equal(underFfuFloor(29 * GB, 15), true);
  assert.equal(underFfuFloor(30 * GB, 15), false);
  assert.equal(underFfuFloor(undefined, 15), false);
});

const item = (p: string): CleanupItem => ({ path: p, rule: 'ffu-slot-target', why: 'released', base: '/w', ffuSlot: { id: p, mark: '' } });

function floorStep(o: { mode?: 'warn' | 'on'; free: number; items: string[]; each: number; late?: boolean }) {
  let free = o.free;
  const said: string[] = [];
  const gone: string[] = [];
  const step: FfuFloorStep = {
    mode: o.mode ?? 'on',
    floorBytes: 30 * GB,
    free: async () => free,
    plan: async () => o.items.map(item),
    size: async () => o.each,
    report: (t) => said.push(t),
  };
  const remove = async (items: CleanupItem[]) => {
    for (const i of items) gone.push(i.path);
    if (!o.late) free += o.each * items.length;
    return { removed: items.map((i) => ({ path: i.path, bytes: o.each, rule: i.rule, why: i.why })), failed: [], bytes: o.each * items.length };
  };
  return { step, remove, said, gone };
}

test('w10337: the last step takes released targets only until the floor is met', async () => {
  const a = floorStep({ free: 18 * GB, items: ['slot1', 'slot2', 'slot3'], each: 8 * GB });
  assert.equal((await runFfuFloor(a.step, a.remove))!.bytes, 16 * GB);
  assert.deepEqual(a.gone, ['slot1', 'slot2'], 'slot3, the warmest, stays');

  const late = floorStep({ free: 18 * GB, items: ['slot1', 'slot2', 'slot3'], each: 8 * GB, late: true });
  await runFfuFloor(late.step, late.remove);
  assert.deepEqual(late.gone, ['slot1', 'slot2'], 'a drive that shows the freed space late loses no more');

  const roomy = floorStep({ free: 31 * GB, items: ['slot1'], each: 8 * GB });
  assert.equal(await runFfuFloor(roomy.step, roomy.remove), undefined);
  assert.deepEqual(roomy.gone, []);
});

test('w10337: in warn mode the last step removes nothing and says what would go', async () => {
  const w = floorStep({ mode: 'warn', free: 18 * GB, items: ['slot1', 'slot2', 'slot3'], each: 8 * GB });
  assert.equal(await runFfuFloor(w.step, w.remove), undefined);
  assert.deepEqual(w.gone, []);
  assert.match(w.said[0], /warn-only, would remove 2 released slot target\(s\), 16\.0 GB/);
  assert.doesNotMatch(w.said[0], /slot3/);
});

/** A process list that was read and names no slot. */
const OTHER: ProcLite[] = [{ pid: 1, ppid: 0, cmd: '/sbin/init' }];

const slots = (root: string, list: Record<string, unknown>[]) => fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: list }));
type Place = { pid: number; exe?: string; cwd?: string };

/**
 * A real pass over an install folder with a drive of 18 GB free, the first two steps absent: the daemon's own step from its
 * daemon.json value (ffuFloorStepOf), and its own re-check unless `busyNow` stands in. `before` runs ahead of each re-check.
 */
async function passOver(root: string, mode: string | undefined, inUse: string[], busyNow?: (it: CleanupItem) => Promise<string | undefined>, o: { guard?: Partial<CleanupGuard>; before?: (it: CleanupItem) => void; planned?: () => void; procs?: () => ProcLite[]; places?: () => Place[] } = {}) {
  const guard: CleanupGuard = { keep: [], inUse, home: path.join(root, 'home'), ...o.guard };
  const procs = async () => (o.procs ? o.procs() : OTHER);
  const places = async () => (o.places ? o.places() : []);
  const check = busyNow ?? ffuSlotBusyNow(root, async () => OTHER, () => guard, Date.now, places, procs);
  const step = ffuFloorStepOf({ cfg: { root, ffuFloorMode: mode }, floorBytes: 30 * GB, free: async () => 18 * GB, guard: () => guard, procs, places });
  return cleanupPass({
    opts: { stale: false, dryRun: false },
    guard,
    mode: 'on',
    regular: async () => [],
    stale: async () => ({ items: [], listed: [] }),
    root,
    busyNow: async (it) => (o.before?.(it), check(it)),
    ...(step ? { floor: { ...step, plan: async () => { const items = await step.plan(); o.planned?.(); return items; } } } : {}),
  });
}

test('w10337: a real pass takes released slots oldest first, and never a held or just written one', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 2);
  target(root, 'slot2', 9);
  target(root, 'slot3', 30); // held by a worker that can resume
  target(root, 'slot4', 0); // written a moment ago
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1' }, { id: 'slot2' }, { id: 'slot3', holder: 'abc' }, { id: 'slot4' }] }));
  const inUse = [path.join(root, 'tmp', 'ffa-abc')];
  const there = (s: string) => fs.existsSync(path.join(root, 'ffu-sandboxes', s, 'target'));

  assert.equal((await passOver(root, 'warn', inUse)).removed.length, 0);
  assert.ok(there('slot1') && there('slot2'), 'warn removes nothing');

  const kept = await passOver(root, 'on', inUse, async (it) => (it.path.includes('slot2') ? 'taken since the plan' : undefined));
  assert.deepEqual(kept.removed.map((r) => rel(root, r.path)), ['ffu-sandboxes/slot1/target']);
  assert.ok(there('slot2'), 'the re-check right before the removal holds');

  target(root, 'slot1', 2);
  const run = await passOver(root, 'on', inUse);
  assert.deepEqual(run.removed.map((r) => rel(root, r.path)), ['ffu-sandboxes/slot2/target', 'ffu-sandboxes/slot1/target']);
  assert.ok(there('slot3') && there('slot4'));
  assert.ok(fs.existsSync(path.join(root, 'ffu-sandboxes', 'slot2', 'ffu', 'Cargo.toml')), 'the checkout is never touched');
});

test('w10337: ffuFloorMode is on unless daemon.json says otherwise, and off and warn are the way back', () => {
  assert.equal(runnerFirstSettings({}).ffuFloorMode, 'on');
  assert.equal(runnerFirstSettings({ ffuFloorMode: 'warn' }).ffuFloorMode, 'warn');
  assert.equal(runnerFirstSettings({ ffuFloorMode: 'yes' }).ffuFloorMode, 'warn', 'a mistyped value never deletes');
  assert.equal(runnerFirstSettings({ ffuFloorMode: 'off' }).ffuFloorMode, 'off');
  assert.equal(runnerFirstSettings({ ffuFloorMode: 'on' }).ffuFloorMode, 'on');
  assert.equal(installLeftoverSettings({ ffuFloorMode: 'yes' }).ffuFloorMode, 'warn');
  assert.match(ffuFloorModeLine({ ffuFloorMode: 'off' }), /: off \(daemon\.json ffuFloorMode\) \(w10337\)/);
});

function runner(o: { free: number; soft?: number; freed?: number; hold?: string }) {
  let now = Date.parse('2026-12-23T08:00:00Z');
  const passes: string[] = [];
  const notices: (string | undefined)[] = [];
  let hold = o.hold;
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: o.soft ?? 20, room: { lineGB: 45, floorGB: 30 } }),
    diskPaths: () => ['/'],
    statfs: async () => ({ free: o.free * GB, total: 900 * GB }),
    pass: async (low) => (passes.push(low ? 'low' : 'not low'), { removed: [], failed: [], bytes: (o.freed ?? 0) * GB }),
    consumers: async () => [],
    log: () => {},
    done: (_s, notice) => void notices.push(notice),
    hold: () => hold,
    holdFloorGB: () => 20,
    now: () => now,
  });
  return { r, passes, notices, later: (min: number) => (now += min * 60_000), release: () => (hold = undefined) };
}

test('w10337: a refusal starts a pass at once, not one after another, nor beside a timed run', async () => {
  const a = runner({ free: 27 });
  assert.equal(await a.r.forRoom(), 'ran');
  assert.deepEqual(a.passes, ['low']);
  a.later(2);
  assert.equal(await a.r.forRoom(), 'recent');
  a.later(4);
  assert.equal(await a.r.forRoom(), 'ran', 'sooner than the 15 min between low passes');

  const held = runner({ free: 27, hold: 'a timed run is in flight here' });
  assert.equal(await held.r.forRoom(), 'held');
  assert.deepEqual(held.passes, []);
  held.release();
  assert.equal(await held.r.forRoom(), 'ran');
  assert.equal(await runner({ free: 12, hold: 'a timed run is in flight here' }).r.forRoom(), 'ran', 'under the hold floor it runs anyway');
});

test('w10337: the FFU line starts low passes, and only the soft threshold says the computer is short', async () => {
  const above = runner({ free: 35 });
  await above.r.tick();
  assert.deepEqual(above.passes, ['low']);
  assert.deepEqual(above.notices, [undefined]);
  assert.equal(above.r.last?.belowSoft, false, 'the disk meter, the slot caches and ff-leftovers read this');
  assert.equal(above.r.last?.softFreeGB, 20);
  const below = runner({ free: 15 });
  await below.r.tick();
  assert.match(below.notices[0] ?? '', /below the soft threshold of 20 GB/);
  assert.equal(below.r.last?.belowSoft, true);
});

test('w10337: between the floor and the line a pass that freed little waits an hour, one that freed something 15 min', async () => {
  const passesIn = async (o: { free: number; freed?: number }, min: number) => {
    const a = runner(o);
    await a.r.tick();
    a.later(min);
    await a.r.tick();
    return a.passes.length;
  };
  assert.equal(await passesIn({ free: 40 }, 16), 1);
  assert.equal(await passesIn({ free: 40 }, 61), 2);
  assert.equal(await passesIn({ free: 40, freed: 3 }, 16), 2);
  assert.equal(await passesIn({ free: 28 }, 16), 2, 'under the floor nothing slows it');
});

test('w10337: the last step keeps a slot freed from a worker that can resume, and everything on an unread process list', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337f-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const t1 = target(root, 'slot1', 5);
  const state = path.join(root, 'ffu-sandboxes', 'slots.json');
  const freed = JSON.stringify({ slots: [{ id: 'slot1', freedFrom: 'wait0001' }] });
  fs.writeFileSync(state, freed);
  const waiting = [path.join(root, 'tmp', 'ffa-wait0001')];
  const planned = async (o: { inUse?: string[]; procs?: ProcLite[] }) => (await plan(root, { low: true, critical: true, scope: 'ffu-slots', floor: true, procs: OTHER, ...o })).items;
  assert.deepEqual(await planned({ inUse: waiting }), [], 'its request is open: it keeps its build output');
  assert.deepEqual(await planned({ procs: [] }), [], 'an empty list was not read');
  const [it] = await planned({});
  assert.equal(it.path, t1);

  // The same two, at the check right before the removal.
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(root, 'home') };
  let procs: ProcLite[] = OTHER;
  const check = ffuSlotBusyNow(root, async () => OTHER, () => guard, () => NOW, async () => [], async () => procs);
  assert.equal(await check(it), undefined);
  procs = [];
  assert.match((await check(it)) ?? '', /process list could not be read/);
  procs = OTHER;
  guard.inUse.push(...waiting);
  assert.match((await check(it)) ?? '', /holder wait0001 runs or can resume again/);
});

test('w10337: a slot taken while its target is measured keeps it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337r-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const t1 = target(root, 'slot1', 5);
  let asked = 0;
  const run = await runCleanup([{ ...item(t1), base: path.dirname(t1) }], { keep: [], inUse: [], home: path.join(root, 'home') }, async () => (++asked > 1 ? 'ffu slot1 was taken since the plan' : undefined));
  assert.equal(asked, 2);
  assert.ok(fs.existsSync(t1));
  assert.match(run.failed[0].why, /taken since the plan/);
});

test('w10337: ffuSlotLowMode "whole" takes a released target only under the floor, not for the line above it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337w-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 5);
  const n = async (aboveFfuFloor: boolean) => (await plan(root, { low: true, aboveFfuFloor, scope: 'ffu-slots', settings: { ffuSlotLowMode: 'whole' } })).items.length;
  assert.deepEqual([await n(true), await n(false)], [0, 1]);
});

test('w10337: a disk refusal is said once an hour and asks its computer for a pass at most every 10 min', () => {
  let now = 0;
  const asked: string[] = [];
  const lines: string[] = [];
  let online = true;
  const d = new DiskRefusals({ ask: (id) => (online ? (asked.push(id), true) : false), log: (l) => lines.push(l), now: () => now });
  const why = `m5: ${cargoShortOf(17 * GB, 15)}`;
  assert.ok(isCargoShortWhy(why));
  d.note('w1', 'm5', 'm5: all 4 of its ffu build slots are held (up to 4), so a new FFU worker there waits for one (w7548)');
  assert.deepEqual([asked, lines], [[], []], 'full slots are no disk refusal');
  online = false;
  d.note('w1', 'm5', why);
  assert.equal(lines.length, 1);
  online = true;
  d.note('w1', 'M5', why);
  d.note('w2', 'm5', why);
  assert.deepEqual(asked, ['m5'], 'an ask that did not go out is made again');
  assert.equal(lines.length, 2);
  now += 11 * 60_000;
  d.note('w1', 'm5', why);
  assert.equal(asked.length, 2);
  assert.equal(lines.length, 2);
  now += 60 * 60_000;
  d.note('w1', 'm5', why);
  assert.equal(lines.length, 3);
});

test('w10337: a low pass above the floor keeps a held slot\'s units of the last days; under it only what the last build used', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337h-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const tgt = path.join(root, 'ffu-sandboxes', 'slot1', 'target');
  const unit = (name: string, hash: string, ageH: number): FakeUnit => ({ name, hash: hash.repeat(16), fp: BigInt(ageH + 100), workspace: true, ageH });
  for (const u of [unit('ffu_sim', 'a', 1), unit('ffu_sim', 'b', 20), unit('ffu_sim', 'c', 60)]) writeCargoUnit(tgt, u, NOW);
  fs.mkdirSync(path.join(root, 'ffu-sandboxes', 'slot1', 'ffu'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0001' }] }));
  const swept = async (aboveFfuFloor: boolean) => {
    const p = await plan(root, { low: true, aboveFfuFloor, inUse: [path.join(root, 'tmp', 'ffa-live0001')] });
    const rlibs = p.items.flatMap((i) => i.members ?? []).map((m) => path.basename(m)).filter((m) => m.endsWith('.rlib'));
    return rlibs.map((m) => m[m.indexOf('-') + 1]).sort();
  };
  assert.deepEqual(await swept(true), ['c'], 'raised line: the 48 h window, as any pass');
  assert.deepEqual(await swept(false), ['b', 'c'], 'refused FFU work: down to the last build');
});

test('w10337: under the floor a busy slot is judged again within 2 min, never later than configured', () => {
  assert.equal(ffuFloorRetryMinutes(false, 10), 10);
  assert.equal(ffuFloorRetryMinutes(true, 10), 2);
  assert.equal(ffuFloorRetryMinutes(true, 1), 1);
});

test('w10337: the switch, from daemon.json through to the disk: unset removes, warn, off and a mistyped value keep', async (t) => {
  for (const [value, gone] of [[undefined, true], ['on', true], ['warn', false], ['yes', false], ['off', false]] as const) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337s-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const t1 = target(root, 'slot1', 5);
    slots(root, [{ id: 'slot1' }]);
    await passOver(root, value, []);
    assert.equal(fs.existsSync(t1), !gone, String(value));
  }
});

test('w10337: a slot taken, or a program started, at the moment of the rename gets its target back whole', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337m-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const t1 = target(root, 'slot1', 5);
  const state = path.join(root, 'ffu-sandboxes', 'slots.json');
  fs.writeFileSync(state, JSON.stringify({ slots: [{ id: 'slot1' }] }));
  const files = () => (fs.readdirSync(t1, { recursive: true }) as string[]).sort();
  const before = files();
  let procs: ProcLite[] = OTHER;
  let places: Place[] = [];
  /** The real pass and re-check, with `act` run once the folder has its other name. */
  const passWith = (act: (movedTo: string) => void) => passOver(root, 'on', [], undefined, { before: (it) => it.movedTo && act(it.movedTo), procs: () => procs, places: () => places });

  const taken = await passWith(() => fs.writeFileSync(state, JSON.stringify({ slots: [{ id: 'slot1', holder: 'new00001', takenAt: 'now' }] })));
  assert.match(taken.failed[0].why, /was taken since the plan.*put back/);
  assert.deepEqual(files(), before);
  fs.writeFileSync(state, JSON.stringify({ slots: [{ id: 'slot1' }] }));

  const named = await passWith(() => (procs = [...OTHER, { pid: 7, ppid: 1, cmd: `${t1}/debug/deps/sim-1 --test` }]));
  assert.match(named.failed[0].why, /pid 7.*put back/);
  assert.deepEqual(files(), before);
  procs = OTHER;

  const moved = await passWith((m) => (places = [{ pid: 8, exe: path.join(m, 'debug', 'deps', 'sim-1') }]));
  assert.match(moved.failed[0].why, /pid 8.*put back/, 'its executable shows the new name');
  assert.deepEqual(files(), before);
  places = [];

  assert.equal((await passWith(() => {})).removed.length, 1);
  assert.deepEqual(fs.readdirSync(path.dirname(t1)).filter((n) => n.startsWith('target')), [], 'nor a renamed copy left');
});

test('w10337: a target is kept while anything about its worker, its slot or its place is not known', async (t) => {
  const world = (list: Record<string, unknown>[]) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337k-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
    const t1 = target(root, 'slot1', 5);
    slots(root, list);
    return { root, t1, waiting: { resumable: [path.join(root, 'tmp', 'ffa-wait0001')] } };
  };
  const state = (root: string) => path.join(root, 'ffu-sandboxes', 'slots.json');

  const early = world([{ id: 'slot1', holder: 'wait0001' }]);
  await passOver(early.root, 'on', [], undefined, { guard: { resumable: [path.join(early.root, 'tmp')], waitersUnknown: true } });
  assert.ok(fs.existsSync(early.t1), 'before the portal says who waits');
  const guard: CleanupGuard = { keep: [], inUse: [], home: path.join(early.root, 'home'), waitersUnknown: true };
  const check = ffuSlotBusyNow(early.root, async () => OTHER, () => guard, Date.now, async () => [], async () => OTHER);
  assert.match((await check({ path: early.t1, rule: 'ffu-slot-target', why: '', ffuSlot: { id: 'slot1', mark: 'wait0001@@', strict: true } })) ?? '', /has not said yet/);

  for (const who of [{ holder: 'wait0001' }, { freedFrom: 'wait0001' }]) {
    const kept = world([{ id: 'slot1', lastHolder: 'wait0001', ...who }]);
    await passOver(kept.root, 'on', [], undefined, { guard: kept.waiting });
    assert.ok(fs.existsSync(kept.t1), `its worker can resume and did not give it back: ${JSON.stringify(who)}`);
  }
  const released = world([{ id: 'slot1', lastHolder: 'wait0001', usedAt: 'a' }]);
  const taken = await passOver(released.root, 'on', [], undefined, { guard: released.waiting, planned: () => slots(released.root, [{ id: 'slot1', lastHolder: 'wait0001', holder: 'wait0001', usedAt: 'b' }]) });
  assert.match(taken.failed[0].why, /was taken since the plan/, 'taken again before the delete');
  assert.ok(fs.existsSync(released.t1));
  slots(released.root, [{ id: 'slot1', lastHolder: 'wait0001', usedAt: 'c' }]);
  const gone = await passOver(released.root, 'on', [], undefined, { guard: released.waiting });
  assert.equal(gone.removed.length, 1, 'its worker gave the slot back itself: its open request (it waits on CI, say) keeps nothing');
  assert.ok(!fs.existsSync(released.t1));

  for (const text of ['{"slots":[{"id":"slot1","hol', '{}', undefined]) {
    const cut = world([]);
    if (text === undefined) fs.rmSync(state(cut.root));
    else fs.writeFileSync(state(cut.root), text);
    await passOver(cut.root, 'on', []);
    assert.ok(fs.existsSync(cut.t1), `slot state ${text}`);
    const later = world([{ id: 'slot1' }]);
    const run = await passOver(later.root, 'on', [], undefined, { planned: () => (text === undefined ? fs.rmSync(state(later.root)) : fs.writeFileSync(state(later.root), text)) });
    assert.match(run.failed[0].why, /slot state/, 'the same between the plan and the delete');
    assert.ok(fs.existsSync(later.t1));
  }
  const unnamed = world([{ id: 'slot2' }]);
  await passOver(unnamed.root, 'on', []);
  assert.ok(fs.existsSync(unnamed.t1), 'a slot the state does not name');

  const written = world([{ id: 'slot1' }]);
  const run = await passOver(written.root, 'on', [], undefined, { planned: () => fs.writeFileSync(path.join(written.t1, 'debug', 'fresh.bin'), 'x') });
  assert.match(run.failed[0].why, /within the settle time/);
  assert.ok(fs.existsSync(written.t1));
});

test('w10337: a copy a program runs from is not deleted when its folder was made again', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337c-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const t1 = target(root, 'slot1', 5);
  slots(root, [{ id: 'slot1' }]);
  let copy = '';
  const run = await passOver(root, 'on', [], undefined, {
    before: (it) => {
      if (!it.movedTo) return;
      copy = it.movedTo;
      fs.mkdirSync(t1);
    },
    places: () => (copy ? [{ pid: 8, exe: path.join(copy, 'debug', 'deps', 'sim-1') }] : []),
  });
  assert.match(run.failed[0].why, /renamed, not deleted/);
  assert.ok(fs.existsSync(path.join(copy, 'debug', 'deps', 'x.rlib')));
});

test('w10337: a slot folder that is a link to somewhere else keeps what it points at', { skip: process.platform === 'win32' }, async (t) => {
  const [root, outside] = ['a', 'b'].map(() => fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337l-')));
  t.after(() => [root, outside].forEach((d) => fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 })));
  const there = target(outside, 'slot1', 5);
  fs.symlinkSync(path.join(outside, 'ffu-sandboxes'), path.join(root, 'ffu-sandboxes'));
  slots(root, [{ id: 'slot1' }]);
  assert.equal((await passOver(root, 'on', [])).removed.length, 0);
  assert.ok(fs.existsSync(there));
});

test('w10337: until the portal has said which workers wait, the daemon tells its clean-up that nobody knows', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337d-'));
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w10337-box', token: 't', repoPath: root, appDir: root, claude: 'definitely-not-a-claude-binary', maxEventsFile: null });
  t.after(() => {
    d.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const dd = d as unknown as { cleanupGuard(): CleanupGuard; welcomed: boolean; owners?: Record<string, string> };
  assert.equal(dd.cleanupGuard().waitersUnknown, true);
  dd.welcomed = true;
  dd.owners = undefined;
  assert.equal(dd.cleanupGuard().waitersUnknown, true, 'a portal that names no owners');
  dd.owners = {};
  assert.equal(dd.cleanupGuard().waitersUnknown, undefined);
});
