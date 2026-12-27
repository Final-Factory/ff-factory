import { test } from 'node:test';
import assert from 'node:assert/strict';
import { priorityRank, type FfuSlotsReport, type FfuSlotView, type WorkItem, type WorkPriority } from '../shared/types.ts';
import { setWorkSettingsSource } from '../shared/workSettings.ts';
import { openWorkBySession, slotLineRank, slotWaitsOf } from './ffuSlotWait.ts';
import { LOTH, agentsRoom, putRequests, setupOnMachine } from './orchestratorsTestKit.ts';

/**
 * w11435: ffuSlotTurn, slotLineRank, and slotWaitsOf must never scan closed work items in store.work
 * or do O(N^2) scans per blocked gate, while preserving exact priority and line ordering.
 */

const GB = 1024 ** 3;
const MIN = 60_000;
const BASE_NOW = Date.parse('2026-12-25T15:00:00Z');
const iso = (min: number) => new Date(BASE_NOW + min * MIN).toISOString();

const view = (n: number, holder?: string): FfuSlotView =>
  ({ id: `slot${n}`, free: !holder, stale: false, why: '', ...(holder ? { holder, holderIs: 'working' } : {}) }) as FfuSlotView;

const report = (slots: FfuSlotView[], over: Partial<FfuSlotsReport> = {}): FfuSlotsReport => ({
  at: iso(20),
  max: slots.length,
  slots,
  ...over,
});

function makeItem(id: string, over: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    title: id,
    brief: '',
    status: 'active',
    priority: 'normal',
    requestedBy: LOTH,
    requesters: [],
    humanAsked: false,
    keys: [],
    overlaps: [],
    asks: 0,
    log: [],
    sessionIds: [],
    createdAt: iso(0),
    updatedAt: iso(0),
    ...over,
  } as WorkItem;
}

