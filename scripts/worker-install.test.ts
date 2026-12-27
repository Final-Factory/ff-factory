// w513: the worker install, uninstall and migration (scripts/worker/; docs/worker-install.md). The end-to-end runs
// against a throwaway portal (scripts/worker/test/) are in the runbook; these cover the decisions and the git move.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { readToken, rootEnv, withRootDefaults } from '../machine/daemon.ts';
import { workerToolCacheEnv } from '../machine/sharedCaches.ts';
import { macControlScript, macLabel, macProbeScript, macReloadLines, plist } from '../server/machineDeploy.ts';
import { installScript, taskName, taskXml, uninstallScript } from '../server/machineDeployWin.ts';
import { adoptLayout, leaveRoot, poolSettingsOf } from '../server/machines.ts';
import type { Machine } from '../shared/types.ts';
import { carryExclude, claudeSlug, plan, rehome, sameVolume, stopOldScript, type OldLayout } from './worker/migrate.ts';
import { cloneRepo, credentialId, daemonJson, mergePath, planUpdate, plistPathOf, settingsDiff, update, updateVerdict, withPlistPath, withStandardPaths, gitVersion, holdRedeploys, layoutOf, writeMacSlotConfig, nightlyTaskProblem, playerFolders, supervisorProblems, parseWinSupervisorFacts, supervisorSeen, winSupervisorScript, syncPlayerFolders, noteOutside, parseArgs, preflightProblems, preflightWarnings, portalSha, CELL_URL, removeSlotsPointer, writeSlotsPointer, installOnlyGroups, whoami, type Facts, type InstallOptions, type Manifest } from './worker/worker.ts';
import { slotsPointer } from '../machine/unitySlots.ts';
import { tmpDir } from '../server/testTmp.ts';
import { adminFromProbe, authorizeIn, authorizedKeysFile, fetchPortalKey, inAdministrators, keyBlob, parseKeyscan, registerSsh, revokeIn, fromOf, tailnetNameOf, withAuthorizedKey, withStrictKey, withoutAuthorizedKey } from './worker/portalSsh.ts';
import { healKeep } from '../shared/machineStandard.ts';
import { projectRulesFlag, applyRustBuildJobs, rustBuildJobsFlag, healExplicit, applyRunnerPlace, applyWorkerIntegrityLockGameData, integrityLockGameDataFlag, applyWorkerTranscriptLabels, transcriptLabelsFlag, runnerPlaceFlag, applyDaemonTmpdirSetting, daemonTmpdirFlag, applyToolsDiskLock, toolsDiskLockFlag, applyWinCiFirst, winCiFirstFlag, applyRunnerPriority, runnerPriorityFlag, applyHostRestage, hostRestageFlag, applyRunnerEnvHeal, runnerEnvHealFlag, applyWorkerSsh, workerSshFlag, applyLongRuns, longRunsFlag, applyLiveRunGuard, liveRunGuardFlag, applyWorkerIsolation, workerIsolationFlag, applyReadLog, applySlotFence, applyOwnTemp, ownTempFlag, applySandboxRootLock, sandboxRootLockFlag, applyFfuSlotsLock, ffuSlotsLockFlag, applySlotClaudeHome, applyFfuSlotLease, ffuSlotLeaseFlag, applyFfuCacheShare, ffuCacheShareFlag, applySweepModes, sweepModeFlag, applyHelperHeal, helperHealFlag, readLogFlag, slotFenceFlag, slotClaudeHomeFlag, applyEditorGitPackages, editorGitPackagesFlag, applyEditorTmpdir, applyEditorFence, applyWorkerPrefFence, editorFenceFlag, workerPrefFenceFlag, applyMediumAgentFolders, applyPathFence, applyStoreLock, applyUpdateLock, applySharedLock, applyTranscriptLock, applyWorkerCaps, applyWorkerFence, dropStaleSlotsNote, cloneEnv, keepRepoAuth, repoIsPrivate, rootState, devDriveFailure, editorTmpdirFlag, exec, main, manifestFor, mediumAgentFoldersFlag, pathFenceFlag, runElevatedSteps, storeLockFlag, updateLockFlag, sharedLockFlag, transcriptLockFlag, workerCapsFlag, workerFenceFlag, workerFenceLine } from './worker/worker.ts';

const TOKEN = `ffm_lothdesktop_${'A'.repeat(43)}`;
const OPTS = { root: 'D:\\work\\ffw', portalUrl: 'https://portal.example', maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2 };
const GOOD: Facts = {
  platform: 'win32',
  elevated: false,
  nodeVersion: 'v22.17.1',
  git: [2, 50],
  gitLfs: true,
  claude: 'C:\\Users\\l\\.local\\bin\\claude.exe',
  rootState: 'missing',
  rootParentExists: true,
  freeGB: 81,
  portal: { ok: true, me: { id: 'lothdesktop', online: false, agents: [], sandboxes: [] } },
  credentialId: 'lothdesktop',
  loggedOn: true,
};

test('w8913: an update of a project behind the hub reads the commit of the hub, not the /api of the project (a login)', async () => {
  const asked: string[] = [];
  const fetcher = (async (u: string) => {
    asked.push(u);
    return new Response(JSON.stringify({ sha: 'df274a4', commit: 'df274a4121a24a42b0e9f554b2430284977d4971' }), { status: 200 });
  }) as unknown as typeof fetch;
  assert.equal(await portalSha('https://fff.tailedfcad.ts.net/p/left-to-solve', fetcher), 'df274a4121a24a42b0e9f554b2430284977d4971');
  assert.equal(await portalSha('http://127.0.0.1:8893', fetcher), 'df274a4121a24a42b0e9f554b2430284977d4971');
  assert.deepEqual(asked, ['https://fff.tailedfcad.ts.net/api/health', 'http://127.0.0.1:8893/api/health']);
  assert.equal(CELL_URL.exec('https://fff.tailedfcad.ts.net/p/lens-scout')?.[1], 'https://fff.tailedfcad.ts.net');
  assert.equal(CELL_URL.test('https://fff.tailedfcad.ts.net/p/lens-scout/api'), false);
});

test('worker install: the command line, the credential and git versions', () => {
  assert.deepEqual(parseArgs(['install', '--root', 'D:\\ffw', '--no-firewall', '--slots', '4']), { cmd: 'install', opts: { root: 'D:\\ffw', slots: '4' }, flags: new Set(['no-firewall']) });
  assert.throws(() => parseArgs(['install', 'stray']), /unexpected argument "stray"/);
  assert.equal(credentialId(TOKEN), 'lothdesktop');
  assert.equal(credentialId(`  ${TOKEN}\n`), 'lothdesktop');
  assert.equal(credentialId('ffm_x_short'), undefined);
  assert.equal(credentialId('sk-ant-oat01-whatever'), undefined);
  assert.deepEqual(gitVersion('git version 2.45.1.windows.1'), [2, 45]);
  assert.deepEqual(gitVersion('git version 2.50.1 (Apple Git-155)'), [2, 50]);
  assert.equal(gitVersion('not git'), undefined);
});

