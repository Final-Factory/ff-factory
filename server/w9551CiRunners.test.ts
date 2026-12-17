// w9551: per-machine CI runner counts by kind, as a live setting (ci_runners) in place of code. lothsahn: "make the number
// of workers that are enabled on a machine (for each type, category, whatever) configurable via a setting you can just
// adjust ... You should be able to upscale and downscale CI runners, as long as those runners are already created in github".
// Scaling down drains (a job finishes first; nothing is unregistered or deleted); scaling up resumes or starts; the
// defaults keep what the code held (LothLaptop: w8413's ban with w9541's four ffu runners on).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CI_RUNNER_COUNT_DEFAULTS, ciRunnerCountArg, ciRunnerCountOf, ciRunnerPlanOf, ciRunnersReportOf, planRunners, runnerKindOf, type CiRunnersReport } from '../shared/ciRunnerCounts.ts';
import { LoadGate, type LoadGateDeps, type LoadGateState } from '../machine/loadRunners.ts';
import { CiRunnerScale, runnerAgentName, type CiRunnerScaleDeps } from '../machine/ciRunnerScale.ts';
import { CI_RUNNERS_ALLOWED, lookAllow, noCiScript } from '../machine/noCiRunners.ts';
import { ciRunnersText, planFor, type CiRunnersGithub } from './ciRunners.ts';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import type { Proc } from '../machine/unity.ts';
import { LOTH, twoComputers } from './orchestratorsTestKit.ts';

const LAPTOP = ['ffu-lothlaptop-1', 'ffu-lothlaptop-2', 'ffu-lothlaptop-3', 'ffu-lothlaptop-4'];
const gh = (labels: Record<string, string[]>, status = 'online') => ({
  get: (n: string) => (labels[n] ? { status, busy: false, labels: labels[n] } : undefined),
  readAt: () => 1,
});
const LABELS: Record<string, string[]> = {
  'ffu-lothlaptop-1': ['self-hosted', 'Windows', 'ffu-gpu', 'ffu'],
  'ffu-lothlaptop-2': ['self-hosted', 'Windows', 'ffu-gpu', 'ffu'],
  'ffu-lothlaptop-3': ['self-hosted', 'Windows', 'ffu'],
  'ffu-lothlaptop-4': ['self-hosted', 'Windows', 'ffu'],
  'ffu-lothdesktop-1': ['self-hosted', 'Windows', 'ffu-gpu'],
  'ffu-lothdesktop-2': ['self-hosted', 'Windows', 'ffu-gpu'],
  'ffghr-loth2400-1': ['self-hosted', 'Linux', 'ffgithubrunners'],
};

test('w9551: kinds by GitHub label; the defaults keep LothLaptop at its four ffu runners (w9541) and every other machine at all', () => {
  assert.equal(runnerKindOf(LABELS['ffu-lothlaptop-1']), 'ffu-gpu', 'a GPU runner carries ffu too');
  assert.equal(runnerKindOf(LABELS['ffu-lothlaptop-3']), 'ffu');
  assert.equal(runnerKindOf(['self-hosted', 'ffu-world']), 'ffu-world');
  assert.equal(runnerKindOf(['self-hosted', 'ffu-linux']), 'ffu');
  assert.equal(runnerKindOf(LABELS['ffghr-loth2400-1']), 'game');
  assert.equal(runnerKindOf(['self-hosted', 'macOS']), 'other');
  assert.deepEqual(ciRunnerCountOf('LothLaptop', 'ffu', undefined), { count: 2, set: true, source: 'default', why: CI_RUNNER_COUNT_DEFAULTS.lothlaptop.why });
  assert.equal(ciRunnerCountOf('lothlaptop', 'game', undefined).count, 0, 'w8413: no other kind there');
  assert.deepEqual(ciRunnerCountOf('lothdesktop', 'ffu-gpu', undefined), { count: null, set: false, source: 'all' });
  // the defaults name exactly the runners w9541 allows, so the deploy changes nothing
  const plan = planRunners('lothlaptop', LAPTOP.map((name) => ({ name, kind: runnerKindOf(LABELS[name]) })), undefined);
  assert.deepEqual(plan.on, [...CI_RUNNERS_ALLOWED.lothlaptop.runners].sort());
  assert.deepEqual(plan.off, []);
  const desk = planRunners('lothdesktop', ['ffu-lothdesktop-1', 'ffu-lothdesktop-2'].map((name) => ({ name, kind: 'ffu-gpu' as const })), undefined);
  assert.deepEqual([desk.on, desk.off, desk.start], [['ffu-lothdesktop-1', 'ffu-lothdesktop-2'], [], []], 'all, and "all" starts nothing');
});

