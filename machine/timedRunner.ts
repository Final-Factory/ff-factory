// The timing machine's side of timed_run (w1946, shared/timedRun.ts). A play-only computer (no editor, no sandbox, no
// worker) gets a run from the portal as data: the pieces of each player, the save and the settings. Its daemon fetches the
// pieces it lacks over its own link, lays each player out in the install's player slot (slot1-0, slot1-1: the folders its
// firewall step already allows, w576), holds the machine's exclusive bench ticket for the whole run, and plays each leg of
// the game repo's interleaved A/B (scripts/bench/probe_ab_win.sh) with the fixed arguments of legArgs. What comes back is
// the logs in probe_ab_win.sh's layout, so its tables read them as they are. Nothing else is run: no command, no script,
// only the build's own finalfactory.exe, one leg at a time, each within its time bound.
//
// The ticket: a play-only machine has no game checkout and no python, so the daemon writes its ticket in the queue's own
// format (<root>/daemon/bench.queue/tNNNNNNNN, bench.lock/owner; machine/benchQueue.ts reads it), the holder being the daemon
// itself. Only it takes tickets there; it still waits while a live ticket of anyone else's is in the queue, or a person plays.
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGzip } from 'node:zlib';
import { Readable } from 'node:stream';
import { playerMaxFpsOf, playerRefusedArgsIn } from '../shared/machineConfig.ts';
import { priorityRank, type AttachmentRef } from '../shared/types.ts';
import { noSteamLine, withNoSteam } from '../shared/noSteam.ts';
import { fpsCapLine, legArgs, legFpsCap, legOrder, legTimeoutS, perfSummaryOf, refusedArgIn, refusedArgText, summaryTable, timedArgsProblem, timedSettingsOf, variantNameProblem, TIMED_SLOTS, TURN_PLAN_MS, type LegSummary, type Piece, type TimedRunOrder, type TimedRunReport, type TimedVariant } from '../shared/timedRun.ts';
import { fetchAttachment } from './attachments.ts';
import { benchLockDir, pidAlive } from './benchLock.ts';
import { bootedAtMs, bootFor, lockDeadSinceBoot, oursFor, rawBootMs } from './pids.ts';
import { overlapLines, readOverlap } from './benchOverlap.ts';
import { benchQueueDir, queueTickets, type TicketState } from './benchQueue.ts';
import { sendChunks } from './review.ts';
import { PLAYER_EXE } from './timedRunPack.ts';
import { systemTempEnv } from './daemonTemp.ts';
import { exeReadsGameDataDir, playerHomeEnv, playerTempEnv, preparePlayerHome, preparePlayerTemp, savesDirsFor } from './gameData.ts';
import { run as runAsync } from '../server/proc.ts';
import { fencedPlayer, playerFenceFor, playerWritable, type PlayerFence } from './playerFence.ts';
import { withSteamOff } from './steamOff.ts';


/**
 * Removes a turn's player-slot leases as the daemon's write to those slots (w6314). The mark ends in a finally (review
 * w6322 finding A): an rm that throws must not leave the slots the daemon's, which would hide workers' writes there.
 */
export function releaseLeases(leases: string[], slots: string[], daemonWrites?: (folders: string[]) => () => void, rm: (f: string) => void = (f) => fs.rmSync(f, { force: true })): void {
  const end = daemonWrites?.(slots);
  try {
    for (const f of leases) rm(f);
  } finally {
    end?.();
  }
}

/**
 * Where a daemon keeps its timed runs' pieces, laid-out builds and results (w11576). Two daemons can share one worker root, and
 * each lays its builds out as b0 and b1 and keeps only its own newest runs: in one folder either would write over the build the
 * other is playing, and trim its results. So a project's daemon has a folder of its own; the computer's main one keeps
 * `<root>/timing`, whose clean-up (server/installLeftovers.ts, smallLeavings.ts) never looks into the projects' folders.
 */
export function timingDirOf(cfg: { root: string; sharedRoot?: boolean; project?: string }): string {
  const own = path.join(cfg.root, 'timing');
  return cfg.sharedRoot ? path.join(own, 'projects', (cfg.project ?? 'shared').replace(/[^\w-]/g, '_')) : own;
}

export interface TimedRunnerDeps {
  root: string;
  /** This daemon's own timing folder (timingDirOf); default `<root>/timing`, the computer's main daemon's. */
  timingDir?: string;
  portalUrl: string;
  token: string;
  send: (m: TimedRunReport) => void;
  /**
   * w9066: a run's end and its logs' outcome, which must reach the portal: queued while the link is down and sent after the
   * next hello (machine/daemon.ts out), where `send` drops them. Default: send.
   */
  sendKept?: (m: TimedRunReport) => void;
  /** w9066: how long one try waits for the portal to open the logs' upload (default 10 minutes; tests shorten it). */
  resultsWaitMs?: number;
  log: (line: string) => void;
  /** w11175: busy() changed: the other daemon on this root is told at once (machine/sharedRoot.ts timedRun). */
  busyChanged?: () => void;
  /** Why no leg may start now (a person plays here), or undefined. */
  personBusy: () => string | undefined;
  /**
   * Marks folders the run writes in players/ (a slot's layout, a borrowed pair's links and leases) as the daemon's own for
   * the shared-lock warn watch; the answer ends the mark (w6314, review w6316 finding 2).
   */
  daemonWrites?: (folders: string[]) => () => void;
  /** A person's last key or click here (epoch ms), when the tray reports it. */
  lastInputAt?: () => number | undefined;
  /**
   * w7026: this machine's playerMaxFps (the pool settings'): a cap on the frame rate of every player a leg starts, read at
   * each leg's start. Unset, or a value outside the bounds: no cap.
   */
  playerMaxFps?: () => number | undefined;
  /**
   * w7026: this machine's playerRefusedArgs (the pool settings'): launch flags no leg's player is started with. A leg whose
   * arguments hold one (case-insensitive, as a whole token) is not started and fails its run, as an older portal may still
   * send such an order. `machineId` names the computer in that message.
   */
  playerRefusedArgs?: () => readonly string[] | undefined;
  machineId?: string;
  /** The game's saves folder, for every build (default: each build's own, savesDirsFor). */
  savesDir?: string;
  /** Tests: fetch a piece into `dest`. */
  fetchPiece?: (ref: AttachmentRef, dest: string) => Promise<void>;
  /** Tests: start a leg's player. */
  spawnPlayer?: (exe: string, args: string[], cwd: string) => ChildProcess;
  /**
   * w5564: the fence a leg's player starts in (machine/playerFence.ts; default: this machine's, probed once). Tests that
   * give spawnPlayer and no playerFence start their fake player as it is.
   */
  playerFence?: () => PlayerFence;
  /** Tests: the waits between looks (ms). */
  pollMs?: number;
  /** Most bytes of pieces kept between runs (default 8 GB). */
  cacheMaxBytes?: number;
  /** A play-only computer's turn plan (default TURN_PLAN_MS, w3711; a worker computer's is worker.turnPlanMs). */
  turnPlanMs?: number;
  /**
   * w1996: this is a worker computer (it has sandboxes and the game repo's bench queue), not a play-only one. Its exclusive
   * ticket is taken through the bench queue (bench_queue.py hold --reason timing, with the asking worker's session, so the
   * queue's order, turn limits and BenchTurn's quiet machine apply), and its legs borrow a sandbox's player-slot pair that no
   * live lease holds, only during its turn. Undefined on a play-only computer (the ticket written by hand, its own slots).
   */
  worker?: TimedWorkerDeps;
}

/** A queue ticket as the runner uses one (machine/benchQueue.ts BenchTicket). */
export interface RunTicket {
  wait(ms?: number, onLine?: (line: string) => void): Promise<TicketState>;
  state(): TicketState;
  release(): void;
  /** The earlier place the helper was asked to keep (w4624), when it was. */
  readonly keptPlace?: number;
}

/**
 * w4624: where a waiting timed run's ticket stands, kept beside the run (<root>/timing/runs/<run>/queue-place.json) so a
 * restarted daemon takes the ticket again at the same place. ben, 2026-11-17: tr_97b11ed6a4 "went back to the end of
 * the queue at every daemon restart" (t00007465, t00007637, t00007672) and played no leg in 4+ hours. Written once the
 * helper names its ticket, removed once a ticket is granted (a turn the queue ended by its limit is a re-request at the
 * back, w1832) and when the run ends; a daemon that dies leaves it for the next one.
 */
export const QUEUE_PLACE_FILE = 'queue-place.json';
/** A kept place older than this is not reused (a run the portal sent again a day later starts afresh). */
export const QUEUE_PLACE_MAX_AGE_MS = 24 * 3600_000;

export interface QueuePlace {
  place: number;
  ticket: string;
  at: string;
}

