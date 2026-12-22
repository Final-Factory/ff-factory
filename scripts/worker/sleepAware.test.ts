// w9199: an update on a laptop that sleeps on battery waits on awake time and defers, instead of failing and rolling back.
// m5 (2026-12-14, jobs 750f6578 and b218f34d): Maintenance Sleep, awake a few seconds about every 15 min, so 897, 680 and
// 1037 s of sleep counted as a silent new daemon. These legs replay that with a simulated clock.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SLEEP_DEFER_MS, asleepBeforeStart, awakeClock, parsePmsetBatt, parseSleepTime, waitForDaemon, type DaemonWait } from './sleepAware.ts';
import { UPDATE_WAIT } from './worker.ts';
import { runJob, type JobDeps } from './linkJob.ts';
import type { UpdateJob } from '../../machine/selfUpdate.ts';

/** m5's night: 2 s polls while awake, a few seconds awake, then about 15 min asleep. */
function sleepyMachine(o: { sleeps: boolean; awakePolls?: number; sleepMs?: number }) {
  let t = 1_000_000;
  let polls = 0;
  const now = () => t;
  const pause = async (ms: number) => {
    polls++;
    t += o.sleeps && polls % (o.awakePolls ?? 3) === 0 ? (o.sleepMs ?? 897_000) : ms;
  };
  return { now, pause, polls: () => polls };
}

function wait(m: ReturnType<typeof sleepyMachine>, o: { started?: boolean; seenAfterPolls?: number } = {}) {
  const said: string[] = [];
  let restarts = 0;
  const w: DaemonWait<boolean> = {
    look: async () => o.seenAfterPolls !== undefined && m.polls() >= o.seenAfterPolls,
    ok: (v) => v,
    refused: () => false,
    busy: () => false,
    started: () => o.started ?? true,
    restart: async () => void restarts++,
    quietMs: UPDATE_WAIT.quietMs,
    maxMs: UPDATE_WAIT.maxMs,
    clock: awakeClock(m.now, { timer: false }),
    say: (l) => void said.push(l),
    pause: m.pause,
  };
  return { w, said, restarts: () => restarts };
}

test('w9199: the awake clock leaves out a sleep gap and counts the polls around it', () => {
  let t = 0;
  const c = awakeClock(() => t, { timer: false });
  t += 2_000;
  assert.equal(c.awake(), 2_000);
  t += 897_000;
  t += 2_000;
  assert.equal(c.slept(), 897_000 + 2_000 - 5_000);
  assert.equal(c.awake(), 2_000 + 5_000);
  assert.equal(c.wall(), 901_000);
});

test('w9199: a new daemon that started on a Mac in Maintenance Sleep is deferred, not restarted or rolled back', async () => {
  const m = sleepyMachine({ sleeps: true });
  const { w, restarts } = wait(m, { started: true });
  const r = await waitForDaemon(w);
  assert.ok(r.deferred && r.deferred > 2 * 897_000, `deferred after sleeping: ${r.deferred}`);
  assert.equal(restarts(), 0, 'the sleep did not count as a silent daemon');
  assert.ok(w.clock.wall() >= SLEEP_DEFER_MS);
  assert.ok(w.clock.awake() < UPDATE_WAIT.quietMs, `awake only ${w.clock.awake()} ms`);
});

test('w9199: a daemon the portal sees after a sleep gap is a plain success', async () => {
  const m = sleepyMachine({ sleeps: true });
  const { w, restarts } = wait(m, { seenAfterPolls: 5 });
  const r = await waitForDaemon(w);
  assert.equal(r.view, true);
  assert.equal(r.deferred, undefined);
  assert.equal(restarts(), 0);
});

test('w9199: awake the whole time, a daemon never seen is restarted once and then given up on (the rollback stays)', async () => {
  const m = sleepyMachine({ sleeps: false });
  const { w, restarts } = wait(m, { started: true });
  const r = await waitForDaemon(w);
  assert.equal(r.view, false);
  assert.equal(r.deferred, undefined);
  assert.equal(restarts(), 1);
  assert.ok(w.clock.awake() >= 2 * UPDATE_WAIT.quietMs);
});

