import { NOW, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import { ffuSlotMain, readSlotState, releaseSlot, sessionPriority, slotsReport, takeSlot } from '../machine/ffuSlots.ts';
import { priorityRank, type WorkItem } from '../shared/types.ts';
import type { CleanupFacts } from './cleanupFolders.ts';
import { slotLineRank } from './ffuSlotWait.ts';
import { ffuSlotLine } from './ffuSlotsView.ts';
import { ownersOf } from './resumable.ts';

/**
 * w10337: on m3 (2026-12-25) two ffu slots stayed empty for an hour with five workers in line. The portal woke one worker for a
 * slot; the daemon's own line put the workers still asleep before it, which cannot take a slot, until the grant ran out.
 */

const MIN = 60_000;
const iso = (min: number) => new Date(NOW + min * MIN).toISOString();
const sleeps = (since: number, granted = false, priority?: string): Owners[string] => ({
  requests: [{ id: 'w1', status: granted ? 'active' : 'blocked', with: true, ...(priority ? { priority } : {}) }] as Owners[string]['requests'],
  slotWait: iso(since),
  ...(granted ? { slotGranted: iso(40.5) } : {}),
});
const LIVE = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'];

/** aaaa1111 held the only slot; bbbb2222 (1 min) and cccc3333 (2 min) were refused and sleep; it is released at 40 min. */
function line(t: { after: (fn: () => void) => void }, bPriority?: string) {
  const { root, remote } = world(t);
  const awake: Owners = Object.fromEntries(LIVE.map((s) => [s, own('active')]));
  const asleep: Owners = { ...awake, bbbb2222: sleeps(1, false, bPriority), cccc3333: sleeps(2) };
  const granted: Owners = { ...asleep, cccc3333: sleeps(2, true) };
  const as = (s: string, min: number, owners: Owners) => at(root, s, NOW + min * MIN, { live: LIVE, owners });
  takeSlot(as('aaaa1111', 0, awake), { remote });
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 1, awake)), 4);
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 2, awake)), 4);
  releaseSlot(as('aaaa1111', 40, asleep));
  return { root, as, awake, asleep, granted };
}

for (const priority of [undefined, 'urgent'])
  test(`w10337: a worker resumed for a free slot takes it past an older ${priority ?? 'normal'} worker still asleep`, (t) => {
    const { root, as, asleep, granted } = line(t, priority);
    assert.equal(ffuSlotMain(['take'], as('cccc3333', 41, asleep)), 4, 'not resumed for it: the sleeper before it goes first');
    const c = as('cccc3333', 45, granted);
    assert.equal(ffuSlotMain(['take'], c), 0, c.said.join(''));
    assert.deepEqual(readSlotState(root).waiters?.map((w) => [w.session, w.since]), [['bbbb2222', iso(1)]], 'the sleeper keeps its place');
  });

test('w10337: a worker resumed for a slot goes before one that comes later, and before a more urgent one (w11473)', (t) => {
  const { as, asleep, granted } = line(t);
  const urgent = { ...granted, dddd4444: { requests: [{ id: 'w4', status: 'active', with: true, priority: 'urgent' }] } as Owners[string] };
  assert.equal(ffuSlotMain(['take'], as('dddd4444', 41, asleep)), 4, 'a later normal worker');
  assert.equal(ffuSlotMain(['take'], as('dddd4444', 42, granted)), 4, 'behind the resumed one too');
  assert.equal(ffuSlotMain(['take'], as('dddd4444', 42.5, urgent)), 4, 'an urgent worker asking now');
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 43, urgent)), 0);
});

test('w10337: neither a worker asking behind a sleeper nor a more urgent one holds the slot from the resumed one', (t) => {
  const { as, asleep, granted } = line(t, 'urgent');
  const high = (o: Owners): Owners => ({ ...o, dddd4444: { requests: [{ id: 'w4', status: 'active', with: true, priority: 'high' }] } as Owners[string] });
  assert.equal(ffuSlotMain(['take'], as('dddd4444', 41, high(asleep))), 4, 'nobody resumed: the urgent sleeper is next');
  const d = as('dddd4444', 42, high(granted));
  assert.equal(ffuSlotMain(['take'], d), 4, 'set aside for cccc3333 (w11473)');
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 43, high(granted))), 0);
  // Of the resumed worker's own priority and asking before it, but behind a sleeper.
  const mid = line(t);
  const later: Owners = { ...mid.asleep, dddd4444: sleeps(3, true) };
  delete (later.cccc3333 as { slotWait?: string }).slotWait;
  assert.equal(ffuSlotMain(['take'], mid.as('dddd4444', 41, mid.asleep)), 4);
  assert.equal(ffuSlotMain(['take'], mid.as('cccc3333', 42, later)), 4, 'behind the sleeper');
  const e = mid.as('dddd4444', 42.5, later);
  assert.equal(ffuSlotMain(['take'], e), 0, e.said.join(''));
});

