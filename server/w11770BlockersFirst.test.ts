// w11770: a request goes at the highest priority of the open requests that wait on it, and back when they stop waiting.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { WorkBlocker, WorkItem, WorkPriority } from '../shared/types.ts';
import { effectivePriority, priorityText } from '../shared/effectivePriority.ts';
import { blockerRaises } from './blockerRaises.ts';
import { ledgerOrder as pageOrder } from '../shared/workOrder.ts';
import { benchTopPriority } from './agents.ts';
import { normalizeSetting } from './appConfig.ts';
import { waitedOnByStarted } from './openPrLimit.ts';
import { lowestPriority } from './placement.ts';
import { slotLineRank } from './ffuSlotWait.ts';
import { capacityOrder, priorityThenAge } from './work.ts';
import { agentsRoom, LOTH, pingOrder, putRequests, setup, sleep, T0 } from './orchestratorsTestKit.ts';
import { jobsOf, replay, type Job } from '../scripts/blockers-first-replay.ts';

const FFU = 'Final-Factory/ffu';
const NOW = Date.parse('2026-12-27T12:00:00.000Z');
const gate = (over: Partial<WorkBlocker>): WorkBlocker => ({ kind: 'request', what: 'it', at: new Date(NOW).toISOString(), by: 'w', ...over }) as WorkBlocker;
const on = (...ids: string[]): Partial<WorkItem> => {
  const [first, ...rest] = ids.map((ref) => gate({ ref }));
  return { status: 'blocked', blocked: first as WorkItem['blocked'], ...(rest.length ? { alsoBlocked: rest } as Partial<WorkItem> : {}) };
};
const item = (id: string, priority: WorkPriority, over: Partial<WorkItem> = {}): WorkItem => ({
  id, title: `Request ${id}`, brief: 'Do it.', status: 'queued', priority, repo: FFU, keys: [], requestedBy: LOTH, requesters: [LOTH], humanAsked: true,
  createdAt: new Date(NOW + Number(id.slice(1)) * 60_000).toISOString(), updatedAt: new Date(NOW).toISOString(), sessionIds: [], overlaps: [], asks: 0, log: [], ...over,
}) as WorkItem;
const raises = (...ws: WorkItem[]) => {
  const by = new Map(ws.map((w) => [w.id, w]));
  return Object.fromEntries(blockerRaises(ws.filter((w) => !['done', 'merged', 'cancelled'].includes(w.status)), (id) => by.get(id)));
};

test('w11770: a chain of any length goes at its highest waiter, and each names who waits and through whom', () => {
  assert.deepEqual(raises(item('w1', 'urgent', on('w2')), item('w2', 'normal', on('w3')), item('w3', 'low')), {
    w2: { to: 'urgent', by: 'w1' }, w3: { to: 'urgent', by: 'w1', through: 'w2' },
  });
  const long = Array.from({ length: 400 }, (_, i) => item(`w${i + 1}`, i ? 'low' : 'frantic', i < 399 ? on(`w${i + 2}`) : {}));
  const r = raises(...long);
  assert.equal(Object.keys(r).length, 399);
  assert.equal(r.w400!.to, 'frantic');
});

test('w11770: the highest of several waiters counts, and a request is never lowered', () => {
  assert.deepEqual(raises(item('w1', 'high', on('w3')), item('w2', 'urgent', on('w3')), item('w3', 'normal')), { w3: { to: 'urgent', by: 'w2' } });
  assert.deepEqual(raises(item('w1', 'low', on('w2')), item('w2', 'urgent')), {});
  assert.deepEqual(raises(item('w1', 'high', on('w2')), item('w2', 'high')), {});
});

test('w11770: an old record with no priority counts as normal', () => {
  assert.equal(effectivePriority({}), 'normal');
  assert.equal(effectivePriority(undefined), undefined);
});

test('w11770: a request of higher priority in the chain names itself to what is behind it', () => {
  assert.deepEqual(raises(item('w1', 'high', on('w2')), item('w2', 'urgent', on('w3')), item('w3', 'normal')), { w3: { to: 'urgent', by: 'w2' } });
});

test('w11770: a loop of waits ends, and nothing in it rises above its highest', () => {
  assert.deepEqual(raises(item('w1', 'normal', on('w2')), item('w2', 'high', on('w3')), item('w3', 'low', on('w1'))), {
    w3: { to: 'high', by: 'w2' }, w1: { to: 'high', by: 'w2', through: 'w3' },
  });
  assert.deepEqual(raises(item('w1', 'normal', on('w1'))), {});
});