test('w11435: ffuSlotTurn does not scan store.work and preserves exact priority and line ordering', async (t) => {
  const { store, agents, machines } = await setupOnMachine(t);
  agentsRoom(agents, ['pc']);

  // Seed 500 closed work items (including frantic closed items on the sleeping sessions, which must be ignored).
  const closed: (Partial<WorkItem> & { id: string })[] = [];
  for (let i = 1; i <= 500; i++) {
    closed.push({
      id: `w${1000 + i}`,
      title: `Closed ${i}`,
      status: 'done',
      priority: i <= 3 ? 'frantic' : 'normal',
      sessionIds: i === 1 ? ['s-low'] : i === 2 ? ['s-stalled'] : i === 3 ? ['s-boost'] : [`s-closed-${i}`],
    });
  }
  putRequests(store, closed);

  // Open & stalled items with distinct priority boosts and ask times:
  // - s-low: normal blocked gate (asked earliest at t=1), only closed frantic item (ignored) -> normal
  // - s-stalled: low blocked gate (asked at t=2), plus a stalled high request -> high
  // - s-boost: normal blocked gate (asked latest at t=3), plus an active urgent request -> urgent
  // - s-ask: asking waiter in daemon report with an active frantic request -> frantic
  putRequests(store, [
    {
      id: 'w1',
      status: 'blocked',
      priority: 'normal',
      sessionIds: ['s-low'],
      blocked: { kind: 'ffuslot', ref: 'pc', what: 'slot', at: iso(1), by: 'worker s-low' },
    },
    {
      id: 'w2',
      status: 'blocked',
      priority: 'low',
      sessionIds: ['s-stalled'],
      blocked: { kind: 'ffuslot', ref: 'pc', what: 'slot', at: iso(2), by: 'worker s-stalled' },
    },
    {
      id: 'w2-stalled',
      status: 'stalled',
      priority: 'high',
      sessionIds: ['s-stalled'],
    },
    {
      id: 'w3',
      status: 'blocked',
      priority: 'normal',
      sessionIds: ['s-boost'],
      blocked: { kind: 'ffuslot', ref: 'pc', what: 'slot', at: iso(3), by: 'worker s-boost' },
    },
    {
      id: 'w3-urgent',
      status: 'active',
      priority: 'urgent',
      sessionIds: ['s-boost'],
    },
    {
      id: 'w4-ask',
      status: 'active',
      priority: 'frantic',
      sessionIds: ['s-ask'],
    },
  ]);

  let currentReport: FfuSlotsReport = report([view(1), view(2, 'holder')]);
  const statsOf = machines.statsOf.bind(machines);
  machines.statsOf = (id) => ({ ...statsOf(id)!, ffuSlots: currentReport });
  machines.diskRoom = () => ({ freeBytes: 500 * GB, warnGB: 15 });

  let workValuesCalls = 0;
  const origValues = store.work.values.bind(store.work);
  store.work.values = (() => {
    workValuesCalls++;
    return origValues();
  }) as typeof store.work.values;

  // 1 free slot: only s-boost (urgent) is ready, ahead of s-stalled (high) and s-low (normal).
  assert.equal(agents.ffuSlotTurn('pc', 's-boost').ready, true, 'urgent sleeper gets the 1 free slot');
  assert.equal(agents.ffuSlotTurn('pc', 's-stalled').ready, false, 'high sleeper waits behind urgent');
  assert.equal(agents.ffuSlotTurn('pc', 's-low').ready, false, 'normal sleeper waits behind urgent and high');

  // 2 free slots: s-boost (urgent) and s-stalled (high) are ready; s-low (normal) still waits.
  currentReport = report([view(1), view(2)]);
  assert.equal(agents.ffuSlotTurn('pc', 's-boost').ready, true);
  assert.equal(agents.ffuSlotTurn('pc', 's-stalled').ready, true);
  assert.equal(agents.ffuSlotTurn('pc', 's-low').ready, false);

  // 1 free slot with s-ask (frantic) actively asking: even s-boost (urgent) must wait behind frantic asker.
  currentReport = report([view(1), view(2, 'holder')], {
    waiters: [{ session: 's-ask', since: iso(19), seen: iso(20) }],
  });
  assert.equal(agents.ffuSlotTurn('pc', 's-boost').ready, false, 'frantic asking waiter ranks ahead of urgent sleeper');

  assert.equal(workValuesCalls, 0, 'ffuSlotTurn must not scan full store.work.values()');
});

test('w11435: slotLineRank skips closed items without inspecting them and matches exact priority rules', () => {
  let closedSessionReads = 0;
  const closedItems: WorkItem[] = [];
  for (let i = 0; i < 200; i++) {
    const base = makeItem(`w-closed-${i}`, { status: 'done', priority: 'frantic' });
    Object.defineProperty(base, 'sessionIds', {
      enumerable: true,
      get() {
        closedSessionReads++;
        return ['s1'];
      },
    });
    closedItems.push(base);
  }

  const otherSessionFrantic = makeItem('w-other', { status: 'active', priority: 'frantic', sessionIds: ['s2'] });
  const s1NotWithUrgent = makeItem('w-not-with', {
    status: 'active',
    priority: 'urgent',
    sessionIds: ['s1', 's-newer'],
    links: { s1: { at: iso(1), how: 'linked' }, 's-newer': { at: iso(5), how: 'linked' } },
  });
  const s1WithLow = makeItem('w-with-low', {
    status: 'active',
    priority: 'low',
    sessionIds: ['s1'],
    links: { s1: { at: iso(2), how: 'linked' } },
  });
  const s1StalledHigh = makeItem('w-stalled-high', {
    status: 'stalled',
    priority: 'high',
    sessionIds: ['s1', 's-newer'],
    links: { s1: { at: iso(1), how: 'linked' }, 's-newer': { at: iso(5), how: 'linked' } },
  });

  // When s1 is `isWith` a low item and only in sessionIds of an urgent item, `isWith` takes precedence -> low.
  assert.equal(
    slotLineRank([...closedItems, otherSessionFrantic, s1NotWithUrgent, s1WithLow], 's1'),
    priorityRank('low'),
  );
  assert.equal(closedSessionReads, 0, 'slotLineRank must skip closed items without reading sessionIds');

  // When s1 is not `isWith` any open/stalled item, it falls back to its own open/stalled items (urgent), never s2's frantic.
  assert.equal(
    slotLineRank([...closedItems, otherSessionFrantic, s1NotWithUrgent, s1StalledHigh], 's1'),
    priorityRank('urgent'),
  );
  assert.equal(closedSessionReads, 0);

  // When s1 has no open/stalled items at all, it returns normal (and never inherits s2's frantic).
  assert.equal(slotLineRank([...closedItems, otherSessionFrantic], 's1'), priorityRank('normal'));
  assert.equal(closedSessionReads, 0);

  // Indexed lookup via openWorkBySession yields the exact same ranks.
  const index = openWorkBySession([...closedItems, otherSessionFrantic, s1NotWithUrgent, s1WithLow]);
  assert.equal(closedSessionReads, 0, 'openWorkBySession must skip closed items without reading sessionIds');
  assert.equal(slotLineRank(index.get('s1') ?? [], 's1'), priorityRank('low'));
  assert.equal(slotLineRank(index.get('s2') ?? [], 's2'), priorityRank('frantic'));
  assert.equal(slotLineRank(index.get('s-none') ?? [], 's-none'), priorityRank('normal'));
});

