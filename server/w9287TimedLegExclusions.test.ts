// w9287: timed-leg placement (w2055) and queue-needs enforcement (w6754) must never start a timed leg on a machine with
// noLoadTests (BEAST), m5's no-timing rule (w1861), a brief exclusion, or an old machine after a pin is set mid-start.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { excludedMachinesFromText } from './machineWords.ts';
import { timedEligible, timedLegStep, type LegInput } from './timedLegPlace.ts';
import { decideTimedPlace } from './timedAsk.ts';
import { auditExclusions, exclusionReason, liveCrashHoldList, type ExclusionFacts } from './exclusionAudit.ts';
import type { Computer, PlacementPrefs } from './placement.ts';
import type { Requester, WorkItem } from '../shared/types.ts';
import { setup, twoComputers } from './orchestratorsTestKit.ts';

const LOTH: Requester = { userId: 'lothsahn', displayName: 'Lothsahn' };
const T = '2026-12-16T01:46:00.000Z';
const GB = 1024 ** 3;
const NOW = Date.parse('2026-12-16T01:57:00.000Z');
const BLIP = 5 * 60_000;

const NO_TIMED_M5 = 'lothsahn, 2026-10-23: "The m5 should not be used for timing runs because Ben runs stuff on it personally"';
const NO_LOAD_BEAST = 'lothsahn (w8509): "Avoid load tests on beast as it has a failing CPU"';

const box = (id: string, maxAgents: number, o: Partial<Computer> = {}): Computer => ({
  id,
  online: true,
  live: 0,
  midTurn: 0,
  maxAgents,
  sandboxes: 1,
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
  title: `Timed leg for w9258: ${id}`,
  brief: 'Constraint: Do NOT run on BEAST or LothLaptop (per w9258 brief).\nRun timed w8_bench.sh.',
  priority: 'normal',
  keys: [],
  requestedBy: LOTH,
  requesters: [LOTH],
  humanAsked: false,
  status: 'queued',
  queuedFor: { at: T, needs: ['biscuit'] },
  createdAt: T,
  updatedAt: T,
  sessionIds: [],
  needs: 'agent',
  overlaps: [],
  asks: 0,
  log: [],
  timedLeg: { for: 'w9258', forSession: 'c46f2a45', from: 'm5', small: ['biscuit'] },
  ...extra,
});

test('w9287: timed leg with an idle BEAST (noLoadTests) and a busy allowed machine waits for the allowed one', () => {
  const biscuitBusy = box('biscuit', 4, { platform: 'linux', live: 2, midTurn: 1 });
  const beastIdle = box('beast', 6, { platform: 'win32', live: 0, midTurn: 0, noLoadTests: NO_LOAD_BEAST });
  const m5Idle = box('m5', 4, { platform: 'darwin', live: 0, midTurn: 0, noTimedRuns: NO_TIMED_M5 });
  const places = [biscuitBusy, beastIdle, m5Idle];
  const occupants = { biscuit: [{ session: 'e568d536', requests: ['w7025'], stays: 'its sandbox git state is not known' }] };

  assert.match(timedEligible(beastIdle) ?? '', /takes no load tests/);
  assert.match(timedEligible(m5Idle) ?? '', /takes no timed runs/);
  assert.equal(timedEligible(biscuitBusy), undefined);

  // Normal priority: waits on biscuit, never starts on idle BEAST (noLoadTests) or idle m5 (noTimedRuns).
  const normal = timedLegStep({ id: 'w9286', priority: 'normal', places, occupants, now: NOW, blipMs: BLIP });
  assert.ok('wait' in normal, `expected wait on biscuit, got ${JSON.stringify(normal)}`);
  assert.deepEqual(normal.wait, ['biscuit']);

  // High priority: widens only among eligible computers (biscuit), never BEAST or m5.
  const high = timedLegStep({ id: 'w9286', priority: 'high', places, occupants, now: NOW, blipMs: BLIP });
  assert.ok('widen' in high, `expected widen to biscuit only, got ${JSON.stringify(high)}`);
  assert.deepEqual(high.widen, ['biscuit']);

  // Once biscuit is idle, starts on biscuit.
  const biscuitIdle = box('biscuit', 4, { platform: 'linux', live: 0, midTurn: 0 });
  const ready = timedLegStep({ id: 'w9286', priority: 'normal', places: [biscuitIdle, beastIdle, m5Idle], occupants: {}, now: NOW, blipMs: BLIP });
  assert.ok('start' in ready, `expected start on biscuit, got ${JSON.stringify(ready)}`);
  assert.equal(ready.start, 'biscuit');

  // decideTimedPlace from idle BEAST (noLoadTests) never answers "here" and never includes BEAST/m5 in needs.
  const ask = decideTimedPlace({ here: beastIdle, places });
  assert.equal(ask.verdict, 'elsewhere');
  assert.deepEqual(ask.needs, ['biscuit']);
});

