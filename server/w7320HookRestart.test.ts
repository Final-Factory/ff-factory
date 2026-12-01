import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import { HOOK_RESTART_SLACK_MS, darwinStartedAt, etimeSeconds, hookRestartMode, linuxStartedAt, readHookEnv, startedBeforeEnv, type HookEnv, type HookRestartMode } from '../machine/hookRestart.ts';
import { RunnerEnv, type EnvRunner, type RunnerEnvDeps, type RunnerEnvState, wantedEnv } from '../machine/runnerEnv.ts';
import { COOLDOWN_MS, DROPIN, RunnerUnits, type RunnerUnitsDeps } from '../machine/runnerUnits.ts';
import { HEALS_PER_DAY } from '../machine/runnerHeal.ts';

/**
 * w7320: after w7315's install wrote ACTIONS_RUNNER_HOOK_JOB_STARTED into a macOS or Linux runner's .env, nothing restarted
 * its listener, so it took the hook only at its next start and exclusive bench tickets did not park its jobs (biscuit's
 * ffu-biscuit, 2026-12-01). runnerUnits (Linux) and runnerEnv (macOS) now restart such an idle listener once, under
 * daemon.json ciHookRestart "enforce", through their own restart paths and guards. No real runner is touched.
 */

const HOOK = '/home/ben-ryding/ffw/ffu-runners/ffu-biscuit/bench-hook/ci_runner_hook.sh';
const INSTALLED = Date.parse('2026-12-01T03:00:10Z');
const env: HookEnv = { value: HOOK, mtime: INSTALLED };
const BEFORE = INSTALLED - 3_600_000;
const AFTER = INSTALLED + 60_000;

test('w7320: hookRestartMode enforces by default, warns on anything unknown; startedBeforeEnv needs the listener older than .env by the slack', () => {
  assert.equal(hookRestartMode(true), 'enforce');
  assert.equal(hookRestartMode(true, 'warn'), 'warn');
  assert.equal(hookRestartMode(true, 'nonsense'), 'warn');
  assert.equal(hookRestartMode(true, 'enforce'), 'enforce');
  assert.equal(hookRestartMode(true, 'off'), 'off');
  assert.equal(hookRestartMode(false, 'enforce'), 'off', 'a test daemon restarts nothing');
  assert.equal(startedBeforeEnv(BEFORE, env), true);
  assert.equal(startedBeforeEnv(AFTER, env), false);
  assert.equal(startedBeforeEnv(INSTALLED - HOOK_RESTART_SLACK_MS + 1, env), false, 'within the slack it may have read it');
});

test('w7320: readHookEnv names the hook only when .env has it and the bench-hook copy is there', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'w7320-'));
  try {
    assert.equal(readHookEnv(root), undefined, 'no .env');
    fs.writeFileSync(path.join(root, '.env'), `LANG=C.UTF-8\nACTIONS_RUNNER_HOOK_JOB_STARTED=${HOOK}\n`);
    assert.equal(readHookEnv(root), undefined, 'no copy');
    fs.mkdirSync(path.join(root, 'bench-hook'));
    fs.writeFileSync(path.join(root, 'bench-hook', 'bench_queue.py'), '');
    const got = readHookEnv(root);
    assert.equal(got?.value, HOOK);
    assert.ok(Math.abs(got!.mtime - fs.statSync(path.join(root, '.env')).mtimeMs) < 1);
    fs.writeFileSync(path.join(root, '.env'), `ACTIONS_RUNNER_HOOK_JOB_STARTED=old\r\nACTIONS_RUNNER_HOOK_JOB_STARTED=${HOOK}\r\n`);
    assert.equal(readHookEnv(root)?.value, HOOK, 'the last line wins; CRLF kept out of the value');
    fs.writeFileSync(path.join(root, '.env'), 'ACTIONS_RUNNER_HOOK_JOB_STARTED=\n');
    assert.equal(readHookEnv(root), undefined, 'an empty value names no hook');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w7320: when a process started, from Linux /proc and macOS ps etime', async () => {
  // a command name with spaces and parentheses; starttime (field 22) 12345600 ticks = 123456 s after boot
  const stat = '4242 (Runner.Listener (x) y) S 1 4242 4242 0 -1 4194560 1 2 3 4 5 6 7 8 20 0 12 0 12345600 1000 50';
  const files: Record<string, string> = { '/proc/4242/stat': stat, '/proc/stat': 'cpu 1 2 3\nbtime 1764500000\nprocesses 9\n' };
  assert.equal(linuxStartedAt(4242, (f) => files[f]), (1764500000 + 123456) * 1000);
  assert.equal(linuxStartedAt(1, () => { throw new Error('ENOENT'); }), undefined);
  assert.equal(etimeSeconds('  01:02\n'), 62);
  assert.equal(etimeSeconds('03:01:02'), 3 * 3600 + 62);
  assert.equal(etimeSeconds('2-03:01:02'), 2 * 86400 + 3 * 3600 + 62);
  assert.equal(etimeSeconds(''), undefined);
  assert.equal(await darwinStartedAt(7, async () => '10:00\n', 1_000_000), 1_000_000 - 600_000);
  assert.equal(await darwinStartedAt(7, async () => { throw new Error('no such process'); }), undefined);
});

