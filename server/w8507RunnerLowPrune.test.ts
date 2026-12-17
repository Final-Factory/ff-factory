import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCleanup, type CleanupGuard, type CleanupItem } from './cleanup.ts';
import { INSTALL_LEFTOVER_DEFAULTS, installLeftoverSettings, planInstallLeftovers, runnerBusyNow, runnerFirstSettings, type InstallLeftoverSettings, type ProcLite } from './installLeftovers.ts';
import { writeCargoUnit, type FakeUnit } from './cargoGraphFixture.ts';

/**
 * w8507: a low pass that is not critical prunes an idle FFU runner's cargo target (its stale units) instead of taking the whole
 * job folder; only below the critical line (or with daemon.json runnerLowMode "whole") does the whole job folder go. On
 * LothDesktop the low passes took a runner's job folder about 16 times in 29 h (2026-12-05/06), and each next job checked out
 * afresh and built cold (503 sccache misses against 12 or 13 on runners that kept theirs). lothsahn, 2026-12-06: "Prune only
 * stale build parts; delete the whole workspace only when critical."
 */

const HOUR = 3_600_000;
const NOW = Date.now();

function install(t: { after: (fn: () => void) => void }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8507-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  return root;
}

const listener = (root: string, pid: number): ProcLite => ({ pid, ppid: 1, cmd: `"${path.join(root, 'ffu-runners', 'r1', 'bin', 'Runner.Listener.exe')}" run` });
const worker = (root: string, pid: number, ppid: number): ProcLite => ({ pid, ppid, cmd: `"${path.join(root, 'ffu-runners', 'r1', 'bin', 'Runner.Worker.exe')}" spawnclient 1 2` });
const idleLog = (at: number) => `[${new Date(at).toISOString().slice(0, 19).replace('T', ' ')}Z INFO JobDispatcher] WRITE LINE: x: Listening for Jobs\n`;
const rel = (root: string, p: string) => path.relative(root, p).split(path.sep).join('/');
const runnerOf = (root: string) => path.join(root, 'ffu-runners', 'r1');
const unit = (name: string, n: number, ageH: number, o: Partial<FakeUnit> = {}): FakeUnit => ({ name, hash: n.toString(16).padStart(16, '0'), fp: 0x1234567890abcdefn + BigInt(n), ageH, ...o });
const H = { serde: '0000000000000001', glam: '0000000000000002', simNow: '0000000000000003', simOld: '0000000000000004' };

/** Runner r1's job folder with a cargo target: live units (ffu_sim built 2 h ago, the serde it uses) and stale ones, all settled. */
function world(root: string) {
  const target = path.join(runnerOf(root), '_work', 'ffu', 'ffu', 'target');
  const serde = unit('serde', 1, 24 * 6);
  const glam = unit('glam', 2, 24 * 4);
  const simNow = unit('ffu_sim', 3, 2, { deps: [serde], workspace: true });
  const simOld = unit('ffu_sim', 4, 24 * 4, { deps: [glam, serde], workspace: true });
  for (const u of [serde, glam, simNow, simOld]) writeCargoUnit(target, u, NOW);
  fs.mkdirSync(path.join(runnerOf(root), 'bin'), { recursive: true });
  fs.writeFileSync(path.join(runnerOf(root), '_work', 'ffu', 'ffu', 'Cargo.toml'), '[workspace]\n');
  fs.utimesSync(path.join(runnerOf(root), '_work', 'ffu', 'ffu', 'Cargo.toml'), (NOW - 2 * HOUR) / 1000, (NOW - 2 * HOUR) / 1000);
  ageDirs(path.join(runnerOf(root), '_work', 'ffu'), 2);
  return { target };
}

/** Everything under `dir` last written `ageH` hours ago: the job folder settled, as a whole-folder take needs. */
function ageAll(dir: string, ageH: number) {
  const at = (NOW - ageH * HOUR) / 1000;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) ageAll(path.join(dir, e.name), ageH);
    else fs.utimesSync(path.join(dir, e.name), at, at);
  }
  fs.utimesSync(dir, at, at);
}

/** Every folder under `dir` (and `dir`) last written `ageH` hours ago; the unit files keep their own ages (the sweep reads them). */
function ageDirs(dir: string, ageH: number) {
  const at = (NOW - ageH * HOUR) / 1000;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) if (e.isDirectory()) ageDirs(path.join(dir, e.name), ageH);
  fs.utimesSync(dir, at, at);
}

async function plan(root: string, o: { low?: boolean; critical?: boolean; settings?: InstallLeftoverSettings; procs?: ProcLite[]; scope?: 'ffu-slots' } = {}) {
  return planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [],
    guard: { keep: [path.join(root, 'sandboxes'), path.join(root, 'repo')], inUse: [], home: path.join(root, 'home') },
    procs: o.procs ?? [listener(root, 100)],
    settings: o.settings ?? installLeftoverSettings({}),
    now: NOW,
    localWork: async () => false,
    low: o.low ?? true,
    ...(o.critical ? { critical: true } : {}),
    heldMinBytes: 0,
    alive: () => true,
    runnerLog: () => idleLog(NOW - HOUR),
    ...(o.scope ? { scope: o.scope } : {}),
  });
}

