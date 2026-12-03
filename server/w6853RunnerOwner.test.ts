// w6853: a daemon manages only its own instance's CI runners (machine/runnerOwner.ts). On BEAST on 2026-11-28 the
// light-tree (F:\ffw\ben-factory\worker) and left-to-solve (F:\ffw\math-factory\worker) daemons rewrote TEMP/TMP/TMPDIR in
// Final Factory's runners' .env (C:\Users\rydin\ffu-runner, F:\ffw\ffu-runners\ffu-beast-2) every minute.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { BenchRunners, type BenchRunnersDeps, type RunnersState } from '../machine/benchRunners.ts';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import { OWNER_LOOK_MS, RunnerOwnership, benchHookRoot, installInstance, ownedUnits, readInstall, runnerOwner, type Install } from '../machine/runnerOwner.ts';
import { findRunnerUnits } from '../machine/runnerUnits.ts';
import { RunnerEnv, envFileValues, runnerEnvOps, runnerEnvTempDir, type RunnerEnvDeps, type RunnerEnvState } from '../machine/runnerEnv.ts';
import type { Proc } from '../machine/unity.ts';
import { tmpDir } from './testTmp.ts';

const FF = 'F:\\ffw';
const LIGHT = 'F:\\ffw\\ben-factory\\worker';
const HOOKS: Record<string, string> = { 'c:/users/rydin/ffu-runner': 'F:\\ffw', 'f:/ffw/ffu-runners/ffu-beast-2': 'F:\\ffw' };
const hookRoot = (r: string) => HOOKS[r.replace(/\\/g, '/').toLowerCase()];

test('runnerOwner: BEAST: Final Factory owns ffu-runner (its hook) and ffu-beast-2 (its ffu-runners); light-tree owns neither', () => {
  const ff = { workerRoot: FF, platform: 'win32' as const, hookRoot };
  const light = { workerRoot: LIGHT, platform: 'win32' as const, hookRoot };
  assert.deepEqual(runnerOwner('C:\\Users\\rydin\\ffu-runner', ff), { mine: true, why: 'its bench hook names F:\\ffw' });
  assert.equal(runnerOwner('F:/ffw/ffu-runners/ffu-beast-2', ff).mine, true);
  assert.match(runnerOwner('C:\\Users\\rydin\\ffu-runner', light).why, /bench hook names worker root F:\\ffw, not/);
  assert.equal(runnerOwner('F:\\ffw\\ffu-runners\\ffu-beast-2', light).mine, false);
  // light-tree's own runner is not Final Factory's, though it lies inside F:\ffw
  assert.equal(runnerOwner('F:\\ffw\\ben-factory\\worker\\ffu-runners\\ffu-lt-1', light).mine, true);
  assert.equal(runnerOwner('F:\\ffw\\ben-factory\\worker\\ffu-runners\\ffu-lt-1', ff).mine, false);
  // Windows compares without case; a sibling whose name starts with the root's is not under it
  assert.equal(runnerOwner('f:/FFW/FFU-RUNNERS/x', ff).mine, true);
  assert.equal(runnerOwner('F:\\ffw2\\ffu-runners\\x', ff).mine, false);
  // listed in ownRunners; no worker root owns nothing
  assert.equal(runnerOwner('C:\\actions-runner', { ...light, listed: ['c:/Actions-Runner/'] }).mine, true);
  assert.equal(runnerOwner('F:\\ffw\\ffu-runners\\x', { workerRoot: undefined, platform: 'win32' }).mine, false);
  // macOS and Linux paths are compared with case
  assert.equal(runnerOwner('/Users/b/ffw/ffu-runners/ffu-m3-2', { workerRoot: '/Users/b/ffw', platform: 'darwin' }).mine, true);
  assert.equal(runnerOwner('/Users/b/FFW/ffu-runners/ffu-m3-2', { workerRoot: '/Users/b/ffw', platform: 'darwin' }).mine, false);
  assert.equal(runnerOwner('/Users/b/ffu-runner', { workerRoot: '/Users/b/ffw', platform: 'darwin', hookRoot: () => '/Users/b/ffw/' }).mine, true);
});

