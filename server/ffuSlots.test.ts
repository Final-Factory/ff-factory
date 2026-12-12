import './testLocalRemotes.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { FFU_SERVER_GROUP, FFU_SLOTS_DEFAULT_MAX, ffuServerExes, ffuSlotMain, readSlotState, slotCargoHome, slotFree, realFfuSlotDeps, slotBin, slotGitEnv, slotCheckout, slotTarget, takeSlot, releaseSlot, sweepSlots, slotsReport, runFfuSlotSweep, FFU_SLOT_WAIT_GRACE_MS, FFU_SLOT_IDLE_MS, FFU_SLOT_CONTENDED_IDLE_MS, FFU_SLOT_CONTENDED_WAIT_MS, FREED_FRESH_MS, namesPath, slotInUse, FFU_SLOTS_PER_WORKER, RESCUE_GIT_IDENTITY, RESCUE_RETRY_MS, rescueIdentity, setAside, fileBusy, takeSlotWaiting, slotRunnerNode, slotRunnerProblem, cargoConfigRunnerNode, writeSlotCargoConfig, crlfCopies, sessionPriority, keptUpstream, slotBranchName, type FfuSlotDeps } from '../machine/ffuSlots.ts';
import type { CleanupGuard } from './cleanup.ts';
import { installLeftoverSettings, planInstallLeftovers, type ProcLite } from './installLeftovers.ts';
import { writeCargoUnit, type FakeUnit } from './cargoGraphFixture.ts';
import type { ProcPlace } from './procPlaces.ts';
import { busySlotsOf } from '../machine/ffuBusyRetry.ts';
import { FfuSlotAutoSweep, staleSlotsOf } from '../machine/ffuSlotAutoSweep.ts';
import { priorityRank } from '../shared/types.ts';
import { configText } from '../machine/slotRepo.ts';

/**
 * w3764: ffu slots, per-machine ffu worktrees with warm cargo targets (machine/ffuSlots.ts), and the clean-up rule for their
 * targets (server/installLeftovers.ts, ffu-slot-target). The leases run real git against a local "origin".
 */

// w5991: no automatic gc or maintenance in the fixture repositories: every fetch and commit started a detached
// `git maintenance run --auto` (61 git processes in this file), which only made the run slower on a busy machine.
{
  const n = Number(process.env.GIT_CONFIG_COUNT ?? 0) || 0;
  [['maintenance.auto', 'false'], ['gc.auto', '0']].forEach(([k, v], i) => {
    process.env[`GIT_CONFIG_KEY_${n + i}`] = k;
    process.env[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  process.env.GIT_CONFIG_COUNT = String(n + 2);
}

const NOW = Date.now();
const HOUR = 3_600_000;

/** The tests' own git is no worker's: no FF_SESSION_ID, so the slot hooks (w6038) check nothing. */
const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FF_SESSION_ID'));

function git(args: string[], cwd?: string) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** An install folder and an "origin" ffu repo with main and a branch `feat`. */
function world(t: { after: (fn: () => void) => void }) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w3764-'));
  t.after(() => fs.rmSync(base, { recursive: true, force: true, maxRetries: 5 }));
  const work = path.join(base, 'src');
  fs.mkdirSync(work);
  git(['init', '-q', '-b', 'main'], work);
  git(['config', 'user.email', 't@example.com'], work);
  git(['config', 'user.name', 't'], work);
  fs.writeFileSync(path.join(work, 'Cargo.toml'), '[workspace]\n');
  git(['add', '.'], work);
  git(['commit', '-qm', 'one'], work);
  git(['checkout', '-qb', 'feat'], work);
  fs.writeFileSync(path.join(work, 'feat.rs'), '// feat\n');
  git(['add', '.'], work);
  git(['commit', '-qm', 'feat'], work);
  git(['checkout', '-q', 'main'], work);
  const remote = path.join(base, 'origin.git');
  git(['clone', '-q', '--bare', work, remote]);
  const root = path.join(base, 'install');
  fs.mkdirSync(root);
  return { root, remote };
}

function deps(root: string, session: string, o: { live?: string[]; max?: number; freeGB?: number; factsAt?: number } = {}): FfuSlotDeps & { out: string[]; said: string[] } {
  const out: string[] = [];
  const said: string[] = [];
  const real = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: session });
  return {
    ...real,
    procs: undefined, // w8597: the machine's process list is not read; a test that needs it sets its own
    partialView: undefined, // w8597: a whole view unless a test says otherwise (this worker itself runs at Low)
    max: o.max ?? 2,
    facts: { at: new Date(o.factsAt ?? NOW).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: o.live ?? [session], resumable: [], open: [], closed: [] } as FfuSlotDeps['facts'],
    freeGB: () => o.freeGB ?? 500,
    write: (s) => void out.push(s),
    say: (s) => void said.push(s),
    out,
    said,
  };
}

test('w3764: a worker takes a slot on its branch, keeps it, and the next worker gets the warm one once it is released', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  const id = takeSlot(a, { branch: 'feat', remote });
  assert.equal(id, 'slot1');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, id), 'feat.rs')), 'the checkout is on origin/feat');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], slotCheckout(root, id)), 'feat');
  assert.equal(takeSlot(a, { remote }), 'slot1', 'a worker keeps the slot it holds');
  // w4258: a cargo run in the checkout without CARGO_TARGET_DIR still builds in the slot's target.
  const cfg = fs.readFileSync(path.join(root, 'ffu-sandboxes', 'slot1', '.cargo', 'config.toml'), 'utf8');
  assert.match(cfg, /^\[build\]$/m);
  assert.match(cfg, /^incremental = false$/m, 'w5499: a slot builds with incremental off, as ffu CI does');
  assert.ok(cfg.includes(`target-dir = ${JSON.stringify(slotTarget(root, id).split(path.sep).join('/'))}`), cfg);
  // w7904: binaries run through the slot's own copy of FF Factory's test runner, on the node FF Factory runs.
  const runner = path.join(root, 'ffu-sandboxes', 'slot1', '.cargo', 'ffu-test-runner.ts');
  assert.ok(fs.readFileSync(runner, 'utf8').includes('FF_TEST_HISTORY_DIR'), 'the runner is copied into the slot');
  // w7946: on the workers' node (slotRunnerNode): this temp root has no tools/node, so on Windows the slot has no runner.
  const want = slotRunnerNode(root);
  if (want) assert.ok(cfg.includes(`runner = [${JSON.stringify(want.split(path.sep).join('/'))}, ${JSON.stringify(runner.split(path.sep).join('/'))}]`), cfg);
  else assert.doesNotMatch(cfg, /^runner/m, cfg);
  fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
  fs.writeFileSync(path.join(slotTarget(root, id), 'debug', 'warm.rlib'), 'x');

  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2', 'a running holder keeps slot1: the next worker gets a new slot');

  assert.deepEqual(releaseSlot(a), ['slot1']);
  const c = deps(root, 'cccc3333', { live: ['bbbb2222', 'cccc3333'] });
  assert.equal(takeSlot(c, { remote }), 'slot1', 'the released slot, used last, before a new one');
  assert.ok(fs.existsSync(path.join(slotTarget(root, 'slot1'), 'debug', 'warm.rlib')), 'its cargo target stays warm');
  assert.ok(!fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'feat.rs')), 'no branch asked: detached at origin/main');
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.holder, 'cccc3333');
});

test("w3764: a stopped holder's slot frees itself when its work is pushed, and with work stays its own through a short wait; all slots held answers exit 4 (w5885)", (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { branch: 'feat', remote });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  // w9027: facts written after aaaa1111's take, which no longer list it running (facts older than a take say nothing of it)
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'], max: 1, factsAt: Date.now() });
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], { ...b, git: b.git }), 4, 'the only slot holds a stopped worker\'s uncommitted work');
  assert.match(b.said.join(''), /uncommitted change/);
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), 'its work is untouched');

  fs.rmSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'));
  // A fresh facts file is required to call a holder stopped: without one, every other holder counts as running.
  const stale = deps(root, 'bbbb2222', { live: ['bbbb2222'], max: 1, factsAt: NOW - 2 * HOUR });
  assert.throws(() => takeSlot(stale, { remote }), /all 1 ffu slots are held/);
  assert.equal(takeSlot(b, { remote }), 'slot1', 'stopped holder, nothing unpushed: the slot is free');
});

test("w5991: ffu-slot's own git runs no hook but on a push, and keeps the caller's config entries", () => {
  const env = { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' };
  const e = slotGitEnv(['-C', 'x', 'checkout', '--quiet', 'feat'], env);
  assert.equal(e.GIT_CONFIG_COUNT, '2');
  assert.equal(e.GIT_CONFIG_KEY_0, 'a.b');
  assert.equal(e.GIT_CONFIG_KEY_1, 'core.hooksPath');
  assert.ok(fs.statSync(e.GIT_CONFIG_VALUE_1 ?? '').isFile(), 'a regular file: git finds no hook there');
  assert.equal(slotGitEnv(['push', '--quiet', 'origin', 'x'], env), env, "a push keeps git-lfs's pre-push");
});

test('w3764: no new slot below the free-disk floor, and take prints the lines eval runs', (t) => {
  const { root, remote } = world(t);
  const low = deps(root, 'aaaa1111', { freeGB: 10 });
  assert.throws(() => takeSlot(low, { remote }), /not made with 10 GB free/);
  const ok = deps(root, 'aaaa1111');
  // ffuSlotMain takes the default remote: point the shared clone at the local one first.
  takeSlot(ok, { remote });
  assert.equal(ffuSlotMain(['take'], ok), 0);
  const lines = ok.out.join('');
  assert.match(lines, /^export FFU_SLOT='slot1'$/m);
  assert.match(lines, /^export CARGO_TARGET_DIR='.*ffu-sandboxes\/slot1\/target'$/m);
  assert.match(lines, /^export CARGO_INCREMENTAL=0$/m);
  // w5501: the machine's cargo home inside the root, where a fenced worker can fetch a new crate.
  assert.match(lines, /^export CARGO_HOME='.*\/cache\/cargo'$/m);
  assert.match(lines, /^cd '.*ffu-sandboxes\/slot1\/ffu'$/m);
  // w5947: an agent outside the fences (the daemon set MEDIUM_AGENT_VAR) keeps its own CARGO_HOME, never the workers' one.
  for (const medium of ['warn', 'on'] as const) {
    for (const cmd of ['take', 'where']) {
      const m = Object.assign(deps(root, 'aaaa1111'), { medium });
      ffuSlotMain([cmd], m);
      assert.doesNotMatch(m.out.join(''), /CARGO_HOME/, `${medium} ${cmd}`);
    }
  }
  assert.equal(slotCargoHome({ cargoHome: '/w/cache/cargo', medium: 'warn' }), undefined);
  assert.equal(slotCargoHome({ cargoHome: '/w/cache/cargo' }), '/w/cache/cargo');
});

// ---- the clean-up rule

const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';

function target(root: string, slot: string, ageH: number, incBytes = 10, depsBytes = 10) {
  const t = path.join(root, 'ffu-sandboxes', slot, 'target');
  const put = (rel: string, n: number) => {
    const f = path.join(t, ...rel.split('/'));
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, Buffer.alloc(n));
  };
  put('CACHEDIR.TAG', 0);
  fs.writeFileSync(path.join(t, 'CACHEDIR.TAG'), TAG);
  put('debug/incremental/a/b.bin', incBytes);
  put('debug/deps/x.rlib', depsBytes);
  fs.mkdirSync(path.join(root, 'ffu-sandboxes', slot, 'ffu'), { recursive: true });
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', slot, 'ffu', 'Cargo.toml'), '');
  const at = (NOW - ageH * HOUR) / 1000;
  const walk = (p: string) => {
    if (fs.statSync(p).isDirectory()) for (const e of fs.readdirSync(p)) walk(path.join(p, e));
    fs.utimesSync(p, at, at);
  };
  walk(path.join(root, 'ffu-sandboxes', slot));
  return t;
}

async function plan(root: string, o: { low?: boolean; critical?: boolean; procs?: ProcLite[]; places?: ProcPlace[]; inUse?: string[]; settings?: Record<string, unknown>; scope?: 'cargo-cap' | 'ffu-slots' | 'ffu-slots-sweep' | 'ffu-busy-retry'; slots?: string[] } = {}) {
  const guard: CleanupGuard = { keep: [path.join(root, 'sandboxes')], inUse: o.inUse ?? [], home: path.join(root, 'home') };
  return planInstallLeftovers({
    root,
    sandboxes: [],
    tempRoots: [path.join(root, 'tmp')],
    guard,
    procs: o.procs ?? [],
    places: o.places ?? [],
    settings: installLeftoverSettings(o.settings ?? {}),
    now: NOW,
    localWork: async () => false,
    low: o.low,
    ...(o.critical ? { critical: true } : {}),
    heldMinBytes: 0,
    alive: () => true,
    runnerLog: () => undefined,
    ...(o.scope ? { scope: o.scope } : {}),
    ...(o.slots ? { slots: o.slots } : {}),
  });
}

const rel = (root: string, p: string) => path.relative(root, p).split(path.sep).join('/');
const ffuItems = (root: string, p: { items: { path: string; rule: string }[] }) => p.items.filter((i) => i.rule === 'ffu-slot-target').map((i) => rel(root, i.path)).sort();

test("w3764: a slot's warm target stays on a normal pass; one idle a week with no live holder goes whole; the checkout never", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w3764c-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 2);
  target(root, 'slot2', 8 * 24);
  target(root, 'slot3', 8 * 24);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot3', holder: 'live0001' }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0001')] });
  // w5499: slots build with incremental off, so an incremental cache no build wrote for the settle time goes, held or not.
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target/debug/incremental', 'ffu-sandboxes/slot2/target', 'ffu-sandboxes/slot3/target/debug/incremental'], 'slot1 is recent and slot3 held by a running worker: both stay warm but for their idle incremental cache');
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

/** A slot target with a current build (ffu_sim and its test, an hour old) and one from four days ago that nothing current uses. */
function unitTarget(root: string, slot: string, oldAgeH = 24 * 4) {
  const t = path.join(root, 'ffu-sandboxes', slot, 'target');
  fs.mkdirSync(path.join(root, 'ffu-sandboxes', slot, 'ffu'), { recursive: true });
  const serde: FakeUnit = { name: 'serde', hash: '1111111111111111', fp: 18_000_000_000_000_000_001n, ageH: 24 * 6 };
  const glam: FakeUnit = { name: 'glam', hash: '2222222222222222', fp: 17_000_000_000_000_000_003n, ageH: oldAgeH, bytes: 4000 };
  const simNow: FakeUnit = { name: 'ffu_sim', hash: '3333333333333333', fp: 16_000_000_000_000_000_005n, deps: [serde], workspace: true, ageH: 1 };
  const simOld: FakeUnit = { name: 'ffu_sim', hash: '4444444444444444', fp: 15_000_000_000_000_000_007n, deps: [glam, serde], workspace: true, ageH: oldAgeH, bytes: 4000 };
  const testNow: FakeUnit = { name: 'golden', hash: '5555555555555555', fp: 14_000_000_000_000_000_009n, deps: [simNow], workspace: true, ageH: 1 };
  for (const u of [serde, glam, simNow, simOld, testNow]) writeCargoUnit(t, u, NOW);
  for (const d of [path.join(t, 'CACHEDIR.TAG'), t, path.join(t, 'debug'), ...['deps', '.fingerprint'].map((x) => path.join(t, 'debug', x))]) fs.utimesSync(d, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  return t;
}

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

/**
 * w6240, the biscuit case (2026-11-27T00:23:32Z, ffu slot4): `cargo test --workspace --all-features --locked --no-run`, then
 * `python3 tools/run_tests_parallel.py` in the checkout over the built test binaries. Cargo rewrote only the units that changed
 * (here ffu_sim, 20 min ago, past the settle time); the alarms test binary was current but three hours old, and a pass over
 * the cap narrowed the window to 15 min, which took it.
 */
function biscuitTarget(root: string) {
  const tg = unitTarget(root, 'slot4');
  const sim: FakeUnit = { name: 'ffu_sim', hash: '7777777777777777', fp: 12_000_000_000_000_000_013n, workspace: true, ageH: 0.33 };
  const alarms: FakeUnit = { name: 'alarms', hash: 'bdd02d47710ae4cf', fp: 11_000_000_000_000_000_015n, deps: [sim], workspace: true, ageH: 3 };
  const alarmsOld: FakeUnit = { name: 'alarms', hash: 'a0a0a0a0a0a0a0a0', fp: 10_000_000_000_000_000_017n, workspace: true, ageH: 24 * 4 };
  for (const u of [sim, alarms, alarmsOld]) writeCargoUnit(tg, u, NOW);
  // the test binary cargo links: `<name>-<hash>` with its exec bit, `.exe` on Windows (where Node shows no exec bit; w6475)
  const exe = (name: string, ageH: number) => {
    const f = path.join(tg, 'debug', 'deps', process.platform === 'win32' ? `${name}.exe` : name);
    fs.writeFileSync(f, Buffer.alloc(500));
    fs.chmodSync(f, 0o755);
    fs.utimesSync(f, (NOW - ageH * HOUR) / 1000, (NOW - ageH * HOUR) / 1000);
    return f;
  };
  const fresh = exe('alarms-bdd02d47710ae4cf', 3);
  const old = exe('alarms-a0a0a0a0a0a0a0a0', 24 * 4);
  for (const d of [tg, path.join(tg, 'debug'), ...['deps', '.fingerprint'].map((x) => path.join(tg, 'debug', x))]) fs.utimesSync(d, (NOW - 0.33 * HOUR) / 1000, (NOW - 0.33 * HOUR) / 1000);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot4', holder: '5d11b00b' }] }));
  return { tg, fresh, old, checkout: path.join(root, 'ffu-sandboxes', 'slot4', 'ffu'), inUse: [path.join(root, 'tmp', 'ffa-5d11b00b')] };
}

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

test('w5499: an incremental cache a build wrote within the settle time stays; an idle one of a held slot goes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w5499i-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 2);
  const fresh = (NOW - 5 * 60_000) / 1000;
  fs.utimesSync(path.join(target(root, 'slot2', 2), 'debug', 'incremental'), fresh, fresh);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0001' }, { id: 'slot2', holder: 'live0001' }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0001')] });
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target/debug/incremental'], "slot2's incremental cache was written 5 min ago (a worker's CARGO_INCREMENTAL=1 loop): kept");
  assert.match(p.items.find((i) => i.rule === 'ffu-slot-target')!.why, /incremental off, as ffu CI does \(w5499\)/);
});

