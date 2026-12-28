import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { INSTALL_LEFTOVER_DEFAULTS, NESTED_TARGETS, ffuNestedTargetModeLine, ffuSlotBusyNow, nestedTargetBusy, runnerFirstSettings, runnerTargetLinksNow } from './installLeftovers.ts';
import { runCleanup } from './cleanup.ts';
import { NOW, TAG, plan, rel, target, unitTarget } from './ffuSlotsTestKit.ts';

/** w10356: ffu's check scripts keep whole cargo targets inside a slot's target; on a low pass an unused one goes though the slot is busy. */

const MIN = 60_000;
const ON = { ffuNestedTargetMode: 'on' };

function setup(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w10356-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

/** A nested target as cargo leaves it, last written `ageMin` ago. */
function nested(slotTarget: string, name: string, ageMin: number, tag = TAG) {
  const n = path.join(slotTarget, name);
  fs.mkdirSync(path.join(n, 'release', 'deps'), { recursive: true });
  fs.writeFileSync(path.join(n, 'CACHEDIR.TAG'), tag);
  fs.writeFileSync(path.join(n, 'release', 'ffu-server'), Buffer.alloc(100));
  const at = (NOW - ageMin * MIN) / 1000;
  for (const p of ['CACHEDIR.TAG', 'release/ffu-server', 'release/deps', 'release', '.']) fs.utimesSync(path.join(n, p), at, at);
  return n;
}

const test_bin = (t: string) => ({ pid: 77, ppid: 1, name: 'ffu_sim-1', cmd: path.join(t, 'debug', 'deps', 'ffu_sim-1') });
const taken = (root: string, p: { items: { path: string; rule: string }[] }) => p.items.filter((i) => i.rule === 'ffu-slot-nested-target').map((i) => rel(root, i.path)).sort();

test('w10356: a busy slot gives up its unused nested targets on a low pass, and nothing else of its target', async (t) => {
  const root = setup(t);
  const tg = target(root, 'slot1', 0);
  for (const n of NESTED_TARGETS) nested(tg, n, 61);
  const procs = [test_bin(tg)];
  const p = await plan(root, { low: true, procs, settings: ON });
  assert.deepEqual(p.items.map((i) => rel(root, i.path)).sort(), NESTED_TARGETS.map((n) => `ffu-sandboxes/slot1/target/${n}`));
  assert.ok((p.held ?? []).some((h) => h.path === tg), 'the busy target itself is still kept, and said');
  // The first step's second part sees a busy slot too. The busy re-check takes none on a disk with room; under the ffu floor it plans `low` too (machine/daemon.ts, w10337).
  assert.equal(taken(root, await plan(root, { low: true, procs, settings: ON, scope: 'ffu-slots-sweep' })).length, 3);
  assert.equal(taken(root, await plan(root, { procs, settings: ON, scope: 'ffu-busy-retry', slots: ['slot1'] })).length, 0);
  // Not on a disk with room; not with the switch off; only listed with warn.
  assert.deepEqual(taken(root, await plan(root, { procs, settings: ON })), []);
  const off = await plan(root, { low: true, procs, settings: { ffuNestedTargetMode: 'off' } });
  assert.deepEqual([taken(root, off), off.listed ?? []], [[], []]);
  const warn = await plan(root, { low: true, procs, settings: { ffuNestedTargetMode: 'warn' } });
  assert.deepEqual(taken(root, warn), []);
  assert.equal((warn.listed ?? []).filter((l) => /warn-only \(ffuNestedTargetMode warn, w10356\)/.test(l.why)).length, 3);
});

test('w10356: a nested target stays while anything uses it: a process, its script anywhere, a write in the hour, unreadable processes', async (t) => {
  const root = setup(t);
  const tg = target(root, 'slot1', 0);
  const n = nested(tg, 'deploy-base', 61);
  const own = 'ffu-sandboxes/slot1/target/deploy-base';
  const busy = [test_bin(tg)];
  assert.deepEqual(taken(root, await plan(root, { low: true, procs: busy, settings: ON })), [own]);
  const kept = async (why: string, o: Parameters<typeof plan>[1]) => assert.deepEqual(taken(root, await plan(root, { low: true, settings: ON, ...o })), [], why);
  await kept('a server runs from it', { procs: [...busy, { pid: 5, ppid: 1, name: 'ffu-server', cmd: path.join(n, 'release', 'ffu-server') }] });
  await kept('rustc writes into it', { procs: [...busy, { pid: 5, ppid: 1, name: 'rustc', cmd: `rustc --out-dir ${path.join(n, 'release', 'deps')}` }] });
  await kept('a process works in it', { procs: busy, places: [{ pid: 9, cwd: path.join(n, 'release') }] });
  for (const s of ['rolling_deploy', 'sim_switch']) await kept(s, { procs: [...busy, { pid: 6, ppid: 1, name: 'bash', cmd: `bash tools/${s}.sh` }] });
  // Its test run by hand, with no script around it: it takes the server's path from its environment.
  await kept('the test itself', { procs: [...busy, { pid: 6, ppid: 1, name: 'cargo', cmd: 'cargo test --test sim_switch' }] });
  await kept('the short form', { procs: [...busy, { pid: 6, ppid: 1, name: 'cargo', cmd: 'cargo t -p ffu-server' }] });
  await kept('its crate tested by hand', { procs: [...busy, { pid: 6, ppid: 1, name: 'cargo', cmd: 'cargo test -p ffu-server' }] });
  await kept('a relative path', { procs: [...busy, { pid: 6, ppid: 1, name: 'x', cmd: 'x --from target/deploy-base/release/ffu-server' }] });
  await kept('a Git Bash path', { procs: [...busy, { pid: 6, ppid: 1, name: 'x', cmd: '/d/ffw/ffu-sandboxes/slot1/target/deploy-base/release/ffu-server' }] });
  for (const cmd of ['bash.exe', 'cargo.exe', 'ffu-server.exe']) await kept(`${cmd}, its command line unreadable`, { procs: [...busy, { pid: 6, ppid: 1, name: cmd, cmd }] });
  assert.deepEqual(taken(root, await plan(root, { low: true, settings: ON, procs: [...busy, { pid: 6, ppid: 1, name: 'cargo', cmd: 'cargo test -p ffu-sim' }, { pid: 7, ppid: 1, name: 'git', cmd: 'git log feature-deploy-base' }] })), [own], 'another crate, another word');
  await kept('the process list came back empty', { procs: [], places: [{ pid: 9, cwd: root }] });
  nested(tg, 'deploy-base', 59);
  await kept('written 59 min ago', { procs: busy });
  // Not cargo's own output, and a name no script of ffu's makes.
  nested(tg, 'deploy-base', 61, 'mine');
  nested(tg, 'my-target', 600);
  const linked = nested(tg, 'sim-switch-b', 61);
  fs.symlinkSync(os.tmpdir(), path.join(linked, 'out'), 'junction');
  fs.lutimesSync(path.join(linked, 'out'), (NOW - 61 * MIN) / 1000, (NOW - 61 * MIN) / 1000);
  fs.utimesSync(linked, (NOW - 61 * MIN) / 1000, (NOW - 61 * MIN) / 1000);
  await kept('no cargo tag, an unknown name, or a link in it', { procs: busy });
});

test('w10356: each nested target waits only for its own users: a workspace test run keeps the server folders, not compat-base', async (t) => {
  const root = setup(t);
  const tg = target(root, 'slot1', 0);
  for (const n of NESTED_TARGETS) nested(tg, n, 61);
  const [compat, ...servers] = NESTED_TARGETS.map((n) => `ffu-sandboxes/slot1/target/${n}`);
  const goes = async (cmd: string) => taken(root, await plan(root, { low: true, settings: ON, procs: [test_bin(tg), { pid: 6, ppid: 1, name: 'x', cmd }] }));
  const other = path.join(root, 'ffu-sandboxes', 'slot2', 'target', 'debug', 'deps');
  // What a workspace test run shows, in this slot or another, and the server scripts and tests by hand.
  for (const cmd of [
    'rustc --crate-name sim_switch --edition=2024 crates/ffu-server/tests/sim_switch.rs --test',
    path.join(other, 'rolling_deploy-0123456789abcdef'),
    path.join(tg, 'debug', 'deps', 'sim_switch-0123456789abcdef'),
    'bash tools/sim_switch.sh',
    'bash tools/rolling_deploy.sh',
    'cargo test -p ffu-server',
    'x --from target/deploy-base/release/ffu-server',
    'x --from target/sim-switch-b/release/ffu-server',
  ]) assert.deepEqual(await goes(cmd), [compat], cmd);
  // compat-base's own users keep it, and only it.
  for (const cmd of ['bash ./tools/check_snapshot_compat.sh HEAD~1', 'x --from target/compat-base/release/ffu-headless']) assert.deepEqual(await goes(cmd), servers, cmd);
  // What cannot be read keeps all three.
  for (const cmd of ['bash.exe', 'cargo.exe']) assert.deepEqual(await goes(cmd), [], cmd);
  // The name a removal gives a folder is judged as the folder's own; an unknown name waits for every user.
  const why = (name: string, cmd: string) => nestedTargetBusy(path.join(tg, name), [{ pid: 6, ppid: 1, cmd }], [], 60 * MIN, NOW, NOW - 61 * MIN);
  assert.equal(await why('compat-base.ffclean-1798042540182', 'bash tools/sim_switch.sh'), undefined);
  assert.match((await why('compat-base.ffclean-1798042540182', 'bash tools/check_snapshot_compat.sh'))!, /a script or test that uses it runs/);
  assert.match((await why('deploy-base.ffclean-1798042540182', 'bash tools/sim_switch.sh'))!, /a script or test that uses it runs/);
  for (const s of ['check_snapshot_compat', 'rolling_deploy']) assert.match((await why('another', `bash tools/${s}.sh`))!, /a script or test that uses it runs/);
});

test('w10356: a nested target a low pass leaves is said with the reason, once, beside its slot when that is kept too', async (t) => {
  const root = setup(t);
  const tg = target(root, 'slot1', 0);
  const n = nested(tg, 'compat-base', 61);
  const script = { pid: 6, ppid: 1, name: 'bash', cmd: 'bash tools/check_snapshot_compat.sh' };
  const said = async (o: Parameters<typeof plan>[1]) => ((await plan(root, { low: true, settings: ON, ...o })).held ?? []).filter((h) => /nested cargo target compat-base kept/.test(h.why));
  const beside = await said({ procs: [test_bin(tg), script] });
  assert.deepEqual(beside.map((h) => h.path), [tg]);
  assert.match(beside[0].why, /a script or test that uses it runs \(pid 6/);
  // Its slot has no line of its own: it gets one.
  assert.deepEqual((await said({ procs: [script] })).map((h) => h.path), [n]);
  assert.deepEqual(await said({ procs: [test_bin(tg)] }), [], 'nothing uses it: it goes');
  assert.deepEqual(await said({ low: false, procs: [test_bin(tg), script] }), [], 'a disk with room');
});

const LAUNCHD = { pid: 3, ppid: 1, name: 'launchd', cmd: '/sbin/launchd' };
const guard = (root: string) => ({ repo: path.join(root, 'repo'), home: path.join(root, 'home'), inUse: [], sandboxRoots: [], protect: [], keep: [], testRoot: root });

test('w10356: beside a sweep of the same target the nested ones join it, and each is asked about again right before it goes', async (t) => {
  const root = setup(t);
  const tg = unitTarget(root, 'slot1');
  const n = nested(tg, 'compat-base', 24 * 60);
  const swept = async () => {
    const p = await plan(root, { low: true, procs: [LAUNCHD], settings: ON });
    const it = p.items.find((i) => i.path === tg);
    assert.ok(it?.members && it.members.length > 1, JSON.stringify(p.items));
    assert.deepEqual(it.recheck, [n]);
    assert.ok(it.members.includes(n) && !it.members.some((m) => m.startsWith(n + path.sep)), 'whole, and no member inside another');
    assert.deepEqual(taken(root, p), [], 'not an item of its own as well');
    return it;
  };
  // Its script starts after the plan: the nested target stays, the rest of the sweep goes.
  const it = await swept();
  const units = it.members!.filter((m) => m !== n);
  const kept = await runCleanup([it], guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, async () => [], async () => [LAUNCHD, { pid: 6, ppid: 1, name: 'bash', cmd: 'bash tools/check_snapshot_compat.sh' }]));
  assert.ok(fs.existsSync(path.join(n, 'release', 'ffu-server')));
  assert.ok(units.every((m) => !fs.existsSync(m)));
  assert.match(kept.failed[0]!.why, /kept: since the plan: a script or test that uses it runs/);
  assert.doesNotMatch(kept.failed[0]!.why, /put back/, 'seen before the rename');
  assert.match(kept.removed[0]!.why ?? '', /kept after all: compat-base$/);
  // No such process: it goes with the sweep.
  const root2 = setup(t);
  const tg2 = unitTarget(root2, 'slot1');
  const n2 = nested(tg2, 'compat-base', 24 * 60);
  const p2 = await plan(root2, { low: true, procs: [LAUNCHD], settings: ON });
  const gone = await runCleanup(p2.items, guard(root2), ffuSlotBusyNow(root2, async () => [LAUNCHD], undefined, () => NOW, async () => []));
  assert.deepEqual([gone.failed, fs.existsSync(n2)], [[], false]);
});

test('w10356: a script that starts while a nested target is measured keeps it; a removal does not read as a write to the slot', async (t) => {
  const root = setup(t);
  const tg = target(root, 'slot1', 3);
  const n = nested(tg, 'deploy-base', 61);
  const before = fs.statSync(tg).mtimeMs;
  const item = { path: n, rule: 'ffu-slot-nested-target', why: 'x', base: path.dirname(tg) };
  // The list read first is clean; the one right before the rename shows the script.
  let reads = 0;
  const late = async () => (reads++ ? [LAUNCHD, { pid: 6, ppid: 1, name: 'bash', cmd: 'bash tools/rolling_deploy.sh' }] : [LAUNCHD]);
  const run = await runCleanup([item], guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, async () => [], late));
  assert.equal(reads, 2);
  assert.ok(fs.existsSync(n));
  assert.match(run.failed[0]!.why, /^kept: since the plan: a script/);
  assert.doesNotMatch(run.failed[0]!.why, /put back/, 'seen before the rename');
  const gone = await runCleanup([item], guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, async () => []));
  assert.deepEqual([gone.removed.length, gone.failed, fs.existsSync(n)], [1, [], false]);
  assert.ok(Math.abs(fs.statSync(tg).mtimeMs - before) < 5, "the slot's target keeps its own last write");
});

