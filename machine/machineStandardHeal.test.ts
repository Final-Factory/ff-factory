// w7745: the heal's wiring an install and an update share (scripts/worker/worker.ts machineStandardBefore), one test per
// point of the w7780 review: a test install heals nothing, the file is written from the healed daemon, a held turn-on
// writes no enforce and the next one refills the stale file, --machine-standard warn persists, and a switch lowered by its
// own flag stays lowered. The owner and writers checks are stubbed, so these run on every OS and in any temp folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { machineConfigAfter, type MachineConfig } from '../shared/machineConfig.ts';
import { readMachineConfigFile, writeMachineConfigFile } from './machineConfig.ts';
import { machineStandardBefore } from '../scripts/worker/worker.ts';

const P = 'linux' as const; // the fence is writeLock; nothing here reads the OS.
const trusted = { ownerCheck: async () => undefined, writersCheck: async () => undefined };

const withFile = async (fn: (file: string) => Promise<void>) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7745-heal-'));
  try {
    await fn(path.join(dir, 'machine.json'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
};
const fileOf = (daemon: Record<string, unknown>, portal: Record<string, unknown> = {}): MachineConfig => ({ version: 1, id: 'm9', daemon: { writeLock: true, ...daemon }, portal, holds: {} });
const run = (config: Record<string, unknown>, file: string, flags: Record<string, unknown> = {}, o: { testInstall?: boolean; ownerProblem?: string; worktrees?: number } = {}) =>
  machineStandardBefore(config, { ...(flags.machineConfig ? { machineConfig: flags.machineConfig as 'warn' | 'enforce' } : {}) }, flags, 'm9', {
    testInstall: !!o.testInstall,
    platform: P,
    worktrees: () => o.worktrees ?? 0,
    before: { file, ...trusted, ...(o.ownerProblem ? { ownerCheck: async () => o.ownerProblem } : {}) },
  });
// What the update writes: daemon.json from the converge with the run's flags over it (planUpdate), and the file from that.
const after = (daemon: Record<string, unknown>, flags: Record<string, unknown>) => ({ ...daemon, ...flags });
const writeBack = (file: string, base: MachineConfig | undefined, daemon: Record<string, unknown>) => {
  assert.ok(base, 'an enforcing run writes the file');
  writeMachineConfigFile(file, machineConfigAfter(base, daemon).config);
};
const fileDaemon = (file: string) => {
  const r = readMachineConfigFile(file);
  assert.equal(r.state, 'read');
  return (JSON.parse((r as { text: string }).text) as MachineConfig).daemon;
};

test('w7745 (w7780 review F4): a test install heals nothing and turns nothing on', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sharedLock: 'off' }));
    const config = { writeLock: true, sharedLock: 'off' };
    const r = await run(config, file, {}, { testInstall: true });
    assert.equal(r.turnedOn, false);
    assert.equal(r.mcFlags.machineConfig, undefined);
    assert.equal(r.mc.converge.daemon.sharedLock, 'off');
    assert.equal(r.mc.converge.daemon.machineConfig, undefined);
    const plain = await run(config, file);
    assert.equal(plain.mc.converge.daemon.sharedLock, 'on', 'the same run, not a test install, heals');
  });
});

test('w7745 (w7780 review point 7): under enforce the file is written from the healed daemon.json', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sharedLock: 'off', workerSsh: 'off' }));
    const r = await run({ writeLock: true, machineConfig: 'enforce', sharedLock: 'off', workerSsh: 'off' }, file);
    assert.equal(r.mc.converge.held, undefined, r.mc.converge.held ?? "");
    assert.equal(r.mc.converge.daemon.sharedLock, 'on');
    writeBack(file, r.mc.converge.base, after(r.mc.converge.daemon, {}));
    assert.equal(fileDaemon(file).sharedLock, 'on');
    assert.equal(fileDaemon(file).workerSsh, 'refuse');
    const again = await run(after(r.mc.converge.daemon, {}), file);
    assert.deepEqual(again.mc.converge.changed, [], 'the next update finds nothing to change');
  });
});

