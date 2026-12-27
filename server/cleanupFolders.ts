import fs from 'node:fs';
import path from 'node:path';
import { gitExecFile } from './safeGit.ts';
import { isLink } from './fsLink.ts';
import { knowsWorker, unknownWorkerWhy } from './knownWorker.ts';
import { freeableBytes, closedWorkWhy, localWorkWhy, norm, sizeOf, touchedWhy, volumeStat, OUTSIDE_ROOT_WHY, reposUnder, within } from './cleanup.ts';
import { requestIdsIn, CONTEXT_MAX_AGE_HOURS } from './staleOutput.ts';
import type { SessionOwner } from './resumable.ts';
import { finishedBulkIn, GONE_SLOT_TARGET, INSTALL_LEFTOVER_DEFAULTS, goneSlotTargetFresh, isCargoTarget, isGoneSlotTarget, isSlotCargoTarget, newestFirst, newestTopWrite, newestWrite, OLD_CACHE_COPY, OLD_TOOL_COPY, OLD_TOOL_MIN_AGE_MS, RUNNER_KEPT, RUNNER_TEMP_IDLE_AGE_MS, RUNNER_TEMP_INTERNAL, runnerJobWhy, runnerTempCutoff, runnerWorkRoute, type ProcLite } from './installLeftovers.ts';
import { idleJitEntries, LIBRARY_CACHES, projectOpen, staleCacheEntries, type StaleEntry } from './cacheTrim.ts';
import { PLAYER_CACHE_ENTRY } from '../machine/playerCache.ts';
import { judgePlayerCache } from './playerCacheRule.ts';
import { FFU_SLOTS_DIR, readSlotState } from '../machine/ffuSlots.ts';
import type { PublishedRecord } from './published.ts';
import { AGENT_SLOT, expandShortNamesAsync, leaseLive, mentions, mentionsKnown, OWN_LEFTOVER_DEFAULTS, real, realAsync, type SlotLease } from './ownLeftovers.ts';
import { apfsPrivateBytes } from './apfsPrivate.ts';
import { absent, unsavedFiles, type UnsavedFiles } from '../machine/closedTempUnsaved.ts';
import { borrowedBySaid, type BorrowedSaid } from './borrowers.ts';
import type { ProcPlace } from './procPlaces.ts';

/**
 * The folders a clean-up worker may delete, judged against the ledger (w1379). On 2026-10-15 w1374, LothDesktop's low-disk
 * clean-up, deleted the temp folder of stopped worker a735f37c: builds and preview clips of w1332 (the comet catch tail),
 * which was stalled on a usage limit and then waiting for Ben's OK of the look. The daemon's own sweeps had kept it (they
 * leave a session a request still waits for, server/resumable.ts, w1097; the portal's clean-up log for that day holds
 * no entry for it). The clean-up worker deleted it by hand: its brief carried a list of live workers and of "stopped but will
 * resume" ones that somebody had written out, and a735f37c was not on it.
 *
 * So the list comes from the ledger, not from a brief. The daemon writes the facts (`CleanupFacts`: its live sessions, and
 * the portal's sessions with a request not closed, from `welcome`/`resumable`) to a file; `ff-leftovers folders` lists every
 * folder a clean-up could take, each with its owner and a verdict, and `ff-leftovers check <path>` judges one path. A
 * folder is deletable only when it belongs to a request that is closed (done, merged, rejected, cancelled) or to no worker
 * at all (an orphan). Whatever is not provably so is kept, and the answer says why: a stale or missing fact keeps everything.
 *
 * And the ledger is not the only owner (w1387). The same day w1385, LothDesktop's next low-disk clean-up, deleted
 * V:fw	mpfa-31ffe8cc (564 MB) on a DELETE row: no open request named worker 31ffe8cc (w1367, the nightly merge review,
 * was done). The portal's own clean-up had kept that folder three times that evening, "holds a git repo with uncommitted or
 * unpushed work (...fa-31ffe8ccf)", and the clone could not be recovered. So a folder the ledger frees is checked as
 * the portal's sweeps check it (cleanup.ts localWorkWhy): a git repo in it, under it or around it with uncommitted
 * changes, commits on no remote or a stash keeps it, with the repo and what it holds.
 */
export interface CleanupFacts {
  /** When the daemon wrote the file (ISO). */
  at: string;
  /** The daemon's link to the portal is up and its welcome came: the sessions' requests are as the portal last said. */
  connected: boolean;
  /** w11545: two projects' daemons share this root and the other one's word is missing or old, and why: nothing here is known to be finished. */
  peersUnknown?: string;
  /** The machine's worker install folder: nothing outside it is ever a candidate (w896). */
  root?: string;
  /** The workers' temp root, <root>/tmp. */
  tempRoot?: string;
  /** Medium agents' own temp root, <root>/tmp-medium, once daemon.json mediumAgentFolders is on (w5862, w5869). */
  mediumTempRoot?: string;
  /** `kept` (w11563): why it may hold work of a worker this portal does not know. */
  sandboxes: { id: string; path: string; kept?: string }[];
  /** Sessions whose process runs here now. */
  live: string[];
  /** Sessions a request still waits for (server/resumable.ts resumableSessions). */
  resumable: string[];
  /** w11545: every worker of this machine that the daemon's own portal knows, running or finished; empty before the welcome, absent from an older daemon: none is known, so none is judged finished. */
  known?: string[];
  /** w11573: workers of projects disconnected from this machine, whom no portal connected to it knows: what they hold is judged by its use alone. */
  retired?: string[];
  /** w11563: `known` as portal `portal` last said it, kept while a restarted daemon waits for its welcome: a reinstall asks whose folders these are (worker.ts strangersLeft). */
  lastKnown?: { portal: string; ids: string[] };
  /** Every session of the machine with a request not closed, and the requests it is on (server/resumable.ts ownersOf); absent: the portal never said, and nothing is deletable. */
  owners?: Record<string, SessionOwner>;
  /**
   * w11593: the build slots set aside for resumed workers by any portal of this computer (machine/ffuSlotPlaces.ts readSetAsides).
   * Never in the file the daemon writes: a take adds them as it reads it.
   */
  setAside?: Record<string, { since: string; at: string }>;
  /**
   * w10397: the workers that sleep in the slot line, or did lately, as the daemon of each one's own portal last put on file
   * (machine/ffuSlotPlaces.ts readSleepers). Added by a take as it reads the facts, as `setAside` is.
   */
  asleep?: Record<string, { since: string; at: string; asleep: boolean; rank: number }>;
  /** When the portal last sent `owners` (ISO): a session newer than it may be on a request it does not list yet (w9027). */
  ownersAt?: string;
  /** Request ids open and closed in the ledger, as the portal last said (server/staleOutput.ts StaleContext). */
  open: string[];
  closed: string[];
  /** When the portal said it (ISO). */
  contextAt?: string;
  /** The timed runs this machine plays now or has queued (machine/timedRunner.ts active()); absent: an older daemon, or none play here (w3217). */
  timedRuns?: string[];
  /** The pool's Library seed (a Library folder itself, machine/sandboxes.ts librarySource): its stale cache entries are candidates (w5280). */
  librarySeed?: string;
  /** Free space was below the soft threshold at the daemon's last clean-up pass: a finished worker's bulk goes after minutes, not a day (w2223). */
  low?: boolean;
  /**
   * w8691: the pool's critical line (diskCriticalGB, the daemon's CleanupSettings.criticalFreeGB). Only with free space
   * below it is an idle FFU runner's job folder a DELETE row (judgeRunnerWorkPath); absent (no pool, or a daemon from
   * before w8691): never, the disk cannot be shown critical.
   */
  criticalFreeGB?: number;
  /**
   * w8726: the pool's warning line (diskWarnGB). An `ffu-slot take` keeps the cold build it hands over from taking free
   * disk below it (machine/ffuSlotAdmission.ts); absent (no pool, an older daemon): DISK_WARN_GB_DEFAULT.
   */
  warnFreeGB?: number;
  /** w11648: the pool's steadyFfu: how `ffu-slot` judges a warm slot's disk and its disk line (machine/ffuSlots.ts). Absent: off. */
  steadyFfu?: boolean;
  /** w11648: since when (ISO) the portal could have resumed a worker asleep in the slot line (machine/ffuSlotPlaces.ts SleeperClock). Absent: not known, so a sleeper is not passed. */
  sleepersSince?: string;
  /**
   * w8391: the daemon trims the Library seed's stale cache entries itself on every clean-up pass (machine/daemon.ts
   * trimSeedLibrary). A worker's `remove` of one failed with EPERM on m3 (422 rows, 8.3 GB): the shared lock (w5615) keeps
   * `seed` read-only to fenced workers on every OS (Seatbelt, Landlock, Windows labels). Set: ff-leftovers lists them as one KEEP row.
   */
  seedTrim?: boolean;
  /**
   * w8594: the slot caches (<root>/cache/slots/<id>) the daemon's dead-cache rule judged dead (machine/slotCaches.ts pruneDead:
   * an idle light folder's or a just-gone one's, untouched DEAD_MS, no worker running or waited for there). Each is a KEEP
   * row of kind slot-cache that says so: the daemon removes it itself under "on" (renamed, merged back into the seeds,
   * checked again just before), never a worker's plain delete (review w8594 1: under warn that delete would enforce the
   * rule). Absent (the rule off, or a daemon from before w8594): the shared caches' KEEP row, as before.
   */
  deadSlotCaches?: string[];
  /** w8594: the dead-cache rule's mode, with deadSlotCaches. */
  deadSlotCacheMode?: 'warn' | 'on';
  /** w11176: what the daemon's pass does with a cached player playerCacheRule.ts lets go; a row is DELETE only under 'on'. */
  playerCacheMode?: 'off' | 'warn' | 'on';
  /** w11175: what the daemon's pass does with the small leavings (smallLeavings.ts), a light folder's player slots among them. */
  smallLeavingsMode?: 'off' | 'warn' | 'on';
  /** w11176: what the daemon's last look for clones that borrow another's git objects found (w11049); absent before its first look since it started. */
  borrowed?: BorrowedSaid;
  /**
   * w10073: priority ranks of open Queued FFU requests in the ledger that can run on this machine.
   * Since PR #2387 holds excess FFU work Queued on the portal instead of starting workers on full machines,
   * `machine/ffuSlots.ts` treats non-empty `ffuQueued` as contention so idle/stopped/CI-waiting slots free promptly.
   */
  ffuQueued?: number[];
}

export interface FolderRow {
  path: string;
  kind: 'session-temp' | 'session-bulk' | 'scratch' | 'sandbox-output' | 'player-slot' | 'ffu-slot-target' | 'ffu-runner-work' | 'player-cache' | 'sandbox-library' | 'seed-library' | 'slot-cache' | 'parrel-clone' | 'named' | 'other';
  verdict: 'keep' | 'delete';
  why: string;
  /** What deleting it alone frees (w5168): files hard-linked to a place it does not hold (a build still kept) do not count. */
  bytes?: number;
  /** Bytes in it that are hard links to files kept elsewhere: a delete frees none of them (w5168). */
  linked?: number;
  /** On macOS, bytes in it that APFS clones share (its files' size less their private size, w5319; else a seed entry's files a sandbox Library holds at the same place, w5310): a delete frees none of them. */
  cloned?: number;
}

/** planFolders' rows, with what deleting every DELETE row together frees (w5168) and the empty player slots it left out. */
export type FolderPlan = FolderRow[] & {
  freed?: number;
  linked?: number;
  cloned?: number;
  emptySlots?: number;
  /** The steps given up on, in words (w10362). */
  stalled?: string[];
  /** The candidates the time limit left no time to look at (w10362); never to be deleted on this listing. */
  unjudged?: string[];
};

/**
 * The time a listing may take (w10362). On LothDesktop, 2026-12-23, `ff-leftovers folders` looked hung for 19 minutes: with the
 * CPUs at 100% and some 160 threads queued, starting any process took 2-9 s (whoami too), and the listing started about nine
 * gits per repo, one after another, for 102 repos, and printed nothing before the last.
 */
export interface PlanClock {
  /** A step that makes no progress for this long is given up. */
  stepMs: number;
  /** The wall-clock time (ms) at which every step is given up. */
  endAt: number;
}

/** Runs steps under a PlanClock: one that stalls is named and left behind, never waited for. Without a clock it only runs them. */
export class StepWatch {
  readonly stalled: string[] = [];
  private readonly clock: PlanClock | undefined;
  private readonly onStall: ((what: string) => void) | undefined;
  constructor(clock?: PlanClock, onStall?: (what: string) => void) {
    this.clock = clock;
    this.onStall = onStall;
  }

  /** A step was given up because the time limit ran out: a timer can fire a millisecond before the wall clock says so (w11565). */
  private ended = false;

  timeUp(): boolean {
    return this.ended || (!!this.clock && Date.now() >= this.clock.endAt);
  }

  /**
   * `work` calls `beat(at)` as it moves on, which names the step and starts its limit again, and may ask `over()` whether it
   * was given up, to start nothing more. `graceMs` lets a last step run past the end.
   */
  async run<T>(what: string, work: (beat: (at: string) => void, over: () => boolean) => Promise<T>, graceMs = 0): Promise<{ value: T } | { stalled: string }> {
    const clock = this.clock;
    if (!clock) return { value: await work(() => {}, () => false) };
    let at = what;
    let since = Date.now();
    let over = false;
    let timer: NodeJS.Timeout | undefined;
    let beat: (next: string) => void = () => {};
    const gaveUp = new Promise<{ stalled: string }>((resolve) => {
      const arm = () => {
        clearTimeout(timer);
        const left = clock.endAt + graceMs - Date.now();
        timer = setTimeout(() => {
          over = true;
          if (left <= clock.stepMs) this.ended = true;
          const secs = Math.round((Date.now() - since) / 1000);
          const text = left <= clock.stepMs ? `${at}: still waiting after ${secs} s when the time limit ran out` : `${at}: no answer in ${secs} s`;
          this.stalled.push(text);
          this.onStall?.(text);
          resolve({ stalled: text });
        }, Math.max(0, Math.min(clock.stepMs, left)));
      };
      beat = (next) => {
        if (over) return;
        at = next;
        since = Date.now();
        arm();
      };
      arm();
    });
    try {
      return await Promise.race([work((next) => beat(next), () => over).then((value) => ({ value })), gaveUp]);
    } finally {
      clearTimeout(timer);
    }
  }
}

/** The daemon writes the facts every 30 s; older than this and it is not running or not writing. */
export const FACTS_MAX_AGE_MS = 5 * 60_000;

