/**
 * Sandboxes are not held for workers that come back much later (w640, Lothsahn: "Can we not reserve slots for workers
 * that resume a long time from now?"; w656: "Yes. Do both", after every sandbox was held on 2026-10-07 while agent
 * slots sat free). A worker in a machine sandbox that is stopped with its check-in more than RELEASE_AFTER_MS away, whose
 * requests are over, whose w613 hold (its daemon went away under it) is HOLD_PLACE_MS old, or that FF Factory stopped
 * while idle (releaseDue), releases its sandbox when its worktree is clean: the sandbox counts as free and may take
 * other work. Stopped workers sharing one sandbox release it together. When its check-in comes, or someone messages it, it is placed again like new work:
 * its own sandbox if that is still free and on its branch; otherwise a free sandbox on its machine, switched to its
 * branch; otherwise its message waits in the send queue, and the next sandbox to free there is claimed for it before any
 * new work. A worker between turns with only a far check-in (its process up, nothing running) is stopped first, so the same
 * applies to it, and so is one Idle (alive, nothing pending at all) for RELEASE_AFTER_MS. docs/machines.md, "Placing work".
 *
 * A worker that ends its turn with nothing left for it to do in its sandbox, because it waits only on a deploy, a person,
 * another request or a pull request merging (w890, lothsahn: "We should not wait for a worker waiting for a deploy.
 * Update FF Factory to free the slot immediately once work is done"), releases it at once, as one waiting on CI does
 * (w846): `waitOn`, below.
 *
 * Nothing is lost: only a clean worktree (no uncommitted change, no untracked file) is released, its branch stays in the
 * machine's repository (worktrees share it), and a switch away pushes commits no remote has first (switchBranch). A
 * dirty one is first saved by its daemon (w656, server/saveWork.ts): committed on the worker's branch and pushed; one it
 * cannot save (too many or too big untracked files, an older daemon) stays held, and list_sandboxes says why. A
 * moved worker resumes its own conversation (Claude Code finds a session by its id in any project folder: measured on
 * 2026-10-07 with the CLI 2.1.292 and the Agent SDK's 2.1.284) and its next message says where it is now.
 */
import { lightNumber, RETIRED_HELD, type LightCapMode } from './lightCap.ts';
import { looseAttachmentsMode } from './looseAttachments.ts';
import { SWEEP_WAITS } from '../shared/folderState.ts';
import type { LightSweepAsk } from './machineProtocol.ts';
import { kindBarOf, settingSays, workBarsOf, type WorkBar } from '../shared/workSettings.ts';
import { newCost, timedCost, type Cost } from './placeCost.ts';
import { gameSandboxes, isLight, ownLightFolders } from '../shared/sandboxKind.ts';
import { agentState, holdsSandbox, HOLD_PLACE_MS, OVERDUE_MS, utcTime } from '../shared/agentState.ts';

export { HOLD_PLACE_MS };
import type { Machine, MachineSandbox, SessionInfo, WorkItem } from '../shared/types.ts';
import type { SaveResult } from './saveWork.ts';
import { unityInstanceName } from '../shared/unityInstance.ts';
import type { WorkPriority } from '../shared/types.ts';
import { PREEMPT_STANDS_MS, RECLAIM_STANDS_MS, outrankedOn, pickReclaim, preemptNotice, preemptResume, protectedUntil, rankOf, topPriority, type Pressure, type SandboxHolders } from './priorityReclaim.ts';
import { LET_GO, PLACES_SLICE, runSliced, runWhole, type Steps } from './slices.ts';
import { isLightId } from '../machine/lightFolders.ts';

/**
 * A stopped worker's check-in further away than this releases its sandbox. Moving it costs a few minutes when it comes
 * back (measured and sourced, docs/machines.md "Placing work"): an editor stop (at most 30 s), a fetch and switch (2 s
 * fetch, under a second for the 85 files of a typical branch), a warm editor start (78-83 s to a live bridge) and a
 * recompile of what differs (a full one took 37 s on the M3). Half an hour is ten times that.
 */
export const RELEASE_AFTER_MS = 30 * 60_000;

/**
 * How long a worker whose Live view is up keeps its process, its sandbox and its editor while it waits on a person (w1582):
 * after its last activity, a working day and a half. Ben, on four art requests that waited on him in the Live view: "The
 * live views aren't working". The release pass had stopped each about 6 minutes after its turn ended (w890) and released
 * its sandbox 4 minutes later, so his words reached no agent and the editor behind the view went to other work. Past this
 * the release goes ahead as before, and the view ends with it (liveLost): its next message asks it to stage the view again.
 * The length is a guess: long enough for a wait overnight, short enough that a forgotten view frees its editor in a day.
 */
export const LIVE_HOLD_MS = 12 * 60 * 60_000;

/**
 * w11604, w11605: the free disk a new light folder needs. On Linux its slot caches link to the seed or clone its blocks: 151 MB
 * measured on biscuit (ext4, 2026-12-26), and cargo unpacks about 0.6 GB more there once a worker builds. macOS clones blocks.
 */
export const LIGHT_FOLDER_GB = 1;
/** On Windows, where only a Dev Drive clones blocks and the portal does not know the drive: a full copy (2.40 GB), rounded up. */
export const LIGHT_FOLDER_COPY_GB = 3;
export const lightFolderGB = (m: Pick<Machine, 'platform'>): number =>
  m.platform === 'linux' || m.platform === 'darwin' ? LIGHT_FOLDER_GB : LIGHT_FOLDER_COPY_GB;
/** w11604: how long a refused start holds new light folders back: the queue sends it again each minute, so one older than this waits for something else. */
export const REFUSED_START_MS = 3 * 60_000;

/** A sandbox a placement failed in is not tried again for this long (another is tried first). */
export const RETRY_FAILED_MS = 10 * 60_000;
/** w11587: how long a worker refused its light folder waits after a new one could not be made. */
const REFUSED_RETRY_MS = 60_000;

const BUSY = new Set(['running', 'starting', 'waiting_permission']);

const span = (ms: number) => {
  const min = Math.round(ms / 60_000);
  return min < 90 ? `${min} min` : `${(min / 60).toFixed(min < 600 ? 1 : 0)} h`;
};

/** w5924: a light agent folder younger than this is kept although empty (its new worker's record may not be in it yet). */
export const LIGHT_GRACE_MS = 15 * 60_000;
/** w5924: a light folder whose delete was refused (unpushed work in it) is tried again after this. */
export const LIGHT_RETRY_MS = 6 * 3_600_000;
/** w10896: how soon a light folder whose unsaved work only waits for room to file a request is asked about again. */
export const LIGHT_SOON_MS = 3_600_000;
/** w11705: how soon one that only has to wait (SWEEP_WAITS: its worker closed a moment ago, something uses it, its computer only lists) is asked about again. */
export const LIGHT_WAITS_MS = 10 * 60_000;
/** w11705: a wait this long is no short one (a stalled request, a program nobody ends): it is told once. Not a clean-up that only lists: that is a person's choice. */
export const LIGHT_WAITS_SAY_MS = LIGHT_RETRY_MS;

/** w10659: folders one computer retires at once: each is a git check and a delete of some GB beside its agents' work. */
const RETIRES_AT_ONCE = 2;
/** w10659: past this a retire's answer is not coming (deleteLightFolder waits 10 min for it). */
const RETIRE_ANSWER_MS = 15 * 60_000;

/**
 * w6993: config lightSweepLeft as read. Unset is "on" (w7077, lothsahn's go: "turn the light folder sweep on"); a value it
 * does not know (a hand-edited config) is "warn", the side that deletes nothing.
 */
export function lightSweepLeftMode(v: unknown): 'off' | 'warn' | 'on' {
  if (v === undefined || v === null) return 'on';
  return v === 'off' || v === 'on' ? v : 'warn';
}

/** w10895: a refused delete of a light folder: when, why, and which folder of that number. */
interface LightRefusal {
  at: number;
  why: string;
  createdAt: string;
  /** w10896: only room or a held computer keeps its work from being seen to: asked again after LIGHT_SOON_MS. */
  soon?: true;
  /** w11705: only time or a switch keeps it: asked again after LIGHT_WAITS_MS. */
  waits?: true;
  /** w11705: since when it only had to wait, and that this was told after LIGHT_WAITS_SAY_MS: the folder limit may take it then. */
  since?: number;
  told?: true;
}

/** w11705: `r` is of this folder, and none of its workers `here` has worked since. */
const sameWait = (r: LightRefusal, sb: MachineSandbox, here: SessionInfo[]): boolean => r.createdAt === sb.createdAt && !here.some((s) => workedAt(s) > r.at);

/** w10895: why a light folder stays; `unsaved` when it holds work or files that are nowhere else. */
export interface LightKept {
  why: string;
  unsaved?: true;
}

const keptOf = (r: LightRefusal): LightKept => ({ why: `${r.why} (asked ${new Date(r.at).toISOString()})`, ...(/holds (work its remotes lack|what a new clone would lack)/.test(r.why) ? { unsaved: true as const } : {}) });

/** When a stopped worker last worked: the line written when it is stopped while idle moves lastActivityAt (w890, w10895). */
const workedAt = (s: Pick<SessionInfo, 'releaseDue' | 'lastActivityAt'>): number => {
  const last = Date.parse(s.lastActivityAt) || 0;
  const due = s.releaseDue;
  // Activity well after the stop is work (the stop never reached its process), not the stop's own lines.
  return due?.workedAt && last <= Date.parse(due.at) + STOP_LINES_MS ? Date.parse(due.workedAt) || last : last;
};
/** How long after a stop its own lines (stopped, exited) may still move `lastActivityAt`. */
const STOP_LINES_MS = 2 * 60_000;

/** w10895: a worker that lost its light folder this recently loses the next one last, and never for its number alone. */
/** `placing`'s sandbox for a folder that is still being made. */
const NEW_LIGHT = 'a new light folder';
const LIGHT_AGAIN_MS = 4 * 60 * 60_000;
const STAYS_SAY_MS = 10 * 60_000;

/**
 * w6993: a worker recorded under a light folder's id that left it (released from an earlier folder of that id, or moved on)
 * and is not live, running, asking, or due a check-in or a queued message: its open work does not hold this folder.
 */
/** w6993: the folder was made after `at` (a worker released then left an earlier folder of this id). Unknown times: no. */
export function madeAfter(sb: MachineSandbox, at: string): boolean {
  const made = Date.parse(sb.createdAt);
  const left = Date.parse(at);
  return Number.isFinite(made) && Number.isFinite(left) && made > left;
}

export function leftLightFolder(s: SessionInfo, live: boolean, now: number, sb?: MachineSandbox): boolean {
  if (!s.placeReleased || live || s.status !== 'stopped' || s.pendingPermissions.length > 0) return false;
  // Released before this folder was made: it resumes in a new one (toLight), never here, whatever it has ahead (w10659).
  if (sb && madeAfter(sb, s.placeReleased.at)) return true;
  if (s.queuedSend) return false;
  return !(s.wakeAt && Date.parse(s.wakeAt) > now);
}

/** A worker created this recently that has not run a turn yet is about to start (its brief waits for its sandbox). */
const STARTING_MS = 60 * 60_000;

/**
 * Whether `s` keeps a sandbox from other work: a process there, mid-turn, a permission open, its place held (w640), or
 * a new worker whose brief has not run yet (start_agent into a sandbox still being created).
 */
export const occupies = (s: SessionInfo, live: boolean, now: number = Date.now()) =>
  live || BUSY.has(s.status) || s.pendingPermissions.length > 0 || holdsSandbox(s, now) || (s.turns === 0 && !s.sdkSessionId && !s.placeReleased && !s.wakeAt && now - Date.parse(s.createdAt) < STARTING_MS);

/**
 * Why a worker's resume is far enough off that its sandbox need not wait for it, or undefined: its check-in is more
 * than RELEASE_AFTER_MS away, or (any check-in still ahead) its requests are over (`workOver`). A message queued for it
 * means it resumes now; no check-in ahead means it holds nothing anyway.
 */
export function farWhy(s: Pick<SessionInfo, 'wakeAt' | 'queuedSend'>, now: number, workOver?: string): string | undefined {
  if (s.queuedSend || !s.wakeAt) return undefined;
  const at = Date.parse(s.wakeAt);
  if (!Number.isFinite(at) || at <= now - OVERDUE_MS) return undefined;
  if (workOver) return `its check-in at ${utcTime(s.wakeAt, now)} is for work that is over: ${workOver}`;
  return at - now > RELEASE_AFTER_MS ? `its check-in is ${span(at - now)} away, at ${utcTime(s.wakeAt, now)}` : undefined;
}

/**
 * Why a stopped worker's sandbox may be released now (w640, w656), or undefined: its work is over (at once, whatever
 * else holds it), else its w613 hold is over and nothing near resumes it, its check-in is far (farWhy), or FF Factory
 * stopped it while idle (releaseDue). A queued message resumes it now, and a near check-in keeps it. A worker with none
 * of these holds nothing to release.
 */
export function releaseWhy(s: Pick<SessionInfo, 'wakeAt' | 'queuedSend' | 'heldSince' | 'releaseDue'>, now: number, workOver?: string): string | undefined {
  if (s.queuedSend) return undefined;
  const wakeAhead = !!s.wakeAt && Date.parse(s.wakeAt) > now - OVERDUE_MS;
  if (!wakeAhead && !s.heldSince && !s.releaseDue) return undefined;
  if (workOver) return wakeAhead ? farWhy(s, now, workOver) : `its work is over: ${workOver}`;
  const far = farWhy(s, now);
  if (wakeAhead && !far) return undefined;
  if (s.heldSince) {
    const at = Date.parse(s.heldSince);
    if (now - at < HOLD_PLACE_MS) return undefined;
    return far ?? `its daemon restarted at ${utcTime(s.heldSince, now)} and it has not resumed within ${HOLD_PLACE_MS / 60_000} min`;
  }
  return far ?? s.releaseDue?.why;
}

/** Whether `o` is stopped with its own release due, so it keeps no other stopped worker there from releasing (w656). */
const releasable = (o: SessionInfo, f: PlaceFacts) => !f.live(o.id) && o.status === 'stopped' && !o.placeReleased && !o.pendingPermissions.length && !!(releaseWhy(o, f.now, f.over?.(o)) ?? (o.queuedSend ? undefined : (f.waitOf?.(o) ?? f.reclaiming?.(o.id))));

/** Facts about a machine the release and the placement read. */
export interface PlaceFacts {
  /** Agents in the machine's sandboxes, with whether each has a process. */
  sessions: readonly SessionInfo[];
  live: (id: string) => boolean;
  /** Unity slot holders with a batch run granted or waiting there ("sandbox:<id>", w469). */
  unityHolders: readonly string[];
  now: number;
  /** Why an agent's work is over (Agents.workOver), for the others in a sandbox; none means not over. */
  over?: (s: SessionInfo) => string | undefined;
  /** Its daemon saves uncommitted work before a release (w656); false: it cannot yet, undefined: not asked. */
  canSave?: boolean;
  /** w2358: what an agent there waits on (CI, a deploy, a person, a request), for the others in a sandbox: it releases too. */
  waitOf?: (s: SessionInfo) => string | undefined;
  /** w2358: whether an agent's open work is all not the game's (w1098): it sits on an agent seat, not in the game tree. */
  agentOnly?: (s: SessionInfo) => boolean;
  /** Why the last save of a sandbox failed, while it is not tried again (RETRY_FAILED_MS), or undefined. */
  saveRefused?: (sandbox: string) => string | undefined;
  /** w3507: why an agent's sandbox is being taken for higher queued work, for the others in it: it releases too. */
  reclaiming?: (id: string) => string | undefined;
  /**
   * w3843: the agents occupying each sandbox (occupiedIn), set where nothing changes them while it is read (PlaceAgain.claims):
   * usable() looked through every session of the machine for each waiting worker and sandbox.
   */
  occupied?: ReadonlyMap<string, readonly string[]>;
  /**
   * w3855: `sessions` by sandbox, in their order, set by the release pass (no step there moves an agent to another sandbox):
   * keptWhy looked through every session of the machine for each worker it asked about.
   */
  bySandbox?: ReadonlyMap<string, readonly SessionInfo[]>;
}

/** w3855: the sessions of `f` in sandbox `sb`, in their order (bySandbox when the caller grouped them). */
const inSandbox = (f: PlaceFacts, sb: string): readonly SessionInfo[] => (f.bySandbox ? (f.bySandbox.get(sb) ?? []) : f.sessions.filter((o) => o.machineSandbox === sb));

/** w3855: `f` with its sessions grouped by sandbox (PlaceFacts.bySandbox). */
export function groupedBySandbox(f: PlaceFacts): PlaceFacts {
  const by = new Map<string, SessionInfo[]>();
  for (const o of f.sessions) if (o.machineSandbox) (by.get(o.machineSandbox) ?? by.set(o.machineSandbox, []).get(o.machineSandbox)!).push(o);
  return { ...f, bySandbox: by };
}

/** w3843: the ids of the agents occupying each sandbox of `f` (occupies), by sandbox id. */
export function occupiedIn(f: PlaceFacts): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const o of f.sessions) if (o.machineSandbox && occupies(o, f.live(o.id), f.now)) (out.get(o.machineSandbox) ?? out.set(o.machineSandbox, []).get(o.machineSandbox)!).push(o.id);
  return out;
}

/**
 * Why `sb` stays with `s` although its resume is far, or undefined when it may be released: the sandbox not ready, its
 * git state not read since the worker's last activity, uncommitted or untracked files, a Unity batch run of its in
 * flight, or another agent working there on the same branch. Another stopped agent there whose own release is due does
 * not count: they release it together (w656).
 */
