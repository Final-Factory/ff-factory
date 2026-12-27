/**
 * A worker install's update job (w1596, docs/worker-install.md "Updates over the daemon's link"): what the daemon starts,
 * as the OS's own job (machine/osJob.ts), when the portal asks over its link. It runs from the install's checkout at the
 * commit the daemon fetched and checked (machine/selfUpdate.ts), so the installer is that commit's:
 *
 *   node scripts/worker/linkJob.ts --job <appDir>/update/job.json
 *
 * - update: `worker.ts update --source <that checkout>` with only the settings the portal named, as the ssh path runs it
 *   (every other setting, the credential and the PATH carried; agents run on, the new daemon adopts them). When the portal
 *   does not then see the new daemon online, not outdated, on the new commit, it puts the code that ran before back
 *   (app.old, the folder the installer kept beside the new one), restarts that daemon and checks the portal sees it.
 * - tools: `worker.ts tools` (the agent tools; nothing restarted).
 * - uninstall: unload the daemon as removing the machine does over ssh (its supervisor stopped and unregistered, its
 *   agents ended); its files stay.
 *
 * The result goes to <appDir>/update/result.json, for the daemon that runs then to send (self_update_report). A job started
 * again (at the next logon, after a reboot cut it off) does nothing once it ended, and only checks and puts back otherwise.
 * Its output goes to <appDir>/logs/update-job.log. It prints no credential.
 */
import { isolationSetting } from '../../server/workerIsolation.ts';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { restoreDaemonJsonBefore } from '../../machine/machineConfig.ts';
import { jobName } from '../../machine/osJob.ts';
import type { LinkUpdateFlags, LinkUpdateReport } from '../../server/machineProtocol.ts';
import { linuxControlScript } from '../../server/machineDeployLinux.ts';
import { macControlScript } from '../../server/machineDeploy.ts';
import { codeState, daemonLogWatch, oldCodeProblem, putOldCodeBack, restartDaemon, script, shell } from './codeHeal.ts';
import { UpdateLockRefused, takeUpdateLock, updateLockModeOf } from './updateLock.ts';
import * as win from '../../server/machineDeployWin.ts';
import { jobSection, settingsOfLog, trimLog } from '../../server/updateLog.ts';
import { SLEEP_DEFER_MS, asleepBeforeStart, awakeClock, powerState } from './sleepAware.ts';
import { readJson, scrub, updateFiles, writeJson, type UpdateJob } from '../../machine/selfUpdate.ts';
import { sameCommit, withStandardPaths, type UpdateFlags, type WhoAmI } from './worker.ts';
import { parseProjectRules } from '../../shared/projectRules.ts';

/**
 * How long the code put back gets to be seen online, and when it is restarted once meanwhile. w7646: a daemon still starting
 * (JobDeps.busy) is waited for up to busyMs and never restarted meanwhile; a restart throws its start away.
 */
export const PUT_BACK = { waitMs: 3 * 60_000, restartAfterMs: 60_000, pollMs: 3_000, busyMs: 40 * 60_000 };

export interface JobDeps {
  say: (line: string) => void;
  /**
   * The installer's update and tools forms (worker.ts), and the unload. w9199: an update whose wait saw the machine sleep
   * ends `{ deferred }` with its note: the new code stays, and nothing is put back.
   */
  update: (job: UpdateJob) => Promise<boolean | { deferred: string }>;
  /** w9199: why the update should not start now (asleep on battery: sleepAware.ts asleepBeforeStart); default never. */
  asleep?: () => string | undefined;
  tools: (job: UpdateJob) => Promise<number>;
  uninstall: (job: UpdateJob) => Promise<void>;
  /** The commit in a daemon code folder (its machine/VERSION): 'app' or 'app.old'. */
  version: (which: 'app' | 'app.old') => string | undefined;
  /** w7121: whether a code folder holds code the supervisor can start (machine/daemon.ts and VERSION); default: it has a VERSION. */
  hasCode?: (which: 'app' | 'app.old') => boolean;
  /** w7121: false when the job went on without the update lock (warn): it then moves no code it did not put in place. */
  mayHeal?: boolean;
  /** app -> app.failed, app.old -> app, the daemon restarted (its agents run on). */
  swapBack: () => Promise<void>;
  /** w11567: why app.old must not run here again (codeHeal.ts oldCodeProblem); default: it may. */
  oldProblem?: () => Promise<string | undefined>;
  restart: () => Promise<void>;
  /**
   * w6949: the daemon.json an enforcing update replaced (from the machine config file) goes back, with machineConfig warn so
   * the next update only reports; true when there was one. Before the code goes back, so the old daemon starts on it.
   */
  restoreSettings?: () => boolean;
  /** w7646: the daemon is alive and still starting (its log grows: codeHeal.ts daemonLogWatch); default never. */
  busy?: () => boolean;
  /**
   * What the portal sees of this machine now (GET /machine/whoami), or undefined when it does not answer. `refused`: the
   * portal is a project's cell, which answers only the hub (w8913, worker.ts whoami `cell`): the daemon's portalUrl is wrong.
   */
  view: () => Promise<(Pick<WhoAmI, 'online' | 'daemon' | 'outdated'> & { refused?: string }) | undefined>;
  save: (job: UpdateJob) => void;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** w5967: the tools run's limit (default TOOLS_JOB_MS); tests shorten it. */
  toolsMs?: number;
}