test('worker install: every missing prerequisite is named before anything changes', () => {
  assert.deepEqual(preflightProblems(GOOD, OPTS), []);
  const bad = (f: Partial<Facts>, o: Partial<typeof OPTS> = {}) => preflightProblems({ ...GOOD, ...f }, { ...OPTS, ...o }).join('\n');
  assert.match(bad({ elevated: true }), /not administrator/);
  assert.deepEqual(preflightProblems({ ...GOOD, elevated: true }, { ...OPTS, owner: 'Lothsahn' }), [], 'an elevated run that gives its files to the user (--owner)');
  assert.match(bad({ git: [2, 45] }), /git 2\.45 is too old: 2\.48 or newer.*winget upgrade --id Git\.Git/);
  assert.match(bad({ git: undefined }), /git is missing.*winget install --id Git\.Git/);
  assert.match(bad({ platform: 'darwin', git: [2, 46] }), /brew upgrade git/);
  // Linux (biscuit): installs, with apt's hints.
  const lin = { platform: 'linux' as const, claude: '/home/u/.local/bin/claude' };
  assert.deepEqual(preflightProblems({ ...GOOD, ...lin }, { ...OPTS, root: '/home/u/ffw' }), []);
  assert.match(bad({ ...lin, git: [2, 43] }, { root: '/home/u/ffw' }), /ppa:git-core\/ppa/);
  assert.match(bad({ ...lin, gitLfs: false }, { root: '/home/u/ffw' }), /sudo apt install git-lfs/);
  assert.match(bad({ platform: 'freebsd' }), /installs on Windows, macOS and Linux, not freebsd/);
  assert.match(bad({ gitLfs: false }), /git-lfs is missing/);
  assert.match(bad({ claude: undefined }), /Claude Code is missing/);
  assert.deepEqual(preflightProblems({ ...GOOD, claude: undefined, claudeShim: 'C:\\Users\\l\\AppData\\Roaming\\npm\\claude.cmd' }, OPTS), [], "an npm shim is enough: the SDK uses its own (as in the portal's deploy)");
  assert.match(bad({ nodeVersion: 'v20.11.0' }), /node 22\.6 or newer/);
  assert.match(bad({ rootState: 'other' }), /already holds other files/);
  assert.match(bad({ rootParentExists: false }), /does not exist/);
  assert.match(bad({ freeGB: 12 }), /only 12 GB free/);
  // w6936: an update of a root with its clone fetches nothing into it, so the new-install floor only warns there.
  assert.match(preflightProblems({ ...GOOD, freeGB: 17, cloneThere: false }, { ...OPTS, update: true }).join(' '), /only 17 GB free/, 'an update with no clone still clones it');
  assert.doesNotMatch(preflightProblems({ ...GOOD, freeGB: 17, cloneThere: true }, { ...OPTS, update: true }).join(' '), /GB free/, 'an update that keeps its clone is not refused');
  assert.match(bad({ freeGB: 17, cloneThere: true }), /only 17 GB free/, 'a new install over a clone is still refused');
  assert.match(preflightWarnings({ ...GOOD, freeGB: 17, cloneThere: true }, { update: true }).join(' '), /only 17 GB free where the root goes: the update goes ahead/);
  assert.match(preflightWarnings({ ...GOOD, freeGB: 17, cloneThere: true, daemonFreeGB: 1 }, { update: true }).join(' '), /only 1 GB free where the daemon's code goes/);
  assert.deepEqual(preflightWarnings({ ...GOOD, cloneThere: true, daemonFreeGB: 50 }, { update: true }), [], 'room enough: no warning');
  assert.deepEqual(preflightWarnings({ ...GOOD, freeGB: 12 }, {}), [], 'an install is refused instead (above), not warned');
  assert.match(bad({}, { portalUrl: 'https://p/x' }), /no path/);
  // w8913: an instance's daemons dial its project through the hub once it is a cell; an update there must not be refused.
  assert.deepEqual(preflightProblems(GOOD, { ...OPTS, portalUrl: 'https://fff.tailedfcad.ts.net/p/left-to-solve', update: true }), [], 'a project behind the hub');
  assert.match(bad({}, { portalUrl: 'https://hub/p/left-to-solve/machine' }), /no path, or https:\/\/<hub>\/p\/<project>/);
  assert.match(bad({}, { portalUrl: 'https://hub/p/Left' }), /no path/);
  assert.match(bad({ portal: { ok: false, error: 'the portal does not accept this credential' } }), /does not accept/);
  assert.match(bad({ portal: { ok: true, me: { id: 'm5', online: false, agents: [], sandboxes: [] } } }), /machine m5, not lothdesktop/);
  assert.match(bad({ credentialId: undefined }), /not a machine credential/);
  assert.match(bad({ serviceElsewhere: 'the FFFactoryDaemon task runs D:\\work\\.ff-factory' }), /move it into a root with migrate/);
  assert.match(bad({ loggedOn: false }), /nobody is logged on/);
  const four = { ok: true as const, me: { id: 'lothdesktop', online: true, agents: [], sandboxes: ['slot1', 'slot2', 'slot3', 'slot4'] } };
  assert.match(bad({ portal: four }, { maxSandboxes: 3 }), /--max-sandboxes 3 is below the 4 sandboxes there \(slot1, slot2, slot3, slot4\): delete 1 first/);
  assert.deepEqual(preflightProblems({ ...GOOD, portal: four }, { ...OPTS, maxSandboxes: 4 }), [], 'as many as there are is fine (w576)');
  // w5924: lothdesktop's update was refused, "--max-sandboxes 5 is below the 12 sandboxes there (slot1…slot5, agent1…agent7)".
  const lights = ['agent1', 'agent2', 'agent3', 'agent4', 'agent5', 'agent6', 'agent7'];
  const five = { ok: true as const, me: { id: 'lothdesktop', online: true, agents: [], sandboxes: ['slot1', 'slot2', 'slot3', 'slot4', 'slot5'], lights } };
  assert.deepEqual(preflightProblems({ ...GOOD, portal: five }, { ...OPTS, maxSandboxes: 5 }), [], 'light agent folders never count (w5924)');
  const mixed = { ok: true as const, me: { ...five.me, sandboxes: [...five.me.sandboxes, ...lights] } };
  assert.deepEqual(preflightProblems({ ...GOOD, portal: mixed }, { ...OPTS, maxSandboxes: 5 }), [], 'nor when a portal also lists them as sandboxes');
  const old = { ok: true as const, me: { id: 'lothdesktop', online: true, agents: [], sandboxes: mixed.me.sandboxes } };
  assert.deepEqual(preflightProblems({ ...GOOD, portal: old }, { ...OPTS, maxSandboxes: 5 }), [], 'nor against a portal with no lights field');
  assert.match(bad({ portal: five }, { maxSandboxes: 4 }), /--max-sandboxes 4 is below the 5 sandboxes there \(slot1, slot2, slot3, slot4, slot5\): delete 1 first/);
  assert.equal(preflightProblems({ ...GOOD, elevated: true, git: [2, 1], gitLfs: false }, OPTS).length, 3, 'all of them at once');
});

test('worker install: daemon.json keeps every folder in the root and no token; a migration carries the old settings', () => {
  const root = path.join(os.tmpdir(), `ffw-json-${process.pid}`);
  const l = layoutOf(root);
  const o: InstallOptions = { ...OPTS, root, token: TOKEN, repoUrl: 'x', service: 'FFFactoryDaemon', firewall: true };
  const j = daemonJson(o, l, 'lothdesktop', 'C:\\claude.exe');
  assert.equal('token' in j, false);
  assert.equal(j.tokenFile, l.token);
  assert.equal(j.root, root);
  assert.equal(j.repoPath, l.repo);
  assert.equal(j.appDir, l.daemon);
  assert.equal(j.tempDir, l.tmp);
  assert.equal('maxSessions' in j, false, 'no max_agents (w536): the portal sends the agent cap');
  assert.equal((j.sandboxes as { root: string }).root, l.sandboxes);
  assert.deepEqual([(j.sandboxes as { diskWarnGB: number }).diskWarnGB, (j.sandboxes as { diskCriticalGB: number }).diskCriticalGB], [15, 10], 'a fresh install: the disk guard of w1951 (15 warn, 10 critical)');
  const carried = daemonJson({ ...o, carry: { token: TOKEN, appDir: 'C:\\old', repoPath: 'C:\\ffsb\\_base', maxSessions: 3, hostGuard: { devDriveVhdx: 'C:\\ffsb-devdrive.vhdx' }, sandboxes: { root: 'F:\\ffsb', maxSandboxes: 5, librarySeed: 'F:\\ffsb\\_seed\\Library', belowNormal: true } } }, l, 'beast', undefined);
  assert.equal('token' in carried, false, 'the old token never reaches the new daemon.json');
  assert.equal('maxSessions' in carried, false, 'nor its max_agents (w536)');
  assert.deepEqual(carried.hostGuard, { devDriveVhdx: 'C:\\ffsb-devdrive.vhdx' });
  assert.equal(carried.appDir, l.daemon);
  assert.equal(carried.repoPath, l.repo);
  const pool = carried.sandboxes as Record<string, unknown>;
  assert.equal(pool.root, l.sandboxes);
  assert.equal(pool.maxSandboxes, 5, 'the old limits');
  assert.equal(pool.belowNormal, true);
  assert.equal(pool.librarySeed, undefined, 'the old seed path is not the root\'s');
  const m = { outside: [] } as unknown as Manifest;
  noteOutside(m, { kind: 'task', name: 'FFFactoryDaemon' });
  noteOutside(m, { kind: 'task', name: 'fffactorydaemon' });
  assert.equal(m.outside.length, 1);
  // A re-run with another sandbox count rewrites the note and keeps what else the item had (w600).
  m.outside.push({ kind: 'firewall-group', name: 'Final Factory player slots', note: '8 slots under D:\ffw\players', existed: true });
  noteOutside(m, { kind: 'firewall-group', name: 'final factory player slots', note: "6 sandboxes' player folders" });
  assert.equal(m.outside.length, 2);
  assert.deepEqual(m.outside[1], { kind: 'firewall-group', name: 'Final Factory player slots', note: "6 sandboxes' player folders", existed: true });
});

test('worker install: a second install uses its own task or LaunchAgent and stops only its own daemon', () => {
  assert.equal(taskName(), 'FFFactoryDaemon');
  assert.equal(taskName({ task: 'FFWorkerTest-w513' }), 'FFWorkerTest-w513');
  assert.throws(() => taskName({ task: "x'; Remove-Item C:\\" }), /not a usable scheduled task name/);
  const s = installScript({ sid: 'S-1-5-21-1-2-3-1001', home: 'C:\\Users\\l', config: '{}', node: 'C:\\node.exe', flag: false, appDir: 'D:\\ffw\\daemon', service: { task: 'FFWorkerTest', only: true } });
  assert.match(s, /Register-ScheduledTask -TaskName 'FFWorkerTest'/);
  assert.match(s, /\$FFDirs = @\(@\(\$F\) \| Select-Object -Unique\)/, 'only its own folder');
  assert.doesNotMatch(s, /'FFFactoryDaemon'/);
  assert.match(installScript({ sid: 'S-1-5-21-1-2-3-1001', home: 'C:\\Users\\l', config: '{}', node: 'C:\\node.exe', flag: false }), /\.ff-factory'\)/, 'a portal deploy still stops a daemon in the default folder');
  assert.match(uninstallScript('D:\\ffw\\daemon', { task: 'FFWorkerTest', only: true }), /Unregister-ScheduledTask -TaskName 'FFWorkerTest'/);
  assert.equal(macLabel('com.fffactory.w513test'), 'com.fffactory.w513test');
  assert.throws(() => macLabel('a b;rm -rf'), /not a usable LaunchAgent label/);
  assert.match(plist('/Users/b', '/opt/homebrew/bin/node', false, '', '/Users/b/ffw/daemon', 'com.fffactory.w513test'), /<key>Label<\/key><string>com\.fffactory\.w513test<\/string>/);
  assert.match(macReloadLines('gui/501', 'com.fffactory.w513test'), /bootout gui\/501\/com\.fffactory\.w513test/);
  assert.match(macControlScript('uninstall', 'com.fffactory.w513test'), /LaunchAgents\/com\.fffactory\.w513test\.plist/);
});

test('worker daemon: a root gives the folders, the agents\' environment and the credential file', () => {
  const cfg = withRootDefaults({ portalUrl: 'https://p', id: 'x', token: '', repoPath: '/r/repo', root: '/r' });
  assert.equal(cfg.appDir, path.join('/r', 'daemon'));
  assert.equal(cfg.tempDir, path.join('/r', 'tmp'));
  assert.equal(cfg.tokenFile, path.join('/r', 'secrets', 'machine-token'));
  // w5377: the Unity slots mailbox workers write is inside the root, outside its Medium daemon folder. w5552: the Max events
  // file is the daemon's own, in its folder, whatever daemon.json names (a path a worker could write would let it forge lines).
  assert.equal(cfg.unitySlotsDir, path.join('/r', 'unity-slots'));
  assert.equal(cfg.maxEventsFile, path.join('/r', 'daemon', 'max', 'max-events.jsonl'));
  const own = withRootDefaults({ portalUrl: 'p', id: 'x', token: 't', repoPath: 'r', root: '/r', appDir: '/d', maxEventsFile: '/r/max/max-events.jsonl', unitySlotsDir: '/s' });
  assert.deepEqual([own.maxEventsFile, own.unitySlotsDir], [path.join('/d', 'max', 'max-events.jsonl'), '/s'], 'the slots mailbox may move; the events file stays the daemon\'s');
  assert.equal(withRootDefaults({ portalUrl: 'p', id: 'x', token: 't', repoPath: 'r', root: '/r', maxEventsFile: null }).maxEventsFile, null, 'null still turns it off');
  assert.equal(withRootDefaults({ portalUrl: 'p', id: 'x', token: 't', repoPath: 'r' }).appDir, undefined, 'no root: unchanged');
  // w1099: no FF_NIGHTLY_ROOT: the nightly lab root is gone (the night keeps its history in <root>/nightly-history).
  // w5281: the shared uv cache and the determinism audits' folder are inside the root; w5565: the daemon's own uv cache is the Medium one.
  assert.deepEqual(rootEnv('/r'), { FF_WORKER_ROOT: '/r', FF_PLAYER_SLOT_ROOT: path.join('/r', 'players'), UV_CACHE_DIR: path.join('/r', 'cache-medium', 'uv'), CARGO_HOME: path.join('/r', 'cache', 'cargo'), FF_DETERMINISM_AUDIT_DIR: path.join('/r', 'cache', 'determinism-audit'), FF_GAME_DATA_DIR: path.join('/r', 'gamedata'), FF_PLAYER_HOME: path.join('/r', 'gamedata-home'), ...workerToolCacheEnv('/r') });
  assert.equal(readToken({ token: 'in-json' }), 'in-json');
  assert.equal(readToken({ token: '', tokenFile: 'f' }, () => `${TOKEN}\r\n`), TOKEN);
  assert.throws(() => readToken({ token: '', tokenFile: 'f' }, () => '\n'), /is empty/);
  assert.throws(() => readToken({ token: '' }), /neither a token nor a tokenFile/);
});

test('worker portal record: a new root is the daemon\'s to say; a rollback gives the old folders back', () => {
  const m = { id: 'beast', appDir: 'C:\\Users\\r\\.ff-factory', repoPath: 'C:\\ffsb\\_base', sandboxRoot: 'F:\\ffsb', librarySeed: 'F:\\ffsb\\_seed\\Library', maxSandboxes: 5 } as Machine;
  const layout = { root: 'F:\\ffw', appDir: 'F:\\ffw\\daemon', repoPath: 'F:\\ffw\\repo', tempDir: 'F:\\ffw\\tmp', sandboxes: { root: 'F:\\ffw\\sandboxes', maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2, diskWarnGB: 50, diskCriticalGB: 20 } };
  assert.equal(adoptLayout(m, layout), true, 'the pool moved');
  assert.equal(m.root, 'F:\\ffw');
  assert.equal(m.sandboxRoot, 'F:\\ffw\\sandboxes');
  assert.equal(m.repoPath, 'F:\\ffw\\repo');
  assert.equal(m.maxSandboxes, 3, "its sandbox count is its installer's (w576: the installer also makes the player-folder pairs)");
  assert.equal(m.maxUnity, 2, 'a limit the record lacks comes from the daemon');
  assert.deepEqual(m.preRoot, { appDir: 'C:\\Users\\r\\.ff-factory', repoPath: 'C:\\ffsb\\_base', tempDir: undefined, sandboxRoot: 'F:\\ffsb', librarySeed: 'F:\\ffsb\\_seed\\Library' });
  assert.equal(adoptLayout(m, layout), false, 'the same root and the same pool folder again: nothing changes');
  // The folder is the installer's (add_machine refuses to change it on a root install), so a daemon reporting another one has moved it:
  // the Dev Drive move (w900) put LothDesktop's sandboxes on V:, and the record kept D:\\work\\ffw\\sandboxes, which the welcome then sent back
  // as the pool's root (w1038). The seed and its copy mode follow, and the pool is sent again.
  const lothdesktop = { id: 'lothdesktop', root: 'D:\\work\\ffw', appDir: 'D:\\work\\ffw\\daemon', repoPath: 'D:\\work\\ffw\\repo', sandboxRoot: 'D:\\work\\ffw\\sandboxes', librarySeed: 'D:\\work\\ffw\\seed\\Library', maxSandboxes: 6 } as Machine;
  const onDrive = { root: 'D:\\work\\ffw', appDir: 'D:\\work\\ffw\\daemon', repoPath: 'D:\\work\\ffw\\repo', sandboxes: { root: 'V:\\sandboxes', librarySeed: 'V:\\seed\\Library', librarySeedCopy: 'clone' as const, maxSandboxes: 6, maxAgentsPerSandbox: 2, maxUnity: 2, diskWarnGB: 20, diskCriticalGB: 10 } };
  assert.equal(adoptLayout(lothdesktop, onDrive), true, 'the pool folder changed: the welcome goes out again');
  assert.equal(lothdesktop.sandboxRoot, 'V:\\sandboxes');
  assert.equal(lothdesktop.librarySeed, 'V:\\seed\\Library');
  assert.equal(lothdesktop.librarySeedCopy, 'clone');
  assert.equal(poolSettingsOf(lothdesktop)?.root, 'V:\\sandboxes', 'and that is what the daemon is told');
  assert.equal(poolSettingsOf(lothdesktop)?.librarySeedCopy, 'clone');
  assert.equal(adoptLayout(lothdesktop, { ...onDrive, sandboxes: { ...onDrive.sandboxes, root: 'v:/sandboxes/' } }), false, 'the same place spelled another way is no change');
  m.sandboxRoot = 'F:\\ffw\\sandboxes';
  assert.equal(leaveRoot(m), true);
  assert.equal(m.root, undefined);
  assert.equal(m.sandboxRoot, 'F:\\ffsb');
  assert.equal(m.repoPath, 'C:\\ffsb\\_base');
  assert.equal(leaveRoot(m), false, 'no root: nothing to give back');
});

test('worker migration: Claude\'s folder names, volumes and the plan', () => {
  // Measured: a worker in F:\ffsb\agent-mcp keeps its conversations in ~/.claude/projects/F--ffsb-agent-mcp.
  assert.equal(claudeSlug('F:\\ffsb\\agent-mcp'), 'F--ffsb-agent-mcp');
  assert.equal(claudeSlug('/Users/b/ffw/sandboxes/sb1'), '-Users-b-ffw-sandboxes-sb1');
  assert.equal(sameVolume('F:\\ffsb\\x', 'f:\\ffw\\sandboxes\\x', 'win32'), true);
  assert.equal(sameVolume('C:\\ffsb\\x', 'F:\\ffw', 'win32'), false);
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-plan-'));
  try {
    const sb = path.join(base, 'old', 'sb1');
    fs.mkdirSync(sb, { recursive: true });
    const old: OldLayout = { appDir: path.join(base, 'oldapp'), config: {}, token: 't', repoPath: path.join(base, 'clone'), sandboxes: [{ id: 'sb1', branch: 'sandbox/sb1', base: 'origin/develop', path: sb, createdAt: '', status: 'ready' }], nightlyRoots: [], slotRoot: path.join(base, 'players') };
    const items = plan(old, layoutOf(path.join(base, 'root')), { claudeDir: path.join(base, 'claude'), measure: false });
    const sbItem = items.find((i) => i.what.startsWith('sandbox sb1'))!;
    assert.equal(sbItem.method, 'rehome', 'same volume: renamed in place');
    assert.equal(sbItem.to, path.join(base, 'root', 'sandboxes', 'sb1'));
    assert.ok(items.some((i) => i.method === 'leave' && i.what === 'the old clone'));
    assert.ok(items.some((i) => i.method === 'leave' && i.what === 'player slots'));
    assert.ok(items.some((i) => i.what.startsWith('the machine credential') && i.note === 'never printed'));
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('worker install: a migration seeds the root\'s clone from the old clone\'s origin branches, its remote still the real one', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-seed-'));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', ...a], { cwd, stdio: 'pipe' }).toString();
  try {
    const origin = path.join(base, 'origin');
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'develop');
    fs.writeFileSync(path.join(origin, 'a.txt'), 'a\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', 'init');
    const clone = path.join(base, 'clone');
    git(base, 'clone', '-q', origin, clone);
    git(clone, 'checkout', '-q', '-b', 'mine');
    const repo = path.join(base, 'root', 'repo');
    await cloneRepo({ repo }, 'https://example.invalid/never/fetched.git', false, clone);
    assert.equal(git(repo, 'rev-parse', 'refs/remotes/origin/develop').trim(), git(origin, 'rev-parse', 'develop').trim());
    assert.equal(git(repo, 'for-each-ref', 'refs/heads').trim(), '', "the person's own branches stay theirs");
    assert.equal(git(repo, 'config', 'remote.origin.url').trim(), 'https://example.invalid/never/fetched.git');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('worker migration: a sandbox moves to the root\'s clone with its commits, staged, unstaged and untracked work', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-rehome-'));
  const git = (cwd: string, ...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@users.noreply.github.com', '-c', 'core.autocrlf=false', ...a], { cwd, stdio: 'pipe' }).toString();
  try {
    const origin = path.join(base, 'origin');
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'develop');
    fs.writeFileSync(path.join(origin, 'README.md'), 'hi\n');
    git(origin, 'add', '-A');
    git(origin, 'commit', '-qm', 'init');
    const clone = path.join(base, 'clone');
    git(base, 'clone', '-q', origin, clone);
    const oldSb = path.join(base, 'oldsb', 'sb1');
    git(clone, 'worktree', 'add', '-q', '-b', 'sandbox/sb1', oldSb, 'origin/develop');
    fs.writeFileSync(path.join(oldSb, 'c.txt'), 'committed\n');
    git(oldSb, 'add', 'c.txt');
    git(oldSb, 'commit', '-qm', 'unpushed');
    fs.writeFileSync(path.join(oldSb, 's.txt'), 'staged\n');
    git(oldSb, 'add', 's.txt');
    fs.appendFileSync(path.join(oldSb, 'README.md'), 'unstaged\n');
    fs.writeFileSync(path.join(oldSb, 'u.txt'), 'untracked\n');
    // An agent's scratch folder the old clone's info/exclude hides (pr-fix's .w397 on LothDesktop, w513).
    fs.mkdirSync(path.join(clone, '.git', 'info'), { recursive: true });
    fs.appendFileSync(path.join(clone, '.git', 'info', 'exclude'), '\n.w9/\n');
    fs.mkdirSync(path.join(oldSb, '.w9'));
    fs.writeFileSync(path.join(oldSb, '.w9', 'scratch.bin'), 'x');
    const before = git(oldSb, 'status', '--porcelain=v1');
    assert.doesNotMatch(before, /\.w9/);
    const head = git(oldSb, 'rev-parse', 'HEAD').trim();

    const l = layoutOf(path.join(base, 'root'));
    git(base, 'clone', '-q', '--bare', origin, l.repo);
    git(l.repo, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
    fs.mkdirSync(l.sandboxes, { recursive: true });
    assert.equal(carryExclude(path.join(clone, '.git'), l.repo), 1);
    assert.equal(carryExclude(path.join(clone, '.git'), l.repo), 0, 'carried once');
    const to = path.join(l.sandboxes, 'sb1');
    const snap = {
      head,
      branch: 'sandbox/sb1',
      status: before.split('\n').filter(Boolean).sort(),
      staged: git(oldSb, 'diff', '--cached', '--binary'),
      unstaged: git(oldSb, 'diff', '--binary'),
    };
    fs.renameSync(oldSb, to);
    const armed = await rehome(to, 'sb1', l, snap, path.join(to, '.git'));
    assert.equal(armed, true, 'the one-time script reimport was armed by the move');
    assert.equal(git(to, 'rev-parse', 'HEAD').trim(), head);
    assert.equal(git(to, 'status', '--porcelain=v1'), before, 'the same work, nothing more (.git.pre-ffw and the reimport folder are excluded)');
    assert.match(fs.readFileSync(path.join(to, '.git'), 'utf8'), /repo[\\/]worktrees[\\/]sb1/);
    assert.match(fs.readFileSync(path.join(to, '.git.pre-ffw'), 'utf8'), /clone[\\/]\.git[\\/]worktrees[\\/]sb1/, 'the old link kept for a rollback');
    assert.match(git(l.repo, 'worktree', 'list'), /sb1/);
    assert.equal(git(l.repo, 'log', '--oneline', 'sandbox/sb1').split('\n').filter(Boolean).length, 2, 'the unpushed commit came along');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('worker install: the Unity slots pointer leads scripts outside the daemon to the root\'s mailbox; uninstall removes only its own (w469)', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-wslots-'));
  try {
    const root = path.join(home, 'ff-worker');
    const file = writeSlotsPointer({ root }, home);
    assert.equal(file, slotsPointer(home));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { dir: path.join(root, 'unity-slots') });
    assert.equal(removeSlotsPointer(path.join(home, 'other-root'), home), false, "another install's root: left");
    assert.ok(fs.existsSync(file));
    assert.equal(removeSlotsPointer(root, home), true);
    assert.equal(fs.existsSync(file), false);
    assert.equal(removeSlotsPointer(root, home), false, 'none left: nothing to do');
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('worker migration: the portal holds its redeploys before the old daemon stops, and the stop checks nothing of it runs (w513)', async () => {
  const asked: string[] = [];
  const answer = (status: number) => (async (url: string | URL | Request, init?: RequestInit) => {
    asked.push(`${init?.method} ${String(url)} ${new Headers(init?.headers).get('authorization')}`);
    return new Response('{}', { status });
  }) as typeof fetch;
  assert.deepEqual(await holdRedeploys('https://portal.example', 'ffm_pc_x', answer(200)), { ok: true });
  assert.deepEqual(asked, ['POST https://portal.example/machine/stopping Bearer ffm_pc_x']);
  const old = await holdRedeploys('https://portal.example', 'ffm_pc_x', answer(404));
  assert.equal(old.ok === false && old.tooOld, true, 'an older portal: allowed only once its daemon was stopped from the portal');
  const refused = await holdRedeploys('https://portal.example', 'ffm_pc_x', answer(401));
  assert.equal(refused.ok === false && !refused.tooOld && /HTTP 401/.test(refused.error), true);
  // The stop counts what still runs from the old folder: the supervisor and the daemon, nothing else.
  const s = stopOldScript('D:\\work\\.ff-factory', 'FFFactoryDaemon');
  assert.match(s, /Stop-FFDaemon/);
  assert.ok(s.includes(`$marks = @('D:\\work\\.ff-factory\\app\\machine\\daemon.ts', 'D:\\work\\.ff-factory\\run-daemon.ps1')`));
  assert.match(s, /'left=' \+ \$left\.Count/);
});

// ---------------------------------------------------------------- the portal's ssh (w568, scripts/worker/portalSsh.ts)

const PORTAL_PUB = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIGgE0GjCLsOOdLNBCR5KKXguNoZCX0Mh7C3tZbQzCDQx fff-portal@fff-portal';
const PORTAL_LINE = `from="100.124.172.97",no-agent-forwarding,no-port-forwarding,no-X11-forwarding ${PORTAL_PUB}`;
const BLOB = 'AAAAC3NzaC1lZDI1NTE5AAAAIGgE0GjCLsOOdLNBCR5KKXguNoZCX0Mh7C3tZbQzCDQx';
const OTHER = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIJPzhFYZX4GtbGkBP2Fl8RqwkZaXjQ9fUWN9P+p+/OX3 ben@laptop';
const OTHER_KEY = OTHER.split(' ').slice(0, 2).join(' ');

test('worker install: the portal\'s key line goes in once, replaces an earlier line for the same key in place, and comes out alone (w568)', () => {
  assert.equal(keyBlob(PORTAL_LINE), BLOB, 'after the options');
  assert.equal(keyBlob(OTHER), 'AAAAC3NzaC1lZDI1NTE5AAAAIJPzhFYZX4GtbGkBP2Fl8RqwkZaXjQ9fUWN9P+p+/OX3');
  assert.equal(keyBlob('# a comment'), undefined);
  // Into an empty file, and into one with a person's key: added at the end, theirs kept.
  assert.deepEqual(withAuthorizedKey('', PORTAL_LINE), { text: `${PORTAL_LINE}\n`, changed: true, existed: false });
  const two = withAuthorizedKey(`# keys\r\n${OTHER}\r\n`, PORTAL_LINE);
  assert.equal(two.text, `# keys\n${OTHER}\n${PORTAL_LINE}\n`);
  // Again: nothing changes. A line pasted by hand earlier (no from=): replaced in place, and remembered as existing.
  assert.deepEqual(withAuthorizedKey(two.text, PORTAL_LINE), { text: two.text, changed: false, existed: true });
  assert.deepEqual(withAuthorizedKey(`${PORTAL_PUB}\n${OTHER}\n`, PORTAL_LINE), { text: `${PORTAL_LINE}\n${OTHER}\n`, changed: true, existed: true });
  // Out: exactly the lines for that key; the person's key and the comment stay.
  assert.deepEqual(withoutAuthorizedKey(two.text, BLOB), { text: `# keys\n${OTHER}\n`, removed: 1 });
  assert.deepEqual(withoutAuthorizedKey(`${OTHER}\n`, BLOB), { text: `${OTHER}\n`, removed: 0 });
  assert.throws(() => withAuthorizedKey('', 'not a key'), /not an authorized_keys line/);
});

test('worker install: where this account\'s sshd reads its keys: Windows\' admin file for a member of Administrators, else its own (w568)', () => {
  assert.equal(authorizedKeysFile('win32', 'C:\\Users\\Loth', true, 'C:\\ProgramData'), 'C:\\ProgramData\\ssh\\administrators_authorized_keys');
  assert.equal(authorizedKeysFile('win32', 'C:\\Users\\Loth', false, 'C:\\ProgramData'), 'C:\\Users\\Loth\\.ssh\\authorized_keys');
  assert.equal(authorizedKeysFile('darwin', '/Users/benryding', true), '/Users/benryding/.ssh/authorized_keys', 'a Mac has no admin file');
  // whoami /groups /fo csv for an admin in a non-elevated shell: the group is there, deny-only.
  assert.equal(inAdministrators('"BUILTIN\\Administrators","Alias","S-1-5-32-544","Group used for deny only"\r\n'), true);
  assert.equal(inAdministrators('"BUILTIN\\Users","Alias","S-1-5-32-545","Mandatory group, Enabled by default, Enabled group"\r\n'), false);
  assert.equal(adminFromProbe('admin=True\r\n'), true);
  assert.equal(adminFromProbe('admin=False\r\n'), false);
  assert.equal(adminFromProbe(''), false, 'no answer: not an admin, so its own file');
});

test('worker install: this machine\'s host keys come from its own sshd (a loopback ssh-keyscan), ed25519 first; its tailnet name from Tailscale (w568)', () => {
  const scan = [
    '# 127.0.0.1:22 SSH-2.0-OpenSSH_for_Windows_9.5',
    '127.0.0.1 ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7',
    `127.0.0.1 ${OTHER_KEY}`,
    '127.0.0.1 ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY=',
    '127.0.0.1 ssh-dss AAAAB3NzaC1kc3M',
    '',
  ].join('\n');
  assert.deepEqual(parseKeyscan(scan), [OTHER_KEY, 'ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY=', 'ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQC7']);
  assert.deepEqual(parseKeyscan(''), [], 'no sshd answers');
  assert.equal(tailnetNameOf(JSON.stringify({ Self: { DNSName: 'M3.tailedfcad.ts.net.', HostName: 'Bens-MacBook' } })), 'm3');
  assert.equal(tailnetNameOf(JSON.stringify({ Self: { DNSName: '', HostName: 'Loth2800' } })), 'loth2800');
  assert.equal(tailnetNameOf('not json'), undefined);
});

test('worker install: the portal\'s key comes from GET /machine/ssh with this machine\'s own credential; the host keys go back with POST (w568)', async () => {
  const seen: { url: string; auth?: string; method?: string; body?: string }[] = [];
  const fake = (status: number, body: unknown) =>
    (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), auth: (init?.headers as Record<string, string> | undefined)?.authorization, method: init?.method, body: init?.body as string | undefined });
      return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
  const k = await fetchPortalKey('https://portal.example', TOKEN, fake(200, { publicKey: PORTAL_PUB, from: '100.124.172.97', authorizedKey: PORTAL_LINE }));
  // An older portal sends no mode: warn (w7957).
  assert.deepEqual(k, { ok: true, key: { publicKey: PORTAL_PUB, authorizedKey: PORTAL_LINE, from: '100.124.172.97', mode: 'warn' } });
  const e = await fetchPortalKey('https://portal.example', TOKEN, fake(200, { publicKey: PORTAL_PUB, from: null, authorizedKey: PORTAL_LINE, mode: 'enforce', unused: true }));
  assert.deepEqual(e, { ok: true, key: { publicKey: PORTAL_PUB, authorizedKey: PORTAL_LINE, from: null, mode: 'enforce', unused: true } });
  const odd = await fetchPortalKey('https://portal.example', TOKEN, fake(200, { publicKey: PORTAL_PUB, authorizedKey: PORTAL_LINE, mode: 'ENFORCE', unused: 'yes' }));
  assert.deepEqual(odd.ok && [odd.key.mode, odd.key.unused], ['warn', undefined]);
  assert.deepEqual([seen[0].url, seen[0].auth], ['https://portal.example/machine/ssh', `Bearer ${TOKEN}`]);
  assert.deepEqual(await fetchPortalKey('https://portal.example', TOKEN, fake(401, { error: 'a valid machine token is required' })), { ok: false, error: 'a valid machine token is required' });
  assert.deepEqual(await fetchPortalKey('https://portal.example', TOKEN, fake(200, { authorizedKey: 'rm -rf /' })), { ok: false, error: 'the portal sent no usable key line' });
  const r = await registerSsh('https://portal.example', TOKEN, { user: 'benryding', host: 'm3', hostKeys: [OTHER_KEY] }, fake(200, { host: 'benryding@m3', reachable: false, detail: 'Permission denied (publickey).' }));
  assert.deepEqual(r, { ok: true, host: 'benryding@m3', reachable: false, detail: 'Permission denied (publickey).' });
  assert.equal(seen.at(-1)!.method, 'POST');
  assert.deepEqual(JSON.parse(seen.at(-1)!.body!), { user: 'benryding', host: 'm3', hostKeys: [OTHER_KEY] });
});

test('worker install: the key file itself: made with its folder, the key in once, then out (w568)', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-ssh-'));
  try {
    const file = path.join(home, '.ssh', 'authorized_keys');
    assert.deepEqual(authorizeIn(file, PORTAL_LINE), { changed: true, existed: false });
    assert.deepEqual(authorizeIn(file, PORTAL_LINE), { changed: false, existed: true });
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(file).mode & 0o777, 0o600);
      assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);
    }
    fs.appendFileSync(file, `${OTHER}\n`);
    // The uninstall's removal, as its elevated step runs it on Windows' admin file (any file here: no icacls needed).
    const log = path.join(home, 'elevated.log');
    assert.equal(await runElevatedSteps([{ kind: 'revoke-key', file, blob: BLOB }], log), 0);
    assert.equal(fs.readFileSync(file, 'utf8'), `${OTHER}\n`);
    assert.match(fs.readFileSync(log, 'utf8'), /removed 1 line\(s\) from /);
    assert.equal(revokeIn(path.join(home, 'none'), BLOB), 0);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('worker install: a nightly lab task left on an old root is named, with the command that re-points it (w577)', () => {
  // lothdesktop's task after w513, as schtasks /query /tn ff-nightly-e2e /xml printed it (2026-10-06).
  const old = String.raw`<Actions Context="Author">
    <Exec>
      <Command>"C:\Program Files\Git\bin\bash.exe"</Command>
      <Arguments>-lc "FF_NIGHTLY_ROOT="/d/work/old-nightly" bash "/d/work/old-nightly/FinalFactory/scripts/nightly/nightly.sh""</Arguments>
    </Exec>
  </Actions>`;
  const root = String.raw`D:\work\ffw\nightly`;
  const said = nightlyTaskProblem(old, root) ?? '';
  assert.ok(said.includes(`does not run from ${root}`), said);
  assert.ok(said.includes('(it runs: -lc "FF_NIGHTLY_ROOT="/d/work/old-nightly" bash'), said);
  assert.ok(said.includes(`FF_NIGHTLY_ROOT="${root}" bash scripts/nightly/install_schedule.sh`), said);
  // Re-pointed: Git Bash's form or Windows' form of the root, any case, a trailing separator: nothing to say.
  assert.equal(nightlyTaskProblem(old.replaceAll('/d/work/old-nightly', '/d/work/ffw/nightly'), root), undefined);
  assert.equal(nightlyTaskProblem(old.replaceAll('/d/work/old-nightly', String.raw`D:\Work\FFW\nightly`), root + '/'), undefined);
  // No task, no line.
  assert.equal(nightlyTaskProblem(undefined, root), undefined);
  assert.equal(nightlyTaskProblem('', root), undefined);
});

test("worker install: each sandbox owns two player folders, and a new count adds or removes pairs (w576)", () => {
  // w1099: no nightly pair; syncPlayerFolders removes an old slotnightly-0/-1 like any slot folder not kept.
  assert.deepEqual(playerFolders(2), ['slot1-0', 'slot1-1', 'slot2-0', 'slot2-1']);
  assert.equal(playerFolders(5).length, 10, "5 sandboxes' pairs");
  const players = fs.mkdtempSync(path.join(os.tmpdir(), 'players-'));
  try {
    // LothDesktop before: the old pool slot0..slot7, one with a leftover build and its lease files.
    for (let k = 0; k < 8; k++) fs.mkdirSync(path.join(players, `slot${k}`, 'leases'), { recursive: true });
    fs.writeFileSync(path.join(players, 'slot0', 'slot.json'), '{}');
    fs.writeFileSync(path.join(players, 'pool.lock'), '');
    const lines: string[] = [];
    const first = syncPlayerFolders(players, playerFolders(5), (l) => lines.push(l));
    assert.equal(first.made.length, 10);
    assert.deepEqual(first.removed.sort(), ['slot0', 'slot1', 'slot2', 'slot3', 'slot4', 'slot5', 'slot6', 'slot7']);
    assert.deepEqual(fs.readdirSync(players).sort(), ['pool.lock', ...playerFolders(5)].sort(), 'other files stay');
    // Lowered to 4 sandboxes: slot5's pair goes; the rest are kept as they are.
    fs.writeFileSync(path.join(players, 'slot1-0', 'slot.json'), '{"sha":"a"}');
    const second = syncPlayerFolders(players, playerFolders(4), (l) => lines.push(l));
    assert.deepEqual([second.made, second.removed.sort(), second.kept], [[], ['slot5-0', 'slot5-1'], []]);
    assert.equal(fs.readFileSync(path.join(players, 'slot1-0', 'slot.json'), 'utf8'), '{"sha":"a"}');
    assert.deepEqual(lines, []);
    // w1099: LothDesktop's old nightly pair goes at the next install or update.
    for (const n of ['slotnightly-0', 'slotnightly-1']) fs.mkdirSync(path.join(players, n, 'player'), { recursive: true });
    const third = syncPlayerFolders(players, playerFolders(4), () => undefined);
    assert.deepEqual(third.removed.sort(), ['slotnightly-0', 'slotnightly-1']);
    assert.deepEqual(fs.readdirSync(players).sort(), ['pool.lock', ...playerFolders(4)].sort());
  } finally {
    fs.rmSync(players, { recursive: true, force: true });
  }
});

test('worker install: a supervisor this session cannot read is counted from the task, and the check says what it saw (w6662)', () => {
  // CI run 46095625045: the update job ran on the daemon's Medium-labelled node, so at Medium, under a supervisor the
  // UAC-off runner ran High; every powershell.exe command line came back empty and the count read 0 for 30 s.
  const out = ['installed=True', 'here=True', 'restarts=True', 'script=True', 'taskState=Running', 'enginePids=7040', 'level=8192', 'running=0', 'unreadable=1', 'taskProcs=1', 'seen=pid 7044 (parent 7040): (command line not readable)'].join('\r\n');
  const f = parseWinSupervisorFacts(out);
  assert.deepEqual({ running: f.running, unreadable: f.unreadable, taskProcs: f.taskProcs, enginePids: f.enginePids, level: f.level, taskState: f.taskState }, { running: 0, unreadable: 1, taskProcs: 1, enginePids: [7040], level: '8192', taskState: 'Running' });
  const winL = { daemon: String.raw`D:\work\ffw\daemon` };
  assert.deepEqual(supervisorProblems(f, winL, 'FFFactoryDaemon', true, 'win32'), []);
  // Neither by command line nor under the task's instance: still refused, and the refusal says why it could not tell.
  const none = parseWinSupervisorFacts(out.replace('taskProcs=1', 'taskProcs=0').replace('enginePids=7040', 'enginePids='));
  assert.deepEqual(supervisorProblems(none, winL, 'FFFactoryDaemon', true, 'win32'), [String.raw`no supervisor runs from D:\work\ffw\daemon\run-daemon.ps1`]);
  const seen = supervisorSeen(none);
  assert.match(seen, /this session runs at Medium/);
  assert.match(seen, /0 powershell\.exe ran it by command line, 1 other powershell\.exe had a command line this session could not read/);
  assert.match(seen, /the task is Running, with no running instance/);
  assert.match(seen, /pid 7044 \(parent 7040\): \(command line not readable\)/);
  // A failed process query is said as such, never read as none running.
  const failed = parseWinSupervisorFacts('installed=True\nhere=True\nrestarts=True\nscript=True\nlevel=12288\nrunning=0\ncimError=Access denied');
  assert.equal(failed.unreadable, undefined);
  assert.match(supervisorSeen(failed), /High; the process query failed: Access denied/);
  // An older daemon's script printed only the first five lines: nothing new is assumed.
  assert.deepEqual(parseWinSupervisorFacts('installed=True\nhere=True\nrestarts=True\nscript=True\nrunning=1').taskProcs, undefined);
  // The script itself: read-only, pure ASCII (machineDeployWin.ts psq), the query fails loudly into cimError, and no
  // command line but a supervisor's own form is printed (w6669's review).
  const script = winSupervisorScript(String.raw`D:\work\ffw\daemon`, 'FFFactoryDaemon');
  assert.match(script, /-ErrorAction Stop/);
  assert.match(script, /GetRunningTasks\(1\)/);
  assert.match(script, /\(another command line, not shown\)/);
  assert.doesNotMatch(script, /"seen=[^\n]*\$c\b/);
  // w7695: every powershell.exe is listed, also when one named the supervisor, and one naming it otherwise is told apart.
  assert.doesNotMatch(script, /if \(-not \$mine\.Count\)/);
  assert.match(script, /\(a command line naming the supervisor \$\(if/);
  assert.match(script, /EndsWith\(\$s, /);
  assert.ok(/^[\x00-\x7f]*$/.test(script));
  assert.doesNotMatch(script, /Stop-|Remove-|Set-|Register-|Start-/);
});

test('worker install: the supervisor is required, and what the installer writes passes its check (w576)', () => {
  const ok = { installed: true, here: true, restarts: true, script: true, running: 1 };
  const winL = { daemon: String.raw`D:\work\ffw\daemon` };
  assert.deepEqual(supervisorProblems(ok, winL, 'FFFactoryDaemon', true, 'win32'), []);
  assert.deepEqual(supervisorProblems({ ...ok, installed: false }, winL, 'FFFactoryDaemon', true, 'win32'), ['no FFFactoryDaemon task']);
  // A task an administrator registered for another folder, kept because this run could not register its own.
  const kept = supervisorProblems({ ...ok, here: false, running: 0 }, winL, 'FFFactoryDaemon', true, 'win32');
  assert.equal(kept.length, 1);
  assert.ok(kept[0].includes(String.raw`does not run D:\work\ffw\daemon\run-daemon.ps1`), kept[0]);
  assert.deepEqual(supervisorProblems({ ...ok, restarts: false, script: false }, winL, 'FFFactoryDaemon', true, 'win32').length, 2);
  // Running is required only when someone is logged on (otherwise it starts at the next logon).
  assert.deepEqual(supervisorProblems({ ...ok, running: 0 }, winL, 'FFFactoryDaemon', true, 'win32'), [String.raw`no supervisor runs from D:\work\ffw\daemon\run-daemon.ps1`]);
  assert.deepEqual(supervisorProblems({ ...ok, running: 0 }, winL, 'FFFactoryDaemon', false, 'win32'), []);
  const macL = { daemon: '/Users/b/ffw/daemon' };
  assert.deepEqual(supervisorProblems(ok, macL, 'com.ff.daemon', true, 'darwin'), []);
  assert.ok(supervisorProblems({ ...ok, restarts: false }, macL, 'com.ff.daemon', true, 'darwin')[0].includes('KeepAlive'));
  assert.deepEqual(supervisorProblems({ ...ok, running: 0 }, macL, 'com.ff.daemon', true, 'darwin'), ['launchd does not run com.ff.daemon']);
  const linL = { daemon: '/home/u/ffw/daemon' };
  assert.deepEqual(supervisorProblems(ok, linL, 'com.ff.daemon', true, 'linux'), []);
  assert.deepEqual(supervisorProblems({ ...ok, installed: false }, linL, 'com.ff.daemon', true, 'linux'), ['no com.ff.daemon.service systemd user unit']);
  assert.ok(supervisorProblems({ ...ok, restarts: false }, linL, 'com.ff.daemon', true, 'linux')[0].includes('Restart=always with KillMode=process'));
  assert.deepEqual(supervisorProblems({ ...ok, running: 0 }, linL, 'com.ff.daemon', true, 'linux'), ['systemd does not run com.ff.daemon']);
  // The task the installer registers runs that folder's run-daemon.ps1 and is restarted on failure.
  const x = taskXml('S-1-5-21-1-2-3-1001', String.raw`C:\Users\loth`, winL.daemon);
  assert.ok(x.includes(String.raw`-File "D:\work\ffw\daemon\run-daemon.ps1"`), x);
  assert.match(x, /<RestartOnFailure>\s*<Interval>PT1M<\/Interval>\s*<Count>999<\/Count>/);
  // The LaunchAgent runs the root's daemon with KeepAlive, the facts supervisorFacts reads from it.
  const p = plist('/Users/b', '/opt/homebrew/bin/node', false, '', macL.daemon, 'com.ff.daemon');
  assert.ok(p.includes(`${macL.daemon}/app/machine/daemon.ts`));
  assert.match(p, /<key>KeepAlive<\/key>\s*<true\/>/);
});

test("worker install: a Mac's slot config names the root's players, the sandbox-pairs layout and the sandbox count (w596)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ff-maccfg-'));
  try {
    const file = writeMacSlotConfig('/Users/b/ffw/players', 1, path.join(dir, 'finalfactory', 'player-slots.json'));
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { root: '/Users/b/ffw/players', layout: 'sandbox-pairs', count: 1 });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('w615: --voice-whisper turns the GPU Whisper on or off in daemon.json; a re-run or a migration without it keeps it', async () => {
  const { voiceSetting } = await import('./worker/worker.ts');
  assert.equal(voiceSetting(undefined, undefined), undefined, 'off by default: no voice key');
  assert.deepEqual(voiceSetting('large-v3-turbo', undefined), { enabled: true, model: 'large-v3-turbo' });
  assert.deepEqual(voiceSetting(undefined, { enabled: true, model: 'large-v3-turbo', minFreeVramMiB: 4096 }), { enabled: true, model: 'large-v3-turbo', minFreeVramMiB: 4096 });
  assert.deepEqual(voiceSetting('off', { enabled: true, model: 'large-v3-turbo', minFreeVramMiB: 4096 }), { enabled: false, model: 'large-v3-turbo', minFreeVramMiB: 4096 });
  assert.equal(voiceSetting('off', undefined), undefined);
  assert.deepEqual(voiceSetting('small.en', { enabled: false, minFreeVramMiB: 4096 }), { enabled: true, model: 'small.en', minFreeVramMiB: 4096 });
  assert.throws(() => voiceSetting('large v3; rm -rf', undefined), /faster-whisper model name/);

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-voice-'));
  try {
    const l = layoutOf(root);
    const o: InstallOptions = { ...OPTS, root, token: TOKEN, repoUrl: 'x', service: 'FFFactoryDaemon', firewall: true };
    assert.equal('voice' in daemonJson(o, l, 'beast', undefined), false);
    const on = daemonJson({ ...o, voiceWhisper: 'large-v3-turbo' }, l, 'beast', undefined);
    assert.deepEqual(on.voice, { enabled: true, model: 'large-v3-turbo' });
    // A plain re-run reads the daemon.json already there; a migration's carry wins over it.
    fs.mkdirSync(l.daemon, { recursive: true });
    fs.writeFileSync(path.join(l.daemon, 'daemon.json'), JSON.stringify(on));
    assert.deepEqual(daemonJson(o, l, 'beast', undefined).voice, { enabled: true, model: 'large-v3-turbo' });
    assert.deepEqual(daemonJson({ ...o, carry: { voice: { enabled: true, model: 'medium.en' } } }, l, 'beast', undefined).voice, { enabled: true, model: 'medium.en' });
    assert.deepEqual(daemonJson({ ...o, voiceWhisper: 'off' }, l, 'beast', undefined).voice, { enabled: false, model: 'large-v3-turbo' });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- w613: worker.ts update

/** BEAST's daemon.json as it was tuned by hand before the 2026-10-07 reinstall (values from the ops worker's report). */
const BEAST_CONFIG = {
  portalUrl: 'https://portal.example',
  id: 'beast',
  root: 'C:\\ffw',
  tokenFile: 'C:\\ffw\\secrets\\machine-token',
  repoPath: 'C:\\ffw\\repo',
  appDir: 'C:\\ffw\\daemon',
  tempDir: 'C:\\ffw\\tmp',
  claude: 'C:\\Users\\rydin\\.local\\bin\\claude.exe',
  protectedPaths: ['C:\\FinalFactory', 'D:\\live-coop'],
  hostGuard: { warnFreeGB: 80, criticalFreeGB: 30 },
  unityEditorRoot: 'C:\\Program Files\\Unity\\Hub\\Editor',
  sandboxes: { root: 'C:\\ffw\\sandboxes', maxSandboxes: 3, maxAgentsPerSandbox: 2, maxUnity: 2, maxAgents: 6, diskWarnGB: 60, diskCriticalGB: 25, librarySeed: 'F:\\seed\\Library', blockClone: true, editorPriority: 'BelowNormal' },
};
const BEAST_ROOT: Manifest = { installId: 'i', layout: 1, machineId: 'beast', portalUrl: 'https://portal.example', platform: 'win32', service: 'FFFactoryDaemon', slots: 3, repoUrl: 'https://github.com/Final-Factory/FinalFactory.git', createdAt: 'x', updatedAt: 'x', outside: [] };
const BEAST_TOKEN = `ffm_beast_${'B'.repeat(43)}`;

test('worker update (w613): every tuned setting is carried unless a flag changes it, and the diff says what changed', () => {
  const root = path.join(os.tmpdir(), `ffw-update-${process.pid}`);
  const l = layoutOf(root);
  const o = planUpdate(root, BEAST_ROOT, BEAST_CONFIG, BEAST_TOKEN, {});
  assert.equal(o.update, true);
  assert.equal(o.token, BEAST_TOKEN, "the machine's own credential, from its secrets folder");
  assert.equal(o.service, 'FFFactoryDaemon');
  assert.deepEqual([o.maxSandboxes, o.maxAgentsPerSandbox, o.maxUnity], [3, 2, 2], 'the limits it had');
  const j = daemonJson(o, l, 'beast', BEAST_CONFIG.claude);
  const pool = j.sandboxes as Record<string, unknown>;
  assert.equal(pool.maxAgents, 6, "beast's 6-agent total");
  assert.equal(pool.librarySeed, 'F:\\seed\\Library', 'the Library seed (block clone)');
  assert.equal(pool.blockClone, true);
  assert.equal(pool.editorPriority, 'BelowNormal', 'below-normal editors');
  assert.deepEqual([pool.diskWarnGB, pool.diskCriticalGB], [60, 25], "the disk guard's values");
  assert.deepEqual(j.protectedPaths, BEAST_CONFIG.protectedPaths);
  assert.deepEqual(j.hostGuard, BEAST_CONFIG.hostGuard);
  assert.equal(j.unityEditorRoot, BEAST_CONFIG.unityEditorRoot);
  assert.equal('token' in j, false);
  // A plain re-run of the install (no carry) dropped them: what the update replaces.
  const plain = daemonJson({ ...o, carry: undefined, update: undefined }, l, 'beast', BEAST_CONFIG.claude);
  assert.equal((plain.sandboxes as Record<string, unknown>).maxAgents, undefined);
  assert.equal(plain.protectedPaths, undefined);
  // A flag changes only what it names (the one-root flags stay).
  const four = planUpdate(root, BEAST_ROOT, BEAST_CONFIG, BEAST_TOKEN, { maxSandboxes: 4 });
  const j4 = daemonJson(four, l, 'beast', BEAST_CONFIG.claude);
  assert.equal((j4.sandboxes as Record<string, unknown>).maxSandboxes, 4);
  assert.equal((j4.sandboxes as Record<string, unknown>).maxAgents, 6);
  const same = { root: BEAST_CONFIG.root, tokenFile: BEAST_CONFIG.tokenFile, repoPath: BEAST_CONFIG.repoPath, appDir: BEAST_CONFIG.appDir, tempDir: BEAST_CONFIG.tempDir };
  const diff = settingsDiff({ ...BEAST_CONFIG, sandboxes: { ...BEAST_CONFIG.sandboxes, root: l.sandboxes } }, { ...j4, ...same, maxEventsFile: undefined });
  assert.ok(diff.includes('~ sandboxes.maxSandboxes: 3 -> 4'), diff.join('\n'));
  assert.ok(!diff.some((d) => /maxAgents\b|protectedPaths|librarySeed|editorPriority|blockClone|hostGuard/.test(d)), diff.join('\n'));
  assert.deepEqual(settingsDiff({ token: 'a', x: 1 }, { token: 'b', x: 1 }), [], 'a token is never shown, not even as changed');
  // w6913: every update takes the firewall and key steps an install takes, whatever root.json remembers; a flag still wins.
  assert.deepEqual([o.firewall, o.ssh], [true, true], 'an update that remembers no helpers makes them (one install path)');
  const made = { ...BEAST_ROOT, outside: [{ kind: 'firewall-group', name: 'Final Factory player slots' }, { kind: 'authorized-key', name: 'C:\\ProgramData\\ssh\\administrators_authorized_keys' }] } as Manifest;
  const real = planUpdate(root, made, BEAST_CONFIG, BEAST_TOKEN, {});
  assert.deepEqual([real.firewall, real.ssh], [true, true], 'a real install keeps its rules and its key');
  assert.equal(planUpdate(root, made, BEAST_CONFIG, BEAST_TOKEN, { ssh: false }).ssh, false);
  // w6913: a machine that joined without the helpers (a join with -NoSsh, root.json lists only its task) gets them on a
  // normal update, with no flag: install_helpers is gone. An explicit --no-firewall or --no-ssh still wins.
  const bare = { ...BEAST_ROOT, outside: [{ kind: 'task', name: 'FFFactoryDaemon' }] } as Manifest;
  const plainBare = planUpdate(root, bare, BEAST_CONFIG, BEAST_TOKEN, {});
  assert.deepEqual([plainBare.firewall, plainBare.ssh], [true, true], 'a normal update makes the helpers a join left out');
  assert.equal('installHelpers' in plainBare, false, 'no install_helpers flavour');
  const noSsh = planUpdate(root, bare, BEAST_CONFIG, BEAST_TOKEN, { ssh: false });
  assert.deepEqual([noSsh.firewall, noSsh.ssh], [true, false]);
  // A test install (daemon.json leftovers false, --no-cleanup) keeps only what it made: no firewall or key it skipped.
  const test = planUpdate(root, bare, { ...BEAST_CONFIG, leftovers: false }, BEAST_TOKEN, {});
  assert.deepEqual([test.firewall, test.ssh], [false, false], 'a test install stays without them');
  const testMade = planUpdate(root, made, { ...BEAST_CONFIG, leftovers: false }, BEAST_TOKEN, {});
  assert.deepEqual([testMade.firewall, testMade.ssh], [true, true], 'a test install keeps the ones it made');
  // helper_heal warn or off (BEAST under Ben's hold): an update keeps to what root.json remembers, elevated or not.
  const warn = planUpdate(root, bare, { ...BEAST_CONFIG, helperHeal: 'warn' }, BEAST_TOKEN, {});
  assert.deepEqual([warn.firewall, warn.ssh], [false, false], 'helper_heal warn: nothing new');
  assert.deepEqual([planUpdate(root, made, { ...BEAST_CONFIG, helperHeal: 'off' }, BEAST_TOKEN, {}).firewall, planUpdate(root, bare, BEAST_CONFIG, BEAST_TOKEN, { helperHeal: 'warn' }).firewall], [true, false], 'kept rules stay kept; the flag of this update counts');
  // w6919: a key whose fetch failed is tried again even on a test install.
  assert.equal(planUpdate(root, { ...bare, portalKeyPending: { at: '2026-11-28T00:00:00Z', error: 'offline' } } as Manifest, { ...BEAST_CONFIG, leftovers: false }, BEAST_TOKEN, {}).ssh, true);
  // Elevated on Windows: the task's user gets what it makes.
  assert.equal(planUpdate(root, BEAST_ROOT, BEAST_CONFIG, BEAST_TOKEN, { owner: '*S-1-5-21-1' }).owner, '*S-1-5-21-1');
  assert.deepEqual(
    preflightProblems({ ...GOOD, elevated: true, rootState: 'ours', credentialId: 'beast', portal: { ok: true, me: { id: 'beast', online: true, agents: [], sandboxes: [] } } }, { ...OPTS, owner: '*S-1-5-21-1' }),
    [],
    "an elevated update with the task's user is allowed",
  );
});

test("worker update (w613): the LaunchAgent keeps the old PATH's order (m5's ~/.unity/bin) and gains only what is new", () => {
  const oldPath = '/opt/homebrew/bin:/Users/b/.unity/bin:/Users/b/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin';
  const text = plist('/Users/b', '/opt/homebrew/bin/node', false, '/opt/homebrew/bin:/usr/bin:/bin:/Users/b/new-tool', '/Users/Shared/ffw/daemon', 'com.fffactory.daemon');
  const fresh = plistPathOf(text)!;
  assert.equal(fresh.indexOf('.unity/bin'), -1, 'the probe over ssh did not see it');
  const merged = mergePath(oldPath, fresh);
  assert.ok(merged.startsWith(oldPath), 'the old order first, unchanged');
  assert.ok(merged.slice(oldPath.length).split(':').includes('/Users/b/new-tool'), 'a new folder after them');
  const kept = withPlistPath(text, merged);
  assert.equal(plistPathOf(kept), merged);
  assert.equal(kept.replace(merged, ''), text.replace(fresh, ''), 'only PATH changed');
});

test('worker update (w613): the game repo is not fetched (no keychain over ssh); the install still fetches', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-nofetch-'));
  try {
    const repo = path.join(base, 'repo');
    execFileSync('git', ['init', '--bare', '-q', repo]);
    // An origin nobody can reach and no credential for it: what a Mac's ssh session met (m5, 2026-10-07).
    const url = 'https://127.0.0.1:9/private/FinalFactory.git';
    execFileSync('git', ['-C', repo, 'remote', 'add', 'origin', url]);
    await cloneRepo({ repo }, url, true, undefined, false);
    assert.equal(execFileSync('git', ['-C', repo, 'config', 'remote.origin.fetch']).toString().trim(), '+refs/heads/*:refs/remotes/origin/*', 'configured as before');
    await assert.rejects(cloneRepo({ repo }, url, true, undefined, true), /git fetch/, 'the install fetches, and would have failed here');
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('worker update (w613): refused clearly without an install, its daemon.json or its own credential; nothing is issued', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ffw-upd-'));
  try {
    await assert.rejects(update(base, {}), /no worker install at .* \(no root\.json\): install it first/);
    const l = layoutOf(base);
    fs.writeFileSync(path.join(base, 'root.json'), JSON.stringify(BEAST_ROOT));
    await assert.rejects(update(base, {}), /daemon\.json: this root's daemon was never installed/);
    fs.mkdirSync(l.daemon, { recursive: true });
    fs.writeFileSync(path.join(l.daemon, 'daemon.json'), JSON.stringify(BEAST_CONFIG));
    await assert.rejects(update(base, {}), /no credential at .*machine-token: an update reuses the machine's own/);
    fs.mkdirSync(l.secrets, { recursive: true });
    fs.writeFileSync(l.token, `ffm_other_${'C'.repeat(43)}\n`);
    await assert.rejects(update(base, {}), /does not hold machine beast's credential/);
  } finally {
    fs.rmSync(base, { recursive: true, force: true });
  }
});

test('w615: worker update --voice-whisper turns the GPU Whisper on; without it the update carries daemon.json voice', () => {
  const root = path.join(os.tmpdir(), `ffw-update-voice-${process.pid}`);
  const l = layoutOf(root);
  const withVoice = { ...BEAST_CONFIG, voice: { enabled: true, model: 'large-v3-turbo', minFreeVramMiB: 4096 } };
  assert.deepEqual(daemonJson(planUpdate(root, BEAST_ROOT, withVoice, BEAST_TOKEN, {}), l, 'beast', undefined).voice, withVoice.voice, 'carried');
  assert.deepEqual(daemonJson(planUpdate(root, BEAST_ROOT, BEAST_CONFIG, BEAST_TOKEN, { voiceWhisper: 'large-v3-turbo' }), l, 'beast', undefined).voice, { enabled: true, model: 'large-v3-turbo' });
  assert.equal(daemonJson(planUpdate(root, BEAST_ROOT, withVoice, BEAST_TOKEN, { voiceWhisper: 'off' }), l, 'beast', undefined).voice?.constructor, Object);
  assert.equal((daemonJson(planUpdate(root, BEAST_ROOT, withVoice, BEAST_TOKEN, { voiceWhisper: 'off' }), l, 'beast', undefined).voice as { enabled: boolean }).enabled, false);
});

test('w5377: worker update --worker-fence sets or removes the fence key for its platform in daemon.json; unset carries it; writeLockExtra stays', () => {
  const root = path.join(os.tmpdir(), `ffw-update-fence-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { workerFence?: 'on' | 'off' }, platform: NodeJS.Platform) => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  const keys = { darwin: ['workerFence', 'seatbelt'], linux: ['writeLock', true], win32: ['workerIntegrity', 'low'] } as const;
  for (const platform of ['darwin', 'linux', 'win32'] as const) {
    const [key, value] = keys[platform];
    assert.equal(key in written(BEAST_CONFIG, {}, platform), false, `${platform}: no fence unless asked`);
    assert.equal(written(BEAST_CONFIG, { workerFence: 'on' }, platform)[key], value, `${platform}: on sets ${key}`);
    const had = { ...BEAST_CONFIG, [key]: value, writeLockExtra: ['D:/extra'] };
    assert.equal(written(had, {}, platform)[key], value, `${platform}: unset carries it`);
    const off = written(had, { workerFence: 'off' }, platform);
    assert.equal(key in off, false, `${platform}: off leaves no ${key} in the written daemon.json`);
    assert.deepEqual(off.writeLockExtra, ['D:/extra'], `${platform}: writeLockExtra stays`);
    assert.deepEqual(off.protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
    // Only this platform's key changes: another platform's key in a copied daemon.json is left alone.
    const other = Object.values(keys).find(([k]) => k !== key)!;
    assert.equal(written({ ...had, [other[0]]: other[1] }, { workerFence: 'off' }, platform)[other[0]], other[1]);
  }
  const cfg = { a: 1 };
  assert.equal(applyWorkerFence(cfg, undefined, 'linux'), cfg, 'unset: the very config');
  assert.equal(workerFenceLine('on', 'linux'), 'worker fence: on (writeLock)');
  assert.equal(workerFenceLine('on', 'darwin'), 'worker fence: on (workerFence)');
  assert.equal(workerFenceLine('on', 'win32'), 'worker fence: on (workerIntegrity)');
  assert.equal(workerFenceLine('off', 'linux'), 'worker fence: off');
});

test('w5554: worker update --worker-caps writes the mode to daemon.json as workerCaps; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-caps-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { workerCaps?: 'off' | 'warn' | 'enforce' }) => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, 'linux'), l, 'beast', undefined);
  assert.equal('workerCaps' in written(BEAST_CONFIG, {}), false, 'no key unless asked: absent means warn');
  for (const m of ['off', 'warn', 'enforce'] as const) assert.equal(written(BEAST_CONFIG, { workerCaps: m }).workerCaps, m);
  const had = { ...BEAST_CONFIG, workerCaps: 'enforce' };
  assert.equal(written(had, {}).workerCaps, 'enforce', 'unset carries it');
  assert.equal(written(had, { workerCaps: 'off' }).workerCaps, 'off', 'the switch replaces it');
  assert.deepEqual(written(had, { workerCaps: 'off' }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyWorkerCaps(cfg, undefined), cfg, 'unset: the very config');
});

test('w5554: --worker-caps takes off, warn or enforce and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--worker-caps', 'off']).opts, { root: '/r', 'worker-caps': 'off' });
  assert.equal(workerCapsFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'enforce'] as const) assert.equal(workerCapsFlag(m), m);
  for (const bad of ['ON', 'true', 'on', '']) assert.throws(() => workerCapsFlag(bad), /--worker-caps is off, warn or enforce/);
  const none = path.join(os.tmpdir(), `ffw-caps-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--worker-caps', 'maybe']), /--worker-caps is off, warn or enforce, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--worker-caps']), /--worker-caps is off, warn or enforce/);
  assert.equal(fs.existsSync(none), false);
});

test('w5768: worker update --rust-build-jobs writes n to daemon.json as rustBuildJobs, 0 deletes it; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-rustjobs-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { rustBuildJobs?: number }) => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, 'linux'), l, 'beast', undefined);
  assert.equal('rustBuildJobs' in written(BEAST_CONFIG, {}), false, 'no key unless asked: the default is unset');
  assert.equal(written(BEAST_CONFIG, { rustBuildJobs: 12 }).rustBuildJobs, 12);
  const had = { ...BEAST_CONFIG, rustBuildJobs: 12 };
  assert.equal(written(had, {}).rustBuildJobs, 12, 'unset carries it');
  assert.equal(written(had, { rustBuildJobs: 8 }).rustBuildJobs, 8, 'the number replaces it');
  assert.equal('rustBuildJobs' in written(had, { rustBuildJobs: 0 }), false, '0 deletes the key');
  assert.deepEqual(written(had, { rustBuildJobs: 0 }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyRustBuildJobs(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyRustBuildJobs({ a: 1, rustBuildJobs: 4 }, 0), { a: 1 });
  assert.deepEqual(applyRustBuildJobs({ a: 1 }, 0), { a: 1 }, '0 on a config without the key changes nothing');
});

test('w5768: --rust-build-jobs takes 0 to 256 and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--rust-build-jobs', '12']).opts, { root: '/r', 'rust-build-jobs': '12' });
  assert.equal(rustBuildJobsFlag(undefined), undefined);
  for (const [v, n] of [['1', 1], ['12', 12], ['256', 256], ['0', 0]] as const) assert.equal(rustBuildJobsFlag(v), n);
  for (const bad of ['', '257', '-1', '1.5', 'twelve', '1e1', ' 12', '1000']) assert.throws(() => rustBuildJobsFlag(bad), /--rust-build-jobs is a whole number from 1 to 256, or 0 to clear/, bad);
  const none = path.join(os.tmpdir(), `ffw-rustjobs-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--rust-build-jobs', '999']), /--rust-build-jobs is a whole number from 1 to 256, or 0 to clear, not "999"/);
  await assert.rejects(main(['update', '--root', none, '--rust-build-jobs']), /--rust-build-jobs is a whole number from 1 to 256/);
  assert.equal(fs.existsSync(none), false);
});

test('w5702: worker update --transcript-lock writes on or off to daemon.json as transcriptLock on Linux; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-tlock-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { transcriptLock?: 'on' | 'off' }) => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, 'linux'), l, 'beast', undefined);
  assert.equal('transcriptLock' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const m of ['on', 'off'] as const) assert.equal(written(BEAST_CONFIG, { transcriptLock: m }).transcriptLock, m);
  const had = { ...BEAST_CONFIG, transcriptLock: 'on' };
  assert.equal(written(had, {}).transcriptLock, 'on', 'unset carries it');
  assert.equal(written(had, { transcriptLock: 'off' }).transcriptLock, 'off', 'the switch replaces it');
  assert.deepEqual(written(had, { transcriptLock: 'off' }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyTranscriptLock(cfg, undefined, 'darwin'), cfg, 'unset: the very config, on any platform');
  assert.throws(() => applyTranscriptLock(cfg, 'on', 'darwin'), /Linux only/);
  assert.throws(() => applyTranscriptLock(cfg, 'off', 'win32'), /Linux only/);
});

test('w5702: --transcript-lock takes on or off and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--transcript-lock', 'on']).opts, { root: '/r', 'transcript-lock': 'on' });
  assert.equal(transcriptLockFlag(undefined), undefined);
  for (const m of ['on', 'off'] as const) assert.equal(transcriptLockFlag(m), m);
  for (const bad of ['ON', 'true', 'warn', '']) assert.throws(() => transcriptLockFlag(bad), /--transcript-lock is on or off/);
  const none = path.join(os.tmpdir(), `ffw-tlock-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--transcript-lock', 'maybe']), /--transcript-lock is on or off, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--transcript-lock']), /--transcript-lock is on or off/);
  assert.equal(fs.existsSync(none), false);
});

test('w5614: worker update --store-lock writes the mode to daemon.json as storeLock on every OS; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-slock-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { storeLock?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'linux') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('storeLock' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['linux', 'darwin', 'win32'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { storeLock: m }, p).storeLock, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, storeLock: 'on' };
  assert.equal(written(had, {}).storeLock, 'on', 'unset carries it');
  assert.equal(written(had, { storeLock: 'off' }).storeLock, 'off', 'the switch replaces it');
  assert.deepEqual(written(had, { storeLock: 'warn' }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyStoreLock(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyStoreLock(cfg, 'warn'), { a: 1, storeLock: 'warn' });
});

test('w5614: --store-lock takes off, warn or on and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--store-lock', 'warn']).opts, { root: '/r', 'store-lock': 'warn' });
  assert.equal(storeLockFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on'] as const) assert.equal(storeLockFlag(m), m);
  for (const bad of ['ON', 'true', 'enforce', '']) assert.throws(() => storeLockFlag(bad), /--store-lock is off, warn or on/);
  const none = path.join(os.tmpdir(), `ffw-slock-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--store-lock', 'maybe']), /--store-lock is off, warn or on, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--store-lock']), /--store-lock is off, warn or on/);
});

test('w7121: worker update --update-lock writes the mode to daemon.json as updateLock on every OS; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-ulock-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { updateLock?: 'warn' | 'enforce' }, platform: NodeJS.Platform = 'linux') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('updateLock' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['linux', 'darwin', 'win32'] as const) for (const m of ['warn', 'enforce'] as const) assert.equal(written(BEAST_CONFIG, { updateLock: m }, p).updateLock, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, updateLock: 'enforce' };
  assert.equal(written(had, {}).updateLock, 'enforce', 'unset carries it');
  assert.equal(written(had, { updateLock: 'warn' }).updateLock, 'warn', 'the switch replaces it');
  assert.deepEqual(written(had, { updateLock: 'warn' }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyUpdateLock(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyUpdateLock(cfg, 'enforce'), { a: 1, updateLock: 'enforce' });
});

test('w7121: --update-lock takes warn or enforce and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--update-lock', 'enforce']).opts, { root: '/r', 'update-lock': 'enforce' });
  assert.equal(updateLockFlag(undefined), undefined);
  for (const m of ['warn', 'enforce'] as const) assert.equal(updateLockFlag(m), m);
  for (const bad of ['ENFORCE', 'on', 'off', 'true', '']) assert.throws(() => updateLockFlag(bad), /--update-lock is warn or enforce/);
  const none = path.join(os.tmpdir(), `ffw-ulock-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--update-lock', 'maybe']), /--update-lock is warn or enforce, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--update-lock']), /--update-lock is warn or enforce/);
});

test('w5615: worker update --shared-lock writes the mode to daemon.json as sharedLock on every OS; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-shlock-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { sharedLock?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'linux') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('sharedLock' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['linux', 'darwin', 'win32'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { sharedLock: m }, p).sharedLock, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, sharedLock: 'on' };
  assert.equal(written(had, {}).sharedLock, 'on', 'unset carries it');
  assert.equal(written(had, { sharedLock: 'off' }).sharedLock, 'off', 'the switch replaces it');
  assert.deepEqual(written(had, { sharedLock: 'warn' }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applySharedLock(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applySharedLock(cfg, 'warn'), { a: 1, sharedLock: 'warn' });
});

test('w5615: --shared-lock takes off, warn or on and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--shared-lock', 'warn']).opts, { root: '/r', 'shared-lock': 'warn' });
  assert.equal(sharedLockFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on'] as const) assert.equal(sharedLockFlag(m), m);
  for (const bad of ['ON', 'true', 'enforce', '']) assert.throws(() => sharedLockFlag(bad), /--shared-lock is off, warn or on/);
  const none = path.join(os.tmpdir(), `ffw-shlock-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--shared-lock', 'maybe']), /--shared-lock is off, warn or on, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--shared-lock']), /--shared-lock is off, warn or on/);
});

test('w5862: worker update --medium-agent-folders writes the mode to daemon.json as mediumAgentFolders on every OS; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-mfold-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { mediumAgentFolders?: 'warn' | 'on' }, platform: NodeJS.Platform = 'linux') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('mediumAgentFolders' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['linux', 'darwin', 'win32'] as const) for (const m of ['warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { mediumAgentFolders: m }, p).mediumAgentFolders, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, mediumAgentFolders: 'on' };
  assert.equal(written(had, {}).mediumAgentFolders, 'on', 'unset carries it');
  assert.equal(written(had, { mediumAgentFolders: 'warn' }).mediumAgentFolders, 'warn', 'the switch replaces it');
  assert.deepEqual(written(had, { mediumAgentFolders: 'warn' }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyMediumAgentFolders(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyMediumAgentFolders(cfg, 'on'), { a: 1, mediumAgentFolders: 'on' });
});

test('w5862: --medium-agent-folders takes warn or on and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--medium-agent-folders', 'on']).opts, { root: '/r', 'medium-agent-folders': 'on' });
  assert.equal(mediumAgentFoldersFlag(undefined), undefined);
  for (const m of ['warn', 'on'] as const) assert.equal(mediumAgentFoldersFlag(m), m);
  for (const bad of ['ON', 'true', 'off', '']) assert.throws(() => mediumAgentFoldersFlag(bad), /--medium-agent-folders is warn or on/);
  const none = path.join(os.tmpdir(), `ffw-mfold-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--medium-agent-folders', 'maybe']), /--medium-agent-folders is warn or on, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--medium-agent-folders']), /--medium-agent-folders is warn or on/);
});

test('w5833: worker update --editor-tmpdir writes on or off to daemon.json as editorTmpdir on macOS and Linux; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-etmp-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { editorTmpdir?: 'on' | 'off' }, platform: NodeJS.Platform = 'linux') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('editorTmpdir' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['linux', 'darwin'] as const) for (const m of ['on', 'off'] as const) assert.equal(written(BEAST_CONFIG, { editorTmpdir: m }, p).editorTmpdir, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, editorTmpdir: 'on' };
  assert.equal(written(had, {}).editorTmpdir, 'on', 'unset carries it');
  assert.equal(written(had, { editorTmpdir: 'off' }).editorTmpdir, 'off', 'the switch replaces it');
  assert.deepEqual(written(had, { editorTmpdir: 'off' }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyEditorTmpdir(cfg, undefined, 'win32'), cfg, 'unset: the very config, on any platform');
  assert.deepEqual(applyEditorTmpdir(cfg, 'on', 'darwin'), { a: 1, editorTmpdir: 'on' });
  assert.throws(() => applyEditorTmpdir(cfg, 'on', 'win32'), /macOS and Linux only/);
  assert.throws(() => applyEditorTmpdir(cfg, 'off', 'win32'), /macOS and Linux only/);
  assert.throws(() => written(BEAST_CONFIG, { editorTmpdir: 'on' }, 'win32'), /macOS and Linux only/);
});

test('w5833: --editor-tmpdir takes on or off and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--editor-tmpdir', 'on']).opts, { root: '/r', 'editor-tmpdir': 'on' });
  assert.equal(editorTmpdirFlag(undefined), undefined);
  for (const m of ['on', 'off'] as const) assert.equal(editorTmpdirFlag(m), m);
  for (const bad of ['ON', 'true', 'warn', '']) assert.throws(() => editorTmpdirFlag(bad), /--editor-tmpdir is on or off/);
  const none = path.join(os.tmpdir(), `ffw-etmp-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--editor-tmpdir', 'maybe']), /--editor-tmpdir is on or off, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--editor-tmpdir']), /--editor-tmpdir is on or off/);
  assert.equal(fs.existsSync(none), false);
});

test('w6340: worker update --editor-fence writes true or false to daemon.json as editorFence on every OS, false too; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-efence-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { editorFence?: boolean }, platform: NodeJS.Platform = 'linux') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('editorFence' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['linux', 'darwin', 'win32'] as const) for (const m of [true, false]) assert.equal(written(BEAST_CONFIG, { editorFence: m }, p).editorFence, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, editorFence: true };
  assert.equal(written(had, {}).editorFence, true, 'unset carries it');
  assert.equal(written(had, { editorFence: false }).editorFence, false, 'false replaces it, and is written');
  assert.deepEqual(written(had, { editorFence: false }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyEditorFence(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyEditorFence(cfg, false), { a: 1, editorFence: false });
});

test('w6340: --editor-fence takes true or false and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--editor-fence', 'true']).opts, { root: '/r', 'editor-fence': 'true' });
  assert.equal(editorFenceFlag(undefined), undefined);
  assert.equal(editorFenceFlag('true'), true);
  assert.equal(editorFenceFlag('false'), false);
  for (const bad of ['TRUE', 'on', 'off', '1', '']) assert.throws(() => editorFenceFlag(bad), /--editor-fence is true or false/);
  const none = path.join(os.tmpdir(), `ffw-efence-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--editor-fence', 'maybe']), /--editor-fence is true or false, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--editor-fence']), /--editor-fence is true or false/);
  assert.equal(fs.existsSync(none), false);
});

