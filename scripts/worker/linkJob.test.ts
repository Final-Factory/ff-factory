// The update job a daemon starts when the portal asks over its link (w1596, scripts/worker/linkJob.ts): the update, and the
// rollback when the new daemon does not come back. The installer and the OS are stand-ins here; scripts/worker/test/link-e2e.ts
// runs the real ones on a real Windows PC and a real Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PUT_BACK, runJob, runLocked, toolsTimedOut, updateFlagsOf, type JobDeps } from './linkJob.ts';
import { updateLockFile } from './updateLock.ts';
import { jobName, jobPlist, launchJob } from '../../machine/osJob.ts';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { installScript, jobRemoveScript, jobScript, jobTaskXml, rollbackScript } from '../../server/machineDeployWin.ts';
import type { UpdateJob } from '../../machine/selfUpdate.ts';

const NEW = 'b'.repeat(40);
const OLD = 'a'.repeat(12);

/** A machine: its daemon code folders, what the portal sees, and the steps taken. */
function machine(o: { updateOk?: boolean; updateSwaps?: boolean; comesBack?: 'new' | 'old' | 'never'; swapFails?: boolean } = {}) {
  const folders = { app: OLD as string | undefined, 'app.old': undefined as string | undefined };
  let running: string | undefined = OLD;
  const steps: string[] = [];
  let t = 0;
  const deps: JobDeps = {
    say: () => undefined,
    async update() {
      steps.push('update');
      if (o.updateSwaps !== false) {
        folders['app.old'] = folders.app;
        folders.app = NEW.slice(0, 12);
        running = o.comesBack === 'never' || o.comesBack === 'old' ? undefined : NEW.slice(0, 12);
      }
      return !!o.updateOk;
    },
    tools: async () => 0,
    uninstall: async () => void steps.push('uninstall'),
    version: (which) => folders[which],
    async swapBack() {
      steps.push('swapBack');
      if (o.swapFails) throw new Error('a process still has a file open there');
      [folders.app, folders['app.old']] = [folders['app.old'], undefined];
      running = o.comesBack === 'never' ? undefined : folders.app;
    },
    async restart() {
      steps.push('restart');
    },
    view: async () => (running ? { online: true, daemon: running } : { online: false }),
    save: (j) => void steps.push(`save ${j.before}`),
    sleep: async (ms) => void (t += ms),
    now: () => t,
  };
  return { deps, steps, folders };
}

const job = (extra: Partial<UpdateJob> = {}): UpdateJob => ({ id: 'j1', form: 'update', commit: NEW, root: '/r', appDir: '/r/daemon', service: 'FFFactoryDaemon', createdAt: '', phase: 'running', ...extra });

test('w1596: an update the portal sees through is done; the commit before is kept for a rollback', async () => {
  const m = machine({ updateOk: true });
  const j = job();
  const r = await runJob(j, m.deps);
  assert.deepEqual([r.ok, r.exit, r.before, r.after, r.rollback], [true, 0, OLD, NEW.slice(0, 12), undefined]);
  assert.deepEqual(m.steps, [`save ${OLD}`, 'update']);
});

test('w1596: a new daemon that does not come back is put back by the job: app.old in place, restarted, seen again', async () => {
  const m = machine({ updateOk: false, comesBack: 'old' });
  const r = await runJob(job(), m.deps);
  assert.equal(r.ok, false);
  assert.equal(r.rollback, 'ok');
  assert.equal(r.after, OLD, 'the old code is in app again');
  assert.match(r.note ?? '', /did not come back healthy, so the job put aaaaaaaaa back/);
  assert.deepEqual(m.steps, [`save ${OLD}`, 'update', 'swapBack']);
});

test('w1596: when the code put back does not come online either, it is restarted once and the report says it needs a person', async () => {
  const m = machine({ updateOk: false, comesBack: 'never' });
  const r = await runJob(job(), m.deps);
  assert.equal(r.rollback, 'failed');
  assert.match(r.note ?? '', /is not online either: it needs a person/);
  assert.deepEqual(m.steps.slice(-2), ['swapBack', 'restart'], 'one restart after a minute');
  assert.ok(PUT_BACK.waitMs > PUT_BACK.restartAfterMs);
});

test('w1596: a rollback that cannot move the folders says so; an update that never swapped the code rolls nothing back', async () => {
  const stuck = await runJob(job(), machine({ updateOk: false, comesBack: 'old', swapFails: true }).deps);
  assert.equal(stuck.rollback, 'failed');
  assert.match(stuck.note ?? '', /putting aaaaaaaaa back failed: a process still has a file open there/);

  const m = machine({ updateOk: false, updateSwaps: false });
  const r = await runJob(job(), m.deps);
  assert.equal(r.rollback, undefined, 'nothing to put back');
  assert.match(r.note ?? '', /did not put the new code in place; the daemon on aaaaaaaaa keeps working/);
  assert.ok(!m.steps.includes('swapBack'));
});

