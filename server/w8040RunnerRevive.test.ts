// w8040: RunnerEnv.revive() starts a registered runner found with no listener again (Windows; ffu-beast-2 stayed offline
// 5.6 h on 2026-12-03 because nothing did).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunnerCensus } from '../machine/benchRunners.ts';
import type { RunnerHealMode } from '../machine/runnerHeal.ts';
import { REVIVES_PER_DAY, RunnerEnv, type EnvRunner, type RunnerEnvDeps, type RunnerEnvState, START_EVERY_MS } from '../machine/runnerEnv.ts';

const ROOT = 'F:\\ffw\\ffu-runners\\ffu-beast-2';
const CROOT = 'F:/ffw/ffu-runners/ffu-beast-2';
const OTHER = 'F:/ffw/ffu-runners/ffu-beast-3';
const TMP = `${ROOT}\\_tmp`;

function harness(o: { mode?: RunnerHealMode | 'absent'; held?: boolean; moving?: boolean; service?: boolean; startFails?: boolean; names?: Record<string, string> } = {}) {
  let now = 1_000_000;
  let state: RunnerEnvState | undefined;
  // the runner's listener is gone; another runner's runs
  let census: RunnerCensus = { listeners: [{ pid: 9, root: OTHER, busy: true }], workers: [], leftovers: [] };
  const lines: string[] = [];
  const did: string[] = [];
  const r: EnvRunner = { name: 'ffu-beast-2', root: ROOT };
  const mode = o.mode ?? 'enforce';
  const deps: RunnerEnvDeps = {
    platform: 'win32',
    runners: async () => [r],
    tempDir: () => TMP,
    // already configured: only revive() acts
    configured: async () => new Map([['TMPDIR', TMP], ['TEMP', TMP], ['TMP', TMP]]),
    configure: async () => void did.push('configure'),
    current: async () => true,
    restart: async () => void did.push('restart'),
    alive: async (x, c) => c.listeners.some((l) => l.root.toLowerCase() === x.root.replace(/\\/g, '/').toLowerCase()),
    start: async () => {
      did.push('start');
      if (o.startFails) throw new Error('powershell: no task');
      return 'scheduled task \\ffu-beast-2';
    },
    held: () => !!o.held,
    opsRunner: () => false,
    ...(mode === 'absent' ? {} : { reviveMode: () => mode }),
    agentName: (root) => o.names?.[root.replace(/\\/g, '/')] ?? root.replace(/\\/g, '/').split('/').pop(),
    moving: () => !!o.moving,
    unrestartable: async () => (o.service ? 'it runs as a Windows service' : undefined),
    census: async () => census,
    diag: () => undefined,
    paused: () => new Set(),
    readState: () => (state ? JSON.parse(JSON.stringify(state)) : undefined),
    writeState: (s) => {
      state = JSON.parse(JSON.stringify(s));
    },
    log: (t) => lines.push(t),
    now: () => now,
  };
  return {
    env: new RunnerEnv(deps),
    did,
    lines,
    state: () => state,
    setState: (s: RunnerEnvState) => (state = s),
    advance: (ms: number) => (now += ms),
    setCensus: (c: RunnerCensus) => (census = c),
    back: () => (census = { listeners: [{ pid: 5920, root: CROOT, busy: false }, { pid: 9, root: OTHER, busy: true }], workers: [], leftovers: [] }),
  };
}

const starts = (did: string[]) => did.filter((x) => x === 'start').length;

test('revive: a runner with no listener for two looks is started again, and said', async () => {
  const h = harness();
  await h.env.tick();
  assert.equal(starts(h.did), 0, 'one look is not enough');
  h.advance(60_000);
  await h.env.tick();
  assert.equal(starts(h.did), 1);
  assert.match(h.lines.join('\n'), /ffu-beast-2 .* had no listener for 2 looks: started again \(scheduled task \\ffu-beast-2\) \(w8040\)/);
  assert.equal(h.state()!.revived!['ffu-beast-2'].length, 1);
});

