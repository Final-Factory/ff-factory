import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { buildGateDir } from '../machine/buildGate.ts';
import { readClaims, slotBuilds, UNITY_GROWTH_MS, UnityMemory, writeClaim } from '../machine/memClaims.ts';
import type { Proc } from '../machine/unity.ts';
import { assess, unityProcesses, UnitySlots, type SlotRequest } from '../machine/unitySlots.ts';
import { queueWaitsOf } from '../shared/queueWaits.ts';
import type { UnitySlotsReport } from '../shared/types.ts';
import { UNITY_MEM_WAIT_MS } from '../shared/unityMemory.ts';
import { pool, ready, repos, until } from './machineSandboxesTestKit.ts';
import { busyReasons, hasRoom, pickComputer, type Computer } from './placement.ts';
import { tmpDir } from './testTmp.ts';

/** w10901: a Unity editor or build starts only where its memory fits beside the CI job and the builds there. */

const GB = 1024 ** 3;
const NOW = Date.parse('2026-12-23T23:22:59Z');
type Mem = { availGB: number; totalGB: number };

function slotsFor(t: TestContext, o: { mem: () => Mem | undefined; ciJobs?: number; ciParked?: number; timed?: string; settleMs?: number; memory?: UnityMemory; ramPct?: number; places?: () => ReturnType<ConstructorParameters<typeof UnitySlots>[0]['places']>; priorityOf?: (s?: string) => 'low' | 'high'; onEditorTurn?: (h: string) => void }) {
  return new UnitySlots({
    dir: tmpDir('ff-w10901-', t),
    platform: 'linux',
    procs: async () => [],
    alive: () => true,
    now: () => Date.now(),
    limit: () => 3,
    places: o.places ?? (() => []),
    ramPct: () => o.ramPct,
    memSnapshot: o.mem,
    ciJobs: () => o.ciJobs ?? 0,
    ciParked: () => o.ciParked ?? 0,
    timed: () => (o.timed ? { holders: [o.timed] } : undefined),
    settleMs: o.settleMs ?? 0,
    ...(o.memory ? { memory: o.memory } : {}),
    ...(o.priorityOf ? { priorityOf: o.priorityOf, requestsOf: () => [], pairOf: () => undefined } : {}),
    ...(o.onEditorTurn ? { onEditorTurn: o.onEditorTurn } : {}),
  });
}

test('w10901: biscuit, 2026-12-23 23:22:59Z: an editor does not start beside a CI job held at its first step (15.4 of 26.5 GB free; the kernel killed it at 23:50:46Z)', async (t) => {
  const biscuit = { availGB: 15.4, totalGB: 26.5 };
  const why = await slotsFor(t, { mem: () => biscuit, ciParked: 1 }).startRefusal('sandbox:slot1');
  assert.match(why ?? 'it started', /15\.4 GB memory free, 25\.9 GB needed .*1 CI job/);
  // The timed run that holds the job starts its own editor: the job runs only once that run ends.
  assert.equal(await slotsFor(t, { mem: () => ({ ...biscuit, availGB: 16 }), ciParked: 1, timed: 'sandbox:slot1' }).startRefusal('sandbox:slot1'), undefined);
});

test('w10901: an editor starts where it fits, and a computer that reports no memory keeps only the RAM % rule', async (t) => {
  assert.equal(await slotsFor(t, { mem: () => ({ availGB: 40, totalGB: 64 }), ciJobs: 1 }).startRefusal('sandbox:a'), undefined);
  assert.equal(await slotsFor(t, { mem: () => undefined, ciJobs: 1, ramPct: 40 }).startRefusal('sandbox:a'), undefined);
  assert.match((await slotsFor(t, { mem: () => undefined, ramPct: 99 }).startRefusal('sandbox:a'))!, /RAM 99% used/);
});

