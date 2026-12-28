// w11690: automatic placement starts a new request only while its repository has fewer open pull requests than its limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkBlocker, WorkItem } from '../shared/types.ts';
import { blockerProblem } from '../shared/blockers.ts';
import type { WorkLive } from '../shared/workState.ts';
import { BlockerWatch } from './blockerWatch.ts';
import { LedgerSweep } from './ledgerSweep.ts';
import {
  atWork, DEFAULT_OPEN_PR_LIMIT, hadWorker, limitedRepoOf, OPEN_PR_COUNT_OLD_MS, OPEN_PR_LIVE_MS, OPEN_PR_PENDING_MS, OPEN_PR_TRICKLE_MS, OPEN_PR_TURN_MS,
  openPrCandidate, openPrExempt, openPrLimits, openPrNames, planOpenPrs, readOpenPrLimit, waitedOnByStarted, type OpenPrCount,
} from './openPrLimit.ts';
import { agentsRoom, BEN, LOTH, putRequests, setup, setupOnMachine, until } from './orchestratorsTestKit.ts';

const FFU = 'Final-Factory/ffu';
const KEY = 'final-factory/ffu';
const GAME = 'Final-Factory/FinalFactory';
const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();
const MIN = 60_000;
const NONE = { waitedOn: () => new Set<string>(), fixesTrunk: () => false };

const item = (id: string, over: Partial<WorkItem> = {}): WorkItem => ({
  id, title: `Request ${id}`, brief: 'Do it.', status: 'queued', priority: 'normal', repo: FFU, keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true,
  createdAt: ago(100 * 60 * MIN - Number(id.slice(1)) * MIN), updatedAt: ago(0), sessionIds: [], overlaps: [], asks: 0, log: [], ...over,
}) as WorkItem;
const started = (id: string, agoMs: number, over: Partial<WorkItem> = {}) =>
  item(id, { status: 'active', sessionIds: [`s-${id}`], links: { [`s-${id}`]: { at: ago(agoMs) } } as unknown as WorkItem['links'], ...over });
const gate = (kind: WorkBlocker['kind'], ref: string, over: Partial<WorkBlocker> = {}) => ({ kind, ref, what: `${kind} ${ref}`, at: ago(MIN), by: 'test', ...over }) as WorkBlocker;
const pr = (number: number, state = 'open') => ({ repo: FFU, number, url: '', state, at: ago(0) }) as unknown as NonNullable<WorkItem['prs']>[number];

const plan = (o: { open?: number; count?: OpenPrCount; of: WorkItem[]; limit?: number; underWay?: string[]; turns?: Map<string, number>; idle?: string[] }) =>
  planOpenPrs({
    key: KEY, limit: { repo: FFU, limit: o.limit ?? 25 }, now: NOW, of: o.of,
    count: 'count' in o ? o.count : { at: ago(MIN), open: o.open!, newest: 3000 },
    candidates: o.of.filter((w) => openPrCandidate(w) && !openPrExempt(w, NONE) && !o.underWay?.includes(w.id)),
    underWay: (id) => !!o.underWay?.includes(id), atWork: (w) => !o.idle?.includes(w.id), turns: o.turns ?? new Map(), last: new Map(),
  });

test('w11690: Final-Factory/ffu has 25 by default, no other repository has a limit, and the setting overrides either', () => {
  assert.deepEqual(DEFAULT_OPEN_PR_LIMIT, { [FFU]: 25 });
  assert.deepEqual([...openPrLimits(undefined)], [[KEY, { repo: FFU, limit: 25 }]]);
  assert.equal(openPrLimits({ 'final-factory/FFU': 40 }).get(KEY)!.limit, 40);
  assert.equal(openPrLimits({ [FFU]: 'off' }).size, 0);
  assert.equal(openPrLimits({ 'Final-Factory/ff-factory': 5 }).size, 2);
  const limits = openPrLimits(undefined);
  assert.equal(limitedRepoOf(item('w1'), limits), KEY);
  assert.equal(limitedRepoOf(item('w1', { repo: GAME }), limits), undefined);
  assert.equal(limitedRepoOf(item('w1', { repo: 'Final-Factory/ff-factory' }), limits), undefined);
});

test('w11690: the setting is checked, and the game repository can never get a limit', () => {
  assert.deepEqual(readOpenPrLimit({ [FFU]: 30, 'a/b': 'off' }, GAME), { [FFU]: 30, 'a/b': 'off' });
  assert.equal(readOpenPrLimit({}, GAME), undefined);
  assert.throws(() => readOpenPrLimit({ [GAME]: 10 }, `https://github.com/${GAME}.git`), /the game repository, which has no limit/);
  for (const bad of [5, null, [], { ffu: 5 }, { [FFU]: 0 }, { [FFU]: 2.5 }, { [FFU]: '25' }, { [FFU]: 501 }, { [FFU]: 5, 'final-factory/FFU': 6 }]) assert.throws(() => readOpenPrLimit(bad, GAME), /placement\.openPrLimit/, JSON.stringify(bad));
});

test('w11690: at or over the limit nothing starts; under it, as many as there is room for, by priority then age', () => {
  const of = [item('w1'), item('w2'), item('w3', { priority: 'high' })];
  assert.equal(plan({ open: 25, of }).free.size, 0);
  assert.equal(plan({ open: 135, of }).room, 0);
  assert.deepEqual([...plan({ open: 24, of }).free], ['w3']);
  assert.deepEqual([...plan({ open: 23, of }).free], ['w3', 'w1']);
  assert.match(plan({ open: 31, of }).what, /Final-Factory\/ffu has 31 open pull requests; no new work starts there at 25 or more/);
});

test('w11690: a start with no pull request yet holds its place, until its pull request is counted or a day has passed', () => {
  const next = [item('w8'), item('w9')];
  assert.equal(plan({ open: 24, of: [started('w1', MIN), ...next] }).room, 0);
  assert.equal(plan({ open: 24, of: [...next], underWay: ['w8'] }).room, 0, 'a start under way');
  assert.equal(plan({ open: 24, of: [started('w1', MIN, { prs: [pr(3001)] }), ...next] }).room, 0, 'opened after the count');
  assert.equal(plan({ open: 24, of: [started('w1', MIN, { prs: [pr(2999)] }), ...next] }).room, 1, 'already in the count');
  assert.equal(plan({ open: 24, of: [started('w1', MIN, { prs: [pr(3001, 'merged')] }), ...next] }).room, 1, 'merged');
  assert.equal(plan({ open: 24, of: [started('w1', OPEN_PR_PENDING_MS), ...next] }).room, 1, 'a day old');
  assert.match(plan({ open: 20, of: [started('w1', MIN), ...next] }).what, /20 open pull requests and 1 started request whose pull request is still to come/);
});

