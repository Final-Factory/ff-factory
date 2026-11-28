import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BenchTurn, benchBuildExempt, benchOutranks, type BenchTurnDeps, type Holder, type TurnBuild } from '../machine/benchTurn.ts';
import { UnityReaper, type ReaperDeps } from '../machine/unityReaper.ts';
import { benchTopPriority } from './agents.ts';
import { servedBy } from '../shared/workState.ts';
import type { BenchPriority, WorkItem, WorkPriority } from '../shared/types.ts';

/**
 * w6850 (lothsahn: an exclusive bench ticket never stops running work whose priority is higher than its own; it waits for
 * it). On LothDesktop on 2026-11-27 the exclusive turn of w6814 (high) stopped the build of the urgent pair run w6535 twice
 * (20:23Z pid 53956, 21:18Z pid 58312): its worker 7755bd22 also held w6778 (urgent), so every ticket of it ran as urgent.
 */

const T0 = Date.parse('2026-11-27T21:00:00Z');

const mark = (priority: WorkPriority, extra: Partial<BenchPriority> = {}): BenchPriority => ({ priority, requests: [], ...extra });

function holder(over: Partial<Holder> = {}): Holder {
  return { ticket: 't00000638', mode: 'exclusive', what: 'timed fps A', pid: 900, host: 'lothdesktop', sandbox: 'slot1', session: 'sTimed', requests: ['w6814'], granted: { at: 'x', ts: T0 / 1000 }, maxMin: 60, ownerPid: 800, until: T0 + 30 * 60_000, ...over };
}

