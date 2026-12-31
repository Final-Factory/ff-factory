import { NOW, HOUR, deps, TAG, target, plan, rel, ffuItems, unitTarget, biscuitTarget, unitTargetWithIncremental, sweptHashes, at, own, settle, busy } from './ffuSlotsTestKit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FFU_SERVER_GROUP, FFU_SLOTS_DEFAULT_MAX, ffuServerExes, slotBin } from '../machine/ffuSlots.ts';
import { installLeftoverSettings, planInstallLeftovers, type ProcLite } from './installLeftovers.ts';

/**
 * w3764: ffu slots (the clean-up rule for slot cargo targets (stale units, incremental caches, test binaries, firewall)). Split from ffuSlots.test.ts (w8972) so node runs the themes in parallel; the fixtures are in ffuSlotsTestKit.ts.
 */

test("w3764: a slot's warm target stays on a normal pass; one idle a week with no live holder goes whole; the checkout never", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w3764c-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 2);
  target(root, 'slot2', 8 * 24);
  target(root, 'slot3', 8 * 24);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot3', holder: 'live0001' }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0001')] });
  // w11872: unheld slot1 drops its idle incremental cache; unheld 8-day-old slot2 goes whole; held slot3 under cap keeps its warm target and live incremental cache.
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target/debug/incremental', 'ffu-sandboxes/slot2/target'], 'slot1 is unheld (drops idle incremental), slot2 is 8 days idle (goes whole), slot3 is held under cap (stays warm with incremental)');
  assert.ok(!p.items.some((i) => /slot\d\/ffu$/.test(rel(root, i.path))), 'a checkout is never an item');
});

test('w3764: a target over the slot cap loses its incremental cache first, then the whole target; a busy one stays', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w3764c-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // cap 3000 bytes: slot1 (2000 inc + 2000 deps) fits once its incremental goes; slot2 (2000 inc + 5000 deps) does not.
  const capGB = 3000 / 1024 ** 3;
  target(root, 'slot1', 1, 2000, 2000);
  target(root, 'slot2', 1, 2000, 5000);
  const t3 = target(root, 'slot3', 1, 2000, 5000);
  const procs: ProcLite[] = [{ pid: 42, ppid: 1, cmd: `rustc --out-dir ${t3}/debug/deps` } as ProcLite];
  const p = await plan(root, { procs, settings: { ffuSlotTargetCapGB: capGB } });
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target/debug/incremental', 'ffu-sandboxes/slot2/target']);
});

test('w3764, w8942: a critical pass takes an unheld slot whole and only the incremental cache of a held one', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w3764c-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 1);
  target(root, 'slot2', 1);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot2', holder: 'live0002' }] }));
  const p = await plan(root, { low: true, critical: true, inUse: [path.join(root, 'tmp', 'ffa-live0002')] });
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot2/target/debug/incremental']);
  // w8942: ffuSlotLowMode 'whole' keeps the rule before it on a low pass above the critical line too.
  const whole = await plan(root, { low: true, inUse: [path.join(root, 'tmp', 'ffa-live0002')], settings: { ffuSlotLowMode: 'whole' } });
  assert.deepEqual(ffuItems(root, whole), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot2/target/debug/incremental']);
});