test('w11770: the waits that count', () => {
  const pr = (number: number, over = {}) => ({ prs: [{ repo: FFU, number, state: 'open', ...over }] }) as unknown as Partial<WorkItem>;
  const waits = (g: Partial<WorkBlocker>) => item('w1', 'urgent', { status: 'blocked', blocked: gate(g) as WorkItem['blocked'] });
  const r = (g: Partial<WorkBlocker>, ...ws: WorkItem[]) => raises(waits(g), ...ws).w2?.to;
  assert.equal(r({ kind: 'request', ref: 'w2', on: 'report' }, item('w2', 'normal')), 'urgent');
  assert.equal(r({ kind: 'lock', ref: 'lab.lock', holder: 'w2' }, item('w2', 'normal')), 'urgent');
  assert.equal(r({ kind: 'pr', ref: `${FFU}#7` }, item('w2', 'normal', pr(7))), 'urgent');
  assert.equal(r({ kind: 'ci', ref: 'final-factory/FFU#7' }, item('w2', 'normal', pr(7))), 'urgent');
  assert.equal(r({ kind: 'pr', ref: `${FFU}#7` }, item('w2', 'normal', pr(7, { partOf: true }))), undefined, 'a step names its planner, whose work it is not');
  assert.equal(r({ kind: 'time', until: new Date(NOW).toISOString() }, item('w2', 'normal')), undefined);
  assert.equal(r({ kind: 'machine', ref: 'm5' }, item('w2', 'normal')), undefined);
  assert.equal(raises(item('w1', 'urgent', { status: 'active' }), item('w2', 'normal', { timedLeg: { for: 'w1' } } as Partial<WorkItem>)).w2?.to, 'urgent', 'its timed leg');
  assert.equal(raises(item('w1', 'urgent', { status: 'active' }), item('w2', 'normal', { pair: { for: 'w1' } } as unknown as Partial<WorkItem>)).w2?.to, 'urgent', 'its pair run');
  const own = item('w1', 'urgent', { status: 'blocked', blocked: gate({ kind: 'ci', ref: `${FFU}#7` }) as WorkItem['blocked'], ...pr(7) });
  assert.deepEqual(raises(own, item('w2', 'normal', pr(7))), {}, 'CI on its own pull request is its own work');
});

test('w11770: a wait on a merged request is one on what it merged into; a closed one is not raised', () => {
  assert.deepEqual(raises(item('w1', 'urgent', on('w2')), item('w2', 'normal', { status: 'merged', mergedInto: 'w3' }), item('w3', 'normal')), { w3: { to: 'urgent', by: 'w1' } });
  assert.deepEqual(raises(item('w1', 'urgent', on('w2')), item('w2', 'normal', { status: 'done' })), {});
});

test('w11770: a request nobody approved, or a stalled one, lends no priority of its own but passes on what waits on it', () => {
  const pending = { approval: { state: 'pending' } } as unknown as Partial<WorkItem>;
  assert.deepEqual(raises(item('w1', 'urgent', { ...on('w2'), ...pending }), item('w2', 'normal')), {});
  const stalled = { status: 'stalled', stalled: { at: '', kind: 'blocked', reason: '', gates: [gate({ ref: 'w3' })] } } as Partial<WorkItem>;
  assert.deepEqual(raises(item('w2', 'urgent', stalled), item('w3', 'normal')), {});
  assert.equal(raises(item('w1', 'high', on('w2')), item('w2', 'low', stalled), item('w3', 'normal')).w3?.to, 'high');
});

test('w11770: every queue orders by it, and the lists say why', () => {
  const low = item('w9', 'low', { raised: { to: 'urgent', by: 'w1', through: 'w2' }, sessionIds: ['s1'] });
  const high = item('w3', 'high');
  assert.equal(effectivePriority(low), 'urgent');
  assert.equal(priorityText(low), 'urgent, raised from low: w1 (urgent) waits on it through w2');
  assert.equal(effectivePriority({ priority: 'frantic', raised: { to: 'urgent', by: 'w1' } }), 'frantic', 'raised by hand since');
  for (const order of [capacityOrder, priorityThenAge]) assert.deepEqual([high, low].sort(order), [low, high]);
  assert.deepEqual(pageOrder([high, low], undefined), [low, high]);
  assert.equal(benchTopPriority([low], new Set()), 'urgent');
  assert.equal(lowestPriority([low, high]), 'high');
  assert.equal(slotLineRank([low], 's1'), 3);
});

