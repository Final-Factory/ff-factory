/**
 * ffu slots (w3764): per-machine sandboxes for work in Final-Factory/ffu, the Rust engine, so a worker builds in a warm cargo
 * target instead of cold in its temp folder (lothsahn: "Can we have ffu sandboxes like final factory sandboxes but in a
 * different folder?"). The layout, under the worker install folder (FF_WORKER_ROOT):
 *
 *   ffu-sandboxes/repo        one bare clone of ffu, fetched under the lock
 *   ffu-sandboxes/slot<N>/ffu the worker's checkout: a clone of its own that borrows the shared clone's objects (w5616,
 *                             lease stage 2; a worktree of it before, converted in place at its next reset)
 *   ffu-sandboxes/slot<N>/target  the slot's CARGO_TARGET_DIR, kept between workers (outside the worktree, so a reset and
 *                             a clean of the checkout never touch it)
 *   ffu-sandboxes/slots.json  who holds which slot (the session), and what it last built
 *
 * A worker takes a slot with `eval "$(ffu-slot take --branch <b>)"`: it keeps the slot it holds, else gets a free one, the
 * one last on its branch first, then the one used most recently (the warmest target), and only then a new one (a cold
 * target), up to FF_FFU_SLOTS_MAX. A slot is free when no one holds it, or its holder's process no longer runs here
 * (cleanup-facts.json's `live`) and its checkout holds no work (no change, no commit missing from origin). w5885 (lothsahn:
 * "fix how stale workers held on to slots"): a holder also loses its slot once it is finished (on no open request), stopped
 * or waiting past FFU_SLOT_WAIT_GRACE_MS, or idle in it past FFU_SLOT_IDLE_MS; work it left is saved first on a rescue
 * branch (rescueWork), never dropped. A worker that finds every slot held waits (`take --wait`, or blocked_on with ffu_slot: true, w10898) and never builds
 * elsewhere. The cargo registry is the machine's, inside the install folder (w5501): every
 * slot shares one CARGO_HOME, `<root>/cache/cargo` unless one already sits inside the root (sharedCaches.ts workerCargoHome).
 * w5616: under daemon.json `sharedLock` warn or on, a sandbox worker's CARGO_HOME is its slot's own clone
 * (`cache/slots/<sandbox>/cargo`, slotCaches.ts), which sits inside the root, so `take` keeps it.
 * Measured design: docs/ffu-sandboxes.md.
 *
 * w5870: the slots are in a folder workers write (Low on Windows), so a build there runs build scripts, target binaries and a
 * slot's `.cargo/config.toml` that any worker could have written. A sandbox agent is a worker itself; a Medium agent (one not
 * in a sandbox, outside the fences) is not, so `take` and `where` warn it, and refuse it (exit 5) once the daemon says "on" in
 * MEDIUM_AGENT_VAR (machine/mediumFolders.ts): daemon.json "mediumAgentCaches" is "on" and w5862's "mediumAgentFolders" gave
 * the agent its own temp folder, which no worker writes, so it builds there instead (w5946 F5). A Medium agent's `take` keeps its
 * own CARGO_HOME and never gets the workers' `<root>/cache/cargo` (w5947): crates and build scripts a worker could have planted.
 *
 * w5616 (lothsahn: "Lease one ffu slot to an FFU worker when it starts, writable by that worker only"): under daemon.json
 * `ffuSlotLease` "on" the daemon puts FFU_SLOT_LEASE_VAR "on" in its agents' environment, and a sandbox worker's take, release
 * and sweep are asked of the daemon (the `ffu/slot` call, machine/daemonRpc.ts), which runs this file for the caller's session
 * with FFU_SLOT_LEASE_VAR "run": the shared clone, slots.json and the lock are then written by the daemon only, so the per-slot
 * fence can close them to workers. Each slot then has its own CARGO_HOME, `slot<N>/cargo` (slotLeaseCargoHome), seeded by
 * the daemon from the machine's, so a slot's target never rebuilds for a taker from another sandbox and a holder writes no
 * cargo home another slot builds with. `where` and `list` still run here (they write nothing). docs/ffu-sandboxes.md.
 */
import { spawn, spawnSync } from 'node:child_process';
import { projectEnv } from '../server/projectRun.ts';
import { execFileOffThread } from '../server/spawnThread.ts';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { limitDownload } from '../server/gitLimits.ts';
import { gitSpawnSync, NO_GIT_REWRITES, splitGlobal } from '../server/safeGit.ts';
import type { CleanupFacts } from '../server/cleanupFolders.ts';
import { knowsWorker, unknownWorkerWhy } from '../server/knownWorker.ts';
import { MEDIUM_AGENT_VAR } from './mediumFolders.ts';
import { cmdlinePartialView } from './procView.ts';
import { readQuietFile } from './benchQuiet.ts';
import { benchLockDir } from './benchLock.ts';
import { queueTickets } from './benchQueue.ts';
import { pidAlive } from './pids.ts';
import { WORK_OPEN, priorityRank, type FfuSlotsReport, type FfuSlotView } from '../shared/types.ts';
import { FFU_MOVE_AFTER_MS } from '../shared/ffuSlots.ts';
import { FFU_PLACED_GRACE_MS } from '../shared/capacity.ts';
import { workerCargoHome } from './sharedCaches.ts';
import { guardRemoteSync } from '../server/remoteGuard.ts';
import { writeFresh } from '../server/fsLink.ts';
import { GITHUB_FILE_LIMIT, type LeftOutFile, isBuildOutput, leftOutText, liveRescueRefusals, permanentRefusal } from './rescueRefusal.ts';
import { FFU_SLOTS_DEFAULT_MAX, countBars, ffuSlotCountIn, limitFfuReport, overSlotCount, slotsToHandOut, slotsToMake } from '../shared/ffuSlotCount.ts';
import { CHECKOUT_PIN_VAR, checkoutPin, liveCheckoutPinMode, pinCheckout, pinRefusal, readPinEnv, type CheckoutPinMode } from '../server/checkoutPin.ts';
import { isMainModule } from './isMain.ts';
import { COPIED_KEYS, configText, finishConversion, gitPathForm, isWorktree, worktreeRecordOf } from './slotRepo.ts';
import { PINNED_RUST } from '../server/rustPin.ts';
import type { Borrowers } from '../server/borrowers.ts';
import { type SlotCacheEnv, type SlotServerAddr, FFU_CACHE_SHARE_VAR, compileCacheLines, ffuSharedCargoHome, ffuSharedSccacheDir, slotCacheEnv, stopSlotServer } from './compileCache.ts';
import { slotSocketRoot } from './compileCachePorts.ts';
import { shimNode } from '../server/agentNode.ts';
import { heavyBars } from './heavyBar.ts';
import { HEAVY_WORK_CARRY_ON, HEAVY_WORK_WAIT } from '../shared/workSettings.ts';
import { ADMISSION_SIZE_FRESH_MS, ADMISSION_VAR, FFU_COLD_BUILD_GB, FFU_COLD_PENDING_MS, FFU_LONG_SESSION_GB, FFU_WARM_TARGET_MIN_GB, GROWTH_BUILD_GB, GROWTH_WALK_MS, admissionLine, admissionNeedGB, growthNow, judgeAdmission, liveAdmissionMode, measuredBuildGB, pendingGB, targetSizeGB, type SlotGrowth, type AdmissionMode, type AdmissionVerdict, type TargetSize } from './ffuSlotAdmission.ts';
import { RPC_ENV, TOKEN_ENV, RpcDropped, RpcRefused, RpcTimedOut, RpcUnavailable, rpcAvailable, rpcCallLong, type RpcHandler } from './daemonRpc.ts';
import { PLACES_DIR, PLACE_STAMP_MS, REFUSAL_FRESH_MS, SLEEPERS_DIR, dropPlace, grantEnds, grantedAt, grantedSlot, keepPlace, keepSetAsides, keepSleepers, leftSlotLine, lookWithoutRun, mergePlaces, readPlace, refusalKey, sleptLately, sleepsInLine, standingRefusal, withSetAsides, unsureWaiters, type RefusedLook } from './ffuSlotPlaces.ts';

export const FFU_REMOTE = 'https://github.com/Final-Factory/ffu.git';
export const FFU_SLOTS_DIR = 'ffu-sandboxes';
/** Slots per machine where nobody set a count (machine_settings ffuBuildSlots, w10899: shared/ffuSlotCount.ts). */
export { FFU_SLOTS_DEFAULT_MAX };
/** A new slot (a cold target: 6.8 GB after a workspace test build, up to the 16 GB clean-up cap) is not made below this much free disk. */
export const FFU_NEW_SLOT_MIN_FREE_GB = 40;
/** The facts file is trusted for other holders' liveness only while this fresh; older, every other holder counts as live. */
const FACTS_FRESH_MS = 15 * 60_000;
/** w10337: how long after its take a holder the cleanup facts do not list yet counts as starting. A GUESS: a start takes seconds. */
const FFU_START_GRACE_MS = 2 * 60_000;
/**
 * w5885: a holder that stopped, or whose every request waits (blocked_on, a question, queued), keeps its slot this long after
 * its last use; then a worker that needs one may take it (its work saved first, rescueWork). 30 min is the harness's own line
 * between a short wait and a long one (a wake_me check-in under 30 min keeps a sandbox, a longer one frees it; the worker
 * brief). ffu's pull request CI took 123 min at the median and 190 at p90 (measured, gh run list -R Final-Factory/ffu, 92
 * runs to 2026-11-26), so holding a slot through a whole CI wait idles a warm target for hours, and a resumed worker takes
 * one back cheaply: a slot last on its branch is picked first.
 */
export const FFU_SLOT_WAIT_GRACE_MS = 5 * 60_000;
/**
 * w10898 (lothsahn): a holder whose turn is over and that waits on CI gives its slot up by itself, asked for or not, once
 * everything in it is pushed and no build runs there. This long unused first, one report of the daemon's: a cargo between two
 * compiles names no slot on its command line, but writes to the target.
 */
export const FFU_SLOT_CI_WAIT_IDLE_MS = 2 * 60_000;
/**
 * w5885: a holder on a request still marked working keeps its slot this long with no use of it (no take, git index or cargo
 * write), then it is taken like a waiting one. A guess, long beside the ffu loop's slowest measured step (a cold workspace
 * build, 221-366 s; docs/ffu-sandboxes.md), so only a worker that moved to other work loses it (6d0f156a held LothDesktop's
 * slot1 all of 2026-11-25 while it worked in Unity, and five workers built in their temp folders).
 */
export const FFU_SLOT_IDLE_MS = 2 * 60 * 60_000;
/**
 * w8597 (lothsahn: "A holder that isn't building (stopped, waiting on CI, or idle past a sensible limit) gives up its slot"):
 * the limits while another worker asks for a slot (a take, or a waiter still asking in line). LothDesktop, 2026-12-06: worker
 * 1225a205 (w8531) held slot1 47 min unused while it ran its window captures from its temp folder, and five workers waited
 * 20-50 min, urgent w8564 among them; it kept it because a running holder on a working request had FFU_SLOT_IDLE_MS (2 h), and
 * a stopped one on a check-in kept it however long the stop. The three busy holders' gaps between builds that hour were 14-18
 * min (measured, their targets' deps folders and `ffu-slot list`), so a working holder keeps an unused slot 25 min while
 * others wait; a stopped holder, or one whose every request waits (blocked on CI, a question, queued), 10 min. Never while a
 * process names the slot on its command line (a cargo, rustc or linker writing into its target, a test binary from it):
 * slotInUse. Its work is saved first (rescueWork), its target stays warm, and its next take prefers a slot last on its branch.
 */
export const FFU_SLOT_CONTENDED_IDLE_MS = 25 * 60_000;
/** w8597 (third review): how long after the daemon's whole-view free a take with a partial view may still reset the slot. */
export const FREED_FRESH_MS = 3 * 60_000;
export const FFU_SLOT_CONTENDED_WAIT_MS = 5 * 60_000;
/**
 * w5885 (lothsahn's note, 2026-11-26: "A worker with two checkouts may lease a second ffu slot, one slot per checkout and per
 * branch, when one is free"): the most slots one worker holds at once. Two covers the case that note came from (w5475: a map
 * branch and a Report a Bug branch); a guess, kept low so one worker never takes a machine's four.
 */
export const FFU_SLOTS_PER_WORKER = 2;
/** w5885: how often `take --wait` looks for a free slot again. */
const WAIT_POLL_MS = 30_000;
const LOCK_STALE_MS = 15 * 60_000;
const LOCK_WAIT_MS = 10 * 60_000;
/** w7548: how often a contender for the lock looks again (it was 2 s, a poll any newcomer could win). */
const LOCK_POLL_MS = 250;
/**
 * Review w7552 P2-2: a lock ticket whose contender has not rewritten it this long is dropped, even when its pid runs (Windows
 * reuses pids soon, so a stopped take's pid may run again as another process). A waiting contender rewrites its own every
 * LOCK_POLL_MS, and writes it again if another dropped it.
 */
const TICKET_FRESH_MS = 60_000;
/** Review w7566: how many lock-file errors in a row `take --wait` rides out before it says them as a real problem. */
const LOCK_FILE_RETRIES = 5;
/** Review w7568: how many polls in a row the lock folder may fail EPERM/EBUSY/EACCES (a delete-pending folder) before that is a real error (5 s). */
const LOCK_BUSY_TRIES = 20;
/**
 * w7548: a take that found no slot fetches the shared clone at most this often. Every take fetched under the lock, so on
 * LothDesktop (2026-12-01, CPU at 100%, nine workers polling `take --wait` every 30 s for its four held slots) the lock was
 * almost always held by a refused take's fetch, and w7515's and w7539's takes gave up after LOCK_WAIT_MS on the lock alone.
 * A take that gets a slot still fetches before it hands the checkout over.
 */
export const FETCH_FRESH_MS = 2 * 60_000;
/**
 * w7548 (lothsahn: waiters "served fairly, no starvation from repeat takers"): a worker refused a slot is put in line
 * (FfuSlotState.waiters, by when it first asked). While it is still asking (seen within WAITER_ACTIVE_MS: `take --wait`
 * looks every WAIT_POLL_MS), a free slot goes to the one in line longest: a take by anyone behind it is refused while the
 * free slots are no more than the active waiters ahead. One that stopped asking (a wake_me check-in) holds no slot back but
 * keeps its place for WAITER_KEEP_MS, so its next take goes before later arrivals.
 */
export const WAITER_ACTIVE_MS = 3 * 60_000;
export const WAITER_KEEP_MS = 30 * 60_000;
/**
 * w11648 (the pool's steadyFfu): how long a slot nobody took since its release is kept for the workers asleep in line before it. Their
 * portal resumes one within a minute or two of a release; one it did not resume by then (no agent place, no disk by its own rules, a portal
 * that is away) holds the slot from nobody, and keeps its place. On m3 (2026-12-27 12:55Z) one asleep since 11:25Z held the only slot for 3 hours.
 */
export const SLEEPER_HOLD_MS = 10 * 60_000;

export interface FfuSlot {
  id: string;
  /** The session (FF_SESSION_ID) that holds it; absent when released. */
  holder?: string;
  /** The branch it was last given (absent: detached at origin/main). */
  branch?: string;
  takenAt?: string;
  usedAt?: string;
  /** w6484: the holder a sweep freed it from, so work found in it later is rescued under that holder's name and told to it. */
  freedFrom?: string;
  /** w8597: when a sweep freed it; whether on the contended limits (its holder may still run and write there); the rescue branch. */
  freedAt?: string;
  freedContended?: boolean;
  /** w10898: freedContended because its holder waited on CI with everything pushed, not because others asked. */
  freedOnCi?: boolean;
  freedRescue?: string;
  /** w8597 (fourth review): when the daemon, seeing every process, last found such a freed slot unused: a take with a partial view resets it within FREED_FRESH_MS of this. */
  freedChecked?: string;
  /**
   * w5616 (review w7445): the CARGO_HOME its target was last built with (`takerCargoHome`). Cargo's fingerprint holds each
   * registry crate's source path, so a take with another CARGO_HOME (each sandbox has its own, slotCaches.ts) rebuilds every
   * dependency once; a clean free slot goes first to a taker with the same one. None: not known (a slot taken before w5616).
   */
  cargoHome?: string;
  /** w8544: the session that last took it, kept after a release or a sweep frees it, so a take knows whether it changed hands. */
  lastHolder?: string;
  /** w11567: whose worker took it ('hub' or the project). It names the session, so that a take by older code never passes for it. */
  label?: { session: string; scope: string };
  /** w8726: its cargo target's size as a take's admission last measured it (admit), used again for ADMISSION_SIZE_FRESH_MS. */
  sized?: { gb: number; whole: boolean; at: string; mtime?: number };
  /** w8726: what its last hand-over was judged to need (GB), and when: a warm take adds nothing to others' sums. */
  admitted?: { gb: number; at: string; holder?: string; targetGB?: number; /** targetGB is a whole walk's (w10356). */ whole?: boolean };
}

/** w5885: work a freed slot's holder had left in it, kept on a branch of the shared clone (and pushed to origin when it could be). */
export interface FfuRescue {
  holder: string;
  slot: string;
  branch: string;
  sha: string;
  /** The holder's branch in the slot, if it was on one. */
  from?: string;
  pushed: boolean;
  at: string;
  /** Set once the holder was told (its next take or where). */
  told?: boolean;
  /**
   * w6803: the branch on origin that carries it, when that is not `branch`: GitHub refused the rescue commit's author email
   * (GH007), so the rescue commit alone was made again as RESCUE_GIT_IDENTITY on `<branch>-noreply`; `branch` keeps the original.
   */
  pushedAs?: string;
  /** w6803: when its push was last tried, and why it failed (a later sweep tries again, RESCUE_RETRY_MS apart). */
  triedAt?: string;
  pushError?: string;
  /** w11177: GitHub refuses these commits for good (pushError says why): kept on the local `branch`, not tried again. */
  refused?: true;
  /** w11177: how many tries to make it again without its large files ran out of time; the last of TRIM_TRIES is final. */
  slowTrims?: number;
  /** w11177: the files GitHub cannot take (over GITHUB_FILE_LIMIT), left out of `pushedAs`; each stays on the local `branch`. */
  leftOut?: LeftOutFile[];
  /** w11177: the daemon's sweep has logged `refused` or `leftOut`: it is said once. */
  reported?: true;
}

/** w7548: a worker a take refused, in line for a slot (WAITER_ACTIVE_MS). */
export interface FfuWaiter {
  session: string;
  /** When it first asked (its place in line). */
  since: string;
  /** When it last asked. */
  seen: string;
  branch?: string;
  /** w8726: refused for disk, not for want of a slot: it sets no slot aside (waitersAhead), but every later take with a need waits behind it (admit). */
  disk?: boolean;
}

export interface FfuSlotState {
  slots: FfuSlot[];
  rescues?: FfuRescue[];
  waiters?: FfuWaiter[];
  /** w10397: the last full look that found every slot held (machine/ffuSlotPlaces.ts standingRefusal). */
  refused?: RefusedLook;
  /** w10337: who gave a slot back and when, kept FFU_PLACED_GRACE_MS: placement keeps no disk or slot for them (shared/capacity.ts ffuComing). */
  released?: { session: string; at: string }[];
  /** w10337: what the last hand-overs' builds added to their slots (measuredBuildGB). */
  growth?: SlotGrowth[];
}

export interface Ran {
  code: number;
  out: string;
  err: string;
}

export interface FfuSlotDeps {
  /** w10397: how long a look may answer the last full look's refusal (REFUSAL_FRESH_MS); absent (tests): every look judges the slots. */
  refusalFreshMs?: number;
  root: string;
  session: string;
  /** w11567: FF_DAEMON_SCOPE, the daemon that started this session. */
  scope?: string;
  max: number;
  /** The machine's CARGO_HOME inside the root (w5501, sharedCaches.ts workerCargoHome); `take` exports it. */
  cargoHome?: string;
  facts?: CleanupFacts;
  /** w5870: MEDIUM_AGENT_VAR, set only for a Medium agent: "warn" or "on". */
  medium?: string;
  /**
   * w5616 (review w7455): the CARGO_HOME this agent's environment names (its CARGO_HOME, else ~/.cargo), resolved. A Medium
   * agent builds with it, since `take` exports none for it; `FfuSlot.cargoHome` records it.
   */
  keptCargoHome?: string;
  /**
   * w7100: what a checkout pin's warning does (CHECKOUT_PIN_VAR, set by the daemon from the portal's checkoutPin setting):
   * "enforce" refuses the rescue and the reset of a checkout whose layout the pin does not know; unset "warn" (w7089).
   */
  pinMode?: CheckoutPinMode;
  /** w7324's L4: the mode read again, so `take --wait` sees a flip between its looks (the daemon's file, machine/daemon.ts). */
  readPinMode?: () => CheckoutPinMode;
  /** w10899: the computer's slot count as its file says now, read again at each look of a waiting take. */
  readMax?: () => number;
  /** w7183: the pinned Rust's toolchain bin the daemon put first on the agent's PATH (FF_PINNED_RUST_BIN), or why it did not (FF_PINNED_RUST_WHY). */
  rust?: { bin?: string; why?: string; home?: string; before?: string };
  /**
   * w7864: the compile cache this agent's environment names (FF_SCCACHE, FF_COMPILE_CACHE_*, put there by the daemon;
   * machine/compileCache.ts): `take` starts the slot's sccache server and adds its RUSTC_WRAPPER lines once it is up. The rest is for tests: another health probe, folder and program check, server start, platform.
   */
  cache?: { env: SlotCacheEnv; probe?: (url: string) => boolean; dirOk?: (dir: string) => boolean; sccacheOk?: (exe: string) => boolean; start?: (exe: string, env: Record<string, string>) => boolean; stop?: (exe: string, at: SlotServerAddr) => void; mkdir?: (dir: string) => void; platform?: NodeJS.Platform; arch?: string };
  /** w6038: the folder the slots' core.hooksPath names; default slotHooksDir's pick (w6062). */
  hooks?: string;
  /** Read cleanup-facts.json again (`take --wait` polls with it); absent: the facts stay as given. */
  readFacts?: () => CleanupFacts | undefined;
  /** w6803: who a rescue commit is made as (rescueIdentity); absent: RESCUE_GIT_IDENTITY. */
  identity?: { name: string; email: string };
  /** w11177: the largest file a rescue push sends, in bytes; absent: GITHUB_FILE_LIMIT. */
  fileLimit?: number;
  /** w11177: the longest one try makes a rescue again without its large files; absent: TRIM_MAX_MS. */
  trimMs?: number;
  now: () => number;
  /** w10397: a take under the slots' lock leaves here the slots whose CRLF look (lfCheckout) is owed once the lock is free. */
  lfLater?: Set<string>;
  /** `env` is added to the run's own (w7089: the pin of a slot's checkout to its own work tree and git folder). */
  /** `limitMs`: ended after this long at the latest (boundedReads). */
  git: (args: string[], cwd?: string, env?: NodeJS.ProcessEnv, limitMs?: number) => Ran;
  /** w10397: when a `list` stops judging and answers what it knows (boundedReads); none for a take or a sweep. */
  judgeBy?: number;
  /** w10397: when this take stops waiting for the slots' locks, both together. */
  lockUntil?: number;
  freeGB: (dir: string) => number | undefined;
  write: (s: string) => void;
  say: (s: string) => void;
  sleep: (ms: number) => void;
  /** w7548: this process's id, written in the lock (absent: process.pid). */
  pid?: number;
  /** w5616: daemon.json `ffuSlotLease` is on (FFU_SLOT_LEASE_VAR): each slot builds with its own CARGO_HOME (slotLeaseCargoHome). */
  lease?: boolean;
  /**
   * w8814: daemon.json `ffuCacheShare` is on (FFU_CACHE_SHARE_VAR "on"): every slot builds with the machine's one cargo home
   * (ffuSharedCargoHome) and one sccache store, with no base dirs, and a released slot's target is deleted (dropTargets).
   */
  share?: boolean;
  /**
   * w9593: daemon.json `ffuCacheShare` is "cargo" (FFU_CACHE_SHARE_VAR "cargo"): every slot builds with the machine's one
   * cargo home (ffuSharedCargoHome), while keeping each slot's target warm on release and the machine's existing sccache store.
   */
  shareCargo?: boolean;
  /** w7548: whether a process runs (a lock or a place in its line whose process is gone is dropped at once); absent: pidRuns. */
  pidRuns?: (pid: number) => boolean;
  /** w8544: sweep a slot's stale cargo units right after a take claims it from someone else (machine/ffuSlotTakeSweep.ts);
   *  what it said goes to the taker. Absent (tests), no sweep. */
  takeSweep?: (id: string, from?: TakeSweepFrom) => string | undefined;
  /**
   * w8726: a hand-over is admitted by the disk its cold build needs (machine/ffuSlotAdmission.ts; `admit` below). Absent
   * (tests, a hand-run take), or mode off: no check. `sizeOf` and `log` are for tests (default: the bounded walk of the
   * target, and take-sweep.log). `canAsk`: a take refused here may ask the daemon's first clean-up step once (ffu-slot's
   * main does, outside the lock, then looks again); `refused` and `asked` are that exchange's marks.
   */
  admission?: { mode: () => AdmissionMode; sizeOf?: (dir: string) => TargetSize; log?: (line: string) => void; canAsk?: boolean; refused?: boolean; asked?: boolean; askLogged?: boolean; /** w10337: refused only until the clean-up was asked once. */ alone?: boolean; waitUntil?: number; judged?: { slot: string; gb: number; targetGB: number; whole: boolean } };
  /**
   * w8597: the command lines of the machine's running processes, or undefined when they cannot be read (slotInUse then
   * frees nothing on the shorter limits). Read at most once per call that needs it; absent (tests): not readable.
   */
  procs?: (limitMs?: number) => string[] | undefined;
  /** w10898: whether the daemon holds this session's build paused (quiet.json): a paused cargo may name no slot. Throws when it cannot be read; absent (tests): none. */
  pausedBuild?: (session: string) => boolean;
  /** w10898: what this session's running or queued exclusive bench ticket times here, or undefined when it has none. Absent (tests): none. */
  timedTicket?: (session: string) => string | undefined;
  /**
   * w8597 (review: w8544 measured Win32_Process below Medium lists no Medium process): why this process sees only part of the
   * machine's processes, or undefined when it sees them all (machine/procView.ts). On a partial view the shorter limits free
   * nothing: a missing process is no proof the slot is unused. Absent (tests): whole.
   */
  partialView?: () => string | undefined;
}

/** w7548: whether process `pid` runs here. EPERM (another user's) counts as running; only "no such process" says it is gone. */
export function pidRuns(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export const slotsBase = (root: string) => path.join(root, FFU_SLOTS_DIR);

/** w10899: the slot count the portal set for this computer, as its daemon last heard it. Beside checkout-pin.json, which no worker writes either. */
export const ffuSlotCountFile = (root: string) => path.join(root, 'ffu-slot-count.json');

/** w10899: keep the count for every ffu-slot run from now on, a restarted daemon's and a running agent's included. Throws when it cannot. */
export function writeFfuSlotCount(root: string, count: number): void {
  if (liveCountFile(root) !== count) writeFresh(ffuSlotCountFile(root), `${JSON.stringify({ count })}\n`, true);
}

const countInFile = (text: string) => ffuSlotCountIn((JSON.parse(text) as { count?: unknown }).count);

function liveCountFile(root: string): number | undefined {
  try {
    return countInFile(fs.readFileSync(ffuSlotCountFile(root), 'utf8'));
  } catch {
    return undefined;
  }
}

/** liveFfuSlotMax for the daemon, off its event loop (w11127): this small file's read took 28.5 s on BEAST. */
export async function liveFfuSlotMaxLater(root: string): Promise<number> {
  const count = await fs.promises.readFile(ffuSlotCountFile(root), 'utf8').then(countInFile).catch(() => undefined);
  return count ?? FFU_SLOTS_DEFAULT_MAX;
}

/** w10899: how many slots this computer may have now: the file, else what the run was started with (FF_FFU_SLOTS_MAX), else the default. */
export function liveFfuSlotMax(root: string, env: NodeJS.ProcessEnv = {}): number {
  const max = env.FF_FFU_SLOTS_MAX?.trim() ? Number(env.FF_FFU_SLOTS_MAX) : NaN;
  return liveCountFile(root) ?? (Number.isInteger(max) && max >= 0 ? max : FFU_SLOTS_DEFAULT_MAX);
}
/** w11592: a line per take, release, leave or sweep a worker ran in its own process. The daemon makes the file on Windows (ffuSlotsLock.ts); nothing else does. */
export const OWN_RUNS_LOG = 'own-runs.log';
export const SLOTS_PROBE = '.w11592-probe-';

/**
 * w11592: whether the slots' folder refuses this process a new name (daemon.json `ffuSlotsLock` "on", ffuSlotsLock.ts). Asked
 * of the folder, not of a setting: the daemon closes and opens it while agents run. Only a refusal counts; anything else is no.
 */
export function slotsFolderClosed(root: string): boolean {
  const probe = path.join(slotsBase(root), `${SLOTS_PROBE}${process.pid}`);
  try {
    fs.mkdirSync(probe);
  } catch (e) {
    return ['EPERM', 'EACCES'].includes((e as NodeJS.ErrnoException).code ?? '');
  }
  try {
    fs.rmdirSync(probe);
  } catch {
    // Held open for a moment (an antivirus): an empty folder stays, whose name the audit knows.
  }
  return false;
}

/** w11592: counts a worker's own run that writes in the slots' folder; `away`: it asked the daemon first, which "on" makes it do until the daemon is back. Never a Medium agent's, nor the daemon's. */
export function noteOwnRun(argv: readonly string[], env: NodeJS.ProcessEnv, d: Pick<FfuSlotDeps, 'medium' | 'root' | 'session'>, away: boolean): void {
  if (env[FFU_SLOT_LEASE_VAR] === 'run' || d.medium || !d.session || !['take', 'release', 'leave', 'sweep'].includes(argv[0] ?? '')) return;
  try {
    const fd = fs.openSync(path.join(slotsBase(d.root), OWN_RUNS_LOG), fs.constants.O_WRONLY | fs.constants.O_APPEND);
    try {
      fs.writeSync(fd, `${new Date().toISOString()} ${argv[0]} ${d.session} ${away ? 'away' : 'direct'}\n`);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    // No file (another OS, an older daemon) or a busy one: the run matters more than its count.
  }
}
export const slotDir = (root: string, id: string) => path.join(slotsBase(root), id);
export const slotCheckout = (root: string, id: string) => path.join(slotDir(root, id), 'ffu');
export const slotTarget = (root: string, id: string) => path.join(slotDir(root, id), 'target');
/** A slot's fixed folder for a server a run copies out of the target (w5442): a rebuild then never meets a running exe. */
export const slotBin = (root: string, id: string) => path.join(slotDir(root, id), 'bin');

/** The Windows Firewall group of ffu-server's rules (scripts/worker/firewall.ps1 $FfuGroup, w5442). */
export const FFU_SERVER_GROUP = 'Final Factory ffu-server';

/**
 * Every path an ffu slot's ffu-server runs from on Windows (w5442; lothsahn, 2026-11-24: "What ports does ffu-server
 * need? These should be added for all the ffu sandboxes so that it can start servers always"). Windows Firewall puts
 * inbound Block rules on every new exe path that listens beyond loopback (ffu tools/soak.sh, w3346 and w3347), and a
 * Block beats any allow, so the rules go by program: slot1..slot<max>'s cargo profiles (dev builds in debug; release and
 * bench in release) and the slot's bin folder. Slot ids are the lowest free number up to max (nextId below), so these
 * paths cover every slot a machine can make, before it exists. ffu-server's ports come from flags (--listen,
 * --peer-listen, port 0 picks a free one), so a rule by port could not cover them all.
 */
export function ffuServerExes(root: string, max: number = FFU_SLOTS_DEFAULT_MAX): string[] {
  const out: string[] = [];
  for (let i = 1; i <= max; i++) {
    const slot = path.win32.join(root, FFU_SLOTS_DIR, `slot${i}`);
    out.push(path.win32.join(slot, 'target', 'debug', 'ffu-server.exe'), path.win32.join(slot, 'target', 'release', 'ffu-server.exe'), path.win32.join(slot, 'bin', 'ffu-server.exe'));
  }
  return out;
}

const stateFile = (root: string) => path.join(slotsBase(root), 'slots.json');
export const repoDir = (root: string) => path.join(slotsBase(root), 'repo');
/** w5616 (lease stage 2): the object folders a slot's own clone may borrow (checkoutPin's stores): the shared clone's alone. */
export const slotStores = (root: string) => [path.join(repoDir(root), 'objects')];

function slotStateOf(text: string): FfuSlotState {
  const s = JSON.parse(text) as FfuSlotState;
  return { slots: Array.isArray(s.slots) ? s.slots.filter((x) => x && /^slot\d+$/.test(x.id)) : [], ...(Array.isArray(s.rescues) && s.rescues.length ? { rescues: s.rescues } : {}), ...(Array.isArray(s.waiters) && s.waiters.length ? { waiters: s.waiters.filter((w) => w && typeof w.session === 'string') } : {}), ...(s.refused && typeof s.refused.key === 'string' && typeof s.refused.why === 'string' ? { refused: s.refused } : {}), ...(Array.isArray(s.released) && s.released.length ? { released: s.released.filter((x) => x && typeof x.session === 'string') } : {}), ...(Array.isArray(s.growth) && s.growth.length ? { growth: s.growth.filter((x) => x && typeof x.gb === 'number' && typeof x.at === 'string') } : {}) };
}

export function readSlotState(root: string): FfuSlotState {
  try {
    return slotStateOf(fs.readFileSync(stateFile(root), 'utf8'));
  } catch {
    return { slots: [] };
  }
}

export async function readSlotStateAsync(root: string): Promise<FfuSlotState> {
  try {
    return slotStateOf(await fs.promises.readFile(stateFile(root), 'utf8'));
  } catch {
    return { slots: [] };
  }
}

/**
 * What a portal says of its workers in the slot line, on file beside the slots (ffuSlotPlaces.ts): the slots it set aside (w11593)
 * and, while its daemon is linked to it, its sleepers (w10397): a word last heard before that ages. True when a set-aside changed.
 * Run on the daemon's file-check thread: its writes held LothDesktop's loop for 15.3 s (2026-12-27 09:36Z).
 */
export function keepSlotWord(root: string, by: string, owners: NonNullable<CleanupFacts['owners']>, now: number, linked: boolean): { changed: boolean; errors: string[] } {
  const errors: string[] = [];
  let changed = false;
  try {
    changed = keepSetAsides(slotsBase(root), by, owners, now);
  } catch (e) {
    errors.push(`could not keep the slots set aside on file: ${(e as Error).message}`);
  }
  if (!linked) return { changed, errors };
  try {
    let st: FfuSlotState | undefined;
    const served = (session: string, since: number) => {
      st ??= readSlotState(root);
      const after = (iso?: string) => (Date.parse(iso ?? '') || 0) >= since;
      return st.slots.some((s) => s.holder === session && after(s.takenAt)) || !!st.released?.some((r) => r.session === session && after(r.at));
    };
    keepSleepers(slotsBase(root), by, owners, now, { rank: (id) => sessionPriority({ owners } as CleanupFacts, id), served });
  } catch (e) {
    errors.push(`could not keep the sleeping workers' places on file: ${(e as Error).message}`);
  }
  return { changed, errors };
}

/** readSlotState for a caller that deletes by it (w10337): a missing, unreadable or cut-short state throws, never reads as "nobody holds a slot". */
export function readSlotStateStrict(root: string): FfuSlotState {
  const text = fs.readFileSync(stateFile(root), 'utf8');
  if (!Array.isArray((JSON.parse(text) as Partial<FfuSlotState> | null)?.slots)) throw new Error('slots.json has no slot list');
  return slotStateOf(text);
}

export async function readSlotStateStrictAsync(root: string): Promise<FfuSlotState> {
  const text = await fs.promises.readFile(stateFile(root), 'utf8');
  if (!Array.isArray((JSON.parse(text) as Partial<FfuSlotState> | null)?.slots)) throw new Error('slots.json has no slot list');
  return slotStateOf(text);
}

/** w11563: no file is no slot held; one that cannot be read throws, since a take that read it as empty would give away every slot. */
export function readSlotsOrNone(root: string): FfuSlotState {
  for (let n = 0; ; n++) {
    try {
      return readSlotStateStrict(root);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { slots: [] };
      if (n >= 4) throw new Error(`who holds which ffu slot could not be read from ${stateFile(root)}: ${(e as Error).message}`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50); // on Windows a file being replaced cannot be opened for a moment
    }
  }
}

/** w10397: readSlotState with each waiter's place file read too (ffuSlotPlaces.ts): for ffu-slot's own runs, never the daemon's loop. */
function readSlotLine(root: string): FfuSlotState {
  const st = readSlotsOrNone(root);
  return st.waiters ? { ...st, waiters: mergePlaces(slotsBase(root), st.waiters) } : st;
}

function writeSlotState(root: string, s: FfuSlotState): void {
  const f = stateFile(root);
  fs.writeFileSync(`${f}.tmp`, `${JSON.stringify(s, null, 2)}\n`);
  fs.renameSync(`${f}.tmp`, f);
  writeHolderFiles(root, s);
}

/**
 * w6038: the hooks every slot's checkout runs (ffuSlotHooks/: reference-transaction, pre-push, pre-rebase), in FF Factory's
 * own code, which no worker writes. `take` points the shared clone's core.hooksPath here, so a worker's own git in a slot
 * refuses a write when its session does not hold the slot, or when the checkout is on a branch other than the one recorded.
 * FF Factory's git (gitSpawnSync, ff-pr) runs with core.hooksPath on server/gitHooks and never meets them: take, the rescue
 * and the daemon's reads stay as they were, and ff-pr checks the same with slotWriteRefusal.
 */
export const FFU_SLOT_HOOKS = path.join(import.meta.dirname, 'ffuSlotHooks');

/**
 * w6062: on Windows the slots run a native reference-transaction (ffuSlotHooks/native/reference_transaction.rs, the same
 * check as the shell one). Git runs that hook at every phase of every ref transaction, 7 times per `git commit`, and each
 * start of Git Bash's sh cost about 30 ms on LothDesktop: the shell hooks added about 210 ms per commit (measured). `take`
 * builds it once per version of the hooks with rustc into `<install>/ffu-sandboxes/hooks/<hash>/` beside copies of the
 * shell pre-push, pre-rebase and slot-guard.sh, as the worker it runs as: that folder is as much a worker's to write as the
 * shared clone's core.hooksPath, which `take` sets in that same folder tree. No rustc, or a build that fails: the shell hooks.
 */
const NATIVE_HOOK_SRC = path.join(FFU_SLOT_HOOKS, 'native', 'reference_transaction.rs');
const NATIVE_HOOK_SHELL = ['pre-push', 'pre-rebase', 'slot-guard.sh'];
export const nativeSlotHooksBase = (root: string) => path.join(slotsBase(root), 'hooks');

/**
 * w7183: what `take` and `where` say and export about the pinned Rust (server/rustPin.ts) for the checkout `wt`, warn-only:
 * the daemon puts its toolchain bin first on every agent's PATH once it is placed and its stamp checks (FF_PINNED_RUST_BIN),
 * so `cargo` and `rustc` there are 1.94.0 itself, with no rustup proxy, which reads no rust-toolchain.toml. When the
 * checkout's rust-toolchain.toml asks for another channel (ffu moved before the pin did), the line takes that folder off PATH
 * again, so the computer's rustup proxy picks the channel ffu asks for, as before w7183, and says so; under worker isolation
 * with RUSTUP_HOME unset, so rustup installs it in the worker's own home in the root (w7476). Not placed: it says
 * why, and the computer's Rust stays. Nothing is refused.
 */
/** w7864: the lines that put slot `id`'s cargo builds through the compile cache (compileCacheLines), none without one in the environment. */
export function cacheLines(d: FfuSlotDeps, id: string, cargoHome?: string, fresh = false): string[] {
  if (!d.cache) return [];
  const c = d.cache;
  return compileCacheLines({
    slot: id,
    checkout: slotCheckout(d.root, id),
    targetDir: slotTarget(d.root, id),
    ...(cargoHome ? { cargoHome } : {}),
    platform: c.platform ?? process.platform,
    arch: c.arch ?? process.arch,
    env: c.env,
    ...(c.probe ? { probe: c.probe } : {}),
    ...(c.dirOk ? { dirOk: c.dirOk } : {}),
    ...(c.sccacheOk ? { sccacheOk: c.sccacheOk } : {}),
    ...(c.start ? { start: c.start } : {}),
    ...(c.stop ? { stop: c.stop } : {}),
    ...(c.mkdir ? { mkdir: c.mkdir } : {}),
    tmp: path.join(slotDir(d.root, id), 'sccache-tmp'),
    sock: slotSocketRoot(d.root),
    holder: d.session,
    fresh,
    say: d.say,
  });
}

/** w7864: stops the compile cache servers of slots given back or freed (best effort; the next take stops one it finds anyway). */
export function stopCacheServers(d: FfuSlotDeps, ids: readonly string[]): void {
  if (!d.cache) return;
  const c = d.cache;
  for (const slot of ids) stopSlotServer({ slot, env: c.env, platform: c.platform ?? process.platform, tmp: path.join(slotDir(d.root, slot), 'sccache-tmp'), sock: slotSocketRoot(d.root), ...(c.sccacheOk ? { sccacheOk: c.sccacheOk } : {}), ...(c.stop ? { stop: c.stop } : {}) });
}

export function pinnedRustLines(rust: FfuSlotDeps['rust'], wt: string, say: (s: string) => void): string[] {
  const want = PINNED_RUST.toolchain;
  if (!rust?.bin) {
    say(`ffu-slot: the pinned Rust ${want} is not on your PATH (${rust?.why || 'your agent started before its daemon put it there'}): cargo is the computer's (w7183, warn-only)\n`);
    return [];
  }
  let channel: string | undefined;
  try {
    channel = /^\s*channel\s*=\s*"([^"]+)"/m.exec(fs.readFileSync(path.join(wt, 'rust-toolchain.toml'), 'utf8'))?.[1];
  } catch {
    channel = undefined;
  }
  if (channel === undefined || channel === want) {
    say(`ffu-slot: cargo and rustc are the pinned Rust ${want} (${fwd(rust.bin)}${channel ? ', as rust-toolchain.toml asks' : ''}; w7183)\n`);
    return [];
  }
  say(`ffu-slot: WARNING: this checkout's rust-toolchain.toml asks for ${channel}, not the pinned ${want}: the pinned Rust is taken off PATH here, so the computer's rustup picks ${channel} (w7183)\n`);
  // In the shell that evals it (bash, Git Bash on Windows with /f/... forms, or a Mac's zsh): drop every entry that is the
  // folder, with or without a trailing /, by plain string compare (no sed: a regex character or a # in the folder, two
  // copies side by side, or a failed sed emptying PATH, w7184's review). A PATH that would end up empty is kept as it was.
  const lines = [`_ffb=${q(rust.bin)}; ${OFF_PATH}`];
  // w7393: an isolated worker's RUSTUP_HOME is the pinned Rust's own, which workers cannot write. w7476: it is unset here, so
  // rustup installs the channel under the worker's own home in the root ($HOME/.rustup, a Low-integrity folder workers
  // write), never in the person's ~/.rustup (FF_RUSTUP_HOME_BEFORE), as w7393 did: that is outside the root (lothsahn's rule,
  // w5297), and on Windows that folder has no integrity label, so it counts as Medium and a Low worker is refused there
  // (measured on LothDesktop). Not one shared home in the root: rustup has no lock for two installs into one home at once
  // (rust-lang/rustup#988). A toolchain is about 590 MB (1.94.0, measured), once per worker home, and ffu's
  // rust-toolchain.toml has never left the pin (one commit, 2026-11-01). The pinned rustup stays on PATH: nothing of the
  // person's is run or written now, so #1823's swap to the person's own rustup (w7464) is gone.
  const pinnedHome = path.dirname(path.dirname(path.dirname(rust.bin)));
  if (rust.home && path.resolve(rust.home).toLowerCase() === path.resolve(pinnedHome).toLowerCase()) {
    say(`ffu-slot: WARNING: RUSTUP_HOME is unset here, so rustup installs ${channel} under your own home in the worker root (about 600 MB, once), not in ${rust.before ? fwd(rust.before) : "the person's ~/.rustup"} outside it (w7476, warn-only)
`);
    lines.push('unset RUSTUP_HOME');
    // The pinned rustup's folder holds rustup alone on LothDesktop (no cargo proxy), so off the pin there may be no cargo.
    lines.push(`command -v cargo > /dev/null 2>&1 || echo ${q(`ffu-slot: no cargo on PATH off the pin: rustup toolchain install ${channel}, then rustup run ${channel} cargo ... (w7476)`)} >&2`);
  }
  return lines;
}

/** The POSIX sh (bash, zsh) that takes the folder in $_ffb off PATH; it leaves no variable of its own behind. */
const OFF_PATH =
  'command -v cygpath > /dev/null && _ffc=$(cygpath -u "$_ffb" 2> /dev/null) && [ -n "$_ffc" ] && _ffb=$_ffc; _ffb=${_ffb%/}; ' +
  '_ffr="$PATH:"; _ffp=; while [ -n "$_ffr" ]; do _ffe=${_ffr%%:*}; _ffr=${_ffr#*:}; ' +
  '[ "${_ffe%/}" = "$_ffb" ] || _ffp="$_ffp${_ffp:+:}$_ffe"; done; ' +
  '[ "$_ffp" = "$PATH" ] && echo "ffu-slot: the pinned Rust folder was not found on PATH ($_ffb): PATH is as it was" >&2; ' +
  'if [ -n "$_ffp" ]; then export PATH="$_ffp"; else echo "ffu-slot: the pinned Rust is all of PATH: PATH is left as it was" >&2; fi; ' +
  'unset _ffb _ffc _ffr _ffp _ffe'

/** rustc for the native hook (w6062): the pinned Rust's (w7183, FF_PINNED_RUST_BIN), else on PATH, else in the machine's cargo homes (LothDesktop's `<root>/tools/cargo`, with its rustup beside it as ffu-build-test's ci_local.sh finds it), never the home folder (server/outsideWrites.test.ts). */
export function findRustc(env: NodeJS.ProcessEnv, root: string): { cmd: string; env: NodeJS.ProcessEnv } | undefined {
  const exe = process.platform === 'win32' ? 'rustc.exe' : 'rustc';
  const runs = (cmd: string, e: NodeJS.ProcessEnv) => spawnSync(cmd, ['-V'], { env: e, windowsHide: true, timeout: 60_000 }).status === 0;
  const pinned = env.FF_PINNED_RUST_BIN && path.join(env.FF_PINNED_RUST_BIN, exe);
  if (pinned && fs.existsSync(pinned) && runs(pinned, env)) return { cmd: pinned, env };
  if (runs('rustc', env)) return { cmd: 'rustc', env };
  const homes = [env.CARGO_HOME, root && path.join(root, 'tools', 'cargo'), root && path.join(root, 'cache', 'cargo')];
  for (const h of homes) {
    if (!h) continue;
    const cmd = path.join(h, 'bin', exe);
    if (!fs.existsSync(cmd)) continue;
    if (runs(cmd, env)) return { cmd, env };
    // A rustup proxy with no toolchain where RUSTUP_HOME points (LothDesktop's ~/.rustup has none set): its rustup beside it.
    const rustup = path.join(path.dirname(h), 'rustup');
    const e = { ...env, RUSTUP_HOME: rustup };
    if (fs.existsSync(path.join(rustup, 'toolchains')) && runs(cmd, e)) return { cmd, env: e };
  }
  return undefined;
}

/**
 * The native slot hooks folder for this version of the hooks (w6062), built under `base` if it is not there yet; undefined
 * when rustc is missing or the build fails (said with `say`), and the shell hooks stay. Two takes building at once each
 * build in a folder of their own and the first rename wins.
 */
export function ensureNativeSlotHooks(base: string, o: { env?: NodeJS.ProcessEnv; root?: string; say?: (s: string) => void } = {}): string | undefined {
  const exe = process.platform === 'win32' ? 'reference-transaction.exe' : 'reference-transaction';
  const sum = createHash('sha256').update(process.platform).update(fs.readFileSync(NATIVE_HOOK_SRC));
  for (const f of NATIVE_HOOK_SHELL) sum.update(fs.readFileSync(path.join(FFU_SLOT_HOOKS, f)));
  const dir = path.join(base, sum.digest('hex').slice(0, 12));
  if (fs.existsSync(path.join(dir, exe))) return dir;
  const say = o.say ?? (() => {});
  const rustc = findRustc(o.env ?? process.env, o.root ?? '');
  if (!rustc) {
    say('ffu-slot: no rustc found, so the slot runs the shell git hooks (about 0.2 s slower per commit on Windows, w6062)\n');
    return undefined;
  }
  const tmp = path.join(base, `.build-${process.pid}-${Date.now()}`);
  try {
    fs.mkdirSync(tmp, { recursive: true });
    for (const f of NATIVE_HOOK_SHELL) {
      fs.copyFileSync(path.join(FFU_SLOT_HOOKS, f), path.join(tmp, f));
      fs.chmodSync(path.join(tmp, f), 0o755);
    }
    const r = spawnSync(rustc.cmd, ['--edition', '2021', '-O', '-C', 'panic=abort', '-C', 'debuginfo=0', '--crate-name', 'reference_transaction', '-o', path.join(tmp, exe), NATIVE_HOOK_SRC], { env: rustc.env, encoding: 'utf8', windowsHide: true, timeout: 300_000 });
    if (r.status !== 0) throw new Error(`rustc: ${(r.stderr || r.error?.message || '').trim().slice(0, 300)}`);
    for (const f of fs.readdirSync(tmp)) if (f.endsWith('.pdb')) fs.rmSync(path.join(tmp, f), { force: true });
    try {
      fs.renameSync(tmp, dir);
    } catch (e) {
      if (!fs.existsSync(path.join(dir, exe))) throw e; // else another take built it first
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    return dir;
  } catch (e) {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
    say(`ffu-slot: could not build the native slot git hook, so the slot runs the shell ones (w6062): ${(e as Error).message}\n`);
    return undefined;
  }
}

/** The folder the shared clone's core.hooksPath names (w6062): the native hooks on Windows when they build, else the shell ones. */
export function slotHooksDir(d: Pick<FfuSlotDeps, 'root' | 'hooks' | 'say'>, platform = process.platform): string {
  if (d.hooks) return d.hooks;
  if (platform !== 'win32') return FFU_SLOT_HOOKS;
  return ensureNativeSlotHooks(nativeSlotHooksBase(d.root), { root: d.root, say: d.say }) ?? FFU_SLOT_HOOKS;
}

/** w6038: `<slot>/holder`, what the hooks read (shell builtins only, no JSON): `holder <session>` and `branch <branch>` lines. */
export const slotHolderFile = (root: string, id: string) => path.join(slotDir(root, id), 'holder');

export function holderText(s: FfuSlot): string {
  return `# Written by FF Factory's ffu-slot with slots.json (w6038): who may run a git write in this slot's checkout.\nholder ${s.holder ?? ''}\nbranch ${s.branch ?? ''}\n`;
}

function writeHolderFiles(root: string, st: FfuSlotState): void {
  for (const s of st.slots) {
    if (!fs.existsSync(slotDir(root, s.id))) continue;
    const f = slotHolderFile(root, s.id);
    const text = holderText(s);
    try {
      if (fs.existsSync(f) && fs.readFileSync(f, 'utf8') === text) continue;
      fs.writeFileSync(`${f}.tmp`, text);
      fs.renameSync(`${f}.tmp`, f);
    } catch {
      // best effort: with no holder file the hooks let every write through, as before w6038
    }
  }
}

/** w6038: parse a holder file; undefined when it cannot be read. */
export function readHolderFile(file: string): { holder: string; branch: string } | undefined {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
  const v = (k: string) => new RegExp(`^${k}[ \\t]*(.*?)\\s*$`, 'm').exec(text)?.[1] ?? '';
  return { holder: v('holder'), branch: v('branch') };
}

/** w6038: the branch a checkout is on, read from its HEAD file (no git runs); '' when detached or unreadable. */
export function checkoutBranch(checkout: string): string {
  try {
    let gd = path.join(checkout, '.git');
    if (fs.statSync(gd).isFile()) gd = path.resolve(checkout, /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(gd, 'utf8'))?.[1] ?? '.git');
    return /^ref: refs\/heads\/(.+?)\s*$/m.exec(fs.readFileSync(path.join(gd, 'HEAD'), 'utf8'))?.[1] ?? '';
  } catch {
    return '';
  }
}

/**
 * w6038: why `what` (a git write) may not run in `cwd` for `session`, as the slot hooks say it (ffuSlotHooks/slot-guard.sh),
 * or undefined: not in a slot's checkout, no session, no holder file, or the session holds the slot and is on its branch
 * (or detached). For ff-pr, whose git runs with FF Factory's hooks and not the slot's.
 */
export function slotWriteRefusal(cwd: string, session: string | undefined, what: string): string | undefined {
  if (!session) return undefined;
  const m = /^(.*\/ffu-sandboxes\/(slot\d+))\/ffu(?:\/|$)/.exec(fwd(path.resolve(cwd)));
  if (!m) return undefined;
  const rec = readHolderFile(path.join(m[1], 'holder'));
  if (!rec) return undefined;
  const checkout = `${m[1]}/ffu`;
  const on = rec.branch || 'origin/main, detached';
  const fix = `Take your own slot and work there: eval "$(ffu-slot take --branch <your branch>)" (ffu-slot where --branch <b> names the one you hold) (w6038).`;
  if (rec.holder !== session) {
    return rec.holder
      ? `ffu-slot: refused: ${what} in ffu slot ${m[2]} (${checkout}), which session ${rec.holder} holds on branch ${on}; you are session ${session}. That is another worker's checkout. ${fix}`
      : `ffu-slot: refused: ${what} in ffu slot ${m[2]} (${checkout}), which no session holds (released; last on branch ${on}); you are session ${session}. ${fix}`;
  }
  const cur = rec.branch ? checkoutBranch(checkout) : '';
  if (cur && cur !== rec.branch) return `ffu-slot: refused: ${what} on branch ${cur} in ffu slot ${m[2]} (${checkout}): your session ${session} holds this slot for branch ${rec.branch}, and ffu-slot recorded no other. Go back with git switch ${rec.branch}, or take a slot for ${cur}: eval "$(ffu-slot take --branch ${cur})" (w6038).`;
  return undefined;
}

/** w7548: the lock stayed held past LOCK_WAIT_MS; `take --wait` looks again within its own limit instead of giving up. */
export class LockBusy extends Error {}

/**
 * w10397: the shared clone's fetch from GitHub failed or ran past NET_GIT_LIMIT_MS, so a checkout would be handed over without
 * the branch's newest commits. A LockBusy: `take --wait` and the daemon's lease look again within the wait.
 */
export class OriginUnread extends LockBusy {}

/**
 * w10397: the longest one GitHub call (fetch, ls-remote, push) may take. They run under the slots' lock, where the limit was
 * 20 min: on LothDesktop (2026-12-23) one take held the lock 10:41:34-10:54:33Z with 18 others behind it. A guess: a fetch of
 * a few branches takes seconds, and minutes only where the computer or the network is stuck.
 */
export const NET_GIT_LIMIT_MS = 2 * 60_000;

/** w10397: when the last fetch that worked began (ms), so a take knows whether one begun after it asked already brought its commits. */
const fetchBeganFile = (root: string) => path.join(repoDir(root), 'ff-fetch-began');
function fetchBegan(root: string): number {
  try {
    return Number(fs.readFileSync(fetchBeganFile(root), 'utf8')) || 0;
  } catch {
    return 0;
  }
}

/** w10397: marks a fetch that failed (its mtime), so the takes behind it do not each wait for the same failure under the lock. */
const fetchFailedFile = (root: string) => path.join(repoDir(root), 'ff-fetch-failed');

/** Whether git arguments talk to origin (GitHub), not to another folder of this machine. */
export function talksToOrigin(args: string[]): boolean {
  const sub = args[splitGlobal(args).sub];
  return sub === 'ls-remote' || sub === 'push' || (sub === 'fetch' && args.at(-1) === 'origin');
}

/** w7548: the process id the lock's owner file names (`<session> <time> pid=<n>`), if it names one. */
/** w11177: long work under the slots' lock shows it goes on, so no other take calls the lock stale (LOCK_STALE_MS). */
function stillHoldsLock(root: string): void {
  const lock = path.join(slotsBase(root), SLOTS_LOCK.lock);
  if (lockOwnerPid(lock) !== process.pid) return;
  try {
    fs.utimesSync(lock, new Date(), new Date());
  } catch {
    // taken over or just released: nothing to keep
  }
}

function lockOwnerPid(lock: string): number | undefined {
  try {
    const m = /\bpid=(\d+)\b/.exec(fs.readFileSync(path.join(lock, 'owner'), 'utf8'));
    return m ? Number(m[1]) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The lock every change to the slots takes: a folder made atomically, taken over when older than LOCK_STALE_MS, or at once
 * when the process its owner file names no longer runs (w7548: a take stopped mid-change, TaskStop or Ctrl-C, ran no
 * `finally`, and w7540 found the lock still held in its session's name). Contenders queue by ticket (`.lock-line/<time>-<pid>`)
 * and only the oldest whose process runs tries for it, so a repeat taker never jumps ahead (w7548: w7539's take waited out
 * LOCK_WAIT_MS while others kept retaking it).
 */
/** w7548: the Windows file errors of a file another process has open or is deleting, which pass in a moment. */
export function fileBusy(e: unknown): boolean {
  const code = (e as NodeJS.ErrnoException | undefined)?.code;
  return code === 'EPERM' || code === 'EBUSY' || code === 'EACCES';
}

/** w10397: a lock held at least this long is said, so the daemon's log names the hold (ffuSlotRpcHandler). */
export const LOCK_LONG_MS = 30_000;
export const LOCK_LONG_TAG = "held the slots' lock for";

/**
 * w10397: the looks' own lock (`.look-lock`, `.look-line`), beside the slots' lock. A take fetches the shared clone and judges
 * the slots (git runs, a process list) under this one, one take at a time as before, so a release, a sweep or a hand-over
 * never waits behind that. On LothDesktop and BEAST (2026-12-23, CPU at 100%) refused takes held the slots' lock 31-201 s with
 * it. Order: a process never waits for one of the two while it holds the other.
 */
export const LOOK_LOCK = { lock: '.look-lock', line: '.look-line', tag: 'looked at the slots for' } as const;
const SLOTS_LOCK = { lock: '.lock', line: '.lock-line', tag: LOCK_LONG_TAG } as const;

/** w10397: `d` with the time its git runs and process lists take added up, and those said slowest first. */
function timedRuns(d: FfuSlotDeps): { restore: () => void; slowest: () => string } {
  const spent = new Map<string, { n: number; ms: number }>();
  const { git, procs } = d;
  const time = <R>(what: string, run: () => R): R => {
    const from = d.now();
    try {
      return run();
    } finally {
      const e = spent.get(what) ?? { n: 0, ms: 0 };
      spent.set(what, { n: e.n + 1, ms: e.ms + d.now() - from });
    }
  };
  d.git = (args, cwd, env) => time(`git ${args[splitGlobal(args).sub] ?? ''}${talksToOrigin(args) ? ' (GitHub)' : ''}`, () => git(args, cwd, env));
  if (procs) d.procs = () => time('process list', procs);
  return {
    restore: () => {
      d.git = git;
      d.procs = procs;
    },
    slowest: () =>
      [...spent]
        .sort((a, b) => b[1].ms - a[1].ms)
        .slice(0, 4)
        .map(([what, e]) => `${what} x${e.n} ${(e.ms / 1000).toFixed(1)} s`)
        .join(', '),
  };
}

function withLock<T>(d: FfuSlotDeps, fn: () => T, waiting?: () => void, kind: typeof SLOTS_LOCK | typeof LOOK_LOCK = SLOTS_LOCK): T {
  const lock = path.join(slotsBase(d.root), kind.lock);
  const line = path.join(slotsBase(d.root), kind.line);
  fs.mkdirSync(line, { recursive: true });
  const pid = d.pid ?? process.pid;
  const runs = d.pidRuns ?? pidRuns;
  const ticket = path.join(line, `${String(d.now()).padStart(15, '0')}-${String(pid).padStart(10, '0')}-${Math.random().toString(36).slice(2, 8)}`);
  // w7548 (EPERM on LothDesktop): on Windows a ticket another contender is deleting stays "delete pending" while anyone has
  // it open, and opening it then fails EPERM; a stamp that hits that (or EBUSY/EACCES from an antivirus or indexer) is skipped,
  // and the next one writes the ticket again under the same name, so the place in line is kept.
  const stamp = (first = false) => {
    try {
      fs.writeFileSync(ticket, `${d.session} pid=${pid} seen=${d.now()}\n`);
    } catch (e) {
      if (first || !fileBusy(e)) throw e;
    }
  };
  stamp(true);
  const until = Math.min(d.now() + LOCK_WAIT_MS, d.lockUntil ?? Infinity);
  let told = false;
  let held = false;
  let busyTries = 0;
  try {
    for (;;) {
      // The oldest ticket whose process runs goes first; a gone process's ticket (or one older than any wait could be) is dropped.
      const first = fs
        .readdirSync(line)
        .sort()
        .find((t) => {
          const full = path.join(line, t);
          if (full === ticket) return true;
          const m = /^(\d+)-(\d+)-/.exec(t);
          let seen = m ? Number(m[1]) : 0;
          let at: string | undefined;
          try {
            at = /seen=(\d+)/.exec(fs.readFileSync(full, 'utf8'))?.[1];
          } catch (e) {
            if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; // gone between the list and the read
            if (!fileBusy(e)) throw e;
          }
          if (at !== undefined) seen = Number(at);
          else {
            // An empty read is a ticket caught mid-rewrite (writeFileSync truncates first), and an unreadable one is being
            // written or deleted: both are aged by when the file last changed, so a live waiter reads as just stamped and a
            // dead one still ages out (review w7566). Falling back to the time in its name dropped live waiters of over a
            // minute, whose next stamp then failed EPERM on Windows (w7548).
            try {
              const st = fs.statSync(full, { throwIfNoEntry: false });
              if (!st) return false;
              seen = st.mtimeMs;
            } catch (e) {
              if (!fileBusy(e)) throw e;
            }
          }
          if (!m || !runs(Number(m[2])) || d.now() - seen > TICKET_FRESH_MS) {
            try {
              fs.rmSync(full, { force: true });
            } catch (e) {
              if (!fileBusy(e)) throw e;
            }
            return false;
          }
          return true;
        });
      if (first === undefined || path.join(line, first) === ticket) {
        let made = false;
        try {
          fs.mkdirSync(lock);
          made = true;
          fs.writeFileSync(path.join(lock, 'owner'), `${d.session} ${new Date(d.now()).toISOString()} pid=${pid}\n`);
          held = true;
          break;
        } catch (e) {
          const code = (e as NodeJS.ErrnoException).code;
          if (made) {
            // Review w7568: the owner file could not be written. The lock is ours but names nobody, so this take (and everyone
            // after it) would wait behind it until it went stale: remove it, and try again on the next poll if that was busy.
            try {
              fs.rmSync(lock, { recursive: true, force: true });
            } catch (r) {
              if (!fileBusy(r)) throw r;
            }
            if (!fileBusy(e)) throw e;
          } else if (code !== 'EEXIST' && !fileBusy(e)) throw e;
          // Review w7566: on Windows a lock folder another contender just removed can stay delete-pending for a moment; one
          // that keeps failing is a real permissions problem, said with its code (review w7568), not as a held lock.
          busyTries = fileBusy(e) ? busyTries + 1 : 0;
          if (busyTries >= LOCK_BUSY_TRIES) {
            if (slotsFolderClosed(d.root)) throw new Error(`only the daemon may write in ${fwd(slotsBase(d.root))} (ffuSlotsLock), and this agent does not ask it for slots: its agent must start again (w11592)`);
            throw new Error(`the ffu slots' lock ${lock} could not be made: ${code} ${busyTries} times in a row (check that folder's permissions)`);
          }
          const st = fileBusy(e) ? undefined : fs.statSync(lock, { throwIfNoEntry: false });
          const owner = lockOwnerPid(lock);
          if (st && (d.now() - st.mtimeMs > LOCK_STALE_MS || (owner !== undefined && !runs(owner)))) {
            d.say(`ffu-slot: took over the slots' lock: ${owner !== undefined && !runs(owner) ? `its owner (process ${owner}) no longer runs` : `held over ${LOCK_STALE_MS / 60_000} min`}\n`);
            fs.rmSync(lock, { recursive: true, force: true });
            continue;
          }
        }
      }
      if (d.now() > until) throw new LockBusy(`the ffu slots' lock ${lock} stayed held for ${LOCK_WAIT_MS / 60_000} min`);
      if (!told) d.say(`ffu-slot: waiting for another worker's ${kind === LOOK_LOCK ? 'look at the slots' : 'slot change'} (${lock})\n`);
      told = true;
      d.sleep(LOCK_POLL_MS);
      stamp();
      waiting?.();
    }
  } finally {
    try {
      fs.rmSync(ticket, { force: true });
    } catch (e) {
      if (!fileBusy(e)) throw e; // another contender reading it; it drops it once this pid is gone or it goes stale
    }
  }
  const from = d.now();
  const timed = timedRuns(d);
  try {
    return fn();
  } finally {
    timed.restore();
    if (held) fs.rmSync(lock, { recursive: true, force: true });
    const took = d.now() - from;
    if (took >= LOCK_LONG_MS) d.say(`ffu-slot: ${kind.tag} ${Math.round(took / 1000)} s${timed.slowest() ? ` (${timed.slowest()})` : ''}\n`);
  }
}

/**
 * w11640: why a take, a release or a sweep is under way now, or undefined: a live process holds or waits for the slots' lock or the
 * looks' lock. `ours`: the owner text of a lock the caller holds itself. A lock or ticket of a stopped process counts only for the
 * slots' lock, which nobody can hold until the next take clears it.
 */
export async function slotTakeUnderWay(root: string, o: { ours?: string; now?: () => number; runs?: (pid: number) => boolean } = {}): Promise<string | undefined> {
  const now = o.now ?? Date.now;
  const runs = o.runs ?? pidRuns;
  const base = slotsBase(root);
  for (const kind of [SLOTS_LOCK, LOOK_LOCK]) {
    const lock = path.join(base, kind.lock);
    const st = await fs.promises.stat(lock).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : e));
    if (st instanceof Error) return `${kind.lock} could not be read (${(st as NodeJS.ErrnoException).code ?? st.message})`;
    if (st) {
      const text = await fs.promises.readFile(path.join(lock, 'owner'), 'utf8').catch(() => '');
      const pid = /\bpid=(\d+)\b/.exec(text)?.[1];
      const dead = now() - st.mtimeMs > LOCK_STALE_MS || (pid !== undefined && !runs(Number(pid)));
      const who = text.trim() || 'a process not named yet';
      if (!(o.ours && text === o.ours)) {
        if (!dead) return `a take, a release or a sweep is under way (${kind.lock} held by ${who})`;
        if (kind === SLOTS_LOCK) return `the slots' lock was left behind by a stopped process (${who}); the next ffu-slot take or sweep clears it`;
      }
    }
    for (const t of await fs.promises.readdir(path.join(base, kind.line)).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? [] : [e]))) {
      if (typeof t !== 'string') return `${kind.line} could not be read (${t.code ?? t.message})`;
      const full = path.join(base, kind.line, t);
      const seen = await fs.promises.stat(full).catch((e: NodeJS.ErrnoException) => (e.code === 'ENOENT' ? undefined : { mtimeMs: now() }));
      const pid = /^\d+-(\d+)-/.exec(t)?.[1];
      if (seen && pid && runs(Number(pid)) && now() - seen.mtimeMs <= TICKET_FRESH_MS) return `a take, a release or a sweep is under way (process ${Number(pid)} waits in ${kind.line})`;
    }
  }
  return undefined;
}

export interface SlotsLockHold {
  /** The owner text this hold wrote, for slotTakeUnderWay. */
  ours: string;
  /** Whether the lock is still this hold's. */
  holds: () => Promise<boolean>;
  release: () => Promise<void>;
}

/**
 * w11640: the slots' lock held by the daemon across an async delete (withLock blocks its thread, which on the daemon's loop would
 * stop everything). It never takes over a lock and never goes before a waiting take: it waits up to `waitMs` for all of them to be
 * done, then says why it did not get it. The lock's time is kept fresh while it is held, so no take calls it stale.
 */
export async function holdSlotsLock(root: string, who: string, o: { waitMs?: number; pid?: number; runs?: (pid: number) => boolean } = {}): Promise<SlotsLockHold | { why: string }> {
  const lock = path.join(slotsBase(root), SLOTS_LOCK.lock);
  const ownerFile = path.join(lock, 'owner');
  const until = Date.now() + (o.waitMs ?? 30_000);
  for (;;) {
    let why = await slotTakeUnderWay(root, { runs: o.runs });
    if (!why) {
      const ours = `${who} ${new Date().toISOString()} pid=${o.pid ?? process.pid}\n`;
      try {
        await fs.promises.mkdir(lock);
        try {
          await fs.promises.writeFile(ownerFile, ours);
        } catch (e) {
          await fs.promises.rm(lock, { recursive: true, force: true }).catch(() => {});
          throw e;
        }
        const holds = async () => (await fs.promises.readFile(ownerFile, 'utf8').catch(() => '')) === ours;
        const beat = setInterval(() => void holds().then((mine) => (mine ? fs.promises.utimes(lock, new Date(), new Date()) : undefined)).catch(() => {}), 60_000);
        beat.unref();
        return {
          ours,
          holds,
          release: async () => {
            clearInterval(beat);
            if (await holds()) await fs.promises.rm(lock, { recursive: true, force: true, maxRetries: 5 });
          },
        };
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST' && !fileBusy(e)) throw e;
        why = `the slots' lock could not be taken (${(e as NodeJS.ErrnoException).code})`;
      }
    }
    if (Date.now() >= until) return { why };
    await new Promise((r) => setTimeout(r, LOCK_POLL_MS));
  }
}

/** Why a slot's checkout holds work no one else may take over, or undefined when it holds none. */
export function checkoutWork(d: FfuSlotDeps, id: string): string | undefined {
  const wt = slotCheckout(d.root, id);
  if (!fs.existsSync(wt)) return undefined;
  // --no-optional-locks: a plain status rewrites the index, which slotLastUsed reads as the holder's own use (w5885)
  // w7089: in its own work tree and git folder, not one its config names (server/checkoutPin.ts).
  const pin = { ...NO_GIT_REWRITES, ...readPinEnv({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root)) };
  const st = d.git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'], wt, pin);
  if (st.code !== 0) return `its checkout cannot be read (git status: ${st.err.trim().slice(0, 160)})`;
  if (st.out.trim()) return `its checkout has ${st.out.trim().split('\n').length} uncommitted change(s)`;
  return unpushed(d, id);
}

/** Why the commit a slot's checkout is on is nowhere on origin (or cannot be read); undefined when it is, or there is no checkout. */
function unpushed(d: FfuSlotDeps, id: string): string | undefined {
  const wt = slotCheckout(d.root, id);
  if (!fs.existsSync(path.join(wt, '.git'))) return undefined;
  const pin = { ...NO_GIT_REWRITES, ...readPinEnv({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root)) };
  const ahead = d.git(['log', '--oneline', '-n', '1', 'HEAD', '--not', '--remotes'], wt, pin);
  if (ahead.code !== 0) return `its commits cannot be read (git log: ${ahead.err.trim().slice(0, 160)})`;
  if (ahead.out.trim()) return `its checkout has commits on no branch of origin (${ahead.out.trim()})`;
  return undefined;
}

/** `unpushed`, but not for a commit a rescue branch of the shared clone already has: a rescue that could not be pushed is saved all the same (w11639). */
function unsaved(d: FfuSlotDeps, id: string): string | undefined {
  const ahead = unpushed(d, id);
  if (!ahead) return undefined;
  const wt = slotCheckout(d.root, id);
  const head = d.git(['rev-parse', 'HEAD'], wt, { ...NO_GIT_REWRITES, ...readPinEnv({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root)) });
  if (head.code !== 0) return ahead;
  const kept = d.git(['rev-list', '-n', '1', head.out.trim(), '--not', '--remotes', '--glob=refs/heads/rescue/*'], repoDir(d.root));
  return kept.code === 0 && !kept.out.trim() ? undefined : ahead;
}

/**
 * w7295: why a slot's checkout holds changes a reset or a clean would lose (uncommitted or untracked files), or why its status
 * cannot be read; undefined when it holds none (or has no checkout yet). Commits are not counted: `unpushed` looks at those.
 */
export function uncommitted(d: FfuSlotDeps, id: string): string | undefined {
  const wt = slotCheckout(d.root, id);
  if (!fs.existsSync(path.join(wt, '.git'))) return undefined;
  dropLeftoverPointer(wt);
  const st = d.git(['--no-optional-locks', 'status', '--porcelain', '--untracked-files=normal'], wt, { ...NO_GIT_REWRITES, ...readPinEnv({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root)) });
  if (st.code !== 0) return `its checkout cannot be read (git status: ${st.err.trim().slice(0, 160)})`;
  return st.out.trim() ? `its checkout has ${st.out.trim().split('\n').length} uncommitted change(s)` : undefined;
}

/**
 * w8597 (fourth review: a holder's source edit after a contended free counted as no use, and the next take reset its checkout):
 * the newest modification time of the files `git status` lists in a slot's checkout, 0 when none or unreadable. A deleted file
 * has no time and counts as nothing.
 */
export function editedAt(d: FfuSlotDeps, id: string): number {
  const wt = slotCheckout(d.root, id);
  if (!fs.existsSync(path.join(wt, '.git'))) return 0;
  dropLeftoverPointer(wt);
  const st = d.git(['--no-optional-locks', 'status', '--porcelain', '-z', '--untracked-files=normal'], wt, { ...NO_GIT_REWRITES, ...readPinEnv({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root)) });
  if (st.code !== 0) return 0;
  const parts = st.out.split('\0');
  let newest = 0;
  for (let i = 0; i < parts.length; i++) {
    const e = parts[i];
    if (e.length < 4) continue;
    if (/^[RC]/.test(e)) i++; // a rename or copy: the next entry is its old name
    try {
      newest = Math.max(newest, fs.statSync(path.join(wt, e.slice(3))).mtimeMs);
    } catch {
      // deleted: no time
    }
  }
  return newest;
}

/**
 * When the slot was last used (ms): the newest of its take, its checkout's git files (the index git status refreshes, HEAD,
 * the reflog) and its target's profile folders (cargo adds files there on a build). A proxy: an edit no command has looked
 * at yet does not count, so the limits above are long.
 */
export function slotLastUsed(d: FfuSlotDeps, s: FfuSlot): number {
  let t = Math.max(Date.parse(s.usedAt ?? '') || 0, Date.parse(s.takenAt ?? '') || 0);
  const ran = s.holder ? readRuns(d.root)[s.id] : undefined;
  if (ran?.holder === s.holder) t = Math.max(t, Math.min(Date.parse(ran?.at ?? '') || 0, d.now()));
  const m = (p: string) => {
    const st = fs.statSync(p, { throwIfNoEntry: false });
    if (st && st.mtimeMs > t) t = st.mtimeMs;
  };
  // git names a worktree's folder in the shared clone after the checkout's folder ("ffu", then "ffu1", ...): read its .git file
  // w5616: a slot clone's git folder is its .git folder itself
  const dot = path.join(slotCheckout(d.root, s.id), '.git');
  const dotSt = fs.statSync(dot, { throwIfNoEntry: false });
  const gd = dotSt?.isDirectory() ? dot : dotSt?.isFile() ? /^gitdir:\s*(.+?)\s*$/m.exec(fs.readFileSync(dot, 'utf8'))?.[1] : undefined;
  if (gd) for (const f of ['index', 'HEAD', path.join('logs', 'HEAD')]) m(path.resolve(slotCheckout(d.root, s.id), gd, f));
  const tgt = slotTarget(d.root, s.id);
  // w8597: build/ (build scripts' output) and incremental/ too, which a build adds to without touching deps/ at first
  for (const prof of ['debug', 'release', 'bench']) for (const sub of ['', '.fingerprint', 'deps', 'build', 'incremental']) m(path.join(tgt, prof, sub));
  return t;
}

/**
 * w10898: when the daemon last saw each held slot run something, or its holder with a timed ticket. A run of a finished build
 * writes nothing in the slot, so by its files alone a slot whose worker times one leg after another looks unused since the
 * build, and is freed in the minutes between two legs (biscuit, 2026-12-24 14:06Z).
 */
const runsFile = (root: string) => path.join(slotsBase(root), 'runs.json');
type SlotRuns = Record<string, { holder: string; at: string } | undefined>;
function readRuns(root: string): SlotRuns {
  try {
    const v = JSON.parse(fs.readFileSync(runsFile(root), 'utf8')) as unknown;
    return v && typeof v === 'object' ? (v as SlotRuns) : {};
  } catch {
    return {}; // none yet, or unreadable: the slot's files alone say it
  }
}

/** The daemon's look every slot report (2 min). Not for a holder that is gone: a process it left would keep the slot for good. */
function noteRuns(d: FfuSlotDeps, st: FfuSlotState, c: SlotJudging): void {
  if (d.session) return;
  const runs = readRuns(d.root);
  let news = false;
  for (const s of st.slots) {
    if (!s.holder || !(d.facts?.live.includes(s.holder) || d.facts?.resumable?.includes(s.holder))) continue;
    if (d.now() - slotLastUsed(d, s) < FFU_SLOT_CONTENDED_WAIT_MS) continue; // written to lately: no process list for it
    const use = slotInUse(d, s, c.procs?.());
    if (!use || use === 'unknown') continue;
    runs[s.id] = { holder: s.holder, at: new Date(d.now()).toISOString() };
    news = true;
  }
  if (!news) return;
  try {
    writeFresh(runsFile(d.root), `${JSON.stringify(runs)}\n`, true);
  } catch (e) {
    d.say(`ffu-slot: runs.json not written: ${(e as Error).message}\n`);
  }
}

/** w8597: the forms a command line names a slot folder in: `V:/ffw/...` (and `V:\...`, mentions folds it) and Git Bash's `/v/ffw/...`. */
function slotPathForms(p: string): string[] {
  const f = p.replace(/\\/g, '/').replace(/\/{2,}/g, '/').replace(/\/+$/, '').toLowerCase();
  const m = /^([a-z]):(\/.*)$/.exec(f);
  return m ? [f, `/${m[1]}${m[2]}`] : [f];
}

/** w8597: whether `cmd` names `p` or something inside it (not merely a longer name starting the same). */
export function namesPath(cmd: string, p: string): boolean {
  const c = cmd.replace(/\\/g, '/').replace(/(?<!^)\/{2,}/g, '/').toLowerCase();
  for (const n of slotPathForms(p)) for (let i = c.indexOf(n); i >= 0; i = c.indexOf(n, i + 1)) if (i + n.length === c.length || /["'\s/;:)&|=,<>\]}$`]/.test(c[i + n.length]!)) return true;
  return false;
}

/**
 * w8597: why slot `s` is in use by a running process (a build writing into its target, a test binary running from it, a shell
 * whose command works in its checkout), 'unknown' when the process list cannot be read, or undefined when nothing names it.
 * A slot in use is never freed: freeing it would reset a checkout and target under a running build. w10898: nor is one whose
 * holder (or, freed since, whose last one) has an exclusive bench ticket running or in line: its legs run the slot's builds.
 */
export function slotInUse(d: FfuSlotDeps, s: FfuSlot, procs: string[] | undefined): string | undefined {
  const who = s.holder ?? s.freedFrom;
  const timed = who ? d.timedTicket?.(who) : undefined;
  if (timed) return `its worker has a timed run going or in line (${timed.slice(0, 100)})`;
  if (!procs) return 'unknown';
  const dir = path.join(slotsBase(d.root), s.id);
  const user = procs.find((c) => namesPath(c, dir));
  return user ? `a running process uses it (${user.trim().slice(0, 140)})` : undefined;
}

/** w8597: the highest priority of the open requests a session works on, as the portal last said (cleanup facts), else normal. */
export function sessionPriority(f: CleanupFacts | undefined, session: string): number {
  const o = f?.owners?.[session];
  if (!o) return f?.asleep?.[session]?.rank ?? priorityRank('normal'); // w10397: its own portal's daemon's word on file
  // seventh review: a stalled request is open here too, as holderState counts it
  const open = o.requests.filter((r) => (WORK_OPEN as readonly string[]).includes(r.status) || r.status === 'stalled');
  const mine = open.some((r) => r.with) ? open.filter((r) => r.with) : open;
  return mine.length ? Math.max(...mine.map((r) => priorityRank(r.priority ?? 'normal'))) : priorityRank('normal');
}

/** Whether the holder is on no open request, or every request it works on waits (blocked, a question, queued), as the portal last said. */
function holderState(f: CleanupFacts, holder: string): 'finished' | 'waiting' | 'working' | 'unknown' {
  if (!f.connected || !f.owners) return 'unknown';
  const o = f.owners[holder];
  if (!o) return 'finished';
  const open = o.requests.filter((r) => ['new', 'question', 'queued', 'blocked', 'active', 'stalled'].includes(r.status));
  const mine = open.some((r) => r.with) ? open.filter((r) => r.with) : open;
  if (!mine.length) return 'finished';
  return mine.every((r) => ['question', 'queued', 'blocked', 'stalled'].includes(r.status)) ? 'waiting' : 'working';
}

/**
 * w11639: another worker's request, still open, that a slot's build output is from (its last holder comes back to that branch),
 * as the portal says; undefined when there is none, or nobody can say. Under the shared cache a target is thrown away anyway.
 */
function neededBy(d: FfuSlotDeps, s: FfuSlot): string | undefined {
  const last = s.holder ?? s.freedFrom ?? s.lastHolder;
  // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
  if (d.share || !d.facts || !last || last === d.session || !['waiting', 'working'].includes(holderState(d.facts, last)) || !fs.existsSync(slotTarget(d.root, s.id))) return undefined;
  const open = d.facts.owners![last]!.requests.filter((r) => ['new', 'question', 'queued', 'blocked', 'active', 'stalled'].includes(r.status)).map((r) => r.id);
  return `${last}'s work on ${open.join(', ')}${s.branch ? ` (${s.branch})` : ''}`;
}

const mins = (ms: number) => `${Math.round(ms / 60_000)} min`;

/** w10898: whether the portal said, since the hold began, that the holder's turn is over and it waits on CI (SessionOwner.ciWait; never from an older portal). */
function waitsOnCi(f: CleanupFacts | undefined, s: FfuSlot): boolean {
  return !!f?.connected && !!s.holder && !!f.owners?.[s.holder]?.ciWait && (Date.parse(s.takenAt ?? '') || 0) <= (Date.parse(f.ownersAt ?? f.at) || 0);
}

/** w6484: whether `holder` still runs, as fresh cleanup facts say; not known counts as running (nothing is freed on a guess). */
function holderRuns(d: FfuSlotDeps, holder: string): boolean {
  const f = d.facts;
  return !f?.at || d.now() - Date.parse(f.at) > FACTS_FRESH_MS || f.live.includes(holder);
}

/**
 * Whether another worker may take `s` now, and if not why. `rescue` is set when the slot is free only once its holder's work
 * is saved (rescueWork): a finished holder, or one stopped, waiting or idle past its limit (w5885).
 */
export function slotFree(d: FfuSlotDeps, s: FfuSlot, o: SlotJudging = {}): { free: boolean; why: string; rescue?: string; contended?: boolean; ciWait?: boolean } {
  if (!s.holder) {
    // w8597 (second review): a running holder freed on the contended limits is not told; if it wrote there since, or a process
    // uses the slot, the next take would reset it under that work. Kept until it goes unused for the limit again.
    if (s.freedContended && s.freedFrom) {
      const when = s.freedOnCi ? 'as it waited on CI' : 'while others waited';
      // fourth review: an edit in its checkout counts as use too (the free left it clean: its work was rescued first)
      const used = Math.max(slotLastUsed(d, s), editedAt(d, s.id));
      const freedAt = Date.parse(s.freedAt ?? '') || 0;
      if (used > freedAt && d.now() - used < FFU_SLOT_CONTENDED_IDLE_MS) return { free: false, why: `freed from ${s.freedFrom} ${when}, but written to ${mins(d.now() - used)} ago since, so kept for it` };
      const recent = !!d.facts && (d.facts.live.includes(s.freedFrom) || !knowsWorker(d.facts, s.freedFrom)) && d.now() - used < FFU_SLOT_IDLE_MS;
      const u = slotInUse(d, s, (o.procs ?? d.procs)?.());
      if (u && u !== 'unknown' && (recent || d.now() - used < FFU_SLOT_IDLE_MS)) return { free: false, why: `freed from ${s.freedFrom} ${when}, but ${u}` };
      // fourth review: an unreadable list proves nothing unused, as for a held slot
      if (u === 'unknown' && recent) return { free: false, why: `freed from ${s.freedFrom} ${when}, but the process list cannot be read, so kept for it while it runs` };
      // Third review: a partial view (a Low take) cannot see a Medium holder's processes. It takes the slot only within
      // FREED_FRESH_MS of the daemon's last whole-view check (the free, then each report's sweep: fourth review, so a waiter back
      // from a check-in still gets it), once the old holder no longer runs, or after 2 h unused.
      const sinceCheck = d.now() - Math.max(freedAt, Date.parse(s.freedChecked ?? '') || 0);
      if ((o.partial ?? d.partialView)?.() && sinceCheck > FREED_FRESH_MS && recent)
        return { free: false, why: `freed from ${s.freedFrom} ${when}, last found unused by the daemon ${mins(sinceCheck)} ago, and this take sees only part of the processes, so kept for it` };
    }
    // w6484 (w6510's review of #1500): a holder a sweep freed while it was stopped may resume and edit its old checkout, which
    // the next take would reset; work found in a released slot is saved on a rescue branch first.
    const left = s.freedFrom ? checkoutWork(d, s.id) : undefined;
    return left ? { free: true, why: `released; ${left} (${s.freedFrom}'s, after a sweep freed it), saved on a rescue branch first`, rescue: left } : { free: true, why: 'released' };
  }
  if (s.holder === d.session) return { free: true, why: `yours${s.branch ? ` (on ${s.branch})` : ''}` };
  const f = d.facts;
  if (!f || !f.at || d.now() - Date.parse(f.at) > FACTS_FRESH_MS) return { free: false, why: `held by ${s.holder} (whether it runs is not known: no fresh cleanup-facts.json)` };
  // w11545: the other daemon on this root has not said which of its workers run or wait
  if (f.peersUnknown) return { free: false, why: `held by ${s.holder} (whether it is done is not known: ${f.peersUnknown})` };
  // w9027: facts written before this hold began cannot speak of its holder. On biscuit, 2026-12-12, 30177eae (w8839) took
  // slot1 at 08:04:34Z as a new session the portal had not yet listed among the machine's owners, and e5576da7's take 3 s
  // later freed it as "held by 30177eae, which is on no open request": both then wrote in one checkout. A holder whose take
  // is newer than the facts' list of running sessions counts as running, and one newer than the portal's owners is not
  // judged finished (its request is not known yet); the idle limits still free it.
  const taken = Date.parse(s.takenAt ?? '') || 0;
  const live = f.live.includes(s.holder) || taken > Date.parse(f.at);
  // w11545: a holder this portal does not know is never judged finished, stopped or idle: it may work for a project's own portal, and a
  // take would reset its checkout. (A take newer than the facts counts as running until they are written again.)
  // w11573: but one of a project disconnected here has no portal left to end its hold: free once nothing used the slot for the limit, its work saved first.
  const gone = !!f.retired?.includes(s.holder) && !live;
  if (!(taken > Date.parse(f.at)) && !knowsWorker(f, s.holder) && !gone) return { free: false, why: `held by ${s.holder}: ${unknownWorkerWhy(s.holder)}` };
  const said = holderState(f, s.holder);
  const state = said === 'finished' && taken > (Date.parse(f.ownersAt ?? f.at) || 0) ? 'unknown' : said;
  const idle = d.now() - slotLastUsed(d, s);
  // w7548: the checkout's git status is read only when the answer needs it: a running holder using its slot (the usual
  // answer while workers wait) costs no git, so a refused take holds the lock for less.
  let known: { work: string | undefined } | undefined;
  const workOf = () => (known ??= { work: checkoutWork(d, s.id) }).work;
  const free = (why: string) => { const work = workOf(); return work ? { free: true, why: `${why}; ${work}, saved on a rescue branch first`, rescue: work } : { free: true, why: `${why}, and its work is pushed` }; };
  // w8597: a slot a running process names on its command line is never taken from its holder (a build, a test binary); the
  // list is read only when a rule below would free the slot. Unreadable: the older rules go on as before, the shorter not.
  let inUse: { why: string | undefined } | undefined;
  const useOf = () => (inUse ??= { why: slotInUse(d, s, (o.procs ?? d.procs)?.()) }).why;
  let stands: { why: string | undefined; read: boolean } | undefined;
  const paused = () => {
    if (stands) return stands;
    try {
      stands = { why: d.pausedBuild?.(s.holder!) ? 'its build is paused' : undefined, read: true };
    } catch {
      stands = { why: 'whether its build is paused cannot be read', read: false };
    }
    return stands;
  };
  const busy = (): { free: false; why: string } | undefined => {
    const u = useOf();
    // w10898: a paused cargo may name no slot; an unreadable list of them changes nothing here
    const p = paused();
    const why = u && u !== 'unknown' ? u : p.read ? p.why : undefined;
    return why ? { free: false, why: `held by ${s.holder}, used ${mins(idle)} ago by the slot's files, but ${why}` } : undefined;
  };
  // w8597 (second review): on the older rules a process keeps the slot while its holder runs or the slot was used within
  // FFU_SLOT_IDLE_MS; a leftover process naming a gone holder's slot unused for longer keeps it no more
  const keep = () => (live || idle < FFU_SLOT_IDLE_MS ? busy() : undefined);
  if (gone && !knowsWorker(f, s.holder)) {
    if (idle < FFU_SLOT_IDLE_MS) return { free: false, why: `held by ${s.holder}, whose project was disconnected from this computer, used ${mins(idle)} ago: free once unused for ${mins(FFU_SLOT_IDLE_MS)}` };
    return busy() ?? free(`held by ${s.holder}, whose project was disconnected from this computer`);
  }
  if (state === 'finished') return keep() ?? free(`held by ${s.holder}, which is on no open request`);
  // w10898: it waits on CI with all of it pushed: free now, before anyone asks. Never on a guess: a partial view, an unreadable
  // process list, a build that runs or stands paused, or anything not pushed leaves it to the rules below.
  if (live && state === 'waiting' && waitsOnCi(f, s) && !o.waiting?.has(s.holder) && idle > FFU_SLOT_CI_WAIT_IDLE_MS && !(o.partial ?? d.partialView)?.()) {
    const p = paused().why;
    if (p) return { free: false, why: `held by ${s.holder}, which waits on CI, but ${p}` };
    if (!useOf() && !workOf()) return { ...free(`held by ${s.holder}, which waits on CI, unused for ${mins(idle)}, no process uses it`), ciWait: true };
  }
  // fourth review: never a holder of a higher priority than every worker asking (strict priority)
  if (o.contended && state !== 'unknown' && !o.waiting?.has(s.holder) && !(o.top !== undefined && sessionPriority(f, s.holder) > o.top)) {
    const limit = !live || state === 'waiting' ? FFU_SLOT_CONTENDED_WAIT_MS : FFU_SLOT_CONTENDED_IDLE_MS;
    // a partial view (a Low worker's own take) never frees on these limits: the daemon's report and sweep, at Medium, do
    // fifth review: past the limit by git and target times, the checkout's edits count too (one git status, only here)
    if (idle > limit && !(o.partial ?? d.partialView)?.() && d.now() - editedAt(d, s.id) > limit) {
      const b = busy();
      if (b) return b;
      if (!useOf()) return { ...free(`held by ${s.holder}, ${!live ? 'stopped' : state === 'waiting' ? 'which waits' : 'which runs'}, unused for ${mins(idle)} while another worker asks for a slot and none is free (limit ${mins(limit)}; no process uses it)`), contended: true };
    }
  }
  // w7295: the holder is the session, not its process. One stopped on a wake_me check-in, or between its process's stop and
  // start on an FF Factory update, is resumable with its request open (Working, as the portal said): it keeps its slot however long the stop. On
  // biscuit (2026-11-30) the daemon's sweep freed w7254's dfb35944 from slot3 during a 90 min check-in, and the take it made on
  // resuming reset the docs it had written there since. A waiting holder (blocked, a question, queued) keeps the grace below.
  // w8597 (lothsahn: a holder that is stopped or waiting on CI gives up its slot while others wait): this holds only while nobody
  // else waits. The contended rule above frees such a slot after FFU_SLOT_CONTENDED_WAIT_MS, its work rescued first, and the
  // guards refuse its cargo, edits and git writes in that checkout once it is another's or released.
  if (!live && state === 'working' && f.resumable?.includes(s.holder)) return { free: false, why: `held by ${s.holder}, stopped until its check-in or restart with its request open, used ${mins(idle)} ago` };
  if (!live && !workOf()) return keep() ?? { free: true, why: `held by ${s.holder}, which no longer runs, and its work is pushed` };
  if ((!live || state === 'waiting') && idle > FFU_SLOT_WAIT_GRACE_MS) return keep() ?? free(`held by ${s.holder}, ${live ? 'which waits' : 'which no longer runs'}, unused for ${mins(idle)}`);
  if (idle > FFU_SLOT_IDLE_MS) return keep() ?? free(`held by ${s.holder}, unused for ${mins(idle)}`);
  if (!live) return { free: false, why: `held by ${s.holder}, stopped and used ${mins(idle)} ago (kept ${mins(FFU_SLOT_WAIT_GRACE_MS)} for a short wait), and ${workOf()}` };
  if (state === 'waiting') return { free: false, why: `held by ${s.holder}, which waits, used ${mins(idle)} ago (kept ${mins(FFU_SLOT_WAIT_GRACE_MS)} for a short wait)` };
  return { free: false, why: `held by ${s.holder}, which runs, used ${mins(idle)} ago` };
}

/** w10397: how long `list` judges the slots before it answers with what it has: a worker's, and the daemon's report (killed at REPORT_KILL_MS). */
export const LIST_JUDGE_MS = 20_000;
const REPORT_JUDGE_MS = 35_000;
const REPORT_KILL_MS = 60_000;

/**
 * w10397: the deps of a `list` that answers in time on a computer whose CPU is full: a list took 57 s on LothDesktop
 * (2026-12-26), and the daemon's report ran into its 60 s limit and answered nothing at all. Each git run and the process list
 * end by the deadline, none starts after it, and a slot not judged by then is said so (judgeSlot).
 */
export function boundedReads(d: FfuSlotDeps, ms: number): FfuSlotDeps {
  const by = d.now() + ms;
  const left = () => by - d.now();
  return {
    ...d,
    judgeBy: by,
    git: (args, cwd, env) => (left() > 0 ? d.git(args, cwd, env, left()) : { code: 124, out: '', err: 'not run: this computer is too busy' }),
    ...(d.procs ? { procs: () => (left() > 0 ? d.procs!(left()) : undefined) } : {}),
  };
}

const judgeLate = (d: FfuSlotDeps): boolean => d.judgeBy !== undefined && d.now() >= d.judgeBy;

/** slotFree for a list: a slot whose judging the deadline cut short is never called free to take from someone. */
function judgeSlot(d: FfuSlotDeps, s: FfuSlot, c: SlotJudging): ReturnType<typeof slotFree> {
  const v = judgeLate(d) ? undefined : slotFree(d, s, c);
  if (v && !judgeLate(d)) return v;
  if (!s.holder && !s.freedContended) return { free: true, why: 'released' };
  return { free: false, why: `${s.holder ? `held by ${s.holder}` : `freed from ${s.freedFrom}`} (not judged further: this computer is too busy now, w10397)` };
}

/**
 * Every slot as `ffu-slot list` judges it, for the daemon's status (w5912, lothsahn: "Can we show those on the portal?"):
 * the same slotFree, so the portal's free, held and stale are the shim's own. Run by `ffu-slot list --json`.
 */
export function slotsReport(d: FfuSlotDeps): FfuSlotsReport {
  const f = d.facts;
  const fresh = !!f?.at && d.now() - Date.parse(f.at) <= FACTS_FRESH_MS;
  const st0 = readSlotLine(d.root);
  const c = contention(d, st0, false);
  noteRuns(d, st0, c);
  const verdict = new Map(st0.slots.map((s) => [s, judgeSlot(d, s, c)] as const));
  limitContended(d, st0, c, verdict);
  sizeFree(d, st0);
  const refusedTo = freeSlotWaits(d, st0, st0.slots.filter((s) => !s.holder && verdict.get(s)!.free && !overSlotCount(s.id, d.max)));
  const slots = st0.slots.map((s): FfuSlotView => {
    const held = refusedTo.get(s.id);
    const j = verdict.get(s)!;
    const used = slotLastUsed(d, s);
    // w7100 (w7099's L4): pinned like every other read of a slot's checkout.
    const head = fs.existsSync(slotCheckout(d.root, s.id)) ? d.git(['rev-parse', '--short=12', 'HEAD'], slotCheckout(d.root, s.id), readPinEnv({ dir: slotCheckout(d.root, s.id), commonDir: repoDir(d.root) }, slotStores(d.root))) : undefined;
    const holderIs = !s.holder ? undefined : !fresh ? 'unknown' : f!.live.includes(s.holder) ? 'live' : f!.resumable.includes(s.holder) ? 'stopped' : 'gone';
    return {
      id: s.id,
      ...(s.holder ? { holder: s.holder, holderIs } : {}),
      ...(s.branch ? { branch: s.branch } : {}),
      ...(head?.code === 0 && head.out.trim() ? { commit: head.out.trim() } : {}),
      ...(s.takenAt ? { takenAt: s.takenAt } : {}),
      ...(used ? { usedAt: new Date(used).toISOString() } : {}),
      free: j.free,
      // A held slot another worker may take now: w5885's notion of a stale hold, which the next take frees by itself.
      stale: !!s.holder && j.free,
      ...(j.contended ? { contended: true } : {}),
      ...(j.ciWait ? { ciWait: true } : {}),
      // fourth review: a slot freed on the contended limits and still unused, for the daemon's sweep to mark checked
      ...(!s.holder && s.freedContended && s.freedFrom && j.free ? { recheck: true } : {}),
      ...(held ? { waits: held.waits } : {}),
      ...(d.facts?.steadyFfu ? sizeReported(d, s) : {}), // w11648: a project's own daemon runs no clean-up pass that measures
      why: held ? `${j.why}; ${held.why}` : j.why,
    };
  });
  // w11049: named, or no sweep would start for one.
  for (const { id } of lentSlots(d, st0)) slots.push({ id, free: true, stale: false, why: 'put back a day ago for a clone that borrowed from it' });
  // w6803: rescues not on origin yet, so the daemon's sweep runs to try them again even with no stale slot.
  const st = readSlotLine(d.root);
  const unpushed = (st.rescues ?? []).filter((r) => !r.pushed || unsaid(d, r));
  // w7581: the line, so the portal can offer a long waiter a computer with a free slot.
  const line = lineOf(d, st);
  // w10337: what the builds started here still have to write, for placement; only where takes wait for the disk (mode on).
  const released = releasedNow(d, st).map((x) => x.session);
  const waits = (d.admission?.mode() ?? liveAdmissionMode(d.root)) === 'on';
  // Sized once a report: freeSlotWaits walked the holders' targets already.
  for (const s of st.slots) s.sized = st0.slots.find((x) => x.id === s.id)?.sized ?? s.sized;
  const measured = waits ? (measuredBuildGB(st.growth, d.now()) ?? 0) : 0;
  const pending = waits ? buildsPending(d, st, admissionSizer(d, d.admission)).reduce((a, x) => a + x.gb, 0) : 0;
  const report: FfuSlotsReport = {
    at: new Date(d.now()).toISOString(),
    max: d.max,
    slots,
    setAside: reservedFor(d, st).map((w) => ({ session: w.session, at: new Date(grantedAt(d.facts, w.session)).toISOString() })),
    ...(pending ? { pendingGB: Math.round(pending * 10) / 10 } : {}),
    ...(measured > FFU_COLD_BUILD_GB ? { buildGB: measured } : {}),
    ...(measured && d.facts?.steadyFfu ? { warmGB: measured } : {}), // w11648
    ...(released.length ? { released } : {}),
    ...(unpushed.length ? { unpushedRescues: unpushed.map((r) => ({ branch: r.branch, holder: r.holder, slot: r.slot, at: r.at, due: rescueDue(d, r), ...(r.refused ? { refused: true as const } : {}), ...(r.pushError ? { error: r.pushError } : {}) })) } : {}),
    ...(line.length ? { waiters: line.map((w) => ({ session: w.session, since: w.since, seen: w.seen, ...(w.branch ? { branch: w.branch } : {}), ...(w.disk ? { disk: true } : {}) })) } : {}),
  };
  return limitFfuReport(report, d.max);
}

/**
 * w5885: save the work a freed slot's holder left in its checkout before the slot is reset (lothsahn: "Unpushed work is pushed
 * or kept safe first, never dropped"): uncommitted changes are committed, and the tip is kept as branch
 * `rescue/ffu-slot/<slot>-<holder>-<sha8>` in the shared clone (a local branch: fetch --prune never drops it) and pushed to
 * origin when it can be (ffu's CI runs on pushes to main and tags only, so the push starts nothing). Throws when it cannot
 * commit: the take then fails and the checkout stays as it was. w11177: work one of `earlier` already saved is that rescue
 * again (a freed slot's commits still look unpushed when a file was left out of the push, or GitHub refused them).
 */
export function rescueWork(d: FfuSlotDeps, s: FfuSlot, earlier: readonly FfuRescue[] = []): FfuRescue {
  const wt = slotCheckout(d.root, s.id);
  const repo = repoDir(d.root);
  const holder = s.holder ?? s.freedFrom ?? 'unknown';
  dropLeftoverPointer(wt);
  // w7089: every call in the checkout runs in its own work tree (and, on a normal layout, its own git folder), never in one its
  // config or `.git` names (server/checkoutPin.ts). The warn stage: a layout it does not know is said, and the rescue goes on.
  // w7100, enforce: refused before any git call, so the take fails (or the sweep skips the slot) and the checkout keeps its work.
  const pin = checkoutPin({ dir: wt, commonDir: repo }, slotStores(d.root));
  if (pin.warning && d.pinMode === 'enforce') throw new Error(`${s.id}: ${pinRefusal(pin.warning, `${holder}'s work there was not rescued, and the slot was not reset`)}`);
  if (pin.warning) d.say(`ffu-slot: ${s.id}: ${pin.warning}\n`);
  const inWt = (args: string[]) => d.git(args, wt, pin.env);
  const from = inWt(['symbolic-ref', '--quiet', '--short', 'HEAD']).out.trim() || undefined;
  if (must(inWt(['status', '--porcelain', '--untracked-files=normal']), 'git status').trim()) {
    must(inWt(['add', '-A']), 'git add');
    must(inWt([...asRescuer(d), 'commit', '--quiet', '-m', `ffu-slot rescue: what ${holder} left uncommitted in ${s.id}${from ? ` on ${from}` : ''} (w5885)`]), 'git commit');
  }
  const sha = must(inWt(['rev-parse', 'HEAD']), 'git rev-parse').trim();
  const branch = `rescue/ffu-slot/${s.id}-${holder.slice(0, 8)}-${sha.slice(0, 8)}`;
  // w5616: a slot clone's commits are in its own objects, not the shared clone's: the branch is made there and fetched into
  // the shared clone, where pushRescue pushes it from and fetch --prune never drops it.
  const clone = !isWorktree(wt);
  if (clone) {
    must(inWt(['branch', '-f', branch, sha]), 'git branch');
    must(d.git(['fetch', '--quiet', '--no-tags', wt, `+refs/heads/${branch}:refs/heads/${branch}`], repo), 'git fetch (the rescue into the shared clone)');
  } else must(d.git(['branch', '-f', branch, sha], repo), 'git branch');
  readBack(d, branch, sha);
  // The work now lives on the rescue branch only: the holder's own branch goes back to origin's (or away, if origin has
  // none), so the next worker on it starts from what was pushed, not from what another worker left.
  if (from) {
    must(inWt(['checkout', '--quiet', '--detach']), 'git checkout');
    const onOrigin = d.git(['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${from}`], repo).code === 0;
    const back = onOrigin ? ['branch', '-f', from, `refs/remotes/origin/${from}`] : ['branch', '-D', from];
    if (clone) {
      // the slot's origin refs may be older than the shared clone's: origin's tip is in the shared objects either way
      must(inWt(onOrigin ? ['branch', '-f', from, must(d.git(['rev-parse', `refs/remotes/origin/${from}`], repo), 'git rev-parse').trim()] : back), 'git branch');
      // a branch the shared clone still holds from the worktree layout goes back too: a slot without it fetches it from there
      if (d.git(['rev-parse', '--verify', '--quiet', `refs/heads/${from}`], repo).code === 0) must(d.git(back, repo), 'git branch');
    } else must(d.git(back, repo), 'git branch');
  }
  const known = earlier.find((x) => x.branch === branch && x.sha === sha);
  if (known && s.holder) {
    // Its holder held it again and lost it again: told again, and listed from now.
    delete known.told;
    known.at = new Date(d.now()).toISOString();
  }
  if (known && endedShort(known) && (known.pushed || liveRescueRefusals(d.root) === 'on')) {
    d.say(`ffu-slot: ${holder}'s work in ${s.id} (${sha.slice(0, 8)}) was already saved on branch ${branch}\n`);
    return known;
  }
  const r: FfuRescue = known ?? { holder, slot: s.id, branch, sha, ...(from ? { from } : {}), pushed: false, at: new Date(d.now()).toISOString() };
  pushRescue(d, r);
  d.say(`ffu-slot: saved ${holder}'s work in ${s.id} (${sha.slice(0, 8)}) on branch ${branch}${r.pushed ? `, pushed to origin${r.pushedAs ? ` as ${r.pushedAs}` : ''}` : ` in ${fwd(repo)} (push failed: ${r.pushError})`}\n`);
  sayPushed(d, r);
  return r;
}

/** w11639: the shared clone has the rescue branch, at that commit, before anything in the checkout is moved; throws when not. */
function readBack(d: FfuSlotDeps, branch: string, sha: string): void {
  const got = must(d.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`], repoDir(d.root)), `reading ${branch} back from the shared clone`).trim();
  if (got !== sha) throw new Error(`${branch} reads back as ${got.slice(0, 8) || 'nothing'}, not ${sha.slice(0, 8)}: the work was not saved`);
}

/** Whether a ref is there: git answers 1 for one that is not. Any other failure (a timeout, a git that did not run) says nothing, so it throws (w11639). */
function refThere(r: Ran, ref: string): boolean {
  if (r.code === 0) return true;
  if (r.code === 1) return false;
  throw new Error(`whether ${ref} exists cannot be read (git rev-parse: ${r.err.trim().slice(0, 160)})`);
}

/**
 * w11639: git status passes over a file marked assume-unchanged or skip-worktree, and the take's reset --hard writes over an edit
 * in the first kind (measured, git 2.50). The marks on files that are there come off, so the look that follows sees their edits.
 */
function showMarkedFiles(d: FfuSlotDeps, id: string): void {
  const wt = slotCheckout(d.root, id);
  // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
  if (!fs.existsSync(path.join(wt, '.git'))) return;
  const env = { ...NO_GIT_REWRITES, ...readPinEnv({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root)) };
  const marked = must(d.git(['ls-files', '-v', '-z'], wt, env), 'git ls-files')
    .split('\0')
    .filter((l) => /^[a-zS] /.test(l))
    .map((l) => l.slice(2))
    // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
    .filter((p) => fs.lstatSync(path.join(wt, p), { throwIfNoEntry: false }));
  for (let i = 0; i < marked.length; i += 100) {
    const some = marked.slice(i, i + 100);
    // one kind a call: git takes only the last of the two for a path
    for (const off of ['--no-assume-unchanged', '--no-skip-worktree']) must(d.git(['update-index', off, '--', ...some], wt, env), 'git update-index');
  }
}

/** Files in a slot's checkout with no `.git` are moved here, beside it (w11639); a slot with one is never retired. */
const KEPT_CHECKOUT = 'ffu.kept-';

/**
 * w11639: everything in a slot another worker leaves behind is safe before the take resets it: uncommitted and untracked files, and a
 * tip origin lacks, on a rescue branch read back from the shared clone; stashes on theirs; files with no `.git` moved aside. Throws
 * when any of it cannot be read or saved, with the checkout's files as they were. What was there and where it is, in words.
 */
function saveBeforeReset(d: FfuSlotDeps, st: FfuSlotState, s: FfuSlot, branch: string | undefined): string {
  const wt = slotCheckout(d.root, s.id);
  if (!fs.existsSync(path.join(wt, '.git'))) {
    // a `.git.new` is a take's own, cut off: prepareCheckout finishes it or makes it again
    // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
    if (!fs.existsSync(wt) || fs.existsSync(path.join(wt, '.git.new')) || !fs.readdirSync(wt).length) return 'no checkout there yet';
    const aside = path.join(slotDir(d.root, s.id), `${KEPT_CHECKOUT}${d.now()}`);
    // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
    fs.renameSync(wt, aside);
    return `files and no .git, so what they are is not known; moved to ${fwd(aside)}`;
  }
  const found: string[] = [];
  const by = s.holder || s.freedFrom ? s : { ...s, freedFrom: 'released' };
  const dirty = uncommitted(d, s.id);
  const ahead = dirty ? undefined : unsaved(d, s.id);
  if (ahead && branch && checkoutBranch(wt) === branch) found.push(`${ahead}; kept on ${branch}, which this take is for`);
  else if (dirty ?? ahead) found.push(`${dirty ?? ahead}; saved on ${rescueInto(d, st, by).branch}`);
  if (!isWorktree(wt) && (s.holder ?? s.freedFrom ?? s.lastHolder) !== d.session) {
    const env = { ...NO_GIT_REWRITES, ...readPinEnv({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root)) };
    const tips = stashTips(d, wt, env);
    if (tips.length) {
      saveTips(d, st, s, tips, 'stash', wt, env);
      found.push(`${tips.length} stash(es); left in the slot, and saved on rescue/ffu-slot/${s.id}-stash-* where origin lacks them`);
    }
  }
  return found.join('; ');
}

/** w11639: one line per take on what its slot's checkout held, to the taker and in take-sweep.log. */
function sayCheckout(d: FfuSlotDeps, line: string): void {
  d.say(`ffu-slot: ${CHECKOUT_LOOK_TAG} ${line}\n`);
  appendTakeSweepLog(d.root, `${new Date(d.now()).toISOString()} ffu-slot ${CHECKOUT_LOOK_TAG} ${line} (taker ${d.session || 'unknown'})`);
}
export const CHECKOUT_LOOK_TAG = 'checkout before the take (w11639):';

/** rescueWork, its rescue listed in the state once. */
function rescueInto(d: FfuSlotDeps, st: FfuSlotState, s: FfuSlot): FfuRescue {
  const r = rescueWork(d, s, st.rescues);
  if (!st.rescues?.includes(r)) (st.rescues ??= []).push(r);
  return r;
}

/**
 * w6803: the identity a rescue commit is made as when the run has none of its own that GitHub takes. The daemon's sweep runs
 * with the machine's own git identity, and on m5 that is a person's private address: GitHub refused the rescue push with
 * GH007 ("Your push would publish a private email address", 2026-11-28 03:08Z) and the work stayed in the shared clone only.
 * GitHub's email-privacy rule refuses only the pusher's own private addresses, so an address in users.noreply.github.com is
 * taken whoever pushes, on every machine.
 */
export const RESCUE_GIT_IDENTITY = { name: 'FF Factory ffu-slot rescue', email: 'ffu-slot-rescue@users.noreply.github.com' } as const;

/** A later sweep tries an unpushed rescue again this long after the last try (w6803). */
export const RESCUE_RETRY_MS = 30 * 60_000;

const isNoreply = (email: string | undefined) => !!email && /@users\.noreply\.github\.com$/i.test(email.trim());

/**
 * w6803: who a rescue commit is made as: the run's own command-scope identity when it is a GitHub noreply address (a worker's
 * take runs with the public identity FF Factory gives every worker, server/publicGit.ts gitIdentityEnv), else
 * RESCUE_GIT_IDENTITY. Never the machine's gitconfig, which nobody changes for this.
 */
export function rescueIdentity(env: NodeJS.ProcessEnv): { name: string; email: string } {
  const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  let name: string | undefined;
  let email: string | undefined;
  for (let i = 0; i < n; i++) {
    const k = env[`GIT_CONFIG_KEY_${i}`]?.toLowerCase();
    if (k === 'user.name') name = env[`GIT_CONFIG_VALUE_${i}`];
    if (k === 'user.email') email = env[`GIT_CONFIG_VALUE_${i}`];
  }
  return name?.trim() && isNoreply(email) ? { name: name.trim(), email: email!.trim() } : { ...RESCUE_GIT_IDENTITY };
}

/** `-c user.name=… -c user.email=…` for a git call that makes a rescue commit (author and committer both). */
function asRescuer(d: FfuSlotDeps): string[] {
  const id = d.identity && isNoreply(d.identity.email) ? d.identity : RESCUE_GIT_IDENTITY;
  return ['-c', `user.name=${id.name}`, '-c', `user.email=${id.email}`];
}

/**
 * w6803: push a rescue branch to origin, and record how it went on `r` (pushed, pushedAs, triedAt, pushError). Already on
 * origin (by an earlier push, or as `<branch>-noreply`): pushed, nothing sent. Refused for an email address (GH007, a rescue
 * commit made before w6803 as the machine's own identity): its rescue commit alone is made again as the rescuer, same tree and
 * parent, on `<branch>-noreply`, and that is pushed; `branch` keeps the original. The local branches always stay.
 * w11177: files over GitHub's size limit are left out of what is sent (trimRescue, `<branch>-trimmed`, `leftOut`), and a refusal
 * no later try can change sets `refused`.
 */
export function pushRescue(d: FfuSlotDeps, r: FfuRescue): boolean {
  const repo = repoDir(d.root);
  const settle = liveRescueRefusals(d.root) === 'on';
  r.triedAt = new Date(d.now()).toISOString();
  delete r.refused;
  delete r.reported;
  // A rescue saved again may have been on origin once: what this push does decides.
  r.pushed = false;
  delete r.pushedAs;
  const fail = (why: string, forGood = permanentRefusal(why)) => {
    r.pushError = why.trim().replace(/\s+/g, ' ').slice(0, 300) || 'git push failed';
    if (settle && forGood) r.refused = true;
    return false;
  };
  // w6099: workers write the shared clone's config, origin's URL included.
  const no = guardRemoteSync((a) => {
    const g = d.git(a, repo);
    return g.code === 0 ? g.out : undefined;
  }, `the rescue push in ${fwd(repo)}`);
  if (no) return fail(no);
  // The guard lets any GitHub repository by, and a worker may have set another, public one.
  const to = d.git(['remote', 'get-url', '--push', '--all', 'origin'], repo);
  const other = to.out.split('\n').map((l) => l.trim()).find((u) => /github\.com/i.test(u) && !/github\.com(?::\d+)?[/:]\/?Final-Factory\/ffu(?:\.git)?\/?$/i.test(u));
  if (to.code !== 0 || other) return fail('origin is not known to be the private Final-Factory/ffu repository, the only one a rescue goes to', false);
  const sibling = `${r.branch}-noreply`;
  const trimmed = `${r.branch}-trimmed`;
  const done = (as?: string) => {
    r.pushed = true;
    if (as) r.pushedAs = as;
    if (as !== trimmed) delete r.leftOut;
    delete r.slowTrims;
    delete r.pushError;
    return true;
  };
  const remote = d.git(['ls-remote', '--heads', 'origin', `refs/heads/${r.branch}`, `refs/heads/${sibling}`, `refs/heads/${trimmed}`], repo);
  let trimmedThere = false;
  if (remote.code === 0) {
    const heads = remote.out.split('\n').map((l) => l.split('\t')[1]?.trim());
    if (heads.includes(`refs/heads/${r.branch}`)) return done();
    if (heads.includes(`refs/heads/${sibling}`)) return done(sibling);
    trimmedThere = heads.includes(`refs/heads/${trimmed}`);
  }
  const local = d.git(['rev-parse', '--verify', '--quiet', `refs/heads/${r.branch}`], repo).code;
  if (local !== 0) return trimmedThere ? done(trimmed) : fail(`branch ${r.branch} is gone from ${fwd(repo)}`, remote.code === 0 && local === 1);
  const push = (b: string) => d.git(['push', '--quiet', 'origin', `refs/heads/${b}:refs/heads/${b}`], repo);
  let scanned = true;
  if (settle) {
    let cut: Trimmed | 'unknown' | undefined;
    try {
      cut = trimRescue(d, r, trimmed);
    } catch (e) {
      return fail(`it holds a file over GitHub's size limit, and could not be made again without it: ${(e as Error).message}`, e instanceof CannotTrim);
    }
    if (cut === 'unknown') scanned = false;
    else if (cut) {
      if (trimmedThere) {
        r.leftOut = cut.leftOut;
        return done(trimmed);
      }
      if (d.git(['branch', '-f', trimmed, cut.sha], repo).code !== 0) return fail(`branch ${trimmed} could not be made`, false);
      r.leftOut = cut.leftOut;
      const sent = push(trimmed);
      return sent.code === 0 ? done(trimmed) : fail(sent.err || sent.out);
    }
  }
  const first = push(r.branch);
  if (first.code === 0) return done();
  const err = first.err || first.out;
  // A size refusal is final only when the files were looked at: a look that failed may find them next time.
  if (!/GH007|private email|email privacy/i.test(err)) return fail(err, scanned && permanentRefusal(err));
  // Only a rescue commit FF Factory made is made again; anyone's own commits are never rewritten.
  const tip = d.git(['log', '-1', '--format=%ae%n%ce%n%s', `refs/heads/${r.branch}`], repo).out.split('\n');
  if (!tip[2]?.startsWith('ffu-slot rescue:') || (isNoreply(tip[0]) && isNoreply(tip[1]))) return fail(err);
  const old = must(d.git(['rev-parse', `refs/heads/${r.branch}`], repo), 'git rev-parse').trim();
  const body = must(d.git(['log', '-1', '--format=%B', old], repo), 'git log').trimEnd();
  const parents = must(d.git(['rev-list', '--parents', '-n', '1', old], repo), 'git rev-list').trim().split(/\s+/).slice(1);
  const made = d.git([...asRescuer(d), 'commit-tree', `${old}^{tree}`, ...parents.flatMap((p) => ['-p', p]), '-m', `${body}\n\n(made again from ${old} as a GitHub noreply address: GitHub refused its author email, w6803)`], repo);
  if (made.code !== 0) return fail(`${err.trim()}; and making it again failed: ${made.err || made.out}`, false);
  if (d.git(['branch', '-f', sibling, made.out.trim()], repo).code !== 0) return fail(`${err.trim()}; and branch ${sibling} could not be made`, false);
  const second = push(sibling);
  return second.code === 0 ? done(sibling) : fail(`${err.trim()}; and ${sibling}: ${second.err || second.out}`, permanentRefusal(second.err || second.out));
}

/** The most commits a rescue is made again over: a rescue holds what a worker had not pushed, a handful as a rule. */
const TRIM_MAX_COMMITS = 50;
/** And the longest it works at it, under the slots' lock (25 commits of ffu's tree took 206 s on a loaded BEAST, measured). */
const TRIM_MAX_MS = 8 * 60_000;
/** A try that runs out of that may have met a busy computer: this many do before it is final. */
const TRIM_TRIES = 3;
/** A rescue that no later try can make again without its large files. */
class CannotTrim extends Error {}
interface Trimmed {
  sha: string;
  leftOut: LeftOutFile[];
}

/**
 * w11177: the rescue branch's commits that origin lacks, made again without each file over GitHub's size limit; undefined when
 * there is none (one git call, as a rule). GitHub refuses a push for a file in any commit it carries, also one a later commit
 * deletes, so every commit from the first with such a file is made again: same message, dates and other files, on the parents
 * made again. Made before, by a try GitHub did not answer: that one (`trimmed`). 'unknown': git could not tell whether there is
 * such a file. An author or committer address that is no GitHub noreply address becomes the rescuer's, in a commit before the
 * first such file too, so GH007 cannot refuse the copy. The branch and its commits are only read.
 */
function trimRescue(d: FfuSlotDeps, r: FfuRescue, trimmed: string): Trimmed | 'unknown' | undefined {
  const repo = repoDir(d.root);
  const limit = d.fileLimit ?? GITHUB_FILE_LIMIT;
  /** The ids of the files over the limit in what a push of `tip` would send; undefined when git could not tell. */
  const over = (tip: string) => {
    const q = d.git(['rev-list', '--objects', `--filter=blob:limit=${limit + 1}`, '--filter-print-omitted', tip, '--not', '--remotes=origin'], repo);
    return q.code === 0 ? new Set(q.out.split('\n').filter((l) => l.startsWith('~')).map((l) => l.slice(1).trim())) : undefined;
  };
  const tip = `refs/heads/${r.branch}`;
  const big = over(tip);
  if (!big) return 'unknown';
  if (!big.size) return undefined;
  const before = d.git(['rev-parse', '--verify', '--quiet', `refs/heads/${trimmed}`], repo);
  if (r.leftOut?.length && before.code === 0 && over(before.out.trim())?.size === 0) return { sha: before.out.trim(), leftOut: r.leftOut };
  const commits = must(d.git(['rev-list', '--reverse', '--topo-order', '--parents', tip, '--not', '--remotes=origin'], repo), 'git rev-list').split('\n').filter(Boolean).map((l) => l.trim().split(' '));
  if (commits.length > TRIM_MAX_COMMITS) throw new CannotTrim(`it has ${commits.length} commits origin lacks, more than ${TRIM_MAX_COMMITS}`);
  const leftOut = new Map<string, LeftOutFile>();
  const again = new Map<string, string>();
  const priv = new Set(must(d.git(['log', '--format=%H %ae %ce', tip, '--not', '--remotes=origin'], repo), 'git log').split('\n').map((l) => l.trim().split(' ')).filter(([, a, c]) => !isNoreply(a) || !isNoreply(c)).map(([sha]) => sha!));
  // One name, under the slots' lock: what a killed run left there goes with the next.
  const scratch = path.join(repo, 'ff-rescue-scratch');
  fs.rmSync(scratch, { recursive: true, force: true });
  fs.mkdirSync(scratch);
  const until = Date.now() + (d.trimMs ?? TRIM_MAX_MS);
  try {
    for (const [sha, ...parents] of commits as [string, ...string[]][]) {
      if (Date.now() > until) {
        r.slowTrims = (r.slowTrims ?? 0) + 1;
        const why = `it took over ${TRIM_MAX_MS / 60_000} min (try ${r.slowTrims} of ${TRIM_TRIES})`;
        throw r.slowTrims >= TRIM_TRIES ? new CannotTrim(why) : new Error(why);
      }
      stillHoldsLock(d.root);
      const drop: LeftOutFile[] = [];
      for (const e of must(d.git(['ls-tree', '-r', '-z', '--full-tree', sha], repo), 'git ls-tree').split('\0')) {
        const m = /^(\d+) blob ([0-9a-f]+)\t([\s\S]+)$/.exec(e);
        if (!m || !big.has(m[2]!)) continue;
        const [, mode, hash, file] = m as unknown as [string, string, string, string];
        if (file.includes('\uFFFD')) throw new CannotTrim('the name of such a file is not UTF-8');
        const key = `${hash} ${file}`;
        if (!leftOut.has(key)) leftOut.set(key, { path: file, bytes: Number(must(d.git(['cat-file', '-s', hash], repo), 'git cat-file').trim()), hash, ...(isBuildOutput(file, mode) ? { build: true as const } : {}) });
        drop.push(leftOut.get(key)!);
      }
      if (!drop.length && !priv.has(sha) && !parents.some((p) => again.has(p))) continue;
      let tree = `${sha}^{tree}`;
      if (drop.length) {
        const env = { GIT_INDEX_FILE: path.join(scratch, 'index'), GIT_LITERAL_PATHSPECS: '1' };
        must(d.git(['read-tree', sha], repo, env), 'git read-tree');
        // `rm --cached`, not `update-index`, which wants a work tree and this clone is bare.
        must(d.git(['rm', '--cached', '--quiet', '-f', '--', ...drop.map((x) => x.path)], repo, env), 'git rm --cached');
        tree = must(d.git(['write-tree'], repo, env), 'git write-tree').trim();
      }
      const [name = '', email = '', made = '', committed = '', ...body] = must(d.git(['log', '-1', '--format=%an%n%ae%n%aI%n%cI%n%B', sha], repo), 'git log').split('\n');
      const bot = d.identity && isNoreply(d.identity.email) ? d.identity : RESCUE_GIT_IDENTITY;
      const by = isNoreply(email) && name ? { name, email } : bot;
      const note = `(made again from ${sha}: GitHub takes no file over ${limit} bytes${drop.length ? `; left out: ${leftOutText(drop)}` : ', and another commit held one'}${by === bot && name ? `; author: ${name}` : ''}, w11177)`;
      const env = { GIT_AUTHOR_NAME: by.name, GIT_AUTHOR_EMAIL: by.email, GIT_AUTHOR_DATE: made, GIT_COMMITTER_NAME: bot.name, GIT_COMMITTER_EMAIL: bot.email, GIT_COMMITTER_DATE: committed };
      again.set(sha, must(d.git(['commit-tree', tree, ...parents.flatMap((p) => ['-p', again.get(p) ?? p]), '-m', `${body.join('\n').trim().slice(0, 8000)}\n\n${note}`], repo, env), 'git commit-tree').trim());
    }
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
  const sha = again.get(commits.at(-1)![0]!);
  // A path git and this program spell differently would still be there.
  const still = sha && over(sha);
  if (sha && !still) throw new Error('git could not say whether a file over the limit is still in it');
  if (!sha || !still || still.size) throw new CannotTrim('a file over the limit is still in it');
  return { sha, leftOut: [...leftOut.values()] };
}

/** Whether this rescue ended other than whole on origin: refused for good, or pushed without a file (w11177). */
const endedShort = (r: FfuRescue): boolean => !!r.refused || (r.pushed && !!r.leftOut?.length);
/** Whether that is still to be said, once, in the daemon's log. */
const unsaid = (d: Pick<FfuSlotDeps, 'root'>, r: FfuRescue): boolean => !r.reported && endedShort(r) && liveRescueRefusals(d.root) === 'on';

/** What a rescue push has to say: that it failed (the daemon's auto sweep logs that line as a failure, ffuSlotAutoSweep.ts), or what it left out. */
function sayPushed(d: FfuSlotDeps, r: FfuRescue): void {
  const where = fwd(repoDir(d.root));
  if (!r.pushed) d.say(`ffu-slot: rescue push failed: ${r.branch} (${r.holder}'s work from ${r.slot}, ${r.sha.slice(0, 8)}) is in ${where} only, ${r.refused ? 'refused for good and not tried again' : 'tried again on a later sweep'}: ${r.pushError}\n`);
  else if (r.leftOut?.length) d.say(`ffu-slot: rescue left out what GitHub cannot take: ${r.pushedAs} has the rest of ${r.holder}'s work from ${r.slot}; on branch ${r.branch} in ${where} only: ${leftOutText(r.leftOut)}\n`);
  // Only the daemon's own sweep (no session) writes to its log; what a worker's take says, that sweep says again, once.
  if (!d.session && endedShort(r)) r.reported = true;
}

/** Whether a later sweep should take this rescue up now: its push is due again (w6803), or what became of it is still to be said (w11177). */
export function rescueDue(d: Pick<FfuSlotDeps, 'now' | 'root'>, r: FfuRescue): boolean {
  if (unsaid(d, r)) return true;
  if (r.pushed || (r.refused && liveRescueRefusals(d.root) === 'on')) return false;
  return !r.triedAt || d.now() - Date.parse(r.triedAt) >= RESCUE_RETRY_MS;
}

/** w6803: try again every unpushed rescue that is due, until each is on origin or refused for good; true when any changed. */
export function retryRescuePushes(d: FfuSlotDeps, st: FfuSlotState): boolean {
  let changed = false;
  for (const r of st.rescues ?? []) {
    if (!rescueDue(d, r)) continue;
    changed = true;
    if (!unsaid(d, r) && pushRescue(d, r)) d.say(`ffu-slot: rescue pushed: ${r.holder}'s work from ${r.slot} (${r.sha.slice(0, 8)}) is on origin as ${r.pushedAs ?? r.branch}\n`);
    sayPushed(d, r);
  }
  return changed;
}

/** Tell this worker, once, of work of its own that a freed slot saved (w5885); true when it told one. */
function tellRescues(d: FfuSlotDeps, st: FfuSlotState): boolean {
  let told = false;
  for (const r of st.rescues ?? []) {
    if (r.holder !== d.session || r.told) continue;
    d.say(`ffu-slot: your slot ${r.slot} went to another worker after you left it unused; your work there (${r.sha.slice(0, 8)}${r.from ? `, on ${r.from}` : ''}) is on branch ${r.branch}${r.pushed ? ` (pushed to origin${r.pushedAs ? ` as ${r.pushedAs}` : ''})` : ' in the shared clone'}${r.leftOut?.length ? `; only on ${r.branch} in the shared clone, too large for GitHub: ${leftOutText(r.leftOut)}` : ''}: take a slot and merge or check it out\n`);
    r.told = told = true;
  }
  return told;
}

const nextId = (s: FfuSlotState) => {
  const used = new Set(s.slots.map((x) => x.id));
  for (let i = 1; ; i++) if (!used.has(`slot${i}`)) return `slot${i}`;
};

function must(r: Ran, what: string): string {
  if (r.code !== 0) throw new Error(`${what} failed: ${(r.err || r.out).trim().slice(0, 400)}`);
  return r.out;
}

/** The shared clone: made once (bare, fetching every branch into origin/*), fetched on every take. */
/**
 * The shared clone, made once and fetched; true when it fetched. w7548: with `maxAgeMs`, a fetch younger than that (FETCH_HEAD's
 * time) is not made again: a take that ends refused fetches at most every FETCH_FRESH_MS. w10397: run under the looks' lock,
 * never the slots', and a look with fresh refs starts no git at all (the config below is set again by the fetch a slot needs).
 */
function ensureRepo(d: FfuSlotDeps, remote: string, maxAgeMs = 0): boolean {
  const repo = repoDir(d.root);
  if (!fs.existsSync(path.join(repo, 'HEAD'))) {
    d.say(`ffu-slot: cloning ${remote} into ${repo} (once per machine)\n`);
    must(d.git(['clone', '--bare', '--quiet', remote, repo]), 'git clone');
    must(d.git(['config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'], repo), 'git config');
  }
  const last = fs.statSync(path.join(repo, 'FETCH_HEAD'), { throwIfNoEntry: false })?.mtimeMs;
  if (maxAgeMs > 0 && last !== undefined && d.now() - last >= 0 && d.now() - last < maxAgeMs) return false;
  // w6099 (w6112's review): workers write the shared clone's config, and this fetch runs on every take.
  const no = guardRemoteSync((a) => {
    const g = d.git(a, repo);
    return g.code === 0 ? g.out : undefined;
  }, `the shared clone's fetch in ${fwd(repo)}`);
  if (no) throw new Error(`the shared clone in ${fwd(repo)} was not fetched: ${no}`);
  // w5616 (lease stage 2): every slot clone borrows this clone's objects (objects/info/alternates), and a commit a slot once
  // fetched from here may be reachable from no ref here any more (a branch reset, a pruned origin branch). With `never`, gc
  // keeps unreachable objects (it repacks with -a, never pruning), so no slot loses one it borrows. Forced, not only set
  // once (slotRepo.ts guardStorePrune leaves a person's value): workers write this config (w6099). Before the fetch, whose
  // auto gc could otherwise prune with a worker's value first (review of #2066, F4).
  if (d.git(['config', '--local', '--get', 'gc.pruneExpire'], repo).out.trim() !== 'never') must(d.git(['config', '--local', 'gc.pruneExpire', 'never'], repo), 'git config');
  let fetched = true;
  const failed = fetchFailedFile(d.root);
  const failedAt = fs.statSync(failed, { throwIfNoEntry: false })?.mtimeMs;
  // w10397: a look (maxAgeMs) goes on with the refs it has when GitHub does not answer: older origin refs only make a slot's
  // work look less pushed, never more. A take that gets a slot needs the newest commits, so it stops here and looks again.
  const failedAgo = failedAt === undefined ? Infinity : Math.max(0, d.now() - failedAt);
  if (!maxAgeMs && failedAgo < WAIT_POLL_MS) throw new OriginUnread(`git fetch failed ${Math.round(failedAgo / 1000)} s ago, and is tried again on a later look`);
  if (maxAgeMs > 0 && failedAgo < maxAgeMs) fetched = false;
  else {
    const began = d.now();
    const f = d.git(['fetch', '--prune', '--quiet', 'origin'], repo);
    if (f.code !== 0) {
      fs.writeFileSync(failed, '');
      const why = `git fetch failed: ${(f.err || f.out).trim().slice(0, 400)}`;
      if (!maxAgeMs) throw new OriginUnread(why);
      d.say(`ffu-slot: ${why}; going on with the branches fetched before\n`);
      fetched = false;
    } else {
      fs.rmSync(failed, { force: true });
      fs.writeFileSync(fetchBeganFile(d.root), String(began));
    }
  }
  // w8459: slots check out what is committed (LF), as CI's runners do, so a workspace crate's sources hash as CI's do in the
  // compile cache. PortableGit's system gitconfig sets core.autocrlf=true, which wrote CRLF copies of every text file; the
  // shared clone's own value wins for every worktree of it, the worker's own git in a slot included. `input` (not `false`)
  // keeps a CRLF line a worker's editor writes out of a commit. .gitattributes eol rules (ffu's `*.cmd text eol=crlf`) still hold.
  if (d.git(['config', '--local', '--get', 'core.autocrlf'], repo).out.trim() !== 'input') must(d.git(['config', '--local', 'core.autocrlf', 'input'], repo), 'git config');
  // w6038: the slots' own git runs FF Factory's slot hooks. --local: gitSpawnSync's command-scope core.hooksPath would answer.
  const hooks = fwd(slotHooksDir(d));
  if (d.git(['config', '--local', '--get', 'core.hooksPath'], repo).out.trim() !== hooks) must(d.git(['config', '--local', 'core.hooksPath', hooks], repo), 'git config');
  return fetched;
}

/**
 * w7946: the node a slot's cargo runner starts, which is the node the worker's own ffu-slot shim runs (shimNode, w6672), never
 * the writer's process.execPath. The daemon's slot report (refreshSlotCargoConfigs) runs on the daemon's own node, in
 * `<root>\daemon\node-<version>`, which the read fence closes to Low workers: written there, every slot's `cargo test` failed
 * with "Access is denied" (LothDesktop, 2026-12-03, w7618) until the next take wrote the worker's node back. On Windows that is
 * `<root>\tools\node\node.exe` once it is in place, else undefined (no runner: the slot tests as before, unrecorded, rather
 * than through a node its workers cannot start). Elsewhere the writer's node, the one the shims run there too.
 */
export function slotRunnerNode(root: string, platform: NodeJS.Platform = process.platform, exists: (p: string) => boolean = fs.existsSync, execPath: string = process.execPath): string | undefined {
  if (platform !== 'win32') return exists(execPath) ? execPath : undefined;
  const node = shimNode(root, platform, exists, execPath);
  // shimNode falls back to the writer's node before the agent node is in place; for a runner that fallback is the bug itself.
  return node === path.win32.join(root, 'tools', 'node', 'node.exe') ? node : undefined;
}

/** w7946: the node a slot's `.cargo/config.toml` names for its runner, or undefined when it names none. */
export function cargoConfigRunnerNode(text: string): string | undefined {
  const m = /^runner\s*=\s*\[\s*("(?:[^"\\]|\\.)*")/m.exec(text);
  return m ? (JSON.parse(m[1]!) as string) : undefined;
}

/**
 * w7946: why a slot's runner would not start (its node is gone or unreadable to this process), else undefined. `ffu-slot take`
 * runs it as the worker, so a config another process wrote with a node the worker cannot run is rewritten and said. On Windows
 * a node under `<root>\daemon` counts too: a Low worker's existence check still answers true there (measured on LothDesktop,
 * 2026-12-03), but starting it is "Access is denied".
 */
export function slotRunnerProblem(root: string, id: string, exists: (p: string) => boolean = fs.existsSync, platform: NodeJS.Platform = process.platform): string | undefined {
  let text: string;
  try {
    text = fs.readFileSync(path.join(slotDir(root, id), '.cargo', 'config.toml'), 'utf8');
  } catch {
    return undefined;
  }
  const node = cargoConfigRunnerNode(text);
  if (node === undefined) return undefined;
  if (!exists(node)) return `${id}'s cargo runner names ${node}, which this process cannot find or read`;
  const closed = path.win32.join(root, 'daemon').toLowerCase() + '\\';
  if (platform === 'win32' && path.win32.normalize(node).toLowerCase().startsWith(closed)) return `${id}'s cargo runner names ${node}, in the daemon's folder, which workers cannot run`;
  return undefined;
}

/**
 * w10332: the ffu crates a slot builds at opt-level 0 in dev and test builds: the seven of ffu's pull request gate (ci.yml
 * `FFU_CARGO_CONFIG`; why these, ffu docs/ci-runners.md "The gate's opt-levels"). Never a sim crate: they stay at Cargo.toml's
 * 3. In the config file, not a CARGO_PROFILE_* variable: sccache hashes those into every crate's key.
 */
export const SLOT_OPT0_CRATES: readonly string[] = ['ffu-server', 'ffu-client', 'ffu-headless', 'ffu-agent', 'ffu-bots', 'ffu-gateway', 'ffu-mcp'];

/**
 * w11872: the simulation crates stay non-incremental in dev and test builds (`opt-level = 3` in ffu's Cargo.toml):
 * enabling incremental at `opt-level = 3` regressed `ffu-sim` 1-line edit rebuilds +12.8% to +15.2% (274.61 s -> 316.39 s,
 * measured on lothlaptop in w100477/w100478), whereas non-sim crates cut 1-line edit rebuilds by 47%-71%. Keeping the sim
 * crates non-incremental avoids that regression, preserves `opt-level = 3` test speed, keeps them cacheable in local sccache,
 * and keeps the largest crate out of `target/debug/incremental/`.
 */
export const SLOT_NO_INCREMENTAL_CRATES: readonly string[] = ['ffu-sim', 'ffu-sim-base', 'ffu-sim-content'];

/**
 * `slot<N>/.cargo/config.toml` naming the slot's target (w4258): cargo reads config from every folder above where it runs,
 * so a build in the checkout lands in the slot's target even without CARGO_TARGET_DIR (a new shell, a script that resets
 * its environment), never in a second `ffu/target` beside it. The environment variable still wins when it is set.
 */
export function writeSlotCargoConfig(root: string, id: string, node: string | undefined = slotRunnerNode(root), runnerSource: string = path.join(import.meta.dirname, 'ffuTestRunner.ts'), nodeArgs: readonly string[] = process.execArgv.filter((a) => /strip-types|transform-types/.test(a))): void {
  const file = path.join(slotDir(root, id), '.cargo', 'config.toml');
  // w7904: every binary cargo runs in the slot starts through FF Factory's runner (machine/ffuTestRunner.ts, its own copy
  // beside this file, so an update never pulls it from under a running test), which records a worker's libtest results and
  // times for the test history (docs/test-history.md) and passes everything else through untouched. The take and the
  // daemon's slot report (refreshSlotCargoConfigs, every few minutes) rewrite it, so an update's new node path reaches a held
  // slot within minutes. The node flags are this process's own (strip-types on a node older than 23.6), as the shim's.
  // w7946: the node is the workers' (slotRunnerNode), never the writer's: the daemon's report writes it too.
  const runner = path.join(path.dirname(file), 'ffu-test-runner.ts');
  let runs = false;
  try {
    const src = fs.readFileSync(runnerSource, 'utf8');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(runner) || fs.readFileSync(runner, 'utf8') !== src) {
      // this process's own temp name: a take and the daemon's report may write at once
      fs.writeFileSync(`${runner}.${process.pid}.tmp`, src);
      fs.renameSync(`${runner}.${process.pid}.tmp`, runner);
    }
    runs = node !== undefined && fs.existsSync(node);
  } catch {
    // best effort: without the runner the slot builds and tests as before, unrecorded
  }
  const runnerLines = runs ? `# w7904: FF Factory's test runner records libtest results for the test history; FF_FFU_TEST_RUNNER=off skips the record.\n[target.'cfg(all())']\nrunner = [${[fwd(node!), ...nodeArgs, fwd(runner)].map((a) => JSON.stringify(a)).join(', ')}]\n` : '';
  // w11872 (superseding w5499): enable incremental compilation in dev/test builds via [profile.dev] (never CARGO_INCREMENTAL=1
  // or [build], which would also turn incremental on for --release / profile.release and override per-package settings).
  // Non-sim crates cut 1-line edit rebuilds by 47%-71% (measured on lothlaptop in w100477/w100478), while SLOT_NO_INCREMENTAL_CRATES
  // stay non-incremental at opt-level = 3 so ffu-sim does not regress (+12.8%-15.2% measured) or bloat debug/incremental/.
  // CARGO_INCREMENTAL=0 in a worker's shell still disables incremental for one command; release builds and PR CI are untouched.
  const incLines = `# w11872: incremental on for dev/test builds only (release/bench untouched); sim crates stay non-incremental at opt-level = 3.\n[profile.dev]\nincremental = true\n${SLOT_NO_INCREMENTAL_CRATES.map((c) => `[profile.dev.package.${c}]\nincremental = false\n`).join('')}`;
  const optLines = `# w10332: these build unoptimised in dev and test builds, as in ffu's pull request gate; release builds are untouched.\n${SLOT_OPT0_CRATES.map((c) => `[profile.dev.package.${c}]\nopt-level = 0\n`).join('')}`;
  const text = `# Written by FF Factory's ffu-slot (w4258): this slot's builds go in its own warm target.\n[build]\ntarget-dir = ${JSON.stringify(fwd(slotTarget(root, id)))}\n${incLines}${optLines}${runnerLines}`;
  try {
    if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
  } catch {
    // best effort: CARGO_TARGET_DIR from envLines still points the build there
  }
}

/** w7904: every made slot's cargo config and runner on the workers' node (slotRunnerNode, w7946; an update moves the node); a no-op when unchanged. */
export function refreshSlotCargoConfigs(root: string, st: FfuSlotState = readSlotState(root)): void {
  for (const s of st.slots) if (fs.existsSync(slotDir(root, s.id))) writeSlotCargoConfig(root, s.id);
}

/** Put a slot's checkout on `branch` (or detached at origin/main), discarding what a stopped holder left only when it held no work. */
/** w7100: under enforce, why a slot's checkout may be neither rescued nor reset (the pin warns about it), else undefined. */
function pinBarred(d: FfuSlotDeps, id: string): string | undefined {
  if (d.pinMode !== 'enforce') return undefined;
  const wt = slotCheckout(d.root, id);
  // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
  if (!fs.existsSync(path.join(wt, '.git'))) return undefined;
  const { warning } = checkoutPin({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root));
  return warning ? pinRefusal(warning, 'it was skipped, its checkout neither rescued nor reset') : undefined;
}

function prepare(d: FfuSlotDeps, id: string, branch: string | undefined, base: string, newHolder: boolean): void {
  prepareCheckout(d, id, branch, base, newHolder);
  if (d.lfLater) d.lfLater.add(id);
  else lfNow(d, id);
}

function lfNow(d: FfuSlotDeps, id: string): void {
  const n = lfCheckout(d, id);
  if (n) d.say(`ffu-slot: ${id}: rewrote ${n} file(s) checked out with CRLF as committed (LF), as CI checks them out (w8459)\n`);
}

/**
 * w8459: the tracked files `git ls-files --eol` shows committed LF but written CRLF in the work tree, which an eol rule of
 * .gitattributes does not ask for (`*.cmd text eol=crlf` keeps CRLF). Entries (NUL-separated from -z, which
 * leaves paths unquoted; else lines): `i/lf    w/crlf  attr/text eol=crlf  \t<path>`.
 */
export function crlfCopies(eolOut: string): string[] {
  const out: string[] = [];
  for (const line of eolOut.split(eolOut.includes('\0') ? '\0' : '\n')) {
    const tab = line.indexOf('\t');
    if (tab < 0) continue;
    const [index, work, ...attr] = line.slice(0, tab).trim().split(/\s+/);
    if (index === 'i/lf' && work === 'w/crlf' && !attr.join(' ').includes('eol=crlf')) out.push(line.slice(tab + 1).replace(/\r$/, ''));
  }
  return out;
}

/**
 * w8459: rewrite a slot's CRLF copies of LF files as committed, once (checkouts made before core.autocrlf=input keep them:
 * a checkout rewrites only the files that change). Runs on a clean tree (prepare saved or refused any work first). git skips a
 * file whose stat matches its index entry, so each copy is deleted and checked out again. The count rewritten.
 */
function lfCheckout(d: FfuSlotDeps, id: string): number {
  const wt = slotCheckout(d.root, id);
  const pin = { ...NO_GIT_REWRITES, ...readPinEnv({ dir: wt, commonDir: repoDir(d.root) }, slotStores(d.root)) };
  const ls = d.git(['ls-files', '--eol', '-z'], wt, pin);
  if (ls.code !== 0) return 0;
  const files = crlfCopies(ls.out);
  if (!files.length) return 0;
  for (const f of files) fs.rmSync(path.join(wt, f), { force: true });
  // Only these files: the slot is its holder's by now, whose own edits elsewhere stay (w10397).
  for (let i = 0; i < files.length; i += 100) must(d.git(['--literal-pathspecs', 'checkout', '--quiet', '--', ...files.slice(i, i + 100)], wt, pin), 'git checkout');
  return files.length;
}

/** w5616: origin's branches as the shared clone holds them; a slot clone gets a copy of these refs (the objects are borrowed). */
const ORIGIN_REFS = '+refs/remotes/origin/*:refs/remotes/origin/*';

/** A git config file's entries as `git config --list -z` gives them: [key, value] (a bare key's value 'true'). */
function readGitConfig(d: FfuSlotDeps, file: string): [string, string][] {
  return must(d.git(['config', '--file', file, '--list', '-z']), `reading ${fwd(file)}`)
    .split('\0')
    .filter(Boolean)
    .map((e) => {
      const i = e.indexOf('\n');
      return i < 0 ? [e, 'true'] : [e.slice(0, i), e.slice(i + 1)];
    });
}

/**
 * w5616 (lease stage 2): a fresh slot clone's git folder at `gd`, as slotRepo.ts's initGitDir makes the game repo's: the shared
 * clone's COPIED_KEYS (origin's url, the LFS filter, who commits) and `branch`'s upstream, origin's fetch refspec, the slots'
 * hooks and LF checkouts (w6038, w8459), and alternates to the shared clone's objects. Sync, as the take is.
 */
function initSlotGitDir(d: FfuSlotDeps, gd: string, branch: string | undefined, extra: [string, string][]): void {
  const repo = repoDir(d.root);
  fs.rmSync(gd, { recursive: true, force: true });
  must(d.git(['init', '--quiet', '--bare', gd]), 'git init');
  const cfg = readGitConfig(d, path.join(repo, 'config'));
  const last = (k: string) => cfg.filter(([key]) => key.toLowerCase() === k.toLowerCase()).slice(-1);
  const upstream = branch ? [`branch.${branch}.remote`, `branch.${branch}.merge`].flatMap(last) : [];
  fs.writeFileSync(path.join(gd, 'config'), configText(slotConfigEntries(d, cfg, [...upstream, ...extra])));
  fs.writeFileSync(path.join(gd, 'objects', 'info', 'alternates'), `${gitPathForm(path.join(repo, 'objects'))}\n`);
}

/** A slot clone's config as FF Factory writes it (initSlotGitDir, resetSlotConfig): `cfg` is the shared clone's, `more` goes last. */
function slotConfigEntries(d: FfuSlotDeps, cfg: [string, string][], more: [string, string][]): [string, string][] {
  const last = (k: string) => cfg.filter(([key]) => key.toLowerCase() === k.toLowerCase()).slice(-1);
  return [
    ['core.repositoryformatversion', '0'],
    ['core.bare', 'false'],
    ['core.logallrefupdates', 'true'],
    ...COPIED_KEYS.filter((k) => k !== 'core.autocrlf').flatMap(last),
    ['core.autocrlf', 'input'],
    ['core.hooksPath', fwd(slotHooksDir(d))],
    ['remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*'],
    ...more,
  ];
}

/**
 * Review of #2066, F7: a slot clone passes from holder to holder, and its config is its own git folder's: a key one holder set
 * there (core.alternateRefsCommand, core.fsmonitor, an include.path, a filter driver, a pager) would run in the next holder's
 * own git. A take for a new holder writes it again as a fresh clone's, keeping only each branch's upstream on origin (what
 * `git push -u` writes). True when it changed the file. An unreadable config is written again too.
 */
function resetSlotConfig(d: FfuSlotDeps, wt: string): boolean {
  const file = path.join(wt, '.git', 'config');
  // Read only a plain file (a link or a fifo planted there is replaced, not followed).
  const plain = fs.lstatSync(file, { throwIfNoEntry: false })?.isFile() ?? false;
  let kept: [string, string][] = [];
  try {
    if (plain) kept = readGitConfig(d, file).filter(keptUpstream);
  } catch {
    // a config git cannot read keeps nothing
  }
  const text = configText(slotConfigEntries(d, readGitConfig(d, path.join(repoDir(d.root), 'config')), kept));
  if (plain && fs.readFileSync(file, 'utf8') === text) return false;
  // A random new name, opened exclusive, then renamed over: a link the last holder left at a fixed temp name is never written
  // through (review of #2135, R4).
  writeFresh(file, text, true);
  return true;
}

/**
 * Review of #2135, R1: the upstream entries resetSlotConfig keeps, `branch.<b>.remote = origin` and `branch.<b>.merge =
 * refs/heads/<b'>`, only where both names are plain branch names (slotBranchName): a subsection is the one part of a key a
 * holder writes freely, and nothing else of the old config is carried.
 */
export function keptUpstream([k, v]: [string, string]): boolean {
  const m = /^branch\.(.+)\.(remote|merge)$/i.exec(k);
  if (!m || !slotBranchName(m[1])) return false;
  return m[2].toLowerCase() === 'remote' ? v === 'origin' : v.startsWith('refs/heads/') && slotBranchName(v.slice('refs/heads/'.length));
}

/**
 * A branch name as `git check-ref-format --branch` takes it, with nothing that needs quoting in a config subsection: no
 * `"`, `\`, space or control character, `..`, `@{`, `~^:?*[`, a part starting with `.` or ending `.lock`, `//`, or a
 * leading `-` or `/`, a trailing `/` or `.`; never `@` alone.
 */
export function slotBranchName(b: string): boolean {
  if (!b || b === '@' || b.length > 255) return false;
  if (/["\\\s\x00-\x1f\x7f~^:?*[]|\.\.|@\{|\/\/|^[-/]|[/.]$/.test(b)) return false;
  return b.split('/').every((part) => part !== '' && !part.startsWith('.') && !part.endsWith('.lock'));
}

/**
 * w5616: make a slot's checkout a clone of its own at origin/<base>, detached: built and checked out in `.git.new`, and moved
 * into place last, so a `.git` is only ever a whole clone with its files out (review of #2066, F2: a rename before the reset
 * left a `.git` with no index, every file "deleted", which the next take rescued as the holder's work). A make cut off before
 * its rename leaves a `.git.new` with no `worktree-pointer`, which the next take removes and makes again (dropHalfMade, F1).
 * `halfMade`: the files there are a cut-off make's own. Any others are refused: saveBeforeReset moved a holder's aside (w11639).
 */
function makeSlotClone(d: FfuSlotDeps, wt: string, base: string, halfMade: boolean): void {
  const repo = repoDir(d.root);
  // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
  if (!halfMade && fs.existsSync(wt) && fs.readdirSync(wt).length) throw new Error(`${fwd(wt)} has files and no .git, so what they are is not known: nothing there was changed`);
  fs.rmSync(wt, { recursive: true, force: true });
  fs.mkdirSync(wt, { recursive: true });
  const gd = path.join(wt, '.git.new');
  initSlotGitDir(d, gd, undefined, []);
  must(d.git(['--git-dir', gd, 'fetch', '--quiet', '--no-tags', repo, ORIGIN_REFS]), 'git fetch (origin refs from the shared clone)');
  const sha = must(d.git(['--git-dir', gd, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${base}^{commit}`]), `finding origin/${base}`).trim();
  fs.writeFileSync(path.join(gd, 'HEAD'), `${sha}\n`);
  must(d.git(['reset', '--hard', '--quiet'], wt, { GIT_DIR: gd, GIT_WORK_TREE: wt }), 'git reset');
  fs.renameSync(gd, path.join(wt, '.git'));
}

/**
 * w5616 (review of #2066, F2): a conversion cut off after its clone's folder moved in may leave the worktree's old pointer file,
 * `.git.worktree`, beside the `.git` folder. It is not work: removed before any look at the checkout's changes (uncommitted,
 * editedAt, rescueWork), so no rescue commits it as what a holder left.
 */
function dropLeftoverPointer(wt: string): void {
  if (fs.statSync(path.join(wt, '.git'), { throwIfNoEntry: false })?.isDirectory()) fs.rmSync(path.join(wt, '.git.worktree'), { force: true });
}

/**
 * w5616 (review of #2066, F1): a make cut off before its rename leaves `.git.new` and no `.git`. `git init` writes its HEAD
 * at once, so finishConversion would move a folder with no config, alternates or index into place, a slot the holder's own
 * git cannot use. A make has no work to keep: only a conversion writes `worktree-pointer` (before its renames), so a
 * `.git.new` without one is removed here and the take makes the clone again. Returns whether it removed one.
 */
function dropHalfMade(wt: string): boolean {
  const gd = path.join(wt, '.git.new');
  if (!fs.existsSync(gd) || fs.existsSync(path.join(wt, '.git')) || fs.existsSync(path.join(gd, 'worktree-pointer'))) return false;
  fs.rmSync(gd, { recursive: true, force: true });
  return true;
}

/**
 * w5616: turn a slot's worktree of the shared clone into a clone of its own, in place: its HEAD, index and branch come along,
 * so no file in it changes. The worktree's record in the shared clone goes last, so its branch is no longer "checked out"
 * there. Runs on a pinned, clean checkout (prepareCheckout's look and dirty check came first). What it did, in words.
 */
function convertSlotWorktree(d: FfuSlotDeps, wt: string): string {
  const repo = repoDir(d.root);
  const pin = pinCheckout({ dir: wt, commonDir: repo }, slotStores(d.root));
  if ('error' in pin) throw new Error(`${fwd(wt)} was not made a clone of its own: ${pin.error}`);
  const own = pin.gitDir;
  const branch = /^ref: refs\/heads\/(.+?)\s*$/m.exec(fs.readFileSync(path.join(own, 'HEAD'), 'utf8'))?.[1];
  const gd = path.join(wt, '.git.new');
  const cfgWt = path.join(own, 'config.worktree');
  initSlotGitDir(d, gd, branch, fs.existsSync(cfgWt) ? readGitConfig(d, cfgWt) : []);
  const refs = [ORIGIN_REFS, ...(branch && d.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo).code === 0 ? [`+refs/heads/${branch}:refs/heads/${branch}`] : [])];
  must(d.git(['--git-dir', gd, 'fetch', '--quiet', '--no-tags', '--update-head-ok', repo, ...refs]), 'git fetch (refs from the shared clone)');
  if (refs.length > 1) copyUnpushed(d, gd, branch!);
  for (const f of ['HEAD', 'index', 'ORIG_HEAD', 'MERGE_HEAD', 'FETCH_HEAD']) if (fs.existsSync(path.join(own, f))) fs.copyFileSync(path.join(own, f), path.join(gd, f));
  const exclude = path.join(repo, 'info', 'exclude');
  if (fs.existsSync(exclude)) fs.copyFileSync(exclude, path.join(gd, 'info', 'exclude'));
  const pointer = fs.readFileSync(path.join(wt, '.git'), 'utf8');
  fs.writeFileSync(path.join(gd, 'worktree-pointer'), pointer);
  // The pointer file goes (its text is kept in worktree-pointer), then the clone's folder moves in: a cut between them leaves
  // .git missing and .git.new whole, which finishConversion completes. No .git.worktree is left behind for a later take to
  // see as untracked work (review of #2066, F2).
  fs.rmSync(path.join(wt, '.git'), { force: true });
  fs.renameSync(gd, path.join(wt, '.git'));
  const rec = worktreeRecordOf(pointer, wt, repo);
  try {
    if (rec) fs.rmSync(rec, { recursive: true, force: true });
  } catch (e) {
    d.say(`ffu-slot: could not remove ${fwd(rec!)} (${(e as Error).message}); the next take that can, does (dropConvertedRecords)\n`);
  }
  if (refs.length > 1) retireLegacyBranch(d, path.basename(path.dirname(wt)), branch!);
  return `made a clone of its own (it was a worktree of the shared clone) on ${branch ?? 'a detached HEAD'}`;
}

/**
 * w5616: the shared clone's worktree records whose checkout became a clone of its own (the record's `gitdir` names a `.git`
 * that is a folder now). A conversion removes its record last; one it could not remove would keep the branch "checked out"
 * here, and `git worktree prune` keeps a record whose path exists. Best effort, at every take.
 */
function dropConvertedRecords(repo: string): void {
  const trees = path.join(repo, 'worktrees');
  let names: string[];
  try {
    names = fs.readdirSync(trees);
  } catch {
    return;
  }
  for (const n of names) {
    try {
      const dot = path.resolve(trees, n, fs.readFileSync(path.join(trees, n, 'gitdir'), 'utf8').trim());
      if (path.basename(dot) === '.git' && fs.statSync(dot).isDirectory()) fs.rmSync(path.join(trees, n), { recursive: true, force: true });
    } catch {
      // not readable or not there: git worktree prune's to judge
    }
  }
}

/** w5616: the other slot whose checkout is on `branch` (a clone's HEAD, or a worktree's), if any. */
function slotOnBranch(d: FfuSlotDeps, id: string, branch: string): string | undefined {
  let ids: string[];
  try {
    ids = fs.readdirSync(slotsBase(d.root)).filter((n) => n !== id && /^slot\d+$/.test(n));
  } catch {
    return undefined;
  }
  return ids.sort().find((o) => checkoutBranch(slotCheckout(d.root, o)) === branch);
}

/**
 * Review of #2066, F4: the shared clone's `branch` commits origin lacks (a worktree holder's unpushed work) copied into the
 * slot clone's own objects at `gd`. A fetch from the shared clone copies none (the alternates already hold them), and a
 * shared clone made again would not have them. Through a bundle, as no git call here takes stdin; nothing to copy is no error.
 */
function copyUnpushed(d: FfuSlotDeps, gd: string, branch: string): void {
  const bundle = path.join(gd, 'unpushed.bundle');
  const made = d.git(['bundle', 'create', '--quiet', bundle, `refs/heads/${branch}`, '--not', '--remotes=origin'], repoDir(d.root));
  // A copy that fails leaves the commits borrowed, as before this: said, never a failed take.
  const packDir = path.join(gd, 'objects', 'pack');
  const packs = () => new Set(fs.readdirSync(packDir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.pack')).map((e) => e.name));
  try {
    const before = made.code === 0 ? packs() : new Set<string>();
    const got = made.code === 0 ? d.git(['--git-dir', gd, 'bundle', 'unbundle', bundle]) : made;
    if (got.code !== 0 && !(got === made && /empty bundle/i.test(made.err))) d.say(`ffu-slot: ${branch}'s unpushed commits stay borrowed from the shared clone, not copied: ${got.err.trim()}\n`);
    // Review of #2135, R2: gc repacks with --local, which leaves out every object an alternate also has, so the copied pack
    // is kept (`.keep`) or the slot's first gc would drop the copy again.
    if (got.code === 0) for (const p of packs()) if (!before.has(p)) fs.writeFileSync(path.join(packDir, p.replace(/\.pack$/, '.keep')), 'ffu-slot: unpushed commits copied from the shared clone (w5616)\n');
  } finally {
    fs.rmSync(bundle, { force: true });
  }
}

/**
 * Review of #2066, F6: a branch the shared clone held from the worktree layout comes into the first slot clone that takes it
 * (prepareCheckout). Left in the shared clone's refs/heads it would come again into every later slot that lacks the branch,
 * and win over origin's (localAhead) long after origin moved on. Once a slot holds it, it moves to refs/ffu-slot-legacy/
 * (still a ref, so its commits stay), unless a worktree of the shared clone still has it checked out. A rescue branch stays:
 * pushRescue pushes it from there.
 */
function retireLegacyBranch(d: FfuSlotDeps, id: string, branch: string): void {
  if (branch.startsWith('rescue/')) return;
  const repo = repoDir(d.root);
  const ref = `refs/heads/${branch}`;
  const sha = d.git(['rev-parse', '--verify', '--quiet', ref], repo).out.trim();
  if (!sha) return;
  const trees = d.git(['worktree', 'list', '--porcelain'], repo);
  if (trees.code !== 0 || trees.out.split(/\r?\n/).includes(`branch ${ref}`)) return;
  const moved = d.git(['update-ref', `refs/ffu-slot-legacy/${branch}`, sha], repo).code === 0 && d.git(['update-ref', '-d', ref, sha], repo).code === 0;
  d.say(
    moved
      ? `ffu-slot: ${id} now holds ${branch}; the shared clone keeps its old copy as refs/ffu-slot-legacy/${branch} (w5616)\n`
      : `ffu-slot: ${id} now holds ${branch}; the shared clone's old copy could not be set aside, so another slot may take it in again\n`,
  );
}

function prepareCheckout(d: FfuSlotDeps, id: string, branch: string | undefined, base: string, newHolder = false): void {
  const repo = repoDir(d.root);
  const wt = slotCheckout(d.root, id);
  fs.mkdirSync(slotDir(d.root, id), { recursive: true });
  // w7946: the take runs as the worker, so it sees a runner node the worker cannot start (gone, or in the daemon's closed folder).
  const stale = slotRunnerProblem(d.root, id);
  writeSlotCargoConfig(d.root, id);
  const still = slotRunnerProblem(d.root, id);
  if (still) d.say(`ffu-slot: WARNING: ${still}; cargo test there fails until it is rewritten (w7946)\n`);
  else if (stale) d.say(`ffu-slot: ${stale}; rewrote it ${slotRunnerNode(d.root) ? "to the workers' node" : "without a runner until the workers' node is in place"} (w7946)\n`);
  // w5616 (lease stage 2): each slot's checkout is a clone of its own that borrows the shared clone's objects, so a worker's
  // git in its slot writes only that slot's folder (the fence's per-slot write set). A cut-off conversion is finished first.
  const halfMade = dropHalfMade(wt);
  if (halfMade) d.say(`ffu-slot: ${id}: removed a clone a cut-off take had half made; making it again (w5616)\n`);
  dropLeftoverPointer(wt);
  if (finishConversion(wt)) d.say(`ffu-slot: ${id}: finished making its checkout a clone of its own (w5616)\n`);
  // True when this take wrote the slot's git folder itself (made it, or made it a clone): its config is FF Factory's already.
  let written = false;
  if (!fs.existsSync(path.join(wt, '.git'))) {
    makeSlotClone(d, wt, base, halfMade);
    written = true;
  } else {
    // w7089: a reset and a clean in a work tree the checkout's config names would overwrite and delete files there.
    // w7100 (w7099's L2): the same look as a rescue's, said in warn and refused under enforce before the reset.
    const look = checkoutPin({ dir: wt, commonDir: repo }, slotStores(d.root));
    if (look.warning && d.pinMode === 'enforce') throw new Error(`${id}: ${pinRefusal(look.warning, 'its checkout was not reset')}`);
    if (look.warning) d.say(`ffu-slot: ${id}: ${look.warning}\n`);
    // w7295: never reset or clean a tree that holds uncommitted or untracked changes: takeSlot saves them first (keepDirtyWork),
    // and anything still there (or a status that cannot be read) refuses the take with the checkout as it was.
    const dirty = uncommitted(d, id);
    if (dirty) throw new Error(`${id}: refused to reset its checkout: ${dirty}, not saved. Commit it there (git add -A && git commit -m WIP), then take again`);
    // w5616: a worktree (the layout before) becomes a clone of its own here, on a clean tree, before the reset.
    if (isWorktree(wt) && !look.warning) {
      d.say(`ffu-slot: ${id}: ${convertSlotWorktree(d, wt)} (w5616)\n`);
      written = true;
    }
    const old = readPinEnv({ dir: wt, commonDir: repo }, slotStores(d.root));
    must(d.git(['reset', '--hard', '--quiet'], wt, old), 'git reset');
    must(d.git(['clean', '-fdq'], wt, old), 'git clean');
  }
  const pin = readPinEnv({ dir: wt, commonDir: repo }, slotStores(d.root));
  const inWt = (args: string[]) => d.git(args, wt, pin);
  const clone = !isWorktree(wt);
  if (clone) {
    // F7: a new holder's git reads none of the config the last holder wrote (resetSlotConfig), before any git runs there again.
    if (newHolder && !written && resetSlotConfig(d, wt)) d.say(`ffu-slot: ${id}: its git config was written again for its new holder (w5616)\n`);
    // origin's branches as this take fetched them, and the slots' own config kept as FF Factory sets it (a worker may change it)
    must(inWt(['fetch', '--quiet', '--no-tags', '--prune', repo, ORIGIN_REFS]), 'git fetch (origin refs from the shared clone)');
    const hooks = fwd(slotHooksDir(d));
    for (const [k, v] of [['core.hooksPath', hooks], ['core.autocrlf', 'input']] as const) if (inWt(['config', '--local', '--get', k]).out.trim() !== v) must(inWt(['config', '--local', k, v]), 'git config');
  }
  if (!branch) {
    must(inWt(['checkout', '--quiet', '--detach', `origin/${base}`]), 'git checkout');
    return;
  }
  // In a clone the branch is the slot's own; the git folder that holds the branches is the shared clone for a worktree.
  const at = clone ? wt : repo;
  const atEnv = clone ? pin : undefined;
  // w11639: a look that failed is not "no such branch": checkout -B would then move a local branch off its unpushed commits
  const has = (ref: string) => refThere(d.git(['rev-parse', '--verify', '--quiet', ref], at, atEnv), ref);
  let local = has(`refs/heads/${branch}`);
  const remote = has(`refs/remotes/origin/${branch}`);
  if (clone && !local && refThere(d.git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], repo), `refs/heads/${branch}`)) {
    // w5616: a branch the shared clone holds from the worktree layout (a stopped holder's commits) comes into the slot as it is
    must(inWt(['fetch', '--quiet', '--no-tags', repo, `refs/heads/${branch}:refs/heads/${branch}`]), 'git fetch (the branch from the shared clone)');
    if (remote) inWt(['branch', '--quiet', '--set-upstream-to', `origin/${branch}`, branch]);
    local = true;
    copyUnpushed(d, path.join(wt, '.git'), branch);
    retireLegacyBranch(d, id, branch);
  }
  // A local branch with commits origin lacks is kept as it is (a stopped holder's work); otherwise it follows origin.
  const localAhead = local && remote && d.git(['merge-base', '--is-ancestor', `refs/heads/${branch}`, `refs/remotes/origin/${branch}`], at, atEnv).code !== 0;
  // A branch another slot is on gets a detached checkout of its tip here (git checks a branch out in one worktree only, and
  // two clones on one branch would each move it their own way).
  const peer = clone
    ? slotOnBranch(d, id, branch)
    : d
        .git(['worktree', 'list', '--porcelain'], repo)
        .out.split(/\r?\n\r?\n/)
        .some((b) => b.includes(`\nbranch refs/heads/${branch}`) && !path.resolve(b.split(/\r?\n/)[0].replace(/^worktree /, '')).startsWith(path.resolve(wt)))
      ? 'another slot'
      : undefined;
  if (peer) {
    let tip: string | undefined;
    // w5616: the peer's commits are in its own clone: its tip is fetched from there (origin's when that already holds it).
    // Review of #2066, F3: only from a checkout the pin finds as FF Factory made it (its own .git, alternates to the slots'
    // stores), so a peer whose .git names another folder serves nothing here; then the tip is the local or origin's one below.
    const peerWt = slotCheckout(d.root, peer);
    const peerWarn = clone ? checkoutPin({ dir: peerWt, commonDir: repo }, slotStores(d.root)).warning : undefined;
    if (peerWarn) d.say(`ffu-slot: ${id}: ${branch}'s tip was not read from ${peer}: ${peerWarn}\n`);
    if (clone && !peerWarn && inWt(['fetch', '--quiet', '--no-tags', peerWt, `refs/heads/${branch}`]).code === 0) {
      const sha = must(inWt(['rev-parse', 'FETCH_HEAD']), 'git rev-parse').trim();
      tip = remote && inWt(['merge-base', '--is-ancestor', sha, `refs/remotes/origin/${branch}`]).code === 0 ? `refs/remotes/origin/${branch}` : sha;
    } else if (local && (localAhead || !remote)) tip = `refs/heads/${branch}`;
    else if (remote) tip = `refs/remotes/origin/${branch}`;
    if (!tip) throw new Error(`${id}: ${branch} is checked out in ${peer}, whose tip could not be read here`);
    must(inWt(['checkout', '--quiet', '--detach', tip]), 'git checkout');
    d.say(`ffu-slot: ${branch} is checked out in ${peer}: this one is detached at its tip (push with git push origin HEAD:${branch})\n`);
    return;
  }
  const args = localAhead || (local && !remote) ? ['checkout', '--quiet', branch] : ['checkout', '--quiet', '-B', branch, remote ? `origin/${branch}` : `origin/${base}`];
  must(inWt(args), 'git checkout');
  if (!remote) d.say(`ffu-slot: ${branch} is new: made from origin/${base}\n`);
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const fwd = (p: string) => p.replace(/\\/g, '/');

/**
 * The lines `eval "$(ffu-slot take)"` runs: the slot, its checkout and target, the machine's cargo home inside the root
 * (w5501: a fenced worker can fetch a new crate there, which it could not in the person's ~/.cargo), and a cd into the checkout.
 */
export function envLines(root: string, id: string, cargoHome?: string, rust: string[] = [], cache: string[] = []): string {
  const wt = fwd(slotCheckout(root, id));
  // w11872: unset CARGO_INCREMENTAL so slot<N>/.cargo/config.toml ([profile.dev] incremental = true, sim crates false)
  // controls dev/test builds without touching --release / profile.release (CARGO_INCREMENTAL=1 would force incremental on release).
  return [...rust, ...cache, `export FFU_SLOT=${q(id)}`, `export FFU_DIR=${q(wt)}`, `export CARGO_TARGET_DIR=${q(fwd(slotTarget(root, id)))}`, 'unset CARGO_INCREMENTAL', ...(cargoHome ? [`export CARGO_HOME=${q(fwd(cargoHome))}`] : []), `cd ${q(wt)}`, ''].join('\n');
}

export interface TakeOptions {
  branch?: string;
  base?: string;
  remote?: string;
  /** w8544: set under the lock as the slot is claimed: whether it was last someone else's (or never anyone's). */
  claimed?: { changedHands?: boolean; from?: TakeSweepFrom };
}

/** No slot can be had now (all held, or no disk for a new one): `take --wait` waits on it; the CLI exits 4. */
export class NoFreeSlot extends Error {}
/** w10397: refused since every slot this machine may have is held: the refusal a later look may answer again (standingRefusal). */
class AllHeld extends NoFreeSlot {}

/** What a worker that finds no free slot does (w5885): wait, never build elsewhere. */
export const NO_SLOT_ADVICE =
  'Wait for one: run `ffu-slot take --wait 9 --branch <your branch>` (it looks every 30 s and keeps your place in line, w7548), or call blocked_on with ffu_slot: true and end your turn: you keep your place and are resumed when a slot is yours (w10898). Push no ffu code you have not compiled. Do not build ffu anywhere else: not in $TMPDIR, not in a clone or worktree of your own (w5885)';

/** w5885: the slots a session holds, the most recently used first. */
export function heldSlots(st: FfuSlotState, session: string): FfuSlot[] {
  const used = (s: FfuSlot) => Date.parse(s.usedAt ?? '') || 0;
  return st.slots.filter((s) => session && s.holder === session).sort((a, b) => used(b) - used(a));
}

/**
 * w8726: a slot could be had, but the disk cannot hold the cold build its hand-over would cause. A NoFreeSlot, so the take
 * answers 4, keeps its place in line and `take --wait` looks again, as with no free slot.
 */
export class DiskShort extends NoFreeSlot {}
/** In a DiskShort's message: the daemon's `ffu/slot` handler knows the refusal by it in what the run said. */
export const ADMISSION_REFUSED = "the disk cannot hold this slot's cold build (w8726 admission)";
/** The daemon's call for the ffu first clean-up step, from a take that runs in the worker's own process. */
export const FFU_FIRST_CLEANUP_RPC = 'ffu/first-cleanup';
/** How long a refused take waits for that step before it answers without it. */
export const ADMISSION_ASK_WAIT_MS = 90_000;

const targetMtime = (root: string, id: string): number => {
  try {
    // sync-ok: a take, a sweep or the daemon's `list --json`, each a process of its own (readFfuSlotsReport)
    return fs.statSync(slotTarget(root, id)).mtimeMs;
  } catch {
    return -1;
  }
};
/** w11648: the size a report gives: the one on file while the target is the one measured, 0 once it is gone (moved aside or cleaned up). */
function sizeReported(d: FfuSlotDeps, s: FfuSlot): { targetBytes?: number; sizedAt?: string } {
  const mtime = targetMtime(d.root, s.id);
  if (mtime < 0) return { targetBytes: 0, sizedAt: new Date(d.now()).toISOString() };
  return s.sized?.mtime === mtime ? { targetBytes: Math.round(s.sized.gb * 1024 ** 3), sizedAt: s.sized.at } : {};
}
/** How long the daemon's look waits for the slots' lock to keep a size it measured: a take under way holds it for minutes. */
const SIZE_KEEP_WAIT_MS = 2_000;
/**
 * w11648: a free slot whose target is not the one its size was measured on is measured by the daemon's look, once a change:
 * a release measures only with steadyFfu in its facts (none under memory pressure), and a clean-up changes the target after
 * it. Such a warm slot read as cold until the next take, so FFU starts were asked for a cold build's free space.
 */
function sizeFree(d: FfuSlotDeps, st: FfuSlotState): void {
  if (d.session || !d.facts?.steadyFfu) return;
  for (const s of st.slots) {
    const mtime = targetMtime(d.root, s.id);
    if (s.holder || mtime < 0 || s.sized?.mtime === mtime || judgeLate(d)) continue;
    const m = (d.admission?.sizeOf ?? ((x: string) => targetSizeGB(x, { budgetMs: GROWTH_WALK_MS })))(slotTarget(d.root, s.id));
    // A walk cut short still proves a warm target once it counted that much; less says nothing.
    if (!m.whole && m.gb < FFU_WARM_TARGET_MIN_GB) continue;
    const sized = sizedAs(m, d.now(), mtime);
    try {
      withLock({ ...d, lockUntil: d.now() + SIZE_KEEP_WAIT_MS }, () => {
        const now = readSlotState(d.root);
        const same = now.slots.find((x) => x.id === s.id);
        if (!same || same.holder || targetMtime(d.root, s.id) !== mtime) return;
        same.sized = sized;
        writeSlotState(d.root, now);
      });
    } catch (e) {
      if (!(e instanceof LockBusy)) d.say(`ffu-slot: ${s.id}'s size not kept: ${(e as Error).message}\n`); // the next look measures it again
    }
    s.sized = sized;
  }
}
const sizedAs = (m: TargetSize, now: number, mtime: number) => ({ gb: Math.round((m.whole ? m.gb : Math.max(m.gb, FFU_COLD_BUILD_GB)) * 10) / 10, whole: m.whole, at: new Date(now).toISOString(), mtime });

/**
 * w8726: a slot's target size, kept on the slot. A size is used again for ADMISSION_SIZE_FRESH_MS while the target folder's
 * own mtime is the same: a clean-up that removed or emptied it (the first step a refused take asks for) measures again, as
 * does an entry added or removed right in it (a build's deeper writes do not change it, hence the time limit too).
 */
function admissionSizer(d: FfuSlotDeps, a: FfuSlotDeps['admission']): (s: FfuSlot) => TargetSize {
  const now = d.now();
  return (s) => {
    const at = Date.parse(s.sized?.at ?? '') || 0;
    const dir = slotTarget(d.root, s.id);
    const mtime = targetMtime(d.root, s.id);
    if (s.sized && now >= at && now - at < ADMISSION_SIZE_FRESH_MS && s.sized.mtime === mtime) return s.sized;
    if (judgeLate(d)) return s.sized ?? { gb: 0, whole: false }; // w10397: no walk of a target after a list's deadline
    const m = (a?.sizeOf ?? targetSizeGB)(dir);
    return (s.sized = sizedAs(m, now, mtime));
  };
}

/**
 * w8726: the need its current take was judged to have, when that judgement belongs to this take: written by the hand-over
 * to this holder (within a minute of its take). A target a clean-up shrank since by more than half a GB is judged again from
 * its size now (w10356): what a cold build lacks, never less than the need it had, since the build may still write all of it.
 */
function admittedNeed(s: FfuSlot, target: TargetSize): { needGB?: number; fromGB?: number } {
  const m = s.admitted;
  if (!m || m.holder !== s.holder) return {};
  const at = Date.parse(m.at);
  const taken = Date.parse(s.takenAt ?? '');
  if (!(at >= taken - 60_000)) return {};
  if (m.targetGB !== undefined && target.gb < m.targetGB - 0.5) {
    if (!target.whole) return {};
    m.gb = Math.max(m.gb, Math.round((FFU_COLD_BUILD_GB - target.gb) * 10) / 10);
    m.targetGB = target.gb;
    m.whole = true;
  }
  return { needGB: m.gb, ...(m.whole && target.whole ? { fromGB: m.targetGB } : {}) };
}

/**
 * w10337: whether the holder of `s` may be building in it: it runs as the cleanup facts say, or its take is newer than those
 * facts, or under FFU_START_GRACE_MS older. The daemon takes a new worker's slot before the worker starts (w5616), so the facts
 * cannot list it yet. On m3, 2026-12-24 03:20:48 to 03:21:00Z, three workers started together were each admitted at 39.1 GB
 * free with "no other build writing", and their builds took the disk to 8 GB.
 */
function holderMayBuild(d: FfuSlotDeps, s: FfuSlot): boolean {
  if (!s.holder) return false;
  if (s.holder === d.session || holderRuns(d, s.holder)) return true;
  return !!d.facts && (Date.parse(s.takenAt ?? '') || 0) + FFU_START_GRACE_MS > Date.parse(d.facts.at ?? '');
}

/** w8726: what each holder's build still has to write (0.5 GB or more), `not` left out: for a take's sum and the slot report. */
function buildsPending(d: FfuSlotDeps, st: FfuSlotState, size: (s: FfuSlot) => TargetSize, not?: FfuSlot): { slot: string; gb: number }[] {
  const now = d.now();
  return st.slots
    .filter((x) => x !== not && now - (Date.parse(x.takenAt ?? '') || 0) <= FFU_COLD_PENDING_MS && holderMayBuild(d, x))
    .map((x) => {
      const t = size(x);
      return { slot: x.id, gb: pendingGB({ targetGB: t.gb, takenMsAgo: now - (Date.parse(x.takenAt ?? '') || 0), live: true, ...admittedNeed(x, t) }) };
    })
    .filter((x) => x.gb >= 0.5);
}

function judgeHandOver(d: FfuSlotDeps, st: FfuSlotState, o: { slot?: FfuSlot; branch?: string; size: (s: FfuSlot) => TargetSize; freeGB: number; measuredGB?: number }): AdmissionVerdict {
  const s = o.slot;
  const ownBranch = !!s && !!o.branch && s.branch === o.branch;
  const target = s ? o.size(s) : { gb: 0, whole: true };
  // No need (a warm slot of the own branch): the other holders' targets are not walked.
  const needs = !s || admissionNeedGB({ targetGB: target.gb, ownBranch, measuredGB: o.measuredGB, steady: d.facts?.steadyFfu }) > 0;
  const others = !needs ? [] : buildsPending(d, st, o.size, s);
  return judgeAdmission({ slot: s?.id ?? 'new', fresh: !s, target, ownBranch, freeGB: o.freeGB, others, warnGB: d.facts?.warnFreeGB, measuredGB: o.measuredGB, steady: d.facts?.steadyFfu });
}

/**
 * w10337: why a take by a worker not in line yet would be refused each of these released slots, for `ffu-slot list` and the
 * portal's report: set aside for a worker in line, or no disk for a build on another branch. On m3 (2026-12-25) both slots read
 * "FREE (released)" for an hour while every take was refused. Says it only: takes are judged by takeLocked and admit.
 */
function freeSlotWaits(d: FfuSlotDeps, st: FfuSlotState, open: readonly FfuSlot[]): Map<string, { waits: 'line' | 'disk'; why: string }> {
  const out = new Map<string, { waits: 'line' | 'disk'; why: string }>();
  const now = d.now();
  let left = [...open];
  const passed = sleepersPassed(d, st);
  const line = lineOf(d, st).filter((w) => !w.disk && asksNow(d, w) && !(passed && asleepInLine(d, st, w)) && heldSlots(st, w.session).length < FFU_SLOTS_PER_WORKER);
  const granted = (w: FfuWaiter) => grantedSlot(d.facts, st, w.session, now);
  for (const w of [...reservedFor(d, st), ...line.filter((x) => !granted(x))]) {
    const s = left[0];
    if (!s) return out;
    left = left.slice(1);
    // w11473: only a resumed worker has a slot set aside against everyone. For the others it said "set aside" too, and a more
    // urgent worker, which goes first (w8597), then took the slot the list had just called another's.
    const how = now - (Date.parse(w.seen) || 0) < WAITER_ACTIVE_MS ? 'asks for it now' : 'asleep in line, resumed for it in its turn';
    out.set(s.id, { waits: 'line', why: granted(w) ? setAsideText(d, w) : `next in line: ${w.session} (${how}); only a more urgent worker goes before it` });
  }
  const freeGB = left.length && (d.admission?.mode() ?? liveAdmissionMode(d.root)) === 'on' ? d.freeGB(d.root) : undefined;
  if (freeGB === undefined) return out;
  const size = admissionSizer(d, d.admission);
  const measuredGB = measuredBuildGB(st.growth, now);
  // Room for a whole cold build beside the others': every hand-over fits, and no free slot's target is walked.
  if (judgeHandOver(d, st, { size, freeGB, measuredGB }).fits) return out;
  for (const s of left) {
    const v = judgeHandOver(d, st, { slot: s, size, freeGB, measuredGB });
    if (!v.fits) out.set(s.id, { waits: 'disk', why: `a build on another branch waits for disk: ${v.text}; under the FFU floor, clean-up takes a released slot's target by itself minutes after its last use` });
  }
  return out;
}

/**
 * w8726: judge a hand-over by the disk its build needs, before anything of the slot is touched. `cands` are the slots the
 * take would pick from, the preferred first, or 'new' for a slot about to be made; never a slot the session holds. Answers
 * the slot to hand over. Mode warn: always the first, with one line in take-sweep.log, and the taker told when it would
 * have waited. Mode on: the first whose need fits (a warm target of the taker's own branch needs nothing, so it is never
 * refused), else DiskShort with the numbers. No free-disk reading, mode off or no `admission`: the first, unjudged.
 * Others' cold builds count only for a live holder within FFU_COLD_PENDING_MS of its take; a walk cut off by its time
 * counts as a full cold build (on another branch it still needs FFU_HANDOVER_GB, w10356).
 */
function admit(d: FfuSlotDeps, st: FfuSlotState, o: TakeOptions, cands: FfuSlot[] | 'new', needCurrent: () => void, more?: () => FfuSlot[]): FfuSlot | undefined {
  const first = cands === 'new' ? undefined : cands[0];
  const a = d.admission;
  if (a) a.judged = undefined; // a look's judgement, never an earlier look's
  const mode = a?.mode() ?? 'off';
  if (!a || mode === 'off') return first;
  const freeGB = d.freeGB(d.root);
  if (freeGB === undefined) return first;
  const now = d.now();
  const size = admissionSizer(d, a);
  const measuredGB = measuredBuildGB(st.growth, now);
  const judge = (s?: FfuSlot) => judgeHandOver(d, st, { slot: s, branch: o.branch, size, freeGB, measuredGB });
  const log = (v: AdmissionVerdict) => (a.log ?? ((l: string) => appendTakeSweepLog(d.root, `${new Date(now).toISOString()} ${l}`)))(admissionLine(mode, d.session, v, a.asked));
  // Third review: the workers refused for disk who asked before this one (by w8597's order) wait for the same room, so while
  // any still asks only a hand-over that needs nothing (a warm slot of the own branch) goes past them. Mode on only.
  const diskAhead = mode === 'on' ? waitersAhead(d, st, true) : [];
  // w10337: one that fits only as the lone build asks the clean-up for the measured room first, then goes in whatever that freed.
  const askFirst = !!a.canAsk && !a.asked;
  const ok = (w: AdmissionVerdict) => w.fits && (!diskAhead.length || w.needGB === 0) && !(w.alone && askFirst);
  let pick = first;
  let v = judge(first);
  if (mode === 'on' && !ok(v) && cands !== 'new') {
    // `more` (free slots outside the take's order) is only built here: its git status per slot is paid only for a refusal.
    for (const s of [...cands.slice(1), ...(more?.() ?? []).filter((x) => !cands.includes(x))]) {
      const w = judge(s);
      if (!ok(w)) continue;
      pick = s;
      v = w;
      break;
    }
  }
  a.alone = mode === 'on' && !!v.alone && !ok(v) && !diskAhead.length;
  if (a.alone) v = { ...v, fits: false, text: `${v.text}; the clean-up is asked for that room once, then it goes ahead` };
  else if (mode === 'on' && v.fits && !ok(v)) {
    v = { ...v, fits: false, text: `${v.text}; ${diskAhead.length} worker(s) refused for disk asked before you and wait for that room (${diskAhead.map((w) => w.session).join(', ')})` };
  }
  if (v.fits || mode !== 'on') {
    needCurrent(); // w10397: before the line is logged, which a look sent off to fetch first would log twice
    log(v);
    if (!v.fits) d.say(`${admissionLine(mode, '', v)}; warn mode refuses nothing, the take goes on\n`);
    // Third review: what this hand-over was judged to need, so others' sums charge a warm take nothing (pendingGB). Kept
    // aside here and written on the slot only by a hand-over that completes (takeLocked), never by a look that is refused.
    a.judged = pick ? { slot: pick.id, gb: v.needGB, targetGB: size(pick).gb, whole: size(pick).whole } : cands === 'new' ? { slot: 'new', gb: v.needGB, targetGB: 0, whole: true } : undefined;
    return pick;
  }
  a.refused = true;
  // One line per wait, not per look: a taker already in line said it at its first refusal.
  // After the clean-up ask, its line once: the waiting that follows looks again every 30 s.
  if ((a.asked && !a.askLogged) || !lineOf(d, st).some((w) => w.session === d.session)) {
    log(v);
    if (a.asked) a.askLogged = true;
  }
  tellAndKeep(d, st);
  throw new DiskShort(`${ADMISSION_REFUSED}: ${v.text}. ${NO_SLOT_ADVICE}`);
}

/** w11267: this computer hands this worker no new slot (noNewHeavyWork). Not a NoFreeSlot: waiting for one gets it nothing. */
export class HeavyWorkOff extends Error {}

/** w11596: the same with an end: the line is kept as it is, so waiting for one in it (asleep) is right. */
export class SlotLineKept extends HeavyWorkOff {}
const LINE_KEPT = 'the slot line on this computer is kept as it is';

function refuseNewSlot(d: FfuSlotDeps): void {
  const { why, keeps } = (d.session && heavyBars(d.root, d.now()).get(d.session)) || {};
  if (why && keeps) {
    keepPlace(slotsBase(d.root), d.session, d.now(), WAITER_KEEP_MS);
    throw new SlotLineKept(`no new build slot is handed out on this computer ${keeps} (${why}); ${LINE_KEPT}. ${HEAVY_WORK_WAIT}`);
  }
  if (why) throw new HeavyWorkOff(`no new build slot on this computer: it takes no new heavy work (${why}). Do not wait for one. ${HEAVY_WORK_CARRY_ON}`);
}

/**
 * Take a slot (or keep the one held): its id, after the checkout is ready. Throws NoFreeSlot with the reason when none can be had.
 * w10397: its waits for the look lock and the slots' lock, one after the other, share one LOCK_WAIT_MS: each had its own.
 */
export function takeSlot(d: FfuSlotDeps, o: TakeOptions = {}): string {
  d.lockUntil = d.now() + LOCK_WAIT_MS;
  try {
    return lookAndTake(d, o);
  } finally {
    d.lockUntil = undefined;
  }
}

function lookAndTake(d: FfuSlotDeps, o: TakeOptions): string {
  const remote = o.remote ?? FFU_REMOTE;
  if (!readSlotState(d.root).slots.some((s) => s.holder === d.session || s.freedFrom === d.session)) refuseNewSlot(d); // before it gets a place in line
  // w10397: the place in line is stamped before the lock and while waiting for it, so a held lock costs nobody their place.
  let stamped = -Infinity;
  const stay = () => {
    if (d.now() - stamped < PLACE_STAMP_MS) return;
    stamped = d.now();
    keepPlace(slotsBase(d.root), d.session, stamped, WAITER_KEEP_MS);
  };
  stay();
  const standing = (st: FfuSlotState, inLine: boolean) =>
    d.refusalFreshMs === undefined ? undefined : standingRefusal(st, { session: d.session, branch: o.branch, max: d.max, facts: d.facts, rank: sessionPriority(d.facts, d.session), now: d.now(), freshMs: d.refusalFreshMs, inLine });
  // w10397: the CRLF look (`git ls-files --eol` reads every file: 17 to 63 s of the slots' lock on LothDesktop) runs once the lock
  // is free. The slot is this session's by then, so no other take or sweep of its checkout can come between.
  const taken = (l: Parameters<typeof takeUnderLock>[2]) => {
    const later = (d.lfLater = new Set<string>());
    let id: string;
    try {
      id = takeUnderLock(d, o, l);
    } finally {
      d.lfLater = undefined;
    }
    if (later.has(id)) {
      try {
        lfNow(d, id);
      } catch (e) {
        // The slot is taken and written down: the take still answers it, and says what is left to do.
        d.say(`ffu-slot: ${id}: ${(e as Error).message}; files may be missing from its checkout: run \`git checkout -- .\` there before you build\n`);
      }
    }
    return id;
  };
  const known = standing(readSlotState(d.root), true);
  if (known !== undefined) throw new NoFreeSlot(known);
  let peeked = d.now();
  const wait = () => {
    stay();
    if (d.now() - peeked < 2000) return;
    peeked = d.now();
    // Another look's refusal, written while this one waited, answers it without its turn.
    const said = standing(readSlotState(d.root), true);
    if (said !== undefined) throw new NoFreeSlot(said);
  };
  const began = d.now();
  // w10397: whether the refs are as new as this take: fetched by it, or by another whose fetch began after it asked.
  let fetched = false;
  const current = () => fetched || fetchBegan(d.root) > began;
  const look = (forSlot: boolean) =>
    withLock(
      d,
      () => {
        if (forSlot) {
          if (!current()) fetched = ensureRepo(d, remote);
          return undefined;
        }
        const st = readSlotLine(d.root);
        if (standing(st, false) !== undefined) return undefined;
        // w10397: the usual refusal (every holder runs and uses its slot) reads no git, so no newer refs could change it: no
        // fetch then (its remote check and fetch took 180 s of a 192 s look on LothDesktop, with the other looks behind it).
        const plain = refusalWithoutGit(d, st);
        if (plain) return plain;
        // w7548: a take that ends refused (every slot held) fetches at most every FETCH_FRESH_MS; one that gets a slot fetches
        // before it hands the checkout over (FetchFirst below).
        if (ensureRepo(d, remote, FETCH_FRESH_MS)) fetched = true;
        return judgedRefusal(d, st);
      },
      wait,
      LOOK_LOCK,
    );
  const judged = look(false);
  try {
    return taken({ standing, judged, current, stay });
  } catch (e) {
    if (!(e instanceof FetchFirst)) throw e;
  }
  look(true);
  return taken({ standing, current: () => true, stay });
}

/** w10397: a slot can be had, but the refs are older than the take: it fetches outside the slots' lock, in line meanwhile, and takes then. */
class FetchFirst extends Error {}

/**
 * w10397: the refusal takeLocked would give when every slot is held, judged without the slots' lock (its git runs and process
 * list took 31-201 s there), and the key of what it was judged on. Undefined whenever anything else may come of the take: a
 * slot of its own or freed from it, a rescue to tell it of, room for a new slot, or any slot not plainly held.
 */
function judgedRefusal(d: FfuSlotDeps, st: FfuSlotState): { why: string; key: string } | undefined {
  if (!d.session || slotsToMake(st.slots, d.max) > 0 || st.slots.some((s) => s.holder === d.session || s.freedFrom === d.session)) return undefined;
  if (st.rescues?.some((x) => x.holder === d.session && !x.told)) return undefined;
  const key = refusalKey(st, d.max, d.facts);
  const c = contention(d, st, true);
  const verdict = c.verdicts && !c.contended ? new Map(c.verdicts) : new Map(st.slots.map((s) => [s, slotFree(d, s, c)] as const));
  if (c.contended) limitContended(d, st, c, verdict);
  limitVerdicts(d, st, verdict);
  if (st.slots.some((s) => verdict.get(s)?.free !== false)) return undefined;
  return { why: allHeldText(d, st, verdict), key };
}

/** w10397: judgedRefusal when no slot's verdict needed git (a checkout's work, its edits), else undefined: the refs must be fresh then. */
function refusalWithoutGit(d: FfuSlotDeps, st: FfuSlotState): { why: string; key: string } | undefined {
  let needed = false;
  const git: FfuSlotDeps['git'] = () => {
    needed = true;
    throw new Error('the slots cannot be judged without git');
  };
  try {
    const r = judgedRefusal({ ...d, git }, st);
    return needed ? undefined : r;
  } catch (e) {
    if (needed) return undefined;
    throw e;
  }
}

/**
 * w10899: under a lowered count, no take gets a slot above it, nor another's slot while as many are held as the count allows: the
 * verdict of each says so. A session's own slot stays its own. With nothing above the count this changes nothing a take could use.
 */
function limitVerdicts(d: FfuSlotDeps, st: FfuSlotState, verdict: Map<FfuSlot, SlotVerdict>): void {
  for (const [s, v] of verdict) {
    if (s.holder === d.session || !v.free) continue;
    const why = countBars(s, st.slots, d.max);
    if (why) verdict.set(s, { free: false, why: `${v.why}; ${why}` });
  }
}

const allHeldText = (d: FfuSlotDeps, st: FfuSlotState, verdict: Map<FfuSlot, SlotVerdict>) => `all ${d.max} ffu slots are held (${st.slots.map((s) => `${s.id}: ${verdict.get(s)?.why}`).join('; ')}). ${NO_SLOT_ADVICE}`;

function takeUnderLock(
  d: FfuSlotDeps,
  o: TakeOptions,
  l: { standing: (st: FfuSlotState, inLine: boolean) => string | undefined; judged?: { why: string; key: string }; current: () => boolean; stay: () => void },
): string {
  return withLock(d, () => {
    // w11648: the wait for the lock can last minutes, and the setting is off while the computer is short of memory
    if (d.facts?.steadyFfu) d.facts = d.readFacts?.() ?? d.facts;
    // w10397: again under the lock: another look may have judged the slots meanwhile. This one then only joins the line.
    const st = readSlotLine(d.root);
    const still = l.standing(st, false);
    if (still !== undefined) {
      waitInLine(d, st, o.branch);
      const me = st.waiters?.find((w) => w.session === d.session);
      if (me) delete me.disk;
      writeSlotState(d.root, st);
      throw new NoFreeSlot(still);
    }
    try {
      // w10397: judged a moment ago outside this lock, and no slot changed since: only written down here.
      if (l.judged && refusalKey(st, d.max, d.facts) === l.judged.key) throw new AllHeld(l.judged.why);
      dropWorktreeRecords(d);
      const id = takeLocked(d, o, st, () => {
        if (!l.current()) throw new FetchFirst();
      });
      return id;
    } catch (e) {
      // w10397: a slot is there, but GitHub must be read first: nothing is taken, and the worker keeps its place in line while
      // it fetches outside this lock (or when that fetch fails).
      if (e instanceof FetchFirst) {
        const kept = { ...readSlotLine(d.root), ...(st.rescues ? { rescues: st.rescues } : {}) };
        if (!heldSlots(kept, d.session).length) waitInLine(d, kept, o.branch);
        writeSlotState(d.root, kept);
      }
      // w7548: a worker refused a slot is put in line (or keeps its place), and the line is written with the told marks. One
      // refused at its own cap (FFU_SLOTS_PER_WORKER) waits for its own slots, not in line.
      if (e instanceof NoFreeSlot) {
        if (heldSlots(st, d.session).length < FFU_SLOTS_PER_WORKER) {
          waitInLine(d, st, o.branch);
          const me = st.waiters?.find((w) => w.session === d.session);
          if (me && e instanceof DiskShort) me.disk = true;
          else if (me) delete me.disk;
        }
        // Never one judged on a partial process list: a look that sees every process may free an idle holder's slot.
        if (e instanceof AllHeld && d.refusalFreshMs !== undefined && !heldSlots(st, d.session).length && !d.partialView?.()) {
          st.refused = { at: new Date(d.now()).toISOString(), key: refusalKey(st, d.max, d.facts), rank: sessionPriority(d.facts, d.session), why: e.message };
        }
        writeSlotState(d.root, st);
      }
      throw e;
    }
  }, l.stay);
}

/** The records of worktrees gone or converted (w5616), under the slots' lock as a conversion is; no git where there are none. */
function dropWorktreeRecords(d: FfuSlotDeps): void {
  const repo = repoDir(d.root);
  if (!fs.existsSync(path.join(repo, 'worktrees'))) return;
  d.git(['worktree', 'prune'], repo);
  dropConvertedRecords(repo);
}

/**
 * w7548: the waiters still in line (seen within WAITER_KEEP_MS), the oldest first. w8597 (lothsahn: "Strict priority: an urgent
 * waiter gets the next free slot ahead of lower priorities"): by priority first (sessionPriority, the portal's word in the
 * cleanup facts), then by when each first asked; the bench queue and the Unity slots order theirs the same way (w4620).
 */
function lineOf(d: FfuSlotDeps, st: FfuSlotState): FfuWaiter[] {
  const t = (s: string) => Date.parse(s) || 0;
  const rank = new Map<string, number>();
  const r = (w: FfuWaiter): number => {
    let v = rank.get(w.session);
    if (v === undefined) rank.set(w.session, (v = sessionPriority(d.facts, w.session)));
    return v;
  };
  return (st.waiters ?? [])
    .filter((w) => !leftSlotLine(d.facts, w.session, d.now()) && (d.now() - t(w.seen) < WAITER_KEEP_MS || sleptLately(d.facts, w.session, d.now()) || sleepsInLine(d.facts, w.session, d.now())))
    .sort((a, b) => r(b) - r(a) || t(a.since) - t(b.since) || (a.session < b.session ? -1 : 1));
}

/** heavyBars, read at most once a second per look: a line asks it for each waiter. */
const barsRead = new WeakMap<FfuSlotDeps, { at: number; bars: ReturnType<typeof heavyBars> }>();
function barredNow(d: FfuSlotDeps): ReturnType<typeof heavyBars> {
  const now = d.now();
  const had = barsRead.get(d);
  if (had && now >= had.at && now - had.at < 1000) return had.bars;
  const bars = heavyBars(d.root, now);
  barsRead.set(d, { at: now, bars });
  return bars;
}

/** Whether a waiter in line asks for a slot now: seen lately, or asleep there until the portal resumes it (w10898); one refused for disk only while it asks. */
// w11596: never one that gets no new slot here for now (heavyBars): it keeps its place, and holds no slot back from who may have one.
const asksNow = (d: FfuSlotDeps, w: FfuWaiter): boolean => !barredNow(d).has(w.session) && asksAt(d, w);
const asksAt = (d: FfuSlotDeps, w: FfuWaiter): boolean => d.now() - (Date.parse(w.seen) || 0) < WAITER_ACTIVE_MS || (!w.disk && sleepsInLine(d.facts, w.session, d.now()));

/**
 * w8597: whether another worker asks for a slot now (`asking`: this take; else a waiter still asking in line), and one read of
 * the process list shared by every slot judged in this call.
 */
function contention(d: FfuSlotDeps, st: FfuSlotState, asking: boolean, never = false): SlotJudging {
  let read: { v: string[] | undefined } | undefined;
  let part: { v: string | undefined } | undefined;
  const active = lineOf(d, st).filter((w) => w.session !== d.session && asksNow(d, w));
  const quiet: SlotJudging = {
    procs: () => (read ??= { v: d.procs?.() }).v,
    partial: () => (part ??= { v: d.partialView?.() }).v,
    // second review: a holder waiting in line for another slot keeps the one it has
    waiting: new Set(active.map((w) => w.session)),
  };
  // Third review: the shorter limits take a slot only for a worker that has none, never someone's first for another's second
  const takers = active.filter((w) => heldSlots(st, w.session).length === 0).length;
  // w10073: portal-queued FFU requests (held Queued by PR #2387 instead of entering the local wait line) also count as contention.
  const queued = d.facts?.at && d.now() - Date.parse(d.facts.at) <= FACTS_FRESH_MS ? (d.facts.ffuQueued ?? []) : [];
  if (never || (!asking && !takers && !queued.length)) return quiet;
  // Review: only when the older rules leave no slot free for another and no new slot can be made (the cap, or the disk): a take
  // with room makes a slot instead of resetting a holder's checkout
  const gb = d.freeGB(d.root);
  if (slotsToMake(st.slots, d.max) > 0 && !(gb !== undefined && gb < FFU_NEW_SLOT_MIN_FREE_GB)) return quiet;
  // second review: a partial view frees nothing on the shorter limits, so it judges nothing twice for them
  if (quiet.partial!()) return quiet;
  const verdicts = new Map(st.slots.map((s) => [s, slotFree(d, s, quiet)] as const));
  // w10899: with more held than a lowered count allows, a slot freed on the shorter limits would go to nobody: none is
  if (st.slots.filter((s) => s.holder).length > d.max) return { ...quiet, verdicts };
  if (st.slots.some((s) => s.holder !== d.session && verdicts.get(s)!.free && !countBars(s, st.slots, d.max) && !pinBarred(d, s.id))) return { ...quiet, verdicts };
  const askers = [...(asking ? [d.session] : []), ...active.filter((w) => heldSlots(st, w.session).length === 0).map((w) => w.session)];
  const ranks = [...askers.map((x) => sessionPriority(d.facts, x)), ...queued];
  return { ...quiet, contended: true, need: (asking ? 1 : 0) + takers + queued.length, top: Math.max(...ranks), askers: ranks };
}

type SlotVerdict = ReturnType<typeof slotFree>;

/** w8597: how slotFree judges a slot: under contention (another asks, nothing is free), and the process list read once per call. */
interface SlotJudging {
  contended?: boolean;
  procs?: () => string[] | undefined;
  partial?: () => string | undefined;
  /** Sessions waiting in line now: their own slots are not taken on the shorter limits. */
  waiting?: Set<string>;
  /** The verdicts contention judged on the older rules (none free under contention), for a take to reuse. */
  verdicts?: Map<FfuSlot, SlotVerdict>;
  /** Under contention: how many slots the workers asking can take, so a sweep frees no more than that. */
  need?: number;
  /** Under contention: the highest priority of the workers asking; a holder above it keeps its slot (fourth review). */
  top?: number;
  /** Under contention: the priority of each worker asking (fifth review: each slot freed is matched to one at least its holder's). */
  askers?: number[];
}

/**
 * w8597 (second review: one waiter made the daemon's sweep free three idle slots): of the slots free only on the contended
 * limits, `need` stay free, the lowest priority holder's first, then a stopped or waiting holder's before a running one's and the
 * longest unused first; the rest are kept.
 */
/** w8597: the order the slots free on the contended limits go in: the lowest priority holder's first, a stopped or waiting holder's before a running one's, then the one unused longest. */
function contendedOrder(d: FfuSlotDeps): (a: FfuSlot, b: FfuSlot) => number {
  const runs = (s: FfuSlot) => (d.facts?.live.includes(s.holder ?? '') && holderState(d.facts, s.holder ?? '') === 'working' ? 1 : 0);
  const prio = (s: FfuSlot) => sessionPriority(d.facts, s.holder ?? '');
  return (a, b) => prio(a) - prio(b) || runs(a) - runs(b) || slotLastUsed(d, a) - slotLastUsed(d, b);
}

function limitContended(d: FfuSlotDeps, st: FfuSlotState, c: SlotJudging, verdict: Map<FfuSlot, SlotVerdict>): void {
  if (!c.contended) return;
  const need = c.need ?? 1;
  const prio = (s: FfuSlot) => sessionPriority(d.facts, s.holder ?? '');
  const order = st.slots.filter((s) => verdict.get(s)?.contended).sort(contendedOrder(d));
  // fifth review (a low waiter took a high holder's slot freed beside an urgent one's): every slot freed is matched to a worker
  // asking of at least its holder's priority; for each priority p, no more holders at or above p than askers at or above p
  const askers = c.askers ?? [];
  const kept: FfuSlot[] = [];
  const fits = (l: FfuSlot[]) => l.every((x) => l.filter((y) => prio(y) >= prio(x)).length <= askers.filter((r) => r >= prio(x)).length);
  for (const s of order) if (kept.length < need && fits([...kept, s])) kept.push(s);
  for (const s of order) if (!kept.includes(s)) verdict.set(s, { free: false, why: `held by ${s.holder}, unused past the shorter limit, but ${need} worker(s) ask, and the lowest priority holders' slots, then the ones unused longest, go first, each to a worker of at least its holder's priority (w8597)` });
}

/**
 * w11473: the workers a slot is set aside for now (resumed for one, not taken yet), in the line's order. One the line on file has
 * lost counts too: the portal's word is the reservation. One refused for disk since holds none back: it waits for room, not a slot.
 * w11648 (the pool's steadyFfu): one refused for disk before the portal resumed it is resumed for that room, so the slot is its
 * until it asks again or the grant ends.
 */
function reservedFor(d: FfuSlotDeps, st: FfuSlotState): FfuWaiter[] {
  const now = d.now();
  const known = new Set((st.waiters ?? []).map((w) => w.session));
  const word = new Map(Object.entries(d.facts?.owners ?? {}).flatMap(([session, o]) => (o.slotGranted && o.slotWait ? [[session, o.slotWait] as const] : [])));
  for (const [session, x] of Object.entries(d.facts?.setAside ?? {})) if (!word.has(session)) word.set(session, x.since); // w11593: the other portal's
  const lost = [...word].flatMap(([session, since]) => (known.has(session) ? [] : [{ session, since, seen: since }]));
  const all = lost.length ? { ...st, waiters: [...(st.waiters ?? []), ...lost] } : st;
  const refusedSince = (w: FfuWaiter) => !!w.disk && (!d.facts?.steadyFfu || (Date.parse(w.seen) || 0) >= grantedAt(d.facts, w.session));
  return lineOf(d, all).filter((w) => !refusedSince(w) && !barredNow(d).has(w.session) && grantedSlot(d.facts, st, w.session, now));
}

const setAsideText = (d: FfuSlotDeps, w: FfuWaiter): string => `set aside for ${w.session} until ${new Date(grantEnds(d.facts, w.session)).toISOString().slice(11, 16)} UTC (resumed to take it)`;

/**
 * w11473: whether `pick` is needed for a worker the portal resumed after this take judged the slots (`known`: those it counted). A
 * take runs git and sets up a checkout for up to minutes, so the portal's word is read again before the slot changes hands.
 */
function grantedMeanwhile(d: FfuSlotDeps, st: FfuSlotState, pick: FfuSlot, known: ReadonlySet<string>): FfuWaiter | undefined {
  d.facts = d.readFacts?.() ?? d.facts;
  if (grantedSlot(d.facts, st, d.session, d.now())) return undefined;
  const reserved = reservedFor(d, st);
  const late = reserved.find((w) => !known.has(w.session));
  if (!late) return undefined;
  const others = st.slots.filter((s) => s !== pick && !s.holder && !countBars(s, st.slots, d.max));
  return setAside(reserved, others, slotsToMake(st.slots, d.max)).served < reserved.length ? late : undefined;
}

/** Whether a waiter with no slot set aside for it sleeps in line: it said so after its last look, or that look is old. */
const asleepInLine = (d: FfuSlotDeps, st: FfuSlotState, w: FfuWaiter): boolean => {
  const now = d.now();
  const seen = Date.parse(w.seen) || 0;
  return !grantedSlot(d.facts, st, w.session, now) && sleepsInLine(d.facts, w.session, now) && (now - seen >= WAITER_ACTIVE_MS || Date.parse(d.facts?.owners?.[w.session]?.slotWait ?? '') >= (seen || Infinity));
};

/**
 * w11648: whether every released slot stood untaken for SLEEPER_HOLD_MS in which the portal could have resumed a sleeper, so the workers
 * asleep in line hold none from one that asks now. Every one: a slot nobody can use must not cost a sleeper the one released just now.
 */
const sleepersPassed = (d: FfuSlotDeps, st: FfuSlotState): boolean => {
  const could = Date.parse(d.facts?.sleepersSince ?? '');
  if (!d.facts?.steadyFfu || !could) return false;
  const released = st.slots.filter((s) => !s.holder && !overSlotCount(s.id, d.max));
  const since = (s: FfuSlot) => Math.max(could, Date.parse(s.usedAt ?? '') || 0, Date.parse(s.freedAt ?? '') || 0);
  return released.length > 0 && released.every((s) => d.now() - since(s) >= SLEEPER_HOLD_MS);
};

/**
 * w7548: the waiters still asking (seen within WAITER_ACTIVE_MS) who asked before this session (all of them, if it is not in
 * line). w8726: those refused a slot, or with `disk` those refused for disk (they wait for room, not a slot: admit holds them).
 * w10337: a worker asleep in line cannot take a slot. On m3 (2026-12-25) a resumed worker and the sleepers each held the slots from
 * the other, and two stayed free for an hour.
 * w11473: a slot the portal resumed a worker for is that worker's, whatever the priority of who else asks: on biscuit (2026-12-25)
 * f023fb5c (high) took the one w10606's worker (normal) was being woken for. So the resumed are ahead of everyone who is not, and
 * nobody but another resumed worker is ahead of them. Priority orders the rest (w8597).
 */
export function waitersAhead(d: FfuSlotDeps, st: FfuSlotState, disk = false): FfuWaiter[] {
  const line = lineOf(d, st);
  const now = d.now();
  const me = line.findIndex((w) => w.session === d.session);
  const rank = (session: string) => sessionPriority(d.facts, session);
  const mine = rank(d.session);
  const granted = (session: string) => grantedSlot(d.facts, st, session, now);
  const asleep = (w: FfuWaiter) => asleepInLine(d, st, w);
  const resumed = granted(d.session);
  if (!disk) {
    const passed = sleepersPassed(d, st);
    const reserved = reservedFor(d, st);
    const at = reserved.findIndex((w) => w.session === d.session);
    if (at >= 0) return reserved.slice(0, at);
    const rest = (me < 0 ? line.filter((w) => rank(w.session) >= mine) : line.slice(0, me)).filter((w) => !(passed && asleep(w)));
    return [...reserved, ...rest.filter((w) => w.session !== d.session && !w.disk && !granted(w.session) && asksNow(d, w) && heldSlots(st, w.session).length < FFU_SLOTS_PER_WORKER)];
  }
  // w11648: on a computer with steadyFfu a sleeper holds the room from nobody, not for 3 minutes either: the portal resumes it when there is room
  // (server/ffuSlotWait.ts slotTurn), and its place in line stays. On m3 (2026-12-27 05:14Z) one held 15 GB from a 10 GB build.
  const passSleepers = resumed || !!d.facts?.steadyFfu;
  const firstAsleep = line.findIndex(asleep);
  const behindSleeper = (w: FfuWaiter) => resumed && firstAsleep >= 0 && line.indexOf(w) > firstAsleep && !granted(w.session) && rank(w.session) <= mine;
  // One at its own cap (FFU_SLOTS_PER_WORKER) could take none of them, so it holds none back.
  // w8597 (review): one not in line yet goes in by its priority, so only the waiters of a priority at least its own are ahead
  return (me < 0 ? line.filter((w) => rank(w.session) >= mine) : line.slice(0, me)).filter(
    (w) => w.session !== d.session && !!w.disk && asksNow(d, w) && !(passSleepers && asleep(w)) && !behindSleeper(w) && heldSlots(st, w.session).length < FFU_SLOTS_PER_WORKER,
  );
}

/**
 * Review w7552 P2-1: the slots the waiters ahead (oldest first) are each set one of, so a later take leaves them alone. A waiter
 * never gets a slot it holds itself (it asks for another): a slot another waiter ahead holds goes first, as that holder cannot
 * use it, then any other free one, then a new one the cap allows. A waiter that could use none sets nothing aside.
 */
export function setAside(ahead: readonly FfuWaiter[], open: readonly FfuSlot[], makeable: number): { left: FfuSlot[]; makeable: number; served: number } {
  const left = [...open];
  const waiting = new Set(ahead.map((w) => w.session));
  let served = 0;
  for (const w of ahead) {
    let i = left.findIndex((s) => s.holder !== w.session && !!s.holder && waiting.has(s.holder));
    if (i < 0) i = left.findIndex((s) => s.holder !== w.session);
    if (i >= 0) left.splice(i, 1);
    else if (makeable > 0) makeable--;
    else continue;
    served++;
  }
  return { left, makeable, served };
}

/** w7548: put this session in line, or keep its place and mark it seen now. */
function waitInLine(d: FfuSlotDeps, st: FfuSlotState, branch: string | undefined): void {
  const at = new Date(d.now()).toISOString();
  const line = lineOf(d, st);
  const me = line.find((w) => w.session === d.session);
  if (me) {
    me.seen = at;
    if (branch) me.branch = branch;
  } else {
    // w10337: the oldest of its place file, its entry kept over a lost link and the portal's word of when it went to sleep.
    const kept = unsureWaiters(d.facts, st.waiters ?? [], line, d.now()).find((w) => w.session === d.session)?.since;
    const slept = sleepsInLine(d.facts, d.session, d.now()) ? d.facts?.owners?.[d.session]?.slotWait : undefined;
    const since = Math.min(d.now(), readPlace(slotsBase(d.root), d.session)?.since ?? Infinity, Date.parse(kept ?? '') || Infinity, Date.parse(slept ?? '') || Infinity, Date.parse(d.facts?.asleep?.[d.session]?.since ?? '') || Infinity);
    line.push({ session: d.session, since: new Date(since).toISOString(), seen: at, ...(branch ? { branch } : {}) });
  }
  st.waiters = [...line, ...unsureWaiters(d.facts, st.waiters ?? [], line, d.now())];
}

function takeLocked(d: FfuSlotDeps, o: TakeOptions, st: FfuSlotState, needCurrent: () => void): string {
  if (d.admission) d.admission.judged = undefined; // w8726: only this look's judgement is written on the slot
  let rescued = '';
  // w11639: a slot whose work cannot be read or saved is refused, and the refusal is in the log too
  const guarded = (s: FfuSlot, f: () => string): string => {
    try {
      return f();
    } catch (e) {
      sayCheckout(d, `${s.id}: not taken, its files left as they were: ${(e as Error).message}`);
      throw e;
    }
  };
  const base = o.base ?? 'main';
  {
    tellRescues(d, st);
    // w5885: a worker holds one slot per branch (up to FFU_SLOTS_PER_WORKER): take --branch on a branch none of its slots is on
    // leases another free slot, so two checkouts never share one target; with none free, a slot of its own with no work
    // switches, as before.
    const held = heldSlots(st, d.session);
    // w5616 (lease stage 3): a slot the daemon took for this worker as it started has no branch; the worker's first take --branch
    // switches that one (when it holds no work) rather than leasing a second slot beside it.
    const mine = o.branch ? (held.find((s) => s.branch === o.branch) ?? held.find((s) => !s.branch && !checkoutWork(d, s.id))) : held[0];
    // w7295: a slot a sweep freed from this session and nobody took since is given back as it was left, with the changes written
    // there since (w7254 wrote its docs into slot3 after a sweep freed it, and its own take reset them onto a rescue branch).
    // w10899: never one above a lowered count, nor while as many are held as the count allows
    const freed = mine || held.length >= FFU_SLOTS_PER_WORKER ? undefined : st.slots.find((s) => !s.holder && !countBars(s, st.slots, d.max) && s.freedFrom === d.session && (!o.branch || s.branch === o.branch));
    // w8597 (second review): one freed on the contended limits went to the workers in line: it comes back only when none of at
    // least this one's priority still asks, or it wrote there since (then no other take gets it: slotFree)
    // fifth review: an edit in the checkout counts as a write, as slotFree counts it
    // w11473: nor when it is the one set aside for a resumed worker
    const reserved = reservedFor(d, st);
    const known = new Set(reserved.map((w) => w.session));
    const wanted = !!freed && (freed.freedContended ? waitersAhead(d, st).length > 0 : !known.has(d.session) && setAside(reserved, st.slots.filter((s) => s !== freed && !s.holder && !countBars(s, st.slots, d.max)), slotsToMake(st.slots, d.max)).served < reserved.length);
    const back = freed && wanted && Math.max(slotLastUsed(d, freed), editedAt(d, freed.id)) <= (Date.parse(freed.freedAt ?? '') || 0) ? undefined : freed;
    // w8726: a slot given back changes nobody's work, but its target may be gone since: judged like any hand-over.
    if (!(mine ?? back)) refuseNewSlot(d);
    if (mine ?? back) needCurrent(); // w10397: before anything is said or judged of it
    // Given back with no --branch, it keeps its checkout as left: its own branch.
    if (back && !mine) admit(d, st, { ...o, branch: o.branch ?? back.branch }, [back], needCurrent);
    if (back) {
      const why = back.freedOnCi ? 'waiting on CI' : back.freedContended ? 'unused while other workers waited' : 'stopped';
      const state = back.freedRescue ? `it saved what you left uncommitted on branch ${back.freedRescue} and detached the checkout from your branch first: check git status and git log, and merge that branch back if you need it` : 'its checkout is as you left it';
      d.say(`ffu-slot: gave you back ${back.id}${back.branch ? ` on ${back.branch}` : ''}, which a sweep freed while you were ${why}; ${state}\n`);
    }
    let pick = mine ?? back;
    if (!pick) {
      // w8597: this take asks for a slot: if nothing is free and none can be made, the shorter limits apply (contention); one
      // process read for every slot judged
      // Third review: one that holds a slot already asks for a second branch: its own clean slot switches below, and the
      // shorter limits never take another worker's slot for a second one (nor read the process list for it)
      const c = held.length ? contention(d, st, false, true) : contention(d, st, true);
      const verdict = c.verdicts && !c.contended ? new Map(c.verdicts) : new Map(st.slots.map((s) => [s, slotFree(d, s, c)] as const));
      // w7100 (w7321's M2): under enforce a free slot whose checkout the pin refuses is skipped, not picked: picked, its rescue or
      // reset would be refused and every take on this machine would fail on that one slot. It stays as it is, work and all.
      const barred = (s: FfuSlot): boolean => {
        const why = pinBarred(d, s.id);
        if (why) {
          verdict.set(s, { free: false, why });
          d.say(`ffu-slot: skipped ${s.id}: ${why}
`);
        }
        return !!why;
      };
      // fifth review: while a worker with no slot asks, a slot freed on the contended limits is its, not another's second
      const noSlotWaits = lineOf(d, st).some((w) => w.session !== d.session && asksNow(d, w) && heldSlots(st, w.session).length === 0);
      const forOthers = (s: FfuSlot) => held.length > 0 && noSlotWaits && !s.holder && !!s.freedContended;
      // seventh review (a whole-view take, under the lease or on macOS, skipped the sweep's pairing): the same pairing here, and
      // never a slot of a holder above this taker's priority on the shorter limits
      if (c.contended) limitContended(d, st, c, verdict);
      limitVerdicts(d, st, verdict);
      const mineRank = sessionPriority(d.facts, d.session);
      const above = (s: FfuSlot) => !!verdict.get(s)?.contended && sessionPriority(d.facts, s.holder ?? '') > mineRank;
      const open = held.length < FFU_SLOTS_PER_WORKER ? st.slots.filter((s) => s.holder !== d.session && verdict.get(s)?.free && !forOthers(s) && !above(s) && !barred(s)) : [];
      // w7548: the free slots (and the new ones the cap allows) go to the workers in line before this one first.
      // Review w7552 P2-1: each waiter ahead is set one slot it could take (never one it holds itself: a slot another waiter
      // ahead holds first, then any other, then a new one), and this take picks only from what is left.
      // fifth review: and a waiter that holds a slot is set none of those aside
      const ahead = waitersAhead(d, st).filter((w) => !(open.some((s) => !s.holder && s.freedContended) && heldSlots(st, w.session).length > 0));
      // w10899: a slot held above a lowered count uses up one of the count, so fewer are handed out or made than it has ids for
      const released = open.filter((s) => !s.holder).length;
      const toMake = Math.max(0, Math.min(slotsToMake(st.slots, d.max), slotsToHandOut(st.slots, d.max) - released));
      const room = Math.min(released, slotsToHandOut(st.slots, d.max)) + (open.length - released) + toMake;
      const aside = setAside(ahead, open, toMake);
      const { served } = aside;
      const { left, makeable } = served >= room ? { left: [], makeable: 0 } : aside;
      const inLine = served > 0 && left.length === 0 && makeable === 0 && held.length < FFU_SLOTS_PER_WORKER;
      const free = left;
      const used = (s: FfuSlot) => Date.parse(s.usedAt ?? '') || 0;
      const onBranch = o.branch ? free.filter((s) => s.branch === o.branch) : [];
      // A slot with no work to save goes before one whose holder's work must be rescued first. Review w7455: a released slot
      // written to after its release has no `rescue` verdict (slotFree sets it only on a slot a sweep freed), yet the take
      // below rescues what is uncommitted in any slot it resets, so that counts too. Review w7456: one git status per slot
      // and take, and only for the slots a tier looks at (the branch's first, the rest only when the branch has none).
      const dirty = new Map<string, boolean>();
      const isDirty = (s: FfuSlot) => {
        if (!dirty.has(s.id)) dirty.set(s.id, !!(uncommitted(d, s.id) ?? unsaved(d, s.id)));
        return dirty.get(s.id)!;
      };
      const clean = (l: FfuSlot[]) => l.filter((s) => !verdict.get(s)?.rescue && !isDirty(s));
      const tier = (l: FfuSlot[]) => {
        const c = clean(l);
        return c.length ? c : l;
      };
      const before = onBranch.length ? tier(onBranch) : tier(free);
      // w5616 (reviews w7445, w7454): the CARGO_HOME a slot was built with (cargo rebuilds every dependency whose source path
      // changed). Within the slots the order above picks from, those built with the taker's own home go first. Only when none
      // of them was is a clean slot built with it taken instead (off the branch, or less warm): never one whose holder's work
      // must be rescued, so the preference makes no rescue the order above would not. A home that is not known (INHERITED_CARGO_HOME)
      // is not known to be one folder, so nobody prefers it.
      const home = takerCargoHome(d);
      // w5616: under the lease each slot has its own home, so no slot is preferred for it.
      const sameHome = (l: FfuSlot[]) => (d.lease || d.share || d.shareCargo || home === INHERITED_CARGO_HOME ? [] : l.filter((s) => s.cargoHome === home));
      const instead = () => {
        const b = clean(sameHome(onBranch));
        if (b.length) return b;
        const f = clean(sameHome(free));
        return f.length ? f : undefined;
      };
      const pool = sameHome(before).length ? sameHome(before) : (instead() ?? before);
      // w8597 (second review, fifth): among slots free only on the contended limits, the order limitContended frees them in
      const cont = (s: FfuSlot) => !!verdict.get(s)?.contended;
      const corder = contendedOrder(d);
      // w11639: then one whose build output no other open request comes back to, before the warmest
      const sorted = pool.sort((a, b) => (cont(a) && cont(b) ? corder(a, b) : cont(a) !== cont(b) ? Number(cont(a)) - Number(cont(b)) : Number(!!neededBy(d, a)) - Number(!!neededBy(d, b)) || used(b) - used(a)));
      // w8726: before any rescue or reset: under "on" the first of them whose build the disk can hold, else a free slot outside
      // that order: the branch's own free slots (a warm one is found even when the order above went elsewhere), then those with
      // no work to rescue (a smaller need, w10356); else the take waits.
      pick = sorted.length ? admit(d, st, o, sorted, needCurrent, () => [...onBranch, ...clean(free)].sort((a, b) => Number(b.branch === o.branch) - Number(a.branch === o.branch) || used(b) - used(a))) : undefined;
      // No other slot to lease (or at the cap): a slot of your own with no work switches to the branch, the least used first.
      const own = () => [...held].reverse().find((s) => !checkoutWork(d, s.id));
      if (!pick && held.length && (held.length >= FFU_SLOTS_PER_WORKER || slotsToMake(st.slots, d.max) === 0)) {
        const sw = own();
        if (sw) pick = sw;
        else {
          tellAndKeep(d, st);
          const yours = held.map((s) => `${s.id}${s.branch ? ` on ${s.branch}` : ''}: ${checkoutWork(d, s.id)}`).join('; ');
          throw new NoFreeSlot(
            held.length >= FFU_SLOTS_PER_WORKER
              ? `you hold ${held.length} ffu slots, the most one worker may (${yours}): push the work of one and release it (ffu-slot release --slot <id>), or wait for your own build to finish there`
              : `no other ffu slot is free for ${o.branch} (${st.slots.filter((s) => s.holder !== d.session).map((s) => `${s.id}: ${verdict.get(s)?.why}`).join('; ')}), and yours have work (${yours}). ${NO_SLOT_ADVICE}`,
          );
        }
      }
      if (!pick && inLine) {
        const kept = ahead.filter((w) => known.has(w.session));
        if (kept.length)
          throw new NoFreeSlot(
            `no ffu slot is free for you: ${kept.map((w) => setAsideText(d, w)).join('; ')}${ahead.length > kept.length ? `; ${ahead.length - kept.length} more worker(s) are in line before you (${ahead.filter((w) => !known.has(w.session)).map((w) => w.session).join(', ')})` : ''}. You are in line after them (w11473). ${NO_SLOT_ADVICE}`,
          );
        throw new NoFreeSlot(
          `${ahead.length} worker(s) asked for an ffu slot before you and still wait (${ahead.map((w) => w.session).join(', ')}), and ${room} slot(s) are free or can be made: they go to them first, by priority and then in the order they asked; you are in line after them (w7548, w8597). ${NO_SLOT_ADVICE}`,
        );
      }
      if (!pick && slotsToMake(st.slots, d.max) === 0) {
        tellAndKeep(d, st);
        throw new AllHeld(allHeldText(d, st, verdict));
      }
      // w10397: before anything is rescued, made or reset
      if (pick) needCurrent();
      if (pick && pick.holder !== d.session) {
        const late = grantedMeanwhile(d, st, pick, known);
        if (late) {
          tellAndKeep(d, st);
          throw new NoFreeSlot(`${pick.id} is ${setAsideText(d, late)}. You are in line after it (w11473). ${NO_SLOT_ADVICE}`);
        }
        const v = verdict.get(pick);
        // fourth review: one more look at the processes just before a contended pick is rescued and reset
        if (v?.contended) {
          const again = slotFree(d, pick, { ...c, procs: () => d.procs?.() });
          if (!again.free) {
            tellAndKeep(d, st);
            throw new NoFreeSlot(`${pick.id} was free on the shorter limits, but on a second look ${again.why}. ${NO_SLOT_ADVICE}`);
          }
        }
        if (v?.rescue) {
          const was = pick;
          rescued = guarded(was, () => {
            showMarkedFiles(d, was.id);
            const r = rescueInto(d, st, was);
            writeSlotState(d.root, st); // listed even when this take fails later
            return `${v.rescue}; saved on ${r.branch}`;
          });
        }
        const other = pick.cargoHome && pick.cargoHome !== recordedCargoHome(d, pick.id) ? '; its target was built with another CARGO_HOME, so its dependencies rebuild once' : '';
        d.say(`ffu-slot: took ${pick.id}${pick.branch ? ` (last on ${pick.branch})` : ''}${held.length ? `, beside your ${held.map((s) => s.id).join(', ')}` : ''}: ${v?.why}${other}\n`);
        const need = neededBy(d, pick);
        if (need) d.say(`ffu-slot: ${pick.id}'s build output is from ${need}, still open: no other slot fitted, so that work's next build may start colder (w11639)\n`);
      }
    }
    if (!pick) {
      const gb = d.freeGB(d.root);
      if (gb !== undefined && gb < FFU_NEW_SLOT_MIN_FREE_GB) {
        tellAndKeep(d, st);
        throw new NoFreeSlot(`no free ffu slot, and a new one is not made with ${gb.toFixed(0)} GB free (under ${FFU_NEW_SLOT_MIN_FREE_GB} GB). ${NO_SLOT_ADVICE}`);
      }
      admit(d, st, o, 'new', needCurrent); // w8726: a new slot's first build is a whole cold build
      needCurrent();
      pick = { id: nextId(st) };
      st.slots.push(pick);
      d.say(`ffu-slot: made ${pick.id}: its first build is cold\n`);
    }
    needCurrent();
    // Your own slot keeps its checkout as you left it, unless you ask for another branch.
    const yours = pick.holder === d.session || pick === back;
    // w8948: a slot of this session's set up again (switched to another branch, or its checkout made again) starts a new build
    let restarted = false;
    if (!yours || (o.branch && o.branch !== pick.branch) || !fs.existsSync(path.join(slotCheckout(d.root, pick.id), '.git'))) {
      if (yours) {
        showMarkedFiles(d, pick.id);
        const work = checkoutWork(d, pick.id);
        if (work) throw new Error(`${pick.id}: ${work}: commit and push it before switching the slot to ${o.branch}`);
      }
      // w7295: changes still in another's (or a released) checkout are kept as a WIP commit on a rescue branch before the reset;
      // when that cannot be done, rescueWork throws and the take is refused with the checkout untouched.
      // w11639: so are commits on no branch of origin, stashes, edits in files marked assume-unchanged, and files with no .git.
      const slot = pick;
      const last = slot.holder ?? slot.freedFrom ?? slot.lastHolder;
      const was = guarded(slot, () => {
        if (!yours) showMarkedFiles(d, slot.id);
        const n = st.rescues?.length ?? 0;
        const found = saveBeforeReset(d, st, slot, o.branch);
        if ((st.rescues?.length ?? 0) > n) writeSlotState(d.root, st); // listed even when this take fails later
        return found;
      });
      sayCheckout(d, `${slot.id}${last ? `, last ${last}'s` : ''}${slot.branch ? ` on ${slot.branch}` : ''}: ${[rescued, was].filter(Boolean).join('; ') || 'clean, nothing to save'}`);
      // F7: a new holder is one the slot changed hands to, as w8544 reads it below (its last holder, freed or released, is another).
      prepare(d, pick.id, o.branch, base, (pick.holder ?? pick.freedFrom ?? pick.lastHolder) !== d.session);
      pick.branch = o.branch;
      restarted = yours;
      const late = yours ? undefined : grantedMeanwhile(d, st, pick, known);
      if (late) {
        // Its last holder's work is rescued and its checkout is clean by now: it is left released for the worker it is set aside for.
        for (const k of ['holder', 'freedFrom', 'freedAt', 'freedContended', 'freedOnCi', 'freedRescue', 'freedChecked', 'admitted'] as const) delete pick[k];
        pick.usedAt = new Date(d.now()).toISOString();
        throw new NoFreeSlot(`${pick.id} is ${setAsideText(d, late)}, which came while this take set the slot up. You are in line after it (w11473). ${NO_SLOT_ADVICE}`);
      }
    } else sayCheckout(d, `${pick.id} is yours already: left as it is, not reset`);
    const at = new Date(d.now()).toISOString();
    // w8948: a switch of a slot this session holds is dated as a take too: admission's sums count a build still writing for an
    // hour from its take (pendingGB), and a switched slot's build starts now, not at the hold's first take. Hold age in the
    // slots view restarts with it (the hold's new build is what the view's "taken" line is read for).
    if (pick.holder !== d.session || restarted) pick.takenAt = at;
    // w8544: decided here, under the lock: a slot this session held, was given back (freedFrom) or released and takes again
    // has not changed hands; one last someone else's, or never anyone's, has.
    if (o.claimed) {
      const before = pick.holder ?? pick.freedFrom ?? pick.lastHolder;
      o.claimed.changedHands = before !== d.session;
      // Read before pick.cargoHome is set below: whether the last build's home differs from this holder's.
      o.claimed.from = { holder: before, homeChanged: (pick.cargoHome ?? '') !== (recordedCargoHome(d, pick.id) ?? '') };
    }
    pick.lastHolder = d.session;
    pick.holder = d.session;
    if (d.scope) pick.label = { session: d.session, scope: d.scope };
    else delete pick.label;
    delete pick.freedFrom;
    delete pick.freedAt;
    delete pick.freedContended;
    delete pick.freedOnCi;
    delete pick.freedRescue;
    delete pick.freedChecked;
    pick.usedAt = at;
    pick.cargoHome = recordedCargoHome(d, pick.id);
    // w8726 (fourth review): the need admit judged, on the slot only now that this take has it. Fifth review: a take again of a
    // slot this session holds on the branch (each command's `eval "$(ffu-slot take ...)"`) is not judged and keeps its record.
    const judged = d.admission?.judged;
    // w8948: a slot of its own set up again (a branch switch, a checkout made again) was not judged: its old record goes.
    if (pick !== mine || restarted) {
      if (judged?.slot === pick.id || judged?.slot === 'new') pick.admitted = { gb: judged.gb, at, holder: d.session, targetGB: judged.targetGB, whole: judged.whole };
      else delete pick.admitted;
    }
    if (d.admission) d.admission.judged = undefined;
    // A rescue is listed a fortnight; its branch stays until someone deletes it. One not on origin yet stays listed (w6803),
    // and so does one whose left-out file may be somebody's work (w11177): the list is where a person finds it.
    if (st.rescues) st.rescues = st.rescues.filter((r) => !r.pushed || r.leftOut?.some((f) => !f.build) || d.now() - Date.parse(r.at) < 14 * 24 * 3_600_000);
    // w7548: out of the line once it has a slot.
    const inLine = lineOf(d, st);
    const line = [...inLine, ...unsureWaiters(d.facts, st.waiters ?? [], inLine, d.now())].filter((w) => w.session !== d.session);
    if (line.length) st.waiters = line;
    else delete st.waiters;
    delete st.refused; // w10397: the slots changed hands
    setReleased(st, releasedNow(d, st).filter((x) => x.session !== d.session)); // w10337: it holds one again
    writeSlotState(d.root, st);
    fs.rmSync(path.join(slotDir(d.root, pick.id), LENDS_MARK), { force: true }); // taken again: no longer only kept for a clone
    dropPlace(slotsBase(d.root), d.session);
    return pick.id;
  }
}

/**
 * w8726: a take the disk refused in this process (not the daemon's, which asks by itself) asks the first clean-up step once,
 * then looks again when that freed something, when it was refused only for that ask (`alone`, w10337), or when a wait is still owed: takeSlotWaiting left `waitUntil` for this, for
 * `--wait N` and `--wait=N` alike.
 */
export async function retakeAfterAsk(argv: readonly string[], code: number, a: FfuSlotDeps['admission'], ask: () => Promise<boolean>, again: () => number): Promise<number> {
  if (code !== 4 || argv[0] !== 'take' || !a?.refused || !a.canAsk || a.asked) return code;
  a.asked = true;
  const freed = await ask();
  return freed || a.alone || a.waitUntil !== undefined ? again() : code;
}

/** Keep the told marks a refused take set. */
function tellAndKeep(d: FfuSlotDeps, st: FfuSlotState): void {
  if (st.rescues?.some((r) => r.holder === d.session && r.told)) writeSlotState(d.root, st);
}

/** w5885: take a slot, waiting up to `minutes` for one to free (looking every WAIT_POLL_MS, outside the lock) instead of building elsewhere. */
export function takeSlotWaiting(d: FfuSlotDeps, o: TakeOptions, minutes: number): string {
  // w8726 (second review): the run again after the clean-up ask keeps the first run's limit, so `--wait N` stays within N.
  const a = d.admission;
  const until = a?.waitUntil ?? d.now() + minutes * 60_000;
  if (a) a.waitUntil = undefined;
  let told = false;
  let toldMove = false;
  let fileErrors = 0;
  for (;;) {
    try {
      return takeSlot(d, o);
    } catch (e) {
      // w7548: a lock held past LOCK_WAIT_MS is looked at again like a held slot, within the wait's own limit.
      // A Windows file error on the lock or its line (another contender deleting or reading a ticket, an antivirus) is too,
      // a few times in a row: one that keeps coming is a real permissions problem, and is said as one (review w7566).
      const lockFile = fileBusy(e) && /[\\/]\.(lock|lock-line|look-lock|look-line)([\\/]|$)/.test(String((e as NodeJS.ErrnoException).path ?? ''));
      fileErrors = lockFile ? fileErrors + 1 : 0;
      if (lockFile && fileErrors > LOCK_FILE_RETRIES) {
        throw new Error(`the ffu slots' lock files failed ${fileErrors} times in a row: ${(e as Error).message} (check that folder's permissions)`);
      }
      // w8726: the first clean-up step is asked before the waiting (ffu-slot's main, which then runs this wait again, to the
      // same limit: third review, so a refusal in the last look still ends the wait there).
      if (e instanceof DiskShort && a?.canAsk && !a.asked) {
        a.waitUntil = until;
        throw e;
      }
      if (!(e instanceof NoFreeSlot || e instanceof LockBusy || lockFile) || d.now() + WAIT_POLL_MS > until) throw e;
      if (lockFile) {
        d.say(`ffu-slot: a file error on the slots' lock (${(e as Error).message}); trying again\n`);
        d.sleep(LOCK_POLL_MS);
        continue;
      }
      if (!told) d.say(`ffu-slot: no slot is free; waiting up to ${minutes} min for one (${(e as Error).message.replace(/\. Wait for one:.*$/s, '')})\n`);
      told = true;
      // w7581: the portal offers a long waiter's move to a computer with a free slot, but only between turns (a move stops its
      // process): said once, when this session has been in line that long.
      if (!toldMove) {
        const me = lineOf(d, readSlotLine(d.root)).find((w) => w.session === d.session);
        if (me && d.now() - (Date.parse(me.since) || d.now()) >= FFU_MOVE_AFTER_MS) {
          toldMove = true;
          d.say(`ffu-slot: you have waited ${Math.round((d.now() - Date.parse(me.since)) / 60_000)} min in line here; FF Factory can move you to a computer with a free ffu slot, but only while you are between turns. Commit and push your branch, start this wait again in the background and end your turn (or end your turn with a wake_me check-in instead): your place in line here is kept meanwhile (w7581)\n`);
        }
      }
      d.sleep(WAIT_POLL_MS);
      if (d.readFacts) d.facts = d.readFacts() ?? d.facts;
      if (d.readPinMode) d.pinMode = d.readPinMode();
      if (d.readMax) d.max = d.readMax();
    }
  }
}

/**
 * w5885: free every slot a worker may take now (a finished or long-unused holder's), saving its work first; the ids freed.
 * w6484 (review of #1500): the daemon's sweep (no session) frees only holders that no longer run. A running holder freed with
 * no take behind it would keep writing in a released slot, and the next take resets that checkout with nothing to rescue;
 * a take frees it and hands it over in one locked step, so a running holder's slot is left to a take.
 */
export function sweepSlots(d: FfuSlotDeps): string[] {
  return withLock(d, () => {
    const st = readSlotLine(d.root);
    const out: string[] = [];
    const c = contention(d, st, false);
    // w6803: rescues GitHub refused before, first, so their branches reach origin on a later sweep.
    retryRescuePushes(d, st);
    const judged = new Map<FfuSlot, SlotVerdict>();
    for (const s of st.slots) {
      if (!s.holder || s.holder === d.session) continue;
      // w8597: a running holder's slot only when another worker asks for one and none is free (the contended limits), so the
      // next take in line gets it within a poll; else it is left to the next take, as before (and not judged: its git checks)
      const runs = !d.session && holderRuns(d, s.holder);
      // w10898: and one whose holder waits on CI, asked for or not
      if (runs && !c.contended && !waitsOnCi(d.facts, s)) continue;
      const f = slotFree(d, s, c);
      if (f.free && (!runs || f.contended || f.ciWait)) judged.set(s, f);
    }
    // w8597 (second review): no more slots on the contended limits than the workers asking can take
    limitContended(d, st, c, judged);
    for (const [s, f] of judged) {
      if (!f.free) continue;
      // fourth review: the process list read above is seconds old by now (rescues push): one more look before a contended free
      if (f.contended || f.ciWait) {
        const again = slotFree(d, s, { ...c, procs: () => d.procs?.() });
        if (!again.free) {
          d.say(`ffu-slot: kept ${s.id} held by ${s.holder}: ${again.why}\n`);
          continue;
        }
      }
      let rescued: FfuRescue | undefined;
      if (f.rescue) {
        // w7100: a rescue refused (enforce) or failed skips this slot, still held with its work, and the sweep goes on.
        try {
          rescued = rescueInto(d, st, s);
        } catch (e) {
          d.say(`ffu-slot: kept ${s.id} held by ${s.holder}: ${(e as Error).message}\n`);
          continue;
        }
      }
      d.say(`ffu-slot: freed ${s.id}: ${f.why}\n`);
      s.freedFrom = s.holder;
      s.freedAt = new Date(d.now()).toISOString();
      if (f.contended || f.ciWait) s.freedContended = true;
      else delete s.freedContended;
      if (f.ciWait) s.freedOnCi = true;
      else delete s.freedOnCi;
      if (rescued) s.freedRescue = rescued.branch;
      else delete s.freedRescue;
      delete s.holder;
      out.push(s.id);
    }
    // w8597 (fourth review): the daemon, seeing every process, finds a slot freed on the contended limits still unused: a take
    // with a partial view may reset it for FREED_FRESH_MS more (slotFree), so a waiter back from a check-in is not refused
    if (!d.session && !c.partial?.()) {
      const now = new Date(d.now()).toISOString();
      // fifth review: a process list read now, not the one from before the rescues' pushes
      let fresh: { v: string[] | undefined } | undefined;
      const procs = () => (fresh ??= { v: d.procs?.() }).v;
      for (const s of st.slots) if (!s.holder && s.freedContended && s.freedFrom && slotFree(d, s, { ...c, procs }).free) s.freedChecked = now;
      retireSlots(d, st);
    }
    // w11362: drop waiters whose wait changed to anything other than a build slot (or stopped for good) so stale
    // entries do not hold places or trigger 10-min reservations for nobody.
    if (st.waiters?.length) {
      const gone = st.waiters.filter((w) => leftSlotLine(d.facts, w.session, d.now()));
      if (gone.length) {
        for (const w of gone) dropPlace(slotsBase(d.root), w.session);
        const keep = st.waiters.filter((w) => !leftSlotLine(d.facts, w.session, d.now()));
        if (keep.length) st.waiters = keep;
        else delete st.waiters;
        delete st.refused;
      }
    }
    writeSlotState(d.root, st);
    return out;
  });
}

/** w11648: why a slot above the count stays while the sweep is on warn. */
const NOT_SAVED = 'it holds work that is saved nowhere else, and ffuSlotSweep warn saves none';

/**
 * w11648: the count is a person's own choice, so it is reached with `ffuSlotSweep` on warn too: the daemon removes the released
 * slots above a count lowered for this computer (under the default, which the portal sends to every one), and only one with nothing
 * left to save. No holder's slot is judged or freed and no rescue is made or pushed. On 2026-12-27 m3's count went from 2 to 1 and slot2's 17.5 GB stayed.
 */
export function retireSavedSlots(d: FfuSlotDeps): void {
  if (d.session || d.partialView?.() || (liveCountFile(d.root) ?? FFU_SLOTS_DEFAULT_MAX) >= FFU_SLOTS_DEFAULT_MAX) return;
  withLock(d, () => {
    const st = readSlotLine(d.root);
    retireSlots(d, st, true);
    writeSlotState(d.root, st);
  });
}

/** w10899: where a retired slot's folder waits for its delete, out of every take's way (`<slot>-<ms>`). */
const RETIRED_DIR = 'retired';
/** In a retired slot's folder that was put back for a clone that borrows from it (dropRetiredSlots). */
const LENDS_MARK = 'ff-retired-lends';
const LENDS_AGAIN_MS = 24 * 3600_000;
const RETIRED_NAME = /^slot\d+-\d+$/;

/**
 * w10899: remove every slot above the computer's count that nobody holds, as the daemon's sweep, which sees every process. Its
 * work is saved first: what is uncommitted, and every commit of its checkout, branches and stashes that is on no branch of
 * origin, on rescue branches in the shared clone, pushed when they can be. Then its folder moves aside in one rename, for the
 * daemon to delete (dropRetiredSlots). Anything that fails or cannot be read leaves the slot as it is, for the next sweep; the
 * count bars it from every take meanwhile. Files git ignores are not saved: they are what a build or a run writes again. But a
 * git repository somebody made anywhere in the slot (w10337) keeps it: only the checkout is rescued. The clean-up, which asks git
 * about such a repository, takes cargo output with one in it; one elsewhere stays until somebody removes it.
 */
function retireSlots(d: FfuSlotDeps, st: FfuSlotState, savedOnly = false): void {
  st.slots.push(...lentSlots(d, st));
  for (const s of st.slots.filter((x) => !x.holder && overSlotCount(x.id, d.max))) {
    try {
      const dir = slotDir(d.root, s.id);
      const ls = fs.lstatSync(dir, { throwIfNoEntry: false });
      if (ls) {
        if (!ls.isDirectory()) throw new Error(`${fwd(dir)} is no folder of its own`);
        const procs = d.procs?.(); // read now, for each slot: a rescue before it can take minutes
        const v = slotFree(d, s, { procs: () => procs });
        if (!v.free) throw new Error(v.why);
        const use = slotInUse(d, s, procs);
        if (use) throw new Error(use === 'unknown' ? 'the process list cannot be read' : use);
        if (savedOnly) saveSlotWork(d, st, s, true); // it saves nothing, only refuses: before the walk below, which takes seconds
        // All of the slot but its checkout's own .git and what cargo and sccache keep for it (cargo's git clones are downloads).
        const inside = (at: string, not: RegExp) => (fs.existsSync(at) ? fs.readdirSync(at).filter((n) => !not.test(n)).map((n) => path.join(at, n)) : []);
        const repo = repoInside([...inside(dir, /^(ffu|cargo|sccache-tmp)$/i), ...inside(slotCheckout(d.root, s.id), /^\.git$/i)]);
        if (repo) throw new Error(`${repo}: the slot stays until that is gone (the clean-up takes cargo output with one in it once its work is saved)`);
        saveSlotWork(d, st, s, savedOnly);
        const gone = path.join(slotsBase(d.root), RETIRED_DIR, `${s.id}-${d.now()}`);
        fs.mkdirSync(path.dirname(gone), { recursive: true });
        stopCacheServers(d, [s.id]);
        const worktree = isWorktree(slotCheckout(d.root, s.id));
        fs.renameSync(dir, gone);
        if (worktree) d.git(['worktree', 'prune'], repoDir(d.root)); // else the shared clone still counts it as checked out
      }
      st.slots.splice(st.slots.indexOf(s), 1);
      writeSlotState(d.root, st);
      d.say(`ffu-slot: retired ${s.id}: above this computer's count of ${d.max}, released, and its work is saved\n`);
    } catch (e) {
      d.say(`ffu-slot: not retired yet ${s.id}: ${(e as Error).message}\n`);
    }
  }
}

/**
 * w11049: the slots put back a day ago or longer for a clone that borrows from them, listed again so that they are retired like
 * any other, with its checks and its rescue. One whose clone is still there is put back again. None while slots.json cannot be
 * read: it may hold a slot's holder.
 */
function lentSlots(d: FfuSlotDeps, st: FfuSlotState): FfuSlot[] {
  try {
    const listed = [...st.slots, ...readSlotStateStrict(d.root).slots];
    return fs
      .readdirSync(slotsBase(d.root))
      .filter((id) => /^slot\d+$/.test(id) && overSlotCount(id, d.max) && !listed.some((s) => s.id === id))
      .filter((id) => d.now() - (fs.statSync(path.join(slotDir(d.root, id), LENDS_MARK), { throwIfNoEntry: false })?.mtimeMs ?? Infinity) > LENDS_AGAIN_MS)
      .map((id) => ({ id }));
  } catch {
    return [];
  }
}

/**
 * w10337: the first git repository (a clone, a worktree or a bare one) at or under these paths, or the folder
 * that could not be searched, in words; undefined when there is none. Follows no link.
 */
function repoInside(dirs: readonly string[]): string | undefined {
  const todo = [...dirs];
  while (todo.length) {
    const at = todo.pop()!;
    let entries: fs.Dirent[];
    try {
      const st = fs.lstatSync(at, { throwIfNoEntry: false });
      // One its folder just listed and nothing finds: a name that is no UTF-8, which hides what lies in it.
      if (!st && !dirs.includes(at)) throw Object.assign(new Error('not found'), { code: 'ENOENT' });
      if (!st?.isDirectory()) continue;
      entries = fs.readdirSync(at, { withFileTypes: true });
    } catch (e) {
      return `${fwd(at)} could not be searched for git repositories (${(e as NodeJS.ErrnoException).code ?? 'unreadable'})`;
    }
    const has = (n: string) => entries.some((e) => e.name === n);
    if (has('.git') || (has('objects') && has('refs') && (has('HEAD') || has('config')))) return `there is a git repository in it (${fwd(at)})`;
    for (const e of entries) if (e.isDirectory()) todo.push(path.join(at, e.name));
  }
  return undefined;
}

/** w10899: save all a slot's checkout holds that is nowhere else (retireSlots). Throws when any of it cannot be saved. */
function saveSlotWork(d: FfuSlotDeps, st: FfuSlotState, s: FfuSlot, savedOnly = false): void {
  const wt = slotCheckout(d.root, s.id);
  // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
  const kept = fs.existsSync(slotDir(d.root, s.id)) ? fs.readdirSync(slotDir(d.root, s.id)).find((n) => n.startsWith(KEPT_CHECKOUT)) : undefined;
  if (kept) throw new Error(`${fwd(path.join(slotDir(d.root, s.id), kept))} has files a take moved aside (w11639)`);
  if (!fs.existsSync(wt)) return;
  // sync-ok: a take or a sweep, a process of its own (runFfuSlotBrokered, runFfuSlotSweep)
  if (!fs.existsSync(path.join(wt, '.git'))) {
    if (fs.readdirSync(wt).length) throw new Error('its checkout has files and no .git, so what they are is not known');
    return;
  }
  const repo = repoDir(d.root);
  if (checkoutWork(d, s.id)) {
    if (savedOnly) throw new Error(NOT_SAVED);
    rescueInto(d, st, s.freedFrom ? s : { ...s, freedFrom: s.lastHolder ?? 'released' });
    writeSlotState(d.root, st);
  }
  if (isWorktree(wt)) return; // its branches and stashes are the shared clone's, which stays
  const pin = checkoutPin({ dir: wt, commonDir: repo }, slotStores(d.root));
  if (pin.warning && d.pinMode === 'enforce') throw new Error(pinRefusal(pin.warning, 'the slot was not removed'));
  const env = { ...NO_GIT_REWRITES, ...pin.env };
  const lines = (args: string[], what: string) => must(d.git(args, wt, env), what).split('\n').map((l) => l.trim()).filter(Boolean);
  const replaces = lines(['for-each-ref', '--format=%(refname)', 'refs/replace'], 'git for-each-ref');
  if (replaces.length) throw new Error(`its checkout has ${replaces.length} replace ref(s) (${replaces[0]}), which slot retirement does not rescue`);
  let tips = lines(['for-each-ref', '--format=%(objectname) %(refname:short)', 'refs/heads'], 'git for-each-ref').map((l) => ({ sha: l.split(' ')[0]!, from: l.slice(l.indexOf(' ') + 1) }));
  if (savedOnly) {
    // w11648: one git for all branches (a slot has over 100, and saveTips asks 0.4 s for each): a tip origin lacks is itself in this list
    const ahead = new Set(lines(['rev-list', '--branches', '--not', '--remotes'], 'git rev-list'));
    tips = tips.filter((x) => ahead.has(x.sha));
  }
  tips.push(...stashTips(d, wt, env));
  saveTips(d, st, s, tips, 'retired', wt, env, savedOnly);
}

interface Tip {
  sha: string;
  from: string;
}

/** The stashes of a slot's own clone. */
function stashTips(d: FfuSlotDeps, wt: string, env: NodeJS.ProcessEnv): Tip[] {
  if (!refThere(d.git(['rev-parse', '--verify', '--quiet', 'refs/stash'], wt, env), 'refs/stash')) return [];
  return must(d.git(['log', '-g', '--format=%H', 'refs/stash'], wt, env), 'git stash list').split('\n').map((l) => l.trim()).filter(Boolean).map((sha) => ({ sha, from: 'a stash' }));
}

/** Each of a slot clone's commits that neither origin nor a rescue has, on a rescue branch `<slot>-<kind>-<sha8>` of its own. */
function saveTips(d: FfuSlotDeps, st: FfuSlotState, s: FfuSlot, tips: Tip[], kind: 'retired' | 'stash', wt: string, env: NodeJS.ProcessEnv, savedOnly = false): void {
  const repo = repoDir(d.root);
  const lines = (args: string[], what: string) => must(d.git(args, wt, env), what).split('\n').map((l) => l.trim()).filter(Boolean);
  for (const { sha, from } of tips) {
    if (!lines(['rev-list', '-n', '1', sha, '--not', '--remotes'], 'git rev-list').length) continue;
    const kept = d.git(['rev-list', '-n', '1', sha, '--not', '--remotes', '--glob=refs/heads/rescue/*'], repo);
    if (kept.code === 0 && !kept.out.trim()) continue;
    if (savedOnly) throw new Error(NOT_SAVED);
    const branch = `rescue/ffu-slot/${s.id}-${kind}-${sha.slice(0, 8)}`;
    must(d.git(['branch', '-f', branch, sha], wt, env), 'git branch');
    must(d.git(['fetch', '--quiet', '--no-tags', wt, `+refs/heads/${branch}:refs/heads/${branch}`], repo), 'git fetch (the rescue into the shared clone)');
    readBack(d, branch, sha);
    const r: FfuRescue = { holder: s.lastHolder ?? 'a past holder', slot: s.id, branch, sha, from, pushed: false, at: new Date(d.now()).toISOString() };
    (st.rescues ??= []).push(r);
    writeSlotState(d.root, st);
    pushRescue(d, r);
    d.say(`ffu-slot: saved ${from} of ${s.id} (${sha.slice(0, 8)}) on branch ${branch}${r.pushed ? ', pushed to origin' : ` in ${fwd(repo)}`}\n`);
    sayPushed(d, r);
  }
}

/**
 * w10899: delete the folders of retired slots, run by the daemon after its report: gigabytes, so never under the slots' lock nor
 * in a run with a time limit. Only folders retireSlots named, inside the worker install folder, never through a link. Answers the
 * names deleted and what could not be; those are tried again at the next report. One whose checkout lends its git objects to a
 * clone elsewhere (w11049) goes back to where that clone looks for them, without its build output;
 * retireSlots retires it again a day later.
 */
export async function dropRetiredSlots(root: string, rm: (p: string) => Promise<void> = (p) => fs.promises.rm(p, { recursive: true, force: true, maxRetries: 2 }), borrowers?: Pick<Borrowers, 'of'>): Promise<{ gone: string[]; failed: string[] }> {
  const base = path.join(slotsBase(root), RETIRED_DIR);
  const gone: string[] = [];
  const failed: string[] = [];
  const there = (p: string) => fs.promises.access(p).then(() => true, () => false);
  if (!(await fs.promises.lstat(base).catch(() => undefined))?.isDirectory()) return { gone, failed };
  for (const e of await fs.promises.readdir(base, { withFileTypes: true })) {
    if (!e.isDirectory() || !RETIRED_NAME.test(e.name)) continue;
    try {
      const dir = path.join(base, e.name);
      const was = path.join(slotsBase(root), e.name.replace(/-\d+$/, ''));
      const lent = await borrowers?.of(dir, was);
      if (lent && (lent.by.length || (await there(path.join(dir, LENDS_MARK)))) && !(await there(was))) {
        const target = path.join(dir, 'target');
        if (!(await borrowers!.of(target, path.join(was, 'target')))) await rm(target);
        await fs.promises.writeFile(path.join(dir, LENDS_MARK), 'A clone elsewhere borrows git objects from this checkout (w11049).\n');
        await fs.promises.rename(dir, was);
      }
      if (lent) throw new Error(lent.why);
      await rm(dir);
      gone.push(e.name);
    } catch (err) {
      failed.push(`${e.name}: ${(err as Error).message}`);
    }
  }
  return { gone, failed };
}

/** w10337: the releases still recent enough to say their worker is not about to take a slot. */
const releasedNow = (d: FfuSlotDeps, st: FfuSlotState) => (st.released ?? []).filter((x) => d.now() - (Date.parse(x.at) || 0) < FFU_PLACED_GRACE_MS);
function setReleased(st: FfuSlotState, list: NonNullable<FfuSlotState['released']>): void {
  if (list.length) st.released = list;
  else delete st.released;
}

/**
 * w10337: what the builds of each slot's current hand-over added to its target, for those the take judged to need disk (a warm
 * slot of the own branch says nothing about a new branch's builds). A cold slot's is left out: it writes everything anew, which
 * says nothing about a hand-over, and counting it would raise the floor the clean-up empties slots for. Left out too: a size at the take or now that is not a whole
 * walk's, unless it already grew by the most that counts; and a holder that built nothing. What the clean-up took meanwhile
 * lowers the figure, never raises it over what was written.
 */
function growthOf(d: FfuSlotDeps, slots: FfuSlot[], sizes?: ReadonlyMap<string, TargetSize>): Map<string, { take: string; gb: number }> {
  const out = new Map<string, { take: string; gb: number }>();
  for (const s of slots) {
    const m = s.admitted;
    if (!m || m.holder !== s.holder || !m.whole || m.targetGB === undefined || m.targetGB < FFU_WARM_TARGET_MIN_GB || !(m.gb > 0)) continue;
    const dir = slotTarget(d.root, s.id);
    const known = sizes?.get(s.id);
    const t = known?.whole ? known : d.admission?.sizeOf ? d.admission.sizeOf(dir) : targetSizeGB(dir, { budgetMs: GROWTH_WALK_MS, stopGB: m.targetGB + FFU_LONG_SESSION_GB });
    const gb = Math.min(FFU_LONG_SESSION_GB, Math.round((t.gb - m.targetGB) * 10) / 10);
    if (gb >= GROWTH_BUILD_GB && (t.whole || gb >= FFU_LONG_SESSION_GB)) out.set(s.id, { take: m.at, gb });
  }
  return out;
}

/**
 * Give back the slots you hold (w5885: all of them, or the one on `which.branch` or with id `which.slot`); the ids released.
 * A slot with work stays yours: the error names it, after the others are released.
 */
export function releaseSlot(d: FfuSlotDeps, which: { branch?: string; slot?: string } = {}): string[] {
  const asked = (st: FfuSlotState) => heldSlots(st, d.session).filter((s) => (!which.slot || s.id === which.slot) && (!which.branch || s.branch === which.branch));
  const giving = asked(readSlotState(d.root));
  // w11648: what is left in it, so the portal knows a warm slot from a cold one: else a slot first built in reads as empty until the next take.
  const sizes = new Map(d.facts?.steadyFfu ? giving.map((s) => [s.id, (d.admission?.sizeOf ?? ((x: string) => targetSizeGB(x, { budgetMs: GROWTH_WALK_MS })))(slotTarget(d.root, s.id))] as const) : []);
  const grew = growthOf(d, giving, sizes); // before the lock: a walk of a big target takes seconds
  return withLock(d, () => {
    const st = readSlotLine(d.root);
    const mine = asked(st);
    // w7548: one that gives a slot back is not in line for one.
    if (st.waiters?.some((w) => w.session === d.session)) st.waiters = st.waiters.filter((w) => w.session !== d.session);
    dropPlace(slotsBase(d.root), d.session);
    const out: string[] = [];
    const kept: string[] = [];
    for (const s of mine) {
      const work = checkoutWork(d, s.id);
      if (work) {
        kept.push(`${s.id}: ${work}`);
        continue;
      }
      delete s.holder;
      s.usedAt = new Date(d.now()).toISOString();
      out.push(s.id);
      const size = sizes.get(s.id);
      if (size) s.sized = sizedAs(size, d.now(), targetMtime(d.root, s.id));
      const g = grew.get(s.id);
      if (g && g.take === s.admitted?.at) st.growth = growthNow([...(st.growth ?? []), { slot: s.id, gb: g.gb, at: s.usedAt }], d.now());
      // w8814: the slot's target is throwaway under the shared caches; whoever ran the release deletes it after the lock (dropTargets)
      if (d.share) setTargetAside(d.root, s.id, d.now());
    }
    // w10337: not while it still holds another slot, nor for a release that gave nothing back.
    if (out.length && !heldSlots(st, d.session).length) {
      setReleased(st, [...releasedNow(d, st).filter((x) => x.session !== d.session), { session: d.session, at: new Date(d.now()).toISOString() }]);
    }
    writeSlotState(d.root, st);
    if (kept.length) throw new Error(`${out.length ? `released ${out.join(', ')}; ` : ''}${kept.join('; ')}. Commit and push first; a slot with work stays yours`);
    return out;
  });
}

/** w11362: explicitly remove this session from the ffu build slot wait line (and drop its place file and any stale refusal). */
export function leaveSlotLine(d: FfuSlotDeps): boolean {
  return withLock(d, () => {
    const st = readSlotLine(d.root);
    const was = !!st.waiters?.some((w) => w.session === d.session) || !!readPlace(slotsBase(d.root), d.session);
    if (st.waiters?.some((w) => w.session === d.session)) {
      const rest = st.waiters.filter((w) => w.session !== d.session);
      if (rest.length) st.waiters = rest;
      else delete st.waiters;
    }
    dropPlace(slotsBase(d.root), d.session);
    if (was) delete st.refused;
    writeSlotState(d.root, st);
    return was;
  });
}

/**
 * w8814: the compile cache's settings for a machine that shares its slots' caches: the slots' own store (ffuSharedSccacheDir),
 * made here when missing (its parent is a worker's to write). Unchanged without the mode, or with no cache configured.
 */
export function sharedCacheEnv(root: string, env: SlotCacheEnv, mkdir: (d: string) => void = (d) => void fs.mkdirSync(d, { recursive: true })): SlotCacheEnv {
  if (!env.share || !env.dir) return env;
  const dir = ffuSharedSccacheDir(root);
  try {
    mkdir(dir);
  } catch {
    // compileCacheLines then says the folder is missing and the build runs without the cache
  }
  return { ...env, dir };
}

/** `take` and `where`'s exit when a Medium agent is refused a slot (w5870; 4 is "no slot free", w5946 F4). */
export const EXIT_MEDIUM_REFUSED = 5;

/** The CARGO_HOME `take` exports: the machine's one in the root for a worker; none for a Medium agent, which keeps its own (w5947). */
export const slotCargoHome = (d: Pick<FfuSlotDeps, 'cargoHome' | 'medium'>) => (d.medium ? undefined : d.cargoHome);
/** w5616: what the daemon sets in its agents' environment ("on": ask the daemon) and in its own run of this file ("run"), under daemon.json `ffuSlotLease` "on". */
export const FFU_SLOT_LEASE_VAR = 'FF_FFU_SLOT_LEASE';
/**
 * w5616 (lease stage 3): daemon.json `ffuSlotLease` runs the lease: "on", or "start", which also has the daemon take an ffu slot
 * for an ffu request's worker before its agent starts (machine/daemon.ts leaseAtStart).
 */
export const ffuLeaseOn = (v: unknown): boolean => v === 'on' || v === 'start';

/** w5616 (lease stage 3): how long a worker's start waits for the daemon's take of its ffu slot; past it the take goes on, and the agent starts. */
export const LEASE_AT_START_BOUND_MS = 2 * 60_000;

/**
 * w5616 (lease stage 3, lothsahn on r406: "Lease one ffu slot to an FFU worker when it starts, writable by that worker
 * only"): the daemon's take of an ffu slot for an ffu request's worker as its agent starts, under daemon.json `ffuSlotLease`
 * "start" (machine/daemon.ts leaseAtStart). Takes nothing when the session holds a slot already (a resumed worker). Waits at
 * most `boundMs`; a take still running then goes on (it ends holding the slot, which the worker's own take then finds). Never
 * throws: a start is never refused for it. Answers the note the agent's first message carries, or none.
 * Review w9084 L4: `branch` is the branch this worker last had a slot on (lastBranchOf), taken on it so its warm slot comes back.
 * Review w9084 L2: `taken` hears of the slot the take got, within the bound or after it, so a start refused later gives it back.
 */
export async function leaseAtStart(o: {
  held: () => string[];
  take: (branch?: string) => Promise<{ code: number; slot?: string; say: string }>;
  branch?: string;
  taken?: (slot: string) => void;
  boundMs: number;
  log: (line: string) => void;
  sleep?: (ms: number) => Promise<void>;
}): Promise<string | undefined> {
  let held: string[];
  try {
    held = o.held();
  } catch (e) {
    o.log(`ffu slots: start lease: could not read the slot table (${(e as Error).message}): took nothing`);
    return undefined;
  }
  if (held.length) return undefined;
  const pending = o
    .take(o.branch)
    .catch((e: unknown) => ({ code: -1, say: (e as Error).message }) as { code: number; slot?: string; say: string })
    .then((a) => {
      if (a.code === 0 && a.slot) o.taken?.(a.slot);
      return a;
    });
  const r = await Promise.race([pending, (o.sleep ?? ((ms) => new Promise<void>((res) => setTimeout(res, ms).unref())))(o.boundMs).then(() => undefined)]);
  const setUp = 'eval "$(ffu-slot take --branch <your branch>)"';
  if (r === undefined) {
    void pending.then((a) => o.log(`ffu slots: start lease finished after the agent started: exit ${a.code}${a.slot ? `, ${a.slot}` : ''}`));
    return `[FF Factory] This request is in the ffu repo, so this computer's daemon is taking an ffu slot for you (w5616: one per ffu worker, taken as it starts); it was not done when you started. ${setUp} waits for it and sets it up on your branch.`;
  }
  if (r.code === 0 && r.slot)
    return `[FF Factory] This request is in the ffu repo, so this computer's daemon leased you ffu slot ${r.slot}${o.branch ? ` on ${o.branch}, the branch you last had a slot on,` : ''} as you started (w5616: one per ffu worker). ${setUp} switches that slot to your branch and gives you its environment (FFU_DIR, CARGO_TARGET_DIR); it takes no second slot. \`ffu-slot release\` gives it back.`;
  if (r.code === 4)
    return `[FF Factory] This request is in the ffu repo, but no ffu slot was free on this computer as you started (w5616). eval "$(ffu-slot take --wait 9 --branch <your branch>)" waits for one.`;
  o.log(`ffu slots: start lease: take answered exit ${r.code}: ${r.say.trim().split('\n').pop()?.slice(0, 300) ?? ''}`);
  return undefined;
}
/**
 * Review w9084 L4: the branch session `session` last had an ffu slot on, read from a free slot it held last (`lastHolder`; the
 * most recently used first), so the take at its start brings its warm slot back on that branch. None: it never had one, or
 * another worker holds that slot now.
 */
export function lastBranchOf(st: Pick<FfuSlotState, 'slots'>, session: string): string | undefined {
  const used = (s: FfuSlot) => Date.parse(s.usedAt ?? s.takenAt ?? '') || 0;
  return st.slots
    .filter((s) => !s.holder && s.lastHolder === session && !!s.branch)
    .sort((a, b) => used(b) - used(a))[0]?.branch;
}

/**
 * Review w9084 L1: whether the daemon takes an ffu slot as this agent starts (machine/daemon.ts, `send`): an ffu request's
 * worker (spec.ffuWorker, set by the portal) in a sandbox, under daemon.json `ffuSlotLease` "start", not already running.
 */
export const wantsLeaseAtStart = (spec: { sandbox?: string; ffuWorker?: boolean }, setting: unknown, live: boolean): boolean =>
  !!spec.sandbox && !!spec.ffuWorker && setting === 'start' && !live;

/**
 * Review w9084 L2: the slot a start's lease took, given back (`release`) when that start is refused, whichever comes first:
 * the take's answer (within the bound or after it) or the refusal.
 */
export function startLease(release: (slot: string) => void): { taken: (slot: string) => void; refused: () => void } {
  let slot: string | undefined;
  let no = false;
  const settle = () => {
    if (slot && no) {
      const s = slot;
      slot = undefined;
      release(s);
    }
  };
  return {
    taken: (s) => {
      slot = s;
      settle();
    },
    refused: () => {
      no = true;
      settle();
    },
  };
}

/** w5616: a slot's own CARGO_HOME under the lease, beside its checkout and target; the daemon seeds it from the machine's (seedCargoHome). */
export const slotLeaseCargoHome = (root: string, id: string) => path.join(slotDir(root, id), 'cargo');
/** The CARGO_HOME `take` and `where` export for slot `id`: under share/shareCargo the machine's shared home, under the lease the slot's own, else slotCargoHome's (none for a Medium agent). */
export const cargoHomeFor = (d: Pick<FfuSlotDeps, 'root' | 'cargoHome' | 'medium' | 'lease' | 'share' | 'shareCargo'>, id: string) =>
  d.medium ? undefined : d.share || d.shareCargo ? ffuSharedCargoHome(d.root) : d.lease ? slotLeaseCargoHome(d.root, id) : d.cargoHome;

/** w8814: where a released slot's target waits to be deleted: beside it, so the move is one rename on the same disk. */
export const GONE_TARGET_PREFIX = 'target.gone-';

/**
 * w8814: moves slot `id`'s target aside (`<slot>/target.gone-<ms>`), so the next holder builds in an empty one at once, from
 * the shared cache. One rename, cheap enough for the slots lock. False when there is none or it will not move (on Windows a
 * program still running from it holds it): the target then stays, as before w8814.
 */
export function setTargetAside(root: string, id: string, now: number, rename: (a: string, b: string) => void = fs.renameSync): boolean {
  try {
    rename(slotTarget(root, id), path.join(slotDir(root, id), `${GONE_TARGET_PREFIX}${now}`));
    return true;
  } catch {
    return false;
  }
}

/** w8814: the folders setTargetAside left in these slots' folders (an earlier release's too, when its delete was cut short). */
export function goneTargets(root: string, ids: readonly string[]): string[] {
  const out: string[] = [];
  for (const id of ids) {
    try {
      out.push(...fs.readdirSync(slotDir(root, id)).filter((n) => n.startsWith(GONE_TARGET_PREFIX)).map((n) => path.join(slotDir(root, id), n)));
    } catch {
      // no such slot folder: nothing to delete
    }
  }
  return out;
}

/** w8814: dropTargets for a release that runs in the worker's own process (no lease), which has no event loop to leave it to. */
export function dropTargetsSync(root: string, ids: readonly string[], rm: (p: string) => void = (p) => fs.rmSync(p, { recursive: true, force: true, maxRetries: 2 })): string[] {
  return goneTargets(root, ids).filter((p) => {
    try {
      if (repoInside([p])) return true; // w10337: the clean-up asks git first
      rm(p);
      return false;
    } catch {
      return true;
    }
  });
}

/** w8814: deletes what setTargetAside left in these slots' folders (an earlier release's too, when its delete was cut short). Never throws; the folders it could not delete. */
export async function dropTargets(root: string, ids: readonly string[], rm: (p: string) => Promise<void> = (p) => fs.promises.rm(p, { recursive: true, force: true, maxRetries: 2 })): Promise<string[]> {
  const left: string[] = [];
  for (const p of goneTargets(root, ids)) {
    try {
      // w10337: a git repository in it may hold unsaved work: the clean-up asks git, then takes the folder.
      const { repos, unread } = await (await import('../server/cleanup.ts')).reposUnder(p);
      if (repos.length || unread) left.push(p);
      else await rm(p);
    } catch {
      left.push(p);
    }
  }
  return left;
}
/** What a slot's `cargoHome` records for a taker whose CARGO_HOME is not known (a Medium agent with no `keptCargoHome`). */
export const INHERITED_CARGO_HOME = '(inherited)';
/**
 * The CARGO_HOME `where` exports for a slot you hold: under the lease the one its take recorded (review w7747 C: a take run
 * here while the daemon was unreachable built with the machine's home, not the slot's unseeded one), else cargoHomeFor's.
 */
export const whereCargoHome = (d: Pick<FfuSlotDeps, 'root' | 'cargoHome' | 'medium' | 'lease'>, s: Pick<FfuSlot, 'id' | 'cargoHome'>) =>
  d.lease && !d.medium && s.cargoHome && s.cargoHome !== INHERITED_CARGO_HOME ? s.cargoHome : cargoHomeFor(d, s.id);
/**
 * w5616 (reviews w7445, w7454, w7455): the CARGO_HOME a take builds with, as `FfuSlot.cargoHome` records it, with forward
 * slashes: the one `take` exports, or for a Medium agent the one its environment names (`keptCargoHome`: `<root>/cache/cargo`
 * for a non-sandbox one, the same folder a non-sandbox worker builds with, so the two are not told of a rebuild that does not
 * happen); INHERITED_CARGO_HOME when neither is known, so the next taker with a known home is told its dependencies rebuild.
 */
export const takerCargoHome = (d: Pick<FfuSlotDeps, 'cargoHome' | 'medium' | 'keptCargoHome'>) => {
  const h = slotCargoHome(d) ?? (d.medium ? d.keptCargoHome : undefined);
  return h ? fwd(h) : INHERITED_CARGO_HOME;
};
/** What `FfuSlot.cargoHome` records for a take of slot `id`: under the lease the slot's own home, else takerCargoHome's. */
export const recordedCargoHome = (d: Pick<FfuSlotDeps, 'root' | 'cargoHome' | 'medium' | 'keptCargoHome' | 'lease'>, id: string) => {
  const own = cargoHomeFor(d, id);
  return d.lease && own ? fwd(own) : takerCargoHome(d);
};

export const USAGE = `usage: ffu-slot take [--branch <b>] [--base <b>] [--wait <minutes>] | where [--branch <b>] | release [--branch <b> | --slot <id>] | leave | list [--json] | sweep
  take: eval "$(ffu-slot take --branch <your branch>)" gives you an ffu checkout with a warm cargo target (FFU_DIR, CARGO_TARGET_DIR) and cds into it
    exit 4: no slot is free; --wait <minutes> waits for one. Never build ffu elsewhere: wait, or call blocked_on with ffu_slot: true, end your turn and take when resumed
    exit 5: refused to an agent outside the worker fences (w5870): build in a clone in your own temp folder, as the message says
    a second branch gets a second slot of its own (its own checkout and target), up to ${FFU_SLOTS_PER_WORKER} per worker; never two checkouts in one target
    dev/test builds use [profile.dev] incremental = true for non-sim crates (sim crates, --release, --profile bench and profiling stay non-incremental; never set CARGO_INCREMENTAL=1 for profiling or release/bench, and pass CARGO_INCREMENTAL=0 for any dev-profile timing/profiling run)
  where: the same lines for the slot you hold on --branch, else the one you used last (exit 1 if none)
  release: give back every slot you hold (or only the one on --branch, or --slot <id>) once your work is pushed; it names each one it gave back (a stopped worker's pushed slot frees itself)
  leave: step out of the ffu build slot line when you no longer need a build slot
  list: every slot, its holder, branch and whether it is free
  sweep: free every slot whose holder finished or left it unused past its limit, saving its work on a rescue branch first
    --over-count: only remove the released slots above this computer's set count whose work is saved already (the daemon's)
  --help or -h with any subcommand prints this and changes nothing; a flag a subcommand does not take changes nothing (exit 2)
`;

/**
 * The flags each subcommand takes (w6977): `true` takes a value, `false` stands alone. Any other word is refused before
 * anything runs: `release --help` was once read as a plain `release` and gave back both of a worker's slots (BEAST, w6868).
 */
const SLOT_FLAGS: Record<string, Record<string, boolean>> = {
  take: { '--branch': true, '--base': true, '--wait': true },
  where: { '--branch': true },
  release: { '--branch': true, '--slot': true },
  leave: {},
  list: { '--json': false },
  sweep: { '--over-count': false },
};
const HELP_WORDS = new Set(['--help', '-h', '-?', 'help']);

/** What argv asks (w6977): help (exit 0), a refusal (exit 2, with why), or a subcommand and its flags. Reads nothing. */
export function parseSlotArgs(argv: string[]): { help: true } | { bad: string } | { cmd: string; opts: Map<string, string | true> } {
  if (argv.some((a) => HELP_WORDS.has(a))) return { help: true };
  const [cmd, ...rest] = argv;
  if (cmd === undefined) return { bad: 'no subcommand' };
  const flags = SLOT_FLAGS[cmd];
  if (!flags) return { bad: `unknown subcommand: ${cmd}` };
  const opts = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i++) {
    const [k, inline] = rest[i].startsWith('--') && rest[i].includes('=') ? [rest[i].slice(0, rest[i].indexOf('=')), rest[i].slice(rest[i].indexOf('=') + 1)] : [rest[i], undefined];
    if (!(k in flags)) return { bad: k.startsWith('-') ? `${cmd} takes no ${k}` : `${cmd} takes no word ${k}${cmd === 'release' ? ` (name a slot with --slot ${k})` : ''}` };
    if (opts.has(k)) return { bad: `${k} given twice` };
    if (!flags[k]) {
      if (inline !== undefined) return { bad: `${k} takes no value` };
      opts.set(k, true);
      continue;
    }
    const v = inline ?? rest[++i];
    if (v === undefined || v === '' || v.startsWith('-')) return { bad: `${k} needs a value` };
    opts.set(k, v);
  }
  return { cmd, opts };
}

/** Help or a refusal of argv, said before any state is read (exit 0 or 2); undefined when argv runs (w6977). */
export function slotArgsAnswer(argv: string[], say: (s: string) => void): number | undefined {
  const a = parseSlotArgs(argv);
  // To stderr, as every other word ffu-slot says: `eval "$(ffu-slot take --help)"` then runs nothing.
  if ('help' in a) return say(USAGE), 0;
  if ('bad' in a) return say(`ffu-slot: ${a.bad}; nothing was changed\n${USAGE}`), 2;
  return undefined;
}

export function ffuSlotMain(argv: string[], d: FfuSlotDeps): number {
  const answered = slotArgsAnswer(argv, d.say);
  if (answered !== undefined) return answered;
  const { cmd, opts } = parseSlotArgs(argv) as { cmd: string; opts: Map<string, string | true> };
  const opt = (k: string) => {
    const v = opts.get(k);
    return typeof v === 'string' ? v : undefined;
  };
  // w6484: the daemon's sweep (runFfuSlotSweep) has no session: it holds no slot, so every holder is another's.
  if (!d.session && cmd !== 'list' && cmd !== 'sweep') {
    d.say(`ffu-slot: FF_SESSION_ID is not set: run it from a worker of FF Factory\n`);
    return 2;
  }
  // w5870: a Medium agent and the slots workers write (see the header).
  const own = 'build ffu in your own temp folder instead, which no worker writes: git clone https://github.com/Final-Factory/ffu.git "$TMPDIR/ffu" and CARGO_TARGET_DIR="$TMPDIR/ffu-target"';
  if ((cmd === 'take' || cmd === 'where') && (d.medium === 'on' || d.medium === 'warn')) {
    if (d.medium === 'on') {
      d.say(`ffu-slot: refused: you run outside the worker fences (not in a sandbox), and the ffu slots are in a folder workers write, so a build there would run their build scripts and cargo config outside the fence; ${own} (w5870)
`);
      return EXIT_MEDIUM_REFUSED;
    }
    d.say(`ffu-slot: WARNING: you run outside the worker fences (not in a sandbox), and the ffu slots are in a folder workers write: a build there runs build scripts and a cargo config any worker could have written. Once daemon.json "mediumAgentFolders" and "mediumAgentCaches" are both "on" (your own temp folder then no worker writes) this is refused (w5870)
`);
  }
  try {
    if (cmd === 'take') {
      const branch = opt('--branch');
      if (branch !== undefined && !/^[A-Za-z0-9._/-]+$/.test(branch)) throw new Error(`not a branch name: ${branch}`);
      const wait = opt('--wait');
      if (wait !== undefined && !(Number(wait) >= 0)) throw new Error(`not a number of minutes: ${wait}`);
      const claimed: NonNullable<TakeOptions['claimed']> = {};
      const id = wait ? takeSlotWaiting(d, { branch, base: opt('--base'), claimed }, Number(wait)) : takeSlot(d, { branch, base: opt('--base'), claimed });
      // w8544: a slot that changed hands (claimed under the lock) loses the last holder's stale units before this holder builds;
      // the claim keeps every other session's take off it meanwhile. Never fails the take.
      if (claimed.changedHands && d.takeSweep) {
        try {
          const said = d.takeSweep(id, claimed.from);
          if (said) d.say(`${said.trimEnd()}\n`);
        } catch (e) {
          d.say(`ffu-slot take sweep (w8544): ${id}: ${(e as Error).message}; the take goes on\n`);
        }
      }
      d.write(envLines(d.root, id, cargoHomeFor(d, id), pinnedRustLines(d.rust, slotCheckout(d.root, id), d.say), cacheLines(d, id, cargoHomeFor(d, id), true)));
      d.say(`ffu-slot: ${id}: ${fwd(slotCheckout(d.root, id))} (target ${fwd(slotTarget(d.root, id))})\n`);
      return 0;
    }
    if (cmd === 'where') {
      const held = heldSlots(readSlotLine(d.root), d.session);
      const want = opt('--branch');
      const mine = want ? held.find((s) => s.branch === want) : held[0];
      if (!mine) {
        if (want && held.length) {
          d.say(`ffu-slot: none of your slots (${held.map((s) => `${s.id} on ${s.branch ?? 'origin/main'}`).join(', ')}) is on ${want}: take one with eval "$(ffu-slot take --branch ${want})"\n`);
          return 1;
        }
        d.say(`ffu-slot: you hold no slot: take one with eval "$(ffu-slot take --branch <your branch>)"\n`);
        return 1;
      }
      d.write(envLines(d.root, mine.id, whereCargoHome(d, mine), pinnedRustLines(d.rust, slotCheckout(d.root, mine.id), d.say), cacheLines(d, mine.id, whereCargoHome(d, mine))));
      return 0;
    }
    if (cmd === 'release') {
      const which = { branch: opt('--branch'), slot: opt('--slot') };
      const ids = releaseSlot(d, which);
      stopCacheServers(d, ids);
      // w6977: a plain release gives back every slot you hold; it says so when that was more than one.
      const all = !which.branch && !which.slot && ids.length > 1 ? ' (every slot you held; --slot <id> gives back one)' : '';
      const targets = d.share ? `${ids.length > 1 ? 'their targets are' : 'its target is'} deleted: the next build is made from the shared compile cache (w8814)` : `${ids.length > 1 ? 'their targets stay' : 'its target stays'} warm for the next worker`;
      d.say(ids.length ? `ffu-slot: released ${ids.join(', ')}${all}; ${targets}\n` : 'ffu-slot: you hold no slot\n');
      // w8814: the daemon's own run leaves the delete to the daemon (ffuSlotRpcHandler), which outlives this run's time limit
      if (d.share && ids.length && process.env[FFU_SLOT_LEASE_VAR] !== 'run') dropTargetsSync(d.root, ids);
      return 0;
    }
    if (cmd === 'leave') {
      const left = leaveSlotLine(d);
      d.say(left ? 'ffu-slot: left the ffu build slot line\n' : 'ffu-slot: you were not in the ffu build slot line\n');
      return 0;
    }
    if (cmd === 'list' && opts.has('--json')) {
      // w7904: the daemon's report runs on the daemon's node every few minutes, so it keeps each slot's cargo runner current.
      if (!d.session) refreshSlotCargoConfigs(d.root);
      d.write(`${JSON.stringify(slotsReport(boundedReads(d, d.session ? LIST_JUDGE_MS : REPORT_JUDGE_MS)))}\n`);
      return 0;
    }
    if (cmd === 'list') {
      d = boundedReads(d, LIST_JUDGE_MS);
      const st = readSlotLine(d.root);
      if (!st.slots.length) d.write(`no ffu slots yet in ${fwd(slotsBase(d.root))} (max ${d.max})\n`);
      // w5912: the last use slotFree and the portal's report read (slotLastUsed), not only the stamp a take wrote in slots.json.
      const c = contention(d, st, false);
      const judged = new Map(st.slots.map((s) => [s, judgeSlot(d, s, c)] as const));
      const refusedTo = freeSlotWaits(d, st, st.slots.filter((s) => !s.holder && judged.get(s)!.free && !overSlotCount(s.id, d.max)));
      for (const s of st.slots) {
        const used = slotLastUsed(d, s);
        const held = refusedTo.get(s.id);
        const over = overSlotCount(s.id, d.max) ? countBars(s, st.slots, d.max) : undefined;
        d.write(`${s.id}\t${s.branch ?? '(origin/main)'}\t${used ? new Date(used).toISOString() : '-'}\t${judged.get(s)!.why}${held ? `; ${held.why}` : ''}${over ? `; ${over}` : ''}\n`);
      }
      if (st.slots.length) d.write(`count\t${d.max}\tthis computer's slot count (machine_settings ffuBuildSlots, w10899)\n`);
      // w7548: the workers in line for a slot, the oldest first.
      for (const w of lineOf(d, st)) d.write(`waiting\t${w.session}\t${w.since}\tlast asked ${w.seen}${w.branch ? ` for ${w.branch}` : ''}\n`);
      for (const r of st.rescues ?? []) d.write(`rescue\t${r.branch}\t${r.at}\t${r.holder}'s work from ${r.slot}${r.pushed ? `, pushed to origin${r.pushedAs ? ` as ${r.pushedAs}` : ''}` : `, in the shared clone only${r.pushError ? ` (${r.refused ? 'refused for good, not tried again' : 'push failed'}: ${r.pushError})` : ''}`}${r.leftOut?.length ? `; left out, on the local branch only: ${leftOutText(r.leftOut)}` : ''}\n`);
      return 0;
    }
    if (cmd === 'sweep' && opts.has('--over-count')) {
      retireSavedSlots(d);
      return 0;
    }
    if (cmd === 'sweep') {
      const ids = sweepSlots(d);
      stopCacheServers(d, ids);
      d.say(ids.length ? `ffu-slot: freed ${ids.join(', ')}; their targets stay warm\n` : 'ffu-slot: no slot to free\n');
      return 0;
    }
    d.say(USAGE);
    return 2;
  } catch (e) {
    d.say(`ffu-slot: ${(e as Error).message}\n`);
    // w5616 (review w7766 2): the daemon's one-try take, refused only by a busy lock, tries again within the worker's wait.
    if (e instanceof LockBusy && process.env[FFU_SLOT_LEASE_VAR] === 'run') return FFU_BROKER_LOCK_BUSY;
    return e instanceof NoFreeSlot || e instanceof SlotLineKept ? 4 : 3;
  }
}

/**
 * The environment of ffu-slot's own git calls (w5991): no hooks but on a push. server/safeGit.ts points core.hooksPath at
 * git-lfs's hooks; their post-checkout and post-commit start `sh` on every checkout and commit (seconds each on a busy
 * Windows machine) to do git-lfs locking, which ffu has none of, and ffu-slot never merges. A push keeps them: pre-push
 * uploads LFS objects, should the rescue branch ever carry any. A core.hooksPath naming a regular file runs no hook
 * (safeGit.test.ts), and this file is FF Factory's code, which no worker writes. Caller entries come after safeGit's fixed
 * keys and win.
 *
 * w10397: and no automatic maintenance. Git for Windows cannot put it in the background (git's daemonize() is not built there),
 * so a fetch that started one repacked the shared clone under the slots' lock; the daemon runs it (machine/ffuRepoUpkeep.ts).
 * A call to GitHub never waits for a login and gives up on a stalled transfer.
 */
export function slotGitEnv(args: string[], env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const add: [string, string][] = [];
  if (args[splitGlobal(args).sub] !== 'push') add.push(['core.hooksPath', import.meta.filename], ['maintenance.auto', 'false']);
  if (talksToOrigin(args)) add.push(['credential.interactive', 'never'], ['http.lowSpeedLimit', '1000'], ['http.lowSpeedTime', '30']);
  const n = Number(env.GIT_CONFIG_COUNT ?? 0) || 0;
  const out: NodeJS.ProcessEnv = { ...env, ...NO_GIT_REWRITES, ...(talksToOrigin(args) ? NO_PROMPT : {}), GIT_CONFIG_COUNT: String(n + add.length) };
  add.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${n + i}`] = k;
    out[`GIT_CONFIG_VALUE_${n + i}`] = v;
  });
  return out;
}

/** w10397: a GitHub call with no login that works fails at once: nobody answers a prompt here (as machine/moveRescue.ts). */
const NO_PROMPT: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never', GIT_ASKPASS: '', SSH_ASKPASS: '' };

/**
 * w8544: run machine/ffuSlotTakeSweep.ts on a slot just taken, as its own process with a time limit (a slow disk delays the
 * take by at most TAKE_SWEEP_TIMEOUT_MS, then the take goes on); realFfuSlotDeps calls it only in mode warn or on. What it printed
 * goes to the taker on stderr; stdout is the take's environment and is never written here.
 */
export function runTakeSweep(root: string, id: string, env: NodeJS.ProcessEnv = process.env, from?: TakeSweepFrom): string | undefined {
  const script = path.join(path.dirname(import.meta.filename), 'ffuSlotTakeSweep.ts');
  const mode = liveTakeSweepMode(root, env);
  if (mode === 'off') return undefined; // the daemon's file says off: reaches agents started before the flip
  if (!fs.existsSync(script)) return undefined;
  const stamp = () => new Date().toISOString();
  const whose = from ? ` (from ${from.holder ?? 'nobody'}, cargo home ${from.homeChanged ? 'changed' : 'same'})` : '';
  if (!fs.existsSync(slotTarget(root, id))) {
    appendTakeSweepLog(root, `${stamp()} ffu-slot take sweep (w8544): ${id} no target yet, nothing to sweep${whose}`);
    return undefined; // no process started
  }
  // TAKE_SWEEP_TIMEOUT_MS (on) and TAKE_SWEEP_WARN_TIMEOUT_MS (warn), as numbers here. Warn, which goes everywhere on deploy,
  // gets 45 s: agents run a take inside a 2 min tool call (or `--wait 9` inside 10 min), and a take killed there has claimed
  // the slot without giving its environment. A warn line that says "stopped at its 45 s limit" is a measurement too.
  const limit = mode === 'on' ? 120_000 : 45_000;
  const args = [...process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), script, root, id, ...(from ? [from.holder ?? '', from.homeChanged ? 'changed' : 'same'] : [])];
  const r = spawnSync(process.execPath, args, { env, encoding: 'utf8', windowsHide: true, timeout: limit, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 1024 * 1024 });
  // The slow and failed sweeps are logged here too: the script writes its own line only when it finishes.
  if (r.error && (r.error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
    const line = `ffu-slot take sweep (w8544): ${id} stopped at its ${limit / 1000} s limit${whose}; the take goes on`;
    appendTakeSweepLog(root, `${stamp()} ${line}`);
    return line;
  }
  const out = `${r.stderr ?? ''}`.trim();
  if (r.status === 0 && out) return out;
  const line = `ffu-slot take sweep (w8544): ${id} ended ${r.status ?? r.signal ?? r.error?.message}${whose}${out ? `: ${out.slice(0, 400)}` : ''}`;
  appendTakeSweepLog(root, `${stamp()} ${line}`);
  return line;
}

/** w8544: who had a slot before a take that changed hands, and whether the new holder's CARGO_HOME differs (for the log). */
export interface TakeSweepFrom {
  holder?: string;
  homeChanged: boolean;
}

export const TAKE_SWEEP_LOG_FILE = 'take-sweep.log';
const TAKE_SWEEP_LOG_MAX = 1024 * 1024;

/** One line in <root>/ffu-sandboxes/take-sweep.log, halved past 1 MB; never throws (the log is a measurement). */
export function appendTakeSweepLog(root: string, line: string): void {
  try {
    const file = path.join(slotsBase(root), TAKE_SWEEP_LOG_FILE);
    const size = fs.existsSync(file) ? fs.statSync(file).size : 0;
    if (size > TAKE_SWEEP_LOG_MAX) {
      const text = fs.readFileSync(file, 'utf8');
      fs.writeFileSync(file, text.slice(text.indexOf('\n', text.length / 2) + 1));
    }
    fs.appendFileSync(file, `${line}\n`);
  } catch {
    // never a reason to fail a take
  }
}

export type TakeSweepModeName = 'off' | 'warn' | 'on';
/** A mode as written (daemon.json, the env var, the file): warn or off without regard to case, anything else on (w9594). */
export const takeSweepModeText = (v: unknown): TakeSweepModeName => {
  const s = typeof v === 'string' ? v.trim().toLowerCase() : '';
  return s === 'warn' || s === 'off' ? s : 'on';
};
/**
 * w8544: the file the daemon writes at start with the mode daemon.json gives (machine/ffuSlotTakeSweep.ts writeTakeSweepFile).
 * An agent's environment is fixed when its host starts and hosts outlive a daemon restart, so FF_FFU_TAKE_SWEEP alone kept a
 * running agent on "on" after daemon.json went back to off; every take reads this first (as w7100's checkout-pin.json).
 */
export const takeSweepFile = (root: string) => path.join(root, 'ffu-take-sweep.json');
export function liveTakeSweepMode(root: string, env: NodeJS.ProcessEnv = process.env): TakeSweepModeName {
  try {
    return takeSweepModeText((JSON.parse(fs.readFileSync(takeSweepFile(root), 'utf8')) as { mode?: unknown }).mode);
  } catch {
    return takeSweepModeText(env.FF_FFU_TAKE_SWEEP);
  }
}

/** w11648: whether this Mac's memory pressure reads normal now (server/system.ts parsePressure). */
const pressureNormal = (): boolean => {
  // sync-ok: a take, a sweep or a list, each a process of its own (runFfuSlotBrokered, readFfuSlotsReport)
  const r = spawnSync('/usr/sbin/sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { encoding: 'utf8', timeout: 5000 });
  return r.status === 0 && r.stdout.trim() === '1';
};

export function realFfuSlotDeps(env: NodeJS.ProcessEnv = process.env): FfuSlotDeps {
  const readFacts = () => {
    try {
      if (!env.FF_CLEANUP_FACTS) return undefined;
      const f = JSON.parse(fs.readFileSync(env.FF_CLEANUP_FACTS, 'utf8')) as CleanupFacts;
      if (f.steadyFfu && process.platform === 'darwin' && !pressureNormal()) delete f.steadyFfu; // w11648: the file is up to 30 s old
      const at = env.FF_WORKER_ROOT || f.root;
      return at ? withSetAsides(f, slotsBase(at), Date.now()) : f;
    } catch {
      return undefined;
    }
  };
  const facts = readFacts();
  const root = env.FF_WORKER_ROOT || facts?.root || '';
  if (!root) throw new Error('FF_WORKER_ROOT is not set: run it from a worker of FF Factory');
  return {
    root,
    session: env.FF_SESSION_ID ?? '',
    ...(env.FF_DAEMON_SCOPE ? { scope: env.FF_DAEMON_SCOPE } : {}),
    cargoHome: workerCargoHome(root, env, '').home, // the home folder only names a seed's source, which take does not need
    max: liveFfuSlotMax(root, env), // w10899: the daemon's file first, so a new count reaches a running agent
    readMax: () => liveFfuSlotMax(root, env),
    facts,
    ...(env[MEDIUM_AGENT_VAR] ? { medium: env[MEDIUM_AGENT_VAR] } : {}),
    ...(env[FFU_SLOT_LEASE_VAR] === 'on' || env[FFU_SLOT_LEASE_VAR] === 'run' ? { lease: true } : {}),
    ...(env[FFU_CACHE_SHARE_VAR] === 'on' ? { share: true } : env[FFU_CACHE_SHARE_VAR] === 'cargo' ? { shareCargo: true } : {}),
    keptCargoHome: env.CARGO_HOME?.trim() ? path.resolve(env.CARGO_HOME.trim()) : path.join(os.homedir(), '.cargo'),
    pinMode: liveCheckoutPinMode(root, env), // w7100: the daemon's file first, so a flip back to warn reaches a running agent
    readPinMode: () => liveCheckoutPinMode(root, env),
    rust: { bin: env.FF_PINNED_RUST_BIN || undefined, why: env.FF_PINNED_RUST_WHY || undefined, home: env.RUSTUP_HOME || undefined, before: env.FF_RUSTUP_HOME_BEFORE || undefined },
    cache: { env: sharedCacheEnv(root, slotCacheEnv(env)) },
    identity: rescueIdentity(env),
    readFacts,
    // w8544: only where FF Factory set the mode (the daemon sets it for its agents and brokered takes): a hand-run take and the tests sweep nothing.
    ...(['warn', 'on'].includes(env.FF_FFU_TAKE_SWEEP?.trim().toLowerCase() ?? '') ? { takeSweep: (id: string, from?: TakeSweepFrom) => runTakeSweep(root, id, env, from) } : {}),
    // w8726: as the take sweep: only where FF Factory set the mode. The daemon's file is read at each look, so a flip reaches a wait.
    ...(['warn', 'on'].includes(env[ADMISSION_VAR]?.trim().toLowerCase() ?? '') ? { admission: { mode: () => liveAdmissionMode(root, env), canAsk: env[FFU_SLOT_LEASE_VAR] !== 'run' && rpcAvailable(env) } } : {}),
    now: () => Date.now(),
    refusalFreshMs: REFUSAL_FRESH_MS,
    git: (args, cwd, extra, limitMs) => {
      const r = gitSpawnSync(limitDownload(args), { cwd, env: slotGitEnv(args, extra ? { ...process.env, ...extra } : process.env), encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024, timeout: Math.min(limitMs ?? Infinity, talksToOrigin(args) ? NET_GIT_LIMIT_MS : 20 * 60_000) });
      return { code: r.status ?? (r.error ? 127 : 1), out: r.stdout ?? '', err: r.stderr ?? (r.error ? r.error.message : '') };
    },
    freeGB: (dir) => {
      try {
        const s = fs.statfsSync(dir);
        return (s.bavail * s.bsize) / 1024 ** 3;
      } catch {
        return undefined;
      }
    },
    write: (s) => void process.stdout.write(s),
    say: (s) => void process.stderr.write(s),
    sleep: (ms) => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
    procs: (limitMs) => listCommandLinesSync(process.platform, limitMs),
    pausedBuild: (session) => !!readQuietFile(root)?.paused.some((p) => p.session === session),
    timedTicket: (session) => queueTickets(benchLockDir(root), pidAlive).find((t) => t.mode === 'exclusive' && !t.revoked && t.session === session)?.what,
    partialView: () => cmdlinePartialView(),
  };
}

/**
 * w8597: every running process's command line, or undefined when they cannot be read (an empty answer counts as unread: this
 * process is always in a real list). Windows: Win32_Process (a Low worker sees the other workers' builds, measured on
 * LothDesktop 2026-12-06: their rustc and sccache with the slot's target in --out-dir); macOS and Linux: ps.
 */
export function listCommandLinesSync(platform: NodeJS.Platform = process.platform, limitMs = 20_000): string[] | undefined {
  try {
    const timeout = Math.min(limitMs, 20_000);
    const r = platform === 'win32'
      ? spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '@(Get-CimInstance Win32_Process -Property CommandLine | ForEach-Object { [string]$_.CommandLine }) -join "`n"'], { encoding: 'utf8', windowsHide: true, timeout, maxBuffer: 64 * 1024 * 1024 })
      : spawnSync('ps', ['-axww', '-o', 'command='], { encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 });
    if (r.status !== 0 || !r.stdout) return undefined;
    const lines = r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    return lines.length ? lines : undefined;
  } catch {
    return undefined;
  }
}

/** Write the ffu-slot shims (sh for Git Bash and macOS/Linux, .cmd for PowerShell) beside ff-leftovers. */
export function installFfuSlotShim(bin: string, factsFile: string, max: number, node = process.execPath, nodeArgs = process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), script = import.meta.filename): void {
  const qq = (s: string) => `"${s.replace(/(["$`\\])/g, '\\$1')}"`;
  fs.mkdirSync(bin, { recursive: true });
  const sh = path.join(bin, 'ffu-slot');
  fs.writeFileSync(
    `${sh}.tmp`,
    `#!/bin/sh\n# FF Factory: ffu sandboxes with warm cargo targets (machine/ffuSlots.ts, w3764). Written by the machine daemon at start.\nFF_CLEANUP_FACTS="\${FF_CLEANUP_FACTS:-${fwd(factsFile).replace(/(["$`\\])/g, '\\$1')}}"\nFF_FFU_SLOTS_MAX=${max}\nexport FF_CLEANUP_FACTS FF_FFU_SLOTS_MAX\nexec ${[fwd(node), ...nodeArgs, fwd(script)].map(qq).join(' ')} "$@"\n`,
  );
  fs.chmodSync(`${sh}.tmp`, 0o755);
  fs.renameSync(`${sh}.tmp`, sh);
  fs.writeFileSync(`${sh}.cmd`, `@echo off\r\nrem FF Factory: ffu sandboxes (machine/ffuSlots.ts).\r\nif not defined FF_CLEANUP_FACTS set "FF_CLEANUP_FACTS=${factsFile}"\r\nset "FF_FFU_SLOTS_MAX=${max}"\r\n${[node, ...nodeArgs, script].map((s) => `"${s}"`).join(' ')} %*\r\n`);
}

/**
 * The daemon's ffu slot report (w5912): `ffu-slot list --json` run as its own process, so the git reads slotFree makes never
 * hold the daemon's event loop, with each target's size as the last clean-up pass measured it (`sizes`, never a du here).
 * Undefined when no slot was made here yet, or the run failed (said in `log`).
 */
export async function readFfuSlotsReport(o: { root: string; factsFile: string; max: number; sizes?: ReadonlyMap<string, { bytes: number; at: string }>; log?: (s: string) => void; script?: string }): Promise<FfuSlotsReport | undefined> {
  if (!(await fs.promises.access(stateFile(o.root)).then(() => true, () => false))) return undefined;
  const env = { ...projectEnv(), FF_WORKER_ROOT: o.root, FF_CLEANUP_FACTS: o.factsFile, FF_FFU_SLOTS_MAX: String(o.max), FF_SESSION_ID: '' };
  const args = [...process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), o.script ?? import.meta.filename, 'list', '--json'];
  return new Promise((resolve) => {
    // w6639: started from the spawn thread (its start held BEAST's daemon loop 16.4 s, 2026-11-28 01:08Z).
    execFileOffThread(process.execPath, args, { env, timeout: REPORT_KILL_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        o.log?.(`ffu slots: list --json failed: ${(stderr || err.message).trim().slice(0, 200)}`);
        return resolve(undefined);
      }
      try {
        const r = JSON.parse(stdout) as FfuSlotsReport;
        for (const s of r.slots) {
          const z = o.sizes?.get(s.id);
          if (z && !(s.sizedAt && s.sizedAt > z.at)) Object.assign(s, { targetBytes: z.bytes, sizedAt: z.at });
        }
        resolve(r);
      } catch (e) {
        o.log?.(`ffu slots: list --json printed no report: ${(e as Error).message}`);
        resolve(undefined);
      }
    });
  });
}

/**
 * w6484: `ffu-slot sweep` for the daemon (machine/ffuSlotAutoSweep.ts), as its own process like readFfuSlotsReport, with no
 * session of its own (so every holder is another's, and it frees only holders that no longer run): what it printed and
 * whether it exited 0. The 2026-11-27 BEAST sweep with a rescue took about 5 s (measured). It is not killed on a timer
 * (review of #1500): killed inside the lock it would leave the lock held for LOCK_STALE_MS and its git running in the
 * checkout. It ends by itself instead: its wait for the lock stops at LOCK_WAIT_MS and each git call at its own 20 min
 * timeout, and FfuSlotAutoSweep starts no second sweep while one runs. `timeoutMs` is for tests.
 */
/** No kill timer on the daemon's sweep (0: never killed), for the reason above; a test holds it so. */
export const FFU_SLOT_SWEEP_KILL_MS = 0;

export function runFfuSlotSweep(o: { root: string; factsFile: string; max: number; script?: string; timeoutMs?: number; checkoutPin?: CheckoutPinMode; overCount?: boolean }): Promise<{ ok: boolean; out: string }> {
  const env: NodeJS.ProcessEnv = { ...projectEnv(), FF_WORKER_ROOT: o.root, FF_CLEANUP_FACTS: o.factsFile, FF_FFU_SLOTS_MAX: String(o.max), FF_SESSION_ID: '', [CHECKOUT_PIN_VAR]: o.checkoutPin ?? 'warn' };
  // w8105: none of the compile cache's either: the sweep is the daemon's, unfenced, and its stop of a freed slot's server would run
  // FF_SCCACHE, the worker root's tools/ copy a fenced worker may swap (the take that comes next stops one it finds anyway)
  for (const k of Object.keys(env)) if (/^FF_SCCACHE|^FF_COMPILE_CACHE_/i.test(k)) delete env[k];
  const args = [...process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), o.script ?? import.meta.filename, 'sweep', ...(o.overCount ? ['--over-count'] : [])];
  return new Promise((resolve) => {
    // w6639: from the spawn thread, as readFfuSlotsReport.
    execFileOffThread(process.execPath, args, { env, timeout: o.timeoutMs ?? FFU_SLOT_SWEEP_KILL_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout ?? ''}${stderr ?? ''}`;
      resolve({ ok: !err, out: err && !out.trim() ? err.message : out });
    });
  });
}

// ---------------------------------------------------------------- w5616: the lease, run by the daemon (daemon.json ffuSlotLease)

/** The longest `take --wait` the daemon runs for a worker, in minutes. */
export const FFU_BROKER_MAX_WAIT_MIN = 240;
/** How long past its wait a worker waits for the daemon's answer to a take, release or sweep (a cold slot's fetch and checkout, a rescue's push). */
export const FFU_BROKER_SLACK_MS = 45 * 60_000;

/**
 * Review w7796 2: the run's own limit (ms), which the daemon sets a minute past its own (FFU_RUN_LIMIT_MARGIN_MS), so the
 * daemon's kill comes first and this one only when the daemon is gone. `detached` puts the run in a session of its own, so
 * a Mac daemon restart (launchd ends the job's process group) leaves it running, and the daemon's timer died with the daemon.
 */
export const FFU_RUN_LIMIT_VAR = 'FF_FFU_SLOT_RUN_LIMIT_MS';
export const FFU_RUN_LIMIT_MARGIN_MS = 60_000;

/**
 * The watchdog's script ($1 seconds, $2 the run's pid, which leads its group). `kill -KILL "-<pgid>"`, never with `--` or
 * `-s`: Linux's /bin/sh is dash, whose kill answers "Illegal number" to `kill -KILL -- -<pgid>` and left the group running
 * (PR #1883's Linux CI), and bash's kill refuses `-s KILL -<pgid>`. This form kills the group in dash, bash, zsh and
 * macOS's sh; the lease test runs it under each shell present. Review w7801 1: the `sleep` is the shell's own child, so a
 * TERM (a run that ends sends one) ends it too through the trap, and no `sleep` outlives its run for the whole limit. The
 * kill fires only when the sleep ran its course (`wait` answers 0). w8999: the trap ends the sleep with KILL, not TERM.
 * dash's forked child keeps dash's own TERM handler from the fork until it resets its traps (forkchild, then FORKRESET,
 * dash 0.5.12 jobs.c and trap.c); a TERM landing in that gap is only noted, then lost at the exec, and `sleep` ran its
 * whole limit. A run that ends within milliseconds sends its TERM right as dash forks the sleep: about 1 in 130 left one
 * on biscuit (12 of 1,600), and the w5616 end-to-end test failed now and then on CI and on m5. KILL cannot be caught.
 */
export const RUN_WATCHDOG_SCRIPT = `trap 'kill -KILL "$!" 2>/dev/null; exit 0' TERM; sleep "$1" & s=$!; wait "$s" && kill -KILL "-$2"`;

/**
 * Review w7796 2: under FFU_SLOT_LEASE_VAR "run" on a Mac or Linux, a watchdog in the run's own process group: past
 * FFU_RUN_LIMIT_VAR it kills the whole group (the run, the git it started and itself). A timer in the run could not do it:
 * ffuSlotMain is synchronous and holds the loop for the whole run. The run leads its group (runFfuSlotBrokered starts it
 * detached), and the watchdog keeps the group's id from being reused while it waits; a run that ends sends its watchdog
 * TERM, which ends the watchdog's sleep too (review w7801 1).
 * Windows has no process group here (the run is not detached there): nothing is armed. Answers the watchdog's pid, or 0.
 */
export function armRunWatchdog(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): number {
  const ms = Number(env[FFU_RUN_LIMIT_VAR]);
  if (platform === 'win32' || env[FFU_SLOT_LEASE_VAR] !== 'run' || !(ms > 0)) return 0;
  try {
    // Not detached: the watchdog stays in the run's group, so the daemon's own kill of the group ends it too.
    const w = spawn('/bin/sh', ['-c', RUN_WATCHDOG_SCRIPT, 'ffu-slot-watchdog', String(ms / 1000), String(process.pid)], { stdio: 'ignore' });
    w.on('error', () => undefined);
    w.unref();
    process.on('exit', () => {
      try {
        // TERM, not KILL: the script's trap ends its own sleep (review w7801 1); a KILL left it orphaned for the limit.
        w.kill('SIGTERM');
      } catch {
        // gone already
      }
    });
    return w.pid ?? 0;
  } catch {
    return 0;
  }
}
const BROKER_NAME = /^[A-Za-z0-9._/-]+$/;

/**
 * The `ffu/slot` call's body as the CLI's argv for the daemon's run (runFfuSlotBrokered), or an Error saying what is wrong:
 * only take (branch, base, wait), release (branch or slot) and sweep, each value checked, nothing else passed on, so a worker
 * cannot hand the daemon's run a flag or a path of its own.
 */
export function brokeredSlotArgs(b: Record<string, unknown>): string[] {
  const takes: Record<string, string[]> = { take: ['branch', 'base', 'wait'], release: ['branch', 'slot'], leave: [], sweep: [] };
  const cmd = typeof b.cmd === 'string' && Object.hasOwn(takes, b.cmd) ? b.cmd : undefined;
  if (!cmd) throw new Error(`cmd is take, release, leave or sweep, not ${JSON.stringify(b.cmd)}`);
  for (const k of Object.keys(b)) if (k !== 'cmd' && !takes[cmd].includes(k)) throw new Error(`${cmd} takes no ${k}`);
  const argv = [cmd];
  for (const k of ['branch', 'base'] as const) {
    const v = b[k];
    if (v === undefined) continue;
    if (typeof v !== 'string' || !BROKER_NAME.test(v) || v.startsWith('-') || v.includes('..') || v.length > 200) throw new Error(`not a branch name: ${JSON.stringify(v)}`);
    argv.push(`--${k}`, v);
  }
  if (b.slot !== undefined) {
    if (typeof b.slot !== 'string' || !/^slot\d{1,3}$/.test(b.slot)) throw new Error(`not a slot: ${JSON.stringify(b.slot)}`);
    argv.push('--slot', b.slot);
  }
  if (b.wait !== undefined) {
    if (typeof b.wait !== 'number' || !Number.isInteger(b.wait) || b.wait < 0 || b.wait > FFU_BROKER_MAX_WAIT_MIN) throw new Error(`wait is whole minutes from 0 to ${FFU_BROKER_MAX_WAIT_MIN}, not ${JSON.stringify(b.wait)}`);
    if (b.wait > 0) argv.push('--wait', String(b.wait));
  }
  return argv;
}

/** What the daemon's run answers: the CLI's exit code, the slot a take gave, and what it said (stderr), for the worker to print. */
export interface BrokeredAnswer {
  code: number;
  slot?: string;
  say: string;
}

/** The slot `take`'s lines name (envLines' `export FFU_SLOT='slotN'`). */
export const slotOfEnvLines = (out: string) => /^export FFU_SLOT='(slot\d+)'$/m.exec(out)?.[1];

/**
 * w5616: the daemon runs `argv` (brokeredSlotArgs, never with --wait: brokeredTake waits) for `session`, as its own process
 * like runFfuSlotSweep, with FFU_SLOT_LEASE_VAR "run" so that run never asks the daemon again. Nothing of the daemon's own
 * environment that would make it a Medium agent, a pinned Rust's lines, a compile cache's sccache or an rpc client goes in. Never rejects.
 * Review w7766 1: past `timeoutMs` its whole tree is killed (`killTree`: a git it runs, whose own timer died with it, goes
 * too), so no orphan writes the shared clone after the lock's dead-pid rule passes the lock on. A caller that hangs up does
 * not kill it (brokeredTake stops asking and gives back what it took).
 */
export function runFfuSlotBrokered(o: { root: string; factsFile: string; max: number; session: string; scope?: string; argv: string[]; checkoutPin?: CheckoutPinMode; share?: boolean; shareCargo?: boolean; script?: string; timeoutMs?: number; runLimitMs?: number; killTree?: (pid: number) => Promise<void> }): Promise<BrokeredAnswer> {
  const env: NodeJS.ProcessEnv = { ...projectEnv(), FF_WORKER_ROOT: o.root, FF_CLEANUP_FACTS: o.factsFile, FF_FFU_SLOTS_MAX: String(o.max), FF_SESSION_ID: o.session, [CHECKOUT_PIN_VAR]: o.checkoutPin ?? 'warn', [FFU_SLOT_LEASE_VAR]: 'run' };
  if (o.scope) env.FF_DAEMON_SCOPE = o.scope;
  else delete env.FF_DAEMON_SCOPE;
  // Review w7796 2: the run's own limit (armRunWatchdog), a minute past the daemon's, for when the daemon is gone.
  delete env[FFU_RUN_LIMIT_VAR];
  const runLimit = o.runLimitMs ?? (o.timeoutMs ? o.timeoutMs + FFU_RUN_LIMIT_MARGIN_MS : 0);
  if (runLimit > 0) env[FFU_RUN_LIMIT_VAR] = String(runLimit);
  for (const k of [MEDIUM_AGENT_VAR, RPC_ENV, TOKEN_ENV, 'FF_PINNED_RUST_BIN', 'FF_PINNED_RUST_WHY']) delete env[k];
  // w7864: and none of the compile cache's (FF_SCCACHE, FF_SCCACHE_PORT, FF_SCCACHE_SLOT_PORTS, FF_COMPILE_CACHE_*, whatever daemon.json's
  // env set): `take` would start an sccache server from them, and the daemon's own are not for a take it runs for an agent.
  for (const k of Object.keys(env)) if (/^FF_SCCACHE|^FF_COMPILE_CACHE_/i.test(k)) delete env[k];
  // w8814/w9593: the mode itself the run does need: it records the slot's cargo home (on & cargo) and sets a released slot's target aside (on only)
  delete env[FFU_CACHE_SHARE_VAR];
  if (o.share) env[FFU_CACHE_SHARE_VAR] = 'on';
  else if (o.shareCargo) env[FFU_CACHE_SHARE_VAR] = 'cargo';
  const args = [...process.execArgv.filter((a) => /strip-types|transform-types/.test(a)), o.script ?? import.meta.filename, ...o.argv];
  return new Promise((resolve) => {
    let pid = 0;
    let killed = false;
    const limit = o.timeoutMs
      ? setTimeout(() => {
          killed = true;
          if (pid) void (o.killTree ?? killProcessTree)(pid).catch(() => undefined);
        }, o.timeoutMs)
      : undefined;
    // Its own process group on a Mac or Linux, so killProcessTree ends the git it runs with it (review w7766 1).
    execFileOffThread(process.execPath, args, { env, windowsHide: true, maxBuffer: 1024 * 1024, ...(process.platform === 'win32' ? {} : { detached: true }), onPid: (p) => {
      pid = p;
      if (killed) void (o.killTree ?? killProcessTree)(p).catch(() => undefined);
    } }, (err, stdout, stderr) => {
      clearTimeout(limit);
      // A run that ended 0 as its limit fired finished (review w7786 6): its slot is the worker's, not lost to a 3.
      const stopped = killed && !!err;
      const code = !err ? 0 : killed ? 3 : typeof (err as { code?: unknown }).code === 'number' ? ((err as { code: number }).code) : 3;
      const ended = stopped ? `ffu-slot: stopped after its ${Math.round((o.timeoutMs ?? 0) / 60_000)} min limit, with what it started (w5616)` : '';
      const say = [`${stderr ?? ''}`.trim(), ended].filter(Boolean).join('\n') || (err ? `ffu-slot: ${err.message}` : '');
      resolve({ code, ...(code === 0 && o.argv[0] === 'take' ? { slot: slotOfEnvLines(stdout ?? '') } : {}), say: say ? `${say}\n` : '' });
    });
  });
}

/**
 * The process and everything it started, killed: `taskkill /T /F` on Windows; elsewhere its process group (runFfuSlotBrokered
 * starts it detached, so it leads one, and the git it runs is in it), then the process itself. No process listing: hostWatch's
 * killTree lists through the Unity reaper, which left a run's own child running on macOS, and a fenced worker may not run ps.
 * Never throws.
 */
export async function killProcessTree(pid: number, platform: NodeJS.Platform = process.platform, exec: typeof execFileOffThread = execFileOffThread): Promise<void> {
  if (platform === 'win32') {
    // Off the daemon's loop, as every program this file starts (w6639).
    const tk = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    await new Promise<void>((ok) => {
      try {
        exec(tk, ['/PID', String(pid), '/T', '/F'], { timeout: 30_000, windowsHide: true }, () => ok());
      } catch {
        ok();
      }
    });
    return;
  }
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, 'SIGKILL');
    } catch {
      // not a group leader, or gone already
    }
  }
}

/** The one-try take's exit code when only a busy lock refused it (ffuSlotMain under FFU_SLOT_LEASE_VAR "run"); the worker sees 3. */
export const FFU_BROKER_LOCK_BUSY = 5;

/**
 * w5616 (review w7766 1, 2): a `take --wait` the daemon runs for a worker. The waiting is here, not in one long run: each
 * look is a one-try take (`once`, a short run marked as the daemon's only while it runs), every WAIT_POLL_MS, until a slot,
 * a refusal that waiting cannot change, or the wait's end, as takeSlotWaiting looks. The place in line is the session's
 * (slots.json waiters, seen at each look), so it is kept between runs. A caller that hangs up (`signal`) ends the waiting at
 * once; a look already running finishes (never killed inside the lock), and a slot it took is given back (`release` of that
 * slot alone, and only if the session did not hold it before the look: review w7786 1), so a dropped take holds nothing new.
 */
export async function brokeredTake(o: { argv: string[]; waitMin: number; signal?: AbortSignal; once: (argv: string[]) => Promise<BrokeredAnswer>; release: (slot: string) => Promise<BrokeredAnswer>; held?: () => string[] | Promise<string[]>; sleep: (ms: number, signal?: AbortSignal) => Promise<void>; now: () => number; since?: () => string | undefined | Promise<string | undefined> }): Promise<BrokeredAnswer> {
  const until = o.now() + o.waitMin * 60_000;
  const said: string[] = [];
  // Review w7786 3: what a look says besides its refusal (a rescue notice, which tellRescues then marks told) is said, once.
  const seen = new Set<string>();
  const fresh = (lines: string[]) => lines.filter((l) => l.trim() && !seen.has(l) && seen.add(l)).map((l) => `${l}\n`).join('');
  let toldWait = false;
  let toldMove = false;
  for (;;) {
    // Review w7786 1: the slots the session held before this look; a take may answer one of them ("or keep the one held").
    const before = (await o.held?.()) ?? [];
    const a = await o.once(o.argv);
    const again = (a.code === 4 || a.code === FFU_BROKER_LOCK_BUSY) && o.waitMin > 0 && !a.say.includes(LINE_KEPT) && !o.signal?.aborted && o.now() + WAIT_POLL_MS <= until;
    const lines = a.say.split('\n');
    if (!again) {
      const rest = fresh(lines);
      if (a.code === 0 && a.slot && o.signal?.aborted) {
        if (before.includes(a.slot)) return { code: 0, slot: a.slot, say: [...said, rest, `ffu-slot: the worker that asked hung up; ${a.slot} stays its own, as it held it before this take (w5616)\n`].join('') };
        // Only the slot this look took: a plain release gives back every slot the session holds (review w7786 1).
        const r = await o.release(a.slot);
        // Review w7796 1: a release can be refused (a slot a sweep freed from this session comes back with its changes, and
        // releaseSlot keeps uncommitted work): the slot then stays the worker's, answered 0 and seeded, as one held before.
        if (r.code) return { code: 0, slot: a.slot, say: [...said, rest, `ffu-slot: the worker that asked hung up; ${a.slot} stays its own, as its release was refused (${r.say.trim().replace(/^ffu-slot: /, '')}) (w5616)\n`].join('') };
        return { code: 3, say: [...said, rest, `ffu-slot: the worker that asked hung up; ${a.slot} is given back (w5616)\n`].join('') };
      }
      const hungUp = o.signal?.aborted && a.code ? 'ffu-slot: stopped waiting: the worker that asked hung up (w5616)\n' : '';
      return { code: a.code === FFU_BROKER_LOCK_BUSY ? 3 : a.code, ...(a.slot ? { slot: a.slot } : {}), say: [...said, rest, hungUp].join('') };
    }
    // A refused look's last line is its refusal (ffuSlotMain's catch); the lines before it are notices.
    const told = lines.filter((l) => l.trim());
    const refusal = told.pop() ?? '';
    if (!toldWait) {
      toldWait = true;
      said.push(`ffu-slot: no slot is free; waiting up to ${o.waitMin} min for one (${refusal.trim().replace(/^ffu-slot: /, '').replace(/\. Wait for one:.*$/s, '')})\n`);
    }
    said.push(fresh(told));
    // w7581, as takeSlotWaiting says it: a long waiter can be moved to a computer with a free slot, between turns only.
    const since = toldMove ? undefined : Date.parse((await o.since?.()) ?? '');
    if (since && o.now() - since >= FFU_MOVE_AFTER_MS) {
      toldMove = true;
      said.push(`ffu-slot: you have waited ${Math.round((o.now() - since) / 60_000)} min in line here; FF Factory can move you to a computer with a free ffu slot, but only while you are between turns. Commit and push your branch, start this wait again in the background and end your turn (or end your turn with a wake_me check-in instead): your place in line here is kept meanwhile (w7581)\n`);
    }
    await o.sleep(WAIT_POLL_MS, o.signal);
    if (o.signal?.aborted) return { code: a.code === FFU_BROKER_LOCK_BUSY ? 3 : a.code, say: [...said, 'ffu-slot: stopped waiting: the worker that asked hung up (w5616)\n'].join('') };
  }
}

/** An abortable sleep for brokeredTake: a caller that hangs up ends it at once. */
export const abortableSleep = (ms: number, signal?: AbortSignal) =>
  new Promise<void>((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done() {
      clearTimeout(t);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });

/** Whether this run asks the daemon: a sandbox worker's take, release or sweep under the lease ("on"), never a Medium agent's. */
export function brokerWanted(argv: string[], env: NodeJS.ProcessEnv, d: Pick<FfuSlotDeps, 'medium'>): boolean {
  return env[FFU_SLOT_LEASE_VAR] === 'on' && !d.medium && rpcAvailable(env) && ['take', 'release', 'leave', 'sweep'].includes(argv[0] ?? '');
}

type BrokerCall = (body: Record<string, unknown>, timeoutMs: number) => Promise<BrokeredAnswer>;

/** w10397: how long a take the daemon dropped waits for it to come back at least, and how often it asks. */
export const DAEMON_BACK_MS = 5 * 60_000;
export const DAEMON_BACK_POLL_MS = 5_000;

/**
 * w10397: a take asked again when the daemon went away before answering. Every FF Factory update restarts the daemon, which
 * ended every `take --wait` on the machine with ECONNRESET and exit 3 (LothDesktop, 2026-12-23: 24 drops of the daemon's link in
 * 26 hours). The place in line is the session's, in the slots' folder, and a take answers the slot the session already holds on
 * the branch, so asking again is safe even when the lost ask had got one. A wait is asked for what is left of it. A daemon that
 * does not come back, or does not lease, ends it as before; one that was asked and is only slow (RpcTimedOut) is not asked twice.
 */
async function takeOverRestarts(body: Record<string, unknown>, d: FfuSlotDeps, call: BrokerCall, pause: (ms: number) => Promise<void>): Promise<BrokeredAnswer> {
  const waitMin = body.wait as number | undefined;
  const until = d.now() + (waitMin ?? 0) * 60_000;
  let lost: { e: RpcDropped; at: number } | undefined;
  for (;;) {
    const left = Math.max(0, Math.ceil((until - d.now()) / 60_000));
    try {
      return await call(waitMin === undefined || !lost ? body : { ...body, wait: left }, brokeredDeadlineMs(lost ? left : waitMin));
    } catch (e) {
      if (e instanceof RpcDropped) {
        d.say(`ffu-slot: ${e.message}: it is restarting; asking again when it is back, your place in line is kept (w10397)\n`);
        lost = { e, at: d.now() };
      } else if (!lost || !(e instanceof RpcUnavailable || (e instanceof RpcRefused && e.status === 404))) throw e;
      else if (d.now() - lost.at >= DAEMON_BACK_MS) throw lost.e;
      await pause(DAEMON_BACK_POLL_MS);
    }
  }
}

/**
 * w10397: what a take says while the daemon has not answered yet: it answers once, at the end, so a wait behind other workers'
 * looks printed nothing for over 12 minutes on LothDesktop (2026-12-26).
 */
export function takeWaitLine(d: FfuSlotDeps, asked: number): string {
  let place = '';
  try {
    const line = lineOf(d, readSlotState(d.root));
    const i = line.findIndex((w) => w.session === d.session);
    if (i >= 0) place = `; you are ${i + 1} of ${line.length} in line, since ${line[i].since}`;
  } catch {
    // slots.json is being replaced: said without the place
  }
  return `ffu-slot: still waiting for the daemon's answer after ${Math.round((d.now() - asked) / 1000)} s${place} (w10397)\n`;
}

/**
 * w5616: a worker's take, release or sweep under the lease: the daemon runs it (`ffu/slot`), and a take's lines (envLines,
 * with this worker's own pinned Rust) are written here. A daemon that cannot be reached, or one with the lease off or no
 * such call (an older one), leaves it to the local run (`local`), said once. Where the slots' folder is closed to this process
 * (w11592) a local run cannot work, so it asks again until the daemon is back, for DAEMON_BACK_MS at most. A daemon that was
 * asked and did not answer is not asked twice, nor run here.
 */
export async function ffuSlotBrokered(argv: string[], d: FfuSlotDeps, call: BrokerCall, local: (d: FfuSlotDeps) => number, pause: (ms: number) => Promise<void> = abortableSleep, notice = { firstMs: 10_000, everyMs: 2 * 60_000 }, closed: (root: string) => boolean = slotsFolderClosed): Promise<number> {
  const { cmd, opts } = parseSlotArgs(argv) as { cmd: string; opts: Map<string, string | true> };
  const opt = (k: string) => {
    const v = opts.get(k);
    return typeof v === 'string' ? v : undefined;
  };
  const body: Record<string, unknown> = { cmd };
  for (const k of ['branch', 'base', 'slot']) if (opt(`--${k}`) !== undefined) body[k] = opt(`--${k}`);
  const wait = opt('--wait');
  if (wait !== undefined) {
    if (!(Number(wait) >= 0)) {
      d.say(`ffu-slot: not a number of minutes: ${wait}\n`);
      return 3;
    }
    body.wait = Math.min(FFU_BROKER_MAX_WAIT_MIN, Math.ceil(Number(wait)));
  }
  const ask = () => (cmd === 'take' ? takeOverRestarts(body, d, call, pause) : call(body, brokeredDeadlineMs()));
  const notLeasing = (e: unknown) => e instanceof RpcUnavailable || (e instanceof RpcRefused && (e.status === 404 || e.status === 409));
  let a: BrokeredAnswer;
  let away: number | undefined;
  const asked = d.now();
  const tell = () => d.say(takeWaitLine(d, asked));
  let timer: ReturnType<typeof setTimeout> | undefined;
  if (cmd === 'take') {
    timer = setTimeout(() => {
      tell();
      timer = setInterval(tell, notice.everyMs);
      timer.unref();
    }, notice.firstMs);
    timer.unref();
  }
  try {
    for (;;) {
      try {
        a = await ask();
        break;
      } catch (e) {
        if (!notLeasing(e) || !closed(d.root)) throw e;
        if (away === undefined) d.say(`ffu-slot: the daemon does not answer (${(e as Error).message}), and only it may write in ${fwd(slotsBase(d.root))}: asking again for up to ${DAEMON_BACK_MS / 60_000} min (w11592)\n`);
        away ??= d.now();
        if (d.now() - away >= DAEMON_BACK_MS) {
          d.say(`ffu-slot: the daemon is still not leasing slots (${(e as Error).message}). Nothing was changed; run the same command again later (w11592)\n`);
          return 3;
        }
        await pause(DAEMON_BACK_POLL_MS);
      }
    }
  } catch (e) {
    if (notLeasing(e)) {
      d.say(`ffu-slot: the daemon does not lease slots here (${(e as Error).message}); running it here (w5616)\n`);
      // Review w7747 C: with the machine's CARGO_HOME, as before the lease; the slot's own home is seeded only by the daemon.
      return local({ ...d, lease: false });
    }
    d.say(`ffu-slot: ${e instanceof RpcTimedOut ? `${e.message}; it may still give you the slot: run ffu-slot where in a minute, and take again only if it says you hold none` : `the daemon refused: ${(e as Error).message}`}\n`);
    return 3;
  } finally {
    clearTimeout(timer);
  }
  if (a.say) d.say(a.say);
  if (a.code === 0 && cmd === 'take') {
    if (!a.slot) {
      d.say('ffu-slot: the daemon took a slot but did not say which: run ffu-slot where\n');
      return 3;
    }
    d.write(envLines(d.root, a.slot, cargoHomeFor(d, a.slot), pinnedRustLines(d.rust, slotCheckout(d.root, a.slot), d.say), cacheLines(d, a.slot, cargoHomeFor(d, a.slot), true)));
  }
  if (a.code === 0 && cmd === 'release') stopCacheServers(d, [...a.say.matchAll(/\bslot\d+\b/g)].map((m) => m[0]));
  return a.code;
}

/** How long a brokered call may take: its wait, then FFU_BROKER_SLACK_MS. The worker waits this long; one run of the daemon's is killed, tree and all, after FFU_BROKER_SLACK_MS (review w7747 A, w7766 1). */
export const brokeredDeadlineMs = (waitMin?: number) => (waitMin ?? 0) * 60_000 + FFU_BROKER_SLACK_MS;

/**
 * The entries under ffu-sandboxes the daemon's run writes (sharedWrite marks them, so the slot-fence warn watch does not log
 * them as a worker's): slots.json and its .tmp (writeSlotState), the lock and its line, the shared clone, and the native
 * hooks with their `.build-*` folders (ensureNativeSlotHooks builds inside `hooks`). A slot's own folder is its holder's
 * (slotFence.ts slotOwnedTop skips it under the lease).
 */
export const FFU_SLOT_RPC_OWNED = ['slots.json', 'slots.json.tmp', '.lock', '.lock-line', LOOK_LOCK.lock, LOOK_LOCK.line, PLACES_DIR, SLEEPERS_DIR, 'repo', 'hooks', 'take-sweep.log', RETIRED_DIR] as const;
/** Those entries as paths under `<root>/ffu-sandboxes`: what every ffu-slot run of the daemon's own (the brokered run, the automatic sweep) is marked with. */
export const ffuSlotOwnedPaths = (root: string): string[] => FFU_SLOT_RPC_OWNED.map((n) => path.join(slotsBase(root), n));

export interface FfuSlotRpcDeps {
  root: string;
  /** w11567: the daemon's own scope, for the label of a slot its worker takes. */
  scope?: string;
  /** daemon.json ffuSlotLease is "on" now (read per call, so a flip needs no restart). */
  leaseOn: () => boolean;
  /** w8814: daemon.json ffuCacheShare is "on" now (read per call): the run records the shared cargo home, and a released slot's target is deleted. */
  shareOn?: () => boolean;
  /** w9593: daemon.json ffuCacheShare is "cargo" now (read per call): the run records the shared cargo home, and a released slot's target stays warm. */
  shareCargoOn?: () => boolean;
  /** Tests: the delete of the targets a release set aside (default: dropTargets). */
  dropTargets?: typeof dropTargets;
  factsFile: () => string;
  /** The checkout pin mode for the run (the daemon keeps its pin first). */
  checkoutPin: () => CheckoutPinMode;
  sharedWrite: <T>(f: () => Promise<T>, folders: string[]) => Promise<T>;
  /** Seeds slot `id`'s own CARGO_HOME (seedCargoHome from the machine's); answers a line for the log. */
  seed: (id: string) => Promise<string>;
  log: (line: string) => void;
  run?: typeof runFfuSlotBrokered;
  /** Tests: brokeredTake's sleep, clock and the caller's first ask in line (default: slots.json's waiters). */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  now?: () => number;
  waiterSince?: (session: string) => string | undefined;
  /** Tests: the slots a session holds (default: slots.json). */
  heldSlots?: (session: string) => string[];
  /**
   * w8726: a take the disk could not admit (ADMISSION_REFUSED in what its look said) asks the daemon's ffu first clean-up
   * step once, then looks again when `again` (machine/daemon.ts takeFirstCleanup, which limits how often it runs). Absent: no ask.
   */
  firstCleanup?: (session: string) => Promise<{ again: boolean; say: string }>;
}

/**
 * w5616: the daemon's `ffu/slot` call (machine/daemon.ts ffuSlotHandlers registers it; review w7747 E: the tests call this
 * one). Registered whatever the setting, so a flip needs no restart: off answers 409 and the worker runs it itself; a token
 * with no sandbox 403; a body brokeredSlotArgs refuses 400. The runs are for the token's session; a take waits in
 * brokeredTake (one short run per look, ending when the caller hangs up, a slot it took then given back), each run is killed
 * with its tree past FFU_BROKER_SLACK_MS, and a take's slot gets its own CARGO_HOME, seeded before the answer.
 */
export function ffuSlotRpcHandler(o: FfuSlotRpcDeps): RpcHandler {
  return async (c, b, signal) => {
    if (!o.leaseOn()) throw new RpcRefused('ffu/slot: daemon.json ffuSlotLease is off on this machine: ffu-slot runs in your own process', 409);
    if (!c.sandbox) throw new RpcRefused('ffu/slot: only a sandbox worker leases an ffu slot from the daemon', 403);
    let argv: string[];
    try {
      argv = brokeredSlotArgs(b);
    } catch (e) {
      throw new RpcRefused(`ffu/slot: ${(e as Error).message}`, 400);
    }
    const checkoutPin = o.checkoutPin();
    const owned = ffuSlotOwnedPaths(o.root);
    const run = o.run ?? runFfuSlotBrokered;
    // Review w7766 2: each run is marked as the daemon's while it runs, not the whole wait between runs.
    const share = o.shareOn?.() === true;
    const shareCargo = !share && o.shareCargoOn?.() === true;
    const once = async (args: string[]) => {
      const r = await o.sharedWrite(() => run({ root: o.root, factsFile: o.factsFile(), max: liveFfuSlotMax(o.root), session: c.session, ...(o.scope ? { scope: o.scope } : {}), argv: args, checkoutPin, timeoutMs: FFU_BROKER_SLACK_MS, ...(share ? { share } : shareCargo ? { shareCargo } : {}) }), owned);
      const long = r.say.split('\n').find((l) => l.includes(LOCK_LONG_TAG) || l.includes(LOOK_LOCK.tag));
      if (long) o.log(`ffu slots: ${args.join(' ')} for ${c.session}: ${long.replace(/^ffu-slot: /, '')} (w10397)`);
      for (const l of r.say.split('\n')) if (l.includes(CHECKOUT_LOOK_TAG) && !l.includes('is yours already')) o.log(`ffu slots: take for ${c.session}: ${l.replace(/^ffu-slot: /, '')}`);
      // w8814: a released slot's target, set aside by the run, is deleted here, after the answer: the delete of some 15 GB
      // would outlast the run's time limit, and the daemon lives on. Not awaited.
      if (share && args[0] === 'release' && r.code === 0) {
        const ids = [...new Set([...r.say.matchAll(/\bslot\d+\b/g)].map((m) => m[0]))];
        if (ids.length)
          void o
            .sharedWrite(() => (o.dropTargets ?? dropTargets)(o.root, ids), owned)
            .then((left) => o.log(`ffu slots: ${ids.join(', ')} released: ${left.length ? `did not delete ${left.join(', ')} (it holds a git repository, which the clean-up judges, or the delete failed): the next release tries again` : 'the old target is deleted (w8814)'}`))
            .catch((e: unknown) => o.log(`ffu slots: ${ids.join(', ')} released: deleting the old target failed: ${(e as Error).message}`));
      }
      return r;
    };
    // w8726: a look the disk refused asks the first clean-up step (outside the slots' lock: the look has ended), waits at
    // most ADMISSION_ASK_WAIT_MS for it, and looks once more; its notices are kept, its refusal is the second look's.
    const look = async (args: string[]): Promise<BrokeredAnswer> => {
      const a = await once(args);
      if (a.code !== 4 || !o.firstCleanup || !a.say.includes(ADMISSION_REFUSED) || signal?.aborted) return a;
      const stop = new AbortController();
      const hangUp = () => stop.abort();
      signal?.addEventListener('abort', hangUp);
      const none = { again: false, say: '' };
      const r = await Promise.race([o.firstCleanup(c.session).catch(() => none), abortableSleep(ADMISSION_ASK_WAIT_MS, stop.signal).then(() => none)]);
      stop.abort();
      signal?.removeEventListener('abort', hangUp);
      if (!r.again || signal?.aborted) return a;
      const b = await once(args);
      const notices = a.say.split('\n').filter((l) => l.trim()).slice(0, -1).map((l) => `${l}\n`).join('');
      return { ...b, say: `${notices}${r.say}${b.say}` };
    };
    // w10397: slots.json read off the daemon's loop, and a waiter's look answered without a process while the last refusal stands.
    const readState = async (): Promise<FfuSlotState> => {
      try {
        return slotStateOf(await fs.promises.readFile(stateFile(o.root), 'utf8'));
      } catch {
        return { slots: [] };
      }
    };
    const quick = (args: string[]) => {
      const at = args.indexOf('--branch');
      return lookWithoutRun({
        base: slotsBase(o.root),
        factsFile: o.factsFile(),
        session: c.session,
        ...(at >= 0 ? { branch: args[at + 1] } : {}),
        max: liveFfuSlotMax(o.root),
        rank: sessionPriority,
        state: slotStateOf,
        now: o.now ?? Date.now,
        keepMs: WAITER_KEEP_MS,
        write: (f) => o.sharedWrite(f, owned),
      });
    };
    const wait = argv.indexOf('--wait');
    const a =
      argv[0] === 'take'
        ? await brokeredTake({
            argv: wait < 0 ? argv : argv.filter((_, i) => i !== wait && i !== wait + 1),
            waitMin: wait < 0 ? 0 : Number(argv[wait + 1]),
            signal,
            once: async (args) => {
              const why = await quick(args);
              return why === undefined ? look(args) : { code: 4, say: `ffu-slot: ${why}\n` };
            },
            release: (slot) => once(['release', '--slot', slot]),
            held: async () => (o.heldSlots ? o.heldSlots(c.session) : heldSlots(await readState(), c.session).map((x) => x.id)),
            sleep: o.sleep ?? abortableSleep,
            now: o.now ?? Date.now,
            since: async () => (o.waiterSince ? o.waiterSince(c.session) : (await readState()).waiters?.find((w) => w.session === c.session)?.since),
          })
        : await once(argv);
    // Review w7786 2: a busy lock's 5 is the daemon's to read, for every command; the worker sees 3 (5 means "outside the fences").
    const code = a.code === FFU_BROKER_LOCK_BUSY ? 3 : a.code;
    // Seeded even when the caller left after the take: its `where` then exports this home.
    if (a.code === 0 && a.slot) {
      let line: string;
      try {
        line = await o.seed(a.slot);
      } catch (e) {
        line = `could not seed its cargo home (${(e as Error).message}): cargo downloads what it needs`;
      }
      if (line) o.log(`ffu slots: ${a.slot} for ${c.session} in ${c.sandbox}: ${line}`);
    }
    for (const l of lostSlotLines(a.say)) o.log(`ffu slots: ${c.session} ${l}`);
    o.log(`ffu slots: ${argv.join(' ')} for ${c.session} in ${c.sandbox}: exit ${code}${a.slot ? `, ${a.slot}` : ''}${signal?.aborted ? ' (the caller hung up)' : ''}${code !== 0 && a.say.trim() ? `: ${sayTail(a.say)}` : ''}`);
    return { code, ...(a.slot ? { slot: a.slot } : {}), say: a.say };
  };
}

/**
 * w11648: the lines of a take that got a slot another worker held, for the daemon's log: who lost it, and why. Only the sweep's were
 * logged, so on m3 (2026-12-27 23:03Z) a worker lost the one slot to the next one's take and the log said nothing.
 */
export const lostSlotLines = (say: string): string[] =>
  say.split(/\r?\n/).flatMap((l) => (/^ffu-slot: took slot\d+.*?: held by /.test(l) ? [sayTail(l)] : []));

/** w11648: why a command failed, for the daemon's log: the last line it told the worker, plain, and cut between words (the log redacts whole secrets only). */
export function sayTail(say: string): string {
  // eslint-disable-next-line no-control-regex
  const line = (say.replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').trim().split(/[\r\n]+/).pop() ?? '').replace(/[\x00-\x1f\x7f]/g, ' ').replace(/^ffu-slot: /, '');
  return line.length <= 300 ? line : `${line.slice(0, 301).replace(/\S*$/, '').trimEnd()} ...`;
}

/**
 * w8726: ask the daemon's ffu first clean-up step for a take the disk refused (FFU_FIRST_CLEANUP_RPC), from a take that runs
 * in the worker's own process. Whether to look again. A daemon without the call, one that cannot be reached or one slower
 * than ADMISSION_ASK_WAIT_MS: no, said in a line; never throws.
 */
export async function askFirstCleanup(env: NodeJS.ProcessEnv, say: (s: string) => void, call: typeof rpcCallLong = rpcCallLong): Promise<boolean> {
  try {
    const r = await call<Record<string, unknown>>(FFU_FIRST_CLEANUP_RPC, {}, env, ADMISSION_ASK_WAIT_MS);
    if (typeof r.say === 'string' && r.say) say(r.say);
    return r.again === true;
  } catch (e) {
    say(`ffu-slot: could not ask for the ffu first clean-up step (${(e as Error).message}); waiting without it (w8726)\n`);
    return false;
  }
}

/** The real BrokerCall: the daemon's `ffu/slot`, over rpcCallLong. */
export const rpcBrokerCall =
  (env: NodeJS.ProcessEnv = process.env): BrokerCall =>
  async (body, timeoutMs) => {
    const r = await rpcCallLong<Record<string, unknown>>('ffu/slot', body, env, timeoutMs);
    return { code: typeof r.code === 'number' ? r.code : 3, ...(typeof r.slot === 'string' ? { slot: r.slot } : {}), say: typeof r.say === 'string' ? r.say : '' };
  };

/**
 * w7899 (review w7891's P2): what a failed `take` or `where` prints on stdout. `eval "$(ffu-slot take ...)" && cargo test`
 * evaluated nothing and went on (eval of "" is true), so the build ran outside a slot; `false` stops the `&&` chain. Not for
 * an agent outside the worker fences (exit 5): it is told to build in its own temp folder, and its fence never refuses that.
 */
export function failedSetupStdout(argv: string[], code: number): string {
  return code !== 0 && code !== EXIT_MEDIUM_REFUSED && (argv[0] === 'take' || argv[0] === 'where') ? 'false\n' : '';
}

// Run when started directly (the ffu-slot shim).
if (isMainModule(import.meta.filename)) {
  void (async () => {
    try {
      // w6977: help and a refused flag answer before the deps, so they need no FF_WORKER_ROOT and read no state.
      const argv = process.argv.slice(2);
      const answered = slotArgsAnswer(argv, (s) => void process.stderr.write(s));
      if (answered !== undefined) process.stdout.write(failedSetupStdout(argv, answered), () => process.exit(answered));
      if (answered !== undefined) return;
      armRunWatchdog();
      const d = realFfuSlotDeps();
      // Fourth review: the look again runs with the deps the first run used (a broker fallback's lease: false).
      let last = d;
      const asks = brokerWanted(argv, process.env, d);
      let noted = false;
      const local = (dd: FfuSlotDeps = d) => {
        if (!noted) noteOwnRun(argv, process.env, dd, asks);
        noted = true;
        return ffuSlotMain(argv, (last = dd));
      };
      let code = asks ? await ffuSlotBrokered(argv, d, rpcBrokerCall(), local) : local();
      code = await retakeAfterAsk(argv, code, d.admission, () => askFirstCleanup(process.env, d.say), () => local(last));
      const stop = failedSetupStdout(argv, code);
      if (stop) process.stdout.write(stop, () => process.exit(code));
      else process.exit(code);
    } catch (e) {
      process.stderr.write(`ffu-slot: ${(e as Error).message}\n`);
      process.stdout.write(failedSetupStdout(process.argv.slice(2), 2), () => process.exit(2));
    }
  })();
}