/**
 * w5967: a tools job (a marketplace pull, plugin installs, the agents' node and Git) that has not ended in this long is
 * failed with the reason, and the job ends: while it runs, its job.json keeps the machine's update lock (machine/selfUpdate.ts
 * jobInFlight), so every update and tools run sent there is refused. beast's runs took 2 to 12.5 minutes on 2026-11-25/26
 * (the portal's journal); job 442c5638 on 2026-11-26 ran past 15 and held the lock. w7646: 30 min before; a tools run seeds
 * every slot's plugins (about 2 min a slot at a full CPU on LothDesktop, 2026-12-02, ~30 slots), so 90. The portal waits longer
 * (server/machineRollout.ts ROLLOUT_LIMITS.toolsLinkMs), so this job's failed report reaches it.
 */
export const TOOLS_JOB_MS = 90 * 60_000;

/** The note of a tools run stopped at its limit. Exported for tests. */
export const toolsTimedOut = (ms: number) =>
  `the agent tools run did not end within ${Math.round(ms / 60_000)} min, so the job stopped it and ended: this machine takes updates again (w5967)`;

/** The tools run, failed with the reason at its limit (w5967). Exported for tests. */
export async function toolsWithLimit(job: UpdateJob, d: Pick<JobDeps, 'tools' | 'toolsMs' | 'say'>): Promise<{ code: number; late: boolean }> {
  const ms = d.toolsMs ?? TOOLS_JOB_MS;
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<'late'>((resolve) => {
    timer = setTimeout(() => resolve('late'), ms);
  });
  const run = d.tools(job).catch((e) => {
    d.say(`FAILED: ${(e as Error).message}`);
    return 1;
  });
  const r = await Promise.race([run, late]);
  clearTimeout(timer);
  if (r === 'late') {
    d.say(`FAILED: ${toolsTimedOut(ms)}.`);
    return { code: 1, late: true };
  }
  return { code: r, late: false };
}

type Outcome = Omit<LinkUpdateReport, 'id' | 'form' | 'commit' | 'log' | 'at'>;

/** Wait for the portal to see the daemon online, not outdated, on `commit`; restart it once if it takes long. */
async function seenOn(commit: string | undefined, d: JobDeps, restartOnce: boolean, asleep?: { slept: number }): Promise<boolean> {
  const sleep: (ms: number) => Promise<void> = d.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  // w9199: awake time only; a wait that saw sleep ends at SLEEP_DEFER_MS of wall time.
  const clock = awakeClock(d.now ?? Date.now, { timer: !d.now });
  try {
    return await seenAwake(commit, d, restartOnce, clock, sleep, asleep);
  } finally {
    clock.stop();
  }
}

async function seenAwake(commit: string | undefined, d: JobDeps, restartOnce: boolean, clock: ReturnType<typeof awakeClock>, sleep: (ms: number) => Promise<void>, asleep?: { slept: number }): Promise<boolean> {
  let restarted = !restartOnce;
  let said = false;
  for (;;) {
    const v = await d.view();
    if (v?.online && !v.outdated && sameCommit(v.daemon, commit)) return true;
    if (v?.refused) {
      // w8913: no wait or restart gets past a cell's refusal.
      d.say(`The portal refuses this daemon: ${v.refused}.`);
      return false;
    }
    const waited = clock.awake();
    if (clock.slept() > 0 && clock.wall() >= SLEEP_DEFER_MS) {
      d.say(`The machine slept ${Math.round(clock.slept() / 1000)} s of this wait and ${Math.round(clock.wall() / 60_000)} min have gone by: it ends here (w9199).`);
      if (asleep) asleep.slept = clock.slept();
      return false;
    }
    // w7646: a daemon that writes its log is starting (on LothDesktop, 2026-12-02, its slot homes held it 30 min): waited
    // for, never restarted, up to PUT_BACK.busyMs.
    const busy = d.busy?.() ?? false;
    if (waited >= (busy ? PUT_BACK.busyMs : PUT_BACK.waitMs)) return false;
    if (busy && !said && waited >= PUT_BACK.restartAfterMs) {
      said = true;
      d.say(`The portal does not see it yet, but it is writing its log (still starting): waiting for it, up to ${Math.round(PUT_BACK.busyMs / 60_000)} min, without restarting it (w7646).`);
    }
    if (!restarted && !busy && waited >= PUT_BACK.restartAfterMs) {
      restarted = true;
      d.say('The portal does not see it yet: restarting it once.');
      await d.restart().catch((e) => d.say(`(the restart failed: ${(e as Error).message})`));
    }
    await sleep(PUT_BACK.pollMs);
  }
}