test('w6340: worker update --worker-pref-fence writes true or false to daemon.json as workerPrefFence on macOS only, false too; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-pfence-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { workerPrefFence?: boolean }, platform: NodeJS.Platform = 'darwin') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('workerPrefFence' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const m of [true, false]) assert.equal(written(BEAST_CONFIG, { workerPrefFence: m }).workerPrefFence, m, String(m));
  const had = { ...BEAST_CONFIG, workerPrefFence: true };
  assert.equal(written(had, {}).workerPrefFence, true, 'unset carries it');
  assert.equal(written(had, { workerPrefFence: false }).workerPrefFence, false, 'false replaces it, and is written');
  const cfg = { a: 1 };
  assert.equal(applyWorkerPrefFence(cfg, undefined, 'win32'), cfg, 'unset: the very config, on any platform');
  assert.deepEqual(applyWorkerPrefFence(cfg, false, 'darwin'), { a: 1, workerPrefFence: false });
  for (const p of ['win32', 'linux'] as const) for (const m of [true, false]) {
    assert.throws(() => applyWorkerPrefFence(cfg, m, p), /macOS only/, `${p} ${m}`);
    assert.throws(() => written(BEAST_CONFIG, { workerPrefFence: m }, p), /macOS only/, `${p} ${m}`);
  }
});