test('w11769: only a started request that is being worked on holds a place', () => {
  const live = (state: WorkLive['state'], over: Partial<WorkLive> = {}): WorkLive => ({ state, why: '', ...over });
  const w = started('w1', MIN);
  const on = (...blockers: WorkBlocker[]) => started('w1', MIN, { status: 'blocked', blocked: blockers[0], alsoBlocked: blockers.slice(1) });
  for (const state of ['working', 'queued'] as const) assert.equal(atWork(w, live(state), false), true, state);
  for (const state of ['waiting', 'sleeping', 'paused', 'stalled', 'followup'] as const) assert.equal(atWork(w, live(state), false), false, state);
  assert.equal(atWork(w, undefined, false), true, 'no live state known: it counts, as before');
  assert.equal(atWork(w, live('working', { inReview: true }), false), false, 'its question is being checked');
  assert.equal(atWork(w, live('working', { backlog: true }), false), false, 'its follow-ups wait to be filed');
  assert.equal(atWork(w, live('blocked'), false), true, "in a computer's queue, or its resume on its way");
  assert.equal(atWork(w, live('stalled'), true), true, 'its computer dropped off a moment ago: its worker still runs');
  assert.equal(atWork(on(gate('request', 'w2')), live('blocked'), true), false, 'blocked stays blocked whatever its computer does');
  assert.equal(atWork(on(gate('ffuslot', 'm3')), live('blocked', { waitsOn: ['an ffu build slot on m3'] }), false), true);
  assert.equal(atWork(w, live('blocked', { waitsOn: ['m3'] }), false), true, "named by its computer's queue");
  assert.equal(atWork(on(gate('machine', 'm3')), live('blocked'), true), true, 'gated on its computer, which dropped off a moment ago');
  assert.equal(atWork(on(gate('machine', 'm3'), gate('request', 'w2')), live('blocked'), true), false, 'that computer and a request');
  assert.equal(atWork(w, live('blocked', { waitsOn: ['w2 finishing'] }), false), false, 'its worker waits on another request, recorded on a third');
  for (const kind of ['request', 'time', 'machine', 'deploy', 'usage'] as const) assert.equal(atWork(on(gate(kind, 'x')), live('blocked'), false), false, kind);
  assert.equal(atWork(on(gate('ffuslot', 'm3'), gate('request', 'w2')), live('blocked'), false), false, 'a slot and a request');

  const of = [started('w1', MIN), started('w2', MIN), item('w9')];
  assert.equal(plan({ open: 23, of }).room, 0);
  assert.equal(plan({ open: 23, of, idle: ['w1'] }).room, 1);
  assert.match(plan({ open: 23, of, idle: ['w1'] }).what, /23 open pull requests and 1 started request whose/);
  assert.equal(plan({ open: 24, of: [started('w1', MIN, { prs: [pr(3001)] }), item('w9')], idle: ['w1'] }).room, 0, 'an open pull request newer than the count counts, worked on or not');
});

test('w11769: requests that share one worker hold one place', () => {
  const shared = { sessionIds: ['s7'], links: { s7: { at: ago(MIN) } } as unknown as WorkItem['links'] };
  const of = [started('w1', MIN, shared), started('w2', MIN, shared), started('w3', MIN), item('w9')];
  assert.equal(plan({ open: 20, of }).room, 3);
  assert.equal(plan({ open: 20, of, idle: ['w1'] }).room, 3, 'the one worked on still holds it');
  assert.equal(plan({ open: 20, of, idle: ['w1', 'w2'] }).room, 4);
  const past = (id: string, now: string) => started(id, MIN, { sessionIds: ['s1', now], links: { s1: { at: ago(9 * MIN) }, [now]: { at: ago(MIN) } } as unknown as WorkItem['links'] });
  assert.equal(plan({ open: 20, of: [past('w1', 's2'), past('w2', 's3'), item('w9')] }).room, 3, 'a worker both had before is not shared now');
});

test('w11769: a started request that an open pull request names is not counted twice', () => {
  const count = { at: ago(MIN), open: 24, newest: 3000 };
  const of = [started('w1', MIN), item('w9')];
  assert.equal(plan({ count, of }).room, 0);
  assert.equal(plan({ count: { ...count, names: ['w1'] }, of }).room, 1);
  assert.equal(plan({ count: { ...count, names: ['w12'] }, of }).room, 0);
  assert.deepEqual(openPrNames({ title: 'w5: a thing (w6)', body: 'Request: w7\nPart of: W8\nafter w99', branch: 'ben/w9-thing_w10' }), ['w7', 'w8', 'w5', 'w6', 'w9', 'w10']);
  assert.deepEqual(openPrNames({ title: 'Bots slower since w170', body: null, branch: 'new12-row2' }), []);
  assert.deepEqual(openPrNames({}), []);
});

test('w11690: a request free for half an hour that has not started lets the next one try too', () => {
  const of = [item('w1'), item('w2'), item('w3')];
  assert.deepEqual([...plan({ open: 24, of }).free], ['w1']);
  assert.deepEqual([...plan({ open: 24, of, turns: new Map([['w1', OPEN_PR_TURN_MS]]) }).free], ['w2', 'w1']);
  assert.equal(plan({ open: 25, of, turns: new Map([['w1', OPEN_PR_TURN_MS]]) }).free.size, 0);
});

