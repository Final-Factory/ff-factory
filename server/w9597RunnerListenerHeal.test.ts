// w9597: daemon self-healing for dead or stalled FFU CI runner listeners (Windows, macOS, Linux).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import { runnerListenerHealLine, type RunnerHealMode } from '../machine/runnerHeal.ts';
import {
  DEAD_CONFIRM_LOOKS,
  LISTENER_HEALS_PER_DAY,
  LISTENER_HEAL_COOLDOWN_MS,
  RunnerListenerHeal,
  STALL_LOG_MS,
  STALL_RESUME_GRACE_MS,
  lastLogTimestamp,
  parseDarwinLsofHttps,
  parseLinuxSsHttps,
  parseWinNetstatHttps,
  readListenerHealState,
  winSetTaskRestartByNameScript,
  winTaskRestartScript,
  writeListenerHealState,
  type ListenerHealRunner,
  type ListenerHealState,
  type RunnerListenerHealDeps,
  type TaskRestartRow,
} from '../machine/runnerListenerHeal.ts';
import { applyRunnerListenerHeal, runnerListenerHealFlag } from '../scripts/worker/worker.ts';
import { ciRunnerStateText, ciRunnersReportOf } from '../shared/ciRunnerCounts.ts';

const R1 = 'F:\\ffw\\ffu-runners\\ffu-beast';
const R2 = 'F:\\ffw\\ffu-runners\\ffu-beast-2';
const R3 = 'F:\\ffw\\ffu-runners\\ffu-beast-3';
const C1 = 'F:/ffw/ffu-runners/ffu-beast';
const C2 = 'F:/ffw/ffu-runners/ffu-beast-2';
const C3 = 'F:/ffw/ffu-runners/ffu-beast-3';

const logLine = (ms: number, msg = 'AAD Correlation ID for this token request: Unknown') => {
  const iso = new Date(ms).toISOString().replace('T', ' ').replace(/\.\d+Z$/, 'Z');
  return `[${iso} INFO GitHubActionsService] ${msg}`;
};

function harness(o: {
  mode?: RunnerHealMode;
  runners?: ListenerHealRunner[];
  census?: RunnerCensus;
  diag?: Record<string, string | undefined>;
  httpsPids?: Set<number> | undefined;
  paused?: Set<number>;
  held?: boolean;
  scaledOff?: boolean;
  opsRunner?: boolean;
  unrestartable?: string;
  taskRows?: TaskRestartRow[];
  onStart?: (r: ListenerHealRunner) => string;
  onRestart?: (r: ListenerHealRunner, pid: number) => void;
  freshCensus?: () => RunnerCensus;
} = {}) {
  let now = Date.parse('2026-12-17T16:30:00Z');
  let state: ListenerHealState | undefined;
  let mode: RunnerHealMode = o.mode ?? 'enforce';
  const runners: ListenerHealRunner[] = o.runners ?? [
    { name: 'ffu-beast', root: R1 },
    { name: 'ffu-beast-2', root: R2 },
    { name: 'ffu-beast-3', root: R3 },
  ];
  let census: RunnerCensus = o.census ?? {
    listeners: [
      { pid: 10384, root: C1, busy: false },
      { pid: 10385, root: C2, busy: false },
      { pid: 10386, root: C3, busy: false },
    ],
    workers: [],
    leftovers: [],
  };
  let httpsPids: Set<number> | undefined = 'httpsPids' in o ? o.httpsPids : new Set([10384, 10385, 10386]);
  let paused = o.paused ?? new Set<number>();
  const diagMap: Record<string, string | undefined> = o.diag ?? {
    [R1]: logLine(now - 10 * 60_000),
    [R2]: logLine(now - 10 * 60_000),
    [R3]: logLine(now - 10 * 60_000),
  };
  const lines: string[] = [];
  const actions: string[] = [];
  let censusCalls = 0;

  const deps: RunnerListenerHealDeps = {
    platform: 'win32',
    mode: () => mode,
    runners: async () => runners,
    census: async () => {
      censusCalls++;
      if (o.freshCensus && censusCalls % 2 === 0) return o.freshCensus();
      return census;
    },
    diag: (root) => diagMap[root],
    httpsPids: async () => httpsPids,
    paused: () => paused,
    held: () => !!o.held,
    scaledOff: () => !!o.scaledOff,
    opsRunner: () => !!o.opsRunner,
    unrestartable: async () => o.unrestartable,
    start: async (r) => {
      actions.push(`start:${r.name}`);
      return o.onStart ? o.onStart(r) : `scheduled task \\${r.name}`;
    },
    restart: async (r, pid) => {
      actions.push(`restart:${r.name}:${pid}`);
      o.onRestart?.(r, pid);
    },
    ...(o.taskRows
      ? {
          checkTaskRestart: async (_roots, fix) => {
            actions.push(`tasks:${fix ? 'fix' : 'check'}`);
            return o.taskRows!.map((row) => (fix && (row.restartCount ?? 0) <= 0 ? { ...row, restartCount: 999, updated: true } : row));
          },
        }
      : {}),
    readState: () => (state ? JSON.parse(JSON.stringify(state)) : undefined),
    writeState: (s) => {
      state = JSON.parse(JSON.stringify(s));
    },
    log: (line) => lines.push(line),
    now: () => now,
  };

  return {
    heal: new RunnerListenerHeal(deps),
    lines,
    actions,
    now: () => now,
    advance: (ms: number) => (now += ms),
    setMode: (m: RunnerHealMode) => (mode = m),
    setCensus: (c: RunnerCensus) => (census = c),
    setHttps: (p: Set<number> | undefined) => (httpsPids = p),
    setPaused: (p: Set<number>) => (paused = p),
    setDiag: (root: string, text: string | undefined) => (diagMap[root] = text),
    state: () => state,
    setState: (s: ListenerHealState) => (state = s),
  };
}