// --- Linux: runnerUnits -------------------------------------------------------------------------------------------------

const R = '/home/ben-ryding/ffw/ffu-runners/ffu-biscuit';
const UNIT = 'ffu-runner.service';

function linux(o: { mode?: HookRestartMode; started?: number | undefined; ops?: boolean; held?: boolean; hookEnv?: HookEnv | undefined } = {}) {
  const w = {
    census: { listeners: [{ pid: 501, root: R, busy: false }], workers: [], leftovers: [] } as RunnerCensus,
    fresh: undefined as RunnerCensus | undefined,
    paused: new Set<number>(),
    calls: [] as string[],
    logs: [] as string[],
    now: INSTALLED + 120_000,
    started: new Map<number, number | undefined>([[501, 'started' in o ? o.started : BEFORE]]),
    heals: undefined as Record<string, unknown> | undefined,
    looks: 0,
  };
  const d: RunnerUnitsDeps = {
    units: () => [{ unit: UNIT, root: R }],
    readDropin: () => DROPIN,
    writeDropin: () => undefined,
    systemctl: async (args) => {
      if (args[0] !== 'show') w.calls.push(args.join(' '));
      if (args[0] === 'restart') w.census = { listeners: [{ pid: 777, root: R, busy: false }], workers: [], leftovers: [] };
      return args[0] === 'show' ? 'ActiveState=active\nResult=success\n' : '';
    },
    freeBytes: async () => 48 * 1024 ** 3,
    floorGB: () => 10,
    census: async () => (w.looks++ > 0 && w.fresh ? w.fresh : w.census),
    diag: () => undefined,
    paused: () => w.paused,
    log: (t) => void w.logs.push(t),
    now: () => w.now,
    opsRunner: () => !!o.ops,
    held: () => !!o.held,
    readHeals: () => w.heals as never,
    writeHeals: (h) => void (w.heals = JSON.parse(JSON.stringify(h))),
    hookRestartMode: () => o.mode ?? 'enforce',
    hookEnv: () => ('hookEnv' in o ? o.hookEnv : env),
    startedAt: (pid) => (w.started.has(pid) ? w.started.get(pid) : AFTER),
  };
  return { w, d, units: new RunnerUnits(d) };
}

test('w7320 Linux: an idle listener started before .env named the hook is restarted once (enforce), never again', async () => {
  const { w, d, units } = linux();
  await units.tick();
  assert.deepEqual(w.calls.filter((c) => c.startsWith('restart')), [`restart ${UNIT}`]);
  assert.match(w.logs.join('\n'), /ffu-runner\.service .*idle listener pid 501: \.env changed at 2026-12-01T03:00:10\.000Z after it started .*restarted once so it reads its ci-park hook \(w7320\)/);
  // the new listener (pid 777) started after .env: nothing more, also after the cooldown and in a new daemon run
  for (let i = 0; i < 3; i++) {
    w.now += COOLDOWN_MS;
    w.looks = 0;
    await units.tick();
  }
  await new RunnerUnits(d).tick();
  assert.equal(w.calls.filter((c) => c.startsWith('restart')).length, 1);
});