test('w1596: a job a reboot cut off only checks: the new daemon seen is done; one not seen is put back', async () => {
  const seen = machine();
  Object.assign(seen.folders, { app: NEW.slice(0, 12), 'app.old': OLD });
  seen.deps.view = async () => ({ online: true, daemon: NEW.slice(0, 12) });
  const ok = await runJob(job({ before: OLD }), seen.deps, true);
  assert.equal(ok.ok, true);
  assert.ok(!seen.steps.includes('update'), 'the installer is not run again');

  const lost = machine({ comesBack: 'old' });
  Object.assign(lost.folders, { app: NEW.slice(0, 12), 'app.old': OLD });
  lost.deps.view = async () => (lost.folders.app === OLD ? { online: true, daemon: OLD } : { online: false });
  const back = await runJob(job({ before: OLD }), lost.deps, true);
  assert.equal(back.rollback, 'ok');
  assert.ok(lost.steps.includes('swapBack'));
});

test('w5768: rustBuildJobs goes through to the installer update as named, 0 included; unnamed and a value off the wire are not passed', () => {
  for (const n of [0, 1, 12, 256]) assert.deepEqual(updateFlagsOf('/src', { rustBuildJobs: n }), { source: '/src', rustBuildJobs: n });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  for (const bad of [-1, 257, 1.5, NaN, '12', null]) assert.deepEqual(updateFlagsOf('/src', { rustBuildJobs: bad as never }), { source: '/src' }, String(bad));
});

test('w5554: the worker caps mode goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  for (const m of ['off', 'warn', 'enforce'] as const) assert.deepEqual(updateFlagsOf('/src', { workerCaps: m }), { source: '/src', workerCaps: m });
  assert.deepEqual(updateFlagsOf('/src', { workerCaps: 'off', workerFence: 'on' }), { source: '/src', workerFence: 'on', workerCaps: 'off' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  // w5959: the tools disk lock, warn or on from the wire; anything else is dropped, never guessed at.
  for (const m of ['warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { toolsDiskLock: m }), { source: '/src', toolsDiskLock: m });
  assert.deepEqual(updateFlagsOf('/src', { toolsDiskLock: 'off' as never }), { source: '/src' });
  // w6110: win ci first, off, warn or enforce from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'enforce'] as const) assert.deepEqual(updateFlagsOf('/src', { winCiFirst: m }), { source: '/src', winCiFirst: m });
  assert.deepEqual(updateFlagsOf('/src', { winCiFirst: 'on' as never }), { source: '/src' });
  // w6163: runner priority, off, warn or enforce from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'enforce'] as const) assert.deepEqual(updateFlagsOf('/src', { runnerPriority: m }), { source: '/src', runnerPriority: m });
  assert.deepEqual(updateFlagsOf('/src', { runnerPriority: 'on' as never }), { source: '/src' });
  // w7745: runner place, warn, move or off from the wire; anything else is dropped.
  for (const m of ['warn', 'move', 'off'] as const) assert.deepEqual(updateFlagsOf('/src', { runnerPlace: m }), { source: '/src', runnerPlace: m });
  assert.deepEqual(updateFlagsOf('/src', { runnerPlace: 'on' as never }), { source: '/src' });
  // w7745: the integrity lock's on and off from the wire become daemon.json's boolean, off as false (a lowering, not an unset flag); anything else is dropped.
  assert.deepEqual(updateFlagsOf('/src', { integrityLockGameData: 'on' }), { source: '/src', workerIntegrityLockGameData: true });
  assert.deepEqual(updateFlagsOf('/src', { integrityLockGameData: 'off' }), { source: '/src', workerIntegrityLockGameData: false });
  assert.deepEqual(updateFlagsOf('/src', { integrityLockGameData: 'warn' as never }), { source: '/src' });
  assert.deepEqual(updateFlagsOf('/src', { transcriptLabels: 'on' }), { source: '/src', workerTranscriptLabels: true });
  assert.deepEqual(updateFlagsOf('/src', { transcriptLabels: 'off' }), { source: '/src', workerTranscriptLabels: false });
  assert.deepEqual(updateFlagsOf('/src', { transcriptLabels: 'warn' as never }), { source: '/src' });
  // w6305: host restage, warn or on from the wire; anything else is dropped.
  for (const m of ['warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { hostRestage: m }), { source: '/src', hostRestage: m });
  assert.deepEqual(updateFlagsOf('/src', { hostRestage: 'off' as never }), { source: '/src' });
  // w6367: long runs, off, warn or on from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { longRuns: m }), { source: '/src', longRuns: m });
  assert.deepEqual(updateFlagsOf('/src', { longRuns: 'enforce' as never }), { source: '/src' });
  // w7013: the runner environment heal, off, warn or enforce from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'enforce'] as const) assert.deepEqual(updateFlagsOf('/src', { runnerEnvHeal: m }), { source: '/src', runnerEnvHeal: m });
  assert.deepEqual(updateFlagsOf('/src', { runnerEnvHeal: 'on' as never }), { source: '/src' });
  // w7344: the worker ssh switch, off or refuse from the wire; anything else is dropped.
  for (const m of ['off', 'refuse'] as const) assert.deepEqual(updateFlagsOf('/src', { workerSsh: m }), { source: '/src', workerSsh: m });
  assert.deepEqual(updateFlagsOf('/src', { workerSsh: 'on' as never }), { source: '/src' });
  // w6378: live-run guard, off or warn from the wire; anything else is dropped.
  for (const m of ['off', 'warn'] as const) assert.deepEqual(updateFlagsOf('/src', { liveRunGuard: m }), { source: '/src', liveRunGuard: m });
  assert.deepEqual(updateFlagsOf('/src', { liveRunGuard: 'on' as never }), { source: '/src' });
  // w6599: read log, off or warn from the wire; anything else is dropped.
  for (const m of ['off', 'warn'] as const) assert.deepEqual(updateFlagsOf('/src', { readLog: m }), { source: '/src', readLog: m });
  assert.deepEqual(updateFlagsOf('/src', { readLog: 'on' as never }), { source: '/src' });
  // w6913: install_helpers is gone (every update makes the helpers); an old portal's flag is dropped.
  assert.deepEqual(updateFlagsOf('/src', { installHelpers: true } as never), { source: '/src' });
  // w6412: editor git packages, off, warn or on from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { editorGitPackages: m }), { source: '/src', editorGitPackages: m });
  assert.deepEqual(updateFlagsOf('/src', { editorGitPackages: 'enforce' as never }), { source: '/src' });
  // w5616: slot fence, off, warn or on from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { slotFence: m }), { source: '/src', slotFence: m });
  assert.deepEqual(updateFlagsOf('/src', { slotFence: 'enforce' as never }), { source: '/src' });
  // w11505: own temp folder, off, warn or on from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { ownTemp: m }), { source: '/src', ownTemp: m });
  assert.deepEqual(updateFlagsOf('/src', { ownTemp: 'enforce' as never }), { source: '/src' });
  // w11556: one project's rules, exactly the form from the wire; anything else is dropped.
  assert.deepEqual(updateFlagsOf('/src', { projectRules: 'demo:fence=on' }), { source: '/src', projectRules: 'demo:fence=on' });
  assert.deepEqual(updateFlagsOf('/src', { projectRules: 'demo:fence=on;ls' }), { source: '/src' });
  // w11589: the sandboxes root's lock, off, warn or on from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { sandboxRootLock: m }), { source: '/src', sandboxRootLock: m });
  assert.deepEqual(updateFlagsOf('/src', { sandboxRootLock: 'enforce' as never }), { source: '/src' });
  // w11592: the ffu slots folder's lock, off, warn or on from the wire; anything else is dropped.
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { ffuSlotsLock: m }), { source: '/src', ffuSlotsLock: m });
  assert.deepEqual(updateFlagsOf('/src', { ffuSlotsLock: 'enforce' as never }), { source: '/src' });
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { slotClaudeHome: m }), { source: '/src', slotClaudeHome: m });
  assert.deepEqual(updateFlagsOf('/src', { slotClaudeHome: 'enforce' as never }), { source: '/src' });
  // w5616: ffu slot lease, off or on from the wire; anything else is dropped.
  for (const m of ['off', 'on', 'start'] as const) assert.deepEqual(updateFlagsOf('/src', { ffuSlotLease: m }), { source: '/src', ffuSlotLease: m });
  assert.deepEqual(updateFlagsOf('/src', { ffuSlotLease: 'warn' as never }), { source: '/src' });
  // w8814/w9593: ffu cache share, off, cargo or on from the wire; anything else is dropped.
  for (const m of ['off', 'cargo', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { ffuCacheShare: m }), { source: '/src', ffuCacheShare: m });
  assert.deepEqual(updateFlagsOf('/src', { ffuCacheShare: 'warn' as never }), { source: '/src' });
  // w8623, w11366: the delete rules' switches, off, warn or on from the wire; anything else is dropped.
  for (const k of ['ffuTakeSweep', 'ffuFirstSweep', 'deadSlotCache', 'ffuTakeAdmission', 'runnerTargetCap', 'smallLeavings', 'playerCache'] as const) {
    for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { [k]: m }), { source: '/src', [k]: m });
    assert.deepEqual(updateFlagsOf('/src', { [k]: 'enforce' as never }), { source: '/src' });
  }
  assert.deepEqual(updateFlagsOf('/src', { workerCaps: 'on' as never }), { source: '/src' });
});