/**
 * After an update the portal did not see through: put the code that ran before back when the new code is in place, and
 * check the portal sees the old daemon again. Exported for tests.
 */
export async function putBack(job: UpdateJob, d: JobDeps): Promise<Outcome> {
  try {
    if (d.restoreSettings?.()) d.say('\nPut the daemon.json from before this update back (it took values from the machine config file, or turned enforce on); machineConfig is warn now, so the next update only reports.');
  } catch (e) {
    d.say(`FAILED to put the daemon.json from before this update back: ${(e as Error).message.split(/\r?\n/)[0]}`);
  }
  const now = d.version('app');
  const old = d.version('app.old');
  /** The code stays: waited for, and restarted once, as a put-back is. */
  const kept = async (why: string): Promise<Outcome> => {
    d.say(`\nNOT put back: ${why}.`);
    const up = !!now && has('app') && (await seenOn(now, d, true));
    d.say(up ? `The portal sees the daemon online on ${now.slice(0, 12)}.` : 'FAILED: the portal does not see the daemon online, and this job has no code it may put back: it needs an update by hand.');
    return { ok: false, exit: 1, before: job.before, after: now, ...(up ? {} : { rollback: 'failed' as const }), note: `${up ? `the daemon came online on ${now.slice(0, 9)} later than the installer waited` : 'the new daemon did not come back'}; not put back: ${why}` };
  };
  const has = d.hasCode ?? ((which: 'app' | 'app.old') => d.version(which) !== undefined);
  if (!has('app') && has('app.old') && old && d.mayHeal !== false) {
    const no = await d.oldProblem?.();
    if (no) return kept(no);
    // w7121: app holds no code (two updates overlapped: LothDesktop, 2026-11-29), app.old does: whatever commit it is, it beats none.
    d.say(`\nThe daemon's app folder holds no code (no machine/daemon.ts or VERSION) and app.old holds ${old.slice(0, 12)}: putting it back (app -> app.failed) and restarting the daemon; its agents run on (w7121)...`);
    try {
      await d.swapBack();
    } catch (e) {
      d.say(`FAILED to put it back: ${(e as Error).message}`);
      return { ok: false, exit: 1, before: job.before, after: d.version('app'), rollback: 'failed', note: `the daemon's app folder held no code, and putting app.old (${old.slice(0, 9)}) back failed: ${(e as Error).message}` };
    }
    const back = await seenOn(old, d, true);
    d.say(back ? `Put back: the portal sees the daemon online on ${old.slice(0, 12)}.` : `FAILED: ${old.slice(0, 12)} is back on disk, but the portal does not see its daemon online.`);
    return { ok: false, exit: 1, before: job.before, after: d.version('app'), rollback: back ? 'ok' : 'failed', note: back ? `the daemon's app folder held no code, so the job put app.old (${old.slice(0, 9)}) back and its daemon is online` : `the daemon's app folder held no code; app.old (${old.slice(0, 9)}) is back on disk but its daemon is not online: it needs a person (the machine's daemon log)` };
  }
  // w7121: job.before is unknown when the job began on an app without code; its update's swap then kept the code that
  // ran before (put back by the installer, or found) as app.old, and that is what to put back.
  const prev = job.before ?? (d.mayHeal !== false && has('app.old') ? old : undefined);
  if (job.commit && job.before && sameCommit(job.before, job.commit) && sameCommit(now, job.commit)) {
    // w7646: an update to the commit that ran (settings only: job 7ac07d88 on LothDesktop, 2026-12-02, only flag.longRuns)
    // has no other code to put back; swapping app and app.old only restarts a daemon that may still be starting. It is
    // waited for, and restarted only when it is not starting (seenOn).
    d.say(`
The code is ${job.commit.slice(0, 12)} before and after (a settings update): nothing to put back; waiting for its daemon to come online (w7646)...`);
    const up = await seenOn(job.commit, d, true);
    d.say(up ? `The portal sees the daemon online on ${job.commit.slice(0, 12)}.` : `FAILED: the portal does not see the daemon on ${job.commit.slice(0, 12)} online.`);
    return { ok: false, exit: 1, before: job.before, after: now, note: up ? `the daemon came online on ${job.commit.slice(0, 9)} later than the installer waited (a settings update: no code to put back)` : `a settings update on ${job.commit.slice(0, 9)}: its daemon did not come online within ${Math.round(PUT_BACK.busyMs / 60_000)} min (the machine's daemon log says why); no code to put back` };
  }
  if (job.commit && sameCommit(now, job.commit) && prev && sameCommit(old, prev)) {
    const no = await d.oldProblem?.();
    if (no) return kept(no);
    d.say(`\nPutting ${prev.slice(0, 12)} back (app.old; the new code goes to app.failed) and restarting the daemon; its agents run on...`);
    try {
      await d.swapBack();
    } catch (e) {
      d.say(`FAILED to put it back: ${(e as Error).message}`);
      return { ok: false, exit: 1, before: job.before ?? prev, after: d.version('app'), rollback: 'failed', note: `the new daemon did not come back, and putting ${prev.slice(0, 9)} back failed: ${(e as Error).message}` };
    }
    const back = await seenOn(prev, d, true);
    d.say(back ? `Put back: the portal sees the daemon online on ${prev.slice(0, 12)} again.` : `FAILED: ${prev.slice(0, 12)} is back on disk, but the portal does not see its daemon online.`);
    return { ok: false, exit: 1, before: job.before ?? prev, after: d.version('app'), rollback: back ? 'ok' : 'failed', note: back ? `the new daemon did not come back healthy, so the job put ${prev.slice(0, 9)} back` : `the new daemon did not come back, and the daemon put back (${prev.slice(0, 9)}) is not online either: it needs a person (the machine's daemon log)` };
  }
  if (job.before && sameCommit(now, job.before)) {
    // The installer stopped before it swapped the code (a prerequisite, npm ci): the daemon that ran before is the one there.
    const up = await seenOn(job.before, d, true);
    return { ok: false, exit: 1, before: job.before, after: now, note: up ? `the update did not put the new code in place; the daemon on ${job.before.slice(0, 9)} keeps working` : `the update did not put the new code in place, and the daemon on ${job.before.slice(0, 9)} is not online: it needs a person (the machine's daemon log)` };
  }
  if (now && has('app') && (await seenOn(now, d, true))) {
    // w7121: another update (a hand-run installer) put its own good code in place, and its daemon is online: nothing to put back.
    return { ok: false, exit: 1, before: job.before, after: now, note: `the daemon's code is ${now.slice(0, 9)}, neither the new ${job.commit?.slice(0, 9)} nor the ${job.before?.slice(0, 9) ?? 'unknown'} before (another update or a put-back of app.old put it there), and the daemon on it is online: nothing was put back` };
  }
  return { ok: false, exit: 1, before: job.before, after: now, rollback: 'failed', note: `the daemon's code on disk is ${now ?? 'unknown'}, neither the new ${job.commit?.slice(0, 9)} nor the ${job.before?.slice(0, 9) ?? 'unknown'} before, so nothing was put back: it needs a person` };
}