/** Why nothing may be deleted on these facts, or undefined when they can be trusted. */
export function factsProblem(f: CleanupFacts | undefined, now = Date.now()): string | undefined {
  if (!f) return 'no ledger facts on this machine (the FF Factory daemon has not written them: it is old or not running)';
  const age = now - Date.parse(f.at);
  if (!Number.isFinite(age) || age > FACTS_MAX_AGE_MS) return `the daemon's ledger facts are ${Number.isFinite(age) ? `${Math.round(age / 60_000)} min` : 'of unknown age'} old (it writes them every 30 s)`;
  if (f.peersUnknown) return `what the other project's workers on this computer hold is not known: ${f.peersUnknown}`;
  if (!f.connected) return "the daemon is not connected to the portal, so the ledger's facts may have changed";
  if (!f.owners) return 'the portal has not said which sessions its requests are on (it predates w1379, or its welcome has not come)';
  if (!f.root) return 'this machine has no worker install folder, so nothing is a candidate here (w896)';
  return undefined;
}

const sessionOfDir = (name: string) => /^ffa-([\w-]+)$/i.exec(name)?.[1];

/** One session's folder: kept while its worker runs or a request that is not closed names it. */
export function judgeSession(sid: string, f: CleanupFacts): Pick<FolderRow, 'verdict' | 'why'> {
  if (f.live.includes(sid)) return { verdict: 'keep', why: `worker ${sid} is running now` };
  const own = f.owners?.[sid];
  if (own) {
    const open = own.requests.filter((r) => !['merged', 'done', 'rejected', 'cancelled'].includes(r.status));
    const withIt = open.filter((r) => r.with);
    const list = (rs: typeof open) => rs.map((r) => `${r.id} (${r.status})`).join(', ');
    if (withIt.length) return { verdict: 'keep', why: `stopped worker ${sid} is still on ${list(withIt)}, which has not closed: it resumes there and needs its files` };
    return { verdict: 'keep', why: `worker ${sid} was on ${list(open)}, which has not closed (it moved on to another worker, and may be resumed on it: the folder stays until it closes, w4671)` };
  }
  if (f.resumable.includes(sid)) return { verdict: 'keep', why: `a request still waits for worker ${sid}, or a check-in of its own is pending: the folder stays, its rebuildable bulk is listed below it once idle (w2223)` };
  if (!knowsWorker(f, sid)) return { verdict: 'keep', why: unknownWorkerWhy(sid) };
  return { verdict: 'delete', why: `no open, stalled or paused request names worker ${sid}: its requests are closed, or it belongs to no request (an orphan); only a clone with unsaved work keeps it (commits on no remote, a stash, uncommitted or untracked files)` };
}

/** A folder named for requests ("w1332-comet-catch-tail", "results-w166"): by those requests' state. */
export function judgeNamed(name: string, f: CleanupFacts, now = Date.now()): Pick<FolderRow, 'verdict' | 'why'> {
  const ids = requestIdsIn(name);
  if (!ids.length) return { verdict: 'keep', why: 'names no request, so it cannot be attributed: listed for a person, never deleted' };
  const open = new Set(f.open);
  const closed = new Set(f.closed);
  const fresh = f.contextAt && now - Date.parse(f.contextAt) < CONTEXT_MAX_AGE_HOURS * 3_600_000;
  if (!fresh) return { verdict: 'keep', why: `the ledger's request states are older than ${CONTEXT_MAX_AGE_HOURS} h or missing` };
  const live = ids.filter((id) => open.has(id));
  if (live.length) return { verdict: 'keep', why: `${live.join(', ')} has not closed (open, stalled or paused)` };
  const unknown = ids.filter((id) => !closed.has(id));
  if (unknown.length) return { verdict: 'keep', why: `${unknown.join(', ')} is in neither list of the ledger: not provably closed` };
  return { verdict: 'delete', why: `${ids.join(', ')} closed` };
}

/**
 * <root>/timing (w3217): the timed runs' build cache, builds and last runs (machine/timedRunner.ts; it keeps 10 runs
 * itself). The daemon's clean-up trims its cache and builds while no timed run needs them (installLeftovers.ts, w3502); a clean-up asked whether a queued run needs it: the row says.
 */
export function judgeTiming(f: CleanupFacts): string {
  const base = "the timed runs' build cache, builds and last runs (machine/timedRunner.ts keeps 10 runs itself)";
  if (!f.timedRuns) return `${base}; the daemon did not say which timed runs play or wait here (an older daemon, or none play on this machine)`;
  if (f.timedRuns.length) return `${base}; timed run(s) ${f.timedRuns.join(', ')} play or wait here now and use it`;
  return `${base}; no timed run plays or waits here now: its cache/ and builds/ are rebuilt by the next run, and the daemon's clean-up trims them itself while none plays or waits (w3502: builds after a day, the cache below the soft threshold)`;
}

/** A sandbox's build and capture output belongs to the workers in it. */
export function judgeSandbox(id: string, f: CleanupFacts): Pick<FolderRow, 'verdict' | 'why'> {
  const kept = f.sandboxes.find((s) => s.id === id)?.kept;
  if (kept) return { verdict: 'keep', why: kept };
  const here = Object.entries(f.owners ?? {}).filter(([, o]) => o.sandbox === id);
  const live = here.filter(([sid]) => f.live.includes(sid)).map(([sid]) => sid);
  if (live.length) return { verdict: 'keep', why: `worker ${live.join(', ')} works in ${id} now` };
  const waiting = here.filter(([sid]) => f.resumable.includes(sid) || judgeSession(sid, f).verdict === 'keep');
  if (waiting.length) return { verdict: 'keep', why: `worker ${waiting.map(([sid]) => sid).join(', ')} in ${id} is on a request that has not closed (${waiting.flatMap(([, o]) => o.requests.filter((r) => !['merged', 'done', 'rejected', 'cancelled'].includes(r.status)).map((r) => r.id)).join(', ')})` };
  return { verdict: 'delete', why: `no worker in ${id} is running or on an open, stalled or paused request` };
}

/** What a player slot's verdict needs beyond the facts (w2796): who this machine is, which pids live, what runs now. */
export interface SlotContext {
  /** This machine's host name, as player_slots.py writes it in a lease (socket.gethostname().lower()). */
  host: string;
  alive: (pid: number) => boolean;
  /** The command lines of the processes running now; undefined when they could not be read (then nothing is deleted). */
  procs?: string[];
  /** The session the asking worker is (FF_SESSION_ID): its own temp folder is never a candidate (w3217). */
  self?: string;
  /** Sessions whose agent host process runs here now (machine/agentHost.ts, its command line names hosts/<session>), seen apart from the daemon's facts (w3217). */
  hosts?: string[];
  /** The same processes with their pids (w5235): an FFU runner's Runner.Worker and listener are found by pid and parent. */
  procList?: ProcLite[];
  /**
   * Where those processes run (server/procPlaces.ts: executable and working folder; Windows gives no working folder), read once
   * when first asked (w9081: a sandbox's Library cache entry is kept for a process working inside the sandbox). Undefined: not
   * asked for (tests); a reader answering undefined: could not be read, and the entry is kept.
   */
  places?: () => Promise<readonly ProcPlace[] | undefined>;
  /** w11174: where every process runs but the asker's own chain, for `runningIn`: a fenced Mac lists only the commands that name the install folder in `procList`, and `places` is cut to those. */
  allPlaces?: () => Promise<readonly ProcPlace[] | undefined>;
  /** The platform a runner job folder's row is written for (w5929: on Windows it says how the daemon takes it); tests give their own. */
  platform?: NodeJS.Platform;
  /** A runner's newest listener _diag log tail (machine/benchRunners.ts readListenerLog); tests give their own. */
  runnerLog?: (runner: string) => string | undefined;
  /** w8691: free bytes on the volume of a path now, undefined when it cannot be read (default: cleanup.ts volumeStat); tests give their own. */
  freeBytes?: (p: string) => Promise<number | undefined>;
}

/**
 * What says a session runs that the daemon's facts may miss (w3217). On 2026-11-06 w3213, LothDesktop's clean-up, ran
 * `ff-leftovers folders` 44 s after its own session started and deleted its own temp folder ffa-9aad7b21 on a DELETE row,
 * "no open, stalled or paused request names worker 9aad7b21": the facts it read (accepted up to FACTS_MAX_AGE_MS old, and
 * the daemon was about to restart for an update) predated the session. So a session folder created or written after the
 * facts, the asking worker's own folder, and one whose agent host process runs are kept whatever the facts say.
 */
export function sessionSeen(sid: string, dir: string | undefined, f: CleanupFacts, ctx?: Pick<SlotContext, 'self' | 'hosts'>): string | undefined {
  if (ctx?.self && ctx.self.toLowerCase() === sid.toLowerCase()) return `it is your own temp folder (worker ${sid}, FF_SESSION_ID)`;
  if (ctx?.hosts?.some((h) => h.toLowerCase() === sid.toLowerCase())) return `worker ${sid}'s agent host process runs now`;
  if (!dir) return undefined;
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch {
    return undefined;
  }
  const at = Date.parse(f.at);
  const seen = Math.max(st.birthtimeMs || 0, st.mtimeMs);
  if (Number.isFinite(at) && seen > at - FACTS_SLACK_MS) return `it was created or written at ${new Date(seen).toISOString()}, after the ledger facts (${f.at}) were written: they cannot speak for worker ${sid} yet`;
  return undefined;
}

/** How long before the facts a folder may be made and still count as unknown to them: none (the daemon lists a session as it makes its folder). */
const FACTS_SLACK_MS = 0;

const readJson = (p: string): unknown => {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return undefined;
  }
};

/**
 * A player slot (<root>/players/slotK, scripts/nightly/player_slots.py) by its own lease files (w2796), as the pool judges
 * them (Pool._live: a local lease while its pid lives, a remote one by its age, none past FF_PLAYER_SLOT_MAX_AGE_H): leased
 * is KEEP; unleased is DELETE, the next launch fills it again from the build. Also kept: a fill in progress (slot.json
 * "filling": the pool copies the build before it writes the lease) and a slot a running process names (a game player
 * nobody leased, a person's game, w1894). Before w2796 `check` called every slot "not a place with an owner in the
 * ledger", and w2795's worker had to read the leases by hand to find nine free slots (about 17 GB).
 */
export function judgePlayerSlot(slot: string, ctx: SlotContext | undefined, now = Date.now()): Pick<FolderRow, 'verdict' | 'why'> {
  if (!ctx) return { verdict: 'keep', why: 'a player slot: its leases were not read here' };
  const leasesDir = path.join(slot, 'leases');
  let names: string[] = [];
  try {
    names = fs.readdirSync(leasesDir).filter((n) => n.endsWith('.json'));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return { verdict: 'keep', why: `a player slot whose leases cannot be read (${(e as Error).message})` };
  }
  const leases = names.map((n) => readJson(path.join(leasesDir, n))).filter((l): l is SlotLease => !!l && typeof l === 'object');
  const maxAgeHours = OWN_LEFTOVER_DEFAULTS.leaseMaxAgeHours;
  const live = leases.filter((l) => leaseLive(l, { host: ctx.host, now, maxAgeHours, alive: ctx.alive }));
  if (live.length) {
    const who = live.map((l) => [l.session ? `worker ${l.session}` : '', l.host ? `on ${l.host}` : '', l.pid ? `pid ${l.pid}` : ''].filter(Boolean).join(' ')).join('; ');
    return { verdict: 'keep', why: `a player slot leased now (${who}): a run plays from it` };
  }
  const marker = readJson(path.join(slot, 'slot.json')) as { state?: string; filled?: number } | undefined;
  if (marker?.state === 'filling' && now - Number(marker.filled) * 1000 < maxAgeHours * 3_600_000) return { verdict: 'keep', why: 'a launch is filling this player slot now (slot.json "filling"; its lease comes after the copy)' };
  if (slotEmpty(slot)) return { verdict: 'keep', why: EMPTY_SLOT_WHY };
  if (!ctx.procs) return { verdict: 'keep', why: 'a player slot with no live lease, but the running processes could not be read to see that nothing plays from it' };
  if (ctx.procs.some((c) => mentions(c, slot))) return { verdict: 'keep', why: "a player slot no lease holds, but a running process plays from it (a person's game, or a run whose lease went stale)" };
  const stale = leases.length ? ` (${leases.length} lease file(s), none live)` : '';
  return { verdict: 'delete', why: `a player slot no live lease holds${stale} (the daemon's own pass empties it once untouched for ${OWN_LEFTOVER_DEFAULTS.slotUntouchedHours} h, ${OWN_LEFTOVER_DEFAULTS.slotLowUntouchedMinutes} min while the disk is low): \`ff-leftovers remove <slot>\` empties it and keeps the folder and its firewall rule; the next launch fills it again from the build. Its size counts only what that frees: files hard-linked to a build still kept free nothing (w5168)` };
}

export const EMPTY_SLOT_WHY = 'an empty player slot (nothing but its leases/ folder, as `ff-leftovers remove` leaves it): nothing to free; the folder stays for its path and firewall rule, and `folders` does not list it (w5168)';

/**
 * A slot emptied by `remove`/`remove-slot` or player_slots.py prune: only leases/ (no live lease, judged before), a stale
 * slot.json or an empty player/ left (w5168). In w5165 the 12 slots a clean-up had emptied stayed DELETE rows at 0 MB.
 */
export function slotEmpty(slot: string): boolean {
  let names: string[];
  try {
    names = fs.readdirSync(slot);
  } catch {
    return false;
  }
  return names.every((n) => {
    if (n === 'leases' || n === 'slot.json') return true;
    if (n !== 'player') return false;
    try {
      return fs.readdirSync(path.join(slot, n)).length === 0;
    } catch {
      return false;
    }
  });
}

/** A player slot's folder; a light folder's (`agent3-0`) once the daemon's pass takes those too (w11175). */
const isSlotDir = (name: string, f: CleanupFacts) => /^slot[\w-]*$/i.test(name) || (f.smallLeavingsMode === 'on' && AGENT_SLOT.test(name));

const agoMin = (ms: number) => `${Math.max(0, Math.round(ms / 60_000))} min`;

/**
 * True when a slot checkout's ffu/target is cargo's output though cargo wrote no CACHEDIR.TAG at its top (w5499): ffu's own
 * scripts point CARGO_TARGET_DIR at a folder inside it (tools/check_snapshot_compat.sh target/compat-base, rolling_deploy.sh
 * target/deploy-base, sim_switch.sh target/sim-switch-b), and cargo tags only those. LothDesktop's four slots held 0.8 to
 * 1.9 GB each there, kept as "not provably build output". It counts when the checkout's .gitignore ignores /target (so no
 * worker's tracked work lies in it) and a folder right inside it carries cargo's tag.
 */