/** The place kept in `runDir`, when there is a fresh, well-formed one. */
export function readQueuePlace(runDir: string, now = Date.now()): QueuePlace | undefined {
  try {
    const q = JSON.parse(fs.readFileSync(path.join(runDir, QUEUE_PLACE_FILE), 'utf8')) as Partial<QueuePlace>;
    const at = Date.parse(String(q.at ?? ''));
    if (typeof q.place !== 'number' || !(q.place > 0) || !/^t\d{8}$/.test(String(q.ticket)) || !(now - at < QUEUE_PLACE_MAX_AGE_MS)) return undefined;
    return { place: q.place, ticket: q.ticket!, at: q.at! };
  } catch {
    return undefined;
  }
}

export function writeQueuePlace(runDir: string, q: QueuePlace): void {
  const f = path.join(runDir, QUEUE_PLACE_FILE);
  fs.writeFileSync(`${f}.tmp`, JSON.stringify(q));
  fs.renameSync(`${f}.tmp`, f);
}

export function clearQueuePlace(runDir: string): void {
  fs.rmSync(path.join(runDir, QUEUE_PLACE_FILE), { force: true });
}

/** The place number of a waiting ticket named in a helper's line: the ticket kept (`kept`), else its own number. */
export function placeOf(line: string, kept?: number): { place: number; ticket: string } | undefined {
  const m = /\b(t\d{8})\b/.exec(line);
  return m ? { place: kept ?? Number(m[1].slice(1)), ticket: m[1] } : undefined;
}

export interface TimedWorkerDeps {
  /** The sandbox ids whose player-slot pairs (slotK-0, slotK-1) are this computer's (the pool's sandboxes). */
  sandboxIds: () => string[];
  /** Take the exclusive timing ticket for the run, owned by `ownerPid`; undefined with why when the queue cannot be used. */
  /** `place` (w4624): the place the run's ticket stood at before this daemon restarted (bench_queue.py hold --place). */
  ticket: (o: { what: string; session: string; maxMin: number; ownerPid: number; run: string; place?: number }) => { ticket?: RunTicket; why?: string };
  /** The process the ticket and the slot leases follow; ended after the run (default: a small node child of this daemon). */
  owner?: () => { pid: number; end: () => void };
  /** The slot pool's root (default <root>/players: the folders the firewall step allows). */
  slotsRoot?: string;
  /** The longest a turn is planned for before the ticket is given back and taken again (default TURN_PLAN_MS). */
  turnPlanMs?: number;
}

/** The turn a run's legs are planned into (shared/timedRun.ts, w1996, w3398). */
export { TURN_PLAN_MS };

/** The node child that owns a run's ticket and leases: it ends when this daemon does (w1996, so BenchTurn spares only it). */
/**
 * The environment of a process that serves timed run `run` (its bench_queue.py helper, its legs' players). FF_SESSION_ID
 * stays the asking worker's (w1996: the queue's order and turn limits and BenchTurn's quiet machine go by it), and
 * FF_TIMED_RUN marks it the run's (w4588): the leftover sweep keeps it while the run is live, though that worker stopped or
 * its request moved to another (machine/leftovers.ts; lothdesktop, 2026-11-17: tr_6b6935944b's helper was ended as worker
 * 974429a3's leftover while it waited for ticket t00007358). w11878: and off Steam (shared/noSteam.ts).
 */
export const timedRunEnv = (base: NodeJS.ProcessEnv, session: string, run: string): NodeJS.ProcessEnv => withNoSteam({ ...base, FF_SESSION_ID: session, FF_TIMED_RUN: run });

/**
 * A timed leg's player environment: the run's, the system temp folder it had before the daemon moved its own (w6000: a Low
 * player on Windows and the write fence on Linux and macOS close the daemon-only <root>/tmp-daemon), its player home
 * (w5344) and, on Windows, TEMP and TMP inside FF_PLAYER_HOME (w7894: the Low player cannot write the user's own temp).
 */
export const timedPlayerEnv = (base: NodeJS.ProcessEnv, session: string, run: string, home: Record<string, string>, platform: NodeJS.Platform = process.platform): NodeJS.ProcessEnv => ({
  ...timedRunEnv(base, session, run),
  ...systemTempEnv(base),
  ...home,
  ...playerTempEnv(base, platform),
});

export function spawnOwner(): { pid: number; end: () => void } {
  const parent = process.pid;
  const c = spawn(process.execPath, ['-e', `setInterval(()=>{try{process.kill(${parent},0)}catch{process.exit(0)}},2000)`], { stdio: 'ignore', windowsHide: true });
  return { pid: c.pid ?? process.pid, end: () => c.kill() };
}

const HOST = () => os.hostname().toLowerCase();

/**
 * A lease file that holds a slot now (player_slots.py live_leases/_live: a live pid on this host, or a fresh remote one).
 * w7132: a lease of this host written before its last boot is dead (pids.ts lockDeadSinceBoot): its holder ended with the
 * boot, and the pid answering now (EPERM on lothlaptop after a power cut) is another process's.
 */
function liveLease(file: string, alive: (pid: number) => boolean, now: number, boot: number | undefined): boolean {
  try {
    const l = JSON.parse(fs.readFileSync(file, 'utf8')) as { pid?: number; host?: string; time?: number };
    if (now / 1000 - Number(l.time ?? 0) > 12 * 3600) return false;
    if (String(l.host ?? '').toLowerCase() !== HOST()) return true;
    if (!Number.isInteger(l.pid)) return false;
    if (lockDeadSinceBoot(Number(l.time) * 1000, l.pid!, boot, oursFor(alive))) return false;
    return alive(l.pid!);
  } catch {
    return false;
  }
}

/** Whether no live lease holds slot `dir` (game repo scripts/nightly/player_slots.py's layout: <slot>/leases/*.json). */
export function slotFree(dir: string, alive: (pid: number) => boolean = pidAlive, now = Date.now(), boot = bootFor(alive)): boolean {
  const leases = path.join(dir, 'leases');
  if (!fs.existsSync(leases)) return true;
  return !fs.readdirSync(leases).some((n) => n.endsWith('.json') && liveLease(path.join(leases, n), alive, now, boot));
}

/** A sandbox pair a run borrows: its slot folders, and the lease files to remove after the turn. */
export interface BorrowedPair {
  sandbox: string;
  slots: string[];
  leases: string[];
}

/**
 * Borrow the player-slot pair of a sandbox here that no live lease holds (w1996), for `n` builds: lease each slot to
 * `ownerPid` as player_slots.py does (so no launch takes it meanwhile) and mark it with a fingerprint no build has, so
 * the sandbox's next launch refills it. Undefined when every pair is in use.
 */
export function borrowPair(slotsRoot: string, sandboxIds: string[], n: number, o: { ownerPid: number; run: string; session: string }, alive: (pid: number) => boolean = pidAlive, now = Date.now(), boot = bootFor(alive)): BorrowedPair | undefined {
  for (const sb of sandboxIds) {
    if (!/^slot\d+$/.test(sb)) continue;
    const slots = [0, 1].slice(0, Math.max(1, n)).map((p) => path.join(slotsRoot, `${sb}-${p}`));
    if (!slots.every((d) => slotFree(d, alive, now, boot))) continue;
    const leases: string[] = [];
    for (const d of slots) {
      fs.mkdirSync(path.join(d, 'leases'), { recursive: true });
      const f = path.join(d, 'leases', `${HOST()}-${o.ownerPid}-${randomHex()}.json`);
      fs.writeFileSync(f, JSON.stringify({ pid: o.ownerPid, host: HOST(), sandbox: `timed run ${o.run}`, sha: '', build: `timed-run:${o.run}`, time: now / 1000, when: new Date(now).toISOString().slice(0, 19), session: o.session }));
      leases.push(f);
    }
    return { sandbox: sb, slots, leases };
  }
  return undefined;
}

const randomHex = () => createHash('sha256').update(`${process.pid}-${Date.now()}-${Math.random()}`).digest('hex').slice(0, 8);

/**
 * Put build folder `src` (laid out by layOut) into slot `slot`'s player folder by copies (clones where the file system has
 * them; never hard links, w8365), unless
 * it holds that build from an earlier turn. A player folder of another build goes first (renamed aside, then removed: a
 * rename fails while a player runs from it, and then this throws). The slot's marker names the run's build, so
 * player_slots.py, matching sha and fingerprint, never takes it for one of its own.
 *
 * w7132: an earlier turn's copy is kept only while it can still be the build: its fill finished (state ready) after this
 * computer's last boot, and each file is still the build folder's own (the same file, or a copy written after it). A fill
 * from before a boot may be torn (lothlaptop, 2026-11-29: a power cut 40 s after slot1-0's fill left its files the right
 * sizes and all zeros, its marker still ready), and a build folder that layOut laid out again since holds new files the old
 * links are not. `force` refills whatever the marker says (refillSlot, after a failed launch check).
 */