test('w11770: the off switch takes on and off only, and stores nothing for on', () => {
  assert.equal(normalizeSetting('placement.raiseBlockers', 'off'), 'off');
  assert.equal(normalizeSetting('placement.raiseBlockers', false), 'off');
  assert.equal(normalizeSetting('placement.raiseBlockers', 'on'), undefined);
  for (const bad of ['maybe', 1, {}]) assert.throws(() => normalizeSetting('placement.raiseBlockers', bad), /on \(the default\) or off/);
});

const env = (t: TestContext) => setup(t);

test('w11770: the pass raises, drops back by itself, and leaves the stored priority alone', (t) => {
  const e = env(t);
  putRequests(e.store, [{ id: 'w1', priority: 'urgent', ...on('w2') }, { id: 'w2', priority: 'normal', status: 'queued' }]);
  const w2 = () => e.store.work.get('w2')!;
  assert.equal(e.o.raiseBlockers().length, 1);
  assert.equal(w2().priority, 'normal');
  assert.equal(effectivePriority(w2()), 'urgent');
  assert.deepEqual(e.o.raiseBlockers(), [], 'nothing changed: nothing written');
  e.store.putWork({ ...e.store.work.get('w1')!, status: 'active', blocked: undefined });
  assert.match(e.o.raiseBlockers()[0]![1], /own priority again, normal/);
  assert.equal(w2().raised, undefined);
});

test('w11770: a request that closes carries no raise', (t) => {
  const e = env(t);
  putRequests(e.store, [{ id: 'w1', priority: 'urgent', ...on('w2') }, { id: 'w2', priority: 'normal', status: 'queued' }]);
  e.o.raiseBlockers();
  e.store.putWork({ ...e.store.work.get('w2')!, status: 'done' });
  assert.equal(e.store.work.get('w2')!.raised, undefined);
});

test('w11770: the pass lifts no hold, date, or approval: only the raise changes', (t) => {
  const e = env(t);
  const dated = { status: 'blocked', blocked: gate({ kind: 'time', until: '2099-01-01T00:00:00.000Z' }) } as Partial<WorkItem>;
  const asked = { status: 'new', approval: { state: 'pending' } } as unknown as Partial<WorkItem>;
  putRequests(e.store, [
    { id: 'w1', priority: 'frantic', ...on('w2', 'w3', 'w4') },
    { id: 'w2', priority: 'normal', ...dated }, { id: 'w3', priority: 'normal', ...asked }, { id: 'w4', priority: 'normal', status: 'question', question: 'Which one?' },
  ] as Parameters<typeof putRequests>[1]);
  const bare = () => ['w2', 'w3', 'w4'].map((id) => { const { raised: _, ...w } = e.store.work.get(id)!; return structuredClone(w); });
  const before = bare();
  assert.equal(e.o.raiseBlockers().length, 3);
  assert.deepEqual(bare(), before);
});

test('w11770: off ends every raise, on starts them again', (t) => {
  const e = env(t);
  putRequests(e.store, [{ id: 'w1', priority: 'urgent', ...on('w2') }, { id: 'w2', priority: 'normal', status: 'queued' }]);
  e.o.raiseBlockers();
  e.cfg.placement = { ...e.cfg.placement, raiseBlockers: 'off' };
  e.o.raiseBlockers();
  assert.equal(e.store.work.get('w2')!.raised, undefined);
  e.cfg.placement = {};
  e.o.raiseBlockers();
  assert.equal(effectivePriority(e.store.work.get('w2')!), 'urgent');
});

test('w11770: the CI queue is handed the raised priority', (t) => {
  const e = env(t);
  putRequests(e.store, [
    { id: 'w1', priority: 'urgent', ...on('w2') },
    { id: 'w2', priority: 'low', status: 'blocked', blocked: gate({ kind: 'ci', ref: `${FFU}#7`, head: 'a'.repeat(40) }) as WorkItem['blocked'] },
  ]);
  e.o.raiseBlockers();
  assert.equal(e.o.ciQueueWaits(FFU).find((x) => x.request === 'w2')?.priority, 'urgent');
});

test('w11770: what a started request waits on stays exempt from the open pull request limit, raised or not', () => {
  const ws = [item('w1', 'low', { ...on('w2'), sessionIds: ['s1'] }), item('w2', 'urgent', on('w3')), item('w3', 'low')];
  const by = new Map(ws.map((w) => [w.id, w]));
  assert.deepEqual([...waitedOnByStarted(ws, (id) => by.get(id))].sort(), ['w2', 'w3']);
});