/** unitTarget plus an idle incremental cache of the live sim (two hours untouched), `incBytes` big. */
function unitTargetWithIncremental(root: string, slot: string, incBytes: number) {
  const t = unitTarget(root, slot, 4);
  const s = path.join(t, 'debug', 'incremental', 'ffu_sim-3333333333333333', 's-abc');
  fs.mkdirSync(s, { recursive: true });
  fs.writeFileSync(path.join(s, 'dep-graph.bin'), Buffer.alloc(incBytes));
  const old = (NOW - 2 * HOUR) / 1000;
  for (const d of [path.join(s, 'dep-graph.bin'), s, path.dirname(s), path.dirname(path.dirname(s))]) fs.utimesSync(d, old, old);
  for (const d of [t, path.join(t, 'debug')]) fs.utimesSync(d, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  return t;
}

const sweptHashes = (it: { members?: string[] } | undefined) => [...new Set((it?.members ?? []).map((m) => /-([0-9a-f]{16})/.exec(path.basename(m))?.[1]).filter(Boolean))].sort();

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

// ---- w5885: stale holders give their slot up, their work saved first; a worker with no slot waits

type Owners = NonNullable<NonNullable<FfuSlotDeps['facts']>['owners']>;

/** Worker `session` at `at` ms, with the portal's owners (absent: the portal never said). */
function at(root: string, session: string, when: number, o: { live?: string[]; owners?: Owners; max?: number } = {}) {
  const d = deps(root, session, { live: o.live, max: o.max ?? 1, factsAt: when });
  d.now = () => when;
  if (o.owners) Object.assign(d.facts!, { owners: o.owners });
  return d;
}
const own = (status: string): Owners[string] => ({ requests: [{ id: 'w1', status, with: true }] });
/** Date a slot's git files and target to NOW, as if nothing touched it since the take (the git steps above take real minutes). */
function settle(root: string, id: string) {
  const wt = slotCheckout(root, id);
  // w5616: a slot clone's git folder is its .git folder; a worktree's .git file names one in the shared clone
  const dot = path.join(wt, '.git');
  const gd = fs.statSync(dot).isDirectory() ? dot : path.resolve(wt, fs.readFileSync(dot, 'utf8').replace(/^gitdir:\s*/, '').trim());
  const t = NOW / 1000;
  for (const f of ['index', 'HEAD', path.join('logs', 'HEAD')]) if (fs.existsSync(path.join(gd, f))) fs.utimesSync(path.join(gd, f), t, t);
  for (const prof of ['debug', 'release', 'bench']) for (const sub of ['', '.fingerprint', 'deps', 'build', 'incremental']) if (fs.existsSync(path.join(slotTarget(root, id), prof, sub))) fs.utimesSync(path.join(slotTarget(root, id), prof, sub), t, t);
}

test('w9027: a take never frees a slot taken after the facts it judges by: two takes 3 s apart get two slots', (t) => {
  // biscuit, 2026-12-12: 30177eae (w8839) took slot1 at 08:04:34Z as a session the portal's owners did not list yet, and
  // e5576da7 (w8837) took slot1 too at 08:04:37Z ("held by 30177eae, which is on no open request, and its work is pushed").
  const { root, remote } = world(t);
  const ownersAt = new Date(NOW - 60_000).toISOString();
  const a = at(root, 'aaaa1111', NOW, { max: 2, live: [], owners: {} });
  Object.assign(a.facts!, { ownersAt });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  settle(root, 'slot1');
  const b = at(root, 'bbbb2222', NOW + 3_000, { max: 2, live: ['bbbb2222'], owners: { bbbb2222: own('active') } });
  Object.assign(b.facts!, { at: new Date(NOW - 1_000).toISOString(), ownersAt });
  assert.equal(takeSlot(b, { branch: 'main', remote }), 'slot2', 'slot1 is still aaaa1111\'s: the facts predate its take');
  const st = readSlotState(root);
  assert.deepEqual(st.slots.map((s) => [s.id, s.holder]), [['slot1', 'aaaa1111'], ['slot2', 'bbbb2222']]);
  assert.match(slotFree(b, st.slots[0]).why, /held by aaaa1111, which runs/);
  // Once the portal's owners are newer than the take and still list no request of it, it is finished as before.
  const c = at(root, 'cccc3333', NOW + 120_000, { max: 2, live: ['aaaa1111', 'cccc3333'], owners: { cccc3333: own('active') } });
  assert.match(slotFree(c, readSlotState(root).slots[0]).why, /held by aaaa1111, which is on no open request/);
});

test('w5885: a finished holder loses its slot at once; its uncommitted work is committed onto a pushed rescue branch and it is told', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  const b = at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { bbbb2222: own('active') } });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1', 'aaaa1111 is on no open request: finished, even while its process still runs');
  assert.ok(!fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), 'the checkout is reset for the new holder');
  const r = readSlotState(root).rescues?.[0];
  assert.ok(r && r.holder === 'aaaa1111' && r.pushed && r.from === 'feat', JSON.stringify(r));
  assert.match(r.branch, /^rescue\/ffu-slot\/slot1-aaaa1111-[0-9a-f]{8}$/);
  assert.equal(git(['show', `${r.branch}:wip.rs`], remote), '// not committed', 'the work is on origin');
  assert.match(b.said.join(''), /saved aaaa1111's work in slot1 .* pushed to origin/);
  const a = at(root, 'aaaa1111', NOW + 120_000, { live: ['aaaa1111', 'bbbb2222'], owners: { aaaa1111: own('active'), bbbb2222: own('active') }, max: 2 });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot2');
  assert.match(a.said.join(''), /your slot slot1 went to another worker .* on branch rescue\/ffu-slot\/slot1-aaaa1111-/);
  assert.equal(readSlotState(root).rescues?.[0].told, true, 'told once');
});

test('w5885: a waiting holder keeps its slot for the short-wait grace, then gives it up with its unpushed commit saved', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'more.rs'), '// committed, never pushed\n');
  git(['add', '.'], wt);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-qm', 'local only'], wt);
  const sha = git(['rev-parse', 'HEAD'], wt);
  settle(root, 'slot1');
  const owners = { aaaa1111: own('blocked'), bbbb2222: own('active') };
  const early = at(root, 'bbbb2222', NOW + FFU_SLOT_WAIT_GRACE_MS - 60_000, { live: ['aaaa1111', 'bbbb2222'], owners });
  assert.equal(ffuSlotMain(['take'], early), 4, 'inside the grace a waiting holder keeps it');
  const said = early.said.join('');
  assert.match(said, /which waits, used 29 min ago/);
  assert.match(said, /Do not build ffu anywhere else/, 'the refusal says to wait');
  assert.doesNotMatch(said, /Build in your temp folder|ffu-target/, 'and no longer says to build in the temp folder');
  const late = at(root, 'bbbb2222', NOW + FFU_SLOT_WAIT_GRACE_MS + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners });
  assert.equal(takeSlot(late, { remote }), 'slot1');
  const r = readSlotState(root).rescues?.[0];
  assert.equal(r?.sha, sha, 'the unpushed commit itself is the rescue tip');
  assert.equal(git(['rev-parse', `refs/heads/${r?.branch}`], remote), sha);
});

test('w5885: a holder still working keeps an unused slot up to the idle limit; a stopped one with no facts of the portal waits the grace', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { remote });
  settle(root, 'slot1');
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  assert.throws(() => takeSlot(at(root, 'bbbb2222', NOW + FFU_SLOT_IDLE_MS - 60_000, { live: ['aaaa1111', 'bbbb2222'], owners }), { remote }), /which runs, used 119 min ago/);
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW + FFU_SLOT_IDLE_MS + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners }), { remote }), 'slot1', 'unused 2 h: it moved to other work');
  // no owners (the portal not connected): a stopped holder with work keeps it for the grace only
  const c = at(root, 'cccc3333', NOW + FFU_SLOT_IDLE_MS + 2 * 60_000, { live: ['cccc3333'] });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), 'x');
  settle(root, 'slot1');
  assert.throws(() => takeSlot(c, { remote }), /stopped and used 1 min ago .* uncommitted change/);
  assert.deepEqual(sweepSlots(at(root, 'cccc3333', NOW + FFU_SLOT_IDLE_MS + FFU_SLOT_WAIT_GRACE_MS + 3 * 60_000, { live: ['cccc3333'] })), ['slot1'], 'sweep frees it past the grace');
  const st = readSlotState(root);
  assert.equal(st.slots[0].holder, undefined);
  assert.equal(st.rescues?.[0].holder, 'bbbb2222');
});

test('w5885: take --wait waits for a slot to free instead of building elsewhere, and gives up with exit 4 at its limit', (t) => {
  const { root, remote } = world(t);
  const a = at(root, 'aaaa1111', NOW);
  takeSlot(a, { remote });
  let clock = NOW + 60_000;
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const b = at(root, 'bbbb2222', clock, { live: ['aaaa1111', 'bbbb2222'], owners });
  b.now = () => clock;
  let slept = 0;
  b.sleep = (ms) => {
    clock += ms;
    if (++slept === 3) releaseSlot(a); // the holder pushes and releases while b waits
  };
  assert.equal(ffuSlotMain(['take', '--wait', '9'], b), 0);
  assert.equal(slept, 3, 'it looked again every 30 s until the slot freed');
  assert.match(b.said.join(''), /no slot is free; waiting up to 9 min/);
  assert.match(b.out.join(''), /^export FFU_SLOT='slot1'$/m);

  const c = at(root, 'cccc3333', clock, { live: ['bbbb2222', 'cccc3333'], owners: { bbbb2222: own('active'), cccc3333: own('active') } });
  c.now = () => clock;
  c.sleep = (ms) => void (clock += ms);
  assert.equal(ffuSlotMain(['take', '--wait', '2'], c), 4, 'still held at the limit: exit 4, nothing built anywhere');
  assert.match(c.said.join(''), /wake_me/);
});