test('w10337: a resume is good for one slot: given back, the older sleeper is next again', (t) => {
  const { as, granted } = line(t);
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 41, granted)), 0);
  releaseSlot(as('cccc3333', 42, granted));
  assert.equal(ffuSlotMain(['take'], as('cccc3333', 43, granted)), 4);
});

test('w10337: a slot swept from a worker long before does not use up its resume', (t) => {
  const { root, as, granted } = line(t);
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  Object.assign(st.slots[0], { freedFrom: 'cccc3333', freedAt: iso(39) });
  fs.writeFileSync(file, JSON.stringify(st));
  const c = as('cccc3333', 41, granted);
  assert.equal(ffuSlotMain(['take'], c), 0, c.said.join(''));
});

test('w10337: the portal ranks a sleeper by its most urgent open request, as the daemon does', () => {
  const w = (id: string, priority: string, over = {}) => ({ id, status: 'active', priority, sessionIds: ['bbbb2222'], ...over }) as unknown as WorkItem;
  const items = [w('w1', 'normal', { status: 'blocked' }), w('w2', 'urgent'), w('w3', 'frantic', { status: 'done' })];
  const facts = { owners: ownersOf([{ id: 'bbbb2222' }], items) } as unknown as CleanupFacts;
  assert.equal(slotLineRank(items, 'bbbb2222'), priorityRank('urgent'));
  assert.equal(sessionPriority(facts, 'bbbb2222'), slotLineRank(items, 'bbbb2222'));
  assert.equal(slotLineRank([w('w1', 'low')], 'bbbb2222'), priorityRank('low'));
  assert.equal(slotLineRank([], 'bbbb2222'), priorityRank('normal'));
});

test('w10337: a lost link or old facts (a daemon restart) cost no sleeping worker its place', (t) => {
  for (const lose of [{ connected: false }, { at: iso(20) }]) {
    const { root, as, asleep } = line(t);
    const d = as('dddd4444', 41, asleep);
    Object.assign(d.facts!, lose);
    assert.equal(ffuSlotMain(['take'], d), 0, 'a slot is never held back on it');
    assert.deepEqual(readSlotState(root).waiters?.map((w) => [w.session, w.since]), [['bbbb2222', iso(1)], ['cccc3333', iso(2)]]);
    const e = as('aaaa1111', 42, asleep);
    Object.assign(e.facts!, lose);
    assert.equal(ffuSlotMain(['take'], e), 4);
    assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session).sort(), ['aaaa1111', 'bbbb2222', 'cccc3333'], 'a refusal keeps them too');
    // One of them looks itself while the link is still lost: one entry, with its own first asking.
    const b = as('bbbb2222', 43, asleep);
    Object.assign(b.facts!, lose);
    assert.equal(ffuSlotMain(['take'], b), 4);
    assert.deepEqual(readSlotState(root).waiters?.filter((w) => w.session === 'bbbb2222').map((w) => w.since), [iso(1)]);
  }
});

test('w10337: a worker dropped from the line comes back at the time the portal says it went to sleep', (t) => {
  const { root, as, awake, asleep } = line(t);
  takeSlot(as('aaaa1111', 41, awake), {}); // the wait is over by these facts, so the line forgets both
  assert.equal(readSlotState(root).waiters, undefined);
  fs.rmSync(path.join(root, 'ffu-sandboxes', '.line-seen'), { recursive: true, force: true });
  assert.equal(ffuSlotMain(['take'], as('dddd4444', 42, asleep)), 4);
  assert.equal(ffuSlotMain(['take'], as('bbbb2222', 43, asleep)), 4);
  assert.equal(readSlotState(root).waiters?.find((w) => w.session === 'bbbb2222')?.since, iso(1));
});