const SCRIPT = { pid: 6, ppid: 1, name: 'bash', cmd: 'bash tools/rolling_deploy.sh' };
const cleanCopies = (tg: string) => fs.readdirSync(tg).filter((n) => /\.ffclean-\d+$/.test(n));

test('w10356: a script that starts between the last look and the rename gets the folder back, alone or in a sweep', async (t) => {
  const root = setup(t);
  const tg = target(root, 'slot1', 3);
  const n = nested(tg, 'deploy-base', 61);
  const before = fs.statSync(tg).mtimeMs;
  const item = { path: n, rule: 'ffu-slot-nested-target', why: 'x', base: path.dirname(tg) };
  // In no list while the folder has its name, in the first one after.
  const renamed = async () => (fs.existsSync(n) ? [LAUNCHD] : [LAUNCHD, SCRIPT]);
  const run = await runCleanup([item], guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, async () => [], renamed));
  assert.deepEqual([run.removed, run.bytes], [[], 0]);
  assert.match(run.failed[0]!.why, /^kept: since the plan: a script.*put back after its rename/);
  assert.equal(fs.statSync(path.join(n, 'release', 'ffu-server')).size, 100);
  assert.deepEqual(cleanCopies(tg), []);
  assert.ok(Math.abs(fs.statSync(tg).mtimeMs - before) < 5, 'the look leaves no write on the slot');
  // A program started from it shows the new name after the rename; an unreadable list keeps it as well.
  const places = async () => cleanCopies(tg).map((c) => ({ pid: 9, exe: path.join(tg, c, 'release', 'ffu-server') }));
  const ran = await runCleanup([item], guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, places));
  assert.match(ran.failed[0]!.why, /a program runs from it.*put back/);
  const blind = await runCleanup([item], guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, async () => [], async () => (fs.existsSync(n) ? [LAUNCHD] : undefined)));
  assert.match(blind.failed[0]!.why, /could not be read.*put back/);
  assert.ok(fs.existsSync(path.join(n, 'release', 'ffu-server')));
  // The script made its own again meanwhile: both stay, as the renamed copy may be what it runs from.
  const remade = async () => {
    if (fs.existsSync(n)) return [LAUNCHD];
    fs.mkdirSync(n);
    fs.writeFileSync(path.join(n, 'mine'), '');
    return [LAUNCHD, SCRIPT];
  };
  const again = await runCleanup([item], guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, async () => [], remade));
  assert.match(again.failed[0]!.why, /renamed, not deleted: .*its folder was made again/);
  assert.deepEqual([again.removed, fs.readdirSync(n), cleanCopies(tg).length], [[], ['mine'], 1]);
  // As a member of a sweep of the whole target.
  const root2 = setup(t);
  const tg2 = unitTarget(root2, 'slot1');
  const n2 = nested(tg2, 'deploy-base', 24 * 60);
  const before2 = fs.statSync(tg2).mtimeMs;
  const p2 = await plan(root2, { low: true, procs: [LAUNCHD], settings: ON });
  const swept = await runCleanup(p2.items, guard(root2), ffuSlotBusyNow(root2, async () => [LAUNCHD], undefined, () => NOW, async () => [], async () => (fs.existsSync(n2) ? [LAUNCHD] : [LAUNCHD, SCRIPT])));
  assert.match(swept.failed[0]!.why, /put back after its rename/);
  assert.ok(fs.existsSync(path.join(n2, 'release', 'ffu-server')));
  assert.deepEqual(cleanCopies(tg2), []);
  assert.ok(Math.abs(fs.statSync(tg2).mtimeMs - before2) < 5, 'nor in a sweep');
});