function turnWith(builds: TurnBuild[], marks: Record<string, BenchPriority>, placed: Record<string, string[]>) {
  const s = { holder: undefined as Holder | undefined, builds, stopped: [] as number[] };
  const d: BenchTurnDeps = {
    holder: () => s.holder,
    editors: () => [],
    closed: () => [],
    players: () => [],
    procs: async () => builds.map((b) => ({ pid: b.pid, ppid: 1, cmd: '' })),
    closeEditor: async () => ({ closed: true, text: 'closed' }),
    reopenEditor: async () => 'started',
    closePlayer: async () => 'asked',
    builds: () => s.builds,
    // the daemon's own wiring (machine/daemon.ts): the workers placed in the build's sandbox, and the session that started it
    exemptSandbox: (id, h, buildSession) => benchBuildExempt(marks, placed[id] ?? [], h, buildSession),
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
  return { s, turn: new BenchTurn(d) };
}

const settle = () => new Promise((r) => setTimeout(r, 10));

test('w6850: a high exclusive turn leaves a running urgent build, by its sandbox worker or by the session that started it; equal and lower ones still stop', async () => {
  const marks = { sTimed: mark('high'), sUrgent: mark('urgent'), sFrantic: mark('urgent', { level: 'release' }), sPeer: mark('high'), sNormal: mark('normal') };
  const { s, turn } = turnWith(
    [
      { pid: 601, sandbox: 'slot3', session: 'sUrgent' }, // the urgent pair run's build, its worker moved on: kept by its run file
      { pid: 602, sandbox: 'slot4' }, // an urgent worker placed in the sandbox, no run file: kept (w4620)
      { pid: 603, sandbox: 'slot5', session: 'sFrantic' }, // a release (frantic) build: kept
      { pid: 604, sandbox: 'slot6', session: 'sPeer' }, // equal priority: stopped, as before
      { pid: 605, sandbox: 'slot7', session: 'sNormal' }, // lower: stopped
      { pid: 606, sandbox: 'slot8', session: 'sUnmarked' }, // no mark counts low: stopped
    ],
    marks,
    { slot4: ['sUrgent'] },
  );
  s.holder = holder();
  await turn.tick();
  await settle();
  assert.deepEqual([...s.stopped].sort(), [604, 605, 606]);
  assert.deepEqual(s.builds.map((b) => b.pid).sort(), [601, 602, 603]);
});

test('w6850: the turn leaves the editor and the player of higher-priority work, and still closes equal and lower ones', async () => {
  const marks = { sTimed: mark('high'), sUrgent: mark('urgent'), sPeer: mark('high') };
  const placed: Record<string, string[]> = { slot3: ['sUrgent'], slot6: ['sPeer'] };
  const closed: string[] = [];
  const asked: number[] = [];
  let h: Holder | undefined;
  const d: BenchTurnDeps = {
    holder: () => h,
    editors: () => [{ id: 'slot3', running: true, pid: 701 }, { id: 'slot6', running: true, pid: 702 }],
    closed: () => [],
    players: () => [
      { pid: 801, session: 'sUrgent', sandbox: 'slot9', slot: 'p1' }, // the urgent worker's player, from another sandbox's slot
      { pid: 802, session: 'sPeer', sandbox: 'slot6', slot: 'p2' },
    ],
    procs: async () => [701, 702, 801, 802].map((pid) => ({ pid, ppid: 1, cmd: '' })),
    closeEditor: async (id) => {
      closed.push(id);
      return { closed: true, text: 'closed' };
    },
    reopenEditor: async () => 'started',
    closePlayer: async (pid) => {
      asked.push(pid);
      return 'asked';
    },
    outranksHolder: (sandbox, holderSession, session) => benchOutranks(marks, [...(sandbox ? placed[sandbox] ?? [] : []), session], holderSession),
    writeClosed: () => undefined,
    log: () => undefined,
    now: () => T0,
  };
  const turn = new BenchTurn(d);
  h = holder();
  await turn.tick();
  await settle();
  assert.deepEqual(closed, ['slot6']);
  assert.deepEqual(asked, [802]);
});

test('w6850: benchBuildExempt ranks the holder, the sandbox workers and the starter; a nightly is always left; no holder mark counts low', () => {
  const marks = { h: mark('high'), u: mark('urgent'), n: mark('normal'), night: mark('low', { exempt: 'nightly' }) };
  assert.equal(benchBuildExempt(marks, [], 'h', 'u'), true);
  assert.equal(benchBuildExempt(marks, ['u'], 'h'), true);
  assert.equal(benchBuildExempt(marks, ['n'], 'h', 'n'), false);
  assert.equal(benchBuildExempt(marks, [], 'h', 'h'), false, 'equal priority is not exempt');
  assert.equal(benchBuildExempt(marks, [], 'h'), false, 'no worker and no starter: low');
  assert.equal(benchBuildExempt(marks, [], 'h', 'night'), true);
  assert.equal(benchBuildExempt(marks, [], 'unknown', 'n'), true, 'a holder with no mark counts low');
});

test('w6850: the reaper finds the session of the unity-slot run above a build, through the wrapper; none when no run recorded one', () => {
  const reaper = new UnityReaper({} as ReaperDeps);
  const procs = [
    { pid: 10, ppid: 1, cmd: 'worker shell' },
    { pid: 20, ppid: 10, cmd: 'unity-slot run' },
    { pid: 30, ppid: 20, cmd: 'unity-slot wrapper' },
    { pid: 40, ppid: 30, cmd: 'Unity -batchmode' },
    { pid: 50, ppid: 1, cmd: 'Unity -batchmode' },
  ];
  const runs = [{ pid: 20, session: 'sUrgent' }, { pid: 99 }];
  assert.equal(reaper.runSession({ ppid: 30 }, procs, runs), 'sUrgent');
  assert.equal(reaper.runSession({ ppid: 1 }, procs, runs), undefined);
  assert.equal(reaper.runSession({ ppid: 30 }, procs, []), undefined);
});

function req(id: string, priority: WorkPriority, links: WorkItem['links']): WorkItem {
  return { id, priority, status: 'active', createdAt: '2026-11-27T10:00:00Z', sessionIds: ['7755bd22'], links } as unknown as WorkItem;
}

test('w6850: a worker on two requests takes the bench priority of the one it was last sent, not the top of both', () => {
  // the live case: w6778 (urgent) sent first, w6814 (high) sent to the same worker at 18:36
  const w6778 = req('w6778', 'urgent', { '7755bd22': { at: '2026-11-27T17:00:00Z', how: 'sent' } });
  const w6814 = req('w6814', 'high', { '7755bd22': { at: '2026-11-27T18:36:00Z', how: 'sent' } });
  const served = servedBy('7755bd22', [w6778, w6814]);
  assert.deepEqual([...served], ['w6814']);
  assert.equal(benchTopPriority([w6778, w6814], served), 'high');
  // sent w6778 again later: it serves w6778 and runs urgent
  const again = req('w6778', 'urgent', { '7755bd22': { at: '2026-11-27T19:00:00Z', how: 'sent' } });
  assert.equal(benchTopPriority([again, w6814], servedBy('7755bd22', [again, w6814])), 'urgent');
  // a request linked to it after the last send shares the turn, so the top of those counts
  const linked = req('w7000', 'urgent', { '7755bd22': { at: '2026-11-27T18:40:00Z', how: 'linked' } });
  assert.equal(benchTopPriority([w6778, w6814, linked], servedBy('7755bd22', [w6778, w6814, linked])), 'urgent');
  // nothing it serves is open here (a follow-up, a timed run's requests): the top of all it holds, as before
  assert.equal(benchTopPriority([w6778, w6814], new Set()), 'urgent');
  assert.equal(benchTopPriority([w6778, w6814], new Set(['w1'])), 'urgent');
});

test("w6850 review (w6856): a person's turn and a turn with no worker session still close higher-priority workers' editors, and a person's turn asks their players to quit", async () => {
  const marks = { sNormal: mark('normal'), sUrgent: mark('urgent') };
  const placed: Record<string, string[]> = { slot3: ['sNormal'] };
  async function run(over: Partial<Holder>) {
    const closed: string[] = [];
    const asked: number[] = [];
    let h: Holder | undefined;
    const d: BenchTurnDeps = {
      holder: () => h,
      editors: () => [{ id: 'slot3', running: true, pid: 701 }],
      closed: () => [],
      players: () => [{ pid: 801, session: 'sUrgent', sandbox: 'slot3', slot: 'p1' }],
      procs: async () => [701, 801].map((pid) => ({ pid, ppid: 1, cmd: '' })),
      closeEditor: async (id) => {
        closed.push(id);
        return { closed: true, text: 'closed' };
      },
      reopenEditor: async () => 'started',
      closePlayer: async (pid) => {
        asked.push(pid);
        return 'asked';
      },
      outranksHolder: (sandbox, holderSession, session) => benchOutranks(marks, [...(sandbox ? placed[sandbox] ?? [] : []), session], holderSession),
      writeClosed: () => undefined,
      log: () => undefined,
      now: () => T0,
    };
    const turn = new BenchTurn(d);
    h = holder({ sandbox: undefined, ...over });
    await turn.tick();
    await settle();
    return { closed, asked };
  }
  // w1894: a person playing the game on this PC; no session
  assert.deepEqual(await run({ session: undefined, person: { who: 'lothsahn', ends: 'when they quit' } }), { closed: ['slot3'], asked: [801] });
  // a person's own timed run from the main clone: no session, no person; its players are left as before (no session to tell them apart)
  assert.deepEqual(await run({ session: undefined }), { closed: ['slot3'], asked: [] });
});
