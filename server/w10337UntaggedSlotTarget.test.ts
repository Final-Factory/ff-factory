import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTALL_LEFTOVER_DEFAULTS, ffuUntaggedTargetModeLine, isSlotCargoTarget, runnerFirstSettings } from './installLeftovers.ts';
import { ffuItems, plan, rel, target } from './ffuSlotsTestKit.ts';

const procs = [{ pid: 1, ppid: 0, cmd: '/sbin/init' }];

/** m3, 2026-12-25: slot1's target/ made as the parent of compat-base, so cargo never tagged it; released, idle for 2 h. */
function slot1(t: { after(f: () => void): void }, state: Record<string, unknown> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337tag-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const p = target(root, 'slot1', 2);
  fs.rmSync(path.join(p, 'CACHEDIR.TAG'));
  fs.writeFileSync(path.join(p, 'debug', '.cargo-lock'), '');
  const old = new Date(fs.statSync(path.join(root, 'ffu-sandboxes', 'slot1', 'ffu')).mtimeMs);
  for (const f of [path.join(p, 'debug', '.cargo-lock'), path.join(p, 'debug'), p]) fs.utimesSync(f, old, old);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', usedAt: old.toISOString(), ...state }] }));
  return { root, p };
}
const FLOOR = { low: true, critical: true, scope: 'ffu-slots' as const, floor: true, procs };

test('w10337: a released slot target cargo never tagged goes in the floor step and in a low pass', async (t) => {
  const { root } = slot1(t);
  const settings = { ffuUntaggedTargetMode: 'on' };
  assert.deepEqual(ffuItems(root, await plan(root, { ...FLOOR, settings })), ['ffu-sandboxes/slot1/target']);
  assert.deepEqual(ffuItems(root, await plan(root, { low: true, critical: true, procs, settings })), ['ffu-sandboxes/slot1/target']);
});

test('w10337: warn lists it, off keeps it, and both say so; nothing goes', async (t) => {
  const { root } = slot1(t);
  for (const o of [FLOOR, { low: true, critical: true, procs }]) {
    const warn = await plan(root, { ...o, settings: { ffuUntaggedTargetMode: 'warn' } });
    assert.deepEqual(warn.items, []);
    assert.match(warn.listed!.map((l) => `${rel(root, l.path)} ${l.why}`).join('\n'), /^ffu-sandboxes\/slot1\/target warn-only \(ffuUntaggedTargetMode warn, w10337\).*would take ffu slot1's cargo target/m);
    const off = await plan(root, { ...o, settings: { ffuUntaggedTargetMode: 'off' } });
    assert.deepEqual(off.items, []);
    assert.match(off.held!.map((h) => h.why).join('\n'), /no CACHEDIR\.TAG written by cargo \(ffuUntaggedTargetMode off/);
  }
  assert.match((await plan(root, { ...FLOOR, settings: {} })).held!.map((h) => h.why).join('\n'), /warn-only/, 'the floor step logs only what was kept');
});

test('w10337: an untagged target keeps every guard of a tagged one', async (t) => {
  const settings = { ffuUntaggedTargetMode: 'on' };
  const held = slot1(t, { holder: 'cbb75b1e' });
  const inUse = [path.join(held.root, 'tmp', 'ffa-cbb75b1e')];
  assert.deepEqual((await plan(held.root, { ...FLOOR, settings, inUse })).items, [], 'a held slot');
  const { root, p } = slot1(t);
  const run = [...procs, { pid: 42, ppid: 1, cmd: path.join(p, 'debug', 'ffu') }];
  assert.deepEqual((await plan(root, { ...FLOOR, settings, procs: run })).items, [], 'a program runs from it');
});

test('w10337: what counts as a slot target, and a folder without any sign of cargo stays and is named', async (t) => {
  const { root, p } = slot1(t);
  assert.ok(isSlotCargoTarget(p));
  fs.rmSync(path.join(p, 'debug', '.cargo-lock'));
  assert.equal(isSlotCargoTarget(p), false);
  const r = await plan(root, { ...FLOOR, settings: { ffuUntaggedTargetMode: 'on' } });
  assert.deepEqual(r.items, []);
  assert.match(r.held![0]!.why, /nothing else cargo leaves at its top/);
  fs.mkdirSync(path.join(p, 'compat-base'));
  fs.writeFileSync(path.join(p, 'compat-base', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n');
  assert.ok(isSlotCargoTarget(p), 'only the script\'s own build is in it');
  assert.equal(isSlotCargoTarget(path.join(root, 'none')), false);
});

test('w10337: the switch', () => {
  const mode = (cfg: object) => runnerFirstSettings(cfg).ffuUntaggedTargetMode;
  assert.deepEqual([mode({}), mode({ ffuUntaggedTargetMode: 'on' }), mode({ ffuUntaggedTargetMode: 'off' }), mode({ ffuUntaggedTargetMode: 'On' })], ['warn', 'on', 'off', 'warn']);
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.ffuUntaggedTargetMode, 'warn');
  assert.match(ffuUntaggedTargetModeLine({}), /: warn \(the default\)/);
});