test('w5702: the transcript lock goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  for (const m of ['on', 'off'] as const) assert.deepEqual(updateFlagsOf('/src', { transcriptLock: m }), { source: '/src', transcriptLock: m });
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'on', transcriptLock: 'on' }), { source: '/src', workerFence: 'on', transcriptLock: 'on' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { transcriptLock: 'warn' as never }), { source: '/src' });
});

test('w5614: the store lock goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { storeLock: m }), { source: '/src', storeLock: m });
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'on', storeLock: 'warn' }), { source: '/src', workerFence: 'on', storeLock: 'warn' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { storeLock: 'enforce' as never }), { source: '/src' });
});

test('w7121: the update lock goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  for (const m of ['warn', 'enforce'] as const) assert.deepEqual(updateFlagsOf('/src', { updateLock: m }), { source: '/src', updateLock: m });
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'on', updateLock: 'enforce' }), { source: '/src', workerFence: 'on', updateLock: 'enforce' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { updateLock: 'on' as never }), { source: '/src' });
  assert.deepEqual(updateFlagsOf('/src', { updateLock: 'ENFORCE' as never }), { source: '/src' });
});

test('w5615: the shared-cache lock goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { sharedLock: m }), { source: '/src', sharedLock: m });
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'on', sharedLock: 'warn' }), { source: '/src', workerFence: 'on', sharedLock: 'warn' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { sharedLock: 'enforce' as never }), { source: '/src' });
});

test('w5862: the Medium agents folder mode goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  for (const m of ['warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { mediumAgentFolders: m }), { source: '/src', mediumAgentFolders: m });
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'on', mediumAgentFolders: 'on' }), { source: '/src', workerFence: 'on', mediumAgentFolders: 'on' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { mediumAgentFolders: 'off' as never }), { source: '/src' });
});