test("w5885: one worker, two branches: each checkout gets its own slot and target and both build at once; its own slot never counts as another worker's", async (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111', { max: 4 });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'map.rs'), '// the map branch, not committed\n');
  // lothsahn's note (w5475): a second checkout on another branch leases a second slot instead of waiting on the worker's own.
  assert.equal(takeSlot(a, { branch: 'bug-report', remote }), 'slot2', 'a second branch gets a second slot');
  assert.match(a.said.join(''), /took slot2.*beside your slot1|made slot2/s);
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'map.rs')), 'the first checkout is untouched');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], slotCheckout(root, 'slot2')), 'bug-report');
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1', 'each branch keeps its own slot');
  assert.equal(takeSlot(a, { branch: 'bug-report', remote }), 'slot2');
  const cfg = (id: string) => fs.readFileSync(path.join(root, 'ffu-sandboxes', id, '.cargo', 'config.toml'), 'utf8');
  assert.ok(cfg('slot1').includes(JSON.stringify(slotTarget(root, 'slot1').split(path.sep).join('/'))));
  assert.ok(cfg('slot2').includes(JSON.stringify(slotTarget(root, 'slot2').split(path.sep).join('/'))), 'two targets, never one shared');

  // Both build at once: two processes, one per checkout, each writing its target as cargo would, alive together.
  const build = (id: string) =>
    new Promise<number>((res) => {
      const p = spawn(process.execPath, ['-e', `const fs=require('fs');fs.mkdirSync(process.argv[1],{recursive:true});fs.writeFileSync(process.argv[1]+'/started','');const t=Date.now();while(!fs.existsSync(process.argv[2]+'/started')&&Date.now()-t<10000);fs.writeFileSync(process.argv[1]+'/built',process.argv[3]);process.exit(fs.existsSync(process.argv[2]+'/started')?0:1)`, path.join(slotTarget(root, id), 'debug'), path.join(slotTarget(root, id === 'slot1' ? 'slot2' : 'slot1'), 'debug'), id], { cwd: slotCheckout(root, id), stdio: 'ignore' });
      p.on('exit', (c) => res(c ?? 1));
    });
  assert.deepEqual(await Promise.all([build('slot1'), build('slot2')]), [0, 0], 'each saw the other running: in parallel');
  assert.equal(fs.readFileSync(path.join(slotTarget(root, 'slot1'), 'debug', 'built'), 'utf8'), 'slot1');
  assert.equal(fs.readFileSync(path.join(slotTarget(root, 'slot2'), 'debug', 'built'), 'utf8'), 'slot2');

  // where --branch gives each one's lines; plain where the last used.
  const w = deps(root, 'aaaa1111', { max: 4 });
  assert.equal(ffuSlotMain(['where', '--branch', 'feat'], w), 0);
  assert.match(w.out.join(''), /^export FFU_SLOT='slot1'$/m);
  assert.equal(ffuSlotMain(['where', '--branch', 'nope'], w), 1);
  assert.match(w.said.join(''), /none of your slots \(slot2 on bug-report, slot1 on feat\) is on nope/);

  // At the per-worker cap with work in both: a third branch waits (exit 4) and names the worker's own slots as its own.
  fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), 'bug.rs'), '// not committed\n');
  const c = deps(root, 'aaaa1111', { max: 4 });
  assert.equal(FFU_SLOTS_PER_WORKER, 2);
  assert.equal(ffuSlotMain(['take', '--branch', 'third'], c), 4);
  assert.match(c.said.join(''), /you hold 2 ffu slots, the most one worker may \(slot2 on bug-report: .*uncommitted.*slot1 on feat: .*uncommitted/s);
  assert.doesNotMatch(c.said.join(''), /held by aaaa1111/, "its own hold is never listed as another worker's");

  // Another worker holds the rest: the wait names the real holder.
  const b = deps(root, 'bbbb2222', { max: 3, live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot3');
  fs.rmSync(path.join(slotCheckout(root, 'slot2'), 'bug.rs'));
  fs.rmSync(path.join(slotCheckout(root, 'slot1'), 'map.rs'));
  // Under the cap with no other slot free, a clean slot of its own switches branch, as before.
  const e = deps(root, 'aaaa1111', { max: 3, live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(releaseSlot(e, { slot: 'slot2' })[0], 'slot2');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'map.rs'), '// work again\n');
  const f = deps(root, 'bbbb2222', { max: 3, live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(f, { branch: 'bug-report', remote }), 'slot2', 'b leases the slot a released');
  assert.equal(ffuSlotMain(['take', '--branch', 'third'], e), 4);
  assert.match(e.said.join(''), /no other ffu slot is free for third \(slot2: held by bbbb2222.*slot3: held by bbbb2222.*\), and yours have work \(slot1 on feat/s);

  // release with no argument gives back every slot without work, and keeps (and names) the one with work.
  assert.throws(() => releaseSlot(e), /slot1: .*uncommitted.*a slot with work stays yours/);
  assert.deepEqual(releaseSlot(f).sort(), ['slot2', 'slot3']);
});

// w6044: the first step of a pass (scope 'ffu-slots') takes released slots only: BEAST's released slot1, slot3 and slot4
// targets (49.2, 57.7 and 83.6 GB) waited behind slower steps that a restart cut off, while held slot2 must stay warm.
test('w6044: the ffu-slots scope takes a released slot whole on a low pass, at once; a held, running or recent one is left to the later step', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w6044-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot1', 2, 2000, 5000); // released, settled
  target(root, 'slot2', 2, 2000, 5000); // held by a running worker
  const t3 = target(root, 'slot3', 2); // released, a program runs from it
  target(root, 'slot4', 0); // released, written within the settle time
  target(root, 'slot5', 2); // its holder stopped for good
  target(root, 'slot6', 8 * 24); // released, idle 8 days
  // A stray in-checkout ffu/target in held slot2, idle past ffuSlotKeepHours: the w5796 rule's, never the first step's.
  const stray = path.join(root, 'ffu-sandboxes', 'slot2', 'ffu', 'target');
  fs.mkdirSync(path.join(stray, 'debug'), { recursive: true });
  fs.writeFileSync(path.join(stray, 'CACHEDIR.TAG'), TAG);
  const old = (NOW - 30 * 24 * HOUR) / 1000;
  for (const p of [path.join(stray, 'debug'), path.join(stray, 'CACHEDIR.TAG'), stray]) fs.utimesSync(p, old, old);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot2', holder: 'live0002' }, { id: 'slot5', holder: 'gone0005' }] }));
  const inUse = [path.join(root, 'tmp', 'ffa-live0002')];
  const procs: ProcLite[] = [{ pid: 43, ppid: 1, cmd: `${t3}/debug/deps/golden-1234 --test-threads 4` } as ProcLite];
  const low = await plan(root, { low: true, critical: true, inUse, procs, scope: 'ffu-slots' });
  assert.deepEqual(ffuItems(root, low), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot5/target', 'ffu-sandboxes/slot6/target']);
  // w8942: a low pass above the critical line leaves released targets to the sweep (trimmed, not whole); the week-idle one still goes.
  const lowTrim = await plan(root, { low: true, inUse, procs, scope: 'ffu-slots' });
  assert.deepEqual(ffuItems(root, lowTrim), ['ffu-sandboxes/slot6/target']);
  assert.ok(low.items.every((i) => /taken first in the pass \(w6044\)/.test(i.why)));
  assert.ok(!low.items.some((i) => /slot2/.test(i.path)), 'a held slot is never taken in the first step, not even its incremental cache or a stray ffu/target');
  assert.deepEqual(low.items.map((i) => i.ffuSlot), [{ id: 'slot1', mark: '@@' }, { id: 'slot5', mark: 'gone0005@@' }, { id: 'slot6', mark: '@@' }], 'the slot mark rides the item for the re-check');
  // Any other pass: only a released target idle ffuSlotIdleDays, whole; over the cap or not, its sweep and trims stay with the
  // cap step (review of #1353: the first step planned them twice in one pass), and a held one is not looked at.
  const hourly = await plan(root, { inUse, procs, scope: 'ffu-slots', settings: { ffuSlotTargetCapGB: 3000 / 1024 ** 3 } });
  assert.deepEqual(ffuItems(root, hourly), ['ffu-sandboxes/slot6/target']);
  assert.match(hourly.items[0].why, /nothing in it was written for 7 days; taken first in the pass \(w6044\)/);
});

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

/** Date a slot's take and its git files and target to `when`, as if nothing touched it since (w6484). */
function age(root: string, id: string, when: number) {
  const st = readSlotState(root);
  const s = st.slots.find((x) => x.id === id)!;
  s.takenAt = s.usedAt = new Date(when).toISOString();
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify(st, null, 2));
  const wt = slotCheckout(root, id);
  const dot = path.join(wt, '.git');
  const gd = fs.statSync(dot).isDirectory() ? dot : path.resolve(wt, fs.readFileSync(dot, 'utf8').replace(/^gitdir:\s*/, '').trim());
  const t = when / 1000;
  for (const f of ['index', 'HEAD', path.join('logs', 'HEAD')]) if (fs.existsSync(path.join(gd, f))) fs.utimesSync(path.join(gd, f), t, t);
  for (const prof of ['debug', 'release', 'bench']) for (const sub of ['', '.fingerprint', 'deps', 'build', 'incremental']) if (fs.existsSync(path.join(slotTarget(root, id), prof, sub))) fs.utimesSync(path.join(slotTarget(root, id), prof, sub), t, t);
}

test("w6484: the daemon's report frees 2026-11-27's stale holds by itself (a finished holder's pushed slot, a stopped one's 10 uncommitted changes rescued); a live one stays, and a running holder's stale slot is left to a take", async (t) => {
  const { root, remote } = world(t);
  const OLD = NOW - 255 * 60_000;
  // BEAST slot4 / m5 slot1: on no open request, its work pushed
  assert.equal(takeSlot(at(root, 'aaaa1111', OLD, { max: 4 }), { branch: 'feat', remote }), 'slot1');
  // BEAST slot3: stopped, unused 255 min, 10 uncommitted changes
  assert.equal(takeSlot(at(root, 'bbbb2222', OLD, { live: ['aaaa1111', 'bbbb2222'], max: 4 }), { remote }), 'slot2');
  for (let i = 0; i < 10; i++) fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), `wip${i}.rs`), `// ${i}\n`);
  // a live holder working in its slot now
  assert.equal(takeSlot(at(root, 'cccc3333', NOW, { live: ['aaaa1111', 'bbbb2222', 'cccc3333'], max: 4 }), { branch: 'feat', remote }), 'slot3');
  // w6495's review: a holder that still runs but is on no open request (BEAST slot4's 5493f091 ran so), writing in its slot
  assert.equal(takeSlot(at(root, 'dddd4444', NOW, { live: ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'], max: 4 }), { branch: 'feat', remote }), 'slot4');
  for (const id of ['slot1', 'slot2', 'slot3']) fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
  age(root, 'slot1', OLD);
  age(root, 'slot2', OLD);
  const owners = { bbbb2222: own('blocked'), cccc3333: own('active') };
  const judge = () => {
    const d = at(root, '', NOW, { live: ['cccc3333', 'dddd4444'], owners, max: 4 });
    Object.assign(d.facts!, { resumable: ['bbbb2222'] });
    return d;
  };
  const report = slotsReport(judge());
  assert.deepEqual(report.slots.map((s) => [s.id, s.stale, s.holderIs]), [['slot1', true, 'gone'], ['slot2', true, 'stopped'], ['slot3', false, 'live'], ['slot4', true, 'live']], JSON.stringify(report.slots.map((s) => s.why)));
  const holders = () => readSlotState(root).slots.map((s) => s.holder ?? '-');
  assert.deepEqual(holders(), ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'], 'reading the slots frees nothing: before w6484 only a take or a hand-run sweep did');
  const logs: string[] = [];
  let mode: 'warn' | 'on' = 'warn';
  const sweep = async () => {
    const d = judge();
    const code = ffuSlotMain(['sweep'], d);
    return { ok: code === 0, out: d.said.join('') + d.out.join('') };
  };
  const auto = new FfuSlotAutoSweep({ mode: () => mode, sweep, log: (s) => void logs.push(s) });
  assert.deepEqual(await auto.onReport(report), ['slot1', 'slot2']);
  assert.deepEqual(holders(), ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'], 'warn-only frees nothing');
  assert.equal(logs.filter((l) => /would free/.test(l)).length, 2);
  mode = 'on';
  assert.deepEqual(await auto.onReport(report), ['slot1', 'slot2'], logs.join('\n'));
  assert.deepEqual(holders(), ['-', '-', 'cccc3333', 'dddd4444'], 'both stale holds freed; the live one and the running stale one kept');
  const r = readSlotState(root).rescues ?? [];
  assert.equal(r.length, 1, 'only the stopped holder had work to save');
  assert.ok(r[0].holder === 'bbbb2222' && r[0].pushed, JSON.stringify(r[0]));
  const files = git(['ls-tree', '--name-only', r[0].branch], remote).split('\n').filter((f) => f.startsWith('wip'));
  assert.equal(files.length, 10, 'all 10 uncommitted changes are on the pushed rescue branch');
  assert.ok(logs.some((l) => l.startsWith("ffu slots: auto sweep: saved bbbb2222's work in slot2") && l.includes(`on branch ${r[0].branch}, pushed to origin`)), logs.join('\n'));
  for (const id of ['slot1', 'slot2', 'slot3']) assert.ok(fs.existsSync(path.join(slotTarget(root, id), 'debug')), `${id}'s target stays warm`);
  // The running holder writes on after the sweep; the next take that needs its slot saves that work before it resets it.
  fs.writeFileSync(path.join(slotCheckout(root, 'slot4'), 'after-sweep.rs'), '// written after the sweep\n');
  const busy = { ...owners, eeee5551: own('active'), eeee5552: own('active') };
  // The first take on feat gets released slot1; the next prefers slot4, already on feat, to slot2 and frees it.
  const taker = (h: string) => at(root, h, NOW, { live: ['cccc3333', 'dddd4444', 'eeee5551', 'eeee5552'], owners: busy, max: 4 });
  assert.equal(takeSlot(taker('eeee5551'), { branch: 'feat', remote }), 'slot1');
  assert.equal(takeSlot(taker('eeee5552'), { branch: 'feat', remote }), 'slot4');
  const saved = (readSlotState(root).rescues ?? []).find((x) => x.holder === 'dddd4444');
  assert.ok(saved?.pushed, JSON.stringify(readSlotState(root).rescues));
  assert.ok(git(['ls-tree', '--name-only', saved!.branch], remote).split('\n').includes('after-sweep.rs'), 'what the running holder wrote after the sweep is on its rescue branch');
});

test("w6484: the daemon's sweep process (runFfuSlotSweep, no session) frees a finished holder's pushed slot from cleanup-facts.json", async (t) => {
  const { root, remote } = world(t);
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { max: 3 }), { branch: 'feat', remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 3 }), { branch: 'feat', remote }), 'slot2');
  const factsFile = path.join(root, 'cleanup-facts.json');
  // aaaa1111 has gone; bbbb2222 still runs, though on no open request: the sessionless sweep leaves it to a take (w6495)
  fs.writeFileSync(factsFile, JSON.stringify({ at: new Date().toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: ['bbbb2222'], resumable: [], open: [], closed: [], owners: {} }));
  const r = await runFfuSlotSweep({ root, factsFile, max: 3 });
  assert.equal(r.ok, true, r.out);
  assert.match(r.out, /ffu-slot: freed slot1: held by aaaa1111, which is on no open request, and its work is pushed/);
  assert.doesNotMatch(r.out, /freed slot2/);
  assert.deepEqual(readSlotState(root).slots.map((s) => s.holder), [undefined, 'bbbb2222']);
});

test('w6484: a holder that resumes after a sweep freed its slot keeps the work it wrote there: the next take rescues it first (w6510)', async (t) => {
  const { root, remote } = world(t);
  const OLD = NOW - 255 * 60_000;
  assert.equal(takeSlot(at(root, 'aaaa1111', OLD, { max: 2 }), { branch: 'feat', remote }), 'slot1');
  age(root, 'slot1', OLD);
  // aaaa1111 waits on CI, stopped past the grace: the daemon's sweep (no session) frees its pushed slot with nothing to save
  const owners = { aaaa1111: own('blocked'), bbbb2222: own('active') };
  const sweeper = at(root, '', NOW, { live: ['bbbb2222'], owners, max: 2 });
  Object.assign(sweeper.facts!, { resumable: ['aaaa1111'] });
  assert.deepEqual(sweepSlots(sweeper), ['slot1']);
  assert.deepEqual(readSlotState(root).rescues ?? [], []);
  // aaaa1111 resumes and goes on in its old checkout: a commit on no branch of origin, and an uncommitted file
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'committed.rs'), '// 1\n');
  git(['add', 'committed.rs'], wt);
  git(['-c', 'user.email=t@example.com', '-c', 'user.name=t', 'commit', '-q', '-m', 'resumed'], wt);
  fs.writeFileSync(path.join(wt, 'uncommitted.rs'), '// 2\n');
  const listed = slotsReport(at(root, 'bbbb2222', NOW, { live: ['aaaa1111', 'bbbb2222'], owners, max: 2 })).slots[0];
  assert.ok(listed.free && !listed.stale && /released; its checkout has .* saved on a rescue branch first/.test(listed.why ?? ""), listed.why ?? "");
  // another worker takes it: the work is saved under aaaa1111's name before the reset
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW, { live: ['aaaa1111', 'bbbb2222'], owners, max: 2 }), { branch: 'feat', remote }), 'slot1');
  const r = readSlotState(root).rescues ?? [];
  assert.equal(r.length, 1, JSON.stringify(r));
  assert.ok(r[0].holder === 'aaaa1111' && r[0].pushed && r[0].branch.startsWith('rescue/ffu-slot/slot1-aaaa1111-'), JSON.stringify(r[0]));
  const files = git(['ls-tree', '--name-only', r[0].branch], remote).split('\n');
  assert.ok(files.includes('committed.rs') && files.includes('uncommitted.rs'), files.join(' '));
  assert.ok(!fs.existsSync(path.join(wt, 'uncommitted.rs')), 'the checkout is reset for its new holder');
  assert.equal(readSlotState(root).slots[0].freedFrom, undefined);
});

/** w6803: a GitHub stand-in for a test's pushes: refused while `down` says why, and GH007 for a pushed tip whose author or committer email is not a noreply one. */
function github<D extends FfuSlotDeps>(d: D, o: { down?: string; gh007?: boolean }): D {
  const real = d.git;
  d.git = (args, cwd) => {
    const i = args.indexOf('push');
    if (i < 0) return real(args, cwd);
    if (o.down) return { code: 1, out: '', err: o.down };
    if (o.gh007) {
      const src = args[args.length - 1].split(':')[0];
      const who = real(['log', '-1', '--format=%ae %ce', src], cwd).out.trim().split(' ');
      if (who.some((e) => !/@users\.noreply\.github\.com$/.test(e))) return { code: 1, out: '', err: 'remote: error: GH007: Your push would publish a private email address.\nTo github.com:x/ffu.git\n ! [remote rejected] (push declined due to email privacy restrictions)' };
    }
    return real(args, cwd);
  };
  return d;
}

test("w6803: the rescue commit is made as a noreply identity, not the machine's own; a push GitHub refuses is reported and tried again by a later sweep until it is on origin", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  // m5's case: the machine's own identity is a private address (here the shared clone's config, which its checkouts read).
  git(['config', 'user.email', 'someone@private.example'], path.join(root, 'ffu-sandboxes', 'repo'));
  git(['config', 'user.name', 'Some One'], path.join(root, 'ffu-sandboxes', 'repo'));
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  const gh = { down: 'remote: Internal Server Error' };
  const b = github(at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { bbbb2222: own('active') } }), gh);
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  const r = readSlotState(root).rescues?.[0];
  assert.ok(r && !r.pushed && /Internal Server Error/.test(r.pushError ?? ''), JSON.stringify(r));
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  assert.equal(git(['log', '-1', '--format=%an <%ae>|%cn <%ce>', r.branch], repo), `${RESCUE_GIT_IDENTITY.name} <${RESCUE_GIT_IDENTITY.email}>|${RESCUE_GIT_IDENTITY.name} <${RESCUE_GIT_IDENTITY.email}>`, 'author and committer are the noreply identity');
  assert.match(b.said.join(''), /ffu-slot: rescue push failed: rescue\/ffu-slot\/slot1-aaaa1111-[0-9a-f]{8} \(aaaa1111's work from slot1, [0-9a-f]{8}\) is in .* only, tried again on a later sweep: remote: Internal Server Error/);
  assert.deepEqual(slotsReport(b).unpushedRescues?.map((x) => [x.branch, x.due]), [[r.branch, false]], 'the report names it; not due right after the try');

  gh.down = '';
  const early = github(at(root, 'cccc3333', NOW + 60_000 + RESCUE_RETRY_MS - 1, { live: ['bbbb2222', 'cccc3333'] }), gh);
  sweepSlots(early);
  assert.equal(readSlotState(root).rescues?.[0].pushed, false, 'not tried again before RESCUE_RETRY_MS');
  assert.equal(slotsReport(at(root, 'cccc3333', NOW + 60_000 + RESCUE_RETRY_MS)).unpushedRescues?.[0].due, true, 'due once RESCUE_RETRY_MS passed');
  const late = github(at(root, 'cccc3333', NOW + 60_000 + RESCUE_RETRY_MS, { live: ['bbbb2222', 'cccc3333'] }), gh);
  sweepSlots(late);
  const after = readSlotState(root).rescues?.[0];
  assert.ok(after?.pushed && !after.pushError && !after.pushedAs, JSON.stringify(after));
  assert.equal(git(['show', `${r.branch}:wip.rs`], remote), '// not committed', 'the work is on origin');
  assert.match(late.said.join(''), /rescue pushed: aaaa1111's work from slot1 .* is on origin as rescue\/ffu-slot\/slot1-aaaa1111-/);
  assert.equal(slotsReport(late).unpushedRescues, undefined);
  assert.ok(git(['rev-parse', '--verify', `refs/heads/${r.branch}`], repo), 'the local branch stays');
});

test("w6803: a rescue made before the fix as a private address (m5's slot2-5a78ddd2-7e2a4052) is made again as the noreply identity on <branch>-noreply and pushed; the original stays local", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  fs.writeFileSync(path.join(wt, 'wip.rs'), '// not committed\n');
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Some One', '-c', 'user.email=someone@private.example', 'commit', '-qm', 'ffu-slot rescue: what aaaa1111 left uncommitted in slot1 on feat (w5885)'], wt);
  const sha = git(['rev-parse', 'HEAD'], wt);
  const branch = `rescue/ffu-slot/slot1-aaaa1111-${sha.slice(0, 8)}`;
  // as rescueWork keeps it (w5616): made in the slot's clone, fetched into the shared clone
  git(['branch', '-f', branch, sha], wt);
  git(['fetch', '-q', '--no-tags', wt, `+refs/heads/${branch}:refs/heads/${branch}`], repo);
  git(['checkout', '-q', '--detach'], wt);
  const file = path.join(root, 'ffu-sandboxes', 'slots.json');
  const st = JSON.parse(fs.readFileSync(file, 'utf8'));
  st.slots[0].freedFrom = st.slots[0].holder;
  delete st.slots[0].holder;
  st.rescues = [{ holder: 'aaaa1111', slot: 'slot1', branch, sha, from: 'feat', pushed: false, at: new Date(NOW).toISOString(), told: true }];
  fs.writeFileSync(file, JSON.stringify(st));
  const d = github(at(root, 'cccc3333', NOW + 60_000, { live: ['cccc3333'] }), { gh007: true });
  sweepSlots(d);
  const r = readSlotState(root).rescues?.[0];
  assert.ok(r?.pushed && r.pushedAs === `${branch}-noreply`, JSON.stringify(r));
  assert.equal(git(['rev-parse', `${branch}-noreply^{tree}`], remote), git(['rev-parse', `${sha}^{tree}`], repo), 'the same work');
  assert.equal(git(['rev-parse', `${branch}-noreply^`], remote), git(['rev-parse', `${sha}^`], repo), 'on the same parent');
  assert.equal(git(['log', '-1', '--format=%ae %ce', `${branch}-noreply`], remote), `${RESCUE_GIT_IDENTITY.email} ${RESCUE_GIT_IDENTITY.email}`);
  assert.equal(git(['rev-parse', `refs/heads/${branch}`], repo), sha, 'the original stays local, unchanged');
  assert.equal(spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: remote, env: GIT_ENV }).status, 1, 'the private address never reached origin');
});

test("w6803: a refused push of someone's own commit is never rewritten: it stays unpushed and reported", (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'mine.rs'), '// a worker commit\n');
  git(['add', '-A'], wt);
  git(['-c', 'user.name=Some One', '-c', 'user.email=someone@private.example', 'commit', '-qm', 'my own work'], wt);
  const b = github(at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { bbbb2222: own('active') } }), { gh007: true });
  takeSlot(b, { branch: 'feat', remote });
  const r = readSlotState(root).rescues?.[0];
  assert.ok(r && !r.pushed && !r.pushedAs && /GH007/.test(r.pushError ?? ''), JSON.stringify(r));
  assert.match(b.said.join(''), /rescue push failed: .*GH007/);
});

test('w6803: rescueIdentity takes the run\'s own noreply identity (a worker\'s take), else the rescue bot\'s, never a private address', () => {
  const env = (email: string) => ({ GIT_CONFIG_COUNT: '3', GIT_CONFIG_KEY_0: 'gc.auto', GIT_CONFIG_VALUE_0: '0', GIT_CONFIG_KEY_1: 'user.name', GIT_CONFIG_VALUE_1: 'Final Factory', GIT_CONFIG_KEY_2: 'user.email', GIT_CONFIG_VALUE_2: email });
  assert.deepEqual(rescueIdentity(env('481770+bryding@users.noreply.github.com')), { name: 'Final Factory', email: '481770+bryding@users.noreply.github.com' });
  assert.deepEqual(rescueIdentity(env('someone@private.example')), { ...RESCUE_GIT_IDENTITY });
  assert.deepEqual(rescueIdentity({}), { ...RESCUE_GIT_IDENTITY }, "the daemon's sweep: no identity of its own");
  assert.match(RESCUE_GIT_IDENTITY.email, /@users\.noreply\.github\.com$/);
});

// ---- w7295: the holder is the session, not its process; a take never resets a dirty tree