export function keptWhy(s: SessionInfo, sb: MachineSandbox, f: PlaceFacts): string | undefined {
  if (sb.status !== 'ready') return `the sandbox is ${sb.status}`;
  const g = sb.git;
  // w1983: unread (its daemon's 2-minute read failed or has not come; lothdesktop/slot5 still said so 10 min after 2e29f29e
  // was stopped at 04:26Z on 2026-10-24): a daemon that saves reads it itself in the save (releaseStep: save), which commits
  // only what is there and refuses, with git's own reason, on another branch.
  if (!g && !f.canSave) return 'its git state is not known yet';
  // The stop that made its release due writes a line of its own (it moves lastActivityAt): the work is what counts (w890,
  // measured live on 2026-10-10: stop 19:29:40Z, release 19:31:40Z, waiting for the daemon's next 2-minute git read).
  if (g && Date.parse(g.at ?? '') < workedAt(s)) return 'its git state has not been read since the worker last worked';
  const over = f.over?.(s);
  // w2358: a pair leg leaves its sandbox on the commit it ran (biscuit/slot2, d54d715f, w2281 done: "the sandbox is on
  // detached HEAD", held from 2026-10-26 11:08Z on). With nothing uncommitted and its work over, nothing of it is there:
  // the commit stays in the worktree's HEAD reflog, and the release names it.
  if (g && g.branch === 'detached HEAD' && !(over && !dirtyOf(sb))) return 'it is not on a branch';
  if (g && g.branch === '?') return 'it is not on a branch';
  // w4608: an agent there on an agent seat (its open work is all not the game's, w1098) works in its own clone and keeps
  // nothing: w4591's stopped timed leg 5d876a0b stayed in lothdesktop/slot2 behind w4397's seated FFU agent, so the
  // message meant to move it resumed it there.
  const other = inSandbox(f, sb.id).find((o) => o.id !== s.id && occupies(o, f.live(o.id), f.now) && !releasable(o, f) && !f.agentOnly?.(o));
  // w2358: for a worker whose work is over, another agent there keeps the sandbox by itself (free() counts it), and a
  // Unity batch run of that sandbox is that agent's (the holder is per sandbox, not per worker: beast/slot2's bfa0f5c7,
  // w2311 and w2325 done, was held by "a Unity batch run of that sandbox is in flight" beside w2337's worker).
  if (over && other) return undefined;
  if (f.unityHolders.includes(`sandbox:${sb.id}`)) return 'a Unity batch run of that sandbox is in flight';
  if (other) return `agent ${other.id} works there too, on the same branch`;
  if (g && !dirtyOf(sb)) return undefined;
  // Its daemon commits and pushes them first (w656), unless its last try failed a moment ago.
  const refused = f.saveRefused?.(sb.id);
  if (refused) return `its uncommitted work could not be saved: ${refused}`;
  if (!g) return undefined;
  if (f.canSave) return undefined;
  const later = f.canSave === false ? " (FF Factory saves them before a release once this machine's daemon is updated)" : '';
  return g.dirty > 0 ? `${g.dirty} uncommitted change(s) there${later}` : `${g.untracked} untracked file(s) there${later}`;
}

/** Whether a sandbox's worktree has anything uncommitted or untracked, as its daemon last read it. */
const dirtyOf = (sb: MachineSandbox) => (sb.git?.dirty ?? 0) > 0 || (sb.git?.untracked ?? 0) > 0;

/**
 * What the release pass does for one worker: release its sandbox (stopped), stop its process first (alive with only
 * a far check-in, or Idle with nothing pending for RELEASE_AFTER_MS or its work over: `due`, so its sandbox stays its
 * until released), take its sandbox back (its check-in is near again and the sandbox is still free and on its branch),
 * or nothing.
 */
export type ReleaseStep = { do: 'release'; why: string; branch: string; save?: boolean; wait?: boolean } | { do: 'stop'; why: string; due?: boolean } | { do: 'reclaim' } | undefined;

/**
 * Why a worker waiting on CI (w846) may give up its sandbox now, or undefined: its requests wait on a CI gate (`ciWait`,
 * Agents.ciWait), its editor is stopped, and its branch has no commit its remote lacks. lothsahn: "When they're waiting
 * for GithubCI with their unity editors off, they should free the slot." The gate clears when the checks finish, green
 * or red (server/blockerWatch.ts), and its worker is resumed within minutes, placed again as any released worker is.
 */
export function ciReleaseWhy(sb: MachineSandbox, ciWait: string | undefined): string | undefined {
  if (!ciWait || sb.unity.state !== 'stopped' || (sb.git?.ahead ?? 0) > 0) return undefined;
  return ciWait;
}

/**
 * Why a worker that waits on something nobody in its sandbox can move may give up its sandbox now (w890), or undefined:
 * its requests wait on a deploy, a person, another request or a pull request merging (`waitOn`, Agents.waitOn), and its
 * branch has no commit its remote lacks. lothsahn, on w889 holding m3's only sandbox after its PR merged while it waited
 * for the portal deploy and a token permission: "Why is w889 holding a slot? It's done with its work and it should free
 * the slot." Unlike CI (ciReleaseWhy), a running editor does not keep it: nothing is about to be read or fixed in it, and
 * the placement that takes the sandbox stops the editor first (as for any release, w656). A Unity batch run of its, and
 * uncommitted work the daemon cannot save, still keep it (keptWhy). The block, the person or the deploy resumes it; it is
 * then placed again like any released worker.
 */
export function waitReleaseWhy(sb: MachineSandbox, waitOn: string | undefined): string | undefined {
  if (!waitOn || (sb.git?.ahead ?? 0) > 0) return undefined;
  return waitOn;
}

/**
 * w3855: a released worker that takes no step whatever its waits, holds and work say (releaseStep): live, a message queued, or
 * no check-in still to come. The release pass skips reading those for it (every released worker the store keeps, most of them).
 */
/**
 * w5260 (lothsahn): why an urgent or frantic worker keeps its sandbox between turns, or undefined. w5186 (frantic, the Build 63
 * release waited on it) ended its turn blocked on CI at 10:18Z, its beast/slot5 was released (w846), normal-priority w5252
 * and w5253 took both free beast sandboxes at about 11:3x, and when CI cleared at 11:46Z its resume sat Queued until a
 * person moved it at 11:57Z. Its process may still stop (releaseDue), but its sandbox stays its, not free and not claimed
 * (shared/agentState.ts holdsSandbox), so the resume lands there in the next drain. Only strictly higher work takes it
 * (w3507 reclaim), and its work being over releases it as for anyone.
 */
export const keepWhy = (p: WorkPriority | undefined): string | undefined => (rankOf(p) >= rankOf('urgent') ? `its work is ${p}: an urgent or frantic worker keeps its sandbox between turns (w5260)` : undefined);

/**
 * A sandbox worker's branch (Agents.branchNow): the one it was released on while released (w5260: its old sandbox may hold
 * another worker's branch since; w5186's move_to at 11:57Z on 2026-11-23 named regress/2026-11-23-station-flight, the next
 * worker's in beast/slot5), else its sandbox's (the daemon's last git read, else the sandbox's own).
 */
export function workerBranch(i: Pick<SessionInfo, 'placeReleased'>, sb: Pick<MachineSandbox, 'branch' | 'git'> | undefined): string | undefined {
  if (i.placeReleased?.branch) return i.placeReleased.branch;
  const b = sb?.git?.branch && sb.git.branch !== 'detached HEAD' ? sb.git.branch : sb?.branch;
  return b || undefined;
}

/**
 * The branch a moved request is handed over with (stop_agent move_to, w1600) and the line about its open pull request (w5260):
 * its worker's branch (workerBranch), else its open pull request's head.
 */
export function moveBranchOf(branch: string | undefined, w: Pick<WorkItem, 'prs'>): { branch?: string; line: string } {
  const pr = w.prs?.find((p) => p.state === 'open');
  const line = pr ? `Its open pull request: ${pr.repo}#${pr.number}${pr.head ? ` (branch ${pr.head})` : ''}. ` : '';
  const own = branch ?? pr?.head;
  return { ...(own ? { branch: own } : {}), line };
}

export const staysReleased = (s: Pick<SessionInfo, 'wakeAt' | 'queuedSend'>, live: boolean, now: number) =>
  live || !s.wakeAt || !!s.queuedSend || Date.parse(s.wakeAt) <= now - OVERDUE_MS;

export function releaseStep(s: SessionInfo, sb: MachineSandbox | undefined, f: PlaceFacts & { workOver?: string; keepLive?: string; claimedBy?: string; ciWait?: string; waitOn?: string; liveHold?: string; pairHold?: string; reclaim?: string; keep?: string }): ReleaseStep {
  if (s.kind !== 'worker' || !s.machineId || !s.machineSandbox || !sb) return undefined;
  // Its Live view is up while it waits on a person (w1582, LIVE_HOLD_MS): neither stopped nor released, so the person's
  // words reach it at once and the editor behind the view stays its. Its work being over ends the hold (Agents.liveHold).
  if (f.liveHold && !s.placeReleased) return undefined;
  // A leg of a pair run under way (w2305): neither stopped nor released until the run is over or re-queued, whatever its
  // check-in, its wait on its partner or its idle time say (Agents.pairHold).
  if (f.pairHold && !s.placeReleased) return undefined;
  const live = f.live(s.id);
  const far = farWhy(s, f.now, f.workOver);
  // Waiting on CI (w846), else on a deploy, a person or another request (w890): its sandbox may go at once.
  const ci = ciReleaseWhy(sb, f.ciWait) ?? waitReleaseWhy(sb, f.waitOn);
  if (s.placeReleased) {
    // While its CI runs, or it waits on a deploy or a person, it stays released (w846, w890): its check-in, its unblock or a message places it again.
    if (f.ciWait || f.waitOn) return undefined;
    // Its check-in is near again: back to its own sandbox, while that is still free and on its branch.
    if (staysReleased(s, live, f.now) || far) return undefined;
    if (s.placeReleased.sandbox !== sb.id || sb.status !== 'ready' || sb.git?.branch !== s.placeReleased.branch || (f.claimedBy && f.claimedBy !== s.id)) return undefined;
    const taken = inSandbox(f, sb.id).some((o) => o.id !== s.id && occupies(o, f.live(o.id), f.now));
    return taken ? undefined : { do: 'reclaim' };
  }
  if (live) {
    // Nothing running, nothing queued, nothing unanswered (keepLive), no permission open.
    if (s.status !== 'idle' || s.pendingPermissions.length || s.queuedSend || f.keepLive) return undefined;
    const st = agentState(s, undefined, f.now);
    let step: ReleaseStep;
    // Only a check-in pending, and it is far (or for work that is over).
    if (st.state === 'between_turns') step = st.kind === 'timer' && far ? { do: 'stop', why: far } : st.kind === 'timer' && ci ? { do: 'stop', why: ci, due: true } : undefined;
    else if (st.state === 'idle') {
      // Idle with nothing pending at all (w656: w650 waiting for a deploy, with no check-in): a message resumes it.
      const idle = f.now - Date.parse(s.lastActivityAt);
      const why = f.workOver ? `its work is over: ${f.workOver}` : ci ?? (idle >= RELEASE_AFTER_MS ? `idle for ${span(idle)} with no check-in` : undefined);
      step = why ? { do: 'stop', why, due: true } : undefined;
    }
    // w5260: an urgent or frantic worker's process may stop as for anyone (a stopped worker due a release holds its sandbox,
    // holdsSandbox), but nothing stops it for its sandbox's sake: higher work's reclaim below still does.
    // w3507: higher queued work takes its sandbox (server/priorityReclaim.ts): whatever its check-in or idle time, but never
    // with a background job of its running (stopping its process would end it).
    if (!step && f.reclaim && !(st.state === 'between_turns' && st.kind === 'job')) step = { do: 'stop', why: f.reclaim, due: true };
    return step && (f.agentOnly?.(s) || !keptWhy(s, sb, f)) ? step : undefined;
  }
  if (s.status !== 'stopped' || s.pendingPermissions.length) return undefined;
  // Waiting on CI, a deploy or a person (w846, w890): released whatever its check-in, which places it again when it comes.
  // w3507: or higher queued work takes it (priorityReclaim.ts): its unpushed commits stay in the machine's repository, and the
  // switch that hands the sandbox over pushes them first (switchBranch), so they need not be pushed before.
  const waits = s.queuedSend || (f.keep && !f.workOver) ? undefined : ci;
  // w5260: an urgent or frantic worker keeps its sandbox through every wait between turns (keepWhy); only higher work's
  // reclaim (w3507) or its work being over releases it.
  const why = waits ?? (f.keep && !f.workOver ? undefined : releaseWhy(s, f.now, f.workOver)) ?? (s.queuedSend ? undefined : f.reclaim);
  if (!why) return undefined;
  // w4738: released while it waits, its resume waits a while for its own computer before a room move (resumeMove.ts homeWait).
  const wait = waits ? { wait: true } : {};
  // w2358: a worker on an agent seat (w1098: dafd0fe0's w2191 beside d54d715f in biscuit/slot2) has no work in the game
  // tree: what is there (its branch, uncommitted files, a batch run) is the sandbox's other agents', never its to keep.
  if (f.agentOnly?.(s)) return { do: 'release', why, branch: sb.git?.branch ?? sb.branch, ...wait };
  if (keptWhy(s, sb, f)) return undefined;
  // w1983: with its git state unread, the save reads it (keptWhy): on the sandbox's own branch.
  return { do: 'release', why, branch: sb.git?.branch ?? sb.branch, ...(dirtyOf(sb) || !sb.git ? { save: true } : {}), ...wait };
}

/** Whether `sb` is on `branch`: an agent there works on that branch, as the released worker did with it (w656). */
const sameBranch = (sb: MachineSandbox, branch: string) => sb.git?.branch === branch;

/** w11587: the daemon refused `s` a start in `sandbox` a short while ago (placeReleased.refused). */
const refusedThere = (s: SessionInfo, sandbox: string, now: number): boolean => !!s.placeReleased?.refused && s.placeReleased.sandbox === sandbox && now - Date.parse(s.placeReleased.at) < RETRY_FAILED_MS;

/**
 * Whether a released worker `s` may be placed in `sb`: ready, no other agent there, not claimed for another, no
 * uncommitted change (a switch refuses one), no Unity batch run, and not a sandbox a placement just failed in.
 */
function usable(s: SessionInfo, sb: MachineSandbox, f: PlaceFacts, taken: ReadonlyMap<string, string>, failed: (sandbox: string) => boolean): boolean {
  if (sb.status !== 'ready' || refusedThere(s, sb.id, f.now)) return false;
  // Another agent's old host still runs there while its daemon stops it (w799).
  if (sb.lingering?.some((l) => l.sessionId !== s.id)) return false;
  if (sb.kept && s.placeReleased?.sandbox !== sb.id) return false; // w11563: an unknown worker's work may be there
  const by = taken.get(sb.id);
  if (by && by !== s.id) return false;
  if ((sb.git?.dirty ?? 0) > 0 || f.unityHolders.includes(`sandbox:${sb.id}`) || failed(sb.id)) return false;
  // Agents there on its own branch share it (w656: stopped workers of one sandbox released it together); new work in a
  // released sandbox is always switched to a fresh branch first (handOverBranch).
  if (sameBranch(sb, s.placeReleased!.branch)) return true;
  if (f.occupied) return !(f.occupied.get(sb.id) ?? []).some((id) => id !== s.id);
  return !f.sessions.some((o) => o.id !== s.id && o.machineSandbox === sb.id && occupies(o, f.live(o.id), f.now));
}

/**
 * Where a released worker resumes on machine `m`, or why it waits: its own sandbox when usable (as it is, on its
 * branch, or switched back to it), else another usable one, an editor that is not running first (it is stopped for the
 * switch). Its branch checked out in a sandbox it cannot use (git allows a branch in one worktree only) means it waits.
 */
export function placeFor(s: SessionInfo, m: Pick<Machine, 'id' | 'sandboxes'>, f: PlaceFacts, taken: ReadonlyMap<string, string> = new Map(), failed: (sandbox: string) => boolean = () => false): { sandbox: MachineSandbox } | { wait: string } {
  const r = s.placeReleased!;
  // w5924: a light agent folder has no game checkout to switch, so a game worker never resumes in one.
  const sbs = gameSandboxes(m.sandboxes);
  const ok = (sb: MachineSandbox) => usable(s, sb, f, taken, failed);
  const own = sbs.find((x) => x.id === r.sandbox);
  if (own && ok(own)) return { sandbox: own };
  const holder = sbs.find((x) => x.git?.branch === r.branch);
  if (holder && ok(holder)) return { sandbox: holder };
  if (holder) return { wait: `its branch ${r.branch} is checked out in ${m.id}/${holder.id}, which is in use; it goes there or elsewhere once that frees` };
  const rank = (x: MachineSandbox) => (x.unity.state === 'stopped' ? 0 : 1);
  const other = sbs.filter(ok).sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id))[0];
  if (other) return { sandbox: other };
  return { wait: `no sandbox on ${m.id} is free (its own, ${r.sandbox}, took other work after it was released: ${r.why}); the next one to free there is its, ahead of new work` };
}

/**
 * Where a released worker whose work is not the game's resumes on machine `m` (w1135, the w1098 rule: FF Factory, FFBox or
 * another repo's work runs in its own clone and needs an agent seat, not a game sandbox): its own sandbox while it has a
 * seat (fewer than `max` agents there), else the sandbox with the most seats free; nothing is switched or stopped there.
 * b3327616 (w1097, ff-factory work) waited for a free lothdesktop sandbox on 2026-10-12 while 7 of its 10 seats were free.
 */
export function seatFor(s: SessionInfo, m: Pick<Machine, 'id' | 'sandboxes'>, f: PlaceFacts, max: number): { sandbox: MachineSandbox } | { wait: string } {
  // w5924: a seat is in a game sandbox; a light folder is one worker's own (it resumes in its own one before this).
  const sbs = gameSandboxes(m.sandboxes).filter((sb) => sb.status === 'ready' && !refusedThere(s, sb.id, f.now) && !sb.lingering?.some((l) => l.sessionId !== s.id) && (!sb.kept || s.placeReleased?.sandbox === sb.id));
  const agents = (sb: MachineSandbox) => f.sessions.filter((o) => o.id !== s.id && o.machineSandbox === sb.id && occupies(o, f.live(o.id), f.now)).length;
  const own = sbs.find((x) => x.id === s.placeReleased!.sandbox);
  if (own && agents(own) < max) return { sandbox: own };
  const other = sbs.filter((x) => agents(x) < max).sort((a, b) => agents(a) - agents(b) || a.id.localeCompare(b.id))[0];
  return other ? { sandbox: other } : { wait: `no agent seat is free on ${m.id} (every sandbox has ${max} agents); its work needs only a seat (w1098), and it takes the first that frees` };
}

/** The line that tells a worker its uncommitted work was committed for it before its sandbox was released (w656). */
export function savedNote(w: NonNullable<SessionInfo['savedWork']>): string {
  const pushed = w.sideRef
    ? `not pushed to \`${w.branch}\`, because your pull request's CI ran and a push there would have cancelled the run (w5067): origin has it on the side branch \`${w.sideRef}\`, and your branch here is a commit ahead of origin until you push`
    : w.pushed ? 'and pushed it' : 'not pushed yet (the next switch away pushes it)';
  return `[saved] While you were stopped, FF Factory committed your uncommitted work (${w.files} file(s), new ones included) on your branch \`${w.branch}\` as ${w.sha}, ${pushed}, so your sandbox could take other work. \`git reset HEAD~1\` gives it back uncommitted if that commit is still on top; or keep it and go on.`;
}

