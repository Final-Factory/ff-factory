import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SETTABLE_KEYS, readBackSetting, setAppConfig, type SettableKey } from './appConfig.ts';
import { setVaultContext } from './vault.ts';
import { useFakeVault } from './testVault.ts';
import { portalSshMode } from './machineSsh.ts';
import type { Config } from './config.ts';

/**
 * w8245: every key set_app_config takes applies to the running server at once (SETTABLE_KEYS' comment). portalSsh wrote
 * config.json but never reached the live config, so its read-back said null until a restart, and "set it back to warn"
 * (docs/portal-ssh-key.md, the way back from an enforce that locks the portal out) needed one. This walks every settable
 * key: a key added without its live branch in setAppConfig fails here, by name.
 */

const USERS = ['ben', 'lothsahn'];
const getPath = (o: unknown, key: string): unknown => key.split('.').reduce<unknown>((v, k) => (v as Record<string, unknown> | undefined)?.[k], o);

/** A value each key accepts that differs from the empty config's. A key missing here fails the test below. */
const SAMPLES: Record<SettableKey, unknown> = {
  ownerName: 'Ben',
  'voice.vocabulary': ['Final Factory'],
  'voice.ttsVoice': 'am_adam',
  'publicGitIdentity.name': 'Final Factory',
  'publicGitIdentity.email': '1+ff@users.noreply.github.com',
  'agyCap.weeklyPercent': 70,
  'agyCap.staleMinutes': 45,
  'hostGuard.devDriveVhdx': 'D:\\dev.vhdx',
  'hostGuard.warnFreeGB': 60,
  'hostGuard.criticalFreeGB': 20,
  'hostGuard.cleanup.ageRules': [{ path: 'C:/Users/u/AppData/LocalLow/Studio/game/DeterminismAudit', olderThanDays: 14 }],
  'hostGuard.cleanup.everyMinutes': 45,
  'hostGuard.cleanup.softFreeGB': 70,
  'hostGuard.cleanup.mediaDays': 9,
  'retention.days': 45,
  'retention.delete': true,
  'retention.deleteCopies': true,
  'retention.deleteOnComputers': true,
  'retention.batchMB': 100,
  'retention.batchFiles': 50,
  'dataGuard.retainDays': 30,
  'dataGuard.pruneAtUsedPercent': 80,
  'dataGuard.deleteChats': false,
  'dataGuard.movePauseDays': 3,
  'machines.cleanup.everyMinutes': 45,
  'machines.cleanup.softFreeGB': 70,
  'machines.cleanup.steadySlotTrim': 'off',
  'machines.cleanup.rebuildableCaches': 'warn',
  'hostGuard.cleanup.staleOutput': { tempHours: 12 },
  'machines.cleanup.staleOutput': { tempHours: 12 },
  usagePollMinutes: 30,
  publicUrl: 'https://portal.example.ts.net',
  lanUrl: 'https://192.168.1.10:18790',
  trustProxy: true,
  deviceApproval: 'members',
  ownerDeviceApproval: 'enforce',
  machineLinkTailnet: 'off',
  agentAccount: 'on',
  movedAwayWorkers: 'on',
  cardReview: 'log',
  moveRescue: { default: 'warn' },
  checkoutPin: { machines: { lothdesktop: 'warn' } },
  portalSsh: { machines: { lothdesktop: 'enforce' } },
  tmpWriteFence: 'warn',
  ffuSlotFence: 'warn',
  guardErrors: 'warn',
  sessionTools: 'all',
  junctionRmFence: 'warn',
  opsReadOnlyGuard: 'off',
  lostCheckIns: 'warn',
  lightSweepLeft: 'off',
  ciQueueConflicts: 'off',
  ciQueueScale: 'off',
  ciOnceGreenFirst: 'off',
  ciDeathSpiralAlert: 'off',
  ciEarlyConflictFront: 5,
  ciFreshRecheckMax: 1,
  ciClashCheck: 'off',
  ciStaleFilesCheck: 'off',
  lightFolderCap: { machines: { lothdesktop: 20 } },
  folderSaves: 'warn',
  looseAttachments: 'on',
  privacyGuards: false,
  'claudeAccounts.dispatcher': 'pool:ben',
  'machines.githubFromVault': true,
  'machines.githubVaultOnly': true,
  'machines.activityPause.enabled': true,
  'machines.activityPause.idleMinutes': 30,
  'machines.personPlay.enabled': false,
  'machines.personPlay.graceMinutes': 20,
  'machines.personPlay.who': 'lothsahn',
  'vault.unattributed.intake': 'ben',
  'vault.unattributed.ffbox': 'ben',
  'vault.unattributed.nightly': 'ben',
  'vault.pool.sessionHoldPercent': 80,
  'vault.pool.onePerWeeklyPercent': 70,
  'vault.pool.retireWeeklyPercent': 95,
  'vault.pool.reservePerDayPercent': 5,
  'vault.pool.reserveSessionPercent': 5,
  'vault.pool.dispatcherStopPercent': 97,
  'vault.pool.nearResetHours': 6,
  'vault.pool.nearResetFloorTokens': 5,
  'vault.pool.resetOffsetHours': 12,
  'vault.pool.weeklyCapPercent': { 'vault-ben-1': 90 },
  systemPayer: 'ben',
  'attachments.maxMB': 50,
  'attachments.retentionDays': 10,
  'attachments.maxPerMessage': 12,
  'providers.ffbox.enabled': true,
  'providers.ffbox.token': 'secret', // write-only: never read back, so not walked below
  'providers.ffbox.devRequests': { enabled: true },
  'intake.ffbox': { enabled: true },
  'intake.reviewers': ['ben'],
  'intake.bugThreads.coverage.file': false,
  'intake.nightly.enabled': true,
  'intake.nightly.run': { enabled: true },
  'intake.nightly.review': { enabled: true },
  'intake.nightly.autoApprove': { enabled: true, maxPerDay: 2 },
  'intake.nightly.steamPair': 'warn',
  'masterBatch.enabled': true,
  'masterBatch.autoApprove': { enabled: true, maxPerDay: 2 },
  gameReview: { 'Final-Factory/FinalFactory': { mode: 'on', exempt: { desync: false } } },
  'autoDeploy.enabled': false,
  'live.enabled': true,
  'live.idleCloseMinutes': 30,
  'timing.unavailableIdleMinutes': 20,
  'timing.unavailableBusyMinutes': 40,
  'placement.prefer': ['beast'],
  'placement.avoid': { m3: 'ben: testing' },
  'placement.hold': { m3: 'ben: testing' },
  'placement.live': ['m5'],
  'placement.build': ['m5'],
  'placement.minPriority': { m3: 'high' },
  'placement.spillAtPercent': 80,
  'placement.exclusions': 'enforce',
  'placement.grouping': 'off',
  'placement.openPrLimit': { 'Final-Factory/ffu': 30 },
  'placement.openPrAdjust': { 'Final-Factory/ffu': { mode: 'on', floor: 20, ceiling: 50 } },
  'placement.raiseBlockers': 'off',
  'orchestrator.compactAtTokens': 200000,
  'orchestrator.compactAtTurnUsd': 5,
  'orchestrator.compactIdleSeconds': 300,
  'orchestrator.compactHardAtTokens': 400000,
  'worker.compactAtTokens': 200000,
  'worker.compactBeforeWaitTokens': 150000,
  'worker.compactPilotPercent': 50,
  'worker.earlyCompactPilotPercent': 50,
  'worker.earlyCompactAtTokens': 120000,
  'worker.earlyCompactMidTurnTokens': 150000,
  'worker.readChainPilotPercent': 50,
  'worker.mergeOnGreenPilotPercent': 50,
  'worker.freshAfterMergePilotPercent': 50,
  'worker.effort': 'high',
  'orchestrator.filingsPerMessage': 7,
  'orchestrator.followUpsPerMessage': 7,
  'orchestrator.messagesPerPerson': 7,
  'orchestrator.timerFilingsPerMessage': { ben: 9 },
  'orchestrator.quietChat': { ben: true },
  'orchestrator.routineModel': 'sonnet',
  'orchestrator.routineAfterMinutes': 30,
  'orchestrator.gemini': 'neon',
  'orchestrator.moveContext': 'resume',
  'orchestrator.agySignIn': 'agy-ben',
  'orchestrator.autoDispatch': 'live',
};