test('w11690: with no count or an old one, one request starts every 15 min: never none for good, never all', () => {
  const of = [item('w1'), item('w2')];
  const old = { at: ago(OPEN_PR_COUNT_OLD_MS + MIN), open: 3, newest: 9 };
  assert.deepEqual([...plan({ count: undefined, of }).free], ['w1']);
  assert.match(plan({ count: undefined, of }).unknown!, /not been counted yet/);
  assert.deepEqual([...plan({ count: old, of }).free], ['w1']);
  assert.match(plan({ count: old, of }).what, /over 60 min old: one request starts every 15 min until a new count/);
  assert.equal(plan({ count: old, of: [started('w7', OPEN_PR_TRICKLE_MS - MIN), ...of] }).room, 0);
  assert.equal(plan({ count: old, of: [started('w7', OPEN_PR_TRICKLE_MS), ...of] }).room, 1);
  assert.equal(plan({ count: old, of, underWay: ['w1'] }).room, 0);
});

test('w11690: each exemption, and nothing else', () => {
  assert.equal(openPrExempt(item('w1'), NONE), undefined);
  assert.equal(openPrExempt(item('w1', { priority: 'frantic' }), NONE), undefined, 'priority alone is no exemption');
  for (const kind of ['crash', 'hang', 'desync']) {
    const w = item('w1', { title: `Player ${kind} in a sector` });
    assert.match(openPrExempt(w, NONE) ?? '', new RegExp(`it is a ${kind}`), kind);
  }
  assert.match(openPrExempt(item('w1'), { ...NONE, fixesTrunk: () => true })!, /broken main/);
  assert.match(openPrExempt(item('w1'), { ...NONE, waitedOn: () => new Set(['w1']) })!, /a started request waits on it/);
  assert.match(openPrExempt(started('w1', MIN), NONE)!, /already had a worker/);
  assert.ok(hadWorker(item('w1', { movedOff: { s1: {} } as unknown as WorkItem['movedOff'] })), 'a worker moved off it');
  assert.match(openPrExempt(item('w1', { openPrPass: { at: ago(0), by: 'Ben' } }), NONE)!, /Ben asked to start it/);
});

test('w11690: what started work waits on is found through gates, chains, merges, locks and pair runs; an unstarted waiter frees nothing', () => {
  const all = [
    started('w1', MIN, { status: 'blocked', blocked: gate('request', 'w2') }),
    item('w2', { status: 'blocked', blocked: gate('request', 'w3') }),
    item('w3'),
    started('w4', MIN, { status: 'blocked', blocked: gate('lock', 'some-lock', { holder: 'w5' }) }),
    item('w5'),
    item('w6', { pair: { legs: 2, for: 'w1' } as unknown as WorkItem['pair'] }),
    item('w7', { status: 'blocked', blocked: gate('request', 'w8') }),
    item('w8'),
    started('w9', MIN, { status: 'blocked', blocked: gate('request', 'w10') }),
    item('w10', { status: 'merged', mergedInto: 'w11' }),
    item('w11'),
  ];
  const got = waitedOnByStarted(all, (id) => all.find((w) => w.id === id));
  for (const id of ['w2', 'w3', 'w5', 'w6', 'w11']) assert.ok(got.has(id), id);
  for (const id of ['w7', 'w8']) assert.ok(!got.has(id), id);
});

test('w11690: nobody sets this gate by hand', () => {
  const facts = { now: NOW, work: () => undefined } as unknown as Parameters<typeof blockerProblem>[2];
  assert.match(blockerProblem({ kind: 'openprs', ref: FFU, what: 'fewer open pull requests' }, 'w1', facts) ?? '', /openPrLimit|by itself/);
});

/** The orchestrators with a count the test sets, on a clock it moves. */
function counted(t: Parameters<typeof setup>[0], open: number | undefined) {
  const e = setup(t, { autoDispatch: 'live' });
  const at = { now: NOW, open, countAt: NOW, live: undefined as Record<string, WorkLive['state']> | undefined, liveReads: 0 };
  const d = (e.o as unknown as { d: { autoAssessAndRun?: unknown; workLiveOf: (of: readonly WorkItem[]) => ReadonlyMap<string, WorkLive> } }).d;
  const realLive = d.workLiveOf;
  d.workLiveOf = (of) => (at.liveReads++, new Map(of.flatMap((w) => (at.live?.[w.id] ? [[w.id, { state: at.live[w.id], why: '' }] as const] : []))));
  (e.o as unknown as { now: () => Date }).now = () => new Date(at.now);
  const released: string[] = [];
  d.autoAssessAndRun = async (w: WorkItem) => (released.push(w.id), 'handled');
  e.o.openPrCount = () => (at.open === undefined ? undefined : { at: new Date(at.countAt).toISOString(), open: at.open, newest: 3000 });
  const start = (id: string, over: Partial<WorkItem> = {}) => e.store.putWork({ ...e.store.work.get(id)!, status: 'active', sessionIds: ['s1'], links: { s1: { at: new Date(at.now).toISOString() } } as unknown as WorkItem['links'], blocked: undefined, ...over });
  const status = (id: string) => e.store.work.get(id)!.status;
  return { ...e, at, released, start, status, realLive };
}
const row = (n: number, over: Partial<WorkItem> = {}) => ({ id: `w${n}`, repo: FFU, status: 'queued' as const, createdAt: ago(60 * MIN - n * MIN), queuedFor: { at: ago(MIN) }, ...over });

test('w11690: held requests are Blocked with the count and the limit in list_work, and one slot frees one of them', async (t) => {
  const e = counted(t, 25);
  putRequests(e.store, [row(1), row(2), row(3), row(4, { repo: GAME }), row(5, { repo: 'Final-Factory/ff-factory' })]);
  e.o.openPrPass();
  assert.deepEqual(['w1', 'w2', 'w3', 'w4', 'w5'].map(e.status), ['blocked', 'blocked', 'blocked', 'queued', 'queued']);
  const list = await e.call(e.dispatcher().info, 'list_work', {});
  assert.match(list.text, /Final-Factory\/ffu has 25 open pull requests; no new work starts there at 25 or more/);
  assert.deepEqual(e.o.requeueCapacityBlocks(), [], 'never taken for a wait for capacity');

  assert.deepEqual(e.o.openPrPass(), []);
  e.at.open = 24;
  assert.deepEqual(e.o.openPrPass().map(([id]) => id), ['w1']);
  assert.deepEqual(['w1', 'w2', 'w3'].map((id) => e.status(id) === 'blocked'), [false, true, true]);
  e.at.now += MIN;
  assert.deepEqual(e.o.openPrPass(), [], 'the one place is given');
  e.start('w1');
  assert.deepEqual(e.o.openPrPass(), [], 'w1 has no pull request yet');
  assert.match(e.store.work.get('w2')!.blocked!.what, /24 open pull requests and 1 started request whose/);
  e.start('w1', { prs: [pr(2999)] });
  assert.deepEqual(e.o.openPrPass().map(([id]) => id), ['w2']);
});

