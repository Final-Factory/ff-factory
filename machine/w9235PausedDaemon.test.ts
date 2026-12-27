import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DAEMON_TIMER_POLICIES, pauseGated, shouldRunTimer, type PauseTimerState } from './pauseTimers.ts';
import { DEAD_SIZE_BUDGET_MS, SlotCaches, TREE_BYTES_MAX_ENTRIES, treeBytes } from './slotCaches.ts';
import { CleanupRunner, LOW_PASS_MINUTES, staleUnityLibraries } from '../server/cleanup.ts';
import { CliScrubber } from '../server/cliScrub.ts';
import { addSecretValues } from '../server/secrets.ts';

test('pauseTimers: policy matrix across unpaused, paused-draining, paused-quiet, and unpause resume', () => {
  const unpaused: PauseTimerState = { paused: false, quiet: false };
  const draining: PauseTimerState = { paused: true, quiet: false };
  const quiet: PauseTimerState = { paused: true, quiet: true };

  assert.equal(shouldRunTimer('keep', unpaused), true);
  assert.equal(shouldRunTimer('keep', draining), true);
  assert.equal(shouldRunTimer('keep', quiet), true);

  assert.equal(shouldRunTimer('skip-when-paused', unpaused), true);
  assert.equal(shouldRunTimer('skip-when-paused', draining), false);
  assert.equal(shouldRunTimer('skip-when-paused', quiet), false);

  assert.equal(shouldRunTimer('skip-when-paused-quiet', unpaused), true);
  assert.equal(shouldRunTimer('skip-when-paused-quiet', draining), true);
  assert.equal(shouldRunTimer('skip-when-paused-quiet', quiet), false);

  // Verify pauseGated skips while paused and resumes cleanly on unpause
  let state: PauseTimerState = unpaused;
  let ranPaused = 0;
  let ranQuiet = 0;
  let ranKeep = 0;
  const gPaused = pauseGated('skip-when-paused', () => state, () => ranPaused++);
  const gQuiet = pauseGated('skip-when-paused-quiet', () => state, () => ranQuiet++);
  const gKeep = pauseGated('keep', () => state, () => ranKeep++);

  gPaused(); gQuiet(); gKeep();
  assert.deepEqual([ranPaused, ranQuiet, ranKeep], [1, 1, 1]);

  state = draining;
  gPaused(); gQuiet(); gKeep();
  assert.deepEqual([ranPaused, ranQuiet, ranKeep], [1, 2, 2]);

  state = quiet;
  gPaused(); gQuiet(); gKeep();
  assert.deepEqual([ranPaused, ranQuiet, ranKeep], [1, 2, 3]);

  // Unpause: everything resumes on the next tick
  state = unpaused;
  gPaused(); gQuiet(); gKeep();
  assert.deepEqual([ranPaused, ranQuiet, ranKeep], [2, 3, 4]);
});

