import './testLocalRemotes.ts';
import { gitSpawnSync } from './safeGit.ts'; // w6099: these checkouts' origins are bare repositories in a temp folder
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

/** Shared fixtures of the ffuSlots*.test.ts files (split from one ffuSlots.test.ts: w8972). */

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

export const NOW = Date.now();

export const HOUR = 3_600_000;

/** The tests' own git is no worker's: no FF_SESSION_ID, so the slot hooks (w6038) check nothing. */
export const GIT_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'FF_SESSION_ID'));

export function git(args: string[], cwd?: string) {
  const r = gitSpawnSync(args, { cwd, encoding: 'utf8', env: GIT_ENV });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

/** An install folder and an "origin" ffu repo with main and a branch `feat`. */
export function world(t: { after: (fn: () => void) => void }) {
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

/** The workers these tests' portal knows (w11545): a slot of any other id is never judged finished. */
export const KNOWN = ['aaaa1111', 'bbbb2222', 'cccc3333', 'dddd4444', 'eeee5551', 'eeee5552', 'eeee5555', 'gone0002', 'gone0005', 'stop0003', 'free0004', 'down0001'];

export function deps(root: string, session: string, o: { live?: string[]; max?: number; freeGB?: number; factsAt?: number } = {}): FfuSlotDeps & { out: string[]; said: string[] } {
  const out: string[] = [];
  const said: string[] = [];
  const real = realFfuSlotDeps({ FF_WORKER_ROOT: root, FF_SESSION_ID: session });
  return {
    ...real,
    procs: undefined, // w8597: the machine's process list is not read; a test that needs it sets its own
    refusalFreshMs: undefined, // w10397: every look judges the slots; a test of the remembered refusal sets it
    partialView: undefined, // w8597: a whole view unless a test says otherwise (this worker itself runs at Low)
    max: o.max ?? 2,
    readMax: undefined, // w10899: the count a test sets holds; a test of the file sets it
    facts: { at: new Date(o.factsAt ?? NOW).toISOString(), connected: true, root, tempRoot: path.join(root, 'tmp'), sandboxes: [], live: o.live ?? [session], resumable: [], open: [], closed: [], known: KNOWN } as FfuSlotDeps['facts'],
    freeGB: () => o.freeGB ?? 500,
    write: (s) => void out.push(s),
    say: (s) => void said.push(s),
    out,
    said,
  };
}

// ---- the clean-up rule

export const TAG = 'Signature: 8a477f597d28d172789f06886806bc55\n# This file is a cache directory tag created by cargo.\n';

export function target(root: string, slot: string, ageH: number, incBytes = 10, depsBytes = 10) {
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

export async function plan(root: string, o: { low?: boolean; critical?: boolean; aboveFfuFloor?: boolean; floor?: boolean; procs?: ProcLite[]; places?: ProcPlace[]; inUse?: string[]; settings?: Record<string, unknown>; scope?: 'cargo-cap' | 'ffu-slots' | 'ffu-slots-sweep' | 'ffu-busy-retry'; slots?: string[]; askGit?: boolean } = {}) {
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
    ...(o.askGit ? {} : { localWork: async () => false }),
    low: o.low,
    ...(o.floor ? { floor: true } : {}),
    ...(o.aboveFfuFloor ? { aboveFfuFloor: true } : {}),
    ...(o.critical ? { critical: true } : {}),
    heldMinBytes: 0,
    alive: () => true,
    runnerLog: () => undefined,
    ...(o.scope ? { scope: o.scope } : {}),
    ...(o.slots ? { slots: o.slots } : {}),
  });
}

export const rel = (root: string, p: string) => path.relative(root, p).split(path.sep).join('/');

export const ffuItems = (root: string, p: { items: { path: string; rule: string }[] }) => p.items.filter((i) => i.rule === 'ffu-slot-target').map((i) => rel(root, i.path)).sort();

/** A slot target with a current build (ffu_sim and its test, an hour old) and one from four days ago that nothing current uses. */
export function unitTarget(root: string, slot: string, oldAgeH = 24 * 4) {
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

/**
 * w6240, the biscuit case (2026-11-27T00:23:32Z, ffu slot4): `cargo test --workspace --all-features --locked --no-run`, then
 * `python3 tools/run_tests_parallel.py` in the checkout over the built test binaries. Cargo rewrote only the units that changed
 * (here ffu_sim, 20 min ago, past the settle time); the alarms test binary was current but three hours old, and a pass over
 * the cap narrowed the window to 15 min, which took it.
 */
export function biscuitTarget(root: string) {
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

/** unitTarget plus an idle incremental cache of the live sim (two hours untouched), `incBytes` big. */
export function unitTargetWithIncremental(root: string, slot: string, incBytes: number) {
  const t = unitTarget(root, slot, 4);
  const s = path.join(t, 'debug', 'incremental', 'ffu_sim-3333333333333333', 's-abc');
  fs.mkdirSync(s, { recursive: true });
  fs.writeFileSync(path.join(s, 'dep-graph.bin'), Buffer.alloc(incBytes));
  const old = (NOW - 2 * HOUR) / 1000;
  for (const d of [path.join(s, 'dep-graph.bin'), s, path.dirname(s), path.dirname(path.dirname(s))]) fs.utimesSync(d, old, old);
  for (const d of [t, path.join(t, 'debug')]) fs.utimesSync(d, (NOW - HOUR) / 1000, (NOW - HOUR) / 1000);
  return t;
}

export const sweptHashes = (it: { members?: string[] } | undefined) => [...new Set((it?.members ?? []).map((m) => /-([0-9a-f]{16})/.exec(path.basename(m))?.[1]).filter(Boolean))].sort();

// ---- w5885: stale holders give their slot up, their work saved first; a worker with no slot waits

export type Owners = NonNullable<NonNullable<FfuSlotDeps['facts']>['owners']>;

/** Worker `session` at `at` ms, with the portal's owners (absent: the portal never said). */
export function at(root: string, session: string, when: number, o: { live?: string[]; owners?: Owners; max?: number } = {}) {
  const d = deps(root, session, { live: o.live, max: o.max ?? 1, factsAt: when });
  d.now = () => when;
  if (o.owners) Object.assign(d.facts!, { owners: o.owners });
  return d;
}

export const own = (status: string): Owners[string] => ({ requests: [{ id: 'w1', status, with: true }] });

/** Date a slot's git files and target to NOW, as if nothing touched it since the take (the git steps above take real minutes). */
export function settle(root: string, id: string) {
  const wt = slotCheckout(root, id);
  // w5616: a slot clone's git folder is its .git folder; a worktree's .git file names one in the shared clone
  const dot = path.join(wt, '.git');
  const gd = fs.statSync(dot).isDirectory() ? dot : path.resolve(wt, fs.readFileSync(dot, 'utf8').replace(/^gitdir:\s*/, '').trim());
  const t = NOW / 1000;
  for (const f of ['index', 'HEAD', path.join('logs', 'HEAD')]) if (fs.existsSync(path.join(gd, f))) fs.utimesSync(path.join(gd, f), t, t);
  for (const prof of ['debug', 'release', 'bench']) for (const sub of ['', '.fingerprint', 'deps', 'build', 'incremental']) if (fs.existsSync(path.join(slotTarget(root, id), prof, sub))) fs.utimesSync(path.join(slotTarget(root, id), prof, sub), t, t);
}

/** Date a slot's take and its git files and target to `when`, as if nothing touched it since (w6484). */
export function age(root: string, id: string, when: number) {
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

/** w6803: a GitHub stand-in for a test's pushes: refused while `down` says why, and GH007 for a pushed tip whose author or committer email is not a noreply one. */
export function github<D extends FfuSlotDeps>(d: D, o: { down?: string; gh007?: boolean; pushes?: string[] }): D {
  const real = d.git;
  d.git = (args, cwd, env) => {
    const i = args.indexOf('push');
    if (i < 0) return real(args, cwd, env);
    o.pushes?.push(args.at(-1)!.split(':')[0]!);
    if (o.down) return { code: 1, out: '', err: o.down };
    if (o.gh007) {
      const src = args[args.length - 1].split(':')[0];
      const who = real(['log', '-1', '--format=%ae %ce', src], cwd).out.trim().split(' ');
      if (who.some((e) => !/@users\.noreply\.github\.com$/.test(e))) return { code: 1, out: '', err: 'remote: error: GH007: Your push would publish a private email address.\nTo github.com:x/ffu.git\n ! [remote rejected] (push declined due to email privacy restrictions)' };
    }
    if (d.fileLimit) {
      // GH001, judged as GitHub does: over every commit the push carries, not the tip alone
      const src = args.at(-1)!.split(':')[0]!;
      if (real(['rev-list', '--objects', `--filter=blob:limit=${d.fileLimit + 1}`, '--filter-print-omitted', src, '--not', '--remotes'], cwd).out.includes('~')) return { code: 1, out: '', err: "remote: error: File big is 323.84 MB; this exceeds GitHub's file size limit of 100.00 MB\nremote: error: GH001: Large files detected.\n ! [remote rejected] (pre-receive hook declined)" };
    }
    return real(args, cwd, env);
  };
  return d;
}

export const busy = (code: string, p: string) => Object.assign(new Error(`${code}, busy: '${p}'`), { code, path: p });

// w8597: the slots while others wait (LothDesktop, 2026-12-06: 1225a205 held slot1 47 min unused while five workers waited,
// urgent w8564 among them).
export const ownP = (status: string, priority: 'low' | 'normal' | 'high' | 'urgent'): Owners[string] => ({ requests: [{ id: 'w1', status, with: true, priority }] });

/** w8597 (fourth review): one slot held by aaaa1111, used at NOW; bbbb2222 refused on a Low take; the daemon frees slot1. */
export function freedWhileWaiting(t: { after: (fn: () => void) => void }) {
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

// w5616 (lease stage 2): each slot's checkout is a clone of its own that borrows the shared clone's objects.
export const slotIsClone = (wt: string) => fs.statSync(path.join(wt, '.git')).isDirectory();