/**
 * The line that tells a worker its Live view ended while it was stopped (w1582), put before the message that resumes it:
 * the person may be opening the view to steer the art, and only the agent can stage it again.
 */
export function liveLostNote(l: NonNullable<SessionInfo['liveLost']>): string {
  const knobs = l.materials.length ? `materials ${JSON.stringify(l.materials)}, ` : '';
  return `[live view] Your Live view ended while you were stopped (${utcTime(l.at)}): your sandbox was released because ${l.why}, so the view could no longer show your game. The person may be opening it now to steer the art by talking to you. Before you answer, stage it again: your sandbox's editor up (mcp__machine__unity start), the scene and the asset on screen in play mode, the HUD hidden, the camera where they should look; then live_view start (${knobs}fps ${l.fps}, width ${l.width}) and say in your reply that it is streaming again.`;
}

/** The line that tells a moved worker where it is now, put before the message that resumes it. */
export function movedNote(m: Pick<Machine, 'id'>, from: NonNullable<SessionInfo['movedFrom']>, to: Pick<MachineSandbox, 'id' | 'path'>): string {
  const branch = from.branch;
  // w11587: before the texts below, which say its files are where it left them or gone.
  if (from.refused && from.light) {
    return `[moved] Your computer refused to start you in ${m.id}/${from.sandbox} (\`${from.path}\`): ${from.why}. You work in a new, empty light agent folder of your own now, ${m.id}/${to.id} (\`${to.path}\`). The old folder was not deleted by this move, but it is another portal's or may hold another worker's files: read there what you need of your own, and change, commit or delete nothing in it. Clone what you need here and check out your branch. Your temp folder ($TMPDIR) is as you left it.`;
  }
  // w5924: agent-only work resumes in a light agent folder of its own.
  if (from.retired !== undefined) {
    return `[moved] While you were stopped your light agent folder ${m.id}/${from.sandbox} (\`${from.path}\`) is gone: ${from.why}. You work in a new, empty one now, ${m.id}/${to.id} (\`${to.path}\`). ${from.retired ? `The old one held, each on its remote or where this says: ${from.retired}. Clone what you need again here and check out the branch you were on.` : `What it held was not recorded: clone what you need again here and check out your branch; files you had outside a repository, if any, are in your temp folder, in the newest of the folders named \`from-${from.sandbox}\` or \`from-${from.sandbox}-<number>\`.`} Paths into the old folder are dead, or another worker's by now. Your temp folder ($TMPDIR) and what is in it are as you left them. Files people attached are fetched again by id (fetch_attachment). Then carry on.`;
  }
  if (from.light) {
    return `[moved] Your work needs only an agent slot, so you now work in a light agent folder of your own, ${m.id}/${to.id} (\`${to.path}\`), not in the game sandbox ${m.id}/${from.sandbox} (${from.why}). It is a plain folder: no game checkout and no Unity editor. Your temp folder ($TMPDIR) and the clones in it are as you left them; keep working in them, or clone into this folder. Nothing of yours in the game sandbox was moved: if you left files there, commit and push them from that sandbox's path only if they are yours. FFU builds still take an ffu slot (\`ffu-slot take\`).`;
  }
  // w1135: work that is not the game's resumes on an agent seat, beside whoever works in that sandbox now.
  if (from.shared) {
    const where = from.sandbox === to.id ? `You resume in it again, beside the agent that works there now` : `You resume in sandbox ${m.id}/${to.id} (\`${to.path}\`), beside the agent that works there`;
    return `[moved] While you were stopped your sandbox ${m.id}/${from.sandbox} went to other work (it was released because ${from.why}). Your work is not the game's, so it needs only an agent seat, not a free sandbox (w1098). ${where}. Its game tree is that agent's, on its own branch: do not edit, commit, stash, switch branches or start Unity there. Work in your own clone in your temp folder, as before; your game branch \`${branch}\` is untouched. Then carry on.`;
  }
  return `[moved] While you were stopped your sandbox ${m.id}/${from.sandbox} went to other work (it was released because ${from.why}). You work in sandbox ${m.id}/${to.id} now: \`${to.path}\`, on your branch \`${branch}\`, checked out here with all its commits. Work only in this folder from now on; \`${from.path}\` is another worker's. Your Unity editor is this sandbox's (\`${unityInstanceName(to.path)}\`): set_active_instance again with that name before any Unity call; its first start here recompiles what differs. Then carry on.`;
}

export interface PlaceAgainDeps {
  sessions: () => Iterable<SessionInfo>;
  machine: (id: string) => Machine | undefined;
  /** Every machine, for the save of sandboxes nobody holds (w2358, orphanSave); absent in tests that do not need it. */
  machines?: () => Iterable<Machine>;
  isLive: (id: string) => boolean;
  online: (machineId: string) => boolean;
  /** Unity slot holders with a batch run granted or waiting on the machine ("sandbox:<id>"). */
  unityHolders: (machineId: string) => string[];
  /** Why its work is over (its requests closed or with another worker), or undefined. */
  workOver: (s: SessionInfo) => string | undefined;
  /** Why it waits on CI (its requests blocked on a CI gate, Agents.ciWait, w846), or undefined. */
  ciWait?: (s: SessionInfo) => string | undefined;
  /** Why it waits on a deploy, a person, another request or a pull request merging, nothing else (Agents.waitOn, w890), or undefined. */
  waitOn?: (s: SessionInfo) => string | undefined;
  /**
   * Which of two released workers waiting for a sandbox resumes first (w1099): by their requests' priority, then the oldest
   * request (Agents.resumeOrder). Unset, or a tie: session id order.
   */
  order?: (a: SessionInfo, b: SessionInfo) => number;
  /**
   * Whether a worker's open requests are all work that is not the game's (w1098 `needs: 'agent'`: FF Factory, FFBox, another
   * repo's), so it resumes on an agent seat (seatFor), not a game sandbox (w1135). Unset: every worker is game work.
   */
  agentOnly?: (s: SessionInfo) => boolean;
  /**
   * w8420, w8509: the first of an agent-only worker's open requests that its computer's work settings bar (shared/capacity.ts
   * barredWorkOf: noBuildWork bars FFU work, a timed run, a player build, Live view or window work, all of which
   * `needs: 'agent'` may be; noGpuWork the GPU ones; noLoadTests timed runs and load tests), or undefined when none is. Such a
   * worker is never resumed there. Unset: none.
   */
  barredWork?: (s: SessionInfo) => WorkBar | undefined;
  /**
   * Sandboxes of a machine kept for a worker on its way there (w1668: an urgent release's builder moving into slot1,
   * BuildPlans.seats): sandbox to session id. Nobody else is placed there meanwhile, and no new work starts there.
   */
  reserved?: (machineId: string) => ReadonlyMap<string, string>;
  /** How many agents a sandbox of the machine takes (its pool's max_agents_per_sandbox; default 2). */
  seats?: (machineId: string) => number;
  /**
   * w5924: whether the machine's daemon makes light agent folders, and making one (MachineManager.createLightFolder): an
   * agent-only worker resumes in its own light folder there, or moves into a new one from a game sandbox. Unset: seatFor.
   */
  light?: (machineId: string) => boolean;
  makeLight?: (machineId: string, why: string) => Promise<MachineSandbox>;
  /** w5924: delete an empty light folder (MachineManager.deleteLightFolder); its daemon refuses one that holds unpushed work. */
  dropLight?: (machineId: string, id: string, sweep: LightSweepAsk) => Promise<unknown>;
  /** w11545: whether a worker also had requests that are in another portal now (Store.split), so a folder it was in may hold that portal's work. */
  split?: (s: SessionInfo) => boolean;
  /** w11250: the rollout after a deploy is updating this computer's daemon now: it restarts within minutes, and a check it runs is lost with it. */
  daemonUpdating?: (machineId: string) => boolean;
  /** w10896 (server/folderSaves.ts): what the ledger says of a light folder's unsaved work. An open request on it keeps it; a state a closed one cleared may go now. */
  lightSaving?: () => (machineId: string, id: string) => { open?: string; cleared?: string };
  /** w10896: a finished worker's folder was refused for `why`: the words to report, and whether to ask again soon, and whether a person is to hear it now (Kept). */
  lightUnsaved?: (machineId: string, sb: MachineSandbox, why: string) => { why: string; soon?: true; person?: boolean };
  /** w6993: config lightSweepLeft, read live (lightSweepLeftMode; unset is "on", w7077). */
  lightSweepLeft?: () => unknown;
  /** w11377: config looseAttachments, read live (looseAttachmentsMode; unset is "warn"). */
  looseAttachments?: () => unknown;
  /** w10659: the computer's limit on light folders (server/lightCap.ts), or undefined where its daemon cannot retire one. */
  lightCap?: (m: Machine) => { mode: LightCapMode; cap: number; early?: LightCapMode; loose?: LightCapMode } | undefined;
  /** w10897: when the oldest message that waits for this worker was queued (ms). */
  queuedSince?: (id: string) => number | undefined;
  /** w10897: why no agent may start a turn on the computer now (its agent limit), or undefined: no folder is made for one that could not start in it. */
  agentsFull?: (m: Machine, coming: number) => string | undefined;
  /** w11604: the workers with a message in the send queue; `refusedAt`: when their computer's daemon last refused that start (ms). */
  waiting?: () => Iterable<{ info: SessionInfo; refusedAt?: number }>;
  /** w11604: whether a start sent to the computer has no report from its daemon yet. */
  startPending?: (machineId: string) => boolean;
  /** w11604: the computer's free disk and its warning line (Machines.diskRoom) for a new light folder of this worker's; undefined: not known, or not asked of it. */
  disk?: (info: SessionInfo, machineId: string) => { freeBytes: number; warnGB: number } | undefined;
  /** w10659: delete the light folder of workers with open work; the daemon also refuses what a new clone would lack. Its answer lists what the folder held. */
  retireLight?: (machineId: string, id: string, loose?: { session: string; mode: 'warn' | 'on' }) => Promise<string>;
  /** Run the release pass again soon (a worker was just stopped to release its sandbox: w890 frees it within a minute of its turn's end). */
  soon?: () => void;
  /** Runs a release pass (w2026): AgentManager indexes the requests by worker for its length, so workOver, ciWait and waitOn read a worker's own requests, not all of them. */
  pass?: <T>(run: () => T) => T;
  /** w11384: warms the waitOn live-state cache in slices before the per-session release loop so waitOn does not hold a stretch for 0.4–0.5 s. */
  warmWaitLive?: () => Steps<void>;
  /** Why a live idle worker must keep its process, its check-in aside (Agents.keepIdle without the wake), or undefined. */
  keepLive: (id: string) => string | undefined;
  /** Why it keeps its process and sandbox for its Live view while it waits on a person (Agents.liveHold, w1582), or undefined. */
  liveHold?: (s: SessionInfo) => string | undefined;
  /**
   * w10825: optional subset of sessions that may occupy, hold, or wait for a sandbox (non-dormant + queued), used by
   * sessionsOn() to avoid scanning ~15k permanently-dormant historical sessions on every claims/placement pass.
   */
  relevantSessions?: () => Iterable<SessionInfo>;
  /** Why it keeps its sandbox as a leg of a pair run under way (Agents.pairHold, w2305), or undefined. */
  pairHold?: (s: SessionInfo) => string | undefined;
  /**
   * Its sandbox was released (or it is released) while a Live view of it runs (w1582): stop the view, which would otherwise
   * show whatever that sandbox's editor shows next, another worker's game included, and record it so its next message asks
   * it to stage the view again (SessionInfo.liveLost). Nothing when it has no view.
   */
  liveLost?: (s: SessionInfo, why: string) => void;
  /** Whether a message to it waits in the send queue. */
  queued: (id: string) => boolean;
  /** `folder`: for its light agent folder's sake (w10897), not its game sandbox's. */
  stopLive: (id: string, why: string, folder?: boolean) => void;
  stopEditor: (machineId: string, sandbox: string) => Promise<unknown>;
  switchBranch: (machineId: string, branch: string, sandbox: string) => Promise<{ notes: string[] }>;
  save: (s: SessionInfo) => void;
  saveMachine: (m: Machine) => void;
  note: (sessionId: string, text: string) => void;
  /** Deliver what waits in the send queue (SessionManager.drain). */
  drain: () => void;
  /** Sandboxes were released: capacity may have freed for queued work (w656). */
  freed?: (what: string) => void;
  /** Whether the machine's daemon saves uncommitted work (MachineManager.canSaveWork, w656). */
  canSave?: (machineId: string) => boolean;
  /** Commit and push a sandbox's uncommitted work on a branch, on its machine (MachineManager.saveWork, w656). */
  saveWork?: (machineId: string, sandbox: string, branch: string, message: string, sessionId?: string) => Promise<SaveResult>;
  report?: (text: string) => void;
  now?: () => number;
  /**
   * w3507 (server/priorityReclaim.ts): queued game work by priority, with the computers one free sandbox would make room on.
   * Read once a pass: claims() and answer() read the pass's copy, since computing it reads free(), which reads claims().
   */
  pressure?: () => readonly Pressure[];
  /** w10866: whether request `id` is still Queued, asked again when the pass let the event loop go after it picked a sandbox for it. */
  workQueued?: (id: string) => boolean;
  /** w6432: requests whose start failed a moment ago (Agents.failedStartPressure), as pressure on the computer they were started on. */
  failedStarts?: () => readonly Pressure[];
  /**
   * w3588: each Queued pair run (Agents.pairPlan) with the computers where one free sandbox lets it start, read once a pass
   * as pressure is. A released worker of no higher priority yields such a computer to it: it neither claims it nor holds it
   * again for its check-in.
   */
  pairWants?: () => readonly PairWant[];
  /** w10866: runs read-only `fn` with every computer's places worked out once (Agents.withPlacesOnce). */
  placesOnce?: <T>(fn: () => T) => T;
  /** w3507: the highest priority of a worker's open requests, or undefined for none. */
  priorityOf?: (s: SessionInfo) => WorkPriority | undefined;
  /** w3507: why a worker's sandbox is never taken for higher work now (a pair or timed leg, the release lane, a bench lock, a Live view, ...), or undefined. */
  reclaimHold?: (s: SessionInfo, sb: MachineSandbox) => string | undefined;
  /** w3507: a sandbox was taken for queued work (released, or a mid-turn worker asked to yield): the ledger lines and the orchestrators'. */
  reclaimed?: (e: { work: string; machine: string; sandbox: string; sessions: SessionInfo[]; why: string; preempt: boolean; released: boolean }) => void;
  /** w3507: why no sandbox may be taken for queued work `work`, for its Queued line (undefined: it took one or has room). */
  reclaimNone?: (work: string, why: string | undefined) => void;
  /** w3507: a message to a worker (a mid-turn one reads it between tool calls; a released one's waits in the send queue). */
  tell?: (sessionId: string, text: string) => void;
  /**
   * w5260: whether a released urgent or frantic worker's resume found no other computer to move to (Agents.roomMove): then
   * its resume may pre-empt a mid-turn low or normal worker on its own computer at a safe point, as urgent queued work does.
   */
  resumePreempt?: (s: SessionInfo) => boolean;
  /**
   * w5260: whether one of the worker's open requests waits on a pair run of its own (WorkItem.pair.for). Such a worker is
   * released as before, urgent or not: the pair run needs room, and w665's worker once held m3's only sandbox while its
   * pair run waited for one (w1945).
   */
  waitsOnPair?: (s: SessionInfo) => boolean;
  /** w3507: a worker's open request ids, for the line a pre-empted worker ends its turn with. */
  requestsOf?: (s: SessionInfo) => string[];
}

/** w3507: a reclaimed worker is placed again: its protection (RECLAIM_PROTECT_MS) counts from now. */
function backFrom(s: SessionInfo, now: number) {
  if (s.reclaimed && !s.reclaimed.backAt) s.reclaimed.backAt = new Date(now).toISOString();
}

/** w3507: a sandbox being taken for queued work: the request, its priority, the workers there, since when. */
interface Reclaim {
  work: string;
  priority: WorkPriority;
  machine: string;
  sandbox: string;
  sessions: string[];
  at: number;
  preempt: boolean;
  why: string;
  /** Its sandbox was released (the ledger heard it once). */
  released?: boolean;
  /** w5260: it frees the sandbox for this released worker's resume (Pressure.resume). */
  resume?: string;
}

/** w3588: a Queued pair run and the computers where one free sandbox lets it start (PlaceAgainDeps.pairWants). */
export interface PairWant {
  work: string;
  priority: WorkPriority | undefined;
  machines: string[];
}

/** A worker whose first turn has not begun: queued at the agent cap or waiting for its sandbox. */
export const neverRan = (info: Pick<SessionInfo, 'turns' | 'sdkSessionId'>): boolean => info.turns === 0 && !info.sdkSessionId;