test('w5833: the editor temp folder goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  for (const m of ['on', 'off'] as const) assert.deepEqual(updateFlagsOf('/src', { editorTmpdir: m }), { source: '/src', editorTmpdir: m });
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'on', editorTmpdir: 'on' }), { source: '/src', workerFence: 'on', editorTmpdir: 'on' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { editorTmpdir: 'warn' as never }), { source: '/src' });
});

test('w6340: the editor fence and the worker pref fence go through to the installer update as booleans, false included; an unnamed one and a value off the wire are not passed', () => {
  for (const [k, v] of [['editorFence', 'true'], ['editorFence', 'false'], ['workerPrefFence', 'true'], ['workerPrefFence', 'false']] as const) assert.deepEqual(updateFlagsOf('/src', { [k]: v }), { source: '/src', [k]: v === 'true' }, `${k} ${v}`);
  assert.deepEqual(updateFlagsOf('/src', { editorFence: 'false', workerPrefFence: 'true' }), { source: '/src', editorFence: false, workerPrefFence: true });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { editorFence: 'on' as never, workerPrefFence: true as never }), { source: '/src' });
});

test('w5863: the path fence goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  for (const m of ['off', 'warn', 'on'] as const) assert.deepEqual(updateFlagsOf('/src', { pathFence: m }), { source: '/src', pathFence: m });
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'on', pathFence: 'off' }), { source: '/src', workerFence: 'on', pathFence: 'off' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { pathFence: 'enforce' as never }), { source: '/src' });
  assert.deepEqual(updateFlagsOf('/src', { pathFence: '' as never }), { source: '/src' });
});

test('w5377: the worker fence switch goes through to the installer update as named; an unnamed one and a value off the wire are not passed', () => {
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'off' }), { source: '/src', workerFence: 'off' });
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'on', maxUnity: 3 }), { source: '/src', maxUnity: 3, workerFence: 'on' });
  assert.deepEqual(updateFlagsOf('/src', {}), { source: '/src' }, 'unset: carried');
  assert.deepEqual(updateFlagsOf('/src', { workerFence: 'maybe' as never }), { source: '/src' });
  assert.deepEqual(updateFlagsOf('/src', { devDrive: true, devDriveMaxGB: 200 }), { source: '/src', devDrive: 'on', devDriveMaxGB: 200 }, 'the other settings map as before');
});

test('w1596: the tools form and the unload', async () => {
  const m = machine();
  assert.deepEqual(await runJob(job({ form: 'tools' }), m.deps), { ok: true, exit: 0 });
  const u = await runJob(job({ form: 'uninstall' }), m.deps);
  assert.equal(u.ok, true);
  assert.deepEqual(m.steps, ['uninstall']);
});

test("w1596: the job runs as the OS's own, outside the daemon: a scheduled task, a LaunchAgent, a transient systemd unit", async () => {
  const spec = { service: 'FFFactoryDaemon', node: 'C:\\Program Files\\nodejs\\node.exe', args: ['--experimental-strip-types', 'D:\\ffw\\daemon\\src\\scripts\\worker\\linkJob.ts', '--job', 'D:\\ffw\\daemon\\update\\job.json'], cwd: 'D:\\ffw\\daemon', log: 'D:\\ffw\\daemon\\logs\\update-job.log' };
  assert.equal(jobName('win32', 'FFFactoryDaemon'), 'FFFactoryDaemonJob');
  assert.equal(jobName('darwin', 'com.fffactory.daemon'), 'com.fffactory.daemon.job');
  const xml = jobTaskXml(spec);
  assert.match(xml, /<Command>conhost\.exe<\/Command>/);
  assert.match(xml, /<Arguments>--headless &quot;C:\\Program Files\\nodejs\\node\.exe&quot; --experimental-strip-types D:\\ffw\\daemon\\src\\scripts\\worker\\linkJob\.ts --job D:\\ffw\\daemon\\update\\job\.json<\/Arguments>/);
  assert.match(xml, /<LogonTrigger>[\s\S]*&lt;SID&gt;/, 'at logon too: a job a reboot cut off finishes');
  assert.match(xml, /<RunLevel>LeastPrivilege<\/RunLevel>/);
  assert.match(xml, /<ExecutionTimeLimit>PT4H<\/ExecutionTimeLimit>/);
  assert.match(jobScript('FFFactoryDaemonJob', xml), /Register-ScheduledTask -TaskName 'FFFactoryDaemonJob' -Xml \$xml -Force\nStart-ScheduledTask -TaskName 'FFFactoryDaemonJob'/);
  assert.match(jobRemoveScript('FFFactoryDaemonJob'), /elseif \(\$t\.State -eq 'Running'\) \{ 'job=running' \}/, 'never one still running');
  const rb = rollbackScript('D:\\ffw\\daemon', { task: 'FFFactoryDaemon', only: true });
  assert.match(rb, /\$null = Stop-FFDaemon\n/, 'its agents run on (no -Agents)');
  assert.match(rb, /Move-Retry \$app \$failed \}\nMove-Retry \$old \$app/);

  const plist = jobPlist('com.fffactory.daemon.job', { ...spec, node: '/usr/local/bin/node', cwd: '/u/ffw/daemon', log: '/u/ffw/daemon/logs/update-job.log' });
  assert.match(plist, /<key>RunAtLoad<\/key><true\/>\n  <key>KeepAlive<\/key><false\/>/);
  assert.match(plist, /<string>\/usr\/local\/bin\/node<\/string>/);

  const calls: string[][] = [];
  const run = async (cmd: string, args: string[]) => {
    calls.push([cmd, ...args]);
    return { code: 0, out: 'job=started' };
  };
  assert.equal(await launchJob(spec, 'win32', run), 'the FFFactoryDaemonJob scheduled task');
  assert.equal(calls[0][0], 'powershell.exe');
  assert.match(Buffer.from(calls[0].at(-1)!, 'base64').toString('utf16le'), /Register-ScheduledTask -TaskName 'FFFactoryDaemonJob'/);
  calls.length = 0;
  assert.match(await launchJob({ ...spec, service: 'com.fffactory.daemon' }, 'linux', run), /transient systemd unit com\.fffactory\.daemon\.job/);
  assert.deepEqual(calls[0].slice(0, 4), ['systemd-run', '--user', '--quiet', '--collect']);
});