test("w7295: a holder stopped on a check-in (or restarting on an FF Factory update) with its request open keeps its slot, dirty or clean, however long the stop; it resumes with its changes in place", (t) => {
  const { root, remote } = world(t);
  const OLD = NOW - 255 * 60_000;
  // biscuit, 2026-11-30: dfb35944 (w7254) held slot3 and stopped on a 90 min wake_me; its request stayed open (Working)
  assert.equal(takeSlot(at(root, 'aaaa1111', OLD, { max: 2 }), { branch: 'feat', remote }), 'slot1');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'notes.md'), '# not committed\n');
  age(root, 'slot1', OLD);
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const sweeper = at(root, '', NOW, { live: ['bbbb2222'], owners, max: 2 });
  Object.assign(sweeper.facts!, { resumable: ['aaaa1111'] });
  assert.deepEqual(sweepSlots(sweeper), [], "the daemon's sweep leaves it: before w7295 it freed it (stopped, unused 255 min)");
  const report = slotsReport(sweeper);
  assert.deepEqual(report.slots.map((s) => [s.id, s.free, s.stale]), [['slot1', false, false]], JSON.stringify(report.slots.map((s) => s.why)));
  assert.match(report.slots[0].why ?? '', /held by aaaa1111, stopped until its check-in or restart with its request open/);
  const other = at(root, 'bbbb2222', NOW, { live: ['bbbb2222'], owners, max: 1 });
  Object.assign(other.facts!, { resumable: ['aaaa1111'] });
  assert.throws(() => takeSlot(other, { branch: 'feat', remote }), /all 1 ffu slots are held .*stopped until its check-in or restart/, "and another worker's take leaves it too");
  assert.deepEqual(readSlotState(root).slots.map((s) => s.holder), ['aaaa1111']);
  // it resumes (live again) on the new code and takes its branch again: the same checkout, the change still there
  const back = at(root, 'aaaa1111', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners, max: 2 });
  assert.equal(takeSlot(back, { branch: 'feat', remote }), 'slot1');
  assert.equal(fs.readFileSync(path.join(slotCheckout(root, 'slot1'), 'notes.md'), 'utf8'), '# not committed\n');
  assert.deepEqual(readSlotState(root).rescues ?? [], []);
  // a waiting holder (blocked on CI or a person) still gives a slot up past the grace, its work rescued (w5885, unchanged)
  const waiting = at(root, '', NOW, { live: ['bbbb2222'], owners: { aaaa1111: own('blocked'), bbbb2222: own('active') }, max: 2 });
  Object.assign(waiting.facts!, { resumable: ['aaaa1111'] });
  age(root, 'slot1', OLD);
  assert.deepEqual(sweepSlots(waiting), ['slot1']);
  assert.equal(readSlotState(root).rescues?.[0]?.holder, 'aaaa1111');
});

test('w7295: the session a sweep freed gets its slot back as it left it, with what it wrote there since; never reset onto a rescue branch', (t) => {
  const { root, remote } = world(t);
  const OLD = NOW - 255 * 60_000;
  assert.equal(takeSlot(at(root, 'aaaa1111', OLD, { max: 2 }), { branch: 'feat', remote }), 'slot1');
  age(root, 'slot1', OLD);
  const owners = { aaaa1111: own('blocked'), bbbb2222: own('active') };
  const sweeper = at(root, '', NOW, { live: ['bbbb2222'], owners, max: 2 });
  Object.assign(sweeper.facts!, { resumable: ['aaaa1111'] });
  assert.deepEqual(sweepSlots(sweeper), ['slot1'], 'a waiting holder past the grace, its work pushed');
  // w7254 resumed and wrote its docs in the released checkout; the hook refused its commit, and it took its branch again
  const wt = slotCheckout(root, 'slot1');
  fs.mkdirSync(path.join(wt, 'docs'));
  fs.writeFileSync(path.join(wt, 'docs', 'G6i.md'), '# measured\n');
  fs.appendFileSync(path.join(wt, 'Cargo.toml'), '# edited\n');
  const a = at(root, 'aaaa1111', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], owners: { aaaa1111: own('active'), bbbb2222: own('active') }, max: 2 });
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  assert.match(a.said.join(''), /gave you back slot1 on feat, which a sweep freed while you were stopped; its checkout is as you left it/);
  assert.equal(fs.readFileSync(path.join(wt, 'docs', 'G6i.md'), 'utf8'), '# measured\n', 'the untracked file stays');
  assert.match(fs.readFileSync(path.join(wt, 'Cargo.toml'), 'utf8'), /# edited/, 'and the uncommitted edit');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'feat');
  assert.deepEqual(readSlotState(root).rescues ?? [], [], 'nothing moved to a rescue branch');
  const s = readSlotState(root).slots[0];
  assert.ok(s.holder === 'aaaa1111' && s.freedFrom === undefined, JSON.stringify(s));
});

test('w7295: a take never resets a dirty released checkout: its changes become a WIP commit on a pushed rescue branch, and when that commit fails the take is refused with the tree as it was', (t) => {
  const { root, remote } = world(t);
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { max: 1 }), { branch: 'feat', remote }), 'slot1');
  assert.deepEqual(releaseSlot(at(root, 'aaaa1111', NOW, { max: 1 })), ['slot1']);
  // written after the release (a process that went on in its old cd): before w7295 the next take's reset and clean deleted it
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, 'late.rs'), '// after the release\n');
  // the WIP commit fails: the take is refused, the file and the slot's state stay
  const refused = at(root, 'bbbb2222', NOW, { live: ['bbbb2222'], owners, max: 1 });
  const real = refused.git;
  refused.git = (args, cwd, env) => (args.includes('commit') ? { code: 1, out: '', err: 'fatal: unable to write new index file' } : real(args, cwd, env));
  assert.throws(() => takeSlot(refused, { remote }), /git commit/);
  assert.equal(fs.readFileSync(path.join(wt, 'late.rs'), 'utf8'), '// after the release\n', 'refused: the checkout is untouched');
  assert.equal(readSlotState(root).slots[0].holder, undefined);
  // the commit works: saved first, then reset for the new holder
  const b = at(root, 'bbbb2222', NOW, { live: ['bbbb2222'], owners, max: 1 });
  assert.equal(takeSlot(b, { remote }), 'slot1');
  const r = readSlotState(root).rescues ?? [];
  assert.equal(r.length, 1, JSON.stringify(r));
  assert.ok(r[0].pushed && r[0].from === 'feat', JSON.stringify(r[0]));
  assert.equal(git(['show', `${r[0].branch}:late.rs`], remote), '// after the release');
  assert.match(b.said.join(''), /saved released's work in slot1 \([0-9a-f]{8}\) on branch rescue\/ffu-slot\/slot1-released-/);
  assert.ok(!fs.existsSync(path.join(wt, 'late.rs')), 'reset only once saved');
});

test("w5616 (review w7445): a free slot goes first to a taker whose CARGO_HOME built it, before a warmer one; a take with another home is told its dependencies rebuild", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const fwd = (p: string) => p.split(path.sep).join('/');
  const a = { ...deps(root, 'aaaa1111', { live: ['aaaa1111', 'bbbb2222'] }), cargoHome: home('slotA') };
  const b = { ...deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] }), cargoHome: home('slotB'), now: () => Date.now() + 60_000 };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.cargoHome, fwd(home('slotA')));
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.deepEqual(releaseSlot(b), ['slot2']);
  const a2 = { ...deps(root, 'cccc3333', { live: ['cccc3333'] }), cargoHome: home('slotA') };
  assert.equal(takeSlot(a2, { remote }), 'slot1', "slotA's home built slot1: it goes first though slot2 was used later");
  assert.doesNotMatch(a2.said.join(''), /another CARGO_HOME/);
  const c = { ...deps(root, 'dddd4444', { live: ['cccc3333', 'dddd4444'] }), cargoHome: home('slotC') };
  assert.equal(takeSlot(c, { remote }), 'slot2');
  assert.match(c.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot2')?.cargoHome, fwd(home('slotC')), 'it now records the new home');
});

test("w5616 (review w7454): a same-home slot whose last holder left work is not taken before a clean slot; the clean one goes, and nothing is rescued", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.deepEqual(releaseSlot(b), ['slot2']);
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['aaaa1111', 'cccc3333'], owners: { cccc3333: own('active') }, max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { remote }), 'slot2', "slot1 was built with slotA's home, but its finished holder's work would have to be rescued");
  assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), "aaaa1111's work stays where it was");
  assert.match(c.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
});

test("w5616 (reviews w7454, w7455): a Medium agent's take records the CARGO_HOME it keeps: a non-sandbox worker with the same one is told of no rebuild, a sandbox taker is", (t) => {
  const { root, remote } = world(t);
  const shared = path.join(root, 'cache', 'cargo');
  const fwd = (p: string) => p.split(path.sep).join('/');
  const m = { ...deps(root, 'aaaa1111', { live: ['aaaa1111'] }), cargoHome: shared, medium: '1', keptCargoHome: shared };
  assert.equal(takeSlot(m, { remote }), 'slot1');
  assert.ok(!m.out.join('').includes('CARGO_HOME'), 'take still exports no CARGO_HOME to a Medium agent (w5947)');
  assert.equal(readSlotState(root).slots[0].cargoHome, fwd(shared));
  assert.deepEqual(releaseSlot(m), ['slot1']);
  const w = { ...deps(root, 'bbbb2222', { live: ['bbbb2222'] }), cargoHome: shared };
  assert.equal(takeSlot(w, { remote }), 'slot1');
  assert.doesNotMatch(w.said.join(''), /another CARGO_HOME/, 'the same folder: nothing rebuilds');
  assert.deepEqual(releaseSlot(w), ['slot1']);
  const m2 = { ...deps(root, 'cccc3333', { live: ['cccc3333'] }), medium: '1', keptCargoHome: undefined };
  assert.equal(takeSlot(m2, { remote }), 'slot1');
  assert.equal(readSlotState(root).slots[0].cargoHome, '(inherited)', 'a Medium home that is not known');
  assert.deepEqual(releaseSlot(m2), ['slot1']);
  const s = { ...deps(root, 'dddd4444', { live: ['dddd4444'] }), cargoHome: path.join(root, 'cache', 'slots', 'slotA', 'cargo') };
  assert.equal(takeSlot(s, { remote }), 'slot1');
  assert.match(s.said.join(''), /built with another CARGO_HOME, so its dependencies rebuild once/);
});

test("w5616 (review w7456): one take runs git status at most once per free slot for the order, and on the branch's slots only when the branch has one", (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444', 'eeee5555'];
  const takers = live.slice(0, 4).map((s, i) => at(root, s, NOW + i * 60_000, { live, max: 4 }));
  takers.forEach((d, i) => assert.equal(takeSlot(d, { branch: i === 3 ? 'feat' : undefined, remote }), `slot${i + 1}`));
  for (const d of takers) releaseSlot(d);
  const statuses = (branch: string | undefined) => {
    const e = at(root, 'eeee5555', NOW + 300_000, { live, max: 4 });
    const n: Record<string, number> = {};
    const real = e.git;
    e.git = (args, cwd, env) => {
      const k = /slot\d+/.exec(cwd ?? '')?.[0] ?? 'elsewhere';
      if (args.includes('status')) n[k] = (n[k] ?? 0) + 1;
      return real(args, cwd, env);
    };
    const id = takeSlot(e, { branch, remote });
    releaseSlot(e);
    return { id, n };
  };
  // The taken slot's checkout also gets the three a take ran before this PR (measured on main: 3, on the taken slot only).
  const feat = statuses('feat');
  assert.equal(feat.id, 'slot4');
  assert.deepEqual(feat.n, { slot4: 4 }, "the branch has a clean slot: the other checkouts are not looked at, and slot4's once for the order");
  const any = statuses(undefined);
  for (const [id, k] of Object.entries(any.n)) assert.equal(k, id === any.id ? 4 : 1, `${id}: git status once for the order`);
  assert.equal(Object.keys(any.n).length, 4, 'every free slot is looked at once');
});

test("w5616 (review w7455): a RELEASED same-home slot written to after its release is not taken before a clean slot; the clean one goes, and nothing is rescued", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(takeSlot(b, { remote }), 'slot2');
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.deepEqual(releaseSlot(b), ['slot2']);
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// written after the release\n');
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['cccc3333'], max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { remote }), 'slot2', "slot1 was built with slotA's home, but what is in it would have to be rescued");
  assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')), 'the work stays where it was');
});

for (const left of ['held by a finished holder', 'released'] as const) {
  test(`w5616 (review w7455): the branch's only slot needs a rescue (${left}) and was built with another home: a clean slot built with the taker's home is taken instead, with no rescue`, (t) => {
    const { root, remote } = world(t);
    const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
    const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
    const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
    assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
    assert.equal(takeSlot(b, { branch: 'other', remote }), 'slot2');
    assert.deepEqual(releaseSlot(b), ['slot2']);
    if (left === 'released') assert.deepEqual(releaseSlot(a), ['slot1']);
    fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
    const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['aaaa1111', 'cccc3333'], owners: { cccc3333: own('active') }, max: 2 }), cargoHome: home('slotA') };
    assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot2', 'slot1 is on feat, but it needs a rescue and was built with slotB\'s home');
    assert.deepEqual(readSlotState(root).rescues ?? [], [], 'no rescue');
    assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs')));
    assert.doesNotMatch(c.said.join(''), /another CARGO_HOME/);
  });
}

test("w5616 (review w7454): when no slot on the branch was built with the taker's home, a clean one built with it is taken instead", (t) => {
  const { root, remote } = world(t);
  const home = (sb: string) => path.join(root, 'cache', 'slots', sb, 'cargo');
  const a = { ...at(root, 'aaaa1111', NOW, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotA') };
  const b = { ...at(root, 'bbbb2222', NOW + 60_000, { live: ['aaaa1111', 'bbbb2222'], max: 2 }), cargoHome: home('slotB') };
  assert.equal(takeSlot(a, { branch: 'other', remote }), 'slot1');
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2');
  releaseSlot(a);
  releaseSlot(b);
  const c = { ...at(root, 'cccc3333', NOW + 120_000, { live: ['cccc3333'], max: 2 }), cargoHome: home('slotA') };
  assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot1', "slot2 is on feat, but slot1 was built with slotA's home");
  assert.doesNotMatch(c.said.join(''), /another CARGO_HOME/);
});

// w7548: the slots' lock and the line for a slot (LothDesktop, 2026-12-01: nine workers waited 30-60 min on four held slots).

test('w7548: a lock left by a stopped take is taken over at once when its process is gone, and after LOCK_STALE_MS when not known', (t) => {
  const { root, remote } = world(t);
  const lock = path.join(root, 'ffu-sandboxes', '.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner'), `dead1234 ${new Date().toISOString()} pid=4242\n`);
  const a = deps(root, 'aaaa1111');
  a.pidRuns = (p) => p !== 4242;
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 0, 'no wait for a gone owner');
  assert.match(a.said.join(''), /took over the slots' lock: its owner \(process 4242\) no longer runs/);
  assert.ok(!fs.existsSync(lock), 'the lock is given back after the take');

  // An owner that runs (or an old lock with no pid) holds it: `take --wait` looks again past LOCK_WAIT_MS instead of giving up
  // (exit 3 was w7515's and w7539's), and the lock goes once it is older than LOCK_STALE_MS.
  fs.mkdirSync(lock);
  fs.writeFileSync(path.join(lock, 'owner'), `live5678 ${new Date().toISOString()}\n`);
  let clock = Date.now();
  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'], max: 2 });
  b.now = () => clock;
  b.sleep = (ms) => void (clock += ms);
  assert.equal(ffuSlotMain(['take', '--wait', '30'], b), 0, b.said.join(''));
  assert.match(b.said.join(''), /held over 15 min/);
  assert.ok(clock - Date.now() >= 14 * 60_000, 'it waited for the stale line, not less');
});

test('w7548: contenders for the lock go in the order they came; a gone contender\'s ticket is dropped', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  fs.mkdirSync(line, { recursive: true });
  const older = path.join(line, `${String(Date.now() - 5000).padStart(15, '0')}-${String(777).padStart(10, '0')}-aaaaaa`);
  const gone = path.join(line, `${String(Date.now() - 9000).padStart(15, '0')}-${String(4242).padStart(10, '0')}-bbbbbb`);
  fs.writeFileSync(older, 'xxxx pid=777\n');
  fs.writeFileSync(gone, 'yyyy pid=4242\n');
  const a = deps(root, 'aaaa1111');
  a.pidRuns = (p) => p !== 4242;
  let slept = 0;
  a.sleep = () => {
    if (++slept === 3) fs.rmSync(older); // the one before it takes and gives back the lock
  };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 3, 'it waited its turn behind the running contender, not behind the gone one');
  assert.ok(!fs.existsSync(gone), "the gone contender's ticket was dropped");
  assert.deepEqual(fs.readdirSync(line), [], 'its own ticket is gone too');
});

test('w7548: a freed slot goes to the worker that waited longest; one that stopped asking holds nothing back', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active') };
  const a = at(root, 'aaaa1111', NOW, { live, owners });
  takeSlot(a, { remote });
  const b = at(root, 'bbbb2222', NOW + 60_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], b), 4, 'b asks first and is refused');
  const c = at(root, 'cccc3333', NOW + 90_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], c), 4, 'c asks after b');
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222', 'cccc3333']);
  releaseSlot(a);
  // c (a repeat taker) looks first after the release: the slot is b's, who is still asking.
  const c2 = at(root, 'cccc3333', NOW + 120_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], c2), 4);
  assert.match(c2.said.join(''), /1 worker\(s\) asked for an ffu slot before you and still wait \(bbbb2222\)/);
  const b2 = at(root, 'bbbb2222', NOW + 150_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], b2), 0, b2.said.join(''));
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['cccc3333'], 'b left the line with its slot');
  const l = at(root, 'cccc3333', NOW + 150_000, { live, owners });
  assert.equal(ffuSlotMain(['list'], l), 0);
  assert.match(l.out.join(''), /^waiting\tcccc3333\t/m);

  // b gives it back; d asks, while c stopped asking 4 min ago (a wake_me): d is not held back by c.
  releaseSlot(b2);
  const d = at(root, 'dddd4444', NOW + 150_000 + 4 * 60_000, { live: [...live, 'dddd4444'], owners: { ...owners, dddd4444: own('active') } });
  assert.equal(ffuSlotMain(['take'], d), 0, d.said.join(''));
});