test('pauseTimers: every recurring timer in machine/daemon.ts is classified in DAEMON_TIMER_POLICIES', () => {
  const src = fs.readFileSync(path.join(import.meta.dirname, 'daemon.ts'), 'utf8');
  const rawLoopTimers = [...src.matchAll(/loopLabel\(\s*['"]timer\s+([^'"]+)['"]/g)].map((m) => m[1]!);
  assert.deepEqual(rawLoopTimers, [], `unclassified loopLabel('timer ...') left in machine/daemon.ts: ${rawLoopTimers.join(', ')}`);

  const registered = [...src.matchAll(/this\.timerFn\(\s*['"]([^'"]+)['"]/g)].map((m) => m[1]!);
  assert.ok(registered.length >= 40, `expected at least 40 recurring timers in machine/daemon.ts, found ${registered.length}`);
  for (const name of registered) {
    assert.ok(name in DAEMON_TIMER_POLICIES, `timer ${name} is missing from DAEMON_TIMER_POLICIES`);
  }
  for (const name of Object.keys(DAEMON_TIMER_POLICIES)) {
    assert.ok(registered.includes(name), `stale entry ${name} in DAEMON_TIMER_POLICIES not found in machine/daemon.ts`);
  }
  // Essential pause/link/tray/update timers must stay 'keep'
  for (const mustKeep of ['heartbeat', 'trayState', 'selfReboot', 'selfUpdate.tick', 'offerSelfUpdate', 'reportStats', 'outsideWatch.tick', 'loadGate.tick', 'cleaner.tick']) {
    assert.equal(DAEMON_TIMER_POLICIES[mustKeep], 'keep', `${mustKeep} must stay 'keep' while paused`);
  }
  for (const quiet of ['sweeper.tick', 'ffuRetry.tick', 'ffuFloorRetry.tick', 'steadySlotTrim.tick', 'pool.tick', 'ciRunnerScale.tick']) {
    assert.equal(DAEMON_TIMER_POLICIES[quiet], 'skip-when-paused-quiet', `${quiet} must skip once paused and quiet`);
  }
  // Every recurring timer goes through timerFn: the callback is one, or a const made by one
  const wrapped = new Set([...src.matchAll(/const (\w+) = this\.timerFn\(/g)].map((m) => m[1]!));
  for (const m of src.matchAll(/this\.timers\.push\(\s*set(?:Interval|Timeout)\(\s*([\w.]+)/g)) {
    assert.ok(m[1] === 'this.timerFn' || wrapped.has(m[1]!), `a timer in machine/daemon.ts runs ${m[1]} without this.timerFn and a pause policy`);
  }
  // Heavy disk/maintenance timers must skip while paused
  for (const mustSkip of ['slotCaches.tick', 'diskUsage.tick', 'reportBenchHours', 'runnerListenerHeal.tick']) {
    assert.equal(DAEMON_TIMER_POLICIES[mustSkip], 'skip-when-paused', `${mustSkip} must skip while paused`);
  }
});

test('CleanupRunner: a low-space pass taking >= LOW_PASS_MINUTES enforces cooldown after completion (no back-to-back storm)', async () => {
  let clock = 1_000_000_000;
  let passCount = 0;
  const runner = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 100 }),
    diskPaths: () => ['/fake'],
    statfs: async () => ({ free: 50 * 1024 ** 3, total: 500 * 1024 ** 3 }),
    pass: async () => {
      passCount++;
      // Simulate a long pass taking 20 minutes (> LOW_PASS_MINUTES = 15)
      clock += 20 * 60_000;
      return { removed: [], failed: [], bytes: 0 };
    },
    consumers: async () => [],
    log: () => undefined,
    done: () => undefined,
    now: () => clock,
  });

  // First pass runs immediately (lastPassAt = 0)
  await runner.tick();
  assert.equal(passCount, 1);

  // 1 minute after the 20-min pass finished: previously this immediately launched a second pass!
  clock += 60_000;
  await runner.tick();
  assert.equal(passCount, 1, 'must not start a back-to-back pass right after a long pass finishes');

  // After full LOW_PASS_MINUTES cooldown since completion, next pass is allowed
  clock += LOW_PASS_MINUTES * 60_000;
  await runner.tick();
  assert.equal(passCount, 2);
});

test('CleanupRunner: a paused machine starts no hourly pass, and still a low-space one', async () => {
  const GB = 1024 ** 3;
  let clock = 1_000_000_000;
  let free = 200 * GB;
  let paused = true;
  const lows: boolean[] = [];
  const runner = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 100 }),
    diskPaths: () => ['/fake'],
    statfs: async () => ({ free, total: 500 * GB }),
    pass: async (low) => {
      lows.push(low);
      return { removed: [], failed: [], bytes: 0 };
    },
    consumers: async () => [],
    paused: () => paused,
    log: () => undefined,
    done: () => undefined,
    now: () => clock,
  });
  const after = async (minutes: number) => {
    clock += minutes * 60_000;
    await runner.tick();
    return lows.length;
  };
  assert.equal(await after(0), 0, 'plenty of space: no pass while paused');
  assert.equal(await after(180), 0, 'however long the pause');
  free = 50 * GB;
  assert.equal(await after(1), 1, 'low space: a pass although paused');
  assert.deepEqual(lows, [true]);
  assert.equal(await after(20), 1, 'space holds: not repeated every 15 minutes');
  free = 48 * GB;
  assert.equal(await after(1), 2, 'space fell further: a pass again');
  assert.equal(await after(61), 3, 'and hourly while it stays low');
  free = 200 * GB;
  assert.equal(await after(120), 3);
  paused = false;
  assert.equal(await after(1), 4, 'the hourly pass comes after the unpause');
});

