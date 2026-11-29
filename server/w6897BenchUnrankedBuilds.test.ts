import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchTurn, benchBuildExempt, benchBuildWouldYield, type BenchTurnDeps, type Holder, type TurnBuild } from '../machine/benchTurn.ts';
import type { BenchPriority, WorkPriority } from '../shared/types.ts';

/**
 * w6897 (from w6884's review of w6870), warn-only stage. A person's turn (w1894) and a timed run with no worker session are
 * ranked by nobody, so the holder counts low, and w6850's term still spares the build of any normal-or-above worker there.
 * Taking that away is stricter than main, so this stage only logs 'would lower' / 'would stop' for such builds and leaves
 * them exactly as before. The nightly's build stays spared and is never logged.
 */

const T0 = Date.parse('2026-11-29T03:00:00Z');
const mark = (priority: WorkPriority, extra: Partial<BenchPriority> = {}): BenchPriority => ({ priority, requests: [], ...extra });

function holder(over: Partial<Holder> = {}): Holder {
  return { ticket: 't00000800', mode: 'exclusive', what: 'timed fps A', pid: 900, host: 'lothdesktop', sandbox: 'slot1', session: 'sTimed', requests: ['w7000'], granted: { at: 'x', ts: T0 / 1000 }, maxMin: 60, ownerPid: 800, until: T0 + 30 * 60_000, ...over };
}

const marks: Record<string, BenchPriority> = {
  sTimed: mark('normal'),
  sHigh: mark('high'),
  sNormal: mark('normal'),
  sLow: mark('low'),
  sNightly: mark('normal', { exempt: 'nightly' }),
};

const builds = (): TurnBuild[] => [
  { pid: 901, sandbox: 'slot3', session: 'sHigh' },
  { pid: 902, sandbox: 'slot4', session: 'sNormal' },
  { pid: 903, sandbox: 'slot5', session: 'sLow' },
  { pid: 904, sandbox: 'slot6', session: 'sNightly' },
];

async function turn(h: Holder, ticks = 1) {
  const s = { builds: builds(), stopped: [] as number[], lowered: [] as number[], logs: [] as string[] };
  let now = T0;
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
    exemptSandbox: (_id, hs, buildSession, startPriority, ranked) => benchBuildExempt(marks, [], hs, buildSession, startPriority, ranked),
    buildWouldYield: (_id, hs, buildSession) => benchBuildWouldYield(marks, [], hs, buildSession),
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
    log: (t) => s.logs.push(t),
    now: () => now,
  };
  const bt = new BenchTurn(d);
  for (let i = 0; i < ticks; i++) {
    await bt.tick();
    now += 10 * 60_000; // past every builds look interval
  }
  await new Promise((r) => setTimeout(r, 10));
  const would = s.logs.filter((l) => l.includes('w6897 warn-only'));
  return { stopped: [...s.stopped].sort(), lowered: [...new Set(s.lowered)].sort(), would };
}

test("w6897 (warn-only): a person's turn still leaves outranking workers' builds at their priority, and logs 'would lower' once each", async () => {
  const person = holder({ session: undefined, requests: [], person: { who: 'lothsahn', ends: 'when lothsahn quits the game' } });
  const r = await turn(person, 3);
  assert.deepEqual(r.stopped, [], "a person's turn never ends a build (w1894)");
  assert.deepEqual(r.lowered, [903], 'only the low build drops to idle, as on main');
  assert.equal(r.would.length, 2, `logged once each over three looks: ${r.would.join(' | ')}`);
  assert.match(r.would.find((l) => l.includes('pid 901')) ?? '', /would lower to idle priority/);
  assert.match(r.would.find((l) => l.includes('pid 902')) ?? '', /would lower to idle priority/);
  assert.ok(!r.would.some((l) => l.includes('pid 904')), 'the nightly is spared and never logged');
});

test("w6897 (warn-only): a session-less timed run still leaves outranking workers' builds running, and logs 'would stop'", async () => {
  const r = await turn(holder({ session: undefined, requests: [] }));
  assert.deepEqual(r.stopped, [903], 'only the low build stops, as on main');
  assert.equal(r.would.length, 2);
  assert.ok(r.would.every((l) => /pid 90[12]: would stop/.test(l)), r.would.join(' | '));
});

test("w6897 (warn-only): a worker's turn ranks as before and logs nothing", async () => {
  const r = await turn(holder());
  assert.deepEqual(r.stopped, [902, 903], 'equal and lower stop; the high and the nightly are left (w6850)');
  assert.deepEqual(r.would, []);
});

test('w6897: benchBuildWouldYield is the w6850 outrank alone, never for the nightly', () => {
  assert.equal(benchBuildWouldYield(marks, [], undefined, 'sHigh'), true);
  assert.equal(benchBuildWouldYield(marks, ['sNormal'], undefined), true, 'a placed worker counts too');
  assert.equal(benchBuildWouldYield(marks, [], undefined, 'sLow'), false, 'low against low: already lowered or stopped');
  assert.equal(benchBuildWouldYield(marks, [], undefined, 'sNightly'), false);
  assert.equal(benchBuildWouldYield(marks, [], undefined), false, 'no worker: nothing spares it');
});
