// Update every FF Factory instance on this computer to the commit the lead portal verified (w14, report r4; docs/instances.md).
//
// Final Factory's portal on the VM deploys itself (server/autoDeploy.ts, deploy/vm/guest/fff-update) and then updates its
// machines' daemons (server/machineRollout.ts). Every other instance (a portal started by a logon task or a LaunchAgent on a
// person's computer: Light Tree, Lens Scout, the audiology demo) stayed on whatever commit someone last checked out. This
// script is their deploy. Run by the `ff-instances-update` task every few minutes, from its own checkout of ff-factory:
//
//   1. Reads the lead portal's /api/health. Once it has reported the same commit for `leader.stableMinutes` (a VM deploy
//      that does not verify is rolled back within minutes, and /api/health shows the old commit again), that commit is the
//      target, provided it is on origin/main.
//   2. Moves its own checkout to the target first and runs again from it, so the updater is always the target's.
//   3. Then, one instance at a time in the list's order, each whose /api/health reports another commit:
//      - drains it the way fff-update drains the VM's portal (data/restart.request, drain "auto", auto: true, hold): busy
//        workers are asked to wrap up and the portal's own coordinators (orchestrators, dispatcher) are waited for, at most
//        `drainMinutes`; then a plain restart.request stops it, and it records the sessions to resume;
//      - stops the instance's daemon too when that daemon runs from the portal's app folder (`daemonInApp`, the hand-made
//        layout before w14): npm ci replaces node_modules under it;
//      - first, while it still runs (w9520): installs and builds the target in a staging worktree beside its app
//        folder, under the same time limits. An install that fails or hangs there never stops the portal;
//      - ends the cell's whole start before any file is swapped, a rollback's swap too (w11104, startTree.ts);
//      - checks the target out, renames the staged install into place and the old one aside (w10862, staged.ts; npm ci and
//        the web build only when that cannot be done), writes data/update.result.json (the portal's restart summary
//        tells its dispatcher how the update went), starts the task(s) and waits for /api/health to report the target;
//      - verified: writes data/update.verified.json, so that portal updates its own machines' daemons over their links,
//        exactly as FFF's does after a verified deploy (server/machineRollout.ts);
//      - not verified: puts the previous commit back (checkout, the set-aside install, start), records the commit as failed for this
//        computer and stops the batch, so the instances after it stay on code that works. A failed commit is not tried
//        again; the next one the lead verifies is.
//      - every npm step runs under a time limit and a no-progress check (w9520: on BEAST on 2026-12-17 Lens Scout sat 34
//        minutes in a starved `npm ci` with its portal stopped, and Wingman behind it waited too). One that runs over is
//        ended with its whole process tree and rolled back like a failure, but the commit is not marked failed (a hung
//        install says nothing about the commit): the instance is tried again after `retryMinutes`, and the batch goes
//        on with the next instance.
//   4. Checks each instance's settings against the list's `expect` (new shared features that need a per-portal switch:
//      deviceApproval, trustProxy, machines.keepAgentsOnRestart) and logs the ones that differ. It never changes a config.
//   5. Checks each listed instance's start-portal.sh (Windows) against the one scripts/instance/new.ts writes now and logs
//      what it lacks (w6603, warn only: startScriptProblem). It never changes the script.
//
// Its state and log are beside the list: update-all.json, update-all.log. No npm package: it runs before npm ci.
//
//   node scripts/instance/update-all.ts --list <instances.json> [--only a,b] [--dry-run] [--no-self]

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { type StepToken, githubStepSync, readToken } from '../../server/githubStep.ts';
import { raiseOwnPriority, raiseTaskPs } from './priority.ts';
import { endProcs, endStart, listProcs, lookOf, raiseStart, type StartLook, startOf } from './startTree.ts';
import { asideDir, putTree, sealTree, STAMP, stagingDir, stampOf, TREE, treeCommit } from './staged.ts';

export interface Instance {
  /** A short name (used in the log and the state). */
  name: string;
  /** The instance's folder (config.json, data, logs). */
  dir: string;
  /** Its checkout of ff-factory, which the portal runs (default <dir>/app). */
  app?: string;
  /** Its config.json (default <dir>/config.json); dataDir and port are read from it. */
  config?: string;
  /** The portal's logon task (Windows) or LaunchAgent label (macOS). */
  portalTask: string;
  /** The daemon's task or label, when the daemon runs from the portal's app folder (`daemonInApp`). */
  daemonTask?: string;
  /** The daemon on this computer runs from `app` (the hand-made layout): stop it around npm ci, start it after. */
  daemonInApp?: boolean;
  /** The daemon's daemon.json, to find its process (default <dir>/daemon.json). */
  daemonConfig?: string;
  /** The machines that run this instance's daemons, for the record (docs/instances.md). */
  machines?: string[];
  /** Settings a shared feature needs set per portal, by dotted path: logged when config.json differs. */
  expect?: Record<string, unknown>;
  /** false: listed, never updated (a demo kept on its commit on purpose). */
  enabled?: boolean;
}

export interface InstanceList {
  version: 1;
  /** The portal whose verified commit the others follow. */
  leader: { url: string; stableMinutes?: number };
  /** The branch a target must be on (default main). */
  branch?: string;
  /** Folder holding node (prepended to PATH for npm and the tasks' children). */
  nodeDir?: string;
  /** The updater's own checkout of ff-factory (default: the one this script runs from). */
  self?: string;
  drainMinutes?: number;
  healthMinutes?: number;
  /** w11104: the most a start that is still loading after healthMinutes may take in all, in minutes. */
  startMinutes?: number;
  /** w9520: the most one npm step (npm ci, the web's npm ci, the web build) may take, in minutes. */
  installMinutes?: number;
  /** w9520: how long one may go with no output and no change in its node_modules or dist before it is ended as hung. */
  stallMinutes?: number;
  /** w9520: after an install that timed out, how long the instance waits before the same commit is tried again. */
  retryMinutes?: number;
  instances: Instance[];
}

export interface State {
  leader?: { sha: string; since: string };
  /** Commits that failed on a specific instance, keyed by `${instance}:${sha}` (w10801; legacy bare-sha keys are migrated on read). */
  failed: Record<string, { instance: string; at: string; error: string }>;
  /** The last roll of each instance. */
  last: Record<string, { at: string; from?: string; to: string; ok: boolean; note: string }>;
  settings: Record<string, string[]>;
  /** Instances that run a commit the lead's does not contain (updated ahead by hand): `<theirs>><lead's>`, said once. */
  ahead?: Record<string, string>;
  /** Instances whose tasks this user cannot control (Resolved.control), with the reason: said once, retried each pass. */
  blocked?: Record<string, string>;
  /** What each instance's start-portal.sh lacks (startScriptProblem), "" when nothing: said when it changes (w6603). */
  scripts?: Record<string, string>;
  /** Rolls under way (w7265), written to disk before the drain and at each step, removed when the roll ends. A pass that
   *  finds one left by an updater that died (a crash, a reboot, a kill) finishes or reverts it: see heal(). */
  rolling?: Record<string, RollMarker>;
  /** Instances left down or unverified that a person must look at (w7265), with why: logged as ALERT when set or changed,
   *  removed once the instance answers again. */
  alerts?: Record<string, string>;
  /** How the last pass ended (w7265): a pass that rolls nothing logs no line, so this says it ran. */
  lastPass?: { at: string; result: string };
  /** Instances whose portal does not answer while their task(s) are enabled and no roll of ours is open (w8913): since
   *  when, when this updater last started their task, and how often. Removed once the portal answers. */
  down?: Record<string, { since: string; last: string; starts: number }>;
  /** Instances whose roll to `to` timed out (w9520): not marked failed, tried again once `until` has passed. */
  deferred?: Record<string, { to: string; until: string; why: string }>;
  /** The updater's own update did not happen (w10872): `fails` passes in a row for a reason that may pass by itself, or
   *  `said`, the lasting reason already logged. Removed once its checkout is on the target. */
  self?: { fails: number; said?: string };
}

/** A roll under way (w7265): enough for the next pass to finish or revert it after this process dies. */
export interface RollMarker {
  from: string;
  to: string;
  /** When the roll began. */
  at: string;
  /** The step it last began: drain, stop, update (checkout and build), start (start and verify), rollback. */
  step: 'check' | 'prepare' | 'drain' | 'stop' | 'update' | 'start' | 'rollback';
  /** The tasks the roll disables (and must enable again). */
  tasks: string[];
  /** How many runs have worked on this roll: 1 the roll itself, each heal adds one. */
  attempts: number;
  pid: number;
  /** When the step was saved (w10862): the updater was alive then. */
  stepAt?: string;
  /** A heal went back only because the lead did: the target did not fail here, so closing it marks nothing failed. */
  leadOnly?: boolean;
}

/** A heal finishes the roll forward once; when that heal dies too it reverts; after that it only enables the tasks. */
export const HEAL_REVERT_AT = 3;
export const HEAL_GIVE_UP_AT = 4;

/** What the updater does to the world: injected, so the tests drive it with fakes. */
export interface Deps {
  now(): number;
  /** /api/health's sha (short), or undefined when it does not answer. */
  health(url: string, timeoutMs?: number): Promise<string | undefined>;
  /** Why the last health() gave no commit (w10872), for the log. */
  healthWhy?(): string;
  git(cwd: string, args: string[]): { code: number; out: string };
  /** npm ci, the web's npm ci and its build, in `app`, each under the list's time limits. Throws with the step that
   *  failed, a StepTimeout when one ran over its limit or made no progress (its process tree is ended first). */
  build(app: string): Promise<void> | void;
  /** w9520: the same install and build of `target` in a staging worktree beside the instance's app, while its portal
   *  still runs. The folder is kept for the roll (w10862), and removed again when this throws, as build does. */
  prepare(i: Resolved, target: string): Promise<void>;
  /** w10862: rename a folder (fs.renameSync); staged.ts retries it. */
  rename(from: string, to: string): void;
  /** w10862: delete the instance's staging and set-aside folders, and nothing else. */
  clear(i: Resolved): Promise<void>;
  /** When this computer last started (ms), and the commit the updater itself runs, for the log. */
  bootAt?(): number;
  updater?: string;
  /** Stop the portal (its drain is done) and, with daemonInApp, its daemon. Returns only once none of the cell's start is
   *  left, the task's shell and a portal that does not listen yet included (w11104, startTree.ts); throws otherwise. */
  stop(i: Resolved): Promise<void>;
  /** w11104: bring the stopped portal's task to the priority new cells get, when it is below Normal. What it changed, or
   *  undefined when there was nothing to change. Throws when it could not; the roll goes on. */
  raiseTask?(i: Resolved): string | undefined;
  /** Start the portal's task, and the daemon's with daemonInApp. */
  start(i: Resolved): void;
  /** w11104: the processes of the cell's start now, to tell a slow start from a dead one. Undefined: they cannot be read. */
  look?(i: Resolved): StartLook | undefined;
  /** Why this user cannot disable and enable the instance's task(s), or undefined when it can. Checked before the drain
   *  (w4218): a portal told to stop whose task the roll then cannot disable stays stopped. */
  control(i: Resolved): string | undefined;
  /** Enable the instance's task(s) without starting them. Throws naming each task that could not be enabled. */
  enable(i: Resolved): void;
  /** Which of the instance's task(s) are Disabled now ([] where this platform has none to read). */
  disabled(i: Resolved): string[];
  /** Write the state to disk now and durably (the roll marker must outlive a power loss). */
  save(state: State): void;
  sleep(ms: number): Promise<void>;
  log(line: string): void;
}

/** The task(s) a roll disables: the portal's, and the daemon's with daemonInApp. */
export const rollTasks = (i: Instance) => [i.portalTask, ...(i.daemonInApp && i.daemonTask ? [i.daemonTask] : [])];

/** The instance a roll of this process is working on, for the exit log (w7265). */
let rollingNow: string | undefined;

export interface Resolved extends Instance {
  app: string;
  config: string;
  dataDir: string;
  port: number;
  daemonConfig: string;
}

export const DEFAULTS = { stableMinutes: 5, drainMinutes: 30, healthMinutes: 6, startMinutes: 20, branch: 'main', installMinutes: 20, stallMinutes: 8, retryMinutes: 60 };

/** w11104: a start still running after healthMinutes is waited for only while its portal used CPU or read within this time. */
export const START_STALL_MS = 3 * 60_000;
/** w11104: how often a start's processes are listed: rarely, since each listing starts a PowerShell on a busy computer. */
export const START_LOOK_MS = 60_000;
/** w11104: how many more times a cell that does not answer after a rollback is started, as many as DOWN_ALERT_STARTS. */
export const ROLLBACK_RESTARTS = 3;
/** w11104: how often a stop is tried before a rollback, and the wait between: no file is swapped under a live start. */
export const STOP_TRIES = 3;
const STOP_AGAIN_MS = 10_000;
/** w11104: a cell put back after a failed stop must still answer this much later: the portal that would not end may yet exit. */
const STAYS_UP_MS = 30_000;