test('w4258, w6240: a test binary running from a slot target keeps it whole now: no sweep, no trim, held or released', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w4258c-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const tg = unitTarget(root, 'slot1');
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0004' }] }));
  const checkout = path.join(root, 'ffu-sandboxes', 'slot1', 'ffu');
  const inUse = [path.join(root, 'tmp', 'ffa-live0004')];
  // LothDesktop, 2026-11-15: `cargo test` in the checkout, past its build, running a long test binary from deps/. w4258 swept
  // beside it; w6240 (biscuit slot4 lost 62 of 257 test binaries under a running test run) keeps the whole target.
  const procs: ProcLite[] = [
    { pid: 10, ppid: 1, cmd: `bash -c "cd ${checkout} && cargo test -p ffu-sim"` },
    { pid: 11, ppid: 10, cmd: 'cargo test -p ffu-sim' },
    { pid: 12, ppid: 11, cmd: `${tg}/debug/deps/golden-5555555555555555 --nocapture` },
  ];
  const p = await plan(root, { procs, inUse });
  assert.deepEqual(ffuItems(root, p), [], 'nothing goes while a test binary runs from it');
  // Low and over the cap: still nothing, and the kept target says why.
  const low = await plan(root, { procs, inUse, low: true, settings: { ffuSlotTargetCapGB: 1000 / 1024 ** 3 } });
  assert.deepEqual(ffuItems(root, low), []);
  const kept = (low as { held?: { path: string; why: string }[] }).held?.find((h) => rel(root, h.path) === 'ffu-sandboxes/slot1/target');
  assert.match(kept?.why ?? '', /a running process names it \(pid 1[02]/);
  // Released (no live holder) with the binary still running: kept too.
  const released = await plan(root, { procs: [procs[2]], low: true });
  assert.deepEqual(ffuItems(root, released), []);
  // Once nothing runs from it, the sweep takes the old sim and the dependency only it used, as before.
  const idle = await plan(root, { inUse });
  const it = idle.items.find((i) => i.rule === 'ffu-slot-target');
  assert.ok(it?.members, JSON.stringify(idle.items.map((i) => i.rule)));
  assert.deepEqual([...new Set(it.members.map((m) => /-([0-9a-f]{16})/.exec(path.basename(m))![1]))].sort(), ['2222222222222222', '4444444444444444']);
});

test("w6240: the latest build's test binaries stay at the 15 min window however old; an older one of the same name goes", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w6240a-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const { fresh, old, inUse } = biscuitTarget(root);
  // A low pass narrows the window to 15 min (installLeftovers.ts, the windows loop), as the cap did on biscuit.
  const p = await plan(root, { low: true, inUse });
  const it = p.items.find((i) => i.rule === 'ffu-slot-target' && i.members);
  assert.ok(it?.members, JSON.stringify(p.items.map((i) => [i.rule, i.why])));
  assert.match(it.why, /no workspace build of the last 15 min uses/);
  const members = it.members.map((m) => path.basename(m));
  assert.ok(!members.includes(path.basename(fresh)), `the current test binary stays: ${members.join(', ')}`);
  assert.ok(!members.some((m) => m.includes('bdd02d47710ae4cf')), 'and its fingerprint and files with it');
  assert.ok(!members.some((m) => m.includes('7777777777777777')), 'and the unit it was built from');
  assert.ok(members.includes(path.basename(old)), 'the four-day-old binary of the same name still goes');
});