test('w7581: back-to-back waits keep their place: a slot freed in the gap between two takes stays the waiter\'s', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  // b waited long (its first refusal 40 min ago, asking again every few minutes), then its take --wait ended.
  for (let m = 0; m <= 40; m += 5) assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + m * 60_000, { live, owners })), 4);
  // The slot frees 90 s after b's wait ended, and c, new, asks first: refused, b is still in line and counted as asking.
  releaseSlot(at(root, 'aaaa1111', NOW + 41 * 60_000, { live, owners }));
  assert.equal(ffuSlotMain(['take'], at(root, 'cccc3333', NOW + 41.5 * 60_000, { live, owners })), 4);
  // b's next wait starts 2.5 min after the last: it gets the slot.
  const b = at(root, 'bbbb2222', NOW + 42.5 * 60_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], b), 0, b.said.join(''));
});

test('w7581: the slot report names the waiters in line, and take --wait says once, after 20 min, that a move needs a turn end', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 1 }), { remote });
  let clock = NOW + 60_000;
  const b = at(root, 'bbbb2222', clock, { live, owners, max: 1 });
  b.now = () => clock;
  b.sleep = (ms) => void (clock += ms);
  assert.equal(ffuSlotMain(['take', '--branch', 'w7581-b', '--wait', '25'], b), 4);
  const said = b.said.join('');
  assert.equal(said.match(/FF Factory can move you/g)?.length, 1, said);
  assert.match(said, /you have waited 20 min in line here; .*between turns/);
  const r = slotsReport(b);
  assert.deepEqual(r.waiters?.map((w) => [w.session, w.since, w.branch]), [['bbbb2222', new Date(NOW + 60_000).toISOString(), 'w7581-b']]);
});

test('w7548: a refused take fetches the shared clone at most every FETCH_FRESH_MS; a take that gets a slot always fetches', (t) => {
  const { root, remote } = world(t);
  const count = (d: FfuSlotDeps) => {
    let n = 0;
    const g = d.git;
    d.git = (args, cwd, env) => {
      // the shared clone's fetch from origin (a slot clone's refs then come from it: w5616)
      if (args[0] === 'fetch' && args.at(-1) === 'origin') n++;
      return g(args, cwd, env);
    };
    return () => n;
  };
  const a = deps(root, 'aaaa1111', { max: 1 });
  a.now = () => Date.now();
  const fa = count(a);
  takeSlot(a, { remote });
  assert.equal(fa(), 1);
  const b = deps(root, 'bbbb2222', { max: 1, live: ['aaaa1111', 'bbbb2222'] });
  b.now = () => Date.now();
  const fb = count(b);
  for (let i = 0; i < 3; i++) assert.equal(ffuSlotMain(['take'], b), 4);
  assert.equal(fb(), 0, 'three refused takes within 2 min of the last fetch: none fetched');
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(fa(), 2, 'a take that gets (or keeps) a slot fetches even when the last fetch is fresh');
});

test('review w7552 P2-1: a waiter is never set aside a slot it holds itself, so another worker may take it', () => {
  const slot = (id: string, holder?: string) => ({ id, ...(holder ? { holder } : {}) });
  const w = (session: string) => ({ session, since: '2026-12-01T22:00:00Z', seen: '2026-12-01T22:00:00Z' });
  // H holds slot1 (free for others: stale, its work rescued first) and waits for a second slot: slot1 is no use to H.
  assert.deepEqual(setAside([w('hhhh')], [slot('slot1', 'hhhh')], 0), { left: [slot('slot1', 'hhhh')], makeable: 0, served: 0 });
  // Two waiters, two free slots, one held by the first: each gets one it can use, nothing is left for a third.
  const two = setAside([w('hhhh'), w('wwww')], [slot('slot1', 'hhhh'), slot('slot2')], 0);
  assert.deepEqual([two.left.length, two.served], [0, 2]);
  // A new slot the cap allows goes to a waiter when no free one suits it.
  assert.deepEqual(setAside([w('hhhh')], [slot('slot1', 'hhhh')], 1), { left: [slot('slot1', 'hhhh')], makeable: 0, served: 1 });
});

test('review w7552 P2-2: a lock ticket nobody rewrote for a minute is dropped even if its pid runs again (Windows reuses pids)', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  fs.mkdirSync(line, { recursive: true });
  const old = Date.now() - 5 * 60_000;
  const reused = path.join(line, `${String(old).padStart(15, '0')}-${String(777).padStart(10, '0')}-aaaaaa`);
  fs.writeFileSync(reused, `xxxx pid=777 seen=${old}\n`);
  const a = deps(root, 'aaaa1111');
  a.pidRuns = () => true;
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 0, 'it did not wait behind the stale ticket');
  assert.ok(!fs.existsSync(reused));
});

test('w7548 EPERM: a live ticket caught mid-rewrite (empty) is kept, not dropped as stale', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  fs.mkdirSync(line, { recursive: true });
  const old = Date.now() - 5 * 60_000;
  const live = path.join(line, `${String(old).padStart(15, '0')}-${String(777).padStart(10, '0')}-aaaaaa`);
  fs.writeFileSync(live, ''); // the waiter's writeFileSync has truncated it and not yet written
  const a = deps(root, 'aaaa1111');
  a.pidRuns = () => true;
  let slept = 0;
  a.sleep = () => {
    slept++;
    if (slept === 2) fs.rmSync(live); // the waiter ahead goes
  };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.ok(slept >= 2, 'it waited behind the live ticket');
});

test('w7548 EPERM: fileBusy names the Windows errors of a file in use', () => {
  const err = (code: string) => Object.assign(new Error(code), { code });
  assert.ok(fileBusy(err('EPERM')) && fileBusy(err('EBUSY')) && fileBusy(err('EACCES')));
  assert.ok(!fileBusy(err('ENOENT')) && !fileBusy(new Error('x')));
});

test('review w7566: an empty ticket ages by its mtime; a dead pid drops it at once; an unreadable one is still aged', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  fs.mkdirSync(line, { recursive: true });
  const old = Date.now() - 5 * 60_000;
  const name = (pid: number, tag: string) => path.join(line, `${String(old).padStart(15, '0')}-${String(pid).padStart(10, '0')}-${tag}`);
  // A take killed mid-write whose pid runs again (Windows reuse): its empty ticket last changed 5 min ago, so it is dropped.
  const reused = name(777, 'aaaaaa');
  fs.writeFileSync(reused, '');
  fs.utimesSync(reused, old / 1000, old / 1000);
  // A dead pid's empty ticket, written just now: dropped at once by the pid check.
  const dead = name(888, 'bbbbbb');
  fs.writeFileSync(dead, '');
  // A ticket whose read fails EPERM every time (another account's ACL), stale by mtime: dropped, not kept for good.
  const locked = name(999, 'cccccc');
  fs.writeFileSync(locked, 'x');
  fs.utimesSync(locked, old / 1000, old / 1000);
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === locked) throw Object.assign(new Error('EPERM'), { code: 'EPERM', path: locked });
    return (read as (...a: unknown[]) => unknown)(p, ...rest);
  });
  const a = deps(root, 'aaaa1111');
  a.pidRuns = (pid) => pid !== 888;
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 0, 'it waited behind none of them');
  assert.ok(!fs.existsSync(reused) && !fs.existsSync(dead) && !fs.existsSync(locked));
});

const busy = (code: string, p: string) => Object.assign(new Error(`${code}, busy: '${p}'`), { code, path: p });

test('review w7568: a lock folder that fails busy a few times is polled, and one that keeps failing is said with its code', (t) => {
  const { root, remote } = world(t);
  const lock = path.join(root, 'ffu-sandboxes', '.lock');
  const mkdir = fs.mkdirSync;
  let fails = 2;
  t.mock.method(fs, 'mkdirSync', (p: fs.PathLike, ...rest: unknown[]) => {
    if (p === lock && fails > 0) {
      fails--;
      throw busy('EPERM', lock);
    }
    return (mkdir as (...a: unknown[]) => unknown)(p, ...rest);
  });
  const a = deps(root, 'aaaa1111');
  let slept = 0;
  a.sleep = () => void slept++;
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 2, 'it polled past the delete-pending folder');
  // A folder that fails every time: the take ends within seconds of polls, naming the code, not after 10 min as a held lock.
  fails = Infinity;
  const b = deps(root, 'bbbb2222');
  slept = 0;
  b.sleep = () => void slept++;
  assert.throws(() => takeSlot(b, { remote }), /could not be made: EPERM 20 times in a row/);
  assert.equal(slept, 19);
});

test('review w7568: an owner file that cannot be written leaves no ownerless lock behind', (t) => {
  const { root, remote } = world(t);
  const lock = path.join(root, 'ffu-sandboxes', '.lock');
  const owner = path.join(lock, 'owner');
  const write = fs.writeFileSync;
  let fails = 1;
  t.mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === owner && fails > 0) {
      fails--;
      throw busy('EBUSY', owner);
    }
    return (write as (...a: unknown[]) => unknown)(p, ...rest);
  });
  const a = deps(root, 'aaaa1111');
  let slept = 0;
  a.sleep = () => {
    slept++;
    assert.ok(!fs.existsSync(lock), 'the ownerless lock was removed before the next poll');
  };
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(slept, 1, 'one poll, not a 10 min wait behind itself');
  // Any other owner-file error is thrown, and the lock is still removed.
  t.mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (p === owner) throw busy('ENOSPC', owner);
    return (write as (...a: unknown[]) => unknown)(p, ...rest);
  });
  assert.throws(() => takeSlot(deps(root, 'bbbb2222'), { remote }), /ENOSPC/);
  assert.ok(!fs.existsSync(lock));
});

