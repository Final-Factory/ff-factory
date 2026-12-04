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
import { machineConfigWrite, machineStandardBefore, recordWayBack, refillTurnOnPortal } from '../scripts/worker/worker.ts';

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
    assert.equal(next.mc.converge.daemon.hostRestage, 'on', 'hostRestage comes from the heal (lothsahn, 2026-12-03), not the stale file');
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

test('w7745 (w7783 review 1): a turn-on empties the stale portal section before the restart, and the real write keeps it empty', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sharedLock: 'off' }, { diskWarnGB: 15, diskCriticalGB: 10 }));
    const r = await run({ writeLock: true, sharedLock: 'off' }, file);
    assert.equal(r.turnedOn, true);
    // Before planUpdate restarts the daemon in enforce, the file on disk reports no stale disk guard to the portal.
    assert.deepEqual((JSON.parse((readMachineConfigFile(file) as { text: string }).text) as MachineConfig).portal, {}, 'emptied before the restart');
    assert.ok(r.lines.some((l) => /old portal section \(diskCriticalGB, diskWarnGB\) is emptied/.test(l)), r.lines.join('\n'));
    // The update's own write after the daemon is online (machineConfigWrite, not a test helper).
    const out = await machineConfigWrite(file, r.mc.converge, after(r.mc.converge.daemon, r.mcFlags), { ...trusted, repair: async () => [] });
    assert.ok(out.some((l) => /written from daemon\.json/.test(l)), out.join('\n'));
    const f = JSON.parse((readMachineConfigFile(file) as { text: string }).text) as MachineConfig;
    assert.deepEqual(f.portal, {}, 'the stale disk guard does not come back');
    assert.equal(f.daemon.machineConfig, undefined);
    assert.equal(f.daemon.sharedLock, 'on');
  });
});

test('w7745 (w7783 review 1): a portal value the restarted daemon writes during the update is kept by the write', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({}, { diskWarnGB: 15 }));
    const r = await run({ writeLock: true }, file);
    assert.equal(r.turnedOn, true);
    // The restarted daemon writes the portal's value of today into the file (toFile).
    const mid = JSON.parse((readMachineConfigFile(file) as { text: string }).text) as MachineConfig;
    writeMachineConfigFile(file, { ...mid, portal: { diskWarnGB: 40 } });
    await machineConfigWrite(file, r.mc.converge, after(r.mc.converge.daemon, r.mcFlags), { ...trusted, repair: async () => [] });
    assert.deepEqual((JSON.parse((readMachineConfigFile(file) as { text: string }).text) as MachineConfig).portal, { diskWarnGB: 40 });
  });
});

test('w7745 (w7783 review 1): an explicit --machine-config enforce turn-on refills too', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({}, { diskWarnGB: 15, diskCriticalGB: 10 }));
    const r = await run({ writeLock: true, machineStandard: 'warn' }, file, { machineConfig: 'enforce' });
    assert.equal(r.mc.converge.held, undefined, r.mc.converge.held ?? '');
    assert.ok(r.mc.converge.adopted);
    assert.deepEqual((JSON.parse((readMachineConfigFile(file) as { text: string }).text) as MachineConfig).portal, {});
  });
});

test('w7745 (w7783 review 1): a turn-on whose stale portal section cannot be emptied is held, and writes no enforce', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({}, { diskWarnGB: 15 }));
    fs.chmodSync(path.dirname(file), 0o555);
    try {
      const r = await run({ writeLock: true }, file);
      assert.equal(r.turnedOn, false);
      assert.equal(r.mcFlags.machineConfig, undefined);
      assert.equal(r.mc.converge.daemon.machineConfig, undefined);
      assert.match(r.mc.converge.held ?? '', /could not be emptied/);
      assert.deepEqual(await machineConfigWrite(file, r.mc.converge, after(r.mc.converge.daemon, r.mcFlags), { ...trusted, repair: async () => [] }), []);
      const e = await run({ writeLock: true, machineStandard: 'warn' }, file, { machineConfig: 'enforce' });
      assert.equal(e.mcFlags.machineConfig, undefined, 'an explicit turn-on is held too');
      assert.equal(e.mc.converge.daemon.machineConfig, undefined);
    } finally {
      fs.chmodSync(path.dirname(file), 0o755);
    }
  });
});

