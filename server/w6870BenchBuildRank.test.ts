import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BenchTurn, benchBuildExempt, benchOutranks, type BenchTurnDeps, type Holder, type TurnBuild } from '../machine/benchTurn.ts';
import { UnitySlots, grantFile, reqFile, runsIn, type GrantFile } from '../machine/unitySlots.ts';
import { UnityReaper, type ReaperDeps } from '../machine/unityReaper.ts';
import type { BenchPriority, PairRaise, WorkPriority } from '../shared/types.ts';

/**
 * w6870 (from w6856's review of #1590, points 2 and 3). Since w6850 a worker's bench priority is the top of the requests its
 * current turn serves, so a worker that started a build for urgent request A and was then sent high request B ranks high,
 * and a high exclusive turn could stop that urgent build. Now the build's grant records the priority at its start and the
 * turn ranks it by the higher of that and the mark now. And a pair leg that holds its side counts one level up, as the
 * Unity slot gate counts it (w5341).
 */

const T0 = Date.parse('2026-11-28T23:30:00Z');
const mark = (priority: WorkPriority, extra: Partial<BenchPriority> = {}): BenchPriority => ({ priority, requests: [], ...extra });
const pair = (half: PairRaise['half'], from: WorkPriority, since: string, work = 'w6535'): PairRaise => ({ half, from, work, since, others: ['linux-amd'] });

function holder(over: Partial<Holder> = {}): Holder {
  return { ticket: 't00000700', mode: 'exclusive', what: 'timed fps A', pid: 900, host: 'lothdesktop', sandbox: 'slot1', session: 'sTimed', requests: ['w7000'], granted: { at: 'x', ts: T0 / 1000 }, maxMin: 60, ownerPid: 800, until: T0 + 30 * 60_000, ...over };
}

async function turnStops(builds: TurnBuild[], marks: Record<string, BenchPriority>, h: Holder = holder(), lowered: number[] = []) {
  const s = { builds, stopped: [] as number[] };
  const d: BenchTurnDeps = {
    holder: () => h,
    editors: () => [],
    closed: () => [],
    players: () => [],
    procs: async () => builds.map((b) => ({ pid: b.pid, ppid: 1, cmd: '' })),
    closeEditor: async () => ({ closed: true, text: 'closed' }),
    reopenEditor: async () => 'started',
    closePlayer: async () => 'asked',
    builds: () => s.builds,
    // the daemon's own wiring (machine/daemon.ts)
    exemptSandbox: (_id, hs, buildSession, startPriority, ranked) => benchBuildExempt(marks, [], hs, buildSession, startPriority, ranked),
    lowerBuild: (pid) => {
      lowered.push(pid);
      return 'dropped to idle';
    },
    stopBuild: async (pid) => {
      s.stopped.push(pid);
      s.builds = s.builds.filter((b) => b.pid !== pid);
      return `ended batch Unity pid ${pid}`;
    },
    noteSandbox: () => undefined,
    writeClosed: () => undefined,
    log: () => undefined,
    now: () => T0,
  };
  await new BenchTurn(d).tick();
  await new Promise((r) => setTimeout(r, 10));
  return [...s.stopped].sort();
}

test('w6870: an urgent build whose worker now serves a high request survives a high exclusive turn; without the start record it stops, as in w6850', async () => {
  const marks = { sTimed: mark('high'), sWorker: mark('high'), sOther: mark('high') };
  const stopped = await turnStops(
    [
      { pid: 601, sandbox: 'slot3', session: 'sWorker', startPriority: 'urgent' }, // started for urgent w6778, its worker now on high w6814
      { pid: 602, sandbox: 'slot4', session: 'sOther', startPriority: 'high' }, // started high: equal, stops
      { pid: 603, sandbox: 'slot5', session: 'sOther' }, // an older grant with no record: ranked by the mark now, stops
      { pid: 604, sandbox: 'slot6', session: 'sOther', startPriority: 'frantic' }, // a frantic build: kept
    ],
    marks,
  );
  assert.deepEqual(stopped, [602, 603]);
  assert.equal(benchBuildExempt(marks, [], 'sTimed', 'sWorker', 'urgent'), true);
  assert.equal(benchBuildExempt(marks, [], 'sTimed', 'sWorker', 'normal'), false, 'a lower start never lowers the mark now');
  assert.equal(benchBuildExempt({ ...marks, sWorker: mark('urgent') }, [], 'sTimed', 'sWorker', 'normal'), true, 'the higher of the two counts');
});