test('staleUnityLibraries: stops walking when stop() returns true', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w9235-stale-'));
  try {
    for (const name of ['projA', 'projB', 'projC']) {
      const p = path.join(tmp, name);
      fs.mkdirSync(path.join(p, 'ProjectSettings'), { recursive: true });
      fs.mkdirSync(path.join(p, 'Library'), { recursive: true });
      fs.writeFileSync(path.join(p, 'ProjectSettings', 'ProjectVersion.txt'), 'm_EditorVersion: 6000.0.0f1\n');
      const old = new Date(Date.now() - 30 * 86_400_000);
      fs.utimesSync(path.join(p, 'Library'), old, old);
    }
    const stopped = await staleUnityLibraries([tmp], 7, Date.now(), 3, () => true);
    assert.deepEqual(stopped, [], 'must return immediately when stop() is already true');
    const all = await staleUnityLibraries([tmp], 7, Date.now(), 3, () => false);
    assert.equal(all.length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('slotCaches treeBytes and pruneDead: bounded by entry budget and deadSizeBudgetMs', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w9235-tree-'));
  try {
    for (let i = 0; i < 20; i++) fs.writeFileSync(path.join(tmp, `f${i}.bin`), '0123456789');
    assert.equal(await treeBytes(tmp), 200);
    assert.equal(await treeBytes(tmp, { budget: 5 }), 50, 'entry budget caps files walked');
    assert.equal(await treeBytes(tmp, { stop: () => true }), 0, 'stop() halts walk immediately');
    assert.ok(TREE_BYTES_MAX_ENTRIES >= 100_000);
    assert.ok(DEAD_SIZE_BUDGET_MS >= 10_000);

    // pruneDead stops calling sizeOf once deadSizeBudgetMs is reached
    const root = path.join(tmp, 'root');
    const slots = path.join(root, 'cache', 'slots');
    for (const id of ['agent1', 'agent2', 'agent3']) {
      fs.mkdirSync(path.join(slots, id), { recursive: true });
      const old = new Date(Date.now() - 48 * 3600_000);
      fs.utimesSync(path.join(slots, id), old, old);
    }
    let clock = Date.now();
    let sized = 0;
    const sc = new SlotCaches({
      root,
      setting: 'warn',
      sandboxes: () => [
        { id: 'agent1', idle: true },
        { id: 'agent2', idle: true },
        { id: 'agent3', idle: true },
      ],
      copy: async () => undefined,
      removeTree: async () => undefined,
      log: () => undefined,
      now: () => clock,
      deadMode: 'warn',
      deadMs: 1000,
      deadSizeBudgetMs: 100,
      sizeOf: async () => {
        sized++;
        clock += 150; // exceed the 100 ms budget on the first folder
        return 1024;
      },
    });
    await sc.pruneDead([
      { id: 'agent1', idle: true },
      { id: 'agent2', idle: true },
      { id: 'agent3', idle: true },
    ]);
    assert.equal(sized, 1, 'pruneDead must stop sizing remaining dead caches once deadSizeBudgetMs expires');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('CliScrubber: skips periodic sweep while paused and runs pending back-scan on unpause', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w9235-scrub-'));
  try {
    const secret = `w9235_test_secret_${Date.now()}_abcdef`;
    addSecretValues([secret]);
    const file = path.join(tmp, 'transcript.jsonl');
    fs.writeFileSync(file, `{"text":"${secret}"}\n`);

    let isPaused = true;
    const scrubber = new CliScrubber({
      root: tmp,
      log: () => undefined,
      sweepMs: 60_000,
      paused: () => isPaused,
    });
    scrubber.start();
    try {
      await scrubber.sweep();
      // While paused, file was NOT touched or read
      assert.ok(fs.readFileSync(file, 'utf8').includes(secret), 'must not scrub while paused');

      // Once unpaused, sweep runs the pending back-scan and masks the secret
      isPaused = false;
      await scrubber.sweep();
      assert.ok(!fs.readFileSync(file, 'utf8').includes(secret), 'must scrub once unpaused');
    } finally {
      scrubber.stop();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
