import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import type { QuietBuild } from './benchQuiet.ts';
import { CiJobMemory } from './ciJobMemory.ts';
import { CI_REST_MS, EditorTurn, HOLD_BUILDS_AFTER_MS, HOLD_CI_AFTER_MS, HOLD_CI_MAX_MS, SETTLE_MS } from './editorTurn.ts';
import { LoadGate, type LoadGateDeps } from './loadRunners.ts';
import { assess, type AssessInput, type MemHead, type SlotRequest } from './unitySlots.ts';
import type { Proc } from './unity.ts';
import { unityMemShort } from '../shared/unityMemory.ts';
import { longMemoryWaits, queueWaitsAll } from '../shared/queueWaits.ts';
import type { MachineStats, UnitySlotsReport } from '../shared/types.ts';
import { editorWaitPass, EDITOR_WAIT_AGAIN_MS } from '../server/editorWait.ts';
import type { Computer } from '../server/placement.ts';
import { tmpDir } from '../server/testTmp.ts';

/** w11487: an editor waited over 3 hours on BEAST for memory that CI jobs and builds kept taking, some of it counted twice. */

const MIN = 60_000;
const GB = 1024 ** 3;
const T0 = Date.parse('2026-12-25T15:01:00Z');
const R = '/w/ffu-runners';
const stamp = (ms: number) => new Date(ms).toISOString().slice(0, 19).replace('T', ' ');
const said = (ms: number, who: string, text: string) => `[${stamp(ms)}Z INFO ${who}] ${text}\n`;
const taken = (ms: number, id: string) => said(ms, 'BrokerMessageListener', `Acknowledging runner request '${id}'.`) + said(ms, 'Terminal', `WRITE LINE: ${stamp(ms)}Z: Running job: ${id}`);
const ended = (ms: number, id: string) => said(ms, 'Terminal', `WRITE LINE: ${stamp(ms)}Z: Job ${id} completed with result: Succeeded`);
const worker = (pid: number, name: string): Proc[] => [
  { pid, ppid: 1, cmd: `${R}/${name}/bin/Runner.Listener run` },
  { pid: pid + 1, ppid: pid, cmd: `${R}/${name}/bin/Runner.Worker spawnclient 1 2` },
  { pid: pid + 2, ppid: pid + 1, cmd: 'rustc' },
];

function jobMemory(t: TestContext) {
  const s = { now: T0, held: new Map<number, number>(), kind: 'gate', file: path.join(tmpDir('ff-w11487-', t), 'ci.json') };
  const make = () => new CiJobMemory({ stateFile: s.file, now: () => s.now, memOf: async (pids) => new Map(pids.filter((p) => s.held.has(p)).map((p) => [p, s.held.get(p)!])), jobName: () => s.kind });
  const tree = (pid: number) => [pid, pid + 1];
  /** A whole run of one job that peaks at `gb`. */
  const run = async (m: CiJobMemory, gb: number) => {
    for (const part of [0.2, 1, 0.5]) {
      s.held.set(103, gb * part);
      s.held.set(102, 0);
      await m.look(worker(101, 'a'), tree, true);
      s.now += MIN;
    }
    await m.look([], tree, true);
  };
  return { s, make, tree, run };
}

test('w11487: a CI job whose memory is already in use counts only what it may still grow by', async (t) => {
  const { s, make, tree, run } = jobMemory(t);
  const m = make();
  const held = async (gb: number) => (s.held.set(103, gb), (s.now += MIN), m.look(worker(101, 'a'), tree, true));
  assert.equal((await held(6)).growGB, 4, 'an unmeasured kind counts 10 GB whole, less what it holds');
  await m.look([], tree, true);
  for (const gb of [7, 12, 8]) await run(m, gb);
  assert.equal(m.peakOf('gate'), 12, 'measured: the largest of its peaks');
  const now = await held(11);
  assert.deepEqual([now.growGB, now.heldGB, now.jobs], [1, 11, 1]);
  assert.equal((await held(13)).growGB, 0);

  // BEAST at 18:18Z: 29.4 GB free beside two jobs that had taken theirs. The flat count kept the editor out.
  const beast = { freeGB: 29.4, totalGB: 64, ciJobs: 2 };
  assert.match(unityMemShort(beast) ?? 'fits', /20 GB for 2 CI jobs/);
  assert.equal(unityMemShort({ ...beast, ciGrow: { gb: 2, jobs: 2 } }), undefined);
  assert.match(unityMemShort({ ...beast, ciJobs: 3, ciGrow: { gb: 2, jobs: 2 } }) ?? 'fits', /12 GB more for 3 CI jobs/, 'a job started since that look counts whole');
});