test('w9551: planRunners keeps a busy runner, then a running one, then by name; an entry wins over the default', () => {
  const at = '2026-12-17T10:00:00Z';
  const runners = [
    { name: 'ffu-beast-3', kind: 'ffu' as const, running: true },
    { name: 'ffu-beast-2', kind: 'ffu' as const, running: true, busy: true },
    { name: 'ffu-beast-10', kind: 'ffu' as const },
    { name: 'ffu-beast', kind: 'ffu-gpu' as const, running: true },
  ];
  const one = planRunners('beast', runners, { ffu: { count: 1, why: 'test', by: 'x', at } });
  assert.deepEqual([one.on, one.off, one.start], [['ffu-beast', 'ffu-beast-2'], ['ffu-beast-10', 'ffu-beast-3'], ['ffu-beast-2']]);
  assert.match(one.why, /ffu 1 of 3 \(1, set\); ffu-gpu 1 of 1 \(all\)/);
  const two = planRunners('beast', runners.map((r) => ({ ...r, busy: false, running: false })), { ffu: { count: 2, why: 'test', by: 'x', at } });
  assert.deepEqual(two.off, ['ffu-beast-10'], 'numeric order: ffu-beast-2, ffu-beast-3, then ffu-beast-10');
  const all = planRunners('lothlaptop', LAPTOP.map((name) => ({ name, kind: runnerKindOf(LABELS[name]) })), { ffu: { count: null, why: 'test', by: 'x', at }, 'ffu-gpu': { count: 0, why: 'test', by: 'x', at } });
  assert.deepEqual([all.on, all.off], [['ffu-lothlaptop-3', 'ffu-lothlaptop-4'], ['ffu-lothlaptop-1', 'ffu-lothlaptop-2']]);
  // the wire: a malformed plan or report is dropped
  assert.equal(ciRunnerPlanOf({ on: ['a;rm'], off: [] }), undefined);
  assert.deepEqual(ciRunnerPlanOf({ on: ['a'], off: ['b'], start: ['a', 'b'], why: 'w' }), { on: ['a'], off: ['b'], start: ['a'], why: 'w' });
  assert.equal(ciRunnersReportOf({ runners: 'x', at: at }), undefined);
  assert.deepEqual(ciRunnersReportOf({ runners: [{ name: 'a', root: 'V:/r/a', state: 'nope' }, { name: 'b', root: 'V:/r/b', state: 'suspended', by: 'scaled', plan: 'off' }], at })?.runners, [{ name: 'b', root: 'V:/r/b', state: 'suspended', by: 'scaled', plan: 'off' }]);
});

const R = 'V:/ffw/ffu-runners';
const L = (pid: number, name: string): Proc => ({ pid, ppid: 1, cmd: `"${R}\\${name}\\bin\\Runner.Listener.exe" run` });
const IDLE_LOG = '[2026-12-17 00:00:00Z INFO Terminal] WRITE LINE: 2026-12-17 00:00:00Z: Job check completed with result: Succeeded\n';
const NOW = Date.parse('2026-12-17T01:00:00Z');