test('w11690: the blocker watch runs the look', async (t) => {
  const e = counted(t, 25);
  putRequests(e.store, [row(1)]);
  await new BlockerWatch({ store: e.store, orchestrators: e.o } as unknown as ConstructorParameters<typeof BlockerWatch>[0]).tick();
  assert.equal(e.status('w1'), 'blocked');
});

test('w11769: blocked starts free their places, count again once they work again, and hold new work until there is room', (t) => {
  const e = counted(t, 22);
  putRequests(e.store, [row(1), row(2), row(3), row(4), row(5), row(6)]);
  for (const id of ['w1', 'w2', 'w3']) e.start(id, { sessionIds: [`s-${id}`], links: { [`s-${id}`]: { at: ago(MIN) } } as unknown as WorkItem['links'] });
  for (const id of ['w1', 'w2']) e.store.putWork({ ...e.store.work.get(id)!, status: 'blocked', blocked: gate('request', 'w99') });
  e.at.live = { w1: 'blocked', w2: 'blocked', w3: 'working' };
  e.o.openPrPass();
  assert.deepEqual(['w4', 'w5', 'w6'].map(e.status), ['queued', 'queued', 'blocked'], '25 less 22 open less w3');
  assert.match(e.store.work.get('w6')!.blocked!.what, /22 open pull requests and 1 started request whose/);

  e.at.live = { w1: 'working', w2: 'working', w3: 'working' };
  e.at.now += MIN;
  e.o.openPrPass();
  e.o.openPrPass();
  assert.equal(e.at.liveReads, 1, 'read once a count, not at each look');
  e.at.now += OPEN_PR_LIVE_MS;
  e.at.countAt = e.at.now;
  e.o.openPrPass();
  assert.deepEqual(['w4', 'w5', 'w6'].map(e.status), ['blocked', 'blocked', 'blocked'], 'both resumed at once: no new work starts');
  assert.match(e.store.work.get('w6')!.blocked!.what, /3 started requests whose pull request is still to come/);
});

test('w11769: a computer that dropped off a moment ago frees no place; one away for long does', (t) => {
  const e = counted(t, 24);
  putRequests(e.store, [row(1), row(2)]);
  const d = (e.o as unknown as { d: { machineOnline?: (id: string) => boolean; machineOfflineLong?: (id: string) => boolean } }).d;
  let long = false;
  d.machineOnline = () => false;
  d.machineOfflineLong = () => long;
  e.store.putSession({ ...e.dispatcher().info, id: 's1', kind: 'worker', status: 'stopped', machineId: 'm3' });
  e.start('w1');
  e.at.live = { w1: 'stalled' };
  e.o.openPrPass();
  assert.equal(e.status('w2'), 'blocked');
  long = true;
  e.at.now += OPEN_PR_LIVE_MS;
  assert.deepEqual(e.o.openPrPass().map(([id]) => id), ['w2']);
});

test("w11769: the portal's own live states are read for the started requests, a running worker's as working", (t) => {
  const e = counted(t, 24);
  putRequests(e.store, [row(1), row(2)]);
  const base = [...e.store.sessions.values()][0] ?? e.dispatcher().info;
  e.store.putSession({ ...base, id: 's1', kind: 'worker', status: 'running', machineId: undefined });
  e.start('w1');
  const w1 = () => e.store.work.get('w1')!;
  assert.equal(e.realLive([w1()]).get('w1')!.state, 'working');
  e.store.putSession({ ...e.store.sessions.get('s1')!, status: 'stopped' });
  e.start('w1', { status: 'blocked', blocked: gate('request', 'w2') });
  assert.equal(e.realLive([w1()]).get('w1')!.state, 'blocked');
});

test('w11690: with no count, one request is let go, the rest wait, and the log says why', (t) => {
  const e = counted(t, undefined);
  putRequests(e.store, [row(1), row(2)]);
  const warned: string[] = [];
  t.mock.method(console, 'warn', (s: string) => void warned.push(s));
  e.o.openPrPass();
  assert.deepEqual([e.status('w1'), e.status('w2')], ['queued', 'blocked']);
  assert.equal(warned.filter((s) => /not been counted yet.*neither stops for good nor starts all at once/.test(s)).length, 1);
  e.start('w1');
  e.o.openPrPass();
  assert.equal(e.status('w2'), 'blocked');
  e.at.now += OPEN_PR_TRICKLE_MS;
  assert.deepEqual(e.o.openPrPass().map(([id]) => id), ['w2']);
});

test('w11690: exempt requests are never held, and one that becomes exempt is let go', (t) => {
  const e = counted(t, 40);
  putRequests(e.store, [
    row(1),
    row(2, { title: 'Server crash on join', brief: 'The game crashes.' }),
    row(3, { priority: 'frantic', title: '[fixes-trunk] ffu main does not build', brief: '[fixes-trunk] main is red.' }),
    row(4, { status: 'active', sessionIds: ['s4'], links: { s4: { at: ago(MIN) } } as unknown as WorkItem['links'] }),
  ]);
  e.o.openPrPass();
  assert.deepEqual(['w1', 'w2', 'w3', 'w4'].map(e.status), ['blocked', 'queued', 'queued', 'active']);
  e.store.putWork({ ...e.store.work.get('w4')!, status: 'blocked', blocked: gate('request', 'w1') });
  assert.deepEqual(e.o.openPrPass().map(([id]) => id), ['w1']);
});

test('w11690: "off" lets every held request go', (t) => {
  const e = counted(t, 40);
  putRequests(e.store, [row(1), row(2)]);
  e.o.openPrPass();
  e.cfg.placement = { openPrLimit: { [FFU]: 'off' } };
  assert.deepEqual(e.o.openPrPass().map(([id]) => id), ['w1', 'w2']);
});