test('w6240: a test run whose only trace is its working folder in the checkout, or its children running from the target, keeps the slot whole; unreadable processes keep it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w6240b-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const { tg, checkout, inUse } = biscuitTarget(root);
  // The runner as biscuit had it: a relative script path, no target or checkout in its argv.
  const runner: ProcLite = { pid: 900, ppid: 1, cmd: 'python3 tools/run_tests_parallel.py' };
  const child: ProcLite = { pid: 901, ppid: 900, cmd: 'redteam_race-b158fae8531a6a53 --test-threads 1' };
  const settings = { ffuSlotTargetCapGB: 1000 / 1024 ** 3 };
  const before = await plan(root, { low: true, inUse, settings, procs: [runner], places: [{ pid: 900, exe: '/usr/bin/python3' }] });
  assert.ok(ffuItems(root, before).length, 'without the working folder nothing names the run: the sweep goes ahead (the bug)');
  const byCwd = await plan(root, { low: true, inUse, settings, procs: [runner], places: [{ pid: 900, exe: '/usr/bin/python3', cwd: checkout }] });
  assert.deepEqual(ffuItems(root, byCwd), [], 'its working folder in the checkout keeps the target whole');
  assert.match((byCwd as { held?: { why: string }[] }).held?.[0]?.why ?? '', /a process works in it \(pid 900, working folder .*python3 tools\/run_tests_parallel\.py/);
  const byExe = await plan(root, { low: true, inUse, settings, procs: [runner, child], places: [{ pid: 901, exe: path.join(tg, 'debug', 'deps', 'redteam_race-b158fae8531a6a53') }] });
  assert.deepEqual(ffuItems(root, byExe), [], "a child's executable in the target keeps it");
  const unread = await planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [path.join(root, 'tmp')],
    guard: { keep: [path.join(root, 'sandboxes')], inUse, home: path.join(root, 'home') },
    procs: [runner],
    places: async () => undefined,
    settings: installLeftoverSettings(settings),
    now: NOW,
    localWork: async () => false,
    low: true,
    heldMinBytes: 0,
    alive: () => true,
    runnerLog: () => undefined,
  });
  assert.deepEqual(ffuItems(root, unread), [], 'places that cannot be read keep it');
  assert.match(unread.held?.find((h) => /slot4/.test(h.path))?.why ?? '', /could not be read, so a program running from it cannot be ruled out/);

  // The re-check before the removal sees a run that started after the plan, for a sweep item too (not only a first-step one).
  const { ffuSlotBusyNow } = await import('./installLeftovers.ts');
  const sweep = { path: tg, rule: 'ffu-slot-target', why: 'stale build output', members: [path.join(tg, 'debug', 'deps', 'x')] };
  const guard = () => ({ keep: [], inUse, home: path.join(root, 'home') });
  assert.equal(await ffuSlotBusyNow(root, async () => [], guard, () => NOW, async () => [])(sweep), undefined, 'nothing runs: it goes');
  assert.match((await ffuSlotBusyNow(root, async () => [runner], guard, () => NOW, async () => [{ pid: 900, cwd: checkout }])(sweep)) ?? '', /^since the plan: a process works in it/);
  assert.match((await ffuSlotBusyNow(root, async () => [runner], guard, () => NOW, async () => undefined)(sweep)) ?? '', /could not be read/);
});

test("w4258: a slot holder's private cargo target in its temp folder goes once cargo is done with it; another worker's small one stays", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w4258p-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const priv = (session: string) => {
    const tg = path.join(root, 'tmp', `ffa-${session}`, 'ffu-target');
    fs.mkdirSync(path.join(tg, 'debug', 'deps'), { recursive: true });
    fs.writeFileSync(path.join(tg, 'CACHEDIR.TAG'), TAG);
    fs.writeFileSync(path.join(tg, 'debug', 'deps', 'libx-1111111111111111.rlib'), Buffer.alloc(1000));
    const at = (NOW - 2 * HOUR) / 1000;
    for (const p of [path.join(tg, 'debug', 'deps', 'libx-1111111111111111.rlib'), path.join(tg, 'debug', 'deps'), path.join(tg, 'debug'), path.join(tg, 'CACHEDIR.TAG'), tg]) fs.utimesSync(p, at, at);
    return tg;
  };
  const held = priv('live0005');
  priv('live0006');
  fs.mkdirSync(path.join(root, 'ffu-sandboxes'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0005' }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0005'), path.join(root, 'tmp', 'ffa-live0006')] });
  const cargo = p.items.filter((i) => i.rule === 'cargo-target-cap').map((i) => i.path);
  assert.deepEqual(cargo, [held]);
});