test('w9287: explicit machine exclusions in a timed leg brief are honored while boilerplate and crash-hold lines are ignored', () => {
  const known = ['biscuit', 'beast', 'lothlaptop', 'lothdesktop', 'm5'];
  const brief = [
    'Timed done-when leg for w9258.',
    'Constraint: Do NOT run on BEAST or LothLaptop (per w9258 brief).',
    'No game player on lothdesktop (crash hold).',
    '',
    'FF Factory filed this for worker c46f2a45 on w9258: not on biscuit in boilerplate.',
  ].join('\n');
  const ex = excludedMachinesFromText(brief, known);
  assert.ok(ex.beast, 'BEAST is excluded by brief');
  assert.ok(ex.lothlaptop, 'LothLaptop is excluded by brief');
  assert.equal(ex.lothdesktop, undefined, 'stale crash-hold line is ignored (w6687)');
  assert.equal(ex.biscuit, undefined, 'auto-appended boilerplate is ignored');

  // Even without noLoadTests set on BEAST, the brief exclusion keeps the leg waiting for busy biscuit.
  const places = [
    box('biscuit', 4, { platform: 'linux', live: 1, midTurn: 1 }),
    box('beast', 6, { platform: 'win32', live: 0, midTurn: 0 }),
    box('lothlaptop', 1, { platform: 'win32', live: 0, midTurn: 0 }),
  ];
  const input: LegInput = {
    id: 'w9286',
    priority: 'normal',
    places,
    occupants: { biscuit: [{ session: 'aaaaaaaa', requests: ['w1'], stays: 'it is mid-turn' }] },
    now: NOW,
    blipMs: BLIP,
    exclude: ex,
  };
  const step = timedLegStep(input);
  assert.ok('wait' in step, `expected wait on biscuit, got ${JSON.stringify(step)}`);
  assert.deepEqual(step.wait, ['biscuit']);
});

test('w9287: w6754 enforcement treats noLoadTests, m5 no-timing, brief exclusions and pins as live and never re-adds them to queue needs', (t) => {
  const computers = [
    box('biscuit', 4, { platform: 'linux' }),
    box('beast', 6, { platform: 'win32', noLoadTests: NO_LOAD_BEAST }),
    box('m5', 4, { platform: 'darwin', noTimedRuns: NO_TIMED_M5 }),
    box('lothlaptop', 1, { platform: 'win32' }),
  ];
  const prefs: PlacementPrefs = { exclusions: 'enforce' };
  const makeFacts = (open: WorkItem[]): ExclusionFacts => ({ crashHolds: liveCrashHoldList(open), prefs, config: prefs, computers });

  // 1. Timed leg queued for biscuit: beast (noLoadTests), m5 (noTimedRuns), lothlaptop (brief exclusion) all have live reasons.
  const leg = work('w9286', { queuedFor: { at: T, needs: ['biscuit'] } });
  const f = makeFacts([leg]);
  assert.equal(exclusionReason('beast', leg, f)?.kind, 'capability');
  assert.match(exclusionReason('beast', leg, f)!.reason, /takes no load tests/);
  assert.equal(exclusionReason('m5', leg, f)?.kind, 'capability');
  assert.match(exclusionReason('m5', leg, f)!.reason, /takes no timed runs/);
  assert.equal(exclusionReason('lothlaptop', leg, f)?.kind, 'person');
  assert.match(exclusionReason('lothlaptop', leg, f)!.reason, /brief rules out lothlaptop/);

  const { o, store } = setup(t);
  (o as unknown as { d: { exclusionFacts: () => ExclusionFacts } }).d.exclusionFacts = () => makeFacts([...store.work.values()]);
  store.putWork(leg);
  assert.deepEqual(o.auditExclusions(), [], 'enforce logs and drops nothing when all excluded machines have live reasons');
  assert.deepEqual(store.work.get('w9286')!.queuedFor!.needs, ['biscuit']);

  // 2. Dispatcher pin on a timed leg is also a live reason: never re-adds other machines even if brief has no exclusions.
  const pinnedLeg = work('w9288', {
    brief: 'Run timed benchmark.',
    queuedFor: { at: T, needs: ['biscuit'] },
    machinePin: { ids: ['biscuit'], why: 'the dispatcher: run on biscuit only' },
  });
  assert.equal(exclusionReason('lothlaptop', pinnedLeg, makeFacts([pinnedLeg]))?.kind, 'subject');
  const pinVerdicts = auditExclusions(pinnedLeg, makeFacts([pinnedLeg]));
  assert.ok(pinVerdicts.every((v) => v.source !== 'queuedFor.needs'), 'needs echoing the pin are not re-widened');
  store.putWork(pinnedLeg);
  o.auditExclusions();
  assert.deepEqual(store.work.get('w9288')!.queuedFor!.needs, ['biscuit']);
});

