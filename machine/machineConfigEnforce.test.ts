// w6949's enforce stage (docs/machine-config.md, "Stage 2"): every update takes the machine config file's chosen keys over
// daemon.json, only with the worker fence on and a trusted owner; anything else is held and daemon.json stays as it was.
// The recovery: the daemon.json it replaced is kept and the link job's put-back restores it, with nobody at the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CONFIG_DAEMON_KEYS, FENCE_DAEMON_KEYS, SWITCH_DAEMON_KEYS, convergeDaemonConfig, machineConfigAfter, machineConfigFolder, machineConfigMode, portalConfigSync, seedMachineConfig, workerFenceOf, type MachineConfig } from '../shared/machineConfig.ts';
import { DAEMON_JSON_BEFORE, dropDaemonJsonBefore, keepDaemonJsonBefore, machineConfigOwnerProblem, readMachineConfigFile, restoreDaemonJsonBefore, windowsOwnerProblem, writeMachineConfigFile } from './machineConfig.ts';
import { applyWorkerFence, daemonJson, installMachineConfig, isTestInstall, manifestFor, planUpdate, installMachineConfigPutBack, layoutOf, machineConfigBefore, machineConfigBeforeLines, machineConfigFlag, machineConfigKeepsBefore, machineConfigTurnsOn, machineConfigWrite, type InstallOptions, type Manifest } from '../scripts/worker/worker.ts';
import { runJob, updateFlagsOf, type JobDeps } from '../scripts/worker/linkJob.ts';
import { workerUpdateFlags } from '../server/opsWorker.ts';
import type { UpdateJob } from './selfUpdate.ts';

const tmp = (name: string) => fs.mkdtempSync(path.join(os.tmpdir(), `w6949-${name}-`));
const config = (daemon: Record<string, unknown>, id = 'm5'): MachineConfig => ({ version: 1, id, daemon: { writeLock: true, ...daemon }, portal: {}, holds: {} });
const read = (c: MachineConfig | string) => ({ state: 'read' as const, text: typeof c === 'string' ? c : JSON.stringify(c) });
// linux's fence: writeLock true (shared/machineConfig.ts workerFenceOf).
const fenced = { id: 'm5', portalUrl: 'https://p', writeLock: true, machineConfig: 'enforce' };

test('w6949: the switch is warn unless it says enforce, and is never one of the file\'s keys', () => {
  assert.equal(machineConfigMode(undefined), 'warn');
  assert.equal(machineConfigMode('on'), 'warn');
  assert.equal(machineConfigMode('enforce'), 'enforce');
  assert.ok(SWITCH_DAEMON_KEYS.includes('machineConfig'));
  assert.ok(!CONFIG_DAEMON_KEYS.includes('machineConfig'), 'the file never turns its own enforcement on or off');
  assert.deepEqual(workerFenceOf('win32'), { key: 'workerIntegrity', want: 'low' });
  assert.deepEqual(workerFenceOf('darwin'), { key: 'workerFence', want: 'seatbelt' });
  assert.deepEqual(workerFenceOf('linux'), { key: 'writeLock', want: true });
});

test('w6949: warn changes nothing; enforce with the fence off, an unreadable file, a bad owner, a refused file or another id is held', () => {
  const file = config({ sandboxIdleStopMinutes: 9 });
  const same = (r: ReturnType<typeof convergeDaemonConfig>, d: Record<string, unknown>) => {
    assert.equal(r.daemon, d, 'daemon.json as it was, the very object');
    assert.deepEqual(r.changed, []);
    assert.equal(r.base, undefined, 'nothing is written back');
  };
  const warn = { ...fenced, machineConfig: undefined };
  const w = convergeDaemonConfig({ daemon: warn, id: 'm5', platform: 'linux', read: read(file) });
  same(w, warn);
  assert.equal(w.mode, 'warn');
  assert.equal(w.held, undefined);
  const cases: [string, Record<string, unknown>, Parameters<typeof convergeDaemonConfig>[0]['read'], string | undefined, RegExp][] = [
    ['fence off', { ...fenced, writeLock: false }, read(file), undefined, /worker fence is off/],
    ['unreadable', fenced, { state: 'unreadable', reason: 'EACCES' }, undefined, /could not be read \(EACCES\)/],
    ['owner', fenced, read(file), 'the file is owned by uid 1001, not this user (501) or root', /owned by uid 1001/],
    ['refused', fenced, read(JSON.stringify(config({ voice: { apiKey: 'x' } }))), undefined, /refused/],
    ['not json', fenced, read('{"version":'), undefined, /not a config/],
    ['other id', fenced, read(config({ sandboxIdleStopMinutes: 9 }, 'm3')), undefined, /for machine "m3", not m5/],
  ];
  for (const [what, d, r, ownerProblem, why] of cases) {
    const c = convergeDaemonConfig({ daemon: d, id: 'm5', platform: 'linux', read: r, ownerProblem });
    same(c, d);
    assert.match(c.held ?? '', why, what);
  }
  // A held file's lines never print a value from it.
  const lines = machineConfigBeforeLines({ file: '/cfg/machine.json', converge: convergeDaemonConfig({ daemon: fenced, id: 'm5', platform: 'linux', read: read(JSON.stringify(config({ voice: { apiKey: 'sk-LEAK' } }))) }) });
  assert.equal(lines.length, 1);
  assert.match(lines[0], /not acted on/);
  assert.ok(!lines[0].includes('sk-LEAK'), lines[0]);
});

test('w6949: enforce takes the file\'s keys, drops the ones it leaves out, keeps a secret-holding value and says each change', () => {
  const voice = { apiKey: 'sk-KEEP' };
  const d = { ...fenced, sandboxIdleStopMinutes: 2, workerCaps: 'warn', voice };
  const c = convergeDaemonConfig({ daemon: d, id: 'M5', platform: 'linux', read: read(config({ sandboxIdleStopMinutes: 4, longRuns: 3 })) });
  assert.equal(c.mode, 'enforce');
  assert.equal(c.held, undefined);
  assert.equal(c.daemon.sandboxIdleStopMinutes, 4);
  assert.equal(c.daemon.longRuns, 3);
  assert.equal('workerCaps' in c.daemon, false, 'a key the file leaves out is unset');
  assert.equal(c.daemon.voice, voice, 'a value with a secret-looking key stays in daemon.json only');
  assert.equal(c.daemon.portalUrl, 'https://p', 'a derived key is the update\'s own');
  assert.equal(c.daemon.machineConfig, 'enforce');
  assert.deepEqual([...c.changed].sort(), ['sandboxIdleStopMinutes: 2 -> 4', 'longRuns: unset -> 3', 'workerCaps: "warn" -> unset'].sort());
  assert.equal(d.sandboxIdleStopMinutes, 2, 'the daemon.json read is not changed in place');
  const lines = machineConfigBeforeLines({ file: '/cfg/machine.json', converge: c });
  assert.match(lines[0], /takes 3 value\(s\)/);
  assert.ok(!lines.join('\n').includes('sk-KEEP'));
  // No file: nothing changes now, and the seed is what gets written after.
  const seed = convergeDaemonConfig({ daemon: d, id: 'm5', platform: 'linux', read: { state: 'missing' } });
  assert.deepEqual(seed.changed, []);
  assert.equal(seed.base?.id, 'm5');
  assert.equal(seed.base?.daemon.sandboxIdleStopMinutes, 2);
  assert.equal('voice' in (seed.base?.daemon ?? {}), false, 'the seed never holds a secret');
});

