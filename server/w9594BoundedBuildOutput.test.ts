import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { INSTALL_LEFTOVER_DEFAULTS, planInstallLeftovers } from './installLeftovers.ts';
import { planStaleOutput, STALE_OUTPUT_DEFAULTS } from './staleOutput.ts';
import { takeSweepModeText } from '../machine/ffuSlots.ts';
import { deadSlotCacheMode } from '../machine/slotCaches.ts';
import { FLAG_DEFAULTS, HEAL, healToStandard } from '../shared/machineStandard.ts';

const DAY = 24 * 3600_000;
const HOUR = 3600_000;

function put(file: string, mtimeMs: number, bytes = 1024): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.alloc(bytes, 0x61));
  const t = mtimeMs / 1000;
  fs.utimesSync(file, t, t);
  fs.utimesSync(path.dirname(file), t, t);
}

test('w9594: fleet cleanup rollout defaults are on and healed to on', () => {
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.ffuFirstSweepMode, 'on');
  assert.equal(INSTALL_LEFTOVER_DEFAULTS.runnerTargetMode, 'on');
  assert.equal(takeSweepModeText(undefined), 'on');
  assert.equal(takeSweepModeText('warn'), 'warn');
  assert.equal(takeSweepModeText('off'), 'off');
  assert.equal(deadSlotCacheMode(undefined), 'on');
  assert.equal(deadSlotCacheMode('warn'), 'warn');
  assert.equal(deadSlotCacheMode('off'), 'off');

  for (const k of ['ffuTakeSweepMode', 'ffuFirstSweepMode', 'deadSlotCacheMode', 'runnerTargetMode'] as const) {
    assert.equal(FLAG_DEFAULTS[k], '"on"');
    assert.ok(HEAL[k], `expected HEAL.${k}`);
    assert.equal(HEAL[k].to, 'on');
  }
  const healed = healToStandard('win32', { ffuTakeSweepMode: 'warn', ffuFirstSweepMode: 'warn', deadSlotCacheMode: 'warn', runnerTargetMode: 'off' }, { heal: true, worktrees: 0 });
  assert.equal(healed.daemon.ffuTakeSweepMode, 'on');
  assert.equal(healed.daemon.ffuFirstSweepMode, 'on');
  assert.equal(healed.daemon.deadSlotCacheMode, 'on');
  assert.equal(healed.daemon.runnerTargetMode, 'on');
});

test('w9594: planInstallLeftovers bounds player-cache beyond playerCacheKeep and skips hidden staging dirs', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w9594-pc-'));
  try {
    const now = Date.now();
    const pc = path.join(root, 'player-cache');
    for (let i = 0; i < 4; i++) {
      put(path.join(pc, `build-${i}`, 'game.bin'), now - (i + 2) * DAY);
    }
    put(path.join(pc, '.fetch-active', 'tmp.bin'), now - 10 * DAY);

    const plan = await planInstallLeftovers({
      root,
      sandboxes: [],
      tempRoots: [],
      guard: { home: root, keep: [], inUse: [] },
      settings: { ...INSTALL_LEFTOVER_DEFAULTS, playerCacheKeep: 2, playerCacheUntouchedHours: 24 },
      now,
    });
    const taken = new Map(plan.items.map((it) => [path.relative(pc, it.path), it.rule]));
    assert.equal(taken.get('build-0'), undefined);
    assert.equal(taken.get('build-1'), undefined);
    assert.equal(taken.get('build-2'), 'player-cache-old');
    assert.equal(taken.get('build-3'), 'player-cache-old');
    assert.equal(taken.get('.fetch-active'), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w9594: planInstallLeftovers bounds CARGO_HOME oldest crates > keepDays when over cap and preserves bin/config/recent', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w9594-cargo-'));
  try {
    const now = Date.now();
    const cargo = path.join(root, 'cache', 'cargo');
    const idx = 'index.crates.io-6f17d22bba15001f';
    // 3 entries of 600 KiB each (~1.8 MiB); set cap to 0.001 GB (~1.07 MiB) so oldest >14d gets pruned
    put(path.join(cargo, 'registry', 'cache', idx, 'old-crate-0.1.crate'), now - 20 * DAY, 600_000);
    put(path.join(cargo, 'registry', 'src', idx, 'old-crate-0.1', 'lib.rs'), now - 20 * DAY, 600_000);
    put(path.join(cargo, 'registry', 'cache', idx, 'fresh-crate-0.2.crate'), now - 2 * DAY, 600_000);
    put(path.join(cargo, 'bin', 'cargo-tool'), now - 60 * DAY, 1024);
    put(path.join(cargo, 'config.toml'), now - 60 * DAY, 128);

    const plan = await planInstallLeftovers({
      root,
      sandboxes: [],
      tempRoots: [],
      guard: { home: root, keep: [], inUse: [] },
      settings: { ...INSTALL_LEFTOVER_DEFAULTS, cargoHomeCapGB: 0.001, cargoHomeKeepDays: 14 },
      now,
    });
    const rules = new Map(plan.items.map((it) => [path.relative(cargo, it.path).replaceAll('\\', '/'), it.rule]));
    assert.equal(rules.get(`registry/cache/${idx}/old-crate-0.1.crate`), 'cargo-home-cap');
    assert.equal(rules.get(`registry/src/${idx}/old-crate-0.1`), 'cargo-home-cap');
    assert.equal(rules.get(`registry/cache/${idx}/fresh-crate-0.2.crate`), undefined);
    assert.equal(rules.get('bin/cargo-tool'), undefined);
    assert.equal(rules.get('config.toml'), undefined);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('w9594: planStaleOutput prunes old unattributed sandbox Builds past unattributedBuildDays while listing newer ones', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-w9594-builds-'));
  try {
    const now = Date.now();
    const sb = path.join(root, 'sandboxes', 'slot1');
    put(path.join(sb, 'Builds', 'old-oct-win64', 'game.exe'), now - 20 * DAY);
    put(path.join(sb, 'Builds', 'recent-manual-win64', 'game.exe'), now - 3 * DAY);
    put(path.join(sb, 'Builds', 'today-win64', 'game.exe'), now - 2 * HOUR);

    const plan = await planStaleOutput({
      places: [{ id: 'slot1', path: sb, kind: 'sandbox' }],
      nightlyRoots: [],
      settings: { ...STALE_OUTPUT_DEFAULTS, unattributedBuildDays: 14 },
      guard: { home: root, keep: [], inUse: [] },
      now,
    });
    const taken = new Map(plan.items.map((it) => [path.basename(it.path), it.rule]));
    const listed = new Map(plan.listed.map((it) => [path.basename(it.path), it.why]));
    assert.equal(taken.get('old-oct-win64'), 'old-unattributed-build');
    assert.equal(taken.get('recent-manual-win64'), undefined);
    assert.ok(listed.has('recent-manual-win64'));
    assert.equal(taken.get('today-win64'), undefined);
    assert.equal(listed.has('today-win64'), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