/** An npm step that ran over its limit or made no progress, and was ended (w9520). Not the commit's fault. */
export class StepTimeout extends Error {
  readonly timedOut = true;
}
export const isTimeout = (e: unknown) => !!(e && typeof e === 'object' && (e as { timedOut?: unknown }).timedOut === true);

/** w10801: On Windows, non-elevated checkouts/worktrees fail on repo symlinks (e.g. AGENTS.md) unless core.symlinks=false. */
export const winGitFlags = (platform: NodeJS.Platform = process.platform): string[] =>
  platform === 'win32' ? ['-c', 'core.symlinks=false'] : [];

/** w10801: Preserve full git error output instead of truncating to the last 2 lines (cap only huge output, keeping both head and tail). */
export function formatGitError(out: string, maxChars = 4000): string {
  const joined = out
    .trim()
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' | ');
  if (joined.length <= maxChars) return joined;
  const half = Math.floor((maxChars - 5) / 2);
  return `${joined.slice(0, half)} ... ${joined.slice(-half)}`;
}

/** w10801: Build git worktree add arguments (with -c core.symlinks=false on Windows). */
export function worktreeAddArgs(staging: string, target: string, platform: NodeJS.Platform = process.platform): string[] {
  return ['-c', 'advice.detachedHead=false', ...winGitFlags(platform), 'worktree', 'add', '--force', '--detach', staging, target];
}

/** w10801: Build git checkout arguments (with -c core.symlinks=false on Windows). */
export function checkoutArgs(target: string, o: { force?: boolean; platform?: NodeJS.Platform } = {}): string[] {
  return ['-c', 'advice.detachedHead=false', ...winGitFlags(o.platform), 'checkout', '--quiet', ...(o.force ? ['--force'] : []), '--detach', target];
}

/** w10801: Per-instance failure key in `state.failed`. */
export const failedKey = (instance: string, sha: string) => `${instance}:${sha}`;

/** w10801: Whether `sha` has already failed on `instance`. */
export function isFailedFor(state: State, instance: string, sha: string): boolean {
  return Boolean(state.failed[failedKey(instance, sha)] || state.failed[sha]?.instance === instance);
}

/** w10801: Distinct instance names that have failed `sha` (supports both scoped and legacy bare-sha keys). */
export function failedInstancesFor(state: State, sha: string): string[] {
  const names = new Set<string>();
  for (const [k, v] of Object.entries(state.failed)) {
    const idx = k.indexOf(':');
    if (idx > 0) {
      if (k.slice(idx + 1) === sha) names.add(k.slice(0, idx));
    } else if (k === sha && v?.instance) {
      names.add(v.instance);
    }
  }
  return [...names];
}

/** w10801: Migrate legacy bare-sha `state.failed` entries to `${instance}:${sha}` backward-compatibly. */
export function migrateFailed(raw: Record<string, { instance: string; at: string; error: string }> | undefined): Record<string, { instance: string; at: string; error: string }> {
  const out: Record<string, { instance: string; at: string; error: string }> = {};
  for (const [k, v] of Object.entries(raw ?? {})) {
    if (!v || typeof v !== 'object') continue;
    if (k.includes(':')) {
      out[k] = v;
    } else if (typeof v.instance === 'string' && v.instance) {
      const scoped = failedKey(v.instance, k);
      out[scoped] ??= v;
    }
  }
  return out;
}

/**
 * w8913: how long a portal may stay silent, with its task(s) enabled and no roll of ours open, before this updater starts
 * its task (and again after each such wait). A portal starts in well under a minute; its task restarts it only after a
 * failing exit, so one that exits cleanly (the plain restart.request of a roll whose stop gave up first) stays down: on
 * 2026-12-06 left-to-solve's stop timed out ("pid 53180 still listens"), the Start the roll gave it found the task still
 * running, the portal then exited cleanly, and every pass for 2.5 days logged "it may be starting".
 */
export const DOWN_START_MINUTES = 10;
/** After this many starts that did not bring it back, a person is alerted (the starts go on). */
export const DOWN_ALERT_STARTS = 3;
const SHA = /^[0-9a-f]{7,40}$/;
/** An instance name: lower case letters, digits and -, as the list takes it (scripts/instance/new.ts makes them). */
export const INSTANCE_NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

export function readList(file: string): InstanceList {
  const l = JSON.parse(stripBom(fs.readFileSync(file, 'utf8'))) as InstanceList;
  const bad = listProblem(l);
  if (bad) throw new Error(`${file}: ${bad}`);
  return l;
}

export function listProblem(l: InstanceList): string | undefined {
  if (l?.version !== 1) return 'version must be 1';
  if (!/^https?:\/\/[^/]+/.test(l.leader?.url ?? '')) return 'leader.url must be the lead portal\'s base URL';
  if (!Array.isArray(l.instances)) return 'instances must be a list';
  const names = new Set<string>();
  for (const i of l.instances) {
    if (!INSTANCE_NAME.test(i?.name ?? '')) return `instance name ${JSON.stringify(i?.name)}: lower case letters, digits and -`;
    if (names.has(i.name)) return `instance ${i.name} is listed twice`;
    names.add(i.name);
    if (!i.dir) return `instance ${i.name}: dir is missing`;
    if (!i.portalTask) return `instance ${i.name}: portalTask is missing`;
    if (i.daemonInApp && !i.daemonTask) return `instance ${i.name}: daemonInApp needs daemonTask`;
  }
  return undefined;
}

/** An instance's paths, and the port and dataDir its config.json gives. */
export function resolve(i: Instance): Resolved {
  const config = i.config ?? path.join(i.dir, 'config.json');
  const c = JSON.parse(stripBom(fs.readFileSync(config, 'utf8'))) as { port?: number; dataDir?: string };
  const app = i.app ?? path.join(i.dir, 'app');
  return { ...i, app, config, port: c.port ?? 8787, dataDir: path.resolve(app, c.dataDir ?? 'data'), daemonConfig: i.daemonConfig ?? path.join(i.dir, 'daemon.json') };
}

/** The dotted paths of `expect` that config.json does not have as given: "deviceApproval: off, expected members". */
export function settingsDiff(config: Record<string, unknown>, expect: Record<string, unknown> | undefined): string[] {
  const out: string[] = [];
  for (const [key, want] of Object.entries(expect ?? {})) {
    let v: unknown = config;
    for (const k of key.split('.')) v = v && typeof v === 'object' ? (v as Record<string, unknown>)[k] : undefined;
    if (JSON.stringify(v) !== JSON.stringify(want)) out.push(`${key}: ${v === undefined ? 'unset' : JSON.stringify(v)}, expected ${JSON.stringify(want)}`);
  }
  return out;
}

/**
 * What a Windows instance's start-portal.sh lacks next to the one scripts/instance/new.ts writes now (w6603, warn only),
 * or undefined when it has it: the portal priority raise (w6221) with the winpid read again (w6542, ff-factory #1508). A
 * one-shot read could name the forked bash.exe instead of the portal's node.exe, so the raise missed the portal.
 */
export function startScriptProblem(text: string): string | undefined {
  if (text.includes('FF_PORTAL_PID=$(cat "/proc/$portal/winpid")')) return "has the one-shot priority raise ff-factory #1508 replaced (w6542): it can raise a bash.exe and leave the portal at its task's low priority";
  if (!text.includes("read -r -d '' PRIO")) return "raises no priority (w6221): the portal runs at its task's below-normal CPU, I/O and memory priority";
  if (!text.includes('for try in 1 2 3 4 5')) return 'has an older priority raise without the winpid retry (w6542)';
  return undefined;
}

export const sameCommit = (a: string | undefined, b: string | undefined) => !!a && !!b && (a.startsWith(b) || b.startsWith(a));

/**
 * The commit to roll to: the lead's, once it has reported it for stableMinutes. Updates `state.leader`. Undefined while
 * the lead does not answer or its commit is new.
 */
export function stableTarget(sha: string | undefined, state: State, now: number, stableMinutes: number): string | undefined {
  if (!sha || !SHA.test(sha)) return undefined;
  if (!state.leader || !sameCommit(state.leader.sha, sha)) {
    state.leader = { sha, since: new Date(now).toISOString() };
    return stableMinutes <= 0 ? sha : undefined;
  }
  if (stableMinutes <= 0) return state.leader.sha;
  return now - Date.parse(state.leader.since) >= stableMinutes * 60_000 ? state.leader.sha : undefined;
}

export interface TickResult {
  target?: string;
  rolled: string[];
  failed?: string;
  skipped: string[];
}

/** How often a pass asks the lead for its commit before it gives up, and the wait between two tries (w10872). */
export const LEAD_TRIES = 4;
export const LEAD_WAIT_MS = 15_000;

/** What a pass follows: the lead's answer, and the commit to move to (undefined: none yet). */
export interface Target {
  lead?: string;
  short?: string;
}

/**
 * w10872: the one time a pass asks the lead and decides its target; the updater's own checkout and the instances both
 * follow this result. Two separate checks let the first time out (or fall just short of stableMinutes) and the second
 * pass, so instances were rolled by an updater that had not updated itself.
 */
export async function leadTarget(l: InstanceList, state: State, d: Deps, immediate = false): Promise<Target> {
  const why = () => d.healthWhy?.() || 'no answer';
  let first = '';
  for (let k = 1; k <= LEAD_TRIES; k++) {
    if (k > 1) await d.sleep(LEAD_WAIT_MS);
    const lead = await d.health(l.leader.url);
    if (!lead) {
      first ||= why();
      continue;
    }
    if (k > 1) d.log(`the lead portal ${l.leader.url} answered on try ${k} of ${LEAD_TRIES} (the first: ${first})`);
    const before = state.leader?.sha;
    const minutes = immediate ? 0 : (l.leader.stableMinutes ?? DEFAULTS.stableMinutes);
    const short = stableTarget(lead, state, d.now(), minutes);
    if (!short && !sameCommit(before, lead)) d.log(`the lead portal is on ${lead.slice(0, 9)}, first seen now: the updater and the instances follow it once it has held for ${minutes} min`);
    return { lead, short };
  }
  d.log(`the lead portal ${l.leader.url} does not answer (${LEAD_TRIES} tries, the last: ${why()}); nothing to follow, so neither the updater nor an instance is updated in this pass`);
  return {};
}