export class PlaceAgain {
  private readonly d: PlaceAgainDeps;
  /** Placements under way: session id to the machine and sandbox it is being put in. */
  private readonly placing = new Map<string, { machine: string; sandbox: string }>();
  /** "<session>/<sandbox>" to when a placement there failed. */
  private readonly failed = new Map<string, number>();
  /** "<machine>/<sandbox>" saves under way (w656). */
  private readonly saving = new Set<string>();
  /** w5924: light agent folders being deleted, and when a delete was refused (unpushed work), by "<machine>/<folder>". */
  private readonly dropping = new Set<string>();
  private readonly dropRefused = new Map<string, LightRefusal>();
  /** w11377: last observed looseAttachments mode; a live change clears dropRefused so kept folders are checked again at once. */
  private lastLooseAttachments?: string;
  /** w10896: the cleared state each light folder was last asked to go in, so one refused for another reason waits LIGHT_RETRY_MS as ever. */
  private readonly clearedTried = new Map<string, string>();
  /** w6993: the light folders (machine/id@createdAt) lightSweepLeft "warn" has journalled as ones "on" would delete. */
  private readonly leftWarned = new Set<string>();
  /** w10659: "<machine>/<folder>" being retired (each is in `dropping` too), when a retire of it was refused, and the folders last journalled per computer in warn mode. */
  private readonly retiring = new Set<string>();
  private readonly retireRefused = new Map<string, LightRefusal>();
  /** w10895: why each light folder that is over its computer's limit, or numbered above it, stays (lightKept), and what was last journalled of them. */
  private readonly lightStays = new Map<string, Map<string, LightKept>>();
  private readonly staysSaid = new Map<string, { text: string; at: number }>();
  private readonly retireWarned = new Map<string, string>();
  /** w10897: the folders last journalled per computer as ones `early` "on" would free. */
  private readonly earlyWarned = new Map<string, string>();
  /** "<machine>/<sandbox>" to when and why its last save failed. */
  private readonly saveFailed = new Map<string, { at: number; why: string }>();
  /** Saves under way, for tests to wait on. */
  readonly pending = new Set<Promise<void>>();
  /**
   * During a release pass, each machine's claims, computed once (w2026): the pass asked claimedBy for every released worker,
   * and each ask sorted all the machine's waiting workers again (37 s stalls of the portal on 2026-10-24, its stall profile:
   * tick > claimedBy > claims > facts). A machine's entry goes when the pass does something there.
   */
  private claimsMemo?: Map<string, Map<string, string>>;
  /**
   * w3843: within a claims memo, each machine's placed sessions (facts().sessions), grouped in one pass over the store. After
   * the 2026-11-09 13:03Z restart every facts() filtered all of the store's sessions again (stall profile: facts, 10-17 s
   * portal blocks); a pass asked it hundreds of times. Goes with claimsMemo: a machine's entry with its claims.
   */
  private sessionsMemo?: Map<string, SessionInfo[]>;
  /** w3843: d.agentOnly by session within a claims memo (it reads the ledger, which nothing in a memo changes: a send runs outside it). */
  private agentOnlyMemo?: Map<string, boolean>;
  /** w3843: bumped by every change answer() and a placement make (placing, failed, a worker back in place): a drain's memo goes. */
  private changes = 0;
  /** w3507: the pass's queued game work (PlaceAgainDeps.pressure), read by claims() and answer() between passes. */
  private pressureNow: readonly Pressure[] = [];
  /** w3588: the pass's Queued pair runs that one free sandbox would start (PlaceAgainDeps.pairWants). */
  private pairsNow: readonly PairWant[] = [];
  /** w10866: a sliced pass is under way; another was asked for meanwhile; its stretches so far; the portal closed. */
  private passing = false;
  private passAgain = false;
  private stretch = 0;
  private closed = false;
  /** w3507: sandboxes being taken for queued work, by request id. */
  private readonly reclaims = new Map<string, Reclaim>();
  /** w3507: "<machine>/<sandbox>" to when a reclaim of it lapsed without freeing it: another is tried (RECLAIM_STANDS_MS). */
  private readonly missed = new Map<string, number>();

  constructor(d: PlaceAgainDeps) {
    this.d = d;
  }

  /** w6432: when each warn-only line (warnOnce) was last logged, by its key. */
  private readonly warned = new Map<string, number>();

  /**
   * w6432: the queued game work (or a start that just failed) of strictly higher rank than `mine` that a free game sandbox
   * on `machineId` is for (priorityReclaim.ts outrankedOn), from the pass's pressure. Undefined: none.
   */
  outranking(mine: number, machineId: string): Pressure | undefined {
    const failed = this.d.failedStarts?.() ?? [];
    if (!this.pressureNow.length && !failed.length) return undefined;
    return outrankedOn([...this.pressureNow, ...failed], mine, machineId);
  }

  /** w6432: log a warn-only line once per key in 10 minutes, so a decision taken every pass is not logged every pass. */
  warnOnce(key: string, line: string): void {
    const now = this.now();
    const was = this.warned.get(key);
    if (was !== undefined && now - was < 10 * 60_000) return;
    if (this.warned.size > 500) for (const [k, at] of this.warned) if (now - at >= 10 * 60_000) this.warned.delete(k);
    this.warned.set(key, now);
    console.warn(line);
  }

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /**
   * w6381: facts() by its sessions list: within a claims memo that list is the memo's own (sessionsOn), so a machine's facts are
   * made once until claimsChanged; outside one every call filters afresh and gets a new list. describeAllSandboxes asked facts
   * per agent line, 0.7 s of its 1.8 s block at 10:44Z on 2026-11-27 (stall profile: facts, inSandbox).
   */
  private readonly factsMemo = new WeakMap<SessionInfo[], PlaceFacts>();
  /** w6381: how many times claims() worked a machine's claims out (not a memo hit), for the tests. */
  claimsMade = 0;

  private facts(machineId: string): PlaceFacts {
    const sessions = this.sessionsOn(machineId);
    const kept = this.claimsMemo && this.factsMemo.get(sessions);
    if (kept) return kept;
    const made = this.factsOf(machineId, sessions);
    if (this.claimsMemo) this.factsMemo.set(sessions, made);
    return made;
  }

  private factsOf(machineId: string, sessions: SessionInfo[]): PlaceFacts {
    return {
      sessions,
      live: this.d.isLive,
      unityHolders: this.d.unityHolders(machineId),
      now: this.now(),
      over: this.d.workOver,
      waitOf: (s) => this.d.ciWait?.(s) ?? this.d.waitOn?.(s),
      ...(this.d.agentOnly ? { agentOnly: this.agentOnly } : {}),
      ...(this.d.canSave ? { canSave: this.d.canSave(machineId) } : {}),
      saveRefused: (sandbox) => {
        const x = this.saveFailed.get(`${machineId}/${sandbox}`);
        return x && this.now() - x.at < RETRY_FAILED_MS ? x.why : undefined;
      },
      reclaiming: (id) => this.reclaimOf(id)?.why,
    };
  }

  /** The sessions placed on `machineId`, in store order: grouped once per claims memo (w3843), else filtered now. */
  private sessionsOn(machineId: string): SessionInfo[] {
    const src = () => (this.d.relevantSessions ? this.d.relevantSessions() : this.d.sessions());
    const memo = this.sessionsMemo;
    if (!this.claimsMemo || !memo) return [...src()].filter((s) => s.machineId === machineId && s.machineSandbox);
    const had = memo.get(machineId);
    if (had) return had;
    if (!memo.size) {
      for (const s of src()) if (s.machineId && s.machineSandbox) (memo.get(s.machineId) ?? memo.set(s.machineId, []).get(s.machineId)!).push(s);
      const all = memo.get(machineId) ?? [];
      memo.set(machineId, all);
      return all;
    }
    // Its entry went (releasePass did something there): only its own sessions are read again.
    const out = [...src()].filter((s) => s.machineId === machineId && s.machineSandbox);
    memo.set(machineId, out);
    return out;
  }

  /** w3843: how many placement changes answer() and placements have made: a caller's memo of places and claims goes when it moves. */
  get gen(): number {
    return this.changes;
  }

  /** w3843: within a claims memo, everything computed goes (a worker was sent, moved or placed): the next asks compute afresh. */
  claimsChanged(): void {
    this.claimsMemo?.clear();
    this.sessionsMemo?.clear();
    this.agentOnlyMemo?.clear();
  }

  /** d.agentOnly, read once per session within a claims memo (w3843: Agents.workIdsOf scans every request for each ask). */
  private readonly agentOnly = (s: SessionInfo): boolean => {
    const read = this.d.agentOnly;
    if (!read) return false;
    const memo = this.agentOnlyMemo;
    if (!memo) return read(s);
    let v = memo.get(s.id);
    if (v === undefined) memo.set(s.id, (v = read(s)));
    return v;
  };

  private failedIn(id: string) {
    return (sandbox: string) => this.now() - (this.failed.get(`${id}/${sandbox}`) ?? -Infinity) < RETRY_FAILED_MS;
  }

  /**
   * Sandboxes of a machine spoken for by released workers waiting to resume: those being placed, then for each worker
   * whose message waits (by its requests' priority, then the oldest request, w1099; then id), the sandbox it would get.
   * Not free for new work (Agents.free).
   */
  claims(machineId: string): Map<string, string> {
    const memo = this.claimsMemo?.get(machineId);
    if (memo) return memo;
    this.claimsMade++;
    return timedCost(this.claimsCost, () => this.claimsWork(machineId));
  }

  /** w6428: time spent in claims() work, outermost calls only (the page's 'place' line). */
  readonly claimsCost: Cost = newCost();

  private claimsWork(machineId: string): Map<string, string> {
    const m = this.d.machine(machineId);
    const out = new Map<string, string>();
    if (!m) return out;
    for (const [id, p] of this.placing) if (p.machine === machineId) out.set(p.sandbox, id);
    for (const [sandbox, id] of this.d.reserved?.(machineId) ?? []) if (!out.has(sandbox)) out.set(sandbox, id);
    const read = this.facts(machineId);
    // Nothing below changes who occupies a sandbox: the occupants are read once (w3843).
    const f: PlaceFacts = { ...read, occupied: occupiedIn(read) };
    // A worker on work that is not the game's takes an agent seat, never a game sandbox (w1135): it claims none.
    const waiting = f.sessions.filter((s) => s.placeReleased && !f.live(s.id) && !this.placing.has(s.id) && this.d.queued(s.id) && !this.noGame(s) && !this.yieldsTo(s, machineId)).sort((a, b) => (this.d.order?.(a, b) ?? 0) || a.id.localeCompare(b.id));
    for (const s of waiting) {
      const p = placeFor(s, m, f, out, this.failedIn(s.id));
      if ('sandbox' in p) out.set(p.sandbox.id, s.id);
    }
    this.claimsMemo?.set(machineId, out);
    return out;
  }

  /**
   * w3507: the higher queued work a released worker on `machineId` waits behind, or undefined: queued game work of strictly
   * higher priority that a free sandbox there would make room for. Its resume claims no sandbox there meanwhile.
   */
  private yieldsTo(s: SessionInfo, machineId: string): Pressure | PairWant | undefined {
    if (!this.d.priorityOf) return undefined;
    const mine = rankOf(this.d.priorityOf(s));
    // w6432: urgent and frantic work that lacks a seat there too (preemptOn), and a start that just failed there, count as
    // well: w3507 read only the computers where a free sandbox is all the queued work lacks, and fa2c6212 (w6430, normal)
    // resumed into lothdesktop/slot2 at about 15:28Z on 2026-11-27, the sandbox it had given up for w6431 (frantic).
    const outranked = this.outranking(mine, machineId);
    if (outranked) return outranked;
    if (!this.pressureNow.length && !this.pairsNow.length) return undefined;
    // w3588: a pair run the sandbox would start goes first from its own priority up, as its hold does against single work
    // (w1945). Live on 2026-11-08: beast/slot1 was released at 05:34:53Z with w3562 (high) holding biscuit for one leg and
    // fitting beast for the other, and at 05:35:15Z d3f81fb1 held it again for its check-in; pairs were never in pressure.
    return this.pressureNow.find((p) => rankOf(p.priority) > mine && p.machines.includes(machineId)) ?? this.pairsNow.find((p) => rankOf(p.priority) >= mine && p.machines.includes(machineId));
  }

  /** Whether any agent occupies the sandbox "<machine>/<sandbox>" now (a process, mid-turn, a permission open, its place held). */
  private occupiedNow(key: string): boolean {
    const [machine, sandbox] = key.split('/');
    const f = this.facts(machine);
    return f.sessions.some((o) => o.machineSandbox === sandbox && occupies(o, f.live(o.id), f.now));
  }

  /** The released worker a sandbox is spoken for by, or undefined. */
  claimedBy(machineId: string, sandbox: string): string | undefined {
    return this.claims(machineId).get(sandbox);
  }

  /** Released workers of a machine whose resume waits for a sandbox there (none is free for them). */
  waiting(machineId: string): string[] {
    const claimed = new Set(this.claims(machineId).values());
    return this.facts(machineId).sessions.filter((s) => s.placeReleased && !this.d.isLive(s.id) && this.d.queued(s.id) && !claimed.has(s.id) && !this.noGame(s)).map((s) => s.id);
  }

  /** w5260: why `s` keeps its sandbox between turns for its priority (keepWhy), unless it waits on its own pair run (waitsOnPair). */
  keepFor(s: SessionInfo): string | undefined {
    const why = keepWhy(this.d.priorityOf?.(s));
    return why && !this.d.waitsOnPair?.(s) ? why : undefined;
  }

  /**
   * w4608: why a worker's sandbox is not released (yet), so a message resumes it there and in no other sandbox: a pair
   * or Live hold, or what keeps it (keptWhy). Undefined when it released it, or nothing keeps it once its release is due.
   */
  stayWhy(s: SessionInfo): string | undefined {
    if (s.kind !== 'worker' || !s.machineId || !s.machineSandbox || s.placeReleased) return undefined;
    const sb = this.d.machine(s.machineId)?.sandboxes?.find((x) => x.id === s.machineSandbox);
    if (!sb) return undefined;
    return this.d.pairHold?.(s) ?? this.d.liveHold?.(s) ?? keptWhy(s, sb, this.facts(s.machineId)) ?? (this.d.workOver(s) ? undefined : this.keepFor(s));
  }

  /** w4608: the sandbox a released worker is being moved into right now (its editor stopped, its branch switched), if any. */
  placingOf(id: string): { machine: string; sandbox: string } | undefined {
    return this.placing.get(id);
  }

  /**
   * Why a stopped worker whose sandbox could be released still holds it, for its line in list_sandboxes: "its sandbox
   * stays held although its work is over (…): 2 uncommitted change(s) there". Undefined when nothing would release it
   * (its resume is near, its w613 hold still runs, it released it, or it is not stopped).
   */
  keptLine(s: SessionInfo): string | undefined {
    if (s.kind !== 'worker' || !s.machineId || !s.machineSandbox || s.placeReleased || s.status !== 'stopped' || this.d.isLive(s.id)) return undefined;
    const sb = this.d.machine(s.machineId)?.sandboxes?.find((x) => x.id === s.machineSandbox);
    const why = sb && (ciReleaseWhy(sb, this.d.ciWait?.(s)) ?? waitReleaseWhy(sb, this.d.waitOn?.(s)) ?? releaseWhy(s, this.now(), this.d.workOver(s)));
    const kept = why && (this.d.pairHold?.(s) ?? this.d.liveHold?.(s) ?? keptWhy(s, sb, this.facts(s.machineId)) ?? (this.d.workOver(s) ? undefined : this.keepFor(s)));
    return kept ? `its sandbox stays held although ${why}: ${kept}` : undefined;
  }

  /**
   * The release pass (every minute): release the sandboxes of stopped workers whose resume is far, stop the process of
   * a worker between turns with only a far check-in (the next pass releases it), and give a released worker its sandbox back
   * when its check-in nears and that is still free. Returns what it did, for the log and tests.
   */
  tick(): string[] {
    if (this.passing) {
      this.passAgain = true;
      return [];
    }
    return this.passFacts(() => runWhole(this.releaseSteps()));
  }

  /**
   * w10866: tick() in stretches with the event loop free between them, as the portal runs it: whole, it held the loop 0.8 to
   * 1.1 s several times an hour on 2026-12-24. Each stretch reads the claims and the ledger's index again, and each session
   * is read again before it is acted on. Passes never overlap: one asked for during another runs after it.
   */
  async tickSliced(ms = PLACES_SLICE.ms): Promise<string[]> {
    if (this.passing) {
      this.passAgain = true;
      return [];
    }
    this.passing = true;
    try {
      return await runSliced(this.releaseSteps(), ms, (fn) => {
        this.stretch++;
        return this.passFacts(fn);
      });
    } finally {
      this.passing = false;
      if (this.passAgain && !this.closed) {
        this.passAgain = false;
        setImmediate(() => void this.tickSliced(ms).catch((e: Error) => console.warn(`place again: the release pass failed: ${e.message}`)));
      }
    }
  }

  /** The portal closes: a release pass under way does no more. */
  close(): void {
    this.closed = true;
  }

  /** Runs `fn` with the facts a release pass reads worked out once: each machine's claims and the ledger by worker. */
  private passFacts<T>(fn: () => T): T {
    return this.withClaimsMemo(() => (this.d.pass ? this.d.pass(fn) : fn()));
  }

  /**
   * w10866: whether a sandbox picked to be freed in an earlier stretch of this pass is still to be: the work it is for still
   * waits, and what its holder does is still less urgent and still lets it go.
   */
  private reclaimStands(r: Reclaim, s: SessionInfo, sb: MachineSandbox, byId: ReadonlyMap<string, SessionInfo>): boolean {
    if (r.resume) {
      const resuming = byId.get(r.resume);
      if (!resuming || !this.resumeWant(resuming)) return false;
    } else if (this.d.workQueued && !this.d.workQueued(r.work)) return false;
    const mine = this.d.priorityOf?.(s);
    if (mine && rankOf(mine) >= rankOf(r.priority)) return false;
    return r.preempt || !this.d.reclaimHold?.(s, sb);
  }

  /**
   * Runs `fn` with each machine's claims computed once (w2044): Agents.places asks free() twice for every sandbox, and each
   * ask computed the machine's claims again, every session in the store filtered and sorted each time (1.0-1.1 s portal
   * blocks on 2026-10-24, stall profile: places > free > claimedBy > claims > facts). Inside a memo already (the release
   * pass), it adds none, so the pass's own invalidation stays.
   */
  withClaimsMemo<T>(fn: () => T): T {
    if (this.claimsMemo) return fn();
    this.claimsMemo = new Map();
    this.sessionsMemo = new Map();
    this.agentOnlyMemo = new Map();
    try {
      return fn();
    } finally {
      this.claimsMemo = undefined;
      this.sessionsMemo = undefined;
      this.agentOnlyMemo = undefined;
    }
  }

  /** w3843: runs `fn` as outside any claims memo (it changes placement); a memo it ran in is empty after it. */
  withoutClaimsMemo<T>(fn: () => T): T {
    const had = !!this.claimsMemo;
    this.claimsMemo = undefined;
    this.sessionsMemo = undefined;
    this.agentOnlyMemo = undefined;
    try {
      return fn();
    } finally {
      if (had) {
        this.claimsMemo = new Map();
        this.sessionsMemo = new Map();
        this.agentOnlyMemo = new Map();
      }
    }
  }