test('w6340: --worker-pref-fence takes true or false and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--worker-pref-fence', 'false']).opts, { root: '/r', 'worker-pref-fence': 'false' });
  assert.equal(workerPrefFenceFlag(undefined), undefined);
  assert.equal(workerPrefFenceFlag('true'), true);
  assert.equal(workerPrefFenceFlag('false'), false);
  for (const bad of ['TRUE', 'on', 'off', '0', '']) assert.throws(() => workerPrefFenceFlag(bad), /--worker-pref-fence is true or false/);
  const none = path.join(os.tmpdir(), `ffw-pfence-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--worker-pref-fence', 'maybe']), /--worker-pref-fence is true or false, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--worker-pref-fence']), /--worker-pref-fence is true or false/);
  assert.equal(fs.existsSync(none), false);
});

test('w5863: worker update --path-fence writes on, warn or off to daemon.json as pathFence on macOS and Linux; unset carries it', () => {
  const root = path.join(os.tmpdir(), `ffw-update-pfence-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { pathFence?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'linux') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('pathFence' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['linux', 'darwin'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { pathFence: m }, p).pathFence, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, pathFence: 'off' };
  assert.equal(written(had, {}).pathFence, 'off', 'unset carries it');
  assert.equal(written(had, { pathFence: 'warn' }).pathFence, 'warn', 'the switch replaces it');
  assert.deepEqual(written(had, { pathFence: 'warn' }).protectedPaths, BEAST_CONFIG.protectedPaths, 'the other settings are carried');
  const cfg = { a: 1 };
  assert.equal(applyPathFence(cfg, undefined, 'win32'), cfg, 'unset: the very config, on any platform');
  assert.deepEqual(applyPathFence(cfg, 'off', 'darwin'), { a: 1, pathFence: 'off' });
  assert.throws(() => applyPathFence(cfg, 'off', 'win32'), /macOS and Linux only/);
  assert.throws(() => applyPathFence(cfg, 'warn', 'win32'), /macOS and Linux only/);
  assert.throws(() => written(BEAST_CONFIG, { pathFence: 'off' }, 'win32'), /macOS and Linux only/);
});