test('w11435: slotWaitsOf skips closed items and avoids O(N^2) scans under noNewHeavyWork', (t) => {
  setWorkSettingsSource((id) =>
    id.toLowerCase() === 'pc'
      ? { noNewHeavyWork: { on: true, at: iso(0), by: 'lothsahn', why: 'test: lagging' } }
      : undefined,
  );
  t.after(() => setWorkSettingsSource(undefined));

  let closedSessionReads = 0;
  let openSessionReads = 0;

  const items: WorkItem[] = [];
  for (let i = 0; i < 300; i++) {
    const w = makeItem(`w-closed-${i}`, { status: 'done' });
    Object.defineProperty(w, 'sessionIds', {
      enumerable: true,
      get() {
        closedSessionReads++;
        return [`s-closed-${i}`];
      },
    });
    items.push(w);
  }

  // 30 heavy-barred blocked gates on `pc`, plus one session (`s-ok`) that has an open heavyWorkYes request.
  const N = 30;
  const wrapOpen = (w: WorkItem, sids: string[]): WorkItem => {
    Object.defineProperty(w, 'sessionIds', {
      enumerable: true,
      get() {
        openSessionReads++;
        return sids;
      },
    });
    return w;
  };

  for (let i = 0; i < N; i++) {
    const sid = i === 0 ? 's-ok' : `s-bar-${i}`;
    items.push(
      wrapOpen(
        makeItem(`w-wait-${i}`, {
          status: 'blocked',
          priority: (i === 0 ? 'high' : 'normal') as WorkPriority,
          blocked: { kind: 'ffuslot', ref: 'pc', what: 'slot', at: iso(i + 1), by: `worker ${sid}` },
        }),
        [sid],
      ),
    );
  }
  items.push(
    wrapOpen(
      makeItem('w-yes', {
        status: 'active',
        priority: 'normal',
        heavyWorkYes: { request: 'w-yes', machine: 'pc', by: 'lothsahn', userId: LOTH.userId, at: iso(0), saidAt: iso(0), words: 'Yes' },
      }),
      ['s-ok'],
    ),
  );

  const waits = slotWaitsOf(items, BASE_NOW + 10 * MIN);
  assert.deepEqual(
    waits.map((w) => [w.session, w.machine, w.rank]),
    [['s-ok', 'pc', priorityRank('high')]],
    'only the session with an open heavyWorkYes keeps its place in line',
  );
  assert.equal(closedSessionReads, 0, 'slotWaitsOf must never inspect closed items');
  // O(N) indexing reads each open item's sessionIds a small constant number of times (~2-3x), far below O(N^2) (>= 900).
  assert.ok(
    openSessionReads < N * 6,
    `expected O(N) open sessionIds reads (< ${N * 6}), got ${openSessionReads}`,
  );
});
