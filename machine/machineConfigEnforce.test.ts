// w6949's enforce stage (docs/machine-config.md, "Stage 2"): every update takes the machine config file's chosen keys over
// daemon.json, only with the worker fence on and a trusted owner; anything else is held and daemon.json stays as it was.
// The recovery: the daemon.json it replaced is kept and the link job's put-back restores it, with nobody at the machine.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { CONFIG_DAEMON_KEYS, SWITCH_DAEMON_KEYS, convergeDaemonConfig, machineConfigAfter, machineConfigFolder, machineConfigMode, seedMachineConfig, workerFenceOf, type MachineConfig } from '../shared/machineConfig.ts';
import { DAEMON_JSON_BEFORE, dropDaemonJsonBefore, keepDaemonJsonBefore, machineConfigOwnerProblem, readMachineConfigFile, restoreDaemonJsonBefore, windowsOwnerProblem, writeMachineConfigFile } from './machineConfig.ts';
import { machineConfigBefore, machineConfigBeforeLines, machineConfigFlag, machineConfigWrite } from '../scripts/worker/worker.ts';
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

test('w6949 (CI test install): a machine is reproduced from its config: a bare daemon.json converges to the file\'s every key', () => {
  const dir = tmp('repro');
  try {
    const file = path.join(dir, 'cfg', 'machine.json');
    // The machine as it is: its daemon.json, seeded into a file, as the first enforcing update does.
    const live = { ...fenced, sandboxIdleStopMinutes: 5, freezeWatch: 6, longRuns: 3, workerCaps: 'enforce', slotFence: 'warn', helperHeal: 'warn' };
    const first = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    assert.deepEqual(machineConfigWrite(file, first, live).length, 1);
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

test('w7038: a file already holding the same bytes is not rewritten, so its modified time says when a value changed', () => {
  const dir = tmp('same');
  try {
    const file = path.join(dir, 'machine.json');
    const live = { ...fenced, sandboxIdleStopMinutes: 5 };
    const first = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    assert.match(machineConfigWrite(file, first, live)[0], /written from daemon\.json as the update left it/);
    const old = new Date('2026-01-01T00:00:00Z');
    fs.utimesSync(file, old, old);
    const again = convergeDaemonConfig({ daemon: live, id: 'm5', platform: 'linux', read: readMachineConfigFile(file) });
    assert.match(machineConfigWrite(file, again, live)[0], /already holds daemon\.json as the update left it; not rewritten/);
    assert.equal(fs.statSync(file).mtimeMs, old.getTime(), 'left alone');
    // A changed value is written.
    const moved = { ...live, sandboxIdleStopMinutes: 7 };
    assert.match(machineConfigWrite(file, again, moved)[0], /written from daemon\.json/);
    assert.notEqual(fs.statSync(file).mtimeMs, old.getTime());
    assert.equal(writeMachineConfigFile(file, JSON.parse(fs.readFileSync(file, 'utf8'))), false);
    // A seed (there was no file when the update read it) is written even over the same bytes: that file's owner was never
    // checked (w7038 review F5).
    fs.utimesSync(file, old, old);
    const seed = convergeDaemonConfig({ daemon: moved, id: 'm5', platform: 'linux', read: { state: 'missing' } });
    assert.equal(seed.seeded, true);
    assert.match(machineConfigWrite(file, seed, moved)[0], /written from daemon\.json/);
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
      const on = await machineConfigBefore({ ...fenced, machineConfig: 'warn' }, { machineConfig: 'enforce' }, 'm5', { file, platform: 'linux' });
      assert.equal(on.converge.held, undefined);
      assert.equal(on.converge.daemon.sandboxIdleStopMinutes, 4);
      fs.chmodSync(file, 0o666);
      const loose = await machineConfigBefore(fenced, {}, 'm5', { file, platform: 'linux' });
      assert.match(loose.converge.held ?? '', /writable by its group or others/);
    }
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

test('w6949: a write that fails is said, and leaves daemon.json alone; warn and held write nothing', () => {
  const dir = tmp('write');
  try {
    const blocker = path.join(dir, 'not-a-folder');
    fs.writeFileSync(blocker, 'x');
    const c = convergeDaemonConfig({ daemon: fenced, id: 'm5', platform: 'linux', read: { state: 'missing' } });
    const lines = machineConfigWrite(path.join(blocker, 'machine.json'), c, fenced);
    assert.match(lines[0], /^WARNING: .* was not written/);
    assert.deepEqual(machineConfigWrite(path.join(dir, 'a.json'), { ...c, mode: 'warn' }, fenced), []);
    assert.deepEqual(machineConfigWrite(path.join(dir, 'b.json'), { ...c, held: 'x' }, fenced), []);
    assert.equal(fs.existsSync(path.join(dir, 'a.json')) || fs.existsSync(path.join(dir, 'b.json')), false);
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