test('w9597: log timestamp parser and cross-platform socket parsers', () => {
  const tail = [
    '[2026-12-17 14:19:29Z INFO RSAEncryptedFileKeyManager] Loading RSA key parameters',
    '[2026-12-17 15:08:56Z INFO GitHubActionsService] AAD Correlation ID for this token request: Unknown',
    '   at System.Net.Sockets.Socket.ReadAsync()',
  ].join('\n');
  assert.equal(lastLogTimestamp(tail), Date.parse('2026-12-17T15:08:56Z'));
  assert.equal(lastLogTimestamp(undefined), undefined);
  assert.equal(lastLogTimestamp('no timestamps here'), undefined);

  const winNetstat = [
    '  TCP    192.168.1.5:52224    20.85.130.105:443      ESTABLISHED     16380',
    '  TCP    192.168.1.5:52225    20.85.130.105:443      CLOSE_WAIT      10384',
    '  TCP    [2001:db8::1]:52226  [2606:4700::1]:443     ESTABLISHED     19852',
    '  TCP    192.168.1.5:52227    20.85.130.105:80       ESTABLISHED     11111',
  ].join('\r\n');
  assert.deepEqual([...parseWinNetstatHttps(winNetstat)].sort((a, b) => a - b), [16380, 19852]);

  const linuxSs = [
    '0 0 192.168.1.10:41234 20.85.130.105:443 users:(("Runner.Listener",pid=4201,fd=12))',
    '0 0 192.168.1.10:41235 20.85.130.105:80  users:(("Runner.Listener",pid=4202,fd=12))',
    '0 0 [::1]:41236 [2606:4700::1]:443 users:(("Runner.Listener",pid=4203,fd=15))',
  ].join('\n');
  assert.deepEqual([...parseLinuxSsHttps(linuxSs)].sort((a, b) => a - b), [4201, 4203]);

  const darwinLsof = ['p7101', 'n192.168.1.2:55111->20.85.130.105:443', 'p7102'].join('\n');
  assert.deepEqual([...parseDarwinLsofHttps(darwinLsof)].sort((a, b) => a - b), [7101, 7102]);
});

test('w9597: mode switch line and CLI flag follow runnerEnvHeal pattern', () => {
  assert.match(runnerListenerHealLine(undefined), /runner listener heal: warn \(the default: daemon\.json has no runnerListenerHeal\) \(w9597\)/);
  assert.match(runnerListenerHealLine('enforce'), /runner listener heal: enforce \(w9597\)/);
  assert.match(runnerListenerHealLine('off'), /runner listener heal: off \(w9597\)/);
  assert.match(runnerListenerHealLine('bogus'), /runner listener heal: warn .*not off, warn or enforce/);
  assert.equal(runnerListenerHealFlag(undefined), undefined);
  assert.equal(runnerListenerHealFlag('warn'), 'warn');
  assert.throws(() => runnerListenerHealFlag('on'), /--runner-listener-heal is off, warn or enforce/);
  assert.deepEqual(applyRunnerListenerHeal({ id: 'beast' }, 'enforce'), { id: 'beast', runnerListenerHeal: 'enforce' });
});