export function strayCargoOutput(slot: string): boolean {
  const target = path.join(slot, 'ffu', 'target');
  try {
    const ignore = fs.readFileSync(path.join(slot, 'ffu', '.gitignore'), 'utf8');
    if (!ignore.split(/\r?\n/).some((l) => /^\/?target\/?$/.test(l.trim()))) return false;
    return fs.readdirSync(target, { withFileTypes: true }).some((e) => e.isDirectory() && isCargoTarget(path.join(target, e.name)));
  } catch {
    return false;
  }
}

/**
 * An ffu slot's build output (<root>/ffu-sandboxes/slot<N>/target, machine/ffuSlots.ts), judged as the daemon's clean-up
 * judges the whole target (installLeftovers.ts, rule ffu-slot-target; docs/ffu-sandboxes.md), or undefined for a path
 * outside the ffu slots. Before w4422 `check` called a released slot's target and its debug/incremental "not a place with
 * an owner in the ledger" (biscuit, w4283), and a 25 GB target inside slot1's checkout (ffu/target, where builds landed
 * before the w4258 .cargo/config.toml routing) was something the daemon's sweep never looks at. Kept: a slot a running or
 * resumable worker holds (slots.json, what `ffu-slot list` reads), one a running process names (cargo, rustc, a test binary
 * from it, a shell in its checkout), one written within the settle time, and anything that is not cargo's own output
 * (CACHEDIR.TAG). In the checkout only ffu/target is ever a candidate; the rest may hold a worker's work.
 */
export async function judgeFfuSlotPath(p: string, f: CleanupFacts, now: number, ctx?: SlotContext): Promise<FolderRow | undefined> {
  if (factsProblem(f, now) || !f.root) return undefined;
  const base = path.join(f.root, FFU_SLOTS_DIR);
  if (!within(p, base)) return undefined;
  const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'ffu-slot-target', verdict, why });
  const rel = norm(p) === norm(base) ? [] : norm(p).slice(norm(base).length + 1).split('/');
  if (!rel.length || !/^slot\d+$/.test(rel[0]!)) return row('keep', 'the ffu slots\' folder or its shared clone: only a slot\'s target/ (and a stray ffu/target/ cargo made) is a candidate');
  const id = rel[0]!;
  const slot = path.join(base, id);
  const stray = rel[1] === 'ffu' && rel[2] === 'target';
  const top = rel[1] ? path.relative(slot, p).split(/[\\/]/)[0]! : undefined; // its own case: norm lowers it
  const holder = readSlotState(f.root).slots.find((x) => x.id === id)?.holder;
  if (holder && !knowsWorker(f, holder)) return row('keep', `ffu ${id}'s build output: ${unknownWorkerWhy(holder)}`);
  if (top && GONE_SLOT_TARGET.test(top) && isGoneSlotTarget(path.join(slot, top))) return goneSlotTargetRow(p, id, slot, top, now, ctx);
  if (top && rel[1] !== 'target' && rel[1] !== 'ffu' && isCargoTarget(path.join(slot, top))) return otherSlotTargetRow(p, id, slot, top, now, ctx);
  if (rel[1] !== 'target' && !stray) return row('keep', `ffu ${id}'s checkout or own files: never deleted (it may hold a worker's work); only its target/, a stray ffu/target/ cargo made and another cargo target idle ${INSTALL_LEFTOVER_DEFAULTS.idleCacheHours} h are candidates`);
  const target = stray ? path.join(slot, 'ffu', 'target') : path.join(slot, 'target');
  const what = stray ? `the cargo target left inside ffu ${id}'s checkout (ffu/target, where builds landed before the w4258 .cargo/config.toml routing)` : `ffu ${id}'s cargo target`;
  // w10337: the slot's own target counts without the tag too, as in the daemon's rule by default.
  const own = !stray && INSTALL_LEFTOVER_DEFAULTS.ffuUntaggedTargetMode === 'on' && isSlotCargoTarget(target);
  if (!isCargoTarget(target) && !own && !(stray && strayCargoOutput(slot))) return row('keep', `${what} has no CACHEDIR.TAG written by cargo: not provably build output`);
  const is = (list: string[]) => !!holder && list.some((s) => s.toLowerCase() === holder.toLowerCase());
  const up = is([...f.live, ...f.resumable, ...Object.keys(f.owners ?? {}), ...(ctx?.hosts ?? []), ...(ctx?.self ? [ctx.self] : [])]);
  // w5240: a holder that is stopped but has a request not closed keeps its warm target, but not the debug/incremental cache of it:
  // the daemon's sweep trims that over the slot cap (installLeftovers.ts; a rebuild is 22 s longer, w3426), and without this row
  // biscuit's finished workers' targets (slot1 5.9 GB of 18.5 GB) stayed KEEP between jobs and filled the disk.
  const rebuildable = rel[1] === 'target' && rel[2] === 'debug' && rel[3] === 'incremental';
  // w11372: the pass takes no empty one (installLeftovers.ts, trim), so it is no DELETE row, and `folders` leaves it out.
  if (rebuildable && rel.length === 4 && !(await sizeOf(p))) return row('keep', `the debug/incremental cache of ${what} is empty: nothing to free, and the daemon's pass leaves it`);
  if (up && rebuildable && !is([...f.live, ...(ctx?.hosts ?? []), ...(ctx?.self ? [ctx.self] : [])])) {
    if (!ctx?.procs) return row('keep', `${what}: the running processes could not be read to see that nothing builds in or runs from the slot`);
    const user = ctx.procs.find((c) => mentions(c, slot));
    if (user) return row('keep', `${what}: a running process names the slot (${user.slice(0, 160)})`);
    const settleMs = INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes * 60_000;
    const last = await newestTopWrite(path.join(target, 'debug', 'incremental'));
    if (last > now - settleMs) return row('keep', `${what}: its incremental cache was written ${agoMin(now - last)} ago, within the settle time (a build may be running)`);
    return row('delete', `the debug/incremental cache of ${what}: worker ${holder} is stopped (a request of it is not closed), no running process names the slot, nothing written for ${agoMin(settleMs)}; its warm units stay and the next edit rebuilds this cache (rebuildable, w5240)`);
  }
  // w5796: a stray ffu/target goes from a held slot too once nothing in it was written for ffuSlotKeepHours, as the daemon's rule
  // takes it (installLeftovers.ts, strayInTreeTarget): it is a build that missed the slot's own target, not its warm cache.
  if (up && stray && ctx?.procs && !ctx.procs.some((c) => mentions(c, target))) {
    const keepH = INSTALL_LEFTOVER_DEFAULTS.ffuSlotKeepHours;
    const last = await newestTopWrite(target);
    if (keepH > 0 && last <= now - keepH * 3_600_000) return row('delete', `${what}, in a slot held by worker ${holder}: no running process names it and nothing in it was written for ${agoMin(now - last)}, over ffuSlotKeepHours (${keepH} h); the slot's own target stays warm (rule ffu-slot-target, w5796)`);
  }
  if (up) return row('keep', `${what}: the slot is held by worker ${holder}, which runs or has a request not closed (ffu-slot list); its warm target saves the next build minutes`);
  if (!ctx?.procs) return row('keep', `${what}: the running processes could not be read to see that nothing builds in or runs from the slot`);
  const user = ctx.procs.find((c) => mentions(c, slot));
  if (user) return row('keep', `${what}: a running process names the slot (${user.slice(0, 160)})`);
  const settle = INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes;
  const newest = await newestTopWrite(target);
  if (newest > now - settle * 60_000) return row('keep', `${what}: written ${agoMin(now - newest)} ago, within the ${settle} min settle time (a build may be running)`);
  const held = holder ? `held by worker ${holder}, which neither runs nor has a request not closed` : 'released (ffu-slot list)';
  // w11176: the slot's own target is a warm cache, and the daemon alone decides when it goes whole (installLeftovers.ts
  // ffuSlotTargets: idle ffuSlotIdleDays, over the cap, or a low disk by ffuSlotLowMode, w10337). Until w11176 this said DELETE
  // after the settle time, for targets every hourly pass kept. debug/incremental and a stray ffu/target the pass takes at once.
  const idleDays = INSTALL_LEFTOVER_DEFAULTS.ffuSlotIdleDays;
  if (!stray && !rebuildable && (!idleDays || newest > now - idleDays * 24 * 3_600_000))
    return row('keep', `${what}, a slot ${held}: a warm cache for the next build, last written ${agoMin(now - newest)} ago. The daemon's own passes narrow it (stale units, the size cap) and take it whole once idle for ${idleDays} days or when the disk is short (rule ffu-slot-target, w10337); never a worker's delete before that`);
  const inside = norm(p) === norm(target) ? '' : `inside ${what}: `;
  return row('delete', `${inside}${what}, a slot ${held}, no running process names the slot and nothing in it was written for ${agoMin(now - newest)}; the next build in the slot rebuilds it (rule ffu-slot-target)`);
}

/**
 * A sandbox's cached player builds (`Builds/cache`, `.nightly-builds/cache`) by the pass's own rule (installLeftovers.ts
 * keepNewest, build-cache): its newest keepBuilds stay whatever their age, the others go once untouched for
 * buildUntouchedHours. Undefined for any other path. Until w11372 the whole cache folder was a DELETE row once its sandbox was
 * free: LothLaptop's slot1 held one build (2.0 GB) that no pass ever takes.
 */
export async function judgeBuildCachePath(p: string, f: CleanupFacts, now: number): Promise<FolderRow | undefined> {
  if (factsProblem(f, now)) return undefined;
  const sb = f.sandboxes.find((s) => within(p, s.path));
  if (!sb) return undefined;
  const rel = norm(p).slice(norm(sb.path).length + 1).split('/');
  if (!['builds', '.nightly-builds'].includes(rel[0]!.toLowerCase()) || rel[1]?.toLowerCase() !== 'cache') return undefined;
  const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'sandbox-output', verdict, why });
  const owner = judgeSandbox(sb.id, f);
  if (owner.verdict === 'keep') return row('keep', owner.why);
  const { keepBuilds, buildUntouchedHours } = INSTALL_LEFTOVER_DEFAULTS;
  const rule = `the daemon's pass keeps the newest ${keepBuilds} builds of it and takes the others once untouched for ${buildUntouchedHours} h (rule build-cache)`;
  if (rel.length === 2) return row('keep', `${sb.id}'s cached builds: ${rule}; only a build in it is a candidate, never the folder`);
  if (rel.length > 3) return row('keep', `inside a cached build of ${sb.id} (${rel[2]}): only the whole build is a candidate, never part of it`);
  const cache = path.dirname(path.resolve(p));
  const at = isLink(cache) ? -1 : (await newestFirst(cache)).findIndex((e) => norm(path.join(cache, e.name)) === norm(p));
  if (at < 0) return row('keep', `not a build folder of ${sb.id}'s cache: ${rule}`);
  if (at < keepBuilds) return row('keep', `one of the newest ${keepBuilds} cached builds of ${sb.id}: ${rule}`);
  const touched = await touchedWhy(p, now - buildUntouchedHours * 3_600_000);
  if (touched) return row('keep', `a cached build of ${sb.id}, ${touched === 'changed' ? `written in the last ${buildUntouchedHours} h` : touched === 'unreadable' ? 'a folder in it could not be read' : 'too many entries to judge its age'}: ${rule}`);
  return row('delete', `${owner.why}; a cached build beyond the newest ${keepBuilds}, untouched for ${buildUntouchedHours} h (rebuildable, rule build-cache)`);
}

/**
 * w10361: a slot target already renamed aside for deletion (`<slot>/target.gone-<ms>`, machine/ffuSlots.ts setTargetAside).
 * Judged by processes using that `target.gone-*` folder itself (never processes using the live slot or `slot/target`),
 * and waits only the settle time.
 */
async function goneSlotTargetRow(p: string, id: string, slot: string, name: string, now: number, ctx?: SlotContext): Promise<FolderRow> {
  const dir = path.join(slot, name);
  const what = `renamed-for-deletion target ${name}/ in ffu ${id}`;
  const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'ffu-slot-target', verdict, why });
  if (!ctx?.procs) return row('keep', `${what}: the running processes could not be read to see that nothing uses it`);
  const user = ctx.procs.find((c) => mentions(c, dir));
  if (user) return row('keep', `${what}: a running process names ${name} (${user.slice(0, 160)})`);
  if (ctx.places) {
    const pl = await ctx.places().catch(() => undefined);
    if (!pl) return row('keep', `${what}: the processes' executables and working folders could not be read`);
    const roots = [...new Set([dir, real(dir)])];
    const hit = pl.find((x) => (x.exe && roots.some((r) => within(x.exe!, r))) || (x.cwd && roots.some((r) => within(x.cwd!, r))));
    if (hit) return row('keep', `${what}: process ${hit.pid} runs from or works in ${name}`);
  }
  const settle = INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes;
  const last = await newestTopWrite(dir);
  if (!last) return row('keep', `${what}: its write times could not be read`);
  if (last > now - settle * 60_000) return row('keep', `${what}: written ${agoMin(now - last)} ago, within the ${settle} min settle time`);
  if (goneSlotTargetFresh(dir, now, settle * 60_000)) return row('keep', `${what}: renamed within the ${settle} min settle time (its delete may still run)`);
  const inside = norm(p) === norm(dir) ? '' : `inside ${what}: `;
  return row('delete', `${inside}${what}: no running process uses ${name} itself and nothing in it was written for ${settle} min (w10361)`);
}

/**
 * w9542: another cargo target at the top of an ffu slot (<slot>/<name> with cargo's CACHEDIR.TAG, not target/ or the
 * checkout): a worker's own CARGO_TARGET_DIR, such as m5's ffu-sandboxes/slot4/target-mine (11.4 GB, last written
 * 2026-12-05), which `check` called "ffu slot4's checkout or own files: never deleted". The slot's own target/ is the warm
 * one `ffu-slot take` hands over; this one is a second copy. DELETE once nothing in it was written for idleCacheHours (24 h)
 * and no running process names the slot (a build, a test binary, a shell in its checkout), whoever holds the slot: a target a
 * day cold is no warm cache, and the next build that points there rebuilds it. Kept while the processes cannot be read.
 */