test('w4258: a slot written minutes ago with no build running still loses its stale units; trims wait; a kept one says why', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w4258r-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const tg = unitTarget(root, 'slot1');
  // LothDesktop, 2026-11-15 03:29: four slots in steady use (71 GB), each written within 15 min, and the pass freed nothing.
  const fresh = (NOW - 5 * 60_000) / 1000;
  fs.utimesSync(path.join(tg, 'debug'), fresh, fresh);
  const p = await plan(root, { settings: { ffuSlotTargetCapGB: 1000 / 1024 ** 3 } });
  const it = p.items.find((i) => i.rule === 'ffu-slot-target');
  assert.ok(it?.members, `the stale units go though the target was written 5 min ago: ${JSON.stringify(p.items.map((i) => rel(root, i.path)))}`);
  const gone = [...new Set(it.members.map((m) => /-([0-9a-f]{16})/.exec(path.basename(m))![1]))].sort();
  assert.deepEqual(gone, ['2222222222222222', '4444444444444444']);
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target'], 'no incremental trim and no whole removal within the settle time');

  // A build running in it: nothing goes, and an hourly pass says so once it is over the cap.
  const procs: ProcLite[] = [{ pid: 42, ppid: 1, cmd: `rustc --out-dir ${tg}/debug/deps` } as ProcLite];
  const b = await plan(root, { procs, settings: { ffuSlotTargetCapGB: 1000 / 1024 ** 3 } });
  assert.deepEqual(ffuItems(root, b), []);
  const held = (b as { held?: { path: string; why: string }[] }).held ?? [];
  assert.ok(held.some((h) => rel(root, h.path) === 'ffu-sandboxes/slot1/target' && /a running process uses it/.test(h.why)), JSON.stringify(held));
});