/** One pass: pick the target, roll each instance that is not on it, one at a time. */
/** target: what this pass already decided (leadTarget); hold: why no instance may be rolled in it (updaterFirst). */
/** listed: every name in the whole list when --only cut it down; a marker of one of those is left for a pass that includes it. */
export async function tick(l: InstanceList, state: State, d: Deps, o: { dryRun?: boolean; listed?: string[]; stopOnFail?: boolean; immediate?: boolean; target?: Target; hold?: string } = {}): Promise<TickResult> {
  const res: TickResult = { rolled: [], skipped: [] };
  const { lead, short } = o.target ?? (await leadTarget(l, state, d, o.immediate));
  const instances = l.instances.filter((i) => i.enabled !== false).map(resolve);
  // w6603: each listed instance's start-portal.sh, against the one new.ts writes now; logged when it changes, never fixed here.
  for (const i of l.instances) {
    const file = path.join(i.dir, 'start-portal.sh');
    let problem = '';
    try {
      problem = fs.existsSync(file) ? (startScriptProblem(fs.readFileSync(file, 'utf8')) ?? '') : '';
    } catch (e) {
      problem = `cannot be read: ${(e as Error).message}`;
    }
    state.scripts ??= {};
    if (problem !== (state.scripts[i.name] ?? '')) d.log(`${i.name}: start-portal.sh ${problem ? `${problem} (w6603: scripts/instance/new.ts writes the current one; not changed here)` : 'matches the current one'}`);
    state.scripts[i.name] = problem;
  }
  for (const i of instances) {
    try {
      const diff = settingsDiff(JSON.parse(stripBom(fs.readFileSync(i.config, 'utf8'))), i.expect);
      if (diff.join() !== (state.settings[i.name] ?? []).join()) d.log(`${i.name}: settings ${diff.length ? `differ from the list: ${diff.join('; ')}` : 'match the list'}`);
      state.settings[i.name] = diff;
    } catch (e) {
      d.log(`${i.name}: cannot read ${i.config}: ${(e as Error).message}`);
    }
  }
  // w7265: a roll an earlier run began and never ended (on 2026-11-30 BEAST lost power in the middle of Lens Scout's
  // `npm ci`, and the pass after the reboot found its tasks disabled and skipped "a portal that does not answer"). Healed
  // first, whatever the lead says: its tasks are disabled and its code may be half installed.
  for (const name of Object.keys(state.rolling ?? {})) {
    const inst = l.instances.find((x) => x.name === name);
    const m = state.rolling![name];
    if (!inst && o.listed?.includes(name)) {
      d.log(`${name}: a roll ${m.from.slice(0, 9)} -> ${m.to.slice(0, 9)} did not finish; --only leaves it out, so it is left for a pass that includes it`);
      continue;
    }
    if (!inst) {
      alert(state, name, `a roll ${m.from.slice(0, 9)} -> ${m.to.slice(0, 9)} did not finish, and it is no longer in the list: enable its task(s) ${m.tasks.join(', ')} and check it by hand`, d);
      dropMarker(state, name);
      d.save(state);
      continue;
    }
    let i: Resolved;
    try {
      i = resolve(inst);
    } catch (e) {
      alert(state, name, `a roll ${m.from.slice(0, 9)} -> ${m.to.slice(0, 9)} did not finish, and its config cannot be read (${(e as Error).message}); left for a person`, d);
      continue;
    }
    if (o.dryRun) {
      d.log(`${name}: would heal a roll ${m.from.slice(0, 9)} -> ${m.to.slice(0, 9)} that did not finish (step ${m.step}) (dry run)`);
      continue;
    }
    const r = await heal(i, m, state, l, d, lead);
    await sweep(i, state, d);
    if (r && !r.ok && r.timedOut) {
      defer(state, name, m.to, r, l, d);
      res.skipped.push(name);
      continue;
    }
    if (r && !r.ok) {
      if (r.stopFailed) defer(state, name, m.to, r, l, d);
      res.failed = name;
      d.log(`${name}: healing its unfinished roll failed (${r.note}); the batch stops here, the instances after it stay where they are`);
      return res;
    }
    if (r?.ok) res.rolled.push(name);
  }
  // w8913: a portal that is down with no roll of ours open is looked at every pass, whatever the lead does.
  const down = new Set<string>();
  for (const i of instances) {
    if (state.rolling?.[i.name]) continue;
    if (await d.health(`http://127.0.0.1:${i.port}`)) {
      if (state.down?.[i.name]) {
        d.log(`${i.name}: its portal answers again (down since ${state.down[i.name].since})`);
        delete state.down[i.name];
      }
      if (!o.dryRun) await sweep(i, state, d); // what an updater that died after its roll left behind
      continue;
    }
    down.add(i.name);
    portalDown(i, state, d, o.dryRun);
  }
  // No answer (leadTarget logged it), a commit still too new, or an updater that must update itself first (w10872).
  if (!lead || !short || o.hold) return res;
  const branch = l.branch ?? DEFAULTS.branch;
  for (const i of instances) {
    const open = state.rolling?.[i.name];
    if (open) {
      // A roll whose heal could not enable its task(s) again keeps its marker and its ALERT; it is not rolled again, and
      // the alert is not cleared just because the portal answers (a Disabled task does not restart it after a reboot).
      d.log(`${i.name}: its roll ${open.from.slice(0, 9)} -> ${open.to.slice(0, 9)} is still open (step ${open.step}); left for the next pass's heal`);
      res.skipped.push(i.name);
      continue;
    }
    const cur = await d.health(`http://127.0.0.1:${i.port}`);
    if (cur) {
      // Answering is not enough to end an ALERT: a task left Disabled (a daemon whose Enable was refused in a start that
      // threw) does not start again after a reboot. Warn only: the updater does not enable a task it did not just roll.
      let off: string[] = [];
      let unread = '';
      try {
        off = d.disabled(i);
      } catch (e) {
        // Unknown (PowerShell failed): an ALERT stays until a good read shows every task enabled (w7285).
        unread = (e as Error).message;
        d.log(`${i.name}: its tasks' state could not be read (${unread})${state.alerts?.[i.name] ? '; its ALERT is kept' : ''}`);
      }
      if (off.length) alert(state, i.name, `its portal answers on ${cur}, but its task(s) ${off.join(', ')} are Disabled: they will not start it after a reboot, and it is not rolled while they are; enable them`, d);
      else if (!unread) clearAlert(state, i.name, `answers again on ${cur}`, d);
    }
    if (sameCommit(cur, short)) continue;
    if (!cur) {
      // Said (and its task started when it has been down long enough) by portalDown above, unless it went down since.
      if (!down.has(i.name)) d.log(`${i.name}: its portal on :${i.port} does not answer; not touched (it may be starting)`);
      res.skipped.push(i.name);
      continue;
    }
    let fetchRes: { code: number; out: string };
    try {
      fetchRes = d.git(i.app, ['fetch', '--quiet', 'origin']);
    } catch (e) {
      if (isTimeout(e)) {
        d.log(`${i.name}: TIMEOUT: git fetch timed out in ${i.app} (${(e as Error).message}); skipping ${i.name} for this pass`);
        res.skipped.push(i.name);
        continue;
      }
      throw e;
    }
    if (fetchRes.code !== 0) {
      d.log(`${i.name}: git fetch failed in ${i.app}${fetchRes.out.trim() ? `: ${formatGitError(fetchRes.out)}` : ''}; not touched`);
      res.skipped.push(i.name);
      continue;
    }
    const full = d.git(i.app, ['rev-parse', '--verify', '--quiet', `${short}^{commit}`]).out.trim();
    if (!/^[0-9a-f]{40}$/.test(full)) {
      d.log(`${i.name}: the lead's commit ${short} is not in ${i.app}'s origin; not touched`);
      res.skipped.push(i.name);
      continue;
    }
    res.target = full;
    if (isFailedFor(state, i.name, full)) {
      res.skipped.push(i.name);
      continue;
    }
    const failedElsewhere = failedInstancesFor(state, full);
    if (failedElsewhere.length >= 2) {
      res.skipped.push(i.name);
      continue;
    }
    // w9520: an install of this commit timed out here; tried again only once its wait is over.
    const def = state.deferred?.[i.name];
    if (def && def.to === full && Date.parse(def.until) > d.now()) {
      res.skipped.push(i.name);
      continue;
    }
    if (def) delete state.deferred![i.name];
    if (d.git(i.app, ['merge-base', '--is-ancestor', full, `origin/${branch}`]).code !== 0) {
      d.log(`the lead runs ${short}, which is not on origin/${branch}; no instance follows it`);
      return res;
    }
    const prev = d.git(i.app, ['rev-parse', 'HEAD']).out.trim();
    // Forward only (w14): an instance updated ahead of the lead by hand (the Lens portal to 65a3333 on 2026-11-14 while
    // the lead ran 6d30071) is not rolled back to the lead's older commit; it is followed again once the lead passes it.
    if (d.git(i.app, ['merge-base', '--is-ancestor', prev, full]).code !== 0) {
      const key = `${prev}>${full}`;
      if (state.ahead?.[i.name] !== key) d.log(`${i.name}: it runs ${prev.slice(0, 9)}, which the lead's ${full.slice(0, 9)} does not contain (updated ahead of the lead); not rolled back`);
      (state.ahead ??= {})[i.name] = key;
      res.skipped.push(i.name);
      continue;
    }
    if (state.ahead?.[i.name]) delete state.ahead[i.name];
    if (d.git(i.app, ['status', '--porcelain', '--untracked-files=no']).out.trim()) {
      d.log(`${i.name}: ${i.app} has modified tracked files; not touched (commit or discard them)`);
      res.skipped.push(i.name);
      continue;
    }
    // Before the drain (w4218): on 2026-11-14 the Lens portal drained and stopped, then Disable-ScheduledTask was refused
    // (its tasks were registered from an elevated shell: Administrators own them, the user may only read) and it stayed down.
    // w7265: the check disables and enables the tasks again at once; a marker covers that second too.
    const marker: RollMarker = { from: prev, to: full, at: new Date(d.now()).toISOString(), step: 'check', tasks: rollTasks(i), attempts: 1, pid: process.pid };
    const mark = markerFor(i.name, marker, state, d);
    const before = o.dryRun ? [] : d.disabled(i);
    if (!o.dryRun) mark('check');
    const blocked = d.control(i);
    // A check that disabled a task and then could not enable it: keep the marker (the next pass heals it) and alert.
    const leftOff = blocked && !o.dryRun ? d.disabled(i).filter((t) => !before.includes(t)) : [];
    if (leftOff.length) alert(state, i.name, `the task check left ${leftOff.join(', ')} Disabled (${blocked}); the next pass tries to enable it again`, d);
    else if (blocked && !o.dryRun) mark(undefined);
    if (blocked) {
      if (state.blocked?.[i.name] !== blocked) d.log(`${i.name}: not touched: ${blocked}`);
      (state.blocked ??= {})[i.name] = blocked;
      res.skipped.push(i.name);
      continue;
    }
    if (state.blocked?.[i.name]) delete state.blocked[i.name];
    if (o.dryRun) {
      d.log(`${i.name}: would roll ${prev.slice(0, 9)} -> ${full.slice(0, 9)} (dry run)`);
      continue;
    }
    let r: RollResult;
    try {
      r = await roll(i, prev, full, l, d, mark);
      finishRoll(i, prev, full, r, state, d);
    } catch (e) {
      // A step threw (w7265): the marker says where it was; heal it now rather than leave it to the next pass.
      d.log(`${i.name}: the roll threw at step "${marker.step}": ${(e as Error)?.stack ?? String(e)}; healing it now`);
      r = (await heal(i, marker, state, l, d, lead)) ?? { ok: false, note: `the roll threw: ${(e as Error)?.message ?? String(e)}; the heal found its portal answering` };
      if (!r.ok && !state.last[i.name]?.note.includes(r.note)) state.last[i.name] = { at: new Date(d.now()).toISOString(), from: prev, to: prev, ok: false, note: r.note };
    }
    await sweep(i, state, d);
    if (!r.ok && r.timedOut) {
      defer(state, i.name, full, r, l, d);
      res.skipped.push(i.name);
      continue;
    }
    if (r.stopFailed) {
      // The batch stops: what kept this cell from ending may keep the next one, and each try takes a cell offline.
      defer(state, i.name, full, r, l, d);
      res.failed = i.name;
      return res;
    }
    if (!r.ok) {
      const failedCells = failedInstancesFor(state, full);
      if (r.prepareFailed && !o.stopOnFail && failedCells.length < 2) {
        d.log(`${i.name}: ${full.slice(0, 9)} failed in prepare before touching its live folder (${r.note}); skipping ${i.name} only and continuing with remaining instances`);
        res.skipped.push(i.name);
        continue;
      }
      res.failed = i.name;
      const why = failedCells.length >= 2 ? `verified bad commit across ${failedCells.length} cells (${failedCells.join(', ')})` : o.stopOnFail ? '--stop-on-fail' : 'live roll failed';
      d.log(`${i.name}: ${full.slice(0, 9)} failed (${r.note}; ${why}); the batch stops here, the instances after it stay where they are`);
      return res;
    }
    res.rolled.push(i.name);
  }
  return res;
}

/** off: task(s) still Disabled after a rollback whose portal answers: the marker is kept and an ALERT raised (w7265).
 *  timedOut: an npm/git step of the target ran over its limit (w9520, w10801): the instance waits retryMinutes, the batch goes on.
 *  prepareFailed: failed in prepare() before touching the live folder (w10801): skips only this cell unless >=2 cells fail or --stop-on-fail.
 *  stopFailed: it could not be stopped (w11104), which says nothing about the commit: not marked failed, tried again after
 *  retryMinutes; the batch stops for this pass.
 *  open: its start could not be ended, so the previous commit was not put back (w11104): the marker is kept and an ALERT raised. */
export type RollResult = { open?: boolean; ok: boolean; note: string; down?: boolean; targetFailed?: boolean; off?: string[]; timedOut?: boolean; prepareFailed?: boolean; stopFailed?: boolean };

/** w9520: a roll whose install timed out, or whose start was still loading at its limit, or whose stop failed (w11104): said once in plain words, not marked failed, tried again after retryMinutes. */
function defer(state: State, name: string, target: string, r: RollResult, l: InstanceList, d: Deps) {
  const min = l.retryMinutes ?? DEFAULTS.retryMinutes;
  const until = new Date(d.now() + min * 60_000).toISOString();
  (state.deferred ??= {})[name] = { to: target, until, why: r.note };
  d.save(state);
  if (r.stopFailed) {
    d.log(`${name}: the roll to ${target.slice(0, 9)} failed at its stop (${r.note}). That says nothing about the commit, so it is not marked failed; ${name} tries it again after ${until}. The batch stops here for this pass`);
    return;
  }
  d.log(`${name}: TIMEOUT: the roll to ${target.slice(0, 9)} timed out (${r.note}). A hung install or a slow start says nothing about the commit, so it is not marked failed; ${name} tries it again after ${until}. Going on with the next instance`);
}