async function otherSlotTargetRow(p: string, id: string, slot: string, name: string, now: number, ctx?: SlotContext): Promise<FolderRow> {
  const dir = path.join(slot, name);
  const what = `the extra cargo target ${name}/ in ffu ${id} (a CARGO_TARGET_DIR other than the slot's target/)`;
  const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'ffu-slot-target', verdict, why });
  if (!ctx?.procs) return row('keep', `${what}: the running processes could not be read to see that nothing builds in or runs from the slot`);
  const user = ctx.procs.find((c) => mentions(c, slot));
  if (user) return row('keep', `${what}: a running process names the slot (${user.slice(0, 160)})`);
  const idleH = INSTALL_LEFTOVER_DEFAULTS.idleCacheHours;
  const last = await newestTopWrite(dir);
  if (last > now - idleH * 3_600_000) return row('keep', `${what}: written ${agoMin(now - last)} ago, within idleCacheHours (${idleH} h): it may be a warm cache in use`);
  const inside = norm(p) === norm(dir) ? '' : `inside ${what}: `;
  return row('delete', `${inside}${what}: no running process names the slot and nothing in it was written for ${now - last >= 172_800_000 ? `${Math.floor((now - last) / 86_400_000)} days` : agoMin(now - last)}, over idleCacheHours (${idleH} h); the slot's own target/ stays warm, and a build that points here again rebuilds it (w9542)`);
}

/** w9542: how long a ParrelSync clone's Library waits unwritten before the clone is a candidate. */
export const PARREL_CLONE_IDLE_DAYS = 7;

/**
 * w9542: a ParrelSync clone of a sandbox (`<sandbox>_clone_<n>` beside it, with ParrelSync's `.clone` marker; Assets,
 * Packages and ProjectSettings are links into the sandbox, so its own bulk is Library), or undefined for any other path.
 * m5's sandboxes/slot2_clone_0 held 24 GB, untouched since 2026-11-26, and `check` called it "not a place with an owner in
 * the ledger". Paired determinism audits open such a clone (the game repo's determinism-audit; machine/unityMcp.ts CLONE)
 * and make it again when it is gone. DELETE when its Library was not written for PARREL_CLONE_IDLE_DAYS, no editor or build
 * has it open (Temp/UnityLockfile) and no Unity process names it or process works in it (projectHolder): the whole clone
 * when no worker is in its sandbox, else only its Library (rebuildable; a worker in the sandbox may open the clone again).
 */
export async function judgeParrelClonePath(p: string, f: CleanupFacts, now: number, ctx?: SlotContext): Promise<FolderRow | undefined> {
  if (factsProblem(f, now) || !f.root) return undefined;
  for (const sb of f.sandboxes) {
    const m = new RegExp(`^${escapeRe(norm(sb.path))}_clone_(\\d+)(?:/(.*))?$`).exec(norm(p));
    if (!m) continue;
    const clone = `${sb.path}_clone_${m[1]}`;
    const rel = m[2] ? m[2].split('/') : [];
    const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'parrel-clone', verdict, why });
    const what = `ParrelSync clone ${path.basename(clone)} of sandbox ${sb.id}`;
    if (sb.kept) return row('keep', `the ${what}: ${sb.kept}`);
    if (!fs.existsSync(path.join(clone, '.clone'))) return row('keep', `${path.basename(clone)} has no ParrelSync .clone marker: not provably a clone of ${sb.id}`);
    if (rel.length && rel[0] !== 'library') return row('keep', `the ${what}'s own files: only the clone whole or its Library is a candidate`);
    const idleMs = PARREL_CLONE_IDLE_DAYS * 86_400_000;
    // An editor killed or crashed leaves Temp/UnityLockfile behind (m5's slot2_clone_0: Temp untouched since 2026-11-26,
    // no process names it or holds the file): a lock whose Temp was not written for the idle days is not an open editor.
    const tempLast = projectOpen(clone) ? await newestTopWrite(path.join(clone, 'Temp')) : 0;
    if (tempLast > now - idleMs) return row('keep', `an editor or a batchmode build has the ${what} open (Temp/UnityLockfile, Temp written ${agoMin(now - tempLast)} ago)`);
    if (!ctx?.procs) return row('keep', `the running processes could not be read to see that no editor uses the ${what}`);
    const holder = await projectHolder(clone, ctx);
    if (holder) return row('keep', `the ${what} is held open: ${holder}`);
    const last = await newestTopWrite(path.join(clone, 'Library'));
    if (last > now - idleMs) return row('keep', `the ${what}: its Library was written ${agoMin(now - last)} ago, within ${PARREL_CLONE_IDLE_DAYS} days (a paired run may use it again)`);
    const idle = `its Library was not written for ${Math.floor((now - last) / 86_400_000)} days (over ${PARREL_CLONE_IDLE_DAYS}), no editor or build has it open and no Unity process names it`;
    const sandbox = judgeSandbox(sb.id, f);
    if (!rel.length && sandbox.verdict === 'keep') return row('keep', `the ${what} as a whole: ${sb.id} is in use (${sandbox.why}); only its Library is a candidate`);
    if (!rel.length) return row('delete', `the ${what}: ${idle}, and no worker is in ${sb.id}; a paired run makes the clone again (w9542)`);
    const inside = rel.length > 1 ? 'inside ' : '';
    return row('delete', `${inside}the ${what}'s Library: ${idle}; Unity rebuilds it when the clone is opened again (w9542)`);
  }
  return undefined;
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** w9542: how old a sandbox's cicd/builds output must be before it is a candidate. */
export const CICD_BUILD_DAYS = 7;

/**
 * w9542: a local release lane's output in a sandbox (<sandbox>/cicd/builds/<build> and the cicd/build-*.log beside it), or
 * undefined for any other path. m5's sandboxes/slot1/cicd/builds held three Mac players from 2026-10-07 (6.8 GB), git-ignored,
 * and `check` said "a sandbox's own files". The lane's other files there (release-lane.json, the .vdf scripts, release-notes)
 * stay. DELETE when nothing in it was written for CICD_BUILD_DAYS and no running process names it (an upload from it); a
 * newer one is a build the lane may still upload, KEEP whoever is in the sandbox. The git check after (withGitCheck) keeps
 * it if the sandbox's repo does not ignore it and holds work.
 */
export async function judgeSandboxCicdPath(p: string, f: CleanupFacts, now: number, ctx?: SlotContext): Promise<FolderRow | undefined> {
  if (factsProblem(f, now) || !f.root) return undefined;
  for (const sb of f.sandboxes) {
    if (!within(p, sb.path)) continue;
    const rel = norm(p).slice(norm(sb.path).length + 1).split('/');
    if (rel[0] !== 'cicd') return undefined;
    const build = rel[1] === 'builds' && rel.length >= 3;
    const log = rel.length === 2 && /^build-.*\.log$/.test(rel[1] ?? '');
    if (!build && !log) return undefined;
    const top = path.join(sb.path, ...path.relative(sb.path, p).split(/[\\/]/).slice(0, build ? 3 : 2));
    const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'sandbox-output', verdict, why });
    const what = `${sb.id}'s local release lane output (cicd/${build ? `builds/${path.basename(top)}` : path.basename(top)})`;
    if (sb.kept) return row('keep', `${what}: ${sb.kept}`);
    if (!ctx?.procs) return row('keep', `${what}: the running processes could not be read to see that nothing uploads from it`);
    const user = ctx.procs.find((c) => mentions(c, top));
    if (user) return row('keep', `${what}: a running process names it (${user.slice(0, 160)})`);
    const last = await newestTopWrite(top);
    const daysMs = CICD_BUILD_DAYS * 86_400_000;
    if (last > now - daysMs) return row('keep', `${what}: written ${agoMin(now - last)} ago, within ${CICD_BUILD_DAYS} days (the lane may still upload it)`);
    return row('delete', `${norm(p) === norm(top) ? '' : 'inside '}${what}: nothing in it was written for ${Math.floor((now - last) / 86_400_000)} days (over ${CICD_BUILD_DAYS}) and no running process names it (w9542)`);
  }
  return undefined;
}

/**
 * A stale entry of an idle sandbox's Unity Library caches (<sandbox>/Library/BurstCache, BuildCache), judged as the daemon's
 * trim judges it (cacheTrim.ts staleCacheEntries: superseded Burst player builds and old BuildCache folders; the newest builds,
 * JIT, Artifacts, Bee and the rest stay), or undefined for a path outside them (w5240: biscuit's slot1 and slot2 held 24 and
 * 25 GB of BurstCache that no clean-up row reached). Kept: a sandbox a worker is in or waits on, one with an editor or a
 * batchmode build open (Temp/UnityLockfile), one a Unity process names or a process works inside (projectHolder, w9081: not any
 * command line that merely names its path), and everything the trim keeps. Never the cache whole:
 * a cold Unity start is slow (lothsahn, 2026-11-01).
 */
export async function judgeSandboxLibraryPath(p: string, f: CleanupFacts, ctx?: SlotContext, now = Date.now()): Promise<FolderRow | undefined> {
  if (!f.root) return undefined;
  for (const sb of f.sandboxes) {
    if (!within(p, sb.path)) continue;
    const rel = norm(p).slice(norm(sb.path).length + 1).split('/');
    if (rel[0] !== 'library' || !LIBRARY_CACHES.some((c) => c.toLowerCase() === rel[1])) return undefined;
    const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'sandbox-library', verdict, why });
    const owner = judgeSandbox(sb.id, f);
    if (owner.verdict === 'keep') return row('keep', owner.why);
    if (projectOpen(sb.path)) return row('keep', `an editor or a batchmode build has ${sb.id}'s project open (Temp/UnityLockfile)`);
    if (!ctx?.procs) return row('keep', 'the running processes could not be read to see that nothing builds in the sandbox');
    const holder = await projectHolder(sb.path, ctx);
    if (holder) return row('keep', `${sb.id}'s project is held open: ${holder}`);
    if (rel.length < 3) return row('keep', `${sb.id}'s Library/${rel[1]} as a whole: a cold Unity start is slow, only its stale entries are candidates`);
    const { hit, inside } = staleHit(p, await memoStale('sandbox', sb.path, now, () => sandboxLibraryStale(sb.path)));
    if (inside) return row('keep', insideEntryWhy(inside));
    if (!hit) return row('keep', `not stale: the newest Burst player builds, JIT bundles loaded within ${JIT_IDLE_DAYS_TEXT}, the manifests and the newest BuildCache folders stay (cacheTrim.ts)`);
    return row('delete', `a stale entry of ${sb.id}'s Library/${rel[1]}: ${hit.why}; no worker is in the sandbox, no editor or build has it open (rebuildable, w5240)`);
  }
  return undefined;
}

const JIT_IDLE_DAYS_TEXT = '14 days';

/**
 * A Unity editor, a batchmode build or one of the editor's own helpers (the Bee build backend, the shader compiler, the IL
 * post-processing runner, Burst's bcl): the program a command line starts, or a -projectPath / -batchmode flag (w9081).
 */
const UNITY_PROC = /(?:^["']?|[\\/])(?:unity|bee_backend|unityshadercompiler|unity\.ilpp\.runner|bcl)(?:\.exe|\.dll)?(?:["'\s]|$)|\s-(?:projectpath|batchmode)(?:\s|$)/i;

/**
 * What holds a sandbox's project open, or undefined (w9081): a Unity editor, batchmode build or editor helper whose command
 * line names the sandbox, or a process whose working folder is inside it (where the system gives one: not on Windows). Not any
 * command line that merely names the sandbox's path: on biscuit (w9073, 2026-12-12) a worker in sandbox agent12 ran
 * `scripts/bench/bench_queue.py` from sandboxes/slot1 for hours and kept slot1's 20.7 GB of idle JIT libraries, and even a
 * `git status` or the cleaning worker's own `du` of the path did. A Unity process without its project on the command line
 * still leaves Temp/UnityLockfile, checked before this.
 */
export async function projectHolder(project: string, ctx: Pick<SlotContext, 'procs' | 'procList' | 'places'>): Promise<string | undefined> {
  const unity = (ctx.procs ?? []).find((c) => UNITY_PROC.test(c) && mentions(c, project));
  if (unity) return `a Unity process names it (${unity.slice(0, 160)})`;
  if (!ctx.places) return undefined;
  const places = await ctx.places().catch(() => undefined);
  if (!places) return "the processes' working folders could not be read to see that none works in it";
  const roots = [...new Set([project, real(project)])];
  const cwd = places.find((x) => x.cwd && roots.some((r) => within(x.cwd!, r)));
  if (!cwd) return undefined;
  const cmd = ctx.procList?.find((p) => p.pid === cwd.pid)?.cmd;
  return `a process works inside it (pid ${cwd.pid}, working folder ${cwd.cwd}${cmd ? `: ${cmd.slice(0, 120)}` : ''})`;
}

/** An idle sandbox's stale Library cache entries: the daemon trim's (staleCacheEntries) and JIT bundles idle 14 days (w5280). */
async function sandboxLibraryStale(project: string): Promise<StaleEntry[]> {
  return [...(await staleCacheEntries(project)).stale, ...(await idleJitEntries(project))];
}

/**
 * One scan of a project's Library caches per clock reading (w5309). planFolders judges every candidate row with its own `now`,
 * and each row of a Library judged its cache again: on m5 the 90 GB seed was walked once per row, `folders` ran for minutes,
 * and its later rows (all 451 BuildCache folders, listed after the Burst builds) outlived the facts. A `check` or `remove`
 * reads the clock afresh, so it scans afresh.
 */
const staleMemo = new Map<string, Promise<StaleEntry[]>>();
function memoStale(kind: string, project: string, now: number, scan: () => Promise<StaleEntry[]>): Promise<StaleEntry[]> {
  const key = `${kind}|${norm(project)}|${now}`;
  let hit = staleMemo.get(key);
  if (!hit) {
    if (staleMemo.size > 64) staleMemo.clear();
    hit = scan();
    staleMemo.set(key, hit);
    hit.catch(() => staleMemo.delete(key));
  }
  return hit;
}

const isBuildCacheEntry = (p: string) => norm(p).includes('/library/buildcache/');

/**
 * The stale entry `p` is (hit), or the BuildCache entry it lies inside (inside). A BuildCache entry goes whole or not at all
 * (w5309): its .info names its files, and one file of it gone fails the next build in ArchiveAndCompressBundles ("Could not
 * find file '...\Library\BuildCache\...'", w1211). A file inside a stale Burst entry (a JIT bundle's dSYM) goes with it.
 */
function staleHit(p: string, stale: StaleEntry[]): { hit?: StaleEntry; inside?: StaleEntry } {
  const exact = stale.find((e) => norm(p) === norm(e.path));
  if (exact) return { hit: exact };
  const outer = stale.find((e) => within(p, e.path));
  if (!outer) return {};
  return isBuildCacheEntry(outer.path) ? { inside: outer } : { hit: outer };
}

const seedStale = (seed: string) => async () => (await staleCacheEntries(path.dirname(seed))).stale;

const insideEntryWhy = (e: StaleEntry) => `part of a stale BuildCache entry (${e.path}): only the whole entry goes, since a build fails on an entry missing one of its files (w1211, w5309)`;

/** w8391: why a stale seed entry is no DELETE row where the daemon trims the seed itself (CleanupFacts.seedTrim). */
export const SEED_TRIM_WHY =
  "the daemon's clean-up pass trims the Library seed's stale cache entries itself (w8391): the shared lock keeps the seed read-only to workers on every OS (w5615), so `ff-leftovers remove` would fail with EPERM; on a disk clean-up request of this machine, mcp__machine__machine_cleanup runs that pass now";

/** The pool's Library seed when ff-leftovers may judge it (w5280): inside the install folder, not a sandbox's, not a project's own Library. */
export function seedLibrary(f: CleanupFacts): string | undefined {
  // The pool's setting, else the install's own seed/Library (w5280: m5's pool names no seed since the portal record lost it,
  // yet <root>/seed/Library held 90 GB nobody seeds from; the same stale-entry rule is only safer on a copy nothing reads).
  const fallback = f.root ? path.join(f.root, 'seed', 'Library') : undefined;
  const seed = f.librarySeed || (fallback && fs.existsSync(fallback) ? fallback : undefined);
  if (!seed || !f.root || !within(seed, f.root) || path.basename(seed).toLowerCase() !== 'library') return undefined;
  if (f.sandboxes.some((sb) => within(seed, sb.path) || norm(seed) === norm(sb.path))) return undefined;
  const project = path.dirname(seed);
  if (['.git', 'Assets', 'ProjectSettings'].some((n) => fs.existsSync(path.join(project, n)))) return undefined;
  return seed;
}

/**
 * A stale entry of the pool's Library seed (<root>/seed/Library on m5, the warm Library every new sandbox is cloned from and an
 * idle one is cloned from again, machine/sandboxes.ts librarySource and reseedIdle), judged by the daemon trim's rules
 * (staleCacheEntries: superseded Burst player builds, BuildCache folders older than the newest build past 2 GB), or undefined
 * for a path outside it (w5280: m5's seed held 90 GB, 28.5 GB of it such entries, and no row reached it). Its JIT stays: nothing
 * loads the seed, so access times say nothing there, and all 1,589 of its bundles were in a sandbox read within 14 days
 * (measured 2026-11-23). Kept while any process names the seed (a sandbox being cloned from it: copyTree runs `cp` or
 * robocopy with the seed's path), and the caches whole.
 */
export async function judgeSeedLibraryPath(p: string, f: CleanupFacts, ctx?: SlotContext, now = Date.now()): Promise<FolderRow | undefined> {
  const seed = seedLibrary(f);
  // `now`, not the wall clock (w5309): planFolders judges on its own clock; on the wall clock its later seed rows found the facts
  // over 5 min old, fell through to judgePath (on planFolders' clock) and came out "not a place with an owner in the ledger".
  if (!seed || !within(p, seed) || factsProblem(f, now)) return undefined;
  const rel = norm(p).slice(norm(seed).length + 1).split('/');
  if (!LIBRARY_CACHES.some((c) => c.toLowerCase() === rel[0])) return undefined;
  const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'seed-library', verdict, why });
  if (!ctx?.procs) return row('keep', 'the running processes could not be read to see that no sandbox is being cloned from the Library seed');
  const user = ctx.procs.find((c) => mentions(c, seed));
  if (user) return row('keep', `a running process names the Library seed (${user.slice(0, 160)}): a sandbox may be cloned from it now`);
  if (rel.length < 2) return row('keep', `the Library seed's ${rel[0]} as a whole: a sandbox cloned from a cold seed starts cold, only its stale entries are candidates`);
  if (rel[0] === 'burstcache' && rel[1] === 'jit') return row('keep', "the Library seed's JIT: nothing loads the seed, so its access times say nothing; every seed bundle was in use in a sandbox (w5280)");
  const { hit, inside } = staleHit(p, await memoStale('seed', seed, now, seedStale(seed)));
  if (inside) return row('keep', insideEntryWhy(inside));
  if (!hit) return row('keep', 'not stale: the newest Burst player builds, the manifests and the newest BuildCache folders stay (cacheTrim.ts)');
  if (f.seedTrim) return row('keep', `${SEED_TRIM_WHY} (it is a stale entry: ${hit.why})`);
  return row('delete', `a stale entry of the Library seed's ${path.relative(seed, p).split(/[\\/]/)[0]}: ${hit.why}; no process names the seed (rebuildable, w5280)`);
}

