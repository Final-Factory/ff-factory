// w7002: the portal's values for a machine from its machine config file (shared/machineConfig.ts portalConfigPlan,
// docs/machine-config.md "The portal's values"). lothsahn, 2026-11-29: "The worker setting files should be the system of
// record."
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CONFIG_DAEMON_KEYS,
  DERIVED_DAEMON_KEYS,
  MACHINE_RECORD_KEY_HOMES,
  PORTAL_CONFIG_KEYS,
  PORTAL_KEY_HOMES,
  machineConfigLine,
  portalConfigPlan,
  portalValueProblem,
  sanitizeMachineConfigReport,
  seedMachineConfig,
} from '../shared/machineConfig.ts';
import { machineConfigStamp, machineConfigTrust, readMachineConfigReport } from './machineConfig.ts';

const PORTAL = { maxSandboxes: 6, maxAgentsPerSandbox: 2, maxUnity: 3, diskWarnGB: 40, noTimedRuns: 'Ben uses it', personPlay: { enabled: false, graceMinutes: 10 } };

test('w7002: no per-machine choice in the portal record lies outside the file', () => {
  const config = Object.entries(MACHINE_RECORD_KEY_HOMES).filter(([, h]) => h === 'config').map(([k]) => k).sort();
  const record = Object.entries(PORTAL_KEY_HOMES).filter(([, h]) => h !== 'appConfig').map(([k]) => k).sort();
  // Every record key that is a choice is a portal key of the file, and every portal key the record keeps is one.
  assert.deepEqual(config, record);
  assert.deepEqual(Object.keys(PORTAL_KEY_HOMES).sort(), [...PORTAL_CONFIG_KEYS].sort());
  // The record's daemon-side choices are the file's daemon section's keys, and its install keys the installer derives.
  for (const k of ['unityEditorRoot', 'unityPath']) assert.ok(CONFIG_DAEMON_KEYS.includes(k), k);
  for (const k of ['sandboxIdleStopMinutes', 'hostGuard']) assert.ok(CONFIG_DAEMON_KEYS.includes(k), `daemonExtras.${k}`);
  for (const k of ['root', 'appDir', 'repoPath', 'tempDir', 'portalUrl']) assert.ok(DERIVED_DAEMON_KEYS.includes(k) || k === 'portalUrl', k);
});