/**
 * Removes the staging and set-aside folders once no roll needs them (w10862): the roll is closed, verified or not. Kept
 * while the app folder holds folders of more than one commit, or the portal is down and its install is not its
 * checkout's: a person may need them.
 */
async function sweep(i: Resolved, state: State, d: Deps) {
  if (state.rolling?.[i.name] || ![stagingDir(i), asideDir(i)].some((x) => fs.existsSync(x))) return;
  const tree = treeCommit(i.app);
  if (tree === 'mixed' || (!(await d.health(`http://127.0.0.1:${i.port}`)) && tree !== d.git(i.app, ['rev-parse', 'HEAD']).out.trim())) return;
  const began = d.now();
  try {
    await d.clear(i);
    d.log(`${i.name}: removed its staging and set-aside folders (${span(d.now() - began)})`);
  } catch (e) {
    d.log(`${i.name}: removing its staging and set-aside folders failed (${(e as Error).message}); the next pass tries again`);
  }
}

/** Moves the marker to each step on disk (w7265); undefined: the roll is over. */
type Mark = (step: RollMarker['step'] | undefined) => void;

/** Drops an instance's roll marker, and the map with the last one. */
function dropMarker(state: State, name: string) {
  if (!state.rolling) return;
  delete state.rolling[name];
  if (!Object.keys(state.rolling).length) delete state.rolling;
}

function markerFor(name: string, m: RollMarker, state: State, d: Deps): Mark {
  return (step) => {
    if (step && step === m.step && state.rolling?.[name] === m) return; // on disk already
    if (step) {
      m.step = step;
      m.stepAt = new Date(d.now()).toISOString();
      (state.rolling ??= {})[name] = m;
      rollingNow = name;
    } else {
      dropMarker(state, name);
      rollingNow = undefined;
    }
    d.save(state);
  };
}

/** Records a roll's end: the last result, a failed target, an alert when it is left down; drops the marker. */
function finishRoll(i: Resolved, prev: string, target: string, r: RollResult, state: State, d: Deps) {
  const at = new Date(d.now()).toISOString();
  state.last[i.name] = { at, from: prev, to: r.ok ? target : prev, ok: r.ok, note: r.note };
  if (!r.ok && r.targetFailed !== false) state.failed[failedKey(i.name, target)] = { instance: i.name, at, error: r.note };
  if (r.open) alert(state, i.name, `${r.note}; ${prev.slice(0, 9)} was not put back, since no file is swapped under a running start; the roll stays open and the next pass tries again`, d);
  else if (r.down) alert(state, i.name, `${r.note}: it does not answer after the roll; a person must look`, d);
  else if (r.ok) clearAlert(state, i.name, `verified on ${target.slice(0, 9)}`, d);
  // Back up, but a task stays Disabled (the daemon's Enable refused): kept open, so the next pass's heal enables it.
  if (r.off?.length) alert(state, i.name, `back on ${prev.slice(0, 9)}, but its task(s) ${r.off.join(', ')} are still Disabled (${r.note}); the roll stays open and the next pass tries to enable them`, d);
  else if (!r.open) dropMarker(state, i.name);
  rollingNow = undefined;
  d.save(state);
}

/** Says a problem a person must act on, as ALERT in the log once per change, and keeps it in the state (w7265). */
/**
 * A portal that does not answer, with no roll of ours open (w8913). Its task(s) Disabled: warn only (w7265), since a
 * disabled task is a person's call (the Lens Scout case). Enabled: its task should be running it, so once it has been
 * silent DOWN_START_MINUTES this starts the task (Start does nothing to a task that is still running, so a slow start is
 * not doubled), again after each such wait, and alerts after DOWN_ALERT_STARTS starts that did not bring it back.
 */
function portalDown(i: Resolved, state: State, d: Deps, dryRun?: boolean) {
  let off: string[] = [];
  try {
    off = d.disabled(i);
  } catch {
    /* unknown: treated as enabled; a Start of a disabled task fails and says so */
  }
  if (off.length) {
    alert(state, i.name, `its portal on :${i.port} does not answer and its task(s) ${off.join(', ')} are Disabled, with no roll of this updater under way to heal it: it stays down until someone enables them`, d);
    return;
  }
  const iso = new Date(d.now()).toISOString();
  const m = ((state.down ??= {})[i.name] ??= { since: iso, last: iso, starts: 0 });
  const quiet = (d.now() - Date.parse(m.last)) / 60_000;
  if (quiet < DOWN_START_MINUTES) {
    d.log(`${i.name}: its portal on :${i.port} does not answer; not touched (it may be starting; its task is started after ${DOWN_START_MINUTES} min)`);
    return;
  }
  if (dryRun) {
    d.log(`${i.name}: its portal on :${i.port} has not answered since ${m.since}: would start its task (dry run)`);
    return;
  }
  m.starts++;
  m.last = iso;
  d.log(`${i.name}: its portal on :${i.port} has not answered since ${m.since}, with its task(s) enabled: starting its task (start ${m.starts})`);
  try {
    d.start(i);
  } catch (e) {
    alert(state, i.name, `its portal on :${i.port} has not answered since ${m.since}, and starting its task failed: ${(e as Error).message}`, d);
    return;
  }
  if (m.starts >= DOWN_ALERT_STARTS) alert(state, i.name, `its portal on :${i.port} has not answered since ${m.since}, though its task was started ${DOWN_ALERT_STARTS} times or more: a person must read its log`, d);
}

function alert(state: State, name: string, why: string, d: Deps) {
  if ((state.alerts ??= {})[name] !== why) d.log(`${name}: ALERT: ${why}`);
  state.alerts[name] = why;
}

function clearAlert(state: State, name: string, why: string, d: Deps) {
  if (!state.alerts?.[name]) return;
  d.log(`${name}: alert over (${why})`);
  delete state.alerts[name];
}

/** How long Windows may take to write an install's files to disk by itself. */
export const SETTLE_MS = 2 * 60_000;

/**
 * w10862: after a power loss or a crash of the computer, an install finished shortly before it may have its folders and
 * stamps on disk and not all its files' contents. The marker's last save is the latest moment known to be before the
 * crash; an install of the target stamped less than SETTLE_MS before that loses its stamp, so the heal runs npm ci
 * instead. So does one of the previous commit made during the rollback (the stamp of its old install is from before it).
 */
function distrustFresh(i: Resolved, m: RollMarker, d: Deps) {
  if (!d.bootAt || d.bootAt() <= Date.parse(m.at)) return;
  const saved = Date.parse(m.stepAt ?? m.at);
  for (const root of [i.app, stagingDir(i), path.join(asideDir(i), m.to)]) {
    const fresh = TREE.map((t) => path.join(root, t.dir)).filter((x) => {
      const s = stampOf(x);
      const at = Date.parse(s?.at ?? '');
      return s?.commit === m.to ? !(at <= saved - SETTLE_MS) : s?.commit === m.from && m.step === 'rollback' && !(at < saved);
    });
    for (const x of fresh) fs.rmSync(path.join(x, STAMP), { force: true });
    if (fresh.length) d.log(`${i.name}: the computer restarted soon after the install in ${root} was finished: its files may not all be on disk, so it is not used`);
  }
}

/**
 * A roll an earlier run left unfinished (w7265): its process died (a power loss or crash, a kill, an exception) between
 * the drain and the end, so its task(s) may be disabled and its checkout and node_modules half changed. Never leaves the
 * tasks disabled. Undefined when there was nothing to roll (the portal answers): the marker is dropped and the normal
 * pass goes on.
 *   - It answers on the target: the roll got that far; tasks enabled, verified.
 *   - It answers on another commit (started by hand): tasks enabled, marker dropped; the pass rolls it as usual.
 *   - It does not answer: the roll is finished from the stop (no drain: it is down); when a heal already died on it, the
 *     previous commit is put back instead; after that, only the tasks are enabled and a person is alerted.
 */
export async function heal(i: Resolved, m: RollMarker, state: State, l: InstanceList, d: Deps, lead?: string): Promise<RollResult | undefined> {
  const desc = `${m.from.slice(0, 9)} -> ${m.to.slice(0, 9)}`;
  d.log(`${i.name}: found a roll ${desc} that did not finish (begun ${m.at} by pid ${m.pid}, it was at step "${m.step}", run ${m.attempts}): the updater died (a crash, a reboot or a kill) before it ended; healing it`);
  // A power loss in the middle of a checkout leaves git's index.lock, and every git command after it fails.
  const lock = path.join(i.app, '.git', 'index.lock');
  if (fs.existsSync(lock)) {
    fs.rmSync(lock, { force: true });
    d.log(`${i.name}: removed a stale ${lock} the interrupted roll left`);
  }
  const enableNow = (what: string) => {
    let wasOff: string[] = [];
    try {
      wasOff = d.disabled(i);
    } catch {
      /* unknown: enable only */
    }
    try {
      // A task that was Disabled is enabled and started (Start of the running portal's task does nothing): the roll's
      // stop ended the daemon, and its task starts it only at logon.
      if (wasOff.length) d.start(i);
      else d.enable(i);
      return true;
    } catch (e) {
      alert(state, i.name, `${what}, but its task(s) could not be enabled again: ${(e as Error).message}`, d);
      return false;
    }
  };
  const answers = await d.health(`http://127.0.0.1:${i.port}`);
  // Died in the rollback: the target had failed. Only the old commit answering closes it; anything else is put back.
  // w10862: nor does one started by hand on a mix: from the update step on, the install must be the answering commit's.
  const tree = treeCommit(i.app);
  const mixed = !!answers && ['update', 'start', 'rollback'].includes(m.step) && tree !== 'none' && !sameCommit(answers, tree);
  if (mixed) d.log(`${i.name}: it answers on ${answers}, but its installed folders are ${tree === 'mixed' ? 'of more than one commit' : `of ${tree.slice(0, 9)}`}; healing it anyway`);
  const cur = mixed || (m.step === 'rollback' && answers && !sameCommit(answers, m.from.slice(0, 12))) ? undefined : answers;
  if (cur && m.step === 'rollback' && !m.leadOnly) state.failed[failedKey(i.name, m.to)] ??= { instance: i.name, at: new Date(d.now()).toISOString(), error: 'it failed, and the updater died putting the old commit back' };
  if (cur) {
    const onTarget = sameCommit(cur, m.to.slice(0, 12));
    if (onTarget && !fs.existsSync(path.join(i.dataDir, 'update.verified.json'))) {
      writeJson(path.join(i.dataDir, 'update.verified.json'), { sha: m.to, previous: m.from, at: new Date(d.now()).toISOString() });
    }
    const enabled = enableNow(`it answers on ${cur}`);
    d.log(`${i.name}: it answers on ${cur} (${onTarget ? 'the roll\'s target: verified' : `not the target; it is rolled again as usual`}); its task(s) ${enabled ? 'enabled; the unfinished roll is closed' : 'NOT enabled: the roll stays open (its marker and ALERT kept) and the next pass tries again'}`);
    if (onTarget) {
      state.last[i.name] = { at: new Date(d.now()).toISOString(), from: m.from, to: m.to, ok: true, note: 'verified after an interrupted roll' };
    }
    if (!enabled) {
      rollingNow = undefined;
      d.save(state);
      return undefined;
    }
    clearAlert(state, i.name, `answers on ${cur}`, d);
    dropMarker(state, i.name);
    rollingNow = undefined;
    d.save(state);
    return onTarget ? { ok: true, note: 'verified' } : undefined;
  }
  if (m.step === 'check' || m.step === 'prepare') {
    // It died between the task check's disable and its enable, or in the staging install (w9520) before the drain:
    // nothing else was changed. Bring the tasks back.
    let start = '';
    try {
      d.start(i);
    } catch (e) {
      start = (e as Error).message;
    }
    d.log(`${i.name}: it died in the task check, before anything changed; its task(s) ${start ? `could NOT be started (${start})` : 'enabled and started'}`);
    if (start) alert(state, i.name, `its task(s) ${m.tasks.join(', ')} could not be started after an interrupted task check: ${start}`, d);
    dropMarker(state, i.name);
    rollingNow = undefined;
    d.save(state);
    return undefined;
  }
  distrustFresh(i, m, d);
  m.attempts += 1;
  // On disk before any work: a heal that dies in the step it starts in still counts (markerFor skips an unchanged step).
  d.save(state);
  // The target failed on this computer since, or the lead went back to the old commit: do not finish the roll, revert.
  // A roll that died in its rollback had found the target failing: its failure is written only once the rollback ends.
  const leadBack = !!lead && sameCommit(lead, m.from.slice(0, 12)) && !sameCommit(lead, m.to.slice(0, 12));
  const targetFailedHere = isFailedFor(state, i.name, m.to) || failedInstancesFor(state, m.to).length >= 2;
  const forLeadOnly = leadBack && m.step !== 'rollback' && !targetFailedHere && m.attempts < HEAL_REVERT_AT;
  const goBack = m.step === 'rollback' ? `it was putting ${m.from.slice(0, 9)} back when it died (${m.leadOnly ? 'the lead had gone back to it' : `${m.to.slice(0, 9)} had failed`})` : targetFailedHere ? `${m.to.slice(0, 9)} failed on this computer since` : leadBack ? `the lead is back on ${lead}` : '';
  if (m.attempts >= HEAL_GIVE_UP_AT) {
    // The roll and every heal died: do not try again; bring the tasks back and tell a person.
    let start = '';
    try {
      d.start(i);
    } catch (e) {
      start = (e as Error).message;
    }
    const note = `the roll ${desc} and its heals died ${m.attempts - 1} times; its task(s) ${start ? `could NOT be started (${start})` : 'enabled and started'} on whatever its checkout holds`;
    // Its start can bring the portal up: the ALERT says which (w7285). A lead-only go-back marks nothing failed.
    const on = await d.health(`http://127.0.0.1:${i.port}`).catch(() => undefined);
    const r: RollResult = { ok: false, note: on ? `${note}; it answers on ${on}` : note, down: !on, targetFailed: !m.leadOnly };
    if (on) alert(state, i.name, `${r.note}: the updater gave up on this roll; a person should check it`, d);
    finishRoll(i, m.from, m.to, r, state, d);
    return r;
  }
  if (forLeadOnly) m.leadOnly = true;
  const mark = markerFor(i.name, m, state, d);
  if (goBack) d.log(`${i.name}: ${goBack}; putting ${m.from.slice(0, 9)} back rather than finishing the roll`);
  const r = m.attempts >= HEAL_REVERT_AT || goBack
    ? await revert(i, m.from, m.to, goBack || `the roll ${desc} was interrupted, and so was its heal`, l, d, mark)
    : await roll(i, m.from, m.to, l, d, mark, { resume: true });
  // Gone back only because the lead did: the target did not fail here, so it stays eligible.
  if (forLeadOnly || m.leadOnly) r.targetFailed = false;
  finishRoll(i, m.from, m.to, r, state, d);
  return r;
}