test('w10356: a renamed copy an interrupted removal left is taken by a later low pass, tag or not', async (t) => {
  const root = setup(t);
  const tg = target(root, 'slot1', 0);
  const c = nested(tg, 'deploy-base.ffclean-1', 61);
  fs.rmSync(path.join(c, 'CACHEDIR.TAG'));
  fs.utimesSync(c, (NOW - 61 * MIN) / 1000, (NOW - 61 * MIN) / 1000);
  nested(tg, 'other.ffclean-1', 61);
  const p = await plan(root, { low: true, procs: [test_bin(tg)], settings: ON });
  assert.deepEqual(taken(root, p), ['ffu-sandboxes/slot1/target/deploy-base.ffclean-1']);
  await runCleanup(p.items.filter((i) => i.path === c), guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, async () => []));
  assert.ok(!fs.existsSync(c));
});

test('w10356: with nothing in daemon.json a low pass removes them, and off or warn there does not', async (t) => {
  for (const [cfg, left] of [[{}, false], [{ ffuNestedTargetMode: 'warn' }, true], [{ ffuNestedTargetMode: 'off' }, true], [{ ffuNestedTargetMode: 'On' }, true]] as const) {
    const root = setup(t);
    const tg = target(root, 'slot1', 0);
    const n = nested(tg, 'deploy-base', 61);
    const bin = path.join(tg, 'debug', 'deps', 'ffu_sim-1');
    fs.mkdirSync(path.dirname(bin), { recursive: true });
    fs.writeFileSync(bin, 'x');
    const { ffuNestedTargetMode } = runnerFirstSettings(cfg, 'darwin');
    const p = await plan(root, { low: true, procs: [test_bin(tg)], settings: { ffuNestedTargetMode } });
    await runCleanup(p.items, guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD, test_bin(tg)], undefined, () => NOW, async () => []));
    assert.deepEqual([fs.existsSync(n), fs.existsSync(bin)], [left, true], JSON.stringify(cfg));
  }
});