/**
 * An FFU self-hosted runner's job folder (<root>/ffu-runners/<runner>/_work/<entry>), judged as the daemon's rule
 * ffu-runner-work judges it (installLeftovers.ts, w3502), or undefined for a path outside the runners. Before w5235 `check`
 * called them "not a place with an owner in the ledger": on biscuit (w5233) ffu-biscuit-2's _work held 25 GB (16 GB
 * ffu/ffu/target, 7.4 GB ffu/ffu/fuzz/target) with no Runner.Worker running, and the clean-up could not take it between two
 * daemon passes. A runner keeps nothing in _work between jobs that a job does not make again: actions/checkout clones a
 * missing workspace, the runner writes _temp and _PipelineMapping afresh, and cargo rebuilds a missing target (a cold build
 * costs minutes, the price of the space). Its tool cache (_tool) and action downloads (_actions) stay, as the daemon keeps
 * them; so do bin/, _diag/ and the runner's settings. Nothing goes while the runner runs a job (runnerJobWhy: its
 * Runner.Worker, a process run from its _work, a listener just handed a job) or within the settle time of a write. And
 * since w8691 the row is DELETE only while free space is below the critical line (CleanupFacts.criticalFreeGB): above it
 * the workspace stays warm and only the stale units of its cargo targets go (the daemon's rule ffu-runner-target).
 */
export async function judgeRunnerWorkPath(p: string, f: CleanupFacts, now: number, ctx?: SlotContext): Promise<FolderRow | undefined> {
  if (factsProblem(f, now) || !f.root) return undefined;
  const base = path.join(f.root, 'ffu-runners');
  if (!within(p, base) || norm(p) === norm(base)) return undefined;
  const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'ffu-runner-work', verdict, why });
  // Names as written on disk (norm lowercases them), for the reasons a person reads.
  const rel = path.relative(base, p).split(/[\\/]+/);
  const name = rel[0]!;
  if (rel[1]?.toLowerCase() !== '_work' || rel.length < 3) return row('keep', `FFU runner ${name}'s own files (bin, _diag, its settings, the _work folder itself): only a job folder inside _work is a candidate`);
  if (RUNNER_KEPT.test(rel[2]!)) return row('keep', `FFU runner ${name}'s ${rel[2]} (its tool cache or action downloads): kept, as the daemon's rule ffu-runner-work keeps them`);
  const runner = path.join(base, name);
  // w10361: an individual entry inside `_work/_temp/<entry>` can be judged even while Runner.Worker runs a job, as long as
  // it predates the current job and nothing uses it. Kept as a daemon-owned rule while runnerTempMode is warn-first so
  // `ff-leftovers remove` never bypasses daemon.json runnerTempMode ("warn"/"off").
  if (rel[2]!.toLowerCase() === '_temp' && rel.length >= 4) {
    const tempDir = path.join(runner, '_work', rel[2]!);
    const tempEntry = path.join(tempDir, rel[3]!);
    const what = `FFU runner ${name}'s _work/_temp entry (${rel[3]})`;
    if (isLink(tempDir) || isLink(tempEntry)) return row('keep', `${what}: a link or junction is never removed`);
    if (RUNNER_TEMP_INTERNAL.test(rel[3]!)) return row('keep', `${what}: runner internal folder kept`);
    if (!ctx?.procList || !ctx.procs) return row('keep', `${what}: the running processes could not be read, so a running job cannot be ruled out`);
    const minAge = f.low ? INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes * 60_000 : RUNNER_TEMP_IDLE_AGE_MS;
    const cut = runnerTempCutoff(runner, ctx.procList, now, minAge, ctx.runnerLog);
    if ('skip' in cut) return row('keep', `${what}: ${cut.skip}`);
    const user = ctx.procs.find((c) => mentions(c, tempEntry));
    if (user) return row('keep', `${what}: a running process names it (${user.slice(0, 160)})`);
    if (ctx.places) {
      const pl = await ctx.places().catch(() => undefined);
      if (!pl) return row('keep', `${what}: the processes' executables and working folders could not be read`);
      const roots = [...new Set([tempEntry, real(tempEntry)])];
      const hit = pl.find((x) => (x.exe && roots.some((r) => within(x.exe!, r))) || (x.cwd && roots.some((r) => within(x.cwd!, r))));
      if (hit) return row('keep', `${what}: process ${hit.pid} runs from or works in it`);
    }
    const newest = await newestTopWrite(tempEntry);
    if (!newest || newest > cut.cutoff) return row('keep', `${what}: written ${newest ? `${agoMin(now - newest)} ago` : 'at an unknown time'}, does not predate the current job or settle time`);
    const inside = norm(p) === norm(tempEntry) ? '' : `inside ${what}: `;
    return row('keep', `${inside}${what}, untouched for ${agoMin(now - newest)}${cut.busy && cut.jobStart !== undefined ? ` (predates current job started ${new Date(cut.jobStart).toISOString()})` : ', no job running'}, and no process uses it; managed by the daemon's rule ffu-runner-temp (daemon.json runnerTempMode, w10361)`);
  }
  const entry = path.join(runner, '_work', rel[2]!);
  const what = `FFU runner ${name}'s job folder (${rel[2]})`;
  if (!ctx?.procList) return row('keep', `${what}: the running processes could not be read, so a running job cannot be ruled out`);
  const busy = runnerJobWhy(runner, ctx.procList, now, ctx.runnerLog);
  if (busy) return row('keep', `${what}: ${busy}`);
  const settle = INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes;
  const newest = await newestTopWrite(entry);
  if (newest > now - settle * 60_000) return row('keep', `${what}: written ${agoMin(now - newest)} ago, within the ${settle} min settle time (a job may have just ended or begun)`);
  const inside = norm(p) === norm(entry) ? '' : `inside ${what}: `;
  // w8691 (lothsahn, 2026-12-06: "Prune only stale build parts; delete the whole workspace only when critical."): the
  // job folder is a DELETE row only below the pool's critical line, measured now. Above it the workspace stays warm (on
  // LothDesktop a wiped one cost 115 to 140 s of checkout and a cold build of up to 1815 s, w8507) and the daemon prunes
  // its cargo targets' stale units (rule ffu-runner-target at runnerLowKeepHours, installLeftovers.ts).
  const idle = `no job running on the runner (no Runner.Worker, no process from its _work, its listener not handed a job) and nothing in it written for ${settle} min`;
  const line = f.criticalFreeGB;
  const free = line === undefined ? undefined : await (ctx.freeBytes ?? (async (q: string) => (await volumeStat(q))?.free))(entry).catch(() => undefined);
  const gb = (b: number) => (b / 2 ** 30).toFixed(1);
  if (line === undefined || free === undefined || free >= line * 2 ** 30) {
    const disk = line === undefined ? "the pool's critical line (disk_critical_gb) is not known here" : free === undefined ? `free space could not be read against the critical line (${line} GB)` : `${gb(free)} GB free, not below the critical line (${line} GB)`;
    return row('keep', `${inside}${what}, ${idle}, but the disk is not shown critically low (${disk}): ff-leftovers lists the whole job folder only below that line, so the next job keeps its checkout and warm build (w8691). Above it the daemon's rule ffu-runner-target prunes the stale units of its cargo targets (those no workspace build of the last ${INSTALL_LEFTOVER_DEFAULTS.runnerLowKeepHours} h uses, in a low or machine_cleanup pass): ${runnerWorkRoute()}`);
  }
  return row('delete', `${inside}${what}, ${idle}, and the disk is critically low (${gb(free)} GB free, below the critical line of ${line} GB); the next job checks out and builds again (rule ffu-runner-work, w3502, w8691)${(ctx.platform ?? process.platform) === 'win32' ? `. A fenced worker cannot delete it on Windows (the runners' Medium integrity label): ${runnerWorkRoute()}` : ''}`);
}

/** Why a player past its wait is KEEP while the daemon's own pass does not take it, by the mode the daemon says (w11176). */
const PLAYER_CACHE_NOT_ON = {
  none: "This computer's daemon does not say whether its own pass takes such a player, so it is not yours to delete",
  off: "The daemon's own pass does not judge players by this rule (daemon.json playerCacheMode off): only its older one, beyond the newest 8, takes any",
  warn: "The daemon's own pass only lists such a player so far (daemon.json playerCacheMode or staleOutput is not on); its older rule still takes what is beyond the newest 8",
} as const;

/**
 * A cached player (<root>/player-cache/<40 hex>-<os>[-burstN], the game repo's scripts/nightly/player_cache.py), or undefined
 * for a path outside the cache. Before w5235 every entry was "not a place with an owner in the ledger": biscuit's 11 GB of
 * eight Linux players (w5233) could only go through player_cache.py's own eviction, which runs after a build and stops at its
 * 8-entry cap. w11176: the verdict is playerCacheRule.ts's, the same one the daemon's pass takes (installLeftovers.ts,
 * player-cache-old), with the same waits; DELETE only where that pass takes it too (daemon.json playerCacheMode "on").
 */
export async function judgePlayerCachePath(p: string, f: CleanupFacts, now: number, ctx?: SlotContext): Promise<FolderRow | undefined> {
  if (factsProblem(f, now) || !f.root) return undefined;
  const base = path.join(f.root, 'player-cache');
  if (!within(p, base) || norm(p) === norm(base)) return undefined;
  const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'player-cache', verdict, why });
  const rel = norm(p).slice(norm(base).length + 1).split('/');
  const key = path.basename(path.join(base, rel[0]!));
  if (!PLAYER_CACHE_ENTRY.test(key)) return row('keep', "the player cache's own files (cache.log, an entry's .lock or .pins): only a cached player's folder is a candidate");
  if (rel.length > 1) return row('keep', `inside cached player ${key}: remove the entry itself (${path.join(base, key)}), never part of a player`);
  const what = `cached player ${key}`;
  const procs = ctx?.procs;
  // An empty list too, as the daemon's side: a Mac where `ps` may not run gives none.
  if (!ctx || !procs?.length) return row('keep', `${what}: the running processes could not be read to see that nothing builds or plays it`);
  const [v] = await judgePlayerCache(
    {
      root: f.root,
      now,
      low: !!f.low,
      naming: async (at, text) => procs.find((c) => (text ? c.toLowerCase().includes(text) : mentions(c, at))),
      places: ctx.allPlaces ?? ctx.places ?? (async () => []),
      alive: ctx.alive,
      sessions: [...f.live, ...f.resumable, ...Object.keys(f.owners ?? {}), ...(ctx.hosts ?? []), ...(ctx.self ? [ctx.self] : [])],
      slotUse: (slot) => {
        const s = judgePlayerSlot(slot, ctx, now);
        return s.verdict === 'keep' && s.why !== EMPTY_SLOT_WHY ? s.why : undefined;
      },
    },
    key,
  );
  if (!v) return row('keep', `${what}: not a folder of its own (a link, or gone)`);
  if (v.verdict === 'keep') return row('keep', `${what}: ${v.why}`);
  if (f.playerCacheMode !== 'on') return row('keep', `${what}: ${v.why}. ${PLAYER_CACHE_NOT_ON[f.playerCacheMode ?? 'none']} (w11176)`);
  return row('delete', `${what}: ${v.why}. An idle player slot filled from it keeps its hard-linked files until that slot is emptied too`);
}

