// w11690: automatic placement starts a new request only while its repository has fewer open pull requests than its limit.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkBlocker, WorkItem } from '../shared/types.ts';
import { blockerProblem } from '../shared/blockers.ts';
import { BlockerWatch } from './blockerWatch.ts';
import {
  DEFAULT_OPEN_PR_LIMIT, hadWorker, limitedRepoOf, OPEN_PR_COUNT_OLD_MS, OPEN_PR_PENDING_MS, OPEN_PR_TRICKLE_MS, OPEN_PR_TURN_MS,
  openPrCandidate, openPrExempt, openPrLimits, planOpenPrs, readOpenPrLimit, waitedOnByStarted, type OpenPrCount,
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

const plan = (o: { open?: number; count?: OpenPrCount; of: WorkItem[]; limit?: number; underWay?: string[]; turns?: Map<string, number> }) =>
  planOpenPrs({
    key: KEY, limit: { repo: FFU, limit: o.limit ?? 25 }, now: NOW, of: o.of,
    count: 'count' in o ? o.count : { at: ago(MIN), open: o.open!, newest: 3000 },
    candidates: o.of.filter((w) => openPrCandidate(w) && !openPrExempt(w, NONE) && !o.underWay?.includes(w.id)),
    underWay: (id) => !!o.underWay?.includes(id), turns: o.turns ?? new Map(),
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
  const at = { now: NOW, open, countAt: NOW };
  const d = (e.o as unknown as { d: { autoAssess?: unknown; startUnderWay?: unknown } }).d;
  (e.o as unknown as { now: () => Date }).now = () => new Date(at.now);
  const released: string[] = [];
  d.autoAssess = (w: WorkItem) => (released.push(w.id), 'handled');
  e.o.openPrCount = () => (at.open === undefined ? undefined : { at: new Date(at.countAt).toISOString(), open: at.open, newest: 3000 });
  const start = (id: string, over: Partial<WorkItem> = {}) => e.store.putWork({ ...e.store.work.get(id)!, status: 'active', sessionIds: ['s1'], links: { s1: { at: new Date(at.now).toISOString() } } as unknown as WorkItem['links'], blocked: undefined, ...over });
  const status = (id: string) => e.store.work.get(id)!.status;
  return { ...e, at, released, start, status };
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
