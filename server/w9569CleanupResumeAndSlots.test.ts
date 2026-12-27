import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CleanupRunner, passMarkerFile, RESUME_MAX_AGE_MS, type CleanupRun, type PassOptions } from './cleanup.ts';
import { cleanupPass, staleOutputSettings } from './staleOutput.ts';
import { planOwnLeftovers, planPlayerSlots, ownRecheck } from './ownLeftovers.ts';
import { installLeftoverSettings, planInstallLeftovers } from './installLeftovers.ts';

const GB = 1024 ** 3;
const HOUR = 3_600_000;

function tmpDir(prefix: string, t: test.TestContext): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('w9569: CleanupRunner resumes a recent cut-off pass after restart, preserving stale/low flags and skipping done steps', async (t) => {
  const dir = tmpDir('ffw-resume-', t);
  let now = Date.parse('2026-12-17T10:00:00Z');
  const marker = passMarkerFile(dir);
  const cutTexts: string[] = [];

  const deps = {
    settings: () => ({ everyMinutes: 60, softFreeGB: 30, staleOutput: staleOutputSettings({ mode: 'on', everyHours: 24 }) }),
    diskPaths: () => ['V:/'],
    statfs: async () => ({ free: 200 * GB, total: 320 * GB }),
    consumers: async () => [],
    log: () => undefined,
    done: () => undefined,
    now: () => now,
    marker,
    cutOff: (text: string) => void cutTexts.push(text),
  };

  // First daemon: starts an asked (low + stale) pass, finishes regular + remove, then hangs in stale (cut off by restart).
  const firstAsked = new CleanupRunner({
    ...deps,
    pass: (_low, opts) => {
      opts.step?.('regular', {}, { removed: 0, bytes: 0 });
      now += 2 * 60_000;
      opts.step?.('remove', { regular: 2 * 60_000 }, { removed: 0, bytes: 0 });
      now += 1 * 60_000;
      opts.step?.('stale', { regular: 2 * 60_000, remove: 60_000 }, { removed: 3, bytes: 2 * GB });
      return new Promise<CleanupRun>(() => undefined);
    },
  });
  void firstAsked.run('asked');
  await new Promise((r) => setTimeout(r, 20));
  const saved = marker.load();
  assert.equal(saved?.step, 'stale');
  assert.equal(saved?.stale, true);
  assert.equal(saved?.low, true);

  // Daemon restarts 10 min later: next hourly tick resumes with stale=true, low=true, and resume.done from before restart.
  now += 10 * 60_000;
  let seenLow: boolean | undefined;
  let seenOpts: PassOptions | undefined;
  const second = new CleanupRunner({
    ...deps,
    pass: async (low, opts) => {
      seenLow = low;
      seenOpts = opts;
      return { removed: [], failed: [], bytes: 0 };
    },
  });
  assert.ok(cutTexts.length >= 1, 'cut-off pass was reported');
  assert.equal(marker.load(), undefined, 'old marker cleared at startup');
  await second.tick();
  assert.equal(seenLow, true, 'resumed pass kept low=true');
  assert.equal(seenOpts?.stale, true, 'resumed pass kept stale=true');
  assert.deepEqual(seenOpts?.resume?.done, { regular: 2 * 60_000, remove: 60_000 });
  assert.deepEqual(seenOpts?.resume?.soFar, { removed: 3, bytes: 2 * GB });
});

test('w11194: a chain of cut-off passes still does the daemon\'s own steps again, and keeps what the later ones had done', async (t) => {
  const dir = tmpDir('ffw-resume-own-', t);
  let now = Date.parse('2026-12-17T10:00:00Z');
  const own: number[] = [];
  const seen: (Record<string, number> | undefined)[] = [];
  // Each daemon does the own steps when they are due, then sits in one long step until an update ends it.
  const life = async (minutes: number) => {
    const r = new CleanupRunner({
      settings: () => ({ everyMinutes: 60, softFreeGB: 30, staleOutput: staleOutputSettings({ mode: 'on', everyHours: 24 }) }),
      diskPaths: () => ['V:/'],
      statfs: async () => ({ free: 200 * GB, total: 320 * GB }),
      consumers: async () => [],
      log: () => undefined,
      done: () => undefined,
      now: () => now,
      marker: passMarkerFile(dir),
      pass: (_low, opts) => {
        seen.push(opts.resume?.done);
        const done = opts.resume?.done ?? {};
        if (!Object.keys(done).length || opts.resume?.own) {
          opts.ownBegun?.();
          opts.step?.('stray temp', done);
          own.push(now);
        }
        opts.step?.('stale', { regular: 60_000 });
        return new Promise<CleanupRun>(() => undefined);
      },
    });
    void r.run('hourly');
    await new Promise((x) => setTimeout(x, 20));
    now += minutes * 60_000;
  };
  const t0 = now;
  for (const m of [20, 20, 20, 20, 20]) await life(m);
  assert.deepEqual(own.map((x) => (x - t0) / 60_000), [0, 40, 80]);
  assert.deepEqual(seen, [undefined, ...Array(4).fill({ regular: 60_000 })]);
});

