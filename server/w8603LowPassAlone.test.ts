import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CleanupRunner, beforeOrInFirstStep, type CleanupRun } from './cleanup.ts';

const GB = 1024 ** 3;
const none: CleanupRun = { removed: [], failed: [], bytes: 0 };
const tickOnce = () => new Promise((res) => setImmediate(res));

// w8603: on m3, 2026-12-06, a low pass (03:42Z) and an asked one (02:49Z) sat 51 and 62 min in their own step until a deploy
// restart cut them off, and a low pass from 06:29Z ran on past 07:42Z. The released ffu slots' first step ran alone only
// beside a pass that is not low, so for those hours nothing took a target released after the pass began (m5: an asked pass
// at 06:50Z was refused with 8.9 GB free). Past its own first step, a low pass now has the first step run alone beside it.
function rig(o: { free: number; criticalFreeGB?: number }) {
  let now = Date.parse('2026-12-06T03:42:00Z');
  const s = { free: o.free };
  const alone: { trigger: string; duringLow: boolean }[] = [];
  let pastFirst!: () => void;
  const firstGate = new Promise<void>((res) => (pastFirst = res));
  let release!: () => void;
  const inFlight = new Promise<void>((res) => (release = res));
  const passes: boolean[] = [];
  const r = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 60, ...(o.criticalFreeGB !== undefined ? { criticalFreeGB: o.criticalFreeGB } : {}) }),
    diskPaths: () => ['/'],
    statfs: async () => ({ free: s.free, total: 900 * GB }),
    // As the daemon's pass says its steps: its own two, cleanupPass's first step, then (once let on) own, where it sits.
    pass: async (low, opts) => {
      passes.push(low);
      opts.step?.('stray temp', {});
      opts.step?.('library seed', {});
      opts.step?.('ffu first', {});
      opts.step?.('ffu firstRemove', { 'ffu first': 1 });
      opts.step?.('ffu firstSweep', { 'ffu first': 1 });
      await firstGate;
      opts.step?.('own', { 'ffu first': 1, 'ffu firstSweep': 1 });
      await inFlight;
      return none;
    },
    consumers: async () => [],
    log: () => undefined,
    done: () => undefined,
    now: () => now,
    firstAlone: async (trigger, duringLow) => void alone.push({ trigger, duringLow: !!duringLow }),
  });
  return { r, s, alone, passes, pastFirst, release, advance: (min: number) => (now += min * 60_000) };
}

test('w8603: the step names: the daemon\'s own two and the first step\'s are before or in it, the rest past it', () => {
  for (const n of ['stray temp', 'library seed', 'ffu first', 'ffu firstRemove', 'ffu firstSweep', 'ffu firstSweepRemove']) assert.equal(beforeOrInFirstStep(n), true, n);
  for (const n of ['own', 'regular', 'remove', 'stale', 'cap', 'removeStale', 'listed', 'size', 'ownRemove']) assert.equal(beforeOrInFirstStep(n), false, n);
});

test('w8603: beside a low pass still in its first step, nothing runs alone (it takes the targets at low itself)', async () => {
  const g = rig({ free: 40 * GB });
  const low = g.r.tick();
  await tickOnce();
  assert.deepEqual(g.passes, [true], 'a low-space pass is in flight');
  g.advance(20);
  await g.r.tick();
  assert.equal(await g.r.run('asked'), undefined, 'the pass in flight answers the asked one');
  assert.deepEqual(g.alone, []);
  g.pastFirst();
  g.release();
  await low;
});