test("w6870: a held normal pair leg's build survives a normal exclusive turn; a waiting leg and an unpaired normal one still stop", async () => {
  const marks = {
    sTimed: mark('normal'),
    sHeld: mark('normal', { pair: pair('held', 'normal', '2026-11-28T20:00:00Z') }),
    sWaiting: mark('high', { pair: pair('waiting', 'normal', '2026-11-28T20:00:00Z', 'w6600') }), // raised to high on the wire
    sPlain: mark('normal'),
  };
  const stopped = await turnStops(
    [
      { pid: 701, sandbox: 'slot3', session: 'sHeld' },
      { pid: 702, sandbox: 'slot4', session: 'sPlain' },
    ],
    marks,
  );
  assert.deepEqual(stopped, [702]);
  assert.equal(benchOutranks(marks, ['sHeld'], 'sTimed'), true);
  assert.equal(benchOutranks(marks, ['sHeld'], 'sWaiting'), false, 'one level up is normal+1 = high: not above a high holder');
  // an older pair's waiting leg may take a younger pair's held side (heldSideKept): no raise against it
  const older = { ...marks, sTimed: mark('normal', { pair: pair('waiting', 'normal', '2026-11-28T19:00:00Z', 'w6500') }) };
  assert.equal(benchOutranks(older, ['sHeld'], 'sTimed'), false);
  // the top cannot go higher
  assert.equal(benchOutranks({ f: mark('urgent', { level: 'release', pair: pair('held', 'frantic', '2026-11-28T20:00:00Z') }), g: mark('urgent', { level: 'release' }) }, ['f'], 'g'), false);
});

test('w6870: the arbiter records the session priority in the grant (a waiting pair leg its own, not the raise), and runsIn and the reaper read it back', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w6870-slots-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }));
  const prio: Record<string, WorkPriority> = { sUrgent: 'urgent', sLeg: 'high' };
  const slots = new UnitySlots({
    dir,
    platform: 'win32',
    procs: async () => [],
    alive: () => true,
    now: () => Date.now(),
    limit: () => 3,
    places: () => [],
    ramPct: () => undefined,
    priorityOf: (s) => prio[s ?? ''] ?? 'low',
    requestsOf: (s) => (s === 'sUrgent' ? ['w6778'] : []),
    pairOf: (s) => (s === 'sLeg' ? pair('waiting', 'normal', '2026-11-28T20:00:00Z') : undefined),
  });
  const file = (id: string, pid: number, session?: string) =>
    fs.writeFileSync(reqFile(dir, id), JSON.stringify({ v: 1, id, pid, holder: `pid:${id}`, count: 1, label: `build ${id}`, ...(session ? { session } : {}), createdAt: new Date(Date.now() - 5_000).toISOString() }));
  file('a', 4101, 'sUrgent');
  file('b', 4102, 'sLeg');
  file('c', 4103);
  await slots.tick();
  const g = (id: string) => JSON.parse(fs.readFileSync(grantFile(dir, id), 'utf8')) as GrantFile;
  assert.equal(g('a').priority, 'urgent');
  assert.deepEqual(g('a').requests, ['w6778']);
  assert.equal(g('b').priority, 'normal', "a waiting pair leg's own priority, not its raise");
  assert.equal(g('c').priority, undefined, 'no session, no record');
  const runs = runsIn(dir);
  assert.deepEqual(runs.find((r) => r.pid === 4101), { pid: 4101, session: 'sUrgent', priority: 'urgent' });
  const procs = [{ pid: 4101, ppid: 1, cmd: 'unity-slot run' }, { pid: 4200, ppid: 4101, cmd: 'Unity -batchmode' }];
  assert.deepEqual(new UnityReaper({} as ReaperDeps).runAbove({ ppid: 4101 }, procs, runs), { pid: 4101, session: 'sUrgent', priority: 'urgent' });
});

test("w6870 (w6884): a person's turn and a turn with no worker session are ranked by nobody: a build's start priority and a held pair leg's raise spare nothing there; the nightly still is", async () => {
  const marks = {
    sWorker: mark('low'), // started for urgent w6778, its worker now marked low
    sHeld: mark('low', { pair: pair('held', 'low', '2026-11-28T20:00:00Z') }),
    sNightly: mark('low', { exempt: 'nightly' }),
  };
  const builds = (): TurnBuild[] => [
    { pid: 801, sandbox: 'slot3', session: 'sWorker', startPriority: 'urgent' },
    { pid: 802, sandbox: 'slot4', session: 'sHeld' },
    { pid: 803, sandbox: 'slot5', session: 'sNightly' },
  ];
  const lowered: number[] = [];
  const person = holder({ session: undefined, requests: [], person: { who: 'lothsahn', ends: 'when lothsahn quits the game' } });
  assert.deepEqual(await turnStops(builds(), marks, person, lowered), [], "a person's turn never ends a build (w1894)");
  assert.deepEqual(lowered.sort(), [801, 802], 'both drop to idle while a person plays; the nightly does not');
  assert.deepEqual(await turnStops(builds(), marks, holder({ session: undefined, requests: [] })), [801, 802], 'a session-less timed run stops both');
  // a worker's turn still counts both (the tests above), and the pure function says the same
  assert.equal(benchBuildExempt(marks, [], undefined, 'sWorker', 'urgent', false), false);
  assert.equal(benchBuildExempt(marks, [], undefined, 'sHeld', undefined, false), false);
  assert.equal(benchBuildExempt(marks, [], undefined, 'sNightly', undefined, false), true);
});