test('w11690: a request with another gate keeps that gate alone; the limit is looked at when it clears', (t) => {
  const e = counted(t, 25);
  const hand = gate('lock', 'lothsahn-finish-started-ffu-first');
  putRequests(e.store, [row(1, { status: 'blocked', blocked: hand }), row(2, { status: 'blocked', blocked: hand, alsoBlocked: [gate('openprs', FFU)] })]);
  e.o.openPrPass();
  for (const id of ['w1', 'w2']) {
    const w = e.store.work.get(id)!;
    assert.deepEqual([w.blocked!.kind, w.alsoBlocked], ['lock', undefined], id);
  }
  e.o.unblock('w1', 'released by hand');
  e.o.unblock('w2', 'released by hand');
  assert.deepEqual([e.store.work.get('w1')!.blocked?.kind, e.store.work.get('w2')!.blocked?.kind], ['openprs', 'openprs'], 'the hand-made hold gives way to the limit, and nothing starts');
  assert.deepEqual(e.released, []);
});

test('w11690: "Start now" passes the limit for that one request', (t) => {
  const e = counted(t, 40);
  putRequests(e.store, [row(1), row(2)]);
  e.o.openPrPass();
  e.o.bumpWork('w1', BEN);
  assert.notEqual(e.status('w1'), 'blocked');
  assert.match(e.store.work.get('w1')!.openPrPass!.by, /Ben/i);
  e.o.openPrPass();
  assert.deepEqual([e.status('w1') === 'blocked', e.status('w2')], [false, 'blocked']);
});

test('w11690: where nothing counts pull requests, nothing is held', (t) => {
  const e = counted(t, 40);
  e.o.openPrCount = undefined;
  putRequests(e.store, [row(1)]);
  assert.deepEqual(e.o.openPrPass(), []);
  assert.equal(e.o.openPrStart(e.store.work.get('w1')!), undefined);
  assert.equal(e.status('w1'), 'queued');
});

test('w11690: start_agent and auto-dispatch start nothing over the limit, and override_gate starts the one a person named', async (t) => {
  const e = await setupOnMachine(t, { autoDispatch: 'live' });
  agentsRoom(e.agents, ['pc']);
  e.machines.offersLight = () => true;
  e.machines.createLightFolder = (async () => e.store.machines.get('pc')!.sandboxes![0]!) as unknown as typeof e.machines.createLightFolder;
  const REPO = 'Final-Factory/ff-factory';
  e.cfg.placement = { openPrLimit: { [REPO]: 2 } };
  e.o.openPrCount = () => ({ at: new Date().toISOString(), open: 2, newest: 10 });
  putRequests(e.store, [{ id: 'w1', status: 'queued', needs: 'agent', repo: REPO }]);
  const auto = await (e.agents as unknown as { assessAndRunAutoDispatch(w: WorkItem, trigger: string): Promise<string> }).assessAndRunAutoDispatch(e.store.work.get('w1')!, 'capacity_freed');
  assert.equal(auto, 'handled', 'the dispatcher model is not woken for it');
  assert.equal(e.store.work.get('w1')!.status, 'blocked');
  const args = { machine: 'pc', prompt: 'Do it', title: 'one', work_id: 'w1' };
  const no = await e.call(e.dispatcher().info, 'start_agent', args);
  assert.equal(no.isError, true);
  assert.match(no.text, /2 open pull requests; no new work starts there at 2 or more/);
  assert.equal(e.store.work.get('w1')!.sessionIds.length, 0);
  const yes = await e.call(e.dispatcher().info, 'start_agent', { ...args, override_gate: 'Ben: "start w1 now"' });
  assert.equal(yes.isError, false, yes.text);
  await until('w1 runs', () => e.store.work.get('w1')!.status === 'active');
});

const setLinks = (e: ReturnType<typeof counted>, id: string, at: number) => {
  const w = e.store.work.get(id)!;
  e.store.putWork({ ...w, links: { s1: { ...w.links!.s1!, at: new Date(at).toISOString() } } as WorkItem['links'] });
};

test('w11690: a held request goes back to the queue for the computers it was queued for', async (t) => {
  const e = counted(t, 25);
  putRequests(e.store, [row(1, { queuedFor: { at: ago(MIN), needs: ['m5'] } }), row(2, { status: 'new', queuedFor: undefined })]);
  e.o.openPrPass();
  assert.deepEqual([e.status('w1'), e.store.work.get('w1')!.queuedFor], ['blocked', undefined]);
  e.at.open = 20;
  e.o.openPrPass();
  assert.deepEqual([e.status('w1'), e.store.work.get('w1')!.queuedFor?.needs, e.status('w2')], ['queued', ['m5'], 'new']);
  assert.deepEqual(e.released, ['w1', 'w2']);

  e.at.open = 25;
  putRequests(e.store, [row(3, { status: 'new', queuedFor: undefined })]);
  const r = await e.call(e.dispatcher().info, 'decide_work', { id: 'w3', action: 'queue', needs: ['m5'], note: 'must run on m5' });
  assert.match(r.text, /w3 is not queued: .*25 open pull requests/);
  e.at.open = 20;
  e.o.openPrPass();
  assert.deepEqual(e.store.work.get('w3')!.queuedFor?.needs, ['m5']);
});

test('w11690: messages to a started worker neither stop the trickle nor keep its place past a day', (t) => {
  const e = counted(t, undefined);
  putRequests(e.store, [row(1), row(2)]);
  e.start('w1');
  let went = false;
  for (let n = 0; n < 4 && !went; n++) {
    went = e.o.openPrPass().some(([id]) => id === 'w2');
    e.at.now += 10 * MIN;
    setLinks(e, 'w1', e.at.now);
  }
  assert.ok(went, 'the unknown count lets the next one go though w1 is messaged every 10 min');

  const f = counted(t, 24);
  putRequests(f.store, [row(1), row(2)]);
  f.start('w1');
  f.o.openPrPass();
  assert.equal(f.status('w2'), 'blocked');
  f.at.now += OPEN_PR_PENDING_MS + MIN;
  f.at.countAt = f.at.now;
  setLinks(f, 'w1', f.at.now);
  assert.deepEqual(f.o.openPrPass().map(([id]) => id), ['w2']);
});

