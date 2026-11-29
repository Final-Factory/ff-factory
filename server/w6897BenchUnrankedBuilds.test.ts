import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchTurn, benchBuildExempt, type BenchTurnDeps, type Holder, type TurnBuild } from '../machine/benchTurn.ts';
import type { BenchPriority, PairRaise, WorkPriority } from '../shared/types.ts';

/**
 * w6897 (from w6884's review of w6870). A person's turn (w1894) and a timed run with no worker session are ranked by nobody,
 * so the holder counts low, and w6850's term used to spare the build of any normal-or-above worker there: a person playing
 * did not get the quiet machine (w6856). Its warn-only stage (#1624) logged 'would lower' / 'would stop' for those builds;
 * now they are lowered or stopped like any other. The nightly's build stays spared. A worker's own turn ranks as before.
 */

const T0 = Date.parse('2026-11-29T03:00:00Z');
const mark = (priority: WorkPriority, extra: Partial<BenchPriority> = {}): BenchPriority => ({ priority, requests: [], ...extra });
const pair = (half: PairRaise['half'], from: WorkPriority, since: string): PairRaise => ({ half, from, work: 'w6535', since, others: ['linux-amd'] });

function holder(over: Partial<Holder> = {}): Holder {
  return { ticket: 't00000800', mode: 'exclusive', what: 'timed fps A', pid: 900, host: 'lothdesktop', sandbox: 'slot1', session: 'sTimed', requests: ['w7000'], granted: { at: 'x', ts: T0 / 1000 }, maxMin: 60, ownerPid: 800, until: T0 + 30 * 60_000, ...over };
}

const marks: Record<string, BenchPriority> = {
  sTimed: mark('normal'),
  sFrantic: mark('frantic'),
  sHigh: mark('high'),
  sNormal: mark('normal'),
  sLow: mark('low'),
  sHeld: mark('normal', { pair: pair('held', 'normal', '2026-11-29T02:00:00Z') }),
  sNightly: mark('normal', { exempt: 'nightly' }),
};

/** Placed workers by sandbox: slot7's build has no session of its own, only a high worker placed there now. */
const placed: Record<string, string[]> = { slot7: ['sHigh'] };

const builds = (): TurnBuild[] => [
  { pid: 901, sandbox: 'slot3', session: 'sHigh', startPriority: 'high' },
  { pid: 902, sandbox: 'slot4', session: 'sNormal' },
  { pid: 903, sandbox: 'slot5', session: 'sLow' },
  { pid: 904, sandbox: 'slot6', session: 'sNightly' },
  { pid: 905, sandbox: 'slot7' },
  { pid: 906, sandbox: 'slot8', session: 'sFrantic' },
  { pid: 907, sandbox: 'slot9', session: 'sHeld' },
  { pid: 908, sandbox: 'slot10', session: 'sLow', startPriority: 'frantic' },
];

async function turn(h: Holder) {
  const s = { builds: builds(), stopped: [] as number[], lowered: [] as number[] };
  const d: BenchTurnDeps = {
    holder: () => h,
    editors: () => [],
    closed: () => [],
    players: () => [],
    procs: async () => s.builds.map((b) => ({ pid: b.pid, ppid: 1, cmd: '' })),
    closeEditor: async () => ({ closed: true, text: 'closed' }),
    reopenEditor: async () => 'started',
    closePlayer: async () => 'asked',
    builds: () => s.builds,
    // the daemon's own wiring (machine/daemon.ts)
    exemptSandbox: (id, hs, buildSession, startPriority, ranked, keepFrantic) => benchBuildExempt(marks, placed[id] ?? [], hs, buildSession, startPriority, ranked, keepFrantic),
    lowerBuild: (pid) => {
      s.lowered.push(pid);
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
  return { stopped: [...s.stopped].sort(), lowered: [...new Set(s.lowered)].sort() };
}

test("w6897: a person's turn drops every build but the nightly's to idle, whatever its worker's priority, and ends none", async () => {
  const r = await turn(holder({ session: undefined, requests: [], person: { who: 'lothsahn', ends: 'when lothsahn quits the game' } }));
  assert.deepEqual(r.stopped, [], "a person's turn never ends a build (w1894)");
  assert.deepEqual(r.lowered, [901, 902, 903, 905, 906, 907, 908], 'high, normal, low, a placed high worker, frantic and a held pair leg all yield; the nightly does not');
});

test('w6897: a session-less timed run stops every build but the nightly and frantic ones', async () => {
  const r = await turn(holder({ session: undefined, requests: [] }));
  // lothsahn (w6897): "Keep frantic builds running during my own timed run; stop the rest." 906 (frantic worker), 908 (frantic start)
  assert.deepEqual(r.stopped, [901, 902, 903, 905, 907]);
  assert.deepEqual(r.lowered, []);
});

test("w6897: a worker's own turn still ranks (w6850, w6870): outranking and held-raised builds and the nightly are left", async () => {
  const r = await turn(holder());
  // normal holder: high, frantic and placed high outrank; the held normal leg counts one up (w6870); equal and lower stop
  assert.deepEqual(r.stopped, [902, 903]);
  assert.deepEqual(r.lowered, []);
});

test('w6897: benchBuildExempt in a turn ranked by nobody spares the nightly alone', () => {
  for (const s of ['sFrantic', 'sHigh', 'sNormal', 'sHeld', 'sLow']) assert.equal(benchBuildExempt(marks, [], undefined, s, 'urgent', false), false, s);
  assert.equal(benchBuildExempt(marks, ['sHigh'], undefined, undefined, undefined, false), false, 'a placed worker does not count either');
  assert.equal(benchBuildExempt(marks, [], undefined, 'sNightly', undefined, false), true);
  // keepFrantic (a session-less timed run): frantic by worker, by start or by a placed worker is spared; nothing below it
  assert.equal(benchBuildExempt(marks, [], undefined, 'sFrantic', undefined, false, true), true);
  assert.equal(benchBuildExempt(marks, [], undefined, 'sLow', 'frantic', false, true), true);
  assert.equal(benchBuildExempt(marks, ['sFrantic'], undefined, undefined, undefined, false, true), true);
  for (const s of ['sHigh', 'sNormal', 'sHeld', 'sLow']) assert.equal(benchBuildExempt(marks, [], undefined, s, 'urgent', false, true), false, s);
  assert.equal(benchBuildExempt(marks, ['sNightly'], undefined, 'sLow', undefined, false), true, 'a nightly placed in the sandbox still spares it');
  // ranked (a worker's turn) is unchanged
  assert.equal(benchBuildExempt(marks, [], 'sTimed', 'sHigh'), true);
  assert.equal(benchBuildExempt(marks, [], 'sTimed', 'sNormal'), false);
});