test('review w7568: take --wait rides out 5 lock-file errors in a row, then names a permissions problem', (t) => {
  const { root, remote } = world(t);
  const line = path.join(root, 'ffu-sandboxes', '.lock-line');
  const write = fs.writeFileSync;
  t.mock.method(fs, 'writeFileSync', (p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
    if (typeof p === 'string' && path.dirname(p) === line) throw busy('EACCES', p);
    return (write as (...a: unknown[]) => unknown)(p, ...rest);
  });
  const a = deps(root, 'aaaa1111');
  let slept = 0;
  a.sleep = () => void slept++;
  assert.throws(() => takeSlotWaiting(a, { remote }, 9), /failed 6 times in a row: EACCES.*permissions/s);
  assert.equal(slept, 5);
  assert.equal(a.said.filter((s) => /a file error on the slots' lock/.test(s)).length, 5);
});

test('w5616 (review w7766 2): a lock held past its wait answers 5 to the daemon\'s one-try run, so it looks again, and 3 elsewhere', (t) => {
  const { root } = world(t);
  const lock = path.join(root, 'ffu-sandboxes', '.lock');
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner'), `live5678 ${new Date().toISOString()}\n`);
  const before = process.env.FF_FFU_SLOT_LEASE;
  t.after(() => (before === undefined ? delete process.env.FF_FFU_SLOT_LEASE : (process.env.FF_FFU_SLOT_LEASE = before)));
  for (const [lease, code] of [[undefined, 3], ['run', 5]] as const) {
    if (lease === undefined) delete process.env.FF_FFU_SLOT_LEASE;
    else process.env.FF_FFU_SLOT_LEASE = lease;
    let clock = Date.now();
    const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'], max: 2 });
    b.now = () => clock;
    b.sleep = (ms) => void (clock += ms);
    assert.equal(ffuSlotMain(['take'], b), code, `${lease ?? 'no lease'}: ${b.said.join('')}`);
  }
});


test("w7946: a slot's cargo runner starts the workers' node, never the daemon's, and a runner node that is gone is caught and rewritten", (t) => {
  // LothDesktop, 2026-12-03: the daemon's slot report wrote its own node (V:/ffw/daemon/node-v24.22.1, closed to Low workers)
  // into every slot, and `cargo test` there failed with "Access is denied".
  const R = 'V:\\ffw';
  const agent = path.win32.join(R, 'tools', 'node', 'node.exe');
  const daemonNode = path.win32.join(R, 'daemon', 'node-v24.22.1', 'node.exe');
  const has = (...files: string[]) => (p: string) => files.includes(p);
  assert.equal(slotRunnerNode(R, 'win32', has(agent, daemonNode), daemonNode), agent, "the daemon's report names the agent node");
  assert.equal(slotRunnerNode(R, 'win32', has(agent), agent), agent, "a worker's take names the same node");
  assert.equal(slotRunnerNode(R, 'win32', has(daemonNode), daemonNode), undefined, 'no agent node yet: no runner, never the daemon node');
  const posixNode = '/srv/ffw/daemon/node-v24/bin/node';
  assert.equal(slotRunnerNode('/srv/ffw', 'linux', has(posixNode), posixNode), posixNode, 'macOS and Linux: the node the shims run');
  assert.equal(slotRunnerNode('/srv/ffw', 'darwin', has(), '/gone/node'), undefined, 'a node that is gone is never named');

  assert.equal(cargoConfigRunnerNode('[build]\nincremental = false\n'), undefined);
  assert.equal(cargoConfigRunnerNode(`[target.'cfg(all())']\nrunner = ["V:/ffw/daemon/node-v24.22.1/node.exe", "--experimental-strip-types", "V:/ffw/ffu-sandboxes/slot2/.cargo/ffu-test-runner.ts"]\n`), 'V:/ffw/daemon/node-v24.22.1/node.exe');

  const { root } = world(t);
  const cfgFile = path.join(root, 'ffu-sandboxes', 'slot2', '.cargo', 'config.toml');
  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  const gone = path.join(root, 'daemon', 'node-v0.0.0', 'node.exe').split(path.sep).join('/');
  fs.writeFileSync(cfgFile, `[build]\nincremental = false\n[target.'cfg(all())']\nrunner = [${JSON.stringify(gone)}, "runner.ts"]\n`);
  assert.match(slotRunnerProblem(root, 'slot2') ?? '', /slot2's cargo runner names .*node-v0\.0\.0/, 'the check catches a runner node that is not there');
  // the same code path the take and the daemon's slot report (refreshSlotCargoConfigs) run, so an update repairs every slot
  writeSlotCargoConfig(root, 'slot2');
  assert.equal(slotRunnerProblem(root, 'slot2'), undefined, 'the rewrite names a node that is there, or none');
  assert.doesNotMatch(fs.readFileSync(cfgFile, 'utf8'), /node-v0\.0\.0/);
  assert.equal(slotRunnerProblem(root, 'slot9'), undefined, 'a slot with no config has no problem');

  // the parser reads what the writer writes, node flags included
  const fake = path.join(root, 'fake-node', 'node');
  fs.mkdirSync(path.dirname(fake), { recursive: true });
  fs.writeFileSync(fake, '');
  writeSlotCargoConfig(root, 'slot2', fake, undefined, ['--experimental-strip-types']);
  assert.equal(cargoConfigRunnerNode(fs.readFileSync(cfgFile, 'utf8')), fake.split(path.sep).join('/'));
  assert.equal(slotRunnerProblem(root, 'slot2'), undefined);
  // a Windows runner in the daemon's folder is caught even where a Low worker's existence check answers true
  const inDaemon = path.join(root, 'daemon', 'node-v24.22.1', 'node.exe');
  fs.mkdirSync(path.dirname(inDaemon), { recursive: true });
  fs.writeFileSync(inDaemon, '');
  writeSlotCargoConfig(root, 'slot2', inDaemon);
  assert.match(slotRunnerProblem(root, 'slot2', fs.existsSync, 'win32') ?? '', /in the daemon's folder/);
  assert.equal(slotRunnerProblem(root, 'slot2', fs.existsSync, 'linux'), undefined, "off Windows the daemon's node is the shims' node");
});

test('w8459: crlfCopies picks the LF files written CRLF, not an eol=crlf file, a binary or one committed CRLF', () => {
  const out = [
    'i/lf    w/crlf  attr/                 \tCargo.toml',
    'i/lf    w/crlf  attr/text eol=crlf    \trun.cmd',
    'i/lf    w/lf    attr/                 \tsrc/lib.rs',
    'i/-text w/-text attr/-text            \tsave.bin',
    'i/crlf  w/crlf  attr/                 \told.txt',
    'i/lf    w/crlf  attr/                 \tdir with space/a.json\r',
    '',
  ].join('\n');
  assert.deepEqual(crlfCopies(out), ['Cargo.toml', 'dir with space/a.json']);
  // -z: NUL-separated entries, paths unquoted (as lfCheckout reads them)
  const z = ['i/lf    w/crlf  attr/                 \tünï cödé.rs', 'i/lf    w/crlf  attr/text eol=crlf    \trun.cmd', 'i/lf    w/lf    attr/                 \ta.rs', ''].join('\0');
  assert.deepEqual(crlfCopies(z), ['ünï cödé.rs']);
});

test("w8459: slots check out LF as committed: the shared clone sets core.autocrlf=input, and a take rewrites an older checkout's CRLF copies once, keeping *.cmd eol=crlf", (t) => {
  const { root, remote } = world(t);
  // origin gains a .gitattributes eol rule and a .cmd file, as ffu has
  const work = path.join(path.dirname(remote), 'w8459');
  git(['clone', '-q', remote, work]);
  git(['config', 'user.email', 't@example.com'], work);
  git(['config', 'user.name', 't'], work);
  fs.writeFileSync(path.join(work, '.gitattributes'), '*.cmd text eol=crlf\n');
  fs.writeFileSync(path.join(work, 'run.cmd'), '@echo off\necho hi\n');
  fs.writeFileSync(path.join(work, 'data.json'), '{\n  "a": 1\n}\n');
  git(['add', '.'], work);
  git(['commit', '-qm', 'attrs'], work);
  git(['push', '-q', 'origin', 'main'], work);
  const a = deps(root, 'aaaa1111');
  const id = takeSlot(a, { remote });
  const wt = slotCheckout(root, id);
  const repo = path.join(path.dirname(path.dirname(wt)), 'repo');
  assert.equal(git(['config', '--local', '--get', 'core.autocrlf'], repo), 'input');
  const crs = (f: string) => (fs.readFileSync(path.join(wt, f), 'latin1').match(/\r/g) ?? []).length;
  assert.equal(crs('Cargo.toml'), 0);
  assert.equal(crs('run.cmd'), 2, 'the eol=crlf rule still holds');
  assert.deepEqual(releaseSlot(a), [id]);
  // a checkout written before the fix, under core.autocrlf=true: CRLF copies of the LF files, status clean
  for (const f of ['Cargo.toml', 'data.json']) fs.rmSync(path.join(wt, f));
  git(['-c', 'core.autocrlf=true', 'checkout', '--', 'Cargo.toml', 'data.json'], wt);
  assert.equal(crs('Cargo.toml'), 1);
  // the index records the CRLF copies' stat, so status is clean under input too; an index newer than the files, as an old
  // checkout's is, keeps git from comparing their content again (racy git)
  const later = new Date(Date.now() + HOUR);
  fs.utimesSync(git(['rev-parse', '--path-format=absolute', '--git-path', 'index'], wt), later, later);
  assert.equal(git(['status', '--porcelain'], wt), '', 'CRLF copies the index has the stat of are no change under input');
  const b = deps(root, 'bbbb2222');
  assert.equal(takeSlot(b, { remote }), id);
  assert.equal(crs('Cargo.toml'), 0);
  assert.equal(crs('data.json'), 0);
  assert.equal(crs('run.cmd'), 2);
  assert.ok(b.said.some((s) => s.includes('rewrote 2 file(s)')), b.said.join(''));
  assert.deepEqual(releaseSlot(b), [id]);
  // nothing left to rewrite: the next take says nothing of it
  const c = deps(root, 'cccc3333');
  assert.equal(takeSlot(c, { remote }), id);
  assert.ok(!c.said.some((s) => s.includes('rewrote')), c.said.join(''));
});

// w8522: on m3 (2026-12-05 22:36Z to 2026-12-06 00:42Z) three passes in a row were cut off by daemon updates in their slow steps
// while every slot was held, so the cap step, the only one that swept a held slot, never ran and the targets grew to 25 GB.
// ffuFirstSweepMode gives the first step the cap step's verdicts for held slots: warn lists them, on takes them, off as before.
test('w8522: the first step sweeps a held, idle slot with ffuFirstSweepMode on, lists it in warn (the default), leaves it off', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8522-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const tg = unitTarget(root, 'slot1');
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot1', holder: 'live0004' }] }));
  const inUse = [path.join(root, 'tmp', 'ffa-live0004')];
  const listedOf = (p: { listed?: { path: string; why: string }[] }) => (p.listed ?? []).filter((l) => l.why.startsWith('warn-only (ffuFirstSweepMode'));

  const on = await plan(root, { inUse, scope: 'ffu-slots-sweep', settings: { ffuFirstSweepMode: 'on' } });
  const it = on.items.find((i) => i.rule === 'ffu-slot-target');
  assert.equal(it?.path, tg);
  assert.deepEqual(sweptHashes(it), ['2222222222222222', '4444444444444444'], 'only the superseded sim and the dependency only it used');
  assert.equal(it?.ffuSlot, undefined, 'a sweep of a held slot carries no slot mark (the mark refuses an item whose holder runs)');
  assert.deepEqual(listedOf(on), []);

  const warn = await plan(root, { inUse, scope: 'ffu-slots-sweep' });
  assert.deepEqual(ffuItems(root, warn), [], 'warn removes nothing');
  const l = listedOf(warn);
  assert.deepEqual(l.map((x) => rel(root, x.path)), ['ffu-sandboxes/slot1/target']);
  assert.match(l[0].why, /^warn-only \(ffuFirstSweepMode warn, w8522\): the first step would take /);

  const off = await plan(root, { inUse, scope: 'ffu-slots-sweep', settings: { ffuFirstSweepMode: 'off' } });
  assert.deepEqual(ffuItems(root, off), []);
  assert.deepEqual(listedOf(off), []);
  assert.equal((off as { held?: unknown[] }).held, undefined, 'off: a held slot is not looked at, as before w8522');
  assert.ok(fs.existsSync(path.join(tg, 'debug', '.fingerprint')), 'planning removes nothing');

  // The first part (scope 'ffu-slots') is the w6044 step in every mode: the held slot is not looked at there.
  for (const m of ['on', 'warn', 'off']) {
    const first = await plan(root, { inUse, scope: 'ffu-slots', settings: { ffuFirstSweepMode: m } });
    assert.deepEqual(ffuItems(root, first), [], m);
    assert.equal((first as { held?: unknown[] }).held, undefined, m);
    assert.deepEqual(listedOf(first), [], m);
  }
});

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

test('w8522: ffuFirstSweepMode parses on, warn and off, falls back to warn, and the daemon says it at start', async () => {
  const { runnerFirstSettings, ffuFirstSweepModeLine } = await import('./installLeftovers.ts');
  assert.equal(installLeftoverSettings({}).ffuFirstSweepMode, 'warn');
  for (const m of ['on', 'warn', 'off'] as const) assert.equal(runnerFirstSettings({ ffuFirstSweepMode: m }).ffuFirstSweepMode, m);
  assert.equal(runnerFirstSettings({ ffuFirstSweepMode: 'yes' }).ffuFirstSweepMode, 'warn');
  assert.equal(runnerFirstSettings({ runnerFirstMode: 'off' }).runnerFirstMode, 'off', 'the runner switch still reads beside it');
  assert.match(ffuFirstSweepModeLine({}), /first step's second part: warn \(the default\) \(w8522\)$/);
  assert.match(ffuFirstSweepModeLine({ ffuFirstSweepMode: 'on' }), /: on \(daemon.json ffuFirstSweepMode\)/);
  assert.match(ffuFirstSweepModeLine({ ffuFirstSweepMode: 1 }), /: warn \(daemon.json ffuFirstSweepMode 1 is not/);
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

// w8597: the slots while others wait (LothDesktop, 2026-12-06: 1225a205 held slot1 47 min unused while five workers waited,
// urgent w8564 among them).
const ownP = (status: string, priority: 'low' | 'normal' | 'high' | 'urgent'): Owners[string] => ({ requests: [{ id: 'w1', status, with: true, priority }] });

test('w8597: namesPath finds a slot folder in a command line in its Windows, forward-slash and Git Bash forms, not a longer name', () => {
  const dir = 'V:\\ffw\\ffu-slots\\slot1';
  assert.ok(namesPath('rustc --crate-name ffu --out-dir V:\\ffw\\ffu-slots\\slot1\\target\\debug\\deps -C x', dir));
  assert.ok(namesPath('"V:/ffw/ffu-slots/slot1/target/debug/deps/ffu-1234.exe" --test-threads 4', dir));
  assert.ok(namesPath('bash -c cd /v/ffw/ffu-slots/slot1/ffu && cargo test', dir));
  assert.ok(namesPath('cargo build --manifest-path=v:\\FFW\\ffu-slots\\slot1', dir), 'case and a trailing end');
  assert.ok(!namesPath('rustc --out-dir V:\\ffw\\ffu-slots\\slot10\\target\\debug\\deps', dir), 'slot10 is not slot1');
  assert.ok(!namesPath('rustc --out-dir V:\\ffw\\ffu-slots\\slot2\\target', dir));
  assert.ok(namesPath('/home/w/ffw/ffu-slots/slot1/target/release/ffu', '/home/w/ffw/ffu-slots/slot1'), 'macOS and Linux paths');
  assert.ok(namesPath('cargo test --target-dir=V:\\\\ffw\\\\ffu-slots\\\\slot1=x', dir), 'doubled backslashes and an = after it');
});

test('w8597: slotInUse names the process using a slot, says unknown when the list is unreadable, and nothing otherwise', (t) => {
  const { root, remote } = world(t);
  const a = at(root, 'aaaa1111', NOW);
  takeSlot(a, { remote });
  const s = readSlotState(root).slots[0];
  const tgt = slotTarget(root, 'slot1');
  assert.match(slotInUse(a, s, ['explorer.exe', `rustc --out-dir ${path.join(tgt, 'debug', 'deps')}`]) ?? '', /a running process uses it \(rustc/);
  assert.equal(slotInUse(a, s, undefined), 'unknown');
  assert.equal(slotInUse(a, s, ['explorer.exe', 'claude.exe --resume x']), undefined);
});

test('w8597: while others wait, a running holder on a working request keeps an unused slot 25 min, then gives it up with its work saved', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { branch: 'feat', remote });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), '// not committed\n');
  fs.utimesSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), NOW / 1000, NOW / 1000); // edited at NOW, however long the run
  settle(root, 'slot1');
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const early = at(root, 'bbbb2222', NOW + FFU_SLOT_CONTENDED_IDLE_MS - 60_000, { live, owners });
  early.procs = () => ['explorer.exe'];
  assert.throws(() => takeSlot(early, { remote }), /which runs, used 24 min ago/);
  const late = at(root, 'bbbb2222', NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000, { live, owners });
  late.procs = () => ['explorer.exe'];
  assert.equal(takeSlot(late, { remote }), 'slot1');
  assert.match(late.said.join(''), /saved aaaa1111's work in slot1/);
  const r = readSlotState(root).rescues?.[0];
  assert.equal(git(['show', `${r?.branch}:wip.rs`], remote), '// not committed', 'its work is on origin before the reset');
});

test('w8597: a process using the slot keeps it while its holder runs or within 2 h, not for a stray past that; an unreadable list keeps the older limits', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { remote });
  settle(root, 'slot1');
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const tgt = slotTarget(root, 'slot1').replace(/\\/g, '/');
  const build = `cargo test --target-dir ${/^[A-Za-z]:/.test(tgt) ? `/${tgt[0]!.toLowerCase()}${tgt.slice(2)}` : tgt}`; // Git Bash's form on Windows
  const b = at(root, 'bbbb2222', NOW + FFU_SLOT_IDLE_MS + 60_000, { live, owners });
  b.procs = () => ['explorer.exe', build];
  assert.throws(() => takeSlot(b, { remote }), /a running process uses it \(cargo test/, 'a build running in it, past even the 2 h idle limit');
  // the holder stopped and finished its request while its build still runs: still kept within the 2 h limit
  const gone = at(root, 'bbbb2222', NOW + 60 * 60_000, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } });
  gone.procs = () => [build];
  assert.throws(() => takeSlot(gone, { remote }), /a running process uses it/);
  // the list cannot be read: 30 min unused is kept as before (the older 2 h limit), not freed on the shorter one
  const blind = at(root, 'bbbb2222', NOW + 30 * 60_000, { live, owners });
  blind.procs = () => undefined;
  assert.throws(() => takeSlot(blind, { remote }), /which runs, used 30 min ago/);
  // second review: a leftover process naming a gone holder's slot unused past 2 h (no build writes there) keeps it no more
  const stray = at(root, 'bbbb2222', NOW + FFU_SLOT_IDLE_MS + 2 * 60_000, { live: ['bbbb2222'], owners: { bbbb2222: own('active') } });
  stray.procs = () => [build];
  assert.equal(takeSlot(stray, { remote }), 'slot1', stray.said.join(''));
});

test('w8597: while others wait, a stopped holder (even one on a check-in) or one whose requests all wait gives its slot up after 10 min', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { max: 2 }), { remote });
  takeSlot(at(root, 'cccc3333', NOW, { max: 2, live: ['aaaa1111', 'cccc3333'] }), { remote });
  settle(root, 'slot1');
  settle(root, 'slot2');
  // aaaa1111 stopped on a wake_me with its request open (resumable: kept however long before w8597); cccc3333 runs, blocked on CI
  const owners = { aaaa1111: own('active'), cccc3333: own('blocked'), bbbb2222: own('active') };
  const mk = (when: number) => {
    const d = at(root, 'bbbb2222', when, { live: ['cccc3333', 'bbbb2222'], owners, max: 2 });
    Object.assign(d.facts!, { resumable: ['aaaa1111'] });
    d.procs = () => ['explorer.exe'];
    return d;
  };
  assert.throws(() => takeSlot(mk(NOW + FFU_SLOT_CONTENDED_WAIT_MS - 60_000), { remote }), /stopped until its check-in/);
  const got = takeSlot(mk(NOW + FFU_SLOT_CONTENDED_WAIT_MS + 60_000), { remote });
  assert.ok(['slot1', 'slot2'].includes(got));
  const r = slotsReport(mk(NOW + FFU_SLOT_CONTENDED_WAIT_MS + 60_000));
  assert.deepEqual(r.slots.filter((s) => s.holder === 'bbbb2222').length, 1);
  // with nobody else asking (no take, nobody in line) the older rules hold: the sweep keeps the other slot
  const quiet = at(root, '', NOW + FFU_SLOT_CONTENDED_WAIT_MS + 2 * 60_000, { live: ['cccc3333', 'bbbb2222'], owners, max: 2 });
  Object.assign(quiet.facts!, { resumable: ['aaaa1111'] });
  quiet.procs = () => ['explorer.exe'];
  assert.deepEqual(sweepSlots(quiet), [], 'the sweep frees nothing on the shorter limits while nobody waits');
});

test('w8597: an urgent waiter goes ahead of older normal ones in line and gets the next free slot', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'];
  const owners = { aaaa1111: own('active'), bbbb2222: ownP('active', 'normal'), cccc3333: ownP('active', 'low'), dddd4444: ownP('active', 'urgent') };
  const a = at(root, 'aaaa1111', NOW, { live, owners });
  takeSlot(a, { remote });
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + 60_000, { live, owners })), 4);
  assert.equal(ffuSlotMain(['take'], at(root, 'cccc3333', NOW + 70_000, { live, owners })), 4);
  assert.equal(ffuSlotMain(['take'], at(root, 'dddd4444', NOW + 90_000, { live, owners })), 4, 'urgent, but no slot is free');
  const l = at(root, 'aaaa1111', NOW + 100_000, { live, owners });
  assert.deepEqual(slotsReport(l).waiters?.map((w) => w.session), ['dddd4444', 'bbbb2222', 'cccc3333'], 'by priority, then by when each asked');
  releaseSlot(a);
  const b = at(root, 'bbbb2222', NOW + 120_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], b), 4, 'the older normal waiter is held back for the urgent one');
  assert.match(b.said.join(''), /before you and still wait \(dddd4444\)/);
  assert.equal(ffuSlotMain(['take'], at(root, 'dddd4444', NOW + 130_000, { live, owners })), 0);
});

test('w8597 (review): a take with room makes a new slot and leaves an idle holder\'s alone; the shorter limits wait until none is free', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW, { max: 2 }), { remote });
  settle(root, 'slot1');
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const b = at(root, 'bbbb2222', NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000, { live, owners, max: 2 });
  b.procs = () => ['explorer.exe'];
  assert.equal(takeSlot(b, { remote }), 'slot2', b.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111', 'aaaa1111 keeps its slot1');
});

test('w8597 (review): an urgent worker\'s first take gets a free slot ahead of a normal one already in line', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'dddd4444'];
  const owners = { aaaa1111: own('active'), bbbb2222: ownP('active', 'normal'), dddd4444: ownP('active', 'urgent') };
  const a = at(root, 'aaaa1111', NOW, { live, owners });
  takeSlot(a, { remote });
  assert.equal(ffuSlotMain(['take'], at(root, 'bbbb2222', NOW + 60_000, { live, owners })), 4);
  releaseSlot(a);
  const d = at(root, 'dddd4444', NOW + 90_000, { live, owners });
  assert.equal(ffuSlotMain(['take'], d), 0, d.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'dddd4444');
  assert.deepEqual(readSlotState(root).waiters?.map((w) => w.session), ['bbbb2222'], 'bbbb2222 keeps its place for the next slot');
});

test('w8597 (review): on a partial process view (a Low worker\'s own take) the shorter limits free nothing; the daemon\'s sweep, seeing every process, frees a running holder while another waits', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { remote });
  settle(root, 'slot1');
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const low = at(root, 'bbbb2222', when, { live, owners });
  low.procs = () => ['explorer.exe'];
  low.partialView = () => 'at low integrity the process list is partial (w8544)';
  assert.equal(ffuSlotMain(['take'], low), 4, 'refused, and now in line');
  assert.match(low.said.join(''), /which runs, used 26 min ago/);
  // the daemon (no session, whole view) reports the slot stale on the shorter limit and its sweep frees it
  const daemon = at(root, '', when + 30_000, { live, owners });
  daemon.procs = () => ['explorer.exe'];
  const r = slotsReport(daemon);
  assert.equal(r.slots[0].contended, true, JSON.stringify(r.slots[0]));
  assert.deepEqual(staleSlotsOf(r).map((s) => s.id), ['slot1'], 'the auto sweep acts on a running holder\'s contended slot');
  assert.deepEqual(sweepSlots(daemon), ['slot1']);
  const b = at(root, 'bbbb2222', when + 60_000, { live, owners });
  b.partialView = low.partialView;
  b.procs = low.procs;
  assert.equal(ffuSlotMain(['take'], b), 0, b.said.join(''));
});

test('w8597 (review): the daemon\'s sweep leaves a running holder\'s idle slot alone while nobody waits, and under a build while someone does', (t) => {
  const { root, remote } = world(t);
  takeSlot(at(root, 'aaaa1111', NOW), { remote });
  settle(root, 'slot1');
  const owners = { aaaa1111: own('active') };
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const quiet = at(root, '', when, { live: ['aaaa1111'], owners });
  quiet.procs = () => ['explorer.exe'];
  assert.deepEqual(sweepSlots(quiet), [], 'nobody in line');
  const b = at(root, 'bbbb2222', when, { live: ['aaaa1111', 'bbbb2222'], owners: { ...owners, bbbb2222: own('active') } });
  const build = `rustc --out-dir ${path.join(slotTarget(root, 'slot1'), 'debug', 'deps')}`;
  b.procs = () => [build];
  assert.equal(ffuSlotMain(['take'], b), 4, 'the build keeps it');
  const busy = at(root, '', when + 30_000, { live: ['aaaa1111', 'bbbb2222'], owners: { ...owners, bbbb2222: own('active') } });
  busy.procs = () => [build];
  assert.deepEqual(sweepSlots(busy), [], 'the daemon keeps it while the build runs');
});