test('w5863: --path-fence takes on, warn or off and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--path-fence', 'warn']).opts, { root: '/r', 'path-fence': 'warn' });
  assert.equal(pathFenceFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on'] as const) assert.equal(pathFenceFlag(m), m);
  for (const bad of ['OFF', 'enforce', '']) assert.throws(() => pathFenceFlag(bad), /--path-fence is on, warn or off/);
  const none = path.join(os.tmpdir(), `ffw-pfence-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--path-fence', 'maybe']), /--path-fence is on, warn or off, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--path-fence']), /--path-fence is on, warn or off/);
  assert.equal(fs.existsSync(none), false);
});

test('w5377: --worker-fence takes on or off and refuses anything else, before the update touches anything', async () => {
  assert.deepEqual(parseArgs(['update', '--root', '/r', '--worker-fence', 'off']).opts, { root: '/r', 'worker-fence': 'off' });
  assert.equal(workerFenceFlag(undefined), undefined);
  assert.equal(workerFenceFlag('on'), 'on');
  assert.equal(workerFenceFlag('off'), 'off');
  for (const bad of ['ON', 'true', 'seatbelt', '']) assert.throws(() => workerFenceFlag(bad), /--worker-fence is on or off/);
  const none = path.join(os.tmpdir(), `ffw-fence-none-${process.pid}`);
  await assert.rejects(main(['update', '--root', none, '--worker-fence', 'maybe']), /--worker-fence is on or off, not "maybe"/);
  await assert.rejects(main(['update', '--root', none, '--worker-fence']), /--worker-fence is on or off/);
  assert.equal(fs.existsSync(none), false);
});

// ---------------------------------------------------------------- w629: an update over ssh finds its tools, and only succeeds on the target

test('worker update (w629): an ssh session\'s minimal PATH gets the standard tool folders, for the installer only', () => {
  // m5, 2026-10-07: `ssh benryding@m5` had /usr/bin:/bin:/usr/sbin:/sbin, and git-lfs 3.7.1 sat in /opt/homebrew/bin.
  const mac = (d: string) => ['/opt/homebrew/bin', '/usr/local/bin'].includes(d);
  assert.equal(withStandardPaths('/usr/bin:/bin:/usr/sbin:/sbin', 'darwin', mac, {}), '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', 'Homebrew first, as a shell has it');
  assert.equal(withStandardPaths('/usr/bin:/bin', 'darwin', (d) => d === '/Users/b/.local/bin', { HOME: '/Users/b' }), '/usr/bin:/bin:/Users/b/.local/bin', "Claude Code's native install, after");
  assert.equal(withStandardPaths('/opt/homebrew/bin:/usr/bin:/bin', 'darwin', mac, {}), '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin', 'a folder already there is not moved or repeated');
  assert.equal(withStandardPaths('/usr/bin:/bin', 'darwin', () => false, {}), '/usr/bin:/bin', 'only folders that exist');
  // Linux: no Homebrew; nodejs.org's node in ~/.local/node goes first (Ubuntu's own runs no TypeScript).
  const lin = (d: string) => ['/usr/local/bin', '/home/u/.local/node/bin', '/home/u/.local/bin'].includes(d);
  assert.equal(withStandardPaths('/usr/bin:/bin', 'linux', lin, { HOME: '/home/u' }), '/usr/local/bin:/home/u/.local/node/bin:/usr/bin:/bin:/home/u/.local/bin');
  const win = (d: string) => /Git\\cmd$|nodejs$/.test(d);
  const env = { ProgramFiles: 'C:\\Program Files' };
  assert.equal(
    withStandardPaths('C:\\Windows\\System32;C:\\Windows', 'win32', win, env),
    'C:\\Windows\\System32;C:\\Windows;C:\\Program Files\\Git\\cmd;C:\\Program Files\\nodejs',
    "Git for Windows and Node.js after the system's",
  );
  assert.equal(withStandardPaths('C:\\program files\\git\\CMD\\;C:\\Windows', 'win32', win, env), 'C:\\program files\\git\\CMD\\;C:\\Windows;C:\\Program Files\\nodejs', 'case and a trailing slash do not repeat it');
  // Claude Code: npm's shim (LothDesktop's) and the native install.
  assert.equal(
    withStandardPaths('C:\\Windows', 'win32', (d) => /npm$|\.local\\bin$/.test(d), { ...env, APPDATA: 'C:\\Users\\l\\AppData\\Roaming', USERPROFILE: 'C:\\Users\\l' }),
    'C:\\Windows;C:\\Users\\l\\.local\\bin;C:\\Users\\l\\AppData\\Roaming\\npm',
  );
});

test('worker update (w629): success only when the portal sees the daemon running the commit installed; else it says what it runs', () => {
  const target = '22b5f8b1c0ffee0000000000000000000000beef';
  const ok = updateVerdict(target, '22b5f8b', { online: true, daemon: '22b5f8b' }, 'm5');
  assert.equal(ok.ok, true);
  assert.match(ok.line, /m5 online running 22b5f8b, the commit installed, not outdated/);
  // m5, 2026-10-07: the refused run left 9ea8476 on disk and running, and was reported as current.
  const notInstalled = updateVerdict(target, '9ea8476', { online: true, daemon: '9ea8476' }, 'm5');
  assert.equal(notInstalled.ok, false);
  assert.match(notInstalled.line, /code on disk is 9ea8476, not 22b5f8b1c0ff: the new code was not installed/);
  const stillOld = updateVerdict(target, '22b5f8b', { online: true, daemon: '9ea8476' }, 'm5');
  assert.equal(stillOld.ok, false);
  assert.match(stillOld.line, /m5's daemon still runs 9ea8476, not 22b5f8b1c0ff/);
  assert.match(updateVerdict(target, '22b5f8b', { online: false }, 'm5').line, /does not see m5 online/);
  assert.match(updateVerdict(target, '22b5f8b', { online: true }, 'm5').line, /does not say which commit/, 'a portal that does not report it confirms nothing');
  assert.match(updateVerdict(target, '22b5f8b', undefined, 'm5').line, /did not answer/);
  // w8913: a cell refuses a daemon that dials it straight; that is its portalUrl, never the new code.
  assert.match(updateVerdict(target, '22b5f8b', undefined, 'm5', "the portal at x is a project's cell now").line, /^FAILED: nothing confirms m5 runs 22b5f8b1c0ff: the portal at x is a project's cell now/);
  const outdated = updateVerdict(target, '22b5f8b', { online: true, daemon: '22b5f8b', outdated: 'it speaks protocol 6, this portal 8' }, 'm5');
  assert.equal(outdated.ok, false);
  assert.match(outdated.line, /OUTDATED: it speaks protocol 6/);
  assert.equal(updateVerdict(target, '22b5', { online: true, daemon: '22b5' }, 'm5').ok, false, 'too short to name a commit');
});

test("w1596: the installer's Mac probe searches the home folder for clones only when it has a repo to find; a test install leaves the computer's own install alone", () => {
  // m3: `find $HOME -maxdepth 4` ran over ten minutes in a home folder full of sandboxes, on every install and update.
  assert.doesNotMatch(macProbeScript(''), /find "\$HOME"/);
  assert.match(macProbeScript('Final-Factory/FinalFactory'), /find "\$HOME" -maxdepth 4[\s\S]*\*\[:\/\]Final-Factory\/FinalFactory\|/);
  // --no-cleanup (a test install beside a real one): no clean-up, no leftover reaper, no tray, carried by its updates.
  const l = layoutOf('/tmp/ffw-t');
  const o = { root: l.root, portalUrl: 'http://p', token: 'ffm_t_x', maxSandboxes: 1, maxAgentsPerSandbox: 1, maxUnity: 1, repoUrl: 'r', service: 'com.fffactory.t', noCleanup: true } as InstallOptions;
  const cfg = daemonJson(o, l, 't', undefined);
  assert.deepEqual([cfg.leftovers, cfg.tray, (cfg.cleanup as { everyMinutes: number }).everyMinutes], [false, false, 0]);
  const m = { machineId: 't', service: 'com.fffactory.t', slots: 1, outside: [] } as unknown as Manifest;
  assert.equal(planUpdate(l.root, m, cfg, 'ffm_t_x', {}).noCleanup, true);
  assert.equal(planUpdate(l.root, m, { ...cfg, leftovers: undefined }, 'ffm_t_x', {}).noCleanup, undefined, 'a real install is never made one');
});

test('exec: lines come as they are printed, and a run past its limit is answered even when its child holds the output (w1993)', async (t) => {
  const dir = tmpDir('ffexec-', t);
  const js = (name: string, body: string) => {
    fs.writeFileSync(path.join(dir, name), body);
    return path.join(dir, name);
  };
  const lines: string[] = [];
  const r = await exec(process.execPath, [js('lines.js', "process.stdout.write('one\\ntw'); setTimeout(() => process.stdout.write('o\\nthree'), 50);")], { onLine: (l) => lines.push(l) });
  assert.equal(r.code, 0, r.stderr);
  assert.deepEqual(lines, ['one', 'two', 'three'], 'split on newlines across chunks, the last unterminated line at the end');
  // The child starts a grandchild that inherits its stdout and outlives it (a PowerShell job does this): 'close' never comes.
  const sleeper = js('sleeper.js', 'setTimeout(() => {}, 20000);');
  const parent = js('parent.js', `require('child_process').spawn(process.execPath, [${JSON.stringify(sleeper)}], { stdio: 'inherit' }); setInterval(() => {}, 1000);`);
  const t0 = Date.now();
  const held = await exec(process.execPath, [parent], { timeoutMs: 500 });
  assert.notEqual(held.code, 0, 'killed at its limit');
  assert.ok(Date.now() - t0 < 10_000, `answered in ${Date.now() - t0} ms, not when the grandchild ends (20 s)`);
});

test('worker install: a Dev Drive failure always says why (w2004: desktop-coosego\'s ended "could not be set up:")', () => {
  assert.match(devDriveFailure({ code: 1, stdout: 'making it...\nFAILED: Access is denied\n', stderr: '' }), /^FAILED: Access is denied \(exit 1; its log: .*mount\.log\)$/);
  const blank = devDriveFailure({ code: 1, stdout: 'attaching it...\nformatting it as a ReFS Dev Drive...\nFAILED:\n', stderr: '' });
  assert.match(blank, /^attaching it\.\.\. \| formatting it as a ReFS Dev Drive\.\.\. \| FAILED: \(exit 1;/, 'an empty FAILED line gives the last lines');
  assert.match(devDriveFailure({ code: 3, stdout: '', stderr: 'Missing closing brace\n' }), /^Missing closing brace \(exit 3;/);
  assert.match(devDriveFailure({ code: -1, stdout: '', stderr: '' }), /^devdrive\.ps1 printed no reason \(exit -1;/);
});

test('worker install: the clone uses the token the join brought, through a helper, and nothing without one (w2004)', () => {
  assert.equal(cloneEnv({ PATH: 'x' }), undefined);
  const e = cloneEnv({ PATH: 'x', FF_INSTALL_GH_TOKEN: ' ghp_FAKE ', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'a.b', GIT_CONFIG_VALUE_0: 'c' })!;
  assert.equal(e.GH_TOKEN, 'ghp_FAKE');
  assert.equal(e.GIT_TERMINAL_PROMPT, '0');
  assert.equal(e.GIT_CONFIG_COUNT, '3');
  assert.equal(e.GIT_CONFIG_KEY_0, 'a.b', 'a config already given is kept');
  assert.equal(e.GIT_CONFIG_KEY_1, 'credential.https://github.com.helper');
  assert.equal(e.GIT_CONFIG_VALUE_1, '', 'other helpers are reset first');
  assert.match(e.GIT_CONFIG_VALUE_2!, /password=\$GH_TOKEN/);
  assert.ok(!Object.entries(e).some(([k, v]) => k !== 'GH_TOKEN' && k !== 'FF_INSTALL_GH_TOKEN' && String(v).includes('ghp_FAKE')), 'the token is in GH_TOKEN only, not in a config value');
});

test("worker install (w58): a private repo's clone keeps the join's token for the daemon's and the sandboxes' fetches; a public one keeps none", async () => {
  const tmp = tmpDir('ffw-repoauth-');
  const l = { repo: path.join(tmp, 'repo'), secrets: path.join(tmp, 'secrets') };
  fs.mkdirSync(l.secrets);
  execFileSync('git', ['init', '--bare', '--quiet', l.repo]);
  const helpers = () => { try { return execFileSync('git', ['-C', l.repo, 'config', '--local', '--get-all', 'credential.https://github.com.helper'], { encoding: 'utf8' }).split('\n').filter((x, i, a) => i < a.length - 1); } catch { return []; } };
  // What git fetch asks its helpers for github.com (git-credential(1)), in the clone, with no prompt, as the daemon's git runs
  // (no session token: a worker running this test may carry one in GIT_CONFIG_* and GH_TOKEN).
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(GIT_CONFIG_|GH_TOKEN$)/.test(k)));
  const fill = () => execFileSync('git', ['-C', l.repo, 'credential', 'fill'], { input: 'protocol=https\nhost=github.com\n\n', encoding: 'utf8', env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' } });

  assert.equal(await keepRepoAuth(l, undefined, true), undefined, 'no token (an update): nothing changes');
  assert.deepEqual(helpers(), []);
  assert.equal(await keepRepoAuth(l, ' github_pat_FAKE ', true), true);
  assert.equal(fs.readFileSync(path.join(l.secrets, 'github-token'), 'utf8'), 'github_pat_FAKE\n');
  const h = helpers();
  assert.equal(h.length, 2);
  assert.equal(h[0], '', "the computer's other helpers are dropped first");
  assert.ok(!h.join('\n').includes('github_pat_FAKE'), 'the token is in the secrets file, not in the config');
  const got = fill();
  assert.match(got, /^username=x-access-token$/m);
  assert.match(got, /^password=github_pat_FAKE$/m, 'git gets the token for github.com');
  assert.equal(await keepRepoAuth(l, 'github_pat_FAKE2', true), true, 'again: the helper is replaced, not added twice');
  assert.equal(helpers().length, 2);
  assert.match(fill(), /^password=github_pat_FAKE2$/m);

  assert.equal(await keepRepoAuth(l, 'github_pat_FAKE', false), false, "a public repo (Final Factory's) keeps none");
  assert.deepEqual(helpers(), []);
  assert.ok(!fs.existsSync(path.join(l.secrets, 'github-token')));

  assert.equal(await repoIsPrivate(l.repo), false, 'a repo git reads with no login');
  assert.equal(await repoIsPrivate(path.join(tmp, 'nothing-here')), true, 'one it cannot read');
});

test('worker install (w58): a folder holding only what a Dev Drive install keeps in its host, from an install that never set up its daemon, takes a new install', () => {
  const tmp = tmpDir('ffw-hostonly-');
  const host = path.join(tmp, 'ffw');
  fs.mkdirSync(path.join(host, 'daemon'), { recursive: true });
  for (const f of ['devdrive.vhdx', 'devdrive.json']) fs.writeFileSync(path.join(host, f), '');
  fs.writeFileSync(path.join(host, 'moved.json'), JSON.stringify({ root: 'V:\ffw' }));
  assert.equal(rootState(host, 'cassidy-pc'), 'empty', "cassidy-pc's E:\ffw after its first install stopped");
  assert.deepEqual(preflightProblems({ ...GOOD, rootState: rootState(host, 'cassidy-pc') }, OPTS), []);
  fs.writeFileSync(path.join(host, 'daemon', 'daemon.json'), '{}');
  assert.equal(rootState(host, 'cassidy-pc'), 'other', 'the host of a working install (its daemon is there) is not taken');
  fs.rmSync(path.join(host, 'daemon', 'daemon.json'));
  fs.writeFileSync(path.join(host, 'notes.txt'), 'mine');
  assert.equal(rootState(host, 'cassidy-pc'), 'other', "a person's own file keeps it refused");
});

test('worker install: play-only stays on the record, so an update clones nothing either (w2004)', () => {
  const o = { portalUrl: 'https://p', service: 's', maxSandboxes: 1, repoUrl: 'https://github.com/x/y.git' };
  const m = manifestFor(undefined, { ...o, playOnly: true }, 'desktop-coosego', 'D:\\ffw', '2026-10-24T00:00:00Z', 'win32');
  assert.equal(m.playOnly, true);
  assert.equal(manifestFor(m, o, 'desktop-coosego', 'D:\\ffw', '2026-10-25T00:00:00Z', 'win32').playOnly, true, 'kept by an update that does not say it');
  assert.equal(manifestFor(undefined, o, 'beast', 'F:\\ffw', '2026-10-24T00:00:00Z', 'win32').playOnly, undefined);
});

test('worker install: an update keeps the elevated Dev Drive Defender record (w9852)', () => {
  const o = { portalUrl: 'https://p', service: 's', maxSandboxes: 1, repoUrl: 'https://github.com/x/y.git' };
  const rec = { letter: 'F', paths: ['F:\\ffw'], devDrive: true, trusted: true, performanceMode: true, excluded: true, defenderAvailable: true, checkedAt: '2026-12-18T22:57:00Z' };
  const prev = { ...manifestFor(undefined, o, 'beast', 'F:\\ffw', '2026-10-24T00:00:00Z', 'win32'), devDriveDefender: rec };
  assert.deepEqual(manifestFor(prev, o, 'beast', 'F:\\ffw', '2026-12-19T04:40:00Z', 'win32').devDriveDefender, rec, 'kept by an update');
  assert.equal(manifestFor(undefined, o, 'beast', 'F:\\ffw', '2026-10-24T00:00:00Z', 'win32').devDriveDefender, undefined);
});

test('worker install: an update carries every root.json key it does not decide, and still drops the ones it does (w9963)', () => {
  const o = { portalUrl: 'https://p', service: 's', maxSandboxes: 2, repoUrl: 'https://github.com/x/y.git' };
  const base = manifestFor(undefined, { ...o, firewallSuffix: '-t' }, 'lothdesktop', 'V:\\ffw', '2026-10-24T00:00:00Z', 'win32');
  const prev = { ...base, portalKeyPending: { at: 'x', error: 'y' }, laterRecord: { kept: true } } as typeof base & { laterRecord: unknown };
  const next = manifestFor(prev, o, 'lothdesktop', 'V:\\ffw', '2026-12-19T13:02:00Z', 'win32') as typeof prev;
  assert.deepEqual(next.laterRecord, { kept: true }, 'a key the installer does not know survives the rewrite');
  assert.equal(next.firewallSuffix, undefined, 'an owned key the update leaves out is still dropped');
  assert.deepEqual(next.portalKeyPending, { at: 'x', error: 'y' });
  assert.equal(next.slots, 2);
  assert.equal(next.updatedAt, '2026-12-19T13:02:00Z');
  assert.equal(next.installId, base.installId);
});

test('worker install: a portal whose project is no Unity game installs with no Unity editor, and its updates keep that (w57)', () => {
  // Lens Scout's join codes give maxUnity 0; without --no-unity the preflight still asks for at least one editor.
  assert.match(preflightProblems(GOOD, { ...OPTS, maxUnity: 0 }).join('\n'), /--max-unity must be a whole number from 1 to 8 \(got 0\)/);
  assert.deepEqual(preflightProblems(GOOD, { ...OPTS, maxUnity: 0, noUnity: true }), []);
  assert.match(preflightProblems(GOOD, { ...OPTS, maxUnity: 9, noUnity: true }).join('\n'), /from 0 to 8/);
  const o = { portalUrl: 'https://p', service: 's', maxSandboxes: 1, repoUrl: 'https://github.com/bryding/lens-scout.git' };
  const m = manifestFor(undefined, { ...o, noUnity: true }, 'cassidy-pc', 'V:\ffw', '2026-11-28T00:00:00Z', 'win32');
  assert.equal(m.noUnity, true);
  assert.equal(m.repoUrl, 'https://github.com/bryding/lens-scout.git');
  assert.equal(manifestFor(m, o, 'cassidy-pc', 'V:\ffw', '2026-11-29T00:00:00Z', 'win32').noUnity, true, 'kept by an update that does not say it');
  assert.equal(manifestFor(undefined, o, 'beast', 'F:\ffw', '2026-11-28T00:00:00Z', 'win32').noUnity, undefined, "Final Factory's installs: unchanged");
  const root = path.join(os.tmpdir(), `ffw-nounity-${process.pid}`);
  assert.equal(planUpdate(root, { ...BEAST_ROOT, noUnity: true }, BEAST_CONFIG, BEAST_TOKEN, {}).noUnity, true);
  assert.equal(planUpdate(root, BEAST_ROOT, BEAST_CONFIG, BEAST_TOKEN, {}).noUnity, undefined);
});

test("an update drops an older install's home mailbox note from root.json, keeping one inside the root or one the install names (w5402)", () => {
  const root = path.resolve('/ffw');
  const home = path.resolve('/home/u/.ff-factory/unity-slots');
  const named = path.resolve('/elsewhere/unity-slots');
  const task = { kind: 'task', name: 'FFFactoryDaemon', note: 'runs the daemon at logon' } as const;
  const outside = [{ kind: 'file' as const, name: home, note: 'the Unity slots mailbox every script finds (w469)' }, task, { kind: 'file' as const, name: named }];
  assert.deepEqual(dropStaleSlotsNote(outside, root), [task]);
  assert.deepEqual(dropStaleSlotsNote(outside, root, named), [task, { kind: 'file', name: named }]);
  assert.deepEqual(dropStaleSlotsNote([{ kind: 'file', name: path.join(root, 'unity-slots') }], root).length, 1);
});

test('w5959: worker update --tools-disk-lock writes toolsDiskLock to daemon.json on Windows only; unset carries it; anything but warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-tdl-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { toolsDiskLock?: 'warn' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('toolsDiskLock' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: warn)');
  for (const m of ['warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { toolsDiskLock: m }).toolsDiskLock, m, m);
  const had = { ...BEAST_CONFIG, toolsDiskLock: 'on' };
  assert.equal(written(had, {}).toolsDiskLock, 'on', 'unset carries it');
  assert.equal(written(had, { toolsDiskLock: 'warn' }).toolsDiskLock, 'warn', 'the way back replaces it');
  for (const p of ['linux', 'darwin'] as const) assert.throws(() => written(BEAST_CONFIG, { toolsDiskLock: 'on' }, p), /--tools-disk-lock: Windows only/);
  const cfg = { a: 1 };
  assert.equal(applyToolsDiskLock(cfg, undefined, 'linux'), cfg, 'unset: the very config, any OS');
  assert.deepEqual(applyToolsDiskLock(cfg, 'on', 'win32'), { a: 1, toolsDiskLock: 'on' });
  assert.equal(toolsDiskLockFlag(undefined), undefined);
  assert.equal(toolsDiskLockFlag('warn'), 'warn');
  for (const bad of ['off', 'ON', '']) assert.throws(() => toolsDiskLockFlag(bad), /--tools-disk-lock is warn or on/);
});

test('w6110: worker update --win-ci-first writes winCiFirst to daemon.json on Windows only; unset carries it; anything but off, warn or enforce is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-wcf-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { winCiFirst?: 'off' | 'warn' | 'enforce' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('winCiFirst' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: warn)');
  for (const m of ['off', 'warn', 'enforce'] as const) assert.equal(written(BEAST_CONFIG, { winCiFirst: m }).winCiFirst, m, m);
  const had = { ...BEAST_CONFIG, winCiFirst: 'enforce' };
  assert.equal(written(had, {}).winCiFirst, 'enforce', 'unset carries it');
  assert.equal(written(had, { winCiFirst: 'warn' }).winCiFirst, 'warn', 'the way back replaces it');
  for (const p of ['linux', 'darwin'] as const) assert.throws(() => written(BEAST_CONFIG, { winCiFirst: 'enforce' }, p), /--win-ci-first: Windows only/);
  const cfg = { a: 1 };
  assert.equal(applyWinCiFirst(cfg, undefined, 'linux'), cfg, 'unset: the very config, any OS');
  assert.deepEqual(applyWinCiFirst(cfg, 'enforce', 'win32'), { a: 1, winCiFirst: 'enforce' });
  assert.equal(winCiFirstFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'enforce']) assert.equal(winCiFirstFlag(m), m);
  for (const bad of ['on', 'ENFORCE', '']) assert.throws(() => winCiFirstFlag(bad), /--win-ci-first is off, warn or enforce/);
});

test('w6163: worker update --runner-priority writes runnerPriority to daemon.json on Windows only; unset carries it; anything but off, warn or enforce is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-rp-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { runnerPriority?: 'off' | 'warn' | 'enforce' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('runnerPriority' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const m of ['off', 'warn', 'enforce'] as const) assert.equal(written(BEAST_CONFIG, { runnerPriority: m }).runnerPriority, m, m);
  const had = { ...BEAST_CONFIG, runnerPriority: 'enforce' };
  assert.equal(written(had, {}).runnerPriority, 'enforce', 'unset carries it');
  assert.equal(written(had, { runnerPriority: 'warn' }).runnerPriority, 'warn', 'the way back replaces it');
  for (const p of ['linux', 'darwin'] as const) assert.throws(() => written(BEAST_CONFIG, { runnerPriority: 'enforce' }, p), /--runner-priority: Windows only/);
  const cfg = { a: 1 };
  assert.equal(applyRunnerPriority(cfg, undefined, 'linux'), cfg, 'unset: the very config, any OS');
  assert.deepEqual(applyRunnerPriority(cfg, 'enforce', 'win32'), { a: 1, runnerPriority: 'enforce' });
  assert.equal(runnerPriorityFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'enforce']) assert.equal(runnerPriorityFlag(m), m);
  for (const bad of ['on', 'ENFORCE', '']) assert.throws(() => runnerPriorityFlag(bad), /--runner-priority is off, warn or enforce/);
});

test('w6305: worker update --host-restage writes hostRestage to daemon.json on every OS; unset carries it; anything but warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-hr-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { hostRestage?: 'warn' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('hostRestage' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { hostRestage: m }, p).hostRestage, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, hostRestage: 'on' };
  assert.equal(written(had, {}).hostRestage, 'on', 'unset carries it');
  assert.equal(written(had, { hostRestage: 'warn' }).hostRestage, 'warn', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyHostRestage(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyHostRestage(cfg, 'on'), { a: 1, hostRestage: 'on' });
  assert.equal(hostRestageFlag(undefined), undefined);
  for (const m of ['warn', 'on']) assert.equal(hostRestageFlag(m), m);
  for (const bad of ['off', 'ON', 'enforce', '']) assert.throws(() => hostRestageFlag(bad), /--host-restage is warn or on/);
});

test('w7013: worker update --runner-env-heal writes runnerEnvHeal to daemon.json on every OS; unset carries it; anything but off, warn or enforce is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-reh-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { runnerEnvHeal?: 'off' | 'warn' | 'enforce' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('runnerEnvHeal' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn', 'enforce'] as const) assert.equal(written(BEAST_CONFIG, { runnerEnvHeal: m }, p).runnerEnvHeal, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, runnerEnvHeal: 'enforce' };
  assert.equal(written(had, {}).runnerEnvHeal, 'enforce', 'unset carries it');
  assert.equal(written(had, { runnerEnvHeal: 'warn' }).runnerEnvHeal, 'warn', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyRunnerEnvHeal(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyRunnerEnvHeal(cfg, 'enforce'), { a: 1, runnerEnvHeal: 'enforce' });

test('w7344: worker update --worker-ssh writes workerSsh to daemon.json on every OS; unset carries it; anything but off or refuse is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-wssh-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { workerSsh?: 'off' | 'refuse' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('workerSsh' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'refuse'] as const) assert.equal(written(BEAST_CONFIG, { workerSsh: m }, p).workerSsh, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, workerSsh: 'refuse' };
  assert.equal(written(had, {}).workerSsh, 'refuse', 'unset carries it');
  assert.equal(written(had, { workerSsh: 'off' }).workerSsh, 'off', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyWorkerSsh(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyWorkerSsh(cfg, 'refuse'), { a: 1, workerSsh: 'refuse' });
  assert.equal(workerSshFlag(undefined), undefined);
  for (const m of ['off', 'refuse']) assert.equal(workerSshFlag(m), m);
  for (const bad of ['on', 'REFUSE', '']) assert.throws(() => workerSshFlag(bad), /--worker-ssh is off or refuse/);
});

test('w7745: worker update --runner-place and --integrity-lock-game-data write their daemon.json keys on every OS, false too; unset carries them; healKeep remembers a lowering', () => {
  const root = path.join(os.tmpdir(), `ffw-update-rplace-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { runnerPlace?: 'warn' | 'move' | 'off'; workerIntegrityLockGameData?: boolean; workerTranscriptLabels?: boolean }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  const none = written(BEAST_CONFIG, {});
  assert.equal('runnerPlace' in none || 'workerIntegrityLockGameData' in none, false, 'no key unless asked');
  for (const p of ['win32', 'linux', 'darwin'] as const) {
    for (const m of ['warn', 'move', 'off'] as const) assert.equal(written(BEAST_CONFIG, { runnerPlace: m }, p).runnerPlace, m, `${p} ${m}`);
    for (const b of [true, false]) assert.equal(written(BEAST_CONFIG, { workerIntegrityLockGameData: b }, p).workerIntegrityLockGameData, b, `${p} ${b}`);
    for (const b of [true, false]) assert.equal(written(BEAST_CONFIG, { workerTranscriptLabels: b }, p).workerTranscriptLabels, b, `${p} transcript labels ${b}`);
  }
  const had = { ...BEAST_CONFIG, runnerPlace: 'move', workerIntegrityLockGameData: true };
  assert.equal(written(had, {}).runnerPlace, 'move', 'unset carries it');
  assert.equal(written(had, {}).workerIntegrityLockGameData, true, 'unset carries it');
  assert.equal(written({ ...had, workerTranscriptLabels: true }, {}).workerTranscriptLabels, true, 'unset carries transcript labels');
  assert.equal(written({ ...had, workerTranscriptLabels: true }, { workerTranscriptLabels: false }).workerTranscriptLabels, false, 'the way back replaces it');
  assert.equal(written(had, { runnerPlace: 'off', workerIntegrityLockGameData: false }).runnerPlace, 'off');
  assert.equal(written(had, { runnerPlace: 'off', workerIntegrityLockGameData: false }).workerIntegrityLockGameData, false, 'the way back replaces it');
  // The flags object the update takes carries daemon.json's own key names, so healKeep (shared/machineStandard.ts) sees them.
  assert.deepEqual(healKeep({}, { runnerPlace: 'warn', workerIntegrityLockGameData: false }), ['runnerPlace', 'workerIntegrityLockGameData']);
  assert.deepEqual(healKeep({ machineStandardKeep: ['runnerPlace', 'workerIntegrityLockGameData'] }, { runnerPlace: 'move', workerIntegrityLockGameData: true }), [], 'the standard value gives it back');
  assert.deepEqual(healExplicit({ runnerPlace: 'off', workerIntegrityLockGameData: false }), ['runnerPlace', 'workerIntegrityLockGameData']);
  const cfg = { a: 1 };
  assert.equal(applyRunnerPlace(cfg, undefined), cfg, 'unset: the very config');
  assert.equal(applyWorkerIntegrityLockGameData(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyRunnerPlace(cfg, 'move'), { a: 1, runnerPlace: 'move' });
  assert.deepEqual(applyWorkerIntegrityLockGameData(cfg, false), { a: 1, workerIntegrityLockGameData: false });
  assert.equal(runnerPlaceFlag(undefined), undefined);
  for (const m of ['warn', 'move', 'off']) assert.equal(runnerPlaceFlag(m), m);
  for (const bad of ['on', 'MOVE', '']) assert.throws(() => runnerPlaceFlag(bad), /--runner-place is warn, move or off/);
  assert.equal(integrityLockGameDataFlag(undefined), undefined);
  assert.equal(integrityLockGameDataFlag('on'), true);
  assert.equal(integrityLockGameDataFlag('off'), false);
  for (const bad of ['true', 'ON', '']) assert.throws(() => integrityLockGameDataFlag(bad), /--integrity-lock-game-data is on or off/);
  assert.equal(transcriptLabelsFlag(undefined), undefined);
  assert.equal(transcriptLabelsFlag('on'), true);
  assert.equal(transcriptLabelsFlag('off'), false);
  for (const bad of ['true', 'ON', '']) assert.throws(() => transcriptLabelsFlag(bad), /--transcript-labels is on or off/);
  assert.equal(applyWorkerTranscriptLabels(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyWorkerTranscriptLabels(cfg, false), { a: 1, workerTranscriptLabels: false });
  assert.deepEqual(applyWorkerTranscriptLabels(cfg, true), { a: 1, workerTranscriptLabels: true });
});
  assert.equal(runnerEnvHealFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'enforce']) assert.equal(runnerEnvHealFlag(m), m);
  for (const bad of ['on', 'ENFORCE', '']) assert.throws(() => runnerEnvHealFlag(bad), /--runner-env-heal is off, warn or enforce/);
});

