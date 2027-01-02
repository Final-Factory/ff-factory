// w11882: w6754 exclusion audit must respect w2055 timed-leg queue narrowing (even when originally filed with big computers
// like lothdesktop as fallback while lothlaptop was offline), without weakening genuine w6754 enforcement elsewhere.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { auditExclusions, liveCrashHoldList, needsUnreasoned, type ExclusionFacts } from './exclusionAudit.ts';
import type { Computer, PlacementPrefs } from './placement.ts';
import { timedLegStep, reachesBig } from './timedLegPlace.ts';
import type { Requester, WorkItem } from '../shared/types.ts';
import { setup } from './orchestratorsTestKit.ts';

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const T = '2027-01-02T00:30:00.000Z';
const GB = 1024 ** 3;
const NOW = Date.parse('2027-01-02T00:40:00.000Z');
const BLIP = 5 * 60_000;

const box = (id: string, maxAgents: number, o: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents,
  sandboxes: 2,
  maxSandboxes: 3,
  freeSandboxes: 1,
  memUsedBytes: 16 * GB,
  memTotalBytes: 64 * GB,
  editors: 0,
  maxEditors: 2,
  platform: 'win32',
  ...o,
});

const work = (id: string, extra: Partial<WorkItem> = {}): WorkItem => ({
  id,
  title: `Timed leg for w100524: ${id}`,
  brief: 'Run timed A/B comparison.',
  priority: 'normal',
  keys: [],
  requestedBy: LOTH,
  requesters: [LOTH],
  humanAsked: false,
  status: 'queued',
  queuedFor: { at: T, needs: ['lothlaptop', 'biscuit', 'lothdesktop'] },
  createdAt: T,
  updatedAt: T,
  sessionIds: [],
  needs: 'game',
  overlaps: [],
  asks: 0,
  log: [],
  timedLeg: { for: 'w100524', forSession: 'aaaaaaaa', from: 'm5', small: ['lothlaptop', 'biscuit', 'lothdesktop'] },
  ...extra,
});

test('w11882: normal-priority timed leg filed with lothdesktop fallback and narrowed by w2055 to lothlaptop is not re-widened by w6754', (t) => {
  const computers = [
    box('lothlaptop', 2, { live: 2, midTurn: 2, freeSandboxes: 0 }),
    box('biscuit', 4, { live: 2, midTurn: 2, platform: 'linux' }),
    box('lothdesktop', 20, { live: 6, midTurn: 4 }),
  ];
  const prefs: PlacementPrefs = { exclusions: 'enforce' };
  const makeFacts = (open: WorkItem[]): ExclusionFacts => ({ crashHolds: liveCrashHoldList(open), prefs, config: prefs, computers });

  const { o, store } = setup(t);
  const deps = o as unknown as {
    d: {
      exclusionFacts: () => ExclusionFacts;
      timedLegStep: (w: WorkItem) => { step: ReturnType<typeof timedLegStep>; big: boolean } | undefined;
    };
  };
  deps.d.exclusionFacts = () => makeFacts([...store.work.values()]);
  deps.d.timedLegStep = (w) => {
    const step = timedLegStep({
      id: w.id,
      priority: w.priority,
      places: computers,
      prefs,
      occupants: { lothlaptop: [{ session: '11111111', requests: ['w99'], stays: 'mid-turn' }] },
      now: NOW,
      blipMs: BLIP,
    });
    const ids = 'widen' in step ? step.widen : 'wait' in step ? step.wait : [];
    return { step, big: reachesBig(ids, computers) };
  };

  // Filed while lothlaptop was offline with fallback list lothlaptop > biscuit > lothdesktop.
  const leg = work('w100594');
  store.putWork(leg);

  // w2055 narrows the normal-priority leg back to lothlaptop once lothlaptop is back online.
  assert.deepEqual(o.timedLegBound(), ['w100594']);
  assert.deepEqual(store.work.get('w100594')!.queuedFor!.needs, ['lothlaptop']);
  assert.equal(store.work.get('w100594')!.timedLeg!.widened, undefined);

  // w6754 enforce must leave lothdesktop and biscuit out instead of re-adding them.
  assert.deepEqual(o.auditExclusions(), [], 'w6754 must not log or re-add lothdesktop/biscuit');
  assert.deepEqual(store.work.get('w100594')!.queuedFor!.needs, ['lothlaptop']);
  assert.doesNotMatch(store.work.get('w100594')!.log.join('\n'), /w6754 enforced/);

  // A second tick of w2055 + w6754 stays completely quiet (no loop).
  assert.deepEqual(o.timedLegBound(), []);
  assert.deepEqual(o.auditExclusions(), []);
  assert.deepEqual(store.work.get('w100594')!.queuedFor!.needs, ['lothlaptop']);
});