test('w9551: the load gate drains a runner the setting scales down (its job first) and resumes it when scaled up; no hold needed', async () => {
  const off = new Set<string>();
  const s = { procs: [L(5101, 'ffu-lothdesktop-1'), L(5102, 'ffu-lothdesktop-2')] as Proc[], calls: [] as string[], log: [] as string[] };
  const d: LoadGateDeps = {
    settings: undefined,
    procs: async () => s.procs,
    cpu: () => 0,
    suspend: async (pid, resume) => void s.calls.push(`${resume ? 'resume' : 'suspend'} ${pid}`),
    diag: () => IDLE_LOG,
    opsRunner: () => false,
    othersPaused: () => new Set(),
    scaledOff: (root) => off.has(root),
    scaledAny: () => off.size > 0,
    read: () => undefined,
    write: () => undefined,
    log: (t) => s.log.push(t),
    now: () => NOW,
  };
  const g = new LoadGate(d);
  await g.tick();
  assert.deepEqual(s.calls, [], 'nothing scaled: nothing suspended');
  // scaled down while it runs a job: it keeps the job
  off.add(`${R}/ffu-lothdesktop-2`);
  s.procs = [...s.procs, { pid: 5200, ppid: 5102, cmd: `"${R}\\ffu-lothdesktop-2\\bin\\Runner.Worker.exe" spawnclient 1 2` }];
  await g.tick();
  assert.deepEqual(s.calls, []);
  // the job ends: suspended, marked as the setting's
  s.procs = s.procs.filter((p) => p.pid !== 5200);
  await g.tick();
  assert.deepEqual(s.calls, ['suspend 5102']);
  assert.equal(g.state().suspended[0].scaled, true);
  assert.ok(s.log.some((l) => /runner .*ffu-lothdesktop-2 \(listener pid 5102\) suspended: the ci_runners setting scaled its kind down/.test(l)), s.log.join('\n'));
  // scaled up: resumed
  off.clear();
  await g.tick();
  assert.deepEqual(s.calls, ['suspend 5102', 'resume 5102']);
  assert.deepEqual(g.state().suspended, []);
});

function scaleHarness(o: { plan?: string; start?: boolean; noStart?: string } = {}) {
  const s = {
    census: { listeners: [{ pid: 1, root: `${R}/ffu-beast-2`, busy: true }, { pid: 2, root: `${R}/ffu-beast-3`, busy: false }], workers: [], leftovers: [] } as RunnerCensus,
    gate: { closed: false, suspended: [] } as LoadGateState,
    files: new Set([`${R}/ffu-beast-2/.runner`, `${R}/ffu-beast-3/.runner`, `${R}/ffu-beast-4/.runner`, `${R}/ffu-beast-5/.runner.no-ci-w8413`]),
    written: [] as string[],
    log: [] as string[],
    started: [] as string[],
    now: NOW,
  };
  const d: CiRunnerScaleDeps = {
    census: async () => s.census,
    gate: () => s.gate,
    timedPaused: () => new Set(),
    folders: () => [`${R}/ffu-beast-4`, `${R}/ffu-beast-5`],
    agentName: () => undefined,
    exists: (f) => s.files.has(f.replace(/\\/g, '/')),
    ...(o.start === false ? {} : { start: async (root: string) => (s.started.push(root), 'scheduled task ffu-beast-4') }),
    noStart: () => o.noStart,
    read: () => o.plan,
    write: (t) => void s.written.push(t),
    log: (l) => void s.log.push(l),
    now: () => s.now,
  };
  return { s, x: new CiRunnerScale(d) };
}