test('w9199: asleep, but the new daemon never started (or crash-loops): not deferred, so the code before goes back', async () => {
  const m = sleepyMachine({ sleeps: true });
  const { w, said } = wait(m, { started: false });
  const r = await waitForDaemon(w);
  assert.equal(r.deferred, undefined);
  assert.match(said.join('\n'), /never started: not deferred/);
});

test('w9199: on battery and slept recently, the update is deferred before it begins', () => {
  const now = Date.parse('2026-12-14T14:32:00Z');
  assert.match(asleepBeforeStart({ onBattery: true, lastSleepAt: now - 4 * 60_000 }, now) ?? '', /^machine asleep on battery, update deferred/);
  assert.equal(asleepBeforeStart({ onBattery: false, lastSleepAt: now - 60_000 }, now), undefined, 'on mains power it updates');
  assert.equal(asleepBeforeStart({ onBattery: true, lastSleepAt: now - 3 * 3_600_000 }, now), undefined, 'awake for hours on battery it updates');
  assert.equal(asleepBeforeStart({ onBattery: true }, now), undefined, 'never slept since boot');
  assert.equal(asleepBeforeStart({}, now), undefined, 'Windows: not known');
});

test('w9199: pmset and sysctl output', () => {
  assert.equal(parsePmsetBatt("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t77%; discharging"), true);
  assert.equal(parsePmsetBatt("Now drawing from 'AC Power'\n"), false);
  assert.equal(parsePmsetBatt(''), undefined);
  assert.equal(parseSleepTime('{ sec = 1765722600, usec = 12 } Sun Dec 14 14:30:00 2026'), 1765722600_000);
  assert.equal(parseSleepTime('{ sec = 0, usec = 0 } Wed Dec 31 17:00:00 1969'), undefined);
});

const NEW = 'b'.repeat(40);
const OLD = 'a'.repeat(12);
const job = (): UpdateJob => ({ id: 'j1', form: 'update', commit: NEW, root: '/r', appDir: '/r/daemon', service: 'FFFactoryDaemon', createdAt: '', phase: 'running' });

function linkMachine(o: { deferred?: boolean; asleep?: string }) {
  const folders = { app: OLD as string | undefined, 'app.old': undefined as string | undefined };
  const steps: string[] = [];
  const deps: JobDeps = {
    say: () => undefined,
    async update() {
      steps.push('update');
      [folders['app.old'], folders.app] = [folders.app, NEW.slice(0, 12)];
      return o.deferred ? { deferred: 'machine asleep on battery, update deferred: it slept 2614 s' } : false;
    },
    asleep: () => o.asleep,
    tools: async () => 0,
    uninstall: async () => undefined,
    version: (which) => folders[which],
    swapBack: async () => void steps.push('swapBack'),
    restart: async () => void steps.push('restart'),
    view: async () => ({ online: false }),
    save: () => undefined,
    sleep: async () => undefined,
    now: () => 0,
  };
  return { deps, steps, folders };
}

test('w9199: the link job reports a deferred update without putting the code before back', async () => {
  const m = linkMachine({ deferred: true });
  const out = await runJob(job(), m.deps);
  assert.equal(out.deferred, 'asleep');
  assert.equal(out.ok, false);
  assert.equal(out.rollback, undefined);
  assert.match(out.note ?? '', /^machine asleep on battery, update deferred/);
  assert.deepEqual(m.steps, ['update'], 'no swapBack, no restart');
  assert.equal(m.folders.app, NEW.slice(0, 12), 'the new code stays');
});

test('w9199: the link job asleep on battery at its start changes nothing', async () => {
  const m = linkMachine({ asleep: 'machine asleep on battery, update deferred: it slept 4 min ago' });
  const out = await runJob(job(), m.deps);
  assert.equal(out.deferred, 'asleep');
  assert.deepEqual(m.steps, []);
  assert.equal(m.folders.app, OLD);
});