test('w8597 (second review): one waiter makes the daemon free one slot, the one unused longest; its holder writing there again gets it back, and no other take resets it under that', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active'), dddd4444: own('active') };
  for (const [who, id] of [['aaaa1111', 'slot1'], ['bbbb2222', 'slot2'], ['cccc3333', 'slot3']] as const) {
    assert.equal(takeSlot(at(root, who, NOW, { live, owners, max: 3 }), { remote }), id);
    fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
  }
  age(root, 'slot1', NOW - 20 * 60_000);
  age(root, 'slot2', NOW - 10 * 60_000);
  age(root, 'slot3', NOW);
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (who: string, w: number) => Object.assign(at(root, who, w, { live, owners, max: 3 }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when)), 4);
  const daemon = Object.assign(at(root, '', when + 30_000, { live, owners, max: 3 }), { procs: () => ['explorer.exe'] });
  assert.deepEqual(slotsReport(daemon).slots.map((s) => !!s.contended), [true, false, false], 'the report marks only the slot the one waiter can take');
  assert.deepEqual(sweepSlots(daemon), ['slot1'], 'one waiter: one slot, the one unused longest');
  // aaaa1111 asks again at once, with dddd4444 still in line: slot1 went to the line, so it is not given back
  const a = at(root, 'aaaa1111', when + 40_000, { live, owners, max: 3 });
  assert.equal(ffuSlotMain(['take'], a), 4, a.said.join(''));
  // aaaa1111 builds there anyway (it was not told): dddd4444's take leaves slot1 alone, and aaaa1111's next take gets it back
  const tw = (when + 60_000) / 1000;
  fs.utimesSync(path.join(slotTarget(root, 'slot1'), 'debug'), tw, tw);
  const dd = low('dddd4444', when + 90_000);
  assert.equal(ffuSlotMain(['take'], dd), 4, dd.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, undefined);
  const a2 = at(root, 'aaaa1111', when + 100_000, { live, owners, max: 3 });
  assert.equal(ffuSlotMain(['take'], a2), 0, a2.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
  assert.match(a2.said.join(''), /gave you back slot1, which a sweep freed while you were unused while other workers waited/);
});

test('w8597 (second review): a holder waiting in line for a second slot keeps the one it has, and a portal that says nothing of the holders frees nothing on the shorter limits', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote }), 'slot1');
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  fs.writeFileSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), 'wip'); // so its own slot cannot switch to the branch
  fs.utimesSync(path.join(slotCheckout(root, 'slot1'), 'wip.rs'), NOW / 1000, NOW / 1000); // edited at NOW, however long the run
  settle(root, 'slot1');
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const a = Object.assign(at(root, 'aaaa1111', when, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take', '--branch', 'other'], a), 4, a.said.join(''));
  const daemon = Object.assign(at(root, '', when + 30_000, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.deepEqual(sweepSlots(daemon), [], 'aaaa1111 waits in line itself');
  // bbbb2222 waits too, and aaaa1111 stops asking (its place lapses): the portal disconnected, the holder's state is unknown
  const b = Object.assign(at(root, 'bbbb2222', when + 4 * 60_000, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], b), 4);
  const blind = Object.assign(at(root, '', when + 4 * 60_000 + 30_000, { live, owners }), { procs: () => ['explorer.exe'] });
  Object.assign(blind.facts!, { connected: false });
  assert.deepEqual(sweepSlots(blind), [], 'unknown state: the shorter limits do not apply');
  const seen = Object.assign(at(root, '', when + 4 * 60_000 + 30_000, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.deepEqual(sweepSlots(seen), ['slot1'], 'with the portal back, aaaa1111 no longer in line, it goes to bbbb2222');
});

test('w8597 (third review): a holder asking for a second branch switches its own clean slot and never takes another worker\'s idle one for it', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  for (const id of ['slot1', 'slot2']) {
    fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
    settle(root, id);
  }
  const a = Object.assign(at(root, 'aaaa1111', NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take', '--branch', 'feat'], a), 0, a.said.join(''));
  const st = readSlotState(root);
  assert.equal(st.slots[0].holder, 'aaaa1111');
  assert.equal(st.slots[0].branch, 'feat', 'its own slot switched');
  assert.equal(st.slots[1].holder, 'bbbb2222', 'bbbb2222 keeps slot2');
});

test('w8597 (third review): a take that sees only part of the processes resets a slot the daemon freed while others waited only within 3 min of the daemon\'s last check, while its old holder still runs; the daemon checks it again each report', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  settle(root, 'slot1');
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (w: number) => Object.assign(at(root, 'bbbb2222', w, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], low(when)), 4);
  const daemon = Object.assign(at(root, '', when + 30_000, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.deepEqual(sweepSlots(daemon), ['slot1']);
  // past FREED_FRESH_MS the Low take cannot tell whether aaaa1111 started a process there since: it keeps the slot for it
  const late = low(when + 30_000 + FREED_FRESH_MS + 60_000);
  assert.equal(ffuSlotMain(['take'], late), 4, late.said.join(''));
  assert.match(late.said.join(''), /sees only part of the processes, so kept for it/);
  // fourth review (liveness): the daemon's next report asks for a check, its sweep finds the slot still unused, and the Low take
  // gets it within FREED_FRESH_MS of that check
  const t1 = when + 30_000 + FREED_FRESH_MS + 70_000;
  const seen = Object.assign(at(root, '', t1, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.equal(slotsReport(seen).slots[0].recheck, true);
  assert.deepEqual(sweepSlots(seen), []);
  const back = low(t1 + 60_000);
  assert.equal(ffuSlotMain(['take'], back), 0, back.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'bbbb2222');
});

/** w8597 (fourth review): one slot held by aaaa1111, used at NOW; bbbb2222 refused on a Low take; the daemon frees slot1. */
function freedWhileWaiting(t: { after: (fn: () => void) => void }) {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  settle(root, 'slot1');
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (w: number) => Object.assign(at(root, 'bbbb2222', w, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], low(when)), 4);
  assert.deepEqual(sweepSlots(Object.assign(at(root, '', when + 30_000, { live, owners }), { procs: () => ['explorer.exe'] })), ['slot1']);
  return { root, live, owners, when, low };
}

test('w8597 (fourth review): a process list that cannot be read keeps a freed slot for its running old holder', (t) => {
  const { root, live, owners, when } = freedWhileWaiting(t);
  const b = Object.assign(at(root, 'bbbb2222', when + 60_000, { live, owners }), { procs: () => undefined });
  assert.equal(ffuSlotMain(['take'], b), 4, b.said.join(''));
  assert.match(b.said.join(''), /process list cannot be read, so kept for it/);
});

test('w8597 (fourth review): an edit in a freed checkout counts as use: no take resets it under its old holder', (t) => {
  const { root, when, low } = freedWhileWaiting(t);
  const f = path.join(slotCheckout(root, 'slot1'), 'edit.rs');
  fs.writeFileSync(f, '// written after the free\n');
  fs.utimesSync(f, (when + 40_000) / 1000, (when + 40_000) / 1000);
  const b = low(when + 60_000);
  assert.equal(ffuSlotMain(['take'], b), 4, b.said.join(''));
  assert.match(b.said.join(''), /written to 0 min ago since, so kept for it/);
  assert.ok(fs.existsSync(f), 'the edit is where it was');
});

test('w8597 (fourth review): the lowest priority holder gives up its slot first, and a lower priority waiter never frees a higher one\'s', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'cccc3333', 'dddd4444', 'eeee5555'];
  const owners = { aaaa1111: ownP('active', 'urgent'), cccc3333: ownP('active', 'low'), dddd4444: own('active'), eeee5555: ownP('active', 'low') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'cccc3333', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  for (const id of ['slot1', 'slot2']) fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
  age(root, 'slot1', NOW - 5 * 60_000);
  age(root, 'slot2', NOW);
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (who: string, w: number) => Object.assign(at(root, who, w, { live, owners, max: 2 }), { procs: () => ['explorer.exe'], partialView: partial });
  const daemon = (w: number) => Object.assign(at(root, '', w, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when)), 4);
  assert.deepEqual(sweepSlots(daemon(when + 30_000)), ['slot2'], 'the low holder\'s, though the urgent one is unused longer');
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when + 60_000)), 0);
  age(root, 'slot2', when + 60_000);
  // a low waiter now: the urgent holder, unused far past the limit, keeps slot1
  assert.equal(ffuSlotMain(['take'], low('eeee5555', when + 90_000)), 4);
  assert.deepEqual(sweepSlots(daemon(when + 120_000)), []);
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
});

test('w8597 (fifth review): the old holder that edited its freed checkout gets it back on its next take, edit and all', (t) => {
  const { root, live, owners, when } = freedWhileWaiting(t);
  const f = path.join(slotCheckout(root, 'slot1'), 'edit.rs');
  fs.writeFileSync(f, '// written after the free\n');
  fs.utimesSync(f, (when + 40_000) / 1000, (when + 40_000) / 1000);
  const a = Object.assign(at(root, 'aaaa1111', when + 70_000, { live, owners }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take'], a), 0, a.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
  assert.ok(fs.existsSync(f), 'its edit is where it was');
});

test('w8597 (fifth review): a held checkout edited within the limit is kept, though git and its target say unused', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active') };
  takeSlot(at(root, 'aaaa1111', NOW, { live, owners }), { remote });
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  settle(root, 'slot1');
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 60_000;
  const f = path.join(slotCheckout(root, 'slot1'), 'wip.rs');
  fs.writeFileSync(f, '// being edited\n');
  fs.utimesSync(f, (when - 60_000) / 1000, (when - 60_000) / 1000);
  const partial = () => 'at low integrity the process list is partial (w8544)';
  assert.equal(ffuSlotMain(['take'], Object.assign(at(root, 'bbbb2222', when, { live, owners }), { procs: () => ['explorer.exe'], partialView: partial })), 4);
  assert.deepEqual(sweepSlots(Object.assign(at(root, '', when + 30_000, { live, owners }), { procs: () => ['explorer.exe'] })), [], 'edited 90 s before the sweep');
  assert.equal(readSlotState(root).slots[0].holder, 'aaaa1111');
  assert.ok(fs.existsSync(f));
});

test('w8597 (fifth review): an urgent and a low waiter free one normal holder\'s slot, not two (the low one takes no normal holder\'s)', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'cccc3333', 'dddd4444', 'eeee5555'];
  const owners = { aaaa1111: own('active'), cccc3333: own('active'), dddd4444: ownP('active', 'urgent'), eeee5555: ownP('active', 'low') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'cccc3333', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  for (const id of ['slot1', 'slot2']) {
    fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
    settle(root, id);
  }
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (who: string, w: number) => Object.assign(at(root, who, w, { live, owners, max: 2 }), { procs: () => ['explorer.exe'], partialView: partial });
  assert.equal(ffuSlotMain(['take'], low('eeee5555', when)), 4);
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when + 5_000)), 4);
  const daemon = Object.assign(at(root, '', when + 30_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(sweepSlots(daemon).length, 1, 'one slot, for the urgent waiter');
  assert.equal(ffuSlotMain(['take'], low('dddd4444', when + 60_000)), 0);
});

test('w8597 (fifth review): a slot freed for a worker with none is not another holder\'s second', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'bbbb2222', 'cccc3333'];
  const owners = { aaaa1111: own('active'), bbbb2222: own('active'), cccc3333: own('active') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'bbbb2222', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  fs.mkdirSync(path.join(slotTarget(root, 'slot1'), 'debug'), { recursive: true });
  settle(root, 'slot1');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), 'wip.rs'), 'wip'); // so its own slot cannot switch
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  age(root, 'slot2', when);
  const partial = () => 'at low integrity the process list is partial (w8544)';
  const low = (who: string, w: number) => Object.assign(at(root, who, w, { live, owners, max: 2 }), { procs: () => ['explorer.exe'], partialView: partial });
  // bbbb2222 asks for a second branch first, so it stands ahead of cccc3333 in line
  const b0 = Object.assign(at(root, 'bbbb2222', when - 10_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take', '--branch', 'other'], b0), 4, b0.said.join(''));
  assert.equal(ffuSlotMain(['take'], low('cccc3333', when)), 4);
  assert.deepEqual(sweepSlots(Object.assign(at(root, '', when + 30_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] })), ['slot1']);
  const b = Object.assign(at(root, 'bbbb2222', when + 40_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take', '--branch', 'other'], b), 4, b.said.join(''));
  const c = low('cccc3333', when + 50_000);
  assert.equal(ffuSlotMain(['take'], c), 0, c.said.join(''));
  assert.equal(readSlotState(root).slots[0].holder, 'cccc3333');
});

test('w8597 (seventh review): a take that sees every process pairs freed slots with askers too: a low worker takes no normal holder\'s slot beside an urgent waiter', (t) => {
  const { root, remote } = world(t);
  const live = ['aaaa1111', 'cccc3333', 'dddd4444', 'eeee5555'];
  const owners = { aaaa1111: own('active'), cccc3333: own('active'), dddd4444: ownP('active', 'urgent'), eeee5555: ownP('active', 'low') };
  assert.equal(takeSlot(at(root, 'aaaa1111', NOW, { live, owners, max: 2 }), { remote }), 'slot1');
  assert.equal(takeSlot(at(root, 'cccc3333', NOW, { live, owners, max: 2 }), { remote }), 'slot2');
  for (const id of ['slot1', 'slot2']) {
    fs.mkdirSync(path.join(slotTarget(root, id), 'debug'), { recursive: true });
    settle(root, id);
  }
  const when = NOW + FFU_SLOT_CONTENDED_IDLE_MS + 2 * 60_000;
  const partial = () => 'at low integrity the process list is partial (w8544)';
  assert.equal(ffuSlotMain(['take'], Object.assign(at(root, 'dddd4444', when, { live, owners, max: 2 }), { procs: () => ['explorer.exe'], partialView: partial })), 4);
  // eeee5555's take sees every process (the daemon's under the lease, or macOS)
  const e = Object.assign(at(root, 'eeee5555', when + 10_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take'], e), 4, e.said.join(''));
  assert.deepEqual(readSlotState(root).slots.map((s) => s.holder), ['aaaa1111', 'cccc3333'], 'both kept: the one slot the line may have is the urgent waiter\'s');
  const u = Object.assign(at(root, 'dddd4444', when + 20_000, { live, owners, max: 2 }), { procs: () => ['explorer.exe'] });
  assert.equal(ffuSlotMain(['take'], u), 0, u.said.join(''));
});

test('w8597 (seventh review): a stalled request counts for its worker\'s priority', () => {
  const f = { connected: true, live: [], owners: { aaaa1111: { requests: [{ id: 'w1', status: 'stalled', priority: 'urgent' }] } } } as never;
  assert.equal(sessionPriority(f, 'aaaa1111'), priorityRank('urgent'));
});

test('w8597 (seventh review): the leftovers sweep keeps a slot freed while others waited as its old holder\'s until someone takes it', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8597l-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  target(root, 'slot2', 8 * 24);
  target(root, 'slot3', 8 * 24);
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [{ id: 'slot2', freedFrom: 'gone0002', freedContended: true }, { id: 'slot3', freedFrom: 'live0001', freedContended: true }] }));
  const p = await plan(root, { inUse: [path.join(root, 'tmp', 'ffa-live0001')] });
  assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot2/target', 'ffu-sandboxes/slot3/target/debug/incremental'], 'slot3 stays warm as live0001\'s; slot2\'s old holder is gone');
});

// w5616 (lease stage 2): each slot's checkout is a clone of its own that borrows the shared clone's objects.
const slotIsClone = (wt: string) => fs.statSync(path.join(wt, '.git')).isDirectory();

test('w5616: a fresh take makes the checkout a clone of its own: it borrows the shared clone\'s objects, its commits stay in it, and the shared clone keeps what slots borrow', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { branch: 'feat', remote });
  const wt = slotCheckout(root, 'slot1');
  assert.ok(slotIsClone(wt), 'its .git is a folder');
  assert.equal(fs.readFileSync(path.join(wt, '.git', 'objects', 'info', 'alternates'), 'utf8').trim(), path.resolve(repo, 'objects').replace(/\\/g, '/'));
  assert.deepEqual(fs.readdirSync(path.join(wt, '.git', 'objects', 'pack')), [], 'no objects of its own: they are borrowed');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'feat');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'feat@{upstream}'], wt), 'origin/feat');
  assert.equal(git(['config', '--get', 'remote.origin.url'], wt), git(['config', '--get', 'remote.origin.url'], repo), 'it pushes where the shared clone fetches from');
  assert.equal(git(['config', '--local', '--get', 'core.autocrlf'], wt), 'input');
  assert.equal(git(['config', '--local', '--get', 'core.hooksPath'], wt), git(['config', '--local', '--get', 'core.hooksPath'], repo));
  assert.equal(git(['config', '--local', '--get', 'gc.pruneExpire'], repo), 'never');
  assert.ok(!fs.existsSync(path.join(repo, 'worktrees')) || fs.readdirSync(path.join(repo, 'worktrees')).length === 0, 'no worktree of the shared clone');
  // A commit in the slot is the slot's alone: the shared clone (every slot's) never sees it.
  fs.writeFileSync(path.join(wt, 'mine.rs'), '// mine\n');
  git(['add', '-A'], wt);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'mine'], wt);
  const sha = git(['rev-parse', 'HEAD'], wt);
  assert.notEqual(spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: repo, env: GIT_ENV }).status, 0, 'the slot\'s commit is not in the shared clone');
  // A worker that set gc.pruneExpire on the shared clone has it set back at the next take: slots borrow unreachable objects.
  git(['config', 'gc.pruneExpire', '2.weeks.ago'], repo);
  takeSlot(a, { branch: 'feat', remote });
  assert.equal(git(['config', '--local', '--get', 'gc.pruneExpire'], repo), 'never');
});

test('w5616: a slot that is a worktree of the shared clone (the layout before) becomes a clone at its next reset; a branch the shared clone held then comes along', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  const wt = slotCheckout(root, 'slot1');
  // The layout before w5616: the checkout a worktree of the shared clone, a stopped holder's branch kept there only.
  fs.rmSync(wt, { recursive: true, force: true });
  git(['worktree', 'add', '-q', '--detach', wt, 'origin/main'], repo);
  git(['checkout', '-qb', 'legacy'], wt);
  fs.writeFileSync(path.join(wt, 'legacy.rs'), '// legacy\n');
  git(['add', '-A'], wt);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'legacy'], wt);
  const sha = git(['rev-parse', 'HEAD'], wt);
  git(['checkout', '-q', '--detach', 'origin/main'], wt);
  assert.ok(!slotIsClone(wt));
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'legacy', remote }), 'slot1');
  assert.ok(slotIsClone(wt), `converted: ${b.said.join('')}`);
  assert.match(b.said.join(''), /made a clone of its own \(it was a worktree of the shared clone\)/);
  assert.equal(git(['rev-parse', 'HEAD'], wt), sha, 'on the branch the shared clone held, its commit kept');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'legacy');
  assert.ok(fs.existsSync(path.join(wt, 'legacy.rs')));
  assert.equal(git(['worktree', 'list', '--porcelain'], repo).split(/\n\n/).length, 1, 'the shared clone forgot the worktree');
  assert.equal(git(['status', '--porcelain'], wt), '', 'nothing in the checkout changed');
});

