// w7002: the portal's values for a machine from its machine config file (shared/machineConfig.ts portalConfigPlan,
// docs/machine-config.md "The portal's values"). lothsahn, 2026-11-29: "The worker setting files should be the system of
// record."
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Config } from '../server/config.ts';
import { normalizeSetting } from '../server/appConfig.ts';
import { MachineManager, NO_TIMED_RUNS, limitOptions, machineDir, noTimedRunsOf } from '../server/machines.ts';
import { SessionManager } from '../server/sessions.ts';
import { Store } from '../server/store.ts';
import type { Machine } from '../shared/types.ts';
import {
  CONFIG_DAEMON_KEYS,
  DERIVED_DAEMON_KEYS,
  MACHINE_RECORD_KEY_HOMES,
  PORTAL_CONFIG_KEYS,
  PORTAL_KEY_HOMES,
  machineConfigLine,
  portalConfigDrift,
  portalConfigPlan,
  portalConfigSync,
  portalSectionAfter,
  portalValueProblem,
  sanitizeMachineConfigReport,
  sanitizePortalWrite,
  seedMachineConfig,
} from '../shared/machineConfig.ts';
import { OWNER_UNREAD, machineConfigRecheckDelay, machineConfigStamp, machineConfigTrust, readMachineConfigReport, writeMachineConfigPortal } from './machineConfig.ts';

const PORTAL = { maxSandboxes: 6, maxAgentsPerSandbox: 2, maxUnity: 3, diskWarnGB: 40, noTimedRuns: 'Ben uses it', personPlay: { enabled: false, graceMinutes: 10 } };
const NONE = { take: [], refused: [], toFile: [], reported: [] };

test('w7002: no per-machine choice in the portal record lies outside the file', () => {
  const config = Object.entries(MACHINE_RECORD_KEY_HOMES).filter(([, h]) => h === 'config').map(([k]) => k).sort();
  const record = Object.entries(PORTAL_KEY_HOMES).filter(([, h]) => h === 'record').map(([k]) => k).sort();
  // Every record key that is a choice is a portal key of the file, and every portal key the record keeps is one.
  assert.deepEqual(config, record);
  assert.deepEqual(Object.keys(PORTAL_KEY_HOMES).sort(), [...PORTAL_CONFIG_KEYS].sort());
  // A portal key the file only reports is one the install decides, in the record too.
  for (const [k, h] of Object.entries(PORTAL_KEY_HOMES)) if (h === 'reported') assert.equal(MACHINE_RECORD_KEY_HOMES[k as keyof Machine], 'install', k);
  // The record's daemon-side choices are the file's daemon section's keys, and its install keys the installer derives.
  for (const k of ['unityEditorRoot', 'unityPath', 'unityMcpServer']) assert.ok(CONFIG_DAEMON_KEYS.includes(k), k);
  for (const k of ['sandboxIdleStopMinutes', 'hostGuard']) assert.ok(CONFIG_DAEMON_KEYS.includes(k), `daemonExtras.${k}`);
  for (const k of ['root', 'appDir', 'repoPath', 'tempDir', 'portalUrl']) assert.ok(DERIVED_DAEMON_KEYS.includes(k), k);
});