test('w11487: measured peaks outlive a daemon restart, and a failed read counts the whole peak', async (t) => {
  const { s, make, tree, run } = jobMemory(t);
  const m = make();
  for (const gb of [4, 5, 4]) await run(m, gb);
  const again = make();
  assert.equal(again.peakOf('gate'), 5);
  s.held.clear();
  assert.equal((await again.look(worker(201, 'b'), tree, true)).growGB, 5);
});

/** A computer of `total` GB: 3 runners whose next job always waits, and a new worker build every 3 minutes. */
async function busyComputer(o: { turn: boolean; hours: number }) {
  const total = 64;
  const JOB = 9;
  const names = ['a', 'b', 'c'];
  const s = { now: T0, stopped: new Set<string>(), killed: 0, ends: new Map<string, number>(), logs: new Map(names.map((n) => [n, ended(T0 - 1000, 'old')])), builds: [] as { session: string; until: number }[], paused: new Set<string>(), jobs: 0, head: undefined as MemHead | undefined, started: 0, log: [] as string[] };
  const procs = () => names.flatMap((n, i): Proc[] => (s.ends.has(n) ? worker(100 * (i + 1), n) : worker(100 * (i + 1), n).slice(0, 1)));
  const avail = () => total - 20 - JOB * s.ends.size - 4 * s.builds.filter((b) => !s.paused.has(b.session)).length - (s.started ? 18 : 0);
  const turn = new EditorTurn({ turn: () => (o.turn ? { ...(s.head ? { head: s.head } : {}), unityGrowGB: 0 } : undefined), availGB: avail, now: () => s.now, log: (l) => s.log.push(l) });
  const nameOf = (root: string) => root.split('/').pop()!;
  const gate = new LoadGate({
    settings: undefined,
    procs: async () => procs(),
    cpu: () => 0,
    suspend: async (pid, resume) => void (resume ? s.stopped.delete(names[pid / 100 - 1]) : s.stopped.add(names[pid / 100 - 1])),
    diag: (root) => s.logs.get(nameOf(root)),
    editorTurn: () => turn.ciHold(),
    read: () => undefined,
    write: () => undefined,
    log: (l) => s.log.push(l),
    now: () => s.now,
  } satisfies LoadGateDeps);
  const editor: SlotRequest = { id: 'r1', holder: 'sandbox:slot1', count: 1, pid: 5, label: 'editor of slot1', session: 'editor:slot1', createdAt: T0 };
  for (let i = 0; s.now < T0 + o.hours * 60 * MIN && !s.started; i++, s.now += 15_000) {
    for (const [n, at] of s.ends)
      if (at <= s.now) {
        if (s.stopped.has(n)) s.killed++;
        s.ends.delete(n);
        s.logs.set(n, s.logs.get(n)! + ended(s.now, 'job'));
      }
    await gate.tick();
    for (const [k, n] of names.entries())
      if (!s.ends.has(n) && !s.stopped.has(n)) {
        s.ends.set(n, s.now + (12 + 5 * k) * MIN);
        s.logs.set(n, s.logs.get(n)! + taken(s.now, 'job'));
        s.jobs++;
      }
    s.builds = s.builds.filter((b) => b.until > s.now || s.paused.has(b.session));
    if (i % 12 === 0 && s.builds.length < 4) s.builds.push({ session: `w${i}`, until: s.now + 9 * MIN });
    const quiet = turn.holder(undefined);
    s.paused = new Set(quiet?.hold?.(s.builds.map((b): QuietBuild => ({ session: b.session, heldGB: 0.5, compiling: true }))).keys() ?? []);
    const claimed = { ciClaimGB: 0, buildsGB: 0, unityGB: 0, ci: { jobs: s.ends.size, growGB: 0, heldGB: JOB * s.ends.size, parkedGB: 0 }, others: { ciGB: 0, workersGB: 0 } };
    const a = assess({ platform: 'linux', procs: procs(), requests: [editor], places: [], limit: 3, now: s.now, memFreeGB: avail(), memTotalGB: total, ciJobs: s.ends.size, claimed } satisfies AssessInput);
    s.head = a.memHead;
    if (a.grant.length) s.started = s.now;
  }
  return { s, turn, gate };
}