test('revive: a runner back before the second look is not started', async () => {
  const h = harness();
  await h.env.tick();
  h.back();
  await h.env.tick();
  h.advance(60_000);
  await h.env.tick();
  assert.equal(starts(h.did), 0);
});

test('revive: off when no mode is wired, and when it is "off"', async () => {
  for (const mode of ['absent', 'off'] as const) {
    const h = harness({ mode });
    for (let i = 0; i < 5; i++) {
      await h.env.tick();
      h.advance(START_EVERY_MS);
    }
    assert.equal(starts(h.did), 0, mode);
    assert.equal(h.lines.filter((l) => /w8040/.test(l)).length, 0, mode);
  }
});

test('revive: "warn" says once it would start it and starts nothing', async () => {
  const h = harness({ mode: 'warn' });
  for (let i = 0; i < 5; i++) {
    await h.env.tick();
    h.advance(START_EVERY_MS);
  }
  assert.equal(starts(h.did), 0);
  assert.equal(h.lines.filter((l) => /would start it again/.test(l)).length, 1);
});

test('revive: never while a hold has the runners, a move names it, its job still runs, or it is a Windows service', async () => {
  for (const o of [{ held: true }, { moving: true }, { service: true }]) {
    const h = harness(o);
    for (let i = 0; i < 4; i++) {
      await h.env.tick();
      h.advance(START_EVERY_MS);
    }
    assert.equal(starts(h.did), 0, JSON.stringify(o));
  }
  const h = harness();
  h.setCensus({ listeners: [], workers: [{ pid: 11, root: CROOT }], leftovers: [] });
  for (let i = 0; i < 4; i++) {
    await h.env.tick();
    h.advance(START_EVERY_MS);
  }
  assert.equal(starts(h.did), 0, 'a job still runs from it');
});

test('revive: never when its registration runs from another folder (a moved copy)', async () => {
  const h = harness({ names: { [CROOT]: 'ffu-beast-2', [OTHER]: 'ffu-beast-2' } });
  for (let i = 0; i < 4; i++) {
    await h.env.tick();
    h.advance(START_EVERY_MS);
  }
  assert.equal(starts(h.did), 0);
  assert.equal(h.lines.filter((l) => /runs from another folder/.test(l)).length, 1);
});

test('revive: leaves a restart of its own to recover()', async () => {
  const h = harness();
  h.setState({ restarting: [{ name: 'ffu-beast-2', root: ROOT, at: 1_000_000, pid: 40732 }], done: {} });
  await h.env.tick();
  h.advance(30_000);
  await h.env.tick();
  // recover() has not started it yet (FIRST_LOOK_MS), and revive() did not either
  assert.equal(starts(h.did), 0);
});

test('revive: every START_EVERY_MS at most, REVIVES_PER_DAY in 24 h, then left for a person; a failed start counts', async () => {
  const h = harness({ startFails: true });
  for (let i = 0; i < 60; i++) {
    await h.env.tick();
    h.advance(60_000);
  }
  assert.equal(starts(h.did), REVIVES_PER_DAY);
  assert.match(h.lines.join('\n'), /starting it again failed: powershell: no task/);
  assert.equal(h.lines.filter((l) => /left for a person/.test(l)).length, 1);
  // a day later it is tried again
  h.advance(24 * 3_600_000);
  await h.env.tick();
  h.advance(60_000);
  await h.env.tick();
  assert.equal(starts(h.did), REVIVES_PER_DAY + 1);
});

test('revive: the 24 h count survives a daemon restart (the state file)', async () => {
  const h = harness();
  await h.env.tick();
  h.advance(60_000);
  await h.env.tick();
  assert.equal(starts(h.did), 1);
  const saved = h.state()!;
  const h2 = harness();
  h2.setState(saved);
  h2.advance(60_000);
  await h2.env.tick();
  h2.advance(60_000);
  await h2.env.tick();
  assert.equal(starts(h2.did), 0, 'within START_EVERY_MS of the last start');
});