test('w11690: when all have had their turn those held since are let go again in turn, so none waits for good', (t) => {
  const e = counted(t, 24);
  putRequests(e.store, [row(1), row(2), row(3)]);
  const pass = (minutes: number) => {
    const let_go = new Set<string>();
    for (let n = 0; n < minutes; n++) {
      for (const [id] of e.o.openPrPass()) let_go.add(id);
      e.at.now += MIN;
      e.at.countAt = e.at.now;
    }
    return let_go;
  };
  const first = pass(240);
  assert.ok(first.has('w2') && first.has('w3'), [...first].join());
  assert.deepEqual(['w1', 'w2', 'w3'].map(e.status), ['queued', 'queued', 'queued'], 'each stays free');
  e.at.open = 25;
  pass(1);
  assert.deepEqual(['w1', 'w2', 'w3'].map(e.status), ['blocked', 'blocked', 'blocked']);
  e.at.open = 24;
  const again = pass(1);
  assert.equal(again.size, 2, 'the first by priority, and the least recently let go');
  for (const id of pass(240)) again.add(id);
  assert.ok(again.has('w2') && again.has('w3'), `tried again: ${[...again].join()}`);
});

test('w11690: raising the limit or turning it off lets at most 25 go a minute, highest first', (t) => {
  const e = counted(t, 40);
  putRequests(e.store, Array.from({ length: 30 }, (_, i) => row(i + 1, i === 29 ? { priority: 'high' } : {})));
  e.o.openPrPass();
  e.cfg.placement = { openPrLimit: { [FFU]: 'off' } };
  const first = e.o.openPrPass().map(([id]) => id);
  assert.deepEqual([first.length, first[0]], [25, 'w30']);
  assert.equal(e.o.openPrPass().length, 5);
});

test('w11690: requests held already are let go once nothing counts pull requests', (t) => {
  for (const none of [undefined, () => 'off' as const]) {
    const e = counted(t, 40);
    putRequests(e.store, [row(1)]);
    e.o.openPrPass();
    assert.equal(e.status('w1'), 'blocked');
    e.o.openPrCount = none;
    assert.deepEqual(e.o.openPrPass().map(([id]) => id), ['w1']);
  }
});

test('w11690: a request whose own pull request is open is not new work; one an old rule guessed for it counts for nothing', () => {
  assert.match(openPrExempt(item('w1', { prs: [{ ...pr(2901), via: 'line' as const }] }), NONE)!, /open pull request already/);
  assert.equal(openPrExempt(item('w1', { prs: [pr(2901)] }), NONE), undefined);
  assert.equal(openPrExempt(item('w1', { prs: [{ ...pr(2901, 'merged'), via: 'line' as const }] }), NONE), undefined);
});

test('w11690: another gate, cleared or overridden with words about it, does not let a start past the limit; message_agent is refused too', async (t) => {
  const e = await setupOnMachine(t, { autoDispatch: 'live' });
  agentsRoom(e.agents, ['pc']);
  const REPO = 'Final-Factory/ff-factory';
  e.cfg.placement = { openPrLimit: { [REPO]: 2 } };
  e.o.openPrCount = () => ({ at: new Date().toISOString(), open: 5, newest: 10 });
  putRequests(e.store, [
    { id: 'w1', status: 'blocked', needs: 'agent', repo: REPO, blocked: gate('request', 'w9') },
    { id: 'w2', status: 'blocked', needs: 'agent', repo: REPO, blocked: gate('lock', 'release-hold') },
    { id: 'w9', status: 'done', repo: REPO },
  ]);
  const start = (id: string, extra: Record<string, unknown> = {}) => e.call(e.dispatcher().info, 'start_agent', { machine: 'pc', prompt: 'Do it', title: id, work_id: id, ...extra });
  for (const r of [await start('w1'), await start('w2', { override_gate: 'the release went out, so the hold is over' })]) {
    assert.equal(r.isError, true);
    assert.match(r.text, /5 open pull requests; no new work starts there at 2 or more/);
  }
  for (const id of ['w1', 'w2']) {
    const w = e.store.work.get(id)!;
    assert.deepEqual([w.blocked?.kind, w.openPrPass, w.sessionIds.length], ['openprs', undefined, 0], id);
  }
});

test('w11690: three days of a full fleet: each request is let go once and stays free, its log and updatedAt left alone', (t) => {
  const e = counted(t, 15);
  putRequests(e.store, Array.from({ length: 40 }, (_, i) => row(i + 1)));
  let released = 0;
  for (let n = 0; n < 60 * 72; n++) {
    released += e.o.openPrPass().length;
    e.at.now += MIN;
    e.at.countAt = e.at.now;
  }
  assert.equal(released, 30);
  const w30 = e.store.work.get('w30')!;
  assert.deepEqual([w30.status, w30.log.length], ['queued', 2], JSON.stringify(w30.log));

  const before = w30.updatedAt;
  for (let n = 0; n < 20; n++) {
    e.at.open = n % 2 ? 15 : 25;
    e.at.countAt = e.at.now += 5 * MIN;
    e.o.openPrPass();
  }
  assert.deepEqual([e.store.work.get('w30')!.log.length, e.store.work.get('w30')!.updatedAt], [2, before]);
});

test('w11690: a person\'s words start a request with no other gate at the first try, a question too', async (t) => {
  const e = await setupOnMachine(t, { autoDispatch: 'live' });
  agentsRoom(e.agents, ['pc']);
  const REPO = 'Final-Factory/ff-factory';
  e.cfg.placement = { openPrLimit: { [REPO]: 2 } };
  e.o.openPrCount = () => ({ at: new Date().toISOString(), open: 5, newest: 10 });
  putRequests(e.store, [
    { id: 'w1', status: 'question', needs: 'agent', repo: REPO, question: { text: 'Which one?', at: ago(MIN) } },
    { id: 'w2', status: 'new', needs: 'agent', repo: REPO },
  ]);
  for (const id of ['w1', 'w2']) {
    const r = await e.call(e.dispatcher().info, 'start_agent', { machine: 'pc', prompt: 'Do it', title: 'Limit test job', work_id: id, override_gate: `Loth: "start ${id} now, whatever the limit"` });
    assert.equal(r.isError, false, r.text);
  }
});