test('w9597: healthy runners in warn mode report all healthy on status and log once', async () => {
  const h = harness({ mode: 'warn' });
  await h.heal.tick();
  assert.equal(h.actions.length, 0);
  for (const r of [R1, R2, R3]) {
    assert.equal(h.heal.healthOf(r)?.status, 'healthy');
    assert.equal(h.heal.healthOf(r)?.mode, 'warn');
    assert.equal(h.heal.healthOf(r)?.githubSocket, true);
  }
  assert.match(h.lines.join('\n'), /checked 3 runner\(s\) \(warn\): ffu-beast healthy, ffu-beast-2 healthy, ffu-beast-3 healthy/);
  const count = h.lines.length;
  h.advance(60_000);
  await h.heal.tick();
  assert.equal(h.lines.length, count, 'unchanged healthy summary is not re-logged every minute');
});

test('w9597: dead listener detected after 2 looks; warn logs only, enforce starts it', async () => {
  const h = harness({
    mode: 'warn',
    census: {
      listeners: [
        { pid: 10385, root: C2, busy: false },
        { pid: 10386, root: C3, busy: false },
      ],
      workers: [],
      leftovers: [],
    },
    httpsPids: new Set([10385, 10386]),
  });
  await h.heal.tick();
  assert.equal(h.actions.length, 0, 'one look is not enough');
  h.advance(60_000);
  await h.heal.tick();
  assert.equal(h.actions.length, 0, 'warn mode does not start');
  assert.equal(h.heal.healthOf(R1)?.status, 'dead');
  assert.match(h.lines.join('\n'), /ffu-beast .* no listener for 2 looks: would start it/);

  // Switch to enforce: next look starts it
  h.setMode('enforce');
  h.advance(60_000);
  await h.heal.tick();
  assert.deepEqual(h.actions, ['start:ffu-beast']);
  assert.match(h.lines.join('\n'), /ffu-beast .* started \(scheduled task \\ffu-beast\) \(1\/3 in 24 h\)/);
  assert.equal(h.state()!.restarts['ffu-beast'].length, 1);
});