test('w6958 review: a file never turns a fence off, by leaving it out or by its value, and a person\'s fence flag sticks', () => {
  // Windows: the file has no workerIntegrity (the reviewer's case), so enforce must keep daemon.json's 'low'.
  const win = { id: 'm5', portalUrl: 'https://p', workerIntegrity: 'low', machineConfig: 'enforce', longRuns: 2 };
  const noFence: MachineConfig = { version: 1, id: 'm5', daemon: { longRuns: 3 }, portal: {}, holds: {} };
  const c = convergeDaemonConfig({ daemon: win, id: 'm5', platform: 'win32', read: read(noFence) });
  assert.equal(c.held, undefined);
  assert.equal(c.daemon.workerIntegrity, 'low', 'a fence key the file leaves out is kept');
  assert.equal(c.daemon.longRuns, 3, 'the other keys still apply');
  assert.deepEqual(c.changed, ['longRuns: 2 -> 3']);
  assert.match(c.kept?.[0] ?? '', /^workerIntegrity: daemon\.json "low" kept \(the file says unset/);
  assert.ok(machineConfigBeforeLines({ file: 'C:/cfg/machine.json', converge: c }).some((l) => /workerIntegrity: daemon\.json "low" kept/.test(l)));
  // The file written after carries the fence from daemon.json, so the next update already matches.
  const written = machineConfigAfter(c.base!, c.daemon).config;
  assert.equal(written.daemon.workerIntegrity, 'low');
  const next = convergeDaemonConfig({ daemon: c.daemon, id: 'm5', platform: 'win32', read: read(written) });
  assert.deepEqual([next.changed, next.kept, next.held], [[], undefined, undefined]);
  // A file that names another value: kept too, on every OS's fence key.
  for (const [platform, key, on, off] of [['win32', 'workerIntegrity', 'low', 'medium'], ['darwin', 'workerFence', 'seatbelt', 'off'], ['linux', 'writeLock', true, false]] as const) {
    const d = { id: 'm5', portalUrl: 'https://p', [key]: on, machineConfig: 'enforce' };
    const k = convergeDaemonConfig({ daemon: d, id: 'm5', platform, read: read({ version: 1, id: 'm5', daemon: { [key]: off }, portal: {}, holds: {} }) });
    assert.equal(k.held, undefined, platform);
    assert.equal(k.daemon[key], on, `${platform}: ${key} stays on`);
    assert.deepEqual(k.changed, [], platform);
  }
  // A person's flag turning the fence on (daemon.json had it off, the file has it off): the file does not undo it after.
  const flagged = { ...win, workerIntegrity: 'low' };
  const stale = convergeDaemonConfig({ daemon: flagged, id: 'm5', platform: 'win32', read: read({ ...noFence, daemon: { longRuns: 3, workerIntegrity: 'medium' } }) });
  assert.equal(stale.daemon.workerIntegrity, 'low');
});

test('w6949: the file written after takes daemon.json as the update left it (a flag lands in it), never a secret, holds merged', () => {
  const base = { ...config({ sandboxIdleStopMinutes: 4 }), holds: { lothlaptop: 'x' } };
  const { config: out, secretOnly } = machineConfigAfter(base, { ...fenced, sandboxIdleStopMinutes: 6, voice: { apiKey: 'sk-x' }, machineConfig: 'enforce' });
  assert.equal(out.daemon.sandboxIdleStopMinutes, 6);
  assert.equal('voice' in out.daemon, false);
  assert.equal('machineConfig' in out.daemon, false);
  assert.equal('portalUrl' in out.daemon, false, 'a derived key is not the file\'s');
  assert.deepEqual(secretOnly, ['voice']);
  assert.equal(out.holds.lothlaptop, 'x');
});

test('w6949 (CI test install): a machine is reproduced from its config: a bare daemon.json converges to the file\'s every key', async () => {
  const dir = tmp('repro');
  try {
    const file = path.join(dir, 'cfg', 'machine.json');
    // The machine as it is: its daemon.json, seeded into a file, as the first enforcing update does.
    const live = { ...fenced, sandboxIdleStopMinutes: 5, freezeWatch: 6, longRuns: 3, workerCaps: 'enforce', slotFence: 'warn', ownTemp: 'warn', helperHeal: 'warn' };
    const first = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    // The repair (w7076) is its own test's (w7076 real files): a fenced worker's temp folder on Windows fails it.
    assert.deepEqual((await machineConfigWrite(file, first, live, { repair: async () => [] })).length, 1);
    assert.equal(readMachineConfigFile(file).state, 'read');
    // A fresh install of the same machine: only what the installer derives, the fence and the switch.
    const fresh = { id: 'm5', portalUrl: 'https://p', writeLock: true, machineConfig: 'enforce' };
    const again = convergeDaemonConfig({ daemon: fresh, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    assert.equal(again.held, undefined);
    for (const k of CONFIG_DAEMON_KEYS) assert.deepEqual(again.daemon[k], (live as Record<string, unknown>)[k], `${k} is as the machine had it`);
    // Once there, a second update changes nothing.
    assert.deepEqual(convergeDaemonConfig({ daemon: again.daemon, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) }).changed, []);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7038: a file already holding the same bytes is not rewritten, so its modified time says when a value changed', async () => {
  const dir = tmp('same');
  try {
    const file = path.join(dir, 'machine.json');
    const live = { ...fenced, sandboxIdleStopMinutes: 5 };
    const first = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    assert.match((await machineConfigWrite(file, first, live))[0], /written from daemon\.json as the update left it/);
    const old = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(file, old, old);
    const again = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    assert.match((await machineConfigWrite(file, again, live))[0], /already holds daemon\.json as the update left it; not rewritten/);
    assert.equal(fs.statSync(file).mtimeMs, old.getTime(), 'left alone');
    // A changed value is written.
    const moved = { ...live, sandboxIdleStopMinutes: 7 };
    assert.match((await machineConfigWrite(file, again, moved))[0], /written from daemon\.json/);
    assert.notEqual(fs.statSync(file).mtimeMs, old.getTime());
    assert.equal(writeMachineConfigFile(file, JSON.parse(fs.readFileSync(file, 'utf8'))), false);
    // A seed (there was no file when the update read it) is written even over the same bytes: that file's owner was never
    // checked (w7038 review F5).
    fs.utimesSync(file, old, old);
    const seed = convergeDaemonConfig({ daemon: moved, id: 'm5', platform: 'linux', read: { state: 'missing' } });
    assert.equal(seed.seeded, true);
    assert.match((await machineConfigWrite(file, seed, moved))[0], /written from daemon\.json/);
    assert.notEqual(fs.statSync(file).mtimeMs, old.getTime());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w6949: machineConfigBefore takes the run\'s own --machine-config, and only reads the owner when it would act', async () => {
  const dir = tmp('before');
  try {
    const file = path.join(dir, 'machine.json');
    writeMachineConfigFile(file, config({ sandboxIdleStopMinutes: 4 }));
    const warn = await machineConfigBefore({ ...fenced, machineConfig: undefined }, {}, 'm5', { file, platform: 'linux' });
    assert.equal(warn.converge.mode, 'warn');
    assert.equal(warn.converge.daemon.sandboxIdleStopMinutes, undefined);
    const off = await machineConfigBefore({ ...fenced, machineConfig: undefined, writeLock: false }, { machineConfig: 'enforce' }, 'm5', { file, platform: 'linux' });
    assert.equal(off.converge.daemon.machineConfig, 'enforce', 'the flag is in the daemon.json the update carries');
    assert.match(off.converge.held ?? '', /fence is off/);
    if (process.platform !== 'win32') {
      fs.chmodSync(dir, 0o755);
      fs.chmodSync(file, 0o644);
      // w7003: the update that turns enforce on keeps daemon.json (the file takes it); one already on enforce takes the file.
      const on = await machineConfigBefore({ ...fenced, machineConfig: 'warn' }, { machineConfig: 'enforce' }, 'm5', { file, platform: 'linux' });
      assert.equal(on.converge.held, undefined);
      assert.equal(on.converge.daemon.sandboxIdleStopMinutes, undefined);
      assert.deepEqual(on.converge.adopted, ['sandboxIdleStopMinutes: the file 4 -> unset']);
      const again = await machineConfigBefore(fenced, { machineConfig: 'enforce' }, 'm5', { file, platform: 'linux' });
      assert.equal(again.converge.adopted, undefined);
      assert.equal(again.converge.daemon.sandboxIdleStopMinutes, 4);
      fs.chmodSync(file, 0o666);
      const loose = await machineConfigBefore(fenced, {}, 'm5', { file, platform: 'linux' });
      assert.match(loose.converge.held ?? '', /writable by its group or others/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7003: turning enforce on over a file left from an earlier enforce keeps a flag set under warn, and the file takes it', async () => {
  // LothDesktop: enforce, then warn while runnerEnvHeal enforce was set (warn writes no file), then enforce again dropped it.
  const dir = tmp('turn-on');
  try {
    const file = path.join(dir, 'machine.json');
    writeMachineConfigFile(file, config({ sandboxIdleStopMinutes: 4 }));
    const d = { ...fenced, machineConfig: 'warn', sandboxIdleStopMinutes: 4, runnerEnvHeal: 'enforce' };
    const c = convergeDaemonConfig({ daemon: { ...d, machineConfig: 'enforce' }, id: 'm5', platform: 'linux', read: read(fs.readFileSync(file, 'utf8')), turnedOn: true });
    assert.equal(c.daemon.runnerEnvHeal, 'enforce', 'the flag set under warn is kept');
    assert.deepEqual(c.changed, [], 'nothing in daemon.json changes');
    assert.deepEqual(c.adopted, ['runnerEnvHeal: the file unset -> "enforce"']);
    assert.match(machineConfigBeforeLines({ file, converge: c }).join('\n'), /turned on, so daemon\.json is kept and .* takes its 1 value\(s\)[\s\S]*runnerEnvHeal/);
    assert.match((await machineConfigWrite(file, c, c.daemon, { repair: async () => [] }))[0], /written from daemon\.json/);
    // The next update, already on enforce, takes the file: it holds the flag now, so nothing changes.
    const next = convergeDaemonConfig({ daemon: c.daemon, id: 'm5', platform: 'linux', read: read(fs.readFileSync(file, 'utf8')) });
    assert.equal(next.adopted, undefined);
    assert.deepEqual(next.changed, []);
    assert.equal(next.daemon.runnerEnvHeal, 'enforce');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7003 review: which update turns enforce on, keeps the put-back, and warns when the file was not written', async () => {
  // Every platform (the owner-checked machineConfigBefore leg above runs off Windows only).
  assert.equal(machineConfigTurnsOn({ machineConfig: 'warn' }, { machineConfig: 'enforce' }), true);
  assert.equal(machineConfigTurnsOn({}, { machineConfig: 'enforce' }), true, 'no machineConfig is warn');
  assert.equal(machineConfigTurnsOn({ machineConfig: 'enforce' }, { machineConfig: 'enforce' }), false, 'already on enforce');
  assert.equal(machineConfigTurnsOn({ machineConfig: 'warn' }, {}), false);
  assert.equal(machineConfigTurnsOn({ machineConfig: 'enforce' }, {}), false);
  const dir = tmp('turn-on-keep');
  try {
    const file = path.join(dir, 'machine.json');
    writeMachineConfigFile(file, config({ sandboxIdleStopMinutes: 4 }));
    const r = read(fs.readFileSync(file, 'utf8'));
    const d = { ...fenced, machineConfig: 'enforce', runnerEnvHeal: 'enforce' };
    const on = convergeDaemonConfig({ daemon: d, id: 'm5', platform: 'linux', read: r, turnedOn: true });
    assert.deepEqual(on.changed, []);
    assert.equal(machineConfigKeepsBefore(on), true, 'P2: a turn-on keeps the put-back though it changes nothing');
    assert.equal(machineConfigKeepsBefore(convergeDaemonConfig({ daemon: d, id: 'm5', platform: 'linux', read: r })), true, 'took values from the file');
    const same = convergeDaemonConfig({ daemon: { ...fenced, machineConfig: 'enforce', sandboxIdleStopMinutes: 4 }, id: 'm5', platform: 'linux', read: r });
    assert.deepEqual(same.changed, []);
    assert.equal(machineConfigKeepsBefore(same), false, 'already matching: nothing to put back');
    const blocker = path.join(dir, 'not-a-folder');
    fs.writeFileSync(blocker, 'x');
    const lines = await machineConfigWrite(path.join(blocker, 'machine.json'), on, d);
    assert.match(lines[0], /^WARNING: .* was not written/);
    assert.match(lines[1] ?? '', /^WARNING: machine config \(w7003\): enforce is on, but .* still differs from daemon\.json on 2 value\(s\); the next update takes the file/);
    const plain = await machineConfigWrite(path.join(blocker, 'machine.json'), same, same.daemon);
    assert.equal(plain.length, 1, 'not a turn-on: the one warning, as before');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w6949: the Windows owner check trusts this account, administrators, SYSTEM and the task\'s user, and refuses a Low label', () => {
  const me = 'S-1-5-21-1-2-3-1001';
  assert.equal(windowsOwnerProblem(['S-1-5-32-544', 'ok', me, 'ok', me].join('\r\n')), undefined);
  assert.equal(windowsOwnerProblem(['S-1-5-18', 'ok', 'S-1-5-21-9-1002', 'ok', me].join('\n'), ['S-1-5-21-9-1002']), undefined);
  assert.match(windowsOwnerProblem(['S-1-5-21-7-7-7-1005', 'ok', me, 'ok', me].join('\n')) ?? '', /its folder is owned by S-1-5-21-7-7-7-1005/);
  assert.match(windowsOwnerProblem([me, 'ok', me, 'low', me].join('\n')) ?? '', /the file has a Low or Untrusted integrity label/);
  assert.match(windowsOwnerProblem('') ?? '', /nobody it could read/);
});

test('w6949: on Windows, a file a fenced worker could write (a Low label) is held', { skip: process.platform !== 'win32' }, async () => {
  const dir = tmp('label');
  try {
    const file = path.join(dir, 'machine.json');
    writeMachineConfigFile(file, config({}));
    execFileSync('icacls.exe', [file, '/setintegritylevel', 'low'], { stdio: 'ignore' });
    assert.match((await machineConfigOwnerProblem(file, { platform: 'win32' })) ?? '', /Low or Untrusted integrity label/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w6949: a write that fails is said, and leaves daemon.json alone; warn and held write nothing', async () => {
  const dir = tmp('write');
  try {
    const blocker = path.join(dir, 'not-a-folder');
    fs.writeFileSync(blocker, 'x');
    const c = convergeDaemonConfig({ daemon: fenced, id: 'm5', platform: 'linux', read: { state: 'missing' } });
    const lines = await machineConfigWrite(path.join(blocker, 'machine.json'), c, fenced);
    assert.match(lines[0], /^WARNING: .* was not written/);
    assert.deepEqual(await machineConfigWrite(path.join(dir, 'a.json'), { ...c, mode: 'warn' }, fenced), []);
    assert.deepEqual(await machineConfigWrite(path.join(dir, 'b.json'), { ...c, held: 'x' }, fenced), []);
    assert.equal(fs.existsSync(path.join(dir, 'a.json')) || fs.existsSync(path.join(dir, 'b.json')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7002 review P1-1: the update keeps the portal section the restarted daemon wrote, and writes no file changed by another account', async () => {
  const dir = tmp('portal-kept');
  try {
    const file = path.join(dir, 'machine.json');
    writeMachineConfigFile(file, seedMachineConfig({ id: 'm5', daemon: fenced, portal: { maxUnity: 3 } }));
    const c = convergeDaemonConfig({ daemon: fenced, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    assert.equal(c.held, undefined);
    // While the update waits for the portal, the daemon writes a person's change into the portal section.
    const mid = JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig;
    writeMachineConfigFile(file, { ...mid, portal: { maxUnity: 1 } });
    const wrote = await machineConfigWrite(file, c, { ...fenced, longRuns: 4 }, { ownerCheck: async () => undefined, repair: async (f) => [`repaired ${path.basename(f)}`] });
    assert.deepEqual(wrote.slice(1), ['repaired machine.json'], 'w7076: the written file is closed to other writers, its lines said');
    const after = JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig;
    assert.deepEqual(after.portal, { maxUnity: 1 }, "the daemon's write is kept");
    assert.equal(after.daemon.longRuns, 4, 'the daemon section is the update\'s');
    // Changed by an account the check does not trust: not written at all.
    writeMachineConfigFile(file, { ...after, portal: { maxUnity: 2 } });
    const lines = await machineConfigWrite(file, c, { ...fenced, longRuns: 5 }, { ownerCheck: async () => 'owned by someone else' });
    assert.match(lines[0], /^WARNING: .*not trusted now \(owned by someone else\)/);
    assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig).daemon.longRuns, 4);
    // Re-review P1-A: an elevated run gives the file to the task's user (Windows only; elsewhere nothing to give).
    const given = await machineConfigWrite(file, c, fenced, { ownerCheck: async () => undefined, owner: 'no-such-user-w7002', platform: 'linux', repair: async () => [] });
    assert.equal(given.length, 1, 'not Windows: written, nothing given');
    if (process.platform === 'win32') {
      const refused = await machineConfigWrite(file, c, fenced, { ownerCheck: async () => undefined, owner: 'no-such-user-w7002' });
      assert.match(refused.at(-1) ?? '', /could not be given to no-such-user-w7002 .*cannot write the portal's values/);
      assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), 'no temp file left');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w6949 recovery: the daemon.json an enforcing update replaced is put back with machineConfig warn', () => {
  const dir = tmp('keep');
  try {
    const dj = path.join(dir, 'daemon.json');
    fs.writeFileSync(dj, `\ufeff${JSON.stringify({ ...fenced, sandboxIdleStopMinutes: 2 })}`);
    keepDaemonJsonBefore(dj);
    fs.writeFileSync(dj, JSON.stringify({ ...fenced, sandboxIdleStopMinutes: 40 }));
    assert.equal(restoreDaemonJsonBefore(dir), true);
    const back = JSON.parse(fs.readFileSync(dj, 'utf8'));
    assert.equal(back.sandboxIdleStopMinutes, 2);
    assert.equal(back.machineConfig, 'warn', 'the next update only reports');
    assert.equal(fs.existsSync(path.join(dir, DAEMON_JSON_BEFORE)), false);
    assert.equal(restoreDaemonJsonBefore(dir), false, 'nothing kept: nothing put back');
    keepDaemonJsonBefore(dj);
    dropDaemonJsonBefore(dj);
    assert.equal(restoreDaemonJsonBefore(dir), false, 'a dropped copy is never put back');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w6949 recovery: the link job puts the settings back before the old code, with nobody at the machine', async () => {
  const steps: string[] = [];
  const said: string[] = [];
  let running: string | undefined = 'a'.repeat(12);
  const folders = { app: 'a'.repeat(12) as string | undefined, 'app.old': undefined as string | undefined };
  let t = 0;
  const deps: JobDeps = {
    say: (l) => void said.push(l),
    async update() {
      folders['app.old'] = folders.app;
      folders.app = 'b'.repeat(12);
      running = undefined;
      return false;
    },
    tools: async () => 0,
    uninstall: async () => undefined,
    version: (which) => folders[which],
    restoreSettings: () => (steps.push('restoreSettings'), true),
    async swapBack() {
      steps.push('swapBack');
      [folders.app, folders['app.old']] = [folders['app.old'], undefined];
      running = folders.app;
    },
    restart: async () => void steps.push('restart'),
    view: async () => (running ? { online: true, daemon: running } : { online: false }),
    save: () => undefined,
    sleep: async (ms) => void (t += ms),
    now: () => t,
  };
  const job: UpdateJob = { id: 'j', form: 'update', commit: 'b'.repeat(40), root: '/r', appDir: '/r/daemon', service: 's', createdAt: '', phase: 'running' };
  const r = await runJob(job, deps);
  assert.equal(r.rollback, 'ok');
  assert.deepEqual(steps.slice(0, 2), ['restoreSettings', 'swapBack']);
  assert.ok(said.some((l) => /daemon.json from before this update back/.test(l)));
  // A restore that throws is said and the code still goes back.
  steps.length = 0;
  folders.app = 'a'.repeat(12);
  folders['app.old'] = undefined;
  running = folders.app;
  const r2 = await runJob({ ...job, id: 'j2' }, { ...deps, restoreSettings: () => { throw new Error('EPERM\nmore'); } });
  assert.equal(r2.rollback, 'ok');
  assert.ok(said.some((l) => l === 'FAILED to put the daemon.json from before this update back: EPERM'));
});

test('w6949: --machine-config, the link job and machine_update carry warn or enforce and refuse the rest', () => {
  assert.equal(machineConfigFlag(undefined), undefined);
  assert.equal(machineConfigFlag('enforce'), 'enforce');
  assert.equal(machineConfigFlag('warn'), 'warn');
  assert.throws(() => machineConfigFlag(''), /warn or enforce/);
  assert.throws(() => machineConfigFlag('on'), /warn or enforce/);
  assert.deepEqual(updateFlagsOf('/src', { machineConfig: 'enforce' }), { source: '/src', machineConfig: 'enforce' });
  assert.deepEqual(updateFlagsOf('/src', { machineConfig: 'on' as never }), { source: '/src' });
  const args = (platform: NodeJS.Platform) => workerUpdateFlags(platform, {}, {}, ...(Array(19).fill(undefined) as []), 'enforce' as never);
  assert.ok(args('win32').includes('-MachineConfig enforce'), args('win32').join(' '));
  assert.ok(args('linux').includes('--machine-config enforce'), args('linux').join(' '));
});

test('w6950 review F6: the agent guard protects the config\'s folder, from a path in either OS\'s spelling', () => {
  assert.equal(machineConfigFolder('C:\\ProgramData\\FinalFactory\\machine.json'), 'C:\\ProgramData\\FinalFactory');
  assert.equal(machineConfigFolder('/home/x/.config/finalfactory/machine.json'), '/home/x/.config/finalfactory');
  assert.equal(machineConfigFolder(undefined), undefined);
  assert.equal(machineConfigFolder('machine.json'), undefined);
  assert.equal(machineConfigFolder('/machine.json'), undefined, 'never the root');
  const src = fs.readFileSync(new URL('../server/agents.ts', import.meta.url), 'utf8');
  assert.ok(src.includes("protectedPaths: [appDirOf(m), m.repoPath, ...(m.protectedPaths ?? []), machineConfigFolder(m.info?.machineConfig?.path)]"));
});

test('w6949: a seed and an apply agree on which keys are the file\'s', () => {
  const d = { ...fenced, sandboxIdleStopMinutes: 3 };
  const s = seedMachineConfig({ id: 'm5', daemon: d, portal: {} });
  for (const k of Object.keys(s.daemon)) assert.ok(CONFIG_DAEMON_KEYS.includes(k), k);
});

// w7001: a fresh install (and a reinstall) reads the machine config file as an update does. These run on this OS's own
// platform, owner check included, so CI's Windows, macOS and Linux jobs each prove their own.
const P = process.platform;
const FENCE = workerFenceOf(P);
const installOpts = (dir: string, extra: Partial<InstallOptions> = {}) =>
  ({ maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2, portalUrl: 'https://p', machineConfigFile: path.join(dir, 'cfg', 'machine.json'), ...extra }) as InstallOptions;
// The file as an administrator or the installer writes it: owned by this user, writable by nobody else.
const ownFile = (file: string, c: MachineConfig) => {
  writeMachineConfigFile(file, c);
  if (P !== 'win32') {
    fs.chmodSync(path.dirname(file), 0o755);
    fs.chmodSync(file, 0o644);
  }
};
// A fenced worker's own temp folder on Windows carries the Low label the owner check refuses (measured on BEAST, w7001),
// so there, and only outside CI, the tests that need the file acted on are skipped; CI's runners are not fenced.
const lowHere = async (t: { skip: (m: string) => void }, file: string) => {
  if (P !== 'win32' || process.env.CI) return false;
  if (!/Low or Untrusted/.test((await machineConfigOwnerProblem(file, { platform: P })) ?? '')) return false;
  t.skip('the temp folder of a fenced worker has a Low label here: CI runs it');
  return true;
};
// unitySlotsDir and voice too: daemonJson takes the first from the options, not the carry, and reads the second from the
// daemon.json in place (w7001 review).
const machineDaemon = { sandboxIdleStopMinutes: 5, freezeWatch: 6, longRuns: 3, workerCaps: 'enforce', slotFence: 'warn', ownTemp: 'warn', helperHeal: 'warn', unitySlotsDir: path.join(os.tmpdir(), 'w7001-slots'), voice: { enabled: true, model: 'small.en' } };

test('w7001 (CI test install): a fresh install into a folder holding only a machine config file writes the daemon.json an update converges to, and a second run changes nothing', async (t) => {
  const dir = tmp('fresh');
  try {
    const o = installOpts(dir, { workerFence: 'on', machineConfig: 'enforce' });
    // The file names its own fence opposite to the flag: the file never moves the fence.
    ownFile(o.machineConfigFile!, { version: 1, id: 'm5', daemon: { ...machineDaemon, [FENCE.key]: 'not-the-fence' }, portal: {}, holds: {} });
    if (await lowHere(t, o.machineConfigFile!)) return;
    const l = layoutOf(path.join(dir, 'root'));
    const mc = await installMachineConfig(o, 'm5', { l });
    assert.equal(mc.converge.held, undefined, mc.converge.held ?? '');
    const fresh = daemonJson(o, l, 'm5', undefined);
    for (const [k, v] of Object.entries(machineDaemon)) assert.deepEqual(fresh[k], v, `${k} is the file's`);
    assert.deepEqual(fresh[FENCE.key], FENCE.want, 'the fence is the flag\'s, never the file\'s');
    assert.equal(fresh.machineConfig, 'enforce');
    assert.ok(!('token' in fresh), 'no secret goes in');
    // The install writes the file back from what it wrote, as an update does.
    await machineConfigWrite(mc.file, mc.converge, fresh);
    // An update of that daemon.json converges to the very same daemon.json.
    const upd = await machineConfigBefore(fresh, {}, 'm5', { file: mc.file });
    assert.equal(upd.converge.held, undefined);
    assert.deepEqual(upd.converge.changed, []);
    assert.deepEqual(upd.converge.daemon, fresh);
    // A second run (a reinstall carries the daemon.json the first wrote) changes nothing either.
    const o2 = installOpts(dir, { workerFence: 'on', machineConfig: 'enforce', carry: fresh });
    const mc2 = await installMachineConfig(o2, 'm5', { l });
    assert.deepEqual(mc2.converge.changed, []);
    assert.deepEqual(daemonJson(o2, l, 'm5', undefined), fresh);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7001: a fresh install acts only with enforce and the fence on; warn, no fence or another machine\'s file write none of its keys', async () => {
  const dir = tmp('fresh-held');
  try {
    const file = installOpts(dir).machineConfigFile!;
    ownFile(file, config({ sandboxIdleStopMinutes: 7 }));
    const l = layoutOf(path.join(dir, 'root'));
    const run = async (extra: Partial<InstallOptions>, id = 'm5') => {
      const o = installOpts(dir, extra);
      const mc = await installMachineConfig(o, id, { l });
      return { mc, j: daemonJson(o, l, id, undefined) };
    };
    // A fenced Windows worker's own Low-labelled temp folder holds the file (lowHere): it is not trusted, so the way back is
    // not recorded in it (w7795 review 1), and a turn-on writes no enforce (w7780 review F3); the next update tries again.
    const low = P === 'win32' && !process.env.CI && /Low or Untrusted/.test((await machineConfigOwnerProblem(file, { platform: P })) ?? '');
    const warn = await run({ workerFence: 'on', machineStandard: 'warn' });
    assert.equal(warn.mc.converge.mode, 'warn');
    assert.equal(warn.j.sandboxIdleStopMinutes, undefined, 'warn only reports');
    if (low) {
      assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as { daemon: Record<string, unknown> }).daemon.machineStandard, undefined, 'an untrusted file is not written');
    } else {
      // w7788 review 2: a run that ends on warn records its way back in the file, so a plain fresh install after it stays warn.
      assert.equal((JSON.parse(fs.readFileSync(file, 'utf8')) as { daemon: Record<string, unknown> }).daemon.machineStandard, 'warn');
      const plainAfterWarn = await run({ workerFence: 'on' });
      assert.equal(plainAfterWarn.mc.converge.mode, 'warn');
      assert.equal(plainAfterWarn.j.machineStandard, 'warn', 'the new daemon.json carries the way back');
    }
    // w7745: a plain install heals, so it turns enforce on; a fresh install has nothing of its own to keep, so that is the
    // w7001 rebuild from the file this machine has, never the w7003 turn-on that overwrote it (w7785 review 1).
    const healed = await run({ workerFence: 'on', machineStandard: 'heal' });
    if (low) {
      assert.match(healed.mc.converge.held ?? '', /Low or Untrusted/);
      assert.equal(healed.j.machineConfig, undefined, 'a held turn-on writes no enforce');
    } else {
      assert.equal(healed.mc.converge.mode, 'enforce');
      assert.equal(healed.j.machineConfig, 'enforce');
      assert.equal(healed.mc.converge.adopted, undefined, 'not the turn-on: the file is not overwritten');
      assert.equal(healed.j.sandboxIdleStopMinutes, 7, 'the fresh install is rebuilt from the file');
    }
    const unfenced = await run({ machineConfig: 'enforce' });
    assert.match(unfenced.mc.converge.held ?? '', /fence is off/);
    assert.equal(unfenced.j.sandboxIdleStopMinutes, undefined);
    assert.equal(unfenced.j[FENCE.key], undefined, 'no flag, no fence: the file does not set one');
    const other = await run({ workerFence: 'on', machineConfig: 'enforce' }, 'beast');
    // Where the owner check refuses this worker's own Low-labelled temp folder (lowHere), that is the reason instead.
    assert.match(other.mc.converge.held ?? '', P === 'win32' && !process.env.CI ? /not beast|Low or Untrusted/ : /the file is for machine "m5", not beast/);
    assert.equal(other.j.sandboxIdleStopMinutes, undefined);
    const none = await run({ workerFence: 'on', machineConfig: 'enforce', machineConfigFile: path.join(dir, 'nofile', 'machine.json') });
    assert.equal(none.mc.converge.held, undefined);
    assert.deepEqual(none.mc.converge.changed, [], 'no file: the install writes what it always did, and seeds one after');
    assert.ok(none.mc.converge.base);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7001 (recovery, nobody at the machine): a daemon that does not connect after the file\'s values gets daemon.json put back without them, with warn', async (t) => {
  const dir = tmp('putback');
  try {
    const o = installOpts(dir, { workerFence: 'on', machineConfig: 'enforce' });
    ownFile(o.machineConfigFile!, { version: 1, id: 'm5', daemon: machineDaemon, portal: {}, holds: {} });
    if (await lowHere(t, o.machineConfigFile!)) return;
    const before = fs.readFileSync(o.machineConfigFile!, 'utf8');
    const l = layoutOf(path.join(dir, 'root'));
    fs.mkdirSync(l.daemon, { recursive: true });
    const mc = await installMachineConfig(o, 'm5', { l });
    assert.ok(mc.converge.changed.length);
    fs.writeFileSync(path.join(l.daemon, 'daemon.json'), JSON.stringify(daemonJson(o, l, 'm5', undefined)));
    const lines = installMachineConfigPutBack(o, l, 'm5', undefined, mc, 'the daemon did not connect with them');
    assert.match(lines.join('\n'), /put back/);
    const back = JSON.parse(fs.readFileSync(path.join(l.daemon, 'daemon.json'), 'utf8')) as Record<string, unknown>;
    for (const k of Object.keys(machineDaemon)) assert.equal(back[k], undefined, `${k} is gone`);
    assert.equal(back.machineConfig, 'warn', 'the next update does not take the file again');
    assert.deepEqual(back[FENCE.key], FENCE.want, 'the fence the person asked for stays');
    assert.equal(back.id, 'm5');
    assert.equal(fs.readFileSync(o.machineConfigFile!, 'utf8'), before, 'the file is left as it was');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// w7042: a machine config's `leftovers: false` is that machine's choice. It used to make the first update read the root as
// a --no-cleanup test install (planUpdate), which then wrote cleanup {0,0} and tray false into daemon.json and the file.
// The update now goes by root.json's own marker (isTestInstall). Pure (no owner check), so it runs on every OS, here too.
test('w7042 (CI test install): with leftovers false in the machine config, an update converges to the fresh install\'s daemon.json and turns no clean-up off', () => {
  const dir = tmp('w7042');
  try {
    const root = path.join(dir, 'root');
    const l = layoutOf(root);
    const file: MachineConfig = { version: 1, id: 'm5', daemon: { ...machineDaemon, leftovers: false }, portal: {}, holds: {} };
    // The fresh install: its own options and fence, then the file's keys (installMachineConfig's converge step).
    const o = installOpts(dir, { workerFence: 'on', machineConfig: 'enforce', service: 'ffw-w7042', repoUrl: 'https://example.invalid/game.git', token: 'ffm_x' });
    const plain = applyWorkerFence({ machineConfig: 'enforce' }, 'on', P);
    const c = convergeDaemonConfig({ daemon: plain, id: 'm5', platform: P, read: read(file) });
    assert.equal(c.held, undefined, c.held ?? '');
    o.carry = c.daemon;
    o.unitySlotsDir = c.daemon.unitySlotsDir as string;
    const fresh = daemonJson(o, l, 'm5', undefined);
    assert.equal(fresh.leftovers, false, 'the file\'s choice is in');
    assert.equal(fresh.cleanup, undefined, 'no clean-up turned off by the install');
    assert.equal(fresh.tray, undefined);
    const m = manifestFor(undefined, o, 'm5', root, '2026-11-29T00:00:00.000Z', P);
    assert.equal(m.testInstall, false, 'root.json says this is no test install');
    // The update: converge the daemon.json in place to the file, then plan and write as worker.ts update does.
    const u = convergeDaemonConfig({ daemon: fresh, id: 'm5', platform: P, read: read(file) });
    assert.deepEqual(u.changed, []);
    const uo = planUpdate(root, m, u.daemon, 'ffm_x', {}, P);
    assert.equal(uo.noCleanup, undefined, 'the update does not read leftovers false as --no-cleanup');
    assert.deepEqual(daemonJson(uo, l, 'm5', undefined), fresh, 'the update writes the fresh install\'s daemon.json');
    // The file written back from it holds no clean-up or tray value the update made up.
    const after = machineConfigAfter(file, daemonJson(uo, l, 'm5', undefined)).config;
    assert.equal(after.daemon.cleanup, undefined);
    assert.equal(after.daemon.tray, undefined);
    assert.equal(after.daemon.leftovers, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w6340: editorFence and workerPrefFence are the file\'s keys: under enforce an update\'s own flag wins over the file\'s value, and the file is written back from the result', () => {
  assert.ok(CONFIG_DAEMON_KEYS.includes('editorFence') && CONFIG_DAEMON_KEYS.includes('workerPrefFence'));
  assert.ok(!FENCE_DAEMON_KEYS.includes('editorFence') && !FENCE_DAEMON_KEYS.includes('workerPrefFence'));
  const dir = tmp('w6340');
  try {
    const root = path.join(dir, 'root');
    const l = layoutOf(root);
    const file = config({ editorFence: true, workerPrefFence: true });
    const o = installOpts(dir, { workerFence: 'on', machineConfig: 'enforce', service: 'ffw-w6340', repoUrl: 'https://example.invalid/game.git', token: 'ffm_x' });
    const m = manifestFor(undefined, o, 'm5', root, '2026-12-03T00:00:00.000Z', P);
    const c = convergeDaemonConfig({ daemon: { ...fenced, editorFence: false, workerPrefFence: false }, id: 'm5', platform: 'linux', read: read(file) });
    assert.deepEqual([c.daemon.editorFence, c.daemon.workerPrefFence], [true, true], 'the file\'s values come first');
    const carried = daemonJson(planUpdate(root, m, c.daemon, 'ffm_x', {}, 'darwin'), l, 'm5', undefined);
    assert.deepEqual([carried.editorFence, carried.workerPrefFence], [true, true], 'no flag: the file\'s values stay');
    const flagged = daemonJson(planUpdate(root, m, c.daemon, 'ffm_x', { editorFence: false, workerPrefFence: false }, 'darwin'), l, 'm5', undefined);
    assert.deepEqual([flagged.editorFence, flagged.workerPrefFence], [false, false], 'the flags win over the file, false included');
    const after = machineConfigAfter(c.base!, flagged).config;
    assert.deepEqual([after.daemon.editorFence, after.daemon.workerPrefFence], [false, false], 'the file takes them');
    const next = convergeDaemonConfig({ daemon: flagged, id: 'm5', platform: 'linux', read: read(after) });
    assert.deepEqual([next.changed, next.held], [[], undefined], 'the next update changes nothing');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7042: a --no-cleanup test install stays one through its updates, the marker only rules a root out, and dropping leftovers still makes a test root ordinary', () => {
  const dir = tmp('w7042-test');
  try {
    const root = path.join(dir, 'root');
    const o = installOpts(dir, { service: 'ffw-w7042', repoUrl: 'https://example.invalid/game.git', noCleanup: true });
    const m = manifestFor(undefined, o, 'm5', root, '2026-11-29T00:00:00.000Z', P);
    assert.equal(m.testInstall, true);
    const j = daemonJson(o, layoutOf(root), 'm5', undefined);
    assert.equal(planUpdate(root, m, j, 'ffm_x', {}, P).noCleanup, true, 'a test install stays one');
    // An update writes the marker again from its own noCleanup, so it holds through every update.
    assert.equal(manifestFor(m, planUpdate(root, m, j, 'ffm_x', {}, P), 'm5', root, '2026-11-30T00:00:00.000Z', P).testInstall, true);
    // A root installed before w7042 has no marker: daemon.json's leftovers false still tells, as before.
    const { testInstall: _, ...rest } = m;
    const old = rest as Manifest;
    assert.equal(isTestInstall(old, j), true);
    assert.equal(planUpdate(root, old, j, 'ffm_x', {}, P).noCleanup, true);
    assert.equal(isTestInstall(old, { leftovers: true }), false);
    // The marker only rules out: an ordinary root stays one whatever leftovers says.
    assert.equal(isTestInstall({ testInstall: false }, { leftovers: false }), false);
    // update-e2e step 7: dropping leftovers from a test root's daemon.json makes it an ordinary one, and with the heal
    // on its update makes the firewall rules and the ssh key again and asks for no test install's clean-up settings.
    const { leftovers: __, ...plain } = j as Record<string, unknown>;
    assert.equal(isTestInstall(m, plain), false);
    const healed = planUpdate(root, m, { ...plain, helperHeal: 'on' }, 'ffm_x', {}, P);
    assert.equal(healed.noCleanup, undefined);
    assert.equal(healed.firewall, true);
    assert.equal(healed.ssh, true);
    assert.equal(manifestFor(m, healed, 'm5', root, '2026-12-01T00:00:00.000Z', P).testInstall, false, 'and its root.json says so from then on');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// w7076 (real files, on each OS CI runs this on: Linux, Windows and macOS): a file only its owner, administrators and
// SYSTEM (root) can write passes the writers check; a copy opened to everyone is flagged, naming who, and the repair an
// enforcing update makes closes it again. In a temp folder inside the worker root on a person's machine, never C:.
test('w7076 (real files): a well-permissioned file passes, a loosened copy is flagged by name, and its repair passes again', async (t) => {
  const { machineConfigWriters, repairMachineConfigWriters } = await import('./machineConfigWriters.ts');
  const dir = tmp('writers');
  try {
    const file = path.join(dir, 'cfg', 'machine.json');
    ownFile(file, config({}));
    if (await lowHere(t, file)) return;
    assert.equal(await machineConfigWriters(file, { platform: P }), undefined, 'as the installer makes it');
    if (P === 'win32') execFileSync('icacls.exe', [file, '/grant', '*S-1-1-0:(W)'], { stdio: 'ignore' });
    else fs.chmodSync(file, 0o666);
    const open = (await machineConfigWriters(file, { platform: P })) ?? '';
    assert.match(open, P === 'win32' ? /\(S-1-1-0\) can write data, append data on the file/ : /everyone can write the file \(mode 666\)/);
    const fixed = await repairMachineConfigWriters(file, { platform: P });
    assert.match(fixed.join('\n'), /was open to other writers/);
    assert.equal(await machineConfigWriters(file, { platform: P }), undefined, 'repaired');
    // Its folder too: one that lets everyone replace the file is named as its folder.
    if (P === 'win32') execFileSync('icacls.exe', [path.dirname(file), '/grant', '*S-1-1-0:(DC)'], { stdio: 'ignore' });
    else fs.chmodSync(path.dirname(file), 0o777);
    assert.match((await machineConfigWriters(file, { platform: P })) ?? '', / its folder/);
    await repairMachineConfigWriters(file, { platform: P });
    assert.equal(await machineConfigWriters(file, { platform: P }), undefined, 'its folder repaired');
    // An ACL entry the mode does not show (macOS's, Linux's where setfacl is installed).
    const acl = P === 'darwin' ? ['chmod', ['+a', 'everyone allow write', file]] : P === 'linux' ? ['setfacl', ['-m', 'u:nobody:rw', file]] : undefined;
    if (acl) {
      try {
        execFileSync(acl[0] as string, acl[1] as string[], { stdio: 'ignore' });
      } catch {
        return t.diagnostic(`${acl[0]} not available here: the ACL leg is the parser tests' (machineConfigWriters.test.ts)`);
      }
      assert.match((await machineConfigWriters(file, { platform: P })) ?? '', P === 'darwin' ? /everyone can write on the file \(its ACL\)/ : /user \d+ can write the file \(its ACL\)/);
      await repairMachineConfigWriters(file, { platform: P });
      assert.equal(await machineConfigWriters(file, { platform: P }), undefined, 'its ACL repaired');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// w7076, the stamp (machineConfigStamp) behind the daemon's "checked already" verdict: on Windows whoever can write the
// file can edit it and put its write and change times back (SetFileInformationByHandle FileBasicInfo), so the stamp holds
// its bytes as well. CI's runner is NTFS; BEAST's F: is ReFS (both measured, docs/machine-config.md).
test('w7076: a same-size edit with its times put back still changes the stamp (Windows)', { skip: P !== 'win32' }, async (t) => {
  const { machineConfigStamp } = await import('./machineConfig.ts');
  const dir = tmp('stamp');
  try {
    const file = path.join(dir, 'machine.json');
    fs.writeFileSync(file, '{"x": 1}');
    const before = machineConfigStamp(file);
    const script = path.join(dir, 'reset.ps1');
    fs.writeFileSync(script, PS_RESET);
    const out = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, '-File', file], { encoding: 'utf8' }).trim().split(/\r?\n/).at(-1) ?? '';
    t.diagnostic(`times put back: ${out}`);
    assert.match(out, /^fs \S+ reset True$/, 'the probe: a writer can put the times back');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"v": 1}');
    const after = machineConfigStamp(file);
    assert.equal(before.split(':').slice(0, 4).join(':'), after.split(':').slice(0, 4).join(':'), 'size and times as before');
    assert.notEqual(after, before, 'its bytes are in the stamp');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
const PS_RESET = `param([string]$File)
Add-Type -TypeDefinition @"
using System; using System.IO; using System.Runtime.InteropServices; using Microsoft.Win32.SafeHandles;
public static class CT {
  [StructLayout(LayoutKind.Sequential)] public struct FBI { public long Creation, LastAccess, LastWrite, Change; public uint Attr; }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandleEx(SafeFileHandle h, int c, out FBI i, int n);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetFileInformationByHandle(SafeFileHandle h, int c, ref FBI i, int n);
  public static FBI Get(FileStream f) { FBI i; if (!GetFileInformationByHandleEx(f.SafeFileHandle, 0, out i, Marshal.SizeOf(typeof(FBI)))) throw new Exception("get " + Marshal.GetLastWin32Error()); return i; }
  public static void Set(FileStream f, FBI i) { if (!SetFileInformationByHandle(f.SafeFileHandle, 0, ref i, Marshal.SizeOf(typeof(FBI)))) throw new Exception("set " + Marshal.GetLastWin32Error()); }
}
"@
$f = [IO.File]::Open($File, 'Open', 'ReadWrite', 'ReadWrite')
$before = [CT]::Get($f)
Start-Sleep -Milliseconds 50
$f.Position = 0; $b = [Text.Encoding]::ASCII.GetBytes('{"v"'); $f.Write($b, 0, 4); $f.Flush()
$back = [CT]::Get($f); $back.LastWrite = $before.LastWrite; $back.Change = $before.Change; $back.LastAccess = $before.LastAccess
[CT]::Set($f, $back)
$f.Close()
$f = [IO.File]::Open($File, 'Open', 'Read', 'ReadWrite'); $after = [CT]::Get($f); $f.Close()
"fs $([IO.DriveInfo]::new([IO.Path]::GetPathRoot($File)).DriveFormat) reset $($after.Change -eq $before.Change -and $after.LastWrite -eq $before.LastWrite)"
`;

test('w7745 (w7795 review 2, w7800 review 3): an install\'s own --machine-config enforce over no enforce before empties a stale portal section, fresh or reinstalled', async () => {
  const dir = tmp('install-refill');
  try {
    const file = installOpts(dir).machineConfigFile!;
    const l = layoutOf(path.join(dir, 'root'));
    const portalOf = () => (JSON.parse(fs.readFileSync(file, 'utf8')) as MachineConfig).portal;
    for (const carry of [undefined, { machineConfig: 'warn' }]) {
      ownFile(file, { ...config({ sandboxIdleStopMinutes: 7 }), portal: { diskWarnGB: 15, diskCriticalGB: 10 } });
      const low = P === 'win32' && !process.env.CI && /Low or Untrusted/.test((await machineConfigOwnerProblem(file, { platform: P })) ?? '');
      const mc = await installMachineConfig(installOpts(dir, { workerFence: 'on', machineConfig: 'enforce', ...(carry ? { carry } : {}) }), 'm5', { l });
      if (low) assert.match(mc.converge.held ?? '', /Low or Untrusted/);
      else {
        assert.equal(mc.converge.mode, 'enforce', JSON.stringify(carry));
        assert.deepEqual(portalOf(), {}, `emptied before the daemon restarts (${carry ? 'reinstall' : 'fresh'})`);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7745, w10397: the final write puts editors at Normal and slot repos at all in the file\'s portal section, which the portal takes from it', async () => {
  const dir = tmp('belownormal');
  try {
    const file = path.join(dir, 'machine.json');
    const live = { ...fenced, sandboxIdleStopMinutes: 5 };
    const first = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    await machineConfigWrite(file, first, live, { repair: async () => [] });
    const plain = readMachineConfigFile(file);
    assert.ok(plain.state === 'read' && !/unityBelowNormal/.test(plain.text), 'no heal asked: nothing raised');
    const again = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    const out = await machineConfigWrite(file, again, live, { platform: 'win32', repair: async () => [], heal: true });
    assert.match(out.join('\n'), /raised 2 portal setting\(s\) in the file .*unityBelowNormal: unset -> false; slotRepos: unset -> "all"/);
    const now = readMachineConfigFile(file);
    assert.ok(now.state === 'read');
    const portal = (JSON.parse(now.text) as { portal: Record<string, unknown> }).portal;
    assert.equal(portal.unityBelowNormal, false);
    assert.equal(portal.slotRepos, 'all');
    // The portal takes it: no agreement on the key and the portal unset, so the file's value is the record's.
    const sync = portalConfigSync(portal, { maxSandboxes: 4 }, undefined);
    assert.deepEqual(sync.plan.take.find((t) => t.key === 'unityBelowNormal')?.to, false);
    assert.deepEqual(sync.plan.take.find((t) => t.key === 'slotRepos')?.to, 'all');
    // The next update finds it there and raises nothing again.
    const third = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    assert.doesNotMatch((await machineConfigWrite(file, third, live, { platform: 'win32', repair: async () => [], heal: true })).join('\n'), /raised/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w7745 review 11 (P2): a value the heal wrote never overwrites one the portal holds; the portal\'s goes into the file', async () => {
  const dir = tmp('healkeep');
  try {
    const file = path.join(dir, 'machine.json');
    const live = { ...fenced, sandboxIdleStopMinutes: 5 };
    const first = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    await machineConfigWrite(file, first, live, { repair: async () => [] });
    const again = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    await machineConfigWrite(file, again, live, { platform: 'win32', repair: async () => [], heal: true });
    const now = readMachineConfigFile(file);
    assert.ok(now.state === 'read');
    const portal = (JSON.parse(now.text) as { portal: Record<string, unknown> }).portal;
    assert.equal(portal.slotRepos, 'all');
    // A person's choices on the portal, with no agreement yet (a first turn-on) and with an older agreement.
    for (const base of [undefined, { slotRepos: 'off', unityBelowNormal: true }]) {
      const sync = portalConfigSync(portal, { slotRepos: 'off', unityBelowNormal: true }, base);
      assert.equal(sync.plan.take.find((t) => t.key === 'slotRepos'), undefined, `slot repos off stands (base ${JSON.stringify(base)})`);
      assert.equal(sync.plan.take.find((t) => t.key === 'unityBelowNormal'), undefined, `a person's below-normal true stands (base ${JSON.stringify(base)})`);
      assert.equal(sync.write.slotRepos, 'off');
      assert.equal(sync.write.unityBelowNormal, true);
    }
    assert.equal(portalConfigSync(portal, { slotRepos: 'new' }, undefined).write.slotRepos, 'new', "a person's new stands too");
    // Unset on the portal (biscuit, LothLaptop): it takes the heal's value; once agreed, a file change is taken as before.
    assert.deepEqual(portalConfigSync(portal, {}, undefined).plan.take.find((t) => t.key === 'slotRepos')?.to, 'all');
    assert.deepEqual(portalConfigSync({ slotRepos: 'all' }, { slotRepos: 'new' }, { slotRepos: 'all' }).write.slotRepos, 'new', 'the portal moved since: its value');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11366: smallLeavingsMode and playerCacheMode are taken from machine.json when enforce is active, overridden by update flags, and written back', () => {
  assert.ok(CONFIG_DAEMON_KEYS.includes('smallLeavingsMode'));
  assert.ok(CONFIG_DAEMON_KEYS.includes('playerCacheMode'));
  const dir = tmp('w11366');
  try {
    const root = path.join(dir, 'root');
    const l = layoutOf(root);
    const file = config({ smallLeavingsMode: 'on', playerCacheMode: 'on' });
    const c = convergeDaemonConfig({ daemon: { ...fenced, smallLeavingsMode: 'warn' }, id: 'm5', platform: 'linux', read: read(file) });
    assert.equal(c.held, undefined);
    assert.equal(c.daemon.smallLeavingsMode, 'on', 'machine.json value taken when flag is unset');
    assert.equal(c.daemon.playerCacheMode, 'on', 'machine.json value taken when flag is unset');
    // Explicit update flags override machine.json and write back to machine.json.
    const o = installOpts(dir, { workerFence: 'on', machineConfig: 'enforce', service: 'ffw-w11366', repoUrl: 'https://example.invalid/game.git', token: 'ffm_x' });
    const manifest = manifestFor(undefined, o, 'm5', root, '2026-12-25T00:00:00.000Z', 'linux');
    const after = daemonJson(planUpdate(root, manifest, c.daemon, 'ffm_x', { smallLeavings: 'warn', playerCache: 'off' }, 'linux'), l, 'm5', undefined);
    assert.equal(after.smallLeavingsMode, 'warn');
    assert.equal(after.playerCacheMode, 'off');
    const written = machineConfigAfter(c.base!, after).config;
    assert.equal(written.daemon.smallLeavingsMode, 'warn');
    assert.equal(written.daemon.playerCacheMode, 'off');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w11548: an enforced file never turns off the rules for the projects connected to a computer, and records what daemon.json says', () => {
  const on = { childFenceMode: 'on', childGithubMode: 'on', childRuleModes: { wingman: { childGithubMode: 'warn' } } };
  for (const platform of ['win32', 'darwin', 'linux'] as const)
    for (const said of [{}, { childFenceMode: 'warn', childGithubMode: 'warn' }]) {
      const file: MachineConfig = { version: 1, id: 'm5', daemon: said, portal: {}, holds: {} };
      const c = convergeDaemonConfig({ daemon: { id: 'm5', portalUrl: 'https://p', machineConfig: 'enforce', [workerFenceOf(platform).key]: workerFenceOf(platform).want, ...on }, id: 'm5', platform, read: read(file) });
      assert.deepEqual([c.daemon.childFenceMode, c.daemon.childGithubMode, c.daemon.childRuleModes], ['on', 'on', on.childRuleModes]);
      assert.match((c.kept ?? []).join(), /childFenceMode: daemon\.json "on" kept.*childGithubMode: daemon\.json "on" kept/);
      const written = machineConfigAfter(c.base!, c.daemon).config.daemon;
      assert.deepEqual([written.childFenceMode, written.childGithubMode, written.childRuleModes], ['on', 'on', on.childRuleModes]);
    }
});