test('w5442: ffu-server has a firewall path in every slot an ffu machine can make, and firewall.ps1 rules it Tailscale-only', () => {
  const exes = ffuServerExes(String.raw`F:\ffw`);
  assert.equal(exes.length, 3 * FFU_SLOTS_DEFAULT_MAX, 'debug, release and bin for each of the default slots');
  assert.deepEqual(exes.slice(0, 3), [String.raw`F:\ffw\ffu-sandboxes\slot1\target\debug\ffu-server.exe`, String.raw`F:\ffw\ffu-sandboxes\slot1\target\release\ffu-server.exe`, String.raw`F:\ffw\ffu-sandboxes\slot1\bin\ffu-server.exe`]);
  assert.ok(exes.includes(String.raw`F:\ffw\ffu-sandboxes\slot` + FFU_SLOTS_DEFAULT_MAX + String.raw`\bin\ffu-server.exe`));
  assert.equal(path.basename(slotBin('/ffw', 'slot2')), 'bin');
  const ps = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'firewall.ps1'), 'utf8');
  assert.match(ps, /\[string\]\$FfuServer = ''/, 'firewall.ps1 takes -FfuServer');
  assert.match(ps, new RegExp(String.raw`\$FfuGroup = '` + FFU_SERVER_GROUP + `'`), 'the group name matches machine/ffuSlots.ts');
  assert.match(ps, /Get-NetFirewallRule -Group \$FfuGroup/, 'a re-run and -Remove delete the group first');
  assert.match(ps, /\$Tailnet = @\('100\.64\.0\.0\/10', 'fd7a:115c:a1e0::\/48'\)/, 'the tailnet only, never the internet');
  assert.match(ps, /-Program \$exe -Protocol \$Protocol `\s*-RemoteAddress \$script:Tailnet /, 'inbound by program, from the tailnet');
  assert.doesNotMatch(ps, /AnyAddress/, 'ffu-server is always tailnet only, and since w6913 the agent node too');
  assert.match(ps, /\[string\]\$Protocol = 'TCP'/, 'TCP unless a caller says otherwise (ffu-server says nothing: TCP; w5581)');
  const worker = fs.readFileSync(path.join(import.meta.dirname, '..', 'scripts', 'worker', 'worker.ts'), 'utf8');
  assert.match(worker, /'-FfuServer', ffuServerExes\(l\.root\)\.join\(';'\)/, 'the install and firewallRepair pass the paths');
  assert.match(worker, /\.\.\.\(fs\.existsSync\(node\) \? \[node\] : \[\]\), \.\.\.ffu\]/, 'firewallRepair checks them on every tools rollout');
});

test('w11872: held slot keeps live debug/incremental under cap; unheld idle or low-disk pass drops it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w11872i-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // slot1: held, idle incremental (2 h old) under cap -> kept
  // slot2: unheld (released), idle incremental (2 h old) -> dropped
  // slot3: unheld (released), fresh incremental (5 min old, within settle) -> kept
  target(root, 'slot1', 2);
  target(root, 'slot2', 2);
  const fresh = (NOW - 5 * 60_000) / 1000;
  fs.utimesSync(path.join(target(root, 'slot3', 2), 'debug', 'incremental'), fresh, fresh);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0001' }, { id: 'slot2' }, { id: 'slot3' }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0001')] });
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot2/target/debug/incremental'], 'only the unheld idle slot drops debug/incremental under normal disk');
  assert.match(p.items.find((i) => i.rule === 'ffu-slot-target')!.why, /no worker holds the slot.*\(w11872\)/);

  // On a low-disk pass, a held slot's idle debug/incremental is still trimmed.
  const low = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0001')], low: true });
  assert.ok(ffuItems(root, low).includes('ffu-sandboxes/slot1/target/debug/incremental'), 'held slot sheds debug/incremental on a low-disk pass');
});

test('w5503: a released slot is swept to what its last worker built in its last hour; a held one keeps its 48 h of builds', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w5503r-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // slot1: released (no holder). slot2: held by a running worker. Both carry the current build (1 h old) and a variant
  // built three hours before it (ffu_sim-4444 and glam, which only it uses): under the cap, inside the 48 h window.
  unitTarget(root, 'slot1', 4);
  unitTarget(root, 'slot2', 4);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1' }, { id: 'slot2', holder: 'live0005' }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0005')] });
  const items = p.items.filter((i) => i.rule === 'ffu-slot-target');
  assert.deepEqual(items.map((i) => rel(root, i.path)), ['ffu-sandboxes/slot1/target'], 'only the released slot is swept');
  assert.deepEqual(sweptHashes(items[0]), ['2222222222222222', '4444444444444444'], 'the older variant and the dependency only it used go; serde, the live sim and its test stay');
  assert.match(items[0].why, /the last 1 h before its last worker released it/);

  // 0 turns the released window off: the slot keeps the held-slot window, and nothing goes.
  const off = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0005')], settings: { ffuSlotReleasedKeepHours: 0 } });
  assert.deepEqual(ffuItems(root, off), []);
});

test('w5503: an idle incremental cache that took a target over the cap goes alone; the warm units stay', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w5503c-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // ~9 KB of units (8 KB of them the older variant) plus a 20 KB idle incremental cache, against a 12 KB cap: the target is
  // over the cap only because of the cache the w5499 trim takes on this pass anyway (LothDesktop slot3, 2026-11-25: 19.9 of
  // 32.1 GB incremental, 12.1 GB without it).
  unitTargetWithIncremental(root, 'slot1', 20_000);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0006' }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0006')], settings: { ffuSlotTargetCapGB: 12_000 / 1024 ** 3 } });
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target/debug/incremental'], 'the cache goes; no sweep of the units built 3 h before the newest');

  // Over the cap without the cache too (a 5 KB cap): the window narrows, and the older variant goes with the cache. The cache
  // rides in the sweep's members: as an item of its own inside the swept target the plan dropped it (w5503).
  const tight = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0006')], settings: { ffuSlotTargetCapGB: 5_000 / 1024 ** 3 } });
  assert.deepEqual(ffuItems(root, tight), ['ffu-sandboxes/slot1/target']);
  const sweep = tight.items.find((i) => i.rule === 'ffu-slot-target')!;
  assert.deepEqual(sweptHashes(sweep), ['2222222222222222', '4444444444444444'], 'the older variant and glam; the live sim stays');
  assert.ok(sweep.members!.some((m) => rel(root, m) === 'ffu-sandboxes/slot1/target/debug/incremental'), JSON.stringify(sweep.members));
  assert.ok(!sweep.members!.some((m) => rel(root, m).startsWith('ffu-sandboxes/slot1/target/debug/incremental/')), 'nothing twice');
  assert.match(sweep.why, /stale build output.*; and the incremental cache/);
});

test('w5503: the hourly pass (scope cargo-cap) caps the ffu slots too, not only the daily or low one', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w5503h-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // LothDesktop, 2026-11-25 05:34 UTC: the first hourly pass after #1148 deployed never looked at slot2-4 (25-35 GB each,
  // 11-21 GB of it idle incremental): the rule ran only in the full plan, which the daemon builds daily or on a low pass.
  unitTargetWithIncremental(root, 'slot1', 20_000);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0007' }] }));
  const inUse = [path.join(root, 'tmp', 'ffa-live0007')];
  const hourly = await plan(root, { inUse, scope: 'cargo-cap', settings: { ffuSlotTargetCapGB: 12_000 / 1024 ** 3 } });
  assert.deepEqual(ffuItems(root, hourly), ['ffu-sandboxes/slot1/target/debug/incremental'], 'the idle cache goes on the hourly pass');
  const tight = await plan(root, { inUse, scope: 'cargo-cap', settings: { ffuSlotTargetCapGB: 5_000 / 1024 ** 3 } });
  assert.deepEqual(ffuItems(root, tight), ['ffu-sandboxes/slot1/target'], 'and the sweep, with the cache in its members');
});

test('w5796: a stray ffu/target in a slot checkout goes once idle past ffuSlotKeepHours (held) or the settle time (released); a busy or recent one stays', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w5796s-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  // LothDesktop, 2026-11-25: ffu/target/compat-base (828-920 MB) in held slots 1-3, untouched for 5-9 days, which no rule took.
  const stray = (slot: string, ageH: number) => {
    target(root, slot, 1);
    const st = path.join(root, 'ffu-sandboxes', slot, 'ffu', 'target');
    fs.mkdirSync(path.join(st, 'compat-base', 'release'), { recursive: true });
    fs.writeFileSync(path.join(st, 'compat-base', 'CACHEDIR.TAG'), TAG);
    fs.writeFileSync(path.join(st, 'compat-base', 'release', 'ffu-headless.exe'), Buffer.alloc(100));
    fs.writeFileSync(path.join(root, 'ffu-sandboxes', slot, 'ffu', '.gitignore'), '/target\n');
    fs.writeFileSync(path.join(root, 'ffu-sandboxes', slot, 'ffu', 'keep.rs'), 'work');
    const at = (NOW - ageH * HOUR) / 1000;
    const walk = (p: string) => {
      if (fs.statSync(p).isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
      fs.utimesSync(p, at, at);
    };
    walk(st);
    return st;
  };
  stray('slot1', 9 * 24); // held, idle 9 days: goes
  stray('slot2', 20); // held, idle 20 h: stays (inside 48 h)
  stray('slot3', 1); // released, idle 1 h: goes (past the settle time)
  const s4 = stray('slot4', 9 * 24); // held, idle, but a build runs in it: stays
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: ['slot1', 'slot2', 'slot4'].map((id, i) => ({ id, holder: `live000${i}` })) }));
  const inUse = [0, 1, 2].map((i) => path.join(root, 'tmp', `ffa-live000${i}`));
  const procs: ProcLite[] = [{ pid: 42, ppid: 1, cmd: `cargo build --release --target-dir ${s4}/compat-base` } as ProcLite];
  const p = await plan(root, { inUse, procs });
  const strays = ffuItems(root, p).filter((x) => x.includes('/ffu/'));
  assert.deepEqual(strays, ['ffu-sandboxes/slot1/ffu/target', 'ffu-sandboxes/slot3/ffu/target']);
  assert.ok(!p.items.some((i) => /slot\d\/ffu$/.test(rel(root, i.path))), 'the checkout itself is never an item');
});
