// w8509: three per-machine work settings (noBuildWork, noLoadTests, noGpuWork) replace w8420's hard-coded LothLaptop rule.
// lothsahn: "lothLaptop can do build and test work. It just can't run load tests or stuff on its integrated GPU", and "We
// should have a no build work setting per worker, and you should be able to control all 3 settings ... like pausing is
// visible to you". Defaults hold with nothing set: LothLaptop noLoadTests and noGpuWork, BEAST noLoadTests ("Avoid load
// tests on beast as it has a failing CPU"). machine_settings sets, clears and reads them; list_machines shows them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORK_SETTING_DEFAULTS, noBuildWorkOf, noGpuWorkOf, noLoadTestsOf, timedPlacementRefusalOf, workBarsOf } from './machines.ts';
import { busyReasons, fitOf, hasAgentRoom, hasRoom, pickComputer, type Computer } from './placement.ts';
import { barredWorkOf, gpuWorkOf, unfitWhy } from '../shared/capacity.ts';
import { ffuMovePass } from './ffuMove.ts';
import type { FfuSlotsReport, SessionInfo } from '../shared/types.ts';
import { kindBarOf } from '../shared/workSettings.ts';
import { LOTH, twoComputers } from './orchestratorsTestKit.ts';

const box = (id: string, o: Partial<Computer> = {}): Computer => ({ id, online: true, live: 0, midTurn: 0, maxAgents: 6, sandboxes: 1, maxSandboxes: 3, freeSandboxes: 1, memUsedBytes: 8 * 1024 ** 3, memTotalBytes: 64 * 1024 ** 3, editors: 0, maxEditors: 2, platform: 'win32', agentSeats: 2, ffuSlotFree: true, ...o });
// LothLaptop as the portal builds it (agents.ts room facts): its settings from workBarsOf, its timed refusal from machines.ts.
const laptop = (o: Partial<Computer> = {}) => box('lothlaptop', { noTimedRuns: timedPlacementRefusalOf({ id: 'lothlaptop' }), ...workBarsOf('lothlaptop'), ...o });
const work = (o: Record<string, unknown>) => ({ needs: 'agent' as const, title: 'fix the portal tests', brief: 'run npm test and fix what fails', notes: [], ...o });
type W = Parameters<typeof unfitWhy>[0];

test('w8509: the defaults hold with nothing set: LothLaptop no load tests and no GPU work, BEAST no load tests, nobody no build work', () => {
  assert.deepEqual(Object.keys(workBarsOf('lothlaptop')).sort(), ['noGpuWork', 'noLoadTests']);
  assert.match(noGpuWorkOf('LothLaptop') ?? '', /integrated GPU/);
  assert.equal(noBuildWorkOf('lothlaptop'), undefined, 'LothLaptop takes build and test work again');
  assert.deepEqual(Object.keys(workBarsOf('beast')), ['noLoadTests']);
  assert.match(noLoadTestsOf('beast') ?? '', /failing CPU/);
  for (const id of ['lothdesktop', 'm3', 'm5', 'biscuit', undefined]) assert.deepEqual(workBarsOf(id), {}, String(id));
  // timed runs time one game player: GPU work, barred on LothLaptop; no load test, so BEAST keeps them (w8509 review)
  assert.equal(kindBarOf('lothlaptop', 'timed')?.key, 'noGpuWork');
  assert.equal(kindBarOf('beast', 'timed'), undefined);
  assert.equal(timedPlacementRefusalOf({ id: 'beast' }), undefined);
  // ffu (cargo) work is CPU work: only noBuildWork bars it
  assert.equal(kindBarOf('lothlaptop', 'ffu'), undefined);
});