test('w10356: right before the removal it is checked again, by itself: a run elsewhere in the slot does not stop it, a use of it does', async (t) => {
  const root = setup(t);
  const tg = target(root, 'slot1', 0);
  const n = nested(tg, 'sim-switch-b', 61);
  const item = { path: n, rule: 'ffu-slot-nested-target', why: '', base: path.dirname(tg) };
  const check = (procs: { pid: number; ppid: number; name: string; cmd: string }[] | undefined) => ffuSlotBusyNow(root, async () => procs, undefined, () => NOW, async () => [])(item);
  assert.equal(await check([test_bin(tg)]), undefined);
  assert.match((await check([{ pid: 5, ppid: 1, name: 'bash', cmd: 'bash tools/sim_switch.sh' }]))!, /since the plan: a script or test that uses it runs/);
  assert.match((await check(undefined))!, /since the plan/);
  fs.writeFileSync(path.join(n, 'release', 'new'), '');
  assert.match((await check([test_bin(tg)]))!, /within its settle time/);
  // Half an hour old at the removal: still inside the hour.
  for (const p of ['release/new', 'release', '.']) fs.utimesSync(path.join(n, p), (NOW - 30 * MIN) / 1000, (NOW - 30 * MIN) / 1000);
  const run = await runCleanup([item], guard(root), ffuSlotBusyNow(root, async () => [LAUNCHD], undefined, () => NOW, async () => []));
  assert.match(run.failed[0]!.why, /within its settle time/);
  assert.doesNotMatch(run.failed[0]!.why, /put back/);
  assert.ok(fs.existsSync(path.join(n, 'release', 'new')));
  // A link inside it keeps it (the removal would follow a junction on Windows).
  const links = runnerTargetLinksNow(root);
  assert.equal(await links(item), undefined);
  fs.symlinkSync(os.tmpdir(), path.join(n, 'out'), 'junction');
  assert.match((await links(item))!, /link or junction/);
});

