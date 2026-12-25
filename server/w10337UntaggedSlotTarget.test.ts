import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTALL_LEFTOVER_DEFAULTS, ffuSlotBusyNow, ffuUntaggedTargetModeLine, isSlotCargoTarget, runnerFirstSettings } from './installLeftovers.ts';
import { describeShortfall, emptyRepo, type CleanupGuard } from './cleanup.ts';
import { judgeFfuSlotPath, type CleanupFacts, type SlotContext } from './cleanupFolders.ts';
import { GIT_ENV, NOW, TAG, ffuItems, plan, rel, target, unitTargetWithIncremental } from './ffuSlotsTestKit.ts';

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
const factsOf = (root: string) => ({ at: new Date(NOW).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: [], resumable: [], owners: {}, open: [], closed: [], contextAt: new Date(NOW).toISOString(), criticalFreeGB: 10 }) as unknown as CleanupFacts;
const FLOOR = { low: true, critical: true, scope: 'ffu-slots' as const, floor: true, procs };

test('w10337: a released slot target cargo never tagged goes in the floor step and in a low pass', async (t) => {
  const { root } = slot1(t);
  const settings = {}; // the default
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
  assert.match((await plan(root, { ...FLOOR, settings: { ffuUntaggedTargetMode: 'warn' } })).held!.map((h) => h.why).join('\n'), /warn-only/, 'the floor step logs only what was kept');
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
  assert.deepEqual([mode({}), mode({ ffuUntaggedTargetMode: 'on' }), mode({ ffuUntaggedTargetMode: 'off' }), mode({ ffuUntaggedTargetMode: 'On' })], ['on', 'on', 'off', 'warn']);
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.ffuUntaggedTargetMode, 'on');
  assert.match(ffuUntaggedTargetModeLine({}), /: on \(the default\)/);
});

test('w10337: a slot taken between the plan and the delete keeps its target, in every pass', async (t) => {
  for (const o of [FLOOR, { low: true, critical: true, procs }]) {
    const { root, p } = slot1(t);
    const it = (await plan(root, o)).items.find((i) => i.path === p)!;
    assert.ok(it.ffuSlot, 'the item carries the slot mark');
    const guard = () => ({ root, inUse: () => false, refusal: () => undefined }) as unknown as CleanupGuard;
    const check = ffuSlotBusyNow(root, async () => procs, guard, () => NOW, async () => [], async () => procs);
    assert.equal(await check(it), undefined, 'the control: nobody took it');
    fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', usedAt: new Date(NOW).toISOString(), takenAt: new Date(NOW).toISOString(), holder: 'cbb75b1e' }] }));
    assert.match((await check(it)) ?? '', o === FLOOR ? /within the settle time/ : /was taken since the plan/);
  }
});

test('w10337: beside a tagged slot, warn takes nothing of the untagged one and `on` keeps one warm target', async (t) => {
  const { root, p } = slot1(t);
  const tagged = target(root, 'slot2', 2);
  const run = (mode: string) => plan(root, { low: true, procs, settings: { ffuUntaggedTargetMode: mode } });
  const whole = (r: { items: { path: string; members?: string[] }[] }) => r.items.filter((i) => !i.members && [p, tagged].includes(i.path)).map((i) => i.path);
  assert.ok(!whole(await run('warn')).includes(p));
  assert.ok(whole(await run('on')).length <= 1, 'the other one stays warm');
});

test('w10337: a target.ffclean-* a failed delete left goes; one just renamed, or in use, stays', async (t) => {
  const { root } = slot1(t);
  const slot = path.join(root, 'ffu-sandboxes', 'slot1');
  const old = (NOW - 2 * 3600_000) / 1000;
  const mk = (name: string) => {
    const d = path.join(slot, name);
    fs.mkdirSync(path.join(d, 'debug'), { recursive: true });
    fs.utimesSync(path.join(d, 'debug'), old, old);
    fs.utimesSync(d, old, old);
    return d;
  };
  const left = mk(`target.ffclean-${NOW - 2 * 3600_000}`);
  const twice = mk(`target.ffclean-${NOW - 3 * 3600_000}.ffclean-${NOW - 2 * 3600_000}`);
  const fresh = mk(`target.ffclean-${NOW - 60_000}`);
  const ahead = mk(`target.ffclean-${NOW + 60_000}`); // renamed after the pass began
  const freshGone = mk(`target.gone-${NOW - 60_000}`);
  const used = mk(`target.ffclean-${NOW - 4 * 3600_000}`);
  const list = [...procs, { pid: 42, ppid: 1, cmd: path.join(used, 'debug', 'ffu') }];
  const r = await plan(root, { low: true, procs: list });
  assert.deepEqual(r.items.filter((i) => i.rule === 'ffu-slot-gone-target').map((i) => i.path).sort(), [left, twice].sort());
  const facts = factsOf(root);
  const ctx: SlotContext = { host: 'h', alive: () => true, procs: list.map((x) => x.cmd), procList: list, places: async () => [] };
  for (const [d, want] of [[left, 'delete'], [twice, 'delete'], [fresh, 'keep'], [ahead, 'keep'], [freshGone, 'keep'], [used, 'keep']] as const) assert.equal((await judgeFfuSlotPath(d, facts, NOW, ctx))?.verdict, want, path.basename(d));
});