test('w10901: placement sends game work past a computer without the memory to one with it, and takes the small one last', () => {
  const small: Computer = { id: 'small', online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 1, maxSandboxes: 4, freeSandboxes: 1, memTotalBytes: 26.5 * GB, memUsedBytes: 14 * GB };
  const big: Computer = { ...small, id: 'big', live: 3, midTurn: 3, memTotalBytes: 64 * GB, memUsedBytes: 30 * GB };
  const prefs = { prefer: ['small', 'big'] };
  const p = pickComputer([small, big], undefined, prefs, 'game')!;
  assert.equal(p.pick.id, 'big');
  assert.match(p.why, /small has no memory for an editor now \(12\.5 GB memory free, 15\.9 GB needed/);
  // It fits on the small one: the usual order.
  assert.equal(pickComputer([{ ...small, memUsedBytes: 8 * GB }, big], undefined, prefs, 'game')!.pick.id, 'small');
  // Beside a CI job, or on memory others claimed, it has no room at all, and the request stays Queued with this reason.
  const ci = { ...small, memUsedBytes: 6 * GB, ciBusy: 1 };
  assert.match(busyReasons(ci).join(), /20\.5 GB memory free, 24\.0 GB needed .*no room for a Unity editor/);
  assert.equal(pickComputer([ci], undefined, prefs, 'game'), undefined);
  assert.equal(hasRoom({ ...small, claimedGB: 13 }), false);
  // Only the small one, no job: it is placed there, and its daemon queues the editor.
  assert.equal(pickComputer([small], undefined, prefs, 'game')!.pick.id, 'small');
  // No memory reading, or a daemon before w10901 (no claims): as before.
  assert.equal(hasRoom({ ...small, memUsedBytes: undefined, memTotalBytes: undefined, ciBusy: 1 }), true);
  assert.equal(hasRoom(small), true);
});

/** A pool of sandboxes a, b on one computer with `mem` free. */
async function machine(t: TestContext, mem: Mem, o: { memory?: UnityMemory; priorityOf?: (s?: string) => 'low' | 'high' } = {}) {
  const r = repos();
  t.after(r.cleanup);
  let slots: UnitySlots | undefined;
  const { p, events } = pool(r, { settings: { maxUnity: 3 }, slots: () => slots! });
  slots = slotsFor(t, {
    mem: () => mem,
    ...o,
    places: () => p.list().map((s) => ({ holder: `sandbox:${s.id}`, path: s.path, editorUp: p.editorUp(s.id), session: `editor:${s.id}`, waitSince: p.memWaitSince(s.id) })),
    onEditorTurn: (h) => p.editorTurn(h.slice('sandbox:'.length)),
  });
  for (const id of ['a', 'b']) await p.create({ id, branch: `sandbox/${id}`, base: 'origin/master', seedLibrary: false, startUnity: false });
  for (const id of ['a', 'b']) await ready(p, id);
  return { p, slots, events };
}

test('w10901: no memory for an editor: the start is queued, holds no slot, and starts by itself once memory frees, by priority and then age', async (t) => {
  const mem = { availGB: 8, totalGB: 64 };
  const { p, slots, events } = await machine(t, mem, { priorityOf: (s) => (s === 'editor:b' ? 'high' : 'low') });
  assert.match(await p.unity('a', 'start'), /^Queued \(w10901\): .*8\.0 GB memory free, 18\.0 GB needed/);
  assert.match(await p.unity('b', 'start'), /^Queued \(w10901\)/);
  assert.match(await p.unity('a', 'start'), /Already queued \(w10901\)/);
  await slots.tick();
  assert.deepEqual([p.editorUp('a'), p.editorUp('b')], [false, false]);
  assert.match(p.list().find((s) => s.id === 'a')!.unity.detail ?? '', /^queued for memory: /);
  // The ledger shows it Queued with the reason, the higher priority first.
  const waits = queueWaitsOf('pc', { unity: slots.report() as UnitySlotsReport }).filter((w) => w.kind === 'memory');
  assert.deepEqual(waits.map((w) => w.sandbox), ['b', 'a']);
  assert.match(waits[0].what, /8\.0 GB memory free/);
  // Room for one: the first in the queue, alone.
  mem.availGB = 20;
  await slots.tick();
  await until('b starts', () => p.editorUp('b') && events.some((e) => /queued for memory since .* has its turn/.test(e.text)));
  await slots.tick();
  assert.equal(p.editorUp('a'), false);
  mem.availGB = 60;
  await slots.tick();
  await until('a starts', () => p.editorUp('a'));
  assert.equal(p.memWaitSince('a'), undefined);
});

test('w10901: two starts at the same moment never claim the same memory: one starts, the other waits, and does not start once it is stopped', async (t) => {
  const mem = { availGB: 25, totalGB: 64 };
  const { p, slots } = await machine(t, mem);
  const said = await Promise.all(['a', 'b'].map((id) => p.unity(id, 'start')));
  assert.deepEqual(said.map((x) => (/^Queued/.test(x) ? 'queued' : 'started')).sort(), ['queued', 'started'], said.join('\n'));
  const waits = /^Queued/.test(said[0]) ? 'a' : 'b';
  await p.unity(waits, 'stop');
  assert.equal(p.memWaitSince(waits), undefined);
  mem.availGB = 60;
  await slots.tick();
  assert.equal(p.editorUp(waits), false);
});

test('w10901: a CI step that claims the memory at the same moment is seen before the editor starts', async (t) => {
  const root = tmpDir('ff-w10901-root-', t);
  const claim = path.join(buildGateDir(root), 'claim-4242');
  const memory = new UnityMemory({ root, pid: 77, stateFile: path.join(root, 'seen.json'), now: () => Date.now(), alive: () => true, memOf: async () => new Map() });
  const slots = slotsFor(t, { mem: () => ({ availGB: 25, totalGB: 64 }), memory, settleMs: 200 });
  const own = path.join(buildGateDir(root), 'claim-77');
  const answer = slots.startRefusal('sandbox:a');
  await until('the daemon claims first', () => fs.existsSync(own));
  assert.match(fs.readFileSync(own, 'utf8'), /^14\.00 \d+$/, 'in the form build_gate.py reads');
  writeClaim(root, 4242, 12, Date.now());
  assert.match((await answer) ?? 'it started', /12 GB for CI/);
  assert.equal(fs.existsSync(own), false, 'and gives its own claim back');
  assert.equal(fs.existsSync(claim), true);
});

test('w10901: the claim is only what an editor has yet to grow into, and ends once it is grown or old', async (t) => {
  const root = tmpDir('ff-w10901-root-', t);
  let now = NOW;
  let held = 0;
  const memory = new UnityMemory({ root, pid: 77, stateFile: path.join(root, 'seen.json'), now: () => now, alive: (pid) => pid !== 9, memOf: async (pids) => new Map(pids.map((x) => [x, x === 10 ? held : 0])) });
  await memory.look([], []);
  const editor: Proc[] = [{ pid: 10, ppid: 1, name: 'Unity', cmd: '/opt/unity/Editor/Unity -projectPath /w/slot1' }];
  const left = async () => ((now += 60_000), (await memory.look(editor, unityProcesses(editor, 'linux'))).unityGB);
  assert.equal(await left(), 14);
  held = 9;
  assert.equal(await left(), 5);
  held = 15;
  assert.equal(await left(), 0);
  held = 3;
  now += UNITY_GROWTH_MS;
  assert.equal(await left(), 0, 'one that sits small claims nothing after its growth time');
  // The folder as build_gate.py keeps it: a dead process's and an old claim count nothing; its own is left out.
  for (const [pid, gb, age] of [[8, 4, 0], [9, 4, 0], [11, 4, 60_000], [77, 4, 0]]) writeClaim(root, pid, gb, now - age);
  assert.deepEqual(readClaims(root, { now, alive: (pid) => pid !== 9, own: 77 }), { ciGB: 4, workersGB: 0 });
  // A worker's build in an ffu slot is counted from the process list; CI's, and one under the build gate, claim for themselves.
  const p = (pid: number, ppid: number, name: string, cmd = name): Proc => ({ pid, ppid, name, cmd });
  assert.deepEqual(slotBuilds([p(1, 0, 'bash'), p(2, 1, 'cargo'), p(3, 2, 'cargo'), p(4, 0, 'python3', 'python3 tools/ci-runners/build_gate.py run'), p(5, 4, 'cargo'), p(6, 0, 'Runner.Worker', '/r/bin/Runner.Worker spawnclient'), p(7, 6, 'cargo')]), [2]);
});

test('w10901: no start waits for ever on programs that stay: after 30 minutes only CI jobs and claims hold it', () => {
  const req: SlotRequest = { id: 'r1', pid: 100, holder: 'sandbox:a', label: 'build', count: 1, createdAt: NOW - UNITY_MEM_WAIT_MS - 1000 };
  const base = { platform: 'linux' as const, procs: [] as Proc[], requests: [req], places: [], limit: 1, now: NOW, ramPct: 55, memFreeGB: 12, memTotalGB: 26.5 };
  assert.deepEqual(assess({ ...base, requests: [{ ...req, createdAt: NOW }] }).grant, []);
  assert.deepEqual(assess(base).grant, ['r1']);
  assert.deepEqual(assess({ ...base, ciJobs: 1 }).grant, []);
  assert.deepEqual(assess({ ...base, claimed: { ciClaimGB: 0, buildsGB: 14, unityGB: 0, others: { ciGB: 0, workersGB: 0 } } }).grant, []);
});

test('w10901: a cargo that compiles nothing claims no build: one format check runs about ten `cargo fmt` at once', () => {
  const exe = '"V:\\tools\\rust tools\\bin\\cargo.exe"';
  const p = (pid: number, cmd: string): Proc => ({ pid, ppid: 1, name: 'cargo.exe', cmd }) as Proc;
  const light = ['fmt --manifest-path V:\\ffu\\crates\\ffu-sim\\Cargo.toml --check', 'metadata --format-version 1 --no-deps', '+nightly fmt', '--color never -Z unstable-options tree', '-q fetch --locked', '--version'];
  assert.deepEqual(slotBuilds(light.map((c, i) => p(10 + i, `${exe} ${c}`))), []);
  // What compiles counts, and so does a command it does not know or cannot read.
  const builds = [`${exe} test -p ffu-client --all-features`, '"cargo" clippy --workspace', `${exe} --config net.offline=true build`, `${exe} run -- fmt`, `${exe} nextest run`, `${exe} test --package fmt`, exe, ''];
  assert.deepEqual(slotBuilds(builds.map((c, i) => p(20 + i, c))), builds.map((_, i) => 20 + i));
});