test('w9287: a pin set by the dispatcher or timed_place wins over an in-flight timed-leg auto-start with no race', async (t) => {
  const env = await twoComputers(t);
  const { agents, o, store } = env;

  // Create a queued timed leg with no pin yet, eligible on both pc and beast (turn beast's default noLoadTests off for this race test).
  await env.call(env.dispatcher().info, 'machine_settings', { machine: 'beast', setting: 'noLoadTests', value: 'off', why: 'test: isolate pin race' });
  const leg = work('w9286', {
    brief: 'Run timed benchmark.',
    queuedFor: { at: T, needs: ['beast', 'pc'] },
    timedLeg: { for: 'w9258', forSession: 'c46f2a45', from: 'm5', small: ['pc'] },
  });
  store.putWork(leg);

  // Intercept prepareForNewWork on beast so it pauses mid-flight, simulating the ~1 min sandbox prepare window.
  let releasePrepare!: () => void;
  const prepareStarted = new Promise<void>((res) => {
    const origPrepare = (agents as unknown as { prepareForNewWork: (...a: unknown[]) => Promise<{ branch?: string; note: string }> }).prepareForNewWork.bind(agents);
    (agents as unknown as { prepareForNewWork: (...a: unknown[]) => Promise<{ branch?: string; note: string }> }).prepareForNewWork = async (sbId: unknown, machine: unknown, ...rest: unknown[]) => {
      if (machine === 'beast') {
        res();
        await new Promise<void>((r) => {
          releasePrepare = r;
        });
        return { branch: 'sandbox/slot1-w9286', note: '' };
      }
      return origPrepare(sbId, machine, ...rest);
    };
  });

  // Track any startWorker call.
  const startedOn: string[] = [];
  const origStartWorker = (agents as unknown as { startWorker: (opts: { machine?: string }) => unknown }).startWorker.bind(agents);
  (agents as unknown as { startWorker: (opts: { machine?: string }) => unknown }).startWorker = (opts: { machine?: string }) => {
    startedOn.push(opts.machine ?? '?');
    return origStartWorker(opts);
  };

  // Start the auto-start on beast; wait until prepareForNewWork is in flight.
  assert.equal(agents.startTimedLeg(leg, 'beast', 'beast is idle'), true);
  await prepareStarted;

  // While the auto-start on beast is in flight, the dispatcher pins w9286 to pc.
  o.setPin(store.work.get('w9286')!, 'pc', 'Pin w9286 to pc');
  assert.deepEqual(store.work.get('w9286')!.machinePin?.ids, ['pc']);
  assert.deepEqual(store.work.get('w9286')!.queuedFor?.needs, ['pc']);

  // Let prepareForNewWork finish and flush microtasks.
  releasePrepare();
  await new Promise((r) => setTimeout(r, 30));

  // No worker was started on beast; w9286 stays queued and pinned to pc.
  assert.deepEqual(startedOn, [], 'in-flight start on beast must abort when pinned to pc');
  const after = store.work.get('w9286')!;
  assert.equal(after.status, 'queued');
  assert.deepEqual(after.sessionIds, []);
  assert.deepEqual(after.machinePin?.ids, ['pc']);
  assert.ok(after.log.some((l) => /is now pinned to pc/.test(l)), after.log.join('\n'));

  // Also verify misplacedTimedLeg (timed_place on ownLeg) persists the pin on the leg.
  const leg2 = work('w9289', { brief: 'Run timed benchmark.', status: 'active', queuedFor: undefined });
  store.putWork(leg2);
  o.misplacedTimedLeg('sess1234', 'w9289', 'beast', ['pc'], 'it must run on pc only', { id: 'pc', why: 'its worker named pc (timed_place machine)' });
  assert.deepEqual(store.work.get('w9289')!.machinePin, { ids: ['pc'], why: 'its worker named pc (timed_place machine)' });
});