test('w10356: the switch: on everywhere, daemon.json wins, a mistyped value only lists, and the start line says it', () => {
  const mode = (cfg: object, p: NodeJS.Platform) => runnerFirstSettings(cfg, p).ffuNestedTargetMode;
  assert.deepEqual([mode({}, 'darwin'), mode({}, 'win32'), mode({}, 'linux')], ['on', 'on', 'on']);
  assert.equal(mode({ ffuNestedTargetMode: 'off' }, 'darwin'), 'off');
  assert.equal(mode({ ffuNestedTargetMode: 'on' }, 'win32'), 'on');
  assert.equal(mode({ ffuNestedTargetMode: 'of' }, 'darwin'), 'warn', 'a mistyped way back removes nothing');
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.ffuNestedTargetMode, 'warn', 'a caller that says nothing removes nothing');
  assert.match(ffuNestedTargetModeLine({ ffuNestedTargetMode: 'off' }, 'darwin'), /: off \(daemon\.json ffuNestedTargetMode\)/);
  assert.match(ffuNestedTargetModeLine({}, 'darwin'), /: on \(the default\)/);
});

test("w11763: a worker's temp folder is told below the tests' own folder, wherever that lies; without one, anywhere in the path", async (t) => {
  // As when a worker runs this file: everything lies in its ffa-<session> folder.
  const root = path.join(setup(t), 'ffa-0a1b2c3d', 'install');
  const worker = path.join(root, 'tmp', 'ffa-4e5f6a7b');
  // A folder is asked about again right before it goes, under any rule, only when it lies in a worker's temp folder.
  const asked = async (dir: string, testRoot?: string) => {
    fs.mkdirSync(dir, { recursive: true });
    let asks = 0;
    const run = await runCleanup([{ path: dir, rule: 'x', why: 'x' }], { ...guard(root), testRoot }, async () => (asks++, undefined));
    assert.deepEqual([run.removed.length, run.failed, fs.existsSync(dir)], [1, [], false]);
    return asks;
  };
  const plain = await asked(path.join(root, 'cache'), root);
  assert.ok((await asked(path.join(worker, 'cache'), root)) > plain, "a worker's folder below the tests' folder");
  assert.ok((await asked(path.join(root, 'cache'))) > plain, 'no testRoot, as in the daemon: the whole path counts');
  assert.ok((await asked(path.join(root, 'cache'), path.join(root, 'elsewhere'))) > plain, 'a path outside testRoot is judged whole');
});
