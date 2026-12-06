// w8509: three per-machine work settings (noBuildWork, noLoadTests, noGpuWork) replace w8420's hard-coded LothLaptop rule.
// lothsahn: "lothLaptop can do build and test work. It just can't run load tests or stuff on its integrated GPU", and "We
// should have a no build work setting per worker, and you should be able to control all 3 settings ... like pausing is
// visible to you". Defaults hold with nothing set: LothLaptop noLoadTests and noGpuWork, BEAST noLoadTests ("Avoid load
// tests on beast as it has a failing CPU"). machine_settings sets, clears and reads them; list_machines shows them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WORK_SETTING_DEFAULTS, noBuildWorkOf, noGpuWorkOf, noLoadTestsOf, timedPlacementRefusalOf, workBarsOf } from './machines.ts';
import { busyReasons, fitOf, hasAgentRoom, hasRoom, pickComputer, type Computer } from './placement.ts';
import { barredWorkOf, unfitWhy } from '../shared/capacity.ts';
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
  // timed runs: barred on LothLaptop (GPU and load) and BEAST (load)
  assert.ok(kindBarOf('lothlaptop', 'timed'));
  assert.equal(kindBarOf('beast', 'timed')?.key, 'noLoadTests');
  assert.match(timedPlacementRefusalOf({ id: 'beast' }) ?? '', /takes no load tests/);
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
  assert.match(unfitWhy(load, 'lothlaptop', fit) ?? '', /^lothlaptop takes no load tests \(noLoadTests: .*a load, stress, soak or benchmark run/);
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
  assert.equal(barredWorkOf({ noLoadTests: 'c' }, work({ timedLeg: true }) as W)?.key, 'noLoadTests');
  assert.equal(barredWorkOf({}, work({ needs: 'game' }) as W), undefined);
  assert.equal(barredWorkOf({ noLoadTests: 'c' }, work({ brief: 'benchmark the solver' }) as W)?.key, 'noLoadTests');
  assert.equal(barredWorkOf({ noLoadTests: 'c' }, work({ brief: 'do not run any benchmark' }) as W), undefined, 'a ruled-out benchmark is no load test');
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
  const noWhy = await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value: 'on' });
  assert.equal(noWhy.isError, true);
  assert.match(noWhy.text, /needs why/);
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
  await env.call(disp, 'machine_settings', { machine: 'beast', setting: 'noLoadTests', value: 'default' });
  assert.match(noLoadTestsOf('beast') ?? '', /failing CPU/);
  await env.call(disp, 'machine_settings', { machine: 'pc', setting: 'noGpuWork', value: 'default' });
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
});