test('w11690: a pair run queued over the limit keeps its legs', async (t) => {
  const e = counted(t, 25);
  putRequests(e.store, [row(1, { status: 'new', queuedFor: undefined, brief: 'Join over a Steam lobby.' })]);
  const r = await e.call(e.dispatcher().info, 'decide_work', { id: 'w1', action: 'queue', pair_legs: 2, note: 'a pair run' });
  assert.match(r.text, /w1 is not queued/);
  assert.equal(e.store.work.get('w1')!.pair?.legs, 2);
  assert.ok(e.store.work.get('w1')!.pair?.steam, 'its Steam mark too');
  e.at.open = 20;
  e.o.openPrPass();
  assert.deepEqual([e.status('w1'), e.store.work.get('w1')!.pair?.legs], ['queued', 2]);
});

test('w11690: of two urgent requests that had their turn, neither stays held behind the other while a backlog waits', (t) => {
  const e = counted(t, 24);
  putRequests(e.store, [row(1, { priority: 'urgent' }), row(2, { priority: 'urgent' }), ...Array.from({ length: 20 }, (_, i) => row(i + 3))]);
  const look = (open: number) => {
    e.at.open = open;
    e.at.countAt = e.at.now += MIN;
    return e.o.openPrPass().map(([id]) => id);
  };
  for (let n = 0; n < 70; n++) look(24);
  const again: string[] = [];
  for (let n = 0; n < 4; n++) {
    look(25);
    assert.deepEqual([e.status('w1'), e.status('w2')], ['blocked', 'blocked']);
    again.push(...look(24).filter((id) => id === 'w1' || id === 'w2'));
  }
  assert.ok(again.includes('w1') && again.includes('w2'), `each gets a place in turn: ${again.join()}`);
});

test('w11690: a New request let go again counts as undecided from then, not from before its hold', (t) => {
  const e = counted(t, 25);
  putRequests(e.store, [row(1, { status: 'new', queuedFor: undefined })]);
  e.o.openPrPass();
  for (let n = 0; n < 2; n++) {
    e.at.open = 25;
    e.o.openPrPass();
    assert.equal(e.status('w1'), 'blocked');
    e.at.countAt = e.at.now += 3 * 60 * MIN;
    e.at.open = 20;
    e.o.openPrPass();
    assert.deepEqual([e.status('w1'), Date.parse(e.store.work.get('w1')!.undecided!.since)], ['new', e.at.now]);
  }
});

/** `counted`, with one look a minute, and `begin`: ordinary request `id` starts and is finished a look later. */
function minutes(t: Parameters<typeof setup>[0], open: number) {
  const e = counted(t, open);
  const look = (to = e.at.open!) => {
    e.at.open = to;
    e.at.countAt = e.at.now += MIN;
    return e.o.openPrPass().map(([id]) => id);
  };
  const begin = (id: string) => {
    e.start(id);
    look();
    e.store.putWork({ ...e.store.work.get(id)!, status: 'done' });
  };
  return { ...e, look, begin };
}

const sweepOf = (e: ReturnType<typeof minutes>) =>
  new LedgerSweep({ cfg: e.cfg, store: e.store, orchestrators: e.o, repos: async () => [], prs: async () => [], viewPr: async () => undefined, resume: () => {}, limitsClear: () => true, appRepo: async () => undefined, portalSha: () => undefined, daemons: () => [], contains: async () => undefined, now: () => e.at.now } as any);

test('w11690: an urgent request that had its turn is let go at every place, however many ordinary ones had theirs', (t) => {
  const e = minutes(t, 24);
  putRequests(e.store, [row(1, { priority: 'urgent' }), ...Array.from({ length: 6 }, (_, i) => row(i + 2))]);
  for (let n = 0; n < 31 * 7; n++) e.look(24);
  putRequests(e.store, Array.from({ length: 10 }, (_, i) => row(i + 10)));
  let next = 20;
  for (let c = 0; c < 30; c++) {
    putRequests(e.store, [row(next++)]);
    e.look(25);
    const went = e.look(24);
    assert.ok(went.includes('w1'), `place ${c}: ${went.join()}`);
    const fresh = went.find((id) => Number(id.slice(1)) >= 10);
    if (fresh) e.begin(fresh);
  }
});

test('w11690: ordinary requests kept free by a busy computer do not keep an urgent one held, though room never runs out', (t) => {
  const e = minutes(t, 25);
  putRequests(e.store, [row(1, { priority: 'urgent' }), ...Array.from({ length: 11 }, (_, i) => row(i + 20))]);
  for (let n = 0; n < 31 * 12; n++) e.look(24);
  e.look(25);
  const w1 = e.store.work.get('w1')!;
  e.store.putWork({ ...w1, priority: 'normal' });
  putRequests(e.store, [row(8), row(9)]);
  for (let n = 0; n < 5; n++) e.look(22);
  const held = [...e.store.openWork.values()].filter((w) => w.status === 'blocked').map((w) => w.id);
  assert.ok(held.length, 'some are still held');
  const last = held.at(-1)!;
  e.store.putWork({ ...e.store.work.get(last)!, priority: 'urgent' });
  assert.ok(e.look(22).includes(last), `${last}, raised to urgent, goes at the next look`);
});

test('w11690: an urgent request is not held for good behind a frantic one that cannot start, with a steady backlog', (t) => {
  const e = minutes(t, 24);
  putRequests(e.store, [row(1, { priority: 'frantic' }), row(2, { priority: 'urgent' }), ...Array.from({ length: 5 }, (_, i) => row(i + 3))]);
  let next = 10;
  const w2: number[] = [];
  for (let n = 0; n < 60 * 24; n++) {
    e.look(24);
    if (e.status('w2') === 'queued') w2.push(n);
    if (n > 70 && n % 35 === 0) {
      putRequests(e.store, [row(next++)]);
      const free = [...e.store.openWork.values()].find((w) => w.status === 'queued' && w.priority === 'normal');
      if (free) e.begin(free.id);
    }
  }
  const gaps = [...w2, 60 * 24].map((n, i) => n - (w2[i - 1] ?? 0));
  assert.ok(Math.max(...gaps) <= 4 * 60, `w2 waited ${Math.max(...gaps)} min for a place`);
});

test('w11690: the ledger cleanup does not stall a New request just let go after a day held', async (t) => {
  const e = minutes(t, 25);
  putRequests(e.store, [row(1, { status: 'new', queuedFor: undefined })]);
  e.look(25);
  e.look(24);
  e.look(25);
  e.at.now += 26 * 60 * MIN;
  e.look(24);
  assert.equal(e.status('w1'), 'new');
  e.look(24);
  const sweep = sweepOf(e);
  t.after(() => sweep.close());
  await sweep.run();
  assert.equal(e.status('w1'), 'new');
});