/** w8594: as slotCaches.ts DEAD_MS: the dead-cache rule's idle time, checked again here at the verdict. */
export const DEAD_SLOT_CACHE_MS = 2 * 3600_000;

/**
 * w8594: the row for <root>/cache/slots/<id> when the daemon's rule named it dead (CleanupFacts.deadSlotCaches); undefined
 * leaves it to the shared caches' KEEP. Always KEEP: the daemon removes it (under "on"), merging what it downloaded back into
 * the seeds first. It says whether it is still dead here: a link, or anything in it (two levels down, as the daemon reads it;
 * an entry that cannot be read counts as written now) changed within DEAD_SLOT_CACHE_MS, is not.
 */
function deadSlotCacheWhy(id: string, f: CleanupFacts, dir: string, now: number): Pick<FolderRow, 'verdict' | 'why'> | undefined {
  if (!f.deadSlotCaches?.some((d) => d.toLowerCase() === id.toLowerCase())) return undefined;
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dir);
  } catch {
    return undefined;
  }
  if (!st.isDirectory()) return { verdict: 'keep', why: 'a slot cache that is a link or not a folder: never removed' };
  let newest = st.mtimeMs;
  const look = (d: string, depth: number) => {
    let es: fs.Dirent[];
    try {
      es = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      newest = now;
      return;
    }
    for (const e of es) {
      const q = path.join(d, e.name);
      try {
        newest = Math.max(newest, fs.lstatSync(q).mtimeMs);
      } catch {
        newest = now;
        continue;
      }
      if (depth > 1 && e.isDirectory()) look(q, depth - 1);
    }
  };
  look(dir, 2);
  if (now - newest < DEAD_SLOT_CACHE_MS) return { verdict: 'keep', why: `slot cache of ${id}: written ${agoMin(now - newest)} ago, within the ${DEAD_SLOT_CACHE_MS / 3600_000} h the dead-cache rule waits (a worker may have started there)` };
  const by = f.deadSlotCacheMode === 'on'
    ? 'the daemon removes it at its next slot-cache tick (daemon.json deadSlotCacheMode "on"), merging what it downloaded back into the seeds first'
    : 'the daemon would remove it under daemon.json deadSlotCacheMode "on" (it is "warn": logged only)';
  return { verdict: 'keep', why: `dead slot cache of ${id} (w8594): no worker runs or waits in that light folder, which is idle or gone, and nothing in it changed for ${agoMin(now - newest)}; ${by}, never a worker's delete. An agent that starts there later gets a fresh clone of the seeds` };
}

/** The agents' temp roots the facts name: the workers' and, once w5862's switch is on, Medium agents' own (w5869). */
const tempRootsOf = (f: CleanupFacts): string[] => [f.tempRoot, f.mediumTempRoot].filter((t): t is string => !!t);

/** The verdict for one path, wherever it is. */
export function judgePath(p: string, f: CleanupFacts, now = Date.now(), slots?: SlotContext): FolderRow {
  const row = (kind: FolderRow['kind'], r: Pick<FolderRow, 'verdict' | 'why'>): FolderRow => ({ path: p, kind, ...r });
  const bad = factsProblem(f, now);
  if (bad) return row('other', { verdict: 'keep', why: bad });
  const root = f.root!;
  if (!within(p, root) || norm(p) === norm(root)) return row('other', { verdict: 'keep', why: OUTSIDE_ROOT_WHY });
  const temp = tempRootsOf(f).find((t) => within(p, t) && norm(p) !== norm(t));
  if (temp) {
    const first = norm(p).slice(norm(temp).length + 1).split('/')[0]!;
    const sid = sessionOfDir(first);
    if (sid) {
      const r = judgeSession(sid, f);
      const seen = r.verdict === 'delete' ? sessionSeen(sid, path.join(temp, first), f, slots) : undefined;
      return row('session-temp', seen ? { verdict: 'keep', why: seen } : r);
    }
    return row('other', { verdict: 'keep', why: 'not a worker temp folder (ffa-<session>)' });
  }
  for (const sb of f.sandboxes) {
    if (!within(p, sb.path)) continue;
    const rel = norm(p).slice(norm(sb.path).length + 1).split('/');
    if (['builds', '.nightly-builds'].includes(rel[0] ?? '') && rel.length >= 2) return row('sandbox-output', judgeSandbox(sb.id, f));
    return row('other', { verdict: 'keep', why: "a sandbox's own files (only its Builds/ and .nightly-builds/ output, cicd/builds/ and cicd/build-*.log, and stale Library cache entries are candidates)" });
  }
  const rel = norm(p).slice(norm(root).length + 1).split('/');
  if (rel[0] === 'scratch' && rel.length >= 2) return row('scratch', judgeNamed(rel[1]!, f, now));
  if (rel[0] === 'players' && rel.length >= 2 && isSlotDir(rel[1]!, f)) return row('player-slot', judgePlayerSlot(path.join(root, 'players', rel[1]!), slots, now));
  if (rel[0] === 'timing') return row('other', { verdict: 'keep', why: judgeTiming(f) });
  // w8594: a dead slot cache the daemon's rule named (deadSlotCaches); every other slot cache stays below.
  if (rel[0] === 'cache' && rel[1] === 'slots' && rel.length === 3) {
    const dead = deadSlotCacheWhy(path.basename(p), f, p, now);
    if (dead) return row('slot-cache', dead);
  }
  // w5281: the machine's shared caches (the uv cache, the determinism audits): the daemon prunes them itself.
  if (rel[0] === 'cache') return row('other', { verdict: 'keep', why: "the machine's shared caches (uv, determinism audits): the daemon prunes uv's daily (uv cache prune), the game keeps its audits to 40 runs and 10 GB" });
  const named = rel.find((seg) => requestIdsIn(seg).length);
  if (named) return row('named', judgeNamed(named, f, now));
  return row('other', { verdict: 'keep', why: 'not a place with an owner in the ledger' });
}

const entries = (dir: string) => {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
};

/** Folders never looked into for repos: a clone's own .git, and the big trees a repo is never inside. */
const NO_LOOK = /^(\.git|node_modules|library)$/i;
/** How far below a folder its repos are looked for: the portal's sweeps look one level down; a worker's legs nest deeper. */
const REPO_DEPTH = 3;

export interface RepoAt {
  repo: string;
  /** The repo holds `p` (p is inside its work tree), rather than `p` holding the repo. */
  around: boolean;
}

/** The git repos (or worktrees: .git may be a file) at `p`, below it to REPO_DEPTH, and the one it is inside, up to `root`. */
export function reposAround(p: string, root: string): RepoAt[] {
  const out: RepoAt[] = [];
  const isRepo = (d: string) => fs.existsSync(path.join(d, '.git'));
  for (let d = path.dirname(p); within(d, root) && norm(d) !== norm(root) && path.dirname(d) !== d; d = path.dirname(d)) {
    if (isRepo(d)) {
      out.push({ repo: d, around: true });
      break;
    }
  }
  const down = (d: string, depth: number) => {
    if (isRepo(d)) {
      out.push({ repo: d, around: false }); // its nested repos are its submodules: its own status covers them
      return;
    }
    if (depth >= REPO_DEPTH) return;
    for (const e of entries(d)) if (e.isDirectory() && !e.isSymbolicLink() && !NO_LOOK.test(e.name)) down(path.join(d, e.name), depth + 1);
  };
  down(p, 0);
  return out;
}

/** Git ignores `p` in `repo` (a build cache, node_modules): deleting it takes nothing git holds. Unknown counts as no. */
export function gitIgnores(repo: string, p: string, timeoutMs = 30_000): Promise<boolean> {
  return new Promise((resolve) =>
    gitExecFile(['--no-optional-locks', '-C', repo, 'check-ignore', '-q', '--', path.relative(repo, p)], { timeout: timeoutMs, windowsHide: true }, (e) => resolve(!e)),
  );
}

/**
 * Why a git repo keeps `p`, or undefined: one in or under it with uncommitted changes, commits on no remote or a stash
 * (cleanup.ts localWorkWhy, the portal sweeps' own check), or the one around it with such work when git does not ignore `p`.
 */
export async function gitKeeps(p: string, root: string, localWork: (dir: string, gone?: string) => Promise<string | undefined> = (d, gone) => localWorkWhy(d, 60_000, 0, gone)): Promise<string | undefined> {
  const held: string[] = [];
  // Those inside at any depth, as the clean-up itself looks (w11008); reposAround finds the one around it.
  const { repos, unread } = await reposUnder(p);
  for (const { repo, around } of [...reposAround(p, root).filter((r) => r.around), ...repos.map((r) => ({ repo: r.repo, around: false }))]) {
    if (around && (await gitIgnores(repo, p))) continue;
    const why = await localWork(repo, p);
    if (why) held.push(`${repo}${around ? ' (around it)' : ''}: ${why}`);
  }
  if (!held.length) return unread && `not every folder in it could be searched for git repos (${unread}): look at it before anything is deleted`;
  return `holds a git repo with uncommitted or unpushed work (${held.join('; ')}), as the portal's clean-up keeps it (w1387): push it or ask its person; never delete it`;
}

/** A DELETE row checked for git work, which turns it into KEEP with the reason and the ledger's own verdict beside it. */
export async function withGitCheck(r: FolderRow, root: string | undefined, localWork?: (dir: string, gone?: string) => Promise<string | undefined>): Promise<FolderRow> {
  if (r.verdict !== 'delete' || !root) return r;
  const why = await gitKeeps(r.path, root, localWork);
  return why ? { ...r, verdict: 'keep', why: `${why}. The ledger alone said: ${r.why}` } : r;
}

/**
 * w10361: a replaced tool copy (`<root>/tools/<tool>.old-<ts>` or `<root>/cache/uv-old-<ts>`), or undefined for any other path.
 * Kept while newer than OLD_TOOL_MIN_AGE_MS, while the live replacement tool is missing, or while any process uses it.
 */
export async function judgeOldToolPath(p: string, f: CleanupFacts, now: number, ctx?: SlotContext): Promise<FolderRow | undefined> {
  if (factsProblem(f, now) || !f.root || !within(p, f.root) || norm(p) === norm(f.root)) return undefined;
  const rel = path.relative(f.root, p).split(/[\\/]+/);
  if (rel.length < 2) return undefined;
  const top = rel[0]!.toLowerCase();
  const name = rel[1]!;
  let ts: number;
  let label: string;
  if (top === 'tools') {
    const m = OLD_TOOL_COPY.exec(name);
    if (!m) return undefined;
    ts = Number(m[2]);
    label = `replaced tool copy tools/${name}`;
    if (!fs.existsSync(path.join(f.root, 'tools', m[1]!))) return { path: p, kind: 'other', verdict: 'keep', why: `${label}: live tools/${m[1]} is missing` };
  } else if (top === 'cache') {
    const m = OLD_CACHE_COPY.exec(name);
    if (!m) return undefined;
    ts = Number(m[1]);
    label = `replaced uv cache copy cache/${name}`;
  } else {
    return undefined;
  }
  const dir = path.join(f.root, rel[0]!, name);
  const row = (verdict: FolderRow['verdict'], why: string): FolderRow => ({ path: p, kind: 'other', verdict, why });
  if (isLink(dir)) return row('keep', `${label}: a link or junction is never removed`);
  if (Math.abs(now - ts) < OLD_TOOL_MIN_AGE_MS) return row('keep', `${label}: put aside less than 1 h ago (kept in case of rollback)`);
  if (!ctx?.procs) return row('keep', `${label}: the running processes could not be read to see that nothing runs from it`);
  const user = ctx.procs.find((c) => mentions(c, dir));
  if (user) return row('keep', `${label}: a running process names it (${user.slice(0, 160)})`);
  if (ctx.places) {
    const pl = await ctx.places().catch(() => undefined);
    if (!pl) return row('keep', `${label}: the processes' executables and working folders could not be read`);
    const roots = [...new Set([dir, real(dir)])];
    const hit = pl.find((x) => (x.exe && roots.some((r) => within(x.exe!, r))) || (x.cwd && roots.some((r) => within(x.cwd!, r))));
    if (hit) return row('keep', `${label}: process ${hit.pid} runs from or works in it`);
  }
  const settle = INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes;
  const last = await newestTopWrite(dir);
  if (!last) return row('keep', `${label}: its write times could not be read`);
  if (last > now - settle * 60_000) return row('keep', `${label}: written ${agoMin(now - last)} ago, within the ${settle} min settle time`);
  return row('keep', `${label}: put aside over 1 h ago and nothing runs from it; managed by the daemon's rule old-tool-copy (daemon.json oldToolsMode, w10361)`);
}

/** Each context's command lines through expandShortNamesAsync, once for all the rows judged with it. */
const expandedOf = new WeakMap<object, Promise<{ pid?: number; cmd: string; full: string }[]>>();

/**
 * Why `p` is kept for a program that runs now (w11174): one whose command line names it or something in it, or whose program
 * or working folder is in it. Light folder agent6 read DELETE for days while two orphans ran there and the daemon refused
 * every delete. Without a context (a caller that looks at the programs itself) nothing is asked; one that could not read
 * the programs keeps everything.
 */
export async function runningIn(p: string, ctx: SlotContext | undefined): Promise<string | undefined> {
  if (!ctx) return undefined;
  if (!ctx.procs) return 'the programs running now could not be read to see that none runs in it';
  if (!expandedOf.has(ctx)) {
    const list: { pid?: number; cmd: string }[] = ctx.procList ?? ctx.procs.map((cmd) => ({ cmd }));
    expandedOf.set(ctx, Promise.all(list.map(async (x) => ({ pid: x.pid, cmd: x.cmd, full: await expandShortNamesAsync(x.cmd) }))));
  }
  const procs = await expandedOf.get(ctx)!;
  const realP = await realAsync(p);
  const say = (pid: number | undefined, cmd: string | undefined, how: string) => `a program runs in it now (${pid === undefined ? '' : `pid ${pid}, `}${how}${cmd ? `: ${cmd.slice(0, 160)}` : ''})`;
  const named = procs.find((x) => mentionsKnown(x.full, p, realP));
  if (named) return say(named.pid, named.cmd, 'its command line names it');
  const read = ctx.allPlaces ?? ctx.places;
  if (!read) return undefined;
  const places = await read().catch(() => undefined);
  if (!places) return "the running programs' folders could not be read to see that none runs in it";
  const inside = (x: string | undefined) => !!x && (within(x, p) || within(x, realP));
  const at = places.find((x) => inside(x.exe) || inside(x.cwd));
  return at && say(at.pid, procs.find((x) => x.pid === at.pid)?.cmd, inside(at.exe) ? `its program is ${at.exe}` : `working folder ${at.cwd}`);
}