/** Drain, stop, update, start, verify; put the old commit back when the new one does not answer. With resume (a heal),
 *  the portal is down already: no drain. */
export async function roll(i: Resolved, prev: string, target: string, l: InstanceList, d: Deps, mark: Mark = () => {}, o: { resume?: boolean } = {}): Promise<RollResult> {
  const drainMinutes = l.drainMinutes ?? DEFAULTS.drainMinutes;
  const at = () => new Date(d.now()).toISOString();
  if (o.resume) d.log(`${i.name}: finishing the roll ${prev.slice(0, 9)} -> ${target.slice(0, 9)} (no drain: it is down)`);
  else {
    // w9520: install and build the target beside the running portal first, so a slow or hung install costs no downtime
    // and a commit whose install fails is never stopped for. After the stop that install is renamed into place (w10862).
    mark('prepare');
    d.log(`${i.name}: installing and building ${target.slice(0, 9)} beside it first, while its portal still runs${d.updater ? ` (the updater runs ${d.updater.slice(0, 9)})` : ''}`);
    try {
      await d.prepare(i, target);
      // w10862: stamped while nothing has changed yet, so every folder is known by its commit before the first rename.
      const staged = sealTree(stagingDir(i), target, d.now(), { movable: true });
      if (staged) d.log(`${i.name}: the staged install cannot be renamed into place (${staged}); npm ci runs after the stop`);
      const old = sealTree(i.app, prev, d.now());
      if (old) d.log(`${i.name}: its present install cannot be kept for a rollback (${old}); a rollback runs npm ci`);
    } catch (e) {
      const timedOut = isTimeout(e);
      const note = `the install of ${target.slice(0, 9)} beside it ${timedOut ? 'timed out' : 'failed'}: ${(e as Error).message}`;
      d.log(`${i.name}: ${note}; its portal was not stopped and stays on ${prev.slice(0, 9)}`);
      return { ok: false, note, ...(timedOut ? { targetFailed: false, timedOut: true } : { prepareFailed: true }) };
    }
    mark('drain');
    d.log(`${i.name}: rolling ${prev.slice(0, 9)} -> ${target.slice(0, 9)}; draining (at most ${drainMinutes} min)`);
    await drain(i, drainMinutes, `update to ${target.slice(0, 9)}, the commit the lead portal verified (update-all)`, d);
  }
  // Off from here: the drain's last act tells the portal to exit. Unknown in a heal: it went down with an earlier updater.
  const offAt = o.resume ? undefined : d.now();
  mark('stop');
  try {
    await d.stop(i);
  } catch (e) {
    // Nothing was changed yet (in a heal: the checkout may be half changed, so it is put back).
    const note = `could not stop it: ${(e as Error).message}`;
    if (o.resume) {
      d.log(`${i.name}: ${note}`);
      return { ...(await revert(i, prev, target, note, l, d, mark)), targetFailed: false, stopFailed: true };
    }
    d.log(`${i.name}: ${note}; left on ${prev.slice(0, 9)}`);
    const start = await startAgain(i, prev, l, d, offAt);
    return { ok: false, note: start ? `${note}; starting it again failed: ${start}` : note, down: !!start, targetFailed: false, stopFailed: true };
  }
  // Only here, with the portal stopped and its task Disabled: nothing of it runs while its task changes (w11104).
  try {
    const line = d.raiseTask?.(i);
    if (line) d.log(`${i.name}: its task ${i.portalTask}: ${line}, as new cells have`);
  } catch (e) {
    d.log(`${i.name}: the priority of its task ${i.portalTask} could not be raised: ${(e as Error).message}; the update goes on`);
  }
  mark('update');
  let error = '';
  let timedOut = false;
  let slow = false;
  let begun = false;
  try {
    const co = d.git(i.app, checkoutArgs(target, { force: o.resume }));
    if (co.code !== 0) throw new Error(`git checkout failed${co.out.trim() ? `: ${formatGitError(co.out)}` : ''}`);
    d.log(`${i.name}: the install of ${target.slice(0, 9)}: ${await putTree(i, target, d)}`);
  } catch (e) {
    error = (e as Error).message;
    timedOut = isTimeout(e);
    if (timedOut) d.log(`${i.name}: TIMEOUT in its install of ${target.slice(0, 9)} with its portal stopped: ${error}; rolling back`);
  }
  if (!error) {
    writeJson(path.join(i.dataDir, 'update.result.json'), { ok: true, at: at(), headBefore: prev, headAfter: target });
    mark('start');
    let started = '';
    try {
      d.start(i);
    } catch (e) {
      started = (e as Error).message;
    }
    const w = started ? undefined : await waitStart(i, target, l, d);
    if (w?.up) {
      writeJson(path.join(i.dataDir, 'update.verified.json'), { sha: target, previous: prev, at: at() });
      d.log(`${i.name}: on ${target.slice(0, 9)}, verified by its /api/health; its portal now updates its machines' daemons${offFor(offAt, d)}`);
      return { ok: true, note: 'verified' };
    }
    error = started ? `starting it failed: ${started}` : `its /api/health did not report ${target.slice(0, 9)} ${w!.why}`;
    slow = !!w?.slow;
    begun = true;
    // Saved before the stop (it can take minutes): an updater that dies in it must heal backwards, not finish the roll.
    mark('rollback');
  }
  // Stopped already only when the install failed: nothing was started since.
  const r = await revert(i, prev, target, error, l, d, mark, { stopped: !begun, offAt });
  return timedOut || (slow && !r.down && !r.open) ? { ...r, targetFailed: false, timedOut: true } : r;
}

const offFor = (offAt: number | undefined, d: Deps) => (offAt === undefined ? '' : `; it was offline ${span(d.now() - offAt)}`);

/**
 * Puts the previous commit back (checkout, its set-aside install or npm ci), enables and starts the task(s) and checks its
 * health. w11104: the cell's whole start is ended first, and no file is swapped while any of it is left; one that does not
 * answer afterwards is started again, at most ROLLBACK_RESTARTS times.
 */
async function revert(i: Resolved, prev: string, target: string, error: string, l: InstanceList, d: Deps, mark: Mark, o: { stopped?: boolean; offAt?: number } = {}): Promise<RollResult> {
  mark('rollback');
  if (!o.stopped) {
    const left = await stopForSwap(i, d);
    if (left) {
      let start = '';
      try {
        d.start(i);
      } catch (e) {
        start = `; starting its task failed: ${(e as Error).message}`;
      }
      const note = `${error}; its start could not be ended (${left})${start}`;
      d.log(`${i.name}: ${note}; nothing was swapped`);
      return { ok: false, note, open: true, down: !(await d.health(`http://127.0.0.1:${i.port}`)) };
    }
  }
  d.log(`${i.name}: ${error}; putting ${prev.slice(0, 9)} back`);
  let back = '';
  const put = async () => {
    back = '';
    try {
      const co = d.git(i.app, checkoutArgs(prev, { force: true }));
      if (co.code !== 0) throw new Error(`git checkout of the previous commit failed${co.out.trim() ? `: ${formatGitError(co.out)}` : ''}`);
      d.log(`${i.name}: the install of ${prev.slice(0, 9)}: ${await putTree(i, prev, d)}`);
    } catch (e) {
      back = (e as Error).message;
    }
  };
  // Always: the task(s) enabled and started, even after a failed checkout or build (w7265).
  const startIt = () => {
    try {
      d.start(i);
    } catch (e) {
      back = back ? `${back}; ${(e as Error).message}` : (e as Error).message;
    }
  };
  await put();
  let putBack = !back;
  writeJson(path.join(i.dataDir, 'update.result.json'), { ok: false, at: new Date(d.now()).toISOString(), error: `update to ${target.slice(0, 9)} rolled back: ${error}`, headBefore: prev, headAfter: prev });
  startIt();
  let w = await waitStart(i, prev, l, d);
  for (let n = 1; !w.up && n <= ROLLBACK_RESTARTS; n++) {
    d.log(`${i.name}: it does not answer on ${prev.slice(0, 9)} after the rollback (${w.why}${back ? `; ${back}` : ''}): starting it again (restart ${n} of ${ROLLBACK_RESTARTS})`);
    const left = await stopForSwap(i, d, 1);
    if (left) d.log(`${i.name}: ${left}; its task is started anyway, no file is swapped`);
    else if (!putBack) {
      await put();
      putBack = !back;
    } else back = '';
    startIt();
    w = await waitStart(i, prev, l, d);
  }
  const up = w.up;
  // The portal can come up while a task stays Disabled (realDeps.start enables the portal's first; the daemon's Enable
  // can still be refused): read them, so it is not left Disabled with no marker and no ALERT.
  let off: string[] = [];
  if (up) {
    try {
      off = d.disabled(i);
    } catch (e) {
      back = back ? `${back}; reading its tasks: ${(e as Error).message}` : `reading its tasks: ${(e as Error).message}`;
    }
  }
  d.log(`${i.name}: ${up ? `back on ${prev.slice(0, 9)}${off.length ? `, but its task(s) ${off.join(', ')} are still Disabled` : ''}${back ? ` (${back})` : ''}${offFor(o.offAt, d)}` : `NOT answering after the rollback and ${ROLLBACK_RESTARTS} more starts${back ? ` (${back})` : ''}: a person must look`}`);
  return { ok: false, note: error + (up ? '; rolled back' : `; rollback did not come up${back ? ` (${back})` : ''}`), down: !up, ...(off.length ? { off } : {}) };
}

/**
 * After a stop that failed, with no file changed: starts the cell on the commit it has, at once, and sees that it answers
 * (w11104). One Start is not enough: Lens Scout's on 2026-12-24 did nothing, and the cell was down for 20 minutes, until a
 * later pass started it. '' once it answers, else why it does not.
 */