test('w9569: CleanupRunner ignores a cut-off marker older than RESUME_MAX_AGE_MS', async (t) => {
  const dir = tmpDir('ffw-resume-old-', t);
  let now = Date.parse('2026-12-17T10:00:00Z');
  const marker = passMarkerFile(dir);
  marker.save({ startedAt: now - RESUME_MAX_AGE_MS - 60_000, trigger: 'hourly', step: 'cap', stepAt: now - RESUME_MAX_AGE_MS, done: { regular: 1000, remove: 500 }, stale: true });

  let seenOpts: PassOptions | undefined;
  const runner = new CleanupRunner({
    settings: () => ({ everyMinutes: 60, softFreeGB: 30 }),
    diskPaths: () => ['V:/'],
    statfs: async () => ({ free: 200 * GB, total: 320 * GB }),
    pass: async (_low, opts) => ((seenOpts = opts), { removed: [], failed: [], bytes: 0 }),
    consumers: async () => [],
    log: () => undefined,
    done: () => undefined,
    now: () => now,
    marker,
  });
  await runner.tick();
  assert.equal(seenOpts?.resume, undefined, 'expired marker is not resumed');
});

test('w9569: cleanupPass skips already-completed steps on resume and runs the cut-off step + remaining steps', async (t) => {
  const root = tmpDir('ffw-pass-resume-', t);
  const capTarget = path.join(root, 'stale-item');
  fs.mkdirSync(capTarget, { recursive: true });
  fs.writeFileSync(path.join(capTarget, 'a.bin'), Buffer.alloc(1024));

  const ran: string[] = [];
  const stepEvents: { name: string; removed: number }[] = [];
  const r = await cleanupPass({
    opts: {
      stale: false,
      dryRun: false,
      resume: { done: { 'ffu first': 50, 'ffu firstSweep': 60, own: 10, deadSlotCaches: 5, regular: 2000, remove: 1000 }, soFar: { removed: 4, bytes: 4096 } },
      step: (name, _done, soFar) => void stepEvents.push({ name, removed: soFar?.removed ?? 0 }),
    },
    guard: { keep: [], inUse: [], home: path.join(root, 'nobody') },
    mode: 'on',
    first: { plan: async () => (ran.push('first'), { items: [], listed: [] }) },
    firstSweep: { plan: async () => (ran.push('firstSweep'), { items: [], listed: [] }) },
    own: { plan: async () => (ran.push('own'), { items: [], listed: [] }), run: async () => ({ removed: [], failed: [], bytes: 0 }) },
    deadSlotCaches: async () => (ran.push('deadSlotCaches'), undefined),
    regular: async () => (ran.push('regular'), []),
    stale: async () => (ran.push('stale'), { items: [], listed: [] }),
    cap: async () => (ran.push('cap'), { items: [{ path: capTarget, rule: 'cargo-target-cap', why: 'test' }], listed: [] }),
    root,
  });

  assert.deepEqual(ran, ['cap'], 'only the cut-off cap step ran; earlier completed steps were skipped');
  assert.equal(fs.existsSync(capTarget), false, 'cap item was removed');
  assert.equal(r.removed.length, 1);
  assert.equal(stepEvents.find((e) => e.name === 'cap')?.removed, 4, 'prior removed count carried forward in step marker');
  assert.equal(stepEvents.find((e) => e.name === 'listed')?.removed, 5, 'cumulative removed count includes newly removed item');
});