test('w11690: older requests that cannot start and had their turn hours ago do not keep a new one from its place', (t) => {
  const e = minutes(t, 24);
  putRequests(e.store, Array.from({ length: 8 }, (_, i) => row(i + 1)));
  for (let n = 0; n < 31 * 8; n++) e.look(24);
  putRequests(e.store, [row(50)]);
  e.look(25);
  assert.equal(e.status('w50'), 'blocked');
  assert.ok(e.look(24).includes('w50'));
});

test('w11690: places that each last one look still count toward a turn, so the next request gets one', (t) => {
  const e = minutes(t, 25);
  putRequests(e.store, [row(1), row(2)]);
  let cycles = 0;
  for (e.look(25); cycles < 60 && !e.look(24).includes('w2'); cycles++) e.look(25);
  assert.ok(cycles <= 31, `w2 went after ${cycles} places`);
});

test('w11690: a request let go every hour is still found superseded by finished work', async (t) => {
  const e = minutes(t, 25);
  putRequests(e.store, [
    row(1, { title: 'Release 0.50.0.50', brief: '/ff-agents:ci-release' }),
    row(2, { title: 'Release 0.50.0.58', brief: '/ff-agents:ci-release', status: 'done', updatedAt: ago(0), queuedFor: undefined }),
  ]);
  for (let h = 0; h < 30; h++) {
    e.look(25);
    e.at.now += 58 * MIN;
    e.look(24);
  }
  const sweep = sweepOf(e);
  t.after(() => sweep.close());
  await sweep.run();
  assert.deepEqual([e.status('w1'), e.store.work.get('w1')!.stalled?.kind], ['stalled', 'superseded']);
});

test('w11690: with no never-tried request waiting, one that had its turn is let go beside a higher one that cannot start', (t) => {
  const e = minutes(t, 24);
  putRequests(e.store, [row(1, { priority: 'urgent' }), row(2)]);
  for (let n = 0; n < 62; n++) e.look(24);
  for (let c = 0; c < 12; c++) {
    e.look(25);
    assert.ok(e.look(24).includes('w2'), `place ${c}`);
  }
});

test('w11690: a place that stays open lets those that had their turn go one in 30 minutes, not one a look', (t) => {
  const e = minutes(t, 24);
  putRequests(e.store, Array.from({ length: 10 }, (_, i) => row(i + 1)));
  for (let n = 0; n < 31 * 10; n++) e.look(24);
  e.look(25);
  const went = Array.from({ length: 29 }, () => e.look(24)).flat();
  assert.equal(went.length, 2, `the first by priority and the least recently let go: ${went.join()}`);
});

test('w11690: a start that keeps failing does not count as never tried, so the next request gets its place', (t) => {
  const e = minutes(t, 24);
  putRequests(e.store, [row(1), row(2)]);
  let trying = false;
  (e.o as unknown as { d: { startUnderWay?: (id: string) => boolean } }).d.startUnderWay = (id) => trying && id === 'w1';
  let n = 0;
  for (; n < 120 && e.status('w2') !== 'queued' || n === 0; n++) {
    trying = n % 10 >= 7;
    e.look(24);
  }
  assert.ok(n <= 60, `w2 was free after ${n} min`);
});

test('w11690: one that had its turn is let go at each place though filings take every place and a higher one cannot start', (t) => {
  const e = minutes(t, 24);
  putRequests(e.store, [row(1, { priority: 'urgent' }), row(2)]);
  for (let n = 0; n < 62; n++) e.look(24);
  for (let c = 0; c < 6; c++) {
    e.look(25);
    putRequests(e.store, [row(100 + c)]);
    assert.ok(e.look(24).includes('w2'), `place ${c}`);
    e.store.putWork({ ...e.store.work.get(`w${100 + c}`)!, status: 'done' });
  }
});

test('w11690: with its computers all away, a request wakes the dispatcher at its first turn and at a "Start now", not at each turn', async (t) => {
  const e = await setupOnMachine(t, { autoDispatch: 'live' });
  putRequests(e.store, [{ id: 'w1', status: 'queued', needs: 'agent', repo: FFU, queuedFor: { at: ago(0), needs: ['pc'] } }]);
  (e.agents as unknown as { awayProblem: () => string }).awayProblem = () => 'pc is on hold';
  const told: string[] = [];
  const o = e.o as unknown as { toDispatcher: (text: string) => void; gatherForDispatcher: (by: unknown, text: string) => void };
  o.toDispatcher = (text) => void told.push(text);
  o.gatherForDispatcher = (_by, text) => void told.push(text);
  let open = 25;
  e.o.openPrCount = () => ({ at: new Date().toISOString(), open, newest: 10 });
  const turn = async () => {
    open = 25;
    e.o.openPrPass();
    assert.equal(e.store.work.get('w1')!.status, 'blocked');
    open = 24;
    e.o.openPrPass();
    assert.equal(e.store.work.get('w1')!.status, 'queued');
    await new Promise((r) => setImmediate(r));
    return told.splice(0).filter((x) => x.includes('w1')).length;
  };
  const release = e.o as unknown as { dispatchOrSend: (...a: unknown[]) => void };
  const dispatch = release.dispatchOrSend.bind(e.o);
  release.dispatchOrSend = (...a) => {
    open = 25;
    dispatch(...a);
  };
  for (let n = 0; n < 10; n++) {
    open = 25;
    e.o.openPrPass();
    open = 24;
    assert.deepEqual(e.o.openPrPass().map(([id]) => id), ['w1']);
    assert.equal(e.store.work.get('w1')!.status, 'blocked', 'another start took the place in the same look');
  }
  release.dispatchOrSend = dispatch;
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(told.splice(0), []);
  const lines = e.store.work.get('w1')!.log.length;
  assert.ok(lines <= 3, `held again at once ten times, its log has ${lines} lines`);
  assert.equal(await turn(), 1, 'the first turn that is not held again at once');
  assert.equal(await turn(), 0, 'a later one');
  e.o.bumpWork('w1', LOTH);
  await new Promise((r) => setImmediate(r));
  assert.equal(told.filter((x) => x.includes('Start now')).length, 1);
});
