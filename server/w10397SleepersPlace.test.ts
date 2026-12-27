import { NOW, age, at, own, world, type Owners } from './ffuSlotsTestKit.ts';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Daemon } from '../machine/daemon.ts';
import { SLEEPERS_DIR, keepSetAsides, keepSleepers, readSleepers, withSetAsides } from '../machine/ffuSlotPlaces.ts';
import { ffuSlotMain, readSlotState, releaseSlot, sessionPriority, slotsBase, sweepSlots, takeSlot } from '../machine/ffuSlots.ts';
import { priorityRank } from '../shared/types.ts';
import type { CleanupFacts } from './cleanupFolders.ts';

/**
 * w10397: LothDesktop, 2026-12-26: a worker waited for a slot from 22:14Z the day before, and its place in line began again at
 * 14:53Z, behind three workers that asked later. A sleeping worker's place was kept by the portal's word alone, and two portals
 * share that computer: a silent daemon, a move between the portals or a set-aside that ran out before the worker started lost it.
 */

const MIN = 60_000;
const iso = (min: number) => new Date(NOW + min * MIN).toISOString();
const asleep = (since = 1, extra: Partial<Owners[string]> = {}): Owners[string] => ({ ...own('blocked'), slotWait: iso(since), ...extra });

/** One slot, held by aaaa1111; bbbb2222 (portal "ff") asked at minute 1 and sleeps in line; cccc3333 (portal "hub") asked at minute 5. */
function line(t: TestContext) {
  const { root, remote } = world(t);
  const base = slotsBase(root);
  const live = ['aaaa1111', 'cccc3333'];
  takeSlot(at(root, 'aaaa1111', NOW, { live }), { remote });
  const as = (session: string, min: number, facts: Partial<CleanupFacts>) => {
    const d = at(root, session, NOW + min * MIN, { live, max: 1 });
    d.facts = withSetAsides({ ...d.facts!, ...facts }, base, d.now());
    return d;
  };
  const take = (session: string, min: number, facts: Partial<CleanupFacts>) => ffuSlotMain(['take'], as(session, min, facts));
  const keep = (by: string, owners: Owners, min: number) => keepSleepers(base, by, owners, NOW + min * MIN, { rank: (id) => sessionPriority({ owners } as CleanupFacts, id), served: () => false });
  const since = (session: string) => readSlotState(root).waiters?.find((w) => w.session === session)?.since;
  const working: Owners = { aaaa1111: own('active'), cccc3333: own('active') };
  assert.equal(take('bbbb2222', 1, { live: [...live, 'bbbb2222'], owners: { ...working, bbbb2222: own('active') } }), 4);
  assert.equal(take('cccc3333', 5, { owners: { ...working, bbbb2222: asleep() } }), 4);
  const free = (min: number) => releaseSlot(as('aaaa1111', min, { owners: working }));
  return { root, base, as, take, keep, since, free, working };
}

test('w10397: a sleeper keeps its turn while the other daemon on the computer is silent', (t) => {
  const { take, keep, free, since } = line(t);
  for (let m = 2; m <= 60; m += 2) keep('ff', { bbbb2222: asleep() }, m);
  const silent = { connected: false, owners: undefined };
  assert.equal(take('cccc3333', 60, silent), 4);
  assert.equal(since('bbbb2222'), iso(1));
  free(61);
  assert.equal(take('cccc3333', 62, silent), 4, 'the slot is the sleeper\'s, who asked first');
  assert.equal(take('cccc3333', 80, silent), 0, 'nobody said for 15 min that it still sleeps: its slot is not kept idle');
});

test('w10397: a place survives a move to the other portal, which neither portal vouches for meanwhile', (t) => {
  const { root, take, keep, since, working, free } = line(t);
  keep('ff', { bbbb2222: asleep() }, 60);
  keep('ff', {}, 62);
  // Neither portal knows it, for longer than any stamp stands
  const between = { owners: working, known: ['aaaa1111', 'cccc3333'] };
  for (const m of [63, 95, 130]) {
    age(root, 'slot1', NOW + m * MIN); // its holder still builds
    assert.equal(take('cccc3333', m, between), 4);
  }
  assert.equal(since('bbbb2222'), iso(1));
  keep('hub', { bbbb2222: asleep(131) }, 131);
  const there = { owners: { ...working, bbbb2222: asleep(131) } };
  assert.equal(take('cccc3333', 131, there), 4);
  assert.equal(since('bbbb2222'), iso(1), 'the new portal\'s later wait does not move it back');
  free(132);
  assert.equal(take('cccc3333', 133, there), 4);
  assert.equal(take('bbbb2222', 134, { ...there, live: ['bbbb2222', 'cccc3333'] }), 0);
});

test('w10397: a worker whose set-aside ran out before it could start keeps its place, and no slot', (t) => {
  const { root, base, as, take, keep, since, free, working } = line(t);
  keep('ff', { bbbb2222: asleep() }, 60);
  const late = { bbbb2222: { ...own('active'), slotWait: iso(1), slotGranted: iso(61) } };
  keepSetAsides(base, 'ff', late, NOW + 61 * MIN);
  keep('ff', late, 61);
  keep('ff', late, 72);
  assert.equal(readSleepers(base, NOW + 72 * MIN).bbbb2222.asleep, false);
  const facts = { owners: { ...working, ...late } };
  sweepSlots(as('', 73, facts));
  assert.equal(take('cccc3333', 73, facts), 4);
  assert.equal(since('bbbb2222'), iso(1));
  free(74);
  assert.equal(take('cccc3333', 75, facts), 0, 'it asks for nothing now');
  assert.equal(take('bbbb2222', 85, { ...facts, live: ['bbbb2222', 'cccc3333'] }), 4);
  assert.equal(since('bbbb2222'), iso(1), 'started late, it is first in line again');
  assert.equal(readSlotState(root).waiters?.[0].session, 'bbbb2222');
});

