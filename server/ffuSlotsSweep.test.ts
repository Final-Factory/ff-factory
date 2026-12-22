import { NOW, deps, target, plan, rel, ffuItems, at, busy } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { takeSlot } from '../machine/ffuSlots.ts';
import { type ProcLite } from './installLeftovers.ts';
import { busySlotsOf } from '../machine/ffuBusyRetry.ts';

/**
 * w3764: ffu slots (the daemon passes that trim or take whole slot targets (ffu-slots scope, busy checks, low/critical modes)). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

// w6044 stage 2: the first step removes at once, so the re-check right before the rename sees a slot taken since the plan, or a
// build or a program started in it, and keeps the target.
test('w6044: ffuSlotBusyNow keeps a target whose slot was taken, or that a build or a program started in, since the plan', async (t) => {
  const { ffuSlotBusyNow } = await import('./installLeftovers.ts');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w6044b-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const t1 = target(root, 'slot1', 2);
  const state = path.join(root, 'ffu-sandboxes', 'slots.json');
  fs.writeFileSync(state, JSON.stringify({ slots: [{ id: 'slot1' }] }));
  const it = { path: t1, rule: 'ffu-slot-target', why: 'test', ffuSlot: { id: 'slot1', mark: '@@' } };
  let procs: ProcLite[] | undefined = [];
  const guard = { keep: [], inUse: [] as string[], home: path.join(root, 'home') };
  const check = ffuSlotBusyNow(root, async () => procs, () => guard, () => NOW, async () => []);
  assert.equal(await check(it), undefined, 'unchanged: it goes');
  assert.equal(await check({ path: t1, rule: 'ffu-runner-work', why: 'x' }), undefined, 'another item passes');
  procs = [{ pid: 7, ppid: 1, cmd: `${t1}/debug/deps/golden-1 --test-threads 4` } as ProcLite];
  assert.match((await check(it)) ?? '', /since the plan: a running process names it/);
  procs = [{ pid: 8, ppid: 1, cmd: `cargo build --manifest-path ${path.join(root, 'ffu-sandboxes', 'slot1', 'ffu', 'Cargo.toml')}` } as ProcLite];
  assert.match((await check(it)) ?? '', /since the plan: a running process names it/, 'a cargo build in the checkout names the slot (w6240)');
  procs = undefined;
  assert.match((await check(it)) ?? '', /process list could not be read/);
  procs = [];
  fs.writeFileSync(state, JSON.stringify({ slots: [{ id: 'slot1', holder: 'new00001', takenAt: '2026-11-26T12:00:00Z' }] }));
  assert.match((await check(it)) ?? '', /ffu slot1 was taken since the plan/);
  // The same session takes its slot back: takeSlot keeps takenAt then, but usedAt moves.
  const down = { slots: [{ id: 'slot1', holder: 'down0001', takenAt: '2026-11-20T00:00:00Z', usedAt: '2026-11-20T00:00:00Z' }] };
  fs.writeFileSync(state, JSON.stringify(down));
  const held = { ...it, ffuSlot: { id: 'slot1', mark: 'down0001@2026-11-20T00:00:00Z@2026-11-20T00:00:00Z' } };
  assert.equal(await check(held), undefined, 'its holder still down: it goes');
  fs.writeFileSync(state, JSON.stringify({ slots: [{ ...down.slots[0], usedAt: '2026-11-26T12:00:00Z' }] }));
  assert.match((await check(held)) ?? '', /ffu slot1 was taken since the plan/, 'a same-session re-take');
  // The holder runs again with no take yet: a fresh guard says it.
  fs.writeFileSync(state, JSON.stringify(down));
  guard.inUse.push(path.join(root, 'tmp', 'ffa-down0001'));
  assert.match((await check(held)) ?? '', /holder down0001 runs or can resume again/);
  assert.match((await ffuSlotBusyNow(root, async () => [], () => { throw new Error('x'); })(held)) ?? '', /sessions could not be read again/);
  assert.match((await ffuSlotBusyNow(undefined, async () => [])(it)) ?? '', /no install root/);
});

test('w6290: a slot a pass kept over the cap for a running build is judged again alone; busy it is kept, idle it gets what the pass would plan', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w6290-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // Both over a 3000-byte cap; a rustc writes into slot1 (LothDesktop slot2, 2026-11-27 03:16: 16.1 GB kept for an ffu_sim rustc).
  const capGB = 3000 / 1024 ** 3;
  const t1 = target(root, 'slot1', 1, 2000, 2000);
  target(root, 'slot2', 1, 2000, 2000);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0290' }] }));
  const inUse = [path.join(root, 'tmp', 'ffa-live0290')];
  const procs: ProcLite[] = [{ pid: 42, ppid: 1, cmd: `rustc --out-dir ${t1}/debug/deps` } as ProcLite];
  const settings = { ffuSlotTargetCapGB: capGB };
  const pass = await plan(root, { procs, inUse, settings, scope: 'cargo-cap' });
  assert.ok(!ffuItems(root, pass).some((p) => p.startsWith('ffu-sandboxes/slot1/')), 'the pass keeps the busy slot whole');
  assert.deepEqual(busySlotsOf(pass.held, root), ['slot1'], JSON.stringify(pass.held));

  // Still building: the re-check keeps it again and names it busy; slot2 is not read at all.
  const still = await plan(root, { procs, inUse, settings, scope: 'ffu-busy-retry', slots: ['slot1'] });
  assert.deepEqual(ffuItems(root, still), []);
  assert.deepEqual(busySlotsOf(still.held, root), ['slot1']);

  // The build ended: the re-check plans for slot1 exactly what an idle pass plans there, and nothing elsewhere.
  const idle = await plan(root, { procs: [], inUse, settings, scope: 'ffu-busy-retry', slots: ['slot1'] });
  const idlePass = await plan(root, { procs: [], inUse, settings, scope: 'cargo-cap' });
  assert.deepEqual(ffuItems(root, idle), ffuItems(root, idlePass).filter((p) => p.startsWith('ffu-sandboxes/slot1/')));
  assert.deepEqual(ffuItems(root, idle), ['ffu-sandboxes/slot1/target/debug/incremental']);
  assert.deepEqual(busySlotsOf(idle.held, root), []);
});

test('w8942: over the cap after its trims, the machine\'s newest slot target is kept (one warm target), an older one goes whole', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8942b-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // cap 3000 bytes: 5000 bytes of deps stay over it after the incremental cache goes.
  const settings = { ffuSlotTargetCapGB: 3000 / 1024 ** 3 };
  target(root, 'slot1', 3, 2000, 5000);
  target(root, 'slot2', 1, 2000, 5000); // the newest
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [] }));
  for (const low of [false, true]) {
    const p = await plan(root, { low, settings });
    const m = `low ${low}: ${JSON.stringify(p.items.map((i) => i.why))}`;
    assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot2/target/debug/incremental'], m);
    assert.match(p.items.find((i) => rel(root, i.path) === 'ffu-sandboxes/slot1/target')!.why, /another slot's target \(slot2\) is the machine's warm one \(w8942\)/);
    const kept = (p as { held?: { path: string; why: string }[] }).held?.find((h) => rel(root, h.path) === 'ffu-sandboxes/slot2/target');
    assert.match(kept?.why ?? '', /kept as the machine's one warm ffu target \(w8942\)/, m);
  }
  // ffuSlotLowMode 'whole', or a critical pass: both go whole.
  for (const o of [{ settings: { ...settings, ffuSlotLowMode: 'whole' } }, { settings, low: true, critical: true }]) {
    assert.deepEqual(ffuItems(root, await plan(root, o)), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot2/target']);
  }
});

test('w8942: ffuSlotLowMode reads trim or whole from daemon.json, the default trim, and says so at start', async () => {
  const { runnerFirstSettings, ffuSlotLowModeLine } = await import('./installLeftovers.ts');
  assert.equal(runnerFirstSettings({}).ffuSlotLowMode, 'trim');
  assert.equal(runnerFirstSettings({ ffuSlotLowMode: 'whole' }).ffuSlotLowMode, 'whole');
  assert.equal(runnerFirstSettings({ ffuSlotLowMode: 'nope' }).ffuSlotLowMode, 'trim');
  assert.match(ffuSlotLowModeLine({}), /trim \(the default\) \(w8942\)/);
  assert.match(ffuSlotLowModeLine({ ffuSlotLowMode: 'whole' }), /taken whole: whole \(daemon.json ffuSlotLowMode\)/);
});
