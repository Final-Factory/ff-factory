import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { FEATURE_KEYS, NON_FEATURE_KEYS } from '../shared/machineBaseline.ts';
import {
  CONFIG_DAEMON_KEYS,
  DERIVED_DAEMON_KEYS,
  PORTAL_CONFIG_KEYS,
  SECRET_DAEMON_KEYS,
  SWITCH_DAEMON_KEYS,
  SYSTEM_SETTINGS_HOLDS,
  daemonConfigDrift,
  driftOutsideConfig,
  machineConfigLine,
  machineConfigPath,
  machineConfigReport,
  machineConfigUpdateLine,
  machineHoldsOf,
  parseMachineConfig,
  portalConfigDrift,
  sanitizeMachineConfigReport,
  seedMachineConfig,
  unknownDaemonKeys,
} from '../shared/machineConfig.ts';
import { readMachineConfigReport } from './machineConfig.ts';
import { daemonJson, layoutOf } from '../scripts/worker/worker.ts';

test('w6949: the config lives at each OS\'s place for a program\'s config, outside the ffw root', () => {
  assert.equal(machineConfigPath('win32', { ProgramData: 'C:\\ProgramData' }, 'C:\\Users\\x'), 'C:\\ProgramData\\FinalFactory\\machine.json');
  assert.equal(machineConfigPath('win32', {}, 'C:\\Users\\x'), 'C:\\ProgramData\\FinalFactory\\machine.json');
  assert.equal(machineConfigPath('darwin', {}, '/Users/x'), '/Users/x/Library/Application Support/FinalFactory/machine.json');
  assert.equal(machineConfigPath('linux', {}, '/home/x'), '/home/x/.config/finalfactory/machine.json');
  assert.equal(machineConfigPath('linux', { XDG_CONFIG_HOME: '/cfg' }, '/home/x'), '/cfg/finalfactory/machine.json');
  // The XDG spec: a relative XDG_CONFIG_HOME is invalid and ignored.
  assert.equal(machineConfigPath('linux', { XDG_CONFIG_HOME: 'rel' }, '/home/x'), '/home/x/.config/finalfactory/machine.json');
});

