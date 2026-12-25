import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTALL_LEFTOVER_DEFAULTS, ffuUntaggedTargetModeLine, isSlotCargoTarget, runnerFirstSettings } from './installLeftovers.ts';
import { describeShortfall } from './cleanup.ts';
import { NOW, TAG, ffuItems, plan, rel, target, unitTargetWithIncremental } from './ffuSlotsTestKit.ts';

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
  assert.equal((await plan(held.root, { ...FLOOR, settings })).items.length, 1, 'its holder is gone');
  const { root, p } = slot1(t);
  const run = [...procs, { pid: 42, ppid: 1, cmd: path.join(p, 'debug', 'ffu') }];
  assert.deepEqual((await plan(root, { ...FLOOR, settings, procs: run })).items, [], 'a program runs from it');
  assert.equal((await plan(root, { ...FLOOR, settings })).items.length, 1, 'the program ended');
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

test('w10337: warn removes no stale units, incremental cache or nested target of it, and names what `on` takes', async (t) => {
  const inUse = ['ffa-cbb75b1e'];
  const taken = new Set<string>();
  for (const stale of [true, false]) {
    const { root, p } = slot1(t, { holder: 'cbb75b1e' });
    if (stale) unitTargetWithIncremental(root, 'slot1', 5000);
    const inc = path.join(p, 'debug', 'incremental', 'ffu_sim-3333333333333333');
    const nested = path.join(p, 'compat-base');
    fs.mkdirSync(inc, { recursive: true });
    fs.mkdirSync(path.join(nested, 'release'), { recursive: true });
    fs.writeFileSync(path.join(inc, 'dep-graph.bin'), Buffer.alloc(5000));
    fs.writeFileSync(path.join(nested, 'CACHEDIR.TAG'), TAG);
    fs.rmSync(path.join(p, 'CACHEDIR.TAG'), { force: true });
    const old = (NOW - 2 * 3600_000) / 1000;
    for (const f of [path.join(inc, 'dep-graph.bin'), inc, path.dirname(inc), path.join(nested, 'CACHEDIR.TAG'), path.join(nested, 'release'), nested, path.join(p, 'debug'), p]) fs.utimesSync(f, old, old);
    const test_bin = { pid: 77, ppid: 1, name: 'ffu_sim-1', cmd: path.join(p, 'debug', 'deps', 'ffu_sim-1') };
    for (const [held, busy] of [[true, false], [true, true], [false, false]])
      for (const scope of [undefined, 'ffu-slots-sweep', 'ffu-busy-retry', 'cargo-cap'] as const) {
        const o = {
          low: true,
          procs: busy ? [...procs, test_bin] : procs,
          ...(scope ? { scope } : {}),
          ...(scope === 'ffu-busy-retry' ? { slots: ['slot1'] } : {}),
          ...(held ? { inUse: inUse.map((d) => path.join(root, 'tmp', d)) } : {}),
        };
        const leg = [stale, held, busy, scope].join();
        const run = (mode: string) => plan(root, { ...o, settings: { ffuNestedTargetMode: 'on', ffuUntaggedTargetMode: mode } });
        const on = await run('on');
        const warn = await run('warn');
        assert.deepEqual(warn.items.filter((i) => rel(root, i.path).startsWith('ffu-sandboxes/slot1/target')), [], leg);
        for (const i of on.items) {
          taken.add(`${path.relative(p, i.path) || 'target'}${i.members ? ' sweep' : ''}`);
          for (const m of i.members ?? []) if ([nested, path.dirname(inc)].includes(m)) taken.add(`sweep with ${path.relative(p, m)}`);
          // The busy retry's plan has no listing, for any rule; the passes name it.
          if (scope !== 'ffu-busy-retry') assert.ok(warn.listed!.some((l) => l.path === i.path && /warn-only \(ffuUntaggedTargetMode/.test(l.why)), `${leg}: ${i.path}`);
        }
      }
  }
  // The control (the whole target is the test above's): `on` does take each kind, alone and joined to a sweep, so the empty plans above say something.
  for (const k of ['target sweep', 'compat-base', 'debug/incremental', 'sweep with compat-base', 'sweep with debug/incremental']) assert.ok(taken.has(path.normalize(k)), `${k} not in ${[...taken].join('; ')}`);
});

test('w10337: warn judges the machine\'s one warm target as `on` would', async (t) => {
  const { root, p } = slot1(t);
  const o = { low: true, procs };
  const settings = { ffuSlotLowMode: 'trim', ffuSlotTargetCapGB: 1e-9 };
  const on = await plan(root, { ...o, settings: { ...settings, ffuUntaggedTargetMode: 'on' } });
  const warn = await plan(root, { ...o, settings: { ...settings, ffuUntaggedTargetMode: 'warn' } });
  assert.ok(on.items.length && !on.items.some((i) => i.path === p && !i.members), 'kept as the one warm target');
  assert.deepEqual(warn.listed!.filter((l) => /ffuUntaggedTargetMode/.test(l.why)).map((l) => l.path), on.items.map((i) => i.path));
});

test('w10337: the low-disk notice does not call an unjudged target a warm cache', async (t) => {
  const { root } = slot1(t);
  for (const mode of ['off', 'warn']) {
    const held = (await plan(root, { ...FLOOR, settings: { ffuUntaggedTargetMode: mode } })).held!.map((h) => ({ ...h, bytes: 21 * 1024 ** 3 }));
    assert.equal(held.length, 1);
    assert.doesNotMatch(describeShortfall({ removed: 0, freedBytes: 0, freeBytes: 14 * 1024 ** 3, softFreeGB: 20, held } as unknown as Parameters<typeof describeShortfall>[0]), /must NOT be trimmed/);
  }
});

test('w10337: nor does it when warn mode keeps part of an untagged target, or all of it for a running build', async (t) => {
  const { root, p } = slot1(t);
  const GB = 1024 ** 3;
  const notice = async (procList: typeof procs, mode: string) => {
    const r = await plan(root, { low: true, procs: procList, settings: { ffuSlotLowMode: 'trim', ffuSlotTargetCapGB: 1e-9, ffuUntaggedTargetMode: mode } });
    const held = r.held!.filter((h) => h.path === p).map((h) => ({ ...h, bytes: 21 * GB }));
    assert.equal(held.length, 1, mode);
    // The busy re-check (machine/ffuBusyRetry.ts) knows a kept slot by how its line starts.
    assert.ok(held[0]!.why.startsWith("an ffu slot's "), held[0]!.why);
    return describeShortfall({ removed: 0, freedBytes: 0, freeBytes: 14 * GB, softFreeGB: 20, held } as unknown as Parameters<typeof describeShortfall>[0]);
  };
  const building = [...procs, { pid: 77, ppid: 1, cmd: `${path.join(p, 'debug', 'ffu-headless')} serve` }];
  for (const list of [procs, building]) {
    for (const mode of ['off', 'warn']) assert.doesNotMatch(await notice(list, mode), /must NOT be trimmed/, mode);
    // The control: judged for real, what stays of it is a warm cache.
    assert.match(await notice(list, 'on'), /must NOT be trimmed/);
  }
});

test('w10337: the switch', () => {
  const mode = (cfg: object) => runnerFirstSettings(cfg).ffuUntaggedTargetMode;
  assert.deepEqual([mode({}), mode({ ffuUntaggedTargetMode: 'on' }), mode({ ffuUntaggedTargetMode: 'off' }), mode({ ffuUntaggedTargetMode: 'On' })], ['warn', 'on', 'off', 'warn']);
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.ffuUntaggedTargetMode, 'warn');
  assert.match(ffuUntaggedTargetModeLine({}), /: warn \(the default\)/);
});