/** Keys that take a machine id (they are kept per machine). */
const PER_MACHINE = (k: SettableKey) => k === 'machines.githubFromVault' || k === 'machines.githubVaultOnly' || k.startsWith('machines.activityPause.') || k.startsWith('machines.personPlay.') || (k.startsWith('machines.cleanup.') && k !== 'machines.cleanup.staleOutput');

const freshConfig = () => ({ voice: { vocabulary: [], ttsVoice: 'af_heart', device: 'auto' }, hostGuard: { cleanup: {} }, protectedPaths: ['C:/live/game'], sandboxRoot: 'F:/ffsb', standingRoot: 'F:/ffsb/_agents', dataDir: 'C:/app/data', repo: { basePath: 'C:/ffsb/_base' }, worker: {}, orchestrator: {} }) as unknown as Config;

test('w8245: every settable key reads back, from the running config, the value set_app_config just wrote (no restart)', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appcfg-live-'));
  t.after(() => {
    setVaultContext(undefined);
    fs.rmSync(dir, { recursive: true, force: true });
  });
  useFakeVault({ vault: { hasClaudeFor: (p: string) => USERS.includes(p.toLowerCase()), claudeByName: () => true } as never });
  assert.deepEqual(SETTABLE_KEYS.filter((k) => !(k in SAMPLES)), [], 'a settable key with no sample here: add one');
  const notLive: string[] = [];
  const refused: string[] = [];
  const nullNotLive: string[] = [];
  for (const key of SETTABLE_KEYS) {
    if (key === 'providers.ffbox.token') continue;
    const file = path.join(dir, `${key}.json`);
    fs.writeFileSync(file, JSON.stringify({ port: 8790 }, null, 2));
    const cfg = freshConfig();
    let after: unknown;
    try {
      after = setAppConfig(file, cfg, key, SAMPLES[key], { users: USERS, ...(PER_MACHINE(key) ? { machine: 'm3' } : {}) }).after;
    } catch (e) {
      refused.push(`${key}: ${(e as Error).message.slice(0, 200)}`);
      continue;
    }
    assert.notEqual(after, undefined, `${key}: the sample was stored as nothing`);
    if (!readBackSetting(cfg, key, after).ok) notLive.push(key);
    // null (the way back for most keys) must leave the running config too: readBackSetting passes any removal, so look.
    setAppConfig(file, cfg, key, null, { users: USERS, ...(PER_MACHINE(key) ? { machine: 'm3' } : {}) });
    if (JSON.stringify(getPath(cfg, key)) === JSON.stringify(after)) nullNotLive.push(key);
  }
  assert.deepEqual(refused, [], 'a sample was refused: fix the sample');
  assert.deepEqual(notLive, [], 'written to config.json but not applied to the running config (no live branch in setAppConfig)');
  assert.deepEqual(nullNotLive, [], 'null written to config.json, but the running config kept the old value');
});

test('w8245: portalSsh applies live, and "warn" or null (the way back from enforce) does too, with no restart', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appcfg-ssh-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify({ port: 8790 }, null, 2));
  const cfg = freshConfig();
  const set = (v: unknown) => readBackSetting(cfg, 'portalSsh', setAppConfig(file, cfg, 'portalSsh', v).after);

  assert.deepEqual(set({ machines: { lothdesktop: 'enforce' } }), { live: { machines: { lothdesktop: 'enforce' } }, ok: true });
  assert.equal(portalSshMode(cfg.portalSsh, 'lothdesktop'), 'enforce');
  assert.deepEqual(set({ machines: { lothdesktop: 'warn' } }), { live: { machines: { lothdesktop: 'warn' } }, ok: true });
  assert.equal(portalSshMode(cfg.portalSsh, 'lothdesktop'), 'warn');
  set({ machines: { lothdesktop: 'enforce' } });
  set(null);
  assert.equal(cfg.portalSsh, undefined);
  assert.equal(portalSshMode(cfg.portalSsh, 'lothdesktop'), 'warn');
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).portalSsh, undefined);
});