test('w9551: the daemon keeps the plan, says which folders are scaled off, starts a stopped runner only where a count is set, and reports each state', async () => {
  const { s, x } = scaleHarness();
  let r = await x.tick();
  assert.deepEqual(
    r?.runners.map((u) => [u.name, u.state]),
    [['ffu-beast-2', 'busy'], ['ffu-beast-3', 'running'], ['ffu-beast-4', 'stopped'], ['ffu-beast-5', 'set-aside']],
  );
  assert.equal(r?.planAt, undefined, 'no plan yet');
  x.setPlan({ on: ['ffu-beast-2', 'ffu-beast-4'], off: ['ffu-beast-3'], start: ['ffu-beast-2', 'ffu-beast-4'], why: 'ffu 2 of 3 (2, set)' });
  assert.equal(s.written.length, 1, 'kept for a restart');
  assert.equal(x.scaledOff(`${R}/ffu-beast-3`), true);
  assert.equal(x.scaledOff('V:\\ffw\\ffu-runners\\FFU-BEAST-3'), true, 'any slash, any case');
  assert.equal(x.scaledOff(`${R}/ffu-beast-2`), false);
  assert.ok(x.scaledAny());
  assert.ok(s.log.some((l) => /^ci runners: the ci_runners setting's plan: on ffu-beast-2, ffu-beast-4; off ffu-beast-3/.test(l)));
  // the gate suspended ffu-beast-3 for the setting
  s.gate = { closed: false, suspended: [{ pid: 2, root: `${R}/ffu-beast-3`, at: '2026-12-17T01:00:00Z', scaled: true }] };
  r = await x.tick();
  assert.deepEqual(s.started, [`${R}/ffu-beast-4`], 'the stopped one the plan turns on is started; the set-aside one never');
  assert.deepEqual(r?.runners.find((u) => u.name === 'ffu-beast-3'), { name: 'ffu-beast-3', root: `${R}/ffu-beast-3`, state: 'suspended', by: 'scaled', plan: 'off' });
  assert.ok(r?.planAt);
  // not again within 10 minutes; a repeated plan writes nothing
  await x.tick();
  assert.equal(s.started.length, 1);
  x.setPlan({ on: ['ffu-beast-2', 'ffu-beast-4'], off: ['ffu-beast-3'], start: ['ffu-beast-2', 'ffu-beast-4'], why: 'again' });
  assert.equal(s.written.length, 1);
  // a restarted daemon reads it back
  const again = scaleHarness({ plan: s.written[0] });
  await again.x.tick();
  assert.equal(again.x.scaledOff(`${R}/ffu-beast-3`), true);
  // "all" (no start list) starts nothing; a hold or timed run starts nothing
  const all = scaleHarness();
  all.x.setPlan({ on: ['ffu-beast-2', 'ffu-beast-3', 'ffu-beast-4'], off: [], start: [], why: 'all' });
  await all.x.tick();
  assert.deepEqual(all.s.started, []);
  const held = scaleHarness({ noStart: 'a hold is on' });
  held.x.setPlan({ on: ['ffu-beast-4'], off: [], start: ['ffu-beast-4'], why: 'w' });
  await held.x.tick();
  assert.deepEqual(held.s.started, []);
  // a malformed plan is ignored
  x.setPlan({ on: 'everything' });
  assert.equal(x.plan()?.off[0], 'ffu-beast-3');
});

test('w9551: a runner folder is named by its .runner agentName (BOM and all), or its set-aside one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w9551-'));
  try {
    fs.writeFileSync(path.join(dir, '.runner'), '\uFEFF{"agentName":"ffu-beast-2","poolName":"ffu-machines"}');
    assert.equal(runnerAgentName(dir), 'ffu-beast-2');
    fs.renameSync(path.join(dir, '.runner'), path.join(dir, '.runner.no-ci-w8413'));
    assert.equal(runnerAgentName(dir), 'ffu-beast-2');
    fs.writeFileSync(path.join(dir, '.runner.no-ci-w8413'), '{"agentName":"bad name; x"}');
    assert.equal(runnerAgentName(dir), undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w9551: on a machine that runs no CI runner (w8413) the plan replaces the allow list; a runner it scales down is spared, not set aside', () => {
  assert.deepEqual(lookAllow('lothlaptop', undefined).allow?.runners, CI_RUNNERS_ALLOWED.lothlaptop.runners);
  const la = lookAllow('lothlaptop', { on: ['ffu-lothlaptop-3', 'ffu-lothlaptop-4'], off: ['ffu-lothlaptop-1', 'ffu-lothlaptop-2'] });
  assert.deepEqual(la.allow?.runners, ['ffu-lothlaptop-3', 'ffu-lothlaptop-4']);
  assert.deepEqual(la.allow?.env, CI_RUNNERS_ALLOWED.lothlaptop.env, 'the .env caps stay');
  assert.deepEqual(la.spare, ['ffu-lothlaptop-1', 'ffu-lothlaptop-2']);
  const s = noCiScript('V:\\ffw', { allow: la.allow, spare: la.spare });
  assert.match(s, /\[void\]\$spare\.Add\('ffu-lothlaptop-1'\)\n\[void\]\$spare\.Add\('ffu-lothlaptop-2'\)/);
  assert.match(s, /if \(Spared \$d\) \{ continue \}/);
  assert.throws(() => noCiScript('V:\\ffw', { spare: ["x'; rm"] }));
  assert.equal(lookAllow('lothlaptop', { on: [], off: LAPTOP }).allow, undefined, 'all scaled to 0: none allowed');
});

test('w9551: the portal plans only runners GitHub lists, and reads back each kind and each runner', () => {
  const report: CiRunnersReport = {
    at: '2026-12-17T01:00:00Z',
    planAt: '2026-12-17T00:59:00Z',
    runners: [
      { name: 'ffu-lothdesktop-1', root: 'V:/ffw/ffu-runners/ffu-lothdesktop-1', state: 'running', plan: 'on' },
      { name: 'ffu-lothdesktop-2', root: 'V:/ffw/ffu-runners/ffu-lothdesktop-2', state: 'suspended', by: 'scaled', plan: 'off' },
      { name: 'not-on-github', root: 'V:/ffw/ffu-runners/not-on-github', state: 'stopped' },
    ],
  };
  const entries = { 'ffu-gpu': { count: 1, why: 'test: one GPU runner', by: "Lothsahn's orchestrator", at: '2026-12-17T00:58:00Z' } };
  const plan = planFor('lothdesktop', report, entries, gh(LABELS));
  assert.deepEqual([plan?.on, plan?.off], [['ffu-lothdesktop-1'], ['ffu-lothdesktop-2']]);
  assert.equal(planFor('lothdesktop', report, entries, { get: () => undefined, readAt: () => undefined }), undefined, 'GitHub never read: no plan');
  const text = ciRunnersText('lothdesktop', report, entries, gh(LABELS), 2_000);
  assert.match(text, /^ci runners \(w9551, ci_runners\): game all; ffu all; ffu-gpu 1 \(set by Lothsahn's orchestrator at 2026-12-17 00:58Z: test: one GPU runner\); ffu-world all; other all/);
  assert.match(text, /ffu-lothdesktop-2 \(ffu-gpu\): suspended \(scaled down\), plan off, GitHub online/);
  assert.match(text, /not-on-github: stopped, GitHub not read/);
});

test('w9551: ci_runners sets, reads back, persists on the record, logs who and why; default clears; list_machines shows it', async (t) => {
  const env = await twoComputers(t);
  const logs: string[] = [];
  const orig = console.log;
  console.log = (...a: unknown[]) => void logs.push(a.join(' '));
  t.after(() => void (console.log = orig));
  env.machines.ciGithub = gh(LABELS) as unknown as CiRunnersGithub;
  env.machines.update('pc', { ciRunners: { at: '2026-12-17T01:00:00Z', runners: [{ name: 'ffu-lothdesktop-1', root: 'V:/r/1', state: 'running' }, { name: 'ffu-lothdesktop-2', root: 'V:/r/2', state: 'running' }] } });
  const disp = env.dispatcher().info;
  const rb = await env.call(disp, 'ci_runners', { machine: 'pc' });
  assert.ok(!rb.isError, rb.text);
  assert.match(rb.text, /ffu-gpu all/);
  for (const a of [{ kind: 'ffu-gpu', count: 1 }, { kind: 'ffu-gpu' }, { count: 1 }]) {
    const bad = await env.call(disp, 'ci_runners', { machine: 'pc', ...a });
    assert.equal(bad.isError, true, JSON.stringify(a));
  }
  const set = await env.call(env.chat(LOTH).info, 'ci_runners', { machine: 'pc', kind: 'ffu-gpu', count: 1, why: 'test: one GPU runner' });
  assert.ok(!set.isError, set.text);
  assert.match(set.text, /^pc: ffu-gpu runners 1 now \(was all\)/);
  const e = env.store.machines.get('pc')!.ciRunnerCounts!['ffu-gpu']!;
  assert.deepEqual([e.count, e.why, e.by], [1, 'test: one GPU runner', "Lothsahn's orchestrator"]);
  assert.deepEqual(env.machines.ciRunnerPlanOf('pc')?.off, ['ffu-lothdesktop-2']);
  assert.ok(logs.some((l) => /^\[machines\] pc ci_runners ffu-gpu 1 by Lothsahn's orchestrator: test: one GPU runner \(was all, now 1; w9551\)/.test(l)), logs.join('\n'));
  const lm = await env.call(disp, 'list_machines', {});
  assert.match(lm.text, /ci runners \(w9551, ci_runners\): .*ffu-gpu 1 \(set by Lothsahn's orchestrator/);
  // a re-registered record keeps it
  assert.equal(env.store.machines.get('pc')!.ciRunnerCounts!['ffu-gpu']!.count, 1);
  const back = await env.call(disp, 'ci_runners', { machine: 'pc', kind: 'ffu-gpu', count: 'default', why: 'test: done' });
  assert.ok(!back.isError, back.text);
  assert.equal(env.store.machines.get('pc')!.ciRunnerCounts, undefined);
  assert.deepEqual(env.machines.ciRunnerPlanOf('pc')?.off, []);
  // a number sent as text (the orchestrator's MCP client did: "count: expected number, received string") is taken
  const text1 = await env.call(disp, 'ci_runners', { machine: 'pc', kind: 'ffu-gpu', count: '1', why: 'test: one as text' });
  assert.ok(!text1.isError, text1.text);
  assert.equal(env.store.machines.get('pc')!.ciRunnerCounts!['ffu-gpu']!.count, 1);
  assert.deepEqual(env.machines.ciRunnerPlanOf('pc')?.off, ['ffu-lothdesktop-2']);
  const text0 = await env.call(disp, 'ci_runners', { machine: 'pc', kind: 'ffu-gpu', count: ' 0 ', why: 'test: none as text' });
  assert.ok(!text0.isError, text0.text);
  assert.equal(env.store.machines.get('pc')!.ciRunnerCounts!['ffu-gpu']!.count, 0);
  const textAll = await env.call(disp, 'ci_runners', { machine: 'pc', kind: 'ffu-gpu', count: 'ALL', why: 'test: all as text' });
  assert.ok(!textAll.isError, textAll.text);
  assert.equal(env.store.machines.get('pc')!.ciRunnerCounts!['ffu-gpu']!.count, null);
  for (const count of ['1.5', '-1', 'two', '65', '']) {
    const bad = await env.call(disp, 'ci_runners', { machine: 'pc', kind: 'ffu-gpu', count, why: 'test: bad text' });
    assert.equal(bad.isError, true, `count ${JSON.stringify(count)}: ${bad.text}`);
  }
  assert.deepEqual(ciRunnerCountArg('7'), 7);
  assert.equal(ciRunnerCountArg('Default'), 'default');
  assert.ok(Number.isNaN(ciRunnerCountArg('x') as number));
  await env.call(disp, 'ci_runners', { machine: 'pc', kind: 'ffu-gpu', count: 'default', why: 'test: done' });
  assert.equal(env.store.machines.get('pc')!.ciRunnerCounts, undefined);
  // LothLaptop's default reads back
  assert.match(ciRunnersText('lothlaptop', undefined, undefined, gh(LABELS)), /game 0 \(default: .*\); ffu 2 \(default: .*Actually turn on all 4/);
});