test('w6949: every DaemonConfig key is in exactly one of the config, derived, secret and switch lists', () => {
  const src = fs.readFileSync(new URL('./daemon.ts', import.meta.url), 'utf8');
  const start = src.indexOf('interface DaemonConfig {');
  const body = src.slice(start, src.indexOf('\n}', start));
  const keys = [...body.matchAll(/^ {2}(?:readonly )?([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
  assert.ok(keys.length > 40, `read ${keys.length} keys`);
  const lists = [...CONFIG_DAEMON_KEYS, ...DERIVED_DAEMON_KEYS, ...SECRET_DAEMON_KEYS, ...SWITCH_DAEMON_KEYS];
  for (const k of keys) assert.equal(lists.filter((x) => x === k).length, 1, `DaemonConfig.${k}: add it to the config, derived, secret or switch keys`);
  for (const k of lists) assert.ok(keys.includes(k), `${k} is no DaemonConfig key`);  // The three lists partition the baseline's two exactly (w6950 review F4: no key is "derived" by default).
  assert.deepEqual([...lists].sort(), [...FEATURE_KEYS, ...NON_FEATURE_KEYS].sort());
});

test('w6950 review F5: the key pattern reads a key with a digit or an underscore', () => {
  const keys = [...'  ipv6Only?: boolean;\n  a_b: x;\n'.matchAll(/^ {2}(?:readonly )?([A-Za-z_$][\w$]*)\??:/gm)].map((m) => m[1]);
  assert.deepEqual(keys, ['ipv6Only', 'a_b']);
});

test('w6950 review F1: a file that is not JSON is reported by line and column where Node names one, never by its text', () => {
  const text = '{\n  "version": 1, "id": "m5",\n  "daemon": { "voice": { "apiKey": sk-LEAKME } }\n}';
  const p = parseMachineConfig(text) as { error: string };
  // Node names no position for an unexpected token, and its message quotes the text: only 'a parse error' is said.
  assert.equal(p.error, 'not JSON (a parse error)');
  assert.equal((parseMachineConfig('{\n "a": 1,\n}') as { error: string }).error, 'not JSON (at line 3 column 1)');
  const r = machineConfigReport('/x/machine.json', text, {});
  for (const s of [JSON.stringify(r), machineConfigUpdateLine(r), machineConfigLine(sanitizeMachineConfigReport(r), {}, {}, []) ?? '']) assert.ok(!s.includes('LEAKME'), s);
  assert.equal((parseMachineConfig('{"version":') as { error: string }).error, 'not JSON (it ends early)');
  // F2: the version is said by its type, never echoed.
  assert.equal((parseMachineConfig('{"version":"sk-LEAKME","id":"a"}') as { error: string }).error, 'version of type string, not 1');
});

test('w6950 review F3: a daemon.json value with a secret-looking key is compared, never printed', () => {
  const c = seedMachineConfig({ id: 'm5', daemon: {}, portal: {} });
  const off = daemonConfigDrift(c, { env: { GH_TOKEN: 'ghp_LEAKME' } });
  assert.deepEqual(off, ['env: config unset, daemon.json a value with a secret-looking key, not shown']);
});

const DAEMON = { id: 'beast', token: 'never', root: 'F:\\ffw', storeLock: 'on', workerFence: true, sandboxes: { root: 'F:\\ffw\\sandboxes', maxSandboxes: 6, maxAgentsPerSandbox: 6, maxUnity: 3, diskWarnGB: 100, diskCriticalGB: 50 } };
const PORTAL = { maxSandboxes: 6, maxAgentsPerSandbox: 6, maxUnity: 3, noTimedRuns: undefined, personPlay: { enabled: false, graceMinutes: 10 } };

test('w6949: a config seeded from today\'s values shows no difference, and holds no secret or derived key', () => {
  const c = seedMachineConfig({ id: 'beast', daemon: DAEMON, portal: PORTAL, holds: machineHoldsOf('beast') });
  assert.deepEqual(daemonConfigDrift(c, DAEMON, { root: 'F:\\ffw' }), []);
  assert.deepEqual(portalConfigDrift(c, PORTAL, machineHoldsOf('beast')), []);
  assert.deepEqual(Object.keys(c.daemon).sort(), ['storeLock', 'workerFence']);
  assert.ok(!('noTimedRuns' in c.portal), 'undefined values are left out');
  assert.equal(c.holds.systemSettings, SYSTEM_SETTINGS_HOLDS.beast);
  const text = JSON.stringify(c);
  assert.ok(!text.includes('never'), 'the token is never copied');
  assert.ok('config' in parseMachineConfig(text));
});

test('w6949: a key off the config is named with both values; sizing in daemon.json is compared with the portal section', () => {
  const c = seedMachineConfig({ id: 'beast', daemon: DAEMON, portal: PORTAL });
  const off = daemonConfigDrift(c, { ...DAEMON, storeLock: 'off', freezeWatch: false, sandboxes: { ...DAEMON.sandboxes, maxUnity: 2 } });
  assert.deepEqual(off, ['storeLock: config "on", daemon.json "off"', 'freezeWatch: config unset, daemon.json false', 'sandboxes.maxUnity: config 3, daemon.json 2']);
  assert.deepEqual(daemonConfigDrift(c, { ...DAEMON, id: 'm5' }).slice(0, 1), ['id: config "beast", daemon.json "m5"']);
  assert.deepEqual(portalConfigDrift(c, { ...PORTAL, maxUnity: 2 }, {}), ['maxUnity: config 3, portal 2']);
  assert.deepEqual(portalConfigDrift(c, PORTAL, machineHoldsOf('beast')), ['holds.systemSettings: config unset, portal set']);
});

test('w6949: a secret-looking key anywhere refuses the file and only its name is said', () => {
  const p = parseMachineConfig(JSON.stringify({ version: 1, id: 'm5', daemon: { voice: { apiKey: 'sk-SECRET' } } }));
  assert.ok('error' in p && p.refused);
  assert.match((p as { error: string }).error, /daemon\.voice\.apiKey/);
  assert.ok(!(p as { error: string }).error.includes('sk-SECRET'));
  const r = machineConfigReport('/x/machine.json', JSON.stringify({ version: 1, id: 'm5', portal: { password: 'hunter2' } }), {});
  assert.equal(r.state, 'refused');
  assert.ok(!JSON.stringify(r).includes('hunter2'));
});

test('w6949: parseMachineConfig refuses what is not a config', () => {
  const err = (t: string) => (parseMachineConfig(t) as { error?: string }).error;
  assert.match(err('{')!, /not JSON/);
  assert.match(err('[]')!, /not a JSON object/);
  assert.match(err('{"version":2,"id":"a"}')!, /version 2/);
  assert.match(err('{"version":1}')!, /no id/);
  assert.match(err('{"version":1,"id":"a","extra":1}')!, /unknown key extra/);
  assert.match(err('{"version":1,"id":"a","daemon":{"root":"x"}}')!, /daemon\.root is not a key/);
  assert.match(err('{"version":1,"id":"a","holds":{"systemSettings":true}}')!, /not a reason/);
  assert.ok('config' in parseMachineConfig('\uFEFF{"version":1,"id":"a"}'), 'a BOM is read past (PowerShell 5 writes one)');
});

test('w6949: daemon.json keys no list knows are a difference outside the config', () => {
  assert.deepEqual(unknownDaemonKeys({ ...DAEMON, oldThing: 1, aOther: 2 }), ['aOther', 'oldThing']);
  // What the installer writes is all known keys.
  const j = daemonJson({ maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2 } as never, layoutOf(path.join(os.tmpdir(), 'w6949-none')), 'beast', undefined);
  assert.deepEqual(unknownDaemonKeys(j), []);
});

test('w7038: the enforce switch is a known daemon.json key, not a difference outside the config', () => {
  // LothDesktop with enforce on said "daemon.json keys no config or install writes: machineConfig" on every update.
  assert.deepEqual(unknownDaemonKeys({ ...DAEMON, machineConfig: 'enforce' }), []);
  assert.deepEqual(unknownDaemonKeys({ ...DAEMON, machineConfig: 'warn', oldThing: 1 }), ['oldThing']);
});

test('w6949: drift between machines of an OS that the config does not hold is named', () => {
  const drifts = [
    { key: 'flag.storeLock', values: [{ value: '"on"', machines: ['beast'] }, { value: 'unset', machines: ['lothdesktop'] }] },
    { key: 'tool.python', values: [{ value: '3.10', machines: ['beast'] }, { value: '3.12', machines: ['lothdesktop'] }] },
    { key: 'install.firewall', values: [{ value: 'x', machines: ['lothdesktop'] }, { value: 'y', machines: ['m9'] }] },
  ];
  assert.deepEqual(driftOutsideConfig('beast', drifts), ['tool.python']);
  assert.deepEqual(driftOutsideConfig('m5', drifts), []);
  // w7038: the enforce switch differs per machine on purpose (machine_update sets it, never the file).
  const sw = [{ key: 'flag.machineConfig', values: [{ value: 'enforce', machines: ['lothdesktop'] }, { value: 'unset', machines: ['beast'] }] }] as never;
  assert.deepEqual(driftOutsideConfig('lothdesktop', sw), []);
});

test('w6949: the report is kept within bounds and drops a portal section with a secret', () => {
  assert.equal(sanitizeMachineConfigReport({ path: 'x', state: 'odd' }), undefined);
  const r = sanitizeMachineConfigReport({ path: 'x', state: 'ok', daemon: Array(50).fill('a'.repeat(500)), unknown: [], portal: { maxUnity: 3, nope: 1 }, holds: { systemSettings: 'h', other: 'o' } })!;
  assert.equal(r.daemon.length, 20);
  assert.equal(r.daemon[0].length, 200);
  assert.deepEqual(r.portal, { maxUnity: 3 });
  assert.deepEqual(r.holds, { systemSettings: 'h' });
  assert.equal(sanitizeMachineConfigReport({ path: 'x', state: 'ok', daemon: [], unknown: [], portal: { cookie: 'c' } })!.portal, undefined);
});

test('w6949: list_machines\' line and the update\'s line say what is off and that nothing was changed', () => {
  assert.equal(machineConfigLine(undefined, {}, {}, []), undefined);
  assert.equal(machineConfigLine({ path: 'p', state: 'missing', daemon: [], unknown: [] }, {}, {}, []), 'machine config (w6949, warn only): no config file yet at p');
  const ok = { path: 'p', state: 'ok' as const, daemon: ['storeLock: config "on", daemon.json "off"'], unknown: ['oldThing'], portal: { maxUnity: 3 }, holds: {} };
  const line = machineConfigLine(ok, { maxUnity: 2 }, {}, ['tool.python'])!;
  assert.match(line, /off its config: storeLock: config "on", daemon\.json "off"; maxUnity: config 3, portal 2/);
  assert.match(line, /daemon\.json keys no config or install writes: oldThing/);
  assert.match(line, /outside the config: tool\.python/);
  assert.equal(machineConfigLine({ ...ok, daemon: [], unknown: [] }, { maxUnity: 3 }, {}, []), undefined, 'nothing off: no line');
  assert.match(machineConfigUpdateLine({ path: 'p', state: 'missing', daemon: [], unknown: [] }), /none yet at p.*Nothing was changed\.$/);
  assert.match(machineConfigUpdateLine(ok), /^WARNING: .*daemon\.json is off it: storeLock.*Nothing was changed\.$/);
  assert.equal(machineConfigUpdateLine({ ...ok, daemon: [], unknown: [] }), 'Machine config (w6949): daemon.json matches p.');
});

test('w6949: the daemon reads the file beside daemon.json as written, and never throws on a bad one', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w6949-'));
  try {
    const dj = path.join(dir, 'daemon.json');
    const mj = path.join(dir, 'machine.json');
    fs.writeFileSync(dj, '\uFEFF' + JSON.stringify(DAEMON));
    assert.equal(readMachineConfigReport({ configFile: dj, home: dir, file: mj }).state, 'missing');
    fs.writeFileSync(mj, JSON.stringify(seedMachineConfig({ id: 'beast', daemon: DAEMON, portal: PORTAL })));
    const r = readMachineConfigReport({ configFile: dj, home: dir, file: mj, root: 'F:\\ffw' });
    assert.equal(r.state, 'ok');
    assert.deepEqual(r.daemon, []);
    fs.writeFileSync(mj, 'not json');
    assert.equal(readMachineConfigReport({ configFile: dj, home: dir, file: mj }).state, 'unreadable');
    assert.equal(readMachineConfigReport({ configFile: dj, home: dir, file: dir }).state, 'unreadable', 'a folder in its place');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w6949: PORTAL_CONFIG_KEYS names each value the portal keeps per machine once', () => {
  assert.equal(new Set(PORTAL_CONFIG_KEYS).size, PORTAL_CONFIG_KEYS.length);
});