test('w9597: simulated dead listener in sandbox is restarted and returns to healthy with persisted state', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w9597-sim-'));
  try {
    let listenerPid: number | undefined = undefined;
    let now = Date.parse('2026-12-17T17:00:00Z');
    const logs: string[] = [];
    const heal = new RunnerListenerHeal({
      platform: 'win32',
      mode: () => 'enforce',
      runners: async () => [{ name: 'ffu-sim', root: R1 }],
      census: async () => ({
        listeners: listenerPid ? [{ pid: listenerPid, root: C1, busy: false }] : [],
        workers: [],
        leftovers: [],
      }),
      diag: () => logLine(now - 60_000),
      httpsPids: async () => (listenerPid ? new Set([listenerPid]) : new Set()),
      paused: () => new Set(),
      held: () => false,
      opsRunner: () => false,
      start: async () => {
        listenerPid = 55501; // simulated restart spawns new listener
        return 'scheduled task \\ffu-sim';
      },
      restart: async () => {},
      readState: () => readListenerHealState(dir, (l) => logs.push(l)),
      writeState: (s) => writeListenerHealState(dir, s),
      log: (l) => logs.push(l),
      now: () => now,
    });

    for (let i = 0; i < DEAD_CONFIRM_LOOKS; i++) {
      await heal.tick();
      now += 60_000;
    }
    assert.equal(listenerPid, 55501, 'dead listener was restarted');
    // Next tick observes the revived listener as healthy with restarts24h = 1
    await heal.tick();
    assert.equal(heal.healthOf(R1)?.status, 'healthy');
    assert.equal(heal.healthOf(R1)?.restarts24h, 1);
    assert.equal((await readListenerHealState(dir, () => {}))?.restarts['ffu-sim']?.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w9597: stalled listener (log >= 75 min old, no :443 socket, sibling has one) detected and restarted', async () => {
  const h = harness({ mode: 'warn', httpsPids: new Set([10385, 10386]) });
  h.setDiag(R1, logLine(h.now() - STALL_LOG_MS - 10 * 60_000));
  await h.heal.tick();
  assert.equal(h.actions.length, 0, 'first look only marks suspect');
  h.advance(60_000);
  await h.heal.tick();
  assert.equal(h.heal.healthOf(R1)?.status, 'stalled');
  assert.equal(h.heal.healthOf(R1)?.githubSocket, false);
  assert.equal(h.actions.length, 0, 'warn mode does not restart');
  assert.match(h.lines.join('\n'), /idle listener pid 10384 stalled .* would restart it/);

  // Flip to enforce -> restarts pid 10384
  h.setMode('enforce');
  h.advance(60_000);
  await h.heal.tick();
  assert.deepEqual(h.actions, ['restart:ffu-beast:10384']);
  assert.match(h.lines.join('\n'), /idle listener pid 10384 stalled .*: restarted \(1\/3 in 24 h\)/);
});

test('w9597: whole-host network outage (no sibling has :443 socket) does not falsely restart', async () => {
  const h = harness({ mode: 'enforce', httpsPids: new Set() });
  h.setDiag(R1, logLine(h.now() - STALL_LOG_MS - 20 * 60_000));
  for (let i = 0; i < 4; i++) {
    await h.heal.tick();
    h.advance(60_000);
  }
  assert.equal(h.actions.length, 0, 'no sibling has a socket -> host network outage, not a single-runner stall');
  assert.equal(h.heal.healthOf(R1)?.status, 'healthy');
});

test('w9597: recently unpaused listener gets grace period before stall detection', async () => {
  const h = harness({ mode: 'enforce', httpsPids: new Set([10385, 10386]), paused: new Set([10384]) });
  h.setDiag(R1, logLine(h.now() - STALL_LOG_MS - 30 * 60_000));
  await h.heal.tick();
  // Unpause it, advance less than STALL_RESUME_GRACE_MS
  h.setPaused(new Set());
  h.advance(STALL_RESUME_GRACE_MS - 60_000);
  await h.heal.tick();
  assert.equal(h.actions.length, 0, 'within resume grace period');
  // Past grace period, 2 looks confirm stall
  h.advance(2 * 60_000);
  await h.heal.tick();
  h.advance(60_000);
  await h.heal.tick();
  assert.deepEqual(h.actions, ['restart:ffu-beast:10384']);
});

test('w9597: active Runner.Worker or busy log refuses restart (dead, stalled, and fresh-recheck race)', async () => {
  // 1. Stalled signals present, but Runner.Worker is active
  const h1 = harness({
    mode: 'enforce',
    runners: [
      { name: 'ffu-beast', root: R1 },
      { name: 'ffu-beast-2', root: R2 },
    ],
    census: {
      listeners: [
        { pid: 10384, root: C1, busy: false },
        { pid: 10385, root: C2, busy: false },
      ],
      workers: [{ pid: 99001, root: C1 }],
      leftovers: [],
    },
    httpsPids: new Set([10385]),
  });
  h1.setDiag(R1, logLine(h1.now() - STALL_LOG_MS - 30 * 60_000));
  for (let i = 0; i < 4; i++) {
    await h1.heal.tick();
    h1.advance(60_000);
  }
  assert.equal(h1.actions.length, 0, 'never touch a runner with a Runner.Worker');

  // 2. Listener idle on first census, but worker appears on fresh recheck right before restart
  let freshNow = false;
  const h2 = harness({
    mode: 'enforce',
    httpsPids: new Set([10385, 10386]),
    freshCensus: () => ({
      listeners: [
        { pid: 10384, root: C1, busy: freshNow },
        { pid: 10385, root: C2, busy: false },
        { pid: 10386, root: C3, busy: false },
      ],
      workers: freshNow ? [{ pid: 99002, root: C1 }] : [],
      leftovers: [],
    }),
  });
  h2.setDiag(R1, logLine(h2.now() - STALL_LOG_MS - 30 * 60_000));
  await h2.heal.tick(); // look 1 (no fresh check yet)
  h2.advance(60_000);
  freshNow = true;
  await h2.heal.tick(); // look 2 triggers fresh recheck -> sees worker -> refuses!
  assert.equal(h2.actions.length, 0, 'fresh recheck caught newly started Runner.Worker');
});

test('w9597: rate limit caps restarts at LISTENER_HEALS_PER_DAY (3) in 24 h and resets next day', async () => {
  const h = harness({
    mode: 'enforce',
    census: { listeners: [{ pid: 10385, root: C2, busy: false }], workers: [], leftovers: [] },
    httpsPids: new Set([10385]),
    runners: [{ name: 'ffu-beast', root: R1 }, { name: 'ffu-beast-2', root: R2 }],
  });
  for (let i = 0; i < 12; i++) {
    await h.heal.tick();
    h.advance(60_000);
    await h.heal.tick();
    h.advance(LISTENER_HEAL_COOLDOWN_MS);
  }
  assert.equal(h.actions.filter((a) => a === 'start:ffu-beast').length, LISTENER_HEALS_PER_DAY);
  assert.match(h.lines.join('\n'), /restarted 3 times in 24 h: left for a person/);

  // 24 hours later, rate limit resets
  h.advance(24 * 3_600_000);
  await h.heal.tick();
  h.advance(60_000);
  await h.heal.tick();
  assert.equal(h.actions.filter((a) => a === 'start:ffu-beast').length, LISTENER_HEALS_PER_DAY + 1);
});

test('w9597: machine status wire format and text formatting include listener health', () => {
  const wire = ciRunnersReportOf({
    at: '2026-12-17T17:00:00Z',
    runners: [
      { name: 'ffu-beast', root: R1, state: 'running', plan: 'on', health: { status: 'healthy', mode: 'warn', githubSocket: true } },
      { name: 'ffu-beast-2', root: R2, state: 'running', plan: 'on', health: { status: 'stalled', mode: 'warn', logAgeMin: 82, githubSocket: false, detail: 'no log for 82 min' } },
      { name: 'ffu-beast-3', root: R3, state: 'running', plan: 'on', health: { status: 'healthy', mode: 'enforce', restarts24h: 1 } },
    ],
  });
  assert.ok(wire);
  assert.equal(wire.runners.length, 3);
  const gh = { status: 'online', busy: false, labels: ['self-hosted', 'ffu'] };
  assert.match(ciRunnerStateText(wire.runners[0], gh), /ffu-beast \(ffu\): running, plan on, GitHub online, listener healthy \[warn\]/);
  assert.match(ciRunnerStateText(wire.runners[1], gh), /listener STALLED \[warn\] \(no log for 82 min\)/);
  assert.match(ciRunnerStateText(wire.runners[2], gh), /listener healthy \[enforce\], 1 heal restart in 24h/);
});

test('w9597: Windows scheduled task restart-on-exit scripts and check/fix behavior', async () => {
  const s = winTaskRestartScript([R1], true);
  assert.match(s, /RestartCount = 999/);
  assert.match(s, /RestartInterval = 'PT1M'/);
  assert.match(s, /MultipleInstances = 'IgnoreNew'/);
  assert.throws(() => winTaskRestartScript(['F:\\bad;path'], true));

  const byName = winSetTaskRestartByNameScript('ffu-beast');
  assert.match(byName, /Get-ScheduledTask -TaskName 'ffu-beast'/);
  assert.match(byName, /RestartCount = 999/);
  assert.throws(() => winSetTaskRestartByNameScript('bad;name'));

  // Warn mode logs RestartCount=0 without fixing; enforce fixes
  const hw = harness({ mode: 'warn', taskRows: [{ root: R1, task: '\\ffu-runner', restartCount: 0 }] });
  await hw.heal.tick();
  assert.deepEqual(hw.actions, ['tasks:check']);
  assert.match(hw.lines.join('\n'), /scheduled task \\ffu-runner has RestartCount=0.*would set RestartCount=999/);

  const he = harness({ mode: 'enforce', taskRows: [{ root: R1, task: '\\ffu-runner', restartCount: 0 }] });
  await he.heal.tick();
  assert.deepEqual(he.actions, ['tasks:fix']);
  assert.match(he.lines.join('\n'), /scheduled task \\ffu-runner: set RestartCount=999/);
});