async function startAgain(i: Resolved, sha: string, l: InstanceList, d: Deps, offAt?: number): Promise<string> {
  let why = '';
  for (let n = 0; n <= ROLLBACK_RESTARTS; n++) {
    if (n) {
      d.log(`${i.name}: it does not answer on ${sha.slice(0, 9)} after the failed stop (${why}): starting it again (restart ${n} of ${ROLLBACK_RESTARTS})`);
      // What is left of the last start would keep its task running, and a Start of a running task does nothing.
      await stopForSwap(i, d, 1);
    }
    let start = '';
    try {
      d.start(i);
    } catch (e) {
      start = (e as Error).message;
    }
    const w = await waitStart(i, sha, l, d, true);
    if (w.up) {
      await d.sleep(STAYS_UP_MS);
      if (sameCommit(await d.health(`http://127.0.0.1:${i.port}`, 60_000), sha)) {
        d.log(`${i.name}: it answers on ${sha.slice(0, 9)} again${start ? `, but starting its task(s) failed: ${start}` : ''}${offFor(offAt, d)}`);
        return start;
      }
      why = 'it answered, then stopped';
    } else why = start ? `starting its task failed: ${start}` : w.why;
  }
  d.log(`${i.name}: NOT answering after the failed stop and ${ROLLBACK_RESTARTS} more starts (${why}): a person must look`);
  return why;
}

/** Stops the cell so its files may be swapped: undefined once its whole start is gone, else why it is not (w11104). */
async function stopForSwap(i: Resolved, d: Deps, tries = STOP_TRIES): Promise<string | undefined> {
  let why = '';
  for (let n = 1; n <= tries; n++) {
    if (n > 1) await d.sleep(STOP_AGAIN_MS);
    try {
      await d.stop(i);
      return undefined;
    } catch (e) {
      why = (e as Error).message;
      d.log(`${i.name}: stopping it before its files are swapped failed (try ${n} of ${tries}): ${why}`);
    }
  }
  return why;
}

async function drain(i: Resolved, minutes: number, reason: string, d: Deps) {
  const done = path.join(i.dataDir, 'drain.done');
  fs.rmSync(done, { force: true });
  fs.writeFileSync(path.join(i.dataDir, 'restart.request'), JSON.stringify({ drain: 'auto', drainMinutes: minutes, reason, update: false, hold: true, auto: true }));
  const until = d.now() + (minutes + 2) * 60_000;
  while (!fs.existsSync(done) && d.now() < until) await d.sleep(3000);
  d.log(`${i.name}: ${fs.existsSync(done) ? 'drain done' : 'no drain confirmation; stopping anyway'}`);
  fs.rmSync(done, { force: true });
  // The plain request: stop now (resume.json records the sessions to resume).
  fs.writeFileSync(path.join(i.dataDir, 'restart.request'), '');
}

/** up: it answers on the commit. slow: at the last limit it was still loading, so its commit is not to blame. */
interface Started {
  up: boolean;
  why: string;
  slow?: boolean;
}

/**
 * Waits for a started cell to answer on `sha`. healthMinutes is enough on a quiet computer; on a starved one a portal was
 * still loading its modules then, and was taken for a failed one (Light Tree on BEAST, 2026-12-24, w11104). So past it, the
 * wait goes on while the first portal of this start is still there and still using CPU or reading (START_STALL_MS), up to
 * startMinutes. A portal that ended, one that hangs, and one that answers on another commit get healthMinutes, as before.
 * quick: two looks in a row that show none of the start running end the wait at once, since that Start did nothing.
 */
async function waitStart(i: Resolved, sha: string, l: InstanceList, d: Deps, quick = false): Promise<Started> {
  const min = (ms: number) => `${Math.round(ms / 60_000)} min`;
  const soft = (l.healthMinutes ?? DEFAULTS.healthMinutes) * 60_000;
  const hard = Math.max(soft, (l.startMinutes ?? DEFAULTS.startMinutes) * 60_000);
  const began = d.now();
  let looked = -Infinity;
  let portal: string | undefined;
  let ended = 0;
  let work: number | undefined;
  let movedAt = began;
  let there = false;
  let none = 0;
  let said = false;
  for (;;) {
    // A starved portal has answered in 18-48 s (new.ts, 2026-11-26): the usual 10 s would call it silent.
    const on = await d.health(`http://127.0.0.1:${i.port}`, 60_000);
    if (sameCommit(on, sha)) {
      if (said) d.log(`${i.name}: it answered ${span(d.now() - began)} after its start`);
      return { up: true, why: '' };
    }
    if (d.look && d.now() - looked >= START_LOOK_MS) {
      const s = d.look(i);
      looked = d.now();
      if (s) {
        there = s.count > 0;
        none = there ? 0 : none + 1;
        if (quick && none >= 2) return { up: false, why: 'none of its start is running' };
        if (portal && s.portal !== portal) ended++;
        portal = s.portal;
        if (there && s.work !== work) movedAt = d.now();
        work = s.work;
      }
    }
    const t = d.now() - began;
    if (t >= soft) {
      if (on) return { up: false, why: `within ${min(soft)}: it answers on ${on}` };
      if (!there) return { up: false, why: `within ${min(soft)}${d.look && looked > -Infinity ? ': none of its start is running' : ''}` };
      if (ended) return { up: false, why: `within ${min(soft)}: its portal ended ${ended} time(s)` };
      if (d.now() - movedAt >= START_STALL_MS) return { up: false, why: `within ${min(t)}: its start is running but has done nothing for ${min(d.now() - movedAt)}` };
      if (t >= hard) return { up: false, slow: true, why: `within ${min(hard)}, though its start was still loading` };
      if (!said) d.log(`${i.name}: it does not answer after ${min(soft)}, but its start is still working; waiting on, at most ${min(hard)} in all`);
      said = true;
    }
    await d.sleep(5000);
  }
}

export function readState(file: string): State {
  try {
    const s = JSON.parse(stripBom(fs.readFileSync(file, 'utf8'))) as Partial<State>;
    return {
      failed: migrateFailed(s.failed),
      last: s.last ?? {},
      settings: s.settings ?? {},
      ...(s.leader ? { leader: s.leader } : {}),
      ...(s.ahead ? { ahead: s.ahead } : {}),
      ...(s.blocked ? { blocked: s.blocked } : {}),
      ...(s.scripts ? { scripts: s.scripts } : {}),
      ...(s.rolling && Object.keys(s.rolling).length ? { rolling: s.rolling } : {}),
      ...(s.alerts && Object.keys(s.alerts).length ? { alerts: s.alerts } : {}),
      ...(s.lastPass ? { lastPass: s.lastPass } : {}),
      ...(s.down && Object.keys(s.down).length ? { down: s.down } : {}),
      ...(s.deferred && Object.keys(s.deferred).length ? { deferred: s.deferred } : {}),
      ...(s.self ? { self: { fails: Number(s.self.fails) || 0, ...(s.self.said ? { said: s.self.said } : {}) } } : {}),
    };
  } catch {
    return { failed: {}, last: {}, settings: {} };
  }
}

/** Written whole and flushed to disk before the rename (w7265: the roll marker must survive a power loss). */
export function writeJson(file: string, v: unknown) {
  const tmp = `${file}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeFileSync(fd, JSON.stringify(v, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function stripBom(s: string) {
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s;
}

// ---------------------------------------------------------------- the real world

const isWin = process.platform === 'win32';

export function sh(cmd: string, args: string[], cwd?: string, env?: NodeJS.ProcessEnv, timeoutMs?: number) {
  const r = spawnSync(cmd, args, { cwd, env, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...(timeoutMs ? { timeout: timeoutMs, killSignal: 'SIGKILL' as const } : {}) });
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    const out = formatGitError((r.stdout ?? '') + (r.stderr ?? ''));
    throw new StepTimeout(`${cmd} ${args.slice(0, 4).join(' ')} timed out after ${timeoutMs ? span(timeoutMs) : 'limit'}${out ? `: ${out}` : ''}`);
  }
  return { code: r.status ?? 1, out: (r.stdout ?? '') + (r.stderr ?? '') + (r.error ? `\n${r.error.message}` : '') };
}

/** w9520: a git command that hangs (a fetch on a dead network) is ended after this long. */
const GIT_TIMEOUT_MS = 10 * 60_000;

const span = (ms: number) => (ms >= 90_000 ? `${Math.round(ms / 60_000)} min` : `${Math.round(ms / 1000)} s`);

/**
 * w9520: a fingerprint of folders that grow while npm works (node_modules, node_modules/.bin, dist): each one's entry
 * count and the newest mtime of it and its first-level entries. Cheap (a few hundred stats), and it moves whenever npm
 * adds a package or the build writes a file; '-' for a folder that is not there yet.
 */
export function dirMark(dirs: string[]): string {
  return dirs
    .map((dir) => {
      try {
        const names = fs.readdirSync(dir);
        let m = fs.statSync(dir).mtimeMs;
        for (const n of names) {
          try {
            m = Math.max(m, fs.lstatSync(path.join(dir, n)).mtimeMs);
          } catch {
            /* removed meanwhile */
          }
        }
        return `${names.length}:${m}`;
      } catch {
        return '-';
      }
    })
    .join('|');
}

/** Ends a process and everything it started: taskkill /T on Windows, the process group elsewhere (spawned detached). */
export function killTree(pid: number) {
  if (isWin) {
    sh('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
    return;
  }
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      /* gone */
    }
  };
  signal('SIGTERM');
  setTimeout(() => signal('SIGKILL'), 5000).unref();
}

export interface WatchOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  /** What runs, for the error and the log: "npm ci in F:/ffw/instances/lens/app". */
  what: string;
  /** The most it may take. */
  limitMs: number;
  /** The longest it may go with no output and no change in `watch` (dirMark). */
  stallMs: number;
  watch?: string[];
  /** How often progress is read (default a quarter of stallMs, between 50 ms and 30 s). */
  pollMs?: number;
  /** How long a tree that was ended may hold its pipes before the step is given up anyway (default 30 s). */
  graceMs?: number;
}

/**
 * Runs a command with a time limit and a no-progress check (w9520). Progress is any output or any change in the watched
 * folders. One that runs over either is ended with its whole process tree and rejected with a StepTimeout that says which
 * and for how long; one that exits non-zero is rejected with its last output lines.
 */
export function runWatched(cmd: string, args: string[], o: WatchOptions): Promise<{ out: string; ms: number }> {
  return new Promise((resolve, reject) => {
    const started = Date.now();
    const child = spawn(cmd, args, { cwd: o.cwd, env: o.env, windowsHide: true, detached: !isWin, stdio: ['ignore', 'pipe', 'pipe'] });
    let tail = '';
    let bytes = 0;
    let seen = 0;
    let mark = dirMark(o.watch ?? []);
    let moved = started;
    let why = '';
    let done = false;
    let grace: NodeJS.Timeout | undefined;
    const lastLines = () => tail.trim().split(/\r?\n/).slice(-3).join(' | ');
    const timedOut = (extra: string) => new StepTimeout(`${o.what} ${why}, after ${span(Date.now() - started)}; ended pid ${child.pid} and its children${extra}${tail ? `; last output: ${lastLines()}` : ''}`);
    const finish = (f: () => void) => {
      if (done) return;
      done = true;
      clearInterval(timer);
      clearTimeout(grace);
      f();
    };
    const onData = (b: Buffer) => {
      bytes += b.length;
      tail = (tail + b.toString('utf8')).slice(-4000);
    };
    child.stdout!.on('data', onData);
    child.stderr!.on('data', onData);
    const timer = setInterval(() => {
      const now = Date.now();
      const m = dirMark(o.watch ?? []);
      if (bytes !== seen || m !== mark) {
        seen = bytes;
        mark = m;
        moved = now;
      }
      if (now - started >= o.limitMs) why = `ran over its limit of ${span(o.limitMs)}`;
      else if (now - moved >= o.stallMs) why = `made no progress for ${span(now - moved)} (no output and no change in ${(o.watch ?? []).map((w) => path.basename(w)).join(', ') || 'anything watched'})`;
      if (!why) return;
      clearInterval(timer);
      if (child.pid) killTree(child.pid);
      // A tree that will not die still lets the updater roll back and go on: the error is not held for its pipes.
      grace = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        finish(() => reject(timedOut(' (they had not exited when the updater went on)')));
      }, o.graceMs ?? 30_000);
    }, o.pollMs ?? Math.min(30_000, Math.max(50, Math.floor(o.stallMs / 4))));
    child.on('error', (e) => finish(() => reject(new Error(`${o.what} could not start: ${e.message}`))));
    child.on('close', (code, signal) => {
      if (why) finish(() => reject(timedOut('')));
      else if (code !== 0) finish(() => reject(new Error(`${o.what} failed (${signal ? `by ${signal}` : `code ${code}`}): ${lastLines()}`)));
      else finish(() => resolve({ out: tail, ms: Date.now() - started }));
    });
  });
}

function ps(script: string) {
  return sh('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
}

/** The pid listening on the port (the portal), or undefined. */
function portPid(port: number): number | undefined {
  const r = isWin
    ? ps(`(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess`)
    : sh('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
  const pid = Number.parseInt(r.out.trim().split(/\s+/)[0] ?? '', 10);
  return pid > 0 ? pid : undefined;
}

/** The node processes whose command line names `needle` (the daemon's daemon.json). */
function pidsByCommandLine(needle: string): number[] {
  if (isWin) {
    const q = needle.replace(/'/g, "''");
    const r = ps(`Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -and $_.CommandLine.Replace('\\','/').ToLower().Contains('${q}'.Replace('\\','/').ToLower()) } | ForEach-Object { $_.ProcessId }`);
    return r.out.split(/\s+/).map((x) => Number.parseInt(x, 10)).filter((x) => x > 0);
  }
  return sh('pgrep', ['-f', needle]).out.split(/\s+/).map((x) => Number.parseInt(x, 10)).filter((x) => x > 0 && x !== process.pid);
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function kill(pid: number) {
  if (isWin) sh('taskkill.exe', ['/PID', String(pid), '/T', '/F']);
  else {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      /* gone */
    }
  }
}

// The instances' tasks restart a task that fails within a minute (register-tasks.ps1: RestartCount 999): a portal or
// daemon this script ends would come back in the middle of npm ci. So their tasks are disabled for the roll and enabled
// again to start. Portals are on Windows only so far (docs/instances.md); a Mac instance's LaunchAgent would need its own.
function task(name: string, verb: 'Disable' | 'Enable' | 'Start') {
  if (!isWin) throw new Error(`update-all runs instance portals on Windows only so far (${verb} ${name})`);
  const r = ps(`${verb}-ScheduledTask -TaskName '${name.replace(/'/g, "''")}' | Out-Null`);
  if (r.code !== 0) throw new Error(`${verb}-ScheduledTask ${name}: ${r.out.trim()}`);
}