test('w10337: `ff-leftovers` judges an untagged slot target as the daemon does', async (t) => {
  const { root, p } = slot1(t);
  const facts = factsOf(root);
  const ctx = (list: typeof procs): SlotContext => ({ host: 'h', alive: () => true, procs: list.map((x) => x.cmd), procList: list, places: async () => [] });
  assert.match((await judgeFfuSlotPath(p, facts, NOW, ctx(procs)))?.why ?? '', /a warm cache for the next build/);
  const idle = (NOW - 8 * 24 * 3600_000) / 1000;
  for (const f of [...(fs.readdirSync(p, { recursive: true }) as string[]).map((n) => path.join(p, n)).reverse(), p]) fs.utimesSync(f, idle, idle);
  assert.equal((await judgeFfuSlotPath(p, facts, NOW, ctx(procs)))?.verdict, 'delete');
  assert.equal((await judgeFfuSlotPath(p, facts, NOW, ctx([...procs, { pid: 42, ppid: 1, cmd: path.join(p, 'debug', 'ffu') }])))?.verdict, 'keep');
  fs.rmSync(path.join(p, 'debug', '.cargo-lock'));
  assert.match((await judgeFfuSlotPath(p, facts, NOW, ctx(procs)))?.why ?? '', /not provably build output/);
});

test('w10337: a slot target, tagged or not, or a set-aside one, with unsaved git work in it stays and is named', async (t) => {
  const run = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, env: GIT_ENV, stdio: 'pipe' });
  for (const kind of ['untagged', 'tagged', 'set aside'] as const) {
    const { root, p } = slot1(t);
    if (kind === 'tagged') fs.writeFileSync(path.join(p, 'CACHEDIR.TAG'), TAG);
    const dir = kind === 'set aside' ? path.join(path.dirname(p), `target.ffclean-${NOW - 2 * 3600_000}`) : p;
    if (dir !== p) fs.renameSync(p, dir);
    const age = () => {
      const old = (NOW - 2 * 3600_000) / 1000;
      for (const f of [...(fs.readdirSync(dir, { recursive: true }) as string[]).map((n) => path.join(dir, n)).reverse(), dir]) fs.utimesSync(f, old, old);
    };
    const remote = path.join(root, 'remote.git');
    const wt = path.join(dir, 'debug', 'wt');
    run(root, 'init', '-q', '--bare', remote);
    run(root, 'clone', '-q', remote, wt);
    fs.writeFileSync(path.join(wt, 'a.txt'), 'x');
    run(wt, 'add', '-A');
    run(wt, 'commit', '-qm', 'x');
    age();
    for (const o of kind === 'set aside' ? [{ low: true, critical: true, procs }] : [FLOOR, { low: true, critical: true, procs }]) {
      const r = await plan(root, { ...o, askGit: true });
      assert.deepEqual(r.items.filter((i) => i.path === dir && !i.members), [], kind);
      assert.match(r.held!.filter((h) => h.path === dir).map((h) => h.why).join('\n'), /kept: a git repo in it holds work/, kind);
    }
    run(wt, 'push', '-q', 'origin', 'HEAD');
    age();
    assert.ok((await plan(root, { low: true, critical: true, procs, askGit: true })).items.some((i) => i.path === dir && !i.members), `${kind}: the control, all pushed`);
  }
});

test('w10337: a slot state that cannot be read at the delete keeps the target', async (t) => {
  const { root, p } = slot1(t);
  const it = (await plan(root, { low: true, critical: true, procs })).items.find((i) => i.path === p)!;
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), '{"slots": [');
  const guard = () => ({ root, inUse: () => false, refusal: () => undefined }) as unknown as CleanupGuard;
  assert.match((await ffuSlotBusyNow(root, async () => procs, guard, () => NOW, async () => [], async () => procs)(it)) ?? '', /could not be read again/);
});