test('w6367: worker update --long-runs writes longRuns to daemon.json on every OS; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-lr-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { longRuns?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('longRuns' in written(BEAST_CONFIG, {}), false, 'no key unless asked');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { longRuns: m }, p).longRuns, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, longRuns: 'on' };
  assert.equal(written(had, {}).longRuns, 'on', 'unset carries it');
  assert.equal(written(had, { longRuns: 'warn' }).longRuns, 'warn', 'the way back replaces it');
  assert.equal(written(had, { longRuns: 'off' }).longRuns, 'off', 'off replaces it too');
  const cfg = { a: 1 };
  assert.equal(applyLongRuns(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyLongRuns(cfg, 'on'), { a: 1, longRuns: 'on' });
  assert.equal(longRunsFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on']) assert.equal(longRunsFlag(m), m);
  for (const bad of ['enforce', 'ON', '']) assert.throws(() => longRunsFlag(bad), /--long-runs is off, warn or on/);
});

test('w6378: worker update --live-run-guard writes liveRunGuard to daemon.json on every OS; unset carries it; anything but off or warn is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-lrg-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { liveRunGuard?: 'off' | 'warn' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('liveRunGuard' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: warn)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn'] as const) assert.equal(written(BEAST_CONFIG, { liveRunGuard: m }, p).liveRunGuard, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, liveRunGuard: 'off' };
  assert.equal(written(had, {}).liveRunGuard, 'off', 'unset carries it');
  assert.equal(written(had, { liveRunGuard: 'warn' }).liveRunGuard, 'warn', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyLiveRunGuard(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyLiveRunGuard(cfg, 'off'), { a: 1, liveRunGuard: 'off' });
  assert.equal(liveRunGuardFlag(undefined), undefined);
  for (const m of ['off', 'warn']) assert.equal(liveRunGuardFlag(m), m);
  for (const bad of ['on', 'OFF', 'enforce', '']) assert.throws(() => liveRunGuardFlag(bad), /--live-run-guard is off or warn/);
});