test('w5967: a tools run that hangs is failed with the reason at its limit, so the job ends and frees the update lock', async () => {
  const m = machine();
  const said: string[] = [];
  const tools: UpdateJob = { id: 't1', form: 'tools', commit: NEW, root: 'C:\ffw', appDir: 'C:\ffw\daemon', service: 'FFFactoryDaemon', createdAt: '', phase: 'running' };
  // Never answers: beast's job 442c5638 on 2026-11-26.
  const hung = { ...m.deps, say: (l: string) => void said.push(l), tools: () => new Promise<number>(() => undefined), toolsMs: 30 };
  const t0 = Date.now();
  const out = await runJob(tools, hung);
  assert.ok(Date.now() - t0 < 5_000, 'it ends at its limit, not when the run does');
  assert.equal(out.ok, false);
  assert.equal(out.exit, 1);
  assert.equal(out.note, toolsTimedOut(30));
  assert.match(out.note!, /did not end within 0 min, so the job stopped it and ended: this machine takes updates again/);
  assert.ok(said.some((l) => l.startsWith('FAILED: the agent tools run did not end')), 'its log says why');
  // One that ends in time is not touched, and one that throws is a failure with its exit, never a hang.
  assert.deepEqual(await runJob(tools, { ...m.deps, tools: async () => 0, toolsMs: 1_000 }), { ok: true, exit: 0 });
  const threw = await runJob(tools, { ...m.deps, tools: async () => { throw new Error('git pull failed'); }, toolsMs: 1_000 });
  assert.deepEqual(threw, { ok: false, exit: 1, note: 'the agent tools run exited 1' });
});

test("w6603: an install keeps the supervisor it replaces, and a rollback puts it back with app.old, so the old code runs on its old node", { skip: process.platform !== 'win32' && 'needs Windows PowerShell' }, () => {
  const F = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'w6603-rollback-'));
  for (const d of ['app', 'app.old']) fs.mkdirSync(path.join(F, d, 'machine'), { recursive: true });
  fs.writeFileSync(path.join(F, 'app', 'machine', 'VERSION'), 'new\n');
  fs.writeFileSync(path.join(F, 'app.old', 'machine', 'VERSION'), 'old\n');
  fs.writeFileSync(path.join(F, 'run-daemon.ps1'), "$node = 'D:\\ffw\\daemon\\node-v24.22.1\\node.exe'\n");
  fs.writeFileSync(path.join(F, 'run-daemon.ps1.old'), "$node = 'C:\\Program Files\\nodejs\\node.exe'\n");
  const real = rollbackScript(F, { task: 'FFW6603RollbackTest', only: true });
  assert.match(real, /Move-Retry \$old \$app\n[\s\S]*Move-Item -LiteralPath \(\$sup \+ '\.old'\) -Destination \$sup -Force/);
  // Run as written, but with no daemon to stop or task to start: this folder has neither.
  const script = real.replace('$null = Stop-FFDaemon\n', '').replace(/if \(Test-FFLoggedOn\) \{ Start-FFDaemon; 'started=True' \} else \{ 'started=False' \}/, "'started=test'");
  assert.notEqual(script, real);
  const file = path.join(F, 'rollback.ps1');
  fs.writeFileSync(file, script);
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' });
  assert.match(out, /supervisor=restored/);
  assert.equal(fs.readFileSync(path.join(F, 'app', 'machine', 'VERSION'), 'utf8'), 'old\n');
  assert.match(fs.readFileSync(path.join(F, 'run-daemon.ps1'), 'utf8'), /Program Files\\nodejs/);
  assert.match(fs.readFileSync(path.join(F, 'run-daemon.ps1.failed'), 'utf8'), /node-v24\.22\.1/);
  assert.ok(!fs.existsSync(path.join(F, 'run-daemon.ps1.old')));
  // An install from before w6603 kept no supervisor: the one there stays.
  fs.renameSync(path.join(F, 'app'), path.join(F, 'app.old'));
  fs.mkdirSync(path.join(F, 'app'));
  assert.doesNotMatch(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', file], { encoding: 'utf8' }), /supervisor=restored/);
  assert.match(fs.readFileSync(path.join(F, 'run-daemon.ps1'), 'utf8'), /Program Files\\nodejs/);
  fs.rmSync(F, { recursive: true, force: true });
});