  /** The release pass's steps: it lets go before each session that may be acted on and between its sweeps (w10866). */
  private *releaseSteps(): Steps<string[]> {
    const did: string[] = [];
    const freed = new Set<string>();
    let stoppedDue = false;
    const byMachine = new Map<string, PlaceFacts>();
    const targets = yield* this.reclaimPass(did);
    const picked = this.stretch;
    if (this.closed) return did;
    // The picks took a reading of every computer; the first session's facts are read in a stretch of their own.
    yield LET_GO;
    if (this.closed) return did;
    const placed = (s: SessionInfo) => s.kind === 'worker' && !!s.machineId && !!s.machineSandbox;
    let stretch = this.stretch;
    let byId = new Map([...this.d.sessions()].map((s) => [s.id, s]));
    // w11384: warm waitLive in slices before the per-session loop when any placed worker can reach waitOn/liveHold,
    // so liveForWait does not run workLiveForWaits whole (0.4–0.5 s) inside one releaseSteps iteration.
    if (this.d.warmWaitLive) {
      const now = this.now();
      const needsWaitLive = [...byId.values()].some((s) => {
        if (!placed(s)) return false;
        const m = this.d.machine(s.machineId!);
        const sb = m?.sandboxes?.find((x) => x.id === s.machineSandbox);
        if (!m || !sb) return false;
        if (s.placeReleased && staysReleased(s, this.d.isLive(s.id), now)) return false;
        return !isLight(sb) || !!s.placeReleased;
      });
      if (needsWaitLive) {
        yield* this.d.warmWaitLive();
        if (this.closed) return did;
      }
    }
    for (const id of [...byId.values()].filter(placed).map((s) => s.id)) {
      yield;
      if (this.closed) return did;
      if (stretch !== this.stretch) {
        stretch = this.stretch;
        byMachine.clear();
        byId = new Map([...this.d.sessions()].map((s) => [s.id, s]));
      }
      const s = byId.get(id);
      if (!s?.machineId || !s.machineSandbox) continue;
      const m = this.d.machine(s.machineId);
      const sb = m?.sandboxes?.find((x) => x.id === s.machineSandbox);
      if (!m || !sb) continue;
      let f = byMachine.get(m.id);
      if (!f) byMachine.set(m.id, (f = groupedBySandbox(this.facts(m.id))));
      const live = this.d.isLive(s.id);
      // Released with a view still up (released before w1582, or the portal took the view back from its daemon): it ends.
      // Stopped past its hold (LIVE_HOLD_MS) with its sandbox still its (unsaved work keeps it): it ends too, so a view nobody
      // came back to does not keep the sandbox's editor from its idle stop (the daemon counts a running view as activity).
      if (!live && s.placeReleased) this.d.liveLost?.(s, s.placeReleased.why);
      else if (!live && s.status === 'stopped' && !(this.now() - Date.parse(s.lastActivityAt) < LIVE_HOLD_MS)) this.d.liveLost?.(s, `nobody came back to it within ${LIVE_HOLD_MS / 3_600_000} h`);
      if (s.placeReleased && staysReleased(s, live, f.now)) continue;
      // w5924: a light agent folder is its worker's own and holds no game sandbox: nothing to release for other work.
      if (isLight(sb) && !s.placeReleased) continue;
      const target = targets.get(s.id);
      if (target && stretch !== picked && !this.reclaimStands(target, s, sb, byId)) targets.delete(s.id);
      const step = releaseStep(s, sb, { ...f, workOver: this.d.workOver(s), ciWait: this.d.ciWait?.(s), waitOn: this.d.waitOn?.(s), keepLive: live ? this.d.keepLive(s.id) : undefined, liveHold: this.d.liveHold?.(s), pairHold: this.d.pairHold?.(s), claimedBy: s.placeReleased ? this.claimedBy(m.id, sb.id) : undefined, reclaim: targets.get(s.id)?.why, keep: s.placeReleased ? undefined : this.keepFor(s) });
      if (!step) continue;
      // Its sessions stay grouped (sessionsMemo): no step moves a worker to another machine or sandbox in the pass.
      this.claimsMemo?.delete(m.id);
      if (step.do === 'stop') {
        // Stopped while Idle: its sandbox stays its until the next pass releases it, its worktree clean (w656).
        if (step.due) {
          s.releaseDue = { at: new Date(this.now()).toISOString(), why: step.why, workedAt: s.lastActivityAt };
          this.d.save(s);
          stoppedDue = true;
        }
        this.d.stopLive(s.id, step.why);
        did.push(`stopped ${s.id} (${step.why}): its sandbox ${m.id}/${sb.id} is released once it has stopped`);
      } else if (step.do === 'release' && step.save) {
        const key = `${m.id}/${sb.id}`;
        if (this.saving.has(key) || !this.d.saveWork) continue;
        this.saving.add(key);
        const p = this.saveThenRelease(s, m, sb, step).finally(() => {
          this.saving.delete(key);
          this.pending.delete(p);
        });
        this.pending.add(p);
        did.push(`saving the uncommitted work in ${key} of ${s.id} before releasing it (${step.why})`);
      } else if (step.do === 'release') {
        s.placeReleased = { at: new Date(this.now()).toISOString(), sandbox: sb.id, branch: step.branch, why: step.why, ...(step.wait ? { wait: true } : {}) };
        delete s.releaseDue;
        delete s.heldSince;
        this.reclaimDone(s, targets.get(s.id));
        this.d.save(s);
        this.d.note(s.id, `Its sandbox ${m.id}/${sb.id} is released for other work while it waits: ${step.why}, and its worktree is clean (branch ${step.branch}). When it resumes it is placed again, back here if this sandbox is still free.`);
        this.d.liveLost?.(s, step.why);
        did.push(`released ${m.id}/${sb.id} of ${s.id} (${step.why})`);
        freed.add(`${m.id}/${sb.id}`);
      } else {
        if (this.yieldsTo(s, m.id)) continue;
        delete s.placeReleased;
        backFrom(s, this.now());
        this.d.save(s);
        did.push(`${s.id} holds ${m.id}/${sb.id} again: its check-in is near`);
      }
    }
    for (const sweep of [() => this.orphanSave(did), () => this.settleRetired(did), () => this.lightSweep(did)]) {
      yield;
      if (this.closed) return did;
      sweep();
    }
    for (const line of did) console.log(`place again: ${line}`);
    // A worker stopped to release its sandbox is released by the next pass: do not leave that a minute away (w890).
    if (stoppedDue) this.d.soon?.();
    // Queued work may take them now: the dispatcher hears it (w656, Orchestrators.capacityMayHaveFreed).
    // Only a sandbox nobody occupies now is capacity (w1089: slot5 was announced released while two agents were Working in it).
    const free = [...freed].filter((key) => !this.occupiedNow(key));
    if (free.length) this.d.freed?.(`sandbox${free.length > 1 ? 'es' : ''} ${free.join(', ')} released`);
    return did;
  }

  /**
   * w5260: released urgent or frantic workers whose message waits and who find no sandbox on their own computer (placeFor),
   * as pressure: reclaimPass frees one there from strictly lower work, idle first. Each presses with its first open request.
   */
  private resumePressure(): Pressure[] {
    if (!this.d.priorityOf) return [];
    const out: Pressure[] = [];
    for (const s of this.d.sessions()) {
      if (s.kind !== 'worker' || !s.placeReleased || !s.machineId || !s.machineSandbox) continue;
      const p = this.resumeWant(s);
      if (p) out.push(p);
    }
    return out;
  }

  /** w5260: the pressure of released worker `s`'s resume (resumePressure), or undefined when it has room, is not urgent or frantic, or does not wait. */
  /** Whether a released worker resumes on an agent seat (answer), so it waits for no game sandbox: its work is not the game's, or it left no branch (w7787, w10897). */
  private noGame(s: SessionInfo): boolean {
    return this.agentOnly(s) || !s.placeReleased?.branch;
  }

  private resumeWant(s: SessionInfo): Pressure | undefined {
    if (!s.placeReleased || !s.machineId || this.placing.has(s.id) || this.d.isLive(s.id) || !this.d.queued(s.id) || this.noGame(s)) return undefined;
    // w8420, w8509: a resume never placed there (answer) frees nobody's sandbox there either.
    if (kindBarOf(s.machineId, 'game')) return undefined;
    const priority = this.d.priorityOf?.(s);
    const m = this.d.machine(s.machineId);
    if (!priority || !keepWhy(priority) || !m || !this.d.online(m.id)) return undefined;
    if ('sandbox' in placeFor(s, m, this.facts(m.id), this.claims(m.id), this.failedIn(s.id))) return undefined;
    const work = this.d.requestsOf?.(s)[0] ?? s.id;
    return { work, title: s.title, priority, room: false, machines: [m.id], preemptOn: this.d.resumePreempt?.(s) ? [m.id] : [], resume: s.id };
  }

  /**
   * w5260: why released urgent or frantic worker `s` should wait for its own computer rather than move (Agents.roomMove), or
   * undefined: a sandbox there is being freed for its resume, or one held by idle lower work can be (the next pass frees it,
   * run soon). Placed in its own computer it keeps its conversation's warm context; a move to another starts a fresh session.
   */
  resumeFreeing(s: SessionInfo): string | undefined {
    for (const r of this.reclaims.values()) if (r.resume === s.id) return `${r.machine}/${r.sandbox} on its computer is being freed for it from lower-priority work (w5260)`;
    return this.withClaimsMemo(() => {
      const p = this.resumeWant(s);
      if (!p) return undefined;
      const taken = new Set([...this.reclaims.values()].map((r) => `${r.machine}/${r.sandbox}`));
      const pick = pickReclaim({ ...p, preemptOn: [] }, this.holders(this.now(), p.machines).filter((h) => !taken.has(`${h.machine}/${h.sandbox}`)));
      if (!('reclaim' in pick)) return undefined;
      this.d.soon?.();
      return `${pick.reclaim.machine}/${pick.reclaim.sandbox} on its computer, held by idle ${pick.reclaim.priority ?? 'unprioritised'} work, is freed for it next (w5260)`;
    });
  }

  /** Runs the release pass soon (PlaceAgainDeps.soon), as after a stop: w5260's resume reclaim within a minute. */
  soon(): void {
    this.d.soon?.();
  }

  /** w3507: the standing reclaim whose sandbox worker `id` is in, or undefined. */
  private reclaimOf(id: string): Reclaim | undefined {
    for (const r of this.reclaims.values()) if (r.sessions.includes(id)) return r;
    return undefined;
  }

  /** w10866: the queued work and pair runs that press for a sandbox, both from one reading of the places. */
  private readPressure(): void {
    this.placesOnce(() => {
      this.pressureNow = this.d.pressure?.() ?? [];
      this.pairsNow = this.d.pairWants?.() ?? [];
    });
  }

  /** Runs read-only `fn` with the places it asks about worked out once (PlaceAgainDeps.placesOnce). */
  private placesOnce<T>(fn: () => T): T {
    return this.d.placesOnce ? this.d.placesOnce(fn) : fn();
  }

  /**
   * w3507: take a sandbox for queued game work that has no room (server/priorityReclaim.ts). Reads the pass's pressure
   * (kept for claims() and answer() until the next pass), ends reclaims whose work left the queue or that stood too long,
   * picks a sandbox for each request with none standing, highest priority first, and asks a mid-turn worker to yield once.
   * Returns the workers to stop or release this pass, each with why. w10866: it lets go between its two readings, each of
   * every computer's places; what presses for a resume stays from the last pass meanwhile.
   */
  private *reclaimPass(did: string[]): Steps<Map<string, Reclaim>> {
    const resuming = this.pressureNow.filter((p) => p.resume);
    this.readPressure();
    this.claimsMemo?.clear();
    // The room it read counted the claims of released workers that now yield to it (yieldsTo): read it again without them,
    // or a sandbox one of them would have claimed looks taken and another worker's is freed for nothing.
    if (this.pressureNow.some((p) => !p.room) || this.pairsNow.length) {
      const first = this.pressureNow;
      this.pressureNow = [...first, ...resuming];
      yield LET_GO;
      if (this.closed) return new Map();
      this.pressureNow = first;
      this.claimsMemo?.clear();
      this.readPressure();
      this.claimsMemo?.clear();
    }
    // w5260: a released urgent or frantic worker whose resume finds no sandbox on its computer presses like queued work.
    const resumes = this.resumePressure();
    if (resumes.length) {
      this.pressureNow = [...this.pressureNow, ...resumes];
      this.claimsMemo?.clear();
    }
    const out = new Map<string, Reclaim>();
    if (!this.d.priorityOf || !this.pressureNow.length) return out;
    const now = this.now();
    const queued = new Map(this.pressureNow.map((p) => [p.work, p]));
    const byId = new Map([...this.d.sessions()].map((s) => [s.id, s]));
    for (const [work, r] of this.reclaims) {
      const stands = queued.has(work) && now - r.at < (r.preempt ? PREEMPT_STANDS_MS : RECLAIM_STANDS_MS);
      if (stands) continue;
      this.reclaims.delete(work);
      // It did not free the sandbox in time: another holder is tried for the request (RECLAIM_STANDS_MS).
      if (queued.has(work) && r.sessions.some((id) => !byId.get(id)?.placeReleased)) this.missed.set(`${r.machine}/${r.sandbox}`, now);
    }
    // A pre-empted worker: its turn's end releases it while its urgent work still waits; once that is gone, it carries on.
    for (const s of byId.values()) {
      if (!s.preempted || s.placeReleased) continue;
      const r = this.reclaimOf(s.id);
      if (r) continue;
      const p = queued.get(s.preempted.for);
      const mid = BUSY.has(s.status) || s.pendingPermissions.length > 0;
      if (p && !mid && s.machineId && s.machineSandbox) {
        const back: Reclaim = { work: p.work, priority: p.priority, machine: s.machineId, sandbox: s.machineSandbox, sessions: [s.id], at: now, preempt: true, why: `paused for urgent ${p.work}, which takes its sandbox (w3507)`, ...(p.resume ? { resume: p.resume } : {}) };
        out.set(s.id, back);
        continue;
      }
      if (p) continue;
      const was = s.preempted.for;
      delete s.preempted;
      this.d.save(s);
      this.d.tell?.(s.id, `[FF Factory] Carry on (w3507): urgent ${was} no longer needs your sandbox. Carry on where you are; you keep your sandbox.`);
      did.push(`${s.id} carries on: urgent ${was} no longer needs its sandbox`);
    }
    for (const r of this.reclaims.values()) for (const id of r.sessions) if (!byId.get(id)?.placeReleased) out.set(id, r);
    let holders: SandboxHolders[] | undefined;
    const taken = new Set([...this.reclaims.values()].map((r) => `${r.machine}/${r.sandbox}`));
    for (const p of [...this.pressureNow].sort((a, b) => rankOf(b.priority) - rankOf(a.priority))) {
      if (p.room || this.reclaims.has(p.work)) {
        if (p.room) this.d.reclaimNone?.(p.work, undefined);
        continue;
      }
      holders ??= this.placesOnce(() => this.holders(now));
      // w5260: a resume pre-empts a turn only once it has nowhere to move (preemptOn, Agents.roomMove): idle holders until then.
      const pick = pickReclaim(p, holders.filter((h) => !taken.has(`${h.machine}/${h.sandbox}`) && !(p.resume && h.midTurn && !p.preemptOn.includes(h.machine))));
      if ('none' in pick) {
        this.d.reclaimNone?.(p.work, pick.none);
        continue;
      }
      const preempt = 'preempt' in pick;
      const h = preempt ? pick.preempt : pick.reclaim;
      const key = `${h.machine}/${h.sandbox}`;
      taken.add(key);
      const reqs = h.sessions.map((s) => `${s.id} (${h.priority ?? 'no open request'})`).join(', ');
      const why = p.resume ? `${preempt ? 'pre-empted' : 'taken'} for the ${p.priority} resume of ${p.work} (w5260)` : `${preempt ? 'pre-empted' : 'taken'} for ${p.priority} queued work ${p.work} (w3507)`;
      const r: Reclaim = { work: p.work, priority: p.priority, machine: h.machine, sandbox: h.sandbox, sessions: h.sessions.map((s) => s.id), at: now, preempt, why, ...(p.resume ? { resume: p.resume } : {}) };
      this.reclaims.set(p.work, r);
      if (preempt) {
        for (const s of h.sessions) {
          s.preempted = { at: new Date(now).toISOString(), for: p.work, sandbox: key };
          this.d.save(s);
          this.d.tell?.(s.id, preemptNotice(p, key, this.d.requestsOf?.(s) ?? []));
        }
      } else for (const s of h.sessions) out.set(s.id, r);
      this.d.reclaimed?.({ work: p.work, machine: h.machine, sandbox: h.sandbox, sessions: h.sessions, why, preempt, released: false });
      did.push(`${preempt ? 'asked' : 'taking'} ${key} of ${reqs} ${preempt ? 'to yield ' : ''}for ${p.priority} ${p.work}`);
    }
    return out;
  }

  /**
   * w3507: the occupied sandboxes of the computers queued work presses on, as pickReclaim reads them: their occupants'
   * priority, whether one is mid-turn, and what keeps them (Agents.reclaimHold, a Live view or pair run, a protection, a
   * move or Unity batch run under way, a reclaim of it that did not free it).
   */
  private holders(now: number, only?: readonly string[]): SandboxHolders[] {
    const out: SandboxHolders[] = [];
    const machines = new Set(only ?? this.pressureNow.flatMap((p) => [...p.machines, ...p.preemptOn]));
    for (const mid of machines) {
      const m = this.d.machine(mid);
      if (!m || !this.d.online(mid)) continue;
      const f = this.facts(mid);
      // w5924: a light agent folder frees no game sandbox, so reclaiming one gains queued work nothing.
      for (const sb of gameSandboxes(m.sandboxes)) {
        const sessions = f.sessions.filter((s) => s.machineSandbox === sb.id && !s.placeReleased && occupies(s, f.live(s.id), now));
        if (!sessions.length) continue;
        const key = `${mid}/${sb.id}`;
        const missed = this.missed.get(key);
        let blocked = sb.status !== 'ready' ? `the sandbox is ${sb.status}` : f.unityHolders.includes(`sandbox:${sb.id}`) ? 'a Unity batch run of it is in flight' : missed && now - missed < RECLAIM_STANDS_MS ? 'a reclaim of it did not free it' : undefined;
        for (const s of sessions) {
          if (blocked) break;
          const until = protectedUntil(s);
          blocked =
            s.kind !== 'worker' ? `${s.kind} ${s.id} is there`
            : s.status === 'starting' ? `${s.id} is starting`
            : this.placing.has(s.id) ? `${s.id} is being moved`
            : s.queuedSend ? `a message is resuming ${s.id}`
            : this.d.pairHold?.(s) ? `${s.id} runs a pair leg`
            : this.d.liveHold?.(s) ? `${s.id} keeps a Live view`
            : until && until > now ? `${s.id} was moved for higher work ${s.reclaimed?.for} and is protected until ${new Date(until).toISOString().slice(11, 16)}Z`
            : this.d.reclaimHold?.(s, sb);
        }
        const priority = topPriority(sessions.map((s) => this.d.priorityOf?.(s)));
        out.push({ machine: mid, sandbox: sb.id, sessions, priority, midTurn: sessions.some((s) => BUSY.has(s.status) || s.pendingPermissions.length > 0), ...(blocked ? { blocked } : {}), activeAt: Math.max(...sessions.map((s) => Date.parse(s.lastActivityAt) || 0)), editorStopped: sb.unity.state === 'stopped' });
      }
    }
    return out;
  }