test('w7002: the plan takes what the file says within the portal\'s bounds, refuses the rest and never unsets', () => {
  const plan = portalConfigPlan({ ...PORTAL, maxUnity: 2, maxSandboxes: 40, noTimedRuns: '', slotRepos: 'all', noSsh: true }, PORTAL);
  assert.deepEqual(plan.take, [
    { key: 'maxUnity', from: 3, to: 2 },
    { key: 'slotRepos', from: undefined, to: 'all' },
    { key: 'noTimedRuns', from: 'Ben uses it', to: '' },
  ]);
  // Review 2: m5's built-in no-timed-runs reason (NO_TIMED_RUNS) is cleared by a record's "", and comes back if left out.
  assert.deepEqual(portalConfigPlan({ noTimedRuns: '  ' }, { noTimedRuns: NO_TIMED_RUNS.m5 }).take, [{ key: 'noTimedRuns', from: NO_TIMED_RUNS.m5, to: '' }]);
  assert.equal(noTimedRunsOf({ id: 'm5', noTimedRuns: '' }), undefined, 'the take as the record holds it: none');
  assert.deepEqual(plan.refused.map((r) => r.key), ['maxSandboxes']);
  assert.match(plan.refused[0].why, /^40 is outside the portal's bounds for maxSandboxes$/);
  assert.deepEqual(plan.reported.map((r) => r.key), ['noSsh'], 'the install decides the portal ssh; the file only reports it');
  assert.deepEqual(plan.toFile, []);
  // An enforcing update seeds the file with an empty portal section: nothing is unset, the portal's values go into the file.
  const empty = portalConfigPlan({}, PORTAL);
  assert.deepEqual(empty.take, []);
  assert.deepEqual(empty.toFile.map((t) => t.key), ['maxSandboxes', 'maxAgentsPerSandbox', 'maxUnity', 'diskWarnGB', 'noTimedRuns', 'personPlay']);
  assert.deepEqual(portalConfigPlan(PORTAL, PORTAL), NONE);
  assert.deepEqual(portalConfigPlan({ playOnly: '', noPlayers: '' }, {}), NONE, '"" is no reason, as the portal leaves it out');
});

test('w7002 review: the plan compares values whole and as the portal stores them, both sides', () => {
  // S4: a "" the portal stores (machine_update play_only "") and a blank reason are no reason on either side.
  assert.deepEqual(portalConfigPlan({ playOnly: '' }, { playOnly: '' }), NONE);
  assert.deepEqual(portalConfigPlan({ noTimedRuns: '  ' }, {}), NONE);
  assert.deepEqual(portalConfigPlan({ noTimedRuns: ' Ben uses it ' }, { noTimedRuns: 'Ben uses it' }), NONE);
  // Folders as machineDir stores them.
  assert.deepEqual(portalConfigPlan({ librarySeed: 'D:/seed/', protectedPaths: ['D:/x'] }, { librarySeed: 'D:\\seed', protectedPaths: ['D:\\x'] }), NONE);
  assert.deepEqual(portalConfigPlan({ protectedPaths: [] }, {}), NONE);
  assert.deepEqual(portalConfigPlan({ protectedPaths: ['D:/x', ' '] }, { protectedPaths: ['D:\\x'] }), NONE, 'a blank entry is dropped, as machine_update drops it');
  assert.deepEqual(portalConfigPlan({ librarySeed: 'D:/other' }, { librarySeed: 'D:\\seed' }).take, [{ key: 'librarySeed', from: 'D:\\seed', to: 'D:\\other' }], 'taken as the portal stores it');
  assert.deepEqual(portalConfigPlan({ librarySeed: '' }, { librarySeed: 'D:\\seed' }).take, [{ key: 'librarySeed', from: 'D:\\seed', to: undefined }], '"" clears a seed, as add_machine\'s does');
  // S1: a difference past flagValue's 160 characters still counts, in the plan and in the drift.
  assert.deepEqual(portalConfigPlan({ noPlayers: `${'x'.repeat(200)}b` }, { noPlayers: `${'x'.repeat(200)}a` }).take.map((t) => t.key), ['noPlayers']);
  const stale = { mode: 'on', everyHours: 6, untouchedHours: 24, shaBuildDays: 7, runRetentionDays: 14, logRetentionDays: 7, tempHours: 24 };
  const cleanup = { everyMinutes: 60, softFreeGB: 20, staleOutput: stale };
  const fileCleanup = { ...cleanup, staleOutput: { ...stale, tempHours: 48 } };
  assert.ok(JSON.stringify(cleanup).length > 160, 'the case S1 found: the whole cleanup value is past 160 characters');
  const drift = portalConfigDrift({ version: 1, id: 'pc', daemon: {}, portal: { cleanup: fileCleanup }, holds: {} }, { cleanup }, {});
  assert.deepEqual(drift.map((l) => l.split(':')[0]), ['cleanup'], 'the drift check sees it');
  assert.deepEqual(portalConfigDrift({ version: 1, id: 'pc', daemon: {}, portal: { cleanup }, holds: {} }, { cleanup }, {}), [], 'the same: no drift');
  const { staleOutput: _s, ...own } = cleanup;
  assert.deepEqual(portalConfigDrift({ version: 1, id: 'pc', daemon: {}, portal: { cleanup: own }, holds: {} }, { cleanup }, {}), [], 'review 2: a file without staleOutput is no drift, as the plan says');
  assert.deepEqual(portalConfigPlan({ cleanup: own }, { cleanup }), NONE);
  // S7: staleOutput is every machine's: reported, never taken from one machine's file.
  const p = portalConfigPlan({ cleanup: fileCleanup }, { cleanup });
  assert.deepEqual(p.take, []);
  assert.deepEqual(p.reported.map((r) => r.key), ['cleanup.staleOutput']);
  assert.deepEqual(portalConfigPlan({ cleanup: { ...cleanup, everyMinutes: 30 } }, { cleanup }).take, [{ key: 'cleanup', from: cleanup, to: { everyMinutes: 30, softFreeGB: 20 } }], 'its own part is taken, without staleOutput');
});

test('w7002 review: a value the sanitizer dropped is neither taken nor overwritten', () => {
  const paths = Array.from({ length: 16 }, (_, i) => `D:\\protected\\folder-number-${i}-${'p'.repeat(40)}`);
  assert.equal(portalValueProblem('protectedPaths', paths), undefined, 'within the bounds');
  const r = sanitizeMachineConfigReport({ path: 'p', state: 'ok', daemon: [], unknown: [], portal: { ...PORTAL, protectedPaths: paths }, holds: {}, mode: 'enforce', trusted: true })!;
  assert.deepEqual(r.dropped, ['protectedPaths']);
  assert.equal(r.portal!.protectedPaths, undefined);
  const portal = { ...PORTAL, protectedPaths: ['D:\\x'] };
  const plan = portalConfigPlan(r.portal!, portal, r.dropped);
  assert.deepEqual(plan.toFile, [], "the portal does not write its own over the file's");
  assert.deepEqual(plan.refused.map((x) => x.key), ['protectedPaths']);
  const line = machineConfigLine(r, portal, {}, [])!;
  assert.match(line, /protectedPaths is too long for the daemon report/);
  assert.doesNotMatch(line, /config unset/);
});

test("w7002 review: disk levels keep add_machine's rule across the two keys", () => {
  const plan = portalConfigPlan({ diskWarnGB: 40, diskCriticalGB: 50 }, { diskWarnGB: 40, diskCriticalGB: 20 });
  assert.deepEqual(plan.take, []);
  assert.deepEqual(plan.refused, [{ key: 'diskCriticalGB', why: 'diskCriticalGB 50 would be above diskWarnGB 40' }]);
  assert.deepEqual(portalConfigPlan({ diskWarnGB: 30, diskCriticalGB: 10 }, { diskWarnGB: 40, diskCriticalGB: 20 }).take.map((t) => t.key), ['diskWarnGB', 'diskCriticalGB']);
});

const accepts = (f: () => unknown) => {
  try {
    f();
    return true;
  } catch {
    return false;
  }
};

test("w7002: the bounds are the ones a person's change meets (add_machine's and set_config's)", () => {
  for (const [k, v] of [['maxSandboxes', 8], ['maxUnity', 0], ['librarySeedCopy', 'clone'], ['librarySeed', ''], ['librarySeed', '/Users/x/seed'], ['protectedPaths', ['D:\\x']], ['personPlay', { enabled: true, graceMinutes: 5, who: 'lothsahn' }], ['activityPause', { enabled: false, idleMinutes: 90 }], ['cleanup', { everyMinutes: 60, softFreeGB: 50 }], ['cleanup', { everyMinutes: 0, softFreeGB: 10, staleOutput: { tempHours: 48 } }], ['playOnly', '']] as const) {
    assert.equal(portalValueProblem(k, v), undefined, k);
  }
  for (const [k, v] of [['maxSandboxes', 0], ['maxSandboxes', 2.5], ['maxUnity', 9], ['maxSandboxAgents', 40], ['diskWarnGB', 0], ['diskWarnGB', 12.5], ['diskCriticalGB', 50_000], ['librarySeed', ' '], ['librarySeed', 'not/absolute'], ['slotRepos', 'some'], ['protectedPaths', 'D:\\x'], ['protectedPaths', ['relative']], ['personPlay', { enabled: 'yes', graceMinutes: 5 }], ['personPlay', { enabled: true, graceMinutes: 5, extra: 1 }], ['cleanup', { everyMinutes: 60, softFreeGB: 50, staleOutput: { junk: 1 } }], ['noPlayers', 'x'.repeat(301)], ['nope', 1]] as const) {
    assert.ok(portalValueProblem(k, v), `${k} ${JSON.stringify(v)}`);
  }
  // The same edges as the portal's own checks (S3): limitOptions and machineDir for the record, normalizeSetting for config.json.
  for (const [k, [min, max]] of Object.entries({ maxSandboxes: [1, 8], maxAgentsPerSandbox: [1, 8], maxUnity: [0, 8], diskWarnGB: [1, 10_000], diskCriticalGB: [1, 10_000], maxSandboxAgents: [1, 16] })) {
    for (const n of [min - 1, min, max, max + 1, min + 0.5]) assert.equal(portalValueProblem(k, n) === undefined, accepts(() => limitOptions({ [k]: n }, undefined)), `${k} ${n}`);
  }
  for (const p of ['D:/x/', '/srv/x', 'rel', 'C:']) assert.equal(portalValueProblem('librarySeed', p) === undefined, accepts(() => machineDir(p, 'p')), p);
  const setting = (key: string, value: unknown) => accepts(() => normalizeSetting(key as Parameters<typeof normalizeSetting>[0], value));
  for (const n of [0, 1, 240, 241]) assert.equal(portalValueProblem('personPlay', { enabled: true, graceMinutes: n }) === undefined, setting('machines.personPlay.graceMinutes', n), `grace ${n}`);
  for (const w of ['lothsahn', 'x'.repeat(41), 'a;b']) assert.equal(portalValueProblem('personPlay', { enabled: true, graceMinutes: 5, who: w }) === undefined, setting('machines.personPlay.who', w), `who ${w}`);
  for (const n of [0, 1, 1440, 1441]) assert.equal(portalValueProblem('activityPause', { enabled: true, idleMinutes: n }) === undefined, setting('machines.activityPause.idleMinutes', n), `idle ${n}`);
  for (const n of [0, 14, 15, 1440, 1441]) assert.equal(portalValueProblem('cleanup', { everyMinutes: n, softFreeGB: 20 }) === undefined, setting('machines.cleanup.everyMinutes', n), `every ${n}`);
  for (const n of [9, 10, 2000, 2001]) assert.equal(portalValueProblem('cleanup', { everyMinutes: 60, softFreeGB: n }) === undefined, setting('machines.cleanup.softFreeGB', n), `soft ${n}`);
});

test('w7002: in warn the line reports the drift only, as before; enforce says what the portal would take, or why not', () => {
  const ok = { path: 'p', state: 'ok' as const, daemon: [], unknown: [], portal: { ...PORTAL, maxUnity: 2 }, holds: {} };
  const warn = machineConfigLine({ ...ok, mode: 'warn' }, PORTAL, {}, [])!;
  assert.equal(warn, 'machine config (w6949, warn only): off its config: maxUnity: config 2, portal 3');
  assert.equal(machineConfigLine(ok, PORTAL, {}, []), warn, 'an older daemon (no mode) reads as warn');
  const enforce = machineConfigLine({ ...ok, mode: 'enforce', trusted: true }, PORTAL, {}, [])!;
  assert.equal(enforce, 'machine config (w7002, enforce): the portal would take from the file: maxUnity 3 -> 2');
  const held = machineConfigLine({ ...ok, mode: 'enforce', held: 'the worker fence is off here' }, PORTAL, {}, [])!;
  assert.match(held, /off its config: maxUnity: config 2, portal 3; the portal takes nothing from the file: the worker fence is off here$/);
  // N1: only trusted: true is trusted, whatever else a report says.
  assert.doesNotMatch(machineConfigLine({ ...ok, mode: 'enforce', held: '' }, PORTAL, {}, [])!, /would take/);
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
  assert.equal(sanitizeMachineConfigReport({ ...base, dropped: ['maxUnity'] })!.dropped, undefined, 'dropped is the portal\'s own, never the daemon\'s');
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
    assert.match((await machineConfigTrust({ daemon, id: 'm5', home: dir, file: mj, ownerCheck: async () => undefined, writersCheck: async () => undefined })).held ?? '', /for machine "beast", not m5/);
    const off = await machineConfigTrust({ daemon: { id: 'beast', machineConfig: 'enforce' }, id: 'beast', home: dir, file: mj });
    assert.match(off.held ?? '', /worker fence is off/);
    assert.deepEqual(await machineConfigTrust({ daemon: { id: 'beast' }, id: 'beast', home: dir, file: mj, writersCheck: async () => undefined }), { stamp: `${machineConfigStamp(mj)}|fence null|mode warn|writers warn` }, 'warn: nothing to check');
    // w7084 review: a warn check (the writers only) read under an enforce daemon.json with the same fence is not checked yet,
    // never trusted: the mode is in the stamp.
    const warned = await machineConfigTrust({ daemon: { id: 'beast', ...fenceOn }, id: 'beast', home: dir, file: mj, writersCheck: async () => undefined });
    const switched = readMachineConfigReport({ daemon, home: dir, file: mj, trust: warned });
    assert.equal(switched.trusted, undefined);
    assert.equal(switched.held, 'not checked yet');
    const r = readMachineConfigReport({ daemon, home: dir, file: mj, trust: other });
    assert.equal(r.held, other.held);
    // The trusted path, with the owner check answered (it is the w6949 updater's, tested there): trusted, for this stamp.
    const fine = await machineConfigTrust({ daemon, id: 'beast', home: dir, file: mj, ownerCheck: async () => undefined, writersCheck: async () => undefined });
    assert.deepEqual(fine, { stamp: `${machineConfigStamp(mj)}|fence ${JSON.stringify(Object.values(fenceOn)[0])}|mode enforce|writers warn` });
    const trusted = readMachineConfigReport({ daemon, home: dir, file: mj, trust: fine });
    assert.equal(trusted.trusted, true);
    assert.equal(trusted.held, undefined);
    // N7: the verdict holds for daemon.json's fence as checked; another fence is not checked yet.
    assert.equal(readMachineConfigReport({ daemon: { id: 'beast', machineConfig: 'enforce' }, home: dir, file: mj, trust: fine }).held, 'not checked yet');
    // Review 2: only the owner check's own "could not be read" retries, never the phrase inside another reason.
    const quoted = await machineConfigTrust({ daemon, id: 'beast', home: dir, file: mj, ownerCheck: async () => `the file is owned by x ("${OWNER_UNREAD}")` });
    assert.ok(quoted.held);
    assert.equal(quoted.retry, undefined);
    // S5: an owner check that could not run holds the file but asks to be run again; a real verdict is kept.
    const slow = await machineConfigTrust({ daemon, id: 'beast', home: dir, file: mj, ownerCheck: async () => Promise.reject(new Error('powershell timed out')) });
    assert.equal(slow.retry, true);
    assert.ok(slow.held?.includes(OWNER_UNREAD), slow.held ?? "no reason");
    const planted = await machineConfigTrust({ daemon, id: 'beast', home: dir, file: mj, ownerCheck: async () => 'the file is owned by S-1-5-21-x, not this account' });
    assert.ok(planted.held);
    assert.equal(planted.retry, undefined);
    fs.writeFileSync(mj, JSON.stringify(seedMachineConfig({ id: 'beast', daemon, portal: { ...PORTAL, maxUnity: 1 } })) + ' ');
    assert.equal(readMachineConfigReport({ daemon, home: dir, file: mj, trust: fine }).held, 'not checked yet', 'a changed file');
    assert.equal(readMachineConfigReport({ daemon: { id: 'beast' }, home: dir, file: mj }).held, undefined, 'warn holds nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7002: the portal keeps the report a daemon sends again once it checked the file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7002-portal-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { dataDir: dir, port: 0, limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 }, orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false }, worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {} } as unknown as Config;
  const store = new Store(dir);
  const machines = new MachineManager(cfg, store, new SessionManager(cfg, store));
  store.putMachine({ id: 'pc', name: 'pc', platform: 'win32', maxUnity: 3, info: { machineConfig: { path: 'p', state: 'ok', daemon: [], unknown: [], mode: 'enforce', held: 'not checked yet' } } } as unknown as Machine);
  const send = (msg: unknown) => (machines as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('pc', msg);
  send({ type: 'machine_config', machineConfig: { path: 'p', state: 'ok', daemon: [], unknown: [], portal: { maxUnity: 2 }, holds: {}, mode: 'enforce', trusted: true, extra: 'dropped' } });
  const r = store.machines.get('pc')!.info!.machineConfig!;
  assert.equal(r.trusted, true);
  assert.equal(r.held, undefined);
  assert.equal((r as unknown as Record<string, unknown>).extra, undefined, "kept within bounds, as the hello's");
  // Trusted and enforcing: the portal took the file's value (w7002 enforce), and says so.
  assert.equal(store.machines.get('pc')!.maxUnity, 2);
  assert.match(machineConfigLine(r, machines.configValuesOf(store.machines.get('pc')!), {}, [], machines.mcSyncs.get('pc'))!, /the portal took from the file: maxUnity 3 -> 2/);
  send({ type: 'machine_config', machineConfig: { state: 'bogus' } });
  assert.equal(store.machines.get('pc')!.info!.machineConfig!.trusted, true, 'a report it cannot read changes nothing');
});

test('w7002 review 2: the daemon backs off its re-checks and keeps a verdict', () => {
  assert.equal(machineConfigRecheckDelay(0, undefined), undefined, 'a verdict: no re-check');
  assert.equal(machineConfigRecheckDelay(3, undefined), undefined);
  assert.deepEqual([1, 2, 3].map((n) => machineConfigRecheckDelay(n, 'retry')), [60_000, 120_000, 240_000]);
  assert.deepEqual([1, 2, 3].map((n) => machineConfigRecheckDelay(n, 'changed')), [5_000, 10_000, 20_000]);
  assert.equal(machineConfigRecheckDelay(40, 'retry'), 30 * 60_000, 'at most 30 minutes');
  assert.equal(machineConfigRecheckDelay(400, 'changed'), 30 * 60_000);
});

test('w7002 enforce: the file wins where only it changed, a person\'s portal change wins and goes to the file', () => {
  // No agreement yet: the file is the system of record, so the portal takes its value.
  const first = portalConfigSync({ maxUnity: 2, maxAgentsPerSandbox: 2 }, PORTAL, undefined);
  assert.deepEqual(first.plan.take, [{ key: 'maxUnity', from: 3, to: 2 }]);
  assert.deepEqual(first.changed, []);
  // What the file leaves out goes into it, and the agreement holds what both now say.
  assert.deepEqual(Object.keys(first.write).sort(), ['diskWarnGB', 'maxSandboxes', 'noTimedRuns', 'personPlay']);
  assert.equal(first.base.maxUnity, 2);
  assert.equal(first.base.maxAgentsPerSandbox, 2);
  const agreed = { ...PORTAL, maxUnity: 2 };
  // The file changed since the agreement, the portal did not: the portal takes it.
  const fileMoved = portalConfigSync({ ...agreed, maxUnity: 1 }, agreed, agreed);
  assert.deepEqual(fileMoved.plan.take, [{ key: 'maxUnity', from: 2, to: 1 }]);
  assert.deepEqual(fileMoved.write, {});
  assert.equal(fileMoved.base.maxUnity, 1);
  // A person changed the portal (online or while the machine was off): the file gets the portal's, and the agreement waits
  // for the file to say it.
  const portalMoved = portalConfigSync(agreed, { ...agreed, maxUnity: 4 }, agreed);
  assert.deepEqual(portalMoved.plan.take, []);
  assert.deepEqual(portalMoved.changed, ['maxUnity']);
  assert.deepEqual(portalMoved.write, { maxUnity: 4 });
  assert.equal(portalMoved.base.maxUnity, 2);
  // Both changed: the person's change overwrites the file (lothsahn: "it should overwrite whatever the worker currently has").
  assert.deepEqual(portalConfigSync({ ...agreed, maxUnity: 1 }, { ...agreed, maxUnity: 4 }, agreed).write, { maxUnity: 4 });
  // A person cleared a value: it is taken out of the file.
  const { noTimedRuns: _, ...cleared } = agreed;
  assert.deepEqual(portalConfigSync(agreed, cleared, agreed).write, { noTimedRuns: null });
  // A root install's sandbox count is its installer's, so the file gets it even with no agreement.
  const pool = portalConfigSync({ ...agreed, maxSandboxes: 9 }, agreed, undefined, { installOwned: ['maxSandboxes'] });
  assert.deepEqual(pool.plan.take, []);
  assert.deepEqual(pool.write, { maxSandboxes: 6 });
  // Once the file says it, the two agree again and nothing is written.
  const done = portalConfigSync({ ...agreed, maxUnity: 4 }, { ...agreed, maxUnity: 4 }, agreed);
  assert.deepEqual([done.plan.take, done.write, done.base.maxUnity], [[], {}, 4]);
  // Review P2-3: cleanup's every-machine staleOutput never goes into one machine's file.
  const stale = { everyMinutes: 60, softFreeGB: 50 };
  assert.deepEqual(portalConfigSync({}, { cleanup: { ...stale, staleOutput: { mode: 'warn' } } }, undefined).write, { cleanup: stale });
  // P2-4: a portal value the file cannot hold (a local machine's clean-up of none) is neither taken nor written: drift only.
  for (const b of [{ cleanup: stale }, undefined]) {
    const local = portalConfigSync({ cleanup: stale }, { cleanup: { everyMinutes: 0, softFreeGB: 0 } }, b);
    assert.deepEqual([local.changed, local.write, local.plan.take, local.plan.toFile, local.plan.reported.map((r) => r.key)], [[], {}, [], [], ['cleanup']]);
  }
  assert.deepEqual(portalConfigSync({}, { cleanup: { everyMinutes: 0, softFreeGB: 0 } }, undefined).plan.toFile, []);
  // P2-2: nothing the daemon would drop for its length is sent, and it is said as drift, not as going into the file.
  const paths = Array.from({ length: 18 }, (_, i) => `C:/some/quite/long/folder/name/that/goes/on/and/on/number/${i}/x`);
  assert.equal(portalValueProblem('protectedPaths', paths), undefined, 'within bounds');
  assert.ok(JSON.stringify(paths).length > 1000);
  const long = portalConfigSync({}, { protectedPaths: paths }, undefined);
  assert.deepEqual([long.write, long.plan.toFile, long.plan.reported.map((r) => r.key)], [{}, [], ['protectedPaths']]);
  // P2-7: an out-of-bounds file value is refused, the portal's becomes the agreement, and a person's later change overwrites it.
  const refused = portalConfigSync({ maxSandboxes: 999 }, { maxSandboxes: 6 }, undefined);
  assert.deepEqual([refused.plan.refused.map((r) => r.key), refused.write, refused.base.maxSandboxes], [['maxSandboxes'], {}, 6]);
  assert.deepEqual(portalConfigSync({ maxSandboxes: 999 }, { maxSandboxes: 5 }, refused.base).write, { maxSandboxes: 5 });
});

test('w7002 enforce: the daemon writes only known portal keys within bounds', () => {
  assert.deepEqual(sanitizePortalWrite({ maxUnity: 2, noSsh: true, maxSandboxes: 999, bogus: 1, librarySeed: null }), { maxUnity: 2, librarySeed: null });
  assert.equal(sanitizePortalWrite({ maxUnity: 2, token: 'x' }), undefined, 'a secret-looking key drops it all');
  assert.equal(sanitizePortalWrite('x'), undefined);
  assert.deepEqual(portalSectionAfter({ maxUnity: 3, noPlayers: 'x' }, { maxUnity: 2, noPlayers: null }), { maxUnity: 2 });
});

test('w7002 enforce: the daemon writes the portal section only into the file it trusts, and keeps the rest', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7002-write-'));
  try {
    const mj = path.join(dir, 'machine.json');
    const dj = path.join(dir, 'daemon.json');
    const fenceOn = process.platform === 'win32' ? { workerIntegrity: 'low' } : process.platform === 'darwin' ? { workerFence: 'seatbelt' } : { writeLock: true };
    const daemon = { id: 'beast', machineConfig: 'enforce', ...fenceOn };
    fs.writeFileSync(dj, JSON.stringify(daemon));
    const seeded = seedMachineConfig({ id: 'beast', daemon, portal: { maxUnity: 3, noPlayers: 'x' } });
    fs.writeFileSync(mj, JSON.stringify(seeded));
    const o = { configFile: dj, home: dir, file: mj };
    assert.equal(writeMachineConfigPortal({ ...o, values: { maxUnity: 2 } }), 'the file is not checked yet');
    const held = await machineConfigTrust({ daemon, id: 'beast', home: dir, file: mj, ownerCheck: async () => 'the file is owned by S-1-5-21-x, not this account' });
    assert.match(writeMachineConfigPortal({ ...o, trust: held, values: { maxUnity: 2 } }) ?? '', /owned by S-1-5-21-x/);
    const fine = await machineConfigTrust({ daemon, id: 'beast', home: dir, file: mj, ownerCheck: async () => undefined, writersCheck: async () => undefined });
    // A file changed since its check is not written: another account may have written it.
    fs.appendFileSync(mj, ' ');
    assert.match(writeMachineConfigPortal({ ...o, trust: fine, values: { maxUnity: 2 } }) ?? '', /changed since its check/);
    const again = await machineConfigTrust({ daemon, id: 'beast', home: dir, file: mj, ownerCheck: async () => undefined, writersCheck: async () => undefined });
    assert.equal(writeMachineConfigPortal({ ...o, trust: again, values: { maxUnity: 2, noPlayers: null } }), undefined);
    const after = JSON.parse(fs.readFileSync(mj, 'utf8'));
    assert.deepEqual(after.portal, { maxUnity: 2 });
    assert.deepEqual(after.daemon, seeded.daemon, 'the daemon section is left as it was');
    assert.equal(after.id, 'beast');
    // Warn: never written.
    fs.writeFileSync(dj, JSON.stringify({ ...daemon, machineConfig: 'warn' }));
    assert.match(writeMachineConfigPortal({ ...o, trust: again, values: { maxUnity: 1 } }) ?? '', /not enforce/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7002 enforce: an enforcing machine gets its portal values from its file, and a person\'s change goes back to it', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7002-sync-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfg = { dataDir: dir, port: 0, limits: { maxSessions: 30, maxUnity: 2, maxSandboxes: 4, minFreeGB: 0, minFreeRamGB: 0 }, orchestrator: { model: 'opus', effort: 'low', notifyOnWorkerEvents: false }, worker: { permissionMode: 'bypassPermissions', effort: 'low' }, unity: {} } as unknown as Config;
  const store = new Store(dir);
  const machines = new MachineManager(cfg, store, new SessionManager(cfg, store));
  const sent: unknown[] = [];
  (machines as unknown as { links: Map<string, unknown> }).links.set('pc', { ws: { send: (s: string) => sent.push(JSON.parse(s)) } });
  const appConfig: unknown[] = [];
  // `who` is filled in by the config's defaults whatever the file says (re-review 2): a take that cannot remove it.
  const app: Record<string, Record<string, unknown>> = { personPlay: { enabled: false, graceMinutes: 10, who: 'Ben' }, activityPause: { enabled: false, idleMinutes: 15 }, cleanup: { everyMinutes: 60, softFreeGB: 50, staleOutput: { mode: 'warn' } } };
  machines.setMachineAppConfig = (id, key, value) => {
    appConfig.push([id, key, value]);
    app[key] = { ...app[key], ...value };
  };
  machines.personPlayFor = () => app.personPlay as { enabled: boolean; graceMinutes: number; who?: string };
  machines.activityFor = () => app.activityPause as { enabled: boolean; idleMinutes: number };
  machines.cleanupFor = () => app.cleanup as { everyMinutes: number; softFreeGB: number };
  const file = { maxSandboxes: 4, maxAgentsPerSandbox: 2, noTimedRuns: '', personPlay: { enabled: true, graceMinutes: 5 }, activityPause: { enabled: true, idleMinutes: 20 }, cleanup: { everyMinutes: 120, softFreeGB: 50 } };
  store.putMachine({ id: 'pc', name: 'pc', platform: 'win32', root: 'V:/ffw', sessionIds: [], sandboxes: [], maxSandboxes: 4, maxUnity: 3, maxAgentsPerSandbox: 2, noTimedRuns: 'Ben uses it', info: { machineConfig: { path: 'p', state: 'ok', daemon: [], unknown: [], mode: 'enforce', held: 'not checked yet' } } } as unknown as Machine);
  const send = (msg: unknown) => (machines as unknown as { onMessage(id: string, msg: unknown): void }).onMessage('pc', msg);
  const report = (portal: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ type: 'machine_config', machineConfig: { path: 'p', state: 'ok', daemon: [], unknown: [], portal, holds: {}, mode: 'enforce', ...extra } });
  // Not trusted yet: nothing is taken or written.
  send(report({ maxUnity: 2 }, { held: 'not checked yet' }));
  assert.equal(store.machines.get('pc')!.maxUnity, 3);
  assert.deepEqual(sent, []);
  // Trusted: the portal takes the file's values within its bounds, and the file gets what it leaves out.
  send(report({ ...file, maxUnity: 2 }, { trusted: true }));
  const m = store.machines.get('pc')!;
  assert.equal(m.maxUnity, 2, 'taken from the file');
  assert.equal(m.noTimedRuns, '', 'a blank reason clears it');
  assert.deepEqual(appConfig, [['pc', 'personPlay', { enabled: true, graceMinutes: 5 }], ['pc', 'activityPause', { enabled: true, idleMinutes: 20 }], ['pc', 'cleanup', { everyMinutes: 120, softFreeGB: 50 }]]);
  // The daemon runs by them, so it gets them now, not at its next connect (w7002 review P1-2).
  assert.deepEqual(sent.filter((x) => ['activity_config', 'cleanup_config'].includes((x as { type: string }).type)), [
    { type: 'activity_config', config: { enabled: true, idleMinutes: 20 } },
    { type: 'cleanup_config', config: { everyMinutes: 120, softFreeGB: 50, staleOutput: { mode: 'warn' } } },
  ]);
  assert.equal(machineConfigLine(m.info!.machineConfig, machines.configValuesOf(m), {}, [], machines.mcSyncs.get('pc'))?.includes('the portal took from the file: maxUnity 3 -> 2'), true);
  type Write = { type: string; values: Record<string, unknown>; seq: number };
  const all = () => sent.filter((x) => (x as { type: string }).type === 'machine_config_portal') as Write[];
  const writes = () => all().map(({ type, values }) => ({ type, values }));
  const seq = () => all().at(-1)!.seq;
  const done = (portal: Record<string, unknown>, extra: Record<string, unknown> = {}) => send(report(portal, { trusted: true, portalSeq: seq(), ...extra }));
  // personPlay's `who` comes from the config's defaults, so the portal cannot hold the file's value as it is: the file's stays
  // the agreement and a second pass at once writes the portal's into the file (w7002 review 3, 4), not a take every report.
  const pp = { enabled: true, graceMinutes: 5, who: 'Ben' };
  const who = { ...file, personPlay: pp };
  assert.deepEqual(writes(), [{ type: 'machine_config_portal', values: { personPlay: pp } }]);
  assert.equal(typeof seq(), 'number');
  // A person changes maxUnity on the portal: the daemon is told to write it into the file, with personPlay not yet done.
  machines.deployMachine({ id: 'pc', maxUnity: 1 });
  assert.equal(store.machines.get('pc')!.maxUnity, 1, "the person's value stays");
  assert.deepEqual(writes().at(-1), { type: 'machine_config_portal', values: { personPlay: pp, maxUnity: 1 } });
  const n = writes().length;
  // The file's report still says 2 until the daemon wrote it: the portal keeps the person's 1 and does not resend at once.
  send(report({ ...file, maxUnity: 2 }, { trusted: true }));
  assert.equal(store.machines.get('pc')!.maxUnity, 1);
  assert.equal(writes().length, n);
  assert.equal(appConfig.filter((x) => (x as string[])[1] === 'personPlay').length, 1, 'personPlay taken once only');
  // Written: they agree, and a later change in the file alone is taken again.
  done({ ...who, maxUnity: 1 });
  assert.equal(store.machines.get('pc')!.machineConfigBase?.maxUnity, 1);
  for (let i = 0; i < 3; i++) done({ ...who, maxUnity: 1 });
  assert.equal(appConfig.length, 3, 'nothing taken again once they agree');
  assert.equal(writes().length, n, 'nothing written again once they agree');
  done({ ...who, maxUnity: 2 });
  assert.equal(store.machines.get('pc')!.maxUnity, 2);
  // A person changes it and back before the daemon's report shows the first write: that report is the portal's own write
  // coming back, so the person's last value goes to the file instead of being undone (w7002 review 3, P1).
  machines.deployMachine({ id: 'pc', maxUnity: 1 });
  machines.deployMachine({ id: 'pc', maxUnity: 2 });
  done({ ...who, maxUnity: 1 });
  assert.equal(store.machines.get('pc')!.maxUnity, 2, "the person's last value stays");
  assert.deepEqual(writes().at(-1), { type: 'machine_config_portal', values: { maxUnity: 2 } });
  done({ ...who, maxUnity: 2 });
  assert.equal(store.machines.get('pc')!.machineConfigBase?.maxUnity, 2);
  // Two writes in flight (the second kept by the daemon for after its check), then a change back: the report of the first
  // (its portalSeq below the last write's) and then of the second are both the portal's own (w7002 review 4, P1).
  machines.deployMachine({ id: 'pc', maxUnity: 3 });
  const first = seq();
  machines.deployMachine({ id: 'pc', maxUnity: 4 });
  const second = seq();
  machines.deployMachine({ id: 'pc', maxUnity: 2 });
  send(report({ ...who, maxUnity: 3 }, { trusted: true, portalSeq: first }));
  assert.equal(store.machines.get('pc')!.maxUnity, 2);
  assert.deepEqual(writes().at(-1), { type: 'machine_config_portal', values: { maxUnity: 2 } });
  send(report({ ...who, maxUnity: 4 }, { trusted: true, portalSeq: second }));
  assert.equal(store.machines.get('pc')!.maxUnity, 2, "the person's last value stays");
  done({ ...who, maxUnity: 2 });
  assert.equal(store.machines.get('pc')!.machineConfigBase?.maxUnity, 2);
  // A write the daemon is done with but did not make, then a change back and a hand edit: the edit is the file's, taken
  // (w7002 review 4, P2).
  machines.deployMachine({ id: 'pc', maxUnity: 3 });
  done({ ...who, maxUnity: 2 }, { writeError: 'EPERM' });
  machines.deployMachine({ id: 'pc', maxUnity: 2 });
  done({ ...who, maxUnity: 3 });
  assert.equal(store.machines.get('pc')!.maxUnity, 3, 'the hand edit is taken');
  // An earlier write lands and the last fails: the file shows one of the portal's own, so the person's last value stands and
  // goes to the file again (w7002 review 5).
  machines.deployMachine({ id: 'pc', maxUnity: 1 });
  machines.deployMachine({ id: 'pc', maxUnity: 4 });
  machines.deployMachine({ id: 'pc', maxUnity: 3 });
  done({ ...who, maxUnity: 1 }, { writeError: 'EPERM' });
  assert.equal(store.machines.get('pc')!.maxUnity, 3, "the person's last value stays");
  assert.deepEqual(writes().at(-1), { type: 'machine_config_portal', values: { maxUnity: 3 } });
  done({ ...who, maxUnity: 3 });
  assert.equal(store.machines.get('pc')!.machineConfigBase?.maxUnity, 3);
  // The first of two writes shows while the second is on its way, and the person changes back to the first: the second's
  // report is still the portal's own, so the person's last value goes to the file (w7002 review 5, delta).
  machines.deployMachine({ id: 'pc', maxUnity: 1 });
  const one = seq();
  machines.deployMachine({ id: 'pc', maxUnity: 4 });
  send(report({ ...who, maxUnity: 1 }, { trusted: true, portalSeq: one }));
  machines.deployMachine({ id: 'pc', maxUnity: 1 });
  send(report({ ...who, maxUnity: 4 }, { trusted: true, portalSeq: one }));
  assert.equal(store.machines.get('pc')!.maxUnity, 1, "the person's last value stays");
  assert.deepEqual(writes().at(-1), { type: 'machine_config_portal', values: { maxUnity: 1 } });
  done({ ...who, maxUnity: 1 });
  assert.equal(store.machines.get('pc')!.machineConfigBase?.maxUnity, 1);
  machines.deployMachine({ id: 'pc', maxUnity: 3 });
  done({ ...who, maxUnity: 3 });
  // A value sent, another, and the first again ([3, 4, 3]): the first write's report leaves the 4 and the second 3 waiting, so
  // the 4 landing is the portal's own, and the person's 3 stands even if its last write fails (w7002 review 5, delta 2).
  machines.deployMachine({ id: 'pc', maxUnity: 1 });
  const s1 = seq();
  machines.deployMachine({ id: 'pc', maxUnity: 4 });
  const s2 = seq();
  machines.deployMachine({ id: 'pc', maxUnity: 1 });
  send(report({ ...who, maxUnity: 1 }, { trusted: true, portalSeq: s1 }));
  send(report({ ...who, maxUnity: 4 }, { trusted: true, portalSeq: s2 }));
  assert.equal(store.machines.get('pc')!.maxUnity, 1, "the person's last value stays");
  done({ ...who, maxUnity: 4 }, { writeError: 'EPERM' });
  assert.equal(store.machines.get('pc')!.maxUnity, 1, 'and stays when its last write fails');
  assert.deepEqual(writes().at(-1), { type: 'machine_config_portal', values: { maxUnity: 1 } });
  done({ ...who, maxUnity: 1 });
  machines.deployMachine({ id: 'pc', maxUnity: 3 });
  done({ ...who, maxUnity: 3 });
  // An older daemon (no portalSeq) whose file never shows the write: after 15 minutes from the last new value, resends
  // included, the write counts as done and a hand edit is the file's again.
  machines.deployMachine({ id: 'pc', maxUnity: 1 });
  machines.deployMachine({ id: 'pc', maxUnity: 3 });
  const mcSent = (machines as unknown as { mcSent: Map<string, { at: number }> }).mcSent;
  send(report({ ...who, maxUnity: 2 }, { trusted: true }));
  assert.equal(store.machines.get('pc')!.maxUnity, 3, "still the portal's while its write is not done");
  mcSent.get('pc')!.at -= 16 * 60_000;
  send(report({ ...who, maxUnity: 2 }, { trusted: true }));
  assert.equal(store.machines.get('pc')!.maxUnity, 2, 'the hand edit is taken once the write counts as done');
  assert.equal(mcSent.has('pc'), false);
  // A warn machine is only reported, as before.
  send(report({ maxSandboxes: 4, maxUnity: 1 }, { mode: 'warn' }));
  assert.equal(store.machines.get('pc')!.maxUnity, 2);
});