export function linkInto(src: string, slot: string, files: { path: string }[], key: string, run: string, o: { boot?: number; force?: boolean } = {}): 'kept' | 'linked' {
  const dst = path.join(slot, 'player');
  const marker = path.join(slot, 'slot.json');
  const fp = `timed-run:${key}`;
  let m: { fingerprint?: string; state?: string; filled?: number } | undefined;
  try {
    m = JSON.parse(fs.readFileSync(marker, 'utf8'));
  } catch {
    m = undefined;
  }
  const boot = o.boot ?? bootedAtMs() ?? rawBootMs(); // only ever a refill too many
  if (!o.force && m?.fingerprint === fp && m.state === 'ready' && Number(m.filled) * 1000 >= boot && files.every((f) => stillTheBuilds(path.join(src, f.path), path.join(dst, f.path)))) return 'kept';
  if (fs.existsSync(dst)) {
    const trash = path.join(slot, `trash-${Date.now()}-timed`);
    fs.renameSync(dst, trash);
    fs.rmSync(trash, { recursive: true, force: true });
  }
  const now = Date.now() / 1000;
  fs.writeFileSync(marker, JSON.stringify({ sha: '', fingerprint: fp, state: 'filling', source: `timed run ${run}`, filled: now, used: now }));
  for (const f of files) {
    const from = path.join(src, f.path);
    const to = path.join(dst, f.path);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // w8365: a copy, never a hard link. The slot is a worker's to write (players, under sharedLock off or warn) and the build
    // folder is not (timing): on macOS and Linux a worker would write the build through the slot's name for it, and on
    // Windows a Low worker may rename a Medium file's name out of its Low folder (measured: w8365LinkMove.test.ts) to where
    // a Medium process writes by name. A clone where the file system has one (APFS, Btrfs, XFS; ReFS through CopyFile on
    // Windows 11 24H2), else a full copy.
    fs.copyFileSync(from, to, fs.constants.COPYFILE_FICLONE);
  }
  fs.writeFileSync(marker, JSON.stringify({ sha: '', fingerprint: fp, state: 'ready', source: `timed run ${run}`, filled: now, used: now }));
  return 'linked';
}

/**
 * Whether slot file `dst` is still build file `src`: a copy of its size written after it last changed. A hard link to it (a
 * fill from before w8365) is not: the slot is filled again with copies, which removes that link from the worker's folder.
 */
function stillTheBuilds(src: string, dst: string): boolean {
  try {
    // bigint: a ReFS file id passes 2^53, where two near ids can round to one number (w8365)
    const s = fs.lstatSync(src, { bigint: true });
    const d = fs.lstatSync(dst, { bigint: true });
    if (!s.isFile() || !d.isFile() || (s.dev === d.dev && s.ino === d.ino)) return false;
    return s.size === d.size && d.mtimeMs >= s.mtimeMs;
  } catch {
    return false;
  }
}

/**
 * w7132: a player folder that fails the launch check (buildProblem) is laid out again once, by `refill`, and checked again:
 * the answer is the problem left after that (undefined: it launches). Without a refill, the first check's answer.
 */
export async function launchCheck(v: Pick<TimedVariant, 'files' | 'pieces'>, dir: string, refill?: () => Promise<void>, said?: (problem: string) => void): Promise<{ problem: string; bad?: string } | undefined> {
  const wrong = await buildProblem(v, dir);
  if (!wrong || !refill) return wrong;
  said?.(wrong.problem);
  await refill();
  return buildProblem(v, dir);
}

/**
 * w7132: lay build `v` out again from the cache: its build folder (layOut: kept when its content is the build's, else written
 * anew), then, for a borrowed slot, the slot's player folder from it whatever its marker says. Only the build folder and
 * `<slot>/player` are removed.
 */
export async function refillSlot(v: Pick<TimedVariant, 'files' | 'pieces'>, buildDir: string, cache: string, slot?: { dir: string; run: string; writes?: (dirs: string[]) => (() => void) | undefined }): Promise<void> {
  await layOut(v, buildDir, cache);
  if (!slot) return;
  const end = slot.writes?.([slot.dir]);
  try {
    linkInto(buildDir, slot.dir, v.files, fs.readFileSync(path.join(buildDir, BUILD_MARK), 'utf8').trim(), slot.run, { force: true });
  } finally {
    end?.();
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** End a leg's player and what it started (taskkill /T on Windows; w5973: a child the daemon's loop does not wait on). */
async function killTree(child: ChildProcess | undefined): Promise<void> {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (child.pid && process.platform === 'win32') await runAsync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { timeoutMs: 30_000 });
  else child.kill('SIGKILL');
}

/**
 * How a leg's player ended: its exit code, `error: ...`, or 'timeout' once it ran past boundMs and its tree was ended.
 * w5973: the tree's stop now answers later (taskkill as a child the loop does not wait on), so the player's own exit,
 * caused by that stop, may come first: a leg past its bound is 'timeout' whatever comes first, as it was when the stop
 * held the loop. The answer waits for the stop, as before. Exported for tests (stop: what ends the tree).
 */
export function legExit(child: ChildProcess, boundMs: number, stop: (c: ChildProcess) => Promise<void> = killTree): Promise<number | string> {
  return new Promise<number | string>((resolve) => {
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      void stop(child).catch(() => undefined).then(() => resolve('timeout'));
    }, boundMs);
    child.on('error', (e) => {
      clearTimeout(timer);
      if (!timedOut) resolve(`error: ${e.message}`);
    });
    child.on('exit', (c) => {
      clearTimeout(timer);
      if (!timedOut) resolve(c ?? -1);
    });
  });
}

/** The machine's mean CPU load over `ms`, all cores, percent. */
export async function cpuLoad(ms: number): Promise<number> {
  const snap = () => os.cpus().reduce((a, c) => ({ idle: a.idle + c.times.idle, all: a.all + c.times.idle + c.times.user + c.times.sys + c.times.irq + c.times.nice }), { idle: 0, all: 0 });
  const a = snap();
  await sleep(ms);
  const b = snap();
  const all = b.all - a.all;
  return all > 0 ? 100 * (1 - (b.idle - a.idle) / all) : 0;
}

// ------------------------------------------------------------------ the ticket

/** A live ticket of someone else's in the queue (a bench_queue.py holder), or undefined. */
export function foreignTicket(root: string, alive: (pid: number) => boolean = pidAlive, boot = bootFor(alive), before?: string): string | undefined {
  const t = queueTickets(benchLockDir(root), alive, boot).find((x) => x.pid !== process.pid && (!before || x.ticket < before));
  return t ? `${t.ticket} ${t.mode} "${t.what}"` : undefined;
}

/** Take the exclusive ticket in the queue's format, held by this daemon process; its name, or undefined when someone else came first (w11584). */
export function takeTicket(root: string, info: { what: string; session: string; requests: string[]; maxMin: number }, now = Date.now()): string | undefined {
  const lock = benchLockDir(root);
  const qdir = benchQueueDir(lock);
  fs.mkdirSync(qdir, { recursive: true });
  let last = fs.readdirSync(qdir).filter((n) => /^t\d{8}$/.test(n)).map((n) => Number(n.slice(1))).reduce((a, b) => Math.max(a, b), 0);
  let name = '';
  // w11584: a number is one holder's: another daemon on this root, or bench_queue.py, may take the same one at once
  for (; !name; last++) {
    const next = `t${String(last + 1).padStart(8, '0')}`;
    try {
      fs.mkdirSync(path.join(qdir, next));
      name = next;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
  }
  const dir = path.join(qdir, name);
  const at = new Date(now).toISOString();
  fs.writeFileSync(path.join(dir, 'info.json'), JSON.stringify({ pid: process.pid, owner_pid: process.pid, mode: 'exclusive', what: info.what, session: info.session, requests: info.requests, host: os.hostname(), created: at, max_min: info.maxMin, reason: 'timing', timed_run: true }));
  if (foreignTicket(root, undefined, undefined, name)) {
    fs.rmSync(dir, { recursive: true, force: true });
    return undefined;
  }
  fs.writeFileSync(path.join(dir, 'granted'), JSON.stringify({ at, ts: Math.floor(now / 1000) }));
  fs.mkdirSync(lock, { recursive: true });
  fs.writeFileSync(path.join(lock, 'owner'), `${info.what} [${name}]\n`);
  return name;
}

/** Let the ticket go (the lock's owner line only when it is still ours). */
export function releaseTicket(root: string, name: string) {
  const lock = benchLockDir(root);
  fs.rmSync(path.join(benchQueueDir(lock), name), { recursive: true, force: true });
  try {
    if (fs.readFileSync(path.join(lock, 'owner'), 'utf8').includes(`[${name}]`)) fs.rmSync(lock, { recursive: true, force: true });
  } catch {
    // no owner line
  }
}

// ------------------------------------------------------------------ laying a player out

/** The key of a build: its files and pieces. A slot already holding it is used as it is. */
export const buildKey = (v: Pick<TimedVariant, 'files' | 'pieces'>) =>
  createHash('sha256')
    .update(JSON.stringify([v.files.map((f) => [f.path, f.size]), v.pieces.map((p) => p.sha256)]))
    .digest('hex');

/** A path from the order, checked to stay inside the player folder. */
function inside(dir: string, rel: string): string {
  const p = path.resolve(dir, rel);
  if (!p.startsWith(path.resolve(dir) + path.sep) || rel.includes('\0')) throw new Error(`a file outside the player folder: ${rel}`);
  return p;
}

/** The folder's own mark of the build laid out in it (layOut); never one of the build's files. */
const BUILD_MARK = '.timed-build';

/**
 * w5574 (from w5542's audit): how player folder `dir` differs from build `v`, or undefined when it holds exactly that build.
 * The folders are in the worker root (`<root>/timing/builds/b<i>`, a sandbox's player slots, `<root>/players`), which a
 * worker can write, and so is the piece cache, so sizes prove nothing: every file of the order must be there at its size,
 * every piece's bytes must hash to the SHA-256 the order names (the expected hashes come from the order the daemon holds,
 * never from the disk), and nothing else may be in the folder (a planted DLL beside the exe is loaded by it).
 * `bad` is the hash of the first piece that differs, for the caller to drop from the cache.
 */
/**
 * w5564: the status file the game's automation writes beside its own exe on every leg (and its temp copies,
 * LocalMultiplayerAutomationSessionConfig.cs `StatusFileName`, `WriteStatusFileResilient`). It is the player's output, not
 * the build, and nothing reads it in a timed run; dropped before each check, or every leg after the first is refused.
 */
const PLAYER_STATUS = /^\.ff-local-automation-status\.json(\.tmp[0-9a-f]{32})?$/;

export function dropPlayerStatus(dir: string) {
  let names: string[] = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) if (PLAYER_STATUS.test(n)) fs.rmSync(path.join(dir, n), { force: true });
}