/** The GitHub token of the first of these instances whose vault has one (w11642); else why the first has none. */
export function instanceToken(list: readonly Instance[], env: NodeJS.ProcessEnv, read: typeof readToken = readToken): StepToken {
  let first: StepToken | undefined;
  for (const i of list) {
    const t = read(i.config ?? path.join(i.dir, 'config.json'), env);
    if ('env' in t) return t;
    first ??= t;
  }
  return first ?? { missing: 'no portal is in the instance list' };
}

export function realDeps(l: InstanceList, logFile: string, stateFile?: string): Deps {
  const env = { ...process.env, ...(l.nodeDir ? { PATH: `${l.nodeDir}${path.delimiter}${process.env.PATH ?? ''}` } : {}) };
  const limitMs = (l.installMinutes ?? DEFAULTS.installMinutes) * 60_000;
  const stallMs = (l.stallMinutes ?? DEFAULTS.stallMinutes) * 60_000;
  const npm = (cwd: string, args: string[], what: string, watch: string[]) =>
    isWin
      ? runWatched('cmd.exe', ['/d', '/s', '/c', `npm ${args.join(' ')}`], { cwd, env, what, limitMs, stallMs, watch })
      : runWatched('npm', args, { cwd, env, what, limitMs, stallMs, watch });
  const log = (line: string) => {
    const s = `${new Date().toISOString()} ${line}`;
    console.log(s);
    fs.appendFileSync(logFile, s + '\n');
  };
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  // --prefer-offline: the staging install filled npm's cache, so an install after the stop (the fallback) takes it from there.
  // --loglevel=http: a line per download, which the no-progress check counts as progress.
  const ci = ['ci', '--no-audit', '--no-fund', '--prefer-offline', '--loglevel=http'];
  const build = async (app: string) => {
    const web = path.join(app, 'web');
    for (const [what, cwd, args, watch] of [
      ['npm ci', app, ci, [path.join(app, 'node_modules'), path.join(app, 'node_modules', '.bin')]],
      ['npm ci (web)', web, ci, [path.join(web, 'node_modules'), path.join(web, 'node_modules', '.bin')]],
      ['web build', web, ['run', 'build'], [path.join(web, 'dist'), path.join(web, 'dist', 'assets')]],
    ] as const) {
      const r = await npm(cwd, [...args], `${what} in ${app}`, [...watch]);
      log(`  ${what} in ${app}: ${span(r.ms)}`);
    }
  };
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0' };
  // w11642: a fetch uses the instance's own vault token, then, logged, the login this computer has. The updater's own checkout
  // is no portal's: the first vault in the list that has a token.
  const gitIn = (cwd: string, args: string[]) => {
    if (args[0] !== 'fetch') return sh('git', args, cwd, gitEnv, GIT_TIMEOUT_MS);
    const own = l.instances.find((i) => (i.app ?? path.join(i.dir, 'app')) === cwd);
    return githubStepSync(
      { step: `${own?.name ?? 'updater'}: git fetch`, log, env: gitEnv, token: () => instanceToken(own ? [own] : l.instances, gitEnv) },
      (e) => sh('git', args, cwd, e as NodeJS.ProcessEnv, GIT_TIMEOUT_MS),
      (r) => r.code === 0,
    );
  };
  const clear = async (i: Resolved) => {
    for (const x of [stagingDir(i), asideDir(i)]) await fs.promises.rm(x, { recursive: true, force: true, maxRetries: 10, retryDelay: 1000 });
    gitIn(i.app, ['worktree', 'prune']);
  };
  let healthWhy = '';
  // Folders only: resolve() reads each config.json, and another cell's broken one must not stop this pass.
  const cells = l.instances.map((i) => ({ name: i.name, dir: i.dir, app: i.app ?? path.join(i.dir, 'app') }));
  const tree = { list: listProcs, end: endProcs, sleep, now: () => Date.now(), log, pid: process.pid };
  const raised = new Set<string>();
  return {
    now: () => Date.now(),
    healthWhy: () => healthWhy,
    async health(url, timeoutMs = 10_000) {
      healthWhy = '';
      try {
        const r = await fetch(`${url.replace(/\/+$/, '')}/api/health`, { signal: AbortSignal.timeout(timeoutMs) });
        const j = (await r.json()) as { sha?: string };
        if (typeof j.sha === 'string' && SHA.test(j.sha)) return j.sha;
        healthWhy = `HTTP ${r.status} with no commit in it`;
        return undefined;
      } catch (e) {
        const x = e as Error & { cause?: { code?: string; message?: string } };
        healthWhy = x.name === 'TimeoutError' ? `no answer within ${timeoutMs / 1000} s` : `${x.message}${x.cause ? ` (${x.cause.code ?? x.cause.message})` : ''}`;
        return undefined;
      }
    },
    git: gitIn,
    build,
    async prepare(i, target) {
      const staging = stagingDir(i);
      await clear(i); // what an updater that died left behind
      try {
        const r = gitIn(i.app, worktreeAddArgs(staging, target));
        if (r.code !== 0) throw new Error(`git worktree add ${staging} failed: ${formatGitError(r.out)}`);
        await build(staging);
      } catch (e) {
        await clear(i).catch((e2: Error) => log(`${i.name}: removing ${staging}: ${e2.message}`));
        throw e;
      }
    },
    rename: (from, to) => fs.renameSync(from, to),
    clear,
    bootAt: () => Date.now() - os.uptime() * 1000,
    async stop(i) {
      const tasks = [i.portalTask, ...(i.daemonInApp && i.daemonTask ? [i.daemonTask] : [])];
      for (const t of tasks) task(t, 'Disable');
      // The portal exits by itself (code 0) after the plain restart.request; wait for it, then end what is left.
      const portal = portPid(i.port);
      for (let t = 0; t < 90 && portal && alive(portal); t++) await sleep(1000);
      // Its whole start, and only its own (w11104): a portal that still loads listens on no port, and the task's shell
      // keeps the task running, so that a later Start would do nothing.
      await endStart(i, cells, tree);
      const left = i.daemonInApp ? pidsByCommandLine(i.daemonConfig) : [];
      for (const p of left) {
        log(`${i.name}: ending pid ${p}`);
        kill(p);
      }
      for (let t = 0; t < 30 && left.some(alive); t++) await sleep(1000);
      const still = portPid(i.port);
      if (still) throw new Error(`pid ${still} still listens on :${i.port}`);
    },
    raiseTask(i) {
      if (!isWin) return undefined;
      const r = ps(raiseTaskPs(i.portalTask));
      if (r.code !== 0) throw new Error(r.out.trim().split(/\r?\n/)[0] || `exit ${r.code}`);
      return r.out.trim() || undefined;
    },
    start(i) {
      const tasks = [i.portalTask, ...(i.daemonInApp && i.daemonTask ? [i.daemonTask] : [])];
      // Start even when Enable is refused: a task the roll could not disable is still enabled, and only Start brings the
      // stopped portal back (w4218). A task that really is disabled fails its Start, which then names both.
      for (const t of tasks) {
        let enable = '';
        try {
          task(t, 'Enable');
        } catch (e) {
          enable = (e as Error).message;
        }
        try {
          task(t, 'Start');
        } catch (e) {
          throw new Error(enable ? `${enable}; ${(e as Error).message}` : (e as Error).message);
        }
      }
    },
    look(i) {
      try {
        const { own } = startOf(listProcs(), i, cells);
        // At its task's priority 7 a start is starved on a busy computer; this changes no task and no start script.
        const fresh = own.filter((p) => !raised.has(`${p.pid}:${p.born}`));
        for (const p of fresh) raised.add(`${p.pid}:${p.born}`);
        const line = raiseStart(fresh);
        if (line) log(`${i.name}: raised its start: ${line}`);
        return lookOf(own);
      } catch (e) {
        log(`${i.name}: its start's processes could not be read or raised: ${(e as Error).message}`);
        return undefined;
      }
    },
    control(i) {
      if (!isWin) return `update-all runs instance portals on Windows only so far`;
      for (const t of [i.portalTask, ...(i.daemonInApp && i.daemonTask ? [i.daemonTask] : [])]) {
        // Disable and enable again at once: it stops nothing that runs, and it is the very call the roll needs.
        const n = t.replace(/'/g, "''");
        const r = ps(`$k = Get-ScheduledTask -TaskName '${n}' -ErrorAction Stop; if ($k.State -eq 'Disabled') { 'disabled'; exit 0 }; Disable-ScheduledTask -TaskName '${n}' -ErrorAction Stop | Out-Null; Enable-ScheduledTask -TaskName '${n}' -ErrorAction Stop | Out-Null`);
        if (r.code !== 0) {
          return `this user cannot disable its task ${t} (${r.out.trim().split(/\r?\n/)[0].trim()}); a task registered from an elevated shell is owned by Administrators: unregister it as administrator and register it again from a normal shell`;
        }
        if (r.out.trim() === 'disabled') return `its task ${t} is disabled; enable it to let it be rolled`;
      }
      return undefined;
    },
    enable(i) {
      const bad: string[] = [];
      for (const t of rollTasks(i)) {
        try {
          task(t, 'Enable');
        } catch (e) {
          bad.push((e as Error).message.split(/\r?\n/)[0]);
        }
      }
      if (bad.length) throw new Error(bad.join('; '));
    },
    disabled(i) {
      if (!isWin) return [];
      return rollTasks(i).filter((t) => ps(`(Get-ScheduledTask -TaskName '${t.replace(/'/g, "''")}' -ErrorAction Stop).State`).out.trim() === 'Disabled');
    },
    save(state) {
      if (stateFile) writeJson(stateFile, state);
    },
    sleep,
    log,
  };
}

/**
 * Every way this process ends leaves a line in the log (w7265): an exception or a rejection nobody caught, a signal it can
 * catch (Ctrl+C, Ctrl+Break and a closed console on Windows; SIGTERM, SIGHUP, SIGINT elsewhere), and any exit with a code
 * other than 0 or in the middle of a roll. A kill it cannot catch (TerminateProcess, SIGKILL, a power loss) leaves the
 * roll marker instead, which the next pass heals. Returns `done`, to call when the pass ended normally.
 */
export function logExits(log: (line: string) => void, proc: NodeJS.Process = process): () => void {
  let ended = false;
  const mid = () => (rollingNow ? ` in the middle of rolling ${rollingNow} (its roll marker stays in update-all.json; the next pass heals it)` : '');
  const safe = (line: string) => {
    try {
      log(line);
    } catch {
      /* the log itself failed: nothing left to tell */
    }
  };
  proc.on('uncaughtException', (e) => {
    safe(`updater: ended by an exception nobody caught${mid()}: ${(e as Error)?.stack ?? String(e)}`);
    ended = true;
    proc.exit(1);
  });
  proc.on('unhandledRejection', (e) => {
    safe(`updater: ended by a promise rejection nobody caught${mid()}: ${(e as Error)?.stack ?? String(e)}`);
    ended = true;
    proc.exit(1);
  });
  const signals: NodeJS.Signals[] = proc.platform === 'win32' ? ['SIGINT', 'SIGBREAK', 'SIGHUP'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const sig of signals) {
    proc.on(sig, () => {
      safe(`updater: ended by ${sig}${mid()}`);
      ended = true;
      proc.exit(128 + (({ SIGHUP: 1, SIGINT: 2, SIGTERM: 15, SIGBREAK: 21 }) as Record<string, number>)[sig]);
    });
  }
  proc.on('exit', (code) => {
    if (!ended && (code !== 0 || rollingNow)) safe(`updater: exited with code ${code}${mid()}`);
  });
  return () => {
    ended = true;
  };
}

/** The updater's own checkout follows the target first, then runs again from it (--no-self). */
// Never throws and never fails without a reason (w10872): updaterFirst logs it.
// The updater follows the lead forward only: a lead still on a commit older than the updater's own (one from before
// the updater existed, or a roll-back) leaves the updater where it is, since moving back could take away the script the
// next 5-minute pass runs and stop all updates on this computer for good.
export type SelfUpdate = 'moved' | 'current' | { why: string; /** It may work in the next pass. */ transient: boolean };

export function followSelf(selfDir: string, short: string, d: Deps, branch: string): SelfUpdate {
  const failed = (what: string, r: { code: number; out: string }): SelfUpdate => ({
    why: `${what} failed (exit ${r.code})${r.out.trim() ? `: ${formatGitError(r.out, 600)}` : ''}`,
    transient: true,
  });
  /** Is x in y's history? Any exit but 0 and 1 is git failing, not an answer. */
  const contains = (y: string, x: string): boolean | SelfUpdate => {
    const r = d.git(selfDir, ['merge-base', '--is-ancestor', x, y]);
    return r.code === 0 ? true : r.code === 1 ? false : failed('git merge-base', r);
  };
  try {
    const at = d.git(selfDir, ['rev-parse', 'HEAD']);
    const head = at.out.trim();
    if (at.code !== 0) return failed('git rev-parse HEAD', at);
    if (sameCommit(head, short)) return 'current';
    const fetched = d.git(selfDir, ['fetch', '--quiet', 'origin']);
    if (fetched.code !== 0) return failed('git fetch', fetched);
    const full = d.git(selfDir, ['rev-parse', '--verify', '--quiet', `${short}^{commit}`]).out.trim();
    if (!/^[0-9a-f]{40}$/.test(full)) return { why: `the lead's commit ${short} is not in its origin`, transient: false };
    const onBranch = contains(`origin/${branch}`, full);
    if (typeof onBranch !== 'boolean') return onBranch;
    if (!onBranch) return { why: `the lead's commit ${short} is not on origin/${branch}`, transient: false };
    const forward = contains(full, head);
    if (typeof forward !== 'boolean') return forward;
    if (!forward) return { why: `the lead's commit ${short} is older than the updater's own ${head.slice(0, 9)}, or on another line; the updater only moves forward`, transient: false };
    if (d.git(selfDir, ['cat-file', '-e', `${full}:scripts/instance/update-all.ts`]).code !== 0) return { why: `the lead's commit ${short} has no scripts/instance/update-all.ts`, transient: false };
    const co = d.git(selfDir, checkoutArgs(full, { force: true }));
    if (co.code !== 0) return failed('git checkout', co);
    d.log(`updater: its own checkout moved ${head.slice(0, 9)} -> ${full.slice(0, 9)}; running again from it`);
    return 'moved';
  } catch (e) {
    return { why: (e as Error).message, transient: true };
  }
}

/** The key of the updater's own ALERT: with its space, no instance can have this name (INSTANCE_NAME). */
export const SELF_ALERT = 'the updater';
/** After this many passes in a row whose self-update failed, the instances are rolled all the same, with an ALERT. */
export const SELF_TRIES = 6;

/**
 * w10872: the updater's own checkout moves to the pass's target before any instance does. Never silent: a self-update
 * that did not happen is logged with its reason. One that may work next time (a git command failed or timed out) holds
 * the instances back in this pass, up to SELF_TRIES passes in a row; then an ALERT is raised and they are rolled on the
 * old updater until it works again. The count is not reset by a new target: with a deploy every half hour it would
 * never reach the limit. A lasting reason (a lead older than the updater) holds nothing and is said once.
 */
export function updaterFirst(selfDir: string, t: Target, l: InstanceList, state: State, d: Deps): { moved: boolean; hold?: string } {
  if (!t.short) return { moved: false };
  const r = followSelf(selfDir, t.short, d, l.branch ?? DEFAULTS.branch);
  if (r === 'moved' || r === 'current') {
    delete state.self;
    clearAlert(state, SELF_ALERT, r === 'moved' ? `its own checkout moved to ${t.short.slice(0, 9)}` : `it is on ${t.short.slice(0, 9)}`, d);
    return { moved: r === 'moved' };
  }
  const line = `updater: its own checkout was not moved to ${t.short.slice(0, 9)}: ${r.why}`;
  if (!r.transient) {
    if (state.self?.said !== r.why) d.log(`${line}; it goes on with the code it has`);
    state.self = { fails: 0, said: r.why };
    clearAlert(state, SELF_ALERT, 'its git works again', d);
    return { moved: false };
  }
  const fails = (state.self?.fails ?? 0) + 1;
  state.self = { fails };
  if (fails < SELF_TRIES) {
    d.log(`${line}; no instance is updated in this pass (try ${fails} of ${SELF_TRIES})`);
    return { moved: false, hold: r.why };
  }
  d.log(`${line}; pass ${fails} in a row, so the instances are updated by the code it has`);
  // Without the reason, which can differ in every pass: the ALERT is said once, the line above names each reason.
  alert(state, SELF_ALERT, `its own update failed in ${SELF_TRIES} passes in a row or more: instances are updated by its old code; update-all.log says why, a person must look`, d);
  return { moved: false };
}

async function main() {
  const args = process.argv.slice(2);
  const opt = (k: string) => (args.includes(k) ? args[args.indexOf(k) + 1] : undefined);
  const listFile = opt('--list');
  if (!listFile) {
    console.error('usage: node scripts/instance/update-all.ts --list <instances.json> [--only a,b] [--dry-run] [--no-self] [--stop-on-fail] [--immediate]');
    process.exit(2);
  }
  const dir = path.dirname(path.resolve(listFile));
  const logFile = path.join(dir, 'update-all.log');
  // w7265: from here on every exit leaves a line in the log, even one before the list is read.
  const passOver = logExits((line) => {
    const s = `${new Date().toISOString()} ${line}`;
    console.error(s);
    fs.appendFileSync(logFile, s + '\n');
  });
  const l = readList(listFile);
  // --only a,b: roll just these (a first roll by hand, instance by instance, each when its workers are between turns).
  const only = opt('--only')?.split(',').filter(Boolean);
  const listed = l.instances.map((i) => i.name);
  if (only) {
    const unknown = only.filter((n) => !l.instances.some((i) => i.name === n));
    if (unknown.length) throw new Error(`--only: not in the list: ${unknown.join(', ')}`);
    l.instances = l.instances.filter((i) => only.includes(i.name));
  }
  const stateFile = path.join(dir, 'update-all.json');
  const lock = path.join(dir, 'update-all.lock');
  const held = takeLock(lock, { now: Date.now(), bootAt: Date.now() - os.uptime() * 1000, alive }, (line) => fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}
`));
  if (held) {
    const line = `updater: not run: ${held}`;
    console.error(line);
    fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}
`);
    passOver();
    return;
  }
  const d = realDeps(l, logFile, stateFile);
  try {
    // Before any git or npm, which inherit it (w10847). The pass that runs again from the moved checkout comes through here
    // too: the one that started it may be an older updater that raised nothing.
    raiseOwnPriority(d.log);
    const state = readState(stateFile);
    const selfDir = l.self ?? path.resolve(import.meta.dirname, '..', '..');
    const immediate = args.includes('--immediate');
    const stopOnFail = args.includes('--stop-on-fail');
    // w10872: asked once per pass. The run from the moved checkout is the same pass and gets the answer with --lead.
    const given = opt('--lead');
    const target = given ? { lead: given, short: stableTarget(given, state, d.now(), 0) } : await leadTarget(l, state, d, immediate);
    let hold: string | undefined;
    if (!args.includes('--no-self') && !args.includes('--dry-run')) {
      const u = updaterFirst(selfDir, target, l, state, d);
      hold = u.hold;
      if (u.moved) {
        d.save(state); // the run from the new checkout reads it
        fs.rmSync(lock, { force: true });
        const r = spawnSync(process.execPath, [...process.execArgv, path.join(selfDir, 'scripts', 'instance', 'update-all.ts'), ...args, '--no-self', '--lead', target.short!], { stdio: 'inherit' });
        // The pass from the new checkout logs its own end; this says how it ended when it could not (w7265).
        if (r.error || r.signal || r.status !== 0) d.log(`updater: the pass from the new checkout ended ${r.error ? `with an error: ${r.error.message}` : r.signal ? `by ${r.signal}` : `with code ${r.status}`}`);
        process.exitCode = r.status ?? 1;
        passOver();
        return;
      }
    }
    d.updater = d.git(path.resolve(import.meta.dirname, '..', '..'), ['rev-parse', 'HEAD']).out.trim();
    const r = await tick(l, state, d, { dryRun: args.includes('--dry-run'), listed: only ? listed : undefined, stopOnFail, immediate, target, hold });
    const result = `rolled ${r.rolled.join(', ') || 'none'}${r.failed ? `; failed ${r.failed}` : ''}${r.skipped.length ? `; skipped ${r.skipped.join(', ')}` : ''}${hold ? `; no instance updated, the updater could not update itself: ${hold}` : ''}${Object.keys(state.alerts ?? {}).length ? `; ALERT on ${Object.keys(state.alerts!).join(', ')}` : ''}`;
    state.lastPass = { at: new Date().toISOString(), result };
    writeJson(stateFile, state);
    if (r.rolled.length || r.failed) d.log(`pass done: ${result}`);
    passOver();
  } finally {
    if (fs.existsSync(lock) && fs.readFileSync(lock, 'utf8') === String(process.pid)) fs.rmSync(lock, { force: true });
  }
}