test('benchHookRoot: the first line of <runner>/bench-hook/worker-root (CRLF too), undefined with none', () => {
  const dir = tmpDir('w6853-hook-');
  try {
    assert.equal(benchHookRoot(dir), undefined);
    fs.mkdirSync(path.join(dir, 'bench-hook'));
    fs.writeFileSync(path.join(dir, 'bench-hook', 'worker-root'), 'F:\\ffw\r\n');
    assert.equal(benchHookRoot(dir), 'F:\\ffw');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('RunnerOwnership: a runner not its own is said once per caller; a hook installed later is seen after OWNER_LOOK_MS', () => {
  let now = 0;
  let hook: string | undefined;
  const lines: string[] = [];
  const o = new RunnerOwnership({ workerRoot: '/h/ffw', platform: 'linux', hookRoot: () => hook }, (l) => lines.push(l), { now: () => now, enforce: true });
  for (let i = 0; i < 3; i++) assert.equal(o.mine('/h/ffu-runner', 'runner env'), false);
  assert.equal(o.mine('/h/ffu-runner', 'bench runners'), false);
  assert.equal(lines.length, 2, lines.join('\n'));
  assert.match(lines[0], /^runner env: runner \/h\/ffu-runner is not this instance's .*: left alone \(w6853\)$/);
  hook = '/h/ffw';
  assert.equal(o.mine('/h/ffu-runner'), false, 'cached');
  now += OWNER_LOOK_MS;
  assert.equal(o.mine('/h/ffu-runner'), true);
});

/** One machine, two instances (Final Factory's root and light-tree's root inside it), three runners and their listeners. */
function machine() {
  const top = tmpDir('w6853-');
  const ff = path.join(top, 'ffw');
  const light = path.join(ff, 'ben-factory', 'worker');
  const runner = (root: string, hook?: string) => {
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, '.runner'), '{}');
    fs.writeFileSync(path.join(root, '.env'), 'PATH=a\n');
    if (hook) {
      fs.mkdirSync(path.join(root, 'bench-hook'));
      fs.writeFileSync(path.join(root, 'bench-hook', 'worker-root'), `${hook}\n`);
    }
    return root;
  };
  const ffHome = runner(path.join(top, 'home', 'ffu-runner'), ff); // outside every root, its hook names Final Factory's
  const ffBeast2 = runner(path.join(ff, 'ffu-runners', 'ffu-beast-2'), ff);
  const lt = runner(path.join(light, 'ffu-runners', 'ffu-lt-1'));
  const census: RunnerCensus = { listeners: [ffHome, ffBeast2, lt].map((root, i) => ({ pid: 100 + i, root, busy: false })), workers: [], leftovers: [] };
  return { top, ff, light, ffHome, ffBeast2, lt, census };
}

function instance(workerRoot: string, census: RunnerCensus, enforce = true) {
  const lines: string[] = [];
  const restarted: string[] = [];
  const owners = new RunnerOwnership({ workerRoot, platform: 'win32' }, (l) => lines.push(l), { enforce });
  const ops = runnerEnvOps({ platform: 'win32', workerRoot, home: workerRoot, uid: 0, exec: async () => '' });
  let state: RunnerEnvState | undefined;
  const deps: RunnerEnvDeps = {
    platform: 'win32',
    ...ops,
    // runnerEnvTempDir's Windows path resolves only on Windows: not made here
    tempDir: (r) => runnerEnvTempDir(r.root, workerRoot, 'win32'),
    current: async () => false,
    unrestartable: async () => undefined,
    restart: async (r, pid) => {
      restarted.push(`${path.basename(r.root)} ${pid}`);
    },
    held: () => false,
    opsRunner: () => false,
    owns: (root) => owners.mine(root, 'runner env'),
    census: async () => census,
    diag: () => undefined,
    paused: () => new Set(),
    readState: () => state,
    writeState: (s) => (state = JSON.parse(JSON.stringify(s))),
    log: (l) => lines.push(l),
    now: () => 1_000_000,
  };
  return { env: new RunnerEnv(deps), deps, lines, restarted, state: () => state };
}

test('w6853 (enforce): two instances on one machine: each writes only its own runners .env and restarts only its own listeners', async () => {
  const m = machine();
  try {
    const ff = instance(m.ff, m.census);
    const light = instance(m.light, m.census);
    for (let i = 0; i < 2; i++) {
      await light.env.tick();
      await ff.env.tick();
    }
    const temp = (root: string) => envFileValues(fs.readFileSync(path.join(root, '.env'), 'utf8')).get('TEMP');
    assert.equal(temp(m.ffHome), runnerEnvTempDir(m.ffHome, m.ff, 'win32'));
    assert.match(temp(m.ffHome)!, /runner-tmp/);
    assert.ok(!temp(m.ffHome)!.includes('ben-factory'), 'light-tree did not write Final Factory\'s runner outside ffw');
    assert.equal(temp(m.ffBeast2), runnerEnvTempDir(m.ffBeast2, m.ff, 'win32'));
    assert.equal(temp(m.lt), runnerEnvTempDir(m.lt, m.light, 'win32'));
    assert.deepEqual(ff.restarted.sort(), ['ffu-beast-2 101', 'ffu-runner 100']);
    assert.deepEqual(light.restarted, ['ffu-lt-1 102']);
    assert.ok(!ff.lines.some((l) => /wrote/.test(l) && l.includes('ffu-lt-1')), ff.lines.join('\n'));
    assert.ok(!light.lines.some((l) => /wrote/.test(l) && !l.includes('ffu-lt-1')), light.lines.join('\n'));
    // each runner it leaves alone is said once, not every pass
    assert.equal(light.lines.filter((l) => /not this instance's/.test(l)).length, 2, light.lines.join('\n'));
    assert.equal(ff.lines.filter((l) => /not this instance's/.test(l)).length, 1, ff.lines.join('\n'));
  } finally {
    fs.rmSync(m.top, { recursive: true, force: true });
  }
});

test('w6853: a runner this daemon restarted before the owner rule is still started again by it if gone (it stopped it)', async () => {
  const m = machine();
  try {
    const light = instance(m.light, { listeners: [], workers: [], leftovers: [] });
    const started: string[] = [];
    // a state from before: light-tree restarted Final Factory's ffu-beast-2, which is gone now
    const env = new RunnerEnv({
      ...light.deps,
      readState: () => ({ restarting: [{ name: 'ffu-beast-2', root: m.ffBeast2, at: 0, pid: 101 }], done: {} }),
      writeState: (s) => started.push(`state ${s.restarting.length}`),
      start: async (r) => {
        started.push(`start ${r.name}`);
        return 'started';
      },
    });
    await env.tick(); // gone on two looks
    await env.tick();
    // (the first state written is the stamp of the temp lines this pass wrote, w7864: the start is what is asked)
    assert.deepEqual(started.filter((x) => x.startsWith('start')), ['start ffu-beast-2']);
    assert.equal(started.at(-1), 'state 1');
  } finally {
    fs.rmSync(m.top, { recursive: true, force: true });
  }
});

test('w6853 (enforce): a bench turn pauses only its own instance\'s idle listeners and ends only its own leftovers', async () => {
  const H = '/home/b';
  const procs: Proc[] = [
    { pid: 501, ppid: 1, cmd: `${H}/ffu-runner/bin/Runner.Listener run` },
    { pid: 502, ppid: 1, cmd: `${H}/ffw/ffu-runners/ffu-b-2/bin/Runner.Listener run` },
    { pid: 503, ppid: 1, cmd: `${H}/ffw/light/ffu-runners/ffu-lt-1/bin/Runner.Listener run` },
    { pid: 701, ppid: 1, cmd: `${H}/ffu-runner/_work/x/target/debug/ffu-server` },
    { pid: 703, ppid: 1, cmd: `${H}/ffw/light/ffu-runners/ffu-lt-1/_work/x/target/debug/ffu-server` },
  ];
  const hooks: Record<string, string> = { [`${H}/ffu-runner`]: `${H}/ffw` };
  const turn = (workerRoot: string) => {
    const signals: string[] = [];
    const owners = new RunnerOwnership({ workerRoot, platform: 'linux', hookRoot: (r) => hooks[r] }, () => {}, { enforce: true });
    const d: BenchRunnersDeps = {
      holder: () => ({ ticket: 't1' }),
      procs: async () => procs,
      signal: (pid, sig) => {
        signals.push(`${sig} ${pid}`);
      },
      diag: () => '[2026-11-04 14:00:00Z INFO Terminal] WRITE LINE: 2026-11-04 14:00:00Z: Job check completed with result: Succeeded\n',
      owns: (root) => owners.mine(root),
      read: () => undefined as RunnersState | undefined,
      write: () => {},
      log: () => {},
      now: () => Date.parse('2026-11-04T15:35:00Z'),
      platform: 'linux',
    };
    return { r: new BenchRunners(d), signals };
  };
  const ff = turn(`${H}/ffw`);
  const light = turn(`${H}/ffw/light`);
  await ff.r.tick();
  await light.r.tick();
  assert.deepEqual(ff.signals, ['SIGSTOP 501', 'SIGSTOP 502', 'SIGTERM 701']);
  assert.deepEqual(light.signals, ['SIGSTOP 503', 'SIGTERM 703']);
});

test('w6861 (w6879\'s review): a runner its daemon paused is continued at the turn\'s end even if its owner answer turned to no', async () => {
  const H = '/home/b';
  const procs: Proc[] = [{ pid: 501, ppid: 1, cmd: `${H}/ffu-runner/bin/Runner.Listener run` }];
  let install: Install = { kind: 'main' };
  let t = Date.parse('2026-11-04T15:35:00Z');
  let holder: { ticket: string } | undefined = { ticket: 't1' };
  const signals: string[] = [];
  const owners = new RunnerOwnership({ workerRoot: `${H}/ffw`, platform: 'linux', hookRoot: () => undefined, mainInstall: () => install, isWorkerRoot: () => false }, () => {}, { enforce: true, now: () => t });
  const r = new BenchRunners({
    holder: () => holder,
    procs: async () => procs,
    signal: (pid, sig) => {
      signals.push(`${sig} ${pid}`);
    },
    diag: () => '[2026-11-04 14:00:00Z INFO Terminal] WRITE LINE: 2026-11-04 14:00:00Z: Job check completed with result: Succeeded\n',
    owns: (root) => owners.mine(root),
    read: () => undefined as RunnersState | undefined,
    write: () => {},
    log: () => {},
    now: () => t,
    platform: 'linux',
  });
  await r.tick();
  assert.deepEqual(signals, ['SIGSTOP 501'], 'the main install pauses its hookless runner');
  // root.json turns unreadable mid-turn: the runner is no longer this daemon's, yet it is the one that paused it
  install = { kind: 'unknown', why: 'root.json unreadable: ENOENT' };
  t += OWNER_LOOK_MS;
  assert.equal(owners.mine(`${H}/ffu-runner`), false);
  holder = undefined;
  for (let i = 0; i < 5; i++) await r.tick();
  assert.deepEqual(signals, ['SIGSTOP 501', 'SIGCONT 501'], 'continued at the turn\'s end whatever the owner answer says');
});

test('w6861 (w6879\'s review): a second instance\'s ffu-runners stay its own while its root.json is missing, by its daemon folder', () => {
  const top = tmpDir('w6861-root-');
  try {
    const light = path.join(top, 'light');
    fs.mkdirSync(path.join(light, 'daemon'), { recursive: true }); // mid-install: no root.json yet
    fs.writeFileSync(path.join(top, 'root.json'), '{}');
    const runnerRoot = path.join(light, 'ffu-runners', 'ffu-lt-1');
    const main = runnerOwner(runnerRoot, { workerRoot: top, platform: process.platform, hookRoot: () => undefined, mainInstall: () => readInstall(top) });
    assert.deepEqual(main, { mine: false, why: 'in another instance\'s ffu-runners folder, no bench hook' });
    assert.equal(runnerOwner(runnerRoot, { workerRoot: light, platform: process.platform, hookRoot: () => undefined, mainInstall: () => readInstall(light) }).mine, true);
    // a hand-made folder named ffu-runners under no root and no daemon folder still falls to the main-install rule
    const odd = path.join(top, 'odd', 'ffu-runners', 'r');
    assert.equal(runnerOwner(odd, { workerRoot: top, platform: process.platform, hookRoot: () => undefined, mainInstall: () => readInstall(top) }).mine, true);
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});

test('runnerOwner: a runner with no bench hook outside every ffu-runners folder is the main install\'s, never a second instance\'s', () => {
  const none = () => undefined;
  const isWorkerRoot = (d: string) => d === '/home/b/ffw' || d === '/home/b/ffw/light';
  const main = { workerRoot: '/home/b/ffw', platform: 'linux' as const, hookRoot: none, mainInstall: true, isWorkerRoot };
  const second = { workerRoot: '/home/b/ffw/light', platform: 'linux' as const, hookRoot: none, mainInstall: false, isWorkerRoot };
  assert.deepEqual(runnerOwner('/home/b/ffu-runner', main), { mine: true, why: 'no bench hook, in no ffu-runners folder, and this is the computer\'s main install' });
  assert.equal(runnerOwner('/home/b/ffu-runner', second).mine, false);
  // a hookless runner in a second instance's ffu-runners stays that instance's, though it lies under the main root
  assert.equal(runnerOwner('/home/b/ffw/light/ffu-runners/lt-1', main).mine, false);
  assert.equal(runnerOwner('/home/b/ffw/light/ffu-runners/lt-1', second).mine, true);
  // a hook naming another root wins over the main-install rule
  assert.equal(runnerOwner('/home/b/ffu-runner', { ...main, hookRoot: () => '/home/b/ffw/light' }).mine, false);
  // w6861 (w6860's review): a folder named ffu-runners outside every worker root is nobody's instance's: the main install's
  assert.equal(runnerOwner('/home/b/ci/ffu-runners/x', main).mine, true);
  assert.equal(runnerOwner('/home/b/ci/ffu-runners/x', second).mine, false);
});

test('w6861: the main-install rule fails closed: an unreadable root.json takes no hookless runner, and a later read takes it', () => {
  const none = () => undefined;
  let install: Install = { kind: 'unknown', why: 'root.json unreadable: ENOENT' };
  const rule = { workerRoot: 'V:\\ffw', platform: 'win32' as const, hookRoot: none, mainInstall: () => install, isWorkerRoot: () => false };
  const r = runnerOwner('C:\\actions-runner', rule);
  assert.equal(r.mine, false);
  assert.match(r.why, /this install is unknown \(root.json unreadable: ENOENT\): fails closed/);
  // own ffu-runners, a hook and ownRunners still hold without root.json
  assert.equal(runnerOwner('V:\\ffw\\ffu-runners\\a', rule).mine, true);
  assert.equal(runnerOwner('C:\\ffu-runner', { ...rule, hookRoot: () => 'v:/ffw' }).mine, true);
  assert.equal(runnerOwner('C:\\actions-runner', { ...rule, listed: ['C:\\actions-runner'] }).mine, true);
  // enforced: left alone and said; root.json read again at the next look (the Dev Drive attached, w4672) takes it back
  let t = 0;
  const lines: string[] = [];
  const o = new RunnerOwnership(rule, (l) => lines.push(l), { enforce: true, now: () => t });
  assert.equal(o.mine('C:\\actions-runner', 'runner env'), false);
  assert.ok(lines.some((l) => /root.json: root.json unreadable: ENOENT: taking no runner by the main-install rule until it reads \(w6861, fails closed\)/.test(l)), lines.join('\n'));
  assert.ok(lines.some((l) => /^runner env: runner C:\\actions-runner is not this instance's .*fails closed\): left alone/.test(l)), lines.join('\n'));
  install = { kind: 'main' };
  assert.equal(o.mine('C:\\actions-runner', 'runner env'), false, 'cached until OWNER_LOOK_MS');
  t += OWNER_LOOK_MS;
  assert.equal(o.mine('C:\\actions-runner', 'runner env'), true);
  assert.ok(lines.some((l) => /names no instance: the computer's main install/.test(l)), lines.join('\n'));
  // warn-only: still managed while unknown
  install = { kind: 'unknown', why: 'root.json is not JSON' };
  const w = new RunnerOwnership(rule, () => undefined, { enforce: false });
  assert.equal(w.mine('C:\\actions-runner'), true);
});

test('w6861: the install reading is said once at start and again only when it changes', () => {
  const lines: string[] = [];
  let install: Install = { kind: 'instance', name: 'light-tree' };
  const o = new RunnerOwnership({ workerRoot: '/r', platform: 'linux', hookRoot: () => undefined, mainInstall: () => install, isWorkerRoot: () => false }, (l) => lines.push(l), { enforce: true, now: () => 0 });
  assert.deepEqual(lines, [`runner owner: ${path.join('/r', 'root.json')} names instance light-tree: a second instance, which owns no hookless runner outside its ffu-runners (w6853)`]);
  o.mine('/a');
  o.mine('/b');
  assert.equal(lines.filter((l) => l.startsWith('runner owner:')).length, 1);
  install = { kind: 'main' };
  o.mine('/c');
  assert.equal(lines.filter((l) => l.startsWith('runner owner:')).length, 2);
});

test('installInstance: root.json\'s instance (BOM too); none for a main install or a missing file', () => {
  const dir = tmpDir('w6853-rootjson-');
  try {
    assert.equal(installInstance(dir), undefined);
    fs.writeFileSync(path.join(dir, 'root.json'), JSON.stringify({ machineId: 'm' }));
    assert.equal(installInstance(dir), undefined);
    fs.writeFileSync(path.join(dir, 'root.json'), `﻿${JSON.stringify({ machineId: 'm', instance: 'light-tree' })}`);
    assert.equal(installInstance(dir), 'light-tree');
    // w6861: readInstall tells the main install from one it cannot read
    assert.deepEqual(readInstall(dir), { kind: 'instance', name: 'light-tree' });
    fs.writeFileSync(path.join(dir, 'root.json'), JSON.stringify({ machineId: 'm' }));
    assert.deepEqual(readInstall(dir), { kind: 'main' });
    fs.writeFileSync(path.join(dir, 'root.json'), '{"machineId": ');
    assert.deepEqual(readInstall(dir), { kind: 'unknown', why: 'root.json is not JSON' });
    fs.writeFileSync(path.join(dir, 'root.json'), JSON.stringify({ instance: 7 }));
    assert.equal(readInstall(dir).kind, 'unknown');
    fs.rmSync(path.join(dir, 'root.json'));
    assert.deepEqual(readInstall(dir), { kind: 'unknown', why: 'root.json unreadable: ENOENT' });
    assert.equal(readInstall(undefined).kind, 'unknown');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w6853 warn-only (stage 1, before w6861): every runner is still managed as before; each not its own is said once as "would leave it alone"', async () => {
  const m = machine();
  try {
    const light = instance(m.light, m.census, false);
    await light.env.tick();
    await light.env.tick();
    assert.deepEqual(light.restarted.sort(), ['ffu-beast-2 101', 'ffu-lt-1 102', 'ffu-runner 100']);
    const would = light.lines.filter((l) => /would leave it alone, still managed \(w6853, warn-only\)/.test(l));
    assert.equal(would.length, 2, light.lines.join('\n'));
    assert.ok(!light.lines.some((l) => /: left alone/.test(l)), light.lines.join('\n'));
  } finally {
    fs.rmSync(m.top, { recursive: true, force: true });
  }
});

test('w6853 runner units: biscuit\'s ffu-runner.service (in ffw/ffu-runners) stays managed; another instance\'s unit is filtered only when enforced', () => {
  const top = tmpDir('w6853-units-');
  try {
    const ff = path.join(top, 'ffw');
    const units = path.join(top, 'units');
    fs.mkdirSync(units);
    const unit = (name: string, root: string) => {
      fs.mkdirSync(root, { recursive: true });
      fs.writeFileSync(path.join(root, '.runner'), '{}');
      fs.writeFileSync(path.join(units, `${name}.service`), `[Service]\nWorkingDirectory=${root}\nExecStart=${root}/run.sh\n`);
    };
    // biscuit, measured 2026-11-28: ffu-runner.service runs ~/ffw/ffu-runners/ffu-biscuit/run.sh, which has no bench hook
    unit('ffu-runner', path.join(ff, 'ffu-runners', 'ffu-biscuit'));
    unit('ffu-runner-home', path.join(top, 'ffu-runner')); // by hand outside ffw, no hook
    unit('ffu-runner-lt', path.join(ff, 'light', 'ffu-runners', 'lt-1'));
    fs.writeFileSync(path.join(ff, 'light', 'root.json'), JSON.stringify({ instance: 'light' })); // a worker root
    const found = findRunnerUnits(units);
    assert.equal(found.length, 3);
    const names = (enforce: boolean, workerRoot: string, mainInstall: boolean) => {
      const lines: string[] = [];
      const o = new RunnerOwnership({ workerRoot, platform: 'linux', mainInstall }, (l) => lines.push(l), { enforce });
      return { units: ownedUnits(found, o).map((u) => u.unit).sort(), lines };
    };
    assert.deepEqual(names(true, ff, true).units, ['ffu-runner-home.service', 'ffu-runner.service']);
    assert.deepEqual(names(true, path.join(ff, 'light'), false).units, ['ffu-runner-lt.service']);
    const warn = names(false, ff, true);
    assert.deepEqual(warn.units, ['ffu-runner-home.service', 'ffu-runner-lt.service', 'ffu-runner.service']);
    assert.ok(warn.lines.some((l) => /^runner units: runner .*lt-1 is not this instance's .*would leave it alone/.test(l)), warn.lines.join('\n'));
    assert.ok(warn.lines.some((l) => /^runner units: runner .*ffu-runner taken as this instance's \(no bench hook/.test(l)), warn.lines.join('\n'));
  } finally {
    fs.rmSync(top, { recursive: true, force: true });
  }
});