  /** w3507: a worker's sandbox was released for queued work: its bounce count, its resume if it was asked to yield, the ledger's line once. */
  private reclaimDone(s: SessionInfo, r: Reclaim | undefined) {
    const pre = s.preempted;
    if (!r && !pre) return;
    const work = r?.work ?? pre!.for;
    s.reclaimed = { at: new Date(this.now()).toISOString(), for: work, count: (s.reclaimed?.count ?? 0) + 1, ...(pre ? { preempted: true } : {}) };
    if (pre) {
      delete s.preempted;
      this.d.tell?.(s.id, preemptResume(work));
    }
    if (r && !r.released) {
      r.released = true;
      const sessions = r.sessions.map((id) => [...this.d.sessions()].find((o) => o.id === id)).filter((o): o is SessionInfo => !!o);
      this.d.reclaimed?.({ work, machine: r.machine, sandbox: r.sandbox, sessions, why: r.why, preempt: r.preempt, released: true });
    }
  }

  /**
   * w2358: save the uncommitted changes in sandboxes nobody holds, onto the branch they are on, so they are room again.
   * Measured 2026-10-27 ~08:05Z: beast/slot1 (10 .mat files on w2276-pair-host) and beast/slot3 (Assets/Scenes/main.unity on
   * sandbox/slot3-w2341, written after d2d9c644's release had saved nothing) showed FREE, but a start there was refused by
   * the branch switch and a resume skipped them (usable), so ten queued requests and a waiting worker sat beside them.
   * Saved, never discarded: committed on its own branch and pushed (saveWork refuses master, main and develop, and too
   * much untracked output); a released worker on that branch gets it back when it resumes there. Only with the editor
   * closed (an open one may write again), no Unity batch run, no agent there and no claim on it.
   */
  /**
   * w5924: delete the light agent folders nobody needs any more: older than LIGHT_GRACE_MS (a new one waits for its
   * worker's first turn), not deleting already, and every worker recorded in it stopped with its work over (or none).
   * Such a worker is marked released first, so a message that reopens its work places it in a new light folder. The
   * daemon refuses one whose repositories hold unpushed commits, uncommitted files or a stash; that one is kept, said
   * once, and tried again after LIGHT_RETRY_MS.
   *
   * w11705: the daemon asks what it asks before a closed worker's temp folder goes (Daemon.lightSweepChecks): a refusal that ends with
   * SWEEP_WAITS says only "not yet", so its workers keep their place in it, nobody is told, and it is asked about again after LIGHT_WAITS_MS.
   */
  private lightSweep(did: string[]) {
    if (!this.d.dropLight || !this.d.machines) return;
    const now = this.now();
    if (this.d.looseAttachments) {
      const lam = looseAttachmentsMode(this.d.looseAttachments());
      if (this.lastLooseAttachments && this.lastLooseAttachments !== lam) this.dropRefused.clear();
      // w11545: this sweep is the portal's, so its mode shows in the portal's log, not in a computer's.
      if (this.lastLooseAttachments !== lam) console.log(`place again: light sweep: loose attachments are on ${lam}; a folder whose worker this portal does not know is kept (w11545)`);
      this.lastLooseAttachments = lam;
    }
    // w6769: the store's sessions grouped by machine and folder once, in store order: a copy and filter of every session per
    // light folder was the release pass's largest own time (lightSweep 21 s of its 267 s of blocks, 05-12Z on 2026-11-28).
    // Nothing below moves a session to another machine or folder, so the groups hold for the whole sweep.
    let byFolder: Map<string, SessionInfo[]> | undefined;
    const ids = new Set<string>();
    const sessionsIn = (machineId: string, sandbox: string): SessionInfo[] => {
      if (!byFolder) {
        byFolder = new Map();
        for (const s of this.d.sessions()) if ((ids.add(s.id), s.machineId && s.machineSandbox)) (byFolder.get(`${s.machineId}\0${s.machineSandbox}`) ?? byFolder.set(`${s.machineId}\0${s.machineSandbox}`, []).get(`${s.machineId}\0${s.machineSandbox}`)!).push(s);
      }
      return byFolder.get(`${machineId}\0${sandbox}`) ?? [];
    };
    const savingOf = this.d.lightSaving?.();
    for (const m of this.d.machines()) {
      if (!this.d.online(m.id) || !this.d.light?.(m.id)) continue;
      // w11250: lothdesktop's agent9 was asked about seconds after each deploy, and its daemon restarted before it could answer.
      if (this.d.daemonUpdating?.(m.id)) continue;
      // w10897: also on a held, paused or drained computer: a hold stops work from being placed there, not its clean-up.
      for (const sb of m.sandboxes ?? []) {
        if (!isLight(sb) || sb.otherPortal || sb.status !== 'ready') continue;
        const key = `${m.id}/${sb.id}`;
        if (this.dropping.has(key) || now - Date.parse(sb.createdAt) < LIGHT_GRACE_MS) continue;
        const saving = savingOf?.(m.id, sb.id);
        if (saving?.open) continue;
        const cleared = saving?.cleared && this.clearedTried.get(key) !== saving.cleared ? saving.cleared : undefined;
        if ((!cleared || this.dropRefused.get(key)?.waits) && this.refusedNow(this.dropRefused, key, sb, sessionsIn(m.id, sb.id), now)) continue;
        const here = sessionsIn(m.id, sb.id);
        if (this.lightStranger(m.id, sb, here, ids)) continue;
        const holders = here.filter((s) => this.d.isLive(s.id) || s.status !== 'stopped' || s.pendingPermissions.length > 0 || !this.d.workOver(s));
        let left: SessionInfo[] = [];
        if (holders.length) {
          // w6993: a folder id is reused (the first free one), and the store keeps every worker it ever had under it. One
          // released from an earlier folder of this id (placeReleased; a worker placed in a folder has it cleared) left it:
          // its open work resumes in a new folder (toLight), so it holds this one only while it is live, running, asking, or
          // has a check-in or queued message ahead.
          left = holders.filter((s) => !this.retireMarked(s, sb) && leftLightFolder(s, this.d.isLive(s.id), now, sb));
          const mode = lightSweepLeftMode(this.d.lightSweepLeft?.());
          if (mode === 'off' || left.length < holders.length) continue;
          if (mode === 'warn') {
            const seen = `${key}@${sb.createdAt}`;
            if (!this.leftWarned.has(seen)) {
              this.leftWarned.add(seen);
              console.log(`place again: would delete the light agent folder ${key} (lightSweepLeft "warn", w6993): only workers that left it hold it: ${left.map((s) => s.id).join(', ')}`);
            }
            continue;
          }
        }
        // Of the workers this number ever had, those released before the folder was made were never in it.
        const were = here.filter((s) => !s.placeReleased || !madeAfter(sb, s.placeReleased.at));
        const sweep = { workers: were.map((s) => s.id), left: were.filter((s) => leftLightFolder(s, this.d.isLive(s.id), now, sb)).map((s) => s.id) };
        const before = this.dropRefused.get(key);
        // A worker that worked in it since began a new wait.
        const waiting = before?.waits && sameWait(before, sb, here) ? before : undefined;
        const marks: [SessionInfo, SessionInfo['placeReleased']][] = [];
        for (const s of here) {
          if (s.placeReleased) continue;
          s.placeReleased = { at: new Date(now).toISOString(), sandbox: sb.id, branch: '', why: 'its work is over and its light agent folder was deleted (w5924)' };
          marks.push([s, s.placeReleased]);
          this.d.save(s);
        }
        if (cleared) this.clearedTried.set(key, cleared);
        this.dropping.add(key);
        if (!waiting) did.push(`deleting the light agent folder ${key}: ${here.length ? `its worker${here.length > 1 ? 's' : ''} ${here.map((s) => s.id).join(', ')} stopped with ${here.length > 1 ? 'their' : 'its'} work over` : 'no worker is in it'}${left.length ? `, or left it earlier with work open elsewhere (${left.map((s) => s.id).join(', ')}; lightSweepLeft "on", w6993)` : ''} (w5924)`);
        const p = this.d
          .dropLight(m.id, sb.id, sweep)
          .then((text) => {
            this.dropRefused.delete(key);
            const note = typeof text === 'string' && text.includes('Loose file(s) already in attachment store:') ? ` (${text.slice(text.indexOf('Loose file(s) already in attachment store:'))})` : '';
            console.log(`place again: deleted the light agent folder ${key}${note}`);
          })
          .catch((e) => {
            const said = (e as Error).message;
            if (said.endsWith(SWEEP_WAITS)) {
              for (const [s, mark] of marks) {
                if (s.placeReleased !== mark) continue;
                delete s.placeReleased;
                this.d.save(s);
              }
              if (cleared) this.clearedTried.delete(key);
              const listed = said.includes('machines.cleanup.staleOutput');
              const since = (!listed && waiting?.since) || this.now();
              const long = !listed && this.now() - since >= LIGHT_WAITS_SAY_MS;
              this.dropRefused.set(key, { at: this.now(), why: said, createdAt: sb.createdAt, waits: true, since, ...(long ? { told: true as const } : {}) });
              if (long && !waiting?.told) this.d.report?.(`[machines] the light agent folder ${key} of a finished worker could not be deleted for ${span(this.now() - since)}: ${said}`);
              if (said !== waiting?.why) console.log(`place again: light agent folder ${key} stays for now: ${said}`);
              return;
            }
            let kept: { why: string; soon?: true; person?: boolean } | undefined;
            try {
              kept = this.d.lightUnsaved?.(m.id, sb, (e as Error).message);
            } catch (err) {
              console.error(`place again: what light agent folder ${key} holds could not be handed on: ${(err as Error).message}`);
            }
            const why = kept?.why ?? (e as Error).message;
            if (kept?.person ?? (before?.waits || before?.createdAt !== sb.createdAt)) this.d.report?.(`[machines] the light agent folder ${key} is kept: ${why}`);
            this.dropRefused.set(key, { at: this.now(), why, createdAt: sb.createdAt, ...(kept?.soon || (e as { cut?: true }).cut ? { soon: true as const } : {}) });
            console.warn(`place again: light agent folder ${key} kept: ${why}`);
          })
          .finally(() => {
            this.dropping.delete(key);
            this.pending.delete(p);
          });
        this.pending.add(p);
      }
      this.lightRetire(m, (id) => sessionsIn(m.id, id), did, ids);
    }
  }

  /** Light folders said to be kept for a worker this portal does not know, `<machine>/<id>@<createdAt>` (w11545). */
  private readonly strangerSaid = new Set<string>();

  /**
   * w11545: whether light folder `sb` may hold the work of a worker this portal does not know (one that moved to a project's own
   * portal): a worker recorded in it is not in the store or had requests that went there too (Store.split), or no worker of this portal was ever in it and this portal did not make it.
   * One who left before it was made (its number is used again) says nothing of it. It is kept, and said once.
   */
  private lightStranger(machineId: string, sb: MachineSandbox, here: SessionInfo[], known: ReadonlySet<string>): boolean {
    const were = here.filter((s) => !(s.placeReleased && madeAfter(sb, s.placeReleased.at)));
    const gone = [...(sb.sessionIds ?? []).filter((id) => !known.has(id)), ...(sb.madeHere ? [] : were.filter((s) => this.d.split?.(s)).map((s) => s.id))];
    const ours = sb.madeHere || were.length > 0;
    if (!gone.length && ours) return false;
    const seen = `${machineId}/${sb.id}@${sb.createdAt}`;
    if (!this.strangerSaid.has(seen)) {
      this.strangerSaid.add(seen);
      console.warn(`place again: light agent folder ${machineId}/${sb.id} kept: ${gone.length ? `this portal does not know its worker${gone.length > 1 ? 's' : ''} ${gone.join(', ')}, or not all of their requests` : 'this portal did not make it and knows no worker of it'} (w11545)`);
    }
    return true;
  }

  /**
   * w10659: `s` was retired from the folder `sb` itself, not an earlier one of its id, so while `sb` is listed it holds it:
   * no answer settled it yet ("asked"), or the folder was taken for gone and is not ("gone": its drive was away).
   */
  private retireMarked(s: SessionInfo, sb: MachineSandbox): boolean {
    const r = s.placeReleased;
    return !!r?.retired && !r.deleted && r.sandbox === sb.id && !madeAfter(sb, r.at);
  }

  /** w10659: the folder `s` was retired from is there after all, long enough after the ask that no older list says so, and nobody else's. */
  private stillThere(s: SessionInfo, sb: MachineSandbox | undefined, now: number): boolean {
    return this.listedAgain(s, sb) && now - Date.parse(s.placeReleased!.at) > RETIRE_ANSWER_MS;
  }

  private listedAgain(s: SessionInfo, sb: MachineSandbox | undefined): boolean {
    if (!sb || sb.status !== 'ready' || !this.retireMarked(s, sb)) return false;
    for (const o of this.d.sessions()) if (o !== s && o.machineId === s.machineId && o.machineSandbox === sb.id && !o.placeReleased) return false;
    return true;
  }

  /**
   * w10659: what a retire with no answer came to (the portal restarted, or the link broke), read from the folders each computer
   * lists: gone when its folder is not among them, its worker's again when it is still there after RETIRE_ANSWER_MS. Until then
   * no turn starts there (answer): the daemon may be deleting it. One taken for gone that is listed again is its worker's again. A worker with open work whose folder is gone with nothing
   * recorded gets a new one too, where the limit is not off. A computer that lists no light folder at all may just not have read them, so only the asked
   * ones are settled there, and only after the wait.
   */
  private settleRetired(did: string[]) {
    if (!this.d.machines) return;
    const now = this.now();
    const on = new Map([...this.d.machines()].filter((m) => m.sandboxes && this.d.online(m.id)).map((m) => [m.id, m]));
    for (const s of this.d.sessions()) {
      const r = s.placeReleased;
      if (r ? !r.retired : !isLightId(s.machineSandbox)) continue;
      const m = s.machineId ? on.get(s.machineId) : undefined;
      if (!m || this.placing.has(s.id) || this.retiring.has(`${m.id}/${r?.sandbox}`)) continue;
      const sb = m.sandboxes!.find((x) => x.id === (r?.sandbox ?? s.machineSandbox));
      const listed = m.sandboxes!.some((x) => isLight(x) && x.status === 'ready');
      if (r?.retired === 'gone') {
        if (this.stillThere(s, sb, now)) this.unretire(s);
      } else if (r) {
        const late = now - Date.parse(r.at) > RETIRE_ANSWER_MS;
        if (!sb || madeAfter(sb, r.at)) {
          if (listed || late) this.retired(s, '');
        } else if (late && sb.status === 'ready') this.unretire(s);
      } else if (!sb && listed && (this.d.lightCap?.(m)?.mode ?? 'off') !== 'off' && s.status === 'stopped' && !this.d.isLive(s.id) && now - Date.parse(s.lastActivityAt) > LIGHT_GRACE_MS && !this.d.workOver(s)) {
        s.placeReleased = { at: new Date(now).toISOString(), sandbox: s.machineSandbox!, branch: '', why: 'its light agent folder is not on its computer any more', retired: 'gone' };
        this.d.save(s);
        did.push(`${s.id} gets a new light agent folder when it resumes: ${m.id} does not list its own, ${s.machineSandbox}, any more (w10659)`);
      }
    }
  }