test('w7745 (w7783 review 2): runnerPlace and workerIntegrityLockGameData lowered by their own flags stay lowered', async () => {
  for (const [platform, key, low] of [['linux', 'runnerPlace', 'warn'], ['win32', 'workerIntegrityLockGameData', false]] as const) {
    await withFile(async (file) => {
      writeMachineConfigFile(file, fileOf({}));
      const flags = { [key]: low };
      const r = await machineStandardBefore({ writeLock: true, machineConfig: 'enforce' }, {}, flags, 'm9', { testInstall: false, platform, worktrees: () => 0, before: { file, platform: 'linux', ...trusted } });
      const d1 = after(r.mc.converge.daemon, flags);
      assert.deepEqual(d1.machineStandardKeep, [key], key);
      writeBack(file, r.mc.converge.base, d1);
      const plain = await machineStandardBefore(d1, {}, {}, 'm9', { testInstall: false, platform, worktrees: () => 0, before: { file, platform: 'linux', ...trusted } });
      assert.equal(plain.mc.converge.daemon[key], low, `${key} stays where its flag put it`);
    });
  }
});

const fresh = (file: string, flags: Record<string, unknown> = {}) =>
  machineStandardBefore({ writeLock: true }, {}, flags, 'm9', { testInstall: false, platform: P, worktrees: () => 0, before: { file, ...trusted }, fresh: true, install: { mode: undefined } });
const textOf = (file: string) => (readMachineConfigFile(file) as { text: string }).text;

test('w7745 (w7785 review 1): a fresh install over a file that says machineStandard warn turns nothing on and leaves the file as it is', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ machineStandard: 'warn', machineStandardKeep: ['sharedLock'], sharedLock: 'off', sandboxIdleStopMinutes: 7 }));
    const before = textOf(file);
    const r = await fresh(file);
    assert.equal(r.turnedOn, false);
    assert.equal(r.mc.converge.mode, 'warn');
    assert.deepEqual(await machineConfigWrite(file, r.mc.converge, after(r.mc.converge.daemon, r.mcFlags), { ...trusted, repair: async () => [] }), []);
    assert.equal(textOf(file), before, 'the file, its way back and its choices, untouched');
  });
});

test('w7745 (w7785 review 1): a fresh install over a file that remembers machineConfig warn stays warn', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ machineStandardKeep: ['machineConfig'] }));
    const r = await fresh(file);
    assert.equal(r.turnedOn, false);
    assert.equal(r.mc.converge.mode, 'warn');
  });
});

test('w7745 (w7785 review 1): a fresh install over a file for this machine rebuilds from it (w7001), never overwrites it', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ machineStandardKeep: ['sharedLock'], sharedLock: 'off', workerSsh: 'off', sandboxIdleStopMinutes: 7 }));
    const r = await fresh(file);
    assert.equal(r.mc.converge.held, undefined, r.mc.converge.held ?? '');
    assert.equal(r.mc.converge.adopted, undefined, 'not the w7003 turn-on');
    const d = r.mc.converge.daemon;
    assert.equal(d.sandboxIdleStopMinutes, 7, 'the file\'s own choice is taken');
    assert.equal(d.sharedLock, 'off', 'the remembered lowering is kept');
    assert.equal(d.workerSsh, 'refuse', 'the rest is healed');
    await machineConfigWrite(file, r.mc.converge, after(d, r.mcFlags), { ...trusted, repair: async () => [] });
    const f = JSON.parse(textOf(file)) as MachineConfig;
    assert.equal(f.daemon.sandboxIdleStopMinutes, 7);
    assert.deepEqual(f.daemon.machineStandardKeep, ['sharedLock']);
    assert.equal(f.daemon.sharedLock, 'off');
  });
});

test('w7745 (w7785 review 1): a fresh install with no file seeds one, as before', async () => {
  await withFile(async (file) => {
    const r = await fresh(file);
    assert.equal(r.turnedOn, true);
    assert.equal(r.mc.converge.seeded, true);
    assert.equal(r.mc.converge.daemon.sharedLock, 'on');
  });
});