test('w10337: the slot list and the report say when a released slot would be refused', (t) => {
  const { as, awake, asleep, granted } = line(t);
  const said = (owners: Owners, change = {}) => {
    const d = Object.assign(as('', 41, owners), change);
    const [slot] = slotsReport(d).slots;
    assert.equal(ffuSlotMain(['list'], d), 0);
    assert.ok(d.out.join('').includes(slot.why!), 'the list prints the same');
    return { slot, text: ffuSlotLine('m3', slot, () => undefined, NOW + 41 * MIN) };
  };
  const line1 = said(asleep);
  assert.equal(line1.slot.waits, 'line');
  assert.equal(line1.slot.free, true, 'placement reads the slot as before');
  assert.match(line1.text, /NEXT IN LINE .*next in line: bbbb2222 \(asleep in line/);
  assert.match(said(granted).text, /SET ASIDE .*set aside for cccc3333 until \d\d:\d\d UTC \(resumed to take it\)/);
  const admission = { mode: () => 'on' as const, sizeOf: () => ({ gb: 0, whole: true }), log: () => {} };
  const short = said(awake, { admission, freeGB: () => 20 });
  assert.equal(short.slot.waits, 'disk');
  assert.match(short.text, /WAITS FOR DISK .*needs 14(\.0)? GB/);
  let walks = 0;
  const free = said(awake, { admission: { ...admission, sizeOf: () => (walks++, { gb: 0, whole: true }) }, freeGB: () => 40 });
  assert.equal(walks, 0, 'with room for a cold build no free slot is walked');
  assert.equal(free.slot.waits, undefined);
  assert.match(free.text, /FREE \(released\)/);
});

test('w10337: the portal tells the daemon which sleeper it resumed for a slot', () => {
  const now = Date.now();
  const w = { id: 'w1', status: 'active', priority: 'normal', sessionIds: ['bbbb2222'], slotGrants: [{ session: 'bbbb2222', machine: 'm3', since: new Date(now - 30 * MIN).toISOString(), at: new Date(now - MIN).toISOString() }] } as unknown as WorkItem;
  const mark = () => ownersOf([{ id: 'bbbb2222' }], [w]).bbbb2222;
  assert.equal(mark().slotGranted, w.slotGrants![0].at);
  w.slotGrants![0].at = new Date(now - 11 * MIN).toISOString();
  assert.equal(mark().slotGranted, undefined, 'the grant ran out');
});

test('w10337: the clean-up facts carry the portal\'s disk lines, never daemon.json\'s from before its welcome', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337w-'));
  const pool = { root: path.join(root, 'sandboxes'), max: 0, diskWarnGB: 50, diskCriticalGB: 20 };
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w10337-box', token: 't', repoPath: root, appDir: root, claude: 'definitely-not-a-claude-binary', maxEventsFile: null, sandboxes: pool } as unknown as ConstructorParameters<typeof Daemon>[0]);
  t.after(() => {
    d.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const dd = d as unknown as { cleanupFacts(): CleanupFacts; writeCleanupFacts(): void; onMessage(m: unknown): unknown };
  assert.deepEqual([dd.cleanupFacts().warnFreeGB, dd.cleanupFacts().criticalFreeGB], [undefined, undefined]);
  let written = 0;
  dd.writeCleanupFacts = () => void written++;
  dd.onMessage({ type: 'welcome', machineId: 'w10337-box', maxSessions: 1, sessions: [], sandboxes: { ...pool, diskWarnGB: 15, diskCriticalGB: 10 } });
  assert.deepEqual([dd.cleanupFacts().warnFreeGB, dd.cleanupFacts().criticalFreeGB], [15, 10]);
  assert.ok(written >= 1, 'and are written at once');
});

test('w10337: until the welcome a daemon cleans up to the standard disk lines, not its daemon.json\'s; a computer\'s own line comes from the portal', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337l-'));
  fs.mkdirSync(path.join(root, 'ffu-sandboxes'));
  const pool = { root: path.join(root, 'sandboxes'), maxSandboxes: 0, maxAgentsPerSandbox: 1, maxUnity: 0, diskWarnGB: 50, diskCriticalGB: 25 };
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w10337-box', token: 't', root, repoPath: root, appDir: root, claude: 'definitely-not-a-claude-binary', maxEventsFile: null, sandboxes: pool } as unknown as ConstructorParameters<typeof Daemon>[0]);
  t.after(() => {
    d.shutdown();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });
  const dd = d as unknown as { currentPool(): typeof pool; ffuFloorStep(): { floorBytes: number } | undefined; pool: { settings: typeof pool }; onMessage(m: unknown): unknown };
  const lines = () => [dd.currentPool().diskWarnGB, dd.currentPool().diskCriticalGB, dd.pool.settings.diskWarnGB, dd.pool.settings.diskCriticalGB];
  const floorGB = () => (dd.ffuFloorStep()?.floorBytes ?? 0) / 1024 ** 3;
  assert.deepEqual(lines(), [15, 10, 15, 10]);
  assert.equal(floorGB(), 30, 'a daemon.json at 50 made this 64, so warm targets went while the portal was away');
  assert.equal(dd.currentPool().root, pool.root, 'the rest of its pool is daemon.json\'s');
  dd.onMessage({ type: 'welcome', machineId: 'w10337-box', maxSessions: 1, sessions: [], sandboxes: { ...pool, diskWarnGB: 40, diskCriticalGB: 20 } });
  assert.deepEqual(lines(), [40, 20, 40, 20]);
  assert.equal(floorGB(), 54);
});