test('w6599: worker update --read-log writes readLog to daemon.json on every OS; unset carries it; anything but off or warn is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-rl-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { readLog?: 'off' | 'warn' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('readLog' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: warn)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn'] as const) assert.equal(written(BEAST_CONFIG, { readLog: m }, p).readLog, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, readLog: 'off' };
  assert.equal(written(had, {}).readLog, 'off', 'unset carries it');
  assert.equal(written(had, { readLog: 'warn' }).readLog, 'warn', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyReadLog(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyReadLog(cfg, 'off'), { a: 1, readLog: 'off' });
  assert.equal(readLogFlag(undefined), undefined);
  for (const m of ['off', 'warn']) assert.equal(readLogFlag(m), m);
  for (const bad of ['on', 'OFF', 'enforce', '']) assert.throws(() => readLogFlag(bad), /--read-log is off or warn/);
});

test('w6412: worker update --editor-git-packages writes editorGitPackages to daemon.json on every OS; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-egp-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { editorGitPackages?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('editorGitPackages' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: warn)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { editorGitPackages: m }, p).editorGitPackages, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, editorGitPackages: 'off' };
  assert.equal(written(had, {}).editorGitPackages, 'off', 'unset carries it');
  assert.equal(written(had, { editorGitPackages: 'warn' }).editorGitPackages, 'warn', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyEditorGitPackages(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyEditorGitPackages(cfg, 'off'), { a: 1, editorGitPackages: 'off' });
  assert.equal(editorGitPackagesFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on']) assert.equal(editorGitPackagesFlag(m), m);
  for (const bad of ['yes', 'OFF', 'enforce', '']) assert.throws(() => editorGitPackagesFlag(bad), /--editor-git-packages is off, warn or on/);
});

test('w5616: worker update --slot-fence writes slotFence to daemon.json on every OS; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-sf-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { slotFence?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('slotFence' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: off)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { slotFence: m }, p).slotFence, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, slotFence: 'warn' };
  assert.equal(written(had, {}).slotFence, 'warn', 'unset carries it');
  assert.equal(written(had, { slotFence: 'off' }).slotFence, 'off', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applySlotFence(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applySlotFence(cfg, 'warn'), { a: 1, slotFence: 'warn' });
  assert.equal(slotFenceFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on']) assert.equal(slotFenceFlag(m), m);
  for (const bad of ['yes', 'WARN', 'enforce', '']) assert.throws(() => slotFenceFlag(bad), /--slot-fence is off, warn or on/);
});

test('w11505: worker update --own-temp writes ownTemp to daemon.json on every OS; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-ot-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { ownTemp?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('ownTemp' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: off)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { ownTemp: m }, p).ownTemp, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, ownTemp: 'warn' };
  assert.equal(written(had, {}).ownTemp, 'warn', 'unset carries it');
  assert.equal(written(had, { ownTemp: 'off' }).ownTemp, 'off', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyOwnTemp(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyOwnTemp(cfg, 'warn'), { a: 1, ownTemp: 'warn' });
  assert.equal(ownTempFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on']) assert.equal(ownTempFlag(m), m);
  for (const bad of ['yes', 'WARN', 'enforce', '']) assert.throws(() => ownTempFlag(bad), /--own-temp is off, warn or on/);
});

test('w11556: worker update --project-rules merges one project into childRuleModes on every OS and moves nothing else', () => {
  const root = path.join(os.tmpdir(), `ffw-update-pr-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { projectRules?: string }, platform: NodeJS.Platform) => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  const had = { ...BEAST_CONFIG, childFenceMode: 'warn', childRuleModes: { demo: { childGithubMode: 'warn' }, other: { childFenceMode: 'on' } } };
  for (const p of ['win32', 'linux', 'darwin'] as const) {
    assert.equal('childRuleModes' in written(BEAST_CONFIG, {}, p), false, 'no key unless asked');
    assert.deepEqual(written(had, {}, p).childRuleModes, had.childRuleModes, 'unset carries it');
    const next = written(had, { projectRules: 'demo:fence=on' }, p);
    assert.deepEqual(next, { ...written(had, {}, p), childRuleModes: { demo: { childGithubMode: 'warn', childFenceMode: 'on' }, other: { childFenceMode: 'on' } } }, p);
  }
  assert.equal(projectRulesFlag(undefined), undefined);
  assert.equal(projectRulesFlag('demo:github=off'), 'demo:github=off');
  for (const bad of ['', 'demo', 'demo:fence=yes']) assert.throws(() => projectRulesFlag(bad), /--project-rules is <project>:fence=/);
});

test('w11589: worker update --sandbox-root-lock writes sandboxRootLock to daemon.json; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-srl-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { sandboxRootLock?: 'off' | 'warn' | 'on' }) => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, 'win32'), l, 'beast', undefined);
  assert.equal('sandboxRootLock' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: warn)');
  for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { sandboxRootLock: m }).sandboxRootLock, m);
  const had = { ...BEAST_CONFIG, sandboxRootLock: 'on' };
  assert.equal(written(had, {}).sandboxRootLock, 'on', 'unset carries it');
  assert.equal(written(had, { sandboxRootLock: 'off' }).sandboxRootLock, 'off', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applySandboxRootLock(cfg, undefined), cfg, 'unset: the very config');
  assert.equal(sandboxRootLockFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on']) assert.equal(sandboxRootLockFlag(m), m);
  for (const bad of ['yes', 'WARN', 'enforce', '']) assert.throws(() => sandboxRootLockFlag(bad), /--sandbox-root-lock is off, warn or on/);
});

test('w11592: worker update --ffu-slots-lock writes ffuSlotsLock to daemon.json; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-fsl-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { ffuSlotsLock?: 'off' | 'warn' | 'on' }) => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, 'win32'), l, 'beast', undefined);
  assert.equal('ffuSlotsLock' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: warn)');
  for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { ffuSlotsLock: m }).ffuSlotsLock, m);
  const had = { ...BEAST_CONFIG, ffuSlotsLock: 'on' };
  assert.equal(written(had, {}).ffuSlotsLock, 'on', 'unset carries it');
  assert.equal(written(had, { ffuSlotsLock: 'off' }).ffuSlotsLock, 'off', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyFfuSlotsLock(cfg, undefined), cfg, 'unset: the very config');
  assert.equal(ffuSlotsLockFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on']) assert.equal(ffuSlotsLockFlag(m), m);
  for (const bad of ['yes', 'WARN', 'enforce', '']) assert.throws(() => ffuSlotsLockFlag(bad), /--ffu-slots-lock is off, warn or on/);
});

test('w5616: worker update --slot-claude-home writes slotClaudeHome to daemon.json on every OS; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-sch-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { slotClaudeHome?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('slotClaudeHome' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: off)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { slotClaudeHome: m }, p).slotClaudeHome, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, slotClaudeHome: 'warn' };
  assert.equal(written(had, {}).slotClaudeHome, 'warn', 'unset carries it');
  assert.equal(written(had, { slotClaudeHome: 'off' }).slotClaudeHome, 'off', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applySlotClaudeHome(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applySlotClaudeHome(cfg, 'warn'), { a: 1, slotClaudeHome: 'warn' });
  assert.equal(slotClaudeHomeFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on']) assert.equal(slotClaudeHomeFlag(m), m);
  for (const bad of ['yes', 'WARN', 'enforce', '']) assert.throws(() => slotClaudeHomeFlag(bad), /--slot-claude-home is off, warn or on/);
});

test('w5616: worker update --ffu-slot-lease writes ffuSlotLease to daemon.json on every OS; unset carries it; anything but off or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-fsl-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { ffuSlotLease?: 'off' | 'on' | 'start' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('ffuSlotLease' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: off)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'on', 'start'] as const) assert.equal(written(BEAST_CONFIG, { ffuSlotLease: m }, p).ffuSlotLease, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, ffuSlotLease: 'on' };
  assert.equal(written(had, {}).ffuSlotLease, 'on', 'unset carries it');
  assert.equal(written(had, { ffuSlotLease: 'off' }).ffuSlotLease, 'off', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyFfuSlotLease(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyFfuSlotLease(cfg, 'on'), { a: 1, ffuSlotLease: 'on' });
  assert.equal(ffuSlotLeaseFlag(undefined), undefined);
  for (const m of ['off', 'on', 'start']) assert.equal(ffuSlotLeaseFlag(m), m);
  for (const bad of ['yes', 'ON', 'warn', '']) assert.throws(() => ffuSlotLeaseFlag(bad), /--ffu-slot-lease is off, on or start/);
});

test('review w9084 L5: install.sh and install.ps1 take the same --ffu-slot-lease values as worker update', () => {
  const dir = path.dirname(fileURLToPath(import.meta.url));
  const sh = fs.readFileSync(path.join(dir, 'worker', 'install.sh'), 'utf8');
  const ps = fs.readFileSync(path.join(dir, 'worker', 'install.ps1'), 'utf8');
  const shSet = /--ffu-slot-lease\) case "\$\{2:-\}" in ([a-z|]+)\)/.exec(sh)?.[1]?.split('|');
  const psSet = /\[ValidateSet\(([^)]*)\)\]\[string\]\$FfuSlotLease/.exec(ps)?.[1]?.split(',').map((v) => v.trim().replace(/'/g, ''));
  for (const [name, set] of [['install.sh', shSet], ['install.ps1', psSet]] as const) {
    assert.ok(set, `${name}: the --ffu-slot-lease check is found`);
    assert.deepEqual([...set].sort(), ['off', 'on', 'start'], name);
    for (const m of set) assert.equal(ffuSlotLeaseFlag(m), m, `${name} ${m}: worker update takes it too`);
  }
});

test('w8814/w9593: worker update --ffu-cache-share writes ffuCacheShare to daemon.json on every OS; unset carries it; anything but off, cargo or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-fcs-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { ffuCacheShare?: 'off' | 'cargo' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('ffuCacheShare' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: off)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'cargo', 'on'] as const) assert.equal(written(BEAST_CONFIG, { ffuCacheShare: m }, p).ffuCacheShare, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, ffuCacheShare: 'cargo' };
  assert.equal(written(had, {}).ffuCacheShare, 'cargo', 'unset carries it');
  assert.equal(written(had, { ffuCacheShare: 'off' }).ffuCacheShare, 'off', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyFfuCacheShare(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyFfuCacheShare(cfg, 'cargo'), { a: 1, ffuCacheShare: 'cargo' });
  assert.deepEqual(applyFfuCacheShare(cfg, 'on'), { a: 1, ffuCacheShare: 'on' });
  assert.equal(ffuCacheShareFlag(undefined), undefined);
  for (const m of ['off', 'cargo', 'on']) assert.equal(ffuCacheShareFlag(m), m);
  for (const bad of ['yes', 'ON', 'warn', '']) assert.throws(() => ffuCacheShareFlag(bad), /--ffu-cache-share is off, cargo or on/);
});

test('w8623, w11366: worker update --ffu-take-sweep, --ffu-first-sweep, --dead-slot-cache, --ffu-take-admission, --runner-target-cap, --small-leavings and --player-cache write their daemon.json Mode key on every OS; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-sweep-${process.pid}`);
  const l = layoutOf(root);
  type Sweep = { ffuTakeSweep?: 'off' | 'warn' | 'on'; ffuFirstSweep?: 'off' | 'warn' | 'on'; deadSlotCache?: 'off' | 'warn' | 'on'; ffuTakeAdmission?: 'off' | 'warn' | 'on'; runnerTargetCap?: 'off' | 'warn' | 'on'; smallLeavings?: 'off' | 'warn' | 'on'; playerCache?: 'off' | 'warn' | 'on' };
  const written = (config: Record<string, unknown>, f: Sweep, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  const keys = [['ffuTakeSweep', 'ffuTakeSweepMode', 'ffu-take-sweep'], ['ffuFirstSweep', 'ffuFirstSweepMode', 'ffu-first-sweep'], ['deadSlotCache', 'deadSlotCacheMode', 'dead-slot-cache'], ['ffuTakeAdmission', 'ffuTakeAdmissionMode', 'ffu-take-admission'], ['runnerTargetCap', 'runnerTargetMode', 'runner-target-cap'], ['smallLeavings', 'smallLeavingsMode', 'small-leavings'], ['playerCache', 'playerCacheMode', 'player-cache']] as const;
  for (const [flag, key, opt] of keys) {
    assert.equal(key in written(BEAST_CONFIG, {}), false, `${key}: no key unless asked (absent: the daemon's warn)`);
    for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { [flag]: m }, p)[key], m, `${p} ${key} ${m}`);
    const had = { ...BEAST_CONFIG, [key]: 'on' };
    assert.equal(written(had, {})[key], 'on', `${key}: unset carries it`);
    assert.equal(written(had, { [flag]: 'off' })[key], 'off', `${key}: the way back replaces it`);
    assert.equal(written({ ...BEAST_CONFIG, machineStandard: 'heal' }, { [flag]: 'off' }).machineStandardKeep, undefined, `${key}: not a HEAL key, so no keep entry`);
    assert.equal(sweepModeFlag(opt, undefined), undefined);
    for (const m of ['off', 'warn', 'on']) assert.equal(sweepModeFlag(opt, m), m);
    for (const bad of ['yes', 'ON', 'enforce', '']) assert.throws(() => sweepModeFlag(opt, bad), new RegExp(`--${opt} is off, warn or on`));
  }
  const cfg = { a: 1 };
  assert.deepEqual(applySweepModes(cfg, {}), cfg, 'unset: the same content');
  assert.deepEqual(applySweepModes(cfg, { ffuTakeSweep: 'on', ffuFirstSweep: 'warn', deadSlotCache: 'off', ffuTakeAdmission: 'on', runnerTargetCap: 'warn', smallLeavings: 'on', playerCache: 'on' }), { a: 1, ffuTakeSweepMode: 'on', ffuFirstSweepMode: 'warn', deadSlotCacheMode: 'off', ffuTakeAdmissionMode: 'on', runnerTargetMode: 'warn', smallLeavingsMode: 'on', playerCacheMode: 'on' });
});

test('w6913: worker update --helper-heal writes helperHeal to daemon.json on every OS; unset carries it; anything but off, warn or on is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-hh-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { helperHeal?: 'off' | 'warn' | 'on' }, platform: NodeJS.Platform = 'win32') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('helperHeal' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: warn)');
  for (const p of ['win32', 'linux', 'darwin'] as const) for (const m of ['off', 'warn', 'on'] as const) assert.equal(written(BEAST_CONFIG, { helperHeal: m }, p).helperHeal, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, helperHeal: 'off' };
  assert.equal(written(had, {}).helperHeal, 'off', 'unset carries it');
  assert.equal(written(had, { helperHeal: 'warn' }).helperHeal, 'warn', 'the way back replaces it');
  const cfg = { a: 1 };
  assert.equal(applyHelperHeal(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyHelperHeal(cfg, 'on'), { a: 1, helperHeal: 'on' });
  assert.equal(helperHealFlag(undefined), undefined);
  for (const m of ['off', 'warn', 'on']) assert.equal(helperHealFlag(m), m);
  for (const bad of ['yes', 'WARN', 'enforce', '']) assert.throws(() => helperHealFlag(bad), /--helper-heal is off, warn or on/);
});

test('w6000: worker update --daemon-tmpdir writes daemonTmpdir to daemon.json on every OS; unset carries it; anything but on or off is refused', () => {
  const root = path.join(os.tmpdir(), `ffw-update-dtmp-${process.pid}`);
  const l = layoutOf(root);
  const written = (config: Record<string, unknown>, f: { daemonTmpdir?: 'on' | 'off' }, platform: NodeJS.Platform = 'linux') => daemonJson(planUpdate(root, BEAST_ROOT, config, BEAST_TOKEN, f, platform), l, 'beast', undefined);
  assert.equal('daemonTmpdir' in written(BEAST_CONFIG, {}), false, 'no key unless asked (absent: on)');
  for (const p of ['linux', 'darwin', 'win32'] as const) for (const m of ['on', 'off'] as const) assert.equal(written(BEAST_CONFIG, { daemonTmpdir: m }, p).daemonTmpdir, m, `${p} ${m}`);
  const had = { ...BEAST_CONFIG, daemonTmpdir: 'off' };
  assert.equal(written(had, {}).daemonTmpdir, 'off', 'unset carries it');
  assert.equal(written(had, { daemonTmpdir: 'on' }).daemonTmpdir, 'on', 'the switch replaces it');
  const cfg = { a: 1 };
  assert.equal(applyDaemonTmpdirSetting(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyDaemonTmpdirSetting(cfg, 'off'), { a: 1, daemonTmpdir: 'off' });
  assert.equal(daemonTmpdirFlag(undefined), undefined);
  assert.equal(daemonTmpdirFlag('off'), 'off');
  assert.throws(() => daemonTmpdirFlag('yes'), /--daemon-tmpdir is on or off/);
  assert.throws(() => daemonTmpdirFlag(''), /--daemon-tmpdir is on or off/);
});

test('w6919: a failed portal-key fetch is recorded in root.json, and the next install or update tries again', async () => {
  const { keyPending } = await import('./worker/worker.ts');
  const now = '2026-11-28T00:00:00Z';
  const failed = keyPending(undefined, { skip: 'the portal did not answer', failed: true }, false, now);
  assert.deepEqual(failed, { at: now, error: 'the portal did not answer' });
  assert.equal(keyPending(failed, { skip: 'the portal did not answer', failed: true }, true, now), undefined, '--no-ssh asks for no key');
  assert.equal(keyPending(undefined, { skip: 'no sshd here' }, false, now), undefined, 'a skip that is not a failure records nothing');
  assert.equal(keyPending(failed, { file: '/Users/u/.ssh/authorized_keys' }, false, now), failed, 'the install step deletes it once the key is placed');
  const root = path.join(os.tmpdir(), `ffw-keypending-${process.pid}`);
  assert.equal(planUpdate(root, BEAST_ROOT, { ...BEAST_CONFIG, leftovers: false }, BEAST_TOKEN, {}).ssh, false, 'a test install with no key, none pending: none asked');
  assert.equal(planUpdate(root, BEAST_ROOT, BEAST_CONFIG, BEAST_TOKEN, {}).ssh, true, 'w6913: a real one asks every update (placed only where an sshd answers)');
  assert.equal(keyPending(failed, { skip: 'no sshd answers', noSshd: true }, false, now), undefined, 'w6913: no sshd is no failure, and drops an old record');
  assert.equal(planUpdate(root, { ...BEAST_ROOT, portalKeyPending: failed }, BEAST_CONFIG, BEAST_TOKEN, {}).ssh, true, 'a pending key: the update fetches it again');
  assert.equal(planUpdate(root, { ...BEAST_ROOT, portalKeyPending: failed }, BEAST_CONFIG, BEAST_TOKEN, { ssh: false }).ssh, false, '--no-ssh still wins');
  const m = manifestFor({ ...BEAST_ROOT, portalKeyPending: failed }, planUpdate(root, BEAST_ROOT, BEAST_CONFIG, BEAST_TOKEN, {}), 'beast', root, now);
  assert.deepEqual(m.portalKeyPending, failed, 'an update keeps the record until the key is placed');
});

test('w6919: a Mac or Linux root holding only the pinned node tools.sh placed is still empty for the first install', { skip: process.platform === 'win32' && 'the pinned node is placed by tools.sh on Mac and Linux' }, () => {
  const root = tmpDir('ffw-toolsonly-');
  fs.mkdirSync(path.join(root, 'daemon', 'node-v24.22.1', 'bin'), { recursive: true });
  fs.mkdirSync(path.join(root, 'daemon', 'node-package'));
  assert.equal(rootState(root), 'empty');
  fs.writeFileSync(path.join(root, 'notes.txt'), '');
  assert.notEqual(rootState(root), 'empty');
});

test('w6913 (sixth review): only the node and ffu-server groups show the install made rules, never the slot group the lab script shares', () => {
  assert.deepEqual(installOnlyGroups(undefined), ['Final Factory agent node', 'Final Factory ffu-server']);
  assert.deepEqual(installOnlyGroups('t1'), ['Final Factory agent node t1', 'Final Factory ffu-server t1']);
  assert.ok(!installOnlyGroups(undefined).some((g) => /player slot|Unity/i.test(g)));
});

test('w7343: worker update --worker-isolation writes workerIsolation, off or its parts in order; anything else is refused', () => {
  const cfg = { a: 1 };
  assert.equal(applyWorkerIsolation(cfg, undefined), cfg, 'unset: the very config');
  assert.deepEqual(applyWorkerIsolation(cfg, 'home+path'), { a: 1, workerIsolation: 'home+path' });
  assert.equal(workerIsolationFlag(undefined), undefined);
  assert.equal(workerIsolationFlag('off'), 'off');
  assert.equal(workerIsolationFlag('configs+path'), 'configs+path');
  for (const bad of ['on', 'OFF', 'configs,', 'configs home', 'home;path', 'path+configs', 'configs+home', 'configs,path', '']) assert.throws(() => workerIsolationFlag(bad), /--worker-isolation is one of off, configs/, bad);
});

test('w7957: withStrictKey keeps one strict line for the portal key: replaced in place, duplicates out, from= never dropped', () => {
  const V6 = 'fd7a:115c:a1e0::7b01:ac61';
  const strict = PORTAL_LINE.replace('from="100.124.172.97"', `from="100.124.172.97,${V6}"`);
  assert.equal(fromOf(strict), `100.124.172.97,${V6}`);
  assert.equal(fromOf(`no-pty,from="1.2.3.4" ssh-ed25519 AAAA`), '1.2.3.4');
  assert.equal(fromOf(`ssh-ed25519 AAAA from="x"`), undefined);
  assert.equal(fromOf(`FROM="5.6.7.8" ssh-ed25519 AAAA`), '5.6.7.8', 'sshd reads option names in any case');
  const bare = PORTAL_LINE.replace(/^from="[^"]*",/, '');
  // A hand-pasted bare line and a duplicate, around another key and a comment.
  const before = `# keys\n${bare}\n${OTHER}\n${PORTAL_LINE}\n`;
  const r = withStrictKey(before, strict);
  assert.deepEqual(r, { text: `# keys\n${strict}\n${OTHER}\n`, changed: true, existed: true, duplicates: 1 });
  // A rerun changes nothing.
  assert.deepEqual(withStrictKey(r.text, strict), { text: r.text, changed: false, existed: true, duplicates: 0 });
  // The portal could not read its addresses: the line keeps its from=, duplicates still go.
  const kept = withStrictKey(`${strict}\n${strict}\n`, bare);
  assert.deepEqual(kept, { text: `${strict}\n`, changed: true, existed: true, duplicates: 1, keptFrom: true });
  // No line yet: added at the end.
  assert.deepEqual(withStrictKey(`${OTHER}\n`, strict), { text: `${OTHER}\n${strict}\n`, changed: true, existed: false, duplicates: 0 });
});

test(`w8913: whoami reads a cell's 403 "not from the hub" as a wrong portalUrl, and any other 403 as before`, async () => {
  const answer = (status: number, body: string) => (async () => new Response(body, { status })) as unknown as typeof fetch;
  const cell = await whoami('http://127.0.0.1:8891', 't', answer(403, '{"error":"refused: not from the hub"}'));
  assert.equal(cell.ok, false);
  assert.ok(!cell.ok && cell.cell === true);
  assert.match(!cell.ok ? cell.error : '', /^the portal at http:\/\/127\.0\.0\.1:8891 is a project's cell now .* <hub>\/p\/<project>/);
  const other = await whoami('http://127.0.0.1:8891', 't', answer(403, '{"error":"forbidden"}'));
  assert.deepEqual(other, { ok: false, error: 'the portal answered 403' });
});