test('w9569: planPlayerSlots empties idle slots after 15 min on low pass, respects filling/procs, and uses 24 h on hourly pass', async (t) => {
  const root = tmpDir('ffw-slots-', t);
  const players = path.join(root, 'players');
  const now = Date.parse('2026-12-17T12:00:00Z');

  const makeSlot = (name: string, ageMin: number, extra?: { filling?: boolean }) => {
    const slot = path.join(players, name);
    fs.mkdirSync(path.join(slot, 'player'), { recursive: true });
    fs.mkdirSync(path.join(slot, 'leases'), { recursive: true });
    fs.writeFileSync(path.join(slot, 'player', 'game.bin'), Buffer.alloc(1024));
    if (extra?.filling) {
      fs.writeFileSync(path.join(slot, 'slot.json'), JSON.stringify({ state: 'filling', filled: (now - 5 * 60_000) / 1000 }));
    }
    const ts = new Date(now - ageMin * 60_000);
    for (const p of [path.join(slot, 'player', 'game.bin'), path.join(slot, 'player'), path.join(slot, 'leases'), slot]) {
      fs.utimesSync(p, ts, ts);
    }
    return slot;
  };

  const idle30m = makeSlot('slot1-0', 30);
  const fresh5m = makeSlot('slot1-1', 5);
  const fillingSlot = makeSlot('slot2-0', 45, { filling: true });
  const runningSlot = makeSlot('slot4-0', 45);
  const old25h = makeSlot('slot4-1', 25 * 60);

  const guard = { keep: [], inUse: [], home: path.join(root, 'nobody') };
  const procs = [`"${path.join(runningSlot, 'player', 'FinalFactory.exe')}" -batchmode`];

  // Hourly (low=false): only the 25h untouched slot goes.
  const hourly = await planPlayerSlots({ roots: [players], guard, host: 'lothdesktop', alive: () => false, now, low: false, procs });
  assert.deepEqual(hourly.items.map((i) => i.path), [old25h]);

  // Low pass (low=true with procs): both 30m idle and 25h old go; fresh 5m, filling, and running slots stay!
  const lowPlan = await planPlayerSlots({ roots: [players], guard, host: 'lothdesktop', alive: () => false, now, low: true, procs });
  assert.deepEqual(lowPlan.items.map((i) => i.path).sort(), [idle30m, old25h].sort());

  // ownRecheck with low=true approves idle30m when no process runs, refuses runningSlot.
  const recheck = ownRecheck({ guard, busy: [], host: 'lothdesktop', alive: () => false, low: true, procs: async () => procs, clock: () => now });
  assert.equal(await recheck({ path: idle30m, rule: 'player-slot', why: 'idle' }), undefined);
  assert.ok(await recheck({ path: runningSlot, rule: 'player-slot', why: 'idle' }));

  // planOwnLeftovers with slotsOnly=true returns player slots without needing clones/editors.
  const slotsOnly = await planOwnLeftovers({
    platform: process.platform,
    home: path.join(root, 'nobody'),
    homeOffLimits: true,
    guard,
    slotRoots: [players],
    host: 'lothdesktop',
    alive: () => false,
    clones: [],
    sandboxes: [],
    busy: [],
    relax: [],
    editorDirs: [],
    procs,
    now,
    low: false,
    slotsOnly: true,
  });
  assert.deepEqual(slotsOnly.items.map((i) => i.path), [old25h]);
});

test('w9569: cargo-cap removes closed/orphan ffa-* folders first, finds cargo targets via cargoTargetsIn, and honors skipFfuSlots', async (t) => {
  const root = tmpDir('ffw-cap-', t);
  const tmp = path.join(root, 'tmp');
  const now = Date.parse('2026-12-17T12:00:00Z');
  const old = new Date(now - 2 * HOUR);

  // Orphan/closed session folder with a file
  const orphan = path.join(tmp, 'ffa-deadbeef');
  const cache = path.join(orphan, 'node-compile-cache');
  fs.mkdirSync(cache, { recursive: true });
  fs.writeFileSync(path.join(cache, 'a'), 'orphan');
  for (const p of [path.join(cache, 'a'), cache, orphan]) fs.utimesSync(p, old, old);

  // Live session with a cargo target (tagged with CACHEDIR.TAG)
  const liveSess = path.join(tmp, 'ffa-live1234');
  const target = path.join(liveSess, 'ffu-target');
  fs.mkdirSync(path.join(target, 'debug'), { recursive: true });
  fs.writeFileSync(path.join(target, 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n');
  fs.writeFileSync(path.join(target, 'debug', 'big.bin'), Buffer.alloc(4096));
  fs.utimesSync(path.join(target, 'CACHEDIR.TAG'), old, old);
  fs.utimesSync(path.join(target, 'debug', 'big.bin'), old, old);
  fs.utimesSync(path.join(target, 'debug'), old, old);
  fs.utimesSync(target, old, old);

  const guard = { keep: [], inUse: [liveSess], home: path.join(root, 'nobody') };
  const plan = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [tmp],
    guard,
    procs: [{ pid: 1, ppid: 0, cmd: 'node' }],
    self: [1, 0],
    scope: 'cargo-cap',
    skipFfuSlots: true,
    closed: [orphan],
    now,
    settings: installLeftoverSettings({ cargoTargetCapGB: 1 / GB }), // tiny cap so target triggers cargo-target-cap
  });

  const paths = plan.items.map((i) => i.path);
  assert.ok(paths.includes(orphan), `expected orphan/closed session ${orphan} to be planned: ${paths.join(', ')}`);
  assert.ok(paths.includes(target), `expected cargo target ${target} to be planned via cargoTargetsIn: ${paths.join(', ')}`);
});