/** A lock older than this is stale whoever holds it: the task's own limit is 6 h (register-updater.ps1). */
export const LOCK_MAX_MS = 7 * 3600_000;

/**
 * Why another pass holds update-all.lock, or undefined when this one may take it (w7265). A lock written before the last
 * boot or older than LOCK_MAX_MS is stale even when its pid is alive: Windows reuses pids, and after a power loss the pid
 * in a lock nobody removed can name any process.
 */
export function lockHeld(lock: string, o: { now: number; bootAt: number; alive: (pid: number) => boolean }): string | undefined {
  let st: fs.Stats;
  let holder: number;
  try {
    st = fs.statSync(lock);
    holder = Number.parseInt(fs.readFileSync(lock, 'utf8'), 10);
  } catch {
    return undefined;
  }
  if (!(holder > 0) || holder === process.pid || !o.alive(holder)) return undefined;
  if (st.mtimeMs < o.bootAt) return undefined;
  if (o.now - st.mtimeMs > LOCK_MAX_MS) return undefined;
  return `another pass (pid ${holder}, its lock written ${new Date(st.mtimeMs).toISOString()}) is running`;
}

/**
 * Takes update-all.lock with an exclusive create; a stale one (lockHeld) is removed, said in the log, and created again
 * exclusively. Two passes that both find it stale cannot both create it, but one can delete a lock the other has just
 * taken (between its stale check and its delete), and then both run: a narrow race left as is, since one scheduled task
 * starts the passes. Returns why it is held, or undefined: taken.
 */
export function takeLock(lock: string, o: { now: number; bootAt: number; alive: (pid: number) => boolean }, log: (line: string) => void): string | undefined {
  for (let k = 0; k < 2; k++) {
    try {
      fs.writeFileSync(lock, String(process.pid), { flag: 'wx' });
      return undefined;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    const held = lockHeld(lock, o);
    if (held) return held;
    if (k > 0) break;
    let was = '';
    try {
      was = fs.readFileSync(lock, 'utf8').trim();
    } catch {}
    log(`updater: took over a stale lock (${was || 'empty'}: its process is gone, or it predates the last boot or is over ${LOCK_MAX_MS / 3600_000} h old)`);
    fs.rmSync(lock, { force: true });
  }
  return 'another pass took the lock at the same moment';
}

if (import.meta.main) await main();