test('w6603: the install script copies the supervisor there to run-daemon.ps1.old before it writes the new one', () => {
  const s = installScript({ sid: 'S-1-5-21-1-2-3-1001', home: 'C:\\Users\\l', config: '{}', node: 'D:\\ffw\\daemon\\node-v24.22.1\\node.exe', flag: false, appDir: 'D:\\ffw\\daemon', service: { task: 'FFWorkerTest', only: true } });
  const keep = s.indexOf("Copy-Item -LiteralPath $sup -Destination ($sup + '.old') -Force");
  assert.ok(keep > 0 && keep < s.indexOf("Write-B64 'run-daemon.ps1'"));
});

test("w7121: an update that leaves app with no code (two updates overlapped) puts app.old back, whatever commit it is", async () => {
  const m = machine({ updateOk: false });
  // LothDesktop, 2026-11-29: the job's swap and a hand-run installer's left app without machine/.
  m.deps.update = async () => {
    m.steps.push('update');
    [m.folders['app.old'], m.folders.app] = ['d99fd4a0000', undefined];
    return false;
  };
  const r = await runJob(job(), m.deps);
  assert.deepEqual([r.ok, r.rollback, r.after], [false, 'ok', 'd99fd4a0000']);
  assert.match(r.note ?? '', /app folder held no code, so the job put app\.old \(d99fd4a00\) back and its daemon is online/);
  assert.deepEqual(m.steps, [`save ${OLD}`, 'update', 'swapBack']);
  // app has a VERSION but no daemon.ts: no code either.
  const half = machine({ updateOk: false, updateSwaps: true, comesBack: 'never' });
  half.deps.hasCode = (which) => which === 'app.old';
  const h = await runJob(job(), half.deps);
  assert.equal(h.rollback, 'failed', 'put back, but the stand-in never comes online');
  assert.match(h.note ?? '', /app folder held no code; app\.old \(aaaaaaaaa\) is back on disk but its daemon is not online/);
  assert.ok(half.steps.includes('swapBack'));
});

test('w7121: another update put its own good code in place and its daemon is online: nothing is put back, nobody is needed', async () => {
  const m = machine({ updateOk: false });
  const OTHER = 'c'.repeat(12);
  m.deps.update = async () => {
    m.steps.push('update');
    [m.folders['app.old'], m.folders.app] = [OLD, OTHER];
    return false;
  };
  m.deps.view = async () => ({ online: true, daemon: OTHER });
  const r = await runJob(job(), m.deps);
  assert.equal(r.rollback, undefined);
  assert.equal(r.after, OTHER);
  assert.match(r.note ?? '', /the daemon's code is ccccccccc, neither .*another update or a put-back of app.old put it there.* the daemon on it is online: nothing was put back/);
  assert.ok(!m.steps.includes('swapBack'));
});

test("w7121: the link job holds the daemon's update lock around its update and put-back; a tools run takes none", async () => {
  const F = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'w7121-linkjob-'));
  const j = job({ appDir: F });
  let inside = false;
  const ok = await runLocked(j, () => undefined, async () => {
    inside = fs.existsSync(updateLockFile(F)) && /the link update job j1 \(update to bbbbbbbbbbbb\)/.test(fs.readFileSync(updateLockFile(F), 'utf8'));
    return { ok: true, exit: 0 };
  });
  assert.ok(inside && ok.ok, 'it held the lock, naming itself');
  assert.ok(!fs.existsSync(updateLockFile(F)), 'and released it');
  await runLocked(job({ appDir: F, form: 'tools' }), () => undefined, async () => {
    assert.ok(!fs.existsSync(updateLockFile(F)));
    return { ok: true, exit: 0 };
  });
  // A live installer holds it: the job waits, then (warn) goes on, saying it would be refused.
  fs.writeFileSync(updateLockFile(F), JSON.stringify({ pid: 4242, what: 'the installer (update)', at: '', host: 'h', nonce: 'n' }));
  let t = 0;
  const said: string[] = [];
  let ran = false;
  await runLocked(j, (l) => said.push(l), async () => ((ran = true), { ok: true, exit: 0 }), { alive: () => true, startTimes: async () => new Map(), now: () => t, sleep: async (ms) => void (t += ms) });
  assert.ok(ran, 'warn: the update still runs after the wait');
  assert.match(said[0] ?? '', /the installer \(update\) \(pid 4242 on h, since \) is updating this daemon; waiting/);
  assert.match(said.at(-1) ?? '', /would be refused under enforce/);
  // Under enforce it is refused, nothing run, and the report says who holds it.
  ran = false;
  t = 0;
  const no = await runLocked(j, () => undefined, async () => ((ran = true), { ok: true, exit: 0 }), { mode: 'enforce', alive: () => true, startTimes: async () => new Map(), now: () => t, sleep: async (ms) => void (t += ms) });
  assert.equal(ran, false);
  assert.deepEqual([no.ok, no.exit], [false, 1]);
  assert.match(no.note ?? '', /^Not updating: .*the installer \(update\) \(pid 4242/);
  fs.rmSync(F, { recursive: true, force: true });
});

