import { world, deps, target, plan, rel, ffuItems, unitTarget, sweptHashes, at, busy } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ffuSlotMain, readSlotState, realFfuSlotDeps, takeSlot, releaseSlot } from '../machine/ffuSlots.ts';
import { installLeftoverSettings, type ProcLite } from './installLeftovers.ts';
import { busySlotsOf } from '../machine/ffuBusyRetry.ts';

/**
 * w3764: ffu slots (ffuFirstSweepMode and the sweep of a slot that changed hands). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test('w8522: the sweep part leaves a released slot the first part takes whole to it, and still sweeps a released one it keeps', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8522c-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 2, 2000, 5000); // released and settled: the first part takes it whole at low
  unitTarget(root, 'slot2'); // released, written an hour ago: kept whole on a pass that is not low, its stale units swept
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [] }));
  const first = await plan(root, { low: true, critical: true, scope: 'ffu-slots' });
  assert.ok(ffuItems(root, first).includes('ffu-sandboxes/slot1/target'));
  const sweep = await plan(root, { low: true, critical: true, scope: 'ffu-slots-sweep', settings: { ffuFirstSweepMode: 'on' } });
  assert.ok(!ffuItems(root, sweep).includes('ffu-sandboxes/slot1/target'), 'the released-whole verdict is the first part\'s only');
  const hourly = await plan(root, { scope: 'ffu-slots-sweep', settings: { ffuFirstSweepMode: 'on' } });
  const it = hourly.items.find((i) => rel(root, i.path) === 'ffu-sandboxes/slot2/target');
  assert.deepEqual(sweptHashes(it), ['2222222222222222', '4444444444444444'], JSON.stringify(hourly.items.map((i) => i.why)));
});

test('w8522: with ffuFirstSweepMode on, a held slot a cargo build runs in is kept and named in held for the busy re-check', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8522b-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const tg = unitTarget(root, 'slot1');
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0004' }] }));
  const inUse = [path.join(root, 'tmp', 'ffa-live0004')];
  const checkout = path.join(root, 'ffu-sandboxes', 'slot1', 'ffu');
  const procs: ProcLite[] = [
    { pid: 10, ppid: 1, cmd: `bash -c "cd ${checkout} && cargo build"` },
    { pid: 11, ppid: 10, cmd: 'cargo build' },
    { pid: 12, ppid: 11, cmd: `${tg}/debug/deps/golden-5555555555555555 --nocapture` },
  ];
  for (const low of [false, true]) {
    const p = await plan(root, { inUse, procs, low, scope: 'ffu-slots-sweep', settings: { ffuFirstSweepMode: 'on', ffuSlotTargetCapGB: 1000 / 1024 ** 3 } });
    assert.deepEqual(ffuItems(root, p), [], `low ${low}: nothing goes while a build runs in it`);
    const held = (p as { held?: { path: string; bytes: number; why: string }[] }).held ?? [];
    assert.ok(held.some((h) => rel(root, h.path) === 'ffu-sandboxes/slot1/target'), JSON.stringify(held));
    assert.deepEqual(busySlotsOf(held, root), ['slot1'], JSON.stringify(held));
  }
});

test('w8522: ffuFirstSweepMode parses on, warn and off, falls back to on (w9594), and the daemon says it at start', async () => {
  const { runnerFirstSettings, ffuFirstSweepModeLine } = await import('./installLeftovers.ts');
  assert.equal(installLeftoverSettings({}).ffuFirstSweepMode, 'on');
  for (const m of ['on', 'warn', 'off'] as const) assert.equal(runnerFirstSettings({ ffuFirstSweepMode: m }).ffuFirstSweepMode, m);
  assert.equal(runnerFirstSettings({ ffuFirstSweepMode: 'yes' }).ffuFirstSweepMode, 'on');
  assert.equal(runnerFirstSettings({ runnerFirstMode: 'off' }).runnerFirstMode, 'off', 'the runner switch still reads beside it');
  assert.match(ffuFirstSweepModeLine({}), /first step's second part: on \(the default\) \(w8522\)$/);
  assert.match(ffuFirstSweepModeLine({ ffuFirstSweepMode: 'warn' }), /: warn \(daemon.json ffuFirstSweepMode\)/);
  assert.match(ffuFirstSweepModeLine({ ffuFirstSweepMode: 1 }), /: on \(daemon.json ffuFirstSweepMode 1 is not/);
});

test('w8544: take sweeps a slot that changed hands, once, and never one this session already held', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote }); // the shared clone on the local remote, as ffuSlotMain takes the default one
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const swept: string[] = [];
  const b = { ...deps(root, 'bbbb2222', { live: ['bbbb2222'] }), takeSweep: (id: string) => (swept.push(id), `swept ${id}`) };
  assert.equal(ffuSlotMain(['take'], b), 0);
  assert.deepEqual(swept, ['slot1'], 'a slot taken from someone else is swept');
  assert.ok(b.said.some((s) => s === 'swept slot1\n'), b.said.join(''));
  assert.match(b.out.join(''), /^export FFU_SLOT='slot1'$/m, 'the take still prints its environment');
  assert.doesNotMatch(b.out.join(''), /swept/, 'what the sweep said never reaches the lines eval runs');
  assert.equal(ffuSlotMain(['take'], b), 0);
  assert.deepEqual(swept, ['slot1'], 'a take of a slot this session holds sweeps nothing');
  assert.deepEqual(releaseSlot(b), ['slot1']);
  assert.equal(ffuSlotMain(['take'], b), 0);
  assert.deepEqual(swept, ['slot1'], 'released and taken again by the same session: it did not change hands');
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.lastHolder, 'bbbb2222');
  assert.equal(realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: 'x' }).takeSweep, undefined, 'no mode set: a hand-run take sweeps nothing');
  assert.equal(realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: 'x', FF_FFU_TAKE_SWEEP: 'off' }).takeSweep, undefined);
  assert.equal(typeof realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: 'x', FF_FFU_TAKE_SWEEP: 'warn' }).takeSweep, 'function');
});