export async function buildProblem(v: Pick<TimedVariant, 'files' | 'pieces'>, dir: string): Promise<{ problem: string; bad?: string } | undefined> {
  dropPlayerStatus(dir);
  const want = new Map(v.files.map((f) => [f.path.replace(/\\/g, '/'), f.size]));
  const seen = new Set<string>();
  const walk = (rel: string): string | undefined => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) {
        const p = walk(r);
        if (p) return p;
        continue;
      }
      if (!rel && e.name === BUILD_MARK) continue;
      if (!e.isFile()) return `${r} is not a plain file`;
      if (!want.has(r)) return `${r} is not one of the build's files`;
      seen.add(r);
    }
    return undefined;
  };
  let extra: string | undefined;
  try {
    extra = walk('');
  } catch (e) {
    return { problem: (e as Error).message };
  }
  if (extra) return { problem: extra };
  for (const [rel, size] of want) {
    if (!seen.has(rel)) return { problem: `${rel} is missing` };
    if (fs.statSync(inside(dir, rel)).size !== size) return { problem: `${rel} is not ${size} bytes` };
  }
  for (const piece of v.pieces) {
    const h = createHash('sha256');
    for (const part of piece.parts) {
      const fd = await fs.promises.open(inside(dir, part.path), 'r');
      try {
        const buf = Buffer.alloc(Math.min(4 * 1024 * 1024, Math.max(1, part.length)));
        for (let done = 0; done < part.length; ) {
          const { bytesRead } = await fd.read(buf, 0, Math.min(buf.length, part.length - done), part.offset + done);
          if (!bytesRead) return { problem: `${part.path} ends early`, bad: piece.sha256 };
          h.update(buf.subarray(0, bytesRead));
          done += bytesRead;
        }
      } finally {
        await fd.close();
      }
    }
    if (h.digest('hex') !== piece.sha256) return { problem: `the bytes of ${piece.parts.map((x) => x.path).join(', ')} are not the build's (piece ${piece.sha256.slice(0, 12)})`, bad: piece.sha256 };
  }
  return undefined;
}

/**
 * Write a build into `dir` from the cached pieces, unless it holds that build already (w5574: checked by content, buildProblem).
 * A written build that is still not the order's (a cached piece that is not what its name says) is removed with that piece,
 * and this throws.
 */
export async function layOut(v: Pick<TimedVariant, 'files' | 'pieces'>, dir: string, cache: string): Promise<'kept' | 'written'> {
  const key = buildKey(v);
  const mark = path.join(dir, BUILD_MARK);
  if (fs.existsSync(mark) && fs.readFileSync(mark, 'utf8').trim() === key && !(await buildProblem(v, dir))) return 'kept';
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  for (const f of v.files) {
    const p = inside(dir, f.path);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, '');
    if (f.size) fs.truncateSync(p, f.size);
  }
  for (const piece of v.pieces) {
    const src = await fs.promises.open(path.join(cache, piece.sha256), 'r');
    try {
      let at = 0;
      for (const part of piece.parts) {
        const out = await fs.promises.open(inside(dir, part.path), 'r+');
        try {
          const buf = Buffer.alloc(Math.min(4 * 1024 * 1024, Math.max(1, part.length)));
          for (let done = 0; done < part.length; ) {
            const n = Math.min(buf.length, part.length - done);
            await src.read(buf, 0, n, at + done);
            await out.write(buf, 0, n, part.offset + done);
            done += n;
          }
        } finally {
          await out.close();
        }
        at += part.length;
      }
    } finally {
      await src.close();
    }
  }
  const wrong = await buildProblem(v, dir);
  if (wrong) {
    fs.rmSync(dir, { recursive: true, force: true });
    if (wrong.bad) fs.rmSync(path.join(cache, wrong.bad), { force: true });
    throw new Error(`the laid-out build is not the order's (w5574): ${wrong.problem}`);
  }
  fs.writeFileSync(mark, key);
  return 'written';
}

/** Keep the cache under `max` bytes: the oldest pieces go first, never one of `keep`. */
export function trimCache(cache: string, max: number, keep: Set<string>) {
  const all = (fs.existsSync(cache) ? fs.readdirSync(cache) : []).map((n) => ({ n, st: fs.statSync(path.join(cache, n)) })).sort((a, b) => a.st.mtimeMs - b.st.mtimeMs);
  let total = all.reduce((s, x) => s + x.st.size, 0);
  for (const x of all) {
    if (total <= max) break;
    if (keep.has(x.n)) continue;
    fs.rmSync(path.join(cache, x.n), { force: true });
    total -= x.st.size;
  }
}

// ------------------------------------------------------------------ a .tar.gz of the results

function tarHeader(name: string, size: number, mtime: number): Buffer {
  const h = Buffer.alloc(512);
  const put = (s: string, off: number, len: number) => h.write(s.slice(0, len), off, len, 'utf8');
  const oct = (n: number, len: number) => n.toString(8).padStart(len - 1, '0') + '\0';
  put(name, 0, 100);
  put(oct(0o644, 8), 100, 8);
  put(oct(0, 8), 108, 8);
  put(oct(0, 8), 116, 8);
  put(oct(size, 12), 124, 12);
  put(oct(Math.floor(mtime / 1000), 12), 136, 12);
  h.fill(0x20, 148, 156);
  put('0', 156, 1);
  put('ustar\0', 257, 6);
  put('00', 263, 2);
  let sum = 0;
  for (const b of h) sum += b;
  put(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8);
  return h;
}

/** Write `files` (name inside the archive, path here) as a gzipped ustar archive. Names stay under 100 characters. */
export async function writeTarGz(files: { name: string; file: string }[], dest: string): Promise<void> {
  async function* gen() {
    for (const f of files) {
      const st = fs.statSync(f.file);
      yield tarHeader(f.name, st.size, st.mtimeMs);
      for await (const c of fs.createReadStream(f.file)) yield c as Buffer;
      const pad = (512 - (st.size % 512)) % 512;
      if (pad) yield Buffer.alloc(pad);
    }
    yield Buffer.alloc(1024);
  }
  await pipeline(Readable.from(gen()), createGzip(), fs.createWriteStream(dest));
}

// ------------------------------------------------------------------ the runner

/** w9066: how many times a run's end asks the portal for its logs' upload before it gives up. */
export const RESULT_TRIES = 3;

export class TimedRunner {
  private readonly queue: TimedRunOrder[] = [];
  private current?: string;
  private readonly uploads = new Map<string, (u: { uploadId: string; chunkBytes?: number }) => void>();
  private readonly d: TimedRunnerDeps;
  /** w2218: the current run's cancel (the portal gave up on it, moved it, or no longer knows it), the waits it cuts short, its leg's player. */
  private stop?: { id: string; why: string };
  private readonly wakers = new Set<() => void>();
  private child?: ChildProcess;
  private halted = false;
  /** w5564: this machine's player fence, probed at the first leg. */
  private fenceMemo?: PlayerFence;
  private ownFence(): PlayerFence {
    if (!this.fenceMemo) {
      this.fenceMemo = playerFenceFor();
      this.d.log(this.fenceMemo.kind === 'unavailable' ? `timed run: the player fence cannot run (${this.fenceMemo.why}); legs are refused` : `timed run: players start fenced (${this.fenceMemo.kind})`);
    }
    return this.fenceMemo;
  }
  /**
   * w3662: the current run's lines with their times (its log.txt), the step it is in now, and what it has so far, so a run
   * that fails or is cancelled says what it waited on and keeps its logs. On 2026-11-07 four of w3335's runs on LothDesktop
   * (tr_d039d7bdc5, tr_d68c80ab53, tr_33683fd25e, tr_ab680eca38) were cancelled after 30 to 135 minutes without a ticket,
   * and each ended with only the cancel's words and no logs.
   */
  private trail: string[] = [];
  private waitingOn?: { state: string; line: string; since: number };
  /** `beside` (w11514): what ran beside each turn, or that nothing did (machine/benchOverlap.ts). */
  private partial?: { runDir: string; legs: LegSummary[]; contention: string[]; buildOf: Map<string, number>; beside: string[] };