test("w7121: the link job takes the machine's mode from daemon.json: enforce refuses with the holder named and never runs the update", async () => {
  const F = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'w7121-linkmode-'));
  const j = job({ appDir: F });
  fs.writeFileSync(updateLockFile(F), JSON.stringify({ pid: 4242, what: 'the installer (update)', at: '', host: 'h', nonce: 'n' }));
  let t = 0;
  const clock = { alive: () => true, startTimes: async () => new Map<number, number>(), now: () => t, sleep: async (ms: number) => void (t += ms), waitMs: 1_000, pollMs: 100 };
  let ran = false;
  // No updateLock in daemon.json: warn, the update runs after the wait.
  await runLocked(j, () => undefined, async () => ((ran = true), { ok: true, exit: 0 }), clock);
  assert.ok(ran, 'unset is warn');
  ran = false;
  t = 0;
  fs.writeFileSync(path.join(F, 'daemon.json'), '{"updateLock":"enforce"}');
  const said: string[] = [];
  const no = await runLocked(j, (l) => said.push(l), async () => ((ran = true), { ok: true, exit: 0 }), clock);
  assert.equal(ran, false, 'the update never ran');
  assert.deepEqual([no.ok, no.exit], [false, 1]);
  assert.match(no.note ?? '', /^Not updating: .*the installer \(update\) \(pid 4242 on h.*Nothing was changed/);
  assert.match(said.at(-1) ?? '', /^Not updating: /);
  assert.match(fs.readFileSync(updateLockFile(F), 'utf8'), /"nonce":"n"/, "the holder's lock is left");
  fs.rmSync(F, { recursive: true, force: true });
});

test('w7121 review: a job that went on past a warn (no lock) moves no code it did not put there: no put-back of app.old', async () => {
  const m = machine({ updateOk: false });
  m.deps.update = async () => {
    m.steps.push('update');
    [m.folders['app.old'], m.folders.app] = ['d99fd4a0000', undefined];
    return false;
  };
  m.deps.mayHeal = false;
  const r = await runJob(job(), m.deps);
  assert.ok(!m.steps.includes('swapBack'), 'the updater that holds the lock does the put-back, not this one');
  assert.equal(r.ok, false);
});

test('w7121 review: a job that began on an app without code (job.before unknown) still puts the code that ran before back when its update fails', async () => {
  const m = machine({ updateOk: false, comesBack: 'old' });
  [m.folders.app, m.folders['app.old']] = [undefined, OLD];
  m.deps.update = async () => {
    m.steps.push('update');
    // The installer's heal (app.old -> app), then its swap (app -> app.old, the new code in app); the new daemon never comes up.
    [m.folders.app, m.folders['app.old']] = [OLD, undefined];
    [m.folders['app.old'], m.folders.app] = [m.folders.app, NEW.slice(0, 12)];
    return false;
  };
  const r = await runJob(job(), m.deps);
  assert.deepEqual([r.rollback, r.after, r.before], ['ok', OLD, OLD]);
  assert.match(r.note ?? '', /the new daemon did not come back healthy, so the job put aaaaaaaaa back/);
  assert.deepEqual(m.steps, ['save undefined', 'update', 'swapBack']);
  // Without the lock it leaves app.old where it is.
  const n = machine({ updateOk: false, comesBack: 'old' });
  [n.folders.app, n.folders['app.old']] = [undefined, OLD];
  n.deps.update = async () => {
    n.steps.push('update');
    [n.folders['app.old'], n.folders.app] = [OLD, NEW.slice(0, 12)];
    return false;
  };
  n.deps.mayHeal = false;
  await runJob(job(), n.deps);
  assert.ok(!n.steps.includes('swapBack'));
});

test('w7121 review: runLocked tells the job whether it holds the lock: held when free, not held after a warn, none for tools', async () => {
  const F = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), 'w7121-held-'));
  const seen: boolean[] = [];
  await runLocked(job({ appDir: F }), () => undefined, async (held) => (seen.push(held), { ok: true, exit: 0 }));
  await runLocked(job({ appDir: F, form: 'tools' }), () => undefined, async (held) => (seen.push(held), { ok: true, exit: 0 }));
  fs.writeFileSync(updateLockFile(F), JSON.stringify({ pid: 4242, what: 'the installer (update)', at: '', host: 'h', nonce: 'held-test' }));
  let t = 0;
  await runLocked(job({ appDir: F }), () => undefined, async (held) => (seen.push(held), { ok: true, exit: 0 }), { alive: () => true, startTimes: async () => new Map(), now: () => t, sleep: async (ms) => void (t += ms) });
  assert.deepEqual(seen, [true, false, false]);
  fs.rmSync(F, { recursive: true, force: true });
});

// w7646: on LothDesktop (2026-12-02, a full CPU) a daemon took 26 minutes to start (its slot homes), and update job 7ac07d88,
// which changed one setting, restarted it at 07:34, 07:39 and 07:42Z and put app.old back: each restart began its start again.
test('w7646: a daemon still starting (its log grows) is waited for and never restarted; a quiet one is restarted once', async () => {
  const m = machine({ updateOk: false, comesBack: 'never' });
  let busyCalls = 0;
  // Busy for 15 minutes (fake clock), then online on the old code.
  m.deps.busy = () => (busyCalls++, true);
  const started = { at: -1 };
  const view = m.deps.view;
  let t = 0;
  m.deps.now = () => t;
  m.deps.sleep = async (ms) => void (t += ms);
  m.deps.view = async () => (started.at >= 0 && t - started.at >= 15 * 60_000 ? { online: true, daemon: OLD } : view());
  const swap = m.deps.swapBack;
  m.deps.swapBack = async () => {
    await swap();
    started.at = t;
  };
  const r = await runJob(job(), m.deps);
  assert.equal(r.rollback, 'ok', r.note ?? '');
  assert.ok(!m.steps.includes('restart'), `never restarted: ${m.steps.join(', ')}`);
  assert.ok(busyCalls > 0);
  assert.ok(PUT_BACK.busyMs >= 30 * 60_000, 'longer than the 26 minutes measured');

  const quiet = machine({ updateOk: false, comesBack: 'never' });
  quiet.deps.busy = () => false;
  await runJob(job(), quiet.deps);
  assert.deepEqual(quiet.steps.slice(-2), ['swapBack', 'restart'], 'a daemon that writes nothing is restarted once, as before');
});

