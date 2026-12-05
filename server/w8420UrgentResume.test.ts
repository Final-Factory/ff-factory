// w8420 (seventh review, its probe): an urgent or frantic resume on a computer that takes no build or test work (LothLaptop)
// frees nobody's sandbox there (resumeWant), since answer() never places it there; built on the w5260 rig.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PlaceAgain } from './placeAgain.ts';
import { NO_BUILD_WORK } from './machines.ts';
import type { Pressure } from './priorityReclaim.ts';
import type { Machine, MachineSandbox, SessionInfo, WorkPriority } from '../shared/types.ts';

const T0 = Date.parse('2026-11-23T11:46:00Z');
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();

const worker = (id: string, sandbox: string, over: Partial<SessionInfo> = {}): SessionInfo => ({
  id,
  kind: 'worker',
  machineId: 'beast',
  machineSandbox: sandbox,
  title: id,
  status: 'stopped',
  permissionMode: 'default',
  createdAt: iso(T0 - 3600_000),
  lastActivityAt: iso(T0 - 5 * MIN),
  turns: 3,
  costUsd: 1,
  pendingPermissions: [],
  ...over,
});

const sandbox = (id: string, branch: string, sessionIds: string[]): MachineSandbox => ({
  id,
  branch: `sandbox/${id}`,
  base: 'origin/master',
  path: `/sb/${id}`,
  purpose: id,
  status: 'ready',
  createdAt: iso(T0 - 86_400_000),
  unity: { state: 'stopped' },
  sessionIds,
  git: { branch, dirty: 0, untracked: 0, ahead: 0, at: iso(T0 - MIN) },
});

/** A PlaceAgain over beast: `ci` is the set of workers whose requests wait on CI; `clock` moves the time. */
function rig(sessions: SessionInfo[], sbs: MachineSandbox[], prio: Record<string, WorkPriority | undefined>, o: { live?: string[]; ci?: string[]; pressure?: Pressure[]; resumePreempt?: string[] } = {}) {
  const told: { id: string; text: string }[] = [];
  const events: { work: string; sandbox: string; released: boolean; preempt: boolean }[] = [];
  const live = new Set(o.live ?? []);
  const ci = new Set(o.ci ?? []);
  const clock = { now: T0, soon: 0 };
  const machine = { id: 'beast', sandboxes: sbs } as unknown as Machine;
  const p = new PlaceAgain({
    sessions: () => sessions,
    machine: () => machine,
    machines: () => [machine],
    isLive: (id) => live.has(id),
    online: () => true,
    unityHolders: () => [],
    workOver: () => undefined,
    ciWait: (s) => (ci.has(s.id) ? `its request waits on CI on Final-Factory/FinalFactory#4212` : undefined),
    keepLive: () => undefined,
    queued: (id) => !!sessions.find((s) => s.id === id)?.queuedSend,
    stopLive: (id) => live.delete(id),
    stopEditor: async () => undefined,
    switchBranch: async (_m, branch) => ({ notes: [`switched to ${branch}`] }),
    save: () => undefined,
    saveMachine: () => undefined,
    note: () => undefined,
    drain: () => undefined,
    soon: () => void clock.soon++,
    now: () => clock.now,
    pressure: () => o.pressure ?? [],
    priorityOf: (s) => prio[s.id],
    requestsOf: (s) => (s.id === 'f' ? ['w5186'] : [`req-${s.id}`]),
    resumePreempt: (s) => (o.resumePreempt ?? []).includes(s.id),
    reclaimed: (e) => events.push({ work: e.work, sandbox: e.sandbox, released: e.released, preempt: e.preempt }),
    tell: (id, text) => void told.push({ id, text }),
  });
  return { p, live, ci, clock, told, events };
}

test('w8420: a frantic released game worker on a computer that takes no build or test work frees no sandbox there; it waits as for room (control: without the rule it frees one)', (t) => {
  const run = (rule: boolean) => {
    if (rule) (NO_BUILD_WORK as Record<string, string>).beast = 'test: beast stands in for LothLaptop';
    try {
      const f = worker('f', 'slot5', { placeReleased: { at: iso(T0 - 88 * MIN), sandbox: 'slot5', branch: 'w5186-burst-power-icon', why: 'waits on CI', wait: true }, queuedSend: iso(T0) });
      const a = worker('a', 'slot5', { status: 'idle', lastActivityAt: iso(T0 - 2 * MIN) });
      const b = worker('b', 'slot2', { status: 'idle', lastActivityAt: iso(T0 - 20 * MIN) });
      const sbs = [sandbox('slot5', 'regress/x', ['a']), sandbox('slot2', 'w5253-work', ['b'])];
      const r = rig([f, a, b], sbs, { f: 'frantic', a: 'normal', b: 'normal' }, { live: ['a', 'b'] });
      const first = r.p.answer(f);
      r.clock.now += 20_000;
      const freeing = r.p.resumeFreeing(f);
      r.clock.now += 5_000;
      r.p.tick();
      b.status = 'stopped';
      r.clock.now += 5_000;
      r.p.tick();
      return { first, freeing, events: r.events, bReleased: !!b.placeReleased };
    } finally {
      delete (NO_BUILD_WORK as Record<string, string>).beast;
    }
  };
  void t;
  const on = run(true);
  assert.match(on.first ?? '', /^no sandbox on beast for game work: it takes no build or test work/);
  assert.equal(on.freeing, undefined, 'no sandbox there is being freed for it');
  assert.deepEqual(on.events, [], 'nothing there is taken for it');
  assert.equal(on.bReleased, false, "b's sandbox stays b's");
  const off = run(false);
  assert.ok(off.events.length > 0 || off.freeing, 'control: without the rule the frantic resume takes a sandbox there');
});