test('w11882: w6754 respects other intentional w2055 timed-leg narrowing rules (small vs medium, large vs xlarge, platform)', () => {
  const prefs: PlacementPrefs = { exclusions: 'enforce' };

  // 1. Small (m3) vs medium (lothlaptop) vs xlarge (lothdesktop): normal-priority leg narrowed to m3 keeps lothlaptop & lothdesktop out.
  const smallFleet = [
    box('m3', 1, { live: 1, midTurn: 1, freeSandboxes: 0 }),
    box('lothlaptop', 2, { live: 2, midTurn: 2, freeSandboxes: 0 }),
    box('lothdesktop', 20, { live: 6, midTurn: 4 }),
  ];
  const smallLeg = work('w100601', {
    queuedFor: { at: T, needs: ['m3'] },
    timedLeg: { for: 'w100524', forSession: 'aaaaaaaa', from: 'lothdesktop', small: ['m3', 'lothlaptop'] },
  });
  const smallFacts: ExclusionFacts = { crashHolds: [], prefs, config: prefs, computers: smallFleet };
  assert.deepEqual(needsUnreasoned(smallLeg, ['m3'], smallFacts), []);
  assert.deepEqual(
    auditExclusions(smallLeg, smallFacts).map((v) => [v.machine, v.keep, v.kind]),
    [['lothlaptop', true, 'subject'], ['lothdesktop', true, 'subject']],
  );

  // 2. lothlaptop offline -> normal-priority leg narrowed by w2055 to large (biscuit, widened set), leaving out xlarge (lothdesktop).
  const largeFleet = [
    box('lothlaptop', 2, { online: false, offlineSince: '2027-01-01T23:00:00.000Z' }),
    box('biscuit', 4, { live: 2, midTurn: 2 }),
    box('lothdesktop', 20, { live: 6, midTurn: 4 }),
  ];
  const largeLeg = work('w100602', {
    priority: 'normal',
    queuedFor: { at: T, needs: ['biscuit'] },
    timedLeg: { for: 'w100524', forSession: 'aaaaaaaa', from: 'm5', small: ['lothlaptop', 'biscuit', 'lothdesktop'], widened: T },
  });
  const largeFacts: ExclusionFacts = { crashHolds: [], prefs, config: prefs, computers: largeFleet };
  assert.deepEqual(needsUnreasoned(largeLeg, ['biscuit'], largeFacts), []);
  assert.equal(auditExclusions(largeLeg, largeFacts).find((v) => v.machine === 'lothdesktop')?.keep, true);

  // 3. Platform-specific timed leg (win32) keeps linux computer out as a capability exclusion even when widened.
  const platFleet = [
    box('lothlaptop', 2, { platform: 'win32' }),
    box('biscuit', 4, { platform: 'linux' }),
    box('lothdesktop', 20, { platform: 'win32' }),
  ];
  const platLeg = work('w100603', {
    priority: 'high',
    queuedFor: { at: T, needs: ['lothlaptop', 'lothdesktop'] },
    timedLeg: { for: 'w100524', forSession: 'aaaaaaaa', from: 'm5', small: ['lothlaptop'], platform: 'win32', widened: T },
  });
  const platFacts: ExclusionFacts = { crashHolds: [], prefs, config: prefs, computers: platFleet };
  assert.deepEqual(
    auditExclusions(platLeg, platFacts).map((v) => [v.machine, v.keep, v.kind]),
    [['biscuit', true, 'capability']],
  );
});

test('w11882: genuine w6754 enforcement still catches non-timed requests, same-class omissions, and high-priority widened omissions', (t) => {
  const computers = [
    box('lothlaptop', 2, { live: 2, midTurn: 2, freeSandboxes: 0 }),
    box('m3b', 2, { live: 2, midTurn: 2, freeSandboxes: 0 }),
    box('biscuit', 4, { live: 2, midTurn: 2 }),
    box('lothdesktop', 20, { live: 6, midTurn: 4 }),
  ];
  const prefs: PlacementPrefs = { exclusions: 'enforce' };
  const makeFacts = (open: WorkItem[]): ExclusionFacts => ({ crashHolds: liveCrashHoldList(open), prefs, config: prefs, computers });

  const { o, store } = setup(t);
  (o as unknown as { d: { exclusionFacts: () => ExclusionFacts } }).d.exclusionFacts = () => makeFacts([...store.work.values()]);

  // 1. Non-timed request omitting lothdesktop: w6754 still enforces adding it.
  const nonTimed = work('w100610', {
    title: 'Regular game work',
    queuedFor: { at: T, needs: ['lothlaptop', 'm3b', 'biscuit'] },
    timedLeg: undefined,
  });
  // 2. Normal-priority timed leg omitting another online medium computer (m3b, same class): w6754 still enforces adding m3b, while leaving biscuit/lothdesktop out.
  const sameClass = work('w100611', {
    queuedFor: { at: T, needs: ['lothlaptop'] },
    timedLeg: { for: 'w100524', forSession: 'aaaaaaaa', from: 'm5', small: ['lothlaptop', 'm3b', 'lothdesktop'] },
  });
  // 3. High-priority widened timed leg omitting lothdesktop: w6754 still enforces adding lothdesktop.
  const highWidened = work('w100612', {
    priority: 'high',
    queuedFor: { at: T, needs: ['lothlaptop', 'm3b', 'biscuit'] },
    timedLeg: { for: 'w100524', forSession: 'aaaaaaaa', from: 'm5', small: ['lothlaptop'], widened: T },
  });
  store.putWork(nonTimed);
  store.putWork(sameClass);
  store.putWork(highWidened);

  const audited = o.auditExclusions();
  assert.deepEqual(audited.sort(), ['w100610', 'w100611', 'w100612']);
  assert.ok(store.work.get('w100610')!.queuedFor!.needs?.includes('lothdesktop'));
  assert.deepEqual(store.work.get('w100611')!.queuedFor!.needs, ['lothlaptop', 'm3b']);
  assert.ok(store.work.get('w100612')!.queuedFor!.needs?.includes('lothdesktop'));
});