  /**
   * w10659, w10895: while `m` has more light folders than its limit (server/lightCap.ts), retire those of workers that only
   * wait, the highest number first and a few at once; within the limit, those numbered above it, so the numbers end up at 1
   * to the limit (a new folder takes the lowest unused one, Machines.createLightFolder). The sweep above has taken the free
   * ones and the finished workers' already. A folder goes only when everyone in it is stopped with nothing due within
   * RELEASE_AFTER_MS (lightKeepWhy), and its daemon finds nothing in it that a new clone would lack; a refused one is asked
   * about again after LIGHT_RETRY_MS, or once its worker worked again. Its workers are marked before the ask, so a message
   * meanwhile waits for the answer (answer) and no turn starts in a folder that is going.
   */
  private lightRetire(m: Machine, sessionsIn: (id: string) => SessionInfo[], did: string[], known: ReadonlySet<string>) {
    const now = this.now();
    const folders = ownLightFolders(m.sandboxes).filter((sb) => sb.status === 'ready' && !this.dropping.has(`${m.id}/${sb.id}`));
    const limit = this.d.lightCap?.(m);
    const above = (sb: MachineSandbox) => lightNumber(sb.id) > limit!.cap;
    if (!limit || !this.d.retireLight || limit.mode === 'off' || (folders.length <= limit.cap && !folders.some(above))) {
      this.lightStays.delete(m.id);
      return;
    }
    const stays = new Map<string, LightKept>();
    const early = limit.early ?? 'off';
    // w10897: kept only by an idle process or a message that waits long for an agent place.
    const soon = new Set<string>();
    const may = folders
      .map((sb) => ({ sb, here: sessionsIn(sb.id) }))
      .filter(({ sb, here }) => {
        if (this.lightStranger(m.id, sb, here, known)) return false;
        const why = this.lightKeepWhy(m.id, sb, here, now);
        if (why) stays.set(`${sb.id}@${sb.createdAt}`, why);
        if (why && early !== 'off' && !this.lightKeepWhy(m.id, sb, here, now, true)) soon.add(sb.id);
        return !why || soon.has(sb.id);
      })
      .map((f) => {
        const out = f.here.filter((s) => !s.placeReleased);
        return { ...f, since: Math.max(...out.map(workedAt)), again: out.some((s) => now - Date.parse(s.lightRetiredAt ?? '') < LIGHT_AGAIN_MS) };
      })
      .sort((a, b) => lightNumber(b.sb.id) - lightNumber(a.sb.id));
    const under = [...this.retiring].filter((k) => k.startsWith(`${m.id}/`)).length;
    // Within the limit, a folder numbered above it has an unused number below it for its worker to come back to (w10895); one
    // that lost a folder lately keeps this one then, and goes last over the limit, so no worker loses one again and again.
    // w11840: free/finished folders held only by grace periods (w11705) or deletion timeouts do not count as excess folders
    // evicting waiting workers, and above-cap retirements only run when a lower number 1..cap is actually free.
    const heldBySweep = new Set(folders.filter((sb) => this.sweepHeld(m.id, sb, sessionsIn(sb.id))).map((sb) => sb.id));
    const counted = folders.filter((sb) => !heldBySweep.has(sb.id));
    const usedNums = new Set(ownLightFolders(m.sandboxes).map((sb) => lightNumber(sb.id)));
    const freeBelowCap = Array.from({ length: limit.cap }, (_, i) => i + 1).filter((n) => !usedNums.has(n)).length;
    const once = may.filter((f) => !f.again && !soon.has(f.sb.id));
    const over = counted.length - limit.cap;
    const waiting = over > 0 ? [...once, ...may.filter((f) => f.again && !soon.has(f.sb.id))].slice(0, over) : freeBelowCap > 0 ? once.filter((f) => above(f.sb)).slice(0, freeBelowCap) : [];
    this.sayStays(m.id, limit.cap, folders, stays);
    if (limit.mode === 'warn') {
      const which = waiting.map((f) => f.sb.id).join(', ');
      if (which && this.retireWarned.get(m.id) !== which) {
        this.retireWarned.set(m.id, which);
        console.log(`place again: ${m.id} has ${folders.length} light agent folders, its limit is ${limit.cap}: would retire ${which} (lightFolderCap "warn", w10659)`);
      }
      return;
    }
    // w10897: then, for what is still over the limit or numbered above it, the folders of workers that wait with an idle process
    // or a long queued message; never one that lost a folder in the last hours.
    // One whose process outlives its stop gives its turn to the next for a while.
    const stuck = (s: SessionInfo) => {
      const ago = now - Date.parse(s.releaseDue?.at ?? '');
      return this.d.isLive(s.id) && ago >= LIGHT_GRACE_MS && ago < RELEASE_AFTER_MS;
    };
    const next = may.filter((f) => soon.has(f.sb.id) && !f.again && !f.here.some(stuck) && (over > 0 || (freeBelowCap > 0 && above(f.sb))));
    const earlyLimit = over > 0 ? Math.max(0, over - waiting.length) : Math.max(0, freeBelowCap - waiting.length);
    const early1 = next.slice(0, earlyLimit).slice(0, RETIRES_AT_ONCE);
    if (early === 'on') waiting.push(...this.stopForFolder(m, limit.cap, counted.length, early1, now, did));
    else {
      const which = early1.map((f) => f.sb.id).join(', ');
      if (which && this.earlyWarned.get(m.id) !== which) console.log(`place again: ${m.id} has ${folders.length} light agent folders, its limit is ${limit.cap}: would stop the idle worker of, or retire under a waiting message, ${which} (lightFolderCap early "warn", w10897)`);
      this.earlyWarned.set(m.id, which);
    }
    for (const { sb, here, since } of waiting.slice(0, Math.max(0, RETIRES_AT_ONCE - under))) {
      const key = `${m.id}/${sb.id}`;
      const out = here.filter((s) => !s.placeReleased);
      const why = over > 0 ? `${m.id} had ${counted.length} light agent folders, more than its limit of ${limit.cap}, and its worker was waiting` : `its number is above ${m.id}'s limit of ${limit.cap}, a lower one is free, and its worker was waiting (w10895)`;
      for (const s of out) {
        s.placeReleased = { at: new Date(now).toISOString(), sandbox: sb.id, branch: '', why, retired: 'asked', path: sb.path };
        this.d.save(s);
      }
      this.dropping.add(key);
      this.retiring.add(key);
      did.push(`retiring the light agent folder ${key} of ${out.map((s) => s.id).join(', ')}, stopped for ${span(now - since)}: ${counted.length} folders, the limit is ${limit.cap} (${over > 0 ? 'w10659' : 'numbered above it, w10895'})`);
      const p = this.d
        .retireLight(m.id, sb.id, limit.loose && limit.loose !== 'off' && out.length === 1 ? { session: out[0]!.id, mode: limit.loose } : undefined)
        .then((text) => {
          const held = text.includes(RETIRED_HELD) ? text.slice(text.indexOf(RETIRED_HELD) + RETIRED_HELD.length) : '';
          for (const s of out) this.retired(s, held, text.startsWith('Deleted light folder'));
          console.log(`place again: retired the light agent folder ${key}${held ? `, which held ${held}` : ''}`);
        })
        .catch((e) => {
          const why = (e as Error).message;
          this.retireRefused.set(key, { at: this.now(), why, createdAt: sb.createdAt });
          // Refused: the folder is untouched and theirs. No answer: settleRetired finds out from the computer's own list.
          if (/^delete refused|agent\(s\) still run/.test(why)) for (const s of out) this.unretire(s);
          console.warn(`place again: light agent folder ${key} not retired: ${why}`);
        })
        .finally(() => {
          this.dropping.delete(key);
          this.retiring.delete(key);
          this.pending.delete(p);
          this.changes++;
          this.d.drain();
        });
      this.pending.add(p);
    }
  }

  /**
   * w10897: stop the idle processes in the folders `of`, as a game sandbox's are after 30 minutes (releaseStep): the next
   * pass finds each worker stopped and retires its folder. Answers the folders with no process, which can go at once.
   */
  private stopForFolder<F extends { sb: MachineSandbox; here: SessionInfo[] }>(m: Machine, cap: number, count: number, of: F[], now: number, did: string[]): F[] {
    return of.filter(({ sb, here }) => {
      const live = here.filter((s) => this.d.isLive(s.id));
      for (const s of live) {
        // Asked already, and its process has not ended yet.
        if (now - Date.parse(s.releaseDue?.at ?? '') < LIGHT_GRACE_MS) continue;
        const why = `idle for ${span(now - workedAt(s))} in a light agent folder of ${m.id}, which has ${count}, limit ${cap}${count > cap ? '' : `, and ${sb.id} is numbered above it`}`;
        s.releaseDue = { at: new Date(now).toISOString(), why, workedAt: new Date(workedAt(s)).toISOString() };
        this.d.save(s);
        this.d.stopLive(s.id, why, true);
        did.push(`stopped ${s.id} in ${m.id}/${sb.id}: ${why} (w10897)`);
      }
      return !live.length;
    });
  }

  /** w10895: whether a delete of this very folder was refused lately and nobody in it has worked since: what refused it is still there. */
  private refusedNow(of: Map<string, LightRefusal>, key: string, sb: MachineSandbox, here: SessionInfo[], now: number, early = false): boolean {
    const r = of.get(key);
    // w10897: no idle worker is stopped again and again for a folder that holds unsaved work, though it worked in between.
    if (early && r?.createdAt === sb.createdAt && keptOf(r).unsaved && now - r.at < LIGHT_AGAIN_MS) return true;
    return !!r && r.createdAt === sb.createdAt && now - r.at < (r.waits ? LIGHT_WAITS_MS : r.soon ? LIGHT_SOON_MS : LIGHT_RETRY_MS) && !here.some((s) => workedAt(s) > r.at);
  }

  /** w10895: ask about a kept folder again at the next pass: what it held that is nowhere else has been saved. */
  retryLight(machineId: string, sandbox: string) {
    this.dropRefused.delete(`${machineId}/${sandbox}`);
    this.retireRefused.delete(`${machineId}/${sandbox}`);
  }

  /** w10895: why a light folder over its computer's limit stays, or undefined; `unsaved`: it holds what is nowhere else, which `why` names. */
  lightKept(machineId: string, sb: MachineSandbox): LightKept | undefined {
    const r = [this.retireRefused, this.dropRefused].map((x) => x.get(`${machineId}/${sb.id}`)).find((x) => x?.createdAt === sb.createdAt);
    return this.lightStays.get(machineId)?.get(`${sb.id}@${sb.createdAt}`) ?? (r ? keptOf(r) : undefined);
  }

  /** The kept folders in one journal line, when they change and at most every STAYS_SAY_MS. */
  private sayStays(machine: string, cap: number, folders: MachineSandbox[], stays: Map<string, LightKept>) {
    this.lightStays.set(machine, stays);
    const text = [...stays].map(([id, k]) => `${id.split('@')[0]} (${k.why})`).join(', ');
    const said = this.staysSaid.get(machine);
    if (!text || text === said?.text || this.now() - (said?.at ?? -Infinity) < STAYS_SAY_MS) return;
    this.staysSaid.set(machine, { text, at: this.now() });
    console.log(`place again: ${machine} has ${folders.length} light agent folders, its limit is ${cap}; these stay for now: ${text} (w10895)`);
  }

  /**
   * w11840: whether `sb` is a free/finished folder held only by a sweep grace period (w11705, dry-run), a deletion/borrow-scan
   * timeout, or awaiting its first sweep pass. Such folders are not waiting workers' folders and must not inflate `over` to evict
   * waiting workers under `lightFolderCap` / `lightFolderCap.early`.
   */
  private sweepHeld(machine: string, sb: MachineSandbox, here: SessionInfo[]): boolean {
    const drop = this.dropRefused.get(`${machine}/${sb.id}`);
    if (drop && drop.createdAt === sb.createdAt) {
      if (drop.told && sameWait(drop, sb, here)) return false;
      if (drop.waits) return true;
      if (!keptOf(drop).unsaved && (drop.soon || /did not answer in|the look took over|no answer in|it cannot be told whether another clone borrows/i.test(drop.why))) return true;
      return false;
    }
    return here.some((s) => !s.placeReleased) && here.every((s) => !this.d.isLive(s.id) && (s.placeReleased || this.d.workOver(s)));
  }

  /** w10659, w10895: why a light folder may not be retired now, or undefined. */
  private lightKeepWhy(machine: string, sb: MachineSandbox, here: SessionInfo[], now: number, early = false): LightKept | undefined {
    const key = `${machine}/${sb.id}`;
    // w11705: one the sweep has waited for in vain for hours (its request stalled) is the limit's too, like a waiting worker's.
    const drop = this.dropRefused.get(key);
    const inVain = drop?.told && sameWait(drop, sb, here);
    for (const asked of inVain ? [this.retireRefused] : [this.retireRefused, this.dropRefused]) if (this.refusedNow(asked, key, sb, here, now, early)) return keptOf(asked.get(key)!);
    // Else the sweep's, by the clean-up's rules (its wait, its switch): the limit is for those of waiting workers.
    if (!inVain && here.some((s) => !s.placeReleased) && here.every((s) => !this.d.isLive(s.id) && (s.placeReleased || this.d.workOver(s)))) return { why: 'the work of its worker is over: the sweep of finished folders deletes it' };
    if (sb.lingering?.length) return { why: 'a process of a stopped worker still runs in it' };
    if (now - Date.parse(sb.createdAt) < LIGHT_GRACE_MS) return { why: 'it was made just now' };
    for (const s of here) {
      const why = this.retireMarked(s, sb) ? 'its delete has no answer yet' : this.busyWhy(s, sb, now, early);
      if (why) return { why: `${s.id}: ${why}` };
    }
    return here.some((s) => !s.placeReleased) ? undefined : { why: 'no worker waits in it' };
  }

  /** w10337: an idle worker's process says how long it has been idle and what keeps the early release (w10897) from it. */
  private idleWhy(s: SessionInfo, sb: MachineSandbox, now: number): string {
    const early = this.busyWhy(s, sb, now, true);
    const moved = now - Date.parse(s.lightRetiredAt ?? '') < LIGHT_AGAIN_MS ? 'it lost a folder in the last hours' : undefined;
    const why = [early === 'its process runs' ? undefined : early, moved].filter(Boolean).join('; ');
    return `its process runs, idle for ${Math.max(0, Math.round((now - workedAt(s)) / 60_000))} min${why ? `: ${why}` : ''}`;
  }

  /**
   * w10659: why a worker's light folder may not go, or undefined: its work is over, it left, or it is stopped with nothing about to start.
   * `early` (w10897): judged as if its idle process were stopped, and past a message that has waited long for anything but its computer to come back.
   */
  private busyWhy(s: SessionInfo, sb: MachineSandbox, now: number, early = false): string | undefined {
    const live = this.d.isLive(s.id);
    if ((live || s.status !== 'stopped') && !(early && live && s.status === 'idle' && !s.queuedSend && !s.placeReleased && !this.d.workOver(s) && !this.d.keepLive(s.id))) return !early && live && s.status === 'idle' ? this.idleWhy(s, sb, now) : 'its process runs';
    if (s.pendingPermissions.length) return 'it waits for a permission answer';
    if (this.placing.has(s.id)) return 'it is being placed';
    if (s.placeReleased && madeAfter(sb, s.placeReleased.at)) return undefined;
    if (s.queuedSend && !(early && s.queuedOn !== 'machine' && now - (this.d.queuedSince?.(s.id) ?? now) >= RELEASE_AFTER_MS)) return 'a message to it is queued';
    if (s.placeReleased || this.d.workOver(s)) return s.wakeAt && Date.parse(s.wakeAt) > now ? 'its check-in is ahead' : undefined;
    // A live one's stop takes a pass or two: with no margin its check-in would be due soon by then, and the stop for nothing.
    if (s.wakeAt && Date.parse(s.wakeAt) - now <= RELEASE_AFTER_MS + (early && live ? LIGHT_GRACE_MS : 0)) return 'its check-in is due soon';
    if (s.backgroundJobs?.length || s.backgroundTasks) return 'its background job runs';
    return this.d.pairHold?.(s) ?? this.d.liveHold?.(s) ?? (now - workedAt(s) >= RELEASE_AFTER_MS ? undefined : 'it worked in the last 30 min');
  }

  private retired(s: SessionInfo, held: string, deleted = false) {
    if (!s.placeReleased?.retired) return;
    s.placeReleased.retired = 'gone';
    if (held) s.placeReleased.held = held;
    if (deleted) s.placeReleased.deleted = true;
    this.d.save(s);
    this.d.note(s.id, `Its light agent folder ${s.machineId}/${s.placeReleased.sandbox} was deleted to free disk space while it waited (w10659): ${held ? `it held ${held}, each on its remote or where this says` : 'what it held was not recorded'}. It resumes in a new one.`);
  }

  private unretire(s: SessionInfo) {
    if (!s.placeReleased?.retired) return;
    delete s.placeReleased;
    this.d.save(s);
  }

  private orphanSave(did: string[]) {
    if (!this.d.saveWork || !this.d.machines) return;
    for (const m of this.d.machines()) {
      if (!this.d.online(m.id) || (this.d.canSave && !this.d.canSave(m.id))) continue;
      let f: PlaceFacts | undefined;
      for (const sb of m.sandboxes ?? []) {
        const g = sb.git;
        if (sb.status !== 'ready' || !g || g.dirty <= 0 || sb.unity.state !== 'stopped' || sb.lingering?.length || sb.kept) continue;
        if (g.branch === 'detached HEAD' || g.branch === '?') continue;
        const key = `${m.id}/${sb.id}`;
        f ??= this.facts(m.id);
        if (this.saving.has(key) || f.saveRefused?.(sb.id) || f.unityHolders.includes(`sandbox:${sb.id}`)) continue;
        // As free() reads it: a stopped worker there that holds nothing (its work over, never released) does not keep its
        // changes unsaved while the sandbox shows FREE but takes nobody; it is told of the save as a released one is.
        if (f.sessions.some((o) => o.machineSandbox === sb.id && (occupies(o, f!.live(o.id), f!.now) || (!o.placeReleased && o.status !== 'stopped')))) continue;
        if (this.claimedBy(m.id, sb.id)) continue;
        this.saving.add(key);
        const p = this.saveOrphan(m, sb, g.branch).finally(() => {
          this.saving.delete(key);
          this.pending.delete(p);
        });
        this.pending.add(p);
        did.push(`saving the ${g.dirty} uncommitted change(s) left in ${key} on ${g.branch}, which no worker holds, so it is room again (w2358)`);
      }
    }
  }

  private async saveOrphan(m: Machine, sb: MachineSandbox, branch: string) {
    const key = `${m.id}/${sb.id}`;
    try {
      const res = await this.d.saveWork!(m.id, sb.id, branch, `FF Factory: saved the uncommitted work left in ${key} (w2358)\n\nNo worker held the sandbox, and a new start there would have been refused over it. \`git reset HEAD~1\` gives the work back uncommitted.`);
      this.saveFailed.delete(key);
      const at = new Date(this.now()).toISOString();
      for (const o of this.d.sessions()) {
        if (o.machineId !== m.id || (o.placeReleased ? o.placeReleased.branch !== branch : o.machineSandbox !== sb.id)) continue;
        if (res.sha) o.savedWork = { sha: res.sha, files: res.files, pushed: res.pushed, branch, at, ...(res.sideRef ? { sideRef: res.sideRef } : {}) };
        this.d.save(o);
        this.d.note(o.id, `Uncommitted work left on its branch ${branch} in ${key} after its release was saved there (${res.notes.join('; ')}): it is yours when you resume.`);
      }
      console.log(`place again: saved the uncommitted work left in ${key} on ${branch} (${res.notes.join('; ')})`);
      if (!this.occupiedNow(key)) this.d.freed?.(`sandbox ${key} saved and free`);
    } catch (e) {
      const why = (e as Error).message;
      this.saveFailed.set(key, { at: this.now(), why });
      console.warn(`place again: saving the uncommitted work left in ${key} failed: ${why}`);
    }
  }

  /**
   * Commit and push what is uncommitted in `sb` on the worker's branch (its daemon, w656), then release the sandbox for
   * it and for every other stopped worker there whose release is due, each told what was saved. A save that fails
   * keeps the sandbox held: list_sandboxes says why, and it is tried again after RETRY_FAILED_MS.
   */
  private async saveThenRelease(s: SessionInfo, m: Machine, sb: MachineSandbox, step: { why: string; branch: string; wait?: boolean }) {
    const key = `${m.id}/${sb.id}`;
    try {
      const res = await this.d.saveWork!(m.id, sb.id, step.branch, `FF Factory: saved ${s.id}'s uncommitted work before releasing ${key} (w656)\n\nIts sandbox was released because ${step.why}. \`git reset HEAD~1\` gives the work back uncommitted.`, s.id);
      this.saveFailed.delete(key);
      const f = this.facts(m.id);
      const group = f.sessions.filter((o) => o.machineSandbox === sb.id && (o.id === s.id || releasable(o, f)));
      const at = new Date(this.now()).toISOString();
      for (const o of group) {
        if (f.live(o.id) || o.placeReleased || o.queuedSend) continue;
        const why = releaseWhy(o, f.now, f.over?.(o)) ?? step.why;
        o.placeReleased = { at, sandbox: sb.id, branch: step.branch, why, ...(step.wait && o.id === s.id ? { wait: true } : {}) };
        if (res.sha) o.savedWork = { sha: res.sha, files: res.files, pushed: res.pushed, branch: step.branch, at, ...(res.sideRef ? { sideRef: res.sideRef } : {}) };
        delete o.releaseDue;
        delete o.heldSince;
        this.reclaimDone(o, this.reclaimOf(o.id));
        this.d.save(o);
        this.d.note(o.id, `Its uncommitted work in ${key} was saved (${res.notes.join('; ')}) and the sandbox is released for other work while it waits: ${why}. When it resumes it is placed again on its branch ${step.branch}, back here if this sandbox is still free.`);
        this.d.liveLost?.(o, why);
      }
      console.log(`place again: saved and released ${key} of ${group.map((o) => o.id).join(', ')} (${res.notes.join('; ')})`);
      // The save took a moment: an agent may have been started or resumed in the sandbox meanwhile (w1089).
      if (!this.occupiedNow(key)) this.d.freed?.(`sandbox ${key} released`);
    } catch (e) {
      const why = (e as Error).message;
      const was = this.saveFailed.get(key);
      this.saveFailed.set(key, { at: this.now(), why });
      if (was?.why !== why) this.d.note(s.id, `Its sandbox ${key} stays held: its uncommitted work could not be saved (${why}). Nothing was changed there; FF Factory tries again in ${RETRY_FAILED_MS / 60_000} min.`);
      console.warn(`place again: saving ${key} of ${s.id} failed: ${why}`);
    }
  }