test('w5616: a branch another slot\'s clone is on gets a detached checkout of that slot\'s tip, its unpushed commit included', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { branch: 'feat', remote });
  const wa = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wa, 'more.rs'), '// more\n');
  git(['add', '-A'], wa);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'more'], wa);
  const sha = git(['rev-parse', 'HEAD'], wa);
  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2');
  const wb = slotCheckout(root, 'slot2');
  assert.equal(git(['rev-parse', 'HEAD'], wb), sha, b.said.join(''));
  assert.equal(spawnSync('git', ['symbolic-ref', '-q', 'HEAD'], { cwd: wb, env: GIT_ENV }).status, 1, 'detached');
  assert.match(b.said.join(''), /feat is checked out in slot1: this one is detached at its tip/);
  // Once slot1's commit is on origin, the tip is origin's.
  git(['push', '-q', 'origin', 'feat'], wa);
  const c = deps(root, 'cccc3333', { live: ['aaaa1111', 'bbbb2222', 'cccc3333'], max: 3 });
  assert.equal(takeSlot(c, { branch: 'feat', remote }), 'slot3');
  assert.equal(git(['rev-parse', 'HEAD'], slotCheckout(root, 'slot3')), sha);
});

test('w5616: a worktree record left in the shared clone for a checkout that is a clone now is dropped at the next take, so its branch is free there', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  // A conversion cut off before its last step: a record naming slot1's .git, which is a folder now.
  const rec = path.join(repo, 'worktrees', 'ffu');
  fs.mkdirSync(rec, { recursive: true });
  fs.writeFileSync(path.join(rec, 'gitdir'), `${path.join(slotCheckout(root, 'slot1'), '.git')}\n`);
  fs.writeFileSync(path.join(rec, 'HEAD'), 'ref: refs/heads/feat\n');
  takeSlot(deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] }), { remote });
  assert.ok(!fs.existsSync(rec), 'the stale record is gone');
});

test('w5616 (review of #2066, F1): a make cut off after its git init leaves a .git.new the next take removes and makes again, so the holder\'s own git works', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const wt = slotCheckout(root, 'slot1');
  // What a take killed between initSlotGitDir's `git init` and its config and alternates leaves: a bare folder with a HEAD.
  fs.rmSync(wt, { recursive: true, force: true });
  fs.mkdirSync(wt, { recursive: true });
  git(['init', '-q', '--bare', path.join(wt, '.git.new')], root);
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  assert.match(b.said.join(''), /removed a clone a cut-off take had half made/);
  assert.ok(slotIsClone(wt) && !fs.existsSync(path.join(wt, '.git.new')));
  // The holder's own plain git: a work tree, origin there, objects borrowed.
  assert.equal(git(['status', '--porcelain'], wt), '');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], wt), 'feat');
  assert.equal(git(['config', '--get', 'remote.origin.url'], wt), git(['config', '--get', 'remote.origin.url'], repo));
  assert.ok(fs.existsSync(path.join(wt, '.git', 'objects', 'info', 'alternates')));
});

test('w5616 (review of #2066, F2): a make cut off during its checkout leaves no .git, so the next take makes the slot again and rescues nothing', (t) => {
  const { root, remote } = world(t);
  const wt = slotCheckout(root, 'slot1');
  const a = deps(root, 'aaaa1111');
  // The make's checkout fails partway (a kill in that window): its git folder is still .git.new.
  const real = a.git;
  a.git = (args, cwd, env) => (args[0] === 'reset' && env?.GIT_DIR?.endsWith('.git.new') ? { code: 1, out: '', err: 'cut off' } : real(args, cwd, env));
  assert.throws(() => takeSlot(a, { remote }), /git reset/);
  assert.ok(!fs.existsSync(path.join(wt, '.git')), 'no .git: nothing a later take could take for work');
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { remote }), 'slot1');
  assert.doesNotMatch(b.said.join(''), /rescue/i, b.said.join(''));
  assert.equal(git(['status', '--porcelain'], wt), '');
  assert.equal(git(['ls-remote', '--heads', remote, 'rescue/*'], root), '', 'no rescue branch on origin');
});

test('w5616 (review of #2066, F2): a conversion\'s leftover .git.worktree beside a clone\'s .git folder is removed, not rescued as work', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const wt = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wt, '.git.worktree'), 'gitdir: ../../repo/worktrees/ffu\n');
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { remote }), 'slot1');
  assert.ok(!fs.existsSync(path.join(wt, '.git.worktree')));
  assert.doesNotMatch(b.said.join(''), /rescue/i, b.said.join(''));
});

test('w5616 (review of #2066, F4, F6): a converted worktree\'s unpushed commits are copied into the clone\'s own objects, and the shared clone sets its old branches aside', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  const wt = slotCheckout(root, 'slot1');
  // The layout before w5616, two stopped holders' branches with commits origin lacks kept in the shared clone only.
  fs.rmSync(wt, { recursive: true, force: true });
  git(['worktree', 'add', '-q', '--detach', wt, 'origin/main'], repo);
  const commit = (b: string) => {
    git(['checkout', '-qb', b], wt);
    fs.writeFileSync(path.join(wt, `${b}.rs`), `// ${b}\n`);
    git(['add', '-A'], wt);
    git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', b], wt);
    return git(['rev-parse', 'HEAD'], wt);
  };
  const legacy = commit('legacy');
  git(['checkout', '-q', '--detach', 'origin/main'], wt);
  const wip = commit('wip');
  git(['checkout', '-q', '--detach', 'origin/main'], wt);
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'legacy', remote }), 'slot1');
  assert.ok(slotIsClone(wt), b.said.join(''));
  assert.equal(git(['rev-parse', 'HEAD'], wt), legacy);
  // F4: with the shared clone's objects out of reach, the slot still has the commit it took in, and only that one.
  const alt = path.join(wt, '.git', 'objects', 'info', 'alternates');
  const has = (sha: string) => spawnSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: wt, env: GIT_ENV }).status === 0;
  // Review of #2135, R2: gc repacks --local (it leaves out what an alternate has), so the copy is kept through it.
  git(['-c', 'gc.auto=0', 'gc', '--quiet', '--prune=now'], wt);
  fs.renameSync(alt, `${alt}.off`);
  assert.ok(has(legacy), 'the branch taken in is the slot\'s own, after a gc too');
  assert.ok(!has(wip), 'a branch it did not take stays in the shared clone');
  fs.renameSync(`${alt}.off`, alt);
  assert.ok(!fs.existsSync(path.join(wt, '.git', 'unpushed.bundle')), 'the bundle is gone');
  // F6: the shared clone sets the branch taken in aside, so a later slot without it follows origin's; the other stays.
  assert.notEqual(spawnSync('git', ['rev-parse', '--verify', '-q', 'refs/heads/legacy'], { cwd: repo, env: GIT_ENV }).status, 0, 'legacy left refs/heads');
  assert.equal(git(['rev-parse', 'refs/ffu-slot-legacy/legacy'], repo), legacy);
  assert.equal(git(['rev-parse', 'refs/heads/wip'], repo), wip);
  assert.match(b.said.join(''), /refs\/ffu-slot-legacy\/legacy/);
});

test('w5616 (review of #2066, F7): a take for a new holder writes the slot\'s git config again, keeping branch upstreams; the same holder\'s take keeps its config', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1');
  const wt = slotCheckout(root, 'slot1');
  const marker = path.join(root, 'ran');
  git(['config', 'alias.st', 'status'], wt);
  git(['config', 'branch.extra.remote', 'origin'], wt);
  git(['config', 'branch.extra.merge', 'refs/heads/extra'], wt);
  git(['config', 'branch.odd.remote', path.join(root, 'elsewhere.git')], wt);
  // The same holder taking its slot back keeps what it set.
  assert.deepEqual(releaseSlot(a), ['slot1']);
  assert.equal(takeSlot(a, { branch: 'main', remote }), 'slot1');
  assert.equal(git(['config', '--local', '--get', 'alias.st'], wt), 'status', 'the same holder\'s config stays');
  assert.doesNotMatch(a.said.join(''), /written again/);
  git(['config', 'core.alternateRefsCommand', `touch '${marker}'`], wt);
  git(['config', 'include.path', path.join(root, 'elsewhere.cfg')], wt);
  // Review of #2135, R1: a subsection made to close its quote early when written again; R4: a link at the old temp name.
  git(['config', `branch.x\\n"] [core] fsmonitor = touch '${marker}' #.remote`, 'origin'], wt);
  git(['config', 'branch.q"x.merge', 'refs/heads/q'], wt);
  const victim = path.join(root, 'victim.txt');
  fs.writeFileSync(victim, 'mine\n');
  // A Windows account without the symlink privilege (no Developer Mode) refuses the link with EPERM (lothdesktop, w5616):
  // the R4 leg is then left out there; CI's Linux and macOS runs keep it.
  let linked = true;
  try {
    fs.symlinkSync(victim, path.join(wt, '.git', 'config.ffu-slot'));
  } catch (e) {
    if (process.platform !== 'win32' || (e as NodeJS.ErrnoException).code !== 'EPERM') throw e;
    linked = false;
    t.diagnostic('R4 leg left out: this Windows account may not make symlinks (EPERM)');
  }
  assert.deepEqual(releaseSlot(a), ['slot1']);
  const b = deps(root, 'bbbb2222', { live: ['bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot1');
  assert.match(b.said.join(''), /git config was written again for its new holder/);
  const cfg = git(['config', '--file', path.join(wt, '.git', 'config'), '--list']);
  assert.doesNotMatch(cfg, /alternaterefscommand|include\.path|alias\.st|fsmonitor|branch\.q/i, cfg);
  if (linked) assert.equal(fs.readFileSync(victim, 'utf8'), 'mine\n', 'a link at the old temp name is not written through');
  assert.ok(fs.lstatSync(path.join(wt, '.git', 'config')).isFile(), 'the config is a plain file');
  assert.match(cfg, /^branch\.extra\.merge=refs\/heads\/extra$/m, 'an upstream on origin stays');
  assert.match(cfg, /^branch\.feat\.remote=origin$/m);
  assert.doesNotMatch(cfg, /branch\.odd/, 'one elsewhere goes');
  // The new holder's own plain git runs none of it.
  git(['fetch', '-q', 'origin'], wt);
  assert.ok(!fs.existsSync(marker), 'the last holder\'s command did not run');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'feat@{upstream}'], wt), 'origin/feat');
});

test('w5616 (review of #2135, R1): configText writes a crafted subsection as data, and resetSlotConfig keeps only plain branch names', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cfgtext-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = path.join(dir, 'cfg');
  const odd: [string, string][] = [
    ['branch.x\\n"] [core] fsmonitor = touch /tmp/PWNED #.remote', 'origin'],
    ['branch.a\\"b\tc[core].merge', 'refs/heads/a'],
    ['branch.sandbox/a.b.merge', 'refs/heads/sandbox/a.b'],
  ];
  fs.writeFileSync(cfg, configText(odd));
  const back = spawnSync('git', ['config', '--file', cfg, '--list', '-z'], { encoding: 'utf8', env: GIT_ENV }).stdout.split('\0').filter(Boolean).map((e) => e.split('\n'));
  assert.deepEqual(back, odd, 'every key reads back as written, and no core key appears');
  assert.equal(configText([['branch.a\nb.remote', 'origin'], ['branch.a\0b.remote', 'origin'], ['core.bare', 'false']]), '[core]\n\tbare = "false"\n', 'a newline or NUL in a key is left out');
  for (const b of ['feat', 'sandbox/slot1-w6257', 'a.b', 'w5616-review-f3-f7']) assert.ok(slotBranchName(b), b);
  for (const b of ['', '@', 'a"b', 'a\\b', 'a b', 'a..b', 'a@{1}', '-a', '/a', 'a/', 'a.', 'a//b', 'a/.b', 'a.lock', 'a~1', 'a:b', 'a\tb']) assert.ok(!slotBranchName(b), JSON.stringify(b));
  assert.ok(keptUpstream(['branch.feat.remote', 'origin']));
  assert.ok(keptUpstream(['branch.feat.merge', 'refs/heads/feat']));
  assert.ok(!keptUpstream(['branch.feat.remote', '/elsewhere']));
  assert.ok(!keptUpstream(['branch.feat.merge', 'refs/heads/a"b']));
  assert.ok(!keptUpstream(['branch.x\\n"] [core] fsmonitor = x #.remote', 'origin']));
  assert.ok(!keptUpstream(['branch.feat.pushremote', 'origin']));
});

test('w5616 (review of #2066, F3): a peer slot whose checkout the pin warns about is not fetched from; its branch is taken at origin\'s tip', (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { branch: 'feat', remote });
  const wa = slotCheckout(root, 'slot1');
  fs.writeFileSync(path.join(wa, 'more.rs'), '// more\n');
  git(['add', '-A'], wa);
  git(['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-qm', 'more'], wa);
  // slot1 now borrows objects from another worker's clone too.
  const other = path.join(root, 'other.git');
  git(['init', '-q', '--bare', other]);
  fs.appendFileSync(path.join(wa, '.git', 'objects', 'info', 'alternates'), `${path.join(other, 'objects').replace(/\\/g, '/')}\n`);
  const b = deps(root, 'bbbb2222', { live: ['aaaa1111', 'bbbb2222'] });
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot2');
  assert.match(b.said.join(''), /feat's tip was not read from slot1/);
  assert.equal(git(['rev-parse', 'HEAD'], slotCheckout(root, 'slot2')), git(['rev-parse', 'refs/heads/feat'], remote));
});

test('w5616 (review of #2066, F4): the shared clone\'s gc.pruneExpire is forced to never before its fetch', (t) => {
  const { root, remote } = world(t);
  const repo = path.join(root, 'ffu-sandboxes', 'repo');
  const a = deps(root, 'aaaa1111');
  takeSlot(a, { remote });
  git(['config', 'gc.pruneExpire', 'now'], repo);
  const calls: string[] = [];
  const real = a.git;
  a.git = (args, cwd, env) => {
    if (cwd && path.resolve(cwd) === path.resolve(repo)) calls.push(args.join(' '));
    return real(args, cwd, env);
  };
  takeSlot(a, { branch: 'feat', remote });
  const set = calls.indexOf('config --local gc.pruneExpire never');
  const fetch = calls.findIndex((c) => c.startsWith('fetch --prune'));
  assert.ok(set >= 0 && fetch > set, calls.join('\n'));
});

// w8942: on m3 every low pass took a released slot's target whole (15.0, 12.8, 9.7 GB on 2026-12-07) and each next take built
// cold, writing 12 to 22 GB within the hour (w8725). Above the critical line a released target is now trimmed to the cap.
test('w8942: a low pass above the critical line trims a released target (stale units, idle incremental) and never takes it whole', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w8942a-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  unitTarget(root, 'slot1'); // released: an old sim build and the dependency only it used are stale
  target(root, 'slot2', 2, 2000, 5000); // released, no units: only its idle incremental cache goes
  fs.writeFileSync(path.join(root, 'ffu-sandboxes', 'slots.json'), JSON.stringify({ slots: [] }));
  for (const scope of [undefined, 'ffu-slots-sweep'] as const) {
    const p = await plan(root, { low: true, ...(scope ? { scope } : {}), settings: { ffuFirstSweepMode: 'on' } });
    const m = `${scope ?? 'all'}: ${JSON.stringify(p.items.map((i) => i.why))}`;
    assert.deepEqual(ffuItems(root, p), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot2/target/debug/incremental'], m);
    const it = p.items.find((i) => rel(root, i.path) === 'ffu-sandboxes/slot1/target');
    assert.ok(it?.members, `slot1 is swept by its members, not taken whole: ${m}`);
    assert.deepEqual(sweptHashes(it), ['2222222222222222', '4444444444444444'], m);
    const slot2 = p.items.find((i) => rel(root, i.path) === 'ffu-sandboxes/slot2/target/debug/incremental');
    assert.match(slot2?.why ?? '', /stays warm \(w8942\)|incremental off/, m);
  }
  // Below the critical line the released targets go whole, as before.
  const critical = await plan(root, { low: true, critical: true });
  assert.deepEqual(ffuItems(root, critical), ['ffu-sandboxes/slot1/target', 'ffu-sandboxes/slot2/target']);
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

test("w5616 stage 3: the slot the daemon took as the worker started (no branch) is the one its first take --branch switches; one with work is not", (t) => {
  const { root, remote } = world(t);
  const a = deps(root, 'aaaa1111', { max: 4 });
  // the daemon's take at the start: no branch (ffuSlots.ts leaseAtStart, `{ cmd: 'take' }`)
  assert.equal(takeSlot(a, { remote }), 'slot1');
  assert.equal(readSlotState(root).slots.find((s) => s.id === 'slot1')?.branch, undefined, 'taken on no branch');
  assert.equal(takeSlot(a, { branch: 'feat', remote }), 'slot1', 'switched to the branch, not a second slot beside it');
  assert.equal(git(['rev-parse', '--abbrev-ref', 'HEAD'], slotCheckout(root, 'slot1')), 'feat');
  assert.equal(readSlotState(root).slots.filter((s) => s.holder === 'aaaa1111').length, 1);

  const b = deps(root, 'bbbb2222', { max: 4 });
  assert.equal(takeSlot(b, { remote }), 'slot2');
  fs.writeFileSync(path.join(slotCheckout(root, 'slot2'), 'note.rs'), '// written before any branch\n');
  assert.equal(takeSlot(b, { branch: 'feat', remote }), 'slot3', 'a branchless slot holding work is left as it is');
  assert.ok(fs.existsSync(path.join(slotCheckout(root, 'slot2'), 'note.rs')));
});