test('w11770: a tangle of a thousand waits ends', () => {
  const ws = Array.from({ length: 1000 }, (_, i) => item(`w${i + 1}`, i % 7 ? 'normal' : 'high', on(`w${((i * 37) % 1000) + 1}`, `w${((i * 91) % 1000) + 1}`)));
  const by = new Map(ws.map((w) => [w.id, w]));
  assert.ok(blockerRaises(ws, (id) => by.get(id)).size > 0);
});

test('w11770: the capacity ping puts a raised request first, says why, and one ping covers a raise it found itself', async (t) => {
  const { store, agents, o, dispatcher, heard } = setup(t);
  putRequests(store, [
    { id: 'w1', priority: 'urgent', ...on('w2') },
    { id: 'w2', status: 'queued', priority: 'low', createdAt: '2026-10-24T02:00:00.000Z', queuedFor: { at: T0 } },
    { id: 'w3', status: 'queued', priority: 'high', createdAt: '2026-10-24T01:00:00.000Z', queuedFor: { at: T0 } },
  ]);
  agentsRoom(agents, ['lothdesktop']);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  o.capacityMayHaveFreed('sandbox lothdesktop/slot1 released');
  t.mock.timers.tick(30_000);
  t.mock.timers.tick(600_000);
  t.mock.timers.reset();
  await sleep(30);
  const pings = heard(dispatcher().info.id, '[ledger] Capacity may have freed');
  assert.equal(pings.length, 1);
  assert.deepEqual(pingOrder(pings[0]!.text), ['w2', 'w3'], pings[0]!.text);
  assert.match(pings[0]!.text, /urgent, raised from low: w1 \(urgent\) waits on it/);
});

test('w11770: on random waits, loops included, each request goes at the highest priority that can reach it', () => {
  let seed = 11770;
  const rnd = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
  const ranks: WorkPriority[] = ['low', 'normal', 'high', 'urgent', 'frantic'];
  for (let round = 0; round < 500; round++) {
    const ws = Array.from({ length: 9 }, (_, i) => {
      const to = Array.from({ length: rnd(3) }, () => `w${1 + rnd(9)}`);
      return item(`w${i + 1}`, ranks[rnd(5)]!, to.length ? on(...to) : {});
    });
    const want = new Map(ws.map((w) => [w.id, ranks.indexOf(w.priority)]));
    for (let i = 0; i < ws.length; i++) {
      for (const w of ws) for (const g of [w.blocked, ...(w.alsoBlocked ?? [])]) if (g?.ref) want.set(g.ref, Math.max(want.get(g.ref)!, want.get(w.id)!));
    }
    const got = raises(...ws);
    for (const w of ws) assert.equal(got[w.id]?.to ?? w.priority, ranks[want.get(w.id)!], `round ${round} ${w.id}`);
  }
});

test('w11770: the replay starts a blocker before older higher work with the raise on, and after it with the raise off', () => {
  const job = (id: string, ready: number, p: WorkPriority, waitsOn: string[] = []): Job => ({ id, ready, took: 10, priority: [{ t: ready, p }], waitsOn });
  const jobs = [job('w1', 0, 'normal'), job('w2', 1, 'high'), job('w3', 2, 'low'), job('w4', 3, 'urgent', ['w3'])];
  assert.deepEqual([...replay(jobs, 1, 'off')], [['w1', 0], ['w2', 10], ['w3', 20], ['w4', 30]]);
  assert.deepEqual([...replay(jobs, 1, 'on')], [['w1', 0], ['w3', 10], ['w4', 20], ['w2', 30]]);
  assert.equal(replay([job('w1', 0, 'low', ['w2']), job('w2', 0, 'low', ['w1'])], 1, 'on').size, 0, 'a loop ends the replay');
});

test('w11770: the replay reads a saved ledger: start, end, priority changes and waits', () => {
  const at = (hhmm: string) => `2026-12-27T${hhmm}:00.000Z`;
  const w = item('w1', 'urgent', {
    createdAt: at('10:00'), updatedAt: at('13:00'), status: 'done', waitedOn: ['w2'],
    log: ['10:00 filed by Lothsahn', '10:30 lothsahn: priority normal → urgent', '11:00 started worker abc'],
  });
  const { jobs, noStart } = jobsOf([w, item('w3', 'low', { createdAt: at('10:00') })], FFU, Date.parse(at('00:00')), Date.parse(at('14:00')));
  assert.equal(noStart, 1);
  assert.deepEqual(jobs, [{
    id: 'w1', ready: Date.parse(at('10:00')), took: 2 * 3_600_000, waitsOn: ['w2'],
    priority: [{ t: Date.parse(at('10:00')), p: 'normal' }, { t: Date.parse(at('10:30')), p: 'urgent' }],
  }]);
});