test('w10397: a worker whose start is refused for two hours keeps its place, and holds back nobody meanwhile', (t) => {
  const { root, base, as, take, keep, since, free, working } = line(t);
  keep('ff', { bbbb2222: asleep() }, 60);
  const late = { bbbb2222: { ...own('active'), slotWait: iso(1), slotGranted: iso(61) } };
  keepSetAsides(base, 'ff', late, NOW + 61 * MIN);
  const facts = { owners: { ...working, ...late } };
  for (let m = 61; m <= 180; m += 2) {
    keep('ff', late, m);
    age(root, 'slot1', NOW + m * MIN); // its holder still builds
    sweepSlots(as('', m, facts));
  }
  assert.equal(readSleepers(base, NOW + 180 * MIN).bbbb2222.asleep, false);
  assert.equal(since('bbbb2222'), iso(1));
  free(181);
  assert.equal(take('cccc3333', 182, facts), 0, 'the free slot goes to one that can start');
  assert.equal(take('bbbb2222', 183, { ...facts, live: ['bbbb2222', 'cccc3333'] }), 4);
  assert.equal(readSlotState(root).waiters?.[0].session, 'bbbb2222');
  assert.equal(since('bbbb2222'), iso(1));
});

test('w10397: a sleeper that finished or waits for something else leaves the line at once', (t) => {
  const { root, base, as, keep, since, working } = line(t);
  keep('ff', { bbbb2222: asleep() }, 60);
  sweepSlots(as('', 61, { owners: { ...working, bbbb2222: own('blocked') } }));
  assert.equal(since('bbbb2222'), undefined);
  assert.deepEqual(fs.readdirSync(path.join(base, SLEEPERS_DIR)), []);
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['cccc3333']);
});

test('w10397: a sleeper\'s urgency is on file too, so two silent portals never each wait for the other\'s worker', (t) => {
  const { keep, base } = line(t);
  const urgent = asleep();
  urgent.requests = urgent.requests.map((r) => ({ ...r, priority: 'urgent' as const }));
  keep('ff', { bbbb2222: urgent }, 10);
  const facts = withSetAsides({ connected: false } as CleanupFacts, base, NOW + 10 * MIN);
  assert.equal(sessionPriority(facts, 'bbbb2222'), priorityRank('urgent'));
  assert.equal(sessionPriority(facts, 'dddd4444'), priorityRank('normal'));
});

test('w10397: each daemon writes its own sleepers, the oldest time stands, and old files go', (t) => {
  const { base } = line(t);
  const put = (by: string, owners: Owners, min: number, served = false) => keepSleepers(base, by, owners, NOW + min * MIN, { rank: () => 2, served: () => served });
  const on = (min: number) => readSleepers(base, NOW + min * MIN);
  put('ff', { bbbb2222: asleep() }, 10);
  put('hub', {}, 11);
  assert.equal(on(11).bbbb2222.asleep, true, 'another daemon\'s word is not this one\'s to end');
  put('ff', { bbbb2222: asleep() }, 12);
  assert.equal(on(12).bbbb2222.at, iso(10), 'not written again within 5 min');
  put('ff', { bbbb2222: asleep(14) }, 16);
  assert.deepEqual(on(16).bbbb2222, { since: iso(1), at: iso(16), asleep: true, rank: 2 });
  put('ff', {}, 17);
  assert.deepEqual(on(17).bbbb2222, { since: iso(1), at: iso(16), asleep: false, rank: 2 });
  put('hub', {}, 47);
  assert.deepEqual(fs.readdirSync(path.join(base, SLEEPERS_DIR)), []);
  put('ff', { bbbb2222: asleep(), '../evil': asleep() }, 50);
  assert.deepEqual(fs.readdirSync(path.join(base, SLEEPERS_DIR)), ['bbbb2222']);
  put('ff', { bbbb2222: asleep() }, 51, true);
  assert.deepEqual(on(51), {}, 'served: it keeps no place');
  put('ff', { bbbb2222: asleep() }, 60);
  assert.deepEqual(Object.keys(on(60 + 23 * 60)), ['bbbb2222']);
  assert.deepEqual(on(60 + 25 * 60), {}, 'a daemon gone for a day');
});

test('w10397: a daemon puts its portal\'s sleepers on file only while linked, and none that got its slot', async (t) => {
  const { root } = world(t);
  const app = path.join(root, 'app');
  fs.mkdirSync(app);
  const d = new Daemon({ portalUrl: 'http://127.0.0.1:1', id: 'w10397-box', token: 't', repoPath: path.join(root, 'repo'), appDir: app, root, tempDir: path.join(root, 'tmp'), claude: 'definitely-not-a-claude' } as never, undefined, undefined, undefined, undefined as never);
  const inner = d as unknown as { slotWordWriting?: Promise<void>; onMessage(m: unknown): void; ws: unknown; welcomed: boolean };
  const say = async () => {
    inner.onMessage({ type: 'resumable', ids: [], owners: { bbbb2222: asleep(-5) } });
    await inner.slotWordWriting; // off the loop
  };
  const on = () => Object.keys(readSleepers(slotsBase(root), Date.now()));
  await say();
  assert.deepEqual(on(), []);
  Object.assign(inner, { ws: { readyState: WebSocket.OPEN, send: () => undefined }, welcomed: true });
  await say();
  assert.deepEqual(on(), ['bbbb2222']);
  fs.mkdirSync(slotsBase(root), { recursive: true });
  fs.writeFileSync(path.join(slotsBase(root), 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'bbbb2222', takenAt: iso(-1) }] }));
  await say();
  assert.deepEqual(on(), []);
});