  /**
   * SessionManager.placeFull for a released worker about to start (machines.ts): undefined when it may go now (back in
   * its own sandbox on its branch, its release over), else why its message waits (being placed in another sandbox, its
   * machine offline, or no sandbox free there). A free sandbox found starts the move in the background; the send queue
   * delivers the message once it is done.
   */
  answer(info: SessionInfo): string | undefined {
    // w8420, w8509: a worker whose work its computer's work settings bar (game work under noBuildWork or noGpuWork; agent work
    // that barredWorkOf finds) is neither placed again nor resumed there: its message waits as for room ("no sandbox on ",
    // resumeMove ROOM_WAIT, not a seat wait), so the room move takes it to another computer. Other workers resume there.
    const live = !info.machineId || this.d.isLive(info.id);
    const anyBar = !live && Object.keys(workBarsOf(info.machineId)).length > 0;
    // Asked for a game worker too: it logs the use of an owner's yes to a load test (w11163).
    const work = anyBar ? this.d.barredWork?.(info) : undefined;
    const game = anyBar && !this.agentOnly(info) ? kindBarOf(info.machineId, 'game', 'game work') : work;
    // w11267: noNewHeavyWork stops new work only, so it goes by what barredWork says of this worker: one that still has its
    // sandbox, or serves no open request, resumes there; one on heavy work that gave its sandbox up goes elsewhere.
    // Another setting's bar on that work (noLoadTests) holds such a worker no more than it does alone.
    const starts = !!info.placeReleased || neverRan(info);
    const bar = game?.key !== 'noNewHeavyWork' ? game : work && (work.key === 'noNewHeavyWork' || starts) ? game : undefined;
    if (bar) return `no sandbox on ${info.machineId} for ${bar.what}: it ${settingSays(bar.key)} (${bar.key}: ${bar.why}); it resumes on another computer once one has room`;
    if (!info.placeReleased) this.lightDue(info);
    const r = info.placeReleased;
    if (!r || !info.machineId || this.d.isLive(info.id)) return undefined;
    const busy = this.placing.get(info.id);
    if (busy) return `being placed again in ${busy.machine}/${busy.sandbox}`;
    if (r.retired === 'asked' && this.d.online(info.machineId)) return `being placed again: ${info.machineId} is checking whether its light agent folder can go (w10659)`;
    const m = this.d.machine(info.machineId);
    if (!m) return undefined;
    if (!this.d.online(m.id)) return `${m.id} is offline: it is placed again once its daemon is back`;
    // w7787: a release with no branch (the light sweep's, w5924: its folder was deleted with its work over) never had a game
    // checkout: it resumes as agent-only work does. Sent to a game slot it asked each slot's daemon to switch to branch ''
    // and was refused ("branch name is empty"), 4 workers through every slot each 10 min on 2026-12-02, each try a placement
    // change and a durable queue write (a 1.4 s portal block at 20:54:00Z).
    if (this.noGame(info)) return this.seat(info, m);
    const ahead = this.yieldsTo(info, m.id);
    if (ahead && !('room' in ahead)) return `Queued pair run ${ahead.work} (${ahead.priority ?? 'normal'}) starts with the next free sandbox on ${m.id}, so it takes it first (w3588); it is placed again after`;
    if (ahead) return `higher-priority queued work ${ahead.work} (${ahead.priority}) takes the next free sandbox on ${m.id} first (w3507); it is placed again after`;
    const f = this.facts(m.id);
    const taken = this.claims(m.id);
    const p = placeFor(info, m, f, taken, this.failedIn(info.id));
    if ('wait' in p) return p.wait;
    const sb = p.sandbox;
    if (sb.id === info.machineSandbox && sb.git?.branch === r.branch) {
      this.changes++;
      delete info.placeReleased;
      backFrom(info, this.now());
      this.d.save(info);
      return undefined;
    }
    void this.move(info, m, sb);
    return `being placed again in ${m.id}/${sb.id}${sb.git?.branch !== r.branch ? ` (switching it to its branch ${r.branch})` : ''}`;
  }

  /**
   * A released worker on work that is not the game's resumes now on an agent seat (w1135, seatFor): its record moves to the
   * sandbox (its own, or the one with the most seats free), with no branch switch and no editor stopped, and its first
   * message says it works beside that sandbox's agent, in its own clone. Undefined: it may go now; else why it waits.
   */
  private seat(info: SessionInfo, m: Machine): string | undefined {
    const r = info.placeReleased!;
    // w5924: where its daemon makes light folders, back in its own one, else into a new one of its own.
    if (this.d.light?.(m.id) && this.d.makeLight) {
      const own = m.sandboxes?.find((x) => x.id === info.machineSandbox);
      // w6993: not a folder the light sweep is deleting (its work would go with it), and not a folder made after it left:
      // lightName reuses the first free id, so that one is another worker's, not the one it left.
      // w11587: nor one its daemon refused it for good.
      if (!r.refused && (r.retired !== 'gone' || this.stillThere(info, own, this.now())) && isLight(own) && own!.status === 'ready' && !this.dropping.has(`${m.id}/${own!.id}`) && !madeAfter(own!, r.at)) {
        // Its own folder is still there: it resumes in it, as it left it.
        this.changes++;
        delete info.placeReleased;
        backFrom(info, this.now());
        this.d.save(info);
        return undefined;
      }
      // Moved now, it would leave that folder to the sweep, whose delete does not look for files outside a repository.
      if (r.retired === 'gone' && this.listedAgain(info, own)) return `waiting to see whether its light agent folder ${m.id}/${own!.id}, taken for gone and listed again, is still there (w10659)`;
      // w10897: made only once it can start in it; made before, it stood empty while the message waited for an agent place.
      // Those whose folder is being made take a place each. Not worded as capFull's own hold: that one (ROOM_WAIT) lets a worker
      // move to another computer, judged by its old sandbox's branch, and its work is in its own clones, not there.
      const full = this.noNewLight(info, m);
      if (full) return full;
      // w11587: each try is an answer from its daemon, and the queue asks again as soon as one ends.
      if (r.refused && this.now() - (this.failed.get(`${info.id}/${NEW_LIGHT}`) ?? -Infinity) < REFUSED_RETRY_MS) return `no light agent folder could be made for it on ${m.id} just now (its own, ${r.sandbox}, was refused: ${r.why}); tried again within a minute or two`;
      void this.toLight(info, m);
      return `being placed in a new light agent folder on ${m.id} (its work needs only an agent slot, w5924)`;
    }
    const p = seatFor(info, m, this.facts(m.id), this.d.seats?.(m.id) ?? 2);
    if ('wait' in p) return p.wait;
    const sb = p.sandbox;
    this.changes++;
    const from = info.machineSandbox!;
    const back = from === sb.id && sb.git?.branch === r.branch;
    if (!back) {
      const old = m.sandboxes?.find((x) => x.id === from);
      info.movedFrom = { sandbox: from, path: old?.path ?? from, at: new Date(this.now()).toISOString(), why: r.why, branch: r.branch, shared: true };
    }
    if (from !== sb.id) {
      info.machineSandbox = sb.id;
      for (const x of m.sandboxes ?? []) x.sessionIds = x.id === sb.id ? [...x.sessionIds.filter((i) => i !== info.id), info.id] : x.sessionIds.filter((i) => i !== info.id);
      this.d.saveMachine(m);
    }
    delete info.placeReleased;
    backFrom(info, this.now());
    this.d.save(info);
    const where = back ? `back in its own sandbox ${m.id}/${sb.id}` : `on an agent seat in ${m.id}/${sb.id}, beside the agent there (its work is not the game's, w1098)`;
    this.d.note(info.id, `Placed again ${where}; its game branch ${r.branch} is untouched.`);
    this.d.report?.(`[machines] ${info.id} "${info.title}" resumes ${where}: it had released its sandbox (${r.why}).`);
    console.log(`place again: ${info.id} placed ${where}`);
    return undefined;
  }

  /**
   * w11604: why no new light folder is made for `info` on `m` now, or undefined. The portal's own count is not enough: on
   * 2026-12-26 a hold was lifted on biscuit, whose daemon refused each start at the limit of every project together, and since
   * a refused worker is not mid-turn its place read as free again: 23 folders, 2.40 GB of caches each, for 5 places. So:
   * - a worker that waits in a folder made for this resume takes a place, as one whose folder is being made does;
   * - folders are made one at a time: the next once the daemon has taken the last start or refused it;
   * - after a refusal, none until that worker is in (a project's portal does not count the others' agents, so only this tells it);
   * - the folder must fit above the computer's disk warning line. A worker whose own folder stands is never asked.
   */
  private noNewLight(info: SessionInfo, m: Machine): string | undefined {
    const wait = (why: string) => `waiting for an agent place before its light agent folder is made: ${why}`;
    const making = [...this.placing.values()].filter((p) => p.machine === m.id && p.sandbox === NEW_LIGHT).length;
    const unstarted = new Set<string>();
    let refused: string | undefined;
    for (const { info: s, refusedAt } of this.d.waiting?.() ?? []) {
      // One released again needs a folder itself, so it holds none and must not hold another up.
      if (s.id === info.id || s.machineId !== m.id || s.placeReleased || this.d.isLive(s.id)) continue;
      if (s.lightMadeAtTurn === s.turns) unstarted.add(s.id);
      if (refusedAt !== undefined && this.now() - refusedAt < REFUSED_START_MS) refused ??= s.id;
    }
    const full = this.d.agentsFull?.(m, making + unstarted.size);
    if (full) return wait(full);
    if (refused) return wait(`${m.id} refused to start ${refused} a moment ago, which goes first`);
    if (making || this.d.startPending?.(m.id)) {
      this.awaitStart.add(m.id);
      return wait(`another agent is starting on ${m.id}, and folders are made one at a time`);
    }
    const disk = this.d.disk?.(info, m.id);
    const needGB = lightFolderGB(m);
    if (disk && disk.freeBytes < (disk.warnGB + needGB) * 1024 ** 3)
      return `waiting for disk space before its light agent folder is made: ${m.id} has ${(disk.freeBytes / 1024 ** 3).toFixed(1)} GB free, and a new folder needs ${needGB} GB above its warning line of ${disk.warnGB} GB`;
    return undefined;
  }

  /** w11604: computers where a new light folder waits for another agent's start to be reported (noNewLight). */
  private readonly awaitStart = new Set<string>();
  /** w11604: `machineId`'s daemon took a start: whether a worker waits for that, so the send queue is to be asked again. */
  startTaken(machineId: string): boolean {
    return this.awaitStart.delete(machineId);
  }

  /**
   * w5924: an agent-only worker that is stopped in a game sandbox, its next message waiting, moves to a light agent folder
   * before it resumes (lothsahn: FFU workers already in game sandboxes move "when they next resume"): marked released here
   * so answer() places it. Its own clones are in its temp folder (ffa-<session>), which stays; the game sandbox's tree and
   * branch are not its (agentOnly), and its uncommitted files there, if any, are the orphan save's (w2358) as for any
   * release. Nothing is moved while it runs, holds a permission, or its machine makes no light folders.
   */
  private lightDue(info: SessionInfo): void {
    if (!info.machineId || !info.machineSandbox || this.d.isLive(info.id) || info.status !== 'stopped' || info.pendingPermissions.length) return;
    // A worker's first turn starts where start_agent put it (extra_agent beside another, or a computer that made no light
    // folder then): only a worker that already ran there moves, on a later resume.
    if (neverRan(info)) return;
    // w11267: under noNewHeavyWork a worker resumes where it is: marked released, FFU work would be held, its commits here.
    if (workBarsOf(info.machineId).noNewHeavyWork) return;
    if (!this.d.light?.(info.machineId) || !this.d.makeLight) return;
    const m = this.d.machine(info.machineId);
    const sb = m?.sandboxes?.find((x) => x.id === info.machineSandbox);
    if (!sb || isLight(sb) || !this.agentOnly(info)) return;
    info.placeReleased = { at: new Date(this.now()).toISOString(), sandbox: sb.id, branch: sb.git?.branch ?? sb.branch, why: 'its work needs only an agent slot, so it moves from the game sandbox to a light agent folder (w5924)' };
    this.d.save(info);
    console.log(`place again: ${info.id} moves from ${m!.id}/${sb.id} to a light folder (agent-only work, w5924)`);
  }

  /** w5924: make a new light agent folder on `m` for a released agent-only worker, move its record there, then deliver. */
  private async toLight(info: SessionInfo, m: Machine) {
    const r = info.placeReleased!;
    this.placing.set(info.id, { machine: m.id, sandbox: NEW_LIGHT });
    this.changes++;
    try {
      const sb = await this.d.makeLight!(m.id, `${info.id} resuming (${r.why})`);
      const fresh = this.d.machine(m.id) ?? m;
      const from = info.machineSandbox!;
      const old = fresh.sandboxes?.find((x) => x.id === from);
      info.movedFrom = { sandbox: from, path: r.path ?? old?.path ?? from, at: new Date(this.now()).toISOString(), why: r.why, branch: r.branch, light: true, ...(r.refused ? { refused: true as const } : {}), ...(r.retired ? { retired: r.held ?? '' } : {}) };
      info.machineSandbox = sb.id;
      for (const x of fresh.sandboxes ?? []) x.sessionIds = x.id === sb.id ? [...x.sessionIds.filter((i) => i !== info.id), info.id] : x.sessionIds.filter((i) => i !== info.id);
      this.d.saveMachine(fresh);
      if (r.retired) info.lightRetiredAt = r.at;
      info.lightMadeAtTurn = info.turns;
      delete info.placeReleased;
      backFrom(info, this.now());
      this.d.save(info);
      const where = `in its own light agent folder ${m.id}/${sb.id} (its work needs only an agent slot, w5924)`;
      this.d.note(info.id, `Placed again ${where}; it was in ${m.id}/${from}${r.branch ? `, whose branch ${r.branch} is untouched` : ''}.`);
      this.d.report?.(`[machines] ${info.id} "${info.title}" resumes ${where}: it had left ${m.id}/${from} (${r.why}).`);
      console.log(`place again: ${info.id} placed ${where}`);
    } catch (e) {
      const why = (e as Error).message;
      this.failed.set(`${info.id}/${NEW_LIGHT}`, this.now());
      this.d.note(info.id, `Could not make a light agent folder on ${m.id} for it: ${why}. Tried again with its next message.`);
      console.warn(`place again: ${info.id} light folder on ${m.id} failed: ${why}`);
    } finally {
      this.placing.delete(info.id);
      this.changes++;
      this.d.drain();
    }
  }

  /** Put a released worker in `sb` on its branch: stop the editor there, switch, then move its record and deliver. */
  private async move(info: SessionInfo, m: Machine, sb: MachineSandbox) {
    const r = info.placeReleased!;
    this.placing.set(info.id, { machine: m.id, sandbox: sb.id });
    this.changes++;
    try {
      // A switch under a running editor stops Unity on "The open scene(s) have been modified externally" (macOS), and
      // Windows refuses to rewrite files the editor holds open: the daemon refuses it on both.
      if (sb.unity.state !== 'stopped') await this.d.stopEditor(m.id, sb.id);
      const notes = sb.git?.branch === r.branch ? [] : (await this.d.switchBranch(m.id, r.branch, sb.id)).notes;
      const fresh = this.d.machine(m.id) ?? m;
      const from = info.machineSandbox!;
      if (from !== sb.id) {
        const old = fresh.sandboxes?.find((x) => x.id === from);
        info.movedFrom = { sandbox: from, path: old?.path ?? from, at: new Date(this.now()).toISOString(), why: r.why, branch: r.branch };
        info.machineSandbox = sb.id;
        for (const x of fresh.sandboxes ?? []) x.sessionIds = x.id === sb.id ? [...x.sessionIds.filter((i) => i !== info.id), info.id] : x.sessionIds.filter((i) => i !== info.id);
        this.d.saveMachine(fresh);
      }
      delete info.placeReleased;
      backFrom(info, this.now());
      this.d.save(info);
      const where = from === sb.id ? `back in its own sandbox ${m.id}/${sb.id}` : `in ${m.id}/${sb.id} (its own, ${from}, has other work)`;
      this.d.note(info.id, `Placed again ${where} on its branch ${r.branch}${notes.length ? ` (${notes.join('; ')})` : ''}.`);
      this.d.report?.(`[machines] ${info.id} "${info.title}" resumes ${where}, on its branch ${r.branch}: it had released its sandbox (${r.why}).`);
      console.log(`place again: ${info.id} placed ${where} on ${r.branch}`);
    } catch (e) {
      const why = (e as Error).message;
      this.failed.set(`${info.id}/${sb.id}`, this.now());
      this.changes++;
      this.d.note(info.id, `Could not place it again in ${m.id}/${sb.id}: ${why}. Another free sandbox is tried next, this one again in ${RETRY_FAILED_MS / 60_000} min.`);
      console.warn(`place again: ${info.id} into ${m.id}/${sb.id} failed: ${why}`);
    } finally {
      this.placing.delete(info.id);
      this.changes++;
      this.d.drain();
    }
  }
}

/** The branch a sandbox a released worker left on its branch is switched to for new work (handOver): its own, fresh. */
export const handOverBranch = (sandbox: string, name: string, prefixed?: string) => prefixed ?? `sandbox/${sandbox}-${name}`;

/** The released worker whose branch `sb` is still on, so new work must not start there before a switch, or undefined. */
export function releasedOn(sb: MachineSandbox, sessions: Iterable<SessionInfo>, live: (id: string) => boolean): SessionInfo | undefined {
  for (const s of sessions) if (s.placeReleased && s.machineSandbox === sb.id && !live(s.id) && sb.git?.branch === s.placeReleased.branch) return s;
  return undefined;
}

export const RELEASE_WAKE_NOTE = ` Your check-in is more than ${RELEASE_AFTER_MS / 60_000} min away, so while you are stopped your sandbox may take other work, but only if your worktree is clean: commit your work (and commit or remove untracked files) before you end this turn, or it stays held for you. Your branch stays yours; when you resume you may be in another sandbox on this machine, and the message says which.`;