  constructor(d: TimedRunnerDeps) {
    this.d = d;
  }

  /**
   * w2218: the portal's timed_run_cancel. A queued run is dropped; the current one ends where it is (its leg's player is
   * ended, every wait is cut short) and its finally blocks give the ticket, the slot leases and the save back, so no
   * ticket outlives a run the portal no longer waits for. Answered by a timed_run_done that is not ok. False: no such run here.
   */
  cancel(id: string, why: string): boolean {
    const i = this.queue.findIndex((o) => o.id === id);
    if (i >= 0) {
      this.queue.splice(i, 1);
      this.d.log(`timed run ${id}: cancelled before it started: ${why}`);
      this.d.send({ type: 'timed_run_done', id, ok: false, error: `cancelled: ${why}`, summary: '', legs: [] });
      return true;
    }
    if (this.current !== id) return false;
    if (this.stop?.id === id) return true;
    this.stop = { id, why };
    this.d.log(`timed run ${id}: cancelled: ${why}; ending its leg and giving its ticket back`);
    void killTree(this.child);
    for (const w of [...this.wakers]) w();
    return true;
  }

  /**
   * w10523: the daemon stops. A leg's exclusive ticket and its run end with the daemon (the next daemon starts the run anew),
   * so its player does too: on macOS and Linux it played on, and the queue could grant another ticket beside it. The run
   * says nothing more: its end would read as a failed run.
   */
  daemonStops() {
    this.halted = true;
    void killTree(this.child);
  }

  private checkStop(id: string) {
    if (this.stop?.id === id) throw new Error(`cancelled: ${this.stop.why}`);
  }

  /** A wait that the run's cancel cuts short. */
  private nap(id: string, ms: number): Promise<unknown> {
    return this.until(id, sleep(ms));
  }

  /** `p`, or the run's cancel, whichever comes first. */
  private until<T>(id: string, p: Promise<T>): Promise<T> {
    this.checkStop(id);
    return new Promise<T>((resolve, reject) => {
      const wake = () => (this.wakers.delete(wake), reject(new Error(`cancelled: ${this.stop?.why ?? 'cancelled'}`)));
      this.wakers.add(wake);
      p.then(
        (v) => (this.wakers.delete(wake), resolve(v)),
        (e) => (this.wakers.delete(wake), reject(e)),
      );
    });
  }

  /** The runs here, running first: the hello names them, so the portal sends none twice. */
  active(): string[] {
    return [...(this.current ? [this.current] : []), ...this.queue.map((o) => o.id)];
  }

  /** Whether a run holds the machine now: the daemon's own clean-up waits meanwhile (disk work the legs would measure). */
  busy(): boolean {
    return !!this.current;
  }

  enqueue(o: TimedRunOrder) {
    if (this.active().includes(o.id)) return;
    // w4620 (lothsahn: "The factory should be using strict priority queues"): a run goes ahead of every queued one of lower
    // priority, behind those of its own or higher; the one playing now is never cut short (the portal steps back a run
    // that waits for its first ticket, server/timedRuns.ts reprioritize).
    const at = this.queue.findIndex((q) => priorityRank(q.priority) < priorityRank(o.priority));
    const passed = at >= 0 ? this.queue[at] : undefined;
    if (passed) this.d.log(`timed run ${o.id} (${o.requests.join(', ') || 'no request'}, ${o.priority ?? 'low'}) goes ahead of queued ${passed.id} (${passed.requests.join(', ') || 'no request'}, ${passed.priority ?? 'low'}): strict priority (w4620)`);
    this.queue.splice(at >= 0 ? at : this.queue.length, 0, o);
    this.d.send({ type: 'timed_run_status', id: o.id, state: 'queued', line: this.current ? `queued behind ${this.current}` : 'starting' });
    void this.next();
  }

  /** The portal opened the upload of a run's results. */
  uploadReady(id: string, uploadId: string, chunkBytes?: number) {
    this.uploads.get(id)?.({ uploadId, chunkBytes });
  }

  /** Telling the other daemon must never stop a run or the queue. */
  private tellBusy() {
    try {
      this.d.busyChanged?.();
    } catch (e) {
      this.d.log(`timed run: could not say that it began or ended: ${(e as Error).message}`);
    }
  }

  private async next() {
    if (this.current) return;
    const o = this.queue.shift();
    if (!o) return;
    this.current = o.id;
    this.tellBusy();
    this.trail = [];
    this.waitingOn = undefined;
    this.partial = undefined;
    try {
      await this.run(o);
    } catch (e) {
      // w3662: a failed or cancelled run says what it was waiting on, and keeps its logs (sent after, so the next run
      // need not wait for the upload)
      const w = this.waitingOn as TimedRunner['waitingOn']; // set by run()'s status lines
      const error = `${(e as Error).message}${w ? ` (it was ${w.state} since ${new Date(w.since).toISOString().slice(11, 16)}Z, ${Math.round((Date.now() - w.since) / 60_000)} min: ${w.line})` : ''}`.slice(0, 480);
      this.d.log(`timed run ${o.id}: ${error}`);
      this.trail.push(`${new Date().toISOString()} failed ${error}`);
      const part = this.partial as TimedRunner['partial'];
      const packed = part ? await this.pack(o, part, 'failed', error).catch((x: Error) => void this.d.log(`timed run ${o.id}: its logs could not be packed: ${x.message}`)) : undefined;
      const done = { type: 'timed_run_done' as const, id: o.id, ok: false, error, summary: packed?.summary ?? '', legs: part?.legs ?? [] };
      if (packed) {
        this.d.log(`timed run ${o.id}: its logs are in ${part!.runDir}`);
        void this.sendLogs(o.id, { ...done, result: packed.result }, packed.tar);
      } else (this.d.sendKept ?? this.d.send)(done);
    } finally {
      this.current = undefined;
      this.tellBusy();
      if (this.stop?.id === o.id) this.stop = undefined;
      void this.next();
    }
  }

  private status(id: string, state: Extract<TimedRunReport, { type: 'timed_run_status' }>['state'], line: string) {
    this.d.log(`timed run ${id}: ${line}`);
    if (this.current === id) {
      this.trail.push(`${new Date().toISOString()} ${state} ${line}`);
      // the step it is in, since it began: a new state starts a new step
      this.waitingOn = { state, line, since: this.waitingOn?.state === state ? this.waitingOn.since : Date.now() };
    }
    this.d.send({ type: 'timed_run_status', id, state, line });
  }