test('w7002: the plan takes what the file says within the portal\'s bounds, refuses the rest and never unsets', () => {
  const plan = portalConfigPlan({ ...PORTAL, maxUnity: 2, maxSandboxes: 40, noTimedRuns: '', slotRepos: 'all', noSsh: true }, PORTAL);
  assert.deepEqual(plan.take, [
    { key: 'maxUnity', from: 3, to: 2 },
    { key: 'slotRepos', from: undefined, to: 'all' },
    { key: 'noTimedRuns', from: 'Ben uses it', to: '' },
  ]);
  assert.deepEqual(plan.refused.map((r) => r.key), ['maxSandboxes']);
  assert.match(plan.refused[0].why, /^40 is outside the portal's bounds for maxSandboxes$/);
  assert.deepEqual(plan.reported, ['noSsh'], 'the install decides the portal ssh; the file only reports it');
  assert.deepEqual(plan.toFile, []);
  // An enforcing update seeds the file with an empty portal section: nothing is unset, the portal's values go into the file.
  const empty = portalConfigPlan({}, PORTAL);
  assert.deepEqual(empty.take, []);
  assert.deepEqual(empty.toFile.map((t) => t.key), ['maxSandboxes', 'maxAgentsPerSandbox', 'maxUnity', 'diskWarnGB', 'noTimedRuns', 'personPlay']);
  assert.deepEqual(portalConfigPlan(PORTAL, PORTAL), { take: [], refused: [], toFile: [], reported: [] });
  assert.deepEqual(portalConfigPlan({ playOnly: '', noPlayers: '' }, {}), { take: [], refused: [], toFile: [], reported: [] }, '"" is no reason, as the portal leaves it out');
});

test('w7002: the bounds are add_machine\'s and the config section\'s shapes', () => {
  for (const [k, v] of [['maxSandboxes', 8], ['maxUnity', 0], ['librarySeedCopy', 'clone'], ['protectedPaths', ['D:\\x']], ['personPlay', { enabled: true, graceMinutes: 5, who: 'lothsahn' }], ['activityPause', { enabled: false, idleMinutes: 90 }], ['cleanup', { everyMinutes: 60, softFreeGB: 50 }], ['playOnly', '']] as const) {
    assert.equal(portalValueProblem(k, v), undefined, k);
  }
  for (const [k, v] of [['maxSandboxes', 0], ['maxSandboxes', 2.5], ['maxUnity', 9], ['librarySeed', ' '], ['slotRepos', 'some'], ['protectedPaths', 'D:\\x'], ['personPlay', { enabled: 'yes', graceMinutes: 5 }], ['personPlay', { enabled: true, graceMinutes: 5, extra: 1 }], ['noPlayers', 'x'.repeat(301)], ['nope', 1]] as const) {
    assert.ok(portalValueProblem(k, v), `${k} ${JSON.stringify(v)}`);
  }
});

test('w7002: in warn the line reports the drift only, as before; enforce says what the portal would take, or why not', () => {
  const ok = { path: 'p', state: 'ok' as const, daemon: [], unknown: [], portal: { ...PORTAL, maxUnity: 2 }, holds: {} };
  const warn = machineConfigLine({ ...ok, mode: 'warn' }, PORTAL, {}, [])!;
  assert.equal(warn, 'machine config (w6949, warn only): off its config: maxUnity: config 2, portal 3');
  assert.equal(machineConfigLine(ok, PORTAL, {}, []), warn, 'an older daemon (no mode) reads as warn');
  const enforce = machineConfigLine({ ...ok, mode: 'enforce', trusted: true }, PORTAL, {}, [])!;
  assert.equal(enforce, 'machine config (w6949, warn only): the portal would take from the file: maxUnity 3 -> 2');
  const held = machineConfigLine({ ...ok, mode: 'enforce', held: 'the worker fence is off here' }, PORTAL, {}, [])!;
  assert.match(held, /off its config: maxUnity: config 2, portal 3; the portal takes nothing from the file: the worker fence is off here$/);
});

test('w7002: an enforcing report is trusted only when the daemon says so', () => {
  const base = { path: 'p', state: 'ok', daemon: [], unknown: [], portal: PORTAL, holds: {} };
  assert.equal(sanitizeMachineConfigReport({ ...base, mode: 'enforce' })!.held, 'not checked yet');
  assert.equal(sanitizeMachineConfigReport({ ...base, mode: 'enforce', trusted: 'yes' })!.held, 'not checked yet');
  const t = sanitizeMachineConfigReport({ ...base, mode: 'enforce', trusted: true })!;
  assert.equal(t.held, undefined);
  assert.equal(t.trusted, true);
  assert.equal(sanitizeMachineConfigReport({ ...base, mode: 'enforce', held: 'x'.repeat(400) })!.held!.length, 300);
  const w = sanitizeMachineConfigReport({ ...base, mode: 'warn', trusted: true })!;
  assert.equal(w.mode, 'warn');
  assert.equal(w.trusted, undefined);
});

test('w7002: the daemon checks the file once and a changed file is not checked yet', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7002-'));
  try {
    const mj = path.join(dir, 'machine.json');
    const fenceOn = process.platform === 'win32' ? { workerIntegrity: 'low' } : process.platform === 'darwin' ? { workerFence: 'seatbelt' } : { writeLock: true };
    const daemon = { id: 'beast', machineConfig: 'enforce', ...fenceOn };
    fs.writeFileSync(mj, JSON.stringify(seedMachineConfig({ id: 'beast', daemon, portal: PORTAL })));
    assert.equal(readMachineConfigReport({ daemon, home: dir, file: mj }).held, 'not checked yet');
    // Another machine's file is held whoever owns it (a fenced test run's own folder is held earlier, for its label).
    const other = await machineConfigTrust({ daemon, id: 'm5', home: dir, file: mj });
    assert.match(other.held ?? '', /for machine "beast", not m5|integrity label|owned by|writable by/);
    const off = await machineConfigTrust({ daemon: { id: 'beast', machineConfig: 'enforce' }, id: 'beast', home: dir, file: mj });
    assert.match(off.held ?? '', /worker fence is off/);
    assert.deepEqual(await machineConfigTrust({ daemon: { id: 'beast' }, id: 'beast', home: dir, file: mj }), { stamp: machineConfigStamp(mj) }, 'warn: nothing to check');
    const r = readMachineConfigReport({ daemon, home: dir, file: mj, trust: other });
    assert.equal(r.held, other.held);
    fs.writeFileSync(mj, JSON.stringify(seedMachineConfig({ id: 'beast', daemon, portal: { ...PORTAL, maxUnity: 1 } })) + ' ');
    assert.equal(readMachineConfigReport({ daemon, home: dir, file: mj, trust: other }).held, 'not checked yet', 'a changed file');
    assert.equal(readMachineConfigReport({ daemon: { id: 'beast' }, home: dir, file: mj }).held, undefined, 'warn holds nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