test('w7745 (w7785 review 2): the refill gives the file back to the daemon\'s user on Windows, and a give that fails holds the turn-on', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({}, { diskWarnGB: 15 }));
    const calls: unknown[][] = [];
    const ok = await refillTurnOnPortal(file, { owner: 'BOX\\daemonuser', platform: 'win32', give: async (...a) => (calls.push(a), []) });
    assert.equal(ok.failed, undefined);
    assert.deepEqual(calls, [[file, 'BOX\\daemonuser', 'win32']]);
    writeMachineConfigFile(file, fileOf({}, { diskWarnGB: 15 }));
    const bad = await refillTurnOnPortal(file, { owner: 'BOX\\daemonuser', platform: 'win32', give: async () => ['it could not be given to BOX\\daemonuser (access denied)'] });
    assert.match(bad.failed ?? '', /could not be given/);
  });
});

test('w7745 (w7788 review 1): a fresh install that turns enforce on over a stale file empties its portal section, and the real write keeps it empty', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sandboxIdleStopMinutes: 7 }, { diskWarnGB: 15, diskCriticalGB: 10 }));
    const r = await fresh(file);
    assert.equal(r.turnedOn, true);
    assert.equal(r.mc.converge.adopted, undefined, 'the w7001 rebuild');
    assert.deepEqual((JSON.parse(textOf(file)) as MachineConfig).portal, {}, 'emptied before the daemon restarts');
    assert.ok(r.lines.some((l) => /old portal section \(diskCriticalGB, diskWarnGB\) is emptied/.test(l)), r.lines.join('\n'));
    await machineConfigWrite(file, r.mc.converge, after(r.mc.converge.daemon, r.mcFlags), { ...trusted, repair: async () => [] });
    const f = JSON.parse(textOf(file)) as MachineConfig;
    assert.deepEqual(f.portal, {}, 'the stale disk guard does not come back');
    assert.equal(f.daemon.sandboxIdleStopMinutes, 7, 'the rebuild still takes the file\'s own choices');
  });
});

test('w7745 (w7788 review 1): a fresh install whose stale portal section cannot be emptied takes nothing from the file and writes no enforce', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sandboxIdleStopMinutes: 7 }, { diskWarnGB: 15 }));
    fs.chmodSync(path.dirname(file), 0o555);
    try {
      const r = await fresh(file);
      assert.equal(r.turnedOn, false);
      assert.equal(r.mcFlags.machineConfig, undefined);
      assert.match(r.mc.converge.held ?? '', /could not be emptied/);
      assert.equal(r.mc.converge.daemon.machineConfig, undefined);
      assert.equal(r.mc.converge.daemon.sandboxIdleStopMinutes, undefined, 'nothing taken from a file that is held');
    } finally {
      fs.chmodSync(path.dirname(file), 0o755);
    }
  });
});

test('w7745 (w7788 review 2): a --machine-config warn lowering is recorded in the file, so a later fresh install stays warn', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({}));
    const flags = { machineConfig: 'warn' };
    const r = await run({ writeLock: true, machineConfig: 'enforce' }, file, flags);
    assert.deepEqual(fileDaemon(file).machineStandardKeep, ['machineConfig'], 'warn writes nothing else, so the way back is written now');
    assert.ok(r.lines.some((l) => /records the way back/.test(l)), r.lines.join('\n'));
    // A machine rebuilt later: no daemon.json carried.
    const f = await fresh(file);
    assert.equal(f.turnedOn, false);
    assert.equal(f.mc.converge.mode, 'warn');
    assert.deepEqual(f.mc.converge.daemon.machineStandardKeep, ['machineConfig'], 'and the new daemon.json carries it, for the next plain update');
    const next = await run(f.mc.converge.daemon, file);
    assert.equal(next.turnedOn, false);
  });
});

test('w7745 (w7788 review 2): --machine-standard warn on a warn machine is recorded in the file too, and heal gives it back', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sharedLock: 'off' }));
    const r = await run({ writeLock: true, machineStandard: 'warn', sharedLock: 'off' }, file, { machineStandard: 'warn' });
    assert.equal(r.turnedOn, false);
    assert.equal(fileDaemon(file).machineStandard, 'warn');
    assert.equal(fileDaemon(file).sharedLock, 'off', 'the rest of the file is left as it is');
    assert.equal((await fresh(file)).turnedOn, false);
    const back = await fresh(file, { machineStandard: 'heal' });
    assert.equal(back.turnedOn, true, 'its own flag still wins on a fresh install');
  });
});