/** Run one job to its outcome. A job started again after a reboot only checks and puts back. Exported for tests. */
export async function runJob(job: UpdateJob, d: JobDeps, resumed = false): Promise<Outcome> {
  if (job.form === 'tools') {
    const { code, late } = await toolsWithLimit(job, d);
    return { ok: code === 0, exit: code, ...(code === 0 ? {} : { note: late ? toolsTimedOut(d.toolsMs ?? TOOLS_JOB_MS) : `the agent tools run exited ${code}` }) };
  }
  if (job.form === 'uninstall') {
    await d.uninstall(job);
    return { ok: true, exit: 0, note: 'the daemon is unloaded (its supervisor stopped and removed, its agents ended); its files stay' };
  }
  if (!resumed) {
    job.before = d.version('app');
    const asleep = d.asleep?.();
    if (asleep) {
      d.say(`DEFERRED: ${asleep}.`);
      return { ok: false, exit: 0, before: job.before, after: job.before, deferred: 'asleep', note: asleep };
    }
    d.save(job);
    let ok: boolean | { deferred: string } = false;
    try {
      ok = await d.update(job);
    } catch (e) {
      d.say(`FAILED: ${(e as Error).message}`);
    }
    if (ok === true) return { ok: true, exit: 0, before: job.before, after: d.version('app') };
    // w9199: the machine slept through the wait and the new daemon started: no rollback; the portal looks again later.
    if (typeof ok === 'object') return { ok: false, exit: 0, before: job.before, after: d.version('app'), deferred: 'asleep', note: ok.deferred };
  } else {
    d.say(`This job was cut off (a reboot?): checking that the portal sees the daemon on ${job.commit?.slice(0, 12)}.`);
    const asleep = { slept: 0 };
    if (await seenOn(job.commit, d, true, asleep)) return { ok: true, exit: 0, before: job.before, after: d.version('app'), note: 'finished after the job was cut off' };
    if (asleep.slept > 0 && sameCommit(d.version('app'), job.commit)) {
      const note = `machine asleep on battery, update deferred: the job was cut off, and the machine then slept ${Math.round(asleep.slept / 1000)} s of the wait for its daemon; the new code stays, nothing was put back, and the portal looks again later (w9199)`;
      d.say(`DEFERRED: ${note}.`);
      return { ok: false, exit: 0, before: job.before, after: d.version('app'), deferred: 'asleep', note };
    }
  }
  // w8913: a cell refuses the daemon whatever code it runs (light-tree on BEAST, 2026-12-09: the code before was put back,
  // and waited for 40 min more in vain): the code stays, and the note says what to change.
  const refused = (await d.view().catch(() => undefined))?.refused;
  if (refused) {
    d.say(`
Nothing put back: ${refused}. The code that ran before would be refused the same way.`);
    return { ok: false, exit: 1, before: job.before, after: d.version('app'), note: `nothing put back: ${refused}` };
  }
  return putBack(job, d);
}