test('w8603: past its first step, a low pass has the first step run alone beside it, at most every 15 min from its start', async () => {
  const g = rig({ free: 40 * GB });
  const low = g.r.tick();
  await tickOnce();
  g.pastFirst();
  await tickOnce();
  g.advance(10);
  await g.r.tick();
  assert.deepEqual(g.alone, [], 'not within 15 min of the pass\'s own first step');
  g.advance(5);
  await g.r.tick();
  assert.deepEqual(g.alone, [{ trigger: 'low-space', duringLow: true }], '15 min on, still low: the first step alone');
  g.advance(10);
  await g.r.tick();
  assert.equal(g.alone.length, 1, 'not again within 15 min');
  assert.equal(await g.r.run('asked'), undefined);
  assert.deepEqual(g.alone[1], { trigger: 'asked', duringLow: true }, 'an asked pass is not throttled');
  assert.equal(await g.r.run('critical'), undefined);
  assert.deepEqual(g.alone[2], { trigger: 'critical', duringLow: true });
  assert.equal(await g.r.run('asked', { dryRun: true }), undefined);
  assert.equal(g.alone.length, 3, 'a dry run never runs it');
  g.release();
  await low;
});

test('w8507: beside a low pass past its first step, below the critical line the first step alone runs as critical', async () => {
  const g = rig({ free: 40 * GB, criticalFreeGB: 50 });
  const low = g.r.tick();
  await tickOnce();
  g.pastFirst();
  await tickOnce();
  g.advance(15);
  await g.r.tick();
  assert.deepEqual(g.alone, [{ trigger: 'critical', duringLow: true }], 'it may take a whole runner job folder');
  g.s.free = 55 * GB;
  g.advance(15);
  await g.r.tick();
  assert.deepEqual(g.alone[1], { trigger: 'low-space', duringLow: true }, 'above the critical line: low, prune only');
  g.release();
  await low;
});

test('w8603: beside a low pass past its first step, free space back above the soft threshold: a tick runs nothing alone', async () => {
  const g = rig({ free: 40 * GB });
  const low = g.r.tick();
  await tickOnce();
  g.pastFirst();
  await tickOnce();
  g.s.free = 200 * GB;
  g.advance(30);
  await g.r.tick();
  assert.deepEqual(g.alone, []);
  g.release();
  await low;
});

// One runner, two low passes: the first gets past its first step and finishes (or throws); the second sits in its first step.
for (const throwFirst of [false, true]) {
  test(`w8603: the next pass on the same runner starts its first step afresh (the one before ${throwFirst ? 'threw' : 'finished'})`, async () => {
    let now = Date.parse('2026-12-06T03:42:00Z');
    const alone: string[] = [];
    let n = 0;
    let openSecond!: () => void;
    const secondGate = new Promise<void>((res) => (openSecond = res));
    const r = new CleanupRunner({
      settings: () => ({ everyMinutes: 60, softFreeGB: 60 }),
      diskPaths: () => ['/'],
      statfs: async () => ({ free: 40 * GB, total: 900 * GB }),
      pass: async (_low, opts) => {
        n++;
        opts.step?.('stray temp', {});
        opts.step?.('ffu first', {});
        if (n === 1) {
          opts.step?.('own', {});
          if (throwFirst) throw new Error('boom');
          return none;
        }
        await secondGate;
        return none;
      },
      consumers: async () => [],
      log: () => undefined,
      done: () => undefined,
      now: () => now,
      firstAlone: async (t) => void alone.push(t),
    });
    await r.run('low-space').catch(() => undefined);
    now += 16 * 60_000;
    const second = r.run('low-space');
    await tickOnce();
    await tickOnce();
    now += 16 * 60_000;
    await r.tick();
    assert.equal(await r.run('asked'), undefined);
    assert.deepEqual(alone, [], 'past-first must not carry over from the pass before');
    openSecond();
    await second;
  });
}

test('w8603: beside a pass that is not low the first step runs alone as before, said not during a low pass', async () => {
  const g = rig({ free: 200 * GB });
  const hourly = g.r.tick();
  await tickOnce();
  assert.deepEqual(g.passes, [false]);
  g.s.free = 40 * GB;
  await g.r.tick();
  assert.deepEqual(g.alone, [{ trigger: 'low-space', duringLow: false }], 'even before its first step is over, as w6044');
  g.pastFirst();
  g.release();
  await hourly;
});