test('w7745 (w7795 review 1): the way back is never written into a file whose owner or writers are not trusted', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ unityPath: '/planted/Unity' }));
    const before = textOf(file);
    let owners = 0;
    const r = await machineStandardBefore({ writeLock: true, machineConfig: 'enforce' }, { machineConfig: 'warn' }, { machineConfig: 'warn' }, 'm9', {
      testInstall: false,
      platform: P,
      worktrees: () => 0,
      before: { file, ...trusted, ownerCheck: async () => (owners++, 'owned by another account') },
    });
    assert.ok(owners > 0, 'the owner is checked before the write, in warn too');
    assert.equal(textOf(file), before, 'the file is left as it is');
    assert.ok(r.lines.some((l) => /WARNING: .*not trusted \(owned by another account\), so the way back is not recorded/.test(l)), r.lines.join('\n'));
    let gave = 0;
    const w = await recordWayBack(file, 'm9', { machineStandardKeep: ['machineConfig'] }, { platform: P, give: async () => (gave++, []), ownerCheck: async () => undefined, writersCheck: async () => 'BUILTIN\\Users may write it' });
    assert.match(w ?? '', /not trusted \(BUILTIN\\Users may write it\)/);
    assert.equal(textOf(file), before, 'nor when another account may write it');
    assert.equal(gave, 0, 'and it is not given to the daemon\'s user');
    const ok = await recordWayBack(file, 'm9', { machineStandardKeep: ['machineConfig'] }, { platform: P, give: async () => (gave++, []), ...trusted });
    assert.match(ok ?? '', /records the way back/, 'a trusted file is written');
    assert.equal(gave, 1);
  });
});

// An install with --machine-config enforce: the flag is in its config already (installMachineConfig's plain); carry: a reinstall's daemon.json.
const freshEnforce = (file: string, carry?: Record<string, unknown>) =>
  machineStandardBefore({ writeLock: true, ...(carry ?? {}), machineConfig: 'enforce' }, { machineConfig: 'enforce' }, { machineConfig: 'enforce' }, 'm9', { testInstall: false, platform: P, worktrees: () => 0, before: { file, ...trusted }, fresh: !carry, install: { mode: carry?.machineConfig } });

test('w7745 (w7795 review 2): a fresh install with an explicit --machine-config enforce empties the stale portal section too', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sandboxIdleStopMinutes: 7 }, { diskWarnGB: 15, diskCriticalGB: 10 }));
    const r = await freshEnforce(file);
    assert.equal(r.mc.converge.mode, 'enforce');
    assert.equal(r.mc.converge.held, undefined);
    assert.deepEqual((JSON.parse(textOf(file)) as MachineConfig).portal, {}, 'emptied before the daemon restarts');
    assert.ok(r.lines.some((l) => /old portal section \(diskCriticalGB, diskWarnGB\) is emptied/.test(l)), r.lines.join('\n'));
    await machineConfigWrite(file, r.mc.converge, after(r.mc.converge.daemon, r.mcFlags), { ...trusted, repair: async () => [] });
    const f = JSON.parse(textOf(file)) as MachineConfig;
    assert.deepEqual(f.portal, {}, 'the stale disk guard does not come back');
    assert.equal(f.daemon.sandboxIdleStopMinutes, 7, 'the rebuild still takes the file\'s own choices');
  });
});

test('w7745 (w7795 review 2): that fresh install, its stale portal section not emptied, takes nothing from the file and writes no enforce', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sandboxIdleStopMinutes: 7 }, { diskWarnGB: 15 }));
    fs.chmodSync(path.dirname(file), 0o555);
    try {
      const r = await freshEnforce(file);
      assert.match(r.mc.converge.held ?? '', /could not be emptied/);
      assert.equal(r.mcFlags.machineConfig, undefined);
      assert.equal(r.mc.converge.daemon.machineConfig, undefined);
      assert.equal(r.mc.converge.daemon.sandboxIdleStopMinutes, undefined, 'nothing taken from a file that is held');
      assert.ok(r.lines.some((l) => /stays warn: the turn-on to enforce is held/.test(l)), r.lines.join('\n'));
    } finally {
      fs.chmodSync(path.dirname(file), 0o755);
    }
  });
});