test('w8509: unfitWhy sends CPU builds, CPU tests and FFU work to LothLaptop, never an editor, player, GPU or load job', () => {
  const fit = { lothlaptop: fitOf(laptop()), beast: fitOf(box('beast', workBarsOf('beast'))), lothdesktop: fitOf(box('lothdesktop')) };
  for (const o of [{}, { repo: 'Final-Factory/ffu', title: 'ffu: fix the belt solver', brief: 'cargo build and cargo test in the ffu slot' }, { brief: 'read the logs only' }, { brief: 'run the unit tests; no load tests here' }]) {
    assert.equal(unfitWhy(work(o) as W, 'lothlaptop', fit), undefined, JSON.stringify(o));
  }
  const gpu: [Record<string, unknown>, RegExp][] = [
    [{ needs: 'game' }, /game-repo work/],
    [{ pair: { legs: 2 } }, /pair run/],
    [{ timedLeg: true }, /timed work/],
    [{ windowMark: { window: true, at: '2026-12-05T10:00:00Z', by: 'lothsahn', note: 'takes a still' } }, /window/],
  ];
  for (const [o, re] of gpu) {
    const why = unfitWhy(work(o) as W, 'lothlaptop', fit) ?? '';
    assert.match(why, /^lothlaptop takes no GPU work \(noGpuWork: /, JSON.stringify(o));
    assert.match(why, re, JSON.stringify(o));
    assert.equal(unfitWhy(work(o) as W, 'lothdesktop', fit), undefined, `control: ${JSON.stringify(o)}`);
  }
  const load = work({ title: 'relay load test', brief: 'run a stress test on the relay for an hour' }) as W;
  assert.match(unfitWhy(load, 'lothlaptop', fit) ?? '', /^lothlaptop takes no load tests \(noLoadTests: .*a load, stress, soak or CPU-saturation test/);
  assert.match(unfitWhy(load, 'beast', fit) ?? '', /^beast takes no load tests \(noLoadTests: .*Avoid load tests on beast/);
  assert.equal(unfitWhy(load, 'lothdesktop', fit), undefined);
  // BEAST keeps its GPU work: game work and pair runs fit there
  assert.equal(unfitWhy(work({ needs: 'game' }) as W, 'beast', fit), undefined);
  assert.equal(unfitWhy(work({ pair: { legs: 2 } }) as W, 'beast', fit), undefined);
});

test('w8509: placement: no game room on a noGpuWork computer, agent and FFU room stay; noBuildWork set leaves it out of agent work too', () => {
  const p = laptop();
  assert.equal(hasRoom(p), false, 'game work runs a Unity editor');
  assert.ok(busyReasons(p).some((r) => /takes no GPU work/.test(r)), busyReasons(p).join('; '));
  assert.equal(hasAgentRoom(p), true);
  const others = [box('beast', { freeSandboxes: 0, sandboxes: 3, agentSeats: 0 }), box('lothdesktop', { freeSandboxes: 0, sandboxes: 3, agentSeats: 0 })];
  assert.equal(pickComputer([...others, p], undefined, {}, 'agent')?.pick.id, 'lothlaptop', 'CPU agent work goes there');
  assert.equal(pickComputer([...others, p], undefined, { ffu: true }, 'agent')?.pick.id, 'lothlaptop', 'FFU work goes there');
  assert.equal(pickComputer([...others, p], undefined, {}, 'game'), undefined, 'game work never does');
  const nb = laptop({ noBuildWork: 'test: noBuildWork turned on' });
  assert.equal(pickComputer([...others, nb], undefined, {}, 'agent'), undefined);
  assert.match(unfitWhy(work({ repo: 'Final-Factory/ffu' }) as W, 'lothlaptop', { lothlaptop: fitOf(nb) }) ?? '', /takes no build or test work \(noBuildWork: test/);
});

test('w8509: barredWorkOf: noBuildWork first, then noGpuWork, then noLoadTests; nothing set bars nothing', () => {
  const all = { noBuildWork: 'a', noGpuWork: 'b', noLoadTests: 'c' };
  assert.equal(barredWorkOf(all, work({ needs: 'game' }) as W)?.key, 'noBuildWork');
  assert.equal(barredWorkOf({ noGpuWork: 'b', noLoadTests: 'c' }, work({ timedLeg: true }) as W)?.key, 'noGpuWork');
  assert.equal(barredWorkOf({ noLoadTests: 'c' }, work({ timedLeg: true }) as W), undefined, 'a timed run is no load test');
  assert.equal(barredWorkOf({}, work({ needs: 'game' }) as W), undefined);
  for (const brief of ['run a soak test of the relay overnight', 'load test the portal with 200 clients', 'a CPU saturation run on all cores', 'start a busy-loop on every core'])
    assert.equal(barredWorkOf({ noLoadTests: 'c' }, work({ brief }) as W)?.key, 'noLoadTests', brief);
  assert.equal(barredWorkOf({ noLoadTests: 'c' }, undefined, 'run the stress test for an hour')?.key, 'noLoadTests', "a start's prompt counts without a request");
  for (const brief of ['run cargo bench on the solver for an hour', 'run the criterion benchmarks across all cores', 'If the relay does not crash, run a soak test overnight', 'Run a game load test with 8 players'])
    assert.equal(barredWorkOf({ noLoadTests: 'c' }, work({ repo: 'Final-Factory/ffu', brief }) as W)?.key, 'noLoadTests', brief);
  assert.equal(barredWorkOf({ noLoadTests: 'c' }, work({ needs: 'game', brief: 'Fix BenchmarkRunner and run the benchmarks' }) as W), undefined, 'a game benchmark is timed work, not a load test');
});

test('w8509 review: ordinary game and build work naming saves, loads, benchmarks or a ruled-out load test still goes to BEAST', () => {
  const fit = { beast: fitOf(box('beast', workBarsOf('beast'))) };
  const ok: Record<string, unknown>[] = [
    { needs: 'game', title: 'Fix the save/load tests', brief: 'EditMode tests fail after the save format change' },
    { needs: 'game', title: 'Old saves: add a save load test', brief: 'cover v12 saves' },
    { needs: 'game', title: 'Fix BenchmarkRunner compile error', brief: 'it fails to compile on master' },
    { needs: 'game', title: 'update the benchmarks section of README', brief: 'docs only' },
    { needs: 'game', title: 'belt fix', brief: 'fix it', notes: [{ text: 'after this lands we will benchmark it on m5' }] },
    { needs: 'game', title: 'the scene load runs slow', brief: 'profile the scene load' },
    { needs: 'game', title: 'pathing fix', brief: 'avoid load tests on beast; EditMode tests only' },
    { needs: 'game', title: 'parser fix', brief: 'no stress tests here, just the unit tests' },
    { needs: 'game', title: 'the CPU hog fix', brief: 'make the busy loop yield' },
    { needs: 'game', title: 'poller', brief: 'remove the busy-loop in the poller' },
  ];
  for (const o of ok) assert.equal(unfitWhy(work(o) as W, 'beast', fit), undefined, JSON.stringify(o));
});

test('w8509: machine_settings sets, reads back, persists on the record, logs who and why; default clears; list_machines shows all three', async (t) => {
  const env = await twoComputers(t);
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void logs.push(a.join(' '));
  t.after(() => void (console.log = orig));
  const disp = env.dispatcher().info;
  // read-back: BEAST's default shows
  const rb = await env.call(disp, 'machine_settings', { machine: 'beast' });
  assert.ok(!rb.isError, rb.text);
  assert.match(rb.text, /noBuildWork off; noLoadTests ON \(default: .*Avoid load tests on beast.*\); noGpuWork off/);
  // a change needs why
  for (const value of ['on', 'off', 'default']) {
    const noWhy = await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value });
    assert.equal(noWhy.isError, true, value);
    assert.match(noWhy.text, /needs why/);
  }
  // Lothsahn's orchestrator turns pc's GPU work off
  const set = await env.call(env.chat(LOTH).info, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value: 'on', why: 'test: its GPU overheats' });
  assert.ok(!set.isError, set.text);
  assert.match(set.text, /pc: noGpuWork is ON now \(was off\)/);
  const e = env.store.machines.get('pc')!.workSettings!.noGpuWork!;
  assert.deepEqual([e.on, e.why, e.by], [true, 'test: its GPU overheats', "Lothsahn's orchestrator"]);
  assert.match(noGpuWorkOf('pc') ?? '', /^test: its GPU overheats \(set by Lothsahn's orchestrator/);
  assert.equal(kindBarOf('pc', 'editor')?.key, 'noGpuWork', 'the next placement reads it');
  assert.ok(logs.some((l) => /^\[machines\] pc noGpuWork on by Lothsahn's orchestrator: test: its GPU overheats \(was off, now on; w8509\)/.test(l)), logs.join('\n'));
  // the dispatcher turns BEAST's default off with an off entry
  const off = await env.call(disp, 'machine_settings', { machine: 'beast', setting: 'noLoadTests', value: 'off', why: 'test: CPU replaced' });
  assert.ok(!off.isError, off.text);
  assert.equal(noLoadTestsOf('beast'), undefined);
  assert.equal(env.store.machines.get('beast')!.workSettings!.noLoadTests!.by, 'the dispatcher');
  // list_machines shows both
  const lm = await env.call(disp, 'list_machines', {});
  assert.match(lm.text, /work settings \(w8509, machine_settings\): noBuildWork off; noLoadTests off; noGpuWork ON \(set by Lothsahn's orchestrator at .*Z: test: its GPU overheats\)/);
  assert.match(lm.text, /noLoadTests off \(set by the dispatcher at .*Z: test: CPU replaced\)/);
  // default removes the entry: BEAST's default holds again, pc's record is empty
  await env.call(disp, 'machine_settings', { machine: 'beast', setting: 'noLoadTests', value: 'default', why: 'test: back to the default' });
  assert.ok(logs.some((l) => /^\[machines\] beast noLoadTests back to its default by the dispatcher: test: back to the default/.test(l)), logs.join('\n'));
  assert.match(noLoadTestsOf('beast') ?? '', /failing CPU/);
  await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value: 'default', why: 'test: done' });
  assert.equal(env.store.machines.get('pc')!.workSettings, undefined);
  assert.equal(noGpuWorkOf('pc'), undefined);
});

test('w8509: noBuildWork set at runtime bars build work; an on entry wins over no default, an off entry over a default', async (t) => {
  const env = await twoComputers(t);
  const disp = env.dispatcher().info;
  await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'noBuildWork', value: 'on', why: 'test: pc is shutting off under load' });
  assert.match(noBuildWorkOf('pc') ?? '', /^test: pc is shutting off/);
  assert.equal(kindBarOf('pc', 'ffu')?.key, 'noBuildWork');
  assert.match(timedPlacementRefusalOf({ id: 'pc' }) ?? '', /takes no build or test work/);
  // the entry persists on the machine record, which the store saves (drain's home: 'state')
  assert.equal(env.store.machines.get('pc')!.workSettings!.noBuildWork!.on, true);
  assert.equal(WORK_SETTING_DEFAULTS.pc, undefined, 'nothing was written to the defaults table');
  // a re-registration (add_machine) keeps it, as it keeps a drain
  const { sandboxes: _s, online: _o, sessionIds: _i, createdAt: _c, workSettings: _w, ...rest } = env.store.machines.get('pc')!;
  env.machines.register(rest as Parameters<typeof env.machines.register>[0]);
  assert.equal(env.store.machines.get('pc')!.workSettings?.noBuildWork?.on, true);
  assert.match(noBuildWorkOf('pc') ?? '', /^test: pc is shutting off/);
});

// w8539: the w7581 ffu move offer skips a computer whose work settings bar the waiter's work. 2026-12-05 19:42:43 (portal
// journal): lothlaptop was offered for worker 481d1fb0 on w8527, "frame-time A/B of the Dyson Bot", GPU work.
// The real w8527 as the ledger holds it: no repo (filed so), an agent slot (the dispatcher), its brief naming ffu.
const W8527 = { id: 'w8527', title: 'w8499 follow-up: frame-time A/B of the Dyson Bot per-axis scale on a healthy machine', brief: "ffu PR #1893 (w8499) adds one select and a vec3 multiply per vertex of aimed instances (vertex.wgsl aim_scale, exhaust.wgsl). It merged without a timing run because BEAST's CPU is failing. Run an offscreen m b b m A/B on another machine (timed_place), on the dy-040 snapshot, 1920x1080 at 600 frames, comparing main before and after the merge. Done when the mean, p50 and p95 are reported. If the change is slower beyond the spread between legs, revert it." };

test('w8539: gpuWorkOf counts FFU work that times or captures the renderer as GPU work; ordinary FFU CPU work, and a ruled-out timing, stay CPU work', () => {
  const ffu = (title: string, brief = 'in the ffu slot', o: Record<string, unknown> = {}) => work({ repo: 'Final-Factory/ffu', title, brief, ...o }) as W;
  const gpu: [W, RegExp][] = [
    [work(W8527) as W, /timed FFU work/],
    [ffu('FFU fog pass', 'measure the GPU time before and after'), /timed FFU work/],
    [work({ title: 'Dyson Bot scale', brief: W8527.brief }) as W, /timed FFU work/],
    // the delta review: a note or a prompt naming an ffu slot, ffbox or the agent kit does not clear w8527
    [work({ ...W8527, notes: [{ at: '2026-12-05T19:50:00Z', by: 'dispatcher', text: 'waiting for an ffu slot on lothdesktop; post the numbers in ffbox' }] }) as W, /timed FFU work/],
    [ffu('FFU fog pass', 'compare p95 frame times before and after'), /timed FFU work/],
    [ffu('FFU beams', 'an fps A/B on dy-040'), /timed FFU work/],
    [ffu('FFU belts', 'cargo test', { timedMark: { timed: true, at: '2026-12-05T10:00:00Z', by: 'dispatcher', note: 'timed' } }), /timed FFU work/],
    [ffu('frame-time A/B of the belt shader', 'in the ffu slot, on a healthy machine'), /timed FFU work/],
    [ffu('FFU belt shader', 'run a timed leg on m3'), /timed FFU work/],
    [ffu('FFU belt shader', 'then do two timed runs, before and after'), /timed FFU work/],
    [ffu('FFU fog walls', 'take stills at d1000 and compare with FF1'), /FFU rendering/],
    [ffu('FFU starburst', 'render an offscreen still at d1000'), /FFU rendering/],
    [ffu('FFU: ride a mobile station', 'check it in the ffu window: it draws a window'), /window/],
  ];
  assert.match(gpuWorkOf(work(W8527) as W, 'ffu move offer: take w8527, it waited 40 min for an ffu slot') ?? '', /timed FFU work/);
  // the second delta review: portal nouns in a title or brief still name real FFU GPU work
  assert.match(gpuWorkOf(work({ ...W8527, title: 'rerun the w8527 frame-time A/B in an ffu slot on lothdesktop' }) as W) ?? '', /timed FFU work/);
  assert.match(gpuWorkOf(work({ title: 'Dyson Bot frame-time A/B', brief: 'run it in an ffu slot, timed_place' }) as W) ?? '', /timed FFU work/);
  for (const [w, re] of gpu) {
    assert.match(gpuWorkOf(w) ?? '', re, w.title);
    assert.equal(barredWorkOf(workBarsOf('lothlaptop'), w)?.key, 'noGpuWork', w.title);
    assert.equal(barredWorkOf(workBarsOf('beast'), w), undefined, `BEAST keeps GPU work: ${w.title}`);
  }
  // the review of w8539's false positives: CPU work that names a timing word, an A/B, a frame rate or a still
  const cpu: W[] = [
    ffu('ffu: fix the belt solver', 'cargo build and cargo test'),
    ffu('FFU: perf fix for belt solver allocations', 'cargo test'),
    ffu('make belt animation frame-rate independent', 'unit tests only'),
    ffu('clamp the frame time passed to the sim step', 'cargo test'),
    ffu('pick option A/B for the hold layout', 'cargo test; models/a/b.glb'),
    ffu('FFU build speed', 'a cold target vs warm sccache build A/B, timed with hyperfine'),
    ffu('profiling with cargo flamegraph', 'the belt solver'),
    ffu('fix the bench crate compile error', 'cargo build'),
    ffu('belt solver benchmark', 'run the criterion benchmark'),
    ffu('FFU belts', 'cargo test takes a while still; the belt still stalls'),
    ffu('FFU API', 'Take the clip planes out of the API'),
    ffu('FFU parser fix', 'no frame-time A/B needed, just cargo test'),
    ffu('FFU parser fix', 'A frame-time A/B is not needed; just cargo test'),
    ffu('FFU beams: frame-time A/B', 'first fix it', { notes: [{ text: 'this is not timed work after all: just the fix', at: '2026-12-05T11:00:00Z' }] }),
    ffu('FFU beams: frame-time A/B', 'first fix it', { timedMark: { timed: false, at: '2026-12-05T10:00:00Z', by: 'dispatcher', note: 'not timed' } }),
    work({ title: 'portal: frame-time A/B dashboard column', brief: 'show the numbers in the UI table' }) as W,
    // the second review: a portal request naming ffu is portal work; ruled-out or split-out timing; unit tests of fps code
    work({ repo: 'Final-Factory/ff-factory', title: 'w8509 follow-up: ffu move offers skip computers whose work settings bar the worker', brief: 'it offered lothlaptop for w8527 (a frame-time A/B of the Dyson Bot, timed/GPU work); FFU work naming a timed leg' }) as W,
    work({ repo: 'Final-Factory/ff-factory', title: 'show GPU time per ffu worker', brief: 'a dashboard column' }) as W,
    ffu('FFU beam fix', 'Do not do a timed run; cargo test'),
    ffu('FFU beam fix', "don't run a frame-time A/B, just cargo test"),
    ffu('FFU beam fix', 'skip the timed run'),
    ffu('FFU beam fix', 'leave any frame-time A/B for later'),
    ffu('FFU beam fix', 'the frame-time A/B is a separate request (w8540)'),
    ffu('FFU beam fix', 'the fps A/B was done on BEAST already'),
    ffu('FFU beam fix', 'fix it', { notes: [{ text: 'the timed run is split out as w8541', at: '2026-12-05T11:00:00Z' }] }),
    ffu('add frame-rate tests for belt animation', 'cargo test -p ffu-core'),
    ffu('fix the frame-time measurement in the HUD', 'unit tests'),
    ffu('FFU review', 'take the still-open review comments'),
  ];
  for (const w of cpu) assert.equal(gpuWorkOf(w), undefined, `${w.title} / ${w.brief}`);
  // a CPU benchmark of FFU code stays noLoadTests' (BENCH_WORDS), not noGpuWork
  assert.equal(barredWorkOf(workBarsOf('lothlaptop'), ffu('belt solver', 'run cargo bench for an hour'))?.key, 'noLoadTests');
});

test('w8539: the ffu move pass never offers a waiter a computer whose work settings bar its work; a CPU-only waiter is still offered lothlaptop', () => {
  const NOW = Date.parse('2026-12-06T02:42:43Z'); // 19:42:43 at the portal (UTC-7)
  const slots = (free: number): FfuSlotsReport => ({ at: new Date(NOW - 60_000).toISOString(), max: 4, slots: [0, 1, 2, 3].map((i) => (i < free ? { id: `slot${i + 1}`, free: true, stale: false } : { id: `slot${i + 1}`, free: false, stale: false, holder: `h${i}` })) });
  const waiter = (session: string) => ({ session, since: new Date(NOW - 74 * 60_000).toISOString(), seen: new Date(NOW - 30_000).toISOString() });
  const reqs: Record<string, W> = {
    '481d1fb0': work(W8527) as W,
    de31db6e: work({ id: 'w8524', repo: 'Final-Factory/ffu', title: 'FFU rich asteroid models', brief: 'cargo build and cargo test the import' }) as W,
  };
  const run = (sessions: string[], wired: boolean) => {
    const said: string[] = [];
    const told = ffuMovePass(
      {
        // lothlaptop has the most slots to take, so it is offered first when nothing bars it
        places: [box('lothdesktop', { ffuSlotFree: false, ffuSlotsFull: 'all 4 held', maxAgents: 10 }), laptop(), box('beast', { ffuSlotFree: true })],
        statsOf: (id) => ({ ffuSlots: id === 'lothdesktop' ? { ...slots(0), waiters: sessions.map(waiter) } : id === 'lothlaptop' ? slots(4) : slots(2) }),
        session: (id) => ({ id, kind: 'worker', status: 'idle', machineId: 'lothdesktop', machineSandbox: `agent-${id}`, pendingPermissions: [] }) as unknown as SessionInfo,
        openWork: (info) => [{ id: String((reqs[info.id] as { id?: string }).id), title: reqs[info.id]!.title }],
        told: new Map(),
        report: (t) => said.push(t),
        ...(wired ? { barOf: (info: SessionInfo, id: string) => barredWorkOf(workBarsOf(id), reqs[info.id])?.why } : {}),
      },
      NOW,
    );
    return { told, said };
  };
  // control: without the settings check the GPU waiter is offered lothlaptop, as on 2026-12-05
  assert.match(run(['481d1fb0'], false).said[0] ?? '', /stop_agent 481d1fb0 with move_to "lothlaptop"/);
  const gpu = run(['481d1fb0'], true);
  assert.deepEqual(gpu.told, ['481d1fb0']);
  assert.match(gpu.said[0] ?? '', /while beast has one to take\. stop_agent 481d1fb0 with move_to "beast"/);
  assert.doesNotMatch(gpu.said[0] ?? '', /lothlaptop/);
  const cpu = run(['de31db6e'], true);
  assert.match(cpu.said[0] ?? '', /while lothlaptop, beast have one to take\. stop_agent de31db6e with move_to "lothlaptop"/);
  // one pass with both in line: the GPU waiter takes beast's slot, the CPU waiter lothlaptop's (no slot spent on a barred offer)
  const both = run(['481d1fb0', 'de31db6e'], true);
  assert.deepEqual(both.told.sort(), ['481d1fb0', 'de31db6e']);
  assert.match(both.said.find((l) => l.includes('481d1fb0')) ?? '', /move_to "beast"/);
  assert.match(both.said.find((l) => l.includes('de31db6e')) ?? '', /move_to "lothlaptop"/);
  // a GPU waiter with only lothlaptop free is not offered at all
  const only = ffuMovePass(
    {
      places: [box('lothdesktop', { ffuSlotFree: false, ffuSlotsFull: 'all 4 held' }), laptop()],
      statsOf: (id) => ({ ffuSlots: id === 'lothdesktop' ? { ...slots(0), waiters: [waiter('481d1fb0')] } : slots(4) }),
      session: (id) => ({ id, kind: 'worker', status: 'idle', machineId: 'lothdesktop', machineSandbox: 'a', pendingPermissions: [] }) as unknown as SessionInfo,
      openWork: () => [{ id: 'w8527', title: W8527.title }],
      told: new Map(),
      report: () => assert.fail('no offer'),
      barOf: (info, id) => barredWorkOf(workBarsOf(id), reqs[info.id])?.why,
    },
    NOW,
  );
  assert.deepEqual(only, []);
});