test('w11487: an editor beside a steady stream of CI jobs and builds has its turn, and no running job is stopped', async () => {
  const before = await busyComputer({ turn: false, hours: 6 });
  assert.equal(before.s.started, 0, 'without a turn it never starts');
  assert.ok(before.s.jobs > 20);
  const { s, gate } = await busyComputer({ turn: true, hours: 6 });
  assert.ok(s.started, `never started: ${s.log.join('\n')}`);
  const waited = s.started - T0;
  assert.ok(waited < 60 * MIN, `waited ${waited / MIN} min`);
  assert.equal(s.killed, 0, 'only idle runners are held');
  s.head = undefined;
  await gate.tick();
  assert.equal(s.stopped.size, 0, 'the runners take jobs again as soon as it has started');
});

function turnKit() {
  const s = { now: T0, head: undefined as MemHead | undefined, avail: 40, grow: 0, log: [] as string[], events: [] as string[] };
  const turn = new EditorTurn({ turn: () => ({ ...(s.head ? { head: s.head } : {}), unityGrowGB: s.grow }), availGB: () => s.avail, now: () => s.now, log: (l) => s.log.push(l), onEvent: (l) => s.events.push(l) });
  const head = (ciHoldsIt = true): MemHead => ({ id: 'r1', label: 'editor of slot1', since: T0, why: '20 GB memory free, 30 GB needed', ciHoldsIt });
  const b = (...ids: string[]): QuietBuild[] => ids.map((session) => ({ session, heldGB: 1, compiling: true }));
  const waits = (...ids: string[]) => [...(turn.holder(undefined)?.hold?.(b(...ids)).keys() ?? [])];
  return { s, turn, head, b, waits };
}

test('w11487: builds that ran as the turn began go on, later ones wait, and they go on one by one after the start', () => {
  const { s, head, waits } = turnKit();
  s.head = head();
  s.now = T0 + HOLD_BUILDS_AFTER_MS - 1;
  assert.deepEqual(waits('a', 'b'), [], 'not yet');
  s.now += 1;
  assert.deepEqual(waits('a'), [], 'a compiles already');
  assert.deepEqual(waits('a', 'b', 'c'), ['b', 'c']);
  s.head = undefined;
  s.grow = 18;
  s.avail = 18 + 4 + 3 + 3;
  assert.deepEqual(waits('a', 'b', 'c'), ['c'], 'room for one beside what a and the new editor still take');
  s.now += SETTLE_MS;
  assert.deepEqual(waits('a', 'b', 'c'), []);
});

test("w11487: a CI job's own memory rule stays as it is while an editor waits: its builds wait too, under its ticket", () => {
  const { s, turn, head, b } = turnKit();
  const inner = { ticket: 'ci-1', why: 'CI has no memory', hold: () => new Map([['a', 'CI']]) };
  assert.equal(turn.holder(inner), inner);
  s.head = head();
  s.now += HOLD_BUILDS_AFTER_MS;
  turn.holder(inner)!.hold!(b('a'));
  const h = turn.holder(inner)!;
  assert.equal(h.ticket, 'ci-1');
  assert.deepEqual([...h.hold!(b('a', 'b')).keys()].sort(), ['a', 'b']);
});