/** A DELETE row turned KEEP while a program runs in its folder. */
const unlessRunning = async <R extends FolderRow>(r: R, slots: SlotContext | undefined): Promise<R> => {
  const why = r.verdict === 'delete' ? await runningIn(r.path, slots) : undefined;
  return why ? { ...r, verdict: 'keep', why } : r;
};

/**
 * One path judged by the ledger, then by the git repos in it (planFolders, and `ff-leftovers check`). A temp folder of a
 * worker whose requests all closed, or of no request, is held by what the daemon's own pass finds in it (cleanup.ts
 * closedWorkWhy: uncommitted files too since w11545), and by files in no repository or ignored by git anywhere in that worker's
 * folder (closedTempUnsaved.ts, w11687); every other DELETE row by any local work (localWorkWhy).
 */
export async function judgeWithGit(p: string, f: CleanupFacts, now: number, slots?: SlotContext, o: { localWork?: (dir: string, gone?: string) => Promise<string | undefined>; unpushedWork?: (dir: string, gone?: string) => Promise<string | undefined>; unsaved?: (dir: string) => Promise<UnsavedFiles> } = {}): Promise<FolderRow> {
  const judged = (await judgeFfuSlotPath(p, f, now, slots)) ?? (await judgeParrelClonePath(p, f, now, slots)) ?? (await judgeSandboxCicdPath(p, f, now, slots)) ?? (await judgeSandboxLibraryPath(p, f, slots, now)) ?? (await judgeSeedLibraryPath(p, f, slots, now)) ?? (await judgeRunnerWorkPath(p, f, now, slots)) ?? (await judgePlayerCachePath(p, f, now, slots)) ?? (await judgeOldToolPath(p, f, now, slots)) ?? (await judgeBuildCachePath(p, f, now)) ?? judgePath(p, f, now, slots);
  // A runner's checkout is CI's own scratch (w5235): actions/checkout (clean: true, its default) runs git clean -ffdx and
  // git reset --hard before every job, so its uncommitted files are a build's leftovers that the next job wipes anyway.
  if (judged.kind === 'ffu-runner-work') return unlessRunning(judged, slots);
  const closed = judged.kind === 'session-temp' && judged.verdict === 'delete';
  // The cheap look first: a folder a program runs in needs no git check.
  const run = await unlessRunning(judged, slots);
  if (run.verdict !== judged.verdict) return run;
  const r = await unlessBorrowed(await withGitCheck(judged, f.root, closed ? (o.unpushedWork ?? ((d: string, gone?: string) => closedWorkWhy(d, 60_000, 0, gone))) : o.localWork), f);
  return closed ? unlessUnsaved(r, f, o.unsaved ?? unsavedFiles) : r;
}

/**
 * w11687: a DELETE row in a closed worker's temp folder is KEEP while files that are nowhere else lie anywhere in that folder: the
 * daemon's pass (installLeftovers.ts closedSession) then keeps all of it, for closedTempPack.ts to save whole. What cannot be looked
 * at keeps it too. The facts do not say which workers said DONE themselves: theirs read KEEP here, and the daemon erases them itself.
 */
async function unlessUnsaved(r: FolderRow, f: CleanupFacts, unsaved: (dir: string) => Promise<UnsavedFiles>): Promise<FolderRow> {
  const temp = r.verdict === 'delete' ? tempRootsOf(f).find((t) => within(r.path, t)) : undefined;
  if (!temp) return r;
  const dir = path.join(temp, path.relative(temp, r.path).split(/[\\/]/)[0]!);
  if (await absent(dir).catch(() => false)) return r;
  const { why, unread } = await unsaved(dir);
  const says = why ? `${why}, saved nowhere else` : unread;
  return says ? { ...r, verdict: 'keep', why: `${norm(dir) === norm(r.path) ? '' : `in its worker's folder ${dir}: `}${says}; the daemon's own pass keeps the whole folder for that and archives it later if it is within the limits (w11679, w11687, w11707). The ledger alone said: ${r.why}` } : r;
}

/** w11176: a DELETE row the daemon's pass keeps for a clone that borrows from it (w11049) is KEEP, with the pass's own reason. */
async function unlessBorrowed(r: FolderRow, f: CleanupFacts): Promise<FolderRow> {
  const why = r.verdict === 'delete' ? await borrowedBySaid(r.path, f.borrowed) : undefined;
  return why ? { ...r, verdict: 'keep', why: `${why}; the daemon's own pass keeps it for that too (w11049, w11176). The ledger alone said: ${r.why}` } : r;
}

/** Worker `sid` finished (w2223): stopped, no request that has not closed is on it, and only a pending check-in keeps its folder (the 7-day reopen hold went in w3656). */
export const finishedSession = (sid: string, f: CleanupFacts) => knowsWorker(f, sid) && !f.live.includes(sid) && !f.owners?.[sid] && f.resumable.includes(sid);

/**
 * The DELETE and KEEP rows inside a finished worker's folder (w2223, installLeftovers.ts finishedBulkIn): its clones with
 * nothing on no remote, Library copies, caches and test output, once nothing in the folder was written for a day (15 min
 * while disk is low); evidence published nowhere else and repos with work stay, the latter listed.
 */
export async function finishedRows(dir: string, f: CleanupFacts, o: { now?: number; published?: Map<string, PublishedRecord[]>; localWork?: (dir: string) => Promise<string | undefined>; ignoredEvidence?: (repo: string) => Promise<string[] | undefined>; slots?: SlotContext } = {}): Promise<FolderRow[]> {
  const now = o.now ?? Date.now();
  // The daemon sweep's own clock (installLeftovers.ts idleCacheHours, lowCacheSettleMinutes); read here, not at load: the modules import each other.
  const FINISHED_IDLE_HOURS = INSTALL_LEFTOVER_DEFAULTS.idleCacheHours;
  const FINISHED_LOW_MIN = INSTALL_LEFTOVER_DEFAULTS.lowCacheSettleMinutes;
  const bulk = await finishedBulkIn(dir, { published: o.published, localWork: o.localWork, ignoredEvidence: o.ignoredEvidence, keepFiles: true });
  const rows: FolderRow[] = bulk.keep.filter((k) => k.path !== dir).map((k) => ({ path: k.path, kind: 'session-bulk', verdict: 'keep', why: k.why }));
  if (!bulk.take.length) return rows;
  const cut = now - (f.low ? FINISHED_LOW_MIN * 60_000 : FINISHED_IDLE_HOURS * 3_600_000);
  const found: { path?: string; unreadable?: boolean } = {};
  const last = await newestWrite(dir, cut, new Set(bulk.take.map((t) => norm(t.path))), undefined, found);
  const wait = f.low ? `${FINISHED_LOW_MIN} min (disk is low)` : `${FINISHED_IDLE_HOURS} h`;
  if (last === 'too-big' || last > cut || found.unreadable) {
    const why = last === 'too-big' ? 'too many entries to judge its last write' : found.unreadable ? `a folder in it cannot be read (${found.path})` : `written ${Math.round((now - last) / 60_000)} min ago (${found.path})`;
    return [...rows, { path: dir, kind: 'session-bulk', verdict: 'keep', why: `its rebuildable bulk (${bulk.take.length} item(s)) waits for ${wait} with no write: ${why}` }];
  }
  // The folder's programs once for all its items: a test run in one part of it may read another (w11174).
  const runs = await runningIn(dir, o.slots);
  if (runs) return [...rows, { path: dir, kind: 'session-bulk', verdict: 'keep', why: `its rebuildable bulk (${bulk.take.length} item(s)) stays: ${runs}` }];
  for (const t of bulk.take) rows.push(await unlessBorrowed({ path: t.path, kind: 'session-bulk', verdict: 'delete', why: `${t.what}, in finished worker ${path.basename(dir).replace(/^ffa-/i, '')}'s folder (its requests closed; the reopen hold keeps the folder, not what a reopen rebuilds) with no write for ${wait}` }, f));
  return rows;
}

/** How long measuring the sizes may run past a PlanClock's end (w10362). */
const SIZES_GRACE_MS = 8_000;

/**
 * Every folder a clean-up could take, judged. Sizes are measured for the deletable ones only unless `sizes` asks for all.
 * With a `clock` (w10362) no step is waited for past its limit: a folder whose check stalls is a KEEP row that says so, the
 * ones never reached are `unjudged`. `jobs` folders are judged at once; `onRow` and `onStall` hear each as it happens.
 */
export async function planFolders(f: CleanupFacts, o: { now?: number; sizes?: 'all' | 'delete' | 'none'; localWork?: (dir: string) => Promise<string | undefined>; unpushedWork?: (dir: string) => Promise<string | undefined>; unsaved?: (dir: string) => Promise<UnsavedFiles>; published?: Map<string, PublishedRecord[]>; ignoredEvidence?: (repo: string) => Promise<string[] | undefined>; slots?: SlotContext; platform?: NodeJS.Platform; privateBytes?: (paths: string[]) => Promise<(number | null)[] | undefined>; cacheCost?: boolean; clock?: PlanClock; jobs?: number; onRow?: (r: FolderRow) => void; onStall?: (what: string) => void } = {}): Promise<FolderPlan> {
  const now = o.now ?? Date.now();
  const watch = new StepWatch(o.clock, o.onStall);
  const stale = async (kind: string, project: string, scan: () => Promise<StaleEntry[]>): Promise<StaleEntry[]> => {
    const r = await watch.run(`the scan of ${project}'s Library caches`, () => memoStale(kind, project, now, scan));
    return 'value' in r ? r.value : [];
  };
  const bad = factsProblem(f, now);
  if (bad) return [{ path: f.root ?? '(no install folder)', kind: 'other', verdict: 'keep', why: bad }];
  const paths: string[] = [];
  for (const t of tempRootsOf(f)) for (const e of entries(t)) if (e.isDirectory() && sessionOfDir(e.name)) paths.push(path.join(t, e.name));
  for (const e of entries(path.join(f.root!, 'scratch'))) paths.push(path.join(f.root!, 'scratch', e.name));
  for (const e of entries(path.join(f.root!, 'players'))) if (e.isDirectory() && isSlotDir(e.name, f)) paths.push(path.join(f.root!, 'players', e.name));
  const ffu = path.join(f.root!, FFU_SLOTS_DIR);
  for (const e of entries(ffu)) {
    if (!e.isDirectory() || !/^slot\d+$/.test(e.name)) continue;
    for (const t of [path.join(ffu, e.name, 'target'), path.join(ffu, e.name, 'ffu', 'target')]) if (fs.existsSync(t)) paths.push(t);
    // w9542: another cargo target at the slot's top (a worker's own CARGO_TARGET_DIR), judged by otherSlotTargetRow.
    // w10361: target.gone-* (renamed aside for deletion) listed even if CACHEDIR.TAG was already removed.
    for (const o of entries(path.join(ffu, e.name))) if (o.isDirectory() && !['target', 'ffu'].includes(o.name.toLowerCase()) && (isGoneSlotTarget(path.join(ffu, e.name, o.name)) || isCargoTarget(path.join(ffu, e.name, o.name)))) paths.push(path.join(ffu, e.name, o.name));
  }
  // w5235: the FFU runners' job folders and the cached players, judged by judgeRunnerWorkPath and judgePlayerCachePath.
  const runners = path.join(f.root!, 'ffu-runners');
  for (const r of entries(runners)) {
    if (!r.isDirectory()) continue;
    for (const e of entries(path.join(runners, r.name, '_work'))) if (e.isDirectory() && !RUNNER_KEPT.test(e.name)) paths.push(path.join(runners, r.name, '_work', e.name));
  }
  // w10361: replaced tool copies (tools/*.old-*, cache/uv-old-*), judged by judgeOldToolPath.
  for (const e of entries(path.join(f.root!, 'tools'))) if (e.isDirectory() && OLD_TOOL_COPY.test(e.name)) paths.push(path.join(f.root!, 'tools', e.name));
  for (const e of entries(path.join(f.root!, 'cache'))) if (e.isDirectory() && OLD_CACHE_COPY.test(e.name)) paths.push(path.join(f.root!, 'cache', e.name));
  for (const e of entries(path.join(f.root!, 'player-cache'))) if (e.isDirectory() && PLAYER_CACHE_ENTRY.test(e.name)) paths.push(path.join(f.root!, 'player-cache', e.name));
  // w8594: the dead slot caches the daemon named, listed as KEEP rows that say so (judgePath checks each again).
  for (const id of f.deadSlotCaches ?? []) if (/^[A-Za-z0-9_-]{1,64}$/.test(id)) paths.push(path.join(f.root!, 'cache', 'slots', id));
  for (const sb of f.sandboxes) {
    // w5240: a sandbox's stale Library cache entries, only while it is idle and closed.
    if (judgeSandbox(sb.id, f).verdict === 'delete' && !projectOpen(sb.path)) for (const e of await stale('sandbox', sb.path, () => sandboxLibraryStale(sb.path))) paths.push(e.path);
    for (const top of ['Builds', '.nightly-builds']) for (const e of entries(path.join(sb.path, top))) {
      const at = path.join(sb.path, top, e.name);
      // w11372: a build cache is judged build by build (judgeBuildCachePath), as the pass takes it.
      if (e.isDirectory() && e.name.toLowerCase() === 'cache') paths.push(...entries(at).filter((b) => b.isDirectory()).map((b) => path.join(at, b.name)));
      else paths.push(at);
    }
    // w9542: a local release lane's output (judgeSandboxCicdPath) and the sandbox's ParrelSync clones beside it (judgeParrelClonePath).
    for (const e of entries(path.join(sb.path, 'cicd', 'builds'))) paths.push(path.join(sb.path, 'cicd', 'builds', e.name));
    for (const e of entries(path.join(sb.path, 'cicd'))) if (e.isFile() && /^build-.*\.log$/i.test(e.name)) paths.push(path.join(sb.path, 'cicd', e.name));
    const clone = new RegExp(`^${escapeRe(path.basename(sb.path))}_clone_\\d+$`, 'i');
    for (const e of entries(path.dirname(sb.path))) if (e.isDirectory() && clone.test(e.name)) paths.push(path.join(path.dirname(sb.path), e.name));
  }
  // w5280: the Library seed's stale entries, while no process names it (judgeSeedLibraryPath judges each again).
  const seed = seedLibrary(f);
  const seedTrimmed = seed && f.seedTrim ? await stale('seed', seed, seedStale(seed)) : undefined;
  if (seed && !f.seedTrim && o.slots?.procs && !o.slots.procs.some((c) => mentions(c, seed))) for (const e of await stale('seed', seed, seedStale(seed))) paths.push(e.path);
  const rows: FolderPlan = [];
  const add = (...rs: FolderRow[]) => {
    for (const r of rs) {
      rows.push(r);
      o.onRow?.(r);
    }
  };
  // w8391: one row for them all, not one KEEP row per entry.
  if (seed && seedTrimmed?.length) add({ path: seed, kind: 'seed-library', verdict: 'keep', why: `${seedTrimmed.length} stale cache entries (${Math.round(seedTrimmed.reduce((n, e) => n + e.bytes, 0) / 1_048_576)} MB) not listed one by one: ${SEED_TRIM_WHY}` });
  // w9542: one KEEP row for the per-agent slot caches, measured (apparent and APFS-private) only when asked: a walk of 3.3 M files.
  const slotCaches = path.join(f.root!, 'cache', 'slots');
  const slotRow: FolderRow | undefined = fs.existsSync(slotCaches) ? { path: slotCaches, kind: 'slot-cache', verdict: 'keep', why: SLOT_CACHES_WHY(entries(slotCaches).filter((e) => e.isDirectory()).length, !!o.cacheCost, o.platform) } : undefined;
  if (slotRow) add(slotRow);
  let emptySlots = 0;
  /** `p`'s rows; none for an empty player slot. */
  const judgeOne = async (p: string, beat: (at: string) => void, over: () => boolean): Promise<FolderRow[] | undefined> => {
    // Each repo is a step of its own, and a folder given up starts no more gits.
    const step = (check: (dir: string, gone?: string) => Promise<string | undefined>) => async (dir: string, gone?: string) => {
      if (over()) return 'not checked';
      beat(`the git checks of ${dir}`);
      return check(dir, gone);
    };
    const g = { localWork: step(o.localWork ?? ((d, gone) => localWorkWhy(d, 60_000, 0, gone))), unpushedWork: step(o.unpushedWork ?? ((d, gone) => closedWorkWhy(d, 60_000, 0, gone))), unsaved: async (dir: string): Promise<UnsavedFiles> => {
      if (over()) return { unread: 'not checked' };
      beat(`the look for unsaved files in ${dir}`);
      return (o.unsaved ?? unsavedFiles)(dir);
    } };
    const got: FolderRow[] = [];
    const r = await judgeWithGit(p, f, now, o.slots, g);
    // An emptied slot is no candidate (w5168): nothing to free, and its folder stays.
    if (r.kind === 'player-slot' && r.why === EMPTY_SLOT_WHY) return undefined;
    got.push(r);
    // w9542: a kept ParrelSync clone (its sandbox is in use) may still give up its idle Library.
    if (r.kind === 'parrel-clone' && r.verdict === 'keep' && fs.existsSync(path.join(p, 'Library'))) {
      const lr = await judgeWithGit(path.join(p, 'Library'), f, now, o.slots, g);
      if (lr.verdict === 'delete') got.push(lr);
    }
    // w5240: a kept slot target's incremental cache is judged on its own (a stopped holder's is DELETE).
    if (r.kind === 'ffu-slot-target' && r.verdict === 'keep' && path.basename(p) === 'target' && path.basename(path.dirname(p)) !== 'ffu') {
      const inc = path.join(p, 'debug', 'incremental');
      if (fs.existsSync(inc)) {
        const ir = await judgeWithGit(inc, f, now, o.slots, g);
        if (ir.verdict === 'delete') got.push(ir);
      }
    }
    const sid = r.kind === 'session-temp' ? sessionOfDir(path.basename(p)) : undefined;
    if (r.verdict === 'keep' && sid && finishedSession(sid, f)) got.push(...(await finishedRows(p, f, { now, published: o.published, localWork: g.localWork, ignoredEvidence: o.ignoredEvidence, slots: o.slots })));
    return got;
  };
  if (o.clock) {
    // The most rows for the time: what the ledger keeps needs no git, then the folders with the fewest repos.
    const cost = new Map(paths.map((p) => [p, judgePath(p, f, now, o.slots).verdict === 'keep' ? -1 : reposAround(p, f.root!).length]));
    paths.sort((a, b) => cost.get(a)! - cost.get(b)!);
  }
  let next = 0;
  const lane = async () => {
    while (next < paths.length && !watch.timeUp()) {
      const p = paths[next++]!;
      const r = await watch.run(`judging ${p}`, (beat, over) => judgeOne(p, beat, over));
      if ('stalled' in r) add({ path: p, kind: judgePath(p, f, now, o.slots).kind, verdict: 'keep', why: `not judged: ${r.stalled} (w10362). \`ff-leftovers check\` judges it alone` });
      else if (r.value) add(...r.value);
      else emptySlots++;
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.jobs ?? 1) }, lane));
  if (next < paths.length) rows.unjudged = paths.slice(next);
  const mode = o.sizes ?? 'delete';
  if (mode !== 'none') {
    // Measured together (w5168): each row's bytes are what deleting it alone frees, the plan's what deleting every DELETE row frees.
    // w8391: never the seed's summary row (its path is the whole seed Library, its entries the daemon's to trim).
    const measured = rows.filter((r) => (r === slotRow ? !!o.cacheCost : mode === 'all' || r.verdict === 'delete') && !(r.kind === 'seed-library' && r.verdict === 'keep' && norm(r.path) === norm(seedLibrary(f) ?? '')));
    // A few seconds past the end: without them a listing that ran out of time would show no size at all.
    const sized = await watch.run('measuring what the DELETE rows free', (beat) => freeableBytes(measured.map((r) => r.path), { inTotal: measured.map((r) => r.verdict === 'delete'), onRoot: (p) => beat(`measuring what deleting ${p} frees`) }), SIZES_GRACE_MS);
    if ('value' in sized) {
      const { each, together } = sized.value;
      measured.forEach((r, i) => {
        r.bytes = each[i]!.freed;
        if (each[i]!.bytes > each[i]!.freed) r.linked = each[i]!.bytes - each[i]!.freed;
      });
      rows.freed = together.freed;
      if (together.bytes > together.freed) rows.linked = together.bytes - together.freed;
      // w5319: on macOS a row frees only the bytes APFS says no clone shares (apfsPrivateBytes): the seed shares its blocks with
      // copies no worker reads, so a same-path check of sandbox Libraries (w5310) saw 10 of 365 entries. Where that count cannot
      // be read, a seed entry a sandbox Library holds too (cloned from the seed with `cp -c`) still counts apart (w5310).
      // Two DELETE rows that are clones of each other each read 0 here though deleting both frees one copy: a low count, never a promise.
      if ((o.platform ?? process.platform) === 'darwin' && measured.length) {
        const read = await watch.run("reading the DELETE rows' private APFS bytes", () => (o.privateBytes ?? apfsPrivateBytes)(measured.map((r) => r.path)), SIZES_GRACE_MS);
        const priv = 'value' in read ? read.value : undefined;
        const seed = seedLibrary(f);
        measured.forEach((r, i) => {
          const p = priv?.[i];
          const shared = typeof p === 'number' ? Math.max(0, (r.bytes ?? 0) - p) : r.kind === 'seed-library' && seed ? Math.min(clonedInSandboxes(r.path, seed, f.sandboxes), r.bytes ?? 0) : 0;
          if (!shared) return;
          r.cloned = shared;
          r.bytes = (r.bytes ?? 0) - shared;
          if (r.verdict === 'delete') (rows.freed = Math.max(0, (rows.freed ?? 0) - shared)), (rows.cloned = (rows.cloned ?? 0) + shared);
        });
      }
    }
  }
  if (watch.stalled.length) rows.stalled = watch.stalled;
  if (emptySlots) rows.emptySlots = emptySlots;
  rows.sort((a, b) => (a.verdict === b.verdict ? 0 : a.verdict === 'keep' ? -1 : 1) || a.path.localeCompare(b.path));
  return rows;
}