test('w7745 (w7800 review 3): a reinstall whose carried daemon.json is warn, with --machine-config enforce, empties the stale portal section too', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ sandboxIdleStopMinutes: 7 }, { diskWarnGB: 15, diskCriticalGB: 10 }));
    const r = await freshEnforce(file, { machineConfig: 'warn' });
    assert.equal(r.mc.converge.mode, 'enforce');
    assert.deepEqual((JSON.parse(textOf(file)) as MachineConfig).portal, {}, 'emptied before the daemon restarts');
    // A reinstall already on enforce: the file's portal section is live, not stale, and is left as it is.
    writeMachineConfigFile(file, fileOf({}, { diskWarnGB: 15 }));
    await freshEnforce(file, { machineConfig: 'enforce' });
    assert.deepEqual((JSON.parse(textOf(file)) as MachineConfig).portal, { diskWarnGB: 15 });
  });
});

test('w7745 (w7800 review 1, w7826 review 1): a fresh install reads its way back from exactly the files the rebuild acts on', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ machineStandard: 'warn', machineStandardKeep: ['machineConfig', 'workerSsh'] }));
    const install = (before: Record<string, unknown>, config: Record<string, unknown> = {}) =>
      machineStandardBefore({ writeLock: true, ...config }, {}, {}, 'm9', { testInstall: false, platform: P, worktrees: () => 0, before: { file, ...trusted, repair: async () => [], ...before }, fresh: true, install: { mode: undefined } });
    const planted = async () => 'planted by another account';
    // Its owner not trusted: nothing read, and the heal's turn-on is held by the same check.
    const owner = await install({ ownerCheck: planted });
    assert.equal(owner.mc.converge.daemon.machineStandard, undefined, 'the planted warn is not taken into daemon.json');
    assert.equal(owner.mc.converge.daemon.machineStandardKeep, undefined, 'nor the planted keep list');
    assert.match(owner.mc.converge.held ?? '', /planted/);
    // Others may write it, machineConfigWriters enforce: not read either, and the rebuild is held for the writers.
    const enforced = await install({ writersCheck: planted }, { machineConfigWriters: 'enforce' });
    assert.equal(enforced.mc.converge.daemon.machineStandard, undefined);
    assert.equal(enforced.mc.converge.daemon.machineStandardKeep, undefined);
    assert.ok(enforced.mc.converge.held, 'held for its writers');
    assert.equal(enforced.mcFlags.machineConfig, undefined, 'and no enforce written');
    // Others may write it, machineConfigWriters warn (the default): the converge acts on such a file (w7076: said, not
    // held), so its way back is read as well, and a recorded warn keeps the install on warn instead of being overridden.
    const warned = await install({ writersCheck: planted });
    assert.equal(warned.turnedOn, false, 'the recorded warn is kept');
    assert.equal(warned.mc.converge.mode, 'warn');
    assert.equal(warned.mc.converge.daemon.machineStandard, 'warn');
    assert.deepEqual((JSON.parse(textOf(file)) as MachineConfig).portal, {}, 'the file is left as it is');
    assert.equal((await fresh(file)).turnedOn, false, 'the same file, trusted, keeps the install on warn');
  });
});

test('w7745 (w7841 review 1): under machineConfigWriters enforce a fresh install repairs the writers before it reads the way back, as the rebuild does', async () => {
  await withFile(async (file) => {
    writeMachineConfigFile(file, fileOf({ machineStandard: 'warn', machineStandardKeep: ['machineConfig', 'workerSsh'] }));
    let repaired = 0;
    // Others may write it until the repair runs; the repair clears it, as repairMachineConfigWriters does a repairable file.
    const writersCheck = async () => (repaired ? undefined : 'writable by Everyone');
    const repair = async () => {
      repaired++;
      return ['Everyone'];
    };
    const r = await machineStandardBefore({ writeLock: true, machineConfigWriters: 'enforce' }, {}, {}, 'm9', { testInstall: false, platform: P, worktrees: () => 0, before: { file, ...trusted, writersCheck, repair }, fresh: true, install: { mode: undefined } });
    assert.ok(repaired >= 1, 'the repair ran');
    assert.equal(r.turnedOn, false, 'the recorded warn, read after the repair, keeps the install on warn');
    assert.equal(r.mc.converge.mode, 'warn');
    assert.equal(r.mc.converge.daemon.machineStandard, 'warn');
    assert.deepEqual(r.mc.converge.daemon.machineStandardKeep, ['machineConfig', 'workerSsh']);
    assert.notEqual(r.mcFlags.machineConfig, 'enforce', 'no enforce written');
  });
});