test('w11487: CI takes no next job only when CI holds the memory, at most an hour at a time', () => {
  const { s, turn, head } = turnKit();
  s.head = head(false);
  s.now = T0 + HOLD_CI_AFTER_MS;
  assert.equal(turn.ciHold(), undefined, 'CI is not what holds it: CI goes on');
  s.head = head();
  assert.match(turn.ciHold()!.why, /editor of slot1 has waited 20 min/);
  s.head = head(false);
  s.now += 30_000;
  assert.ok(turn.ciHold(), 'one wavering look does not let go');
  s.now += MIN;
  assert.equal(turn.ciHold(), undefined);
  s.head = head();
  assert.ok(turn.ciHold());
  s.now += HOLD_CI_MAX_MS;
  assert.equal(turn.ciHold(), undefined, 'the longest hold');
  s.now += CI_REST_MS - 1;
  assert.equal(turn.ciHold(), undefined);
  s.now += 1;
  assert.ok(turn.ciHold());
  s.head = undefined;
  assert.equal(turn.ciHold(), undefined, 'it has started');
  assert.equal(s.events.length, 3);
});

const unity = (o: Partial<UnitySlotsReport>, now = T0 + 215 * MIN): UnitySlotsReport => ({ limit: 3, used: 1, interactive: 1, batch: 0, outside: 0, players: 0, overLimit: false, ramLimitPct: 85, waiting: [], granted: [], at: new Date(now).toISOString(), ...o });
const waiting = [{ label: 'editor of slot1', count: 1, holder: 'sandbox:slot1', since: new Date(T0).toISOString(), why: '20.0 GB memory free, 33.0 GB needed (20 GB for 2 CI jobs)', session: 'editor:slot1' }];

test("w11487: a wait over the limit is on the request's row, with what holds it and where there is room", () => {
  const st = (u: UnitySlotsReport, freeGB: number) => ({ unity: u, memTotalBytes: 64 * GB, memUsedBytes: (64 - freeGB) * GB }) as unknown as MachineStats;
  const row = (stats: Record<string, MachineStats>) => queueWaitsAll(stats).find((q) => q.kind === 'memory')!.what;
  assert.match(row({ beast: st(unity({ waiting }), 20), m5: st(unity({}), 40), biscuit: st(unity({}), 12) }), /33\.0 GB needed \(20 GB for 2 CI jobs\).*over the 30 min limit \(3 h 30 min so far\); a Unity slot and memory are free now on m5$/);
  assert.match(row({ beast: st(unity({ waiting }), 20), m5: st(unity({ used: 3 }), 40) }), /no other computer has/);
  assert.doesNotMatch(row({ beast: st(unity({ waiting }, T0 + 29 * MIN), 20) }), /limit/);
});

test('w11487: the dispatcher is told once of a wait over the limit, and again only after two hours', () => {
  const said: string[] = [];
  const told = new Map<string, number>();
  const c: Computer = { id: 'beast', online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 1, maxSandboxes: 4, freeSandboxes: 1, memTotalBytes: 64 * GB, memUsedBytes: 10 * GB };
  const places = [c, { ...c, id: 'm5' }, { ...c, id: 'lothdesktop', memUsedBytes: 55 * GB }, { ...c, id: 'biscuit' }];
  const pass = (now: number) => editorWaitPass({ waits: longMemoryWaits('beast', unity({ waiting })), places: () => places, prefs: { hold: { biscuit: 'off for now' } }, workOf: () => [{ id: 'w11406', title: 'Regression check' }], told, report: (t) => said.push(t) }, now);
  pass(T0);
  pass(T0 + MIN);
  assert.equal(said.length, 1);
  assert.match(said[0], /editor of slot1 on beast \(w11406 "Regression check"\) has waited 3 h 35 min .*What holds it: 20\.0 GB memory free.*Room and memory for it now: m5; stop_agent/);
  pass(T0 + EDITOR_WAIT_AGAIN_MS);
  assert.equal(said.length, 2);
});