test('w10337: unsaved git work stays wherever a slot rule would reach it, and the stale units around it still go', async (t) => {
  const run = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, env: GIT_ENV, stdio: 'pipe' });
  const places = ['target-x/debug/wt', 'ffu/target/debug/wt', 'target/compat-base/wt', 'target/debug/incremental/wt', 'target/debug/examples/wt'];
  for (const idleH of [2, 8 * 24])
    for (const at of places) {
      const { root } = slot1(t);
      unitTargetWithIncremental(root, 'slot1', 5000);
      const slot = path.join(root, 'ffu-sandboxes', 'slot1');
      const wt = path.join(slot, ...at.split('/'));
      const made = new Map((fs.readdirSync(slot, { recursive: true }) as string[]).map((n) => [path.join(slot, n), fs.statSync(path.join(slot, n)).mtimeMs / 1000]));
      const top = path.join(slot, ...(at.startsWith('ffu/') ? ['ffu', 'target'] : [at.split('/')[0]!]));
      const remote = path.join(root, 'remote.git');
      run(root, 'init', '-q', '--bare', remote);
      run(root, 'clone', '-q', remote, wt);
      fs.writeFileSync(path.join(top, 'CACHEDIR.TAG'), TAG);
      if (at.includes('compat-base')) fs.writeFileSync(path.join(path.dirname(wt), 'CACHEDIR.TAG'), TAG);
      fs.writeFileSync(path.join(wt, 'a.txt'), 'x');
      run(wt, 'add', '-A');
      run(wt, 'commit', '-qm', 'x');
      const age = () => {
        const old = (NOW - idleH * 3600_000) / 1000;
        // The units keep their own ages, so some are stale; what this test wrote is as old as the last build.
        for (const f of [...(fs.readdirSync(top, { recursive: true }) as string[]).map((n) => path.join(top, n)).reverse(), top]) {
          const t = Math.min(made.get(f) ?? Infinity, NOW / 1000 - 2 * 3600) - (idleH - 2) * 3600;
          fs.utimesSync(f, Math.min(t, old), Math.min(t, old));
        }
      };
      const takes = async (o: object) => {
        const r = await plan(root, { low: true, critical: true, procs, askGit: true, ...o });
        return { all: r.items, hit: r.items.flatMap((i) => i.members ?? [i.path]).filter((q) => !path.relative(q, wt).startsWith('..') || !path.relative(wt, q).startsWith('..')) };
      };
      age();
      for (const scope of [undefined, 'cargo-cap', 'ffu-slots', 'ffu-slots-sweep'] as const) assert.deepEqual((await takes(scope ? { scope } : {})).hit, [], `${at} ${idleH} h ${scope}`);
      if (top.endsWith(`slot1${path.sep}target`)) assert.ok((await takes({})).all.some((i) => i.path === top && i.members?.length), `${at} ${idleH} h: its stale units still go`);
      run(wt, 'push', '-q', 'origin', 'HEAD');
      age();
      assert.ok((await takes({})).hit.length, `${at} ${idleH} h: the control, all pushed`);
    }
});

test('w10337: the shell of a half-deleted repo keeps no set-aside target; files beside an empty .git do', async (t) => {
  const { root, p } = slot1(t);
  const gone = path.join(path.dirname(p), `target.ffclean-${NOW - 2 * 3600_000}`);
  fs.renameSync(p, gone);
  fs.mkdirSync(path.join(gone, 'wt', '.git', 'refs'), { recursive: true });
  const age = () => {
    const old = (NOW - 2 * 3600_000) / 1000;
    for (const f of [...(fs.readdirSync(gone, { recursive: true }) as string[]).map((n) => path.join(gone, n)).reverse(), gone]) fs.utimesSync(f, old, old);
  };
  const taken = async () => (await plan(root, { low: true, procs, askGit: true })).items.some((i) => i.path === gone);
  age();
  assert.equal(await taken(), true);
  fs.writeFileSync(path.join(gone, 'wt', 'notes.md'), 'x');
  age();
  assert.equal(await taken(), false);
});

test('w10337: a bare repo without objects is empty only while git alone wrote in it, and submodule git folders are never empty', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10337empty-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const bare = path.join(dir, 'b.git');
  const wt = path.join(dir, 'wt');
  execFileSync('git', ['init', '-q', '--bare', bare], { env: GIT_ENV });
  execFileSync('git', ['init', '-q', wt], { env: GIT_ENV });
  assert.deepEqual([await emptyRepo(bare), await emptyRepo(wt)], [true, true]);
  fs.writeFileSync(path.join(bare, 'Cargo.lock'), 'x');
  fs.mkdirSync(path.join(wt, '.git', 'modules', 'm'), { recursive: true });
  assert.deepEqual([await emptyRepo(bare), await emptyRepo(wt)], [false, false]);
});