test('w7646: a settings update (the same commit before and after) puts no code back and waits for its daemon', async () => {
  const m = machine({ updateOk: false, updateSwaps: false });
  m.folders.app = NEW.slice(0, 12);
  let t = 0;
  m.deps.now = () => t;
  m.deps.sleep = async (ms) => void (t += ms);
  m.deps.busy = () => true;
  m.deps.view = async () => (t >= 10 * 60_000 ? { online: true, daemon: NEW.slice(0, 12) } : { online: false });
  const r = await runJob(job(), m.deps);
  assert.ok(!m.steps.includes('swapBack'), 'app and app.old are not swapped');
  assert.ok(!m.steps.includes('restart'), 'a starting daemon is not restarted');
  assert.match(r.note ?? '', /came online on bbbbbbbbb later than the installer waited \(a settings update: no code to put back\)/);
});

test('w7646: daemonLogWatch: busy while the daemon writes its own stamped lines; not when still, gone, unstamped or crash-looping', async () => {
  const { daemonLogWatch, DAEMON_BUSY_MS, DAEMON_LOOP_STARTS } = await import('./codeHeal.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w7646-log-'));
  const log = path.join(dir, 'daemon.log');
  let t = Date.parse('2026-12-02T08:00:00.000Z');
  const at = (ms: number) => new Date(ms).toISOString();
  const busy = daemonLogWatch(log, () => t, t);
  assert.equal(busy(), false, 'no log');
  fs.writeFileSync(log, `${at(t - 60_000)} probe guard: warn (w6784)\n${at(t - 1000)} the old daemon, still writing\n`);
  assert.equal(busy(), false, "the old daemon's lines (its start before the update) are not the new one starting");
  fs.appendFileSync(log, 'link-e2e: this daemon exits at start\n');
  assert.equal(busy(), false, 'nor is a new daemon that dies before its start line');
  fs.writeFileSync(log, `${at(t)} probe guard: warn (w6784)\n`);
  assert.equal(busy(), true, 'a start just written');
  t += DAEMON_BUSY_MS + 1000;
  assert.equal(busy(), false, 'no stamped line for longer than DAEMON_BUSY_MS');
  fs.appendFileSync(log, `${at(t - DAEMON_BUSY_MS - 60_000)} slot homes: slot3 seeded in 70.1 s\n`);
  assert.equal(busy(), true, 'a new stamped line since the last look, whatever its stamp says');
  t += DAEMON_BUSY_MS + 1000;
  assert.equal(busy(), false);
  fs.appendFileSync(log, 'link-e2e: this daemon exits at start\n    at file:///x/daemon.ts:1:1\n');
  assert.equal(busy(), false, 'unstamped text (a crash) is no progress');
  fs.appendFileSync(log, `${at(t)} slot homes: slot4 seeded in 80.2 s\n`);
  assert.equal(busy(), true);
  // Windows moves the last run's log aside at each start: a fresh log per start, counted across looks.
  for (let i = 2; i <= DAEMON_LOOP_STARTS + 1; i++) {
    t += 5000;
    fs.writeFileSync(log, `${at(t)} probe guard: warn (w6784)\n${at(t + 10)} then it dies\n`);
    assert.equal(busy(), i <= DAEMON_LOOP_STARTS, `start ${i}: ${i <= DAEMON_LOOP_STARTS ? 'a restart or two is still a start' : 'a crash loop'}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('w8913: a cell that refuses the daemon (its portalUrl is wrong, not its code) ends the wait at once, and nothing is put back', async () => {
  const m = machine({ updateOk: false, comesBack: 'new' });
  const refused = "the portal at http://127.0.0.1:8891 is a project's cell now and answers only the hub (not from the hub)";
  m.deps.view = async () => ({ online: false, refused });
  const said: string[] = [];
  m.deps.say = (l) => void said.push(l);
  const r = await runJob(job(), m.deps);
  assert.deepEqual([r.ok, r.exit, r.rollback, r.after], [false, 1, undefined, NEW.slice(0, 12)], 'the new code stays in app');
  assert.match(r.note ?? '', /^nothing put back: the portal at http:\/\/127\.0\.0\.1:8891 is a project's cell/);
  assert.deepEqual(m.steps, [`save ${OLD}`, 'update'], 'no swapBack, no restart');
  // A job a reboot cut off stops at the refusal too, without waiting out PUT_BACK.
  const again = machine({ comesBack: 'new' });
  again.deps.view = async () => ({ online: false, refused });
  const t0 = Date.now();
  const r2 = await runJob(job({ before: OLD }), again.deps, true);
  assert.equal(r2.rollback, undefined);
  assert.deepEqual(again.steps, [], 'nothing restarted or swapped');
  assert.ok(Date.now() - t0 < 5_000);
});