const runnerRows = (root: string, p: { items: CleanupItem[] }) => p.items.filter((i) => /^ffu-runner/.test(i.rule)).map((i) => `${i.rule} ${rel(root, i.path)}`);
const hashesOf = (paths: string[]) => [...new Set(paths.map((p) => /-([0-9a-f]{16})/.exec(path.basename(p))![1]))].sort();

test('w8507: the defaults prune at 1 h; daemon.json runnerLowMode "whole" switches back, anything else keeps prune', () => {
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.runnerLowMode, 'prune');
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.runnerLowKeepHours, 1);
  assert.equal(runnerFirstSettings({}).runnerLowMode, 'prune');
  assert.equal(runnerFirstSettings({ runnerLowMode: 'whole' }).runnerLowMode, 'whole');
  assert.equal(runnerFirstSettings({ runnerLowMode: 'nope' }).runnerLowMode, 'prune');
});

for (const scope of [undefined, 'ffu-slots'] as const) {
  const step = scope ? 'the low first step' : 'the regular low step';
  test(`w8507: ${step} above the critical line prunes the runner target's stale units and keeps the job folder`, async (t) => {
    const root = install(t);
    const w = world(root);
    const p = await plan(root, { scope });
    assert.deepEqual(runnerRows(root, p), ['ffu-runner-target ffu-runners/r1/_work/ffu/ffu/target']);
    const it = p.items.find((i) => i.rule === 'ffu-runner-target')!;
    assert.equal(it.runner, runnerOf(root), 'the runner rides the item for the busy re-check');
    assert.deepEqual(hashesOf(it.members ?? []), [H.glam, H.simOld].sort(), 'the old sim build and the glam only it used; serde and the new sim stay');
    assert.match(it.why, /no workspace build of the last 1 h uses; 2 of 4 units stay/);

    const guard: CleanupGuard = { keep: [path.join(root, 'repo')], inUse: [], home: path.join(root, 'home') };
    const run = await runCleanup(p.items.filter((i) => i.rule === 'ffu-runner-target'), guard, runnerBusyNow(async () => [listener(root, 100)], () => NOW, () => idleLog(NOW - HOUR)));
    assert.equal(run.failed.length, 0, JSON.stringify(run.failed));
    const deps = path.join(w.target, 'debug', 'deps');
    assert.ok(fs.existsSync(path.join(deps, `libffu_sim-${H.simNow}.rlib`)) && fs.existsSync(path.join(deps, `libserde-${H.serde}.rlib`)), 'the live units stay');
    assert.ok(!fs.existsSync(path.join(deps, `libglam-${H.glam}.rlib`)), 'the stale ones go');
    assert.ok(fs.existsSync(path.join(runnerOf(root), '_work', 'ffu', 'ffu', 'Cargo.toml')), 'the checkout stays: no fresh clone next job');
  });

  test(`w8507: ${step} below the critical line, or with runnerLowMode whole, takes the whole job folder as before`, async (t) => {
    const root = install(t);
    world(root);
    ageAll(path.join(runnerOf(root), '_work', 'ffu'), 2);
    assert.deepEqual(runnerRows(root, await plan(root, { scope, critical: true })), ['ffu-runner-work ffu-runners/r1/_work/ffu']);
    assert.deepEqual(runnerRows(root, await plan(root, { scope, settings: runnerFirstSettings({ runnerLowMode: 'whole' }) })), ['ffu-runner-work ffu-runners/r1/_work/ffu']);
  });

  test(`w8507: ${step}: a runner running a job keeps everything`, async (t) => {
    const root = install(t);
    world(root);
    assert.deepEqual(runnerRows(root, await plan(root, { scope, procs: [listener(root, 100), worker(root, 101, 100)] })), []);
  });
}

test('w8507: the low first step in runnerFirstMode warn lists the prune and plans nothing', async (t) => {
  const root = install(t);
  world(root);
  const p = await plan(root, { scope: 'ffu-slots', settings: runnerFirstSettings({ runnerFirstMode: 'warn' }) });
  assert.deepEqual(runnerRows(root, p), []);
  assert.deepEqual(
    (p.listed ?? []).filter((l) => l.why.startsWith('warn-only (runnerFirstMode warn, w8507)')).map((l) => rel(root, l.path)),
    ['ffu-runners/r1/_work/ffu/ffu/target'],
  );
});

test('w8507: a pass that is not low still leaves a job folder written hours ago alone (runnerTargetMode off)', async (t) => {
  const root = install(t);
  world(root);
  assert.deepEqual(runnerRows(root, await plan(root, { low: false, settings: installLeftoverSettings({ runnerTargetMode: 'off' }) })), []);
});