test('w7320 Linux: a listener still older than .env after its restart is left running, said once; the kept restarts carry over', async () => {
  const { w, d, units } = linux();
  await units.tick();
  // its restart did not take: the same old listener is there again
  w.census = { listeners: [{ pid: 778, root: R, busy: false }], workers: [], leftovers: [] };
  w.started.set(778, BEFORE);
  w.now += COOLDOWN_MS;
  await units.tick();
  await new RunnerUnits(d).tick();
  assert.equal(w.calls.filter((c) => c.startsWith('restart')).length, 1, 'never twice for one .env change, across daemon runs');
  assert.equal(w.logs.filter((l) => /started before .* after its restart for it: left running/.test(l)).length, 2, 'once per daemon run');
});

test('w7320 Linux: warn says it would, once; off, no hook in .env, or a listener started after .env does nothing', async () => {
  const warn = linux({ mode: 'warn' });
  await warn.units.tick();
  await warn.units.tick();
  assert.deepEqual(warn.w.calls, []);
  assert.equal(warn.w.logs.filter((l) => /would restart it once so it reads its ci-park hook \(warn-only: daemon\.json ciHookRestart\)/.test(l)).length, 1);
  for (const o of [{ mode: 'off' as const }, { hookEnv: undefined }, { started: AFTER }]) {
    const x = linux(o);
    await x.units.tick();
    assert.deepEqual(x.w.calls, [], JSON.stringify(o));
    assert.deepEqual(x.w.logs, [], JSON.stringify(o));
  }
});