  private async run(o: TimedRunOrder) {
    // The portal checked it; this daemon checks again what it would run: the switches, the numbers, the names.
    const s = timedSettingsOf({ rounds: o.settings?.rounds, sample_s: o.settings?.sampleS, settle_s: o.settings?.settleS, res: o.settings?.res });
    if (typeof s === 'string') throw new Error(`refused: ${s}`);
    o.settings = s;
    if (!/^tr_[0-9a-f]{10}$/.test(o.id)) throw new Error('refused: a run id that is not tr_ and 10 hex digits');
    for (const v of o.variants) {
      const why = variantNameProblem(v.name) ?? timedArgsProblem(v.args);
      if (why) throw new Error(`refused: ${why}`);
    }
    const root = this.d.root;
    const main = path.join(root, 'timing');
    const timing = this.d.timingDir ?? main;
    const cache = path.join(timing, 'cache');
    const runDir = path.join(timing, 'runs', o.id);
    fs.mkdirSync(cache, { recursive: true });
    fs.mkdirSync(runDir, { recursive: true });
    // w3662: what the run has so far, kept for its logs whatever the outcome
    const part = { runDir, legs: [] as LegSummary[], contention: [] as string[], buildOf: new Map<string, number>(), beside: [] as string[] };
    this.partial = part;
    const { legs, contention } = part;
    // 1. The pieces this machine lacks (a piece is checked against its SHA-256 as it arrives).
    const want = new Map<string, Piece | { sha256: string; size: number }>();
    for (const v of o.variants) for (const p of v.pieces) want.set(p.sha256, p);
    want.set(o.save.sha256, { sha256: o.save.sha256, size: o.save.size });
    const missing = [...want.values()].filter((p) => fs.statSync(path.join(cache, p.sha256), { throwIfNoEntry: false })?.size !== p.size);
    const mb = (n: number) => `${(n / 1024 ** 2).toFixed(0)} MB`;
    this.status(o.id, 'fetching', `fetching ${missing.length} of ${want.size} pieces (${mb(missing.reduce((s, p) => s + p.size, 0))}; the rest are here from earlier runs)`);
    const fetchPiece = this.d.fetchPiece ?? ((ref: AttachmentRef, dest: string) => fetchAttachment(this.d.portalUrl, this.d.token, ref, dest));
    for (const p of missing) {
      const id = p.sha256 === o.save.sha256 ? o.save.id : o.pieceIds[p.sha256];
      if (!id) throw new Error(`the order names no attachment for piece ${p.sha256.slice(0, 12)}…`);
      this.checkStop(o.id);
      await fetchPiece({ id, name: p.sha256, size: p.size, sha256: p.sha256, kind: 'file', mediaType: 'application/octet-stream' }, path.join(cache, p.sha256));
    }
    const now = new Date();
    for (const sha of want.keys()) fs.utimesSync(path.join(cache, sha), now, now);
    // 2. Each distinct build laid out; names that share a build share it. A play-only computer lays them into its own slot
    // pair (TIMED_SLOTS) now; a worker computer (w1996) lays them beside the slots and links them into a borrowed sandbox
    // pair only during its turn, since those slots are its sandboxes' own.
    const worker = this.d.worker?.sandboxIds().length ? this.d.worker : undefined;
    const buildOf = part.buildOf;
    const builds = new Map<string, number>();
    const buildDirs: string[] = [];
    for (const v of o.variants) {
      const key = buildKey(v);
      let i = builds.get(key);
      if (i === undefined) {
        i = builds.size;
        if (i >= TIMED_SLOTS.length) throw new Error(`more than ${TIMED_SLOTS.length} different builds; a timed run times at most ${TIMED_SLOTS.length} (one build may carry several names with their own args)`);
        builds.set(key, i);
        // w11576: a project's daemon with no sandbox of its own plays from its own folder: slot1's player slots are the main daemon's.
        const beside = !!worker || timing !== main;
        const dir = beside ? path.join(timing, 'builds', `b${i}`) : path.join(root, 'players', TIMED_SLOTS[i], 'player');
        buildDirs.push(dir);
        const end = beside ? undefined : this.d.daemonWrites?.([path.dirname(dir)]);
        let how: Awaited<ReturnType<typeof layOut>>;
        try {
          how = await layOut(v, dir, cache);
        } finally {
          end?.();
        }
        this.status(o.id, 'fetching', `${v.name}: ${how === 'kept' ? 'already' : 'laid out'} in ${beside ? path.relative(root, dir).replaceAll('\\', '/') : TIMED_SLOTS[i]}`);
      }
      buildOf.set(v.name, i);
    }
    const buildFiles = new Map<number, TimedVariant['files']>();
    for (const v of o.variants) buildFiles.set(buildOf.get(v.name)!, v.files);
    // 3. The save, under this run's name, in each saves folder these builds load from (never one of a person's saves): w5306,
    // <root>/gamedata for a build that reads FF_GAME_DATA_DIR (game PR #4237), the old folder for an older build.
    const savesDirs = this.d.savesDir ? [this.d.savesDir] : savesDirsFor(buildDirs);
    const saveName = `ffa-timed-${o.id}`;
    const saveFiles = savesDirs.map((d) => path.join(d, `${saveName}.zip`));
    for (const f of saveFiles) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.copyFileSync(path.join(cache, o.save.sha256), f);
    }
    this.status(o.id, 'fetching', `the save is in ${savesDirs.join(' and ')}`);
    const poll = this.d.pollMs ?? 15_000;
    const order = legOrder(o.variants.map((v) => v.name), o.settings.rounds);
    try {
      if (!worker) {
        // 4. The exclusive ticket, once nobody else holds one and nobody plays here.
        // w3711: in turns, as a worker computer's run (w1832: "at most 30 minutes" per exclusive lock): a turn plays the
        // legs that fit in TURN_PLAN_MS by the longest leg so far, gives its ticket back, and waits again behind any other.
        // One ticket for the whole run held a 106-minute plan's lock for all of it.
        const plan = this.d.turnPlanMs ?? TURN_PLAN_MS;
        let longest = legTimeoutS(o.settings) * 1000;
        let seen = false;
        let next = 0;
        for (let turn = 1; next < order.length; turn++) {
          let ticket: string | undefined;
          try {
            for (let waited = 0; ; waited++) {
              const why = this.d.personBusy() ?? (foreignTicket(root) ? `another ticket is in this machine's bench queue (${foreignTicket(root)})` : undefined);
              if (!why) ticket = takeTicket(root, { what: `timed run ${o.id}: ${o.what}`, session: o.session, requests: o.requests, maxMin: 30 });
              if (ticket) break;
              if (waited % 20 === 0) this.status(o.id, 'waiting', `turn ${turn}: waiting: ${why ?? "another ticket came first in this machine's bench queue"}`);
              await this.nap(o.id, poll);
            }
            this.status(o.id, 'running', `turn ${turn}: holds the exclusive bench ticket ${ticket}: ${order.length - next} legs left`);
            // 5. The legs.
            const start = Date.now();
            let ran = 0;
            while (next < order.length) {
              if (ran > 0 && Date.now() - start + longest > plan) break;
              const leg = order[next];
              const v = o.variants.find((x) => x.name === leg.variant)!;
              await this.personWait(o, `before ${leg.variant} round ${leg.round}`, poll);
              const t0 = Date.now();
              const bdir = buildDirs[buildOf.get(v.name)!];
              const refill = async () => {
                const end = this.d.daemonWrites?.([path.dirname(bdir)]);
                try {
                  await refillSlot(v, bdir, cache);
                } finally {
                  end?.();
                }
              };
              legs.push(await this.leg(o, v, leg.round, path.join(bdir, PLAYER_EXE), saveName, runDir, contention, refill));
              longest = seen ? Math.max(longest, Date.now() - t0) : Date.now() - t0;
              seen = true;
              next++;
              ran++;
            }
          } finally {
            if (ticket) {
              this.noteBeside(root, ticket, turn);
              releaseTicket(root, ticket);
            }
          }
          if (next < order.length) this.status(o.id, 'waiting', `turn ${turn} gave its ticket back after ${next} of ${order.length} legs (a turn is at most 30 minutes, w1832); queued again for the rest`);
        }
      } else {
        await this.workerTurns(o, worker, order, { buildOf, buildDirs, buildFiles, saveName, runDir, contention, legs, poll, cache });
      }
    } finally {
      for (const f of saveFiles) fs.rmSync(f, { force: true });
    }
    // 6. The logs back, in probe_ab_win.sh's layout.
    this.checkStop(o.id);
    const ok = legs.some((l) => l.ok);
    const packed = await this.pack(o, part, ok ? 'done' : 'failed');
    try {
      await this.sendLogs(o.id, { type: 'timed_run_done', id: o.id, ok, ...(ok ? {} : { error: 'no leg produced numbers (see each leg\'s note)' }), summary: packed.summary, legs, result: packed.result }, packed.tar);
    } finally {
      trimCache(cache, this.d.cacheMaxBytes ?? 8 * 1024 ** 3, new Set(want.keys()));
      trimRuns(path.join(timing, 'runs'), 10);
    }
  }

  /**
   * The run folder's summary.tsv, contention.txt, log.txt (w3662: every line the run said, with its time) and run.json (its
   * outcome and, when it failed, why), packed into <id>.tar.gz beside it.
   */
  private async pack(o: TimedRunOrder, part: NonNullable<TimedRunner['partial']>, outcome: 'done' | 'failed', error?: string) {
    const { runDir, legs, contention, buildOf, beside } = part;
    const table = summaryTable(legs);
    fs.writeFileSync(path.join(runDir, 'summary.tsv'), table + '\n');
    const summary = [table, ...beside].join('\n');
    fs.writeFileSync(path.join(runDir, 'contention.txt'), contention.join('\n') + '\n');
    fs.writeFileSync(path.join(runDir, 'log.txt'), this.trail.join('\n') + '\n');
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({ id: o.id, what: o.what, requests: o.requests, outcome, ...(error ? { error } : {}), beside, settings: o.settings, variants: o.variants.map((v) => ({ name: v.name, args: v.args, build: buildOf.get(v.name), files: v.files.length, bytes: v.files.reduce((s, f) => s + f.size, 0) })), machine: os.hostname(), cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memGB: Math.round(os.totalmem() / 1024 ** 3), legs }, null, 2));
    const files: { name: string; file: string }[] = [];
    const walk = (rel: string) => {
      for (const e of fs.readdirSync(path.join(runDir, rel), { withFileTypes: true })) {
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r);
        else files.push({ name: `${o.id}/${r}`, file: path.join(runDir, r) });
      }
    };
    walk('');
    const tar = path.join(path.dirname(runDir), `${o.id}.tar.gz`);
    await writeTarGz(files, tar);
    const size = fs.statSync(tar).size;
    return { summary, tar, result: { name: `timed-${o.id}.tar.gz`, size, sha256: await sha256Of(tar) } };
  }

  /**
   * Send the run's end with its packed logs, then the logs themselves once the portal opens their upload. w9066: tried
   * RESULT_TRIES times. tr_71f0a0562c's end (handed over 11:41Z on 2026-12-12) came while the portal restarted (about
   * 12:04Z): the one `timed_run_done` was dropped on a closed link, nothing asked again, and the run failed with "the portal
   * opened no upload for the results in 10 minutes" though its legs had played. Now its end and its outcome are kept for
   * the next hello (sendKept), and a try with no upload, or whose upload broke off (a 502 from a restarting portal), sends
   * the end again: the portal opens a fresh upload for a run it still waits on (server/timedRuns.ts onReport).
   */
  private async sendLogs(id: string, done: Extract<TimedRunReport, { type: 'timed_run_done' }>, tar: string) {
    const size = done.result!.size;
    const kept = this.d.sendKept ?? this.d.send;
    const waitMs = this.d.resultsWaitMs ?? 600_000;
    let last: Error | undefined;
    for (let attempt = 1; attempt <= RESULT_TRIES; attempt++) {
      const ready = new Promise<{ uploadId: string; chunkBytes?: number }>((resolve, reject) => {
        this.uploads.set(id, resolve);
        setTimeout(() => reject(new Error(`the portal opened no upload for the results in ${Math.round(waitMs / 60_000)} minutes`)), waitMs).unref();
      });
      kept(done);
      this.status(id, 'uploading', `sending the logs (${(size / 1024 ** 2).toFixed(0)} MB)${attempt > 1 ? `, try ${attempt} of ${RESULT_TRIES}` : ''}`);
      try {
        const u = await ready;
        const url = `${this.d.portalUrl.replace(/\/+$/, '')}/machine/attachments/uploads/${encodeURIComponent(u.uploadId)}`;
        const body = await sendChunks(url, this.d.token, tar, size, u.chunkBytes, {}, (b) => !!b.attachment);
        kept({ type: 'timed_run_result', id, attachmentId: String((body.attachment as { id: string }).id) });
        return;
      } catch (e) {
        last = e as Error;
        this.d.log(`timed run ${id}: its logs did not go (try ${attempt} of ${RESULT_TRIES}): ${last.message}`);
      } finally {
        this.uploads.delete(id);
      }
    }
    kept({ type: 'timed_run_result', id, error: `${last?.message ?? 'its logs did not go'} (${RESULT_TRIES} tries)` });
  }

  /** Wait while a person plays here (w1894), saying so every 20 looks. A worker computer's run holds no ticket meanwhile (w2218). */
  private async personWait(o: TimedRunOrder, when: string, poll: number) {
    for (let waited = 0; this.d.personBusy(); waited++) {
      if (waited % 20 === 0) this.status(o.id, 'waiting', `paused ${when}: ${this.d.personBusy()}`);
      await this.nap(o.id, poll);
    }
  }

  /**
   * A worker computer's turns (w1996): take the exclusive timing ticket through the bench queue, borrow a free sandbox
   * pair, play the legs that fit in the turn (TURN_PLAN_MS, by the longest leg so far), give the pair and the ticket back,
   * and queue again for the rest. A revoked turn (the queue's limit, an urgent release) ends the turn after its leg; the
   * rest are played in the next one.
   */
  private async workerTurns(
    o: TimedRunOrder,
    w: TimedWorkerDeps,
    order: { variant: string; round: number }[],
    x: { buildOf: Map<string, number>; buildDirs: string[]; buildFiles: Map<number, TimedVariant['files']>; saveName: string; runDir: string; contention: string[]; legs: LegSummary[]; poll: number; cache: string },
  ) {
    const owner = (w.owner ?? spawnOwner)();
    const plan = w.turnPlanMs ?? TURN_PLAN_MS;
    const slotsRoot = w.slotsRoot ?? path.join(this.d.root, 'players');
    let longest = legTimeoutS(o.settings) * 1000;
    let seen = false;
    let next = 0;
    try {
      for (let turn = 1; next < order.length; turn++) {
        await this.personWait(o, 'before its turn', x.poll);
        // w4624: a ticket this run waited on before the daemon restarted keeps its place
        const kept = readQueuePlace(x.runDir);
        const t = w.ticket({ what: `timed run ${o.id}: ${o.what}`, session: o.session, maxMin: 30, ownerPid: owner.pid, run: o.id, ...(kept ? { place: kept.place } : {}) });
        if (!t.ticket) throw new Error(`no bench queue ticket here: ${t.why ?? 'unknown'}`);
        const ticket = t.ticket;
        let pair: BorrowedPair | undefined;
        let granted: string | undefined;
        try {
          const again = kept && ticket.keptPlace !== undefined ? `, at the place its ticket ${kept.ticket} held before this daemon restarted (w4624)` : kept ? ` (its place before this daemon restarted could not be kept: ${t.why ?? 'the queue script here is older'})` : '';
          this.status(o.id, 'waiting', `turn ${turn}: queued for this computer's exclusive bench ticket (${order.length - next} legs left)${again}`);
          let noted = '';
          const s = await this.until(o.id, ticket.wait(Infinity, (line) => {
            const p = placeOf(line, ticket.keptPlace);
            if (p && p.ticket !== noted) {
              noted = p.ticket;
              try {
                writeQueuePlace(x.runDir, { ...p, at: new Date().toISOString() });
              } catch (e) {
                this.d.log(`timed run ${o.id}: could not keep its queue place: ${(e as Error).message}`);
              }
            }
            this.status(o.id, 'waiting', `turn ${turn}: ${line}`.slice(0, 280));
          }));
          if (s.kind !== 'granted') throw new Error(`the bench queue did not grant the ticket: ${s.line}`);
          granted = s.ticket;
          clearQueuePlace(x.runDir);
          // The turn's quiet machine (BenchTurn) asks the other players to quit; their leases end with them.
          // A pair whose player folder cannot be replaced (a player still runs from it, which Windows refuses) is given
          // back and skipped for this turn; the others are tried, then the busy ones again, for 5 minutes.
          const busy = new Set<string>();
          for (let waited = 0; ; waited++) {
            pair = borrowPair(slotsRoot, w.sandboxIds().filter((id) => !busy.has(id)), x.buildDirs.length, { ownerPid: owner.pid, run: o.id, session: o.session });
            if (pair) {
              const end = this.d.daemonWrites?.(pair.slots);
              try {
                for (let i = 0; i < x.buildDirs.length; i++) linkInto(x.buildDirs[i], pair.slots[i], x.buildFiles.get(i)!, fs.readFileSync(path.join(x.buildDirs[i], '.timed-build'), 'utf8').trim(), o.id);
                break;
              } catch (e) {
                for (const f of pair.leases) fs.rmSync(f, { force: true });
                busy.add(pair.sandbox);
                this.status(o.id, 'waiting', `turn ${turn}: ${pair.sandbox}'s player slots are in use (${(e as Error).message.slice(0, 120)}); trying another`);
                pair = undefined;
                continue;
              } finally {
                end?.();
              }
            }
            if (waited * x.poll > 5 * 60_000) throw new Error(`no sandbox's player-slot pair here came free within 5 minutes of the turn (${w.sandboxIds().join(', ')})`);
            if (waited % 4 === 0) this.status(o.id, 'waiting', `turn ${turn}: holds ${s.ticket}; waiting for a free player-slot pair`);
            busy.clear();
            await this.nap(o.id, x.poll);
          }
          const start = Date.now();
          let ran = 0;
          this.status(o.id, 'running', `turn ${turn}: holds the exclusive bench ticket ${s.ticket}, legs in ${pair.sandbox}'s player slots: ${order.length - next} legs left; it gives the ticket back by itself after ${Math.round(plan / 60_000)} min of legs, whether or not anyone waits (w3711)`);
          while (next < order.length) {
            // a turn plays at least one leg; another only when, by the longest leg so far, it ends within the plan
            if (ran > 0 && Date.now() - start + longest > plan) break;
            if (ticket.state().kind !== 'granted') break;
            const leg = order[next];
            const v = o.variants.find((y) => y.name === leg.variant)!;
            // w2218: a person who starts playing mid-turn ends the turn: the ticket goes back now and the run waits for them
            // without it, before its next turn. Waiting here held the exclusive ticket for as long as they played, and a
            // one-agent computer's queue sets no turn limit (bench_queue.py _enforce_limits, single_worker), so nothing took it back.
            const person = this.d.personBusy();
            if (person) {
              x.contention.push(`${new Date().toISOString()} turn ${turn} ended before ${leg.variant} round ${leg.round}: ${person}`);
              this.status(o.id, 'waiting', `turn ${turn}: a person plays here, so its ticket goes back; it waits for them without one`);
              break;
            }
            const t0 = Date.now();
            const bi = x.buildOf.get(v.name)!;
            const slotDir = pair.slots[bi];
            const refill = () => refillSlot(v, x.buildDirs[bi], x.cache, { dir: slotDir, run: o.id, writes: this.d.daemonWrites });
            x.legs.push(await this.leg(o, v, leg.round, path.join(slotDir, 'player', PLAYER_EXE), x.saveName, x.runDir, x.contention, refill));
            this.checkStop(o.id);
            longest = seen ? Math.max(longest, Date.now() - t0) : Date.now() - t0;
            seen = true;
            next++;
            ran++;
            if (ticket.state().kind !== 'granted') {
              x.contention.push(`${new Date().toISOString()} turn ${turn} ended by the bench queue after ${leg.variant} round ${leg.round}: ${ticket.state().line}`);
              break;
            }
          }
        } finally {
          try {
            releaseLeases(pair?.leases ?? [], pair?.slots ?? [], this.d.daemonWrites);
          } finally {
            const s = ticket.state();
            const name = s.kind === 'granted' ? s.ticket : granted;
            if (name) this.noteBeside(this.d.root, name, turn);
            ticket.release();
          }
        }
        if (next < order.length) this.status(o.id, 'waiting', `turn ${turn} gave its ticket back after ${next} of ${order.length} legs (a turn is at most 30 minutes, w1832); queued again for the rest`);
      }
    } finally {
      owner.end();
      clearQueuePlace(x.runDir);
    }
  }

  /** w11514: read before the ticket goes back, since its folder goes with it. */
  private noteBeside(root: string, ticket: string, turn: number) {
    for (const line of overlapLines(readOverlap(root, ticket), Date.now())) {
      this.partial?.beside.push(`turn ${turn} (${ticket}): ${line}`);
      this.partial?.contention.push(`${new Date().toISOString()} turn ${turn} (${ticket}): ${line}`);
    }
  }

  /** One leg: the quiet wait, the player with its fixed arguments and time bound, its CPU every 2 s, its numbers. */
  private async leg(o: TimedRunOrder, v: TimedVariant, round: number, exe: string, saveName: string, runDir: string, contention: string[], refill?: () => Promise<void>): Promise<LegSummary> {
    // w7026: before anything starts (the quiet wait, the player), a flag this computer refuses fails the leg and its run
    const refused = refusedArgIn(playerRefusedArgsIn(this.d.playerRefusedArgs?.()), v.args);
    if (refused) {
      const why = refusedArgText(this.d.machineId ?? 'this computer', refused, v.name);
      contention.push(`${new Date().toISOString()} ${v.name} round ${round} not started: ${why}`);
      throw new Error(why);
    }
    const out = path.join(runDir, v.name, `round${round}`);
    fs.mkdirSync(out, { recursive: true });
    // Quiet: other load on this machine under 25% for 5 s, waiting 2 minutes at most (quiet_gate.sh waits 5 and goes on).
    let load = 100;
    for (let i = 0; i < 24 && (load = await this.until(o.id, cpuLoad(this.d.pollMs ? 10 : 5000))) >= 25; i++);
    const mem = () => Math.round(100 * (1 - os.freemem() / os.totalmem()));
    contention.push(`${new Date().toISOString()} ${v.name} round ${round} start: cpu=${load.toFixed(0)}% ram=${mem()}%${load >= 25 ? ' (still busy after 2 minutes: ran anyway)' : ''}`);
    const logFile = path.join(out, 'player.log');
    // w7026: the machine's cap on its players' frame rate (a variant asking less keeps it), said in the run's logs and launch.txt
    const maxFps = playerMaxFpsOf(this.d.playerMaxFps?.());
    const args = withSteamOff(legArgs(o.settings, v, round, saveName, logFile, maxFps)); // w11878
    const fpsCap = maxFps !== undefined ? legFpsCap(v.args, maxFps) : undefined;
    if (fpsCap !== undefined) {
      this.d.log(`timed run ${o.id}: ${v.name} round ${round}: ${fpsCapLine(fpsCap)}`);
      contention.push(`${new Date().toISOString()} ${v.name} round ${round}: ${fpsCapLine(fpsCap)}`);
    }
    // w5574: the player folder is one a worker can write; it starts only while it holds exactly the order's build.
    // w7132: a folder that is not (a torn fill, a power cut's zeroed files) is laid out again from the cache once, then checked again.
    const wrong = await launchCheck(v, path.dirname(exe), refill, (problem) => {
      const line = `${v.name} round ${round}: ${path.dirname(exe)} failed the launch check (${problem}): laid out again from the build cache (w7132)`;
      this.d.log(`timed run ${o.id}: ${line}`);
      contention.push(`${new Date().toISOString()} ${line}`);
    });
    if (wrong) throw new Error(`${v.name} round ${round}: not started: ${path.dirname(exe)} is not the build the run laid out (w5574): ${wrong.problem}`);
    const inputBefore = this.d.lastInputAt?.();
    const start = Date.now();
    // w1996: the asking worker's session, so a worker computer's bench turn (machine/benchTurn.ts) spares the run's own player
    // w5344: and a home of its own under FF_PLAYER_HOME, so Unity's own PlayerPrefs stay inside the install (Linux, macOS)
    const home = playerHomeEnv(process.env, exeReadsGameDataDir(exe));
    preparePlayerHome(home);
    // w6000, w7894: the system temp folder (Linux, macOS) or one in its player home (Windows), not the daemon's own
    preparePlayerTemp(playerTempEnv(process.env));
    const env = timedPlayerEnv(process.env, o.session, o.id, home);
    this.checkStop(o.id);
    // w5564: on Linux and macOS the player, a file in a folder workers write, runs inside a write fence of its own
    const fence = this.d.playerFence ? this.d.playerFence() : this.d.spawnPlayer ? ({ kind: 'none' } as const) : this.ownFence();
    const launch = fencedPlayer(fence, { cmd: exe, args }, playerWritable({ root: this.d.root, runDir, buildDir: path.dirname(exe), env }));
    if ('refused' in launch) {
      this.d.log(`timed run ${o.id}: ${launch.refused}`);
      contention.push(`${new Date().toISOString()} ${v.name} round ${round} not started: ${launch.refused}`);
      return { variant: v.name, round, ok: false, seconds: 0, note: launch.refused };
    }
    const csv = [`"time","cpuPct","memPct"`];
    let running = true;
    const sampler = (async () => {
      while (running && !this.halted) {
        const c = await cpuLoad(this.d.pollMs ? 10 : 2000);
        csv.push(`"${new Date().toISOString()}",${c.toFixed(1)},${mem()}`);
      }
    })();
    const child = (this.d.spawnPlayer ?? ((e, a, cwd) => spawn(e, a, { cwd, env, stdio: 'ignore', windowsHide: false })))(launch.cmd, launch.args, path.dirname(exe));
    this.child = child;
    const bound = legTimeoutS(o.settings) * 1000;
    if (this.halted) void killTree(child);
    const code = await legExit(child, bound);
    if (this.halted) await new Promise<never>(() => undefined);
    this.child = undefined;
    running = false;
    await sampler;
    const seconds = Math.round((Date.now() - start) / 1000);
    fs.writeFileSync(path.join(out, 'cpu.csv'), csv.join('\n') + '\n');
    fs.writeFileSync(path.join(out, 'launch.txt'), `${exe} ${args.join(' ')}\nfence ${fence.kind}\n${fpsCap !== undefined ? `${fpsCapLine(fpsCap)}\n` : ''}exit ${code} after ${seconds} s\nenvironment given to the player: ${noSteamLine(env)}\n`); // w11878: only these two variables
    contention.push(`${new Date().toISOString()} ${v.name} round ${round} end after ${seconds}s: exit ${code}`);
    const log = fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8') : '';
    const nums = perfSummaryOf(log);
    const cpus = csv.slice(1).map((l) => Number(l.split(',')[1])).filter(Number.isFinite);
    const inputAfter = this.d.lastInputAt?.();
    const touched = inputAfter !== undefined && inputAfter !== inputBefore && inputAfter >= start;
    const note = code === 'timeout' ? `ended at its ${Math.round(bound / 1000)} s bound` : typeof code === 'string' ? code : !nums ? `no PerfSummary in player.log (exit ${code})` : touched ? 'a person used this computer during the leg' : undefined;
    return { variant: v.name, round, ok: !!nums && code !== 'timeout', seconds, ...(fpsCap !== undefined ? { fpsCap } : {}), ...(nums ?? {}), ...(cpus.length ? { cpuPct: cpus.reduce((a, b) => a + b, 0) / cpus.length } : {}), ...(note ? { note } : {}) };
  }
}

async function sha256Of(file: string): Promise<string> {
  const h = createHash('sha256');
  for await (const c of fs.createReadStream(file)) h.update(c as Buffer);
  return h.digest('hex');
}

/** Keep the newest `keep` runs' folders and archives. */
function trimRuns(dir: string, keep: number) {
  const ids = fs.readdirSync(dir).filter((n) => !n.endsWith('.tar.gz')).map((n) => ({ n, t: fs.statSync(path.join(dir, n)).mtimeMs })).sort((a, b) => b.t - a.t);
  for (const x of ids.slice(keep)) {
    fs.rmSync(path.join(dir, x.n), { recursive: true, force: true });
    fs.rmSync(path.join(dir, `${x.n}.tar.gz`), { force: true });
  }
}