test('w7745 (w7780 review F3): a held turn-on writes no enforce, and the next update turns it on with the stale file refilled', async () => {
  await withFile(async (file) => {
    // LothDesktop's stale file: an old disk guard, and values daemon.json no longer has.
    writeMachineConfigFile(file, fileOf({ sandboxIdleStopMinutes: 99, hostRestage: 'on' }, { diskWarnGB: 15, diskCriticalGB: 10 }));
    const config = { writeLock: true, sandboxIdleStopMinutes: 5, hostRestage: 'warn' };
    const held = await run(config, file, {}, { ownerProblem: 'its owner is not the daemon\'s account' });
    assert.match(held.mc.converge.held ?? '', /owner/);
    assert.equal(held.turnedOn, false);
    assert.equal(held.mcFlags.machineConfig, undefined, 'planUpdate gets no enforce');
    assert.equal(held.mc.converge.daemon.machineConfig, undefined, 'daemon.json keeps its mode');
    assert.ok(held.lines.some((l) => /turn-on to enforce is held/.test(l)), held.lines.join('\n'));
    // The hold clears: the next update is the turn-on, so daemon.json is kept and the file's portal section is refilled.
    const next = await run(after(held.mc.converge.daemon, {}), file);
    assert.equal(next.turnedOn, true);
    assert.equal(next.mcFlags.machineConfig, 'enforce');
    assert.equal(next.mc.converge.held, undefined);
    assert.deepEqual(next.mc.converge.base?.portal, {}, 'the stale disk guard is dropped');
    assert.equal(next.mc.converge.daemon.sandboxIdleStopMinutes, 5, 'the file\'s stale value is not taken');
    assert.equal(next.mc.converge.daemon.hostRestage, 'warn', 'nor its unapproved hostRestage');
  });
});

test('w7745 (w7780 review F2): --machine-standard warn persists through the next update, and heal turns it back on', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sharedLock: 'off' }));
    const config = { writeLock: true, machineConfig: 'enforce', sharedLock: 'off' };
    const warn = await run(config, file, { machineStandard: 'warn' });
    assert.equal(warn.mc.converge.daemon.sharedLock, 'off');
    assert.equal(warn.mc.converge.daemon.machineStandard, 'warn');
    writeBack(file, warn.mc.converge.base, after(warn.mc.converge.daemon, {}));
    const plain = await run(after(warn.mc.converge.daemon, {}), file);
    assert.equal(plain.mc.converge.daemon.machineStandard, 'warn', 'kept by daemon.json and the file');
    assert.equal(plain.mc.converge.daemon.sharedLock, 'off', 'the plain update heals nothing');
    const back = await run(after(plain.mc.converge.daemon, {}), file, { machineStandard: 'heal' });
    assert.equal(back.mc.converge.daemon.sharedLock, 'on');
  });
});

test('w7745 (w7780 review F1): a healed switch lowered by its own flag stays lowered, in daemon.json and the file, until its flag gives it back', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sharedLock: 'on' }));
    const flags = { sharedLock: 'off' };
    const off = await run({ writeLock: true, machineConfig: 'enforce', sharedLock: 'on' }, file, flags);
    const d1 = after(off.mc.converge.daemon, flags);
    assert.equal(d1.sharedLock, 'off');
    assert.deepEqual(d1.machineStandardKeep, ['sharedLock']);
    writeBack(file, off.mc.converge.base, d1);
    assert.deepEqual(fileDaemon(file).machineStandardKeep, ['sharedLock'], 'the file keeps it too');
    // The next plain update: the file is acted on and the heal leaves the switch where the flag put it.
    const plain = await run(d1, file);
    assert.equal(plain.mc.converge.daemon.sharedLock, 'off');
    assert.ok(plain.lines.some((l) => /left below the standard/.test(l) && /sharedLock/.test(l)), plain.lines.join('\n'));
    // Its flag at the standard gives it back to the heal.
    const on = await run(after(plain.mc.converge.daemon, {}), file, { sharedLock: 'on' });
    assert.equal(on.mc.converge.daemon.machineStandardKeep, undefined);
  });
});

test('w7745 (w7780 review F1): --machine-config warn keeps the heal from turning the machine config on again', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({}));
    const flags = { machineConfig: 'warn' };
    const r = await run({ writeLock: true, machineConfig: 'enforce' }, file, flags);
    const d1 = after(r.mc.converge.daemon, flags);
    assert.deepEqual(d1.machineStandardKeep, ['machineConfig']);
    const next = await run(d1, file);
    assert.equal(next.turnedOn, false, 'the plain update leaves warn');
    assert.equal(next.mc.converge.mode, 'warn');
  });
});