/** The last `bytes` of a file (update-job.log only grows). */
function readEnd(file: string, bytes: number): string {
  const fd = fs.openSync(file, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const n = Math.min(size, bytes);
    const b = Buffer.alloc(n);
    fs.readSync(fd, b, 0, n, size - n);
    return b.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The report's log and settings for job `id`, never a credential: its own section of the log (w5394: the file holds every
 * job's, and the 12 KB tail sent before held about six, so an earlier job's "Settings: none changed" was read as this one's),
 * and the settings that section says it changed. Exported for tests.
 */
export function jobLog(file: string, id: string): Pick<LinkUpdateReport, 'log' | 'settings'> {
  let section = '';
  try {
    section = scrub(jobSection(readEnd(file, 512 * 1024), id));
  } catch {
    // no log: no settings either
  }
  const settings = settingsOfLog(section);
  return { log: trimLog(section), ...(settings ? { settings } : {}) };
}

// ---------------------------------------------------------------- the real job

/** The settings the portal named over the link, as the installer's update takes them; those it left out are carried. Exported for tests. */
export function updateFlagsOf(source: string, f: LinkUpdateFlags): UpdateFlags {
  return {
    source,
    ...(f.maxSandboxes !== undefined ? { maxSandboxes: f.maxSandboxes } : {}),
    ...(f.maxAgentsPerSandbox !== undefined ? { maxAgentsPerSandbox: f.maxAgentsPerSandbox } : {}),
    ...(f.maxUnity !== undefined ? { maxUnity: f.maxUnity } : {}),
    ...(f.devDrive || f.moveToDevDrive ? { devDrive: 'on' as const } : {}),
    ...(f.moveToDevDrive ? { moveToDevDrive: true } : {}),
    ...(f.devDriveMaxGB !== undefined ? { devDriveMaxGB: f.devDriveMaxGB } : {}),
    // From the wire: anything but on or off would otherwise count as off.
    ...(f.workerFence === 'on' || f.workerFence === 'off' ? { workerFence: f.workerFence } : {}),
    ...(f.workerCaps === 'off' || f.workerCaps === 'warn' || f.workerCaps === 'enforce' ? { workerCaps: f.workerCaps } : {}),
    ...(f.transcriptLock === 'on' || f.transcriptLock === 'off' ? { transcriptLock: f.transcriptLock } : {}),
    ...(f.storeLock === 'off' || f.storeLock === 'warn' || f.storeLock === 'on' ? { storeLock: f.storeLock } : {}),
    ...(f.editorTmpdir === 'on' || f.editorTmpdir === 'off' ? { editorTmpdir: f.editorTmpdir } : {}),
    ...(f.pathFence === 'off' || f.pathFence === 'warn' || f.pathFence === 'on' ? { pathFence: f.pathFence } : {}),
    ...(f.mediumAgentFolders === 'warn' || f.mediumAgentFolders === 'on' ? { mediumAgentFolders: f.mediumAgentFolders } : {}),
    ...(f.daemonTmpdir === 'on' || f.daemonTmpdir === 'off' ? { daemonTmpdir: f.daemonTmpdir } : {}),
    ...(f.toolsDiskLock === 'warn' || f.toolsDiskLock === 'on' ? { toolsDiskLock: f.toolsDiskLock } : {}),
    ...(f.winCiFirst === 'off' || f.winCiFirst === 'warn' || f.winCiFirst === 'enforce' ? { winCiFirst: f.winCiFirst } : {}),
    ...(f.sharedLock === 'off' || f.sharedLock === 'warn' || f.sharedLock === 'on' ? { sharedLock: f.sharedLock } : {}),
    ...(f.runnerPriority === 'off' || f.runnerPriority === 'warn' || f.runnerPriority === 'enforce' ? { runnerPriority: f.runnerPriority } : {}),
    ...(f.hostRestage === 'warn' || f.hostRestage === 'on' ? { hostRestage: f.hostRestage } : {}),
    ...(f.longRuns === 'off' || f.longRuns === 'warn' || f.longRuns === 'on' ? { longRuns: f.longRuns } : {}),
    ...(f.runnerEnvHeal === 'off' || f.runnerEnvHeal === 'warn' || f.runnerEnvHeal === 'enforce' ? { runnerEnvHeal: f.runnerEnvHeal } : {}),
    ...(f.runnerListenerHeal === 'off' || f.runnerListenerHeal === 'warn' || f.runnerListenerHeal === 'enforce' ? { runnerListenerHeal: f.runnerListenerHeal } : {}),
    ...(f.workerSsh === 'off' || f.workerSsh === 'refuse' ? { workerSsh: f.workerSsh } : {}),
    ...(f.runnerPlace === 'warn' || f.runnerPlace === 'move' || f.runnerPlace === 'off' ? { runnerPlace: f.runnerPlace } : {}),
    // on and off only, off being the setting false (daemon.json's key is a boolean): anything else from the wire is dropped.
    ...(f.integrityLockGameData === 'on' || f.integrityLockGameData === 'off' ? { workerIntegrityLockGameData: f.integrityLockGameData === 'on' } : {}),
    ...(f.transcriptLabels === 'on' || f.transcriptLabels === 'off' ? { workerTranscriptLabels: f.transcriptLabels === 'on' } : {}),
    // 'true' and 'false' only, daemon.json's key being a boolean: anything else from the wire is dropped, and false is named, not unset.
    ...(f.editorFence === 'true' || f.editorFence === 'false' ? { editorFence: f.editorFence === 'true' } : {}),
    ...(f.workerPrefFence === 'true' || f.workerPrefFence === 'false' ? { workerPrefFence: f.workerPrefFence === 'true' } : {}),
    ...(f.liveRunGuard === 'off' || f.liveRunGuard === 'warn' ? { liveRunGuard: f.liveRunGuard } : {}),
    ...(typeof f.workerIsolation === 'string' && isolationSetting(f.workerIsolation) === f.workerIsolation ? { workerIsolation: f.workerIsolation } : {}),
    ...(f.readLog === 'off' || f.readLog === 'warn' ? { readLog: f.readLog } : {}),
    ...(f.editorGitPackages === 'off' || f.editorGitPackages === 'warn' || f.editorGitPackages === 'on' ? { editorGitPackages: f.editorGitPackages } : {}),
    ...(f.slotFence === 'off' || f.slotFence === 'warn' || f.slotFence === 'on' ? { slotFence: f.slotFence } : {}),
    // w11556: one project's rules; anything that is not exactly the form is dropped.
    ...(parseProjectRules(f.projectRules) ? { projectRules: f.projectRules } : {}),
    ...(f.ownTemp === 'off' || f.ownTemp === 'warn' || f.ownTemp === 'on' ? { ownTemp: f.ownTemp } : {}),
    ...(f.sandboxRootLock === 'off' || f.sandboxRootLock === 'warn' || f.sandboxRootLock === 'on' ? { sandboxRootLock: f.sandboxRootLock } : {}),
    ...(f.ffuSlotsLock === 'off' || f.ffuSlotsLock === 'warn' || f.ffuSlotsLock === 'on' ? { ffuSlotsLock: f.ffuSlotsLock } : {}),
    ...(f.slotClaudeHome === 'off' || f.slotClaudeHome === 'warn' || f.slotClaudeHome === 'on' ? { slotClaudeHome: f.slotClaudeHome } : {}),
    ...(f.ffuSlotLease === 'off' || f.ffuSlotLease === 'on' || f.ffuSlotLease === 'start' ? { ffuSlotLease: f.ffuSlotLease } : {}),
    ...(f.ffuCacheShare === 'off' || f.ffuCacheShare === 'cargo' || f.ffuCacheShare === 'on' ? { ffuCacheShare: f.ffuCacheShare } : {}),
    // w5768: a whole number 0..256 only (0 clears the key): anything else from the wire is dropped, not guessed at.
    ...(typeof f.rustBuildJobs === 'number' && Number.isInteger(f.rustBuildJobs) && f.rustBuildJobs >= 0 && f.rustBuildJobs <= 256 ? { rustBuildJobs: f.rustBuildJobs } : {}),
    ...(f.ffuTakeSweep === 'off' || f.ffuTakeSweep === 'warn' || f.ffuTakeSweep === 'on' ? { ffuTakeSweep: f.ffuTakeSweep } : {}),
    ...(f.ffuFirstSweep === 'off' || f.ffuFirstSweep === 'warn' || f.ffuFirstSweep === 'on' ? { ffuFirstSweep: f.ffuFirstSweep } : {}),
    ...(f.deadSlotCache === 'off' || f.deadSlotCache === 'warn' || f.deadSlotCache === 'on' ? { deadSlotCache: f.deadSlotCache } : {}),
    ...(f.ffuTakeAdmission === 'off' || f.ffuTakeAdmission === 'warn' || f.ffuTakeAdmission === 'on' ? { ffuTakeAdmission: f.ffuTakeAdmission } : {}),
    ...(f.runnerTargetCap === 'off' || f.runnerTargetCap === 'warn' || f.runnerTargetCap === 'on' ? { runnerTargetCap: f.runnerTargetCap } : {}),
    ...(f.smallLeavings === 'off' || f.smallLeavings === 'warn' || f.smallLeavings === 'on' ? { smallLeavings: f.smallLeavings } : {}),
    ...(f.playerCache === 'off' || f.playerCache === 'warn' || f.playerCache === 'on' ? { playerCache: f.playerCache } : {}),
    ...(f.helperHeal === 'off' || f.helperHeal === 'warn' || f.helperHeal === 'on' ? { helperHeal: f.helperHeal } : {}),
    ...(f.machineConfig === 'warn' || f.machineConfig === 'enforce' ? { machineConfig: f.machineConfig } : {}),
    ...(f.machineConfigWriters === 'warn' || f.machineConfigWriters === 'enforce' ? { machineConfigWriters: f.machineConfigWriters } : {}),
    ...(f.machineStandard === 'warn' || f.machineStandard === 'heal' ? { machineStandard: f.machineStandard } : {}),
    ...(f.updateLock === 'warn' || f.updateLock === 'enforce' ? { updateLock: f.updateLock } : {}),
  };
}

function realDeps(job: UpdateJob, say: (l: string) => void): JobDeps {
  const platform = process.platform;
  const svc = { task: job.service, only: true };
  const restart = () => restartDaemon(job.appDir, job.service, platform);
  // A start of the daemon's since the job was made counts (a resumed job keeps it); an unreadable time is now.
  const made = Date.parse(job.createdAt);
  const busy = daemonLogWatch(path.join(job.appDir, 'logs', 'daemon.log'), Date.now, Number.isFinite(made) ? made : Date.now());
  return {
    say,
    busy,
    version: (which) => codeState(job.appDir, which).version,
    hasCode: (which) => codeState(job.appDir, which).good,
    async update(j) {
      const w = await import('./worker.ts');
      let deferred: string | undefined;
      const ok = await w.update(j.root, { ...updateFlagsOf(updateFiles(j.appDir).src, j.flags ?? {}), onDeferred: (note) => (deferred = note) });
      return deferred ? { deferred } : ok;
    },
    asleep: () => asleepBeforeStart(powerState(platform), Date.now()),
    async tools(j) {
      const w = await import('./worker.ts');
      return w.tools(j.root);
    },
    async uninstall(j) {
      say(`Unloading the daemon (${j.service}): its agents end, its files stay in ${j.appDir}.`);
      if (platform === 'win32') say(await script('unloading the daemon', platform, win.uninstallScript(j.appDir, svc)));
      else say(await script('unloading the daemon', platform, platform === 'linux' ? linuxControlScript('uninstall', j.service, j.appDir) : macControlScript('uninstall', j.service, j.appDir)));
    },
    async swapBack() {
      const out = await putOldCodeBack(job.appDir, job.service, platform);
      if (out) say(out);
    },
    oldProblem: () => oldCodeProblem(job.appDir),
    restart,
    restoreSettings: () => restoreDaemonJsonBefore(job.appDir),
    async view() {
      const w = await import('./worker.ts');
      const cfg = readJson<{ portalUrl?: string }>(path.join(job.appDir, 'daemon.json'));
      const token = fs.readFileSync(path.join(path.dirname(job.appDir), 'secrets', 'machine-token'), 'utf8').trim();
      const r = cfg?.portalUrl ? await w.whoami(cfg.portalUrl.replace(/\/+$/, ''), token).catch(() => undefined) : undefined;
      return r?.ok ? r.me : r?.cell ? { online: false, refused: r.error } : undefined;
    },
    save: (j) => writeJson(updateFiles(j.appDir).job, j),
  };
}

/**
 * Run an update or unload holding the daemon folder's update lock (w7121, scripts/worker/updateLock.ts), across its put-back
 * too; the installer's update the job runs takes the same lock in this process, as the holder's own. A tools run touches no
 * daemon code and takes none. The mode is the machine's (daemon.json `updateLock`, warn when unset), read before this
 * update writes its own. Refused (enforce only): the job ends failed with the holder named, and nothing was changed.
 * Exported for tests.
 */
export async function runLocked(job: UpdateJob, say: (l: string) => void, run: (held: boolean) => Promise<Outcome>, lockDeps: Partial<Parameters<typeof takeUpdateLock>[2]> = {}): Promise<Outcome> {
  if (job.form === 'tools') return run(false);
  let lock: Awaited<ReturnType<typeof takeUpdateLock>>;
  try {
    lock = await takeUpdateLock(job.appDir, `the link update job ${job.id.slice(0, 8)} (${job.form}${job.commit ? ` to ${job.commit.slice(0, 12)}` : ''})`, { say, mode: updateLockModeOf(job.appDir), ...lockDeps });
  } catch (e) {
    if (e instanceof UpdateLockRefused) {
      say(e.message);
      return { ok: false, exit: 1, note: e.message };
    }
    throw e;
  }
  try {
    return await run(lock.held);
  } finally {
    lock.release();
  }
}

export async function main(argv = process.argv.slice(2)): Promise<number> {
  const i = argv.indexOf('--job');
  const file = i >= 0 ? argv[i + 1] : undefined;
  if (!file) throw new Error('usage: node scripts/worker/linkJob.ts --job <appDir>/update/job.json');
  const job = readJson<UpdateJob>(file);
  if (!job) throw new Error(`no job at ${file}`);
  const f = updateFiles(job.appDir);
  // Its output goes to the job's log: on Windows the task gives it none, so the job runs itself again with it.
  if (process.platform === 'win32' && !process.env.FF_LINK_JOB_LOG) {
    fs.mkdirSync(path.dirname(f.log), { recursive: true });
    const log = fs.openSync(f.log, 'a');
    const child = spawn(process.execPath, [...process.execArgv, fileURLToPath(import.meta.url), ...argv], { stdio: ['ignore', log, log], windowsHide: true, env: { ...process.env, FF_LINK_JOB_LOG: '1' } });
    return new Promise((resolve) => child.on('close', (c) => resolve(c ?? 1)));
  }
  const say = (line: string) => console.log(line);
  // A LaunchAgent starts it with launchd's bare PATH, where git-lfs and node are not (m3, w1596; m5's ssh PATH, w629).
  process.env.PATH = withStandardPaths(process.env.PATH ?? '');
  if (job.phase === 'done' || readJson<LinkUpdateReport>(f.result)?.id === job.id) return 0;
  const resumed = job.phase === 'running';
  if (resumed && job.pid && job.pid !== process.pid) {
    try {
      process.kill(job.pid, 0);
      say(`Job ${job.id} already runs (pid ${job.pid}).`);
      return 0;
    } catch {
      // that process is gone: this one takes the job over
    }
  }
  say(`\n${new Date().toISOString()} FF Factory update job ${job.id}: ${job.form}${job.commit ? ` to ff-factory ${job.commit.slice(0, 12)}` : ''} (w1596, the portal asked over the daemon's link).`);
  Object.assign(job, { phase: 'running', pid: process.pid });
  writeJson(file, job);
  const out = await runLocked(job, say, (held) => runJob(job, { ...realDeps(job, say), mayHeal: held }, resumed)).catch((e): Outcome => ({ ok: false, exit: 1, note: `the job failed: ${(e as Error).message}` }));
  say(`${new Date().toISOString()} job ${job.id}: ${out.ok ? 'done' : 'FAILED'}${out.note ? ` (${out.note})` : ''}.`);
  const report: LinkUpdateReport = { id: job.id, form: job.form === 'tools' ? 'tools' : 'update', commit: job.commit ?? '', ...out, ...jobLog(f.log, job.id), at: new Date().toISOString() };
  writeJson(f.result, report);
  writeJson(file, { ...job, phase: 'done', pid: undefined });
  // An unloaded daemon never comes back to remove this job's own task or LaunchAgent (it does after an update): the job does.
  if (job.form === 'uninstall') {
    const name = jobName(process.platform, job.service);
    if (process.platform === 'win32') await shell('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Unregister-ScheduledTask -TaskName '${name}' -Confirm:$false -ErrorAction SilentlyContinue`]);
    else if (process.platform === 'darwin') fs.rmSync(path.join(os.homedir(), 'Library', 'LaunchAgents', `${name}.plist`), { force: true });
  }
  // w5967: a tools run stopped at its limit may leave work running inside this process (a spawn, a download) that would keep
  // it, and so the job's task or LaunchAgent, alive: its result and its done phase are on disk, so it ends here.
  if (job.form === 'tools' && out.note === toolsTimedOut(TOOLS_JOB_MS)) setTimeout(() => process.exit(out.exit), 1_000).unref();
  return out.exit;
}

if (process.argv[1] && fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  main().then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(`ERROR: ${(e as Error).message}`);
      process.exitCode = 1;
    },
  );
}