/**
 * w9542: the slot caches' row. Each <root>/cache/slots/<id> is the daemon's clone of the shared seeds (machine/slotCaches.ts:
 * `cp -c` on macOS, hard links for content-addressed entries), so du counts each one in full though they share their blocks.
 * Measured on m5 2026-12-17: 53 caches, du 134 GB, 82.8 GB in their files (freeableBytes), 1.08 GB private by APFS's own
 * count (apfsPrivateBytes): one cache's real cost is tens of MB, not 2.8 GB. The walk took 77 s plus 174 s, so it runs only
 * under `ff-leftovers folders --cache-cost`. Never a worker's delete either way: the daemon removes dead ones (w8594).
 */
export const SLOT_CACHES_WHY = (n: number, measured: boolean, platform: NodeJS.Platform = process.platform) =>
  `${n} per-agent slot caches the daemon makes from the shared seeds (machine/slotCaches.ts): ${SLOT_CACHES_SHARE(platform)}${measured ? '' : ' (run `ff-leftovers folders --cache-cost` to measure: a few minutes)'}. The daemon removes dead ones itself (w8594); never a worker's delete (w9542)`;

/** w11176: how the caches share space with the seeds, as this platform's copy does it (biscuit, ext4, was told of APFS blocks). */
const SLOT_CACHES_SHARE = (platform: NodeJS.Platform): string =>
  platform === 'darwin'
    ? 'du counts each in full, but on APFS they share their blocks with the seeds and each other, so the real cost is what is shown as freed, not the shared part'
    : `files hard-linked to a seed share its space${platform === 'win32' ? ', and so do block clones on a Dev Drive (ReFS)' : ', and so do block clones where the file system has them (Btrfs, XFS; not ext4)'}; the rest are full copies, so the real cost lies between what is shown as freed and the full size`;

/**
 * The bytes of seed entry `entry` whose file a sandbox Library holds at the same place with the same size (w5310). Sandbox
 * Libraries are cloned from the seed (machine/sandboxes.ts librarySource: `cp -c` on macOS), so such a file most likely
 * shares its blocks with the sandbox's copy, and deleting the seed's frees nothing until that copy goes too (m5, 2026-11-23:
 * 197 of 296 seed BurstCache entries removed were in slot3's Library, and df moved by -1 GB against 10 GB counted).
 */
export function clonedInSandboxes(entry: string, seed: string, sandboxes: CleanupFacts['sandboxes']): number {
  let cloned = 0;
  const walk = (p: string) => {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) {
      for (const n of fs.readdirSync(p)) walk(path.join(p, n));
      return;
    }
    if (!st.isFile()) return;
    const rel = path.relative(seed, p);
    if (sandboxes.some((sb) => fs.lstatSync(path.join(sb.path, 'Library', rel), { throwIfNoEntry: false })?.size === st.size)) cloned += st.size;
  };
  try {
    walk(entry);
  } catch {
    // An entry that changes while it is read counts what was read.
  }
  return cloned;
}

const gb = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : `${Math.round(n / 1e6)} MB`);

/** The listing a clean-up worker reads: what to keep and why, what it may delete. */
export function renderFolders(rows: FolderPlan, f: CleanupFacts | undefined, now = Date.now(), o: { keepPrinted?: boolean } = {}): string {
  const bad = factsProblem(f, now);
  if (bad) return `Nothing may be deleted on this machine's facts: ${bad}.\nReport that; do not guess which folders are free.\n`;
  // w5168: a size is what the delete frees; hard links to files kept elsewhere (a player slot's build) are shown apart.
  const linked = (n: number | undefined) => (n ? `, +${gb(n)} hard-linked to files kept elsewhere, not freed` : '');
  const cloned = (n: number | undefined) => (n && n >= 5e5 ? `, +${gb(n)} shared with APFS clones, not freed (a clone elsewhere keeps those blocks until it goes too, w5310, w5319)` : '');
  const line = (r: FolderRow) => `${r.verdict === 'keep' ? 'KEEP  ' : 'DELETE'}  ${r.bytes === undefined ? '' : `${gb(r.bytes)}${linked(r.linked)}${cloned(r.cloned)}  `}${r.path}\n        ${r.why}`;
  const keep = rows.filter((r) => r.verdict === 'keep');
  const del = rows.filter((r) => r.verdict === 'delete');
  const total = rows.freed ?? del.reduce((n, r) => n + (r.bytes ?? 0), 0);
  const measured = del.some((r) => r.bytes !== undefined);
  const empty = rows.emptySlots ? ` ${rows.emptySlots} empty player slot(s) not listed: nothing to free.` : '';
  return [
    `Folders under ${f!.root} judged against the ledger (facts ${Math.max(0, Math.round((now - Date.parse(f!.at)) / 1000))} s old): ${keep.length} to KEEP, ${del.length} deletable${measured ? ` (${gb(total)} freed by deleting them all${linked(rows.linked)}${cloned(rows.cloned)})` : ''}.${empty}`,
    ...(o.keepPrinted ? [] : keep.map(line)),
    ...del.map(line),
    ...(rows.stalled?.length ? [`STALLED: ${rows.stalled.length} step(s) were given up:`, ...rows.stalled.map((x) => `        ${x}`)] : []),
    ...(rows.unjudged?.length ? [`NOT JUDGED: ${rows.unjudged.length} folder(s) the time limit left no time for; delete none of them on this listing:`, ...rows.unjudged.map((p) => `        ${p}`)] : []),
    ...(rows.stalled?.length || rows.unjudged?.length ? ['This listing is INCOMPLETE. On a machine this busy every process start takes seconds: `ff-leftovers folders --seconds 1800` gives it longer, `ff-leftovers check <path>...` judges single folders.'] : []),
    'Delete only the DELETE rows, and only inside the install folder. A KEEP row belongs to a request that has not closed (open, stalled or paused), holds a git repo with work on no remote or evidence published nowhere else, or could not be attributed: report it, never remove it. A DELETE row inside a kept folder (a finished worker\'s bulk, w2223) goes alone; its folder stays. A player slot is judged by its lease files (w2796).',
    'Delete every DELETE row, player slots included, with `ff-leftovers remove <path>...` (w4394, w5168), never rm: it judges the path again just before it deletes, refuses a KEEP path, a link and anything outside the install folder, and logs each removal with what it freed. A player slot it empties and keeps (its folder and firewall rule stay, as `remove-slot <slot>` does). `ff-leftovers check <path>...` judges any other path before you delete it.',
    '',
  ].join('\n');
}