test('w7320 Linux: never a busy, worker-running, paused, operations or held runner, nor one a fresh look finds busy', async () => {
  const busy = linux();
  busy.w.census.listeners[0].busy = true;
  const worker = linux();
  worker.w.census.workers.push({ pid: 9, root: R });
  const paused = linux();
  paused.w.paused.add(501);
  const ops = linux({ ops: true });
  const held = linux({ held: true });
  const fresh = linux();
  fresh.w.fresh = { listeners: [{ pid: 501, root: R, busy: true }], workers: [], leftovers: [] };
  const unread = linux({ started: undefined });
  for (const [name, x] of Object.entries({ busy, worker, paused, ops, held, fresh, unread })) {
    await x.units.tick();
    await x.units.tick();
    assert.deepEqual(x.w.calls.filter((c) => c.startsWith('restart')), [], name);
  }
  assert.match(ops.w.logs.join('\n'), /an operations runner: not restarted, it takes its ci-park hook at its next start/);
  assert.match(held.w.logs.join('\n'), /a load-gate hold has this machine's runners: not restarted for its ci-park hook/);
  assert.equal(unread.w.logs.filter((l) => /could not read when listener pid 501 started/.test(l)).length, 1);
});

test('w7320 Linux: restarts for the hook count toward HEALS_PER_DAY with the environment ones', async () => {
  const { w, units } = linux();
  const marks = Array.from({ length: HEALS_PER_DAY }, (_, i) => ({ key: `k${i}`, at: w.now - 60_000 }));
  w.heals = { [UNIT]: marks };
  await units.tick();
  assert.deepEqual(w.calls, []);
  assert.match(w.logs.join('\n'), new RegExp(`restarted ${HEALS_PER_DAY} times in 24 h for its environment: left running`));
});

// --- macOS: runnerEnv ---------------------------------------------------------------------------------------------------

const MAC = '/Users/benryding/ffw/ffu-runners/ffu-m5-1';
const TMP = `${MAC}/_tmp`;

function mac(o: { mode?: HookRestartMode; started?: number | undefined; held?: boolean; ops?: boolean; why?: string; platform?: 'darwin' | 'win32' } = {}) {
  let state: RunnerEnvState | undefined;
  let census: RunnerCensus = { listeners: [{ pid: 61, root: MAC, busy: false }], workers: [], leftovers: [] };
  const did: string[] = [];
  const lines: string[] = [];
  const paused = new Set<number>();
  let now = INSTALLED + 120_000;
  const started = new Map<number, number | undefined>([[61, 'started' in o ? o.started : BEFORE]]);
  const r: EnvRunner = { name: 'actions.runner.Final-Factory-ffu.ffu-m5-1', root: MAC, plist: '/p.plist' };
  const deps: RunnerEnvDeps = {
    platform: o.platform ?? 'darwin',
    runners: async () => [r],
    tempDir: () => TMP,
    configured: async () => new Map(wantedEnv(TMP, o.platform ?? 'darwin')),
    configure: async () => void did.push('configure'),
    current: async () => true,
    restart: async (_r, pid) => {
      did.push(`restart ${pid}`);
      census = { listeners: [{ pid: 62, root: MAC, busy: false }], workers: [], leftovers: [] };
    },
    alive: async (_x, c) => c.listeners.length > 0,
    start: async () => 'started',
    held: () => !!o.held,
    opsRunner: () => !!o.ops,
    unrestartable: async () => o.why,
    census: async () => census,
    diag: () => undefined,
    paused: () => paused,
    readState: () => (state ? JSON.parse(JSON.stringify(state)) : undefined),
    writeState: (s) => void (state = JSON.parse(JSON.stringify(s))),
    log: (t) => void lines.push(t),
    now: () => now,
    hookRestartMode: () => o.mode ?? 'enforce',
    hookEnv: () => env,
    startedAt: async (pid) => (started.has(pid) ? started.get(pid) : AFTER),
  };
  return { env: new RunnerEnv(deps), deps, did, lines, paused, state: () => state, advance: (ms: number) => (now += ms), setCensus: (c: RunnerCensus) => (census = c), started };
}

test('w7320 macOS: an idle listener started before .env named the hook is restarted once (bootout and bootstrap), kept for recovery', async () => {
  const h = mac();
  await h.env.tick();
  assert.deepEqual(h.did, ['restart 61']);
  assert.equal(h.state()!.restarting.length, 1, 'recovery starts it again if launchd lost it');
  assert.match(h.lines.join('\n'), /idle listener pid 61: \.env changed at .* restarted once so it reads its ci-park hook \(w7320\)/);
  for (let i = 0; i < 4; i++) {
    h.advance(COOLDOWN_MS);
    await h.env.tick();
  }
  await new RunnerEnv({ ...h.deps }).tick();
  assert.deepEqual(h.did, ['restart 61'], 'the new listener started after .env: once only');
});

test('w7320 macOS: warn says it would, once; Windows is left to its own .env check; guards hold', async () => {
  const warn = mac({ mode: 'warn' });
  await warn.env.tick();
  await warn.env.tick();
  assert.deepEqual(warn.did, []);
  assert.equal(warn.lines.filter((l) => /would restart it once so it reads its ci-park hook/.test(l)).length, 1);
  const win = mac({ platform: 'win32' });
  await win.env.tick();
  assert.deepEqual(win.did, [], 'Windows: current() decides, not this');
  const paused = mac();
  paused.paused.add(61);
  const held = mac({ held: true });
  const ops = mac({ ops: true });
  const svc = mac({ why: 'it runs as a service' });
  const after = mac({ started: AFTER });
  const off = mac({ mode: 'off' });
  for (const [name, x] of Object.entries({ paused, held, ops, svc, after, off })) {
    await x.env.tick();
    assert.deepEqual(x.did, [], name);
  }
  const fresh = mac();
  let looks = 0;
  const busyNow: RunnerCensus = { listeners: [{ pid: 61, root: MAC, busy: true }], workers: [], leftovers: [] };
  const idleNow: RunnerCensus = { listeners: [{ pid: 61, root: MAC, busy: false }], workers: [], leftovers: [] };
  const e = new RunnerEnv({ ...fresh.deps, census: async () => (looks++ === 0 ? idleNow : busyNow) });
  await e.tick();
  assert.deepEqual(fresh.did, [], 'a fresh look that finds it busy wins');
});
